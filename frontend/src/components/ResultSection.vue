<script setup>
import { computed, ref, watch, onMounted, onUnmounted, nextTick } from "vue";
import "../utils/extendedIconPaths";
import AppIcon from "./AppIcon.vue";
import { copyTextToClipboard } from "../utils/clipboard";
import ResultVideoStageCard from "./result/ResultVideoStageCard.vue";
import ResultGalleryCard from "./result/ResultGalleryCard.vue";
import ResultLivePhotoCard from "./result/ResultLivePhotoCard.vue";
import ResultDetailsSidebar from "./result/ResultDetailsSidebar.vue";
import CapabilityUpgradeNotice from "./result/CapabilityUpgradeNotice.vue";
import { isMobileBrowser } from "../ssr/initialState";
import {
  LATEST_EXTENSION_VERSION,
  OFFSCREEN_KIND_BRIDGE_MATRIX,
  hasClientExtensionCapability,
  isExtensionVersionOutdated,
} from "../core/extensionRelease";
import {
  formatPreActionNoticeMessage,
  resolveExecutionPlan,
} from "../core/media/executionPlanner";
import { useExtensionRuntime } from "../composables/useExtensionRuntime";
import {
  deliveryRoutes,
  readyItem,
  readyVariant,
  getDownloadTarget,
  sourceUrl,
} from "../utils/mediaContract";
import {
  evaluateWebZipBatchCapability,
  filterWhitelistedExtensionRoutes,
  formatWebZipBlockedMessage,
  inspectDirectFileExtensionTraits,
  isAudioOnlyVariant,
  isRefererBlockedWebImageUrl,
  isSplitSilentVideoVariant,
  isTbvideoVideoItem,
  listSubtitleTracks,
  resolveWhitelistedExtensionHlsRoutes,
  resolveWhitelistedExtensionMuxSpec,
  resolveWhitelistedExtensionSplitMuxSpec,
} from "../core/media";
import {
  formatMediaWarnings,
  localizeVariantTargetReason,
} from "../core/media/resultFormatters";
import {
  formatCodecLabel,
  variantLabel,
  groupVariantsForDisplay,
} from "../utils/mediaSources";
import { selectYouTubeMuxPair } from "../utils/youtube/muxSelector.js";
import { resolvePlatformPresentation } from "../utils/platforms";
import { apiConfig } from "../services/apiConfig";
import { t, stripSilentOnlyNotice } from "./result/resultI18n";
import {
  buildAllQualityOptions,
  formatYouTubeMuxOptionSize,
  formatHeaderReadyStatus,
  formatHeaderReadyTitle,
  buildPlayerQualityTagText,
  resolveCompactPreviewQualityLabel,
  resolvePrimaryDownloadCtaLabel,
  extractMuxVariants,
  summarizeMuxTiers,
} from "./result/resultPresentation";
import {
  readWebQualityPreference,
  selectWebPreferredQualityOption,
  writeWebQualityPreference,
} from "./result/webQualityPreference";

const props = defineProps({
  resultData: Object,
  resultVersion: Number,
  locale: String,
  selection: Object,
  isDownloading: Boolean,
  hasDownloads: { type: Boolean, default: false },
  isMobile: { type: Boolean, default: undefined },
  resolvingIds: Object,
  formatNumber: Function,
  formatDuration: Function,
  extensionState: { type: Object, default: null },
  latestExtensionVersion: { type: String, default: "" },
});

const emit = defineEmits([
  "download-main",
  "download-separate",
  "download-backup",
  "download-all",
  "download-images",
  "download-image",
  "download-music",
  "download-live-video",
  "download-live-cover",
  "download-cover",
  "download-all-live",
  "download-all-live-covers",
  "copy-url",
  "copy-feedback",
  "focus-input",
  "switch-video",
  "select-video",
  "toggle-video",
  "select-all-videos",
  "clear-selection",
  "select-collection",
  "download-index",
  "download-selected",
  "download-all-videos",
  "download-selected-zip",
  "download-all-zip",
  "refresh-item",
  "prompt-select-quality",
  "open-extension",
  "extension-youtube-ready",
  "extension-state-change",
]);

const context = { apiOrigin: apiConfig.baseUrl };
const urlOf = (source) => (source ? sourceUrl(source, context) : "");
const brokenImageUrls = ref({});
const safeImageUrl = (raw) =>
  raw && !brokenImageUrls.value[raw] && !isRefererBlockedWebImageUrl(raw)
    ? raw
    : "";
const markImageBroken = (raw) => {
  if (raw && !brokenImageUrls.value[raw]) {
    brokenImageUrls.value = { ...brokenImageUrls.value, [raw]: true };
  }
};

const currentItem = computed(() => props.selection?.currentVideo.value || null);
const target = computed(() => props.selection?.currentTarget.value || null);
const muxVariants = computed(() =>
  extractMuxVariants(currentItem.value, context),
);
const hasMuxVariants = computed(() => muxVariants.value.length > 0);
const bilibiliDashSummary = computed(() => summarizeMuxTiers(muxVariants.value));
const splitMuxVariants = computed(() => {
  if (!readyItem(currentItem.value) || currentItem.value.type !== "video") {
    return [];
  }
  const itemAttachments = props.resultData?.attachments || [];
  return currentItem.value.variants.filter(
    (variant) =>
      readyVariant(variant) &&
      variant.delivery.kind === "file" &&
      variant.metadata?.has_audio === false &&
      resolveWhitelistedExtensionSplitMuxSpec(
        variant,
        currentItem.value.variants,
        itemAttachments,
        context,
        undefined,
        currentItem.value.id,
      ) !== null,
  );
});
const splitMuxVariantIds = computed(
  () =>
    new Set(
      canExtensionDashMux.value
        ? splitMuxVariants.value.map((variant) => variant.id)
        : [],
    ),
);
const extInstallMuxSummary = computed(
  () => bilibiliDashSummary.value || summarizeMuxTiers(splitMuxVariants.value),
);
const youtubeHelper = computed(
  () => props.resultData?.extra?.youtube_helper || null,
);
const mediaWarnings = computed(() =>
  formatMediaWarnings(props.resultData?.warnings, props.locale),
);
const isYouTubeHelperBlocked = computed(
  () =>
    !!youtubeHelper.value &&
    ["missing", "outdated", "login_required"].includes(
      youtubeHelper.value.status,
    ),
);
const isYouTubeHelperReady = computed(
  () => youtubeHelper.value?.status === "ready",
);
const isYouTubeHelperInstallRequired = computed(
  () =>
    youtubeHelper.value?.status === "missing" ||
    youtubeHelper.value?.status === "outdated",
);

const isClientMounted = ref(false);
const ytHelperModalDismissed = ref(false);
const imageModalOpen = ref(false);
const effectiveIsMobile = computed(() =>
  props.isMobile !== undefined ? Boolean(props.isMobile) : isMobileBrowser(),
);
const ytHelperModalOpen = computed(
  () =>
    !effectiveIsMobile.value &&
    isYouTubeHelperInstallRequired.value &&
    !ytHelperModalDismissed.value,
);

const fallbackRuntime = props.extensionState ? null : useExtensionRuntime();
const extensionBridgeState = computed(
  () =>
    props.extensionState ||
    fallbackRuntime?.extensionState.value || {
      connected: false,
      version: "",
      extensionId: "",
      capabilities: [],
    },
);
const effectiveLatestExtensionVersion = computed(
  () =>
    (props.latestExtensionVersion || "").trim() || LATEST_EXTENSION_VERSION,
);
const isExtensionConnected = computed(() =>
  Boolean(extensionBridgeState.value.connected),
);
const isExtensionOutdated = computed(
  () =>
    isExtensionConnected.value &&
    isExtensionVersionOutdated(
      extensionBridgeState.value.version,
      effectiveLatestExtensionVersion.value,
    ),
);
const extensionCapabilityEnv = computed(() => ({
  extensionConnected: isExtensionConnected.value,
  extensionVersion: extensionBridgeState.value.version,
  extensionCapabilities: Array.isArray(extensionBridgeState.value.capabilities)
    ? extensionBridgeState.value.capabilities
    : [],
}));
const canExtensionDashMux = computed(() =>
  hasClientExtensionCapability(
    extensionCapabilityEnv.value,
    OFFSCREEN_KIND_BRIDGE_MATRIX.dash_mux.requiredCapability,
  ),
);
const canExtensionHls = computed(() =>
  hasClientExtensionCapability(
    extensionCapabilityEnv.value,
    OFFSCREEN_KIND_BRIDGE_MATRIX.hls.requiredCapability,
  ),
);
const canExtensionYouTubeParse = computed(() =>
  hasClientExtensionCapability(extensionCapabilityEnv.value, "youtube_parse"),
);

