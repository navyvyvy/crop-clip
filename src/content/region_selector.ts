import { createRecordingController } from "./recording_controller.js";
import { createOpeningCapture } from "./recording_opening.js";
import { canUseSoftwareRecording } from "./software_recording.js";
import { computeDirectLayout, type DirectCrop } from "./crop_layout.js";
import { getPlayerRecordingState, type PlayerRecordingState } from "./player_state.js";
import { canvasToBlob } from "../shared/canvas.js";
import type { ContentCommand, MessageResponse, PlaybackSource, RecordingControlMessage, RecordingProgress, RuntimeMessage } from "../shared/messages.js";
import { getRegionLimit, normalizeRecordingState, normalizeRegion, normalizeRegions, normalizeSettings } from "../shared/normalize.js";
import { getShortcutKey, isEditableShortcutTarget } from "../shared/shortcuts.js";
import { loadAppState } from "../shared/storage.js";
import { formatRecordingTimer, MILLISECONDS_PER_SECOND } from "../shared/time_range.js";
import { RECORDING_STATUS, RECORDING_MODE, DEFAULT_MULTI_REGION_COUNT, DEFAULT_SEEK_SECONDS, DEFAULT_SETTINGS, DEFAULT_SHORTCUT_KEYS as DEFAULT_CONTENT_SHORTCUT_KEYS, type AppState, type RegionSelection, type Settings, type ShortcutAction, type ShortcutKeys } from "../shared/types.js";

