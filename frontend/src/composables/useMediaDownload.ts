import type { DownloadSnapshot, SourceProbe } from "../downloads/types";
import type {
  DownloadTask,
  UnifiedMedia,
  YouTubeHelperState,
} from "../types/media";
import { sourceUrl } from "../utils/mediaContract";
import { isTbvideoVideoItem } from "../core/media";
import { reportTbvideo } from "../../public/downloads/tbvideo.js";
import { apiConfig } from "../services/apiConfig";
import {
  checkAbort,
  comparableUrl,
  createSnapshotHelpers,
  createTransferMonitor,
  deliveryStatusMessageKey,
  filenameFor,
  formatDeliveryStatusText,
  isCorsBlockedDirectCdn,
  MAX_ARCHIVE_BYTES,
  resolveFinalMediaExtension,
  type ItemSnapshot,
  type SourceContext,
  type UseMediaDownloadOptions,
} from "./download/helpers";
import {
  createArchiveController,
  createPublicDownloadActions,
} from "./download/archive";
import {
  createExtensionBridgeRunner,
  hasExternalExtensionRuntime,
  type BridgeEnqueueItemOptions,
} from "./download/extensionBridgeRunner";
import { createYouTubeDownloadController } from "./download/youtubeMux";
import { createTaskControls } from "./download/taskControls";
import { createMobileBlobRescue } from "./download/mobileBlobRescue";
import { handleCorsBlockedDirectDownload } from "./download/corsDirectFallback";
import { tryRunSavePickerTransfer } from "./download/savePickerTransfer";
import { createExtensionDirectDelegation } from "./download/extensionDirectDelegation";
import {
  createLocalizedMessage,
  formatDownloadText,
  localizeDownloadError,
  type DownloadMessageKey,
} from "../utils/downloadI18n";

export { MAX_ARCHIVE_BYTES };

const loadStreaming = () => import("../downloads/streaming");
const loadDownloadManager = () => import("../downloads/manager");
const loadExtensionBridge = () => import("../services/extensionBridge");