const activeVariant = computed(() =>
  target.value && "variant" in target.value
    ? target.value.variant
    : readyItem(currentItem.value)
      ? currentItem.value.variants.find(
          (v) => v.id === props.selection?.currentSelection.value?.variant_id,
        )
      : null,
);
const activePotentialSplitMuxSpec = computed(() =>
  currentItem.value?.type === "video" &&
  readyItem(currentItem.value) &&
  activeVariant.value &&
  readyVariant(activeVariant.value) &&
  !activeYouTubeMuxPair.value
    ? resolveWhitelistedExtensionSplitMuxSpec(
        activeVariant.value,
        currentItem.value.variants,
        attachments.value,
        context,
        undefined,
        currentItem.value.id,
      )
    : null,
);
const activeSplitMuxSpec = computed(() =>
  canExtensionDashMux.value ? activePotentialSplitMuxSpec.value : null,
);
const isActiveExtensionDashMux = computed(() =>
  Boolean(
    canExtensionDashMux.value &&
      activeVariant.value &&
      readyVariant(activeVariant.value) &&
      (resolveWhitelistedExtensionMuxSpec(activeVariant.value, context) !==
        null ||
        activeSplitMuxSpec.value !== null),
  ),
);
const isActiveExtensionHls = computed(() =>
  Boolean(
    canExtensionHls.value &&
      activeVariant.value &&
      readyVariant(activeVariant.value) &&
      resolveWhitelistedExtensionHlsRoutes(activeVariant.value, context) !==
        null,
  ),
);
const playableFallbackPreview = computed(() => {
  if (!readyItem(currentItem.value)) return null;
  const defaultDecision = getDownloadTarget(currentItem.value, null, context);
  if (
    defaultDecision.kind === "file" &&
    defaultDecision.variant.metadata?.has_audio !== false
  ) {
    return {
      url: defaultDecision.url,
      variant: defaultDecision.variant,
      hasAudio: true,
    };
  }
  const audibleVariant = currentItem.value.variants.find(
    (v) =>
      readyVariant(v) &&
      v.delivery.kind === "file" &&
      !isAudioOnlyVariant(v) &&
      v.metadata?.has_audio !== false,
  );
  if (audibleVariant) {
    const decision = getDownloadTarget(
      currentItem.value,
      { variant_id: audibleVariant.id },
      context,
    );
    if (decision.kind === "file") {
      return {
        url: decision.url,
        variant: decision.variant,
        hasAudio: true,
      };
    }
  }
  if (defaultDecision.kind === "file") {
    return {
      url: defaultDecision.url,
      variant: defaultDecision.variant,
      hasAudio: defaultDecision.variant.metadata?.has_audio !== false,
    };
  }
  const fileVariant = currentItem.value.variants.find(
    (v) => readyVariant(v) && v.delivery.kind === "file",
  );
  if (!fileVariant) return null;
  const decision = getDownloadTarget(
    currentItem.value,
    { variant_id: fileVariant.id },
    context,
  );
  return decision.kind === "file"
    ? {
        url: decision.url,
        variant: decision.variant,
        hasAudio: decision.variant.metadata?.has_audio !== false,
      }
    : null;
});
const playableFallbackVideoUrl = computed(
  () => playableFallbackPreview.value?.url || "",
);
const playableAudibleFallbackPreview = computed(() => {
  if (!readyItem(currentItem.value)) return null;
  const defaultDecision = getDownloadTarget(currentItem.value, null, context);
  if (
    defaultDecision.kind === "file" &&
    !isAudioOnlyVariant(defaultDecision.variant) &&
    defaultDecision.variant.metadata?.has_audio !== false
  ) {
    return {
      url: defaultDecision.url,
      variant: defaultDecision.variant,
      hasAudio: true,
    };
  }
  const audibleVariant = currentItem.value.variants.find(
    (v) =>
      readyVariant(v) &&
      v.delivery.kind === "file" &&
      !isAudioOnlyVariant(v) &&
      v.metadata?.has_audio !== false,
  );
  if (!audibleVariant) return null;
  const decision = getDownloadTarget(
    currentItem.value,
    { variant_id: audibleVariant.id },
    context,
  );
  return decision.kind === "file"
    ? {
        url: decision.url,
        variant: decision.variant,
        hasAudio: true,
      }
    : null;
});
const playableAudibleFallbackVideoUrl = computed(
  () => playableAudibleFallbackPreview.value?.url || "",
);
const isActiveRefererProtectedVideo = computed(() =>
  Boolean(
    target.value?.kind === "file" &&
      target.value.source?.browser_fetch === "blocked" &&
      currentItem.value?.type === "video",
  ),
);
const isActiveRefererProtectedWhitelisted = computed(() => {
  if (!isActiveRefererProtectedVideo.value || target.value?.kind !== "file") {
    return false;
  }
  return inspectDirectFileExtensionTraits({
    routes: target.value.routes,
    source: target.value.source,
    context,
    item: currentItem.value,
  }).whitelistedForExtension;
});
const activePreviewResolution = computed(() => {
  if (isYouTubeHelperBlocked.value || isActiveRefererProtectedVideo.value) {
    return { url: "", isCompatibleFallbackPreview: false, previewVariant: null, previewHasAudio: true };
  }
  if (
    target.value?.kind === "file" &&
    ((isActiveYouTubeSplitVideo.value && activeYouTubeMuxPair.value) ||
      activeSplitMuxSpec.value) &&
    playableAudibleFallbackPreview.value
  ) {
    return {
      url: playableAudibleFallbackPreview.value.url,
      isCompatibleFallbackPreview: true,
      previewVariant: playableAudibleFallbackPreview.value.variant,
      previewHasAudio: true,
    };
  }
  if (target.value?.kind === "file") {
    return {
      url: target.value.url,
      isCompatibleFallbackPreview: false,
      previewVariant: target.value.variant,
      previewHasAudio: target.value.variant?.metadata?.has_audio !== false,
    };
  }
  if (isActiveExtensionDashMux.value && playableFallbackPreview.value) {
    return {
      url: playableFallbackPreview.value.url,
      isCompatibleFallbackPreview: true,
      previewVariant: playableFallbackPreview.value.variant,
      previewHasAudio: playableFallbackPreview.value.hasAudio,
    };
  }
  return { url: "", isCompatibleFallbackPreview: false, previewVariant: null, previewHasAudio: true };
});
const activeVideoUrl = computed(() => activePreviewResolution.value.url);
const copyVideoUrl = computed(() => {
  if (isActiveExtensionDashMux.value || isYouTubeHelperBlocked.value) {
    return "";
  }
  if (target.value?.kind === "file") {
    return target.value.url;
  }
  if (
    target.value?.kind === "hls" &&
    target.value.variant?.delivery?.kind === "hls"
  ) {
    try {
      const routes = deliveryRoutes(
        target.value.variant.delivery.sources,
        context,
      );
      if (routes.length > 0) return routes[0];
      const fallbackSource = target.value.variant.delivery.sources.find(
        (src) => src?.availability !== "unavailable",
      );
      return fallbackSource ? sourceUrl(fallbackSource, context) : "";
    } catch {
      return "";
    }
  }
  return "";
});
const metadata = computed(() => activeVariant.value?.metadata || {});
const attachments = computed(() => props.resultData?.attachments || []);
const subtitleTrackCount = computed(() => listSubtitleTracks(props.resultData, apiConfig.baseUrl).length);
const openSubtitlesTab = () => { activeTab.value = "subtitles"; };

const isYouTubeAudioOnlyVariant = (variant) =>
  Boolean(youtubeHelper.value) && isAudioOnlyVariant(variant);
const isActiveYouTubeSplitVideo = computed(
  () =>
    Boolean(youtubeHelper.value) &&
    isSplitSilentVideoVariant(currentItem.value, activeVariant.value),
);
const isActiveYouTubeAudioOnly = computed(() =>
  isYouTubeAudioOnlyVariant(activeVariant.value),
);
const youtubeMuxPairsByVariantId = computed(() => {
  const map = new Map();
  if (
    !isYouTubeHelperReady.value ||
    currentItem.value?.type !== "video" ||
    !readyItem(currentItem.value)
  ) {
    return map;
  }
  const itemVariants = currentItem.value.variants;
  const itemAttachments = attachments.value;
  for (const variant of itemVariants) {
    if (
      variant?.state !== "deferred" &&
      variant?.metadata?.has_audio === false
    ) {
      const pair = selectYouTubeMuxPair(variant, itemVariants, itemAttachments);
      if (pair?.ok) map.set(variant.id, pair);
    }
  }
  return map;
});
const activeYouTubeMuxPair = computed(() =>
  activeVariant.value?.id
    ? youtubeMuxPairsByVariantId.value.get(activeVariant.value.id) || null
    : null,
);

const displayVariantLabel = (variant) => {
  const raw = variantLabel(variant, props.locale);
  if (!variant) return raw;
  if (
    youtubeMuxPairsByVariantId.value.has(variant.id) ||
    splitMuxVariantIds.value.has(variant.id)
  ) {
    const stripped = stripSilentOnlyNotice(raw);
    const out = stripped || raw;
    return props.locale === "en" && out === "自适应" ? "Adaptive" : out;
  }
  return raw;
};

const formatOptionSize = (option) =>
  formatYouTubeMuxOptionSize(
    option,
    youtubeMuxPairsByVariantId.value,
    props.locale,
    currentItem.value?.duration_ms,
  );

const hasVideo = computed(
  () =>
    currentItem.value && ["video", "audio"].includes(currentItem.value.type),
);
const imageItems = computed(() =>
  props.resultData.items.filter((item) => item.type === "image"),
);
const liveItems = computed(() =>
  props.resultData.items.filter((item) => item.type === "live_photo"),
);
const hasImages = computed(() => imageItems.value.length > 0);
const hasLivePhotos = computed(() => liveItems.value.length > 0);
const isMulti = computed(() => props.selection?.isMulti.value);
const currentIndex = computed(() => props.selection?.selectedIndex.value ?? 0);
const visibleVideos = computed(() => props.selection?.visibleList.value || []);
const collections = computed(() => props.selection?.collections.value || []);
const activeCollection = computed(
  () => props.selection?.sectionIndex.value || 0,
);
const selectedCount = computed(() => props.selection?.selectedCount.value || 0);
const batchZipDecision = computed(() => {
  const items = selectedCount.value
    ? props.selection?.getBatchVideos?.() || []
    : props.selection?.list?.value || [];
  return evaluateWebZipBatchCapability({
    entries: items.map((item) => ({
      item,
      choice: props.selection?.selectionFor?.(item.id) || null,
    })),
    allWorkItems: props.resultData?.items || [],
    selectionFor: (id) => props.selection?.selectionFor?.(id) || null,
    apiContext: context,
  });
});
function formatResultWebZipBlockedHint(reason, surface) {
  if (!reason) return "";
  if (effectiveIsMobile.value && surface === "ui") {
    const en = props.locale === "en";
    if (reason === "cors_or_referer_blocked") {
      return en
        ? "Web ZIP is unavailable due to CDN CORS/Referer restrictions — save items individually or use desktop Chrome/Edge with the DokiTool extension."
        : "受源站 CORS/防盗链限制无法网页打包 ZIP；手机端请逐项保存，或在桌面端 Chrome/Edge 使用 DokiTool 扩展批量下载。";
    }
    if (reason === "size_limit_exceeded") {
      return en
        ? "Selected items exceed the 500 MB Web ZIP limit — save items in smaller batches or use desktop Chrome/Edge with the DokiTool extension."
        : "所选条目超过 500 MB 网页 ZIP 上限；手机端请分批保存，或在桌面端 Chrome/Edge 使用 DokiTool 扩展批量下载。";
    }
    if (reason === "requires_mux") {
      return en
        ? "Includes split audio/video streams — lossless muxing requires desktop Chrome/Edge with the DokiTool extension."
        : "包含音视频分离流，本地无损合流需在桌面端 Chrome/Edge 使用 DokiTool 扩展。";
    }
  }
  return formatWebZipBlockedMessage(reason, props.locale, surface);
}

