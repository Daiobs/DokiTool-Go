import { computed, getCurrentScope, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import { detectClientAssistedParseKind } from "../core/platformDomains";
import { apiConfig } from "../services/apiConfig";
import { extractShareUrl } from "../utils/urlExtractor";
import type {
  parseTikTokViaExtension as parseTikTokViaExtensionFn,
  parseYouTubeViaExtension as parseYouTubeViaExtensionFn,
  pingInstalledExtension,
} from "../services/extensionBridge";
import type { useVideoStore } from "../stores/video";
import type {
  MediaItem,
  ToastType,
  UnifiedMedia,
} from "../types/media";
import type { ParseLocalizedMessage } from "../utils/parseErrorI18n";
import {
  getLoadedParseErrorI18n,
  loadParseErrorHelpers,
  loadParseErrorI18n,
  parseErrorModulesVersion,
} from "../utils/parseErrorLoader";

export class HttpStatusError extends Error {
  status: number;
  retry_after_seconds?: number;
  rateLimitRetried?: boolean;
  code?: string;
  retryable?: boolean;
  rawMessage?: string;
  localizedMessage?: ParseLocalizedMessage;
  constructor(
    message: string,
    status: number,
    retryAfterSeconds?: number,
    code?: string,
    meta?: {
      rawMessage?: string;
      localizedMessage?: ParseLocalizedMessage;
      retryable?: boolean;
    },
  ) {
    super(message);
    this.status = status;
    if (retryAfterSeconds! > 0 && Number.isFinite(retryAfterSeconds)) {
      this.retry_after_seconds = Math.ceil(retryAfterSeconds!);
    }
    this.code = code;
    if (typeof meta?.retryable === "boolean") {
      this.retryable = meta.retryable;
    }
    if (meta && "rawMessage" in meta) {
      this.rawMessage = meta.rawMessage;
    }
    if (meta?.localizedMessage) {
      this.localizedMessage = meta.localizedMessage;
    }
  }
}

function parseRetryAfterSeconds(
  response: Response,
  payload?: unknown,
): number | undefined {
  if (response.status !== 429 && response.status !== 503) return undefined;
  for (const v of [
    (payload as any)?.error?.retry_after_seconds,
    response.headers.get("Retry-After"),
  ]) {
    const n = Number(v);
    if (n > 0 && Number.isFinite(n)) return Math.ceil(n);
  }
  return undefined;
}

export async function withRateLimitRetry<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  onRateLimitWait?: (seconds: number) => void,
): Promise<T> {
  const abortErr = () =>
    signal?.reason ?? new DOMException("Aborted", "AbortError");
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw abortErr();
    try {
      return await operation();
    } catch (error: any) {
      if (error?.rateLimitRetried) throw error;
      const wait = error?.retry_after_seconds;
      if (error?.status !== 429 || !(wait > 0 && wait <= 15) || attempt >= 2) {
        if (error?.status === 429 && !Object.isFrozen(error)) {
          error.rateLimitRetried = true;
        }
        throw error;
      }
      for (let sec = Math.ceil(wait); sec > 0; sec--) {
        if (signal?.aborted) throw abortErr();
        onRateLimitWait?.(sec);
        await new Promise<void>((res, rej) => {
          const stop = () => {
            clearTimeout(timer);
            rej(abortErr());
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", stop);
            res();
          }, 1000);
          signal?.addEventListener("abort", stop, { once: true });
          if (signal?.aborted) stop();
        });
      }
    }
  }
}

