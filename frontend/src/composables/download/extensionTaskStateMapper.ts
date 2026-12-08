import type { DownloadTask } from "../../types/media";
import {
  LATEST_EXTENSION_VERSION,
  evaluateExtensionVersionRelation,
} from "../../core/extensionRelease";
import {
  getSharedClientExtensionRuntimeState,
  getSharedLatestExtensionVersion,
} from "../useExtensionRuntime";
import type {
  WebExtEnqueuePayload,
  WebExtTaskPhase,
} from "../../extension/protocol";
import {
  createLocalizedMessage,
  formatDownloadText,
  localizeDownloadError,
  type DownloadMessageKey,
} from "../../utils/downloadI18n";
import type { ItemSnapshot } from "./helpers";
import type { useVideoStore } from "../../stores/video";
import type { BridgeEnqueueItemOptions } from "./extensionBridgeSpec";

export interface UnconfirmedExtTaskRecord {
  extTaskId: string;
  filename: string;
  payload: WebExtEnqueuePayload;
  startedAt: number;
  snapshot?: ItemSnapshot;
  autoRefreshUsed?: boolean;
  enqueueOptions?: BridgeEnqueueItemOptions;
}

export function extensionPhaseMessageKey(
  phase: WebExtTaskPhase,
): DownloadMessageKey {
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

export function extensionPhaseStatusText(
  phase: WebExtTaskPhase,
  locale?: string,
): string {
  return formatDownloadText(extensionPhaseMessageKey(phase), locale);
}

export interface ExtensionTaskStateMapperDeps {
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
  onRequireExtension?: () => void;
  taskFor: (id: number) => DownloadTask | undefined;
  ownsTask: (id: number, controller: AbortController) => boolean;
  refreshable: (snapshot: ItemSnapshot) => boolean;
  unconfirmedExtTasks: Map<number, UnconfirmedExtTaskRecord>;
  getLatestExtensionVersion?: () => string;
  getInstalledExtensionVersion?: () => string;
}

export function createExtensionTaskStateMapper(
  deps: ExtensionTaskStateMapperDeps,
) {
  const {
    videoStore,
    getLocale,
    t,
    showToast,
    onRequireExtension,
    taskFor,
    ownsTask,
    refreshable,
    unconfirmedExtTasks,
    getLatestExtensionVersion,
    getInstalledExtensionVersion,
  } = deps;

  function applyCompletedExtensionStatus(
    id: number,
    activeExtTaskId: string,
    fallbackFilename: string,
    startedAt: number,
    st: {
      filename?: string;
      canOpenFolder?: boolean;
      filenameWarning?: string;
      loadedBytes?: number;
      totalBytes?: number;
    },
  ): void {
    const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
    const displayName = st.filename || fallbackFilename;
    const finalBytes = st.loadedBytes || st.totalBytes || 0;
    videoStore.updateDownload(id, {
      filename: displayName,
      extTaskId: activeExtTaskId,
      extPhase: "completed",
      extErrorCode: undefined,
      canOpenFolder: st.canOpenFolder === true,
      status: "completed",
      statusText: t("status_ext_completed"),
      statusMessage: createLocalizedMessage("status_ext_completed"),
      ...(st.filenameWarning ? { filenameWarning: st.filenameWarning } : {}),
      percent: 100,
      loaded: finalBytes,
      total: st.totalBytes || st.loadedBytes || 0,
      totalIsExact: true,
      transferred: finalBytes,
      speed: 0,
      elapsed,
      averageSpeed: finalBytes > 0 ? finalBytes / elapsed : 0,
      abortController: null,
    });
    showToast(t("toast_ext_saved", { filename: displayName }));
  }

  function applyRunningExtensionStatus(
    id: number,
    activeExtTaskId: string,
    fallbackFilename: string,
    payload: WebExtEnqueuePayload,
    startedAt: number,
    st: {
      filename?: string;
      phase: WebExtTaskPhase;
      statusText?: string;
      progress?: number;
      loadedBytes?: number;
      totalBytes?: number;
      totalIsExact?: boolean;
      speedBytesPerSec?: number;
    },
  ): void {
    const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
    const displayName = st.filename || fallbackFilename;
    const effectiveTotal = st.totalBytes || payload.sizeBytes || 0;
    // Fail closed when talking to older extensions (e.g. v0.1.2) that omit
    // `totalIsExact` in WEB_EXT_GET_TASK_STATUS so Web ETA never treats an
    // unverified metadata total as confirmed exact.
    const effectiveTotalIsExact =
      typeof st.totalIsExact === "boolean" ? st.totalIsExact : false;
    videoStore.updateDownload(id, {
      filename: displayName,
      extTaskId: activeExtTaskId,
      extErrorCode: undefined,
      error: null,
      errorMessage: null,
      status: st.phase === "queued" ? "queued" : "downloading",
      extPhase: st.phase,
      statusText:
        st.statusText || extensionPhaseStatusText(st.phase, getLocale()),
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
      averageSpeed: (st.loadedBytes || 0) > 0 ? (st.loadedBytes || 0) / elapsed : 0,
    });
  }

  function markUnconfirmedTaskBlocked(params: {
    id: number;
    rec: UnconfirmedExtTaskRecord;
    statusKey: "status_cancel_unconfirmed" | "status_state_pending";
    errorKey: "err_ext_cancel_unconfirmed" | "err_ext_state_unconfirmed";
    errorCode?: string;
    snapshot?: ItemSnapshot;
  }): void {
    const { id, rec, statusKey, errorKey, errorCode, snapshot } = params;
    // Keep the unconfirmed record keyed by its known extTaskId so reconnect
    // reconciliation or a later retry can still inspect/reattach/adopt it.
    unconfirmedExtTasks.set(id, rec);
    const errMsg = t(errorKey);
    videoStore.updateDownload(id, {
      extTaskId: rec.extTaskId,
      status: "failed",
      statusText: t(statusKey),
      statusMessage: createLocalizedMessage(statusKey),
      extPhase: "failed",
      extErrorCode: errorCode,
      error: errMsg,
      errorMessage: createLocalizedMessage(errorKey),
      speed: 0,
      abortController: null,
      refreshAvailable: snapshot
        ? refreshable(snapshot)
        : Boolean(taskFor(id)?.refreshAvailable),
    });
    showToast(errMsg, "warning", 5000);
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
    installedVersionOverride?: string,
  ): void {
    const targetVersion =
      (getLatestExtensionVersion?.() || "").trim() ||
      getSharedLatestExtensionVersion() ||
      LATEST_EXTENSION_VERSION;
    const installedVersion = (
      installedVersionOverride ||
      getInstalledExtensionVersion?.() ||
      getSharedClientExtensionRuntimeState().value.version ||
      ""
    ).trim();
    const versionRelation = installedVersion
      ? evaluateExtensionVersionRelation(installedVersion, targetVersion, true)
      : "outdated";

    // Never prompt users to "upgrade" to an equal or lower hosted version
    // (e.g. after a production rollback from 0.1.14 -> 0.1.13 while the user
    // already runs 0.1.14).
    if (
      installedVersion &&
      (versionRelation === "ahead" || versionRelation === "current")
    ) {
      const unavailableParams = {
        installed: installedVersion,
        hosted: targetVersion,
      };
      const unavailableMessage = createLocalizedMessage(
        "toast_ext_capability_unavailable",
        unavailableParams,
      );
      const unavailableMsg = t(
        "toast_ext_capability_unavailable",
        unavailableParams,
      );
      videoStore.updateDownload(id, {
        status: "failed",
        statusText: t("status_ext_failed"),
        statusMessage: createLocalizedMessage("status_ext_failed"),
        extPhase: "failed",
        extErrorCode: errorCode,
        error: unavailableMsg,
        errorMessage: unavailableMessage,
        speed: 0,
        abortController: null,
      });
      showToast(unavailableMsg, "warning", 6000);
      return;
    }

    const upgradeMessage = createLocalizedMessage(
      "toast_ext_upgrade_required",
      { version: targetVersion },
    );
    const upgradeMsg = t("toast_ext_upgrade_required", {
      version: targetVersion,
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

  return {
    applyCompletedExtensionStatus,
    applyRunningExtensionStatus,
    markUnconfirmedTaskBlocked,
    finalizeBridgeTaskError,
    markExtensionUpgradeRequired,
  };
}
