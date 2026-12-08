import {
  deliveryRoutes,
  readyItem,
  readyVariant,
  getDownloadTarget,
  requiredCapabilities,
  sourceAvailable,
  sourceUrl,
} from "../../utils/mediaContract";
import {
  buildCanonicalVariantDescriptor,
  extractWhitelistedMuxVariants,
  isAudioOnlyVariant,
  resolveVariantResolution,
  resolveWhitelistedExtensionHlsRoutes,
  resolveWhitelistedExtensionMuxSpec,
  resolveWhitelistedExtensionSplitMuxSpec,
  sortVariantsCanonical,
  summarizeMuxVariants,
  type MuxTierSummary,
} from "../../core/media";
import type { Attachment, ReadyVariant } from "../../types/media";
import {
  t,
  resolveYouTubeHighResTier,
  resolveYouTubeDownloadTier,
  resolveYouTubeAudioFormatLabel,
} from "./resultI18n";
export { formatYouTubeMuxOptionSize } from "../../core/media/resultFormatters";

export function buildAllQualityOptions(
  currentItem: any,
  currentSelection: any,
  currentTarget: any,
  context: { apiOrigin: string },
  options?: {
    allowExtensionDashMux?: boolean;
    allowExtensionHls?: boolean;
    muxPairsByVariantId?: ReadonlyMap<string, unknown>;
    attachments?: ReadonlyArray<Attachment>;
  },
) {
  if (!readyItem(currentItem)) return [];
  const allowExtensionDashMux = Boolean(options?.allowExtensionDashMux);
  const allowExtensionHls = Boolean(options?.allowExtensionHls);
  const muxPairs = options?.muxPairsByVariantId;
  const itemAttachments = options?.attachments ?? [];
  const rawOptions = currentItem.variants.map((variant: any) => {
    const active =
      (currentSelection?.variant_id || currentItem.default?.variant_id) ===
      variant.id;
    const source =
      readyVariant(variant) && variant.delivery.kind === "file"
        ? variant.delivery.sources.find(
            (src: any) =>
              active &&
              sourceAvailable(src) &&
              src.id ===
                (currentSelection
                  ? currentSelection.source_id
                  : currentItem.default?.source_id),
          ) ||
          variant.delivery.sources.find((src: any) => sourceAvailable(src)) ||
          variant.delivery.sources[0]
        : null;
    const hlsScope =
      readyVariant(variant) && variant.delivery.kind === "hls"
        ? variant.delivery.scope === "single"
          ? "single"
          : "adaptive"
        : undefined;
    const whitelistedHlsRoutes =
      hlsScope !== undefined
        ? resolveWhitelistedExtensionHlsRoutes(variant, context)
        : null;
    const whitelistedHls = Boolean(
      whitelistedHlsRoutes && whitelistedHlsRoutes.length > 0,
    );
    const extensionHls = Boolean(allowExtensionHls && whitelistedHls);
    const lockedAdaptiveHls = Boolean(
      hlsScope === "adaptive" && whitelistedHls && !allowExtensionHls,
    );
    const downloadTarget = getDownloadTarget(
      currentItem,
      {
        variant_id: variant.id,
        ...(source?.id ? { source_id: source.id } : {}),
      },
      {
        ...context,
        allowAdaptiveHls: extensionHls,
      },
    );
    const clientSplitMux = Boolean(variant?.id && muxPairs?.has(variant.id));
    const rawDashMux = readyVariant(variant)
      ? resolveWhitelistedExtensionMuxSpec(variant, context)
      : null;
    const splitDashMux =
      !rawDashMux &&
      !clientSplitMux &&
      currentItem.type === "video" &&
      readyVariant(variant) &&
      variant.delivery.kind === "file" &&
      variant.metadata?.has_audio === false
        ? resolveWhitelistedExtensionSplitMuxSpec(
            variant,
            currentItem.variants,
            itemAttachments,
            context,
            undefined,
            currentItem.id,
          )
        : null;
    const dashMux = rawDashMux ?? splitDashMux;
    const extensionMux = Boolean(allowExtensionDashMux && dashMux);
    const isActive =
      extensionMux || extensionHls
        ? active
        : active &&
          currentTarget?.kind === downloadTarget.kind &&
          (downloadTarget.kind !== "file" ||
            currentTarget.url === downloadTarget.url);
    const downloadable =
      ["file", "hls", "segments", "pair"].includes(downloadTarget.kind) ||
      extensionMux ||
      extensionHls;
    let streamCopyUrl = "";
    if (
      !downloadable &&
      readyVariant(variant) &&
      (variant.delivery.kind === "hls" || variant.delivery.kind === "dash")
    ) {
      try {
        const routes = deliveryRoutes(variant.delivery.sources, context);
        if (routes.length > 0) {
          streamCopyUrl = routes[0];
        } else {
          const fallbackSource = variant.delivery.sources.find(
            (src: any) => src?.availability !== "unavailable",
          );
          if (fallbackSource) {
            streamCopyUrl = sourceUrl(fallbackSource, context);
          }
        }
      } catch {
        streamCopyUrl = "";
      }
    }
    return {
      variant,
      source: downloadTarget.kind === "file" ? downloadTarget.source : source,
      active: isActive,
      downloadTarget,
      dashMux,
      extensionMux,
      extensionHls,
      whitelistedHls,
      ...(hlsScope ? { hlsScope } : {}),
      lockedAdaptiveHls,
      clientSplitMux,
      downloadable,
      ...(streamCopyUrl ? { streamCopyUrl } : {}),
      capabilities: readyVariant(variant)
        ? requiredCapabilities(variant.delivery)
        : [],
    };
  });

  return sortVariantsCanonical(rawOptions, (option, originalIndex) => {
    const hasActiveMuxPair = Boolean(
      option.extensionMux ||
        (option.variant?.id && muxPairs?.has(option.variant.id)),
    );
    const meta =
      option.variant?.state !== "deferred" ? option.variant?.metadata : undefined;
    const isAudioOnly = isAudioOnlyVariant(option.variant);
    const effectiveHasAudio = isAudioOnly
      ? true
      : hasActiveMuxPair || option.extensionHls
        ? true
        : meta?.has_audio !== false;
    return buildCanonicalVariantDescriptor({
      variant: option.variant,
      downloadable: option.downloadable,
      isAudioOnly,
      effectiveHasAudio,
      sizeBytes: option.source?.size_bytes,
      originalIndex,
    });
  });
}

