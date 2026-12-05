// Pure View-Model & Decision Logic for SidePanelResult (zero Vue/DOM/Chrome side effects).

import type { MediaGroup, MediaItem, ReadyItem, ReadyVariant, Source, UnifiedMedia } from "../types/media";
import {
  getDownloadTarget, readyItem, readyVariant, resourceSource, sourceRoutes, sourceUrl,
  type DownloadTarget, type TargetContext,
} from "../utils/mediaContract";
import {
  audioTrackRoleRank,
  buildCanonicalArchiveStem, buildCanonicalVariantDescriptor, compareCanonicalVariantDesc,
  extractDescriptionTitleFallback,
  isPlaceholderPartTitle, nonAlbumGroupsOf, resolveVariantResolution, sortVariantsCanonical,
} from "../core/media";
import { formatCodecLabel } from "../utils/mediaSources";
import {
  buildVideoVariantGroupKey,
  resolveVariantHdrTag,
} from "../core/media/variantGrouping";
import { buildSafeDownloadPath } from "./filenameSanitizer";
import {
  localizeExtensionError,
  normalizeEffectiveExtensionLocale,
  type EffectiveExtensionLocale,
} from "./i18n";
import type { BatchSaveMode, QualityPreference } from "./protocol";

export type SidePanelLayoutKind = "single" | "album" | "multi_video" | "mixed";
export type SidePanelLivePhotoFilter = "both" | "motion" | "video" | "image";

export const LIVE_PHOTO_FILTER_OPTIONS: ReadonlyArray<{ value: "both" | "motion" | "image"; label: string }> = [
  { value: "both", label: "实况视频+封面全下" },
  { value: "motion", label: "仅实况视频" },
  { value: "image", label: "仅静态图" },
];

export function getLivePhotoFilterOptions(
  locale?: EffectiveExtensionLocale,
): ReadonlyArray<{ value: "both" | "motion" | "image"; label: string }> {
  if (normalizeEffectiveExtensionLocale(locale) === "en") {
    return [
      { value: "both", label: "Video + Cover" },
      { value: "motion", label: "Motion only" },
      { value: "image", label: "Cover only" },
    ];
  }
  return LIVE_PHOTO_FILTER_OPTIONS;
}

export interface ResultQualityOptionLike {
  key: string; kind: "variant" | "attachment"; variant: ReadyVariant;
  titleLabel?: string; videoCodec?: string;
  downloadTarget: DownloadTarget; downloadable: boolean;
  deliveryMode: "opfs" | "native_direct" | "external_only";
  isAudioOnly: boolean; effectiveHasAudio: boolean; shortEdge: number;
  bitrateBps: number; sizeBytes: number; muxPair: unknown | null; isDashMux: boolean;
  resolvedExt: string; directUrl: string; copyUrl: string; routes: string[];
}

export interface SidePanelQualityGroupEntry<
  TOption extends ResultQualityOptionLike = ResultQualityOptionLike,
> {
  option: TOption;
  hiddenVariantCount: number;
  hiddenCodecs: string[];
}

export interface SidePanelQualityDisplayPlan<
  TOption extends ResultQualityOptionLike = ResultQualityOptionLike,
> {
  compactEntries: SidePanelQualityGroupEntry<TOption>[];
  allEntries: SidePanelQualityGroupEntry<TOption>[];
  hasHiddenVariants: boolean;
  totalCount: number;
  hiddenCount: number;
}

export interface SidePanelPreviewVideoSelection<
  TOption extends Pick<
    ResultQualityOptionLike,
    "key" | "titleLabel" | "isAudioOnly" | "muxPair" | "isDashMux" | "variant" | "downloadTarget" | "routes" | "directUrl"
  >,
> {
  candidates: string[];
  previewOption: TOption | null;
  isCompatibleFallbackPreview: boolean;
}

export interface ChecklistSelectionEntry<TOption extends ResultQualityOptionLike = ResultQualityOptionLike> {
  item: MediaItem; ordinalIndex: number; explicitOption?: TOption | null;
}

export interface SidePanelCollectionsState {
  collections: MediaGroup[]; allVideoOrAudioItems: MediaItem[];
  visibleEpisodes: MediaItem[]; albumItems: MediaItem[]; hasLivePhotos: boolean;
}

export interface ChecklistSelectionSummary {
  checkedCount: number; checkableTotalCount: number; allChecked: boolean;
}

export interface MixedItemTypeBadge {
  text: string; tone: "video" | "image" | "live" | "audio";
}

export interface BatchNamingPolicyDecision {
  effectiveSaveMode: BatchSaveMode; useMultiPartQueue: boolean;
  workSubfolder: string; archiveFilename: string; subfolderItemPath: string; episodeStem?: string;
}

// ============================================================================
// 1. Multi-P / Gallery Collection & Checklist Set Operations
// ============================================================================