(() => {
  // The build bundles shared imports into one classic content script.
  const isChzzkPage = location.hostname === "chzzk.naver.com" || location.hostname.endsWith(".chzzk.naver.com");
  const isChzzkClipEditorPage = (): boolean => isChzzkPage && location.pathname.startsWith("/clip-editor");

  const CONTENT_SCRIPT_BOOT_KEY = "__cropClipRegionSelectorBooted";
  const contentScriptGlobal = globalThis as typeof globalThis & { [CONTENT_SCRIPT_BOOT_KEY]?: boolean };

  if (contentScriptGlobal[CONTENT_SCRIPT_BOOT_KEY]) {
    return;
  }
  contentScriptGlobal[CONTENT_SCRIPT_BOOT_KEY] = true;
  document.getElementById("crop-clip-style")?.remove();

const OVERLAY_ID = "crop-clip-overlay";
const BORDER_ID = "crop-clip-border";
const BORDER_CLASS = "crop-clip-border";
const SEEK_FEEDBACK_ID = "crop-clip-seek-feedback";
const SCREENSHOT_STACK_ID = "crop-clip-screenshot-stack";
const RESIZE_MAGNIFIER_ID = "crop-clip-resize-magnifier";
const MIN_REGION_DIMENSION_PX = 50;
const BORDER_WIDTH = 2;
const RESIZE_MAGNIFIER_WIDTH = 112;
const RESIZE_MAGNIFIER_HEIGHT = 84;
const RESIZE_MAGNIFIER_BORDER = 2;
const RESIZE_MAGNIFIER_SAMPLE_WIDTH = 28;
const RESIZE_MAGNIFIER_SAMPLE_HEIGHT = 21;
const SNAP_DISTANCE = 10;

const VIDEO_FRAME_READY_TIMEOUT_MS = 3_000;
const CHZZK_TOOL_DISCOVERY_INTERVAL_MS = 500;
const SEEK_FEEDBACK_DURATION_MS = 650;
const CROP_ACCENT = "#5bd6bf";
const CROP_SECONDARY = "#5bb0d6";
const CROP_REGION_COLORS = [CROP_ACCENT, CROP_SECONDARY, "#49c7e6", "#7be0b2"];
const MAX_SCREENSHOT_PREVIEWS = 8;
const MAX_STREAMER_NAME_LENGTH = 60;
const SCREENSHOT_STACK_VIEWPORT_GUTTER_PX = 80;
const PLAYER_TOOL_VERTICAL_TOLERANCE_PX = 48;
const PLAYER_BUTTON_ROW_TOLERANCE_PX = 24;
const FLOATING_UI_VIEWPORT_PADDING_PX = 8;
const MAGNIFIER_POINTER_OFFSET_PX = 18;
const SCREENSHOT_STACK_OFFSET_PX = 10;

const VISIBLE_VIDEO_SCORE_WEIGHT = 4;
const VIDEO_FRAME_SCORE_WEIGHT = 2;

const CHZZK_RECORD_BUTTON_ID = "crop-clip-chzzk-record-button";
const CHZZK_RECORD_TIME_ID = "crop-clip-chzzk-record-time";
const CHZZK_CANCEL_BUTTON_ID = "crop-clip-chzzk-cancel-button";
const CHZZK_SCREENSHOT_BUTTON_ID = "crop-clip-chzzk-screenshot-button";
const CHZZK_TOOL_BUTTON_ID = "crop-clip-chzzk-tool-button";
const CHZZK_TOOL_BUTTON_CLASS = "pzp-button pzp-pc-setting-button pzp-pc__setting-button pzp-pc-ui-button crop-clip-pzp-button";
const CHZZK_NATIVE_BUTTON_SELECTOR = ".pzp-button, button[class*='pzp'][class*='button'], [role='button'][class*='pzp'][class*='button']";
const CHZZK_BUTTON_HOST_SELECTOR = [
  ".pzp-pc__bottom-buttons-right",
  ".pzp-pc-ui-bottom__right",
  "[class*='pzp'][class*='bottom'][class*='right']",
  "[class*='pzp'][class*='control'][class*='right']",
].join(",");
const PLAYER_TOOL_LABEL = "녹화 영역 선택";

type GuideSide = "n" | "s" | "w" | "e";
type RegionGeometryResponse = MessageResponse<RegionSelection>;
type RegionGeometriesResponse = MessageResponse<RegionSelection[]>;

let currentOverlay: HTMLDivElement | null = null;
let currentBorder: HTMLDivElement | null = null;
let currentRegion: RegionSelection | null = null;
let currentRegions: RegionSelection[] = [];
let currentBorders = new Map<number, HTMLDivElement>();
let activeRegionIndex = 0;
let selectionActive = false;
let multiRegionEnabled = false;
let multiRegionMaxCount = DEFAULT_MULTI_REGION_COUNT;
let fullRecordButtonEnabled = false;
let showRecordingSize = false;
let fullScreenshotButtonEnabled = false;
let seekEnabled = false;
let seekSeconds = DEFAULT_SEEK_SECONDS;
let streamerFilenameEnabled = false;
let shortcutsEnabled = false;
let shortcutKeys: ShortcutKeys = DEFAULT_CONTENT_SHORTCUT_KEYS;
let removeSelectionHandlers: (() => void) | null = null;
let removeBorderHandlers: (() => void) | null = null;
let currentRecordingState: PlayerRecordingState = { status: RECORDING_STATUS.idle };
let preparedRecordingId: string | undefined;
let playerSettings: Settings = DEFAULT_SETTINGS;
const openingCapture = createOpeningCapture(handleDetachedPlayer, (video, settings, full) => {
  if (full) return computeDirectLayout([{ x: 0, y: 0, width: video.videoWidth, height: video.videoHeight }], true);
  const regions = settings.enableMultiRegion ? getCurrentRegionGeometries() : [getCurrentRegionGeometry()];
  const crops = regions.map(region => region && computeDirectCropFromSelection(region, video))
    .filter((crop): crop is DirectCrop => !!crop);
  return crops.length ? computeDirectLayout(crops, true) : undefined;
});
type RecordingControlCommand = RecordingControlMessage["type"];
let recordingCommandInFlight: RecordingControlCommand | null = null;
let restartAfterStop: { full: boolean; playback?: PlaybackSource } | undefined;
let pendingRecordingTerminalCommand: "STOP_RECORDING" | "CANCEL_RECORDING" | null = null;
let storedStateRevision = 0;
let chzzkToolObserver: MutationObserver | null = null;
let observedChzzkToolHost: HTMLElement | null = null;
let chzzkToolDiscoveryTimerId: number | null = null;
let chzzkToolSyncFrame: number | null = null;
let chzzkRecordTimerId: number | null = null;
let seekFeedbackTimerId: number | null = null;
let screenshotPreviewRevision = 0;
let regionLayoutObserver: ResizeObserver | null = null;
let regionLayoutVideo: HTMLVideoElement | null = null;
let regionLayoutSyncFrame: number | null = null;

const {
  getDirectRecording, getRecordingElapsedMs, hasRecording, isSaving, checkDirectRecordingEncoder, prepareDirectRecordingEncoder, playbackUsesHevc,
  startDirectRecording, stopDirectRecording, cancelDirectRecording, stopDirectRecordingForUnload,
} = createRecordingController({
  findPrimaryVideoElement, waitForCurrentVideoFrame, computeDirectCropFromSelection, buildBaseName,
  handleDetachedPlayer, sendRuntimeMessage, showPlayerFeedback, syncRecordingCommandButtons, loadState,
  renderRecordingState(state) {
    currentRecordingState = state;
    showSelectionBorders(currentRegions);
    requestChzzkToolSync();
  },
});

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isExtensionContextAvailable(): boolean {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

function handleDetachedPlayer(video: HTMLVideoElement): void {
  openingCapture.detach(video);
  if (regionLayoutVideo === video) stopRegionLayoutWatch();
  stopDirectRecordingForUnload(video);
}

function waitForCurrentVideoFrame(video: HTMLVideoElement): Promise<boolean> {
  const isReady = () => video.isConnected
    && !video.seeking
    && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    && video.videoWidth > 0
    && video.videoHeight > 0;
  if (isReady()) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    const events = ["seeked", "loadeddata", "canplay"] as const;
    const finish = (ready: boolean) => {
      window.clearTimeout(timeoutId);
      events.forEach((eventName) => video.removeEventListener(eventName, check));
      resolve(ready);
    };
    const check = () => {
      if (isReady()) {
        finish(true);
      }
    };
    const timeoutId = window.setTimeout(() => finish(isReady()), VIDEO_FRAME_READY_TIMEOUT_MS);
    events.forEach((eventName) => video.addEventListener(eventName, check));
    check();
  });
}

function getRenderedVideoRect(video: HTMLVideoElement): { rect: DOMRect; fit: "fill" | "uniform" } {
  const elementRect = video.getBoundingClientRect();
  const style = getComputedStyle(video);
  const objectFit = style.objectFit || "fill";
  if (objectFit === "fill" || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return { rect: elementRect, fit: "fill" };
  }

  const scaleX = elementRect.width / video.videoWidth;
  const scaleY = elementRect.height / video.videoHeight;
  const scale = objectFit === "none" ? 1
    : objectFit === "cover" ? Math.max(scaleX, scaleY)
    : Math.min(scaleX, scaleY, objectFit === "scale-down" ? 1 : Infinity);
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  const position = (style.objectPosition || "").match(/^(-?[\d.]+)(%|px) (-?[\d.]+)(%|px)$/);
  // shortcut: complex positions use the center, until the player uses edge offsets or calc().
  const left = elementRect.left + (position
    ? Number(position[1]) * (position[2] === "%" ? (elementRect.width - width) / 100 : 1)
    : (elementRect.width - width) / 2);
  const top = elementRect.top + (position
    ? Number(position[3]) * (position[4] === "%" ? (elementRect.height - height) / 100 : 1)
    : (elementRect.height - height) / 2);

  return {
    rect: new DOMRect(left, top, width, height),
    fit: "uniform",
  };
}

function getVideoSelectionRect(renderedRect: DOMRect | null = getVideoRenderedViewportRect()): DOMRect | null {
  if (!renderedRect) {
    return null;
  }

  const elementRect = findPrimaryVideoElement()?.getBoundingClientRect() ?? renderedRect;
  const left = Math.max(renderedRect.left, elementRect.left, 0);
  const top = Math.max(renderedRect.top, elementRect.top, 0);
  const right = Math.min(renderedRect.right, elementRect.right, window.innerWidth);
  const bottom = Math.min(renderedRect.bottom, elementRect.bottom, window.innerHeight);
  if (right - left <= 0 || bottom - top <= 0) {
    return null;
  }

  return new DOMRect(left, top, right - left, bottom - top);
}

function getVideoRenderedViewportRect(): DOMRect | null {
  const video = findPrimaryVideoElement();
  return video ? getRenderedVideoRect(video).rect : null;
}

function buildRegionSelection(
  x: number,
  y: number,
  width: number,
  height: number,
  renderedRect: DOMRect | null = getVideoRenderedViewportRect(),
): RegionSelection {
  const relativeX = renderedRect && renderedRect.width > 0 ? clamp((x - renderedRect.left) / renderedRect.width, 0, 1) : 0;
  const relativeY = renderedRect && renderedRect.height > 0 ? clamp((y - renderedRect.top) / renderedRect.height, 0, 1) : 0;
  const relative =
    renderedRect && renderedRect.width > 0 && renderedRect.height > 0
      ? {
          x: relativeX,
          y: relativeY,
          width: clamp(width / renderedRect.width, 0, 1 - relativeX),
          height: clamp(height / renderedRect.height, 0, 1 - relativeY),
        }
      : undefined;

  return {
    x,
    y,
    width,
    height,
    ...(relative ? { videoRelative: relative } : {}),
  };
}

function resolveRegionToViewport(
  region: RegionSelection,
  renderedRect: DOMRect | null = getVideoRenderedViewportRect(),
): RegionSelection {
  const relative = region.videoRelative;
  if (!renderedRect || !relative) {
    const bounds = getVideoSelectionRect(renderedRect);
    return bounds ? clampRegionToRect(region, bounds, renderedRect) : region;
  }

  return buildRegionSelection(
    renderedRect.left + renderedRect.width * relative.x,
    renderedRect.top + renderedRect.height * relative.y,
    renderedRect.width * relative.width,
    renderedRect.height * relative.height,
    renderedRect,
  );
}

function clampRegionToRect(region: RegionSelection, rect: DOMRect, renderedRect: DOMRect | null = getVideoRenderedViewportRect()): RegionSelection {
  const width = Math.min(region.width, rect.width);
  const height = Math.min(region.height, rect.height);
  return buildRegionSelection(clamp(region.x, rect.left, rect.right - width), clamp(region.y, rect.top, rect.bottom - height), width, height, renderedRect);
}

function regionEdges(region: RegionSelection): { left: number; top: number; right: number; bottom: number } {
  return {
    left: region.x,
    top: region.y,
    right: region.x + region.width,
    bottom: region.y + region.height,
  };
}

function computeResizedEdges(
  start: { left: number; top: number; right: number; bottom: number },
  edge: string,
  dx: number,
  dy: number,
  bounds: { left: number; top: number; right: number; bottom: number },
  minWidth: number,
  minHeight: number,
  preserveRatio: boolean,
  fromCenter: boolean,
): { left: number; top: number; right: number; bottom: number } {
  const startWidth = start.right - start.left;
  const startHeight = start.bottom - start.top;
  const centerX = (start.left + start.right) / 2;
  const centerY = (start.top + start.bottom) / 2;
  const multiplier = fromCenter ? 2 : 1;
  const changesWidth = edge.includes("w") || edge.includes("e");
  const changesHeight = edge.includes("n") || edge.includes("s");
  let width = startWidth + (edge.includes("e") ? dx : edge.includes("w") ? -dx : 0) * multiplier;
  let height = startHeight + (edge.includes("s") ? dy : edge.includes("n") ? -dy : 0) * multiplier;

  width = Math.max(minWidth, width);
  height = Math.max(minHeight, height);
  if (preserveRatio) {
    const widthScale = width / startWidth;
    const heightScale = height / startHeight;
    const requestedScale = changesWidth && (!changesHeight || Math.abs(widthScale - 1) >= Math.abs(heightScale - 1))
      ? widthScale
      : heightScale;
    const scale = Math.max(requestedScale, minWidth / startWidth, minHeight / startHeight);
    width = startWidth * scale;
    height = startHeight * scale;
  }

  const maxWidth = fromCenter || !changesWidth
    ? 2 * Math.min(centerX - bounds.left, bounds.right - centerX)
    : edge.includes("w") ? start.right - bounds.left : bounds.right - start.left;
  const maxHeight = fromCenter || !changesHeight
    ? 2 * Math.min(centerY - bounds.top, bounds.bottom - centerY)
    : edge.includes("n") ? start.bottom - bounds.top : bounds.bottom - start.top;
  if (preserveRatio) {
    const scale = Math.min(1, maxWidth / width, maxHeight / height);
    width *= scale;
    height *= scale;
  } else {
    width = Math.min(width, maxWidth);
    height = Math.min(height, maxHeight);
  }

  const left = fromCenter || !changesWidth ? centerX - width / 2 : edge.includes("w") ? start.right - width : start.left;
  const top = fromCenter || !changesHeight ? centerY - height / 2 : edge.includes("n") ? start.bottom - height : start.top;
  return { left, top, right: left + width, bottom: top + height };
}

function getResizeFocusPoint(region: RegionSelection, edge: string, clientX: number, clientY: number): { x: number; y: number } {
  const { left, top, right, bottom } = regionEdges(region);
  return {
    x: edge.includes("w") ? left : edge.includes("e") ? right : clamp(clientX, left, right),
    y: edge.includes("n") ? top : edge.includes("s") ? bottom : clamp(clientY, top, bottom),
  };
}

function regionsOverlap(a: RegionSelection, b: RegionSelection): boolean {
  const ae = regionEdges(a);
  const be = regionEdges(b);
  return ae.left < be.right && ae.right > be.left && ae.top < be.bottom && ae.bottom > be.top;
}

function collidesWithOtherRegion(region: RegionSelection, index: number, renderedRect: DOMRect | null = getVideoRenderedViewportRect()): boolean {
  return currentRegions.some((item, itemIndex) => itemIndex !== index && regionsOverlap(resolveRegionToViewport(item, renderedRect), region));
}

function getActiveRegion(): RegionSelection | null {
  return currentRegions[activeRegionIndex] ?? currentRegions[0] ?? null;
}

function setActiveRegion(index: number): void {
  activeRegionIndex = clamp(index, 0, Math.max(0, currentRegions.length - 1));
  currentRegion = getActiveRegion();
  syncBorderState();
}

function computeDirectCrop(region: RegionSelection, video: HTMLVideoElement): DirectCrop | null {
  const rendered = getRenderedVideoRect(video);
  const regionLeft = region.x;
  const regionTop = region.y;
  const regionRight = region.x + region.width;
  const regionBottom = region.y + region.height;
  const cropLeft = clamp(regionLeft, rendered.rect.left, rendered.rect.right);
  const cropTop = clamp(regionTop, rendered.rect.top, rendered.rect.bottom);
  const cropRight = clamp(regionRight, rendered.rect.left, rendered.rect.right);
  const cropBottom = clamp(regionBottom, rendered.rect.top, rendered.rect.bottom);

  if (cropRight <= cropLeft || cropBottom <= cropTop) {
    return null;
  }

  if (rendered.fit === "fill") {
    const elementRect = rendered.rect;
    const scaleX = video.videoWidth / elementRect.width;
    const scaleY = video.videoHeight / elementRect.height;
    const x = clamp(Math.round((cropLeft - elementRect.left) * scaleX), 0, Math.max(0, video.videoWidth - 1));
    const y = clamp(Math.round((cropTop - elementRect.top) * scaleY), 0, Math.max(0, video.videoHeight - 1));
    const right = clamp(Math.round((cropRight - elementRect.left) * scaleX), x + 1, video.videoWidth);
    const bottom = clamp(Math.round((cropBottom - elementRect.top) * scaleY), y + 1, video.videoHeight);
    return { x, y, width: right - x, height: bottom - y };
  }

  const scale = video.videoWidth / rendered.rect.width;
  const x = clamp(Math.round((cropLeft - rendered.rect.left) * scale), 0, Math.max(0, video.videoWidth - 1));
  const y = clamp(Math.round((cropTop - rendered.rect.top) * scale), 0, Math.max(0, video.videoHeight - 1));
  const right = clamp(Math.round((cropRight - rendered.rect.left) * scale), x + 1, video.videoWidth);
  const bottom = clamp(Math.round((cropBottom - rendered.rect.top) * scale), y + 1, video.videoHeight);
  return { x, y, width: right - x, height: bottom - y };
}

function computeDirectCropFromSelection(region: RegionSelection, video: HTMLVideoElement): DirectCrop | null {
  const relative = region.videoRelative;
  if (!relative) {
    return computeDirectCrop(resolveRegionToViewport(region), video);
  }

  const x = clamp(Math.round(relative.x * video.videoWidth), 0, Math.max(0, video.videoWidth - 1));
  const y = clamp(Math.round(relative.y * video.videoHeight), 0, Math.max(0, video.videoHeight - 1));
  const right = clamp(Math.round((relative.x + relative.width) * video.videoWidth), x + 1, video.videoWidth);
  const bottom = clamp(Math.round((relative.y + relative.height) * video.videoHeight), y + 1, video.videoHeight);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

function getActiveRegionLimit(): number {
  return getRegionLimit({ enableMultiRegion: multiRegionEnabled, multiRegionMaxCount });
}

function buildBaseName(startedAt = Date.now()): string {
  const date = new Date(startedAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  const rawName = streamerFilenameEnabled ? getStreamerName() : "";
  const prefix = rawName ? sanitizeFilenamePart(rawName) || "cropClip" : "cropClip";
  return `${prefix}_${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function sanitizeFilenamePart(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, "_").trim().slice(0, MAX_STREAMER_NAME_LENGTH);
}

function getStreamerNameFromTitle(title: string): string {
  return title.split(/[-|]/)[0]?.trim() ?? "";
}

function getStreamerName(): string {
  const title = document.querySelector<HTMLMetaElement>('meta[property="og:title"]')?.content || document.title;
  const titleName = getStreamerNameFromTitle(title);
  if (titleName) {
    return titleName;
  }

  const selectors = [
    "[class*='channel'][class*='name']",
    "[class*='profile'][class*='name']",
    "[class*='live'][class*='name']",
  ];
  for (const selector of selectors) {
    const text = document.querySelector<HTMLElement>(selector)?.textContent?.trim();
    if (text && text.length <= MAX_STREAMER_NAME_LENGTH) {
      return text;
    }
  }

  return getStreamerNameFromTitle(document.title);
}

function getCameraIconSvg(): string {
  return `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path d="M7.5 7.5L9 5.5H15L16.5 7.5H19C20.1 7.5 21 8.4 21 9.5V18C21 19.1 20.1 20 19 20H5C3.9 20 3 19.1 3 18V9.5C3 8.4 3.9 7.5 5 7.5H7.5Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
      <circle cx="12" cy="13.5" r="3.2" stroke="currentColor" stroke-width="2"/>
    </svg>
  `;
}

function getDownloadIconSvg(): string {
  return `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path d="M12 4V15M12 15L7.5 10.5M12 15L16.5 10.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M5 19H19" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    </svg>
  `;
}

function getTrashIconSvg(): string {
  return `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path d="M5 7H19" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
      <path d="M10 11V17M14 11V17" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
      <path d="M8 7L9 4H15L16 7" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
      <path d="M7 7L8 20H16L17 7" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
    </svg>
  `;
}

function getMoveIconSvg(): string {
  return `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path d="M12 3V21M12 3L8.5 6.5M12 3L15.5 6.5M12 21L8.5 17.5M12 21L15.5 17.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M3 12H21M3 12L6.5 8.5M3 12L6.5 15.5M21 12L17.5 8.5M21 12L17.5 15.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
}

function getPlusIconSvg(): string {
  return `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path d="M12 5V19M5 12H19" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
    </svg>
  `;
}

function getCloseIconSvg(): string {
  return `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path d="M7 7L17 17M17 7L7 17" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
    </svg>
  `;
}

function getRegionToolbarHtml(): string {
  return `
    <div class="region-toolbar">
      <span class="record-time" hidden>00:00</span>
      <button class="region-tool record-region" type="button" aria-label="녹화 시작" title="녹화 시작">${getRecordIconSvg(false)}</button>
      <button class="region-tool cancel-recording" type="button" aria-label="녹화 취소" title="녹화 취소" hidden>${getTrashIconSvg()}</button>
      <button class="region-tool add-region" type="button" aria-label="영역 추가" title="영역 추가">${getPlusIconSvg()}</button>
      <button class="region-tool screenshot-region" type="button" aria-label="스크린샷" title="스크린샷">${getCameraIconSvg()}</button>
      <button class="region-tool move-region" type="button" aria-label="영역 이동" title="영역 이동">${getMoveIconSvg()}</button>
      <button class="region-tool clear-region" type="button" aria-label="영역 해제" title="영역 해제">${getCloseIconSvg()}</button>
    </div>
  `;
}

function hideResizeMagnifier(): void {
  document.getElementById(RESIZE_MAGNIFIER_ID)?.remove();
}

function updateResizeMagnifier(video: HTMLVideoElement, clientX: number, clientY: number, renderedRect?: DOMRect): void {
  if (video.videoWidth <= 0 || video.videoHeight <= 0) {
    hideResizeMagnifier();
    return;
  }

  const rendered = renderedRect ?? getRenderedVideoRect(video).rect;
  if (clientX < rendered.left || clientX > rendered.right || clientY < rendered.top || clientY > rendered.bottom) {
    hideResizeMagnifier();
    return;
  }

  let magnifier = document.getElementById(RESIZE_MAGNIFIER_ID) as HTMLDivElement | null;
  if (!magnifier) {
    magnifier = document.createElement("div");
    magnifier.id = RESIZE_MAGNIFIER_ID;
    magnifier.style.setProperty("--crop-clip-magnifier-width", `${RESIZE_MAGNIFIER_WIDTH}px`);
    magnifier.style.setProperty("--crop-clip-magnifier-height", `${RESIZE_MAGNIFIER_HEIGHT}px`);
    magnifier.style.setProperty("--crop-clip-magnifier-border-width", `${RESIZE_MAGNIFIER_BORDER}px`);
    magnifier.innerHTML = `<canvas width="${RESIZE_MAGNIFIER_SAMPLE_WIDTH}" height="${RESIZE_MAGNIFIER_SAMPLE_HEIGHT}"></canvas>`;
    document.body.appendChild(magnifier);
  }
  const canvas = magnifier.querySelector("canvas");
  const context = canvas?.getContext("2d", { alpha: false });
  if (!canvas || !context) {
    hideResizeMagnifier();
    return;
  }

  const sourceX = (clientX - rendered.left) / rendered.width * video.videoWidth;
  const sourceY = (clientY - rendered.top) / rendered.height * video.videoHeight;
  const sampleX = Math.round(sourceX - canvas.width / 2);
  const sampleY = Math.round(sourceY - canvas.height / 2);
  const sourceLeft = clamp(sampleX, 0, video.videoWidth);
  const sourceTop = clamp(sampleY, 0, video.videoHeight);
  const sourceRight = clamp(sampleX + canvas.width, 0, video.videoWidth);
  const sourceBottom = clamp(sampleY + canvas.height, 0, video.videoHeight);
  const sampleWidth = sourceRight - sourceLeft;
  const sampleHeight = sourceBottom - sourceTop;
  try {
    context.imageSmoothingEnabled = false;
    context.fillStyle = "#000";
    context.fillRect(0, 0, canvas.width, canvas.height);
    if (sampleWidth > 0 && sampleHeight > 0) {
      context.drawImage(video, sourceLeft, sourceTop, sampleWidth, sampleHeight, sourceLeft - sampleX, sourceTop - sampleY, sampleWidth, sampleHeight);
    }
  } catch {
    hideResizeMagnifier();
    return;
  }

  const width = RESIZE_MAGNIFIER_WIDTH + RESIZE_MAGNIFIER_BORDER * 2;
  const height = RESIZE_MAGNIFIER_HEIGHT + RESIZE_MAGNIFIER_BORDER * 2;
  const preferredLeft = clientX + MAGNIFIER_POINTER_OFFSET_PX + width <= window.innerWidth
    ? clientX + MAGNIFIER_POINTER_OFFSET_PX
    : clientX - width - MAGNIFIER_POINTER_OFFSET_PX;
  const preferredTop = clientY - height - MAGNIFIER_POINTER_OFFSET_PX >= 0
    ? clientY - height - MAGNIFIER_POINTER_OFFSET_PX
    : clientY + MAGNIFIER_POINTER_OFFSET_PX;
  magnifier.style.left = `${clamp(preferredLeft, FLOATING_UI_VIEWPORT_PADDING_PX, Math.max(FLOATING_UI_VIEWPORT_PADDING_PX, window.innerWidth - width - FLOATING_UI_VIEWPORT_PADDING_PX))}px`;
  magnifier.style.top = `${clamp(preferredTop, FLOATING_UI_VIEWPORT_PADDING_PX, Math.max(FLOATING_UI_VIEWPORT_PADDING_PX, window.innerHeight - height - FLOATING_UI_VIEWPORT_PADDING_PX))}px`;
}

function positionScreenshotStack(stack: HTMLElement, rect = getVideoSelectionRect()): void {
  const left = rect ? rect.left + SCREENSHOT_STACK_OFFSET_PX : SCREENSHOT_STACK_OFFSET_PX;
  const top = rect ? rect.top + SCREENSHOT_STACK_OFFSET_PX : SCREENSHOT_STACK_OFFSET_PX;
  stack.style.left = `${clamp(left, FLOATING_UI_VIEWPORT_PADDING_PX, Math.max(FLOATING_UI_VIEWPORT_PADDING_PX, window.innerWidth - SCREENSHOT_STACK_VIEWPORT_GUTTER_PX))}px`;
  stack.style.top = `${clamp(top, FLOATING_UI_VIEWPORT_PADDING_PX, Math.max(FLOATING_UI_VIEWPORT_PADDING_PX, window.innerHeight - SCREENSHOT_STACK_VIEWPORT_GUTTER_PX))}px`;
}

function getScreenshotStack(): HTMLDivElement {
  let stack = document.getElementById(SCREENSHOT_STACK_ID) as HTMLDivElement | null;
  if (!stack) {
    stack = document.createElement("div");
    stack.id = SCREENSHOT_STACK_ID;
    document.body.appendChild(stack);
  }

  positionScreenshotStack(stack);
  return stack;
}

function removeScreenshotCard(card: HTMLElement): void {
  if (card.dataset.objectUrl) {
    URL.revokeObjectURL(card.dataset.objectUrl);
  }
  const stack = card.parentElement;
  card.remove();
  if (stack?.childElementCount === 0) {
    stack.remove();
  }
}

function showScreenshotPreview(blob: Blob): void {
  const stack = getScreenshotStack();
  const objectUrl = URL.createObjectURL(blob);
  const filename = `${buildBaseName()}_screenshot.png`;
  const card = document.createElement("div");
  card.className = "screenshot-card";
  card.dataset.objectUrl = objectUrl;
  card.style.zIndex = String(Math.max(0, ...Array.from(stack.children, (item) => Number(getComputedStyle(item).zIndex) || 0)) + 1);
  card.innerHTML = `
    <img alt="스크린샷 미리보기" src="${objectUrl}">
    <div class="screenshot-actions">
      <button class="screenshot-action save" type="button" aria-label="스크린샷 저장" title="스크린샷 저장">${getDownloadIconSvg()}</button>
      <button class="screenshot-action close" type="button" aria-label="스크린샷 닫기" title="스크린샷 닫기">${getCloseIconSvg()}</button>
    </div>
  `;

  card.querySelector<HTMLButtonElement>(".save")?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.click();
  });
  card.querySelector<HTMLButtonElement>(".close")?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    removeScreenshotCard(card);
  });

  stack.prepend(card);
  while (stack.childElementCount > MAX_SCREENSHOT_PREVIEWS) {
    const oldest = stack.lastElementChild;
    if (!(oldest instanceof HTMLElement)) {
      break;
    }
    removeScreenshotCard(oldest);
  }
}

