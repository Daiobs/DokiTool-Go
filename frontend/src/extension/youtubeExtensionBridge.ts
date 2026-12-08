import * as mediabunny from "mediabunny";
import { projectYouTubeCaptionsForFinalize } from "../core/media/subtitleEngine";
import {
  createYouTubeOffscreenRuntime,
  type YouTubeHelperPlayerPayload,
  type YouTubeHelperPlayerResult,
  type YouTubeHelperPrefetchPayload,
  type YouTubeHelperPrefetchResult,
  type YouTubeHelperProgressDetail,
  type YouTubeHelperSaveMode,
} from "../utils/youtubeHelperCore";
import {
  isWhitelistedMediaUrl,
  isWhitelistedYouTubeParseUrl,
} from "./hostWhitelist";
import type {
  HandOffBlobDownloadResult,
  OffscreenToBackgroundMessage,
} from "./protocol";

/**
 * Browser-forbidden request header names that `fetch()` silently ignores or rejects,
 * and which Chrome MV3 Dynamic DNR Rules `1001` / `1002` inject or strip at the
 * network stack exclusively for `initiatorDomains: [chrome.runtime.id]`.
 */
export const FORBIDDEN_FETCH_HEADER_NAMES: ReadonlySet<string> = new Set([
  "user-agent",
  "origin",
  "referer",
  "cookie",
  "cookie2",
  "host",
  "connection",
  "content-length",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function sanitizeExtensionFetchHeaders(
  rawHeaders: unknown,
): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
    return clean;
  }
  for (const [rawKey, rawVal] of Object.entries(
    rawHeaders as Record<string, unknown>,
  )) {
    if (typeof rawKey !== "string" || typeof rawVal !== "string") continue;
    const trimmedKey = rawKey.trim();
    if (!trimmedKey) continue;
    const lower = trimmedKey.toLowerCase();
    if (
      FORBIDDEN_FETCH_HEADER_NAMES.has(lower) ||
      lower.startsWith("sec-") ||
      lower.startsWith("proxy-")
    ) {
      continue;
    }
    clean[trimmedKey] = rawVal;
  }
  return clean;
}

export interface CreateGuardedYouTubeFetchOptions {
  fetchImpl?: typeof fetch;
  extraAllowedOrigins?: () => string[] | undefined;
}

/**
 * Wraps standard `fetch` for the YouTube MV3 Offscreen runtime:
 * enforces `isWhitelistedMediaUrl` / `isWhitelistedYouTubeParseUrl` pre-request
 * and post-redirect, strips forbidden fetch headers, and forces
 * `credentials: "omit"` + `referrerPolicy: "no-referrer"`.
 */
export function createGuardedYouTubeFetch(
  options?: CreateGuardedYouTubeFetchOptions,
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const fetchFn = options?.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new Error("当前环境不支持 fetch");
    }
    const reqUrl =
      typeof input === "string"
        ? input.trim()
        : input instanceof URL
          ? input.toString()
          : input.url.trim();
    const extraOrigins = options?.extraAllowedOrigins?.();
    const isAllowedYouTubeBridgeUrl = (candidateUrl: string) => {
      const mediaCheck = isWhitelistedMediaUrl(candidateUrl, extraOrigins);
      if (mediaCheck.allowed) return mediaCheck;
      const parseCheck = isWhitelistedYouTubeParseUrl(candidateUrl);
      return parseCheck.allowed ? parseCheck : mediaCheck;
    };
    const check = isAllowedYouTubeBridgeUrl(reqUrl);
    if (!check.allowed) {
      throw new Error(
        check.reason || `请求目标不在扩展白名单内：${check.hostname || reqUrl}`,
      );
    }

    const method =
      typeof init?.method === "string" && init.method.trim()
        ? init.method.trim().toUpperCase()
        : "GET";
    const cleanHeaders = sanitizeExtensionFetchHeaders(init?.headers);
    const hasBody =
      method !== "GET" &&
      method !== "HEAD" &&
      init?.body !== undefined &&
      init?.body !== null;

    const resp = await fetchFn(reqUrl, {
      method,
      headers: cleanHeaders,
      ...(hasBody ? { body: init!.body } : {}),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      ...(init?.signal ? { signal: init.signal } : {}),
    });

    const finalUrl =
      typeof resp.url === "string" && resp.url.trim()
        ? resp.url.trim()
        : reqUrl;
    if (finalUrl !== reqUrl) {
      const redirectCheck = isAllowedYouTubeBridgeUrl(finalUrl);
      if (!redirectCheck.allowed) {
        void resp.body?.cancel?.().catch(() => {});
        throw new Error(
          redirectCheck.reason ||
            `重定向地址不在扩展白名单内：${redirectCheck.hostname || finalUrl}`,
        );
      }
    }

    return resp;
  };
}