const batchZipAvailable = computed(() => batchZipDecision.value.eligible);
const batchZipBlockedHint = computed(() => {
  if (
    !isMulti.value ||
    batchZipDecision.value.eligible ||
    isExtensionConnected.value
  ) {
    return "";
  }
  return formatResultWebZipBlockedHint(batchZipDecision.value.reason, "ui");
});

const galleryZipDecision = computed(() => {
  if (imageItems.value.length <= 1) return { eligible: true, canOfferExtensionFallback: false };
  return evaluateWebZipBatchCapability({
    entries: imageItems.value.map((item) => ({
      item,
      choice: props.selection?.selectionFor?.(item.id) || null,
    })),
    allWorkItems: props.resultData?.items || [],
    selectionFor: (id) => props.selection?.selectionFor?.(id) || null,
    apiContext: context,
  });
});
const galleryBatchHint = computed(() => {
  if (imageItems.value.length <= 1) {
    // Single CORS-blocked image (e.g. Pinterest pin) still benefits from honest pre-action note
    const single = imageItems.value[0];
    if (!single || isExtensionConnected.value) return "";
    const singleTarget = getDownloadTarget(
      single,
      props.selection?.selectionFor?.(single.id) || null,
      context,
    );
    if (singleTarget.kind !== "file") return "";
    const traits = inspectDirectFileExtensionTraits({
      routes: singleTarget.routes,
      source: singleTarget.source,
      context,
    });
    if (!traits.corsBlockedDirect) return "";
    return formatPreActionNoticeMessage("cors_manual_save", props.locale, {
      isExtensionConnected: false,
      whitelistedForExtension: traits.whitelistedForExtension,
      isMobile: effectiveIsMobile.value,
    });
  }
  if (galleryZipDecision.value.eligible) return "";
  return formatResultWebZipBlockedHint(
    galleryZipDecision.value.reason,
    isExtensionConnected.value ? "ext_handoff" : "ui",
  );
});
const galleryOfferExtension = computed(() => {
  if (isExtensionConnected.value) return false;
  if (imageItems.value.length <= 1) return Boolean(galleryBatchHint.value);
  return Boolean(
    !galleryZipDecision.value.eligible &&
      galleryZipDecision.value.canOfferExtensionFallback,
  );
});

const liveZipDecision = computed(() => {
  if (!liveItems.value.length) return { eligible: true, canOfferExtensionFallback: false };
  return evaluateWebZipBatchCapability({
    entries: liveItems.value.map((item) => ({
      item,
      choice: props.selection?.selectionFor?.(item.id) || null,
    })),
    allWorkItems: props.resultData?.items || [],
    selectionFor: (id) => props.selection?.selectionFor?.(id) || null,
    apiContext: context,
  });
});
const liveBatchHint = computed(() => {
  if (!liveItems.value.length || liveZipDecision.value.eligible) return "";
  return formatResultWebZipBlockedHint(
    liveZipDecision.value.reason,
    isExtensionConnected.value ? "ext_handoff" : "ui",
  );
});
const liveOfferExtension = computed(() =>
  Boolean(
    !isExtensionConnected.value &&
      liveItems.value.length > 0 &&
      !liveZipDecision.value.eligible &&
      liveZipDecision.value.canOfferExtensionFallback,
  ),
);

const activeExecutionPlan = computed(() => {
  if (!hasVideo.value || !currentItem.value || isYouTubeHelperBlocked.value) {
    return null;
  }
  const env = {
    extensionConnected: isExtensionConnected.value,
    extensionVersion: extensionBridgeState.value.version,
    extensionCapabilities: extensionBridgeState.value.capabilities,
  };
  const plannedMuxVariant =
    activeVariant.value &&
    readyVariant(activeVariant.value) &&
    activeVariant.value.delivery.kind === "mux"
      ? activeVariant.value
      : !activeVariant.value && readyItem(currentItem.value)
        ? currentItem.value.variants.find(
            (v) => readyVariant(v) && v.delivery.kind === "mux",
          ) ?? null
        : null;
  if (plannedMuxVariant) {
    const whitelistedForExtension =
      resolveWhitelistedExtensionMuxSpec(plannedMuxVariant, context) !== null;
    return {
      plan: resolveExecutionPlan(
        {
          deliveryKind: "mux",
          requiresClientSession: Boolean(youtubeHelper.value),
          whitelistedForExtension,
        },
        env,
      ),
      whitelistedForExtension,
    };
  }
  const tVal = target.value;
  if (!tVal) return null;
  if (tVal.kind === "file") {
    const traits = inspectDirectFileExtensionTraits({
      routes: tVal.routes,
      source: tVal.source,
      context,
      item: currentItem.value,
    });
    const hasSplitMuxPair = Boolean(
      activeYouTubeMuxPair.value || activePotentialSplitMuxSpec.value,
    );
    const whitelistedForExtension =
      activePotentialSplitMuxSpec.value !== null
        ? true
        : traits.whitelistedForExtension;
    return {
      plan: resolveExecutionPlan(
        {
          deliveryKind: "file",
          hasSplitMuxPair,
          requiresClientSession: Boolean(youtubeHelper.value),
          whitelistedForExtension,
          browserFetchBlocked: traits.browserFetchBlocked,
          requiresRefererOrBlockedFetch: traits.requiresRefererOrBlockedFetch,
          corsBlockedDirect: traits.corsBlockedDirect,
          hasTbvideo: isTbvideoVideoItem(currentItem.value),
          preferExtensionDirectAcceleration:
            traits.preferExtensionDirectAcceleration,
        },
        env,
      ),
      whitelistedForExtension,
    };
  }
  if (
    tVal.kind === "hls" ||
    (activeVariant.value &&
      readyVariant(activeVariant.value) &&
      activeVariant.value.delivery.kind === "hls")
  ) {
    const hlsVariant =
      tVal.kind === "hls" ? tVal.variant : activeVariant.value;
    const hlsDelivery =
      hlsVariant && readyVariant(hlsVariant) && hlsVariant.delivery.kind === "hls"
        ? hlsVariant.delivery
        : null;
    const hlsRoutes = hlsDelivery
      ? deliveryRoutes(hlsDelivery.sources, context)
      : [];
    const whitelistedForExtension =
      filterWhitelistedExtensionRoutes(hlsRoutes, context).length > 0;
    const hlsScope =
      hlsDelivery?.scope === "single" ? "single" : "adaptive";
    return {
      plan: resolveExecutionPlan(
        {
          deliveryKind: "hls",
          hlsScope,
          requiresClientSession: Boolean(youtubeHelper.value),
          whitelistedForExtension,
        },
        env,
      ),
      whitelistedForExtension,
    };
  }
  return null;
});

const multiBatchPreActionSummary = computed(() => {
  if (!isMulti.value || isYouTubeHelperBlocked.value) {
    return null;
  }
  const batchItems = selectedCount.value
    ? props.selection?.getBatchVideos?.() || []
    : props.selection?.list?.value || [];
  let blockedExtCount = 0;
  let corsManualCount = 0;
  let hlsCount = 0;
  let offersExtension = false;
  for (const item of batchItems) {
    if (!item || !readyItem(item)) continue;
    const itemTarget = getDownloadTarget(
      item,
      props.selection?.selectionFor?.(item.id) || null,
      {
        ...context,
        allowAdaptiveHls: canExtensionHls.value,
      },
    );
    if (itemTarget.kind === "hls") {
      const hlsWhitelisted =
        resolveWhitelistedExtensionHlsRoutes(itemTarget.variant, context) !==
        null;
      if (!(canExtensionHls.value && hlsWhitelisted)) {
        hlsCount += 1;
        if (hlsWhitelisted) offersExtension = true;
      }
      continue;
    }
    if (itemTarget.kind !== "file" || isExtensionConnected.value) continue;
    const traits = inspectDirectFileExtensionTraits({
      routes: itemTarget.routes,
      source: itemTarget.source,
      context,
      item,
    });
    if (traits.browserFetchBlocked) {
      blockedExtCount += 1;
      if (traits.whitelistedForExtension) offersExtension = true;
    } else if (traits.corsBlockedDirect && !isTbvideoVideoItem(item)) {
      corsManualCount += 1;
      if (traits.whitelistedForExtension) offersExtension = true;
    }
  }
  if (!blockedExtCount && !corsManualCount && !hlsCount) return null;
  return { blockedExtCount, corsManualCount, hlsCount, offersExtension };
});

