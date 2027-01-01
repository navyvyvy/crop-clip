import assert from 'node:assert/strict';
import { createRecordingTimeline, OPENING_BUFFER_MS } from '../dist/content/recording_timeline.js';
import { isRecordingGap, pausedDurationMs, screenElapsedMs } from '../dist/shared/recording_time.js';
import { createVideoFrameCapture, getNextRecordingFrameDeadline, supportsDirectFrameCapture } from '../dist/content/frame_capture.js';
import { findRepairableVideoGaps, readGapProbe } from '../dist/result/webm_gap_repair.js';

const packets = [
  'packet,video,1.000000', 'packet,audio,1.000000', 'packet,video,1.133333',
  'packet,video,1.033333', 'packet,video,N/A', 'packet,video,1.133333',
  'packet,video,1.166666', 'packet,video,1.700000',
  ...Array.from({ length: 15 }, (_, i) => `packet,video,${1.7 + (i + 1) / 30}`),
  'stream,video', 'stream,audio',
].join('\r\n');
assert.throws(() => readGapProbe(packets), /Incomplete/);
const probe = readGapProbe(packets + '\r\nformat,1.000000\r\n');
assert.equal(probe.hasAudio, true);
assert.equal(probe.frames.length, 21);
assert.equal(readGapProbe('packet,video,0.000000\nstream,video\nformat,N/A\n').hasAudio, false);
const repaired = findRepairableVideoGaps(probe.frames, 30, { opening: true, middle: false });
assert.equal(repaired.length, 2);
assert.ok(Math.abs(repaired[0].start - 2 / 30) < 0.00001, 'presentation order must survive reordered and duplicate packets');

for (const sourceFps of [24, 30, 50, 60]) {
  const interval = 1000 / 30;
  let deadline = 140;
  let captured = 0;
  for (let index = 0; index < sourceFps * 10; index++) {
    const next = getNextRecordingFrameDeadline(140 + index * 1000 / sourceFps, deadline, interval);
    if (next === undefined) continue;
    deadline = next;
    captured++;
  }
  assert.equal(captured, Math.min(sourceFps, 30) * 10, `${sourceFps} fps input must keep the intended recording cadence`);
}
const afterDelay = getNextRecordingFrameDeadline(160, 100, 1000 / 30);
assert.ok(afterDelay > 160);
assert.equal(getNextRecordingFrameDeadline(161, afterDelay, 1000 / 30), undefined, 'delayed callbacks must not cause a catch-up burst');

assert.equal(createVideoFrameCapture({}, () => {}), null, 'unsupported browsers retain canvas recording');
const frames = [], writers = [], errors = [];
globalThis.VideoFrame = class {
  constructor(source, options = {}) {
    if (source instanceof VideoFrame && source.rejectWrap) throw new Error('inaccessible decoder surface');
    Object.assign(this, source);
    this.source = source;
    this.timestamp = options.timestamp ?? source.timestamp;
    frames.push(this);
  }
  close() { this.closed = true; this.source = null; }
};
globalThis.MediaStream = class { constructor(tracks) { this.tracks = tracks; } };
globalThis.MediaStreamTrackGenerator = class {
  constructor() {
    const writer = { writes: [], aborted: false, released: false,
      write(frame) { this.writes.push(frame); return new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; }); },
      abort() { this.aborted = true; this.reject?.(Error('aborted')); return Promise.resolve(); },
      releaseLock() { this.released = true; },
    };
    this.writable = { getWriter: () => writer }; this.writer = writer; writers.push(writer);
  }
  stop() { this.stopped = true; }
};
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const source = { timestamp: 1_000 }, canvas = {};
let draws = 0;
const drawFrame = () => { draws++; return canvas; };
let now = 0;
globalThis.performance = { now: () => now };
const capture = createVideoFrameCapture(source, error => errors.push(error), 1000 / 30);
const writer = writers.at(-1), track = capture.stream.tracks[0];
assert.equal(capture.paint(drawFrame), true);
assert.equal(frames.at(-1).source, canvas, 'the encoder must receive the painted colors');
assert.equal(capture.paint(drawFrame), false, 'the caller must know when a frame did not reach the writer');
assert.equal(writer.writes.length, 1, 'a stalled writer must never accumulate frames');
writer.resolve(); await tick();
assert.equal(frames[0].closed, true);
now = 4;
assert.equal(capture.paint(drawFrame), false, 'a callback just after a fallback paint must not encode the same frame twice');
assert.equal(capture.paint(drawFrame, false), false, 'stale display counters must not duplicate an unchanged source frame');
assert.equal(draws, 1, 'a busy encoder or duplicate frame must not trigger an additional draw');
assert.equal(frames.at(-1).closed, true, 'discarded source frames must be closed');
source.timestamp += 33_333;
assert.equal(capture.paint(drawFrame, false), true, 'a new source timestamp must survive a stale display counter');
assert.equal(writer.writes.length, 2);
writer.resolve(); await tick();
now += 33;
assert.equal(capture.paint(drawFrame), true, 'a frozen timestamp must not suppress the next reported frame');
writer.reject(Error('encoder pipe failed')); await tick();
assert.equal(errors.length, 1);
assert.match(errors[0].message, /encoder pipe failed/);
now += 33;
capture.paint(drawFrame);
capture.close(); capture.close(); await tick();
assert.equal(track.stopped, true);
assert.equal(writer.aborted, true);
assert.equal(writer.released, true);
assert.equal(frames.at(-1).closed, true, 'stop releases even a frame held by a stalled writer');
assert.equal(errors.length, 1, 'intentional shutdown must not report an encoder failure');
const writes = writer.writes.length;
capture.paint(drawFrame);
assert.equal(writer.writes.length, writes, 'closed capture must not resume');

