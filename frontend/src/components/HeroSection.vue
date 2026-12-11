<script setup>
import AppIcon from './AppIcon.vue'
import { computed, ref, watch } from 'vue'
import {
  getLoadedErrorGuidance,
  getLoadedParseErrorI18n,
  loadParseErrorHelpers,
  parseErrorModulesVersion,
} from '../utils/parseErrorLoader'
import { platformTabs } from '../utils/platforms'
import { extractShareUrl } from '../utils/urlExtractor'

const props = defineProps({
  inputUrl: String,
  isReady: { type: Boolean, default: true },
  isMobile: { type: Boolean, default: false },
  isLoading: Boolean,
  isError: Boolean,
  parseError: String,
  parseErrorCode: { type: String, default: '' },
  parseErrorStatus: { type: Number, default: undefined },
  parseErrorRetryable: { type: Boolean, default: undefined },
  parseErrorRetryAfter: { type: Number, default: undefined },
  parseStatusText: { type: String, default: '' },
  retryCooldownSeconds: { type: Number, default: 0 },
  platformMismatch: { type: Boolean, default: false },
  extensionAction: { type: String, default: '' },
  desktopExtensionGuide: { type: Boolean, default: false },
  locale: String,
  currentPlatform: String,
  landingContent: { type: Object, default: null },
})

const emit = defineEmits(['update:inputUrl', 'parse', 'cancel', 'select-platform', 'switch-all-retry', 'open-extension', 'show-toast'])

const urlInputRef = ref(null)

const focusInput = () => {
  const el = urlInputRef.value
  if (!el) return
  el.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  el.focus?.()
  el.select?.()
}

defineExpose({ focusInput })

const handlePasteEvent = (event) => {
  const pasted = event?.clipboardData?.getData?.('text')
  if (!pasted) return
  const cleaned = extractShareUrl(pasted)
  if (cleaned && cleaned !== pasted.trim() && /^https?:\/\//i.test(cleaned)) {
    event.preventDefault()
    emit('update:inputUrl', cleaned)
  }
}

const handleQuickPaste = async () => {
  if (!props.isReady || props.isLoading) return
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.readText === 'function'
    ) {
      const text = await navigator.clipboard.readText()
      const cleaned = extractShareUrl(text)
      if (cleaned) {
        emit('update:inputUrl', cleaned)
        urlInputRef.value?.focus?.()
        return
      }
      emit(
        'show-toast',
        props.locale === 'en' ? 'Clipboard is empty' : '剪贴板为空，请先复制分享链接',
        'info',
      )
      return
    }
  } catch {
    // Clipboard read permission denied or unsupported in this browser.
  }
  urlInputRef.value?.focus?.()
  emit(
    'show-toast',
    props.locale === 'en'
      ? 'Tap and hold the input box to paste your link'
      : '请长按输入框并选择「粘贴」',
    'info',
  )
}

const handleClearInput = () => {
  if (props.isLoading) return
  emit('update:inputUrl', '')
  urlInputRef.value?.focus?.()
}

