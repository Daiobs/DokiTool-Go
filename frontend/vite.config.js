import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'

const __dirname = dirname(fileURLToPath(import.meta.url))

const SSG_DEV_ROUTE_RE =
  /^\/(?:en(?:\/(?:batch|extension|douyin|kuaishou|bilibili|xiaohongshu|toutiao|weibo|pipixia|pipigx|zuiyou|pinterest|tiktok|jimeng|doubao|x|youtube|instagram|facebook|tumblr))?|(?:batch|extension|douyin|kuaishou|bilibili|xiaohongshu|toutiao|weibo|pipixia|pipigx|zuiyou|pinterest|tiktok|jimeng|doubao|x|youtube|instagram|facebook|tumblr))\/?$/

function rewriteMonitorRoute(req, _res, next) {
  if (typeof req.url === 'string') {
    const qIndex = req.url.indexOf('?')
    const pathname = qIndex >= 0 ? req.url.slice(0, qIndex) : req.url
    if (pathname === '/monitor' || pathname === '/monitor/') {
      const search = qIndex >= 0 ? req.url.slice(qIndex) : ''
      req.url = `/monitor.html${search}`
    }
  }
  next()
}

function rewriteDevSsgRoute(req, _res, next) {
  if (typeof req.url === 'string') {
    const qIndex = req.url.indexOf('?')
    const pathname = qIndex >= 0 ? req.url.slice(0, qIndex) : req.url
    if (SSG_DEV_ROUTE_RE.test(pathname)) {
      const search = qIndex >= 0 ? req.url.slice(qIndex) : ''
      req.url = `/index.html${search}`
    }
  }
  next()
}

function monitorRouteRewritePlugin() {
  return {
    name: 'dokitool-monitor-route-rewrite',
    configureServer(server) {
      server.middlewares.use(rewriteMonitorRoute)
      server.middlewares.use(rewriteDevSsgRoute)
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewriteMonitorRoute)
    },
  }
}

export default defineConfig(({ mode, isSsrBuild }) => {
  const devApiTarget =
    loadEnv(mode, process.cwd(), '').DEV_API_TARGET || 'http://127.0.0.1:8081'
  const isLoopbackTarget =
    /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(
      devApiTarget,
    )
  return {
  define: {
    // All SFCs use <script setup> / Composition API; dropping Options API saves ~1.7 KB gz in Vue runtime.
    __VUE_OPTIONS_API__: false,
  },
  plugins: [vue(), monitorRouteRewritePlugin()],
  build: {
    manifest: true,
    // File hashes give every visual asset a safe long-lived cache key.
    assetsInlineLimit: 0,
    ...(isSsrBuild
      ? {}
      : {
          rollupOptions: {
            input: {
              main: resolve(__dirname, 'index.html'),
              monitor: resolve(__dirname, 'monitor.html'),
            },
            output: {
              manualChunks(id) {
                const normalized = id.replace(/\\/g, '/')
                if (normalized.endsWith('/src/utils/youtube/helperValidation.js')) {
                  return 'helperValidation'
                }
                if (
                  normalized.endsWith('/src/utils/mediaContract.ts') ||
                  normalized.endsWith('/src/utils/mediaSources.ts') ||
                  normalized.endsWith('/src/utils/youtube/muxSelector.js') ||
                  normalized.endsWith('/src/core/media/layoutAndFilename.ts') ||
                  normalized.endsWith('/src/core/media/muxSpec.ts') ||
                  normalized.endsWith('/src/core/media/variantSort.ts') ||
                  normalized.endsWith('/src/core/media/variantDefaultUpgrade.ts') ||
                  normalized.endsWith('/src/core/media/variantGrouping.ts') ||
                  normalized.endsWith('/src/core/media/resultFormatters.ts') ||
                  normalized.endsWith('/src/core/media/extensionRoutes.ts') ||
                  normalized.endsWith('/src/core/media/webZipCapability.ts') ||
                  normalized.endsWith('/src/core/media/transferEta.ts')
                ) {
                  return 'media-kernel'
                }
                return undefined
              },
            },
          },
        }),
  },
  resolve: {
    alias: {
      '@': '/src'
    }
  },
  server: {
    proxy: {
      '/api': {
        target: devApiTarget,
        changeOrigin: !isLoopbackTarget,
      },
    },
  },
  }
})
