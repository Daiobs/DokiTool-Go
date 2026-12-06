import { formatMediaSize } from "../../utils/mediaSources";

const CJK_RE = /[\u4e00-\u9fff]/;

const SILENT_ONLY_PART_RE =
  /^(?:仅视频(?:无声)?|无声视频|无音频|无声|video[\s-]*only(?:\s*,?\s*no\s+audio|\s+silent)?|silent(?:\s+video)?(?:\s+only)?|without\s+audio|no\s+audio|no\s+sound|muted)$/i;

export const stripSilentOnlyNotice = (label: unknown): string => {
  if (typeof label !== "string" || !label) return "";
  const cleanedParens = label.replace(
    /\s*([（(])([^()（）]*)([)）])/g,
    (_match, open, inner, close) => {
      const parts = String(inner)
        .split(/\s*[·•,，]\s*/)
        .map((p) => p.trim())
        .filter((p) => p && !SILENT_ONLY_PART_RE.test(p));
      if (!parts.length) return "";
      return open === "（" && close === "）"
        ? `（${parts.join(" · ")}）`
        : ` (${parts.join(" · ")})`;
    },
  );
  return cleanedParens
    .replace(
      /\s*[·•]\s*(?:仅视频(?:无声)?|无声视频|无音频|无声|video[\s-]*only(?:\s*,?\s*no\s+audio|\s+silent)?|silent(?:\s+video)?(?:\s+only)?|without\s+audio|no\s+audio|no\s+sound|muted)\s*$/i,
      "",
    )
    .trim();
};

