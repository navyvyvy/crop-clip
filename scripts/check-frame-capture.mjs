import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { createPictureClock, createRecordingTimeline, OPENING_BUFFER_MS } from '../dist/content/recording_timeline.js';
import { isRecordingGap, pausedDurationMs, screenElapsedMs } from '../dist/shared/recording_time.js';
import { isFullHdRecordingSize } from '../dist/shared/types.js';
import { createRecordingFrameSampler, createVideoFrameCapture, supportsDirectFrameCapture } from '../dist/content/frame_capture.js';
import { keepPlaybackAudio, playbackDelayUs, prependPlaybackAudio } from '../dist/content/recording_audio.js';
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
const fallbackRepair = { opening: true, middle: true, preserveAudioStart: true };
const firstStall = [0, ...Array.from({ length: 24 }, (_, i) => .1 + i / 30)];
assert.equal(findRepairableVideoGaps(firstStall, 30, { opening: true, middle: true }).length, 1);
assert.deepEqual(findRepairableVideoGaps(firstStall, 30, fallbackRepair), [],
  'a 100ms first picture must not remove 67ms from the first syllable');
assert.deepEqual(findRepairableVideoGaps([0, ...Array.from({ length: 24 }, (_, i) => .55 + i / 30)], 30, fallbackRepair)[0], { start: .16, end: .55 },
  'the rest of a long freeze is still repairable');
assert.ok(Math.abs(repaired[0].start - 2 / 30) < 0.00001, 'presentation order must survive reordered and duplicate packets');

for (const target of [30, 60]) for (const sourceFps of [24, 30, 50, 60, 120]) {
  const sample = createRecordingFrameSampler(1000 / target, () => true);
  let captured = 0;
  for (let index = 0; index < sourceFps * 10; index++) {
    if (sample(.14 + index / sourceFps, 1)) captured++;
  }
  assert.equal(captured, Math.min(sourceFps, target) * 10, `${sourceFps} fps input must keep the intended ${target} fps cadence`);
}
{
  // Actual 1080p live callbacks. At 1.03x, missing 40.770 leaves 112.6ms
  // between pictures even though the player supplied one after 32ms.
  const sample = createRecordingFrameSampler(1000 / 30, () => true);
  const input = [37170, 40703, 40720, 40737, 40754, 40770, 40853, 40887, 40903, 40920];
  assert.deepEqual(input.filter(t => sample(t / 1000, 1.03)), [37170, 40703, 40737, 40770, 40853, 40887, 40920]);
  assert.equal(sample(40.921, 1), true, 'a speed change must reset the sampling phase');
  assert.equal(sample(10, 1), true, 'a rewind must reset the sampling phase');
  assert.equal(sample(10.060, 1), true);
  assert.equal(sample(10.061, 1), false, 'delayed callbacks must not cause a catch-up burst');
  assert.equal(sample(10.080, 1), true, 'a delayed callback must not skip the following slot');
  assert.equal(sample(10.094, 1), false, 'the previous picture is too recent for an early capture');
  assert.equal(sample(10.100, 1), true);
  assert.equal(sample(10.128, 1), false);
  assert.equal(sample(10.130, 1), true);
  assert.equal(sample(10.135, 1), false, 'a slot can only be used once');
  let accept = true;
  const retry = createRecordingFrameSampler(1000 / 30, () => accept);
  assert.equal(retry(.100, 1), true);
  accept = false;
  assert.equal(retry(.132, 1), false);
  accept = true;
  assert.equal(retry(.134, 1), true, 'a failed paint must not spend a slot');
  for (const [time, rate] of [[0, 1], [1, 1.03], [.25, 1.03]]) {
    accept = false;
    assert.equal(retry(time, rate), false);
    accept = true;
    assert.equal(retry(time + .026, rate), true);
    assert.equal(retry(time + .030, rate), false, 'only a successful first paint may anchor the sampling phase');
  }
}

