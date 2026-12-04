import { parsePositiveSafeBytes } from "../components/result/resultI18n";
import { confirmedFormatMime } from "../downloads/file";
import type {
  Chunk,
  LeafDelivery,
  MediaItem,
  ReadyVariant,
  Resource,
  UnifiedMedia,
} from "../types/media";
import {
  availableSources,
  deliveryRoutes,
  readyItem,
  readyVariant,
  sourceUrl,
} from "../utils/mediaContract";
import { mediaExtension } from "../utils/mediaDelivery";
import { isValidGooglevideoPlaybackUrl } from "../utils/youtubeHelperCore";
import {
  computeEarliestExpiresAtMs,
  enrichDashMuxSpecWithEstimates,
  extractVariantEarliestExpiresAtMs,
} from "./dashMuxSpec";
import {
  appendCanonicalQualitySuffix,
  buildCanonicalArchiveStem,
  computeSplitMuxEarliestExpiresAtMs,
  isPlaceholderPartTitle,
  platformUsesTbvideo,
  resolveAdaptiveQualityFilenameTag,
  resolveWhitelistedExtensionSplitMuxSpec,
} from "../core/media";
import { buildSafeDownloadPath } from "./filenameSanitizer";
import type {
  EnqueueDownloadItem,
  EnqueueMultiPartItemsRequest,
  ExtensionSettings,
  MediaRefreshContext,
  MultiPartEnqueueItemInput,
  OffscreenDownloadSpec,
  OffscreenSegmentSpec,
  OffscreenZipEntrySpec,
} from "./protocol";
import {
  buildExtensionTargetContext,
  buildExtraAllowedOrigins,
  extractParseUrlFromRefreshUrl,
  resolveSafeApiOrigin,
} from "./targetContext";
import {
  buildSidePanelQualityOptions,
  hasWhitelistedRoute,
  isStandaloneAudioMetadata,
  resolveItemBaseName,
  resolveVariantExtension,
  resolveWorkBaseTitle,
  selectPreferredQualityOption,
  type LivePhotoSaveFilter,
  type SidePanelQualityOption,
} from "./uiTargetHelpers";

export const MAX_EXTENSION_ZIP_BYTES = 500 * 1024 * 1024;

export { extractParseUrlFromRefreshUrl };

