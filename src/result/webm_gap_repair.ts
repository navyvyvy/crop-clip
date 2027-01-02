import { isRecordingGap } from "../shared/recording_time.js";
import { HIGH_RECORDING_FRAME_RATE, PLAYBACK_AUDIO_PREFIX_SECONDS, STANDARD_RECORDING_FRAME_RATE, STARTUP_SHORT_STALL_SECONDS, STARTUP_SHORT_STALL_WINDOW_SECONDS, STARTUP_STALL_WINDOW_SECONDS, WEBM_REPAIR_MIN_GAP_SECONDS } from "../shared/types.js";

export interface VideoGap {
  start: number;
  end: number;
}
const MAX_REPAIRS = 8;

// Require the trailing format row so a timed-out probe cannot produce a partial repair.
export function readGapProbe(csv: string) {
  const footer = /^format,([^,\r\n]+)/m.exec(csv);
  if (!footer || !/^stream,video(?:,|\r?$)/m.test(csv)) throw new Error("Incomplete recording probe");
  const origin = Number(footer[1]) || 0;
  const frames: number[] = [];
  for (const row of csv.matchAll(/^packet,video,([^,\r\n]+)/gm)) {
    const time = Number(row[1]) - origin;
    if (Number.isFinite(time) && time >= 0) frames.push(time);
  }
  return { frames, hasAudio: /^(?:stream|packet),audio(?:,|\r?$)/m.test(csv) };
}

type GapOptions = { opening: boolean; middle: boolean; preserveAudioStart?: boolean };

export function planGapRepair(csv: string, frameRate: number | undefined, options: GapOptions) {
  const { frames, hasAudio } = readGapProbe(csv);
  const gaps = findRepairableVideoGaps(frames, frameRate, {
    ...options, preserveAudioStart: hasAudio && options.preserveAudioStart,
  });
  // A frozen picture says nothing about the sound during that interval.
  // Only a separate, explicitly requested download may shorten an audio track.
  return gaps.length ? { gaps, manualOnly: hasAudio } : undefined;
}

export function findRepairableVideoGaps(timestamps: number[], frameRate: number | undefined, { opening, middle, preserveAudioStart }: GapOptions): VideoGap[] {
  // The probe owns this array. Only reordered frames need a presentation-order sort.
  const frames = timestamps;
  if (frames.some((time, index) => index > 0 && time < frames[index - 1])) frames.sort((a, b) => a - b);
  const frameSeconds = 1 / (frameRate === HIGH_RECORDING_FRAME_RATE ? HIGH_RECORDING_FRAME_RATE : STANDARD_RECORDING_FRAME_RATE);
  const gaps: VideoGap[] = [];
  for (let index = opening ? 0 : 1; index < frames.length; index++) {
    const previous = frames[index - 1] ?? 0;
    const next = frames[index];
    const gap = next - previous;
    const openingGap = opening && previous < STARTUP_STALL_WINDOW_SECONDS
      && gap >= (previous < STARTUP_SHORT_STALL_WINDOW_SECONDS ? STARTUP_SHORT_STALL_SECONDS : WEBM_REPAIR_MIN_GAP_SECONDS);
    const middleGap = middle && isRecordingGap(previous, gap);
    if ((openingGap || middleGap) && gap <= 2) {
      // The audio filter removes the exact same interval as the video. A late
      // second picture must not cut out sound just recovered at the button press.
      const start = Math.max(previous + frameSeconds, preserveAudioStart ? PLAYBACK_AUDIO_PREFIX_SECONDS : 0);
      if (next > start) gaps.push({ start, end: next });
    }
  }
  const removed = getRemovedGapSeconds(gaps);
  if (removed > 5 || (frames.at(-1) ?? 0) - removed < 0.5) return [];
  if (gaps.length <= MAX_REPAIRS) return gaps;
  // A burst of short gaps must not suppress a much longer stall elsewhere.
  // Leave sustained low frame rates alone. Only select the longest intervals
  // when at least 90% of frame transitions are already continuous.
  if (gaps.length * 10 > frames.length - 1) return [];
  return gaps.sort((a, b) => (b.end - b.start) - (a.end - a.start))
    .slice(0, MAX_REPAIRS).sort((a, b) => a.start - b.start);
}

export function getRemovedGapSeconds(gaps: readonly VideoGap[]): number {
  return gaps.reduce((seconds, gap) => seconds + gap.end - gap.start, 0);
}

export function buildGapRepairVideoTimestamps(gaps: readonly VideoGap[]): string {
  const shift = (timestamp: "PTS" | "DTS") => {
    const removed = gaps.map(({ start, end }) =>
      `gte(${timestamp}*TB,${(end - 0.0005).toFixed(6)})*${(end - start).toFixed(6)}`).join("+");
    return `${timestamp}-(${removed})/TB`;
  };
  return `setts=pts='${shift("PTS")}':dts='if(eq(DTS,NOPTS),DTS,${shift("DTS")})'`;
}

export function buildGapRepairAudioFilter(gaps: readonly VideoGap[]): string {
  const boundaries = [...gaps.map(({ start }) => start), undefined];
  const inputLabels = boundaries.map((_end, index) => `[a${index}]`).join("");
  const audio = boundaries.map((end, index) => {
    const start = index ? gaps[index - 1].end : 0;
    const trim = `atrim=start=${start.toFixed(6)}${end === undefined ? "" : `:end=${end.toFixed(6)}`}`;
    return `[a${index}]${trim},asetpts=PTS-STARTPTS[audio${index}]`;
  });
  const outputLabels = audio.map((_filter, index) => `[audio${index}]`).join("");
  // Keep a positive audio start offset when each trimmed interval is rebased.
  // Otherwise STARTPTS erases the playback latency measured by the recorder.
  return [`[0:a:0]aresample=first_pts=0,asplit=${audio.length}${inputLabels}`, ...audio,
    `${outputLabels}concat=n=${audio.length}:v=0:a=1[a]`].join(";");
}
