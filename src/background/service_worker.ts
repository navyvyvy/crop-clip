import { deleteRecording, deleteRecordingChunks, getChunk, getChunksByRecordingId, getRecording, getRecordingDeletionCandidates, putChunk, putPart, putRecording } from "../shared/idb.js";
import { fail, ok, UNSUPPORTED_RUNTIME_MESSAGE, type ContentCommand, type FinalizeRecordingMessage, type MessageResponse, type PlaybackSource, type PopupCommand, type RecordingErrorMessage, type RuntimeMessage, type StoreRecordingChunkMessage } from "../shared/messages.js";
import { loadAppState, loadRecordingState, saveRecordingState, updateStoredSettings, waitForSettingsWrites } from "../shared/storage.js";
import { removeEditOutputs } from "../shared/temporary_outputs.js";
import { getRegionLimit, normalizeRegion, normalizeRegions } from "../shared/normalize.js";
import * as recordingTime from "../shared/recording_time.js";
import { MILLISECONDS_PER_SECOND, SECONDS_PER_MINUTE } from "../shared/time_range.js";
import { ORIGINAL_STREAM_PREFIXES, probeOriginalStream } from "../content/original_stream.js";
import { RECORDING_MODE, RECORDING_STATUS, STARTUP_TRIM_MIN_SECONDS, STARTUP_TRIM_MAX_SECONDS, type RecordingRecord, type RecordingState, type RegionSelection, type Settings } from "../shared/types.js";
const DELETE_AFTER_MINUTES = 10;
const DELETE_RETRY_MINUTES = 1;
const DELETE_ALARM_PREFIX = "delete-recording:";
const TAB_MESSAGE_RETRY_DELAY_MS = 80;
const CHECKPOINT_FINALIZE_DELAY_MS = 300;
const RECOVERY_FINALIZE_ATTEMPTS = 3;
const RESULT_TAB_CREATE_ATTEMPTS = 3;
const RESULT_TAB_RETRY_DELAY_MS = 200;
const RESULT_TAB_RETRY_ALARM = "open-recording-result";
const RESULT_TAB_RETRY_ALARM_DELAY_MINUTES = 0.5;
let recordingStartInFlight = false;
let pendingRegionWrite = Promise.resolve();
let resultTabLaunchPromise: Promise<boolean> | null = null;
let launchedResultTab: { recordingId: string; tabId: number } | undefined;
const checkpointStores = new Map<string, Promise<void>>();
const recordingTerminalOperations = new Map<string, Promise<void>>();

// The active capture owns recordingState. Once stopped, each clip owns its
// checkpoints and delivery state independently, including across worker restarts.
type FinalizationMetadata = Omit<FinalizeRecordingMessage, "type" | "recordingId" | "endedAt">;
type PendingSave = {
  state: RecordingState & { recordingId: string };
  endedAt: number;
  settings: Settings;
  metadata?: FinalizationMetadata;
  recoveryFailed?: true;
};

function saveKey(id: string): string {
  return `saving-recording:${id}`;
}

async function pendingSave(id: string): Promise<PendingSave | undefined> {
  const key = saveKey(id);
  return (await chrome.storage.local.get(key))[key] as PendingSave | undefined;
}

async function pendingSaves(delivering = false): Promise<PendingSave[]> {
  const stored = await chrome.storage.local.get(null);
  // An older job may have recovered while a later download was already in progress.
  // Acknowledge that download before trying to use the one offscreen document again.
  const launched = (job: PendingSave) => Number(delivering && (job.state.resultTabId !== undefined
    || stored[`background-result:${job.state.recordingId}`] === true));
  return Object.entries(stored).filter(([key]) => key.startsWith(saveKey("")))
    .map(([, value]) => value as PendingSave).sort((a, b) => launched(b) - launched(a) || a.endedAt - b.endedAt);
}

async function captureState(id: string): Promise<RecordingState> {
  const state = await loadRecordingState();
  if (state.recordingId === id) return state;
  return (await pendingSave(id))?.state ?? state;
}

async function persistStoppedCapture(recordingState: RecordingState, id: string, settings: Settings, endedAt: number, metadata?: FinalizationMetadata): Promise<void> {
  const job: PendingSave = { state: { ...recordingState, recordingId: id }, endedAt, settings, metadata };
  await chrome.alarms.create(RESULT_TAB_RETRY_ALARM, { delayInMinutes: RESULT_TAB_RETRY_ALARM_DELAY_MINUTES });
  await chrome.storage.local.set({ [saveKey(id)]: job, recordingState: { status: RECORDING_STATUS.idle } });
}

async function detachCapture(id: string, tabId: number, endedAt: number, metadata?: FinalizationMetadata): Promise<MessageResponse> {
  return runRecordingTerminalOperation(id, async () => {
    const { recordingState, settings } = await loadAppState();
    if (recordingState.status !== RECORDING_STATUS.recording || recordingState.recordingId !== id || recordingState.tabId !== tabId) {
      return fail("정지할 녹화를 찾지 못했습니다.");
    }
    await persistStoppedCapture(recordingState, id, settings, endedAt, metadata);
    return ok();
  });
}

function sendToTab<T = undefined>(tabId: number, message: unknown): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message));
        return;
      }

      resolve(response as T | undefined);
    });
  });
}

