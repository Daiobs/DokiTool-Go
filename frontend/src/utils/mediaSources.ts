import type { Variant } from "../types/media";

export function formatCodecLabel(rawCodec: unknown): string {
  if (typeof rawCodec !== "string") return "";
  const trimmed = rawCodec.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === "av1" || lower === "av01" || lower.startsWith("av01.")) {
    return "AV1";
  }
  if (
    lower === "h264" ||
    lower === "h.264" ||
    lower === "avc1" ||
    lower.startsWith("avc1.") ||
    lower === "avc3" ||
    lower.startsWith("avc3.")
  ) {
    return "H.264";
  }
  if (
    lower === "vp9" ||
    lower.startsWith("vp9.") ||
    lower === "vp09" ||
    lower.startsWith("vp09.")
  ) {
    return "VP9";
  }
  if (
    lower === "hevc" ||
    lower === "h265" ||
    lower === "h.265" ||
    lower === "hev1" ||
    lower.startsWith("hev1.") ||
    lower === "hvc1" ||
    lower.startsWith("hvc1.")
  ) {
    return "HEVC";
  }
  if (lower === "aac" || lower === "mp4a" || lower.startsWith("mp4a.")) {
    return "AAC";
  }
  if (lower === "opus" || lower.startsWith("opus.")) {
    return "Opus";
  }
  return trimmed;
}

/** Facts only: keep conflicting layers visible instead of inventing a combined ranking. */
export function variantSpecifications(
  variant: Variant,
  locale = "zh-CN",
): string[] {
  if (variant.state === "deferred") return [];
  const layers = [
    variant.metadata,
    ...("resources" in variant.delivery ? variant.delivery.resources.map((resource) => resource.metadata) : []),
  ];
  const hdrLabels = {
    sdr: "SDR", hdr10: "HDR10", hdr10_plus: "HDR10+",
    hlg: "HLG", dolby_vision: "Dolby Vision", hdr_unknown: "HDR",
  };
  const isEn = locale === "en";
  const formatAudioLangSpec = (metadata: NonNullable<(typeof layers)[number]>): string => {
    const lang = typeof metadata.audio_language === "string" ? metadata.audio_language.trim() : "";
    const role = metadata.audio_language_role;
    const langDisplay = lang ? lang.toUpperCase() : "";
    if (role === "main") {
      const tag = isEn ? "Original" : "原声";
      return langDisplay ? `${tag} · ${langDisplay}` : tag;
    }
    if (role === "alternate") {
      const tag = isEn ? "Dubbed" : "配音";
      return langDisplay ? `${tag} · ${langDisplay}` : tag;
    }
    return langDisplay;
  };
  const specifications = layers.flatMap((metadata) => metadata ? [
      metadata.width && metadata.height ? `${metadata.width}×${metadata.height}` : metadata.width ? `${metadata.width}w` : "",
      metadata.fps ? `${metadata.fps} fps` : "",
      metadata.hdr_type ? hdrLabels[metadata.hdr_type] : "",
      metadata.video_codec ? formatCodecLabel(metadata.video_codec) : "",
      metadata.audio_codec ? formatCodecLabel(metadata.audio_codec) : "",
      formatAudioLangSpec(metadata),
      metadata.audio_channels ? `${metadata.audio_channels} ch` : "",
    ].filter(Boolean) : [],
  );
  return [...new Set(specifications)];
}

const GROUP_60FPS_RE =
  /(?:^|[^0-9])(?:\d{3,4}p|2k|4k|8k)60(?=$|[^a-z0-9])|\b60\s*fps\b/i;
const GROUP_HIGH_BITRATE_PLUS_RE = /(?:^|[^0-9])\d{3,4}p\+(?=$|[^a-z0-9])/i;