export const isChecklistItemCheckable = (item: MediaItem): boolean => item.state !== "unavailable";

export const buildMediaWorkWatchKey = (
  media: Pick<UnifiedMedia, "platform" | "content_id" | "source_url" | "generated_at">,
): string => `${media.platform}:${media.content_id || ""}:${media.source_url || ""}:${media.generated_at || ""}`;

export function deriveSidePanelCollections(
  media: Pick<UnifiedMedia, "items" | "groups">,
  activeCollectionIdx: number,
): SidePanelCollectionsState {
  const collections = nonAlbumGroupsOf(media);
  const allVideoOrAudioItems = media.items.filter((it) => it.type === "video" || it.type === "audio");
  const group = collections[activeCollectionIdx];
  const byId = group ? new Map(allVideoOrAudioItems.map((it) => [it.id, it])) : null;
  const visibleEpisodes =
    group && byId
      ? group.item_ids.map((id) => byId.get(id)).filter((it): it is MediaItem => Boolean(it))
      : allVideoOrAudioItems;
  const albumItems = media.items.filter((it) => it.type === "image" || it.type === "live_photo");
  return {
    collections, allVideoOrAudioItems, visibleEpisodes, albumItems,
    hasLivePhotos: albumItems.some((it) => it.type === "live_photo"),
  };
}

export function resolveChecklistPool(
  layoutKind: SidePanelLayoutKind, mediaItems: readonly MediaItem[],
  albumItems: readonly MediaItem[], visibleEpisodes: readonly MediaItem[],
): MediaItem[] {
  if (layoutKind === "mixed") return [...mediaItems];
  if (layoutKind === "album") return [...albumItems];
  return layoutKind === "multi_video" ? [...visibleEpisodes] : [];
}

export function resolveInitialActiveSelection(
  media: Pick<UnifiedMedia, "default_item_id" | "items">,
  collections: readonly MediaGroup[],
): { activeCollectionIdx: number; activeItemId: string } {
  const activeItemId = media.default_item_id || media.items[0]?.id || "";
  const idx = collections.length > 0 && activeItemId
    ? collections.findIndex((g) => g.item_ids.includes(activeItemId))
    : -1;
  return { activeCollectionIdx: idx >= 0 ? idx : 0, activeItemId };
}

export const resolveActiveMediaItem = (items: readonly MediaItem[], activeItemId: string): MediaItem | null =>
  items.find((it) => it.id === activeItemId) ?? items[0] ?? null;

export const buildAllCheckedIdSet = (pool: readonly MediaItem[]): Set<string> =>
  new Set(pool.filter(isChecklistItemCheckable).map((it) => it.id));

export function toggleChecklistItemId(checkedIds: ReadonlySet<string>, item: MediaItem): Set<string> {
  const next = new Set(checkedIds);
  if (!isChecklistItemCheckable(item)) return next;
  if (next.has(item.id)) next.delete(item.id);
  else next.add(item.id);
  return next;
}

export const invertChecklistIdSet = (pool: readonly MediaItem[], checkedIds: ReadonlySet<string>): Set<string> =>
  new Set(pool.filter((it) => isChecklistItemCheckable(it) && !checkedIds.has(it.id)).map((it) => it.id));

export function summarizeChecklistSelection(pool: readonly MediaItem[], checkedIds: ReadonlySet<string>): ChecklistSelectionSummary {
  let checkedCount = 0;
  let checkableTotalCount = 0;
  for (const item of pool) {
    if (isChecklistItemCheckable(item)) checkableTotalCount += 1;
    if (checkedIds.has(item.id)) checkedCount += 1;
  }
  return { checkedCount, checkableTotalCount, allChecked: checkableTotalCount > 0 && checkedCount >= checkableTotalCount };
}

export function resolveMixedItemTypeBadge(
  item: Pick<MediaItem, "type">,
  locale?: EffectiveExtensionLocale,
): MixedItemTypeBadge {
  const isEn = normalizeEffectiveExtensionLocale(locale) === "en";
  if (item.type === "live_photo") return { text: "LIVE", tone: "live" };
  if (item.type === "image") return { text: isEn ? "Photo" : "图片", tone: "image" };
  return item.type === "audio"
    ? { text: isEn ? "Audio" : "音频", tone: "audio" }
    : { text: isEn ? "Video" : "视频", tone: "video" };
}

export function resolveMixedItemDisplayTitle(
  item: Pick<MediaItem, "type" | "title">,
  idx: number,
  mediaTitle?: string,
  locale?: EffectiveExtensionLocale,
): string {
  const rawTitle = item.title?.trim();
  if (rawTitle && rawTitle !== mediaTitle?.trim()) return rawTitle;
  const isEn = normalizeEffectiveExtensionLocale(locale) === "en";
  if (item.type === "live_photo") return isEn ? `Live Photo #${idx + 1}` : `实况照片 #${idx + 1}`;
  if (item.type === "image") return isEn ? `HD Image #${idx + 1}` : `高清图片 #${idx + 1}`;
  return item.type === "audio"
    ? isEn ? `Audio Track #${idx + 1}` : `独立音频 #${idx + 1}`
    : isEn ? `Video Clip #${idx + 1}` : `视频片段 #${idx + 1}`;
}