assert.equal(createVideoFrameCapture({}, () => {}), null, 'unsupported browsers retain canvas recording');
const frames = [], writers = [], errors = [];
globalThis.VideoFrame = class {
  constructor(source, options = {}) {
    if (source instanceof VideoFrame && source.rejectWrap) throw new Error('inaccessible decoder surface');
    if (!ArrayBuffer.isView(source)) Object.assign(this, source);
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
  assert.equal(direct.paint(drawFrame, true, allowDirect ? 'direct' : 'canvas'), true);
  assert.equal(draws - before, expectDirect ? 0 : 1);
  assert.equal(directWriter.writes.at(-1).timestamp, now * 1000, 'use recording time even for a long-running broadcast');
  assert.equal(frames.at(-2).closed, true, 'release the source even on canvas fallback');
  directWriter.resolve(); await tick();
  assert.equal(directWriter.writes.at(-1).closed, true);
  for (const key of Object.keys(overrides)) {
    if (!(key in saved)) delete hd[key];
  }
  Object.assign(hd, saved);
}
direct.close();

const opening = createVideoFrameCapture(hd, error => errors.push(error), 1000 / 30);
const openingWriter = writers.at(-1);
for (let i = 0; i < 4; i++) {
  now += i === 2 ? 15 : 33;
  hd.timestamp += 33_333;
  assert.equal(opening.paint(drawFrame, true, 'opening'), true);
  assert.equal(openingWriter.writes.at(-1).source, canvas, 'waiting for the worker must not retain a decoder surface');
  now += 2;
  hd.timestamp += 1;
  assert.equal(opening.paint(drawFrame, true, 'opening'), false, 'do not queue a repaint immediately after the snapshot');
}
now += 33;
assert.equal(opening.paint(drawFrame, true, 'opening'), false, 'the opening queue must stay bounded');
assert.equal(opening.paint(drawFrame, true, 'direct'), false, 'wait for pending writes before resuming direct delivery');
assert.equal(openingWriter.writes.length, 4);
opening.close();
await tick();
assert.ok(openingWriter.writes.every(frame => frame.closed), 'cancel must immediately release every queued picture');
assert.equal(errors.length, 1, 'a cancelled opening must not trigger a recorder fallback');

// Recreate the original startup stall. No generator write is allowed to resolve.
// A worker must receive the snapshots anyway and use their capture clock.
const workerCapture = createVideoFrameCapture(hd, error => errors.push(error), 1000 / 30);
const nativeWriter = writers.at(-1);
const pictures = [];
const worker = {
  postMessage(message, transfer) {
    assert.equal(message.type, 'frame');
    assert.deepEqual(transfer, [message.frame]);
    pictures.push({ timestamp: message.timestamp, source: message.frame.source });
    message.frame.close();
  },
};
const windowMs = workerCapture.beginOpening();
now += 40;
const firstSnapshot = now;
const capacity = Math.ceil(OPENING_BUFFER_MS * 30 / 1000);
assert.equal(capacity, 30);
for (let i = 0; i < capacity - 3; i++) {
  hd.timestamp += 33_333;
  assert.equal(workerCapture.paint(drawFrame, true, 'opening'), true);
  now += 33;
}
assert.equal(pictures.length, 0, 'the encoder is still preparing');
const firstRetained = workerCapture.firstPicture;
const channel = workerCapture.connectWorker(worker);
assert.ok(firstRetained && workerCapture.firstPicture === firstRetained, 'worker preparation must retain the original input queue');
assert.equal(channel.windowMs, windowMs);
channel.start();
assert.deepEqual(pictures.map(p => p.timestamp), Array.from({ length: capacity - 3 }, (_, i) => (firstSnapshot + i * 33) * 1000));
assert.ok(pictures.every(p => p.source === canvas));
for (let i = 0; i < 3; i++) {
  assert.equal(workerCapture.paint(drawFrame, true, 'canvas'), true);
  now += 33;
}
assert.equal(workerCapture.paint(drawFrame, true, 'direct'), false, 'an unresponsive worker cannot retain unlimited frames');
for (const _ of pictures) channel.received(false, false);
hd.timestamp = 0;
assert.equal(workerCapture.paint(drawFrame, true, 'direct'), true);
assert.equal(pictures.at(-1).timestamp, now * 1000, 'a rewind must not change the outgoing clock');
assert.ok(pictures.at(-1).source instanceof VideoFrame, 'direct delivery resumes after the backlog clears');
assert.equal(nativeWriter.writes.length, 0);
channel.disconnect();
now += 33;
assert.equal(workerCapture.paint(drawFrame), true, 'native fallback must still have its generator');
assert.equal(nativeWriter.writes.length, 1);
workerCapture.close();
await tick();

const delayed = { ...hd, format: "RGBA" };
const cancelled = createVideoFrameCapture(delayed, error => errors.push(error), 1000 / 30);
const canvasWindow = cancelled.beginOpening();
const held = [];
for (let i = 0; i < 25; i++) {
  now += 34;
  delayed.currentTime = i / 30;
  assert.equal(cancelled.paint(drawFrame, true, 'opening'), true);
  held.push(frames.at(-1));
}
assert.equal(canvasWindow, 2_000, 'a color conversion must not shorten the player opening window');
assert.equal(cancelled.firstPicture.position, 0, 'keep the first full picture during a slow canvas start');
assert.ok(!held[0].closed && held.filter(frame => !frame.closed).length <= 12);
assert.equal(held.at(-1).closed, undefined);
now += canvasWindow;
delayed.currentTime = 3;
assert.equal(cancelled.paint(drawFrame, true, 'opening'), true);
held.push(frames.at(-1));
assert.ok(held[0].closed && held[1].closed, 'expire snapshots outside the opening window');
assert.equal(cancelled.firstPicture.position, 3, 'only advertise a position still retained in the queue');
cancelled.discardOpening();
assert.ok(held.every(f => f.closed), 'a failed preparation must release its snapshots');
cancelled.close();
await tick();

// A picture displayed before a press also needs the sound at its onset.
for (const [age, rate, expected] of [[20_000, 1, 20_000], [20_600, 1.03, 20_000], [-12_000, 1, 0], [500_000, 1, 0]]) {
  const player = { ...hd, currentTime: 135, timestamp: 135_000_000 - age, playbackRate: rate };
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  capture.beginOpening();
  assert.equal(capture.paint(drawFrame, true, 'opening', true), true);
  assert.equal(capture.firstPicture.audioAnchorUs, Math.round(now * 1000) - expected);
  capture.close();
  await tick();
}

// Waiting for the background, the original and the encoder can exceed a second.
// The same number of surfaces must cover a longer interval, starting at click.
{
  const player = { ...hd, playbackRate: 1 };
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  const first = now;
  const retained = [];
  capture.beginOpening();
  for (let i = 0; i < 45; i++) {
    now = first + i * 1000 / 30;
    player.currentTime = 135 + i / 30;
    player.timestamp += 33_333;
    capture.paint(drawFrame, true, 'opening', true);
  }
  assert.equal(capture.firstPicture.position, 135);
  capture.connectWorker({ postMessage({ frame, timestamp }) {
    retained.push(timestamp);
    frame.close();
  } }).start();
  assert.equal(retained[0], Math.round(first * 1000));
  assert.ok(retained.length <= capacity && retained.at(-1) - retained[0] > 1_390_000);
  assert.ok(retained.slice(1).every((t, i) => t - retained[i] <= 100_000));
  capture.close();
}

// A completed wait before the worker exists must be removed from the opening.
// Pending canvas pictures must not count against the decoder surface limit.
{
  const posted = [];
  const player = { ...hd };
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  const queue = capture.connectWorker({ postMessage(message) { posted.push(message); } });
  const first = now;
  for (const ms of [0, 33, 216, 249, 282]) {
    now = first + ms;
    if (ms === 216) capture.resume(150);
    player.timestamp += 33_333;
    assert.equal(capture.paint(drawFrame, true, 'opening', true), true);
  }
  queue.start();
  assert.deepEqual(posted.map(p => p.timestamp - posted[0].timestamp), [0, 33_000, 66_000, 99_000, 132_000]);
  assert.deepEqual(posted.map(p => p.frame.source === canvas), [false, true, true, true, true],
    'only the first snapshot may reserve a decoder surface during preparation');
  queue.received(true, false);
  now += 33;
  player.timestamp += 33_333;
  assert.equal(capture.paint(drawFrame, true, 'direct'), true);
  assert.ok(posted.at(-1).frame.source instanceof VideoFrame);
  assert.equal(posted.at(-1).detach, true, 'detach decoder pictures queued behind earlier canvas snapshots');
  capture.close();
  for (const { frame } of posted) frame.close();
}

// Mixing full-range canvas frames into limited-range I420 darkened the
// second through sixth frames of real Chromium H.264 downloads.
{
  const player = { ...hd, format: 'I420', playbackRate: 1 };
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  const sent = [];
  const input = capture.connectWorker({ postMessage(message) { sent.push(message); message.frame.close(); } });
  for (let n = 0; n < 12; n++) {
    now += 33;
    player.timestamp += 33_333;
    if (n === 6) input.start();
    assert.ok(capture.paint(assert.fail, true, n < 6 ? 'opening' : 'direct', true));
  }
  assert.equal(sent.length, 12);
  assert.ok(sent.every(m => m.direct && m.frame.format === 'I420'));
  assert.ok(sent.slice(1).every(m => m.detach));
  capture.close();
}

// A half-full encoder queue used to reject the 50ms picture just before a
// stall but accept a 17ms picture if it needed a more expensive canvas copy.
for (const direct of [false, true]) {
  const player = { ...hd, playbackRate: 1 };
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  const sent = [];
  const input = capture.connectWorker({ postMessage(message) { sent.push(message); message.frame.close(); } });
  input.start();
  for (let n = 0; n < 15; n++) {
    now += 33;
    player.timestamp += 33_333;
    assert.ok(capture.paint(drawFrame, true, 'canvas', true));
  }
  const last = player.timestamp;
  const start = now;
  for (const [ms, accepted] of [[17, false], [50, true], [150, true]]) {
    now = start + ms;
    player.timestamp = last + ms * 1000;
    assert.equal(capture.paint(drawFrame, true, direct ? 'direct' : 'canvas', true), accepted);
  }
  assert.deepEqual(sent.slice(-3).map(m => m.timestamp - sent.at(-3).timestamp), [0, 50_000, 150_000]);
  capture.close();
}

// CHZZK changes playback speed without a pause. Late callbacks must not
// replace the scaled media spacing with their wall-clock delivery times.
{
  const player = { ...hd, playbackRate: 1 };
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  const sent = [];
  const input = capture.connectWorker({ postMessage({ frame, timestamp }) { sent.push(timestamp); frame.close(); } });
  input.start();
  const start = now;
  for (const [ms, media, speed] of [[0, 0, 1], [100, 100, 1], [490, 203, 1.03], [500, 306, 1.03], [515, 406, 1]]) {
    now = start + ms;
    player.timestamp = media * 1000;
    player.playbackRate = speed;
    assert.ok(capture.paint(assert.fail, true, 'direct', true));
    input.received(true, false);
  }
  assert.deepEqual(sent.map(t => t - sent[0]), [0, 100_000, 200_000, 300_000, 400_000]);
  capture.close();
}

// A cold worker can finish preparation just as its encoder stalls.
{
  const player = { ...hd, playbackRate: 1 };
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  const sent = [];
  const input = capture.connectWorker({ postMessage({ frame, timestamp }) {
    sent.push(timestamp);
    frame.close();
  } });
  const first = now;
  for (let i = 0; i < 40; i++) {
    now = first + i * 1000 / 30;
    player.timestamp += 33_333;
    if (i === 30) input.start();
    capture.paint(drawFrame, true, i < 30 ? 'opening' : 'direct', true);
  }
  assert.equal(sent[0], Math.round(first * 1000));
  assert.ok(sent.at(-1) - sent[0] >= 1_200_000, 'leave room for the first frames after handoff');
  assert.ok(sent.slice(1).every((t, i) => t - sent[i] <= (t - sent[0] < 1_000_000 ? 67_000 : 100_000)));
  capture.close();
}

// Stop consuming for 1.48s. An empty decoder slot is not an empty encode
// slot. Completed snapshots may release the former before the latter.
for (const detach of [true, false]) {
  const player = { ...hd, playbackRate: 1 };
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  const sent = [];
  const input = capture.connectWorker({ postMessage(message) {
    sent.push(message);
    message.frame.close();
  } });
  input.start();
  const paint = () => {
    now += 1000 / 30;
    player.timestamp += 33_333;
    const taken = capture.paint(drawFrame, true, 'direct', true);
    if (taken && sent.at(-1).detach && detach) input.released();
    return taken;
  };
  for (let i = 0; i < 45; i++) paint();
  const pts = sent.map(m => m.timestamp - sent[0].timestamp);
  assert.ok(pts.at(-1) >= 1_366_000, 'capture must continue throughout the stall');
  assert.ok(pts.slice(1).every((t, i) => t > pts[i] && t - pts[i] <= 100_000));
  assert.equal(sent.filter(m => m.direct).length, detach ? sent.length : 3);
  const pending = sent.splice(0);
  for (const m of pending) input.received(m.direct, detach && m.detach);
  for (let i = 0; i < 10; i++) {
    assert.ok(paint(), 'resume the configured rate as soon as the queue clears');
    assert.equal(sent.at(-1).direct, true);
    assert.equal(sent.at(-1).detach, false);
    input.received(true, false);
  }
  sent.length = 0;
  for (let i = 0; i < 180; i++) paint();
  if (detach) {
    const span = sent.at(-1).timestamp - sent[0].timestamp;
    assert.ok(span >= 3_200_000, 'keep covering the scene when a compact queue is blocked for three seconds');
  }
  const cost = sent.reduce((sum, m) => sum + (m.direct ? 1 : 2), 0);
  assert.ok(cost >= 59 && cost <= 60, 'bound both compact and canvas pictures when encoding never resumes');
  assert.equal(paint(), false);
  capture.close();
}

// The fallback timer can see the same surface again hundreds of milliseconds
// late while the player is catching up. It must not move the source anchor.
{
  const player = { ...hd, playbackRate: 1 };
  const sent = [];
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  capture.connectWorker({ postMessage({ timestamp, frame }) { sent.push(timestamp); frame.close(); } }).start();
  const start = now;
  for (const [elapsed, media, accepted] of [[0, 0, true], [183, 0, false], [190, 33, true], [837, 33, false], [846, 66, true]]) {
    now = start + elapsed;
    player.timestamp = media * 1000;
    assert.equal(capture.paint(drawFrame, true, 'direct'), accepted);
  }
  assert.deepEqual(sent.map(t => (t - sent[0]) / 1000), [0, 33, 66]);
  capture.resume(0);
  for (const accepted of [true, false, true, true]) {
    now += 33;
    assert.equal(capture.paint(drawFrame, true, 'direct'), accepted, 'a permanently fixed input clock must still deliver frames');
  }
  capture.close();
}

// Reproduce the case where currentTime leads the displayed surface by 443ms.
// Decoder catch-up must never collect a picture later than the stop position.
for (const end of ['caught up', 'seek', 'dispose', 'overshoot']) {
  let callback, finished = 0;
  const player = Object.assign(new EventTarget(), hd, { playbackRate: 1, currentSrc: 'blob:abc', currentTime: 4.476,
    requestVideoFrameCallback(fn) { callback = fn; return 1; },
    cancelVideoFrameCallback() { callback = undefined; } });
  const sent = [];
  const capture = createVideoFrameCapture(player, assert.fail, 1000 / 30);
  const input = capture.connectWorker({ postMessage({ timestamp, frame }) { sent.push(timestamp); frame.close(); } });
  input.start();
  const start = now;
  for (const [elapsed, media] of [[0, 4000], [33, 4033]]) {
    now = start + elapsed;
    player.timestamp = media * 1000;
    assert.equal(capture.paint(drawFrame, true, 'direct'), true);
    input.received(true, false);
  }
  now += 443;
  assert.equal(input.drain(() => finished++), true);
  capture.close();
  if (end === 'seek') player.dispatchEvent(new Event('seeking'));
  else if (end === 'dispose') input.disconnect();
  else {
    player.currentTime += 0.5;
    for (const media of [4110, 4300, end === 'overshoot' ? 4477 : 4470]) {
      player.timestamp = media * 1000;
      callback();
      if (media <= 4476) input.received(true, false);
    }
  }
  assert.equal(finished, Number(end !== 'dispose'));
  assert.equal(callback, undefined);
  const expected = end === 'caught up' ? [0, 33, 110, 300, 470] : end === 'overshoot' ? [0, 33, 110, 300] : [0, 33];
  assert.deepEqual(sent.map(t => (t - sent[0]) / 1000), expected);
}

const workerSource = fs.readFileSync(new URL('../src/content/software_recording_worker.ts', import.meta.url), 'utf8');
const workerBody = ts.transpile(workerSource.replace(/^import .*$/gm, ''), { target: ts.ScriptTarget.ES2022 });
for (const mode of ['supported', 'unsupported', 'busy', 'slow-probe', 'slow-flush', 'standard']) {
  const probes = [], attempts = [], failures = [];
  let resume;
  const delayed = new Promise(resolve => { resume = resolve; });
  class Encoder {
    static async isConfigSupported({ hardwareAcceleration }) {
      probes.push(hardwareAcceleration);
      if (mode === 'slow-probe' && hardwareAcceleration === 'prefer-hardware') await delayed;
      return { supported: mode !== 'unsupported' || hardwareAcceleration === 'prefer-software' };
    }
    constructor({ error, output }) { this.error = error; this.output = output; attempts.push(this); }
    configure(config) { this.config = config; }
    encode(frame) { assert.ok(!frame.closed); this.warmup = frame; }
    async flush() {
      if (mode === 'slow-flush' && this.config.hardwareAcceleration === 'prefer-hardware') {
        await delayed;
        this.output({}, { decoderConfig: { codec: 'obsolete' } });
        this.error(Error('late hardware failure'));
      }
      if (mode === 'busy' && this.config.hardwareAcceleration === 'prefer-hardware') {
        const error = Error('encoder session busy');
        this.error(error);
        throw error;
      }
    }
    close() { this.state = 'closed'; }
  }
  const warm = new Function('VideoEncoder', 'US_PER_SECOND', 'STANDARD_RECORDING_FRAME_RATE', 'isFullHdRecordingSize', 'postMessage', `
    const addEventListener = () => {};
    ${workerBody}
    return warmVideoEncoder;
  `)(Encoder, 1_000_000, 30, isFullHdRecordingSize, message => failures.push(message));
  const encoder = await warm(mode === 'standard' ? { width: 852, height: 480 } : { width: 1920, height: 1080 },
    (_, metadata) => failures.push(metadata));
  assert.deepEqual(probes, mode === 'standard' ? ['prefer-software']
    : mode === 'supported' ? ['prefer-hardware'] : ['prefer-hardware', 'prefer-software']);
  assert.equal(encoder.config.hardwareAcceleration, probes.at(-1));
  assert.equal(encoder.warmup.closed, true);
  resume();
  await new Promise(resolve => setImmediate(resolve));
  if (mode === 'slow-probe') assert.equal(attempts.length, 1);
  assert.deepEqual(failures, [], 'a failed warmup must not abort the active recording');
  if (mode === 'busy' || mode === 'slow-flush') assert.equal(attempts[0].state, 'closed');
  encoder.close();
}

// A busy first composite delays both initial deliveries beyond the clock
// limit. A later packet corrects the estimate without retaining extra audio.
{
  const time = now;
  now = 2_000;
  const closed = new Set();
  let cancelled = 0;
  globalThis.MediaStreamTrackProcessor = class {
    readable = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 29; i++) {
          controller.enqueue({ timestamp: 1_360_000 + i * 20_000, close() { closed.add(i); } });
        }
      },
      cancel() { cancelled++; },
    });
  };
  const snapshot = keepPlaybackAudio({}).snapshot();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(playbackDelayUs(0.058, snapshot.observedUs), 80_000);
  assert.deepEqual([...closed], [26, 27, 28]);
  snapshot.close();
  await tick();
  assert.equal(closed.size, 29);
  assert.equal(cancelled, 1);
  delete globalThis.MediaStreamTrackProcessor;
  now = time;
}