const content = {
  'zh-CN': {
    badge: 'DokiTool · 多平台解析',
    title1: '轻松解析',
    title2: '无水印',
    title3: '视频',
    desc: '抖音 4K 无水印原画网页直接下载，同时支持小红书、快手、B站、YouTube、即梦、豆包等 18 个平台的视频、原图集、实况与字幕——完全免费、免登录、打开即用。',
    feature1: '完全免费',
    feature2: '无水印原画',
    feature3: '免登录直用',
    inputLabel: '分享链接',
    placeholder: '粘贴视频或图文链接，或直接粘贴 App 分享口令…',
    button: '开始解析',
    mobileButton: '解析',
    mobileCancel: '取消',
    mobileRetry: '重试',
    paste: '粘贴',
    clear: '清空输入',
    cancel: '取消解析',
    error: '重新解析',
    errorTitle: '解析没有完成',
    errorHint: '请检查作品是否公开可访问，或切换平台后再试一次。',
    retryAction: '重试解析',
    openOriginal: '打开原链接',
    switchAllRetry: '切回「所有平台」并重新解析',
    installExtension: '安装 Chrome 官方扩展',
    upgradeExtension: '升级 Chrome 官方扩展',
    mobileExtensionGuide: '查看桌面端 Chrome 扩展指南',
    features: [
      { icon: 'fa-gift', color: 'text-indigo-500', label: '完全免费' },
      { icon: 'fa-check-circle', color: 'text-emerald-500', label: '无水印原画' },
      { icon: 'fa-bolt', color: 'text-amber-500', label: '免登录直用' }
    ]
  },
  'en': {
    badge: 'DokiTool · Multi-Platform',
    title1: 'Watermark-Free',
    title2: ' Video & Photo ',
    title3: 'Downloader',
    desc: 'Download Douyin 4K watermark-free right in your browser, plus videos, photo albums, Live Photos, and subtitles across 18 platforms including YouTube, TikTok, Instagram, Xiaohongshu, Jimeng, and Doubao—free, with no login required.',
    feature1: '100% Free',
    feature2: 'Watermark-Free',
    feature3: 'No Login',
    inputLabel: 'Share URL',
    placeholder: 'Paste a share link or copied share text…',
    button: 'Start Parsing',
    mobileButton: 'Parse',
    mobileCancel: 'Stop',
    mobileRetry: 'Retry',
    paste: 'Paste',
    clear: 'Clear input',
    cancel: 'Cancel',
    error: 'Retry',
    errorTitle: 'Parsing did not finish',
    errorHint: 'Check that the post is public, or switch platform and try again.',
    retryAction: 'Retry parse',
    openOriginal: 'Open original link',
    switchAllRetry: 'Switch to "All" & Retry',
    installExtension: 'Install Chrome Extension',
    upgradeExtension: 'Upgrade Chrome Extension',
    mobileExtensionGuide: 'Desktop Chrome Extension Guide',
    features: [
      { icon: 'fa-gift', color: 'text-indigo-500', label: '100% Free' },
      { icon: 'fa-check-circle', color: 'text-emerald-500', label: 'Watermark-Free' },
      { icon: 'fa-bolt', color: 'text-amber-500', label: 'No Login' }
    ]
  }
}

const getContent = (locale) => content[locale] || content['zh-CN']

