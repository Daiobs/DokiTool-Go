import type {
  Delivery,
  MediaItem,
  MediaSelection,
  Source,
} from "../../types/media";
import {
  availableSources,
  getDownloadTarget,
  readyItem,
  readyVariant,
  resourceSource,
  sourceAvailable,
  sourcesOf,
  type DownloadTarget,
  type TargetContext,
} from "../../utils/mediaContract";
import { isCorsBlockedDirectUrl, isTbvideoVideoItem } from "./cdnTransportHints";

/**
 * Single Source of Truth for Web-browser ZIP capability pre-checking
 * (streaming OPFS disk sink with append-only Blob fallback, capped at 500 MiB).
 *
 * Shared by ResultSection UI visibility/hints and archive.ts execution guards
 * so button state and click execution can never drift apart. Pure module:
 * zero DOM, zero `chrome.*`, zero platform-name hardcoding.
 */

export const MAX_WEB_ZIP_ARCHIVE_BYTES = 500 * 1024 * 1024;
export const MAX_WEB_ZIP_DEFERRED_ITEMS = 8;

export type WebZipBlockReason =
  | "empty"
  | "cors_or_referer_blocked"
  | "requires_mux"
  | "deferred_with_complex_media"
  | "too_many_deferred"
  | "size_limit_exceeded"
  | "unavailable_or_expired"
  | "unsupported_target";

export interface WebZipBatchEntry {
  item: MediaItem;
  choice?: MediaSelection | null;
  target?: DownloadTarget | null;
}

export interface WebZipCapabilityDecision {
  eligible: boolean;
  reason: WebZipBlockReason | null;
  deferredCount: number;
  knownBytes: number;
  hasUnknownSize: boolean;
  canOfferExtensionFallback: boolean;
}

export interface WebZipTargetCheck {
  ok: boolean;
  reason: WebZipBlockReason | null;
  deferred: boolean;
  knownBytes: number;
  hasUnknownSize: boolean;
}

function isSourceBlockedForWebZip(source: Source | undefined | null): boolean {
  if (!source) return false;
  if (source.browser_fetch === "blocked") return true;
  if (typeof source.url === "string" && isCorsBlockedDirectUrl(source.url)) {
    return true;
  }
  return Array.isArray(source.fallback_urls)
    ? source.fallback_urls.some((url) => isCorsBlockedDirectUrl(url))
    : false;
}

function isFileTargetBlockedForWebZip(
  target: Extract<DownloadTarget, { kind: "file" }>,
): boolean {
  return (
    target.source?.browser_fetch === "blocked" ||
    isCorsBlockedDirectUrl(target.url) ||
    (target.routes || []).some((route) => isCorsBlockedDirectUrl(route))
  );
}

function isDeliveryBlockedForWebZip(
  delivery: Delivery,
  apiContext: TargetContext,
): boolean {
  const allSources = sourcesOf(delivery);
  const active = availableSources(allSources, apiContext.now);
  const toCheck = active.length ? active : allSources;
  return toCheck.some((src) => isSourceBlockedForWebZip(src));
}

function knownBytesForTarget(
  target: DownloadTarget,
  apiContext: TargetContext,
): { bytes: number; unknown: boolean } {
  if (target.kind === "file") {
    const primary = sourceAvailable(target.source, apiContext.now)
      ? target.source
      : target.variant.delivery.kind === "file"
        ? availableSources(target.variant.delivery.sources, apiContext.now)[0]
        : undefined;
    const size = primary?.size_bytes;
    if (typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
      return { bytes: size, unknown: false };
    }
    return { bytes: 0, unknown: true };
  }
  if (target.kind === "pair" && target.variant.delivery.kind === "pair") {
    let total = 0;
    let unknown = false;
    for (const res of target.variant.delivery.resources) {
      if (res.delivery.kind === "file") {
        const size = resourceSource(res, apiContext)?.size_bytes;
        if (typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
          total += size;
        } else {
          unknown = true;
        }
      } else {
        unknown = true;
      }
    }
    return { bytes: total, unknown };
  }
  return { bytes: 0, unknown: true };
}

/**
 * Evaluates a single resolved or pending item target for Web browser ZIP
 * eligibility (OPFS streaming sink with Blob fallback). Focuses strictly on the
 * item's selected/active target so an unselected optional sibling mux variant
 * does NOT disable safe ready file ZIPs.
 */
