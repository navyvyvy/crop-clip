import * as recordingTime from "../dist/shared/recording_time.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HEVC_MP4_MIME_TYPES, RECORDING_MIME_CANDIDATES, STARTUP_SHORT_STALL_WINDOW_SECONDS } from "../dist/shared/types.js";
import { getRegionLimit } from "../dist/shared/normalize.js";
import { getNextRecordingFrameDeadline } from "../dist/content/frame_capture.js";
import { computeDirectLayout as layoutForCapture, drawRecordingLayout } from "../dist/content/crop_layout.js";

if (!global.gc) {
  const result = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url)], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const text = ["region_selector.ts", "recording_controller.ts", "player_capture.ts", "recording_session.ts"].map(name => fs.readFileSync(new URL(`../src/content/${name}`, import.meta.url), "utf8")).join("\n").replace(/^export /gm, "");
const file = ts.createSourceFile("region_selector.ts", text, ts.ScriptTarget.Latest, true);
const functions = [];
const startupFunctions = [];
const lifecycleFunctions = [];
const lifecycleNames = new Set([
  "createRecordingSession", "getRecordingElapsedMs", "watchDirectRecordingSource", "stopDirectRecordingAfterSourceChange",
  "stopDirectRecording", "stopAndSaveRecording", "beginRecordingHandoff", "requestDirectPartStop", "releaseDirectRecordingCapture",
  "releaseDirectRecordingRecorder", "cleanupDirectRecordingSession", "finishDirectRecording", "finalizeDirectRecording",
  "recordingMetadata", "failDirectRecordingSession", "cancelDirectRecordingSession", "abortDirectRecordingSession", "ignoreRecordingRejection",
]);
let drawFrameSource;
let borderControlsSource;
let toggleRecordingSource;
let runRecordingCommandSource;
let selectDirectMimeTypeSource;
function visit(node) {
  if (ts.isFunctionDeclaration(node) && lifecycleNames.has(node.name?.text)) lifecycleFunctions.push(node.getText(file));
  if (ts.isFunctionDeclaration(node) && node.name?.text === "runRecordingCommand") runRecordingCommandSource = node.getText(file);
  if (ts.isFunctionDeclaration(node) && node.name?.text === "selectDirectMimeType") selectDirectMimeTypeSource = node.getText(file);
  if (ts.isFunctionDeclaration(node) && node.name?.text === "toggleRecording") toggleRecordingSource = node.getText(file);
  if (ts.isFunctionDeclaration(node) && node.name?.text === "attachBorderControls") borderControlsSource = node.getText(file);
  if (ts.isFunctionDeclaration(node) && ["startDirectRecording", "startScreenRecording", "syncStartedRecording", "createRecordingSession", "prepareDirectRecordingEncoder", "requiresHardwareDiscovery", "checkDirectRecordingEncoder", "ignoreRecordingRejection", "releaseDirectRecordingCapture", "stopRecordingStream", "cancelDirectRecordingSession", "abortDirectRecordingSession", "requestDirectPartStop", "releaseDirectRecordingRecorder", "cleanupDirectRecordingSession"].includes(node.name?.text)) startupFunctions.push(node.getText(file));
  if (ts.isVariableDeclaration(node) && node.name.getText(file) === "drawFrame") drawFrameSource = node.initializer.getText(file);
  if (ts.isFunctionDeclaration(node) && ["watchPlayerDetachment", "getVideoStream", "handleDetachedPlayer", "stopDirectRecordingForUnload", "stopDirectRecordingAfterSourceChange", "stopRegionLayoutWatch", "stopRecordingStream", "releaseDirectRecordingCapture", "releaseDirectRecordingRecorder", "cleanupDirectRecordingSession", "startDirectPart", "finalizeDirectRecording", "recordingMetadata", "cancelDirectRecordingSession", "abortDirectRecordingSession", "failDirectRecordingSession", "finishDirectRecording", "requestDirectPartStop"].includes(node.name?.text)) {
    functions.push(node.getText(file));
  }
  ts.forEachChild(node, visit);
}
visit(file);
const selectMime = new Function("MediaRecorder", "RECORDING_MIME_CANDIDATES", "HEVC_MP4_MIME_TYPES", `
  const RECORDING_FORMAT = { webm: 'webm', mp4: 'mp4' };
  ${ts.transpile(selectDirectMimeTypeSource, { target: ts.ScriptTarget.ES2022 })}
  return selectDirectMimeType;
`);
const selectSupportedMime = recorder => selectMime(recorder, RECORDING_MIME_CANDIDATES, HEVC_MP4_MIME_TYPES);
assert.equal(selectSupportedMime({ isTypeSupported: () => true })({ outputFormat: "webm" }).mimeType,
  "video/webm;codecs=avc1", "prefer H.264 to preserve fast MP4 splitting without re-encoding");
assert.equal(selectSupportedMime({ isTypeSupported: type => type.includes("vp8") })({ outputFormat: "webm" }).mimeType,
  "video/webm;codecs=vp8,opus");
assert.equal(selectSupportedMime({ isTypeSupported: type => type.includes("vp9") })({ outputFormat: "webm" }).mimeType,
  "video/webm;codecs=vp9,opus");