function screenshotFailure(message: string, alertOnError: boolean): MessageResponse {
  if (alertOnError) {
    window.alert(message);
  }
  return { ok: false, error: message };
}

async function captureScreenshot(region: RegionSelection | null, missingMessage: string, alertOnError = true): Promise<MessageResponse> {
  if (isChzzkClipEditorPage()) {
    return { ok: false, error: "클립 편집 화면에서는 스크린샷을 찍을 수 없습니다." };
  }
  const previewRevision = screenshotPreviewRevision;
  const video = findPrimaryVideoElement();
  if (!region || !video) {
    return screenshotFailure(missingMessage, alertOnError);
  }

  if (!await waitForCurrentVideoFrame(video)) {
    return screenshotFailure("영상 프레임이 아직 준비되지 않았습니다. 잠시 후 다시 시도하세요.", alertOnError);
  }

  const crop = computeDirectCrop(region, video);
  if (!crop) {
    return screenshotFailure("선택 영역이 영상 밖에 있습니다.", alertOnError);
  }

  const canvas = document.createElement("canvas");
  canvas.width = crop.width;
  canvas.height = crop.height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) {
    return screenshotFailure("스크린샷 캔버스를 만들지 못했습니다.", alertOnError);
  }

  try {
    context.drawImage(video, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
    const blob = await canvasToBlob(canvas, "image/png");
    if (previewRevision !== screenshotPreviewRevision || isChzzkClipEditorPage()) {
      return { ok: false, error: "화면이 바뀌어 스크린샷을 취소했습니다." };
    }
    showScreenshotPreview(blob);
    return { ok: true };
  } catch {
    return screenshotFailure("이 영상은 브라우저 보안 제한으로 스크린샷 저장을 지원하지 않습니다.", alertOnError);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function captureRegionScreenshot(): Promise<MessageResponse> {
  return await captureScreenshot(getCurrentRegionGeometry(), "스크린샷을 찍을 영역을 찾지 못했습니다.");
}

async function captureFullScreenshot(alertOnError = true): Promise<MessageResponse> {
  return await captureScreenshot(getPlayerRegionGeometry(), "스크린샷을 찍을 비디오 영역을 찾지 못했습니다.", alertOnError);
}

function prepareEncoderDuringPlayback(event?: Event): void {
  if (isChzzkClipEditorPage() || (event && !(event.target instanceof HTMLVideoElement))) return;
  document.removeEventListener("playing", prepareEncoderDuringPlayback, true);
  void checkDirectRecordingEncoder().catch(() => {});
}

function beginRecordingInput(full: boolean): PlaybackSource | undefined {
  const video = findPrimaryVideoElement();
  if (!video) return;
  const playback = { src: video.currentSrc, position: video.currentTime, requestedAt: Date.now() };
  openingCapture.begin(video, playback, playerSettings, full);
  return playback;
}

async function runRecordingCommand(type: RecordingControlCommand, recordingId?: string, playback?: PlaybackSource): Promise<void> {
  if (recordingCommandInFlight) {
    const starting = recordingCommandInFlight === "START_RECORDING" || recordingCommandInFlight === "START_FULL_RECORDING";
    if (starting && (type === recordingCommandInFlight || type === "STOP_RECORDING" || type === "CANCEL_RECORDING")) {
      // Keep one terminal request; repeated inputs must never queue a new recording.
      pendingRecordingTerminalCommand = type === "CANCEL_RECORDING" ? type : pendingRecordingTerminalCommand ?? "STOP_RECORDING";
      syncRecordingCommandButtons();
      showPlayerFeedback(pendingRecordingTerminalCommand === "CANCEL_RECORDING" ? "녹화 시작 후 취소합니다." : "녹화 시작 후 정지합니다.");
    } else {
      showPlayerFeedback("녹화 명령을 처리 중입니다. 잠시 후 다시 눌러 주세요.");
    }
    return;
  }

  if (currentRecordingState.recordingElsewhere) {
    showPlayerFeedback("다른 탭에서 녹화 중입니다.");
    return;
  }

  if (type === "CANCEL_RECORDING" && !recordingId) return;
  if (type === "START_FULL_RECORDING" || type === "START_RECORDING") playback ??= beginRecordingInput(type === "START_FULL_RECORDING");
  recordingCommandInFlight = type;
  let succeeded = false;
  let startedRecordingId: string | undefined;
  try {
    syncRecordingCommandButtons();
    showPlayerFeedback(type === "STOP_RECORDING" ? "녹화를 종료하고 저장 중입니다."
      : type === "CANCEL_RECORDING" ? "녹화를 취소 중입니다." : "녹화를 시작 중입니다.");
    const message: RecordingControlMessage = type === "START_FULL_RECORDING" || type === "START_RECORDING"
      ? { type, playback }
      : { type, recordingId };
    const response = type === "STOP_RECORDING" && getDirectRecording()
      ? await stopDirectRecording(recordingId)
      : await sendRuntimeMessage<{ recordingId: string }>(message);
    if (!response.ok) throw new Error(response.error);
    if (type === "START_RECORDING" || type === "START_FULL_RECORDING") {
      startedRecordingId = response.data?.recordingId;
    }
    succeeded = true;
  } finally {
    if (!succeeded && playback) openingCapture.cancel(playback);
    const pending = pendingRecordingTerminalCommand;
    pendingRecordingTerminalCommand = null;
    recordingCommandInFlight = null;
    if (type === "STOP_RECORDING" && restartAfterStop !== undefined) {
      const next = restartAfterStop;
      restartAfterStop = undefined;
      if (succeeded) await runRecordingCommand(next.full ? "START_FULL_RECORDING" : "START_RECORDING", undefined, next.playback);
      else if (next.playback) openingCapture.cancel(next.playback);
    } else if (succeeded && pending && (pending !== "CANCEL_RECORDING" || startedRecordingId)) {
      await runRecordingCommand(pending, startedRecordingId);
    }
    else syncRecordingCommandButtons();
  }
}

async function toggleRecording(full = false): Promise<void> {
  if (recordingCommandInFlight === "STOP_RECORDING" && getDirectRecording()?.stopRequested) {
    // Retain the user's first click, including its position in the buffered broadcast.
    restartAfterStop ??= { full, playback: beginRecordingInput(full) };
    return;
  }
  const recording = currentRecordingState.status === RECORDING_STATUS.recording && !isSaving(currentRecordingState.mode === RECORDING_MODE.full);
  if (recording && (currentRecordingState.mode === RECORDING_MODE.full) !== full) {
    window.alert(full ? "영역 녹화 중에는 전체 녹화를 시작할 수 없습니다." : "전체 녹화 중에는 영역 녹화를 시작할 수 없습니다.");
    return;
  }

  const type = recording ? "STOP_RECORDING" : full ? "START_FULL_RECORDING" : "START_RECORDING";
  await runRecordingCommand(type, recording ? currentRecordingState.recordingId : undefined);
}

async function cancelRecording(event?: KeyboardEvent): Promise<void> {
  const starting = recordingCommandInFlight === "START_RECORDING" || recordingCommandInFlight === "START_FULL_RECORDING";
  const recording = getDirectRecording();
  if (!starting && (recordingCommandInFlight || currentRecordingState.recordingElsewhere
    || !recording || recording.stopRequested)) return;

  event?.preventDefault();
  await runRecordingCommand("CANCEL_RECORDING", recording?.recordingId);
}

function sendRuntimeMessage<T = undefined>(message: RuntimeMessage): Promise<MessageResponse<T>> {
  return new Promise((resolve, reject) => {
    if (!isExtensionContextAvailable()) {
      reject(new Error("확장 프로그램이 새로고침되었습니다. 페이지를 새로고침한 뒤 다시 시도하세요."));
      return;
    }

    try {
      chrome.runtime.sendMessage(message, (response?: MessageResponse<T>) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message));
          return;
        }

        resolve(response ?? { ok: false, error: "확장 프로그램에서 응답하지 않았습니다." });
      });
    } catch (error) {
      if (error instanceof Error) {
        reject(error);
        return;
      }
      reject(new Error("확장 프로그램이 새로고침되었습니다. 페이지를 새로고침한 뒤 다시 시도하세요."));
    }
  });
}

function removeSelectionBorders(): void {
  stopRegionLayoutWatch();
  removeBorderHandlers?.();
  removeBorderHandlers = null;
  currentBorder?.remove();
  currentBorder = null;
  for (const border of currentBorders.values()) {
    border.remove();
  }
  currentBorders = new Map();
}