export function evaluateSingleTargetForWebZip(
  item: MediaItem,
  target: DownloadTarget,
  apiContext: TargetContext = {},
): WebZipTargetCheck {
  if (isTbvideoVideoItem(item)) {
    return {
      ok: false,
      reason: "cors_or_referer_blocked",
      deferred: false,
      knownBytes: 0,
      hasUnknownSize: false,
    };
  }
  if (target.kind === "needs_resolve") {
    return {
      ok: true,
      reason: null,
      deferred: true,
      knownBytes: 0,
      hasUnknownSize: true,
    };
  }
  if (target.kind === "unsupported") {
    const requiresMux =
      (target.requires || []).includes("mux") ||
      (readyItem(item) &&
        item.variants.some(
          (v) => readyVariant(v) && v.delivery.kind === "mux",
        ));
    return {
      ok: false,
      reason: requiresMux ? "requires_mux" : "unsupported_target",
      deferred: false,
      knownBytes: 0,
      hasUnknownSize: false,
    };
  }
  if (
    target.kind === "unavailable" ||
    target.kind === "invalid" ||
    target.kind === "needs_refresh"
  ) {
    return {
      ok: false,
      reason: "unavailable_or_expired",
      deferred: false,
      knownBytes: 0,
      hasUnknownSize: false,
    };
  }
  if (target.kind === "file") {
    if (isFileTargetBlockedForWebZip(target)) {
      return {
        ok: false,
        reason: "cors_or_referer_blocked",
        deferred: false,
        knownBytes: 0,
        hasUnknownSize: false,
      };
    }
    const { bytes, unknown } = knownBytesForTarget(target, apiContext);
    return {
      ok: true,
      reason: null,
      deferred: false,
      knownBytes: bytes,
      hasUnknownSize: unknown,
    };
  }
  if (target.kind === "pair" || target.kind === "hls" || target.kind === "segments") {
    if (isDeliveryBlockedForWebZip(target.variant.delivery, apiContext)) {
      return {
        ok: false,
        reason: "cors_or_referer_blocked",
        deferred: false,
        knownBytes: 0,
        hasUnknownSize: false,
      };
    }
    const { bytes, unknown } = knownBytesForTarget(target, apiContext);
    return {
      ok: true,
      reason: null,
      deferred: false,
      knownBytes: bytes,
      hasUnknownSize: unknown,
    };
  }
  return {
    ok: false,
    reason: "unsupported_target",
    deferred: false,
    knownBytes: 0,
    hasUnknownSize: false,
  };
}

/**
 * Inspects ready sibling items in the same work to decide whether unresolved
 * (`deferred`) episodes belong to a work with muxed or fetch-blocked streams
 * (e.g. Bilibili multi-P works where the ready episode ships both a fallback
 * file stream and referer-protected 1080p DASH mux variants).
 *
 * Intentionally does NOT short-circuit to `false` when a ready sibling's active
 * target happens to be `file` — sibling variant complexity is always inspected.
 */
export function workHasComplexOrBlockedReadySibling(
  allWorkItems: readonly MediaItem[] | null | undefined,
  selectionFor?: ((itemId: string) => MediaSelection | null) | null,
  apiContext: TargetContext = {},
): boolean {
  const items = allWorkItems || [];
  return items.some((item) => {
    if (!readyItem(item)) return false;
    if (isTbvideoVideoItem(item)) return true;
    const itemTarget = getDownloadTarget(
      item,
      selectionFor?.(item.id) || null,
      apiContext,
    );
    if (itemTarget.kind === "unsupported") return true;
    if (itemTarget.kind === "file" && isFileTargetBlockedForWebZip(itemTarget)) {
      return true;
    }
    return item.variants.some((variant) => {
      if (!readyVariant(variant)) return false;
      if (variant.delivery.kind === "mux") return true;
      return isDeliveryBlockedForWebZip(variant.delivery, apiContext);
    });
  });
}

const EXTENSION_FALLBACK_REASONS = new Set<WebZipBlockReason>([
  "cors_or_referer_blocked",
  "requires_mux",
  "deferred_with_complex_media",
  "too_many_deferred",
  "size_limit_exceeded",
]);

/**
 * Evaluates a selected batch snapshot for Web ZIP eligibility (OPFS streaming
 * sink with Blob fallback). Used identically by UI button visibility/hints and
 * click execution guards.
 */