const hasParseError = computed(() => Boolean(props.parseError))
watch(
  hasParseError,
  (hasErr) => {
    if (hasErr) void loadParseErrorHelpers().catch(() => {})
  },
  { immediate: true },
)
const displayParseError = computed(() => {
  void parseErrorModulesVersion.value
  if (!props.parseError) return ''
  const i18n = getLoadedParseErrorI18n()
  if (!i18n) return props.parseError
  return i18n.localizeApiErrorMessage(props.parseError, {
    code: props.parseErrorCode,
    status: props.parseErrorStatus,
    retryAfterSeconds: props.parseErrorRetryAfter,
    locale: props.locale || 'zh-CN',
  })
})
const errorGuidance = computed(() => {
  void parseErrorModulesVersion.value
  if (!props.parseError) return null
  const isEnLocale = props.locale === 'en'
  const normalizedCode = String(props.parseErrorCode || '').trim().toUpperCase()
  if (normalizedCode === 'HELPER_REQUIRED') {
    return {
      category: 'extension_required',
      title: isEnLocale
        ? props.isMobile
          ? 'Desktop Chrome Extension Required'
          : 'Chrome Extension Required'
        : props.isMobile
          ? '需使用桌面端 Chrome 扩展'
          : '需要 Chrome 官方扩展',
      hint: isEnLocale
        ? props.isMobile
          ? 'This platform requires the desktop Chrome/Edge DokiTool extension. Open this link on a computer or view the desktop extension guide.'
          : 'Install or upgrade the official DokiTool Chrome extension and try again.'
        : props.isMobile
          ? '该平台需要桌面端 Chrome/Edge 的 DokiTool 官方扩展，建议在电脑上打开或查看桌面端扩展指南。'
          : '请先安装或升级 DokiTool Chrome 官方扩展后再试。',
      retryRecommended: false,
      openOriginalRecommended: true,
    }
  }
  const mod = getLoadedErrorGuidance()
  if (!mod) return null
  const base = mod.resolveErrorGuidance({
    code: props.parseErrorCode,
    status: props.parseErrorStatus,
    message: props.parseError,
    retryable: props.parseErrorRetryable,
    retryAfterSeconds: props.parseErrorRetryAfter,
    locale: props.locale || 'zh-CN',
    client: 'web',
    extensionAction: props.extensionAction || '',
    platformMismatch: props.platformMismatch,
  })
  if (
    props.isMobile &&
    (props.extensionAction === 'install' ||
      props.extensionAction === 'upgrade' ||
      props.desktopExtensionGuide)
  ) {
    return {
      ...base,
      hint: isEnLocale
        ? 'Direct server access is currently restricted and cooperative parsing requires desktop Chrome/Edge with the DokiTool extension. Open this link on a computer or open the original post.'
        : '当前服务端访问受限，协同解析需在桌面端 Chrome/Edge 使用 DokiTool 官方扩展；建议在电脑上打开或直接打开原作品。',
    }
  }
  // On mobile without an extensionAction, strictly preserve DRM, fb.watch,
  // region-restricted, and zero-cookie login/age guidance verbatim; only adapt
  // the generic retryable UPSTREAM_BLOCKED hint that mentions Chrome MV3 extension.
  if (props.isMobile && normalizedCode === 'UPSTREAM_BLOCKED') {
    const mentionsExtension = /Chrome MV3 extension|官方 Chrome 扩展/i.test(base.hint || '')
    if (mentionsExtension) {
      const isCooperativeUrl = /(?:tiktok\.com|youtube\.com|youtu\.be)/i.test(
        `${props.inputUrl || ''} ${props.parseError || ''}`,
      )
      return {
        ...base,
        hint: isCooperativeUrl
          ? isEnLocale
            ? 'Direct server access is currently restricted and cooperative parsing requires desktop Chrome/Edge with the DokiTool extension. Open this link on a computer or try again later.'
            : '当前服务端访问受限，协同解析需在桌面端 Chrome/Edge 使用 DokiTool 官方扩展；建议在电脑上打开或稍后重试。'
          : isEnLocale
            ? 'The platform restricted this anonymous server request. Try retrying shortly or open the original post.'
            : '上游平台限制了当前无 Cookie 解析请求；可稍后重试或直接打开原作品。',
      }
    }
  }
  return base
})

const safeOriginalErrorUrl = computed(() => {
  const candidate = extractShareUrl(props.inputUrl || '')
  if (!candidate) return ''
  try {
    const parsed = new URL(candidate)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
      return parsed.href
    }
  } catch {
    // Ignore invalid input URLs
  }
  return ''
})

const primaryPlatformTabs = computed(() => platformTabs(props.locale || 'zh-CN'))

watch(primaryPlatformTabs, (tabs) => {
  if (props.currentPlatform && props.currentPlatform !== 'all') {
    const active = tabs.find((tab) => tab.key === props.currentPlatform)
    if (active?.disabled) emit('select-platform', 'all')
  }
})

const selectPlatform = (tab) => {
  if (tab.disabled) return
  emit('select-platform', tab.key)
}
</script>