const preActionDeliveryHint = computed(() => {
  const batch = multiBatchPreActionSummary.value;
  if (batch) {
    const en = props.locale === "en";
    const parts = [];
    if (batch.blockedExtCount > 0) {
      parts.push(
        effectiveIsMobile.value
          ? en
            ? `${batch.blockedExtCount} referer-protected item${batch.blockedExtCount > 1 ? "s" : ""} (requires desktop Chrome extension)`
            : `${batch.blockedExtCount} 项受防盗链保护视频（需桌面端 Chrome 扩展直下）`
          : en
            ? `${batch.blockedExtCount} referer-protected item${batch.blockedExtCount > 1 ? "s" : ""} (requires Chrome extension)`
            : `${batch.blockedExtCount} 项受防盗链保护视频（需 Chrome 扩展直下）`,
      );
    }
    if (batch.corsManualCount > 0) {
      parts.push(
        en
          ? `${batch.corsManualCount} CORS-restricted item${batch.corsManualCount > 1 ? "s" : ""} (manual save on Web)`
          : `${batch.corsManualCount} 项受 CORS 限制视频（网页需打开另存）`,
      );
    }
    if (batch.hlsCount > 0) {
      parts.push(
        en
          ? `${batch.hlsCount} HLS segmented stream${batch.hlsCount > 1 ? "s" : ""} (subject to upstream CORS)`
          : `${batch.hlsCount} 项 HLS 分片流（网页直拉受源站 CORS 限制）`,
      );
    }
    if (parts.length) {
      const prefix = selectedCount.value
        ? en
          ? "Selected batch includes "
          : "当前选中批次包含 "
        : en
          ? "This batch includes "
          : "当前待下载批次包含 ";
      return en
        ? `${prefix}${parts.join("; ")}.`
        : `${prefix}${parts.join("、")}。`;
    }
  }
  const entry = activeExecutionPlan.value;
  if (!entry?.plan.preActionNotice) return "";
  // Whitelisted referer-protected video already displays dedicated extension CTA/notice
  // via isActiveRefererProtectedVideo; non-whitelisted hosts must surface the allowlist notice.
  if (
    entry.plan.preActionNotice === "extension_direct_required" &&
    isActiveRefererProtectedVideo.value &&
    isActiveRefererProtectedWhitelisted.value
  ) {
    return "";
  }
  return formatPreActionNoticeMessage(entry.plan.preActionNotice, props.locale, {
    isExtensionConnected: isExtensionConnected.value,
    whitelistedForExtension: entry.whitelistedForExtension,
    isMobile: effectiveIsMobile.value,
  });
});
const preActionOfferExtension = computed(() =>
  Boolean(
    activeExecutionPlan.value?.plan.requiresUpgradeNotice ||
      (!isExtensionConnected.value &&
        multiBatchPreActionSummary.value?.offersExtension) ||
      (isExtensionConnected.value &&
        !canExtensionHls.value &&
        multiBatchPreActionSummary.value?.offersExtension),
  ),
);
const selectedTotal = computed(() => props.selection?.total.value || 0);
const isResolving = computed(() =>
  props.resolvingIds?.has(currentItem.value?.id),
);

const allQualityOptions = computed(() =>
  buildAllQualityOptions(
    currentItem.value,
    props.selection?.currentSelection.value,
    target.value,
    context,
    {
      allowExtensionDashMux: canExtensionDashMux.value,
      allowExtensionHls: canExtensionHls.value,
      muxPairsByVariantId: youtubeMuxPairsByVariantId.value,
      attachments: attachments.value,
    },
  ),
);
const webQualityPreference = ref("best");
const updateWebQualityPreference = (nextPref) => {
  const normalized = writeWebQualityPreference(nextPref);
  webQualityPreference.value = normalized;
  const item = currentItem.value;
  if (item && typeof props.selection?.resetDefault === "function") {
    props.selection.resetDefault(item.id);
  }
};
watch(
  () => [
    props.resultVersion,
    currentItem.value?.id,
    currentItem.value?.state,
    readyItem(currentItem.value) ? currentItem.value.variants.length : 0,
    attachments.value.length,
    canExtensionDashMux.value,
    canExtensionHls.value,
    isYouTubeHelperReady.value,
    youtubeMuxPairsByVariantId.value.size,
    webQualityPreference.value,
  ],
  () => {
    const item = currentItem.value;
    if (!item || !readyItem(item)) return;
    if (typeof props.selection?.applyAutoChoice !== "function") return;
    if (props.selection?.hasManualChoice?.(item.id)) return;
    const options = allQualityOptions.value;
    let currentVariantId =
      props.selection?.currentSelection?.value?.variant_id ||
      item.default?.variant_id;
    const currentOpt = currentVariantId
      ? options.find((opt) => opt.variant.id === currentVariantId) || null
      : null;
    if (
      props.selection?.currentSelection?.value?.variant_id &&
      currentOpt &&
      !currentOpt.downloadable &&
      typeof props.selection?.resetDefault === "function"
    ) {
      props.selection.resetDefault(item.id);
      currentVariantId = item.default?.variant_id;
    }
    const defaultOption = item.default?.variant_id
      ? options.find((opt) => opt.variant.id === item.default?.variant_id) ||
        null
      : null;
    const preferred = selectWebPreferredQualityOption(
      options,
      defaultOption,
      webQualityPreference.value,
    );
    if (preferred && preferred.variant.id !== currentVariantId) {
      props.selection.applyAutoChoice(
        {
          variant_id: preferred.variant.id,
          ...(preferred.source?.id ? { source_id: preferred.source.id } : {}),
        },
        item.id,
      );
    }
  },
  { immediate: true },
);
const showAllQualityVariants = ref(false);
watch(
  () => [props.resultVersion, currentItem.value?.id],
  () => {
    showAllQualityVariants.value = false;
  },
);
const downloadableQualityOptions = computed(() =>
  allQualityOptions.value.filter((option) => option.downloadable),
);
const otherQualityOptions = computed(() =>
  allQualityOptions.value.filter((option) => !option.downloadable),
);
const higherQualityNotice = computed(
  () => (currentItem.value?.higher_quality_variants?.length || 0) > 0,
);
const unavailableQualityReason = computed(() => {
  if (
    !currentItem.value ||
    downloadableQualityOptions.value.some(
      (option) =>
        option.downloadTarget.kind === "file" ||
        option.extensionMux ||
        option.extensionHls,
    )
  )
    return "";
  const decision = getDownloadTarget(currentItem.value, null, context);
  const rawReason = "message" in decision ? decision.message : "";
  if (props.locale === "en") {
    const localized = localizeVariantTargetReason(rawReason, "en");
    const safeReason =
      localized && !/[\u4e00-\u9fff]/.test(localized) ? ` ${localized}` : "";
    return `No complete downloadable file is currently available.${safeReason}`;
  }
  return `暂无可直接下载的完整文件。${rawReason}`;
});
const qualityGroups = computed(() =>
  groupVariantsForDisplay(
    downloadableQualityOptions.value.map((option) => option.variant),
  ),
);
const hasHiddenQualityVariants = computed(
  () => qualityGroups.value.length < downloadableQualityOptions.value.length,
);
const resolveVariantVideoCodec = (variant) => {
  if (!variant || variant.state === "deferred") return "";
  const direct = variant.metadata?.video_codec;
  if (direct) return formatCodecLabel(direct);
  if (variant.delivery?.kind === "mux") {
    const vid = variant.delivery.resources?.find((r) => r.role === "video");
    if (vid?.metadata?.video_codec) {
      return formatCodecLabel(vid.metadata.video_codec);
    }
  }
  return "";
};
const qualityOptions = computed(() => {
  if (showAllQualityVariants.value) return downloadableQualityOptions.value;
  const optionsById = new Map(
    downloadableQualityOptions.value.map((option) => [
      option.variant.id,
      option,
    ]),
  );
  return qualityGroups.value.map((group) => {
    const options = group
      .map((variant) => optionsById.get(variant.id))
      .filter(Boolean);
    const chosen = options.find((option) => option.active) || options[0];
    if (!chosen || options.length <= 1) return chosen;
    const others = options.filter((opt) => opt !== chosen);
    const hiddenCodecs = Array.from(
      new Set(
        others
          .map((opt) => resolveVariantVideoCodec(opt.variant))
          .filter(Boolean),
      ),
    );
    return {
      ...chosen,
      hiddenVariantCount: others.length,
      hiddenCodecs,
    };
  });
});
const hasBackup = computed(() => allQualityOptions.value.length > 0);
const isTargetBlocked = computed(
  () =>
    !isActiveExtensionDashMux.value &&
    !isActiveExtensionHls.value &&
    (!target.value ||
      target.value.kind === "unsupported" ||
      target.value.kind === "unavailable" ||
      target.value.kind === "invalid" ||
      (isActiveRefererProtectedVideo.value &&
        !isActiveRefererProtectedWhitelisted.value)),
);
const needsQualitySelection = computed(
  () =>
    !isYouTubeHelperBlocked.value &&
    !isResolving.value &&
    isTargetBlocked.value &&
    downloadableQualityOptions.value.length > 0,
);