assert.match(selectSupportedMime({ isTypeSupported: () => true })({ outputFormat: "mp4" }).mimeType, /^video\/mp4/);
assert.equal(selectSupportedMime({ isTypeSupported: () => true })({ outputFormat: "mp4", recordingCodec: "hevc" }, true).mimeType, HEVC_MP4_MIME_TYPES[0]);
assert.match(selectSupportedMime({ isTypeSupported: () => true })({ outputFormat: "mp4", recordingCodec: "hevc" }).mimeType, /avc1/);
assert.match(selectSupportedMime({ isTypeSupported: type => /hev1|avc1/.test(type) })({ outputFormat: "mp4", recordingCodec: "hevc" }, true).mimeType, /hev1/);
assert.match(selectSupportedMime({ isTypeSupported: type => !/hvc1|hev1/.test(type) })({ outputFormat: "mp4", recordingCodec: "hevc" }, true).mimeType, /avc1/);
assert.throws(() => selectSupportedMime({ isTypeSupported: () => false })({ outputFormat: "webm" }), /WebM/);
console.log("recording codec selection checks passed");
const stopSource = functions.find(code => code.startsWith("function requestDirectPartStop("));
const stopPart = new Function('releaseDirectRecordingCapture', `${ts.transpile(stopSource, { target: ts.ScriptTarget.ES2022 })}; return requestDirectPartStop;`)(session => { session.releases = (session.releases ?? 0) + 1; });
for (const cancelRequested of [false, true]) {
  let flushes = 0, stops = 0;
  const session = { cancelRequested, recorder: {
    state: "recording", requestData() { flushes++; }, stop() { stops++; this.state = "inactive"; },
  } };
  stopPart(session);
  stopPart(session);
  assert.equal(flushes, 0, "stop already emits the final blob without an extra flush");
  assert.equal(stops, 1, "stop the encoder exactly once");
  assert.equal(session.releases, 1, "release capture without waiting for the encoder's stop event");
}
{
  let now = 0, timeout, fired = false;
  const timers = {
    clearTimeout(id) { if (timeout?.id === id) timeout = undefined; },
    setTimeout(run, ms) {
      assert.equal(timeout, undefined, "replace the previous inactivity timeout");
      timeout = { id: now + ms, run };
      return timeout.id;
    },
  };
  const stop = new Function('releaseDirectRecordingCapture', 'window', 'RECORDER_STOP_EVENT_TIMEOUT_MS',
    `${ts.transpile(stopSource, { target: ts.ScriptTarget.ES2022 })}; return requestDirectPartStop;`)(() => {}, timers, 5000);
  const session = { recorder: { state: 'recording', stop() {}, dispose() {} }, finishAfterStop(timedOut) { fired = timedOut; } };
  stop(session);
  for (now of [4100, 8000, 10300]) {
    assert.ok(timeout.id > now);
    session.recorder.ondrain();
  }
  assert.equal(timeout.id, 15300, "draining pictures must not be cut off after five seconds in total");
  assert.equal(fired, false);
  timeout.run();
  assert.equal(fired, true, "a stalled worker still reaches recovery");
}
console.log("recording cancellation flush checks passed");
for (const cancelRequested of [false, true]) {
  const session = { cancelRequested, recorder: { state: 'recording', stop() { throw Error('stop failed'); } } };
  if (cancelRequested) assert.doesNotThrow(() => stopPart(session));
  else assert.throws(() => stopPart(session), /stop failed/, 'normal stop failures must still reach recovery');
  assert.equal(session.releases, 1, 'stop errors must still release capture');
}
const { cleanup, cancel, getVideoStream, startDirectPart, messages, observers, detachTimers, layoutWatch } = new Function("recordingTime", "MediaStream", `
  let directSession = null;
  let regionLayoutVideo = null, regionLayoutObserver = null, regionLayoutSyncFrame = null;
  const layoutWatch = { disconnected: false, get video() { return regionLayoutVideo; },
    watch(video) { regionLayoutVideo = video; regionLayoutObserver = { disconnect() { layoutWatch.disconnected = true; } }; } };
  const playerCaptureStreams = new WeakMap();
  const openingCapture = { detach() {} };
  const detachTimers = new Map();
  const window = { clearInterval() {}, setTimeout(fn) { detachTimers.set(1, fn); return 1; }, clearTimeout(id) { detachTimers.delete(id); } };
  const AUDIO_BITS_PER_SECOND = 128000, MILLISECONDS_PER_SECOND = 1000, FINALIZE_REPLY_TIMEOUT_MS = 30_000;
  const messages = [];
  const observers = [];
  class MutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() { this.connected = true; }
    disconnect() { this.connected = false; }
  }
  const sendRuntimeMessage = async message => {
    messages.push(message);
    if (message.type === 'FINALIZE_RECORDING' && ['finalize-response', 'finalize-rejection'].includes(message.recordingId)) {
      if (message.recordingId === 'finalize-rejection') throw new Error('disk failed');
      return { ok: false, error: 'disk failed' };
    }
    if (message.type === 'RECORDING_ERROR') return { ok: false, error: message.error };
    return { ok: true };
  };
  class MediaRecorder {
    constructor() { this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    requestData() {}
    stop() { this.state = 'inactive'; }
  }
  const flushDirectCheckpoints = () => {};
  const sendCheckpointMessage = sendRuntimeMessage;
  ${ts.transpile(functions.join("\n"), { target: ts.ScriptTarget.ES2022 })}
  return { cleanup: cleanupDirectRecordingSession, cancel: cancelDirectRecordingSession, getVideoStream: video => getVideoStream(video, handleDetachedPlayer), startDirectPart, messages, observers, detachTimers, layoutWatch };
`)(recordingTime, Stream);
function track(kind = "video") { return { kind, enabled: true, readyState: "live", clone() { return track(this.kind); }, stop() { this.readyState = "ended"; } }; }
function Stream(tracks) { return new FakeStream(tracks); }
class FakeStream extends EventTarget {
  constructor(tracks) { super(); this.tracks = tracks; }
  getTracks() { return [...this.tracks]; }
  getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
  getAudioTracks() { return this.tracks.filter(track => track.kind === "audio"); }
  removeTrack(track) { this.tracks = this.tracks.filter(item => item !== track); }
  addTrack(track) {
    this.tracks.push(track);
    this.dispatchEvent(Object.assign(new Event("addtrack"), { track }));
  }
}

const unusedVideo = track(), requiredAudio = track("audio");
const captured = new Stream([unusedVideo, requiredAudio]);
let captureCalls = 0;
const player = { isConnected: true, parentNode: { parentNode: null }, captureStream: () => { captureCalls++; return captured; } };
for (let recording = 0; recording < 20; recording++) {
  const recordingStream = getVideoStream(player);
  assert.equal(recordingStream.getAudioTracks().length, 1);
  assert.equal(recordingStream.getAudioTracks()[0].enabled, true);
  recordingStream.getTracks().forEach(track => track.stop());
}
assert.equal(captureCalls, 1, "repeated recordings must not allocate native captures for the same player");
assert.equal(unusedVideo.readyState, "ended", "canvas output must not keep a duplicate source video capture running");
assert.equal(requiredAudio.readyState, "live", "recording audio must remain active");
assert.equal(requiredAudio.enabled, false, "the reusable source must stay disabled; only recording clones output audio");
assert.deepEqual(captured.getTracks(), [requiredAudio]);
assert.equal(getVideoStream({}), null);

