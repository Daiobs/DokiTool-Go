/**
 * Pure, host-free media analysis, capability classification, stats/filtering,
 * and multi-format export helpers for the Web Batch Parser (`/batch/`).
 *
 * Strictly zero Vue/Pinia/DOM dependencies and zero platform-name hardcoding
 * (100% driven by Unified-v1 delivery/metadata capabilities and extension state).
 */
import type {
  Attachment,
  MediaItem,
  MediaSelection,
  ReadyVariant,
  UnifiedMedia,
  YouTubeHelperState,
} from "../types/media";
import {
  availableSources,
  getDefaultDownloadTarget,
  getDownloadTarget,
  readyItem,
  readyVariant,
  resourceSource,
  sourceRoutes,
  sourceUrl,
  type TargetContext,
} from "../utils/mediaContract";
import {
  buildCanonicalVariantDescriptor,
  buildDirectFileRoutesWithTbvideo,
  inspectDirectFileExtensionTraits,
  isAudioOnlyVariant,
  isRefererBlockedWebImageUrl,
  resolvePreferredMediaTitle,
  resolveVariantResolution,
  resolveWhitelistedExtensionHlsRoutes,
  resolveWhitelistedExtensionMuxSpec,
  resolveWhitelistedExtensionSplitMuxSpec,
  sortVariantsCanonical,
} from "./media";
import { shouldAutoUpgradeDefaultVariant } from "./media/variantDefaultUpgrade";
import {
  OFFSCREEN_KIND_BRIDGE_MATRIX,
  hasClientExtensionCapability,
} from "./extensionRelease";
import { selectYouTubeMuxPair } from "../utils/youtube/muxSelector.js";

export type BatchMediaKind =
  | "video"
  | "image"
  | "album"
  | "live_photo"
  | "audio"
  | "mixed";

export type BatchDeliveryMode =
  | "direct_web"
  | "extension_ready"
  | "extension_required"
  | "unavailable";

export interface BatchExportResource {
  url: string;
  filenameHint: string;
  itemType: MediaItem["type"];
  qualityLabel: string;
  browserDirect: boolean;
}

export interface BatchMediaAnalysis {
  title: string;
  author: string;
  coverUrl: string;
  primaryKind: BatchMediaKind;
  hasVideo: boolean;
  hasImage: boolean;
  itemCount: number;
  readyItemCount: number;
  deferredItemCount: number;
  unavailableItemCount: number;
  videoCount: number;
  imageCount: number;
  livePhotoCount: number;
  audioCount: number;
  subtitleCount: number;
  durationSec: number;
  qualityLabel: string;
  deliveryMode: BatchDeliveryMode;
  canDirectWebDownload: boolean;
  canExtensionDownload: boolean;
  requiresExtension: boolean;
  extensionEligibleCount: number;
  extensionSkippedLivePhotoCount: number;
  extensionRequiredItemCount: number;
  exportOmittedReadyCount: number;
  refererProtectedExportCount: number;
  primaryItem: MediaItem | null;
  primarySelection: MediaSelection | null;
  itemSelections: Record<string, MediaSelection>;
  exportResources: BatchExportResource[];
  primaryDirectUrl: string;
}

/**
 * Picks the canonical primary item for a batch work.
 * Prefers `default_item_id` when it is ready or deferred, then falls back to
 * the first ready or deferred item before unavailable placeholders so display
 * metadata and download delivery never disagree when `items[0]` is unavailable.
 */
export function pickPrimaryBatchItem(media: UnifiedMedia): MediaItem | null {
  if (!media || !Array.isArray(media.items) || media.items.length === 0) {
    return null;
  }
  const defaultItem = media.default_item_id
    ? media.items.find((it) => it.id === media.default_item_id)
    : undefined;
  if (
    defaultItem &&
    (readyItem(defaultItem) || defaultItem.state === "deferred")
  ) {
    return defaultItem;
  }
  return (
    media.items.find(readyItem) ??
    media.items.find((it) => it.state === "deferred") ??
    defaultItem ??
    media.items[0] ??
    null
  );
}

export interface BatchAnalyzeOptions {
  extensionConnected: boolean;
  extensionVersion?: string;
  extensionCapabilities?: readonly string[];
  apiOrigin?: string;
}

function sanitizeExportFilename(raw: string, ext: string): string {
  const cleaned = String(raw || "media")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const base = cleaned || "media";
  return `${base}.${ext}`;
}