export function buildSelectedChecklistEntries<TOption extends ResultQualityOptionLike>(
  pool: readonly MediaItem[], checkedIds: ReadonlySet<string>,
  selectedOptionKeyByItem: Readonly<Record<string, string>>,
  resolveOptionsForItem: (item: MediaItem) => readonly TOption[],
): ChecklistSelectionEntry<TOption>[] {
  const out: ChecklistSelectionEntry<TOption>[] = [];
  for (let i = 0; i < pool.length; i++) {
    const item = pool[i];
    if (!checkedIds.has(item.id)) continue;
    const savedKey = selectedOptionKeyByItem[item.id];
    const explicitOption =
      readyItem(item) && savedKey ? resolveOptionsForItem(item).find((o) => o.key === savedKey) ?? null : null;
    out.push({ item, ordinalIndex: i + 1, explicitOption });
  }
  return out;
}

export const filterDeferredResolvableEntries = <T extends { item: MediaItem }>(entries: readonly T[]): T[] =>
  entries.filter((e) => e.item.state === "deferred" && Boolean(e.item.resolve_url));

export function preserveOriginalResolveUrl(deferredItem: MediaItem, resolved: ReadyItem): ReadyItem {
  const original = deferredItem.state !== "unavailable" ? deferredItem.resolve_url : undefined;
  return !resolved.resolve_url && original ? { ...resolved, resolve_url: original } : resolved;
}

export function mergeResolvedChecklistEntries<T extends { item: MediaItem }>(
  rawEntries: readonly T[],
  resolvedById: ReadonlyMap<string, MediaItem>,
): T[] {
  return rawEntries
    .map((entry) => ({ ...entry, item: resolvedById.get(entry.item.id) ?? entry.item }))
    .filter((entry) => readyItem(entry.item));
}

// ============================================================================
// 2. Quality / Audio-Video Candidate Sorting & Default Selection Decisions
// ============================================================================

const toDescriptor = <TOption extends ResultQualityOptionLike>(opt: TOption, originalIndex: number) =>
  buildCanonicalVariantDescriptor({
    variant: opt.variant,
    downloadable: opt.downloadable && opt.deliveryMode !== "external_only",
    isAudioOnly: opt.isAudioOnly,
    effectiveHasAudio: opt.effectiveHasAudio,
    sizeBytes: opt.sizeBytes,
    originalIndex,
  });

export const sortResultQualityCandidates = <TOption extends ResultQualityOptionLike>(options: readonly TOption[]): TOption[] =>
  sortVariantsCanonical([...options], (opt, idx) => toDescriptor(opt, idx));

export function compareVideoQualityCandidatesDesc<TOption extends ResultQualityOptionLike>(
  a: TOption, b: TOption, defaultVariantId?: string,
): number {
  const cmp = compareCanonicalVariantDesc(toDescriptor(a, 0), toDescriptor(b, 0));
  if (cmp !== 0) return cmp;
  const mp4Diff = (b.resolvedExt === "mp4" ? 1 : 0) - (a.resolvedExt === "mp4" ? 1 : 0);
  if (mp4Diff !== 0) return mp4Diff;
  return defaultVariantId ? (b.variant.id === defaultVariantId ? 1 : 0) - (a.variant.id === defaultVariantId ? 1 : 0) : 0;
}

export function selectDefaultQualityCandidate<TOption extends ResultQualityOptionLike>(
  options: readonly TOption[], item: MediaItem | null | undefined, preference: QualityPreference,
): TOption | null {
  const downloadable = options.filter((opt) => opt.downloadable && opt.deliveryMode !== "external_only");
  if (!downloadable.length) return options[0] ?? null;
  const defaultVariantId = item && readyItem(item) ? item.default?.variant_id : undefined;
  const defaultOption =
    (defaultVariantId ? downloadable.find((o) => o.kind === "variant" && o.variant.id === defaultVariantId) : undefined) ?? null;

  if (preference === "audio") {
    const rank = (ext: string) => (ext === "m4a" ? 3 : ext === "mp3" ? 2 : ext === "webm" ? 1 : 0);
    const audio = downloadable
      .filter((o) => o.isAudioOnly)
      .sort(
        (a, b) =>
          audioTrackRoleRank(b.variant) - audioTrackRoleRank(a.variant) ||
          rank(b.resolvedExt) - rank(a.resolvedExt) ||
          b.bitrateBps - a.bitrateBps ||
          b.sizeBytes - a.sizeBytes,
      );
    return audio[0] ?? defaultOption ?? downloadable[0];
  }

  const nonAudio = downloadable.filter((o) => !o.isAudioOnly);
  const pool = nonAudio.length > 0 ? nonAudio : downloadable;
  if (preference === "1080p") {
    const within1080 = pool
      .filter((o) => o.shortEdge > 0 && o.shortEdge <= 1088)
      .sort((a, b) => compareVideoQualityCandidatesDesc(a, b, defaultVariantId));
    if (within1080.length > 0) return within1080[0];
    if (defaultOption && !defaultOption.isAudioOnly) return defaultOption;
    const above1080 = pool
      .filter((o) => o.shortEdge > 1088)
      .sort((a, b) => {
        if (a.effectiveHasAudio !== b.effectiveHasAudio) {
          return a.effectiveHasAudio ? -1 : 1;
        }
        if (a.shortEdge !== b.shortEdge) return a.shortEdge - b.shortEdge;
        return compareVideoQualityCandidatesDesc(a, b, defaultVariantId);
      });
    return above1080[0] ?? pool[0];
  }
  return [...pool].sort((a, b) => compareVideoQualityCandidatesDesc(a, b, defaultVariantId))[0] ?? defaultOption ?? downloadable[0];
}