const targetMessage = computed(() => {
  const hasCjk = (value) => /[\u4e00-\u9fff]/.test(String(value || ""));
  if (isYouTubeHelperBlocked.value) {
    const helperMsg = youtubeHelper.value?.message;
    if (helperMsg && !(props.locale === "en" && hasCjk(helperMsg))) {
      return helperMsg;
    }
    return props.locale === "en"
      ? "Please install and enable the DokiTool Chrome extension before downloading"
      : "请先安装并启用 DokiTool Chrome 官方扩展后再下载";
  }
  if (isActiveRefererProtectedVideo.value) {
    if (!isActiveRefererProtectedWhitelisted.value) {
      return props.locale === "en"
        ? "This Referer-protected CDN host is outside the extension download allowlist — copy the link or open the original post instead."
        : "该防盗链媒体域名不在官方扩展下载白名单内，请复制直链或打开原作品保存。";
    }
    return t(
      props.locale,
      isExtensionConnected.value
        ? "extDirectReadyOverlay"
        : "extDirectRequiredOverlay",
    );
  }
  if (target.value && "message" in target.value && target.value.message) {
    if (props.locale === "en") {
      const localized = localizeVariantTargetReason(target.value.message, "en");
      if (localized && !hasCjk(localized)) {
        return localized;
      }
      return "This version requires processing before download and cannot play directly here";
    }
    return target.value.message;
  }
  if (target.value?.kind === "file") {
    return "";
  }
  return props.locale === "en"
    ? "This version requires processing before download and cannot play directly here"
    : "该版本需要处理后下载，暂不能在播放器直接播放";
});
const sourceHint = computed(() =>
  t(
    props.locale,
    target.value?.kind === "file" && target.value.source.access === "relay"
      ? "relaySourceHint"
      : "sourceHint",
  ),
);
const youtubeHelperDisplayVersion = computed(
  () =>
    youtubeHelper.value?.extensionVersion ||
    youtubeHelper.value?.version ||
    extensionBridgeState.value.version ||
    null,
);
const headerStatusText = computed(() =>
  isYouTubeHelperReady.value
    ? formatHeaderReadyStatus(youtubeHelperDisplayVersion.value, props.locale)
    : sourceHint.value,
);
const headerStatusTitle = computed(() =>
  isYouTubeHelperReady.value
    ? formatHeaderReadyTitle(youtubeHelperDisplayVersion.value, props.locale)
    : undefined,
);
const playerQualityTagText = computed(() => {
  const preview = activePreviewResolution.value;
  return buildPlayerQualityTagText(
    activeVariant.value,
    displayVariantLabel(activeVariant.value),
    Boolean(activeYouTubeMuxPair.value || activeSplitMuxSpec.value),
    props.locale,
    preview.isCompatibleFallbackPreview
      ? {
          isCompatibleFallbackPreview: true,
          previewQualityLabel: resolveCompactPreviewQualityLabel(
            preview.previewVariant,
          ),
          previewHasAudio: preview.previewHasAudio,
        }
      : undefined,
  );
});
const primaryDownloadLabel = computed(() => {
  if (
    isActiveRefererProtectedVideo.value &&
    isActiveRefererProtectedWhitelisted.value &&
    !needsQualitySelection.value
  ) {
    if (!isExtensionConnected.value && effectiveIsMobile.value) {
      return props.locale === "en"
        ? "Desktop Extension Required"
        : "需桌面端扩展下载";
    }
    return t(
      props.locale,
      isExtensionConnected.value
        ? "downloadViaExtension"
        : "installExtensionToDownload",
    );
  }
  if (
    !needsQualitySelection.value &&
    currentItem.value?.type === "audio" &&
    !isActiveYouTubeAudioOnly.value
  ) {
    return t(props.locale, "downloadAudio");
  }
  return resolvePrimaryDownloadCtaLabel({
    locale: props.locale,
    needsQualitySelection: needsQualitySelection.value,
    isActiveYouTubeSplitVideo: isActiveYouTubeSplitVideo.value,
    hasActiveYouTubeMuxPair: Boolean(activeYouTubeMuxPair.value),
    isActiveYouTubeAudioOnly: isActiveYouTubeAudioOnly.value,
    hasActiveExtensionMux: isActiveExtensionDashMux.value,
    activeVariant: activeVariant.value,
  });
});
const platformPresentation = computed(() =>
  resolvePlatformPresentation(
    props.resultData?.platform,
    props.locale,
    currentItem.value?.type,
  ),
);
const mediaTypeBadge = computed(() => {
  const itemType = currentItem.value?.type;
  const isAudio = !hasImages.value && itemType === "audio";
  const isLive = !isMulti.value && !hasImages.value && itemType === "live_photo";
  return {
    icon: hasImages.value
      ? "fa-images"
      : isAudio
        ? "fa-music"
        : "fa-play",
    text: isMulti.value
      ? t(props.locale, "collection")
      : t(
          props.locale,
          itemType === "live_photo"
            ? "live"
            : itemType === "image"
              ? "images"
              : itemType === "audio"
                ? "audio"
                : "video",
        ),
    style: hasImages.value
      ? "image"
      : isLive
        ? "live"
        : isAudio
          ? "audio"
          : "video",
  };
});

const resolveDefaultTab = () => {
  if (isYouTubeHelperBlocked.value) return "info";
  if (
    needsQualitySelection.value ||
    allQualityOptions.value.length > 1 ||
    Boolean(bilibiliDashSummary.value)
  ) {
    return "backup";
  }
  if (subtitleTrackCount.value > 0) {
    return "subtitles";
  }
  return "info";
};
const activeTab = ref(resolveDefaultTab());
const sidebarRef = ref(null);
const playbackFailed = ref(false);
const detectedDurationSeconds = ref(0);
const manualSelection = ref(0);
const handleDurationDetected = (rawSeconds) => {
  const sec = Number(rawSeconds);
  if (Number.isFinite(sec) && sec > 0) {
    detectedDurationSeconds.value = sec;
  }
};
const mediaIdentity = computed(() =>
  JSON.stringify([props.resultVersion, currentItem.value?.id]),
);
const playerKey = computed(() =>
  JSON.stringify([
    mediaIdentity.value,
    activeVideoUrl.value,
    manualSelection.value,
  ]),
);
const rawCoverUrl = computed(() =>
  urlOf(currentItem.value?.cover || props.resultData?.cover),
);
const mainPosterUrl = computed(() => safeImageUrl(rawCoverUrl.value));
const isCoverRefererBlocked = computed(() =>
  Boolean(rawCoverUrl.value && isRefererBlockedWebImageUrl(rawCoverUrl.value)),
);

const attemptedSources = new Set();
watch(mediaIdentity, () => {
  attemptedSources.clear();
  playbackFailed.value = false;
  detectedDurationSeconds.value = 0;
  brokenImageUrls.value = {};
  activeTab.value = resolveDefaultTab();
  showAllQualityVariants.value = false;
});
watch(activeVideoUrl, () => {
  playbackFailed.value = false;
});

const selectQuality = (option) => {
  if (!option.downloadable) return;
  manualSelection.value++;
  attemptedSources.clear();
  playbackFailed.value = false;
  emit("switch-video", { variant_id: option.variant.id });
};

const originalPageUrl = computed(() => {
  try {
    const raw = currentItem.value?.source_url || props.resultData.source_url;
    return raw ? sourceUrl({ url: raw }) : "";
  } catch {
    return "";
  }
});

const updatePlaybackStatus = (event, failed) => {
  const element = event?.currentTarget || event?.target;
  if (
    !element ||
    (element.dataset?.playbackKey ||
      element.getAttribute?.("data-playback-key") ||
      element.props?.["data-playback-key"]) !== playerKey.value ||
    (element.currentSrc && element.currentSrc !== activeVideoUrl.value)
  )
    return;
  if (!failed) {
    playbackFailed.value = false;
    return;
  }
  if (target.value?.kind !== "file") return;
  if (activeVideoUrl.value !== target.value.url) {
    playbackFailed.value = true;
    return;
  }
  attemptedSources.add(target.value.url);
  const next = target.value.routes.find((url) => !attemptedSources.has(url));
  if (next && attemptedSources.size < 3) {
    const source = target.value.variant.delivery.sources.find(
      (candidate) => urlOf(candidate) === next,
    );
    if (source) {
      emit("switch-video", {
        variant_id: target.value.variant.id,
        ...(source.id ? { source_id: source.id } : {}),
      });
      return;
    }
  }
  playbackFailed.value = true;
};

const copyToClipboard = async (text) => {
  if (!text) return;
  const ok = await copyTextToClipboard(String(text));
  emit("copy-feedback", ok);
};

const syncBodyScrollLock = () => {
  if (typeof document === "undefined" || !document.body) return;
  document.body.style.overflow = imageModalOpen.value ? "hidden" : "";
};
const closeYtHelperModal = () => {
  ytHelperModalDismissed.value = true;
};
const openYtHelperModal = () => {
  ytHelperModalDismissed.value = false;
};
const onImageModalOpenChange = (open) => {
  imageModalOpen.value = open;
  syncBodyScrollLock();
};

watch(
  () => props.resultVersion,
  () => {
    ytHelperModalDismissed.value = false;
    imageModalOpen.value = false;
    syncBodyScrollLock();
  },
);
watch(
  () => youtubeHelper.value?.status,
  () => {
    ytHelperModalDismissed.value = false;
  },
);

const extConnectedTitleText = computed(() => {
  const ver = extensionBridgeState.value.version
    ? ` (v${extensionBridgeState.value.version})`
    : "";
  return `${t(props.locale, "extConnectedTitle")}${ver}`;
});
const extUpdateBadgeText = computed(() =>
  t(props.locale, "extUpdateBadge").replace(
    "{version}",
    effectiveLatestExtensionVersion.value,
  ),
);
const extUpdateBadgeTitle = computed(() =>
  t(props.locale, "extUpdateBadgeTitle").replace(
    "{version}",
    effectiveLatestExtensionVersion.value,
  ),
);
const extInstallHintText = computed(() => {
  const maxRes = extInstallMuxSummary.value?.maxResolution;
  if (maxRes) {
    return t(props.locale, "extInstallHintWithRes").replace("{res}", maxRes);
  }
  return t(props.locale, "extInstallHintGeneric");
});

let autoReparseTriggeredVersion = -1;
let allowAutoReparse = false;
const triggerAutoReparseIfReady = () => {
  if (
    allowAutoReparse &&
    isYouTubeHelperInstallRequired.value &&
    canExtensionYouTubeParse.value &&
    autoReparseTriggeredVersion !== props.resultVersion
  ) {
    autoReparseTriggeredVersion = props.resultVersion;
    ytHelperModalDismissed.value = true;
    emit("extension-youtube-ready");
  }
};
watch(canExtensionYouTubeParse, (ready, prevReady) => {
  if (!prevReady && ready) {
    triggerAutoReparseIfReady();
  }
});
const handleStandaloneWindowReturn = () => {
  if (
    !fallbackRuntime ||
    (typeof document !== "undefined" && document.visibilityState === "hidden")
  ) {
    return;
  }
  allowAutoReparse = true;
  void fallbackRuntime.probeExtension().then((state) => {
    emit("extension-state-change", {
      connected: Boolean(state.connected),
      version: state.version || "",
    });
    triggerAutoReparseIfReady();
  });
};

onMounted(() => {
  isClientMounted.value = true;
  webQualityPreference.value = readWebQualityPreference();
  syncBodyScrollLock();
  if (fallbackRuntime) {
    void fallbackRuntime.probeExtension().then((state) => {
      emit("extension-state-change", {
        connected: Boolean(state.connected),
        version: state.version || "",
      });
      allowAutoReparse = true;
    });
    if (typeof document !== "undefined") {
      document.addEventListener?.("visibilitychange", handleStandaloneWindowReturn);
    }
    if (typeof window !== "undefined") {
      window.addEventListener?.("focus", handleStandaloneWindowReturn);
    }
  } else {
    allowAutoReparse = true;
  }
});
onUnmounted(() => {
  fallbackRuntime?.dispose();
  if (typeof document !== "undefined") {
    if (fallbackRuntime) {
      document.removeEventListener?.("visibilitychange", handleStandaloneWindowReturn);
    }
    if (document.body) {
      document.body.style.overflow = "";
    }
  }
  if (fallbackRuntime && typeof window !== "undefined") {
    window.removeEventListener?.("focus", handleStandaloneWindowReturn);
  }
});

