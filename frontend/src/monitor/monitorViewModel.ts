// Pure View-Model Derivations for `/monitor` Dashboard (zero Vue/DOM/browser side effects).

import { describeUnifiedErrorCode } from "../core/media/errorGuidance";
import type { PatrolPlatformEntry, PatrolSnapshot } from "./patrolTypes";
import {
  aggregatePlatformHealth, buildDailyChartPoints, buildHourlyChartPoints,
  computeTodayVsYesterday, CORE_PLATFORM_IDS, EXCLUDED_NON_UPSTREAM_CODES,
  formatMonitorVersionBadge, formatPercent,
  formatStatsPlatformLabel, formatUptimeDuration, resolveYtdlpQueuedCount,
  type AdmissionPoolSnapshot, type AdmissionRejectionsSnapshot,
  type DailyChartGeometry, type DailyChartPoint,
  type DailyStatsBucket, type EffectiveExclusionBreakdown, type HourlyChartGeometry, type HourlyChartPoint,
  type MonitorVersionBadge, type PlatformChannelFilter, type PlatformHealthRange,
  type PlatformHealthRow, type PlatformTrafficView, type RequestFailureAttribution,
  type ShanghaiChannelStats, type ShanghaiFallbackReasons, type ShanghaiStageLatency,
  type ShanghaiStatsSnapshot, type StatsSnapshot, type TikTokRiskStatsSnapshot,
  type TodayVsYesterdaySummary, type YTDLPCompartmentPoolSnapshot, type YTDLPStatsSnapshot,
} from "./statsTypes";

export type MonitorThemeOption = "system" | "light" | "dark";
export type MonitorTokenSource = "session" | "local" | null;
export type SortDirection = "asc" | "desc";
export type PoolWatermarkTone = "normal" | "warn" | "danger";
export type ShanghaiNodeStatus = "off" | "online" | "degraded" | "offline";
export type PrimaryNodeStatus = "unknown" | "online" | "degraded" | "offline";
export type MonitorOverallHealthLevel = "empty" | "healthy" | "degraded" | "critical";
export type PlatformSortKey =
  | "platform" | "total" | "ok" | "failed" | "successRate" | "effectiveSuccessRate" | "p95Ms" | "coldP95Ms";

export interface RuntimeSwitchRow {
  key: string; label: string; valueText: string;
  fullValue?: string; copyable?: boolean; tone: "on" | "off" | "accent";
}

export interface PoolWatermarkRow {
  id: string; label: string; kind: "admission" | "slot"; kindLabel: string;
  active: number; limit: number; queued: number; queueLimit: number | null;
  ratioPct: number; tone: PoolWatermarkTone; liveTone: PoolWatermarkTone;
  hasHistoricalPressure: boolean; footSummary: string;
}

export interface CompartmentPoolRow {
  id: "youtube" | "social" | "generic" | "youtube_ejs"; label: string; enabled: boolean;
  active: number; limit: number; queued: number; queueLimit: number;
  ratioPct: number; tone: PoolWatermarkTone; liveTone: PoolWatermarkTone;
  hasHistoricalPressure: boolean; footSummary: string;
}

export interface PoolQueueSeverity {
  ratioPct: number; queueRatioPct: number | null;
  activeTone: PoolWatermarkTone; queueTone: PoolWatermarkTone;
  liveTone: PoolWatermarkTone; historicalPressure: boolean; overallTone: PoolWatermarkTone;
}

export interface ShanghaiPlatformBreakdown {
  douyinHits: number; douyinFallbacks: number; bilibiliHits: number; bilibiliFallbacks: number;
}

export type ShanghaiVersionAlignment = "match" | "independent" | "split" | "unknown";
export type ShanghaiVersionDriftKind = "none" | "split" | "unknown";

export interface ShanghaiWorkerVersionRow {
  version: string;
  displayVersion: string;
  connectedNodes: number;
  waitingWorkers: number;
  pendingTasks: number;
  alignment: ShanghaiVersionAlignment;
}

export interface ShanghaiNodeHealthSummary {
  mode: string; modeLabel: string; status: ShanghaiNodeStatus;
  waitingWorkers: number; connectedNodes: number; queuedTasks: number; pendingTasks: number; queueTimeouts: number;
  hasHistoricalQueueTimeouts: boolean;
  totalHits: number; totalFallbacks: number; hitRateText: string; fallbackRatePct: number | null;
  breakdown: ShanghaiPlatformBreakdown;
  workerVersions: ShanghaiWorkerVersionRow[];
  hasVersionDrift: boolean;
  hasPrimaryVersionDelta: boolean;
  versionDriftKind: ShanghaiVersionDriftKind;
  hasVersionMismatch: boolean;
  summaryText: string;
}

export interface TrafficSourceOutcomeRow {
  key: "organic" | "patrol" | "smoke";
  label: string;
  total: number;
  ok: number;
  failed: number;
  rateLimited: number;
  successRateText: string;
  rateLimitedPctText: string;
}

export interface RoleTrafficRow {
  key: "anonymous" | "owner" | "agent" | "friend";
  label: string;
  count: number;
}

export interface FailureAttributionRow {
  key: keyof RequestFailureAttribution;
  label: string;
  count: number;
  tone: "danger" | "warn" | "muted";
}

export interface AdmissionRejectionRow {
  key: keyof AdmissionRejectionsSnapshot;
  label: string;
  count: number;
}

export interface TrafficStratificationViewModel {
  hasStratification: boolean;
  sources: TrafficSourceOutcomeRow[];
  roles: RoleTrafficRow[];
  failureAttribution: FailureAttributionRow[];
  totalAttributedFailures: number;
  admissionRejections: AdmissionRejectionRow[];
  totalAdmissionRejections: number;
}

export interface MonitorKpiViewModel {
  themeButtonLabel: string; credentialSourceLabel: string; formattedFetchedTime: string;
  todaySummary: TodayVsYesterdaySummary | null;
  effectiveSuccessRateText: string;
  rawSuccessRateText: string;
  organicHeuristicRateText: string;
  organicSubstripDetailText: string;
  slaKpiTone: "success" | "warn" | "danger";
  todayDeltaTotalText: string; todayDeltaTotalTone: "up" | "down" | "flat";
  todayDeltaRateText: string; todayDeltaRateTone: "up" | "down" | "flat";
  todayDeltaEffectiveRateText: string; todayDeltaEffectiveRateTone: "up" | "down" | "flat";
  todayExclusionSummaryText: string;
  todayExclusionTooltipText: string;
  cacheHitRateText: string; cacheStaleHits: number; cacheNegativeHits: number;
  shanghaiHitRateText: string; shanghaiModeLabel: string;
  shanghaiPlatformBreakdown: ShanghaiPlatformBreakdown; shanghaiHealth: ShanghaiNodeHealthSummary;
  versionInfo: MonitorVersionBadge; uptimeText: string;
}

export interface MonitorDailyChartView {
  chart: DailyChartGeometry;
  ratePoints: Array<DailyChartPoint & { rateY: number }>;
  activePoint: DailyChartPoint | null;
}

export interface MonitorHourlyChartView {
  chart: HourlyChartGeometry;
  activePoint: HourlyChartPoint | null;
}

export interface MonitorAlertItem {
  code: string;
  severity: "warn" | "danger";
  title: string;
  detail: string;
  action?: string;
}

export interface MonitorHealthSummary {
  level: MonitorOverallHealthLevel; primaryNodeStatus: PrimaryNodeStatus;
  shanghaiNodeStatus: ShanghaiNodeStatus; dualNodeDegraded: boolean;
  summaryText: string; alerts: MonitorAlertItem[];
}

export const HEALTH_RANGE_OPTIONS: ReadonlyArray<{ key: PlatformHealthRange; label: string }> = [
  { key: "today", label: "今日" },
  { key: "yesterday", label: "昨日" },
  { key: "7d", label: "近 7 天" },
  { key: "30d", label: "近 30 天" },
  { key: "since_start", label: "启动以来" },
];

export const PLATFORM_CHANNEL_OPTIONS: ReadonlyArray<{ key: PlatformChannelFilter; label: string }> = [
  { key: "all", label: "全部通道" },
  { key: "anonymous", label: "匿名访客" },
  { key: "owner", label: "已鉴权 Key" },
];

export const PLATFORM_TRAFFIC_VIEW_OPTIONS: ReadonlyArray<{ key: PlatformTrafficView; label: string }> = [
  { key: "all", label: "全部流量" },
  { key: "organic", label: "仅自然流量" },
];

const ZERO_ADMISSION_POOL: AdmissionPoolSnapshot = {
  active: 0, queued: 0, concurrency_limit: 0, queue_limit: 0, waited: 0,
  granted: 0, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0,
};
const ZERO_YTDLP_POOL = {
  active: 0, concurrency_limit: 0, waiting: 0,
  total: { acquired_count: 0, wait_count: 0, wait_ms_max: 0 },
};

const safeNonNegInt = (raw: unknown): number =>
  typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;

const calcRatioPct = (active: number, limit: number): number =>
  limit > 0 ? Math.min(100, Math.round((active / limit) * 100)) : 0;

const maxTone = (a: PoolWatermarkTone, b: PoolWatermarkTone): PoolWatermarkTone =>
  a === "danger" || b === "danger" ? "danger" : a === "warn" || b === "warn" ? "warn" : "normal";

export const formatMonitorThemeLabel = (theme: MonitorThemeOption): string =>
  theme === "light" ? "浅色" : theme === "dark" ? "深色" : "跟随系统";

export const formatCredentialSourceLabel = (source: MonitorTokenSource): string =>
  source === "local" ? "本机已记住" : "会话级凭据";

