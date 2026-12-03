import {
  extractUrlClen,
  isValidGooglevideoPlaybackUrl,
} from "../utils/youtubeHelperCore";
import {
  runDashMuxToOpfs,
  type DashMuxOpfsSink,
  type DashMuxOutputContainer,
  type DashMuxTrackFetchParams,
  type DashMuxTrackFetchResult,
} from "./dashMuxEngine";
import {
  ExtensionDownloadError,
  assertWhitelistedUrl,
  isAbortLikeError,
  parseContentRangeHeader,
  streamResponseBodyToWriter,
  throwIfAborted,
  whitelistedFetch,
  type OpfsSinkLike,
  type OpfsStorageLike,
} from "./opfsStreamTransfer";
import type { OffscreenDownloadSpec } from "./protocol";
import type { YouTubeExtensionBridge } from "./youtubeExtensionBridge";

/**
 * Required OPFS headroom multiplier for two-phase YouTube muxing:
 * video track + audio track + final muxed output peak at ~2.0x input size,
 * plus 0.2x safety headroom for container overhead and concurrent writes.
 */
export const YOUTUBE_TWO_PHASE_OPFS_QUOTA_FACTOR = 2.2;
export const YOUTUBE_UNKNOWN_SIZE_OPFS_QUOTA_FLOOR_BYTES = 64 * 1024 * 1024;
export const DEFAULT_YOUTUBE_OPFS_VIDEO_CHUNK_BYTES = 8 * 1024 * 1024;
export const DEFAULT_YOUTUBE_OPFS_AUDIO_CHUNK_BYTES = 4 * 1024 * 1024;
export const DEFAULT_YOUTUBE_OPFS_VIDEO_CONCURRENCY = 4;
export const DEFAULT_YOUTUBE_OPFS_AUDIO_CONCURRENCY = 2;
export const MAX_YOUTUBE_TOTAL_TRACK_CONCURRENCY = 6;
export const YOUTUBE_OPFS_WRITE_COALESCE_BYTES = 256 * 1024;
export const DEFAULT_YOUTUBE_OPFS_MAX_CHUNK_RETRIES = 3;
export const DEFAULT_YOUTUBE_OPFS_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_YOUTUBE_OPFS_CHUNK_TIMEOUT_MS = 60_000;
export const YOUTUBE_PULL_FALLBACK_DOWNLOAD_STATUS =
  "正在下载音视频流（省空间模式）...";

let youtubeOpfsRnCounter = 0;

export interface YouTubeMuxTuningConfig {
  chunkSize?: number;
  audioChunkSize?: number;
  initialChunkSize?: number;
  progressThrottleMs?: number;
  videoConcurrency?: number;
  audioConcurrency?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  chunkTimeoutMs?: number;
  maxBufferBytes?: number;
}

export interface YouTubeMuxProgressReporter {
  (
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
    force?: boolean,
  ): void;
}

export type YouTubeMuxExecutionMode =
  | "two_phase_opfs"
  | "pull_stream_fallback";

export interface TwoPhaseOpfsEligibilityResult {
  eligible: boolean;
  reason?: string;
  availableBytes?: number;
  requiredBytes?: number;
}

