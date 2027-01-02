import { test as base, expect, chromium } from '@playwright/test';
import path from 'node:path';

export const test = base.extend({
  extension: async ({}, use, testInfo) => {
    const directory = path.resolve(process.env.CROPCLIP_TEST_EXTENSION_DIR || 'dist');
    const context = await chromium.launchPersistentContext('', {
      channel: process.env.CROPCLIP_TEST_BROWSER || 'chromium',
      headless: true,
      args: [`--load-extension=${directory}`, `--disable-extensions-except=${directory}`],
    });
    const errors = [];
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
    await context.addInitScript(() => {
      const live = new Set();
      window.testObjectUrls = live;
      const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = blob => { const url = create(blob); live.add(url); return url; };
      URL.revokeObjectURL = url => { live.delete(url); revoke(url); };
    });
    // A trace screencast competes with the recorder for frame delivery.
    await context.tracing.start({ screenshots: process.env.CROPCLIP_TRACE_SCREENSHOTS === '1', snapshots: true });
    try {
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
      const page = await context.newPage();
      await page.route('https://chzzk.naver.com/**', route => route.fulfill({
        contentType: 'text/html',
        body: `<body style="margin:0;height:2000px">
          <div class="chzzk_player" style="width:800px;height:400px">
            <video style="width:800px;height:400px;display:block"></video>
            <div class="pzp-pc__bottom"><div class="pzp-pc__bottom-buttons-right"><button class="pzp-button">Native</button></div></div>
          </div><input aria-label="chat">
        </body>`,
      }));
      await page.goto('https://chzzk.naver.com/extension-test');
      await expect(page.locator('#crop-clip-chzzk-tool-button')).toBeAttached();
      await worker.evaluate(() => chrome.storage.local.set({ settings: { enableShortcuts: true, enableFullRecordButton: true } }));
      await expect(page.locator('#crop-clip-chzzk-record-button')).toBeVisible();
      await use({ context, worker, page });
      expect(errors, 'uncaught extension/page exceptions').toEqual([]);
    } finally {
      if (testInfo.status !== testInfo.expectedStatus) {
        const trace = testInfo.outputPath('trace.zip');
        await context.tracing.stop({ path: trace });
        await testInfo.attach('trace', { path: trace, contentType: 'application/zip' });
      } else await context.tracing.stop();
      await context.close();
    }
  },
});

export { expect };

// Keep the first three recording starts clear of the player's loop boundary.
export const PROFILE_SOURCE_SECONDS = 30;
export const PROFILE_SOURCE_PATH = path.resolve(`node_modules/.cache/cropclip-profile-source-${PROFILE_SOURCE_SECONDS}s.webm`);

export async function expectResultResourcesReleased(page, urlCount) {
  await expect.poll(() => page.workers().length, { message: 'conversion workers must terminate after each job' }).toBe(0);
  await expect(page.locator('video')).toHaveCount(1); // Only the visible preview remains.
  await expect.poll(() => page.evaluate(() => window.testObjectUrls.size), { message: 'temporary media/download URLs must be revoked' }).toBe(urlCount);
}

