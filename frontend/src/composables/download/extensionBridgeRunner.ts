import type {
  DownloadTask,
  ReadyVariant,
  UnifiedMedia,
} from "../../types/media";
import {
  availableSources,
  readyItem,
  readyVariant,
  sourceRoutes,
} from "../../utils/mediaContract";
import {
  filterWhitelistedExtensionRoutes,
  isAudioOnlyVariant,
  resolveProtectedExtensionAudioRoutes,
  resolveWhitelistedExtensionHlsRoutes,
  resolveWhitelistedExtensionMuxSpec,
} from "../../core/media";
import {
  LATEST_EXTENSION_VERSION,
  WEB_ENQUEUE_KIND_TO_CAPABILITY,
  hasClientExtensionCapability,
  type ExtensionDownloadCapability,
} from "../../core/extensionRelease";
import type {
  WebExtEnqueuePayload,
  WebExtHlsOptionsPayload,
  WebExtTaskPhase,
} from "../../extension/protocol";
import type { ExtensionBridgeState } from "../../services/extensionBridge";
import {
  createLocalizedMessage,
  formatDownloadText,
  formatSavePathLabel,
  localizeDownloadError,
  type DownloadMessageKey,
  type SavePathKey,
} from "../../utils/downloadI18n";
import {
  checkAbort,
  filenameFor,
  type ItemSnapshot,
} from "./helpers";
import type { useVideoStore } from "../../stores/video";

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

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    (timer as { unref?: () => void })?.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function extensionPhaseMessageKey(phase: WebExtTaskPhase): DownloadMessageKey {
  switch (phase) {
    case "queued":
      return "status_ext_queued";
    case "downloading":
      return "status_ext_downloading";
    case "muxing":
      return "status_ext_muxing";
    case "saving":
      return "status_ext_saving";
    case "completed":
      return "status_ext_completed";
    case "cancelled":
      return "status_cancelled";
    default:
      return "status_ext_failed";
  }
}

function extensionPhaseStatusText(
  phase: WebExtTaskPhase,
  locale?: string,
): string {
  return formatDownloadText(extensionPhaseMessageKey(phase), locale);
}

/**
 * Extracts every media URL carried by any `WebExtEnqueuePayload` variant so
 * `UNWHITELISTED_CDN` upgrade detection covers all bridged download kinds
 * (including `dash_mux`, `youtube_mux`, and `hls_download`).
 */
export function extractPayloadCandidateRoutes(
  payload: WebExtEnqueuePayload,
): string[] {
  switch (payload.kind) {
    case "direct_download":
    case "hls_download":
      return payload.routes;
    case "youtube_direct":
      return [payload.url];
    case "dash_mux":
      return [...payload.dashMux.videoRoutes, ...payload.dashMux.audioRoutes];
    case "youtube_mux":
      return [payload.youtubeMux.videoUrl, payload.youtubeMux.audioUrl];
    default: {
      const _exhaustive: never = payload;
      void _exhaustive;
      return [];
    }
  }
}

function parsePositiveBoundInt(
  raw: unknown,
  maxValue: number,
): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const rounded = Math.round(raw);
  return Number.isSafeInteger(rounded) && rounded >= 1 && rounded <= maxValue
    ? rounded
    : undefined;
}

function sanitizeOptionalRepId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.includes("://") ||
    !/^[A-Za-z0-9._:@/+=-]{1,128}$/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export function buildHlsWebBridgePayload(params: {
  platform: string;
  title: string;
  filename: string;
  routes: string[];
  variant: ReadyVariant;
  mode: "adaptive" | "single";
  sizeBytes?: number;
}): Extract<WebExtEnqueuePayload, { kind: "hls_download" }> {
  const { platform, title, filename, routes, variant, mode, sizeBytes } = params;
  const audioOnly = isAudioOnlyVariant(variant);
  const preferredHeight = parsePositiveBoundInt(
    variant.metadata?.height,
    8640,
  );
  const preferredBitrate = parsePositiveBoundInt(
    variant.metadata?.video_bitrate_bps ?? variant.metadata?.bitrate_bps,
    200_000_000,
  );
  const selection =
    variant.delivery.kind === "hls" ? variant.delivery.selection : undefined;
  const videoRepresentationId = sanitizeOptionalRepId(
    selection?.video_representation_id,
  );
  const audioRepresentationId = sanitizeOptionalRepId(
    selection?.audio_representation_id,
  );
  const hls: WebExtHlsOptionsPayload = {
    mode,
    ...(audioOnly ? { qualityPreference: "audio" } : {}),
    ...(preferredHeight !== undefined ? { preferredHeight } : {}),
    ...(preferredBitrate !== undefined ? { preferredBitrate } : {}),
    ...(videoRepresentationId ? { videoRepresentationId } : {}),
    ...(audioRepresentationId ? { audioRepresentationId } : {}),
  };
  const mimeType: "video/mp4" | "audio/mp4" | "video/mp2t" =
    mode === "adaptive"
      ? audioOnly
        ? "audio/mp4"
        : "video/mp4"
      : filename.toLowerCase().endsWith(".m4a")
        ? "audio/mp4"
        : filename.toLowerCase().endsWith(".ts")
          ? "video/mp2t"
          : "video/mp4";
  return {
    kind: "hls_download",
    platform: platform || "media",
    title: title || filename,
    filename,
    routes,
    hls,
    ...(sizeBytes && Number.isSafeInteger(sizeBytes) && sizeBytes > 0
      ? { sizeBytes }
      : {}),
    mimeType,
  };
}