// Reloads update the cached source, but cannot restart a completed recording.
for (let recording = 0; recording < 3; recording++) {
  const sourceStream = getVideoStream(player);
  const [audio] = sourceStream.getAudioTracks(), canvasVideo = track();
  let watcherRemoved = false;
  const session = {
    sourceStream, outputStream: new Stream([canvasVideo, audio]),
    canvas: { remove() {} }, drawTimerId: 1, cleanedUp: false,
    sourceChangeCleanup() { watcherRemoved = true; },
  };
  cleanup(session);
  cleanup(session);
  assert.ok(watcherRemoved);
  assert.ok([audio, canvasVideo].every(track => track.readyState === "ended"));
  assert.equal(session.outputStream.getTracks().length, 0, "release ended output tracks as well as source tracks");
  assert.equal(session.canvas, null);
  assert.equal(session.video, null);
  for (let reload = 0; reload < 3; reload++) {
    const lateVideo = track(), lateAudio = track("audio");
    captured.addTrack(lateVideo);
    captured.addTrack(lateAudio);
    assert.equal(lateVideo.readyState, "ended", "completed recording must not restart video capture");
    assert.equal(lateAudio.enabled, false, "the cached audio source stays disabled after reload");
    assert.equal(sourceStream.getTracks().length, 0, "finished recording clones cannot receive reloaded source tracks");
    assert.deepEqual(captured.getTracks(), [lateAudio], "reloads cannot accumulate old source tracks");
    captured.dispatchEvent(Object.assign(new Event("addtrack"), { track: requiredAudio }));
    assert.deepEqual(captured.getTracks(), [lateAudio], "a late event for a removed track must not stop the current audio");
  }
}

const detachWatcher = observers[0];
layoutWatch.watch(player);
assert.equal(observers.length, 1, "reuse the player removal watcher across recordings");
player.parentNode = { parentNode: { parentNode: null } };
detachWatcher.callback();
assert.equal(detachWatcher.connected, true, "moving a connected player must keep its capture and watch the new parents");
assert.equal(captured.getAudioTracks().length, 1);
player.isConnected = false;
detachWatcher.callback();
assert.equal(captured.getAudioTracks().length, 1, "a temporary detach during search must not release recording audio");
assert.equal(detachTimers.size, 1);
player.isConnected = true;
player.parentNode = { parentNode: null };
detachWatcher.callback();
assert.equal(detachTimers.size, 0, "reattaching the mini player cancels disposal");
assert.equal(layoutWatch.video, player, "temporary detachment must preserve the layout watcher");
assert.equal(getVideoStream(player).getAudioTracks()[0].readyState, "live");
player.isConnected = false;
detachWatcher.callback();
const recheck = detachTimers.get(1);
detachWatcher.callback();
assert.equal(detachTimers.get(1), recheck, "other DOM mutations must not postpone disposal indefinitely");
player.isConnected = true;
recheck();
assert.equal(detachTimers.size, 0, "the deadline also detects reattachment outside watched parents");
assert.equal(captured.getAudioTracks().length, 1);
player.isConnected = false;
detachWatcher.callback();
const dispose = detachTimers.get(1);
detachTimers.clear();
dispose();
assert.equal(detachWatcher.connected, false, "stop watching after the player is detached");
assert.equal(captured.getTracks().length, 0, "detach releases the reusable audio connection");
assert.equal(layoutWatch.video, null, "a removed player must not stay alive through the region layout watcher");
assert.equal(layoutWatch.disconnected, true);
const detachedAudio = track("audio");
captured.addTrack(detachedAudio);
assert.equal(detachedAudio.readyState, "ended", "late source events cannot restart a detached player capture");

// Stopping the encoder must release capture even while a disk write is pending.
for (const cancelWhileSaving of [false, true]) {
  let completeWrite, finish;
  const sourceAudio = track("audio"), canvasVideo = track();
  const session = {
    recordingId: "delayed-save", settings: {},
    sourceStream: new Stream([sourceAudio]), outputStream: new Stream([canvasVideo, sourceAudio]),
    canvas: { width: 3840, height: 2160, remove() {} }, drawTimerId: 1, cleanedUp: false,
    checkpointSaveChain: new Promise(resolve => { completeWrite = resolve; }),
    pendingChunks: [], pendingBytes: 0, checkpointAbort: new AbortController(),
    resolveFinish() { finish = "completed"; }, rejectFinish(error) { throw error; },
  };
  const canvas = session.canvas;
  await startDirectPart(session);
  session.recorder.state = "inactive";
  session.recorder.onstop();
  assert.equal(sourceAudio.readyState, "ended", "stopped recording must not capture audio while waiting for storage");
  assert.equal(canvasVideo.readyState, "ended", "stopped recording must not capture frames while waiting for storage");
  assert.equal(canvas.width * canvas.height, 0, "release the full-resolution canvas backing buffer");
  assert.equal(session.canvas, null, "saving must not retain a canvas object");
  assert.equal(session.video, null, "saving must not retain the source player");
  assert.equal(session.recorder, undefined, "saving must not retain the stopped encoder or its handlers");
  assert.equal(finish, undefined, "wait for all recorded data before reporting completion");
  session.cancelRequested = cancelWhileSaving;
  const before = messages.length;
  completeWrite();
  for (let tick = 0; tick < 5; tick++) await Promise.resolve();
  assert.equal(finish, "completed");
  assert.equal(messages.length - before, cancelWhileSaving ? 0 : 1, "cancellation during saving must not finalize the recording");
}
console.log("recording cleanup checks passed");

for (const state of ["recording", "inactive", "closing", "stop-error", "software"]) {
  let finished = false;
  const session = {
    recordingId: 'cancel-without-stop-event', settings: {},
    sourceStream: new Stream([track('audio')]), outputStream: new Stream([track()]),
    canvas: { width: 1920, height: 1080, remove() {} },
    pendingChunks: [new Blob(['queued'])], pendingBytes: 6, checkpointAbort: new AbortController(),
    resolveFinish() { finished = true; },
  };
  await startDirectPart(session);
  const recorder = session.recorder;
  if (state === 'inactive') recorder.state = 'inactive';
  if (state === 'closing') session.closingPart = true;
  if (state === 'stop-error') recorder.stop = () => { throw new Error('encoder stop failed'); };
  const calls = [];
  if (state === "software") {
    recorder.stop = () => calls.push("stop");
    recorder.dispose = () => calls.push("dispose");
  }
  cancel(session); // Deliberately never deliver the native stop event.
  if (state === "software") assert.deepEqual(calls, ["dispose"], "cancellation must skip the normal encoder drain");
  assert.equal(recorder.ondataavailable, null, 'cancel must detach data callbacks without waiting for stop');
  assert.equal(recorder.onerror, null);
  assert.equal(recorder.onstop, null);
  assert.equal(session.recorder, undefined, 'cancel must drop the encoder reference immediately');
  assert.equal(session.canvas, null);
  assert.equal(session.outputStream.getTracks().length, 0);
  assert.equal(session.sourceStream.getTracks().length, 0);
  assert.equal(session.pendingBytes, 0);
  assert.equal(session.pendingChunks.length, 0);
  assert.equal(session.checkpointAbort.signal.aborted, true);
  assert.equal(finished, true);
}
console.log('cancel without stop event cleanup checks passed');

