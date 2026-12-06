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
import { refreshPlatformCatalog } from "./utils/platforms";
import {
  homeInitialStateKey,
  isInAppBrowser,
  readBrowserPreferences,
  readStoredLocalePreference,
  persistPreference,
} from "./ssr/initialState";
import {
  applyClientHeadMeta,
  buildHomeHeadMeta,
  buildPlatformHeadMeta,
  buildRoutePath,
  isCorePlatformId,
  normalizeAppLocale,
  parseAppRoute,
} from "./seo/routes";
import {
  isSafeLocalAssetChunkUrl,
  loadPlatformLanding,
} from "./seo/platformLandingLoader";

const initialState = inject(homeInitialStateKey, {
  prerendered: false,
  locale: "zh-CN",
  isDark: false,
  inputUrl: "",
  platformId: null,
  platformLanding: null,
  platformLandingComponent: null,
  platformLandingLoadFailed: false,
});
const isReady = ref(!initialState.prerendered);
const showInAppBanner = ref(false);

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
const ProgressModal = defineAsyncComponent(() =>
  import("./components/ProgressModal.vue"),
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
                  download: latestExtensionVersion.value
                    ? `dokitool-chrome-extension-v${latestExtensionVersion.value}.zip`
                    : "dokitool-chrome-extension.zip",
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
const loadDownloadCard = () => import("./components/DownloadCard.vue");
const DownloadCard = defineAsyncComponent({
  loader: loadDownloadCard,
  errorComponent: {
    setup: () => () => null,
  },
});
const AsyncPlatformLandingSection = defineAsyncComponent(
  () => import("./components/PlatformLandingSection.vue"),
);
const preloadedPlatformLandingComponent = shallowRef(
  initialState.platformLandingComponent
    ? markRaw(initialState.platformLandingComponent)
    : null,
);
const activePlatformLandingComponent = computed(
  () => preloadedPlatformLandingComponent.value || AsyncPlatformLandingSection,
);
const activePlatformId = ref(
  isCorePlatformId(initialState.platformId) ? initialState.platformId : null,
);
const platformLanding = shallowRef(initialState.platformLanding ?? null);
const platformLandingLoadFailed = ref(
  Boolean(initialState.platformLandingLoadFailed),
);
const platformLandingRetrying = ref(false);
let platformLandingRetryCount = 0;
let routeNavSeq = 0;

const importPlatformLandingSection = (retryAttempt = 0) => {
  const sectionChunk = initialState.platformLandingSectionChunk;
  if (retryAttempt > 0 && isSafeLocalAssetChunkUrl(sectionChunk)) {
    return import(/* @vite-ignore */ `${sectionChunk}?retry=${retryAttempt}`);
  }
  return import("./components/PlatformLandingSection.vue");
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
const locale = ref(initialState.locale);
const {
  inputUrl,
  parseError,
  parseErrorCode,
  parseErrorStatus,
  parseErrorRetryAfter,
  parseStatusText,
  currentPlatform,
  platformMismatchDetected,
  extensionErrorAction,
  parseButton,
  parseVideo,
  switchToAllAndRetry,
  cancelParse,
  selectPlatform,
  resolveItem,
} = useVideoParser({
  videoStore,
  locale,
  showToast: (message, type, duration) =>
    videoStore.addToast(message, type, duration),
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
            el.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        });
      }
    }
  },
  { flush: "sync" },
);

