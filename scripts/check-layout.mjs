import { computeDirectLayout, scaleLayout } from "../dist/content/crop_layout.js";
import { normalizeRegion } from "../dist/shared/normalize.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

const sourceText = fs.readFileSync(new URL("../src/content/region_selector.ts", import.meta.url), "utf8");
const controllerText = fs.readFileSync(new URL("../src/content/recording_controller.ts", import.meta.url), "utf8");
const contentStyleText = fs.readFileSync(new URL("../src/content/region_selector.css", import.meta.url), "utf8");
const sourceFile = ts.createSourceFile("region_selector.ts", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const serviceWorkerText = fs.readFileSync(new URL("../src/background/service_worker.ts", import.meta.url), "utf8");
const serviceWorkerFile = ts.createSourceFile("service_worker.ts", serviceWorkerText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const resultText = ["result.ts", "downloads.ts"].map(name => fs.readFileSync(new URL(`../src/result/${name}`, import.meta.url), "utf8")).join("\n");
const settingsText = fs.readFileSync(new URL("../src/shared/types.ts", import.meta.url), "utf8");
const messagesText = fs.readFileSync(new URL("../src/shared/messages.ts", import.meta.url), "utf8");
const idbText = fs.readFileSync(new URL("../src/shared/idb.ts", import.meta.url), "utf8");
const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const playerScript = manifest.content_scripts.find(script => script.js.includes("content/region_selector.js"));
assert.equal(playerScript.exclude_matches, undefined);
assert.deepEqual(playerScript.css, ["content/region_selector.css"]);
const codecScript = manifest.content_scripts.find(script => script.js.includes("content/playback_codec.js"));
assert.equal(codecScript.run_at, "document_start");
assert.equal(codecScript.world, "MAIN");
assert.match(contentStyleText, /#crop-clip-overlay/);
assert.match(contentStyleText, /\.crop-clip-border/);
assert.match(contentStyleText, /outline: var\(--crop-clip-border-width\)/);
assert.match(contentStyleText, /width: var\(--crop-clip-magnifier-width\)/);
assert.match(sourceText, /setProperty\("--crop-clip-border-width", `\$\{BORDER_WIDTH\}px`\)/);
assert.match(sourceText, /setProperty\("--crop-clip-magnifier-width", `\$\{RESIZE_MAGNIFIER_WIDTH\}px`\)/);
assert.doesNotMatch(contentStyleText, /\$\{/);
assert.match(sourceText, /document\.getElementById\("crop-clip-style"\)\?\.remove\(\)/);
assert.match(sourceText, /function suspendPlayerTools\(\)/);
assert.match(sourceText, /currententrychange/);
assert.match(sourceText, /chzzkToolObserver\.observe\(controlsRoot, \{ childList: true, subtree: true \}\)/);
assert.match(sourceText, /chzzkToolObserver\.observe\(ancestor, \{ childList: true \}\)/);
assert.doesNotMatch(sourceText, /chzzkToolObserver\.observe\(observerRoot/);
assert.match(sourceText, /button\.dataset\.cropClipContent === contentKey/);
assert.doesNotMatch(sourceText, /mutationTouchesChzzkPlayer/);
assert.doesNotMatch(sourceText, /setInterval\(updateRecordButton/);
assert.doesNotMatch(sourceText, /setInterval\(\(\) => requestChzzkToolSync/);
assert.doesNotMatch(sourceText, /chzzkToolObserver\.observe\(document\.body/);
assert.match(sourceText, /CHZZK_TOOL_DISCOVERY_INTERVAL_MS/);
assert.doesNotMatch(sourceText, /regionLayoutTimerId/);
assert.match(sourceText, /new ResizeObserver\(requestRegionLayoutSync\)/);
assert.doesNotMatch(sourceText, /function ensureStyle\(/);
assert.match(serviceWorkerText, /chrome\.scripting\.insertCSS\([\s\S]*?content\/region_selector\.css/);
assert.match(sourceText, /applyBorderGeometry\(border, region, renderedRect\)/);
assert.match(sourceText, /const bounds = selectionBounds;/);
assert.match(controllerText, /getContext\("2d", \{ alpha: false, desynchronized: !preferSoftware \}\)/);
assert.match(controllerText, /new OffscreenCanvas\(output\.width, output\.height\)/);
assert.match(controllerText, /canvas\.captureStream\(manualCanvasCapture \? 0 : frameRate\)/);
const capturePosition = controllerText.indexOf("const canvasStream = frameCapture?.stream ?? captureCanvas();");
const firstPaintPosition = controllerText.indexOf("paintPlacements(layout.placements);");
assert.ok(capturePosition >= 0 && firstPaintPosition > capturePosition, 'create the capture before painting its first frame');
assert.match(controllerText, /canvasTrack\?\.requestFrame\(\);\s+paintCanvas\(placements\);/);
assert.doesNotMatch(controllerText, /document\.documentElement\.appendChild\(canvas\)/);
assert.doesNotMatch(sourceText, /overlayObserver\.observe\(document\.documentElement, \{ childList: true, subtree: true \}\)/);
assert.match(sourceText, /window\.addEventListener\("scroll", requestRegionLayoutSync, \{ capture: true, passive: true \}\)/);
assert.doesNotMatch(sourceText, /window\.addEventListener\("scroll", \(\) => syncRegionLayoutGeometry/);
assert.match(sourceText, /function bindDirectPlayerActivation\(/);
assert.doesNotMatch(sourceText, /function bindDirectPlayer(?:Screenshot|Tool|Record|Cancel)Activation\(/);
assert.match(sourceText, /video\.readyState >= HTMLMediaElement\.HAVE_CURRENT_DATA/);
assert.doesNotMatch(sourceText, /visibleArea === 0/);
assert.match(serviceWorkerText, /RESULT_TAB_RETRY_ALARM = "open-recording-result"/);
assert.match(serviceWorkerText, /if \(state\.recordingState\.status === RECORDING_STATUS\.completed\)[\s\S]*?ensureCompletedRecordingResult/);
assert.match(serviceWorkerText, /checkpointStores = new Map<string, Promise<void>>\(\)/);
assert.match(serviceWorkerText, /recordingTerminalOperations = new Map<string, Promise<void>>\(\)/);
assert.match(serviceWorkerText, /RECOVERY_FINALIZE_ATTEMPTS = 3/);
assert.match(serviceWorkerText, /runRecordingTerminalOperation\(recordingId, \(\) => finalizeRecordingFromChunksUnlocked/);
assert.match(serviceWorkerText, /await checkpointStores\.get\(recordingId\)/);
assert.match(serviceWorkerText, /async function recoverRecording\(recordingId: string, endedAt: number\): Promise<boolean>/);
assert.match(serviceWorkerText, /state\.status === RECORDING_STATUS\.completed && state\.recordingId === recordingId/);
assert.match(serviceWorkerText, /previousState\.status === RECORDING_STATUS\.completed && previousState\.recordingId === recording\.id/);
assert.match(serviceWorkerText, /finishResultAfterTabExit\(tabId\)/);
assert.match(serviceWorkerText, /state\.status === RECORDING_STATUS\.completed\) \{\s*await ensureCompletedRecordingResult/);
assert.match(serviceWorkerText, /chunk\.index !== index \+ 1/);
assert.match(serviceWorkerText, /chunks\.at\(-1\)\?\.completesBlob === false/);
assert.match(controllerText, /function readBlobAsDataUrl\(/);
assert.match(controllerText, /if \(event\.data\.size <= 0 \|\| session\.cancelRequested\)/);
assert.match(controllerText, /if \(session\.cancelRequested\) \{\s*return;\s*\}\s*const dataUrl = await readBlobAsDataUrl/);
assert.match(messagesText, /dataUrl: string/);
assert.doesNotMatch(serviceWorkerText, /message\.chunk\.objectUrl/);
assert.match(resultText, /function startDeletionKeepalive\(\)/);
assert.match(resultText, /window\.addEventListener\("pageshow"/);
assert.doesNotMatch(resultText, /createDurationSplitWithRecorder/);
assert.match(resultText, /function getSplitPresetValue\(/);
assert.match(resultText, /querySelectorAll<HTMLButtonElement>\("\[data-split-mode\]"\)/);
assert.match(resultText, /빠른 변환을 지원하지 않아 실시간으로 처리 중입니다/);
assert.match(settingsText, /enableAutoDownloadRecording: false/);
assert.match(settingsText, /enableAutoDownloadSplit: false/);
assert.match(settingsText, /const DEFAULT_VIDEO_BITS_PER_SECOND = 8_000_000/);
assert.match(serviceWorkerText, /autoDownload=1/);
assert.match(serviceWorkerText, /active: !capturing && \(settings\.autoFocusResult \|\| manualResult\)/);
assert.match(messagesText, /AUTO_DOWNLOAD_HANDLED/);
assert.ok(manifest.permissions.includes("downloads"));
assert.match(resultText, /function waitForDownloadCompletion\(/);
assert.match(resultText, /clearAutomaticResultActions\(\);\s*const automaticSplit = await tryAutomaticSplit\(autoSplitSettings\);[\s\S]*?await previewAfterDownloadRequest\(downloadSourcesAndConfirm\(parts\.map\(getRecordingDownload\)\)\);[\s\S]*?await markAutoDownloadHandled\(\);[\s\S]*?if \(!showResult\) \{[\s\S]*?if \(latestSettings\?\.autoFocusResult === false\) \{\s*window\.close\(\)/);
assert.match(resultText, /let restoreSourceTabOnClose = showResult/);
assert.match(resultText, /function restoreSourceTab\(\): void \{\s*if \(!restoreSourceTabOnClose \|\| !resultTab\?\.active\) \{\s*return;/);
assert.match(resultText, /if \(autoDownloadRecording && parts\.length === 0\) \{\s*throw new ResultError/);
assert.match(resultText, /async function revealAutoDownloadFailure\(\): Promise<void>/);
assert.match(resultText, /restoreSourceTabOnClose = true/);
assert.match(resultText, /if \(response\?\.ok\) \{\s*allowRecordingDeletion = true;/);
assert.match(resultText, /await markAutoDownloadHandled\(\);\s*if \(allowRecordingDeletion\) startDeletionKeepalive\(\)/);
assert.doesNotMatch(resultText, /chrome\.tabs\.update\(tab\.id, \{ active: true \}/, "a delayed result must not switch tabs during a new recording");
assert.match(resultText, /elements\.gapRepairNotice\.hidden = !parts\.some\(part => part\.originalBlob\)/);
assert.match(resultText, /await downloadSourcesAndConfirm\(getBeforeRepairDownloads\(\)\)/);
assert.match(resultText, /if \(allowRecordingDeletion\) \{\s*void scheduleRecordingDeletion\(\)/);
assert.match(resultText, /if \(enableAutoDownloadSplit\) await downloadSplitFiles\(\)/);
assert.match(resultText, /if \(autoDownloadRecording \|\| settings\.enableAutoDownloadSplit\) \{[^}]*await previewAfterDownloadRequest\(downloadSplitFiles\(\)\)/);
assert.doesNotMatch(messagesText, /CANCEL_RECORDING_DELETION/);
const idbFile = ts.createSourceFile("idb.ts", idbText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const deletionCursor = idbFile.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "deleteRecordsByRecordingId");
assert.ok(deletionCursor);
assert.match(deletionCursor.getText(idbFile), /\.openKeyCursor\(IDBKeyRange\.only\(recordingId\)\)/);

const resultHtml = fs.readFileSync(new URL("../src/result/result.html", import.meta.url), "utf8");
assert.match(resultHtml, /data-split-count="3"[^>]*>3분할<\/button>/);
assert.match(resultHtml, /data-split-count="4"[^>]*>4분할<\/button>/);
assert.doesNotMatch(resultHtml, /data-split-mode="duration" data-split-value="(?:25|40)"/);
const resultFile = ts.createSourceFile("result.ts", resultText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const splitFunction = resultFile.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "createDurationSplitWithFfmpeg");
let splitArgs;
function findSplitExec(node) {
  if (ts.isCallExpression(node) && node.expression.getText(resultFile) === "ffmpeg.exec"
    && node.arguments[0].getText(resultFile).includes('"-segment_format"')) {
    splitArgs = node.arguments[0].getText(resultFile);
  }
  ts.forEachChild(node, findSplitExec);
}
findSplitExec(splitFunction);
const buildSplitArgs = new Function("outputFormat", `
  const range = undefined, inputName = "input.webm", segmentListName = "output.csv", segmentSeconds = 3;
  const boundaries = "3,6", selectedDuration = 9.008, TIME_STEP_SECONDS = 0.1;
  const pattern = "output%03d." + outputFormat, RECORDING_FORMAT = { webm: "webm", mp4: "mp4" };
  return ${splitArgs};
`);
const webmSplitArgs = buildSplitArgs("webm");
assert.equal(webmSplitArgs[webmSplitArgs.indexOf("-segment_format") + 1], "webm");
assert.equal(webmSplitArgs[webmSplitArgs.indexOf("-segment_times") + 1], "3,6", "metadata tails must stay in the final segment");
assert.equal(webmSplitArgs[webmSplitArgs.indexOf("-force_key_frames") + 1], "expr:gte(t,n_forced*3)", "each WebM split must start at a keyframe at or after its boundary");
const presetCode = resultFile.statements
  .filter((node) => ts.isFunctionDeclaration(node) && ["getSplitPresetValue", "updateSplitPresetButtons", "updateSplitEstimate", "getSizeSplitInterval", "formatSecondsLabel", "formatTimeInput", "formatPreciseDuration", "roundTrimTime"].includes(node.name?.text))
  .map((node) => node.getText(resultFile)).join("\n");
const timeRangeCode = ts.transpileModule(fs.readFileSync(new URL("../src/shared/time_range.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const timeRange = await import(`data:text/javascript;base64,${Buffer.from(timeRangeCode).toString("base64")}`);
const { getExpectedSplitCount, getSplitIntervalForCount } = timeRange;
const presetRuntime = ts.transpileModule(presetCode, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const presetButtons = [3, 4].map((count) => ({
  dataset: { splitMode: "duration", splitCount: String(count) },
  setAttribute(name, value) { this[name] = value; },
}));
const presetElements = { splitModeSelect: { value: "duration" }, splitValueInput: { value: "", max: "" }, splitPresetButtons: presetButtons, splitEstimate: { textContent: "", hidden: true } };
let presetRange = { start: 0, end: 0 };
const presetFunctions = new Function("elements", "getSelectedTimeRange", "timeRange", `
  const { getExpectedSplitCount, getSplitIntervalForCount, floorTimeToStep, estimateRangeSize, formatRecordingSize, megabytesToBytes } = timeRange;
  const getFullSourceDuration = () => 180;
  const TIME_STEP_SECONDS = 0.1, TIME_DECIMAL_PLACES = 1, parts = [{ size: 180_000_000 }], workBusy = false;
  const SECONDS_PER_MINUTE = 60, TIME_STEPS_PER_MINUTE = 600, TIME_STEPS_PER_HOUR = 36000;
  ${presetRuntime}
  return { getSplitPresetValue, updateSplitPresetButtons };
`)(presetElements, () => presetRange, timeRange);
for (const [start, end, expectedValues] of [[0, 120, [40, 30]], [10, 20, [3.4, 2.5]], [10, 18.7, [2.9, 2.2]], [4.2, 5.4, [0.4, 0.3]]]) {
  presetRange = { start, end };
  presetElements.splitValueInput.max = String(end - start);
  for (const [index, button] of presetButtons.entries()) {
    const value = presetFunctions.getSplitPresetValue(button);
    assert.equal(value, expectedValues[index]);
    assert.equal(getExpectedSplitCount(end - start, value), Number(button.dataset.splitCount));
    presetElements.splitValueInput.value = String(value);
    presetFunctions.updateSplitPresetButtons();
    assert.equal(button.disabled, false);
    assert.equal(button["aria-pressed"], "true");
  }
}
presetRange = { start: 0, end: 0.9 };
presetElements.splitValueInput.max = "0.9";
presetElements.splitValueInput.value = "0.3";
presetFunctions.updateSplitPresetButtons();
assert.equal(presetButtons[0].disabled, false);
assert.equal(presetButtons[1].disabled, false);
assert.equal(presetButtons[1]["aria-pressed"], "false");
presetElements.splitValueInput.value = String(presetFunctions.getSplitPresetValue(presetButtons[1]));
presetFunctions.updateSplitPresetButtons();
assert.equal(presetButtons[1]["aria-pressed"], "true");
assert.equal(presetFunctions.getSplitPresetValue({ dataset: { splitValue: "40" } }), 40);

presetRange = { start: 10, end: 20 };
presetElements.splitValueInput.value = String(presetFunctions.getSplitPresetValue(presetButtons[0]));
presetFunctions.updateSplitPresetButtons();
assert.equal(presetElements.splitEstimate.hidden, false);
assert.equal(presetElements.splitEstimate.textContent, "예상 3개 · 파일당 약 3.4초 / 약 3.4 MB · 마지막 약 3.2초 / 약 3.2 MB");
presetElements.splitValueInput.value = String(presetFunctions.getSplitPresetValue(presetButtons[1]));
presetFunctions.updateSplitPresetButtons();
assert.equal(presetElements.splitEstimate.textContent, "예상 4개 · 파일당 약 2.5초 / 약 2.5 MB");
presetRange = { start: 10, end: 19 };
presetFunctions.updateSplitPresetButtons();
assert.equal(presetElements.splitEstimate.textContent, "예상 4개 · 파일당 약 2.5초 / 약 2.5 MB · 마지막 약 1.5초 / 약 1.5 MB");
presetRange = { start: 0, end: 180 };
presetElements.splitValueInput.value = "60";
presetFunctions.updateSplitPresetButtons();
assert.equal(presetElements.splitEstimate.textContent, "예상 3개 · 파일당 약 1:00 / 약 60 MB");
presetElements.splitModeSelect.value = "size";
presetElements.splitValueInput.value = "40";
presetFunctions.updateSplitPresetButtons();
assert.equal(presetElements.splitEstimate.textContent, "예상 5개 · 파일당 약 40.0초 / 약 40 MB · 마지막 약 20.0초 / 약 20 MB");
for (const [mode, value] of [["size", "180"], ["duration", ""], ["duration", "NaN"], ["duration", "180"], ["duration", "200"]]) {
  presetElements.splitModeSelect.value = mode;
  presetElements.splitValueInput.value = value;
  presetFunctions.updateSplitPresetButtons();
  assert.equal(presetElements.splitEstimate.hidden, true);
  assert.equal(presetElements.splitEstimate.textContent, "");
}

const functionNames = new Set([
  "computeResizedEdges",
  "getResizeFocusPoint",
  "getStreamerNameFromTitle",
  "getRecordingFilename",
  "getFinalRecordingEndedAt",
  "decodeRecordingDataUrl",
  "getRecordingChunkSliceRanges",
  "runRecordingTerminalOperation",
  "regionEdges",
  "clamp",
  "applyBorderGeometry",
  "resolveRegionToViewport",
  "buildRegionSelection",
  "getVideoSelectionRect",
  "clampRegionToRect",
  "syncRegionLayoutGeometry",
  "startRegionLayoutWatch",
  "stopRegionLayoutWatch",
  "getRenderedVideoRect",
  "computeDirectCrop",
]);
const selectedStatements = [];
function collectStatements(node, file) {
  if (ts.isFunctionDeclaration(node) && node.name && functionNames.has(node.name.text)) {
    selectedStatements.push(node.getText(file));
    return;
  }
  ts.forEachChild(node, (child) => collectStatements(child, file));
}
collectStatements(sourceFile, sourceFile);
const controllerFile = ts.createSourceFile("recording_controller.ts", controllerText, ts.ScriptTarget.Latest, true);
collectStatements(controllerFile, controllerFile);
collectStatements(serviceWorkerFile, serviceWorkerFile);
collectStatements(resultFile, resultFile);
const statements = selectedStatements.join("\n");
class TestRect {
  constructor(x, y, width, height) {
    Object.assign(this, { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height });
  }
}
const geometry = new Function('DOMRect', 'getComputedStyle', `
  ${ts.transpile(statements, { target: ts.ScriptTarget.ES2022 })}
  return { getRenderedVideoRect, computeDirectCrop };
`)(TestRect, video => ({ objectFit: video.fit, objectPosition: video.position }));
for (const [fit, vw, vh, ew, eh, expected] of [
  ['contain', 640, 360, 400, 400, [400, 225]],
  ['cover', 640, 360, 400, 400, [400 * 640 / 360, 400]],
  ['cover', 360, 640, 400, 200, [400, 400 * 640 / 360]],
  ['none', 640, 360, 400, 400, [640, 360]],
  ['scale-down', 160, 90, 400, 400, [160, 90]],
  ['scale-down', 640, 360, 400, 400, [400, 225]],
  ['fill', 640, 360, 400, 400, [400, 400]],
]) {
  const video = { fit, videoWidth: vw, videoHeight: vh, getBoundingClientRect: () => new TestRect(100, 50, ew, eh) };
  const { rect } = geometry.getRenderedVideoRect(video);
  assert.ok(Math.abs(rect.width - expected[0]) < 1e-6 && Math.abs(rect.height - expected[1]) < 1e-6, `${fit} must match the displayed video scale`);
  const crop = geometry.computeDirectCrop({ x: 100 + ew / 2, y: 50 + eh / 2, width: 50, height: 50 }, video);
  assert.equal(crop.x, vw / 2);
  assert.equal(crop.y, vh / 2);
}
const positionedVideo = { fit: 'cover', position: '100% 12px', videoWidth: 640, videoHeight: 360,
  getBoundingClientRect: () => new TestRect(100, 50, 400, 400) };
const positioned = geometry.getRenderedVideoRect(positionedVideo).rect;
assert.ok(Math.abs(positioned.right - 500) < 1e-6);
assert.equal(positioned.top, 62);
const positionedCrop = geometry.computeDirectCrop({ x: 100, y: 62, width: 50, height: 50 }, positionedVideo);
assert.deepEqual(positionedCrop, { x: 280, y: 0, width: 45, height: 45 });
const observed = [], disconnected = [];
const replacement = { closest: () => null };
const layoutWatch = new Function('replacement', 'observed', 'disconnected', `
  let regionLayoutVideo = {}, regionLayoutObserver = { disconnect() { disconnected.push('old'); } }, regionLayoutSyncFrame = 7;
  let currentRegions = [{}];
  const currentBorders = new Map(), SCREENSHOT_STACK_ID = 'stack';
  const window = { cancelAnimationFrame() {} }, document = { getElementById: () => null };
  const findPrimaryVideoElement = () => replacement, getVideoRenderedViewportRect = () => null, requestRegionLayoutSync = () => {};
  class ResizeObserver { observe(video) { observed.push(video); } disconnect() { disconnected.push('new'); } }
  ${ts.transpile(statements, { target: ts.ScriptTarget.ES2022 })}
  return { sync: syncRegionLayoutGeometry, clear() { currentRegions = []; syncRegionLayoutGeometry(); } };
`)(replacement, observed, disconnected);
layoutWatch.sync();
assert.deepEqual(observed, [replacement], 'after replacing a video, observe its future size changes');
assert.deepEqual(disconnected, ['old'], 'release the removed video observer');
layoutWatch.sync();
assert.equal(observed.length, 1, 'unchanged players must not create duplicate observers');
layoutWatch.clear();
assert.deepEqual(disconnected, ['old', 'new'], 'clearing regions releases the replacement observer');
let displayedVideo = null;
const applyBorder = new Function("window", "DOMRect", "findPrimaryVideoElement", ts.transpile(`${statements}\nreturn applyBorderGeometry;`, { target: ts.ScriptTarget.ES2022 }))({ innerWidth: 1000, innerHeight: 700 }, TestRect, () => displayedVideo);
const border = { style: {} };
const selection = { x: 100, y: 100, width: 400, height: 200, videoRelative: { x: 0.125, y: 0.25, width: 0.5, height: 0.5 } };
for (const [left, top, width, height, expected] of [
  [0, 0, 800, 400, [100, 100, 400, 200]],
  [0, -200, 800, 400, [100, 0, 400, 100]],
  [-300, 0, 800, 400, [0, 100, 200, 200]],
  [800, 550, 320, 180, [840, 595, 160, 90]],
  [900, 600, 320, 180, [940, 645, 60, 55]],
]) {
  applyBorder(border, selection, new TestRect(left, top, width, height));
  assert.equal(border.style.display, '');
  assert.deepEqual(['left', 'top', 'width', 'height'].map(key => parseFloat(border.style[key])), expected, 'scrolling and mini-player placement must only show the visible intersection');
}
applyBorder(border, selection, new TestRect(0, -500, 800, 400));
assert.equal(border.style.display, 'none');
applyBorder(border, selection, null);
assert.equal(border.style.display, 'none', 'a temporarily detached player must not leave a stale border');
applyBorder(border, selection, new TestRect(0, 0, 800, 400));
assert.equal(border.style.display, '', 'reattaching the player must restore the border');
displayedVideo = { getBoundingClientRect: () => new TestRect(300, 100, 200, 200) };
applyBorder(border, { x: 200, y: 100, width: 400, height: 200, videoRelative: { x: 0, y: 0, width: 1, height: 1 } }, new TestRect(200, 100, 400, 200));
assert.deepEqual(['left', 'top', 'width', 'height'].map(key => parseFloat(border.style[key])), [300, 100, 200, 200], 'cover overflow must not draw a selection outside the player');
const runtime = ts.transpileModule(`const recordingTerminalOperations = new Map();\nconst RECORDING_STATUS = { idle: "idle", recording: "recording", completed: "completed", error: "error" };\nconst MILLISECONDS_PER_SECOND = 1_000;\nconst SECONDS_PER_MINUTE = 60;\nconst SECONDS_PER_HOUR = 3_600;\n${statements}\nreturn { computeResizedEdges, getResizeFocusPoint, getStreamerNameFromTitle, getRecordingFilename, getFinalRecordingEndedAt, decodeRecordingDataUrl, getRecordingChunkSliceRanges, runRecordingTerminalOperation };`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const { computeResizedEdges, getResizeFocusPoint, getStreamerNameFromTitle, getRecordingFilename, getFinalRecordingEndedAt, decodeRecordingDataUrl, getRecordingChunkSliceRanges, runRecordingTerminalOperation } = new Function(runtime)();

assert.equal(getStreamerNameFromTitle("치지직 게임 - CHZZK"), "치지직 게임");
assert.equal(getStreamerNameFromTitle("치지직 스포츠 - CHZZK"), "치지직 스포츠");
assert.equal(getStreamerNameFromTitle("치지직 배구 중계 - CHZZK"), "치지직 배구 중계");
assert.equal(getStreamerNameFromTitle("치지직 - CHZZK"), "치지직");
assert.equal(getStreamerNameFromTitle("Streamer | CHZZK"), "Streamer");
assert.equal(getRecordingFilename("streamer_20260717_120000_45s.webm", 42.4), "streamer_20260717_120000_42s.webm");
assert.equal(getRecordingFilename("streamer_20260717_120000.webm", 65), "streamer_20260717_120000_1m05s.webm");
assert.equal(getRecordingFilename("streamer_20260717_120000.mp4", 3723), "streamer_20260717_120000_1h02m03s.mp4");
assert.equal(getRecordingFilename("streamer_20260717_120000_45s.webm", Infinity), "streamer_20260717_120000.webm");
assert.equal(getRecordingFilename("motion.webm", 33), "motion.webm");
assert.equal(getFinalRecordingEndedAt(1_000, 10_000, 10_100), 10_000);
assert.equal(getFinalRecordingEndedAt(1_000, 60_000, 10_000), 10_000);
assert.equal(getFinalRecordingEndedAt(1_000, 10_000), 10_000);
const decodedCheckpoint = decodeRecordingDataUrl("data:video/webm;codecs=vp8,opus;base64,AQID", "video/webm;codecs=vp8,opus");
assert.equal(decodedCheckpoint.type, "video/webm;codecs=vp8,opus");
assert.equal(decodedCheckpoint.size, 3);
const largeRecordingSize = 70 * 1024 * 1024;
const safeMessageBlobSize = 8 * 1024 * 1024;
const chunkSliceRanges = getRecordingChunkSliceRanges(largeRecordingSize, safeMessageBlobSize);
assert.equal(chunkSliceRanges.length, 9);
assert.equal(chunkSliceRanges[0].start, 0);
assert.equal(chunkSliceRanges.at(-1).end, largeRecordingSize);
assert.ok(chunkSliceRanges.every(({ start, end }) => end - start <= safeMessageBlobSize));
assert.ok(chunkSliceRanges.every(({ start, end }, index) => start === (chunkSliceRanges[index - 1]?.end ?? 0)));
let releaseFirstTerminalOperation;
const terminalOrder = [];
const firstTerminalOperation = runRecordingTerminalOperation("same-recording", async () => {
  terminalOrder.push("first-start");
  await new Promise((resolve) => {
    releaseFirstTerminalOperation = resolve;
  });
  terminalOrder.push("first-end");
  return 1;
});
const secondTerminalOperation = runRecordingTerminalOperation("same-recording", async () => {
  terminalOrder.push("second");
  return 2;
});
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(terminalOrder, ["first-start"]);
releaseFirstTerminalOperation();
assert.deepEqual(await Promise.all([firstTerminalOperation, secondTerminalOperation]), [1, 2]);
assert.deepEqual(terminalOrder, ["first-start", "first-end", "second"]);
const minimalRegion = { x: 10, y: 20, width: 300, height: 200 };
assert.deepEqual(normalizeRegion(minimalRegion), minimalRegion);
assert.deepEqual(normalizeRegion({ ...minimalRegion, viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 2, selectedAt: 1_000 }), minimalRegion);
assert.equal(normalizeRegion({ ...minimalRegion, width: 0 }), null);
const resizeStart = { left: 100, top: 100, right: 300, bottom: 200 };
const resizeBounds = { left: 0, top: 0, right: 500, bottom: 500 };
assert.deepEqual(computeResizedEdges(resizeStart, "e", 50, 0, resizeBounds, 50, 50, true, false), {
  left: 100, top: 87.5, right: 350, bottom: 212.5,
});
assert.deepEqual(computeResizedEdges(resizeStart, "e", 50, 0, resizeBounds, 50, 50, false, true), {
  left: 50, top: 100, right: 350, bottom: 200,
});
assert.deepEqual(computeResizedEdges(resizeStart, "se", 50, 0, resizeBounds, 50, 50, true, true), {
  left: 50, top: 75, right: 350, bottom: 225,
});
assert.deepEqual(computeResizedEdges(resizeStart, "se", 500, 500, resizeBounds, 50, 50, true, true), {
  left: 0, top: 50, right: 400, bottom: 250,
});
assert.deepEqual(computeResizedEdges(resizeStart, "e", -500, 0, resizeBounds, 50, 50, true, false), {
  left: 100, top: 125, right: 200, bottom: 175,
});
const focusRegion = { x: 100, y: 100, width: 200, height: 100 };
assert.deepEqual(getResizeFocusPoint(focusRegion, "e", 309, 140), { x: 300, y: 140 });
assert.deepEqual(getResizeFocusPoint(focusRegion, "n", 150, 89), { x: 150, y: 100 });
assert.deepEqual(getResizeFocusPoint(focusRegion, "se", 309, 209), { x: 300, y: 200 });

function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => permutations(items.filter((_, current) => current !== index))
    .map((rest) => [item, ...rest]));
}

function placementMap(layout) {
  return Object.fromEntries(layout.placements.map((placement) => [placement.crop.id, placement]));
}

function assertValid(layout, expectedCount) {
  assert.equal(layout.placements.length, expectedCount);
  for (const placement of layout.placements) {
    assert.ok(placement.dx >= 0 && placement.dy >= 0 && placement.dw > 0 && placement.dh > 0);
    assert.ok(placement.dx + placement.dw <= layout.output.width);
    assert.ok(placement.dy + placement.dh <= layout.output.height);
  }
  for (let first = 0; first < layout.placements.length; first += 1) {
    for (let second = first + 1; second < layout.placements.length; second += 1) {
      const a = layout.placements[first];
      const b = layout.placements[second];
      const overlapX = Math.min(a.dx + a.dw, b.dx + b.dw) - Math.max(a.dx, b.dx);
      const overlapY = Math.min(a.dy + a.dh, b.dy + b.dh) - Math.max(a.dy, b.dy);
      assert.ok(overlapX <= 0 || overlapY <= 0, `${a.crop.id} and ${b.crop.id} overlap`);
    }
  }
}

function assertScaledValid(layout, expectedCount) {
  const scale = 0.613;
  assertValid({
    output: {
      width: Math.max(1, Math.round(layout.output.width * scale)),
      height: Math.max(1, Math.round(layout.output.height * scale)),
    },
    placements: scaleLayout(layout, scale, 0, 0),
  }, expectedCount);
}

function assertMixedLayout(crops, pairRules, groupOrder, outerDirection) {
  const expectedSignature = (() => {
    const layout = computeDirectLayout(crops);
    assertValid(layout, crops.length);
    assertScaledValid(layout, crops.length);
    return JSON.stringify(placementMap(layout));
  })();

  for (const ordered of permutations(crops)) {
    const layout = computeDirectLayout(ordered);
    assertValid(layout, crops.length);
    assert.equal(JSON.stringify(placementMap(layout)), expectedSignature, "layout changed with input order");
  }

  const placements = placementMap(computeDirectLayout(crops));
  for (const { ids, direction } of pairRules) {
    const [first, second] = ids.map((id) => placements[id]);
    if (direction === "vertical") {
      assert.equal(first.dx, second.dx);
      assert.equal(Math.min(first.dy + first.dh, second.dy + second.dh), Math.max(first.dy, second.dy));
    } else {
      assert.equal(first.dy, second.dy);
      assert.equal(Math.min(first.dx + first.dw, second.dx + second.dw), Math.max(first.dx, second.dx));
    }
  }
  if (outerDirection === "horizontal") {
    assert.equal(
      Math.max(...groupOrder[0].map((id) => placements[id].dx + placements[id].dw)),
      Math.min(...groupOrder[1].map((id) => placements[id].dx)),
    );
  } else {
    assert.equal(
      Math.max(...groupOrder[0].map((id) => placements[id].dy + placements[id].dh)),
      Math.min(...groupOrder[1].map((id) => placements[id].dy)),
    );
  }
}

assertMixedLayout([
  { id: "A", x: 0, y: 0, width: 300, height: 80 },
  { id: "B", x: 0, y: 100, width: 300, height: 80 },
  { id: "C", x: 400, y: 40, width: 80, height: 240 },
  { id: "D", x: 500, y: 40, width: 80, height: 240 },
], [
  { ids: ["A", "B"], direction: "vertical" },
  { ids: ["C", "D"], direction: "horizontal" },
], [["A", "B"], ["C", "D"]], "horizontal");

assertMixedLayout([
  { id: "A", x: 0, y: 0, width: 80, height: 240 },
  { id: "B", x: 100, y: 0, width: 80, height: 240 },
  { id: "C", x: 300, y: 0, width: 300, height: 80 },
  { id: "D", x: 300, y: 100, width: 300, height: 80 },
], [
  { ids: ["A", "B"], direction: "horizontal" },
  { ids: ["C", "D"], direction: "vertical" },
], [["A", "B"], ["C", "D"]], "horizontal");

assertMixedLayout([
  { id: "A", x: 0, y: 0, width: 80, height: 240 },
  { id: "B", x: 100, y: 0, width: 80, height: 240 },
  { id: "C", x: 40, y: 350, width: 300, height: 80 },
  { id: "D", x: 40, y: 450, width: 300, height: 80 },
], [
  { ids: ["A", "B"], direction: "horizontal" },
  { ids: ["C", "D"], direction: "vertical" },
], [["A", "B"], ["C", "D"]], "vertical");

assertMixedLayout([
  { id: "A", x: 0, y: 0, width: 300, height: 80 },
  { id: "B", x: 0, y: 100, width: 300, height: 80 },
  { id: "C", x: 400, y: 40, width: 80, height: 240 },
], [
  { ids: ["A", "B"], direction: "vertical" },
], [["A", "B"], ["C"]], "horizontal");

assertMixedLayout([
  { id: "A", x: 0, y: 0, width: 80, height: 240 },
  { id: "B", x: 100, y: 0, width: 80, height: 240 },
  { id: "C", x: 40, y: 350, width: 300, height: 80 },
], [
  { ids: ["A", "B"], direction: "horizontal" },
], [["A", "B"], ["C"]], "vertical");

assertMixedLayout([
  { id: "A", x: 0, y: 0, width: 400, height: 100 },
  { id: "B", x: 0, y: 180, width: 100, height: 220 },
  { id: "C", x: 120, y: 180, width: 100, height: 220 },
  { id: "D", x: 240, y: 180, width: 100, height: 220 },
], [
  { ids: ["B", "C"], direction: "horizontal" },
  { ids: ["C", "D"], direction: "horizontal" },
], [["A"], ["B", "C", "D"]], "vertical");

assertMixedLayout([
  { id: "A", x: 0, y: 0, width: 100, height: 400 },
  { id: "B", x: 180, y: 0, width: 220, height: 100 },
  { id: "C", x: 180, y: 120, width: 220, height: 100 },
  { id: "D", x: 180, y: 240, width: 220, height: 100 },
], [
  { ids: ["B", "C"], direction: "vertical" },
  { ids: ["C", "D"], direction: "vertical" },
], [["A"], ["B", "C", "D"]], "horizontal");

const odd = { id: "A", x: 0, y: 0, width: 853, height: 479 };
const fitted = computeDirectLayout([odd], true);
assert.deepEqual(fitted.output, { width: 852, height: 478 });
assert.deepEqual(fitted.placements[0], { crop: odd, dx: 0, dy: 0, dw: 852, dh: 478 });
const pair = [odd, { ...odd, id: "B", x: 853, width: 100 }];
const padded = computeDirectLayout(pair, true);
assert.deepEqual(padded.output, { width: 954, height: 480 });
assert.deepEqual(padded.placements, computeDirectLayout(pair).placements);

const grid = computeDirectLayout([
  { id: "A", x: 0, y: 0, width: 100, height: 100 },
  { id: "B", x: 120, y: 0, width: 100, height: 100 },
  { id: "C", x: 0, y: 120, width: 100, height: 100 },
  { id: "D", x: 120, y: 120, width: 100, height: 100 },
]);
assertValid(grid, 4);
assert.deepEqual(grid.output, { width: 200, height: 200 });

const line = computeDirectLayout([
  { id: "A", x: 0, y: 0, width: 100, height: 100 },
  { id: "B", x: 120, y: 0, width: 100, height: 100 },
  { id: "C", x: 240, y: 0, width: 100, height: 100 },
  { id: "D", x: 360, y: 0, width: 100, height: 100 },
]);
assertValid(line, 4);
assert.equal(line.output.height, 100);

console.log("layout checks passed");