function showSelectionBorders(regions: RegionSelection[]): void {
  removeSelectionBorders();

  if (regions.length === 0 || currentRecordingState.recordingElsewhere) {
    return;
  }

  const cleanupCallbacks: Array<() => void> = [];
  const renderedRect = getVideoRenderedViewportRect();
  regions.forEach((region, index) => {
    const border = document.createElement("div");
    border.id = index === 0 ? BORDER_ID : `${BORDER_ID}-${index}`;
    border.className = BORDER_CLASS;
    border.style.setProperty("--crop-clip-border-width", `${BORDER_WIDTH}px`);
    border.dataset.regionIndex = String(index);
    border.innerHTML = `
      ${getRegionToolbarHtml()}
      <span class="resize-modifiers" aria-live="polite" hidden>
        <span class="resize-modifier" data-modifier="shift" hidden><kbd>Shift</kbd> 비율 고정</span>
        <span class="resize-modifier" data-modifier="alt" hidden><kbd>Alt</kbd> 중앙 기준</span>
      </span>
      <span class="resize-zone" data-edge="n" aria-hidden="true"></span>
      <span class="resize-zone" data-edge="s" aria-hidden="true"></span>
      <span class="resize-zone" data-edge="w" aria-hidden="true"></span>
      <span class="resize-zone" data-edge="e" aria-hidden="true"></span>
      <span class="resize-zone" data-edge="nw" aria-hidden="true"></span>
      <span class="resize-zone" data-edge="ne" aria-hidden="true"></span>
      <span class="resize-zone" data-edge="sw" aria-hidden="true"></span>
      <span class="resize-zone" data-edge="se" aria-hidden="true"></span>
      <span class="guide-edge" data-side="n" hidden></span>
      <span class="guide-edge" data-side="s" hidden></span>
      <span class="guide-edge" data-side="w" hidden></span>
      <span class="guide-edge" data-side="e" hidden></span>
    `;
    applyBorderGeometry(border, region, renderedRect);
    const cleanup = attachBorderControls(border, index);
    cleanupCallbacks.push(cleanup);
    document.body.appendChild(border);
    currentBorders.set(index, border);
    if (index === activeRegionIndex) {
      currentBorder = border;
    }
  });
  removeBorderHandlers = () => {
    for (const cleanup of cleanupCallbacks) {
      cleanup();
    }
  };
  syncBorderState();
  startRegionLayoutWatch();
}

function stopRegionLayoutWatch(): void {
  regionLayoutObserver?.disconnect();
  regionLayoutObserver = null;
  regionLayoutVideo = null;
  if (regionLayoutSyncFrame !== null) {
    window.cancelAnimationFrame(regionLayoutSyncFrame);
    regionLayoutSyncFrame = null;
  }
}

function syncRegionLayoutGeometry(): void {
  if (currentRegions.length === 0) {
    stopRegionLayoutWatch();
    return;
  }

  const video = findPrimaryVideoElement();
  if (video !== regionLayoutVideo) startRegionLayoutWatch();
  const renderedRect = getVideoRenderedViewportRect();
  currentRegions.forEach((region, index) => {
    const border = currentBorders.get(index);
    if (border?.isConnected) {
      applyBorderGeometry(border, region, renderedRect);
    }
  });
  const stack = document.getElementById(SCREENSHOT_STACK_ID);
  if (stack) {
    positionScreenshotStack(stack, getVideoSelectionRect(renderedRect));
  }
}

function requestRegionLayoutSync(): void {
  if (regionLayoutSyncFrame !== null || currentRegions.length === 0 || isChzzkClipEditorPage()) {
    return;
  }

  regionLayoutSyncFrame = window.requestAnimationFrame(() => {
    regionLayoutSyncFrame = null;
    syncRegionLayoutGeometry();
  });
}

function startRegionLayoutWatch(): void {
  const video = findPrimaryVideoElement();
  if (regionLayoutObserver && regionLayoutVideo === video) {
    syncRegionLayoutGeometry();
    return;
  }

  stopRegionLayoutWatch();
  regionLayoutVideo = video;
  if (!video) {
    return;
  }

  regionLayoutObserver = new ResizeObserver(requestRegionLayoutSync);
  regionLayoutObserver.observe(video);
  const player = video.closest(".pzp, .chzzk_player");
  if (player && player !== video) {
    regionLayoutObserver.observe(player);
  }
}

function applyBorderGeometry(border: HTMLDivElement, region: RegionSelection, renderedRect: DOMRect | null = getVideoRenderedViewportRect()): void {
  const bounds = getVideoSelectionRect(renderedRect);
  if (!bounds) {
    border.style.display = "none";
    return;
  }
  const displayRegion = resolveRegionToViewport(region, renderedRect);
  const visibleLeft = Math.max(displayRegion.x, bounds.left);
  const visibleTop = Math.max(displayRegion.y, bounds.top);
  const visibleRight = Math.min(displayRegion.x + displayRegion.width, bounds.right);
  const visibleBottom = Math.min(displayRegion.y + displayRegion.height, bounds.bottom);
  if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) {
    border.style.display = "none";
    return;
  }

  border.style.display = "";
  border.style.left = `${visibleLeft}px`;
  border.style.top = `${visibleTop}px`;
  border.style.width = `${visibleRight - visibleLeft}px`;
  border.style.height = `${visibleBottom - visibleTop}px`;
}

function getRegionAccent(index: number): string {
  return CROP_REGION_COLORS[index] ?? CROP_SECONDARY;
}

function hexToRgb(value: string): { r: number; g: number; b: number } {
  const hex = value.replace("#", "");
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

function rgba(value: string, alpha: number): string {
  const { r, g, b } = hexToRgb(value);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function syncBorderGuides(guides = new Map<number, Set<GuideSide>>()): void {
  for (const [index, border] of currentBorders) {
    const guideSides = guides.get(index);
    for (const side of ["n", "s", "w", "e"] as GuideSide[]) {
      border.querySelector<HTMLElement>(`.guide-edge[data-side="${side}"]`)?.toggleAttribute("hidden", !guideSides?.has(side));
    }
  }
}

function syncBorderState(): void {
  for (const [index, border] of currentBorders) {
    const active = index === activeRegionIndex;
    const accent = getRegionAccent(index);
    border.dataset.active = active ? "true" : "false";
    border.style.setProperty("--crop-clip-region-outline", rgba(accent, active ? 0.96 : 0.5));
    border.style.setProperty("--crop-clip-region-shadow", rgba(accent, active ? 0.62 : 0.28));
    border.querySelector<HTMLButtonElement>(".add-region")?.toggleAttribute("hidden", !active || !multiRegionEnabled || currentRegions.length >= getActiveRegionLimit() || isRegionEditingLocked());
    border.querySelector<HTMLButtonElement>(".record-region")?.toggleAttribute("hidden", !active);
  }
  syncBorderGuides();
  currentBorder = currentBorders.get(activeRegionIndex) ?? currentBorders.get(0) ?? null;
}

function removeRegionAtIndex(index: number): void {
  const region = currentRegions[index];
  if (!region || isRegionDeletionLocked()) {
    return;
  }

  activeRegionIndex = index;
  clearSavedRegions(region);
}

function addGuide(guides: Map<number, Set<GuideSide>>, index: number, side: GuideSide): void {
  const set = guides.get(index) ?? new Set<GuideSide>();
  set.add(side);
  guides.set(index, set);
}

function snapRegionEdges(
  region: RegionSelection,
  index: number,
  edge = "nsew",
  renderedRect: DOMRect | null = getVideoRenderedViewportRect(),
): { region: RegionSelection; guides: Map<number, Set<GuideSide>> } {
  let { left, top, right, bottom } = regionEdges(region);
  const guides = new Map<number, Set<GuideSide>>();

  currentRegions.forEach((item, itemIndex) => {
    if (itemIndex === index) {
      return;
    }
    const other = regionEdges(resolveRegionToViewport(item, renderedRect));
    const checks: Array<{ enabled: boolean; side: "left" | "right" | "top" | "bottom"; guideSide: GuideSide; otherSide: GuideSide; value: number; target: number }> = [
      { enabled: edge.includes("w"), side: "left", guideSide: "w", otherSide: "w", value: left, target: other.left },
      { enabled: edge.includes("w"), side: "left", guideSide: "w", otherSide: "e", value: left, target: other.right },
      { enabled: edge.includes("e"), side: "right", guideSide: "e", otherSide: "w", value: right, target: other.left },
      { enabled: edge.includes("e"), side: "right", guideSide: "e", otherSide: "e", value: right, target: other.right },
      { enabled: edge.includes("n"), side: "top", guideSide: "n", otherSide: "n", value: top, target: other.top },
      { enabled: edge.includes("n"), side: "top", guideSide: "n", otherSide: "s", value: top, target: other.bottom },
      { enabled: edge.includes("s"), side: "bottom", guideSide: "s", otherSide: "n", value: bottom, target: other.top },
      { enabled: edge.includes("s"), side: "bottom", guideSide: "s", otherSide: "s", value: bottom, target: other.bottom },
    ];

    for (const check of checks) {
      if (!check.enabled || Math.abs(check.value - check.target) > SNAP_DISTANCE) {
        continue;
      }
      if (check.side === "left") {
        left = check.target;
      } else if (check.side === "right") {
        right = check.target;
      } else if (check.side === "top") {
        top = check.target;
      } else {
        bottom = check.target;
      }
      addGuide(guides, index, check.guideSide);
      addGuide(guides, itemIndex, check.otherSide);
    }
  });

  return {
    region: buildRegionSelection(left, top, Math.max(MIN_REGION_DIMENSION_PX, right - left), Math.max(MIN_REGION_DIMENSION_PX, bottom - top), renderedRect),
    guides,
  };
}

function snapRegionMove(
  region: RegionSelection,
  index: number,
  renderedRect: DOMRect | null = getVideoRenderedViewportRect(),
): { region: RegionSelection; guides: Map<number, Set<GuideSide>> } {
  let { left, top, right, bottom } = regionEdges(region);
  const width = right - left;
  const height = bottom - top;
  const guides = new Map<number, Set<GuideSide>>();

  currentRegions.forEach((item, itemIndex) => {
    if (itemIndex === index) {
      return;
    }
    const other = regionEdges(resolveRegionToViewport(item, renderedRect));
    const xChecks: Array<{ value: number; target: number; side: GuideSide; otherSide: GuideSide }> = [
      { value: left, target: other.left, side: "w", otherSide: "w" },
      { value: left, target: other.right, side: "w", otherSide: "e" },
      { value: right, target: other.left, side: "e", otherSide: "w" },
      { value: right, target: other.right, side: "e", otherSide: "e" },
    ];
    const yChecks: Array<{ value: number; target: number; side: GuideSide; otherSide: GuideSide }> = [
      { value: top, target: other.top, side: "n", otherSide: "n" },
      { value: top, target: other.bottom, side: "n", otherSide: "s" },
      { value: bottom, target: other.top, side: "s", otherSide: "n" },
      { value: bottom, target: other.bottom, side: "s", otherSide: "s" },
    ];

    for (const check of xChecks) {
      if (Math.abs(check.value - check.target) <= SNAP_DISTANCE) {
        const dx = check.target - check.value;
        left += dx;
        right += dx;
        addGuide(guides, index, check.side);
        addGuide(guides, itemIndex, check.otherSide);
        break;
      }
    }
    for (const check of yChecks) {
      if (Math.abs(check.value - check.target) <= SNAP_DISTANCE) {
        const dy = check.target - check.value;
        top += dy;
        bottom += dy;
        addGuide(guides, index, check.side);
        addGuide(guides, itemIndex, check.otherSide);
        break;
      }
    }
  });

  return { region: buildRegionSelection(left, top, width, height, renderedRect), guides };
}

function attachBorderControls(border: HTMLDivElement, index: number): () => void {
  const cleanupCallbacks: Array<() => void> = [];
  let stopActiveDrag: (() => void) | null = null;
  let recordTimerId: number | null = null;
  const recordTime = border.querySelector<HTMLElement>(".record-time");
  const recordButton = border.querySelector<HTMLButtonElement>(".record-region");
  const cancelButton = border.querySelector<HTMLButtonElement>(".cancel-recording");
  const screenshotButton = border.querySelector<HTMLButtonElement>(".screenshot-region");
  const clearButton = border.querySelector<HTMLButtonElement>(".clear-region");
  const moveButton = border.querySelector<HTMLButtonElement>(".move-region");
  const addButton = border.querySelector<HTMLButtonElement>(".add-region");
  const bindClick = (button: HTMLButtonElement | null, handler: (event: MouseEvent) => void) => {
    if (!button) {
      return;
    }
    button.addEventListener("click", handler);
    cleanupCallbacks.push(() => button.removeEventListener("click", handler));
  };

  const activate = () => setActiveRegion(index);
  border.addEventListener("pointerdown", activate);
  cleanupCallbacks.push(() => border.removeEventListener("pointerdown", activate));

  const updateRecordButton = () => {
    if (!recordButton) {
      return;
    }

    const editingLocked = isRegionEditingLocked();
    const isRegionRecording = currentRecordingState.status === RECORDING_STATUS.recording && currentRecordingState.mode !== RECORDING_MODE.full;
    recordButton.hidden = index !== activeRegionIndex;
    setRecordButtonContent(recordButton);
    if (cancelButton) {
      const cancelLabel = withShortcut("녹화 취소", "cancelRecording");
      cancelButton.hidden = index !== activeRegionIndex || !isRegionRecording;
      cancelButton.disabled = !isRegionRecording;
      cancelButton.setAttribute("aria-label", cancelLabel);
      cancelButton.title = cancelLabel;
    }
    if (screenshotButton) {
      const screenshotLabel = withShortcut("스크린샷", "regionScreenshot");
      screenshotButton.setAttribute("aria-label", screenshotLabel);
      screenshotButton.title = screenshotLabel;
    }
    if (clearButton) {
      const clearLabel = withShortcut("영역 해제", "clearRegion");
      clearButton.setAttribute("aria-label", clearLabel);
      clearButton.title = clearLabel;
      clearButton.disabled = isRegionDeletionLocked();
    }
    if (editingLocked) {
      border.dataset.recording = "true";
    } else {
      delete border.dataset.recording;
    }
    if (moveButton) {
      moveButton.disabled = editingLocked;
    }
    if (addButton) {
      addButton.hidden = index !== activeRegionIndex || !multiRegionEnabled || currentRegions.length >= getActiveRegionLimit() || editingLocked;
      addButton.disabled = editingLocked;
    }
    if (recordTime) {
      recordTime.hidden = !(isRegionRecording || isSaving(false)) || index !== activeRegionIndex;
      recordTime.textContent = isRegionRecording ? getRecordingTimeText() : isSaving(false) ? "저장 중" : "00:00";
    }
    const needsTimer = isRegionRecording && index === activeRegionIndex;
    if (needsTimer && recordTimerId === null) {
      recordTimerId = window.setInterval(() => {
        if (recordTime) {
          const text = getRecordingTimeText();
          if (recordTime.textContent !== text) recordTime.textContent = text;
        }
      }, MILLISECONDS_PER_SECOND / 10);
    } else if (!needsTimer && recordTimerId !== null) {
      window.clearInterval(recordTimerId);
      recordTimerId = null;
    }
  };

  const onRecord = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (recordButton?.getAttribute("aria-disabled") === "true") return;
    // Storage changes rebuild the controls; late replies must not update this border.
    void toggleRecording().catch((error: Error) => window.alert(error.message));
  };

  updateRecordButton();
  bindClick(recordButton, onRecord);

  const onCancelRecording = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    void cancelRecording().catch((error: Error) => window.alert(error.message));
  };

  bindClick(cancelButton, onCancelRecording);

  const onScreenshot = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();

    void captureRegionScreenshot();
  };

  bindClick(screenshotButton, onScreenshot);

  cleanupCallbacks.push(() => {
    if (recordTimerId !== null) {
      window.clearInterval(recordTimerId);
    }
  });

  const onClear = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    removeRegionAtIndex(index);
  };

  bindClick(clearButton, onClear);

  const onAdd = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (isRegionEditingLocked() || !multiRegionEnabled || currentRegions.length >= getActiveRegionLimit()) {
      return;
    }
    requestRegionSelection();
  };

  bindClick(addButton, onAdd);

  const startMove = (event: PointerEvent) => {
    const region = currentRegions[index];
    if (!region || isRegionEditingLocked()) {
      return;
    }

    setActiveRegion(index);
    event.preventDefault();
    event.stopPropagation();
    moveButton?.setPointerCapture(event.pointerId);

    const startX = event.clientX;
    const startY = event.clientY;
    const renderedRect = getVideoRenderedViewportRect();
    const startRegion = resolveRegionToViewport(region, renderedRect);
    const startLeft = startRegion.x;
    const startTop = startRegion.y;
    const bounds = getVideoSelectionRect(renderedRect);
    if (!bounds) {
      return;
    }
    stopActiveDrag?.();
    const width = Math.min(startRegion.width, bounds.width);
    const height = Math.min(startRegion.height, bounds.height);

    const onMove = (moveEvent: PointerEvent) => {
      const left = clamp(startLeft + moveEvent.clientX - startX, bounds.left, bounds.right - width);
      const top = clamp(startTop + moveEvent.clientY - startY, bounds.top, bounds.bottom - height);

      const snapped = snapRegionMove(buildRegionSelection(left, top, width, height, renderedRect), index, renderedRect);
      const nextLeft = clamp(snapped.region.x, bounds.left, bounds.right - width);
      const nextTop = clamp(snapped.region.y, bounds.top, bounds.bottom - height);
      const nextRegion = buildRegionSelection(nextLeft, nextTop, width, height, renderedRect);
      if (collidesWithOtherRegion(nextRegion, index, renderedRect)) {
        return;
      }
      currentRegions[index] = nextRegion;
      currentRegion = getActiveRegion();
      applyBorderGeometry(border, nextRegion, renderedRect);
      syncBorderGuides(snapped.guides);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      stopActiveDrag = null;
      syncBorderState();
      void saveRegions(currentRegions);
    };

    stopActiveDrag = onUp;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    window.addEventListener("pointercancel", onUp, { once: true });
  };

  moveButton?.addEventListener("pointerdown", startMove);
  if (moveButton) {
    cleanupCallbacks.push(() => moveButton.removeEventListener("pointerdown", startMove));
  }

  const startResize = (event: PointerEvent) => {
    const target = event.currentTarget as HTMLElement;
    const edge = target.dataset.edge;
    const region = currentRegions[index];
    if (!edge || !region || isRegionEditingLocked()) {
      return;
    }

    setActiveRegion(index);
    event.preventDefault();
    event.stopPropagation();
    target.setPointerCapture(event.pointerId);

    const startX = event.clientX;
    const startY = event.clientY;
    const renderedRect = getVideoRenderedViewportRect();
    const startRegion = resolveRegionToViewport(region, renderedRect);
    const startLeft = startRegion.x;
    const startTop = startRegion.y;
    const startRight = startRegion.x + startRegion.width;
    const startBottom = startRegion.y + startRegion.height;
    const bounds = getVideoSelectionRect(renderedRect);
    if (!bounds) {
      return;
    }
    stopActiveDrag?.();
    const minWidth = Math.min(MIN_REGION_DIMENSION_PX, bounds.width);
    const minHeight = Math.min(MIN_REGION_DIMENSION_PX, bounds.height);
    const modifierHud = border.querySelector<HTMLElement>(".resize-modifiers");
    const shiftModifier = border.querySelector<HTMLElement>('[data-modifier="shift"]');
    const altModifier = border.querySelector<HTMLElement>('[data-modifier="alt"]');
    const updateResizeModifiers = (shiftKey: boolean, altKey: boolean) => {
      modifierHud?.toggleAttribute("hidden", !shiftKey && !altKey);
      shiftModifier?.toggleAttribute("hidden", !shiftKey);
      altModifier?.toggleAttribute("hidden", !altKey);
    };
    const onModifierChange = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Shift" && keyEvent.key !== "Alt") {
        return;
      }
      keyEvent.preventDefault();
      updateResizeModifiers(keyEvent.shiftKey, keyEvent.altKey);
    };
    updateResizeModifiers(event.shiftKey, event.altKey);
    const magnifierVideo = findPrimaryVideoElement();
    if (magnifierVideo) {
      const focus = getResizeFocusPoint(startRegion, edge, event.clientX, event.clientY);
      updateResizeMagnifier(magnifierVideo, focus.x, focus.y, renderedRect ?? undefined);
    }

    const onMove = (moveEvent: PointerEvent) => {
      updateResizeModifiers(moveEvent.shiftKey, moveEvent.altKey);
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      const resized = computeResizedEdges(
        { left: startLeft, top: startTop, right: startRight, bottom: startBottom },
        edge,
        dx,
        dy,
        bounds,
        minWidth,
        minHeight,
        moveEvent.shiftKey,
        moveEvent.altKey,
      );
      let nextRegion = buildRegionSelection(resized.left, resized.top, resized.right - resized.left, resized.bottom - resized.top, renderedRect);
      const snap = moveEvent.shiftKey || moveEvent.altKey
        ? { region: nextRegion, guides: new Map<number, Set<GuideSide>>() }
        : snapRegionEdges(nextRegion, index, edge, renderedRect);
      nextRegion = snap.region;
      if (collidesWithOtherRegion(nextRegion, index, renderedRect)) {
        if (magnifierVideo) {
          const focus = getResizeFocusPoint(resolveRegionToViewport(currentRegions[index], renderedRect), edge, moveEvent.clientX, moveEvent.clientY);
          updateResizeMagnifier(magnifierVideo, focus.x, focus.y, renderedRect ?? undefined);
        }
        return;
      }
      currentRegions[index] = nextRegion;
      currentRegion = getActiveRegion();
      applyBorderGeometry(border, nextRegion, renderedRect);
      syncBorderGuides(snap.guides);
      if (magnifierVideo) {
        const focus = getResizeFocusPoint(nextRegion, edge, moveEvent.clientX, moveEvent.clientY);
        updateResizeMagnifier(magnifierVideo, focus.x, focus.y, renderedRect ?? undefined);
      }
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onModifierChange);
      window.removeEventListener("keyup", onModifierChange);
      stopActiveDrag = null;
      updateResizeModifiers(false, false);
      hideResizeMagnifier();
      syncBorderState();
      void saveRegions(currentRegions);
    };

    stopActiveDrag = onUp;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    window.addEventListener("pointercancel", onUp, { once: true });
    window.addEventListener("keydown", onModifierChange);
    window.addEventListener("keyup", onModifierChange);
  };

  const zones = Array.from(border.querySelectorAll<HTMLElement>(".resize-zone"));
  for (const zone of zones) {
    zone.addEventListener("pointerdown", startResize);
    cleanupCallbacks.push(() => zone.removeEventListener("pointerdown", startResize));
  }

  return () => {
    stopActiveDrag?.();
    for (const cleanup of cleanupCallbacks) {
      cleanup();
    }
  };
}