function resolveDisplayGroupBucket(variant: Variant): number {
  if (variant.state === "deferred") return 0;
  const videoRes =
    variant.delivery.kind === "mux"
      ? variant.delivery.resources.find((r) => r.role === "video")
      : undefined;
  const meta = variant.metadata;
  const resMeta = videoRes?.metadata;
  const rawW = Number(meta?.width ?? resMeta?.width ?? 0);
  const rawH = Number(meta?.height ?? resMeta?.height ?? 0);
  const width = Number.isFinite(rawW) && rawW > 0 ? rawW : 0;
  const height = Number.isFinite(rawH) && rawH > 0 ? rawH : 0;
  const rawLabel = typeof variant.label === "string" ? variant.label.trim() : "";

  if (width > 0 && height > 0) {
    const shortEdge = Math.min(width, height);
    const longEdge = Math.max(width, height);
    if (shortEdge >= 4320 || longEdge >= 7680 || /\b8k\b/i.test(rawLabel)) return 4320;
    if (shortEdge >= 2160 || longEdge >= 3840 || /\b4k\b/i.test(rawLabel)) return 2160;
    if (shortEdge >= 1440 || longEdge >= 2560 || /\b2k\b/i.test(rawLabel)) return 1440;
    if (shortEdge >= 1080 || longEdge >= 1920) return 1080;
    if (shortEdge >= 720 || longEdge >= 1280) return 720;
    return shortEdge;
  }

  if (variant.delivery.kind === "mux" && rawLabel) {
    if (/\b8k\b/i.test(rawLabel) || /(?:^|[^0-9])8k60(?=$|[^a-z0-9])/i.test(rawLabel)) return 4320;
    if (/\b4k\b/i.test(rawLabel) || /(?:^|[^0-9])4k60(?=$|[^a-z0-9])/i.test(rawLabel)) return 2160;
    if (/\b2k\b/i.test(rawLabel) || /(?:^|[^0-9])2k60(?=$|[^a-z0-9])/i.test(rawLabel)) return 1440;
    const pMatch = /(?:^|[^0-9])(\d{3,4})p(?:60|\+)?(?=$|[^a-z0-9])/i.exec(rawLabel);
    if (pMatch) {
      const p = Number(pMatch[1]);
      if (Number.isFinite(p) && p > 0) return p;
    }
  }
  return 0;
}

/** Presentation only: never selects a default or merges delivery identities. */
export function groupVariantsForDisplay(variants: Variant[]): Variant[][] {
  const groups = new Map<string, Variant[]>();
  for (const variant of variants) {
    const isDeferred = variant.state === "deferred";
    const meta = isDeferred ? undefined : variant.metadata;
    const deliveryKind = isDeferred ? "" : variant.delivery.kind;
    const videoRes =
      !isDeferred && variant.delivery.kind === "mux"
        ? variant.delivery.resources.find((r) => r.role === "video")
        : undefined;
    const resMeta = videoRes?.metadata;
    const isAudioOnly = Boolean(
      !isDeferred &&
        ((typeof meta?.mime_type === "string" &&
          meta.mime_type.toLowerCase().startsWith("audio/")) ||
          (meta?.has_audio === true &&
            !meta.video_codec &&
            !meta.width &&
            !meta.height &&
            !resMeta?.width &&
            !resMeta?.height)),
    );
    const resBucket =
      !isDeferred &&
      (deliveryKind === "file" || deliveryKind === "mux") &&
      variant.provenance !== "original_endpoint" &&
      !isAudioOnly
        ? resolveDisplayGroupBucket(variant)
        : 0;
    const rawLabel = typeof variant.label === "string" ? variant.label.trim() : "";
    const rawFps = Number(meta?.fps ?? resMeta?.fps ?? 0);
    const fps =
      Number.isFinite(rawFps) && rawFps > 0
        ? rawFps
        : GROUP_60FPS_RE.test(rawLabel)
          ? 60
          : 0;
    const fpsBucket = fps >= 50 ? 60 : 30;
    const tierSubRank = GROUP_HIGH_BITRATE_PLUS_RE.test(rawLabel) ? 1 : 0;
    const hasAudioBucket =
      !isDeferred && variant.delivery.kind === "mux"
        ? variant.delivery.resources.some((r) => r.role === "audio")
          ? 1
          : 0
        : meta?.has_audio === false
          ? 0
          : 1;
    const rawHdr = meta?.hdr_type ?? resMeta?.hdr_type;
    const hdrTag = rawHdr && rawHdr !== "sdr" ? rawHdr : "";
    const key =
      resBucket > 0
        ? JSON.stringify([
            "video",
            resBucket,
            fpsBucket,
            tierSubRank,
            hasAudioBucket,
            hdrTag,
          ])
        : JSON.stringify(["variant", variant.id]);
    const group = groups.get(key);
    if (group) group.push(variant);
    else groups.set(key, [variant]);
  }
  return [...groups.values()];
}
const WEIBO_QUALITY_LABELS: Record<string, [string, string]> = {
  mp4_8k_mp4: ["8K", "8K"],
  hevc_mp4_8k: ["8K", "8K"],
  h265_mp4_8k: ["8K", "8K"],
  mp4_4k_mp4: ["4K", "4K"],
  hevc_mp4_4k: ["4K", "4K"],
  h265_mp4_4k: ["4K", "4K"],
  mp4_2k_mp4: ["2K", "2K"],
  hevc_mp4_2k: ["2K", "2K"],
  h265_mp4_2k: ["2K", "2K"],
  mp4_1080p_mp4: ["1080p", "1080p"],
  mp4_1080p: ["1080p", "1080p"],
  hevc_mp4_1080p: ["1080p", "1080p"],
  h265_mp4_1080p: ["1080p", "1080p"],
  mp4_720p_mp4: ["720p", "720p"],
  mp4_720p: ["720p", "720p"],
  hevc_mp4_720p: ["720p", "720p"],
  h265_mp4_720p: ["720p", "720p"],
  mp4_hd: ["高清", "HD"],
  mp4_hd_mp4: ["高清", "HD"],
  mp4_hd_url: ["高清", "HD"],
  hevc_mp4_hd: ["高清", "HD"],
  h265_mp4_hd: ["高清", "HD"],
  inch_4_mp4_hd: ["高清", "HD"],
  inch_5_mp4_hd: ["高清", "HD"],
  inch_5_5_mp4_hd: ["高清", "HD"],
  stream_url_hd: ["高清", "HD"],
  mp4_sd: ["标清", "SD"],
  mp4_sd_mp4: ["标清", "SD"],
  mp4_sd_url: ["标清", "SD"],
  stream_url: ["标清", "SD"],
  mp4_ld: ["流畅", "LD"],
  mp4_ld_mp4: ["流畅", "LD"],
  hevc_mp4_ld: ["流畅", "LD"],
  h265_mp4_ld: ["流畅", "LD"],
};