const copyUrl = async (url) => {
  if (!url) {
    showToast(locale.value === "en" ? "Copy failed" : "复制失败", "error");
    return;
  }
  try {
    await navigator.clipboard.writeText(String(url));
    showToast(locale.value === "en" ? "Copied to clipboard" : "已复制到剪贴板");
  } catch (e) {
    showToast(locale.value === "en" ? "Copy failed" : "复制失败", "error");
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

const resultAnchorRef = ref(null);
const extRuntime = useExtensionRuntime({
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
const extensionConnected = computed(() => extensionState.value.connected);
const extensionVersion = computed(() => extensionState.value.version);

const openExtensionModal = () => {
  showExtensionModal.value = true;
  void extRuntime.probeExtension();
  void extRuntime.refreshLatestExtensionVersion({
    cooldownMs: MODAL_VERSION_CHECK_COOLDOWN_MS,
  });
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
  const { historyMode = "push", scrollTop = false } = options;
  const safeLocale = normalizeAppLocale(nextLocale);
  const safePlatformId = isCorePlatformId(nextPlatformId)
    ? nextPlatformId
    : null;
  const seq = ++routeNavSeq;

  let loadedLanding = null;
  let loadedSection = preloadedPlatformLandingComponent.value;
  let landingFailed = false;
  if (safePlatformId) {
    try {
      const [entry, sectionMod] = await Promise.all([
        loadPlatformLanding(safeLocale, safePlatformId),
        loadedSection
          ? Promise.resolve(null)
          : import("./components/PlatformLandingSection.vue"),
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

  const prevPlatformId = activePlatformId.value;
  locale.value = safeLocale;
  activePlatformId.value = safePlatformId;
  platformLanding.value = loadedLanding;
  platformLandingLoadFailed.value = landingFailed;

  const targetPath = buildRoutePath(safeLocale, safePlatformId);
  if (
    historyMode !== "none" &&
    typeof window !== "undefined" &&
    window.history
  ) {
    const preserveSearch =
      safePlatformId === prevPlatformId ? (window.location?.search || "") : "";
    const targetUrl = `${targetPath}${preserveSearch}`;
    const currentUrl = `${window.location?.pathname || "/"}${window.location?.search || ""}`;
    if (currentUrl !== targetUrl) {
      const state = { locale: safeLocale, platformId: safePlatformId };
      if (historyMode === "replace") {
        window.history.replaceState(state, "", targetUrl);
      } else {
        window.history.pushState(state, "", targetUrl);
      }
    }
  }

  applyClientHeadMeta(
    loadedLanding
      ? buildPlatformHeadMeta(loadedLanding)
      : buildHomeHeadMeta(safeLocale),
  );

  if (scrollTop && typeof window !== "undefined") {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
};

const setLocale = (lang) => {
  const safeLocale = normalizeAppLocale(lang);
  persistPreference("lang", safeLocale);
  void navigateToRoute(safeLocale, activePlatformId.value, {
    historyMode: "push",
  });
};

const handleNavigateRoute = ({ locale: targetLocale, platformId }) => {
  const safeLocale = normalizeAppLocale(targetLocale ?? locale.value);
  persistPreference("lang", safeLocale);
  void navigateToRoute(safeLocale, platformId ?? null, {
    historyMode: "push",
    scrollTop: true,
  });
};

const retryPlatformLanding = async () => {
  const targetPlatformId = activePlatformId.value;
  if (!targetPlatformId || platformLandingRetrying.value) return;
  const targetLocale = normalizeAppLocale(locale.value);
  const seq = ++routeNavSeq;
  const attempt = ++platformLandingRetryCount;
  const fallbackCatalogChunk =
    targetLocale === initialState.locale
      ? initialState.platformLandingChunk
      : null;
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
    applyClientHeadMeta(buildPlatformHeadMeta(entry));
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
  if (platformLandingLoadFailed.value && activePlatformId.value) {
    void retryPlatformLanding();
  }
};

const onPopState = () => {
  if (typeof window === "undefined") return;
  const parsed = parseAppRoute(window.location.pathname);
  void navigateToRoute(parsed.locale, parsed.platformId, {
    historyMode: "none",
  });
};

const onVisibilityOrFocus = () => {
  if (
    typeof document !== "undefined" &&
    document.visibilityState === "hidden"
  ) {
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
  isReady.value = true;
  document.addEventListener("visibilitychange", onVisibilityOrFocus);
  window.addEventListener("focus", onVisibilityOrFocus);
  window.addEventListener("popstate", onPopState);
  window.addEventListener("online", onNetworkOnline);
  window.addEventListener("vite:preloadError", onVitePreloadError);
  void extRuntime.probeExtension();
  extRuntime.scheduleIdleVersionCheck();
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
    <ProgressModal v-if="isReady && videoStore.showProgress" :locale="locale" />
    <ExtensionDownloadModal
      v-if="isReady && showExtensionModal"
      :locale="locale"
      :extension-connected="extensionConnected"
      :extension-version="extensionVersion"
      :latest-extension-version="latestExtensionVersion"
      @close="showExtensionModal = false"
    />
    <DownloadCard
      v-if="videoStore.downloads.length > 0"
      :downloads="videoStore.downloads"
      :locale="locale"
      :retrying-failed="retryingFailedDownloads"
      :cancelling-all="cancellingAllDownloads"
      @cancel="handleCancelDownload"
      @cancel-all="handleCancelAllDownloads"
      @retry="handleRetryDownload"
      @retry-failed="handleRetryFailedDownloads"
      @refresh="handleRefreshDownload"
      @query="handleQueryDownload"
      @handoff="handleBrowserDownload"
      @open-folder="handleOpenDownloadFolder"
      @clear-completed="handleClearCompleted"
    />

    <p
      v-if="showInAppBanner"
      data-in-app-browser-banner
      role="status"
      class="relative z-40 border-b border-amber-200 bg-amber-50/95 px-4 py-2 text-center text-xs sm:text-sm text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/90 dark:text-amber-100"
    >
      {{
        locale === "en"
          ? "In-app browser detected. Saving files may be restricted — please open in your system browser."
          : "检测到应用内置浏览器，保存文件可能受限，请在系统浏览器中打开。"
      }}
    </p>

    <HeaderNav
      :is-dark="isDark"
      :locale="locale"
      :active-platform-id="activePlatformId"
      :extension-connected="extensionConnected"
      :extension-version="extensionVersion"
      :latest-extension-version="latestExtensionVersion"
      @toggle-theme="toggleTheme"
      @set-locale="setLocale"
      @open-extension="openExtensionModal"
      @navigate-route="handleNavigateRoute"
    />

    <main class="max-w-7xl mx-auto px-4 pb-8 pt-0 relative z-10">
      <HeroSection
        v-model:input-url="inputUrl"
        :is-ready="isReady"
        :is-loading="parseButton.isLoading.value"
        :is-error="!!parseError || parseButton.state.value === 'error'"
        :parse-error="parseError"
        :parse-error-code="parseErrorCode"
        :parse-error-status="parseErrorStatus"
        :parse-error-retry-after="parseErrorRetryAfter"
        :parse-status-text="parseStatusText"
        :platform-mismatch="platformMismatchDetected"
        :extension-action="extensionErrorAction"
        :locale="locale"
        :current-platform="currentPlatform"
        :landing-content="platformLanding"
        @parse="parseVideo"
        @cancel="cancelParse"
        @select-platform="selectPlatform"
        @switch-all-retry="switchToAllAndRetry"
        @open-extension="openExtensionModal"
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
        :locale="locale"
        @navigate-route="handleNavigateRoute"
      />
      <TutorialSection v-if="!activePlatformId || !platformLanding" :locale="locale" />
      <FaqSection v-if="!activePlatformId || !platformLanding" :locale="locale" />
    </main>

    <FooterSection
      :locale="locale"
      :active-platform-id="activePlatformId"
      @open-extension="openExtensionModal"
      @navigate-route="handleNavigateRoute"
    />
  </div>
</template>
