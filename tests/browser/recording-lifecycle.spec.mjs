import { test, expect, prepareVideo } from './fixtures.mjs';
import { mkdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const state = worker => worker.evaluate(async () => (await chrome.storage.local.get('recordingState')).recordingState);

async function start({ worker, page }) {
  await page.keyboard.press('e');
  await expect.poll(async () => (await state(worker))?.startedAt ?? 0).toBeGreaterThan(0);
  return state(worker);
}

test('popup stop during encoder preparation clears the pending start', async ({ extension }) => {
  const { worker, page, context } = extension;
  await prepareVideo(page, 1920, 1080);
  const popup = await context.newPage();
  await popup.goto('chrome-extension://' + new URL(worker.url()).host + '/popup/popup.html');
  await page.bringToFront();
  await worker.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, videoBitsPerSecond: 16_000_000 } });
    const [tab] = await chrome.tabs.query({ url: 'https://chzzk.naver.com/extension-test' });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...args) {
        if (message.type !== 'prepare') return post.call(this, message, ...args);
        Worker.prototype.postMessage = post;
        document.documentElement.dataset.preparing = 'true';
      };
    } });
  });
  await page.keyboard.press('e');
  await expect(page.locator('html')).toHaveAttribute('data-preparing', 'true');
  const button = popup.locator('#full-record-toggle-button');
  await expect(button).toHaveText('전체 정지');
  await button.evaluate(b => b.click());
  await expect.poll(async () => (await state(worker)).status).toBe('idle');
  await expect(popup.locator('#recording-time')).toBeEmpty();
  await expect(page.locator('#crop-clip-chzzk-record-button')).toHaveAttribute('aria-busy', 'false');
  await start(extension);
  await page.keyboard.press('c');
  await expect.poll(async () => (await state(worker)).status).toBe('idle');
});

// Block only A's final write. B may reach storage before A and must keep its own ID.
async function holdFirstSave({ worker, page }, settings = {}) {
  await prepareVideo(page);
  await worker.evaluate(async patch => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, autoFocusResult: false, outputFormat: 'webm', ...patch } });
    const [tab] = await chrome.tabs.query({ url: 'https://chzzk.naver.com/extension-test' });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message, ...args) => {
        if (message.type !== 'FINALIZE_RECORDING') return send(message, ...args);
        chrome.runtime.sendMessage = send;
        document.documentElement.dataset.save = 'held';
        document.addEventListener('finish-first', () => send(message, ...args), { once: true });
      };
    } });
  }, settings);
  const first = await start({ worker, page });
  await page.waitForTimeout(1600);
  return {
    first,
    held: () => expect(page.locator('html')).toHaveAttribute('data-save', 'held'),
    release: () => page.evaluate(() => document.dispatchEvent(new Event('finish-first'))),
  };
}

test('automatic end releases capture before the previous file finishes saving', async ({ extension }) => {
  const { worker, page, context } = extension;
  const { first, held, release } = await holdFirstSave(extension);
  await page.locator('video').evaluate(video => { video.loop = false; });
  await held();
  await expect.poll(async () => (await state(worker)).status).toBe('idle');
  await page.locator('video').evaluate(async video => { video.loop = true; await video.play(); });
  const second = await start(extension);
  expect(second.recordingId).not.toBe(first.recordingId);
  const opened = context.waitForEvent('page');
  await release();
  const result = await opened;
  await expect(result.locator('#download-current-button')).toBeEnabled();
  expect(new URL(result.url()).searchParams.get('id')).toBe(first.recordingId);
  expect(await state(worker)).toEqual(second);
  await page.keyboard.press('c');
});

test('failed result tab download neither steals focus nor retries on reload', async ({ extension }) => {
  const { worker, page, context } = extension;
  const { held, release } = await holdFirstSave(extension, { autoFocusResult: true, enableAutoDownloadRecording: true });
  await context.addInitScript(() => {
    if (location.pathname !== '/result/result.html') return;
    chrome.downloads.download = async () => {
      sessionStorage.setItem('attempts', String(Number(sessionStorage.getItem('attempts')) + 1));
      throw Error('Simulated download interruption');
    };
  });
  await page.keyboard.press('e');
  await held();
  const second = await start(extension);
  const opened = context.waitForEvent('page');
  await release();
  const result = await opened;
  await expect(result.locator('#result-loading')).toBeHidden();
  await expect.poll(() => result.evaluate(() => sessionStorage.getItem('attempts'))).toBe('1');
  expect(new URL(result.url()).searchParams.has('autoDownload')).toBe(false);
  expect(await worker.evaluate(async () => (await chrome.tabs.query({ active: true }))[0].url)).toBe(page.url());
  await result.reload();
  await expect(result.locator('#download-current-button')).toBeEnabled();
  expect(await result.evaluate(() => sessionStorage.getItem('attempts'))).toBe('1');
  expect(await state(worker)).toEqual(second);
  await page.keyboard.press('c');
});

test('an earlier pending final write keeps downloads in capture order', async ({ extension }, info) => {
  test.setTimeout(90_000);
  const { worker, page, context } = extension;
  const downloadPath = info.outputPath('downloads');
  await mkdir(downloadPath, { recursive: true });
  const session = await context.newCDPSession(page);
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  const downloads = () => worker.evaluate(() => chrome.downloads.search({ state: 'complete', orderBy: ['startTime'] }));
  const { first, held, release } = await holdFirstSave(extension, { enableAutoDownloadRecording: true });
  await page.keyboard.press('e');
  await held();
  const second = await start(extension);
  await page.waitForTimeout(1800);
  await page.keyboard.press('e');
  const tab = await context.newPage();
  await tab.goto('chrome-extension://' + new URL(worker.url()).host + '/popup/popup.html');
  const savedHash = id => tab.evaluate(async id => {
    const { getPartsByRecordingId } = await import('/shared/idb.js');
    const [part] = await getPartsByRecordingId(id);
    if (part) return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await part.blob.arrayBuffer())));
  }, id);
  await expect.poll(() => savedHash(second.recordingId)).toBeDefined();
  expect(await downloads()).toHaveLength(0);
  await release();
  await expect.poll(async () => (await downloads()).length, { timeout: 40_000 }).toBe(2);
  const files = await downloads();
  for (const [index, clip] of [first, second].entries()) {
    const bytes = await readFile(files[index].filename);
    expect(Array.from(createHash('sha256').update(bytes).digest())).toEqual(await savedHash(clip.recordingId));
  }
});