export function evaluateWebZipBatchCapability(params: {
  entries: readonly WebZipBatchEntry[];
  allWorkItems?: readonly MediaItem[] | null;
  selectionFor?: ((itemId: string) => MediaSelection | null) | null;
  apiContext?: TargetContext;
  maxArchiveBytes?: number;
  maxDeferredItems?: number;
}): WebZipCapabilityDecision {
  const {
    entries,
    allWorkItems,
    selectionFor,
    apiContext = {},
    maxArchiveBytes = MAX_WEB_ZIP_ARCHIVE_BYTES,
    maxDeferredItems = MAX_WEB_ZIP_DEFERRED_ITEMS,
  } = params;

  if (!entries.length) {
    return {
      eligible: false,
      reason: "empty",
      deferredCount: 0,
      knownBytes: 0,
      hasUnknownSize: false,
      canOfferExtensionFallback: false,
    };
  }

  let deferredCount = 0;
  let knownBytes = 0;
  let hasUnknownSize = false;
  let firstHardBlock: WebZipBlockReason | null = null;

  for (const entry of entries) {
    const target =
      entry.target ||
      getDownloadTarget(entry.item, entry.choice ?? null, apiContext);
    const check = evaluateSingleTargetForWebZip(entry.item, target, apiContext);
    if (!check.ok && check.reason) {
      if (!firstHardBlock) {
        firstHardBlock = check.reason;
      }
      continue;
    }
    if (check.deferred) {
      deferredCount += 1;
      hasUnknownSize = true;
    } else {
      knownBytes += check.knownBytes;
      if (check.hasUnknownSize) hasUnknownSize = true;
    }
  }

  if (firstHardBlock) {
    return {
      eligible: false,
      reason: firstHardBlock,
      deferredCount,
      knownBytes,
      hasUnknownSize,
      canOfferExtensionFallback: EXTENSION_FALLBACK_REASONS.has(firstHardBlock),
    };
  }

  if (deferredCount > 0) {
    if (
      workHasComplexOrBlockedReadySibling(
        allWorkItems,
        selectionFor,
        apiContext,
      )
    ) {
      return {
        eligible: false,
        reason: "deferred_with_complex_media",
        deferredCount,
        knownBytes,
        hasUnknownSize: true,
        canOfferExtensionFallback: true,
      };
    }
    if (deferredCount > maxDeferredItems) {
      return {
        eligible: false,
        reason: "too_many_deferred",
        deferredCount,
        knownBytes,
        hasUnknownSize: true,
        canOfferExtensionFallback: true,
      };
    }
  }

  if (knownBytes > maxArchiveBytes) {
    return {
      eligible: false,
      reason: "size_limit_exceeded",
      deferredCount,
      knownBytes,
      hasUnknownSize,
      canOfferExtensionFallback: true,
    };
  }

  return {
    eligible: true,
    reason: null,
    deferredCount,
    knownBytes,
    hasUnknownSize,
    canOfferExtensionFallback: false,
  };
}

export function formatWebZipBlockedMessage(
  reason: WebZipBlockReason | null,
  locale?: string,
  surface: "ui" | "toast" | "ext_handoff" = "ui",
): string {
  if (!reason || reason === "empty") return "";
  const isEn = locale === "en";
  if (surface === "ext_handoff") {
    if (reason === "cors_or_referer_blocked") {
      return isEn
        ? "Browser CORS or referer restrictions block Web ZIP; handed off to the Chrome extension for item-by-item download."
        : "受浏览器 CORS 或防盗链限制无法打包 ZIP，已改为通过扩展逐项下载";
    }
    if (reason === "size_limit_exceeded") {
      return isEn
        ? "Selected total size exceeds the 500 MB Web ZIP limit; handed off to the Chrome extension for item-by-item download."
        : "所选文件超过 500 MB 网页 ZIP 上限，已改为通过扩展逐项下载";
    }
    return isEn
      ? "This batch requires episode resolution or muxing and cannot use Web ZIP; handed off to the Chrome extension for item-by-item download."
      : "该批量含未解析分集或需音视频合流，无法打包 ZIP，已改为通过扩展逐项下载";
  }
  switch (reason) {
    case "cors_or_referer_blocked":
      if (surface === "toast") {
        return isEn
          ? "Browser CORS or referer restrictions block Web ZIP; save items individually or install the official Chrome extension for batch downloads."
          : "该站点媒体受浏览器 CORS 或防盗链限制，暂不支持网页打包 ZIP；请逐项打开保存，或安装 DokiTool 扩展一键批量下载";
      }
      return isEn
        ? "Web ZIP is unavailable due to browser CORS or referer restrictions. Use the official Chrome extension for batch downloads, or save items individually."
        : "该站点媒体受浏览器 CORS 或防盗链限制，网页 ZIP 不适用；请使用官方 Chrome 扩展批量下载，或逐项打开保存。";
    case "requires_mux":
    case "deferred_with_complex_media":
      return isEn
        ? "Web ZIP is unavailable because this batch includes unresolved episodes or muxed streams. Use the official Chrome extension for batch downloads, or save the current ready item directly."
        : "该批量含未解析分集或需音视频合流，网页 ZIP 不适用；请使用官方 Chrome 扩展逐集/批量下载，或仅下载当前可直接保存的项目。";
    case "too_many_deferred":
      return isEn
        ? "Web ZIP is unavailable for large unresolved batches. Use the official Chrome extension for batch downloads, or select fewer ready items."
        : "该批量含大量未解析分集，网页 ZIP 不适用；请使用官方 Chrome 扩展逐集/批量下载，或减少勾选后仅下载已就绪项目。";
    case "size_limit_exceeded":
      return isEn
        ? "Selected known total size exceeds the 500 MB Web ZIP limit. Split your selection, save individually, or use the official Chrome extension."
        : "所选文件已知总大小超过 500 MB 网页 ZIP 上限，请分批勾选、单文件下载或使用官方 Chrome 扩展。";
    case "unavailable_or_expired":
    case "unsupported_target":
    default:
      return isEn
        ? "Selection contains unavailable or unsupported items for Web ZIP. Refresh items or save ready items directly."
        : "所选条目含暂不可用或不支持网页 ZIP 的目标，请刷新条目或仅下载当前可直接保存的项目。";
  }
}
