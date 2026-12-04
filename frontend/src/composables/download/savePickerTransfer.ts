import {
  isSaveFilePickerSupported,
  promptSaveFileHandle,
  readWebSaveFilePickerPreference,
  streamRoutesToFileHandle,
} from "../../downloads/saveFilePicker";
import { isCorsBlockedDirectCdn, type SourceContext } from "./helpers";
import {
  createLocalizedMessage,
  formatSavePathLabel,
  type DownloadMessageKey,
} from "../../utils/downloadI18n";
import type { useVideoStore } from "../../stores/video";

export interface SavePickerTransferDeps {
  videoStore: ReturnType<typeof useVideoStore>;
  getLocale: () => string;
  t: (
    key: DownloadMessageKey,
    params?: Record<string, string | number>,
  ) => string;
  showToast: (
    message: string,
    type?: "success" | "error" | "warning" | "info",
    duration?: number,
  ) => unknown;
  ownsTask: (id: number, controller: AbortController) => boolean;
  deliveryTasks: Map<string, number>;
}

/**
 * Attempts opt-in `showSaveFilePicker` streaming download when enabled and
 * supported. Returns `true` when the download reached a terminal outcome
 * (completed, cancelled, or ownership lost), or `false` when the caller should
 * continue to standard SW/Blob download fallback.
 */
export async function tryRunSavePickerTransfer(
  params: {
    url: string;
    filename: string;
    downloadId: number;
    deliveryId: string;
    controller: AbortController;
    savePickerCtx: SourceContext | undefined;
  },
  deps: SavePickerTransferDeps,
): Promise<boolean> {
  const { url, filename, downloadId, deliveryId, controller, savePickerCtx } =
    params;
  const { videoStore, getLocale, t, showToast, ownsTask, deliveryTasks } = deps;

  if (
    savePickerCtx?.tbvideo ||
    isCorsBlockedDirectCdn(url) ||
    !readWebSaveFilePickerPreference() ||
    !isSaveFilePickerSupported()
  ) {
    return false;
  }

  const promptRes = await promptSaveFileHandle(
    filename,
    savePickerCtx?.formatMime,
  );
  if (!ownsTask(downloadId, controller)) return true;

  if (promptRes.status === "cancelled") {
    deliveryTasks.delete(deliveryId);
    videoStore.updateDownload(downloadId, {
      status: "cancelled",
      statusText: t("status_cancelled"),
      statusMessage: createLocalizedMessage("status_cancelled"),
      error: null,
      errorMessage: null,
      speed: 0,
      abortController: null,
    });
    return true;
  }

  if (promptRes.status !== "granted") {
    return false;
  }

  const directRoutes = Array.from(
    new Set([url, ...(savePickerCtx?.routes ?? [])]),
  ).slice(0, 3);
  const startedAt = Date.now();
  videoStore.updateDownload(downloadId, {
    filename: promptRes.suggestedName,
    status: "downloading",
    statusText: t("status_save_picker_writing"),
    statusMessage: createLocalizedMessage("status_save_picker_writing"),
    savePath: "save_picker",
    savePathKey: "save_picker",
    savePathLabel: formatSavePathLabel("save_picker", getLocale()),
    progressKind: "bytes",
    percent: 0,
    loaded: 0,
    total: savePickerCtx?.sources?.[0]?.size_bytes ?? 0,
    totalIsExact: false,
  });

  try {
    const result = await streamRoutesToFileHandle({
      handle: promptRes.handle,
      routes: directRoutes,
      signal: controller.signal,
      onProgress: ({ loaded, total, totalIsExact, percent }) => {
        if (!ownsTask(downloadId, controller)) return;
        const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000);
        videoStore.updateDownload(downloadId, {
          status: "downloading",
          statusText: t("status_save_picker_writing"),
          statusMessage: createLocalizedMessage("status_save_picker_writing"),
          loaded,
          total,
          totalIsExact: Boolean(totalIsExact),
          transferred: loaded,
          percent,
          elapsed,
          speed: loaded / elapsed,
          averageSpeed: loaded / elapsed,
        });
      },
    });
    if (!ownsTask(downloadId, controller)) return true;
    const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000);
    deliveryTasks.delete(deliveryId);
    videoStore.updateDownload(downloadId, {
      filename: promptRes.suggestedName,
      status: "completed",
      statusText: t("status_save_picker_done"),
      statusMessage: createLocalizedMessage("status_save_picker_done"),
      percent: 100,
      loaded: result.loaded,
      total: result.total,
      totalIsExact: true,
      transferred: result.loaded,
      speed: 0,
      elapsed,
      averageSpeed: result.loaded / elapsed,
      abortController: null,
    });
    showToast(
      t("toast_save_picker_saved", { filename: promptRes.suggestedName }),
    );
    return true;
  } catch (err) {
    if (!ownsTask(downloadId, controller)) return true;
    if (
      controller.signal.aborted ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      deliveryTasks.delete(deliveryId);
      videoStore.updateDownload(downloadId, {
        status: "cancelled",
        statusText: t("status_cancelled"),
        statusMessage: createLocalizedMessage("status_cancelled"),
        error: null,
        errorMessage: null,
        speed: 0,
        abortController: null,
      });
      return true;
    }
    // Fall back cleanly to standard SW/Blob download if direct fetch is CORS-blocked.
    videoStore.updateDownload(downloadId, {
      savePath: undefined,
      savePathKey: undefined,
      savePathLabel: undefined,
    });
    return false;
  }
}