<template>
  <section class="hero-section relative text-center overflow-hidden">
    <div class="hero-glow absolute inset-0 -z-10" aria-hidden="true"></div>

    <div class="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 relative">
      <div class="hero-badge theme-colors inline-flex items-center justify-center gap-2 min-w-[14rem] px-4 py-1.5 rounded-full bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/50 text-indigo-600 dark:text-indigo-400 text-xs sm:text-sm font-medium mb-4 sm:mb-8">
        <AppIcon class="fas fa-wand-magic-sparkles"></AppIcon>
        <span>{{ landingContent?.heroBadge || getContent(locale).badge }}</span>
      </div>

      <h1 class="hero-title text-3xl sm:text-4xl md:text-5xl lg:text-6xl font-bold mb-4 sm:mb-8 tracking-tight">
        <template v-if="landingContent?.heroH1">
          <span class="ux-gradient-text">{{ landingContent.heroH1 }}</span>
        </template>
        <template v-else>
          <span class="ux-gradient-text">{{ getContent(locale).title1 }}</span>
          <span class="theme-colors text-slate-700 dark:text-slate-200">{{ getContent(locale).title2 }}</span>
          <span class="ux-gradient-text">{{ getContent(locale).title3 }}</span>
        </template>
      </h1>

      <p class="hero-desc theme-colors text-base sm:text-lg text-slate-600 dark:text-slate-400 max-w-2xl mx-auto mb-5 sm:mb-10 leading-relaxed sm:min-h-[3.5rem] sm:flex sm:items-center sm:justify-center">
        {{ landingContent?.heroDesc || getContent(locale).desc }}
      </p>

      <div class="hero-features flex flex-wrap justify-center gap-4 sm:gap-6 mb-5 sm:mb-12">
        <div
          v-for="(feature, index) in getContent(locale).features"
          :key="index"
          class="theme-colors flex items-center gap-2 text-sm sm:text-base text-slate-600 dark:text-slate-300"
        >
          <AppIcon :class="['fas', feature.icon, feature.color]"></AppIcon>
          <span>{{ feature.label }}</span>
        </div>
      </div>

      <div class="max-w-xl sm:max-w-2xl mx-auto">
        <div class="hero-platform-tabs flex flex-wrap justify-center gap-2 mb-4">
          <button
            v-for="tab in primaryPlatformTabs"
            :key="tab.key"
            type="button"
            :data-platform-tab="tab.key"
            @click="selectPlatform(tab)"
            :disabled="!isReady || isLoading || tab.disabled"
            :aria-disabled="tab.disabled ? 'true' : undefined"
            :aria-pressed="currentPlatform === tab.key"
            :class="[
              'hero-platform-tab theme-colors px-3 py-1.5 rounded-lg font-medium text-xs flex items-center gap-1.5',
              tab.disabled
                ? 'bg-slate-100 dark:bg-slate-800/60 text-slate-400 dark:text-slate-500 border border-slate-200 dark:border-slate-700/60 opacity-60 cursor-not-allowed'
                : currentPlatform === tab.key
                  ? 'bg-indigo-600 bg-gradient-to-r from-indigo-500 to-purple-500 text-white shadow-lg shadow-indigo-500/25'
                  : 'bg-indigo-50 dark:bg-slate-800 text-indigo-600 dark:text-slate-300 hover:bg-indigo-100 dark:hover:bg-slate-700 border border-indigo-200 dark:border-slate-700'
            ]"
          >
            <AppIcon :class="['fas', tab.icon]"></AppIcon>
            <span>{{ tab.label }}</span>
          </button>
        </div>

        <div class="relative group">
          <div class="absolute -inset-0.5 bg-gradient-to-r from-indigo-500 via-purple-500 to-pink-500 rounded-2xl blur opacity-20 group-hover:opacity-40 transition-opacity duration-300 -z-10"></div>
          <div class="hero-input-shell theme-colors relative flex items-center bg-white dark:bg-slate-800 rounded-2xl border border-slate-200/80 dark:border-slate-700/80 shadow-xl shadow-slate-200/50 dark:shadow-slate-950/50 overflow-hidden focus-within:border-indigo-500 dark:focus-within:border-indigo-400 focus-within:ring-4 focus-within:ring-indigo-500/10">
            <input
              ref="urlInputRef"
              data-initial-url
              data-allow-mismatch="attribute"
              :value="inputUrl"
              @input="emit('update:inputUrl', $event.target.value)"
              @paste="handlePasteEvent"
              @keyup.enter="isReady && retryCooldownSeconds <= 0 && emit('parse')"
              type="text"
              inputmode="url"
              enterkeyhint="go"
              autocomplete="off"
              autocorrect="off"
              autocapitalize="off"
              spellcheck="false"
              :placeholder="landingContent?.inputPlaceholder || getContent(locale).placeholder"
              :aria-label="getContent(locale).inputLabel"
              class="hero-url-input theme-colors flex-1 min-w-0 px-4 sm:px-6 py-4 sm:py-5 bg-transparent text-slate-800 dark:text-slate-100 text-base placeholder:text-slate-400 dark:placeholder:text-slate-500 outline-none"
              :disabled="isLoading"
            />
            <div class="hero-input-actions flex items-center shrink-0">
              <button
                v-if="isReady && inputUrl && !isLoading"
                type="button"
                data-testid="hero-clear-btn"
                @click="handleClearInput"
                :aria-label="getContent(locale).clear"
                class="hero-inline-action shrink-0 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <AppIcon class="fas fa-times text-xs"></AppIcon>
              </button>
              <button
                v-else-if="isReady && !inputUrl && !isLoading"
                type="button"
                data-testid="hero-paste-btn"
                @click="handleQuickPaste"
                class="hero-paste-btn shrink-0"
              >
                {{ getContent(locale).paste }}
              </button>
              <button
                @click="isLoading ? emit('cancel') : emit('parse')"
                :disabled="!isReady || (!isLoading && retryCooldownSeconds > 0)"
                :data-cancel-parse="isLoading ? 'true' : undefined"
                :aria-label="!isReady ? (locale === 'en' ? 'Preparing…' : '正在准备…') : isLoading ? getContent(locale).cancel : retryCooldownSeconds > 0 ? (locale === 'en' ? `Retry in ${retryCooldownSeconds}s` : `${retryCooldownSeconds} 秒后可重试`) : getContent(locale).button"
                class="hero-submit-btn m-1 sm:m-1.5 px-4 sm:px-7 py-2.5 sm:py-3 rounded-xl font-semibold flex items-center justify-center gap-2 whitespace-nowrap sm:min-w-[11rem] enterprise-btn"
                :class="!isReady || (!isLoading && retryCooldownSeconds > 0)
                  ? 'bg-slate-400 dark:bg-slate-500 cursor-not-allowed opacity-60 text-white'
                  : isLoading
                    ? 'bg-slate-600 hover:bg-slate-700 text-white'
                    : isError
                      ? 'bg-rose-600 hover:bg-rose-700 dark:bg-rose-700 dark:hover:bg-rose-800 text-white shadow-lg shadow-rose-500/20 dark:shadow-rose-900/30 border border-rose-500/30 dark:border-rose-600/30 error-state-btn'
                      : 'bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-700 text-white shadow-lg shadow-indigo-500/25 dark:shadow-indigo-900/40 border border-indigo-500/40 dark:border-indigo-500/30 parse-state-btn'"
              >
                <span class="inline-flex items-center justify-center w-4 shrink-0" aria-hidden="true">
                  <AppIcon :class="['fas text-xs sm:text-sm transition-transform duration-300', isLoading ? 'fa-spinner fa-spin' : isError ? 'fa-exclamation-circle' : 'fa-bolt']"></AppIcon>
                </span>
                <span
                  class="parse-btn-label parse-btn-label--desktop text-sm"
                  :data-reserve="locale === 'en' ? 'Preparing…' : '正在准备…'"
                  :data-reserve-alt="getContent(locale).button"
                ><span>{{ !isReady ? (locale === 'en' ? 'Preparing…' : '正在准备…') : isLoading ? getContent(locale).cancel : retryCooldownSeconds > 0 ? `${getContent(locale).error} (${retryCooldownSeconds}s)` : isError ? getContent(locale).error : getContent(locale).button }}</span></span>
                <span
                  class="parse-btn-label parse-btn-label--mobile text-sm"
                  :data-reserve="getContent(locale).mobileButton"
                  :data-reserve-alt="getContent(locale).mobileRetry"
                ><span>{{ !isReady ? (locale === 'en' ? 'Wait' : '准备') : isLoading ? getContent(locale).mobileCancel : retryCooldownSeconds > 0 ? `${retryCooldownSeconds}s` : isError ? getContent(locale).mobileRetry : getContent(locale).mobileButton }}</span></span>
              </button>
            </div>
          </div>
        </div>

        <p
          v-if="isLoading && parseStatusText"
          data-testid="parse-stage-status"
          role="status"
          aria-live="polite"
          class="theme-colors mt-3 px-2 text-xs sm:text-sm font-medium text-indigo-600 dark:text-indigo-400 flex items-center justify-center gap-2"
        >
          <AppIcon class="fas fa-spinner fa-spin text-xs"></AppIcon>
          <span>{{ parseStatusText }}</span>
        </p>

        <Transition name="parse-error">
          <div
            v-if="hasParseError"
            class="theme-colors parse-error-panel"
            role="alert"
            aria-live="assertive"
            :data-error-category="errorGuidance?.category || 'unknown'"
          >
            <div class="theme-colors parse-error-icon">
              <AppIcon class="fas fa-circle-exclamation"></AppIcon>
            </div>
            <div class="parse-error-copy">
              <p class="parse-error-title">{{ errorGuidance?.title || getContent(locale).errorTitle }}</p>
              <p class="parse-error-message">{{ displayParseError }}</p>
              <p class="theme-colors parse-error-hint">{{ errorGuidance?.hint || getContent(locale).errorHint }}</p>
              <div
                v-if="
                  platformMismatch ||
                  extensionAction === 'install' ||
                  extensionAction === 'upgrade' ||
                  parseErrorCode === 'HELPER_REQUIRED' ||
                  (isMobile && desktopExtensionGuide) ||
                  (errorGuidance?.retryRecommended && safeOriginalErrorUrl) ||
                  (errorGuidance?.openOriginalRecommended && safeOriginalErrorUrl)
                "
                class="parse-error-actions"
              >
                <button
                  v-if="platformMismatch"
                  type="button"
                  data-testid="switch-all-retry-btn"
                  :disabled="!isReady || isLoading"
                  class="theme-colors parse-error-action"
                  @click="emit('switch-all-retry')"
                >
                  <AppIcon class="fas fa-redo text-xs"></AppIcon>
                  <span>{{ getContent(locale).switchAllRetry }}</span>
                </button>
                <button
                  v-else-if="
                    extensionAction === 'install' ||
                    extensionAction === 'upgrade' ||
                    parseErrorCode === 'HELPER_REQUIRED' ||
                    (isMobile && desktopExtensionGuide)
                  "
                  type="button"
                  data-testid="parse-error-extension-btn"
                  :disabled="!isReady || isLoading"
                  class="theme-colors parse-error-action"
                  @click="emit('open-extension')"
                >
                  <AppIcon class="fas fa-download text-xs"></AppIcon>
                  <span>{{ isMobile ? getContent(locale).mobileExtensionGuide : extensionAction === 'upgrade' ? getContent(locale).upgradeExtension : getContent(locale).installExtension }}</span>
                </button>
                <button
                  v-else-if="errorGuidance?.retryRecommended && safeOriginalErrorUrl"
                  type="button"
                  data-testid="parse-error-retry-btn"
                  :disabled="!isReady || isLoading || retryCooldownSeconds > 0"
                  class="theme-colors parse-error-action"
                  @click="emit('parse')"
                >
                  <AppIcon class="fas fa-redo text-xs"></AppIcon>
                  <span>{{ retryCooldownSeconds > 0 ? `${getContent(locale).retryAction} (${retryCooldownSeconds}s)` : getContent(locale).retryAction }}</span>
                </button>
                <a
                  v-if="errorGuidance?.openOriginalRecommended && safeOriginalErrorUrl"
                  data-testid="parse-error-open-original-link"
                  :href="safeOriginalErrorUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="theme-colors parse-error-action parse-error-action--secondary"
                >
                  <AppIcon class="fas fa-external-link-alt text-xs"></AppIcon>
                  <span>{{ getContent(locale).openOriginal }}</span>
                </a>
              </div>
            </div>
          </div>
        </Transition>

        <p class="theme-colors text-xs text-slate-400 dark:text-slate-500 mt-3 px-2">
          <AppIcon class="fas fa-info-circle mr-1"></AppIcon>
          {{ locale === 'zh-CN' ? '支持直接粘贴整段分享口令自动提取链接 · 覆盖抖音、小红书、B站、YouTube、TikTok、即梦、豆包等 18 个平台' : 'Auto-extracts links from copied share text · Supports YouTube, TikTok, Instagram, X, Douyin & 13 more' }}
        </p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.hero-section {
  isolation: isolate;
  padding: 1rem 0;
}
.hero-glow {
  pointer-events: none;
  background: radial-gradient(ellipse closest-side at 50% 45%, rgba(99, 102, 241, .10), rgba(139, 92, 246, .04) 65%, transparent);
}
@media (min-width: 640px) {
  .hero-section { padding-top: 1.5rem; }
}