function formatResolutionBadge(variant: ReadyVariant | null | undefined): string {
  if (!variant) return "";
  const res = resolveVariantResolution(variant);
  if (res.resolutionTier >= 2160) {
    return res.fps >= 50 ? `4K${Math.round(res.fps)}` : "4K";
  }
  if (res.resolutionTier > 0) {
    const fpsTag = res.fps >= 50 ? `${Math.round(res.fps)}` : "";
    return `${res.resolutionTier}p${fpsTag}`;
  }
  if (variant.label?.trim()) return variant.label.trim();
  return "";
}

function isPlaceholderHelperUrl(raw: string): boolean {
  return /[?&]helper_required=/i.test(raw);
}

/**
 * Picks the best default variant selection for a batch item, aligning with
 * single-link quality upgrade rules (e.g. YouTube 4K60/1080p lossless mux,
 * Bilibili 1080p DASH mux, Pinterest/X adaptive HLS when extension is connected).
 */
export function selectBestBatchVariant(
  item: MediaItem,
  attachments: ReadonlyArray<Attachment>,
  options: BatchAnalyzeOptions,
  ytHelper?: YouTubeHelperState,
): {
  selection: MediaSelection | null;
  variant: ReadyVariant | null;
  needsExtension: boolean;
  extensionReady: boolean;
  unwhitelistedBlocked: boolean;
  canExtensionDirect: boolean;
} {
  if (!readyItem(item)) {
    return {
      selection: null,
      variant: null,
      needsExtension: false,
      extensionReady: false,
      unwhitelistedBlocked: false,
      canExtensionDirect: false,
    };
  }

  const extEnv = {
    extensionConnected: options.extensionConnected,
    extensionVersion: options.extensionVersion || "",
    extensionCapabilities: [...(options.extensionCapabilities ?? [])],
  };
  const hasMuxCap = hasClientExtensionCapability(
    extEnv,
    OFFSCREEN_KIND_BRIDGE_MATRIX.dash_mux.requiredCapability,
  );
  const hasHlsCap = hasClientExtensionCapability(
    extEnv,
    OFFSCREEN_KIND_BRIDGE_MATRIX.hls.requiredCapability,
  );
  const hasYtMuxCap = hasClientExtensionCapability(
    extEnv,
    OFFSCREEN_KIND_BRIDGE_MATRIX.youtube_mux.requiredCapability,
  );
  const hasDirectCap = hasClientExtensionCapability(extEnv, "direct_download");
  const apiContext: TargetContext = {
    apiOrigin: options.apiOrigin,
    allowAdaptiveHls: hasHlsCap,
  };

  const readyVariants = item.variants.filter(readyVariant);
  if (readyVariants.length === 0) {
    return {
      selection: null,
      variant: null,
      needsExtension: false,
      extensionReady: false,
      unwhitelistedBlocked: false,
      canExtensionDirect: false,
    };
  }

  type ScoredOpt = {
    variant: ReadyVariant;
    downloadable: boolean;
    extensionMux: boolean;
    extensionHls: boolean;
    clientSplitMux: boolean;
    isAudioOnly: boolean;
    requiresExtension: boolean;
    unwhitelistedBlocked?: boolean;
    canExtensionDirect: boolean;
    sourceId?: string;
  };

  const unsortedScored: ScoredOpt[] = readyVariants.map((variant) => {
    const audioOnly = isAudioOnlyVariant(variant);
    if (variant.delivery.kind === "mux") {
      const muxSpec = resolveWhitelistedExtensionMuxSpec(
        variant,
        apiContext,
        undefined,
        { itemDurationMs: item.duration_ms },
      );
      const whitelisted = muxSpec !== null;
      const ready = Boolean(whitelisted && hasMuxCap);
      return {
        variant,
        downloadable: ready,
        extensionMux: ready,
        extensionHls: false,
        clientSplitMux: false,
        isAudioOnly: audioOnly,
        requiresExtension: whitelisted,
        unwhitelistedBlocked: !whitelisted,
        canExtensionDirect: ready,
      };
    }
    if (variant.delivery.kind === "hls" && variant.delivery.scope !== "single") {
      const hlsRoutes = resolveWhitelistedExtensionHlsRoutes(variant, apiContext);
      const whitelisted = Boolean(hlsRoutes && hlsRoutes.length > 0);
      const ready = Boolean(whitelisted && hasHlsCap);
      return {
        variant,
        downloadable: ready,
        extensionMux: false,
        extensionHls: ready,
        clientSplitMux: false,
        isAudioOnly: audioOnly,
        requiresExtension: whitelisted,
        unwhitelistedBlocked: !whitelisted,
        canExtensionDirect: ready,
      };
    }
    if (variant.delivery.kind === "hls") {
      const hlsRoutes = resolveWhitelistedExtensionHlsRoutes(variant, apiContext);
      const extReady = Boolean(hlsRoutes && hlsRoutes.length > 0 && hasHlsCap);
      return {
        variant,
        downloadable: true,
        extensionMux: false,
        extensionHls: extReady,
        clientSplitMux: false,
        isAudioOnly: audioOnly,
        requiresExtension: false,
        canExtensionDirect: extReady,
      };
    }
    if (variant.delivery.kind === "pair") {
      return {
        variant,
        downloadable: true,
        extensionMux: false,
        extensionHls: false,
        clientSplitMux: false,
        isAudioOnly: false,
        requiresExtension: false,
        canExtensionDirect: false,
      };
    }
    if (variant.delivery.kind === "file") {
      const availSources = availableSources(variant.delivery.sources);
      const src = availSources[0] ?? variant.delivery.sources[0];
      const url = src ? sourceUrl(src, apiContext) : "";
      if (!url || isPlaceholderHelperUrl(url)) {
        return {
          variant,
          downloadable: false,
          extensionMux: false,
          extensionHls: false,
          clientSplitMux: false,
          isAudioOnly: audioOnly,
          requiresExtension: true,
          canExtensionDirect: false,
        };
      }
      // Split video-only stream (YouTube 1080p/4K60 or Instagram HD split MP4+AAC).
      // Genuinely silent clips without a muxable audio pair fall through to direct file rules.
      if (variant.metadata?.has_audio === false && item.type === "video") {
        if (ytHelper) {
          const pair =
            ytHelper.status === "ready"
              ? selectYouTubeMuxPair(variant, readyVariants, [...attachments])
              : { ok: false as const };
          const canSplitMux = Boolean(pair.ok && hasYtMuxCap);
          return {
            variant,
            downloadable: canSplitMux,
            extensionMux: false,
            extensionHls: false,
            clientSplitMux: canSplitMux,
            isAudioOnly: false,
            requiresExtension: true,
            canExtensionDirect: canSplitMux,
            sourceId: src?.id,
          };
        }
        const splitDashMux = resolveWhitelistedExtensionSplitMuxSpec(
          variant,
          readyVariants,
          [...attachments],
          apiContext,
          undefined,
          item.id,
        );
        if (splitDashMux) {
          const canSplitDashMux = Boolean(hasMuxCap);
          return {
            variant,
            downloadable: canSplitDashMux,
            extensionMux: canSplitDashMux,
            extensionHls: false,
            clientSplitMux: false,
            isAudioOnly: false,
            requiresExtension: true,
            canExtensionDirect: canSplitDashMux,
            sourceId: src?.id,
          };
        }
      }
      const rawRoutes =
        availSources.length > 0
          ? availSources.flatMap((s) => sourceRoutes(s, apiContext))
          : src
            ? sourceRoutes(src, apiContext)
            : [];
      const routes = buildDirectFileRoutesWithTbvideo(rawRoutes, item, src?.id);
      const traits = inspectDirectFileExtensionTraits({
        routes,
        item,
        source: src,
        context: apiContext,
      });
      const blockedByReferer = traits.requiresRefererOrBlockedFetch;
      const isYoutubeHelperDirect =
        ytHelper?.status === "ready" && ytHelper.provider === "extension";
      const whitelisted = isYoutubeHelperDirect || traits.whitelistedForExtension;
      const requiresExt = blockedByReferer && whitelisted;
      const unwhitelistedBlocked = blockedByReferer && !whitelisted;
      const canExtDirect = isYoutubeHelperDirect
        ? options.extensionConnected
        : options.extensionConnected &&
          traits.whitelistedForExtension &&
          hasDirectCap;
      return {
        variant,
        downloadable: blockedByReferer ? canExtDirect : true,
        extensionMux: false,
        extensionHls: false,
        clientSplitMux: false,
        isAudioOnly: audioOnly,
        requiresExtension: requiresExt,
        unwhitelistedBlocked,
        canExtensionDirect: canExtDirect,
        sourceId: src?.id,
      };
    }
    return {
      variant,
      downloadable: true,
      extensionMux: false,
      extensionHls: false,
      clientSplitMux: false,
      isAudioOnly: audioOnly,
      requiresExtension: false,
      canExtensionDirect: false,
    };
  });

  const scored = sortVariantsCanonical(unsortedScored, (opt, originalIndex) =>
    buildCanonicalVariantDescriptor({
      variant: opt.variant,
      downloadable: opt.downloadable,
      isAudioOnly: opt.isAudioOnly,
      effectiveHasAudio:
        opt.isAudioOnly ||
        opt.extensionMux ||
        opt.clientSplitMux ||
        opt.variant.delivery.kind === "mux" ||
        opt.variant.metadata?.has_audio !== false,
      originalIndex,
    }),
  );

  const defaultOpt = item.default
    ? scored.find((opt) => opt.variant.id === item.default!.variant_id) ?? null
    : null;
  const hasNonAudioVariant = scored.some((opt) => !opt.isAudioOnly);
  const bestDownloadable =
    scored.find((opt) => opt.downloadable && !opt.isAudioOnly) ??
    (!hasNonAudioVariant ? scored.find((opt) => opt.downloadable) : null) ??
    null;

  let chosen: ScoredOpt | null = null;
  if (defaultOpt && shouldAutoUpgradeDefaultVariant(defaultOpt, bestDownloadable)) {
    chosen = bestDownloadable;
  } else if (defaultOpt && defaultOpt.downloadable) {
    chosen = defaultOpt;
  } else if (bestDownloadable) {
    chosen = bestDownloadable;
  } else {
    // Fallback to highest-ranked non-audio variant so UI still shows honest resolution + "Install Extension" CTA
    chosen =
      defaultOpt ??
      scored.find((opt) => !opt.isAudioOnly) ??
      scored[0] ??
      null;
  }

  if (!chosen) {
    return {
      selection: null,
      variant: null,
      needsExtension: false,
      extensionReady: false,
      unwhitelistedBlocked: false,
      canExtensionDirect: false,
    };
  }

  const sourceId =
    chosen.sourceId ??
    (chosen.variant.id === item.default?.variant_id
      ? item.default?.source_id
      : undefined);

  return {
    selection: {
      variant_id: chosen.variant.id,
      ...(sourceId ? { source_id: sourceId } : {}),
    },
    variant: chosen.variant,
    needsExtension: chosen.requiresExtension,
    extensionReady: chosen.requiresExtension && chosen.downloadable,
    unwhitelistedBlocked: Boolean(chosen.unwhitelistedBlocked),
    canExtensionDirect: chosen.canExtensionDirect,
  };
}