// The two readers see the same packet at the join. Only the tail corresponding
// to the first picture may precede it, including a partial stereo packet.
{
  const previous = globalThis.AudioData;
  globalThis.AudioData = class { constructor(init) { Object.assign(this, init); } };
  try {
    const packet = index => ({
      sampleRate: 1000, numberOfChannels: 2, numberOfFrames: 20, duration: 20_000,
      timestamp: 720_000 + 20_000 * index,
      copyTo(target, { planeIndex, frameOffset }) {
        for (let j = 0; j < target.length; j++) target[j] = index * 20 + planeIndex * 1000 + frameOffset + j;
      },
    });
    const history = Array.from({ length: 13 }, (_, i) => packet(i));
    const first = packet(12);
    assert.equal(playbackDelayUs(0.058, 80_130), 80_000, 'a cold device estimate must not drop 44ms of live sound');
    assert.equal(playbackDelayUs(0.058, 79_920), 79_920);
    assert.equal(playbackDelayUs(0.058, 210_000), 58_000, 'do not use a stalled or unrelated clock');
    assert.equal(playbackDelayUs(0.058, -12_000), 58_000);
    assert.equal(playbackDelayUs(0, Infinity), 0);
    const audio = prependPlaybackAudio(history, first, 1_007_000, playbackDelayUs(0.058, 80_130));
    // A blocked renderer reads the native FIFO only after another 10 packets
    // have arrived. The old 12-slot queue left just two before the join.
    const closed = [];
    globalThis.MediaStreamTrackProcessor = class {
      constructor({ maxBufferSize }) {
        this.readable = new ReadableStream({
          start(controller) {
            for (let i = 22 - maxBufferSize; i < 22; i++) {
              controller.enqueue({ ...packet(i), close() { closed.push(i); } });
            }
          },
        });
      }
    };
    const late = keepPlaybackAudio({}).snapshot();
    await new Promise(resolve => setImmediate(resolve));
    const recovered = late.prepend(first, 1_007_000, 80_000);
    assert.deepEqual(recovered.data, audio.data, 'a late first read must preserve the complete waveform');
    assert.equal(closed.length, 24);
    delete globalThis.MediaStreamTrackProcessor;
    assert.equal(audio.timestamp, 827_000);
    assert.equal(audio.numberOfFrames, 153);
    const channel = base => Array.from({ length: 153 }, (_, i) => base + 107 + i);
    assert.deepEqual([...audio.data], [...channel(0), ...channel(1000)], 'no earlier samples, duplicated join, or missing syllables');
    assert.equal(prependPlaybackAudio(history.slice(6), first, 1_007_000, 80_000).numberOfFrames, 140,
      'a partial margin cannot disqualify a complete prefix');
    assert.equal(prependPlaybackAudio(history, first, 962_000, 80_000).numberOfFrames, 180,
      'even including the extra packet, keep the absolute limit of 160ms');
    assert.equal(prependPlaybackAudio(history, first, 1_007_000, 0), undefined);
    assert.equal(prependPlaybackAudio(history.slice(0, 12), first, 1_007_000, 80_000), undefined);
    assert.equal(prependPlaybackAudio(history, first, 7_000, 80_000), undefined);
    assert.equal(prependPlaybackAudio(history.slice(10), first, 1_007_000, 80_000), undefined);
    history[9].timestamp -= 500_000;
    assert.equal(prependPlaybackAudio(history, first, 1_007_000, 80_000), undefined);
  } finally {
    if (!previous) delete globalThis.AudioData;
    else globalThis.AudioData = previous;
  }
}