.ux-gradient-text {
  background: linear-gradient(135deg, #6366f1, #8b5cf6, #ec4899);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}

.enterprise-btn {
  position: relative;
  overflow: hidden;
  font-family: inherit;
  letter-spacing: 0.02em;
  transition: var(--theme-color-transition),
    transform var(--button-motion-duration, 300ms) var(--theme-ease),
    opacity 300ms var(--theme-ease);
}

.parse-btn-label {
  display: inline-grid;
  align-items: center;
  justify-items: stretch;
  text-align: center;
}

.parse-btn-label > span,
.parse-btn-label::before,
.parse-btn-label::after {
  grid-area: 1 / 1;
}

.parse-btn-label::before {
  content: attr(data-reserve-alt);
  visibility: hidden;
  pointer-events: none;
}

.parse-btn-label::after {
  content: attr(data-reserve);
  visibility: hidden;
  pointer-events: none;
}

@media (max-width: 639.98px) {
  .parse-btn-label--desktop {
    display: none;
  }
}

@media (min-width: 640px) {
  .parse-btn-label--mobile {
    display: none;
  }
}

.enterprise-btn::before {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    135deg,
    rgba(255, 255, 255, 0.15) 0%,
    rgba(255, 255, 255, 0) 50%
  );
  opacity: 0;
  transition: opacity 0.3s ease;
}

.enterprise-btn:hover::before {
  opacity: 1;
}

.parse-state-btn {
  background: linear-gradient(
    180deg,
    #6366f1 0%,
    #4f46e5 50%,
    #4338ca 100%
  );
}

.parse-state-btn:hover {
  background: linear-gradient(
    180deg,
    #818cf8 0%,
    #6366f1 50%,
    #4f46e5 100%
  );
  transform: translateY(-2px);
  box-shadow:
    0 8px 20px rgba(99, 102, 241, 0.35),
    0 0 0 1px rgba(255, 255, 255, 0.1) inset;
}

.parse-state-btn:active {
  transform: translateY(0);
  background: linear-gradient(
    180deg,
    #4f46e5 0%,
    #4338ca 50%,
    #3730a3 100%
  );
  --button-motion-duration: 100ms;
}

.parse-state-btn .fa-bolt {
  animation: subtlePulse 2s ease-in-out infinite;
}

@keyframes subtlePulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.8; transform: scale(0.95); }
}

