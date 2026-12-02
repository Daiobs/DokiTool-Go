import type { MediaGroup, MediaItem, UnifiedMedia } from "../../types/media";

/**
 * Shared layout classification & single-video title hygiene helpers consumed by
 * both Web SPA and Chrome Extension. Zero DOM, zero `chrome.*`, zero platform
 * name hardcoding.
 */

export type CoreMediaLayoutKind =
  | "empty"
  | "single_video"
  | "single_audio"
  | "single_image"
  | "live_photo"
  | "album"
  | "multi_video";

export function nonAlbumGroupsOf(
  media: Pick<UnifiedMedia, "groups"> | null | undefined,
): MediaGroup[] {
  return (media?.groups ?? []).filter((group) => group.kind !== "album");
}

/**
 * True only when the media genuinely has >1 collection groups or any group with
 * >1 total/listed items. Prevents single-P works returning `total_count: 1` from
 * entering multi-episode/collection layouts.
 */
export function hasMultiCollectionGroups(
  media: Pick<UnifiedMedia, "groups"> | null | undefined,
): boolean {
  const collections = nonAlbumGroupsOf(media);
  return (
    collections.length > 1 ||
    collections.some(
      (group) =>
        (group.total_count ?? 0) > 1 || (group.item_ids?.length ?? 0) > 1,
    )
  );
}

export function classifyMediaCollectionLayout(
  media: Pick<UnifiedMedia, "items" | "groups"> | null | undefined,
): CoreMediaLayoutKind {
  if (!media || !Array.isArray(media.items) || media.items.length === 0) {
    return "empty";
  }
  const items: MediaItem[] = media.items;
  const groups = media.groups ?? [];
  const hasExplicitMultiGroup = groups.some(
    (group) =>
      (group.kind === "multipart" || group.kind === "collection") &&
      ((group.total_count ?? group.item_ids.length) > 1 ||
        group.item_ids.length > 1),
  );
  if (hasExplicitMultiGroup) {
    return "multi_video";
  }
  if (items.length === 1) {
    const only = items[0];
    if (only.type === "video") return "single_video";
    if (only.type === "audio") return "single_audio";
    if (only.type === "image") return "single_image";
    if (only.type === "live_photo") return "live_photo";
    return "single_video";
  }
  const hasImageOrLive = items.some(
    (item) => item.type === "image" || item.type === "live_photo",
  );
  const allAudioOrVideo = items.every(
    (item) => item.type === "video" || item.type === "audio",
  );
  if (allAudioOrVideo) {
    return "multi_video";
  }
  if (hasImageOrLive) {
    return "album";
  }
  return "multi_video";
}

export function isSingleVideoWork(
  media: Pick<UnifiedMedia, "items" | "groups"> | null | undefined,
): boolean {
  const kind = classifyMediaCollectionLayout(media);
  return kind === "single_video" || kind === "single_audio";
}

const PLACEHOLDER_PART_TITLE_RE =
  /^(?:P\d+|第?\s*\d+\s*[集话期話]|序列\s*\d+)$/i;
