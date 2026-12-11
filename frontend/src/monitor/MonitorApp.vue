<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import {
  applyMonitorTheme,
  clearStoredOwnerToken,
  copyTextToClipboard,
  fetchSameOriginOwnerFeedback,
  fetchSameOriginOwnerFeedbackScreenshot,
  fetchSameOriginOwnerPatrol,
  fetchSameOriginOwnerStats,
  getNextMonitorTheme,
  readMonitorAutoRefresh,
  readMonitorTheme,
  readStoredOwnerToken,
  saveOwnerToken,
  stripUrlQueryAndHash,
  validateOwnerBearerToken,
  writeMonitorAutoRefresh,
  writeMonitorTheme,
  type MonitorThemeMode,
  type OwnerTokenSource,
} from "./monitorStorage";
import {
  formatBytesCompact,
  formatPercent,
  type PlatformChannelFilter,
  type PlatformHealthRange,
  type PlatformTrafficView,
  type StatsSnapshot,
} from "./statsTypes";
import {
  buildConcurrencyPoolRows,
  buildMonitorDailyChartView,
  buildMonitorHourlyChartView,
  buildMonitorKpiViewModel,
  buildRuntimeSwitchRows,
  buildSortedPlatformHealthRows,
  buildTrafficStratificationViewModel,
  buildYtdlpCompartmentPoolRows,
  computeNextPlatformSort,
  describeMonitorErrorCode,
  evaluateMonitorHealthAndAlerts,
  evaluatePlatformColdLatencySlo,
  formatExclusionBreakdownTooltip,
  formatRateValue,
  getPlatformSortIndicator,
  HEALTH_RANGE_OPTIONS,
  PLATFORM_CHANNEL_OPTIONS,
  PLATFORM_TRAFFIC_VIEW_OPTIONS,
  rateToneClass,
  roleBadgeClass,
  type PlatformSortKey,
} from "./monitorViewModel";
import FeedbackInboxCard from "./components/FeedbackInboxCard.vue";
import PlatformPatrolCard from "./components/PlatformPatrolCard.vue";
import ProtectionPolicySection from "./components/ProtectionPolicySection.vue";
import ShanghaiTelemetryCard from "./components/ShanghaiTelemetryCard.vue";
import TikTokRiskCard from "./components/TikTokRiskCard.vue";
import YouTubeHelperCard from "./components/YouTubeHelperCard.vue";
import type { FeedbackInboxSnapshot } from "./feedbackTypes";
import {
  formatPatrolStatusBadge,
  formatPatrolTimestamp,
  type PatrolPlatformEntry,
  type PatrolSnapshot,
} from "./patrolTypes";

const AUTO_REFRESH_INTERVAL_MS = 30_000;

// ============================================================================
// Core Auth, Theme & Snapshot State
// ============================================================================

const currentTheme = ref<MonitorThemeMode>(readMonitorTheme());
const stats = ref<StatsSnapshot | null>(null);
const lastFetchedAt = ref<number | null>(null);
const initialLoading = ref<boolean>(false);
const refreshing = ref<boolean>(false);
const staleError = ref<string>("");

// Continuous platform capability patrol state (independent from /api/stats)
const patrol = ref<PatrolSnapshot | null>(null);
const patrolLoading = ref<boolean>(false);
const patrolUnsupported = ref<boolean>(false);
const patrolError = ref<string>("");
let patrolGeneration = 0;

// Read-only Owner feedback inbox state (independent from /api/stats)
const feedbackInbox = ref<FeedbackInboxSnapshot | null>(null);
const feedbackLoading = ref<boolean>(false);
const feedbackUnsupported = ref<boolean>(false);
const feedbackError = ref<string>("");
const feedbackScreenshotUrls = ref<Record<string, string>>({});
const feedbackScreenshotLoading = ref<Record<string, boolean>>({});
const feedbackScreenshotErrors = ref<Record<string, string>>({});
let feedbackGeneration = 0;
let feedbackSessionGeneration = 0;

// Owner unlock form state (never persisted until 200 OK)
let activeToken = "";
const tokenSource = ref<OwnerTokenSource>(null);
const tokenInput = ref<string>("");
const showToken = ref<boolean>(false);
const rememberDevice = ref<boolean>(false);
const submitting = ref<boolean>(false);
const authError = ref<string>("");

// Auto-refresh (optional 30s toggle, persisted in localStorage, pauses on hidden tab & refreshes on return)
const autoRefreshEnabled = ref<boolean>(false);
const pausedByVisibility = ref<boolean>(false);
let autoRefreshTimer: ReturnType<typeof setInterval> | null = null;
let fetchGeneration = 0;

// Version copy feedback state
const copiedVersionSource = ref<"kpi" | "matrix" | null>(null);
let copiedVersionTimer: ReturnType<typeof setTimeout> | null = null;

// Chart state
const dailyChartDays = ref<7 | 30>(7);
const hoveredDailyIndex = ref<number | null>(null);
const hoveredHourlyIndex = ref<number | null>(null);

// Platform Health table state
const healthRange = ref<PlatformHealthRange>("today");
const healthChannelFilter = ref<PlatformChannelFilter>("all");
const healthTrafficView = ref<PlatformTrafficView>("all");
const sortKey = ref<PlatformSortKey>("total");
const sortDir = ref<"asc" | "desc">("desc");

// ============================================================================
// Derived Metrics & Pure View Models (delegated to monitorViewModel.ts)
// ============================================================================

const currentOrigin = computed<string>(() =>
  typeof window !== "undefined" &&
  window.location?.origin &&
  window.location.origin !== "null"
    ? window.location.origin
    : "同源站点",
);

const kpiVm = computed(() =>
  buildMonitorKpiViewModel(stats.value, lastFetchedAt.value, tokenSource.value, currentTheme.value),
);
const todaySummary = computed(() => kpiVm.value.todaySummary);
const runtimeSwitches = computed(() => buildRuntimeSwitchRows(stats.value));
const concurrencyPools = computed(() => buildConcurrencyPoolRows(stats.value));
const ytdlpCompartmentPools = computed(() => buildYtdlpCompartmentPoolRows(stats.value));
const dailyChartVm = computed(() =>
  buildMonitorDailyChartView(stats.value, dailyChartDays.value, hoveredDailyIndex.value),
);
const dailyChart = computed(() => dailyChartVm.value.chart);
const dailyRatePoints = computed(() => dailyChartVm.value.ratePoints);
const activeDailyPoint = computed(() => dailyChartVm.value.activePoint);
const hourlyChartVm = computed(() =>
  buildMonitorHourlyChartView(stats.value, hoveredHourlyIndex.value),
);
const hourlyChart = computed(() => hourlyChartVm.value.chart);
const activeHourlyPoint = computed(() => hourlyChartVm.value.activePoint);
const platformHealthRows = computed(() =>
  buildSortedPlatformHealthRows(
    stats.value,
    healthRange.value,
    sortKey.value,
    sortDir.value,
    healthRange.value === "since_start" ? healthChannelFilter.value : "all",
    healthRange.value === "since_start" ? "all" : healthTrafficView.value,
  ),
);
const trafficStratification = computed(() =>
  buildTrafficStratificationViewModel(stats.value),
);
const healthSummary = computed(() =>
  evaluateMonitorHealthAndAlerts(stats.value, patrol.value),
);
const patrolByPlatform = computed(() => {
  const map = new Map<string, PatrolPlatformEntry>();
  if (patrol.value?.available) {
    for (const entry of patrol.value.platforms) {
      map.set(entry.id, entry);
    }
  }
  return map;
});
const apiKeyRows = computed(() => stats.value?.api_keys ?? []);
const showShanghaiTelemetryCard = computed(() => {
  const sh = stats.value?.shanghai;
  if (!sh) return false;
  return Boolean(
    sh.enabled ||
      (sh.mode && sh.mode !== "off") ||
      (sh.total?.hits ?? 0) > 0 ||
      (sh.total?.fallbacks ?? 0) > 0,
  );
});

// ============================================================================
// Auth Unlock, Lock & Refresh State Machine
// ============================================================================

function clearCopiedVersionTimer() {
  if (copiedVersionTimer !== null) {
    clearTimeout(copiedVersionTimer);
    copiedVersionTimer = null;
  }
}

async function handleCopyVersion(source: "kpi" | "matrix") {
  const full = kpiVm.value.versionInfo.full;
  if (!full) return;
  const copied = await copyTextToClipboard(full);
  if (!copied) return;
  clearCopiedVersionTimer();
  copiedVersionSource.value = source;
  copiedVersionTimer = setTimeout(() => {
    copiedVersionSource.value = null;
    copiedVersionTimer = null;
  }, 1800);
  (copiedVersionTimer as { unref?: () => void })?.unref?.();
}

function clearAutoRefreshTimer() {
  if (autoRefreshTimer !== null) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
}

function lockDashboard(reasonError = "") {
  fetchGeneration += 1;
  patrolGeneration += 1;
  feedbackGeneration += 1;
  feedbackSessionGeneration += 1;
  clearAutoRefreshTimer();
  clearCopiedVersionTimer();
  clearStoredOwnerToken();
  copiedVersionSource.value = null;
  autoRefreshEnabled.value = false;
  pausedByVisibility.value = false;
  activeToken = "";
  tokenSource.value = null;
  tokenInput.value = "";
  showToken.value = false;
  rememberDevice.value = false;
  stats.value = null;
  patrol.value = null;
  patrolLoading.value = false;
  patrolUnsupported.value = false;
  patrolError.value = "";
  feedbackInbox.value = null;
  feedbackLoading.value = false;
  feedbackUnsupported.value = false;
  feedbackError.value = "";
  feedbackScreenshotUrls.value = {};
  feedbackScreenshotLoading.value = {};
  feedbackScreenshotErrors.value = {};
  lastFetchedAt.value = null;
  staleError.value = "";
  authError.value = reasonError;
  initialLoading.value = false;
  refreshing.value = false;
  submitting.value = false;
}

