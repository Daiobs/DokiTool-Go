import type { DownloadTask, UnifiedMedia } from "../../types/media";
import { filterWhitelistedExtensionRoutes } from "../../core/media";
import {
  WEB_ENQUEUE_KIND_TO_CAPABILITY,
  hasClientExtensionCapability,
} from "../../core/extensionRelease";
import type { WebExtEnqueuePayload } from "../../extension/protocol";
import type { ExtensionBridgeState } from "../../services/extensionBridge";
import {
  createLocalizedMessage,
  localizeDownloadError,
  type DownloadMessageKey,
  type SavePathKey,
} from "../../utils/downloadI18n";
import { checkAbort, type ItemSnapshot } from "./helpers";
import type { useVideoStore } from "../../stores/video";
import {
  buildExtensionBridgeSpec as buildExtensionBridgeSpecWithDeps,
  buildHlsWebBridgePayload,
  extractPayloadCandidateRoutes,
  type BridgeEnqueueItemOptions,
  type BuiltExtensionBridgeSpec,
} from "./extensionBridgeSpec";
import {
  createExtensionTaskStateMapper,
  type UnconfirmedExtTaskRecord,
} from "./extensionTaskStateMapper";
import { createExtensionTaskReconciler } from "./extensionTaskReconciler";

export {
  buildHlsWebBridgePayload,
  extractPayloadCandidateRoutes,
  type BridgeEnqueueItemOptions,
  type BuiltExtensionBridgeSpec,
};

const loadExtensionBridge = () => import("../../services/extensionBridge");

export const EXTENSION_DIRECT_FALLBACK_CODES = new Set<string>([
  "NO_CHROME_RUNTIME",
  "BRIDGE_TIMEOUT",
  "EXTENSION_UNAVAILABLE",
  "EMPTY_RESPONSE",
  "BRIDGE_ERROR",
  "UNSUPPORTED_ACTION",
  "FORBIDDEN_ORIGIN",
]);

export function hasExternalExtensionRuntime(): boolean {
  const g = globalThis as unknown as {
    chrome?: { runtime?: { sendMessage?: unknown } };
  };
  return typeof g.chrome?.runtime?.sendMessage === "function";
}

export interface RunExtensionBridgeDownloadParams {
  snapshot?: ItemSnapshot;
  retryId?: number;
  controller?: AbortController;
  filename: string;
  payload: WebExtEnqueuePayload;
  savePathKey?: SavePathKey;
  savePathLabel: string;
  startStatusKey?: DownloadMessageKey;
  startStatusText: string;
  selectionKey: string;
  autoRefreshUsed?: boolean;
  enqueueOptions?: BridgeEnqueueItemOptions;
  fallbackOnAllEnqueueErrors?: boolean;
  verifyRequiredCapability?: boolean;
  missingCapabilityToastKey?: DownloadMessageKey;
  onBridgeUnavailable?: () => Promise<boolean> | boolean;
}

export interface ExtensionBridgeRunnerDeps {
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
  ) => void;
  onRequireExtension?: () => void;
  taskFor: (id: number) => DownloadTask | undefined;
  ownsTask: (id: number, controller: AbortController) => boolean;
  selectionInFlight: (
    selectionKey: string | undefined,
    excludeId?: number,
  ) => boolean;
  selectionBusyNotice: () => void;
  refreshable: (snapshot: ItemSnapshot) => boolean;
  refreshSnapshotItem: (
    snapshot: ItemSnapshot,
    signal: AbortSignal,
    onRateLimitWait?: (seconds: number) => void,
    onRefreshedMedia?: (media: UnifiedMedia) => void,
  ) => Promise<ItemSnapshot["item"]>;
  fileTaskSelections: Map<number, string>;
  videoRetries: Map<number, (forceRefresh?: boolean) => Promise<boolean>>;
  enqueueItem: (
    snapshot: ItemSnapshot,
    retryId?: number,
    refresh?: boolean,
    options?: BridgeEnqueueItemOptions,
  ) => Promise<boolean>;
  downloadFile: (
    url: string,
    filename: string,
    downloadId: number,
    controller: AbortController,
    startedAt: number,
  ) => Promise<void>;
  onEnqueueReject?: (
    reason: "in_flight" | "extension_unavailable",
    snapshot?: ItemSnapshot,
  ) => void;
}

