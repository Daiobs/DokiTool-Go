import { isWhitelistedMediaUrl } from "./hostWhitelist";
import { buildEffectiveExtraOrigins } from "./planning/variantSelection";
import type { OffscreenDownloadSpec } from "./protocol";
import { runBoundedRangeWorkerPool } from "./transport/rangeWorkerPool";
import {
  DEFAULT_OPFS_WRITE_COALESCE_BYTES,
  createContiguousWriteCoalescer,
} from "./transport/writeCoalescer";

export { buildEffectiveExtraOrigins, DEFAULT_OPFS_WRITE_COALESCE_BYTES };

export const OPFS_QUOTA_EXCEEDED_MESSAGE =
  "浏览器临时存储空间不足（无损合流约需 2 倍文件体积的可用空间），请清理磁盘空间后重试";

export const DEFAULT_MAX_RANGE_RESUME_ATTEMPTS = 3;
export const DEFAULT_RANGE_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MULTI_MIRROR_PROBE_CHUNK_SIZE_BYTES = 1024 * 1024;
export const DEFAULT_RANGE_CONCURRENCY_THRESHOLD_BYTES = 3 * 1024 * 1024;
export const DEFAULT_DIRECT_FILE_MAX_CONCURRENCY = 4;
export const DEFAULT_DASH_VIDEO_MAX_CONCURRENCY = 3;
export const DEFAULT_DASH_AUDIO_MAX_CONCURRENCY = 2;
export const DEFAULT_MAX_CHUNK_RETRIES = 3;
export const DEFAULT_STREAM_STALL_TIMEOUT_MS = 45_000;
export const DEFAULT_CDN_PROBE_HEDGE_DELAY_MS = 2_500;
export const DEFAULT_SLOW_ROUTE_EXPLORE_THRESHOLD_BPS = 512 * 1024;

export class ExtensionDownloadError extends Error {
  code?: string;
  httpStatus?: number;
  cancelled?: boolean;
  unwhitelistedHost?: string;
  fallbackUrl?: string;

  constructor(
    message: string,
    extra?: {
      code?: string;
      httpStatus?: number;
      cancelled?: boolean;
      unwhitelistedHost?: string;
      fallbackUrl?: string;
    },
  ) {
    super(message);
    this.name = extra?.cancelled ? "AbortError" : "ExtensionDownloadError";
    this.code = extra?.code;
    this.httpStatus = extra?.httpStatus;
    this.cancelled = extra?.cancelled;
    this.unwhitelistedHost = extra?.unwhitelistedHost;
    this.fallbackUrl = extra?.fallbackUrl;
  }
}

export interface OpfsWritableChunk {
  type: "write";
  data: Uint8Array;
  position?: number;
}

export interface OpfsTruncateCommand {
  type: "truncate";
  size: number;
}

export interface OpfsWritableLike {
  write(chunk: Uint8Array | OpfsWritableChunk | OpfsTruncateCommand): Promise<void>;
  truncate?(size: number): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
  getWriter?(): WritableStreamDefaultWriter<unknown>;
}

export interface OpfsFileHandleLike {
  getFile(): Promise<File | Blob>;
  createWritable(): Promise<OpfsWritableLike>;
}

export interface OpfsDirectoryLike {
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
  keys?(): AsyncIterable<string>;
  entries?(): AsyncIterable<[string, unknown]>;
  values?(): AsyncIterable<{ name?: string }>;
}

export interface OpfsStorageLike {
  getDirectory(): Promise<OpfsDirectoryLike>;
  estimate?(): Promise<{ quota?: number; usage?: number }>;
}

export interface WebLocksLike {
  request<T>(
    name: string,
    options: { mode?: "exclusive" | "shared"; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
}

export interface OpfsSinkLike {
  tempName?: string;
  rawWritable?: OpfsWritableLike;
  write(chunk: Uint8Array): Promise<void>;
  writeAt?(position: number, chunk: Uint8Array): Promise<void>;
  truncate?(size: number): Promise<void>;
  markWritableClosed?(): void;
  closeAndGetBlob(): Promise<Blob | File>;
  cleanup(reason?: unknown): Promise<void>;
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ExtensionDownloadError("已取消", {
      code: "USER_CANCELLED",
      cancelled: true,
    });
  }
}

export function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; cancelled?: boolean };
  return (
    e.cancelled === true ||
    e.name === "AbortError" ||
    e.code === "USER_CANCELLED"
  );
}

/**
 * Checks OPFS quota headroom via `storage.estimate()` before allocating
 * multi-file OPFS temp artifacts (e.g. 2x peak footprint during DASH muxing).
 */
export async function ensureOpfsQuotaAvailable(
  opfsStorage: OpfsStorageLike | StorageManager | null | undefined,
  requiredBytes: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal) throwIfAborted(signal);
  if (
    !opfsStorage ||
    typeof opfsStorage.estimate !== "function" ||
    !Number.isFinite(requiredBytes) ||
    requiredBytes <= 0
  ) {
    return;
  }

  let est: { quota?: number; usage?: number } | null | undefined;
  try {
    est = await opfsStorage.estimate();
  } catch {
    return;
  }
  if (signal) throwIfAborted(signal);

  const quota = est?.quota;
  if (typeof quota !== "number" || !Number.isFinite(quota) || quota <= 0) {
    return;
  }
  const rawUsage = est?.usage;
  const usage =
    typeof rawUsage === "number" && Number.isFinite(rawUsage) && rawUsage > 0
      ? rawUsage
      : 0;
  const available = Math.max(0, quota - usage);
  if (available < requiredBytes) {
    throw new ExtensionDownloadError(OPFS_QUOTA_EXCEEDED_MESSAGE, {
      code: "OPFS_QUOTA_EXCEEDED",
    });
  }
}

export function assertWhitelistedUrl(
  rawUrl: string,
  spec: OffscreenDownloadSpec,
): void {
  const allowedOrigins = buildEffectiveExtraOrigins(
    spec.apiOrigin,
    spec.extraAllowedOrigins,
  );
  const check = isWhitelistedMediaUrl(rawUrl, allowedOrigins);
  if (!check.allowed) {
    throw new ExtensionDownloadError(
      check.reason || `媒体域名 ${check.hostname || "未知"} 未收录于扩展白名单`,
      {
        code: "UNWHITELISTED_CDN",
        unwhitelistedHost: check.hostname || undefined,
        fallbackUrl: rawUrl,
      },
    );
  }
}

function normalizeStallTimeoutMs(raw?: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.max(1, Math.floor(raw));
  }
  return DEFAULT_STREAM_STALL_TIMEOUT_MS;
}

export async function whitelistedFetch(
  fetchFn: typeof fetch,
  rawUrl: string,
  spec: OffscreenDownloadSpec,
  init: RequestInit | undefined,
  signal: AbortSignal,
  options?: { stallTimeoutMs?: number },
): Promise<Response> {
  throwIfAborted(signal);
  assertWhitelistedUrl(rawUrl, spec);

  const effectiveStallMs = normalizeStallTimeoutMs(options?.stallTimeoutMs);
  const stepController = new AbortController();
  const onParentAbort = () => {
    if (!stepController.signal.aborted) {
      stepController.abort(signal.reason);
    }
  };
  if (signal.aborted) {
    stepController.abort(signal.reason);
  } else {
    signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (!stepController.signal.aborted) {
        stepController.abort();
      }
      reject(
        new ExtensionDownloadError("连接媒体源响应超时", {
          code: "STREAM_STALL_TIMEOUT",
        }),
      );
    }, effectiveStallMs);
  });
  void timeoutPromise.catch(() => {});

  let resp: Response;
  try {
    const fetchPromise = fetchFn(rawUrl, {
      ...init,
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: stepController.signal,
    });
    // Cancel any late response body if timeout already won the race
    void fetchPromise.then(
      (lateResp) => {
        if (timedOut) {
          void lateResp?.body?.cancel?.().catch(() => {});
        }
      },
      () => {},
    );
    resp = await Promise.race([fetchPromise, timeoutPromise]);
  } catch (err) {
    if (signal.aborted) {
      throwIfAborted(signal);
    }
    if (timedOut) {
      throw new ExtensionDownloadError("连接媒体源响应超时", {
        code: "STREAM_STALL_TIMEOUT",
      });
    }
    throw err;
  } finally {
    if (timer !== null) clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
  }

  const finalUrl =
    typeof resp.url === "string" && resp.url.trim()
      ? resp.url.trim()
      : rawUrl;
  if (finalUrl !== rawUrl) {
    const allowedOrigins = buildEffectiveExtraOrigins(
      spec.apiOrigin,
      spec.extraAllowedOrigins,
    );
    const redirectCheck = isWhitelistedMediaUrl(finalUrl, allowedOrigins);
    if (!redirectCheck.allowed) {
      void resp.body?.cancel?.().catch(() => {});
      throw new ExtensionDownloadError(
        redirectCheck.reason ||
          `重定向媒体域名 ${redirectCheck.hostname || "未知"} 未收录于扩展白名单`,
        {
          code: "UNWHITELISTED_CDN",
          unwhitelistedHost: redirectCheck.hostname || undefined,
          fallbackUrl: rawUrl,
        },
      );
    }
  }

  return resp;
}

