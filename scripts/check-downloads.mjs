import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import ts from 'typescript';
import { downloadSourcesAndConfirm } from '../dist/result/downloads.js';
import { normalizeSettings } from '../dist/shared/normalize.js';
import { getPartSource } from '../dist/result/media.js';

function mockDownloads({ state = 'in_progress', failStart = false, failSearch = false } = {}) {
  const started = [], listeners = new Set(), erased = new Set(), urls = new Set();
  URL.createObjectURL = () => { const url = `blob:test-${started.length}`; urls.add(url); return url; };
  URL.revokeObjectURL = url => urls.delete(url);
  globalThis.window = { setTimeout: callback => setTimeout(callback, 0) };
  globalThis.chrome = { downloads: {
    async download(options) {
      if (failStart) throw Error('start failed');
      started.push(options);
      return started.length;
    },
    async search() {
      if (failSearch) throw Error('search failed');
      return [{ state }];
    },
    onChanged: {
      addListener: listener => listeners.add(listener),
      removeListener: listener => listeners.delete(listener),
    },
    onErased: {
      addListener: listener => erased.add(listener),
      removeListener: listener => erased.delete(listener),
    },
  } };
  return { started, urls, listeners, erased, erase(id) {
    for (const listener of [...erased]) listener(id);
  }, finish(id, state = 'complete') {
    for (const listener of [...listeners]) listener({ id, state: { current: state } });
  } };
}

const items = [2, 4, 1, 3].map(index => ({ source: new Blob([String(index)]), filename: `clip_${String(index).padStart(3, '0')}.webm` }));
for (const reverseOrder of [false, true]) {
  const mock = mockDownloads();
  const pending = downloadSourcesAndConfirm(items, reverseOrder);
  const expected = reverseOrder ? [4, 3, 2, 1] : [1, 2, 3, 4];
  for (const [index, number] of expected.entries()) {
    await wait(20);
    assert.equal(mock.started.length, index + 1, 'the next file must wait for the previous download to complete');
    assert.equal(mock.started[index].filename, `clip_${String(number).padStart(3, '0')}.webm`);
    assert.equal(mock.urls.size, 1, 'only the active download may retain its temporary URL');
    mock.finish(999); // An unrelated download must not advance the batch.
    await wait(5);
    assert.equal(mock.started.length, index + 1);
    mock.finish(index + 1);
  }
  await pending;
  assert.equal(mock.urls.size, 0);
  assert.equal(mock.listeners.size, 0);
  assert.equal(mock.erased.size, 0);
}

for (const options of [{}, { failStart: true }, { failSearch: true }]) {
  const mock = mockDownloads(options);
  const pending = downloadSourcesAndConfirm(items, true).catch(error => error);
  await wait(10);
  if (!options.failStart && !options.failSearch) mock.finish(1, 'interrupted');
  assert.ok(await pending instanceof Error);
  assert.equal(mock.started.length, options.failStart ? 0 : 1, 'a failed or cancelled download must stop the batch');
  assert.equal(mock.urls.size, 0);
  assert.equal(mock.listeners.size, 0);
}

const erased = mockDownloads();
const erasedResult = downloadSourcesAndConfirm(items, true).catch(error => error);
await wait(10);
erased.erase(999);
assert.equal(erased.started.length, 1);
erased.erase(1);
const failure = await Promise.race([erasedResult, wait(100)]);
assert.match(failure?.message ?? '', /다운로드 기록/);
assert.equal(erased.started.length, 1);
assert.equal(erased.urls.size + erased.listeners.size + erased.erased.size, 0);

const complete = mockDownloads({ state: 'complete' });
await downloadSourcesAndConfirm(items, true);
assert.equal(complete.started.length, 4, 'a download completed before event registration must still advance');
assert.equal(complete.urls.size, 0);
assert.equal(complete.listeners.size, 0);

