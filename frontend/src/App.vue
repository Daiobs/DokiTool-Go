<script setup>
import {
  computed,
  defineAsyncComponent,
  getCurrentScope,
  h,
  inject,
  markRaw,
  nextTick,
  ref,
  shallowRef,
  onMounted,
  onUnmounted,
  watch,
} from "vue";
import { useVideoStore } from "./stores/video";
import HeaderNav from "./components/HeaderNav.vue";
import HeroSection from "./components/HeroSection.vue";
import PlatformGrid from "./components/PlatformGrid.vue";
import TutorialSection from "./components/TutorialSection.vue";
import FaqSection from "./components/FaqSection.vue";
import FooterSection from "./components/FooterSection.vue";
import { useVideoParser } from "./composables/useVideoParser";
import {
  MODAL_VERSION_CHECK_COOLDOWN_MS,
  VISIBILITY_VERSION_CHECK_COOLDOWN_MS,
  useExtensionRuntime,
} from "./composables/useExtensionRuntime";
import { buildExtensionDownloadFilename } from "./core/extensionRelease";
import { refreshPlatformCatalog } from "./utils/platforms";
import {
  homeInitialStateKey,
  isInAppBrowser,
  isMobileBrowser,
  readBrowserPreferences,
  readStoredLocalePreference,
  persistPreference,
} from "./ssr/initialState";
import {
  buildBatchRoutePath,
  buildExtensionRoutePath,
  buildRoutePath,
  isCorePlatformId,
  normalizeAppLocale,
  parseAppRoute,
} from "./seo/routes";
let seoHeadMetaModule;
const loadSeoHeadMeta = () =>
  (seoHeadMetaModule ??= import("./seo/headMeta").catch((error) => {
    seoHeadMetaModule = undefined;
    throw error;
  }));
import {
  isSafeLocalAssetChunkUrl,
  loadPlatformLanding,
} from "./seo/platformLandingLoader";

const initialState = inject(homeInitialStateKey, {
  prerendered: false,
  locale: "zh-CN",
  isDark: false,
  inputUrl: "",
  batchInputText: "",
  routeKind: "home",
  platformId: null,
  platformLanding: null,
  platformLandingComponent: null,
  platformLandingLoadFailed: false,
  extensionGuideComponent: null,
  extensionGuideLoadFailed: false,
  extensionSha256: null,
  extensionZipBytes: null,
  batchPageComponent: null,
  batchPageLoadFailed: false,
});
const isReady = ref(!initialState.prerendered);
const showInAppBanner = ref(false);
const isMobile = ref(false);

// Decorative ambient background canvas: defer out of the initial JS bundle and SSR HTML.
const ParticlesCanvas = defineAsyncComponent(
  () => import("./components/ParticlesCanvas.vue"),
);

// Share the preload with the async component, but allow a later parse to retry
// after a transient chunk-loading failure.
let resultSectionModule;
const loadResultSection = () =>
  (resultSectionModule ??= import("./components/ResultSection.vue").catch(
    (error) => {
      resultSectionModule = undefined;
      throw error;
    },
  ));
const ResultSection = defineAsyncComponent({
  loader: loadResultSection,
  loadingComponent: {
    setup: () => () =>
      h(
        "p",
        {
          role: "status",
          class: "py-6 text-center text-sm text-slate-500 dark:text-slate-400",
        },
        locale.value === "en" ? "Preparing the result…" : "正在显示解析结果…",
      ),
  },
  errorComponent: {
    setup: () => () =>
      h(
        "p",
        {
          role: "alert",
          class: "py-6 text-center text-sm text-rose-600 dark:text-rose-400",
        },
        locale.value === "en"
          ? "The result could not be displayed. Please parse again."
          : "结果暂时无法显示，请重新解析。",
      ),
  },
});

const ToastContainer = defineAsyncComponent(() =>
  import("./components/ToastContainer.vue"),
);
let extensionModalModule;
const loadExtensionModal = () =>
  (extensionModalModule ??= import("./components/ExtensionDownloadModal.vue").catch(
    (error) => {
      extensionModalModule = undefined;
      throw error;
    },
  ));
const ExtensionDownloadModal = defineAsyncComponent({
  loader: loadExtensionModal,
  errorComponent: {
    setup: () => () =>
      h(
        "div",
        {
          role: "dialog",
          "aria-modal": "true",
          class:
            "fixed inset-0 z-[10000] flex items-center justify-center bg-slate-900/60 p-4",
          onClick: (e) => {
            if (e.target === e.currentTarget) showExtensionModal.value = false;
          },
        },
        h(
          "div",
          {
            class:
              "w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 text-center shadow-2xl dark:border-slate-700 dark:bg-slate-900",
          },
          [
            h(
              "p",
              { class: "text-sm text-slate-700 dark:text-slate-200" },
              locale.value === "en"
                ? "Site assets were updated. Refresh this page or download the extension package directly."
                : "页面资源已更新，请刷新页面或直接下载 Chrome 扩展包。",
            ),
            h("div", { class: "mt-4 flex justify-center gap-2" }, [
              h(
                "a",
                {
                  href: "/helper/dokitool-chrome-extension.zip",
                  download: buildExtensionDownloadFilename(
                    latestExtensionVersion.value,
                  ),
                  class:
                    "rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-700",
                },
                locale.value === "en" ? "Download (.zip)" : "直接下载扩展包 (.zip)",
              ),
              h(
                "button",
                {
                  type: "button",
                  class:
                    "rounded-lg border border-slate-300 px-3.5 py-2 text-xs font-medium text-slate-700 dark:border-slate-600 dark:text-slate-200",
                  onClick: () => {
                    showExtensionModal.value = false;
                  },
                },
                locale.value === "en" ? "Close" : "关闭",
              ),
            ]),
          ],
        ),
      ),
  },
});
const showExtensionModal = ref(false);
let feedbackModalModule;
const loadFeedbackModal = () =>
  (feedbackModalModule ??= import("./components/FeedbackModal.vue").catch(
    (error) => {
      feedbackModalModule = undefined;
      throw error;
    },
  ));
const FeedbackModal = defineAsyncComponent({
  loader: loadFeedbackModal,
  errorComponent: {
    setup: () => () =>
      h(
        "div",
        {
          role: "dialog",
          "aria-modal": "true",
          class:
            "fixed inset-0 z-[10000] flex items-center justify-center bg-slate-900/60 p-4",
          onClick: (e) => {
            if (e.target === e.currentTarget) showFeedbackModal.value = false;
          },
        },
        h(
          "div",
          {
            class:
              "w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 text-center shadow-2xl dark:border-slate-700 dark:bg-slate-900",
          },
          [
            h(
              "p",
              { class: "text-sm text-slate-700 dark:text-slate-200" },
              locale.value === "en"
                ? "Site assets were updated. Refresh this page to open the feedback dialog."
                : "页面资源已更新，请刷新页面后重新打开问题反馈窗口。",
            ),
            h(
              "button",
              {
                type: "button",
                class:
                  "mt-4 rounded-lg border border-slate-300 px-3.5 py-2 text-xs font-medium text-slate-700 dark:border-slate-600 dark:text-slate-200",
                onClick: () => {
                  showFeedbackModal.value = false;
                },
              },
              locale.value === "en" ? "Close" : "关闭",
            ),
          ],
        ),
      ),
  },
});
const showFeedbackModal = ref(false);
let downloadCardModule;
const loadDownloadCard = () =>
  (downloadCardModule ??= import("./components/DownloadCard.vue").catch(
    (error) => {
      downloadCardModule = undefined;
      throw error;
    },
  ));
