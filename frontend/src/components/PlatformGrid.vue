<script setup>
import AppIcon from "./AppIcon.vue";
import { ref, computed } from "vue";
import douyinArtwork from "../assets/platforms/douyin.png";
import kuaishouArtwork from "../assets/platforms/kuaishou.ico";
import bilibiliArtwork from "../assets/platforms/bilibili.ico";
import xhsArtwork from "../assets/platforms/xhs.ico";
import toutiaoArtwork from "../assets/platforms/toutiao.ico";
import weiboArtwork from "../assets/platforms/weibo.svg";
import pipixiaArtwork from "../assets/platforms/pipixia.png";
import pipigxArtwork from "../assets/platforms/pipigx.ico";
import zuiyouArtwork from "../assets/platforms/zuiyou.png";
import pinterestArtwork from "../assets/platforms/pinterest.svg";
import tiktokArtwork from "../assets/platforms/tiktok.svg";
import jimengArtwork from "../assets/platforms/jimeng.svg";
import doubaoArtwork from "../assets/platforms/doubao.svg";
import xArtwork from "../assets/platforms/x.svg";
import youtubeArtwork from "../assets/platforms/youtube.svg";
import facebookArtwork from "../assets/platforms/facebook.svg";
import tumblrArtwork from "../assets/platforms/tumblr.svg";
import instagramArtwork from "../assets/platforms/instagram.svg";
import { supportedPlatforms, platformEnName } from "../utils/platforms";
import { buildRoutePath, isCorePlatformId } from "../seo/routes";

const props = defineProps({
  locale: String,
});

const emit = defineEmits(["platform-click", "navigate-route"]);

const isPaused = ref(false);
const failedArtwork = ref({});

const handleTouchStart = () => {
  isPaused.value = true;
};

const handleTouchEnd = () => {
  isPaused.value = false;
};

const content = {
  "zh-CN": {
    badge: "支持的平台",
    title: "",
  },
  en: {
    badge: "Supported Platforms",
    title: "",
  },
};

const getContent = (locale) => content[locale] || content["zh-CN"];

// The shared list controls capabilities; the showcase retains each brand's artwork.
const platformArtwork = {
  douyin: {
    img: douyinArtwork,
    desc: "4K 无水印视频、图集与实况",
    descEn: "4K clean videos, albums & Live Photos",
    color: "#fe2c55",
  },
  kuaishou: {
    img: kuaishouArtwork,
    desc: "无水印视频与高清图集",
    descEn: "Watermark-free videos & photo albums",
    color: "#ff4906",
  },
  bilibili: {
    img: bilibiliArtwork,
    desc: "1080P 高清视频与多 P 分集",
    descEn: "1080p HD videos & multi-part playlists",
    color: "#00a1d6",
  },
  xiaohongshu: {
    img: xhsArtwork,
    desc: "无水印视频、原图集与实况",
    descEn: "Clean videos, HD photos & Live Photos",
    color: "#fe2c55",
  },
  toutiao: {
    img: toutiaoArtwork,
    desc: "头条公开高清视频",
    descEn: "Public HD videos",
    color: "#e6162d",
  },
  weibo: {
    img: weiboArtwork,
    desc: "微博高清视频直下",
    descEn: "HD videos (extension direct)",
    color: "#e6162d",
  },
  pipixia: {
    img: pipixiaArtwork,
    desc: "无水印视频与高清图片",
    descEn: "Watermark-free videos & HD photos",
    color: "#ffc700",
  },
  pipigx: {
    img: pipigxArtwork,
    desc: "皮皮搞笑无水印视频",
    descEn: "Watermark-free videos",
    color: "#25d68a",
  },
  zuiyou: {
    img: zuiyouArtwork,
    desc: "最右视频与高清图片",
    descEn: "Videos & HD photos",
    color: "#8854d0",
  },
  pinterest: {
    img: pinterestArtwork,
    desc: "原图与高清视频下载",
    descEn: "Original images & HD videos",
    color: "#e60023",
  },
  tiktok: {
    img: tiktokArtwork,
    desc: "无水印视频与图文轮播",
    descEn: "Clean videos & Photo Mode carousels",
    color: "#0f172a",
    darkInvert: true,
  },
  jimeng: {
    img: jimengArtwork,
    desc: "公开原画视频与无损 PNG 原图",
    descEn: "Public original videos & lossless PNG images",
    color: "#4f46e5",
  },
  doubao: {
    img: doubaoArtwork,
    desc: "AI 无水印原图与分享视频直下",
    descEn: "AI watermark-free PNGs & shared videos",
    color: "#3b82f6",
  },
  x: {
    img: xArtwork,
    desc: "X (Twitter) 视频与图片",
    descEn: "X (Twitter) videos & images",
    color: "#0f172a",
    darkInvert: true,
  },
  youtube: {
    img: youtubeArtwork,
    desc: "4K60 高清视频与双语字幕",
    descEn: "4K60 HD videos & bilingual subtitles",
    color: "#ff0003",
  },
  instagram: {
    img: instagramArtwork,
    desc: "Reels 视频与多图轮播",
    descEn: "Reels videos & photo carousels",
    color: "#e1306c",
  },
  facebook: {
    img: facebookArtwork,
    desc: "公开视频与 Reels 下载",
    descEn: "Public videos & Reels",
    color: "#1877f2",
  },
  tumblr: {
    img: tumblrArtwork,
    desc: "公开视频帖子下载",
    descEn: "Public video posts",
    color: "#001935",
    darkInvert: true,
  },
};
const allPlatforms = computed(() =>
  supportedPlatforms.value.map((platform) => {
    const hasLandingPage = isCorePlatformId(platform.id);
    const safeLocale = props.locale === "en" ? "en" : "zh-CN";
    return {
      ...platform,
      key: platform.id,
      hasLandingPage,
      href: hasLandingPage
        ? buildRoutePath(safeLocale, platform.id)
        : platform.site_url,
      url: platform.site_url,
      english: platformEnName(platform.id, platform.name),
      desc: `解析${platform.name}媒体`,
      descEn: `Download ${platformEnName(platform.id, platform.name)} media`,
      color: "#8854d0",
      ...platformArtwork[platform.icon],
    };
  }),
);
const onPlatformCardClick = (event, platform) => {
  if (!platform.hasLandingPage) return;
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
    locale: props.locale === "en" ? "en" : "zh-CN",
    platformId: platform.id,
  });
};
const getPlatformDisplayName = (locale, platform) =>
  locale === "en" ? platform.english : platform.name;
