import { confirmedFormatMime, extensionsFor } from "../../downloads/file";
import {
  canAttemptSignedDirectAttachment,
  inferDirectVideoExtension,
  isCorsBlockedDirectUrl,
  isExtensionlessDirectMp4Url,
  resolveAdaptiveQualityFilenameTag,
  resolvePreferredMediaTitle,
} from "../../core/media";
import type {
  Attachment,
  DownloadTask,
  MediaItem,
  MediaSelection,
  Resource,
  Source,
  ToastType,
  UnifiedMedia,
  YouTubeHelperState,
} from "../../types/media";
import { buildMediaFilename } from "../../utils/videoFilename";
import { linkAbortSignals } from "../../downloads/buffered";
import { withRateLimitRetry } from "../useVideoParser";
import {
  getDownloadTarget,
  readyItem,
  readyVariant,
  type DownloadTarget,
} from "../../utils/mediaContract";
import { mediaExtension } from "../../utils/mediaDelivery";
import type { TbvideoItem } from "../../services/tbvideo";
import type { DownloadSnapshot } from "../../downloads/types";
import type { useVideoStore } from "../../stores/video";
import type { VideoSelection } from "../useVideoSelection";
import {
  createLocalizedMessage,
  formatDownloadText,
  formatSavePathLabel,
  type DownloadMessageKey,
  type LocalizedMessage,
  type SavePathKey,
} from "../../utils/downloadI18n";

export const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;

export interface UseMediaDownloadOptions {
  videoStore: ReturnType<typeof useVideoStore>;
  showToast: (message: string, type?: ToastType, duration?: number) => unknown;
  selection: VideoSelection;
  locale?: { readonly value: string };
  onRetryingFailedChange?: (retrying: boolean) => void;
  onCancellingAllChange?: (cancelling: boolean) => void;
  onMobileBlobActionsChange?: (
    actions: Record<number, { canShare: boolean }>,
  ) => void;
  onRequireExtension?: () => unknown;
  resolveItem: (
    item: MediaItem,
    signal?: AbortSignal,
    options?: {
      onRateLimitWait?: (seconds: number) => void;
      refreshUrl?: string;
      attachmentId?: string;
      onRefreshedMedia?: (media: UnifiedMedia) => void;
    },
  ) => Promise<MediaItem>;
}

export interface SourceContext {
  routes: string[];
  resultVersion: number;
  selectedUrl: string;
  itemId?: string;
  itemType?: MediaItem["type"];
  variantId?: string;
  sources?: Source[];
  formatMime?: string;
  smallRouteFailover?: boolean;
  tbvideo?: { item: TbvideoItem; candidate: string };
  selectionKey?: string;
  snapshot?: ItemSnapshot;
  autoRefreshUsed?: boolean;
  enqueueOptions?: {
    separateOnly?: boolean;
    autoRefreshUsed?: boolean;
    requireSplitMux?: boolean;
  };
}

export interface ItemSnapshot {
  item: MediaItem;
  choice: MediaSelection | null;
  pinned?: boolean;
  title?: string;
  description?: string;
  author?: string;
  contentId?: string;
  total: number;
  version: number;
  selectionKey: string;
  platform?: string;
  refreshUrl?: string;
  hasClientHelper?: boolean;
  isExternal?: boolean;
  youtubeHelper?: YouTubeHelperState;
  attachments?: Attachment[];
  isAttachment?: boolean;
  attachmentId?: string;
  resource?: {
    id: string;
    role: Resource["role"];
    source_id?: string;
  };
}

export type ArchiveEntry = {
  filename: string;
  data: Blob | Uint8Array<ArrayBuffer>;
};
export type SegmentArchiveModule = typeof import("../../utils/segmentDownload");
export type ArchiveBuilder = (
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
  setStatus: (
    statusText: string,
    status?: "preparing" | "downloading",
    statusMessage?: LocalizedMessage,
  ) => void,
  segmentMod: SegmentArchiveModule,
) => Promise<ArchiveEntry[]>;

