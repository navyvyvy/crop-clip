import * as recordingTime from "../dist/shared/recording_time.js";
import { loadAppState } from "../dist/shared/storage.js";
import { getPlayerRecordingState } from "../dist/content/player_state.js";
import { getShortcutKey } from "../dist/shared/shortcuts.js";
import { formatRecordingTimer } from "../dist/shared/time_range.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

const source = ts.createSourceFile("recording.ts", ["region_selector.ts", "recording_controller.ts", "recording_session.ts"].map(name => fs.readFileSync(new URL(`../src/content/${name}`, import.meta.url), "utf8")).join("\n").replace(/^export /gm, ""), ts.ScriptTarget.Latest, true);
const functions = new Map();
function visit(node) {
  if (ts.isFunctionDeclaration(node)) functions.set(node.name?.text, node.getText(source));
  ts.forEachChild(node, visit);
}
visit(source);
const compile = (...names) => ts.transpile(names.map(name => functions.get(name)).join("\n"), { target: ts.ScriptTarget.ES2022 });
const timeText = new Function('recordingCommandInFlight', 'directSession', 'showRecordingSize', 'formatRecordingTimer', 'startedAt', `
  const currentRecordingState = { startedAt };
  const getDirectRecording = () => directSession;
  const getRecordingElapsedMs = () => directSession?.elapsedMs;
  ${compile('getRecordingTimeText')}
  return getRecordingTimeText();
`);
assert.equal(timeText(null, null), '시작 중');
assert.equal(timeText(null, { startedAt: 1 }, false, formatRecordingTimer), '시작 중', 'a timestamp alone must not advance the timer');
assert.equal(timeText(null, { startedAt: 1, elapsedMs: 2500 }, false, formatRecordingTimer), '00:02', 'display the capture clock during a pause');
assert.equal(timeText('STOP_RECORDING', null), '저장 중');
assert.equal(timeText(null, { stopRequested: true }), '저장 중');
assert.equal(timeText('CANCEL_RECORDING', null), '취소 중');
assert.equal(timeText(null, { startedAt: 1, elapsedMs: 42000, recordedBytes: 35_400_000 }, true, formatRecordingTimer), '약 35 MB · 00:42');
assert.equal(timeText(null, { startedAt: 1, elapsedMs: 42000, recordedBytes: 35_400_000 }, false, formatRecordingTimer), '00:42');
assert.equal(timeText(null, {}, true, formatRecordingTimer, 1), '시작 중', 'ignore stale global recording state');
let finalizeReply;
const finalizing = new Function('recordingTime', 'sendRuntimeMessage', `
  const session = { recordingId: 'saving', endedAt: 1, checkpointAbort: new AbortController(), resolveFinish() {} };
  const FINALIZE_REPLY_TIMEOUT_MS = 30_000;
  let directSession = session;
  const cleanupDirectRecordingSession = () => { directSession = null; };
  ${compile('sendCheckpointMessage', 'recordingMetadata', 'finalizeDirectRecording')}
  return { finish: () => finalizeDirectRecording(session), ownsRecording: () => directSession === session };
`)(recordingTime, () => new Promise(resolve => { finalizeReply = resolve; }));
const finalization = finalizing.finish();
assert.equal(finalizing.ownsRecording(), true, 'keep the saving owner until final persistence acknowledges completion');
finalizeReply({ ok: true });
await finalization;
assert.equal(finalizing.ownsRecording(), false);
const popup = ts.createSourceFile('popup.ts', fs.readFileSync(new URL('../src/popup/popup.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const sendCommandSource = popup.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'sendCommand').getText(popup);
for (const outcome of ['success', 'closed-tab', 'failed-stop', 'no-owner']) {
  const sent = [];
  const send = new Function('chrome', 'appState', `${ts.transpile(sendCommandSource)}; return sendCommand;`)({
    tabs: { sendMessage: async (tabId, message) => {
      sent.push({ tabId, ...message });
      if (outcome === 'closed-tab') throw Error('tab closed');
      return { ok: outcome !== 'failed-stop' };
    } },
    runtime: { sendMessage: async message => { sent.push(message); return { ok: true }; } },
  }, { recordingState: outcome === 'no-owner' ? {} : { tabId: 7, recordingId: 'current' } });
  assert.deepEqual(await send({ type: 'STOP_RECORDING' }), { ok: true });
  assert.deepEqual(sent, [
    ...(outcome === 'no-owner' ? [] : [{ tabId: 7, type: 'STOP_DIRECT_RECORDING', recordingId: 'current' }]),
    ...(outcome === 'success' ? [] : [{ type: 'STOP_RECORDING', ...(outcome === 'no-owner' ? {} : { recordingId: 'current' }) }]),
  ], 'popup stop reaches its recording tab directly and retains recovery on failure');
}
// Hold extension messaging and final storage separately from the input event.
for (const mode of ['region', 'full']) for (const restart of [false, true]) {
  let finish, handoff, settled = false;
  const messages = [];
  const session = {
    recordingId: 'previous',
    recorder: { state: 'recording', requestData() {}, stop() { this.state = 'inactive'; } },
    finishPromise: new Promise(resolve => { finish = resolve; }),
    sourceStream: { getTracks: () => [] }, outputStream: { getTracks: () => [] },
  };
  const video = { currentSrc: 'blob:channel', currentTime: 24.25 };
  let requested;
  const toggle = new Function('recordingTime', 'directSession', 'video', 'sendRuntimeMessage', `
    const RECORDING_STATUS = { recording: 'recording' }, RECORDING_MODE = { full: 'full' };
    const currentRecordingState = { status: 'recording', mode: '${mode}' };
    const getDirectRecording = () => directSession;
    const findPrimaryVideoElement = () => video;
    let recordingCommandInFlight = null, pendingRecordingTerminalCommand = null, restartAfterStop;
    const saving = new Map(), isSaving = () => false, ignoreRecordingRejection = () => {};
    const openingCapture = { begin(source, playback) { (source.armed ??= []).push(playback); }, cancel() {} }, playerSettings = {};
    const window = { clearInterval() {} };
    const syncRecordingCommandButtons = () => {}, showPlayerFeedback = () => {};
    ${compile('beginFullRecordingInput', 'toggleRecording', 'runRecordingCommand', 'stopDirectRecording', 'stopAndSaveRecording', 'beginRecordingHandoff', 'recordingMetadata', 'requestDirectPartStop', 'releaseDirectRecordingCapture', 'stopRecordingStream')}
    return () => toggleRecording(${mode === 'full'});
  `)(recordingTime, session, video, message => {
    messages.push(message.type);
    if (message.type === "START_FULL_RECORDING") requested = message.playback;
    if (message.type === 'RECORDING_STOPPING') return new Promise(resolve => { handoff = resolve; });
    return Promise.resolve({ ok: true, data: { recordingId: 'next' } });
  });
  const stopping = toggle().then(() => { settled = true; });
  assert.equal(session.recorder.state, 'inactive', 'stop input must stop the local encoder without waiting for extension messaging');
  assert.equal(session.cleanedUp, true, 'capture must be released before a delayed encoder stop event or storage acknowledgement');
  assert.equal(settled, false, 'wait for the handoff or final persistence');
  assert.deepEqual(messages, ['RECORDING_STOPPING']);
  if (restart) {
    await toggle();
    if (mode === 'full') assert.equal(video.armed[0].position, 24.25, 'open the next capture before the previous handoff completes');
    assert.equal(messages.length, 1, 'wait for recording state to be released');
    video.currentTime += 2.2;
    handoff({ ok: true });
    await stopping;
    if (mode === 'full') assert.deepEqual(video.armed, [requested], 'reuse the input opened by the first click');
    if (mode === 'full') assert.equal(requested.position, 24.25, 'restart must retain the click position across slow handoff');
    assert.deepEqual(messages, ['RECORDING_STOPPING', mode === 'full' ? 'START_FULL_RECORDING' : 'START_RECORDING'],
      'pressing again during handoff must start the next capture before final persistence');
  }
  finish();
  await stopping;
}
const staleStop = new Function(`
  const directSession = { recordingId: 'newer' };
  const requestDirectPartStop = () => { throw Error('stopped the wrong recording'); };
  ${compile('stopDirectRecording')}
  return stopDirectRecording;
`)();
assert.deepEqual(await staleStop('older'), { ok: true }, 'a delayed popup must not stop a replacement recording');
const reads = [];
globalThis.chrome = { storage: { local: { get: () => new Promise(resolve => reads.push(resolve)) } } };
// A queued stop belongs to the recording whose start reply just arrived.
{
  const current = { recordingId: 'new', startedAt: 1 };
  const sent = [];
  const run = new Function('directSession', 'sent', `
    const currentRecordingState = { status: 'recording', recordingId: 'new' };
    let restartAfterStop;
    let recordingCommandInFlight = null, pendingRecordingTerminalCommand = null;
    const getDirectRecording = () => directSession;
    const syncRecordingCommandButtons = () => {}, showPlayerFeedback = () => {};
    const requestDirectPartStop = () => { throw Error('new recording stopped'); };
    const sendRuntimeMessage = message => { sent.push(message); return { ok: true }; };
    ${compile('runRecordingCommand', 'stopDirectRecording')}
    return async () => {
      await runRecordingCommand('STOP_RECORDING', 'old');
      directSession = null;
      await runRecordingCommand('STOP_RECORDING', 'old');
    };
  `)(current, sent);
  await run();
  assert.equal(current.stopRequested, undefined);
  assert.deepEqual(sent, [{ type: 'STOP_RECORDING', recordingId: 'old' }]);
}

const stateReader = new Function('loadAppState', 'getPlayerRecordingState', `
  let storedStateRevision = 0;
  const RECORDING_STATUS = { idle: 'idle' };
  const isExtensionContextAvailable = () => true, getLocalRecordingId = () => 'current';
  ${compile('loadState')}
  return { load: loadState, changed() { storedStateRevision++; } };
`)(loadAppState, getPlayerRecordingState);
const loading = stateReader.load();
stateReader.changed();
reads.shift()({ settings: { enableShortcuts: true }, recordingState: { status: 'idle' } });
await new Promise(resolve => setImmediate(resolve));
assert.equal(reads.length, 1, 'a changed snapshot must be read again before it can overwrite current settings');
reads.shift()({ settings: { enableShortcuts: false }, recordingState: { status: 'recording', recordingId: 'current' } });
const freshState = await loading;
assert.equal(freshState.settings.enableShortcuts, false);
assert.equal(freshState.recordingState.status, 'recording');
delete globalThis.chrome;

const actions = [];
const makeShortcutHandler = new Function("actions", "getShortcutKey", "multiRegionEnabled = false", "recordKey = 'r'", "currentRecordingState = { status: 'recording' }", "localRecording = { recordingId: 'clip' }", `
  const isChzzkClipEditorPage = () => false, isEditableShortcutTarget = target => target === 'input';
  const seekEnabled = false, shortcutsEnabled = true, fullRecordButtonEnabled = true, fullScreenshotButtonEnabled = true;
  const shortcutKeys = { regionRecord: recordKey, fullRecord: 'e', cancelRecording: 'c', fullScreenshot: 'd' };
  const currentRegions = [{}, {}], getActiveRegionLimit = () => 2, setActiveRegion = index => actions.push(index);
  const toggleRecording = async full => actions.push(full ? 'full' : 'region');
  const recordingCommandInFlight = null;
  const getDirectRecording = () => localRecording;
  const runRecordingCommand = async () => actions.push('cancel');
  const captureFullScreenshot = () => actions.push('screenshot');
  ${compile('handleShortcut', 'cancelRecording')}
  return handleShortcut;
`);
const handleShortcut = makeShortcutHandler(actions, getShortcutKey);
for (const [key, code, action] of [['r','KeyR','region'], ['ㄱ','KeyR','region'], ['Process','KeyE','full'], ['ㅊ','KeyC','cancel'], ['ㅇ','KeyD','screenshot']]) {
  actions.length = 0;
  const event = { key, code, preventDefault() {} };
  handleShortcut(event);
  assert.deepEqual(actions, [action], `${key}/${code} must activate the shortcut`);
  for (const ignored of [{ target: 'input' }, { repeat: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    actions.length = 0;
    handleShortcut({ ...event, ...ignored });
    assert.deepEqual(actions, [], 'typing, modifiers and held keys must remain untouched');
  }
}

for (const state of [{ status: 'idle' }, { status: 'completed' }, { status: 'idle', recordingElsewhere: true }, { status: 'recording' }, { status: 'error' }]) {
  actions.length = 0;
  const event = { key: 'c', code: 'KeyC', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  makeShortcutHandler(actions, getShortcutKey, false, 'r', state, null)(event);
  assert.deepEqual(actions, [], 'a shortcut with no local recording must not send a cancel command');
  assert.equal(event.defaultPrevented, false, 'an inactive cancellation shortcut must leave the key available to the page');
}

actions.length = 0;
makeShortcutHandler(actions, getShortcutKey, true, '1')({ key: '1', code: 'Digit1', preventDefault() {} });
assert.deepEqual(actions, ['region'], 'a configured recording shortcut must take priority over implicit region selection');
actions.length = 0;
makeShortcutHandler(actions, getShortcutKey, true)({ key: '2', code: 'Digit2', preventDefault() {} });
assert.deepEqual(actions, [1], 'unassigned number keys must still select a region');

let captures = 0, now = 1000;
// Use the production renderer for both button layouts, including rebuilt controls.
const render = new Function('button', 'full', 'command', 'queued', 'state', `
  const RECORDING_STATUS = { recording: 'recording' }, RECORDING_MODE = { full: 'full' };
  const currentRecordingState = state, recordingCommandInFlight = command, pendingRecordingTerminalCommand = queued;
  const getDirectRecording = () => null, isSaving = () => false;
  const withShortcut = label => label;
  ${compile('setRecordButtonContent', 'getRecordIconSvg', 'setChzzkButtonPresentation', 'setChzzkToolContent')}
  setRecordButtonContent(button, full);
`);
for (const full of [false, true]) {
  const attrs = new Map();
  const control = { dataset: {}, setAttribute: (key, value) => attrs.set(key, value), removeAttribute: key => attrs.delete(key), toggleAttribute: (key, on) => on ? attrs.set(key, '') : attrs.delete(key) };
  for (const queued of [null, 'STOP_RECORDING', 'CANCEL_RECORDING']) {
    render(control, full, full ? 'START_FULL_RECORDING' : 'START_RECORDING', queued, { status: 'idle' });
    assert.equal(attrs.get('aria-busy'), 'true');
    assert.match(attrs.get('aria-label'), queued === 'CANCEL_RECORDING' ? /취소 예정/ : queued ? /정지 예정/ : /시작 중/);
    assert.equal(attrs.has('aria-disabled'), false, 'pending start must still accept a stop request');
    assert.equal(attrs.has('data-recording'), false, 'pending start must not pretend to be recording');
    render(control, full, full ? 'START_FULL_RECORDING' : 'START_RECORDING', queued, { status: 'idle', recordingElsewhere: true });
    assert.equal(attrs.has('aria-disabled'), false, 'the starting tab must keep accepting stop intent before its session is ready');
  }
  const pendingIcon = control.innerHTML;
  render(control, full, null, null, { status: 'idle' });
  assert.equal(attrs.get('aria-busy'), 'false');
  assert.match(attrs.get('aria-label'), /녹화 시작/);
  assert.notEqual(control.innerHTML, pendingIcon);
  render(control, full, null, null, { status: 'recording', mode: full ? 'full' : 'region' });
  assert.equal(attrs.has('data-recording'), false, 'wait for capture before showing a recording indicator');
  assert.match(attrs.get('aria-label'), /시작 중/);
  render(control, full, null, null, { status: 'recording', startedAt: 1, mode: full ? 'full' : 'region' });
  assert.match(attrs.get('aria-label'), /녹화 정지/);
  assert.equal(attrs.has('data-recording'), true);
  render(control, full, null, null, { status: 'idle', recordingElsewhere: true });
  assert.equal(attrs.get('aria-disabled'), 'true', 'all recording controls must be disabled when another tab owns recording');
  assert.match(attrs.get('aria-label'), /다른 탭/);
  assert.equal(attrs.has('data-recording'), false, 'other tabs must not offer to stop the recording');
  render(control, full, null, null, { status: 'idle' });
  assert.equal(attrs.has('aria-disabled'), false, 'recording controls must unlock after the other tab stops');
}
for (const mode of ['region', 'full']) for (const outcome of ['stop', 'cancel', 'failure', 'rejection', 'early-stop']) {
  const commands = [], replies = [], presentations = [];
  const api = new Function('sendRuntimeMessage', 'presentations', `
    const RECORDING_STATUS = { idle: 'idle', recording: 'recording' }, RECORDING_MODE = { region: 'region', full: 'full' };
    let currentRecordingState = { status: 'idle' }, recordingCommandInFlight = null, pendingRecordingTerminalCommand = null;
    let restartAfterStop;
    const isSaving = () => false;
    const getDirectRecording = () => null;
    const findPrimaryVideoElement = () => null;
    const window = { alert: message => { throw Error(message); } }, showPlayerFeedback = () => {};
    const syncRecordingCommandButtons = () => presentations.push(recordingCommandInFlight);
    ${compile('beginFullRecordingInput', 'runRecordingCommand', 'toggleRecording', 'cancelRecording')}
    return { cancel: cancelRecording, toggle: () => toggleRecording(${mode === 'full'}), setState(state) { currentRecordingState = state; } };
  `)(message => { commands.push(message.type); return new Promise((resolve, reject) => replies.push({ resolve, reject })); }, presentations);
  const started = api.toggle();
  assert.equal(presentations.at(-1), commands[0], 'the button must update before a delayed start response');
  const settled = started.then(() => null, error => error);
  if (outcome !== 'early-stop') api.setState({ status: 'recording', mode });
  await api.toggle();
  await api.toggle();
  if (outcome === 'cancel') await api.cancel();
  assert.equal(commands.length, 1, 'pending start must finish before stop is sent');
  const startReply = replies.shift();
  if (outcome === 'rejection') startReply.reject(Error('start failed'));
  else startReply.resolve(outcome === 'failure' ? { ok: false, error: 'start failed' } : { ok: true, data: { recordingId: 'started' } });
  await new Promise(resolve => setImmediate(resolve));
  if (['failure', 'rejection'].includes(outcome)) {
    assert.equal(commands.length, 1, 'failed starts must discard pending stop/cancel');
    assert.match((await settled).message, /start failed/);
  } else {
    assert.deepEqual(commands, [mode === 'region' ? 'START_RECORDING' : 'START_FULL_RECORDING', outcome === 'cancel' ? 'CANCEL_RECORDING' : 'STOP_RECORDING'], 'stop pressed during a delayed start must not be dropped or duplicated');
    await api.toggle();
    assert.equal(commands.length, 2, 'saving must not queue another recording');
    replies.shift().resolve({ ok: true });
    assert.equal(await settled, null);
  }
  api.setState({ status: 'idle' });
  assert.equal(presentations.at(-1), null, 'success and failure must clear the pending presentation');
  api.setState({ status: 'idle', recordingElsewhere: true });
  const blocked = commands.length;
  await api.toggle();
  await api.cancel();
  assert.equal(commands.length, blocked, 'another tab must not start, stop or cancel the recording through shortcuts');
  api.setState({ status: 'idle' });
  const next = api.toggle();
  assert.equal(commands.at(-1), mode === 'region' ? 'START_RECORDING' : 'START_FULL_RECORDING', 'lock must release after success or failure');
  replies.shift().resolve({ ok: true });
  await next;
  api.setState({ status: 'recording', mode: mode === 'full' ? 'region' : 'full' });
  const sent = commands.length;
  await assert.rejects(api.toggle(), /녹화 중에는/);
  assert.equal(commands.length, sent, 'the other recording mode must not start or stop the active recording');
}
const bind = new Function("captureFullScreenshot", `
  const boundPlayerButtons = new WeakSet();
  ${compile('bindDirectPlayerActivation', 'handlePlayerScreenshotActivation')}
  return button => bindDirectPlayerActivation(button, handlePlayerScreenshotActivation);
`)(() => captures++);
const button = new EventTarget();
bind(button);
bind(button);
const dispatch = (type, detail) => button.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { button: 0, detail }));
dispatch('pointerdown', 0);
dispatch('click', 1);
assert.equal(captures, 1, 'one pointer gesture must trigger exactly once');
dispatch('click', 0);
assert.equal(captures, 2, 'keyboard/assistive activation must still work immediately afterwards');
console.log('player shortcut and delayed click checks passed');
