import assert from "node:assert/strict";
import { getRemovedGapSeconds, planGapRepair } from "../dist/result/webm_gap_repair.js";
import { bytesToMegabytes, estimateRangeSize, floorTimeToStep, formatElapsed, getExpectedSplitCount, getNextSizeSplitSeconds, getSplitIntervalForCount, isFullTimeRange, megabytesToBytes, normalizeTimeRange, parseSegmentTimeList, parseTimeInput, snapTimeRangeValue, updateTimeRangeHandle } from "../dist/shared/time_range.js";

for (const [ms, expected] of [[-1000, "00:00"], [59999, "00:59"], [60000, "01:00"], [3600000, "01:00:00"]]) {
  assert.equal(formatElapsed(ms), expected);
}

assert.deepEqual(normalizeTimeRange(-5, 80, 50), { start: 0, end: 50 });
assert.deepEqual(normalizeTimeRange(10, 40, 50), { start: 10, end: 40 });
assert.deepEqual(normalizeTimeRange(49.98, 49.99, 50), { start: 49.9, end: 50 });
assert.deepEqual(updateTimeRangeHandle({ start: 10, end: 40 }, "start", 45, 50), { start: 39.9, end: 40 });
assert.deepEqual(updateTimeRangeHandle({ start: 10, end: 40 }, "end", 5, 50), { start: 10, end: 10.1 });
assert.equal(isFullTimeRange({ start: 0, end: 50 }, 50), true);
assert.equal(isFullTimeRange({ start: 10, end: 40 }, 50), false);
assert.equal(estimateRangeSize(10_000, { start: 10, end: 40 }, 50), 6_000);
assert.equal(megabytesToBytes(40), 40_000_000);
assert.equal(bytesToMegabytes(40_000_000), 40);
assert.equal(floorTimeToStep(8.79), 8.7);
assert.equal(getExpectedSplitCount(8, 3), 3);
assert.equal(getExpectedSplitCount(9, 3), 3);
assert.equal(getExpectedSplitCount(9.000001, 3), 3);
assert.equal(getExpectedSplitCount(9.008, 3), 3, 'sub-step metadata tails belong to the last requested segment');
assert.equal(getExpectedSplitCount(9.04, 3), 3);
assert.equal(getExpectedSplitCount(9.1, 3), 4);
assert.equal(getExpectedSplitCount(8.7, Math.ceil(8.7 * 0.5)), 2);
assert.equal(getExpectedSplitCount(9, Math.ceil(9 * 0.5)), 2);
assert.deepEqual(parseSegmentTimeList("output000.webm,0.000000,3.000000\noutput001.webm,3.000000,6.000000\noutput002.webm,6.000000,8.000000\n"), [
  { start: 0, end: 3 },
  { start: 3, end: 6 },
  { start: 6, end: 8 },
]);
assert.equal(getNextSizeSplitSeconds(10, 40, 50), 7.2);
assert.equal(getNextSizeSplitSeconds(0.1, 40, 50), 0.1);
for (const invalid of ["1:75", "0x10", "1e2", "1.5:30", "1:60:00", "0:60.1"]) {
  assert.ok(Number.isNaN(parseTimeInput(invalid)), invalid);
}
assert.equal(parseTimeInput("90.5"), 90.5);
assert.equal(parseTimeInput("90:01"), 5401);
assert.equal(parseTimeInput("8.9"), 8.9);
assert.equal(parseTimeInput("00:08.9"), 8.9);
assert.equal(parseTimeInput("1:02:03"), 3_723);
assert.equal(Number.isNaN(parseTimeInput("1::3")), true);
assert.equal(snapTimeRangeValue(3.1, 3.143), 3.143);
assert.equal(snapTimeRangeValue(0.02, 3.143), 0);
assert.equal(snapTimeRangeValue(8.7, 20), 8.7);

console.log("time range checks passed");

for (const duration of [1.01, 1.201, 1.21, 1.23, 9, 10, 10.03, 10.049, 30.001]) {
  for (const count of [2, 3, 4]) {
    const seconds = getSplitIntervalForCount(duration, count);
    assert.equal(getExpectedSplitCount(duration, seconds), count, `${duration}s / ${count}: the interval must preserve the requested segment count`);
  }
}
console.log("split preset checks passed");

// A 133ms picture gap would remove about 100ms of speech from a 30fps clip.
const videoPackets = ["packet,video,1.000", "packet,video,1.133", "packet,video,1.166"];
const probe = (...rows) => [...videoPackets, ...rows, "stream,video", "format,0"].join("\n");
const middle = { opening: false, middle: true };
const silent = planGapRepair(probe(), 30, middle);
assert.equal(silent.manualOnly, false);
assert.ok(Math.abs(getRemovedGapSeconds(silent.gaps) - .1) < .001);
for (const audio of ["stream,audio", "packet,audio,1.080"]) {
  const offered = planGapRepair(probe(audio), 30, middle);
  assert.equal(offered.manualOnly, true);
  assert.deepEqual(offered.gaps, silent.gaps);
}
assert.equal(planGapRepair(probe("stream,audio"), 30, { opening: false, middle: false }), undefined);
assert.throws(() => planGapRepair([...videoPackets, "format,0"].join("\n"), 30, middle), /Incomplete/);
console.log("audio-safe gap repair checks passed");