export function formatFetchedTimeShanghai(fetchedAtMs: number | null): string {
  if (fetchedAtMs === null || !Number.isFinite(fetchedAtMs)) return "尚未同步";
  const d = new Date(fetchedAtMs + 8 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} (UTC+8)`;
}

export function buildPoolWatermarkTone(ratioPct: number): PoolWatermarkTone {
  if (!Number.isFinite(ratioPct)) return "normal";
  return ratioPct >= 90 ? "danger" : ratioPct >= 70 ? "warn" : "normal";
}

export function classifyPoolQueueSeverity(params: {
  active: number; limit: number; queued: number; queueLimit: number | null;
  timeout?: number; full?: number;
}): PoolQueueSeverity {
  const limit = safeNonNegInt(params.limit);
  const active = safeNonNegInt(params.active);
  const queued = safeNonNegInt(params.queued);
  const queueLimit = params.queueLimit === null ? null : safeNonNegInt(params.queueLimit);
  const ratioPct = calcRatioPct(active, limit);
  const activeTone = buildPoolWatermarkTone(ratioPct);
  let queueRatioPct: number | null = null;
  let liveQueueTone: PoolWatermarkTone = "normal";

  if (queueLimit !== null && queueLimit > 0) {
    queueRatioPct = calcRatioPct(queued, queueLimit);
    liveQueueTone = queueRatioPct >= 80 ? "danger" : queueRatioPct >= 50 || queued > 0 ? "warn" : "normal";
  } else if (queued > 0) {
    liveQueueTone = limit > 0 && queued >= limit ? "danger" : "warn";
  }
  const liveTone = maxTone(activeTone, liveQueueTone);
  const historicalPressure = safeNonNegInt(params.full) > 0 || safeNonNegInt(params.timeout) > 0;
  let queueTone: PoolWatermarkTone = liveQueueTone;
  if (historicalPressure) {
    // Only escalate cumulative timeout/full counters to danger when live load or queue is active;
    // when currently idle/normal, keep warn so recovered historical events never masquerade as critical.
    queueTone = liveTone !== "normal" ? "danger" : maxTone(queueTone, "warn");
  }

  return {
    ratioPct,
    queueRatioPct,
    activeTone,
    queueTone,
    liveTone,
    historicalPressure,
    overallTone: maxTone(activeTone, queueTone),
  };
}

function buildShanghaiWorkerVersionRows(
  shanghai: ShanghaiStatsSnapshot | null | undefined,
  primaryVersionRaw: string | null | undefined,
): {
  rows: ShanghaiWorkerVersionRow[];
  hasVersionDrift: boolean;
  hasPrimaryVersionDelta: boolean;
  versionDriftKind: ShanghaiVersionDriftKind;
} {
  const list = Array.isArray(shanghai?.worker_versions) ? shanghai.worker_versions : [];
  if (list.length === 0) {
    return {
      rows: [],
      hasVersionDrift: false,
      hasPrimaryVersionDelta: false,
      versionDriftKind: "none",
    };
  }
  const primary = typeof primaryVersionRaw === "string" ? primaryVersionRaw.trim() : "";
  const primaryKnown =
    primary.length > 0 && primary !== "unknown" && primary !== "development";

  const normalizedVersions = list.map(
    (item) => (item.version || "unknown").trim() || "unknown",
  );
  const distinctVersions = new Set(normalizedVersions);
  const isSplit = distinctVersions.size > 1;
  const hasUnknown = normalizedVersions.some((v) => v === "unknown");

  const rows: ShanghaiWorkerVersionRow[] = list.map((item, idx) => {
    const version = normalizedVersions[idx];
    const badge = formatMonitorVersionBadge(version);
    let alignment: ShanghaiVersionAlignment;
    if (version === "unknown") {
      alignment = "unknown";
    } else if (isSplit) {
      alignment = primaryKnown && version === primary ? "match" : "split";
    } else {
      // Single unified known version across all connected Shanghai nodes:
      // differing from primary is expected during Tokyo/frontend-only releases
      // where Shanghai is intentionally skipped by release-change-surface policy.
      alignment = primaryKnown && version === primary ? "match" : "independent";
    }
    return {
      version,
      displayVersion: badge.display,
      connectedNodes: safeNonNegInt(item.connected_nodes),
      waitingWorkers: safeNonNegInt(item.waiting_workers),
      pendingTasks: safeNonNegInt(item.pending_tasks),
      alignment,
    };
  });

  const versionDriftKind: ShanghaiVersionDriftKind = isSplit
    ? "split"
    : hasUnknown
      ? "unknown"
      : "none";
  const hasPrimaryVersionDelta =
    versionDriftKind === "none" &&
    primaryKnown &&
    rows.some((r) => r.alignment === "independent");
  return {
    rows,
    hasVersionDrift: versionDriftKind !== "none",
    hasPrimaryVersionDelta,
    versionDriftKind,
  };
}

export function summarizeShanghaiNodeHealth(stats: StatsSnapshot | null): ShanghaiNodeHealthSummary {
  const mode = stats?.shanghai?.mode || stats?.runtime?.shanghai_mode || "off";
  const modeLabel = mode === "pull" ? "Pull 拉取模式" : mode === "direct" ? "Direct 直连模式" : "未启用 (off)";
  const sh = stats?.shanghai;
  const waitingWorkers = safeNonNegInt(sh?.waiting_workers);
  const connectedNodes = safeNonNegInt(sh?.connected_nodes);
  const queuedTasks = safeNonNegInt(sh?.queued_tasks);
  const pendingTasks = safeNonNegInt(sh?.pending_tasks);
  const queueTimeouts = safeNonNegInt(sh?.total?.queue_timeouts);
  const totalHits = safeNonNegInt(sh?.total?.hits);
  const totalFallbacks = safeNonNegInt(sh?.total?.fallbacks);
  const totalAttempts = totalHits + totalFallbacks;
  const hitRateText = sh?.total ? formatPercent(totalHits, totalAttempts, 1) : "—";
  const fallbackRatePct = totalAttempts > 0 ? Number(((totalFallbacks / totalAttempts) * 100).toFixed(1)) : null;
  const byPlat = sh?.by_platform;
  const breakdown: ShanghaiPlatformBreakdown = {
    douyinHits: safeNonNegInt(byPlat?.douyin?.hits),
    douyinFallbacks: safeNonNegInt(byPlat?.douyin?.fallbacks),
    bilibiliHits: safeNonNegInt(byPlat?.bilibili?.hits),
    bilibiliFallbacks: safeNonNegInt(byPlat?.bilibili?.fallbacks),
  };
  const {
    rows: workerVersions,
    hasVersionDrift,
    hasPrimaryVersionDelta,
    versionDriftKind,
  } = buildShanghaiWorkerVersionRows(sh, stats?.runtime?.version);

  let status: ShanghaiNodeStatus = "off";
  let summaryText = "上海出口未启用";
  let hasHistoricalQueueTimeouts = false;
  if (stats && mode !== "off") {
    const activeQueueCongestion = queuedTasks > 0 && queueTimeouts > 0;
    const highCumulativeFallback = fallbackRatePct !== null && fallbackRatePct >= 50;
    const hasConnectedOrActiveWorker = waitingWorkers > 0 || pendingTasks > 0 || connectedNodes > 0;
    const workerSummary =
      waitingWorkers > 0
        ? `${waitingWorkers} 空闲 worker`
        : `在途 ${pendingTasks} 任务`;
    const nodeSummary = connectedNodes > 0 ? `${connectedNodes} 节点在线 / ${workerSummary}` : workerSummary;
    if (mode === "pull" && !hasConnectedOrActiveWorker) {
      status = "offline";
      summaryText = `上海出口无在线节点（当前排队 ${queuedTasks}，启动以来回退 ${totalFallbacks}）`;
    } else if (activeQueueCongestion) {
      status = "degraded";
      summaryText = `上海出口排队拥塞（${nodeSummary}，当前排队 ${queuedTasks}，启动以来超时 ${queueTimeouts}）`;
    } else if (highCumulativeFallback) {
      status = "degraded";
      summaryText = `上海出口启动以来回退率偏高（${nodeSummary}，当前排队 ${queuedTasks}，启动以来回退率 ${fallbackRatePct}%，超时 ${queueTimeouts}）`;
    } else if (queueTimeouts > 0) {
      status = "online";
      hasHistoricalQueueTimeouts = true;
      summaryText = `上海出口在线（${nodeSummary}，启动以来命中率 ${hitRateText}；曾有 ${queueTimeouts} 次队列超时，当前无排队）`;
    } else if (totalAttempts === 0) {
      status = "online";
      summaryText = `上海出口在线待命（${nodeSummary}，本次启动尚无流量）`;
    } else {
      status = "online";
      summaryText = `上海出口正常（${nodeSummary}，启动以来命中率 ${hitRateText}）`;
    }
  }
  return {
    mode, modeLabel, status, waitingWorkers, connectedNodes, queuedTasks, pendingTasks,
    queueTimeouts, hasHistoricalQueueTimeouts, totalHits, totalFallbacks,
    hitRateText, fallbackRatePct, breakdown, workerVersions,
    hasVersionDrift, hasPrimaryVersionDelta, versionDriftKind, hasVersionMismatch: hasVersionDrift,
    summaryText,
  };
}

export function formatExclusionBreakdownParts(
  breakdown: EffectiveExclusionBreakdown | null | undefined,
): string[] {
  if (!breakdown) return [];
  const parts: string[] = [];
  if (breakdown.egressRestricted > 0) parts.push(`出口受限 ${breakdown.egressRestricted}`);
  const contentBoundaryTotal =
    breakdown.contentUnavailable + breakdown.noMedia + breakdown.contentBoundaryBlocked;
  if (contentBoundaryTotal > 0) parts.push(`内容/权限边界 ${contentBoundaryTotal}`);
  const policyDisabledTotal = breakdown.serviceUnconfigured + breakdown.platformDisabled;
  if (policyDisabledTotal > 0) parts.push(`未启用/禁用 ${policyDisabledTotal}`);
  if (breakdown.negativeCacheBlocked > 0) parts.push(`负缓存去重 ${breakdown.negativeCacheBlocked}`);
  if (breakdown.securityRejected > 0) parts.push(`安全拦截 ${breakdown.securityRejected}`);
  if (breakdown.admissionRateLimited > 0) parts.push(`准入 429 ${breakdown.admissionRateLimited}`);
  if (breakdown.client4xx > 0) parts.push(`调用方 4xx ${breakdown.client4xx}`);
  return parts;
}

export function formatExclusionBreakdownTooltip(
  breakdown: EffectiveExclusionBreakdown | null | undefined,
): string {
  if (!breakdown) return "无剔除项";
  const excluded: string[] = [];
  if (breakdown.egressRestricted > 0) {
    excluded.push(`发生时已知出口受限 UPSTREAM_BLOCKED ${breakdown.egressRestricted} 次（无代理 TikTok / Vimeo）`);
  }
  if (breakdown.contentUnavailable > 0) {
    excluded.push(`作品不可用 CONTENT_UNAVAILABLE ${breakdown.contentUnavailable} 次`);
  }
  if (breakdown.noMedia > 0) {
    excluded.push(`作品无可用媒体 NO_MEDIA ${breakdown.noMedia} 次`);
  }
  if (breakdown.contentBoundaryBlocked > 0) {
    excluded.push(`单帖登录/私密/DRM/地区/token 权限边界 ${breakdown.contentBoundaryBlocked} 次`);
  }
  if (breakdown.serviceUnconfigured > 0) {
    excluded.push(`节点未配置能力 SERVICE_NOT_CONFIGURED ${breakdown.serviceUnconfigured} 次`);
  }
  if (breakdown.platformDisabled > 0) {
    excluded.push(`运维主动禁用平台 ${breakdown.platformDisabled} 次`);
  }
  if (breakdown.negativeCacheBlocked > 0) {
    excluded.push(`负缓存防穿透复用（5s 受限 / 10s 不可用） ${breakdown.negativeCacheBlocked} 次（防重复放大真实失败）`);
  }
  if (breakdown.securityRejected > 0) {
    excluded.push(`反 SSRF / 出站白名单安全拦截 ${breakdown.securityRejected} 次`);
  }
  if (breakdown.admissionRateLimited > 0) {
    excluded.push(`本地准入限流 429 ${breakdown.admissionRateLimited} 次`);
  }
  if (breakdown.client4xx > 0) {
    excluded.push(`调用方无效输入/鉴权 4xx ${breakdown.client4xx} 次`);
  }

  const notes: string[] = [];
  if (breakdown.upstreamRateLimited > 0) {
    notes.push(`上游 429 ${breakdown.upstreamRateLimited} 次保留为真实失败`);
  }
  if (breakdown.unattributedRateLimited > 0) {
    notes.push(`历史未区分来源 429 ${breakdown.unattributedRateLimited} 次保守未剔除`);
  }
  if (breakdown.unattributedTikTokBlocked > 0) {
    notes.push(`历史未记录发生时代理状态的 TikTok 拦截 ${breakdown.unattributedTikTokBlocked} 次保守未回溯剔除`);
  }
  if (breakdown.syntheticProbe > 0) {
    notes.push(`未认证探针 UA ${breakdown.syntheticProbe} 次仅作分层参考，已计入权威主 SLA 与全量账本`);
  }

  const sections: string[] = [];
  if (excluded.length > 0) sections.push(`SLA 已剔除：${excluded.join("；")}`);
  if (notes.length > 0) sections.push(`口径说明：${notes.join("；")}`);
  return sections.length > 0 ? sections.join(" | ") : "无剔除项";
}

export function buildMonitorKpiViewModel(
  stats: StatsSnapshot | null,
  lastFetchedAt: number | null,
  tokenSource: MonitorTokenSource,
  currentTheme: MonitorThemeOption,
): MonitorKpiViewModel {
  const todaySummary = stats ? computeTodayVsYesterday(stats) : null;
  const effectiveSuccessRateText =
    !todaySummary || todaySummary.effectiveSuccessRate === null
      ? "—"
      : `${todaySummary.effectiveSuccessRate.toFixed(1)}%`;
  const rawSuccessRateText = todaySummary
    ? formatPercent(todaySummary.ok, todaySummary.total, 1)
    : "—";
  const organicHeuristicRateText =
    !todaySummary ||
    !todaySummary.syntheticBreakdownComplete ||
    todaySummary.organicHeuristicRate === null
      ? "—"
      : `${todaySummary.organicHeuristicRate.toFixed(1)}%`;
  const organicSubstripDetailText = !todaySummary
    ? "—"
    : !todaySummary.syntheticBreakdownComplete
      ? "旧快照口径不完整"
      : `${todaySummary.organicOk ?? 0}/${todaySummary.organicTotal}`;
  const effTone = rateToneClass(todaySummary?.effectiveSuccessRate ?? null);
  const slaKpiTone: "success" | "warn" | "danger" =
    effTone === "danger" ? "danger" : effTone === "warn" ? "warn" : "success";

  let todayDeltaTotalText = "较昨日 —";
  let todayDeltaTotalTone: "up" | "down" | "flat" = "flat";
  if (todaySummary?.yesterdayDate) {
    if (todaySummary.deltaTotal > 0) {
      todayDeltaTotalText = `较昨日 +${todaySummary.deltaTotal}`;
      todayDeltaTotalTone = "up";
    } else if (todaySummary.deltaTotal < 0) {
      todayDeltaTotalText = `较昨日 ${todaySummary.deltaTotal}`;
      todayDeltaTotalTone = "down";
    } else {
      todayDeltaTotalText = "较昨日持平";
    }
  }

  let todayDeltaRateText = "成功率变化 —";
  let todayDeltaRateTone: "up" | "down" | "flat" = "flat";
  if (todaySummary && todaySummary.deltaRatePct !== null) {
    const sign = todaySummary.deltaRatePct > 0 ? "+" : "";
    todayDeltaRateText = `较昨日 ${sign}${todaySummary.deltaRatePct.toFixed(1)}pp`;
    todayDeltaRateTone = todaySummary.deltaRatePct > 0 ? "up" : todaySummary.deltaRatePct < 0 ? "down" : "flat";
  }

  let todayDeltaEffectiveRateText = "较昨日 —";
  let todayDeltaEffectiveRateTone: "up" | "down" | "flat" = "flat";
  if (todaySummary && todaySummary.deltaEffectiveRatePct !== null) {
    const sign = todaySummary.deltaEffectiveRatePct > 0 ? "+" : "";
    todayDeltaEffectiveRateText = `较昨日 ${sign}${todaySummary.deltaEffectiveRatePct.toFixed(1)}pp`;
    todayDeltaEffectiveRateTone =
      todaySummary.deltaEffectiveRatePct > 0
        ? "up"
        : todaySummary.deltaEffectiveRatePct < 0
          ? "down"
          : "flat";
  }

  const exclusionParts = formatExclusionBreakdownParts(todaySummary?.exclusionBreakdown);
  const todayExclusionSummaryText =
    exclusionParts.length > 0 ? exclusionParts.join(" · ") : "无剔除项";
  const todayExclusionTooltipText = formatExclusionBreakdownTooltip(
    todaySummary?.exclusionBreakdown,
  );

  const cacheTotal = stats?.cache?.total;
  const shanghaiHealth = summarizeShanghaiNodeHealth(stats);
  return {
    themeButtonLabel: formatMonitorThemeLabel(currentTheme),
    credentialSourceLabel: formatCredentialSourceLabel(tokenSource),
    formattedFetchedTime: formatFetchedTimeShanghai(lastFetchedAt),
    todaySummary, effectiveSuccessRateText, rawSuccessRateText, organicHeuristicRateText, organicSubstripDetailText, slaKpiTone,
    todayDeltaTotalText, todayDeltaTotalTone,
    todayDeltaRateText, todayDeltaRateTone,
    todayDeltaEffectiveRateText, todayDeltaEffectiveRateTone,
    todayExclusionSummaryText, todayExclusionTooltipText,
    cacheHitRateText: cacheTotal ? formatPercent(cacheTotal.hits, cacheTotal.hits + cacheTotal.misses, 1) : "—",
    cacheStaleHits: safeNonNegInt(cacheTotal?.stale_hits),
    cacheNegativeHits: safeNonNegInt(cacheTotal?.negative_hits),
    shanghaiHitRateText: shanghaiHealth.hitRateText,
    shanghaiModeLabel: shanghaiHealth.modeLabel,
    shanghaiPlatformBreakdown: shanghaiHealth.breakdown,
    shanghaiHealth,
    versionInfo: formatMonitorVersionBadge(stats?.runtime?.version),
    uptimeText: stats ? formatUptimeDuration(stats.uptime_seconds) : "—",
  };
}

export function buildRuntimeSwitchRows(stats: StatsSnapshot | null): RuntimeSwitchRow[] {
  const rt = stats?.runtime;
  if (!rt) return [];
  const ver = formatMonitorVersionBadge(rt.version);
  const ejsMode = (rt.ejs_mode || "off").trim() || "off";
  const flag = (key: string, label: string, on: boolean): RuntimeSwitchRow => ({
    key, label, valueText: on ? "ON" : "OFF", tone: on ? "on" : "off",
  });
  return [
    { key: "version", label: "后端版本", valueText: ver.display, fullValue: ver.full, copyable: true, tone: "accent" },
    { key: "shanghai_mode", label: "上海出口模式", valueText: rt.shanghai_mode || "off", tone: rt.shanghai_mode && rt.shanghai_mode !== "off" ? "on" : "off" },
    flag("shanghai_bilibili", "上海 B 站代理", rt.shanghai_bilibili),
    flag("bilibili_dash", "B 站 DASH 合流", rt.bilibili_dash),
    flag("youtube_helper", "YouTube 客户端助手", rt.youtube_helper),
    { key: "xhs_transport", label: "小红书传输栈", valueText: rt.xhs_transport || "standard", tone: rt.xhs_transport && rt.xhs_transport !== "standard" ? "accent" : "off" },
    flag("ytdlp_enabled", "yt-dlp 引擎", rt.ytdlp_enabled),
    flag("ytdlp_generic_enabled", "yt-dlp 通用长尾", rt.ytdlp_generic_enabled),
    flag("tbvideo_pipigx", "皮皮搞笑省流直链", rt.tbvideo_pipigx),
    flag("tbvideo_zuiyou", "最右省流直链", rt.tbvideo_zuiyou),
    flag("stats_persistence_enabled", "统计原子落盘", rt.stats_persistence_enabled),
    { key: "ejs_mode", label: "YouTube EJS 模式", valueText: ejsMode, tone: ejsMode === "pool" ? "on" : ejsMode === "oneshot" ? "accent" : "off" },
  ];
}

export function buildConcurrencyPoolRows(stats: StatsSnapshot | null): PoolWatermarkRow[] {
  if (!stats) return [];
  const makeAdmission = (id: string, label: string, pool?: AdmissionPoolSnapshot): PoolWatermarkRow => {
    const p = pool ?? ZERO_ADMISSION_POOL;
    const limit = Math.max(0, p.concurrency_limit || 0);
    const active = Math.max(0, p.active || 0);
    const queued = Math.max(0, p.queued || 0);
    const queueLimit = Math.max(0, p.queue_limit || 0);
    const sev = classifyPoolQueueSeverity({
      active,
      limit,
      queued,
      queueLimit,
      timeout: p.timeout,
      full: p.full,
    });
    return {
      id, label, kind: "admission", kindLabel: "排队放行", active, limit,
      queued, queueLimit,
      ratioPct: sev.ratioPct, tone: sev.overallTone, liveTone: sev.liveTone,
      hasHistoricalPressure: sev.historicalPressure,
      footSummary: `排队放行 · 本次启动累计等待 ${p.waited ?? 0} · 放行 ${p.granted ?? 0} · 超时 ${p.timeout ?? 0} · 满载 ${p.full ?? 0} · 取消 ${p.canceled ?? 0} · 最大等待 ${p.wait_ms_max ?? 0} ms`,
    };
  };
  const makeYtdlp = (id: string, label: string, slot?: YTDLPStatsSnapshot): PoolWatermarkRow => {
    const s = slot ?? ZERO_YTDLP_POOL;
    const limit = Math.max(0, s.concurrency_limit || 0);
    const active = Math.max(0, s.active || 0);
    const queued = resolveYtdlpQueuedCount(slot ?? (ZERO_YTDLP_POOL as YTDLPStatsSnapshot));
    const sev = classifyPoolQueueSeverity({
      active,
      limit,
      queued,
      queueLimit: null,
    });
    return {
      id, label, kind: "slot", kindLabel: "共享总网关槽位", active, limit,
      queued, queueLimit: null, ratioPct: sev.ratioPct, tone: sev.overallTone, liveTone: sev.liveTone,
      hasHistoricalPressure: false,
      footSummary: `共享总网关槽位 · 本次启动累计获取 ${s.total?.acquired_count ?? 0} · 等待 ${s.total?.wait_count ?? 0} · 最大等待 ${s.total?.wait_ms_max ?? 0} ms`,
    };
  };
  const rows: PoolWatermarkRow[] = [
    makeAdmission("fast", "快速池 (fast)", stats.admission?.fast),
  ];
  if (stats.admission?.resolve) {
    rows.push(makeAdmission("resolve", "分集解析池 (resolve)", stats.admission.resolve));
  }
  if (stats.admission?.coalesce) {
    rows.push(makeAdmission("coalesce", "热点合流池 (coalesce)", stats.admission.coalesce));
  }
  rows.push(
    makeAdmission("slow", "慢速池 (slow)", stats.admission?.slow),
    makeAdmission("generic_slow", "通用长尾慢池 (generic_slow)", stats.admission?.generic_slow),
    makeAdmission("owner", "Owner 专属池 (owner)", stats.admission?.owner),
    makeYtdlp("ytdlp", "yt-dlp 并发槽位 (ytdlp)", stats.ytdlp),
    makeYtdlp("ytdlp_generic", "yt-dlp 通用长尾槽位 (ytdlp_generic)", stats.ytdlp_generic),
  );
  return rows;
}

export function buildYtdlpCompartmentPoolRows(stats: StatsSnapshot | null): CompartmentPoolRow[] {
  const pools = stats?.ytdlp_pools;
  if (!pools) return [];
  const makeRow = (id: CompartmentPoolRow["id"], label: string, pool?: YTDLPCompartmentPoolSnapshot): CompartmentPoolRow => {
    const limit = Math.max(0, pool?.concurrency_limit || 0);
    const active = Math.max(0, pool?.active || 0);
    const queued = Math.max(0, pool?.queued || 0);
    const queueLimit = Math.max(0, pool?.queue_limit || 0);
    const sev = classifyPoolQueueSeverity({
      active,
      limit,
      queued,
      queueLimit,
      timeout: pool?.timeout,
      full: pool?.full,
    });
    return {
      id, label, enabled: Boolean(pool?.enabled), active, limit,
      queued, queueLimit,
      ratioPct: sev.ratioPct, tone: sev.overallTone, liveTone: sev.liveTone,
      hasHistoricalPressure: sev.historicalPressure,
      footSummary: `本次启动累计等待 ${pool?.waited ?? 0} · 放行 ${pool?.granted ?? 0} · 超时 ${pool?.timeout ?? 0} · 满载 ${pool?.full ?? 0} · 最大等待 ${pool?.wait_ms_max ?? 0} ms`,
    };
  };
  return [
    makeRow("youtube", "YouTube 舱", pools.youtube),
    makeRow("social", "社交慢链舱", pools.social),
    makeRow("generic", "长尾 Generic 舱", pools.generic),
    makeRow("youtube_ejs", "YouTube EJS 池", pools.youtube_ejs),
  ];
}

export function normalizeDailyTrendBuckets(
  daily: readonly DailyStatsBucket[] | null | undefined,
  days: 7 | 30,
): DailyStatsBucket[] {
  if (!Array.isArray(daily) || daily.length === 0) return [];
  return daily
    .filter((b): b is DailyStatsBucket => Boolean(b && typeof b.date === "string"))
    .slice(-days)
    .map((b) => ({
      ...b,
      total: safeNonNegInt(b.total), ok: safeNonNegInt(b.ok), failed: safeNonNegInt(b.failed),
      cache_hits: safeNonNegInt(b.cache_hits), shanghai_hits: safeNonNegInt(b.shanghai_hits),
    }));
}

const pickActivePoint = <T>(points: readonly T[], hoveredIndex: number | null): T | null =>
  points.length === 0 ? null : hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < points.length ? points[hoveredIndex] : points[points.length - 1];

export function buildMonitorDailyChartView(stats: StatsSnapshot | null, days: 7 | 30, hoveredIndex: number | null): MonitorDailyChartView {
  const chart = buildDailyChartPoints(normalizeDailyTrendBuckets(stats?.daily, days), days, {
    tiktokProxyConfigured: Boolean(stats?.tiktok?.proxy_configured),
  });
  const ratePoints = chart.points.filter((pt): pt is DailyChartPoint & { rateY: number } => pt.rateY !== null);
  return { chart, ratePoints, activePoint: pickActivePoint(chart.points, hoveredIndex) };
}

export function buildMonitorHourlyChartView(stats: StatsSnapshot | null, hoveredIndex: number | null): MonitorHourlyChartView {
  // Match 1.25fr : 1fr column aspect ratio with daily chart (640 / 1.25 = 512) so both SVGs share identical rendered height
  const chart = buildHourlyChartPoints(stats?.hourly ?? [], { width: 512, height: 240 });
  return { chart, activePoint: pickActivePoint(chart.points, hoveredIndex) };
}

export type ColdLatencyTier = "native_go" | "dual_node_original" | "ytdlp";

export interface ColdLatencySloEvaluation {
  tier: ColdLatencyTier;
  tierLabel: string;
  p50BudgetMs: number;
  p95BudgetMs: number;
  status: "ok" | "warn" | "unknown";
  badgeText: string;
  tooltipText: string;
}

const DUAL_NODE_COLD_LATENCY_PLATFORMS = new Set(["douyin", "bilibili"]);
const YTDLP_COLD_LATENCY_PLATFORMS = new Set([
  "facebook",
  "instagram",
  "tumblr",
  "youtube",
  "ytdlp_generic",
  "ytdlp_other",
  "ytdlp_unmatched",
  "dailymotion",
  "vimeo",
  "soundcloud",
]);

const COLD_LATENCY_TIER_BUDGETS: Readonly<
  Record<ColdLatencyTier, { label: string; p50BudgetMs: number; p95BudgetMs: number }>
> = {
  native_go: { label: "原生 Go", p50BudgetMs: 1200, p95BudgetMs: 2500 },
  dual_node_original: { label: "双节点/高画质", p50BudgetMs: 2200, p95BudgetMs: 3800 },
  ytdlp: { label: "yt-dlp 提取", p50BudgetMs: 3000, p95BudgetMs: 5000 },
};

export function resolvePlatformColdLatencyTier(platform: string): ColdLatencyTier {
  const key = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  if (DUAL_NODE_COLD_LATENCY_PLATFORMS.has(key)) return "dual_node_original";
  if (YTDLP_COLD_LATENCY_PLATFORMS.has(key)) return "ytdlp";
  if (key && !CORE_PLATFORM_IDS.has(key) && key !== "unknown") return "ytdlp";
  return "native_go";
}

export function evaluatePlatformColdLatencySlo(
  row: Pick<PlatformHealthRow, "platform" | "coldP50Ms" | "coldP95Ms">,
): ColdLatencySloEvaluation {
  const tier = resolvePlatformColdLatencyTier(row.platform);
  const meta = COLD_LATENCY_TIER_BUDGETS[tier];
  const hasP50 = typeof row.coldP50Ms === "number" && Number.isFinite(row.coldP50Ms);
  const hasP95 = typeof row.coldP95Ms === "number" && Number.isFinite(row.coldP95Ms);
  const p50Exceeded = hasP50 && (row.coldP50Ms as number) > meta.p50BudgetMs;
  const p95Exceeded = hasP95 && (row.coldP95Ms as number) > meta.p95BudgetMs;
  const baseTooltip = `${meta.label}冷解析参考基线：P50 ≤ ${meta.p50BudgetMs} ms / P95 ≤ ${meta.p95BudgetMs} ms`;
  if (!hasP50 && !hasP95) {
    return {
      tier,
      tierLabel: meta.label,
      p50BudgetMs: meta.p50BudgetMs,
      p95BudgetMs: meta.p95BudgetMs,
      status: "unknown",
      badgeText: "",
      tooltipText: baseTooltip,
    };
  }
  if (p50Exceeded || p95Exceeded) {
    return {
      tier,
      tierLabel: meta.label,
      p50BudgetMs: meta.p50BudgetMs,
      p95BudgetMs: meta.p95BudgetMs,
      status: "warn",
      badgeText: "超基线",
      tooltipText: `${baseTooltip}（当前冷解析耗时偏高，建议排查上游 RTT 或串行退化）`,
    };
  }
  return {
    tier,
    tierLabel: meta.label,
    p50BudgetMs: meta.p50BudgetMs,
    p95BudgetMs: meta.p95BudgetMs,
    status: "ok",
    badgeText: "",
    tooltipText: `${baseTooltip}（达标）`,
  };
}

export function sortPlatformHealthRows(rows: readonly PlatformHealthRow[], sortKey: PlatformSortKey, sortDir: SortDirection): PlatformHealthRow[] {
  const dir = sortDir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sortKey === "platform") return a.label.localeCompare(b.label, "zh-CN") * dir;
    if (sortKey === "successRate") return ((a.successRate ?? -1) - (b.successRate ?? -1)) * dir || b.total - a.total;
    if (sortKey === "effectiveSuccessRate") return ((a.effectiveSuccessRate ?? -1) - (b.effectiveSuccessRate ?? -1)) * dir || b.effectiveTotal - a.effectiveTotal;
    if (sortKey === "p95Ms") return ((a.p95Ms ?? -1) - (b.p95Ms ?? -1)) * dir || b.total - a.total;
    if (sortKey === "coldP95Ms") return ((a.coldP95Ms ?? -1) - (b.coldP95Ms ?? -1)) * dir || b.total - a.total;
    return ((a[sortKey] as number) - (b[sortKey] as number)) * dir || a.platform.localeCompare(b.platform);
  });
}

export const buildSortedPlatformHealthRows = (
  stats: StatsSnapshot | null,
  range: PlatformHealthRange,
  sortKey: PlatformSortKey,
  sortDir: SortDirection,
  channelFilter: PlatformChannelFilter = "all",
  trafficView: PlatformTrafficView = "all",
): PlatformHealthRow[] =>
  stats
    ? sortPlatformHealthRows(
        aggregatePlatformHealth(stats, range, channelFilter, trafficView),
        sortKey,
        sortDir,
      )
    : [];

export const computeNextPlatformSort = (
  currentKey: PlatformSortKey, currentDir: SortDirection, clickedKey: PlatformSortKey,
): { sortKey: PlatformSortKey; sortDir: SortDirection } =>
  currentKey === clickedKey
    ? { sortKey: currentKey, sortDir: currentDir === "desc" ? "asc" : "desc" }
    : { sortKey: clickedKey, sortDir: clickedKey === "platform" ? "asc" : "desc" };

export const getPlatformSortIndicator = (currentKey: PlatformSortKey, currentDir: SortDirection, key: PlatformSortKey): string =>
  currentKey !== key ? "" : currentDir === "asc" ? "▲" : "▼";

export const rateToneClass = (rate: number | null): "ok" | "warn" | "danger" =>
  rate === null || rate >= 95 ? "ok" : rate >= 80 ? "warn" : "danger";

export const formatRateValue = (rate: number | null): string =>
  rate === null || !Number.isFinite(rate) ? "—" : `${Math.max(0, Math.min(100, rate)).toFixed(1)}%`;

export function roleBadgeClass(role: string): string {
  const r = (role || "").trim().toLowerCase();
  return r === "owner" ? "mon-role-badge--owner" : r === "friend" ? "mon-role-badge--friend" : r === "agent" ? "mon-role-badge--agent" : "mon-role-badge--other";
}

export function describeMonitorErrorCode(code: string): string {
  const normalized = String(code || "").trim().toUpperCase();
  if (!normalized || normalized === "OK") return "解析正常";
  if (normalized === "UPSTREAM_UNAVAILABLE") return "上游服务暂时不可用或返回 5xx";
  if (normalized === "INTERNAL_ERROR") return "服务端内部异常，建议核查主服务日志";
  if (normalized === "UNAUTHORIZED") return "鉴权未通过或凭据已失效";
  if (normalized === "FORBIDDEN") return "访问被拒绝（缺少对应角色权限）";
  if (normalized === "CLIENT_CANCELED") return "调用方主动取消或连接提前断开";
  if (normalized === "BAD_REQUEST") return "请求参数格式无效";
  if (normalized === "UNSUPPORTED_PLATFORM") return "暂不支持该链接或站点域名";
  return describeUnifiedErrorCode(normalized, "zh-CN") || `错误码 ${normalized}`;
}

export function buildPatrolRowActionHint(entry: PatrolPlatformEntry): string {
  switch (entry.status) {
    case "PASS":
      return "";
    case "SAMPLE_STALE":
      return "样本内容可能已删除或设为私密，请更新 scripts/prod-smoke/samples.json 后复测。";
    case "WARN": {
      const code = String(entry.code || "").toUpperCase();
      if (code === "UPSTREAM_BLOCKED") {
        return "已知上游出口风控/拦截，主站可引导用户用 Chrome 官方扩展或自有代理复测。";
      }
      if (code === "RATE_LIMITED") {
        return "触发上游限流，保持低频巡检观察并在次轮确认恢复。";
      }
      return "存在已知限制或波动，关注连续失败次数与实时有效成功率变化。";
    }
    case "FAIL": {
      const code = String(entry.code || "").toUpperCase();
      if (code === "UPSTREAM_TIMEOUT") {
        return "上游响应超时，排查出口链路/DNS 或对照平台实时 P95 延迟。";
      }
      if (code === "UPSTREAM_BLOCKED") {
        return "核心链路遭上游拦截，核查对应平台传输栈、Cookie/Helper 状态或升级解析器。";
      }
      return `复测对应样本并核查服务端日志（${describeMonitorErrorCode(code)}）。`;
    }
    case "SKIP":
      return "本轮巡检未执行该平台，确认样本与巡检范围配置。";
  }
}

export function evaluateMonitorHealthAndAlerts(
  stats: StatsSnapshot | null,
  patrol: PatrolSnapshot | null = null,
): MonitorHealthSummary {
  if (!stats) {
    return { level: "empty", primaryNodeStatus: "unknown", shanghaiNodeStatus: "off", dualNodeDegraded: false, summaryText: "暂无监控快照", alerts: [] };
  }
  const alerts: MonitorAlertItem[] = [];
  const push = (
    code: string,
    severity: "warn" | "danger",
    title: string,
    detail: string,
    action?: string,
  ) => alerts.push(action ? { code, severity, title, detail, action } : { code, severity, title, detail });
  const shanghai = summarizeShanghaiNodeHealth(stats);
  const today = computeTodayVsYesterday(stats);

  const admissionById: Record<string, AdmissionPoolSnapshot | undefined> = {
    fast: stats.admission?.fast,
    resolve: stats.admission?.resolve,
    coalesce: stats.admission?.coalesce,
    slow: stats.admission?.slow,
    generic_slow: stats.admission?.generic_slow,
    owner: stats.admission?.owner,
  };
  const compartmentById: Record<string, YTDLPCompartmentPoolSnapshot | undefined> = {
    youtube: stats.ytdlp_pools?.youtube,
    social: stats.ytdlp_pools?.social,
    generic: stats.ytdlp_pools?.generic,
    youtube_ejs: stats.ytdlp_pools?.youtube_ejs,
  };

  const poolChecks = [
    ...buildConcurrencyPoolRows(stats).map((p) => {
      const adm = p.kind === "admission" ? admissionById[p.id] : undefined;
      return {
        prefix: "POOL",
        id: p.id,
        label: p.label,
        titleSuffix: "水位告急",
        active: p.active,
        limit: p.limit,
        queued: p.queued,
        queueLimit: p.queueLimit,
        timeout: adm?.timeout,
        full: adm?.full,
      };
    }),
    ...buildYtdlpCompartmentPoolRows(stats)
      .filter((c) => c.enabled)
      .map((c) => {
        const comp = compartmentById[c.id];
        return {
          prefix: "COMPARTMENT",
          id: c.id,
          label: c.label,
          titleSuffix: "拥塞",
          active: c.active,
          limit: c.limit,
          queued: c.queued,
          queueLimit: c.queueLimit as number | null,
          timeout: comp?.timeout,
          full: comp?.full,
        };
      }),
  ];
  for (const p of poolChecks) {
    const sev = classifyPoolQueueSeverity(p);
    if (sev.overallTone !== "normal") {
      const extraCounters = [
        safeNonNegInt(p.timeout) > 0 ? `超时 ${safeNonNegInt(p.timeout)}` : "",
        safeNonNegInt(p.full) > 0 ? `满载 ${safeNonNegInt(p.full)}` : "",
      ].filter(Boolean);
      const queueText = `排队 ${p.queued}${p.queueLimit !== null ? `/${p.queueLimit}` : ""}`;
      if (sev.liveTone === "normal" && sev.historicalPressure) {
        const liveLabel = p.active === 0 ? "当前空闲" : "当前水位正常";
        push(
          `${p.prefix}_${p.id.toUpperCase()}_HISTORY_WARN`,
          "warn",
          `${p.label} 曾发生超时/满载（${liveLabel}）`,
          `当前活跃 ${p.active}/${p.limit} (${sev.ratioPct}%)，${queueText}；本次启动累计 ${extraCounters.join(" / ")}`,
          "当前实时水位已回落正常；如需回溯历史突发拥塞，请对照小时请求分布与慢速平台 P95 延迟。",
        );
      } else {
        const extraText = extraCounters.length > 0 ? `；本次启动累计 ${extraCounters.join(" / ")}` : "";
        push(
          `${p.prefix}_${p.id.toUpperCase()}_${sev.overallTone.toUpperCase()}`,
          sev.overallTone,
          `${p.label} ${p.titleSuffix}`,
          `当前活跃 ${p.active}/${p.limit} (${sev.ratioPct}%)，${queueText}${extraText}`,
          "检查多 Key 调用分布与慢速平台 P95 延迟，确认是否存在突发并发或单平台阻塞。",
        );
      }
    }
  }

  const breakers = stats.circuit_breakers ?? [];
  const openBreakers = breakers.filter((b) => b.state === "open" || b.disabled_by_config);
  const halfOpenBreakers = breakers.filter((b) => b.state === "half_open" && !b.disabled_by_config);
  for (const b of openBreakers) {
    push(
      `BREAKER_OPEN_${b.platform.toUpperCase()}`,
      "danger",
      `${b.platform} 平台熔断保护中`,
      b.disabled_by_config ? "运维配置已禁用该平台" : `连续失败 ${b.consecutive_failures} 次`,
      b.disabled_by_config
        ? "确认运维开关配置是否为预期人工下线。"
        : "对照平台健康度表主要错误码与巡检矩阵，确认上游风控或网络超时原因。",
    );
  }
  for (const b of halfOpenBreakers) {
    push(
      `BREAKER_HALF_OPEN_${b.platform.toUpperCase()}`,
      "warn",
      `${b.platform} 平台半开探活`,
      `最近失败 ${b.consecutive_failures} 次`,
      "观察后续探测请求是否恢复为 closed，如持续跳回 open 需排查上游变更。",
    );
  }
  const gb = stats.generic_circuit_breaker;
  if (gb && (gb.state === "open" || gb.disabled_by_config || gb.state === "half_open")) {
    push(
      "GENERIC_BREAKER_DEGRADED",
      gb.state === "open" || gb.disabled_by_config ? "danger" : "warn",
      "长尾通用熔断器异常",
      gb.disabled_by_config ? "运维已禁用通用长尾解析" : `状态 ${gb.state}，连续失败 ${gb.consecutive_failures} 次`,
      "检查 yt-dlp 长尾舱拥塞与通用站点失败分布，必要时升级 yt-dlp 依赖。",
    );
  }

  const effRate = today.effectiveSuccessRate;
  if (effRate !== null && today.effectiveTotal >= 5 && effRate < 95) {
    push(
      effRate < 80 ? "EFFECTIVE_RATE_CRITICAL" : "EFFECTIVE_RATE_WARN",
      effRate < 80 ? "danger" : "warn",
      "今日有效成功率偏低",
      `有效成功率 ${effRate.toFixed(1)}%（有效样本 ${today.effectiveTotal}）`,
      "按「有效成功率」升序排列平台健康度表，优先定位失败集中的平台与错误码。",
    );
  }

  // Layer 2 anti-whitewash soft alert (strictly independent of unauthenticated UA synthetic_*):
  // Evaluate strictly against origin-reaching requests (excluding client 4xx, admission 429,
  // unconfigured/disabled, anti-SSRF, and 5s/10s negative-cache replays) so:
  //   1. Rapid retries hitting 10s CONTENT_UNAVAILABLE negative cache cannot false-alert;
  //   2. Negative-cache replays or 4xx/429 noise cannot dilute a genuine parser break below 80%.
  const dailyBuckets = Array.isArray(stats.daily) ? stats.daily : [];
  const todayBucket = dailyBuckets.length > 0 ? dailyBuckets[dailyBuckets.length - 1] : undefined;
  if (todayBucket?.by_platform && typeof todayBucket.by_platform === "object") {
    const sortedCorePlatforms = Object.entries(todayBucket.by_platform)
      .filter(([plat]) => CORE_PLATFORM_IDS.has(plat.trim().toLowerCase()))
      .sort(([a], [b]) => a.localeCompare(b));
    for (const [plat, pStats] of sortedCorePlatforms) {
      if (!pStats || typeof pStats !== "object") continue;

      // Tiered cold-parse latency regression soft alert (P50 median with >= 5
      // cold successes so isolated tail outliers do not cause alert noise).
      const coldOk = safeNonNegInt(pStats.cold_ok);
      const coldP50 = typeof pStats.cold_p50_ms === "number" && Number.isFinite(pStats.cold_p50_ms)
        ? Math.floor(pStats.cold_p50_ms)
        : null;
      const coldP95 = typeof pStats.cold_p95_ms === "number" && Number.isFinite(pStats.cold_p95_ms)
        ? Math.floor(pStats.cold_p95_ms)
        : null;
      if (coldOk >= 5 && coldP50 !== null) {
        const slo = evaluatePlatformColdLatencySlo({
          platform: plat,
          coldP50Ms: coldP50,
          coldP95Ms: coldP95,
        });
        if (coldP50 > slo.p50BudgetMs) {
          const label = formatStatsPlatformLabel(plat);
          const p95Part = coldP95 !== null ? `，P95 ${coldP95} ms` : "";
          push(
            `PLATFORM_COLD_LATENCY_SLO_WARN_${plat.toUpperCase()}`,
            "warn",
            `${label} 今日冷解析中位耗时超基线`,
            `今日 ${coldOk} 次冷解析成功中位耗时 P50 ${coldP50} ms${p95Part}（${slo.tierLabel}参考基线 P50 ≤ ${slo.p50BudgetMs} ms）`,
            "排查近期改动是否引入串行网络探测、上海校验 DNS 抖动或上游 RTT 劣化。",
          );
        }
      }

      const pTotal = safeNonNegInt(pStats.total);
      const pOk = safeNonNegInt(pStats.ok);
      // Fast-path skip: need at least 5 samples for zero-OK collapse, or >= 20
      // samples for mid-day / partial regression detection when pOk > 0.
      if (pTotal < 5 || (pOk > 0 && pTotal < 20)) continue;
      const byCode = pStats.by_code ?? {};

      let client4xx = 0;
      for (const [rawCode, rawCount] of Object.entries(byCode)) {
        const count = safeNonNegInt(rawCount);
        if (count <= 0) continue;
        if (EXCLUDED_NON_UPSTREAM_CODES.has(rawCode.trim().toUpperCase())) {
          client4xx += count;
        }
      }
      const serviceUnconfigured = safeNonNegInt(byCode.SERVICE_NOT_CONFIGURED);
      const rawRateLimited = safeNonNegInt(byCode.RATE_LIMITED);
      const admission429 = Math.min(rawRateLimited, safeNonNegInt(pStats.admission_rate_limited));

      let remBlocked = safeNonNegInt(byCode.UPSTREAM_BLOCKED);
      const takeBlocked = (raw: unknown): number => {
        const n = Math.min(remBlocked, safeNonNegInt(raw));
        remBlocked -= n;
        return n;
      };
      void takeBlocked(pStats.egress_restricted);
      void takeBlocked(pStats.egress_proxied_blocked);
      const cbBlocked = takeBlocked(pStats.content_boundary_blocked);
      const secBlocked = takeBlocked(pStats.security_rejected_blocked);
      const negCacheBlocked = takeBlocked(pStats.negative_cache_blocked);

      const rawUnavailable = safeNonNegInt(byCode.UPSTREAM_UNAVAILABLE);
      const platformDisabled = Math.min(rawUnavailable, safeNonNegInt(pStats.platform_disabled));
      const cbUnavailable = Math.min(
        Math.max(0, rawUnavailable - platformDisabled),
        safeNonNegInt(pStats.content_boundary_unavailable),
      );

      const rawContentUnavailable = safeNonNegInt(byCode.CONTENT_UNAVAILABLE);
      const negCacheUnavailable = Math.min(
        rawContentUnavailable,
        safeNonNegInt(pStats.negative_cache_unavailable),
      );
      const coldContentUnavailable = Math.max(0, rawContentUnavailable - negCacheUnavailable);
      const coldNoMedia = safeNonNegInt(byCode.NO_MEDIA);

      const nonOriginNoise =
        client4xx +
        admission429 +
        serviceUnconfigured +
        platformDisabled +
        secBlocked +
        negCacheBlocked +
        negCacheUnavailable;
      const originSampleTotal = Math.max(0, pTotal - nonOriginNoise);
      if (originSampleTotal < 5) continue;

      const coldBoundaryCount = Math.min(
        originSampleTotal,
        coldNoMedia + coldContentUnavailable + cbBlocked + cbUnavailable,
      );
      const ratio = coldBoundaryCount / originSampleTotal;
      const isZeroOkSpike = pOk === 0 && originSampleTotal >= 5 && ratio >= 0.8;
      // Mid-day / partial parser regression guard: even if earlier parses or
      // daily patrol succeeded (pOk > 0), >= 20 real origin samples with >= 60%
      // cold content-boundary responses must still surface a soft alert.
      const isMidDayOrPartialSpike = pOk > 0 && originSampleTotal >= 20 && ratio >= 0.6;
      if (isZeroOkSpike || isMidDayOrPartialSpike) {
        const label = formatStatsPlatformLabel(plat);
        const pct = Math.min(100, Math.round(ratio * 100));
        const detail = isZeroOkSpike
          ? `今日 ${originSampleTotal} 次回源解析 0 成功，内容/权限边界（无媒体/不可用/权限受限）占 ${coldBoundaryCount}/${originSampleTotal} (${pct}%)`
          : `今日 ${originSampleTotal} 次回源解析中成功 ${pOk} 次，内容/权限边界（无媒体/不可用/权限受限）异常升至 ${coldBoundaryCount}/${originSampleTotal} (${pct}%)`;
        push(
          `PLATFORM_CONTENT_BOUNDARY_SPIKE_${plat.toUpperCase()}`,
          "warn",
          `${label} 今日连续出现高比例内容边界响应`,
          detail,
          "核查该平台解析器字段结构是否发生上游变更导致误判 NO_MEDIA 或权限边界，并对照下方巡检矩阵复核黄金样本。",
        );
      }
    }
  }

  const ytHelper = stats.youtube_helper;
  if (ytHelper?.enabled && !ytHelper.disabled_by_config) {
    const consecutiveFailures = safeNonNegInt(ytHelper.consecutive_failures);
    const cooldownSkips = safeNonNegInt(ytHelper.cooldown_skips);
    const refreshOk = safeNonNegInt(ytHelper.refresh_successes);
    const refreshFail = safeNonNegInt(ytHelper.refresh_failures);
    if (ytHelper.in_cooldown) {
      push(
        "YOUTUBE_HELPER_COOLDOWN",
        "warn",
        "YouTube Helper 处于冷却退避状态",
        `连续刷新失败 ${consecutiveFailures} 次（累计冷却跳过 ${cooldownSkips} 次）`,
        "查看 YouTube Helper 遥测卡片确认 player 刷新状态，避免短时间高频重试触发上游风控。",
      );
    } else if (refreshFail >= 3 && (refreshOk === 0 || refreshFail >= refreshOk)) {
      push(
        "YOUTUBE_HELPER_REFRESH_DEGRADED",
        "warn",
        "YouTube Helper 播放器脚本刷新失败率偏高",
        `启动以来刷新成功 ${refreshOk} / 失败 ${refreshFail}（当前未处于冷却）`,
        "核查服务端出网与 Deno EJS 环境状态，确认 YouTube player 资产拉取是否受阻。",
      );
    }
  }

  if (stats.tiktok) {
    const tkVm = buildTikTokRiskViewModel(stats.tiktok);
    if (tkVm.alertSeverity === "danger") {
      push(
        "TIKTOK_WAF_BLOCKED",
        "danger",
        "TikTok 专用代理触发高频 WAF 拦截",
        `启动以来 Hydration 成功 ${tkVm.hydrationOk} / WAF 拦截 ${tkVm.wafBlocked}（成功率 ${tkVm.hydrationSuccessRateText}）`,
        "核查 TikTok 专用出口代理池健康与出口 IP 信誉，同时确认客户端 Chrome 扩展 Route C+ 兜底正常。",
      );
    } else if (tkVm.alertSeverity === "warn") {
      push(
        "TIKTOK_RISK_DEGRADED",
        "warn",
        "TikTok 链路存在风控或降级",
        `启动以来 WAF ${tkVm.wafBlocked} · 302 失败 ${tkVm.play302Failed} · 扩展收口失败 ${tkVm.finalizeFailed}`,
        "查看 TikTok 出口与风控遥测卡片区分服务端直连与 Route C+ 收口状态。",
      );
    }
  }

  let primaryNodeStatus: PrimaryNodeStatus = "online";
  if ((breakers.length > 0 && openBreakers.length === breakers.length) || (effRate !== null && today.effectiveTotal >= 5 && effRate < 50)) {
    primaryNodeStatus = "offline";
  } else if (openBreakers.length > 0 || halfOpenBreakers.length > 0 || gb?.state === "open" || (effRate !== null && today.effectiveTotal >= 5 && effRate < 95)) {
    primaryNodeStatus = "degraded";
  }

  if (shanghai.status === "offline") {
    push(
      "SHANGHAI_NODE_OFFLINE",
      "danger",
      "上海出口节点全部离线",
      shanghai.summaryText,
      "检查上海节点 shanghai-resolver 服务与长轮询网络连通性，抖音/B 站当前已自动回退主节点。",
    );
  } else if (shanghai.status === "degraded") {
    push(
      "SHANGHAI_NODE_DEGRADED",
      "warn",
      shanghai.queuedTasks > 0 ? "上海出口节点排队拥塞" : "上海出口启动以来回退率偏高",
      shanghai.summaryText,
      "查看上海出口遥测卡片中的回退原因分布（队列超时/执行超时/上游空包）逐项定位。",
    );
  } else if (shanghai.hasHistoricalQueueTimeouts) {
    const shLiveLabel = shanghai.pendingTasks === 0 ? "当前在线空闲" : "当前在线正常";
    push(
      "SHANGHAI_QUEUE_TIMEOUT_HISTORY",
      "warn",
      `上海出口曾发生队列超时（${shLiveLabel}）`,
      shanghai.summaryText,
      "当前节点已恢复正常无排队；如需回溯历史原因，请查看下方上海出口细分遥测的回退原因分布。",
    );
  }
  if (shanghai.mode === "pull" && shanghai.versionDriftKind === "split") {
    const versionsSummary = shanghai.workerVersions
      .map((v) => `${v.displayVersion} (${v.connectedNodes} 节点)`)
      .join("、");
    const unknownNodes = shanghai.workerVersions
      .filter((v) => v.alignment === "unknown")
      .reduce((acc, v) => acc + v.connectedNodes, 0);
    const unknownSuffix =
      unknownNodes > 0 ? `（其中 ${unknownNodes} 个节点未上报版本 unknown）` : "";
    push(
      "SHANGHAI_VERSION_SPLIT",
      "warn",
      "上海出口多节点版本分裂",
      `当前在线上海节点并存多个构建版本：${versionsSummary}${unknownSuffix}`,
      "将所有上海节点 shanghai-resolver 同步升级至同一正式发行版本，避免多节点行为不一致。",
    );
  } else if (shanghai.mode === "pull" && shanghai.versionDriftKind === "unknown") {
    const unknownNodes = shanghai.workerVersions
      .filter((v) => v.alignment === "unknown")
      .reduce((acc, v) => acc + v.connectedNodes, 0);
    push(
      "SHANGHAI_VERSION_UNKNOWN",
      "warn",
      "存在未上报构建版本的上海节点",
      `共 ${unknownNodes} 个在线上海节点上报版本为 unknown（可能为旧版二进制或构建元数据缺失）`,
      "核查上海节点 shanghai-resolver 发行版与启动参数，升级至支持版本上报的正式发行二进制。",
    );
  }

  if (patrol && patrol.enabled) {
    if (!patrol.available && patrol.load_error) {
      push(
        "PATROL_LOAD_ERROR",
        "warn",
        "平台巡检快照校验失败",
        `服务端读取巡检快照返回 ${patrol.load_error}`,
        "检查宿主机快照文件权限（0640）与 JSON 完整性，重新执行单轮 patrol.py 原子写入。",
      );
    } else if (patrol.available) {
      if (patrol.stale) {
        push(
          "PATROL_STALE",
          "warn",
          "平台巡检快照已超过 48 小时未更新",
          `最近生成时间 ${patrol.generated_at_utc || "未知"}`,
          "检查宿主机 dokitool-patrol.timer 定时任务日志，必要时手动触发一次单轮巡检。",
        );
      }
      if (patrol.summary.fail > 0) {
        const failedIds = patrol.platforms
          .filter((p) => p.status === "FAIL")
          .map((p) => p.id)
          .slice(0, 5)
          .join("、");
        push(
          "PATROL_PLATFORM_FAIL",
          "danger",
          `巡检矩阵发现 ${patrol.summary.fail} 个平台失败`,
          failedIds ? `涉及平台：${failedIds}` : "请查看下方平台巡检矩阵详情",
          "在巡检矩阵切换「异常/受限」筛选，核对 HTTP/错误码并对样本链接执行复测。",
        );
      }
      if (patrol.summary.sample_stale > 0) {
        const staleIds = patrol.platforms
          .filter((p) => p.status === "SAMPLE_STALE")
          .map((p) => p.id)
          .slice(0, 5)
          .join("、");
        push(
          "PATROL_SAMPLE_STALE",
          "warn",
          `巡检样本有 ${patrol.summary.sample_stale} 个平台失效`,
          staleIds ? `涉及平台：${staleIds}` : "部分巡检样本链接已无法访问",
          "样本视频可能被删除或设为私密，请更新 scripts/prod-smoke/samples.json 中的公开样本。",
        );
      }
    }
  }

  const dualNodeDegraded = shanghai.status === "offline" && primaryNodeStatus !== "online";
  if (dualNodeDegraded) {
    alerts.unshift({
      code: "DUAL_NODE_DEGRADED",
      severity: "danger",
      title: "上海 / 主节点双节点同时异常",
      detail: `上海节点离线且主节点状态为 ${primaryNodeStatus}`,
      action: "优先恢复东京主节点出网与解析服务，再排查上海拉取节点连接状态。",
    });
  }

  const dangerCount = alerts.filter((a) => a.severity === "danger").length;
  const level: MonitorOverallHealthLevel = dangerCount > 0 ? "critical" : alerts.length > 0 ? "degraded" : "healthy";
  const summaryText = dualNodeDegraded
    ? "严重降级：上海与主节点同时异常"
    : level === "critical" ? `发现 ${dangerCount} 项高危告警`
      : level === "degraded" ? `发现 ${alerts.length} 项预警` : "全部节点与并发池运行健康";

  return { level, primaryNodeStatus, shanghaiNodeStatus: shanghai.status, dualNodeDegraded, summaryText, alerts };
}

export type TelemetryTone = "ok" | "warn" | "danger" | "muted";

export interface TikTokRiskViewModel {
  proxyConfigured: boolean;
  isKnownEgressRestricted: boolean;
  alertSeverity: "none" | "warn" | "danger";
  transportMode: string;
  transportLabel: string;
  transportTone: TelemetryTone;
  statusLabel: string;
  statusTone: TelemetryTone;
  hydrationOk: number;
  wafBlocked: number;
  contentNotFound: number;
  hydrationTotal: number;
  hydrationSuccessRateText: string;
  hydrationRateTone: TelemetryTone;
  wafTone: TelemetryTone;
  play302Ok: number;
  play302Failed: number;
  play302Total: number;
  play302SuccessRateText: string;
  play302RateTone: TelemetryTone;
  play302FailTone: TelemetryTone;
  hasFinalizeTelemetry: boolean;
  finalizeOk: number;
  finalizeFailed: number;
  finalizeTotal: number;
  finalizeSuccessRateText: string;
  finalizeRateTone: TelemetryTone;
  finalizeFailTone: TelemetryTone;
}

export function buildTikTokRiskViewModel(
  tiktok: TikTokRiskStatsSnapshot,
): TikTokRiskViewModel {
  const proxyConfigured = Boolean(tiktok.proxy_configured);
  const isKnownEgressRestricted = !proxyConfigured;
  const rawMode =
    typeof tiktok.transport_mode === "string" ? tiktok.transport_mode.trim() : "";
  const transportMode = rawMode || "standard";
  const isBrowserTransport = transportMode !== "standard";
  const transportTone: TelemetryTone = isBrowserTransport ? "ok" : "muted";
  const transportLabel = `传输栈：${transportMode}`;

  const hydrationOk = safeNonNegInt(tiktok.hydration_ok);
  const wafBlocked = safeNonNegInt(tiktok.waf_blocked);
  const contentNotFound = safeNonNegInt(tiktok.content_not_found);
  const hydrationTotal = hydrationOk + wafBlocked + contentNotFound;
  const hydrationSuccessRateText = formatPercent(hydrationOk, hydrationTotal, 1);

  const play302Ok = safeNonNegInt(tiktok.play_302_ok);
  const play302Failed = safeNonNegInt(tiktok.play_302_failed);
  const play302Total = play302Ok + play302Failed;
  const play302SuccessRateText = formatPercent(play302Ok, play302Total, 1);

  const hasFinalizeTelemetry =
    Number.isFinite(tiktok.finalize_ok) ||
    Number.isFinite(tiktok.finalize_failed);
  const finalizeOk = safeNonNegInt(tiktok.finalize_ok);
  const finalizeFailed = safeNonNegInt(tiktok.finalize_failed);
  const finalizeTotal = finalizeOk + finalizeFailed;
  const finalizeSuccessRateText = formatPercent(finalizeOk, finalizeTotal, 1);

  const finalizeDegraded =
    ((hydrationTotal === 0 && play302Total === 0 && finalizeFailed > 0) ||
      finalizeFailed >= 3) &&
    (finalizeOk === 0 || finalizeFailed >= finalizeOk);
  const play302Degraded = proxyConfigured
    ? play302Failed > 0 && play302Ok === 0
    : play302Failed >= 3 && play302Ok === 0;

  let statusLabel = "运行正常";
  let statusTone: TelemetryTone = "ok";
  let alertSeverity: "none" | "warn" | "danger" = "none";

  if (hydrationTotal === 0 && play302Total === 0 && finalizeTotal === 0) {
    statusLabel = proxyConfigured ? "代理就绪（待流量）" : "直连待命";
    statusTone = "muted";
  } else if (proxyConfigured) {
    if (wafBlocked >= 3 && (hydrationOk === 0 || wafBlocked >= hydrationOk)) {
      statusLabel = "代理 WAF 高频拦截";
      statusTone = "danger";
      alertSeverity = "danger";
    } else if (wafBlocked > 0 || play302Degraded || finalizeDegraded) {
      statusLabel = "存在风控/降级";
      statusTone = "warn";
      alertSeverity = "warn";
    } else if (hydrationTotal === 0 && play302Total === 0 && finalizeOk > 0) {
      statusLabel = "扩展协作正常";
      statusTone = "ok";
    }
  } else {
    // Server has no dedicated TikTok egress proxy: datacenter direct WAF hits are
    // an expected egress boundary (handled via Chrome extension Route C+) and must
    // never flood the top health bar with false critical alarms on 1 patrol probe.
    if (finalizeDegraded || play302Degraded) {
      statusLabel = "存在风控/降级";
      statusTone = "warn";
      alertSeverity = "warn";
    } else if (finalizeOk > 0) {
      statusLabel = wafBlocked > 0 ? "直连受限 · 扩展协作正常" : "扩展协作正常";
      statusTone = "ok";
    } else if (wafBlocked > 0) {
      statusLabel = "直连出口受限（未配代理）";
      statusTone = "muted";
    }
  }

  const wafTone: TelemetryTone =
    wafBlocked <= 0
      ? "muted"
      : !proxyConfigured
        ? "muted"
        : wafBlocked >= 3 && (hydrationOk === 0 || wafBlocked >= hydrationOk)
          ? "danger"
          : "warn";
  const play302FailTone: TelemetryTone =
    play302Failed <= 0 ? "muted" : play302Ok === 0 ? "danger" : "warn";
  const finalizeFailTone: TelemetryTone =
    finalizeFailed <= 0 ? "muted" : finalizeOk === 0 ? "danger" : "warn";

  const hydrationRateTone: TelemetryTone =
    hydrationTotal === 0
      ? "muted"
      : hydrationOk / hydrationTotal >= 0.9
        ? "ok"
        : !proxyConfigured
          ? "muted"
          : hydrationOk / hydrationTotal >= 0.6
            ? "warn"
            : "danger";
  const play302RateTone: TelemetryTone =
    play302Total === 0
      ? "muted"
      : play302Ok / play302Total >= 0.9
        ? "ok"
        : play302Ok / play302Total >= 0.6
          ? "warn"
          : "danger";
  const finalizeRateTone: TelemetryTone =
    finalizeTotal === 0
      ? "muted"
      : finalizeOk / finalizeTotal >= 0.9
        ? "ok"
        : finalizeOk / finalizeTotal >= 0.6
          ? "warn"
          : "danger";

  return {
    proxyConfigured,
    isKnownEgressRestricted,
    alertSeverity,
    transportMode,
    transportLabel,
    transportTone,
    statusLabel,
    statusTone,
    hydrationOk,
    wafBlocked,
    contentNotFound,
    hydrationTotal,
    hydrationSuccessRateText,
    hydrationRateTone,
    wafTone,
    play302Ok,
    play302Failed,
    play302Total,
    play302SuccessRateText,
    play302RateTone,
    play302FailTone,
    hasFinalizeTelemetry,
    finalizeOk,
    finalizeFailed,
    finalizeTotal,
    finalizeSuccessRateText,
    finalizeRateTone,
    finalizeFailTone,
  };
}

export type ShanghaiTelemetryScope = "total" | "douyin" | "bilibili" | "anonymous" | "owner";

export const SHANGHAI_TELEMETRY_SCOPES: ReadonlyArray<{
  key: ShanghaiTelemetryScope;
  label: string;
}> = [
  { key: "total", label: "汇总" },
  { key: "douyin", label: "抖音" },
  { key: "bilibili", label: "B 站" },
  { key: "anonymous", label: "匿名" },
  { key: "owner", label: "鉴权" },
];

export interface ShanghaiFallbackReasonRow {
  key: keyof ShanghaiFallbackReasons;
  label: string;
  count: number;
}

export interface ShanghaiStageLatencyRow {
  key: keyof ShanghaiStageLatency;
  label: string;
  count: number;
  avgMs: number | null;
  maxMs: number;
  avgText: string;
  maxText: string;
}

export interface ShanghaiTelemetryViewModel {
  scope: ShanghaiTelemetryScope;
  hasDetailedTelemetry: boolean;
  hits: number;
  fallbacks: number;
  canceled: number;
  totalDispatched: number;
  hitRateText: string;
  hitRatioPct: number | null;
  fallbackRateText: string;
  fallbackReasons: ShanghaiFallbackReasonRow[];
  stageLatencies: ShanghaiStageLatencyRow[];
  dnsCacheHits: number;
  dnsCacheMisses: number;
  dnsTotalLookups: number;
  dnsHitRateText: string;
  dnsHitRatioPct: number | null;
  dnsHostTimeouts: number;
  dnsHostErrors: number;
  dnsNonPublicRejected: number;
  workerVersions: ShanghaiWorkerVersionRow[];
  hasVersionDrift: boolean;
  hasPrimaryVersionDelta: boolean;
  versionDriftKind: ShanghaiVersionDriftKind;
  hasVersionMismatch: boolean;
}

const SHANGHAI_REASON_META: ReadonlyArray<{
  key: keyof ShanghaiFallbackReasons;
  label: string;
}> = [
  { key: "offline", label: "节点离线" },
  { key: "queue_timeout", label: "队列等待超时" },
  { key: "worker_timeout", label: "节点执行超时" },
  { key: "upstream_empty", label: "上游返回空/异常" },
  { key: "dns_timeout", label: "校验 DNS 超时" },
  { key: "validation_failed", label: "回包校验失败" },
  { key: "quality_mismatch", label: "画质不达标回退" },
];

const SHANGHAI_STAGE_META: ReadonlyArray<{
  key: keyof ShanghaiStageLatency;
  label: string;
}> = [
  { key: "remote_wait", label: "远程节点等待" },
  { key: "validate", label: "结果安全校验" },
  { key: "dns_lookup", label: "校验 DNS 解析" },
  { key: "total", label: "端到端总耗时" },
];

export function buildShanghaiTelemetryViewModel(
  shanghai: ShanghaiStatsSnapshot | null | undefined,
  scope: ShanghaiTelemetryScope = "total",
  primaryVersion?: string | null,
): ShanghaiTelemetryViewModel {
  const bucket: ShanghaiChannelStats | undefined =
    scope === "douyin"
      ? shanghai?.by_platform?.douyin
      : scope === "bilibili"
        ? shanghai?.by_platform?.bilibili
        : scope === "anonymous"
          ? shanghai?.by_channel?.anonymous
          : scope === "owner"
            ? shanghai?.by_channel?.owner
            : shanghai?.total;

  const reasons = bucket?.fallback_reasons;
  const stages = bucket?.stage_latency_ms;
  const hasDetailedTelemetry = Boolean(
    reasons ||
      stages ||
      typeof bucket?.dns_cache_hits === "number" ||
      typeof bucket?.dns_cache_misses === "number",
  );

  const fallbackReasons: ShanghaiFallbackReasonRow[] = SHANGHAI_REASON_META.map(
    ({ key, label }) => ({
      key,
      label,
      count: safeNonNegInt(reasons?.[key]),
    }),
  );

  const stageLatencies: ShanghaiStageLatencyRow[] = SHANGHAI_STAGE_META.map(
    ({ key, label }) => {
      const t = stages?.[key];
      const count = safeNonNegInt(t?.count);
      const sumMs = safeNonNegInt(t?.sum_ms);
      const maxMs = safeNonNegInt(t?.max_ms);
      const avgMs = count > 0 ? Math.round(sumMs / count) : null;
      return {
        key,
        label,
        count,
        avgMs,
        maxMs,
        avgText: avgMs !== null ? `${avgMs} ms` : "—",
        maxText: count > 0 ? `${maxMs} ms` : "—",
      };
    },
  );

  const dnsCacheHits = safeNonNegInt(bucket?.dns_cache_hits);
  const dnsCacheMisses = safeNonNegInt(bucket?.dns_cache_misses);
  const dnsTotalLookups = dnsCacheHits + dnsCacheMisses;
  const dnsHitRateText = formatPercent(dnsCacheHits, dnsTotalLookups, 1);
  const dnsHitRatioPct =
    dnsTotalLookups > 0
      ? Math.max(0, Math.min(100, Math.round((dnsCacheHits / dnsTotalLookups) * 100)))
      : null;
  const {
    rows: workerVersions,
    hasVersionDrift,
    hasPrimaryVersionDelta,
    versionDriftKind,
  } = buildShanghaiWorkerVersionRows(shanghai, primaryVersion);

  const hits = safeNonNegInt(bucket?.hits);
  const fallbacks = safeNonNegInt(bucket?.fallbacks);
  const canceled = safeNonNegInt(bucket?.canceled);
  const totalDispatched = hits + fallbacks;
  const hitRateText = formatPercent(hits, totalDispatched, 1);
  const hitRatioPct =
    totalDispatched > 0
      ? Math.max(0, Math.min(100, Math.round((hits / totalDispatched) * 100)))
      : null;
  const fallbackRateText = formatPercent(fallbacks, totalDispatched, 1);

  return {
    scope,
    hasDetailedTelemetry,
    hits,
    fallbacks,
    canceled,
    totalDispatched,
    hitRateText,
    hitRatioPct,
    fallbackRateText,
    fallbackReasons,
    stageLatencies,
    dnsCacheHits,
    dnsCacheMisses,
    dnsTotalLookups,
    dnsHitRateText,
    dnsHitRatioPct,
    dnsHostTimeouts: safeNonNegInt(bucket?.dns_host_timeouts),
    dnsHostErrors: safeNonNegInt(bucket?.dns_host_errors),
    dnsNonPublicRejected: safeNonNegInt(bucket?.dns_non_public_rejected),
    workerVersions,
    hasVersionDrift,
    hasPrimaryVersionDelta,
    versionDriftKind,
    hasVersionMismatch: hasVersionDrift,
  };
}

const FAILURE_ATTRIBUTION_META: ReadonlyArray<{
  key: keyof RequestFailureAttribution;
  label: string;
  tone: "danger" | "warn" | "muted";
}> = [
  { key: "upstream_failure", label: "真实上游/解析故障", tone: "danger" },
  { key: "upstream_429", label: "上游限流 (429)", tone: "danger" },
  { key: "circuit_open", label: "熔断器快失败", tone: "warn" },
  { key: "admission_429", label: "准入限流 (429)", tone: "warn" },
  { key: "platform_disabled", label: "运维禁用平台", tone: "warn" },
  { key: "service_unconfigured", label: "节点未启用能力", tone: "muted" },
  { key: "content_boundary", label: "内容/权限边界", tone: "muted" },
  { key: "negative_cache_hit", label: "负缓存防穿透", tone: "muted" },
  { key: "security_rejected", label: "反 SSRF 安全拦截", tone: "muted" },
  { key: "client_4xx", label: "调用方 4xx", tone: "muted" },
];

const ADMISSION_REJECTION_META: ReadonlyArray<{
  key: keyof AdmissionRejectionsSnapshot;
  label: string;
}> = [
  { key: "client_rate_limit", label: "单 IP 令牌桶" },
  { key: "client_concurrency", label: "单 IP 并发上限" },
  { key: "global_rate_limit", label: "全局令牌桶" },
  { key: "platform_rate_limit", label: "单平台公平限速" },
  { key: "platform_concurrency", label: "单平台并发舱壁" },
  { key: "queue_full", label: "排队队列已满" },
  { key: "queue_timeout", label: "排队等待超时" },
  { key: "coalesce_waiters_full", label: "热点单飞候等满额" },
  { key: "coalesce_global_limit", label: "单飞池全局上限" },
  { key: "finalize_body_gate", label: "Finalize 读体闸门" },
  { key: "auth_key_limit", label: "API Key 配额/并发" },
  { key: "auth_failure_throttle", label: "鉴权失败退避" },
  { key: "client_table_full", label: "IP 活跃表满额" },
];

export function buildTrafficStratificationViewModel(
  stats: StatsSnapshot | null,
): TrafficStratificationViewModel {
  const req = stats?.requests;
  const byOutcome = req?.by_traffic_source_outcome;
  const bySrc = req?.by_traffic_source;
  const byRole = req?.by_role;
  const failAttr = req?.failure_attribution;
  const rej = stats?.admission?.rejections;

  const hasStratification = Boolean(byOutcome || bySrc || byRole || failAttr || rej);

  const makeSource = (
    key: "organic" | "patrol" | "smoke",
    label: string,
  ): TrafficSourceOutcomeRow => {
    const o = byOutcome?.[key];
    const total = o ? safeNonNegInt(o.total) : safeNonNegInt(bySrc?.[key]);
    const ok = safeNonNegInt(o?.ok);
    const failed = safeNonNegInt(o?.failed);
    const rateLimited = safeNonNegInt(o?.rate_limited);
    return {
      key,
      label,
      total,
      ok,
      failed,
      rateLimited,
      successRateText: o ? formatPercent(ok, total, 1) : "—",
      rateLimitedPctText: o ? formatPercent(rateLimited, total, 1) : "—",
    };
  };

  const sources: TrafficSourceOutcomeRow[] = [
    makeSource("organic", "真实交互 / 外部 (organic)"),
    makeSource("patrol", "自动巡检 (patrol)"),
    makeSource("smoke", "冒烟验证 (smoke)"),
  ];

  const roles: RoleTrafficRow[] = [
    { key: "anonymous", label: "匿名访客", count: safeNonNegInt(byRole?.anonymous ?? req?.by_channel?.anonymous) },
    { key: "owner", label: "Owner", count: safeNonNegInt(byRole?.owner) },
    { key: "agent", label: "Agent", count: safeNonNegInt(byRole?.agent) },
    { key: "friend", label: "Friend", count: safeNonNegInt(byRole?.friend) },
  ];

  const failureAttribution: FailureAttributionRow[] = FAILURE_ATTRIBUTION_META.map(
    ({ key, label, tone }) => ({
      key,
      label,
      count: safeNonNegInt(failAttr?.[key]),
      tone,
    }),
  );
  const totalAttributedFailures = failureAttribution.reduce((sum, item) => sum + item.count, 0);

  const admissionRejections: AdmissionRejectionRow[] = ADMISSION_REJECTION_META.map(
    ({ key, label }) => ({
      key,
      label,
      count: safeNonNegInt(rej?.[key]),
    }),
  ).sort((a, b) => b.count - a.count);
  const totalAdmissionRejections = admissionRejections.reduce((sum, item) => sum + item.count, 0);

  return {
    hasStratification,
    sources,
    roles,
    failureAttribution,
    totalAttributedFailures,
    admissionRejections,
    totalAdmissionRejections,
  };
}