const hd = {
  videoWidth: 1920, videoHeight: 1080, displayWidth: 1920, displayHeight: 1080,
  visibleRect: { width: 1920, height: 1080 }, timestamp: 990_000_000, format: 'NV12',
  colorSpace: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', fullRange: false },
};
assert.equal(supportsDirectFrameCapture(hd), true);
assert.equal(frames.at(-1).closed, true, 'the capability check must release the decoded frame');
const direct = createVideoFrameCapture(hd, error => errors.push(error), 1000 / 30);
const directWriter = writers.at(-1);
for (const [allowDirect, overrides, expectDirect] of [
  [true, {}, true], [true, { format: 'I420' }, true], [false, {}, false],
  [true, { displayWidth: 1280 }, false], [true, { format: 'RGBA' }, false],
  [true, { colorSpace: { ...hd.colorSpace, transfer: 'pq' } }, false],
  [true, { rejectWrap: true }, false],
]) {
  const before = draws;
  const saved = { ...hd };
  Object.assign(hd, overrides);
  now += 34;
  assert.equal(direct.paint(drawFrame, true, allowDirect), true);
  assert.equal(draws - before, expectDirect ? 0 : 1);
  assert.equal(directWriter.writes.at(-1).timestamp, now * 1000, 'use recording time even for a long-running broadcast');
  assert.equal(frames.at(-2).closed, true, 'release the source even on canvas fallback');
  directWriter.resolve(); await tick();
  assert.equal(directWriter.writes.at(-1).closed, true);
  Object.assign(hd, saved);
}
direct.close();

const beforeFirst = { firstFrameAt: 1500, pausedAt: 1000, pausedMs: 0 };
assert.equal(pausedDurationMs(beforeFirst, 2000), 500, 'a wait before capture cannot shorten the recording');
assert.equal(screenElapsedMs(beforeFirst, 2000), 0);
const realDateNow = Date.now;
try {
  Date.now = () => now;
  // A real capture changed the source clock after the first 23 audio packets.
  // Reading the next packet at 366ms must not add a 121ms hole to the audio.
  now = 0;
  const buffered = createRecordingTimeline(now);
  assert.equal(buffered.video(1_283_333), 0);
  for (let i = 0; i < 23; i++) {
    now = 229;
    assert.equal(buffered.audio(12_267_000 + i * 10_666, 10_666), i * 10_666);
  }
  now = 366;
  assert.equal(buffered.audio(186_000, 10_666), 245_318);
  assert.equal(buffered.audio(196_666, 10_666), 255_984);
  now = 490;
  assert.equal(buffered.video(1_316_666), 33_333, 'a slow read is not a missing video frame');
  assert.equal(buffered.video(1_750_000), 466_667, 'preserve genuine gaps in source frame times');

  const late = createRecordingTimeline(now);
  now += OPENING_BUFFER_MS + 1;
  for (let i = 0; i < 12; i++) {
    assert.equal(late.video(i * 33_333), i * 33_333, 'do not collapse buffered frames read in a burst');
  }
  for (const videoFirst of [false, true]) for (const delay of [0, OPENING_BUFFER_MS + 1, 3000]) {
    now = 1000;
    const clock = createRecordingTimeline(now);
    now += delay;
    const video = () => clock.video(940_000_000);
    const audio = () => clock.audio(-11_000, 10_000);
    assert.deepEqual(videoFirst ? [video(), audio()] : [audio(), video()], [0, 0]);
    now += 33;
    assert.equal(clock.video(940_033_333), 33_333);
    clock.pause();
    assert.equal(video(), undefined);
    assert.equal(audio(), undefined);
    now += 3000;
    clock.resume(now, 500);
    assert.equal(clock.audio(3_500_000, 10_000), 500_000);
    clock.resume(now, 3500);
    assert.equal(clock.video(0), 500_000, 'a reset video clock and a running audio clock resume together');
    for (const [i, offset] of [20_000, 10_000, 40_000, 30_000].entries()) {
      now += 10;
      assert.equal(clock.audio(3_500_000 + offset, 10_000), 510_000 + i * 10_000);
    }
    now += 10;
    assert.equal(clock.audio(-8_000_000, 10_000), 550_000);
    assert.equal(clock.video(90_000_000), 550_000, 'an implausible jump reanchors either source to elapsed time');
    now += 50;
    clock.pause();
    now += 2000;
    clock.resume(now, 600);
    assert.equal(clock.video(43_000), 600_000);
    assert.equal(clock.audio(21_000, 10_000), 600_000);
  }
} finally {
  Date.now = realDateNow;
}
for (const [previous, gap, expected] of [[0.5, 0.3, false], [1, 0.1, false], [1, 0.2, true]]) {
  const frames = [previous, previous + gap, previous + gap + 0.03];
  assert.equal(isRecordingGap(previous, gap), expected);
  assert.equal(findRepairableVideoGaps(frames, 30, { opening: false, middle: true }).length, Number(expected));
}
console.log('recording timeline and encoder gap checks passed');
console.log('frame capture color path, backpressure and cleanup checks passed');