.error-state-btn {
  background: linear-gradient(
    180deg,
    #f43f5e 0%,
    #e11d48 50%,
    #be123c 100%
  );
}

.error-state-btn:hover {
  background: linear-gradient(
    180deg,
    #fb7185 0%,
    #f43f5e 50%,
    #e11d48 100%
  );
  transform: translateY(-2px);
  box-shadow:
    0 8px 20px rgba(244, 63, 94, 0.35),
    0 0 0 1px rgba(255, 255, 255, 0.1) inset;
}

.error-state-btn:active {
  transform: translateY(0);
  background: linear-gradient(
    180deg,
    #e11d48 0%,
    #be123c 50%,
    #9f1239 100%
  );
  --button-motion-duration: 100ms;
}

.parse-error-panel {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  margin-top: 0.875rem;
  padding: 0.875rem 1rem;
  border: 1px solid rgba(244, 63, 94, 0.24);
  border-radius: 1rem;
  background: rgba(255, 241, 242, 0.92);
  color: #881337;
  text-align: left;
  box-shadow: 0 14px 32px rgba(225, 29, 72, 0.1);
}

.dark .parse-error-panel {
  border-color: rgba(251, 113, 133, 0.26);
  background: rgba(76, 5, 25, 0.56);
  color: #fecdd3;
  box-shadow: 0 14px 32px rgba(0, 0, 0, 0.22);
}