function isRenderableBatchCoverUrl(raw: string | undefined): raw is string {
  return Boolean(
    raw && /^https?:\/\//i.test(raw) && !isRefererBlockedWebImageUrl(raw),
  );
}

function extractCoverUrl(media: UnifiedMedia, primaryItem: MediaItem | null): string {
  if (isRenderableBatchCoverUrl(primaryItem?.cover?.url)) {
    return primaryItem.cover.url;
  }
  if (isRenderableBatchCoverUrl(media.cover?.url)) {
    return media.cover.url;
  }
  for (const item of media.items) {
    if (isRenderableBatchCoverUrl(item.cover?.url)) {
      return item.cover.url;
    }
    if (item.type === "image" && readyItem(item)) {
      const target = getDefaultDownloadTarget(item);
      if (target.kind === "file" && isRenderableBatchCoverUrl(target.url)) {
        return target.url;
      }
    }
    if (item.type === "live_photo" && readyItem(item)) {
      const v = item.variants.find(readyVariant);
      if (v && v.delivery.kind === "pair") {
        const imgRes = v.delivery.resources.find((r) => r.role === "image");
        const src = imgRes ? resourceSource(imgRes) : undefined;
        if (isRenderableBatchCoverUrl(src?.url)) return src.url;
      }
    }
  }
  return "";
}

