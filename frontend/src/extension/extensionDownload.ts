import type {
  YouTubeHelperPlayerPayload,
  YouTubeHelperPlayerResult,
  YouTubeHelperPrefetchPayload,
  YouTubeHelperPrefetchResult,
} from "../utils/youtubeHelperCore";
import { executeDashMux } from "./dashMuxDownload";
import {
  DEFAULT_DIRECT_FILE_MAX_CONCURRENCY,
  ExtensionDownloadError,
  assertWhitelistedUrl,
  buildEffectiveExtraOrigins,
  isAbortLikeError,
  streamResumableRouteToOpfs,
  throwIfAborted,
  type OpfsStorageLike,
  type WebLocksLike,
} from "./opfsStreamTransfer";
import type {
  HandOffBlobDownloadResult,
  OffscreenDownloadSpec,
  OffscreenToBackgroundMessage,
} from "./protocol";
import {
  fetchTikTokClientPayload,
  type TikTokClientFetchPayload,
  type TikTokClientFetchResult,
} from "./tiktokExtensionParser";
import { executeBatchZip } from "./transport/batchZipDownload";
import {
  cleanupStaleExtensionOpfsFiles,
  createBlobHandoffManager,
  createOpfsSinkOpener,
} from "./transport/opfsSink";
import {
  DEFAULT_PROGRESS_THROTTLE_MS,
  SPEED_COLD_START_REBASE_MS,
  SPEED_EWMA_TAU_MS,
  SPEED_STALE_ZERO_MS,
  SPEED_WINDOW_MS,
  createSmoothedSpeedEstimator,
  createTaskProgressReporter,
} from "./transport/progressReporter";
import {
  MAX_HLS_MANIFEST_BYTES,
  MAX_SEGMENTS_TOTAL_BYTES,
  MAX_SINGLE_SEGMENT_BYTES,
  executeHls,
  executeSegmentsList,
} from "./transport/segmentsDownload";
import {
  createYouTubeExtensionBridge,
  type UrlObjectApiLike,
} from "./youtubeExtensionBridge";
import {
  executeYouTubeMux as executeAdaptiveYouTubeMux,
  type YouTubeMuxExecutionMode,
} from "./youtubeMuxDownload";

export {
  extractDashMuxSpec,
  extractDashMuxSpec as extractFileMuxSpec,
} from "./dashMuxSpec";
export {
  DEFAULT_OPFS_WRITE_COALESCE_BYTES,
  DEFAULT_STREAM_STALL_TIMEOUT_MS,
  ExtensionDownloadError,
  ensureOpfsQuotaAvailable,
  hasIsoBmffBoxHeader,
  resolveBlobMimeType,
  streamResumableRouteToOpfs,
  whitelistedFetch,
  type OpfsStorageLike,
  type WebLocksLike,
} from "./opfsStreamTransfer";
export {
  selectVariantByPreference,
  videoCodecPreferenceRank,
  type LivePhotoSaveMode,
  type SelectedVariantPlan,
} from "./planning/variantSelection";
export {
  ARCHIVE_LIMIT_ERROR,
  MAX_BATCH_ZIP_BYTES,
  buildEnqueueItemsForMedia,
  type BuildEnqueueItemsOptions,
} from "./planning/enqueuePlanBuilder";
export {
  cleanupStaleExtensionOpfsFiles,
  createOpfsSinkOpener,
  wrapRawWritableForStreamTarget,
  type RawOpfsWritableHandle,
} from "./transport/opfsSink";
export {
  DEFAULT_PROGRESS_THROTTLE_MS,
  SPEED_COLD_START_REBASE_MS,
  SPEED_EWMA_TAU_MS,
  SPEED_STALE_ZERO_MS,
  SPEED_WINDOW_MS,
  createSmoothedSpeedEstimator,
} from "./transport/progressReporter";
export {
  MAX_HLS_MANIFEST_BYTES,
  MAX_SEGMENTS_TOTAL_BYTES,
  MAX_SINGLE_SEGMENT_BYTES,
} from "./transport/segmentsDownload";

