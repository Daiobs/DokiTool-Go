import { computed, ref, shallowRef, watch, type Ref } from "vue";
import { detectClientAssistedParseKind } from "../core/platformDomains";
import { apiConfig } from "../services/apiConfig";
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
import {
  formatDownloadText,
  localizeApiErrorMessage,
} from "../utils/downloadI18n";

export class HttpStatusError extends Error {
  status: number;
  retry_after_seconds?: number;
  rateLimitRetried?: boolean;
  code?: string;
  constructor(
    message: string,
    status: number,
    retryAfterSeconds?: number,
    code?: string,
  ) {
    super(message);
    this.status = status;
    if (retryAfterSeconds! > 0 && Number.isFinite(retryAfterSeconds)) {
      this.retry_after_seconds = Math.ceil(retryAfterSeconds!);
    }
    this.code = code;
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
        new Error(formatDownloadText("err_parse_timeout", locale)),
      ),
    75000,
  );
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const payload = await response.json().catch(() => {
      throw new HttpStatusError(
        formatDownloadText("err_parse_invalid_json", locale, {
          status: response.status,
        }),
        response.status,
        parseRetryAfterSeconds(response),
      );
    });
    if (!response.ok) {
      const errorCode =
        (payload as any)?.error?.code || (payload as any)?.code || undefined;
      const retryAfter = parseRetryAfterSeconds(response, payload);
      const rawServerMsg =
        typeof (payload as any)?.error?.message === "string"
          ? (payload as any).error.message
          : "";
      const localizedMsg =
        localizeApiErrorMessage(rawServerMsg, {
          code: errorCode,
          status: response.status,
          retryAfterSeconds: retryAfter,
          locale,
        }) ||
        formatDownloadText("err_parse_http_failed", locale, {
          status: response.status,
        });
      throw new HttpStatusError(
        localizedMsg,
        response.status,
        retryAfter,
        errorCode,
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
    throw new Error(formatDownloadText("err_resolve_url_invalid", locale));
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
    throw new Error(formatDownloadText("err_refresh_url_invalid", locale));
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

  const inputUrl = shallowRef(""),
    parseError = shallowRef(""),
    parseErrorCode = shallowRef(""),
    parseErrorStatus = shallowRef<number | undefined>(undefined),
    parseErrorRetryAfter = shallowRef<number | undefined>(undefined),
    parseStatusText = shallowRef(""),
    currentPlatform = shallowRef("all"),
    platformMismatchDetected = shallowRef(false),
    extensionErrorAction = shallowRef<"" | "install" | "upgrade">("");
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
    active: AbortController | null = null;
  const invalidate = () => {
    generation++;
    active?.abort();
    active = null;
    parseButton.reset();
    parseError.value = "";
    parseErrorCode.value = "";
    parseErrorStatus.value = undefined;
    parseErrorRetryAfter.value = undefined;
    parseStatusText.value = "";
    platformMismatchDetected.value = false;
    extensionErrorAction.value = "";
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
      setError: (msg, duration) => {
        if (!parseErrorCode.value && /验证|登录|login/i.test(msg)) {
          parseErrorCode.value = "LOGIN_REQUIRED";
        }
        parseError.value = msg;
        showToast(msg, "error", duration);
      },
    });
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
      requestStandardParse,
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
      setError: (msg, duration) => {
        if (!parseErrorCode.value) {
          if (
            extensionErrorAction.value ||
            /服务端访问受限|服务端直连访问受限|access is currently restricted/i.test(msg)
          ) {
            parseErrorCode.value = "UPSTREAM_BLOCKED";
          } else if (/验证|登录|login/i.test(msg)) {
            parseErrorCode.value = "LOGIN_REQUIRED";
          }
        }
        parseError.value = msg;
        showToast(msg, "error", duration);
      },
    });
  }

  async function parseVideo() {
    if (active) return;
    const extracted = (
      inputUrl.value
        .match(
          /https?:\/\/[^\s<>"'\p{Script=Han}\u2014\u2018-\u201D\u2026\u203B\u3000-\u303F\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF]+/iu,
        )?.[0]
        .replace(/[.,;!?]+$/, "") || inputUrl.value
    ).trim();
    const hashIdx = extracted.indexOf("#");
    const url = (hashIdx >= 0 ? extracted.slice(0, hashIdx) : extracted)
      .replace(/[.,;!?]+$/, "")
      .trim();
    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname)
        throw new Error();
    } catch {
      invalidate();
      parseError.value = formatDownloadText(
        "err_parse_invalid_url",
        options.locale.value,
      );
      parseErrorCode.value = "INVALID_INPUT";
      parseErrorStatus.value = 400;
      return;
    }
    if (url !== inputUrl.value) inputUrl.value = url;
    const isEn = options.locale.value === "en";
    const mismatchMsg = isEn
      ? 'Link does not match the selected platform. Please switch back to "All".'
      : "链接与所选平台不匹配，请切回「所有平台」再试";
    const run = ++generation,
      controller = new AbortController();
    active = controller;
    videoStore.clearResult();
    parseError.value = "";
    parseErrorCode.value = "";
    parseErrorStatus.value = undefined;
    parseErrorRetryAfter.value = undefined;
    parseStatusText.value = "";
    platformMismatchDetected.value = false;
    extensionErrorAction.value = "";
    parseButton.setLoading(true);
    try {
      if (currentPlatform.value !== "all") {
        const { detectUrlPlatform } = await import("../utils/parseHelpers");
        if (run !== generation || controller.signal.aborted) return;
        const detected = detectUrlPlatform(url);
        if (detected && detected !== currentPlatform.value) {
          invalidate();
          parseError.value = mismatchMsg;
          parseErrorCode.value = "PLATFORM_MISMATCH";
          parseErrorStatus.value = 400;
          platformMismatchDetected.value = true;
          showToast(mismatchMsg, "error");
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
        const data = await requestStandardParse(url, controller.signal);
        if (run === generation && !controller.signal.aborted)
          videoStore.setResult(data);
      }
    } catch (error) {
      if (run !== generation || controller.signal.aborted) return;
      const rawMsg =
        error instanceof Error
          ? error.message
          : formatDownloadText("err_parse_failed", options.locale.value);
      const errRec = error as
        | (Error & {
            code?: string;
            status?: number;
            retry_after_seconds?: number;
          })
        | null;
      const isMismatch =
        currentPlatform.value !== "all" &&
        ((error instanceof HttpStatusError &&
          error.code === "PLATFORM_MISMATCH") ||
          /对应平台|平台不匹配|platform mismatch|does not match the selected platform/i.test(
            rawMsg,
          ));
      platformMismatchDetected.value = isMismatch;
      parseErrorCode.value = isMismatch
        ? "PLATFORM_MISMATCH"
        : typeof errRec?.code === "string"
          ? errRec.code
          : "";
      parseErrorStatus.value =
        typeof errRec?.status === "number" ? errRec.status : undefined;
      parseErrorRetryAfter.value =
        typeof errRec?.retry_after_seconds === "number"
          ? errRec.retry_after_seconds
          : undefined;
      const localizedMsg = localizeApiErrorMessage(rawMsg, {
        code: parseErrorCode.value,
        status: parseErrorStatus.value,
        retryAfterSeconds: parseErrorRetryAfter.value,
        locale: options.locale.value,
      });
      parseError.value =
        isMismatch && (isEn || !rawMsg.includes("所有平台"))
          ? mismatchMsg
          : localizedMsg || rawMsg;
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
    if (!rawResolveUrl && !rawRefreshUrl) {
      const { readyItem } = await import("../utils/mediaContract");
      if (readyItem(item)) return item;
      throw new Error(
        formatDownloadText("err_resolve_missing_entry", options.locale.value),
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
    if (resolveOptions?.attachmentId) {
      const matchedAtt = data.attachments?.find(
        (candidate) => candidate.id === resolveOptions.attachmentId,
      );
      if (!matchedAtt)
        throw new Error(
          formatDownloadText(
            "err_resolve_missing_attachment",
            options.locale.value,
          ),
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
        formatDownloadText("err_resolve_missing_item", options.locale.value),
      );
    return resolved;
  }
  return {
    inputUrl,
    parseError,
    parseErrorCode,
    parseErrorStatus,
    parseErrorRetryAfter,
    parseStatusText,
    currentPlatform,
    platformMismatchDetected,
    extensionErrorAction,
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