function isSplitVideoOnlyVariant(
  variant: ReadyVariant,
  item: MediaItem,
  readyVariants: ReadonlyArray<ReadyVariant>,
  attachments: ReadonlyArray<Attachment>,
  apiContext: TargetContext,
  ytHelper?: YouTubeHelperState,
): boolean {
  if (
    item.type !== "video" ||
    variant.delivery.kind !== "file" ||
    variant.metadata?.has_audio !== false
  ) {
    return false;
  }
  if (ytHelper) {
    return true;
  }
  if (
    resolveWhitelistedExtensionSplitMuxSpec(
      variant,
      readyVariants,
      [...attachments],
      apiContext,
      undefined,
      item.id,
    )
  ) {
    return true;
  }
  if (
    readyVariants.some(
      (candidate) => candidate.id !== variant.id && isAudioOnlyVariant(candidate),
    )
  ) {
    return true;
  }
  const normalizedItemId = typeof item.id === "string" ? item.id.trim() : "";
  return attachments.some((att) => {
    if (att.resource?.role !== "audio") return false;
    const attId = typeof att.id === "string" ? att.id.trim() : "";
    for (const prefix of ["mux-audio-", "bilibili-audio-"]) {
      if (!attId.startsWith(prefix)) continue;
      const scopedSuffix = attId.slice(prefix.length);
      if (!scopedSuffix) return false;
      return (
        !normalizedItemId ||
        scopedSuffix === normalizedItemId ||
        normalizedItemId.endsWith(`-${scopedSuffix}`)
      );
    }
    return false;
  });
}