export const DEFAULT_OFFSCREEN_CONCURRENCY = 3;

export interface CreateOffscreenDownloadExecutorOptions {
  handoffBlobDownload: (
    message: Extract<
      OffscreenToBackgroundMessage,
      { type: "HANDOFF_BLOB_DOWNLOAD" }
    >,
  ) => Promise<HandOffBlobDownloadResult | void>;
  onProgress?: (
    message: Extract<
      OffscreenToBackgroundMessage,
      { type: "OFFSCREEN_TASK_PROGRESS" }
    >,
  ) => void;
  onError?: (
    message: Extract<
      OffscreenToBackgroundMessage,
      { type: "OFFSCREEN_TASK_ERROR" }
    >,
  ) => void;
  fetchImpl?: typeof fetch;
  opfsStorage?: OpfsStorageLike | StorageManager | null;
  webLocks?: WebLocksLike | LockManager | null;
  urlApi?: UrlObjectApiLike;
  now?: () => number;
  maxConcurrentTasks?: number;
  progressThrottleMs?: number;
  stallTimeoutMs?: number;
  mediabunnyImpl?: Record<string, unknown> | null;
  youtubeMuxConfig?: {
    chunkSize?: number;
    audioChunkSize?: number;
    initialChunkSize?: number;
    videoCacheBytes?: number;
    audioCacheBytes?: number;
    progressThrottleMs?: number;
    videoConcurrency?: number;
    audioConcurrency?: number;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    chunkTimeoutMs?: number;
    maxBufferBytes?: number;
  };
  onYouTubeMuxModeSelected?: (
    taskId: string,
    mode: YouTubeMuxExecutionMode,
    reason?: string,
  ) => void;
}

interface QueuedTaskEntry {
  taskId: string;
  spec: OffscreenDownloadSpec;
  controller: AbortController;
  started: boolean;
}

