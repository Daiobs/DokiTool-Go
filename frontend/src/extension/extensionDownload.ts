import { sourceUrl } from "../utils/mediaContract";
import {
  YOUTUBE_OPFS_TEMP_PREFIX,
  cleanupLeftoverYouTubeOpfsTempFiles,
  type YouTubeHelperPlayerPayload,
  type YouTubeHelperPlayerResult,
  type YouTubeHelperPrefetchPayload,
  type YouTubeHelperPrefetchResult,
} from "../utils/youtubeHelperCore";
import { executeDashMux } from "./dashMuxDownload";
import {
  executeAdaptiveHlsMux,
  inspectHlsPlaylistText,
} from "./hlsMuxDownload";
import {
  executeYouTubeMux as executeAdaptiveYouTubeMux,
  type YouTubeMuxExecutionMode,
} from "./youtubeMuxDownload";
import { buildSafeDownloadPath, formatBatchItemIndex } from "./filenameSanitizer";
import { createStreamingStoreZipWriter } from "./streamingStoreZip";
import {
  DEFAULT_DIRECT_FILE_MAX_CONCURRENCY,
  ExtensionDownloadError,
  assertWhitelistedUrl,
  buildEffectiveExtraOrigins,
  ensureOpfsQuotaAvailable,
  hasIsoBmffBoxHeader,
  isAbortLikeError,
  resolveBlobMimeType,
  streamResponseBodyToWriter,
  streamResumableRouteToOpfs,
  throwIfAborted,
  whitelistedFetch,
  type OpfsDirectoryLike,
  type OpfsSinkLike,
  type OpfsStorageLike,
  type OpfsWritableLike,
  type WebLocksLike,
} from "./opfsStreamTransfer";
import {
  ARCHIVE_LIMIT_ERROR,
  MAX_BATCH_ZIP_BYTES,
} from "./planning/enqueuePlanBuilder";
import {
  EXTENSION_OPFS_TEMP_PREFIX,
  type HandOffBlobDownloadResult,
  type OffscreenDownloadSpec,
  type OffscreenSegmentSpec,
  type OffscreenToBackgroundMessage,
  type OffscreenZipEntrySpec,
} from "./protocol";
import {
  createYouTubeExtensionBridge,
  type UrlObjectApiLike,
} from "./youtubeExtensionBridge";
import {
  fetchTikTokClientPayload,
  type TikTokClientFetchPayload,
  type TikTokClientFetchResult,
} from "./tiktokExtensionParser";

export {
  extractDashMuxSpec,
  extractDashMuxSpec as extractFileMuxSpec,
} from "./dashMuxSpec";
export {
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

export const DEFAULT_OFFSCREEN_CONCURRENCY = 3;
export const DEFAULT_PROGRESS_THROTTLE_MS = 150;
export const MAX_HLS_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_SINGLE_SEGMENT_BYTES = 512 * 1024 * 1024;
export const MAX_SEGMENTS_TOTAL_BYTES = 8 * 1024 * 1024 * 1024;

// ============================================================================
// OPFS Cleanup & Streaming Download/Mux Executor
// ============================================================================

async function acquireExclusiveWebLock(
  locks: WebLocksLike | LockManager | null | undefined,
  lockName: string,
): Promise<() => void> {
  if (!locks || typeof locks.request !== "function") {
    return () => {};
  }
  let releaseHold!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseHold();
  };

  let onGranted!: () => void;
  let onFailed!: (err: unknown) => void;
  const granted = new Promise<void>((resolve, reject) => {
    onGranted = resolve;
    onFailed = reject;
  });

  try {
    const req = (locks as WebLocksLike).request(
      lockName,
      { mode: "exclusive" },
      () => {
        onGranted();
        return holdPromise;
      },
    );
    req.catch(onFailed);
    await granted;
    if (released) {
      releaseHold();
    }
    return release;
  } catch {
    release();
    return () => {};
  }
}

export async function cleanupStaleExtensionOpfsFiles(options?: {
  storage?: OpfsStorageLike | StorageManager | null;
  locks?: WebLocksLike | LockManager | null;
  activeNames?: ReadonlySet<string>;
  now?: () => number;
}): Promise<number> {
  const storage =
    options?.storage !== undefined
      ? options.storage
      : typeof navigator !== "undefined"
        ? navigator.storage
        : null;
  const locks =
    options?.locks !== undefined
      ? options.locks
      : typeof navigator !== "undefined"
        ? navigator.locks
        : null;
  const activeNames = options?.activeNames;

  let removed = 0;

  if (storage && typeof storage.getDirectory === "function") {
    try {
      const root = (await storage.getDirectory()) as OpfsDirectoryLike;
      if (root && typeof root.removeEntry === "function") {
        const candidates: string[] = [];
        const iter =
          (typeof root.keys === "function" && root.keys()) ||
          (typeof root.entries === "function" && root.entries()) ||
          (typeof root.values === "function" && root.values());
        if (iter) {
          for await (const entry of iter as AsyncIterable<unknown>) {
            const name =
              typeof entry === "string"
                ? entry
                : Array.isArray(entry)
                  ? String(entry[0] ?? "")
                  : typeof entry === "object" && entry !== null
                    ? String((entry as { name?: unknown }).name ?? "")
                    : "";
            if (
              name.startsWith(EXTENSION_OPFS_TEMP_PREFIX) &&
              !(activeNames && activeNames.has(name))
            ) {
              candidates.push(name);
            }
          }
        }

        for (const name of candidates) {
          const baseLockName = name.endsWith(".crswap")
            ? name.slice(0, -7)
            : name;
          if (
            activeNames &&
            (activeNames.has(name) || activeNames.has(baseLockName))
          ) {
            continue;
          }
          if (locks && typeof locks.request === "function") {
            await (locks as WebLocksLike).request(
              baseLockName,
              { mode: "exclusive", ifAvailable: true },
              async (lock) => {
                if (!lock) return;
                try {
                  await root.removeEntry(name);
                  removed += 1;
                } catch {
                  // Ignore already removed
                }
              },
            );
          } else {
            try {
              await root.removeEntry(name);
              removed += 1;
            } catch {
              // Ignore
            }
          }
        }
      }
    } catch {
      // Ignore OPFS access errors in restricted environments
    }
  }

  try {
    removed += await cleanupLeftoverYouTubeOpfsTempFiles({
      storage: storage as StorageManager | null,
      locks: locks as LockManager | null,
      now: options?.now,
      maxAgeMs: 0,
      activeNames: activeNames
        ? new Set(
            Array.from(activeNames).filter((n) =>
              n.startsWith(YOUTUBE_OPFS_TEMP_PREFIX),
            ),
          )
        : null,
    });
  } catch {
    // Ignore
  }

  return removed;
}