export interface UrlObjectApiLike {
  createObjectURL(obj: Blob | File): string;
  revokeObjectURL(url: string): void;
}

export type HandoffBlobDownloadFn = (
  message: Extract<OffscreenToBackgroundMessage, { type: "HANDOFF_BLOB_DOWNLOAD" }>,
) => Promise<HandOffBlobDownloadResult | void>;

export interface YouTubeExtensionBridgeOptions {
  handoffBlobDownload: HandoffBlobDownloadFn;
  fetchImpl?: typeof fetch;
  opfsStorage?: StorageManager | Record<string, unknown> | null;
  webLocks?: LockManager | Record<string, unknown> | null;
  urlApi?: UrlObjectApiLike;
  now?: () => number;
  mediabunnyImpl?: Record<string, unknown> | null;
  muxConfig?: {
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
  };
  extraAllowedOrigins?: () => string[] | undefined;
}

interface PendingBlobEntry {
  invocationId: string;
  taskId: string;
  blobUrl: string;
  opfsTempName?: string;
  resolve: () => void;
}

export interface YouTubeExtensionBridge {
  getHelperVersion(): string;
  requestPrefetch(
    payload: YouTubeHelperPrefetchPayload,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<YouTubeHelperPrefetchResult>;
  requestPlayer(
    payload: YouTubeHelperPlayerPayload,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<YouTubeHelperPlayerResult>;
  downloadDirect(params: {
    taskId: string;
    url: string;
    filename: string;
    sizeBytes?: number;
    signal?: AbortSignal;
    onProgress?: (detail: YouTubeHelperProgressDetail) => void;
  }): Promise<{ filename: string; mode?: YouTubeHelperSaveMode }>;
  downloadMux(params: {
    taskId: string;
    videoUrl: string;
    audioUrl: string;
    videoSize?: number;
    audioSize?: number;
    filename: string;
    outputContainer: "mp4" | "webm";
    signal?: AbortSignal;
    onProgress?: (detail: YouTubeHelperProgressDetail) => void;
  }): Promise<{ filename: string; mode: YouTubeHelperSaveMode }>;
  releaseBlob(params: { taskId?: string; blobUrl: string }): boolean;
  releaseBlobsForTask(taskId: string): number;
  getPendingBlobCount(): number;
  getActiveSlotCount(): number;
  dispose(): void;
}

function extractYouTubeAllowedExtension(
  filename: string,
): ".mp4" | ".m4a" | ".webm" | null {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith(".mp4")) return ".mp4";
  if (lower.endsWith(".m4a")) return ".m4a";
  if (lower.endsWith(".webm")) return ".webm";
  return null;
}

/**
 * Native MV3 Offscreen bridge over `youtubeHelperCore.js` (`createYouTubeOffscreenRuntime`)
 * and `mediabunny`, wiring OPFS / memory outputs directly to `HANDOFF_BLOB_DOWNLOAD`
 * and waiting for authoritative `RELEASE_BLOB` before revoking the Blob URL and
 * deleting the OPFS temp file.
 */
export function createYouTubeExtensionBridge(
  options: YouTubeExtensionBridgeOptions,
): YouTubeExtensionBridge {
  const urlApi: UrlObjectApiLike = options.urlApi ?? globalThis.URL;
  const nowFn = options.now ?? (() => Date.now());

  const activeInvocations = new Set<string>();
  const pendingBlobs = new Map<string, PendingBlobEntry>();
  let invocationCounter = 0;
  let disposed = false;

  const handoffAndAwaitAuthoritativeRelease = async (params: {
    invocationId: string;
    taskId: string;
    desiredRelativeFilename: string;
    signal?: AbortSignal;
    blobOrFile: Blob | File;
    cleanFilename: string;
    mimeType: string;
    tempName?: string;
  }): Promise<void> => {
    if (disposed) {
      throw new Error("YouTube 扩展下载桥接器已释放");
    }
    if (params.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const lowerDesired = params.desiredRelativeFilename.toLowerCase();
    const inferredMime = lowerDesired.endsWith(".webm")
      ? "video/webm"
      : lowerDesired.endsWith(".m4a")
        ? "audio/mp4"
        : "video/mp4";
    const rawMime =
      typeof params.mimeType === "string"
        ? params.mimeType.trim().toLowerCase()
        : "";
    const effectiveMime =
      rawMime && rawMime !== "text/plain" && rawMime !== "application/octet-stream"
        ? rawMime
        : inferredMime;
    const leafFilename =
      (params.desiredRelativeFilename || params.cleanFilename || "")
        .split(/[/\\]+/)
        .map((segment) => segment.trim())
        .filter(Boolean)
        .pop() || "download.mp4";
    const isMatchingFile =
      typeof File === "function" &&
      params.blobOrFile instanceof File &&
      params.blobOrFile.name === leafFilename &&
      params.blobOrFile.type === effectiveMime;
    const typedBlob: Blob = isMatchingFile
      ? params.blobOrFile
      : typeof File === "function"
        ? new File([params.blobOrFile], leafFilename, { type: effectiveMime })
        : params.blobOrFile.type === effectiveMime
          ? params.blobOrFile
          : new Blob([params.blobOrFile], { type: effectiveMime });
    const blobUrl = urlApi.createObjectURL(typedBlob);
    let resolveRelease!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });

    pendingBlobs.set(blobUrl, {
      invocationId: params.invocationId,
      taskId: params.taskId,
      blobUrl,
      opfsTempName: params.tempName,
      resolve: resolveRelease,
    });

    try {
      await options.handoffBlobDownload({
        type: "HANDOFF_BLOB_DOWNLOAD",
        taskId: params.taskId,
        blobUrl,
        filename: params.desiredRelativeFilename,
        mimeType: params.mimeType,
        sizeBytes: params.blobOrFile.size,
        ...(params.tempName ? { opfsTempName: params.tempName } : {}),
      });
      await releasePromise;
    } finally {
      pendingBlobs.delete(blobUrl);
      try {
        urlApi.revokeObjectURL(blobUrl);
      } catch {
        // Ignore revoke errors
      }
    }
  };