export function formatHeaderReadyStatus(
  version: string | null | undefined,
  locale?: string,
): string {
  const ver = version ? `v${version}` : "";
  if (locale === "en") {
    return ver
      ? `Extension ${ver} Ready · Lossless Mux`
      : "Extension Ready · Lossless Mux";
  }
  return ver
    ? `扩展 ${ver} 已就绪 · 无损合流`
    : "扩展已就绪 · 无损合流";
}

export function formatHeaderReadyTitle(
  version: string | null | undefined,
  locale?: string,
): string {
  const ver = version ? ` (v${version})` : "";
  return locale === "en"
    ? `DokiTool Extension${ver} is ready: zero-cookie local parsing & background lossless audio/video muxing.`
    : `DokiTool 扩展${ver}已就绪：零 Cookie 本地解析，高画质下载自动后台无损合流原声至浏览器默认下载目录。`;
}

export interface PlayerPreviewNoticeOptions {
  /** True when the player falls back to a compatible stream instead of playing the selected variant directly. */
  isCompatibleFallbackPreview?: boolean;
  /** Compact resolution/tier label of the fallback preview stream (e.g. "360p", "720p"). */
  previewQualityLabel?: string;
  /** True when the fallback preview stream carries audio (not silent). */
  previewHasAudio?: boolean;
}

/**
 * Derives a concise preview tier label (e.g. "360p", "720p", "1080p") for
 * compatible fallback preview transparency, matching SidePanel's compact badge style.
 */
export function resolveCompactPreviewQualityLabel(variant: any): string {
  if (!variant || variant.state === "deferred") return "";
  const res = resolveVariantResolution(variant);
  if (res.resolutionTier >= 4320) return "8K";
  if (res.resolutionTier >= 2160) return "4K";
  if (res.resolutionTier >= 1440) return "2K";
  if (res.resolutionTier > 0) return `${res.resolutionTier}p`;
  const rawLabel = typeof variant.label === "string" ? variant.label.trim() : "";
  const match = /\b(\d{3,4}p(?:\d{2})?|[248]K)\b/i.exec(rawLabel);
  return match ? match[1] : "";
}