export type StreamingLoader = () => Promise<
  typeof import("../../downloads/streaming")
>;

export const deliveryStatusMessageKey: Record<
  DownloadSnapshot["status"],
  DownloadMessageKey
> = {
  queued: "status_queued",
  preparing: "status_preparing",
  downloading: "status_downloading",
  completed: "status_completed_browser_confirm",
  failed: "status_failed",
  cancelled: "status_cancelled",
  "handed-off": "status_handed_off",
  interrupted: "status_interrupted",
  manual: "status_manual",
};

export const deliveryStatusText: Record<DownloadSnapshot["status"], string> = {
  queued: "排队中...",
  preparing: "准备下载...",
  downloading: "下载中...",
  completed: "传输完成，请在浏览器确认保存",
  failed: "下载失败",
  cancelled: "已取消",
  "handed-off": "已交给浏览器",
  interrupted: "下载连接已中断",
  manual: "打开源链接",
};

export function formatDeliveryStatusText(
  status: DownloadSnapshot["status"],
  locale?: string,
): string {
  return formatDownloadText(deliveryStatusMessageKey[status], locale);
}

export function triggerBrowserDownload(
  url: string,
  filename: string,
  newTab = false,
): boolean {
  const isolate = newTab || !url.startsWith("blob:");
  if (isolate) {
    const activation =
      typeof navigator !== "undefined" ? navigator.userActivation : undefined;
    if (activation && !activation.isActive) {
      return false;
    }
    if (
      typeof window !== "undefined" &&
      "open" in window &&
      typeof window.open !== "function"
    ) {
      return false;
    }
  }
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  // 无 Referer 直连，降低 CDN 防盗链拒绝概率
  anchor.referrerPolicy = "no-referrer";
  if (isolate) {
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
  }
  let clickEvent: Event | undefined;
  let threw = false;
  const onClick = (event: Event) => {
    clickEvent = event;
  };
  anchor.addEventListener?.("click", onClick);
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } catch {
    threw = true;
  } finally {
    anchor.removeEventListener?.("click", onClick);
    anchor.remove();
  }
  return !threw && !clickEvent?.defaultPrevented;
}

export function isToutiaovodVideoUrl(rawUrl: string): boolean {
  return isExtensionlessDirectMp4Url(rawUrl);
}

export function inferredVideoFileExtension(
  rawUrl: string,
  _platform?: string,
  hasTbvideo = false,
): string | undefined {
  return inferDirectVideoExtension(rawUrl, hasTbvideo);
}

export function isCorsBlockedDirectCdn(rawUrl: string): boolean {
  return isCorsBlockedDirectUrl(rawUrl);
}

const IMAGE_FILE_EXTENSION_RE =
  /\.(?:jpe?g|png|webp|gif|avif|heic|heif)$/i;

