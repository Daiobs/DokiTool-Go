// Executed at build time only; production continues to serve static files.
import { renderToString } from 'vue/server-renderer'
import type { AppLocale } from '../types/api'
import { createHomeApp } from './createHomeApp'
import { getAllSsgRoutes } from '../seo/routes'
import {
  buildBatchHeadMeta,
  buildExtensionHeadMeta,
  buildHomeHeadMeta,
  buildPlatformHeadMeta,
  type PageHeadMeta,
} from '../seo/headMeta'
import { loadPlatformLanding } from '../seo/platformLandingLoader'
import type { CorePlatformId } from '../seo/platformLandingTypes'

export { getAllSsgRoutes }

export async function renderPage(options: {
  locale?: AppLocale
  routeKind?: 'home' | 'platform' | 'extension' | 'batch'
  platformId?: CorePlatformId | null
  extensionSha256?: string | null
  extensionZipBytes?: number | null
} = {}): Promise<{ markup: string; head: PageHeadMeta }> {
  const locale: AppLocale = options.locale === 'en' ? 'en' : 'zh-CN'
  const platformId = options.platformId ?? null
  const routeKind = options.routeKind ?? (platformId ? 'platform' : 'home')

  if (routeKind === 'batch') {
    const batchMod = await import('../components/BatchParsePage.vue')
    const markup = await renderToString(
      createHomeApp({
        prerendered: true,
        locale,
        isDark: false,
        inputUrl: '',
        batchInputText: '',
        routeKind: 'batch',
        platformId: null,
        platformLanding: null,
        platformLandingComponent: null,
        batchPageComponent: batchMod.default,
      }),
    )
    return {
      markup,
      head: buildBatchHeadMeta(locale),
    }
  }

  if (routeKind === 'extension') {
    const guideMod = await import('../components/ExtensionGuidePage.vue')
    const markup = await renderToString(
      createHomeApp({
        prerendered: true,
        locale,
        isDark: false,
        inputUrl: '',
        routeKind: 'extension',
        platformId: null,
        platformLanding: null,
        platformLandingComponent: null,
        extensionGuideComponent: guideMod.default,
        extensionSha256: options.extensionSha256 ?? null,
        extensionZipBytes: options.extensionZipBytes ?? null,
      }),
    )
    return {
      markup,
      head: buildExtensionHeadMeta(locale),
    }
  }

  if (platformId) {
    const [platformLanding, sectionMod] = await Promise.all([
      loadPlatformLanding(locale, platformId),
      import('../components/PlatformLandingSection.vue'),
    ])
    const markup = await renderToString(
      createHomeApp({
        prerendered: true,
        locale,
        isDark: false,
        inputUrl: '',
        platformId,
        platformLanding,
        platformLandingComponent: sectionMod.default,
      }),
    )
    return {
      markup,
      head: buildPlatformHeadMeta(platformLanding),
    }
  }

  const markup = await renderToString(
    createHomeApp({
      prerendered: true,
      locale,
      isDark: false,
      inputUrl: '',
      platformId: null,
      platformLanding: null,
      platformLandingComponent: null,
    }),
  )
  return {
    markup,
    head: buildHomeHeadMeta(locale),
  }
}

export async function renderHome(locale: AppLocale = 'zh-CN') {
  const { markup } = await renderPage({ locale, platformId: null })
  return markup
}