for (const failure of ["encoder", "storage", "finalize-response", "finalize-rejection"]) {
  let resolveFinish, rejectFinish;
  const finished = new Promise((resolve, reject) => { resolveFinish = resolve; rejectFinish = reject; });
  const session = {
    recordingId: failure, settings: {}, sourceStream: new Stream([track("audio")]),
    outputStream: new Stream([track()]), canvas: { width: 1920, height: 1080, remove() {} },
    checkpointSaveChain: Promise.resolve(), pendingChunks: [new Blob(["queued"])], pendingBytes: 6,
    checkpointAbort: new AbortController(), resolveFinish, rejectFinish,
  };
  const rejected = assert.rejects(finished, failure === "encoder" ? /녹화 중 오류/ : /disk failed/);
  const before = messages.length;
  await startDirectPart(session);
  const recorder = session.recorder;
  const onstop = recorder.onstop;
  if (failure === "encoder") recorder.onerror();
  else if (failure === "storage") session.checkpointError = new Error("disk failed");
  recorder.state = "inactive";
  onstop();
  await rejected;
  assert.equal(session.pendingBytes, 0);
  assert.equal(session.pendingChunks.length, 0);
  assert.equal(session.recorder, undefined);
  assert.equal(session.canvas, null);
  assert.equal(session.checkpointAbort.signal.aborted, true);
  assert.equal(messages.slice(before).filter(message => message.type === "RECORDING_ERROR").length, 1);
}
console.log("recording error cleanup checks passed");

// Use the real session, stop, detach and finish handlers with a controlled clock.
const createLifecycle = new Function("recordingTime", "sendRuntimeMessage", `
  let directSession = null, now = 1000, canDraw;
  const HTMLMediaElement = { HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3 };
  const Date = { now: () => now };
  const MILLISECONDS_PER_SECOND = 1000, MAX_ORIGINAL_STREAM_SECONDS = 600, FINALIZE_REPLY_TIMEOUT_MS = 30000;
  const window = { clearInterval() {}, clearTimeout() {} };
  const saving = new Map(), syncRecordingCommandButtons = () => {}, showPlayerFeedback = () => {};
  const flushDirectCheckpoints = () => {}, sendCheckpointMessage = sendRuntimeMessage;
  ${ts.transpile(lifecycleFunctions.join("\n"), { target: ts.ScriptTarget.ES2022 })}
  return {
    start(id, video) {
      directSession = createRecordingSession({ recordingId: id, settings: {} }, video, "video/webm", "webm");
      canDraw = watchDirectRecordingSource(directSession);
      return directSession;
    },
    active: () => directSession, saving, setTime(t) { now = t; },
    sample(t, presented = false, frame) { now = t; return canDraw(presented, frame); },
    elapsed: getRecordingElapsedMs, stop: stopDirectRecording,
    fail: failDirectRecordingSession, finish: finishDirectRecording,
  };
`).bind(null, recordingTime);
for (const reason of ["ended", "encoder error", "original limit", "unstarted"]) {
  const sent = [], video = new EventTarget();
  const life = createLifecycle(async message => {
    sent.push(message);
    return { ok: true };
  });
  const session = life.start("first", video);
  assert.equal(life.elapsed(), undefined);
  if (reason === "unstarted") {
    await life.stop("first");
    assert.equal(life.active(), null);
    assert.deepEqual(sent, [{ type: "CANCEL_RECORDING", recordingId: "first" }]);
    continue;
  }
  session.startedAt = session.firstFrameAt = 1000;
  session.checkpointIndex = 1;
  let release;
  session.checkpointSaveChain = new Promise(resolve => { release = resolve; });
  if (reason === "original limit") {
    let playback = 25;
    session.originalStreamStart = 20;
    session.originalPosition = () => playback;
    life.setTime(60000);
    assert.equal(life.elapsed(), 5000, "paused original follows playback, irrespective of wall time");
    playback += 2;
    assert.equal(life.elapsed(), 7000);
    playback = session.originalStreamEnd = 620;
    void life.finish(session);
    assert.equal(sent[0].metadata.originalStreamEnd, 620);
  } else {
    const events = [], resumes = [];
    session.recorder = {
      state: "recording",
      ...(reason === "ended" ? { dispose() {} } : {}),
      pause() { this.state = "paused"; events.push("pause"); },
      resume(...args) { this.state = "recording"; events.push("resume"); resumes.push(args); },
      stop() { this.state = "inactive"; events.push("stop"); },
    };
    life.setTime(1500);
    video.dispatchEvent(new Event("pause"));
    life.setTime(2500);
    video.dispatchEvent(new Event("waiting"));
    life.setTime(4500);
    assert.equal(life.elapsed(), 500, "overlapping pause and waiting events freeze both tracks once");
    video.dispatchEvent(new Event("playing"));
    life.setTime(4700);
    video.dispatchEvent(new Event("waiting"));
    life.setTime(5700);
    session.resumeOnFrame();
    life.setTime(6000);
    assert.equal(life.elapsed(), 1000, "resume excludes the full paused and buffering intervals");
    if (reason === "ended") video.dispatchEvent(new Event("ended"));
    else life.fail(session, new Error("encoder stopped"));
    assert.deepEqual(events, ["pause", "resume", "pause", "resume", "stop"]);
    assert.deepEqual(resumes, reason === "ended" ? [[4500, 500], [5700, 700]] : [[], []],
      "the worker receives the same elapsed time as the display, native resume has no arguments");
    void life.finish(session);
  }
  await session.handoff;
  assert.equal(life.active(), null);
  assert.equal(life.saving.has("first"), true);
  assert.deepEqual(sent.map(message => message.type), ["RECORDING_STOPPING"]);
  const next = life.start("next", new EventTarget());
  void life.finish(session);
  release();
  await session.finishPromise;
  assert.equal(life.active(), next, "the previous save must leave the replacement session alone");
  assert.equal(life.saving.has("first"), false);
  assert.deepEqual(sent.map(message => message.type), ["RECORDING_STOPPING", "FINALIZE_RECORDING"]);
}
{
  const sent = [], video = new EventTarget();
  const life = createLifecycle(async message => { sent.push(message); return { ok: true }; });
  const session = life.start("stop-paused", video);
  session.startedAt = session.firstFrameAt = 1000;
  session.checkpointIndex = 1;
  session.recorder = { state: "recording", pause() { this.state = "paused"; }, stop() { this.state = "inactive"; } };
  life.setTime(1500);
  video.dispatchEvent(new Event("waiting"));
  life.setTime(4500);
  assert.equal(life.elapsed(), 500);
  video.dispatchEvent(new Event("ended"));
  life.setTime(9500);
  await life.finish(session);
  assert.equal(sent[0].metadata.pausedMs, 3000);
  assert.equal(sent[1].pausedMs, 3000, "time waiting to flush the last chunk must not extend a pause");
}
{
  const video = Object.assign(new EventTarget(), { readyState: 4, currentTime: 40, paused: false });
  const life = createLifecycle(async () => ({ ok: true }));
  const session = life.start("silent-loop", video);
  const probe = session.originalProbe = new AbortController();
  video.dispatchEvent(new Event("waiting"));
  video.dispatchEvent(new Event("playing"));
  assert.equal(probe.signal.aborted, false, "buffering before the first accepted frame must allow the original lookup");
  session.firstFrameAt = 1000;
  video.dispatchEvent(new Event("waiting"));
  video.dispatchEvent(new Event("playing"));
  assert.equal(probe.signal.aborted, false, "a brief wait before encoder confirmation must not cancel an unstarted lookup");
  session.startedAt = 1000;
  const events = [];
  session.recorder = {
    state: "recording", dispose() {},
    pause() { this.state = "paused"; events.push("pause"); },
    resume(at, elapsed) { this.state = "recording"; events.push([at, elapsed]); },
  };
  video.currentTime = 41;
  assert.equal(life.sample(2000), true, "slow encoding with moving playback is not a pause");
  assert.equal(life.sample(2300), false, "a frozen clock with no waiting event must pause");
  assert.equal(probe.signal.aborted, true, "a pause after capture begins invalidates the original lookup");
  assert.equal(life.sample(6500), false);
  assert.equal(life.elapsed(), 1000, "exclude a silent stall from the last known progress");
  video.seeking = true;
  video.currentTime = 0;
  assert.equal(life.sample(6600), false, "seeking alone is not a new frame");
  video.seeking = false;
  video.readyState = 2;
  assert.equal(life.sample(6700), false);
  video.currentTime = 0.033;
  assert.equal(life.sample(6800), true, "resume from real playback even without a presentation callback");
  session.resumeOnFrame();
  assert.deepEqual(events, ["pause", [6800, 1000]]);
  life.setTime(7000);
  assert.equal(life.elapsed(), 1200);
}
{
  const sent = [];
  const video = Object.assign(new EventTarget(), { readyState: 2, currentTime: 4, paused: true });
  const life = createLifecycle(async message => { sent.push(message); return { ok: true }; });
  const session = life.start("waiting", video);
  session.startOnFrame = () => {};
  assert.equal(life.sample(12000), false);
  assert.equal(life.sample(24000), false);
  assert.equal(life.active(), session, "a deliberate pause is not a failed start");
  video.paused = false;
  assert.equal(life.sample(25000), false);
  assert.equal(life.sample(35100), false);
  assert.equal(life.active(), null);
  assert.equal(sent[0].type, "RECORDING_ERROR");
  assert.equal(sent[0].recordingId, "waiting");
  assert.equal(session.video, null);
  assert.equal(life.start("next", video).recordingId, "next");
  video.currentTime += 0.03;
  assert.equal(life.sample(35200), true, "allow starting from an advancing player with only current data");
}
console.log("recording pause, automatic stop and concurrent save checks passed");

