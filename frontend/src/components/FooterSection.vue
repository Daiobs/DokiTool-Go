<script setup>
import { computed } from 'vue'
import BrandWordmark from './BrandWordmark.vue'
import AppIcon from './AppIcon.vue'
import { buildBatchRoutePath, buildExtensionRoutePath, buildRoutePath } from '../seo/routes'

const props = defineProps({
  locale: String,
  activePlatformId: { type: String, default: null },
  activeRouteKind: { type: String, default: 'home' }
})

const emit = defineEmits(['open-extension', 'open-feedback', 'navigate-route'])

const homeHref = computed(() =>
  buildRoutePath(props.locale === 'en' ? 'en' : 'zh-CN', null)
)
const batchHref = computed(() =>
  buildBatchRoutePath(props.locale === 'en' ? 'en' : 'zh-CN')
)
const extensionGuideHref = computed(() =>
  buildExtensionRoutePath(props.locale === 'en' ? 'en' : 'zh-CN')
)

const onHomeClick = (event) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return
  }
  event.preventDefault()
  if (
    props.activePlatformId ||
    props.activeRouteKind === 'extension' ||
    props.activeRouteKind === 'batch'
  ) {
    emit('navigate-route', {
      locale: props.locale === 'en' ? 'en' : 'zh-CN',
      platformId: null,
      routeKind: 'home'
    })
  }
  if (typeof window !== 'undefined') {
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
}

const onBatchClick = (event) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return
  }
  event.preventDefault()
  emit('navigate-route', {
    locale: props.locale === 'en' ? 'en' : 'zh-CN',
    platformId: null,
    routeKind: 'batch'
  })
}

const onExtensionGuideClick = (event) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return
  }
  event.preventDefault()
  emit('navigate-route', {
    locale: props.locale === 'en' ? 'en' : 'zh-CN',
    platformId: null,
    routeKind: 'extension'
  })
}

const sectionHref = (hash) => {
  const needsHome =
    (hash === '#Supported_Platforms' &&
      (props.activeRouteKind === 'extension' ||
        props.activeRouteKind === 'batch' ||
        Boolean(props.activePlatformId))) ||
    (hash === '#course' &&
      (props.activeRouteKind === 'extension' ||
        props.activeRouteKind === 'batch')) ||
    (hash === '#faq' && props.activeRouteKind === 'batch')
  return needsHome ? `${homeHref.value}${hash}` : hash
}

const onSectionAnchorClick = (event, hash) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return
  }
  event.preventDefault()
  const inPageTarget =
    typeof document !== 'undefined' ? document.querySelector(hash) : null
  if (inPageTarget) {
    inPageTarget.scrollIntoView({ behavior: 'smooth', block: 'start' })
    return
  }
  emit('navigate-route', {
    locale: props.locale === 'en' ? 'en' : 'zh-CN',
    platformId: null,
    routeKind: 'home',
    hash
  })
}

const content = {
  'zh-CN': {
    version: '免费 · 免登录 · 浏览器直连',
    desc: 'DokiTool 是一款免费、免登录的多平台媒体解析下载工具，支持抖音、小红书、B站、YouTube、即梦、豆包等 18 个平台公开链接的无水印视频、原图集、实况照片与双语字幕保存。不收集账号与 Cookie，由浏览器直连下载、不存储任何媒体文件，版权归原平台与原作者所有，仅处理公开分享链接。用户主动提交的问题反馈与截图（自动清除 EXIF）仅用于排查，最长留存 30 天后自动清理。',
    quickLinks: '快速链接',
    home: '首页',
    batch: '批量解析',
    course: '使用教程',
    platforms: '支持平台',
    help: '帮助与支持',
    faq: '常见问题',
    extension: 'Chrome 扩展下载',
    feedback: '问题反馈',
    about: '关于我们',
    contact: '站点与边界',
    privacyBoundary: '免费使用 · 无需注册登录',
    publicOnlyBoundary: '解析零存储 · 反馈留存 30 天'
  },
  'en': {
    version: 'Free · No Login · Direct',
    desc: 'DokiTool is a free, login-free multi-platform media downloader for public share links across 18 platforms—supporting watermark-free videos, photo albums, Live Photos, and bilingual subtitles. Zero cookies collected and zero media files stored; all rights belong to the original platforms and creators, public links only. Optional user-submitted feedback and EXIF-stripped screenshots are retained for up to 30 days solely for troubleshooting.',
    quickLinks: 'Quick Links',
    home: 'Home',
    batch: 'Batch Parser',
    course: 'Tutorial',
    platforms: 'Platforms',
    help: 'Help & Support',
    faq: 'FAQ',
    extension: 'Chrome Extension',
    feedback: 'Report an Issue',
    about: 'About',
    contact: 'Site & Boundaries',
    privacyBoundary: 'Free to Use · No Sign-Up',
    publicOnlyBoundary: 'Zero Media Storage · 30d Feedback Retention'
  }
}