export function resolveActiveQualitySelection<TOption extends ResultQualityOptionLike>(params: {
  options: readonly TOption[]; item: MediaItem | null | undefined;
  selectedOptionKeyByItem: Readonly<Record<string, string>>; preference: QualityPreference;
  fallbackSelect?: (options: TOption[], item: MediaItem | null | undefined, preference: QualityPreference) => TOption | null;
}): TOption | null {
  const { options, item, selectedOptionKeyByItem, preference, fallbackSelect } = params;
  if (!options.length) return null;
  const savedKey = item ? selectedOptionKeyByItem[item.id] : undefined;
  const matched = savedKey ? options.find((o) => o.key === savedKey) : undefined;
  if (matched) return matched;
  return fallbackSelect ? fallbackSelect([...options], item, preference) : selectDefaultQualityCandidate(options, item, preference);
}

export function buildPreferredOptionKeyMap<TOption extends Pick<ResultQualityOptionLike, "key">>(params: {
  items: readonly MediaItem[]; resolveOptions: (item: MediaItem) => TOption[];
  selectPreferred: (options: TOption[], item: MediaItem) => TOption | null;
  baseMap?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const nextMap: Record<string, string> = params.baseMap ? { ...params.baseMap } : {};
  for (const item of params.items) {
    if (!readyItem(item)) continue;
    const preferred = params.selectPreferred(params.resolveOptions(item), item);
    if (preferred) nextMap[item.id] = preferred.key;
  }
  return nextMap;
}

export const formatQualityPreferenceLabel = (
  preference: QualityPreference,
  locale?: EffectiveExtensionLocale,
): string => {
  if (normalizeEffectiveExtensionLocale(locale) === "en") {
    return preference === "best" ? "Best quality" : preference === "1080p" ? "1080p first" : "Audio M4A";
  }
  return preference === "best" ? "最高画质" : preference === "1080p" ? "1080p 优先" : "仅音频 M4A";
};

function resolveOptionVideoCodecLabel<TOption extends ResultQualityOptionLike>(opt: TOption): string {
  const rawFromOption = typeof opt.videoCodec === "string" ? opt.videoCodec : "";
  if (rawFromOption) return formatCodecLabel(rawFromOption);
  const metaCodec = opt.variant.metadata?.video_codec;
  if (metaCodec) return formatCodecLabel(metaCodec);
  if (opt.variant.delivery.kind === "mux") {
    const vid = opt.variant.delivery.resources.find((r) => r.role === "video");
    if (vid?.metadata?.video_codec) return formatCodecLabel(vid.metadata.video_codec);
  }
  return "";
}

/**
 * Pure presentation-only grouping for SidePanel quality/track selection (U-02).
 *
 * - Collapses same-tier downloadable video variants (both `file` and `mux`, e.g.
 *   Bilibili 1080p H.264/HEVC/AV1 DASH or Douyin multi-bitrate 1080p) into 1
 *   representative card per `(resolutionTier, fpsBucket, tierSubRank, effectiveHasAudio, provenance)` tier.
 * - Preserves standalone audio tracks, `external_only`, and non-downloadable options uncollapsed.
 * - NEVER hides or silently switches `activeSelectedKey`: if the user explicitly selected
 *   a non-primary variant (e.g. AV1 or a specific bitrate), that variant is promoted as the
 *   visible representative of its group in compact view.
 */
export function groupSidePanelQualityOptions<TOption extends ResultQualityOptionLike>(
  options: readonly TOption[],
  activeSelectedKey?: string | null,
): SidePanelQualityDisplayPlan<TOption> {
  const allEntries: SidePanelQualityGroupEntry<TOption>[] = options.map((option) => ({
    option,
    hiddenVariantCount: 0,
    hiddenCodecs: [],
  }));

  const grouped = new Map<string, TOption[]>();
  const orderedKeys: string[] = [];

  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    const desc = toDescriptor(opt, i);
    const resBucket = desc.resolutionTier || desc.shortEdge || opt.shortEdge || 0;
    const canCollapse =
      opt.downloadable &&
      opt.deliveryMode !== "external_only" &&
      !opt.isAudioOnly &&
      resBucket > 0;
    const groupKey = canCollapse
      ? buildVideoVariantGroupKey({
          resolutionBucket: resBucket,
          fps: desc.fps,
          tierSubRank: desc.tierSubRank,
          hasAudio: desc.effectiveHasAudio,
          hdrTag: resolveVariantHdrTag(opt.variant),
          isOriginalProvenance: desc.isOriginalProvenance,
        })
      : JSON.stringify(["singleton", opt.key]);
    const bucket = grouped.get(groupKey);
    if (bucket) {
      bucket.push(opt);
    } else {
      grouped.set(groupKey, [opt]);
      orderedKeys.push(groupKey);
    }
  }

  const compactEntries: SidePanelQualityGroupEntry<TOption>[] = [];
  for (const key of orderedKeys) {
    const members = grouped.get(key)!;
    const activeMatch =
      activeSelectedKey && members.length > 1
        ? members.find((m) => m.key === activeSelectedKey)
        : undefined;
    const representative = activeMatch ?? members[0];
    const others = members.filter((m) => m.key !== representative.key);
    const hiddenCodecs = Array.from(
      new Set(
        others
          .map((m) => resolveOptionVideoCodecLabel(m))
          .filter((c): c is string => Boolean(c)),
      ),
    );
    compactEntries.push({
      option: representative,
      hiddenVariantCount: others.length,
      hiddenCodecs,
    });
  }

  const totalCount = options.length;
  const hiddenCount = Math.max(0, totalCount - compactEntries.length);
  return {
    compactEntries,
    allEntries,
    hasHiddenVariants: hiddenCount > 0,
    totalCount,
    hiddenCount,
  };
}

