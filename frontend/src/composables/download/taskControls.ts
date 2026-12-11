import type { DownloadTask, ToastType } from "../../types/media";
import type { HlsSegment } from "../../utils/segmentDownload";
import type { useVideoStore } from "../../stores/video";
import {
  createLocalizedMessage,
  formatDownloadText,
  localizeDownloadError,
  type DownloadMessageKey,
} from "../../utils/downloadI18n";
import {
  clearable,
  clearableUnknown,
  comparableUrl,
  isCorsBlockedDirectCdn,
  isImageDownloadTarget,
  isToutiaovodVideoUrl,
  triggerBrowserDownload,
  type SourceContext,
  type StreamingLoader,
} from "./helpers";

export function isWebTaskRetryable(task: DownloadTask): boolean {
  return (
    !task.observation &&
    !task.recoveryExpired &&
    task.canRetry !== false &&
    (!task.deliveryId || Boolean(task.url))
  );
}

export function isWebTaskBatchRetryableFailed(task: DownloadTask): boolean {
  return (
    isWebTaskRetryable(task) &&
    (task.status === "failed" || task.status === "interrupted")
  );
}

export function isWebTaskBatchCancellable(task: DownloadTask): boolean {
  return (
    (!task.observation || task.observation === "stalled") &&
    !task.recoveryExpired &&
    (task.status === "queued" ||
      task.status === "preparing" ||
      task.status === "downloading")
  );
}