  const guardedFetch = createGuardedYouTubeFetch({
    fetchImpl: options.fetchImpl,
    extraAllowedOrigins: options.extraAllowedOrigins,
  });

  const runtime = createYouTubeOffscreenRuntime({
    fetchFn: guardedFetch,
    opfsStorage:
      options.opfsStorage !== undefined
        ? options.opfsStorage
        : typeof navigator !== "undefined"
          ? navigator.storage
          : null,
    webLocks:
      options.webLocks !== undefined
        ? options.webLocks
        : typeof navigator !== "undefined"
          ? navigator.locks
          : null,
    now: nowFn,
    mediabunny:
      options.mediabunnyImpl !== undefined
        ? options.mediabunnyImpl
        : (mediabunny as unknown as Record<string, unknown>),
    muxConfig: options.muxConfig,
  });

  void runtime.cleanupStaleOpfsTempFiles().catch(() => {});

  return {
    getHelperVersion(): string {
      const g = globalThis as unknown as {
        chrome?: { runtime?: { getManifest?: () => { version?: string } } };
      };
      return String(g.chrome?.runtime?.getManifest?.()?.version || "").trim();
    },

    requestPrefetch(
      payload: YouTubeHelperPrefetchPayload,
      reqOptions?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<YouTubeHelperPrefetchResult> {
      return runtime.requestPrefetch(payload, {
        timeoutMs: reqOptions?.timeoutMs ?? 8_000,
        signal: reqOptions?.signal,
      });
    },

    async requestPlayer(
      payload: YouTubeHelperPlayerPayload,
      reqOptions?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<YouTubeHelperPlayerResult> {
      const result = await runtime.requestPlayer(payload, {
        timeoutMs: reqOptions?.timeoutMs ?? 20_000,
        signal: reqOptions?.signal,
      });
      const projectedCaptions = projectYouTubeCaptionsForFinalize(
        result?.captions,
      );
      if (projectedCaptions) {
        return { ...result, captions: projectedCaptions };
      }
      if ("captions" in result) {
        const { captions: _dropped, ...rest } = result;
        return rest;
      }
      return result;
    },

    async downloadDirect(params): Promise<{
      filename: string;
      mode?: YouTubeHelperSaveMode;
    }> {
      const desiredRelativeFilename = params.filename.trim();
      const ext = extractYouTubeAllowedExtension(desiredRelativeFilename);
      const invocationId = `ytd-${++invocationCounter}`;
      const internalFilename = ext
        ? `${invocationId}${ext}`
        : desiredRelativeFilename;

      activeInvocations.add(invocationId);
      try {
        const result = await runtime.downloadDirect({
          url: params.url,
          filename: internalFilename,
          size: params.sizeBytes,
          taskId: params.taskId,
          signal: params.signal,
          onProgress: params.onProgress,
          saveOpfsFile: (file, cleanFilename, mimeType, tempName) =>
            handoffAndAwaitAuthoritativeRelease({
              invocationId,
              taskId: params.taskId,
              desiredRelativeFilename,
              signal: params.signal,
              blobOrFile: file,
              cleanFilename,
              mimeType,
              tempName,
            }),
          saveBuffer: (arrayBuffer, cleanFilename, mimeType) =>
            handoffAndAwaitAuthoritativeRelease({
              invocationId,
              taskId: params.taskId,
              desiredRelativeFilename,
              signal: params.signal,
              blobOrFile: new Blob([arrayBuffer], { type: mimeType }),
              cleanFilename,
              mimeType,
            }),
        });
        return {
          filename: desiredRelativeFilename,
          mode: result.mode,
        };
      } finally {
        activeInvocations.delete(invocationId);
      }
    },

    async downloadMux(params): Promise<{
      filename: string;
      mode: YouTubeHelperSaveMode;
    }> {
      const desiredRelativeFilename = params.filename.trim();
      const expectedExt = `.${params.outputContainer}` as ".mp4" | ".webm";
      const hasMatchingExt = desiredRelativeFilename
        .toLowerCase()
        .endsWith(expectedExt);
      const invocationId = `ytm-${++invocationCounter}`;
      const internalFilename = hasMatchingExt
        ? `${invocationId}${expectedExt}`
        : desiredRelativeFilename;

      activeInvocations.add(invocationId);
      try {
        const result = await runtime.downloadMux({
          videoUrl: params.videoUrl,
          audioUrl: params.audioUrl,
          videoSize: params.videoSize,
          audioSize: params.audioSize,
          filename: internalFilename,
          outputContainer: params.outputContainer,
          taskId: params.taskId,
          signal: params.signal,
          onProgress: params.onProgress,
          saveOpfsFile: (file, cleanFilename, mimeType, tempName) =>
            handoffAndAwaitAuthoritativeRelease({
              invocationId,
              taskId: params.taskId,
              desiredRelativeFilename,
              signal: params.signal,
              blobOrFile: file,
              cleanFilename,
              mimeType,
              tempName,
            }),
          saveBuffer: (arrayBuffer, cleanFilename, mimeType) =>
            handoffAndAwaitAuthoritativeRelease({
              invocationId,
              taskId: params.taskId,
              desiredRelativeFilename,
              signal: params.signal,
              blobOrFile: new Blob([arrayBuffer], { type: mimeType }),
              cleanFilename,
              mimeType,
            }),
        });
        return {
          filename: desiredRelativeFilename,
          mode: result.mode,
        };
      } finally {
        activeInvocations.delete(invocationId);
      }
    },

    releaseBlob(params: { taskId?: string; blobUrl: string }): boolean {
      const entry = pendingBlobs.get(params.blobUrl);
      if (!entry) {
        return false;
      }
      pendingBlobs.delete(params.blobUrl);
      entry.resolve();
      return true;
    },

    releaseBlobsForTask(taskId: string): number {
      let count = 0;
      for (const [blobUrl, entry] of Array.from(pendingBlobs.entries())) {
        if (entry.taskId === taskId) {
          pendingBlobs.delete(blobUrl);
          entry.resolve();
          count += 1;
        }
      }
      return count;
    },

    getPendingBlobCount(): number {
      return pendingBlobs.size;
    },

    getActiveSlotCount(): number {
      const ids = new Set<string>(activeInvocations);
      for (const entry of pendingBlobs.values()) {
        ids.add(entry.invocationId);
      }
      return ids.size;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const [, entry] of Array.from(pendingBlobs.entries())) {
        entry.resolve();
      }
      pendingBlobs.clear();
      activeInvocations.clear();
      runtime.dispose();
    },
  };
}
