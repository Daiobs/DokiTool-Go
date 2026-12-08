import type { Component } from 'vue'
import { getClientInitialState, type HomeInitialState } from './initialState'
import type { AppLocale } from '../types/api'
import type { CorePlatformId, PlatformLandingEntry } from '../seo/platformLandingTypes'

export interface BootstrapHomeAppDeps {
  getClientInitialState?: (root: HTMLElement) => HomeInitialState
  loadPlatformLanding: (
    locale: AppLocale,
    platformId: CorePlatformId,
  ) => Promise<PlatformLandingEntry>
  loadPlatformLandingSection: () => Promise<{ default: Component }>
  loadExtensionGuide?: () => Promise<{ default: Component }>
  loadBatchPage?: () => Promise<{ default: Component }>
  mountApp: (state: HomeInitialState, root: HTMLElement) => unknown
}

export interface BootstrapHomeAppResult {
  mounted: boolean
  degraded: boolean
  state: HomeInitialState
}

export async function bootstrapHomeApp(
  root: HTMLElement,
  deps: BootstrapHomeAppDeps,
): Promise<BootstrapHomeAppResult> {
  const initialState = (deps.getClientInitialState ?? getClientInitialState)(root)

  if (initialState.routeKind === 'extension' && deps.loadExtensionGuide) {
    try {
      const guideMod = await deps.loadExtensionGuide()
      const hydratedState: HomeInitialState = {
        ...initialState,
        extensionGuideComponent: guideMod.default,
        extensionGuideLoadFailed: false,
      }
      deps.mountApp(hydratedState, root)
      return { mounted: true, degraded: false, state: hydratedState }
    } catch {
      const fallbackState: HomeInitialState = {
        ...initialState,
        prerendered: false,
        extensionGuideComponent: null,
        extensionGuideLoadFailed: true,
      }
      deps.mountApp(fallbackState, root)
      return { mounted: true, degraded: true, state: fallbackState }
    }
  }

  if (initialState.routeKind === 'batch' && deps.loadBatchPage) {
    try {
      const batchMod = await deps.loadBatchPage()
      const latestBatchInput =
        root.querySelector<HTMLTextAreaElement>('[data-batch-input]')?.value ??
        initialState.batchInputText ??
        ''
      const hydratedState: HomeInitialState = {
        ...initialState,
        ...(latestBatchInput ? { batchInputText: latestBatchInput } : {}),
        batchPageComponent: batchMod.default,
        batchPageLoadFailed: false,
      }
      deps.mountApp(hydratedState, root)
      return { mounted: true, degraded: false, state: hydratedState }
    } catch {
      const latestBatchInput =
        root.querySelector<HTMLTextAreaElement>('[data-batch-input]')?.value ??
        initialState.batchInputText ??
        ''
      const fallbackState: HomeInitialState = {
        ...initialState,
        prerendered: false,
        ...(latestBatchInput ? { batchInputText: latestBatchInput } : {}),
        batchPageComponent: null,
        batchPageLoadFailed: true,
      }
      deps.mountApp(fallbackState, root)
      return { mounted: true, degraded: true, state: fallbackState }
    }
  }

  if (!initialState.platformId) {
    deps.mountApp(initialState, root)
    return { mounted: true, degraded: false, state: initialState }
  }

  try {
    const [platformLanding, sectionMod] = await Promise.all([
      deps.loadPlatformLanding(initialState.locale, initialState.platformId),
      deps.loadPlatformLandingSection(),
    ])
    const hydratedState: HomeInitialState = {
      ...initialState,
      platformLanding,
      platformLandingComponent: sectionMod.default,
      platformLandingLoadFailed: false,
    }
    deps.mountApp(hydratedState, root)
    return { mounted: true, degraded: false, state: hydratedState }
  } catch {
    // Fail-open mount: never leave pre-rendered HTML interactive-dead if an async
    // platform chunk 404s after a deploy or drops on a flaky network. Re-read any
    // live input typed during the failed import and mount cleanly as a client app
    // (prerendered: false) so core video parsing starts immediately with zero
    // hydration mismatch, while App.vue offers automatic/manual landing recovery.
    const latestInputUrl =
      root.querySelector<HTMLInputElement>('[data-initial-url]')?.value ??
      initialState.inputUrl
    const fallbackState: HomeInitialState = {
      ...initialState,
      prerendered: false,
      inputUrl: latestInputUrl,
      platformLanding: null,
      platformLandingComponent: null,
      platformLandingLoadFailed: true,
    }
    deps.mountApp(fallbackState, root)
    return { mounted: true, degraded: true, state: fallbackState }
  }
}
