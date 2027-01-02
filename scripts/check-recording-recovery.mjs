import * as recordingTime from "../dist/shared/recording_time.js";
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import ts from 'typescript';
import { RECORDING_MODE, STARTUP_TRIM_MIN_SECONDS, STARTUP_TRIM_MAX_SECONDS } from '../dist/shared/types.js';

const source = ts.createSourceFile('service_worker.ts', fs.readFileSync(new URL('../src/background/service_worker.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const code = ts.transpile(source.statements.filter(ts.isFunctionDeclaration).map(node => node.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });
function fixture(options = {}) {
  let state = { status: 'recording', recordingId: 'clip', tabId: 7 };
  let chunks = [1, 2].map(index => ({ id: `chunk${index}`, recordingId: 'clip', index, mimeType: 'video/webm', extension: 'webm', baseName: 'clip', createdAt: 0, capturedAt: index * 1000, completesBlob: true, blob: new Blob(['saved']) }));
  if (options.awaitingFirstChunk) chunks = [];
  const parts = [], results = [], deleted = [];
  const local = new Map();
  const session = new Map();
  let recording;
  const env = {
    RECORDING_MODE, STARTUP_TRIM_MIN_SECONDS, STARTUP_TRIM_MAX_SECONDS,
    chrome: {
      storage: {
        local: {
          get: async key => structuredClone(key === null ? Object.fromEntries(local) : { [key]: local.get(key) }),
          set: async values => {
            for (const [key, value] of Object.entries(values)) {
              if (key === 'recordingState') state = value;
              else local.set(key, structuredClone(value));
            }
          },
          remove: async key => { local.delete(key); },
        },
        session: {
          get: async key => ({ [key]: session.get(key) }),
          set: async values => { for (const [key, value] of Object.entries(values)) session.set(key, value); },
          remove: async key => { session.delete(key); },
        },
      },
      alarms: { create: async () => {}, clear: async () => {} },
      runtime: {
        getURL: path => `chrome-extension://test/${path}`, ContextType: { TAB: 'TAB' },
        getContexts: async () => results.filter(tab => tab.url.startsWith('chrome-extension://test/')).map(tab => ({ documentUrl: tab.url, tabId: results.indexOf(tab) + 8 })),
      },
      tabs: {
        query: async () => [{ id: 7, url: 'https://chzzk.naver.com/test' }, ...results.map((tab, index) => ({ ...tab, id: index + 8 }))],
        create: async tabOptions => { results.push(tabOptions); return { id: results.length + 7, ...tabOptions }; },
        sendMessage: (_tabId, _message, callback) => callback({ ok: false, error: 'The recording owner disconnected' }),
      },
    },
    loadRecordingState: async () => state,
    loadAppState: async () => ({ recordingState: state, settings: {
      autoFocusResult: options.focus ?? true, enableAutoDownloadRecording: options.autoDownload === true, ...options.settings,
    } }),
    saveRecordingState: async next => {
      if (next.resultTabId !== undefined && options.failResultTabId) {
        options.failResultTabId = false;
        throw new Error('Temporary result tab ID write failure');
      }
      if (next.status === 'idle' && options.failResultState) {
        options.failResultState = false;
        throw new Error('Temporary state write failure');
      }
      state = next;
    },
    getChunksByRecordingId: async () => chunks,
    putChunk: async () => { throw new Error('QuotaExceededError'); },
    putPart: async part => { if (options.failFinalize) throw new Error('Storage full'); parts.push(part); },
    putRecording: async record => { recording = record; },
    getRecording: async id => recording?.id === id ? recording : undefined,
    deleteRecordingChunks: async () => { chunks = []; },
    deleteRecording: async id => { deleted.push(id); chunks = []; parts.length = 0; recording = undefined; },
  };
  if (options.checkpoints) {
    env.getChunksByRecordingId = async id => options.checkpoints.get(id) ?? [];
    env.deleteRecordingChunks = async id => { options.checkpoints.delete(id); };
  }
  const api = new Function('recordingTime', 'env', `
    const { chrome, loadRecordingState, loadAppState, saveRecordingState, getChunksByRecordingId, putChunk, putPart, putRecording, getRecording, deleteRecordingChunks, deleteRecording } = env;
    const { RECORDING_MODE, STARTUP_TRIM_MIN_SECONDS, STARTUP_TRIM_MAX_SECONDS } = env;
    const RECORDING_STATUS = { idle: 'idle', recording: 'recording', completed: 'completed', error: 'error' };
    const checkpointStores = new Map(), recordingTerminalOperations = new Map();
    let resultTabLaunchPromise = null, recordingStartInFlight = false;
    let launchedResultTab;
    const MILLISECONDS_PER_SECOND = 1000, SECONDS_PER_MINUTE = 60, SECONDS_PER_HOUR = 3600;
    const DELETE_AFTER_MINUTES = 10, DELETE_ALARM_PREFIX = 'delete:', RESULT_TAB_RETRY_ALARM = 'retry';
    const RESULT_TAB_CREATE_ATTEMPTS = 3, RESULT_TAB_RETRY_DELAY_MS = 0, RESULT_TAB_RETRY_ALARM_DELAY_MINUTES = 0.5;
    const RECOVERY_FINALIZE_ATTEMPTS = 3, CHECKPOINT_FINALIZE_DELAY_MS = 0;
    const ok = data => ({ ok: true, data }), fail = error => ({ ok: false, error });
    ${code}
    return { detachCapture, pendingSaves, resumePendingSaves, releaseIncompleteFirstBlob, storeRecordingChunk, handleRecordingError, stopRecording, cancelRecording, recoverRecording, finalizeRecordingFromChunks, startRecordingSession, recoverInterruptedRecording, ensureCompletedRecordingResult, finishResultAfterTabExit, restartResultWorker() { launchedResultTab = undefined; } };
  `)(recordingTime, env);
  return { api, session, chrome: env.chrome, parts, results, deleted, options, get chunks() { return chunks; }, get recording() { return recording; }, get state() { return state; }, set state(next) { state = next; } };
}

test('original recovery caps playback at the last fully stored fragment', async () => {
  for (const end of [43, 49]) {
    const f = fixture();
    f.state = { ...f.state, mode: 'full' };
    for (const [i, chunk] of f.chunks.entries()) Object.assign(chunk, {
      extension: 'mp4', mimeType: 'video/mp4', originalStreamStart: 42, originalSavedThrough: 44 + 2 * i,
      completesBlob: i === 0,
    });
    await f.api.detachCapture('clip', 7, 9000, { originalStreamEnd: end });
    assert.equal(await f.api.recoverRecording('clip', 9000), true);
    assert.equal(f.parts[0].originalStreamEnd, Math.min(end, 44));
    assert.equal(f.recording.activeDurationMs, (Math.min(end, 44) - 42) * 1000);
  }
});

test('a recovered prefix only subtracts pauses present in the last complete chunk', async () => {
  for (const pausedMs of [0, 250]) {
    const f = fixture();
    f.chunks[0].pausedMs = pausedMs;
    f.chunks[1].pausedMs = 750;
    f.chunks[1].completesBlob = false;
    await f.api.detachCapture('clip', 7, 5000, { pausedMs: 3000 });
    assert.equal(await f.api.recoverRecording('clip', 5000), true);
    assert.equal(f.recording.endedAt, 1000);
    assert.equal(f.recording.activeDurationMs, 1000 - pausedMs);
    assert.equal(await f.parts[0].blob.text(), 'saved');
  }
});

test('pause snapshots work without a stop message, and older checkpoints still use stop metadata', async () => {
  for (const legacy of [false, true]) {
    const f = fixture();
    if (legacy) await f.api.detachCapture('clip', 7, 5000, { pausedMs: 320 });
    else f.chunks.at(-1).pausedMs = 320;
    assert.equal(await f.api.recoverRecording('clip', 5000), true);
    assert.equal(f.recording.activeDurationMs, 1680);
  }
});

test('a failed later checkpoint must preserve previously saved recording data', async () => {
  const f = fixture();
  const response = await f.api.storeRecordingChunk({ chunk: { recordingId: 'clip', dataUrl: 'data:video/webm;base64,eA==', mimeType: 'video/webm' } });
  assert.equal(response.ok, false);
  assert.equal(f.chunks.length, 2);
  // Production saveDirectCheckpoints -> finishDirectRecording -> failDirectRecordingSession sends this message.
  await f.api.handleRecordingError({ recordingId: 'clip', error: response.error });
  assert.equal(f.deleted.length, 0, 'an encoder/checkpoint error must not delete all recoverable chunks');
  assert.equal(await f.parts[0].blob.text(), 'savedsaved');
  assert.equal(f.recording.endedAt, 2000);
});

test('stop must report success when checkpoint recovery saved the result', async () => {
  const f = fixture();
  const response = await f.api.stopRecording();
  assert.equal(f.parts.length, 1);
  assert.equal(f.results.length, 1);
  assert.equal(f.recording.id, 'clip');
  assert.equal(f.state.status, 'idle');
  assert.equal(response.ok, true, 'opening the saved result resets state to idle, which is still a successful recovery');
});

test('only the first screen checkpoint can protect recovered live audio, including region recordings', async () => {
  for (const mode of ['full', 'region']) {
    for (const recovered of [true, false]) {
      const f = fixture();
      f.state = { ...f.state, mode };
      f.chunks[0].frameRate = 30;
      f.chunks[recovered ? 0 : 1].preserveAudioStart = true;
      assert.equal((await f.api.finalizeRecordingFromChunks('clip', 2000, {})).ok, true);
      assert.equal(f.parts[0].preserveAudioStart, recovered ? true : undefined);
    }
  }
});

test('only a valid full-recording startup marker reaches the saved file', async () => {
  for (const [mode, marker, expected] of [['full', 1.5, 1.5], ['full', 20, undefined], ['region', 1.5, undefined]]) {
    const f = fixture();
    f.state = { ...f.state, mode };
    f.chunks[0].inspectStartup = true;
    assert.equal((await f.api.finalizeRecordingFromChunks('clip', 2000, { startupTrimSeconds: marker })).ok, true);
    assert.equal(f.parts[0].startupTrimSeconds, expected);
    assert.equal(f.parts[0].inspectStartup, mode === 'full' ? true : undefined);
    assert.equal(await f.parts[0].blob.text(), 'savedsaved');
  }
});

test('startup inspection detected after the first checkpoint reaches the saved screen recording', async () => {
  for (const mode of ['full', 'region']) {
    const f = fixture();
    f.state = { ...f.state, mode };
    assert.equal(f.chunks[0].inspectStartup, undefined);
    assert.equal((await f.api.finalizeRecordingFromChunks('clip', 2000, { inspectStartup: true })).ok, true);
    assert.equal(f.parts[0].inspectStartup, mode === 'full' ? true : undefined);
  }
});

test('a detached save recovers after a storage failure without touching the next recording', async () => {
  const f = fixture({ failFinalize: true });
  f.state = { ...f.state, mode: 'full' };
  f.chunks[0].originalStreamFallback = true;
  assert.equal((await f.api.detachCapture('clip', 8, 1900)).ok, false);
  assert.equal((await f.api.detachCapture('clip', 7, 1900)).ok, true);
  assert.equal(f.state.status, 'idle');
  const active = { status: 'recording', recordingId: 'next', mode: 'region', tabId: 7, startedAt: 2500 };
  f.state = active;
  assert.equal(await f.api.recoverRecording('clip', 1900), false);
  assert.equal(f.chunks.length, 2);
  assert.equal((await f.api.pendingSaves()).length, 1);
  assert.deepEqual(f.state, active);
  f.options.failFinalize = false;
  f.api.restartResultWorker();
  await f.api.resumePendingSaves();
  assert.equal(await f.parts[0].blob.text(), 'savedsaved');
  assert.equal(f.parts[0].captureMethod, 'screen');
  assert.equal(f.recording.endedAt, 1900);
  assert.equal(f.results.length, 1);
  assert.equal(f.results[0].active, false);
  assert.deepEqual(await f.api.pendingSaves(), []);
  assert.deepEqual(f.state, active);
  await f.api.finalizeRecordingFromChunks('clip', 3000);
  assert.deepEqual(f.state, active);
  assert.equal(f.results.length, 1);
});

test('a delayed stop must not finalize a newer recording', async () => {
  const f = fixture();
  assert.equal((await f.api.stopRecording('older-clip')).ok, true);
  assert.equal(f.state.status, 'recording');
  assert.equal(f.parts.length, 0);
  assert.equal(f.results.length, 0);
});

function successiveCaptures(options = {}) {
  const checkpoints = new Map();
  const f = fixture({ checkpoints, ...options });
  checkpoints.set('clip', f.chunks);
  checkpoints.set('next', f.chunks.map(chunk => ({
    ...chunk, id: 'next:' + chunk.index, recordingId: 'next', createdAt: 2500,
    capturedAt: 2500 + 1000 * chunk.index, blob: new Blob(['second']),
  })));
  return { f, checkpoints, next: { status: 'recording', recordingId: 'next', tabId: 7, startedAt: 2500, mode: 'full' } };
}

test('startup never recovers a live owner or a recording started while restoring another job', async () => {
  for (const alreadyRecording of [false, true]) {
    const { f, checkpoints, next } = successiveCaptures();
    await f.api.detachCapture('clip', 7, 1900);
    if (alreadyRecording) f.state = { ...next };
    f.chrome.tabs.sendMessage = (_tabId, msg, reply) => {
      if (!alreadyRecording && msg.recordingId === 'clip') f.state = { ...next };
      reply({ ok: true, data: msg.recordingId === 'next' });
    };
    await f.api.recoverInterruptedRecording();
    assert.deepEqual(f.state, next);
    assert.equal(checkpoints.get('next').length, 2);
    assert.deepEqual(f.results.map(tab => new URL(tab.url).searchParams.get('id')), ['clip']);
    assert.equal(f.results[0].active, false);
  }
});

test('failed finalization retains the exact stop time and final metadata on retry and restart', async () => {
  for (const original of [false, true]) for (const restart of [false, true]) {
    const f = fixture({ failFinalize: true });
    f.state = { ...f.state, mode: 'full' };
    if (original) for (const chunk of f.chunks) {
      Object.assign(chunk, { mimeType: 'video/mp4', extension: 'mp4', originalStreamStart: 42 });
    }
    const stop = original ? { originalStreamEnd: 44 } : { inspectStartup: true };
    const final = original ? { originalStreamEnd: 43.9 } : { repairVideoGaps: true, startupTrimSeconds: 1.5 };
    await f.api.detachCapture('clip', 7, 1900, original ? stop : { ...stop, pausedMs: 375 });
    await assert.rejects(f.api.finalizeRecordingFromChunks('clip', 2000, final), /Storage full/);
    f.options.failFinalize = false;
    if (restart) {
      f.api.restartResultWorker();
      await f.api.resumePendingSaves();
    } else assert.equal((await f.api.handleRecordingError({ recordingId: 'clip', error: 'Storage full' })).ok, true);
    assert.equal(f.recording.endedAt, 1900);
    assert.equal(f.recording.activeDurationMs, original ? 1900 : 1525);
    for (const [key, value] of Object.entries({ ...stop, ...final })) assert.equal(f.parts[0][key], value, key);
    assert.equal(await f.parts[0].blob.text(), 'savedsaved');
  }
});

test('stop metadata survives tab exit even before the final message arrives', async () => {
  const f = fixture();
  f.state = { ...f.state, mode: 'full' };
  await f.api.detachCapture('clip', 7, 1900, { startupTrimSeconds: 1.5, repairVideoGaps: true });
  await f.api.resumePendingSaves();
  assert.equal(f.recording.endedAt, 1900);
  assert.equal(f.parts[0].startupTrimSeconds, 1.5);
  assert.equal(f.parts[0].repairVideoGaps, true);
});

test('automatic split uses settings saved at stop even after the user changes preferences', async () => {
  const settings = { enableAutoSplitRecording: true, autoSplitMode: 'size', autoSplitAfterSeconds: 60,
    autoSplitMaxMegabytes: 42, autoSplitFormat: 'webm', enableAutoDownloadSplit: true };
  const f = fixture({ settings });
  await f.api.detachCapture('clip', 7, 1900);
  f.options.settings = { enableAutoSplitRecording: false, autoSplitMode: 'interval', autoSplitAfterSeconds: 90 };
  await f.api.finalizeRecordingFromChunks('clip', 1900);
  const params = new URL(f.results[0].url).searchParams;
  for (const [key, value] of Object.entries(settings)) {
    assert.equal(params.get(key === 'enableAutoSplitRecording' ? 'autoSplit' : key), value === true ? '1' : String(value));
  }
});

test('an abandoned offscreen document does not prevent the next automatic download', async () => {
  const f = fixture({ focus: false, autoDownload: true });
  const { chrome } = f;
  let documentUrl = 'chrome-extension://test/result/result.html?id=abandoned&background=1';
  chrome.runtime.ContextType.OFFSCREEN_DOCUMENT = 'OFFSCREEN_DOCUMENT';
  chrome.runtime.getContexts = async ({ contextTypes }) =>
    contextTypes.includes('OFFSCREEN_DOCUMENT') && documentUrl ? [{ documentUrl }] : [];
  chrome.offscreen = {
    Reason: {},
    async createDocument({ url }) {
      assert.equal(documentUrl, undefined);
      documentUrl = url;
    },
    async closeDocument() { documentUrl = undefined; },
  };
  await f.api.detachCapture('clip', 7, 1900);
  await f.api.finalizeRecordingFromChunks('clip', 1900);
  assert.equal(new URL(documentUrl).searchParams.get('id'), 'clip');
  assert.equal(f.results.length, 0);
});

test('automatic downloads follow stop order and a failed write lets other clips proceed', async () => {
  for (const failFirst of [false, true]) {
    const { f, next } = successiveCaptures({ focus: false, autoDownload: true });
    const { chrome } = f;
    const launched = [];
    let documentUrl, status;
    chrome.runtime.ContextType.OFFSCREEN_DOCUMENT = 'OFFSCREEN_DOCUMENT';
    chrome.runtime.getContexts = async ({ contextTypes }) =>
      contextTypes.includes('OFFSCREEN_DOCUMENT') && documentUrl ? [{ documentUrl }] : [];
    chrome.runtime.sendMessage = async () => status;
    chrome.offscreen = {
      Reason: {},
      async createDocument({ url }) {
        assert.equal(documentUrl, undefined);
        documentUrl = url;
        status = 'busy';
        launched.push(new URL(url).searchParams.get('id'));
      },
      async closeDocument() { documentUrl = undefined; },
    };
    await f.api.detachCapture('clip', 7, 1900);
    f.state = next;
    await f.api.detachCapture('next', 7, 4490);
    await f.api.finalizeRecordingFromChunks('next', 4490);
    assert.deepEqual(launched, []);
    if (failFirst) {
      f.options.failFinalize = true;
      assert.equal(await f.api.recoverRecording('clip', 1900), false);
      assert.deepEqual(launched, ['next']);
      f.options.failFinalize = false;
      await f.api.resumePendingSaves();
      assert.deepEqual(launched, ['next']);
    } else {
      await f.api.finalizeRecordingFromChunks('clip', 1900);
      assert.deepEqual(launched, ['clip']);
    }
    status = 'complete';
    await f.api.ensureCompletedRecordingResult();
    assert.deepEqual(launched, failFirst ? ['next', 'clip'] : ['clip', 'next']);
    status = 'complete';
    await f.api.ensureCompletedRecordingResult();
    assert.deepEqual(await f.api.pendingSaves(), []);
    assert.deepEqual(await Promise.all(f.parts.map(p => p.blob.text())), ['secondsecond', 'savedsaved']);
  }
});

test('a lost finalization reply does not turn a saved clip into a failure', async () => {
  const f = fixture();
  await f.api.finalizeRecordingFromChunks('clip', 2000);
  assert.equal(f.state.status, 'idle');
  f.state = { status: 'recording', recordingId: 'next-clip', tabId: 7 };
  assert.equal((await f.api.handleRecordingError({ recordingId: 'clip', error: 'Reply lost' })).ok, true);
  assert.equal(f.state.recordingId, 'next-clip');
  assert.equal(f.results.length, 1);
  assert.equal(f.parts.length, 1);
});

test('MP4 output identifies the saved source even after checkpoint recovery', async () => {
  for (const [mode, marker, expected] of [
    ['full', { originalStreamStart: 12 }, 'original'],
    ['full', { originalStreamFallback: true }, 'screen'],
    ['full', {}, undefined],
    ['region', { originalStreamFallback: true }, undefined],
  ]) {
    const f = fixture();
    f.state = { ...f.state, mode };
    for (const chunk of f.chunks) Object.assign(chunk, { extension: 'mp4', mimeType: 'video/mp4' }, marker);
    assert.equal(await f.api.recoverRecording('clip', 2000), true);
    assert.equal(f.parts[0].captureMethod, expected);
  }
});

test('recovery uses only the contiguous prefix ending at a complete blob', async () => {
  for (const kind of ['unfinished-tail', 'missing-middle', 'changed-codec', 'unfinished-first']) {
    const f = fixture();
    const tail = { ...f.chunks[1], index: 3, blob: new Blob(['unsafe']) };
    if (kind === 'unfinished-tail') tail.completesBlob = false;
    if (kind === 'missing-middle') tail.index = 4;
    if (kind === 'changed-codec') tail.mimeType = 'video/mp4';
    if (kind === 'unfinished-first') f.chunks.forEach(chunk => { chunk.completesBlob = false; });
    else f.chunks.push(tail);
    assert.equal((await f.api.finalizeRecordingFromChunks('clip', 5000)).ok, false, 'normal finalization must still reject incomplete data');
    const recovered = await f.api.recoverRecording('clip', 5000);
    assert.equal(recovered, kind !== 'unfinished-first');
    assert.equal(f.deleted.length, 0);
    if (recovered) {
      assert.equal(await f.parts[0].blob.text(), 'savedsaved');
      assert.equal(f.recording.endedAt, 2000);
    } else {
      assert.equal(f.parts.length, 0);
      assert.equal(f.chunks.length, 2);
    }
  }
});

test('an unfinished first blob releases the lock but keeps its bytes and cannot clear a newer session', async () => {
  const f = fixture();
  f.chunks.forEach(chunk => { chunk.completesBlob = false; });
  await f.api.recoverInterruptedRecording();
  const scheduled = [];
  f.chrome.alarms.create = async name => scheduled.push(name);
  assert.equal(await f.api.releaseIncompleteFirstBlob('clip'), true);
  assert.equal(f.state.status, 'idle');
  assert.deepEqual(scheduled, ['delete:clip']);
  assert.equal(f.chunks.length, 2);
  assert.equal(f.parts.length, 0);
  f.state = { status: 'recording', recordingId: 'new' };
  assert.equal(await f.api.releaseIncompleteFirstBlob('clip'), false);
  assert.equal(f.state.recordingId, 'new');
});

for (const scenario of ['lost finish', 'creation failure', 'focus change', 'lost document', 'browser restart', 'failed download']) {
  test('background delivery: ' + scenario, async () => {
    const f = fixture({ autoDownload: true, focus: false });
    const { chrome } = f;
    let documentUrl, attempts = 0, status = 'busy';
    const alarms = new Set();
    chrome.alarms.create = async name => alarms.add(name);
    chrome.alarms.clear = async name => alarms.delete(name);
    chrome.runtime.ContextType.OFFSCREEN_DOCUMENT = 'OFFSCREEN_DOCUMENT';
    chrome.runtime.getContexts = async ({ contextTypes }) =>
      contextTypes.includes('OFFSCREEN_DOCUMENT') && documentUrl ? [{ documentUrl }] : [];
    chrome.runtime.sendMessage = async message => {
      assert.equal(message.recordingId, 'clip');
      return status;
    };
    chrome.offscreen = {
      Reason: {},
      async createDocument({ url }) {
        attempts++;
        if (scenario === 'creation failure') throw Error('unavailable');
        documentUrl = url;
      },
      async closeDocument() { documentUrl = undefined; },
    };
    await f.api.recoverRecording('clip', 5000);
    if (scenario !== 'creation failure') {
      assert.ok(alarms.has('retry'));
      f.api.restartResultWorker();
      f.options.focus = scenario === 'focus change';
      await f.api.ensureCompletedRecordingResult();
      assert.equal(f.results.length, 0);
      assert.equal(f.state.status, 'completed');
      if (scenario === 'lost document' || scenario === 'browser restart') documentUrl = undefined;
      if (scenario === 'browser restart') {
        f.session.clear();
        f.api.restartResultWorker();
      }
      status = scenario === 'failed download' ? 'failed' : 'complete';
      await f.api.ensureCompletedRecordingResult();
    }
    assert.equal(attempts, 1);
    assert.equal((await chrome.storage.local.get('background-result:clip'))['background-result:clip'], undefined);
    assert.equal(f.state.status, 'idle');
    assert.equal(alarms.has('retry'), false);
    assert.equal(f.results.length, scenario === 'lost finish' ? 0 : 1);
    assert.equal(await f.parts[0].blob.text(), 'savedsaved');
    if (f.results.length) {
      const params = new URL(f.results[0].url).searchParams;
      assert.equal(params.has('autoDownload'), false);
      assert.equal(params.has('autoSplit'), false);
      assert.equal(params.has('downloadFailed'), scenario !== 'focus change');
    }
  });
}

test('persistent storage failure preserves data and prevents a new start overwriting recovery', async () => {
  const f = fixture({ failFinalize: true });
  assert.equal((await f.api.handleRecordingError({ recordingId: 'clip', error: 'Storage full' })).ok, false);
  assert.equal(f.state.status, 'error');
  assert.equal(f.chunks.length, 2);
  assert.equal(f.deleted.length, 0);
  assert.equal((await f.api.startRecordingSession(true)).ok, false);
  assert.equal(f.state.recordingId, 'clip');
  f.options.failFinalize = false;
  await f.api.recoverInterruptedRecording();
  assert.equal(f.results.length, 1);
  assert.equal(f.state.status, 'idle');
});

test('a different tab cannot terminate the recording before its first checkpoint', async () => {
  const f = fixture({ awaitingFirstChunk: true });
  assert.equal((await f.api.stopRecording(undefined, 9)).ok, false);
  assert.equal(f.state.status, 'recording');
  assert.equal((await f.api.cancelRecording(9)).ok, false);
  assert.equal((await f.api.cancelRecording()).ok, false);
  assert.equal(f.state.recordingId, 'clip');
  assert.deepEqual(f.deleted, []);
});

test('explicit cancellation discards retained data and late errors do not affect another recording', async () => {
  const f = fixture({ failFinalize: true });
  await f.api.handleRecordingError({ recordingId: 'clip', error: 'Storage full' });
  await f.api.cancelRecording(7, 'clip');
  assert.equal(f.state.status, 'idle');
  assert.deepEqual(f.deleted, ['clip']);
  assert.equal(await f.api.recoverRecording('clip', 5000), false);
  f.state = { status: 'recording', recordingId: 'new-clip', tabId: 7 };
  await f.api.handleRecordingError({ recordingId: 'clip', error: 'Late error' });
  assert.equal(f.state.recordingId, 'new-clip');
  assert.equal(f.state.status, 'recording');
  assert.deepEqual(f.deleted, ['clip']);
});

test('a stale cancel from the owner tab must preserve the current recording', async () => {
  const f = fixture();
  await f.api.cancelRecording(7, 'older');
  await f.api.cancelRecording(7);
  assert.equal(f.state.recordingId, 'clip');
  assert.equal(f.state.status, 'recording');
  assert.deepEqual(f.deleted, []);
});

test('a state write failure after opening the result must reuse that tab on retry', async () => {
  const f = fixture({ failResultState: true });
  await f.api.recoverRecording('clip', 5000);
  await f.api.ensureCompletedRecordingResult();
  assert.equal(f.results.length, 1, 'post-open failure must not create a second result and duplicate its memory usage');
  assert.equal(f.state.status, 'idle');
});

test('an old result tab that navigated away cannot block delivery', async () => {
  const f = fixture();
  f.results.push({ url: 'https://example.org/' });
  f.state = { status: 'completed', recordingId: 'clip', tabId: 7, resultTabId: 8 };
  assert.equal(await f.api.ensureCompletedRecordingResult(), true);
  assert.equal(f.results.length, 2);
  assert.ok(f.results[1].url.includes('result/result.html?id=clip'));
  assert.equal(f.state.status, 'idle');
});

test('closing the automatic-download result releases the recording without opening a replacement', async () => {
  const f = fixture();
  f.state = { status: 'completed', recordingId: 'clip', tabId: 7, resultTabId: 8 };
  await f.api.finishResultAfterTabExit(8);
  assert.equal(f.state.status, 'idle');
  assert.deepEqual(f.results, []);
  assert.deepEqual(f.deleted, []);
});

test('an automatic-download result that is already closed is not reopened by a retry', async () => {
  const f = fixture();
  f.state = { status: 'completed', recordingId: 'clip', tabId: 7, resultTabId: 8 };
  assert.equal(await f.api.ensureCompletedRecordingResult(), true);
  assert.equal(f.state.status, 'idle');
  assert.deepEqual(f.results, []);
  assert.deepEqual(f.deleted, []);
});

test('closing a result whose tab ID could not be saved does not reopen it', async () => {
  const f = fixture({ autoDownload: true, failResultTabId: true });
  f.state = { status: 'completed', recordingId: 'clip', tabId: 7 };
  assert.equal(await f.api.ensureCompletedRecordingResult(), false);
  assert.equal(f.results.length, 1);
  assert.equal(f.state.resultTabId, undefined);
  f.results.pop();
  await f.api.finishResultAfterTabExit(8);
  assert.equal(await f.api.ensureCompletedRecordingResult(), true);
  assert.equal(f.state.status, 'idle');
  assert.deepEqual(f.results, []);
  assert.deepEqual(f.deleted, []);
});

test('closing a pending result after the worker loses its memory does not reopen it', async () => {
  const f = fixture({ autoDownload: true, failResultTabId: true });
  f.state = { status: 'completed', recordingId: 'clip', tabId: 7 };
  assert.equal(await f.api.ensureCompletedRecordingResult(), false);
  assert.equal(f.state.resultTabId, undefined);
  f.api.restartResultWorker();
  f.results.pop();
  await f.api.finishResultAfterTabExit(8);
  assert.equal(await f.api.ensureCompletedRecordingResult(), true);
  assert.equal(f.state.status, 'idle');
  assert.deepEqual(f.results, []);
  assert.deepEqual(f.deleted, []);
});
