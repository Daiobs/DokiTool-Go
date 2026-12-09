/**
 * 分段视频合并下载工具。
 *
 * 用于修复「只能下载单个切片」的问题：当解析结果携带 `segments`（多分片直链）
 * 或 URL 为 HLS 清单时，将 N 个分片依次拉取并拼接为完整视频后下载。
 *
 * 设计要点：
 * - 每段独立请求，记录每段已收字节与总字节，向外部汇报整体进度；
 * - 全部收齐后才拼接并触发下载，避免「只下到第一片」；
 * - 支持 HLS BYTERANGE 清单（fMP4：EXT-X-MAP 初始化段 + 分片字节区间），
 *   按区间用 Range 头精确抓取，避免把分片文件的头部字节混进合并结果；
 * - 支持 AbortSignal 取消；
 * - 提供按分片或流式直写打包为 ZIP 的能力（配合共享 `core/zip/streamingStoreZip`）。
 */

import {
  fetchMediaBlob,
  fetchMediaBlobWithMeta,
  linkAbortSignals,
  streamMediaToSink,
} from "../downloads/buffered";
import type { StreamingStoreZipWriter } from "../core/zip/streamingStoreZip";
import {
  availableSources,
  resourceSource,
  sourceAvailable,
  sourceRoutes,
  sourceUrl,
  type DownloadTarget,
  type TargetContext,
} from "./mediaContract";
import { declaredSegments, mediaExtension } from "./mediaDelivery";
import type { Resource, Source } from "../types/media";

export { declaredSegments };
export const ARCHIVE_LIMIT_ERROR = "打包总大小超过 500 MB 上限，请分批或单文件下载";
export const WEB_ZIP_DIRECT_STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_SEGMENT_CONCURRENCY = 4;
export const MAX_SEGMENT_CONCURRENCY = 4;
export const ZIP_LOW_BATCH_SEGMENT_CONCURRENCY = 2;
export const SEGMENT_NON_LAST_ROUTE_TIMEOUT_MS = 8_000;
export const SEGMENT_BACKUP_TRANSIENT_RETRIES = 1;
export const ARCHIVE_NON_LAST_ROUTE_TIMEOUT_MS = SEGMENT_NON_LAST_ROUTE_TIMEOUT_MS;
export const ARCHIVE_LAST_ROUTE_TRANSIENT_RETRIES = SEGMENT_BACKUP_TRANSIENT_RETRIES;

/** 带可选字节区间的分片描述（HLS BYTERANGE / 普通整文件分片通用） */
export interface HlsSegment {
  url: string;
  /** 同一分片的候选备用线路（按优先级去重，首项为 url） */
  routes?: string[];
  /** Range 起始字节（含）；缺省表示整个文件 */
  start?: number;
  /** 区间字节数；与 start 同时存在时按 Range 抓取 */
  length?: number;
}

export interface SegmentProgress {
  loaded: number;
  total: number;
  percent: number;
  /** 当前正在下载的分片序号（1 起始） */
  segment: number;
  segmentCount: number;
}

export interface SegmentRetryInfo {
  /** 正在重试或切换线路的分片序号（1 起始） */
  segment: number;
  segmentCount: number;
  /** 当前单调总百分比（0..99） */
  percent: number;
  kind: "retry" | "route_switch";
  /** 当前线路的尝试次数（1 起始，如 2 表示首次重试） */
  attempt: number;
  maxAttempts: number;
  /** 当前候选线路序号（1 起始） */
  routeIndex: number;
  routeCount: number;
}

export interface MergeOptions {
  signal?: AbortSignal;
  filename: string;
  onProgress?: (progress: SegmentProgress) => void | Promise<void>;
  onRetry?: (info: SegmentRetryInfo) => void | Promise<void>;
  onDeltaBytes?: (delta: number) => void | Promise<void>;
  concurrency?: number;
  nonLastRouteTimeoutMs?: number;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // 延迟回收，确保下载已开始
  (setTimeout(() => URL.revokeObjectURL(url), 45_000) as { unref?: () => void })?.unref?.();
}

function abortReason(signal: AbortSignal): unknown {
  const reason = signal.reason;
  if (
    reason instanceof Error ||
    (typeof DOMException !== "undefined" && reason instanceof DOMException)
  ) {
    return reason;
  }
  return new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
}

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  return (
    Boolean(signal?.aborted) ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "AbortError")
  );
}

const NON_RETRYABLE_ROUTE_HTTP_STATUSES = new Set([401, 403, 404, 410]);

function isNonRetryableRouteError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as Error & { status?: unknown }).status;
  if (
    typeof status === "number" &&
    NON_RETRYABLE_ROUTE_HTTP_STATUSES.has(status)
  ) {
    return true;
  }
  return /\bHTTP\s+(?:401|403|404|410)\b/i.test(error.message);
}

