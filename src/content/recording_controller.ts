import { stopRecordingStream, releaseDirectRecordingCapture, releaseDirectRecordingRecorder, requestDirectPartStop, type DirectRecordingSession } from "./recording_session.js";
import * as recordingTime from "../shared/recording_time.js";
import { getVideoStream, watchPlayerDetachment } from "./player_capture.js";
import { createVideoFrameCapture, getNextRecordingFrameDeadline } from "./frame_capture.js";
import { canUseSoftwareRecording, prepareSoftwareRecorder, type BufferedAudio } from "./software_recording.js";
import type { RecordingOpening } from "./recording_opening.js";
import { openMatchingOriginalStream, type OriginalStreamProbe } from "./original_stream.js";
import { computeDirectLayout, drawRecordingLayout, scaleLayout, type DirectCrop, type DirectCropPlacement } from "./crop_layout.js";
import type { PlayerRecordingState } from "./player_state.js";
import { getRegionLimit } from "../shared/normalize.js";
import { MAX_ORIGINAL_STREAM_SECONDS, MILLISECONDS_PER_SECOND, SECONDS_PER_MINUTE } from "../shared/time_range.js";
import { HEVC_MP4_MIME_TYPES, RECORDING_FORMAT, RECORDING_MIME_CANDIDATES, STANDARD_RECORDING_FRAME_RATE, HIGH_RECORDING_FRAME_RATE, STARTUP_SHORT_STALL_SECONDS, STARTUP_SHORT_STALL_WINDOW_SECONDS, STARTUP_STALL_WINDOW_SECONDS, STARTUP_TRIM_MIN_SECONDS, STARTUP_TRIM_MAX_SECONDS, type RegionSelection, type Settings } from "../shared/types.js";
import type { ContentCommand, MessageResponse, RuntimeMessage } from "../shared/messages.js";

const CHUNK_INDEX_DIGITS = 6;
const AUDIO_BITS_PER_SECOND = 128_000;
const STARTUP_FRAME_GAP_MS = 150;
const MAX_RECORDING_MESSAGE_BLOB_BYTES = 8 * 1024 * 1024;
const MAX_ACTIVE_BACKLOG_SLICE_BYTES = 1024 * 1024;
const ACTIVE_BACKLOG_WRITE_INTERVAL_MS = Math.ceil(MILLISECONDS_PER_SECOND / STANDARD_RECORDING_FRAME_RATE);
const MAX_PENDING_RECORDING_BYTES = 64 * 1024 * 1024;
const CHECKPOINT_REPLY_TIMEOUT_MS = 15_000;
const FINALIZE_REPLY_TIMEOUT_MS = 30_000;
const ORIGINAL_START_WINDOW_MS = 150;

type RecordingStatus = Readonly<Pick<DirectRecordingSession, "recordingId" | "startedAt" | "stopRequested" | "recordedBytes">>;

interface RecordingControllerOptions {
  findPrimaryVideoElement(): HTMLVideoElement | null;
  waitForCurrentVideoFrame(video: HTMLVideoElement): Promise<boolean>;
  computeDirectCropFromSelection(region: RegionSelection, video: HTMLVideoElement): DirectCrop | null;
  buildBaseName(startedAt: number): string;
  handleDetachedPlayer(video: HTMLVideoElement): void;
  sendRuntimeMessage<T = undefined>(message: RuntimeMessage): Promise<MessageResponse<T>>;
  showPlayerFeedback(message: string, duration?: number): void;
  syncRecordingCommandButtons(): void;
  loadState(): Promise<{ recordingState: PlayerRecordingState }>;
  renderRecordingState(state: PlayerRecordingState): void;
}

function playbackUsesHevc(video: HTMLVideoElement): boolean {
  let hevc = false;
  const receive = () => { hevc = true; };
  video.addEventListener("cropclip-playback-hevc", receive, { once: true });
  video.dispatchEvent(new Event("cropclip-check-playback-codec", { bubbles: true }));
  video.removeEventListener("cropclip-playback-hevc", receive);
  return hevc;
}

function selectDirectMimeType(settings: Settings, sourceUsesHevc = false): { mimeType: string; extension: "webm" | "mp4"; hevc?: true } {
  const extension = settings.outputFormat === RECORDING_FORMAT.mp4 ? RECORDING_FORMAT.mp4 : RECORDING_FORMAT.webm;
  if (extension === RECORDING_FORMAT.mp4 && settings.recordingCodec === "hevc" && sourceUsesHevc) {
    const mimeType = HEVC_MP4_MIME_TYPES.find(candidate => MediaRecorder.isTypeSupported(candidate));
    if (mimeType) return { mimeType, extension, hevc: true };
  }
  const candidates = RECORDING_MIME_CANDIDATES[extension];

  for (const mimeType of candidates) {
    if (MediaRecorder.isTypeSupported(mimeType)) {
      return {
        mimeType,
        extension,
      };
    }
  }

  if (extension === RECORDING_FORMAT.mp4) {
    throw new Error("이 브라우저에서는 MP4 녹화가 제대로 동작하지 않습니다. WebM으로 변경하세요.");
  }

  throw new Error("이 브라우저에서는 WebM 녹화가 제대로 동작하지 않습니다.");
}

function getCropLayoutKey(crops: DirectCrop[]): string {
  return crops.map((crop) => `${crop.x}:${crop.y}:${crop.width}:${crop.height}`).join("|");
}

