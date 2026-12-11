// ============================================================================
// Backend `/api/stats?schema_version=1.0` Read-Only Data Contract
// Self-contained module (zero extension, DOM, or Chrome API dependencies)
// ============================================================================

// Wire interfaces are generated from Go's backend/internal/api StatsSnapshot
// via `cd backend && go run ./cmd/genstatstypes`.
import type {
  CircuitBreakerPlatformSnapshot,
  DailyStatsBucket,
  StatsSnapshot,
  YouTubeHelperStatsSnapshot,
  YTDLPStatsSnapshot,
} from "./statsTypes.generated";

import {
  computeDailyBucketSla,
  computeEffectiveSuccessRate,
  type EffectiveExclusionBreakdown,
  type SyntheticBreakdownStatus,
} from "./slaMetrics";

export * from "./statsTypes.generated";
export * from "./statsValidation";
export * from "./slaMetrics";
export * from "./chartGeometry";

export interface OwnerStatsResult {
  stats: StatsSnapshot;
  apiOrigin: string;
  fetchedAt: number;
}

// ============================================================================
// Pure Data Aggregations & Formatters (Zero DOM / Chrome / Extension Dependency)
// ============================================================================

const CORE_PLATFORM_LABEL_MAP = new Map<string, string>([
  ["douyin", "抖音"],
  ["bilibili", "B站"],
  ["weibo", "微博"],
  ["toutiao", "今日头条"],
  ["kuaishou", "快手"],
  ["pipixia", "皮皮虾"],
  ["pipigx", "皮皮搞笑"],
  ["zuiyou", "最右"],
  ["xiaohongshu", "小红书"],
  ["pinterest", "Pinterest"],
  ["tiktok", "TikTok"],
  ["jimeng", "即梦"],
  ["doubao", "豆包"],
  ["x", "X / Twitter"],
  ["youtube", "YouTube"],
  ["instagram", "Instagram"],
  ["facebook", "Facebook"],
  ["tumblr", "Tumblr"],
]);

export const CORE_PLATFORM_IDS: ReadonlySet<string> = new Set(
  CORE_PLATFORM_LABEL_MAP.keys(),
);

const TIER2_PLATFORM_LABEL_MAP = new Map<string, string>([
  ["ted", "TED"],
  ["tedtalk", "TED"],
  ["ted_talk", "TED"],
  ["tedembed", "TED"],
  ["archiveorg", "Internet Archive"],
  ["archive_org", "Internet Archive"],
  ["tiktok", "TikTok"],
  ["tiktokuser", "TikTok"],
  ["tiktok_user", "TikTok"],
  ["vimeo", "Vimeo"],
  ["vimeo_album", "Vimeo"],
  ["vimeo_ondemand", "Vimeo"],
  ["vimeo_review", "Vimeo"],
  ["dailymotion", "Dailymotion"],
  ["dailymotion_playlist", "Dailymotion"],
  ["soundcloud", "SoundCloud"],
  ["soundcloud_set", "SoundCloud"],
  ["soundcloud_user", "SoundCloud"],
  ["twitch", "Twitch"],
  ["twitchvod", "Twitch"],
  ["twitch_vod", "Twitch"],
  ["twitchclips", "Twitch"],
  ["twitch_clips", "Twitch"],
  ["twitch_stream", "Twitch"],
  ["reddit", "Reddit"],
  ["redditr", "Reddit"],
  ["pinterest", "Pinterest"],
  ["pinterest_collection", "Pinterest"],
  ["vk", "VK"],
  ["vk_wall", "VK"],
  ["vkplay", "VK"],
  ["vkvideo", "VK"],
  ["nicovideo", "Niconico"],
  ["niconico", "Niconico"],
  ["niconico_playlist", "Niconico"],
  ["rutube", "RuTube"],
  ["okru", "OK.ru"],
  ["ok_ru", "OK.ru"],
  ["odnoklassniki", "OK.ru"],
  ["kick", "Kick"],
  ["kick_vod", "Kick"],
  ["kick_clips", "Kick"],
  ["bandcamp", "Bandcamp"],
  ["bandcamp_album", "Bandcamp"],
  ["bandcamp_track", "Bandcamp"],
  ["streamable", "Streamable"],
  ["mixcloud", "Mixcloud"],
  ["rumble", "Rumble"],
  ["odysee", "Odysee"],
  ["lbry", "Odysee"],
  ["peertube", "PeerTube"],
  ["loom", "Loom"],
  ["linkedin", "LinkedIn"],
  ["bluesky", "Bluesky"],
  ["bsky", "Bluesky"],
  ["threads", "Threads"],
  ["snapchat", "Snapchat"],
  ["ximalaya", "喜马拉雅"],
  ["acfun", "AcFun"],
  ["9gag", "9GAG"],
  ["site_9gag", "9GAG"],
  ["bbc", "BBC"],
  ["bbccouk", "BBC"],
  ["cnn", "CNN"],
  ["espn", "ESPN"],
  ["imdb", "IMDb"],
  ["imgur", "Imgur"],
  ["flickr", "Flickr"],
  ["coub", "Coub"],
  ["vidyard", "Vidyard"],
  ["wistia", "Wistia"],
  ["crunchyroll", "Crunchyroll"],
  ["fc2", "FC2"],
  ["patreon", "Patreon"],
  ["substack", "Substack"],
  ["spotify", "Spotify"],
]);