export async function fetchJSON(
  url: string,
  signal?: AbortSignal,
  init?: RequestInit,
  locale?: string,
): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(
    () =>
      controller.abort(
        Object.assign(
          new Error(
            locale === "en"
              ? "Parse request timed out — please retry."
              : "解析请求超时，请重试",
          ),
          { localizedMessage: { key: "err_parse_timeout" as const } },
        ),
      ),
    75000,
  );
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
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
      const errorCode =
        (payload as any)?.error?.code || (payload as any)?.code || undefined;
      const retryAfter = parseRetryAfterSeconds(response, payload);
      const rawServerMsg =
        typeof (payload as any)?.error?.message === "string"
          ? (payload as any).error.message
          : "";
      const errorRetryable =
        typeof (payload as any)?.error?.retryable === "boolean"
          ? (payload as any).error.retryable
          : undefined;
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
      throw new HttpStatusError(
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
    }
    return payload;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

export function resolveApiUrl(raw: string, locale?: string): string {
  if (!raw.startsWith("/api/resolve?") || /[\\\s#]/.test(raw))
    throw new Error(
      locale === "en" ? "Invalid item resolve URL." : "条目解析地址无效",
    );
  return (
    apiConfig.baseUrl +
    raw +
    (new URLSearchParams(raw.split("?")[1]).has("schema_version")
      ? ""
      : "&schema_version=1.0")
  );
}

export function resolveRefreshApiUrl(raw: string, locale?: string): string {
  if (
    typeof raw !== "string" ||
    (!raw.startsWith("/api/resolve?") && !raw.startsWith("/api/parse?")) ||
    /[\\\s#]/.test(raw) ||
    raw.includes("..")
  ) {
    throw new Error(
      locale === "en" ? "Invalid item refresh URL." : "条目刷新地址无效",
    );
  }
  const queryPart = raw.slice(raw.indexOf("?") + 1);
  return (
    apiConfig.baseUrl +
    raw +
    (new URLSearchParams(queryPart).has("schema_version")
      ? ""
      : "&schema_version=1.0")
  );
}
export function useVideoParser(options: {
  videoStore: ReturnType<typeof useVideoStore>;
  locale: Ref<string>;
  showToast: (message: string, type?: ToastType, duration?: number) => unknown;
  pingExtension?: typeof pingInstalledExtension;
  parseYouTubeViaExtension?: typeof parseYouTubeViaExtensionFn;
  parseTikTokViaExtension?: typeof parseTikTokViaExtensionFn;
}) {
  const { videoStore, showToast } = options;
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

  type ParseErrorSource =
    | { kind: "none" }
    | { kind: "message"; message: ParseLocalizedMessage }
    | { kind: "bilingual"; zh: string; en: string }
    | {
        kind: "api";
        rawMessage: string;
        code: string;
        status?: number;
        retryAfterSeconds?: number;
        isMismatch?: boolean;
      };

  const inputUrl = shallowRef(""),
    parseErrorSource = ref<ParseErrorSource>({ kind: "none" }),
    parseErrorCode = shallowRef(""),
    parseErrorStatus = shallowRef<number | undefined>(undefined),
    parseErrorRetryable = shallowRef<boolean | undefined>(undefined),
    parseErrorRetryAfter = shallowRef<number | undefined>(undefined),
    parseStatusText = shallowRef(""),
    retryCooldownSeconds = shallowRef(0),
    currentPlatform = shallowRef("all"),
    platformMismatchDetected = shallowRef(false),
    extensionErrorAction = shallowRef<"" | "install" | "upgrade">(""),
    desktopExtensionGuide = shallowRef(false);

  const parseError = computed<string>({
    get() {
      void parseErrorModulesVersion.value;
      const src = parseErrorSource.value;
      if (src.kind === "none") return "";
      const curLocale = options.locale.value;
      const i18n = getLoadedParseErrorI18n();
      if (!i18n) {
        void loadParseErrorHelpers().catch(() => {});
      }
      if (src.kind === "message") {
        if (i18n) return i18n.formatParseErrorMessage(src.message, curLocale);
        return curLocale === "en" ? "Parse failed" : "解析失败";
      }
      if (src.kind === "bilingual") {
        return curLocale === "en" ? src.en : src.zh;
      }
      if (src.isMismatch) {
        return curLocale === "en"
          ? 'Link does not match the selected platform. Please switch back to "All".'
          : "链接与所选平台不匹配，请切回「所有平台」再试";
      }
      const localized = i18n
        ? i18n.localizeApiErrorMessage(src.rawMessage, {
            code: src.code,
            status: src.status,
            retryAfterSeconds: src.retryAfterSeconds,
            locale: curLocale,
          })
        : "";
      if (localized) return localized;
      if (src.rawMessage) return src.rawMessage;
      if (i18n) {
        return src.status
          ? i18n.formatParseErrorText("err_parse_http_failed", curLocale, {
              status: src.status,
            })
          : i18n.formatParseErrorText("err_parse_failed", curLocale);
      }
      return curLocale === "en" ? "Parse failed" : "解析失败";
    },
    set(val: string) {
      const trimmed = typeof val === "string" ? val : "";
      if (!trimmed) {
        parseErrorSource.value = { kind: "none" };
        return;
      }
      parseErrorSource.value = {
        kind: "api",
        rawMessage: trimmed,
        code: parseErrorCode.value,
        status: parseErrorStatus.value,
        retryAfterSeconds: parseErrorRetryAfter.value,
        isMismatch: platformMismatchDetected.value,
      };
    },
  });
  const parseButtonState = ref<string>("idle");
  const parseButtonError = ref<Error | null>(null);
  const parseButton = {
    state: parseButtonState,
    error: parseButtonError,
    isLoading: computed(() => parseButtonState.value === "loading"),
    isDisabled: computed(
      () =>
        parseButtonState.value === "loading" ||
        parseButtonState.value === "disabled",
    ),
    canClick: computed(
      () =>
        parseButtonState.value === "idle" || parseButtonState.value === "error",
    ),
    reset: () => {
      parseButtonState.value = "idle";
      parseButtonError.value = null;
    },
    setLoading: (loading: boolean) => {
      parseButtonState.value = loading ? "loading" : "idle";
    },
  };
  let generation = 0,
    active: AbortController | null = null,
    cooldownTimer: ReturnType<typeof setInterval> | null = null;
  const clearRetryCooldown = () => {
    if (cooldownTimer !== null) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    retryCooldownSeconds.value = 0;
  };
  const startRetryCooldown = (seconds: number) => {
    clearRetryCooldown();
    const sec = Math.max(0, Math.min(30, Math.ceil(seconds)));
    if (sec <= 0) return;
    retryCooldownSeconds.value = sec;
    cooldownTimer = setInterval(() => {
      if (retryCooldownSeconds.value <= 1) {
        clearRetryCooldown();
      } else {
        retryCooldownSeconds.value -= 1;
      }
    }, 1000);
    (cooldownTimer as { unref?: () => void })?.unref?.();
  };
  if (getCurrentScope()) {
    onScopeDispose(clearRetryCooldown);
  }
  const invalidate = () => {
    generation++;
    active?.abort();
    active = null;
    clearRetryCooldown();
    parseButton.reset();
    parseError.value = "";
    parseErrorCode.value = "";
    parseErrorStatus.value = undefined;
    parseErrorRetryable.value = undefined;
    parseErrorRetryAfter.value = undefined;
    parseStatusText.value = "";
    platformMismatchDetected.value = false;
    extensionErrorAction.value = "";
    desktopExtensionGuide.value = false;
    videoStore.clearResult();
  };
  watch([inputUrl, currentPlatform], invalidate, { flush: "sync" });

  async function requestStandardParse(
    url: string,
    signal: AbortSignal,
  ): Promise<UnifiedMedia> {
    const payloadPromise =
      apiConfig.mode === "secure"
        ? import("../services/secureApiClient").then(({ secureApiClient }) =>
            secureApiClient!.parse(
              {
                url,
                platform: currentPlatform.value,
                locale: options.locale.value === "en" ? "en" : "zh-CN",
                schema_version: "1.0",
              },
              { signal },
            ),
          )
        : fetchJSON(
            `${apiConfig.parseUrl}?schema_version=1.0&platform=${encodeURIComponent(currentPlatform.value)}&url=${encodeURIComponent(url)}`,
            signal,
            undefined,
            options.locale.value,
          );
    const [
      payload,
      { validateMediaEnvelope, withEnvelopeWarnings },
      { withTbvideoItems },
    ] = await Promise.all([
      payloadPromise,
      import("../utils/mediaContract"),
      import("../services/tbvideo"),
    ]);
    return withEnvelopeWarnings(
      withTbvideoItems(validateMediaEnvelope(payload)),
      payload,
    );
  }

  async function parseYouTubeWithHelper(
    _url: string,
    videoId: string,
    run: number,
    controller: AbortController,
  ): Promise<void> {
    const { runYouTubeHelperParse } = await import("../utils/parseHelpers");
    if (run !== generation || controller.signal.aborted) return;
    await runYouTubeHelperParse({
      videoId,
      locale: options.locale.value,
      signal: controller.signal,
      isCurrent: () => run === generation && !controller.signal.aborted,
      pingExtension,
      parseYouTubeViaExtension,
      onHelperReady: () => {},
      onStageChange: (_stage, statusText) => {
        if (run === generation && !controller.signal.aborted) {
          parseStatusText.value = statusText;
        }
      },
      setResult: (media) => videoStore.setResult(media),
      setError: (msg, duration, meta) => {
        if (meta?.code) {
          parseErrorCode.value = meta.code;
        } else if (
          !parseErrorCode.value &&
          /验证|登录|login|sign[- ]?in|verification/i.test(msg)
        ) {
          parseErrorCode.value = "LOGIN_REQUIRED";
        }
        if (typeof meta?.retryable === "boolean") {
          parseErrorRetryable.value = meta.retryable;
        }
        desktopExtensionGuide.value = Boolean(meta?.desktopExtensionGuide);
        if (meta?.localized) {
          parseErrorSource.value = {
            kind: "bilingual",
            zh: meta.localized.zh,
            en: meta.localized.en,
          };
        } else {
          parseError.value = msg;
        }
        showToast(msg, "error", duration);
      },
    });
  }

  async function requestStandardParseWithRetry(
    url: string,
    run: number,
    controller: AbortController,
    signal?: AbortSignal,
  ): Promise<UnifiedMedia> {
    const activeSignal = signal ?? controller.signal;
    return withRateLimitRetry(
      () => requestStandardParse(url, activeSignal),
      activeSignal,
      (sec) => {
        if (run === generation && !controller.signal.aborted) {
          parseStatusText.value =
            options.locale.value === "en"
              ? `Rate limited — retrying automatically in ${sec}s…`
              : `请求较频繁，${sec} 秒后自动重试…`;
        }
      },
    );
  }

  async function parseTikTokWithHelper(
    url: string,
    run: number,
    controller: AbortController,
  ): Promise<void> {
    const { runTikTokHelperParse } = await import("../utils/parseHelpers");
    if (run !== generation || controller.signal.aborted) return;
    await runTikTokHelperParse({
      url,
      locale: options.locale.value,
      signal: controller.signal,
      isCurrent: () => run === generation && !controller.signal.aborted,
      pingExtension,
      parseTikTokViaExtension,
      requestStandardParse: (targetUrl, sig) =>
        requestStandardParseWithRetry(targetUrl, run, controller, sig),
      onStageChange: (_stage, statusText) => {
        if (run === generation && !controller.signal.aborted) {
          parseStatusText.value = statusText;
        }
      },
      onExtensionAction: (action) => {
        if (run === generation && !controller.signal.aborted) {
          extensionErrorAction.value = action;
        }
      },
      setResult: (media) => videoStore.setResult(media),
      setError: (msg, duration, meta) => {
        if (meta?.code) {
          parseErrorCode.value = meta.code;
        } else if (!parseErrorCode.value) {
          if (
            extensionErrorAction.value ||
            /服务端访问受限|服务端直连访问受限|access is currently restricted/i.test(msg)
          ) {
            parseErrorCode.value = "UPSTREAM_BLOCKED";
          } else if (/验证|登录|login|sign[- ]?in|verification/i.test(msg)) {
            parseErrorCode.value = "LOGIN_REQUIRED";
          }
        }
        if (typeof meta?.retryable === "boolean") {
          parseErrorRetryable.value = meta.retryable;
        }
        desktopExtensionGuide.value = Boolean(meta?.desktopExtensionGuide);
        if (meta?.localized) {
          parseErrorSource.value = {
            kind: "bilingual",
            zh: meta.localized.zh,
            en: meta.localized.en,
          };
        } else {
          parseError.value = msg;
        }
        showToast(msg, "error", duration);
      },
    });
  }

  async function parseVideo() {
    if (active || retryCooldownSeconds.value > 0) return;
    const url = extractShareUrl(inputUrl.value);
    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname)
        throw new Error();
    } catch {
      invalidate();
      await loadParseErrorHelpers().catch(() => null);
      parseErrorCode.value = "INVALID_INPUT";
      parseErrorStatus.value = 400;
      parseErrorSource.value = {
        kind: "message",
        message: { key: "err_parse_invalid_url" },
      };
      return;
    }
    if (url !== inputUrl.value) inputUrl.value = url;
    const run = ++generation,
      controller = new AbortController();
    active = controller;
    void loadParseErrorHelpers().catch(() => {});
    videoStore.clearResult();
    parseErrorSource.value = { kind: "none" };
    parseErrorCode.value = "";
    parseErrorStatus.value = undefined;
    parseErrorRetryable.value = undefined;
    parseErrorRetryAfter.value = undefined;
    parseStatusText.value = "";
    platformMismatchDetected.value = false;
    extensionErrorAction.value = "";
    desktopExtensionGuide.value = false;
    parseButton.setLoading(true);
    try {
      if (currentPlatform.value !== "all") {
        const { detectUrlPlatform } = await import("../utils/parseHelpers");
        if (run !== generation || controller.signal.aborted) return;
        const detected = detectUrlPlatform(url);
        if (detected && detected !== currentPlatform.value) {
          invalidate();
          await loadParseErrorHelpers().catch(() => null);
          parseErrorCode.value = "PLATFORM_MISMATCH";
          parseErrorStatus.value = 400;
          platformMismatchDetected.value = true;
          parseErrorSource.value = {
            kind: "api",
            rawMessage: "",
            code: "PLATFORM_MISMATCH",
            status: 400,
            isMismatch: true,
          };
          showToast(parseError.value, "error");
          return;
        }
      }
      const clientAssistedKind = detectClientAssistedParseKind(
        url,
        currentPlatform.value,
      );
      let youtubeVideoId = "";
      if (clientAssistedKind === "youtube_helper") {
        const { extractYouTubeVideoId } = await import(
          "../utils/youtube/helperValidation.js"
        );
        if (run !== generation || controller.signal.aborted) return;
        youtubeVideoId = extractYouTubeVideoId(url);
      }
      if (youtubeVideoId) {
        await parseYouTubeWithHelper(url, youtubeVideoId, run, controller);
      } else if (clientAssistedKind === "tiktok_helper") {
        await parseTikTokWithHelper(url, run, controller);
      } else {
        parseStatusText.value =
          options.locale.value === "en"
            ? "Detecting platform & extracting watermark-free media…"
            : "正在识别链接并提取无水印媒体信息…";
        const data = await requestStandardParseWithRetry(url, run, controller);
        if (run === generation && !controller.signal.aborted)
          videoStore.setResult(data);
      }
    } catch (error) {
      if (run !== generation || controller.signal.aborted) return;
      await loadParseErrorHelpers().catch(() => null);
      if (run !== generation || controller.signal.aborted) return;
      const errRec = error as
        | (Error & {
            code?: string;
            status?: number;
            retryable?: boolean;
            retry_after_seconds?: number;
            rawMessage?: string;
            localizedMessage?: ParseLocalizedMessage;
          })
        | null;
      const rawMsg =
        error instanceof Error
          ? error.message
          : options.locale.value === "en"
            ? "Parse failed"
            : "解析失败";
      const sourceRawMsg =
        typeof errRec?.rawMessage === "string" ? errRec.rawMessage : rawMsg;
      const isMismatch =
        currentPlatform.value !== "all" &&
        ((error instanceof HttpStatusError &&
          error.code === "PLATFORM_MISMATCH") ||
          /对应平台|平台不匹配|platform mismatch|does not match the selected platform/i.test(
            sourceRawMsg,
          ));
      platformMismatchDetected.value = isMismatch;
      parseErrorCode.value = isMismatch
        ? "PLATFORM_MISMATCH"
        : typeof errRec?.code === "string"
          ? errRec.code
          : "";
      parseErrorStatus.value =
        typeof errRec?.status === "number" ? errRec.status : undefined;
      parseErrorRetryable.value =
        typeof errRec?.retryable === "boolean" ? errRec.retryable : undefined;
      parseErrorRetryAfter.value =
        typeof errRec?.retry_after_seconds === "number"
          ? errRec.retry_after_seconds
          : undefined;
      if (isMismatch) {
        parseErrorSource.value = {
          kind: "api",
          rawMessage: sourceRawMsg,
          code: "PLATFORM_MISMATCH",
          status: parseErrorStatus.value,
          retryAfterSeconds: parseErrorRetryAfter.value,
          isMismatch: true,
        };
      } else if (errRec?.localizedMessage) {
        parseErrorSource.value = {
          kind: "message",
          message: errRec.localizedMessage,
        };
      } else if (!(error instanceof Error)) {
        parseErrorSource.value = {
          kind: "message",
          message: { key: "err_parse_failed" },
        };
      } else {
        parseErrorSource.value = {
          kind: "api",
          rawMessage: sourceRawMsg,
          code: parseErrorCode.value,
          status: parseErrorStatus.value,
          retryAfterSeconds: parseErrorRetryAfter.value,
        };
      }
      if (parseErrorRetryAfter.value && parseErrorRetryAfter.value > 0) {
        startRetryCooldown(parseErrorRetryAfter.value);
      } else if (
        parseErrorStatus.value === 429 ||
        parseErrorCode.value === "RATE_LIMITED" ||
        parseErrorCode.value === "UPSTREAM_BLOCKED" ||
        parseErrorCode.value === "CONTENT_UNAVAILABLE"
      ) {
        startRetryCooldown(5);
      }
      showToast(parseError.value, "error");
    } finally {
      if (run === generation) {
        active = null;
        parseStatusText.value = "";
        parseButton.reset();
      }
    }
  }
  async function switchToAllAndRetry(): Promise<void> {
    const preservedUrl = inputUrl.value;
    currentPlatform.value = "all";
    if (inputUrl.value !== preservedUrl) {
      inputUrl.value = preservedUrl;
    }
    platformMismatchDetected.value = false;
    if (inputUrl.value.trim()) {
      await parseVideo();
    }
  }
  function cancelParse(): void {
    if (active) invalidate();
  }
  function extractCandidateShareUrl(
    rawResolveUrl: string,
    rawRefreshUrl: string,
    item: MediaItem,
  ): string {
    for (const candidate of [rawResolveUrl, rawRefreshUrl]) {
      if (!candidate) continue;
      try {
        const parsed = new URL(candidate, "https://snap.dokitool.com");
        const u = parsed.searchParams.get("url")?.trim();
        if (u) return u;
        if (
          /^https?:\/\//i.test(candidate) &&
          !parsed.pathname.startsWith("/api/")
        ) {
          return candidate;
        }
      } catch {
        // ignore malformed relative query
      }
    }
    if (item.state !== "unavailable" && item.source_url?.trim()) {
      return item.source_url.trim();
    }
    return videoStore.resultData?.source_url?.trim() || "";
  }

  function matchResolvedMediaItem(
    data: UnifiedMedia,
    item: MediaItem,
    rawResolveUrl: string,
    resolveOptions?: {
      attachmentId?: string;
    },
  ): MediaItem {
    if (resolveOptions?.attachmentId) {
      const matchedAtt = data.attachments?.find(
        (candidate) => candidate.id === resolveOptions.attachmentId,
      );
      if (!matchedAtt)
        throw new Error(
          options.locale.value === "en"
            ? "Refreshed response is missing the original audio track — please parse again."
            : "解析响应缺少原伴随音轨，请重新解析并选择",
        );
      return {
        id: item.id,
        type: matchedAtt.resource.role === "image" ? "image" : "audio",
        title: matchedAtt.title ?? item.title,
        variants: [
          {
            id: "resource",
            metadata: matchedAtt.resource.metadata,
            delivery: matchedAtt.resource.delivery,
          },
        ],
        default: null,
        default_unavailable_reason: "processing_required",
      };
    }
    const exactMatch = data.items.find((candidate) => candidate.id === item.id);
    const resolved =
      exactMatch ??
      (!rawResolveUrl &&
      data.items.length === 1 &&
      data.items[0].type === item.type
        ? { ...data.items[0], id: item.id }
        : undefined);
    if (!resolved)
      throw new Error(
        options.locale.value === "en"
          ? "Resolved response is missing the requested item."
          : "解析响应缺少所请求条目",
      );
    return resolved;
  }

  async function resolveItem(
    item: MediaItem,
    signal?: AbortSignal,
    resolveOptions?: {
      onRateLimitWait?: (seconds: number) => void;
      refreshUrl?: string;
      attachmentId?: string;
      onRefreshedMedia?: (media: UnifiedMedia) => void;
    },
  ): Promise<MediaItem> {
    if (item.state === "unavailable") throw new Error(item.error.message);
    const rawResolveUrl = item.resolve_url?.trim() || "";
    const rawRefreshUrl = !rawResolveUrl
      ? resolveOptions?.refreshUrl?.trim() || ""
      : "";
    const candidateShareUrl = extractCandidateShareUrl(
      rawResolveUrl,
      rawRefreshUrl,
      item,
    );
    const clientAssistedKind = candidateShareUrl
      ? detectClientAssistedParseKind(candidateShareUrl, "all")
      : null;

    if (
      clientAssistedKind === "youtube_helper" ||
      clientAssistedKind === "tiktok_helper"
    ) {
      const startVersion = videoStore.resultVersion;
      const effectiveSignal = signal ?? new AbortController().signal;
      let refreshedData: UnifiedMedia | null = null;
      let helperErr = "";
      if (clientAssistedKind === "youtube_helper") {
        const [{ extractYouTubeVideoId }, { runYouTubeHelperParse }] =
          await Promise.all([
            import("../utils/youtube/helperValidation.js"),
            import("../utils/parseHelpers"),
          ]);
        const videoId = extractYouTubeVideoId(candidateShareUrl);
        if (videoId) {
          await runYouTubeHelperParse({
            videoId,
            locale: options.locale.value,
            signal: effectiveSignal,
            isCurrent: () => !effectiveSignal.aborted,
            pingExtension,
            parseYouTubeViaExtension,
            onHelperReady: () => {},
            onStageChange: () => {},
            setResult: (media) => {
              refreshedData = media;
            },
            setError: (msg) => {
              helperErr = msg;
            },
          });
        }
      } else {
        const { runTikTokHelperParse } = await import("../utils/parseHelpers");
        await runTikTokHelperParse({
          url: candidateShareUrl,
          locale: options.locale.value,
          signal: effectiveSignal,
          isCurrent: () => !effectiveSignal.aborted,
          pingExtension,
          parseTikTokViaExtension,
          requestStandardParse,
          onStageChange: () => {},
          onExtensionAction: () => {},
          setResult: (media) => {
            refreshedData = media;
          },
          setError: (msg) => {
            helperErr = msg;
          },
        });
      }
      if (effectiveSignal.aborted) throw new DOMException("Aborted", "AbortError");
      if (refreshedData) {
        const resolvedMedia = refreshedData as UnifiedMedia;
        const helperState = (resolvedMedia.extra?.youtube_helper ??
          resolvedMedia.extra?.client_helper) as
          | { status?: string; message?: string }
          | undefined;
        if (
          clientAssistedKind === "youtube_helper" &&
          (helperState?.status === "missing" ||
            helperState?.status === "outdated")
        ) {
          throw new Error(
            helperState.message ||
              (options.locale.value === "en"
                ? "DokiTool Chrome extension is required to refresh YouTube links."
                : "刷新 YouTube 链接需要启用新版 DokiTool Chrome 官方扩展"),
          );
        }
        resolveOptions?.onRefreshedMedia?.(resolvedMedia);
        if (resolvedMedia.warnings?.length) {
          videoStore.mergeWarnings?.(resolvedMedia.warnings, startVersion);
        }
        return matchResolvedMediaItem(
          resolvedMedia,
          item,
          rawResolveUrl,
          resolveOptions,
        );
      }
      if (helperErr) {
        throw new Error(helperErr);
      }
      throw new Error(
        options.locale.value === "en"
          ? "Failed to refresh the media link — please parse again."
          : "链接刷新失败，请重新解析后重试",
      );
    }

    if (!rawResolveUrl && !rawRefreshUrl) {
      const { readyItem } = await import("../utils/mediaContract");
      if (readyItem(item)) return item;
      throw new Error(
        options.locale.value === "en"
          ? "Item is missing a resolve URL."
          : "条目缺少解析入口",
      );
    }
    const startVersion = videoStore.resultVersion;
    const url = rawResolveUrl
      ? resolveApiUrl(rawResolveUrl, options.locale.value)
      : resolveRefreshApiUrl(rawRefreshUrl, options.locale.value);
    const [
      rawPayload,
      { validateMediaEnvelope, extractEnvelopeWarnings },
      { withTbvideoItems },
    ] = await Promise.all([
      withRateLimitRetry(
        () => fetchJSON(url, signal, undefined, options.locale.value),
        signal,
        resolveOptions?.onRateLimitWait,
      ),
      import("../utils/mediaContract"),
      import("../services/tbvideo"),
    ]);
    const data = withTbvideoItems(validateMediaEnvelope(rawPayload));
    resolveOptions?.onRefreshedMedia?.(data);
    const resolvedWarnings = extractEnvelopeWarnings(rawPayload, data);
    if (resolvedWarnings.length) {
      videoStore.mergeWarnings?.(resolvedWarnings, startVersion);
    }
    return matchResolvedMediaItem(data, item, rawResolveUrl, resolveOptions);
  }
  return {
    inputUrl,
    parseError,
    parseErrorCode,
    parseErrorStatus,
    parseErrorRetryable,
    parseErrorRetryAfter,
    parseStatusText,
    retryCooldownSeconds,
    currentPlatform,
    platformMismatchDetected,
    extensionErrorAction,
    desktopExtensionGuide,
    parseButton,
    parseVideo,
    switchToAllAndRetry,
    cancelParse,
    resolveItem,
    selectPlatform: (platform: string) => {
      currentPlatform.value = platform;
    },
  };
}