class YouTubeTwoPhaseFallbackSignal extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Fallback to 1x pull-streaming (${reason})`);
    this.name = "YouTubeTwoPhaseFallbackSignal";
    this.reason = reason;
  }
}

function positiveSafeInt(raw: unknown): number {
  const n = typeof raw === "string" ? Number(raw.trim()) : Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function getHtmlErrorContentType(headers: Headers | null | undefined): string {
  const raw = headers?.get?.("Content-Type");
  if (typeof raw !== "string" || !raw.trim()) return "";
  const mime = raw.split(";")[0].trim().toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml") {
    return mime;
  }
  return "";
}

function isQuotaExceededDomError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown };
  return (
    e.name === "QuotaExceededError" ||
    e.code === "OPFS_QUOTA_EXCEEDED" ||
    e.code === 22
  );
}

/**
 * Resolves bounded `(videoConcurrency, audioConcurrency)` for two-phase YouTube
 * OPFS downloads while strictly honoring Chrome's 6-connection per-origin limit.
 */
export function resolveYouTubeOpfsTrackConcurrency(
  config?: YouTubeMuxTuningConfig,
): { videoConcurrency: number; audioConcurrency: number } {
  const rawVideo =
    positiveSafeInt(config?.videoConcurrency) ||
    DEFAULT_YOUTUBE_OPFS_VIDEO_CONCURRENCY;
  const rawAudio =
    positiveSafeInt(config?.audioConcurrency) ||
    DEFAULT_YOUTUBE_OPFS_AUDIO_CONCURRENCY;

  const audioConcurrency = Math.max(
    1,
    Math.min(MAX_YOUTUBE_TOTAL_TRACK_CONCURRENCY - 1, rawAudio),
  );
  const videoConcurrency = Math.max(
    1,
    Math.min(MAX_YOUTUBE_TOTAL_TRACK_CONCURRENCY - audioConcurrency, rawVideo),
  );
  return { videoConcurrency, audioConcurrency };
}

export function extractGooglevideoMetSeconds(rawUrl: string): number {
  try {
    const u = new URL(rawUrl);
    const metRaw = (u.searchParams.get("met") || "").split(",")[0];
    const n = Number(metRaw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(
        new ExtensionDownloadError("已取消", {
          code: "USER_CANCELLED",
          cancelled: true,
        }),
      );
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new ExtensionDownloadError("已取消", {
          code: "USER_CANCELLED",
          cancelled: true,
        }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function assertStrictGooglevideoUrl(
  rawUrl: string,
  spec: OffscreenDownloadSpec,
  isRedirect = false,
): void {
  if (!isValidGooglevideoPlaybackUrl(rawUrl)) {
    throw new ExtensionDownloadError(
      isRedirect
        ? "媒体重定向地址不在允许的 *.googlevideo.com/videoplayback 范围内"
        : "拒绝合流：仅允许 https://*.googlevideo.com/videoplayback 地址",
      {
        code: isRedirect ? "DISALLOWED_REDIRECT" : "INVALID_MEDIA_URL",
        fallbackUrl: rawUrl,
      },
    );
  }
  assertWhitelistedUrl(rawUrl, spec);
}

/**
 * Prechecks whether the browser supports OPFS and has >= `2.2 × expectedTotalBytes`
 * available quota (or the 64 MiB floor when sizes are unknown upfront).
 * Never throws on insufficient quota — returns `{ eligible: false }` so callers
 * can seamlessly fall back to the 1x pull-streaming engine.
 */
export async function checkYouTubeTwoPhaseOpfsEligibility(params: {
  opfsStorage: OpfsStorageLike | StorageManager | null | undefined;
  expectedTotalBytes: number;
  signal: AbortSignal;
}): Promise<TwoPhaseOpfsEligibilityResult> {
  const { opfsStorage, expectedTotalBytes, signal } = params;
  throwIfAborted(signal);

  if (!opfsStorage || typeof opfsStorage.getDirectory !== "function") {
    return { eligible: false, reason: "opfs_unavailable" };
  }

  const requiredBytes =
    Number.isFinite(expectedTotalBytes) && expectedTotalBytes > 0
      ? Math.ceil(expectedTotalBytes * YOUTUBE_TWO_PHASE_OPFS_QUOTA_FACTOR)
      : YOUTUBE_UNKNOWN_SIZE_OPFS_QUOTA_FLOOR_BYTES;

  if (typeof opfsStorage.estimate !== "function") {
    return { eligible: true, requiredBytes };
  }

  let est: { quota?: number; usage?: number } | null | undefined;
  try {
    est = await opfsStorage.estimate();
  } catch {
    throwIfAborted(signal);
    return { eligible: false, reason: "estimate_failed", requiredBytes };
  }
  throwIfAborted(signal);

  const quota = est?.quota;
  if (typeof quota !== "number" || !Number.isFinite(quota) || quota <= 0) {
    return { eligible: false, reason: "quota_unknown", requiredBytes };
  }
  const rawUsage = est?.usage;
  const usage =
    typeof rawUsage === "number" && Number.isFinite(rawUsage) && rawUsage > 0
      ? rawUsage
      : 0;
  const availableBytes = Math.max(0, quota - usage);
  if (availableBytes < requiredBytes) {
    return {
      eligible: false,
      reason: "quota_below_2_2x",
      availableBytes,
      requiredBytes,
    };
  }
  return { eligible: true, availableBytes, requiredBytes };
}

async function checkRemainingOpfsHeadroom(
  opfsStorage: OpfsStorageLike | StorageManager | null | undefined,
  requiredRemainingBytes: number,
  signal: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  if (
    !opfsStorage ||
    typeof opfsStorage.estimate !== "function" ||
    !Number.isFinite(requiredRemainingBytes) ||
    requiredRemainingBytes <= 0
  ) {
    return true;
  }
  let est: { quota?: number; usage?: number } | null | undefined;
  try {
    est = await opfsStorage.estimate();
  } catch {
    throwIfAborted(signal);
    return true;
  }
  throwIfAborted(signal);
  const quota = est?.quota;
  if (typeof quota !== "number" || !Number.isFinite(quota) || quota <= 0) {
    return true;
  }
  const rawUsage = est?.usage;
  const usage =
    typeof rawUsage === "number" && Number.isFinite(rawUsage) && rawUsage > 0
      ? rawUsage
      : 0;
  const available = Math.max(0, quota - usage);
  return available >= requiredRemainingBytes;
}

export interface FetchYouTubeTrackToOpfsParams {
  taskId: string;
  spec: OffscreenDownloadSpec;
  trackParams: DashMuxTrackFetchParams;
  fetchFn: typeof fetch;
  openOpfsSink: (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ) => Promise<OpfsSinkLike>;
  chunkSizeBytes: number;
  concurrency: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  chunkTimeoutMs?: number;
  nowFn?: () => number;
}

function mergeByteParts(parts: Uint8Array[], totalLen: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const merged = new Uint8Array(totalLen);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.byteLength;
  }
  return merged;
}

/**
 * Downloads a single YouTube adaptive track (`googlevideo.com/videoplayback`)
 * using `?range=start-end&rn=N` into an isolated OPFS temp file with:
 * - Strict `*.googlevideo.com/videoplayback` & whitelist enforcement on initial + 302 URLs,
 * - Sticky 302 `adoptFinalUrl`,
 * - `4.5s` `met` media-node readiness gate,
 * - Bounded concurrent chunk workers (4 video / 2 audio <= 6 Chrome per-origin limit),
 * - Streaming direct-to-OPFS `writeAt` with 256 KiB write coalescing (zero 8 MiB RAM double-copy),
 * - Mid-chunk cursor resumption on transient errors and `MEDIA_URL_EXPIRED` tagging on 403/410.
 */
export async function fetchYouTubeTrackToOpfs(
  params: FetchYouTubeTrackToOpfsParams,
): Promise<DashMuxTrackFetchResult> {
  const {
    taskId,
    spec,
    trackParams,
    fetchFn,
    openOpfsSink,
    chunkSizeBytes,
    concurrency,
    maxRetries = DEFAULT_YOUTUBE_OPFS_MAX_CHUNK_RETRIES,
    retryBaseDelayMs = DEFAULT_YOUTUBE_OPFS_RETRY_BASE_DELAY_MS,
    chunkTimeoutMs = DEFAULT_YOUTUBE_OPFS_CHUNK_TIMEOUT_MS,
    nowFn = () => Date.now(),
  } = params;
  const {
    role,
    routes,
    estimatedSize,
    signal,
    onProgress,
    onStatusNote,
  } = trackParams;

  throwIfAborted(signal);
  const initialUrl = routes[0]?.trim() || "";
  assertStrictGooglevideoUrl(initialUrl, spec, false);

  const trackLabel = role === "video" ? "YouTube 视频轨" : "YouTube 音频轨";
  const trackTag = role === "video" ? "yt-v" : "yt-a";
  const outputContainer = spec.youtubeMux?.outputContainer ?? "mp4";
  const trackMime =
    outputContainer === "webm"
      ? role === "video"
        ? "video/webm"
        : "audio/webm"
      : role === "video"
        ? "video/mp4"
        : "audio/mp4";

  let activeBaseUrl = initialUrl;
  let metGateCleared = false;

  const ensureMetGate = async (): Promise<void> => {
    if (metGateCleared) return;
    const metSec = extractGooglevideoMetSeconds(activeBaseUrl);
    if (metSec <= 0) {
      metGateCleared = true;
      return;
    }
    const waitMs = Math.ceil((metSec + 4.5) * 1000 - nowFn());
    if (waitMs > 0 && waitMs <= 15_000) {
      if (waitMs > 300) {
        const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
        onStatusNote?.(`等待媒体节点就绪（约 ${waitSec} 秒）…`);
      }
      try {
        await abortableSleep(waitMs, signal);
      } finally {
        if (waitMs > 300) {
          onStatusNote?.("");
        }
      }
    }
    metGateCleared = true;
  };

  const adoptFinalUrl = (finalUrl: string | undefined): void => {
    if (typeof finalUrl !== "string" || !finalUrl.trim()) return;
    const trimmed = finalUrl.trim();
    assertStrictGooglevideoUrl(trimmed, spec, true);
    const fu = new URL(trimmed);
    fu.searchParams.delete("range");
    fu.searchParams.delete("rn");
    activeBaseUrl = fu.toString();
  };

  let totalSize =
    positiveSafeInt(estimatedSize) || extractUrlClen(activeBaseUrl);

  await ensureMetGate();
  throwIfAborted(signal);

  if (totalSize <= 0) {
    const probeUrl = new URL(activeBaseUrl);
    probeUrl.searchParams.set("range", "0-0");
    probeUrl.searchParams.set("rn", String(++youtubeOpfsRnCounter));
    const probeResp = await whitelistedFetch(
      fetchFn,
      probeUrl.toString(),
      spec,
      { method: "GET" },
      signal,
      { stallTimeoutMs: Math.min(20_000, chunkTimeoutMs) },
    );
    void probeResp.body?.cancel?.().catch(() => {});
    if (probeResp.url) {
      adoptFinalUrl(probeResp.url);
    }
    if (probeResp.status === 403 || probeResp.status === 410) {
      throw new ExtensionDownloadError(
        `${trackLabel}签名链接已过期（HTTP ${probeResp.status}）`,
        { code: "MEDIA_URL_EXPIRED", httpStatus: probeResp.status },
      );
    }
    if (probeResp.status !== 200 && probeResp.status !== 206) {
      throw new ExtensionDownloadError(
        `无法获取${trackLabel}总字节数（HTTP ${probeResp.status}）`,
        { code: "MUX_SIZE_UNKNOWN", httpStatus: probeResp.status },
      );
    }
    const probeHtmlType = getHtmlErrorContentType(probeResp.headers);
    if (probeHtmlType) {
      throw new ExtensionDownloadError(
        `${trackLabel}探测返回非媒体页面（${probeHtmlType}）`,
        { code: "MUX_INVALID_CONTENT_TYPE", httpStatus: probeResp.status },
      );
    }
    const crHeader = probeResp.headers?.get?.("Content-Range")?.trim() || "";
    let parsedSize = 0;
    if (probeResp.status === 206 || crHeader !== "") {
      const parsedProbeRange = parseContentRangeHeader(crHeader);
      if (
        !parsedProbeRange ||
        parsedProbeRange.start !== 0 ||
        parsedProbeRange.end !== 0
      ) {
        throw new ExtensionDownloadError(
          `${trackLabel}探测响应字节区间校验失败（${crHeader || "缺失 Content-Range"}）`,
          { code: "MUX_CONTENT_RANGE_MISMATCH", httpStatus: probeResp.status },
        );
      }
      parsedSize = parsedProbeRange.total;
    } else {
      parsedSize = extractUrlClen(probeResp.url || activeBaseUrl);
    }
    if (!Number.isSafeInteger(parsedSize) || parsedSize <= 0) {
      throw new ExtensionDownloadError(
        `无法获取${trackLabel}总字节数（HTTP ${probeResp.status}）`,
        { code: "MUX_SIZE_UNKNOWN", httpStatus: probeResp.status },
      );
    }
    totalSize = parsedSize;
  }

  // Emit exact total early so `runDashMuxToOpfs.onTracksTotalResolved` can
  // validate OPFS quota before downloading hundreds of megabytes.
  onProgress({ loaded: 0, total: totalSize, totalIsExact: true });
  throwIfAborted(signal);

  const sink = await openOpfsSink(taskId, trackMime, trackTag);
  const sinkHasWriteAt = typeof sink.writeAt === "function";
  const effectiveChunkSize = Math.max(
    1,
    positiveSafeInt(chunkSizeBytes) || DEFAULT_YOUTUBE_OPFS_VIDEO_CHUNK_BYTES,
  );
  const effectiveConcurrency = sinkHasWriteAt
    ? Math.max(1, positiveSafeInt(concurrency) || 1)
    : 1;

  const chunks: Array<{ index: number; start: number; end: number }> = [];
  for (let offset = 0, idx = 0; offset < totalSize; idx++) {
    const end = Math.min(totalSize - 1, offset + effectiveChunkSize - 1);
    chunks.push({ index: idx, start: offset, end });
    offset = end + 1;
  }

  let committedTrackBytes = 0;
  let highWaterLoaded = 0;
  const inFlightUnflushed = new Map<number, number>();
  let sinkWriteFailed = false;

  const emitTrackProgress = () => {
    if (signal.aborted) return;
    let unflushed = 0;
    for (const v of inFlightUnflushed.values()) {
      unflushed += v;
    }
    const rawLoaded = Math.min(totalSize, committedTrackBytes + unflushed);
    if (rawLoaded > highWaterLoaded) {
      highWaterLoaded = rawLoaded;
      onProgress({
        loaded: highWaterLoaded,
        total: totalSize,
        totalIsExact: true,
      });
    }
  };

  const downloadChunk = async (
    chunk: { index: number; start: number; end: number },
    poolSignal: AbortSignal,
  ): Promise<void> => {
    let committedCursor = chunk.start;
    let lastErr: unknown = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      throwIfAborted(poolSignal);
      inFlightUnflushed.delete(chunk.index);
      if (attempt > 0) {
        await abortableSleep(
          retryBaseDelayMs * Math.pow(2, attempt - 1),
          poolSignal,
        );
      }

      const reqUrlObj = new URL(activeBaseUrl);
      reqUrlObj.searchParams.set("range", `${committedCursor}-${chunk.end}`);
      reqUrlObj.searchParams.set("rn", String(++youtubeOpfsRnCounter));
      const reqUrl = reqUrlObj.toString();
      assertStrictGooglevideoUrl(reqUrl, spec, false);

      const remainingLen = chunk.end - committedCursor + 1;
      const pendingParts: Uint8Array[] = [];
      let pendingBytes = 0;

      const flushPending = async (): Promise<void> => {
        if (pendingBytes <= 0) return;
        const batch = mergeByteParts(pendingParts, pendingBytes);
        const writePos = committedCursor;
        pendingParts.length = 0;
        pendingBytes = 0;
        try {
          if (sinkHasWriteAt) {
            await sink.writeAt!(writePos, batch);
          } else {
            await sink.write(batch);
          }
        } catch (writeErr) {
          sinkWriteFailed = true;
          throw writeErr;
        }
        committedCursor += batch.byteLength;
        committedTrackBytes += batch.byteLength;
        inFlightUnflushed.set(chunk.index, 0);
        emitTrackProgress();
      };

      try {
        const resp = await whitelistedFetch(
          fetchFn,
          reqUrl,
          spec,
          { method: "GET" },
          poolSignal,
          { stallTimeoutMs: chunkTimeoutMs },
        );

        if (resp.url && resp.url !== reqUrl) {
          adoptFinalUrl(resp.url);
        }

        if (resp.status !== 200 && resp.status !== 206) {
          void resp.body?.cancel?.().catch(() => {});
          const expired = resp.status === 403 || resp.status === 410;
          lastErr = new ExtensionDownloadError(
            expired
              ? `${trackLabel}签名链接已过期（HTTP ${resp.status}）`
              : `${trackLabel}分块 #${chunk.index} 请求失败（HTTP ${resp.status}）`,
            {
              code: expired ? "MEDIA_URL_EXPIRED" : "MUX_CHUNK_HTTP_ERROR",
              httpStatus: resp.status,
            },
          );
          if (expired || attempt === maxRetries) throw lastErr;
          continue;
        }

        const htmlContentType = getHtmlErrorContentType(resp.headers);
        if (htmlContentType) {
          void resp.body?.cancel?.().catch(() => {});
          throw new ExtensionDownloadError(
            `${trackLabel}分块 #${chunk.index} 返回非媒体页面（${htmlContentType}）`,
            {
              code: "MUX_INVALID_CONTENT_TYPE",
              httpStatus: resp.status,
            },
          );
        }

        // Preserve Googlevideo's normal `?range=` `200 OK` response without `Content-Range`,
        // but strictly verify start/end/total whenever `206` or `Content-Range` is present.
        const rawContentRange = resp.headers?.get?.("Content-Range")?.trim() || "";
        if (resp.status === 206 || rawContentRange !== "") {
          const parsedRange = parseContentRangeHeader(rawContentRange);
          if (
            !parsedRange ||
            parsedRange.start !== committedCursor ||
            parsedRange.end !== chunk.end ||
            parsedRange.total !== totalSize
          ) {
            void resp.body?.cancel?.().catch(() => {});
            throw new ExtensionDownloadError(
              `${trackLabel}分块 #${chunk.index} 响应字节区间校验失败（预期 ${committedCursor}-${chunk.end}/${totalSize}，实际 ${rawContentRange || "缺失 Content-Range"}）`,
              {
                code: "MUX_CONTENT_RANGE_MISMATCH",
                httpStatus: resp.status,
              },
            );
          }
        }

        await streamResponseBodyToWriter({
          response: resp,
          expectedBytes: remainingLen,
          signal: poolSignal,
          stallTimeoutMs: chunkTimeoutMs,
          onSinkWriteError: () => {
            sinkWriteFailed = true;
          },
          write: async (buf) => {
            throwIfAborted(poolSignal);
            pendingParts.push(buf);
            pendingBytes += buf.byteLength;
            inFlightUnflushed.set(chunk.index, pendingBytes);
            emitTrackProgress();
            if (pendingBytes >= YOUTUBE_OPFS_WRITE_COALESCE_BYTES) {
              await flushPending();
            }
          },
        });

        await flushPending();
        inFlightUnflushed.delete(chunk.index);

        if (committedCursor !== chunk.end + 1) {
          lastErr = new ExtensionDownloadError(
            `${trackLabel}分块 #${chunk.index} 字节不完整（已写 ${committedCursor - chunk.start}，预期 ${chunk.end - chunk.start + 1}）`,
            { code: "MUX_CHUNK_TRUNCATED" },
          );
          if (attempt === maxRetries) throw lastErr;
          continue;
        }
        return;
      } catch (err) {
        inFlightUnflushed.delete(chunk.index);
        if (
          isAbortLikeError(err, poolSignal) ||
          isAbortLikeError(err, signal) ||
          sinkWriteFailed ||
          (err instanceof ExtensionDownloadError &&
            (err.code === "INVALID_MEDIA_URL" ||
              err.code === "DISALLOWED_REDIRECT" ||
              err.code === "UNWHITELISTED_CDN" ||
              err.code === "MEDIA_URL_EXPIRED" ||
              err.code === "MUX_INVALID_CONTENT_TYPE" ||
              err.code === "MUX_CONTENT_RANGE_MISMATCH"))
        ) {
          throw err;
        }
        lastErr = err;
        if (attempt === maxRetries) throw err;
      }
    }

    throw (
      lastErr ??
      new ExtensionDownloadError(`${trackLabel}分块 #${chunk.index} 重试耗尽`)
    );
  };

  const poolAbort = new AbortController();
  const onParentAbort = () => {
    if (!poolAbort.signal.aborted) {
      poolAbort.abort(signal.reason);
    }
  };
  if (signal.aborted) {
    poolAbort.abort(signal.reason);
  } else {
    signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let nextIdx = 0;
  let fatalError: unknown = null;

  const runWorker = async (): Promise<void> => {
    for (;;) {
      if (poolAbort.signal.aborted || signal.aborted || fatalError !== null) {
        return;
      }
      const myIdx = nextIdx;
      if (myIdx >= chunks.length) {
        return;
      }
      nextIdx += 1;
      try {
        await downloadChunk(chunks[myIdx], poolAbort.signal);
      } catch (err) {
        if (
          fatalError === null ||
          (err instanceof ExtensionDownloadError &&
            err.code === "MEDIA_URL_EXPIRED") ||
          (!signal.aborted && isAbortLikeError(fatalError, poolAbort.signal))
        ) {
          fatalError = err;
        }
        if (!poolAbort.signal.aborted) {
          poolAbort.abort();
        }
        return;
      }
    }
  };

  try {
    const workerCount = Math.min(effectiveConcurrency, chunks.length);
    const workers: Array<Promise<void>> = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(runWorker());
    }
    await Promise.allSettled(workers);
    signal.removeEventListener("abort", onParentAbort);

    throwIfAborted(signal);
    if (fatalError !== null) {
      throw fatalError;
    }
    if (committedTrackBytes !== totalSize) {
      throw new ExtensionDownloadError(
        `${trackLabel}下载字节数不完整（${committedTrackBytes} / ${totalSize}）`,
        { code: "STREAM_TRUNCATED" },
      );
    }

    const blob = await sink.closeAndGetBlob();
    throwIfAborted(signal);
    return {
      blob,
      sink: sink as DashMuxOpfsSink,
      byteLength: committedTrackBytes,
    };
  } catch (err) {
    signal.removeEventListener("abort", onParentAbort);
    await sink.cleanup(err);
    throw err;
  }
}