const DownloadCard = defineAsyncComponent({
  loader: loadDownloadCard,
  errorComponent: {
    setup: () => () =>
      h(
        "div",
        {
          role: "alert",
          "data-download-card-fallback": "true",
          class:
            "fixed bottom-4 right-4 z-50 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900 shadow-xl dark:border-amber-700/70 dark:bg-amber-950 dark:text-amber-100",
        },
        [
          h(
            "p",
            { class: "leading-relaxed" },
            locale.value === "en"
              ? "Download panel assets updated. Reload the page or check your browser downloads list."
              : "下载面板资源已更新，请刷新页面或直接查看浏览器下载列表。",
          ),
          h(
            "button",
            {
              type: "button",
              class:
                "mt-2 rounded-lg bg-amber-600 px-3 py-1 text-xs font-medium text-white hover:bg-amber-700",
              onClick: reloadCurrentPage,
            },
            locale.value === "en" ? "Reload page" : "刷新页面",
          ),
        ],
      ),
  },
});
const AsyncPlatformLandingSection = defineAsyncComponent(
  () => import("./components/PlatformLandingSection.vue"),
);
const AsyncExtensionGuidePage = defineAsyncComponent(
  () => import("./components/ExtensionGuidePage.vue"),
);
const AsyncBatchParsePage = defineAsyncComponent(
  () => import("./components/BatchParsePage.vue"),
);
const preloadedPlatformLandingComponent = shallowRef(
  initialState.platformLandingComponent
    ? markRaw(initialState.platformLandingComponent)
    : null,
);
const activePlatformLandingComponent = computed(
  () => preloadedPlatformLandingComponent.value || AsyncPlatformLandingSection,
);
const preloadedExtensionGuideComponent = shallowRef(
  initialState.extensionGuideComponent
    ? markRaw(initialState.extensionGuideComponent)
    : null,
);
const activeExtensionGuideComponent = computed(
  () => preloadedExtensionGuideComponent.value || AsyncExtensionGuidePage,
);
const preloadedBatchParseComponent = shallowRef(
  initialState.batchPageComponent
    ? markRaw(initialState.batchPageComponent)
    : null,
);
const activeBatchParseComponent = computed(
  () => preloadedBatchParseComponent.value || AsyncBatchParsePage,
);
const activePlatformId = ref(
  isCorePlatformId(initialState.platformId) ? initialState.platformId : null,
);
const activeRouteKind = ref(
  initialState.routeKind === "extension"
    ? "extension"
    : initialState.routeKind === "batch"
      ? "batch"
      : activePlatformId.value
        ? "platform"
        : "home",
);
const platformLanding = shallowRef(initialState.platformLanding ?? null);
const platformLandingLoadFailed = ref(
  Boolean(initialState.platformLandingLoadFailed),
);
const extensionGuideLoadFailed = ref(
  Boolean(initialState.extensionGuideLoadFailed),
);
const batchPageLoadFailed = ref(Boolean(initialState.batchPageLoadFailed));
const initialBatchInput = ref(initialState.batchInputText || "");
const platformLandingRetrying = ref(false);
let platformLandingRetryCount = 0;
let platformLandingSectionBareFailed = Boolean(
  initialState.platformLandingLoadFailed,
);
let extensionGuideBareFailed = Boolean(initialState.extensionGuideLoadFailed);
let batchPageBareFailed = Boolean(initialState.batchPageLoadFailed);
let routeNavSeq = 0;

const getFallbackCatalogChunk = (targetLocale) => {
  const perLocale = initialState.platformLandingChunks?.[targetLocale];
  if (isSafeLocalAssetChunkUrl(perLocale)) return perLocale;
  if (
    targetLocale === initialState.locale &&
    isSafeLocalAssetChunkUrl(initialState.platformLandingChunk)
  ) {
    return initialState.platformLandingChunk;
  }
  return null;
};

const importPlatformLandingSection = async (retryAttempt = 0) => {
  const sectionChunk = initialState.platformLandingSectionChunk;
  const shouldBypass =
    (retryAttempt > 0 || platformLandingSectionBareFailed) &&
    isSafeLocalAssetChunkUrl(sectionChunk);
  if (shouldBypass) {
    const attempt =
      retryAttempt > 0 ? retryAttempt : ++platformLandingRetryCount;
    return import(/* @vite-ignore */ `${sectionChunk}?retry=${attempt}`);
  }
  try {
    return await import("./components/PlatformLandingSection.vue");
  } catch (error) {
    platformLandingSectionBareFailed = true;
    throw error;
  }
};

const importExtensionGuidePage = async (retryAttempt = 0) => {
  const guideChunk = initialState.extensionGuideChunk;
  const shouldBypass =
    (retryAttempt > 0 || extensionGuideBareFailed) &&
    isSafeLocalAssetChunkUrl(guideChunk);
  if (shouldBypass) {
    const attempt =
      retryAttempt > 0 ? retryAttempt : ++platformLandingRetryCount;
    return import(/* @vite-ignore */ `${guideChunk}?retry=${attempt}`);
  }
  try {
    return await import("./components/ExtensionGuidePage.vue");
  } catch (error) {
    extensionGuideBareFailed = true;
    throw error;
  }
};

const importBatchParsePage = async (retryAttempt = 0) => {
  const batchChunk = initialState.batchPageChunk;
  const shouldBypass =
    (retryAttempt > 0 || batchPageBareFailed) &&
    isSafeLocalAssetChunkUrl(batchChunk);
  if (shouldBypass) {
    const attempt =
      retryAttempt > 0 ? retryAttempt : ++platformLandingRetryCount;
    return import(/* @vite-ignore */ `${batchChunk}?retry=${attempt}`);
  }
  try {
    return await import("./components/BatchParsePage.vue");
  } catch (error) {
    batchPageBareFailed = true;
    throw error;
  }
};

const videoStore = useVideoStore();
const hasShownToast = ref(false);
watch(
  () => videoStore.toasts.length,
  (len) => {
    if (len > 0) hasShownToast.value = true;
  },
  { flush: "sync", immediate: true },
);
const isDark = ref(initialState.isDark);

const isDownloading = computed(() =>
  videoStore.downloads.some((task) =>
    ["queued", "preparing", "downloading"].includes(task.status),
  ),
);
const hasDownloads = computed(() => videoStore.downloads.length > 0);
const locale = ref(initialState.locale);
const handleParserToast = (message, type = "info", duration = 3000) => {
  // HeroSection renders parse errors inline right under the input box; suppress duplicate floating error toasts.
  if (type === "error" && activeRouteKind.value !== "extension") return;
  videoStore.addToast(message, type, duration);
};

const {
  inputUrl,
  parseError,
  parseErrorCode,
  parseErrorStatus,
  parseErrorRetryable,
  parseErrorRetryAfter,
  parseStatusText,
  retryCooldownSeconds,
  currentPlatform,
  platformMismatchDetected,
  extensionErrorAction,
  desktopExtensionGuide,
  parseButton,
  parseVideo,
  switchToAllAndRetry,
  cancelParse,
  selectPlatform,
  resolveItem,
} = useVideoParser({
  videoStore,
  locale,
  showToast: handleParserToast,
});
inputUrl.value = initialState.inputUrl;