const openQualityPicker = (notify = false) => {
  activeTab.value = "backup";
  if (notify) emit("prompt-select-quality");
  nextTick(() => {
    sidebarRef.value?.focusFirstQualityOption?.();
  });
};
const handlePrimaryDownloadClick = () => {
  if (needsQualitySelection.value) {
    openQualityPicker(true);
    return;
  }
  if (
    isActiveRefererProtectedVideo.value &&
    isActiveRefererProtectedWhitelisted.value &&
    !isExtensionConnected.value
  ) {
    emit("open-extension");
    return;
  }
  emit("download-main");
};
const handleSelectLiveQuality = (item) => {
  props.selection.selectItem(item.id);
  activeTab.value = "backup";
};

const detailsCardHeight = ref(0);
const detailsColumnHeight = ref(0);
const canAlignBase = computed(
  () =>
    Boolean(hasVideo.value) &&
    !isMulti.value &&
    !hasImages.value &&
    !hasLivePhotos.value,
);
const hasDetailsBaseline = computed(
  () => canAlignBase.value && detailsColumnHeight.value > 0,
);
const detailsLayoutStyle = computed(() =>
  hasDetailsBaseline.value
    ? {
        "--rs-details-card-height": `${detailsCardHeight.value}px`,
        "--rs-details-column-height": `${detailsColumnHeight.value}px`,
      }
    : undefined,
);
const onBaselineChange = ({ cardHeight, columnHeight }) => {
  detailsCardHeight.value = cardHeight;
  detailsColumnHeight.value = columnHeight;
};
</script>

<template>
  <section
    v-if="resultData"
    class="rs"
    role="region"
    :aria-label="t(locale, 'resultTitle')"
  >
    <div class="rs-header">
      <div class="rs-header-inner">
        <div class="rs-header-left">
          <div class="rs-status-dot-wrapper">
            <div class="rs-status-dot"></div>
          </div>
          <span class="rs-header-title">{{ t(locale, "resultTitle") }}</span
          ><span
            v-if="platformPresentation.id"
            data-testid="result-platform-badge"
            :data-platform="platformPresentation.id"
            :data-platform-builtin="
              platformPresentation.isBuiltin ? 'true' : 'false'
            "
            class="rs-header-badge rs-header-badge--platform"
            :class="{
              'rs-header-badge--platform-generic':
                !platformPresentation.isBuiltin,
            }"
            ><AppIcon :class="['fas', platformPresentation.icon]" /><span
              class="rs-header-badge-label"
              >{{ platformPresentation.label }}</span
            ></span
          ><span
            class="rs-header-badge"
            :class="'rs-header-badge--' + mediaTypeBadge.style"
            ><AppIcon :class="['fas', mediaTypeBadge.icon]" />{{
              mediaTypeBadge.text
            }}</span
          ><button
            v-if="subtitleTrackCount > 0 && !isYouTubeHelperBlocked"
            type="button"
            data-testid="result-subtitle-badge"
            class="rs-header-badge rs-header-badge--sub"
            @click="openSubtitlesTab"
          ><AppIcon class="fas fa-comment-dots" /><span>{{ locale === "en" ? `${subtitleTrackCount} Subtitles` : `${subtitleTrackCount} 字幕` }}</span></button>
        </div>
        <div class="rs-header-right">
          <span
            v-if="isExtensionConnected"
            data-testid="extension-connected-badge"
            class="rs-header-hint rs-header-hint--ready rs-header-hint--ext"
            :title="isYouTubeHelperReady ? headerStatusTitle : extConnectedTitleText"
            role="status"
            ><AppIcon
              class="fas fa-circle-check rs-header-hint-icon"
            /><span class="rs-header-hint-text">{{
              isYouTubeHelperReady
                ? headerStatusText
                : t(locale, "extConnected")
            }}</span></span
          ><button
            v-if="isExtensionOutdated"
            type="button"
            data-testid="extension-update-badge"
            class="rs-ext-update-pill"
            :title="extUpdateBadgeTitle"
            @click="emit('open-extension')"
            ><AppIcon class="fas fa-bolt rs-ext-update-pill-icon" /><span
              class="rs-ext-update-pill-text"
              >{{ extUpdateBadgeText }}</span
            ></button
          ><span
            v-if="!isExtensionConnected"
            class="rs-header-hint"
            :class="{ 'rs-header-hint--ready': isYouTubeHelperReady }"
            :title="headerStatusTitle"
            :role="isYouTubeHelperReady ? 'status' : undefined"
            ><AppIcon
              :class="[
                'fas',
                isYouTubeHelperReady ? 'fa-circle-check' : 'fa-link',
                'rs-header-hint-icon',
              ]"
            /><span class="rs-header-hint-text">{{
              headerStatusText
            }}</span></span
          ><button
            type="button"
            data-testid="result-new-parse-btn"
            class="rs-new-parse-btn"
            @click="emit('focus-input')"
          ><AppIcon class="fas fa-link" /><span>{{
              locale === "en" ? "Parse another" : "解析新链接"
            }}</span></button>
        </div>
      </div>
    </div>
    <div
      v-if="isExtensionOutdated"
      data-testid="extension-reload-banner"
      class="rs-ext-reload-banner"
      role="status"
    >
      <div class="rs-ext-reload-banner-copy">
        <AppIcon class="fas fa-redo rs-ext-reload-banner-icon" />
        <span>{{
          locale === "en"
            ? `Your loaded DokiTool extension (v${extensionBridgeState.version || "old"}) is behind v${effectiveLatestExtensionVersion}. Download the latest .zip, extract it over your original extension directory, then open chrome://extensions and click Reload.`
            : `检测到当前已加载的 DokiTool 扩展（v${extensionBridgeState.version || "旧版"}）低于最新版 v${effectiveLatestExtensionVersion}，请先下载新版 .zip 解压覆盖原扩展目录，再在 chrome://extensions 点击「刷新」即可生效。`
        }}</span>
      </div>
      <button
        type="button"
        class="rs-ext-reload-banner-btn"
        @click="emit('open-extension')"
      >
        {{ locale === "en" ? "Upgrade Guide" : "查看更新指引" }}
      </button>
    </div>
    <div v-if="playbackFailed" class="rs-playback-error" role="alert">
      <span>{{ t(locale, "playbackFailed") }}</span
      ><a
        v-if="originalPageUrl"
        :href="originalPageUrl"
        target="_blank"
        rel="noopener noreferrer"
        >{{ t(locale, "openOriginal") }}</a
      >
    </div>
    <div
      v-if="youtubeHelper?.status === 'login_required'"
      class="rs-yt-helper-alert"
      :data-yt-alert-kind="
        youtubeHelper?.retryable === false ? 'restricted_content' : 'egress_verification'
      "
      role="alert"
    >
      <div class="rs-yt-helper-alert-title">
        <AppIcon class="fas fa-exclamation-triangle" />
        <span>{{
          youtubeHelper?.retryable === false
            ? locale === "en"
              ? "This YouTube video requires sign-in (age-restricted, members-only, or private)."
              : "该 YouTube 视频受账号或权限限制，零 Cookie 模式暂不支持解析"
            : locale === "en"
              ? "YouTube requested verification for your current network exit. Switch nodes and retry."
              : "当前网络出口被 YouTube 要求验证，请更换节点后重试"
        }}</span>
      </div>
      <p class="rs-yt-helper-alert-desc">
        {{
          youtubeHelper?.retryable === false
            ? locale === "en"
              ? "DokiTool stays strictly zero-cookie and never asks for YouTube sign-in or cookies. Open the original link on YouTube to view this video."
              : "本站与 Chrome 扩展均坚持零 Cookie 匿名边界，不支持解析受年龄、会员或私密权限限制的视频，请直接打开原视频观看。"
            : locale === "en"
              ? "DokiTool server and the Chrome extension are working normally; YouTube requested anonymous verification for your current local or proxy network exit IP. DokiTool stays cookie-free and never asks for YouTube sign-in — switch to an unblocked network node and parse again."
              : "DokiTool 服务端与 Chrome 扩展工作正常，本次拦截来自您当前本地或代理网络出口 IP 被 YouTube 触发匿名验证。本站坚持零 Cookie 匿名边界，无需登录 YouTube 账号，请切换至未被风控的网络节点后重新点击解析。"
        }}
      </p>
    </div>
    <div
      v-if="mediaWarnings.length"
      data-testid="result-warnings-banner"
      class="rs-warning-banner"
      role="alert"
    >
      <div
        v-for="(warn, idx) in mediaWarnings"
        :key="`${warn.code}-${warn.itemId || idx}`"
        class="rs-warning-banner-item"
        :data-warning-code="warn.code"
      >
        <div class="rs-warning-banner-title">
          <AppIcon class="fas fa-exclamation-triangle rs-warning-banner-icon" />
          <span>{{ warn.title }}</span>
        </div>
        <p class="rs-warning-banner-desc">{{ warn.message }}</p>
      </div>
    </div>
    <div
      class="rs-main"
      :class="{ 'rs-main--align-details': hasDetailsBaseline }"
      :style="detailsLayoutStyle"
    >
      <div class="rs-media-col">
        <ResultVideoStageCard
          :has-video="Boolean(hasVideo)"
          :is-multi="Boolean(isMulti)"
          :is-mobile="effectiveIsMobile"
          :align-details="hasDetailsBaseline"
          :locale="locale"
          :platform="resultData?.platform"
          :disable-video-preload="Boolean(youtubeHelper)"
          :current-item="currentItem"
          :active-variant="activeVariant"
          :active-video-url="activeVideoUrl"
          :copy-video-url="copyVideoUrl"
          :player-key="playerKey"
          :main-poster-url="mainPosterUrl"
          :cover-url="rawCoverUrl"
          :is-cover-referer-blocked="isCoverRefererBlocked"
          :player-quality-tag-text="playerQualityTagText"
          :primary-download-label="primaryDownloadLabel"
          :is-resolving="Boolean(isResolving)"
          :can-refresh-item="Boolean(currentItem && currentItem.state !== 'unavailable' && (currentItem.resolve_url || resultData?.refresh_url))"
          :target-message="targetMessage"
          :downloadable-count="downloadableQualityOptions.length"
          :is-you-tube-helper-install-required="isYouTubeHelperInstallRequired"
          :yt-helper-modal-dismissed="ytHelperModalDismissed"
          :needs-quality-selection="needsQualitySelection"
          :is-active-you-tube-split-video="isActiveYouTubeSplitVideo"
          :is-active-you-tube-audio-only="isActiveYouTubeAudioOnly"
          :is-active-extension-dash-mux="isActiveExtensionDashMux"
          :is-active-referer-protected-video="isActiveRefererProtectedWhitelisted"
          :is-extension-connected="isExtensionConnected"
          :is-you-tube-helper-blocked="isYouTubeHelperBlocked"
          :is-target-blocked="isTargetBlocked"
          :selected-count="selectedCount"
          :batch-zip-available="batchZipAvailable"
          :batch-zip-blocked-hint="batchZipBlockedHint"
          :pre-action-delivery-hint="preActionDeliveryHint"
          :pre-action-offer-extension="preActionOfferExtension"
          :visible-videos="visibleVideos"
          :current-index="currentIndex"
          :selected-set="selection.selectedSet.value"
          :selected-total="selectedTotal"
          :collections="collections"
          :active-collection="activeCollection"
          :resolving-ids="resolvingIds"
          :selection="selection"
          @playback-error="updatePlaybackStatus($event, true)"
          @playback-loaded="updatePlaybackStatus($event, false)"
          @duration-detected="handleDurationDetected"
          @mark-image-broken="markImageBroken"
          @open-quality-picker="openQualityPicker(false)"
          @open-yt-helper-modal="openYtHelperModal"
          @open-extension="emit('open-extension')"
          @refresh-item="emit('refresh-item', $event)"
          @primary-download="handlePrimaryDownloadClick"
          @download-selected="emit('download-selected')"
          @download-all-videos="emit('download-all-videos')"
          @download-selected-zip="emit('download-selected-zip', $event)"
          @download-cover="emit('download-cover', $event)"
          @copy-url="emit('copy-url', $event)"
          @select-video="emit('select-video', $event)"
          @toggle-video="emit('toggle-video', $event)"
          @select-all-videos="emit('select-all-videos')"
          @clear-selection="emit('clear-selection')"
          @select-collection="emit('select-collection', $event)"
        />

        <ResultGalleryCard
          v-if="hasImages"
          :image-items="imageItems"
          :locale="locale"
          :is-mobile="effectiveIsMobile"
          :selection="selection"
          :result-version="resultVersion"
          :suspend-keys="false"
          :safe-image-url="safeImageUrl"
          :batch-action-hint="galleryBatchHint"
          :batch-offer-extension="galleryOfferExtension"
          :is-extension-connected="isExtensionConnected"
          @download-images="emit('download-images')"
          @download-image="emit('download-image', $event)"
          @mark-image-broken="markImageBroken"
          @modal-open-change="onImageModalOpenChange"
          @open-extension="emit('open-extension')"
        />

        <ResultLivePhotoCard
          v-if="hasLivePhotos"
          :live-items="liveItems"
          :locale="locale"
          :is-mobile="effectiveIsMobile"
          :selection="selection"
          :result-version="resultVersion"
          :safe-image-url="safeImageUrl"
          :batch-action-hint="liveBatchHint"
          :batch-offer-extension="liveOfferExtension"
          :is-extension-connected="isExtensionConnected"
          @select-live-quality="handleSelectLiveQuality"
          @download-live-video="emit('download-live-video', $event)"
          @download-live-cover="emit('download-live-cover', $event)"
          @download-all-live="emit('download-all-live')"
          @download-all-live-covers="emit('download-all-live-covers')"
          @mark-image-broken="markImageBroken"
          @open-extension="emit('open-extension')"
        />
      </div>

      <ResultDetailsSidebar
        ref="sidebarRef"
        v-model:active-tab="activeTab"
        :result-data="resultData"
        :locale="locale"
        :is-mobile="effectiveIsMobile"
        :current-item="currentItem"
        :active-variant="activeVariant"
        :metadata="metadata"
        :attachments="attachments"
        :has-backup="hasBackup"
        :is-you-tube-helper-blocked="isYouTubeHelperBlocked"
        :can-align-base="canAlignBase"
        :align-details="hasDetailsBaseline"
        :media-identity="mediaIdentity"
        :format-number="formatNumber"
        :format-duration="formatDuration"
        :safe-image-url="safeImageUrl"
        :display-variant-label="displayVariantLabel"
        :format-option-size="formatOptionSize"
        :quality-options="qualityOptions"
        :downloadable-count="downloadableQualityOptions.length"
        :other-quality-options="otherQualityOptions"
        :has-hidden-quality-variants="hasHiddenQualityVariants"
        :show-all-quality-variants="showAllQualityVariants"
        :unavailable-quality-reason="unavailableQualityReason"
        :higher-quality-notice="higherQualityNotice"
        :is-bilibili="hasMuxVariants"
        :is-multi="Boolean(isMulti)"
        :is-extension-connected="isExtensionConnected"
        :bilibili-dash-summary="bilibiliDashSummary"
        :detected-duration-seconds="detectedDurationSeconds"
        :quality-preference="webQualityPreference"
        @toggle-show-all-qualities="
          showAllQualityVariants = !showAllQualityVariants
        "
        @select-quality="selectQuality"
        @update-quality-preference="updateWebQualityPreference"
        @open-extension="emit('open-extension')"
        @copy-text="copyToClipboard"
        @copy-url="emit('copy-url', $event)"
        @download-music="emit('download-music', $event)"
        @mark-image-broken="markImageBroken"
        @baseline-change="onBaselineChange"
      />
    </div>

    <div
      v-if="(!isExtensionConnected || !canExtensionDashMux) && extInstallMuxSummary"
      class="rs-ext-hint"
      data-testid="extension-install-hint"
    >
      <span class="rs-ext-hint-text">
        {{
          isExtensionConnected && !canExtensionDashMux
            ? locale === "en"
              ? "Your connected DokiTool extension version does not support local lossless muxing — upgrade to the latest version to unlock HD streams."
              : "当前已连接的 DokiTool 扩展版本暂不支持本地无损合流，请升级至最新版以解锁高画质视频。"
            : extInstallHintText
        }}
      </span>
      <button
        type="button"
        class="rs-ext-hint-link"
        data-extension-install-cta
        @click="emit('open-extension')"
      >
        {{
          effectiveIsMobile
            ? locale === "en"
              ? "Desktop Chrome Extension Guide"
              : "查看桌面端扩展指南"
            : isExtensionConnected && !canExtensionDashMux
              ? locale === "en"
                ? "Upgrade Chrome Extension"
                : "升级 Chrome 官方扩展"
              : t(locale, "extInstallHintCta")
        }}
      </button>
    </div>

    <CapabilityUpgradeNotice
      :open="ytHelperModalOpen"
      :is-client-mounted="isClientMounted"
      :avoid-bottom-right="hasDownloads"
      mode="client_session"
      :youtube-helper="youtubeHelper"
      :latest-extension-version="effectiveLatestExtensionVersion"
      :locale="locale"
      @close="closeYtHelperModal"
      @open-extension="emit('open-extension')"
    />
  </section>