const EXT_TO_BLOB_MIME: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  ts: "video/mp2t",
  m4a: "audio/x-m4a",
  mp3: "audio/mpeg",
  aac: "audio/aac",
  opus: "audio/ogg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  flac: "audio/flac",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  zip: "application/zip",
};

export function resolveBlobMimeType(
  filename: string,
  explicitMime?: string,
): string {
  const dotIdx = filename.lastIndexOf(".");
  const ext =
    dotIdx >= 0 ? filename.slice(dotIdx + 1).trim().toLowerCase() : "";
  const cleanExplicit =
    typeof explicitMime === "string" ? explicitMime.trim().toLowerCase() : "";
  // Chromium's DownloadTargetDeterminer maps `audio/mp4` to `.mp4` on macOS
  // and silently rewrites `.m4a` downloads to `.mp4`. Using `audio/x-m4a`
  // preserves the `.m4a` extension cleanly across macOS/Linux/Windows.
  if (ext === "m4a" && (!cleanExplicit || cleanExplicit === "audio/mp4")) {
    return "audio/x-m4a";
  }
  if (
    cleanExplicit &&
    cleanExplicit !== "text/plain" &&
    cleanExplicit !== "application/octet-stream"
  ) {
    return cleanExplicit;
  }
  return EXT_TO_BLOB_MIME[ext] || cleanExplicit || "application/octet-stream";
}

/**
 * Validates that a response prefix begins with a genuine ISO BMFF box header
 * (for Huawei OBS / Bilibili CDN `.m4s` streams mislabeled as `application/json`),
 * while strictly rejecting JSON/HTML text payloads even if crafted with `ftyp` at bytes 4..7.
 */
export function hasIsoBmffBoxHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  // Reject obvious JSON/HTML/whitespace leading bytes before reading big-endian boxSize
  const first = bytes[0];
  if (
    first === 0x7b || // '{'
    first === 0x5b || // '['
    first === 0x22 || // '"'
    first === 0x3c || // '<'
    first === 0x20 || // ' '
    first === 0x09 || // '\t'
    first === 0x0a || // '\n'
    first === 0x0d // '\r'
  ) {
    return false;
  }
  const boxSize =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  if (boxSize !== 1 && boxSize < 8) return false;
  const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  // Structural header boxes (ftyp/styp/sidx/free/skip/wide) never exceed 64 MiB
  if (
    boxType !== "mdat" &&
    boxType !== "moov" &&
    boxType !== "moof" &&
    boxSize > 64 * 1024 * 1024
  ) {
    return false;
  }
  return (
    boxType === "ftyp" ||
    boxType === "styp" ||
    boxType === "moov" ||
    boxType === "moof" ||
    boxType === "sidx" ||
    boxType === "free" ||
    boxType === "skip" ||
    boxType === "wide" ||
    boxType === "mdat"
  );
}

export interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

/**
 * Strictly parses an HTTP `Content-Range: bytes <start>-<end>/<total>` header
 * with an exact numeric `<total>` (rejecting `*` or invalid spans).
 */
export function parseContentRangeHeader(
  rawHeader: string | null | undefined,
): ParsedContentRange | null {
  if (typeof rawHeader !== "string") return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(rawHeader.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= 0 ||
    end >= total
  ) {
    return null;
  }
  return { start, end, total };
}

function hasNonIdentityContentEncoding(headers: Headers): boolean {
  const raw = headers.get("Content-Encoding")?.trim().toLowerCase() ?? "";
  return raw !== "" && raw !== "identity";
}

function parseContentLengthHeader(
  headers: Headers,
  hasNonIdentityEncoding: boolean,
): number {
  if (hasNonIdentityEncoding) return 0;
  const raw = headers.get("Content-Length")?.trim() ?? "";
  if (!raw || !/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/**
 * Returns true when `routeUrl` points to a `/api/` relay endpoint on the same
 * origin as `apiOrigin` (so multi-Range concurrency is strictly capped at `1`
 * to protect Tokyo's bounded `MediaRelay` pool).
 */
export function isSameOriginApiRoute(
  routeUrl: string,
  apiOrigin?: string | null,
): boolean {
  if (typeof routeUrl !== "string") return false;
  const trimmedRoute = routeUrl.trim();
  if (!trimmedRoute) return false;
  if (trimmedRoute.startsWith("/api/") || trimmedRoute === "/api") {
    return true;
  }
  if (typeof apiOrigin !== "string" || !apiOrigin.trim()) {
    return false;
  }
  let parsedRoute: URL;
  let parsedApi: URL;
  try {
    parsedRoute = new URL(trimmedRoute);
    parsedApi = new URL(apiOrigin.trim());
  } catch {
    return false;
  }
  if (parsedRoute.origin.toLowerCase() !== parsedApi.origin.toLowerCase()) {
    return false;
  }
  const path = parsedRoute.pathname.toLowerCase();
  return path.startsWith("/api/") || path === "/api";
}

function normalizeMaxConcurrency(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return 1;
  }
  return Math.max(1, Math.min(4, Math.floor(raw)));
}

function normalizePositiveInt(
  raw: number | undefined,
  fallback: number,
): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return fallback;
}

function normalizeNonNegativeInt(
  raw: number | undefined,
  fallback: number,
): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return fallback;
}

export interface StreamResponseBodyParams {
  response: Response;
  write: (chunk: Uint8Array) => Promise<void>;
  signal: AbortSignal;
  stallTimeoutMs?: number;
  onBytes?: (chunkBytes: number, totalLoadedForStream: number) => void;
  onFirstBytesVerified?: () => void;
  onSinkWriteError?: () => void;
  expectedBytes?: number;
  maxBytes?: number;
  maxBytesError?: string;
  verifyFirstBytes?: (prefix: Uint8Array) => void;
}