// Hold the real worker's encode loop behind a busy encoder. Stop while the
// remaining pictures are still unread, including pictures preceding a pause.
for (const [discard, delay, aligned] of [[false, 0], [true, 0], [false, 80_000], [true, 80_000], [false, 80_000, true], [true, 80_000, true]]) {
  const initialOffset = aligned ? 0 : delay;
  const frameStart = frames.length;
  const encoded = [], replies = [], audio = [], samples = [];
  let release, releaseAudio;
  const blockedAudio = new Promise(resolve => { releaseAudio = resolve; });
  class AudioSample {
    constructor(data) { this.data = data; }
    setTimestamp(seconds) { this.timestamp = Math.round(seconds * 1e6); }
    close() { this.data.close(); }
  }
  const sink = { async add(sample) {
    audio.push(sample.timestamp);
    await blockedAudio;
  } };
  const packet = timestamp => {
    const data = { timestamp, duration: 33_000, close() { this.closed = true; } };
    samples.push(data);
    return { type: 'audio', data };
  };
  const encoder = {
    encodeQueueSize: 4,
    addEventListener(event, listener) {
      assert.equal(event, 'dequeue');
      release = () => { this.encodeQueueSize = 0; listener(); };
    },
    encode(frame) { encoded.push(frame.timestamp); },
    async flush() { assert.equal(encoded.length, 10, 'drain every submitted frame before flushing'); },
    close() {},
  };
  const run = new Function('createRecordingTimeline', 'US_PER_SECOND', 'STANDARD_RECORDING_FRAME_RATE', 'encoder', 'postMessage', 'AudioSample', 'sink', `
    let onmessage;
    const addEventListener = (_, callback) => { onmessage = callback; };
    ${workerBody}
    videoEncoder = encoder;
    audioSource = sink;
    recording = { async finalize() {} };
    started = true;
    return data => onmessage({ data });
  `)(createRecordingTimeline, 1_000_000, 30, encoder, message => replies.push(message), AudioSample, sink);
  run({ type: 'start', captureStartedAt: Date.now(), audioDelayUs: delay, tracks: { video: 'frames' } });
  const inputs = [];
  for (let i = 0; i < 10; i++) {
    if (i === 5) {
      run({ type: 'pause' });
      run(packet(165_000));
      assert.ok(samples.at(-1).closed, 'release audio received while paused');
      now += 800;
      run({ type: 'resume', at: Date.now(), elapsedMs: 165, videoClockUs: 2_000_000 });
    }
    // The decoder clock rewinds, the transferred capture clock stays monotonic.
    const frame = new VideoFrame({ ...hd, timestamp: (i % 5) * 33_000, format: 'NV12',
      colorSpace: { toJSON: () => hd.colorSpace }, allocationSize: () => 12,
      async copyTo(bytes) {
        if (i === 2) throw Error('simulated readback failure');
        bytes[0] = i;
        return [{ offset: 0, stride: 4 }];
      },
    });
    inputs.push(frame);
    const input = packet((i % 5) * 33_000);
    if (i === 0 && aligned) {
      input.aligned = true;
      input.data.timestamp -= delay;
      input.data.duration += delay;
    }
    run(input);
    run({ type: 'frame', direct: true, detach: i > 0,
      timestamp: i < 5 ? 1_000_000 + i * 33_000 : 2_000_000 + (i - 5) * 33_000, frame });
    now += 33;
    if (!i) await tick();
  }
  if (!discard) run({ type: 'stop' });
  await tick();
  assert.equal(encoded.length, 0);
  assert.equal(replies.some(r => r.type === 'frame-read'), false, 'encoder still owns the first input');
  assert.equal(replies.filter(r => r.type === 'surface-released').length, 8);
  assert.equal(inputs[2].closed, undefined, 'preserve the source when snapshotting fails');
  assert.ok(inputs[9].closed, 'release a copied surface without waiting for the busy encoder');
  assert.equal(replies.some(r => r.type === 'stopped'), false);
  if (discard) {
    run({ type: 'discard' });
    assert.deepEqual(replies.at(-1), { type: 'discarded' });
    assert.ok(samples.every(data => data.closed), 'close blocked and queued audio before acknowledging cancellation');
    assert.ok(frames.slice(frameStart).every(frame => frame.closed), 'release unread frames, copies and blocked input before acknowledging cancellation');
  }
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replies.some(r => r.type === 'stopped'), false, 'wait for the audio writer as well as video');
  assert.deepEqual(audio, [initialOffset]);
  releaseAudio();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(samples.every(data => data.closed));
  if (discard) {
    assert.deepEqual(audio, [initialOffset]);
    assert.deepEqual(encoded, [], 'an encoder becoming writable cannot revive cancelled work');
    assert.equal(replies.some(r => r.type === 'stopped'), false);
    continue;
  }
  assert.deepEqual(encoded, inputs.map((_, i) => i * 33_000));
  const expectedAudio = encoded.map((t, i) => t + (i === 0 ? initialOffset : delay)).filter(t => t < encoded.at(-1) + 33_333);
  assert.deepEqual(audio, expectedAudio, 'keep audio through the final picture, excluding device lookahead past stop');
  assert.equal(replies.filter(r => r.type === 'audio-read').length, samples.length);
  assert.ok(inputs.every(frame => frame.closed));
  assert.deepEqual(replies.filter(r => r.type === 'frame-read').map(r => r.detached), inputs.map((_, i) => i !== 0 && i !== 2));
  assert.deepEqual(replies.at(-1), { type: 'stopped' });
}