const getDesc = (locale, idx) =>
  locale === "en"
    ? allPlatforms.value[idx].descEn || `Download ${allPlatforms.value[idx].english} media`
    : allPlatforms.value[idx].desc;
const duplicatedPlatforms = computed(() => [
  ...allPlatforms.value,
  ...allPlatforms.value,
]);
</script>

<template>
  <section
    id="Supported_Platforms"
    class="mb-20 overflow-hidden platform-section scroll-mt-16 sm:scroll-mt-18"
  >
    <div class="flex items-center justify-center py-4 platform-header">
      <h3
        class="theme-colors inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-gradient-to-r from-indigo-500/10 to-purple-500/10 dark:from-indigo-400/10 dark:to-purple-400/10 border border-indigo-200 dark:border-indigo-800/50 text-indigo-600 dark:text-indigo-400 text-sm font-medium"
      >
        <AppIcon class="fas fa-table-cells-large text-xs"></AppIcon>
        {{ getContent(locale).badge }}
      </h3>
    </div>

    <div class="relative">
      <div
        class="marquee-container"
        @touchstart="handleTouchStart"
        @touchend="handleTouchEnd"
        @touchcancel="handleTouchEnd"
      >
        <div class="marquee-content" :class="{ 'marquee-paused': isPaused }">
          <a
            v-for="(platform, idx) in duplicatedPlatforms"
            :key="`platform-${idx}`"
            :href="platform.href"
            :target="platform.hasLandingPage ? undefined : '_blank'"
            :rel="platform.hasLandingPage ? undefined : 'noopener noreferrer'"
            @click="onPlatformCardClick($event, platform)"
            class="platform-card"
            :aria-hidden="idx >= allPlatforms.length ? true : undefined"
            :tabindex="idx >= allPlatforms.length ? -1 : undefined"
            :aria-label="`${getPlatformDisplayName(locale, platform)}: ${getDesc(locale, idx % allPlatforms.length)}`"
          >
            <div class="platform-icon-container">
              <div class="platform-icon-wrapper">
                <img
                  v-if="platform.img && !failedArtwork[platform.key]"
                  :src="platform.img"
                  :alt="getPlatformDisplayName(locale, platform)"
                  class="platform-icon-img"
                  :class="{ 'platform-icon-img--invert': platform.darkInvert }"
                  loading="lazy"
                  decoding="async"
                  @error="failedArtwork[platform.key] = true"
                />
                <span
                  v-else
                  class="font-bold text-xl"
                  :style="{ color: platform.color }"
                  aria-hidden="true"
                  >{{ getPlatformDisplayName(locale, platform).slice(0, 1) }}</span
                >
              </div>
              <div
                class="platform-glow"
                :style="{ background: platform.color }"
              ></div>
            </div>

            <h4 class="platform-name">{{ getPlatformDisplayName(locale, platform) }}</h4>
            <p class="platform-desc">
              {{ getDesc(locale, idx % allPlatforms.length) }}
            </p>

            <div class="platform-hover-indicator">
              <AppIcon class="fas fa-external-link-alt text-xs"></AppIcon>
            </div>
          </a>
        </div>
      </div>
    </div>

    <div
      class="platform-marquee-hints theme-colors flex justify-center mt-8 gap-6 text-xs text-slate-400 dark:text-slate-500"
    >
      <span class="flex items-center gap-1.5">
        <AppIcon class="fas fa-info-circle text-indigo-400"></AppIcon>
        {{ locale === "zh-CN" ? "点击任意平台卡片查看支持格式与画质说明" : "Click any platform card for format & quality details" }}
      </span>
    </div>
  </section>
</template>