const video = { paused: false, readyState: 4, videoWidth: 1920, videoHeight: 1080, frame: 1, getVideoPlaybackQuality() { return { totalVideoFrames: this.frame }; } };
let paints = 0;
let cropChecks = 0;
const draw = new Function("video", "paintPlacements", "computeDirectCropFromSelection", `
  let lastPaintedFrame = -1, cropLayoutKey = 'fixed';
  const frameCapture = null;
  let layoutVideoWidth = video.videoWidth, layoutVideoHeight = video.videoHeight;
  const layoutDependsOnlyOnVideoSize = true;
  let startupStartedAt;
  const canDrawFrame = () => !video.paused && video.readyState >= 2;
  const sourceRegions = [{}], session = { placements: [] };
  const getCropLayoutKey = () => 'fixed';
  return ${ts.transpile(drawFrameSource, { target: ts.ScriptTarget.ES2022 })};
`)(video, () => { paints++; return true; }, () => { cropChecks++; return {}; });
for (let tick = 0; tick < 60; tick++) draw();
assert.equal(paints, 1, "paint each decoded frame only once, even when the recording timer runs faster");
video.paused = true;
video.frame++;
draw();
assert.equal(paints, 1, "paused playback must not cause redundant full-frame copies");
video.paused = false;
draw();
assert.equal(paints, 2, "resume drawing as soon as playback resumes");
assert.equal(cropChecks, 0, "full recording reuses its layout while resolution is unchanged");
video.videoWidth = 1280;
video.videoHeight = 720;
video.frame++;
draw();
assert.equal(cropChecks, 1, "full recording recalculates its layout after a resolution change");
video.readyState = 0;
video.frame++;
draw();
assert.equal(paints, 3, "do not draw a frame while the player is loading");
console.log("recording frame checks passed");

const checkStartupGap = new Function("video", "clock", "STARTUP_SHORT_STALL_WINDOW_SECONDS", `
  let lastPaintedFrame = -1, cropLayoutKey = 'fixed';
  const layoutDependsOnlyOnVideoSize = true;
  let layoutVideoWidth = video.videoWidth, layoutVideoHeight = video.videoHeight;
  let startupStartedAt = 0, lastStartupFrameAt = 0, lastStartupMediaTime = 0;
  const frameCapture = null;
  const STARTUP_FRAME_GAP_MS = 150, STARTUP_TRIM_MIN_SECONDS = 0.15, STARTUP_STALL_WINDOW_SECONDS = 2.5, STARTUP_TRIM_MAX_SECONDS = 5;
  const STARTUP_SHORT_STALL_SECONDS = 0.09;
  const MILLISECONDS_PER_SECOND = 1000, performance = { now: () => clock.now };
  const canDrawFrame = () => true, session = { placements: [] };
  const paintPlacements = () => !clock.blocked;
  return { session, draw: ${ts.transpile(drawFrameSource, { target: ts.ScriptTarget.ES2022 }).trim().replace(/;$/, "")} };
`);
for (const gap of [33, 350]) {
  const clock = { now: 0 };
  const source = { ...video, readyState: 4, currentTime: 0 };
  const { session, draw } = checkStartupGap(source, clock, STARTUP_SHORT_STALL_WINDOW_SECONDS);
  for (let now = 33; now <= 2475; now += 33) {
    clock.now = now;
    source.currentTime = now / 1000;
    source.frame++;
    draw();
  }
  const end = clock.now + gap;
  clock.now += 33;
  source.currentTime = clock.now / 1000;
  source.frame++;
  if (gap > 33) {
    clock.blocked = true;
    draw();
    clock.blocked = false;
  }
  clock.now = end;
  source.currentTime = end / 1000;
  draw();
  assert.equal(session.startupTrimSeconds, gap === 33 ? undefined : end / 1000, "a stall crossing the startup deadline should be trimmed through recovery");
  assert.equal(session.inspectStartup, gap === 33 ? undefined : true, "confirm a long startup gap against the saved frames");
}
for (const [beforeGap, expectedInspection] of [[33, true], [495, true], [957, undefined]]) {
  const clock = { now: 0 };
  const source = { ...video, readyState: 4, currentTime: 0 };
  const { session, draw } = checkStartupGap(source, clock, STARTUP_SHORT_STALL_WINDOW_SECONDS);
  while (clock.now < beforeGap) {
    clock.now += 33;
    source.currentTime = clock.now / 1000;
    source.frame++;
    draw();
  }
  clock.now += 100;
  source.currentTime += 0.033;
  source.frame++;
  draw();
  assert.equal(session.inspectStartup, expectedInspection, 'verify a short opening gap against saved timestamps');
  assert.equal(session.startupTrimSeconds, undefined, 'a short opening gap must not force a cut from callback timing alone');
}

