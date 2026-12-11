<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import {
  EXTENSION_RELEASE_ID,
  LATEST_EXTENSION_VERSION,
  buildExtensionDownloadFilename,
  evaluateExtensionVersionRelation,
} from "../core/extensionRelease";
import { buildExtensionRoutePath } from "../seo/routes";

const props = withDefaults(
  defineProps<{
    locale?: string;
    extensionConnected?: boolean;
    extensionVersion?: string;
    latestExtensionVersion?: string;
    latestExtensionSha256?: string;
    isMobile?: boolean;
  }>(),
  {
    locale: "zh-CN",
    extensionConnected: false,
    extensionVersion: "",
    latestExtensionVersion: "",
    latestExtensionSha256: "",
    isMobile: false,
  },
);

const emit = defineEmits<{
  (e: "close"): void;
  (
    e: "navigate-route",
    payload: {
      locale: "zh-CN" | "en";
      platformId: null;
      routeKind: "extension";
    },
  ): void;
}>();

const CHROME_EXTENSIONS_URL = "chrome://extensions";
const copied = ref(false);
const copiedSha = ref(false);
const copiedDesktopLink = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let copiedShaTimer: ReturnType<typeof setTimeout> | undefined;
let copiedDesktopTimer: ReturnType<typeof setTimeout> | undefined;

const extensionGuideHref = computed(() =>
  buildExtensionRoutePath(props.locale === "en" ? "en" : "zh-CN"),
);

const normalizedSha256 = computed(() =>
  /^[a-f0-9]{64}$/i.test((props.latestExtensionSha256 || "").trim())
    ? props.latestExtensionSha256.trim().toLowerCase()
    : "",
);

const shortSha256 = computed(() =>
  normalizedSha256.value
    ? `${normalizedSha256.value.slice(0, 12)}…${normalizedSha256.value.slice(-8)}`
    : "",
);

const effectiveLatestVersion = computed(
  () => (props.latestExtensionVersion || "").trim() || LATEST_EXTENSION_VERSION,
);

const versionRelation = computed(() =>
  evaluateExtensionVersionRelation(
    props.extensionVersion,
    effectiveLatestVersion.value,
    Boolean(props.extensionConnected),
  ),
);

const isUpgradeMode = computed(() => versionRelation.value === "outdated");
const userSelectedModalMode = ref<"install" | "upgrade" | null>(null);
const activeModalMode = computed<"install" | "upgrade">(
  () =>
    userSelectedModalMode.value ?? (isUpgradeMode.value ? "upgrade" : "install"),
);
const showingUpgradeSteps = computed(() => activeModalMode.value === "upgrade");

const isAheadOfHosted = computed(() => versionRelation.value === "ahead");

const isUpToDate = computed(
  () =>
    versionRelation.value === "current" || versionRelation.value === "ahead",
);

const zipDownloadFilename = computed(() =>
  buildExtensionDownloadFilename(effectiveLatestVersion.value),
);