export function buildPlayerQualityTagText(
  activeVariant: any,
  baseLabel: string,
  hasActiveMuxPair: boolean,
  locale?: string,
  previewOptions?: PlayerPreviewNoticeOptions,
): string {
  if (!activeVariant) return "";
  const isFallbackPreview = Boolean(previewOptions?.isCompatibleFallbackPreview);
  if (!hasActiveMuxPair && !isFallbackPreview) return baseLabel;
  const tokens: string[] = [];
  const addToken = (tok: string) => {
    const tVal = String(tok || "").trim();
    if (!tVal) return;
    if (
      !tokens.some((existing) => existing.toLowerCase() === tVal.toLowerCase())
    ) {
      tokens.push(tVal);
    }
  };
  const parenParts: string[] = [];
  const outside = baseLabel
    .replace(/\s*[（(]([^()（）]*)[)）]/g, (_m, inner) => {
      for (const part of String(inner).split(/\s*[·•,，]\s*/)) {
        parenParts.push(part);
      }
      return "";
    })
    .trim();
  for (const part of outside.split(/\s*[·•]\s*/)) addToken(part);
  for (const part of parenParts) addToken(part);
  const highTier = resolveYouTubeHighResTier(activeVariant);
  if (highTier) {
    // Deduplicate stale/conflicting resolution tier badges (e.g. `4K` + `8K` on 4320p60).
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (/^[248]k$/i.test(tokens[i]) && tokens[i].toUpperCase() !== highTier) {
        tokens.splice(i, 1);
      }
    }
    addToken(highTier);
  }
  const specPrefix = tokens.join(" · ") || baseLabel;
  if (isFallbackPreview && previewOptions?.previewHasAudio !== false) {
    const previewTier = String(previewOptions?.previewQualityLabel || "").trim();
    const showDistinctPreviewTier =
      Boolean(previewTier) &&
      previewTier.toLowerCase() !== specPrefix.toLowerCase();
    if (showDistinctPreviewTier) {
      return locale === "en"
        ? `${specPrefix} (Preview ${previewTier} · Lossless mux on download)`
        : `${specPrefix}（预览 ${previewTier} · 下载无损合流）`;
    }
    return locale === "en"
      ? `${specPrefix} (Compat preview · Lossless mux on download)`
      : `${specPrefix}（兼容流预览 · 下载无损合流）`;
  }
  return locale === "en"
    ? `${specPrefix} (Silent preview · Audio included on download)`
    : `${specPrefix}（预览无声 · 下载含音频）`;
}

export function resolvePrimaryDownloadCtaLabel(params: {
  locale?: string;
  needsQualitySelection: boolean;
  isActiveYouTubeSplitVideo: boolean;
  hasActiveYouTubeMuxPair: boolean;
  isActiveYouTubeAudioOnly: boolean;
  hasActiveExtensionMux?: boolean;
  activeVariant: any;
}): string {
  if (params.needsQualitySelection) {
    return t(params.locale, "selectQualityFirst");
  }
  if (params.isActiveYouTubeSplitVideo && params.hasActiveYouTubeMuxPair) {
    const tier = resolveYouTubeDownloadTier(params.activeVariant);
    if (tier) {
      return t(params.locale, "downloadTierWithAudio").replace("{tier}", tier);
    }
    return t(params.locale, "downloadWithAudio");
  }
  if (params.isActiveYouTubeAudioOnly) {
    const fmt = resolveYouTubeAudioFormatLabel(params.activeVariant);
    if (fmt) {
      return t(params.locale, "downloadAudioFormat").replace("{format}", fmt);
    }
    return t(params.locale, "downloadAudio");
  }
  if (
    !params.hasActiveExtensionMux &&
    params.activeVariant?.metadata?.has_audio === false &&
    !isAudioOnlyVariant(params.activeVariant)
  ) {
    return t(params.locale, "downloadSilentVideo");
  }
  return t(params.locale, "downloadSingle");
}

export type BilibiliDashSummary = MuxTierSummary;

export function extractMuxVariants(
  currentItem: any,
  context?: { apiOrigin?: string },
): ReadyVariant[] {
  return extractWhitelistedMuxVariants(currentItem, context);
}

export function summarizeMuxTiers(
  variants: ReadyVariant[],
): MuxTierSummary | null {
  return summarizeMuxVariants(variants);
}

/**
 * Capability-driven mux variant extractor (retained alias for backwards compatibility;
 * no longer restricts to any single platform name).
 */
export function extractBilibiliDashMuxVariants(
  _platform: string | undefined,
  currentItem: any,
  context?: { apiOrigin?: string },
): ReadyVariant[] {
  return extractWhitelistedMuxVariants(currentItem, context);
}

export function summarizeBilibiliDashMuxVariants(
  variants: ReadyVariant[],
): MuxTierSummary | null {
  return summarizeMuxVariants(variants);
}