export interface ExecuteYouTubeMuxParams {
  taskId: string;
  spec: OffscreenDownloadSpec;
  signal: AbortSignal;
  fetchFn: typeof fetch;
  opfsStorage: OpfsStorageLike | StorageManager | null | undefined;
  openOpfsSink: (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ) => Promise<OpfsSinkLike>;
  reportProgress: YouTubeMuxProgressReporter;
  handoffSinkAndWaitRelease: (params: {
    taskId: string;
    spec: OffscreenDownloadSpec;
    sink: OpfsSinkLike;
    signal: AbortSignal;
    reportProgress: YouTubeMuxProgressReporter;
  }) => Promise<void>;
  youtubeBridge: YouTubeExtensionBridge;
  mediabunnyMod?: Record<string, unknown> | null;
  youtubeMuxConfig?: YouTubeMuxTuningConfig;
  stallTimeoutMs?: number;
  nowFn?: () => number;
  onEnterTask?: () => void;
  onExitTask?: () => void;
  onExecutionModeSelected?: (
    mode: YouTubeMuxExecutionMode,
    reason?: string,
  ) => void;
}

/**
 * Adaptive hybrid executor for `spec.kind === "youtube_mux"`:
 * 1. Primary path (when OPFS is available and quota >= 2.2x total input size):
 *    Unified two-phase OPFS pipeline (`runDashMuxToOpfs` + `fetchYouTubeTrackToOpfs`)
 *    with 8 MiB x 4 video / 4 MiB x 2 audio concurrent direct-to-OPFS streaming
 *    (0% duplicate requests, full MP4 & WebM support, Phase 1 `downloading` with
 *    honest ETA -> Phase 2 `muxing` -> Phase 3 `saving`).
 * 2. Automatic low-quota / no-OPFS fallback:
 *    Seamlessly falls back to `youtubeBridge.downloadMux` (hardened 1x OPFS /
 *    `showSaveFilePicker` / memory pull-streaming with 64 MiB cache & fixed
 *    prefetch protection) without failing on 2.2x quota checks.
 */
