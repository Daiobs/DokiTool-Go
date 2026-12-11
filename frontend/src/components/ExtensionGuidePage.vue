<script setup lang="ts">
import { computed, getCurrentInstance, onMounted, onUnmounted, ref } from "vue";
import AppIcon from "./AppIcon.vue";
import {
  EXTENSION_RELEASE_ID,
  EXTENSION_ZIP_PATH,
  LATEST_EXTENSION_VERSION,
  buildExtensionDownloadFilename,
  evaluateExtensionVersionRelation,
} from "../core/extensionRelease";
import {
  EXTENSION_DECLARED_PERMISSIONS,
  detectDesktopGuideOs,
  type DesktopGuideOs,
} from "../core/extensionPermissions";
import { copyTextToClipboard } from "../utils/clipboard";
import { buildRoutePath } from "../seo/routes";
import type { CorePlatformId } from "../seo/platformLandingTypes";

const props = withDefaults(
  defineProps<{
    locale?: "zh-CN" | "en";
    extensionConnected?: boolean;
    extensionVersion?: string;
    latestExtensionVersion?: string;
    latestExtensionSha256?: string;
    extensionZipBytes?: number | null;
    isMobile?: boolean;
  }>(),
  {
    locale: "zh-CN",
    extensionConnected: false,
    extensionVersion: "",
    latestExtensionVersion: "",
    latestExtensionSha256: "",
    extensionZipBytes: null,
    isMobile: false,
  },
);

const emit = defineEmits<{
  (
    e: "navigate-route",
    payload: {
      locale: "zh-CN" | "en";
      platformId: CorePlatformId | null;
      routeKind?: "home" | "platform" | "extension";
    },
  ): void;
  (e: "recheck-extension"): void;
  (e: "copy-feedback", ok: boolean): void;
}>();