const showToast = (message, type = "success", duration = 3000) => {
  videoStore.addToast(message, type, duration);
};

const resolveSelectedItem = async (item) => {
  const refreshUrl = videoStore.resultData?.refresh_url?.trim() || "";
  if (
    !item ||
    item.state === "unavailable" ||
    (!item.resolve_url && !refreshUrl) ||
    videoStore.resolvingItems.has(item.id)
  )
    return;
  const version = videoStore.resultVersion;
  videoStore.setResolving(item.id, true);
  try {
    const resolved = await resolveItem(item, undefined, {
      ...(refreshUrl ? { refreshUrl } : {}),
    });
    videoStore.replaceItem(resolved, version);
  } catch (error) {
    if (videoStore.resultVersion === version)
      showToast(
        error.message || (locale.value === "en" ? "Parse failed" : "解析失败"),
        "error",
      );
  } finally {
    if (videoStore.resultVersion === version)
      videoStore.setResolving(item.id, false);
  }
};

const appScope = getCurrentScope();
const selectionRef = shallowRef(null);
let selectionCtrl;
let selectionPromise;
const ensureVideoSelection = () => {
  if (selectionCtrl) return Promise.resolve(selectionCtrl);
  return (selectionPromise ??= import("./composables/useVideoSelection")
    .then(({ useVideoSelection }) => {
      if (!selectionCtrl) {
        const init = () => {
          const ctrl = markRaw(useVideoSelection({ videoStore }));
          ctrl.syncResult();
          watch(
            () => ctrl.currentVideo.value,
            (item) => {
              if (item?.state === "deferred") void resolveSelectedItem(item);
            },
            { immediate: true },
          );
          return ctrl;
        };
        selectionCtrl = (appScope && appScope.run(init)) || init();
        selectionRef.value = selectionCtrl;
      }
      return selectionCtrl;
    })
    .catch((error) => {
      selectionPromise = undefined;
      throw error;
    }));
};

const retryingFailedDownloads = ref(false);
const cancellingAllDownloads = ref(false);
const mobileBlobActions = ref({});
let downloadCtrl;
let mediaDownloadPromise;
const ensureMediaDownload = () => {
  if (downloadCtrl) return Promise.resolve(downloadCtrl);
  return (mediaDownloadPromise ??= Promise.all([
    import("./composables/useMediaDownload"),
    ensureVideoSelection(),
  ])
    .then(([{ useMediaDownload }, selection]) => {
      downloadCtrl ??= useMediaDownload({
        videoStore,
        showToast,
        selection,
        locale,
        onRetryingFailedChange: (v) => {
          retryingFailedDownloads.value = v;
        },
        onCancellingAllChange: (v) => {
          cancellingAllDownloads.value = v;
        },
        onMobileBlobActionsChange: (v) => {
          mobileBlobActions.value = v;
        },
        onRequireExtension: openExtensionModal,
        resolveItem,
      });
      return downloadCtrl;
    })
    .catch((error) => {
      mediaDownloadPromise = undefined;
      throw error;
    }));
};

const forwardDownloadAction =
  (method) =>
  (...args) => {
    if (downloadCtrl) return downloadCtrl[method](...args);
    return ensureMediaDownload().then((ctrl) => ctrl[method](...args));
  };

const downloadMainVideo = forwardDownloadAction("downloadMainVideo");
const downloadBackupVideo = forwardDownloadAction("downloadBackupVideo");
const downloadYouTubeSeparate = forwardDownloadAction(
  "downloadYouTubeSeparate",
);
const downloadVideoByIndex = forwardDownloadAction("downloadVideoByIndex");
const downloadSelected = forwardDownloadAction("downloadSelected");
const downloadAllVideos = forwardDownloadAction("downloadAllVideos");
const downloadVideosAsZip = forwardDownloadAction("downloadVideosAsZip");
const downloadAllMedia = forwardDownloadAction("downloadAllMedia");
const downloadMusic = forwardDownloadAction("downloadMusic");
const downloadLiveVideo = forwardDownloadAction("downloadLiveVideo");
const downloadLiveCover = forwardDownloadAction("downloadLiveCover");
const downloadCover = forwardDownloadAction("downloadCover");
const downloadImage = forwardDownloadAction("downloadImage");
const handleCancelDownload = forwardDownloadAction("handleCancelDownload");
const handleCancelAllDownloads = forwardDownloadAction("cancelAllDownloads");
const handleRetryDownload = forwardDownloadAction("handleRetryDownload");
const handleRetryFailedDownloads = forwardDownloadAction(
  "handleRetryFailedDownloads",
);
const handleRefreshDownload = forwardDownloadAction("handleRefreshDownload");
const handleQueryDownload = forwardDownloadAction("handleQueryDownload");
const handleBrowserDownload = forwardDownloadAction("handleBrowserDownload");
const handleClearCompleted = forwardDownloadAction("handleClearCompleted");
const handleOpenDownloadFolder = forwardDownloadAction(
  "handleOpenDownloadFolder",
);
const handleShareMobileDownload = forwardDownloadAction(
  "handleShareMobileDownload",
);
const handleResaveMobileDownload = forwardDownloadAction(
  "handleResaveMobileDownload",
);
const downloadExternalMedia = forwardDownloadAction("downloadExternalMedia");

const handleDownloadBatchMedia = async ({
  media,
  selection,
  itemSelections,
  preferExtensionDirect,
  extensionOnly,
  onOutcome,
  onDone,
}) => {
  void loadDownloadCard().catch(() => {});
  let accepted = false;
  try {
    accepted = Boolean(
      await downloadExternalMedia(media, {
        selection,
        itemSelections,
        preferExtensionDirect,
        extensionOnly,
        onOutcome,
      }),
    );
  } catch {
    accepted = false;
  }
  onDone?.(accepted);
};

const handleOpenBatchItemInHome = async ({ url, media }) => {
  const safeLocale = normalizeAppLocale(locale.value);
  await navigateToRoute(safeLocale, null, {
    historyMode: "push",
    scrollTop: true,
    routeKind: "home",
  });
  parseError.value = "";
  parseErrorCode.value = "";
  parseErrorStatus.value = undefined;
  parseErrorRetryable.value = undefined;
  parseErrorRetryAfter.value = undefined;
  platformMismatchDetected.value = false;
  extensionErrorAction.value = "";
  desktopExtensionGuide.value = false;
  if (url) {
    inputUrl.value = url;
  }
  if (media) {
    void loadResultSection().catch(() => {});
    void loadDownloadCard().catch(() => {});
    void ensureVideoSelection().catch(() => {});
    void ensureMediaDownload().catch(() => {});
    videoStore.setResult(media);
  }
};

// Start fetching the result UI and media download controller alongside a valid
// parse request, not on the initial visit and not only after the API finishes.
watch(
  () => parseButton.isLoading.value,
  (loading) => {
    if (loading) {
      void loadResultSection().catch(() => {});
      void loadDownloadCard().catch(() => {});
      void ensureVideoSelection().catch(() => {});
      void ensureMediaDownload().catch(() => {});
    }
  },
  { flush: "sync" },
);