// A cancelled worker cannot deliver more chunks to the next recording. Wait
// only for its cleanup reply and bound the lifetime of an unresponsive worker.
{
  const source = fs.readFileSync(new URL('../src/content/software_recording.ts', import.meta.url), 'utf8');
  const body = ts.transpile(source.slice(source.indexOf('function releaseWorker('), source.indexOf('export function isLivePlayer(')), { target: ts.ScriptTarget.ES2022 });
  const connect = new Function(body + ';return connectAudioInput;')();
  const packets = [];
  let read, cancelled = 0;
  const reader = { read() { return new Promise(resolve => { read = resolve; }); }, async cancel() { cancelled++; } };
  const push = async index => {
    const value = { index, close() { this.closed = true; } };
    const complete = read;
    read = undefined;
    complete({ value });
    await tick();
    return value;
  };
  const input = connect({ getReader: () => reader }, { postMessage(message, transfer) {
    assert.equal(message.type, 'audio');
    assert.deepEqual(transfer, [message.data]);
    packets.push(message.data.index);
  } }, 2, assert.fail);
  input.start();
  await push(1);
  await push(2);
  assert.equal(read, undefined, 'do not accumulate audio while a worker is blocked');
  input.received();
  await push(3);
  input.received();
  input.close();
  input.close();
  assert.ok((await push(4)).closed, 'a late audio read after stop must be closed locally');
  assert.deepEqual(packets, [1, 2, 3]);
  assert.equal(cancelled, 1);

  for (const outcome of ['stopped', 'discarded', 'timeout', 'post failed']) {
    let timeout;
    const calls = [];
    const release = new Function('setTimeout', 'clearTimeout', body + ';return releaseWorker;')(
      (callback, delay) => { assert.equal(delay, 2000); return timeout = callback; },
      timer => { assert.equal(timer, timeout); timeout = undefined; });
    const worker = {
      onmessage() { assert.fail('stale recording callback'); },
      postMessage(message) {
        assert.deepEqual(message, { type: 'discard' });
        calls.push('discard');
        if (outcome === 'post failed') throw new Error('unreachable worker');
      },
      terminate() { calls.push('terminate'); },
    };
    release(worker, outcome !== 'stopped');
    if (outcome === 'discarded' || outcome === 'timeout') {
      worker.onmessage({ data: { type: 'chunk' } });
      assert.deepEqual(calls, ['discard']);
      if (outcome === 'timeout') timeout();
      else worker.onmessage({ data: { type: 'discarded' } });
    }
    assert.deepEqual(calls, outcome === 'stopped' ? ['terminate'] : ['discard', 'terminate']);
    assert.equal(timeout, undefined);
    assert.equal(worker.onmessage, null);
    assert.equal(worker.onerror, null);
  }
}

