import { defineStore } from "pinia";
import { ref, shallowRef } from "vue";
import type {
  DownloadInput,
  DownloadTask,
  UnifiedMedia,
  MediaItem,
  MediaWarning,
  ToastMessage,
  ToastType,
} from "../types/media";

export const useVideoStore = defineStore("video", () => {
  const resultVersion = ref(0);
  const resultData = shallowRef<UnifiedMedia | null>(null),
    toasts = ref<ToastMessage[]>([]),
    showProgress = shallowRef(false),
    progressText = shallowRef(""),
    progressStatus = shallowRef(""),
    progressPercent = shallowRef(0),
    downloads = ref<DownloadTask[]>([]),
    activeDownloads = shallowRef(new Map<number, DownloadTask>());
  const setResult = (data: UnifiedMedia) => {
    resultData.value = data;
    resolvingItems.value = new Set();
    resultVersion.value++;
  };
  const clearResult = () => {
    resultData.value = null;
    resolvingItems.value = new Set();
    resultVersion.value++;
  };
  const addToast = (
    message: string,
    type: ToastType = "success",
    duration = 3000,
  ) => {
    if (!message) return null;
    const id = `${Date.now()}-${Math.random()}`,
      safeDuration =
        Number.isFinite(duration) && duration > 0 ? duration : 3000;
    toasts.value = toasts.value.filter(
      (item) => !(item.message === message && item.type === type),
    );
    toasts.value.push({ id, message, type });
    window.setTimeout(() => {
      toasts.value = toasts.value.filter((item) => item.id !== id);
    }, safeDuration);
    return id;
  };
  const removeToast = (id: string) => {
    toasts.value = toasts.value.filter((item) => item.id !== id);
  };
  const setProgress = ({
    text,
    status,
    percent = 0,
  }: {
    text: string;
    status: string;
    percent?: number;
  }) => {
    showProgress.value = true;
    progressText.value = text;
    progressStatus.value = status;
    progressPercent.value = percent;
  };
  const hideProgress = () => {
    showProgress.value = false;
    progressText.value = "";
    progressStatus.value = "";
    progressPercent.value = 0;
  };
  const addDownload = (input: DownloadInput) => {
    const id = Date.now() + Math.random();
    downloads.value.push({
      id,
      status: "preparing",
      percent: 0,
      loaded: 0,
      total: 0,
      speed: 0,
      elapsed: 0,
      averageSpeed: 0,
      transferred: 0,
      error: null,
      statusText: "准备中...",
      show: true,
      abortController: null,
      ...input,
    } as DownloadTask);
    return id;
  };
  const updateDownload = (id: number, updates: Partial<DownloadTask>) => {
    const index = downloads.value.findIndex((item) => item.id === id);
    if (index === -1) return;
    const current = downloads.value[index];
    let changed = false;
    for (const key of Object.keys(updates) as Array<keyof DownloadTask>) {
      if (!Object.is(current[key], updates[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    downloads.value[index] = { ...current, ...updates };
  };
  const removeDownload = (id: number) => {
    const index = downloads.value.findIndex((item) => item.id === id);
    if (index !== -1) {
      downloads.value[index].abortController?.abort();
      downloads.value.splice(index, 1);
    }
  };
  const cancelDownload = (id: number) => {
    const download = downloads.value.find((item) => item.id === id);
    if (download) {
      download.abortController?.abort();
      updateDownload(id, {
        status: "cancelled",
        statusText: "已取消",
        speed: 0,
        observation: undefined,
        abortController: null,
      });
    }
  };
  const clearCompletedDownloads = () => {
    downloads.value = downloads.value.filter(
      (item) =>
        ![
          "completed",
          "cancelled",
          "failed",
          "handed-off",
          "manual",
          "interrupted",
        ].includes(item.status),
    );
  };
  const resolvingItems = ref(new Set<string>());
  const replaceItem = (item: MediaItem, version = resultVersion.value) => {
    const data = resultData.value;
    if (
      !data ||
      version !== resultVersion.value ||
      !data.items.some((existing) => existing.id === item.id)
    )
      return;
    resultData.value = {
      ...data,
      items: data.items.map((existing) =>
        existing.id === item.id ? item : existing,
      ),
    };
  };
  const mergeWarnings = (
    incoming: MediaWarning[],
    version = resultVersion.value,
  ) => {
    const data = resultData.value;
    if (!data || version !== resultVersion.value || !incoming.length) return;
    const seen = new Set<string>();
    const merged: MediaWarning[] = [];
    for (const w of [...(data.warnings ?? []), ...incoming]) {
      if (!w || typeof w.code !== "string" || typeof w.message !== "string") continue;
      const code = w.code.trim();
      const message = w.message.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
      if (!code || !message) continue;
      const itemId = typeof w.item_id === "string" && w.item_id.trim() ? w.item_id.trim() : undefined;
      const key = `${code}\0${itemId || ""}\0${message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(itemId ? { code, message, item_id: itemId } : { code, message });
      if (merged.length >= 12) break;
    }
    if (!merged.length) return;
    resultData.value = {
      ...data,
      warnings: merged,
    };
  };
  const setResolving = (id: string, pending: boolean) => {
    const next = new Set(resolvingItems.value);
    if (pending) next.add(id);
    else next.delete(id);
    resolvingItems.value = next;
  };
  return {
    resultVersion,
    resultData,
    toasts,
    showProgress,
    progressText,
    progressStatus,
    progressPercent,
    downloads,
    activeDownloads,
    setResult,
    clearResult,
    addToast,
    removeToast,
    setProgress,
    hideProgress,
    addDownload,
    updateDownload,
    removeDownload,
    cancelDownload,
    clearCompletedDownloads,
    replaceItem,
    mergeWarnings,
    resolvingItems,
    setResolving,
  };
});
