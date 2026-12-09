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

export const SAVE_PICKER_SPEED_TICK_MS = 500;
export const SAVE_PICKER_SPEED_WINDOW_MS = 2_000;
export const SAVE_PICKER_IDLE_STATUS_MS = 3_000;
const SAVE_PICKER_BUCKET_COALESCE_MS = 50;

interface SavePickerSpeedSample {
  at: number;
  bytes: number;
}

/**
 * Tracks honest sliding-window live speed for streaming `showSaveFilePicker`
 * writes while keeping cumulative `averageSpeed` separate. When chunks stop
 * arriving, old window buckets age out and live `speed` decays cleanly to `0`.
 */
export function createSavePickerSpeedTracker(
  startedAt: number,
  options?: { windowMs?: number },
) {
  const safeStartedAt = Number.isFinite(startedAt) ? startedAt : 0;
  const rawWindowMs = options?.windowMs;
  const windowMs =
    typeof rawWindowMs === "number" && Number.isFinite(rawWindowMs)
      ? Math.max(200, rawWindowMs)
      : SAVE_PICKER_SPEED_WINDOW_MS;
  const samples: SavePickerSpeedSample[] = [];
  let windowBytes = 0;
  let totalLoaded = 0;
  let lastMonotonicNow = safeStartedAt;
  let lastReceivedAt = safeStartedAt;

  function clampNow(nowMs: number): number {
    const t =
      Number.isFinite(nowMs) && nowMs > lastMonotonicNow
        ? nowMs
        : lastMonotonicNow;
    lastMonotonicNow = t;
    return t;
  }

  function prune(t: number): void {
    const cutoff = t - windowMs;
    while (samples.length > 0 && samples[0].at <= cutoff) {
      windowBytes -= samples[0].bytes;
      samples.shift();
    }
    if (windowBytes < 0 || samples.length === 0) {
      windowBytes = 0;
    }
  }

  function recordLoaded(loaded: number, nowMs: number): void {
    const t = clampNow(nowMs);
    const safeLoaded = Number.isFinite(loaded) && loaded > 0 ? loaded : 0;
    const delta = safeLoaded - totalLoaded;
    if (delta > 0) {
      totalLoaded = safeLoaded;
      lastReceivedAt = t;
      const last = samples[samples.length - 1];
      if (last && t - last.at < SAVE_PICKER_BUCKET_COALESCE_MS) {
        // Keep `last.at` fixed as the bucket start timestamp so continuous
        // high-frequency chunks still age out cleanly after `windowMs`.
        last.bytes += delta;
      } else {
        samples.push({ at: t, bytes: delta });
      }
      windowBytes += delta;
    }
    prune(t);
  }

  function snapshot(nowMs: number): {
    speed: number;
    averageSpeed: number;
    elapsed: number;
    idleMs: number;
    loaded: number;
  } {
    const t = clampNow(nowMs);
    prune(t);
    const elapsed = Math.max(0, (t - safeStartedAt) / 1000);
    const averageSpeed =
      totalLoaded > 0 ? totalLoaded / Math.max(0.05, elapsed) : 0;
    const idleMs = Math.max(0, t - lastReceivedAt);
    if (windowBytes <= 0 || samples.length === 0) {
      return { speed: 0, averageSpeed, elapsed, idleMs, loaded: totalLoaded };
    }
    const windowStartMs = Math.max(safeStartedAt, t - windowMs);
    const windowSec = Math.max(0.05, (t - windowStartMs) / 1000);
    return {
      speed: windowBytes / windowSec,
      averageSpeed,
      elapsed,
      idleMs,
      loaded: totalLoaded,
    };
  }

  return {
    recordLoaded,
    snapshot,
  };
}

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
  const speedTracker = createSavePickerSpeedTracker(startedAt);
  let latestLoaded = 0;
  let latestTotal = savePickerCtx?.sources?.[0]?.size_bytes ?? 0;
  let latestTotalIsExact = false;
  let latestPercent = 0;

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
    total: latestTotal,
    totalIsExact: false,
    transferred: 0,
    elapsed: 0,
    speed: 0,
    averageSpeed: 0,
  });

  let ticker: ReturnType<typeof setInterval> | null = null;
  const stopTicker = () => {
    if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  };

  const publishLiveSnapshot = (nowMs: number, fromProgress: boolean) => {
    if (controller.signal.aborted || !ownsTask(downloadId, controller)) {
      stopTicker();
      return;
    }
    const snap = speedTracker.snapshot(nowMs);
    const isIdle = !fromProgress && snap.idleMs >= SAVE_PICKER_IDLE_STATUS_MS;
    const statusKey: DownloadMessageKey = isIdle
      ? snap.loaded > 0
        ? "status_waiting_data"
        : "status_waiting_server"
      : "status_save_picker_writing";
    videoStore.updateDownload(downloadId, {
      status: "downloading",
      statusText: t(statusKey),
      statusMessage: createLocalizedMessage(statusKey),
      loaded: latestLoaded,
      total: latestTotal,
      totalIsExact: latestTotalIsExact,
      transferred: latestLoaded,
      percent: latestPercent,
      elapsed: snap.elapsed,
      speed: snap.speed,
      averageSpeed: snap.averageSpeed,
    });
  };

  controller.signal.addEventListener("abort", stopTicker, { once: true });
  if (!controller.signal.aborted) {
    ticker = setInterval(() => {
      publishLiveSnapshot(Date.now(), false);
    }, SAVE_PICKER_SPEED_TICK_MS);
  }

  try {
    const result = await streamRoutesToFileHandle({
      handle: promptRes.handle,
      routes: directRoutes,
      signal: controller.signal,
      onProgress: ({ loaded, total, totalIsExact, percent }) => {
        if (controller.signal.aborted || !ownsTask(downloadId, controller)) {
          stopTicker();
          return;
        }
        const nowMs = Date.now();
        latestLoaded = loaded;
        latestTotal = total;
        latestTotalIsExact = Boolean(totalIsExact);
        latestPercent = percent;
        speedTracker.recordLoaded(loaded, nowMs);
        publishLiveSnapshot(nowMs, true);
      },
    });
    stopTicker();
    if (!ownsTask(downloadId, controller)) return true;
    if (controller.signal.aborted) {
      throw controller.signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    const completedAt = Date.now();
    speedTracker.recordLoaded(result.loaded, completedAt);
    const finalSnap = speedTracker.snapshot(completedAt);
    const elapsed = Math.max(0.05, finalSnap.elapsed);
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
    stopTicker();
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
      speed: 0,
    });
    return false;
  } finally {
    controller.signal.removeEventListener("abort", stopTicker);
    stopTicker();
  }
}
