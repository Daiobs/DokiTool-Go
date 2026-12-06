import type { Component } from 'vue'
import type { AppLocale } from '../types/api'
import { isCorePlatformId, parseAppRoute } from '../seo/routes'
import type { CorePlatformId, PlatformLandingEntry } from '../seo/platformLandingTypes'

export interface HomeInitialState {
  prerendered: boolean
  locale: AppLocale
  isDark: boolean
  inputUrl: string
  platformId?: CorePlatformId | null
  platformLanding?: PlatformLandingEntry | null
  platformLandingComponent?: Component | null
  platformLandingLoadFailed?: boolean
  platformLandingChunk?: string | null
  platformLandingSectionChunk?: string | null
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
  /\bMicroMessenger\b|\bQQ\/|(?:^|[\s/])aweme(?:[/_.\s]|$)|\bBytedanceWebview\b|\bWeibo\b|__weibo__/i

export function isInAppBrowser(
  ua = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): boolean {
  return Boolean(ua) && IN_APP_BROWSER_RE.test(ua)
}

export function getClientInitialState(root: HTMLElement): HomeInitialState {
  const prerendered = root.dataset.prerendered === 'true'
  // Read the live property, not the value attribute: users may already have typed
  // while the JavaScript was downloading. Vue starts with the same live value.
  const inputUrl = root.querySelector<HTMLInputElement>('[data-initial-url]')?.value ?? ''
  if (prerendered) {
    const datasetLocale = root.dataset.locale
    const datasetPlatform = root.dataset.platformId
    const route = typeof window !== 'undefined' && window.location?.pathname ? parseAppRoute(window.location.pathname) : null
    const locale: AppLocale = datasetLocale === 'en' || datasetLocale === 'zh-CN'
      ? datasetLocale
      : (route?.locale ?? 'zh-CN')
    const platformId = isCorePlatformId(datasetPlatform)
      ? datasetPlatform
      : (route?.platformId ?? null)
    const landingChunk = root.dataset.landingChunk || null
    const landingSectionChunk = root.dataset.landingSectionChunk || null
    return {
      prerendered: true,
      locale,
      isDark: false,
      inputUrl,
      ...(platformId ? { platformId } : {}),
      ...(landingChunk ? { platformLandingChunk: landingChunk } : {}),
      ...(landingSectionChunk ? { platformLandingSectionChunk: landingSectionChunk } : {}),
    }
  }
  const route = typeof window !== 'undefined' && window.location?.pathname ? parseAppRoute(window.location.pathname) : null
  const prefs = readBrowserPreferences()
  return {
    prerendered: false,
    locale: route ? route.locale : prefs.locale,
    isDark: prefs.isDark,
    inputUrl,
    ...(route?.platformId ? { platformId: route.platformId } : {}),
  }
}
