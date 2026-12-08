/**
 * Pure-Web video/audio cover image download helper.
 *
 * Uses `fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" })` ->
 * `Blob` -> same-origin `blob:` `<a download>` so Chrome performs a real file
 * download instead of ignoring cross-origin `download` attributes and navigating
 * away from the SPA. For Referer-blocked or CORS-blocked cover CDNs, delegates
 * cleanly to a connected DokiTool extension or falls back honestly.
 */
import {
  filterWhitelistedExtensionRoutes,
  isCorsBlockedDirectUrl,
  isRefererBlockedWebImageUrl,
} from "../../core/media";
import type { MediaItem, ToastType } from "../../types/media";
import { buildMediaFilename } from "../../utils/videoFilename";
import { triggerBrowserDownload } from "./helpers";

export const MAX_COVER_IMAGE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_COVER_FETCH_TIMEOUT_MS = 20_000;

export type CoverDeliveryRoute =
  | "invalid"
  | "web_blob_fetch"
  | "extension_direct"
  | "referer_blocked_needs_extension"
  | "cors_blocked_open_tab";

const MIME_TO_EXT: ReadonlyArray<[string, string]> = [
  ["image/jpeg", "jpg"],
  ["image/jpg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/avif", "avif"],
  ["image/bmp", "bmp"],
];

const URL_IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|avif|bmp)(?:$|[/?#])/i;

export function sanitizeHttpCoverUrl(rawUrl: string | null | undefined): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password
    ) {
      return "";
    }
    return parsed.href;
  } catch {
    return "";
  }
}

export function inferCoverImageExtension(
  rawUrl: string,
  contentType?: string | null,
): string {
  const normalizedType = String(contentType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  for (const [mime, ext] of MIME_TO_EXT) {
    if (normalizedType === mime) return ext;
  }
  try {
    const parsed = new URL(rawUrl);
    const match = URL_IMAGE_EXT_RE.exec(parsed.pathname);
    if (match) {
      const ext = match[1].toLowerCase();
      return ext === "jpeg" ? "jpg" : ext;
    }
  } catch {
    // Fall through to default extension
  }
  return "jpg";
}

export function buildCoverFilename(params: {
  title?: string;
  fallback: string;
  url: string;
  contentType?: string | null;
  index?: number;
  total?: number;
}): string {
  return buildMediaFilename({
    title: params.title,
    index: params.index,
    total: params.total,
    suffix: "cover",
    fallback: params.fallback || "cover",
    extension: inferCoverImageExtension(params.url, params.contentType),
  });
}

export function classifyWebCoverDelivery(
  rawUrl: string | null | undefined,
  options: {
    isExtensionConnected: boolean;
    apiContext: { apiOrigin: string };
  },
): { route: CoverDeliveryRoute; url: string; whitelistedForExtension: boolean } {
  const url = sanitizeHttpCoverUrl(rawUrl);
  if (!url) {
    return { route: "invalid", url: "", whitelistedForExtension: false };
  }
  const whitelistedForExtension =
    filterWhitelistedExtensionRoutes([url], options.apiContext).length > 0;
  if (isRefererBlockedWebImageUrl(url)) {
    return {
      route:
        options.isExtensionConnected && whitelistedForExtension
          ? "extension_direct"
          : "referer_blocked_needs_extension",
      url,
      whitelistedForExtension,
    };
  }
  if (isCorsBlockedDirectUrl(url)) {
    return {
      route:
        options.isExtensionConnected && whitelistedForExtension
          ? "extension_direct"
          : "cors_blocked_open_tab",
      url,
      whitelistedForExtension,
    };
  }
  return { route: "web_blob_fetch", url, whitelistedForExtension };
}

export function buildCoverMediaItem(
  url: string,
  title?: string,
  refererBlocked = false,
  idSuffix = "primary",
): MediaItem {
  const ext = inferCoverImageExtension(url);
  const mimeType =
    MIME_TO_EXT.find(([, mapped]) => mapped === ext)?.[0] ?? "image/jpeg";
  const cleanTitle = title?.trim();
  const coverTitle = cleanTitle
    ? cleanTitle.endsWith("_cover")
      ? cleanTitle
      : `${cleanTitle}_cover`
    : "cover";
  const safeIdSuffix =
    String(idSuffix || "primary")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .slice(0, 48) || "primary";
  return {
    id: `cover-${safeIdSuffix}`,
    type: "image",
    title: coverTitle,
    variants: [
      {
        id: "cover",
        metadata: {
          extension: ext,
          mime_type: mimeType,
          evidence: "unknown",
        },
        delivery: {
          kind: "file",
          sources: [
            {
              id: "cover-src",
              url,
              access: "direct",
              browser_fetch: refererBlocked ? "blocked" : "allowed",
            },
          ],
        },
      },
    ],
    default: {
      variant_id: "cover",
      source_id: "cover-src",
      url,
    },
  };
}

function createCoverError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function abortReasonOf(signal: AbortSignal): Error & { code: string } {
  const reason = signal.reason as { code?: string; message?: string } | undefined;
  if (reason && typeof reason.code === "string") {
    return reason as Error & { code: string };
  }
  return createCoverError("Cover download aborted", "COVER_ABORTED");
}

async function readBoundedBlob(
  resp: Response,
  maxBytes: number,
  contentType: string,
  signal?: AbortSignal,
): Promise<Blob> {
  if (signal?.aborted) {
    await resp.body?.cancel?.().catch(() => {});
    throw abortReasonOf(signal);
  }
  const lenHeader = resp.headers?.get?.("content-length")?.trim();
  if (lenHeader && Number.isFinite(Number(lenHeader)) && Number(lenHeader) > maxBytes) {
    await resp.body?.cancel?.().catch(() => {});
    throw createCoverError("COVER_TOO_LARGE", "COVER_TOO_LARGE");
  }
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    let onAbort: (() => void) | undefined;
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            void reader.cancel().catch(() => {});
            reject(abortReasonOf(signal));
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        })
      : null;
    try {
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw abortReasonOf(signal);
        }
        const readPromise = reader.read();
        if (abortPromise) {
          readPromise.catch(() => {});
        }
        const readResult = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        const { done, value } = readResult;
        if (done) break;
        const view =
          value instanceof Uint8Array ? value : new Uint8Array(value);
        const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
        copy.set(view);
        total += copy.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw createCoverError("COVER_TOO_LARGE", "COVER_TOO_LARGE");
        }
        chunks.push(copy);
      }
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore lock release errors while reader.cancel() settles
      }
    }
    return new Blob(chunks, { type: contentType || "image/jpeg" });
  }
  let onBlobAbort: (() => void) | undefined;
  const blobAbortPromise = signal
    ? new Promise<never>((_, reject) => {
        onBlobAbort = () => reject(abortReasonOf(signal));
        if (signal.aborted) {
          onBlobAbort();
        } else {
          signal.addEventListener("abort", onBlobAbort, { once: true });
        }
      })
    : null;
  let blob: Blob;
  try {
    const blobPromise = resp.blob();
    if (blobAbortPromise) {
      blobPromise.catch(() => {});
    }
    blob = blobAbortPromise
      ? await Promise.race([blobPromise, blobAbortPromise])
      : await blobPromise;
  } finally {
    if (signal && onBlobAbort) {
      signal.removeEventListener("abort", onBlobAbort);
    }
  }
  if (blob.size > maxBytes) {
    throw createCoverError("COVER_TOO_LARGE", "COVER_TOO_LARGE");
  }
  return blob;
}