<style scoped>
.platform-section {
  position: relative;
}

.platform-header {
  animation: platformHeaderFade 0.6s ease forwards;
}

@keyframes platformHeaderFade {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.marquee-container {
  overflow: hidden;
  padding: 1rem 0;
  position: relative;
  /* Fade the cards themselves so the actual page background always shows through. */
  --edge-mask: linear-gradient(to right, rgba(0, 0, 0, 0.05), #000 120px, #000 calc(100% - 120px), rgba(0, 0, 0, 0.05));
  -webkit-mask-image: var(--edge-mask);
  mask-image: var(--edge-mask);
}

.marquee-content {
  display: flex;
  gap: 1.25rem;
  animation: marquee 50s linear infinite;
  -webkit-animation: marquee 50s linear infinite;
  width: max-content;
  will-change: transform;
  backface-visibility: hidden;
}

.marquee-content:hover,
.marquee-content.marquee-paused {
  animation-play-state: paused;
  -webkit-animation-play-state: paused;
}

@keyframes marquee {
  0% {
    transform: translateX(0);
    -webkit-transform: translateX(0);
  }
  100% {
    transform: translateX(-50%);
    -webkit-transform: translateX(-50%);
  }
}

@-webkit-keyframes marquee {
  0% {
    -webkit-transform: translateX(0);
  }
  100% {
    -webkit-transform: translateX(-50%);
  }
}

.platform-card {
  position: relative;
  width: 160px;
  padding: 1.5rem 1rem;
  background: white;
  border-radius: 1.25rem;
  border: 1px solid #e2e8f0;
  text-decoration: none;
  text-align: center;
  transition: var(--theme-color-transition), transform 0.35s cubic-bezier(0.4, 0, 0.2, 1);
  overflow: hidden;
}

.dark .platform-card {
  background: #1e293b;
  border-color: #334155;
}

.platform-card::before {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(135deg, rgba(99, 102, 241, 0.05) 0%, rgba(139, 92, 246, 0.05) 100%);
  opacity: 0;
  transition: opacity 0.3s ease;
}

.platform-card:hover {
  transform: translateY(-8px) scale(1.02);
  border-color: rgba(99, 102, 241, 0.4);
  box-shadow:
    0 20px 40px rgba(99, 102, 241, 0.15),
    0 0 0 1px rgba(99, 102, 241, 0.1);
}

.platform-card:hover::before {
  opacity: 1;
}

.platform-icon-container {
  position: relative;
  display: inline-block;
  margin-bottom: 0.75rem;
}

.platform-icon-wrapper {
  background: white;
  width: 56px;
  height: 56px;
  margin: 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 0.875rem;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  transition: all 0.35s cubic-bezier(0.4, 0, 0.2, 1);
  position: relative;
  z-index: 1;
}

.platform-card:hover .platform-icon-wrapper {
  transform: scale(1.1);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
}

.platform-icon-img {
  width: 32px;
  height: 32px;
  object-fit: contain;
  border-radius: 0.25rem;
}

.dark .platform-icon-img--invert {
  filter: brightness(0) invert(0.95);
}

.platform-glow {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 40px;
  height: 40px;
  border-radius: 50%;
  opacity: 0;
  filter: blur(20px);
  transition: all 0.35s ease;
  z-index: 0;
}

.platform-card:hover .platform-glow {
  opacity: 0.3;
  width: 80px;
  height: 80px;
}

.platform-name {
  font-weight: 700;
  font-size: 0.9375rem;
  color: #1e293b;
  margin-bottom: 0.25rem;
  transition: color var(--theme-duration) var(--theme-ease);
}

.dark .platform-name {
  color: #f1f5f9;
}

.platform-card:hover .platform-name {
  color: #6366f1;
}

.platform-desc {
  font-size: 0.75rem;
  color: #64748b;
  line-height: 1.4;
  transition: color var(--theme-duration) var(--theme-ease);
}

.dark .platform-desc {
  color: #94a3b8;
}

.platform-hover-indicator {
  position: absolute;
  top: 0.75rem;
  right: 0.75rem;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: rgba(99, 102, 241, 0.1);
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
  transform: scale(0.8);
  transition: all 0.3s ease;
  color: #6366f1;
}

.platform-card:hover .platform-hover-indicator {
  opacity: 1;
  transform: scale(1);
}

@media (prefers-reduced-motion: reduce) {
  .marquee-content {
    animation: none;
    flex-wrap: wrap;
    justify-content: center;
  }

  .platform-card {
    transition: none;
  }

  .platform-card[aria-hidden="true"] {
    display: none;
  }
}

@media (max-width: 640px) {
  .marquee-container {
    --edge-mask: linear-gradient(to right, rgba(0, 0, 0, 0.05), #000 24px, #000 calc(100% - 24px), rgba(0, 0, 0, 0.05));
  }

  .platform-card {
    width: 140px;
    padding: 1.25rem 0.75rem;
  }

  .platform-icon-wrapper {
    width: 48px;
    height: 48px;
  }

  .platform-icon-img {
    width: 28px;
    height: 28px;
  }
}
</style>
