import type { DownloadTask } from "../../types/media";
import type {
  WebExtEnqueuePayload,
  WebExtTaskPhase,
} from "../../extension/protocol";
import {
  createLocalizedMessage,
  localizeDownloadError,
  type DownloadMessageKey,
} from "../../utils/downloadI18n";
import { checkAbort, type ItemSnapshot } from "./helpers";
import type { useVideoStore } from "../../stores/video";
import type { BridgeEnqueueItemOptions } from "./extensionBridgeSpec";
import type {
  createExtensionTaskStateMapper,
  UnconfirmedExtTaskRecord,
} from "./extensionTaskStateMapper";

const POLL_RETRY_BACKOFF_MS = [300, 450, 600, 800] as const;
const DEFINITIVE_MISSING_POLL_CODES = new Set<string>([
  "TASK_NOT_FOUND",
  "FORBIDDEN_ORIGIN",
]);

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

export interface ExtensionTaskReconcilerDeps {
  videoStore: ReturnType<typeof useVideoStore>;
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
  taskFor: (id: number) => DownloadTask | undefined;
  ownsTask: (id: number, controller: AbortController) => boolean;
  refreshable: (snapshot: ItemSnapshot) => boolean;
  enqueueItem: (
    snapshot: ItemSnapshot,
    retryId?: number,
    refresh?: boolean,
    options?: BridgeEnqueueItemOptions,
  ) => Promise<boolean>;
  loadExtensionBridge: () => Promise<
    typeof import("../../services/extensionBridge")
  >;
  unconfirmedExtTasks: Map<number, UnconfirmedExtTaskRecord>;
  stateMapper: ReturnType<typeof createExtensionTaskStateMapper>;
}