function normalizeRefreshUrlPath(rawRefreshUrl?: string | null): string | undefined {
  if (typeof rawRefreshUrl !== "string") return undefined;
  const trimmed = rawRefreshUrl.trim();
  if (!trimmed.startsWith("/api/parse?") || /[\\\s#]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function buildSegmentsSpecFromDelivery(
  delivery: Extract<LeafDelivery, { kind: "segments" }>,
  apiOrigin: string,
): OffscreenSegmentSpec[] {
  const ctx = buildExtensionTargetContext(apiOrigin);
  const chunks: Chunk[] = [
    ...(delivery.init ? [delivery.init] : []),
    ...delivery.pieces,
  ];
  return chunks.map((chunk) => {
    const routes = deliveryRoutes(chunk.sources, ctx);
    if (!routes.length) {
      throw new Error("分段媒体缺少可用下载线路");
    }
    return {
      url: routes[0],
      ...(routes.length > 1 ? { routes } : {}),
      ...(chunk.byte_range
        ? {
            start: chunk.byte_range.start,
            length: chunk.byte_range.end_inclusive - chunk.byte_range.start + 1,
          }
        : {}),
    };
  });
}

export function buildRefreshContextForOption(params: {
  media: UnifiedMedia;
  item: MediaItem;
  option: SidePanelQualityOption;
  now?: number;
}): MediaRefreshContext | undefined {
  const { media, item, option, now } = params;
  const resolveUrl =
    item.state !== "unavailable" && item.resolve_url?.trim()
      ? item.resolve_url.trim()
      : undefined;
  const refreshUrl = !resolveUrl
    ? normalizeRefreshUrlPath(media.refresh_url)
    : undefined;
  const parseUrl =
    item.source_url?.trim() ||
    media.source_url?.trim() ||
    extractParseUrlFromRefreshUrl(refreshUrl) ||
    "";
  if (!parseUrl && !resolveUrl && !refreshUrl) {
    return undefined;
  }

  let expiresAtMs: number | undefined;
  if (option.muxPair) {
    expiresAtMs = computeEarliestExpiresAtMs([
      option.muxPair.videoSource,
      option.muxPair.audioSource,
    ]);
  } else if (
    option.kind === "attachment" &&
    option.attachment?.resource.delivery.kind === "file"
  ) {
    const avail = availableSources(option.attachment.resource.delivery.sources, now);
    expiresAtMs = computeEarliestExpiresAtMs(
      avail.length ? avail : option.attachment.resource.delivery.sources,
    );
  } else if (
    option.dashMux &&
    option.variant.delivery.kind === "file" &&
    readyItem(item)
  ) {
    const splitSpec = resolveWhitelistedExtensionSplitMuxSpec(
      option.variant,
      item.variants,
      media.attachments ?? [],
      { now },
      undefined,
      item.id,
    );
    expiresAtMs =
      computeSplitMuxEarliestExpiresAtMs(
        option.variant,
        splitSpec,
        item.variants,
        media.attachments ?? [],
        now,
      ) ?? extractVariantEarliestExpiresAtMs(option.variant, now);
  } else {
    expiresAtMs = extractVariantEarliestExpiresAtMs(option.variant, now);
  }

  return {
    parseUrl,
    platform: media.platform,
    ...(media.content_id?.trim() ? { contentId: media.content_id.trim() } : {}),
    itemId: item.id,
    ...(option.kind === "attachment" && option.attachment?.id
      ? { attachmentId: option.attachment.id }
      : { variantId: option.variant.id }),
    ...(resolveUrl ? { resolveUrl } : {}),
    ...(refreshUrl ? { refreshUrl } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
  };
}

export function buildRefreshContextForResource(params: {
  media: UnifiedMedia;
  item: MediaItem;
  variantId?: string;
  resource: Resource;
  now?: number;
}): MediaRefreshContext | undefined {
  const { media, item, variantId, resource, now } = params;
  const resolveUrl =
    item.state !== "unavailable" && item.resolve_url?.trim()
      ? item.resolve_url.trim()
      : undefined;
  const refreshUrl = !resolveUrl
    ? normalizeRefreshUrlPath(media.refresh_url)
    : undefined;
  const parseUrl =
    item.source_url?.trim() ||
    media.source_url?.trim() ||
    extractParseUrlFromRefreshUrl(refreshUrl) ||
    "";
  if (!parseUrl && !resolveUrl && !refreshUrl) {
    return undefined;
  }
  const delivery = resource.delivery;
  const sources =
    delivery.kind === "segments"
      ? [
          ...(delivery.init?.sources ?? []),
          ...delivery.pieces.flatMap((p) => p.sources),
        ]
      : delivery.sources;
  const avail = availableSources(sources, now);
  const expiresAtMs = computeEarliestExpiresAtMs(avail.length ? avail : sources);
  const resourceRole =
    resource.role === "image" ||
    resource.role === "motion" ||
    resource.role === "video"
      ? resource.role
      : undefined;
  return {
    parseUrl,
    platform: media.platform,
    ...(media.content_id?.trim() ? { contentId: media.content_id.trim() } : {}),
    itemId: item.id,
    ...(variantId ? { variantId } : {}),
    ...(resourceRole ? { resourceRole } : {}),
    ...(resolveUrl ? { resolveUrl } : {}),
    ...(refreshUrl ? { refreshUrl } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
  };
}

export function buildSpecFromOption(params: {
  media: UnifiedMedia;
  option: SidePanelQualityOption;
  filename: string;
  apiOrigin: string;
  refreshContext?: MediaRefreshContext;
  itemDurationMs?: number;
}): OffscreenDownloadSpec {
  const { media, option, filename, refreshContext, itemDurationMs } = params;
  const apiOrigin = resolveSafeApiOrigin(params.apiOrigin);
  const ctx = buildExtensionTargetContext(apiOrigin);
  const extraAllowedOrigins = buildExtraAllowedOrigins(apiOrigin);
  const refreshField = refreshContext ? { refreshContext } : {};

  if (option.muxPair) {
    const videoUrl = sourceUrl(option.muxPair.videoSource, ctx);
    const audioUrl = sourceUrl(option.muxPair.audioSource, ctx);
    const totalSize =
      parsePositiveSafeBytes(option.muxPair.videoSource.size_bytes) +
      parsePositiveSafeBytes(option.muxPair.audioSource.size_bytes);
    return {
      kind: "youtube_mux",
      apiOrigin,
      routes: [videoUrl],
      filename,
      mimeType: option.muxPair.outputMimeType,
      ...(totalSize > 0 ? { sizeBytes: totalSize } : {}),
      ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
      ...refreshField,
      youtubeMux: {
        videoUrl,
        audioUrl,
        ...(option.muxPair.videoSource.size_bytes
          ? { videoSize: option.muxPair.videoSource.size_bytes }
          : {}),
        ...(option.muxPair.audioSource.size_bytes
          ? { audioSize: option.muxPair.audioSource.size_bytes }
          : {}),
        outputContainer: option.muxPair.outputContainer,
      },
    };
  }

  if (option.dashMux) {
    const enrichedDashMux = enrichDashMuxSpecWithEstimates(
      option.dashMux,
      option.variant,
      itemDurationMs,
    );
    const exactDashBytes =
      parsePositiveSafeBytes(enrichedDashMux.videoSize) +
      parsePositiveSafeBytes(enrichedDashMux.audioSize);
    return {
      kind: "dash_mux",
      apiOrigin,
      routes: enrichedDashMux.videoRoutes,
      filename,
      mimeType: "video/mp4",
      ...(exactDashBytes > 0 ? { sizeBytes: exactDashBytes } : {}),
      ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
      ...refreshField,
      dashMux: enrichedDashMux,
    };
  }

  const delivery = option.variant.delivery;

  if (delivery.kind === "hls") {
    const routes = deliveryRoutes(delivery.sources, ctx);
    if (!routes.length) throw new Error("HLS 清单缺少可用来源");
    const isAdaptive = delivery.scope === "adaptive";
    const meta = option.variant.metadata;
    const preferredHeight =
      typeof meta?.height === "number" && Number.isFinite(meta.height) && meta.height > 0
        ? meta.height
        : undefined;
    const preferredBitrate =
      typeof (meta?.bitrate_bps ?? meta?.video_bitrate_bps) === "number" &&
      Number.isFinite(meta?.bitrate_bps ?? meta?.video_bitrate_bps) &&
      (meta?.bitrate_bps ?? meta?.video_bitrate_bps ?? 0) > 0
        ? (meta?.bitrate_bps ?? meta?.video_bitrate_bps)
        : undefined;
    const videoRepresentationId =
      typeof delivery.selection?.video_representation_id === "string" &&
      delivery.selection.video_representation_id.trim()
        ? delivery.selection.video_representation_id.trim()
        : undefined;
    const audioRepresentationId =
      typeof delivery.selection?.audio_representation_id === "string" &&
      delivery.selection.audio_representation_id.trim()
        ? delivery.selection.audio_representation_id.trim()
        : undefined;
    return {
      kind: "hls",
      apiOrigin,
      routes,
      filename,
      ...(option.formatMime ? { mimeType: option.formatMime } : {}),
      ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
      ...(isAdaptive
        ? {
            hlsOptions: {
              mode: "adaptive" as const,
              ...(option.isAudioOnly ? { qualityPreference: "audio" as const } : {}),
              ...(preferredHeight ? { preferredHeight } : {}),
              ...(preferredBitrate ? { preferredBitrate } : {}),
              ...(videoRepresentationId ? { videoRepresentationId } : {}),
              ...(audioRepresentationId ? { audioRepresentationId } : {}),
            },
          }
        : {}),
      ...refreshField,
    };
  }

  if (delivery.kind === "segments") {
    const segments = buildSegmentsSpecFromDelivery(delivery, apiOrigin);
    const firstRoutes =
      segments[0]?.routes ?? (segments[0]?.url ? [segments[0].url] : []);
    return {
      kind: "segments",
      apiOrigin,
      routes: firstRoutes,
      filename,
      segments,
      ...(option.formatMime ? { mimeType: option.formatMime } : {}),
      ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
      ...refreshField,
    };
  }

  if (!option.routes.length) {
    throw new Error("所选画质当前无可用下载线路");
  }

  const isYouTubeDirect = isValidGooglevideoPlaybackUrl(option.routes[0]);

  return {
    kind: isYouTubeDirect ? "youtube_direct" : "direct_file",
    apiOrigin,
    routes: option.routes,
    filename,
    ...(option.formatMime ? { mimeType: option.formatMime } : {}),
    ...(option.sizeBytes > 0 ? { sizeBytes: option.sizeBytes } : {}),
    ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
    ...refreshField,
  };
}

export function buildSingleDownloadEnqueueItem(params: {
  media: UnifiedMedia;
  item: MediaItem;
  option: SidePanelQualityOption;
  settings: ExtensionSettings;
  workFingerprint?: string;
}): EnqueueDownloadItem {
  const { media, item, option, settings, workFingerprint } = params;
  const apiOrigin = resolveSafeApiOrigin(settings.apiBaseUrl);
  const baseName = resolveItemBaseName(media, item);
  const qualitySuffix =
    option.kind === "variant" && option.variant
      ? resolveAdaptiveQualityFilenameTag({
          enabled: Boolean(
            media.extra?.youtube_helper ||
              option.muxPair ||
              option.variant.metadata?.has_audio === false ||
              (item.type === "video" &&
                isStandaloneAudioMetadata(option.variant.metadata, item.type)),
          ),
          itemType: item.type,
          extension: option.resolvedExt,
          variant: option.variant,
        })
      : undefined;
  const stem =
    option.kind === "attachment" && option.attachment?.title?.trim()
      ? `${baseName}_${option.attachment.title.trim()}`
      : appendCanonicalQualitySuffix(baseName, qualitySuffix);

  const filename = buildSafeDownloadPath({
    prefix: settings.subfolderPrefix,
    stem,
    ext: option.resolvedExt,
  });

  const refreshContext = buildRefreshContextForOption({
    media,
    item,
    option,
  });

  const spec = buildSpecFromOption({
    media,
    option,
    filename,
    apiOrigin,
    refreshContext,
    itemDurationMs: item.duration_ms,
  });

  return {
    title: stem,
    platform: media.platform,
    ...(workFingerprint ? { workFingerprint } : {}),
    fallbackUrl: option.copyUrl || option.directUrl || media.source_url,
    ...(refreshContext ? { refreshContext } : {}),
    spec,
  };
}

function buildLeafResourceSpec(params: {
  media: UnifiedMedia;
  resource: Resource;
  filename: string;
  apiOrigin: string;
}): { spec: OffscreenDownloadSpec; ext: string; primaryUrl: string; sizeBytes?: number } {
  const { media, resource, filename } = params;
  const apiOrigin = resolveSafeApiOrigin(params.apiOrigin);
  const ctx = buildExtensionTargetContext(apiOrigin);
  const extraAllowedOrigins = buildExtraAllowedOrigins(apiOrigin);
  const delivery = resource.delivery;

  if (delivery.kind === "file") {
    const avail = availableSources(delivery.sources);
    const src = avail[0] ?? delivery.sources[0];
    if (!src) throw new Error("实况资源缺少可用来源");
    const routes = deliveryRoutes(avail.length ? avail : delivery.sources, ctx);
    const primaryUrl = routes[0] || sourceUrl(src, ctx);
    const ext = resolveVariantExtension({
      variant: {
        id: resource.id,
        state: "ready",
        metadata: resource.metadata,
        delivery,
      },
      itemType: resource.role === "image" ? "image" : "video",
      primaryUrl,
      platform: media.platform,
    }).ext;
    return {
      ext,
      primaryUrl,
      sizeBytes: src.size_bytes,
      spec: {
        kind: "direct_file",
        apiOrigin,
        routes,
        filename,
        ...(confirmedFormatMime(resource.metadata)
          ? { mimeType: confirmedFormatMime(resource.metadata) }
          : {}),
        ...(src.size_bytes ? { sizeBytes: src.size_bytes } : {}),
        ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
      },
    };
  }

  if (delivery.kind === "hls") {
    const routes = deliveryRoutes(delivery.sources, ctx);
    if (!routes.length) throw new Error("实况 HLS 缺少可用来源");
    const ext = mediaExtension(resource.metadata, delivery);
    return {
      ext: ext === "bin" ? "mp4" : ext,
      primaryUrl: routes[0],
      spec: {
        kind: "hls",
        apiOrigin,
        routes,
        filename,
        ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
      },
    };
  }

  if (delivery.kind !== "segments") {
    throw new Error("该资源需要 DASH 处理能力，当前暂不支持");
  }

  const segments = buildSegmentsSpecFromDelivery(delivery, apiOrigin);
  const firstRoutes =
    segments[0]?.routes ?? (segments[0]?.url ? [segments[0].url] : []);
  const ext = mediaExtension(resource.metadata, delivery);
  return {
    ext: ext === "bin" ? "mp4" : ext,
    primaryUrl: firstRoutes[0] ?? "",
    spec: {
      kind: "segments",
      apiOrigin,
      routes: firstRoutes,
      filename,
      segments,
      ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
    },
  };
}

export interface ChecklistItemSelectionEntry {
  item: MediaItem;
  /** 1-based display index in the full album/episode list so numbering matches user expectation (`001`, `003`, ...). */
  ordinalIndex: number;
  /** Optional explicit option override (e.g. if user chose a specific variant on the active episode). */
  explicitOption?: SidePanelQualityOption | null;
}

export function buildChecklistSubfolderEnqueueItems(params: {
  media: UnifiedMedia;
  entries: ChecklistItemSelectionEntry[];
  totalCount: number;
  settings: ExtensionSettings;
  livePhotoFilter: LivePhotoSaveFilter;
  workFingerprint?: string;
}): EnqueueDownloadItem[] {
  const {
    media,
    entries,
    totalCount,
    settings,
    livePhotoFilter,
    workFingerprint,
  } = params;
  const apiOrigin = resolveSafeApiOrigin(settings.apiBaseUrl);
  const subfolder = resolveWorkBaseTitle(media);
  const out: EnqueueDownloadItem[] = [];

  for (const { item, ordinalIndex, explicitOption } of entries) {
    if (!readyItem(item)) continue;

    if (item.type === "live_photo") {
      const pairVariant = item.variants.find(
        (v): v is ReadyVariant => readyVariant(v) && v.delivery.kind === "pair",
      );
      if (pairVariant && pairVariant.delivery.kind === "pair") {
        const motionRes = pairVariant.delivery.resources.find(
          (r) => r.role === "motion" || r.role === "video",
        );
        const imageRes = pairVariant.delivery.resources.find(
          (r) => r.role === "image",
        );

        if (
          (livePhotoFilter === "both" ||
            livePhotoFilter === "motion" ||
            livePhotoFilter === "video") &&
          motionRes
        ) {
          const probe = buildLeafResourceSpec({
            media,
            resource: motionRes,
            filename: "probe.mp4",
            apiOrigin,
          });
          const motionFilename = buildSafeDownloadPath({
            prefix: settings.subfolderPrefix,
            subfolder,
            index: ordinalIndex,
            totalCount,
            stem: livePhotoFilter === "both" ? "live" : undefined,
            ext: probe.ext,
          });
          const motionRefreshContext = buildRefreshContextForResource({
            media,
            item,
            variantId: pairVariant.id,
            resource: motionRes,
          });
          out.push({
            title: `${subfolder} #${ordinalIndex} (实况视频)`,
            platform: media.platform,
            ...(workFingerprint ? { workFingerprint } : {}),
            fallbackUrl: probe.primaryUrl || media.source_url,
            ...(motionRefreshContext ? { refreshContext: motionRefreshContext } : {}),
            spec: {
              ...probe.spec,
              filename: motionFilename,
              ...(motionRefreshContext
                ? { refreshContext: motionRefreshContext }
                : {}),
            },
          });
        }

        if (
          (livePhotoFilter === "both" || livePhotoFilter === "image") &&
          imageRes
        ) {
          const probe = buildLeafResourceSpec({
            media,
            resource: imageRes,
            filename: "probe.jpg",
            apiOrigin,
          });
          const imageFilename = buildSafeDownloadPath({
            prefix: settings.subfolderPrefix,
            subfolder,
            index: ordinalIndex,
            totalCount,
            stem: livePhotoFilter === "both" ? "cover" : undefined,
            ext: probe.ext,
          });
          const imageRefreshContext = buildRefreshContextForResource({
            media,
            item,
            variantId: pairVariant.id,
            resource: imageRes,
          });
          out.push({
            title: `${subfolder} #${ordinalIndex} (实况封面)`,
            platform: media.platform,
            ...(workFingerprint ? { workFingerprint } : {}),
            fallbackUrl: probe.primaryUrl || media.source_url,
            ...(imageRefreshContext ? { refreshContext: imageRefreshContext } : {}),
            spec: {
              ...probe.spec,
              filename: imageFilename,
              ...(imageRefreshContext
                ? { refreshContext: imageRefreshContext }
                : {}),
            },
          });
        }
        continue;
      }
    }

    const chosen =
      explicitOption && explicitOption.downloadable
        ? explicitOption
        : selectPreferredQualityOption(
            buildSidePanelQualityOptions(media, item, apiOrigin),
            item,
            settings.qualityPreference,
            media,
            apiOrigin,
          );
    if (!chosen || !chosen.downloadable) continue;

    // Images use clean `001.jpg` numbering; multi-P episodes include clean episode title `001_第一集.mp4`
    const episodeStem =
      item.type === "image"
        ? undefined
        : item.title?.trim() &&
            !isPlaceholderPartTitle(item.title) &&
            item.title.trim() !== subfolder
          ? item.title.trim()
          : undefined;

    const filename = buildSafeDownloadPath({
      prefix: settings.subfolderPrefix,
      subfolder,
      index: ordinalIndex,
      totalCount,
      stem: episodeStem,
      ext: chosen.resolvedExt,
    });

    const refreshContext = buildRefreshContextForOption({
      media,
      item,
      option: chosen,
    });

    const spec = buildSpecFromOption({
      media,
      option: chosen,
      filename,
      apiOrigin,
      refreshContext,
      itemDurationMs: item.duration_ms,
    });

    out.push({
      title: episodeStem ? `${subfolder} - ${episodeStem}` : `${subfolder} #${ordinalIndex}`,
      platform: media.platform,
      ...(workFingerprint ? { workFingerprint } : {}),
      fallbackUrl: chosen.copyUrl || chosen.directUrl || media.source_url,
      ...(refreshContext ? { refreshContext } : {}),
      spec,
    });
  }

  return out;
}

/**
 * Lightweight ZIP eligibility check for interactive checklist UI state (`zipPreviewDecision`).
 * Preserves 100% parity with `buildChecklistZipEnqueueItem` while skipping filename,
 * refreshContext, and zipEntry array allocation on every checkbox toggle.
 */
export function evaluateChecklistZipEligibility(params: {
  media: UnifiedMedia;
  entries: ChecklistItemSelectionEntry[];
  settings: ExtensionSettings;
  livePhotoFilter: LivePhotoSaveFilter;
  resolveItemOptions?: (item: MediaItem) => SidePanelQualityOption[];
}): { ok: true; reason: "" } | { ok: false; reason: string } {
  const { media, entries, settings, livePhotoFilter, resolveItemOptions } = params;

  if (
    platformUsesTbvideo(media.platform) &&
    entries.some((e) => e.item.type === "video")
  ) {
    return {
      ok: false,
      reason: "该平台视频不支持内存打包 ZIP，请使用「存子文件夹」直接落盘",
    };
  }

  const apiOrigin = resolveSafeApiOrigin(settings.apiBaseUrl);
  const extraAllowedOrigins = buildExtraAllowedOrigins(apiOrigin);
  let knownBytes = 0;
  let eligibleItemCount = 0;

  const checkLeafResource = (resource: Resource): { ok: true } | { ok: false; reason: string } => {
    const probe = buildLeafResourceSpec({
      media,
      resource,
      filename: "probe.bin",
      apiOrigin,
    });
    if (probe.spec.kind === "hls") {
      return {
        ok: false,
        reason: "HLS 流媒体分片条目请使用「存子文件夹」流式落盘",
      };
    }
    if (!hasWhitelistedRoute(probe.spec.routes, extraAllowedOrigins)) {
      return {
        ok: false,
        reason:
          "该长尾站点媒体域名不在扩展打包白名单内，请使用「存子文件夹」直接通过浏览器原生保存",
      };
    }
    if (
      probe.spec.segments?.some((seg) => {
        const segRoutes = seg.routes?.length
          ? seg.routes
          : seg.url
            ? [seg.url]
            : [];
        return !hasWhitelistedRoute(segRoutes, extraAllowedOrigins);
      })
    ) {
      return {
        ok: false,
        reason:
          "该长尾站点媒体域名不在扩展打包白名单内，请使用「存子文件夹」直接通过浏览器原生保存",
      };
    }
    knownBytes += parsePositiveSafeBytes(probe.spec.sizeBytes);
    if (knownBytes > MAX_EXTENSION_ZIP_BYTES) {
      return {
        ok: false,
        reason: "已选文件体积超过 500 MB 打包上限，请使用「存子文件夹」（无体积限制）",
      };
    }
    eligibleItemCount += 1;
    return { ok: true };
  };

  for (const { item, explicitOption } of entries) {
    if (!readyItem(item)) continue;

    if (item.type === "live_photo") {
      const pairVariant = item.variants.find(
        (v): v is ReadyVariant => readyVariant(v) && v.delivery.kind === "pair",
      );
      if (pairVariant && pairVariant.delivery.kind === "pair") {
        const motionRes = pairVariant.delivery.resources.find(
          (r) => r.role === "motion" || r.role === "video",
        );
        const imageRes = pairVariant.delivery.resources.find(
          (r) => r.role === "image",
        );
        if (
          (livePhotoFilter === "both" ||
            livePhotoFilter === "motion" ||
            livePhotoFilter === "video") &&
          motionRes
        ) {
          const r = checkLeafResource(motionRes);
          if (!r.ok) return r;
        }
        if (
          (livePhotoFilter === "both" || livePhotoFilter === "image") &&
          imageRes
        ) {
          const r = checkLeafResource(imageRes);
          if (!r.ok) return r;
        }
        continue;
      }
    }

    const chosen =
      explicitOption && explicitOption.downloadable
        ? explicitOption
        : selectPreferredQualityOption(
            resolveItemOptions
              ? resolveItemOptions(item)
              : buildSidePanelQualityOptions(media, item, apiOrigin),
            item,
            settings.qualityPreference,
            media,
            apiOrigin,
          );
    if (!chosen || !chosen.downloadable) continue;

    if (chosen.muxPair && chosen.directUrl && isValidGooglevideoPlaybackUrl(chosen.directUrl)) {
      return {
        ok: false,
        reason:
          "YouTube 4K/高画质分离流需使用「存子文件夹」逐集无损合流（零内存上限）",
      };
    }
    if (chosen.dashMux) {
      return {
        ok: false,
        reason:
          "DASH 音视频分离流需使用「存子文件夹」逐集无损合流（零内存上限）",
      };
    }
    if (chosen.downloadTarget.kind === "hls") {
      return {
        ok: false,
        reason: "HLS 流媒体分片条目请使用「存子文件夹」流式落盘",
      };
    }

    const routes = chosen.routes.length
      ? chosen.routes
      : chosen.directUrl
        ? [chosen.directUrl]
        : [];
    if (!hasWhitelistedRoute(routes, extraAllowedOrigins)) {
      return {
        ok: false,
        reason:
          "该长尾站点媒体域名不在扩展打包白名单内，请使用「存子文件夹」直接通过浏览器原生保存",
      };
    }
    if (
      chosen.downloadTarget.kind === "segments" &&
      chosen.variant.delivery.kind === "segments"
    ) {
      const targetContext = buildExtensionTargetContext(apiOrigin);
      const chunks = [
        ...(chosen.variant.delivery.init ? [chosen.variant.delivery.init] : []),
        ...chosen.variant.delivery.pieces,
      ];
      const hasBlockedSegment = chunks.some((chunk) => {
        const segRoutes = deliveryRoutes(chunk.sources, targetContext);
        return !hasWhitelistedRoute(segRoutes, extraAllowedOrigins);
      });
      if (hasBlockedSegment) {
        return {
          ok: false,
          reason:
            "该长尾站点媒体域名不在扩展打包白名单内，请使用「存子文件夹」直接通过浏览器原生保存",
        };
      }
    }

    knownBytes += parsePositiveSafeBytes(chosen.sizeBytes);
    if (knownBytes > MAX_EXTENSION_ZIP_BYTES) {
      return {
        ok: false,
        reason: "已选文件体积超过 500 MB 打包上限，请使用「存子文件夹」（无体积限制）",
      };
    }
    eligibleItemCount += 1;
  }

  if (eligibleItemCount === 0) {
    return { ok: false, reason: "没有可打包的已就绪条目" };
  }
  return { ok: true, reason: "" };
}

export function buildChecklistZipEnqueueItem(params: {
  media: UnifiedMedia;
  entries: ChecklistItemSelectionEntry[];
  totalCount: number;
  settings: ExtensionSettings;
  livePhotoFilter: LivePhotoSaveFilter;
  workFingerprint?: string;
}): { ok: true; item: EnqueueDownloadItem } | { ok: false; reason: string } {
  const { media, entries, totalCount, settings, livePhotoFilter, workFingerprint } =
    params;

  if (
    platformUsesTbvideo(media.platform) &&
    entries.some((e) => e.item.type === "video")
  ) {
    return {
      ok: false,
      reason: "该平台视频不支持内存打包 ZIP，请使用「存子文件夹」直接落盘",
    };
  }

  const subfolderItems = buildChecklistSubfolderEnqueueItems({
    media,
    entries,
    totalCount,
    settings: { ...settings, subfolderPrefix: "" },
    livePhotoFilter,
    workFingerprint,
  });

  if (!subfolderItems.length) {
    return { ok: false, reason: "没有可打包的已就绪条目" };
  }

  const apiOrigin = resolveSafeApiOrigin(settings.apiBaseUrl);
  const extraAllowedOrigins = buildExtraAllowedOrigins(apiOrigin);

  let knownBytes = 0;
  const zipEntries: OffscreenZipEntrySpec[] = [];
  const batchEntries: NonNullable<MediaRefreshContext["batchEntries"]> = [];
  let canRefreshWholeArchive = true;
  let earliestExpiresAtMs: number | undefined;
  let sharedParseUrl = "";
  let sharedRefreshUrl: string | undefined;

  for (const sub of subfolderItems) {
    if (sub.spec.kind === "youtube_mux") {
      return {
        ok: false,
        reason:
          "YouTube 4K/高画质分离流需使用「存子文件夹」逐集无损合流（零内存上限）",
      };
    }
    if (sub.spec.kind === "dash_mux") {
      return {
        ok: false,
        reason:
          "DASH 音视频分离流需使用「存子文件夹」逐集无损合流（零内存上限）",
      };
    }
    if (sub.spec.kind === "hls") {
      return {
        ok: false,
        reason: "HLS 流媒体分片条目请使用「存子文件夹」流式落盘",
      };
    }
    if (!hasWhitelistedRoute(sub.spec.routes, extraAllowedOrigins)) {
      return {
        ok: false,
        reason:
          "该长尾站点媒体域名不在扩展打包白名单内，请使用「存子文件夹」直接通过浏览器原生保存",
      };
    }
    if (
      sub.spec.segments?.some((seg) => {
        const segRoutes = seg.routes?.length
          ? seg.routes
          : seg.url
            ? [seg.url]
            : [];
        return !hasWhitelistedRoute(segRoutes, extraAllowedOrigins);
      })
    ) {
      return {
        ok: false,
        reason:
          "该长尾站点媒体域名不在扩展打包白名单内，请使用「存子文件夹」直接通过浏览器原生保存",
      };
    }
    const size = parsePositiveSafeBytes(sub.spec.sizeBytes);
    knownBytes += size;
    if (knownBytes > MAX_EXTENSION_ZIP_BYTES) {
      return {
        ok: false,
        reason: "已选文件体积超过 500 MB 打包上限，请使用「存子文件夹」（无体积限制）",
      };
    }

    // Strip leading `<SafeTitle>/` so files sit cleanly inside `<SafeTitle>.zip` (or keep flat `001.jpg`)
    const slashIdx = sub.spec.filename.indexOf("/");
    const entryName =
      slashIdx >= 0 ? sub.spec.filename.slice(slashIdx + 1) : sub.spec.filename;

    zipEntries.push({
      entryName,
      routes: sub.spec.routes,
      ...(sub.spec.mimeType ? { mimeType: sub.spec.mimeType } : {}),
      ...(size > 0 ? { sizeBytes: size } : {}),
      ...(sub.spec.segments ? { segments: sub.spec.segments } : {}),
    });

    const leafCtx = sub.spec.refreshContext;
    if (
      canRefreshWholeArchive &&
      leafCtx &&
      !leafCtx.resolveUrl &&
      (sub.spec.kind === "direct_file" || sub.spec.kind === "segments") &&
      (leafCtx.variantId || leafCtx.attachmentId)
    ) {
      if (!sharedParseUrl && leafCtx.parseUrl) sharedParseUrl = leafCtx.parseUrl;
      if (!sharedRefreshUrl && leafCtx.refreshUrl) sharedRefreshUrl = leafCtx.refreshUrl;
      if (
        typeof leafCtx.expiresAtMs === "number" &&
        Number.isFinite(leafCtx.expiresAtMs)
      ) {
        earliestExpiresAtMs =
          earliestExpiresAtMs === undefined
            ? leafCtx.expiresAtMs
            : Math.min(earliestExpiresAtMs, leafCtx.expiresAtMs);
      }
      batchEntries.push({
        entryName,
        itemId: leafCtx.itemId,
        ...(leafCtx.variantId ? { variantId: leafCtx.variantId } : {}),
        ...(leafCtx.attachmentId ? { attachmentId: leafCtx.attachmentId } : {}),
        ...(leafCtx.resourceRole ? { resourceRole: leafCtx.resourceRole } : {}),
        expectedKind: sub.spec.kind,
      });
    } else {
      canRefreshWholeArchive = false;
    }
  }

  const workTitle = resolveWorkBaseTitle(media);
  const zipFilename = buildSafeDownloadPath({
    prefix: settings.subfolderPrefix,
    stem: buildCanonicalArchiveStem(workTitle, zipEntries.length),
    ext: "zip",
  });

  const archiveRefreshContext: MediaRefreshContext | undefined =
    canRefreshWholeArchive &&
    batchEntries.length === zipEntries.length &&
    batchEntries.length > 0 &&
    (sharedParseUrl || sharedRefreshUrl)
      ? {
          parseUrl:
            sharedParseUrl ||
            media.source_url?.trim() ||
            extractParseUrlFromRefreshUrl(sharedRefreshUrl) ||
            "",
          platform: media.platform,
          ...(media.content_id?.trim()
            ? { contentId: media.content_id.trim() }
            : {}),
          itemId: batchEntries[0].itemId,
          ...(sharedRefreshUrl ? { refreshUrl: sharedRefreshUrl } : {}),
          ...(earliestExpiresAtMs !== undefined
            ? { expiresAtMs: earliestExpiresAtMs }
            : {}),
          batchEntries,
        }
      : undefined;

  return {
    ok: true,
    item: {
      title: `${workTitle} (${zipEntries.length}项打包)`,
      platform: media.platform,
      ...(workFingerprint ? { workFingerprint } : {}),
      fallbackUrl: media.source_url,
      ...(archiveRefreshContext ? { refreshContext: archiveRefreshContext } : {}),
      spec: {
        kind: "batch_zip",
        apiOrigin,
        routes: zipEntries[0]?.routes ?? [],
        filename: zipFilename,
        mimeType: "application/zip",
        ...(knownBytes > 0 ? { sizeBytes: knownBytes } : {}),
        ...(extraAllowedOrigins ? { extraAllowedOrigins } : {}),
        zipEntries,
        ...(archiveRefreshContext ? { refreshContext: archiveRefreshContext } : {}),
      },
    },
  };
}

/**
 * Builds an `ENQUEUE_MULTIPART_ITEMS` payload from checklist selections so ready
 * episodes keep their prebuilt specs (including explicit user variant choices)
 * while deferred episodes stream-resolve and download in the background.
 */
export function buildChecklistMultiPartRequest(params: {
  media: UnifiedMedia;
  entries: ChecklistItemSelectionEntry[];
  totalCount: number;
  settings: ExtensionSettings;
  livePhotoFilter: LivePhotoSaveFilter;
  workFingerprint?: string;
  groupBatchId?: string;
}): Omit<EnqueueMultiPartItemsRequest, "type"> {
  const {
    media,
    entries,
    totalCount,
    settings,
    livePhotoFilter,
    workFingerprint,
    groupBatchId,
  } = params;
  const workTitle = resolveWorkBaseTitle(media);
  const items: MultiPartEnqueueItemInput[] = [];

  for (const entry of entries) {
    const { item, ordinalIndex } = entry;
    if (item.state === "unavailable") continue;
    if (readyItem(item)) {
      const builtItems = buildChecklistSubfolderEnqueueItems({
        media,
        entries: [entry],
        totalCount,
        settings,
        livePhotoFilter,
        workFingerprint,
      });
      for (const built of builtItems) {
        items.push({
          itemId: item.id,
          index: ordinalIndex,
          title: built.title,
          state: "ready",
          ...(item.resolve_url?.trim() ? { resolveUrl: item.resolve_url.trim() } : {}),
          ...(item.source_url?.trim() ? { sourceUrl: item.source_url.trim() } : {}),
          spec: built.spec,
          ...(built.fallbackUrl ? { fallbackUrl: built.fallbackUrl } : {}),
          filenameHint: built.spec.filename,
        });
      }
      continue;
    }
    const rawTitle = item.title?.trim();
    const cleanStem =
      rawTitle && !isPlaceholderPartTitle(rawTitle) && rawTitle !== workTitle
        ? rawTitle
        : undefined;
    const itemSourceUrl = item.source_url?.trim() || undefined;
    items.push({
      itemId: item.id,
      index: ordinalIndex,
      title: cleanStem ? `${workTitle} - ${cleanStem}` : `${workTitle} #${ordinalIndex}`,
      state: "deferred",
      ...(item.resolve_url?.trim() ? { resolveUrl: item.resolve_url.trim() } : {}),
      ...(itemSourceUrl ? { sourceUrl: itemSourceUrl } : {}),
      ...(itemSourceUrl || media.source_url?.trim()
        ? { fallbackUrl: itemSourceUrl || media.source_url?.trim() }
        : {}),
    });
  }

  return {
    media: {
      platform: media.platform,
      ...(media.title?.trim() ? { title: media.title.trim() } : {}),
      ...(media.author?.name?.trim() ? { authorName: media.author.name.trim() } : {}),
      ...(media.content_id?.trim() ? { contentId: media.content_id.trim() } : {}),
      ...(media.source_url?.trim() ? { sourceUrl: media.source_url.trim() } : {}),
      ...(media.refresh_url?.trim() ? { refreshUrl: media.refresh_url.trim() } : {}),
      ...(workFingerprint ? { workFingerprint } : {}),
      totalItemCount: totalCount,
    },
    items,
    qualityPreference: settings.qualityPreference,
    subfolderPrefix: settings.subfolderPrefix,
    groupBatchId: groupBatchId || `multipart-${Date.now()}`,
  };
}