export interface OffscreenDownloadExecutor {
  startTask(taskId: string, spec: OffscreenDownloadSpec): { accepted: boolean };
  cancelTask(taskId: string): { cancelled: boolean };
  releaseBlob(params: {
    taskId: string;
    blobUrl: string;
    opfsTempName?: string;
  }): { released: boolean };
  requestYouTubePrefetch(
    payload: YouTubeHelperPrefetchPayload,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<YouTubeHelperPrefetchResult>;
  requestYouTubePlayer(
    payload: YouTubeHelperPlayerPayload,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<YouTubeHelperPlayerResult>;
  requestTikTokFetch(
    payload: TikTokClientFetchPayload,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TikTokClientFetchResult>;
  getHelperVersion(): string;
  getActiveTaskCount(): number;
  getPendingBlobCount(): number;
  getActiveOpfsTempNames(): ReadonlySet<string>;
  getActiveDynamicAllowedOrigins(): string[] | undefined;
  waitForIdle(): Promise<void>;
  dispose(): void;
}

export function createOffscreenDownloadExecutor(
  options: CreateOffscreenDownloadExecutorOptions,
): OffscreenDownloadExecutor {
  const fetchFn: typeof fetch =
    options.fetchImpl ??
    ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const opfsStorage =
    options.opfsStorage !== undefined
      ? options.opfsStorage
      : typeof navigator !== "undefined"
        ? (navigator.storage as unknown as OpfsStorageLike)
        : null;
  const webLocks =
    options.webLocks !== undefined
      ? options.webLocks
      : typeof navigator !== "undefined"
        ? (navigator.locks as unknown as WebLocksLike)
        : null;
  const urlApi: UrlObjectApiLike = options.urlApi ?? globalThis.URL;
  const nowFn = options.now ?? (() => Date.now());
  const maxConcurrentTasks = Math.max(
    1,
    options.maxConcurrentTasks ?? DEFAULT_OFFSCREEN_CONCURRENCY,
  );
  const progressThrottleMs = Math.max(
    0,
    options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS,
  );
  const stallTimeoutMs = options.stallTimeoutMs;

  let activeRunningCount = 0;
  const activeDynamicAllowedOriginsByTask = new Map<string, string[]>();

  const getUnionDynamicAllowedOrigins = (): string[] | undefined => {
    if (activeDynamicAllowedOriginsByTask.size === 0) {
      return undefined;
    }
    const merged = new Set<string>();
    for (const origins of activeDynamicAllowedOriginsByTask.values()) {
      for (const origin of origins) {
        if (origin) merged.add(origin);
      }
    }
    return merged.size > 0 ? Array.from(merged) : undefined;
  };

  const waitQueue: QueuedTaskEntry[] = [];
  const activeTaskEntries = new Map<string, QueuedTaskEntry>();
  const idleWaiters: Array<() => void> = [];

  const { activeOpfsNames, openOpfsSink, openRawOpfsWritable } =
    createOpfsSinkOpener({
      opfsStorage,
      webLocks,
      nowFn,
    });

  const youtubeBridge = createYouTubeExtensionBridge({
    handoffBlobDownload: options.handoffBlobDownload,
    fetchImpl: fetchFn,
    opfsStorage: opfsStorage as Record<string, unknown> | null,
    webLocks: webLocks as Record<string, unknown> | null,
    urlApi,
    now: nowFn,
    mediabunnyImpl: options.mediabunnyImpl,
    muxConfig: options.youtubeMuxConfig,
    extraAllowedOrigins: getUnionDynamicAllowedOrigins,
  });

  let blobHandoff!: ReturnType<typeof createBlobHandoffManager>;
  const notifyIfIdle = () => {
    if (
      activeRunningCount === 0 &&
      waitQueue.length === 0 &&
      blobHandoff.getPendingBlobCount() === 0 &&
      youtubeBridge.getPendingBlobCount() === 0
    ) {
      for (const resolve of idleWaiters.splice(0)) {
        resolve();
      }
    }
  };

  blobHandoff = createBlobHandoffManager({
    urlApi,
    handoffBlobDownload: options.handoffBlobDownload,
    notifyIfIdle,
  });

  const getAllowedOriginsForSpec = (spec: OffscreenDownloadSpec): string[] =>
    buildEffectiveExtraOrigins(spec.apiOrigin, spec.extraAllowedOrigins);

  const createProgressReporter = (
    taskId: string,
    defaultStatus: "downloading" | "muxing" | "saving" = "downloading",
  ) =>
    createTaskProgressReporter({
      taskId,
      defaultStatus,
      nowFn,
      progressThrottleMs,
      onProgress: options.onProgress,
    });

  const executeDirectFile = async (
    taskId: string,
    spec: OffscreenDownloadSpec,
    signal: AbortSignal,
  ): Promise<void> => {
    const reportProgress = createProgressReporter(taskId, "downloading");
    let sawResumed = false;
    const result = await streamResumableRouteToOpfs({
      taskId,
      routes: spec.routes,
      spec,
      fetchFn,
      openOpfsSink,
      signal,
      estimatedSize: spec.sizeBytes,
      sinkMimeType: spec.mimeType,
      errorLabel: "媒体源",
      maxConcurrency: DEFAULT_DIRECT_FILE_MAX_CONCURRENCY,
      stallTimeoutMs,
      apiOrigin: spec.apiOrigin,
      onRouteStart({ routeIndex, routeCount, total, totalIsExact, isFreshRetry }) {
        sawResumed = false;
        reportProgress(
          {
            status: "downloading",
            statusText: isFreshRetry
              ? "正在重新流式下载..."
              : routeCount > 1 && routeIndex > 0
                ? `备用线路 ${routeIndex + 1}/${routeCount} 下载中...`
                : "正在流式下载...",
            loaded: 0,
            total,
            ...(totalIsExact !== undefined ? { totalIsExact } : {}),
            percent: 0,
            allowReset: isFreshRetry || routeIndex > 0,
            resetSpeed: true,
          },
          true,
        );
      },
      onProgress({ loaded, total, totalIsExact, resumed, routeSwitched }) {
        const enteredResume = resumed && !sawResumed;
        if (enteredResume) {
          sawResumed = true;
        }
        reportProgress({
          status: "downloading",
          statusText: resumed ? "断点续传下载中..." : "正在流式下载...",
          loaded,
          total,
          ...(totalIsExact !== undefined ? { totalIsExact } : {}),
          ...(enteredResume ? { resetSpeed: true } : {}),
          ...(routeSwitched ? { routeSwitched: true } : {}),
        });
      },
    });

    try {
      await blobHandoff.handoffSinkAndWaitRelease({
        taskId,
        spec,
        sink: result.sink,
        signal,
        reportProgress,
      });
    } catch (err) {
      await result.sink.cleanup(err);
      throw err;
    }
  };

  const executeYouTubeDirect = async (
    taskId: string,
    spec: OffscreenDownloadSpec,
    signal: AbortSignal,
  ): Promise<void> => {
    const url = spec.routes[0]?.trim() || "";
    if (!url) {
      throw new ExtensionDownloadError("缺少 YouTube 媒体流地址");
    }
    assertWhitelistedUrl(url, spec);
    activeDynamicAllowedOriginsByTask.set(
      taskId,
      getAllowedOriginsForSpec(spec),
    );
    const reportProgress = createProgressReporter(taskId, "downloading");

    try {
      await youtubeBridge.downloadDirect({
        taskId,
        url,
        filename: spec.filename,
        sizeBytes: spec.sizeBytes,
        signal,
        onProgress(detail) {
          const isSaving = detail.phase === "saving";
          reportProgress(
            {
              status: isSaving ? "saving" : "downloading",
              statusText: isSaving
                ? detail.statusText || "正在交接浏览器落盘..."
                : detail.statusText ||
                  `YouTube 分块并发下载中（${detail.percent}%）...`,
              loaded: detail.loaded,
              total: detail.total,
              ...(isSaving
                ? { totalIsExact: true }
                : detail.totalIsExact !== undefined
                  ? { totalIsExact: detail.totalIsExact }
                  : {}),
              percent: detail.percent,
              ...(isSaving ? { speed: 0 } : {}),
            },
            isSaving || Boolean(detail.statusText),
          );
        },
      });
    } finally {
      activeDynamicAllowedOriginsByTask.delete(taskId);
      notifyIfIdle();
    }
  };

  // Module boundary: each independent download `kind` lives in its own dedicated
  // transport module (`dashMuxDownload.ts`, `youtubeMuxDownload.ts`,
  // `transport/segmentsDownload.ts`, `transport/batchZipDownload.ts`).
  // Keep `runSingleTask` as a lightweight dispatcher.
  const runSingleTask = async (entry: QueuedTaskEntry): Promise<void> => {
    const { taskId, spec, controller } = entry;
    const { signal } = controller;

    try {
      throwIfAborted(signal);
      switch (spec.kind) {
        case "direct_file":
          await executeDirectFile(taskId, spec, signal);
          break;
        case "youtube_direct":
          await executeYouTubeDirect(taskId, spec, signal);
          break;
        case "youtube_mux":
          await executeAdaptiveYouTubeMux({
            taskId,
            spec,
            signal,
            fetchFn,
            opfsStorage,
            openOpfsSink,
            openRawOpfsWritable,
            reportProgress: createProgressReporter(taskId, "downloading"),
            handoffSinkAndWaitRelease: blobHandoff.handoffSinkAndWaitRelease,
            youtubeBridge,
            mediabunnyMod: options.mediabunnyImpl,
            youtubeMuxConfig: options.youtubeMuxConfig,
            stallTimeoutMs,
            nowFn,
            onEnterTask: () => {
              activeDynamicAllowedOriginsByTask.set(
                taskId,
                getAllowedOriginsForSpec(spec),
              );
            },
            onExitTask: () => {
              activeDynamicAllowedOriginsByTask.delete(taskId);
              notifyIfIdle();
            },
            onExecutionModeSelected: (mode, reason) => {
              options.onYouTubeMuxModeSelected?.(taskId, mode, reason);
            },
          });
          break;
        case "dash_mux":
          await executeDashMux({
            taskId,
            spec,
            signal,
            fetchFn,
            opfsStorage,
            openOpfsSink,
            openRawOpfsWritable,
            reportProgress: createProgressReporter(taskId, "downloading"),
            handoffSinkAndWaitRelease: blobHandoff.handoffSinkAndWaitRelease,
            mediabunnyMod: options.mediabunnyImpl,
            stallTimeoutMs,
            onEnterTask: () => {
              activeDynamicAllowedOriginsByTask.set(
                taskId,
                getAllowedOriginsForSpec(spec),
              );
            },
            onExitTask: () => {
              activeDynamicAllowedOriginsByTask.delete(taskId);
              notifyIfIdle();
            },
          });
          break;
        case "hls":
          await executeHls({
            taskId,
            spec,
            signal,
            fetchFn,
            opfsStorage,
            openOpfsSink,
            createProgressReporter,
            handoffSinkAndWaitRelease: blobHandoff.handoffSinkAndWaitRelease,
            mediabunnyMod: options.mediabunnyImpl,
            stallTimeoutMs,
            onEnterAdaptiveTask: (allowedOrigins) => {
              activeDynamicAllowedOriginsByTask.set(taskId, allowedOrigins);
            },
            onExitAdaptiveTask: () => {
              activeDynamicAllowedOriginsByTask.delete(taskId);
              notifyIfIdle();
            },
          });
          break;
        case "segments":
          await executeSegmentsList({
            taskId,
            spec,
            segments: spec.segments ?? [],
            signal,
            fetchFn,
            openOpfsSink,
            reportProgress: createProgressReporter(taskId, "downloading"),
            handoffSinkAndWaitRelease: blobHandoff.handoffSinkAndWaitRelease,
            stallTimeoutMs,
          });
          break;
        case "batch_zip":
          await executeBatchZip({
            taskId,
            spec,
            signal,
            fetchFn,
            openOpfsSink,
            reportProgress: createProgressReporter(taskId, "downloading"),
            handoffSinkAndWaitRelease: blobHandoff.handoffSinkAndWaitRelease,
            nowFn,
            stallTimeoutMs,
          });
          break;
        default: {
          const _exhaustive: never = spec.kind;
          void _exhaustive;
          throw new ExtensionDownloadError("未知的下载任务类型");
        }
      }
    } catch (err) {
      const cancelled = isAbortLikeError(err, signal);
      const extErr = err instanceof ExtensionDownloadError ? err : null;
      const errCode =
        extErr?.code ||
        (typeof (err as { code?: unknown })?.code === "string"
          ? ((err as { code: string }).code as string)
          : undefined);
      const httpStatus =
        extErr?.httpStatus ??
        (typeof (err as { httpStatus?: unknown })?.httpStatus === "number"
          ? (err as { httpStatus: number }).httpStatus
          : undefined);
      options.onError?.({
        type: "OFFSCREEN_TASK_ERROR",
        taskId,
        error: cancelled
          ? "已取消"
          : err instanceof Error && err.message
            ? err.message
            : "下载执行失败",
        ...(errCode ? { code: errCode } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        ...(extErr?.unwhitelistedHost
          ? { unwhitelistedHost: extErr.unwhitelistedHost }
          : {}),
        ...(extErr?.fallbackUrl
          ? { fallbackUrl: extErr.fallbackUrl }
          : spec.routes[0]
            ? { fallbackUrl: spec.routes[0] }
            : {}),
      });
    }
  };

  const pumpQueue = () => {
    while (activeRunningCount < maxConcurrentTasks && waitQueue.length > 0) {
      const next = waitQueue.shift()!;
      if (next.controller.signal.aborted) {
        activeTaskEntries.delete(next.taskId);
        continue;
      }
      next.started = true;
      activeRunningCount += 1;
      void runSingleTask(next).finally(() => {
        activeRunningCount = Math.max(0, activeRunningCount - 1);
        activeTaskEntries.delete(next.taskId);
        pumpQueue();
        notifyIfIdle();
      });
    }
    notifyIfIdle();
  };

  return {
    startTask(taskId: string, spec: OffscreenDownloadSpec): { accepted: boolean } {
      const existing = activeTaskEntries.get(taskId);
      if (existing) {
        existing.controller.abort();
        activeTaskEntries.delete(taskId);
      }
      const entry: QueuedTaskEntry = {
        taskId,
        spec,
        controller: new AbortController(),
        started: false,
      };
      activeTaskEntries.set(taskId, entry);
      waitQueue.push(entry);
      pumpQueue();
      return { accepted: true };
    },

    cancelTask(taskId: string): { cancelled: boolean } {
      let found = false;
      const entry = activeTaskEntries.get(taskId);
      if (entry) {
        found = true;
        entry.controller.abort();
        if (!entry.started) {
          const idx = waitQueue.indexOf(entry);
          if (idx >= 0) {
            waitQueue.splice(idx, 1);
          }
          activeTaskEntries.delete(taskId);
          options.onError?.({
            type: "OFFSCREEN_TASK_ERROR",
            taskId,
            error: "已取消",
            code: "USER_CANCELLED",
            cancelled: true,
          });
        }
      }
      if (blobHandoff.cancelTaskBlobs(taskId)) {
        found = true;
      }
      if (youtubeBridge.releaseBlobsForTask(taskId) > 0) {
        found = true;
      }
      notifyIfIdle();
      return { cancelled: found };
    },

    releaseBlob(params: {
      taskId: string;
      blobUrl: string;
      opfsTempName?: string;
    }): { released: boolean } {
      let released = false;
      if (blobHandoff.releaseBlob(params.blobUrl)) {
        released = true;
      }
      if (
        youtubeBridge.releaseBlob({
          taskId: params.taskId,
          blobUrl: params.blobUrl,
        })
      ) {
        released = true;
      }
      notifyIfIdle();
      return { released };
    },

    requestYouTubePrefetch(
      payload: YouTubeHelperPrefetchPayload,
      reqOpts?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<YouTubeHelperPrefetchResult> {
      return youtubeBridge.requestPrefetch(payload, reqOpts);
    },

    requestYouTubePlayer(
      payload: YouTubeHelperPlayerPayload,
      reqOpts?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<YouTubeHelperPlayerResult> {
      return youtubeBridge.requestPlayer(payload, reqOpts);
    },

    requestTikTokFetch(
      payload: TikTokClientFetchPayload,
      reqOpts?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<TikTokClientFetchResult> {
      return fetchTikTokClientPayload(payload, {
        fetchImpl: fetchFn,
        timeoutMs: reqOpts?.timeoutMs,
        signal: reqOpts?.signal,
      });
    },

    getHelperVersion(): string {
      return youtubeBridge.getHelperVersion();
    },

    getActiveTaskCount(): number {
      return activeRunningCount + waitQueue.length;
    },

    getPendingBlobCount(): number {
      return blobHandoff.getPendingBlobCount() + youtubeBridge.getPendingBlobCount();
    },

    getActiveOpfsTempNames(): ReadonlySet<string> {
      return activeOpfsNames;
    },

    getActiveDynamicAllowedOrigins(): string[] | undefined {
      return getUnionDynamicAllowedOrigins();
    },

    waitForIdle(): Promise<void> {
      if (
        activeRunningCount === 0 &&
        waitQueue.length === 0 &&
        blobHandoff.getPendingBlobCount() === 0 &&
        youtubeBridge.getPendingBlobCount() === 0
      ) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    },

    dispose(): void {
      for (const entry of waitQueue.splice(0)) {
        entry.controller.abort();
      }
      for (const [, entry] of Array.from(activeTaskEntries.entries())) {
        entry.controller.abort();
      }
      activeTaskEntries.clear();
      blobHandoff.disposeAll();
      activeDynamicAllowedOriginsByTask.clear();
      youtubeBridge.dispose();
      notifyIfIdle();
    },
  };
}
