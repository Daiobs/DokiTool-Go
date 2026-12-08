import type { YouTubeHelperState } from "../../types/media";
import { sourceUrl } from "../../utils/mediaContract";
import { filterWhitelistedExtensionRoutes } from "../../core/media";
import { resolveExecutionPlan } from "../../core/media/executionPlanner";
import {
  canAttemptDirectAttachment,
  comparableUrl,
  formatYouTubeSavePathLabel,
  isImageDownloadTarget,
  isToutiaovodVideoUrl,
  resolveYouTubeSavePathKey,
  triggerBrowserDownload,
  type SourceContext,
} from "./helpers";
import {
  hasExternalExtensionRuntime,
  type RunExtensionBridgeDownloadParams,
} from "./extensionBridgeRunner";
import {
  createLocalizedMessage,
  formatSavePathLabel,
  type DownloadMessageKey,
} from "../../utils/downloadI18n";
import type { ExtensionBridgeState } from "../../services/extensionBridge";
import type { useVideoStore } from "../../stores/video";

export interface CorsDirectFallbackDeps {
  videoStore: ReturnType<typeof useVideoStore>;
  apiContext: { apiOrigin: string };
  getLocale: () => string;
  t: (
    key: DownloadMessageKey,
    params?: Record<string, string | number>,
  ) => string;
  showToast: (
    message: string,
    type?: "success" | "error" | "warning" | "info",
    duration?: number,
  ) => unknown;
  currentYouTubeHelper: () => YouTubeHelperState | undefined;
  sourceContexts: Map<number, SourceContext>;
  fileTaskSelections: Map<number, string>;
  deliveryTasks: Map<string, number>;
  ownsTask: (id: number, controller: AbortController) => boolean;
  loadExtensionBridge: () => Promise<
    typeof import("../../services/extensionBridge")
  >;
  pingExtensionForDownload: (
    bridge: typeof import("../../services/extensionBridge"),
  ) => Promise<ExtensionBridgeState>;
  tryDelegateOptionalExtensionBridge: (params: {
    downloadId: number;
    controller: AbortController;
    runParams: Omit<
      RunExtensionBridgeDownloadParams,
      "retryId" | "controller" | "onBridgeUnavailable"
    >;
  }) => Promise<{ delegated: boolean; accepted: boolean }>;
}

/**
 * Handles downloads whose direct CDN URL blocks browser CORS fetch:
 * 1. YouTube direct extension handoff (when helper is ready via extension)
 * 2. Direct signed-attachment browser navigation handoff
 * 3. Connected extension whitelisted direct download fallback
 * 4. Manual tab / click fallback with localized guidance
 *
 * Returns `{ handedOffToExtension }` so the caller's `finally` block knows
 * whether to leave `abortController` owned by the extension runner.
 */
