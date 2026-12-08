import { computed, getCurrentScope, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import { detectClientAssistedParseKind } from "../core/platformDomains";
import {
  BATCH_MAX_URLS,
  extractBatchUrls,
  type BatchExtractResult,
  type BatchUrlWarningCode,
} from "../core/batchUrlExtractor";
import {
  classifyBatchRateLimitPool,
  createRateLimitPacer,
  type BatchRateLimitPacer,
  type BatchRateLimitPoolId,
} from "../core/rateLimitPacer";
import {
  analyzeBatchMedia,
  computeBatchStats,
  filterBatchItems,
  formatBatchExport,
  type BatchExportFormat,
  type BatchExportRecord,
  type BatchFilterKey,
  type BatchItemStatus,
  type BatchMediaAnalysis,
} from "../core/batchMediaHelpers";
import { apiConfig } from "../services/apiConfig";
import { HttpStatusError, withRateLimitRetry } from "./useVideoParser";
import {
  getLoadedParseErrorI18n,
  loadParseErrorHelpers,
  loadParseErrorI18n,
  parseErrorModulesVersion,
} from "../utils/parseErrorLoader";
import {
  createBatchPoolCoordinator,
  type BatchPoolCoordinator,
} from "../utils/batchPoolCoordinator";
import { resolvePlatformPresentation } from "../utils/platforms";
import type {
  ExtensionBridgeState,
  parseTikTokViaExtension as parseTikTokViaExtensionFn,
  parseYouTubeViaExtension as parseYouTubeViaExtensionFn,
  pingInstalledExtension,
} from "../services/extensionBridge";
import type { UnifiedMedia, YouTubeHelperState } from "../types/media";

export interface BatchQueueItem {
  id: string;
  index: number;
  url: string;
  platform: string;
  platformLabel: string;
  dedupeKey: string;
  youtubeVideoId?: string;
  isGeneric: boolean;
  warnings: BatchUrlWarningCode[];
  status: BatchItemStatus;
  stageText: string;
  cooldownSeconds: number;
  elapsedMs: number;
  cacheHit: boolean;
  media: UnifiedMedia | null;
  analysis: BatchMediaAnalysis | null;
  errorMessage: string;
  errorCode: string;
  errorStatus?: number;
  errorRetryable?: boolean;
  extensionAction: "" | "install" | "upgrade";
}

export interface BatchFetchResult {
  payload: unknown;
  cacheHit: boolean;
}

export const DEFAULT_BATCH_MAX_CONCURRENCY = 3;
const MAX_BATCH_GLOBAL_CONCURRENCY = 5;

export interface UseBatchParserOptions {
  locale: Ref<string>;
  extensionState?: Readonly<Ref<ExtensionBridgeState>>;
  pacer?: BatchRateLimitPacer;
  /**
   * Maximum concurrent in-flight parses across independent server admission pools.
   * Each individual pool strictly enforces concurrency = 1 across the browser.
   * Defaults to 3 (clamped to [1, 5]).
   */
  maxGlobalConcurrency?: number;
  /**
   * Optional cross-tab / per-pool exclusive coordinator override (defaults to
   * Web Locks + same-origin BroadcastChannel pacer sync with graceful in-tab fallback).
   */
  poolCoordinator?: BatchPoolCoordinator;
  fetchParse?: (
    url: string,
    signal: AbortSignal,
    locale: string,
  ) => Promise<BatchFetchResult>;
  pingExtension?: typeof pingInstalledExtension;
  parseYouTubeViaExtension?: typeof parseYouTubeViaExtensionFn;
  parseTikTokViaExtension?: typeof parseTikTokViaExtensionFn;
  now?: () => number;
}

function parseRetryAfterSeconds(
  response: Response,
  payload?: unknown,
): number | undefined {
  if (response.status !== 429 && response.status !== 503) return undefined;
  for (const v of [
    (payload as { error?: { retry_after_seconds?: unknown } })?.error
      ?.retry_after_seconds,
    response.headers.get("Retry-After"),
  ]) {
    const n = Number(v);
    if (n > 0 && Number.isFinite(n)) return Math.ceil(n);
  }
  return undefined;
}

/**
 * Fetches `/api/parse` JSON while preserving the `X-DokiTool-Cache` response header
 * so fresh cache hits (`hit`) refund the batch client-side rate-limit pacer token.
 */
export async function fetchBatchParseJSON(
  url: string,
  signal: AbortSignal,
  locale: string,
): Promise<BatchFetchResult> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });

  const timeoutErr = Object.assign(
    new Error(
      locale === "en"
        ? "Parse request timed out — please retry."
        : "解析请求超时，请重试",
    ),
    {
      code: "UPSTREAM_TIMEOUT",
      isTimeout: true,
      localizedMessage: { key: "err_parse_timeout" as const },
    },
  );
  const timeout = setTimeout(() => controller.abort(timeoutErr), 60_000);

  try {
    const apiUrl = `${apiConfig.parseUrl}?schema_version=1.0&platform=all&url=${encodeURIComponent(url)}`;
    const response = await fetch(apiUrl, { signal: controller.signal });
    const cacheHeader = (response.headers.get("X-DokiTool-Cache") || "")
      .trim()
      .toLowerCase();
    const cacheHit = cacheHeader === "hit";

    const payload = await response.json().catch(async () => {
      const i18n = await loadParseErrorI18n().catch(() => null);
      const msg = i18n
        ? i18n.formatParseErrorText("err_parse_invalid_json", locale, {
            status: response.status,
          })
        : locale === "en"
          ? `API returned invalid data (HTTP ${response.status})`
          : `接口返回无效数据（HTTP ${response.status}）`;
      throw new HttpStatusError(
        msg,
        response.status,
        parseRetryAfterSeconds(response),
        undefined,
        {
          localizedMessage: {
            key: "err_parse_invalid_json",
            params: { status: response.status },
          },
        },
      );
    });

    if (!response.ok) {
      const i18n = await loadParseErrorI18n().catch(() => null);
      const errObj = (payload as { error?: Record<string, unknown>; code?: string })
        ?.error;
      const errorCode =
        (typeof errObj?.code === "string" && errObj.code) ||
        (typeof (payload as { code?: unknown })?.code === "string"
          ? String((payload as { code?: unknown }).code)
          : undefined);
      const retryAfter = parseRetryAfterSeconds(response, payload);
      const rawServerMsg =
        typeof errObj?.message === "string" ? errObj.message : "";
      const errorRetryable =
        typeof errObj?.retryable === "boolean" ? errObj.retryable : undefined;
      const localizedMsg =
        (i18n
          ? i18n.localizeApiErrorMessage(rawServerMsg, {
              code: errorCode,
              status: response.status,
              retryAfterSeconds: retryAfter,
              locale,
            })
          : rawServerMsg) ||
        (i18n
          ? i18n.formatParseErrorText("err_parse_http_failed", locale, {
              status: response.status,
            })
          : locale === "en"
            ? `Parse failed (HTTP ${response.status})`
            : `解析失败（HTTP ${response.status}）`);
      const err = new HttpStatusError(
        localizedMsg,
        response.status,
        retryAfter,
        errorCode,
        rawServerMsg || errorCode
          ? { rawMessage: rawServerMsg, retryable: errorRetryable }
          : {
              localizedMessage: {
                key: "err_parse_http_failed",
                params: { status: response.status },
              },
              retryable: errorRetryable,
            },
      );
      (err as HttpStatusError & { cacheHit?: boolean }).cacheHit = cacheHit;
      throw err;
    }

    return { payload, cacheHit };
  } catch (error) {
    if (controller.signal.aborted && !signal.aborted) {
      throw controller.signal.reason instanceof Error
        ? controller.signal.reason
        : timeoutErr;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as {
    code?: unknown;
    name?: unknown;
    isTimeout?: unknown;
    message?: unknown;
  };
  if (rec.isTimeout === true) return true;
  if (rec.code === "BRIDGE_TIMEOUT" || rec.code === "UPSTREAM_TIMEOUT") {
    return true;
  }
  if (rec.name === "TimeoutError") return true;
  if (
    typeof rec.message === "string" &&
    /timed?\s*out|超时/i.test(rec.message)
  ) {
    return true;
  }
  return false;
}

function isUserAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (
    error &&
    typeof error === "object" &&
    (error as { name?: unknown; code?: unknown }).name === "AbortError"
  ) {
    return true;
  }
  if (
    error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "ABORTED"
  ) {
    return true;
  }
  return false;
}