// ============================================================================
// 3. Preview Source URL Picking & Failover Decisions
// ============================================================================

export const pickSafeAssetUrl = (raw: string, brokenUrls: Readonly<Record<string, boolean>>): string =>
  raw && !brokenUrls[raw] ? raw : "";

const firstSafeUrl = (urls: readonly string[], brokenUrls: Readonly<Record<string, boolean>>): string =>
  urls.find((candidate) => Boolean(candidate) && !brokenUrls[candidate]) ?? "";

const collectUniqueUrls = (urls: readonly string[]): string[] =>
  Array.from(new Set(urls.filter((u): u is string => Boolean(u))));

export const markPreviewUrlBroken = (brokenUrls: Readonly<Record<string, boolean>>, url: string): Record<string, boolean> =>
  !url || brokenUrls[url] ? (brokenUrls as Record<string, boolean>) : { ...brokenUrls, [url]: true };

export function pickSafeSourceUrl(src: Source | null | undefined, ctx: TargetContext, brokenUrls: Readonly<Record<string, boolean>>): string {
  if (!src) return "";
  try {
    return firstSafeUrl(sourceRoutes(src, ctx), brokenUrls) || pickSafeAssetUrl(sourceUrl(src, ctx), brokenUrls);
  } catch {
    return "";
  }
}

export function resolveLivePhotoResourceRoutes(item: MediaItem, role: "image" | "motion", ctx: TargetContext): string[] {
  if (!readyItem(item)) return [];
  const pairVar = item.variants.find((v): v is ReadyVariant => readyVariant(v) && v.delivery.kind === "pair");
  if (!pairVar || pairVar.delivery.kind !== "pair") return [];
  const res = pairVar.delivery.resources.find((r) => (role === "motion" ? r.role === "motion" || r.role === "video" : r.role === "image"));
  const src = res ? resourceSource(res, ctx) : undefined;
  if (!src) return [];
  try {
    return sourceRoutes(src, ctx);
  } catch {
    return [];
  }
}

export const resolveLivePhotoResourceUrl = (item: MediaItem, role: "image" | "motion", ctx: TargetContext): string =>
  resolveLivePhotoResourceRoutes(item, role, ctx)[0] ?? "";

export const resolveSafeLivePhotoResourceUrl = (
  item: MediaItem, role: "image" | "motion", ctx: TargetContext, brokenUrls: Readonly<Record<string, boolean>>,
): string => firstSafeUrl(resolveLivePhotoResourceRoutes(item, role, ctx), brokenUrls);