function collectExportResources(
  media: UnifiedMedia,
  title: string,
  options: BatchAnalyzeOptions,
  ytHelper?: YouTubeHelperState,
): { resources: BatchExportResource[]; omittedReadyCount: number } {
  const apiContext: TargetContext = { apiOrigin: options.apiOrigin };
  const resources: BatchExportResource[] = [];
  const seen = new Set<string>();
  const total = media.items.length;
  const attachments = media.attachments ?? [];
  let omittedReadyCount = 0;

  media.items.forEach((item, idx) => {
    if (!readyItem(item)) return;
    const beforeCount = resources.length;
    const readyVariants = item.variants.filter(readyVariant);
    const picked = selectBestBatchVariant(
      item,
      attachments,
      options,
      ytHelper,
    );
    const qualityLabel = formatResolutionBadge(picked.variant);
    const suffix = total > 1 ? `_${String(idx + 1).padStart(2, "0")}` : "";

    if (picked.variant?.delivery.kind === "pair") {
      for (const res of picked.variant.delivery.resources) {
        const src = resourceSource(res, apiContext);
        if (!src) continue;
        const url = sourceUrl(src, apiContext);
        if (!url || isPlaceholderHelperUrl(url) || seen.has(url)) continue;
        seen.add(url);
        const ext = res.role === "image" ? "jpg" : "mp4";
        resources.push({
          url,
          filenameHint: sanitizeExportFilename(`${title}${suffix}`, ext),
          itemType: res.role === "image" ? "image" : "video",
          qualityLabel,
          browserDirect: src.browser_fetch !== "blocked",
        });
      }
      if (resources.length === beforeCount) omittedReadyCount++;
      return;
    }

    const tryPushDirectFileTarget = (
      target: ReturnType<typeof getDownloadTarget>,
    ): boolean => {
      if (
        target.kind !== "file" ||
        isPlaceholderHelperUrl(target.url) ||
        isSplitVideoOnlyVariant(
          target.variant,
          item,
          readyVariants,
          attachments,
          apiContext,
          ytHelper,
        )
      ) {
        return false;
      }
      if (!seen.has(target.url)) {
        seen.add(target.url);
        const ext =
          target.variant.metadata?.extension ||
          (item.type === "image" ? "jpg" : item.type === "audio" ? "m4a" : "mp4");
        resources.push({
          url: target.url,
          filenameHint: sanitizeExportFilename(`${title}${suffix}`, ext),
          itemType: item.type,
          qualityLabel: formatResolutionBadge(target.variant),
          browserDirect: target.source.browser_fetch !== "blocked",
        });
      }
      return true;
    };

    const target = getDownloadTarget(item, picked.selection, {
      ...apiContext,
      allowAdaptiveHls: true,
    });
    if (tryPushDirectFileTarget(target)) {
      return;
    }

    // Fallback: when the selected variant requires muxing or is a split video-only
    // stream (e.g. YouTube 4K60, Bilibili DASH, Instagram HD), pick the best
    // self-contained direct `file` variant instead of leaking a muted video track.
    const hasNonAudioVariant = readyVariants.some((v) => !isAudioOnlyVariant(v));
    const directCandidates = readyVariants.filter((variant) => {
      if (variant.delivery.kind !== "file") return false;
      if (hasNonAudioVariant && isAudioOnlyVariant(variant)) return false;
      if (
        isSplitVideoOnlyVariant(
          variant,
          item,
          readyVariants,
          attachments,
          apiContext,
          ytHelper,
        )
      ) {
        return false;
      }
      const availSources = availableSources(variant.delivery.sources);
      const src = availSources[0] ?? variant.delivery.sources[0];
      const url = src ? sourceUrl(src, apiContext) : "";
      return Boolean(url && !isPlaceholderHelperUrl(url));
    });
    const rankedDirect = sortVariantsCanonical(
      directCandidates,
      (variant, originalIndex) =>
        buildCanonicalVariantDescriptor({
          variant,
          downloadable: true,
          isAudioOnly: isAudioOnlyVariant(variant),
          effectiveHasAudio:
            isAudioOnlyVariant(variant) || variant.metadata?.has_audio !== false,
          originalIndex,
        }),
    );
    for (const candidate of rankedDirect) {
      if (candidate.delivery.kind !== "file") continue;
      const availSources = availableSources(candidate.delivery.sources);
      const preferredSourceId =
        candidate.id === item.default?.variant_id && item.default.source_id
          ? item.default.source_id
          : availSources[0]?.id;
      const candidateTarget = getDownloadTarget(
        item,
        {
          variant_id: candidate.id,
          ...(preferredSourceId ? { source_id: preferredSourceId } : {}),
        },
        apiContext,
      );
      if (tryPushDirectFileTarget(candidateTarget)) {
        return;
      }
    }

    const fallback = getDefaultDownloadTarget(item, apiContext);
    if (!tryPushDirectFileTarget(fallback) && resources.length === beforeCount) {
      omittedReadyCount++;
    }
  });

  return { resources, omittedReadyCount };
}