function syncPlaybackAudio(): void {
  // The current recording owns its input until its final samples are flushed.
  // Refill a separate bounded history before stop so an immediate restart can
  // take it without sharing a track with the recording being saved.
  if (!isChzzkPage || document.hidden || !location.pathname.startsWith("/live/")
    || currentRecordingState.recordingElsewhere
    || (currentRecordingState.status === RECORDING_STATUS.recording && !currentRecordingState.startedAt)) {
    return openingCapture.releaseStandby();
  }
  openingCapture.syncPlayback(findPrimaryVideoElement(), playerSettings);
}

function applyPlayerSettings(settings: Settings): void {
  playerSettings = settings;
  syncPlaybackAudio();
  multiRegionEnabled = settings.enableMultiRegion;
  multiRegionMaxCount = settings.multiRegionMaxCount;
  fullRecordButtonEnabled = settings.enableFullRecordButton;
  showRecordingSize = settings.showRecordingSize;
  fullScreenshotButtonEnabled = settings.enableFullScreenshotButton;
  seekEnabled = settings.enableSeek;
  seekSeconds = settings.seekSeconds;
  streamerFilenameEnabled = settings.enableStreamerFilename;
  shortcutsEnabled = settings.enableShortcuts;
  shortcutKeys = settings.shortcutKeys;
}

async function loadState(): Promise<Omit<AppState, "recordingState"> & { recordingState: PlayerRecordingState }> {
  if (isExtensionContextAvailable()) {
    try {
      let revision: number;
      let state: AppState;
      do {
        revision = storedStateRevision;
        state = await loadAppState();
      } while (revision !== storedStateRevision);
      return { ...state, recordingState: getPlayerRecordingState(state.recordingState, getLocalRecordingId()) };
    } catch {
      // The extension context may have been invalidated by an update.
    }
  }
  return { region: null, regions: [], recordingState: { status: RECORDING_STATUS.idle }, settings: DEFAULT_SETTINGS };
}

function getLocalRecordingId(): string | undefined {
  const recording = getDirectRecording();
  if (recording) return recording.recordingId;
  if (recordingCommandInFlight === "START_RECORDING" || recordingCommandInFlight === "START_FULL_RECORDING") {
    return preparedRecordingId;
  }
  return undefined;
}

function trimRegionsToLimit(): boolean {
  const limit = getActiveRegionLimit();
  if (currentRegions.length <= limit || isRegionEditingLocked()) {
    return false;
  }
  currentRegions = currentRegions.slice(0, limit);
  activeRegionIndex = Math.min(activeRegionIndex, currentRegions.length - 1);
  currentRegion = getActiveRegion();
  return true;
}

async function saveRegions(regions: RegionSelection[]): Promise<MessageResponse> {
  const nextRegions = regions.slice(0, getActiveRegionLimit());
  try {
    const response = await sendRuntimeMessage({ type: "SAVE_REGIONS", regions: nextRegions });
    if (!response.ok) await refreshBorder();
    return response;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "녹화 영역을 저장하지 못했습니다." };
  }
}

function clearSavedRegions(region?: RegionSelection): void {
  void sendRuntimeMessage({ type: "CLEAR_REGION", region }).then(response => {
    if (!response.ok) showPlayerFeedback(response.error);
  }).catch((error: Error) => showPlayerFeedback(error.message));
}

async function refreshBorder(): Promise<void> {
  const state = await loadState();
  if (isChzzkClipEditorPage()) return;
  currentRegion = state.region;
  currentRegions = state.regions;
  activeRegionIndex = Math.min(activeRegionIndex, Math.max(0, currentRegions.length - 1));
  currentRecordingState = state.recordingState;
  applyPlayerSettings(state.settings);
  trimRegionsToLimit();
  showSelectionBorders(currentRegions);

  if (selectionActive && isRegionEditingLocked(state.recordingState)) {
    cancelSelection("녹화 중에는 영역을 다시 선택할 수 없습니다.");
  }
}

async function initializePageState(): Promise<void> {
  const state = await loadState();
  if (isChzzkClipEditorPage()) return;
  currentRecordingState = state.recordingState;
  applyPlayerSettings(state.settings);

  if (state.recordingState.status !== RECORDING_STATUS.recording && !state.recordingState.recordingElsewhere && state.regions.length > 0) {
    const cleared = await saveRegions([]);
    if (cleared.ok) {
      currentRegion = null;
      currentRegions = [];
      showSelectionBorders([]);
    }
    return;
  }

  currentRegion = state.region;
  currentRegions = state.regions;
  trimRegionsToLimit();
  showSelectionBorders(currentRegions);
}

function teardownOverlay(): void {
  removeSelectionHandlers?.();
  removeSelectionHandlers = null;
  hideResizeMagnifier();
  currentOverlay?.remove();
  currentOverlay = null;
  selectionActive = false;
}

function setOverlayError(message: string): void {
  if (!currentOverlay) {
    return;
  }

  const errorNode = currentOverlay.querySelector<HTMLElement>("[data-role='error']");
  if (errorNode) {
    errorNode.textContent = message;
  }
}

function updateSelectionBox(box: HTMLDivElement, startX: number, startY: number, endX: number, endY: number): void {
  const left = Math.min(startX, endX);
  const top = Math.min(startY, endY);
  const width = Math.abs(endX - startX);
  const height = Math.abs(endY - startY);

  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
  box.style.width = `${width}px`;
  box.style.height = `${height}px`;
  box.style.display = width > 0 && height > 0 ? "block" : "none";
}

