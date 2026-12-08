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

async function readBoundedBlob(
  resp: Response,
  maxBytes: number,
  contentType: string,
): Promise<Blob> {
  const lenHeader = resp.headers?.get?.("content-length")?.trim();
  if (lenHeader && Number.isFinite(Number(lenHeader)) && Number(lenHeader) > maxBytes) {
    await resp.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error("COVER_TOO_LARGE"), { code: "COVER_TOO_LARGE" });
  }
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const view =
          value instanceof Uint8Array ? value : new Uint8Array(value);
        const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
        copy.set(view);
        total += copy.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw Object.assign(new Error("COVER_TOO_LARGE"), {
            code: "COVER_TOO_LARGE",
          });
        }
        chunks.push(copy);
      }
    } finally {
      reader.releaseLock?.();
    }
    return new Blob(chunks, { type: contentType || "image/jpeg" });
  }
  const blob = await resp.blob();
  if (blob.size > maxBytes) {
    throw Object.assign(new Error("COVER_TOO_LARGE"), { code: "COVER_TOO_LARGE" });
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
}

export interface CoverDownloadOutcome {
  ok: boolean;
  route: CoverDeliveryRoute | "fallback_extension" | "fallback_open_tab" | "failed";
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
  const extConnected = deps.isExtensionConnected
    ? await deps.isExtensionConnected().catch(() => false)
    : false;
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
        ? "This cover is referer-protected by its platform. Install the DokiTool Chrome extension to save it directly."
        : "该封面受平台防盗链保护，网页无法直连读取；安装 DokiTool Chrome 扩展即可一键保存。",
      "warning",
      5000,
    );
    deps.onRequireExtension?.();
    return { ok: false, route: "referer_blocked_needs_extension" };
  }

  const coverStem = buildCoverFilename({
    title: params.title,
    fallback: params.fallback,
    url: plan.url,
    index: params.index,
    total: params.total,
  }).replace(/\.[a-z0-9]{2,5}$/i, "");
  const coverIdSuffix = `${params.fallback || "cover"}-${params.index ?? 0}`;

  if (plan.route === "extension_direct" && deps.delegateToExtension) {
    const item = buildCoverMediaItem(
      plan.url,
      coverStem,
      isRefererBlockedWebImageUrl(plan.url),
      coverIdSuffix,
    );
    const accepted = await deps.delegateToExtension(item);
    return {
      ok: accepted,
      route: accepted ? "extension_direct" : "failed",
      filename: buildCoverFilename({
        title: params.title,
        fallback: params.fallback,
        url: plan.url,
        index: params.index,
        total: params.total,
      }),
    };
  }

  if (plan.route === "cors_blocked_open_tab") {
    const fallbackName = buildCoverFilename({
      title: params.title,
      fallback: params.fallback,
      url: plan.url,
      index: params.index,
      total: params.total,
    });
    const opened = triggerDl(plan.url, fallbackName, true);
    deps.showToast(
      opened
        ? isEn
          ? "Cover host restricts cross-origin download — opened in a new tab (right-click to save), or use the Chrome extension for one-click saving."
          : "该封面源限制跨域直下，已在新标签页打开（右键图片另存即可），或安装 Chrome 扩展一键保存。"
        : isEn
          ? "Cover host restricts cross-origin download and popup was blocked — copy the cover URL to open and save."
          : "该封面源限制跨域直下且新标签页被浏览器拦截，请点击「复制封面」在新标签打开保存。",
      "info",
      5000,
    );
    return { ok: opened, route: "cors_blocked_open_tab", filename: fallbackName };
  }

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const urlApi = deps.urlApi ?? (typeof URL !== "undefined" ? URL : undefined);
  const maxBytes = deps.maxBytes ?? MAX_COVER_IMAGE_BYTES;

  try {
    if (typeof fetchImpl !== "function" || !urlApi || typeof urlApi.createObjectURL !== "function") {
      throw new TypeError("Blob fetch unavailable");
    }
    const resp = await fetchImpl(plan.url, {
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!resp.ok) {
      throw Object.assign(new Error(`HTTP ${resp.status}`), {
        code: "COVER_HTTP_ERROR",
        status: resp.status,
      });
    }
    const contentType = resp.headers?.get?.("content-type") || "";
    if (/^\s*text\/html\b/i.test(contentType)) {
      throw Object.assign(new Error("Unexpected HTML response"), {
        code: "COVER_INVALID_MIME",
      });
    }
    const blob = await readBoundedBlob(resp, maxBytes, contentType);
    if (blob.size === 0) {
      throw Object.assign(new Error("Empty cover response"), {
        code: "COVER_EMPTY",
      });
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
    triggerDl(blobUrl, filename, false);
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
      isEn ? `Saved cover: ${filename}` : `已保存封面：${filename}`,
      "success",
    );
    return { ok: true, route: "web_blob_fetch", filename };
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "COVER_TOO_LARGE") {
      deps.showToast(
        isEn
          ? "Cover image exceeds the 25 MiB safety limit."
          : "封面文件超过 25 MiB 安全上限，已中止下载。",
        "warning",
      );
      return { ok: false, route: "failed" };
    }
    // Unexpected CORS/network block on a host not listed in static hints:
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
        return {
          ok: true,
          route: "fallback_extension",
          filename: buildCoverFilename({
            title: params.title,
            fallback: params.fallback,
            url: plan.url,
            index: params.index,
            total: params.total,
          }),
        };
      }
    }
    const fallbackName = buildCoverFilename({
      title: params.title,
      fallback: params.fallback,
      url: plan.url,
      index: params.index,
      total: params.total,
    });
    const opened = triggerDl(plan.url, fallbackName, true);
    deps.showToast(
      opened
        ? isEn
          ? "Direct cover fetch was blocked by the source — opened in a new tab to save."
          : "封面直连下载受源站限制，已在新标签页打开，右键保存即可。"
        : isEn
          ? "Failed to fetch cover directly — copy the cover URL to open in a new tab."
          : "无法直接下载该封面，可点击「复制封面」后在新标签页打开保存。",
      "warning",
      5000,
    );
    return {
      ok: opened,
      route: opened ? "fallback_open_tab" : "failed",
      filename: fallbackName,
    };
  }
}
