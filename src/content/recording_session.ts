import type { RecordingChunkRecord, Settings } from "../shared/types.js";
import type { DirectCropPlacement } from "./crop_layout.js";
import type { createVideoFrameCapture } from "./frame_capture.js";
import type { SoftwareRecorder } from "./software_recording.js";

const RECORDER_STOP_EVENT_TIMEOUT_MS = 5_000;

export interface DirectRecordingSession {
  recordingId: string;
  fullPlayer?: boolean;
  settings: Settings;
  video: HTMLVideoElement | null;
  sourceStream?: MediaStream;
  outputStream?: MediaStream;
  canvas: HTMLCanvasElement | null;
  recorder?: MediaRecorder | SoftwareRecorder;
  finishAfterStop?: (timedOut?: boolean) => void;
  stopEventTimer?: number;
  mimeType: string;
  stabilizeStartup?: boolean;
  inspectStartup?: true;
  preserveAudioStart?: true;
  repairVideoGaps?: true;
  startupTrimSeconds?: number;
  originalStreamStart?: number;
  originalStreamEnd?: number;
  originalPosition?: () => number;
  recordedBytes: number;
  startedAt?: number;
  firstFrameAt?: number;
  firstFramePosition?: number;
  pausedAt?: number;
  pausedMs: number;
  startOnFrame?: () => void;
  resumeOnFrame?: () => void;
  collectingOpening?: boolean;
  confirmFirstFrame?: () => void;
  originalProbe?: AbortController;
  originalStreamFallback?: true;
  stopOriginalStream?: () => void;
  extension: "webm" | "mp4";
  baseName?: string;
  checkpointIndex: number;
  checkpointSaveChain: Promise<void>;
  pendingChunks: Array<Pick<RecordingChunkRecord, "blob" | "capturedAt" | "pausedMs" | "originalSavedThrough">>;
  pendingBytes: number;
  checkpointSaving: boolean;
  checkpointAbort: AbortController;
  checkpointError?: Error;
  createdAt: number;
  endedAt?: number;
  drawTimerId?: number;
  drawFrameCallbackId?: number;
  stopRequested: boolean;
  cancelRequested: boolean;
  cleanedUp: boolean;
  closingPart: boolean;
  handoff?: Promise<void>;
  finishing?: boolean;
  captureError?: Error;
  finishPromise: Promise<void>;
  resolveFinish: () => void;
  rejectFinish: (error: Error) => void;
  placements: DirectCropPlacement[];
  sourceChangeCleanup?: () => void;
  frameCapture?: NonNullable<ReturnType<typeof createVideoFrameCapture>>;
}

export function stopRecordingStream(stream: MediaStream): void {
  stream.getTracks().forEach((track) => {
    track.stop();
    stream.removeTrack(track);
  });
}

export function releaseDirectRecordingCapture(session: DirectRecordingSession): void {
  if (session.cleanedUp) {
    return;
  }

  session.cleanedUp = true;
  session.originalProbe?.abort();
  window.clearInterval(session.drawTimerId);
  session.drawTimerId = undefined;
  if (session.drawFrameCallbackId !== undefined) {
    session.video?.cancelVideoFrameCallback(session.drawFrameCallbackId);
    session.drawFrameCallbackId = undefined;
  }
  session.sourceChangeCleanup?.();
  session.sourceChangeCleanup = undefined;
  session.startOnFrame = undefined;
  session.resumeOnFrame = undefined;
  session.originalPosition = undefined;
  session.frameCapture?.close();
  session.frameCapture = undefined;
  session.stopOriginalStream = undefined;
  if (session.sourceStream) stopRecordingStream(session.sourceStream);
  if (session.outputStream) stopRecordingStream(session.outputStream);
  if (session.canvas) {
    session.canvas.width = 0;
    session.canvas.height = 0;
    session.canvas.remove();
  }
  session.canvas = null;
  session.video = null;
}

export function releaseDirectRecordingRecorder(session: DirectRecordingSession): void {
  session.confirmFirstFrame = undefined;
  window.clearTimeout(session.stopEventTimer);
  session.stopEventTimer = undefined;
  session.finishAfterStop = undefined;
  if (!session.recorder) return;
  session.recorder.ondataavailable = null;
  session.recorder.onstart = null;
  session.recorder.onerror = null;
  session.recorder.onstop = null;
  if ("dispose" in session.recorder) {
    session.recorder.ongap = undefined;
    session.recorder.ondrain = undefined;
    session.recorder.dispose();
  }
  session.recorder = undefined;
}

export function requestDirectPartStop(session: DirectRecordingSession): void {
  if (session.stopOriginalStream) {
    session.endedAt ??= Date.now();
    session.stopOriginalStream();
    return;
  }
  if (!session.recorder || session.closingPart) {
    return;
  }

  session.closingPart = true;
  session.endedAt ??= Date.now();
  try {
    // stop() delivers the final data; keep its handlers until onstop finishes saving.
    // An asynchronous encoder failure can set inactive before its final events.
    // A cancelled software recording releases its pending pictures in dispose().
    // Do not start the normal final-frame drain or finalize a discarded file.
    const discard = session.cancelRequested && "dispose" in session.recorder;
    if (!discard && session.recorder.state !== "inactive") session.recorder.stop();
    if (!session.cancelRequested && session.finishAfterStop) {
      // Slow encoding may take longer than the timeout in total. Recover
      // only after a full interval with no further pictures or output.
      const watchStop = () => {
        window.clearTimeout(session.stopEventTimer);
        session.stopEventTimer = window.setTimeout(() => session.finishAfterStop?.(true), RECORDER_STOP_EVENT_TIMEOUT_MS);
      };
      if ("dispose" in session.recorder) session.recorder.ondrain = watchStop;
      watchStop();
    }
  } catch (error) {
    // Cancellation discards the result; still finish cleanup if the encoder failed.
    if (!session.cancelRequested) throw error;
  } finally {
    releaseDirectRecordingCapture(session);
  }
}