export function isImageDownloadTarget(
  rawUrl: string,
  filename?: string,
  itemType?: MediaItem["type"],
): boolean {
  if (itemType === "image") return true;
  if (itemType && itemType !== "live_photo") return false;
  if (typeof filename === "string" && IMAGE_FILE_EXTENSION_RE.test(filename.trim())) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    return IMAGE_FILE_EXTENSION_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

// URL parameters only indicate that a direct attachment attempt can be made;
// they never prove that the actual upstream HTTP response is a verified attachment.
export function canAttemptDirectAttachment(rawUrl: string): boolean {
  return canAttemptSignedDirectAttachment(rawUrl);
}

export function resolveYouTubeSavePathKey(mode?: string): SavePathKey | undefined {
  switch (mode) {
    case "opfs":
      return "opfs";
    case "stream_picker":
      return "stream_picker";
    case "memory_buffer":
      return "memory_buffer";
    case "gm_download":
      return "gm_download";
    case "browser_native":
      return "browser_native";
    default:
      return undefined;
  }
}

export function formatYouTubeSavePathLabel(
  mode?: string,
  locale?: string,
): string | undefined {
  const key = resolveYouTubeSavePathKey(mode);
  return key ? formatSavePathLabel(key, locale) : undefined;
}

export const freeze = <T>(value: T): T => JSON.parse(JSON.stringify(value));

export const comparableUrl = (url: string): string => {
  try {
    return new URL(
      url,
      typeof location === "undefined"
        ? "https://dokitool.invalid/"
        : location.href,
    ).href;
  } catch {
    return url;
  }
};

export const clearableUnknown = (task: DownloadTask): boolean =>
  task.transport === "browser_streaming" &&
  task.observation === "unknown" &&
  task.ownerGone === true &&
  task.recoveryExpired === true;

export const clearable = (task: DownloadTask): boolean =>
  clearableUnknown(task) ||
  (!task.observation &&
    [
      "completed",
      "cancelled",
      "failed",
      "handed-off",
      "interrupted",
      "manual",
    ].includes(task.status));

export const checkAbort = (signal: AbortSignal): void => {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
};

/** Settle immediately on cancellation even if a resolver ignores its signal. */
export function abortable<T>(
  request: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return request;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal.aborted) {
      void request.catch(() => {});
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) onAbort();
        else resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createTransferMonitor(
  videoStore: ReturnType<typeof useVideoStore>,
  taskFor: (id: number) => DownloadTask | undefined,
  ownsTask: (id: number, controller: AbortController) => boolean,
  getLocale: () => string = () => "zh-CN",
) {
  return function monitorTransfer(
    id: number,
    controller: AbortController,
    startedAt = Date.now(),
    bytes = true,
  ) {
    let received = 0;
    let sampleBytes = 0;
    let sampleTime = startedAt;
    let lastReceivedAt = startedAt;
    let stopped = false;
    const publish = (finished = false) => {
      if (!ownsTask(id, controller)) return;
      const now = Date.now();
      const elapsed = Math.max(0, (now - startedAt) / 1000);
      const sampleElapsed = Math.max(0.001, (now - sampleTime) / 1000);
      const task = taskFor(id);
      const waitingKey = received
        ? "status_waiting_data"
        : "status_waiting_server";
      const isIdleDownload =
        !finished &&
        bytes &&
        task?.status === "downloading" &&
        now - lastReceivedAt >= 3000;
      const segKey = task?.statusMessage?.key;
      const isSegmentRecovering =
        task?.progressKind === "segments" &&
        (segKey === "status_segments_retrying" ||
          segKey === "status_segments_switching_route");
      const segWaitParams =
        task?.progressKind === "segments" &&
        (segKey === "status_segments_progress" ||
          segKey === "status_segments_waiting") &&
        task.statusMessage?.params
          ? task.statusMessage.params
          : null;
      const idleStatusPatch =
        !isIdleDownload || isSegmentRecovering
          ? {}
          : segWaitParams
            ? {
                statusText: formatDownloadText(
                  "status_segments_waiting",
                  getLocale(),
                  segWaitParams,
                ),
                statusMessage: createLocalizedMessage(
                  "status_segments_waiting",
                  segWaitParams,
                ),
              }
            : {
                statusText: formatDownloadText(waitingKey, getLocale()),
                statusMessage: createLocalizedMessage(waitingKey),
              };
      videoStore.updateDownload(id, {
        elapsed,
        speed:
          bytes && !finished ? (received - sampleBytes) / sampleElapsed : 0,
        ...(bytes
          ? {
              transferred: received,
              averageSpeed: received / Math.max(elapsed, 0.001),
            }
          : {}),
        ...idleStatusPatch,
      });
      sampleBytes = received;
      sampleTime = now;
    };
    const timer = setInterval(publish, 500);
    return {
      receive(count: number) {
        received += count;
        lastReceivedAt = Date.now();
      },
      finish() {
        if (!stopped) {
          stopped = true;
          clearInterval(timer);
          publish(true);
        }
      },
    };
  };
}

export function resolveAdaptiveTrackSuffix(
  snapshot: ItemSnapshot,
  variant?: {
    label?: string;
    metadata?: {
      mime_type?: string;
      width?: number;
      height?: number;
      has_audio?: boolean;
      video_codec?: string;
    };
  },
  ext?: string,
): string | undefined {
  return resolveAdaptiveQualityFilenameTag({
    enabled: Boolean(
      snapshot.hasClientHelper || variant?.metadata?.has_audio === false,
    ),
    itemType: snapshot.item.type,
    extension: ext,
    variant,
  });
}

export const filenameFor = (
  snapshot: ItemSnapshot,
  extension: string,
  variant?: {
    label?: string;
    metadata?: {
      mime_type?: string;
      width?: number;
      height?: number;
      has_audio?: boolean;
      video_codec?: string;
    };
  },
): string => {
  const platformFallback =
    snapshot.platform && snapshot.contentId
      ? `${snapshot.platform}_${snapshot.contentId}`
      : "";
  const isSingleItem = snapshot.total <= 1;
  const rawTitle = resolvePreferredMediaTitle({
    isSingleItem,
    itemCount: snapshot.total,
    isAttachment: snapshot.isAttachment,
    isStandaloneAudioItem: Boolean(
      snapshot.hasClientHelper && snapshot.item.type === "audio",
    ),
    workTitle: snapshot.title,
    workDescription: snapshot.description,
    itemTitle: snapshot.item.title,
    authorName: snapshot.author,
    fallback: platformFallback,
  });

  return buildMediaFilename({
    title: rawTitle,
    index: isSingleItem ? undefined : snapshot.item.index,
    total: snapshot.total,
    suffix: resolveAdaptiveTrackSuffix(snapshot, variant, extension),
    fallback: platformFallback || snapshot.item.id,
    extension,
  });
};

export function resolveFinalMediaExtension(
  target: Extract<DownloadTarget, { variant: unknown }>,
  item: MediaItem,
  platform?: string,
): { resolvedExt: string; formatMime?: string } {
  const delivery = target.variant.delivery;
  const extension = mediaExtension(
    target.variant.metadata,
    delivery.kind === "mux" || delivery.kind === "pair" ? undefined : delivery,
  );
  const formatMime =
    target.kind === "file"
      ? confirmedFormatMime(target.variant.metadata)
      : undefined;
  const suffixes = extensionsFor(formatMime || "");
  let resolvedExt =
    suffixes.length && !suffixes.includes(extension) ? suffixes[0] : extension;
  if (
    resolvedExt === "bin" &&
    target.kind === "file" &&
    item.type === "video"
  ) {
    resolvedExt =
      inferredVideoFileExtension(
        target.url,
        platform,
        Boolean(item.tbvideo?.vid),
      ) || resolvedExt;
  }
  return { resolvedExt, formatMime };
}

export function createSnapshotHelpers(deps: {
  videoStore: ReturnType<typeof useVideoStore>;
  selection: VideoSelection;
  resolveItem: UseMediaDownloadOptions["resolveItem"];
  apiContext: { apiOrigin: string };
  getLocale?: () => string;
}) {
  const { videoStore, selection, resolveItem, apiContext } = deps;
  const t = (key: DownloadMessageKey, params?: Record<string, string | number>) =>
    formatDownloadText(key, deps.getLocale?.() ?? "zh-CN", params);

  const snapshotItem = (
    item: MediaItem,
    choice = selection.selectionFor(item.id),
  ): ItemSnapshot => {
    let pinnedChoice =
      choice ||
      (item.default
        ? {
            variant_id: item.default.variant_id,
            source_id: item.default.source_id,
          }
        : null);
    if (pinnedChoice && !pinnedChoice.source_id && readyItem(item)) {
      const variant = item.variants.find(
        (candidate) => candidate.id === pinnedChoice!.variant_id,
      );
      if (readyVariant(variant) && variant.delivery.kind === "file") {
        const sources = variant.delivery.sources;
        if ((choice || sources.length === 1) && sources[0]?.id) {
          pinnedChoice = { ...pinnedChoice, source_id: sources[0].id };
        }
      }
    }
    const hasClientHelper = Boolean(
      (videoStore.resultData?.extra as Record<string, unknown> | undefined)
        ?.youtube_helper,
    );
    const refreshUrl =
      videoStore.resultData?.refresh_url?.trim() ||
      (hasClientHelper ? videoStore.resultData?.source_url?.trim() : "") ||
      undefined;
    return freeze({
      item,
      choice: pinnedChoice,
      pinned: Boolean(choice?.source_id),
      selectionKey: JSON.stringify(choice),
      title: videoStore.resultData?.title,
      description: videoStore.resultData?.description,
      author: videoStore.resultData?.author?.name,
      contentId: videoStore.resultData?.content_id,
      total: videoStore.resultData?.items?.length ?? 1,
      platform: videoStore.resultData?.platform,
      ...(refreshUrl ? { refreshUrl } : {}),
      hasClientHelper,
      version: videoStore.resultVersion,
    });
  };

  function refreshable(snapshot: ItemSnapshot): boolean {
    if (
      !readyItem(snapshot.item) ||
      !(snapshot.item.resolve_url || snapshot.refreshUrl)
    )
      return false;
    const variantId =
      snapshot.choice?.variant_id || snapshot.item.default?.variant_id;
    const variant = variantId
      ? snapshot.item.variants.find((candidate) => candidate.id === variantId)
      : undefined;
    if (!readyVariant(variant)) return false;
    if (snapshot.resource) {
      return (
        variant.delivery.kind === "pair" &&
        variant.delivery.resources.some(
          (res) =>
            res.id === snapshot.resource!.id &&
            res.role === snapshot.resource!.role,
        )
      );
    }
    if (snapshot.isAttachment) {
      return Boolean(
        snapshot.attachmentId &&
          snapshot.refreshUrl &&
          variant.delivery.kind === "file" &&
          variant.delivery.sources.length > 0,
      );
    }
    if (
      variant.delivery.kind === "mux" ||
      variant.delivery.kind === "pair" ||
      variant.delivery.kind === "hls" ||
      variant.delivery.kind === "segments"
    ) {
      return true;
    }
    if (variant.delivery.kind !== "file" || !snapshot.choice?.source_id) {
      return false;
    }
    return variant.delivery.sources.some(
      (source) => source.id === snapshot.choice!.source_id,
    );
  }

  function fileSelectionKey(snapshot: ItemSnapshot): string | undefined {
    if (
      snapshot.resource ||
      !readyItem(snapshot.item) ||
      !snapshot.choice?.source_id
    )
      return;
    const variants = snapshot.item.variants.filter(
      (candidate) => candidate.id === snapshot.choice!.variant_id,
    );
    if (variants.length !== 1 || !readyVariant(variants[0])) return;
    const delivery = variants[0].delivery;
    if (
      delivery.kind !== "file" ||
      delivery.sources.filter(
        (source) => source.id === snapshot.choice!.source_id,
      ).length !== 1
    )
      return;
    return JSON.stringify([
      snapshot.version,
      snapshot.item.id,
      snapshot.item.type,
      snapshot.choice.variant_id,
      snapshot.choice.source_id,
    ]);
  }

  function snapshotTarget(
    snapshot: ItemSnapshot,
    item: MediaItem,
  ): DownloadTarget {
    if (!snapshot.resource || !readyItem(item))
      return getDownloadTarget(item, snapshot.choice, apiContext);
    const variant = item.variants.find(
      (candidate) => candidate.id === snapshot.choice?.variant_id,
    );
    if (!readyVariant(variant))
      return getDownloadTarget(item, snapshot.choice, apiContext);
    if (variant.delivery.kind !== "pair")
      return {
        kind: "invalid",
        message: t("err_pair_missing_resources"),
      };
    const resource = variant.delivery.resources.find(
      (candidate) =>
        candidate.id === snapshot.resource!.id &&
        candidate.role === snapshot.resource!.role,
    );
    if (!resource)
      return { kind: "invalid", message: t("err_pair_resource_not_found") };
    return getDownloadTarget(
      {
        id: item.id,
        type: resource.role === "image" ? "image" : "video",
        variants: [
          {
            id: variant.id,
            metadata: resource.metadata,
            delivery: resource.delivery,
          },
        ],
        default: null,
        default_unavailable_reason: "processing_required",
      },
      { variant_id: variant.id, source_id: snapshot.resource.source_id },
      apiContext,
    );
  }

  function preparedSnapshot(
    snapshot: ItemSnapshot,
    item: MediaItem,
    target: Extract<DownloadTarget, { variant: unknown }>,
  ): ItemSnapshot {
    const source =
      target.kind === "file" && target.source.id
        ? { source_id: target.source.id }
        : {};
    return freeze({
      ...snapshot,
      item,
      choice: {
        variant_id: target.variant.id,
        ...(!snapshot.resource ? source : {}),
      },
      ...(snapshot.resource
        ? { resource: { ...snapshot.resource, ...source } }
        : {}),
    });
  }

  async function refreshSnapshotItem(
    snapshot: ItemSnapshot,
    signal: AbortSignal,
    onRateLimitWait?: (seconds: number) => void,
    onRefreshedMedia?: (media: UnifiedMedia) => void,
  ): Promise<MediaItem> {
    checkAbort(signal);
    const deadline = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const resetDeadline = () => {
      clearTimeout(timeout);
      timeout = setTimeout(
        () => deadline.abort(new Error(t("err_refresh_timeout"))),
        30000,
      );
    };
    resetDeadline();
    const linked = linkAbortSignals([signal, deadline.signal]);
    const combined = linked.signal;
    const notifyWait = (seconds: number) => {
      resetDeadline();
      onRateLimitWait?.(seconds);
    };
    try {
      const item = await abortable(
        withRateLimitRetry(
          () =>
            resolveItem(snapshot.item, combined, {
              onRateLimitWait: notifyWait,
              ...(snapshot.refreshUrl
                ? { refreshUrl: snapshot.refreshUrl }
                : {}),
              ...(snapshot.isAttachment && snapshot.attachmentId
                ? { attachmentId: snapshot.attachmentId }
                : {}),
              ...(onRefreshedMedia ? { onRefreshedMedia } : {}),
            }),
          combined,
          notifyWait,
        ),
        combined,
      );
      checkAbort(signal);
      if (item.id !== snapshot.item.id || item.type !== snapshot.item.type)
        throw new Error(t("err_refresh_work_mismatch"));
      return item;
    } catch (error) {
      if (deadline.signal.aborted && !signal.aborted)
        throw deadline.signal.reason;
      throw error;
    } finally {
      clearTimeout(timeout);
      linked.dispose();
    }
  }

  function expectedRefreshTargetKind(
    snapshot: ItemSnapshot,
  ): "file" | "hls" | "segments" | "pair" | null {
    if (!readyItem(snapshot.item)) return null;
    const variantId =
      snapshot.choice?.variant_id || snapshot.item.default?.variant_id;
    const variant = variantId
      ? snapshot.item.variants.find((candidate) => candidate.id === variantId)
      : undefined;
    if (!readyVariant(variant)) return null;
    if (snapshot.resource) {
      if (variant.delivery.kind !== "pair") return null;
      const resource = variant.delivery.resources.find(
        (candidate) =>
          candidate.id === snapshot.resource!.id &&
          candidate.role === snapshot.resource!.role,
      );
      if (!resource) return null;
      const kind = resource.delivery.kind;
      return kind === "file" || kind === "hls" || kind === "segments"
        ? kind
        : null;
    }
    const kind = variant.delivery.kind;
    return kind === "file" ||
      kind === "hls" ||
      kind === "segments" ||
      kind === "pair"
      ? kind
      : null;
  }

  async function resolvedTarget(
    snapshot: ItemSnapshot,
    signal: AbortSignal,
    refresh = false,
    onRateLimitWait?: (seconds: number) => void,
    onRefreshedMedia?: (media: UnifiedMedia) => void,
  ) {
    checkAbort(signal);
    let item = snapshot.item;
    let target = snapshotTarget(snapshot, item);
    const initialKind = target.kind;
    if (
      refresh ||
      initialKind === "needs_resolve" ||
      initialKind === "needs_refresh"
    ) {
      if (refresh && !refreshable(snapshot))
        throw new Error(t("err_refresh_missing_entry"));
      const expectedKind = expectedRefreshTargetKind(snapshot);
      item = await refreshSnapshotItem(
        snapshot,
        signal,
        onRateLimitWait,
        onRefreshedMedia,
      );
      target = snapshotTarget(snapshot, item);
      const enforceDeclaredKind =
        refresh || (initialKind === "needs_refresh" && expectedKind !== null);
      if (enforceDeclaredKind && "variant" in target) {
        if (!expectedKind || target.kind !== expectedKind) {
          throw new Error(
            expectedKind === "file"
              ? t("err_refresh_not_complete_file")
              : t("err_refresh_work_mismatch"),
          );
        }
      }
    }
    if (!("variant" in target)) throw new Error(target.message);
    return { item, target };
  }

  const snapshotFromMedia = (
    media: UnifiedMedia,
    item: MediaItem,
    choice: MediaSelection | null = null,
    version = Date.now(),
  ): ItemSnapshot => {
    let pinnedChoice =
      choice ||
      (item.default
        ? {
            variant_id: item.default.variant_id,
            source_id: item.default.source_id,
          }
        : null);
    if (pinnedChoice && !pinnedChoice.source_id && readyItem(item)) {
      const variant = item.variants.find(
        (candidate) => candidate.id === pinnedChoice!.variant_id,
      );
      if (readyVariant(variant) && variant.delivery.kind === "file") {
        const sources = variant.delivery.sources;
        if ((choice || sources.length === 1) && sources[0]?.id) {
          pinnedChoice = { ...pinnedChoice, source_id: sources[0].id };
        }
      }
    }
    const ytHelper = (media.extra as Record<string, unknown> | undefined)
      ?.youtube_helper as YouTubeHelperState | undefined;
    const hasClientHelper = Boolean(ytHelper);
    const refreshUrl =
      media.refresh_url?.trim() ||
      (hasClientHelper ? media.source_url?.trim() : "") ||
      undefined;
    return freeze({
      item,
      choice: pinnedChoice,
      pinned: Boolean(choice?.source_id),
      selectionKey: JSON.stringify([version, item.id, pinnedChoice]),
      title: media.title,
      description: media.description,
      author: media.author?.name,
      contentId: media.content_id,
      total: media.items?.length ?? 1,
      platform: media.platform,
      ...(refreshUrl ? { refreshUrl } : {}),
      hasClientHelper,
      isExternal: true,
      ...(ytHelper ? { youtubeHelper: ytHelper } : {}),
      ...(media.attachments?.length ? { attachments: media.attachments } : {}),
      version,
    });
  };

  return {
    snapshotItem,
    snapshotFromMedia,
    refreshable,
    fileSelectionKey,
    snapshotTarget,
    preparedSnapshot,
    refreshSnapshotItem,
    resolvedTarget,
  };
}