function parseByteRangeDirective(
  value: string,
  previousEndExclusive: number | null,
): { start: number; length: number } | null {
  const match = /^(\d+)(?:@(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const length = Number(match[1]);
  const start =
    match[2] !== undefined ? Number(match[2]) : (previousEndExclusive ?? 0);
  return Number.isSafeInteger(start) &&
    start >= 0 &&
    Number.isSafeInteger(length) &&
    length > 0
    ? { start, length }
    : null;
}

function sanitizeOpfsTaskSlug(taskId: string): string {
  const cleaned = taskId
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || "task";
}

function sanitizeZipEntryPath(rawEntryName: string, fallbackIdx: number): string {
  const parts = rawEntryName
    .split(/[/\\]+/)
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..");
  if (parts.length === 0) {
    return `${formatBatchItemIndex(fallbackIdx + 1)}.bin`;
  }
  const last = parts[parts.length - 1];
  const dot = last.lastIndexOf(".");
  const ext = dot > 0 ? last.slice(dot + 1) : "";
  const stem = dot > 0 ? last.slice(0, dot) : last;
  const folderPrefix = parts.slice(0, -1).join("/");
  return buildSafeDownloadPath({
    prefix: folderPrefix,
    stem,
    ext,
  });
}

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

interface PendingBlobRelease {
  taskId: string;
  blobUrl: string;
  opfsTempName?: string;
  resolve: () => void;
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

export const SPEED_WINDOW_MS = 2500;
export const SPEED_EWMA_TAU_MS = 1200;
export const SPEED_STALE_ZERO_MS = 2500;
export const SPEED_COLD_START_REBASE_MS = 1000;

/**
 * Pure mathematical sliding 2.5s time-window + continuous-time EWMA (tau ≈ 1.2s)
 * speed estimator shared across all download channels:
 * - Holds smoothed speed across brief chunk transitions and only decays to 0
 *   when no new bytes arrive for >= 2500ms, eliminating sawtooth zero flicker.
 * - Rebases on first-byte arrival after a >1s connection/hedge/met-gate idle wait
 *   so pre-transfer TTFB latency never drags down reported throughput or ETA.
 * - Never triggers heuristic rate-ratio jumps on single-source concurrent chunk
 *   bursts; only rebases the measurement anchor when the transport layer
 *   explicitly signals a route switch (`markRouteSwitch`) or reset (`reset`).
 */
export function createSmoothedSpeedEstimator(options?: {
  startedAt?: number;
  windowMs?: number;
  tauMs?: number;
  staleZeroMs?: number;
  coldStartRebaseMs?: number;
}) {
  const windowMs = options?.windowMs ?? SPEED_WINDOW_MS;
  const tauMs = options?.tauMs ?? SPEED_EWMA_TAU_MS;
  const staleZeroMs = options?.staleZeroMs ?? SPEED_STALE_ZERO_MS;
  const coldStartRebaseMs =
    options?.coldStartRebaseMs ?? SPEED_COLD_START_REBASE_MS;
  let startAt = options?.startedAt ?? Date.now();
  const samples: Array<{ t: number; bytes: number }> = [{ t: startAt, bytes: 0 }];
  let lastProgressAt = startAt;
  let lastBytes = 0;
  let lastUpdateAt = startAt;
  let ewmaSpeed = 0;
  let hasSpeed = false;

  const rebaseWindow = (
    now: number,
    currentBytes: number,
    clearCurrentSpeed: boolean,
  ): void => {
    const cleanBytes =
      Number.isFinite(currentBytes) && currentBytes > 0 ? currentBytes : 0;
    startAt = now;
    samples.length = 0;
    samples.push({ t: now, bytes: cleanBytes });
    lastProgressAt = now;
    lastBytes = cleanBytes;
    lastUpdateAt = now;
    hasSpeed = false;
    if (clearCurrentSpeed) {
      ewmaSpeed = 0;
    }
  };

  return {
    reset(now = Date.now(), currentBytes = 0): void {
      rebaseWindow(now, currentBytes, true);
    },
    markRouteSwitch(now = Date.now(), currentBytes = lastBytes): void {
      rebaseWindow(now, Math.max(lastBytes, currentBytes), false);
    },
    update(loadedBytes: number, now: number): number {
      const bytes = Math.max(
        lastBytes,
        Number.isFinite(loadedBytes) && loadedBytes > 0 ? loadedBytes : 0,
      );
      if (bytes > lastBytes) {
        // Rebase anchor when first bytes arrive after a long connection/hedge wait
        // so idle pre-transfer latency is never averaged into download throughput.
        if (lastBytes === 0 && !hasSpeed && now - startAt > coldStartRebaseMs) {
          rebaseWindow(now, bytes, true);
          return 0;
        }

        const dtMs = Math.max(1, now - lastUpdateAt);
        const tail = samples[samples.length - 1];
        if (tail && tail.t === now) {
          tail.bytes = bytes;
        } else {
          samples.push({ t: now, bytes });
        }
        const cutoff = now - windowMs;
        while (samples.length > 2 && samples[1].t <= cutoff) {
          samples.shift();
        }
        const anchor = samples[0];
        const spanSec = (now - anchor.t) / 1000;
        if (spanSec >= 0.05) {
          const windowRate = (bytes - anchor.bytes) / spanSec;
          if (!hasSpeed) {
            ewmaSpeed = windowRate;
            hasSpeed = true;
          } else {
            const alpha = 1 - Math.exp(-dtMs / tauMs);
            ewmaSpeed += alpha * (windowRate - ewmaSpeed);
          }
        }
        lastProgressAt = now;
        lastBytes = bytes;
        lastUpdateAt = now;
      } else if (now - lastProgressAt >= staleZeroMs) {
        ewmaSpeed = 0;
        hasSpeed = false;
        samples.length = 0;
        samples.push({ t: now, bytes });
        lastUpdateAt = now;
      }
      return Math.max(0, Math.round(ewmaSpeed));
    },
    current(): number {
      return Math.max(0, Math.round(ewmaSpeed));
    },
  };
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

  let tempSeq = 0;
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
  const pendingBlobs = new Map<string, PendingBlobRelease>();
  const activeOpfsNames = new Set<string>();
  const idleWaiters: Array<() => void> = [];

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

  const notifyIfIdle = () => {
    if (
      activeRunningCount === 0 &&
      waitQueue.length === 0 &&
      pendingBlobs.size === 0 &&
      youtubeBridge.getPendingBlobCount() === 0
    ) {
      for (const resolve of idleWaiters.splice(0)) {
        resolve();
      }
    }
  };

  const getAllowedOriginsForSpec = (spec: OffscreenDownloadSpec): string[] =>
    buildEffectiveExtraOrigins(spec.apiOrigin, spec.extraAllowedOrigins);

  const assertWhitelisted = (
    rawUrl: string,
    spec: OffscreenDownloadSpec,
  ): void => {
    assertWhitelistedUrl(rawUrl, spec);
  };

  const fetchWhitelisted = (
    rawUrl: string,
    spec: OffscreenDownloadSpec,
    init: RequestInit | undefined,
    signal: AbortSignal,
  ): Promise<Response> =>
    whitelistedFetch(
      fetchFn,
      rawUrl,
      spec,
      init,
      signal,
      stallTimeoutMs !== undefined ? { stallTimeoutMs } : undefined,
    );

  const createProgressReporter = (
    taskId: string,
    defaultStatus: "downloading" | "muxing" | "saving" = "downloading",
  ) => {
    const startedAt = nowFn();
    const speedEstimator = createSmoothedSpeedEstimator({ startedAt });
    let lastEmitAt = 0;
    let highWaterPercent = 0;
    let hasObservedBytes = false;

    return (
      update: {
        status?: "downloading" | "muxing" | "saving";
        statusText: string;
        loaded: number;
        total: number;
        totalIsExact?: boolean;
        percent?: number;
        speed?: number;
        allowReset?: boolean;
        resetSpeed?: boolean;
        routeSwitched?: boolean;
      },
      force = false,
    ) => {
      const now = nowFn();
      if (update.routeSwitched && !update.allowReset && !update.resetSpeed) {
        speedEstimator.markRouteSwitch(now, update.loaded);
      }
      if (!force && progressThrottleMs > 0 && now - lastEmitAt < progressThrottleMs) {
        return;
      }
      if (
        update.allowReset ||
        update.resetSpeed ||
        (update.loaded === 0 && !hasObservedBytes)
      ) {
        speedEstimator.reset(now, update.loaded);
        if (update.allowReset) {
          hasObservedBytes = update.loaded > 0;
        }
      }
      if (update.loaded > 0) {
        hasObservedBytes = true;
      }
      const smoothedSpeed = speedEstimator.update(update.loaded, now);
      lastEmitAt = now;
      const computedPercent =
        update.percent !== undefined
          ? update.percent
          : update.total > 0
            ? Math.min(99, Math.floor((update.loaded / update.total) * 100))
            : 0;
      const clampedPercent = Math.max(0, Math.min(99, computedPercent));
      const monotonicPercent = update.allowReset
        ? clampedPercent
        : Math.max(highWaterPercent, clampedPercent);
      highWaterPercent = monotonicPercent;

      const resolvedStatus = update.status ?? defaultStatus;
      options.onProgress?.({
        type: "OFFSCREEN_TASK_PROGRESS",
        taskId,
        status: resolvedStatus,
        statusText: update.statusText,
        percent: monotonicPercent,
        loaded: update.loaded,
        total: update.total,
        ...(update.totalIsExact !== undefined
          ? { totalIsExact: update.totalIsExact }
          : {}),
        speed:
          update.speed !== undefined
            ? Math.max(0, update.speed)
            : resolvedStatus === "saving" || resolvedStatus === "muxing"
              ? 0
              : smoothedSpeed,
      });
    };
  };

  const openOpfsSink = async (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ): Promise<OpfsSinkLike> => {
    if (opfsStorage && typeof opfsStorage.getDirectory === "function") {
      const cleanTag =
        typeof tag === "string" && tag.trim()
          ? `${sanitizeOpfsTaskSlug(tag)}-`
          : "";
      const tempName = `${EXTENSION_OPFS_TEMP_PREFIX}${cleanTag}${sanitizeOpfsTaskSlug(taskId)}-${nowFn()}-${++tempSeq}.tmp`;
      activeOpfsNames.add(tempName);
      const releaseLock = await acquireExclusiveWebLock(webLocks, tempName);
      let root: OpfsDirectoryLike | null = null;
      let writable: OpfsWritableLike | null = null;
      let closed = false;
      let cleaned = false;
      let writeQueue: Promise<void> = Promise.resolve();
      let writeQueueError: unknown = null;
      let cleanupPromise: Promise<void> | null = null;

      try {
        const dir = (await opfsStorage.getDirectory()) as unknown as OpfsDirectoryLike;
        root = dir;
        const handle = await dir.getFileHandle(tempName, { create: true });
        writable = await handle.createWritable();

        const enqueueWrite = (op: () => Promise<void>): Promise<void> => {
          const task = writeQueue.then(async () => {
            if (closed || cleaned) {
              throw new ExtensionDownloadError("临时文件写入流已关闭");
            }
            await op();
          });
          // Keep writeQueue chain settled so close/cleanup can safely drain it
          // without causing unhandled rejections.
          writeQueue = task.catch((err) => {
            if (writeQueueError === null) {
              writeQueueError = err;
            }
          });
          return task;
        };

        const cleanup = (reason?: unknown): Promise<void> => {
          if (cleanupPromise) return cleanupPromise;
          cleaned = true;
          cleanupPromise = (async () => {
            try {
              await writeQueue;
            } catch {
              // Ignore write queue errors during teardown
            }
            if (!closed && writable) {
              closed = true;
              try {
                await writable.abort?.(reason);
              } catch {
                // Ignore
              }
            }
            try {
              await root?.removeEntry(tempName);
            } catch {
              // Ignore NotFound
            }
            activeOpfsNames.delete(tempName);
            releaseLock();
          })();
          return cleanupPromise;
        };

        return {
          tempName,
          rawWritable: writable,
          write(chunk: Uint8Array) {
            return enqueueWrite(() => writable!.write(chunk));
          },
          writeAt(position: number, chunk: Uint8Array) {
            if (!Number.isSafeInteger(position) || position < 0) {
              return Promise.reject(
                new ExtensionDownloadError(`无效的 OPFS 写入偏移：${position}`),
              );
            }
            return enqueueWrite(() =>
              writable!.write({ type: "write", position, data: chunk }),
            );
          },
          truncate(size: number) {
            if (!Number.isSafeInteger(size) || size < 0) {
              return Promise.reject(
                new ExtensionDownloadError(`无效的 OPFS 截断长度：${size}`),
              );
            }
            return enqueueWrite(async () => {
              if (typeof writable!.truncate === "function") {
                await writable!.truncate(size);
              } else {
                await writable!.write({ type: "truncate", size });
              }
            });
          },
          markWritableClosed() {
            closed = true;
          },
          async closeAndGetBlob(): Promise<Blob | File> {
            await writeQueue;
            if (cleaned) {
              throw new ExtensionDownloadError("临时文件已被清理");
            }
            if (writeQueueError !== null) {
              throw writeQueueError;
            }
            if (!closed) {
              closed = true;
              await writable!.close();
            }
            const rawFile = await handle.getFile();
            if (!rawFile || rawFile.size === 0) {
              await cleanup();
              throw new ExtensionDownloadError("下载产物为空");
            }
            return rawFile;
          },
          cleanup,
        };
      } catch (err) {
        try {
          await root?.removeEntry(tempName);
        } catch {
          // Ignore
        }
        activeOpfsNames.delete(tempName);
        releaseLock();
        throw err;
      }
    }

    // Fallback when OPFS is absent in a stripped test environment
    const segments: Array<{ position: number; data: Uint8Array }> = [];
    let seqCursor = 0;
    let maxEnd = 0;
    let memWriteQueue: Promise<void> = Promise.resolve();
    let memWriteError: unknown = null;
    let memClosed = false;
    let memCleaned = false;

    const enqueueMemWrite = (op: () => void): Promise<void> => {
      const task = memWriteQueue.then(() => {
        if (memClosed || memCleaned) {
          throw new ExtensionDownloadError("临时文件写入流已关闭");
        }
        op();
      });
      memWriteQueue = task.catch((err) => {
        if (memWriteError === null) {
          memWriteError = err;
        }
      });
      return task;
    };

    return {
      tempName: undefined as string | undefined,
      write(chunk: Uint8Array) {
        const copy = chunk.slice();
        return enqueueMemWrite(() => {
          segments.push({ position: seqCursor, data: copy });
          seqCursor += copy.byteLength;
          if (seqCursor > maxEnd) maxEnd = seqCursor;
        });
      },
      writeAt(position: number, chunk: Uint8Array) {
        if (!Number.isSafeInteger(position) || position < 0) {
          return Promise.reject(
            new ExtensionDownloadError(`无效的写入偏移：${position}`),
          );
        }
        const copy = chunk.slice();
        return enqueueMemWrite(() => {
          segments.push({ position, data: copy });
          const end = position + copy.byteLength;
          if (end > maxEnd) maxEnd = end;
        });
      },
      truncate(size: number) {
        if (!Number.isSafeInteger(size) || size < 0) {
          return Promise.reject(
            new ExtensionDownloadError(`无效的截断长度：${size}`),
          );
        }
        return enqueueMemWrite(() => {
          for (let i = segments.length - 1; i >= 0; i--) {
            const seg = segments[i];
            if (seg.position >= size) {
              segments.splice(i, 1);
            } else if (seg.position + seg.data.byteLength > size) {
              segments[i] = {
                position: seg.position,
                data: seg.data.subarray(0, size - seg.position),
              };
            }
          }
          maxEnd = size;
          if (seqCursor > size) seqCursor = size;
        });
      },
      async closeAndGetBlob(): Promise<Blob> {
        await memWriteQueue;
        if (memCleaned) {
          throw new ExtensionDownloadError("临时文件已被清理");
        }
        if (memWriteError !== null) {
          throw memWriteError;
        }
        memClosed = true;
        if (maxEnd === 0) {
          segments.length = 0;
          throw new ExtensionDownloadError("下载产物为空");
        }
        let strictlySequential = true;
        let expectedPos = 0;
        for (const seg of segments) {
          if (seg.position !== expectedPos) {
            strictlySequential = false;
            break;
          }
          expectedPos += seg.data.byteLength;
        }
        let blob: Blob;
        if (strictlySequential && expectedPos === maxEnd) {
          blob = new Blob(
            segments.map((s) => s.data) as BlobPart[],
            { type: mimeType || "application/octet-stream" },
          );
        } else {
          const assembled = new Uint8Array(maxEnd);
          for (const seg of segments) {
            assembled.set(seg.data, seg.position);
          }
          blob = new Blob([assembled], {
            type: mimeType || "application/octet-stream",
          });
        }
        segments.length = 0;
        if (blob.size === 0) {
          throw new ExtensionDownloadError("下载产物为空");
        }
        return blob;
      },
      async cleanup() {
        memCleaned = true;
        try {
          await memWriteQueue;
        } catch {
          // Ignore
        }
        segments.length = 0;
        seqCursor = 0;
        maxEnd = 0;
      },
    };
  };

  const handoffSinkAndWaitRelease = async (params: {
    taskId: string;
    spec: OffscreenDownloadSpec;
    sink: OpfsSinkLike;
    signal: AbortSignal;
    reportProgress: ReturnType<typeof createProgressReporter>;
  }): Promise<void> => {
    const { taskId, spec, sink, signal, reportProgress } = params;
    throwIfAborted(signal);
    const fileBlob = await sink.closeAndGetBlob();
    throwIfAborted(signal);

    // OPFS temporary files (`*.tmp`) report `fileBlob.type === ""` and temp names,
    // which Chromium's DownloadTargetDeterminer can turn into `.txt` or UUID filenames.
    // Wrapping `[fileBlob]` in a `File` with the leaf filename & authoritative MIME preserves
    // zero-copy OPFS disk backing in Blink while giving `chrome.downloads` both name and type.
    const effectiveMime = resolveBlobMimeType(spec.filename, spec.mimeType);
    const leafFilename =
      (spec.filename || "")
        .split(/[/\\]+/)
        .map((segment) => segment.trim())
        .filter(Boolean)
        .pop() || "download.bin";
    const isMatchingFile =
      typeof File === "function" &&
      fileBlob instanceof File &&
      fileBlob.name === leafFilename &&
      fileBlob.type === effectiveMime;
    const typedBlob: Blob = isMatchingFile
      ? fileBlob
      : typeof File === "function"
        ? new File([fileBlob], leafFilename, { type: effectiveMime })
        : fileBlob.type === effectiveMime
          ? fileBlob
          : new Blob([fileBlob], { type: effectiveMime });
    const blobUrl = urlApi.createObjectURL(typedBlob);
    let resolveRelease!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });

    pendingBlobs.set(blobUrl, {
      taskId,
      blobUrl,
      opfsTempName: sink.tempName,
      resolve: resolveRelease,
    });

    reportProgress(
      {
        status: "saving",
        statusText: "正在交接浏览器落盘...",
        loaded: fileBlob.size,
        total: fileBlob.size,
        totalIsExact: true,
        percent: 99,
      },
      true,
    );

    try {
      await options.handoffBlobDownload({
        type: "HANDOFF_BLOB_DOWNLOAD",
        taskId,
        blobUrl,
        filename: spec.filename,
        mimeType: spec.mimeType,
        sizeBytes: fileBlob.size,
        ...(sink.tempName ? { opfsTempName: sink.tempName } : {}),
      });
      await releasePromise;
    } finally {
      pendingBlobs.delete(blobUrl);
      try {
        urlApi.revokeObjectURL(blobUrl);
      } catch {
        // Ignore
      }
      await sink.cleanup();
      notifyIfIdle();
    }
  };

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
      await handoffSinkAndWaitRelease({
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

  const makeHttpStatusDownloadError = (
    status: number,
    fallbackMessage: string,
  ): ExtensionDownloadError => {
    if (status === 403 || status === 410) {
      return new ExtensionDownloadError(
        `媒体源签名链接已过期（HTTP ${status}）`,
        { code: "MEDIA_URL_EXPIRED", httpStatus: status },
      );
    }
    return new ExtensionDownloadError(fallbackMessage, { httpStatus: status });
  };

  const resolveHlsVodSegments = async (
    manifestUrl: string,
    spec: OffscreenDownloadSpec,
    signal: AbortSignal,
  ): Promise<OffscreenSegmentSpec[]> => {
    const resp = await fetchWhitelisted(
      manifestUrl,
      spec,
      { method: "GET" },
      signal,
    );
    if (resp.status !== 200) {
      void resp.body?.cancel?.().catch(() => {});
      throw makeHttpStatusDownloadError(
        resp.status,
        `HLS 清单返回 HTTP ${resp.status}`,
      );
    }
    const baseManifestUrl =
      typeof resp.url === "string" && resp.url.trim()
        ? resp.url.trim()
        : manifestUrl;

    const manifestParts: Uint8Array[] = [];
    let manifestBytes = 0;
    await streamResponseBodyToWriter({
      response: resp,
      write: async (chunk) => {
        manifestParts.push(chunk.slice());
        manifestBytes += chunk.byteLength;
      },
      signal,
      stallTimeoutMs,
      maxBytes: MAX_HLS_MANIFEST_BYTES,
      maxBytesError: "HLS 清单体积超过安全上限",
    });
    const manifestBuf = new Uint8Array(manifestBytes);
    let manifestOffset = 0;
    for (const part of manifestParts) {
      manifestBuf.set(part, manifestOffset);
      manifestOffset += part.byteLength;
    }
    const text = new TextDecoder("utf-8").decode(manifestBuf);
    const inspection = inspectHlsPlaylistText(text, baseManifestUrl, {
      allowedOrigins: getAllowedOriginsForSpec(spec),
    });
    if (inspection.requiresMediabunny) {
      throw new ExtensionDownloadError("ESCALATE_ADAPTIVE_HLS", {
        code: "ESCALATE_ADAPTIVE_HLS",
      });
    }

    const segments: OffscreenSegmentSpec[] = [];
    let previousEnd: number | null = null;
    let previousUrl = "";
    let pendingRange: string | null = null;

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("#EXT-X-MAP:")) {
        const uri = /URI="([^"]+)"/.exec(line)?.[1];
        if (!uri || segments.length > 0) {
          throw new ExtensionDownloadError("HLS 初始化段格式无效");
        }
        const resolvedUrl = sourceUrl({ url: new URL(uri, baseManifestUrl).href });
        assertWhitelisted(resolvedUrl, spec);
        const rawRange = /BYTERANGE="([^"]+)"/.exec(line)?.[1];
        const range = rawRange ? parseByteRangeDirective(rawRange, null) : null;
        if (rawRange && !range) {
          throw new ExtensionDownloadError("HLS 初始化段字节范围无效");
        }
        segments.push({ url: resolvedUrl, ...(range || {}) });
      } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
        if (pendingRange !== null) {
          throw new ExtensionDownloadError("HLS 连续 BYTERANGE 指令无效");
        }
        pendingRange = line.slice("#EXT-X-BYTERANGE:".length);
      } else if (!line.startsWith("#")) {
        const resolvedUrl = sourceUrl({ url: new URL(line, baseManifestUrl).href });
        assertWhitelisted(resolvedUrl, spec);
        if (
          pendingRange &&
          !pendingRange.includes("@") &&
          (previousEnd === null || resolvedUrl !== previousUrl)
        ) {
          throw new ExtensionDownloadError("HLS 隐式连续字节区间缺少前置偏移");
        }
        const range: { start: number; length: number } | null = pendingRange
          ? parseByteRangeDirective(pendingRange, previousEnd)
          : null;
        if (pendingRange && !range) {
          throw new ExtensionDownloadError("HLS 分片字节范围无效");
        }
        segments.push({ url: resolvedUrl, ...(range || {}) });
        previousEnd = range ? range.start + range.length : null;
        previousUrl = resolvedUrl;
        pendingRange = null;
        if (segments.length > 2000) {
          throw new ExtensionDownloadError("HLS 分片数量超过 2000 上限");
        }
      }
    }

    if (segments.length === 0 || pendingRange !== null) {
      throw new ExtensionDownloadError("HLS 清单未解析出有效分片");
    }
    return segments;
  };

  const streamSingleSegment = async (params: {
    seg: OffscreenSegmentSpec;
    spec: OffscreenDownloadSpec;
    signal: AbortSignal;
    write?: (chunk: Uint8Array) => Promise<void>;
    writeAt?: (offsetInSegment: number, chunk: Uint8Array) => Promise<void>;
    rollbackAttempt?: () => Promise<void>;
    onChunkBytes?: (bytes: number) => void;
    onAttemptBytes?: (bytesInAttempt: number) => void;
    maxBytes?: number;
    maxBytesError?: string;
  }): Promise<number> => {
    const {
      seg,
      spec,
      signal,
      write,
      writeAt,
      rollbackAttempt,
      onChunkBytes,
      onAttemptBytes,
      maxBytes,
      maxBytesError,
    } = params;
    const candidates = Array.from(
      new Set([seg.url, ...(seg.routes ?? [])].map((u) => u.trim()).filter(Boolean)),
    );
    if (candidates.length === 0) {
      throw new ExtensionDownloadError("分片缺少下载链接");
    }

    const hasRange =
      typeof seg.start === "number" &&
      typeof seg.length === "number" &&
      seg.start >= 0 &&
      seg.length > 0;
    const headers: Record<string, string> = {};
    if (hasRange) {
      headers.Range = `bytes=${seg.start!}-${seg.start! + seg.length! - 1}`;
    }

    let lastErr: unknown;
    const attempts = candidates.length > 1 ? candidates : [candidates[0], candidates[0]];

    for (let i = 0; i < attempts.length; i++) {
      throwIfAborted(signal);
      const url = attempts[i];
      const bufferedChunks: Uint8Array[] = [];
      let attemptBytes = 0;
      let sinkWriteFailed = false;
      try {
        const resp = await fetchWhitelisted(
          url,
          spec,
          { method: "GET", headers },
          signal,
        );
        if (resp.status === 403 || resp.status === 410) {
          void resp.body?.cancel?.().catch(() => {});
          throw makeHttpStatusDownloadError(
            resp.status,
            `分片请求失败（HTTP ${resp.status}）`,
          );
        }
        if (hasRange) {
          const cr = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(
            resp.headers.get("Content-Range") || "",
          );
          const expectedEnd = seg.start! + seg.length! - 1;
          if (
            resp.status !== 206 ||
            !cr ||
            Number(cr[1]) !== seg.start ||
            Number(cr[2]) !== expectedEnd
          ) {
            void resp.body?.cancel?.().catch(() => {});
            throw new ExtensionDownloadError(
              `分片服务器未返回预期字节区间（HTTP ${resp.status}）`,
              { httpStatus: resp.status },
            );
          }
        } else if (resp.status !== 200) {
          void resp.body?.cancel?.().catch(() => {});
          throw makeHttpStatusDownloadError(
            resp.status,
            `分片请求失败（HTTP ${resp.status}）`,
          );
        }

        const bytesRead = await streamResponseBodyToWriter({
          response: resp,
          write: writeAt
            ? async (chunk) => {
                const offsetInSeg = attemptBytes;
                await writeAt(offsetInSeg, chunk);
                attemptBytes += chunk.byteLength;
                onAttemptBytes?.(attemptBytes);
              }
            : async (chunk) => {
                bufferedChunks.push(chunk.slice());
              },
          signal,
          stallTimeoutMs,
          maxBytes,
          maxBytesError,
          onSinkWriteError: () => {
            sinkWriteFailed = true;
          },
        });

        if (hasRange && bytesRead !== seg.length) {
          throw new ExtensionDownloadError("分片字节长度与声明区间不符");
        }

        if (!writeAt && write) {
          for (const chunk of bufferedChunks) {
            await write(chunk);
            onChunkBytes?.(chunk.byteLength);
          }
        }
        return bytesRead;
      } catch (err) {
        if (writeAt && attemptBytes > 0 && rollbackAttempt) {
          await rollbackAttempt();
        }
        if (isAbortLikeError(err, signal) || sinkWriteFailed) throw err;
        if (
          err instanceof ExtensionDownloadError &&
          (err.code === "UNWHITELISTED_CDN" ||
            err.code === "MEDIA_URL_EXPIRED" ||
            err.message === ARCHIVE_LIMIT_ERROR ||
            (maxBytesError && err.message === maxBytesError))
        ) {
          if (candidates.length === 1 || err.message === ARCHIVE_LIMIT_ERROR) {
            throw err;
          }
        }
        lastErr = err;
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new ExtensionDownloadError("分片下载失败");
  };

  const executeSegmentsList = async (
    taskId: string,
    spec: OffscreenDownloadSpec,
    segments: OffscreenSegmentSpec[],
    signal: AbortSignal,
  ): Promise<void> => {
    if (segments.length === 0 || segments.length > 2000) {
      throw new ExtensionDownloadError("分片数量无效");
    }

    const reportProgress = createProgressReporter(taskId, "downloading");
    const exactSegmentsTotal = segments.every(
      (s) => typeof s.length === "number" && s.length > 0,
    );
    const knownTotal = exactSegmentsTotal
      ? segments.reduce((sum, s) => sum + (s.length || 0), 0)
      : spec.sizeBytes || 0;
    if (knownTotal > MAX_SEGMENTS_TOTAL_BYTES) {
      throw new ExtensionDownloadError("分片下载总大小超过 8 GiB 安全上限", {
        code: "SEGMENTS_SIZE_LIMIT",
      });
    }

    const sink = await openOpfsSink(taskId, spec.mimeType);
    let committedOffset = 0;

    try {
      for (let i = 0; i < segments.length; i++) {
        throwIfAborted(signal);
        const seg = segments[i];
        const remainingTaskBytes = MAX_SEGMENTS_TOTAL_BYTES - committedOffset;
        if (remainingTaskBytes <= 0) {
          throw new ExtensionDownloadError("分片下载总大小超过 8 GiB 安全上限", {
            code: "SEGMENTS_SIZE_LIMIT",
          });
        }
        const segMaxBytes = Math.min(MAX_SINGLE_SEGMENT_BYTES, remainingTaskBytes);
        const segMaxBytesError =
          segMaxBytes < MAX_SINGLE_SEGMENT_BYTES
            ? "分片下载总大小超过 8 GiB 安全上限"
            : "单个分片大小超过 512 MiB 安全上限";

        const segBytes = await streamSingleSegment({
          seg,
          spec,
          signal,
          writeAt: async (segOffset, chunk) => {
            if (sink.writeAt) {
              await sink.writeAt(committedOffset + segOffset, chunk);
            } else {
              await sink.write(chunk);
            }
          },
          rollbackAttempt: async () => {
            if (sink.truncate) {
              await sink.truncate(committedOffset);
            }
          },
          onAttemptBytes: (bytesInAttempt) => {
            const loaded = committedOffset + bytesInAttempt;
            const totalForDisplay =
              knownTotal > 0 && loaded <= knownTotal ? knownTotal : 0;
            const pct =
              knownTotal > 0
                ? Math.min(99, Math.floor((loaded / knownTotal) * 100))
                : Math.min(99, Math.floor(((i + 0.5) / segments.length) * 100));
            reportProgress({
              status: "downloading",
              statusText: `正在下载分片 ${i + 1}/${segments.length}...`,
              loaded,
              total: totalForDisplay,
              totalIsExact: exactSegmentsTotal && totalForDisplay > 0,
              percent: pct,
            });
          },
          maxBytes: segMaxBytes,
          maxBytesError: segMaxBytesError,
        });
        committedOffset += segBytes;
        const doneTotalForDisplay =
          knownTotal > 0 && committedOffset <= knownTotal ? knownTotal : 0;
        const donePct =
          knownTotal > 0
            ? Math.min(99, Math.floor((committedOffset / knownTotal) * 100))
            : Math.min(99, Math.floor(((i + 1) / segments.length) * 100));
        reportProgress(
          {
            status: "downloading",
            statusText: `已合并分片 ${i + 1}/${segments.length}...`,
            loaded: committedOffset,
            total: doneTotalForDisplay,
            totalIsExact: exactSegmentsTotal && doneTotalForDisplay > 0,
            percent: donePct,
          },
          i === segments.length - 1,
        );
      }

      await handoffSinkAndWaitRelease({
        taskId,
        spec,
        sink,
        signal,
        reportProgress,
      });
    } catch (err) {
      await sink.cleanup(err);
      throw err;
    }
  };

  const executeHls = async (
    taskId: string,
    spec: OffscreenDownloadSpec,
    signal: AbortSignal,
  ): Promise<void> => {
    const manifestRoutes = spec.routes.map((r) => r.trim()).filter(Boolean);
    if (manifestRoutes.length === 0) {
      throw new ExtensionDownloadError("缺少 HLS 清单地址");
    }

    const runAdaptive = async (adaptiveSpec: OffscreenDownloadSpec): Promise<void> => {
      await executeAdaptiveHlsMux({
        taskId,
        spec: adaptiveSpec,
        signal,
        fetchFn,
        opfsStorage,
        openOpfsSink,
        reportProgress: createProgressReporter(taskId, "downloading"),
        handoffSinkAndWaitRelease,
        allowedOrigins: getAllowedOriginsForSpec(adaptiveSpec),
        mediabunnyMod: options.mediabunnyImpl,
        stallTimeoutMs,
        onEnterTask: () => {
          activeDynamicAllowedOriginsByTask.set(
            taskId,
            getAllowedOriginsForSpec(adaptiveSpec),
          );
        },
        onExitTask: () => {
          activeDynamicAllowedOriginsByTask.delete(taskId);
          notifyIfIdle();
        },
      });
    };

    if (spec.hlsOptions?.mode === "adaptive") {
      await runAdaptive(spec);
      return;
    }

    let resolvedSegments: OffscreenSegmentSpec[] | null = null;
    let lastErr: unknown;
    for (const route of manifestRoutes) {
      throwIfAborted(signal);
      try {
        resolvedSegments = await resolveHlsVodSegments(route, spec, signal);
        break;
      } catch (err) {
        if (isAbortLikeError(err, signal)) throw err;
        if (
          err instanceof ExtensionDownloadError &&
          err.code === "ESCALATE_ADAPTIVE_HLS"
        ) {
          const audioOnly = spec.hlsOptions?.qualityPreference === "audio";
          const targetExt = audioOnly ? ".m4a" : ".mp4";
          const normalizedFilename = /\.ts$/i.test(spec.filename)
            ? spec.filename.replace(/\.ts$/i, targetExt)
            : spec.filename;
          const escalatedSpec: OffscreenDownloadSpec = {
            ...spec,
            filename: normalizedFilename,
            mimeType: audioOnly ? "audio/mp4" : "video/mp4",
            hlsOptions: {
              ...(spec.hlsOptions || {}),
              mode: "adaptive",
            },
          };
          await runAdaptive(escalatedSpec);
          return;
        }
        if (
          err instanceof ExtensionDownloadError &&
          (err.code === "DRM_NOT_SUPPORTED" ||
            err.code === "HLS_LIVE_NOT_SUPPORTED" ||
            err.code === "HLS_INSECURE_KEY_URI" ||
            err.code === "HLS_DURATION_LIMIT")
        ) {
          throw err;
        }
        lastErr = err;
      }
    }

    if (!resolvedSegments) {
      throw lastErr instanceof Error
        ? lastErr
        : new ExtensionDownloadError("HLS 清单解析失败");
    }

    await executeSegmentsList(taskId, spec, resolvedSegments, signal);
  };

  const executeBatchZip = async (
    taskId: string,
    spec: OffscreenDownloadSpec,
    signal: AbortSignal,
  ): Promise<void> => {
    const entries = spec.zipEntries ?? [];
    if (entries.length === 0) {
      throw new ExtensionDownloadError("ZIP 打包列表为空");
    }

    let upfrontBytes = 0;
    let allSizesKnown = true;
    for (const entry of entries) {
      const sz =
        typeof entry.sizeBytes === "number" &&
        Number.isFinite(entry.sizeBytes) &&
        entry.sizeBytes > 0
          ? entry.sizeBytes
          : 0;
      if (sz === 0) {
        allSizesKnown = false;
      }
      upfrontBytes += sz;
      if (upfrontBytes > MAX_BATCH_ZIP_BYTES) {
        throw new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR);
      }
    }

    const reportProgress = createProgressReporter(taskId, "downloading");
    const sink = await openOpfsSink(taskId, "application/zip");
    const zipWriter = createStreamingStoreZipWriter(sink, { now: nowFn });
    let totalBytes = 0;

    const resolveZipDisplayTotal = (loadedBytes: number): number =>
      allSizesKnown && upfrontBytes > 0 && loadedBytes <= upfrontBytes
        ? upfrontBytes
        : 0;

    const computeZipEntryPercent = (
      entryIdx: number,
      entryLoaded: number,
      entryDeclaredLen: number,
      totalLoaded: number,
    ): number => {
      if (allSizesKnown && upfrontBytes > 0) {
        return Math.min(97, Math.floor((totalLoaded / upfrontBytes) * 97));
      }
      const frac =
        entryDeclaredLen > 0
          ? Math.min(0.95, entryLoaded / entryDeclaredLen)
          : entryLoaded > 0
            ? 0.5
            : 0;
      return Math.min(
        97,
        Math.floor(((entryIdx + frac) / entries.length) * 97),
      );
    };

    try {
      for (let i = 0; i < entries.length; i++) {
        throwIfAborted(signal);
        const entry = entries[i];
        const safeEntryPath = sanitizeZipEntryPath(entry.entryName, i);
        const remaining = MAX_BATCH_ZIP_BYTES - totalBytes;
        if (remaining <= 0) {
          throw new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR);
        }

        if (entry.segments && entry.segments.length > 0) {
          let segBytes = 0;
          await zipWriter.beginEntry(safeEntryPath);
          try {
            for (const seg of entry.segments) {
              const left = remaining - segBytes;
              if (left <= 0) {
                throw new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR);
              }
              await streamSingleSegment({
                seg,
                spec,
                signal,
                write: async (chunk) => {
                  await zipWriter.writeChunk(chunk);
                  segBytes += chunk.byteLength;
                  const curLoaded = totalBytes + segBytes;
                  reportProgress({
                    status: "downloading",
                    statusText: `正在流式写入打包文件 ${i + 1}/${entries.length}...`,
                    loaded: curLoaded,
                    total: resolveZipDisplayTotal(curLoaded),
                    totalIsExact: false,
                    percent: computeZipEntryPercent(
                      i,
                      segBytes,
                      entry.sizeBytes || 0,
                      curLoaded,
                    ),
                  });
                },
                maxBytes: left,
                maxBytesError: ARCHIVE_LIMIT_ERROR,
              });
            }
            await zipWriter.finishEntry();
          } catch (err) {
            await zipWriter.rollbackEntry();
            throw err;
          }
          totalBytes += segBytes;
        } else {
          const routes = entry.routes.map((r) => r.trim()).filter(Boolean);
          if (routes.length === 0) {
            throw new ExtensionDownloadError(`打包条目 #${i + 1} 缺少下载线路`);
          }
          let entryWritten = false;
          let entryFinalBytes = 0;
          let lastRouteErr: unknown;

          for (const route of routes) {
            throwIfAborted(signal);
            let beganStreamingEntry = false;
            let sinkWriteFailed = false;
            try {
              const resp = await fetchWhitelisted(
                route,
                spec,
                { method: "GET" },
                signal,
              );
              if (resp.status !== 200) {
                void resp.body?.cancel?.().catch(() => {});
                throw makeHttpStatusDownloadError(
                  resp.status,
                  `条目返回 HTTP ${resp.status}`,
                );
              }
              const contentType = String(
                resp.headers?.get?.("content-type") || "",
              )
                .split(";")[0]
                .trim()
                .toLowerCase();
              if (
                contentType === "text/html" ||
                contentType === "application/xhtml+xml" ||
                contentType === "image/svg+xml"
              ) {
                void resp.body?.cancel?.().catch(() => {});
                throw new ExtensionDownloadError(
                  `打包条目 #${i + 1} 返回非媒体内容类型（${contentType}）`,
                );
              }
              const rawContentLen = resp.headers?.get?.("content-length") || "";
              const entryDeclaredLen = /^\d+$/.test(rawContentLen.trim())
                ? Number(rawContentLen.trim())
                : entry.sizeBytes || 0;

              if (zipWriter.supportsRollback) {
                await zipWriter.beginEntry(safeEntryPath);
                beganStreamingEntry = true;
                let streamedLen = 0;
                await streamResponseBodyToWriter({
                  response: resp,
                  write: async (chunk) => {
                    await zipWriter.writeChunk(chunk);
                    streamedLen += chunk.byteLength;
                    const curLoaded = totalBytes + streamedLen;
                    reportProgress({
                      status: "downloading",
                      statusText: `正在流式写入打包文件 ${i + 1}/${entries.length}...`,
                      loaded: curLoaded,
                      total: resolveZipDisplayTotal(curLoaded),
                      totalIsExact: false,
                      percent: computeZipEntryPercent(
                        i,
                        streamedLen,
                        entryDeclaredLen,
                        curLoaded,
                      ),
                    });
                  },
                  signal,
                  stallTimeoutMs,
                  maxBytes: remaining,
                  maxBytesError: ARCHIVE_LIMIT_ERROR,
                  onSinkWriteError: () => {
                    sinkWriteFailed = true;
                  },
                });
                await zipWriter.finishEntry();
                beganStreamingEntry = false;
                entryFinalBytes = streamedLen;
              } else {
                const parts: Uint8Array[] = [];
                let len = 0;
                await streamResponseBodyToWriter({
                  response: resp,
                  write: async (chunk) => {
                    parts.push(chunk.slice());
                    len += chunk.byteLength;
                    const curLoaded = totalBytes + len;
                    reportProgress({
                      status: "downloading",
                      statusText: `正在流式写入打包文件 ${i + 1}/${entries.length}...`,
                      loaded: curLoaded,
                      total: resolveZipDisplayTotal(curLoaded),
                      totalIsExact: false,
                      percent: computeZipEntryPercent(
                        i,
                        len,
                        entryDeclaredLen,
                        curLoaded,
                      ),
                    });
                  },
                  signal,
                  stallTimeoutMs,
                  maxBytes: remaining,
                  maxBytesError: ARCHIVE_LIMIT_ERROR,
                });
                await zipWriter.beginEntry(safeEntryPath);
                beganStreamingEntry = true;
                for (const p of parts) {
                  await zipWriter.writeChunk(p);
                }
                await zipWriter.finishEntry();
                beganStreamingEntry = false;
                entryFinalBytes = len;
              }
              entryWritten = true;
              break;
            } catch (err) {
              if (beganStreamingEntry) {
                await zipWriter.rollbackEntry();
              }
              if (isAbortLikeError(err, signal) || sinkWriteFailed) throw err;
              if (
                err instanceof Error &&
                err.message === ARCHIVE_LIMIT_ERROR
              ) {
                throw err;
              }
              lastRouteErr = err;
            }
          }
          if (!entryWritten) {
            throw lastRouteErr instanceof Error
              ? lastRouteErr
              : new ExtensionDownloadError(`打包条目 #${i + 1} 下载失败`);
          }
          totalBytes += entryFinalBytes;
        }

        const donePct =
          allSizesKnown && upfrontBytes > 0
            ? Math.min(97, Math.floor((totalBytes / upfrontBytes) * 97))
            : Math.min(97, Math.round(((i + 1) / entries.length) * 97));
        reportProgress(
          {
            status: "downloading",
            statusText: `正在收集打包文件 ${i + 1}/${entries.length}...`,
            loaded: totalBytes,
            total: resolveZipDisplayTotal(totalBytes),
            totalIsExact: false,
            percent: donePct,
          },
          true,
        );
      }

      throwIfAborted(signal);
      reportProgress(
        {
          status: "saving",
          statusText: "正在写入 ZIP 压缩包...",
          loaded: totalBytes,
          total: totalBytes,
          totalIsExact: true,
          percent: 98,
          speed: 0,
        },
        true,
      );
      await zipWriter.finalize();

      await handoffSinkAndWaitRelease({
        taskId,
        spec: { ...spec, mimeType: "application/zip" },
        sink,
        signal,
        reportProgress,
      });
    } catch (err) {
      await sink.cleanup(err);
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
    assertWhitelisted(url, spec);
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

  // Module boundary: each independent download `kind` added in the future (e.g.
  // `dash_mux` -> `./dashMuxDownload.ts`, `youtube_mux` -> `./youtubeMuxDownload.ts`)
  // MUST live in its own dedicated module file rather than appending new transport
  // implementations into `extensionDownload.ts`. Keep `runSingleTask` as a lightweight dispatcher.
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
            reportProgress: createProgressReporter(taskId, "downloading"),
            handoffSinkAndWaitRelease,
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
            reportProgress: createProgressReporter(taskId, "downloading"),
            handoffSinkAndWaitRelease,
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
          await executeHls(taskId, spec, signal);
          break;
        case "segments":
          await executeSegmentsList(taskId, spec, spec.segments ?? [], signal);
          break;
        case "batch_zip":
          await executeBatchZip(taskId, spec, signal);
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
      // Also release any orphaned blob wait for this task if cancelled
      for (const [blobUrl, pending] of Array.from(pendingBlobs.entries())) {
        if (pending.taskId === taskId) {
          pendingBlobs.delete(blobUrl);
          pending.resolve();
          found = true;
        }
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
      const own = pendingBlobs.get(params.blobUrl);
      if (own) {
        pendingBlobs.delete(params.blobUrl);
        own.resolve();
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
      return pendingBlobs.size + youtubeBridge.getPendingBlobCount();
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
        pendingBlobs.size === 0 &&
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
      for (const [, pending] of Array.from(pendingBlobs.entries())) {
        pending.resolve();
      }
      pendingBlobs.clear();
      activeDynamicAllowedOriginsByTask.clear();
      youtubeBridge.dispose();
      notifyIfIdle();
    },
  };
}
