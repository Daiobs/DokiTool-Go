import { audioTrackRoleRank } from "../../core/media";
import { confirmedFormatMime, extensionsFor } from "../../downloads/file";
import type { WebExtEnqueuePayload } from "../../extension/protocol";
import type {
  Attachment,
  MediaItem,
  ReadyVariant,
  ToastType,
  YouTubeHelperState,
} from "../../types/media";
import { isValidGooglevideoPlaybackUrl } from "../../utils/youtube/helperValidation.js";
import { selectYouTubeMuxPair } from "../../utils/youtube/muxSelector.js";
import {
  readyItem,
  readyVariant,
  sourceUrl,
  type DownloadTarget,
} from "../../utils/mediaContract";
import { mediaExtension } from "../../utils/mediaDelivery";
import {
  createLocalizedMessage,
  formatDownloadMessage,
  formatDownloadText,
  formatSavePathLabel,
  type DownloadMessageKey,
  type LocalizedMessage,
  type SavePathKey,
} from "../../utils/downloadI18n";
import type { useVideoStore } from "../../stores/video";
import {
  filenameFor,
  freeze,
  inferredVideoFileExtension,
  type ItemSnapshot,
  type SourceContext,
} from "./helpers";

export function resolveYouTubeVideoExt(
  variant: ReadyVariant,
  rawUrl: string,
): string {
  const delivery = variant.delivery;
  const extension = mediaExtension(
    variant.metadata,
    delivery.kind === "mux" || delivery.kind === "pair" ? undefined : delivery,
  );
  const formatMime = confirmedFormatMime(variant.metadata);
  const suffixes = extensionsFor(formatMime || "");
  let resolvedExt =
    suffixes.length && !suffixes.includes(extension) ? suffixes[0] : extension;
  if (resolvedExt === "bin") {
    resolvedExt = inferredVideoFileExtension(rawUrl, "youtube", false) || "mp4";
  }
  return resolvedExt === "webm" ? "webm" : "mp4";
}

export function findBestYouTubeAudioCandidate(
  item: MediaItem,
  attachments: Attachment[],
  apiContext: { apiOrigin: string },
  preferredAudioVariant?: ReadyVariant,
): {
  variant: ReadyVariant;
  url: string;
  ext: "m4a" | "webm";
  sourceId?: string;
  attachmentId?: string;
} | null {
  const candidates: Array<{ variant: ReadyVariant; attachmentId?: string }> = [];
  if (preferredAudioVariant) {
    candidates.push({ variant: preferredAudioVariant });
  }
  if (readyItem(item)) {
    for (const v of item.variants) {
      if (readyVariant(v) && v.delivery.kind === "file") {
        candidates.push({ variant: v });
      }
    }
  }
  for (const att of attachments) {
    if (
      att?.resource?.role === "audio" &&
      att.resource.delivery.kind === "file"
    ) {
      candidates.push({
        attachmentId: att.id || undefined,
        variant: {
          id: att.id || `att-${att.resource.id || "audio"}`,
          state: "ready",
          label: att.title || "原声轨",
          metadata: att.resource.metadata,
          delivery: att.resource.delivery,
        },
      });
    }
  }
  const seen = new Set<string>();
  const scored: Array<{
    variant: ReadyVariant;
    url: string;
    ext: "m4a" | "webm";
    sourceId?: string;
    attachmentId?: string;
    isPreferred: boolean;
    roleRank: number;
    isM4a: boolean;
    bitrate: number;
    index: number;
  }> = [];
  for (const entry of candidates) {
    const cand = entry.variant;
    if (seen.has(cand.id) || cand.delivery.kind !== "file") continue;
    seen.add(cand.id);
    const meta = cand.metadata || {};
    const mime = String(meta.mime_type || "").toLowerCase();
    const rawExt = String(meta.extension || meta.container || "").toLowerCase();
    const isStandaloneAudio =
      meta.has_audio === true &&
      !meta.video_codec &&
      !meta.width &&
      !meta.height &&
      (mime.startsWith("audio/") ||
        rawExt === "m4a" ||
        rawExt === "webm" ||
        rawExt === "mp4");
    if (!isStandaloneAudio) continue;
    const src =
      cand.delivery.sources.find(
        (s) =>
          s.availability !== "unavailable" &&
          isValidGooglevideoPlaybackUrl(sourceUrl(s, apiContext)),
      ) ||
      cand.delivery.sources.find((s) =>
        isValidGooglevideoPlaybackUrl(sourceUrl(s, apiContext)),
      );
    if (!src) continue;
    const ext: "m4a" | "webm" =
      rawExt === "webm" || mime === "audio/webm" ? "webm" : "m4a";
    scored.push({
      variant: cand,
      url: sourceUrl(src, apiContext),
      ext,
      sourceId: src.id || undefined,
      attachmentId: entry.attachmentId,
      isPreferred: Boolean(preferredAudioVariant && cand.id === preferredAudioVariant.id),
      roleRank: audioTrackRoleRank(cand),
      isM4a: ext === "m4a",
      bitrate: Number(meta.audio_bitrate_bps || meta.bitrate_bps || 0),
      index: scored.length,
    });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => {
    if (a.isPreferred !== b.isPreferred) return a.isPreferred ? -1 : 1;
    if (a.roleRank !== b.roleRank) return b.roleRank - a.roleRank;
    if (a.isM4a !== b.isM4a) return a.isM4a ? -1 : 1;
    if (a.bitrate !== b.bitrate) return b.bitrate - a.bitrate;
    return a.index - b.index;
  });
  const best = scored[0];
  return {
    variant: best.variant,
    url: best.url,
    ext: best.ext,
    ...(best.sourceId ? { sourceId: best.sourceId } : {}),
    ...(best.attachmentId ? { attachmentId: best.attachmentId } : {}),
  };
}