async function waitRetryDelay(
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal ? abortReason(signal) : new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

interface FetchSegmentRetryEvent {
  kind: "retry" | "route_switch";
  attempt: number;
  maxAttempts: number;
  routeIndex: number;
  routeCount: number;
}

/** Retain the existing bounded retry count; cancellation never retries. */
async function fetchSegmentBlob(
  urlOrRoutes: string | string[],
  signal: AbortSignal | undefined,
  onChunk?: (loaded: number, total: number) => void | Promise<void>,
  range?: { start: number; length: number },
  retries = 2,
  maxBytes?: number,
  maxBytesError?: string,
  onDeltaBytes?: (delta: number) => void | Promise<void>,
  onRetry?: (event: FetchSegmentRetryEvent) => void | Promise<void>,
  nonLastRouteTimeoutMs = SEGMENT_NON_LAST_ROUTE_TIMEOUT_MS,
): Promise<Blob> {
  const routes = Array.isArray(urlOrRoutes)
    ? [...new Set(urlOrRoutes.filter(Boolean))]
    : [urlOrRoutes];
  if (!routes.length) throw new Error("分片下载失败");
  const isFatal = (error: unknown): boolean =>
    isAbortFailure(error, signal) ||
    Boolean(
      maxBytesError &&
        error instanceof Error &&
        error.message === maxBytesError,
    ) ||
    error instanceof RangeError;
  const notifyRetry = async (event: FetchSegmentRetryEvent): Promise<void> => {
    if (!onRetry || signal?.aborted) return;
    await Promise.resolve(onRetry(event)).catch(() => {});
  };
  const runAttempt = async (
    candidateUrl: string,
    timeoutMs?: number,
  ): Promise<Blob> => {
    let attemptReported = 0;
    try {
      return await fetchMediaBlob(candidateUrl, {
        signal,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        onChunk:
          onChunk || onDeltaBytes
            ? async (loaded, total) => {
                if (onDeltaBytes) {
                  const delta = loaded - attemptReported;
                  if (delta > 0) {
                    attemptReported = loaded;
                    await onDeltaBytes(delta);
                  }
                }
                if (onChunk) {
                  await onChunk(loaded, total);
                }
              }
            : undefined,
        range,
        maxBytes,
        maxBytesError,
      });
    } catch (error) {
      if (attemptReported > 0 && onDeltaBytes) {
        const rollback = attemptReported;
        attemptReported = 0;
        await Promise.resolve(onDeltaBytes(-rollback)).catch(() => {});
      }
      throw error;
    }
  };
  let lastError: unknown;
  if (routes.length > 1) {
    const maxLastRetries = Math.min(
      Math.max(0, retries),
      SEGMENT_BACKUP_TRANSIENT_RETRIES,
    );
    for (let routeIdx = 0; routeIdx < routes.length; routeIdx++) {
      throwIfAborted(signal);
      const candidateUrl = routes[routeIdx];
      const isLastRoute = routeIdx === routes.length - 1;
      const routeMaxAttempts = isLastRoute ? 1 + maxLastRetries : 1;
      if (routeIdx > 0) {
        await notifyRetry({
          kind: "route_switch",
          attempt: 1,
          maxAttempts: routeMaxAttempts,
          routeIndex: routeIdx + 1,
          routeCount: routes.length,
        });
      }
      for (let attempt = 0; attempt < routeMaxAttempts; attempt++) {
        throwIfAborted(signal);
        try {
          return await runAttempt(
            candidateUrl,
            isLastRoute ? undefined : nonLastRouteTimeoutMs,
          );
        } catch (error) {
          if (isFatal(error)) {
            if (signal?.aborted) throw abortReason(signal);
            throw error;
          }
          lastError = error;
          const canRetryLast =
            isLastRoute &&
            attempt + 1 < routeMaxAttempts &&
            !isNonRetryableRouteError(error);
          if (!canRetryLast) break;
          await notifyRetry({
            kind: "retry",
            attempt: attempt + 2,
            maxAttempts: routeMaxAttempts,
            routeIndex: routeIdx + 1,
            routeCount: routes.length,
          });
          await waitRetryDelay(400 * (attempt + 1), signal);
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error("分片下载失败");
  }
  const url = routes[0];
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw abortReason(signal);
    try {
      return await runAttempt(url);
    } catch (error) {
      if (isFatal(error)) {
        if (signal?.aborted) throw abortReason(signal);
        throw error;
      }
      lastError = error;
      if (attempt < retries && !isNonRetryableRouteError(error)) {
        await notifyRetry({
          kind: "retry",
          attempt: attempt + 2,
          maxAttempts: retries + 1,
          routeIndex: 1,
          routeCount: 1,
        });
        await waitRetryDelay(400 * (attempt + 1), signal);
      } else {
        break;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error("分片下载失败");
}

/** 解析 BYTERANGE 值 `len[@offset]`；offset 缺省时延续上一区间末尾（RFC 8216） */
function parseByteRange(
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

/** Read only an explicitly declared, complete single-rendition HLS VOD.
 * Adaptive masters, external audio, encryption and discontinuities need a
 * processing executor; they cannot be silently flattened into a complete file.
 */
export async function resolveHlsSegments(
  url: string,
  signal?: AbortSignal,
): Promise<HlsSegment[] | null> {
  try {
    const { blob: manifest, finalUrl } = await fetchMediaBlobWithMeta(url, { signal, maxBytes: 2 * 1024 * 1024, referrerPolicy: "no-referrer" });
    const text = await manifest.text();
    if (
      !text.trimStart().startsWith("#EXTM3U") ||
      !text.includes("#EXT-X-ENDLIST") ||
      /#EXT-X-STREAM-INF|#EXT-X-MEDIA:|#EXT-X-KEY|#EXT-X-DISCONTINUITY/.test(
        text,
      )
    )
      return null;
    const baseManifestUrl = finalUrl || url;
    const toAbsolute = (uri: string) =>
      sourceUrl({ url: new URL(uri, baseManifestUrl).href });
    const segments: HlsSegment[] = [];
    let previousEnd: number | null = null,
      previousUrl = "";
    let pending: string | null = null;
    for (const line of text.split(/\r?\n/).map((value) => value.trim())) {
      if (!line) continue;
      if (line.startsWith("#EXT-X-MAP:")) {
        const uri = /URI="([^"]+)"/.exec(line)?.[1];
        if (!uri || segments.length) return null;
        const rawRange = /BYTERANGE="([^"]+)"/.exec(line)?.[1];
        const range = rawRange ? parseByteRange(rawRange, null) : null;
        if (rawRange && !range) return null;
        segments.push({ url: toAbsolute(uri), ...(range || {}) });
      } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
        if (pending) return null;
        pending = line.slice("#EXT-X-BYTERANGE:".length);
      } else if (!line.startsWith("#")) {
        const absolute = toAbsolute(line);
        if (
          pending &&
          !pending.includes("@") &&
          (previousEnd === null || absolute !== previousUrl)
        )
          return null;
        const range: { start: number; length: number } | null = pending
          ? parseByteRange(pending, previousEnd)
          : null;
        if (pending && !range) return null;
        segments.push({ url: absolute, ...(range || {}) });
        previousEnd = range ? range.start + range.length : null;
        previousUrl = absolute;
        pending = null;
        if (segments.length > 2000) return null;
      }
    }
    return segments.length && !pending ? segments : null;
  } catch (error) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return null;
  }
}