export function useMediaDownload({
  videoStore,
  showToast,
  selection,
  locale,
  onRetryingFailedChange,
  onCancellingAllChange,
  onMobileBlobActionsChange,
  onRequireExtension,
  resolveItem,
}: UseMediaDownloadOptions) {
  const apiContext = { apiOrigin: apiConfig.baseUrl };
  const getLocale = () => locale?.value ?? "zh-CN";
  const t = (
    key: DownloadMessageKey,
    params?: Record<string, string | number>,
  ) => formatDownloadText(key, getLocale(), params);
  const currentYouTubeHelper = (): YouTubeHelperState | undefined =>
    (videoStore.resultData?.extra as Record<string, unknown> | undefined)
      ?.youtube_helper as YouTubeHelperState | undefined;
  const effectiveSelectedUrl = () => selection.currentVideoUrl.value;
  const archiveRetries = new Map<number, () => Promise<void>>();
  const videoRetries = new Map<
    number,
    (refresh?: boolean) => Promise<boolean>
  >();
  const pendingTaskActions = new Set<number>();
  const fileTaskSelections = new Map<number, string>();
  const sourceContexts = new Map<number, SourceContext>();

  const taskFor = (id: number) =>
    videoStore.downloads.find((task) => task.id === id);
  const ownsTask = (id: number, controller: AbortController) =>
    taskFor(id)?.abortController === controller;
  const monitorTransfer = createTransferMonitor(
    videoStore,
    taskFor,
    ownsTask,
    getLocale,
  );

  let pageTaskSequence = 0;
  const deliveryTasks = new Map<string, number>();

  function applyDelivery(snapshot: DownloadSnapshot, restore = false): void {
    let id = deliveryTasks.get(snapshot.id);
    if (id === undefined && restore) {
      id = videoStore.addDownload({
        filename: snapshot.filename,
        url: snapshot.url,
      });
      deliveryTasks.set(snapshot.id, id);
    }
    if (id === undefined) return;
    const task = taskFor(id);
    if (
      !task ||
      (task.deliveryId !== undefined && task.deliveryId !== snapshot.id)
    )
      return;
    const url = snapshot.url || task.url || "";
    videoStore.updateDownload(id, {
      deliveryId: snapshot.id,
      transport: snapshot.transport,
      filename: snapshot.filename,
      url,
      status: snapshot.status,
      statusText: formatDeliveryStatusText(snapshot.status, getLocale()),
      statusMessage: createLocalizedMessage(
        deliveryStatusMessageKey[snapshot.status],
      ),
      loaded: snapshot.loaded,
      total: snapshot.total,
      totalIsExact:
        snapshot.status === "completed"
          ? true
          : typeof snapshot.totalIsExact === "boolean"
            ? snapshot.totalIsExact
            : false,
      speed: snapshot.speed,
      elapsed: snapshot.elapsed,
      averageSpeed: snapshot.averageSpeed,
      transferElapsed: snapshot.transferElapsed,
      timing: snapshot.timing,
      observation: snapshot.observation,
      workerBuild: snapshot.workerBuild,
      workerInstance: snapshot.workerInstance,
      recoveryDeadline: snapshot.recoveryDeadline,
      recoveryExpired: snapshot.recoveryExpired,
      ownerGone: snapshot.ownerGone,
      transferred: snapshot.loaded,
      error: snapshot.error || null,
      errorMessage: null,
      extPhase: undefined,
      extErrorCode: undefined,
      progressKind: "bytes",
      percent:
        snapshot.status === "completed"
          ? 100
          : snapshot.total > 0
            ? Math.min(99, Math.round((snapshot.loaded / snapshot.total) * 100))
            : 0,
      nativeAvailable: Boolean(url) && true,
    });
  }

  /** Called on client mount only; the homepage and SSR never register a Worker. */
  async function restoreDownloads(): Promise<void> {
    try {
      if (!sessionStorage.getItem("dokitool-downloads-v1")) return;
      const { reconnectStreaming } = await loadStreaming();
      await reconnectStreaming((snapshot) => applyDelivery(snapshot, true));
    } catch {
      /* Restricted storage must not prevent the parser from starting. */
    }
  }

  function selectionInFlight(
    key: string | undefined,
    exceptId?: number,
  ): boolean {
    if (!key) return false;
    for (const [id, selected] of fileTaskSelections) {
      const task = taskFor(id);
      if (!task) {
        fileTaskSelections.delete(id);
        continue;
      }
      if (
        id !== exceptId &&
        selected === key &&
        (pendingTaskActions.has(id) ||
          (!task.recoveryExpired &&
            (task.observation === "unknown" ||
              ["queued", "preparing", "downloading"].includes(task.status))))
      )
        return true;
    }
    return false;
  }

  function selectionBusyNotice(): void {
    showToast(t("toast_selection_busy"), "info");
  }

  const {
    snapshotItem,
    snapshotFromMedia,
    refreshable,
    fileSelectionKey,
    snapshotTarget,
    preparedSnapshot,
    refreshSnapshotItem,
    resolvedTarget,
  } = createSnapshotHelpers({
    videoStore,
    selection,
    resolveItem,
    apiContext,
    getLocale,
  });

  const enqueueRejectReasons = new WeakMap<
    object,
    "in_flight" | "extension_unavailable"
  >();
  let lastEnqueueRejectReason: "in_flight" | "extension_unavailable" | null =
    null;
  const recordEnqueueReject = (
    reason: "in_flight" | "extension_unavailable",
    snapshot?: ItemSnapshot,
  ) => {
    if (snapshot) enqueueRejectReasons.set(snapshot, reason);
    lastEnqueueRejectReason = reason;
  };
  const consumeLastEnqueueRejectReason = (snapshot?: ItemSnapshot) => {
    if (snapshot) {
      const scoped = enqueueRejectReasons.get(snapshot) ?? null;
      enqueueRejectReasons.delete(snapshot);
      return scoped;
    }
    const r = lastEnqueueRejectReason;
    lastEnqueueRejectReason = null;
    return r;
  };

  const { archiveItems, downloadSegments } = createArchiveController({
    videoStore,
    showToast,
    getLocale,
    apiContext,
    archiveRetries,
    ownsTask,
    monitorTransfer,
    snapshotTarget,
    selectionFor: (itemId) => selection.selectionFor(itemId),
    preparedSnapshot,
    resolvedTarget,
  });

  const {
    pingExtensionForDownload,
    runExtensionBridgeDownload,
    tryDelegateOptionalExtensionBridge,
    tryHandleExtensionBridgeEnqueue,
    hasUnconfirmedExtensionTask,
    reconcileUnconfirmedBeforeWebRetry,
  } = createExtensionBridgeRunner({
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
    onEnqueueReject: recordEnqueueReject,
  });

  const extDelegation = createExtensionDirectDelegation({
    videoStore,
    apiContext,
    getLocale,
    t,
    showToast,
    onRequireExtension,
    ownsTask,
    refreshable,
    preparedSnapshot,
    deliveryTasks,
    archiveRetries,
    videoRetries,
    fileTaskSelections,
    sourceContexts,
    enqueueItem,
    loadExtensionBridge,
    pingExtensionForDownload,
    runExtensionBridgeDownload,
    tryDelegateOptionalExtensionBridge,
    onEnqueueReject: recordEnqueueReject,
  });

  const ytController = createYouTubeDownloadController({
    videoStore,
    showToast,
    getLocale,
    apiContext,
    currentYouTubeHelper,
    sourceContexts,
    videoRetries,
    refreshable,
    snapshotTarget,
    fileSelectionKey,
    selectionInFlight,
    selectionBusyNotice,
    downloadFile,
    runExtensionBridgeDownload,
    onEnqueueReject: recordEnqueueReject,
  });

  async function downloadFile(
    url: string,
    filename: string,
    downloadId: number,
    controller = new AbortController(),
    startedAt = Date.now(),
    probe?: SourceProbe,
  ): Promise<void> {
    if (!url) return;
    const matchingTasks = () =>
      videoStore.downloads.filter(
        (task) =>
          task.id !== downloadId &&
          [task.url, sourceContexts.get(task.id)?.selectedUrl].some(
            (source) => source && comparableUrl(source) === comparableUrl(url),
          ),
      );
    const active = (status: string) =>
      ["queued", "preparing", "downloading"].includes(status);
    const isCorsBlockedManualTask = (task: DownloadTask) =>
      task.status === "manual" &&
      typeof task.url === "string" &&
      task.url.length > 0 &&
      isCorsBlockedDirectCdn(task.url);
    let duplicate = matchingTasks().some(
      (task) =>
        (active(task.status) && !task.ownerGone && !task.recoveryExpired) ||
        isCorsBlockedManualTask(task),
    );
    if (
      !duplicate &&
      matchingTasks().some(
        (task) => task.status === "interrupted" && task.deliveryId,
      )
    ) {
      try {
        const { hasStreamingTask } = await loadStreaming();
        duplicate = matchingTasks().some(
          (task) =>
            (active(task.status) && !task.ownerGone && !task.recoveryExpired) ||
            isCorsBlockedManualTask(task) ||
            (task.status === "interrupted" &&
              task.deliveryId &&
              hasStreamingTask(task.deliveryId)),
        );
      } catch {
        duplicate = true;
      }
    }
    if (duplicate) {
      videoStore.removeDownload(downloadId);
      archiveRetries.delete(downloadId);
      videoRetries.delete(downloadId);
      fileTaskSelections.delete(downloadId);
      sourceContexts.delete(downloadId);
      showToast(t("toast_duplicate_task"), "info");
      return;
    }
    if (hasUnconfirmedExtensionTask(downloadId)) {
      if (!ownsTask(downloadId, controller)) {
        videoStore.updateDownload(downloadId, {
          abortController: controller,
          status: "preparing",
          statusText: t("status_ext_connecting"),
          statusMessage: createLocalizedMessage("status_ext_connecting"),
          error: null,
          errorMessage: null,
        });
      }
      const settled = await reconcileUnconfirmedBeforeWebRetry({
        id: downloadId,
        controller,
        preferCancel: false,
      });
      if (settled !== "proceed" && settled !== "none") {
        return;
      }
      if (!ownsTask(downloadId, controller)) return;
    }
    const deliveryId =
      globalThis.crypto?.randomUUID?.() ??
      `page-${Date.now()}-${++pageTaskSequence}`;
    let handedOffToExtension = false;
    deliveryTasks.set(deliveryId, downloadId);

    if (isCorsBlockedDirectCdn(url)) {
      const corsRes = await handleCorsBlockedDirectDownload(
        { url, filename, downloadId, deliveryId, controller },
        {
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
        },
      );
      if (corsRes.handedOffToExtension) handedOffToExtension = true;
      return;
    }

    const handledBySavePicker = await tryRunSavePickerTransfer(
      {
        url,
        filename,
        downloadId,
        deliveryId,
        controller,
        savePickerCtx: sourceContexts.get(downloadId),
      },
      {
        videoStore,
        getLocale,
        t,
        showToast,
        ownsTask,
        deliveryTasks,
      },
    );
    if (handledBySavePicker) return;

    videoStore.updateDownload(downloadId, {
      deliveryId,
      abortController: controller,
      status: "queued",
      statusText: t("status_queued"),
      statusMessage: createLocalizedMessage("status_queued"),
      percent: 0,
      loaded: 0,
      total: 0,
      totalIsExact: false,
      speed: 0,
      elapsed: 0,
      averageSpeed: 0,
      transferred: 0,
      error: null,
      errorMessage: null,
      extPhase: undefined,
      extErrorCode: undefined,
      progressKind: "bytes",
      nativeAvailable: true,
      observation: undefined,
      transferElapsed: undefined,
      timing: undefined,
      workerBuild: undefined,
    });
    const context = sourceContexts.get(downloadId);
    const routes = Array.from(new Set([url, ...(context?.routes ?? [])])).slice(
      0,
      3,
    );
    const sourceSizes: Record<string, number> = {};
    for (const source of context?.sources ?? []) {
      if (!source.size_bytes) continue;
      const address = sourceUrl(source, apiContext);
      if (!routes.includes(address)) continue;
      const key = comparableUrl(address);
      const previous = sourceSizes[key];
      sourceSizes[key] =
        previous === undefined || previous === source.size_bytes
          ? source.size_bytes
          : 0;
    }
    let cancellationReason: string | undefined;
    try {
      const { downloadManager } = await loadDownloadManager();
      checkAbort(controller.signal);
      const metadata = context?.tbvideo?.item;
      const tbvideoEvent = metadata && {
        platform: metadata.platform,
        pid: metadata.pid,
        vid: metadata.vid,
      };
      let delegatedToExtension = false;
      const result = await downloadManager.run(
        context?.tbvideo
          ? {
              id: deliveryId,
              url: context.tbvideo.candidate,
              routes: [],
              filename,
              startedAt,
              formatMime: context.formatMime,
              locale: getLocale(),
              tbvideo: true,
              tbvideoEvent,
            }
          : {
              id: deliveryId,
              url,
              filename,
              routes,
              sourceSizes,
              startedAt,
              probe,
              formatMime: context?.formatMime,
              locale: getLocale(),
              ...(context?.smallRouteFailover && routes.length > 1
                ? { smallRouteFailover: true }
                : {}),
            },
        controller.signal,
        (snapshot) => {
          if (
            taskFor(downloadId)?.deliveryId === deliveryId &&
            taskFor(downloadId)?.status !== "handed-off"
          ) {
            cancellationReason =
              snapshot.status === "cancelled" && !snapshot.observation
                ? snapshot.error
                : undefined;
            applyDelivery(context?.tbvideo ? { ...snapshot, url } : snapshot);
          }
        },
        {
          async onStreamingUnavailable() {
            const swRes =
              await extDelegation.tryDelegateSwFallbackExtensionDirect({
                downloadId,
                deliveryId,
                filename,
                routes,
                context,
                controller,
              });
            if (!swRes.delegated) return false;
            if (swRes.accepted) handedOffToExtension = true;
            delegatedToExtension = true;
            return true;
          },
        },
      );
      if (delegatedToExtension) return;
      if (!ownsTask(downloadId, controller)) return;
      if (result.status === "completed" && result.transport === "browser_blob") {
        void mobileBlobRescue.attachCompletedBlob(downloadId, deliveryId);
      }
      if (context?.tbvideo) {
        if (result.status === "manual" && result.tbvideoAttempted === undefined)
          void reportTbvideo(tbvideoEvent, result);
        return;
      }
      if (
        result.status === "completed" &&
        comparableUrl(result.url) !== comparableUrl(url) &&
        context &&
        videoStore.resultVersion === context.resultVersion &&
        effectiveSelectedUrl() === context.selectedUrl &&
        JSON.stringify(selection.currentSelection.value) ===
          context.selectionKey
      ) {
        const source = context.sources?.find(
          (candidate) =>
            comparableUrl(sourceUrl(candidate, apiContext)) ===
            comparableUrl(result.url),
        );
        if (
          source &&
          context.itemId &&
          context.variantId &&
          selection.currentVideo.value?.id === context.itemId
        )
          selection.choose(
            {
              variant_id: context.variantId,
              ...(source.id ? { source_id: source.id } : {}),
            },
            context.itemId,
          );
        showToast(t("toast_route_switched"), "info");
      }
    } catch (error) {
      if (!ownsTask(downloadId, controller)) return;
      if (
        error instanceof Error &&
        error.name === "StreamingStateUnknownError"
      ) {
        videoStore.updateDownload(downloadId, {
          observation: "unknown",
          speed: 0,
          statusText: t("status_state_pending"),
          statusMessage: createLocalizedMessage("status_state_pending"),
          error: error.message,
          errorMessage: null,
        });
        return;
      }
      const cancelled =
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      const rawErr =
        error instanceof Error && error.message ? error.message : "";
      videoStore.updateDownload(downloadId, {
        status: cancelled ? "cancelled" : "failed",
        statusText: cancelled ? t("status_cancelled") : t("status_failed"),
        statusMessage: createLocalizedMessage(
          cancelled ? "status_cancelled" : "status_failed",
        ),
        speed: 0,
        error: cancelled
          ? (cancellationReason ?? null)
          : rawErr || t("status_failed"),
        errorMessage: cancelled
          ? null
          : rawErr
            ? null
            : createLocalizedMessage("status_failed"),
      });
    } finally {
      if (!handedOffToExtension && ownsTask(downloadId, controller))
        videoStore.updateDownload(downloadId, { abortController: null });
    }
  }

  type EnqueueItemOptions = BridgeEnqueueItemOptions;

  function enqueueItem(
    snapshot: ItemSnapshot,
    retryId?: number,
    refresh = false,
    options?: EnqueueItemOptions,
  ): Promise<boolean> {
    lastEnqueueRejectReason = null;
    const ytSplitTask = ytController.tryHandleYouTubeSplitEnqueue({
      snapshot,
      retryId,
      refresh,
      separateOnly: options?.separateOnly,
      autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
      enqueueOptions: options,
      enqueueItem,
    });
    if (ytSplitTask !== null) return ytSplitTask;

    const extBridgeTask = tryHandleExtensionBridgeEnqueue(
      snapshot,
      retryId,
      refresh,
      options,
    );
    if (extBridgeTask !== null) return extBridgeTask;

    const selected = fileSelectionKey(snapshot);
    if (selectionInFlight(selected, retryId)) {
      recordEnqueueReject("in_flight", snapshot);
      selectionBusyNotice();
      return Promise.resolve(false);
    }
    const placeholderExt =
      snapshot.item.type === "image"
        ? "jpg"
        : snapshot.item.type === "audio"
          ? "m4a"
          : "mp4";
    const id =
      retryId ??
      videoStore.addDownload({
        filename: filenameFor(snapshot, placeholderExt),
        statusText: t("status_preparing"),
        statusMessage: createLocalizedMessage("status_preparing"),
      });
    if (selected) fileTaskSelections.set(id, selected);
    const controller = new AbortController();
    const startedAt = Date.now();
    videoStore.updateDownload(id, {
      abortController: controller,
      status: "preparing",
      statusText: t("status_preparing"),
      statusMessage: createLocalizedMessage("status_preparing"),
      error: null,
      errorMessage: null,
      extPhase: undefined,
      extErrorCode: undefined,
      nativeAvailable: false,
      loaded: 0,
      total: 0,
      totalIsExact: false,
      transferred: 0,
      progressKind: undefined,
      elapsed: 0,
      speed: 0,
      averageSpeed: 0,
      percent: 0,
    });
    videoStore.updateDownload(id, { refreshAvailable: refreshable(snapshot) });
    if (refresh) {
      sourceContexts.delete(id);
      videoStore.updateDownload(id, {
        url: undefined,
        deliveryId: undefined,
        transport: undefined,
      });
    }
    videoRetries.set(id, (forceRefresh = false) =>
      enqueueItem(snapshot, id, forceRefresh, options),
    );

    return (async () => {
      try {
        if (
          !refresh &&
          retryId !== undefined &&
          hasUnconfirmedExtensionTask(id)
        ) {
          const settled = await reconcileUnconfirmedBeforeWebRetry({
            id,
            controller,
            preferCancel: Boolean(options?.autoRefreshUsed),
            snapshot,
          });
          if (settled !== "proceed" && settled !== "none") {
            return settled === "handled_true";
          }
          if (!ownsTask(id, controller)) return false;
        }
        let refreshedMedia: UnifiedMedia | null = null;
        let { item, target } = await resolvedTarget(
          snapshot,
          controller.signal,
          refresh,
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
          (media) => {
            refreshedMedia = media;
          },
        );
        if (!ownsTask(id, controller)) return false;
        if (
          refresh &&
          retryId !== undefined &&
          hasUnconfirmedExtensionTask(id)
        ) {
          const settled = await reconcileUnconfirmedBeforeWebRetry({
            id,
            controller,
            preferCancel: true,
            snapshot,
          });
          if (settled !== "proceed" && settled !== "none") {
            return settled === "handled_true";
          }
          if (!ownsTask(id, controller)) return false;
        }

        const refreshedYtMux =
          await extDelegation.tryDelegateRefreshedYouTubeMux({
            id,
            controller,
            snapshot,
            item,
            target,
            refreshedMedia,
            selected,
            refresh,
            options,
          });
        if (refreshedYtMux.handled) return refreshedYtMux.accepted;

        const splitDashMux = await extDelegation.tryDelegateSplitDashMux({
          id,
          retryId,
          controller,
          snapshot,
          item,
          target,
          refreshedMedia,
          selected,
          refresh,
          options,
        });
        if (splitDashMux.handled) return splitDashMux.accepted;

        const proactiveDirect =
          await extDelegation.tryDelegateProactiveExtensionDirect({
            id,
            retryId,
            controller,
            snapshot,
            item,
            target,
            selected,
            refresh,
            options,
          });
        if (proactiveDirect.handled) return proactiveDirect.accepted;

        const delivery = target.variant.delivery;
        let probedObservation:
          | import("../downloads/routeProbe").RouteProbeObservation
          | undefined;
        let skippedSmallFileProbe = false;
        if (
          !snapshot.pinned &&
          target.kind === "file" &&
          delivery.kind === "file" &&
          delivery.sources.length > 1 &&
          delivery.sources.some((s) => s.browser_fetch === "allowed")
        ) {
          const routeProbeMod = await import("../downloads/routeProbe");
          const probedTarget = await routeProbeMod.default(
            target,
            item,
            snapshot.platform,
            apiContext,
            controller.signal,
            () => {
              if (!ownsTask(id, controller)) return;
              videoStore.updateDownload(id, {
                statusText: t("status_route_probing"),
                statusMessage: createLocalizedMessage("status_route_probing"),
              });
            },
          );
          target = probedTarget;
          probedObservation = probedTarget.probeObservation;
          skippedSmallFileProbe = Boolean(probedTarget.skippedSmallFileProbe);
          if (!ownsTask(id, controller)) return false;

          const adaptiveOpfs =
            await extDelegation.tryDelegateAdaptiveExtensionOpfs({
              id,
              controller,
              snapshot,
              item,
              target: probedTarget,
              probedObservation,
              shouldPreferAdaptiveExtensionOpfs:
                routeProbeMod.shouldPreferAdaptiveExtensionOpfs,
              selected,
              refresh,
              options,
            });
          if (adaptiveOpfs.handled) return adaptiveOpfs.accepted;
        }

        const prepared = preparedSnapshot(snapshot, item, target);
        videoRetries.set(id, (forceRefresh = false) =>
          enqueueItem(prepared, id, forceRefresh, options),
        );
        videoStore.updateDownload(id, {
          refreshAvailable: refreshable(prepared),
        });
        const abortForExtensionOnly = () => {
          videoStore.removeDownload(id);
          archiveRetries.delete(id);
          videoRetries.delete(id);
          fileTaskSelections.delete(id);
          sourceContexts.delete(id);
          return false;
        };
        if (target.kind === "pair") {
          if (options?.extensionOnly) return abortForExtensionOnly();
          if (delivery.kind !== "pair")
            throw new Error(t("err_pair_incomplete"));
          videoStore.updateDownload(id, { abortController: null });
          await archiveItems([prepared], filenameFor(snapshot, "zip"), id);
          return true;
        }
        const { resolvedExt, formatMime } = resolveFinalMediaExtension(
          target,
          item,
          snapshot.platform,
        );
        const filename = filenameFor(snapshot, resolvedExt, target.variant);
        videoStore.updateDownload(id, { filename });
        if (target.kind === "file") {
          if (options?.extensionOnly) return abortForExtensionOnly();
          const hints = item.tbvideo;
          const tbvideo =
            isTbvideoVideoItem(item) && hints ? hints : undefined;
          const sourceId = target.source.id;
          sourceContexts.set(id, {
            tbvideo: tbvideo && {
              item: tbvideo,
              candidate:
                sourceId && Object.hasOwn(tbvideo.sources, sourceId)
                  ? tbvideo.sources[sourceId]
                  : "",
            },
            routes: target.routes,
            selectedUrl: target.url,
            resultVersion: snapshot.version,
            itemId: item.id,
            itemType: item.type,
            variantId: target.variant.id,
            selectionKey: snapshot.selectionKey,
            sources: delivery.kind === "file" ? delivery.sources : [],
            formatMime,
            ...(skippedSmallFileProbe ? { smallRouteFailover: true } : {}),
            snapshot,
            autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
            enqueueOptions: options,
          });
          videoStore.updateDownload(id, { url: target.url });
          void downloadFile(
            target.url,
            filename,
            id,
            controller,
            startedAt,
            probedObservation?.completeProbe,
          );
        } else {
          if (delivery.kind !== "hls" && delivery.kind !== "segments")
            throw new Error(t("err_variant_unsupported"));
          const hlsDelegated = await extDelegation.tryDelegateExtensionHls({
            id,
            controller,
            snapshot,
            prepared,
            item,
            target,
            filename,
            selected,
            refresh,
            options,
          });
          if (hlsDelegated.handled) return hlsDelegated.accepted;
          if (options?.extensionOnly) return abortForExtensionOnly();

          const { declaredSegments } = await import("../utils/segmentDownload");
          const segments = await declaredSegments(
            delivery,
            apiContext,
            controller.signal,
          );
          checkAbort(controller.signal);
          videoStore.updateDownload(id, { segments });
          void downloadSegments(segments, filename, id, controller, startedAt);
        }
        return true;
      } catch (error) {
        if (!ownsTask(id, controller)) return false;
        if (options?.extensionOnly) {
          videoStore.removeDownload(id);
          archiveRetries.delete(id);
          videoRetries.delete(id);
          fileTaskSelections.delete(id);
          sourceContexts.delete(id);
          return false;
        }
        const cancelled =
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        const rawErr =
          error instanceof Error && error.message ? error.message : "";
        videoStore.updateDownload(id, {
          status: cancelled ? "cancelled" : "failed",
          statusText: cancelled ? t("status_cancelled") : t("status_failed"),
          statusMessage: createLocalizedMessage(
            cancelled ? "status_cancelled" : "status_failed",
          ),
          error: cancelled
            ? null
            : rawErr
              ? localizeDownloadError(rawErr, undefined, getLocale())
              : t("status_failed"),
          errorMessage: cancelled
            ? null
            : rawErr
              ? null
              : createLocalizedMessage("status_failed"),
          abortController: null,
          speed: 0,
        });
        return false;
      }
    })();
  }

  const publicActions = createPublicDownloadActions({
    videoStore,
    showToast,
    getLocale,
    selection,
    apiContext,
    snapshotItem,
    snapshotFromMedia,
    snapshotTarget,
    isExtensionConnected: async () => {
      if (!hasExternalExtensionRuntime()) return false;
      try {
        const bridge = await loadExtensionBridge();
        const extState = await pingExtensionForDownload(bridge);
        return extState.connected;
      } catch {
        return false;
      }
    },
    onRequireExtension,
    consumeLastEnqueueRejectReason,
    enqueueItem,
    archiveItems,
  });

  const mobileBlobRescue = createMobileBlobRescue({ taskFor, getLocale, showToast, onMobileBlobActionsChange });
  const taskControls = createTaskControls({
    videoStore, showToast, getLocale, onRetryingFailedChange, onCancellingAllChange,
    onReleaseRetainedBlob: mobileBlobRescue.releaseForDownload,
    loadStreaming, taskFor, pendingTaskActions, deliveryTasks, archiveRetries,
    videoRetries, fileTaskSelections, sourceContexts, selectionInFlight,
    selectionBusyNotice, downloadFile, downloadSegments,
  });

  async function handleOpenDownloadFolder(id: number): Promise<void> {
    const task = taskFor(id);
    if (
      !task ||
      task.status !== "completed" ||
      !task.canOpenFolder ||
      typeof task.extTaskId !== "string" ||
      !task.extTaskId
    ) {
      return;
    }
    try {
      const bridge = await loadExtensionBridge();
      const resp = await bridge.openExtensionTaskFolder(task.extTaskId);
      if (!resp.ok) {
        showToast(
          resp.error
            ? localizeDownloadError(
                resp.error,
                undefined,
                getLocale(),
                resp.code,
              )
            : t("toast_open_folder_failed"),
          "warning",
          4000,
        );
      }
    } catch {
      showToast(t("toast_open_folder_failed"), "warning", 4000);
    }
  }

  return {
    restoreDownloads,
    downloadFile,
    handleOpenDownloadFolder,
    mobileBlobActions: mobileBlobRescue.mobileBlobActions,
    handleShareMobileDownload: mobileBlobRescue.handleShareMobileDownload,
    handleResaveMobileDownload: mobileBlobRescue.handleResaveMobileDownload,
    ...publicActions,
    ...taskControls,
  };
}