export function createRecordingController({
  findPrimaryVideoElement, waitForCurrentVideoFrame, computeDirectCropFromSelection, buildBaseName,
  handleDetachedPlayer, sendRuntimeMessage, showPlayerFeedback, syncRecordingCommandButtons, loadState, renderRecordingState,
}: RecordingControllerOptions) {
  let directSession: DirectRecordingSession | null = null;
  const saving = new Map<string, boolean>();
  let savedFirstScreenRecording = false;

  function readBlobAsDataUrl(blob: Blob, signal: AbortSignal): Promise<string> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const reader = new FileReader();
    const abort = () => reader.abort();
    return new Promise<string>((resolve, reject) => {
      reader.onload = () => {
        if (typeof reader.result === "string") {
          resolve(reader.result);
        } else {
          reject(new Error("녹화 체크포인트를 변환하지 못했습니다."));
        }
      };
      reader.onerror = () => reject(reader.error ?? new Error("녹화 체크포인트를 변환하지 못했습니다."));
      reader.onabort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      reader.readAsDataURL(blob);
    }).finally(() => signal.removeEventListener("abort", abort));
  }

  function getRecordingChunkSliceRanges(size: number, maxBytes: number): Array<{ start: number; end: number }> {
    const ranges: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < size; start += maxBytes) {
      ranges.push({ start, end: Math.min(size, start + maxBytes) });
    }
    return ranges;
  }

  function queueDirectChunkCheckpoint(session: DirectRecordingSession, blob: Blob, originalSavedThrough?: number): void {
    if (session.cancelRequested || session.checkpointError) {
      return;
    }

    const capturedAt = Date.now();
    // Recovery can stop at this chunk even when later pauses were already reported.
    const pausedMs = session.originalStreamStart === undefined
      ? recordingTime.pausedDurationMs(session, session.endedAt ?? capturedAt) : undefined;
    session.pendingChunks.push({ blob, capturedAt, pausedMs, originalSavedThrough });
    session.recordedBytes += blob.size;
    session.pendingBytes += blob.size;
    if (session.pendingBytes >= MAX_PENDING_RECORDING_BYTES && !session.stopRequested) {
      void stopAndSaveRecording(session).catch(ignoreRecordingRejection);
      showPlayerFeedback("저장이 지연되어 녹화를 종료했습니다. 녹화한 내용은 계속 저장합니다.", 8_000);
    }
    flushDirectCheckpoints(session);
  }

  function flushDirectCheckpoints(session: DirectRecordingSession): void {
    if (!session.confirmFirstFrame && !session.originalProbe && !session.checkpointSaving && session.pendingChunks.length) {
      session.checkpointSaving = true;
      session.checkpointSaveChain = saveDirectCheckpoints(session);
    }
  }

  function sendCheckpointMessage<T = undefined>(message: RuntimeMessage, signal: AbortSignal): Promise<MessageResponse<T>> {
    if (signal.aborted) return Promise.reject(signal.reason);
    let abort: () => void;
    return new Promise<MessageResponse<T>>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void sendRuntimeMessage<T>(message).then(resolve, reject);
    }).finally(() => signal.removeEventListener("abort", abort));
  }

  function waitBeforeBacklogWrite(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const timer = window.setTimeout(finish, ACTIVE_BACKLOG_WRITE_INTERVAL_MS);
      function finish(): void {
        window.clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  async function saveDirectCheckpoints(session: DirectRecordingSession): Promise<void> {
    try {
      const baseName = session.baseName ??= buildBaseName(session.createdAt);
      // Keep pacing new chunks that arrive while a failed original probe's backlog
      // drains. Once the queue empties the next save starts at normal speed.
      let drainingBacklog = false;
      let missedReply = false;
      while (session.pendingChunks.length > 0 && !session.cancelRequested) {
        drainingBacklog ||= session.originalStreamFallback === true && session.pendingChunks.length > 1;
        const { blob, capturedAt, pausedMs, originalSavedThrough } = session.pendingChunks.shift()!;
        const paceBacklog = drainingBacklog && !session.stopRequested && !document.hidden;
        const maxBytes = paceBacklog ? MAX_ACTIVE_BACKLOG_SLICE_BYTES : MAX_RECORDING_MESSAGE_BLOB_BYTES;
        const ranges = getRecordingChunkSliceRanges(blob.size, maxBytes);
        for (const [rangeIndex, range] of ranges.entries()) {
          if (paceBacklog && !session.stopRequested && !document.hidden) await waitBeforeBacklogWrite(session.checkpointAbort.signal);
          if (session.cancelRequested) {
            return;
          }

          const dataUrl = await readBlobAsDataUrl(blob.slice(range.start, range.end, blob.type), session.checkpointAbort.signal);
          if (session.cancelRequested) {
            return;
          }
          const deadline = AbortSignal.timeout(missedReply ? MILLISECONDS_PER_SECOND : CHECKPOINT_REPLY_TIMEOUT_MS);
          const chunkIndex = ++session.checkpointIndex;
          const chunkId = `${session.recordingId}:chunk:${String(chunkIndex).padStart(CHUNK_INDEX_DIGITS, "0")}`;
          const firstChunk = chunkIndex === 1;
          const firstScreenChunk = firstChunk && session.originalStreamStart === undefined;
          const response = await sendCheckpointMessage({
            type: "STORE_RECORDING_CHUNK",
            chunk: {
              id: chunkId,
              recordingId: session.recordingId,
              index: chunkIndex,
              mimeType: session.mimeType,
              extension: session.extension,
              baseName,
              createdAt: session.createdAt,
              capturedAt,
              pausedMs,
              originalSavedThrough,
              completesBlob: rangeIndex === ranges.length - 1,
              frameRate: firstScreenChunk
                ? session.settings.enable60fps ? HIGH_RECORDING_FRAME_RATE : STANDARD_RECORDING_FRAME_RATE
                : undefined,
              videoBitsPerSecond: firstScreenChunk ? session.settings.videoBitsPerSecond : undefined,
              inspectStartup: firstChunk ? session.inspectStartup : undefined,
              preserveAudioStart: firstScreenChunk ? session.preserveAudioStart : undefined,
              repairVideoGaps: session.repairVideoGaps,
              originalStreamStart: firstChunk ? session.originalStreamStart : undefined,
              originalStreamFallback: firstChunk ? session.originalStreamFallback : undefined,
              dataUrl,
            },
          }, AbortSignal.any([session.checkpointAbort.signal, deadline])).catch(error => {
            if (!deadline.aborted || error !== deadline.reason || session.checkpointAbort.signal.aborted) throw error;
            // A lost reply does not imply a failed write. Verify the same ID
            // without resending the blob or dropping later queued pictures.
            missedReply = true;
            return sendCheckpointMessage({
              type: "CONFIRM_RECORDING_CHUNK", recordingId: session.recordingId, chunkId, index: chunkIndex,
              size: range.end - range.start,
            }, AbortSignal.any([session.checkpointAbort.signal, AbortSignal.timeout(CHECKPOINT_REPLY_TIMEOUT_MS)]));
          });
          if (!response.ok) {
            throw new Error(response.error);
          }
        }
        session.pendingBytes = Math.max(0, session.pendingBytes - blob.size);
      }
    } catch (error) {
      if (!session.cancelRequested) {
        session.checkpointError ??= error instanceof Error ? error : new Error("녹화 체크포인트를 저장하지 못했습니다.");
        if (!session.stopRequested) void stopAndSaveRecording(session).catch(ignoreRecordingRejection);
      }
    } finally {
      session.pendingChunks.length = 0;
      session.pendingBytes = 0;
      session.checkpointSaving = false;
    }
  }

  function cleanupDirectRecordingSession(session: DirectRecordingSession): void {
    releaseDirectRecordingCapture(session);
    if (directSession === session) {
      directSession = null;
    }
  }

  function recordingMetadata(session: DirectRecordingSession) {
    return {
      pausedMs: recordingTime.pausedDurationMs(session, session.endedAt ?? Date.now()) || undefined,
      startupTrimSeconds: session.startupTrimSeconds,
      inspectStartup: session.inspectStartup,
      repairVideoGaps: session.repairVideoGaps,
      // The confirmed last fragment supersedes this stop position on finalization.
      originalStreamEnd: session.originalStreamEnd ?? session.originalPosition?.(),
    };
  }

  async function finalizeDirectRecording(session: DirectRecordingSession): Promise<void> {
    const response = await sendCheckpointMessage({
      type: "FINALIZE_RECORDING",
      recordingId: session.recordingId,
      endedAt: session.endedAt ?? Date.now(),
      ...recordingMetadata(session),
    }, AbortSignal.any([session.checkpointAbort.signal, AbortSignal.timeout(FINALIZE_REPLY_TIMEOUT_MS)]));
    if (!response.ok) {
      // Let finishDirectRecording route this failure through checkpoint recovery too.
      throw new Error(response.error);
    }
    if (session.inspectStartup) savedFirstScreenRecording = true;
    cleanupDirectRecordingSession(session);
    session.resolveFinish();
  }

  function abortDirectRecordingSession(session: DirectRecordingSession): void {
    session.cancelRequested = true;
    session.stopRequested = true;
    requestDirectPartStop(session);
    // Cancelled recordings do not need the final data or a delayed stop callback.
    releaseDirectRecordingRecorder(session);
    session.pendingChunks.length = 0;
    session.pendingBytes = 0;
    session.checkpointAbort.abort();
    cleanupDirectRecordingSession(session);
  }

  function cancelDirectRecordingSession(session: DirectRecordingSession): void {
    abortDirectRecordingSession(session);
    session.resolveFinish();
  }

  function failDirectRecordingSession(session: DirectRecordingSession, error: Error): void {
    if (session.cancelRequested) return;
    // Keep accepted chunks and the final data event on a capture failure.
    // A failed writer or finalization instead recovers the persisted prefix.
    if (!session.finishing && session.recorder && !session.checkpointError && (directSession === session || session.handoff)) {
      session.captureError ??= error;
      if (!session.stopRequested) void stopAndSaveRecording(session).catch(ignoreRecordingRejection);
      return;
    }
    abortDirectRecordingSession(session);
    void sendRuntimeMessage({ type: "RECORDING_ERROR", recordingId: session.recordingId, error: error.message })
      .then(response => {
        if (response.ok) session.resolveFinish();
        else session.rejectFinish(error);
      }, () => session.rejectFinish(error));
  }

  async function finishDirectRecording(session: DirectRecordingSession): Promise<void> {
    if (session.finishing || session.cancelRequested) return;
    session.finishing = true;
    if (directSession === session && !session.handoff) {
      // This includes native stop events, a live-stream limit and a lost connection.
      void beginRecordingHandoff(session).catch(ignoreRecordingRejection);
    }
    releaseDirectRecordingCapture(session);
    releaseDirectRecordingRecorder(session);
    try {
      if (!session.cancelRequested) {
        session.originalProbe = undefined;
        flushDirectCheckpoints(session);
        await session.checkpointSaveChain;
      }
      if (session.cancelRequested) {
        cancelDirectRecordingSession(session);
        return;
      }
      if (session.checkpointError) throw session.checkpointError;
      if (session.captureError) {
        if (!session.checkpointIndex) throw session.captureError;
        showPlayerFeedback("녹화가 중단되어 받은 구간까지 저장합니다.", 8_000);
      }
      await finalizeDirectRecording(session);
    } catch (error) {
      failDirectRecordingSession(session, error instanceof Error ? error : new Error("녹화 결과를 저장하지 못했습니다."));
    }
  }

  function stopDirectRecordingAfterSourceChange(session: DirectRecordingSession): void {
    if (directSession !== session || session.stopRequested) {
      return;
    }

    void stopDirectRecording(session.recordingId).catch(ignoreRecordingRejection);
  }

  function watchDirectRecordingSource(session: DirectRecordingSession) {
    const video = session.video;
    if (!video) return () => false;
    const stop = () => stopDirectRecordingAfterSourceChange(session);
    const sourceTracks = session.sourceStream?.getTracks() ?? [];
    const events = ["ended", "loadstart", "emptied"];
    const pauseAt = (at: number) => {
      if (session.stopRequested || session.cleanedUp || session.pausedAt !== undefined) return;
      session.pausedAt = at;
      // The second lookup starts at encoder confirmation, which can arrive
      // after the first picture. Recheck continuity then, not on a transient
      // waiting event while the encoder is still starting.
      if (session.startedAt !== undefined) session.originalProbe?.abort();
      if (session.recorder?.state === "recording") session.recorder.pause();
    };
    const pause = () => pauseAt(Date.now());
    const resume = () => {
      if (session.stopRequested || session.cleanedUp || video.paused || session.pausedAt === undefined) return;
      const at = Date.now();
      const pausedMs = recordingTime.pausedDurationMs(session, at);
      session.frameCapture?.resume(pausedMs - session.pausedMs);
      session.pausedMs = pausedMs;
      session.pausedAt = undefined;
      const recorder = session.recorder;
      if (recorder?.state === "paused") {
        if ("dispose" in recorder) recorder.resume(at, recordingTime.screenElapsedMs(session, at));
        else recorder.resume();
      }
    };
    session.resumeOnFrame = resume;
    video.addEventListener("pause", pause);
    video.addEventListener("waiting", pause);
    video.addEventListener("playing", resume);
    events.forEach(event => video.addEventListener(event, stop));
    sourceTracks.forEach((track) => track.addEventListener("ended", stop));
    session.sourceChangeCleanup = () => {
      video.removeEventListener("pause", pause);
      video.removeEventListener("waiting", pause);
      video.removeEventListener("playing", resume);
      events.forEach(event => video.removeEventListener(event, stop));
      sourceTracks.forEach((track) => track.removeEventListener("ended", stop));
    };

    // Some players freeze at a loop or a seek without emitting "waiting".
    // Measure the player itself. A busy encoder rejecting frames is not a pause.
    let position = video.currentTime;
    let frames: number | undefined = video.getVideoPlaybackQuality?.().totalVideoFrames;
    let lastProgressAt = Date.now();
    let stalled = false;
    let waitingSince: number | undefined;
    return (presented: boolean, frame?: number) => {
      const now = Date.now();
      const available = !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
      const advanced = available && (presented || video.currentTime !== position || frame !== frames);
      position = video.currentTime;
      frames = frame;
      if (advanced || video.paused) {
        lastProgressAt = now;
        stalled = false;
      }
      if (video.paused) {
        waitingSince = undefined;
        if (session.firstFrameAt !== undefined) pauseAt(now);
        return false;
      }
      if (!advanced && session.firstFrameAt !== undefined && now - lastProgressAt >= 250) {
        stalled = true;
        pauseAt(lastProgressAt);
      }
      // With only the current picture buffered, a moving player can still
      // deliver a real frame without a presentation callback (e.g. hidden tab).
      const ready = available && !stalled && (advanced || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA);
      if (session.startOnFrame && !ready) {
        waitingSince ??= now;
        if (now - waitingSince >= 10 * MILLISECONDS_PER_SECOND) {
          failDirectRecordingSession(session, new Error("영상 재생이 멈춰 녹화를 시작하지 못했습니다. 재생 후 다시 시도하세요."));
        }
      }
      return ready;
    };
  }

  async function startDirectPart(session: DirectRecordingSession, useHevc = false, onStarted?: () => void, preferSoftware = false, bufferedAudio?: BufferedAudio, prepareNativeOutput?: () => void): Promise<void> {
    session.closingPart = false;

    const output = session.outputStream;
    if (!output) throw new Error("녹화 화면을 준비하지 못했습니다.");
    const retryWithDefaultCodec = async () => {
      releaseDirectRecordingRecorder(session);
      session.mimeType = selectDirectMimeType({ ...session.settings, recordingCodec: "auto" }).mimeType;
      showPlayerFeedback("H.265를 시작할 수 없어 기본 코덱으로 녹화합니다.", 8_000);
      return startDirectPart(session, false, onStarted);
    };
    const canvas = session.canvas;
    const software = preferSoftware && canvas
      ? await prepareSoftwareRecorder(output, canvas.width, canvas.height, session.extension,
        session.settings.videoBitsPerSecond, session.checkpointAbort.signal, !session.video?.sinkId, session.frameCapture, bufferedAudio,
        session.mimeType, session.settings.enable60fps) : null;
    if (!software && bufferedAudio) {
      session.frameCapture?.discardOpening();
      bufferedAudio.close();
    }
    if (!software && preferSoftware && !session.cancelRequested && requiresHardwareDiscovery(session.mimeType, session.extension, useHevc)) {
      await checkDirectRecordingEncoder();
    }
    if (session.cancelRequested) {
      software?.dispose();
      return;
    }
    const retryWithNativeRecorder = async () => {
      releaseDirectRecordingRecorder(session);
      await checkDirectRecordingEncoder();
      if (session.cancelRequested) return;
      if (session.stopRequested) throw new Error("녹화 시작 전에 방송 영상이 바뀌었습니다.");
      prepareNativeOutput?.();
      await startDirectPart(session, useHevc, onStarted);
    };
    try {
      if (!software) prepareNativeOutput?.();
      const recorder = software ?? new MediaRecorder(output, {
        mimeType: session.mimeType,
        videoBitsPerSecond: session.settings.videoBitsPerSecond,
        audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
        ...(session.stabilizeStartup ? { videoKeyFrameIntervalDuration: MILLISECONDS_PER_SECOND } : {}),
      });
      session.recorder = recorder;
      // Use the oldest picture actually retained, even if preparation outlasted the queue.
      const first = software && session.frameCapture?.firstPicture;
      if (first) {
        session.firstFrameAt = first.at;
        session.firstFramePosition = first.position;
      } else if (!software || (session.firstFrameAt !== undefined && session.firstFrameAt < software.captureStartedAt)) {
        session.firstFrameAt = software?.captureStartedAt;
        session.firstFramePosition = undefined;
        session.pausedMs = 0;
      }
      const confirmStart = () => {
        session.confirmFirstFrame = undefined;
        markDirectRecordingStarted(session, session.firstFrameAt);
        // Native audio may have arrived before the first picture fixed createdAt.
        if (session.pendingChunks.length) flushDirectCheckpoints(session);
        if (session.startedAt && !session.stopRequested && !session.cancelRequested) onStarted?.();
      };
      recorder.onstart = () => {
        recorder.onstart = null;
        session.mimeType = recorder.mimeType || session.mimeType;
        // Audio can trigger onstart before the player supplies a video frame.
        if (session.firstFrameAt !== undefined) confirmStart();
        else session.confirmFirstFrame = confirmStart;
      };

      recorder.ondataavailable = (event: { data: Blob }) => {
        if (event.data.size <= 0 || session.cancelRequested) return;
        queueDirectChunkCheckpoint(session, event.data);
      };

      recorder.onerror = () => {
        if ((software || useHevc) && !session.startedAt && !session.stopRequested && !session.cancelRequested
          && !session.checkpointIndex && !session.recordedBytes && !session.pendingChunks.length) {
          void (software ? retryWithNativeRecorder() : retryWithDefaultCodec()).catch(error => failDirectRecordingSession(session, error));
        } else {
          failDirectRecordingSession(session, new Error("녹화 중 오류가 발생했습니다."));
        }
      };
      session.finishAfterStop = timedOut => {
        if (timedOut) showPlayerFeedback("녹화 종료 신호가 늦어 받은 영상까지 저장합니다.", 8_000);
        void finishDirectRecording(session);
      };
      recorder.onstop = () => session.finishAfterStop?.();

      if (software) {
        software.ongap = () => { session.repairVideoGaps = true; };
        software.start(session.firstFrameAt);
      } else {
        recorder.start(MILLISECONDS_PER_SECOND);
      }
      if (session.pausedAt !== undefined && recorder.state === "recording") recorder.pause();
    } catch (error) {
      if (software) return retryWithNativeRecorder();
      if (useHevc) return retryWithDefaultCodec();
      throw error;
    }
  }

  // A handler created inside startDirectRecording retains its canvas/video scope until saving finishes.
  function ignoreRecordingRejection(): void {}

  function handleVideoFrameError(recordingId: string, error: Error): void {
    if (directSession?.recordingId === recordingId) failDirectRecordingSession(directSession, error);
  }

  let recordingEncoderCheck: Promise<void> | undefined;

  function checkDirectRecordingEncoder(): Promise<void> {
    return recordingEncoderCheck ??= prepareRecordingEncoder().catch(error => {
      recordingEncoderCheck = undefined;
      throw error;
    });
  }

  function requiresHardwareDiscovery(mimeType: string, extension: "webm" | "mp4", hevc = false): boolean {
    return !hevc && (extension === "mp4" || mimeType.includes("avc1"));
  }

  async function prepareDirectRecordingEncoder(settings: Settings, sourceUsesHevc = false, preferSoftware = false): Promise<ReturnType<typeof selectDirectMimeType>> {
    const mime = selectDirectMimeType(settings, sourceUsesHevc);
    if (!preferSoftware && requiresHardwareDiscovery(mime.mimeType, mime.extension, mime.hevc)) await checkDirectRecordingEncoder();
    return mime;
  }

  function createRecordingSession(
    command: Extract<ContentCommand, { type: "START_DIRECT_RECORDING" }>,
    video: HTMLVideoElement,
    mimeType: string,
    extension: "webm" | "mp4",
  ): DirectRecordingSession {
    let resolveFinish!: () => void;
    let rejectFinish!: (error: Error) => void;
    const finishPromise = new Promise<void>((resolve, reject) => {
      resolveFinish = resolve;
      rejectFinish = reject;
    });
    void finishPromise.catch(ignoreRecordingRejection);
    return {
      recordingId: command.recordingId,
      settings: command.settings,
      video,
      canvas: null,
      mimeType,
      extension,
      checkpointIndex: 0,
      checkpointSaveChain: Promise.resolve(),
      pendingChunks: [],
      pendingBytes: 0,
      recordedBytes: 0,
      checkpointSaving: false,
      checkpointAbort: new AbortController(),
      createdAt: Date.now(),
      pausedMs: 0,
      stopRequested: false,
      cancelRequested: false,
      cleanedUp: false,
      closingPart: false,
      finishPromise,
      resolveFinish,
      rejectFinish,
      placements: [],
    };
  }

  function markDirectRecordingStarted(session: DirectRecordingSession, startedAt = Date.now()): void {
    if (directSession !== session || session.startedAt || session.stopRequested || session.cancelRequested) return;
    session.startedAt = session.createdAt = startedAt;
    session.baseName = buildBaseName(session.startedAt);
    syncRecordingCommandButtons();
    void sendRuntimeMessage({
      type: "RECORDING_STARTED",
      recordingId: session.recordingId,
      startedAt: session.startedAt,
    }).catch(ignoreRecordingRejection);
  }

  async function syncStartedRecording(session: DirectRecordingSession): Promise<void> {
    const { recordingState } = await loadState();
    if (directSession !== session) return;
    renderRecordingState(recordingState);
  }

  async function startOriginalRecording(command: Extract<ContentCommand, { type: "START_DIRECT_RECORDING" }>, video: HTMLVideoElement, fallback: DirectRecordingSession, probe: AbortController, bufferedOnly = false, opening?: RecordingOpening): Promise<void> {
    const src = video.currentSrc;
    if (video.paused || !src.startsWith("blob:") || (video.duration !== Infinity && !location.pathname.startsWith("/live/"))) {
      return;
    }
    if (command.playback && command.playback.src !== src) return;
    const now = Date.now();
    const requestedAt = bufferedOnly ? command.playback?.requestedAt : fallback.startedAt;
    const position = bufferedOnly ? command.playback?.position : fallback.firstFramePosition;
    const elapsed = requestedAt === undefined ? Infinity : (now - requestedAt) / MILLISECONDS_PER_SECOND;
    // A seek or source change during setup invalidates the earlier playback position.
    const aligned = (start: number, seconds: number) =>
      Math.abs(video.currentTime - (start + seconds * video.playbackRate)) < 0.25;
    const continuous = position !== undefined && elapsed >= 0 && elapsed < 3 && aligned(position, elapsed);
    // The fallback already owns the beginning. A newer original would silently
    // discard those frames while keeping the earlier timer and filename.
    if (!bufferedOnly && !continuous) return;
    const startTime = continuous ? position : video.currentTime;
    const playbackResolution = { width: video.videoWidth, height: video.videoHeight };
    const startedAt = continuous ? requestedAt : now;
    if (!Number.isFinite(startTime) || startTime < 0) return;
    const abortOnSeek = () => probe.abort();
    video.addEventListener("seeking", abortOnSeek);
    let timeout = window.setTimeout(() => probe.abort(), bufferedOnly ? ORIGINAL_START_WINDOW_MS : 5_000);
    let source;
    let offset: number;
    let start: number;
    try {
      const response = await sendCheckpointMessage<OriginalStreamProbe>({ type: "READ_STREAM_OFFSET", src, bufferedOnly: bufferedOnly ? true : undefined }, probe.signal);
      if (!response.ok || !response.data || !Number.isFinite(response.data.offset) || video.currentSrc !== src) return;
      offset = response.data.offset;
      start = startTime - offset;
      if (start < 0) return;
      // Only a real candidate gets a separate fragment-read deadline. A slow
      // extension round trip must not consume its entire budget while we buffer.
      if (bufferedOnly && opening?.active && response.data.playlists.length) {
        window.clearTimeout(timeout);
        timeout = window.setTimeout(() => probe.abort(), 2 * ORIGINAL_START_WINDOW_MS);
      }
      source = await openMatchingOriginalStream(response.data.playlists, start, probe.signal, !bufferedOnly, command.settings.originalStreamUnlimited, playbackResolution);
    } catch {
      return;
    } finally {
      window.clearTimeout(timeout);
      video.removeEventListener("seeking", abortOnSeek);
    }

    if (directSession !== fallback || fallback.stopRequested || fallback.cancelRequested || probe.signal.aborted) return;
    if (video.currentSrc !== src || video.seeking || video.paused || fallback.pausedAt !== undefined) return;
    // A pause spanning encoder confirmation can outlast the lookup itself.
    // Never replace the captured prefix with a discontinuous original.
    if (!bufferedOnly && fallback.pausedMs > 0 && !aligned(startTime, elapsed + (Date.now() - now) / MILLISECONDS_PER_SECOND)) return;
    const session = createRecordingSession(command, video, "video/mp4", "mp4");
    session.startedAt = fallback.startedAt;
    session.createdAt = fallback.createdAt;
    session.baseName = fallback.baseName;
    session.checkpointAbort = probe;
    session.originalStreamStart = start;
    let end: number | undefined;
    let lastPlaybackTime = video.currentTime;
    const updatePlaybackTime = () => { if (!video.seeking && video.currentSrc === src) lastPlaybackTime = video.currentTime; };
    session.originalPosition = () => end ?? ((video.currentSrc === src && !video.seeking ? video.currentTime : lastPlaybackTime) - offset);
    session.stopOriginalStream = () => {
      const position = video.currentSrc === src && !video.seeking ? Math.max(video.currentTime, lastPlaybackTime) : lastPlaybackTime;
      end ??= Math.max(start + 1 / STANDARD_RECORDING_FRAME_RATE, position - offset);
      source.stop();
    };
    const stop = () => stopDirectRecordingAfterSourceChange(session);
    const stopEvents = ["ended", "loadstart", "emptied", "seeking", "resize"];
    // A ready original can start before the player ever supplies a capture stream.
    const disconnect = watchPlayerDetachment(video, () => {
      if (directSession === session) handleDetachedPlayer(video);
    });
    stopEvents.forEach(event => video.addEventListener(event, stop));
    video.addEventListener("timeupdate", updatePlaybackTime);
    session.sourceChangeCleanup = () => {
      disconnect?.();
      stopEvents.forEach(event => video.removeEventListener(event, stop));
      video.removeEventListener("timeupdate", updatePlaybackTime);
    };
    // Neither path has written a checkpoint yet. Commit to the original once its first fragment is ready.
    fallback.originalProbe = undefined;
    cancelDirectRecordingSession(fallback);
    directSession = session;
    markDirectRecordingStarted(session, startedAt);
    let saved = false;
    void source.record(async (blob, savedThrough) => {
      queueDirectChunkCheckpoint(session, blob, savedThrough);
      await session.checkpointSaveChain;
      if (session.checkpointError) throw session.checkpointError;
      saved = true;
    }, () => video.currentTime - offset, () => end).then(async last => {
      if (session.cancelRequested) return;
      if (!session.stopRequested && !command.settings.originalStreamUnlimited) {
        showPlayerFeedback(`최대 녹화 시간인 ${MAX_ORIGINAL_STREAM_SECONDS / SECONDS_PER_MINUTE}분에 도달해 저장합니다.`, 8_000);
      }
      if (end !== undefined && last < end - 1 / STANDARD_RECORDING_FRAME_RATE) {
        showPlayerFeedback("마지막 방송 조각이 늦어 먼저 받은 구간까지 저장합니다.", 8_000);
      }
      session.originalStreamEnd = last;
      await finishDirectRecording(session);
    }, async () => {
      if (session.cancelRequested) return;
      if (saved && !session.checkpointError) {
        showPlayerFeedback("원본 연결이 끊겨 받은 구간까지 저장합니다.", 8_000);
        await finishDirectRecording(session);
      } else {
        failDirectRecordingSession(session, new Error("원본 방송을 저장하지 못했습니다."));
      }
    });
    await syncStartedRecording(session).catch(ignoreRecordingRejection);
  }

  function tryOriginalRecording(command: Extract<ContentCommand, { type: "START_DIRECT_RECORDING" }>, video: HTMLVideoElement, session: DirectRecordingSession, probe: AbortController): void {
    void startOriginalRecording(command, video, session, probe).then(() => {
      if (directSession !== session) {
        if (directSession?.recordingId === session.recordingId) showPlayerFeedback("원본 저장 중");
        return;
      }
      if (!session.stopRequested) {
        const format = session.extension === "webm" ? "WebM" : "MP4";
        showPlayerFeedback(`원본을 찾지 못해 화면으로 저장합니다 · ${format}`);
      }
    }).catch(ignoreRecordingRejection).finally(() => {
      if (session.originalProbe !== probe) return;
      session.originalProbe = undefined;
      if (directSession === session && !session.cancelRequested) flushDirectCheckpoints(session);
    });
  }

  async function startDirectRecording(command: Extract<ContentCommand, { type: "START_DIRECT_RECORDING" }>, opening?: RecordingOpening): Promise<MessageResponse> {
    if (directSession && !directSession.stopRequested) {
      cancelDirectRecordingSession(directSession);
    }

    const video = findPrimaryVideoElement();
    if (!video) {
      opening?.close();
      return { ok: false, error: "재생 중인 영상을 찾지 못했습니다." };
    }

    const pending = createRecordingSession(command, video, "video/mp4", "mp4");
    directSession = pending;
    if (opening) pending.checkpointAbort.signal.addEventListener("abort", opening.close, { once: true });
    try {
      if (!await waitForCurrentVideoFrame(video)) {
        return { ok: false, error: "영상 프레임이 아직 준비되지 않았습니다. 잠시 후 다시 시도하세요." };
      }
      if (pending.cancelRequested) return { ok: false, error: "녹화 시작이 취소되었습니다." };
      if (!command.settings.allowMutedRecording && (video.muted || video.volume === 0)) {
        return { ok: false, error: "영상이 음소거되어 녹화할 수 없습니다." };
      }
      if (command.fullPlayer && command.settings.enableOriginalStreamRecording) {
        const probe = pending.originalProbe = new AbortController();
        const request = !command.playback && opening?.video === video ? { ...command, playback: opening.playback } : command;
        await startOriginalRecording(request, video, pending, probe, true, opening);
        if (directSession !== pending && directSession?.recordingId === pending.recordingId) {
          if (!directSession.stopRequested) showPlayerFeedback("원본 저장 중");
          return { ok: true };
        }
        if (pending.cancelRequested) return { ok: false, error: "녹화 시작이 취소되었습니다." };
        probe.abort();
      }
      return await startScreenRecording(command, video, pending, opening);
    } finally {
      if (opening) {
        pending.checkpointAbort.signal.removeEventListener("abort", opening.close);
        opening.close();
      }
      if (directSession === pending && !pending.outputStream) cancelDirectRecordingSession(pending);
    }
  }

  async function startScreenRecording(command: Extract<ContentCommand, { type: "START_DIRECT_RECORDING" }>, video: HTMLVideoElement, pending: DirectRecordingSession, opening?: RecordingOpening): Promise<MessageResponse> {
    const originalProbe = pending.originalProbe ? new AbortController() : undefined;
    const sourceUsesHevc = command.settings.recordingCodec === "hevc" && playbackUsesHevc(video);
    const preferSoftware = canUseSoftwareRecording(video, command.settings, Boolean(command.fullPlayer));
    const mime = await prepareDirectRecordingEncoder(command.settings, sourceUsesHevc, preferSoftware);
    if (pending.cancelRequested) return { ok: false, error: "녹화 시작이 취소되었습니다." };
    if (sourceUsesHevc && !mime.hevc) {
      showPlayerFeedback("이 환경에서 H.265 인코딩을 지원하지 않아 기본 코덱으로 녹화합니다.", 8_000);
    }

    const sourceRegions = (command.regions?.length ? command.regions : [command.region]).slice(0, getRegionLimit(command.settings));
    const crops = sourceRegions
      .map((region) => computeDirectCropFromSelection(region, video))
      .filter((crop): crop is DirectCrop => crop !== null);
    if (crops.length === 0) {
      return { ok: false, error: "선택 영역이 영상 밖에 있습니다." };
    }

    const layout = computeDirectLayout(crops, preferSoftware);
    const output = layout.output;

    const canvas = document.createElement("canvas");
    canvas.width = output.width;
    canvas.height = output.height;

    const frameRate = command.settings.enable60fps ? HIGH_RECORDING_FRAME_RATE : STANDARD_RECORDING_FRAME_RATE;
    const frameInterval = MILLISECONDS_PER_SECOND / frameRate;
    // The worker takes the composited picture directly, including a multi-region MP4.
    const useFrameCapture = preferSoftware || (crops.length === 1 && (mime.extension !== RECORDING_FORMAT.mp4 || command.fullPlayer));
    const onFrameError = handleVideoFrameError.bind(null, command.recordingId);
    const buffered = preferSoftware ? opening?.take(video, layout, onFrameError) : undefined;
    let frameCapture = useFrameCapture
      ? buffered?.frames ?? createVideoFrameCapture(video, onFrameError, frameInterval)
      : null;
    const snapshotOnStart = Boolean((command.fullPlayer || preferSoftware) && frameCapture);
    // A desynchronized canvas can be overwritten while a queued frame still
    // refers to it. Transfer ownership of each completed drawing instead.
    let surface = preferSoftware && frameCapture && typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(output.width, output.height) : canvas;
    let context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
    const paintCanvas = (placements: DirectCropPlacement[]) => {
      context ??= "transferToImageBitmap" in surface
        ? surface.getContext("2d", { alpha: false })
        : surface.getContext("2d", { alpha: false, desynchronized: !preferSoftware });
      if (!context) throw new Error("녹화 화면을 준비하지 못했습니다.");
      drawRecordingLayout(context, video, placements);
      return surface;
    };
    const paintPlacements = (placements: DirectCropPlacement[], frameReported = true) => {
      if (frameCapture) {
        const crop = placements[0]?.crop;
        // Only an unscaled full picture can keep its original pixel layout.
        const { recorder, startedAt } = pending;
        const opening = snapshotOnStart && startedAt === undefined;
        const fullSource = command.fullPlayer && video.playbackRate > 0
          && crop?.x === 0 && crop.y === 0 && crop.width === output.width && crop.height === output.height
          && video.videoWidth === output.width && video.videoHeight === output.height;
        const mode = opening ? "opening" : fullSource && recorder && "dispose" in recorder ? "direct" : "canvas";
        return frameCapture.paint(() => paintCanvas(placements), frameReported, mode, fullSource);
      }
      canvasTrack?.requestFrame();
      paintCanvas(placements);
      return true;
    };

    const manualCanvasCapture = typeof CanvasCaptureMediaStreamTrack !== "undefined"
      && typeof CanvasCaptureMediaStreamTrack.prototype.requestFrame === "function";
    let canvasTrack: CanvasCaptureMediaStreamTrack | undefined;
    const captureCanvas = () => {
      const stream = canvas.captureStream(manualCanvasCapture ? 0 : frameRate);
      if (manualCanvasCapture) canvasTrack = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
      return stream;
    };
    const canvasStream = frameCapture?.stream ?? captureCanvas();
    const releaseOutput = () => {
      frameCapture?.close();
      stopRecordingStream(canvasStream);
      canvas.width = 0;
      canvas.height = 0;
    };
    try {
      // A generator write before the recorder attaches can delay the first
      // usable picture. Only drawFrame may submit and timestamp that picture.
      if (!video.paused && !snapshotOnStart) paintPlacements(layout.placements);
    } catch {
      releaseOutput();
      return { ok: false, error: "녹화 화면을 준비하지 못했습니다." };
    }

    let sourceStream: MediaStream | null = null;
    try {
      sourceStream = buffered?.source ?? getVideoStream(video, handleDetachedPlayer);
    } catch {
      releaseOutput();
      return { ok: false, error: "이 브라우저에서는 현재 영상 녹화를 지원하지 않습니다." };
    }
    if (!sourceStream) {
      releaseOutput();
      return { ok: false, error: "이 브라우저에서는 현재 영상 녹화를 지원하지 않습니다." };
    }

    const tracks = [
      ...canvasStream.getVideoTracks(),
      ...sourceStream.getAudioTracks(),
    ];
    const outputStream = new MediaStream(tracks);
    // Native cropped MP4 cannot safely consume a generator in Chromium.
    // Switch only the video track before MediaRecorder attaches, including
    // retries after the worker accepted prepare but failed on its first frame.
    const prepareNativeOutput = () => {
      if (!frameCapture || command.fullPlayer) return;
      for (const track of outputStream.getVideoTracks()) outputStream.removeTrack(track);
      frameCapture.close();
      frameCapture = null;
      session.frameCapture = undefined;
      surface = canvas;
      context = null;
      outputStream.addTrack(captureCanvas().getVideoTracks()[0]);
    };
    let cropLayoutKey = getCropLayoutKey(crops);
    const layoutDependsOnlyOnVideoSize = sourceRegions.every(region => region.videoRelative);
    let layoutVideoWidth = video.videoWidth;
    let layoutVideoHeight = video.videoHeight;
    let lastPaintedFrame = -1;
    const stabilizeStartup = command.fullPlayer && (mime.hevc || mime.mimeType.includes("avc1"));
    let startupStartedAt: number | undefined;
    let lastStartupFrameAt = 0;
    let lastStartupMediaTime = video.currentTime;

    let canDrawFrame: ReturnType<typeof watchDirectRecordingSource>;
    const drawFrame = (fromVideoCallback = false) => {
      if (startupStartedAt !== undefined && (video.paused || video.seeking || session.pausedAt !== undefined)) startupStartedAt = undefined;
      if (session.cleanedUp) return false;
      const frame = video.getVideoPlaybackQuality?.().totalVideoFrames;
      if (!canDrawFrame(fromVideoCallback, frame)) return false;
      const frameReported = fromVideoCallback || frame === undefined || frame !== lastPaintedFrame;
      // Native capture can check the actual frame when the display counter lags.
      if (!frameCapture && !frameReported) return false;
      if (!layoutDependsOnlyOnVideoSize || layoutVideoWidth !== video.videoWidth || layoutVideoHeight !== video.videoHeight) {
        layoutVideoWidth = video.videoWidth;
        layoutVideoHeight = video.videoHeight;
        const nextCrops = sourceRegions
          .map((region) => computeDirectCropFromSelection(region, video))
          .filter((crop): crop is DirectCrop => crop !== null);
        const nextCropLayoutKey = getCropLayoutKey(nextCrops);
        if (nextCrops.length > 0 && nextCropLayoutKey !== cropLayoutKey) {
          cropLayoutKey = nextCropLayoutKey;
          const nextLayout = computeDirectLayout(nextCrops);
          const scale = Math.min(output.width / nextLayout.output.width, output.height / nextLayout.output.height);
          const width = nextLayout.output.width * scale;
          const height = nextLayout.output.height * scale;
          session.placements = scaleLayout(nextLayout, scale, Math.round((output.width - width) / 2), Math.round((output.height - height) / 2));
        }
      }
      try {
        session.resumeOnFrame?.();
        session.startOnFrame?.();
        // A cold canvas can take time to paint. Keep the position and clock
        // from the same instant, and commit them only for an accepted frame.
        const first = !session.startedAt && session.firstFrameAt === undefined
          && (session.recorder?.state === "recording" || (!session.recorder && session.collectingOpening))
          ? { at: Date.now(), position: video.currentTime } : undefined;
        if (!paintPlacements(session.placements, frameReported)) return false;
        if (first) {
          session.firstFrameAt = first.at;
          session.firstFramePosition = first.position;
          session.confirmFirstFrame?.();
        }
      } catch (error) {
        failDirectRecordingSession(session, error instanceof Error ? error : new Error("녹화 프레임을 준비하지 못했습니다."));
        return false;
      }
      lastPaintedFrame = frame ?? -1;
      if (startupStartedAt !== undefined) {
        const now = performance.now();
        const elapsedSeconds = (now - startupStartedAt) / MILLISECONDS_PER_SECOND;
        const gapMs = now - lastStartupFrameAt;
        if (elapsedSeconds <= STARTUP_TRIM_MAX_SECONDS && gapMs >= STARTUP_FRAME_GAP_MS && video.currentTime >= lastStartupMediaTime) {
          session.inspectStartup = true;
          session.startupTrimSeconds = Math.max(STARTUP_TRIM_MIN_SECONDS, elapsedSeconds);
        } else if (elapsedSeconds <= STARTUP_SHORT_STALL_WINDOW_SECONDS && gapMs >= STARTUP_SHORT_STALL_SECONDS * MILLISECONDS_PER_SECOND) {
          session.inspectStartup = true;
        }
        if (elapsedSeconds > STARTUP_STALL_WINDOW_SECONDS) {
          startupStartedAt = undefined;
        }
        lastStartupFrameAt = now;
        lastStartupMediaTime = video.currentTime;
      }
      return true;
    };

    const session: DirectRecordingSession = Object.assign(pending, {
      fullPlayer: command.fullPlayer,
      collectingOpening: false,
      mimeType: mime.mimeType,
      extension: mime.extension,
      originalStreamFallback: originalProbe ? true : undefined,
      originalProbe,
      sourceStream,
      outputStream,
      canvas,
      frameCapture: frameCapture ?? undefined,
      preserveAudioStart: buffered?.sound.history ? true as const : undefined,
      stabilizeStartup,
      inspectStartup: stabilizeStartup && !savedFirstScreenRecording ? true as const : undefined,
      placements: layout.placements,
    } satisfies Partial<DirectRecordingSession>);

    directSession = session;
    try {
      canDrawFrame = watchDirectRecordingSource(session);
      const start = () => {
        session.startOnFrame = undefined;
        session.collectingOpening = preferSoftware;
        if (stabilizeStartup) startupStartedAt = lastStartupFrameAt = performance.now();
        return startDirectPart(session, mime.hevc, originalProbe ? () => tryOriginalRecording(command, video, session, originalProbe) : undefined,
          preferSoftware, buffered?.sound, preferSoftware ? prepareNativeOutput : undefined);
      };
      const useVideoCallbacks = typeof video.requestVideoFrameCallback === "function";
      const drawingStartedAt = performance.now();
      let lastVideoCallbackAt = drawingStartedAt;
      let lastPaintAt = lastVideoCallbackAt;
      let pausedMs = session.pausedMs;
      let nextDrawAt: number | undefined;
      let previousMediaTime = -Infinity;
      let previousPlaybackRate = 0;
      const recordFrame = (now: number) => {
        if (pausedMs === session.pausedMs && !session.repairVideoGaps && recordingTime.isRecordingGap(
          recordingTime.screenDurationMs(drawingStartedAt, lastPaintAt, session.pausedMs) / MILLISECONDS_PER_SECOND, (now - lastPaintAt) / MILLISECONDS_PER_SECOND)) {
          session.repairVideoGaps = true;
        }
        pausedMs = session.pausedMs;
        lastPaintAt = now;
      };
      const drawOnVideoFrame: VideoFrameRequestCallback = (now, { mediaTime }) => {
        session.drawFrameCallbackId = undefined;
        lastVideoCallbackAt = now;
        if (!document.hidden) {
          const playbackRate = Math.abs(video.playbackRate) || 1;
          if (mediaTime < previousMediaTime || playbackRate !== previousPlaybackRate) nextDrawAt = undefined;
          previousMediaTime = mediaTime;
          previousPlaybackRate = playbackRate;
          // Display refresh can round consecutive 30fps frames to 30ms and 40ms.
          const frameTime = mediaTime * MILLISECONDS_PER_SECOND / playbackRate;
          const next = getNextRecordingFrameDeadline(frameTime, nextDrawAt ?? frameTime, frameInterval);
          if (next !== undefined && drawFrame(true)) {
            recordFrame(now);
            nextDrawAt = next;
          }
        }
        if (!session.cleanedUp) session.drawFrameCallbackId = video.requestVideoFrameCallback(drawOnVideoFrame);
      };
      if (useVideoCallbacks) session.drawFrameCallbackId = video.requestVideoFrameCallback(drawOnVideoFrame);
      session.drawTimerId = window.setInterval(() => {
        const now = performance.now();
        const withoutPresentation = !useVideoCallbacks || document.hidden;
        if (now - lastPaintAt < frameInterval / 2) return;
        if ((withoutPresentation || now - lastVideoCallbackAt >= frameInterval) && drawFrame()) {
          recordFrame(now);
        }
      }, Math.round(frameInterval));
      if (video.paused || video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        // A paused player may have a displayable frame, but there is no recording
        // clock yet. Leave the command responsive and arm both tracks together.
        session.startOnFrame = () => {
          void start().catch(error => failDirectRecordingSession(session, error));
        };
      } else {
        // startDirectPart starts MediaRecorder or attaches the worker's track
        // processors synchronously. Include this picture before the next repaint.
        const starting = start();
        if (snapshotOnStart && drawFrame()) recordFrame(performance.now());
        await starting;
      }
      if (session.cancelRequested && directSession?.recordingId !== command.recordingId) {
        return { ok: false, error: "녹화 시작이 취소되었습니다." };
      }
      await syncStartedRecording(session);
      return { ok: true };
    } catch (error) {
      abortDirectRecordingSession(session);
      session.rejectFinish(error instanceof Error ? error : new Error("녹화를 시작하지 못했습니다."));
      throw error;
    }
  }

  async function stopDirectRecording(recordingId?: string): Promise<MessageResponse> {
    const session = directSession;
    if (recordingId && session && session.recordingId !== recordingId) {
      return { ok: true };
    }
    if (!session) {
      if (recordingId && saving.has(recordingId)) return { ok: true };
      return { ok: false, error: "진행 중인 녹화가 없습니다." };
    }
    if (session.handoff) {
      await session.handoff;
      return { ok: true };
    }
    if (!session.startedAt && !session.recorder && !session.stopOriginalStream) {
      // A deferred start can already have acknowledged START_DIRECT_RECORDING.
      // Drop our local reference before the background's cancellation callback.
      cancelDirectRecordingSession(session);
      return sendRuntimeMessage({ type: "CANCEL_RECORDING", recordingId: session.recordingId });
    }

    await stopAndSaveRecording(session);
    return { ok: true };
  }

  function stopAndSaveRecording(session: DirectRecordingSession): Promise<void> {
    if (session.handoff) return session.handoff;
    const handoff = beginRecordingHandoff(session);
    try {
      requestDirectPartStop(session);
    } catch (error) {
      session.captureError ??= error instanceof Error ? error : new Error("녹화 종료 중 오류가 발생했습니다.");
      void finishDirectRecording(session);
    }
    return handoff;
  }

  function beginRecordingHandoff(session: DirectRecordingSession): Promise<void> {
    if (session.handoff) return session.handoff;
    session.stopRequested = true;
    session.endedAt ??= Date.now();
    const id = session.recordingId;
    saving.set(id, session.fullPlayer ?? true);
    const finished = session.finishPromise.finally(() => {
      saving.delete(id);
      syncRecordingCommandButtons();
    });
    void finished.catch(ignoreRecordingRejection);
    // The old handlers keep their session until the final blob is committed.
    // If persisting the handoff fails, stay attached and use normal recovery.
    session.handoff = Promise.race([finished.then(() => undefined), sendRuntimeMessage({
      type: "RECORDING_STOPPING", recordingId: id, endedAt: session.endedAt, metadata: recordingMetadata(session),
    }).catch(() => undefined)]).then(detached => {
      if (!detached?.ok) return finished;
      if (directSession === session) directSession = null;
      void finished.catch(() => showPlayerFeedback("이전 녹화 저장에 실패해 복구를 시도합니다.", 8_000));
      return undefined;
    });
    return session.handoff;
  }

  async function cancelDirectRecording(recordingId?: string): Promise<MessageResponse> {
    const session = directSession;
    if (!session) {
      return { ok: true };
    }
    if (session.handoff || (recordingId && session.recordingId !== recordingId)) {
      return { ok: true };
    }

    cancelDirectRecordingSession(session);
    return { ok: true };
  }

  function stopDirectRecordingForUnload(video?: HTMLVideoElement): void {
    if (directSession && (!video || directSession.video === video)) stopDirectRecordingAfterSourceChange(directSession);
  }

  function getRecordingElapsedMs(): number | undefined {
    const session = directSession;
    if (!session || session.startedAt === undefined) return undefined;
    if (session.originalPosition && session.originalStreamStart !== undefined) {
      const limit = session.settings.originalStreamUnlimited ? Infinity : MAX_ORIGINAL_STREAM_SECONDS;
      return recordingTime.originalDurationMs(session.originalStreamStart, session.originalPosition(), limit);
    }
    return recordingTime.screenElapsedMs(session, session.endedAt ?? Date.now());
  }

  return {
    getDirectRecording: (): RecordingStatus | null => directSession,
    getRecordingElapsedMs,
    hasRecording: (id: string) => directSession?.recordingId === id || saving.has(id),
    isSaving: (full: boolean) => (!directSession || directSession.stopRequested) && [...saving.values()].includes(full),
    checkDirectRecordingEncoder,
    prepareDirectRecordingEncoder,
    playbackUsesHevc,
    startDirectRecording,
    stopDirectRecording,
    cancelDirectRecording,
    stopDirectRecordingForUnload,
  };
}