// Exercise the result's one-shot actions without creating a real tab or touching disk.
const source = readFileSync(new URL('../src/result/result.ts', import.meta.url), 'utf8');
const result = ts.createSourceFile('result.ts', source, ts.ScriptTarget.Latest, true);
const functions = result.statements.filter(node => ts.isFunctionDeclaration(node) && [
  'getResultSplitSettings', 'clearAutomaticResultActions', 'markAutoDownloadHandled',
  'revealAutoDownloadFailure', 'getRecordingFilename', 'getFilenameBase',
  'getRecordingDownload', 'getBeforeRepairDownloads',
].includes(node.name.text)).map(node => node.getText(result)).join('\n');
const resultFixture = new Function('normalizeSettings', 'getPartSource', 'chrome', 'url', 'parts', `
  const recordingId = 'A', params = new URL(url).searchParams;
  const location = { href: url }, history = { replaceState: (_, __, next) => { location.href = next.href; } };
  const backgroundResult = params.has('background'), autoDownloadRecording = params.has('autoDownload');
  const autoSplitRecording = params.has('autoSplit'), resultLifetime = new AbortController();
  let restoreSourceTabOnClose = false, allowRecordingDeletion = false, keepalive = 0;
  const startDeletionKeepalive = () => { keepalive++; };
  ${ts.transpile(functions, { target: ts.ScriptTarget.ES2022 })}
  return { getResultSplitSettings, clearAutomaticResultActions, markAutoDownloadHandled,
    revealAutoDownloadFailure, getRecordingDownload, getBeforeRepairDownloads, location,
    deletion: () => ({ allowed: allowRecordingDeletion, keepalive }) };
`);
const base = 'chrome-extension://crop/result/result.html?id=A&sourceTabId=1';
const flags = '&autoDownload=1&keepOpen=1&autoSplit=1';
const snapshot = '&autoSplitMode=size&autoSplitAfterSeconds=25&autoSplitMaxMegabytes=15&autoSplitFormat=webm&enableAutoDownloadSplit=1';
const url = base + flags + snapshot;
const raw = new Blob(['raw']), repaired = new Blob(['repaired']);
const part = { filename: 'clip_20260101_010101_10s.webm', extension: 'webm', blob: repaired, originalBlob: raw };
let acknowledgements = 0;
const delivered = resultFixture(normalizeSettings, getPartSource, {
  runtime: { async sendMessage(message) {
    assert.deepEqual(message, { type: 'AUTO_DOWNLOAD_HANDLED', recordingId: 'A' });
    if (++acknowledgements === 1) throw Error('lost acknowledgement');
    return { ok: true };
  } },
}, url, [part, { blob: repaired }]);
const settings = delivered.getResultSplitSettings(normalizeSettings({ enableAutoSplitRecording: false }));
assert.equal(settings.enableAutoSplitRecording, true);
assert.equal(settings.autoSplitMode, 'size');
assert.equal(settings.autoSplitAfterSeconds, 25);
assert.equal(settings.autoSplitMaxMegabytes, 15);
assert.equal(settings.autoSplitFormat, 'webm');
assert.equal(settings.enableAutoDownloadSplit, true);
delivered.clearAutomaticResultActions();
assert.equal(delivered.location.href, base);
await delivered.markAutoDownloadHandled();
assert.equal(acknowledgements, 2, 'retry the acknowledgement only');
assert.equal(delivered.deletion().allowed, true);
assert.equal(delivered.getRecordingDownload(part).source, repaired);
const beforeRepair = delivered.getBeforeRepairDownloads();
assert.equal(beforeRepair.length, 1);
assert.equal(beforeRepair[0].source, raw);
assert.equal(beforeRepair[0].filename, 'clip_20260101_010101_보정전.webm');
assert.equal(part.blob, repaired);

const legacy = resultFixture(normalizeSettings, getPartSource, {}, base + flags, []);
assert.equal(legacy.getResultSplitSettings(settings), settings);
const background = resultFixture(normalizeSettings, getPartSource, {}, url + '&background=1', []);
background.clearAutomaticResultActions();
assert.equal(background.location.href, url + '&background=1');
let activated = false;
const failed = resultFixture(normalizeSettings, getPartSource, {
  runtime: { async sendMessage() { return { ok: false }; } },
  tabs: { getCurrent: async () => ({ id: 9 }), update: async () => { activated = true; } },
}, base + '&autoDownload=1&keepOpen=1', []);
failed.clearAutomaticResultActions();
await failed.revealAutoDownloadFailure();
assert.equal(activated, false);
assert.equal(failed.location.href, base);
assert.deepEqual(failed.deletion(), { allowed: false, keepalive: 0 });
console.log('ordered downloads, result recovery, split settings and original file checks passed');