export function analyzeBatchMedia(
  media: UnifiedMedia,
  options: BatchAnalyzeOptions,
): BatchMediaAnalysis {
  const ytHelper = (media.extra as Record<string, unknown> | undefined)
    ?.youtube_helper as YouTubeHelperState | undefined;

  const primaryItem = pickPrimaryBatchItem(media);
  const attachments = media.attachments ?? [];

  let videoCount = 0;
  let imageCount = 0;
  let livePhotoCount = 0;
  let audioCount = 0;
  let deliverableVideoCount = 0;
  let deliverableImageCount = 0;
  let deliverableLivePhotoCount = 0;
  let deliverableAudioCount = 0;
  let readyItemCount = 0;
  let deferredItemCount = 0;
  let extensionEligibleCount = 0;
  let extensionSkippedLivePhotoCount = 0;
  let extensionRequiredItemCount = 0;
  let extensionReadyItemCount = 0;
  let directWebItemCount = 0;
  const itemSelections: Record<string, MediaSelection> = {};
  const pickedByItemId = new Map<
    string,
    ReturnType<typeof selectBestBatchVariant>
  >();

  for (const item of media.items) {
    if (item.type === "video") videoCount++;
    else if (item.type === "image") imageCount++;
    else if (item.type === "live_photo") livePhotoCount++;
    else if (item.type === "audio") audioCount++;

    if (readyItem(item)) {
      const itemPick = selectBestBatchVariant(
        item,
        attachments,
        options,
        ytHelper,
      );
      pickedByItemId.set(item.id, itemPick);
      if (itemPick.selection) {
        itemSelections[item.id] = itemPick.selection;
      }
      if (itemPick.variant) {
        readyItemCount++;
        if (item.type === "video") deliverableVideoCount++;
        else if (item.type === "image") deliverableImageCount++;
        else if (item.type === "live_photo") deliverableLivePhotoCount++;
        else if (item.type === "audio") deliverableAudioCount++;

        if (item.type === "live_photo") {
          extensionSkippedLivePhotoCount++;
        } else if (itemPick.canExtensionDirect) {
          extensionEligibleCount++;
        }
        if (itemPick.unwhitelistedBlocked) {
          // Non-whitelisted referer-blocked / mux / adaptive-HLS host: cannot
          // be saved by upgrading or installing the extension, so never count
          // it as directWeb or extensionRequired.
        } else if (!itemPick.needsExtension) {
          directWebItemCount++;
        } else if (itemPick.extensionReady) {
          extensionReadyItemCount++;
        } else {
          extensionRequiredItemCount++;
        }
      }
    } else if (item.state === "deferred") {
      // Deferred multi-part items (e.g. Bilibili P2..PN) are NOT yet parsed and
      // must never be counted as ready/direct-web items or trigger unbounded
      // resolveItem loops from `/batch/`; users resolve them in Full Details.
      deferredItemCount++;
    }
  }
  const unavailableItemCount = Math.max(
    0,
    media.items.length - readyItemCount - deferredItemCount,
  );
  const subtitleCount = attachments.filter(
    (att) => att.role === "subtitle",
  ).length;

  // Derive primaryKind from actually ready items whenever available so
  // `[1 unavailable video, 2 ready images]` matches archive.ts `isAlbumWork`
  // (`album`) instead of misclassifying as `mixed`.
  const kindVideo = readyItemCount > 0 ? deliverableVideoCount : videoCount;
  const kindImage = readyItemCount > 0 ? deliverableImageCount : imageCount;
  const kindLive =
    readyItemCount > 0 ? deliverableLivePhotoCount : livePhotoCount;
  const kindAudio = readyItemCount > 0 ? deliverableAudioCount : audioCount;

  let primaryKind: BatchMediaKind = "video";
  if (kindVideo > 0 && (kindImage > 0 || kindLive > 0)) {
    primaryKind = "mixed";
  } else if (kindVideo > 0) {
    primaryKind = "video";
  } else if (kindImage > 0 && kindLive > 0) {
    primaryKind = "album";
  } else if (kindLive > 0) {
    primaryKind = "live_photo";
  } else if (kindImage > 1) {
    primaryKind = "album";
  } else if (kindImage === 1) {
    primaryKind = "image";
  } else if (kindAudio > 0) {
    primaryKind = "audio";
  }

  const title = resolvePreferredMediaTitle({
    isSingleItem: media.items.length <= 1,
    itemCount: media.items.length,
    workTitle: media.title,
    workDescription: media.description,
    itemTitle: primaryItem?.title,
    authorName: media.author?.name,
    fallback: media.content_id || media.platform || "media",
  });

  const picked =
    (primaryItem ? pickedByItemId.get(primaryItem.id) : undefined) ?? {
      selection: null,
      variant: null,
      needsExtension: false,
      extensionReady: false,
      canExtensionDirect: false,
    };

  const durationMs =
    picked.variant?.metadata?.duration_ms ?? primaryItem?.duration_ms ?? 0;
  const durationSec =
    Number.isFinite(durationMs) && durationMs > 0
      ? Math.round(durationMs / 1000)
      : 0;

  let deliveryMode: BatchDeliveryMode = "unavailable";
  if (readyItemCount > 0) {
    // Fail-closed: if ANY ready item requires the extension (split video-only
    // stream, DASH mux, adaptive HLS, or hard referer-blocked file) and the
    // extension/capability is missing, never downgrade a mixed work to
    // `direct_web` (which would silently deliver unmerged video-only streams
    // or fail mid-batch). Users can still open Full Details to save direct items.
    if (extensionRequiredItemCount > 0) {
      deliveryMode = "extension_required";
    } else if (
      (primaryItem &&
        readyItem(primaryItem) &&
        picked.variant &&
        picked.needsExtension &&
        picked.extensionReady) ||
      extensionReadyItemCount > 0
    ) {
      deliveryMode = "extension_ready";
    } else if (directWebItemCount > 0) {
      deliveryMode = "direct_web";
    } else {
      deliveryMode = "unavailable";
    }
  }

  const canExtensionDownload =
    options.extensionConnected && extensionEligibleCount > 0;

  const { resources: exportResources, omittedReadyCount: exportOmittedReadyCount } =
    collectExportResources(media, title, options, ytHelper);
  const primaryDirectUrl = exportResources[0]?.url ?? "";
  const refererProtectedExportCount = exportResources.filter(
    (res) => !res.browserDirect,
  ).length;

  return {
    title,
    author: media.author?.name?.trim() || "",
    coverUrl: extractCoverUrl(media, primaryItem),
    primaryKind,
    hasVideo: kindVideo > 0 || kindLive > 0,
    hasImage: kindImage > 0 || kindLive > 0,
    itemCount: media.items.length,
    readyItemCount,
    deferredItemCount,
    unavailableItemCount,
    videoCount: kindVideo,
    imageCount: kindImage,
    livePhotoCount: kindLive,
    audioCount: kindAudio,
    subtitleCount,
    durationSec,
    qualityLabel: formatResolutionBadge(picked.variant),
    deliveryMode,
    canDirectWebDownload: deliveryMode === "direct_web",
    canExtensionDownload,
    requiresExtension: deliveryMode === "extension_required",
    extensionEligibleCount,
    extensionSkippedLivePhotoCount,
    extensionRequiredItemCount,
    exportOmittedReadyCount,
    refererProtectedExportCount,
    primaryItem,
    primarySelection: picked.selection,
    itemSelections,
    exportResources,
    primaryDirectUrl,
  };
}