const CHROME_EXTENSIONS_URL = "chrome://extensions";
const isEn = computed(() => props.locale === "en");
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
const isAheadOfHosted = computed(() => versionRelation.value === "ahead");
const isUpToDate = computed(
  () =>
    versionRelation.value === "current" || versionRelation.value === "ahead",
);
const zipFilename = computed(() =>
  buildExtensionDownloadFilename(effectiveLatestVersion.value),
);
const formattedZipSize = computed(() => {
  const bytes = Number(props.extensionZipBytes || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
});
const normalizedSha256 = computed(() =>
  /^[a-f0-9]{64}$/i.test((props.latestExtensionSha256 || "").trim())
    ? props.latestExtensionSha256.trim().toLowerCase()
    : "",
);

const selectedOs = ref<DesktopGuideOs>("windows");
let userSelectedOs = false;
const selectOs = (os: DesktopGuideOs) => {
  userSelectedOs = true;
  selectedOs.value = os;
};
const userSelectedGuideMode = ref<"install" | "upgrade" | null>(null);
const activeGuideMode = computed<"install" | "upgrade">(
  () =>
    userSelectedGuideMode.value ?? (isUpgradeMode.value ? "upgrade" : "install"),
);
const selectGuideMode = (mode: "install" | "upgrade") => {
  userSelectedGuideMode.value = mode;
};
if (getCurrentInstance()) {
  onMounted(() => {
    if (!userSelectedOs) {
      selectedOs.value = detectDesktopGuideOs();
    }
  });
}
const openFaqIndex = ref<number | null>(0);
const copiedKey = ref("");
const checking = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let checkingTimer: ReturnType<typeof setTimeout> | undefined;

const homeHref = computed(() => buildRoutePath(props.locale, null));
const pureWebLinks = computed(() => {
  const items: Array<{ id: CorePlatformId; zh: string; en: string }> = [
    { id: "douyin", zh: "抖音 4K 无水印", en: "Douyin 4K" },
    { id: "xiaohongshu", zh: "小红书图集/实况", en: "Xiaohongshu" },
    { id: "kuaishou", zh: "快手无水印", en: "Kuaishou" },
  ];
  return items.map((item) => ({
    id: item.id,
    href: buildRoutePath(props.locale, item.id),
    label: isEn.value ? item.en : item.zh,
  }));
});

const extensionPlatformLinks = computed(() => {
  const items: Array<{ id: CorePlatformId; zh: string; en: string; perkZh: string; perkEn: string }> = [
    { id: "youtube", zh: "YouTube", en: "YouTube", perkZh: "4K60 无损合流 & 双语字幕", perkEn: "4K60 lossless mux & bilingual subtitles" },
    { id: "bilibili", zh: "B站", en: "Bilibili", perkZh: "免登录 1080P DASH & 多 P 队列", perkEn: "No-login 1080P DASH & multi-part queue" },
    { id: "tiktok", zh: "TikTok", en: "TikTok", perkZh: "零 Cookie 协同解析 & DNR 直下", perkEn: "Zero-cookie parse & DNR direct save" },
    { id: "weibo", zh: "微博", en: "Weibo", perkZh: "防盗链视频零中转直下", perkEn: "Referer-protected direct save" },
    { id: "pinterest", zh: "Pinterest", en: "Pinterest", perkZh: "自适应 HLS 无损封装 MP4", perkEn: "Adaptive HLS lossless MP4 remux" },
    { id: "x", zh: "X (Twitter)", en: "X (Twitter)", perkZh: "高清 MP4 & HLS 无损封装", perkEn: "HD MP4 & HLS lossless remux" },
    { id: "instagram", zh: "Instagram", en: "Instagram", perkZh: "Reels 分离音视频无损合流", perkEn: "Reels split DASH lossless mux" },
  ];
  return items.map((item) => ({
    id: item.id,
    href: buildRoutePath(props.locale, item.id),
    label: isEn.value ? item.en : item.zh,
    perk: isEn.value ? item.perkEn : item.perkZh,
  }));
});

const verifyCommandMac = computed(() => `shasum -a 256 ~/Downloads/${zipFilename.value}`);
const verifyCommandWin = computed(
  () => `certutil -hashfile "%USERPROFILE%\\Downloads\\${zipFilename.value}" SHA256`,
);

const declaredPermissions = computed(() =>
  EXTENSION_DECLARED_PERMISSIONS.map((entry) => ({
    name: entry.name,
    purpose: isEn.value ? entry.purposeEn : entry.purposeZh,
  })),
);

const forbiddenGuarantees = computed(() =>
  isEn.value
    ? [
        { name: "Zero cookies permission", detail: "Never reads, exports, or forwards any site login cookies." },
        { name: "Zero content_scripts", detail: "Never injects scripts into web pages or modifies third-party DOM." },
        { name: "Zero <all_urls> wildcard", detail: "host_permissions are explicitly pinned to whitelisted media CDNs, zero-cookie YouTube/TikTok parse endpoints, and snap.dokitool.com." },
        { name: "Zero scripting / debugger API", detail: "Cannot execute arbitrary code in your tabs or inspect private pages." },
        { name: "Zero history / browsing tracking", detail: "Does not read your browsing history or send analytics beacons." },
      ]
    : [
        { name: "零 cookies 权限", detail: "绝不读取、收集或转发任何网站的登录态 Cookie。" },
        { name: "零 content_scripts 注入", detail: "不向任何网页注入脚本，不篡改第三方站点 DOM。" },
        { name: "零 <all_urls> 通配权限", detail: "host_permissions 严格白名单限定于媒体 CDN、零 Cookie YouTube/TikTok 解析端点与 snap.dokitool.com。" },
        { name: "零 scripting / debugger 权限", detail: "无法在你的标签页中注入执行任意代码或窥探私密页面。" },
        { name: "零浏览历史与遥测追踪", detail: "不读取浏览器历史记录，不附带第三方埋点或广告脚本。" },
      ],
);

const pitfalls = computed(() =>
  isEn.value
    ? [
        {
          title: "Windows: click 'Extract All', don't drag out of ZIP preview",
          detail: "Opening a .zip inside Windows File Explorer only previews it. Right-click the ZIP → 'Extract All…' first, then load the extracted folder.",
        },
        {
          title: "Keep the extracted folder in a permanent location",
          detail: "Chrome loads unpacked extensions directly from that folder. Move it to a stable directory (e.g. Documents/DokiTool-Extension) and do not delete it after installing.",
        },
        {
          title: "Select the folder containing manifest.json",
          detail: "If your extractor created a wrapper folder (e.g. dokitool-chrome-extension/dokitool-chrome-extension/), drag or pick the inner folder that directly contains manifest.json.",
        },
        {
          title: "Upgrading: overwrite in place to keep history",
          detail: "Avoid extracting into a duplicate '(1)' folder. Forgot your folder path? Click 'Details' on DokiTool in chrome://extensions and check 'Source'.",
        },
      ]
    : [
        {
          title: "Windows 请务必右键「全部解压缩」，不要直接双击预览拖拽",
          detail: "Windows 资源管理器双击 ZIP 仅是只读预览；请先右键选择「全部解压缩…」生成真实目录后再加载。",
        },
        {
          title: "请保留解压后的文件夹，不要安装完就删除或移入废纸篓",
          detail: "Chrome 会持续从该目录加载已解压扩展；建议放在「文档/DokiTool-Extension」等固定目录并长期保留。",
        },
        {
          title: "加载包含 manifest.json 的那一层目录",
          detail: "若解压工具多套了一层同名目录，请拖入或选择直接包含 manifest.json 的内层文件夹。",
        },
        {
          title: "升级时直接覆盖原目录，避免生成 (1) 重复文件夹",
          detail: "覆盖原目录后在 chrome://extensions 点刷新即可保留所有设置与任务历史；忘了原目录可点卡片「详情」→ 查看「来源」。",
        },
      ],
);

const faqs = computed(() =>
  isEn.value
    ? [
        {
          q: "Why does DokiTool use Developer Mode instead of the Chrome Web Store?",
          a: "Distributing an unpacked offline ZIP with a fixed extension ID lets us ship rapid upstream parser fixes without multi-day review delays while keeping browser handshake and local settings stable across upgrades. The ZIP archive itself is not independently signed: compare your local file against the SHA-256 checksum published over HTTPS on this page (/helper/extension-version.json) to verify download integrity, and inspect manifest.json directly after extracting.",
        },
        {
          q: "Does the extension read my browser cookies or inject scripts into web pages?",
          a: "No. manifest.json declares zero cookies permission, zero content_scripts, and zero <all_urls> host wildcards. All 11 scoped DNR rules (1001–1011) are initiator-locked to the extension, strip cookies, and only apply to extension-initiated media downloads and zero-cookie YouTube/TikTok parse requests.",
        },
        {
          q: "Can I install the Chrome extension on iPhone or Android?",
          a: "No. Chrome MV3 unpacked extensions require desktop Chrome 116+ or Microsoft Edge. Mobile users can use pure-web platforms such as Douyin 4K, Xiaohongshu, and Kuaishou directly in their phone browser.",
        },
        {
          q: "How do I upgrade without losing my task history or settings?",
          a: "Download the latest ZIP, extract it over the existing extension folder (do not create a duplicate folder), and click the Reload button on the DokiTool card in chrome://extensions.",
        },
      ]
    : [
        {
          q: "为什么采用离线包开发者模式安装，而不是先上 Chrome 应用商店？",
          a: "多平台接口更新频繁，离线解压包配合 manifest 固定扩展 ID 可在不等待数日审核的情况下及时发布修复，并保持网页握手与升级后的本地设置连续。ZIP 本身并非独立签名归档：请将本机文件与官方 HTTPS 站点（/helper/extension-version.json）公布的 SHA-256 比对以核验下载完整性，并可在解压后直接查阅 manifest.json 核对权限。",
        },
        {
          q: "开启开发者模式加载扩展安全吗？会读取 Cookie 或注入脚本吗？",
          a: "仅开启开发者模式本身不会降低浏览器安全性。DokiTool 扩展 manifest.json 声明零 cookies 权限、零 content_scripts、零 <all_urls> 通配符，全部 11 条 DNR 规则（1001–1011）均锁定为扩展自身发起，主动剥离 Cookie 且仅作用于媒体下载与零 Cookie YouTube/TikTok 解析请求。",
        },
        {
          q: "手机端（iPhone / Android）可以安装这个 Chrome 扩展吗？",
          a: "不支持。Chrome MV3 离线扩展仅适用于桌面端 Chrome 116+ 或 Microsoft Edge；手机用户可直接在浏览器中使用抖音 4K、小红书、快手等纯网页免扩展解析通道。",
        },
        {
          q: "后续升级扩展会丢失我的历史记录和设置吗？",
          a: "不会。下载新版 ZIP 解压并直接覆盖原扩展文件夹（避免产生 (1) 重复目录），再在 chrome://extensions 点击 DokiTool 卡片的刷新按钮即可无感升级。",
        },
      ],
);

const copyWithFeedback = async (key: string, text: string) => {
  if (!text) {
    emit("copy-feedback", false);
    return;
  }
  const ok = await copyTextToClipboard(text);
  if (ok) {
    copiedKey.value = key;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copiedKey.value = "";
      copiedTimer = undefined;
    }, 2000);
  }
  emit("copy-feedback", ok);
};

