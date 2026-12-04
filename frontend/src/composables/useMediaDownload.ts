import type { DownloadSnapshot, SourceProbe } from "../downloads/types";
import {
  isSaveFilePickerSupported,
  promptSaveFileHandle,
  readWebSaveFilePickerPreference,
  streamRoutesToFileHandle,
} from "../downloads/saveFilePicker";
import type {
  DownloadTask,
  UnifiedMedia,
  YouTubeHelperState,
} from "../types/media";
import {
  availableSources,
  readyItem,
  readyVariant,
  sourceRoutes,
  sourceUrl,
} from "../utils/mediaContract";
import {
  buildDirectFileRoutesWithTbvideo,
  filterWhitelistedExtensionRoutes,
  inspectDirectFileExtensionTraits,
  isTbvideoVideoItem,
  resolveWhitelistedExtensionHlsRoutes,
  resolveWhitelistedExtensionSplitMuxSpec,
} from "../core/media";
import { resolveExecutionPlan } from "../core/media/executionPlanner";
import { reportTbvideo } from "../../public/downloads/tbvideo.js";
import { apiConfig } from "../services/apiConfig";
import {
  canAttemptDirectAttachment,
  checkAbort,
  comparableUrl,
  createSnapshotHelpers,
  createTransferMonitor,
  deliveryStatusMessageKey,
  filenameFor,
  formatDeliveryStatusText,
  formatYouTubeSavePathLabel,
  isCorsBlockedDirectCdn,
  isImageDownloadTarget,
  isToutiaovodVideoUrl,
  MAX_ARCHIVE_BYTES,
  resolveFinalMediaExtension,
  resolveYouTubeSavePathKey,
  triggerBrowserDownload,
  type ItemSnapshot,
  type SourceContext,
  type UseMediaDownloadOptions,
} from "./download/helpers";
import {
  createArchiveController,
  createPublicDownloadActions,
} from "./download/archive";
import {
  buildHlsWebBridgePayload,
  createExtensionBridgeRunner,
  hasExternalExtensionRuntime,
  type BridgeEnqueueItemOptions,
} from "./download/extensionBridgeRunner";
import { createYouTubeDownloadController } from "./download/youtubeMux";
import { createTaskControls } from "./download/taskControls";
import {
  createLocalizedMessage,
  formatDownloadText,
  formatSavePathLabel,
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
          task.observation === "unknown" ||
          ["queued", "preparing", "downloading"].includes(task.status))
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
  });

  const ytController = createYouTubeDownloadController({
    videoStore,
    showToast,
    getLocale,
    apiContext,
    currentYouTubeHelper,
    sourceContexts,
    videoRetries,
    snapshotTarget,
    fileSelectionKey,
    selectionInFlight,
    selectionBusyNotice,
    downloadFile,
    runExtensionBridgeDownload,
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
        (active(task.status) && !task.ownerGone) ||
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
            (active(task.status) && !task.ownerGone) ||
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
        return;
      }
      const ytHelper = currentYouTubeHelper();
      if (ytHelper && ytHelper.status !== "ready") {
        videoStore.removeDownload(downloadId);
        showToast(
          ytHelper.message || t("toast_install_ext_first"),
          "warning",
          5000,
        );
        return;
      }
      if (ytHelper?.status === "ready" && ytHelper.provider === "extension") {
        const ctx = sourceContexts.get(downloadId);
        const matchedSource = (ctx?.sources ?? []).find(
          (s) =>
            comparableUrl(sourceUrl(s, apiContext)) === comparableUrl(url),
        );
        const knownSize = matchedSource?.size_bytes || 0;
        const formatMime = ctx?.formatMime;
        const selectionKey =
          fileTaskSelections.get(downloadId) ||
          JSON.stringify([
            videoStore.resultVersion,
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
              platform: videoStore.resultData?.platform || "media",
              title: videoStore.resultData?.title || filename,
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
          if (extYtRes.accepted) handedOffToExtension = true;
          deliveryTasks.delete(deliveryId);
          return;
        }
        if (!ownsTask(downloadId, controller)) return;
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
          return;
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
        return;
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
            return;
          }
          const extState = await pingExtensionForDownload(bridge);
          if (controller.signal.aborted || !ownsTask(downloadId, controller)) {
            return;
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
                videoStore.resultVersion,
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
                  platform: videoStore.resultData?.platform || "media",
                  title: videoStore.resultData?.title || filename,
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
              if (extCorsRes.accepted) handedOffToExtension = true;
              deliveryTasks.delete(deliveryId);
              return;
            }
            if (!ownsTask(downloadId, controller)) return;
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
      return;
    }
    const savePickerCtx = sourceContexts.get(downloadId);
    if (
      !savePickerCtx?.tbvideo &&
      !isCorsBlockedDirectCdn(url) &&
      readWebSaveFilePickerPreference() &&
      isSaveFilePickerSupported()
    ) {
      const promptRes = await promptSaveFileHandle(
        filename,
        savePickerCtx?.formatMime,
      );
      if (!ownsTask(downloadId, controller)) return;
      if (promptRes.status === "cancelled") {
        deliveryTasks.delete(deliveryId);
        videoStore.updateDownload(downloadId, {
          status: "cancelled",
          statusText: t("status_cancelled"),
          statusMessage: createLocalizedMessage("status_cancelled"),
          error: null,
          errorMessage: null,
          speed: 0,
          abortController: null,
        });
        return;
      }
      if (promptRes.status === "granted") {
        const directRoutes = Array.from(
          new Set([url, ...(savePickerCtx?.routes ?? [])]),
        ).slice(0, 3);
        const startedAt = Date.now();
        videoStore.updateDownload(downloadId, {
          filename: promptRes.suggestedName,
          status: "downloading",
          statusText: t("status_save_picker_writing"),
          statusMessage: createLocalizedMessage("status_save_picker_writing"),
          savePath: "save_picker",
          savePathKey: "save_picker",
          savePathLabel: formatSavePathLabel("save_picker", getLocale()),
          progressKind: "bytes",
          percent: 0,
          loaded: 0,
          total: savePickerCtx?.sources?.[0]?.size_bytes ?? 0,
          totalIsExact: false,
        });
        try {
          const result = await streamRoutesToFileHandle({
            handle: promptRes.handle,
            routes: directRoutes,
            signal: controller.signal,
            onProgress: ({ loaded, total, totalIsExact, percent }) => {
              if (!ownsTask(downloadId, controller)) return;
              const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000);
              videoStore.updateDownload(downloadId, {
                status: "downloading",
                statusText: t("status_save_picker_writing"),
                statusMessage: createLocalizedMessage(
                  "status_save_picker_writing",
                ),
                loaded,
                total,
                totalIsExact: Boolean(totalIsExact),
                transferred: loaded,
                percent,
                elapsed,
                speed: loaded / elapsed,
                averageSpeed: loaded / elapsed,
              });
            },
          });
          if (!ownsTask(downloadId, controller)) return;
          const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000);
          deliveryTasks.delete(deliveryId);
          videoStore.updateDownload(downloadId, {
            filename: promptRes.suggestedName,
            status: "completed",
            statusText: t("status_save_picker_done"),
            statusMessage: createLocalizedMessage("status_save_picker_done"),
            percent: 100,
            loaded: result.loaded,
            total: result.total,
            totalIsExact: true,
            transferred: result.loaded,
            speed: 0,
            elapsed,
            averageSpeed: result.loaded / elapsed,
            abortController: null,
          });
          showToast(
            t("toast_save_picker_saved", { filename: promptRes.suggestedName }),
          );
          return;
        } catch (err) {
          if (!ownsTask(downloadId, controller)) return;
          if (
            controller.signal.aborted ||
            (err instanceof Error && err.name === "AbortError")
          ) {
            deliveryTasks.delete(deliveryId);
            videoStore.updateDownload(downloadId, {
              status: "cancelled",
              statusText: t("status_cancelled"),
              statusMessage: createLocalizedMessage("status_cancelled"),
              error: null,
              errorMessage: null,
              speed: 0,
              abortController: null,
            });
            return;
          }
          // Fall back cleanly to standard SW/Blob download if direct fetch is CORS-blocked.
          videoStore.updateDownload(downloadId, {
            savePath: undefined,
            savePathKey: undefined,
            savePathLabel: undefined,
          });
        }
      }
    }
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
            if (!hasExternalExtensionRuntime()) return false;
            const fallbackCandidates = context?.tbvideo?.candidate
              ? [...routes, context.tbvideo.candidate]
              : routes;
            const whitelistedRoutes = filterWhitelistedExtensionRoutes(
              fallbackCandidates,
              apiContext,
            );
            if (whitelistedRoutes.length === 0) return false;
            const bridge = await loadExtensionBridge();
            checkAbort(controller.signal);
            if (!ownsTask(downloadId, controller)) return false;
            const extState = await pingExtensionForDownload(bridge);
            checkAbort(controller.signal);
            if (!ownsTask(downloadId, controller)) return false;
            const plan = resolveExecutionPlan(
              {
                deliveryKind: "file",
                whitelistedForExtension: true,
                hasTbvideo: Boolean(context?.tbvideo),
              },
              {
                extensionConnected: extState.connected,
                extensionVersion: extState.version,
                extensionCapabilities: extState.capabilities,
                swMultiRangeAvailable: false,
              },
            );
            if (plan.channel !== "extension_direct") return false;
            const matchedSource = (context?.sources ?? []).find(
              (s) =>
                comparableUrl(sourceUrl(s, apiContext)) ===
                comparableUrl(whitelistedRoutes[0]),
            );
            const knownSize = matchedSource?.size_bytes || 0;
            const selectionKey =
              fileTaskSelections.get(downloadId) ||
              JSON.stringify([
                videoStore.resultVersion,
                comparableUrl(whitelistedRoutes[0]),
                "ext-sw-fallback",
              ]);
            deliveryTasks.delete(deliveryId);
            const extSwRes = await tryDelegateOptionalExtensionBridge({
              downloadId,
              controller,
              runParams: {
                snapshot: context?.snapshot,
                filename,
                payload: {
                  kind: "direct_download",
                  platform: videoStore.resultData?.platform || "media",
                  title: videoStore.resultData?.title || filename,
                  filename,
                  routes: whitelistedRoutes,
                  ...(knownSize ? { sizeBytes: knownSize } : {}),
                  ...(context?.formatMime ? { mimeType: context.formatMime } : {}),
                },
                savePathKey: "ext_direct",
                savePathLabel: formatSavePathLabel("ext_direct", getLocale()),
                startStatusKey: "status_ext_sw_fallback",
                startStatusText: t("status_ext_sw_fallback"),
                selectionKey,
                autoRefreshUsed: context?.autoRefreshUsed,
                enqueueOptions: context?.enqueueOptions,
              },
            });
            if (!extSwRes.delegated) {
              deliveryTasks.set(deliveryId, downloadId);
              return false;
            }
            if (extSwRes.accepted) handedOffToExtension = true;
            delegatedToExtension = true;
            return true;
          },
        },
      );
      if (delegatedToExtension) return;
      if (!ownsTask(downloadId, controller)) return;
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
      enqueueItem(snapshot, id, forceRefresh),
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
        const delivery = target.variant.delivery;
        if (
          refresh &&
          snapshot.hasClientHelper &&
          !options?.separateOnly &&
          !snapshot.isAttachment &&
          item.type === "video" &&
          target.kind === "file" &&
          delivery.kind === "file" &&
          target.variant.metadata?.has_audio === false
        ) {
          const { selectYouTubeMuxPair } = await import(
            "../utils/youtube/muxSelector.js"
          );
          const refreshedAttachments =
            refreshedMedia !== null
              ? ((refreshedMedia as UnifiedMedia).attachments ?? [])
              : (videoStore.resultData?.attachments ?? []);
          const pair = selectYouTubeMuxPair(
            target.variant,
            readyItem(item) ? item.variants : [],
            refreshedAttachments,
          );
          if (!pair.ok) {
            throw new Error(t("err_split_mux_no_audio"));
          }
          const mergedFilename = filenameFor(
            snapshot,
            pair.outputExtension,
            target.variant,
          );
          const estTotal =
            target.source.size_bytes && pair.audioSource.size_bytes
              ? target.source.size_bytes + pair.audioSource.size_bytes
              : 0;
          return await runExtensionBridgeDownload({
            snapshot,
            retryId: id,
            controller,
            filename: mergedFilename,
            payload: {
              kind: "youtube_mux",
              platform: snapshot.platform || "media",
              title: snapshot.title || item.title || mergedFilename,
              filename: mergedFilename,
              youtubeMux: {
                videoUrl: target.url,
                audioUrl: sourceUrl(pair.audioSource, apiContext),
                ...(target.source.size_bytes
                  ? { videoSize: target.source.size_bytes }
                  : {}),
                ...(pair.audioSource.size_bytes
                  ? { audioSize: pair.audioSource.size_bytes }
                  : {}),
                outputContainer: pair.outputContainer,
              },
              ...(estTotal > 0 ? { sizeBytes: estTotal } : {}),
              mimeType:
                pair.outputContainer === "webm" ? "video/webm" : "video/mp4",
            },
            savePathKey: "ext_mux",
            savePathLabel: formatSavePathLabel("ext_mux", getLocale()),
            startStatusKey: "status_ext_mux_taken_over",
            startStatusText: t("status_ext_mux_taken_over"),
            selectionKey:
              selected ||
              JSON.stringify([
                snapshot.version,
                item.id,
                target.variant.id,
                "ext-yt-mux",
              ]),
            autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
            enqueueOptions: options,
          });
        }
        if (
          !options?.separateOnly &&
          !snapshot.isAttachment &&
          !snapshot.hasClientHelper &&
          item.type === "video" &&
          target.kind === "file" &&
          delivery.kind === "file" &&
          target.variant.metadata?.has_audio === false &&
          hasExternalExtensionRuntime()
        ) {
          const splitAttachments =
            refreshedMedia !== null
              ? ((refreshedMedia as UnifiedMedia).attachments ?? [])
              : (videoStore.resultData?.attachments ?? []);
          const splitMux = resolveWhitelistedExtensionSplitMuxSpec(
            target.variant,
            readyItem(item) ? item.variants : [],
            splitAttachments,
            apiContext,
            undefined,
            item.id,
          );
          if (!splitMux && options?.requireSplitMux) {
            throw new Error(t("err_split_mux_no_audio"));
          }
          if (splitMux) {
            const bridge = await loadExtensionBridge();
            checkAbort(controller.signal);
            if (!ownsTask(id, controller)) return false;
            const extState = await pingExtensionForDownload(bridge);
            checkAbort(controller.signal);
            if (!ownsTask(id, controller)) return false;
            if (
              extState.connected &&
              Array.isArray(extState.capabilities) &&
              extState.capabilities.includes("dash_mux")
            ) {
              const preparedSplit = preparedSnapshot(snapshot, item, target);
              const splitOptions: EnqueueItemOptions = {
                ...options,
                requireSplitMux: true,
              };
              videoRetries.set(id, (forceRefresh = false) =>
                enqueueItem(preparedSplit, id, forceRefresh, splitOptions),
              );
              videoStore.updateDownload(id, {
                refreshAvailable: refreshable(preparedSplit),
              });
              const splitFilename = filenameFor(
                snapshot,
                splitMux.outputContainer,
                target.variant,
              );
              videoStore.updateDownload(id, { filename: splitFilename });
              const exactTotal =
                splitMux.videoSize && splitMux.audioSize
                  ? splitMux.videoSize + splitMux.audioSize
                  : 0;
              const splitSelectionKey =
                selected ||
                JSON.stringify([
                  snapshot.version,
                  item.id,
                  target.variant.id,
                  "ext-split-dash-mux",
                ]);
              const splitRes = await tryDelegateOptionalExtensionBridge({
                downloadId: id,
                controller,
                runParams: {
                  snapshot: preparedSplit,
                  filename: splitFilename,
                  payload: {
                    kind: "dash_mux",
                    platform: snapshot.platform || "media",
                    title: snapshot.title || item.title || splitFilename,
                    filename: splitFilename,
                    dashMux: {
                      videoRoutes: splitMux.videoRoutes,
                      audioRoutes: splitMux.audioRoutes,
                      ...(splitMux.videoSize
                        ? { videoSize: splitMux.videoSize }
                        : {}),
                      ...(splitMux.audioSize
                        ? { audioSize: splitMux.audioSize }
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
                  selectionKey: splitSelectionKey,
                  autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
                  enqueueOptions: splitOptions,
                },
              });
              if (splitRes.delegated) {
                return splitRes.accepted;
              }
              if (!ownsTask(id, controller)) return false;
            }
          }
        }
        if (
          target.kind === "file" &&
          delivery.kind === "file" &&
          !snapshot.hasClientHelper
        ) {
          const allDeliveryRoutes = [
            target.url,
            ...target.routes,
            ...availableSources(delivery.sources).flatMap((src) =>
              sourceRoutes(src, apiContext),
            ),
          ];
          const candidateRoutes = buildDirectFileRoutesWithTbvideo(
            allDeliveryRoutes,
            item,
            target.source.id,
          );
          const traits = inspectDirectFileExtensionTraits({
            routes: candidateRoutes,
            item,
            source: target.source,
            context: apiContext,
          });
          const blockForExtensionRequired = () => {
            videoStore.removeDownload(id);
            archiveRetries.delete(id);
            videoRetries.delete(id);
            fileTaskSelections.delete(id);
            sourceContexts.delete(id);
            showToast(t("toast_ext_protected_source"), "warning", 6000);
            onRequireExtension?.();
            return false;
          };
          if (traits.wantsProactiveExtensionDirect && hasExternalExtensionRuntime()) {
            const bridge = await loadExtensionBridge();
            checkAbort(controller.signal);
            if (!ownsTask(id, controller)) return false;
            const extState = await pingExtensionForDownload(bridge);
            checkAbort(controller.signal);
            if (!ownsTask(id, controller)) return false;
            const plan = resolveExecutionPlan(
              {
                deliveryKind: "file",
                whitelistedForExtension: traits.whitelistedForExtension,
                preferExtensionDirectAcceleration:
                  traits.preferExtensionDirectAcceleration,
                corsBlockedDirect: traits.corsBlockedDirect,
                hasTbvideo: traits.hasTbvideo,
                browserFetchBlocked: traits.browserFetchBlocked,
                requiresRefererOrBlockedFetch:
                  traits.requiresRefererOrBlockedFetch,
              },
              {
                extensionConnected: extState.connected,
                extensionVersion: extState.version,
                extensionCapabilities: extState.capabilities,
              },
            );
            if (plan.channel === "extension_direct") {
              const prepared = preparedSnapshot(snapshot, item, target);
              videoRetries.set(id, (forceRefresh = false) =>
                enqueueItem(prepared, id, forceRefresh),
              );
              videoStore.updateDownload(id, {
                refreshAvailable: refreshable(prepared),
              });
              const { resolvedExt, formatMime } = resolveFinalMediaExtension(
                target,
                item,
                snapshot.platform,
              );
              const filename = filenameFor(
                snapshot,
                resolvedExt,
                target.variant,
              );
              videoStore.updateDownload(id, { filename });
              const orderedRoutes = traits.whitelistedRoutes;
              const knownSize =
                target.source.size_bytes ??
                delivery.sources.find((s) =>
                  sourceRoutes(s, apiContext).includes(orderedRoutes[0]),
                )?.size_bytes;
              const selectionKey =
                selected ||
                JSON.stringify([
                  snapshot.version,
                  item.id,
                  target.variant.id,
                  traits.preferExtensionDirectAcceleration
                    ? "ext-direct-accel"
                    : "ext-direct-delegated",
                ]);
              const directRes = await tryDelegateOptionalExtensionBridge({
                downloadId: id,
                controller,
                runParams: {
                  snapshot: prepared,
                  filename,
                  payload: {
                    kind: "direct_download",
                    platform: snapshot.platform || "media",
                    title: snapshot.title || item.title || filename,
                    filename,
                    routes: orderedRoutes,
                    ...(knownSize ? { sizeBytes: knownSize } : {}),
                    ...(formatMime ? { mimeType: formatMime } : {}),
                  },
                  savePathKey: traits.preferExtensionDirectAcceleration
                    ? "ext_accel"
                    : "ext_direct",
                  savePathLabel: formatSavePathLabel(
                    traits.preferExtensionDirectAcceleration
                      ? "ext_accel"
                      : "ext_direct",
                    getLocale(),
                  ),
                  startStatusKey: traits.preferExtensionDirectAcceleration
                    ? "status_ext_accel_4"
                    : "status_ext_bg_saving",
                  startStatusText: t(
                    traits.preferExtensionDirectAcceleration
                      ? "status_ext_accel_4"
                      : "status_ext_bg_saving",
                  ),
                  selectionKey,
                  autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
                  enqueueOptions: options,
                },
              });
              if (directRes.delegated) {
                return directRes.accepted;
              }
              if (!ownsTask(id, controller)) return false;
              if (traits.browserFetchBlocked) {
                return blockForExtensionRequired();
              }
            } else if (
              plan.channel === "blocked" &&
              plan.reason === "extension_direct_required"
            ) {
              return blockForExtensionRequired();
            }
          } else if (traits.browserFetchBlocked) {
            return blockForExtensionRequired();
          }
        }
        let probedObservation:
          | import("../downloads/routeProbe").RouteProbeObservation
          | undefined;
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
          if (!ownsTask(id, controller)) return false;

          // A4-3 capability + measured-throughput adaptive OPFS upgrade (zero domain/platform hardcoding):
          // When a large file (>= 20 MiB) omits CORS Content-Range exposure (forcing Web SW into
          // single-connection fallback) AND measured single-stream throughput is below 5 MiB/s,
          // upgrade to a connected extension's 4x4 MiB OPFS Range engine on whitelisted routes,
          // falling back seamlessly to Web SW if the extension bridge is unavailable.
          const targetMetadataSize =
            target.variant.metadata &&
            typeof target.variant.metadata === "object"
              ? (target.variant.metadata as { size_bytes?: unknown }).size_bytes
              : undefined;
          const knownSizeBytes =
            typeof target.source.size_bytes === "number" &&
            Number.isFinite(target.source.size_bytes) &&
            target.source.size_bytes > 0
              ? target.source.size_bytes
              : typeof targetMetadataSize === "number" &&
                  Number.isFinite(targetMetadataSize) &&
                  targetMetadataSize > 0
                ? targetMetadataSize
                : undefined;
          if (
            !snapshot.hasClientHelper &&
            hasExternalExtensionRuntime() &&
            routeProbeMod.shouldPreferAdaptiveExtensionOpfs({
              observation: probedObservation,
              sizeBytes: knownSizeBytes,
            })
          ) {
            // Require the probed winning primary URL itself to be extension-whitelisted
            // so a non-whitelisted winner never delegates a slower/failed backup route.
            const primaryWhitelisted =
              filterWhitelistedExtensionRoutes([target.url], apiContext).length >
              0;
            const adaptiveWhitelistedRoutes = primaryWhitelisted
              ? filterWhitelistedExtensionRoutes(target.routes, apiContext)
              : [];
            if (adaptiveWhitelistedRoutes.length > 0) {
              const bridge = await loadExtensionBridge();
              checkAbort(controller.signal);
              if (!ownsTask(id, controller)) return false;
              const extState = await pingExtensionForDownload(bridge);
              checkAbort(controller.signal);
              if (!ownsTask(id, controller)) return false;
              const adaptivePlan = resolveExecutionPlan(
                {
                  deliveryKind: "file",
                  whitelistedForExtension: true,
                  preferExtensionDirectAcceleration: true,
                },
                {
                  extensionConnected: extState.connected,
                  extensionVersion: extState.version,
                  extensionCapabilities: extState.capabilities,
                },
              );
              if (adaptivePlan.channel === "extension_direct") {
                const preparedAdaptive = preparedSnapshot(snapshot, item, target);
                videoRetries.set(id, (forceRefresh = false) =>
                  enqueueItem(preparedAdaptive, id, forceRefresh),
                );
                videoStore.updateDownload(id, {
                  refreshAvailable: refreshable(preparedAdaptive),
                });
                const { resolvedExt, formatMime } = resolveFinalMediaExtension(
                  target,
                  item,
                  snapshot.platform,
                );
                const adaptiveFilename = filenameFor(
                  snapshot,
                  resolvedExt,
                  target.variant,
                );
                videoStore.updateDownload(id, { filename: adaptiveFilename });
                const adaptiveSelectionKey =
                  selected ||
                  JSON.stringify([
                    snapshot.version,
                    item.id,
                    target.variant.id,
                    "ext-adaptive-opfs",
                  ]);
                const adaptiveRes = await tryDelegateOptionalExtensionBridge({
                  downloadId: id,
                  controller,
                  runParams: {
                    snapshot: preparedAdaptive,
                    filename: adaptiveFilename,
                    payload: {
                      kind: "direct_download",
                      platform: snapshot.platform || "media",
                      title: snapshot.title || item.title || adaptiveFilename,
                      filename: adaptiveFilename,
                      routes: adaptiveWhitelistedRoutes,
                      ...(knownSizeBytes ? { sizeBytes: knownSizeBytes } : {}),
                      ...(formatMime ? { mimeType: formatMime } : {}),
                    },
                    savePathKey: "ext_accel",
                    savePathLabel: formatSavePathLabel("ext_accel", getLocale()),
                    startStatusKey: "status_ext_slow_upgrade",
                    startStatusText: t("status_ext_slow_upgrade"),
                    selectionKey: adaptiveSelectionKey,
                    autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
                    enqueueOptions: options,
                    fallbackOnAllEnqueueErrors: true,
                  },
                });
                if (adaptiveRes.delegated) {
                  return adaptiveRes.accepted;
                }
                if (!ownsTask(id, controller)) return false;
              }
            }
          }
        }
        const prepared = preparedSnapshot(snapshot, item, target);
        videoRetries.set(id, (forceRefresh = false) =>
          enqueueItem(prepared, id, forceRefresh),
        );
        videoStore.updateDownload(id, {
          refreshAvailable: refreshable(prepared),
        });
        if (target.kind === "pair") {
          if (delivery.kind !== "pair") throw new Error(t("err_pair_incomplete"));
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
            snapshot,
            autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
            enqueueOptions: options,
          });
          videoStore.updateDownload(id, { url: target.url });
          void downloadFile(target.url, filename, id, controller, startedAt);
        } else {
          if (delivery.kind !== "hls" && delivery.kind !== "segments")
            throw new Error(t("err_variant_unsupported"));
          if (delivery.kind === "hls" && hasExternalExtensionRuntime()) {
            const whitelistedHlsRoutes = resolveWhitelistedExtensionHlsRoutes(
              target.variant,
              apiContext,
            );
            if (whitelistedHlsRoutes && whitelistedHlsRoutes.length > 0) {
              const bridge = await loadExtensionBridge();
              checkAbort(controller.signal);
              if (!ownsTask(id, controller)) return false;
              const extState = await pingExtensionForDownload(bridge);
              checkAbort(controller.signal);
              if (!ownsTask(id, controller)) return false;
              const hlsScope =
                delivery.scope === "single" ? "single" : "adaptive";
              const hlsPlan = resolveExecutionPlan(
                {
                  deliveryKind: "hls",
                  hlsScope,
                  whitelistedForExtension: true,
                },
                {
                  extensionConnected: extState.connected,
                  extensionVersion: extState.version,
                  extensionCapabilities: extState.capabilities,
                },
              );
              if (hlsPlan.channel === "extension_hls") {
                const hlsPayload = buildHlsWebBridgePayload({
                  platform: snapshot.platform || "media",
                  title: snapshot.title || item.title || filename,
                  filename,
                  routes: whitelistedHlsRoutes,
                  variant: target.variant,
                  mode: hlsScope,
                });
                const hlsSelectionKey =
                  selected ||
                  JSON.stringify([
                    snapshot.version,
                    item.id,
                    target.variant.id,
                    "ext-single-hls",
                  ]);
                const hlsRes = await tryDelegateOptionalExtensionBridge({
                  downloadId: id,
                  controller,
                  runParams: {
                    snapshot: prepared,
                    filename,
                    payload: hlsPayload,
                    savePathKey: "ext_hls",
                    savePathLabel: formatSavePathLabel("ext_hls", getLocale()),
                    startStatusKey: "status_ext_hls_taken_over",
                    startStatusText: t("status_ext_hls_taken_over"),
                    selectionKey: hlsSelectionKey,
                    autoRefreshUsed: Boolean(
                      refresh || options?.autoRefreshUsed,
                    ),
                    enqueueOptions: options,
                  },
                });
                if (hlsRes.delegated) {
                  return hlsRes.accepted;
                }
                if (!ownsTask(id, controller)) return false;
              }
            }
          }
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
    enqueueItem,
    archiveItems,
  });

  const taskControls = createTaskControls({
    videoStore,
    showToast,
    getLocale,
    onRetryingFailedChange,
    onCancellingAllChange,
    loadStreaming,
    taskFor,
    pendingTaskActions,
    deliveryTasks,
    archiveRetries,
    videoRetries,
    fileTaskSelections,
    sourceContexts,
    selectionInFlight,
    selectionBusyNotice,
    downloadFile,
    downloadSegments,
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
            ? localizeDownloadError(resp.error, undefined, getLocale(), resp.code)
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
    ...publicActions,
    ...taskControls,
  };
}
