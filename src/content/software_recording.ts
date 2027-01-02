import { HIGH_RECORDING_FRAME_RATE, isFullHdRecordingSize, STANDARD_RECORDING_FRAME_RATE, type Settings } from "../shared/types.js";
import { MILLISECONDS_PER_SECOND } from "../shared/time_range.js";
import { CANVAS_BUFFER_MS, US_PER_MS } from "./recording_timeline.js";
import { supportsDirectFrameCapture, type createVideoFrameCapture } from "./frame_capture.js";
import { playbackDelayUs, readPlayerAudio, type AudioHistory, type PlaybackAudio } from "./recording_audio.js";

declare const CROPCLIP_SOFTWARE_RECORDING_SOURCE: string;

export const softwareRecordingEnabled = typeof CROPCLIP_SOFTWARE_RECORDING_SOURCE !== "undefined" && Boolean(CROPCLIP_SOFTWARE_RECORDING_SOURCE);
const MIN_SOFTWARE_RECORDING_BITRATE = 10_000_000;

type ProcessorConstructor = new <T extends VideoFrame | AudioData>(options: { track: MediaStreamTrack; maxBufferSize?: number }) => { readable: ReadableStream<T> };

export interface SoftwareRecorder {
  captureStartedAt: number;
  state: RecordingState;
  mimeType: string;
  onstart: (() => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  ongap?: () => void;
  ondrain?: () => void;
  start(firstFrameAt?: number): void;
  pause(): void;
  resume(at: number, elapsedMs: number): void;
  stop(): void;
  dispose(): void;
}

type FrameCapture = NonNullable<ReturnType<typeof createVideoFrameCapture>>;
type WorkerReply = { type: "frame-read"; direct: boolean; detached: boolean } | { type: "surface-released" }
  | { type: "audio-read" } | { type: "gap" } | { type: "ready" } | { type: "started"; mimeType: string } | { type: "chunk"; blob: Blob }
  | { type: "error"; error: string } | { type: "stopped" } | { type: "discarded" };

// Worker.terminate() alone can strand transferred VideoFrames until GC.
// Disconnect all session callbacks first. An unresponsive worker must not
// block the next recording or outlive this bounded cleanup attempt.
function releaseWorker(worker: Worker, hasInput: boolean): void {
  worker.onmessage = null;
  worker.onerror = null;
  if (!hasInput) return worker.terminate();
  const terminate = () => {
    clearTimeout(timeout);
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
  };
  const timeout = setTimeout(terminate, 2_000);
  worker.onerror = terminate;
  worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
    if (data.type === "discarded" || data.type === "stopped") terminate();
  };
  try {
    worker.postMessage({ type: "discard" });
  } catch {
    terminate();
  }
}

// Reading a transferred stream in the encoder makes each audio packet wait
// for a round trip. Keep a bounded number in flight on the same ordered port
// as the pictures, pause/resume and stop. Only the producer stops at stop().
function connectAudioInput(stream: ReadableStream<AudioData>, worker: Worker, limit: number, fail: () => void, history?: AudioHistory) {
  const reader = stream.getReader();
  let closed = false;
  let pending = 0;
  let pictureUs: number | undefined;
  let latencyUs = 0;
  async function read() {
    try {
      while (!closed && pending < limit) {
        const { value, done } = await reader.read();
        if (done) return;
        if (closed) {
          value.close();
          return;
        }
        const joined = pictureUs !== undefined ? history?.prepend(value, pictureUs, latencyUs) : undefined;
        history?.close();
        history = undefined;
        const data = joined ?? value;
        if (joined) value.close();
        try {
          worker.postMessage({ type: "audio", data, aligned: Boolean(joined) }, [data]);
          pending++;
        } catch (error) {
          data.close();
          throw error;
        }
      }
    } catch {
      if (!closed) fail();
    }
  }
  return {
    get observedUs() { return history?.observedUs; },
    start(timestamp?: number, delay = 0) {
      pictureUs = timestamp;
      latencyUs = delay;
      void read();
    },
    received() {
      if (--pending === limit - 1) void read();
    },
    close() {
      if (closed) return;
      closed = true;
      history?.close();
      void reader.cancel().catch(() => {});
    },
  };
}

export function isLivePlayer(video: HTMLVideoElement) {
  return video.duration === Infinity && video.currentSrc.startsWith("blob:") && !video.mediaKeys;
}