export type BatchExportFormat = "urls" | "markdown" | "aria2" | "json" | "txt";

export interface BatchExportRecord {
  sourceUrl: string;
  platform: string;
  platformLabel: string;
  title: string;
  author: string;
  qualityLabel: string;
  resources: BatchExportResource[];
}

export function formatBatchExport(
  records: ReadonlyArray<BatchExportRecord>,
  format: BatchExportFormat,
): string {
  const withResources = records.filter((rec) => rec.resources.length > 0);
  if (withResources.length === 0) return "";

  switch (format) {
    case "urls":
      return withResources
        .flatMap((rec) => rec.resources.map((r) => r.url))
        .join("\n");

    case "markdown":
      return withResources
        .flatMap((rec) =>
          rec.resources.map((res, idx) => {
            const label =
              rec.resources.length > 1
                ? `${rec.title} (#${idx + 1})`
                : rec.title;
            const safeLabel = label.replace(/[\[\]]/g, "");
            const meta = [rec.platformLabel, res.qualityLabel]
              .filter(Boolean)
              .join(" · ");
            return `- [${safeLabel}](${res.url})${meta ? ` — ${meta}` : ""}`;
          }),
        )
        .join("\n");

    case "aria2":
      return withResources
        .flatMap((rec) =>
          rec.resources.map((res) => `${res.url}\n  out=${res.filenameHint}`),
        )
        .join("\n");

    case "json":
      return JSON.stringify(
        {
          exported_by: "DokiTool Web Batch Parser",
          count: withResources.length,
          items: withResources.map((rec) => ({
            source_url: rec.sourceUrl,
            platform: rec.platform,
            title: rec.title,
            author: rec.author || undefined,
            quality: rec.qualityLabel || undefined,
            resources: rec.resources.map((r) => ({
              url: r.url,
              filename: r.filenameHint,
              type: r.itemType,
              browser_direct: r.browserDirect,
            })),
          })),
        },
        null,
        2,
      );

    case "txt":
      return withResources
        .map((rec, idx) => {
          const header = `[${idx + 1}] ${rec.title}${rec.platformLabel ? ` (${rec.platformLabel})` : ""}${rec.qualityLabel ? ` [${rec.qualityLabel}]` : ""}`;
          const urls = rec.resources.map((r) => `  ${r.url}`).join("\n");
          return `${header}\n  Source: ${rec.sourceUrl}\n${urls}`;
        })
        .join("\n\n");
  }
}