/** 归一化：字符串分片 → 整文件 HlsSegment */
function normalizeSegments(segments: (HlsSegment | string)[]): HlsSegment[] {
  return segments
    .map((s) => (typeof s === "string" ? ({ url: s } as HlsSegment) : s))
    .filter((s) => Boolean(s.url));
}

function resolveSegmentConcurrency(
  requested: number | undefined,
  segmentCount: number,
): number {
  const base =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.floor(requested)
      : DEFAULT_SEGMENT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_SEGMENT_CONCURRENCY, base, segmentCount));
}

/** Join byte-concatenable segments as ordered Blob parts, not a second full array.
 * Starts bounded concurrent GET workers immediately (zero blocking pre-scan HEADs),
 * enforces a shared atomic `maxBytes` budget across all concurrent workers, keeps
 * progress strictly monotonic, and awaits async `onProgress` / `onDeltaBytes` hooks
 * so streaming ZIP producers maintain true ReadableStream backpressure.
 */
export async function mergeSegments(
  segments: (HlsSegment | string)[],
  options?: {
    signal?: AbortSignal;
    onProgress?: (progress: SegmentProgress) => void | Promise<void>;
    onRetry?: (info: SegmentRetryInfo) => void | Promise<void>;
    onDeltaBytes?: (delta: number) => void | Promise<void>;
    maxBytes?: number;
    maxBytesError?: string;
    concurrency?: number;
    nonLastRouteTimeoutMs?: number;
  },
): Promise<Blob> {
  const usable = normalizeSegments(segments);
  if (!usable.length || usable.length > 2000) throw new Error("分片数量无效");
  const {
    signal,
    onProgress,
    onRetry,
    onDeltaBytes,
    maxBytes = Number.MAX_SAFE_INTEGER,
    maxBytesError,
    concurrency,
    nonLastRouteTimeoutMs = SEGMENT_NON_LAST_ROUTE_TIMEOUT_MS,
  } = options || {};
  throwIfAborted(signal);
  if (maxBytes <= 0) {
    throw new Error(maxBytesError || "资源超过允许的读取范围");
  }

  // Known explicit BYTERANGE lengths are checked synchronously with 0 HEAD requests.
  const segDeclared = usable.map((s) =>
    typeof s.length === "number" &&
    Number.isSafeInteger(s.length) &&
    s.length > 0
      ? s.length
      : 0,
  );
  if (segDeclared.every((size) => size > 0)) {
    const explicitTotal = segDeclared.reduce((a, b) => a + b, 0);
    if (Number.isSafeInteger(explicitTotal) && explicitTotal > maxBytes) {
      throw new Error(maxBytesError || "资源超过允许的读取范围");
    }
  }

  const workerCount = resolveSegmentConcurrency(concurrency, usable.length);
  const parts: Array<Blob | undefined> = new Array(usable.length);
  const segLoaded = new Array<number>(usable.length).fill(0);
  const segDone = new Array<boolean>(usable.length).fill(false);

  const linked = linkAbortSignals([signal]);
  let hasError = false;
  let firstError: unknown = null;
  let nextIndex = 0;
  let liveBytes = 0;
  let completedBytes = 0;
  let completedCount = 0;
  let maxPercent = 0;

  const failAll = (err: unknown) => {
    if (!hasError) {
      hasError = true;
      firstError = err;
      linked.controller.abort(err);
    }
  };

  const emitProgress = async () => {
    if (!onProgress || hasError || linked.signal.aborted) return;
    // Final 100% snapshot is emitted once after Blob assembly.
    if (completedCount >= usable.length) return;
    let knownSum = 0;
    let knownCount = 0;
    let fractionalDone = 0;
    for (let idx = 0; idx < usable.length; idx++) {
      if (segDone[idx]) {
        const sz = parts[idx]!.size;
        knownSum += sz;
        knownCount += 1;
        fractionalDone += 1;
      } else {
        const dec = segDeclared[idx];
        const ld = segLoaded[idx];
        if (dec > 0) {
          knownSum += dec;
          knownCount += 1;
          fractionalDone += Math.min(0.99, ld / dec);
        } else if (ld > 0) {
          fractionalDone += 0.5;
        }
      }
    }
    const allKnown =
      knownCount === usable.length &&
      Number.isSafeInteger(knownSum) &&
      knownSum > 0;
    const total = allKnown ? knownSum : 0;
    const rawPercent = allKnown
      ? Math.floor((liveBytes / knownSum) * 100)
      : Math.floor((fractionalDone / usable.length) * 100);
    const clamped = Math.min(99, Math.max(0, rawPercent));
    if (clamped > maxPercent) maxPercent = clamped;
    await onProgress({
      loaded: liveBytes,
      total,
      percent: maxPercent,
      segment: Math.min(usable.length, completedCount + 1),
      segmentCount: usable.length,
    });
  };

  const runWorker = async () => {
    while (!hasError && !linked.signal.aborted) {
      const i = nextIndex++;
      if (i >= usable.length) return;
      const segment = usable[i];
      const remaining = maxBytes - completedBytes;
      if (remaining <= 0 || liveBytes >= maxBytes) {
        failAll(new Error(maxBytesError || "资源超过允许的读取范围"));
        return;
      }
      try {
        const part = await fetchSegmentBlob(
          segment.routes?.length ? [segment.url, ...segment.routes] : segment.url,
          linked.signal,
          onProgress
            ? async (_loaded, declared) => {
                if (declared > 0 && segDeclared[i] === 0) {
                  segDeclared[i] = declared;
                }
                if (declared > 0 && completedBytes + declared > maxBytes) {
                  const capErr = new Error(
                    maxBytesError || "资源超过允许的读取范围",
                  );
                  failAll(capErr);
                  throw capErr;
                }
                await emitProgress();
              }
            : async (_loaded, declared) => {
                if (declared > 0 && segDeclared[i] === 0) {
                  segDeclared[i] = declared;
                }
                if (declared > 0 && completedBytes + declared > maxBytes) {
                  const capErr = new Error(
                    maxBytesError || "资源超过允许的读取范围",
                  );
                  failAll(capErr);
                  throw capErr;
                }
              },
          segment.start !== undefined && segment.length !== undefined
            ? { start: segment.start, length: segment.length }
            : undefined,
          2,
          remaining,
          maxBytesError,
          async (delta) => {
            if (delta < 0) {
              const release = Math.min(segLoaded[i], -delta);
              segLoaded[i] -= release;
              liveBytes = Math.max(0, liveBytes - release);
              if (onDeltaBytes) {
                await onDeltaBytes(delta);
              }
              return;
            }
            liveBytes += delta;
            segLoaded[i] += delta;
            if (liveBytes > maxBytes) {
              const capErr = new Error(
                maxBytesError || "资源超过允许的读取范围",
              );
              failAll(capErr);
              throw capErr;
            }
            if (onDeltaBytes) {
              try {
                await onDeltaBytes(delta);
              } catch (err) {
                failAll(err);
                throw err;
              }
            }
          },
          onRetry
            ? async (event) => {
                if (hasError || linked.signal.aborted) return;
                await onRetry({
                  segment: i + 1,
                  segmentCount: usable.length,
                  percent: maxPercent,
                  ...event,
                });
              }
            : undefined,
          nonLastRouteTimeoutMs,
        );
        if (hasError || linked.signal.aborted) return;
        const deltaAdjust = part.size - segLoaded[i];
        if (deltaAdjust !== 0) {
          liveBytes = Math.max(0, liveBytes + deltaAdjust);
          segLoaded[i] = part.size;
        }
        if (liveBytes > maxBytes) {
          failAll(new Error(maxBytesError || "资源超过允许的读取范围"));
          return;
        }
        parts[i] = part;
        segDeclared[i] = part.size;
        segDone[i] = true;
        completedBytes += part.size;
        completedCount += 1;
        if (completedBytes > maxBytes) {
          failAll(new Error(maxBytesError || "资源超过允许的读取范围"));
          return;
        }
        await emitProgress();
      } catch (err) {
        failAll(err);
        return;
      }
    }
  };

  try {
    await Promise.allSettled(
      Array.from({ length: workerCount }, () => runWorker()),
    );
  } finally {
    linked.dispose();
  }

  if (signal?.aborted) {
    parts.length = 0;
    throw abortReason(signal);
  }
  if (hasError) {
    parts.length = 0;
    throw firstError instanceof Error ? firstError : new Error("分片下载失败");
  }

  const orderedParts = parts as Blob[];
  const result = new Blob(orderedParts);
  if (onProgress) {
    await onProgress({
      loaded: result.size,
      total: result.size,
      percent: 100,
      segment: usable.length,
      segmentCount: usable.length,
    });
  }
  return result;
}