export async function streamResponseBodyToWriter(
  params: StreamResponseBodyParams,
): Promise<number> {
  const {
    response,
    write,
    signal,
    stallTimeoutMs,
    onBytes,
    onFirstBytesVerified,
    onSinkWriteError,
    expectedBytes,
    maxBytes,
    maxBytesError,
    verifyFirstBytes,
  } = params;
  const effectiveStallMs = normalizeStallTimeoutMs(stallTimeoutMs);
  const hasContentEncoding = hasNonIdentityContentEncoding(response.headers);
  const headerDeclaredLen = parseContentLengthHeader(
    response.headers,
    hasContentEncoding,
  );
  const declaredLen =
    typeof expectedBytes === "number" &&
    Number.isSafeInteger(expectedBytes) &&
    expectedBytes > 0
      ? expectedBytes
      : headerDeclaredLen;

  if (maxBytes !== undefined && declaredLen > maxBytes) {
    void response.body?.cancel?.().catch(() => {});
    throw new ExtensionDownloadError(maxBytesError || "文件大小超出上限");
  }

  const safeWrite = async (chunk: Uint8Array) => {
    try {
      await write(chunk);
    } catch (writeErr) {
      onSinkWriteError?.();
      throw writeErr;
    }
  };

  if (!response.body) {
    let abTimer: ReturnType<typeof setTimeout> | null = null;
    const abTimeout = new Promise<never>((_resolve, reject) => {
      abTimer = setTimeout(() => {
        reject(
          new ExtensionDownloadError("媒体流接收数据停滞超时", {
            code: "STREAM_STALL_TIMEOUT",
          }),
        );
      }, effectiveStallMs);
    });
    void abTimeout.catch(() => {});
    let rawAb: ArrayBuffer;
    try {
      rawAb = await Promise.race([response.arrayBuffer(), abTimeout]);
    } finally {
      if (abTimer !== null) clearTimeout(abTimer);
    }
    const buf = new Uint8Array(rawAb);
    throwIfAborted(signal);
    if (maxBytes !== undefined && buf.byteLength > maxBytes) {
      throw new ExtensionDownloadError(maxBytesError || "文件大小超出上限");
    }
    if (buf.byteLength === 0) {
      throw new ExtensionDownloadError("媒体响应内容为空");
    }
    if (verifyFirstBytes) {
      verifyFirstBytes(buf.subarray(0, Math.min(16, buf.byteLength)));
      onFirstBytesVerified?.();
    }
    await safeWrite(buf);
    onBytes?.(buf.byteLength, buf.byteLength);
    if (declaredLen > 0 && buf.byteLength !== declaredLen) {
      throw new ExtensionDownloadError(
        `媒体流提前中断（已收 ${buf.byteLength} / 预期 ${declaredLen} 字节）`,
        {
          code:
            buf.byteLength > declaredLen
              ? "STREAM_OVERFLOW"
              : "STREAM_TRUNCATED",
        },
      );
    }
    return buf.byteLength;
  }

  const reader = response.body.getReader();
  let streamLoaded = 0;
  let writtenBytes = 0;
  let finishedCleanly = false;
  let verifiedFirstBytes = !verifyFirstBytes;
  const sniffChunks: Uint8Array[] = [];
  let sniffBytes = 0;
  let rejectOnAbort: (() => void) | null = null;
  const abortRace = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => {
      void reader.cancel().catch(() => {});
      reject(
        new ExtensionDownloadError("已取消", {
          code: "USER_CANCELLED",
          cancelled: true,
        }),
      );
    };
    if (signal.aborted) {
      rejectOnAbort();
    } else {
      signal.addEventListener("abort", rejectOnAbort, { once: true });
    }
  });
  // Prevent unhandled rejection when stream finishes normally without abort
  void abortRace.catch(() => {});

  const flushSniffedChunks = async () => {
    if (verifiedFirstBytes) return;
    verifiedFirstBytes = true;
    const sampleLen = Math.min(16, sniffBytes);
    const sample = new Uint8Array(sampleLen);
    let off = 0;
    for (const part of sniffChunks) {
      if (off >= sampleLen) break;
      const take = Math.min(part.byteLength, sampleLen - off);
      sample.set(part.subarray(0, take), off);
      off += take;
    }
    verifyFirstBytes!(sample);
    onFirstBytesVerified?.();
    for (const part of sniffChunks) {
      await safeWrite(part);
      writtenBytes += part.byteLength;
      onBytes?.(part.byteLength, writtenBytes);
    }
    sniffChunks.length = 0;
  };

  try {
    for (;;) {
      throwIfAborted(signal);
      let stalled = false;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      const stallRace = new Promise<never>((_resolve, reject) => {
        stallTimer = setTimeout(() => {
          stalled = true;
          reject(
            new ExtensionDownloadError("媒体流接收数据停滞超时", {
              code: "STREAM_STALL_TIMEOUT",
            }),
          );
          void reader.cancel().catch(() => {});
        }, effectiveStallMs);
      });
      void stallRace.catch(() => {});
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await Promise.race([reader.read(), abortRace, stallRace]);
      } finally {
        if (stallTimer !== null) clearTimeout(stallTimer);
      }
      if (stalled) {
        throw new ExtensionDownloadError("媒体流接收数据停滞超时", {
          code: "STREAM_STALL_TIMEOUT",
        });
      }
      const { done, value } = readResult;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      throwIfAborted(signal);
      streamLoaded += value.byteLength;
      if (maxBytes !== undefined && streamLoaded > maxBytes) {
        throw new ExtensionDownloadError(maxBytesError || "文件大小超出上限");
      }
      if (declaredLen > 0 && streamLoaded > declaredLen) {
        throw new ExtensionDownloadError(
          `媒体流字节数超出预期（已收 ${streamLoaded} / 预期 ${declaredLen} 字节）`,
          { code: "STREAM_OVERFLOW" },
        );
      }
      if (!verifiedFirstBytes) {
        sniffChunks.push(value);
        sniffBytes += value.byteLength;
        if (sniffBytes >= 16) {
          await flushSniffedChunks();
        }
      } else {
        await safeWrite(value);
        writtenBytes += value.byteLength;
        onBytes?.(value.byteLength, writtenBytes);
      }
    }
    throwIfAborted(signal);
    if (streamLoaded === 0) {
      throw new ExtensionDownloadError("媒体流返回 0 字节");
    }
    if (!verifiedFirstBytes) {
      await flushSniffedChunks();
    }
    if (declaredLen > 0 && writtenBytes !== declaredLen) {
      throw new ExtensionDownloadError(
        `媒体流提前中断（已收 ${writtenBytes} / 预期 ${declaredLen} 字节）`,
        {
          code:
            writtenBytes > declaredLen
              ? "STREAM_OVERFLOW"
              : "STREAM_TRUNCATED",
        },
      );
    }
    finishedCleanly = true;
    return writtenBytes;
  } finally {
    if (rejectOnAbort) {
      signal.removeEventListener("abort", rejectOnAbort);
    }
    if (!finishedCleanly) {
      void reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore
    }
  }
}

export interface StreamResumableRouteToOpfsParams {
  taskId: string;
  routes: string[];
  spec: OffscreenDownloadSpec;
  fetchFn: typeof fetch;
  openOpfsSink: (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ) => Promise<OpfsSinkLike>;
  signal: AbortSignal;
  estimatedSize?: number;
  sinkMimeType?: string;
  sinkTag?: string;
  errorLabel?: string;
  maxResumeAttempts?: number;
  maxConcurrency?: number;
  rangeChunkSizeBytes?: number;
  minParallelRangeBytes?: number;
  maxChunkRetries?: number;
  stallTimeoutMs?: number;
  /** Caller-side OPFS contiguous write coalescing threshold (default: 2 MiB). */
  writeCoalesceBytes?: number;
  /**
   * Delay (ms) before hedging an initial multi-CDN Range probe against a direct
   * backup mirror when the primary route has not returned headers yet. Set to `0`
   * to disable hedging. Defaults to `DEFAULT_CDN_PROBE_HEDGE_DELAY_MS` (2500ms).
   */
  probeHedgeDelayMs?: number;
  /**
   * Throughput threshold (bytes/sec) below which an untried direct CDN mirror
   * is explored on the next chunk to discover a faster route.
   */
  slowRouteExploreThresholdBps?: number;
  /** Clock function for route throughput measurement (defaults to `Date.now`). */
  now?: () => number;
  apiOrigin?: string;
  onRouteStart?: (info: {
    routeIndex: number;
    routeCount: number;
    total: number;
    totalIsExact?: boolean;
    isFreshRetry: boolean;
  }) => void;
  onProgress?: (info: {
    loaded: number;
    total: number;
    totalIsExact?: boolean;
    resumed: boolean;
    routeSwitched?: boolean;
  }) => void;
}

export interface StreamResumableRouteToOpfsResult {
  sink: OpfsSinkLike;
  byteLength: number;
  total: number;
  contentType: string;
  route: string;
  resumedCount: number;
  parallelUsed?: boolean;
  chunkCount?: number;
}

function isExpiredHttpStatusError(err: unknown): err is ExtensionDownloadError {
  return (
    err instanceof ExtensionDownloadError &&
    (err.httpStatus === 403 || err.httpStatus === 410)
  );
}

/**
 * Streams a media resource from ordered candidate routes into a single OPFS sink,
 * supporting:
 * - Zero-waste initial HTTP `206` Range probing + bounded multi-Range concurrent
 *   chunk downloads (`writeAt`) for large files (`>= minParallelRangeBytes`) on
 *   non-relay CDN routes (`<= 4` connections, `/api/` relay strictly capped at `1`),
 * - Seamless `1x` fallback when a server ignores `Range` (`200 OK`), returns
 *   `total < minParallelRangeBytes`, or responds with `416` / malformed `206`,
 * - Bounded in-place HTTP `206` `Range` resume on mid-stream network drops or
 *   premature EOF (with strict `Content-Range` start + total validation and safe
 *   0-byte cleanup fallback on non-`206` / mismatched responses).
 *
 * Shared by both `direct_file` and `dash_mux` track downloads.
 */
