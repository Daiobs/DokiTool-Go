import { ref } from "vue";
import type { DownloadTask, ToastType } from "../../types/media";

export interface MobileBlobActionState {
  canShare: boolean;
}

type BlobModule = typeof import("../../downloads/blob");

export function createMobileBlobRescue(deps: {
  taskFor: (id: number) => DownloadTask | undefined;
  getLocale: () => string;
  showToast: (message: string, type?: ToastType, duration?: number) => unknown;
  onMobileBlobActionsChange?: (
    actions: Record<number, MobileBlobActionState>,
  ) => void;
}) {
  const { taskFor, getLocale, showToast, onMobileBlobActionsChange } = deps;
  const mobileBlobActions = ref<Record<number, MobileBlobActionState>>({});
  const deliveryToDownloadId = new Map<string, number>();
  let blobModule: BlobModule | null = null;
  let unsubscribeBlobChanges: (() => void) | null = null;

  const isEn = () => getLocale() === "en";

  function publishActions(next: Record<number, MobileBlobActionState>): void {
    mobileBlobActions.value = next;
    onMobileBlobActionsChange?.(next);
  }

  function removeDownloadAction(downloadId: number): void {
    if (!Object.prototype.hasOwnProperty.call(mobileBlobActions.value, downloadId)) {
      return;
    }
    const next = { ...mobileBlobActions.value };
    delete next[downloadId];
    for (const [did, mappedId] of deliveryToDownloadId) {
      if (mappedId === downloadId) deliveryToDownloadId.delete(did);
    }
    publishActions(next);
  }

  async function ensureBlobModule(): Promise<BlobModule> {
    if (!blobModule) {
      blobModule = await import("../../downloads/blob");
    }
    if (!unsubscribeBlobChanges) {
      unsubscribeBlobChanges = blobModule.subscribeRetainedBlobChanges(
        (deliveryId, active) => {
          if (active) return;
          const mappedId = deliveryToDownloadId.get(deliveryId);
          deliveryToDownloadId.delete(deliveryId);
          if (mappedId !== undefined) {
            removeDownloadAction(mappedId);
          }
        },
      );
    }
    return blobModule;
  }

  async function attachCompletedBlob(
    downloadId: number,
    deliveryId: string,
  ): Promise<void> {
    const mod = await ensureBlobModule();
    if (!mod.hasRetainedMobileBlob(deliveryId)) {
      removeDownloadAction(downloadId);
      return;
    }
    const task = taskFor(downloadId);
    if (!task || task.deliveryId !== deliveryId || task.status !== "completed") {
      return;
    }
    deliveryToDownloadId.set(deliveryId, downloadId);
    const canShare = mod.canShareRetainedMobileBlob(deliveryId);
    publishActions({
      ...mobileBlobActions.value,
      [downloadId]: { canShare },
    });
  }

  function releaseForDownload(downloadId: number, deliveryId?: string): void {
    removeDownloadAction(downloadId);
    if (deliveryId && blobModule) {
      blobModule.releaseRetainedBlobById(deliveryId);
    }
  }

  /**
   * Synchronous user-gesture entry for Web Share API Level 2 (`navigator.share`).
   * Zero `await` precedes `triggerRetainedMobileBlobShare()` so mobile browsers
   * preserve transient user activation and do not reject with `NotAllowedError`.
   */
  function handleShareMobileDownload(id: number): Promise<void> {
    const task = taskFor(id);
    const deliveryId = task?.deliveryId;
    if (!deliveryId || !blobModule) {
      removeDownloadAction(id);
      return Promise.resolve();
    }
    const outcomePromise = blobModule.triggerRetainedMobileBlobShare(deliveryId);
    return outcomePromise.then((outcome) => {
      if (outcome === "shared" || outcome === "cancelled") {
        return;
      }
      if (outcome === "expired") {
        removeDownloadAction(id);
        showToast(
          isEn()
            ? "Temporary file buffer expired — tap Open source or download again."
            : "临时文件缓存已过期，请点击「打开源链接」或重新下载。",
          "info",
          5000,
        );
        return;
      }
      const retriggered = blobModule?.retriggerRetainedMobileBlobDownload(deliveryId);
      showToast(
        retriggered
          ? isEn()
            ? "System share is unavailable; re-triggered browser save. If nothing saved, tap Open source."
            : "系统分享不可用，已重新触发浏览器保存；如仍未保存，请点击「打开源链接」。"
          : isEn()
            ? "System share failed — tap Open source to save in your browser."
            : "系统分享未成功，请点击「打开源链接」在浏览器中保存。",
        "info",
        5000,
      );
    });
  }

  function handleResaveMobileDownload(id: number): void {
    const task = taskFor(id);
    const deliveryId = task?.deliveryId;
    if (!deliveryId || !blobModule) {
      removeDownloadAction(id);
      return;
    }
    if (blobModule.retriggerRetainedMobileBlobDownload(deliveryId)) {
      showToast(
        isEn()
          ? "Triggered save again — if your mobile browser still ignores it, tap Share / Save or Open source."
          : "已重新触发保存；若当前手机浏览器仍拦截，请点「分享 / 存相册」或「打开源链接」。",
        "info",
        5000,
      );
      return;
    }
    removeDownloadAction(id);
    showToast(
      isEn()
        ? "Temporary file buffer expired — tap Open source or download again."
        : "临时文件缓存已过期，请点击「打开源链接」或重新下载。",
      "info",
      5000,
    );
  }

  return {
    mobileBlobActions,
    attachCompletedBlob,
    releaseForDownload,
    handleShareMobileDownload,
    handleResaveMobileDownload,
  };
}