/**
 * 合并分片并下载为单个文件。
 * @param segments 分片列表（按播放顺序，支持 BYTERANGE 区间）
 * @returns 下载是否成功触发
 */
export async function mergeAndDownload(
  segments: (HlsSegment | string)[],
  options: MergeOptions,
): Promise<boolean> {
  const { signal, filename } = options;
  const merged = await mergeSegments(segments, {
    signal,
    onProgress: options.onProgress,
    onRetry: options.onRetry,
    onDeltaBytes: options.onDeltaBytes,
    concurrency: options.concurrency,
    nonLastRouteTimeoutMs: options.nonLastRouteTimeoutMs,
  });
  if (signal?.aborted) throw signal.reason;
  triggerDownload(merged, filename);
  return true;
}

/** 把分片列表打包为 ZIP（依赖调用方传入的 zip 工厂） */
export async function appendSegmentsToZip(
  zip: { file: (name: string, data: Uint8Array | ArrayBuffer) => void },
  segments: (HlsSegment | string)[],
  baseName: string,
  signal?: AbortSignal,
): Promise<void> {
  const usable = normalizeSegments(segments);
  for (let i = 0; i < usable.length; i++) {
    const segment = usable[i];
    const buf = await fetchSegmentBlob(
      segment.routes?.length ? [segment.url, ...segment.routes] : segment.url,
      signal,
      undefined,
      segment.start !== undefined && segment.length !== undefined
        ? { start: segment.start, length: segment.length }
        : undefined,
    );
    const ext = /\.([a-z0-9]+)(\?|$)/i.exec(segment.url)?.[1] || "mp4";
    zip.file(`${baseName}_part${String(i + 1).padStart(2, "0")}.${ext}`, await buf.arrayBuffer());
  }
}