// Load the unbundled worker selector with the capabilities of a supported browser.
globalThis.CROPCLIP_SOFTWARE_RECORDING_SOURCE = 'available';
globalThis.MediaStreamTrackProcessor = class {};
const { canUseSoftwareRecording, getSoftwareVideoCodec, prepareSoftwareRecorder } = await import('../dist/content/software_recording.js');
{
  const { createRecordingController } = await import('../dist/content/recording_controller.js');
  const { prepareDirectRecordingEncoder } = createRecordingController({});
  const settings = { outputFormat: 'mp4', recordingCodec: 'hevc' };
  const original = globalThis.MediaRecorder;
  try {
    const bare = 'video/mp4;codecs=hvc1,mp4a.40.2';
    globalThis.MediaRecorder = { isTypeSupported: type => type === bare || type.includes('avc1') };
    const native = await prepareDirectRecordingEncoder(settings, true, true);
    assert.equal(native.mimeType, bare, 'retain the supported native H.265 format');
    assert.equal(native.preferSoftware, false, 'do not start a worker with a missing H.265 profile');
    assert.equal(await prepareSoftwareRecorder({ getVideoTracks: assert.fail }, 1920, 1080, 'mp4', 8_000_000,
      new AbortController().signal, true, undefined, undefined, bare), null, 'reject before attaching any tracks');
    assert.equal(getSoftwareVideoCodec('video/mp4;codecs="hev1,opus"'), null);
    const avc = await prepareDirectRecordingEncoder(settings, false, true);
    assert.equal(avc.preferSoftware, true, 'H.265 preference alone must not disable the H.264 worker');
    assert.deepEqual(getSoftwareVideoCodec(avc.mimeType), { codec: 'avc' });
    for (const profile of ['hvc1.1.6.L153.B0', 'hev1.1.6.L123.B0']) {
      globalThis.MediaRecorder = { isTypeSupported: type => type.includes(profile) };
      const supported = await prepareDirectRecordingEncoder(settings, true, true);
      assert.equal(supported.preferSoftware, true);
      assert.deepEqual(getSoftwareVideoCodec(supported.mimeType), { codec: 'hevc', profile });
    }
    for (const codec of ['vp8', 'vp9']) assert.deepEqual(getSoftwareVideoCodec('video/webm;codecs=' + codec), { codec });
  } finally {
    if (original === undefined) delete globalThis.MediaRecorder;
    else globalThis.MediaRecorder = original;
  }
}
const fallbackSettings = { enableOriginalStreamRecording: true, outputFormat: 'webm', videoBitsPerSecond: 8_000_000 };
const standardPlayer = { videoWidth: 853, videoHeight: 480 };
assert.equal(canUseSoftwareRecording(standardPlayer, fallbackSettings), true);
for (const change of [{ enableOriginalStreamRecording: false }, { outputFormat: 'mp4' }, { recordingCodec: 'hevc' }, { enable60fps: true }]) {
  assert.equal(canUseSoftwareRecording(standardPlayer, { ...fallbackSettings, ...change }), false);
}
assert.equal(canUseSoftwareRecording(hd, fallbackSettings), true);
assert.equal(canUseSoftwareRecording(hd, { ...fallbackSettings, enableOriginalStreamRecording: false }), false);
globalThis.OffscreenCanvas = class {};
for (const enableOriginalStreamRecording of [true, false]) {
  for (const full of [true, false]) {
    const player = { ...standardPlayer, duration: Infinity, currentSrc: 'blob:live' };
    const settings = { ...fallbackSettings, enableOriginalStreamRecording };
    assert.equal(canUseSoftwareRecording(player, settings, full), true);
    assert.equal(canUseSoftwareRecording(player, { ...settings, enable60fps: true, outputFormat: 'mp4', recordingCodec: 'hevc' }, full), true);
    assert.equal(canUseSoftwareRecording({ ...player, mediaKeys: {} }, settings, false), false);
  }
}
delete globalThis.OffscreenCanvas;
delete globalThis.MediaStreamTrackProcessor;
delete globalThis.CROPCLIP_SOFTWARE_RECORDING_SOURCE;
assert.equal(canUseSoftwareRecording(standardPlayer, fallbackSettings), false);

