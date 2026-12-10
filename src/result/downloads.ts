import { createObjectUrlSource } from "./media.js";
import type { BackgroundResultMessage, MessageResponse } from "../shared/messages.js";

const DOWNLOAD_URL_REVOKE_DELAY_MS = 1_000;

const SEQUENTIAL_DOWNLOAD_DELAY_MS = 350;
const params = new URLSearchParams(globalThis.location?.search);
const backgroundRecordingId = params.get("background") === "1" ? params.get("id") : null;

export async function sendBackgroundResult<T>(message: BackgroundResultMessage): Promise<T | undefined> {
  const response = await chrome.runtime.sendMessage<BackgroundResultMessage, MessageResponse<T>>(message);
  if (!response?.ok) throw new Error(response?.error ?? "백그라운드 저장 응답을 받지 못했습니다.");
  return response.data;
}

function createDownloadUrl(source: Blob | string, filename: string) {
  // Legacy H.264 clips use Matroska internally. Keep their chosen filename on download.
  if (source instanceof Blob && filename.toLowerCase().endsWith(".webm")) {
    source = source.slice(0, source.size, "application/octet-stream");
  }
  return createObjectUrlSource(source);
}

export function downloadSource(source: Blob | string, filename: string): void {
  const { url, revoke } = createDownloadUrl(source, filename);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.click();
  if (revoke) {
    window.setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_REVOKE_DELAY_MS);
  }
}

function waitForDownloadCompletion(downloadId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      chrome.downloads.onErased.removeListener(onErased);
      error ? reject(error) : resolve();
    };
    const checkState = (state?: string, error?: string) => {
      if (state === "complete") {
        finish();
      } else if (state === "interrupted") {
        finish(new Error(`다운로드가 중단되었습니다${error ? `: ${error}` : "."}`));
      }
    };
    const onChanged = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id === downloadId) {
        checkState(delta.state?.current, delta.error?.current);
      }
    };
    const onErased = (id: number) => {
      if (id === downloadId) finish(new Error("다운로드 기록이 지워졌습니다."));
    };

    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.onErased.addListener(onErased);
    void chrome.downloads.search({ id: downloadId }).then(([item]) => {
      if (!item) {
        finish(new Error("시작한 다운로드를 찾지 못했습니다."));
        return;
      }
      checkState(item.state, item.error);
    }, (error: unknown) => {
      finish(error instanceof Error ? error : new Error("다운로드 상태를 확인하지 못했습니다."));
    });
  });
}

async function beginConfirmedDownload(source: Blob | string, filename: string): Promise<{ completion: Promise<void> }> {
  const { url, revoke } = createDownloadUrl(source, filename);
  try {
    if (backgroundRecordingId) {
      const recordingId = backgroundRecordingId;
      const downloadId = await sendBackgroundResult<number>({ type: "BACKGROUND_RESULT", action: "download", recordingId, url, filename });
      if (downloadId === undefined) throw new Error("시작한 다운로드를 찾지 못했습니다.");
      const completion = (async () => {
        for (;;) {
          const status = await sendBackgroundResult<string>({ type: "BACKGROUND_RESULT", action: "downloadStatus", recordingId, downloadId });
          if (status === "complete") return;
          if (status !== "in_progress") throw new Error("다운로드가 중단되었습니다.");
          await new Promise(resolve => window.setTimeout(resolve, SEQUENTIAL_DOWNLOAD_DELAY_MS));
        }
      })().finally(() => { if (revoke) URL.revokeObjectURL(url); });
      return { completion };
    }
    const downloadId = await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false });
    const completion = waitForDownloadCompletion(downloadId).finally(() => {
      if (revoke) {
        URL.revokeObjectURL(url);
      }
    });
    return { completion };
  } catch (error) {
    if (revoke) {
      URL.revokeObjectURL(url);
    }
    throw error;
  }
}

export async function downloadSourcesSequentially(items: Array<{ source: Blob | string; filename: string }>): Promise<void> {
  for (const item of [...items].sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true }))) {
    downloadSource(item.source, item.filename);
    await new Promise(resolve => window.setTimeout(resolve, SEQUENTIAL_DOWNLOAD_DELAY_MS));
  }
}

export async function downloadSourcesAndConfirm(items: Array<{ source: Blob | string; filename: string }>, reverseOrder = false): Promise<void> {
  const orderedItems = [...items].sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true }));
  if (reverseOrder) {
    orderedItems.reverse();
  }
  for (const item of orderedItems) {
    const { completion } = await beginConfirmedDownload(item.source, item.filename);
    await completion;
  }
}