const getContent = (locale) => content[locale] || content['zh-CN']
</script>

<template>
  <footer id="ours" class="footer-section relative overflow-hidden scroll-mt-16 sm:scroll-mt-18">
    <div class="footer-glow"></div>

    <div class="max-w-7xl mx-auto px-4 py-8 md:py-16 relative z-10">
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-10 mb-12 footer-grid">
        <div class="footer-brand">
          <div class="flex items-center gap-3 mb-5">
            <div class="brand-icon">
              <div class="w-20 h-12 rounded-2xl flex items-center justify-center overflow-hidden">
                <BrandWordmark />
              </div>
              <div class="brand-icon-glow"></div>
            </div>
            <p class="translate-y-1 text-xs text-slate-500 dark:text-slate-400">{{ getContent(locale).version }}</p>
          </div>
          <p class="text-sm text-slate-600 dark:text-slate-400 leading-relaxed mb-5">
            {{ getContent(locale).desc }}
          </p>
        </div>

        <div class="footer-links">
          <h5 class="footer-heading">
            <AppIcon class="fas fa-link mr-2 text-indigo-500"></AppIcon>
            {{ getContent(locale).quickLinks }}
          </h5>
          <ul class="space-y-3">
            <li>
              <a :href="homeHref" @click="onHomeClick($event)" class="footer-link">
                {{ getContent(locale).home }}
              </a>
            </li>
            <li>
              <a
                :href="batchHref"
                data-batch-page-link="footer"
                @click="onBatchClick($event)"
                class="footer-link"
              >
                {{ getContent(locale).batch }}
              </a>
            </li>
            <li>
              <a
                :href="sectionHref('#Supported_Platforms')"
                data-footer-anchor="Supported_Platforms"
                @click="onSectionAnchorClick($event, '#Supported_Platforms')"
                class="footer-link"
              >
                {{ getContent(locale).platforms }}
              </a>
            </li>
            <li>
              <a
                :href="sectionHref('#course')"
                data-footer-anchor="course"
                @click="onSectionAnchorClick($event, '#course')"
                class="footer-link"
              >
                {{ getContent(locale).course }}
              </a>
            </li>
          </ul>
        </div>

        <div class="footer-links">
          <h5 class="footer-heading">
            <AppIcon class="fas fa-question-circle mr-2 text-purple-500"></AppIcon>
            {{ getContent(locale).help }}
          </h5>
          <ul class="space-y-3">
            <li>
              <a
                :href="sectionHref('#faq')"
                data-footer-anchor="faq"
                @click="onSectionAnchorClick($event, '#faq')"
                class="footer-link"
              >
                {{ getContent(locale).faq }}
              </a>
            </li>
            <li>
              <button
                type="button"
                data-extension-modal-trigger="footer"
                @click="emit('open-extension')"
                class="footer-link bg-transparent border-0 cursor-pointer"
              >
                {{ getContent(locale).extension }}
              </button>
            </li>
            <li>
              <a
                :href="extensionGuideHref"
                data-extension-guide-link="footer"
                @click="onExtensionGuideClick($event)"
                class="footer-link"
              >
                {{ locale === 'en' ? 'Extension Install & Audit' : '扩展安装与安全公示' }}
              </a>
            </li>
            <li>
              <button
                type="button"
                data-feedback-trigger="footer"
                @click="emit('open-feedback')"
                class="footer-link bg-transparent border-0 cursor-pointer"
              >
                {{ getContent(locale).feedback }}
              </button>
            </li>
            <li>
              <a href="#ours" class="footer-link">
                {{ getContent(locale).about }}
              </a>
            </li>
          </ul>
        </div>

        <div class="footer-links">
          <h5 class="footer-heading">
            <AppIcon class="fas fa-id-card mr-2 text-pink-500"></AppIcon>
            {{ getContent(locale).contact }}
          </h5>
          <ul class="space-y-3">
            <li class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
              <AppIcon class="fas fa-globe text-xs text-emerald-400"></AppIcon>
              <a href="https://snap.dokitool.com/" class="footer-link">snap.dokitool.com</a>
            </li>
            <li class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
              <AppIcon class="fas fa-check-circle text-xs text-indigo-400"></AppIcon>
              <span>{{ getContent(locale).privacyBoundary }}</span>
            </li>
            <li class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
              <AppIcon class="fas fa-info-circle text-xs text-purple-400"></AppIcon>
              <span>{{ getContent(locale).publicOnlyBoundary }}</span>
            </li>
          </ul>
        </div>
      </div>

      <div class="footer-divider"></div>

      <div class="flex flex-col md:flex-row items-center justify-center md:justify-between gap-4 pt-8 text-center footer-bottom">
        <div class="flex flex-col sm:flex-row items-center gap-2 sm:gap-4 text-sm text-slate-500 dark:text-slate-400 shrink-0">
          <p>© 2026 DokiTool</p>
          <p class="md:hidden">{{ getContent(locale).version }}</p>
        </div>

        <div class="flex flex-wrap items-center justify-center md:justify-end gap-x-4 gap-y-1 text-sm leading-relaxed">
          <span class="text-slate-500 dark:text-slate-400">Powered by jiuhunwl</span>
          <a href="https://github.com/jiuhunwl" target="_blank" rel="noopener noreferrer" class="footer-credit-link inline-flex items-center gap-1.5">
            <AppIcon class="fab fa-github" aria-hidden="true"></AppIcon>
            <span>GitHub</span>
          </a>
        </div>
      </div>
    </div>

    <div class="footer-pattern"></div>
  </footer>