export async function handleCorsBlockedDirectDownload(
  params: {
    url: string;
    filename: string;
    downloadId: number;
    deliveryId: string;
    controller: AbortController;
  },
  deps: CorsDirectFallbackDeps,
): Promise<{ handedOffToExtension: boolean }> {
  const { url, filename, downloadId, deliveryId, controller } = params;
  const {
    videoStore,
    apiContext,
    getLocale,
    t,
    showToast,
    currentYouTubeHelper,
    sourceContexts,
    fileTaskSelections,
    deliveryTasks,
    ownsTask,
    loadExtensionBridge,
    pingExtensionForDownload,
    tryDelegateOptionalExtensionBridge,
  } = deps;

  if (controller.signal.aborted) {
    videoStore.updateDownload(downloadId, {
      deliveryId,
      status: "cancelled",
      statusText: t("status_cancelled"),
      statusMessage: createLocalizedMessage("status_cancelled"),
      abortController: null,
      error: t("err_user_cancelled"),
      errorMessage: createLocalizedMessage("err_user_cancelled"),
      nativeAvailable: true,
    });
    return { handedOffToExtension: false };
  }

  const ctx = sourceContexts.get(downloadId);
  const ytHelper = ctx?.snapshot?.isExternal
    ? ctx.snapshot.youtubeHelper
    : (ctx?.snapshot?.youtubeHelper ?? currentYouTubeHelper());
  if (ytHelper && ytHelper.status !== "ready") {
    videoStore.removeDownload(downloadId);
    showToast(
      ytHelper.message || t("toast_install_ext_first"),
      "warning",
      5000,
    );
    return { handedOffToExtension: false };
  }

  if (ytHelper?.status === "ready" && ytHelper.provider === "extension") {
    const matchedSource = (ctx?.sources ?? []).find(
      (s) => comparableUrl(sourceUrl(s, apiContext)) === comparableUrl(url),
    );
    const knownSize = matchedSource?.size_bytes || 0;
    const formatMime = ctx?.formatMime;
    const selectionKey =
      fileTaskSelections.get(downloadId) ||
      JSON.stringify([
        ctx?.snapshot?.version ?? videoStore.resultVersion,
        comparableUrl(url),
        "ext-yt-direct",
      ]);
    const extYtRes = await tryDelegateOptionalExtensionBridge({
      downloadId,
      controller,
      runParams: {
        snapshot: ctx?.snapshot,
        filename,
        payload: {
          kind: "youtube_direct",
          platform:
            ctx?.snapshot?.platform ||
            (ctx?.snapshot?.isExternal
              ? "media"
              : videoStore.resultData?.platform || "media"),
          title:
            ctx?.snapshot?.title ||
            (ctx?.snapshot?.isExternal
              ? filename
              : videoStore.resultData?.title || filename),
          filename,
          url,
          ...(knownSize ? { sizeBytes: knownSize } : {}),
          ...(formatMime ? { mimeType: formatMime } : {}),
        },
        savePathKey: "ext_direct",
        savePathLabel: formatSavePathLabel("ext_direct", getLocale()),
        startStatusKey: "status_ext_bg_saving",
        startStatusText: t("status_ext_bg_saving"),
        selectionKey,
        autoRefreshUsed: ctx?.autoRefreshUsed,
        enqueueOptions: ctx?.enqueueOptions,
      },
    });
    if (extYtRes.delegated) {
      deliveryTasks.delete(deliveryId);
      return { handedOffToExtension: extYtRes.accepted };
    }
    if (!ownsTask(downloadId, controller)) {
      return { handedOffToExtension: false };
    }
  }

  if (canAttemptDirectAttachment(url)) {
    if (triggerBrowserDownload(url, filename, true)) {
      videoStore.updateDownload(downloadId, {
        deliveryId,
        transport: "browser_native",
        status: "handed-off",
        statusText: t("status_handed_off"),
        statusMessage: createLocalizedMessage("status_handed_off"),
        savePath: "browser_native",
        savePathKey: resolveYouTubeSavePathKey("browser_native"),
        savePathLabel: formatYouTubeSavePathLabel(
          "browser_native",
          getLocale(),
        ),
        abortController: null,
        percent: 0,
        loaded: 0,
        total: 0,
        speed: 0,
        elapsed: 0,
        averageSpeed: 0,
        transferred: 0,
        error: null,
        errorMessage: null,
        progressKind: "bytes",
        nativeAvailable: true,
        observation: undefined,
        transferElapsed: undefined,
        timing: undefined,
        workerBuild: undefined,
      });
      showToast(t("toast_native_attachment_started"), "info", 6000);
      return { handedOffToExtension: false };
    }
    videoStore.updateDownload(downloadId, {
      deliveryId,
      transport: undefined,
      status: "manual",
      statusText: t("status_manual"),
      statusMessage: createLocalizedMessage("status_manual"),
      abortController: null,
      percent: 0,
      loaded: 0,
      total: 0,
      speed: 0,
      elapsed: 0,
      averageSpeed: 0,
      transferred: 0,
      error: null,
      errorMessage: null,
      progressKind: "bytes",
      nativeAvailable: true,
      observation: undefined,
      transferElapsed: undefined,
      timing: undefined,
      workerBuild: undefined,
    });
    showToast(t("toast_popup_blocked_open_source"), "info", 6000);
    return { handedOffToExtension: false };
  }

  if (!ytHelper && hasExternalExtensionRuntime()) {
    const ctx = sourceContexts.get(downloadId);
    const whitelistedRoutes = filterWhitelistedExtensionRoutes(
      [url, ...(ctx?.routes ?? [])],
      apiContext,
    );
    if (whitelistedRoutes.length > 0) {
      const bridge = await loadExtensionBridge();
      if (controller.signal.aborted || !ownsTask(downloadId, controller)) {
        return { handedOffToExtension: false };
      }
      const extState = await pingExtensionForDownload(bridge);
      if (controller.signal.aborted || !ownsTask(downloadId, controller)) {
        return { handedOffToExtension: false };
      }
      const plan = resolveExecutionPlan(
        {
          deliveryKind: "file",
          whitelistedForExtension: true,
          corsBlockedDirect: true,
        },
        {
          extensionConnected: extState.connected,
          extensionVersion: extState.version,
          extensionCapabilities: extState.capabilities,
        },
      );
      if (plan.channel === "extension_direct") {
        const matchedSource = (ctx?.sources ?? []).find(
          (s) =>
            comparableUrl(sourceUrl(s, apiContext)) ===
            comparableUrl(whitelistedRoutes[0]),
        );
        const knownSize = matchedSource?.size_bytes || 0;
        const formatMime = ctx?.formatMime;
        const selectionKey =
          fileTaskSelections.get(downloadId) ||
          JSON.stringify([
            ctx?.snapshot?.version ?? videoStore.resultVersion,
            comparableUrl(whitelistedRoutes[0]),
            "ext-cors-direct",
          ]);
        const extCorsRes = await tryDelegateOptionalExtensionBridge({
          downloadId,
          controller,
          runParams: {
            snapshot: ctx?.snapshot,
            filename,
            payload: {
              kind: "direct_download",
              platform:
                ctx?.snapshot?.platform ||
                (ctx?.snapshot?.isExternal
                  ? "media"
                  : videoStore.resultData?.platform || "media"),
              title:
                ctx?.snapshot?.title ||
                (ctx?.snapshot?.isExternal
                  ? filename
                  : videoStore.resultData?.title || filename),
              filename,
              routes: whitelistedRoutes,
              ...(knownSize ? { sizeBytes: knownSize } : {}),
              ...(formatMime ? { mimeType: formatMime } : {}),
            },
            savePathKey: "ext_direct",
            savePathLabel: formatSavePathLabel("ext_direct", getLocale()),
            startStatusKey: "status_ext_bg_saving",
            startStatusText: t("status_ext_bg_saving"),
            selectionKey,
            autoRefreshUsed: ctx?.autoRefreshUsed,
            enqueueOptions: ctx?.enqueueOptions,
          },
        });
        if (extCorsRes.delegated) {
          deliveryTasks.delete(deliveryId);
          return { handedOffToExtension: extCorsRes.accepted };
        }
        if (!ownsTask(downloadId, controller)) {
          return { handedOffToExtension: false };
        }
      }
    }
  }

  const manualCtx = sourceContexts.get(downloadId);
  const isToutiaoManual = isToutiaovodVideoUrl(url);
  const isImageManual =
    !isToutiaoManual &&
    isImageDownloadTarget(url, filename, manualCtx?.itemType);
  const openedManualTab =
    isToutiaoManual || isImageManual
      ? triggerBrowserDownload(url, filename, true)
      : false;
  const nonToutiaoManualKey: DownloadMessageKey = isImageManual
    ? openedManualTab
      ? "toast_manual_cors_image_opened"
      : "toast_manual_cors_image_click"
    : "toast_manual_cors_video_click";
  const nonToutiaoManualHint = t(nonToutiaoManualKey);
  videoStore.updateDownload(downloadId, {
    deliveryId,
    transport: undefined,
    status: "manual",
    statusText: t("status_manual"),
    statusMessage: createLocalizedMessage("status_manual"),
    abortController: null,
    percent: 0,
    loaded: 0,
    total: 0,
    speed: 0,
    elapsed: 0,
    averageSpeed: 0,
    transferred: 0,
    error: null,
    errorMessage: null,
    fallbackReason: isToutiaoManual ? null : nonToutiaoManualHint,
    fallbackMessage: isToutiaoManual
      ? null
      : createLocalizedMessage(nonToutiaoManualKey),
    progressKind: "bytes",
    nativeAvailable: true,
    observation: undefined,
    transferElapsed: undefined,
    timing: undefined,
    workerBuild: undefined,
  });
  showToast(
    isToutiaoManual
      ? openedManualTab
        ? t("toast_manual_toutiao_opened")
        : t("toast_manual_toutiao_click")
      : nonToutiaoManualHint,
    "info",
    6000,
  );
  return { handedOffToExtension: false };
}