export function createTaskControls(deps: {
  videoStore: ReturnType<typeof useVideoStore>;
  showToast: (message: string, type?: ToastType, duration?: number) => unknown;
  getLocale?: () => string;
  onRetryingFailedChange?: (retrying: boolean) => void;
  onCancellingAllChange?: (cancelling: boolean) => void;
  onReleaseRetainedBlob?: (id: number, deliveryId?: string) => void;
  loadStreaming: StreamingLoader;
  taskFor: (id: number) => DownloadTask | undefined;
  pendingTaskActions: Set<number>;
  deliveryTasks: Map<string, number>;
  archiveRetries: Map<number, () => Promise<void>>;
  videoRetries: Map<number, (refresh?: boolean) => Promise<boolean>>;
  fileTaskSelections: Map<number, string>;
  sourceContexts: Map<number, SourceContext>;
  selectionInFlight: (key: string | undefined, exceptId?: number) => boolean;
  selectionBusyNotice: () => void;
  downloadFile: (
    url: string,
    filename: string,
    downloadId: number,
  ) => Promise<void>;
  downloadSegments: (
    segments: (HlsSegment | string)[],
    filename: string,
    downloadId: number,
  ) => Promise<void>;
}) {
  const {
    videoStore,
    showToast,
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
  } = deps;

  const getLocale = () => deps.getLocale?.() ?? "zh-CN";
  const t = (
    key: DownloadMessageKey,
    params?: Record<string, string | number>,
  ) => formatDownloadText(key, getLocale(), params);

  let retryingFailedBatch = false;
  let cancellingAllBatch = false;

  const matchesSettledAttempt = (snapshot: DownloadTask) => {
    const current = taskFor(snapshot.id);
    return (
      current &&
      clearable(current) &&
      current.deliveryId === snapshot.deliveryId &&
      current.abortController === snapshot.abortController &&
      current.status === snapshot.status &&
      current.transport === snapshot.transport
    );
  };

  async function handleCancelDownload(id: number): Promise<void> {
    const task = taskFor(id);
    if (!task) return;
    const { deliveryId, abortController } = task;
    const currentAttempt = () => {
      const current = taskFor(id);
      return current &&
        current.deliveryId === deliveryId &&
        current.abortController === abortController &&
        (["queued", "preparing", "downloading"].includes(current.status) ||
          current.observation === "unknown")
        ? current
        : undefined;
    };
    if (!currentAttempt()) return;
    if (task.transport === "browser_streaming" && deliveryId) {
      videoStore.updateDownload(id, {
        statusText: t("status_confirming_cancel"),
        statusMessage: createLocalizedMessage("status_confirming_cancel"),
      });
      try {
        const { cancelStreaming, hasStreamingTask } = await loadStreaming();
        const current = currentAttempt();
        if (!current) return;
        if (
          current.transport !== "browser_streaming" ||
          (current.abortController && !hasStreamingTask(deliveryId))
        ) {
          videoStore.cancelDownload(id);
          return;
        }
        await cancelStreaming(deliveryId);
      } catch (error) {
        if (currentAttempt()) {
          const fallbackMsg = createLocalizedMessage(
            "err_check_browser_downloads",
          );
          const rawErr =
            error instanceof Error && error.message ? error.message : "";
          videoStore.updateDownload(id, {
            observation: "unknown",
            speed: 0,
            statusText: t("status_cancel_unconfirmed"),
            statusMessage: createLocalizedMessage("status_cancel_unconfirmed"),
            error: rawErr
              ? localizeDownloadError(rawErr, undefined, getLocale())
              : t("err_check_browser_downloads"),
            errorMessage: rawErr ? null : fallbackMsg,
          });
        }
        return;
      }
    }
    if (currentAttempt()) videoStore.cancelDownload(id);
  }

  async function cancelAllDownloads(ids?: number[]): Promise<void> {
    if (cancellingAllBatch) return;
    const candidateIds = Array.isArray(ids)
      ? Array.from(new Set(ids))
      : videoStore.downloads
          .filter(isWebTaskBatchCancellable)
          .map((task) => task.id);
    if (!candidateIds.length) return;

    cancellingAllBatch = true;
    deps.onCancellingAllChange?.(true);
    const claimedIds: number[] = [];
    try {
      for (const id of candidateIds) {
        const current = taskFor(id);
        if (
          !current ||
          !isWebTaskBatchCancellable(current) ||
          pendingTaskActions.has(id)
        ) {
          continue;
        }
        pendingTaskActions.add(id);
        claimedIds.push(id);
      }

      if (!claimedIds.length) {
        showToast(t("toast_cancel_all_none"), "info");
        return;
      }

      // Cancel every claimed Web task individually via handleCancelDownload so:
      // - native direct-write / blob / segment / archive transfers abort cleanly,
      // - SW streaming tasks confirm cancellation through cancelStreaming(deliveryId),
      // - extension-delegated tasks fire only their own WEB_EXT_CANCEL_TASK via AbortSignal
      //   without ever cancelling unrelated extension-side tasks.
      await Promise.allSettled(claimedIds.map((id) => handleCancelDownload(id)));

      let cancelledCount = 0;
      let unconfirmedCount = 0;
      for (const id of claimedIds) {
        const after = taskFor(id);
        if (!after || after.status === "cancelled") {
          cancelledCount += 1;
        } else if (after.observation === "unknown") {
          unconfirmedCount += 1;
        }
      }

      if (cancelledCount > 0 && unconfirmedCount > 0) {
        showToast(
          t("toast_cancel_all_partial", {
            cancelled: cancelledCount,
            unconfirmed: unconfirmedCount,
          }),
          "warning",
        );
      } else if (cancelledCount > 0) {
        showToast(t("toast_cancel_all_done", { count: cancelledCount }), "info");
      } else if (unconfirmedCount > 0) {
        showToast(t("err_check_browser_downloads"), "warning");
      } else {
        showToast(t("toast_cancel_all_none"), "info");
      }
    } finally {
      for (const id of claimedIds) pendingTaskActions.delete(id);
      cancellingAllBatch = false;
      deps.onCancellingAllChange?.(false);
    }
  }

  function handleRefreshDownload(id: number): Promise<void> {
    return handleRetryDownload(id, true);
  }

  async function runRetryAttempt(
    id: number,
    refresh = false,
    options: { silentBusy?: boolean; dispatchOnly?: boolean } = {},
  ): Promise<boolean> {
    const current = taskFor(id);
    if (
      !current ||
      current.observation ||
      current.recoveryExpired ||
      current.canRetry === false ||
      pendingTaskActions.has(id) ||
      ["queued", "preparing", "downloading"].includes(current.status)
    )
      return false;
    if (
      refresh &&
      (!current.refreshAvailable ||
        !videoRetries.has(id) ||
        !["failed", "interrupted"].includes(current.status))
    )
      return false;
    if (selectionInFlight(fileTaskSelections.get(id), id)) {
      if (!options.silentBusy) selectionBusyNotice();
      return false;
    }
    const task = { ...current };
    pendingTaskActions.add(id);
    let delegatedCleanup = false;
    try {
      if (task.deliveryId && task.transport === "browser_streaming") {
        try {
          const { forgetStreaming } = await loadStreaming();
          if (!matchesSettledAttempt(task)) return false;
          await forgetStreaming(task.deliveryId);
        } catch (error) {
          if (matchesSettledAttempt(task)) {
            const msg =
              error instanceof Error && error.message
                ? localizeDownloadError(error.message, undefined, getLocale())
                : t("err_task_state_unknown_retry");
            showToast(msg, "warning");
          }
          return false;
        }
      }
      if (!matchesSettledAttempt(task)) return false;
      if (task.deliveryId) deliveryTasks.delete(task.deliveryId);

      const finish = (promise: Promise<unknown>): Promise<boolean> => {
        if (options.dispatchOnly) {
          delegatedCleanup = true;
          let settled = false;
          let outcome = true;
          const tracked = promise.then(
            (val) => {
              settled = true;
              if (val === false) outcome = false;
              return outcome;
            },
            () => {
              settled = true;
              outcome = false;
              return false;
            },
          );
          void tracked.finally(() => {
            pendingTaskActions.delete(id);
          });
          // Yield two microtask turns so synchronous/microtask refusals (`false`)
          // or immediate rejections are excluded from batch "started" counts
          // without blocking on long-running in-flight transfers.
          return Promise.race([
            tracked,
            new Promise<boolean>((resolve) =>
              queueMicrotask(() =>
                queueMicrotask(() => resolve(settled ? outcome : true)),
              ),
            ),
          ]);
        }
        return promise.then(
          (val) => val !== false,
          (err) => {
            throw err;
          },
        );
      };

      const retryArchive = archiveRetries.get(id);
      if (!refresh && retryArchive) {
        return await finish(retryArchive());
      }
      const retryVideo = videoRetries.get(id);
      if (retryVideo) {
        return await finish(retryVideo(refresh));
      }
      if (refresh) return false;
      const rawSegments = task.segments;
      if (Array.isArray(rawSegments) && rawSegments.length > 0) {
        const segments = rawSegments.map((s) =>
          typeof s === "string" ? s : (s as HlsSegment),
        );
        return await finish(downloadSegments(segments, task.filename, id));
      }
      if (task.url) {
        return await finish(downloadFile(task.url, task.filename, id));
      }
      return false;
    } finally {
      if (!delegatedCleanup) {
        pendingTaskActions.delete(id);
      }
    }
  }

  async function handleRetryDownload(
    id: number,
    refresh = false,
  ): Promise<void> {
    let effectiveRefresh = refresh;
    if (!effectiveRefresh) {
      const current = taskFor(id);
      if (
        current &&
        current.refreshAvailable &&
        videoRetries.has(id) &&
        current.extErrorCode === "MEDIA_URL_EXPIRED" &&
        (current.status === "failed" || current.status === "interrupted")
      ) {
        effectiveRefresh = true;
      }
    }
    await runRetryAttempt(id, effectiveRefresh);
  }

  async function handleRetryFailedDownloads(ids?: number[]): Promise<void> {
    if (retryingFailedBatch) return;
    const candidateIds = Array.isArray(ids)
      ? Array.from(new Set(ids))
      : videoStore.downloads
          .filter(isWebTaskBatchRetryableFailed)
          .map((task) => task.id);
    if (!candidateIds.length) return;

    retryingFailedBatch = true;
    deps.onRetryingFailedChange?.(true);
    let started = 0;
    let skipped = 0;
    const claimedSelections = new Set<string>();
    const claimedUrls = new Set<string>();

    try {
      const dispatchTasks: Array<{ id: number; refresh: boolean }> = [];
      for (const id of candidateIds) {
        const current = taskFor(id);
        if (
          !current ||
          !isWebTaskBatchRetryableFailed(current) ||
          pendingTaskActions.has(id)
        ) {
          skipped += 1;
          continue;
        }
        const selKey = fileTaskSelections.get(id);
        const normUrl = current.url ? comparableUrl(current.url) : "";
        if (
          (selKey &&
            (claimedSelections.has(selKey) || selectionInFlight(selKey, id))) ||
          (normUrl && claimedUrls.has(normUrl))
        ) {
          skipped += 1;
          continue;
        }
        if (selKey) claimedSelections.add(selKey);
        if (normUrl) claimedUrls.add(normUrl);
        const shouldRefresh = Boolean(
          current.refreshAvailable &&
            videoRetries.has(id) &&
            current.extErrorCode === "MEDIA_URL_EXPIRED",
        );
        dispatchTasks.push({ id, refresh: shouldRefresh });
      }

      for (const item of dispatchTasks) {
        try {
          const ok = await runRetryAttempt(item.id, item.refresh, {
            silentBusy: true,
            dispatchOnly: true,
          });
          if (ok) started += 1;
          else skipped += 1;
        } catch {
          skipped += 1;
        }
      }

      if (started > 0 && skipped > 0) {
        showToast(
          t("toast_retry_failed_partial", { started, skipped }),
          "info",
        );
      } else if (started > 0) {
        showToast(t("toast_retry_failed_started", { count: started }), "info");
      } else {
        showToast(t("toast_retry_failed_none"), "info");
      }
    } finally {
      retryingFailedBatch = false;
      deps.onRetryingFailedChange?.(false);
    }
  }

  async function handleQueryDownload(id: number): Promise<void> {
    const task = taskFor(id);
    if (
      !task?.deliveryId ||
      task.transport !== "browser_streaming" ||
      !task.recoveryExpired
    )
      return;
    const { queryStreaming } = await loadStreaming();
    if (taskFor(id)?.deliveryId !== task.deliveryId) return;
    await queryStreaming(task.deliveryId);
  }

  /** Called synchronously by a real user click. Browser-owned progress is unknowable here. */
  function handleBrowserDownload(id: number): void {
    if (pendingTaskActions.has(id)) return;
    const task = taskFor(id);
    if (
      !task?.nativeAvailable ||
      !task.url ||
      !/^(?:https?:\/\/|\/(?!\/))/i.test(task.url)
    )
      return;
    if (
      task.observation ||
      !(
        ["failed", "cancelled", "interrupted", "manual"].includes(
          task.status,
        ) ||
        (task.status === "completed" && task.transport === "browser_blob")
      )
    )
      return;
    if (task.status === "completed" && task.transport === "browser_blob") {
      if (!triggerBrowserDownload(task.url, task.filename, true)) {
        showToast(t("toast_popup_blocked_allow_retry"), "warning", 6000);
        return;
      }
      showToast(t("toast_handed_off_browser"), "info", 5000);
      return;
    }
    task.abortController?.abort();
    if (!triggerBrowserDownload(task.url, task.filename, true)) {
      videoStore.updateDownload(id, {
        status: "manual",
        statusText: t("status_manual"),
        statusMessage: createLocalizedMessage("status_manual"),
        abortController: null,
        speed: 0,
        averageSpeed: 0,
        percent: 0,
        error: null,
        errorMessage: null,
        nativeAvailable: true,
      });
      showToast(t("toast_popup_blocked_allow_retry"), "warning", 6000);
      return;
    }
    if (isToutiaovodVideoUrl(task.url)) {
      videoStore.updateDownload(id, {
        status: "manual",
        statusText: t("status_manual"),
        statusMessage: createLocalizedMessage("status_manual"),
        abortController: null,
        speed: 0,
        averageSpeed: 0,
        percent: 0,
        error: null,
        errorMessage: null,
        nativeAvailable: true,
      });
      showToast(t("toast_manual_video_opened"), "info", 6000);
      return;
    }
    const ctx = sourceContexts.get(id);
    if (
      isCorsBlockedDirectCdn(task.url) &&
      isImageDownloadTarget(task.url, task.filename, ctx?.itemType)
    ) {
      videoStore.updateDownload(id, {
        status: "manual",
        statusText: t("status_manual"),
        statusMessage: createLocalizedMessage("status_manual"),
        abortController: null,
        speed: 0,
        averageSpeed: 0,
        percent: 0,
        error: null,
        errorMessage: null,
        nativeAvailable: true,
      });
      showToast(t("toast_manual_image_opened"), "info", 6000);
      return;
    }
    videoStore.updateDownload(id, {
      status: "handed-off",
      statusText: t("status_handed_off"),
      statusMessage: createLocalizedMessage("status_handed_off"),
      abortController: null,
      speed: 0,
      averageSpeed: 0,
      percent: 0,
      error: null,
      errorMessage: null,
    });
    showToast(t("toast_handed_off_browser"), "info", 6000);
  }

  async function handleClearCompleted(id: number | "all"): Promise<void> {
    const tasks = videoStore.downloads
      .filter(
        (task) =>
          clearable(task) &&
          !pendingTaskActions.has(task.id) &&
          (id === "all" || task.id === id),
      )
      .map((task) => ({ ...task }));
    tasks.forEach((task) => pendingTaskActions.add(task.id));
    try {
      for (const task of tasks) {
        if (!matchesSettledAttempt(task)) continue;
        if (task.deliveryId && task.transport === "browser_streaming") {
          try {
            const { forgetStreaming } = await loadStreaming();
            if (!matchesSettledAttempt(task)) continue;
            await forgetStreaming(task.deliveryId);
          } catch (error) {
            if (matchesSettledAttempt(task)) {
              const msg =
                error instanceof Error && error.message
                  ? localizeDownloadError(error.message, undefined, getLocale())
                  : t("err_task_state_unknown_clear");
              showToast(msg, "warning");
            }
            continue;
          }
        }
        if (!matchesSettledAttempt(task)) continue;
        if (task.deliveryId) deliveryTasks.delete(task.deliveryId);
        deps.onReleaseRetainedBlob?.(task.id, task.deliveryId);
        archiveRetries.delete(task.id);
        videoRetries.delete(task.id);
        fileTaskSelections.delete(task.id);
        sourceContexts.delete(task.id);
        if (clearableUnknown(task))
          videoStore.updateDownload(task.id, { abortController: null });
        videoStore.removeDownload(task.id);
      }
    } finally {
      tasks.forEach((task) => pendingTaskActions.delete(task.id));
    }
  }

  return {
    handleCancelDownload,
    cancelAllDownloads,
    handleRetryDownload,
    handleRetryFailedDownloads,
    handleRefreshDownload,
    handleQueryDownload,
    handleBrowserDownload,
    handleClearCompleted,
  };
}
