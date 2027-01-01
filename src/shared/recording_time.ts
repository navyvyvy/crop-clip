import { MILLISECONDS_PER_SECOND } from "./time_range.js";
import { WEBM_REPAIR_MIN_GAP_SECONDS, WEBM_REPAIR_MIN_OPENING_SECONDS } from "./types.js";

type ScreenClock = {
  firstFrameAt?: number;
  startedAt?: number;
  pausedAt?: number;
  pausedMs: number;
};

// A pause before the first captured picture does not belong to the recording.
export function pausedDurationMs(clock: ScreenClock, at: number): number {
  const start = clock.firstFrameAt ?? clock.startedAt;
  const pending = clock.pausedAt === undefined || start === undefined
    ? 0 : Math.max(0, at - Math.max(start, clock.pausedAt));
  return (clock.pausedMs ?? 0) + pending;
}

export function screenDurationMs(start: number, end: number, pausedMs = 0): number {
  return Math.max(0, end - start - pausedMs);
}

export function screenElapsedMs(clock: ScreenClock, at: number): number {
  const start = clock.firstFrameAt ?? clock.startedAt;
  return start === undefined ? 0 : screenDurationMs(start, at, pausedDurationMs(clock, at));
}

export function originalDurationSeconds(start: number, end: number, limit = Infinity): number {
  return Math.max(0, Math.min(end - start, limit));
}

export function originalDurationMs(start: number, end: number, limit?: number): number {
  return Math.round(originalDurationSeconds(start, end, limit) * MILLISECONDS_PER_SECOND);
}

export function isRecordingGap(previousSeconds: number, gapSeconds: number): boolean {
  return previousSeconds >= WEBM_REPAIR_MIN_OPENING_SECONDS && gapSeconds >= WEBM_REPAIR_MIN_GAP_SECONDS;
}