.parse-error-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  flex: 0 0 2rem;
  border-radius: 999px;
  background: rgba(244, 63, 94, 0.12);
  color: #e11d48;
}

.dark .parse-error-icon {
  background: rgba(251, 113, 133, 0.16);
  color: #fb7185;
}

.parse-error-copy {
  min-width: 0;
}

.parse-error-title {
  margin: 0;
  font-size: 0.875rem;
  font-weight: 700;
  line-height: 1.35;
}

.parse-error-message {
  margin: 0.25rem 0 0;
  font-size: 0.8125rem;
  line-height: 1.5;
  word-break: break-word;
}

.parse-error-hint {
  margin: 0.375rem 0 0;
  font-size: 0.75rem;
  line-height: 1.45;
  color: rgba(136, 19, 55, 0.72);
}

.dark .parse-error-hint {
  color: rgba(254, 205, 211, 0.72);
}

.parse-error-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.625rem;
}

.parse-error-action {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.375rem 0.75rem;
  border-radius: 0.625rem;
  border: 1px solid rgba(225, 29, 72, 0.35);
  background-color: #e11d48;
  color: #ffffff;
  font-size: 0.75rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
}

.parse-error-action--secondary {
  border-color: rgba(225, 29, 72, 0.28);
  background-color: rgba(255, 255, 255, 0.85);
  color: #9f1239;
}

