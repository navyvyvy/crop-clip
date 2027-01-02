import type { PlaybackSource } from "../shared/messages.js";
import { MILLISECONDS_PER_SECOND } from "../shared/time_range.js";
import { HIGH_RECORDING_FRAME_RATE, STANDARD_RECORDING_FRAME_RATE, type Settings } from "../shared/types.js";
import { drawRecordingLayout, type DirectLayout } from "./crop_layout.js";
import { createVideoFrameCapture, getNextRecordingFrameDeadline } from "./frame_capture.js";
import { getVideoStream } from "./player_capture.js";
import { keepPlaybackAudio, type PlaybackAudio } from "./recording_audio.js";
import { stopRecordingStream } from "./recording_session.js";
import { bufferRecordingAudio, canUseSoftwareRecording, isLivePlayer, type BufferedAudio } from "./software_recording.js";

type OpeningLayout = (video: HTMLVideoElement, settings: Settings, full: boolean) => DirectLayout | undefined;
type Standby = { video: HTMLVideoElement; src: string; source: MediaStream; playback: PlaybackAudio; events: AbortController };

// Keep the player's inputs only. A ready original must never start a second encoder.
function bufferPlayer(video: HTMLVideoElement, playback: PlaybackSource, layout: DirectLayout, full: boolean, highRate: boolean,
  onDetached: (video: HTMLVideoElement) => void, onClose: () => void, standby?: Standby) {
  const { videoWidth: width, videoHeight: height } = video;
  let playbackRate = video.playbackRate;
  const interval = MILLISECONDS_PER_SECOND / (highRate ? HIGH_RECORDING_FRAME_RATE : STANDARD_RECORDING_FRAME_RATE);
  const direct = full && width === layout.output.width && height === layout.output.height;
  const events = new AbortController();
  let fail: (error: Error) => void = close;
  const frames = createVideoFrameCapture(video, error => fail(error), interval);
  let source: MediaStream | null = standby?.source ?? null;
  let sound: BufferedAudio | undefined;
  let surface: OffscreenCanvas | undefined;
  let callback: number | undefined;
  let timeout: number | undefined;
  let next: number | undefined;

  function stopSampling() {
    events.abort();
    window.clearTimeout(timeout);
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    surface = undefined;
    onClose();
  }
  function close(): undefined {
    if (events.signal.aborted) return;
    stopSampling();
    frames?.close();
    if (sound) sound.close();
    else standby?.playback.close();
    if (source) stopRecordingStream(source);
  }
  function valid() {
    return !events.signal.aborted && video.isConnected && video.currentSrc === playback.src
      && video.videoWidth === width && video.videoHeight === height && video.playbackRate > 0
      && !video.paused && !video.seeking && !video.ended;
  }
  function paint() {
    return frames!.paint(() => {
      surface ??= new OffscreenCanvas(layout.output.width, layout.output.height);
      drawRecordingLayout(surface.getContext("2d", { alpha: false })!, video, layout.placements);
      return surface;
    }, true, "opening", direct);
  }
  const sample: VideoFrameRequestCallback = (_, { mediaTime }) => {
    if (!valid()) return close();
    try {
      // A live player can briefly speed up to catch up with the broadcast.
      if (video.playbackRate !== playbackRate) {
        playbackRate = video.playbackRate;
        next = undefined;
      }
      const time = mediaTime * MILLISECONDS_PER_SECOND / playbackRate;
      const deadline = getNextRecordingFrameDeadline(time, next ?? time, interval);
      if (deadline !== undefined && paint()) next = deadline;
      callback = video.requestVideoFrameCallback(sample);
    } catch {
      close();
    }
  };
  if (!frames) return close();
  try {
    const windowMs = frames.beginOpening(!direct);
    source ??= getVideoStream(video, onDetached);
    const [audio] = source?.getAudioTracks() ?? [];
    if (!audio || !valid()) return close();
    sound = bufferRecordingAudio(audio, windowMs, standby?.playback);
    if (!paint()) return close();
    callback = video.requestVideoFrameCallback(sample);
    // Also covers a rejected start or closed popup before START reaches the tab.
    timeout = window.setTimeout(close, windowMs);
    for (const event of ["pause", "seeking", "ended", "emptied", "loadstart", "resize", "waiting"]) {
      video.addEventListener(event, close, { signal: events.signal });
    }
    audio.addEventListener("ended", close, { signal: events.signal });
  } catch {
    return close();
  }
  return {
    playback, video, full, highRate, close,
    get active() { return !events.signal.aborted; },
    take(player: HTMLVideoElement, requested: DirectLayout, onError: (error: Error) => void) {
      if (!valid() || player !== video || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
        || JSON.stringify(layout) !== JSON.stringify(requested)
        || !source || !sound || source.getAudioTracks()[0]?.readyState !== "live") return close();
      stopSampling();
      fail = onError;
      return { frames, source, sound };
    },
  };
}