export interface CoverDownloadDeps {
  apiContext: { apiOrigin: string };
  getLocale: () => string;
  showToast: (message: string, type?: ToastType, duration?: number) => unknown;
  isExtensionConnected?: () => Promise<boolean>;
  onRequireExtension?: () => void;
  delegateToExtension?: (item: MediaItem) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  triggerDownload?: typeof triggerBrowserDownload;
  urlApi?: Pick<typeof URL, "createObjectURL" | "revokeObjectURL">;
  scheduleRevoke?: (fn: () => void, delayMs: number) => unknown;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CoverDownloadOutcome {
  ok: boolean;
  route:
    | CoverDeliveryRoute
    | "fallback_extension"
    | "fallback_open_tab"
    | "timed_out"
    | "cancelled"
    | "failed";
  filename?: string;
}

export async function downloadWebCoverAsset(
  params: {
    url: string | null | undefined;
    title?: string;
    fallback: string;
    index?: number;
    total?: number;
  },
  deps: CoverDownloadDeps,
): Promise<CoverDownloadOutcome> {
  const isEn = deps.getLocale() === "en";
  if (deps.signal?.aborted) {
    return { ok: false, route: "cancelled" };
  }
  const extConnected = deps.isExtensionConnected
    ? await deps.isExtensionConnected().catch(() => false)
    : false;
  if (deps.signal?.aborted) {
    return { ok: false, route: "cancelled" };
  }
  const plan = classifyWebCoverDelivery(params.url, {
    isExtensionConnected: extConnected,
    apiContext: deps.apiContext,
  });

  if (plan.route === "invalid") {
    deps.showToast(
      isEn ? "No valid cover image URL available" : "当前作品暂无可下载的封面链接",
      "warning",
    );
    return { ok: false, route: "invalid" };
  }

  const triggerDl = deps.triggerDownload ?? triggerBrowserDownload;

  if (plan.route === "referer_blocked_needs_extension") {
    deps.showToast(
      isEn
        ? "This cover is referer-protected by its platform and cannot be fetched directly on Web. Install the DokiTool Chrome extension to download it via the extension queue."
        : "该封面受平台防盗链保护，网页无法直连读取；安装 DokiTool Chrome 扩展即可通过扩展队列下载。",
      "warning",
      5000,
    );
    deps.onRequireExtension?.();
    return { ok: false, route: "referer_blocked_needs_extension" };
  }

  const defaultFilename = buildCoverFilename({
    title: params.title,
    fallback: params.fallback,
    url: plan.url,
    index: params.index,
    total: params.total,
  });
  const coverStem = defaultFilename.replace(/\.[a-z0-9]{2,5}$/i, "");
  const coverIdSuffix = `${params.fallback || "cover"}-${params.index ?? 0}`;

  if (plan.route === "extension_direct" && deps.delegateToExtension) {
    const item = buildCoverMediaItem(
      plan.url,
      coverStem,
      isRefererBlockedWebImageUrl(plan.url),
      coverIdSuffix,
    );
    const accepted = await deps.delegateToExtension(item);
    if (accepted) {
      deps.showToast(
        isEn
          ? `Cover queued in the Chrome extension: ${defaultFilename}`
          : `已将封面加入扩展下载队列：${defaultFilename}`,
        "info",
      );
    }
    return {
      ok: accepted,
      route: accepted ? "extension_direct" : "failed",
      filename: defaultFilename,
    };
  }

  if (plan.route === "cors_blocked_open_tab") {
    const opened = triggerDl(plan.url, defaultFilename, true);
    deps.showToast(
      opened
        ? isEn
          ? "Cover host restricts direct Web download — opened in a new tab (right-click to save), or install the Chrome extension for one-click download."
          : "该封面源限制网页直下，已交由浏览器在新标签页打开（右键图片另存即可），或安装 Chrome 扩展一键下载。"
        : isEn
          ? "Cover host restricts direct Web download and the new tab was blocked — click \"Copy Cover URL\" to open and save it manually."
          : "该封面源限制网页直下且新标签页被拦截，请点击「复制封面链接」后手动打开保存。",
      "info",
      5000,
    );
    return { ok: opened, route: "cors_blocked_open_tab", filename: defaultFilename };
  }

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const urlApi = deps.urlApi ?? (typeof URL !== "undefined" ? URL : undefined);
  const maxBytes = deps.maxBytes ?? MAX_COVER_IMAGE_BYTES;
  const timeoutMs =
    typeof deps.timeoutMs === "number" &&
    Number.isFinite(deps.timeoutMs) &&
    deps.timeoutMs > 0
      ? deps.timeoutMs
      : DEFAULT_COVER_FETCH_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    controller.abort(
      deps.signal?.reason ?? createCoverError("Cover download cancelled", "COVER_ABORTED"),
    );
  };
  if (deps.signal) {
    if (deps.signal.aborted) {
      return { ok: false, route: "cancelled" };
    }
    deps.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    controller.abort(createCoverError("Cover fetch timed out", "COVER_TIMEOUT"));
  }, timeoutMs);

  try {
    if (typeof fetchImpl !== "function" || !urlApi || typeof urlApi.createObjectURL !== "function") {
      throw new TypeError("Blob fetch unavailable");
    }
    const fetchPromise = Promise.resolve().then(() =>
      fetchImpl(plan.url, {
        method: "GET",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      }),
    );
    fetchPromise.then(
      (lateResp) => {
        if (controller.signal.aborted) {
          void lateResp?.body?.cancel?.().catch(() => {});
        }
      },
      () => {},
    );
    const resp = await new Promise<Response>((resolve, reject) => {
      const onFetchAbort = () => reject(abortReasonOf(controller.signal));
      if (controller.signal.aborted) {
        onFetchAbort();
        return;
      }
      controller.signal.addEventListener("abort", onFetchAbort, { once: true });
      fetchPromise.then(
        (value) => {
          controller.signal.removeEventListener("abort", onFetchAbort);
          resolve(value);
        },
        (err) => {
          controller.signal.removeEventListener("abort", onFetchAbort);
          reject(err);
        },
      );
    });
    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`HTTP ${resp.status}`), {
        code: "COVER_HTTP_ERROR",
        status: resp.status,
      });
    }
    const contentType = resp.headers?.get?.("content-type") || "";
    if (/^\s*text\/html\b/i.test(contentType)) {
      await resp.body?.cancel?.().catch(() => {});
      throw createCoverError("Unexpected HTML response", "COVER_INVALID_MIME");
    }
    const blob = await readBoundedBlob(
      resp,
      maxBytes,
      contentType,
      controller.signal,
    );
    if (blob.size === 0) {
      throw createCoverError("Empty cover response", "COVER_EMPTY");
    }
    const filename = buildCoverFilename({
      title: params.title,
      fallback: params.fallback,
      url: plan.url,
      contentType: blob.type || contentType,
      index: params.index,
      total: params.total,
    });
    const blobUrl = urlApi.createObjectURL(blob);
    const started = triggerDl(blobUrl, filename, false);
    if (!started) {
      try {
        urlApi.revokeObjectURL?.(blobUrl);
      } catch {
        // Ignore cleanup errors
      }
      deps.showToast(
        isEn
          ? "Browser did not start the cover download — retry or click \"Copy Cover URL\" to open it manually."
          : "浏览器未能发起封面下载，请重试或点击「复制封面链接」手动打开。",
        "warning",
        5000,
      );
      return { ok: false, route: "failed", filename };
    }
    const scheduleRevoke =
      deps.scheduleRevoke ??
      ((fn: () => void, ms: number) => {
        const timer = setTimeout(fn, ms) as { unref?: () => void };
        timer?.unref?.();
      });
    scheduleRevoke(() => {
      try {
        urlApi.revokeObjectURL?.(blobUrl);
      } catch {
        // Ignore cleanup errors
      }
    }, 45_000);
    deps.showToast(
      isEn
        ? `Browser download started for cover: ${filename}`
        : `已发起浏览器下载封面：${filename}`,
      "success",
    );
    return { ok: true, route: "web_blob_fetch", filename };
  } catch (err: unknown) {
    const errObj = err as { code?: string; name?: string } | null;
    const code = errObj?.code;
    if ((deps.signal?.aborted && !timedOut) || code === "COVER_ABORTED") {
      return { ok: false, route: "cancelled" };
    }
    if (timedOut || code === "COVER_TIMEOUT") {
      deps.showToast(
        isEn
          ? "Cover fetch timed out — retry or click \"Copy Cover URL\" to open and save it manually."
          : "封面抓取超时，请重试或点击「复制封面链接」手动打开保存。",
        "warning",
        5000,
      );
      return { ok: false, route: "timed_out" };
    }
    if (code === "COVER_TOO_LARGE") {
      deps.showToast(
        isEn
          ? "Cover image exceeds the 25 MiB safety limit; download aborted."
          : "封面文件超过 25 MiB 安全上限，已中止下载。",
        "warning",
      );
      return { ok: false, route: "failed" };
    }
    // Unexpected CORS/network/HTTP block on a host not listed in static hints:
    // try extension delegation first, then honest new-tab open (never navigate away).
    if (extConnected && plan.whitelistedForExtension && deps.delegateToExtension) {
      const item = buildCoverMediaItem(
        plan.url,
        coverStem,
        isRefererBlockedWebImageUrl(plan.url),
        coverIdSuffix,
      );
      const accepted = await deps.delegateToExtension(item);
      if (accepted) {
        deps.showToast(
          isEn
            ? `Cover queued in the Chrome extension: ${defaultFilename}`
            : `已将封面加入扩展下载队列：${defaultFilename}`,
          "info",
        );
        return {
          ok: true,
          route: "fallback_extension",
          filename: defaultFilename,
        };
      }
    }
    const opened = triggerDl(plan.url, defaultFilename, true);
    const isUpstreamPayloadError =
      code === "COVER_HTTP_ERROR" ||
      code === "COVER_INVALID_MIME" ||
      code === "COVER_EMPTY";
    deps.showToast(
      opened
        ? isUpstreamPayloadError
          ? isEn
            ? "Cover URL returned an unexpected response — opened in a new tab; right-click to save if it loads."
            : "封面源返回异常响应，已交由浏览器在新标签页打开，如可正常预览请右键另存。"
          : isEn
            ? "Direct cover fetch failed (possibly restricted by source CORS) — opened in a new tab to save."
            : "封面直连抓取失败（可能受源站跨域限制），已交由浏览器在新标签页打开，右键保存即可。"
        : isEn
          ? "Unable to fetch this cover directly and the new tab was blocked — click \"Copy Cover URL\" to open it manually."
          : "无法直接抓取该封面且新标签页被拦截，请点击「复制封面链接」后手动打开保存。",
      "warning",
      5000,
    );
    return {
      ok: opened,
      route: opened ? "fallback_open_tab" : "failed",
      filename: defaultFilename,
    };
  } finally {
    clearTimeout(timeoutTimer);
    if (deps.signal) {
      deps.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