function normalizeRawVariantLabel(raw: string, locale: string): string {
  const mapped = WEIBO_QUALITY_LABELS[raw.trim().toLowerCase()];
  if (mapped) return locale === "en" ? mapped[1] : mapped[0];
  const resMatch = /^(?:hevc_|h265_)?mp4_(\d{3,4}p|[248]k)(?:_mp4)?$/i.exec(
    raw.trim(),
  );
  if (resMatch) {
    const token = resMatch[1];
    return /k$/i.test(token) ? token.toUpperCase() : token.toLowerCase();
  }
  return raw;
}

const GENERIC_TIER_LABELS = new Set<string>([
  "mp4_hd",
  "mp4_hd_mp4",
  "mp4_hd_url",
  "hevc_mp4_hd",
  "h265_mp4_hd",
  "inch_4_mp4_hd",
  "inch_5_mp4_hd",
  "inch_5_5_mp4_hd",
  "stream_url_hd",
  "mp4_sd",
  "mp4_sd_mp4",
  "mp4_sd_url",
  "stream_url",
  "mp4_ld",
  "mp4_ld_mp4",
  "hevc_mp4_ld",
  "h265_mp4_ld",
  "高清",
  "hd",
  "标清",
  "sd",
  "流畅",
  "ld",
]);

function formatResolutionFromDimensions(width: number, height: number): string {
  return `${Math.min(width, height)}p`;
}

/** Display backend metadata without ranking or changing the selected version. */
export function variantLabel(
  variant: Variant | undefined,
  locale = "zh-CN",
): string {
  if (!variant) return locale === "en" ? "Unknown quality" : "画质未知";
  const { width, height } =
    variant.state === "deferred" ? {} : variant.metadata || {};
  if (variant.label) {
    const trimmedKey = variant.label.trim().toLowerCase();
    if (width && height && GENERIC_TIER_LABELS.has(trimmedKey)) {
      return formatResolutionFromDimensions(width, height);
    }
    return normalizeRawVariantLabel(variant.label, locale);
  }
  if (width && height) return formatResolutionFromDimensions(width, height);
  if (width) return `${width}w`;
  return locale === "en" ? "Unknown quality" : "画质未知";
}
export function formatMediaSize(size: unknown, locale = "zh-CN"): string {
  const bytes =
    typeof size === "number" || (typeof size === "string" && size.trim())
      ? Number(size)
      : NaN;
  if (!Number.isSafeInteger(bytes) || bytes <= 0)
    return locale === "en" ? "Size unknown" : "大小未知";
  if (bytes < 100000) return "<0.1 MB";
  return `${(bytes / 1000000).toFixed(1)} MB`;
}