export type RecordingOpening = NonNullable<ReturnType<typeof bufferPlayer>>;

export function createOpeningCapture(onDetached: (video: HTMLVideoElement) => void, getLayout: OpeningLayout) {
  let pending: RecordingOpening | undefined;
  let owner: string | undefined;
  let standby: Standby | undefined;
  function releaseStandby() {
    if (!standby) return;
    standby.events.abort();
    standby.playback.close();
    stopRecordingStream(standby.source);
    standby = undefined;
  }
  function syncPlayback(video: HTMLVideoElement | null, settings: Settings) {
    if (pending || !video || !isLivePlayer(video)
      || video.sinkId || video.paused || video.ended
      || video.muted || !video.volume || video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
      || !canUseSoftwareRecording(video, settings)) return releaseStandby();
    if (standby?.video === video && standby.src === video.currentSrc) return;
    releaseStandby();
    let source: MediaStream | null = null;
    try {
      source = getVideoStream(video, onDetached);
      const [track] = source?.getAudioTracks() ?? [];
      if (!source || !track) return;
      const events = new AbortController();
      standby = { video, src: video.currentSrc, source, playback: keepPlaybackAudio(track), events };
      for (const type of ["pause", "waiting", "seeking", "ended", "emptied", "loadstart", "error"]) {
        video.addEventListener(type, releaseStandby, { signal: events.signal });
      }
      track.addEventListener("ended", releaseStandby, { signal: events.signal });
    } catch {
      if (source) stopRecordingStream(source);
    }
  }
  function begin(video: HTMLVideoElement, playback: PlaybackSource, settings: Settings, full: boolean) {
    pending?.close();
    if (video.paused || video.seeking || video.playbackRate <= 0
      || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || !video.requestVideoFrameCallback
      || (!settings.allowMutedRecording && (video.muted || video.volume === 0))
      || !canUseSoftwareRecording(video, settings, full)) return releaseStandby();
    const layout = getLayout(video, settings, full);
    if (!layout) return;
    if (standby && (standby.video !== video || standby.src !== playback.src || video.muted || !video.volume
      || standby.source.getAudioTracks()[0]?.readyState !== "live")) releaseStandby();
    const input = standby;
    standby = undefined;
    input?.events.abort();
    pending = bufferPlayer(video, playback, layout, full, settings.enable60fps, onDetached,
      () => { pending = undefined; owner = undefined; }, input);
  }
  return {
    begin, syncPlayback, releaseStandby,
    detach(video: HTMLVideoElement) {
      if (standby?.video === video) releaseStandby();
      if (pending?.video === video) pending.close();
    },
    prepare(video: HTMLVideoElement, playback: PlaybackSource | undefined, settings: Settings, id: string, full: boolean) {
      if (!pending || pending.video !== video || pending.full !== full || pending.highRate !== settings.enable60fps
        || !playback || pending.playback.requestedAt !== playback.requestedAt
        || pending.playback.src !== playback.src || (owner && owner !== id)) {
        begin(video, { src: video.currentSrc, position: video.currentTime, requestedAt: Date.now() }, settings, full);
      }
      if (pending) owner = id;
    },
    forRecording(id: string) { return owner === id ? pending : undefined; },
    cancel(request?: string | PlaybackSource) {
      if (!request || request === owner || request === pending?.playback) pending?.close();
    },
  };
}