const copy = computed(() => {
  const upgrade = showingUpgradeSteps.value;
  const latestVer = effectiveLatestVersion.value;
  const currentVersion = props.extensionVersion || "";
  if (props.locale === "en") {
    return {
      badge: isUpgradeMode.value
        ? `Upgrade v${currentVersion} → v${latestVer} (keeps history & settings)`
        : `Chrome MV3 Native Side Panel v${latestVer} · Anonymous Ready`,
      title: "DokiTool Chrome Extension",
      subtitle:
        "18 core platforms + 1,000+ long-tail sites: Bilibili 1080P & YouTube 4K60 lossless local muxing without Tampermonkey, plus automatic Web page handshake.",
      closeLabel: "Close dialog",
      ctaLabel: isUpgradeMode.value
        ? `Download Latest Extension v${latestVer} (.zip)`
        : "Download Extension (.zip)",
      ctaHint:
        "Anonymous ready (optional personal key in settings) · Desktop Chrome 116+ / Edge",
      guideTitle: upgrade
        ? "2-Step Overwrite Upgrade"
        : "3-Step Quick Install",
      step1Title: upgrade
        ? "Download & Overwrite Existing Folder"
        : "Download & Extract ZIP",
      step1Prefix: upgrade
        ? "Download "
        : "Download ",
      step1Suffix: upgrade
        ? " and extract it, overwriting the existing extension folder."
        : " and extract it to a local folder.",
      step2Title: upgrade
        ? "Reload in Extensions Page"
        : "Enable Developer Mode",
      step2Prefix: "Open ",
      step2Suffix: upgrade
        ? " and click Reload on the DokiTool card (keeps history & settings)."
        : ' and toggle on "Developer mode" in the top-right corner.',
      copyUrl: "Copy URL",
      copiedUrl: "Copied",
      step3Title: "Drag Folder to Load",
      step3Prefix: "Drag the extracted folder ",
      step3Strong: "onto chrome://extensions",
      step3Suffix:
        ' (or click "Load unpacked") and pin DokiTool to the toolbar.',
      updateSummary: "Privacy, download behavior & legacy upgrade notes",
      updateLabel: "Privacy & Updates:",
      updateNote:
        "Zero cookies, zero page script injection, zero <all_urls>. Direct files hand off to Chrome's native downloader, while all 11 scoped DNR rules (1001–1011, initiator-locked, cookie-stripped) apply exclusively to extension-initiated media downloads and zero-cookie parse requests. If you previously installed an early random-ID test build, remove the old card in chrome://extensions once before dragging the new folder; future updates only require overwriting and refreshing.",
      upToDateNotice: isAheadOfHosted.value
        ? `Connected extension v${currentVersion} is newer than the currently hosted package v${latestVer} — no downgrade or reinstall needed.`
        : `Connected extension v${currentVersion || latestVer} is already up to date — no reinstall needed.`,
      overwriteTip:
        'Tip: Avoid extracting into a duplicate "(1)" folder. Check "Details" → "Source" in chrome://extensions if unsure.',
    };
  }
  return {
    badge: isUpgradeMode.value
      ? `从 v${currentVersion} 升级至 v${latestVer}（保留任务历史与设置）`
      : `Chrome MV3 侧边栏原生扩展 v${latestVer} · 匿名直用`,
    title: "DokiTool Chrome 扩展",
    subtitle:
      "18 核心平台 + 1000+ 长尾站点：B 站 1080P & YouTube 4K60 免油猴本地无损合流、防盗链直下与网页端自动联动。",
    closeLabel: "关闭弹窗",
    ctaLabel: isUpgradeMode.value
      ? `下载新版 Chrome 扩展包 v${latestVer}（.zip）`
      : "下载 Chrome 扩展包（.zip）",
    ctaHint:
      "匿名开箱即用，无需登录（可选配置个人 Key）· 支持桌面 Chrome 116+ / Edge",
    guideTitle: upgrade ? "2 步覆盖升级" : "3 步快速安装",
    step1Title: upgrade ? "下载最新 ZIP 并覆盖原目录" : "下载并解压 ZIP",
    step1Prefix: upgrade ? "下载最新 " : "下载 ",
    step1Suffix: upgrade
      ? " 并解压覆盖原扩展文件夹。"
      : " 并解压到本地文件夹。",
    step2Title: upgrade
      ? "在扩展管理页点击「刷新」"
      : "打开扩展页并开启开发者模式",
    step2Prefix: "打开 ",
    step2Suffix: upgrade
      ? "，点击 DokiTool 卡片「刷新」即可生效（保留历史与设置）。"
      : "，打开右上角「开发者模式」开关。",
    copyUrl: "复制地址",
    copiedUrl: "已复制",
    step3Title: "拖入文件夹完成加载",
    step3Prefix: "把解压出的文件夹",
    step3Strong: "直接拖进 chrome://extensions",
    step3Suffix:
      "（或点「加载已解压的扩展程序」），固定图标即可打开侧边栏。",
    updateSummary: "隐私边界、下载器与旧版升级说明",
    updateLabel: "隐私与更新：",
    updateNote:
      "零 Cookie、零网页脚本注入、零 <all_urls>；直链大文件交由浏览器原生下载器承接，全部 11 条 DNR 规则（1001–1011，仅限扩展自身发起并主动剥离 Cookie）仅作用于扩展发起的防盗链媒体下载与零 Cookie 解析请求。如之前安装过早期随机 ID 测试版，请先在 chrome://extensions 移除旧卡片再拖入一次；此后均可直接覆盖刷新升级。",
    upToDateNotice: isAheadOfHosted.value
      ? `当前已连接的扩展 v${currentVersion} 高于站点当前托管版本 v${latestVer}，无需降级或重新安装。`
      : `当前已连接的扩展 v${currentVersion || latestVer} 已是最新版本，无需重复安装。`,
    overwriteTip:
      "防踩坑：请直接覆盖原目录避免生成 (1) 重复文件夹；忘了路径可在 chrome://extensions 点「详情」→ 查看「来源」。",
  };
});