export async function streamResumableRouteToOpfs(
  params: StreamResumableRouteToOpfsParams,
): Promise<StreamResumableRouteToOpfsResult> {
  const {
    taskId,
    routes,
    spec,
    fetchFn,
    openOpfsSink,
    signal,
    estimatedSize,
    sinkMimeType,
    sinkTag,
    errorLabel = "媒体源",
    maxResumeAttempts = DEFAULT_MAX_RANGE_RESUME_ATTEMPTS,
    maxConcurrency,
    rangeChunkSizeBytes,
    minParallelRangeBytes,
    maxChunkRetries,
    stallTimeoutMs,
    writeCoalesceBytes,
    probeHedgeDelayMs,
    slowRouteExploreThresholdBps,
    now,
    apiOrigin,
    onRouteStart,
    onProgress,
  } = params;
  const nowFn = now ?? (() => Date.now());
  const fetchOpts = stallTimeoutMs !== undefined ? { stallTimeoutMs } : undefined;
  const effectiveProbeHedgeDelayMs =
    typeof probeHedgeDelayMs === "number" &&
    Number.isFinite(probeHedgeDelayMs) &&
    probeHedgeDelayMs >= 0
      ? Math.floor(probeHedgeDelayMs)
      : DEFAULT_CDN_PROBE_HEDGE_DELAY_MS;
  const effectiveSlowExploreBps =
    typeof slowRouteExploreThresholdBps === "number" &&
    Number.isFinite(slowRouteExploreThresholdBps) &&
    slowRouteExploreThresholdBps >= 0
      ? slowRouteExploreThresholdBps
      : DEFAULT_SLOW_ROUTE_EXPLORE_THRESHOLD_BPS;

  const cleanRoutes = routes.map((r) => r.trim()).filter(Boolean);
  if (cleanRoutes.length === 0) {
    throw new ExtensionDownloadError("缺少可用的下载线路");
  }

  const clampedMaxConcurrency = normalizeMaxConcurrency(maxConcurrency);
  const effectiveChunkSize = normalizePositiveInt(
    rangeChunkSizeBytes,
    DEFAULT_RANGE_CHUNK_SIZE_BYTES,
  );
  const effectiveMinParallelBytes = normalizeNonNegativeInt(
    minParallelRangeBytes,
    DEFAULT_RANGE_CONCURRENCY_THRESHOLD_BYTES,
  );
  const effectiveMaxChunkRetries = normalizeNonNegativeInt(
    maxChunkRetries,
    DEFAULT_MAX_CHUNK_RETRIES,
  );
  const effectiveCoalesceBytes = normalizePositiveInt(
    writeCoalesceBytes,
    DEFAULT_OPFS_WRITE_COALESCE_BYTES,
  );
  const effectiveApiOrigin = apiOrigin ?? spec.apiOrigin;
  const knownSmall =
    typeof estimatedSize === "number" &&
    Number.isFinite(estimatedSize) &&
    estimatedSize > 0 &&
    estimatedSize < effectiveMinParallelBytes;

  let lastError: unknown;
  const routeErrors: unknown[] = [];
  const knownExpiredRoutes = new Set<string>();
  const allRoutesExpired = (): boolean =>
    cleanRoutes.length > 0 && cleanRoutes.every((r) => knownExpiredRoutes.has(r));

  for (let idx = 0; idx < cleanRoutes.length; idx++) {
    throwIfAborted(signal);
    const route = cleanRoutes[idx];
    const routeEffectiveConcurrency = isSameOriginApiRoute(
      route,
      effectiveApiOrigin,
    )
      ? 1
      : clampedMaxConcurrency;

    const runRouteDownload = async (
      allowRangeResume: boolean,
      isFreshRetry: boolean,
      forcePlainGet = false,
    ): Promise<StreamResumableRouteToOpfsResult> => {
      let sink: OpfsSinkLike | null = null;
      try {
        const streamInitial200Response = async (
          resp: Response,
          effectiveRoute: string = route,
          effectiveRouteIdx: number = idx,
        ): Promise<StreamResumableRouteToOpfsResult> => {
          const contentType = resp.headers.get("Content-Type") || "";
          if (/text\/html/i.test(contentType)) {
            void resp.body?.cancel?.().catch(() => {});
            throw new ExtensionDownloadError(`${errorLabel}返回了非媒体错误页`);
          }
          const isJsonLabeled = /application\/json/i.test(contentType);

          const hasEncoding = hasNonIdentityContentEncoding(resp.headers);
          const declaredLen = parseContentLengthHeader(
            resp.headers,
            hasEncoding,
          );
          const total = declaredLen || estimatedSize || 0;
          const totalIsExact = declaredLen > 0;

          sink = await openOpfsSink(
            taskId,
            sinkMimeType || (isJsonLabeled ? undefined : contentType),
            sinkTag,
          );
          onRouteStart?.({
            routeIndex: effectiveRouteIdx,
            routeCount: cleanRoutes.length,
            total,
            totalIsExact,
            isFreshRetry,
          });
          onProgress?.({ loaded: 0, total, totalIsExact, resumed: false });

          let sinkWrittenBytes = 0;
          let firstBytesVerified = !isJsonLabeled;
          let sinkWriteFailed = false;
          let resumedCount = 0;

          const streamCoalescer = createContiguousWriteCoalescer({
            thresholdBytes: effectiveCoalesceBytes,
            write: (chunk) => sink!.write(chunk),
            onCommitted: (flushed) => {
              sinkWrittenBytes += flushed;
            },
            onWriteError: () => {
              sinkWriteFailed = true;
            },
          });

          try {
            const bytesRead = await streamResponseBodyToWriter({
              response: resp,
              write: (chunk) => streamCoalescer.append(chunk),
              signal,
              stallTimeoutMs,
              onFirstBytesVerified: () => {
                firstBytesVerified = true;
              },
              onSinkWriteError: () => {
                sinkWriteFailed = true;
              },
              ...(isJsonLabeled
                ? {
                    verifyFirstBytes: (prefix: Uint8Array) => {
                      if (!hasIsoBmffBoxHeader(prefix)) {
                        throw new ExtensionDownloadError(
                          `${errorLabel}返回了非媒体错误页`,
                        );
                      }
                    },
                  }
                : {}),
              onBytes: () => {
                const liveLoaded =
                  sinkWrittenBytes + streamCoalescer.pendingBytes;
                onProgress?.({
                  loaded: liveLoaded,
                  total,
                  totalIsExact,
                  resumed: false,
                });
              },
            });
            await streamCoalescer.flush();

            return {
              sink,
              byteLength: bytesRead,
              total: total || bytesRead,
              contentType,
              route: effectiveRoute,
              resumedCount: 0,
              parallelUsed: false,
              chunkCount: 1,
            };
          } catch (initialErr) {
            const eligibleBeforeFlush =
              allowRangeResume &&
              maxResumeAttempts > 0 &&
              !isAbortLikeError(initialErr, signal) &&
              !sinkWriteFailed &&
              firstBytesVerified &&
              declaredLen > sinkWrittenBytes &&
              !(
                initialErr instanceof ExtensionDownloadError &&
                initialErr.code === "STREAM_OVERFLOW"
              );

            if (eligibleBeforeFlush && streamCoalescer.pendingBytes > 0) {
              try {
                await streamCoalescer.flush();
              } catch (flushErr) {
                streamCoalescer.discard();
                throw flushErr;
              }
            } else {
              streamCoalescer.discard();
            }

            const canResumeInPlace =
              eligibleBeforeFlush &&
              !sinkWriteFailed &&
              sinkWrittenBytes > 0 &&
              declaredLen > sinkWrittenBytes;

            if (!canResumeInPlace) {
              throw initialErr;
            }

            // Keep the existing OPFS sink with its `sinkWrittenBytes` intact and try
            // bounded Range resume attempts (winning route first, then alternates).
            const resumeRoutes = [
              cleanRoutes[effectiveRouteIdx],
              ...cleanRoutes.slice(effectiveRouteIdx + 1),
              ...cleanRoutes.slice(0, effectiveRouteIdx),
            ];
            let resumeRouteCursor = 0;
            let lastResumeErr: unknown = initialErr;
            let shouldFallbackToFresh = false;
            let activeRoute = effectiveRoute;

            for (
              let attempt = 0;
              attempt < maxResumeAttempts && sinkWrittenBytes < declaredLen;
              attempt++
            ) {
              throwIfAborted(signal);
              const resumeRoute =
                resumeRoutes[resumeRouteCursor % resumeRoutes.length];
              const expectedStart = sinkWrittenBytes;

              try {
                const resumeResp = await whitelistedFetch(
                  fetchFn,
                  resumeRoute,
                  spec,
                  {
                    method: "GET",
                    headers: { Range: `bytes=${expectedStart}-` },
                  },
                  signal,
                  fetchOpts,
                );

                if (resumeResp.status === 200 || resumeResp.status === 416) {
                  void resumeResp.body?.cancel?.().catch(() => {});
                  shouldFallbackToFresh = true;
                  break;
                }
                if (resumeResp.status !== 206) {
                  void resumeResp.body?.cancel?.().catch(() => {});
                  if (resumeResp.status === 403 || resumeResp.status === 410) {
                    knownExpiredRoutes.add(resumeRoute);
                  }
                  lastResumeErr = new ExtensionDownloadError(
                    `${errorLabel}续传返回 HTTP ${resumeResp.status}`,
                    { httpStatus: resumeResp.status },
                  );
                  if (
                    resumeRoutes.length === 1 &&
                    (resumeResp.status === 403 || resumeResp.status === 410)
                  ) {
                    break;
                  }
                  resumeRouteCursor += 1;
                  continue;
                }

                const resumeContentType =
                  resumeResp.headers.get("Content-Type") || "";
                const resumeHasEncoding = hasNonIdentityContentEncoding(
                  resumeResp.headers,
                );
                const parsedRange = parseContentRangeHeader(
                  resumeResp.headers.get("Content-Range"),
                );
                const resumeHeaderLen = parseContentLengthHeader(
                  resumeResp.headers,
                  resumeHasEncoding,
                );
                const expectedSegmentLen = parsedRange
                  ? parsedRange.end - parsedRange.start + 1
                  : 0;

                const valid206Range =
                  !/text\/html/i.test(resumeContentType) &&
                  !resumeHasEncoding &&
                  parsedRange !== null &&
                  parsedRange.start === expectedStart &&
                  parsedRange.total === declaredLen &&
                  expectedSegmentLen > 0 &&
                  (resumeHeaderLen === 0 ||
                    resumeHeaderLen === expectedSegmentLen);

                if (!valid206Range) {
                  void resumeResp.body?.cancel?.().catch(() => {});
                  shouldFallbackToFresh = true;
                  break;
                }

                const switchedResumeRoute = Boolean(
                  activeRoute && resumeRoute !== activeRoute,
                );
                let routeSwitchNotified = false;
                resumedCount += 1;
                activeRoute = resumeRoute;

                await streamResponseBodyToWriter({
                  response: resumeResp,
                  write: (chunk) => streamCoalescer.append(chunk),
                  signal,
                  stallTimeoutMs,
                  expectedBytes: expectedSegmentLen,
                  onSinkWriteError: () => {
                    sinkWriteFailed = true;
                  },
                  onBytes: () => {
                    const liveLoaded =
                      sinkWrittenBytes + streamCoalescer.pendingBytes;
                    const emitSwitch =
                      switchedResumeRoute && !routeSwitchNotified;
                    if (emitSwitch) routeSwitchNotified = true;
                    onProgress?.({
                      loaded: liveLoaded,
                      total: declaredLen,
                      totalIsExact: true,
                      resumed: true,
                      ...(emitSwitch ? { routeSwitched: true } : {}),
                    });
                  },
                });
                await streamCoalescer.flush();

                if (sinkWrittenBytes === declaredLen) {
                  return {
                    sink,
                    byteLength: sinkWrittenBytes,
                    total: declaredLen,
                    contentType,
                    route: activeRoute,
                    resumedCount,
                    parallelUsed: false,
                    chunkCount: 1,
                  };
                }
                if (sinkWrittenBytes > declaredLen) {
                  shouldFallbackToFresh = true;
                  break;
                }
              } catch (resumeErr) {
                const canFlushResumed =
                  !isAbortLikeError(resumeErr, signal) &&
                  !sinkWriteFailed &&
                  !(
                    resumeErr instanceof ExtensionDownloadError &&
                    resumeErr.code === "STREAM_OVERFLOW"
                  );
                if (canFlushResumed && streamCoalescer.pendingBytes > 0) {
                  try {
                    await streamCoalescer.flush();
                  } catch (flushErr) {
                    streamCoalescer.discard();
                    throw flushErr;
                  }
                } else {
                  streamCoalescer.discard();
                }

                if (isAbortLikeError(resumeErr, signal) || sinkWriteFailed) {
                  throw resumeErr;
                }
                if (
                  resumeErr instanceof ExtensionDownloadError &&
                  resumeErr.code === "STREAM_OVERFLOW"
                ) {
                  shouldFallbackToFresh = true;
                  break;
                }
                lastResumeErr = resumeErr;
                if (sinkWrittenBytes === expectedStart) {
                  resumeRouteCursor += 1;
                }
              }
            }

            if (sinkWrittenBytes === declaredLen) {
              return {
                sink,
                byteLength: sinkWrittenBytes,
                total: declaredLen,
                contentType,
                route: activeRoute,
                resumedCount,
                parallelUsed: false,
                chunkCount: 1,
              };
            }

            if (shouldFallbackToFresh) {
              // Clean up partial sink FIRST, then fall back to a clean 0-byte download
              // so misaligned bytes are never concatenated.
              await sink.cleanup();
              sink = null;
              return await runRouteDownload(false, true, true);
            }

            throw lastResumeErr;
          }
        };

        const shouldProbeRange =
          !forcePlainGet &&
          allowRangeResume &&
          routeEffectiveConcurrency > 1 &&
          !knownSmall;

        if (!shouldProbeRange) {
          const resp = await whitelistedFetch(
            fetchFn,
            route,
            spec,
            { method: "GET" },
            signal,
            fetchOpts,
          );
          if (resp.status !== 200) {
            void resp.body?.cancel?.().catch(() => {});
            if (resp.status === 403 || resp.status === 410) {
              knownExpiredRoutes.add(route);
            }
            throw new ExtensionDownloadError(
              `${errorLabel}返回 HTTP ${resp.status}`,
              { httpStatus: resp.status },
            );
          }
          return await streamInitial200Response(resp);
        }

        // Zero-waste initial Range probe: request Chunk 0 [0 .. probeChunkBytes - 1].
        // When >= 2 direct CDN mirrors exist, narrow the initial Chunk 0 probe window
        // to 1 MiB (subsequent chunks stay at `effectiveChunkSize`, 4 MiB) so a fast-header /
        // slow-body primary node finishes probing within seconds and lets Chunk 1 explore
        // a faster backup mirror immediately. If headers stall past `effectiveProbeHedgeDelayMs`,
        // hedge onto the next direct mirror (Happy Eyeballs) and abort the loser.
        const activeDirectMirrorCount = isSameOriginApiRoute(
          route,
          effectiveApiOrigin,
        )
          ? 0
          : cleanRoutes.filter(
              (cand) =>
                !knownExpiredRoutes.has(cand) &&
                !isSameOriginApiRoute(cand, effectiveApiOrigin),
            ).length;
        const probeChunkBytes =
          activeDirectMirrorCount >= 2
            ? Math.min(
                effectiveChunkSize,
                DEFAULT_MULTI_MIRROR_PROBE_CHUNK_SIZE_BYTES,
              )
            : effectiveChunkSize;
        const probeRangeHeader = { Range: `bytes=0-${probeChunkBytes - 1}` };
        const findDirectHedgeCandidate = (): {
          hedgeRoute: string;
          hedgeIdx: number;
        } | null => {
          if (effectiveProbeHedgeDelayMs <= 0) return null;
          if (isSameOriginApiRoute(route, effectiveApiOrigin)) return null;
          for (let j = idx + 1; j < cleanRoutes.length; j++) {
            const cand = cleanRoutes[j];
            if (
              !knownExpiredRoutes.has(cand) &&
              !isSameOriginApiRoute(cand, effectiveApiOrigin)
            ) {
              return { hedgeRoute: cand, hedgeIdx: j };
            }
          }
          return null;
        };

        const probeStartedAt = nowFn();
        let probeResp: Response;
        let winningRoute = route;
        let winningRouteIdx = idx;

        const hedgeCandidate = findDirectHedgeCandidate();
        if (!hedgeCandidate) {
          probeResp = await whitelistedFetch(
            fetchFn,
            route,
            spec,
            {
              method: "GET",
              headers: probeRangeHeader,
            },
            signal,
            fetchOpts,
          );
        } else {
          const { hedgeRoute, hedgeIdx } = hedgeCandidate;
          const primaryCtrl = new AbortController();
          const hedgeCtrl = new AbortController();
          const onParentAbortForProbe = () => {
            if (!primaryCtrl.signal.aborted) primaryCtrl.abort(signal.reason);
            if (!hedgeCtrl.signal.aborted) hedgeCtrl.abort(signal.reason);
          };
          if (signal.aborted) {
            onParentAbortForProbe();
          } else {
            signal.addEventListener("abort", onParentAbortForProbe, {
              once: true,
            });
          }

          let settled = false;
          let hedgeStarted = false;
          let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
          let primaryErr: unknown = null;
          let hedgeDone = false;

          const isUsableHedgeResp = (resp: Response): boolean => {
            if (resp.status !== 206 && resp.status !== 200) return false;
            const ct = resp.headers.get("Content-Type") || "";
            return !/text\/html/i.test(ct);
          };

          const winner = await new Promise<{
            resp: Response;
            route: string;
            routeIdx: number;
          }>((resolve, reject) => {
            const clearTimer = () => {
              if (hedgeTimer !== null) {
                clearTimeout(hedgeTimer);
                hedgeTimer = null;
              }
            };
            const win = (
              resp: Response,
              winnerRoute: string,
              winnerIdx: number,
              loserCtrl: AbortController,
            ) => {
              if (settled) {
                void resp.body?.cancel?.().catch(() => {});
                return;
              }
              settled = true;
              clearTimer();
              if (!loserCtrl.signal.aborted) {
                try {
                  loserCtrl.abort();
                } catch {
                  // Ignore abort errors
                }
              }
              resolve({ resp, route: winnerRoute, routeIdx: winnerIdx });
            };
            const fail = (err: unknown) => {
              if (settled) return;
              settled = true;
              clearTimer();
              if (!primaryCtrl.signal.aborted) primaryCtrl.abort();
              if (!hedgeCtrl.signal.aborted) hedgeCtrl.abort();
              reject(err);
            };

            const launchHedge = () => {
              if (settled || hedgeStarted || signal.aborted) return;
              hedgeStarted = true;
              whitelistedFetch(
                fetchFn,
                hedgeRoute,
                spec,
                { method: "GET", headers: probeRangeHeader },
                hedgeCtrl.signal,
                fetchOpts,
              ).then(
                (resp) => {
                  if (settled) {
                    void resp.body?.cancel?.().catch(() => {});
                    return;
                  }
                  if (isUsableHedgeResp(resp)) {
                    win(resp, hedgeRoute, hedgeIdx, primaryCtrl);
                    return;
                  }
                  void resp.body?.cancel?.().catch(() => {});
                  if (resp.status === 403 || resp.status === 410) {
                    knownExpiredRoutes.add(hedgeRoute);
                  }
                  hedgeDone = true;
                  if (primaryErr !== null) {
                    fail(primaryErr);
                  }
                },
                () => {
                  hedgeDone = true;
                  if (!settled && primaryErr !== null) {
                    fail(primaryErr);
                  }
                },
              );
            };

            hedgeTimer = setTimeout(launchHedge, effectiveProbeHedgeDelayMs);
            (hedgeTimer as { unref?: () => void })?.unref?.();

            whitelistedFetch(
              fetchFn,
              route,
              spec,
              { method: "GET", headers: probeRangeHeader },
              primaryCtrl.signal,
              fetchOpts,
            ).then(
              (resp) => {
                if (settled) {
                  void resp.body?.cancel?.().catch(() => {});
                  return;
                }
                // Primary wins unless hedge already won; if primary returned non-206/200
                // while hedge is NOT running yet, return primary so normal status handling runs.
                if (!hedgeStarted || isUsableHedgeResp(resp)) {
                  win(resp, route, idx, hedgeCtrl);
                  return;
                }
                // Hedge IS in flight and primary returned an error status: record primary
                // error and let the already-started hedge finish before failing over.
                void resp.body?.cancel?.().catch(() => {});
                if (resp.status === 403 || resp.status === 410) {
                  knownExpiredRoutes.add(route);
                }
                primaryErr = new ExtensionDownloadError(
                  `${errorLabel}返回 HTTP ${resp.status}`,
                  { httpStatus: resp.status },
                );
                if (hedgeDone) {
                  fail(primaryErr);
                }
              },
              (err) => {
                if (settled) return;
                if (signal.aborted) {
                  fail(err);
                  return;
                }
                primaryErr = err;
                if (!hedgeStarted || hedgeDone) {
                  fail(err);
                }
              },
            );
          }).finally(() => {
            if (hedgeTimer !== null) {
              clearTimeout(hedgeTimer);
              hedgeTimer = null;
            }
            signal.removeEventListener("abort", onParentAbortForProbe);
          });

          probeResp = winner.resp;
          winningRoute = winner.route;
          winningRouteIdx = winner.routeIdx;
        }

        if (probeResp.status === 403 || probeResp.status === 410) {
          void probeResp.body?.cancel?.().catch(() => {});
          knownExpiredRoutes.add(winningRoute);
          throw new ExtensionDownloadError(
            `${errorLabel}返回 HTTP ${probeResp.status}`,
            { httpStatus: probeResp.status },
          );
        }

        if (probeResp.status === 200) {
          // Server ignored Range header -> seamlessly stream full body at 1x
          // (preserving mid-stream Range resume if it drops partway), 0 wasted bytes!
          return await streamInitial200Response(
            probeResp,
            winningRoute,
            winningRouteIdx,
          );
        }

        if (probeResp.status === 416) {
          void probeResp.body?.cancel?.().catch(() => {});
          return await runRouteDownload(false, isFreshRetry, true);
        }

        if (probeResp.status !== 206) {
          void probeResp.body?.cancel?.().catch(() => {});
          throw new ExtensionDownloadError(
            `${errorLabel}返回 HTTP ${probeResp.status}`,
            { httpStatus: probeResp.status },
          );
        }

        const contentType = probeResp.headers.get("Content-Type") || "";
        if (/text\/html/i.test(contentType)) {
          void probeResp.body?.cancel?.().catch(() => {});
          throw new ExtensionDownloadError(`${errorLabel}返回了非媒体错误页`);
        }

        const hasEncoding = hasNonIdentityContentEncoding(probeResp.headers);
        const parsedProbeRange = parseContentRangeHeader(
          probeResp.headers.get("Content-Range"),
        );
        const chunk0ExpectedLen = parsedProbeRange
          ? parsedProbeRange.end - parsedProbeRange.start + 1
          : 0;
        const probeHeaderLen = parseContentLengthHeader(
          probeResp.headers,
          hasEncoding,
        );

        const validProbe206 =
          !hasEncoding &&
          parsedProbeRange !== null &&
          parsedProbeRange.start === 0 &&
          parsedProbeRange.end >= 0 &&
          parsedProbeRange.end < parsedProbeRange.total &&
          chunk0ExpectedLen > 0 &&
          (probeHeaderLen === 0 || probeHeaderLen === chunk0ExpectedLen);

        if (!validProbe206) {
          void probeResp.body?.cancel?.().catch(() => {});
          return await runRouteDownload(false, isFreshRetry, true);
        }

        const expectedTotal = parsedProbeRange.total;
        const chunk0End = parsedProbeRange.end;
        const isJsonLabeled = /application\/json/i.test(contentType);
        const finalProbeUrl =
          typeof probeResp.url === "string" && probeResp.url.trim()
            ? probeResp.url.trim()
            : winningRoute;
        const probeEffectiveConcurrency = isSameOriginApiRoute(
          finalProbeUrl,
          effectiveApiOrigin,
        )
          ? 1
          : routeEffectiveConcurrency;

        sink = await openOpfsSink(
          taskId,
          sinkMimeType || (isJsonLabeled ? undefined : contentType),
          sinkTag,
        );
        const sinkHasWriteAt = typeof sink.writeAt === "function";

        onRouteStart?.({
          routeIndex: winningRouteIdx,
          routeCount: cleanRoutes.length,
          total: expectedTotal,
          totalIsExact: true,
          isFreshRetry,
        });
        onProgress?.({
          loaded: 0,
          total: expectedTotal,
          totalIsExact: true,
          resumed: false,
        });

        let totalBytesWritten = 0;
        let lastReportedLoaded = 0;
        let anyResumed = false;
        let resumedCount = 0;
        let sinkWriteFailed = false;
        let firstBytesVerified = !isJsonLabeled;
        let activeRoute = winningRoute;
        const inFlightPendingByChunk = new Map<number, number>();

        const emitMonotonicProgress = (
          resumed: boolean,
          routeSwitched = false,
        ) => {
          if (resumed) anyResumed = true;
          let unflushed = 0;
          for (const v of inFlightPendingByChunk.values()) {
            unflushed += v;
          }
          const liveLoaded = Math.min(
            expectedTotal,
            totalBytesWritten + unflushed,
          );
          if (liveLoaded > lastReportedLoaded) {
            lastReportedLoaded = liveLoaded;
            onProgress?.({
              loaded: lastReportedLoaded,
              total: expectedTotal,
              totalIsExact: true,
              resumed: anyResumed,
              ...(routeSwitched ? { routeSwitched: true } : {}),
            });
          }
        };

        // Always stream & verify Chunk 0 FIRST (including application/json ISO BMFF sniff)
        // BEFORE spawning any sibling Range workers!
        let chunk0Cursor = 0;
        let chunk0DroppedMidStream = false;
        const chunk0Coalescer = createContiguousWriteCoalescer({
          thresholdBytes: effectiveCoalesceBytes,
          startOffset: 0,
          ...(sinkHasWriteAt
            ? { writeAt: (pos, buf) => sink!.writeAt!(pos, buf) }
            : { write: (buf) => sink!.write(buf) }),
          onCommitted: (flushed) => {
            chunk0Cursor += flushed;
            totalBytesWritten += flushed;
            inFlightPendingByChunk.set(0, 0);
            emitMonotonicProgress(false);
          },
          onWriteError: () => {
            sinkWriteFailed = true;
          },
        });
        try {
          await streamResponseBodyToWriter({
            response: probeResp,
            write: async (chunk) => {
              throwIfAborted(signal);
              await chunk0Coalescer.append(chunk);
              inFlightPendingByChunk.set(0, chunk0Coalescer.pendingBytes);
              emitMonotonicProgress(false);
            },
            signal,
            stallTimeoutMs,
            expectedBytes: chunk0ExpectedLen,
            onFirstBytesVerified: () => {
              firstBytesVerified = true;
            },
            onSinkWriteError: () => {
              sinkWriteFailed = true;
            },
            ...(isJsonLabeled
              ? {
                  verifyFirstBytes: (prefix: Uint8Array) => {
                    if (!hasIsoBmffBoxHeader(prefix)) {
                      throw new ExtensionDownloadError(
                        `${errorLabel}返回了非媒体错误页`,
                      );
                    }
                  },
                }
              : {}),
          });
          await chunk0Coalescer.flush();
          inFlightPendingByChunk.delete(0);
        } catch (chunk0Err) {
          const canFlushChunk0 =
            !isAbortLikeError(chunk0Err, signal) &&
            !sinkWriteFailed &&
            firstBytesVerified &&
            effectiveMaxChunkRetries > 0 &&
            !(
              chunk0Err instanceof ExtensionDownloadError &&
              chunk0Err.code === "STREAM_OVERFLOW"
            );
          if (canFlushChunk0 && chunk0Coalescer.pendingBytes > 0) {
            try {
              await chunk0Coalescer.flush();
            } catch (flushErr) {
              chunk0Coalescer.discard();
              inFlightPendingByChunk.delete(0);
              throw flushErr;
            }
          } else {
            chunk0Coalescer.discard();
          }
          inFlightPendingByChunk.delete(0);

          const canResumeChunk0 =
            canFlushChunk0 &&
            !sinkWriteFailed &&
            chunk0Cursor > 0 &&
            chunk0Cursor <= chunk0End;
          if (!canResumeChunk0) {
            throw chunk0Err;
          }
          chunk0DroppedMidStream = true;
        }

        // Direct CDN candidates for parallel/subsequent Range chunks:
        // Put the probe-winning route first and NEVER fan out onto a same-origin `/api/` relay.
        const orderedRoutes = [
          cleanRoutes[winningRouteIdx],
          ...cleanRoutes.slice(winningRouteIdx + 1),
          ...cleanRoutes.slice(0, winningRouteIdx),
        ];
        const directCandidateRoutes = orderedRoutes.filter(
          (r) => !isSameOriginApiRoute(r, effectiveApiOrigin),
        );
        const rejectedMismatchRoutes = new Set<string>();

        interface RouteHealthStat {
          ewmaBps: number;
          samples: number;
          failures: number;
          inFlight: number;
        }
        const routeHealth = new Map<string, RouteHealthStat>();
        const getHealth = (r: string): RouteHealthStat => {
          let stat = routeHealth.get(r);
          if (!stat) {
            stat = { ewmaBps: 0, samples: 0, failures: 0, inFlight: 0 };
            routeHealth.set(r, stat);
          }
          return stat;
        };
        const recordRouteThroughput = (
          r: string,
          bytes: number,
          elapsedMs: number,
        ): void => {
          if (bytes <= 0) return;
          const stat = getHealth(r);
          const bps = (bytes * 1000) / Math.max(1, elapsedMs);
          stat.ewmaBps =
            stat.samples === 0 ? bps : stat.ewmaBps * 0.65 + bps * 0.35;
          stat.samples += 1;
        };
        const recordRouteFailure = (r: string): void => {
          getHealth(r).failures += 1;
        };

        if (!chunk0DroppedMidStream && chunk0Cursor > 0) {
          recordRouteThroughput(
            winningRoute,
            chunk0Cursor,
            nowFn() - probeStartedAt,
          );
        }
        if (winningRoute !== route && directCandidateRoutes.includes(route)) {
          // Primary route lost the slow-header race -> gently mark it slower than winner
          recordRouteFailure(route);
        }

        const pickChunkRoute = (
          avoidRoutes?: ReadonlySet<string>,
        ): string | null => {
          const eligible = directCandidateRoutes.filter(
            (r) => !knownExpiredRoutes.has(r) && !rejectedMismatchRoutes.has(r),
          );
          if (eligible.length === 0) return null;
          const preferredPool =
            avoidRoutes && avoidRoutes.size > 0
              ? eligible.filter((r) => !avoidRoutes.has(r))
              : eligible;
          const pool = preferredPool.length > 0 ? preferredPool : eligible;
          if (pool.length === 1) return pool[0];

          const bestMeasured = pool
            .filter((r) => getHealth(r).samples > 0)
            .sort((a, b) => {
              const ha = getHealth(a);
              const hb = getHealth(b);
              if (ha.failures !== hb.failures) return ha.failures - hb.failures;
              return hb.ewmaBps - ha.ewmaBps;
            })[0];

          // If the best measured route is sluggish or has errors, explore an untried mirror once.
          if (bestMeasured) {
            const bm = getHealth(bestMeasured);
            if (
              bm.failures > 0 ||
              (effectiveSlowExploreBps > 0 && bm.ewmaBps < effectiveSlowExploreBps)
            ) {
              const untried = pool.find((r) => {
                const h = getHealth(r);
                return h.samples === 0 && h.failures === 0 && h.inFlight === 0;
              });
              if (untried) return untried;
            }
          }

          return [...pool].sort((a, b) => {
            const ha = getHealth(a);
            const hb = getHealth(b);
            if (ha.failures !== hb.failures) return ha.failures - hb.failures;
            if (ha.samples > 0 && hb.samples > 0 && ha.ewmaBps !== hb.ewmaBps) {
              return hb.ewmaBps - ha.ewmaBps;
            }
            if (ha.samples > 0 !== hb.samples > 0) {
              return ha.samples > 0 ? -1 : 1;
            }
            return (
              directCandidateRoutes.indexOf(a) -
              directCandidateRoutes.indexOf(b)
            );
          })[0];
        };

        const downloadChunkRange = async (
          chunk: { start: number; end: number },
          initialRetriesUsed: number,
          poolSignal: AbortSignal,
          useWriteAt: boolean,
        ): Promise<void> => {
          let cursor = chunk.start;
          const chunkEnd = chunk.end;
          let retriesUsed = initialRetriesUsed;
          const failedRoutesThisChunk = new Set<string>();
          let lastChunkErr: unknown = null;
          const maxSubResponses = Math.max(
            16,
            Math.ceil((chunkEnd - chunk.start + 1) / 65536) +
              effectiveMaxChunkRetries +
              8,
          );
          let subResponses = 0;

          while (cursor <= chunkEnd) {
            throwIfAborted(poolSignal);
            subResponses += 1;
            if (subResponses > maxSubResponses) {
              throw (
                lastChunkErr ??
                new ExtensionDownloadError(`${errorLabel}分块响应次数超出上限`)
              );
            }

            const chunkRoute = pickChunkRoute(failedRoutesThisChunk);
            if (!chunkRoute) {
              if (allRoutesExpired()) {
                const status =
                  lastChunkErr instanceof ExtensionDownloadError &&
                  (lastChunkErr.httpStatus === 403 ||
                    lastChunkErr.httpStatus === 410)
                    ? lastChunkErr.httpStatus
                    : 403;
                throw new ExtensionDownloadError(
                  `${errorLabel}签名链接已过期（HTTP ${status}）`,
                  { code: "MEDIA_URL_EXPIRED", httpStatus: status },
                );
              }
              throw (
                lastChunkErr ??
                new ExtensionDownloadError(`${errorLabel}分块下载缺少可用线路`)
              );
            }

            const chunkStartedAt = nowFn();
            const chunkStartCursor = cursor;
            getHealth(chunkRoute).inFlight += 1;
            try {
              const chunkResp = await whitelistedFetch(
                fetchFn,
                chunkRoute,
                spec,
                {
                  method: "GET",
                  headers: { Range: `bytes=${cursor}-${chunkEnd}` },
                },
                poolSignal,
                fetchOpts,
              );

              if (chunkResp.status === 403 || chunkResp.status === 410) {
                void chunkResp.body?.cancel?.().catch(() => {});
                knownExpiredRoutes.add(chunkRoute);
                failedRoutesThisChunk.add(chunkRoute);
                recordRouteFailure(chunkRoute);
                const expErr = new ExtensionDownloadError(
                  `${errorLabel}分块返回 HTTP ${chunkResp.status}`,
                  { httpStatus: chunkResp.status },
                );
                lastChunkErr = expErr;
                if (allRoutesExpired()) {
                  throw new ExtensionDownloadError(
                    `${errorLabel}签名链接已过期（HTTP ${chunkResp.status}）`,
                    {
                      code: "MEDIA_URL_EXPIRED",
                      httpStatus: chunkResp.status,
                    },
                  );
                }
                if (!pickChunkRoute(failedRoutesThisChunk)) {
                  throw expErr;
                }
                retriesUsed += 1;
                if (retriesUsed > effectiveMaxChunkRetries) {
                  throw expErr;
                }
                anyResumed = true;
                resumedCount += 1;
                continue;
              }

              if (chunkResp.status !== 206) {
                void chunkResp.body?.cancel?.().catch(() => {});
                throw new ExtensionDownloadError(
                  `${errorLabel}分块返回 HTTP ${chunkResp.status}`,
                  { httpStatus: chunkResp.status },
                );
              }

              const chunkContentType =
                chunkResp.headers.get("Content-Type") || "";
              const chunkHasEncoding = hasNonIdentityContentEncoding(
                chunkResp.headers,
              );
              const chunkParsedRange = parseContentRangeHeader(
                chunkResp.headers.get("Content-Range"),
              );
              const expectedSegLen = chunkParsedRange
                ? chunkParsedRange.end - chunkParsedRange.start + 1
                : 0;
              const chunkHeaderLen = parseContentLengthHeader(
                chunkResp.headers,
                chunkHasEncoding,
              );

              if (/text\/html/i.test(chunkContentType)) {
                void chunkResp.body?.cancel?.().catch(() => {});
                throw new ExtensionDownloadError(
                  `${errorLabel}分块返回了非媒体错误页`,
                );
              }
              if (chunkHasEncoding) {
                void chunkResp.body?.cancel?.().catch(() => {});
                throw new ExtensionDownloadError(
                  `${errorLabel}分块返回了非 identity 压缩编码`,
                );
              }
              if (!chunkParsedRange) {
                void chunkResp.body?.cancel?.().catch(() => {});
                throw new ExtensionDownloadError(
                  `${errorLabel}分块缺少有效的 Content-Range 响应头`,
                );
              }
              if (chunkParsedRange.total !== expectedTotal) {
                void chunkResp.body?.cancel?.().catch(() => {});
                rejectedMismatchRoutes.add(chunkRoute);
                throw new ExtensionDownloadError(
                  `${errorLabel}分块总长度不一致（${chunkParsedRange.total} != ${expectedTotal}）`,
                  { code: "RANGE_TOTAL_MISMATCH" },
                );
              }
              if (
                chunkParsedRange.start !== cursor ||
                chunkParsedRange.end < cursor ||
                chunkParsedRange.end > chunkEnd ||
                expectedSegLen <= 0 ||
                (chunkHeaderLen > 0 && chunkHeaderLen !== expectedSegLen)
              ) {
                void chunkResp.body?.cancel?.().catch(() => {});
                throw new ExtensionDownloadError(
                  `${errorLabel}分块返回了不匹配的字节区间`,
                  { code: "RANGE_SPAN_MISMATCH" },
                );
              }

              const switchedChunkRoute = Boolean(
                activeRoute && chunkRoute !== activeRoute,
              );
              let chunkRouteSwitchNotified = false;
              activeRoute = chunkRoute;
              const expectedAfterSeg = chunkParsedRange.end + 1;
              const emitChunkProgress = () => {
                const emitSwitch =
                  switchedChunkRoute && !chunkRouteSwitchNotified;
                if (emitSwitch) chunkRouteSwitchNotified = true;
                emitMonotonicProgress(retriesUsed > 0, emitSwitch);
              };

              const chunkCoalescer = createContiguousWriteCoalescer({
                thresholdBytes: effectiveCoalesceBytes,
                startOffset: cursor,
                ...(useWriteAt
                  ? { writeAt: (pos, buf) => sink!.writeAt!(pos, buf) }
                  : { write: (buf) => sink!.write(buf) }),
                onCommitted: (flushed) => {
                  cursor += flushed;
                  totalBytesWritten += flushed;
                  inFlightPendingByChunk.set(chunk.start, 0);
                  emitChunkProgress();
                },
                onWriteError: () => {
                  sinkWriteFailed = true;
                },
              });

              try {
                await streamResponseBodyToWriter({
                  response: chunkResp,
                  write: async (buf) => {
                    throwIfAborted(poolSignal);
                    await chunkCoalescer.append(buf);
                    inFlightPendingByChunk.set(
                      chunk.start,
                      chunkCoalescer.pendingBytes,
                    );
                    emitChunkProgress();
                  },
                  signal: poolSignal,
                  stallTimeoutMs,
                  expectedBytes: expectedSegLen,
                  onSinkWriteError: () => {
                    sinkWriteFailed = true;
                  },
                });
                await chunkCoalescer.flush();
              } catch (streamErr) {
                const canFlushPartial =
                  !isAbortLikeError(streamErr, poolSignal) &&
                  !isAbortLikeError(streamErr, signal) &&
                  !sinkWriteFailed &&
                  !(
                    streamErr instanceof ExtensionDownloadError &&
                    (streamErr.code === "MEDIA_URL_EXPIRED" ||
                      streamErr.code === "STREAM_OVERFLOW")
                  );
                if (canFlushPartial && chunkCoalescer.pendingBytes > 0) {
                  try {
                    await chunkCoalescer.flush();
                  } catch (flushErr) {
                    chunkCoalescer.discard();
                    inFlightPendingByChunk.delete(chunk.start);
                    throw flushErr;
                  }
                } else {
                  chunkCoalescer.discard();
                }
                inFlightPendingByChunk.delete(chunk.start);
                throw streamErr;
              }
              inFlightPendingByChunk.delete(chunk.start);

              if (cursor !== expectedAfterSeg) {
                throw new ExtensionDownloadError(
                  `${errorLabel}分块写入字节数不完整`,
                  { code: "STREAM_TRUNCATED" },
                );
              }
              const bytesThisAttempt = cursor - chunkStartCursor;
              if (bytesThisAttempt > 0) {
                recordRouteThroughput(
                  chunkRoute,
                  bytesThisAttempt,
                  nowFn() - chunkStartedAt,
                );
              }
            } catch (chunkErr) {
              if (
                isAbortLikeError(chunkErr, poolSignal) ||
                isAbortLikeError(chunkErr, signal) ||
                sinkWriteFailed
              ) {
                throw chunkErr;
              }
              failedRoutesThisChunk.add(chunkRoute);
              recordRouteFailure(chunkRoute);
              if (
                chunkErr instanceof ExtensionDownloadError &&
                (chunkErr.code === "MEDIA_URL_EXPIRED" ||
                  chunkErr.code === "STREAM_OVERFLOW")
              ) {
                throw chunkErr;
              }
              lastChunkErr = chunkErr;
              if (!pickChunkRoute(failedRoutesThisChunk)) {
                throw chunkErr;
              }
              retriesUsed += 1;
              if (retriesUsed > effectiveMaxChunkRetries) {
                throw chunkErr;
              }
              anyResumed = true;
              resumedCount += 1;
            } finally {
              const stat = getHealth(chunkRoute);
              stat.inFlight = Math.max(0, stat.inFlight - 1);
            }
          }

          if (cursor !== chunkEnd + 1) {
            throw new ExtensionDownloadError(`${errorLabel}分块未完整写入`);
          }
        };

        if (chunk0DroppedMidStream) {
          anyResumed = true;
          resumedCount += 1;
          await downloadChunkRange(
            { start: chunk0Cursor, end: chunk0End },
            1,
            signal,
            sinkHasWriteAt,
          );
          chunk0Cursor = chunk0End + 1;
        }

        // Case 1: Entire file fit inside Chunk 0 -> done in 1 request!
        if (chunk0End === expectedTotal - 1) {
          if (totalBytesWritten !== expectedTotal) {
            throw new ExtensionDownloadError(
              `${errorLabel}下载字节数不完整（${totalBytesWritten} / ${expectedTotal}）`,
              { code: "STREAM_TRUNCATED" },
            );
          }
          if (lastReportedLoaded < expectedTotal) {
            lastReportedLoaded = expectedTotal;
            onProgress?.({
              loaded: expectedTotal,
              total: expectedTotal,
              totalIsExact: true,
              resumed: anyResumed,
            });
          }
          return {
            sink,
            byteLength: totalBytesWritten,
            total: expectedTotal,
            contentType,
            route: activeRoute,
            resumedCount,
            parallelUsed: false,
            chunkCount: 1,
          };
        }

        // Case 2: Total < minParallelRangeBytes, or sink lacks writeAt, or concurrency <= 1 ->
        // continue sequentially (concurrency = 1) with zero wasted bytes and no parallel fanout.
        if (
          expectedTotal < effectiveMinParallelBytes ||
          !sinkHasWriteAt ||
          probeEffectiveConcurrency <= 1
        ) {
          await downloadChunkRange(
            { start: chunk0End + 1, end: expectedTotal - 1 },
            0,
            signal,
            sinkHasWriteAt,
          );
          if (totalBytesWritten !== expectedTotal) {
            throw new ExtensionDownloadError(
              `${errorLabel}下载字节数不完整（${totalBytesWritten} / ${expectedTotal}）`,
              { code: "STREAM_TRUNCATED" },
            );
          }
          if (lastReportedLoaded < expectedTotal) {
            lastReportedLoaded = expectedTotal;
            onProgress?.({
              loaded: expectedTotal,
              total: expectedTotal,
              totalIsExact: true,
              resumed: anyResumed,
            });
          }
          return {
            sink,
            byteLength: totalBytesWritten,
            total: expectedTotal,
            contentType,
            route: activeRoute,
            resumedCount,
            parallelUsed: false,
            chunkCount: 2,
          };
        }

        // Case 3: Total >= minParallelRangeBytes -> partition [chunk0End + 1 .. expectedTotal - 1]
        // into fixed `effectiveChunkSize` chunks and execute with bounded worker pool.
        const remainingChunks: Array<{ start: number; end: number }> = [];
        let offset = chunk0End + 1;
        while (offset < expectedTotal) {
          const end = Math.min(
            expectedTotal - 1,
            offset + effectiveChunkSize - 1,
          );
          remainingChunks.push({ start: offset, end });
          offset = end + 1;
        }

        const workerCount = Math.min(
          probeEffectiveConcurrency,
          remainingChunks.length,
        );
        await runBoundedRangeWorkerPool({
          items: remainingChunks,
          concurrency: workerCount,
          signal,
          throwIfAborted,
          worker: (chunk, _idx, poolSignal) =>
            downloadChunkRange(chunk, 0, poolSignal, true),
        });
        if (totalBytesWritten !== expectedTotal) {
          throw new ExtensionDownloadError(
            `${errorLabel}分块下载总字节数不完整（${totalBytesWritten} / ${expectedTotal}）`,
            { code: "STREAM_TRUNCATED" },
          );
        }
        if (lastReportedLoaded < expectedTotal) {
          lastReportedLoaded = expectedTotal;
          onProgress?.({
            loaded: expectedTotal,
            total: expectedTotal,
            totalIsExact: true,
            resumed: anyResumed,
          });
        }

        return {
          sink,
          byteLength: totalBytesWritten,
          total: expectedTotal,
          contentType,
          route: activeRoute,
          resumedCount,
          parallelUsed: workerCount > 1,
          chunkCount: 1 + remainingChunks.length,
        };
      } catch (err) {
        await sink?.cleanup(err);
        throw err;
      }
    };

    try {
      return await runRouteDownload(true, false);
    } catch (err) {
      if (isAbortLikeError(err, signal)) {
        throw err;
      }
      if (
        err instanceof ExtensionDownloadError &&
        err.code === "MEDIA_URL_EXPIRED"
      ) {
        throw err;
      }
      lastError = err;
      routeErrors.push(err);
    }
  }

  if (routeErrors.length > 0 && routeErrors.every(isExpiredHttpStatusError)) {
    const lastStatus = (
      routeErrors[routeErrors.length - 1] as ExtensionDownloadError
    ).httpStatus as number;
    throw new ExtensionDownloadError(
      `${errorLabel}签名链接已过期（HTTP ${lastStatus}）`,
      {
        code: "MEDIA_URL_EXPIRED",
        httpStatus: lastStatus,
      },
    );
  }

  throw lastError instanceof Error
    ? lastError
    : new ExtensionDownloadError(`${errorLabel}所有下载线路均失败`);
}