</template>

<style scoped>
.rs {
  --c-accent: var(--dt-accent-text, #4338ca);
  --c-accent-solid: var(--dt-accent-solid, #4f46e5);
  --c-accent-light: #6366f1;
  --c-accent-dark: var(--dt-accent-text-strong, #3730a3);
  --c-accent-2: #6d28d9;
  --c-accent-3: var(--dt-pink-text, #be185d);
  --c-accent-4: #db2777;
  --c-success: var(--dt-success, #047857);
  --c-success-light: #10b981;
  --c-danger: var(--dt-danger, #b91c1c);
  --c-danger-light: #ef4444;
  --c-warn: var(--dt-warning, #92400e);
  --c-warn-light: #d97706;
  --c-info: #0e7490;
  --c-bg: var(--dt-bg-surface, #ffffff);
  --c-bg-2: var(--dt-bg-subtle, #f8fafc);
  --c-bg-3: var(--dt-bg-elevated, #f1f5f9);
  --c-bg-soft: var(--dt-bg-elevated, #f1f5f9);
  --c-bg-elevated: var(--dt-bg-surface, #ffffff);
  --c-fg: var(--dt-text-primary, #0f172a);
  --c-fg-2: var(--dt-text-secondary, #334155);
  --c-fg-3: var(--dt-text-muted, #526277);
  --c-fg-4: #94a3b8;
  --c-border: var(--dt-border, rgba(15, 23, 42, 0.1));
  --c-border-2: rgba(15, 23, 42, 0.08);
  --c-border-light: #f8fafc;
  --sh-sm: var(--dt-shadow-card, 0 1px 3px rgba(15, 23, 42, 0.06));
  --sh-md: 0 4px 12px rgba(15, 23, 42, 0.06);
  --sh-lg: 0 8px 24px rgba(15, 23, 42, 0.08);
  --sh-xl: 0 12px 32px rgba(15, 23, 42, 0.1);
  --r-sm: 0.5rem;
  --r-md: 0.75rem;
  --r-lg: 0.875rem;
  --r-xl: 1rem;
  --r-2xl: 1.25rem;
  --r-full: 9999px;
  --t-fast: 150ms cubic-bezier(0.22, 1, 0.36, 1);
  --t-base: 180ms cubic-bezier(0.22, 1, 0.36, 1);
  --content-max: 1320px;
  --sidebar-w: 380px;
  --sidebar-w-xl: 420px;
  --gap: 1.25rem;

  max-width: var(--content-max);
  margin: 0 auto 3.5rem;
  font-family: inherit;
  color: var(--c-fg);
  padding: 0.5rem 0;
}

.dark .rs {
  --c-accent: #a5b4fc;
  --c-accent-solid: #4f46e5;
  --c-accent-light: #c7d2fe;
  --c-accent-dark: #c7d2fe;
  --c-accent-2: #a78bfa;
  --c-accent-3: #f472b6;
  --c-accent-4: #f9a8d4;
  --c-success: #34d399;
  --c-danger: #f87171;
  --c-warn: #fbbf24;
  --c-info: #67e8f9;
  --c-bg: #0b1120;
  --c-bg-2: #11192c;
  --c-bg-3: #17223b;
  --c-bg-soft: #17223b;
  --c-bg-elevated: #11192c;
  --c-fg: #f1f5f9;
  --c-fg-2: #cbd5e1;
  --c-fg-3: #94a3b8;
  --c-fg-4: #64748b;
  --c-border: rgba(148, 163, 184, 0.16);
  --c-border-2: rgba(148, 163, 184, 0.12);
  --c-border-light: rgba(148, 163, 184, 0.16);
  --sh-sm: none;
  --sh-md: none;
  --sh-lg: none;
  --sh-xl: none;
}

.rs-header {
  position: relative;
  margin-bottom: 1rem;
  border-radius: var(--r-xl);
  background: var(--c-bg-elevated);
  border: 1px solid var(--c-border);
  box-shadow: var(--sh-sm);
}
.rs-header-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.625rem;
  padding: 0.75rem 1rem;
}
.rs-header-left,
.rs-header-right {
  display: flex;
  align-items: center;
  gap: 0.5rem 0.625rem;
  flex-wrap: wrap;
}
.rs-header-left {
  min-width: 0;
}
.rs-status-dot-wrapper {
  width: 0.75rem;
  height: 0.75rem;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.rs-status-dot {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background: var(--c-success);
}
.rs-header-title {
  font-size: 0.875rem;
  font-weight: 700;
  color: var(--c-fg);
}
.rs-header-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.22rem 0.6rem;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
  white-space: nowrap;
  transition: background-color var(--t-fast), border-color var(--t-fast);
}
.rs-header-badge-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-header-badge--platform {
  background: var(--c-bg-3);
  color: var(--c-fg-2);
  border: 1px solid var(--c-border);
  max-width: 11rem;
}
.rs-header-badge--platform-generic {
  background: rgba(14, 116, 144, 0.1);
  color: #0e7490;
  border: 1px solid rgba(14, 116, 144, 0.26);
}
.rs-header-badge--video {
  background: var(--dt-accent-soft, rgba(79, 70, 229, 0.08));
  color: var(--c-accent);
  border: 1px solid var(--dt-accent-border, rgba(79, 70, 229, 0.24));
}
.rs-header-badge--audio {
  background: var(--dt-success-soft, rgba(5, 150, 105, 0.11));
  color: var(--c-success);
  border: 1px solid var(--dt-success-border, rgba(5, 150, 105, 0.28));
}
.rs-header-badge--image {
  background: var(--dt-pink-soft, rgba(219, 39, 119, 0.09));
  color: var(--c-accent-3);
  border: 1px solid var(--dt-pink-border, rgba(219, 39, 119, 0.24));
}
.rs-header-badge--live {
  background: var(--dt-danger-soft, rgba(220, 38, 38, 0.09));
  color: var(--c-danger);
  border: 1px solid var(--dt-danger-border, rgba(220, 38, 38, 0.28));
}
.rs-header-badge--sub {
  background: var(--dt-accent-soft, rgba(79, 70, 229, 0.08));
  color: var(--c-accent);
  border: 1px solid var(--dt-accent-border, rgba(79, 70, 229, 0.24));
  cursor: pointer;
  font-family: inherit;
}
.rs-header-badge--sub:hover {
  background: var(--dt-accent-soft-strong, rgba(79, 70, 229, 0.14));
}
.dark .rs-header-badge--platform-generic {
  background: rgba(34, 211, 238, 0.14);
  color: #67e8f9;
  border-color: rgba(34, 211, 238, 0.3);
}
.rs-header-hint {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.28rem 0.65rem;
  background: var(--c-bg-3);
  border-radius: 999px;
  border: 1px solid var(--c-border);
}
.rs-header-hint-icon {
  font-size: 0.65rem;
  color: var(--c-accent);
}
.rs-header-hint-text {
  font-size: 0.72rem;
  color: var(--c-fg-3);
  display: flex;
  align-items: center;
  gap: 0.25rem;
}
.rs-header-hint--ready {
  background: var(--dt-success-soft, rgba(5, 150, 105, 0.11));
  border-color: var(--dt-success-border, rgba(5, 150, 105, 0.28));
}
.rs-header-hint--ready .rs-header-hint-icon {
  color: var(--c-success);
}
.rs-header-hint--ready .rs-header-hint-text {
  color: var(--c-fg-2);
  font-weight: 600;
}
.rs-new-parse-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.3rem 0.65rem;
  border-radius: 999px;
  border: 1px solid var(--c-border);
  background: var(--c-bg-2);
  color: var(--c-fg-2);
  font-family: inherit;
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color var(--t-fast), color var(--t-fast), background-color var(--t-fast);
}
.rs-new-parse-btn:hover {
  border-color: var(--c-accent);
  color: var(--c-accent);
  background: var(--dt-accent-soft, rgba(79, 70, 229, 0.08));
}
.rs-new-parse-btn:focus-visible {
  outline: 2px solid var(--c-accent-solid);
  outline-offset: 2px;
}
.rs-ext-update-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.28rem 0.65rem;
  border-radius: 999px;
  border: 1px solid var(--dt-warning-border, rgba(217, 119, 6, 0.28));
  background: var(--dt-warning-soft, rgba(217, 119, 6, 0.11));
  color: var(--c-warn);
  font-family: inherit;
  font-size: 0.72rem;
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--t-fast), border-color var(--t-fast);
}
.rs-ext-update-pill:hover {
  background: rgba(217, 119, 6, 0.18);
  border-color: rgba(217, 119, 6, 0.45);
}
.rs-ext-update-pill:focus-visible {
  outline: 2px solid var(--c-warn);
  outline-offset: 2px;
}
.rs-ext-update-pill-icon {
  font-size: 0.625rem;
}

.rs-playback-error {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;
  margin-bottom: 1rem;
  padding: 0.8rem 1rem;
  border: 1px solid var(--dt-warning-border, rgba(217, 119, 6, 0.35));
  border-radius: 0.875rem;
  background: #fffbeb;
  color: #92400e;
  font-size: 0.875rem;
  line-height: 1.55;
}
.rs-playback-error a {
  color: inherit;
  font-weight: 600;
  text-decoration: underline;
}
.dark .rs-playback-error {
  background: #221c12;
  color: #fde68a;
  border-color: rgba(251, 191, 36, 0.32);
}

.rs-main {
  display: grid;
  grid-template-columns: 1fr;
  gap: var(--gap);
  align-items: start;
}
@media (min-width: 768px) {
  .rs-main {
    gap: 1.5rem;
  }
}
@media (min-width: 1040px) {
  .rs-main {
    grid-template-columns: 1fr var(--sidebar-w);
  }
  .rs-main--align-details .rs-media-col {
    height: var(--rs-details-column-height);
    min-height: 0;
  }
}
@media (min-width: 1300px) {
  .rs-main {
    grid-template-columns: 1fr var(--sidebar-w-xl);
  }
}

.rs-media-col {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--gap);
}

.rs-ext-hint {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.9rem;
  font-size: 0.78rem;
  line-height: 1.5;
  color: var(--c-fg-3);
}
.rs-ext-hint-link {
  border: 0;
  padding: 0;
  background: none;
  color: var(--c-accent);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.rs-ext-hint-link:hover {
  color: var(--c-accent-dark);
}
.rs-ext-hint-link:focus-visible {
  outline: 2px solid var(--c-accent-solid);
  outline-offset: 2px;
  border-radius: 3px;
}

@media (max-width: 480px) {
  .rs {
    padding: 0;
    margin-bottom: 2.5rem;
    --gap: 1rem;
  }
  .rs-header {
    border-radius: var(--r-md);
  }
  .rs-header-inner {
    padding: 0.65rem 0.75rem;
  }
}

.rs-yt-helper-alert {
  margin-bottom: 1rem;
  padding: 0.9rem 1.1rem;
  border-radius: var(--r-xl);
  border: 1px solid var(--dt-danger-border, rgba(220, 38, 38, 0.28));
  background: var(--dt-danger-soft, rgba(220, 38, 38, 0.08));
}
.rs-yt-helper-alert-title {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-weight: 700;
  color: var(--c-danger);
  margin-bottom: 0.35rem;
}
.rs-yt-helper-alert-desc {
  margin: 0;
  font-size: 0.875rem;
  color: var(--c-fg-2);
  line-height: 1.55;
}
.rs-warning-banner {
  margin-bottom: 1rem;
  padding: 0.85rem 1.1rem;
  border-radius: var(--r-xl);
  border: 1px solid var(--dt-warning-border, rgba(217, 119, 6, 0.32));
  background: var(--dt-warning-soft, rgba(217, 119, 6, 0.1));
  color: var(--c-fg);
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}
.rs-warning-banner-title {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.875rem;
  font-weight: 700;
  color: var(--c-warn);
}
.rs-warning-banner-icon {
  flex-shrink: 0;
}
.rs-warning-banner-desc {
  margin: 0;
  font-size: 0.85rem;
  color: var(--c-fg-2);
  line-height: 1.55;
}
.rs-ext-reload-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
  margin-bottom: 1rem;
  padding: 0.75rem 1rem;
  border-radius: var(--r-xl);
  border: 1px solid var(--dt-warning-border, rgba(217, 119, 6, 0.35));
  background: var(--dt-warning-soft, rgba(217, 119, 6, 0.1));
  color: var(--c-fg);
  font-size: 0.85rem;
  line-height: 1.5;
}
.rs-ext-reload-banner-copy {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex: 1;
  min-width: 220px;
}
.rs-ext-reload-banner-icon {
  color: var(--c-warn);
  flex-shrink: 0;
}
.rs-ext-reload-banner-btn {
  padding: 0.375rem 0.85rem;
  border-radius: var(--r-full);
  border: 1px solid rgba(180, 83, 9, 0.45);
  background-color: #b45309;
  color: #ffffff;
  font-size: 0.8rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--t-fast);
}
.rs-ext-reload-banner-btn:hover {
  background-color: #92400e;
}
</style>

<style src="./result/resultShared.css"></style>