export type BatchItemStatus =
  | "queued"
  | "waiting"
  | "parsing"
  | "success"
  | "failed"
  | "timeout"
  | "skipped";

export type BatchFilterKey =
  | "all"
  | "success"
  | "failed"
  | "timeout"
  | "skipped"
  | "video"
  | "image"
  | `platform:${string}`;

export interface BatchFilterableItem {
  status: BatchItemStatus;
  platform: string;
  platformLabel: string;
  analysis?: BatchMediaAnalysis | null;
}

export interface BatchSummaryStats {
  total: number;
  queued: number;
  active: number;
  success: number;
  failed: number;
  timeout: number;
  skipped: number;
  video: number;
  image: number;
  platforms: Array<{ id: string; label: string; count: number }>;
}

export function computeBatchStats(
  items: ReadonlyArray<BatchFilterableItem>,
): BatchSummaryStats {
  let queued = 0;
  let active = 0;
  let success = 0;
  let failed = 0;
  let timeout = 0;
  let skipped = 0;
  let video = 0;
  let image = 0;
  const platformMap = new Map<string, { id: string; label: string; count: number }>();

  for (const item of items) {
    if (item.status === "queued") queued++;
    else if (item.status === "waiting" || item.status === "parsing") active++;
    else if (item.status === "success") {
      success++;
      if (item.analysis?.hasVideo) video++;
      if (item.analysis?.hasImage) image++;
    } else if (item.status === "failed") failed++;
    else if (item.status === "timeout") timeout++;
    else if (item.status === "skipped") skipped++;

    const pid = String(item.platform || "generic").toLowerCase();
    const existing = platformMap.get(pid);
    if (existing) {
      existing.count++;
    } else {
      platformMap.set(pid, {
        id: pid,
        label: item.platformLabel || pid,
        count: 1,
      });
    }
  }

  return {
    total: items.length,
    queued,
    active,
    success,
    failed,
    timeout,
    skipped,
    video,
    image,
    platforms: [...platformMap.values()],
  };
}

export function filterBatchItems<T extends BatchFilterableItem>(
  items: ReadonlyArray<T>,
  filter: BatchFilterKey,
): T[] {
  if (filter === "all") return [...items];
  if (filter === "success") return items.filter((it) => it.status === "success");
  if (filter === "failed") return items.filter((it) => it.status === "failed");
  if (filter === "timeout") return items.filter((it) => it.status === "timeout");
  if (filter === "skipped") return items.filter((it) => it.status === "skipped");
  if (filter === "video") {
    return items.filter(
      (it) => it.status === "success" && Boolean(it.analysis?.hasVideo),
    );
  }
  if (filter === "image") {
    return items.filter(
      (it) => it.status === "success" && Boolean(it.analysis?.hasImage),
    );
  }
  if (filter.startsWith("platform:")) {
    const target = filter.slice("platform:".length).toLowerCase();
    return items.filter(
      (it) => String(it.platform || "generic").toLowerCase() === target,
    );
  }
  return [...items];
}
