import { createHomeApp } from './ssr/createHomeApp'
import { getClientInitialState } from './ssr/initialState'
import { loadPlatformLanding } from './seo/platformLandingLoader'
import './style.css'
import './assets/design-system.css'

const root = document.getElementById('app')
if (!root) throw new Error('Missing application root')

const initialState = getClientInitialState(root)
if (initialState.platformId) {
  void Promise.all([
    loadPlatformLanding(initialState.locale, initialState.platformId),
    import('./components/PlatformLandingSection.vue'),
  ]).then(([platformLanding, sectionMod]) => {
    createHomeApp({
      ...initialState,
      platformLanding,
      platformLandingComponent: sectionMod.default,
    }).mount(root)
  })
} else {
  createHomeApp(initialState).mount(root)
}