function cancelSelection(message?: string): void {
  if (message) {
    setOverlayError(message);
  }

  teardownOverlay();
}

async function commitSelection(region: RegionSelection): Promise<void> {
  const renderedRect = getVideoRenderedViewportRect();
  const bounds = getVideoSelectionRect(renderedRect);
  const nextRegion = bounds
    ? clampRegionToRect(region, bounds, renderedRect)
    : buildRegionSelection(region.x, region.y, region.width, region.height, renderedRect);
  if (multiRegionEnabled && currentRegions.some((item) => regionsOverlap(resolveRegionToViewport(item, renderedRect), nextRegion))) {
    setOverlayError("영역끼리는 겹칠 수 없습니다.");
    return;
  }
  const nextRegions = multiRegionEnabled ? [...currentRegions, nextRegion].slice(0, getActiveRegionLimit()) : [nextRegion];
  const saved = await saveRegions(nextRegions);
  if (!saved.ok) {
    setOverlayError(saved.error);
    return;
  }

  currentRegions = nextRegions;
  setActiveRegion(nextRegions.length - 1);
  showSelectionBorders(nextRegions);
  teardownOverlay();
}

function getCurrentRegionGeometry(): RegionSelection | null {
  const activeRegion = getActiveRegion();
  const renderedRect = getVideoRenderedViewportRect();
  if (activeRegion?.videoRelative) {
    return resolveRegionToViewport(activeRegion, renderedRect);
  }

  const sourceRect = currentBorder?.getBoundingClientRect();
  if (!sourceRect && !activeRegion) {
    return null;
  }

  const inset = BORDER_WIDTH;
  const left = (sourceRect ? sourceRect.left : activeRegion?.x ?? 0) + inset;
  const top = (sourceRect ? sourceRect.top : activeRegion?.y ?? 0) + inset;
  const right = (sourceRect ? sourceRect.right : (activeRegion?.x ?? 0) + (activeRegion?.width ?? 0)) - inset;
  const bottom = (sourceRect ? sourceRect.bottom : (activeRegion?.y ?? 0) + (activeRegion?.height ?? 0)) - inset;
  const bounds = getVideoSelectionRect(renderedRect);
  const limitLeft = bounds?.left ?? 0;
  const limitTop = bounds?.top ?? 0;
  const limitRight = bounds?.right ?? window.innerWidth;
  const limitBottom = bounds?.bottom ?? window.innerHeight;
  const x = clamp(left, limitLeft, limitRight);
  const y = clamp(top, limitTop, limitBottom);
  const width = clamp(right, x + 1, limitRight) - x;
  const height = clamp(bottom, y + 1, limitBottom) - y;

  return buildRegionSelection(x, y, width, height, renderedRect);
}

function getCurrentRegionGeometries(): RegionSelection[] {
  const renderedRect = getVideoRenderedViewportRect();
  return currentRegions
    .map((region) => resolveRegionToViewport(region, renderedRect))
    .filter((region) => region.width > 0 && region.height > 0)
    .slice(0, getActiveRegionLimit());
}

function getPlayerRegionGeometry(): RegionSelection | null {
  const rect = getVideoRenderedViewportRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return null;
  }

  return buildRegionSelection(rect.left, rect.top, rect.width, rect.height, rect);
}

function requestRegionSelection(): void {
  if (selectionActive || isRegionEditingLocked()) return;
  void sendRuntimeMessage({ type: "SELECT_REGION" }).then(response => {
    if (!response.ok) showPlayerFeedback(response.error);
  }).catch((error: Error) => showPlayerFeedback(error.message));
}

function startSelection(): void {
  if (selectionActive || isRegionEditingLocked()) {
    return;
  }
  if (multiRegionEnabled && currentRegions.length >= getActiveRegionLimit()) {
    window.alert(`다중영역은 최대 ${getActiveRegionLimit()}개까지 사용할 수 있습니다.`);
    return;
  }

  const overlay = document.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.innerHTML = `
    <div class="hint">
      드래그해서 녹화할 영역을 선택하세요.
      <div>ESC로 취소할 수 있습니다.</div>
      <div data-role="error" class="error"></div>
    </div>
    <div class="selection"></div>
  `;

  document.body.appendChild(overlay);
  currentOverlay = overlay;
  selectionActive = true;

  const selectionBox = overlay.querySelector<HTMLDivElement>(".selection");
  if (!selectionBox) {
    teardownOverlay();
    return;
  }

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let magnifierVideo: HTMLVideoElement | null = null;
  let selectionBounds: DOMRect | null = null;
  let selectionRenderedRect: DOMRect | null = null;

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) {
      return;
    }

    magnifierVideo = findPrimaryVideoElement();
    selectionRenderedRect = magnifierVideo ? getRenderedVideoRect(magnifierVideo).rect : null;
    const bounds = getVideoSelectionRect(selectionRenderedRect);
    if (!bounds) {
      setOverlayError("재생 중인 영상 영역을 찾지 못했습니다.");
      return;
    }

    dragging = true;
    selectionBounds = bounds;
    startX = clamp(event.clientX, bounds.left, bounds.right);
    startY = clamp(event.clientY, bounds.top, bounds.bottom);
    updateSelectionBox(selectionBox, startX, startY, startX, startY);
    if (magnifierVideo) {
      updateResizeMagnifier(magnifierVideo, startX, startY, selectionRenderedRect ?? undefined);
    }
    event.preventDefault();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!dragging) {
      return;
    }

    const bounds = selectionBounds;
    if (!bounds) {
      return;
    }

    const endX = clamp(event.clientX, bounds.left, bounds.right);
    const endY = clamp(event.clientY, bounds.top, bounds.bottom);
    updateSelectionBox(selectionBox, startX, startY, endX, endY);
    if (magnifierVideo) {
      updateResizeMagnifier(magnifierVideo, endX, endY, selectionRenderedRect ?? undefined);
    }
    event.preventDefault();
  };

  const onPointerUp = async (event: PointerEvent) => {
    if (!dragging) {
      return;
    }

    dragging = false;
    magnifierVideo = null;
    hideResizeMagnifier();
    const bounds = selectionBounds;
    const renderedRect = selectionRenderedRect;
    selectionBounds = null;
    selectionRenderedRect = null;
    if (!bounds) {
      setOverlayError("재생 중인 영상 영역을 찾지 못했습니다.");
      return;
    }

    const endX = clamp(event.clientX, bounds.left, bounds.right);
    const endY = clamp(event.clientY, bounds.top, bounds.bottom);
    const x = Math.min(startX, endX);
    const y = Math.min(startY, endY);
    const width = Math.abs(endX - startX);
    const height = Math.abs(endY - startY);

    if (width < MIN_REGION_DIMENSION_PX || height < MIN_REGION_DIMENSION_PX) {
      setOverlayError(`영역은 최소 ${MIN_REGION_DIMENSION_PX}px x ${MIN_REGION_DIMENSION_PX}px 이상이어야 합니다.`);
      updateSelectionBox(selectionBox, 0, 0, 0, 0);
      return;
    }

    await commitSelection(buildRegionSelection(x, y, width, height, renderedRect));
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelSelection();
    }
  };

  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    cancelSelection();
  };

  const onPointerCancel = () => {
    dragging = false;
    magnifierVideo = null;
    selectionBounds = null;
    selectionRenderedRect = null;
    hideResizeMagnifier();
    updateSelectionBox(selectionBox, 0, 0, 0, 0);
  };

  overlay.addEventListener("pointerdown", onPointerDown);
  overlay.addEventListener("pointermove", onPointerMove);
  overlay.addEventListener("pointerup", onPointerUp);
  overlay.addEventListener("pointercancel", onPointerCancel);
  overlay.addEventListener("contextmenu", onContextMenu);
  window.addEventListener("keydown", onKeyDown, { once: false });

  let overlayObserver: MutationObserver | null = null;
  const cleanup = () => {
    overlay.removeEventListener("pointerdown", onPointerDown);
    overlay.removeEventListener("pointermove", onPointerMove);
    overlay.removeEventListener("pointerup", onPointerUp);
    overlay.removeEventListener("pointercancel", onPointerCancel);
    overlay.removeEventListener("contextmenu", onContextMenu);
    window.removeEventListener("keydown", onKeyDown);
    overlayObserver?.disconnect();
    overlayObserver = null;
  };

  removeSelectionHandlers = cleanup;

  overlayObserver = new MutationObserver(() => {
    if (!overlay.isConnected) {
      cleanup();
    }
  });
  const overlayParent = overlay.parentElement;
  if (overlayParent) {
    overlayObserver.observe(overlayParent, { childList: true });
    if (overlayParent.parentElement) {
      overlayObserver.observe(overlayParent.parentElement, { childList: true });
    }
  }
}

function getCropIconSvg(): string {
  return `
    <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true" focusable="false">
      <path d="M8.5 14V8.5H14" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M22 8.5H27.5V14" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M8.5 22V27.5H14" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M22 27.5H27.5V22" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="18" cy="18" r="3" fill="currentColor"/>
    </svg>
  `;
}

function getRecordIconSvg(recording = false, pending = false): string {
  if (pending) return `
    <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true" focusable="false">
      <path d="M11 8h14M11 28h14M12 8v5l12 10v5M24 8v5L12 23v5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
  return recording
    ? `
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true" focusable="false">
        <circle cx="18" cy="18" r="9.5" stroke="currentColor" stroke-width="2.4"/>
        <circle cx="18" cy="18" r="6.2" fill="#ff7474" stroke="currentColor" stroke-width="2"/>
      </svg>
    `
    : `
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true" focusable="false">
        <circle cx="18" cy="18" r="9.5" stroke="currentColor" stroke-width="2.4"/>
        <circle cx="18" cy="18" r="6.2" stroke="currentColor" stroke-width="2"/>
      </svg>
    `;
}

function withShortcut(label: string, action: ShortcutAction): string {
  return shortcutsEnabled ? `${label} (${shortcutKeys[action]})` : label;
}

function setChzzkToolContent(button: HTMLElement, contentKey: string, html: string): void {
  if (button.dataset.cropClipContent === contentKey) {
    return;
  }

  button.dataset.cropClipContent = contentKey;
  button.innerHTML = html;
}

function setChzzkButtonPresentation(button: HTMLElement, contentKey: string, label: string, icon: string): void {
  button.setAttribute("aria-label", label);
  button.setAttribute("type", "button");
  button.removeAttribute("title");
  setChzzkToolContent(button, contentKey, `
    <span class="pzp-button__tooltip pzp-button__tooltip--top">${label}</span>
    <span class="pzp-ui-icon pzp-pc-setting-button__icon">${icon}</span>
  `);
}

function setRecordButtonContent(button: HTMLElement, full = false): void {
  const recording = currentRecordingState.status === RECORDING_STATUS.recording;
  const ownRecording = recording && (currentRecordingState.mode === RECORDING_MODE.full) === full;
  const command = recordingCommandInFlight;
  const starting = command === (full ? "START_FULL_RECORDING" : "START_RECORDING")
    || (ownRecording && !currentRecordingState.startedAt && !getDirectRecording()?.startedAt && !command);
  const blocked = currentRecordingState.recordingElsewhere === true && !starting;
  const otherMode = recording && !ownRecording;
  const pending = starting || command === "STOP_RECORDING" || command === "CANCEL_RECORDING";
  const pendingLabel = starting
    ? pendingRecordingTerminalCommand === "CANCEL_RECORDING" ? "시작 후 취소 예정" : pendingRecordingTerminalCommand ? "시작 후 정지 예정" : "시작 중 · 다시 누르면 정지"
    : command === "CANCEL_RECORDING" ? "취소 중" : "저장 중";
  let label = withShortcut(`${full ? "전체 " : ""}녹화 ${pending ? pendingLabel : ownRecording ? "정지" : "시작"}`, full ? "fullRecord" : "regionRecord");
  if (!recording && !pending && isSaving(full)) label += " · 이전 녹화 저장 중";
  if (blocked) label = "다른 탭에서 녹화 중";
  else if (otherMode) label = full ? "영역 녹화 중에는 전체 녹화를 시작할 수 없습니다" : "전체 녹화 중에는 영역 녹화를 시작할 수 없습니다";
  button.toggleAttribute("data-recording", ownRecording && !starting);
  button.setAttribute("aria-busy", String(pending));
  if (blocked || otherMode) button.setAttribute("aria-disabled", "true");
  else button.removeAttribute("aria-disabled");
  const icon = getRecordIconSvg(ownRecording && !starting, pending);
  if (full) {
    setChzzkButtonPresentation(button, `record:${label}:${ownRecording}`, label, icon);
  } else {
    button.setAttribute("aria-label", label);
    button.title = label;
    const iconState = pending ? "pending" : ownRecording ? "recording" : "idle";
    if (button.dataset.iconState !== iconState) {
      button.dataset.iconState = iconState;
      button.innerHTML = icon;
    }
  }
}

function getRecordingTimeText(): string {
  const recording = getDirectRecording();
  if (recordingCommandInFlight === "CANCEL_RECORDING") return "취소 중";
  if (recordingCommandInFlight === "STOP_RECORDING" || recording?.stopRequested) return "저장 중";
  const elapsedMs = getRecordingElapsedMs();
  if (elapsedMs === undefined) return "시작 중";
  return formatRecordingTimer(elapsedMs, showRecordingSize ? recording?.recordedBytes : undefined);
}

function syncRecordingCommandButtons(): void {
  // Update live buttons without rebuilding borders or touching disposed controls.
  document.querySelectorAll<HTMLElement>(".crop-clip-border .record-region").forEach(button => setRecordButtonContent(button));
  const fullButton = document.getElementById(CHZZK_RECORD_BUTTON_ID);
  if (fullButton) setRecordButtonContent(fullButton, true);
  document.querySelectorAll<HTMLElement>(`.crop-clip-border .record-time, #${CHZZK_RECORD_TIME_ID}`).forEach(badge => {
    badge.textContent = isSaving(badge.id === CHZZK_RECORD_TIME_ID) ? "저장 중" : getRecordingTimeText();
    if (!getDirectRecording() && !isSaving(false) && badge.classList.contains("record-time")
      && currentRecordingState.status !== RECORDING_STATUS.recording) badge.hidden = true;
  });
  requestChzzkToolSync();
}

