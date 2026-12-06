// Executed at build time only; production continues to serve static files.
import { renderToString } from 'vue/server-renderer'
import type { AppLocale } from '../types/api'
import { createHomeApp } from './createHomeApp'
import {
  buildHomeHeadMeta,
  buildPlatformHeadMeta,
  getAllSsgRoutes,
  type PageHeadMeta,
} from '../seo/routes'
import { loadPlatformLanding } from '../seo/platformLandingLoader'
import type { CorePlatformId } from '../seo/platformLandingTypes'

export { getAllSsgRoutes }

export async function renderPage(options: {
  locale?: AppLocale
  platformId?: CorePlatformId | null
} = {}): Promise<{ markup: string; head: PageHeadMeta }> {
  const locale: AppLocale = options.locale === 'en' ? 'en' : 'zh-CN'
  const platformId = options.platformId ?? null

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