export function createYouTubeDownloadController(deps: {
  videoStore: ReturnType<typeof useVideoStore>;
  showToast: (message: string, type?: ToastType, duration?: number) => unknown;
  getLocale?: () => string;
  apiContext: { apiOrigin: string };
  currentYouTubeHelper: () => YouTubeHelperState | undefined;
  sourceContexts: Map<number, SourceContext>;
  videoRetries: Map<number, (refresh?: boolean) => Promise<boolean>>;
  refreshable?: (snapshot: ItemSnapshot) => boolean;
  snapshotTarget: (snapshot: ItemSnapshot, item: MediaItem) => DownloadTarget;
  fileSelectionKey: (snapshot: ItemSnapshot) => string | undefined;
  selectionInFlight: (key: string | undefined, exceptId?: number) => boolean;
  selectionBusyNotice: () => void;
  downloadFile: (
    url: string,
    filename: string,
    downloadId: number,
    controller?: AbortController,
    startedAt?: number,
  ) => Promise<void>;
  runExtensionBridgeDownload?: (params: {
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
    enqueueOptions?: {
      separateOnly?: boolean;
      autoRefreshUsed?: boolean;
      requireSplitMux?: boolean;
    };
  }) => Promise<boolean>;
  onEnqueueReject?: (
    reason: "in_flight" | "extension_unavailable",
    snapshot?: ItemSnapshot,
  ) => void;
}) {
  const {
    videoStore,
    showToast,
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
  } = deps;
  const getLocale = () => deps.getLocale?.() ?? "zh-CN";
  const t = (
    key: DownloadMessageKey,
    params?: Record<string, string | number>,
  ) => formatDownloadText(key, getLocale(), params);

  async function runYouTubeSeparateTrackSave(params: {
    snapshot: ItemSnapshot;
    item: MediaItem;
    videoTarget: Extract<DownloadTarget, { kind: "file" }>;
    preferredAudioVariant?: ReadyVariant;
    primaryTaskId?: number;
    fallbackReason: string | null;
    fallbackMessage?: LocalizedMessage | null;
    startedAt: number;
    enqueueItem?: (
      snapshot: ItemSnapshot,
      retryId?: number,
      refresh?: boolean,
      options?: { separateOnly?: boolean },
    ) => Promise<boolean>;
  }): Promise<boolean> {
    const {
      snapshot,
      item,
      videoTarget,
      preferredAudioVariant,
      primaryTaskId,
      fallbackReason,
      fallbackMessage,
      startedAt,
      enqueueItem,
    } = params;
    const videoExt = resolveYouTubeVideoExt(
      videoTarget.variant,
      videoTarget.url,
    );
    const videoFilename = filenameFor(snapshot, videoExt, videoTarget.variant);
    const audioCand = findBestYouTubeAudioCandidate(
      item,
      snapshot.isExternal
        ? (snapshot.attachments ?? [])
        : (snapshot.attachments ?? videoStore.resultData?.attachments ?? []),
      apiContext,
      preferredAudioVariant,
    );
    let effectiveMessage: LocalizedMessage | null = fallbackMessage ?? null;
    let effectiveReason: string | null = fallbackReason;
    if (!audioCand) {
      if (fallbackReason) {
        effectiveMessage = createLocalizedMessage(
          "fallback_yt_no_audio_with_reason",
          { reason: fallbackReason },
        );
        effectiveReason = formatDownloadMessage(effectiveMessage, getLocale());
      } else {
        effectiveMessage = createLocalizedMessage("fallback_yt_no_audio");
        effectiveReason = formatDownloadMessage(effectiveMessage, getLocale());
      }
    }

    const videoTaskId =
      primaryTaskId ??
      videoStore.addDownload({
        filename: videoFilename,
        url: videoTarget.url,
        fallbackReason: effectiveReason,
        fallbackMessage: effectiveMessage,
        statusText: t("status_yt_preparing_video"),
        statusMessage: createLocalizedMessage("status_yt_preparing_video"),
      });
    const canRefresh = Boolean(enqueueItem && refreshable?.(snapshot));
    const videoController = new AbortController();
    videoStore.updateDownload(videoTaskId, {
      filename: videoFilename,
      url: videoTarget.url,
      fallbackReason: effectiveReason,
      fallbackMessage: effectiveMessage,
      abortController: videoController,
      error: null,
      errorMessage: null,
      refreshAvailable: canRefresh,
    });
    sourceContexts.set(videoTaskId, {
      routes: videoTarget.routes,
      selectedUrl: videoTarget.url,
      resultVersion: snapshot.version,
      itemId: item.id,
      variantId: videoTarget.variant.id,
      sources:
        videoTarget.variant.delivery.kind === "file"
          ? videoTarget.variant.delivery.sources
          : [],
      snapshot,
    });
    videoRetries.set(videoTaskId, async (forceRefresh = false) => {
      if (forceRefresh && enqueueItem) {
        return enqueueItem(snapshot, videoTaskId, true, { separateOnly: true });
      }
      await downloadFile(
        videoTarget.url,
        videoFilename,
        videoTaskId,
        new AbortController(),
        Date.now(),
      );
      return true;
    });
    const videoPromise = downloadFile(
      videoTarget.url,
      videoFilename,
      videoTaskId,
      videoController,
      startedAt,
    );

    if (!audioCand) {
      await videoPromise;
      return true;
    }

    const audioFilenameSnapshot = freeze({
      ...snapshot,
      item: { ...item, type: "audio" } as MediaItem,
    });
    const audioFilename = filenameFor(
      audioFilenameSnapshot,
      audioCand.ext,
      audioCand.variant,
    );
    const audioRefreshSnapshot = audioCand.attachmentId
      ? freeze({
          ...snapshot,
          isAttachment: true,
          attachmentId: audioCand.attachmentId,
          item: {
            id: item.id,
            type: "audio",
            title: audioCand.variant.label || item.title,
            variants: [
              {
                id: "resource",
                state: "ready",
                metadata: audioCand.variant.metadata,
                delivery: audioCand.variant.delivery,
              },
            ],
            default: null,
            default_unavailable_reason: "processing_required",
          } as MediaItem,
          choice: {
            variant_id: "resource",
            ...(audioCand.sourceId ? { source_id: audioCand.sourceId } : {}),
          },
          pinned: Boolean(audioCand.sourceId),
          selectionKey: JSON.stringify({
            variant_id: "resource",
            ...(audioCand.sourceId ? { source_id: audioCand.sourceId } : {}),
          }),
        })
      : freeze({
          ...snapshot,
          item,
          choice: {
            variant_id: audioCand.variant.id,
            ...(audioCand.sourceId ? { source_id: audioCand.sourceId } : {}),
          },
          pinned: Boolean(audioCand.sourceId),
          selectionKey: JSON.stringify({
            variant_id: audioCand.variant.id,
            ...(audioCand.sourceId ? { source_id: audioCand.sourceId } : {}),
          }),
        });
    const audioCanRefresh = Boolean(
      enqueueItem && refreshable?.(audioRefreshSnapshot),
    );
    const audioController = new AbortController();
    const audioTaskId = videoStore.addDownload({
      filename: audioFilename,
      url: audioCand.url,
      fallbackReason: effectiveReason,
      fallbackMessage: effectiveMessage,
      statusText: t("status_yt_preparing_audio"),
      statusMessage: createLocalizedMessage("status_yt_preparing_audio"),
      abortController: audioController,
      refreshAvailable: audioCanRefresh,
    });
    sourceContexts.set(audioTaskId, {
      routes: [audioCand.url],
      selectedUrl: audioCand.url,
      resultVersion: snapshot.version,
      itemId: item.id,
      variantId: audioCand.attachmentId ? "resource" : audioCand.variant.id,
      sources:
        audioCand.variant.delivery.kind === "file"
          ? audioCand.variant.delivery.sources
          : [],
      snapshot: audioRefreshSnapshot,
    });
    videoRetries.set(audioTaskId, async (forceRefresh = false) => {
      if (forceRefresh && enqueueItem && audioCanRefresh) {
        return enqueueItem(audioRefreshSnapshot, audioTaskId, true);
      }
      await downloadFile(
        audioCand.url,
        audioFilename,
        audioTaskId,
        new AbortController(),
        Date.now(),
      );
      return true;
    });
    const audioPromise = downloadFile(
      audioCand.url,
      audioFilename,
      audioTaskId,
      audioController,
      Date.now(),
    );
    await Promise.all([videoPromise, audioPromise]);
    return true;
  }

  function tryHandleYouTubeSplitEnqueue(params: {
    snapshot: ItemSnapshot;
    retryId?: number;
    refresh: boolean;
    separateOnly?: boolean;
    autoRefreshUsed?: boolean;
    enqueueOptions?: {
      separateOnly?: boolean;
      autoRefreshUsed?: boolean;
      requireSplitMux?: boolean;
      preferExtensionDirect?: boolean;
      extensionOnly?: boolean;
    };
    enqueueItem: (
      snapshot: ItemSnapshot,
      retryId?: number,
      refresh?: boolean,
      options?: { separateOnly?: boolean },
    ) => Promise<boolean>;
  }): Promise<boolean> | null {
    const { snapshot, retryId, refresh, separateOnly } = params;
    const ytHelper = snapshot.isExternal
      ? snapshot.youtubeHelper
      : (snapshot.youtubeHelper ?? currentYouTubeHelper());
    if (!ytHelper) return null;
    if (ytHelper.status !== "ready") {
      deps.onEnqueueReject?.("extension_unavailable", snapshot);
      if (params.enqueueOptions?.extensionOnly) {
        return Promise.resolve(false);
      }
      showToast(
        ytHelper.message || t("toast_install_ext_first"),
        "warning",
        5000,
      );
      return Promise.resolve(false);
    }
    if (
      ytHelper?.status !== "ready" ||
      refresh ||
      snapshot.item.type !== "video"
    ) {
      return null;
    }

    const syncTarget = snapshotTarget(snapshot, snapshot.item);
    if (
      syncTarget.kind !== "file" ||
      syncTarget.variant.metadata?.has_audio !== false
    ) {
      return null;
    }

    const selectedKey = fileSelectionKey(snapshot);
    if (selectionInFlight(selectedKey, retryId)) {
      deps.onEnqueueReject?.("in_flight", snapshot);
      selectionBusyNotice();
      return Promise.resolve(false);
    }
    const pair = selectYouTubeMuxPair(
      syncTarget.variant,
      readyItem(snapshot.item) ? snapshot.item.variants : [],
      snapshot.isExternal
        ? (snapshot.attachments ?? [])
        : (snapshot.attachments ?? videoStore.resultData?.attachments ?? []),
    );
    if (separateOnly) {
      return runYouTubeSeparateTrackSave({
        snapshot,
        item: snapshot.item,
        videoTarget: syncTarget,
        preferredAudioVariant: pair.ok ? pair.audioVariant : undefined,
        primaryTaskId: retryId,
        fallbackReason: null,
        fallbackMessage: null,
        startedAt: Date.now(),
        enqueueItem: params.enqueueItem,
      });
    }
    if (!pair.ok) {
      if (params.enqueueOptions?.extensionOnly) {
        return Promise.resolve(false);
      }
      const fallbackMessage = createLocalizedMessage(
        "toast_yt_separate_fallback",
        { reason: pair.reason },
      );
      const fallbackReason = formatDownloadMessage(
        fallbackMessage,
        getLocale(),
      );
      showToast(fallbackReason, "warning", 6000);
      return runYouTubeSeparateTrackSave({
        snapshot,
        item: snapshot.item,
        videoTarget: syncTarget,
        preferredAudioVariant: undefined,
        primaryTaskId: retryId,
        fallbackReason,
        fallbackMessage,
        startedAt: Date.now(),
        enqueueItem: params.enqueueItem,
      });
    }

    const mergedFilename = filenameFor(
      snapshot,
      pair.outputExtension,
      syncTarget.variant,
    );
    const estTotal =
      syncTarget.source.size_bytes && pair.audioSource.size_bytes
        ? syncTarget.source.size_bytes + pair.audioSource.size_bytes
        : 0;

    if (deps.runExtensionBridgeDownload) {
      return deps.runExtensionBridgeDownload({
        snapshot,
        retryId,
        filename: mergedFilename,
        payload: {
          kind: "youtube_mux",
          platform: snapshot.platform || "media",
          title: snapshot.title || snapshot.item.title || mergedFilename,
          filename: mergedFilename,
          youtubeMux: {
            videoUrl: syncTarget.url,
            audioUrl: sourceUrl(pair.audioSource, apiContext),
            ...(syncTarget.source.size_bytes
              ? { videoSize: syncTarget.source.size_bytes }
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
          selectedKey ||
          JSON.stringify([
            snapshot.version,
            snapshot.item.id,
            syncTarget.variant.id,
            "ext-yt-mux",
          ]),
        autoRefreshUsed: Boolean(refresh || params.autoRefreshUsed),
        enqueueOptions: params.enqueueOptions,
      });
    }

    showToast(t("toast_install_ext_mux"), "warning", 5000);
    return Promise.resolve(false);
  }

  return {
    runYouTubeSeparateTrackSave,
    tryHandleYouTubeSplitEnqueue,
  };
}