export function createExtensionBridgeRunner(deps: ExtensionBridgeRunnerDeps) {
  const {
    videoStore,
    apiContext,
    getLocale,
    t,
    showToast,
    onRequireExtension,
    taskFor,
    ownsTask,
    selectionInFlight,
    selectionBusyNotice,
    refreshable,
    refreshSnapshotItem,
    fileTaskSelections,
    videoRetries,
    enqueueItem,
    downloadFile,
    onEnqueueReject,
  } = deps;

  const unconfirmedExtTasks = new Map<number, UnconfirmedExtTaskRecord>();

  const stateMapper = createExtensionTaskStateMapper({
    videoStore,
    getLocale,
    t,
    showToast,
    onRequireExtension,
    taskFor,
    ownsTask,
    refreshable,
    unconfirmedExtTasks,
  });

  const reconciler = createExtensionTaskReconciler({
    videoStore,
    getLocale,
    t,
    showToast,
    taskFor,
    ownsTask,
    refreshable,
    enqueueItem,
    loadExtensionBridge,
    unconfirmedExtTasks,
    stateMapper,
  });

  const {
    markUnconfirmedTaskBlocked,
    finalizeBridgeTaskError,
    markExtensionUpgradeRequired,
  } = stateMapper;

  const {
    startExtensionStatusPolling,
    createExtensionCancelListener,
    settlePrevUnconfirmedExtensionTask,
    ensureBridgeReconnectSubscription,
    hasUnconfirmedExtensionTask,
    reconcileUnconfirmedBeforeWebRetry,
  } = reconciler;

  async function pingExtensionForDownload(
    bridge: typeof import("../../services/extensionBridge"),
  ): Promise<ExtensionBridgeState> {
    return bridge.pingInstalledExtension({
      cacheTtlMs: bridge.EXTENSION_BRIDGE_PING_CACHE_TTL_MS,
    });
  }

  function buildExtensionBridgeSpec(
    snapshot: ItemSnapshot,
  ): BuiltExtensionBridgeSpec | null {
    return buildExtensionBridgeSpecWithDeps(snapshot, {
      apiContext,
      getLocale,
      t,
    });
  }

  function runExtensionBridgeDownload(
    params: RunExtensionBridgeDownloadParams,
  ): Promise<boolean> {
    const {
      snapshot,
      retryId,
      filename,
      payload,
      savePathKey,
      savePathLabel,
      startStatusKey,
      startStatusText,
      selectionKey,
    } = params;

    if (selectionInFlight(selectionKey, retryId)) {
      onEnqueueReject?.("in_flight", snapshot);
      selectionBusyNotice();
      return Promise.resolve(false);
    }

    const prevUnconfirmed =
      retryId !== undefined ? unconfirmedExtTasks.get(retryId) : undefined;
    const id =
      retryId ??
      videoStore.addDownload({
        filename,
        statusText: t("status_ext_connecting"),
        statusMessage: createLocalizedMessage("status_ext_connecting"),
      });
    fileTaskSelections.set(id, selectionKey);
    const controller = params.controller ?? new AbortController();
    const startedAt = Date.now();
    // Stay fail-closed until the extension explicitly confirms totalIsExact === true
    // on live status polls (protects against legacy v0.1.2 extensions omitting totalIsExact).
    const initialTotalIsExact = false;
    videoStore.updateDownload(id, {
      filename,
      ...(payload.kind === "youtube_direct" ? { url: payload.url } : {}),
      abortController: controller,
      status: "preparing",
      statusText: t("status_ext_connecting"),
      statusMessage: createLocalizedMessage("status_ext_connecting"),
      savePath: "extension",
      savePathKey,
      savePathLabel,
      extTaskId: prevUnconfirmed?.extTaskId,
      extPhase: "queued",
      extErrorCode: undefined,
      canOpenFolder: false,
      error: null,
      errorMessage: null,
      nativeAvailable: false,
      refreshAvailable: snapshot
        ? refreshable(snapshot)
        : Boolean(taskFor(id)?.refreshAvailable),
      filenameWarning: null,
      loaded: 0,
      total: payload.sizeBytes ?? 0,
      totalIsExact: initialTotalIsExact,
      transferred: 0,
      progressKind: "bytes",
      elapsed: 0,
      speed: 0,
      averageSpeed: 0,
      percent: 0,
      observation: undefined,
      deliveryId: undefined,
      transport: undefined,
    });
    if (snapshot) {
      videoRetries.set(id, (forceRefresh = false) =>
        enqueueItem(snapshot, id, forceRefresh, params.enqueueOptions),
      );
    } else if (!videoRetries.has(id)) {
      videoRetries.set(id, async () => {
        const currentTask = taskFor(id);
        if (currentTask?.url) {
          await downloadFile(
            currentTask.url,
            currentTask.filename || filename,
            id,
            new AbortController(),
            Date.now(),
          );
          return true;
        }
        return false;
      });
    }

    return (async () => {
      let extTaskId: string | null = null;
      let cancelListener: (() => void) | null = null;
      let observedInstalledVersion = "";
      try {
        const bridge = await loadExtensionBridge();
        ensureBridgeReconnectSubscription(bridge);
        checkAbort(controller.signal);
        if (!ownsTask(id, controller)) return false;

        const suppressPerItemExtFailure = Boolean(
          retryId === undefined &&
            (params.enqueueOptions?.extensionOnly || snapshot?.isExternal),
        );
        const failExtUnavailable = (code: string): boolean => {
          onEnqueueReject?.("extension_unavailable", snapshot);
          if (suppressPerItemExtFailure) {
            if (ownsTask(id, controller)) {
              videoStore.removeDownload?.(id);
              fileTaskSelections.delete(id);
              videoRetries.delete(id);
            }
            return false;
          }
          const toastKey = params.missingCapabilityToastKey ?? "toast_install_ext_first";
          const msg = t(toastKey);
          videoStore.updateDownload(id, {
            status: "failed",
            statusText: t("status_ext_failed"),
            statusMessage: createLocalizedMessage("status_ext_failed"),
            extPhase: "failed",
            extErrorCode: code,
            error: msg,
            errorMessage: createLocalizedMessage(toastKey),
            speed: 0,
            abortController: null,
          });
          showToast(msg, "warning", 6000);
          onRequireExtension?.();
          return false;
        };
        const failExtUpgrade = (code: string, ver: string): boolean => {
          onEnqueueReject?.("extension_unavailable", snapshot);
          if (suppressPerItemExtFailure) return failExtUnavailable(code);
          markExtensionUpgradeRequired(id, code, ver);
          return false;
        };

        if (params.verifyRequiredCapability) {
          const requiredCap = WEB_ENQUEUE_KIND_TO_CAPABILITY[payload.kind];
          const extState = await pingExtensionForDownload(bridge);
          observedInstalledVersion = extState.version;
          checkAbort(controller.signal);
          if (!ownsTask(id, controller)) return false;
          if (!extState.connected) {
            if (prevUnconfirmed) {
              markUnconfirmedTaskBlocked({
                id,
                rec: prevUnconfirmed,
                statusKey: "status_state_pending",
                errorKey: "err_ext_state_unconfirmed",
                errorCode: "EXTENSION_UNAVAILABLE",
                snapshot,
              });
              return false;
            }
            if (params.onBridgeUnavailable) {
              return await params.onBridgeUnavailable();
            }
            return failExtUnavailable("EXTENSION_UNAVAILABLE");
          }
          if (
            !hasClientExtensionCapability(
              {
                extensionConnected: extState.connected,
                extensionVersion: extState.version,
                extensionCapabilities: extState.capabilities,
              },
              requiredCap,
            )
          ) {
            if (params.onBridgeUnavailable) {
              if (prevUnconfirmed) {
                const settled = await settlePrevUnconfirmedExtensionTask({
                  bridge,
                  id,
                  controller,
                  rec: prevUnconfirmed,
                  mode: "cancel_for_replace",
                  filename,
                  payload,
                  snapshot,
                  autoRefreshUsed: params.autoRefreshUsed,
                  enqueueOptions: params.enqueueOptions,
                });
                if (settled.outcome === "handled") {
                  return settled.accepted;
                }
              }
              return await params.onBridgeUnavailable();
            }
            return failExtUpgrade("UNSUPPORTED_CAPABILITY", extState.version);
          }
        }

        if (prevUnconfirmed) {
          const settled = await settlePrevUnconfirmedExtensionTask({
            bridge,
            id,
            controller,
            rec: prevUnconfirmed,
            mode: params.autoRefreshUsed
              ? "cancel_for_replace"
              : "reattach_or_probe",
            filename,
            payload,
            snapshot,
            autoRefreshUsed: params.autoRefreshUsed,
            enqueueOptions: params.enqueueOptions,
          });
          if (settled.outcome === "handled") {
            return settled.accepted;
          }
        }

        const enq = await bridge.enqueueMediaViaExtension(payload);
        if (!enq.ok) {
          const fallbackInstalledVersion =
            observedInstalledVersion ||
            bridge.getLatestExtensionBridgeState?.().version ||
            "";
          bridge.invalidateExtensionPingCache();
          checkAbort(controller.signal);
          if (!ownsTask(id, controller)) return false;
          if (
            params.onBridgeUnavailable &&
            (params.fallbackOnAllEnqueueErrors ||
              (enq.code && EXTENSION_DIRECT_FALLBACK_CODES.has(enq.code)))
          ) {
            return await params.onBridgeUnavailable();
          }
          if (enq.code === "UNSUPPORTED_ACTION") {
            return failExtUpgrade(enq.code, fallbackInstalledVersion);
          }
          if (
            enq.code === "NO_CHROME_RUNTIME" ||
            enq.code === "EXTENSION_UNAVAILABLE"
          ) {
            return failExtUnavailable(enq.code);
          }
          if (enq.code === "UNWHITELISTED_CDN") {
            const payloadRoutes = extractPayloadCandidateRoutes(payload);
            if (
              payloadRoutes.length > 0 &&
              filterWhitelistedExtensionRoutes(payloadRoutes, apiContext)
                .length > 0
            ) {
              return failExtUpgrade(enq.code, fallbackInstalledVersion);
            }
          }
          const rawEnqErr = enq.error || "";
          const errMsg = rawEnqErr
            ? localizeDownloadError(rawEnqErr, undefined, getLocale(), enq.code)
            : t("err_ext_connect_failed");
          videoStore.updateDownload(id, {
            status: "failed",
            statusText: t("status_ext_failed"),
            statusMessage: createLocalizedMessage("status_ext_failed"),
            extPhase: "failed",
            extErrorCode: enq.code,
            error: errMsg,
            errorMessage: rawEnqErr
              ? null
              : createLocalizedMessage("err_ext_connect_failed"),
            speed: 0,
            abortController: null,
          });
          showToast(errMsg, "error", 5000);
          return false;
        }

        extTaskId = enq.data.taskId;
        unconfirmedExtTasks.delete(id);
        if (controller.signal.aborted || !ownsTask(id, controller)) {
          void bridge.cancelExtensionTask(extTaskId).catch(() => {});
          checkAbort(controller.signal);
          return false;
        }
        cancelListener = createExtensionCancelListener({
          bridge,
          id,
          extTaskId,
          record: {
            extTaskId,
            filename,
            payload,
            startedAt,
            snapshot,
            autoRefreshUsed: params.autoRefreshUsed,
            enqueueOptions: params.enqueueOptions,
          },
        });
        controller.signal.addEventListener("abort", cancelListener, {
          once: true,
        });

        videoStore.updateDownload(id, {
          extTaskId,
          extPhase: "downloading",
          canOpenFolder: false,
          status: "downloading",
          statusText: startStatusText,
          statusMessage: startStatusKey
            ? createLocalizedMessage(startStatusKey)
            : null,
          percent: 0,
        });

        const activeExtTaskId = extTaskId;
        const activeCancelListener = cancelListener;
        cancelListener = null;
        startExtensionStatusPolling({
          bridge,
          id,
          controller,
          activeExtTaskId,
          activeCancelListener,
          filename,
          payload,
          startedAt,
          snapshot,
          autoRefreshUsed: params.autoRefreshUsed,
          enqueueOptions: params.enqueueOptions,
        });
        return true;
      } catch (error) {
        finalizeBridgeTaskError(id, controller, error);
        return false;
      } finally {
        if (cancelListener) {
          controller.signal.removeEventListener("abort", cancelListener);
          cancelListener = null;
        }
      }
    })();
  }

  /**
   * Attempts optional extension delegation for a task that has a Web fallback.
   * Restores `savePath*` fields cleanly if the bridge is unavailable so the
   * caller can continue on pure-Web transport without boilerplate duplication.
   */
  async function tryDelegateOptionalExtensionBridge(params: {
    downloadId: number;
    controller: AbortController;
    runParams: Omit<
      RunExtensionBridgeDownloadParams,
      "retryId" | "controller" | "onBridgeUnavailable"
    >;
  }): Promise<{ delegated: boolean; accepted: boolean }> {
    let fellBack = false;
    const accepted = await runExtensionBridgeDownload({
      ...params.runParams,
      retryId: params.downloadId,
      controller: params.controller,
      onBridgeUnavailable: () => {
        fellBack = true;
        return false;
      },
    });
    if (!fellBack) {
      return { delegated: true, accepted };
    }
    if (ownsTask(params.downloadId, params.controller)) {
      videoStore.updateDownload(params.downloadId, {
        savePath: undefined,
        savePathKey: undefined,
        savePathLabel: undefined,
      });
    }
    return { delegated: false, accepted: false };
  }

  function tryHandleExtensionBridgeEnqueue(
    snapshot: ItemSnapshot,
    retryId?: number,
    refresh = false,
    options?: BridgeEnqueueItemOptions,
  ): Promise<boolean> | null {
    const initialSpec = buildExtensionBridgeSpec(snapshot);
    if (!initialSpec) return null;

    if (!refresh) {
      return runExtensionBridgeDownload({
        snapshot,
        retryId,
        ...initialSpec,
        verifyRequiredCapability: true,
        autoRefreshUsed: Boolean(options?.autoRefreshUsed),
        enqueueOptions: options,
      });
    }

    if (selectionInFlight(initialSpec.selectionKey, retryId)) {
      onEnqueueReject?.("in_flight", snapshot);
      selectionBusyNotice();
      return Promise.resolve(false);
    }

    const id =
      retryId ??
      videoStore.addDownload({
        filename: initialSpec.filename,
        statusText: t("status_refreshing_link"),
        statusMessage: createLocalizedMessage("status_refreshing_link"),
      });
    fileTaskSelections.set(id, initialSpec.selectionKey);
    const controller = new AbortController();
    const canRefresh = refreshable(snapshot);
    const refreshStatusKey: DownloadMessageKey = options?.autoRefreshUsed
      ? "status_expired_auto_refresh"
      : "status_refreshing_link";
    videoStore.updateDownload(id, {
      filename: initialSpec.filename,
      abortController: controller,
      status: "preparing",
      statusText: t(refreshStatusKey),
      statusMessage: createLocalizedMessage(refreshStatusKey),
      savePath: "extension",
      savePathKey: initialSpec.savePathKey,
      savePathLabel: initialSpec.savePathLabel,
      error: null,
      errorMessage: null,
      nativeAvailable: false,
      refreshAvailable: canRefresh,
      speed: 0,
      percent: 0,
    });
    videoRetries.set(id, (forceRefresh = false) =>
      enqueueItem(snapshot, id, forceRefresh, options),
    );

    return (async () => {
      try {
        if (!canRefresh) {
          throw new Error(t("err_refresh_missing_entry"));
        }
        const freshItem = await refreshSnapshotItem(
          snapshot,
          controller.signal,
          (sec) => {
            if (!ownsTask(id, controller)) return;
            const waitMsg = createLocalizedMessage("status_rate_limit_wait", {
              sec,
            });
            videoStore.updateDownload(id, {
              statusText: t(waitMsg.key, waitMsg.params),
              statusMessage: waitMsg,
            });
          },
        );
        if (!ownsTask(id, controller)) return false;
        const freshSnapshot: ItemSnapshot = Object.freeze({
          ...snapshot,
          item: freshItem,
        });
        const freshSpec = buildExtensionBridgeSpec(freshSnapshot);
        if (!freshSpec) {
          throw new Error(t("err_refresh_not_ext_eligible"));
        }
        videoRetries.set(id, (forceRefresh = false) =>
          enqueueItem(freshSnapshot, id, forceRefresh, options),
        );
        return await runExtensionBridgeDownload({
          snapshot: freshSnapshot,
          retryId: id,
          controller,
          ...freshSpec,
          verifyRequiredCapability: true,
          autoRefreshUsed: true,
          enqueueOptions: options,
        });
      } catch (error) {
        if (!ownsTask(id, controller)) return false;
        const cancelled =
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        const rawErr =
          error instanceof Error && error.message ? error.message : "";
        const errMsg = rawErr
          ? localizeDownloadError(rawErr, undefined, getLocale())
          : t("err_refresh_failed");
        videoStore.updateDownload(id, {
          status: cancelled ? "cancelled" : "failed",
          statusText: cancelled
            ? t("status_cancelled")
            : t("status_ext_failed"),
          statusMessage: createLocalizedMessage(
            cancelled ? "status_cancelled" : "status_ext_failed",
          ),
          error: cancelled ? null : errMsg,
          errorMessage: cancelled
            ? null
            : rawErr
              ? null
              : createLocalizedMessage("err_refresh_failed"),
          abortController: null,
          speed: 0,
          refreshAvailable: canRefresh,
        });
        if (!cancelled) {
          showToast(errMsg, "error", 5000);
        }
        return false;
      }
    })();
  }

  return {
    pingExtensionForDownload,
    runExtensionBridgeDownload,
    tryDelegateOptionalExtensionBridge,
    buildExtensionBridgeSpec,
    tryHandleExtensionBridgeEnqueue,
    hasUnconfirmedExtensionTask,
    reconcileUnconfirmedBeforeWebRetry,
  };
}