export function resolvePreviewCoverUrl(params: {
  media: Pick<UnifiedMedia, "cover">; activeItem: MediaItem | null;
  activeOption: Pick<ResultQualityOptionLike, "routes" | "directUrl"> | null;
  ctx: TargetContext; brokenUrls: Readonly<Record<string, boolean>>;
}): string {
  const { media, activeItem, activeOption, ctx, brokenUrls } = params;
  const itemCover = pickSafeSourceUrl(activeItem?.cover, ctx, brokenUrls);
  if (itemCover) return itemCover;
  if (activeItem?.type === "image") {
    const img = firstSafeUrl(activeOption?.routes ?? [], brokenUrls) || pickSafeAssetUrl(activeOption?.directUrl || "", brokenUrls);
    if (img) return img;
  }
  if (activeItem?.type === "live_photo") {
    const liveImg = resolveSafeLivePhotoResourceUrl(activeItem, "image", ctx, brokenUrls);
    if (liveImg) return liveImg;
  }
  return pickSafeSourceUrl(media.cover, ctx, brokenUrls);
}

export function resolvePreviewVideoSelection<
  TOption extends Pick<
    ResultQualityOptionLike,
    "key" | "titleLabel" | "isAudioOnly" | "muxPair" | "isDashMux" | "variant" | "downloadTarget" | "routes" | "directUrl"
  >,
>(params: {
  platform: string; activeItem: MediaItem | null; activeOption: TOption | null;
  allOptions: readonly TOption[]; ctx: TargetContext;
}): SidePanelPreviewVideoSelection<TOption> {
  const { platform, activeItem, activeOption, allOptions, ctx } = params;
  if (!activeItem) {
    return { candidates: [], previewOption: null, isCompatibleFallbackPreview: false };
  }
  if (activeItem.type === "live_photo") {
    return {
      candidates: collectUniqueUrls(resolveLivePhotoResourceRoutes(activeItem, "motion", ctx)),
      previewOption: null,
      isCompatibleFallbackPreview: false,
    };
  }
  if ((activeItem.type !== "video" && activeItem.type !== "audio") || !activeOption) {
    return { candidates: [], previewOption: null, isCompatibleFallbackPreview: false };
  }
  const optionUrls = (opt: TOption) =>
    collectUniqueUrls(opt.routes.length > 0 ? opt.routes : opt.directUrl ? [opt.directUrl] : []);

  if ((platform === "youtube" && activeOption.muxPair) || activeOption.isDashMux) {
    const defaultVarId = readyItem(activeItem) ? activeItem.default?.variant_id : undefined;
    const playable = allOptions.filter(
      (o) =>
        !o.isAudioOnly && !o.muxPair && !o.isDashMux &&
        (platform === "youtube" ? o.variant.metadata?.has_audio === true : o.variant.metadata?.has_audio !== false) &&
        o.downloadTarget.kind === "file" && (o.routes.length > 0 || Boolean(o.directUrl)),
    );
    const chosen = (defaultVarId ? playable.find((o) => o.variant.id === defaultVarId) : undefined) ?? playable[0] ?? null;
    const candidates = chosen ? optionUrls(chosen) : [];
    return {
      candidates,
      previewOption: chosen,
      isCompatibleFallbackPreview: Boolean(chosen && candidates.length > 0 && chosen.key !== activeOption.key),
    };
  }
  const candidates = activeOption.downloadTarget.kind === "file" ? optionUrls(activeOption) : [];
  return {
    candidates,
    previewOption: candidates.length > 0 ? activeOption : null,
    isCompatibleFallbackPreview: false,
  };
}

export function resolvePreviewVideoCandidates<
  TOption extends Pick<
    ResultQualityOptionLike,
    "isAudioOnly" | "muxPair" | "isDashMux" | "variant" | "downloadTarget" | "routes" | "directUrl"
  > & { key?: string; titleLabel?: string },
>(params: {
  platform: string; activeItem: MediaItem | null; activeOption: TOption | null;
  allOptions: readonly TOption[]; ctx: TargetContext;
}): string[] {
  const { platform, activeItem, activeOption, allOptions, ctx } = params;
  const normalized = allOptions.map((o, idx) => ({
    ...o,
    key: o.key ?? `opt-${idx}`,
  }));
  const normalizedActive = activeOption
    ? { ...activeOption, key: activeOption.key ?? "active" }
    : null;
  return resolvePreviewVideoSelection({
    platform,
    activeItem,
    activeOption: normalizedActive,
    allOptions: normalized,
    ctx,
  }).candidates;
}

function compactTierLabelForOption(
  opt: Pick<ResultQualityOptionLike, "variant" | "titleLabel"> | null | undefined,
): string {
  if (!opt) return "";
  const metrics = resolveVariantResolution(opt.variant);
  if (metrics.tierLabel) {
    if (metrics.fps >= 50 && /^(?:8K|4K|2K)$/i.test(metrics.tierLabel)) {
      return `${metrics.tierLabel}60`;
    }
    return metrics.tierLabel;
  }
  return (opt.titleLabel || opt.variant.label || "").trim();
}

