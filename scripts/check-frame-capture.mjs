import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { createPictureClock, createRecordingTimeline, OPENING_BUFFER_MS } from '../dist/content/recording_timeline.js';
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
const channel = workerCapture.connectWorker(worker);
now += 40;
const firstSnapshot = now;
const capacity = Math.ceil(channel.windowMs * 30 / 1000);
assert.equal(capacity, 30);
for (let i = 0; i < capacity - 3; i++) {
  hd.timestamp += 33_333;
  assert.equal(workerCapture.paint(drawFrame, true, 'opening'), true);
  now += 33;
}
assert.equal(pictures.length, 0, 'the encoder is still preparing');
channel.start();
assert.deepEqual(pictures.map(p => p.timestamp), Array.from({ length: capacity - 3 }, (_, i) => (firstSnapshot + i * 33) * 1000));
assert.ok(pictures.every(p => p.source === canvas));
for (let i = 0; i < 3; i++) {
  assert.equal(workerCapture.paint(drawFrame, true, 'canvas'), true);
  now += 33;
}
assert.equal(workerCapture.paint(drawFrame, true, 'direct'), false, 'an unresponsive worker cannot retain unlimited frames');
for (const _ of pictures) channel.received();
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

const cancelled = createVideoFrameCapture({ ...hd, format: "RGBA" }, error => errors.push(error), 1000 / 30);
const waiting = cancelled.connectWorker(worker);
const held = [];
for (let i = 0; i < 14; i++) {
  now += 34;
  assert.equal(cancelled.paint(drawFrame, true, 'opening'), true);
  held.push(frames.at(-1));
}
assert.ok(held[0].closed && held[1].closed, 'expire snapshots outside the opening window');
assert.equal(held.at(-1).closed, undefined);
waiting.disconnect();
assert.ok(held.every(f => f.closed), 'a failed preparation must release its snapshots');
cancelled.close();
await tick();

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
  assert.deepEqual(posted.map(p => p.frame.source === canvas), [false, false, false, true, true]);
  queue.received();
  now += 33;
  player.timestamp += 33_333;
  assert.equal(capture.paint(drawFrame, true, 'direct'), true);
  assert.ok(posted.at(-1).frame.source instanceof VideoFrame);
  capture.close();
  for (const { frame } of posted) frame.close();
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
    input.received();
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
      input.received();
    }
  }
  assert.equal(finished, Number(end !== 'dispose'));
  assert.equal(callback, undefined);
  const expected = end === 'caught up' ? [0, 33, 110, 300, 470] : end === 'overshoot' ? [0, 33, 110, 300] : [0, 33];
  assert.deepEqual(sent.map(t => (t - sent[0]) / 1000), expected);
}

// Hold the real worker's encode loop behind a busy encoder. Stop while the
// remaining pictures are still unread, including pictures preceding a pause.
{
  const source = fs.readFileSync(new URL('../src/content/software_recording_worker.ts', import.meta.url), 'utf8');
  const body = ts.transpile(source.replace(/^import .*$/gm, ''), { target: ts.ScriptTarget.ES2022 });
  const encoded = [], replies = [];
  let release;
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
  const run = new Function('createRecordingTimeline', 'US_PER_SECOND', 'STANDARD_RECORDING_FRAME_RATE', 'encoder', 'postMessage', `
    let onmessage;
    const addEventListener = (_, callback) => { onmessage = callback; };
    ${body}
    videoEncoder = encoder;
    recording = { async finalize() {} };
    started = true;
    return data => onmessage({ data });
  `)(createRecordingTimeline, 1_000_000, 30, encoder, message => replies.push(message));
  run({ type: 'start', captureStartedAt: Date.now(), tracks: { video: 'frames' } });
  const inputs = [];
  for (let i = 0; i < 10; i++) {
    if (i === 5) {
      run({ type: 'pause' });
      now += 800;
      run({ type: 'resume', at: Date.now(), elapsedMs: 165, videoClockUs: 2_000_000 });
    }
    // The decoder clock rewinds, the transferred capture clock stays monotonic.
    const frame = new VideoFrame({ timestamp: (i % 5) * 33_000, format: 'NV12' });
    inputs.push(frame);
    run({ type: 'frame', timestamp: i < 5 ? 1_000_000 + i * 33_000 : 2_000_000 + (i - 5) * 33_000, frame });
    now += 33;
    if (!i) await tick();
  }
  run({ type: 'stop' });
  await tick();
  assert.equal(encoded.length, 0);
  assert.equal(replies.some(r => r.type === 'stopped'), false);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(encoded, inputs.map((_, i) => i * 33_000));
  assert.ok(inputs.every(frame => frame.closed));
  assert.equal(replies.filter(r => r.type === 'frame-read').length, inputs.length);
  assert.deepEqual(replies.at(-1), { type: 'stopped' });
}

// Load the unbundled worker selector with the capabilities of a supported browser.
globalThis.CROPCLIP_SOFTWARE_RECORDING_SOURCE = 'available';
globalThis.MediaStreamTrackProcessor = class {};
const { canUseSoftwareRecording } = await import('../dist/content/software_recording.js');
const fallbackSettings = { enableOriginalStreamRecording: true, outputFormat: 'webm', videoBitsPerSecond: 8_000_000 };
const standardPlayer = { videoWidth: 853, videoHeight: 480 };
assert.equal(canUseSoftwareRecording(standardPlayer, fallbackSettings), true);
for (const change of [{ enableOriginalStreamRecording: false }, { outputFormat: 'mp4' }, { recordingCodec: 'hevc' }, { enable60fps: true }]) {
  assert.equal(canUseSoftwareRecording(standardPlayer, { ...fallbackSettings, ...change }), false);
}
assert.equal(canUseSoftwareRecording(hd, fallbackSettings), true);
assert.equal(canUseSoftwareRecording(hd, { ...fallbackSettings, enableOriginalStreamRecording: false }), false);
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