const copyPageLinkForDesktop = () => {
  const url =
    typeof window !== "undefined" && window.location?.href
      ? window.location.href
      : isEn.value
        ? "https://snap.dokitool.com/en/extension/"
        : "https://snap.dokitool.com/extension/";
  void copyWithFeedback("desktop-link", url);
};

const handleRecheck = () => {
  checking.value = true;
  emit("recheck-extension");
  if (checkingTimer) clearTimeout(checkingTimer);
  checkingTimer = setTimeout(() => {
    checking.value = false;
    checkingTimer = undefined;
  }, 800);
};

const onRouteClick = (
  event: MouseEvent,
  platformId: CorePlatformId | null,
) => {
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
  emit("navigate-route", {
    locale: props.locale,
    platformId,
    routeKind: platformId ? "platform" : "home",
  });
};

onUnmounted(() => {
  if (copiedTimer) clearTimeout(copiedTimer);
  if (checkingTimer) clearTimeout(checkingTimer);
});
</script>

<template>
  <article
    data-extension-guide-page="true"
    class="eg-page"
  >
    <nav aria-label="Breadcrumb" class="eg-breadcrumb">
      <a
        :href="homeHref"
        class="eg-breadcrumb-link"
        @click="onRouteClick($event, null)"
      >
        {{ isEn ? "Home" : "首页" }}
      </a>
      <span aria-hidden="true">/</span>
      <span class="eg-breadcrumb-cur">
        {{ isEn ? "Chrome MV3 Extension" : "Chrome MV3 官方扩展" }}
      </span>
      <a
        :href="homeHref"
        class="eg-back-link"
        @click="onRouteClick($event, null)"
      >
        {{ isEn ? "← Back to Parser" : "← 返回解析工具" }}
      </a>
    </nav>

    <header class="eg-hero">
      <div class="eg-badges">
        <span class="eg-pill eg-pill--indigo">
          MV3 Side Panel · v{{ effectiveLatestVersion }}
        </span>
        <span
          v-if="isUpToDate"
          data-extension-guide-status="connected"
          :data-extension-version-relation="versionRelation"
          class="eg-pill eg-pill--emerald"
        >
          {{
            isAheadOfHosted
              ? isEn
                ? `Connected v${extensionVersion} (Newer than hosted v${effectiveLatestVersion} · no downgrade needed)`
                : `已检测到扩展 v${extensionVersion}（高于当前托管 v${effectiveLatestVersion}，无需降级）`
              : isEn
                ? `Connected v${extensionVersion || effectiveLatestVersion} (Up to date)`
                : `已检测到扩展 v${extensionVersion || effectiveLatestVersion}（最新版）`
          }}
        </span>
        <span
          v-else-if="isUpgradeMode"
          data-extension-guide-status="outdated"
          class="eg-pill eg-pill--amber"
        >
          {{
            isEn
              ? `Connected v${extensionVersion} · Update v${effectiveLatestVersion} available`
              : `当前已连接 v${extensionVersion} · 可升级至 v${effectiveLatestVersion}`
          }}
        </span>
        <span
          v-else-if="isMobile"
          data-extension-guide-status="mobile"
          class="eg-pill eg-pill--slate"
        >
          {{ isEn ? "Desktop Chrome 116+ / Edge Required" : "仅支持桌面端 Chrome 116+ / Edge" }}
        </span>
        <span
          v-else
          data-extension-guide-status="not-detected"
          class="eg-pill eg-pill--slate"
        >
          {{ isEn ? "Extension not detected in this browser" : "当前浏览器尚未检测到扩展" }}
        </span>
      </div>

      <h1 class="eg-h1">
        {{
          isEn
            ? "DokiTool Official Chrome MV3 Extension"
            : "DokiTool Chrome MV3 官方扩展"
        }}
      </h1>
      <p class="eg-lead">
        {{
          isEn
            ? "Unlock YouTube 4K60 lossless muxing & bilingual subtitles, Bilibili login-free 1080P DASH, adaptive HLS MP4 remuxing (Pinterest / X), and referer-protected direct downloads (TikTok / Weibo) — with zero cookies, zero content scripts, and published SHA-256 download-integrity checksums."
            : "解锁 YouTube 4K60 无损合流与双语字幕、B站免登录 1080P DASH、自适应 HLS 无损封装（Pinterest / X）及防盗链零中转直下（TikTok / 微博）——零 Cookie、零网页脚本注入、公开可核对 ZIP SHA-256 完整性校验值与最小权限清单。"
        }}
      </p>

      <div v-if="isMobile" data-extension-mobile-callout="true" class="eg-mobile-callout">
        <p class="eg-mobile-callout-title">
          {{
            isEn
              ? "You are browsing on a mobile device"
              : "检测到当前为手机或平板浏览器"
          }}
        </p>
        <p class="eg-mobile-callout-text">
          {{
            isEn
              ? "Mobile Chrome and Safari cannot load unpacked Chrome MV3 extensions. Copy this page link to open on your desktop computer, or use pure-web platforms right now on mobile:"
              : "手机端浏览器无法加载桌面 Chrome MV3 扩展。你可以一键复制本页链接发到电脑打开，或直接在手机上使用免扩展的纯网页平台："
          }}
        </p>
        <div class="eg-mobile-actions">
          <button
            type="button"
            data-copy-desktop-link
            class="eg-btn eg-btn--primary"
            @click="copyPageLinkForDesktop"
          >
            {{
              copiedKey === "desktop-link"
                ? isEn
                  ? "Link copied for desktop"
                  : "已复制本页链接"
                : isEn
                  ? "Copy link for desktop Chrome"
                  : "复制链接到电脑打开"
            }}
          </button>
          <a
            v-for="link in pureWebLinks"
            :key="link.id"
            :href="link.href"
            class="eg-btn eg-btn--ghost"
            @click="onRouteClick($event, link.id)"
          >
            {{ link.label }}
          </a>
        </div>
      </div>

      <div class="eg-cta-row">
        <a
          :href="EXTENSION_ZIP_PATH"
          :download="zipFilename"
          data-extension-guide-zip-link
          class="eg-btn eg-btn--primary eg-btn--lg"
        >
          <AppIcon class="fas fa-download" />
          <span>
            {{
              isUpgradeMode
                ? isEn
                  ? `Download Update v${effectiveLatestVersion} (.zip)`
                  : `下载新版扩展包 v${effectiveLatestVersion}（.zip）`
                : isEn
                  ? `Download Extension v${effectiveLatestVersion} (.zip)`
                  : `下载 Chrome 扩展包 v${effectiveLatestVersion}（.zip）`
            }}
            <template v-if="formattedZipSize"> · {{ formattedZipSize }}</template>
          </span>
        </a>
        <button
          v-if="!isMobile"
          type="button"
          data-extension-recheck-btn
          class="eg-btn eg-btn--ghost eg-btn--lg"
          :disabled="checking"
          @click="handleRecheck"
        >
          <AppIcon :class="['fas', checking ? 'fa-spinner fa-spin' : 'fa-redo']" />
          <span>{{ isEn ? "Recheck Connection" : "重新检测扩展连接" }}</span>
        </button>
      </div>

      <div class="eg-integrity" data-extension-integrity-box>
        <div class="eg-integrity-row">
          <span class="eg-integrity-label">
            {{ isEn ? "Fixed Extension ID" : "固定扩展 ID" }}
          </span>
          <code class="eg-code" data-extension-pinned-id>{{ EXTENSION_RELEASE_ID }}</code>
          <button
            type="button"
            class="eg-mini-btn"
            @click="copyWithFeedback('id', EXTENSION_RELEASE_ID)"
          >
            {{ copiedKey === "id" ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy" : "复制") }}
          </button>
        </div>

        <div v-if="normalizedSha256" class="eg-integrity-row">
          <span class="eg-integrity-label">ZIP SHA-256</span>
          <code class="eg-code eg-code--hash" data-extension-sha256>{{ normalizedSha256 }}</code>
          <button
            type="button"
            class="eg-mini-btn"
            data-copy-sha256
            @click="copyWithFeedback('sha256', normalizedSha256)"
          >
            {{ copiedKey === "sha256" ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy" : "复制") }}
          </button>
        </div>

        <div class="eg-integrity-cmds">
          <span class="eg-integrity-label">
            {{ isEn ? "Verify download integrity" : "本机完整性校验" }}
          </span>
          <div class="eg-cmd-list">
            <button
              type="button"
              data-verify-cmd="macos"
              :class="['eg-cmd-chip', { 'eg-cmd-chip--active': selectedOs === 'macos' }]"
              @click="copyWithFeedback('cmd-mac', verifyCommandMac)"
            >
              <span>macOS / Linux: <code>shasum -a 256</code></span>
              <span class="eg-cmd-status">
                {{ copiedKey === "cmd-mac" ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy" : "复制") }}
              </span>
            </button>
            <button
              type="button"
              data-verify-cmd="windows"
              :class="['eg-cmd-chip', { 'eg-cmd-chip--active': selectedOs === 'windows' }]"
              @click="copyWithFeedback('cmd-win', verifyCommandWin)"
            >
              <span>Windows: <code>certutil -hashfile ... SHA256</code></span>
              <span class="eg-cmd-status">
                {{ copiedKey === "cmd-win" ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy" : "复制") }}
              </span>
            </button>
          </div>
        </div>

        <p class="eg-integrity-note" data-extension-trust-note>
          <template v-if="isEn">
            Verification boundary: the fixed ID comes from <code>manifest.json</code> <code>"key"</code> to keep web handshake and overwrite-upgrade settings continuous (not standalone publisher authentication). Matching the ZIP SHA-256 published over HTTPS on <code>snap.dokitool.com</code> (<code>/helper/extension-version.json</code>) verifies download integrity in transit; because this is an unpacked MV3 archive, you can also inspect <code>manifest.json</code> directly after extracting.
          </template>
          <template v-else>
            校验边界说明：固定扩展 ID 由 <code>manifest.json</code> 中的 <code>"key"</code> 字段派生，仅用于保持网页握手与覆盖升级时的本地设置连续，本身不单独构成发行方身份证明。将本机下载的 ZIP 与官方 HTTPS 站点（<code>/helper/extension-version.json</code>）公布的 SHA-256 比对可校验传输完整性；解压后也可直接查阅其中的 <code>manifest.json</code> 核对实际权限清单。
          </template>
        </p>
      </div>
    </header>

    <section class="eg-card">
      <div class="eg-section-hd">
        <h2 class="eg-h2">
          {{
            activeGuideMode === "upgrade"
              ? isEn
                ? "2-Step Overwrite Upgrade (Keeps History & Settings)"
                : "2 步覆盖升级（完整保留任务历史与设置）"
              : isEn
                ? "3-Step Desktop Install Guide"
                : "3 步桌面端快速安装指南"
          }}
        </h2>
        <div class="eg-switch-group">
          <div class="eg-segmented" role="tablist" :aria-label="isEn ? 'Guide mode' : '指引模式'">
            <button
              type="button"
              role="tab"
              data-guide-mode-tab="install"
              :aria-selected="activeGuideMode === 'install'"
              :class="['eg-seg-btn', { 'eg-seg-btn--on': activeGuideMode === 'install' }]"
              @click="selectGuideMode('install')"
            >
              {{ isEn ? "First Install" : "首次安装" }}
            </button>
            <button
              type="button"
              role="tab"
              data-guide-mode-tab="upgrade"
              :aria-selected="activeGuideMode === 'upgrade'"
              :class="['eg-seg-btn', { 'eg-seg-btn--on': activeGuideMode === 'upgrade' }]"
              @click="selectGuideMode('upgrade')"
            >
              {{ isEn ? "Upgrade" : "覆盖升级" }}
            </button>
          </div>
          <div class="eg-segmented" role="tablist" :aria-label="isEn ? 'Operating system' : '操作系统'">
            <button
              type="button"
              role="tab"
              data-guide-os-tab="windows"
              :aria-selected="selectedOs === 'windows'"
              :class="['eg-seg-btn', { 'eg-seg-btn--on': selectedOs === 'windows' }]"
              @click="selectOs('windows')"
            >
              Windows
            </button>
            <button
              type="button"
              role="tab"
              data-guide-os-tab="macos"
              :aria-selected="selectedOs === 'macos'"
              :class="['eg-seg-btn', { 'eg-seg-btn--on': selectedOs === 'macos' }]"
              @click="selectOs('macos')"
            >
              macOS
            </button>
          </div>
        </div>
      </div>

      <ol class="eg-steps" :data-guide-active-mode="activeGuideMode" :data-guide-active-os="selectedOs">
        <li class="eg-step">
          <span class="eg-step-num">1</span>
          <div class="eg-step-body">
            <h3 class="eg-h3">
              {{
                activeGuideMode === "upgrade"
                  ? isEn
                    ? "Download Latest ZIP & Overwrite Existing Folder"
                    : "下载最新 ZIP 并解压覆盖原扩展目录"
                  : isEn
                    ? "Download & Extract the ZIP Archive"
                    : "下载并完整解压 ZIP 压缩包"
              }}
            </h3>
            <p class="eg-p" data-guide-step1-desc>
              <template v-if="activeGuideMode === 'upgrade' && selectedOs === 'windows'">
                {{
                  isEn
                    ? `Download ${zipFilename} above, right-click it in File Explorer → "Extract All…", and choose your existing DokiTool extension folder to overwrite files in place (avoid creating a "(1)" duplicate folder; check Details → Source in chrome://extensions if unsure).`
                    : `点击上方按钮下载 ${zipFilename}，在文件资源管理器右键选择「全部解压缩…」，并将目标路径设为原先加载的 DokiTool 扩展目录直接替换原文件（避免生成 (1) 重复目录；忘了原目录可在 chrome://extensions 点「详情」→ 查看「来源」）。`
                }}
              </template>
              <template v-else-if="activeGuideMode === 'upgrade' && selectedOs === 'macos'">
                {{
                  isEn
                    ? `Download ${zipFilename} above, double-click it in Finder to extract, then copy and replace the contents into your existing DokiTool extension folder (note: unzipping beside the old folder in Finder creates a sibling copy instead of overwriting; check Details → Source in chrome://extensions if unsure).`
                    : `点击上方按钮下载 ${zipFilename}，在访达（Finder）中双击解压后，将新文件夹内的全部文件复制并替换到原先加载的 DokiTool 扩展目录中（注意：访达直接在同级解压会新建副本目录而不会自动覆盖；忘了原目录可在 chrome://extensions 点「详情」→ 查看「来源」）。`
                }}
              </template>
              <template v-else-if="selectedOs === 'windows'">
                {{
                  isEn
                    ? `Download ${zipFilename}, right-click it in File Explorer and choose "Extract All…", then move the extracted folder to a permanent path (e.g. Documents\\DokiTool-Extension).`
                    : `下载 ${zipFilename} 后，在文件资源管理器中右键选择「全部解压缩…」，并将解压后的文件夹放到长期保留的固定目录（例如 文档\\DokiTool-Extension）。`
                }}
              </template>
              <template v-else>
                {{
                  isEn
                    ? `Download ${zipFilename}, double-click in Finder to extract, and move the extracted folder to a permanent path (e.g. ~/Documents/DokiTool-Extension).`
                    : `下载 ${zipFilename} 后，在访达（Finder）中双击解压，并将文件夹移到固定位置（例如 文稿/DokiTool-Extension）避免误删。`
                }}
              </template>
            </p>
          </div>
        </li>

        <li class="eg-step">
          <span class="eg-step-num">2</span>
          <div class="eg-step-body">
            <h3 class="eg-h3">
              {{
                activeGuideMode === "upgrade"
                  ? isEn
                    ? "Open chrome://extensions & Click Reload"
                    : "打开 chrome://extensions 并点击刷新"
                  : isEn
                    ? "Open chrome://extensions & Enable Developer Mode"
                    : "打开 chrome://extensions 并开启开发者模式"
              }}
            </h3>
            <p class="eg-p">
              {{
                activeGuideMode === "upgrade"
                  ? isEn
                    ? "Open chrome://extensions in Chrome or Edge and click the circular Reload icon on the DokiTool card. Settings and sanitized task history stay intact."
                    : "在地址栏打开 chrome://extensions，找到 DokiTool 卡片并点击右下角「刷新」图标即可立即生效，设置与任务历史不会丢失。"
                  : isEn
                    ? 'Copy and paste chrome://extensions into your Chrome/Edge address bar, then toggle on "Developer mode" in the top-right corner.'
                    : "复制下方地址粘贴到 Chrome / Edge 地址栏并回车，开启页面右上角的「开发者模式」开关。"
              }}
            </p>
            <div class="eg-copy-row">
              <code class="eg-code">{{ CHROME_EXTENSIONS_URL }}</code>
              <button
                type="button"
                class="eg-mini-btn"
                data-guide-copy-chrome-url
                @click="copyWithFeedback('chrome-url', CHROME_EXTENSIONS_URL)"
              >
                {{
                  copiedKey === "chrome-url"
                    ? isEn
                      ? "Copied"
                      : "已复制"
                    : isEn
                      ? "Copy URL"
                      : "复制地址"
                }}
              </button>
            </div>
          </div>
        </li>

        <li v-if="activeGuideMode === 'install'" class="eg-step">
          <span class="eg-step-num">3</span>
          <div class="eg-step-body">
            <h3 class="eg-h3">
              {{ isEn ? "Drag Folder or Click 'Load Unpacked'" : "拖入文件夹或点击「加载已解压的扩展程序」" }}
            </h3>
            <p class="eg-p">
              {{
                isEn
                  ? 'Drag the extracted folder (the one directly containing manifest.json) onto the chrome://extensions page, or click "Load unpacked" in the top-left. Pin DokiTool to your toolbar, then return here — this page auto-detects connection.'
                  : "把第 1 步解压出且直接包含 manifest.json 的文件夹拖进 chrome://extensions 页面（或点左上角「加载已解压的扩展程序」选中）。完成后建议把图标固定到工具栏，切回本页即可自动识别连接状态。"
              }}
            </p>
          </div>
        </li>
      </ol>

      <div class="eg-pitfalls">
        <h3 class="eg-h3">
          {{ isEn ? "Common Sideload Pitfalls to Avoid" : "常见安装防踩坑提示" }}
        </h3>
        <div class="eg-grid-2">
          <div v-for="(item, idx) in pitfalls" :key="idx" class="eg-subcard">
            <p class="eg-subcard-title">{{ item.title }}</p>
            <p class="eg-subcard-desc">{{ item.detail }}</p>
          </div>
        </div>
      </div>
    </section>

    <section class="eg-card" data-extension-security-matrix>
      <h2 class="eg-h2">
        {{
          isEn
            ? "Security & Permission Audit (7 Declared vs 0 Forbidden)"
            : "安全边界与权限透明公示（7 项最小声明 vs 0 越权）"
        }}
      </h2>
      <p class="eg-p">
        {{
          isEn
            ? "Every permission below matches the exact manifest.json shipped inside the ZIP. You can inspect manifest.json in any text editor right after extracting."
            : "以下清单与 ZIP 包内实际 manifest.json 完全一致。解压后你可用任意文本编辑器直接查看 manifest.json 进行独立核验。"
        }}
      </p>

      <div class="eg-audit-grid">
        <div class="eg-audit-col">
          <h3 class="eg-audit-hd eg-audit-hd--ok">
            {{ isEn ? "7 Minimal Declared Permissions" : "实际声明的 7 项最小权限" }}
          </h3>
          <div v-for="perm in declaredPermissions" :key="perm.name" class="eg-audit-item">
            <code class="eg-perm-name">{{ perm.name }}</code>
            <p class="eg-subcard-desc">{{ perm.purpose }}</p>
          </div>
        </div>
        <div class="eg-audit-col">
          <h3 class="eg-audit-hd eg-audit-hd--zero">
            {{ isEn ? "Explicit Zero-Access Guarantees" : "明确不包含的高危权限承诺" }}
          </h3>
          <div v-for="item in forbiddenGuarantees" :key="item.name" class="eg-audit-item">
            <p class="eg-subcard-title">{{ item.name }}</p>
            <p class="eg-subcard-desc">{{ item.detail }}</p>
          </div>
        </div>
      </div>
    </section>

    <section class="eg-card">
      <h2 class="eg-h2">
        {{
          isEn
            ? "Platforms Enhanced by the Extension"
            : "扩展重点增强与解锁的平台"
        }}
      </h2>
      <div class="eg-platform-grid">
        <a
          v-for="item in extensionPlatformLinks"
          :key="item.id"
          :href="item.href"
          class="eg-platform-link"
          @click="onRouteClick($event, item.id)"
        >
          <span class="eg-platform-name">{{ item.label }}</span>
          <span class="eg-platform-perk">{{ item.perk }}</span>
        </a>
      </div>
    </section>

    <section id="faq" class="eg-card">
      <h2 class="eg-h2">
        {{ isEn ? "Extension FAQ" : "扩展安装与安全常见问题" }}
      </h2>
      <div class="eg-faq-list">
        <div v-for="(faq, idx) in faqs" :key="idx" class="eg-faq-item">
          <button
            :id="`ext-faq-trigger-${idx}`"
            type="button"
            :aria-expanded="openFaqIndex === idx ? 'true' : 'false'"
            :aria-controls="`ext-faq-panel-${idx}`"
            class="eg-faq-trigger"
            @click="openFaqIndex = openFaqIndex === idx ? null : idx"
          >
            <span>{{ faq.q }}</span>
            <AppIcon
              :class="[
                'fas',
                openFaqIndex === idx ? 'fa-chevron-up' : 'fa-chevron-down',
              ]"
            />
          </button>
          <div
            :id="`ext-faq-panel-${idx}`"
            role="region"
            :aria-labelledby="`ext-faq-trigger-${idx}`"
            v-show="openFaqIndex === idx"
            class="eg-faq-panel"
          >
            {{ faq.a }}
          </div>
        </div>
      </div>
    </section>
  </article>
</template>

<style scoped>
.eg-page {
  --eg-bg: #ffffff;
  --eg-bg-soft: #f1f5f9;
  --eg-fg: #0f172a;
  --eg-fg-2: #334155;
  --eg-fg-3: #526277;
  --eg-border: rgba(15, 23, 42, 0.1);
  --eg-accent: #4338ca;
  --eg-accent-solid: #4f46e5;
  --eg-shadow-card: 0 1px 3px rgba(15, 23, 42, 0.06);
  max-width: 60rem;
  margin: 0 auto 3.5rem;
  padding: 1.25rem 0 0;
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
  color: var(--eg-fg);
}
.dark .eg-page {
  --eg-bg: #11192c;
  --eg-bg-soft: #17223b;
  --eg-fg: #f1f5f9;
  --eg-fg-2: #cbd5e1;
  --eg-fg-3: #94a3b8;
  --eg-border: rgba(148, 163, 184, 0.16);
  --eg-accent: #a5b4fc;
  --eg-accent-solid: #4f46e5;
  --eg-shadow-card: none;
}
.eg-breadcrumb {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.8125rem;
  color: var(--eg-fg-3);
}
.eg-breadcrumb-link,
.eg-back-link {
  color: var(--eg-accent);
  text-decoration: none;
  font-weight: 500;
}
.eg-breadcrumb-link:hover,
.eg-back-link:hover {
  text-decoration: underline;
}
.eg-back-link {
  margin-left: auto;
}
.eg-breadcrumb-cur {
  color: var(--eg-fg);
  font-weight: 600;
}
.eg-hero,
.eg-card {
  background: var(--eg-bg);
  border: 1px solid var(--eg-border);
  border-radius: 1.125rem;
  padding: 1.5rem;
  box-shadow: var(--eg-shadow-card);
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
.eg-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.eg-pill {
  display: inline-flex;
  align-items: center;
  padding: 0.25rem 0.75rem;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  border: 1px solid transparent;
}
.eg-pill--indigo {
  background: rgba(99, 102, 241, 0.12);
  color: #4338ca;
  border-color: rgba(99, 102, 241, 0.28);
}
.dark .eg-pill--indigo {
  color: #c7d2fe;
}
.eg-pill--emerald {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
  border-color: rgba(16, 185, 129, 0.32);
}
.dark .eg-pill--emerald {
  color: #6ee7b7;
}
.eg-pill--amber {
  background: rgba(217, 119, 6, 0.12);
  color: #92400e;
  border-color: rgba(217, 119, 6, 0.32);
}
.dark .eg-pill--amber {
  color: #fcd34d;
}
.eg-pill--slate {
  background: var(--eg-bg-soft);
  color: var(--eg-fg-2);
  border-color: var(--eg-border);
}
.eg-h1 {
  margin: 0;
  font-size: clamp(1.625rem, 3.5vw, 2.35rem);
  font-weight: 800;
  line-height: 1.2;
  letter-spacing: -0.02em;
}
.eg-h2 {
  margin: 0;
  font-size: 1.25rem;
  font-weight: 700;
  line-height: 1.35;
}
.eg-h3 {
  margin: 0 0 0.35rem;
  font-size: 0.9375rem;
  font-weight: 700;
  line-height: 1.4;
}
.eg-lead {
  margin: 0;
  font-size: 0.9375rem;
  line-height: 1.65;
  color: var(--eg-fg-2);
}
.eg-p {
  margin: 0;
  font-size: 0.875rem;
  line-height: 1.6;
  color: var(--eg-fg-2);
}
.eg-mobile-callout {
  padding: 1rem;
  border-radius: 1rem;
  border: 1px solid rgba(245, 158, 11, 0.35);
  background: rgba(254, 243, 199, 0.5);
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}
.dark .eg-mobile-callout {
  background: rgba(120, 53, 15, 0.25);
}
.eg-mobile-callout-title {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 700;
}
.eg-mobile-callout-text {
  margin: 0;
  font-size: 0.8125rem;
  line-height: 1.55;
  color: var(--eg-fg-2);
}
.eg-mobile-actions,
.eg-cta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem;
  align-items: center;
}
.eg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  padding: 0.625rem 1.125rem;
  border-radius: 0.75rem;
  font-size: 0.875rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  border: 1px solid transparent;
  font-family: inherit;
  min-height: 44px;
}
.eg-btn--lg {
  padding: 0.75rem 1.35rem;
}
.eg-btn--primary {
  background-color: #4f46e5;
  background-image: linear-gradient(135deg, #4f46e5 0%, #6d28d9 100%);
  color: #ffffff;
}
.eg-btn--primary:hover {
  background-color: #4338ca;
  background-image: linear-gradient(135deg, #4338ca 0%, #5b21b6 100%);
}
.eg-btn--ghost {
  background: var(--eg-bg-soft);
  color: var(--eg-fg);
  border-color: var(--eg-border);
}
.eg-btn--ghost:hover {
  border-color: var(--eg-accent);
  color: var(--eg-accent);
}
.eg-integrity {
  background: var(--eg-bg-soft);
  border: 1px solid var(--eg-border);
  border-radius: 1rem;
  padding: 0.875rem 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}
.eg-integrity-row,
.eg-copy-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
.eg-integrity-label {
  font-size: 0.75rem;
  font-weight: 700;
  color: var(--eg-fg-3);
  min-width: 7.5rem;
}
.eg-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.75rem;
  padding: 0.25rem 0.5rem;
  border-radius: 0.45rem;
  background: var(--eg-bg);
  border: 1px solid var(--eg-border);
  color: var(--eg-fg);
  word-break: break-all;
}
.eg-code--hash {
  flex: 1 1 16rem;
}
.eg-mini-btn {
  padding: 0.3rem 0.65rem;
  border-radius: 0.5rem;
  border: 1px solid var(--eg-border);
  background: var(--eg-bg);
  color: var(--eg-fg);
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
  min-height: 32px;
}
.eg-mini-btn:hover {
  border-color: var(--eg-accent);
  color: var(--eg-accent);
}
.eg-integrity-cmds {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}
.eg-cmd-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.eg-cmd-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.4rem 0.75rem;
  border-radius: 0.6rem;
  border: 1px solid var(--eg-border);
  background: var(--eg-bg);
  color: var(--eg-fg-2);
  font-size: 0.75rem;
  cursor: pointer;
  font-family: inherit;
}
.eg-cmd-chip--active {
  border-color: var(--eg-accent);
  background: var(--eg-accent-soft);
}
.eg-cmd-chip:hover {
  border-color: var(--eg-accent);
}
.eg-cmd-status {
  color: var(--eg-accent);
  font-weight: 600;
}
.eg-section-hd {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.eg-switch-group {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.eg-segmented {
  display: inline-flex;
  padding: 2px;
  border-radius: 0.6rem;
  background: var(--eg-bg-soft);
  border: 1px solid var(--eg-border);
}
.eg-seg-btn {
  border: none;
  background: transparent;
  color: var(--eg-fg-2);
  font-size: 0.75rem;
  font-weight: 600;
  padding: 0.35rem 0.75rem;
  border-radius: 0.45rem;
  cursor: pointer;
  font-family: inherit;
}
.eg-seg-btn--on {
  background: var(--eg-accent-solid);
  color: #ffffff;
}
.eg-steps {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
.eg-step {
  display: flex;
  gap: 0.85rem;
  padding: 1rem;
  border-radius: 0.9rem;
  background: var(--eg-bg-soft);
  border: 1px solid var(--eg-border);
}
.eg-step-num {
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 999px;
  background: var(--eg-accent-solid);
  color: #ffffff;
  font-size: 0.8125rem;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.eg-step-body {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}
.eg-pitfalls {
  padding-top: 0.5rem;
  border-top: 1px solid var(--eg-border);
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}
.eg-grid-2,
.eg-audit-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
}
.eg-subcard,
.eg-audit-col {
  padding: 0.875rem;
  border-radius: 0.85rem;
  background: var(--eg-bg-soft);
  border: 1px solid var(--eg-border);
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}
.eg-subcard-title {
  margin: 0;
  font-size: 0.8125rem;
  font-weight: 700;
  color: var(--eg-fg);
}
.eg-subcard-desc {
  margin: 0;
  font-size: 0.78rem;
  line-height: 1.5;
  color: var(--eg-fg-2);
}
.eg-audit-hd {
  margin: 0;
  font-size: 0.875rem;
  font-weight: 700;
}
.eg-audit-hd--ok {
  color: #4338ca;
}
.dark .eg-audit-hd--ok {
  color: #a5b4fc;
}
.eg-audit-hd--zero {
  color: #047857;
}
.dark .eg-audit-hd--zero {
  color: #6ee7b7;
}
.eg-audit-item {
  padding-top: 0.45rem;
  border-top: 1px solid var(--eg-border);
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}
.eg-perm-name {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.75rem;
  font-weight: 700;
  color: var(--eg-accent);
  word-break: break-word;
}
.eg-platform-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(13.5rem, 1fr));
  gap: 0.65rem;
}
.eg-platform-link {
  padding: 0.75rem 0.9rem;
  border-radius: 0.85rem;
  background: var(--eg-bg-soft);
  border: 1px solid var(--eg-border);
  text-decoration: none;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  transition: border-color 150ms ease;
}
.eg-platform-link:hover {
  border-color: var(--eg-accent);
}
.eg-platform-name {
  font-size: 0.875rem;
  font-weight: 700;
  color: var(--eg-fg);
}
.eg-platform-perk {
  font-size: 0.75rem;
  color: var(--eg-fg-2);
}
.eg-faq-list {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}
.eg-faq-item {
  border: 1px solid var(--eg-border);
  border-radius: 0.85rem;
  overflow: hidden;
  background: var(--eg-bg-soft);
}
.eg-faq-trigger {
  width: 100%;
  border: none;
  background: transparent;
  color: var(--eg-fg);
  padding: 0.875rem 1rem;
  text-align: left;
  font-size: 0.875rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  cursor: pointer;
  font-family: inherit;
}
.eg-faq-panel {
  padding: 0 1rem 0.9rem;
  font-size: 0.8125rem;
  line-height: 1.6;
  color: var(--eg-fg-2);
}
.eg-integrity-note {
  margin: 0.25rem 0 0;
  padding-top: 0.55rem;
  border-top: 1px dashed var(--eg-border);
  font-size: 0.75rem;
  line-height: 1.6;
  color: var(--eg-fg-2);
}
.eg-integrity-note code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.72rem;
}
@media (max-width: 767px) {
  .eg-hero,
  .eg-card {
    padding: 1.125rem;
    border-radius: 1rem;
  }
  .eg-grid-2,
  .eg-audit-grid {
    grid-template-columns: 1fr;
  }
  .eg-btn--lg {
    width: 100%;
  }
}
</style>