export function canUseSoftwareRecording(video: HTMLVideoElement | null, settings: Settings, full = true): boolean {
  if (!softwareRecordingEnabled || !("MediaStreamTrackProcessor" in globalThis) || !video) return false;
  // Live audio belongs to the player. The original-stream preference, crop
  // count, bitrate and file extension must not decide if we can retain it.
  if (isLivePlayer(video)) {
    return video.videoWidth > 0 && video.videoHeight > 0 && typeof VideoFrame !== "undefined"
      && "MediaStreamTrackGenerator" in globalThis && typeof OffscreenCanvas !== "undefined";
  }
  if (!full || settings.recordingCodec === "hevc" || settings.enable60fps) return false;
  const webmFallback = settings.enableOriginalStreamRecording && settings.outputFormat === "webm";
  // A cold native encoder can discard the first pictures even at standard quality.
  // This small canvas fits the same opening buffer without direct decoder access.
  if (webmFallback && video.videoHeight === 480 && video.videoWidth >= 2 && video.videoWidth <= 854) return true;
  return isFullHdRecordingSize(video.videoWidth, video.videoHeight)
    && (settings.videoBitsPerSecond >= MIN_SOFTWARE_RECORDING_BITRATE || (webmFallback && supportsDirectFrameCapture(video)));
}

export function bufferRecordingAudio(track: MediaStreamTrack, windowMs: number, playback?: PlaybackAudio) {
  const limit = Math.ceil(windowMs / 10); // Typical capture packets span 10ms.
  const readable = readPlayerAudio(track, limit);
  const history = playback?.snapshot();
  return { readable, limit, history, close() {
    history?.close();
    if (!readable.locked) void readable.cancel().catch(() => {});
  } };
}

export type BufferedAudio = ReturnType<typeof bufferRecordingAudio>;

// MediaRecorder accepts a bare H.265 codec name. WebCodecs needs its
// profile, so keep that MIME on the native path instead of attempting AVC.
export function getSoftwareVideoCodec(mimeType: string) {
  const hevc = mimeType.match(/\b(?:hvc1|hev1)(?:\.[\w.]+)?/i)?.[0];
  if (hevc) return hevc.includes(".") ? { codec: "hevc", profile: hevc } as const : null;
  return { codec: mimeType.includes("vp9") ? "vp9" : mimeType.includes("vp8") ? "vp8" : "avc" } as const;
}

export type SoftwareVideoCodec = NonNullable<ReturnType<typeof getSoftwareVideoCodec>>;

