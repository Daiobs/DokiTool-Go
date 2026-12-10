<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import type { MediaItem, UnifiedMedia } from "../types/media";
import SidePanelBatchQueue from "./components/SidePanelBatchQueue.vue";
import SidePanelDownloads from "./components/SidePanelDownloads.vue";
import SidePanelHeader, {
  type PanelViewMode,
} from "./components/SidePanelHeader.vue";
import SidePanelResult from "./components/SidePanelResult.vue";
import SidePanelSettings from "./components/SidePanelSettings.vue";
import {
  type BackgroundToSidePanelBroadcast,
  type ConnectionCheckResult,
  type EffectiveExtensionLocale,
  type EnqueueDownloadItem,
  type EnqueueMultiPartItemsRequest,
  type ExtensionDownloadTask,
  type ExtensionLocaleMode,
  type ExtensionSettings,
  type ExtensionStateSnapshot,
  type MatchedPlatformUrl,
  type OwnerStatsResult,
  type PendingPanelIntent,
  type TabSyncState,
} from "./protocol";
import {
  computeOwnerTodayCapsuleSummary,
  type OwnerTodayCapsuleSummary,
} from "./ownerStatsCapsule";
import {
  DEFAULT_EXTENSION_SETTINGS,
  buildWorkFingerprint,
  consumePendingIntent,
} from "./storage";
import { resolveErrorGuidance, type ErrorGuidance } from "../core/media";
import { mergeMediaWarnings } from "../utils/mediaContract";
import {
  localizeExtensionError,
  localizeExtensionParseStageText,
  localizeExtensionPlatformLabel,
} from "./i18n";
import {
  applyExtensionLocale,
  applyExtensionTheme,
  createSidePanelBroadcastBridge,
  getNextExtensionTheme,
  openMonitorDashboardTab,
  openSafeHttpTab,
  readCachedExtensionLocale,
  readCachedExtensionTheme,
  resolveExtensionLocaleFromPreference,
  sendSidePanelRequest,
} from "./sidePanelHost";
import { extractParseUrlFromRefreshUrl } from "./targetContext";
import {
  mergeEnqueuedTasks,
  mergeMediaAttachmentsById,
} from "./uiTargetHelpers";
import {
  isSaveFilePickerSupported,
  promptSaveFileHandle,
  streamRoutesToFileHandle,
} from "../downloads/saveFilePicker";
import { isWhitelistedMediaUrl } from "./hostWhitelist";
import {
  extractActiveParseUrlsFromText,
  extractSupportedUrlsFromText,
  matchActiveParseUrl,
  matchSupportedPlatformUrl,
} from "./urlMatcher";

// ============================================================================
// Core Reactive State
// ============================================================================

const viewMode = ref<PanelViewMode>("single");
const settingsOpen = ref<boolean>(false);
const downloadsExpanded = ref<boolean>(false);

const settings = ref<ExtensionSettings>({
  ...DEFAULT_EXTENSION_SETTINGS,
  theme: readCachedExtensionTheme(),
  locale: readCachedExtensionLocale(),
});
const previewLocale = ref<EffectiveExtensionLocale | null>(null);
const effectiveLocale = computed<EffectiveExtensionLocale>(
  () =>
    previewLocale.value ??
    resolveExtensionLocaleFromPreference(settings.value.locale),
);
const isEn = computed<boolean>(() => effectiveLocale.value === "en");

watch(
  effectiveLocale,
  (loc) => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = loc;
    }
  },
  { immediate: true },
);
const connection = ref<ConnectionCheckResult | null>(null);
const tabSync = ref<TabSyncState | null>(null);
const tasks = ref<ExtensionDownloadTask[]>([]);
const savedWorkFingerprints = ref<string[]>([]);

// Single-link parse state
const urlInput = ref<string>("");
const isParsing = ref<boolean>(false);
const parseStageText = ref<string>("");
const parseError = ref<string>("");
const parseErrorCode = ref<string | undefined>(undefined);
const parseErrorStatus = ref<number | undefined>(undefined);
const parseErrorRetryable = ref<boolean | undefined>(undefined);
const parseErrorRetryAfter = ref<number | undefined>(undefined);
const activeMedia = ref<UnifiedMedia | null>(null);
const activeWorkFingerprint = ref<string>("");
const activeResultDedupeKey = ref<string>("");
const resultOrigin = ref<"tab" | "manual" | null>(null);

// Non-destructive sync banner when user is inspecting a manual result & switches tabs
const pendingTabSyncOffer = ref<MatchedPlatformUrl | null>(null);
let lastAutoParsedDedupeKey = "";
let parseGeneration = 0;

// Lazy episode resolve tracking
const resolvingItemIds = ref<Set<string>>(new Set());
const inFlightResolves = new Map<string, Promise<MediaItem | null>>();

// Batch mode state
const batchRawText = ref<string>("");
const activeBatchGroupId = ref<string>("");
const submittingBatch = ref<boolean>(false);

// Lightweight toast notification
const toast = ref<{
  message: string;
  tone: "success" | "error" | "info";
} | null>(null);
let toastTimer: ReturnType<typeof setTimeout> | null = null;

// Consumed intent deduplication so Port + GET_INITIAL_STATE + session storage never double-fire
const consumedIntentIds = new Set<string>();
let bridgeHandle: { dispose: () => void } | null = null;

// Read-only owner telemetry capsule state (silently populated ONLY on 200 OK)
const OWNER_STATS_THROTTLE_MS = 15_000;
const ownerStats = ref<OwnerStatsResult | null>(null);
const refreshingOwnerStats = ref<boolean>(false);
let ownerStatsGeneration = 0;
let lastOwnerStatsCredentialKey = "";
let lastOwnerStatsFetchAt = 0;

// ============================================================================
// Computed Derived State
// ============================================================================

const showOwnerStatsPill = computed<boolean>(() =>
  Boolean(settings.value.bearerToken.trim() && ownerStats.value),
);

const ownerTodaySummary = computed<OwnerTodayCapsuleSummary | null>(() =>
  ownerStats.value
    ? computeOwnerTodayCapsuleSummary(ownerStats.value.stats)
    : null,
);