/**
 * Builds an honest, dynamic stage notice when the video player previews a compatible
 * progressive stream while a higher-spec DASH/YouTube mux variant is selected for download (P3-7).
 * Never hardcodes `720p`; derives both labels strictly from the resolved preview & download variants.
 */
export function formatPreviewDownloadNotice<
  TOption extends Pick<ResultQualityOptionLike, "variant" | "titleLabel">,
>(params: {
  previewOption: TOption | null | undefined;
  activeOption: TOption | null | undefined;
  locale?: EffectiveExtensionLocale;
}): { badgeText: string; detailTitle: string } | null {
  const { previewOption, activeOption } = params;
  if (!previewOption || !activeOption) return null;
  const isEn = normalizeEffectiveExtensionLocale(params.locale) === "en";
  const previewLabel = compactTierLabelForOption(previewOption);
  const downloadLabel = compactTierLabelForOption(activeOption);
  if (previewLabel && downloadLabel && previewLabel.toLowerCase() !== downloadLabel.toLowerCase()) {
    return isEn
      ? {
          badgeText: `Preview ${previewLabel} · Save ${downloadLabel} mux`,
          detailTitle: `Player previews compatible stream (${previewLabel}); download losslessly muxes selected ${downloadLabel} output in background`,
        }
      : {
          badgeText: `预览 ${previewLabel} · 下载 ${downloadLabel} 合流`,
          detailTitle: `播放器预览兼容直链（${previewLabel}）；点击下载将由扩展后台无损合流保存所选 ${downloadLabel} 成品`,
        };
  }
  if (downloadLabel) {
    return isEn
      ? {
          badgeText: `Compat preview · Save ${downloadLabel} mux`,
          detailTitle: `Player previews compatible stream; download losslessly muxes selected ${downloadLabel} output in background`,
        }
      : {
          badgeText: `兼容流预览 · 下载 ${downloadLabel} 合流`,
          detailTitle: `播放器预览兼容直链；点击下载将由扩展后台无损合流保存所选 ${downloadLabel} 成品`,
        };
  }
  return isEn
    ? {
        badgeText: "Compat preview · Lossless mux",
        detailTitle: "Player previews compatible stream; download losslessly muxes the selected quality in background",
      }
    : {
        badgeText: "兼容流预览 · 下载无损合流",
        detailTitle: "播放器预览兼容直链；点击下载将由扩展后台无损合流保存所选画质",
      };
}

export const pickActivePreviewVideoUrl = (
  candidates: readonly string[], routeIndex: number, brokenUrls: Readonly<Record<string, boolean>>,
): string => firstSafeUrl(candidates.slice(Math.max(0, Math.floor(routeIndex))), brokenUrls);

export function advancePreviewVideoRouteOnError(params: {
  failedUrl: string; currentPreviewUrl: string; candidates: readonly string[];
  routeIndex: number; brokenUrls: Readonly<Record<string, boolean>>;
}): { brokenUrls: Record<string, boolean>; nextRouteIndex: number } {
  const { failedUrl, currentPreviewUrl, candidates, routeIndex, brokenUrls } = params;
  if (!failedUrl) return { brokenUrls: brokenUrls as Record<string, boolean>, nextRouteIndex: routeIndex };
  const idx = candidates.indexOf(failedUrl);
  const nextRouteIndex =
    idx >= 0 ? Math.max(routeIndex, idx + 1) : failedUrl === currentPreviewUrl ? routeIndex + 1 : routeIndex;
  return { brokenUrls: markPreviewUrlBroken(brokenUrls, failedUrl), nextRouteIndex };
}

export function resolveAlbumThumbnailUrl(
  item: MediaItem, ctx: TargetContext, brokenUrls: Readonly<Record<string, boolean>>,
): string {
  const cover = pickSafeSourceUrl(item.cover, ctx, brokenUrls);
  if (cover) return cover;
  if (item.type === "live_photo") return resolveSafeLivePhotoResourceUrl(item, "image", ctx, brokenUrls);
  if (readyItem(item)) {
    const target = getDownloadTarget(item, null, ctx);
    if (target.kind === "file") return firstSafeUrl(target.routes, brokenUrls) || pickSafeAssetUrl(target.url, brokenUrls);
  }
  return "";
}

export function resolveDirectCopyCandidateUrl(params: {
  media: Pick<UnifiedMedia, "source_url">; activeItem: MediaItem | null;
  activeOption: Pick<ResultQualityOptionLike, "isDashMux" | "copyUrl" | "directUrl"> | null; copyCtx: TargetContext;
}): string {
  const { media, activeItem, activeOption, copyCtx } = params;
  if (activeOption?.isDashMux) return "";
  if (activeOption?.copyUrl) return activeOption.copyUrl;
  if (activeOption?.directUrl) return activeOption.directUrl;
  if (activeItem?.type === "live_photo") {
    return resolveLivePhotoResourceUrl(activeItem, "motion", copyCtx) || resolveLivePhotoResourceUrl(activeItem, "image", copyCtx);
  }
  return media.source_url || "";
}