export function createExtensionTaskReconciler(
  deps: ExtensionTaskReconcilerDeps,
) {
  const {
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
  } = deps;
  const {
    applyCompletedExtensionStatus,
    applyRunningExtensionStatus,
    markUnconfirmedTaskBlocked,
    finalizeBridgeTaskError,
  } = stateMapper;

  const reconcilingTaskIds = new Set<number>();
  let bridgeReconnectSubscribed = false;

  function startExtensionStatusPolling(params: {
    bridge: typeof import("../../services/extensionBridge");
    id: number;
    controller: AbortController;
    activeExtTaskId: string;
    activeCancelListener: () => void;
    filename: string;
    payload: WebExtEnqueuePayload;
    startedAt: number;
    snapshot?: ItemSnapshot;
    autoRefreshUsed?: boolean;
    enqueueOptions?: BridgeEnqueueItemOptions;
  }): void {
    const {
      bridge,
      id,
      controller,
      activeExtTaskId,
      activeCancelListener,
      filename,
      payload,
      startedAt,
      snapshot,
      autoRefreshUsed,
      enqueueOptions,
    } = params;

    void (async () => {
      let consecutiveErrors = 0;
      let pollAttempt = 0;
      try {
        while (!controller.signal.aborted && ownsTask(id, controller)) {
          const delayMs =
            consecutiveErrors > 0
              ? POLL_RETRY_BACKOFF_MS[
                  Math.min(consecutiveErrors - 1, POLL_RETRY_BACKOFF_MS.length - 1)
                ]
              : pollAttempt === 0
                ? 40
                : 300;
          await abortableDelay(delayMs, controller.signal);
          pollAttempt++;
          if (!ownsTask(id, controller)) return;

          const statusResp =
            await bridge.getExtensionTaskStatus(activeExtTaskId);
          if (!ownsTask(id, controller)) return;
          checkAbort(controller.signal);

          if (!statusResp.ok) {
            const definitiveMissing =
              typeof statusResp.code === "string" &&
              DEFINITIVE_MISSING_POLL_CODES.has(statusResp.code);
            consecutiveErrors++;
            if (definitiveMissing || consecutiveErrors >= 5) {
              if (definitiveMissing) {
                unconfirmedExtTasks.delete(id);
              } else {
                // Keep track of the unconfirmed extension task so reconnect or
                // retry can reattach/adopt its result instead of creating duplicates.
                unconfirmedExtTasks.set(id, {
                  extTaskId: activeExtTaskId,
                  filename,
                  payload,
                  startedAt,
                  snapshot,
                  autoRefreshUsed,
                  enqueueOptions,
                });
              }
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
                extTaskId: definitiveMissing ? undefined : activeExtTaskId,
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
          unconfirmedExtTasks.delete(id);
          const st = statusResp.data;
          const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
          const displayName = st.filename || filename;

          if (st.status === "completed") {
            applyCompletedExtensionStatus(
              id,
              activeExtTaskId,
              filename,
              startedAt,
              st,
            );
            return;
          }

          if (st.status === "failed") {
            if (
              st.errorCode === "MEDIA_URL_EXPIRED" &&
              snapshot &&
              refreshable(snapshot) &&
              !autoRefreshUsed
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
                ...(enqueueOptions || {}),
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

          applyRunningExtensionStatus(
            id,
            activeExtTaskId,
            filename,
            payload,
            startedAt,
            st,
          );
        }
      } catch (error) {
        finalizeBridgeTaskError(id, controller, error);
      } finally {
        controller.signal.removeEventListener("abort", activeCancelListener);
      }
    })();
  }

  function createExtensionCancelListener(params: {
    bridge: typeof import("../../services/extensionBridge");
    id: number;
    extTaskId: string;
    record: UnconfirmedExtTaskRecord;
  }): () => void {
    const { bridge, id, extTaskId, record } = params;
    return () => {
      unconfirmedExtTasks.delete(id);
      const restoreIfStillOwnedAndIdle = () => {
        const current = taskFor(id);
        if (
          current &&
          current.extTaskId === extTaskId &&
          current.abortController === null
        ) {
          unconfirmedExtTasks.set(id, record);
        }
      };
      void bridge
        .cancelExtensionTask(extTaskId)
        .then((resp) => {
          const confirmedStopped =
            (resp.ok && resp.data.cancelled === true) ||
            (!resp.ok &&
              typeof resp.code === "string" &&
              DEFINITIVE_MISSING_POLL_CODES.has(resp.code));
          if (!confirmedStopped) {
            restoreIfStillOwnedAndIdle();
          }
        })
        .catch(() => {
          restoreIfStillOwnedAndIdle();
        });
    };
  }

  function reattachRunningExtensionTask(params: {
    bridge: typeof import("../../services/extensionBridge");
    id: number;
    controller: AbortController;
    rec: UnconfirmedExtTaskRecord;
    filename: string;
    payload: WebExtEnqueuePayload;
    st: {
      filename?: string;
      phase: WebExtTaskPhase;
      statusText?: string;
      progress?: number;
      loadedBytes?: number;
      totalBytes?: number;
      totalIsExact?: boolean;
      speedBytesPerSec?: number;
    };
    snapshot?: ItemSnapshot;
    autoRefreshUsed?: boolean;
    enqueueOptions?: BridgeEnqueueItemOptions;
  }): void {
    const {
      bridge,
      id,
      controller,
      rec,
      filename,
      payload,
      st,
      snapshot,
      autoRefreshUsed,
      enqueueOptions,
    } = params;
    const activeRecord: UnconfirmedExtTaskRecord = {
      extTaskId: rec.extTaskId,
      filename,
      payload,
      startedAt: rec.startedAt,
      snapshot: snapshot ?? rec.snapshot,
      autoRefreshUsed: autoRefreshUsed ?? rec.autoRefreshUsed,
      enqueueOptions: enqueueOptions ?? rec.enqueueOptions,
    };
    const activeCancelListener = createExtensionCancelListener({
      bridge,
      id,
      extTaskId: rec.extTaskId,
      record: activeRecord,
    });
    controller.signal.addEventListener("abort", activeCancelListener, {
      once: true,
    });
    videoStore.updateDownload(id, {
      abortController: controller,
    });
    applyRunningExtensionStatus(
      id,
      rec.extTaskId,
      filename,
      payload,
      rec.startedAt,
      st,
    );
    startExtensionStatusPolling({
      bridge,
      id,
      controller,
      activeExtTaskId: rec.extTaskId,
      activeCancelListener,
      filename,
      payload,
      startedAt: rec.startedAt,
      snapshot: activeRecord.snapshot,
      autoRefreshUsed: activeRecord.autoRefreshUsed,
      enqueueOptions: activeRecord.enqueueOptions,
    });
  }

  /**
   * Settles a previously acknowledged extension task (`extTaskId` known, but
   * status polling lost contact or an earlier cancel was unconfirmed) BEFORE
   * allowing a fresh `WEB_EXT_ENQUEUE_MEDIA` or pure-Web fallback.
   *
   * Guarantee boundary (NOT distributed exactly-once):
   * - Covered: once `WEB_EXT_ENQUEUE_MEDIA` returns `taskId`, subsequent
   *   polling loss, reconnects, cancel failures, `cancelled:false` responses,
   *   and fallback retries fail closed or adopt/reattach to prevent unintended
   *   duplicate downloads.
   * - Not covered: if `WEB_EXT_ENQUEUE_MEDIA` itself created a task in the
   *   extension but its RPC response was lost (`BRIDGE_TIMEOUT` / channel drop)
   *   before Web received `taskId`, Web has no `extTaskId` to probe or cancel.
   */
  async function settlePrevUnconfirmedExtensionTask(params: {
    bridge: typeof import("../../services/extensionBridge");
    id: number;
    controller: AbortController;
    rec: UnconfirmedExtTaskRecord;
    mode: "cancel_for_replace" | "reattach_or_probe";
    filename: string;
    payload: WebExtEnqueuePayload;
    snapshot?: ItemSnapshot;
    autoRefreshUsed?: boolean;
    enqueueOptions?: BridgeEnqueueItemOptions;
  }): Promise<
    | { outcome: "proceed" }
    | { outcome: "handled"; accepted: boolean }
  > {
    const {
      bridge,
      id,
      controller,
      rec,
      mode,
      filename,
      payload,
      snapshot,
      autoRefreshUsed,
      enqueueOptions,
    } = params;

    if (mode === "cancel_for_replace") {
      const cancelResp = await bridge.cancelExtensionTask(rec.extTaskId);
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) {
        return { outcome: "handled", accepted: false };
      }

      if (cancelResp.ok && cancelResp.data.cancelled === true) {
        unconfirmedExtTasks.delete(id);
        return { outcome: "proceed" };
      }

      if (
        !cancelResp.ok &&
        typeof cancelResp.code === "string" &&
        DEFINITIVE_MISSING_POLL_CODES.has(cancelResp.code)
      ) {
        unconfirmedExtTasks.delete(id);
        return { outcome: "proceed" };
      }

      if (!cancelResp.ok) {
        markUnconfirmedTaskBlocked({
          id,
          rec,
          statusKey: "status_cancel_unconfirmed",
          errorKey: "err_ext_cancel_unconfirmed",
          errorCode: cancelResp.code || "CANCEL_UNCONFIRMED",
          snapshot,
        });
        return { outcome: "handled", accepted: false };
      }

      const verifyResp = await bridge.getExtensionTaskStatus(rec.extTaskId);
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) {
        return { outcome: "handled", accepted: false };
      }

      if (verifyResp.ok) {
        const st = verifyResp.data;
        if (st.status === "completed") {
          unconfirmedExtTasks.delete(id);
          applyCompletedExtensionStatus(
            id,
            rec.extTaskId,
            filename,
            rec.startedAt,
            st,
          );
          return { outcome: "handled", accepted: true };
        }
        if (st.status === "failed" || st.status === "cancelled") {
          unconfirmedExtTasks.delete(id);
          return { outcome: "proceed" };
        }
        markUnconfirmedTaskBlocked({
          id,
          rec,
          statusKey: "status_cancel_unconfirmed",
          errorKey: "err_ext_cancel_unconfirmed",
          errorCode: "CANCEL_UNCONFIRMED",
          snapshot,
        });
        return { outcome: "handled", accepted: false };
      }

      if (
        typeof verifyResp.code === "string" &&
        DEFINITIVE_MISSING_POLL_CODES.has(verifyResp.code)
      ) {
        unconfirmedExtTasks.delete(id);
        return { outcome: "proceed" };
      }

      markUnconfirmedTaskBlocked({
        id,
        rec,
        statusKey: "status_cancel_unconfirmed",
        errorKey: "err_ext_cancel_unconfirmed",
        errorCode: verifyResp.code || "CANCEL_UNCONFIRMED",
        snapshot,
      });
      return { outcome: "handled", accepted: false };
    }

    const prevStatus = await bridge.getExtensionTaskStatus(rec.extTaskId);
    checkAbort(controller.signal);
    if (!ownsTask(id, controller)) {
      return { outcome: "handled", accepted: false };
    }

    if (prevStatus.ok) {
      const st = prevStatus.data;
      unconfirmedExtTasks.delete(id);
      if (st.status === "completed") {
        applyCompletedExtensionStatus(
          id,
          rec.extTaskId,
          filename,
          rec.startedAt,
          st,
        );
        return { outcome: "handled", accepted: true };
      }
      if (st.status === "failed" || st.status === "cancelled") {
        return { outcome: "proceed" };
      }
      reattachRunningExtensionTask({
        bridge,
        id,
        controller,
        rec,
        filename,
        payload,
        st,
        snapshot,
        autoRefreshUsed,
        enqueueOptions,
      });
      return { outcome: "handled", accepted: true };
    }

    if (
      typeof prevStatus.code === "string" &&
      DEFINITIVE_MISSING_POLL_CODES.has(prevStatus.code)
    ) {
      unconfirmedExtTasks.delete(id);
      return { outcome: "proceed" };
    }

    markUnconfirmedTaskBlocked({
      id,
      rec,
      statusKey: "status_state_pending",
      errorKey: "err_ext_state_unconfirmed",
      errorCode: prevStatus.code,
      snapshot,
    });
    return { outcome: "handled", accepted: false };
  }

  async function reconcileUnconfirmedExtTasks(
    bridge: typeof import("../../services/extensionBridge"),
  ): Promise<void> {
    for (const [id, rec] of [...unconfirmedExtTasks.entries()]) {
      if (reconcilingTaskIds.has(id)) continue;
      const current = taskFor(id);
      if (!current || current.extTaskId !== rec.extTaskId) {
        unconfirmedExtTasks.delete(id);
        continue;
      }
      if (current.status !== "failed" || current.abortController !== null) {
        continue;
      }
      reconcilingTaskIds.add(id);
      try {
        const statusResp = await bridge.getExtensionTaskStatus(rec.extTaskId);
        const latest = taskFor(id);
        if (
          !latest ||
          latest.status !== "failed" ||
          latest.extTaskId !== rec.extTaskId ||
          latest.abortController !== null
        ) {
          continue;
        }
        if (!statusResp.ok) {
          if (
            typeof statusResp.code === "string" &&
            DEFINITIVE_MISSING_POLL_CODES.has(statusResp.code)
          ) {
            unconfirmedExtTasks.delete(id);
            videoStore.updateDownload(id, { extTaskId: undefined });
          }
          continue;
        }
        unconfirmedExtTasks.delete(id);
        const st = statusResp.data;
        const elapsed = Math.max(0.001, (Date.now() - rec.startedAt) / 1000);
        const displayName = st.filename || rec.filename;
        if (st.status === "completed") {
          applyCompletedExtensionStatus(
            id,
            rec.extTaskId,
            rec.filename,
            rec.startedAt,
            st,
          );
          continue;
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
          continue;
        }
        if (st.status === "failed") {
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
          });
          continue;
        }
        const controller = new AbortController();
        reattachRunningExtensionTask({
          bridge,
          id,
          controller,
          rec,
          filename: rec.filename,
          payload: rec.payload,
          st,
          snapshot: rec.snapshot,
          autoRefreshUsed: rec.autoRefreshUsed,
          enqueueOptions: rec.enqueueOptions,
        });
      } catch {
        // Leave unconfirmed record for subsequent reconnect or explicit retry.
      } finally {
        reconcilingTaskIds.delete(id);
      }
    }
  }

  function ensureBridgeReconnectSubscription(
    bridge: typeof import("../../services/extensionBridge"),
  ): void {
    if (bridgeReconnectSubscribed) return;
    bridgeReconnectSubscribed = true;
    bridge.subscribeExtensionBridgeState((state) => {
      if (state.connected && unconfirmedExtTasks.size > 0) {
        void reconcileUnconfirmedExtTasks(bridge);
      }
    });
  }

  function hasUnconfirmedExtensionTask(id: number): boolean {
    return unconfirmedExtTasks.has(id);
  }

  async function reconcileUnconfirmedBeforeWebRetry(params: {
    id: number;
    controller: AbortController;
    preferCancel: boolean;
    snapshot?: ItemSnapshot;
  }): Promise<"none" | "proceed" | "handled_true" | "handled_false"> {
    const rec = unconfirmedExtTasks.get(params.id);
    if (!rec) return "none";
    try {
      const bridge = await loadExtensionBridge();
      ensureBridgeReconnectSubscription(bridge);
      checkAbort(params.controller.signal);
      if (!ownsTask(params.id, params.controller)) return "handled_false";
      const settled = await settlePrevUnconfirmedExtensionTask({
        bridge,
        id: params.id,
        controller: params.controller,
        rec,
        mode: params.preferCancel ? "cancel_for_replace" : "reattach_or_probe",
        filename: rec.filename,
        payload: rec.payload,
        snapshot: params.snapshot ?? rec.snapshot,
        autoRefreshUsed: params.preferCancel || rec.autoRefreshUsed,
        enqueueOptions: rec.enqueueOptions,
      });
      if (settled.outcome === "proceed") return "proceed";
      return settled.accepted ? "handled_true" : "handled_false";
    } catch (error) {
      finalizeBridgeTaskError(params.id, params.controller, error);
      return "handled_false";
    }
  }

  return {
    startExtensionStatusPolling,
    createExtensionCancelListener,
    settlePrevUnconfirmedExtensionTask,
    ensureBridgeReconnectSubscription,
    hasUnconfirmedExtensionTask,
    reconcileUnconfirmedBeforeWebRetry,
  };
}