</template>

<style scoped>
.footer-section {
  background: linear-gradient(180deg, transparent 0%, rgba(248, 250, 252, 0.5) 50%, rgba(248, 250, 252, 1) 100%);
  border-top: 1px solid #e2e8f0;
}

.dark .footer-section {
  background: linear-gradient(180deg, transparent 0%, rgba(15, 23, 42, 0.5) 50%, rgba(15, 23, 42, 1) 100%);
  border-top-color: #334155;
}

.footer-glow {
  position: absolute;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
  width: 600px;
  height: 200px;
  background: radial-gradient(ellipse at center, rgba(99, 102, 241, 0.08) 0%, transparent 70%);
  pointer-events: none;
}

.footer-brand {
  position: relative;
}

.brand-icon {
  position: relative;
  display: inline-block;
  flex-shrink: 0;
}

.footer-credit-link {
  color: #6366f1;
  text-underline-offset: 3px;
}

.footer-credit-link:hover {
  text-decoration: underline;
}

.dark .footer-credit-link {
  color: #a5b4fc;
}

.brand-icon-glow {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 60px;
  height: 60px;
  background: radial-gradient(circle, rgba(99, 102, 241, 0.3) 0%, transparent 70%);
  border-radius: 50%;
  filter: blur(15px);
  z-index: -1;
}

.footer-heading {
  font-weight: 600;
  font-size: 0.9375rem;
  color: #1e293b;
  margin-bottom: 1.25rem;
  display: flex;
  align-items: center;
}

.dark .footer-heading {
  color: #f1f5f9;
}

.footer-links ul {
  list-style: none;
  padding: 0;
  margin: 0;
}

.footer-link {
  display: inline-flex;
  align-items: center;
  color: #64748b;
  font-size: 0.875rem;
  text-decoration: none;
  transition: all 0.2s ease;
  padding: 0.25rem 0;
}

.dark .footer-link {
  color: #94a3b8;
}

.footer-link:hover {
  color: #6366f1;
  transform: translateX(4px);
}

.footer-divider {
  height: 1px;
  background: linear-gradient(90deg, transparent, rgba(99, 102, 241, 0.2), transparent);
}

.footer-pattern {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 100px;
  background-image: radial-gradient(circle at 2px 2px, rgba(99, 102, 241, 0.05) 1px, transparent 0);
  background-size: 24px 24px;
  pointer-events: none;
  mask-image: linear-gradient(to top, rgba(0, 0, 0, 0.1), transparent);
  -webkit-mask-image: linear-gradient(to top, rgba(0, 0, 0, 0.1), transparent);
}

@media (max-width: 768px) {
  .footer-section {
    padding-bottom: 1.5rem;
  }

  .footer-glow,
  .footer-pattern {
    display: none;
  }

  .footer-links {
    text-align: center;
  }

  .footer-heading {
    justify-content: center;
  }

  .footer-link {
    justify-content: center;
    width: 100%;
  }

  .footer-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1.5rem 1rem;
    margin-bottom: 1.25rem;
  }

  .footer-brand,
  .footer-links:last-child {
    grid-column: 1 / -1;
  }

  .footer-brand p {
    margin-bottom: 0;
  }

  .footer-heading {
    margin-bottom: 0.65rem;
    font-size: 0.875rem;
  }

  .footer-bottom {
    flex-direction: column;
    gap: 0.5rem;
    padding-top: 1rem;
  }
}
</style>