export const resolveDirectCopyButtonTitle = (
  isDashMux: boolean,
  locale?: EffectiveExtensionLocale,
): string => {
  if (normalizeEffectiveExtensionLocale(locale) === "en") {
    return isDashMux
      ? "Split video/audio streams require lossless muxing via extension"
      : "Copy direct link for the selected quality";
  }
  return isDashMux ? "音视频分离流需经扩展无损合流" : "复制当前选中画质直链到剪贴板";
};

// ============================================================================
// 4. Batch Download ZIP / Subdirectory Policy & Naming Decisions
// ============================================================================

export const resolveEffectiveBatchSaveMode = (
  requestedMode: BatchSaveMode | undefined, zipDecision: { ok: boolean },
): BatchSaveMode => (requestedMode === "zip" && zipDecision.ok ? "zip" : "subfolder");

export function resolveZipModeTooltip(
  layoutKind: SidePanelLayoutKind,
  zipDecision: { ok: boolean; reason: string },
  locale?: EffectiveExtensionLocale,
): string {
  const isEn = normalizeEffectiveExtensionLocale(locale) === "en";
  if (!zipDecision.ok) return localizeExtensionError(zipDecision.reason, locale);
  if (isEn) {
    if (layoutKind === "multi_video") return "Pack selected episodes into one ZIP archive (up to 500 MB)";
    return layoutKind === "mixed"
      ? "Pack selected mixed items into one uncompressed ZIP archive"
      : "Pack selected items into one uncompressed ZIP archive";
  }
  if (layoutKind === "multi_video") return "将已选分P打包为单个 ZIP 文件（500 MB 以内）";
  return layoutKind === "mixed" ? "将已选混排条目无压缩打包为单个 ZIP 文件保存" : "将已选条目无压缩打包为单个 ZIP 文件保存";
}

export const shouldStreamBatchViaMultiPart = (layoutKind: SidePanelLayoutKind, entries: readonly { item: MediaItem }[]): boolean =>
  layoutKind === "multi_video" || entries.some((e) => e.item.state === "deferred");

export const resolveBatchWorkSubfolderName = (
  media: Pick<UnifiedMedia, "title" | "description" | "author" | "platform" | "content_id">,
): string =>
  media.title?.trim() ||
  extractDescriptionTitleFallback(media.description) ||
  media.author?.name?.trim() ||
  `${media.platform}_${media.content_id || "media"}`;

export function resolveChecklistItemEpisodeStem(item: Pick<MediaItem, "type" | "title">, workSubfolder: string): string | undefined {
  if (item.type === "image") return undefined;
  const trimmed = item.title?.trim();
  return trimmed && !isPlaceholderPartTitle(trimmed) && trimmed !== workSubfolder ? trimmed : undefined;
}

export function decideBatchNamingPolicy(params: {
  media: Pick<UnifiedMedia, "title" | "description" | "author" | "platform" | "content_id">;
  layoutKind: SidePanelLayoutKind; requestedSaveMode: BatchSaveMode;
  zipDecision: { ok: boolean; reason: string }; subfolderPrefix?: string; totalCount: number;
  item?: Pick<MediaItem, "type" | "title">; ordinalIndex?: number; ext?: string;
  livePhotoFilter?: SidePanelLivePhotoFilter; hasDeferredEntries?: boolean;
}): BatchNamingPolicyDecision {
  const effectiveSaveMode = resolveEffectiveBatchSaveMode(params.requestedSaveMode, params.zipDecision);
  const useMultiPartQueue =
    effectiveSaveMode === "subfolder" && (params.layoutKind === "multi_video" || Boolean(params.hasDeferredEntries));
  const workSubfolder = resolveBatchWorkSubfolderName(params.media);
  const safeTotal = Math.max(1, Math.trunc(params.totalCount || 1));
  const archiveFilename = buildSafeDownloadPath({
    prefix: params.subfolderPrefix, stem: buildCanonicalArchiveStem(workSubfolder, safeTotal), ext: "zip",
  });
  const episodeStem =
    params.item?.type === "live_photo"
      ? params.livePhotoFilter === "both" ? "live" : undefined
      : params.item ? resolveChecklistItemEpisodeStem(params.item, workSubfolder) : undefined;
  const subfolderItemPath = buildSafeDownloadPath({
    prefix: params.subfolderPrefix, subfolder: workSubfolder,
    index: params.ordinalIndex ?? 1, totalCount: safeTotal, stem: episodeStem,
    ext: params.ext || (params.item?.type === "image" ? "jpg" : "mp4"),
  });
  return {
    effectiveSaveMode, useMultiPartQueue, workSubfolder, archiveFilename, subfolderItemPath,
    ...(episodeStem ? { episodeStem } : {}),
  };
}
