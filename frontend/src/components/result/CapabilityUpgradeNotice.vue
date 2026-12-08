<script setup>
import { computed } from "vue";
import AppIcon from "../AppIcon.vue";
import {
  LATEST_EXTENSION_VERSION,
  evaluateExtensionVersionRelation,
} from "../../core/extensionRelease";
import { t } from "./resultI18n";

const props = defineProps({
  open: Boolean,
  isClientMounted: Boolean,
  mode: {
    type: String,
    default: "client_session",
  },
  youtubeHelper: Object,
  latestExtensionVersion: {
    type: String,
    default: "",
  },
  locale: {
    type: String,
    default: "zh-CN",
  },
  avoidBottomRight: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(["close", "open-extension"]);

const rawInstalledExtVer = computed(() =>
  String(
    props.youtubeHelper?.extensionVersion || props.youtubeHelper?.version || "",
  )
    .trim()
    .replace(/^v/i, ""),
);

const effectiveLatestExtVer = computed(() =>
  String(
    props.latestExtensionVersion ||
      LATEST_EXTENSION_VERSION ||
      props.youtubeHelper?.min_version ||
      "",
  )
    .trim()
    .replace(/^v/i, ""),
);

const isOutdatedExtension = computed(
  () => props.youtubeHelper?.status === "outdated",
);

const isHostedUpgradeBlockedByVersion = computed(() => {
  if (!isOutdatedExtension.value || !rawInstalledExtVer.value) return false;
  const relation = evaluateExtensionVersionRelation(
    rawInstalledExtVer.value,
    effectiveLatestExtVer.value,
    true,
  );
  return relation === "current" || relation === "ahead";
});

const canOfferHostedUpgrade = computed(
  () => isOutdatedExtension.value && !isHostedUpgradeBlockedByVersion.value,
);

const upgradeReason = computed(() => {
  if (isHostedUpgradeBlockedByVersion.value) return "capability_unavailable";
  return canOfferHostedUpgrade.value ? "outdated_extension" : "missing";
});

const copy = computed(() => {
  const isEn = props.locale === "en";
  const rawExtVer = rawInstalledExtVer.value;
  const extVerText = rawExtVer ? `v${rawExtVer}` : isEn ? "unknown" : "未知";
  const minExtVer = String(
    props.youtubeHelper?.min_version ||
      props.latestExtensionVersion ||
      LATEST_EXTENSION_VERSION,
  )
    .trim()
    .replace(/^v/i, "");
  const latestExtVer = effectiveLatestExtVer.value || minExtVer;

  if (isEn) {
    if (props.mode === "extension_direct") {
      return {
        ariaLabel: "Extension direct download notice",
        title: "Install DokiTool Extension for Direct Downloads",
        description:
          "Install the official Chrome MV3 extension to unlock zero-relay, zero-cookie direct downloads for referer-protected videos (TikTok, Weibo, and more).",
        primaryCta: "Install DokiTool Chrome Extension",
      };
    }
    if (isHostedUpgradeBlockedByVersion.value) {
      return {
        ariaLabel: "Extension capability unavailable notice",
        title: `Extension Capability Unavailable (${extVerText})`,
        description: `Connected DokiTool extension (${extVerText}) is already at or above the currently hosted package (v${latestExtVer}), so no downgrade is needed. Wait for the required capability release or inspect extension status.`,
        primaryCta: "View Extension Status & Details",
      };
    }
    return {
      ariaLabel: "Extension capability upgrade notice",
      title:
        props.mode === "extension_mux"
          ? "Unlock Lossless HD Mux with DokiTool Extension"
          : canOfferHostedUpgrade.value
            ? `Upgrade DokiTool Extension to v${latestExtVer}`
            : "Install DokiTool Chrome Extension",
      description: canOfferHostedUpgrade.value
        ? `Connected DokiTool extension (${extVerText}) is outdated. Upgrade to v${minExtVer}+ (latest v${latestExtVer}) to parse and download YouTube 4K60 & Bilibili 1080P losslessly.`
        : "Zero-cookie local parsing and background lossless 4K60 / 1080P muxing directly in Chrome or Edge via the official DokiTool MV3 extension.",
      primaryCta: canOfferHostedUpgrade.value
        ? `Upgrade DokiTool Extension to v${latestExtVer} (YouTube 4K60 & Bilibili 1080P)`
        : "Install DokiTool Extension (YouTube 4K60 & Bilibili 1080P)",
    };
  }
  if (props.mode === "extension_direct") {
    return {
      ariaLabel: "防盗链视频扩展直下提示",
      title: "安装 DokiTool 扩展解锁防盗链视频直下",
      description:
        "安装官方 Chrome 扩展解锁 TikTok / 微博等防盗链视频零中转直下，零 Cookie、无需服务端中转。",
      primaryCta: "安装 DokiTool Chrome 扩展",
    };
  }
  if (isHostedUpgradeBlockedByVersion.value) {
    return {
      ariaLabel: "扩展能力暂不可用提示",
      title: `当前扩展暂不支持该能力（${extVerText}）`,
      description: `已连接的扩展版本（${extVerText}）已不低于站点当前托管包（v${latestExtVer}），无需降级覆盖安装；请等待对应能力版本发布或查看扩展状态说明。`,
      primaryCta: "查看扩展状态与说明",
    };
  }
  return {
    ariaLabel: "扩展能力升级提示",
    title:
      props.mode === "extension_mux"
        ? "安装 DokiTool 扩展解锁高清无损合流"
        : canOfferHostedUpgrade.value
          ? `升级 DokiTool 扩展至最新版 v${latestExtVer}`
          : "安装 DokiTool Chrome 官方扩展",
    description: canOfferHostedUpgrade.value
      ? `检测到已连接的扩展版本（${extVerText}）较低，升级至 v${minExtVer}+（最新 v${latestExtVer}）即可本地解析下载 YouTube 4K60 与 B 站 1080P 高清视频。`
      : "安装官方 Chrome MV3 扩展即可实现零 Cookie 本地解析，并支持后台无损合流 YouTube 4K60 与 B 站 1080P 高清视频。",
    primaryCta: canOfferHostedUpgrade.value
      ? `升级 DokiTool 扩展至 v${latestExtVer}（解锁 YouTube 4K60）`
      : "安装 DokiTool 扩展（解锁 YouTube 4K60 & B 站 1080P）",
  };
});
</script>

<template>
  <Teleport to="body" :disabled="!isClientMounted"
    ><Transition name="rs-upgrade-notice"
      ><div
        v-if="open"
        data-capability-upgrade-notice
        :data-notice-mode="mode"
        :data-upgrade-reason="upgradeReason"
        class="rs-upgrade-notice"
        :class="{ 'rs-upgrade-notice--avoid-br': avoidBottomRight }"
        :data-avoid-bottom-right="avoidBottomRight ? 'true' : undefined"
        role="region"
        :aria-label="copy.ariaLabel"
      >
        <div class="rs-upgrade-notice-hd">
          <div class="rs-upgrade-notice-hd-main">
            <AppIcon class="fas fa-bolt rs-upgrade-notice-icon" />
            <span>{{ copy.title }}</span>
          </div>
          <button
            type="button"
            data-capability-upgrade-close
            class="rs-upgrade-notice-close"
            :aria-label="t(locale, 'close')"
            @click="emit('close')"
          >
            <AppIcon class="fas fa-times" />
          </button>
        </div>

        <p class="rs-upgrade-notice-desc">{{ copy.description }}</p>

        <div class="rs-upgrade-notice-actions">
          <button
            type="button"
            data-upgrade-open-extension
            class="rs-btn rs-btn--primary rs-upgrade-notice-cta"
            @click="emit('open-extension')"
          >
            <AppIcon class="fas fa-download" />
            <span>{{ copy.primaryCta }}</span>
          </button>
        </div>
      </div></Transition
    ></Teleport
  >
</template>

<style scoped>
.rs-upgrade-notice {
  --cun-bg: #ffffff;
  --cun-bg-subtle: #f1f5f9;
  --cun-fg: #0f172a;
  --cun-fg-2: #334155;
  --cun-border: rgba(15, 23, 42, 0.12);
  --cun-accent: #4338ca;
  position: fixed;
  right: 1.25rem;
  bottom: 1.25rem;
  z-index: 9500;
  width: calc(100vw - 2.5rem);
  max-width: 24.5rem;
  box-sizing: border-box;
  padding: 1rem 1.125rem;
  border-radius: 1rem;
  background: var(--cun-bg);
  color: var(--cun-fg);
  border: 1px solid var(--cun-border);
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14);
  font-family: inherit;
}

.rs-upgrade-notice--avoid-br {
  left: 1.25rem;
  right: auto;
}

.dark .rs-upgrade-notice {
  --cun-bg: #11192c;
  --cun-bg-subtle: #17223b;
  --cun-fg: #f1f5f9;
  --cun-fg-2: #cbd5e1;
  --cun-border: rgba(148, 163, 184, 0.22);
  --cun-accent: #a5b4fc;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
}

.rs-upgrade-notice-hd {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.625rem;
  font-size: 0.9375rem;
  font-weight: 700;
  color: var(--cun-fg);
  margin-bottom: 0.5rem;
}

.rs-upgrade-notice-hd-main {
  display: flex;
  align-items: flex-start;
  gap: 0.45rem;
  min-width: 0;
  line-height: 1.4;
}

.rs-upgrade-notice-icon {
  flex-shrink: 0;
  margin-top: 0.2rem;
  color: var(--cun-accent);
}

.rs-upgrade-notice-close {
  flex-shrink: 0;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 9999px;
  border: 1px solid var(--cun-border);
  background: var(--cun-bg-subtle);
  color: var(--cun-fg-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background 150ms ease, color 150ms ease;
}

.rs-upgrade-notice-close:hover {
  color: var(--cun-fg);
}

.rs-upgrade-notice-close:focus-visible {
  outline: 2px solid var(--cun-accent);
  outline-offset: 2px;
}

.rs-upgrade-notice-desc {
  margin: 0 0 0.75rem;
  font-size: 0.8125rem;
  color: var(--cun-fg-2);
  line-height: 1.55;
}

.rs-upgrade-notice-actions {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.rs-upgrade-notice-cta {
  width: 100%;
  white-space: normal;
  word-break: break-word;
  overflow-wrap: anywhere;
  text-align: center;
}

.rs-upgrade-notice-enter-active {
  transition: opacity 160ms ease, transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.rs-upgrade-notice-leave-active {
  transition: opacity 140ms ease, transform 140ms ease;
}

.rs-upgrade-notice-enter-from,
.rs-upgrade-notice-leave-to {
  opacity: 0;
  transform: translateY(8px);
}

@media (max-width: 767px) {
  .rs-upgrade-notice--avoid-br {
    left: 0.75rem;
    right: 0.75rem;
    top: max(4.75rem, calc(env(safe-area-inset-top, 0px) + 4.25rem));
    bottom: auto;
    width: auto;
    max-width: none;
  }
}

@media (max-width: 480px) {
  .rs-upgrade-notice {
    left: 0.75rem;
    right: 0.75rem;
    bottom: 0.75rem;
    width: auto;
    max-width: none;
    padding: 0.875rem 1rem;
    border-radius: 1rem;
  }

  .rs-upgrade-notice--avoid-br {
    top: max(4.75rem, calc(env(safe-area-inset-top, 0px) + 4.25rem));
    bottom: auto;
  }

  .rs-upgrade-notice-hd {
    font-size: 0.875rem;
  }
}
</style>