export async function prepareSoftwareRecorder(stream: MediaStream, width: number, height: number, format: "webm" | "mp4", bitrate: number, cancel: AbortSignal, defaultOutput = true, frameCapture?: FrameCapture, bufferedAudio?: BufferedAudio, mimeType = "", highRate = false): Promise<SoftwareRecorder | null> {
  if (!softwareRecordingEnabled) return null;
  const videoCodec = getSoftwareVideoCodec(mimeType);
  if (!videoCodec) return null;
  const Processor = (globalThis as typeof globalThis & { MediaStreamTrackProcessor?: ProcessorConstructor }).MediaStreamTrackProcessor;
  const [video] = stream.getVideoTracks();
  const [audio] = stream.getAudioTracks();
  if (!Processor || !video || cancel.aborted) return null;
  const url = URL.createObjectURL(new Blob([CROPCLIP_SOFTWARE_RECORDING_SOURCE], { type: "text/javascript" }));
  let worker: Worker;
  try {
    worker = new Worker(url);
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }

  let recorder: SoftwareRecorder | undefined;
  let hasInput = false;
  let input: ReturnType<FrameCapture["connectWorker"]> | undefined;
  let videoStream: ReadableStream<VideoFrame> | undefined;
  let sound: ReturnType<typeof connectAudioInput> | undefined;
  let playbackClock: AudioContext | undefined;
  let abortPreparation: (() => void) | undefined;
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(2_000)]);
  try {
    // Attach both inputs before the first snapshot. Keep a track reader only for canvas capture.
    const captureStartedAt = frameCapture?.firstPicture?.at ?? Date.now();
    input = frameCapture?.connectWorker(worker);
    const windowMs = input?.windowMs ?? CANVAS_BUFFER_MS;
    const frameRate = highRate ? HIGH_RECORDING_FRAME_RATE : STANDARD_RECORDING_FRAME_RATE;
    const videoFrames = Math.ceil(windowMs * frameRate / MILLISECONDS_PER_SECOND);
    if (!input) videoStream = new Processor<VideoFrame>({ track: video, maxBufferSize: videoFrames }).readable;
    if (audio) {
      const { readable, limit, history } = bufferedAudio ?? bufferRecordingAudio(audio, windowMs);
      sound = connectAudioInput(readable, worker, limit, () => recorder?.onerror?.(), history);
    }
    await new Promise<void>((resolve, reject) => {
      abortPreparation = () => reject(signal.reason);
      signal.addEventListener("abort", abortPreparation, { once: true });
      worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        if (data.type === "ready") resolve();
        else if (data.type === "error") reject(new Error(data.error));
      };
      worker.onerror = () => reject(new Error("녹화 인코더를 준비하지 못했습니다."));
      worker.postMessage({ type: "prepare", width, height, format, bitrate, frameRate, videoCodec, hasAudio: Boolean(audio) });
      // captureStream delivers audio before the player presents its matching picture.
      // Sample the default device in parallel with setup, without routing player audio.
      if (audio && defaultOutput && typeof AudioContext !== "undefined" && "outputLatency" in AudioContext.prototype) {
        try { playbackClock = new AudioContext(); } catch { /* The device clock is optional. */ }
      }
    });
    if (cancel.aborted) return null;
    const latency = playbackClock?.state === "running" && playbackClock.outputLatency > 0
      ? playbackClock.outputLatency + playbackClock.baseLatency : 0;
    const prepared: SoftwareRecorder = {
      captureStartedAt: Math.max(captureStartedAt, Date.now() - windowMs),
      state: "inactive", mimeType: format === "mp4" ? "video/mp4" : "video/x-matroska",
      onstart: null, onstop: null, onerror: null, ondataavailable: null,
      start(firstFrameAt) {
        const audioDelayUs = defaultOutput ? playbackDelayUs(latency, sound?.observedUs) : 0;
        const transfer: Transferable[] = [];
        if (videoStream) transfer.push(videoStream);
        worker.postMessage({ type: "start", captureStartedAt: firstFrameAt ?? prepared.captureStartedAt, audioDelayUs,
          tracks: { video: videoStream ?? "frames" } }, transfer);
        hasInput = true;
        const pictureUs = frameCapture?.firstPicture?.audioAnchorUs;
        input?.start();
        sound?.start(pictureUs, audioDelayUs);
        prepared.state = "recording";
      },
      pause() {
        if (prepared.state !== "recording") return;
        prepared.state = "paused";
        worker.postMessage({ type: "pause" });
      },
      resume(at, elapsedMs) {
        if (prepared.state !== "paused") return;
        prepared.state = "recording";
        worker.postMessage({ type: "resume", at, elapsedMs, videoClockUs: input ? Math.round(performance.now() * US_PER_MS) : undefined });
      },
      stop() {
        const running = prepared.state === "recording";
        prepared.state = "inactive";
        const finish = () => worker.postMessage({ type: "stop" });
        sound?.close();
        if (!running || !input?.drain(finish)) finish();
      },
      dispose() {
        sound?.close();
        input?.disconnect();
        releaseWorker(worker, hasInput);
      },
    };
    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (data.type === "frame-read" || data.type === "chunk") prepared.ondrain?.();
      if (data.type === "frame-read") input?.received(data.direct, data.detached);
      else if (data.type === "audio-read") sound?.received();
      else if (data.type === "surface-released") input?.released();
      else if (data.type === "started") { prepared.mimeType = data.mimeType; prepared.onstart?.(); }
      else if (data.type === "gap") prepared.ongap?.();
      else if (data.type === "chunk") prepared.ondataavailable?.({ data: data.blob });
      else if (data.type === "stopped") {
        hasInput = false;
        prepared.onstop?.();
      }
      else if (data.type === "error") prepared.onerror?.();
    };
    worker.onerror = () => prepared.onerror?.();
    recorder = prepared;
    return prepared;
  } catch {
    return null;
  } finally {
    void playbackClock?.close().catch(() => {});
    if (abortPreparation) signal.removeEventListener("abort", abortPreparation);
    if (!recorder) {
      input?.disconnect();
      void videoStream?.cancel().catch(() => {});
      sound?.close();
      releaseWorker(worker, false);
    }
  }
}