function setChzzkCancelButtonContent(button: HTMLElement): void {
  const label = withShortcut("녹화 취소", "cancelRecording");
  setChzzkButtonPresentation(button, `cancel:${label}`, label, getTrashIconSvg());
}

function setChzzkScreenshotButtonContent(button: HTMLElement): void {
  const label = withShortcut("전체 스크린샷", "fullScreenshot");
  setChzzkButtonPresentation(button, `screenshot:${label}`, label, getCameraIconSvg());
}

function setChzzkButtonContent(button: HTMLElement): void {
  let label = withShortcut(PLAYER_TOOL_LABEL, "selectRegion");
  if (isRegionEditingLocked()) {
    label = currentRecordingState.recordingElsewhere ? "다른 탭에서 녹화 중" : "녹화 중에는 영역을 선택할 수 없습니다";
    button.setAttribute("aria-disabled", "true");
  } else {
    button.removeAttribute("aria-disabled");
  }
  setChzzkButtonPresentation(button, `select:${label}`, label, getCropIconSvg());
}

function showPlayerFeedback(message: string, duration = SEEK_FEEDBACK_DURATION_MS): void {
  const videoRect = findPrimaryVideoElement()?.getBoundingClientRect();
  const feedback = document.getElementById(SEEK_FEEDBACK_ID) ?? document.createElement("div");
  feedback.id = SEEK_FEEDBACK_ID;
  feedback.textContent = message;
  if (videoRect && videoRect.width > 0 && videoRect.height > 0) {
    feedback.style.left = `${videoRect.left + videoRect.width / 2}px`;
    feedback.style.top = `${videoRect.top + videoRect.height / 2}px`;
  } else {
    feedback.style.left = "50%";
    feedback.style.top = "50%";
  }
  document.body.appendChild(feedback);
  feedback.dataset.visible = "true";

  if (seekFeedbackTimerId !== null) {
    window.clearTimeout(seekFeedbackTimerId);
  }
  seekFeedbackTimerId = window.setTimeout(() => {
    feedback.dataset.visible = "false";
    seekFeedbackTimerId = null;
  }, duration);
}

function handlePlayerScreenshotActivation(event: MouseEvent): void {
  if (event.button !== 0) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  void captureFullScreenshot();
}

function seekPrimaryVideo(deltaSeconds: number): boolean {
  const video = findPrimaryVideoElement();
  if (!video || video.readyState < HTMLMediaElement.HAVE_METADATA) return false;

  const previousTime = video.currentTime;
  const seekable = video.seekable;
  const start = seekable.length ? seekable.start(0) : 0;
  const end = seekable.length ? seekable.end(seekable.length - 1) : video.duration;
  if (!Number.isFinite(end) || end <= start) return false;
  video.currentTime = clamp(previousTime + deltaSeconds, start, end);
  const movedSeconds = Number((video.currentTime - previousTime).toFixed(1));
  showPlayerFeedback(`${movedSeconds > 0 ? "+" : ""}${movedSeconds}초`);
  return true;
}

function handlePlayerToolActivation(event: MouseEvent): void {
  if (event.button !== 0) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  requestRegionSelection();
}

function handlePlayerRecordActivation(event: MouseEvent): void {
  if (event.button !== 0) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  if ((event.currentTarget as HTMLElement).getAttribute("aria-disabled") === "true") {
    return;
  }
  void toggleRecording(true).catch((error: Error) => window.alert(error.message));
}

function handlePlayerCancelActivation(event: MouseEvent): void {
  if (event.button !== 0) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  if (currentRecordingState.status !== RECORDING_STATUS.recording || currentRecordingState.mode !== RECORDING_MODE.full) {
    return;
  }

  void cancelRecording().catch((error: Error) => window.alert(error.message));
}

const boundPlayerButtons = new WeakSet<HTMLElement>();

function bindDirectPlayerActivation(button: HTMLElement, handler: (event: MouseEvent) => void): void {
  if (boundPlayerButtons.has(button)) {
    return;
  }

  boundPlayerButtons.add(button);
  button.addEventListener("pointerdown", handler);
  button.addEventListener("click", (event) => {
    // Pointer activation already ran on pointerdown, regardless of click delay.
    if (event.detail === 0) handler(event);
    else {
      event.preventDefault();
      event.stopPropagation();
    }
  });
}

function isVisibleElement(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function getPzpButtons(root: ParentNode = document): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(CHZZK_NATIVE_BUTTON_SELECTOR))
    .filter((button) => !playerControlIds.has(button.id));
}

function getVisiblePzpButtons(root: ParentNode = document): HTMLElement[] {
  return getPzpButtons(root).filter(isVisibleElement);
}

function compareBottomRight(a: DOMRect, b: DOMRect): number {
  const bottomDifference = b.bottom - a.bottom;
  if (Math.abs(bottomDifference) > PLAYER_BUTTON_ROW_TOLERANCE_PX) {
    return bottomDifference;
  }
  return b.right - a.right;
}

function findChzzkButtonHost(): HTMLElement | null {
  const explicitHosts = Array.from(
    document.querySelectorAll<HTMLElement>(CHZZK_BUTTON_HOST_SELECTOR),
  )
    .map((host) => {
      if (!getPzpButtons(host).length) return null;
      const rect = host.getBoundingClientRect();
      return { host, rect, visible: rect.width > 0 && rect.height > 0 };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => Number(b.visible) - Number(a.visible) || compareBottomRight(a.rect, b.rect));

  const explicitHost = explicitHosts[0];
  if (explicitHost) {
    return explicitHost.host;
  }

  const videoRect = findPrimaryVideoElement()?.getBoundingClientRect();
  const groups = new Map<HTMLElement, { host: HTMLElement; reference: HTMLElement; rect: DOMRect }>();
  for (const button of getVisiblePzpButtons()) {
    const host = button.parentElement;
    if (!host || !isVisibleElement(host)) {
      continue;
    }

    const buttonRect = button.getBoundingClientRect();
    if (videoRect && (buttonRect.bottom < videoRect.top || buttonRect.top > videoRect.bottom + PLAYER_TOOL_VERTICAL_TOLERANCE_PX)) {
      continue;
    }

    const current = groups.get(host);
    if (!current || buttonRect.left < current.reference.getBoundingClientRect().left) {
      groups.set(host, { host, reference: button, rect: host.getBoundingClientRect() });
    }
  }

  const candidates = Array.from(groups.values())
    .filter((item) => {
      if (!videoRect) {
        return true;
      }
      return item.rect.bottom >= videoRect.top && item.rect.top <= videoRect.bottom + PLAYER_TOOL_VERTICAL_TOLERANCE_PX;
    })
    .sort((a, b) => compareBottomRight(a.rect, b.rect));

  const fallback = candidates[0];
  return fallback?.host ?? null;
}

function showFullRecordingControls(): boolean {
  return currentRecordingState.status === RECORDING_STATUS.recording
    && currentRecordingState.mode === RECORDING_MODE.full;
}

function playerButton(
  id: string,
  isVisible: () => boolean,
  update: (button: HTMLButtonElement) => void,
  activate: (event: MouseEvent) => void,
) {
  return {
    id,
    isVisible,
    render(existing: HTMLElement | null): HTMLButtonElement {
      const button = existing instanceof HTMLButtonElement ? existing : document.createElement("button");
      if (existing && existing !== button) existing.remove();
      button.id = id;
      button.className = CHZZK_TOOL_BUTTON_CLASS;
      button.type = "button";
      update(button);
      bindDirectPlayerActivation(button, activate);
      return button;
    },
  };
}

const playerControls = [
  {
    id: CHZZK_RECORD_TIME_ID,
    isVisible: () => showFullRecordingControls() || isSaving(true),
    render(existing: HTMLElement | null): HTMLElement {
      const badge = existing ?? document.createElement("span");
      badge.id = CHZZK_RECORD_TIME_ID;
      badge.className = `${CHZZK_TOOL_BUTTON_CLASS} crop-clip-record-time`;
      badge.setAttribute("aria-hidden", "true");
      badge.hidden = false;
      badge.textContent = isSaving(true) ? "저장 중" : getRecordingTimeText();
      return badge;
    },
  },
  playerButton(CHZZK_RECORD_BUTTON_ID, () => fullRecordButtonEnabled || showFullRecordingControls(), (button) => setRecordButtonContent(button, true), handlePlayerRecordActivation),
  playerButton(CHZZK_CANCEL_BUTTON_ID, showFullRecordingControls, setChzzkCancelButtonContent, handlePlayerCancelActivation),
  playerButton(CHZZK_SCREENSHOT_BUTTON_ID, () => fullScreenshotButtonEnabled, setChzzkScreenshotButtonContent, handlePlayerScreenshotActivation),
  playerButton(CHZZK_TOOL_BUTTON_ID, () => true, setChzzkButtonContent, handlePlayerToolActivation),
];
const playerControlIds = new Set(playerControls.map(control => control.id));
const playerControlSelector = Array.from(playerControlIds, id => `#${id}`).join(",");

function syncChzzkToolButton(candidate?: HTMLElement | null): void {
  if (!isChzzkPage || isChzzkClipEditorPage()) return;

  const host = candidate === undefined ? findChzzkButtonHost() : candidate;
  if (host !== observedChzzkToolHost) {
    stopChzzkToolObservation();
    if (host) observeChzzkToolHost(host);
    for (const control of document.querySelectorAll(playerControlSelector)) {
      if (control.parentElement !== host) control.remove();
    }
    requestRegionLayoutSync();
  }
  if (host) stopChzzkToolDiscovery();
  else startChzzkToolDiscovery();
  syncChzzkRecordTimer();

  const visibleControls: HTMLElement[] = [];
  for (const control of playerControls) {
    const existing = document.getElementById(control.id);
    if (!host || !control.isVisible()) {
      existing?.remove();
    } else {
      visibleControls.push(control.render(existing));
    }
  }
  if (!host) return;

  const needsReinsert = visibleControls.some((element, index) => element.parentElement !== host
    || (index + 1 < visibleControls.length && element.nextElementSibling !== visibleControls[index + 1]));
  if (needsReinsert) {
    for (const element of visibleControls) element.remove();
    const firstControl = Array.from(host.children).find(child => child instanceof HTMLElement) ?? null;
    for (const element of visibleControls) host.insertBefore(element, firstControl);
  }
}

function requestChzzkToolSync(): void {
  if (chzzkToolSyncFrame !== null) {
    return;
  }

  chzzkToolSyncFrame = window.requestAnimationFrame(() => {
    chzzkToolSyncFrame = null;
    syncChzzkToolButton();
  });
}

function syncChzzkRecordTimer(): void {
  if (!observedChzzkToolHost || !showFullRecordingControls()) {
    if (chzzkRecordTimerId !== null) window.clearInterval(chzzkRecordTimerId);
    chzzkRecordTimerId = null;
    return;
  }

  chzzkRecordTimerId ??= window.setInterval(() => {
    const timeBadge = document.getElementById(CHZZK_RECORD_TIME_ID);
    if (timeBadge) {
      const text = getRecordingTimeText();
      if (timeBadge.textContent !== text) timeBadge.textContent = text;
    }
  }, MILLISECONDS_PER_SECOND / 10);
}

function stopChzzkToolDiscovery(): void {
  if (chzzkToolDiscoveryTimerId !== null) {
    window.clearInterval(chzzkToolDiscoveryTimerId);
    chzzkToolDiscoveryTimerId = null;
  }
}

function startChzzkToolDiscovery(): void {
  if (chzzkToolDiscoveryTimerId !== null) {
    return;
  }

  chzzkToolDiscoveryTimerId = window.setInterval(() => {
    if (isChzzkClipEditorPage()) {
      suspendPlayerTools();
      return;
    }
    const host = findChzzkButtonHost();
    if (host) syncChzzkToolButton(host);
  }, CHZZK_TOOL_DISCOVERY_INTERVAL_MS);
}

function nodesContain(nodes: NodeList, selector: string): boolean {
  return Array.from(nodes).some(node => node instanceof Element && (node.matches(selector) || Boolean(node.querySelector(selector))));
}

function stopChzzkToolObservation(): void {
  chzzkToolObserver?.disconnect();
  chzzkToolObserver = null;
  observedChzzkToolHost = null;
}

function observeChzzkToolHost(toolHost: HTMLElement): void {
  observedChzzkToolHost = toolHost;
  const ancestry: Element[] = [];
  for (let node: Element | null = toolHost; node; node = node.parentElement) ancestry.push(node);
  const controlsRoot = toolHost.closest(".pzp-pc__bottom, .pzp-pc-ui-bottom") ?? toolHost.parentElement ?? toolHost;
  chzzkToolObserver = new MutationObserver((records) => {
    if (isChzzkClipEditorPage()) {
      suspendPlayerTools();
      return;
    }
    // The same player can move into the mini player before the room is rebuilt.
    if (!toolHost.isConnected || ancestry.some((node, index) => node.parentElement !== (ancestry[index + 1] ?? null))) {
      stopChzzkToolObservation();
      syncChzzkToolButton();
      requestRegionLayoutSync();
      return;
    }
    if (records.some(record => nodesContain(record.addedNodes, CHZZK_BUTTON_HOST_SELECTOR))) {
      syncChzzkToolButton();
    } else if (playerControls.some(control => control.isVisible() && document.getElementById(control.id)?.parentElement !== toolHost)) {
      syncChzzkToolButton(toolHost);
    }
    if (currentRegions.length && records.some(record => nodesContain(record.addedNodes, "video") || nodesContain(record.removedNodes, "video"))) {
      requestRegionLayoutSync();
    }
  });
  chzzkToolObserver.observe(controlsRoot, { childList: true, subtree: true });
  // A restarted live room can replace a wrapper above the player without navigating.
  for (let ancestor = controlsRoot?.parentElement; ancestor; ancestor = ancestor.parentElement) {
    chzzkToolObserver.observe(ancestor, { childList: true });
  }
}

function suspendPlayerTools(): void {
  stopChzzkToolObservation();
  stopChzzkToolDiscovery();
  if (chzzkToolSyncFrame !== null) {
    window.cancelAnimationFrame(chzzkToolSyncFrame);
    chzzkToolSyncFrame = null;
  }
  syncChzzkRecordTimer();
  stopRegionLayoutWatch();
  teardownOverlay();
  removeSelectionBorders();
  screenshotPreviewRevision += 1;
  document.getElementById(SCREENSHOT_STACK_ID)?.querySelectorAll<HTMLElement>(".screenshot-card").forEach(removeScreenshotCard);
  currentRegion = null;
  currentRegions = [];
  for (const { id } of playerControls) {
    document.getElementById(id)?.remove();
  }
}

function syncPlayerToolsForLocation(): void {
  openingCapture.releaseStandby();
  if (isChzzkClipEditorPage()) {
    suspendPlayerTools();
    return;
  }

  void refreshBorder()
    .then(() => syncChzzkToolButton())
    .catch(() => {});
}

function isRegionEditingLocked(state = currentRecordingState): boolean {
  return state.status === RECORDING_STATUS.recording || state.recordingElsewhere === true;
}

function isRegionDeletionLocked(): boolean {
  return currentRecordingState.recordingElsewhere === true
    || (currentRecordingState.status === RECORDING_STATUS.recording && currentRecordingState.mode !== RECORDING_MODE.full);
}

function activateRegionAtPoint(x: number, y: number): void {
  if (isRegionEditingLocked()) {
    return;
  }

  const renderedRect = getVideoRenderedViewportRect();
  const nextIndex = currentRegions.findIndex((region) => {
    const displayRegion = resolveRegionToViewport(region, renderedRect);
    return x >= displayRegion.x && x <= displayRegion.x + displayRegion.width
      && y >= displayRegion.y && y <= displayRegion.y + displayRegion.height;
  });
  if (nextIndex >= 0) {
    setActiveRegion(nextIndex);
  }
}

function handleShortcut(event: KeyboardEvent): void {
  if (isChzzkClipEditorPage()) {
    return;
  }

  if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || isEditableShortcutTarget(event.target)) {
    return;
  }

  if (seekEnabled && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    if (seekPrimaryVideo(event.key === "ArrowLeft" ? -seekSeconds : seekSeconds)) event.preventDefault();
    return;
  }

  if (!shortcutsEnabled) {
    return;
  }

  const key = getShortcutKey(event);
  if (multiRegionEnabled && /^[1-4]$/.test(key) && !Object.values(shortcutKeys).includes(key)) {
    const nextIndex = Number(key) - 1;
    if (nextIndex < getActiveRegionLimit() && currentRegions[nextIndex]) {
      event.preventDefault();
      setActiveRegion(nextIndex);
    }
    return;
  }

  if (key === shortcutKeys.selectRegion) {
    event.preventDefault();
    requestRegionSelection();
  } else if (key === shortcutKeys.clearRegion) {
    event.preventDefault();
    if (selectionActive) {
      cancelSelection();
      return;
    }
    removeRegionAtIndex(activeRegionIndex);
  } else if (key === shortcutKeys.clearAllRegions) {
    event.preventDefault();
    if (isRegionDeletionLocked()) {
      return;
    }
    if (selectionActive) {
      cancelSelection();
    }
    clearSavedRegions();
  } else if (key === shortcutKeys.regionRecord) {
    event.preventDefault();
    void toggleRecording().catch((error: Error) => window.alert(error.message));
  } else if (key === shortcutKeys.cancelRecording) {
    void cancelRecording(event).catch((error: Error) => window.alert(error.message));
  } else if (key === shortcutKeys.regionScreenshot) {
    event.preventDefault();
    void captureRegionScreenshot();
  } else if (key === shortcutKeys.fullRecord) {
    event.preventDefault();
    void toggleRecording(true).catch((error: Error) => window.alert(error.message));
  } else if (key === shortcutKeys.fullScreenshot) {
    event.preventDefault();
    void captureFullScreenshot();
  }
}

