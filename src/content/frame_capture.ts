import { createPictureClock, CANVAS_BUFFER_MS, OPENING_BUFFER_MS, US_PER_MS, US_PER_SECOND } from "./recording_timeline.js";

// Chrome/Edge expose this API outside lib.dom; unsupported browsers use canvas.
type FrameTrack = MediaStreamTrack & { writable: WritableStream<VideoFrame> };
type FrameTrackConstructor = new (options: { kind: "video" }) => FrameTrack;

// Allow three more pictures while the first canvas write initializes.
const MAX_OPENING_WRITES = 4;

type Snapshot = { frame: VideoFrame; timestamp: number; direct: boolean };

// The track generator can substitute a decoder timestamp for our capture
// timestamp. Keep pictures and control messages on a single ordered channel.
function createWorkerQueue(worker: Worker, frameIntervalMs: number, windowMs: number) {
  const limit = Math.ceil(windowMs / frameIntervalMs);
  const clock = createPictureClock();
  const opening: Snapshot[] = [];
  const inFlight: boolean[] = [];
  let started = false;
  let directCount = 0;
  let latest: { mediaUs: number; timestamp: number } | undefined;
  let cancelDrain: (() => void) | undefined;

  function send({ frame, timestamp, direct }: Snapshot): void {
    try {
      worker.postMessage({ type: "frame", frame, timestamp }, [frame]);
      inFlight.push(direct);
    } catch (error) {
      frame.close();
      throw error;
    }
  }

  return {
    get full() { return inFlight.length >= limit; },
    // Pin only a few player surfaces. Canvas snapshots waiting for the encoder
    // must not prevent direct delivery when the decoder has room again.
    get canForward() { return directCount < 3; },
    write(frame: VideoFrame, direct: boolean, mediaUs?: number) {
      const item = { frame, timestamp: clock.timestamp(frame.timestamp, mediaUs), direct };
      latest = mediaUs === undefined ? undefined : { mediaUs, timestamp: item.timestamp };
      if (direct) directCount++;
      if (started) return send(item);
      while (opening.length && (opening.length >= limit || frame.timestamp - opening[0].frame.timestamp >= windowMs * US_PER_MS)) {
        const oldest = opening.shift()!;
        if (oldest.direct) directCount--;
        oldest.frame.close();
      }
      opening.push(item);
    },
    resume(ms: number) {
      latest = undefined;
      clock.reset();
      // A pause completed before start() has no worker to receive resume.
      // Move only earlier pictures forward so the next interval excludes it.
      for (const item of opening) item.timestamp += ms * US_PER_MS;
    },
    start() {
      started = true;
      while (opening.length) send(opening.shift()!);
    },
    received() { if (inFlight.shift()) directCount--; },
    // currentTime can reach the stop position before the corresponding
    // decoded picture is presented. Only drain that same source up to stop.
    drain(player: HTMLVideoElement, finish: () => void): boolean {
      if (!started || !latest || !player.requestVideoFrameCallback || player.paused || player.seeking
        || player.ended || player.playbackRate !== 1 || !player.currentSrc) return false;
      const { mediaUs, timestamp } = latest;
      const src = player.currentSrc;
      const stopUs = Math.round(player.currentTime * US_PER_SECOND);
      const intervalUs = frameIntervalMs * US_PER_MS;
      const lagUs = stopUs - mediaUs;
      if (!(lagUs > 2 * intervalUs && lagUs <= OPENING_BUFFER_MS * US_PER_MS)) return false;
      const cutoff = Math.min(stopUs, mediaUs + Math.round(performance.now() * US_PER_MS) - timestamp);
      if (cutoff <= mediaUs + intervalUs) return false;
      let last = mediaUs;
      const events = new AbortController();
      const done = () => {
        if (!cancelDrain) return;
        cancelDrain();
        finish();
      };
      const read = () => {
        if (player.currentSrc !== src || player.paused || player.seeking || player.playbackRate !== 1) return done();
        try {
          const frame = new VideoFrame(player);
          const time = frame.timestamp;
          if (time > cutoff || time < last || !canForwardFrame(frame, player)) {
            frame.close();
            return done();
          }
          if (time - last >= intervalUs / 2 && directCount < 3 && inFlight.length < limit) {
            send({ frame, timestamp: timestamp + time - mediaUs, direct: true });
            directCount++;
            last = time;
          } else frame.close();
          if (cutoff - last < intervalUs / 2) return done();
          callback = player.requestVideoFrameCallback(read);
        } catch {
          done();
        }
      };
      let callback = player.requestVideoFrameCallback(read);
      const timeout = setTimeout(done, Math.min(500, lagUs / US_PER_MS + 2 * frameIntervalMs));
      cancelDrain = () => {
        cancelDrain = undefined;
        clearTimeout(timeout);
        player.cancelVideoFrameCallback(callback);
        events.abort();
      };
      for (const event of ["seeking", "emptied", "loadstart", "pause", "ended", "resize"]) {
        player.addEventListener(event, done, { signal: events.signal });
      }
      return true;
    },
    disconnect() { cancelDrain?.(); },
    close() {
      for (const { frame } of opening) frame.close();
      opening.length = 0;
    },
  };
}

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
  let queue: ReturnType<typeof createWorkerQueue> | undefined;
  const pendingFrames = new Set<VideoFrame>();
  const openingIntervalMs = frameIntervalMs * 0.6;
  let lastSourceTimestamp: number | undefined;
  let fullPicture = false;
  let advancingSource = false;
  let repeatedStart = false;
  let lastWriteAt = -Infinity;
  return {
    stream: new MediaStream([track]),
    connectWorker(worker: Worker) {
      const windowMs = source && (source.videoHeight <= 480 || supportsDirectFrameCapture(source))
        ? OPENING_BUFFER_MS : CANVAS_BUFFER_MS;
      const input = createWorkerQueue(worker, frameIntervalMs, windowMs);
      queue = input;
      return {
        start: input.start,
        windowMs,
        received: input.received,
        drain(finish: () => void) {
          return !!(source && fullPicture && advancingSource && input.drain(source, finish));
        },
        disconnect() {
          input.disconnect();
          input.close();
          if (queue === input) queue = undefined;
        },
      };
    },
    resume(ms: number) {
      advancingSource = false;
      repeatedStart = false;
      lastSourceTimestamp = undefined;
      queue?.resume(ms);
    },
    paint(drawFrame: () => HTMLCanvasElement | OffscreenCanvas, frameReported = true, mode: "opening" | "direct" | "canvas" = "canvas", fullSource = false): boolean {
      const opening = mode === "opening";
      if (closed || !source) return false;
      if (queue ? queue.full : pendingFrames.size >= (opening ? MAX_OPENING_WRITES : 1)) return false;
      const now = performance.now();
      const timestamp = Math.round(now * US_PER_MS);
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
        // A timer can see a new display counter but still get the previous
        // decoder surface. Never re-anchor a running media clock on that echo.
        if (sourceTimestamp !== undefined && sourceTimestamp === lastSourceTimestamp) {
          if (now - lastWriteAt < frameIntervalMs / 2) return false;
          if (queue && source.playbackRate === 1) {
            if (advancingSource) return false;
            // The first echo can precede any evidence that timestamps advance.
            // A source reporting a constant clock must still be recordable.
            if (!repeatedStart) {
              repeatedStart = true;
              return false;
            }
          }
        }
        // A callback can immediately follow the snapshot, but a delayed callback
        // can also be followed by a genuinely new picture on the very next tick.
        if (opening && now - lastWriteAt < openingIntervalMs
          && (sourceTimestamp === undefined || lastSourceTimestamp === undefined
            || Math.abs(sourceTimestamp - lastSourceTimestamp) < openingIntervalMs * US_PER_MS)) return false;
        if ((mode === "direct" || (opening && queue && fullSource)) && (!queue || queue.canForward) && original && canForwardFrame(original, source)) {
          try {
            outputFrame = new VideoFrame(original, { timestamp });
          } catch {
            // A decoder surface that can't be wrapped can still be painted.
          }
        }
      } finally {
        original?.close();
      }
      const decoderSurface = Boolean(outputFrame);
      if (!outputFrame) {
        const surface = drawFrame();
        if ("transferToImageBitmap" in surface) {
          const image = surface.transferToImageBitmap();
          try {
            outputFrame = new VideoFrame(image, { timestamp });
          } finally {
            image.close();
          }
        } else {
          outputFrame = new VideoFrame(surface, { timestamp });
        }
      }
      fullPicture = fullSource || mode === "direct";
      if (sourceTimestamp !== lastSourceTimestamp) repeatedStart = false;
      advancingSource = sourceTimestamp !== undefined && lastSourceTimestamp !== undefined && sourceTimestamp > lastSourceTimestamp;
      lastSourceTimestamp = sourceTimestamp;
      lastWriteAt = now;
      if (queue) {
        queue.write(outputFrame, decoderSurface, source.playbackRate === 1 && !repeatedStart ? sourceTimestamp : undefined);
        return true;
      }
      pendingFrames.add(outputFrame);
      void writer.write(outputFrame).catch((error: unknown) => {
        if (!closed) onError(error instanceof Error ? error : new Error("녹화 프레임을 전달하지 못했습니다."));
      }).finally(() => {
        outputFrame.close();
        pendingFrames.delete(outputFrame);
      });
      return true;
    },
    close(): void {
      if (closed) return;
      closed = true;
      source = null;
      queue?.close();
      queue = undefined;
      for (const frame of pendingFrames) frame.close();
      pendingFrames.clear();
      track.stop();
      void writer.abort().catch(() => {}).finally(() => writer.releaseLock());
    },
  };
}