export function useBatchParser(options: UseBatchParserOptions) {
  const { locale } = options;
  const now = options.now ?? (() => Date.now());
  const pacer = options.pacer ?? createRateLimitPacer({ now });
  const maxGlobalConcurrency = Math.max(
    1,
    Math.min(
      MAX_BATCH_GLOBAL_CONCURRENCY,
      Math.floor(options.maxGlobalConcurrency ?? DEFAULT_BATCH_MAX_CONCURRENCY),
    ),
  );
  const ownsCoordinator = !options.poolCoordinator;
  const coordinator =
    options.poolCoordinator ?? createBatchPoolCoordinator({ pacer, now });

  const pingExtension: typeof pingInstalledExtension =
    options.pingExtension ??
    (async (...args) => {
      const { pingInstalledExtension: ping } = await import(
        "../services/extensionBridge"
      );
      return ping(...args);
    });
  const parseYouTubeViaExtension: typeof parseYouTubeViaExtensionFn =
    options.parseYouTubeViaExtension ??
    (async (...args) => {
      const { parseYouTubeViaExtension: parse } = await import(
        "../services/extensionBridge"
      );
      return parse(...args);
    });
  const parseTikTokViaExtension: typeof parseTikTokViaExtensionFn =
    options.parseTikTokViaExtension ??
    (async (...args) => {
      const { parseTikTokViaExtension: parse } = await import(
        "../services/extensionBridge"
      );
      return parse(...args);
    });

  const rawInput = ref("");
  const items = ref<BatchQueueItem[]>([]);
  const activeFilter = ref<BatchFilterKey>("all");
  const isRunning = ref(false);
  const wasStopped = ref(false);
  const activeItemId = shallowRef<string | null>(null);
  const batchBannerText = shallowRef("");

  let runSeq = 0;
  let activeRunController: AbortController | null = null;
  let activeScheduleMore: (() => void) | null = null;
  let itemIdSeq = 0;

  // Keep normal inputs (<= 4 KiB) 100% synchronous while lightly debouncing huge
  // pasted text so rapid typing/editing never blocks the main thread per keystroke.
  const PREVIEW_SYNC_CHAR_LIMIT = 4096;
  const PREVIEW_DEBOUNCE_MS = 120;
  const previewInput = shallowRef("");
  let previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  watch(
    rawInput,
    (nextVal) => {
      if (previewDebounceTimer !== null) {
        clearTimeout(previewDebounceTimer);
        previewDebounceTimer = null;
      }
      if (nextVal.length <= PREVIEW_SYNC_CHAR_LIMIT || !previewInput.value) {
        previewInput.value = nextVal;
        return;
      }
      previewDebounceTimer = setTimeout(() => {
        previewDebounceTimer = null;
        previewInput.value = rawInput.value;
      }, PREVIEW_DEBOUNCE_MS);
    },
    { flush: "sync", immediate: true },
  );

  const preview = computed<BatchExtractResult>(() =>
    extractBatchUrls(previewInput.value, BATCH_MAX_URLS),
  );

  const currentExtContext = () => {
    const ext = options.extensionState?.value;
    return {
      extensionConnected: Boolean(ext?.connected),
      extensionVersion: ext?.version || "",
      extensionCapabilities: ext?.capabilities ?? [],
      apiOrigin: apiConfig.baseUrl,
    };
  };

  function recomputeAnalysisForItems(): void {
    const ctx = currentExtContext();
    for (const item of items.value) {
      if (item.media) {
        item.analysis = analyzeBatchMedia(item.media, ctx);
      }
    }
  }

  const stats = computed(() => {
    void parseErrorModulesVersion.value;
    return computeBatchStats(items.value);
  });

  const filteredItems = computed(() =>
    filterBatchItems(items.value, activeFilter.value),
  );

  const hasResults = computed(() => items.value.length > 0);
  const hasSkipped = computed(() =>
    items.value.some((it) => it.status === "skipped"),
  );
  const failedOrTimeoutCount = computed(
    () =>
      items.value.filter(
        (it) => it.status === "failed" || it.status === "timeout",
      ).length,
  );
  const completedCount = computed(
    () =>
      items.value.filter((it) =>
        ["success", "failed", "timeout", "skipped"].includes(it.status),
      ).length,
  );
  const activeItemIds = computed(() =>
    items.value
      .filter((it) => it.status === "parsing" || it.status === "waiting")
      .map((it) => it.id),
  );

  function syncActiveItemId(currentRun: number): void {
    if (currentRun !== runSeq) return;
    const firstActive = items.value.find(
      (it) => it.status === "parsing" || it.status === "waiting",
    );
    activeItemId.value = firstActive ? firstActive.id : null;
  }

  function predictInitialBatchPool(item: BatchQueueItem): BatchRateLimitPoolId {
    const clientAssistedKind = detectClientAssistedParseKind(item.url, "all");
    if (clientAssistedKind === "youtube_helper") {
      return item.youtubeVideoId
        ? "youtube_ejs"
        : classifyBatchRateLimitPool({
            platform: item.platform,
            isGeneric: item.isGeneric,
          });
    }
    if (clientAssistedKind === "tiktok_helper") {
      const ext = options.extensionState?.value;
      const canUseTikTokExt =
        Boolean(ext?.connected) &&
        (ext?.capabilities ?? []).includes("tiktok_parse");
      return canUseTikTokExt ? "tiktok_finalize" : "parse";
    }
    return classifyBatchRateLimitPool({
      platform: item.platform,
      isGeneric: item.isGeneric,
    });
  }

  function consumeTokenAndNotify(poolId: BatchRateLimitPoolId): void {
    pacer.consumeToken(poolId);
    coordinator.notifyTokenConsumed(poolId);
  }

  function refundTokenAndNotify(poolId: BatchRateLimitPoolId): void {
    pacer.refundToken(poolId);
    coordinator.notifyTokenRefunded(poolId);
  }

  function recordRateLimitAndNotify(
    poolId: BatchRateLimitPoolId,
    retryAfterSeconds?: number,
  ): void {
    pacer.recordRateLimit(poolId, retryAfterSeconds);
    coordinator.notifyRateLimited(poolId, retryAfterSeconds);
  }

  const exportRecords = computed<BatchExportRecord[]>(() =>
    items.value
      .filter((it) => it.status === "success" && it.analysis)
      .map((it) => ({
        sourceUrl: it.url,
        platform: it.media?.platform || it.platform,
        platformLabel: resolvePlatformPresentation(
          it.media?.platform || it.platform,
          locale.value,
        ).label,
        title: it.analysis!.title,
        author: it.analysis!.author,
        qualityLabel:
          it.analysis!.exportResources[0]?.qualityLabel ||
          it.analysis!.qualityLabel,
        resources: it.analysis!.exportResources,
      })),
  );

  const totalExportableResources = computed(() =>
    exportRecords.value.reduce((sum, rec) => sum + rec.resources.length, 0),
  );

  function buildExportText(format: BatchExportFormat): string {
    return formatBatchExport(exportRecords.value, format);
  }

  async function requestStandardBatchParse(
    item: BatchQueueItem,
    targetUrl: string,
    poolId: BatchRateLimitPoolId,
    signal: AbortSignal,
    currentRun: number,
  ): Promise<{ media: UnifiedMedia; cacheHit: boolean }> {
    const fetchImpl = options.fetchParse ?? fetchBatchParseJSON;
    let attempt = 0;
    const { payload, cacheHit } = await withRateLimitRetry(
      async () => {
        attempt++;
        if (attempt > 1) {
          // A reactive 429 retry consumes the server's newly refilled token;
          // mirror that consumption so the next batch item (and peer tabs) do not fire early.
          consumeTokenAndNotify(poolId);
          if (currentRun === runSeq && !signal.aborted) {
            item.status = "parsing";
            item.cooldownSeconds = 0;
            item.stageText =
              locale.value === "en"
                ? "Retrying after rate limit…"
                : "限流冷却结束，正在重试解析…";
            syncActiveItemId(currentRun);
          }
        }
        try {
          return await fetchImpl(targetUrl, signal, locale.value);
        } catch (err) {
          const errRec = err as HttpStatusError & { cacheHit?: boolean };
          if (errRec?.cacheHit) {
            refundTokenAndNotify(poolId);
          }
          if (errRec?.status === 429) {
            recordRateLimitAndNotify(poolId, errRec.retry_after_seconds);
          }
          throw err;
        }
      },
      signal,
      (sec) => {
        if (currentRun !== runSeq || signal.aborted) return;
        item.status = "waiting";
        item.cooldownSeconds = sec;
        item.stageText =
          locale.value === "en"
            ? `Rate limited — retrying automatically in ${sec}s…`
            : `触发服务端限流，${sec} 秒后自动重试…`;
        syncActiveItemId(currentRun);
      },
    );
    if (currentRun === runSeq && !signal.aborted) {
      item.status = "parsing";
      item.cooldownSeconds = 0;
      syncActiveItemId(currentRun);
    }
    if (cacheHit) {
      refundTokenAndNotify(poolId);
    }
    const [
      { validateMediaEnvelope, withEnvelopeWarnings },
      { withTbvideoItems },
    ] = await Promise.all([
      import("../utils/mediaContract"),
      import("../services/tbvideo"),
    ]);
    const media = withEnvelopeWarnings(
      withTbvideoItems(validateMediaEnvelope(payload)),
      payload,
    );
    return { media, cacheHit };
  }

  async function parseSingleItem(
    item: BatchQueueItem,
    currentRun: number,
    runSignal: AbortSignal,
  ): Promise<void> {
    if (currentRun !== runSeq || runSignal.aborted) return;
    const startedAt = now();

    item.errorMessage = "";
    item.errorCode = "";
    item.errorStatus = undefined;
    item.errorRetryable = undefined;
    item.extensionAction = "";
    item.cooldownSeconds = 0;
    item.cacheHit = false;

    const clientAssistedKind = detectClientAssistedParseKind(item.url, "all");

    const acquirePoolSlot = async (
      poolId: BatchRateLimitPoolId,
    ): Promise<boolean> => {
      const onWaitTick = (sec: number) => {
        if (currentRun !== runSeq || runSignal.aborted) return;
        item.status = "waiting";
        item.cooldownSeconds = sec;
        item.stageText =
          locale.value === "en"
            ? `Polite rate-limit pacing (${sec}s remaining)…`
            : `防限流礼貌冷却中（剩余 ${sec}s）…`;
        syncActiveItemId(currentRun);
      };
      await coordinator.waitForPersistedPacing?.(poolId, {
        signal: runSignal,
        onWaitTick,
      });
      if (currentRun !== runSeq) return false;
      if (runSignal.aborted) {
        item.status = "skipped";
        item.cooldownSeconds = 0;
        item.stageText = locale.value === "en" ? "Paused by user" : "已手动停止";
        return false;
      }
      await pacer.acquire(poolId, {
        signal: runSignal,
        onWaitTick,
      });
      if (currentRun !== runSeq) return false;
      if (runSignal.aborted) {
        item.status = "skipped";
        item.cooldownSeconds = 0;
        item.stageText = locale.value === "en" ? "Paused by user" : "已手动停止";
        return false;
      }
      coordinator.notifyTokenConsumed(poolId);
      item.status = "parsing";
      item.cooldownSeconds = 0;
      item.stageText =
        locale.value === "en"
          ? "Detecting platform & extracting media…"
          : "正在识别链接并提取无水印媒体信息…";
      syncActiveItemId(currentRun);
      return true;
    };

    /**
     * Executes a single backend-pool phase under a strict exclusive per-pool lock
     * (`ClientConcurrency = 1` across same-origin tabs). Callers MUST never nest
     * two `runWithPool` calls so pool transitions (e.g. TikTok finalize -> parse)
     * release the original pool lease before acquiring the fallback pool.
     */
    const runWithPool = <T>(
      poolId: BatchRateLimitPoolId,
      fn: () => Promise<T>,
    ): Promise<T> =>
      coordinator.withPoolLock(
        poolId,
        {
          signal: runSignal,
          onWaitingForLock: () => {
            if (currentRun !== runSeq || runSignal.aborted) return;
            item.status = "waiting";
            item.cooldownSeconds = 0;
            item.stageText =
              locale.value === "en"
                ? "Waiting for active parse in same pool…"
                : "等待同通道解析完成…";
            syncActiveItemId(currentRun);
          },
        },
        async () => {
          if (currentRun !== runSeq || runSignal.aborted) {
            throw runSignal.reason ?? new DOMException("Aborted", "AbortError");
          }
          if (item.status === "waiting") {
            item.status = "parsing";
            item.cooldownSeconds = 0;
            item.stageText =
              locale.value === "en"
                ? "Detecting platform & extracting media…"
                : "正在识别链接并提取无水印媒体信息…";
            syncActiveItemId(currentRun);
          }
          return fn();
        },
      );

    try {
      item.status = "parsing";
      item.cooldownSeconds = 0;
      item.stageText =
        locale.value === "en"
          ? "Detecting platform & extracting media…"
          : "正在识别链接并提取无水印媒体信息…";
      syncActiveItemId(currentRun);

      let resolvedMedia: UnifiedMedia | null = null;
      let cacheHit = false;
      let helperErrMessage = "";
      let helperErrCode = "";
      let helperExtAction: "" | "install" | "upgrade" = "";

      if (clientAssistedKind === "youtube_helper") {
        const [{ extractYouTubeVideoId }, { runYouTubeHelperParse }] =
          await Promise.all([
            import("../utils/youtube/helperValidation.js"),
            import("../utils/parseHelpers"),
          ]);
        if (currentRun !== runSeq || runSignal.aborted) return;
        const videoId = item.youtubeVideoId || extractYouTubeVideoId(item.url);
        if (videoId) {
          const pacedParseYouTube: typeof parseYouTubeViaExtensionFn = async (
            targetVideoId,
            parseOpts,
          ) =>
            runWithPool("youtube_ejs", async () => {
              const acquired = await acquirePoolSlot("youtube_ejs");
              if (!acquired) {
                return {
                  ok: false,
                  code: "ABORTED",
                  error: "Aborted",
                };
              }
              const resp = await parseYouTubeViaExtension(
                targetVideoId,
                parseOpts,
              );
              if (
                !resp.ok &&
                (resp.status === 429 || resp.code === "RATE_LIMITED")
              ) {
                recordRateLimitAndNotify("youtube_ejs", resp.retryAfterSeconds);
              }
              return resp;
            });

          await runYouTubeHelperParse({
            videoId,
            locale: locale.value,
            signal: runSignal,
            isCurrent: () =>
              currentRun === runSeq && !runSignal.aborted,
            pingExtension,
            parseYouTubeViaExtension: pacedParseYouTube,
            onHelperReady: () => {},
            onStageChange: (_stage, text) => {
              if (
                currentRun === runSeq &&
                !runSignal.aborted &&
                item.status === "parsing"
              ) {
                item.stageText = text;
              }
            },
            setResult: (media) => {
              const ytHelper = (
                media.extra as Record<string, unknown> | undefined
              )?.youtube_helper as YouTubeHelperState | undefined;
              const onlyUnavailable =
                media.items.length === 1 &&
                media.items[0].state === "unavailable";
              if (
                onlyUnavailable &&
                ytHelper &&
                ytHelper.status !== "ready"
              ) {
                helperErrMessage =
                  ytHelper.message ||
                  (locale.value === "en"
                    ? "Install the official DokiTool Chrome extension to parse YouTube."
                    : "需要安装并启用 DokiTool Chrome 官方扩展以解析 YouTube");
                helperErrCode =
                  ytHelper.status === "login_required"
                    ? "LOGIN_REQUIRED"
                    : "HELPER_REQUIRED";
                helperExtAction =
                  ytHelper.status === "outdated"
                    ? "upgrade"
                    : ytHelper.status === "missing"
                      ? "install"
                      : "";
                return;
              }
              resolvedMedia = media;
            },
            setError: (msg) => {
              helperErrMessage = msg;
            },
          });
        } else {
          // Non-video YouTube URL (playlist/channel): routes directly to `slow_parse`
          // without ever touching the `youtube_ejs` lock or bucket.
          const fallbackPool = classifyBatchRateLimitPool({
            platform: item.platform,
            isGeneric: item.isGeneric,
          });
          const res = await runWithPool(fallbackPool, async () => {
            if (!(await acquirePoolSlot(fallbackPool))) return null;
            return requestStandardBatchParse(
              item,
              item.url,
              fallbackPool,
              runSignal,
              currentRun,
            );
          });
          if (!res) return;
          resolvedMedia = res.media;
          cacheHit = res.cacheHit;
        }
      } else if (clientAssistedKind === "tiktok_helper") {
        const { runTikTokHelperParse } = await import("../utils/parseHelpers");
        if (currentRun !== runSeq || runSignal.aborted) return;
        const pacedParseTikTok: typeof parseTikTokViaExtensionFn = async (
          targetUrl,
          parseOpts,
        ) =>
          // Releases `tiktok_finalize` lock in `finally` BEFORE returning so any
          // fallback into `requestStandardParse` acquires `parse` non-nestedly.
          runWithPool("tiktok_finalize", async () => {
            const acquired = await acquirePoolSlot("tiktok_finalize");
            if (!acquired) {
              return {
                ok: false,
                code: "ABORTED",
                error: "Aborted",
              };
            }
            const resp = await parseTikTokViaExtension(targetUrl, parseOpts);
            if (
              !resp.ok &&
              (resp.status === 429 || resp.code === "RATE_LIMITED")
            ) {
              recordRateLimitAndNotify("tiktok_finalize", resp.retryAfterSeconds);
            }
            return resp;
          });

        await runTikTokHelperParse({
          url: item.url,
          locale: locale.value,
          signal: runSignal,
          isCurrent: () => currentRun === runSeq && !runSignal.aborted,
          pingExtension,
          parseTikTokViaExtension: pacedParseTikTok,
          requestStandardParse: async (targetUrl, sig) => {
            const res = await runWithPool("parse", async () => {
              const acquired = await acquirePoolSlot("parse");
              if (!acquired) {
                throw new DOMException("Aborted", "AbortError");
              }
              return requestStandardBatchParse(
                item,
                targetUrl,
                "parse",
                sig,
                currentRun,
              );
            });
            cacheHit = res.cacheHit;
            return res.media;
          },
          onStageChange: (_stage, text) => {
            if (
              currentRun === runSeq &&
              !runSignal.aborted &&
              item.status === "parsing"
            ) {
              item.stageText = text;
            }
          },
          onExtensionAction: (action) => {
            helperExtAction = action;
          },
          setResult: (media) => {
            resolvedMedia = media;
          },
          setError: (msg) => {
            helperErrMessage = msg;
            helperErrCode = helperExtAction ? "UPSTREAM_BLOCKED" : "";
          },
        });
      } else {
        const stdPool = classifyBatchRateLimitPool({
          platform: item.platform,
          isGeneric: item.isGeneric,
        });
        const res = await runWithPool(stdPool, async () => {
          if (!(await acquirePoolSlot(stdPool))) return null;
          return requestStandardBatchParse(
            item,
            item.url,
            stdPool,
            runSignal,
            currentRun,
          );
        });
        if (!res) return;
        resolvedMedia = res.media;
        cacheHit = res.cacheHit;
      }

      if (currentRun !== runSeq) {
        return;
      }
      if (runSignal.aborted) {
        item.status = "skipped";
        item.cooldownSeconds = 0;
        item.stageText = locale.value === "en" ? "Paused by user" : "已手动停止";
        return;
      }

      if (resolvedMedia) {
        const finalMedia: UnifiedMedia = resolvedMedia;
        item.media = finalMedia;
        item.platform = finalMedia.platform || item.platform;
        item.platformLabel = resolvePlatformPresentation(
          item.platform,
          locale.value,
        ).label;
        item.analysis = analyzeBatchMedia(finalMedia, currentExtContext());
        item.cacheHit = cacheHit;
        item.elapsedMs = Math.max(0, now() - startedAt);
        item.status = "success";
        item.stageText = "";
        return;
      }

      item.elapsedMs = Math.max(0, now() - startedAt);
      item.status = "failed";
      item.stageText = "";
      item.errorCode = helperErrCode || "PARSE_FAILED";
      item.errorMessage =
        helperErrMessage ||
        (locale.value === "en"
          ? "Parsing failed. Please check the link and retry."
          : "解析执行失败，请检查链接后重试");
      item.extensionAction = helperExtAction;
    } catch (error) {
      if (currentRun !== runSeq) {
        return;
      }
      if (isUserAbortError(error, runSignal)) {
        item.status = "skipped";
        item.cooldownSeconds = 0;
        item.stageText = locale.value === "en" ? "Paused by user" : "已手动停止";
        return;
      }
      await loadParseErrorHelpers().catch(() => null);
      if (currentRun !== runSeq) return;

      const errRec = error as
        | (Error & {
            code?: string;
            status?: number;
            retryable?: boolean;
            retry_after_seconds?: number;
            rawMessage?: string;
          })
        | null;
      const timedOut = isTimeoutError(error);
      const i18n = getLoadedParseErrorI18n();
      const rawMsg =
        typeof errRec?.rawMessage === "string" && errRec.rawMessage
          ? errRec.rawMessage
          : error instanceof Error && error.message
            ? error.message
            : "";
      const localized =
        (i18n && (rawMsg || errRec?.code)
          ? i18n.localizeApiErrorMessage(rawMsg, {
              code: errRec?.code,
              status: errRec?.status,
              retryAfterSeconds: errRec?.retry_after_seconds,
              locale: locale.value,
            })
          : "") ||
        rawMsg ||
        (timedOut
          ? locale.value === "en"
            ? "Parse request timed out — please retry."
            : "解析请求超时，请重试"
          : locale.value === "en"
            ? "Parsing failed. Please check the link and retry."
            : "解析执行失败，请检查链接后重试");

      item.elapsedMs = Math.max(0, now() - startedAt);
      item.status = timedOut ? "timeout" : "failed";
      item.cooldownSeconds = 0;
      item.stageText = "";
      item.errorCode =
        typeof errRec?.code === "string"
          ? errRec.code
          : timedOut
            ? "UPSTREAM_TIMEOUT"
            : "";
      item.errorStatus =
        typeof errRec?.status === "number" ? errRec.status : undefined;
      item.errorRetryable =
        typeof errRec?.retryable === "boolean" ? errRec.retryable : undefined;
      item.errorMessage = localized;
    } finally {
      syncActiveItemId(currentRun);
    }
  }

  async function drainQueue(currentRun: number): Promise<void> {
    isRunning.value = true;
    const runController = new AbortController();
    activeRunController = runController;
    void loadParseErrorHelpers().catch(() => {});

    const occupiedLanes = new Set<BatchRateLimitPoolId>();
    let activeWorkers = 0;

    try {
      await new Promise<void>((resolveQueue) => {
        let settled = false;
        const finishIfDone = (): boolean => {
          if (settled) return true;
          const staleOrStopped =
            currentRun !== runSeq || runController.signal.aborted;
          const hasQueued = items.value.some((it) => it.status === "queued");
          if (staleOrStopped || (activeWorkers === 0 && !hasQueued)) {
            settled = true;
            resolveQueue();
            return true;
          }
          return false;
        };

        const scheduleMore = (): void => {
          if (finishIfDone()) return;
          while (
            currentRun === runSeq &&
            !runController.signal.aborted &&
            activeWorkers < maxGlobalConcurrency
          ) {
            const nextItem = items.value.find(
              (it) =>
                it.status === "queued" &&
                !occupiedLanes.has(predictInitialBatchPool(it)),
            );
            if (!nextItem) break;
            const lane = predictInitialBatchPool(nextItem);
            occupiedLanes.add(lane);
            activeWorkers++;
            // Mark parsing synchronously before launching so no sibling scan can pick it twice.
            nextItem.status = "parsing";
            syncActiveItemId(currentRun);

            void parseSingleItem(nextItem, currentRun, runController.signal)
              .finally(() => {
                occupiedLanes.delete(lane);
                activeWorkers--;
                scheduleMore();
              });
          }
          finishIfDone();
        };

        activeScheduleMore = scheduleMore;
        runController.signal.addEventListener("abort", () => finishIfDone(), {
          once: true,
        });
        scheduleMore();
      });
    } finally {
      if (currentRun === runSeq) {
        isRunning.value = false;
        activeItemId.value = null;
        if (activeRunController === runController) {
          activeRunController = null;
        }
        activeScheduleMore = null;
        if (!hasSkipped.value) {
          wasStopped.value = false;
        }
      }
    }
  }

  function startBatch(inputText?: string): BatchExtractResult {
    if (typeof inputText === "string") {
      rawInput.value = inputText;
    }
    if (previewDebounceTimer !== null) {
      clearTimeout(previewDebounceTimer);
      previewDebounceTimer = null;
    }
    previewInput.value = rawInput.value;
    const extracted = extractBatchUrls(rawInput.value, BATCH_MAX_URLS);
    if (extracted.items.length === 0) {
      return extracted;
    }

    runSeq++;
    activeRunController?.abort();
    activeRunController = null;
    activeScheduleMore = null;
    wasStopped.value = false;
    activeFilter.value = "all";

    items.value = extracted.items.map((entry, idx) => ({
      id: `batch-${++itemIdSeq}`,
      index: idx + 1,
      url: entry.url,
      platform: entry.platform,
      platformLabel: resolvePlatformPresentation(entry.platform, locale.value).label,
      dedupeKey: entry.dedupeKey,
      ...(entry.youtubeVideoId ? { youtubeVideoId: entry.youtubeVideoId } : {}),
      isGeneric: entry.isGeneric,
      warnings: [...entry.warnings],
      status: "queued",
      stageText: "",
      cooldownSeconds: 0,
      elapsedMs: 0,
      cacheHit: false,
      media: null,
      analysis: null,
      errorMessage: "",
      errorCode: "",
      errorStatus: undefined,
      errorRetryable: undefined,
      extensionAction: "",
    }));

    const currentRun = runSeq;
    void drainQueue(currentRun);
    return extracted;
  }

  function stopBatch(): void {
    if (!isRunning.value) return;
    runSeq++;
    wasStopped.value = true;
    activeRunController?.abort();
    activeRunController = null;
    activeScheduleMore = null;
    isRunning.value = false;
    activeItemId.value = null;
    const pausedText = locale.value === "en" ? "Paused — click Resume to continue" : "已停止，可点击继续解析";
    for (const item of items.value) {
      if (
        item.status === "queued" ||
        item.status === "waiting" ||
        item.status === "parsing"
      ) {
        item.status = "skipped";
        item.cooldownSeconds = 0;
        item.stageText = pausedText;
      }
    }
  }

  function resumeBatch(): void {
    if (isRunning.value) return;
    let requeued = 0;
    for (const item of items.value) {
      if (item.status === "skipped") {
        item.status = "queued";
        item.stageText = "";
        item.cooldownSeconds = 0;
        requeued++;
      }
    }
    if (requeued === 0) return;
    wasStopped.value = false;
    const currentRun = ++runSeq;
    void drainQueue(currentRun);
  }

  function retryItem(id: string): void {
    const target = items.value.find((it) => it.id === id);
    if (!target) return;
    if (target.status === "parsing" || target.status === "waiting") return;
    target.status = "queued";
    target.stageText = "";
    target.cooldownSeconds = 0;
    target.elapsedMs = 0;
    target.cacheHit = false;
    target.media = null;
    target.analysis = null;
    target.errorMessage = "";
    target.errorCode = "";
    target.errorStatus = undefined;
    target.errorRetryable = undefined;
    target.extensionAction = "";
    if (!isRunning.value) {
      const currentRun = ++runSeq;
      void drainQueue(currentRun);
    } else {
      activeScheduleMore?.();
    }
  }

  function retryFailedItems(): void {
    let count = 0;
    for (const item of items.value) {
      if (item.status === "failed" || item.status === "timeout") {
        item.status = "queued";
        item.stageText = "";
        item.cooldownSeconds = 0;
        item.elapsedMs = 0;
        item.cacheHit = false;
        item.media = null;
        item.analysis = null;
        item.errorMessage = "";
        item.errorCode = "";
        item.errorStatus = undefined;
        item.errorRetryable = undefined;
        item.extensionAction = "";
        count++;
      }
    }
    if (count > 0) {
      if (!isRunning.value) {
        const currentRun = ++runSeq;
        void drainQueue(currentRun);
      } else {
        activeScheduleMore?.();
      }
    }
  }

  function clearAll(): void {
    runSeq++;
    activeRunController?.abort();
    activeRunController = null;
    activeScheduleMore = null;
    isRunning.value = false;
    wasStopped.value = false;
    activeItemId.value = null;
    batchBannerText.value = "";
    rawInput.value = "";
    items.value = [];
    activeFilter.value = "all";
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (previewDebounceTimer !== null) {
        clearTimeout(previewDebounceTimer);
        previewDebounceTimer = null;
      }
      runSeq++;
      activeRunController?.abort();
      activeRunController = null;
      activeScheduleMore = null;
      if (ownsCoordinator) {
        coordinator.dispose();
      }
    });
  }

  return {
    rawInput,
    preview,
    items,
    filteredItems,
    activeFilter,
    stats,
    isRunning,
    wasStopped,
    activeItemId,
    activeItemIds,
    hasResults,
    hasSkipped,
    failedOrTimeoutCount,
    completedCount,
    exportRecords,
    totalExportableResources,
    buildExportText,
    recomputeAnalysisForItems,
    startBatch,
    stopBatch,
    resumeBatch,
    retryItem,
    retryFailedItems,
    clearAll,
  };
}