.parse-error-action--secondary:hover {
  background-color: #ffffff;
}

.dark .parse-error-action--secondary {
  border-color: rgba(251, 113, 133, 0.35);
  background-color: rgba(136, 19, 55, 0.35);
  color: #fecdd3;
}

.dark .parse-error-action--secondary:hover {
  background-color: rgba(136, 19, 55, 0.55);
}

.parse-error-action:hover:not(:disabled) {
  background-color: #be123c;
}

.parse-error-action:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.dark .parse-error-action {
  border-color: rgba(251, 113, 133, 0.45);
  background-color: #e11d48;
  color: #ffffff;
}

.dark .parse-error-action:hover:not(:disabled) {
  background-color: #f43f5e;
}

.parse-error-enter-active,
.parse-error-leave-active {
  transition: var(--theme-color-transition), opacity 0.22s ease, transform 0.22s ease;
}

.parse-error-enter-from,
.parse-error-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}

.hero-inline-action {
  width: 2.25rem;
  height: 2.25rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  border: none;
  background: transparent;
  cursor: pointer;
}

.hero-paste-btn {
  padding: 0.35rem 0.65rem;
  margin-right: 0.25rem;
  border-radius: 0.55rem;
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #475569;
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  font-family: inherit;
}

.dark .hero-paste-btn {
  border-color: #475569;
  background: #0f172a;
  color: #cbd5e1;
}

@media (max-width: 639.98px) {
  .hero-section {
    padding: 0.625rem 0 0.75rem;
  }

  .hero-desc {
    font-size: 0.875rem;
    line-height: 1.5;
  }

  .hero-platform-tabs {
    flex-wrap: nowrap;
    justify-content: flex-start;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    padding-bottom: 0.25rem;
  }

  .hero-platform-tabs::-webkit-scrollbar {
    display: none;
  }

  .hero-platform-tab {
    flex-shrink: 0;
    white-space: nowrap;
    min-height: 2.25rem;
  }

  .hero-url-input {
    font-size: 1rem;
    padding: 0.875rem 0.5rem 0.875rem 0.875rem;
  }
}

@media (max-width: 480px) {
  .hero-input-shell {
    flex-direction: column;
    align-items: stretch;
  }

  .hero-url-input {
    width: 100%;
    padding: 0.875rem 1rem 0.625rem;
  }

  .hero-input-actions {
    width: 100%;
    justify-content: flex-end;
    gap: 0.375rem;
    padding: 0.25rem 0.5rem 0.5rem;
    border-top: 1px solid rgba(148, 163, 184, 0.18);
  }

  .hero-submit-btn {
    flex: 1;
    margin: 0;
  }

  .enterprise-btn {
    padding-left: 0.875rem;
    padding-right: 0.875rem;
    min-height: 2.75rem;
  }

  .parse-error-panel {
    border-radius: 0.875rem;
    padding: 0.75rem;
  }
}
</style>
