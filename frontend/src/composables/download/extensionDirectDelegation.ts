import type { MediaItem, UnifiedMedia } from "../../types/media";
import {
  availableSources,
  readyItem,
  sourceRoutes,
  sourceUrl,
  type DownloadTarget,
} from "../../utils/mediaContract";
import {
  buildDirectFileRoutesWithTbvideo,
  filterWhitelistedExtensionRoutes,
  inspectDirectFileExtensionTraits,
  resolveWhitelistedExtensionHlsRoutes,
  resolveWhitelistedExtensionSplitMuxSpec,
} from "../../core/media";
import { resolveExecutionPlan } from "../../core/media/executionPlanner";
import {
  checkAbort,
  comparableUrl,
  filenameFor,
  resolveFinalMediaExtension,
  type ItemSnapshot,
  type SourceContext,
} from "./helpers";
import {
  buildHlsWebBridgePayload,
  hasExternalExtensionRuntime,
  type BridgeEnqueueItemOptions,
  type RunExtensionBridgeDownloadParams,
} from "./extensionBridgeRunner";
import {
  createLocalizedMessage,
  formatSavePathLabel,
  type DownloadMessageKey,
} from "../../utils/downloadI18n";
import type { ExtensionBridgeState } from "../../services/extensionBridge";
import type { RouteProbeObservation } from "../../downloads/routeProbe";
import type { useVideoStore } from "../../stores/video";

export type ResolvedDownloadTarget = Extract<
  DownloadTarget,
  { kind: "file" | "hls" | "segments" | "pair" }
>;

export interface ExtensionDirectDelegationDeps {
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
  ) => unknown;
  onRequireExtension?: () => unknown;
  ownsTask: (id: number, controller: AbortController) => boolean;
  refreshable: (snapshot: ItemSnapshot) => boolean;
  preparedSnapshot: (
    snapshot: ItemSnapshot,
    item: MediaItem,
    target: ResolvedDownloadTarget,
  ) => ItemSnapshot;
  deliveryTasks: Map<string, number>;
  archiveRetries: Map<number, () => Promise<void>>;
  videoRetries: Map<number, (refresh?: boolean) => Promise<boolean>>;
  fileTaskSelections: Map<number, string>;
  sourceContexts: Map<number, SourceContext>;
  enqueueItem: (
    snapshot: ItemSnapshot,
    retryId?: number,
    refresh?: boolean,
    options?: BridgeEnqueueItemOptions,
  ) => Promise<boolean>;
  loadExtensionBridge: () => Promise<
    typeof import("../../services/extensionBridge")
  >;
  pingExtensionForDownload: (
    bridge: typeof import("../../services/extensionBridge"),
  ) => Promise<ExtensionBridgeState>;
  runExtensionBridgeDownload: (
    params: RunExtensionBridgeDownloadParams,
  ) => Promise<boolean>;
  tryDelegateOptionalExtensionBridge: (params: {
    downloadId: number;
    controller: AbortController;
    runParams: Omit<
      RunExtensionBridgeDownloadParams,
      "retryId" | "controller" | "onBridgeUnavailable"
    >;
  }) => Promise<{ delegated: boolean; accepted: boolean }>;
  onEnqueueReject?: (
    reason: "in_flight" | "extension_unavailable",
    snapshot?: ItemSnapshot,
  ) => void;
}

export type DelegationOutcome =
  | { handled: false }
  | { handled: true; accepted: boolean };