const HASHTAG_TOKEN_RE = /[#＃][^\s#＃]+/;
const MEANINGFUL_TEXT_STRIP_RE = /[\s\p{P}\p{S}]+/gu;
const TRAILING_SEPARATOR_NOISE_RE = /[.。…·\-_—–|/\s]+$/u;
const MIN_PRE_HASHTAG_MEANINGFUL_CHARS = 4;

/**
 * Identifies meaningless single-part / collection episode placeholders such as
 * `P1`, `第1集`, `第2话`, `3期`, or `序列 01` that must never overshadow the
 * real work title (`media.title`).
 */
export function isPlaceholderPartTitle(
  title: string | null | undefined,
): boolean {
  const trimmed = (title ?? "").trim();
  if (!trimmed) return true;
  return PLACEHOLDER_PART_TITLE_RE.test(trimmed);
}

/**
 * Extracts a clean title / filename fallback from `media.description` when an
 * upstream platform leaves `media.title` empty (e.g. untitled Xiaohongshu /
 * Instagram / X posts):
 * - Uses the first non-empty line with collapsed inline whitespace.
 * - By default (filenames/subfolders), strips trailing `#topic` tags whenever
 *   at least 4 meaningful characters precede the first hashtag; otherwise
 *   keeps the caption with bare `#` markers removed.
 * - When `preserveHashtags` is true (UI card headings), keeps the clean first
 *   non-empty line intact.
 */
export function extractDescriptionTitleFallback(
  description: string | null | undefined,
  options?: { preserveHashtags?: boolean },
): string {
  const raw = typeof description === "string" ? description : "";
  if (!raw.trim()) return "";
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";

  if (options?.preserveHashtags) {
    return firstLine.replace(/[\s#＃.。…]+/g, "").length > 0 ? firstLine : "";
  }

  const hashMatch = HASHTAG_TOKEN_RE.exec(firstLine);
  if (hashMatch && typeof hashMatch.index === "number") {
    const beforeHash = firstLine
      .slice(0, hashMatch.index)
      .replace(TRAILING_SEPARATOR_NOISE_RE, "")
      .trim();
    const meaningfulLen = Array.from(
      beforeHash.replace(MEANINGFUL_TEXT_STRIP_RE, ""),
    ).length;
    if (meaningfulLen >= MIN_PRE_HASHTAG_MEANINGFUL_CHARS) {
      return beforeHash;
    }
    const dehashed = firstLine
      .replace(/[#＃]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const dehashedMeaningful = Array.from(
      dehashed.replace(MEANINGFUL_TEXT_STRIP_RE, ""),
    ).length;
    return dehashedMeaningful > 0 ? dehashed : "";
  }

  const cleaned = firstLine.replace(TRAILING_SEPARATOR_NOISE_RE, "").trim();
  const cleanedMeaningful = Array.from(
    cleaned.replace(MEANINGFUL_TEXT_STRIP_RE, ""),
  ).length;
  return cleanedMeaningful > 0 ? cleaned : "";
}

/**
 * Resolves the cleanest human title for download filenames & result cards:
 * - For single-item works (or responses with `itemCount === 1`), strictly
 *   prioritizes work title (`media.title`) over raw single-part `item.title`
 *   (preventing `mmexport*.mp4` / `序列 01` / `P1` pollution), then falls back
 *   to non-placeholder `item.title` -> `workDescription` -> `authorName` -> `fallback`.
 * - For audio-only client-session items, strips trailing container hints before
 *   falling back to description / author.
 * - For multi-item works, skips meaningless placeholder episode titles (`P1`,
 *   `第1集`, `序列 01`) in favor of `workTitle` -> `workDescription`, otherwise
 *   uses `itemTitle`.
 */
export function resolvePreferredMediaTitle(params: {
  isSingleItem: boolean;
  itemCount?: number;
  isAttachment?: boolean;
  isStandaloneAudioItem?: boolean;
  workTitle?: string | null;
  workDescription?: string | null;
  preserveDescriptionHashtags?: boolean;
  itemTitle?: string | null;
  authorName?: string | null;
  fallback?: string | null;
}): string {
  const workTitle = (params.workTitle ?? "").trim();
  const itemTitle = (params.itemTitle ?? "").trim();
  const descTitle = extractDescriptionTitleFallback(params.workDescription, {
    preserveHashtags: params.preserveDescriptionHashtags,
  });
  const authorName = (params.authorName ?? "").trim();
  const fallback = (params.fallback ?? "").trim();
  const itemIsPlaceholder = isPlaceholderPartTitle(itemTitle);
  const effectiveSingle =
    params.isSingleItem ||
    (typeof params.itemCount === "number" && params.itemCount === 1);

  if (params.isStandaloneAudioItem) {
    return (
      workTitle ||
      itemTitle.replace(/\s*\((?:M4A|WEBM)[^)]*\)$/i, "").trim() ||
      descTitle ||
      authorName ||
      fallback
    );
  }
  if (effectiveSingle) {
    return (
      (params.isAttachment && itemTitle && !itemIsPlaceholder
        ? itemTitle
        : "") ||
      workTitle ||
      (itemTitle && !itemIsPlaceholder ? itemTitle : "") ||
      descTitle ||
      itemTitle ||
      authorName ||
      fallback
    );
  }
  if (itemIsPlaceholder) {
    return workTitle || descTitle || itemTitle || authorName || fallback;
  }
  return itemTitle || workTitle || descTitle || authorName || fallback;
}

/**
 * Computes an optional resolution / audio tag suffix for filenames when a work
 * carries client-session/multi-tier adaptive variants (e.g. `1080p`, `audio`).
 */
export function resolveAdaptiveQualityFilenameTag(params: {
  enabled: boolean;
  itemType?: string;
  extension?: string;
  variant?: {
    label?: string;
    metadata?: {
      mime_type?: string;
      width?: number;
      height?: number;
      has_audio?: boolean;
      video_codec?: string;
    };
  };
}): string | undefined {
  if (!params.enabled) return undefined;
  const variant = params.variant;
  const mime = String(variant?.metadata?.mime_type || "").toLowerCase();
  if (
    params.itemType === "audio" ||
    params.extension === "m4a" ||
    mime.startsWith("audio/") ||
    (variant?.metadata?.has_audio === true &&
      !variant?.metadata?.video_codec &&
      !variant?.metadata?.width &&
      !variant?.metadata?.height)
  ) {
    return "audio";
  }
  const w = Number(variant?.metadata?.width);
  const h = Number(variant?.metadata?.height);
  if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
    return `${Math.min(w, h)}p`;
  }
  const labelMatch = String(variant?.label || "").match(/(\d{3,4}p)/i);
  if (labelMatch) {
    return labelMatch[1].toLowerCase();
  }
  return undefined;
}

/**
 * Appends an adaptive quality/audio suffix (`_1080p`, `_2160p`, `_audio`) onto
 * a base filename stem idempotently so Web (M2) and Extension (M3) produce
 * identical stems for the same work & quality choice.
 */
export function appendCanonicalQualitySuffix(
  baseStem: string,
  qualityTag: string | null | undefined,
): string {
  const stem = (baseStem || "").trim();
  const tag = (qualityTag || "").trim().replace(/\s+/g, "_");
  if (!stem || !tag) return stem;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?:^|[\\s_-])${escaped}$`, "i").test(stem)) {
    return stem;
  }
  return `${stem}_${tag}`;
}

/**
 * Canonical archive stem shared by Web (M2) and Extension (M3): appends `_<N>P`
 * idempotently (e.g. `作品标题_9P` -> `作品标题_9P.zip`).
 */
export function buildCanonicalArchiveStem(
  baseStem: string,
  count: number,
): string {
  const stem = (baseStem || "").trim();
  const safeCount = Math.max(1, Math.trunc(Number(count) || 1));
  const suffix = `${safeCount}P`;
  if (!stem) return suffix;
  if (new RegExp(`(?:^|[\\s_-])${safeCount}P$`, "i").test(stem)) {
    return stem;
  }
  return `${stem}_${suffix}`;
}