export async function prepareVideo(page, width = 640, height = 360, durationMs = 3000, mseMimeType, { live = false } = {}) {
  await page.getByRole('button', { name: 'Native', exact: true }).click();
  await page.evaluate(async ({ width, height, durationMs, mseMimeType, live }) => {
    await VideoEncoder.isConfigSupported({ codec: 'vp8', width, height, hardwareAcceleration: 'prefer-hardware' });
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    let painting = true;
    const paint = () => {
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = `hsl(${performance.now() / 20 % 360} 90% 50%)`;
      ctx.fillRect(0, 0, width, height);
      for (const [index, color] of ['#ff0000', '#00ff00', '#0000ff', '#ffff00'].entries()) {
        ctx.fillStyle = color;
        ctx.fillRect(index % 2 * width / 2, Math.floor(index / 2) * height / 2 + 16, width / 2, height / 2 - 16);
      }
      if (painting) requestAnimationFrame(paint);
    };
    paint();
    const audio = new AudioContext();
    await audio.resume();
    const oscillator = audio.createOscillator();
    const destination = audio.createMediaStreamDestination();
    oscillator.connect(destination); oscillator.start();
    const stream = canvas.captureStream(30);
    stream.addTrack(destination.stream.getAudioTracks()[0]);
    const chunks = [];
    const recorder = new MediaRecorder(stream, { mimeType: mseMimeType ?? 'video/webm;codecs=vp8,opus' });
    recorder.ondataavailable = event => chunks.push(event.data);
    const stopped = new Promise(resolve => { recorder.onstop = resolve; });
    recorder.start();
    await new Promise(resolve => setTimeout(resolve, durationMs));
    recorder.stop();
    await stopped;
    painting = false;
    stream.getTracks().forEach(track => track.stop());
    oscillator.stop();
    await audio.close();
    const video = document.querySelector('video');
    const blob = new Blob(chunks, { type: recorder.mimeType });
    if (mseMimeType) {
      const source = window.testMediaSource = new MediaSource();
      const opened = new Promise(resolve => source.addEventListener('sourceopen', resolve, { once: true }));
      video.src = URL.createObjectURL(source);
      await opened;
      const buffer = source.addSourceBuffer(mseMimeType);
      const appended = new Promise((resolve, reject) => {
        buffer.addEventListener('updateend', resolve, { once: true });
        buffer.addEventListener('error', () => reject(new Error('MSE fixture could not append the recorded source')), { once: true });
      });
      buffer.appendBuffer(await blob.arrayBuffer());
      await appended;
      if (live) source.duration = Infinity;
      else source.endOfStream();
    } else {
      video.src = URL.createObjectURL(blob);
    }
    video.loop = true;
    await video.play().catch(error => { throw new Error(`${error.message}; source ${recorder.mimeType}, ${chunks.map(chunk => chunk.size)}`); });
  }, { width, height, durationMs, mseMimeType, live });
}

export async function makeContinuitySource(context, worker, duration = 45, videoFilter = 'testsrc2=size=320x180:rate=30', bt709 = false) {
  const generator = await context.newPage();
  await generator.goto(`chrome-extension://${new URL(worker.url()).host}/result/result.html`);
  try { return await generator.evaluate(async ({ duration, videoFilter, bt709 }) => {
    const { loadFfmpeg, releaseFfmpeg } = await import('/result/ffmpeg.js');
    const ffmpeg = await loadFfmpeg(() => {});
    try {
      const code = await ffmpeg.exec(['-f', 'lavfi', '-i', videoFilter,
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', String(duration),
        '-c:v', 'libx264', '-preset', 'ultrafast', ...(bt709 ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : []),
        '-c:a', 'aac', '-movflags', '+faststart', 'source.mp4']);
      if (code !== 0) throw new Error('Continuity fixture encoding failed');
      const bytes = await ffmpeg.readFile('source.mp4');
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      return btoa(binary);
    } finally { await releaseFfmpeg(); }
  }, { duration, videoFilter, bt709 }); } finally { await generator.close(); }
}

export async function playContinuitySource(page, source) {
  await page.getByRole('button', { name: 'Native', exact: true }).click();
  const video = page.locator('video');
  await video.evaluate(async (element, encoded) => {
    const bytes = Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0));
    element.src = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
    element.loop = true;
    await element.play();
  }, source);
  return video;
}

export async function interceptDownloads(page) {
  await page.evaluate(() => {
    window.testDownloads = [];
    HTMLAnchorElement.prototype.click = function () {
      window.testDownloads.push(fetch(this.href).then(response => response.blob()));
    };
  });
}

export async function decodeDownloads(page, maxDuration = Number.MAX_VALUE) {
  return page.evaluate(async maxDuration => {
    const blobs = await Promise.all(window.testDownloads.splice(0));
    return Promise.all(blobs.map(async blob => {
      const video = document.createElement('video');
      video.muted = true;
      const url = URL.createObjectURL(blob);
      video.src = url;
      try {
        await new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = () => reject(new Error('Split output cannot decode')); });
        return blob.size > 0 && video.videoWidth > 0 && video.duration > 0 && video.duration < maxDuration;
      } finally { video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url); }
    }));
  }, maxDuration);
}