function formatOwnerRatePct(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${Math.max(0, Math.min(100, rate)).toFixed(1)}%`;
}

const ownerDisplayRate = computed<number | null>(() => {
  const s = ownerTodaySummary.value;
  if (!s || s.total <= 0) return null;
  return s.effectiveSuccessRate;
});

const ownerTodayRateText = computed<string>(() =>
  formatOwnerRatePct(ownerDisplayRate.value),
);

const ownerTodayRateTone = computed<"ok" | "warn" | "danger" | "idle">(() => {
  const rate = ownerDisplayRate.value;
  if (rate === null) return "idle";
  if (rate >= 95) return "ok";
  if (rate >= 80) return "warn";
  return "danger";
});

const ownerShanghaiWorkers = computed<number>(() => {
  const workers = ownerStats.value?.stats.shanghai?.waiting_workers;
  return typeof workers === "number" && Number.isFinite(workers) && workers > 0
    ? Math.floor(workers)
    : 0;
});

const ownerShanghaiOnline = computed<boolean>(
  () => ownerShanghaiWorkers.value > 0,
);

const ownerMetricsTitle = computed<string>(() => {
  const s = ownerTodaySummary.value;
  if (!s) return isEn.value ? "Click to refresh stats" : "点击刷新统计";
  const effText = formatOwnerRatePct(s.effectiveSuccessRate);
  const rawText = formatOwnerRatePct(s.successRate);
  const sh = ownerStats.value?.stats.shanghai;
  if (isEn.value) {
    const shPart =
      !sh || sh.mode === "off"
        ? "Shanghai relay off"
        : `Shanghai (${sh.mode}) · ${ownerShanghaiWorkers.value} online`;
    if (s.rateBasis === "raw") {
      return `Raw rate ${rawText} (${s.ok} ok / ${s.failed} failed · open dashboard for SLA details) · ${shPart} · Click to refresh`;
    }
    return `Effective rate ${effText} (excluded ${s.excludedCount}) · Raw rate ${rawText} (${s.ok} ok / ${s.failed} failed) · ${shPart} · Click to refresh`;
  }
  const shPart =
    !sh || sh.mode === "off"
      ? "上海出口未启用"
      : `上海出口 (${sh.mode}) · 在线 ${ownerShanghaiWorkers.value} 节点`;
  if (s.rateBasis === "raw") {
    return `原始口径成功率 ${rawText}（成功 ${s.ok} / 失败 ${s.failed} · 有效率详情见大盘） · ${shPart} · 点击刷新`;
  }
  return `有效成功率 ${effText}（剔除限流/无效 ${s.excludedCount} 次） · 原始成功率 ${rawText}（成功 ${s.ok} / 失败 ${s.failed}） · ${shPart} · 点击刷新`;
});

const displayParseError = computed<string>(() =>
  localizeExtensionError(
    parseError.value,
    effectiveLocale.value,
    parseErrorCode.value,
  ),
);

const displayParseStageText = computed<string>(() =>
  localizeExtensionParseStageText(parseStageText.value, effectiveLocale.value),
);

const parseErrorGuidance = computed<ErrorGuidance | null>(() => {
  if (!parseError.value) return null;
  return resolveErrorGuidance({
    code: parseErrorCode.value,
    status: parseErrorStatus.value,
    retryable: parseErrorRetryable.value,
    retryAfterSeconds: parseErrorRetryAfter.value,
    message: displayParseError.value,
    locale: effectiveLocale.value,
    client: "extension",
  });
});

function displayMatchedPlatform(
  matched: Pick<MatchedPlatformUrl, "platform" | "platformLabel" | "isGeneric">,
): string {
  if (!isEn.value) return matched.platformLabel;
  return matched.isGeneric
    ? localizeExtensionPlatformLabel(matched.platformLabel, "en")
    : localizeExtensionPlatformLabel(matched.platform || matched.platformLabel, "en");
}

const parseErrorOriginalUrl = computed<string>(() => {
  const raw = urlInput.value.trim();
  if (!raw) return "";
  return /^https?:\/\//i.test(raw) ? raw : "";
});

const isCurrentWorkSaved = computed<boolean>(() =>
  Boolean(
    activeWorkFingerprint.value &&
      savedWorkFingerprints.value.includes(activeWorkFingerprint.value),
  ),
);

const batchUrlPreviewCount = computed<number>(() => {
  if (!batchRawText.value.trim()) return 0;
  return extractActiveParseUrlsFromText(batchRawText.value).items.length;
});

const currentTabMatched = computed<MatchedPlatformUrl | null>(
  () => tabSync.value?.matched ?? null,
);

const showOneClickCurrentTabBtn = computed<boolean>(() => {
  const matched = currentTabMatched.value;
  if (!matched || matched.isLikelyFeedOrHome) return false;
  if (!settings.value.autoFollowTab) {
    return (
      !activeMedia.value ||
      activeResultDedupeKey.value !== matched.dedupeKey ||
      Boolean(parseError.value)
    );
  }
  return false;
});

// ============================================================================
// Notification & Owner Telemetry Helpers
// ============================================================================

function showToast(
  message: string,
  tone: "success" | "error" | "info" = "info",
) {
  toast.value = { message, tone };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = null;
  }, 2600);
}

async function refreshOwnerStatsSilently(options?: {
  force?: boolean;
  manual?: boolean;
  targetSettings?: ExtensionSettings;
}) {
  const target = options?.targetSettings ?? settings.value;
  const token = target.bearerToken.trim();
  const apiBaseUrl = target.apiBaseUrl.trim();
  if (!token) {
    ownerStatsGeneration += 1;
    lastOwnerStatsCredentialKey = "";
    lastOwnerStatsFetchAt = 0;
    ownerStats.value = null;
    refreshingOwnerStats.value = false;
    return;
  }

  const credKey = `${apiBaseUrl}|${token}`;
  const now = Date.now();
  const credentialsChanged = credKey !== lastOwnerStatsCredentialKey;
  if (
    !options?.force &&
    !credentialsChanged &&
    now - lastOwnerStatsFetchAt < OWNER_STATS_THROTTLE_MS
  ) {
    return;
  }

  if (credentialsChanged) {
    ownerStats.value = null;
  }
  lastOwnerStatsCredentialKey = credKey;
  lastOwnerStatsFetchAt = now;
  const myGen = ++ownerStatsGeneration;
  if (options?.manual) {
    refreshingOwnerStats.value = true;
  }

  try {
    const rpc = await sendSidePanelRequest({ type: "FETCH_OWNER_STATS" });
    if (myGen !== ownerStatsGeneration) return;
    if (!settings.value.bearerToken.trim()) {
      ownerStats.value = null;
      return;
    }
    if (rpc.ok) {
      ownerStats.value = rpc.data;
    } else if (!options?.manual || rpc.status === 401) {
      ownerStats.value = null;
    }
  } catch {
    if (myGen === ownerStatsGeneration && !options?.manual) {
      ownerStats.value = null;
    }
  } finally {
    if (myGen === ownerStatsGeneration && options?.manual) {
      refreshingOwnerStats.value = false;
    }
  }
}

function handleManualRefreshOwnerStats() {
  if (refreshingOwnerStats.value) return;
  void refreshOwnerStatsSilently({ force: true, manual: true });
}

function handleOpenMonitorDashboard() {
  void openMonitorDashboardTab(settings.value.apiBaseUrl);
}

// ============================================================================
// Core Parse & Sync Engine
// ============================================================================

function extractFirstSupportedUrl(rawText: string): MatchedPlatformUrl | null {
  const direct = matchSupportedPlatformUrl(rawText.trim());
  if (direct) return direct;
  const extracted = extractSupportedUrlsFromText(rawText);
  return extracted.items[0] ?? null;
}

function extractFirstActiveParseUrl(
  rawText: string,
): MatchedPlatformUrl | null {
  const direct = matchActiveParseUrl(rawText.trim());
  if (direct) return direct;
  const extracted = extractActiveParseUrlsFromText(rawText);
  return (
    extracted.items.find((item) => !item.isGeneric) ??
    extracted.items[0] ??
    null
  );
}

function hasActiveDownloadTasks(): boolean {
  return tasks.value.some(
    (t) =>
      t.status === "queued" ||
      t.status === "parsing" ||
      t.status === "downloading" ||
      t.status === "muxing" ||
      t.status === "saving",
  );
}

function collapseDownloadsIfIdle() {
  if (downloadsExpanded.value && !hasActiveDownloadTasks()) {
    downloadsExpanded.value = false;
  }
}

async function runParseUrl(
  rawCandidate: string,
  origin: "tab" | "manual",
  options?: { forceRefresh?: boolean },
) {
  const matched =
    origin === "tab"
      ? extractFirstSupportedUrl(rawCandidate)
      : extractFirstActiveParseUrl(rawCandidate);
  if (!matched) {
    parseGeneration += 1;
    inFlightResolves.clear();
    resolvingItemIds.value = new Set();
    isParsing.value = false;
    parseStageText.value = "";
    activeMedia.value = null;
    activeWorkFingerprint.value = "";
    activeResultDedupeKey.value = "";
    parseErrorCode.value = "INVALID_INPUT";
    parseErrorStatus.value = 400;
    parseErrorRetryAfter.value = undefined;
    parseError.value =
      origin === "tab"
        ? "未识别到支持的 18 个核心平台链接（本地隐私保护：未向后端发送任何请求）"
        : "未识别到有效的公开媒体链接（已本地拦截内网、IP 与浏览器内部地址）";
    return;
  }

  collapseDownloadsIfIdle();
  const isSameWorkRefresh = Boolean(
    activeMedia.value &&
      (options?.forceRefresh || activeResultDedupeKey.value === matched.dedupeKey),
  );
  if (!isSameWorkRefresh) {
    activeMedia.value = null;
    activeWorkFingerprint.value = "";
    activeResultDedupeKey.value = "";
  }
  const myGen = ++parseGeneration;
  inFlightResolves.clear();
  resolvingItemIds.value = new Set();
  isParsing.value = true;
  parseStageText.value = "";
  parseError.value = "";
  parseErrorCode.value = undefined;
  parseErrorStatus.value = undefined;
  parseErrorRetryable.value = undefined;
  parseErrorRetryAfter.value = undefined;
  urlInput.value = matched.url;
  if (origin === "tab") {
    lastAutoParsedDedupeKey = matched.dedupeKey;
    pendingTabSyncOffer.value = null;
  }

  const rpc = await sendSidePanelRequest({
    type: "PARSE_URL",
    url: matched.url,
    locale: effectiveLocale.value,
    ...(options?.forceRefresh ? { forceRefresh: true } : {}),
  });

  if (myGen !== parseGeneration) return;
  isParsing.value = false;
  parseStageText.value = "";

  if (!rpc.ok) {
    parseError.value = rpc.error || "解析失败，请稍后重试";
    parseErrorCode.value = rpc.code;
    parseErrorStatus.value = rpc.status;
    parseErrorRetryable.value = rpc.retryable;
    parseErrorRetryAfter.value = rpc.retryAfterSeconds;
    return;
  }

  collapseDownloadsIfIdle();
  activeMedia.value = rpc.data.media;
  activeWorkFingerprint.value =
    rpc.data.workFingerprint || buildWorkFingerprint(rpc.data.media);
  activeResultDedupeKey.value = rpc.data.matched?.dedupeKey || matched.dedupeKey;
  resultOrigin.value = origin;
  if (
    rpc.data.isSaved &&
    activeWorkFingerprint.value &&
    !savedWorkFingerprints.value.includes(activeWorkFingerprint.value)
  ) {
    savedWorkFingerprints.value = [
      activeWorkFingerprint.value,
      ...savedWorkFingerprints.value,
    ];
  }
  if (settings.value.bearerToken.trim()) {
    void refreshOwnerStatsSilently();
  }
}

function handleManualSubmit() {
  if (!urlInput.value.trim()) {
    showToast(
      isEn.value
        ? "Paste or enter a post share link first"
        : "请先粘贴或输入作品分享链接",
      "info",
    );
    return;
  }
  pendingTabSyncOffer.value = null;
  void runParseUrl(urlInput.value, "manual");
}

async function handlePasteAndParse() {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) {
        showToast(isEn.value ? "Clipboard is empty" : "剪贴板为空", "info");
        return;
      }
      urlInput.value = clip;
      pendingTabSyncOffer.value = null;
      void runParseUrl(clip, "manual");
      return;
    }
  } catch {
    // Clipboard blocked
  }
  showToast(
    isEn.value
      ? "Press Cmd+V / Ctrl+V inside the input box"
      : "请在输入框内按 Cmd+V / Ctrl+V 粘贴",
    "info",
  );
}

function handleClearInput() {
  urlInput.value = "";
  parseError.value = "";
  parseErrorCode.value = undefined;
  parseErrorStatus.value = undefined;
  parseErrorRetryable.value = undefined;
  parseErrorRetryAfter.value = undefined;
}

function handleParseCurrentTabClick() {
  const matched = currentTabMatched.value;
  if (!matched) return;
  pendingTabSyncOffer.value = null;
  void runParseUrl(matched.url, "tab");
}

function handleAcceptTabSyncOffer() {
  const offer = pendingTabSyncOffer.value;
  pendingTabSyncOffer.value = null;
  if (!offer) return;
  void runParseUrl(offer.url, "tab");
}

function handleRefreshCurrentResult() {
  const targetUrl =
    urlInput.value.trim() || activeMedia.value?.source_url || "";
  if (!targetUrl) return;
  void runParseUrl(targetUrl, resultOrigin.value ?? "manual", {
    forceRefresh: true,
  });
}

// Evaluate tabSync updates with smart non-destructive manual result protection
function evaluateTabSync(nextTabSync: TabSyncState | null) {
  tabSync.value = nextTabSync;
  const matched = nextTabSync?.matched ?? null;

  if (!matched || matched.isLikelyFeedOrHome) {
    pendingTabSyncOffer.value = null;
    return;
  }

  if (!settings.value.autoFollowTab) {
    pendingTabSyncOffer.value = null;
    if (!urlInput.value.trim() && !activeMedia.value) {
      urlInput.value = matched.url;
    }
    return;
  }

  // User has an active manually pasted result for a DIFFERENT work -> protect it!
  if (
    resultOrigin.value === "manual" &&
    activeMedia.value !== null &&
    activeResultDedupeKey.value !== matched.dedupeKey
  ) {
    pendingTabSyncOffer.value = matched;
    return;
  }

  pendingTabSyncOffer.value = null;
  if (
    lastAutoParsedDedupeKey === matched.dedupeKey &&
    (isParsing.value ||
      (activeMedia.value !== null &&
        activeResultDedupeKey.value === matched.dedupeKey))
  ) {
    return;
  }

  void runParseUrl(matched.url, "tab");
}

async function handlePendingIntent(intent: PendingPanelIntent | null) {
  if (!intent || !intent.intentId) return;
  if (consumedIntentIds.has(intent.intentId)) return;
  consumedIntentIds.add(intent.intentId);

  // Acknowledge consumption in both background & session storage
  void sendSidePanelRequest({
    type: "CONSUME_INTENT",
    intentId: intent.intentId,
  });
  void consumePendingIntent(intent.intentId).catch(() => undefined);

  if (intent.mode !== "inspect" || !intent.url) {
    return;
  }

  settingsOpen.value = false;
  viewMode.value = "single";
  pendingTabSyncOffer.value = null;
  urlInput.value = intent.url;

  const matchedIntent = extractFirstActiveParseUrl(intent.url);
  const isSameAsTab =
    Boolean(matchedIntent) &&
    !matchedIntent?.isGeneric &&
    matchedIntent?.dedupeKey === tabSync.value?.matched?.dedupeKey;
  await runParseUrl(intent.url, isSameAsTab ? "tab" : "manual");
}

let snapshotConfirmedEmptyIntent = false;
type HeaderToggleKey = "locale" | "theme" | "autoFollowTab";
let headerSettingsResetEpoch = 0;
let headerSettingsFlushing = false;
const inFlightHeaderKeys = new Set<HeaderToggleKey>();
const queuedHeaderPatches: Partial<Pick<ExtensionSettings, HeaderToggleKey>> = {};
const lastCommittedHeader: Pick<ExtensionSettings, HeaderToggleKey> = {
  locale: settings.value.locale,
  theme: settings.value.theme,
  autoFollowTab: settings.value.autoFollowTab,
};

function isHeaderKeyPending(key: HeaderToggleKey): boolean {
  return inFlightHeaderKeys.has(key) || queuedHeaderPatches[key] !== undefined;
}

function applySnapshot(snapshot: ExtensionStateSnapshot) {
  const prevToken = settings.value.bearerToken.trim();
  const prevUrl = settings.value.apiBaseUrl.trim();
  lastCommittedHeader.locale = snapshot.settings.locale;
  lastCommittedHeader.theme = snapshot.settings.theme;
  lastCommittedHeader.autoFollowTab = snapshot.settings.autoFollowTab;
  const mergedSettings: ExtensionSettings = {
    ...snapshot.settings,
    ...(isHeaderKeyPending("locale") ? { locale: settings.value.locale } : {}),
    ...(isHeaderKeyPending("theme") ? { theme: settings.value.theme } : {}),
    ...(isHeaderKeyPending("autoFollowTab")
      ? { autoFollowTab: settings.value.autoFollowTab }
      : {}),
  };
  settings.value = mergedSettings;
  applyExtensionLocale(mergedSettings.locale);
  applyExtensionTheme(mergedSettings.theme);
  tasks.value = [...snapshot.tasks];
  savedWorkFingerprints.value = [...snapshot.savedWorkFingerprints];
  if (snapshot.connection !== undefined) {
    connection.value = snapshot.connection ?? null;
  }
  const nextToken = snapshot.settings.bearerToken.trim();
  const nextUrl = snapshot.settings.apiBaseUrl.trim();
  if (!nextToken) {
    void refreshOwnerStatsSilently({ targetSettings: snapshot.settings });
  } else if (
    nextToken !== prevToken ||
    nextUrl !== prevUrl ||
    ownerStats.value === null
  ) {
    void refreshOwnerStatsSilently({ targetSettings: snapshot.settings });
  }
  if (snapshot.pendingIntent) {
    snapshotConfirmedEmptyIntent = false;
    tabSync.value = snapshot.tabSync;
    void handlePendingIntent(snapshot.pendingIntent);
  } else {
    snapshotConfirmedEmptyIntent = true;
    evaluateTabSync(snapshot.tabSync);
  }
}

function handleBackgroundBroadcast(msg: BackgroundToSidePanelBroadcast) {
  switch (msg.type) {
    case "STATE_SNAPSHOT":
      applySnapshot(msg.snapshot);
      break;
    case "TASKS_UPDATED":
      tasks.value = [...msg.tasks];
      if (msg.savedWorkFingerprints) {
        savedWorkFingerprints.value = [...msg.savedWorkFingerprints];
      }
      break;
    case "TAB_SYNC_UPDATED":
      evaluateTabSync(msg.tabSync);
      break;
    case "PANEL_INTENT":
      void handlePendingIntent(msg.intent);
      break;
    case "PARSE_PROGRESS":
      if (isParsing.value) {
        parseStageText.value = msg.statusText;
      }
      break;
  }
}

// ============================================================================
// Header / Settings / Lazy Resolve / Download Task Handlers
// ============================================================================

function headerToggleErrorFallback(keys: HeaderToggleKey[]): string {
  if (keys.length === 1) {
    if (keys[0] === "autoFollowTab") {
      return isEn.value
        ? "Failed to update tab auto-follow"
        : "更新自动跟随开关失败";
    }
    if (keys[0] === "theme") {
      return isEn.value ? "Failed to switch theme" : "切换主题失败";
    }
    return isEn.value ? "Failed to switch language" : "切换语言失败";
  }
  return isEn.value ? "Failed to update settings" : "更新设置失败";
}

async function flushHeaderSettingsQueue() {
  if (headerSettingsFlushing) return;
  headerSettingsFlushing = true;
  try {
    while (true) {
      const patchKeys = (
        Object.keys(queuedHeaderPatches) as HeaderToggleKey[]
      ).filter((k) => queuedHeaderPatches[k] !== undefined);
      if (patchKeys.length === 0) return;

      const batchPatch: Partial<Pick<ExtensionSettings, HeaderToggleKey>> = {};
      inFlightHeaderKeys.clear();
      for (const key of patchKeys) {
        (batchPatch as Record<string, unknown>)[key] = queuedHeaderPatches[key];
        delete queuedHeaderPatches[key];
        inFlightHeaderKeys.add(key);
      }
      const batchEpoch = headerSettingsResetEpoch;

      const rpc = await sendSidePanelRequest({
        type: "UPDATE_SETTINGS",
        patch: batchPatch,
      });

      // Superseded by a Settings drawer save: abort silently without touching UI
      if (batchEpoch !== headerSettingsResetEpoch) {
        return;
      }

      inFlightHeaderKeys.clear();
      const hasMoreQueued = (
        Object.keys(queuedHeaderPatches) as HeaderToggleKey[]
      ).some((k) => queuedHeaderPatches[k] !== undefined);

      if (rpc.ok) {
        for (const key of patchKeys) {
          (lastCommittedHeader as Record<string, unknown>)[key] =
            rpc.data.settings[key];
        }
        const merged: ExtensionSettings = {
          ...rpc.data.settings,
          ...(queuedHeaderPatches.locale !== undefined
            ? { locale: settings.value.locale }
            : {}),
          ...(queuedHeaderPatches.theme !== undefined
            ? { theme: settings.value.theme }
            : {}),
          ...(queuedHeaderPatches.autoFollowTab !== undefined
            ? { autoFollowTab: settings.value.autoFollowTab }
            : {}),
        };
        settings.value = merged;
        applyExtensionLocale(merged.locale);
        applyExtensionTheme(merged.theme);
        if (
          patchKeys.includes("autoFollowTab") &&
          queuedHeaderPatches.autoFollowTab === undefined
        ) {
          if (merged.autoFollowTab) {
            evaluateTabSync(tabSync.value);
          } else {
            pendingTabSyncOffer.value = null;
          }
        }
      } else {
        const rolledBack: ExtensionSettings = { ...settings.value };
        const failedKeys: HeaderToggleKey[] = [];
        for (const key of patchKeys) {
          if (queuedHeaderPatches[key] === undefined) {
            if (key === "locale") {
              rolledBack.locale = lastCommittedHeader.locale;
            } else if (key === "theme") {
              rolledBack.theme = lastCommittedHeader.theme;
            } else {
              rolledBack.autoFollowTab = lastCommittedHeader.autoFollowTab;
            }
            failedKeys.push(key);
          }
        }
        if (failedKeys.length > 0) {
          settings.value = rolledBack;
          if (failedKeys.includes("locale")) {
            applyExtensionLocale(rolledBack.locale);
          }
          if (failedKeys.includes("theme")) {
            applyExtensionTheme(rolledBack.theme);
          }
          showToast(
            localizeExtensionError(rpc.error, effectiveLocale.value) ||
              headerToggleErrorFallback(failedKeys),
            "error",
          );
        }
      }

      if (!hasMoreQueued) return;
    }
  } finally {
    inFlightHeaderKeys.clear();
    headerSettingsFlushing = false;
  }
}

async function enqueueHeaderSettingToggle<K extends HeaderToggleKey>(
  key: K,
  nextValue: ExtensionSettings[K],
) {
  if (!isHeaderKeyPending(key)) {
    (lastCommittedHeader as Record<string, unknown>)[key] = settings.value[key];
  }
  settings.value = { ...settings.value, [key]: nextValue };
  if (key === "locale") {
    previewLocale.value = null;
    applyExtensionLocale(nextValue as ExtensionLocaleMode);
  } else if (key === "theme") {
    applyExtensionTheme(nextValue as ExtensionSettings["theme"]);
  }
  (queuedHeaderPatches as Record<string, unknown>)[key] = nextValue;
  await flushHeaderSettingsQueue();
}

async function handleToggleAutoFollowHeader() {
  const nextVal = !settings.value.autoFollowTab;
  await enqueueHeaderSettingToggle("autoFollowTab", nextVal);
}

async function handleCycleThemeHeader() {
  const nextTheme = getNextExtensionTheme(settings.value.theme);
  await enqueueHeaderSettingToggle("theme", nextTheme);
}

async function handleToggleLocaleHeader() {
  const nextLocale: ExtensionLocaleMode =
    effectiveLocale.value === "en" ? "zh-CN" : "en";
  await enqueueHeaderSettingToggle("locale", nextLocale);
}

function handleSettingsSaved(nextSettings: ExtensionSettings) {
  const prevToken = settings.value.bearerToken.trim();
  const prevUrl = settings.value.apiBaseUrl.trim();
  headerSettingsResetEpoch += 1;
  inFlightHeaderKeys.clear();
  delete queuedHeaderPatches.locale;
  delete queuedHeaderPatches.theme;
  delete queuedHeaderPatches.autoFollowTab;
  lastCommittedHeader.locale = nextSettings.locale;
  lastCommittedHeader.theme = nextSettings.theme;
  lastCommittedHeader.autoFollowTab = nextSettings.autoFollowTab;
  previewLocale.value = null;
  settings.value = { ...nextSettings };
  applyExtensionTheme(nextSettings.theme);
  applyExtensionLocale(nextSettings.locale);
  const nextToken = nextSettings.bearerToken.trim();
  const nextUrl = nextSettings.apiBaseUrl.trim();
  if (!nextToken) {
    void refreshOwnerStatsSilently({ targetSettings: nextSettings });
  } else if (nextToken !== prevToken || nextUrl !== prevUrl) {
    void refreshOwnerStatsSilently({
      force: true,
      targetSettings: nextSettings,
    });
  }
  if (settings.value.autoFollowTab) {
    evaluateTabSync(tabSync.value);
  } else {
    pendingTabSyncOffer.value = null;
  }
}

function handleLazyItemResolve(
  item: MediaItem,
  done: (resolved: MediaItem | null) => void,
) {
  if (!activeMedia.value || item.state === "unavailable") {
    done(item);
    return;
  }
  const resolveUrl = item.resolve_url?.trim() || "";
  const refreshFallbackUrl = !resolveUrl
    ? item.source_url?.trim() ||
      activeMedia.value.source_url?.trim() ||
      extractParseUrlFromRefreshUrl(activeMedia.value.refresh_url)
    : "";
  if (!resolveUrl && !refreshFallbackUrl) {
    done(item);
    return;
  }
  const startGen = parseGeneration;
  const resolveKey = `${startGen}:${item.id}`;
  const existing = inFlightResolves.get(resolveKey);
  if (existing) {
    void existing.then(done);
    return;
  }

  const platform = activeMedia.value.platform;

  const nextSet = new Set(resolvingItemIds.value);
  nextSet.add(item.id);
  resolvingItemIds.value = nextSet;

  let promise: Promise<MediaItem | null> | null = null;
  promise = (async (): Promise<MediaItem | null> => {
    try {
      const rpc = resolveUrl
        ? await sendSidePanelRequest({
            type: "RESOLVE_LAZY_ITEM",
            resolveUrl,
            platform,
            locale: effectiveLocale.value,
          })
        : await sendSidePanelRequest({
            type: "PARSE_URL",
            url: refreshFallbackUrl,
            locale: effectiveLocale.value,
          });
      if (startGen !== parseGeneration) {
        return null;
      }
      if (!rpc.ok) {
        showToast(
          localizeExtensionError(rpc.error, effectiveLocale.value) ||
            (isEn.value ? "Failed to resolve episode" : "分集解析失败"),
          "error",
        );
        return null;
      }
      const exactResolved = rpc.data.media.items.find(
        (cand) => cand.id === item.id,
      );
      const rawResolvedItem =
        exactResolved ??
        (resolveUrl
          ? rpc.data.media.items[0] ?? null
          : rpc.data.media.items.length === 1 &&
              rpc.data.media.items[0].type === item.type
            ? { ...rpc.data.media.items[0], id: item.id }
            : null);
      const resolvedItem: MediaItem | null =
        rawResolvedItem &&
        (!rawResolvedItem.state || rawResolvedItem.state === "ready") &&
        resolveUrl &&
        !rawResolvedItem.resolve_url
          ? { ...rawResolvedItem, resolve_url: resolveUrl }
          : rawResolvedItem;
      if (resolvedItem && activeMedia.value) {
        const mergedAttachments = mergeMediaAttachmentsById(
          activeMedia.value.attachments,
          rpc.data.media.attachments,
        );
        const mergedWarnings = mergeMediaWarnings(
          activeMedia.value.warnings,
          rpc.data.media.warnings,
        );
        activeMedia.value = {
          ...activeMedia.value,
          items: activeMedia.value.items.map((old) =>
            old.id === item.id ? resolvedItem : old,
          ),
          ...(mergedAttachments ? { attachments: mergedAttachments } : {}),
          ...(mergedWarnings?.length ? { warnings: mergedWarnings } : {}),
        };
      }
      return resolvedItem;
    } finally {
      if (inFlightResolves.get(resolveKey) === promise) {
        inFlightResolves.delete(resolveKey);
      }
      if (startGen === parseGeneration) {
        const cleanSet = new Set(resolvingItemIds.value);
        cleanSet.delete(item.id);
        resolvingItemIds.value = cleanSet;
      }
    }
  })();

  inFlightResolves.set(resolveKey, promise);
  void promise.then(done);
}

async function handleEnqueueDownloads(payload: {
  items: EnqueueDownloadItem[];
  groupBatchId?: string;
  completionNotice?: { message: string; tone?: "success" | "error" | "info" };
}) {
  if (!payload.items.length) return;
  // Spec B.3 §4: Optional system Save-As streaming direct write for single direct files.
  // Must prompt synchronously under the click gesture before any unrelated await.
  if (
    settings.value.useSaveFilePicker &&
    !payload.groupBatchId &&
    payload.items.length === 1 &&
    payload.items[0].spec.kind === "direct_file" &&
    payload.items[0].spec.routes.length > 0 &&
    isSaveFilePickerSupported()
  ) {
    const single = payload.items[0];
    const effectiveAllowedOrigins = Array.from(
      new Set(
        [
          single.spec.apiOrigin,
          ...(single.spec.extraAllowedOrigins || []),
        ].filter((origin): origin is string => Boolean(origin && origin.trim())),
      ),
    );
    const validateWhitelistedUrl = (u: string): boolean =>
      isWhitelistedMediaUrl(u, effectiveAllowedOrigins).allowed;
    const whitelistedRoutes = single.spec.routes.filter(validateWhitelistedUrl);
    if (whitelistedRoutes.length > 0) {
      const promptRes = await promptSaveFileHandle(
        single.spec.filename,
        single.spec.mimeType,
      );
      if (promptRes.status === "cancelled") {
        showToast(isEn.value ? "Save As cancelled" : "已取消另存为", "info");
        return;
      }
      if (promptRes.status === "granted") {
        showToast(
          isEn.value
            ? "Streaming directly via Save As…"
            : "正在通过系统另存为流式直写...",
          "info",
        );
        try {
          await streamRoutesToFileHandle({
            handle: promptRes.handle,
            routes: whitelistedRoutes,
            validateUrl: validateWhitelistedUrl,
          });
          showToast(
            isEn.value
              ? `Saved directly: ${promptRes.suggestedName}`
              : `已直写保存：${promptRes.suggestedName}`,
            "success",
          );
          return;
        } catch {
          showToast(
            isEn.value
              ? "Direct stream limited — falling back to background queue"
              : "流式直写受限，已自动回退后台队列保存",
            "info",
          );
        }
      }
    }
  }
  const rpc = await sendSidePanelRequest({
    type: "ENQUEUE_DOWNLOADS",
    items: payload.items,
    ...(payload.groupBatchId ? { groupBatchId: payload.groupBatchId } : {}),
  });
  if (!rpc.ok) {
    showToast(
      localizeExtensionError(rpc.error, effectiveLocale.value) ||
        (isEn.value ? "Failed to enqueue download" : "提交下载任务失败"),
      "error",
    );
    return;
  }
  tasks.value = mergeEnqueuedTasks(tasks.value, rpc.data.tasks);
  downloadsExpanded.value = true;
  if (payload.completionNotice?.message) {
    showToast(
      payload.completionNotice.message,
      payload.completionNotice.tone || "info",
    );
  } else {
    showToast(
      payload.items.length > 1
        ? isEn.value
          ? `Added ${payload.items.length} files to background download queue`
          : `已将 ${payload.items.length} 个文件加入后台落盘队列`
        : isEn.value
          ? "Background download started (safe to close side panel)"
          : "已开始后台下载（关闭侧边栏不影响落盘）",
      "success",
    );
  }
}

async function handleEnqueueMultiPart(
  payload: Omit<EnqueueMultiPartItemsRequest, "type">,
) {
  if (!payload.items.length) return;
  const rpc = await sendSidePanelRequest({
    type: "ENQUEUE_MULTIPART_ITEMS",
    ...payload,
  });
  if (!rpc.ok) {
    showToast(
      localizeExtensionError(rpc.error, effectiveLocale.value) ||
        (isEn.value
          ? "Failed to enqueue multi-part queue"
          : "提交多P后台队列失败"),
      "error",
    );
    return;
  }
  tasks.value = mergeEnqueuedTasks(tasks.value, rpc.data.tasks);
  downloadsExpanded.value = true;
  showToast(
    isEn.value
      ? `Queued ${rpc.data.tasks.length} episodes in background (safe to close side panel)`
      : `已将 ${rpc.data.tasks.length} 个分集加入后台流式队列（关闭侧边栏不断流）`,
    "success",
  );
}

async function handleSubmitBatchUrls(urls: string[]) {
  if (!urls.length || submittingBatch.value) return;
  submittingBatch.value = true;
  try {
    const rpc = await sendSidePanelRequest({
      type: "ENQUEUE_BATCH_URLS",
      urls,
      qualityPreference: settings.value.qualityPreference,
      batchSaveMode: settings.value.batchSaveMode,
      subfolderPrefix: settings.value.subfolderPrefix,
    });
    if (!rpc.ok) {
      showToast(
        localizeExtensionError(rpc.error, effectiveLocale.value) ||
          (isEn.value ? "Failed to submit batch queue" : "提交批量队列失败"),
        "error",
      );
      return;
    }
    activeBatchGroupId.value = rpc.data.groupBatchId;
    tasks.value = mergeEnqueuedTasks(tasks.value, rpc.data.tasks);
    downloadsExpanded.value = true;
    showToast(
      isEn.value
        ? `Started background batch queue for ${urls.length} links`
        : `已启动 ${urls.length} 条链接后台批量队列`,
      "success",
    );
  } finally {
    submittingBatch.value = false;
  }
}

const retryingFailedBatch = ref(false);
const cancellingAllActive = ref(false);

async function handleCancelAllActiveTasks() {
  if (cancellingAllActive.value) return;
  cancellingAllActive.value = true;
  try {
    const rpc = await sendSidePanelRequest({ type: "CANCEL_ALL_ACTIVE_TASKS" });
    if (!rpc.ok) {
      showToast(
        localizeExtensionError(rpc.error, effectiveLocale.value) ||
          (isEn.value ? "Failed to cancel active tasks" : "批量取消失败"),
        "error",
      );
      return;
    }
    if (rpc.data.cancelledCount > 0) {
      showToast(
        isEn.value
          ? `Cancelled ${rpc.data.cancelledCount} active task(s)`
          : `已取消 ${rpc.data.cancelledCount} 个进行中任务`,
        "info",
      );
    } else {
      showToast(
        isEn.value ? "No active tasks to cancel" : "当前没有进行中的任务",
        "info",
      );
    }
  } finally {
    cancellingAllActive.value = false;
  }
}

async function handleRetryFailedBatch(taskIds: string[]) {
  const uniqueIds = Array.from(new Set(taskIds.filter(Boolean)));
  if (!uniqueIds.length || retryingFailedBatch.value) return;
  retryingFailedBatch.value = true;
  let retried = 0;
  let failed = 0;
  try {
    for (const taskId of uniqueIds) {
      const rpc = await sendSidePanelRequest({ type: "RETRY_TASK", taskId });
      if (rpc.ok) retried += 1;
      else failed += 1;
    }
    if (retried > 0 && failed > 0) {
      showToast(
        isEn.value
          ? `Re-queued ${retried} failed task(s); ${failed} could not retry`
          : `已重新排队 ${retried} 个失败任务，${failed} 个无法重试`,
        "info",
      );
    } else if (retried > 0) {
      showToast(
        isEn.value
          ? `Re-queued ${retried} failed task(s)`
          : `已重新排队 ${retried} 个失败任务`,
        "info",
      );
    } else {
      showToast(
        isEn.value ? "Could not retry failed tasks" : "未能重试失败任务",
        "error",
      );
    }
  } finally {
    retryingFailedBatch.value = false;
  }
}

async function handleCancelTask(taskId: string) {
  const rpc = await sendSidePanelRequest({ type: "CANCEL_TASK", taskId });
  if (!rpc.ok) {
    showToast(
      localizeExtensionError(rpc.error, effectiveLocale.value) ||
        (isEn.value ? "Cancel failed" : "取消失败"),
      "error",
    );
  }
}

async function handleRetryTask(taskId: string) {
  const rpc = await sendSidePanelRequest({ type: "RETRY_TASK", taskId });
  if (!rpc.ok) {
    showToast(
      localizeExtensionError(rpc.error, effectiveLocale.value) ||
        (isEn.value ? "Retry failed" : "重试失败"),
      "error",
    );
  }
}

async function handleClearFinishedTasks() {
  const rpc = await sendSidePanelRequest({ type: "CLEAR_FINISHED_TASKS" });
  if (!rpc.ok) {
    showToast(
      localizeExtensionError(rpc.error, effectiveLocale.value) ||
        (isEn.value ? "Failed to clear task history" : "清理任务记录失败"),
      "error",
    );
  }
}

async function handleOpenDownloadFolder(payload: {
  taskId: string;
  chromeDownloadId?: number;
}) {
  const rpc = await sendSidePanelRequest({
    type: "OPEN_DOWNLOAD_FOLDER",
    taskId: payload.taskId,
    chromeDownloadId: payload.chromeDownloadId,
  });
  if (!rpc.ok) {
    showToast(
      localizeExtensionError(rpc.error, effectiveLocale.value) ||
        (isEn.value ? "Unable to open download folder" : "无法打开文件所在目录"),
      "error",
    );
  }
}

// ============================================================================
// Lifecycle
// ============================================================================

const initialStateReady = ref(false);

onMounted(async () => {
  bridgeHandle = createSidePanelBroadcastBridge(handleBackgroundBroadcast);

  try {
    const initialRes = await sendSidePanelRequest({ type: "GET_INITIAL_STATE" });
    if (initialRes.ok) {
      applySnapshot(initialRes.data);
    }
  } finally {
    initialStateReady.value = true;
  }

  // Cold-start safety net: check session pending intent directly only if snapshot did not confirm empty intent
  if (consumedIntentIds.size === 0 && !snapshotConfirmedEmptyIntent) {
    const intentRes = await sendSidePanelRequest({ type: "CONSUME_INTENT" });
    if (intentRes.ok && intentRes.data.intent) {
      await handlePendingIntent(intentRes.data.intent);
    } else {
      const directSessionIntent = await consumePendingIntent().catch(() => null);
      if (directSessionIntent) {
        await handlePendingIntent(directSessionIntent);
      }
    }
  }
});

onUnmounted(() => {
  bridgeHandle?.dispose();
  bridgeHandle = null;
  if (toastTimer) clearTimeout(toastTimer);
});
</script>

<template>
  <div class="sp-shell">
    <SidePanelHeader
      v-model:mode="viewMode"
      :settings="settings"
      :connection="connection"
      :batch-url-count="batchUrlPreviewCount"
      :owner-confirmed="showOwnerStatsPill"
      :initial-state-ready="initialStateReady"
      :locale="effectiveLocale"
      @toggle-auto-follow="handleToggleAutoFollowHeader"
      @cycle-theme="handleCycleThemeHeader"
      @toggle-locale="handleToggleLocaleHeader"
      @open-settings="settingsOpen = true"
    />

    <!-- Read-Only Owner Status Capsule (STRICTLY shown only when owner /api/stats returns 200 OK) -->
    <div
      v-if="showOwnerStatsPill && ownerTodaySummary"
      class="sp-owner-pill"
      data-testid="owner-stats-pill"
    >
      <button
        type="button"
        class="sp-owner-pill__metrics"
        :class="{ 'sp-owner-pill__metrics--refreshing': refreshingOwnerStats }"
        :disabled="refreshingOwnerStats"
        :title="ownerMetricsTitle"
        :aria-label="ownerMetricsTitle"
        data-testid="owner-stats-refresh-btn"
        @click="handleManualRefreshOwnerStats"
      >
        <span class="sp-owner-pill__item">
          <span
            class="sp-owner-pill__dot"
            :class="`sp-owner-pill__dot--${ownerTodayRateTone}`"
          />
          <span class="sp-owner-pill__value">
            {{
              isEn
                ? `Today ${ownerTodaySummary.total}`
                : `今日 ${ownerTodaySummary.total} 次`
            }}
          </span>
          <span class="sp-owner-pill__sep">·</span>
          <span
            class="sp-owner-pill__rate"
            :class="`sp-owner-pill__rate--${ownerTodayRateTone}`"
            data-testid="owner-stats-rate"
          >
            {{ ownerTodayRateText }}
          </span>
        </span>

        <span class="sp-owner-pill__item sp-owner-pill__shanghai">
          <span
            class="sp-owner-pill__dot"
            :class="
              ownerShanghaiOnline
                ? 'sp-owner-pill__dot--ok'
                : 'sp-owner-pill__dot--idle'
            "
          />
          <span>
            {{
              isEn
                ? `SH ${ownerShanghaiWorkers}`
                : `上海 ${ownerShanghaiWorkers} 节点`
            }}
          </span>
        </span>

        <svg
          class="sp-owner-pill__refresh-icon"
          :class="{ 'sp-spin': refreshingOwnerStats }"
          viewBox="0 0 24 24"
          width="11"
          height="11"
          fill="none"
          stroke="currentColor"
          stroke-width="2.1"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <polyline points="21 3 21 9 15 9" />
        </svg>
      </button>

      <button
        type="button"
        class="sp-owner-pill__btn"
        data-testid="open-monitor-dashboard-btn"
        :title="
          isEn
            ? 'Open Parse Monitor dashboard in a new tab'
            : '在新标签页打开宽屏解析监控大盘'
        "
        @click="handleOpenMonitorDashboard"
      >
        <span>{{ isEn ? "Monitor" : "解析监控大盘" }}</span>
        <span aria-hidden="true">↗</span>
      </button>
    </div>

    <main class="sp-main">
      <!-- SINGLE LINK MODE -->
      <template v-if="viewMode === 'single'">
        <!-- Non-destructive Tab Switch Sync Banner (when manual result is protected) -->
        <div v-if="pendingTabSyncOffer" class="sp-sync-banner">
          <div class="sp-sync-banner__text">
            <template v-if="isEn">
              Active tab switched to new
              <strong>{{ displayMatchedPlatform(pendingTabSyncOffer) }}</strong> post
            </template>
            <template v-else>
              当前标签页已切换为
              <strong>{{ pendingTabSyncOffer.platformLabel }}</strong> 新作品
            </template>
          </div>
          <div class="sp-sync-banner__actions">
            <button
              type="button"
              class="sp-btn sp-btn--primary sp-btn--xs"
              @click="handleAcceptTabSyncOffer"
            >
              {{ isEn ? "Parse tab" : "点击同步解析" }}
            </button>
            <button
              type="button"
              class="sp-sync-banner__dismiss"
              :aria-label="isEn ? 'Dismiss banner' : '忽略提示'"
              @click="pendingTabSyncOffer = null"
            >
              ✕
            </button>
          </div>
        </div>

        <!-- Feed / Homepage Helpful Hint Banner -->
        <div
          v-else-if="currentTabMatched && currentTabMatched.isLikelyFeedOrHome"
          class="sp-hint-strip sp-hint-strip--feed"
        >
          <span class="sp-hint-strip__dot" />
          <span>
            <template v-if="isEn">
              Detected <strong>{{ displayMatchedPlatform(currentTabMatched) }}</strong> feed — open a post to auto-parse, or right-click any card for Quick Download
            </template>
            <template v-else>
              已识别 <strong>{{ currentTabMatched.platformLabel }}</strong> 首页/信息流 — 点进作品自动解析，或在卡片上右键极速下载
            </template>
          </span>
        </div>

        <!-- Non-Supported Platform Quiet Privacy Status (shown when idle) -->
        <div
          v-else-if="!currentTabMatched && !activeMedia && !isParsing"
          class="sp-hint-strip sp-hint-strip--idle"
        >
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          </svg>
          <span>
            {{
              isEn
                ? "Current tab is not an auto-follow platform (0 requests sent; paste or right-click to parse other sites)"
                : "当前标签页非自动跟随平台（零外发请求，长尾站点可手动粘贴或右键解析）"
            }}
          </span>
        </div>

        <!-- Prominent 1-Click Parse Current Tab Button when autoFollowTab is off -->
        <button
          v-if="showOneClickCurrentTabBtn && currentTabMatched"
          type="button"
          class="sp-btn sp-btn--primary sp-current-tab-cta"
          :disabled="isParsing"
          @click="handleParseCurrentTabClick"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
          <span>
            {{
              isEn
                ? `Parse current tab (${displayMatchedPlatform(currentTabMatched)})`
                : `解析当前页 (${currentTabMatched.platformLabel})`
            }}
          </span>
        </button>

        <!-- Manual URL / Share Text Input Box -->
        <form class="sp-url-bar" @submit.prevent="handleManualSubmit">
          <div class="sp-url-bar__input-wrap">
            <input
              v-model="urlInput"
              type="text"
              spellcheck="false"
              autocomplete="off"
              class="sp-input sp-url-bar__input"
              :placeholder="
                isEn
                  ? 'Paste post link or share text (18 core + long-tail sites)'
                  : '粘贴作品链接或分享口令（支持 18 核心及长尾站点）'
              "
            />
            <button
              v-if="urlInput"
              type="button"
              class="sp-url-bar__clear"
              :title="isEn ? 'Clear input' : '清空输入'"
              :aria-label="isEn ? 'Clear link' : '清空链接'"
              @click="handleClearInput"
            >
              ✕
            </button>
          </div>

          <div class="sp-url-bar__btns">
            <button
              type="button"
              class="sp-btn sp-btn--ghost sp-btn--sm"
              :disabled="isParsing"
              :title="isEn ? 'Read clipboard and parse immediately' : '读取剪贴板并立即解析'"
              @click="handlePasteAndParse"
            >
              {{ isEn ? "Paste" : "粘贴" }}
            </button>
            <button
              type="submit"
              class="sp-btn sp-btn--primary sp-btn--sm sp-url-bar__submit"
              :disabled="isParsing || !urlInput.trim()"
            >
              {{
                isParsing
                  ? isEn
                    ? "Parsing…"
                    : "解析中..."
                  : isEn
                    ? "Parse"
                    : "解析"
              }}
            </button>
          </div>
        </form>

        <!-- Loading Skeleton State (or compact inline refresh progress when refreshing same work) -->
        <div v-if="isParsing && !activeMedia" class="sp-loading-card" data-testid="sp-parse-loading">
          <div class="sp-loading-card__spinner sp-spin" />
          <div class="sp-loading-card__text">
            <strong>
              {{
                displayParseStageText ||
                (isEn ? "Parsing media links privately…" : "正在无痕解析媒体直链...")
              }}
            </strong>
            <span>
              {{
                isEn
                  ? "No browser cookies attached"
                  : "不携带任何浏览器站点 Cookie"
              }}
            </span>
          </div>
        </div>
        <div v-else-if="isParsing && activeMedia" class="sp-loading-card" data-testid="sp-parse-refreshing">
          <div class="sp-loading-card__spinner sp-spin" />
          <div class="sp-loading-card__text">
            <strong>
              {{
                displayParseStageText ||
                (isEn ? "Refreshing media links…" : "正在刷新当前作品解析链接...")
              }}
            </strong>
            <span>
              {{
                isEn
                  ? "Available qualities and direct links will update automatically"
                  : "完成后将自动更新可用清晰度与直链"
              }}
            </span>
          </div>
        </div>

        <!-- Parse Error Banner (preserves exact 401 platform-allowlist or invalid-token messages) -->
        <div
          v-if="parseError"
          class="sp-error-card"
          role="alert"
          :data-error-category="parseErrorGuidance?.category || 'unknown'"
        >
          <div class="sp-error-card__msg">{{ displayParseError }}</div>
          <div v-if="parseErrorGuidance?.hint" class="sp-error-card__hint">
            {{ parseErrorGuidance.hint }}
          </div>
          <div class="sp-error-card__actions">
            <button
              v-if="parseErrorGuidance?.retryRecommended !== false"
              type="button"
              class="sp-btn sp-btn--secondary sp-btn--xs"
              data-testid="sp-error-retry-btn"
              @click="handleManualSubmit"
            >
              {{ isEn ? "Retry parse" : "重试解析" }}
            </button>
            <button
              v-if="parseErrorStatus === 401 || parseErrorGuidance?.checkAuthRecommended"
              type="button"
              class="sp-btn sp-btn--ghost sp-btn--xs"
              @click="settingsOpen = true"
            >
              {{ isEn ? "Check credentials" : "检查凭据设置" }}
            </button>
            <button
              v-if="parseErrorGuidance?.openOriginalRecommended && parseErrorOriginalUrl"
              type="button"
              class="sp-btn sp-btn--ghost sp-btn--xs"
              @click="openSafeHttpTab(parseErrorOriginalUrl)"
            >
              {{ isEn ? "Open original" : "打开原作品" }}
            </button>
          </div>
        </div>

        <!-- Parsed Single-Work / Album / Multi-P Result View -->
        <SidePanelResult
          v-if="activeMedia"
          :media="activeMedia"
          :work-fingerprint="activeWorkFingerprint"
          :is-saved="isCurrentWorkSaved"
          :settings="settings"
          :resolving-item-ids="resolvingItemIds"
          :locale="effectiveLocale"
          @enqueue-downloads="handleEnqueueDownloads"
          @enqueue-multipart="handleEnqueueMultiPart"
          @request-resolve-item="handleLazyItemResolve"
          @refresh-parse="handleRefreshCurrentResult"
          @notify="(p) => showToast(p.message, p.tone)"
        />

        <!-- Clean Empty Guide Card when completely idle -->
        <div
          v-else-if="!isParsing && !parseError"
          class="sp-empty-guide"
        >
          <div class="sp-empty-guide__title">
            {{ isEn ? "Fast media collector ready" : "极速素材收集已就绪" }}
          </div>
          <ul class="sp-empty-guide__list">
            <li v-if="isEn">
              Supports 18 core platforms (YouTube 4K60, TikTok, X, Instagram, Bilibili, Douyin, Xiaohongshu, Jimeng, Doubao, Pinterest, etc.) plus manual paste for Vimeo, Reddit, SoundCloud, and more
            </li>
            <li v-else>
              支持抖音、小红书、B站、微博、Pinterest、TikTok、即梦、豆包、YouTube 4K60、X、IG 等 18 核心平台，并支持主动粘贴解析 Vimeo、Reddit、SoundCloud 等长尾站点
            </li>
            <li v-if="isEn">
              Right-click any media card for "Quick Download", or press <kbd>Alt+Shift+D</kbd> to toggle this panel
            </li>
            <li v-else>
              网页任意卡片右键可「极速下载」或按 <kbd>Alt+Shift+D</kbd> 呼出本面板
            </li>
            <li v-if="isEn">
              Dedicated background Offscreen engine writes to disk — closing the side panel never interrupts downloads
            </li>
            <li v-else>
              后台独立 Offscreen 引擎写盘，随时关掉侧边栏下载不断流
            </li>
          </ul>
        </div>
      </template>

      <!-- BATCH QUEUE MODE -->
      <SidePanelBatchQueue
        v-else
        v-model="batchRawText"
        :settings="settings"
        :tasks="tasks"
        :active-batch-group-id="activeBatchGroupId"
        :submitting="submittingBatch"
        :locale="effectiveLocale"
        @submit-batch="handleSubmitBatchUrls"
        @retry-failed-batch="handleRetryFailedBatch"
        @open-settings="settingsOpen = true"
        @notify="(p) => showToast(p.message, p.tone)"
      />
    </main>

    <!-- Persistent Bottom Download Task Drawer -->
    <SidePanelDownloads
      v-model:expanded="downloadsExpanded"
      :tasks="tasks"
      :retrying-all-failed="retryingFailedBatch"
      :cancelling-all-active="cancellingAllActive"
      :locale="effectiveLocale"
      @cancel-task="handleCancelTask"
      @cancel-all-active="handleCancelAllActiveTasks"
      @retry-task="handleRetryTask"
      @retry-all-failed="handleRetryFailedBatch"
      @clear-finished="handleClearFinishedTasks"
      @open-folder="handleOpenDownloadFolder"
      @notify="(p) => showToast(p.message, p.tone)"
    />

    <!-- Slide-Over Settings Drawer -->
    <SidePanelSettings
      :open="settingsOpen"
      :settings="settings"
      :connection="connection"
      :locale="effectiveLocale"
      @close="settingsOpen = false"
      @saved="handleSettingsSaved"
      @preview-locale="(loc) => (previewLocale = loc)"
      @connection-checked="(c) => (connection = c)"
      @notify="(p) => showToast(p.message, p.tone)"
    />

    <!-- Compact Floating Toast -->
    <Transition name="sp-toast">
      <div
        v-if="toast"
        class="sp-toast"
        :class="`sp-toast--${toast.tone}`"
        role="status"
      >
        {{ toast.message }}
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.sp-shell {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
}

/* Compact Owner Telemetry Capsule */
.sp-owner-pill {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 10px;
  background: var(--sp-bg-surface);
  border-bottom: 1px solid var(--sp-border);
  font-size: 11px;
  color: var(--sp-text-secondary);
  min-width: 0;
}

.sp-owner-pill__metrics {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  padding: 2px 5px;
  margin: -2px -5px;
  border: none;
  border-radius: var(--sp-radius-xs);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 150ms ease, opacity 150ms ease;
}

.sp-owner-pill__metrics:hover:not(:disabled) {
  background: var(--sp-ghost-bg);
}

.sp-owner-pill__metrics:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--sp-focus-ring);
}

.sp-owner-pill__metrics--refreshing {
  opacity: 0.68;
  cursor: progress;
}

.sp-owner-pill__refresh-icon {
  flex-shrink: 0;
  color: var(--sp-text-muted);
  opacity: 0.7;
  transition: opacity 150ms ease, color 150ms ease;
}

.sp-owner-pill__metrics:hover .sp-owner-pill__refresh-icon,
.sp-owner-pill__metrics--refreshing .sp-owner-pill__refresh-icon {
  opacity: 1;
  color: var(--sp-accent-text);
}

.sp-owner-pill__item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  min-width: 0;
}

.sp-owner-pill__shanghai {
  color: var(--sp-text-muted);
}

.sp-owner-pill__dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  flex-shrink: 0;
}

.sp-owner-pill__dot--ok {
  background: var(--sp-success);
  box-shadow: 0 0 6px var(--sp-success-glow);
}

.sp-owner-pill__dot--warn {
  background: var(--sp-warning);
}

.sp-owner-pill__dot--danger {
  background: var(--sp-danger);
  box-shadow: 0 0 6px var(--sp-danger-glow);
}

.sp-owner-pill__dot--idle {
  background: var(--sp-dot-idle);
}

.sp-owner-pill__value {
  font-weight: 600;
  color: var(--sp-text-primary);
  font-variant-numeric: tabular-nums;
}

.sp-owner-pill__sep {
  color: var(--sp-text-muted);
}

.sp-owner-pill__rate {
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.sp-owner-pill__rate--ok {
  color: var(--sp-success-text);
}

.sp-owner-pill__rate--warn {
  color: var(--sp-warning-text);
}

.sp-owner-pill__rate--danger {
  color: var(--sp-danger-text);
}

.sp-owner-pill__rate--idle {
  color: var(--sp-text-muted);
}

.sp-owner-pill__btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px 8px;
  border-radius: var(--sp-radius-pill);
  border: 1px solid var(--sp-accent-border);
  background: var(--sp-accent-soft);
  color: var(--sp-accent-text-strong);
  font-family: inherit;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 150ms ease, border-color 150ms ease;
}

.sp-owner-pill__btn:hover {
  background: var(--sp-accent-soft-strong);
  border-color: var(--sp-border-accent);
}

.sp-owner-pill__btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--sp-focus-ring);
}

.sp-main {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

/* Smart Sync Banner */
.sp-sync-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: var(--sp-radius-md);
  background: var(--sp-sync-banner-bg);
  border: 1px solid var(--sp-border-accent);
  min-width: 0;
}

.sp-sync-banner__text {
  font-size: 11.5px;
  color: var(--sp-accent-text-strong);
  line-height: 1.35;
  min-width: 0;
}

.sp-sync-banner__actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.sp-sync-banner__dismiss {
  border: none;
  background: transparent;
  color: var(--sp-accent-text);
  font-size: 11px;
  cursor: pointer;
  padding: 2px 4px;
}

/* Quiet Status / Feed Hints */
.sp-hint-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: var(--sp-radius-sm);
  font-size: 11px;
  line-height: 1.4;
}

.sp-hint-strip--feed {
  background: var(--sp-accent-soft);
  border: 1px solid var(--sp-accent-border);
  color: var(--sp-accent-text-strong);
}

.sp-hint-strip__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--sp-accent-solid);
  flex-shrink: 0;
}

.sp-hint-strip--idle {
  background: var(--sp-subtle-bg);
  border: 1px solid var(--sp-border);
  color: var(--sp-text-muted);
}

.sp-current-tab-cta {
  width: 100%;
}

/* URL Bar */
.sp-url-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  background: var(--sp-bg-surface);
  border: 1px solid var(--sp-border);
  border-radius: var(--sp-radius-md);
  box-shadow: var(--sp-shadow-card);
  padding: 8px;
}

.sp-url-bar__input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
}

.sp-url-bar__input {
  padding-right: 28px;
  font-size: 12px;
}

.sp-url-bar__clear {
  position: absolute;
  right: 6px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: none;
  background: var(--sp-muted-pill-bg);
  color: var(--sp-text-secondary);
  font-size: 10px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.sp-url-bar__clear:hover {
  background: var(--sp-ghost-bg-hover);
  color: var(--sp-text-primary);
}

.sp-url-bar__btns {
  display: flex;
  gap: 6px;
}

.sp-url-bar__submit {
  flex: 1;
}

/* Loading & Error Cards */
.sp-loading-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 12px;
  border-radius: var(--sp-radius-md);
  background: var(--sp-bg-surface);
  border: 1px solid var(--sp-border);
  box-shadow: var(--sp-shadow-card);
}

.sp-loading-card__spinner {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 2.2px solid var(--sp-accent-border);
  border-top-color: var(--sp-accent-solid);
  flex-shrink: 0;
}

.sp-loading-card__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11.5px;
  color: var(--sp-text-muted);
}

.sp-loading-card__text strong {
  color: var(--sp-text-primary);
  font-size: 12px;
}

.sp-error-card {
  padding: 9px 10px;
  border-radius: var(--sp-radius-md);
  background: var(--sp-danger-soft);
  border: 1px solid var(--sp-danger-border);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.sp-error-card__msg {
  font-size: 12px;
  font-weight: 600;
  color: var(--sp-danger-text-strong);
  word-break: break-word;
}

.sp-error-card__hint {
  font-size: 11px;
  line-height: 1.45;
  color: var(--sp-text-secondary);
  word-break: break-word;
}

.sp-error-card__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

/* Empty State Guide */
.sp-empty-guide {
  padding: 12px;
  border-radius: var(--sp-radius-md);
  background: var(--sp-bg-empty);
  border: 1px dashed var(--sp-border-strong);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.sp-empty-guide__title {
  font-size: 12px;
  font-weight: 700;
  color: var(--sp-text-secondary);
}

.sp-empty-guide__list {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  color: var(--sp-text-muted);
  font-size: 11px;
  line-height: 1.45;
}

.sp-empty-guide__list kbd {
  font-family: var(--sp-font-mono);
  font-size: 10px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--sp-bg-elevated);
  border: 1px solid var(--sp-border-strong);
  color: var(--sp-text-secondary);
}

/* Floating Toast */
.sp-toast {
  position: fixed;
  bottom: 48px;
  left: 50%;
  transform: translateX(-50%);
  max-width: calc(100vw - 24px);
  padding: 6px 12px;
  border-radius: var(--sp-radius-pill);
  background: var(--sp-bg-toast);
  border: 1px solid var(--sp-border-strong);
  color: var(--sp-text-primary);
  font-size: 11.5px;
  font-weight: 600;
  box-shadow: var(--sp-shadow-toast);
  z-index: 90;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
}

.sp-toast--success {
  border-color: var(--sp-success-border);
  color: var(--sp-success-text);
}

.sp-toast--error {
  border-color: var(--sp-danger-border);
  color: var(--sp-danger-text);
}

.sp-toast-enter-active,
.sp-toast-leave-active {
  transition: opacity 160ms ease, transform 160ms ease;
}

.sp-toast-enter-from,
.sp-toast-leave-to {
  opacity: 0;
  transform: translate(-50%, 8px);
}
</style>