export function createExtensionDirectDelegation(
  deps: ExtensionDirectDelegationDeps,
) {
  const {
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
    onEnqueueReject,
  } = deps;

  async function tryDelegateSwFallbackExtensionDirect(params: {
    downloadId: number;
    deliveryId: string;
    filename: string;
    routes: string[];
    context: SourceContext | undefined;
    controller: AbortController;
  }): Promise<{ delegated: boolean; accepted: boolean }> {
    const { downloadId, deliveryId, filename, routes, context, controller } =
      params;
    if (!hasExternalExtensionRuntime()) {
      return { delegated: false, accepted: false };
    }
    const fallbackCandidates = context?.tbvideo?.candidate
      ? [...routes, context.tbvideo.candidate]
      : routes;
    const whitelistedRoutes = filterWhitelistedExtensionRoutes(
      fallbackCandidates,
      apiContext,
    );
    if (whitelistedRoutes.length === 0) {
      return { delegated: false, accepted: false };
    }
    const bridge = await loadExtensionBridge();
    checkAbort(controller.signal);
    if (!ownsTask(downloadId, controller)) {
      return { delegated: false, accepted: false };
    }
    const extState = await pingExtensionForDownload(bridge);
    checkAbort(controller.signal);
    if (!ownsTask(downloadId, controller)) {
      return { delegated: false, accepted: false };
    }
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
    if (plan.channel !== "extension_direct") {
      return { delegated: false, accepted: false };
    }
    const matchedSource = (context?.sources ?? []).find(
      (s) =>
        comparableUrl(sourceUrl(s, apiContext)) ===
        comparableUrl(whitelistedRoutes[0]),
    );
    const knownSize = matchedSource?.size_bytes || 0;
    const selectionKey =
      fileTaskSelections.get(downloadId) ||
      JSON.stringify([
        context?.snapshot?.version ?? videoStore.resultVersion,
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
          platform:
            context?.snapshot?.platform ||
            (context?.snapshot?.isExternal
              ? "media"
              : videoStore.resultData?.platform || "media"),
          title:
            context?.snapshot?.title ||
            (context?.snapshot?.isExternal
              ? filename
              : videoStore.resultData?.title || filename),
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
      return { delegated: false, accepted: false };
    }
    return { delegated: true, accepted: extSwRes.accepted };
  }

  async function tryDelegateRefreshedYouTubeMux(params: {
    id: number;
    controller: AbortController;
    snapshot: ItemSnapshot;
    item: MediaItem;
    target: ResolvedDownloadTarget;
    refreshedMedia: UnifiedMedia | null;
    selected: string | undefined;
    refresh: boolean;
    options?: BridgeEnqueueItemOptions;
  }): Promise<DelegationOutcome> {
    const {
      id,
      controller,
      snapshot,
      item,
      target,
      refreshedMedia,
      selected,
      refresh,
      options,
    } = params;
    const delivery = target.variant.delivery;
    if (
      !refresh ||
      !snapshot.hasClientHelper ||
      options?.separateOnly ||
      snapshot.isAttachment ||
      item.type !== "video" ||
      target.kind !== "file" ||
      delivery.kind !== "file" ||
      target.variant.metadata?.has_audio !== false
    ) {
      return { handled: false };
    }

    const { selectYouTubeMuxPair } = await import(
      "../../utils/youtube/muxSelector.js"
    );
    const refreshedAttachments =
      refreshedMedia !== null
        ? (refreshedMedia.attachments ?? [])
        : snapshot.isExternal
          ? (snapshot.attachments ?? [])
          : (snapshot.attachments ?? videoStore.resultData?.attachments ?? []);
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
    const accepted = await runExtensionBridgeDownload({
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
        mimeType: pair.outputContainer === "webm" ? "video/webm" : "video/mp4",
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
    return { handled: true, accepted };
  }

  async function tryDelegateSplitDashMux(params: {
    id: number;
    retryId?: number;
    controller: AbortController;
    snapshot: ItemSnapshot;
    item: MediaItem;
    target: ResolvedDownloadTarget;
    refreshedMedia: UnifiedMedia | null;
    selected: string | undefined;
    refresh: boolean;
    options?: BridgeEnqueueItemOptions;
  }): Promise<DelegationOutcome> {
    const {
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
    } = params;
    const delivery = target.variant.delivery;
    const mustBlockUnmergedSplit = Boolean(
      snapshot.isExternal || options?.requireSplitMux || options?.extensionOnly,
    );
    if (
      options?.separateOnly ||
      snapshot.isAttachment ||
      snapshot.hasClientHelper ||
      item.type !== "video" ||
      target.kind !== "file" ||
      delivery.kind !== "file" ||
      target.variant.metadata?.has_audio !== false ||
      (!mustBlockUnmergedSplit && !hasExternalExtensionRuntime())
    ) {
      return { handled: false };
    }

    const splitAttachments =
      refreshedMedia !== null
        ? (refreshedMedia.attachments ?? [])
        : snapshot.isExternal
          ? (snapshot.attachments ?? [])
          : (snapshot.attachments ?? videoStore.resultData?.attachments ?? []);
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
    if (!splitMux) {
      return { handled: false };
    }

    const handleBlockedSplitTask = (
      extErrorCode: "EXTENSION_UNAVAILABLE" | "UNSUPPORTED_CAPABILITY",
    ): DelegationOutcome => {
      onEnqueueReject?.("extension_unavailable", snapshot);
      if (retryId !== undefined) {
        // Explicit retry on an existing download drawer card: NEVER evaporate
        // the card or drop its retry handle; surface actionable failure + toast.
        const toastKey: DownloadMessageKey =
          extErrorCode === "UNSUPPORTED_CAPABILITY"
            ? "toast_ext_upgrade_required"
            : "toast_install_ext_mux";
        const msg = t(toastKey);
        if (ownsTask(id, controller)) {
          videoStore.updateDownload(id, {
            status: "failed",
            statusText: t("status_ext_failed"),
            statusMessage: createLocalizedMessage("status_ext_failed"),
            extPhase: "failed",
            extErrorCode,
            error: msg,
            errorMessage: createLocalizedMessage(toastKey),
            speed: 0,
            abortController: null,
          });
        }
        showToast(msg, "warning", 6000);
        onRequireExtension?.();
        return { handled: true, accepted: false };
      }
      if (ownsTask(id, controller)) {
        videoStore.removeDownload(id);
        videoRetries.delete(id);
        fileTaskSelections.delete(id);
        sourceContexts.delete(id);
      }
      return { handled: true, accepted: false };
    };

    if (!hasExternalExtensionRuntime()) {
      return mustBlockUnmergedSplit
        ? handleBlockedSplitTask("EXTENSION_UNAVAILABLE")
        : { handled: false };
    }

    const bridge = await loadExtensionBridge();
    checkAbort(controller.signal);
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
    const extState = await pingExtensionForDownload(bridge);
    checkAbort(controller.signal);
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
    if (
      !extState.connected ||
      !Array.isArray(extState.capabilities) ||
      !extState.capabilities.includes("dash_mux")
    ) {
      return mustBlockUnmergedSplit
        ? handleBlockedSplitTask(
            extState.connected
              ? "UNSUPPORTED_CAPABILITY"
              : "EXTENSION_UNAVAILABLE",
          )
        : { handled: false };
    }

    const preparedSplit = preparedSnapshot(snapshot, item, target);
    const splitOptions: BridgeEnqueueItemOptions = {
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
            ...(splitMux.videoSize ? { videoSize: splitMux.videoSize } : {}),
            ...(splitMux.audioSize ? { audioSize: splitMux.audioSize } : {}),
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
      return { handled: true, accepted: splitRes.accepted };
    }
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
    // Never fall through to downloadFile() and silently save an unmerged
    // silent video-only stream when WEB_EXT_ENQUEUE_MEDIA fails after a warm
    // ping cache hit!
    if (mustBlockUnmergedSplit) {
      return handleBlockedSplitTask("EXTENSION_UNAVAILABLE");
    }
    return { handled: false };
  }

  async function tryDelegateProactiveExtensionDirect(params: {
    id: number;
    retryId?: number;
    controller: AbortController;
    snapshot: ItemSnapshot;
    item: MediaItem;
    target: ResolvedDownloadTarget;
    selected: string | undefined;
    refresh: boolean;
    options?: BridgeEnqueueItemOptions;
  }): Promise<DelegationOutcome> {
    const {
      id,
      retryId,
      controller,
      snapshot,
      item,
      target,
      selected,
      refresh,
      options,
    } = params;
    const delivery = target.variant.delivery;
    if (target.kind !== "file" || delivery.kind !== "file") {
      return { handled: false };
    }
    if (snapshot.hasClientHelper) {
      // Progressive YouTube direct streams (`has_audio !== false`) can be sent
      // directly to the connected extension via `youtube_direct` when requested
      // (e.g., Batch "Send All to Extension" with `extensionOnly: true`).
      if (options?.preferExtensionDirect || options?.extensionOnly) {
        const ytHelper = snapshot.youtubeHelper;
        if (
          ytHelper?.status === "ready" &&
          ytHelper.provider === "extension" &&
          hasExternalExtensionRuntime()
        ) {
          const prepared = preparedSnapshot(snapshot, item, target);
          videoRetries.set(id, (forceRefresh = false) =>
            enqueueItem(prepared, id, forceRefresh, options),
          );
          videoStore.updateDownload(id, {
            refreshAvailable: refreshable(prepared),
          });
          const { resolvedExt, formatMime } = resolveFinalMediaExtension(
            target,
            item,
            snapshot.platform,
          );
          const filename = filenameFor(snapshot, resolvedExt, target.variant);
          videoStore.updateDownload(id, { filename });
          const knownSize = target.source.size_bytes ?? 0;
          const selectionKey =
            selected ||
            JSON.stringify([
              snapshot.version,
              item.id,
              target.variant.id,
              "ext-yt-direct",
            ]);
          const ytDirectRes = await tryDelegateOptionalExtensionBridge({
            downloadId: id,
            controller,
            runParams: {
              snapshot: prepared,
              filename,
              payload: {
                kind: "youtube_direct",
                platform: snapshot.platform || "media",
                title: snapshot.title || item.title || filename,
                filename,
                url: target.url,
                ...(knownSize ? { sizeBytes: knownSize } : {}),
                ...(formatMime ? { mimeType: formatMime } : {}),
              },
              savePathKey: "ext_direct",
              savePathLabel: formatSavePathLabel("ext_direct", getLocale()),
              startStatusKey: "status_ext_bg_saving",
              startStatusText: t("status_ext_bg_saving"),
              selectionKey,
              autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
              enqueueOptions: options,
            },
          });
          if (ytDirectRes.delegated) {
            return { handled: true, accepted: ytDirectRes.accepted };
          }
          if (!ownsTask(id, controller)) return { handled: true, accepted: false };
        }
        if (options?.extensionOnly) {
          if (ytHelper?.status === "ready" && ytHelper.provider === "extension") {
            onEnqueueReject?.("extension_unavailable", snapshot);
          }
          videoStore.removeDownload(id);
          archiveRetries.delete(id);
          videoRetries.delete(id);
          fileTaskSelections.delete(id);
          sourceContexts.delete(id);
          return { handled: true, accepted: false };
        }
      }
      return { handled: false };
    }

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
    const blockForExtensionRequired = (): DelegationOutcome => {
      if (traits.whitelistedForExtension) {
        onEnqueueReject?.("extension_unavailable", snapshot);
      }
      if (retryId !== undefined) {
        const msg = t("toast_ext_protected_source");
        if (ownsTask(id, controller)) {
          videoStore.updateDownload(id, {
            status: "failed",
            statusText: t("status_ext_failed"),
            statusMessage: createLocalizedMessage("status_ext_failed"),
            extPhase: "failed",
            extErrorCode: "EXTENSION_UNAVAILABLE",
            error: msg,
            errorMessage: createLocalizedMessage("toast_ext_protected_source"),
            speed: 0,
            abortController: null,
          });
        }
        showToast(msg, "warning", 6000);
        if (traits.whitelistedForExtension) {
          onRequireExtension?.();
        }
        return { handled: true, accepted: false };
      }
      videoStore.removeDownload(id);
      archiveRetries.delete(id);
      videoRetries.delete(id);
      fileTaskSelections.delete(id);
      sourceContexts.delete(id);
      if (!options?.extensionOnly && !snapshot.isExternal) {
        showToast(t("toast_ext_protected_source"), "warning", 6000);
        if (traits.whitelistedForExtension) {
          onRequireExtension?.();
        }
      }
      return { handled: true, accepted: false };
    };

    const splitAttachments = snapshot.isExternal
      ? (snapshot.attachments ?? [])
      : (snapshot.attachments ?? videoStore.resultData?.attachments ?? []);
    const hasWhitelistedSplitMuxPair =
      !options?.separateOnly &&
      !snapshot.isAttachment &&
      item.type === "video" &&
      target.variant.metadata?.has_audio === false &&
      resolveWhitelistedExtensionSplitMuxSpec(
        target.variant,
        readyItem(item) ? item.variants : [],
        splitAttachments,
        apiContext,
        undefined,
        item.id,
      ) !== null;

    const shouldDelegateDirect =
      !hasWhitelistedSplitMuxPair &&
      (traits.wantsProactiveExtensionDirect ||
        (Boolean(options?.preferExtensionDirect) &&
          traits.whitelistedForExtension)) &&
      hasExternalExtensionRuntime();

    if (shouldDelegateDirect) {
      const bridge = await loadExtensionBridge();
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) return { handled: true, accepted: false };
      const extState = await pingExtensionForDownload(bridge);
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) return { handled: true, accepted: false };
      const plan = resolveExecutionPlan(
        {
          deliveryKind: "file",
          whitelistedForExtension: traits.whitelistedForExtension,
          preferExtensionDirectAcceleration:
            traits.preferExtensionDirectAcceleration,
          corsBlockedDirect: traits.corsBlockedDirect,
          hasTbvideo: traits.hasTbvideo,
          browserFetchBlocked: traits.browserFetchBlocked,
          requiresRefererOrBlockedFetch: traits.requiresRefererOrBlockedFetch,
        },
        {
          extensionConnected: extState.connected,
          extensionVersion: extState.version,
          extensionCapabilities: extState.capabilities,
        },
      );
      const allowForcedExtDirect =
        Boolean(options?.preferExtensionDirect) &&
        extState.connected &&
        extState.capabilities.includes("direct_download") &&
        traits.whitelistedForExtension;
      if (plan.channel === "extension_direct" || allowForcedExtDirect) {
        const prepared = preparedSnapshot(snapshot, item, target);
        videoRetries.set(id, (forceRefresh = false) =>
          enqueueItem(prepared, id, forceRefresh, options),
        );
        videoStore.updateDownload(id, {
          refreshAvailable: refreshable(prepared),
        });
        const { resolvedExt, formatMime } = resolveFinalMediaExtension(
          target,
          item,
          snapshot.platform,
        );
        const filename = filenameFor(snapshot, resolvedExt, target.variant);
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
          return { handled: true, accepted: directRes.accepted };
        }
        if (!ownsTask(id, controller)) return { handled: true, accepted: false };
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

    if (options?.extensionOnly) {
      if (traits.whitelistedForExtension) {
        onEnqueueReject?.("extension_unavailable", snapshot);
      }
      videoStore.removeDownload(id);
      archiveRetries.delete(id);
      videoRetries.delete(id);
      fileTaskSelections.delete(id);
      sourceContexts.delete(id);
      return { handled: true, accepted: false };
    }

    return { handled: false };
  }

  async function tryDelegateAdaptiveExtensionOpfs(params: {
    id: number;
    controller: AbortController;
    snapshot: ItemSnapshot;
    item: MediaItem;
    target: Extract<DownloadTarget, { kind: "file" }>;
    probedObservation: RouteProbeObservation | undefined;
    shouldPreferAdaptiveExtensionOpfs: (args: {
      observation: RouteProbeObservation | undefined;
      sizeBytes: number | undefined;
    }) => boolean;
    selected: string | undefined;
    refresh: boolean;
    options?: BridgeEnqueueItemOptions;
  }): Promise<DelegationOutcome> {
    const {
      id,
      controller,
      snapshot,
      item,
      target,
      probedObservation,
      shouldPreferAdaptiveExtensionOpfs,
      selected,
      refresh,
      options,
    } = params;
    const targetMetadataSize =
      target.variant.metadata && typeof target.variant.metadata === "object"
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
      snapshot.hasClientHelper ||
      !hasExternalExtensionRuntime() ||
      !shouldPreferAdaptiveExtensionOpfs({
        observation: probedObservation,
        sizeBytes: knownSizeBytes,
      })
    ) {
      return { handled: false };
    }

    const primaryWhitelisted =
      filterWhitelistedExtensionRoutes([target.url], apiContext).length > 0;
    const adaptiveWhitelistedRoutes = primaryWhitelisted
      ? filterWhitelistedExtensionRoutes(target.routes, apiContext)
      : [];
    if (adaptiveWhitelistedRoutes.length === 0) {
      return { handled: false };
    }

    const bridge = await loadExtensionBridge();
    checkAbort(controller.signal);
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
    const extState = await pingExtensionForDownload(bridge);
    checkAbort(controller.signal);
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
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
    if (adaptivePlan.channel !== "extension_direct") {
      return { handled: false };
    }

    const preparedAdaptive = preparedSnapshot(snapshot, item, target);
    videoRetries.set(id, (forceRefresh = false) =>
      enqueueItem(preparedAdaptive, id, forceRefresh, options),
    );
    videoStore.updateDownload(id, {
      refreshAvailable: refreshable(preparedAdaptive),
    });
    const { resolvedExt, formatMime } = resolveFinalMediaExtension(
      target,
      item,
      snapshot.platform,
    );
    const adaptiveFilename = filenameFor(snapshot, resolvedExt, target.variant);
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
      return { handled: true, accepted: adaptiveRes.accepted };
    }
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
    return { handled: false };
  }

  async function tryDelegateExtensionHls(params: {
    id: number;
    controller: AbortController;
    snapshot: ItemSnapshot;
    prepared: ItemSnapshot;
    item: MediaItem;
    target: ResolvedDownloadTarget;
    filename: string;
    selected: string | undefined;
    refresh: boolean;
    options?: BridgeEnqueueItemOptions;
  }): Promise<DelegationOutcome> {
    const {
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
    } = params;
    const delivery = target.variant.delivery;
    if (delivery.kind !== "hls") {
      return { handled: false };
    }
    const whitelistedHlsRoutes = resolveWhitelistedExtensionHlsRoutes(
      target.variant,
      apiContext,
    );
    if (!whitelistedHlsRoutes || whitelistedHlsRoutes.length === 0) {
      return { handled: false };
    }
    if (!hasExternalExtensionRuntime()) {
      if (options?.extensionOnly) {
        onEnqueueReject?.("extension_unavailable", snapshot);
      }
      return { handled: false };
    }

    const bridge = await loadExtensionBridge();
    checkAbort(controller.signal);
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
    const extState = await pingExtensionForDownload(bridge);
    checkAbort(controller.signal);
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
    const hlsScope = delivery.scope === "single" ? "single" : "adaptive";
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
    if (hlsPlan.channel !== "extension_hls") {
      if (options?.extensionOnly) {
        onEnqueueReject?.("extension_unavailable", snapshot);
      }
      return { handled: false };
    }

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
        autoRefreshUsed: Boolean(refresh || options?.autoRefreshUsed),
        enqueueOptions: options,
      },
    });
    if (hlsRes.delegated) {
      return { handled: true, accepted: hlsRes.accepted };
    }
    if (!ownsTask(id, controller)) return { handled: true, accepted: false };
    if (options?.extensionOnly) {
      onEnqueueReject?.("extension_unavailable", snapshot);
    }
    return { handled: false };
  }

  return {
    tryDelegateSwFallbackExtensionDirect,
    tryDelegateRefreshedYouTubeMux,
    tryDelegateSplitDashMux,
    tryDelegateProactiveExtensionDirect,
    tryDelegateAdaptiveExtensionOpfs,
    tryDelegateExtensionHls,
  };
}
