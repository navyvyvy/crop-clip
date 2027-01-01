import { STANDARD_RECORDING_FRAME_RATE, type Settings } from "../shared/types.js";
import { MILLISECONDS_PER_SECOND } from "../shared/time_range.js";
import { OPENING_BUFFER_MS, US_PER_SECOND } from "./recording_timeline.js";
import { supportsDirectFrameCapture } from "./frame_capture.js";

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
  start(firstFrameAt?: number): void;
  pause(): void;
  resume(at: number, elapsedMs: number): void;
  stop(): void;
  dispose(): void;
}

type WorkerReply = { type: "gap" } | { type: "ready" } | { type: "started"; mimeType: string } | { type: "chunk"; blob: Blob }
  | { type: "error"; error: string } | { type: "stopped" };

export function canUseSoftwareRecording(video: HTMLVideoElement | null, settings: Settings): boolean {
  return softwareRecordingEnabled && "MediaStreamTrackProcessor" in globalThis && settings.recordingCodec !== "hevc" && !settings.enable60fps
    && video?.videoWidth === 1920 && video.videoHeight === 1080
    && (settings.videoBitsPerSecond >= MIN_SOFTWARE_RECORDING_BITRATE
      || (settings.enableOriginalStreamRecording && settings.outputFormat === "webm" && supportsDirectFrameCapture(video)));
}

export async function prepareSoftwareRecorder(stream: MediaStream, width: number, height: number, format: "webm" | "mp4", bitrate: number, cancel: AbortSignal, defaultOutput = true): Promise<SoftwareRecorder | null> {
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
  let videoStream: ReadableStream<VideoFrame> | undefined;
  let audioStream: ReadableStream<AudioData> | undefined;
  let playbackClock: AudioContext | undefined;
  let abortPreparation: (() => void) | undefined;
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(2_000)]);
  try {
    // Let the track processors retain the opening while the worker loads.
    const captureStartedAt = Date.now();
    const videoFrames = Math.ceil(OPENING_BUFFER_MS * STANDARD_RECORDING_FRAME_RATE / MILLISECONDS_PER_SECOND);
    const audioPackets = Math.ceil(OPENING_BUFFER_MS / 10); // Typical capture packets span 10ms.
    videoStream = new Processor<VideoFrame>({ track: video, maxBufferSize: videoFrames }).readable;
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
      captureStartedAt: Math.max(captureStartedAt, Date.now() - OPENING_BUFFER_MS),
      state: "inactive", mimeType: format === "mp4" ? "video/mp4" : "video/x-matroska",
      onstart: null, onstop: null, onerror: null, ondataavailable: null,
      start(firstFrameAt) {
        if (!videoStream) throw new Error("녹화 프레임을 준비하지 못했습니다.");
        worker.postMessage({ type: "start", captureStartedAt: firstFrameAt ?? prepared.captureStartedAt, audioDelayUs, tracks: { video: videoStream, audio: audioStream } },
          audioStream ? [videoStream, audioStream] : [videoStream]);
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
        worker.postMessage({ type: "resume", at, elapsedMs });
      },
      stop() {
        prepared.state = "inactive";
        worker.postMessage({ type: "stop" });
      },
      dispose() {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      },
    };
    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (data.type === "started") { prepared.mimeType = data.mimeType; prepared.onstart?.(); }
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
      void videoStream?.cancel().catch(() => {});
      void audioStream?.cancel().catch(() => {});
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
  }
}
