// Chrome/Edge expose this API outside lib.dom; unsupported browsers use canvas.
type FrameTrack = MediaStreamTrack & { writable: WritableStream<VideoFrame> };
type FrameTrackConstructor = new (options: { kind: "video" }) => FrameTrack;

// Only the worker retains the decoded color matrix. MediaRecorder, HDR, scaled
// output and cropped regions still need the canvas color/geometry conversion.
function canForwardFrame(frame: VideoFrame, source: HTMLVideoElement): boolean {
  const color = frame.colorSpace;
  return (frame.format === "NV12" || frame.format === "I420")
    && frame.displayWidth === source.videoWidth && frame.displayHeight === source.videoHeight
    && frame.visibleRect?.width === frame.displayWidth && frame.visibleRect.height === frame.displayHeight
    && color.matrix === "bt709" && color.primaries === "bt709" && color.transfer === "bt709" && color.fullRange === false;
}

export function supportsDirectFrameCapture(video: HTMLVideoElement): boolean {
  if (!("MediaStreamTrackGenerator" in globalThis) || typeof VideoFrame === "undefined") return false;
  let frame: VideoFrame | undefined;
  try {
    frame = new VideoFrame(video);
    return canForwardFrame(frame, video);
  } catch {
    return false;
  } finally {
    frame?.close();
  }
}

export function getNextRecordingFrameDeadline(frameTime: number, deadline: number, interval: number): number | undefined {
  const elapsed = frameTime - deadline + interval / 8;
  if (elapsed < 0) return undefined;
  // Keep the sampling phase when an input frame arrives between two deadlines.
  return deadline + (Math.floor(elapsed / interval) + 1) * interval;
}

export function createVideoFrameCapture(video: HTMLVideoElement, onError: (error: Error) => void, frameIntervalMs: number) {
  const Generator = (globalThis as typeof globalThis & { MediaStreamTrackGenerator?: FrameTrackConstructor }).MediaStreamTrackGenerator;
  if (!Generator || typeof VideoFrame === "undefined") return null;
  let track: FrameTrack | undefined;
  let writer: WritableStreamDefaultWriter<VideoFrame>;
  try {
    track = new Generator({ kind: "video" });
    writer = track.writable.getWriter();
  } catch {
    track?.stop();
    return null;
  }
  let source: HTMLVideoElement | null = video;
  let closed = false;
  let pendingFrame: VideoFrame | null = null;
  let lastSourceTimestamp: number | undefined;
  let lastWriteAt = -Infinity;
  let writing = false;
  return {
    stream: new MediaStream([track]),
    paint(drawFrame: () => HTMLCanvasElement, frameReported = true, allowDirectFrame = false): boolean {
      if (closed || writing || !source) return false;
      const now = performance.now();
      const timestamp = Math.round(now * 1000);
      let original: VideoFrame | undefined;
      try {
        original = new VideoFrame(source);
      } catch {
        // The playback callback can still report a fresh frame when this timestamp is unavailable.
      }
      const sourceTimestamp = original?.timestamp;
      let outputFrame: VideoFrame | undefined;
      try {
        if (!frameReported && (sourceTimestamp === undefined || sourceTimestamp === lastSourceTimestamp)) return false;
        // The timer may have delivered this frame just before its presentation callback.
        if (sourceTimestamp !== undefined && sourceTimestamp === lastSourceTimestamp && now - lastWriteAt < frameIntervalMs / 2) return false;
        if (allowDirectFrame && original && canForwardFrame(original, source)) {
          try {
            outputFrame = new VideoFrame(original, { timestamp });
          } catch {
            // A decoder surface that can't be wrapped can still be painted.
          }
        }
      } finally {
        original?.close();
      }
      outputFrame ??= new VideoFrame(drawFrame(), { timestamp });
      lastSourceTimestamp = sourceTimestamp;
      lastWriteAt = now;
      pendingFrame = outputFrame;
      writing = true;
      void writer.write(outputFrame).catch((error: unknown) => {
        if (!closed) onError(error instanceof Error ? error : new Error("녹화 프레임을 전달하지 못했습니다."));
      }).finally(() => {
        outputFrame.close();
        if (pendingFrame === outputFrame) pendingFrame = null;
        writing = false;
      });
      return true;
    },
    close(): void {
      if (closed) return;
      closed = true;
      source = null;
      pendingFrame?.close();
      pendingFrame = null;
      track.stop();
      void writer.abort().catch(() => {}).finally(() => writer.releaseLock());
    },
  };
}
