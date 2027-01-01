import { MILLISECONDS_PER_SECOND } from "../shared/time_range.js";

export const OPENING_BUFFER_MS = 400;
export const US_PER_MS = 1_000;
export const US_PER_SECOND = MILLISECONDS_PER_SECOND * US_PER_MS;

// A source may count a playback pause, restart its timestamps, or change its
// clock origin. Both tracks anchor their first sample to the same player time.
export function createRecordingTimeline(startedAt: number) {
  let paused = false;
  let segment = 0;
  let segmentStartUs = 0;
  let origin = workerTime(startedAt);
  let receivedSample = false;

  function workerTime(at: number): number {
    return performance.now() - Math.max(0, Date.now() - at);
  }

  function track() {
    let currentSegment = -1;
    let offsetUs = 0;
    let nextUs = 0;
    return (sourceUs: number, sampleDurationUs?: number): number | undefined => {
      if (paused) return undefined;
      const now = performance.now();
      // Keep room for the frames already queued when the worker starts late.
      if (!receivedSample) origin = Math.max(origin, now - OPENING_BUFFER_MS);
      receivedSample = true;
      const elapsedUs = segmentStartUs + Math.round((now - origin) * US_PER_MS);
      const first = currentSegment !== segment;
      if (first) {
        currentSegment = segment;
        offsetUs = Math.max(nextUs, segmentStartUs) - sourceUs;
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
    resume(at: number, elapsedMs: number) {
      if (!paused) return;
      paused = false;
      segment++;
      segmentStartUs = Math.round(elapsedMs * US_PER_MS);
      origin = workerTime(at);
    },
  };
}