const copyTextValue = async (text: string): Promise<boolean> => {
  let ok = false;
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {
    ok = false;
  }

  if (!ok && typeof document !== "undefined") {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
  return ok;
};

const copyExtensionsUrl = async () => {
  if (await copyTextValue(CHROME_EXTENSIONS_URL)) {
    copied.value = true;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copied.value = false;
      copiedTimer = undefined;
    }, 2000);
  }
};

const copySha256 = async () => {
  if (!normalizedSha256.value) return;
  if (await copyTextValue(normalizedSha256.value)) {
    copiedSha.value = true;
    if (copiedShaTimer) clearTimeout(copiedShaTimer);
    copiedShaTimer = setTimeout(() => {
      copiedSha.value = false;
      copiedShaTimer = undefined;
    }, 2000);
  }
};

const copyDesktopGuideLink = async () => {
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://snap.dokitool.com";
  if (await copyTextValue(`${origin}${extensionGuideHref.value}`)) {
    copiedDesktopLink.value = true;
    if (copiedDesktopTimer) clearTimeout(copiedDesktopTimer);
    copiedDesktopTimer = setTimeout(() => {
      copiedDesktopLink.value = false;
      copiedDesktopTimer = undefined;
    }, 2000);
  }
};

const onOpenGuidePage = (event: MouseEvent) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  event.preventDefault();
  emit("close");
  emit("navigate-route", {
    locale: props.locale === "en" ? "en" : "zh-CN",
    platformId: null,
    routeKind: "extension",
  });
};

const dialogPanelRef = ref<HTMLElement | null>(null);
const closeBtnRef = ref<HTMLButtonElement | null>(null);
let previouslyFocusedEl: HTMLElement | null = null;

const getFocusableElements = (): HTMLElement[] => {
  const panel = dialogPanelRef.value;
  if (!panel) return [];
  return Array.from(
    panel.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), summary, input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => {
    const closedDetails = el.closest("details:not([open])");
    if (closedDetails && el.parentElement !== closedDetails) return false;
    return el.offsetParent !== null || el === document.activeElement;
  });
};

const handleKeydown = (e: KeyboardEvent) => {
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
    return;
  }
  if (e.key === "Tab") {
    const focusables = getFocusableElements();
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (!active || active === first || !dialogPanelRef.value?.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !dialogPanelRef.value?.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }
};

onMounted(() => {
  if (typeof document !== "undefined" && typeof HTMLElement !== "undefined") {
    previouslyFocusedEl =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }
  window.addEventListener("keydown", handleKeydown);
  void nextTick(() => {
    closeBtnRef.value?.focus?.();
  });
});