// Starting a recording rebuilds the border before its message response arrives.
// A late response must not restart the disposed border's display timer.
for (const outcome of ["success", "failure", "rejection"]) {
  const timers = new Map();
  let nextTimer = 0, respond, reject;
  const makeBorder = () => {
    const button = Object.assign(new EventTarget(), { dataset: {}, setAttribute() {}, getAttribute() { return null; } });
    return { button, border: Object.assign(new EventTarget(), {
      dataset: {}, querySelector: selector => selector === ".record-region" ? button : null, querySelectorAll: () => [],
    }) };
  };
  const { attach, setState } = new Function("window", "sendRuntimeMessage", `
    const RECORDING_STATUS = { idle: 'idle', recording: 'recording' }, RECORDING_MODE = { full: 'full', region: 'region' };
    const MILLISECONDS_PER_SECOND = 1000, activeRegionIndex = 0;
    const beginRecordingInput = () => undefined;
    let restartAfterStop;
    const isSaving = () => false;
    let currentRecordingState = { status: 'idle' }, recordingCommandInFlight = null, pendingRecordingTerminalCommand = null;
    const getDirectRecording = () => null;
    const showPlayerFeedback = () => {}, syncRecordingCommandButtons = () => {}, setRecordButtonContent = () => {}, getRecordingTimeText = () => '00:00';
    const isRegionEditingLocked = () => currentRecordingState.status === 'recording';
    const withShortcut = label => label, getRecordIconSvg = () => '';
    ${ts.transpile(runRecordingCommandSource, { target: ts.ScriptTarget.ES2022 })}
    ${ts.transpile(toggleRecordingSource, { target: ts.ScriptTarget.ES2022 })}
    ${ts.transpile(borderControlsSource, { target: ts.ScriptTarget.ES2022 })}
    return { attach: attachBorderControls, setState(state) { currentRecordingState = state; } };
  `)({ setInterval(fn) { const id = ++nextTimer; timers.set(id, fn); return id; }, clearInterval(id) { timers.delete(id); }, alert() {} },
    () => new Promise((resolve, fail) => { respond = resolve; reject = fail; }));
  const { border, button } = makeBorder();
  const dispose = attach(border, 0);
  button.dispatchEvent(new Event("click"));
  dispose();
  setState({ status: "recording", mode: "region" });
  const disposeCurrent = attach(makeBorder().border, 0);
  assert.equal(timers.size, 1, "the current border still shows recording time");
  if (outcome === "rejection") reject(new Error("message failed"));
  else respond({ ok: outcome === "success", error: "recording failed" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.size, 1, "late recording responses must not revive a removed border timer");
  disposeCurrent();
  assert.equal(timers.size, 0);
}
console.log("recording border timer cleanup checks passed");

// Exercise the real startup scope: clearing session fields alone cannot detect
// a pending Promise handler that still retains the drawing closure.
const createStartup = new Function("recordingTime", "getRegionLimit", "getNextRecordingFrameDeadline", "layoutForCapture", "drawRecordingLayout", "playerState", "mimeType", "nativeCapture", `
  let directSession = null, recordingEncoderCheck, savedFirstScreenRecording = false;
  let now = 0;
  const performance = { now: () => now };
  const timers = new Map(), refs = {};
  const window = { setInterval(fn) { timers.set(1, fn); return 1; }, clearInterval(id) { timers.delete(id); }, clearTimeout() {} };
  class MediaStream {
    getTracks() { return []; } getVideoTracks() { return []; } getAudioTracks() { return []; }
  }
  const document = { createElement() {
    const canvas = { remove() {}, captureStream: () => new MediaStream(),
      getContext() { refs.canvasContexts = (refs.canvasContexts ?? 0) + 1; return { canvas: this,
        fillRect() { refs.paints = (refs.paints ?? 0) + 1; }, drawImage() {} }; } };
    refs.canvas = new WeakRef(canvas); return canvas;
  } };
  const findPrimaryVideoElement = () => {
    const player = { ...playerState }; refs.video = new WeakRef(player); return player;
  };
  const waitForCurrentVideoFrame = async () => true;
  const canUseSoftwareRecording = () => playerState.software === true;
  const prepareRecordingEncoder = async () => { refs.encoderPreparations = (refs.encoderPreparations ?? 0) + 1; };
  const computeDirectCropFromSelection = () => {
    refs.cropReads = (refs.cropReads ?? 0) + 1;
    return {};
  };
  const computeDirectLayout = (_, evenOutput) => {
    const { videoWidth: width = 1920, videoHeight: height = 1080 } = playerState;
    return layoutForCapture([{ x: 0, y: 0, width, height }], evenOutput);
  };
  const selectDirectMimeType = () => ({ mimeType: mimeType ?? 'video/webm', extension: mimeType?.startsWith('video/mp4') ? 'mp4' : 'webm' });
  const getVideoStream = () => new MediaStream(), handleDetachedPlayer = () => {};
  const createVideoFrameCapture = () => nativeCapture ? {
    stream: new MediaStream(), close() {},
    paint(drawFrame, reported, mode) {
      if (typeof nativeCapture === 'function') return nativeCapture({ attached: refs.attached, mode });
      if (nativeCapture === 'fallback') drawFrame();
      return true;
    },
  } : null;
  const handleVideoFrameError = () => {};
  const getCropLayoutKey = () => '', buildBaseName = () => 'recording';
  const startDirectPart = async (session) => {
    refs.attached = true;
    refs.output = [session.canvas.width, session.canvas.height, session.placements[0].dw, session.placements[0].crop.width];
    if (playerState.software) {
      refs.ready = () => {
        session.startedAt = session.firstFrameAt;
        session.recorder = { state: 'recording', dispose() {} };
      };
    } else if (session.fullPlayer) session.recorder = { state: 'recording' };
  };
  const watchDirectRecordingSource = () => () => true, renderRecordingState = () => {};
  const loadState = async () => ({ recordingState: {} });
  const HIGH_RECORDING_FRAME_RATE = 60, STANDARD_RECORDING_FRAME_RATE = 30, MILLISECONDS_PER_SECOND = 1000;
  const RECORDING_FORMAT = { mp4: "mp4", webm: "webm" };
  const HTMLMediaElement = { HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3 };
  ${ts.transpile(startupFunctions.join("\n"), { target: ts.ScriptTarget.ES2022 })}
  return { start: startDirectRecording, refs, timers, firstFrameAt: () => directSession.firstFrameAt,
    firstFramePosition: () => directSession.firstFramePosition,
    tick(time) { now = time; timers.get(1)(); },
    stop() { releaseDirectRecordingCapture(directSession); },
    finish() { directSession.resolveFinish(); } };
`).bind(null, recordingTime, getRegionLimit, getNextRecordingFrameDeadline, layoutForCapture, drawRecordingLayout);
for (const allowMutedRecording of [undefined, false, true]) {
  for (const playerState of [{ muted: false, volume: 1 }, { muted: true, volume: 1 }, { muted: false, volume: 0 }]) {
    const recording = createStartup(playerState);
    const response = await recording.start({ recordingId: "mute-option", region: {}, settings: { allowMutedRecording } });
    const allowed = allowMutedRecording === true || (!playerState.muted && playerState.volume > 0);
    assert.equal(response.ok, allowed, "muted recording requires an explicit opt-in");
    assert.deepEqual(recording.refs.video.deref(), playerState, "recording must preserve player mute and volume");
    if (allowed) { recording.stop(); recording.finish(); }
    assert.equal(recording.timers.size, 0);
  }
}
for (const mime of ['video/webm;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus']) {
  const recording = createStartup({ muted: false, volume: 1 }, mime);
  await recording.start({ recordingId: 'codec-preparation', region: {}, settings: { outputFormat: mime.startsWith('video/mp4') ? 'mp4' : 'webm' } });
  assert.equal(recording.refs.encoderPreparations ?? 0, /vp[89]/.test(mime) ? 0 : 1, 'H.264 preparation must depend on the codec, including WebM');
  recording.stop(); recording.finish();
}
for (const nativeCapture of [true, 'fallback']) {
  const recording = createStartup({ muted: false, volume: 1 }, 'video/webm;codecs=avc1', nativeCapture);
  await recording.start({ recordingId: 'lazy-canvas', region: {}, settings: {} });
  assert.equal(recording.refs.canvasContexts ?? 0, nativeCapture === true ? 0 : 1,
    'native capture must allocate a canvas context only when fallback painting is needed');
  recording.tick(33);
  assert.equal(recording.refs.canvasContexts ?? 0, nativeCapture === true ? 0 : 1, 'fallback must reuse its prepared context');
  recording.stop(); recording.finish();
}
{
  const frames = [];
  const recording = createStartup({ muted: false, volume: 1, readyState: 4, software: true,
    videoWidth: 1920, videoHeight: 1080, playbackRate: 1, currentTime: 5 },
    "video/webm", frame => {
      frames.push(frame);
      recording.refs.video.deref().currentTime += 0.1;
      return true;
    });
  await recording.start({ recordingId: "opening", fullPlayer: true, region: {}, settings: {} });
  const opening = { attached: true, mode: "opening" };
  assert.deepEqual(frames, [opening], "send the current frame immediately after attaching audio");
  assert.equal(recording.firstFramePosition(), 5, "keep the position captured before the first canvas paint");
  const first = recording.firstFrameAt();
  assert.ok(first > 0, "the first picture must also set the recording clock");
  recording.tick(33);
  assert.deepEqual(frames[1], opening, "do not pin decoder surfaces while waiting for the worker");
  recording.refs.ready();
  recording.tick(66);
  assert.deepEqual(frames[2], { attached: true, mode: "direct" }, "resume direct delivery once the worker reads frames");
  assert.equal(recording.firstFrameAt(), first, "worker readiness must not restart the recording clock");
  recording.stop(); recording.finish();
}
{
  const frames = [];
  const recording = createStartup({ muted: false, volume: 1, readyState: 4, currentTime: 12 },
    "video/webm", frame => { frames.push(frame); return frames.length > 1; });
  await recording.start({ recordingId: "native-opening", fullPlayer: true, region: {}, settings: {} });
  assert.deepEqual(frames, [{ attached: true, mode: "opening" }], "attach MediaRecorder before submitting the first picture");
  assert.equal(recording.firstFrameAt(), undefined, "a refused snapshot cannot start the clock");
  recording.tick(33);
  assert.ok(recording.firstFrameAt() > 0, "timestamp the first accepted picture");
  recording.stop(); recording.finish();
}
{
  const recording = createStartup({ muted: false, volume: 1, readyState: 4, software: true,
    videoWidth: 853, videoHeight: 480, playbackRate: 1 }, "video/webm", "fallback");
  await recording.start({ recordingId: "standard-quality", fullPlayer: true, region: {}, settings: {} });
  assert.deepEqual(recording.refs.output, [852, 480, 852, 853], "fit all 853 input columns into the even encoder width");
  recording.stop(); recording.finish();
}
const stableRegions = createStartup({ muted: false, volume: 1, readyState: 4, videoWidth: 1920, videoHeight: 1080 });
const relativeRegion = { videoRelative: { x: 0.1, y: 0.1, width: 0.3, height: 0.4 } };
await stableRegions.start({ recordingId: 'stable-regions', fullPlayer: false, region: relativeRegion, regions: [relativeRegion, relativeRegion], settings: { enableMultiRegion: true } });
stableRegions.tick(33);
assert.equal(stableRegions.refs.cropReads, 2, 'unchanged video-relative regions must reuse their layout');
stableRegions.refs.video.deref().videoWidth = 1280;
stableRegions.tick(66);
assert.equal(stableRegions.refs.cropReads, 4, 'a resolution change must rebuild video-relative crops');
stableRegions.stop(); stableRegions.finish();
{
  let present;
  const recording = createStartup({ muted: false, volume: 1, readyState: 4, videoWidth: 1920, videoHeight: 1080,
    playbackRate: 1, totalVideoFrames: 0,
    getVideoPlaybackQuality() { return { totalVideoFrames: this.totalVideoFrames }; },
    requestVideoFrameCallback(callback) { present = callback; return 1; }, cancelVideoFrameCallback() {} });
  await recording.start({ recordingId: 'late-presentation', region: {}, settings: {} });
  present(30, { mediaTime: 1 });
  const player = recording.refs.video.deref();
  player.totalVideoFrames++;
  const afterPresentation = recording.refs.paints;
  recording.tick(33);
  assert.equal(recording.refs.paints, afterPresentation, 'keep using presentation callbacks while frames arrive on time');
  recording.tick(66);
  assert.equal(recording.refs.paints, afterPresentation + 1, 'pick up a newer frame at the first timer tick after a missed presentation interval');
  present(71, { mediaTime: 1 + 1 / 30 });
  assert.equal(recording.refs.paints, afterPresentation + 2, 'a new presented frame can arrive immediately after a timer frame');
  player.totalVideoFrames++;
  recording.tick(80);
  assert.equal(recording.refs.paints, afterPresentation + 2, 'the timer must not compete immediately after presentation resumes');
  present(103, { mediaTime: 1 + 2 / 30 });
  assert.equal(recording.refs.paints, afterPresentation + 3, 'resume the normal cadence on the next presentation');
  recording.stop(); recording.finish();
}
for (const playbackRate of [0.5, 1, 2]) {
  let onFrame;
  const recording = createStartup({ muted: false, volume: 1, readyState: 4, videoWidth: 1920, videoHeight: 1080,
    playbackRate, reportedFrames: 0,
    getVideoPlaybackQuality() { return { totalVideoFrames: this.reportedFrames }; },
    requestVideoFrameCallback(callback) { onFrame = callback; return 1; }, cancelVideoFrameCallback() {} });
  await recording.start({ recordingId: 'frame-clock', region: {}, settings: {} });
  const initialPaint = recording.refs.paints;
  const player = recording.refs.video.deref();
  for (let index = 0; index < 90; index++) {
    player.reportedFrames = Math.floor(index / 3) * 3;
    const expectedDisplayTime = 40 + Math.floor((index * 100 / 3) / 10) * 10;
    onFrame(expectedDisplayTime, { expectedDisplayTime, mediaTime: 12 + index * playbackRate / 30 });
  }
  assert.equal(recording.refs.paints - initialPaint, 90,
    `a 30fps picture must survive rounded display times and stale quality counters at ${playbackRate}x playback`);
  player.playbackRate = playbackRate * 2;
  onFrame(3040, { expectedDisplayTime: 3040, mediaTime: 12 + 90 * playbackRate / 30 });
  assert.equal(recording.refs.paints - initialPaint, 91, 'a playback-rate change restarts the frame schedule');
  onFrame(3080, { expectedDisplayTime: 3080, mediaTime: 1 });
  assert.equal(recording.refs.paints - initialPaint, 92, 'a rewind restarts the frame schedule');
  recording.stop(); recording.finish();
}
{
  let onFrame;
  let frameIndex;
  const captured = [];
  const recording = createStartup({
    muted: false, volume: 1, readyState: 4, videoWidth: 1920, videoHeight: 1080, playbackRate: 1,
    requestVideoFrameCallback(callback) { onFrame = callback; return 1; },
    cancelVideoFrameCallback() {},
  }, undefined, () => {
    if (frameIndex === 2) return false;
    if (frameIndex !== undefined) captured.push(frameIndex);
    return true;
  });
  await recording.start({ recordingId: 'frame-backpressure', region: {}, settings: {} });
  for (frameIndex = 0; frameIndex < 5; frameIndex++) {
    onFrame(frameIndex * 1000 / 60, { mediaTime: frameIndex / 60 });
  }
  assert.deepEqual(captured, [0, 3, 4], 'resume on the next decoded frame when the capture writer becomes available');
  recording.stop(); recording.finish();
}
const croppedMp4 = createStartup({ muted: false, volume: 1 }, 'video/mp4', true);
await croppedMp4.start({ recordingId: 'cropped-mp4', fullPlayer: false, region: {}, settings: {} });
assert.equal(croppedMp4.refs.canvasContexts, 1, 'cropped MP4 must use the native canvas track');
croppedMp4.stop(); croppedMp4.finish();
const startup = createStartup({ muted: false, volume: 1 });
assert.deepEqual(await startup.start({ recordingId: "pending-save", region: {}, settings: {} }), { ok: true });
startup.stop();
assert.equal(startup.timers.size, 0);
// Keep the completion Promise pending, as when a storage acknowledgement stalls.
for (let round = 0; round < 3; round++) {
  await new Promise(resolve => setImmediate(resolve));
  global.gc();
}
assert.equal(startup.refs.canvas.deref(), undefined, "pending completion must not retain the canvas through a closure");
assert.equal(startup.refs.video.deref(), undefined, "pending completion must not retain the source player through a closure");
startup.finish();
console.log("recording pending-save collection checks passed");

const encoderSource = fs.readFileSync(new URL("../src/shared/recording_encoder.ts", import.meta.url), "utf8");
for (const scenario of ["ready", "unavailable", "error", "timeout"]) {
  const timers = new Map();
  let finishDiscovery, settled = false;
  const encoder = scenario === "unavailable" ? undefined : {
    isConfigSupported(config) {
      assert.equal(config.hardwareAcceleration, "prefer-hardware");
      return new Promise((resolve, reject) => { finishDiscovery = () => scenario === "error" ? reject(new Error("discovery failed")) : resolve({ supported: false }); });
    },
  };
  const prepare = new Function("VideoEncoder", "window", `${ts.transpile(encoderSource)}; return prepareRecordingEncoder;`)(encoder, {
    setTimeout(fn) { timers.set(1, fn); return 1; }, clearTimeout(id) { timers.delete(id); },
  });
  const pending = prepare().finally(() => { settled = true; });
  if (scenario !== "unavailable") {
    await Promise.resolve();
    assert.equal(settled, false, "recording must wait for encoder discovery");
    if (scenario === "timeout") timers.get(1)();
    else finishDiscovery();
  }
  if (["error", "timeout"].includes(scenario)) await assert.rejects(pending);
  else await pending;
  assert.equal(timers.size, 0, "encoder preparation must release its deadline on every exit");
}
console.log("recording encoder preparation checks passed");
