import type { Component } from 'vue'
import type { AppLocale } from '../types/api'
import { isCorePlatformId, parseAppRoute } from '../seo/routes'
import type { CorePlatformId, PlatformLandingEntry } from '../seo/platformLandingTypes'

export interface HomeInitialState {
  prerendered: boolean
  locale: AppLocale
  isDark: boolean
  inputUrl: string
  batchInputText?: string
  routeKind?: 'home' | 'platform' | 'extension' | 'batch'
  platformId?: CorePlatformId | null
  platformLanding?: PlatformLandingEntry | null
  platformLandingComponent?: Component | null
  platformLandingLoadFailed?: boolean
  platformLandingChunk?: string | null
  platformLandingChunks?: Partial<Record<AppLocale, string>>
  platformLandingSectionChunk?: string | null
  extensionGuideChunk?: string | null
  extensionGuideComponent?: Component | null
  extensionGuideLoadFailed?: boolean
  extensionSha256?: string | null
  extensionZipBytes?: number | null
  batchPageChunk?: string | null
  batchPageComponent?: Component | null
  batchPageLoadFailed?: boolean
}

export const homeInitialStateKey = 'dokitool-home-initial-state'

export function readStoredLocalePreference(): AppLocale | null {
  try {
    const saved = localStorage.getItem('lang')
    if (saved === 'en' || saved === 'zh-CN') return saved
  } catch { /* Storage can be disabled without preventing the page from opening. */ }
  return null
}

export function readBrowserPreferences(): Pick<HomeInitialState, 'locale' | 'isDark'> {
  const savedLanguage = readStoredLocalePreference()
  let savedTheme: string | null = null
  try {
    savedTheme = localStorage.getItem('theme')
  } catch { /* Storage can be disabled without preventing the page from opening. */ }
  const language = typeof navigator === 'undefined' ? 'zh-CN' : navigator.language
  const locale = savedLanguage ?? (language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en')
  const isDark = savedTheme === 'dark' || (savedTheme !== 'light'
    && typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches))
  return { locale, isDark }
}

export function persistPreference(key: 'lang' | 'theme', value: string): void {
  try { localStorage.setItem(key, value) } catch { /* The preference still applies in this tab. */ }
}

const IN_APP_BROWSER_RE =
  /\bMicroMessenger\b|\bQQ\/|(?:^|[\s/])aweme(?:[/_.\s]|$)|\bBytedanceWebview\b|\bWeibo\b|__weibo__|\bxhsdiscover\b|\bKwai\b|\bKsWebView\b|\bBiliApp\b|\bAlipayClient\b|\bDingTalk\b|\bbaiduboxapp\b|\bInstagram\b|\bFBAN\b|\bFBAV\b|\bTikTok\b|\bmusical_ly\b/i

export function isInAppBrowser(
  ua = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): boolean {
  return Boolean(ua) && IN_APP_BROWSER_RE.test(ua)
}

export function isMobileBrowser(
  ua = typeof navigator === 'undefined' ? '' : navigator.userAgent,
  maxTouchPoints = typeof navigator === 'undefined' ? 0 : Number(navigator.maxTouchPoints || 0),
  uaDataMobile = typeof navigator === 'undefined'
    ? false
    : (navigator as unknown as { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile === true,
): boolean {
  if (uaDataMobile) return true
  if (!ua) return false
  return (
    /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(ua) ||
    (/Macintosh/i.test(ua) && maxTouchPoints > 1)
  )
}

export function getClientInitialState(root: HTMLElement): HomeInitialState {
  const prerendered = root.dataset.prerendered === 'true'
  // Read the live property, not the value attribute: users may already have typed
  // while the JavaScript was downloading. Vue starts with the same live value.
  if (prerendered) {
    const datasetLocale = root.dataset.locale
    const datasetPlatform = root.dataset.platformId
    const datasetRouteKind = root.dataset.routeKind
    const route = typeof window !== 'undefined' && window.location?.pathname ? parseAppRoute(window.location.pathname) : null
    const locale: AppLocale = datasetLocale === 'en' || datasetLocale === 'zh-CN'
      ? datasetLocale
      : (route?.locale ?? 'zh-CN')
    const platformId = isCorePlatformId(datasetPlatform)
      ? datasetPlatform
      : (route?.platformId ?? null)
    const routeKind: 'home' | 'platform' | 'extension' | 'batch' | undefined =
      datasetRouteKind === 'extension' || route?.kind === 'extension'
        ? 'extension'
        : datasetRouteKind === 'batch' || route?.kind === 'batch'
          ? 'batch'
          : undefined
    const inputUrl = routeKind === 'batch'
      ? ''
      : (root.querySelector<HTMLInputElement>('[data-initial-url]')?.value ?? '')
    const batchInputText = routeKind === 'batch'
      ? (root.querySelector<HTMLTextAreaElement>('[data-batch-input]')?.value ?? '')
      : ''
    const landingChunk = root.dataset.landingChunk || null
    const landingChunkZh = root.dataset.landingChunkZh || null
    const landingChunkEn = root.dataset.landingChunkEn || null
    const platformLandingChunks: Partial<Record<AppLocale, string>> = {}
    if (landingChunkZh) platformLandingChunks['zh-CN'] = landingChunkZh
    if (landingChunkEn) platformLandingChunks.en = landingChunkEn
    const hasLandingChunks = Object.keys(platformLandingChunks).length > 0
    const landingSectionChunk = root.dataset.landingSectionChunk || null
    const extensionGuideChunk = root.dataset.extensionGuideChunk || null
    const batchPageChunk = root.dataset.batchPageChunk || null
    const extensionSha256 = root.dataset.extensionSha256 || null
    const rawZipBytes = Number(root.dataset.extensionZipBytes)
    const extensionZipBytes =
      Number.isFinite(rawZipBytes) && rawZipBytes > 0 ? rawZipBytes : null
    return {
      prerendered: true,
      locale,
      isDark: false,
      inputUrl,
      ...(batchInputText ? { batchInputText } : {}),
      ...(routeKind ? { routeKind } : {}),
      ...(platformId ? { platformId } : {}),
      ...(landingChunk ? { platformLandingChunk: landingChunk } : {}),
      ...(hasLandingChunks ? { platformLandingChunks } : {}),
      ...(landingSectionChunk ? { platformLandingSectionChunk: landingSectionChunk } : {}),
      ...(extensionGuideChunk ? { extensionGuideChunk } : {}),
      ...(batchPageChunk ? { batchPageChunk } : {}),
      ...(extensionSha256 ? { extensionSha256 } : {}),
      ...(extensionZipBytes ? { extensionZipBytes } : {}),
    }
  }
  const route = typeof window !== 'undefined' && window.location?.pathname ? parseAppRoute(window.location.pathname) : null
  const prefs = readBrowserPreferences()
  const isBatchRoute = route?.kind === 'batch'
  const inputUrl = isBatchRoute
    ? ''
    : (root.querySelector<HTMLInputElement>('[data-initial-url]')?.value ?? '')
  const batchInputText = isBatchRoute
    ? (root.querySelector<HTMLTextAreaElement>('[data-batch-input]')?.value ?? '')
    : ''
  return {
    prerendered: false,
    locale: route ? route.locale : prefs.locale,
    isDark: prefs.isDark,
    inputUrl,
    ...(batchInputText ? { batchInputText } : {}),
    ...(route?.kind === 'extension'
      ? { routeKind: 'extension' as const }
      : isBatchRoute
        ? { routeKind: 'batch' as const }
        : {}),
    ...(route?.platformId ? { platformId: route.platformId } : {}),
  }
}