async function refreshFeedback() {
  if (!activeToken) return;
  const myGen = ++feedbackGeneration;
  const mySessionGen = feedbackSessionGeneration;
  feedbackLoading.value = true;
  try {
    const res = await fetchSameOriginOwnerFeedback(activeToken);
    if (myGen !== feedbackGeneration || mySessionGen !== feedbackSessionGeneration) return;
    if (res.ok) {
      feedbackInbox.value = res.inbox;
      const activeIds = new Set(res.inbox.items.map((item) => item.id));
      const nextUrls: Record<string, string> = {};
      for (const [id, url] of Object.entries(feedbackScreenshotUrls.value)) {
        if (activeIds.has(id)) nextUrls[id] = url;
      }
      feedbackScreenshotUrls.value = nextUrls;
      const nextErrors: Record<string, string> = {};
      for (const [id, msg] of Object.entries(feedbackScreenshotErrors.value)) {
        if (activeIds.has(id)) nextErrors[id] = msg;
      }
      feedbackScreenshotErrors.value = nextErrors;
      feedbackUnsupported.value = false;
      feedbackError.value = "";
      return;
    }
    if (res.kind === "not_found") {
      feedbackInbox.value = null;
      feedbackUnsupported.value = true;
      feedbackError.value = "";
      return;
    }
    // Never lock /api/stats or wipe Owner tokens from a /api/monitor/feedback failure.
    feedbackUnsupported.value = false;
    feedbackError.value = res.message;
  } finally {
    if (myGen === feedbackGeneration) {
      feedbackLoading.value = false;
    }
  }
}

async function handleLoadFeedbackScreenshot(id: string) {
  if (!activeToken || feedbackScreenshotUrls.value[id] || feedbackScreenshotLoading.value[id]) {
    return;
  }
  const token = activeToken;
  const mySessionGen = feedbackSessionGeneration;
  feedbackScreenshotLoading.value = { ...feedbackScreenshotLoading.value, [id]: true };
  feedbackScreenshotErrors.value = { ...feedbackScreenshotErrors.value, [id]: "" };
  try {
    const res = await fetchSameOriginOwnerFeedbackScreenshot(token, id);
    if (mySessionGen !== feedbackSessionGeneration || !activeToken) return;
    const currentItems = feedbackInbox.value?.items;
    if (!currentItems || !currentItems.some((item) => item.id === id)) {
      return;
    }
    if (res.ok) {
      feedbackScreenshotUrls.value = { ...feedbackScreenshotUrls.value, [id]: res.dataUrl };
      return;
    }
    feedbackScreenshotErrors.value = { ...feedbackScreenshotErrors.value, [id]: res.message };
  } finally {
    if (mySessionGen === feedbackSessionGeneration) {
      const nextLoading = { ...feedbackScreenshotLoading.value };
      delete nextLoading[id];
      feedbackScreenshotLoading.value = nextLoading;
    }
  }
}

function handleCopyFeedbackContact(contact: string) {
  void copyTextToClipboard(contact);
}

async function refreshPatrol() {
  if (!activeToken) return;
  const myGen = ++patrolGeneration;
  patrolLoading.value = true;
  try {
    const res = await fetchSameOriginOwnerPatrol(activeToken);
    if (myGen !== patrolGeneration) return;
    if (res.ok) {
      patrol.value = res.patrol;
      patrolUnsupported.value = false;
      patrolError.value = "";
      return;
    }
    if (res.kind === "not_found") {
      patrol.value = null;
      patrolUnsupported.value = true;
      patrolError.value = "";
      return;
    }
    // Never lock /api/stats or wipe Owner tokens from a /api/monitor/patrol failure:
    // /api/stats remains the sole lock authority while patrol errors stay self-contained.
    patrolUnsupported.value = false;
    patrolError.value = res.message;
  } finally {
    if (myGen === patrolGeneration) {
      patrolLoading.value = false;
    }
  }
}

function handleLockClick() {
  lockDashboard("");
}

function applyUnlockedSnapshot(
  token: string,
  source: OwnerTokenSource,
  loadedStats: StatsSnapshot,
  fetchedAt: number,
  clearInput = false,
) {
  activeToken = token;
  tokenSource.value = source;
  stats.value = loadedStats;
  lastFetchedAt.value = fetchedAt;
  staleError.value = "";
  authError.value = "";
  if (clearInput) {
    tokenInput.value = "";
    showToken.value = false;
  }
  autoRefreshEnabled.value = readMonitorAutoRefresh();
  syncAutoRefreshTimer();
  feedbackSessionGeneration += 1;
  feedbackScreenshotUrls.value = {};
  feedbackScreenshotLoading.value = {};
  feedbackScreenshotErrors.value = {};
  void refreshPatrol();
  void refreshFeedback();
}

async function handleUnlock() {
  if (submitting.value) return;
  const validated = validateOwnerBearerToken(tokenInput.value);
  if (!validated.ok) {
    authError.value = validated.error;
    return;
  }

  const myGen = ++fetchGeneration;
  submitting.value = true;
  authError.value = "";

  try {
    const res = await fetchSameOriginOwnerStats(validated.token);
    if (myGen !== fetchGeneration) return;

    if (res.ok) {
      const savedSource = saveOwnerToken(validated.token, rememberDevice.value);
      applyUnlockedSnapshot(validated.token, savedSource, res.stats, res.fetchedAt, true);
      return;
    }

    if (res.kind === "unauthorized") {
      clearStoredOwnerToken();
      activeToken = "";
      tokenSource.value = null;
      lastFetchedAt.value = null;
    }
    stats.value = null;
    authError.value = res.message;
  } finally {
    if (myGen === fetchGeneration) submitting.value = false;
  }
}

async function refreshStats(includePatrol = false) {
  if (!activeToken) {
    lockDashboard("");
    return;
  }
  const myGen = ++fetchGeneration;
  refreshing.value = true;

  try {
    const res = await fetchSameOriginOwnerStats(activeToken);
    if (myGen !== fetchGeneration) return;

    if (res.ok) {
      stats.value = res.stats;
      lastFetchedAt.value = res.fetchedAt;
      staleError.value = "";
      if (includePatrol) {
        void refreshPatrol();
        void refreshFeedback();
      }
      return;
    }

    if (res.kind === "unauthorized") {
      lockDashboard(res.message);
      return;
    }

    staleError.value = res.message;
  } finally {
    if (myGen === fetchGeneration) {
      refreshing.value = false;
    }
  }
}

// ============================================================================
// Auto-Refresh & Visibility Pause/Resume
// ============================================================================

function syncAutoRefreshTimer() {
  clearAutoRefreshTimer();
  if (!autoRefreshEnabled.value || !stats.value || !activeToken) {
    pausedByVisibility.value = false;
    return;
  }
  const hidden =
    typeof document !== "undefined" && document.visibilityState === "hidden";
  if (hidden) {
    pausedByVisibility.value = true;
    return;
  }
  pausedByVisibility.value = false;
  autoRefreshTimer = setInterval(() => {
    if (!stats.value || !activeToken) {
      clearAutoRefreshTimer();
      return;
    }
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      pausedByVisibility.value = true;
      clearAutoRefreshTimer();
      return;
    }
    void refreshStats();
  }, AUTO_REFRESH_INTERVAL_MS);
  (autoRefreshTimer as { unref?: () => void })?.unref?.();
}

function handleToggleAutoRefresh() {
  if (!stats.value) return;
  autoRefreshEnabled.value = !autoRefreshEnabled.value;
  writeMonitorAutoRefresh(autoRefreshEnabled.value);
  syncAutoRefreshTimer();
}

function handleVisibilityChange() {
  if (!autoRefreshEnabled.value || !stats.value || !activeToken) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    pausedByVisibility.value = true;
    clearAutoRefreshTimer();
  } else {
    pausedByVisibility.value = false;
    void refreshStats();
    syncAutoRefreshTimer();
  }
}

// ============================================================================
// Theme, Chart & Table Helpers
// ============================================================================

function handleCycleTheme() {
  const next = getNextMonitorTheme(currentTheme.value);
  currentTheme.value = next;
  writeMonitorTheme(next);
  applyMonitorTheme(next);
}

function handleDailyRangeChange(days: 7 | 30) {
  dailyChartDays.value = days;
  hoveredDailyIndex.value = null;
}

function handleToggleSort(key: PlatformSortKey) {
  const next = computeNextPlatformSort(sortKey.value, sortDir.value, key);
  sortKey.value = next.sortKey;
  sortDir.value = next.sortDir;
}

function sortIndicator(key: PlatformSortKey): string {
  return getPlatformSortIndicator(sortKey.value, sortDir.value, key);
}

// ============================================================================
// Lifecycle
// ============================================================================

onMounted(async () => {
  stripUrlQueryAndHash();
  currentTheme.value = readMonitorTheme();
  applyMonitorTheme(currentTheme.value);

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  const stored = readStoredOwnerToken();
  if (!stored.token || !stored.source) {
    return;
  }

  const validated = validateOwnerBearerToken(stored.token);
  if (!validated.ok) {
    clearStoredOwnerToken();
    authError.value = validated.error;
    return;
  }

  const myGen = ++fetchGeneration;
  initialLoading.value = true;
  try {
    const res = await fetchSameOriginOwnerStats(validated.token);
    if (myGen !== fetchGeneration) return;

    if (res.ok) {
      applyUnlockedSnapshot(validated.token, stored.source, res.stats, res.fetchedAt);
      return;
    }

    if (res.kind === "unauthorized") {
      clearStoredOwnerToken();
    }
    stats.value = null;
    authError.value = res.message;
  } finally {
    if (myGen === fetchGeneration) initialLoading.value = false;
  }
});

onUnmounted(() => {
  fetchGeneration += 1;
  patrolGeneration += 1;
  feedbackGeneration += 1;
  feedbackSessionGeneration += 1;
  feedbackScreenshotUrls.value = {};
  feedbackScreenshotLoading.value = {};
  feedbackScreenshotErrors.value = {};
  clearAutoRefreshTimer();
  clearCopiedVersionTimer();
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  }
});
</script>