export interface BridgeEnqueueItemOptions {
  separateOnly?: boolean;
  autoRefreshUsed?: boolean;
  requireSplitMux?: boolean;
}

export interface BuiltExtensionBridgeSpec {
  filename: string;
  payload: WebExtEnqueuePayload;
  savePathKey: SavePathKey;
  savePathLabel: string;
  startStatusKey: DownloadMessageKey;
  startStatusText: string;
  selectionKey: string;
  requiredCapability: ExtensionDownloadCapability;
  missingCapabilityToastKey: DownloadMessageKey;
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
  } = deps;

  async function pingExtensionForDownload(
    bridge: typeof import("../../services/extensionBridge"),
  ): Promise<ExtensionBridgeState> {
    return bridge.pingInstalledExtension({
      cacheTtlMs: bridge.EXTENSION_BRIDGE_PING_CACHE_TTL_MS,
    });
  }

  function finalizeBridgeTaskError(
    id: number,
    controller: AbortController,
    error: unknown,
  ): void {
    if (!ownsTask(id, controller)) return;
    const cancelled =
      controller.signal.aborted ||
      (error instanceof Error && error.name === "AbortError");
    const rawErr =
      error instanceof Error && error.message ? error.message : "";
    const errMsg = rawErr
      ? localizeDownloadError(rawErr, undefined, getLocale())
      : t("status_ext_failed");
    videoStore.updateDownload(id, {
      status: cancelled ? "cancelled" : "failed",
      statusText: cancelled ? t("status_cancelled") : t("status_ext_failed"),
      statusMessage: createLocalizedMessage(
        cancelled ? "status_cancelled" : "status_ext_failed",
      ),
      extPhase: cancelled ? "cancelled" : "failed",
      error: cancelled ? null : errMsg,
      errorMessage: cancelled
        ? null
        : rawErr
          ? null
          : createLocalizedMessage("status_ext_failed"),
      speed: 0,
      abortController: null,
    });
    if (!cancelled && rawErr) {
      showToast(errMsg, "error", 5000);
    }
  }

  function markExtensionUpgradeRequired(
    id: number,
    errorCode?: string,
  ): void {
    const upgradeMessage = createLocalizedMessage(
      "toast_ext_upgrade_required",
      { version: LATEST_EXTENSION_VERSION },
    );
    const upgradeMsg = t("toast_ext_upgrade_required", {
      version: LATEST_EXTENSION_VERSION,
    });
    videoStore.updateDownload(id, {
      status: "failed",
      statusText: t("status_ext_outdated"),
      statusMessage: createLocalizedMessage("status_ext_outdated"),
      extPhase: "failed",
      extErrorCode: errorCode,
      error: upgradeMsg,
      errorMessage: upgradeMessage,
      speed: 0,
      abortController: null,
    });
    showToast(upgradeMsg, "warning", 6000);
    onRequireExtension?.();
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
      selectionBusyNotice();
      return Promise.resolve(false);
    }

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
      extTaskId: undefined,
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
      try {
        const bridge = await loadExtensionBridge();
        checkAbort(controller.signal);
        if (!ownsTask(id, controller)) return false;

        if (params.verifyRequiredCapability) {
          const requiredCap = WEB_ENQUEUE_KIND_TO_CAPABILITY[payload.kind];
          const extState = await pingExtensionForDownload(bridge);
          checkAbort(controller.signal);
          if (!ownsTask(id, controller)) return false;
          if (!extState.connected) {
            if (params.onBridgeUnavailable) {
              return await params.onBridgeUnavailable();
            }
            const toastKey =
              params.missingCapabilityToastKey ?? "toast_install_ext_first";
            const msg = t(toastKey);
            videoStore.updateDownload(id, {
              status: "failed",
              statusText: t("status_ext_failed"),
              statusMessage: createLocalizedMessage("status_ext_failed"),
              extPhase: "failed",
              extErrorCode: "EXTENSION_UNAVAILABLE",
              error: msg,
              errorMessage: createLocalizedMessage(toastKey),
              speed: 0,
              abortController: null,
            });
            showToast(msg, "warning", 6000);
            onRequireExtension?.();
            return false;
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
              return await params.onBridgeUnavailable();
            }
            markExtensionUpgradeRequired(id, "UNSUPPORTED_CAPABILITY");
            return false;
          }
        }

        const enq = await bridge.enqueueMediaViaExtension(payload);
        if (!enq.ok) {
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
          if (enq.code === "UNWHITELISTED_CDN") {
            const payloadRoutes = extractPayloadCandidateRoutes(payload);
            if (
              payloadRoutes.length > 0 &&
              filterWhitelistedExtensionRoutes(payloadRoutes, apiContext)
                .length > 0
            ) {
              markExtensionUpgradeRequired(id, enq.code);
              return false;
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
        if (controller.signal.aborted || !ownsTask(id, controller)) {
          void bridge.cancelExtensionTask(extTaskId).catch(() => {});
          checkAbort(controller.signal);
          return false;
        }
        cancelListener = () => {
          if (extTaskId) {
            void bridge.cancelExtensionTask(extTaskId).catch(() => {});
          }
        };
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

        // Decouple status polling from enqueue acknowledgement so multi-item batches
        // enqueue all selected items into the extension's concurrent queue immediately.
        const activeExtTaskId = extTaskId;
        const activeCancelListener = cancelListener;
        cancelListener = null;
        void (async () => {
          let consecutiveErrors = 0;
          let pollAttempt = 0;
          try {
            while (!controller.signal.aborted && ownsTask(id, controller)) {
              await abortableDelay(
                pollAttempt === 0 ? 40 : 300,
                controller.signal,
              );
              pollAttempt++;
              if (!ownsTask(id, controller)) return;

              const statusResp =
                await bridge.getExtensionTaskStatus(activeExtTaskId);
              if (!ownsTask(id, controller)) return;
              checkAbort(controller.signal);

              if (!statusResp.ok) {
                consecutiveErrors++;
                if (consecutiveErrors >= 5) {
                  const rawPollErr = statusResp.error || "";
                  const errMsg = rawPollErr
                    ? localizeDownloadError(
                        rawPollErr,
                        undefined,
                        getLocale(),
                        statusResp.code,
                      )
                    : t("err_ext_comm_lost");
                  videoStore.updateDownload(id, {
                    status: "failed",
                    statusText: t("status_ext_failed"),
                    statusMessage: createLocalizedMessage("status_ext_failed"),
                    extPhase: "failed",
                    extErrorCode: statusResp.code,
                    error: errMsg,
                    errorMessage: rawPollErr
                      ? null
                      : createLocalizedMessage("err_ext_comm_lost"),
                    speed: 0,
                    abortController: null,
                  });
                  showToast(errMsg, "error", 5000);
                  return;
                }
                continue;
              }

              consecutiveErrors = 0;
              const st = statusResp.data;
              const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
              const displayName = st.filename || filename;

              if (st.status === "completed") {
                videoStore.updateDownload(id, {
                  filename: displayName,
                  extTaskId: activeExtTaskId,
                  extPhase: "completed",
                  extErrorCode: undefined,
                  canOpenFolder: st.canOpenFolder === true,
                  status: "completed",
                  statusText: t("status_ext_completed"),
                  statusMessage: createLocalizedMessage("status_ext_completed"),
                  ...(st.filenameWarning
                    ? { filenameWarning: st.filenameWarning }
                    : {}),
                  percent: 100,
                  loaded: st.loadedBytes || st.totalBytes,
                  total: st.totalBytes || st.loadedBytes,
                  totalIsExact: true,
                  transferred: st.loadedBytes || st.totalBytes,
                  speed: 0,
                  elapsed,
                  averageSpeed:
                    (st.loadedBytes || st.totalBytes) > 0
                      ? (st.loadedBytes || st.totalBytes) / elapsed
                      : 0,
                  abortController: null,
                });
                showToast(t("toast_ext_saved", { filename: displayName }));
                return;
              }

              if (st.status === "failed") {
                if (
                  st.errorCode === "MEDIA_URL_EXPIRED" &&
                  snapshot &&
                  refreshable(snapshot) &&
                  !params.autoRefreshUsed
                ) {
                  videoStore.updateDownload(id, {
                    filename: displayName,
                    status: "preparing",
                    statusText: t("status_expired_auto_refresh"),
                    statusMessage: createLocalizedMessage(
                      "status_expired_auto_refresh",
                    ),
                    extPhase: "queued",
                    extErrorCode: st.errorCode,
                    error: null,
                    errorMessage: null,
                    speed: 0,
                    elapsed,
                    refreshAvailable: true,
                  });
                  void enqueueItem(snapshot, id, true, {
                    ...(params.enqueueOptions || {}),
                    autoRefreshUsed: true,
                  });
                  return;
                }
                const rawExtErr = st.error || "";
                const errMsg = rawExtErr
                  ? localizeDownloadError(
                      rawExtErr,
                      undefined,
                      getLocale(),
                      st.errorCode,
                    )
                  : t("err_ext_download_failed");
                videoStore.updateDownload(id, {
                  filename: displayName,
                  canOpenFolder: false,
                  status: "failed",
                  statusText: t("status_ext_failed"),
                  statusMessage: createLocalizedMessage("status_ext_failed"),
                  extPhase: "failed",
                  extErrorCode: st.errorCode,
                  error: errMsg,
                  errorMessage: rawExtErr
                    ? null
                    : createLocalizedMessage("err_ext_download_failed"),
                  speed: 0,
                  elapsed,
                  abortController: null,
                  refreshAvailable: snapshot
                    ? refreshable(snapshot)
                    : Boolean(taskFor(id)?.refreshAvailable),
                });
                showToast(errMsg, "error", 5000);
                return;
              }

              if (st.status === "cancelled") {
                videoStore.updateDownload(id, {
                  filename: displayName,
                  canOpenFolder: false,
                  status: "cancelled",
                  statusText: t("status_cancelled"),
                  statusMessage: createLocalizedMessage("status_cancelled"),
                  extPhase: "cancelled",
                  error: null,
                  errorMessage: null,
                  speed: 0,
                  elapsed,
                  abortController: null,
                });
                return;
              }

              const effectiveTotal = st.totalBytes || payload.sizeBytes || 0;
              // Fail closed when talking to older extensions (e.g. v0.1.2) that omit
              // `totalIsExact` in WEB_EXT_GET_TASK_STATUS so Web ETA never treats an
              // unverified metadata total as confirmed exact.
              const effectiveTotalIsExact =
                typeof st.totalIsExact === "boolean" ? st.totalIsExact : false;
              videoStore.updateDownload(id, {
                filename: displayName,
                status: st.phase === "queued" ? "queued" : "downloading",
                extPhase: st.phase,
                statusText:
                  st.statusText ||
                  extensionPhaseStatusText(st.phase, getLocale()),
                statusMessage: st.statusText
                  ? null
                  : createLocalizedMessage(extensionPhaseMessageKey(st.phase)),
                percent: Math.max(0, Math.min(99, Math.round(st.progress || 0))),
                loaded: st.loadedBytes || 0,
                total: effectiveTotal,
                totalIsExact: effectiveTotalIsExact,
                transferred: st.loadedBytes || 0,
                speed: st.speedBytesPerSec || 0,
                elapsed,
                averageSpeed:
                  st.loadedBytes > 0 ? st.loadedBytes / elapsed : 0,
              });
            }
          } catch (error) {
            finalizeBridgeTaskError(id, controller, error);
          } finally {
            if (activeCancelListener) {
              controller.signal.removeEventListener(
                "abort",
                activeCancelListener,
              );
            }
          }
        })();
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

  function buildExtensionBridgeSpec(
    snapshot: ItemSnapshot,
  ): BuiltExtensionBridgeSpec | null {
    if (!readyItem(snapshot.item)) return null;
    const variantId =
      snapshot.choice?.variant_id || snapshot.item.default?.variant_id;
    const variant = variantId
      ? snapshot.item.variants.find((candidate) => candidate.id === variantId)
      : undefined;
    if (!readyVariant(variant)) return null;

    if (variant.delivery.kind === "mux") {
      const dashMux = resolveWhitelistedExtensionMuxSpec(
        variant,
        apiContext,
        undefined,
        { itemDurationMs: snapshot.item.duration_ms },
      );
      if (!dashMux) return null;
      const filename = filenameFor(snapshot, dashMux.outputContainer, variant);
      const exactTotal =
        dashMux.videoSize && dashMux.audioSize
          ? dashMux.videoSize + dashMux.audioSize
          : 0;
      return {
        filename,
        payload: {
          kind: "dash_mux",
          platform: snapshot.platform || "media",
          title: snapshot.title || snapshot.item.title || filename,
          filename,
          dashMux: {
            videoRoutes: dashMux.videoRoutes,
            audioRoutes: dashMux.audioRoutes,
            ...(dashMux.videoSize ? { videoSize: dashMux.videoSize } : {}),
            ...(dashMux.audioSize ? { audioSize: dashMux.audioSize } : {}),
            ...(dashMux.estimatedVideoSize
              ? { estimatedVideoSize: dashMux.estimatedVideoSize }
              : {}),
            ...(dashMux.estimatedAudioSize
              ? { estimatedAudioSize: dashMux.estimatedAudioSize }
              : {}),
            outputContainer: "mp4",
          },
          ...(exactTotal > 0 ? { sizeBytes: exactTotal } : {}),
          mimeType: "video/mp4",
        },
        savePathKey: "ext_mux",
        savePathLabel: formatSavePathLabel("ext_mux", getLocale()),
        startStatusKey: "status_ext_mux_taken_over",
        startStatusText: t("status_ext_mux_taken_over"),
        selectionKey: JSON.stringify([
          snapshot.version,
          snapshot.item.id,
          variant.id,
          "ext-dash-mux",
        ]),
        requiredCapability: WEB_ENQUEUE_KIND_TO_CAPABILITY.dash_mux,
        missingCapabilityToastKey: "toast_install_ext_mux",
      };
    }

    if (
      variant.delivery.kind === "hls" &&
      variant.delivery.scope !== "single"
    ) {
      const routes = resolveWhitelistedExtensionHlsRoutes(variant, apiContext);
      if (!routes || routes.length === 0) return null;
      const audioOnly = isAudioOnlyVariant(variant);
      const ext = audioOnly ? "m4a" : "mp4";
      const filename = filenameFor(snapshot, ext, variant);
      const payload = buildHlsWebBridgePayload({
        platform: snapshot.platform || "media",
        title: snapshot.title || snapshot.item.title || filename,
        filename,
        routes,
        variant,
        mode: "adaptive",
      });
      return {
        filename,
        payload,
        savePathKey: "ext_hls",
        savePathLabel: formatSavePathLabel("ext_hls", getLocale()),
        startStatusKey: "status_ext_hls_taken_over",
        startStatusText: t("status_ext_hls_taken_over"),
        selectionKey: JSON.stringify([
          snapshot.version,
          snapshot.item.id,
          variant.id,
          "ext-adaptive-hls",
        ]),
        requiredCapability: WEB_ENQUEUE_KIND_TO_CAPABILITY.hls_download,
        missingCapabilityToastKey: "toast_install_ext_hls",
      };
    }

    if (
      snapshot.isAttachment &&
      snapshot.item.type === "audio" &&
      variant.delivery.kind === "file"
    ) {
      const routes = resolveProtectedExtensionAudioRoutes(
        { delivery: variant.delivery },
        apiContext,
      );
      if (routes && routes.length > 0) {
        const audioBaseSnapshot: ItemSnapshot = {
          ...snapshot,
          isAttachment: false,
        };
        const filename = filenameFor(audioBaseSnapshot, "m4a", variant);
        const primaryRoute = routes[0];
        const matchedSource = availableSources(variant.delivery.sources).find(
          (src) => sourceRoutes(src, apiContext).includes(primaryRoute),
        );
        const sizeBytes =
          matchedSource?.size_bytes ?? variant.delivery.sources[0]?.size_bytes;
        return {
          filename,
          payload: {
            kind: "direct_download",
            platform: snapshot.platform || "media",
            title: snapshot.title || snapshot.item.title || filename,
            filename,
            routes,
            ...(sizeBytes ? { sizeBytes } : {}),
            mimeType: "audio/mp4",
          },
          savePathKey: "ext_direct",
          savePathLabel: formatSavePathLabel("ext_direct", getLocale()),
          startStatusKey: "status_ext_bg_audio",
          startStatusText: t("status_ext_bg_audio"),
          selectionKey: JSON.stringify([
            snapshot.version,
            snapshot.item.id,
            variant.id,
            "ext-direct-audio",
          ]),
          requiredCapability: WEB_ENQUEUE_KIND_TO_CAPABILITY.direct_download,
          missingCapabilityToastKey: "toast_install_ext_first",
        };
      }
    }

    return null;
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
        verifyRequiredCapability: initialSpec.payload.kind === "hls_download",
        autoRefreshUsed: Boolean(options?.autoRefreshUsed),
        enqueueOptions: options,
      });
    }

    if (selectionInFlight(initialSpec.selectionKey, retryId)) {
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
          verifyRequiredCapability: freshSpec.payload.kind === "hls_download",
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
  };
}