const picturesClock = createPictureClock();
assert.equal(picturesClock.timestamp(1_000_000, 34_000_000), 1_000_000);
assert.equal(picturesClock.timestamp(1_380_000, 34_033_333), 1_033_333, 'renderer delay must not move the scene away from its audio');
assert.equal(picturesClock.timestamp(1_400_000, 34_066_667), 1_066_667);
assert.equal(picturesClock.timestamp(1_433_333, 0), 1_433_333, 'rewinding must resume from capture time');
picturesClock.reset();
assert.equal(picturesClock.timestamp(3_000_000, 33_333), 3_000_000);
assert.equal(picturesClock.timestamp(3_033_333, 99_000_000), 3_033_333, 'switching media clocks cannot stretch the recording');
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

  const resumed = createRecordingTimeline(now);
  assert.equal(resumed.video(11_000_000), 0);
  resumed.pause();
  now += 1500;
  resumed.resume(now, 500, 12_500_000);
  now += 85;
  assert.equal(resumed.video(12_585_000), 585_000, 'a repaint delayed by 85ms must keep its actual capture time');
  assert.equal(resumed.audio(5_000_000, 10_000), 500_000, 'audio keeps its own input clock on the same segment');

  const late = createRecordingTimeline(now);
  now += 1400;
  for (let i = 0; i < 42; i++) {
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
for (const [previous, gap, expected] of [
  [0.5, 0.3, false], [1, 0.1, false], [1, 0.119, false], [1, 0.12, true],
  [23.876, 0.154, true], [29.228, 0.127, true], [1, 0.2, true],
]) {
  const frames = [previous, previous + gap, previous + gap + 0.03];
  assert.equal(isRecordingGap(previous, gap), expected);
  assert.equal(findRepairableVideoGaps(frames, 30, { opening: false, middle: true }).length, Number(expected));
}
const slowSource = Array.from({ length: 16 }, (_, i) => 1 + i * 0.15);
assert.deepEqual(findRepairableVideoGaps(slowSource, 30, { opening: false, middle: true }), [],
  'do not shorten a continuously low frame rate source');
{
  const frames = [0];
  const advance = seconds => frames.push(frames.at(-1) + seconds);
  for (let i = 0; i < 140; i++) advance(1 / 30);
  for (const gap of [.113, .155, .1, .143, .14, .235, .184, .167, .133, .882]) advance(gap);
  for (let i = 0; i < 70; i++) advance(1 / 30);
  advance(.127);
  const repairs = findRepairableVideoGaps(frames, 30, { opening: true, middle: true });
  assert.equal(repairs.length, 8);
  assert.ok(repairs.some(g => g.end - g.start > .84), 'preserve repair of the long stall despite smaller gaps');
  assert.ok(repairs.every((g, i) => !i || repairs[i - 1].end <= g.start), 'filters need chronological intervals');
}
console.log('recording timeline and encoder gap checks passed');
console.log('frame capture color path, backpressure and cleanup checks passed');