export async function executeYouTubeMux(
  params: ExecuteYouTubeMuxParams,
): Promise<void> {
  const {
    taskId,
    spec,
    signal,
    fetchFn,
    opfsStorage,
    openOpfsSink,
    reportProgress,
    handoffSinkAndWaitRelease,
    youtubeBridge,
    mediabunnyMod,
    youtubeMuxConfig,
    stallTimeoutMs,
    nowFn,
    onEnterTask,
    onExitTask,
    onExecutionModeSelected,
  } = params;

  const mux = spec.youtubeMux;
  if (!mux || !mux.videoUrl?.trim() || !mux.audioUrl?.trim()) {
    throw new ExtensionDownloadError("缺少 YouTube 音视频合流参数");
  }
  const outputContainer: DashMuxOutputContainer = mux.outputContainer;
  if (outputContainer !== "mp4" && outputContainer !== "webm") {
    throw new ExtensionDownloadError(
      `不支持的 YouTube 合流输出容器：${String(outputContainer)}`,
      { code: "UNSUPPORTED_CONTAINER" },
    );
  }

  assertStrictGooglevideoUrl(mux.videoUrl.trim(), spec, false);
  assertStrictGooglevideoUrl(mux.audioUrl.trim(), spec, false);

  const runPullStreamFallback = async (
    reason: string,
    resetBeforeFallback: boolean,
  ): Promise<void> => {
    onExecutionModeSelected?.("pull_stream_fallback", reason);
    if (resetBeforeFallback) {
      reportProgress(
        {
          status: "downloading",
          statusText: YOUTUBE_PULL_FALLBACK_DOWNLOAD_STATUS,
          loaded: 0,
          total:
            (positiveSafeInt(mux.videoSize) || extractUrlClen(mux.videoUrl)) +
            (positiveSafeInt(mux.audioSize) || extractUrlClen(mux.audioUrl)),
          percent: 0,
          allowReset: true,
          resetSpeed: true,
        },
        true,
      );
    }

    await youtubeBridge.downloadMux({
      taskId,
      videoUrl: mux.videoUrl.trim(),
      audioUrl: mux.audioUrl.trim(),
      videoSize: mux.videoSize,
      audioSize: mux.audioSize,
      filename: spec.filename,
      outputContainer,
      signal,
      onProgress(detail) {
        const phase = detail.phase;
        if (phase === "saving") {
          reportProgress(
            {
              status: "saving",
              statusText: detail.statusText || "正在交接浏览器落盘...",
              loaded: detail.loaded,
              total: detail.total,
              totalIsExact: detail.totalIsExact ?? detail.total > 0,
              percent: Math.max(99, detail.percent),
              speed: 0,
            },
            true,
          );
          return;
        }
        if (phase === "muxing") {
          reportProgress(
            {
              status: "muxing",
              statusText: detail.statusText || "无损合流收尾中...",
              loaded: detail.loaded,
              total: detail.total,
              totalIsExact: detail.totalIsExact ?? detail.total > 0,
              percent: Math.max(95, detail.percent),
              speed: 0,
            },
            true,
          );
          return;
        }
        reportProgress(
          {
            status: "downloading",
            statusText:
              detail.statusText || YOUTUBE_PULL_FALLBACK_DOWNLOAD_STATUS,
            loaded: detail.loaded,
            total: detail.total,
            ...(detail.totalIsExact !== undefined
              ? { totalIsExact: detail.totalIsExact }
              : {}),
            percent: detail.percent,
          },
          Boolean(detail.statusText),
        );
      },
    });
  };

  const estVideo =
    positiveSafeInt(mux.videoSize) || extractUrlClen(mux.videoUrl);
  const estAudio =
    positiveSafeInt(mux.audioSize) || extractUrlClen(mux.audioUrl);
  const expectedTotalBytes =
    estVideo > 0 && estAudio > 0
      ? estVideo + estAudio
      : positiveSafeInt(spec.sizeBytes);

  onEnterTask?.();
  try {
    const eligibility = await checkYouTubeTwoPhaseOpfsEligibility({
      opfsStorage,
      expectedTotalBytes,
      signal,
    });

    if (!eligibility.eligible) {
      await runPullStreamFallback(
        eligibility.reason || "quota_below_2_2x",
        false,
      );
      return;
    }

    const { videoConcurrency, audioConcurrency } =
      resolveYouTubeOpfsTrackConcurrency(youtubeMuxConfig);
    const configuredVideoChunk = positiveSafeInt(youtubeMuxConfig?.chunkSize);
    const videoChunkSize =
      configuredVideoChunk || DEFAULT_YOUTUBE_OPFS_VIDEO_CHUNK_BYTES;
    const audioChunkSize =
      positiveSafeInt(youtubeMuxConfig?.audioChunkSize) ||
      (configuredVideoChunk
        ? Math.min(configuredVideoChunk, DEFAULT_YOUTUBE_OPFS_AUDIO_CHUNK_BYTES)
        : DEFAULT_YOUTUBE_OPFS_AUDIO_CHUNK_BYTES);
    const maxRetries =
      typeof youtubeMuxConfig?.maxRetries === "number" &&
      Number.isInteger(youtubeMuxConfig.maxRetries) &&
      youtubeMuxConfig.maxRetries >= 0
        ? youtubeMuxConfig.maxRetries
        : DEFAULT_YOUTUBE_OPFS_MAX_CHUNK_RETRIES;
    const retryBaseDelayMs =
      typeof youtubeMuxConfig?.retryBaseDelayMs === "number" &&
      Number.isFinite(youtubeMuxConfig.retryBaseDelayMs) &&
      youtubeMuxConfig.retryBaseDelayMs >= 0
        ? youtubeMuxConfig.retryBaseDelayMs
        : DEFAULT_YOUTUBE_OPFS_RETRY_BASE_DELAY_MS;
    const chunkTimeoutMs =
      positiveSafeInt(youtubeMuxConfig?.chunkTimeoutMs) ||
      positiveSafeInt(stallTimeoutMs) ||
      DEFAULT_YOUTUBE_OPFS_CHUNK_TIMEOUT_MS;

    onExecutionModeSelected?.("two_phase_opfs");

    try {
      const outputSink = await runDashMuxToOpfs({
        taskId,
        spec: {
          videoRoutes: [mux.videoUrl.trim()],
          audioRoutes: [mux.audioUrl.trim()],
          videoSize: estVideo || undefined,
          audioSize: estAudio || undefined,
          outputContainer,
        },
        fetchTrackToOpfs: (trackParams) =>
          fetchYouTubeTrackToOpfs({
            taskId,
            spec,
            trackParams,
            fetchFn,
            openOpfsSink,
            chunkSizeBytes:
              trackParams.role === "video" ? videoChunkSize : audioChunkSize,
            concurrency:
              trackParams.role === "video"
                ? videoConcurrency
                : audioConcurrency,
            maxRetries,
            retryBaseDelayMs,
            chunkTimeoutMs,
            nowFn,
          }),
        openOpfsSink: openOpfsSink as (
          tid: string,
          mimeType?: string,
          tag?: string,
        ) => Promise<DashMuxOpfsSink>,
        onTracksTotalResolved: async ({
          totalInputBytes,
          alreadyLoadedBytes,
        }) => {
          const remainingNeeded = Math.max(
            Math.ceil(totalInputBytes * 1.1),
            Math.ceil(totalInputBytes * YOUTUBE_TWO_PHASE_OPFS_QUOTA_FACTOR) -
              Math.max(0, alreadyLoadedBytes),
          );
          const ok = await checkRemainingOpfsHeadroom(
            opfsStorage,
            remainingNeeded,
            signal,
          );
          if (!ok) {
            throw new YouTubeTwoPhaseFallbackSignal("midflight_quota_below_2_2x");
          }
        },
        beforeOpenOutputSink: async ({ totalInputBytes }) => {
          const ok = await checkRemainingOpfsHeadroom(
            opfsStorage,
            Math.ceil(totalInputBytes * 1.1),
            signal,
          );
          if (!ok) {
            throw new YouTubeTwoPhaseFallbackSignal("premux_quota_below_1_1x");
          }
        },
        signal,
        mediabunnyMod,
        onProgress(update) {
          reportProgress(
            {
              status: update.status,
              statusText: update.statusText,
              loaded: update.loaded,
              total: update.total,
              ...(update.totalIsExact !== undefined
                ? { totalIsExact: update.totalIsExact }
                : {}),
              percent: update.percent,
              ...(update.status === "muxing" ? { speed: 0 } : {}),
              ...(update.routeSwitched ? { routeSwitched: true } : {}),
            },
            Boolean(update.force),
          );
        },
      });

      const outputMime =
        outputContainer === "webm" ? "video/webm" : "video/mp4";
      try {
        await handoffSinkAndWaitRelease({
          taskId,
          spec: { ...spec, mimeType: spec.mimeType || outputMime },
          sink: outputSink,
          signal,
          reportProgress,
        });
      } catch (err) {
        await outputSink.cleanup(err);
        throw err;
      }
    } catch (twoPhaseErr) {
      if (isAbortLikeError(twoPhaseErr, signal)) {
        throw twoPhaseErr;
      }
      if (
        twoPhaseErr instanceof YouTubeTwoPhaseFallbackSignal ||
        isQuotaExceededDomError(twoPhaseErr)
      ) {
        const fallbackReason =
          twoPhaseErr instanceof YouTubeTwoPhaseFallbackSignal
            ? twoPhaseErr.reason
            : "opfs_write_quota_exceeded";
        await runPullStreamFallback(fallbackReason, true);
        return;
      }
      throw twoPhaseErr;
    }
  } finally {
    onExitTask?.();
  }
}