<template>
  <div class="mon-page" data-testid="monitor-dashboard-root">
    <!-- Sticky Topbar -->
    <header class="mon-topbar">
      <div class="mon-topbar__inner">
        <div class="mon-brand">
          <span class="mon-brand__logo" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
              <path
                d="M7.5 5.6C7.5 4.72 8.47 4.19 9.21 4.66L18.42 10.56C19.1 11 19.1 12 18.42 12.44L9.21 18.34C8.47 18.81 7.5 18.28 7.5 17.4V5.6Z"
                fill="currentColor"
              />
              <path
                d="M5 19.5H19"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
              />
            </svg>
          </span>
          <div class="mon-brand__titles">
            <div class="mon-brand__title-row">
              <h1 class="mon-brand__title">DokiTool 解析监控大盘</h1>
              <span
                v-if="stats"
                class="sp-badge sp-badge--accent"
                data-testid="monitor-owner-badge"
              >
                Owner 只读遥测
              </span>
              <span
                v-else
                class="sp-badge sp-badge--muted"
                data-testid="monitor-locked-badge"
              >
                未解锁 · 需 Owner 鉴权
              </span>
              <span
                v-if="stats && tokenSource"
                class="sp-badge"
                :class="
                  tokenSource === 'local'
                    ? 'sp-badge--warn'
                    : 'sp-badge--saved'
                "
                data-testid="monitor-credential-source"
              >
                {{ kpiVm.credentialSourceLabel }}
              </span>
            </div>
            <div class="mon-brand__meta">
              <a
                href="/"
                class="mon-brand__origin mon-brand__origin-link"
                title="返回主站首页"
                data-testid="monitor-home-link"
              >
                {{ currentOrigin }}
              </a>
              <span v-if="stats">最后刷新：{{ kpiVm.formattedFetchedTime }}</span>
              <span>统计时区：Asia/Shanghai (UTC+8)</span>
            </div>
          </div>
        </div>

        <div class="mon-controls">
          <template v-if="stats">
            <button
              type="button"
              class="mon-auto-btn"
              :class="{
                'mon-auto-btn--on': autoRefreshEnabled && !pausedByVisibility,
                'mon-auto-btn--paused':
                  autoRefreshEnabled && pausedByVisibility,
              }"
              :aria-pressed="autoRefreshEnabled"
              data-testid="monitor-auto-refresh-toggle"
              @click="handleToggleAutoRefresh"
            >
              <span
                class="mon-status-dot"
                :class="{
                  'mon-status-dot--ok':
                    autoRefreshEnabled && !pausedByVisibility,
                  'mon-status-dot--warn':
                    autoRefreshEnabled && pausedByVisibility,
                }"
              />
              <span v-if="!autoRefreshEnabled">30s 自动刷新：关</span>
              <span v-else-if="pausedByVisibility">30s 自动刷新：已暂停</span>
              <span v-else>30s 自动刷新：开</span>
            </button>

            <button
              type="button"
              class="sp-btn sp-btn--secondary sp-btn--sm"
              :disabled="refreshing"
              data-testid="monitor-refresh-btn"
              @click="refreshStats(true)"
            >
              <span>{{ refreshing ? "刷新中..." : "立即刷新" }}</span>
            </button>
          </template>

          <button
            type="button"
            class="mon-theme-btn"
            data-testid="monitor-theme-toggle"
            :title="`切换界面主题（当前：${kpiVm.themeButtonLabel}）`"
            @click="handleCycleTheme"
          >
            <svg
              v-if="currentTheme === 'light'"
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="4" />
              <line x1="12" y1="2.5" x2="12" y2="4.5" />
              <line x1="12" y1="19.5" x2="12" y2="21.5" />
              <line x1="4.93" y1="4.93" x2="6.34" y2="6.34" />
              <line x1="17.66" y1="17.66" x2="19.07" y2="19.07" />
              <line x1="2.5" y1="12" x2="4.5" y2="12" />
              <line x1="19.5" y1="12" x2="21.5" y2="12" />
              <line x1="4.93" y1="19.07" x2="6.34" y2="17.66" />
              <line x1="17.66" y1="6.34" x2="19.07" y2="4.93" />
            </svg>
            <svg
              v-else-if="currentTheme === 'dark'"
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
            <svg
              v-else
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="2.5" y="3.5" width="19" height="13" rx="2" />
              <line x1="8" y1="20.5" x2="16" y2="20.5" />
              <line x1="12" y1="16.5" x2="12" y2="20.5" />
            </svg>
            <span>{{ kpiVm.themeButtonLabel }}</span>
          </button>

          <button
            v-if="stats"
            type="button"
            class="sp-btn sp-btn--danger-ghost sp-btn--sm"
            data-testid="monitor-lock-btn"
            @click="handleLockClick"
          >
            锁定 / 清除凭据
          </button>
        </div>
      </div>
    </header>

    <main class="mon-main">
      <!-- Auto-unlock Loading (Only when pre-stored token is being verified) -->
      <div
        v-if="initialLoading && !stats"
        class="mon-loading"
        data-testid="monitor-initial-loading"
      >
        <div class="mon-loading__spinner sp-spin" />
        <span>正在校验本地凭据并拉取实时监控快照...</span>
      </div>

      <!-- In-Page Owner Unlock Card (Shown whenever locked / 401) -->
      <section
        v-else-if="!stats"
        class="mon-unlock-card"
        data-testid="monitor-unlock-card"
      >
        <div class="mon-unlock-card__head">
          <span class="mon-unlock-card__badge">Owner 鉴权解锁</span>
          <h2 class="mon-unlock-card__title">验证管理员凭据以进入监控大盘</h2>
          <p class="mon-unlock-card__desc">
            本页面通过同源接口 <code class="mon-mono">/api/stats</code>
            拉取只读运行遥测，仅对 <strong>owner</strong> 角色开放；请求严格不携带
            Cookie，且凭据不会写入 URL 或 Cookie。
          </p>
        </div>

        <form
          class="mon-unlock-form"
          data-testid="monitor-unlock-form"
          @submit.prevent="handleUnlock"
        >
          <div class="mon-field">
            <label class="mon-field__label" for="monitor-owner-token">
              Owner Bearer Token
            </label>
            <div class="mon-input-row">
              <input
                id="monitor-owner-token"
                v-model="tokenInput"
                :type="showToken ? 'text' : 'password'"
                class="sp-input"
                autocomplete="current-password"
                spellcheck="false"
                autocapitalize="off"
                placeholder="输入管理员（owner）Bearer Token（32～512 位可见 ASCII）"
                :disabled="submitting"
                data-testid="monitor-token-input"
              />
              <button
                type="button"
                class="sp-btn sp-btn--secondary mon-token-toggle"
                :aria-pressed="showToken"
                data-testid="monitor-token-visibility-btn"
                @click="showToken = !showToken"
              >
                {{ showToken ? "隐藏" : "显示" }}
              </button>
            </div>
          </div>

          <div
            v-if="authError"
            class="mon-auth-alert"
            role="alert"
            data-testid="monitor-auth-error"
          >
            {{ authError }}
          </div>

          <div class="mon-checkbox-box">
            <label class="mon-checkbox-row">
              <input
                v-model="rememberDevice"
                type="checkbox"
                :disabled="submitting"
                data-testid="monitor-remember-checkbox"
              />
              <span>在此受信任设备记住凭据</span>
            </label>
            <p class="mon-checkbox-hint">
              勾选后存入本机浏览器 localStorage，公共或他人设备请勿勾选
            </p>
          </div>

          <button
            type="submit"
            class="sp-btn sp-btn--primary mon-unlock-submit"
            :disabled="submitting"
            data-testid="monitor-unlock-submit"
          >
            {{ submitting ? "正在验证凭据..." : "验证并进入监控大盘" }}
          </button>

          <p class="mon-unlock-footnote">
            默认仅保存在当前标签页会话（sessionStorage），关闭标签页后自动清除；解锁后可随时点击右上角「锁定 /
            清除凭据」一键销毁。
          </p>
        </form>
      </section>

      <!-- Main 5-Section Widescreen Dashboard -->
      <template v-else-if="stats && todaySummary">
        <!-- Non-blocking stale refresh warning -->
        <div
          v-if="staleError"
          class="mon-inline-banner"
          role="status"
          data-testid="monitor-stale-banner"
        >
          <span>最近一次刷新失败：{{ staleError }}（当前展示上次快照）</span>
          <button
            type="button"
            class="sp-btn sp-btn--ghost sp-btn--xs"
            @click="refreshStats()"
          >
            重试
          </button>
        </div>

        <!-- Compact Top System Diagnostic & Actionable Alerts Strip -->
        <section
          v-if="healthSummary.level !== 'empty'"
          class="mon-health-banner"
          :class="`mon-health-banner--${healthSummary.level}`"
          aria-label="运行诊断与告警总览"
          data-testid="monitor-health-banner"
          :data-health-level="healthSummary.level"
        >
          <div class="mon-health-banner__head">
            <div class="mon-health-banner__summary">
              <span
                class="sp-badge"
                :class="
                  healthSummary.level === 'critical'
                    ? 'mon-badge--danger'
                    : healthSummary.level === 'degraded'
                      ? 'sp-badge--warn'
                      : 'sp-badge--saved'
                "
              >
                {{
                  healthSummary.level === "critical"
                    ? "高危告警"
                    : healthSummary.level === "degraded"
                      ? "关注预警"
                      : "运行健康"
                }}
              </span>
              <strong>{{ healthSummary.summaryText }}</strong>
            </div>
            <div class="mon-health-banner__meta">
              <span class="mon-mono">主节点：{{ healthSummary.primaryNodeStatus }}</span>
              <span class="mon-mono">上海出口：{{ healthSummary.shanghaiNodeStatus }}</span>
              <span v-if="patrol && patrol.available" class="mon-mono">
                巡检：{{ patrol.summary.pass }}/{{ patrol.summary.total }} 通过
                <template v-if="patrol.summary.warn > 0"> · {{ patrol.summary.warn }} 受限</template>
                <template v-if="patrol.summary.fail > 0"> · {{ patrol.summary.fail }} 失败</template>
              </span>
            </div>
          </div>

          <ul v-if="healthSummary.alerts.length > 0" class="mon-health-alerts">
            <li
              v-for="alert in healthSummary.alerts"
              :key="alert.code"
              class="mon-health-alert"
              :class="`mon-health-alert--${alert.severity}`"
              data-testid="monitor-health-alert"
              :data-alert-code="alert.code"
            >
              <div class="mon-health-alert__line">
                <span
                  class="sp-badge"
                  :class="alert.severity === 'danger' ? 'mon-badge--danger' : 'sp-badge--warn'"
                >
                  {{ alert.severity === "danger" ? "高危" : "预警" }}
                </span>
                <strong>{{ alert.title }}</strong>
                <span class="mon-health-alert__detail">{{ alert.detail }}</span>
              </div>
              <div v-if="alert.action" class="mon-health-alert__action">
                排查建议：{{ alert.action }}
              </div>
            </li>
          </ul>
        </section>

        <!-- ================================================================ -->
        <!-- Section 1: 核心指标卡 (5-Column Balanced KPI Grid + SLA Primary)  -->
        <!-- ================================================================ -->
        <section
          class="mon-kpi-grid"
          aria-label="核心指标卡"
          data-testid="section-kpi-cards"
        >
          <!-- KPI 1: Today Total Parses -->
          <article class="mon-kpi mon-kpi--info" data-testid="kpi-today-total">
            <div class="mon-kpi__label">
              <span>今日解析总量</span>
              <span class="mon-mono">{{ todaySummary.date || "今日" }}</span>
            </div>
            <div class="mon-kpi__main">
              <span class="mon-kpi__value">{{ todaySummary.total }}</span>
              <span
                class="mon-delta-pill"
                :class="`mon-delta-pill--${kpiVm.todayDeltaTotalTone}`"
              >
                {{ kpiVm.todayDeltaTotalText }}
              </span>
            </div>
            <div class="mon-kpi__substrip">
              <span>成功 <strong>{{ todaySummary.ok }}</strong> / 失败 {{ todaySummary.failed }}</span>
              <span v-if="todaySummary.syntheticProbeTotal > 0" class="mon-text-muted">
                自然 {{ todaySummary.organicTotal }} · 探针 {{ todaySummary.syntheticProbeTotal }}
              </span>
            </div>
            <div class="mon-kpi__footer">
              <div class="mon-kpi__meta">
                <span>P50 {{ todaySummary.p50Ms }}ms · P95 {{ todaySummary.p95Ms }}ms</span>
                <span>峰值 {{ todaySummary.maxMs }}ms</span>
              </div>
            </div>
          </article>

          <!-- KPI 2: Today SLA Effective Success Rate (Primary) + Raw Audit Rate (Secondary) -->
          <article
            class="mon-kpi"
            :class="`mon-kpi--${kpiVm.slaKpiTone}`"
            data-testid="kpi-success-rate"
          >
            <div class="mon-kpi__label">
              <span>今日有效成功率</span>
              <span class="sp-badge sp-badge--saved">SLA 口径</span>
            </div>
            <div class="mon-kpi__main">
              <span
                class="mon-kpi__value"
                data-testid="kpi-effective-success-rate"
              >
                {{ kpiVm.effectiveSuccessRateText }}
              </span>
              <span
                class="mon-delta-pill"
                :class="`mon-delta-pill--${kpiVm.todayDeltaEffectiveRateTone}`"
              >
                {{ kpiVm.todayDeltaEffectiveRateText }}
              </span>
            </div>
            <div
              class="mon-kpi__substrip"
              data-testid="kpi-raw-success-rate"
            >
              <span>全量原始 <strong>{{ kpiVm.rawSuccessRateText }}</strong></span>
              <span class="mon-mono">{{ todaySummary.ok }}/{{ todaySummary.total }}</span>
            </div>
            <div
              v-if="todaySummary.syntheticProbeTotal > 0"
              class="mon-kpi__substrip"
              data-testid="kpi-organic-success-rate"
              :title="
                todaySummary.syntheticBreakdownComplete
                  ? `按 UA 启发式剔除 ${todaySummary.syntheticProbeTotal} 次探针请求后的真实用户估算成功率（不改写上方权威 SLA）`
                  : `检测到 ${todaySummary.syntheticProbeTotal} 次探针但旧快照缺少探针成功/失败拆分，拒绝伪造估算值`
              "
            >
              <span>真实用户估算（去探针） <strong>{{ kpiVm.organicHeuristicRateText }}</strong></span>
              <span class="mon-mono">{{ kpiVm.organicSubstripDetailText }}</span>
            </div>
            <div class="mon-kpi__footer">
              <div class="mon-kpi__meta">
                <span>有效分母 {{ todaySummary.effectiveTotal }} · 全量 {{ todaySummary.total }}</span>
              </div>
              <div
                class="mon-kpi__meta"
                :title="kpiVm.todayExclusionTooltipText"
                data-testid="kpi-sla-exclusions"
              >
                <span>剔除：{{ kpiVm.todayExclusionSummaryText }}</span>
              </div>
            </div>
          </article>

          <!-- KPI 3: Cache Hit Rate & Memory Occupancy -->
          <article class="mon-kpi mon-kpi--success" data-testid="kpi-cache">
            <div class="mon-kpi__label">
              <span>缓存命中率 &amp; 内存占用</span>
              <span
                class="sp-badge"
                :class="
                  stats.cache.enabled ? 'sp-badge--saved' : 'sp-badge--muted'
                "
              >
                {{ stats.cache.enabled ? "LRU 已启用" : "已关闭" }}
              </span>
            </div>
            <div class="mon-kpi__main">
              <span
                class="mon-kpi__value"
                title="按本次启动以来的内存缓存命中与未命中计算"
              >
                {{ kpiVm.cacheHitRateText }}
              </span>
              <span class="mon-text-muted mon-mono">
                {{ formatBytesCompact(stats.cache.bytes) }} /
                {{ formatBytesCompact(stats.cache.max_bytes) }}
              </span>
            </div>
            <div class="mon-kpi__substrip">
              <span>条目 {{ stats.cache.entries }}/{{ stats.cache.max_entries }}</span>
              <span>今日命中 {{ todaySummary.cacheHits }}</span>
            </div>
            <div class="mon-kpi__footer">
              <div class="mon-kpi__meta">
                <span>本次启动命中 {{ stats.cache.total.hits }} / 未命中 {{ stats.cache.total.misses }}</span>
                <span>合流 {{ stats.cache.total.singleflight_shared }}</span>
              </div>
              <div class="mon-kpi__meta" data-testid="kpi-cache-stale-hits">
                <span>过期兜底命中 {{ kpiVm.cacheStaleHits }} · 负缓存拦截 {{ kpiVm.cacheNegativeHits }}</span>
                <span>不可缓存 {{ stats.cache.total.uncacheable }}</span>
              </div>
            </div>
          </article>

          <!-- KPI 4: Shanghai Exit Nodes & Hit Rate -->
          <article class="mon-kpi mon-kpi--warn" data-testid="kpi-shanghai">
            <div class="mon-kpi__label">
              <span>上海出口节点 &amp; 命中率</span>
              <span class="sp-badge sp-badge--muted">{{ kpiVm.shanghaiModeLabel }}</span>
            </div>
            <div class="mon-kpi__main">
              <span class="mon-kpi__value">
                <span
                  class="mon-status-dot mon-status-dot--inline"
                  :class="
                    kpiVm.shanghaiHealth.status === 'online'
                      ? 'mon-status-dot--ok'
                      : ''
                  "
                />
                {{
                  kpiVm.shanghaiHealth.connectedNodes > 0
                    ? kpiVm.shanghaiHealth.connectedNodes
                    : stats.shanghai.waiting_workers
                }} 节点
              </span>
              <span
                class="sp-badge sp-badge--accent"
                title="按本次启动以来的上海出口命中与回退计算"
              >
                命中率 {{ kpiVm.shanghaiHitRateText }}
              </span>
            </div>
            <div
              class="mon-kpi__substrip mon-shanghai-breakdown"
              data-testid="kpi-shanghai-platforms"
            >
              <span class="mon-shanghai-chip">
                <strong>抖音</strong> 命中 {{ kpiVm.shanghaiPlatformBreakdown.douyinHits }} / 回退 {{ kpiVm.shanghaiPlatformBreakdown.douyinFallbacks }}
              </span>
              <span class="mon-shanghai-chip">
                <strong>B 站</strong> 命中 {{ kpiVm.shanghaiPlatformBreakdown.bilibiliHits }} / 回退 {{ kpiVm.shanghaiPlatformBreakdown.bilibiliFallbacks }}
              </span>
            </div>
            <div class="mon-kpi__footer">
              <div class="mon-kpi__meta">
                <span>空闲 {{ stats.shanghai.waiting_workers }} · 排队 {{ stats.shanghai.queued_tasks }} · 在途 {{ stats.shanghai.pending_tasks }}</span>
                <span
                  v-if="kpiVm.shanghaiHealth.workerVersions.length > 0"
                  class="mon-mono"
                  data-testid="kpi-shanghai-version-summary"
                >
                  {{ kpiVm.shanghaiHealth.workerVersions[0].displayVersion }}<template v-if="kpiVm.shanghaiHealth.workerVersions.length > 1"> +{{ kpiVm.shanghaiHealth.workerVersions.length - 1 }}</template>
                </span>
              </div>
              <div class="mon-kpi__meta">
                <span>今日上海命中 {{ todaySummary.shanghaiHits }}</span>
                <span>本次启动命中 {{ stats.shanghai.total.hits }} / 回退 {{ stats.shanghai.total.fallbacks }} · 超时 {{ stats.shanghai.total.queue_timeouts }}</span>
              </div>
            </div>
          </article>

          <!-- KPI 5: Version & Uptime -->
          <article class="mon-kpi" data-testid="kpi-version-uptime">
            <div class="mon-kpi__label">
              <span>服务版本 &amp; 在线时长</span>
              <button
                type="button"
                class="sp-badge sp-badge--accent mon-mono mon-version-btn"
                :class="{
                  'mon-version-btn--copied': copiedVersionSource === 'kpi',
                }"
                :title="`点击复制完整版本: ${kpiVm.versionInfo.full}`"
                :aria-label="`复制完整后端版本 ${kpiVm.versionInfo.full}`"
                data-testid="kpi-version-badge"
                @click="handleCopyVersion('kpi')"
              >
                {{ copiedVersionSource === "kpi" ? "已复制" : kpiVm.versionInfo.display }}
              </button>
            </div>
            <div class="mon-kpi__main">
              <span class="mon-kpi__value mon-kpi__value--compact">
                {{ kpiVm.uptimeText }}
              </span>
            </div>
            <div class="mon-kpi__substrip">
              <span>启动请求 <strong>{{ stats.requests.total }}</strong></span>
              <span>匿名 {{ stats.requests.by_channel.anonymous }} · Owner {{ stats.requests.by_channel.owner }}</span>
            </div>
            <div class="mon-kpi__footer">
              <div class="mon-kpi__meta">
                <span>启动最大耗时 {{ stats.parse_latency_ms.total.max_ms }} ms</span>
                <span>持久化 {{ stats.runtime.stats_persistence_enabled ? "已开启" : "纯内存" }}</span>
              </div>
            </div>
          </article>
        </section>

        <!-- ================================================================ -->
        <!-- Section 1.5: 流量分层、失败归因与准入限流诊断（零 PII）               -->
        <!-- ================================================================ -->
        <section
          v-if="trafficStratification.hasStratification"
          class="mon-card"
          aria-label="流量分层与失败归因"
          data-testid="section-traffic-attribution"
        >
          <div class="mon-card__header">
            <div class="mon-card__title-group">
              <h2 class="mon-card__title">流量分层、失败归因与准入限流诊断（零 PII）</h2>
              <span class="mon-card__subtitle">
                基于未认证 User-Agent 启发式分层（仅供观测参考，不作为 SLA/告警可信凭据），区分准入限流、上游 429、熔断保护与真实上游故障
              </span>
            </div>
            <div
              v-if="todaySummary.syntheticProbeTotal > 0"
              class="sp-badge sp-badge--muted"
              data-testid="today-organic-vs-synthetic"
            >
              <template v-if="todaySummary.syntheticBreakdownComplete && todaySummary.organicOk !== null">
                去 UA 探针估算 {{ todaySummary.organicTotal }}（成功 {{ todaySummary.organicOk }}，{{ formatRateValue(todaySummary.organicHeuristicRate) }}）· 探针 UA {{ todaySummary.syntheticProbeTotal }}
              </template>
              <template v-else>
                探针 UA {{ todaySummary.syntheticProbeTotal }}（历史快照缺成败拆分，自然成功率未知）
              </template>
            </div>
          </div>

          <div class="mon-strat-grid">
            <!-- Panel A: Traffic Source Stratification & Role Split -->
            <div class="mon-yth-panel" data-testid="traffic-source-panel">
              <div class="mon-yth-panel__head">
                <h3 class="mon-yth-panel__title">流量来源分层 &amp; 鉴权角色（本次启动）</h3>
                <span class="sp-badge sp-badge--muted mon-mono">
                  总计 {{ stats.requests.total }}
                </span>
              </div>
              <div class="mon-strat-rows">
                <div
                  v-for="src in trafficStratification.sources"
                  :key="src.key"
                  class="mon-strat-row"
                  :data-traffic-source="src.key"
                >
                  <span class="mon-strat-row__name">{{ src.label }}</span>
                  <span class="mon-mono">
                    总计 <strong>{{ src.total }}</strong> · 成功 {{ src.ok }} · 失败 {{ src.failed }} · 429 {{ src.rateLimited }}
                  </span>
                  <span class="sp-badge sp-badge--muted mon-mono">
                    成功率 {{ src.successRateText }}
                  </span>
                </div>
              </div>
              <div class="mon-role-grid" data-testid="traffic-role-chips">
                <div
                  v-for="role in trafficStratification.roles"
                  :key="role.key"
                  class="mon-yth-stat"
                  :data-traffic-role="role.key"
                >
                  <span class="mon-yth-stat__label">{{ role.label }}</span>
                  <span class="mon-yth-stat__value">{{ role.count }}</span>
                  <span class="mon-yth-stat__sub">{{ role.key }}</span>
                </div>
              </div>
            </div>

            <!-- Panel B: 10-Way Failure Attribution & Admission 429 Breakdown -->
            <div class="mon-yth-panel" data-testid="failure-attribution-panel">
              <div class="mon-yth-panel__head">
                <h3 class="mon-yth-panel__title">失败归因（10 类互斥） &amp; 准入 429 原因</h3>
                <span class="sp-badge sp-badge--muted mon-mono">
                  归因失败 {{ trafficStratification.totalAttributedFailures }} · 准入 429 {{ trafficStratification.totalAdmissionRejections }}
                </span>
              </div>
              <div class="mon-yth-metrics-grid mon-yth-metrics-grid--10-bento">
                <div
                  v-for="item in trafficStratification.failureAttribution"
                  :key="item.key"
                  class="mon-yth-stat"
                  :class="
                    item.count > 0
                      ? item.tone === 'danger'
                        ? 'mon-yth-stat--danger'
                        : item.tone === 'warn'
                          ? 'mon-yth-stat--warn'
                          : ''
                      : ''
                  "
                  :data-failure-attr="item.key"
                >
                  <span class="mon-yth-stat__label">{{ item.label }}</span>
                  <span
                    class="mon-yth-stat__value"
                    :class="
                      item.count > 0
                        ? item.tone === 'danger'
                          ? 'mon-text-danger'
                          : item.tone === 'warn'
                            ? 'mon-text-warn'
                            : ''
                        : ''
                    "
                  >
                    {{ item.count }}
                  </span>
                  <span class="mon-yth-stat__sub">{{ item.key }}</span>
                </div>
              </div>
              <div class="mon-adm-rej-wrap" data-testid="admission-rejections-panel">
                <span class="mon-adm-rej-label">准入 429 细分原因</span>
                <div
                  v-if="trafficStratification.totalAdmissionRejections > 0"
                  class="mon-adm-rej-chips"
                >
                  <span
                    v-for="rej in trafficStratification.admissionRejections.filter((r) => r.count > 0)"
                    :key="rej.key"
                    class="mon-err-tag mon-err-tag--warning mon-mono"
                    :data-adm-reject-reason="rej.key"
                  >
                    {{ rej.label }} ×{{ rej.count }}
                  </span>
                </div>
                <span v-else class="mon-text-muted mon-adm-rej-empty">本次启动暂无限流拒绝</span>
              </div>
            </div>
          </div>
        </section>

        <!-- ================================================================ -->
        <!-- Section 2: 运行时开关矩阵（只读） & 并发池实时水位（全宽零空洞）     -->
        <!-- ================================================================ -->
        <section
          class="mon-stack-section"
          aria-label="运行时开关矩阵与并发池水位"
          data-testid="section-runtime-pools"
        >
          <!-- Runtime Switches (all 12 read-only flags in 4x3 full grid) -->
          <article class="mon-card">
            <div class="mon-card__header">
              <div class="mon-card__title-group">
                <h2 class="mon-card__title">运行时开关矩阵（只读）</h2>
                <span class="mon-card__subtitle">
                  脱敏展示服务端 {{ runtimeSwitches.length }} 项运行态特性开关，不含任何密钥、路径或内网地址
                </span>
              </div>
              <span class="sp-badge sp-badge--muted">
                {{ runtimeSwitches.length }} 项开关
              </span>
            </div>

            <div
              class="mon-switch-grid"
              data-testid="runtime-switches-grid"
            >
              <div
                v-for="item in runtimeSwitches"
                :key="item.key"
                class="mon-switch-item"
                :data-runtime-key="item.key"
              >
                <div class="mon-switch-item__label">
                  <span class="mon-switch-item__name">{{ item.label }}</span>
                  <span class="mon-switch-item__key">{{ item.key }}</span>
                </div>
                <button
                  v-if="item.copyable"
                  type="button"
                  class="mon-switch-pill mon-switch-pill--accent mon-version-btn"
                  :class="{
                    'mon-version-btn--copied': copiedVersionSource === 'matrix',
                  }"
                  :title="`点击复制完整版本: ${item.fullValue || item.valueText}`"
                  :aria-label="`复制完整后端版本 ${item.fullValue || item.valueText}`"
                  data-testid="runtime-version-pill"
                  @click="handleCopyVersion('matrix')"
                >
                  {{ copiedVersionSource === "matrix" ? "已复制" : item.valueText }}
                </button>
                <span
                  v-else
                  class="mon-switch-pill"
                  :class="`mon-switch-pill--${item.tone}`"
                >
                  {{ item.valueText }}
                </span>
              </div>
            </div>
          </article>

          <!-- Concurrency Pools Watermark (Full-Width 2-Col Grid: 2x4 + 2x2) -->
          <article class="mon-card">
            <div class="mon-card__header">
              <div class="mon-card__title-group">
                <h2 class="mon-card__title">并发池实时水位</h2>
                <span class="mon-card__subtitle">
                  准入排队放行池（fast / resolve / coalesce / slow / generic_slow / owner）与 yt-dlp /
                  ytdlp_generic 共享总网关槽位实时水位
                </span>
              </div>
              <span class="sp-badge sp-badge--muted">
                {{ concurrencyPools.length }} 组资源池
              </span>
            </div>

            <div class="mon-pools-grid" data-testid="concurrency-pools">
              <div
                v-for="pool in concurrencyPools"
                :key="pool.id"
                class="mon-pool-row"
                :data-pool-id="pool.id"
              >
                <div class="mon-pool-row__top">
                  <div class="mon-pool-row__title">
                    <span class="mon-pool-row__name">{{ pool.label }}</span>
                    <span
                      class="mon-pool-kind"
                      :class="
                        pool.kind === 'admission'
                          ? 'mon-pool-kind--admission'
                          : 'mon-pool-kind--slot'
                      "
                    >
                      {{ pool.kindLabel }}
                    </span>
                  </div>
                  <span class="mon-pool-row__usage">
                    活跃 {{ pool.active }} / {{ pool.limit }}
                    <template v-if="pool.queueLimit !== null">
                      · 排队 {{ pool.queued }} / {{ pool.queueLimit }}
                    </template>
                    <template v-else>
                      · 等待 {{ pool.queued }}
                    </template>
                  </span>
                </div>
                <svg
                  class="mon-pool-bar-svg"
                  viewBox="0 0 100 8"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <rect
                    class="mon-bar-track"
                    x="0"
                    y="0"
                    width="100"
                    height="8"
                    rx="4"
                  />
                  <rect
                    class="mon-bar-fill"
                    :class="
                      pool.tone === 'normal'
                        ? ''
                        : `mon-bar-fill--${pool.tone}`
                    "
                    x="0"
                    y="0"
                    :width="pool.ratioPct"
                    height="8"
                    rx="4"
                  />
                </svg>
                <div class="mon-pool-row__foot">
                  <span>{{ pool.footSummary }}</span>
                  <span>负载 {{ pool.ratioPct }}%</span>
                </div>
              </div>
            </div>

            <!-- 4-Compartment yt-dlp & YouTube EJS Pools (Read-Only, 2x2 grid) -->
            <div
              v-if="ytdlpCompartmentPools.length > 0"
              class="mon-compartment-wrap"
              data-testid="ytdlp-compartment-pools"
            >
              <div class="mon-compartment-head">
                <h3 class="mon-compartment-title">yt-dlp 分舱 &amp; YouTube EJS 池</h3>
                <span class="sp-badge sp-badge--accent">4 组独立分舱</span>
              </div>
              <div class="mon-pools-grid">
                <div
                  v-for="cpool in ytdlpCompartmentPools"
                  :key="cpool.id"
                  class="mon-pool-row"
                  :data-compartment-pool-id="cpool.id"
                >
                  <div class="mon-pool-row__top">
                    <div class="mon-pool-row__title">
                      <span class="mon-pool-row__name">{{ cpool.label }}</span>
                      <span
                        class="mon-pool-kind"
                        :class="
                          cpool.enabled
                            ? 'mon-pool-kind--enabled'
                            : 'mon-pool-kind--disabled'
                        "
                      >
                        {{ cpool.enabled ? "已启用" : "未启用" }}
                      </span>
                    </div>
                    <span class="mon-pool-row__usage">
                      活跃 {{ cpool.active }} / {{ cpool.limit }} · 排队
                      {{ cpool.queued }} / {{ cpool.queueLimit }}
                    </span>
                  </div>
                  <svg
                    class="mon-pool-bar-svg"
                    viewBox="0 0 100 8"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    <rect
                      class="mon-bar-track"
                      x="0"
                      y="0"
                      width="100"
                      height="8"
                      rx="4"
                    />
                    <rect
                      class="mon-bar-fill"
                      :class="
                        cpool.tone === 'normal'
                          ? ''
                          : `mon-bar-fill--${cpool.tone}`
                      "
                      x="0"
                      y="0"
                      :width="cpool.ratioPct"
                      height="8"
                      rx="4"
                    />
                  </svg>
                  <div class="mon-pool-row__foot">
                    <span>{{ cpool.footSummary }}</span>
                    <span>负载 {{ cpool.ratioPct }}%</span>
                  </div>
                </div>
              </div>
            </div>
          </article>
        </section>

        <!-- ================================================================ -->
        <!-- Section 2.4: YouTube 客户端助手 / TikTok / 上海细分遥测（只读）      -->
        <!-- ================================================================ -->
        <YouTubeHelperCard
          v-if="stats.youtube_helper"
          :helper="stats.youtube_helper"
        />

        <TikTokRiskCard
          v-if="stats.tiktok"
          :tiktok="stats.tiktok"
        />

        <ShanghaiTelemetryCard
          v-if="showShanghaiTelemetryCard"
          :shanghai="stats.shanghai"
          :primary-version="stats.runtime.version"
        />

        <!-- ================================================================ -->
        <!-- Section 2.5: 平台熔断状态（含 Tier-2 长尾） & 运行时热策略摘要（只读） -->
        <!-- ================================================================ -->
        <ProtectionPolicySection
          :circuit-breakers="stats.circuit_breakers"
          :generic-circuit-breaker="stats.generic_circuit_breaker"
          :runtime-policy="stats.runtime_policy"
        />

        <!-- ================================================================ -->
        <!-- Section 3: 原生 SVG 趋势图 (Daily 7d/30d + Hourly 24h)            -->
        <!-- ================================================================ -->
        <section
          class="mon-charts-grid"
          aria-label="解析趋势图表"
          data-testid="section-charts"
        >
          <!-- Daily Stacked Bar + Success Rate Line Chart -->
          <article class="mon-card mon-chart-card" data-testid="chart-daily-trend">
            <div class="mon-card__header">
              <div class="mon-card__title-group">
                <h2 class="mon-card__title">日度解析趋势与有效成功率</h2>
                <span class="mon-card__subtitle">
                  按 Asia/Shanghai 自然日统计全量成功/失败堆叠量与有效成功率（SLA 口径）走势
                </span>
              </div>
            </div>

            <div class="mon-chart-toolbar mon-chart-toolbar--split">
              <div class="mon-legend">
                <span class="mon-legend__item">
                  <span class="mon-legend__swatch mon-legend__swatch--ok" />
                  成功
                </span>
                <span class="mon-legend__item">
                  <span class="mon-legend__swatch mon-legend__swatch--failed" />
                  失败
                </span>
                <span class="mon-legend__item">
                  <span class="mon-legend__swatch mon-legend__swatch--rate" />
                  有效成功率 (SLA)
                </span>
              </div>
              <div class="mon-seg" role="tablist" aria-label="日趋势时间窗口">
                <button
                  type="button"
                  role="tab"
                  :aria-selected="dailyChartDays === 7"
                  class="mon-seg__btn"
                  :class="{ 'mon-seg__btn--active': dailyChartDays === 7 }"
                  data-testid="daily-range-7d"
                  @click="handleDailyRangeChange(7)"
                >
                  近 7 天
                </button>
                <button
                  type="button"
                  role="tab"
                  :aria-selected="dailyChartDays === 30"
                  class="mon-seg__btn"
                  :class="{ 'mon-seg__btn--active': dailyChartDays === 30 }"
                  data-testid="daily-range-30d"
                  @click="handleDailyRangeChange(30)"
                >
                  近 30 天
                </button>
              </div>
            </div>

            <div class="mon-svg-wrap">
              <svg
                class="mon-svg"
                :viewBox="`0 0 ${dailyChart.width} ${dailyChart.height}`"
                role="img"
                :aria-label="`近 ${dailyChartDays} 天解析量与成功率趋势图`"
              >
                <!-- Horizontal Gridlines & Left/Right Axes -->
                <g v-for="tick in dailyChart.yTicks" :key="tick.value">
                  <line
                    class="mon-svg__grid"
                    :x1="dailyChart.plotLeft"
                    :x2="dailyChart.plotRight"
                    :y1="tick.y"
                    :y2="tick.y"
                  />
                  <text
                    class="mon-svg__axis-label"
                    :x="dailyChart.plotLeft - 6"
                    :y="tick.y + 3"
                    text-anchor="end"
                  >
                    {{ tick.label }}
                  </text>
                </g>

                <!-- Right Y-Axis Success Rate Labels (0%, 50%, 100%) -->
                <text
                  class="mon-svg__axis-label"
                  :x="dailyChart.plotRight + 6"
                  :y="dailyChart.plotTop + 3"
                  text-anchor="start"
                >
                  100%
                </text>
                <text
                  class="mon-svg__axis-label"
                  :x="dailyChart.plotRight + 6"
                  :y="dailyChart.plotTop + dailyChart.plotHeight / 2 + 3"
                  text-anchor="start"
                >
                  50%
                </text>
                <text
                  class="mon-svg__axis-label"
                  :x="dailyChart.plotRight + 6"
                  :y="dailyChart.plotBottom + 3"
                  text-anchor="start"
                >
                  0%
                </text>

                <!-- Stacked Bars (ok + failed) & Interactive Hover Columns -->
                <g
                  v-for="pt in dailyChart.points"
                  :key="pt.date"
                  :class="{
                    'mon-svg__bar-col--active': activeDailyPoint?.date === pt.date,
                  }"
                  data-testid="daily-bar-group"
                  @mouseenter="hoveredDailyIndex = pt.index"
                  @mouseleave="hoveredDailyIndex = null"
                >
                  <rect
                    v-if="activeDailyPoint?.date === pt.date"
                    class="mon-svg__hover-guide"
                    :x="pt.x - 3"
                    :y="dailyChart.plotTop"
                    :width="pt.barWidth + 6"
                    :height="dailyChart.plotHeight"
                    rx="3"
                  />
                  <rect
                    v-if="pt.okHeight > 0"
                    class="mon-svg__bar-ok"
                    :x="pt.x"
                    :y="pt.okY"
                    :width="pt.barWidth"
                    :height="pt.okHeight"
                    rx="2"
                  />
                  <rect
                    v-if="pt.failedHeight > 0"
                    class="mon-svg__bar-failed"
                    :x="pt.x"
                    :y="pt.failedY"
                    :width="pt.barWidth"
                    :height="pt.failedHeight"
                    rx="2"
                  />
                  <rect
                    class="mon-svg__bar-hit"
                    :x="pt.x - 4"
                    :y="dailyChart.plotTop"
                    :width="pt.barWidth + 8"
                    :height="dailyChart.plotHeight"
                  />
                  <text
                    v-if="pt.showXLabel"
                    class="mon-svg__axis-label"
                    :x="pt.centerX"
                    :y="dailyChart.plotBottom + 16"
                    text-anchor="middle"
                  >
                    {{ pt.shortDate }}
                  </text>
                </g>

                <!-- Success Rate Polyline Path -->
                <path
                  v-if="dailyChart.ratePathD"
                  class="mon-svg__rate-line"
                  :d="dailyChart.ratePathD"
                  data-testid="daily-rate-path"
                />

                <!-- Success Rate Dots (filtered computed array for strict CSP) -->
                <circle
                  v-for="pt in dailyRatePoints"
                  :key="`rate-${pt.date}`"
                  class="mon-svg__rate-dot"
                  :class="{
                    'mon-svg__rate-dot--active':
                      activeDailyPoint?.date === pt.date,
                  }"
                  :cx="pt.centerX"
                  :cy="pt.rateY"
                  :r="activeDailyPoint?.date === pt.date ? 4 : 2.6"
                />
              </svg>
            </div>

            <div
              v-if="activeDailyPoint"
              class="mon-chart-detail"
              data-testid="daily-chart-detail"
            >
              <span class="mon-chart-detail__date">
                {{ activeDailyPoint.date }}
              </span>
              <div class="mon-chart-detail__metrics">
                <span>总量 <strong>{{ activeDailyPoint.total }}</strong></span>
                <span class="mon-text-ok">成功 {{ activeDailyPoint.ok }}</span>
                <span class="mon-text-danger">失败 {{ activeDailyPoint.failed }}</span>
                <span>
                  有效成功率 (SLA)
                  <strong>{{
                    formatRateValue(activeDailyPoint.effectiveSuccessRate)
                  }}</strong>
                </span>
                <span>
                  全量原始
                  <strong>{{
                    formatPercent(activeDailyPoint.ok, activeDailyPoint.total, 1)
                  }}</strong>
                </span>
                <span v-if="activeDailyPoint.syntheticProbeTotal > 0">
                  探针 {{ activeDailyPoint.syntheticProbeTotal }}
                </span>
                <span>缓存 {{ activeDailyPoint.cacheHits }}</span>
                <span>上海 {{ activeDailyPoint.shanghaiHits }}</span>
                <span>P95 {{ activeDailyPoint.p95Ms }}ms</span>
              </div>
            </div>
          </article>

          <!-- Hourly 24h Bar Chart -->
          <article class="mon-card mon-chart-card" data-testid="chart-hourly-trend">
            <div class="mon-card__header">
              <div class="mon-card__title-group">
                <h2 class="mon-card__title">近 24 小时请求波动</h2>
                <span class="mon-card__subtitle">
                  按小时粒度追踪近期流量尖峰与错误爆发时段（+08:00）
                </span>
              </div>
            </div>

            <div class="mon-chart-toolbar mon-chart-toolbar--split">
              <div class="mon-legend">
                <span class="mon-legend__item">
                  <span class="mon-legend__swatch mon-legend__swatch--ok" />
                  成功
                </span>
                <span class="mon-legend__item">
                  <span class="mon-legend__swatch mon-legend__swatch--failed" />
                  失败
                </span>
              </div>
              <span class="sp-badge sp-badge--muted mon-mono">24h · +08:00</span>
            </div>

            <div class="mon-svg-wrap">
              <svg
                class="mon-svg"
                :viewBox="`0 0 ${hourlyChart.width} ${hourlyChart.height}`"
                role="img"
                aria-label="近 24 小时请求波动柱状图"
              >
                <g v-for="tick in hourlyChart.yTicks" :key="tick.value">
                  <line
                    class="mon-svg__grid"
                    :x1="hourlyChart.plotLeft"
                    :x2="hourlyChart.plotRight"
                    :y1="tick.y"
                    :y2="tick.y"
                  />
                  <text
                    class="mon-svg__axis-label"
                    :x="hourlyChart.plotLeft - 6"
                    :y="tick.y + 3"
                    text-anchor="end"
                  >
                    {{ tick.label }}
                  </text>
                </g>

                <g
                  v-for="pt in hourlyChart.points"
                  :key="pt.hourStart"
                  :class="{
                    'mon-svg__bar-col--active':
                      activeHourlyPoint?.hourStart === pt.hourStart,
                  }"
                  data-testid="hourly-bar-group"
                  @mouseenter="hoveredHourlyIndex = pt.index"
                  @mouseleave="hoveredHourlyIndex = null"
                >
                  <rect
                    v-if="activeHourlyPoint?.hourStart === pt.hourStart"
                    class="mon-svg__hover-guide"
                    :x="pt.x - 2"
                    :y="hourlyChart.plotTop"
                    :width="pt.barWidth + 4"
                    :height="hourlyChart.plotHeight"
                    rx="3"
                  />
                  <rect
                    v-if="pt.okHeight > 0"
                    class="mon-svg__bar-ok"
                    :x="pt.x"
                    :y="pt.okY"
                    :width="pt.barWidth"
                    :height="pt.okHeight"
                    rx="2"
                  />
                  <rect
                    v-if="pt.failedHeight > 0"
                    class="mon-svg__bar-failed"
                    :x="pt.x"
                    :y="pt.failedY"
                    :width="pt.barWidth"
                    :height="pt.failedHeight"
                    rx="2"
                  />
                  <rect
                    class="mon-svg__bar-hit"
                    :x="pt.x - 3"
                    :y="hourlyChart.plotTop"
                    :width="pt.barWidth + 6"
                    :height="hourlyChart.plotHeight"
                  />
                  <text
                    v-if="pt.showXLabel"
                    class="mon-svg__axis-label"
                    :x="pt.centerX"
                    :y="hourlyChart.plotBottom + 16"
                    text-anchor="middle"
                  >
                    {{ pt.hourLabel }}
                  </text>
                </g>
              </svg>
            </div>

            <div
              v-if="activeHourlyPoint"
              class="mon-chart-detail"
              data-testid="hourly-chart-detail"
            >
              <span class="mon-chart-detail__date">
                {{ activeHourlyPoint.hourLabel }} 时段
              </span>
              <div class="mon-chart-detail__metrics">
                <span>总量 <strong>{{ activeHourlyPoint.total }}</strong></span>
                <span class="mon-text-ok">成功 {{ activeHourlyPoint.ok }}</span>
                <span class="mon-text-danger">失败 {{ activeHourlyPoint.failed }}</span>
                <span>
                  成功率
                  <strong>{{
                    formatPercent(activeHourlyPoint.ok, activeHourlyPoint.total, 1)
                  }}</strong>
                </span>
                <span>缓存命中 {{ activeHourlyPoint.cacheHits }}</span>
              </div>
            </div>
          </article>
        </section>

        <!-- ================================================================ -->
        <!-- Section 4: 平台每日解析健康度总览表 (5 Windows + Dual Rate + Sticky) -->
        <!-- ================================================================ -->
        <section class="mon-card" data-testid="section-platform-health">
          <div class="mon-card__header">
            <div class="mon-card__title-group">
              <h2 class="mon-card__title">平台解析健康度总览</h2>
              <span class="mon-card__subtitle">
                覆盖 18 个核心平台及长尾扩展平台，优先展示有效成功率（SLA 口径：剔除准入限流/4xx、作品无媒体与权限边界、未启用/运维禁用、反 SSRF 拦截、负缓存防穿透复用及已知出口受限；巡检探针仅作分层观测，不改写权威 SLA），保留全量原始账本对照
              </span>
            </div>

            <div class="mon-health-controls">
              <div
                v-if="healthRange !== 'since_start'"
                class="mon-seg"
                role="tablist"
                aria-label="流量视图切换"
                data-testid="health-traffic-view"
              >
                <button
                  v-for="tv in PLATFORM_TRAFFIC_VIEW_OPTIONS"
                  :key="tv.key"
                  type="button"
                  role="tab"
                  :aria-selected="healthTrafficView === tv.key"
                  class="mon-seg__btn"
                  :class="{ 'mon-seg__btn--active': healthTrafficView === tv.key }"
                  :data-testid="`health-traffic-${tv.key}`"
                  @click="healthTrafficView = tv.key"
                >
                  {{ tv.label }}
                </button>
              </div>
              <div
                v-if="healthRange === 'since_start'"
                class="mon-seg"
                role="tablist"
                aria-label="通道筛选"
                data-testid="health-channel-filter"
              >
                <button
                  v-for="ch in PLATFORM_CHANNEL_OPTIONS"
                  :key="ch.key"
                  type="button"
                  role="tab"
                  :aria-selected="healthChannelFilter === ch.key"
                  class="mon-seg__btn"
                  :class="{ 'mon-seg__btn--active': healthChannelFilter === ch.key }"
                  :data-testid="`health-channel-${ch.key}`"
                  @click="healthChannelFilter = ch.key"
                >
                  {{ ch.label }}
                </button>
              </div>
              <div class="mon-seg" role="tablist" aria-label="平台健康度时间窗口">
                <button
                  v-for="opt in HEALTH_RANGE_OPTIONS"
                  :key="opt.key"
                  type="button"
                  role="tab"
                  :aria-selected="healthRange === opt.key"
                  class="mon-seg__btn"
                  :class="{ 'mon-seg__btn--active': healthRange === opt.key }"
                  :data-testid="`health-range-${opt.key}`"
                  @click="healthRange = opt.key"
                >
                  {{ opt.label }}
                </button>
              </div>
            </div>
          </div>

          <div
            v-if="healthRange !== 'since_start' && healthTrafficView === 'organic'"
            class="mon-organic-banner"
            data-testid="health-organic-notice"
          >
            只读自然流量视图：基于未认证 User-Agent 启发式剔除巡检/冒烟探针，隐藏纯探针平台；含探针平台的缓存命中数已隐去以防口径混算，P95 / 冷解析 P95 仍为窗口全量延迟口径，不改写上方权威 SLA 与系统告警。
          </div>

          <div class="mon-table-wrap">
            <table class="mon-table mon-table--platform-health">
              <thead>
                <tr>
                  <th>
                    <button
                      type="button"
                      class="mon-sort-btn"
                      :class="{ 'mon-sort-btn--active': sortKey === 'platform' }"
                      @click="handleToggleSort('platform')"
                    >
                      <span>平台</span>
                      <span>{{ sortIndicator("platform") }}</span>
                    </button>
                  </th>
                  <th class="is-right">
                    <button
                      type="button"
                      class="mon-sort-btn"
                      :class="{ 'mon-sort-btn--active': sortKey === 'total' }"
                      @click="handleToggleSort('total')"
                    >
                      <span>总请求</span>
                      <span>{{ sortIndicator("total") }}</span>
                    </button>
                  </th>
                  <th class="is-right">
                    <button
                      type="button"
                      class="mon-sort-btn"
                      :class="{ 'mon-sort-btn--active': sortKey === 'ok' }"
                      @click="handleToggleSort('ok')"
                    >
                      <span>成功</span>
                      <span>{{ sortIndicator("ok") }}</span>
                    </button>
                  </th>
                  <th class="is-right">
                    <button
                      type="button"
                      class="mon-sort-btn"
                      :class="{ 'mon-sort-btn--active': sortKey === 'failed' }"
                      @click="handleToggleSort('failed')"
                    >
                      <span>失败</span>
                      <span>{{ sortIndicator("failed") }}</span>
                    </button>
                  </th>
                  <th>
                    <button
                      type="button"
                      class="mon-sort-btn"
                      :class="{
                        'mon-sort-btn--active':
                          sortKey === 'effectiveSuccessRate',
                      }"
                      data-testid="sort-effective-success-rate"
                      @click="handleToggleSort('effectiveSuccessRate')"
                    >
                      <span>有效成功率 (SLA)</span>
                      <span>{{ sortIndicator("effectiveSuccessRate") }}</span>
                    </button>
                  </th>
                  <th>
                    <button
                      type="button"
                      class="mon-sort-btn"
                      :class="{
                        'mon-sort-btn--active': sortKey === 'successRate',
                      }"
                      @click="handleToggleSort('successRate')"
                    >
                      <span>原始成功率</span>
                      <span>{{ sortIndicator("successRate") }}</span>
                    </button>
                  </th>
                  <th>主要错误码分布</th>
                  <th
                    class="is-right"
                    :title="
                      healthRange !== 'since_start' && healthTrafficView === 'organic'
                        ? '自然流量视图下，延迟分位数仍基于所选窗口内该平台全量请求（含探针）'
                        : undefined
                    "
                  >
                    <button
                      type="button"
                      class="mon-sort-btn"
                      :class="{ 'mon-sort-btn--active': sortKey === 'p95Ms' }"
                      @click="handleToggleSort('p95Ms')"
                    >
                      <span>{{
                        healthRange !== "since_start" && healthTrafficView === "organic"
                          ? "P95 延迟 (全量)"
                          : "P95 延迟"
                      }}</span>
                      <span>{{ sortIndicator("p95Ms") }}</span>
                    </button>
                  </th>
                  <th
                    class="is-right"
                    :title="
                      healthRange !== 'since_start' && healthTrafficView === 'organic'
                        ? '自然流量视图下，冷解析耗时仍基于所选窗口内该平台全量冷解析成功请求（分梯队参考基线：原生 Go P50≤1200/P95≤2500ms · 双节点 P50≤2200/P95≤3800ms · yt-dlp P50≤3000/P95≤5000ms）'
                        : '分梯队冷解析参考基线：原生 Go P50≤1200/P95≤2500ms · 双节点/高画质 P50≤2200/P95≤3800ms · yt-dlp P50≤3000/P95≤5000ms'
                    "
                  >
                    <button
                      type="button"
                      class="mon-sort-btn"
                      :class="{ 'mon-sort-btn--active': sortKey === 'coldP95Ms' }"
                      data-testid="sort-cold-p95"
                      @click="handleToggleSort('coldP95Ms')"
                    >
                      <span>{{
                        healthRange !== "since_start" && healthTrafficView === "organic"
                          ? "冷解析 P95 (全量)"
                          : "冷解析 P95"
                      }}</span>
                      <span>{{ sortIndicator("coldP95Ms") }}</span>
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="platformHealthRows.length === 0">
                  <td colspan="9" class="mon-empty-cell">
                    {{
                      healthRange !== "since_start" && healthTrafficView === "organic"
                        ? "所选时间窗口内暂无自然用户解析记录（仅存在探针流量或无流量）"
                        : "所选时间窗口内暂无平台解析记录"
                    }}
                  </td>
                </tr>
                <tr
                  v-for="row in platformHealthRows"
                  :key="row.platform"
                  data-testid="platform-health-row"
                  :data-platform="row.platform"
                >
                  <td>
                    <div class="mon-plat-cell">
                      <span class="mon-plat-cell__name">{{ row.label }}</span>
                      <div class="mon-plat-cell__sub">
                        <span class="mon-plat-cell__id">{{ row.platform }}</span>
                        <span
                          v-if="patrolByPlatform.get(row.platform)"
                          class="mon-patrol-inline"
                          :class="`mon-patrol-inline--${formatPatrolStatusBadge(patrolByPlatform.get(row.platform)!.status).tone}`"
                          :title="`最近巡检：${formatPatrolTimestamp(patrolByPlatform.get(row.platform)!.last_verified_at)} · ${patrolByPlatform.get(row.platform)!.code}（${describeMonitorErrorCode(patrolByPlatform.get(row.platform)!.code)}）`"
                          data-testid="platform-patrol-inline-badge"
                        >
                          巡检·{{ formatPatrolStatusBadge(patrolByPlatform.get(row.platform)!.status).label }}
                        </span>
                      </div>
                    </div>
                  </td>
                  <td class="is-right mon-mono">
                    <div>{{ row.total }}</div>
                    <div
                      v-if="row.cacheHits !== null && row.cacheHits > 0"
                      class="mon-patrol-sub"
                    >
                      缓存 {{ row.cacheHits }}
                    </div>
                  </td>
                  <td class="is-right mon-mono mon-text-ok">
                    {{ row.organicIncomplete ? "—" : row.ok }}
                  </td>
                  <td
                    class="is-right mon-mono"
                    :class="
                      !row.organicIncomplete && row.failed > 0
                        ? 'mon-text-danger'
                        : 'mon-text-muted'
                    "
                  >
                    {{ row.organicIncomplete ? "—" : row.failed }}
                  </td>
                  <td>
                    <div
                      class="mon-effective-cell"
                      :title="formatExclusionBreakdownTooltip(row.exclusionBreakdown)"
                    >
                      <svg
                        class="mon-rate-bar-svg"
                        viewBox="0 0 100 8"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        <rect
                          class="mon-bar-track"
                          x="0"
                          y="0"
                          width="100"
                          height="8"
                          rx="4"
                        />
                        <rect
                          class="mon-bar-fill"
                          :class="`mon-bar-fill--${rateToneClass(row.effectiveSuccessRate)}`"
                          x="0"
                          y="0"
                          :width="
                            row.effectiveSuccessRate !== null
                              ? Math.round(row.effectiveSuccessRate)
                              : 0
                          "
                          height="8"
                          rx="4"
                        />
                      </svg>
                      <span
                        class="mon-mono"
                        data-testid="platform-effective-rate"
                      >
                        {{ formatRateValue(row.effectiveSuccessRate) }}
                      </span>
                      <span
                        v-if="row.excludedCount > 0"
                        class="mon-effective-sub"
                      >
                        (-{{ row.excludedCount }})
                      </span>
                    </div>
                  </td>
                  <td>
                    <div class="mon-rate-cell">
                      <svg
                        class="mon-rate-bar-svg"
                        viewBox="0 0 100 8"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        <rect
                          class="mon-bar-track"
                          x="0"
                          y="0"
                          width="100"
                          height="8"
                          rx="4"
                        />
                        <rect
                          class="mon-bar-fill"
                          :class="`mon-bar-fill--${rateToneClass(row.successRate)}`"
                          x="0"
                          y="0"
                          :width="
                            row.successRate !== null
                              ? Math.round(row.successRate)
                              : 0
                          "
                          height="8"
                          rx="4"
                        />
                      </svg>
                      <span class="mon-mono">
                        {{ row.organicIncomplete ? "历史快照缺拆分" : formatPercent(row.ok, row.total, 1) }}
                      </span>
                    </div>
                  </td>
                  <td>
                    <div
                      v-if="row.topErrors.length > 0"
                      class="mon-error-tags"
                    >
                      <span
                        v-for="err in row.topErrors"
                        :key="err.code"
                        class="mon-err-tag"
                        :class="`mon-err-tag--${err.severity}`"
                        :title="`${err.code}：${describeMonitorErrorCode(err.code)}`"
                      >
                        {{ err.code }} ×{{ err.count }}
                      </span>
                    </div>
                    <span v-else class="mon-text-muted">—</span>
                  </td>
                  <td class="is-right mon-mono">
                    <div>{{ row.p95Ms !== null ? `${row.p95Ms} ms` : "—" }}</div>
                  </td>
                  <td
                    class="is-right mon-mono"
                    data-testid="platform-cold-p95"
                    :title="evaluatePlatformColdLatencySlo(row).tooltipText"
                  >
                    <div class="mon-cold-latency-main">
                      <span>{{ row.coldP95Ms !== null ? `${row.coldP95Ms} ms` : "—" }}</span>
                      <span
                        v-if="evaluatePlatformColdLatencySlo(row).status === 'warn'"
                        class="mon-cold-slo-badge"
                        data-testid="platform-cold-slo-warn"
                      >
                        {{ evaluatePlatformColdLatencySlo(row).badgeText }}
                      </span>
                    </div>
                    <div
                      v-if="row.coldP50Ms !== null"
                      class="mon-cold-latency-sub"
                      data-testid="platform-cold-p50"
                    >
                      P50 {{ row.coldP50Ms }} ms
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- ================================================================ -->
        <!-- Section 4.5: 平台能力持续巡检矩阵（只读，独立于 /api/stats）         -->
        <!-- ================================================================ -->
        <PlatformPatrolCard
          :patrol="patrol"
          :loading="patrolLoading"
          :unsupported="patrolUnsupported"
          :error-message="patrolError"
          @refresh="refreshPatrol()"
        />

        <!-- ================================================================ -->
        <!-- Section 4.6: 用户问题反馈（只读，独立于 /api/stats）                 -->
        <!-- ================================================================ -->
        <FeedbackInboxCard
          :inbox="feedbackInbox"
          :loading="feedbackLoading"
          :unsupported="feedbackUnsupported"
          :error-message="feedbackError"
          :screenshot-urls="feedbackScreenshotUrls"
          :screenshot-loading-ids="feedbackScreenshotLoading"
          :screenshot-errors="feedbackScreenshotErrors"
          @refresh="refreshFeedback()"
          @load-screenshot="handleLoadFeedbackScreenshot"
          @copy-contact="handleCopyFeedbackContact"
        />

        <!-- ================================================================ -->
        <!-- Section 5: 多 Key 调用统计表（严格脱敏）                            -->
        <!-- ================================================================ -->
        <section class="mon-card" data-testid="section-api-keys">
          <div class="mon-card__header">
            <div class="mon-card__title-group">
              <h2 class="mon-card__title">多 Key 调用统计（脱敏）</h2>
              <span class="mon-card__subtitle">
                仅展示 Key ID、角色、启停状态及实时配额消耗，不暴露任何令牌明文或哈希
              </span>
            </div>
            <span class="sp-badge sp-badge--muted">
              {{ apiKeyRows.length }} 个已注册 Key
            </span>
          </div>

          <div class="mon-table-wrap">
            <table class="mon-table">
              <thead>
                <tr>
                  <th>Key ID</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th class="is-right">总请求</th>
                  <th class="is-right">成功</th>
                  <th class="is-right">错误</th>
                  <th class="is-right">缓存命中</th>
                  <th class="is-right">限流 (429)</th>
                  <th class="is-right">越权 (401/403)</th>
                  <th class="is-right">并发与排队</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="apiKeyRows.length === 0">
                  <td colspan="10" class="mon-empty-cell">
                    未配置多 Key 清单（当前为单 DOKITOOL_OWNER_TOKEN 模式）
                  </td>
                </tr>
                <tr
                  v-for="keyRow in apiKeyRows"
                  :key="keyRow.id"
                  data-testid="api-key-row"
                  :data-key-id="keyRow.id"
                >
                  <td class="mon-mono">
                    <strong>{{ keyRow.id }}</strong>
                  </td>
                  <td>
                    <span
                      class="mon-role-badge"
                      :class="roleBadgeClass(keyRow.role)"
                    >
                      {{ keyRow.role }}
                    </span>
                  </td>
                  <td>
                    <span
                      class="sp-badge"
                      :class="
                        keyRow.enabled ? 'sp-badge--saved' : 'sp-badge--muted'
                      "
                    >
                      {{ keyRow.enabled ? "启用" : "停用" }}
                    </span>
                  </td>
                  <td class="is-right mon-mono">{{ keyRow.requests_total }}</td>
                  <td class="is-right mon-mono mon-text-ok">{{ keyRow.ok }}</td>
                  <td
                    class="is-right mon-mono"
                    :class="
                      keyRow.errors > 0 ? 'mon-text-danger' : 'mon-text-muted'
                    "
                  >
                    {{ keyRow.errors }}
                  </td>
                  <td class="is-right mon-mono">{{ keyRow.cache_hits }}</td>
                  <td
                    class="is-right mon-mono"
                    :class="
                      keyRow.rate_limited > 0
                        ? 'mon-text-danger'
                        : 'mon-text-muted'
                    "
                  >
                    {{ keyRow.rate_limited }}
                  </td>
                  <td
                    class="is-right mon-mono"
                    :class="
                      keyRow.unauthorized > 0
                        ? 'mon-text-danger'
                        : 'mon-text-muted'
                    "
                  >
                    {{ keyRow.unauthorized }}
                  </td>
                  <td class="is-right mon-mono">
                    <div>
                      {{ keyRow.active }} / {{ keyRow.concurrency_limit }}
                      <span v-if="keyRow.queued > 0" class="mon-text-muted">
                        (排队 {{ keyRow.queued }})
                      </span>
                    </div>
                    <div
                      v-if="keyRow.waited > 0 || keyRow.wait_ms_max > 0"
                      class="mon-patrol-sub"
                    >
                      等 {{ keyRow.waited }} · 最大 {{ keyRow.wait_ms_max }}ms
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </template>
    </main>
  </div>
</template>
