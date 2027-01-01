import { test, expect, prepareVideo } from './fixtures.mjs';

test('full recording cancellation releases encoders without a stop callback', async ({ extension }) => {
  test.setTimeout(90000);
  const { page, worker, context } = extension;
  await prepareVideo(page, 1920, 1080);
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ url: 'https://chzzk.naver.com/extension-test' }))[0].id);
  const content = func => worker.evaluate(`(async () => {
    const [result] = await chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: (${String(func)}) });
    return result.result;
  })()`);
  await content(() => {
    const Recorder = MediaRecorder;
    const requestFrame = HTMLVideoElement.prototype.requestVideoFrameCallback;
    const cancelFrame = HTMLVideoElement.prototype.cancelVideoFrameCallback;
    const frameCallbacks = window.__recordingFrameCallbacks = new Set();
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      const id = requestFrame.call(this, (now, metadata) => {
        frameCallbacks.delete(id);
        callback(now, metadata);
      });
      frameCallbacks.add(id);
      return id;
    };
    HTMLVideoElement.prototype.cancelVideoFrameCallback = function (id) {
      frameCallbacks.delete(id);
      return cancelFrame.call(this, id);
    };
    window.__cancelledRecorders = [];
    window.__failNextStop = false;
    window.MediaRecorder = class extends Recorder {
      constructor(...args) {
        super(...args);
        __cancelledRecorders.push(this);
        // Model a busy browser that has not delivered the recording's stop callback.
        this.addEventListener('stop', event => event.stopImmediatePropagation(), { once: true });
      }
      stop() {
        if (__failNextStop) {
          __failNextStop = false;
          throw new DOMException('Encoder stop failed', 'InvalidStateError');
        }
        return super.stop();
      }
    };
  });
  for (let index = 0; index < 8; index++) {
    await page.keyboard.press('e');
    if (index % 2 === 0) await page.keyboard.press('c');
    await expect.poll(() => content(() => __cancelledRecorders.length), { timeout: 20000 }).toBe(index + 1);
    if (index % 2) {
      await page.waitForTimeout(1200); // Include encoders that have already saved a checkpoint.
      if (index === 7) await content(() => { __failNextStop = true; });
      await page.keyboard.press('c');
    }
    await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get('recordingState')).recordingState.status)).toBe('idle');
    await expect(page.locator('#crop-clip-chzzk-record-button')).toHaveAttribute('aria-busy', 'false');
    expect(await content(() => __recordingFrameCallbacks.size)).toBe(0);
    const retained = await content(() => __cancelledRecorders.map(recorder => ({
      state: recorder.state,
      data: recorder.ondataavailable !== null,
      error: recorder.onerror !== null,
      stop: recorder.onstop !== null,
      tracks: recorder.stream.getTracks().length,
    })));
    expect(retained).toEqual(Array(index + 1).fill({ state: 'inactive', data: false, error: false, stop: false, tracks: 0 }));
  }
  expect(context.pages().filter(target => target.url().includes('/result/result.html'))).toHaveLength(0);
});

test('high bitrate recording releases its worker after preparation cancellation, repeated cancellation and saving', async ({ extension }) => {
  test.setTimeout(90_000);
  const { page, worker, context } = extension;
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  const popup = await context.newPage();
  await popup.goto(`${base}/popup/popup.html`);
  await expect(popup.locator('#custom-video-bitrate-input')).toHaveValue('8');
  await popup.close();
  await page.bringToFront();
  await prepareVideo(page, 1920, 1080);
  await worker.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, videoBitsPerSecond: 16_000_000 } });
    const [tab] = await chrome.tabs.query({ url: 'https://chzzk.naver.com/extension-test' });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      const BrowserWorker = Worker;
      const live = new Set();
      const clocks = new Set();
      const reportClocks = () => {
        document.documentElement.dataset.playbackClocks = String(clocks.size);
      };
      reportClocks();
      window.AudioContext = class extends AudioContext {
        constructor(...args) {
          super(...args);
          clocks.add(this);
          reportClocks();
        }
        async close() {
          await super.close();
          clocks.delete(this);
          reportClocks();
        }
      };
      let created = 0;
      let chunks = 0;
      let discarded = 0;
      const report = () => {
        document.documentElement.dataset.discardedWorkers = String(discarded);
        document.documentElement.dataset.encoderWorkers = `${created}/${live.size}/${chunks}`;
      };
      window.Worker = class extends BrowserWorker {
        postMessage(message, ...args) {
          if (message.type === 'prepare') {
            created++;
            live.add(this);
            this.addEventListener('message', ({ data }) => {
              if (data.type === 'chunk') { chunks++; report(); }
              if (data.type === 'discarded') { discarded++; report(); }
            });
            report();
            if (created === 1) return; // Keep the first worker waiting for preparation until cancellation.
          }
          return super.postMessage(message, ...args);
        }
        terminate() {
          if (live.delete(this)) report();
          super.terminate();
        }
      };
    } });
  });
  const html = page.locator('html');
  const button = page.locator('#crop-clip-chzzk-record-button');
  await page.keyboard.press('e');
  await expect(html).toHaveAttribute('data-encoder-workers', '1/1/0');
  await page.keyboard.press('c');
  await expect(html).toHaveAttribute('data-encoder-workers', '1/0/0');
  await expect(html).toHaveAttribute('data-playback-clocks', '0');
  await expect(button).toHaveAttribute('aria-busy', 'false');
  for (let cycle = 2; cycle <= 5; cycle++) {
    await page.keyboard.press('e');
    await expect(button).toHaveAttribute('data-recording', '');
    await expect(button).toHaveAttribute('aria-busy', 'false');
    const chunkCount = async () => Number((await html.getAttribute('data-encoder-workers'))?.split('/')[2]);
    const before = await chunkCount();
    await expect.poll(chunkCount).toBeGreaterThan(before);
    await expect(html).toHaveAttribute('data-playback-clocks', '0');
    await page.keyboard.press('c');
    await expect(html).toHaveAttribute('data-encoder-workers', new RegExp(`^${cycle}/0/`));
    await expect(html).toHaveAttribute('data-discarded-workers', String(cycle - 1));
    await expect(button).toHaveAttribute('aria-busy', 'false');
  }
  expect(context.pages().filter(target => target.url().includes('/result/result.html'))).toHaveLength(0);
  await page.keyboard.press('e');
  await expect(button).toHaveAttribute('data-recording', '');
  await expect(button).toHaveAttribute('aria-busy', 'false');
  await page.waitForTimeout(1_500);
  const opened = context.waitForEvent('page');
  await page.keyboard.press('e');
  const result = await opened;
  await expect(html).toHaveAttribute('data-encoder-workers', /^6\/0\//);
  await expect(html).toHaveAttribute('data-discarded-workers', '4');
  await expect(html).toHaveAttribute('data-playback-clocks', '0');
  await expect(result.locator('#result-loading')).toBeHidden();
  await expect.poll(() => result.locator('#preview-video').evaluate(video => video.videoWidth)).toBe(1920);
});