function findPrimaryVideoElement(): HTMLVideoElement | null {
  const pictureInPictureVideo = document.pictureInPictureElement;
  if (pictureInPictureVideo instanceof HTMLVideoElement) {
    return pictureInPictureVideo;
  }

  const videos = Array.from(document.querySelectorAll("video"));
  let best: HTMLVideoElement | null = null;
  let bestScore = -1;
  for (const video of videos) {
    const rect = video.getBoundingClientRect();
    const area = Math.max(0, rect.width) * Math.max(0, rect.height);
    const visibleWidth = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const visibleHeight = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
    const visibleArea = visibleWidth * visibleHeight;
    const style = window.getComputedStyle(video);
    if (area === 0 || style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      continue;
    }

    const hasSource = Boolean(video.currentSrc || video.srcObject || video.getAttribute("src"));
    const hasFrame = video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0;
    const isPlaying = hasFrame && !video.paused && !video.ended;
    const score = visibleArea * VISIBLE_VIDEO_SCORE_WEIGHT
      + area
      + (hasSource ? area : 0)
      + (hasFrame ? area * VIDEO_FRAME_SCORE_WEIGHT : 0)
      + (isPlaying ? area * VISIBLE_VIDEO_SCORE_WEIGHT : 0);
    if (score >= bestScore) {
      best = video;
      bestScore = score;
    }
  }

  return best;
}

if (isExtensionContextAvailable()) {
  chrome.runtime.onMessage.addListener((message: ContentCommand, _sender, sendResponse: (response: MessageResponse<boolean | RecordingProgress> | RegionGeometryResponse | RegionGeometriesResponse) => void) => {
    if (message.type === "PREPARE_DIRECT_RECORDING") {
      const video = findPrimaryVideoElement();
      const preferSoftware = canUseSoftwareRecording(video, message.settings, Boolean(message.fullPlayer));
      if (video && preferSoftware) {
        openingCapture.prepare(video, message.playback, message.settings, message.recordingId, Boolean(message.fullPlayer));
      }
      const prepare = message.fullPlayer && message.settings.enableOriginalStreamRecording
        ? Promise.resolve() : prepareDirectRecordingEncoder(message.settings,
          message.settings.recordingCodec === "hevc" && video !== null && playbackUsesHevc(video), preferSoftware);
      void prepare
        .then(() => {
          preparedRecordingId = message.recordingId;
          sendResponse({ ok: true });
        })
        .catch((error: Error) => {
          openingCapture.cancel(message.recordingId);
          sendResponse({ ok: false, error: error.message });
        });
      return true;
    }

    if (message.type === "HAS_DIRECT_RECORDING") {
      sendResponse({ ok: true, data: hasRecording(message.recordingId) });
      return false;
    }

    if (message.type === "GET_RECORDING_PROGRESS") {
      const recording = getDirectRecording();
      const elapsedMs = getRecordingElapsedMs();
      const data = recording?.recordingId === message.recordingId && elapsedMs !== undefined
        ? { elapsedMs, bytes: recording.recordedBytes } : undefined;
      sendResponse({ ok: true, data });
      return false;
    }

    if (message.type === "GET_REGION_GEOMETRY") {
      const region = getCurrentRegionGeometry();
      sendResponse(region ? { ok: true, data: region } : { ok: false, error: "현재 선택된 녹화 영역을 찾지 못했습니다." });
      return false;
    }

    if (message.type === "GET_REGION_GEOMETRIES") {
      const regions = getCurrentRegionGeometries();
      sendResponse(regions.length > 0 ? { ok: true, data: regions } : { ok: false, error: "현재 선택된 녹화 영역을 찾지 못했습니다." });
      return false;
    }

    if (message.type === "GET_PLAYER_REGION_GEOMETRY") {
      const region = getPlayerRegionGeometry();
      sendResponse(region ? { ok: true, data: region } : { ok: false, error: "재생 중인 영상 영역을 찾지 못했습니다." });
      return false;
    }

    if (message.type === "CAPTURE_FULL_SCREENSHOT") {
      void captureFullScreenshot(false)
        .then((response) => sendResponse(response))
        .catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }

    if (message.type === "START_DIRECT_RECORDING") {
      void startDirectRecording(message, openingCapture.forRecording(message.recordingId))
        .then((response) => sendResponse(response))
        .catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }

    if (message.type === "STOP_DIRECT_RECORDING") {
      void stopDirectRecording(message.recordingId)
        .then((response) => sendResponse(response))
        .catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }

    if (message.type === "CANCEL_DIRECT_RECORDING") {
      openingCapture.cancel(message.recordingId);
      void cancelDirectRecording(message.recordingId)
        .then((response) => sendResponse(response))
        .catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }

    if (message.type !== "START_SELECTION") {
      return false;
    }

    void (async () => {
      const state = await loadState();

      if (isRegionEditingLocked(state.recordingState)) {
        sendResponse({ ok: false, error: "녹화 중에는 영역을 선택할 수 없습니다." });
        return;
      }

      currentRegion = state.region;
      currentRegions = state.regions;
      currentRecordingState = state.recordingState;
      applyPlayerSettings(state.settings);
      if (trimRegionsToLimit()) showSelectionBorders(currentRegions);
      startSelection();
      sendResponse({ ok: true });
    })().catch((error: unknown) => {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : "영역 선택을 시작하지 못했습니다." });
    });

    return true;
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") {
      return;
    }
    if (changes.region || changes.regions || changes.recordingState || changes.settings) {
      storedStateRevision++;
    }

    if (isChzzkClipEditorPage()) {
      suspendPlayerTools();
      return;
    }

    if (changes.region) {
      currentRegion = normalizeRegion(changes.region.newValue);
    }

    if (changes.regions) {
      currentRegions = normalizeRegions(changes.regions.newValue, currentRegion);
    }

    if (changes.region || changes.regions) {
      void refreshBorder();
    }

    if (changes.recordingState) {
      const nextState = getPlayerRecordingState(normalizeRecordingState(changes.recordingState.newValue), getLocalRecordingId());
      currentRecordingState = nextState;
      syncPlaybackAudio();
      if (selectionActive && isRegionEditingLocked(nextState)) {
        cancelSelection("녹화 중에는 영역을 다시 선택할 수 없습니다.");
      }
      // A background tab may not receive an animation frame until it is focused.
      syncChzzkToolButton();
    }

    if (changes.settings) {
      applyPlayerSettings(normalizeSettings(changes.settings.newValue));
      requestChzzkToolSync();
    }
    if (changes.recordingState || changes.settings) {
      if (trimRegionsToLimit() || changes.recordingState) showSelectionBorders(currentRegions);
    }
  });
}

window.addEventListener("resize", requestRegionLayoutSync);

window.addEventListener("scroll", requestRegionLayoutSync, { capture: true, passive: true });

window.addEventListener("pointerdown", (event) => {
  if (isChzzkClipEditorPage() || event.button !== 0 || selectionActive || currentRegions.length === 0) {
    return;
  }
  activateRegionAtPoint(event.clientX, event.clientY);
}, true);

window.addEventListener("pagehide", () => {
  openingCapture.releaseStandby();
  openingCapture.cancel();
  stopDirectRecordingForUnload();
});

window.addEventListener("beforeunload", () => {
  if (!getDirectRecording()) {
    return;
  }

  stopDirectRecordingForUnload();
});

window.addEventListener("keydown", (event) => {
  handleShortcut(event);
  if (event.defaultPrevented) {
    return;
  }

  if (!getDirectRecording()) {
    return;
  }

  const isReloadKey = event.key === "F5" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "r");
  if (!isReloadKey) {
    return;
  }

  event.preventDefault();
  void stopDirectRecording().catch((error: Error) => {
    window.alert(error.message);
  });
}, true);

  const navigationApi = (window as Window & { navigation?: EventTarget }).navigation;
  if (navigationApi) navigationApi.addEventListener("currententrychange", syncPlayerToolsForLocation);
  else window.addEventListener("popstate", syncPlayerToolsForLocation);

  if (isChzzkPage) {
    document.addEventListener("visibilitychange", syncPlaybackAudio);
    for (const type of ["playing", "canplay", "durationchange", "volumechange", "resize"]) {
      document.addEventListener(type, event => {
        if (event.target instanceof HTMLVideoElement) syncPlaybackAudio();
      }, true);
    }
    document.addEventListener("playing", prepareEncoderDuringPlayback, true);
    document.addEventListener("playing", event => {
      if (!(event.target instanceof HTMLVideoElement)) return;
      const toolPlayer = observedChzzkToolHost?.closest(".chzzk_player, .pzp");
      if (!toolPlayer?.contains(event.target)) syncChzzkToolButton();
    }, true);
    if (Array.from(document.querySelectorAll("video")).some(video =>
      !video.paused && !video.ended && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
    )) prepareEncoderDuringPlayback();
  }

  if (isChzzkClipEditorPage()) {
    suspendPlayerTools();
  } else {
    void initializePageState()
      .catch(() => {})
      .then(() => syncChzzkToolButton());
  }
})();
