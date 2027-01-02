import { MILLISECONDS_PER_SECOND } from "../shared/time_range.js";

export const CANVAS_BUFFER_MS = 400;
export const OPENING_BUFFER_MS = MILLISECONDS_PER_SECOND;
// A player request also spans the extension round trip and the original lookup.
export const PLAYER_OPENING_MS = 2 * MILLISECONDS_PER_SECOND;
export const US_PER_MS = 1_000;
export const US_PER_SECOND = MILLISECONDS_PER_SECOND * US_PER_MS;

// A busy renderer can present several late pictures in quick succession.
// Keep their media spacing relative to the first accepted picture, without
// inheriting a stream's absolute timestamps or an earlier playback segment.
export function createPictureClock() {
  let previousMediaUs: number | undefined;
  let previousUs = -Infinity;
  return {
    reset() { previousMediaUs = undefined; previousUs = -Infinity; },
    timestamp(captureUs: number, mediaUs?: number, playbackRate = 1) {
      let pts = captureUs;
      // A live player can switch to 1.03x to catch up. Its captured audio
      // already runs on playback time. Scale only the new media interval,
      // never the accumulated recording or the renderer's delivery delay.
      if (mediaUs !== undefined && previousMediaUs !== undefined && mediaUs > previousMediaUs && playbackRate > 0) {
        pts = previousUs + (mediaUs - previousMediaUs) / playbackRate;
        if (pts > captureUs + 100_000 || pts < captureUs - OPENING_BUFFER_MS * US_PER_MS) pts = captureUs;
      }
      previousMediaUs = mediaUs;
      previousUs = Math.max(previousUs + US_PER_MS, pts);
      return Math.round(previousUs);
    },
  };
}

// A source may count a playback pause, restart its timestamps, or change its
// clock origin. Both tracks anchor their first sample to the same player time.
export function createRecordingTimeline(startedAt: number) {
  let paused = false;
  let segment = 0;
  let segmentStartUs = 0;
  let resumeVideoUs: number | undefined;
  let origin = workerTime(startedAt);
  let receivedSample = false;

  function workerTime(at: number): number {
    return performance.now() - Math.max(0, Date.now() - at);
  }

  function track() {
    let currentSegment = -1;
    let offsetUs = 0;
    let nextUs = 0;
    return (sourceUs: number, sampleDurationUs?: number, segmentDelayUs = 0): number | undefined => {
      if (paused) return undefined;
      const now = performance.now();
      // Keep room for the frames already queued when the worker starts late.
      if (!receivedSample) origin = Math.max(origin, now - PLAYER_OPENING_MS);
      receivedSample = true;
      const elapsedUs = segmentStartUs + Math.round((now - origin) * US_PER_MS);
      const first = currentSegment !== segment;
      if (first) {
        currentSegment = segment;
        // Direct pictures share the main thread's clock. Waiting for a repaint
        // after resume must not shift the entire segment ahead of the audio.
        const anchor = sampleDurationUs === undefined ? resumeVideoUs : undefined;
        // The recovered prefix already counts towards nextUs. Apply device
        // latency to the segment boundary only, never to the previous tail.
        offsetUs = Math.max(nextUs, segmentStartUs + segmentDelayUs) - (anchor ?? sourceUs);
      }

      let pts = sourceUs + offsetUs;
      // Audio packets can arrive in reordered pairs. Keep adjacent samples
      // contiguous, but preserve actual gaps and variable video cadence.
      if (!first && sampleDurationUs !== undefined && Math.abs(pts - nextUs) <= 3 * sampleDurationUs) {
        pts = nextUs;
      }
      // Chrome can switch clock origins as the opening queue drains. Samples
      // already in that queue have not gone silent while the worker was busy.
      // A late read alone must never move an otherwise valid timestamp.
      const changedClock = pts < nextUs - 16_000 || pts > elapsedUs + 100_000;
      if (!first && changedClock) {
        pts = sampleDurationUs === undefined ? Math.max(nextUs, elapsedUs) : nextUs;
        offsetUs = pts - sourceUs;
      }
      pts = Math.max(nextUs, pts);
      nextUs = pts + (sampleDurationUs ?? 1);
      return pts;
    };
  }

  return {
    video: track(),
    audio: track(),
    pause() { paused = true; },
    resume(at: number, elapsedMs: number, videoClockUs?: number) {
      if (!paused) return;
      paused = false;
      segment++;
      segmentStartUs = Math.round(elapsedMs * US_PER_MS);
      resumeVideoUs = videoClockUs;
      origin = workerTime(at);
    },
  };
}