onUnmounted(() => {
  window.removeEventListener("keydown", handleKeydown);
  if (copiedTimer) clearTimeout(copiedTimer);
  if (copiedShaTimer) clearTimeout(copiedShaTimer);
  if (copiedDesktopTimer) clearTimeout(copiedDesktopTimer);
  if (previouslyFocusedEl && previouslyFocusedEl.isConnected) {
    previouslyFocusedEl.focus?.();
  }
  previouslyFocusedEl = null;
});
</script>

<template>
  <Teleport to="body">
    <Transition name="ext-modal" appear>
      <div
        class="fixed inset-0 z-[10000] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="extension-modal-title"
        @click.self="emit('close')"
      >
        <div
          ref="dialogPanelRef"
          :data-extension-modal-mode="activeModalMode"
          :data-extension-version-relation="versionRelation"
          class="theme-colors relative w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-400/20 dark:bg-[#11192c]"
        >
          <div class="p-4 sm:p-5">
            <div class="flex items-start justify-between gap-3">
              <div class="space-y-1">
                <span
                  :class="[
                    'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium',
                    isUpgradeMode
                      ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-300'
                      : 'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-400/35 dark:bg-indigo-500/15 dark:text-indigo-300',
                  ]"
                >
                  <svg
                    class="h-3.5 w-3.5 shrink-0"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path
                      d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 2c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z"
                    />
                  </svg>
                  <span>{{ copy.badge }}</span>
                </span>
                <h2
                  id="extension-modal-title"
                  class="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white tracking-tight"
                >
                  {{ copy.title }}
                </h2>
              </div>

              <button
                ref="closeBtnRef"
                type="button"
                @click="emit('close')"
                :aria-label="copy.closeLabel"
                class="shrink-0 rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e2c4a] dark:hover:text-slate-100 ux-focus"
              >
                <svg
                  class="h-5 w-5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            <p class="mt-2 text-xs sm:text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              {{ copy.subtitle }}
            </p>

            <div
              v-if="isUpToDate"
              data-extension-up-to-date
              class="mt-3 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
            >
              <svg
                class="h-4 w-4 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>{{ copy.upToDateNotice }}</span>
            </div>

            <div
              v-if="isMobile"
              data-extension-modal-mobile-notice
              class="mt-3 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
            >
              <p>
                {{
                  locale === "en"
                    ? "Desktop Chrome 116+ / Edge is required to install unpacked MV3 extensions. Pure-web platforms (Douyin 4K, Xiaohongshu, Kuaishou) work directly on your phone."
                    : "Chrome MV3 离线扩展仅支持桌面端 Chrome 116+ / Edge；手机端可直接免扩展使用抖音 4K、小红书、快手等纯网页通道。"
                }}
              </p>
              <button
                type="button"
                data-copy-desktop-guide-link
                @click="copyDesktopGuideLink"
                class="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 dark:border-amber-500/40 dark:bg-slate-800 dark:text-amber-200"
              >
                {{
                  copiedDesktopLink
                    ? locale === "en"
                      ? "Copied link for desktop"
                      : "已复制电脑端安装页链接"
                    : locale === "en"
                      ? "Copy install link for desktop"
                      : "复制扩展页链接到电脑打开"
                }}
              </button>
            </div>

            <div class="mt-3 rounded-xl border border-indigo-200/80 bg-indigo-50/50 p-3 dark:border-indigo-400/25 dark:bg-[#17223b]">
              <a
                href="/helper/dokitool-chrome-extension.zip"
                :download="zipDownloadFilename"
                data-extension-zip-link
                class="btn-primary-gradient flex w-full items-center justify-center gap-2 text-center text-sm"
              >
                <svg
                  class="h-4 w-4 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" x2="12" y1="15" y2="3" />
                </svg>
                <span>{{ copy.ctaLabel }}</span>
              </a>
              <p class="mt-2 text-center text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                {{ copy.ctaHint }}
              </p>
              <div class="mt-2 flex flex-wrap items-center justify-center gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                <span
                  class="font-mono"
                  :title="
                    locale === 'en'
                      ? 'Fixed extension ID from manifest key for stable web handshake and upgrades'
                      : '由 manifest key 派生的固定扩展 ID，用于稳定网页握手与覆盖升级'
                  "
                >ID: {{ EXTENSION_RELEASE_ID.slice(0, 12) }}…</span>
                <button
                  v-if="shortSha256"
                  type="button"
                  data-modal-copy-sha256
                  @click="copySha256"
                  class="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 font-mono text-[11px] text-slate-700 dark:border-slate-400/25 dark:bg-[#11192c] dark:text-slate-200 ux-focus"
                  :title="normalizedSha256"
                >
                  <span>SHA-256: {{ shortSha256 }}</span>
                  <span class="text-indigo-700 dark:text-indigo-300">{{ copiedSha ? (locale === "en" ? "Copied" : "已复制") : (locale === "en" ? "Copy" : "复制") }}</span>
                </button>
                <a
                  :href="extensionGuideHref"
                  data-extension-modal-guide-link
                  @click="onOpenGuidePage"
                  class="font-medium text-indigo-700 hover:underline dark:text-indigo-300 ux-focus rounded"
                >
                  {{
                    locale === "en"
                      ? "SHA-256, Permissions & Audit Guide →"
                      : "完整校验、权限公示与教程 →"
                  }}
                </a>
              </div>
            </div>

            <div class="mt-3.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <h3 class="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  {{ copy.guideTitle }}
                </h3>
                <div
                  class="inline-flex rounded-lg border border-slate-200 bg-slate-100/80 p-0.5 text-[11px] dark:border-slate-700 dark:bg-[#0d1526]"
                  role="tablist"
                >
                  <button
                    type="button"
                    role="tab"
                    data-modal-guide-mode="install"
                    :aria-selected="!showingUpgradeSteps"
                    :class="[
                      'rounded-md px-2 py-0.5 font-medium transition-colors',
                      !showingUpgradeSteps
                        ? 'bg-white text-indigo-700 shadow-sm dark:bg-[#17223b] dark:text-indigo-300'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200',
                    ]"
                    @click="userSelectedModalMode = 'install'"
                  >
                    {{ locale === "en" ? "First Install" : "首次安装" }}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    data-modal-guide-mode="upgrade"
                    :aria-selected="showingUpgradeSteps"
                    :class="[
                      'rounded-md px-2 py-0.5 font-medium transition-colors',
                      showingUpgradeSteps
                        ? 'bg-white text-amber-800 shadow-sm dark:bg-[#17223b] dark:text-amber-300'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200',
                    ]"
                    @click="userSelectedModalMode = 'upgrade'"
                  >
                    {{ locale === "en" ? "Upgrade" : "覆盖升级" }}
                  </button>
                </div>
              </div>

              <ol class="mt-2 space-y-2">
                <li class="flex gap-2.5 rounded-xl border border-slate-200/80 bg-slate-50/80 p-2.5 dark:border-slate-400/15 dark:bg-[#17223b]">
                  <span
                    :class="[
                      'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white mt-0.5',
                      showingUpgradeSteps ? 'bg-amber-700' : 'bg-indigo-600',
                    ]"
                  >
                    1
                  </span>
                  <div class="min-w-0 flex-1 text-xs">
                    <p class="font-semibold text-slate-900 dark:text-slate-100 text-sm leading-snug">
                      {{ copy.step1Title }}
                    </p>
                    <p class="mt-0.5 leading-relaxed text-slate-600 dark:text-slate-300">
                      {{ copy.step1Prefix }}<code class="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[11px] text-slate-800 dark:bg-[#0d1526] dark:text-slate-100">{{ zipDownloadFilename }}</code>{{ copy.step1Suffix }}
                    </p>
                    <p
                      v-if="showingUpgradeSteps"
                      data-extension-overwrite-tip
                      class="mt-1.5 rounded-lg border border-amber-200/80 bg-amber-50/80 px-2.5 py-1 text-[11px] leading-relaxed text-amber-900 dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-200"
                    >
                      {{ copy.overwriteTip }}
                    </p>
                  </div>
                </li>

                <li class="flex gap-2.5 rounded-xl border border-slate-200/80 bg-slate-50/80 p-2.5 dark:border-slate-400/15 dark:bg-[#17223b]">
                  <span
                    :class="[
                      'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white mt-0.5',
                      showingUpgradeSteps ? 'bg-amber-700' : 'bg-indigo-600',
                    ]"
                  >
                    2
                  </span>
                  <div class="min-w-0 flex-1 text-xs">
                    <p class="font-semibold text-slate-900 dark:text-slate-100 text-sm leading-snug">
                      {{ copy.step2Title }}
                    </p>
                    <p class="mt-0.5 leading-relaxed text-slate-600 dark:text-slate-300">
                      {{ copy.step2Prefix }}<code class="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[11px] text-slate-800 dark:bg-[#0d1526] dark:text-slate-100">{{ CHROME_EXTENSIONS_URL }}</code>{{ copy.step2Suffix }}
                    </p>
                    <div class="mt-1.5 flex flex-wrap items-center gap-2">
                      <code class="rounded-lg border border-slate-200 bg-white px-2 py-0.5 font-mono text-xs text-slate-800 dark:border-slate-400/20 dark:bg-[#0d1526] dark:text-slate-200">
                        {{ CHROME_EXTENSIONS_URL }}
                      </code>
                      <button
                        type="button"
                        data-copy-chrome-extensions-url
                        @click="copyExtensionsUrl"
                        class="inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-xs font-medium transition-colors ux-focus"
                        :class="
                          copied
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300'
                            : 'border-slate-300 bg-white text-slate-700 hover:border-indigo-500 hover:text-indigo-700 dark:border-slate-400/25 dark:bg-[#11192c] dark:text-slate-200 dark:hover:border-indigo-400 dark:hover:text-indigo-300'
                        "
                      >
                        <svg
                          v-if="copied"
                          class="h-3.5 w-3.5 shrink-0"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                        <svg
                          v-else
                          class="h-3.5 w-3.5 shrink-0"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                        </svg>
                        <span>{{ copied ? copy.copiedUrl : copy.copyUrl }}</span>
                      </button>
                    </div>
                  </div>
                </li>

                <li
                  v-if="!showingUpgradeSteps"
                  class="flex gap-2.5 rounded-xl border border-slate-200/80 bg-slate-50/80 p-2.5 dark:border-slate-400/15 dark:bg-[#17223b]"
                >
                  <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white mt-0.5">
                    3
                  </span>
                  <div class="min-w-0 flex-1 text-xs">
                    <p class="font-semibold text-slate-900 dark:text-slate-100 text-sm leading-snug">
                      {{ copy.step3Title }}
                    </p>
                    <p class="mt-0.5 leading-relaxed text-slate-600 dark:text-slate-300">
                      {{ copy.step3Prefix }}<strong class="font-semibold text-slate-900 dark:text-slate-100">{{ copy.step3Strong }}</strong>{{ copy.step3Suffix }}
                    </p>
                  </div>
                </li>
              </ol>
            </div>

            <details class="mt-3 border-t border-slate-200 pt-2.5 text-xs leading-relaxed text-slate-600 dark:border-slate-400/15 dark:text-slate-300">
              <summary class="cursor-pointer select-none font-medium text-slate-700 hover:text-indigo-700 dark:text-slate-200 dark:hover:text-indigo-300 ux-focus rounded">
                {{ copy.updateSummary }}
              </summary>
              <p class="mt-1.5">
                <span class="font-semibold text-slate-800 dark:text-slate-100">{{ copy.updateLabel }}</span>
                {{ copy.updateNote }}
              </p>
            </details>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.ext-modal-enter-active,
.ext-modal-leave-active {
  transition: opacity 0.2s ease;
}

.ext-modal-enter-from,
.ext-modal-leave-to {
  opacity: 0;
}
</style>