function getDeleteAlarmName(recordingId: string): string {
  return `${DELETE_ALARM_PREFIX}${recordingId}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getContentScriptErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /message port closed|receiving end does not exist|extension context invalidated/i.test(message)
    ? "현재 페이지가 아직 준비되지 않았습니다. 잠시 후 다시 시도하세요."
    : message || "현재 탭에서 명령을 실행할 수 없습니다.";
}

async function markRecordingErrorIfCurrent(recordingId?: string): Promise<boolean> {
  const state = await loadRecordingState();
  if (state.status !== RECORDING_STATUS.recording || (recordingId && state.recordingId !== recordingId)) {
    return false;
  }

  await saveRecordingState({ ...state, status: RECORDING_STATUS.error });
  return true;
}

async function discardRecordingIfCurrentUnlocked(recordingId: string): Promise<void> {
  const state = await loadRecordingState();
  if (state.recordingId !== recordingId || state.status === RECORDING_STATUS.completed) {
    return;
  }
  if (state.status === RECORDING_STATUS.recording) {
    await saveRecordingState({ ...state, status: RECORDING_STATUS.error });
  }

  await checkpointStores.get(recordingId)?.catch(() => {});
  await deleteRecordingEventually(recordingId);
}

function runRecordingTerminalOperation<T>(recordingId: string, operation: () => Promise<T>): Promise<T> {
  const previous = recordingTerminalOperations.get(recordingId) ?? Promise.resolve();
  const result = previous.catch(() => {}).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  recordingTerminalOperations.set(recordingId, tail);

  return result.finally(() => {
    if (recordingTerminalOperations.get(recordingId) === tail) {
      recordingTerminalOperations.delete(recordingId);
    }
  });
}

async function discardRecordingIfCurrent(recordingId?: string): Promise<void> {
  if (recordingId) {
    await runRecordingTerminalOperation(recordingId, () => discardRecordingIfCurrentUnlocked(recordingId));
  }
}

async function scheduleRecordingDeletion(recordingId: string): Promise<MessageResponse> {
  const name = getDeleteAlarmName(recordingId);
  const when = Date.now() + DELETE_AFTER_MINUTES * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND;
  await chrome.storage.local.set({ [name]: when });
  await chrome.alarms.create(name, { when });
  return ok();
}

async function deleteRecordingNow(recordingId: string): Promise<void> {
  await deleteRecording(recordingId);
  await removeEditOutputs(recordingId);
  await chrome.alarms.clear(getDeleteAlarmName(recordingId));
  await chrome.storage.local.remove(`background-result:${recordingId}`);
  await chrome.storage.local.remove(getDeleteAlarmName(recordingId));
}

async function deleteRecordingEventually(recordingId: string): Promise<void> {
  try {
    await deleteRecordingNow(recordingId);
  } catch {
    await scheduleRecordingDeletion(recordingId).catch(() => {});
  }
}

async function findRecordingResultTab(recordingId: string): Promise<number | undefined> {
  const resultPage = chrome.runtime.getURL("result/result.html");
  return (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] })).find((context) => {
    const candidate = context.documentUrl;
    return candidate?.startsWith(`${resultPage}?`) && new URL(candidate).searchParams.get("id") === recordingId;
  })?.tabId;
}

function getResultTabSessionKey(recordingId: string): string {
  return `result-tab:${recordingId}`;
}

async function getLaunchedResultTabId(recordingId: string): Promise<number | undefined> {
  if (launchedResultTab?.recordingId === recordingId) return launchedResultTab.tabId;
  const key = getResultTabSessionKey(recordingId);
  const values: Record<string, unknown> = await chrome.storage.session.get(key).catch(() => ({}));
  const tabId = values[key];
  return typeof tabId === "number" ? tabId : undefined;
}

async function handleRecordingDeletion(recordingId: string): Promise<void> {
  const name = getDeleteAlarmName(recordingId);
  const deadline = (await chrome.storage.local.get(name))[name];
  if (typeof deadline === "number" && Number.isFinite(deadline) && deadline > Date.now()) {
    await chrome.alarms.create(name, { when: deadline });
    return;
  }
  const state = await loadRecordingState();
  if ((state.recordingId === recordingId && state.status !== RECORDING_STATUS.idle)
    || await pendingSave(recordingId)
    || await findRecordingResultTab(recordingId) !== undefined) {
    await scheduleRecordingDeletion(recordingId);
    return;
  }
  await deleteRecordingNow(recordingId);
}

async function restoreScheduledRecordingDeletions(): Promise<void> {
  const [stored, alarms, recordings] = await Promise.all([
    chrome.storage.local.get(null), chrome.alarms.getAll(), getRecordingDeletionCandidates().catch(() => []),
  ]);
  const existing = new Set(alarms.map(alarm => alarm.name));
  const deadlines = new Map<string, number>();
  const orphanDeadlines: Record<string, number> = {};
  for (const [name, value] of Object.entries(stored)) {
    if (name.startsWith(DELETE_ALARM_PREFIX) && typeof value === "number" && Number.isFinite(value)) deadlines.set(name, value);
  }
  for (const recording of recordings) {
    const name = getDeleteAlarmName(recording.id);
    if (!deadlines.has(name)) {
      const endedAt = recording.endedAt;
      const hasEndedAt = typeof endedAt === "number" && Number.isFinite(endedAt);
      const when = (hasEndedAt ? endedAt : Date.now()) + DELETE_AFTER_MINUTES * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND;
      deadlines.set(name, when);
      if (!hasEndedAt) orphanDeadlines[name] = when;
    }
  }
  // Persist the first grace period for orphans so worker restarts cannot keep extending it.
  if (Object.keys(orphanDeadlines).length > 0) await chrome.storage.local.set(orphanDeadlines);
  for (const [name, when] of deadlines) {
    if (existing.has(name)) continue;
    if (when > Date.now()) {
      await chrome.alarms.create(name, { when });
    } else {
      const recordingId = name.slice(DELETE_ALARM_PREFIX.length);
      await runRecordingTerminalOperation(recordingId, () => handleRecordingDeletion(recordingId)).catch(() =>
        chrome.alarms.create(name, { delayInMinutes: DELETE_RETRY_MINUTES }).catch(() => {}));
    }
  }
}

async function getActiveRecordableTab(sourceTab?: chrome.tabs.Tab): Promise<chrome.tabs.Tab> {
  const tab = sourceTab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  const url = tab?.url ?? tab?.pendingUrl;

  if (!tab?.id || !url) {
    throw new Error("녹화할 수 있는 웹 탭에서만 사용할 수 있습니다.");
  }

  const protocol = new URL(url).protocol;
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error("http 또는 https 웹 페이지에서만 사용할 수 있습니다.");
  }

  return tab;
}

async function sendCommandToContentScript<T = undefined>(tabId: number, message: ContentCommand): Promise<MessageResponse<T>> {
  const sendMessage = async (): Promise<MessageResponse<T>> => {
    return (await sendToTab<MessageResponse<T>>(tabId, message)) ?? fail("현재 탭에서 응답하지 않았습니다.");
  };

  try {
    return await sendMessage();
  } catch (error) {
    try {
      await chrome.scripting.insertCSS({
        target: { tabId },
        files: ["content/region_selector.css"],
      });
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["shared/recording_encoder.js", "content/region_selector.js"],
      });
      await delay(TAB_MESSAGE_RETRY_DELAY_MS);
      return await sendMessage();
    } catch (fallbackError) {
      return fail(getContentScriptErrorMessage(fallbackError instanceof Error ? fallbackError : error));
    }
  }
}

function getFinalRecordingEndedAt(createdAt: number, requestedEndedAt: number, lastCapturedAt?: number): number {
  const endedAt = typeof lastCapturedAt === "number" && Number.isFinite(lastCapturedAt)
    ? Math.min(requestedEndedAt, lastCapturedAt)
    : requestedEndedAt;
  return Math.max(createdAt, endedAt);
}

function decodeRecordingDataUrl(dataUrl: string, mimeType: string): Blob {
  const marker = ";base64,";
  const markerIndex = dataUrl.lastIndexOf(marker);
  if (!dataUrl.startsWith("data:") || markerIndex < 0) {
    throw new Error("녹화 체크포인트 형식이 올바르지 않습니다.");
  }

  const binary = atob(dataUrl.slice(markerIndex + marker.length));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

async function startSelection(sourceTab?: chrome.tabs.Tab): Promise<MessageResponse> {
  const state = await loadRecordingState();
  if (recordingStartInFlight || state.status === RECORDING_STATUS.recording) {
    return fail("녹화 중에는 영역을 다시 선택할 수 없습니다.");
  }

  const tab = await getActiveRecordableTab(sourceTab);
  const tabId = tab.id;
  if (typeof tabId !== "number") {
    return fail("녹화할 수 있는 웹 탭에서만 사용할 수 있습니다.");
  }

  return await sendCommandToContentScript(tabId, { type: "START_SELECTION" });
}

function queueRegionWrite<T>(operation: () => Promise<T>): Promise<T> {
  const write = pendingRegionWrite.then(operation);
  pendingRegionWrite = write.then(() => {}, () => {});
  return write;
}

function saveRecordingRegions(message: Extract<PopupCommand, { type: "CLEAR_REGION" | "SAVE_REGIONS" }>, sender: chrome.runtime.MessageSender): Promise<MessageResponse> {
  return queueRegionWrite(async () => {
    const { recordingState: state, regions: savedRegions, settings } = await loadAppState();
    const isRecording = state.status === RECORDING_STATUS.recording;
    const ownsRecording = state.tabId !== undefined && sender.tab?.id === state.tabId;
    const popupClear = message.type === "CLEAR_REGION" && message.region === undefined && sender.url === chrome.runtime.getURL("popup/popup.html");
    if (recordingStartInFlight || (isRecording && (state.mode !== RECORDING_MODE.full || (!ownsRecording && !popupClear)))) {
      return fail("녹화 중에는 영역을 변경할 수 없습니다.");
    }
    let regions: RegionSelection[];
    if (message.type === "SAVE_REGIONS") {
      if (isRecording) return fail("녹화 중에는 영역을 삭제만 할 수 있습니다.");
      regions = normalizeRegions(message.regions);
      if (!Array.isArray(message.regions) || regions.length !== message.regions.length) return fail("녹화 영역이 올바르지 않습니다.");
      const limit = getRegionLimit(settings);
      if (regions.length > limit) return fail(`녹화 영역은 최대 ${limit}개까지 저장할 수 있습니다.`);
    } else if (message.region === undefined) {
      regions = [];
    } else {
      const region = normalizeRegion(message.region);
      if (!region) return fail("녹화 영역이 올바르지 않습니다.");
      const key = JSON.stringify(region);
      const index = savedRegions.findIndex(saved => JSON.stringify(saved) === key);
      if (index < 0) return ok();
      regions = savedRegions.filter((_, savedIndex) => savedIndex !== index);
    }
    await chrome.storage.local.set({ region: regions[0] ?? null, regions });
    return ok();
  });
}

async function captureFullScreenshot(): Promise<MessageResponse> {
  const tab = await getActiveRecordableTab();
  const tabId = tab.id;
  if (typeof tabId !== "number") {
    return fail("스크린샷을 찍을 수 있는 웹 탭에서만 사용할 수 있습니다.");
  }

  return await sendCommandToContentScript(tabId, { type: "CAPTURE_FULL_SCREENSHOT" });
}

async function getCurrentRegionGeometry(tabId: number): Promise<MessageResponse<RegionSelection>> {
  return await sendCommandToContentScript<RegionSelection>(tabId, { type: "GET_REGION_GEOMETRY" });
}

async function getCurrentRegionGeometries(tabId: number): Promise<MessageResponse<RegionSelection[]>> {
  return await sendCommandToContentScript<RegionSelection[]>(tabId, { type: "GET_REGION_GEOMETRIES" });
}

async function getPlayerRegionGeometry(tabId: number): Promise<MessageResponse<RegionSelection>> {
  return await sendCommandToContentScript<RegionSelection>(tabId, { type: "GET_PLAYER_REGION_GEOMETRY" });
}

async function stopDirectRecording(tabId: number, recordingId?: string): Promise<MessageResponse> {
  return await sendCommandToContentScript(tabId, { type: "STOP_DIRECT_RECORDING", recordingId });
}

async function cancelDirectRecording(tabId: number, recordingId?: string): Promise<MessageResponse> {
  return await sendCommandToContentScript(tabId, { type: "CANCEL_DIRECT_RECORDING", recordingId });
}

// A partial first blob cannot be finalized by freeing disk space. Keep its
// bytes under the normal deletion grace period without blocking future starts.
async function releaseIncompleteFirstBlob(recordingId: string): Promise<boolean> {
  return runRecordingTerminalOperation(recordingId, async () => {
    await checkpointStores.get(recordingId)?.catch(() => {});
    const chunks = await getChunksByRecordingId(recordingId);
    if (!chunks.length || chunks.some(chunk => chunk.completesBlob !== false)) return false;
    const state = await loadRecordingState();
    if (state.recordingId !== recordingId || state.status !== RECORDING_STATUS.error) return false;
    await scheduleRecordingDeletion(recordingId);
    await saveRecordingState({ status: RECORDING_STATUS.idle });
    return true;
  });
}

async function startRecordingSession(fullPlayer: boolean, sourceTab?: chrome.tabs.Tab, playback?: PlaybackSource): Promise<MessageResponse<{ recordingId: string }>> {
  const tab = await getActiveRecordableTab(sourceTab);
  const tabId = tab.id;
  if (typeof tabId !== "number") {
    return fail("녹화할 수 있는 웹 탭에서만 사용할 수 있습니다.");
  }
  let state = await loadAppState();
  if (state.recordingState.status === RECORDING_STATUS.error && state.recordingState.recordingId
    && (await getChunksByRecordingId(state.recordingState.recordingId)).length > 0) {
    const previousId = state.recordingState.recordingId;
    if (!await recoverRecording(previousId, Date.now()) && !await releaseIncompleteFirstBlob(previousId)) {
      return fail("이전 녹화 데이터를 보존하고 있습니다. 저장 공간을 확보한 뒤 다시 시도하세요.");
    }
    state = await loadAppState();
  }
  const storedRegion = state.region;

  if (!fullPlayer && !storedRegion) {
    return fail("녹화 영역을 먼저 선택하세요.");
  }

  if (state.recordingState.status === RECORDING_STATUS.recording) {
    return fail("이미 녹화가 진행 중입니다.");
  }
  if (state.recordingState.status === RECORDING_STATUS.completed) {
    const delivered = await ensureCompletedRecordingResult();
    const latestState = await loadRecordingState();
    if (!delivered || latestState.status === RECORDING_STATUS.completed) {
      return fail("이전 녹화 결과를 준비 중입니다. 잠시 후 다시 시도하세요.");
    }
  }

  const settings = state.settings;
  const recordingId = crypto.randomUUID();
  // Keep the timer and recording state idle until GPU discovery is complete.
  const prepared = await sendCommandToContentScript(tabId, { type: "PREPARE_DIRECT_RECORDING", recordingId, settings, fullPlayer, playback });
  if (!prepared.ok) return prepared;

  try {
    await saveRecordingState({
      status: RECORDING_STATUS.recording,
      recordingId,
      tabId,
      mode: fullPlayer ? RECORDING_MODE.full : RECORDING_MODE.region,
    });
    const regionResponse = fullPlayer
      ? await getPlayerRegionGeometry(tabId)
      : settings.enableMultiRegion
        ? await getCurrentRegionGeometries(tabId)
        : await getCurrentRegionGeometry(tabId);
    if (!regionResponse.ok || !regionResponse.data) {
      const error = regionResponse.ok ? "녹화할 영상 영역을 찾지 못했습니다." : regionResponse.error;
      await cancelDirectRecording(tabId, recordingId);
      await markRecordingErrorIfCurrent(recordingId);
      return fail(error);
    }

    const regions = Array.isArray(regionResponse.data) ? regionResponse.data : [regionResponse.data];
    if (!regions[0]) {
      const error = "녹화할 영상 영역을 찾지 못했습니다.";
      await cancelDirectRecording(tabId, recordingId);
      await markRecordingErrorIfCurrent(recordingId);
      return fail(error);
    }

    const stateBeforeStart = await loadRecordingState();
    if (stateBeforeStart.status !== RECORDING_STATUS.recording || stateBeforeStart.recordingId !== recordingId) {
      await cancelDirectRecording(tabId, recordingId);
      return fail("녹화 시작이 취소되었습니다.");
    }

    const response = await sendCommandToContentScript(tabId, {
      type: "START_DIRECT_RECORDING",
      recordingId,
      fullPlayer,
      playback,
      region: regions[0],
      regions: settings.enableMultiRegion ? regions : undefined,
      settings,
    });
    if (!response.ok) {
      await cancelDirectRecording(tabId, recordingId);
      await discardRecordingIfCurrent(recordingId);
      return response;
    }

    const stateAfterStart = await loadRecordingState();
    if (stateAfterStart.status !== RECORDING_STATUS.recording || stateAfterStart.recordingId !== recordingId) {
      await cancelDirectRecording(tabId, recordingId);
      return fail("녹화 시작이 취소되었습니다.");
    }

    return ok({ recordingId });
  } catch (error) {
    const message = error instanceof Error ? error.message : "녹화를 시작할 수 없습니다.";
    await cancelDirectRecording(tabId, recordingId).catch(() => undefined);
    await discardRecordingIfCurrent(recordingId);
    return fail(message);
  }
}

async function startRecording(fullPlayer = false, sourceTab?: chrome.tabs.Tab, playback?: PlaybackSource): Promise<MessageResponse<{ recordingId: string }>> {
  if (recordingStartInFlight) {
    return fail("녹화 시작을 처리 중입니다.");
  }

  recordingStartInFlight = true;
  try {
    await Promise.all([pendingRegionWrite, waitForSettingsWrites()]);
    return await startRecordingSession(fullPlayer, sourceTab, playback);
  } finally {
    recordingStartInFlight = false;
  }
}

async function stopRecording(recordingId?: string, sourceTabId?: number): Promise<MessageResponse> {
  const state = await loadRecordingState();
  if (recordingId && state.recordingId !== recordingId) return ok();
  if (state.status !== RECORDING_STATUS.recording) {
    return fail("진행 중인 녹화가 없습니다.");
  }
  if (sourceTabId !== undefined && sourceTabId !== state.tabId) return fail("다른 탭에서 녹화 중입니다.");

  if (typeof state.tabId !== "number") {
    const error = "녹화 중인 탭을 찾지 못했습니다.";
    if (state.recordingId && await recoverRecording(state.recordingId, Date.now())) {
      return ok();
    }
    return fail(error);
  }

  const response = await stopDirectRecording(state.tabId, state.recordingId);
  if (!response.ok && state.recordingId) {
    await delay(CHECKPOINT_FINALIZE_DELAY_MS);
    if (await recoverRecording(state.recordingId, Date.now())) {
      return ok();
    }
  }
  return response;
}

async function cancelRecording(sourceTabId?: number, recordingId?: string): Promise<MessageResponse> {
  const initialState = await loadRecordingState();
  if (initialState.status !== RECORDING_STATUS.recording && initialState.status !== RECORDING_STATUS.error) {
    return ok();
  }
  if (sourceTabId === undefined || sourceTabId !== initialState.tabId) return fail("다른 탭에서 녹화 중입니다.");
  if (!recordingId || recordingId !== initialState.recordingId) return ok();
  return await runRecordingTerminalOperation(recordingId, async () => {
    const state = await loadRecordingState();
    if ((state.status !== RECORDING_STATUS.recording && state.status !== RECORDING_STATUS.error) || state.recordingId !== recordingId) {
      return ok();
    }
    if (state.tabId !== sourceTabId) return fail("다른 탭에서 녹화 중입니다.");

    await saveRecordingState({ status: RECORDING_STATUS.idle });
    if (typeof state.tabId === "number") {
      await cancelDirectRecording(state.tabId, state.recordingId);
    }
    await checkpointStores.get(state.recordingId)?.catch(() => {});
    await deleteRecordingEventually(state.recordingId);
    return ok();
  });
}

async function completeRecording(recording: RecordingRecord): Promise<MessageResponse> {
  const job = await pendingSave(recording.id);
  if (job) {
    await putRecording(recording);
    job.state.status = RECORDING_STATUS.completed;
    job.state.startedAt = recording.createdAt;
    await chrome.storage.local.set({ [saveKey(recording.id)]: job });
    await deleteRecordingChunks(recording.id).catch(() => {});
    await ensureCompletedRecordingResult();
    return ok();
  }
  const { recordingState: previousState } = await loadAppState();
  if (previousState.status === RECORDING_STATUS.completed && previousState.recordingId === recording.id) {
    await ensureCompletedRecordingResult();
    return ok();
  }
  if ((previousState.status !== RECORDING_STATUS.recording && previousState.status !== RECORDING_STATUS.error) || previousState.recordingId !== recording.id) {
    await deleteRecordingEventually(recording.id);
    return ok();
  }

  await putRecording(recording);
  await saveRecordingState({
    status: RECORDING_STATUS.completed,
    recordingId: recording.id,
    tabId: previousState.tabId,
    startedAt: recording.createdAt,
  });
  await deleteRecordingChunks(recording.id).catch(() => {});

  await ensureCompletedRecordingResult();

  return ok();
}

async function checkBackgroundResult(recordingId: string): Promise<"busy" | "complete" | "failed"> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await Promise.race([
      chrome.runtime.sendMessage({ type: "CHECK_BACKGROUND_RESULT", recordingId }),
      new Promise(resolve => { timeout = setTimeout(resolve, 5000); }),
    ]);
    return status === "busy" || status === "complete" ? status : "failed";
  } catch {
    return "failed";
  } finally {
    clearTimeout(timeout);
  }
}

async function deliverBackgroundResult(id: string, url: string, pending: boolean): Promise<"busy" | "complete" | "failed"> {
  // Arm before creation so a worker restart or lost finish message cannot strand the clip.
  await chrome.alarms.create(RESULT_TAB_RETRY_ALARM, { delayInMinutes: RESULT_TAB_RETRY_ALARM_DELAY_MINUTES });
  const [existing] = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  if (existing) {
    if (!existing.documentUrl?.startsWith(chrome.runtime.getURL("result/result.html?"))) return "failed";
    const owner = new URL(existing.documentUrl).searchParams.get("id");
    if (owner === id) {
      const status = await checkBackgroundResult(id);
      if (status !== "busy") await chrome.offscreen.closeDocument();
      return status;
    }
    // Another live job owns the single document. If this job was already attempted,
    // its document vanished and it needs manual recovery instead of a duplicate download.
    if (owner && (await pendingSave(owner) || (await loadRecordingState()).recordingId === owner)) {
      return pending ? "failed" : "busy";
    }
    await chrome.offscreen.closeDocument();
  }

  // A vanished document may already have saved a file. Never replay it automatically.
  if (pending) return "failed";
  // Keep the attempt across browser restarts until delivery is acknowledged.
  await chrome.storage.local.set({ [`background-result:${id}`]: true });
  try {
    await chrome.offscreen.createDocument({
      url: `${url}&background=1`,
      reasons: [chrome.offscreen.Reason.BLOBS, chrome.offscreen.Reason.WORKERS],
      justification: "Prepare and download the saved clip without opening a browser tab.",
    });
    return "busy";
  } catch {
    return "failed";
  }
}

async function openCompletedRecordingResult(job?: PendingSave): Promise<boolean> {
  const current = await loadAppState();
  const recordingState = job?.state ?? current.recordingState;
  const settings = job ? { ...job.settings, autoFocusResult: current.settings.autoFocusResult } : current.settings;
  if (recordingState.status !== RECORDING_STATUS.completed || !recordingState.recordingId) {
    launchedResultTab = undefined;
    await chrome.alarms.clear(RESULT_TAB_RETRY_ALARM);
    return true;
  }

  const source = typeof recordingState.tabId === "number" ? `&sourceTabId=${recordingState.tabId}` : "";
  const autoDownload = settings.enableAutoDownloadRecording ? "&autoDownload=1" : "";
  const keepResultOpen = settings.enableAutoDownloadRecording && settings.autoFocusResult;
  const keepOpen = keepResultOpen ? "&keepOpen=1" : "";
  const autoSplit = settings.enableAutoSplitRecording ? "&" + new URLSearchParams({
    autoSplit: "1",
    autoSplitMode: settings.autoSplitMode,
    autoSplitAfterSeconds: String(settings.autoSplitAfterSeconds),
    autoSplitMaxMegabytes: String(settings.autoSplitMaxMegabytes),
    autoSplitFormat: settings.autoSplitFormat,
    enableAutoDownloadSplit: settings.enableAutoDownloadSplit ? "1" : "0",
  }) : "";
  const resultPage = chrome.runtime.getURL("result/result.html");
  const baseUrl = `${resultPage}?id=${encodeURIComponent(recordingState.recordingId)}${source}`;
  let url = `${baseUrl}${autoDownload}${keepOpen}${autoSplit}`;
  let manualResult = false;

  try {
    // State persistence can fail after creation. Find the actual result across retries
    // and worker restarts, and ignore tabs that have navigated away from this recording.
    let resultTabId = await findRecordingResultTab(recordingState.recordingId);
    const knownTabId = await getLaunchedResultTabId(recordingState.recordingId) ?? recordingState.resultTabId;
    const id = recordingState.recordingId;
    const key = `background-result:${id}`;
    const pending = (await chrome.storage.local.get(key))[key] === true;
    // Respect an existing job even if the user changes preferences during download.
    if (pending && resultTabId !== undefined) {
      if (await deliverBackgroundResult(id, url, true) === "busy") return true;
      await finishResultDelivery(id);
      return true;
    }
    if (resultTabId === undefined && knownTabId === undefined && (pending || (autoDownload && !keepResultOpen))) {
      const status = await deliverBackgroundResult(id, url, pending);
      if (status === "busy") return true;
      if (status === "complete" && !settings.autoFocusResult) {
        await finishResultDelivery(id);
        return true;
      }
      url = status === "complete" ? baseUrl : `${baseUrl}&downloadFailed=1`;
      manualResult = true;
    }
    if (resultTabId === undefined && knownTabId !== undefined) {
      const tab = (await chrome.tabs.query({})).find(tab => tab.id === knownTabId);
      if (!tab) {
        await finishResultDelivery(recordingState.recordingId);
        return true;
      }
      if (tab.pendingUrl === url || tab.url === url) resultTabId = knownTabId;
    }
    for (let attempt = 0; resultTabId === undefined && attempt < RESULT_TAB_CREATE_ATTEMPTS; attempt += 1) {
      try {
        const capturing = job && (recordingStartInFlight || (await loadRecordingState()).status === RECORDING_STATUS.recording);
        resultTabId = (await chrome.tabs.create({ url, active: !capturing && (settings.autoFocusResult || manualResult) })).id;
      } catch {
        if (attempt + 1 < RESULT_TAB_CREATE_ATTEMPTS) {
          await delay(RESULT_TAB_RETRY_DELAY_MS * (attempt + 1));
        }
      }
    }
    if (resultTabId !== undefined) {
      launchedResultTab = { recordingId: recordingState.recordingId, tabId: resultTabId };
      await chrome.storage.session.set({ [getResultTabSessionKey(recordingState.recordingId)]: resultTabId }).catch(() => {});
      if (job) {
        if (!settings.enableAutoDownloadRecording || manualResult) await finishResultDelivery(id);
        else if (job.state.resultTabId !== resultTabId) {
          await chrome.storage.local.set({ [saveKey(id)]: { ...job, state: { ...job.state, resultTabId } } });
        }
        return true;
      }
      const latestState = await loadRecordingState();
      if (latestState.status === RECORDING_STATUS.completed && latestState.recordingId === recordingState.recordingId) {
        if (settings.enableAutoDownloadRecording && !manualResult) {
          await saveRecordingState({ ...latestState, resultTabId });
        } else {
          await finishResultDelivery(recordingState.recordingId);
          return true;
        }
      }
      await chrome.alarms.clear(RESULT_TAB_RETRY_ALARM);
      return true;
    }
  } catch {
    // Retry result delivery without treating a state/alarms failure as tab creation failure.
  }

  await chrome.alarms.create(RESULT_TAB_RETRY_ALARM, { delayInMinutes: RESULT_TAB_RETRY_ALARM_DELAY_MINUTES });
  return false;
}

async function deliverPendingResults(): Promise<boolean> {
  let delivered = true;
  if ((await loadRecordingState()).status === RECORDING_STATUS.completed) {
    delivered = await openCompletedRecordingResult();
  }
  let waitingForDownload = false;
  for (const job of await pendingSaves(true)) {
    const auto = job.settings.enableAutoDownloadRecording
      || (job.settings.enableAutoSplitRecording && job.settings.enableAutoDownloadSplit);
    if (auto && waitingForDownload) continue;
    if (auto && job.state.status === RECORDING_STATUS.recording && !job.recoveryFailed) {
      waitingForDownload = true;
    }
    if (job.state.status !== RECORDING_STATUS.completed) continue;
    if (!await openCompletedRecordingResult(job)) delivered = false;
    else if (auto && await pendingSave(job.state.recordingId)) waitingForDownload = true;
  }
  if ((await pendingSaves()).length) {
    await chrome.alarms.create(RESULT_TAB_RETRY_ALARM, { delayInMinutes: RESULT_TAB_RETRY_ALARM_DELAY_MINUTES });
  }
  return delivered;
}

function ensureCompletedRecordingResult(): Promise<boolean> {
  // A completion arriving during another launch needs its own pass.
  const previous = resultTabLaunchPromise;
  const next = (previous ?? Promise.resolve()).catch(() => {}).then(deliverPendingResults).finally(() => {
    if (resultTabLaunchPromise === next) resultTabLaunchPromise = null;
  });
  resultTabLaunchPromise = next;
  return next;
}

async function finishResultDelivery(recordingId: string): Promise<MessageResponse> {
  const job = await pendingSave(recordingId);
  if (job?.state.status === RECORDING_STATUS.completed) {
    await scheduleRecordingDeletion(recordingId);
    await chrome.storage.local.remove(saveKey(recordingId));
  }
  const state = await loadRecordingState();
  if (state.status === RECORDING_STATUS.completed && state.recordingId === recordingId) {
    await saveRecordingState({ status: RECORDING_STATUS.idle });
    await scheduleRecordingDeletion(recordingId).catch(() => {});
    await chrome.alarms.clear(RESULT_TAB_RETRY_ALARM);
  }
  if (launchedResultTab?.recordingId === recordingId) launchedResultTab = undefined;
  await chrome.storage.local.remove(`background-result:${recordingId}`).catch(() => {});
  await chrome.storage.session.remove(getResultTabSessionKey(recordingId)).catch(() => {});
  return ok();
}

async function handleRecordingError(message: RecordingErrorMessage): Promise<MessageResponse> {
  if (!message.recordingId) return fail(message.error);
  return await recoverRecording(message.recordingId, Date.now()) ? ok() : fail(message.error);
}

function storeRecordingChunk(message: StoreRecordingChunkMessage): Promise<MessageResponse> {
  const recordingId = message.chunk.recordingId;
  const previousStore = checkpointStores.get(recordingId) ?? Promise.resolve();
  const store = previousStore.catch(() => {}).then(async () => {
    const state = await captureState(recordingId);
    if (state.status !== RECORDING_STATUS.recording || state.recordingId !== recordingId) {
      return;
    }

    const blob = decodeRecordingDataUrl(message.chunk.dataUrl, message.chunk.mimeType);
    if (blob.size <= 0) {
      throw new Error("녹화 체크포인트가 비어 있습니다.");
    }

    const latestState = await captureState(recordingId);
    if (latestState.status !== RECORDING_STATUS.recording || latestState.recordingId !== recordingId) {
      return;
    }

    const { dataUrl: _dataUrl, ...chunk } = message.chunk;
    await putChunk({ ...chunk, blob });
  });
  checkpointStores.set(recordingId, store);

  return store
    .then(() => ok())
    .catch((error: unknown) => fail(error instanceof Error ? error.message : "녹화 체크포인트를 저장하지 못했습니다."))
    .finally(() => {
      if (checkpointStores.get(recordingId) === store) {
        checkpointStores.delete(recordingId);
      }
    });
}

async function finalizeRecordingFromChunksUnlocked(recordingId: string, endedAt: number, recoverPartial = false, metadata: FinalizationMetadata = {}): Promise<MessageResponse<boolean>> {
  const job = await pendingSave(recordingId);
  const state = job?.state ?? await loadRecordingState();
  if ((state.status !== RECORDING_STATUS.recording && !(recoverPartial && state.status === RECORDING_STATUS.error)) || state.recordingId !== recordingId) {
    return ok(false);
  }

  // Persist the final range before touching IndexedDB. A retry might arrive via a
  // generic error or after restart, without the original FINALIZE_RECORDING payload.
  const pausedMs = metadata.pausedMs ?? job?.metadata?.pausedMs;
  const startupTrimSeconds = metadata.startupTrimSeconds ?? job?.metadata?.startupTrimSeconds;
  const originalStreamEnd = metadata.originalStreamEnd ?? job?.metadata?.originalStreamEnd;
  const inspectStartup = metadata.inspectStartup ?? job?.metadata?.inspectStartup;
  const repairVideoGaps = metadata.repairVideoGaps ?? job?.metadata?.repairVideoGaps;
  if (job) endedAt = job.endedAt;
  if (!recoverPartial) {
    const finalMetadata = { pausedMs, startupTrimSeconds, originalStreamEnd, inspectStartup, repairVideoGaps };
    if (job) {
      await chrome.storage.local.set({ [saveKey(recordingId)]: { ...job, metadata: finalMetadata } });
    } else {
      // A lost stop request should not tie a finished capture to the global lock.
      const { settings } = await loadAppState();
      await persistStoppedCapture(state, recordingId, settings, endedAt, finalMetadata);
    }
  }

  // A failed last write must not hide earlier committed checkpoints from recovery.
  await checkpointStores.get(recordingId)?.catch((error: unknown) => { if (!recoverPartial) throw error; });
  let chunks = await getChunksByRecordingId(recordingId);
  if (recoverPartial) {
    let completeCount = 0;
    for (const [index, chunk] of chunks.entries()) {
      if (chunk.index !== index + 1 || chunk.mimeType !== chunks[0].mimeType) break;
      if (chunk.completesBlob !== false) completeCount = index + 1;
    }
    // Keep the longest contiguous prefix ending at a complete MediaRecorder blob.
    chunks = chunks.slice(0, completeCount);
  }
  const first = chunks[0];
  if (!first) {
    return fail("저장된 녹화 데이터가 없습니다.");
  }
  if (chunks.some((chunk, index) => chunk.index !== index + 1 || chunk.mimeType !== first.mimeType)) {
    return fail("저장된 녹화 데이터의 일부가 누락되었습니다.");
  }
  if (chunks.at(-1)?.completesBlob === false) {
    return fail("저장 중이던 녹화 데이터의 일부가 누락되었습니다.");
  }

  const blob = new Blob(chunks.map((chunk) => chunk.blob), { type: first.mimeType });
  if (blob.size <= 0) {
    return fail("녹화 데이터가 비어 있습니다.");
  }

  const lastChunk = chunks.at(-1)!;
  const lastCapturedAt = lastChunk.capturedAt;
  const actualEndedAt = getFinalRecordingEndedAt(first.createdAt, endedAt, lastCapturedAt);
  const originalStreamStart = state.mode === RECORDING_MODE.full && first.extension === "mp4"
    && typeof first.originalStreamStart === "number" && Number.isFinite(first.originalStreamStart) && first.originalStreamStart >= 0
    ? first.originalStreamStart : undefined;
  // On disconnect, playback may be ahead of the last fully committed fragment.
  const savedThrough = lastChunk.originalSavedThrough;
  const confirmedOriginalEnd = originalStreamStart !== undefined && typeof originalStreamEnd === "number"
    && Number.isFinite(originalStreamEnd) && originalStreamEnd > originalStreamStart
    ? savedThrough !== undefined && Number.isFinite(savedThrough) && savedThrough > originalStreamStart
      ? Math.min(originalStreamEnd, savedThrough) : originalStreamEnd
    : undefined;
  await putPart({
    id: `${recordingId}:part:001`,
    recordingId,
    index: 1,
    filename: `${first.baseName}.${first.extension}`,
    mimeType: first.mimeType,
    extension: first.extension,
    size: blob.size,
    blob,
    createdAt: actualEndedAt,
    frameRate: first.frameRate,
    preserveAudioStart: originalStreamStart === undefined && first.preserveAudioStart === true ? true : undefined,
    videoBitsPerSecond: originalStreamStart === undefined ? first.videoBitsPerSecond : undefined,
    inspectStartup: state.mode === RECORDING_MODE.full && originalStreamStart === undefined
      && (first.inspectStartup === true || inspectStartup === true) ? true : undefined,
    repairVideoGaps: originalStreamStart === undefined && (repairVideoGaps === true || chunks.some(chunk => chunk.repairVideoGaps === true))
      ? true : undefined,
    startupTrimSeconds: state.mode === RECORDING_MODE.full && typeof startupTrimSeconds === "number"
      && startupTrimSeconds >= STARTUP_TRIM_MIN_SECONDS && startupTrimSeconds <= STARTUP_TRIM_MAX_SECONDS ? startupTrimSeconds : undefined,
    originalStreamStart,
    captureMethod: originalStreamStart !== undefined ? "original"
      : state.mode === RECORDING_MODE.full && first.originalStreamFallback === true ? "screen" : undefined,
    originalStreamEnd: confirmedOriginalEnd,
  });

  // Match the pause total to the saved prefix, including a zero before the first pause.
  const savedPause = actualEndedAt < endedAt ? lastChunk.pausedMs ?? pausedMs : pausedMs ?? lastChunk.pausedMs;
  const activeDurationMs = originalStreamStart !== undefined && confirmedOriginalEnd !== undefined
    ? recordingTime.originalDurationMs(originalStreamStart, confirmedOriginalEnd)
    : savedPause !== undefined && Number.isFinite(savedPause) && savedPause >= 0
      ? recordingTime.screenDurationMs(first.createdAt, actualEndedAt, savedPause) : undefined;
  const response = await completeRecording({
    id: recordingId,
    activeDurationMs,
    createdAt: first.createdAt,
    endedAt: actualEndedAt,
    totalSize: blob.size,
    actualExtension: first.extension,
  });
  return response.ok ? ok(true) : response;
}

function finalizeRecordingFromChunks(recordingId: string, endedAt: number, metadata?: FinalizationMetadata): Promise<MessageResponse<boolean>> {
  return runRecordingTerminalOperation(recordingId, () => finalizeRecordingFromChunksUnlocked(recordingId, endedAt, false, metadata));
}

async function recoverRecording(recordingId: string, endedAt: number): Promise<boolean> {
  return await runRecordingTerminalOperation(recordingId, async () => {
    for (let attempt = 0; attempt < RECOVERY_FINALIZE_ATTEMPTS; attempt += 1) {
      try {
        const response = await finalizeRecordingFromChunksUnlocked(recordingId, endedAt, true);
        // Opening the result may already have reset global state to idle.
        if (response.ok && response.data) return true;
      } catch {
        // A late checkpoint or a transient IndexedDB failure may succeed on retry.
      }

      const state = await captureState(recordingId);
      if (state.status === RECORDING_STATUS.completed && state.recordingId === recordingId) {
        return true;
      }
      if ((state.status !== RECORDING_STATUS.recording && state.status !== RECORDING_STATUS.error) || state.recordingId !== recordingId) {
        // A result tab may already have unlocked recording before its reply arrived.
        return Boolean(await getRecording(recordingId));
      }
      if (attempt + 1 < RECOVERY_FINALIZE_ATTEMPTS) {
        await delay(CHECKPOINT_FINALIZE_DELAY_MS);
      }
    }

    // Preserve checkpoints if storage is still unavailable; retry on restart or next start.
    const job = await pendingSave(recordingId);
    if (job?.state.status === RECORDING_STATUS.recording) {
      // Retain recoverable checkpoints, but don't block every subsequent download.
      await chrome.storage.local.set({ [saveKey(recordingId)]: { ...job, recoveryFailed: true } });
      await ensureCompletedRecordingResult();
    } else {
      await markRecordingErrorIfCurrent(recordingId);
    }
    return false;
  });
}

async function recoverRecordingAfterTabExit(tabId: number): Promise<void> {
  const state = await loadRecordingState();
  if (state.status !== RECORDING_STATUS.recording || state.tabId !== tabId || !state.recordingId) {
    return;
  }

  await delay(CHECKPOINT_FINALIZE_DELAY_MS);
  // SPA navigation also reports "loading". Recover only after the recording owner is gone.
  const owner = await sendToTab<MessageResponse<boolean>>(tabId, {
    type: "HAS_DIRECT_RECORDING",
    recordingId: state.recordingId,
  }).catch(() => undefined);
  if (owner?.ok && owner.data) return;
  await recoverRecording(state.recordingId, Date.now());
}

async function finishResultAfterTabExit(tabId: number): Promise<void> {
  await resultTabLaunchPromise?.catch(() => {});
  let released = false;
  for (const { state } of await pendingSaves()) {
    if (state.status === RECORDING_STATUS.completed && (await getLaunchedResultTabId(state.recordingId) ?? state.resultTabId) === tabId) {
      await finishResultDelivery(state.recordingId);
      released = true;
    }
  }
  if (released) await ensureCompletedRecordingResult();
  const state = await loadRecordingState();
  if (state.status !== RECORDING_STATUS.completed || !state.recordingId) return;
  const knownTabId = await getLaunchedResultTabId(state.recordingId) ?? state.resultTabId;
  if (knownTabId === tabId) {
    await finishResultDelivery(state.recordingId);
  }
}

async function resumePendingSaves(): Promise<void> {
  const jobs = await pendingSaves();
  if (jobs.length) await chrome.alarms.create(RESULT_TAB_RETRY_ALARM, { delayInMinutes: RESULT_TAB_RETRY_ALARM_DELAY_MINUTES });
  for (const { state, endedAt } of jobs) {
    if (state.status !== RECORDING_STATUS.recording) continue;
    const id = state.recordingId;
    const owner = state.tabId !== undefined && await sendToTab<MessageResponse<boolean>>(state.tabId, {
      type: "HAS_DIRECT_RECORDING", recordingId: id,
    }).catch(() => undefined);
    if (owner && owner.ok && owner.data) continue;
    if (await recoverRecording(id, endedAt)) continue;
    // Only unplayable partial first blobs may expire. Keep all recoverable data.
    await runRecordingTerminalOperation(id, async () => {
      if ((await pendingSave(id))?.state.status !== RECORDING_STATUS.recording) return;
      const chunks = await getChunksByRecordingId(id);
      if (chunks.some(chunk => chunk.completesBlob !== false)) return;
      await scheduleRecordingDeletion(id);
      await chrome.storage.local.remove(saveKey(id));
    });
  }
  await ensureCompletedRecordingResult();
}

async function recoverInterruptedRecording(): Promise<void> {
  const state = await loadRecordingState();
  if ((await pendingSaves()).length) await resumePendingSaves();
  if (state.status === RECORDING_STATUS.completed) {
    await ensureCompletedRecordingResult();
    return;
  }
  if ((state.status !== RECORDING_STATUS.recording && state.status !== RECORDING_STATUS.error) || !state.recordingId) {
    return;
  }

  if (state.status === RECORDING_STATUS.recording && state.tabId !== undefined) {
    if (recordingStartInFlight) return;
    const owner = await sendToTab<MessageResponse<boolean>>(state.tabId, {
      type: "HAS_DIRECT_RECORDING", recordingId: state.recordingId,
    }).catch(() => undefined);
    if (owner?.ok && owner.data) return;
  }
  const current = await loadRecordingState();
  if (current.recordingId !== state.recordingId || current.status !== state.status) return;
  await recoverRecording(state.recordingId, Date.now());
}

chrome.runtime.onInstalled.addListener(() => {
  void recoverInterruptedRecording().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  void recoverInterruptedRecording().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RESULT_TAB_RETRY_ALARM) {
    void resumePendingSaves().catch(() => {});
    return;
  }
  if (!alarm.name.startsWith(DELETE_ALARM_PREFIX)) {
    return;
  }

  const recordingId = alarm.name.slice(DELETE_ALARM_PREFIX.length);
  void runRecordingTerminalOperation(recordingId, () => handleRecordingDeletion(recordingId)).catch(() => {
    void chrome.alarms.create(getDeleteAlarmName(recordingId), { delayInMinutes: DELETE_RETRY_MINUTES }).catch(() => {});
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void recoverRecordingAfterTabExit(tabId).catch(() => {});
  void finishResultAfterTabExit(tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    void recoverRecordingAfterTabExit(tabId).catch(() => {});
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  const unlocked = changes.recordingState?.oldValue?.status === RECORDING_STATUS.recording
    && changes.recordingState.newValue?.status !== RECORDING_STATUS.recording;
  if (areaName !== "local" || (!changes.settings && !unlocked)) return;

  void queueRegionWrite(async () => {
    const { recordingState, settings, regions } = await loadAppState();
    if (recordingStartInFlight || recordingState.status === RECORDING_STATUS.recording) return;
    const limit = getRegionLimit(settings);
    if (regions.length > limit) {
      await chrome.storage.local.set({ region: regions[0], regions: regions.slice(0, limit) });
    }
  }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse: (response: MessageResponse<unknown>) => void) => {
  const sourceTab = sender.url?.startsWith(chrome.runtime.getURL("")) ? undefined : sender.tab;
  void (async () => {
    if (message.type === "UPDATE_SETTINGS") {
      sendResponse(sender.url === chrome.runtime.getURL("popup/popup.html")
        ? await updateStoredSettings(message.patch)
        : fail("팝업에서만 설정을 변경할 수 있습니다."));
      return;
    }

    if (message.type === "SELECT_REGION") {
      sendResponse(await startSelection(sourceTab));
      return;
    }

    if (message.type === "CLEAR_REGION" || message.type === "SAVE_REGIONS") {
      sendResponse(await saveRecordingRegions(message, sender));
      return;
    }

    if (message.type === "START_RECORDING") {
      sendResponse(await startRecording(false, sourceTab, message.playback));
      return;
    }

    if (message.type === "START_FULL_RECORDING") {
      sendResponse(await startRecording(true, sourceTab, message.playback));
      return;
    }

    if (message.type === "READ_STREAM_OFFSET") {
      if (typeof sourceTab?.id !== "number" || !sender.url?.startsWith("https://chzzk.naver.com/")
        || typeof message.src !== "string" || !message.src.startsWith("blob:https://chzzk.naver.com/")) {
        sendResponse(fail("방송 재생 시각을 읽을 수 없습니다."));
        return;
      }
      const state = await loadRecordingState();
      if (state.status !== RECORDING_STATUS.recording || state.tabId !== sourceTab.id || state.mode !== RECORDING_MODE.full) {
        sendResponse(fail("현재 탭에서 전체 녹화 중이 아닙니다."));
        return;
      }
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: sourceTab.id },
        world: "MAIN",
        args: [message.src, ORIGINAL_STREAM_PREFIXES, message.bufferedOnly === true],
        func: probeOriginalStream,
      });
      sendResponse(result ?? fail("방송 재생 정보를 읽지 못했습니다."));
      return;
    }

    if (message.type === "CAPTURE_FULL_SCREENSHOT") {
      sendResponse(await captureFullScreenshot());
      return;
    }

    if (message.type === "STOP_RECORDING") {
      sendResponse(await stopRecording(message.recordingId, sourceTab?.id));
      return;
    }

    if (message.type === "CANCEL_RECORDING") {
      sendResponse(await cancelRecording(sourceTab?.id, message.recordingId));
      return;
    }

    if (message.type === "RECORDING_ERROR") {
      sendResponse(await handleRecordingError(message));
      return;
    }

    if (message.type === "RECORDING_STOPPING") {
      sendResponse(typeof sourceTab?.id === "number" && Number.isFinite(message.endedAt)
        ? await detachCapture(message.recordingId, sourceTab.id, message.endedAt, message.metadata) : fail("녹화 탭을 확인하지 못했습니다."));
      return;
    }

    if (message.type === "RECORDING_STARTED") {
      if (typeof sourceTab?.id === "number" && typeof message.recordingId === "string"
        && Number.isFinite(message.startedAt) && message.startedAt > 0) {
        await runRecordingTerminalOperation(message.recordingId, async () => {
          const state = await loadRecordingState();
          if (state.status === RECORDING_STATUS.recording && state.recordingId === message.recordingId
            && state.tabId === sourceTab.id && !state.startedAt) {
            await saveRecordingState({ ...state, startedAt: message.startedAt });
          }
        });
      }
      sendResponse(ok());
      return;
    }

    if (message.type === "STORE_RECORDING_CHUNK") {
      sendResponse(await storeRecordingChunk(message));
      return;
    }

    if (message.type === "CONFIRM_RECORDING_CHUNK") {
      // Wait for the actual transaction, including an in-flight write whose
      // reply timed out. Never acknowledge a different capture or slice.
      await checkpointStores.get(message.recordingId);
      const stored = await getChunk(message.chunkId);
      sendResponse(stored && stored.recordingId === message.recordingId && stored.index === message.index
        && stored.blob.size === message.size ? ok() : fail("녹화 조각의 저장을 확인하지 못했습니다."));
      return;
    }

    if (message.type === "FINALIZE_RECORDING") {
      sendResponse(await finalizeRecordingFromChunks(message.recordingId, message.endedAt, message));
      return;
    }

    if (message.type === "SCHEDULE_RECORDING_DELETION") {
      sendResponse(await scheduleRecordingDeletion(message.recordingId));
      return;
    }

    if (message.type === "AUTO_DOWNLOAD_HANDLED") {
      // Do not let a late result-tab write recreate an already acknowledged job.
      await resultTabLaunchPromise?.catch(() => {});
      const response = await finishResultDelivery(message.recordingId);
      sendResponse(response);
      await ensureCompletedRecordingResult();
      return;
    }

    if (message.type === "BACKGROUND_RESULT") {
      const url = new URL(sender.url ?? "about:blank");
      const page = new URL(chrome.runtime.getURL("result/result.html"));
      const job = await pendingSave(message.recordingId);
      const state = job?.state ?? await loadRecordingState();
      if (sender.tab || url.origin !== page.origin || url.pathname !== page.pathname || url.searchParams.get("background") !== "1"
        || url.searchParams.get("id") !== message.recordingId || state.status !== RECORDING_STATUS.completed || state.recordingId !== message.recordingId) {
        sendResponse(fail("백그라운드 저장 요청을 확인하지 못했습니다."));
        return;
      }
      if (message.action === "settings") {
        sendResponse(ok(job?.settings ?? (await loadAppState()).settings));
      } else if (message.action === "download") {
        if (!message.url.startsWith(`blob:${page.origin}/`)) {
          sendResponse(fail("다운로드 주소가 올바르지 않습니다."));
          return;
        }
        sendResponse(ok(await chrome.downloads.download({ url: message.url, filename: message.filename, conflictAction: "uniquify", saveAs: false })));
      } else if (message.action === "downloadStatus") {
        const [item] = await chrome.downloads.search({ id: message.downloadId });
        sendResponse(ok(item?.state ?? "interrupted"));
      } else {
        // Serialize with document creation and any simultaneous retry alarm.
        await resultTabLaunchPromise;
        sendResponse(await ensureCompletedRecordingResult() ? ok() : fail("저장 결과를 확인하지 못했습니다."));
      }
      return;
    }

    message satisfies never;
    sendResponse(fail(UNSUPPORTED_RUNTIME_MESSAGE));
  })().catch((error: unknown) => {
    sendResponse(fail(error instanceof Error ? error.message : "요청을 처리하지 못했습니다."));
  });

  return true;
});

void restoreScheduledRecordingDeletions().catch(() => {});