function formatTitleCasePlatformFallback(key: string): string {
  const normalized = /^site_\d/.test(key) ? key.slice(5) : key;
  const words = normalized
    .split(/[_:-]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (words.length === 0) return key;
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function formatStatsPlatformLabel(platform: string): string {
  const key = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  if (!key || key === "unknown") return "无效输入 / 未路由";
  if (key === "ytdlp_generic") return "通用长尾 (yt-dlp)";
  if (key === "ytdlp_unmatched") return "未匹配站点 (Tier-2)";
  if (key === "ytdlp_other") return "其他站点 (yt-dlp)";
  const core = CORE_PLATFORM_LABEL_MAP.get(key);
  if (core) return core;
  const tier2 = TIER2_PLATFORM_LABEL_MAP.get(key);
  if (tier2) return tier2;
  return formatTitleCasePlatformFallback(key);
}

export interface CircuitBreakerBadgeView {
  label: string;
  tone: "ok" | "warn" | "danger";
}

export function formatCircuitBreakerBadge(
  item: Pick<CircuitBreakerPlatformSnapshot, "state" | "disabled_by_config">,
): CircuitBreakerBadgeView {
  if (item.disabled_by_config) {
    return { label: "熔断保护中（运维禁用）", tone: "danger" };
  }
  if (item.state === "open") {
    return { label: "熔断保护中", tone: "danger" };
  }
  if (item.state === "half_open") {
    return { label: "半开探活", tone: "warn" };
  }
  return { label: "正常", tone: "ok" };
}

export interface YouTubeHelperBadgeView {
  label: string;
  tone: "ok" | "warn" | "danger" | "muted";
}

export function formatYouTubeHelperBadge(
  helper: Pick<
    YouTubeHelperStatsSnapshot,
    "enabled" | "disabled_by_config" | "active_player_cached" | "in_cooldown"
  >,
): YouTubeHelperBadgeView {
  if (helper.disabled_by_config) {
    return { label: "运维已禁用", tone: "danger" };
  }
  if (!helper.enabled) {
    return { label: "未启用", tone: "muted" };
  }
  if (helper.in_cooldown) {
    return {
      label: "冷却退避中",
      tone: helper.active_player_cached ? "warn" : "danger",
    };
  }
  if (helper.active_player_cached) {
    return { label: "预热就绪", tone: "ok" };
  }
  return { label: "待预热", tone: "warn" };
}

export interface YouTubeHelperVariantView {
  label: string;
  detail: string;
  tone: "ok" | "warn" | "muted";
  isDegraded: boolean;
}

export function formatYouTubeHelperVariant(
  variant: string | null | undefined,
): YouTubeHelperVariantView {
  const trimmed = typeof variant === "string" ? variant.trim() : "";
  if (!trimmed) {
    return { label: "—", detail: "尚未缓存活动变体", tone: "muted", isDegraded: false };
  }
  if (trimmed === "tv") {
    return { label: "tv", detail: "TV 首选变体", tone: "ok", isDegraded: false };
  }
  if (trimmed === "main") {
    return { label: "main（降级回退）", detail: "TV 不可用，已自动回退主站播放器", tone: "warn", isDegraded: true };
  }
  return { label: trimmed, detail: "非默认变体", tone: "warn", isDegraded: true };
}

export function formatShanghaiTimestamp(raw: string | null | undefined): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const trimmed = raw.trim();
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return trimmed;
  const d = new Date(parsedMs + 8 * 3_600_000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

const LONG_HEX_SHA_RE = /^([0-9a-f]{12,64})(-dirty)?$/i;

export interface MonitorVersionBadge {
  display: string;
  full: string;
  isShortened: boolean;
}

export function formatMonitorVersionBadge(
  rawVersion: string | null | undefined,
): MonitorVersionBadge {
  const full = typeof rawVersion === "string" ? rawVersion.trim() : "";
  if (!full) {
    return { display: "unknown", full: "unknown", isShortened: false };
  }
  const shaMatch = LONG_HEX_SHA_RE.exec(full);
  if (shaMatch) {
    const suffix = shaMatch[2] ? shaMatch[2].toLowerCase() : "";
    return {
      display: `${shaMatch[1].slice(0, 7)}${suffix}`,
      full,
      isShortened: true,
    };
  }
  return { display: full, full, isShortened: false };
}

export type PlatformHealthRange =
  | "today"
  | "yesterday"
  | "7d"
  | "30d"
  | "since_start";

export type PlatformChannelFilter = "all" | "anonymous" | "owner";

export type PlatformTrafficView = "all" | "organic";

export type ErrorCodeSeverity = "danger" | "warning" | "muted";

export interface PlatformErrorBadge {
  code: string;
  count: number;
  severity: ErrorCodeSeverity;
}

export interface PlatformHealthRow {
  platform: string;
  label: string;
  total: number;
  ok: number;
  failed: number;
  cacheHits: number | null;
  successRate: number | null;
  syntheticTotal: number;
  syntheticOk: number | null;
  syntheticFailed: number | null;
  syntheticBreakdownComplete: boolean;
  syntheticStatus: SyntheticBreakdownStatus;
  organicHeuristicRate: number | null;
  organicIncomplete?: boolean;
  excludedCount: number;
  effectiveOk: number;
  effectiveTotal: number;
  effectiveSuccessRate: number | null;
  exclusionBreakdown: EffectiveExclusionBreakdown;
  topErrors: PlatformErrorBadge[];
  p95Ms: number | null;
  coldP50Ms: number | null;
  coldP95Ms: number | null;
  coldOk: number;
}

export interface TodayVsYesterdaySummary {
  date: string;
  yesterdayDate: string | null;
  total: number;
  ok: number;
  failed: number;
  successRate: number | null;
  excludedCount: number;
  effectiveOk: number;
  effectiveTotal: number;
  effectiveSuccessRate: number | null;
  exclusionBreakdown: EffectiveExclusionBreakdown;
  syntheticProbeTotal: number;
  syntheticProbeOk: number | null;
  syntheticProbeFailed: number | null;
  syntheticBreakdownComplete: boolean;
  syntheticStatus: SyntheticBreakdownStatus;
  organicTotal: number;
  organicOk: number | null;
  organicFailed: number | null;
  organicHeuristicRate: number | null;
  cacheHits: number;
  shanghaiHits: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  yesterdayTotal: number;
  yesterdaySuccessRate: number | null;
  yesterdayEffectiveSuccessRate: number | null;
  deltaTotal: number;
  deltaRatePct: number | null;
  deltaEffectiveRatePct: number | null;
}

const DANGER_ERROR_CODES = new Set([
  "UPSTREAM_BLOCKED",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_UNAVAILABLE",
  "UPSTREAM_INVALID_RESPONSE",
  "INTERNAL_ERROR",
]);

const WARNING_ERROR_CODES = new Set([
  "RATE_LIMITED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "CONTENT_UNAVAILABLE",
  "NO_MEDIA",
  "SERVICE_NOT_CONFIGURED",
]);

export function classifyErrorCodeSeverity(code: string): ErrorCodeSeverity {
  const normalized = typeof code === "string" ? code.trim().toUpperCase() : "";
  if (DANGER_ERROR_CODES.has(normalized)) return "danger";
  if (WARNING_ERROR_CODES.has(normalized)) return "warning";
  return "muted";
}

function safeRatePct(ok: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  const pct = (Math.max(0, ok) / total) * 100;
  return Math.max(0, Math.min(100, pct));
}

export function computeTodayVsYesterday(
  stats: StatsSnapshot,
): TodayVsYesterdaySummary {
  const daily = Array.isArray(stats.daily) ? stats.daily : [];
  const today = daily.length > 0 ? daily[daily.length - 1] : undefined;
  const yesterday = daily.length > 1 ? daily[daily.length - 2] : undefined;

  // Point-in-time historical SLA: never pass current `stats.tiktok.proxy_configured`
  // into historical daily buckets (J-R4).
  const todaySla = computeDailyBucketSla(today);
  const yesterdaySla = yesterday ? computeDailyBucketSla(yesterday) : null;

  const deltaTotal = todaySla.total - (yesterdaySla?.total ?? 0);
  const deltaRatePct =
    todaySla.successRate !== null && yesterdaySla && yesterdaySla.successRate !== null
      ? Number((todaySla.successRate - yesterdaySla.successRate).toFixed(1))
      : null;
  const deltaEffectiveRatePct =
    todaySla.effectiveSuccessRate !== null &&
    yesterdaySla &&
    yesterdaySla.effectiveSuccessRate !== null
      ? Number(
          (
            todaySla.effectiveSuccessRate - yesterdaySla.effectiveSuccessRate
          ).toFixed(1),
        )
      : null;

  return {
    date: today?.date ?? "",
    yesterdayDate: yesterday?.date ?? null,
    total: todaySla.total,
    ok: todaySla.ok,
    failed: todaySla.failed,
    successRate: todaySla.successRate,
    excludedCount: todaySla.excludedCount,
    effectiveOk: todaySla.effectiveOk,
    effectiveTotal: todaySla.effectiveTotal,
    effectiveSuccessRate: todaySla.effectiveSuccessRate,
    exclusionBreakdown: todaySla.exclusionBreakdown,
    syntheticProbeTotal: todaySla.syntheticProbeTotal,
    syntheticProbeOk: todaySla.syntheticProbeOk,
    syntheticProbeFailed: todaySla.syntheticProbeFailed,
    syntheticBreakdownComplete: todaySla.syntheticBreakdownComplete,
    syntheticStatus: todaySla.syntheticStatus,
    organicTotal: todaySla.organicTotal,
    organicOk: todaySla.organicOk,
    organicFailed: todaySla.organicFailed,
    organicHeuristicRate: todaySla.organicHeuristicRate,
    cacheHits: today?.cache_hits ?? 0,
    shanghaiHits: today?.shanghai_hits ?? 0,
    p50Ms: today?.latency_ms?.p50_ms ?? 0,
    p95Ms: today?.latency_ms?.p95_ms ?? 0,
    maxMs: today?.latency_ms?.max_ms ?? 0,
    yesterdayTotal: yesterdaySla?.total ?? 0,
    yesterdaySuccessRate: yesterdaySla?.successRate ?? null,
    yesterdayEffectiveSuccessRate: yesterdaySla?.effectiveSuccessRate ?? null,
    deltaTotal,
    deltaRatePct,
    deltaEffectiveRatePct,
  };
}

export function aggregatePlatformHealth(
  stats: StatsSnapshot,
  range: PlatformHealthRange,
  channelFilter: PlatformChannelFilter = "all",
  trafficView: PlatformTrafficView = "all",
): PlatformHealthRow[] {
  const tiktokProxyConfigured = Boolean(stats.tiktok?.proxy_configured);
  const isSinceStart = range === "since_start";
  const organicOnly = trafficView === "organic" && !isSinceStart;
  const hasSinceStartAdm429Cells = Array.isArray(
    stats.requests?.admission_429_by_platform,
  );
  const sinceStartRateLimitComplete =
    hasSinceStartAdm429Cells ||
    (stats.requests?.failure_attribution !== undefined &&
      (stats.requests.failure_attribution.admission_429 ?? 0) === 0);

  const acc = new Map<
    string,
    {
      total: number;
      ok: number;
      failed: number;
      cacheHits: number;
      hasCacheHits: boolean;
      byCode: Map<string, number>;
      admissionRateLimited: number;
      upstreamRateLimited: number;
      egressRestricted: number;
      egressProxiedBlocked: number;
      contentBoundaryBlocked: number;
      securityRejectedBlocked: number;
      negativeCacheBlocked: number;
      negativeCacheUnavailable: number;
      platformDisabled: number;
      contentBoundaryUnavailable: number;
      syntheticTotal: number;
      syntheticOk: number;
      syntheticFailed: number;
      syntheticIncomplete: boolean;
      syntheticByCode: Map<string, number>;
      maxP95Ms: number;
      hasP95: boolean;
      maxColdP50Ms: number;
      hasColdP50: boolean;
      maxColdP95Ms: number;
      hasColdP95: boolean;
      coldOk: number;
    }
  >();

  const ensureEntry = (platform: string) => {
    const key = platform.trim().toLowerCase() || "unknown";
    let entry = acc.get(key);
    if (!entry) {
      entry = {
        total: 0,
        ok: 0,
        failed: 0,
        cacheHits: 0,
        hasCacheHits: false,
        byCode: new Map<string, number>(),
        admissionRateLimited: 0,
        upstreamRateLimited: 0,
        egressRestricted: 0,
        egressProxiedBlocked: 0,
        contentBoundaryBlocked: 0,
        securityRejectedBlocked: 0,
        negativeCacheBlocked: 0,
        negativeCacheUnavailable: 0,
        platformDisabled: 0,
        contentBoundaryUnavailable: 0,
        syntheticTotal: 0,
        syntheticOk: 0,
        syntheticFailed: 0,
        syntheticIncomplete: false,
        syntheticByCode: new Map<string, number>(),
        maxP95Ms: 0,
        hasP95: false,
        maxColdP50Ms: 0,
        hasColdP50: false,
        maxColdP95Ms: 0,
        hasColdP95: false,
        coldOk: 0,
      };
      acc.set(key, entry);
    }
    return entry;
  };

  if (isSinceStart) {
    const cells = stats.requests?.by_platform_code_channel ?? [];
    for (const cell of cells) {
      if (!cell || !Number.isFinite(cell.count) || cell.count <= 0) continue;
      if (channelFilter !== "all" && cell.channel !== channelFilter) continue;
      const entry = ensureEntry(cell.platform);
      entry.total += cell.count;
      const code = (cell.code || "INTERNAL_ERROR").trim().toUpperCase();
      if (code === "OK") {
        entry.ok += cell.count;
      } else {
        entry.failed += cell.count;
        entry.byCode.set(code, (entry.byCode.get(code) ?? 0) + cell.count);
      }
    }
    const adm429Cells = stats.requests?.admission_429_by_platform ?? [];
    for (const cell of adm429Cells) {
      if (!cell || !Number.isFinite(cell.count) || cell.count <= 0) continue;
      if (channelFilter !== "all" && cell.channel !== channelFilter) continue;
      const key = cell.platform.trim().toLowerCase() || "unknown";
      const entry = acc.get(key);
      if (entry) {
        entry.admissionRateLimited += Math.floor(cell.count);
      }
    }
  } else {
    const daily = Array.isArray(stats.daily) ? stats.daily : [];
    let selected: DailyStatsBucket[] = [];
    if (range === "today") {
      selected = daily.length > 0 ? [daily[daily.length - 1]] : [];
    } else if (range === "yesterday") {
      selected = daily.length > 1 ? [daily[daily.length - 2]] : [];
    } else if (range === "7d") {
      selected = daily.slice(-7);
    } else {
      selected = daily.slice(-30);
    }

    for (const bucket of selected) {
      const byPlat = bucket?.by_platform;
      if (!byPlat || typeof byPlat !== "object") continue;
      for (const [platform, pStats] of Object.entries(byPlat)) {
        if (!pStats || !Number.isFinite(pStats.total) || pStats.total <= 0) {
          continue;
        }
        const entry = ensureEntry(platform);
        entry.total += pStats.total;
        entry.ok += pStats.ok || 0;
        entry.failed += pStats.failed || 0;
        if (typeof pStats.cache_hits === "number" && Number.isFinite(pStats.cache_hits)) {
          entry.hasCacheHits = true;
          entry.cacheHits += Math.max(0, pStats.cache_hits);
        }
        if (typeof pStats.admission_rate_limited === "number" && Number.isFinite(pStats.admission_rate_limited)) {
          entry.admissionRateLimited += Math.max(0, Math.floor(pStats.admission_rate_limited));
        }
        if (typeof pStats.upstream_rate_limited === "number" && Number.isFinite(pStats.upstream_rate_limited)) {
          entry.upstreamRateLimited += Math.max(0, Math.floor(pStats.upstream_rate_limited));
        }
        if (typeof pStats.egress_restricted === "number" && Number.isFinite(pStats.egress_restricted)) {
          entry.egressRestricted += Math.max(0, Math.floor(pStats.egress_restricted));
        }
        if (typeof pStats.egress_proxied_blocked === "number" && Number.isFinite(pStats.egress_proxied_blocked)) {
          entry.egressProxiedBlocked += Math.max(0, Math.floor(pStats.egress_proxied_blocked));
        }
        if (typeof pStats.content_boundary_blocked === "number" && Number.isFinite(pStats.content_boundary_blocked)) {
          entry.contentBoundaryBlocked += Math.max(0, Math.floor(pStats.content_boundary_blocked));
        }
        if (typeof pStats.security_rejected_blocked === "number" && Number.isFinite(pStats.security_rejected_blocked)) {
          entry.securityRejectedBlocked += Math.max(0, Math.floor(pStats.security_rejected_blocked));
        }
        if (typeof pStats.negative_cache_blocked === "number" && Number.isFinite(pStats.negative_cache_blocked)) {
          entry.negativeCacheBlocked += Math.max(0, Math.floor(pStats.negative_cache_blocked));
        }
        if (typeof pStats.negative_cache_unavailable === "number" && Number.isFinite(pStats.negative_cache_unavailable)) {
          entry.negativeCacheUnavailable += Math.max(0, Math.floor(pStats.negative_cache_unavailable));
        }
        if (typeof pStats.platform_disabled === "number" && Number.isFinite(pStats.platform_disabled)) {
          entry.platformDisabled += Math.max(0, Math.floor(pStats.platform_disabled));
        }
        if (typeof pStats.content_boundary_unavailable === "number" && Number.isFinite(pStats.content_boundary_unavailable)) {
          entry.contentBoundaryUnavailable += Math.max(0, Math.floor(pStats.content_boundary_unavailable));
        }
        if (typeof pStats.synthetic_total === "number" && Number.isFinite(pStats.synthetic_total) && pStats.synthetic_total > 0) {
          const synT = Math.min(pStats.total, Math.max(0, Math.floor(pStats.synthetic_total)));
          const rawSynO = Math.max(0, Math.floor(pStats.synthetic_ok || 0));
          const rawSynF = Math.max(0, Math.floor(pStats.synthetic_failed || 0));
          entry.syntheticTotal += synT;
          if (rawSynO + rawSynF === synT) {
            entry.syntheticOk += rawSynO;
            entry.syntheticFailed += rawSynF;
          } else {
            entry.syntheticIncomplete = true;
          }
        }
        if (pStats.synthetic_by_code && typeof pStats.synthetic_by_code === "object") {
          for (const [rawCode, count] of Object.entries(pStats.synthetic_by_code)) {
            if (!Number.isFinite(count) || count <= 0) continue;
            const code = rawCode.trim().toUpperCase();
            entry.syntheticByCode.set(
              code,
              (entry.syntheticByCode.get(code) ?? 0) + count,
            );
          }
        }
        if (Number.isFinite(pStats.p95_ms)) {
          entry.hasP95 = true;
          if (pStats.p95_ms > entry.maxP95Ms) {
            entry.maxP95Ms = pStats.p95_ms;
          }
        }
        if (typeof pStats.cold_ok === "number" && Number.isFinite(pStats.cold_ok) && pStats.cold_ok > 0) {
          entry.coldOk += Math.floor(pStats.cold_ok);
        }
        if (
          typeof pStats.cold_p50_ms === "number" &&
          Number.isFinite(pStats.cold_p50_ms) &&
          (pStats.cold_ok ?? 0) > 0
        ) {
          entry.hasColdP50 = true;
          if (pStats.cold_p50_ms > entry.maxColdP50Ms) {
            entry.maxColdP50Ms = pStats.cold_p50_ms;
          }
        }
        if (
          typeof pStats.cold_p95_ms === "number" &&
          Number.isFinite(pStats.cold_p95_ms) &&
          (pStats.cold_ok ?? 0) > 0
        ) {
          entry.hasColdP95 = true;
          if (pStats.cold_p95_ms > entry.maxColdP95Ms) {
            entry.maxColdP95Ms = pStats.cold_p95_ms;
          }
        }
        if (pStats.by_code && typeof pStats.by_code === "object") {
          for (const [rawCode, count] of Object.entries(pStats.by_code)) {
            if (!Number.isFinite(count) || count <= 0) continue;
            const code = rawCode.trim().toUpperCase();
            if (code === "OK") continue;
            entry.byCode.set(code, (entry.byCode.get(code) ?? 0) + count);
          }
        }
      }
    }
  }

  const rows: PlatformHealthRow[] = [];
  for (const [platform, entry] of acc.entries()) {
    if (entry.total <= 0) continue;

    if (organicOnly) {
      const orgTotal = Math.max(0, entry.total - entry.syntheticTotal);
      if (orgTotal <= 0) continue;
      if (entry.syntheticIncomplete) {
        const incompleteEffective = computeEffectiveSuccessRate(0, 0, null, {
          platform,
          syntheticTotal: entry.syntheticTotal,
        });
        rows.push({
          platform,
          label: formatStatsPlatformLabel(platform),
          total: orgTotal,
          ok: 0,
          failed: 0,
          cacheHits: entry.syntheticTotal > 0 ? null : (entry.hasCacheHits ? entry.cacheHits : null),
          successRate: null,
          syntheticTotal: entry.syntheticTotal,
          syntheticOk: null,
          syntheticFailed: null,
          syntheticBreakdownComplete: false,
          syntheticStatus: "incomplete_legacy",
          organicHeuristicRate: null,
          organicIncomplete: true,
          excludedCount: 0,
          effectiveOk: 0,
          effectiveTotal: 0,
          effectiveSuccessRate: null,
          exclusionBreakdown: incompleteEffective.exclusionBreakdown,
          topErrors: [],
          p95Ms: entry.hasP95 ? entry.maxP95Ms : null,
          coldP50Ms: entry.hasColdP50 ? entry.maxColdP50Ms : null,
          coldP95Ms: entry.hasColdP95 ? entry.maxColdP95Ms : null,
          coldOk: entry.coldOk,
        });
        continue;
      }

      const orgOk = Math.max(0, entry.ok - entry.syntheticOk);
      const orgFailed = Math.max(0, entry.failed - entry.syntheticFailed);
      const orgByCode = new Map<string, number>();
      for (const [code, count] of entry.byCode.entries()) {
        const synCnt = entry.syntheticByCode.get(code) ?? 0;
        const rem = Math.max(0, count - synCnt);
        if (rem > 0) orgByCode.set(code, rem);
      }
      const orgTopErrors: PlatformErrorBadge[] = Array.from(orgByCode.entries())
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([code, count]) => ({
          code,
          count,
          severity: classifyErrorCodeSeverity(code),
        }));

      const syn429 = entry.syntheticByCode.get("RATE_LIMITED") ?? 0;
      const synBlocked = entry.syntheticByCode.get("UPSTREAM_BLOCKED") ?? 0;
      const synUnavailable = entry.syntheticByCode.get("UPSTREAM_UNAVAILABLE") ?? 0;
      const synContentUnavailable = entry.syntheticByCode.get("CONTENT_UNAVAILABLE") ?? 0;
      // Conservatively attribute synthetic counts to excluded sub-buckets first so
      // organic heuristic effective SLA can never over-exclude a real user failure
      // when both probes and organic users share the same error code.
      let remSynBlocked = synBlocked;
      const deductSynBlocked = (n: number): number => {
        const take = Math.min(n, remSynBlocked);
        remSynBlocked -= take;
        return n - take;
      };
      const orgEgressRestricted = deductSynBlocked(entry.egressRestricted);
      const orgContentBoundaryBlocked = deductSynBlocked(entry.contentBoundaryBlocked);
      const orgSecurityRejectedBlocked = deductSynBlocked(entry.securityRejectedBlocked);
      const orgNegativeCacheBlocked = deductSynBlocked(entry.negativeCacheBlocked);
      const orgNegativeCacheUnavailable = Math.max(0, entry.negativeCacheUnavailable - synContentUnavailable);

      let remSynUnavail = synUnavailable;
      const deductSynUnavail = (n: number): number => {
        const take = Math.min(n, remSynUnavail);
        remSynUnavail -= take;
        return n - take;
      };
      const orgPlatformDisabled = deductSynUnavail(entry.platformDisabled);
      const orgContentBoundaryUnavailable = deductSynUnavail(entry.contentBoundaryUnavailable);

      const orgEffective = computeEffectiveSuccessRate(
        orgOk,
        orgTotal,
        orgByCode,
        {
          platform,
          allowCurrentProxyInference: false,
          tiktokProxyConfigured,
          admissionRateLimited: Math.max(0, entry.admissionRateLimited - syn429),
          upstreamRateLimited: entry.upstreamRateLimited,
          egressRestricted: orgEgressRestricted,
          egressProxiedBlocked: entry.egressProxiedBlocked,
          contentBoundaryBlocked: orgContentBoundaryBlocked,
          securityRejectedBlocked: orgSecurityRejectedBlocked,
          negativeCacheBlocked: orgNegativeCacheBlocked,
          negativeCacheUnavailable: orgNegativeCacheUnavailable,
          platformDisabled: orgPlatformDisabled,
          contentBoundaryUnavailable: orgContentBoundaryUnavailable,
          syntheticTotal: 0,
        },
      );

      rows.push({
        platform,
        label: formatStatsPlatformLabel(platform),
        total: orgTotal,
        ok: orgOk,
        failed: orgFailed,
        // Suppress mixed probe+organic cacheHits in organic view so a platform with
        // e.g. 1 organic request and 18 patrol cache hits never renders contradictory numbers.
        cacheHits: entry.syntheticTotal > 0 ? null : (entry.hasCacheHits ? entry.cacheHits : null),
        successRate: safeRatePct(orgOk, orgTotal),
        syntheticTotal: entry.syntheticTotal,
        syntheticOk: entry.syntheticOk,
        syntheticFailed: entry.syntheticFailed,
        syntheticBreakdownComplete: true,
        syntheticStatus: entry.syntheticTotal > 0 ? "complete" : "none",
        organicHeuristicRate: safeRatePct(orgOk, orgTotal),
        organicIncomplete: false,
        excludedCount: orgEffective.excludedCount,
        effectiveOk: orgEffective.effectiveOk,
        effectiveTotal: orgEffective.effectiveTotal,
        effectiveSuccessRate: orgEffective.effectiveSuccessRate,
        exclusionBreakdown: {
          ...orgEffective.exclusionBreakdown,
          syntheticProbe: entry.syntheticTotal,
        },
        topErrors: orgTopErrors,
        p95Ms: entry.hasP95 ? entry.maxP95Ms : null,
        coldP50Ms: entry.hasColdP50 ? entry.maxColdP50Ms : null,
        coldP95Ms: entry.hasColdP95 ? entry.maxColdP95Ms : null,
        coldOk: entry.coldOk,
      });
      continue;
    }

    const topErrors: PlatformErrorBadge[] = Array.from(entry.byCode.entries())
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([code, count]) => ({
        code,
        count,
        severity: classifyErrorCodeSeverity(code),
      }));

    const effective = computeEffectiveSuccessRate(
      entry.ok,
      entry.total,
      entry.byCode,
      {
        platform,
        allowCurrentProxyInference: isSinceStart,
        tiktokProxyConfigured,
        admissionRateLimited: entry.admissionRateLimited,
        upstreamRateLimited: entry.upstreamRateLimited,
        rateLimitAttributionComplete: isSinceStart && sinceStartRateLimitComplete,
        egressRestricted: entry.egressRestricted,
        egressProxiedBlocked: entry.egressProxiedBlocked,
        contentBoundaryBlocked: entry.contentBoundaryBlocked,
        securityRejectedBlocked: entry.securityRejectedBlocked,
        negativeCacheBlocked: entry.negativeCacheBlocked,
        negativeCacheUnavailable: entry.negativeCacheUnavailable,
        platformDisabled: entry.platformDisabled,
        contentBoundaryUnavailable: entry.contentBoundaryUnavailable,
        syntheticTotal: entry.syntheticTotal,
        syntheticOk: entry.syntheticIncomplete ? undefined : entry.syntheticOk,
        syntheticFailed: entry.syntheticIncomplete ? undefined : entry.syntheticFailed,
        syntheticByCode: entry.syntheticIncomplete ? undefined : entry.syntheticByCode,
      },
    );

    rows.push({
      platform,
      label: formatStatsPlatformLabel(platform),
      total: entry.total,
      ok: entry.ok,
      failed: entry.failed,
      cacheHits: entry.hasCacheHits ? entry.cacheHits : null,
      successRate: safeRatePct(entry.ok, entry.total),
      syntheticTotal: entry.syntheticTotal,
      syntheticOk: effective.syntheticBreakdownComplete ? entry.syntheticOk : null,
      syntheticFailed: effective.syntheticBreakdownComplete ? entry.syntheticFailed : null,
      syntheticBreakdownComplete: effective.syntheticBreakdownComplete,
      syntheticStatus: effective.syntheticStatus,
      organicHeuristicRate: effective.organicHeuristicRate,
      organicIncomplete: false,
      excludedCount: effective.excludedCount,
      effectiveOk: effective.effectiveOk,
      effectiveTotal: effective.effectiveTotal,
      effectiveSuccessRate: effective.effectiveSuccessRate,
      exclusionBreakdown: effective.exclusionBreakdown,
      topErrors,
      p95Ms: entry.hasP95 ? entry.maxP95Ms : null,
      coldP50Ms: entry.hasColdP50 ? entry.maxColdP50Ms : null,
      coldP95Ms: entry.hasColdP95 ? entry.maxColdP95Ms : null,
      coldOk: entry.coldOk,
    });
  }

  rows.sort(
    (a, b) =>
      b.total - a.total ||
      b.failed - a.failed ||
      a.platform.localeCompare(b.platform),
  );
  return rows;
}

export function formatUptimeDuration(seconds: number): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "0秒";
  }
  const totalSec = Math.floor(seconds);
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const minutes = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;

  if (days > 0) return `${days}天 ${hours}小时 ${minutes}分`;
  if (hours > 0) return `${hours}小时 ${minutes}分`;
  if (minutes > 0) return secs > 0 ? `${minutes}分 ${secs}秒` : `${minutes}分`;
  return `${secs}秒`;
}

export function formatPercent(
  numerator: number,
  denominator: number,
  digits = 1,
): string {
  if (
    typeof numerator !== "number" ||
    typeof denominator !== "number" ||
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator <= 0
  ) {
    return "—";
  }
  const pct = Math.max(0, Math.min(100, (numerator / denominator) * 100));
  return `${pct.toFixed(digits)}%`;
}

export function formatBytesCompact(bytes: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function resolveYtdlpQueuedCount(ytdlp?: YTDLPStatsSnapshot | null): number {
  if (!ytdlp) return 0;
  if (typeof ytdlp.waiting === "number" && Number.isFinite(ytdlp.waiting)) {
    return Math.max(0, ytdlp.waiting);
  }
  if (typeof ytdlp.queued === "number" && Number.isFinite(ytdlp.queued)) {
    return Math.max(0, ytdlp.queued);
  }
  return 0;
}
