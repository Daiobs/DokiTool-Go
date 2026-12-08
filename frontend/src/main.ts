import { bootstrapHomeApp } from './ssr/bootstrapHomeApp'
import { createHomeApp } from './ssr/createHomeApp'
import { loadPlatformLanding } from './seo/platformLandingLoader'
import './style.css'
import './assets/design-system.css'

const root = document.getElementById('app')
if (!root) throw new Error('Missing application root')

void bootstrapHomeApp(root, {
  loadPlatformLanding,
  loadPlatformLandingSection: () => import('./components/PlatformLandingSection.vue'),
  loadExtensionGuide: () => import('./components/ExtensionGuidePage.vue'),
  loadBatchPage: () => import('./components/BatchParsePage.vue'),
  mountApp: (state, target) => createHomeApp(state).mount(target),
})
