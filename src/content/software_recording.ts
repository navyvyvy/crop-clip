import { STANDARD_RECORDING_FRAME_RATE, type Settings } from "../shared/types.js";
import { MILLISECONDS_PER_SECOND } from "../shared/time_range.js";
import { CANVAS_BUFFER_MS, US_PER_MS, US_PER_SECOND } from "./recording_timeline.js";
import { supportsDirectFrameCapture, type createVideoFrameCapture } from "./frame_capture.js";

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
type WorkerReply = { type: "frame-read" } | { type: "gap" } | { type: "ready" } | { type: "started"; mimeType: string } | { type: "chunk"; blob: Blob }
  | { type: "error"; error: string } | { type: "stopped" };

export function canUseSoftwareRecording(video: HTMLVideoElement | null, settings: Settings): boolean {
  if (!softwareRecordingEnabled || !("MediaStreamTrackProcessor" in globalThis) || !video
    || settings.recordingCodec === "hevc" || settings.enable60fps) return false;
  const webmFallback = settings.enableOriginalStreamRecording && settings.outputFormat === "webm";
  // A cold native encoder can discard the first pictures even at standard quality.
  // This small canvas fits the same opening buffer without direct decoder access.
  if (webmFallback && video.videoHeight === 480 && video.videoWidth >= 2 && video.videoWidth <= 854) return true;
  return video.videoWidth === 1920 && video.videoHeight === 1080
    && (settings.videoBitsPerSecond >= MIN_SOFTWARE_RECORDING_BITRATE || (webmFallback && supportsDirectFrameCapture(video)));
}

export async function prepareSoftwareRecorder(stream: MediaStream, width: number, height: number, format: "webm" | "mp4", bitrate: number, cancel: AbortSignal, defaultOutput = true, frameCapture?: FrameCapture): Promise<SoftwareRecorder | null> {
  if (!softwareRecordingEnabled) return null;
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
  let input: ReturnType<FrameCapture["connectWorker"]> | undefined;
  let videoStream: ReadableStream<VideoFrame> | undefined;
  let audioStream: ReadableStream<AudioData> | undefined;
  let playbackClock: AudioContext | undefined;
  let abortPreparation: (() => void) | undefined;
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(2_000)]);
  try {
    // Attach both inputs before the first snapshot. Keep a track reader only for canvas capture.
    const captureStartedAt = Date.now();
    input = frameCapture?.connectWorker(worker);
    const windowMs = input?.windowMs ?? CANVAS_BUFFER_MS;
    const videoFrames = Math.ceil(windowMs * STANDARD_RECORDING_FRAME_RATE / MILLISECONDS_PER_SECOND);
    const audioPackets = Math.ceil(windowMs / 10); // Typical capture packets span 10ms.
    if (!input) videoStream = new Processor<VideoFrame>({ track: video, maxBufferSize: videoFrames }).readable;
    audioStream = audio ? new Processor<AudioData>({ track: audio, maxBufferSize: audioPackets }).readable : undefined;
    await new Promise<void>((resolve, reject) => {
      abortPreparation = () => reject(signal.reason);
      signal.addEventListener("abort", abortPreparation, { once: true });
      worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        if (data.type === "ready") resolve();
        else if (data.type === "error") reject(new Error(data.error));
      };
      worker.onerror = () => reject(new Error("녹화 인코더를 준비하지 못했습니다."));
      worker.postMessage({ type: "prepare", width, height, format, bitrate, hasAudio: Boolean(audio) });
      // captureStream delivers audio before the player presents its matching picture.
      // Sample the default device in parallel with setup, without routing player audio.
      if (audio && defaultOutput && typeof AudioContext !== "undefined" && "outputLatency" in AudioContext.prototype) {
        try { playbackClock = new AudioContext(); } catch { /* The device clock is optional. */ }
      }
    });
    if (cancel.aborted) return null;
    const latency = playbackClock?.state === "running" && playbackClock.outputLatency > 0
      ? playbackClock.outputLatency + playbackClock.baseLatency : 0;
    // Keep the leading offset within the short opening queue, even for wireless sinks.
    const audioDelayUs = Number.isFinite(latency) ? Math.round(Math.min(0.08, latency) * US_PER_SECOND) : 0;
    const prepared: SoftwareRecorder = {
      captureStartedAt: Math.max(captureStartedAt, Date.now() - windowMs),
      state: "inactive", mimeType: format === "mp4" ? "video/mp4" : "video/x-matroska",
      onstart: null, onstop: null, onerror: null, ondataavailable: null,
      start(firstFrameAt) {
        const transfer: Transferable[] = [];
        if (videoStream) transfer.push(videoStream);
        if (audioStream) transfer.push(audioStream);
        worker.postMessage({ type: "start", captureStartedAt: firstFrameAt ?? prepared.captureStartedAt, audioDelayUs,
          tracks: { video: videoStream ?? "frames", audio: audioStream } }, transfer);
        input?.start();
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
        if (running && input?.drain(finish)) worker.postMessage({ type: "stop-audio" });
        else finish();
      },
      dispose() {
        input?.disconnect();
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      },
    };
    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (data.type === "frame-read" || data.type === "chunk") prepared.ondrain?.();
      if (data.type === "frame-read") input?.received();
      else if (data.type === "started") { prepared.mimeType = data.mimeType; prepared.onstart?.(); }
      else if (data.type === "gap") prepared.ongap?.();
      else if (data.type === "chunk") prepared.ondataavailable?.({ data: data.blob });
      else if (data.type === "stopped") prepared.onstop?.();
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
      void audioStream?.cancel().catch(() => {});
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
  }
}