export const parsePositiveSafeBytes = (raw: unknown): number => {
  const n =
    typeof raw === "number" || (typeof raw === "string" && raw.trim())
      ? Number(raw)
      : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

export const resolveVariantDimensions = (variant: any) => {
  const meta = variant?.state === "deferred" ? undefined : variant?.metadata;
  const w = Number(meta?.width) || 0;
  const h = Number(meta?.height) || 0;
  const shortEdge = w > 0 && h > 0 ? Math.min(w, h) : h || w;
  const longEdge = Math.max(w, h);
  return { w, h, shortEdge, longEdge };
};

export const resolveYouTubeHighResTier = (variant: any): string => {
  const { shortEdge, longEdge } = resolveVariantDimensions(variant);
  if (shortEdge >= 4320 || longEdge >= 7680) return "8K";
  if (shortEdge >= 2160 || longEdge >= 3840) return "4K";
  if (shortEdge >= 1440 || longEdge >= 2560) return "2K";
  return "";
};

export const resolveYouTubeDownloadTier = (variant: any): string => {
  if (!variant) return "";
  const rawLabel = typeof variant.label === "string" ? variant.label.trim() : "";
  const { shortEdge, longEdge } = resolveVariantDimensions(variant);
  if (/\b8k\b/i.test(rawLabel) || shortEdge >= 4320 || longEdge >= 7680) {
    return "8K";
  }
  if (/\b4k\b/i.test(rawLabel) || shortEdge >= 2160 || longEdge >= 3840) {
    return "4K";
  }
  if (/\b2k\b/i.test(rawLabel) || shortEdge >= 1440 || longEdge >= 2560) {
    return "2K";
  }
  if (shortEdge === 1080 || longEdge === 1920) return "1080p";
  if (shortEdge === 720 || longEdge === 1280) return "720p";
  if (shortEdge === 480 || longEdge === 854) return "480p";
  if (shortEdge === 360 || longEdge === 640) return "360p";
  if (shortEdge === 240 || longEdge === 426) return "240p";
  if (shortEdge === 144 || longEdge === 256) return "144p";
  const pMatch = /\b(\d{3,4})p(?:\d{2,3})?\b/i.exec(rawLabel);
  if (pMatch) {
    const hVal = Number(pMatch[1]);
    if (hVal >= 4320) return "8K";
    if (hVal >= 2160) return "4K";
    if (hVal >= 1440) return "2K";
    if (hVal > 0) return `${hVal}p`;
  }
  if (shortEdge > 0) return `${shortEdge}p`;
  return "";
};

export const resolveYouTubeAudioFormatLabel = (variant: any): string => {
  const meta = variant?.state === "deferred" ? undefined : variant?.metadata;
  const ext = String(meta?.extension || meta?.container || "")
    .trim()
    .toLowerCase();
  const rawLabel = String(variant?.label || "");
  if (ext === "m4a" || ext === "mp4" || /\bm4a\b/i.test(rawLabel)) {
    return "M4A";
  }
  if (ext === "webm" || /\bwebm\b/i.test(rawLabel)) {
    return "WEBM";
  }
  return "";
};

export const qualityBitrates = (
  metadata: Record<string, any> = {},
  locale?: string,
) =>
  [
    { key: "bitrate_bps", label: locale === "en" ? "Total" : "总码率" },
    {
      key: "video_bitrate_bps",
      label: locale === "en" ? "Video" : "视频码率",
    },
    {
      key: "audio_bitrate_bps",
      label: locale === "en" ? "Audio" : "音频码率",
    },
  ]
    .filter((rate) => metadata[rate.key] > 0)
    .map((rate) => ({ ...rate, value: metadata[rate.key] }));

export const formatBitrate = (val: unknown): string => {
  const n = Number(val || 0);
  if (n <= 0) return "";
  if (n >= 1000000) return (n / 1000000).toFixed(1) + " Mbps";
  if (n >= 1000) return (n / 1000).toFixed(0) + " Kbps";
  return n + " bps";
};

export function estimateDashOptionSizeLabel(
  option: any,
  locale?: string,
  itemDurationMs?: number,
): string {
  const dashMux = option?.dashMux;
  if (!dashMux) return formatMediaSize(undefined, locale);
  const vExact = parsePositiveSafeBytes(dashMux.videoSize);
  const aExact = parsePositiveSafeBytes(dashMux.audioSize);
  if (vExact > 0 && aExact > 0 && Number.isSafeInteger(vExact + aExact)) {
    return formatMediaSize(vExact + aExact, locale);
  }
  const variant = option.variant;
  const resources =
    variant?.state !== "deferred" && variant?.delivery?.kind === "mux"
      ? variant.delivery.resources
      : [];
  const vMeta = resources.find((r: any) => r?.role === "video")?.metadata;
  const aMeta = resources.find((r: any) => r?.role === "audio")?.metadata;
  const durationMs =
    Number(
      variant?.metadata?.duration_ms ||
        vMeta?.duration_ms ||
        aMeta?.duration_ms ||
        itemDurationMs ||
        0,
    ) || 0;
  const videoBps =
    Number(
      variant?.metadata?.video_bitrate_bps ||
        vMeta?.video_bitrate_bps ||
        vMeta?.bitrate_bps ||
        0,
    ) || 0;
  const audioBps =
    Number(
      variant?.metadata?.audio_bitrate_bps ||
        aMeta?.audio_bitrate_bps ||
        aMeta?.bitrate_bps ||
        0,
    ) || 0;
  const combinedBps =
    videoBps + audioBps || Number(variant?.metadata?.bitrate_bps || 0) || 0;
  const estimatedBytes =
    combinedBps > 0 && durationMs > 0
      ? Math.round((combinedBps * durationMs) / 8000)
      : 0;
  if (estimatedBytes > 0) {
    const base = formatMediaSize(estimatedBytes, locale);
    if (locale === "en") {
      return base.startsWith("<") ? base : `~${base}`;
    }
    return `约 ${base}`;
  }
  if (vExact + aExact > 0) {
    return formatMediaSize(vExact + aExact, locale);
  }
  return formatMediaSize(undefined, locale);
}

export function formatYouTubeMuxOptionSize(
  option: any,
  muxPairsByVariantId: Map<string, any>,
  locale?: string,
  itemDurationMs?: number,
): string {
  if (option?.extensionMux && option?.dashMux) {
    return estimateDashOptionSizeLabel(option, locale, itemDurationMs);
  }
  const pair = option?.variant?.id
    ? muxPairsByVariantId.get(option.variant.id)
    : null;
  if (pair) {
    const videoBytes = parsePositiveSafeBytes(
      option.source?.size_bytes ?? pair.videoSource?.size_bytes,
    );
    const audioBytes = parsePositiveSafeBytes(pair.audioSource?.size_bytes);
    if (
      videoBytes > 0 &&
      audioBytes > 0 &&
      Number.isSafeInteger(videoBytes + audioBytes)
    ) {
      const base = formatMediaSize(videoBytes + audioBytes, locale);
      if (locale === "en") {
        return base.startsWith("<") ? base : `~${base}`;
      }
      return `约 ${base}`;
    }
    if (videoBytes > 0) return formatMediaSize(videoBytes, locale);
    return formatMediaSize(undefined, locale);
  }
  return formatMediaSize(option?.source?.size_bytes, locale);
}

export const VARIANT_TARGET_REASON_TO_EN: Readonly<Record<string, string>> = {
  "没有可用的下载线路": "No available download routes.",
  "资源没有可用来源，请重新解析": "No available media source — please parse again.",
  "该版本需要重封装，当前暂不支持":
    "This variant requires remuxing, which is not currently supported.",
  "该版本所需来源已过期": "The source for this variant has expired.",
  "该版本缺少可用的完整资源":
    "This variant is missing an available complete resource.",
  "来源已过期，请刷新此条目": "Source expired — please refresh this item.",
  "该条目暂无可用来源": "No available source for this item.",
  "自适应 HLS 需要服务端选定完整清单，当前暂不支持":
    "Adaptive HLS requires a server-selected playlist and is not currently supported.",
  "HLS 清单不可读取，或需要当前不支持的处理能力":
    "HLS playlist could not be read or requires unsupported processing.",
  "该资源不支持分段交付":
    "This media resource does not support segmented delivery.",
  "该资源需要处理，当前不能作为完整文件下载":
    "This resource requires additional processing and cannot be downloaded as a complete file.",
  "该资源需要 DASH 处理，当前暂不支持":
    "This resource requires DASH processing, which is not currently supported.",
  "音视频合并尚未支持": "Audio/video muxing is not supported in this flow.",
};

/**
 * Lightweight localizer for `downloadTarget.message` strings displayed inside
 * `ResultVariantPicker.vue`, keeping the 35.9 KiB `downloadI18n.ts` chunk out of
 * the parse-phase `ResultSection.vue` bundle closure.
 */
export function localizeVariantTargetReason(
  rawReason: string | undefined | null,
  locale?: string | null,
): string {
  const raw = typeof rawReason === "string" ? rawReason.trim() : "";
  if (!raw || locale !== "en") return raw;
  if (!CJK_RE.test(raw)) return raw;
  const exact = VARIANT_TARGET_REASON_TO_EN[raw];
  if (exact) return exact;
  let m: RegExpMatchArray | null;
  if ((m = raw.match(/^该版本需要\s+(.+?)，当前暂不支持$/))) {
    const caps = m[1].split("、").join(", ");
    return `This variant requires ${caps}, which is not currently supported.`;
  }
  if ((m = raw.match(/^待解析，当前暂不可用：(.+)$/))) {
    return `Pending resolution (currently unavailable): ${m[1]}`;
  }
  return raw;
}

export interface FormattedMediaWarning {
  code: string;
  title: string;
  message: string;
  severity: "warning" | "info";
  itemId?: string;
}

export function formatMediaWarning(
  warning: { code?: string; message?: string; item_id?: string },
  locale = "zh-CN",
): FormattedMediaWarning | null {
  const code = String(warning?.code || "").trim();
  const rawMessage = String(warning?.message || "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim();
  if (!code || !rawMessage) return null;
  const isEn = locale === "en";
  const upperCode = code.toUpperCase();
  const itemId =
    typeof warning.item_id === "string" && warning.item_id.trim()
      ? warning.item_id.trim()
      : undefined;

  if (upperCode === "DRM_MAYBE_PROTECTED") {
    return {
      code,
      title: isEn ? "Possible DRM Protection" : "可能受 DRM 加密保护",
      message: isEn
        ? "Some media streams may be DRM-protected and might not play properly after download. DokiTool does not bypass DRM."
        : rawMessage,
      severity: "warning",
      ...(itemId ? { itemId } : {}),
    };
  }
  if (upperCode === "PARTIAL_RESULT") {
    const localizedMessage =
      isEn && CJK_RE.test(rawMessage)
        ? "Some items in this post were restricted or unavailable; downloadable items are shown below."
        : rawMessage;
    return {
      code,
      title: isEn ? "Partial Result" : "部分条目受限",
      message: localizedMessage,
      severity: "info",
      ...(itemId ? { itemId } : {}),
    };
  }
  const localizedGeneric =
    isEn && CJK_RE.test(rawMessage)
      ? localizeVariantTargetReason(rawMessage, locale)
      : rawMessage;
  return {
    code,
    title: isEn ? "Parse Notice" : "解析提示",
    message: localizedGeneric,
    severity: "warning",
    ...(itemId ? { itemId } : {}),
  };
}

export function formatMediaWarnings(
  warnings:
    | readonly { code?: string; message?: string; item_id?: string }[]
    | null
    | undefined,
  locale = "zh-CN",
): FormattedMediaWarning[] {
  if (!Array.isArray(warnings) || !warnings.length) return [];
  const out: FormattedMediaWarning[] = [];
  for (const w of warnings) {
    const formatted = formatMediaWarning(w, locale);
    if (formatted) out.push(formatted);
  }
  return out;
}
