import { formatRemainingEta } from "../core/media";
import type { TargetContext } from "../utils/mediaContract";
import {
  PROD_API_ORIGIN,
  isWhitelistedMediaUrl,
  validateApiBaseUrl,
} from "./hostWhitelist";
import {
  localizeExtensionPlatformLabel,
  normalizeEffectiveExtensionLocale,
  type EffectiveExtensionLocale,
} from "./i18n";
import type { ExtensionDownloadTask } from "./protocol";
import { PLATFORM_DOMAIN_SPECS } from "./urlMatcher";

const PLATFORM_LABEL_MAP = new Map<string, string>(
  PLATFORM_DOMAIN_SPECS.map((spec) => [spec.id, spec.label]),
);

const LONG_TAIL_PLATFORM_LABELS: Readonly<Record<string, string>> = {
  tiktok: "TikTok",
  vimeo: "Vimeo",
  reddit: "Reddit",
  twitch: "Twitch",
  twitchvod: "Twitch",
  twitchclips: "Twitch",
  soundcloud: "SoundCloud",
  niconico: "Niconico",
  pinterest: "Pinterest",
  dailymotion: "Dailymotion",
  vk: "VK",
  streamable: "Streamable",
  bandcamp: "Bandcamp",
  generic: "通用站点",
  unknown: "未知平台",
};

export function formatPlatformDisplayName(
  platform?: string,
  locale?: EffectiveExtensionLocale,
): string {
  const isEn = normalizeEffectiveExtensionLocale(locale) === "en";
  if (!platform || !platform.trim()) return isEn ? "Unknown" : "未知平台";
  const trimmed = platform.trim();
  const key = trimmed.toLowerCase();
  if (isEn) {
    const enDirect = localizeExtensionPlatformLabel(key, "en");
    if (enDirect && enDirect.toLowerCase() !== key) return enDirect;
  }
  const mapped = PLATFORM_LABEL_MAP.get(key) ?? LONG_TAIL_PLATFORM_LABELS[key];
  if (mapped) return isEn ? localizeExtensionPlatformLabel(mapped, "en") : mapped;
  if (trimmed.includes(".")) return key;
  if (/^[a-z0-9_-]+$/.test(trimmed)) {
    return trimmed
      .split(/[_-]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }
  return trimmed;
}

export function resolveSafeApiOrigin(rawApiBaseUrl?: string): string {
  const check = validateApiBaseUrl(rawApiBaseUrl || PROD_API_ORIGIN);
  return check.ok ? check.origin : PROD_API_ORIGIN;
}

/**
 * Extracts the target HTTP(S) share URL from a same-origin `/api/parse?...`
 * `refresh_url` emitted by the backend for Tier-2 items that omit `resolve_url`.
 */
export function extractParseUrlFromRefreshUrl(
  rawRefreshUrl?: string | null,
): string {
  if (typeof rawRefreshUrl !== "string") return "";
  const trimmed = rawRefreshUrl.trim();
  if (!trimmed.startsWith("/api/parse?") || /[\\\s#]/.test(trimmed)) {
    return "";
  }
  try {
    const params = new URLSearchParams(trimmed.slice("/api/parse?".length));
    const innerUrl = (params.get("url") || "").trim();
    if (!/^https?:\/\//i.test(innerUrl)) return "";
    return innerUrl;
  } catch {
    return "";
  }
}

export function buildExtraAllowedOrigins(apiOrigin: string): string[] | undefined {
  return apiOrigin && apiOrigin !== PROD_API_ORIGIN ? [apiOrigin] : undefined;
}

/**
 * Builds the extension's `TargetContext` with relay-direct opt-in strictly gated
 * to built-in whitelisted HTTPS media CDN hosts (never trusting custom API origins
 * or unwhitelisted hosts for `source.direct_url`).
 */
export function buildExtensionTargetContext(
  apiOrigin?: string | null,
  now?: number,
): TargetContext {
  const resolvedOrigin = resolveSafeApiOrigin(apiOrigin ?? undefined);
  return {
    apiOrigin: resolvedOrigin,
    ...(now !== undefined ? { now } : {}),
    allowAdaptiveHls: true,
    preferRelayDirect: (directUrl: string) => {
      try {
        const parsed = new URL(directUrl);
        if (parsed.protocol !== "https:") return false;
        if (
          parsed.origin === PROD_API_ORIGIN ||
          parsed.origin === resolvedOrigin
        ) {
          return false;
        }
      } catch {
        return false;
      }
      return isWhitelistedMediaUrl(directUrl).allowed;
    },
  };
}

export function formatDurationMs(durationMs?: number): string {
  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return "";
  }
  const totalSec = Math.round(durationMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatTransferSpeed(bytesPerSecond?: number): string {
  if (
    typeof bytesPerSecond !== "number" ||
    !Number.isFinite(bytesPerSecond) ||
    bytesPerSecond <= 0
  ) {
    return "";
  }
  if (bytesPerSecond >= 1_000_000) {
    return `${(bytesPerSecond / 1_000_000).toFixed(1)} MB/s`;
  }
  if (bytesPerSecond >= 1_000) {
    return `${Math.round(bytesPerSecond / 1_000)} KB/s`;
  }
  return `${Math.round(bytesPerSecond)} B/s`;
}

export function formatByteProgress(loaded: number, total: number): string {
  const safeLoaded = Number.isFinite(loaded) && loaded > 0 ? loaded : 0;
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const fmt = (b: number) => {
    if (b >= 1_000_000_000) return `${(b / 1_000_000_000).toFixed(2)} GB`;
    if (b >= 1_000_000) return `${(b / 1_000_000).toFixed(1)} MB`;
    if (b >= 1_000) return `${Math.round(b / 1_000)} KB`;
    return `${Math.round(b)} B`;
  };
  if (safeTotal > 0) {
    return `${fmt(safeLoaded)} / ${fmt(safeTotal)}`;
  }
  if (safeLoaded > 0) {
    return fmt(safeLoaded);
  }
  return "";
}

const STATUS_TEXT_PERCENT_RE = /\d+(?:\.\d+)?\s*%/;

/**
 * Formats an explicit percentage label for an active SidePanel download task.
 * - Returns `""` for non-progressing phases (`queued`/`parsing`/terminal) and
 *   indeterminate transfers (`percent <= 0 && total <= 0`).
 * - Returns `""` when `statusText` already embeds a percentage (e.g. YouTube
 *   fallback copy `YouTube 分块并发下载中（45%）...`) to avoid duplicate `%`.
 */
export function formatTaskPercent(
  task: Pick<ExtensionDownloadTask, "status" | "percent" | "total" | "statusText">,
): string {
  if (
    task.status !== "downloading" &&
    task.status !== "muxing" &&
    task.status !== "saving"
  ) {
    return "";
  }
  if (
    typeof task.statusText === "string" &&
    STATUS_TEXT_PERCENT_RE.test(task.statusText)
  ) {
    return "";
  }
  const pct =
    typeof task.percent === "number" && Number.isFinite(task.percent)
      ? task.percent
      : -1;
  const hasKnownTotal =
    typeof task.total === "number" &&
    Number.isFinite(task.total) &&
    task.total > 0;
  if (pct < 0 || (pct === 0 && !hasKnownTotal)) {
    return "";
  }
  const rounded = Math.max(0, Math.min(100, Math.round(pct)));
  return `${rounded}%`;
}

export { formatRemainingEta };