watch(
  () => videoStore.resultVersion,
  () => {
    if (selectionCtrl) {
      selectionCtrl.syncResult();
    } else if (videoStore.resultData) {
      void ensureVideoSelection().catch(() => {});
    }
    if (videoStore.resultData) {
      void loadDownloadCard().catch(() => {});
      void ensureMediaDownload().catch(() => {});
      if (typeof window !== "undefined") {
        void nextTick(() => {
          const el = resultAnchorRef.value;
          if (el && typeof el.scrollIntoView === "function") {
            const rect = el.getBoundingClientRect?.();
            if (!rect || rect.top > window.innerHeight * 0.62) {
              el.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          }
        });
      }
    }
  },
  { flush: "sync" },
);

const handleCopyFeedback = (ok) => {
  if (ok) {
    showToast(locale.value === "en" ? "Copied to clipboard" : "已复制到剪贴板");
  } else {
    showToast(locale.value === "en" ? "Copy failed" : "复制失败", "error");
  }
};

const copyUrl = async (url) => {
  if (!url) {
    handleCopyFeedback(false);
    return;
  }
  try {
    await navigator.clipboard.writeText(String(url));
    handleCopyFeedback(true);
  } catch (e) {
    handleCopyFeedback(false);
  }
};

const downloadAll = () => downloadAllMedia("all");
const downloadAllImages = () => downloadAllMedia("images");
const downloadAllLivePhotos = () => downloadAllMedia("live");
const downloadAllLiveCovers = () => downloadAllMedia("covers");

const switchVideo = (choice) => selectionCtrl?.choose(choice);
const selectVideo = (index) => selectionCtrl?.selectIndex(index);
const toggleVideo = (index) => selectionCtrl?.toggleSelect(index);
const selectAllVideos = () => selectionCtrl?.selectAll();
const clearSelection = () => selectionCtrl?.clearSelection();
const selectCollection = (index) => selectionCtrl?.setSection(index);
const promptSelectQuality = () => {
  showToast(
    locale.value === "en"
      ? "Please select a quality version in the Quality tab first"
      : "请先在「画质选项」中选择需要的清晰度版本",
    "info",
  );
};

const heroSectionRef = ref(null);
const focusHeroInput = () => {
  heroSectionRef.value?.focusInput?.();
};
const resultAnchorRef = ref(null);
const extRuntime = useExtensionRuntime({
  initialSha256: initialState.extensionSha256 || "",
  initialZipBytes: initialState.extensionZipBytes ?? null,
  onStateChange: (state) => {
    void import("./downloads/saveFilePicker")
      .then(({ syncWebSaveFilePickerPreference }) =>
        syncWebSaveFilePickerPreference(
          Boolean(state.connected && state.useSaveFilePicker),
        ),
      )
      .catch(() => {});
  },
});
const extensionState = extRuntime.extensionState;
const latestExtensionVersion = extRuntime.latestExtensionVersion;
const latestExtensionSha256 =
  extRuntime.latestExtensionSha256 ?? ref(initialState.extensionSha256 || "");
const extensionZipBytes =
  extRuntime.latestExtensionZipBytes ?? ref(initialState.extensionZipBytes ?? null);
const extensionConnected = computed(() => extensionState.value.connected);
const extensionVersion = computed(() => extensionState.value.version);

const openExtensionModal = () => {
  showExtensionModal.value = true;
  if (!isMobile.value) {
    void extRuntime.probeExtension();
  }
  void extRuntime.refreshLatestExtensionVersion({
    cooldownMs: MODAL_VERSION_CHECK_COOLDOWN_MS,
  });
};

const activeFeedbackPageContext = computed(() => {
  if (activeRouteKind.value === "batch") return "batch";
  if (activeRouteKind.value === "extension") return "extension";
  if (activePlatformId.value) return `/${activePlatformId.value}/`;
  return "home";
});

const openFeedbackModal = () => {
  showFeedbackModal.value = true;
};

const handleFeedbackSubmitted = () => {
  showToast(
    locale.value === "en"
      ? "Feedback submitted. Thank you!"
      : "问题反馈已提交，感谢反馈！",
    "success",
  );
};

const recheckExtensionFromGuide = () => {
  if (!isMobile.value) {
    void extRuntime.probeExtension();
  }
  void extRuntime.refreshLatestExtensionVersion({ force: true });
};

const copyCurrentPageUrl = () => {
  const url =
    typeof window !== "undefined" && window.location?.href
      ? window.location.href
      : "";
  if (url) void copyUrl(url);
};

let preloadNoticeShown = false;
const onVitePreloadError = () => {
  if (preloadNoticeShown) return;
  preloadNoticeShown = true;
  showToast(
    locale.value === "en"
      ? "A newer version of DokiTool is available. Please refresh the page."
      : "检测到站点已发布新版本，请刷新页面以加载最新资源",
    "info",
    6000,
  );
};

const formatNumber = (num) => {
  if (!num && num !== 0) return "0";
  const n = Number(num);
  if (!Number.isFinite(n)) return "0";
  if (locale.value === "en") {
    if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
    return String(n);
  }
  if (n >= 1e8) return (n / 1e8).toFixed(1) + "亿";
  if (n >= 1e4) return (n / 1e4).toFixed(1) + "万";
  return String(n);
};

const formatDuration = (seconds) => {
  const duration = Number(seconds);
  if (!Number.isFinite(duration) || duration <= 0) return "0:00";
  const totalSec = Math.round(duration);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
};

let themeSwitchFrame1 = 0;
let themeSwitchFrame2 = 0;

const cancelThemeSwitchCleanup = () => {
  if (typeof window === "undefined" || typeof window.cancelAnimationFrame !== "function") return;
  if (themeSwitchFrame1) {
    window.cancelAnimationFrame(themeSwitchFrame1);
    themeSwitchFrame1 = 0;
  }
  if (themeSwitchFrame2) {
    window.cancelAnimationFrame(themeSwitchFrame2);
    themeSwitchFrame2 = 0;
  }
};

const applyDocumentTheme = (dark) => {
  const root = document.documentElement;
  if (!root) return;
  const targetDark = Boolean(dark);
  const expectedColorScheme = targetDark ? "dark" : "light";
  const alreadyMatches =
    typeof root.classList?.contains === "function" &&
    root.classList.contains("dark") === targetDark &&
    (!root.style || root.style.colorScheme === expectedColorScheme);
  if (alreadyMatches) return;
  const hasRaf =
    typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function" &&
    typeof window.cancelAnimationFrame === "function";
  cancelThemeSwitchCleanup();
  root.classList?.add?.("theme-switching");
  root.classList?.toggle?.("dark", targetDark);
  if (root.style) {
    root.style.colorScheme = expectedColorScheme;
  }
  // Flush the entire layout/style tree while CSS transitions are suppressed so
  // html, body, header, cards, and scrollbar commit in one atomic paint frame.
  if (document.body) {
    void document.body.offsetHeight;
  }
  if (hasRaf) {
    themeSwitchFrame1 = window.requestAnimationFrame(() => {
      themeSwitchFrame1 = 0;
      themeSwitchFrame2 = window.requestAnimationFrame(() => {
        themeSwitchFrame2 = 0;
        root.classList?.remove?.("theme-switching");
      });
    });
  } else {
    root.classList?.remove?.("theme-switching");
  }
};

const toggleTheme = () => {
  isDark.value = !isDark.value;
  persistPreference("theme", isDark.value ? "dark" : "light");
  applyDocumentTheme(isDark.value);
};

const navigateToRoute = async (
  nextLocale,
  nextPlatformId,
  options = {},
) => {
  const { historyMode = "push", scrollTop = false, routeKind } = options;
  const safeLocale = normalizeAppLocale(nextLocale);
  const safeRouteKind =
    routeKind === "extension"
      ? "extension"
      : routeKind === "batch"
        ? "batch"
        : isCorePlatformId(nextPlatformId)
          ? "platform"
          : "home";
  const safePlatformId =
    safeRouteKind === "platform" && isCorePlatformId(nextPlatformId)
      ? nextPlatformId
      : null;
  const seq = ++routeNavSeq;

  let loadedLanding = null;
  let loadedSection = preloadedPlatformLandingComponent.value;
  let landingFailed = false;
  let loadedGuide = preloadedExtensionGuideComponent.value;
  let guideFailed = false;
  let loadedBatch = preloadedBatchParseComponent.value;
  let batchFailed = false;

  if (safeRouteKind === "batch") {
    if (!loadedBatch) {
      try {
        const batchMod = await importBatchParsePage(0);
        if (seq !== routeNavSeq) return;
        if (batchMod?.default) {
          loadedBatch = markRaw(batchMod.default);
          preloadedBatchParseComponent.value = loadedBatch;
        }
      } catch {
        if (seq !== routeNavSeq) return;
        const isOnline =
          typeof navigator === "undefined" || navigator.onLine !== false;
        const hasActiveSession = Boolean(
          videoStore.resultData || isDownloading.value || inputUrl.value.trim(),
        );
        if (isOnline && !hasActiveSession && typeof window !== "undefined") {
          window.location.assign(buildBatchRoutePath(safeLocale));
          return;
        }
        batchFailed = true;
      }
    }
  } else if (safeRouteKind === "extension") {
    if (!loadedGuide) {
      try {
        const guideMod = await importExtensionGuidePage(0);
        if (seq !== routeNavSeq) return;
        if (guideMod?.default) {
          loadedGuide = markRaw(guideMod.default);
          preloadedExtensionGuideComponent.value = loadedGuide;
        }
      } catch {
        if (seq !== routeNavSeq) return;
        const isOnline =
          typeof navigator === "undefined" || navigator.onLine !== false;
        const hasActiveSession = Boolean(
          videoStore.resultData || isDownloading.value || inputUrl.value.trim(),
        );
        if (isOnline && !hasActiveSession && typeof window !== "undefined") {
          window.location.assign(buildExtensionRoutePath(safeLocale));
          return;
        }
        guideFailed = true;
      }
    }
  } else if (safePlatformId) {
    try {
      const fallbackCatalogChunk = getFallbackCatalogChunk(safeLocale);
      const [entry, sectionMod] = await Promise.all([
        loadPlatformLanding(safeLocale, safePlatformId, {
          fallbackChunkUrl: fallbackCatalogChunk,
        }),
        loadedSection
          ? Promise.resolve(null)
          : importPlatformLandingSection(0),
      ]);
      if (seq !== routeNavSeq) return;
      loadedLanding = entry;
      if (sectionMod?.default) {
        loadedSection = markRaw(sectionMod.default);
        preloadedPlatformLandingComponent.value = loadedSection;
      }
    } catch {
      if (seq !== routeNavSeq) return;
      const isOnline =
        typeof navigator === "undefined" || navigator.onLine !== false;
      const hasActiveSession = Boolean(
        videoStore.resultData || isDownloading.value || inputUrl.value.trim(),
      );
      if (isOnline && !hasActiveSession && typeof window !== "undefined") {
        // Idle online navigation hitting stale chunk hashes after a deploy:
        // fall back to full navigation so the browser fetches fresh HTML.
        window.location.assign(buildRoutePath(safeLocale, safePlatformId));
        return;
      }
      // Offline or active parse/download session: degrade in-place without
      // losing user input, parsed results, or downloads.
      landingFailed = true;
    }
  }

  const prevRouteKey = `${activeRouteKind.value}:${activePlatformId.value || ""}`;
  const nextRouteKey = `${safeRouteKind}:${safePlatformId || ""}`;
  locale.value = safeLocale;
  activeRouteKind.value = safeRouteKind;
  if (safeRouteKind !== "batch") {
    initialBatchInput.value = "";
  }
  activePlatformId.value = safePlatformId;
  platformLanding.value = loadedLanding;
  platformLandingLoadFailed.value = landingFailed;
  extensionGuideLoadFailed.value = guideFailed;
  batchPageLoadFailed.value = batchFailed;

  const targetPath =
    safeRouteKind === "extension"
      ? buildExtensionRoutePath(safeLocale)
      : safeRouteKind === "batch"
        ? buildBatchRoutePath(safeLocale)
        : buildRoutePath(safeLocale, safePlatformId);
  if (
    historyMode !== "none" &&
    typeof window !== "undefined" &&
    window.history
  ) {
    const preserveSearch =
      nextRouteKey === prevRouteKey ? (window.location?.search || "") : "";
    const targetUrl = `${targetPath}${preserveSearch}`;
    const currentUrl = `${window.location?.pathname || "/"}${window.location?.search || ""}`;
    if (currentUrl !== targetUrl) {
      const state = {
        locale: safeLocale,
        platformId: safePlatformId,
        routeKind: safeRouteKind,
      };
      if (historyMode === "replace") {
        window.history.replaceState(state, "", targetUrl);
      } else {
        window.history.pushState(state, "", targetUrl);
      }
    }
  }

  const updateHeadForRoute = (routeSeq, kind, targetLocale, platformId, landing) => {
    void loadSeoHeadMeta()
      .then((headMod) => {
        if (routeSeq !== routeNavSeq) return;
        if (kind === "extension") {
          headMod.applyClientHeadMeta(headMod.buildExtensionHeadMeta(targetLocale));
        } else if (kind === "batch") {
          headMod.applyClientHeadMeta(headMod.buildBatchHeadMeta(targetLocale));
        } else if (platformId) {
          headMod.applyClientHeadMeta(
            landing
              ? headMod.buildPlatformHeadMeta(landing)
              : headMod.buildPlatformFallbackHeadMeta(targetLocale, platformId),
          );
        } else {
          headMod.applyClientHeadMeta(headMod.buildHomeHeadMeta(targetLocale));
        }
      })
      .catch(() => {
        if (routeSeq === routeNavSeq && typeof document !== "undefined") {
          document.documentElement.lang = targetLocale;
        }
      });
  };

  if (safeRouteKind === "extension") {
    updateHeadForRoute(seq, "extension", safeLocale, null, null);
    void extRuntime.refreshLatestExtensionVersion({
      cooldownMs: MODAL_VERSION_CHECK_COOLDOWN_MS,
    });
  } else if (safeRouteKind === "batch") {
    updateHeadForRoute(seq, "batch", safeLocale, null, null);
  } else if (safePlatformId) {
    updateHeadForRoute(seq, "platform", safeLocale, safePlatformId, loadedLanding);
  } else {
    updateHeadForRoute(seq, "home", safeLocale, null, null);
  }

  if (scrollTop && typeof window !== "undefined") {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
};

const setLocale = (lang) => {
  const safeLocale = normalizeAppLocale(lang);
  persistPreference("lang", safeLocale);
  void navigateToRoute(safeLocale, activePlatformId.value, {
    historyMode: "push",
    routeKind: activeRouteKind.value,
  });
};

const handleNavigateRoute = ({
  locale: targetLocale,
  platformId,
  routeKind,
  hash,
}) => {
  const safeLocale = normalizeAppLocale(targetLocale ?? locale.value);
  persistPreference("lang", safeLocale);
  const safeHash = typeof hash === "string" && hash.startsWith("#") ? hash : "";
  void navigateToRoute(safeLocale, platformId ?? null, {
    historyMode: "push",
    scrollTop: !safeHash,
    routeKind,
  }).then(() => {
    if (!safeHash || typeof window === "undefined") return;
    void nextTick(() => {
      const target = document.querySelector(safeHash);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  });
};

const retryPlatformLanding = async () => {
  if (platformLandingRetrying.value) return;
  const targetLocale = normalizeAppLocale(locale.value);
  if (activeRouteKind.value === "batch") {
    const seq = ++routeNavSeq;
    const attempt = ++platformLandingRetryCount;
    platformLandingRetrying.value = true;
    try {
      const batchMod = await importBatchParsePage(attempt);
      if (seq !== routeNavSeq) return;
      if (batchMod?.default) {
        preloadedBatchParseComponent.value = markRaw(batchMod.default);
      }
      batchPageLoadFailed.value = false;
      void loadSeoHeadMeta()
        .then((headMod) => {
          if (seq === routeNavSeq) {
            headMod.applyClientHeadMeta(
              headMod.buildBatchHeadMeta(targetLocale),
            );
          }
        })
        .catch(() => {});
    } catch {
      if (seq !== routeNavSeq) return;
      batchPageLoadFailed.value = true;
    } finally {
      platformLandingRetrying.value = false;
    }
    return;
  }

  if (activeRouteKind.value === "extension") {
    const seq = ++routeNavSeq;
    const attempt = ++platformLandingRetryCount;
    platformLandingRetrying.value = true;
    try {
      const guideMod = await importExtensionGuidePage(attempt);
      if (seq !== routeNavSeq) return;
      if (guideMod?.default) {
        preloadedExtensionGuideComponent.value = markRaw(guideMod.default);
      }
      extensionGuideLoadFailed.value = false;
      void loadSeoHeadMeta()
        .then((headMod) => {
          if (seq === routeNavSeq) {
            headMod.applyClientHeadMeta(
              headMod.buildExtensionHeadMeta(targetLocale),
            );
          }
        })
        .catch(() => {});
    } catch {
      if (seq !== routeNavSeq) return;
      extensionGuideLoadFailed.value = true;
    } finally {
      platformLandingRetrying.value = false;
    }
    return;
  }

  const targetPlatformId = activePlatformId.value;
  if (!targetPlatformId) return;
  const seq = ++routeNavSeq;
  const attempt = ++platformLandingRetryCount;
  const fallbackCatalogChunk = getFallbackCatalogChunk(targetLocale);
  platformLandingRetrying.value = true;
  try {
    const [entry, sectionMod] = await Promise.all([
      loadPlatformLanding(targetLocale, targetPlatformId, {
        retryAttempt: attempt,
        fallbackChunkUrl: fallbackCatalogChunk,
      }),
      preloadedPlatformLandingComponent.value
        ? Promise.resolve(null)
        : importPlatformLandingSection(attempt),
    ]);
    if (seq !== routeNavSeq) return;
    if (sectionMod?.default) {
      preloadedPlatformLandingComponent.value = markRaw(sectionMod.default);
    }
    platformLanding.value = entry;
    platformLandingLoadFailed.value = false;
    void loadSeoHeadMeta()
      .then((headMod) => {
        if (seq === routeNavSeq) {
          headMod.applyClientHeadMeta(headMod.buildPlatformHeadMeta(entry));
        }
      })
      .catch(() => {});
  } catch {
    if (seq !== routeNavSeq) return;
    platformLandingLoadFailed.value = true;
  } finally {
    platformLandingRetrying.value = false;
  }
};

const reloadCurrentPage = () => {
  if (typeof window !== "undefined") {
    window.location.reload();
  }
};

const onNetworkOnline = () => {
  if (
    (platformLandingLoadFailed.value && activePlatformId.value) ||
    (extensionGuideLoadFailed.value && activeRouteKind.value === "extension") ||
    (batchPageLoadFailed.value && activeRouteKind.value === "batch")
  ) {
    void retryPlatformLanding();
  }
};

const onPopState = () => {
  if (typeof window === "undefined") return;
  const parsed = parseAppRoute(window.location.pathname);
  void navigateToRoute(parsed.locale, parsed.platformId, {
    historyMode: "none",
    routeKind: parsed.kind,
  });
};

const onVisibilityOrFocus = () => {
  if (
    typeof document !== "undefined" &&
    document.visibilityState === "hidden"
  ) {
    return;
  }
  if (isMobile.value) {
    if (activeRouteKind.value === "extension") {
      void extRuntime.refreshLatestExtensionVersion({
        cooldownMs: VISIBILITY_VERSION_CHECK_COOLDOWN_MS,
      });
    }
    return;
  }
  void extRuntime.probeExtension();
  void extRuntime.refreshLatestExtensionVersion({
    cooldownMs: VISIBILITY_VERSION_CHECK_COOLDOWN_MS,
  });
};

const handleExtensionYouTubeReady = () => {
  showExtensionModal.value = false;
  const candidateUrl =
    inputUrl.value.trim() || videoStore.resultData?.source_url || "";
  if (!candidateUrl) return;
  if (candidateUrl !== inputUrl.value) {
    inputUrl.value = candidateUrl;
  }
  void parseVideo();
};

onMounted(() => {
  void refreshPlatformCatalog();
  let hasSavedDownloads = false;
  try {
    hasSavedDownloads = Boolean(
      typeof sessionStorage !== "undefined" &&
        sessionStorage.getItem("dokitool-downloads-v1"),
    );
  } catch {
    hasSavedDownloads = false;
  }
  if (hasSavedDownloads) {
    void loadDownloadCard().catch(() => {});
    void ensureMediaDownload()
      .then((ctrl) => ctrl.restoreDownloads())
      .catch(() => {});
  }
  // Static HTML and the first client render use the same URL-derived language.
  // Restore theme preference after hydration; never overwrite an explicit URL's
  // locale from navigator.language (only honor a returning user's explicitly
  // stored 'en' preference when landing on bare '/' without reload/flash).
  const preferences = readBrowserPreferences();
  isDark.value = preferences.isDark;
  applyDocumentTheme(isDark.value);
  document.documentElement.lang = locale.value;
  if (
    activeRouteKind.value === "home" &&
    !activePlatformId.value &&
    locale.value === "zh-CN" &&
    !inputUrl.value &&
    typeof window !== "undefined" &&
    window.location?.pathname === "/" &&
    !window.location?.search &&
    !window.location?.hash &&
    readStoredLocalePreference() === "en"
  ) {
    void navigateToRoute("en", null, { historyMode: "replace" });
  }
  showInAppBanner.value = isInAppBrowser();
  isMobile.value = isMobileBrowser();
  isReady.value = true;
  document.addEventListener("visibilitychange", onVisibilityOrFocus);
  window.addEventListener("focus", onVisibilityOrFocus);
  window.addEventListener("popstate", onPopState);
  window.addEventListener("online", onNetworkOnline);
  window.addEventListener("vite:preloadError", onVitePreloadError);
  if (!isMobile.value) {
    void extRuntime.probeExtension();
    extRuntime.scheduleIdleVersionCheck();
  } else if (activeRouteKind.value === "extension") {
    extRuntime.scheduleIdleVersionCheck();
  }
});

onUnmounted(() => {
  cancelThemeSwitchCleanup();
  document.documentElement?.classList?.remove?.("theme-switching");
  document.removeEventListener("visibilitychange", onVisibilityOrFocus);
  window.removeEventListener("focus", onVisibilityOrFocus);
  window.removeEventListener("popstate", onPopState);
  window.removeEventListener("online", onNetworkOnline);
  window.removeEventListener("vite:preloadError", onVitePreloadError);
  extRuntime.dispose();
});
</script>

<template>
  <div class="min-h-screen">
    <ParticlesCanvas v-if="isReady" />
    <ToastContainer v-if="hasShownToast" :locale="locale" />
    <!-- Body teleports are created after hydration; the static page has no
         teleport targets, so Vue must not hydrate them against body content. -->
    <ExtensionDownloadModal
      v-if="isReady && showExtensionModal"
      :locale="locale"
      :extension-connected="extensionConnected"
      :extension-version="extensionVersion"
      :latest-extension-version="latestExtensionVersion"
      :latest-extension-sha256="latestExtensionSha256"
      :is-mobile="isMobile"
      @close="showExtensionModal = false"
      @navigate-route="handleNavigateRoute"
    />
    <FeedbackModal
      v-if="isReady && showFeedbackModal"
      :locale="locale"
      :page-context="activeFeedbackPageContext"
      @close="showFeedbackModal = false"
      @submitted="handleFeedbackSubmitted"
    />
    <DownloadCard
      v-if="videoStore.downloads.length > 0"
      :downloads="videoStore.downloads"
      :locale="locale"
      :retrying-failed="retryingFailedDownloads"
      :cancelling-all="cancellingAllDownloads"
      :mobile-blob-actions="mobileBlobActions"
      @cancel="handleCancelDownload"
      @cancel-all="handleCancelAllDownloads"
      @retry="handleRetryDownload"
      @retry-failed="handleRetryFailedDownloads"
      @refresh="handleRefreshDownload"
      @query="handleQueryDownload"
      @handoff="handleBrowserDownload"
      @open-folder="handleOpenDownloadFolder"
      @share-file="handleShareMobileDownload"
      @resave-file="handleResaveMobileDownload"
      @clear-completed="handleClearCompleted"
    />

    <div
      v-if="showInAppBanner"
      data-in-app-browser-banner
      role="status"
      class="relative z-40 flex flex-wrap items-center justify-center gap-2 border-b border-amber-200 bg-amber-50/95 px-4 py-2 text-center text-xs sm:text-sm text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/90 dark:text-amber-100"
    >
      <span>
        {{
          locale === "en"
            ? "In-app browser detected. Saving files may be restricted — please open in your system browser."
            : "检测到应用内置浏览器，保存文件可能受限，请在系统浏览器中打开。"
        }}
      </span>
      <button
        type="button"
        data-in-app-copy-url
        @click="copyCurrentPageUrl"
        class="rounded-md border border-amber-400/70 bg-white/90 px-2.5 py-0.5 text-xs font-medium text-amber-900 dark:border-amber-600 dark:bg-amber-900/50 dark:text-amber-100"
      >
        {{ locale === "en" ? "Copy URL" : "复制网址" }}
      </button>
    </div>

    <HeaderNav
      :is-dark="isDark"
      :locale="locale"
      :active-platform-id="activePlatformId"
      :active-route-kind="activeRouteKind"
      :is-mobile="isMobile"
      :extension-connected="extensionConnected"
      :extension-version="extensionVersion"
      :latest-extension-version="latestExtensionVersion"
      @toggle-theme="toggleTheme"
      @set-locale="setLocale"
      @open-extension="openExtensionModal"
      @open-feedback="openFeedbackModal"
      @navigate-route="handleNavigateRoute"
    />

    <main class="max-w-7xl mx-auto px-4 pb-8 pt-0 relative z-10">
      <template v-if="activeRouteKind === 'batch'">
        <component
          :is="activeBatchParseComponent"
          v-if="!batchPageLoadFailed"
          :locale="locale"
          :is-ready="isReady"
          :is-mobile="isMobile"
          :initial-batch-input="initialBatchInput"
          :extension-state="extensionState"
          :latest-extension-version="latestExtensionVersion"
          @open-extension="openExtensionModal"
          @copy-feedback="handleCopyFeedback"
          @show-toast="(msg, type, duration) => showToast(msg, type, duration)"
          @download-batch-media="handleDownloadBatchMedia"
          @open-in-home="handleOpenBatchItemInHome"
          @consume-initial-input="initialBatchInput = ''"
        />
        <section
          v-else
          data-batch-page-fallback="true"
          role="status"
          class="mx-auto my-8 max-w-4xl rounded-2xl border border-amber-200/80 bg-amber-50/70 px-5 py-4 text-sm text-amber-900 shadow-sm dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-100"
        >
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p class="leading-relaxed">
              {{
                locale === "en"
                  ? "Batch parser assets could not be loaded right now. You can retry or reload the page."
                  : "批量解析页面资源暂时未能加载，可重试加载或刷新页面。"
              }}
            </p>
            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <button
                type="button"
                data-batch-page-retry="true"
                :disabled="platformLandingRetrying"
                class="rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-amber-700 disabled:opacity-60"
                @click="retryPlatformLanding"
              >
                {{
                  platformLandingRetrying
                    ? locale === "en"
                      ? "Retrying..."
                      : "重试中..."
                    : locale === "en"
                      ? "Retry"
                      : "重试加载"
                }}
              </button>
              <button
                type="button"
                class="rounded-lg border border-amber-300 px-3.5 py-1.5 text-xs font-medium text-amber-900 transition hover:bg-amber-100/70 dark:border-amber-600 dark:text-amber-100 dark:hover:bg-amber-900/40"
                @click="reloadCurrentPage"
              >
                {{ locale === "en" ? "Reload page" : "刷新页面" }}
              </button>
            </div>
          </div>
        </section>
      </template>

      <template v-else-if="activeRouteKind === 'extension'">
        <component
          :is="activeExtensionGuideComponent"
          v-if="!extensionGuideLoadFailed"
          :locale="locale"
          :extension-connected="extensionConnected"
          :extension-version="extensionVersion"
          :latest-extension-version="latestExtensionVersion"
          :latest-extension-sha256="latestExtensionSha256"
          :extension-zip-bytes="extensionZipBytes"
          :is-mobile="isMobile"
          @navigate-route="handleNavigateRoute"
          @recheck-extension="recheckExtensionFromGuide"
          @copy-feedback="handleCopyFeedback"
        />
        <section
          v-else
          data-extension-guide-fallback="true"
          role="status"
          class="mx-auto my-8 max-w-4xl rounded-2xl border border-amber-200/80 bg-amber-50/70 px-5 py-4 text-sm text-amber-900 shadow-sm dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-100"
        >
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p class="leading-relaxed">
              {{
                locale === "en"
                  ? "Extension guide assets could not be loaded right now. You can retry or download the official ZIP package directly."
                  : "扩展教程页面资源暂时未能加载，可重试加载或直接下载官方扩展包。"
              }}
            </p>
            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <a
                href="/helper/dokitool-chrome-extension.zip"
                :download="buildExtensionDownloadFilename(latestExtensionVersion)"
                class="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white"
              >
                {{ locale === "en" ? "Download (.zip)" : "直接下载 (.zip)" }}
              </a>
              <button
                type="button"
                data-extension-guide-retry="true"
                :disabled="platformLandingRetrying"
                class="rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-amber-700 disabled:opacity-60"
                @click="retryPlatformLanding"
              >
                {{
                  platformLandingRetrying
                    ? locale === "en"
                      ? "Retrying..."
                      : "重试中..."
                    : locale === "en"
                      ? "Retry"
                      : "重试加载"
                }}
              </button>
              <button
                type="button"
                class="rounded-lg border border-amber-300 px-3.5 py-1.5 text-xs font-medium text-amber-900 transition hover:bg-amber-100/70 dark:border-amber-600 dark:text-amber-100 dark:hover:bg-amber-900/40"
                @click="reloadCurrentPage"
              >
                {{ locale === "en" ? "Reload page" : "刷新页面" }}
              </button>
            </div>
          </div>
        </section>
      </template>

      <template v-else>
      <HeroSection
        ref="heroSectionRef"
        v-model:input-url="inputUrl"
        :is-ready="isReady"
        :is-mobile="isMobile"
        :is-loading="parseButton.isLoading.value"
        :is-error="!!parseError || parseButton.state.value === 'error'"
        :parse-error="parseError"
        :parse-error-code="parseErrorCode"
        :parse-error-status="parseErrorStatus"
        :parse-error-retryable="parseErrorRetryable"
        :parse-error-retry-after="parseErrorRetryAfter"
        :parse-status-text="parseStatusText"
        :retry-cooldown-seconds="retryCooldownSeconds"
        :platform-mismatch="platformMismatchDetected"
        :extension-action="extensionErrorAction"
        :desktop-extension-guide="desktopExtensionGuide"
        :locale="locale"
        :current-platform="currentPlatform"
        :landing-content="platformLanding"
        @parse="parseVideo"
        @cancel="cancelParse"
        @select-platform="selectPlatform"
        @switch-all-retry="switchToAllAndRetry"
        @open-extension="openExtensionModal"
        @show-toast="(msg, type) => showToast(msg, type)"
      />

      <div
        v-if="videoStore.resultData && selectionRef"
        ref="resultAnchorRef"
        class="scroll-mt-20"
      >
        <ResultSection
          :result-data="videoStore.resultData"
          :result-version="videoStore.resultVersion"
          :is-downloading="isDownloading"
          :has-downloads="hasDownloads"
          :is-mobile="isMobile"
          :locale="locale"
          :selection="selectionRef"
          :format-number="formatNumber"
          :format-duration="formatDuration"
          :resolving-ids="videoStore.resolvingItems"
          :extension-state="extensionState"
          :latest-extension-version="latestExtensionVersion"
          @refresh-item="resolveSelectedItem"
          @open-extension="openExtensionModal"
          @extension-youtube-ready="handleExtensionYouTubeReady"
          @copy-feedback="handleCopyFeedback"
          @focus-input="focusHeroInput"
        @download-main="downloadMainVideo"
        @prompt-select-quality="promptSelectQuality"
        @download-backup="downloadBackupVideo"
        @download-separate="downloadYouTubeSeparate"
        @download-all="downloadAll"
        @download-images="downloadAllImages"
        @download-image="downloadImage"
        @download-music="downloadMusic"
        @download-live-video="downloadLiveVideo"
        @download-live-cover="downloadLiveCover"
        @download-cover="downloadCover"
        @download-all-live="downloadAllLivePhotos"
        @download-all-live-covers="downloadAllLiveCovers"
        @copy-url="copyUrl"
        @switch-video="switchVideo"
        @select-video="selectVideo"
        @toggle-video="toggleVideo"
        @select-all-videos="selectAllVideos"
        @clear-selection="clearSelection"
        @select-collection="selectCollection"
        @download-index="downloadVideoByIndex"
        @download-selected="downloadSelected"
        @download-all-videos="downloadAllVideos"
          @download-selected-zip="
            (videos) => downloadVideosAsZip(videos, undefined)
          "
          @download-all-zip="(videos) => downloadVideosAsZip(videos, undefined)"
        />
      </div>

      <component
        :is="activePlatformLandingComponent"
        v-if="activePlatformId && platformLanding"
        :content="platformLanding"
        :locale="locale"
        :is-mobile="isMobile"
        @open-extension="openExtensionModal"
        @navigate-route="handleNavigateRoute"
      />
      <section
        v-else-if="activePlatformId && platformLandingLoadFailed"
        data-platform-landing-fallback="true"
        role="status"
        class="mx-auto my-6 max-w-4xl rounded-2xl border border-amber-200/80 bg-amber-50/70 px-5 py-4 text-sm text-amber-900 shadow-sm dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-100"
      >
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p class="leading-relaxed">
            {{
              locale === "en"
                ? "Platform guide assets could not be loaded right now. Core video parsing and downloads remain ready."
                : "平台专题说明暂时未能加载，核心解析与下载功能可正常使用。"
            }}
          </p>
          <div class="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-platform-landing-retry="true"
              :disabled="platformLandingRetrying"
              class="rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-amber-700 disabled:opacity-60"
              @click="retryPlatformLanding"
            >
              {{
                platformLandingRetrying
                  ? locale === "en"
                    ? "Retrying..."
                    : "重试中..."
                  : locale === "en"
                    ? "Retry"
                    : "重试加载"
              }}
            </button>
            <button
              type="button"
              data-platform-landing-reload="true"
              class="rounded-lg border border-amber-300 px-3.5 py-1.5 text-xs font-medium text-amber-900 transition hover:bg-amber-100/70 dark:border-amber-600 dark:text-amber-100 dark:hover:bg-amber-900/40"
              @click="reloadCurrentPage"
            >
              {{ locale === "en" ? "Reload page" : "刷新页面" }}
            </button>
          </div>
        </div>
      </section>
      <PlatformGrid
        v-if="!activePlatformId || !platformLanding"
        :locale="locale"
        @navigate-route="handleNavigateRoute"
      />
      <TutorialSection v-if="!activePlatformId || !platformLanding" :locale="locale" />
      <FaqSection v-if="!activePlatformId || !platformLanding" :locale="locale" />
      </template>
    </main>

    <FooterSection
      :locale="locale"
      :active-platform-id="activePlatformId"
      :active-route-kind="activeRouteKind"
      @open-extension="openExtensionModal"
      @open-feedback="openFeedbackModal"
      @navigate-route="handleNavigateRoute"
    />
  </div>
</template>