export interface ArchiveEntryItem {
  filename: string;
  data: Blob | Uint8Array<ArrayBuffer>;
}

interface ArchiveRouteCandidate {
  url: string;
  expectedSize?: number;
}

function buildArchiveRouteCandidates(
  orderedSources: Source[],
  context: TargetContext,
): ArchiveRouteCandidate[] {
  const byUrl = new Map<
    string,
    { url: string; expectedSize?: number; conflicted?: boolean }
  >();
  for (const source of orderedSources) {
    const size =
      typeof source.size_bytes === "number" &&
      Number.isSafeInteger(source.size_bytes) &&
      source.size_bytes > 0
        ? source.size_bytes
        : undefined;
    for (const url of sourceRoutes(source, context)) {
      const existing = byUrl.get(url);
      if (!existing) {
        byUrl.set(url, { url, expectedSize: size });
      } else if (!existing.conflicted && size !== undefined) {
        if (existing.expectedSize === undefined) {
          existing.expectedSize = size;
        } else if (existing.expectedSize !== size) {
          existing.expectedSize = undefined;
          existing.conflicted = true;
        }
      }
    }
  }
  return [...byUrl.values()].map(({ url, expectedSize }) => ({
    url,
    expectedSize,
  }));
}

async function fetchArchiveFileWithFallback(
  candidates: ArchiveRouteCandidate[],
  signal: AbortSignal,
  maxBytes: number,
  onDeltaBytes?: (delta: number) => void | Promise<void>,
  nonLastRouteTimeoutMs = ARCHIVE_NON_LAST_ROUTE_TIMEOUT_MS,
): Promise<Blob> {
  throwIfAborted(signal);
  if (maxBytes <= 0) throw new Error(ARCHIVE_LIMIT_ERROR);
  if (!candidates.length) throw new Error("资源没有可用来源，请重新解析");
  let lastError: unknown;
  const hasMultipleRoutes = candidates.length > 1;
  for (let routeIdx = 0; routeIdx < candidates.length; routeIdx++) {
    throwIfAborted(signal);
    const candidate = candidates[routeIdx];
    if ((candidate.expectedSize || 0) > maxBytes) {
      throw new Error(ARCHIVE_LIMIT_ERROR);
    }
    const isLastRoute = routeIdx === candidates.length - 1;
    const routeMaxAttempts =
      hasMultipleRoutes && isLastRoute
        ? 1 + ARCHIVE_LAST_ROUTE_TRANSIENT_RETRIES
        : 1;
    for (let attempt = 0; attempt < routeMaxAttempts; attempt++) {
      throwIfAborted(signal);
      let attemptReported = 0;
      try {
        return await fetchMediaBlob(candidate.url, {
          signal,
          ...(isLastRoute ? {} : { timeoutMs: nonLastRouteTimeoutMs }),
          expectedSize: candidate.expectedSize,
          maxBytes,
          maxBytesError: ARCHIVE_LIMIT_ERROR,
          onChunk: onDeltaBytes
            ? async (loaded) => {
                const delta = loaded - attemptReported;
                if (delta > 0) {
                  attemptReported = loaded;
                  await onDeltaBytes(delta);
                }
              }
            : undefined,
        });
      } catch (error) {
        if (attemptReported > 0 && onDeltaBytes) {
          const rollback = attemptReported;
          attemptReported = 0;
          await Promise.resolve(onDeltaBytes(-rollback)).catch(() => {});
        }
        if (isAbortFailure(error, signal)) {
          if (signal.aborted) throw abortReason(signal);
          throw error;
        }
        if (
          (error instanceof Error && error.message === ARCHIVE_LIMIT_ERROR) ||
          error instanceof RangeError
        ) {
          throw error;
        }
        lastError = error;
        const canRetryLast =
          isLastRoute &&
          attempt + 1 < routeMaxAttempts &&
          !isNonRetryableRouteError(error);
        if (!canRetryLast) break;
        await waitRetryDelay(400 * (attempt + 1), signal);
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("没有可用的下载线路");
}

async function archiveResourceEntry(
  resource: Resource,
  name: string,
  apiContext: TargetContext,
  signal: AbortSignal,
  maxBytes: number,
  onDeltaBytes?: (delta: number) => void | Promise<void>,
  segmentConcurrency = 1,
  nonLastRouteTimeoutMs = ARCHIVE_NON_LAST_ROUTE_TIMEOUT_MS,
): Promise<ArchiveEntryItem> {
  const delivery = resource.delivery;
  if (delivery.kind === "file") {
    const orderedSources = availableSources(delivery.sources, apiContext.now);
    const candidates = buildArchiveRouteCandidates(orderedSources, apiContext);
    const data = await fetchArchiveFileWithFallback(
      candidates,
      signal,
      maxBytes,
      onDeltaBytes,
      nonLastRouteTimeoutMs,
    );
    return {
      filename: `${name}.${mediaExtension(resource.metadata, delivery, data.type)}`,
      data,
    };
  }
  if (delivery.kind === "hls" || delivery.kind === "segments") {
    const resolvedSegments = await declaredSegments(delivery, apiContext, signal);
    throwIfAborted(signal);
    return {
      filename: `${name}.${mediaExtension(resource.metadata, delivery)}`,
      data: await mergeSegments(resolvedSegments, {
        signal,
        maxBytes,
        maxBytesError: ARCHIVE_LIMIT_ERROR,
        onDeltaBytes,
        concurrency: segmentConcurrency,
        nonLastRouteTimeoutMs,
      }),
    };
  }
  throw new Error("该资源需要 DASH 处理，当前暂不支持");
}

export function assertArchiveKnownSizeLimit(
  targets: DownloadTarget[],
  apiContext: TargetContext,
  maxArchiveBytes: number,
): void {
  let upfrontKnown = 0;
  for (const snapTarget of targets) {
    if (snapTarget.kind === "file") {
      const primary = sourceAvailable(snapTarget.source, apiContext.now)
        ? snapTarget.source
        : snapTarget.variant.delivery.kind === "file"
          ? availableSources(snapTarget.variant.delivery.sources, apiContext.now)[0]
          : undefined;
      upfrontKnown += primary?.size_bytes || 0;
    } else if (snapTarget.kind === "pair" && snapTarget.variant.delivery.kind === "pair") {
      for (const res of snapTarget.variant.delivery.resources) {
        if (res.delivery.kind === "file") {
          upfrontKnown += resourceSource(res, apiContext)?.size_bytes || 0;
        }
      }
    }
    if (upfrontKnown > maxArchiveBytes) throw new Error(ARCHIVE_LIMIT_ERROR);
  }
}

/**
 * Stream a single `file` archive target directly from `fetch` response chunks into
 * a `StreamingStoreZipWriter` with rollback support on mid-stream route failure.
 * Used for large files (> 8 MiB) so full-file Blobs are never buffered in RAM.
 */
export async function streamArchiveFileToZipWriter(params: {
  target: Extract<DownloadTarget, { kind: "file"; variant: unknown }>;
  base: string;
  apiContext: TargetContext;
  signal: AbortSignal;
  maxArchiveBytes: number;
  currentBytes: number;
  zipWriter: StreamingStoreZipWriter;
  onBytesWritten?: (deltaBytes: number) => void;
  nonLastRouteTimeoutMs?: number;
}): Promise<{ totalBytes: number; entryCount: number }> {
  const {
    target,
    base,
    apiContext,
    signal,
    maxArchiveBytes,
    zipWriter,
    onBytesWritten,
    nonLastRouteTimeoutMs = ARCHIVE_NON_LAST_ROUTE_TIMEOUT_MS,
  } = params;
  throwIfAborted(signal);
  const remaining = maxArchiveBytes - params.currentBytes;
  if (remaining <= 0) {
    throw new Error(ARCHIVE_LIMIT_ERROR);
  }
  const delivery = target.variant.delivery;
  const available =
    delivery.kind === "file"
      ? availableSources(delivery.sources, apiContext.now)
      : availableSources([target.source], apiContext.now);
  const primary = sourceAvailable(target.source, apiContext.now)
    ? target.source
    : undefined;
  const orderedSources = primary
    ? [
        primary,
        ...available.filter(
          (candidate) =>
            candidate !== primary &&
            (primary.id === undefined || candidate.id !== primary.id),
        ),
      ]
    : available;
  const candidates = buildArchiveRouteCandidates(orderedSources, apiContext);
  if (!candidates.length) {
    throw new Error("资源没有可用来源，请重新解析");
  }

  let lastError: unknown;
  const hasMultipleRoutes = candidates.length > 1;
  for (let routeIdx = 0; routeIdx < candidates.length; routeIdx++) {
    throwIfAborted(signal);
    const candidate = candidates[routeIdx];
    if ((candidate.expectedSize || 0) > remaining) {
      throw new Error(ARCHIVE_LIMIT_ERROR);
    }
    const isLastRoute = routeIdx === candidates.length - 1;
    const routeMaxAttempts =
      hasMultipleRoutes && isLastRoute
        ? 1 + ARCHIVE_LAST_ROUTE_TRANSIENT_RETRIES
        : 1;
    for (let attempt = 0; attempt < routeMaxAttempts; attempt++) {
      throwIfAborted(signal);
      let entryOpened = false;
      let entryFinishing = false;
      let prevLoaded = 0;
      try {
        const streamed = await streamMediaToSink(candidate.url, {
          signal,
          ...(isLastRoute ? {} : { timeoutMs: nonLastRouteTimeoutMs }),
          expectedSize: candidate.expectedSize,
          maxBytes: remaining,
          maxBytesError: ARCHIVE_LIMIT_ERROR,
          onStart: async ({ contentType }) => {
            const ext = mediaExtension(
              target.variant.metadata,
              delivery.kind === "file" ? delivery : undefined,
              contentType,
            );
            await zipWriter.beginEntry(`${base}.${ext}`);
            entryOpened = true;
          },
          writeChunk: async (chunk) => {
            await zipWriter.writeChunk(chunk);
          },
          onChunk: (loaded) => {
            const delta = loaded - prevLoaded;
            if (delta > 0) {
              prevLoaded = loaded;
              onBytesWritten?.(delta);
            }
          },
        });
        entryFinishing = true;
        await zipWriter.finishEntry();
        const totalBytes = params.currentBytes + streamed.bytes;
        if (totalBytes > maxArchiveBytes) {
          throw new Error(ARCHIVE_LIMIT_ERROR);
        }
        return { totalBytes, entryCount: 1 };
      } catch (error) {
        let rollbackOk = !entryOpened;
        if (entryOpened && !entryFinishing) {
          try {
            await zipWriter.rollbackEntry();
            rollbackOk = true;
          } catch {
            rollbackOk = false;
          }
        }
        if (isAbortFailure(error, signal)) {
          if (signal.aborted) throw abortReason(signal);
          throw error;
        }
        if (
          (error instanceof Error && error.message === ARCHIVE_LIMIT_ERROR) ||
          error instanceof RangeError
        ) {
          throw error;
        }
        if (
          entryFinishing ||
          (entryOpened && (!zipWriter.supportsRollback || !rollbackOk))
        ) {
          // Without a confirmed clean rollback (or when finishEntry itself failed
          // after consuming the active entry), partial entry bytes cannot be safely
          // overwritten on the ZIP sink; fail closed immediately.
          throw error;
        }
        lastError = error;
        const canRetryLast =
          isLastRoute &&
          attempt + 1 < routeMaxAttempts &&
          !isNonRetryableRouteError(error);
        if (!canRetryLast) break;
        await waitRetryDelay(400 * (attempt + 1), signal);
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("没有可用的下载线路");
}

export async function collectArchiveTargetEntries(params: {
  itemId: string;
  target: Extract<DownloadTarget, { variant: unknown }>;
  base: string;
  apiContext: TargetContext;
  signal: AbortSignal;
  maxArchiveBytes: number;
  currentBytes: number;
  onDeltaBytes?: (delta: number) => void | Promise<void>;
  segmentConcurrency?: number;
  nonLastRouteTimeoutMs?: number;
}): Promise<{ entries: ArchiveEntryItem[]; totalBytes: number }> {
  const {
    itemId,
    target,
    base,
    apiContext,
    signal,
    maxArchiveBytes,
    onDeltaBytes,
    segmentConcurrency = 1,
    nonLastRouteTimeoutMs = ARCHIVE_NON_LAST_ROUTE_TIMEOUT_MS,
  } = params;
  throwIfAborted(signal);
  let archiveBytes = params.currentBytes;
  const entries: ArchiveEntryItem[] = [];
  const push = (entry: ArchiveEntryItem) => {
    archiveBytes += entry.data instanceof Blob ? entry.data.size : entry.data.byteLength;
    if (archiveBytes > maxArchiveBytes) throw new Error(ARCHIVE_LIMIT_ERROR);
    entries.push(entry);
  };
  const delivery = target.variant.delivery;
  if (target.kind === "file") {
    const remaining = maxArchiveBytes - archiveBytes;
    if (remaining <= 0) {
      throw new Error(ARCHIVE_LIMIT_ERROR);
    }
    const available =
      delivery.kind === "file"
        ? availableSources(delivery.sources, apiContext.now)
        : availableSources([target.source], apiContext.now);
    const primary = sourceAvailable(target.source, apiContext.now)
      ? target.source
      : undefined;
    const orderedSources = primary
      ? [
          primary,
          ...available.filter(
            (candidate) =>
              candidate !== primary &&
              (primary.id === undefined || candidate.id !== primary.id),
          ),
        ]
      : available;
    const candidates = buildArchiveRouteCandidates(orderedSources, apiContext);
    const data = await fetchArchiveFileWithFallback(
      candidates,
      signal,
      remaining,
      onDeltaBytes,
      nonLastRouteTimeoutMs,
    );
    push({
      filename: `${base}.${mediaExtension(target.variant.metadata, delivery.kind === "file" ? delivery : undefined, data.type)}`,
      data,
    });
  } else if (delivery.kind === "pair") {
    for (const resource of delivery.resources) {
      const remaining = maxArchiveBytes - archiveBytes;
      if (remaining <= 0) throw new Error(ARCHIVE_LIMIT_ERROR);
      push(
        await archiveResourceEntry(
          resource,
          `${base}_${resource.role}`,
          apiContext,
          signal,
          remaining,
          onDeltaBytes,
          segmentConcurrency,
          nonLastRouteTimeoutMs,
        ),
      );
    }
  } else if (delivery.kind !== "mux") {
    const remaining = maxArchiveBytes - archiveBytes;
    if (remaining <= 0) throw new Error(ARCHIVE_LIMIT_ERROR);
    push(
      await archiveResourceEntry(
        { id: itemId, role: "media", metadata: target.variant.metadata, delivery },
        base,
        apiContext,
        signal,
        remaining,
        onDeltaBytes,
        segmentConcurrency,
        nonLastRouteTimeoutMs,
      ),
    );
  } else {
    throw new Error("音视频合并尚未支持");
  }
  return { entries, totalBytes: archiveBytes };
}
