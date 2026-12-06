import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { bootstrapHomeApp } from '../src/ssr/bootstrapHomeApp.ts';
import {
  isSafeLocalAssetChunkUrl,
  loadPlatformLanding,
  resetPlatformLandingCache,
} from '../src/seo/platformLandingLoader.ts';

function createFakeRoot({ locale = 'zh-CN', platformId = 'douyin', inputValue = '' } = {}) {
  const inputEl = { value: inputValue };
  return {
    inputEl,
    root: {
      dataset: {
        prerendered: 'true',
        locale,
        ...(platformId ? { platformId } : {}),
      },
      querySelector(selector) {
        if (selector === '[data-initial-url]') return inputEl;
        return null;
      },
    },
  };
}

test('bootstrapHomeApp mounts degraded interactive app when platform catalog chunk 404s and preserves typed input', async () => {
  const { root, inputEl } = createFakeRoot({ locale: 'zh-CN', platformId: 'douyin', inputValue: '' });
  const mountedStates = [];

  const result = await bootstrapHomeApp(root, {
    loadPlatformLanding: async () => {
      // Simulate user typing into the static pre-rendered input while chunk fetch fails
      inputEl.value = 'https://v.douyin.com/typed-during-404/';
      throw new Error('Failed to fetch dynamically imported module: 404 Not Found');
    },
    loadPlatformLandingSection: async () => ({ default: { name: 'PlatformLandingSection' } }),
    mountApp: (state) => {
      mountedStates.push(state);
    },
  });

  assert.equal(result.mounted, true);
  assert.equal(result.degraded, true);
  assert.equal(mountedStates.length, 1);
  assert.equal(mountedStates[0].prerendered, false, 'degraded mount switches to clean client mount to avoid SSR hydration mismatch');
  assert.equal(mountedStates[0].locale, 'zh-CN');
  assert.equal(mountedStates[0].platformId, 'douyin');
  assert.equal(mountedStates[0].inputUrl, 'https://v.douyin.com/typed-during-404/');
  assert.equal(mountedStates[0].platformLanding, null);
  assert.equal(mountedStates[0].platformLandingComponent, null);
  assert.equal(mountedStates[0].platformLandingLoadFailed, true);
});

test('bootstrapHomeApp mounts degraded interactive app when PlatformLandingSection chunk fails on network drop', async () => {
  const { root } = createFakeRoot({ locale: 'en', platformId: 'youtube', inputValue: 'https://youtu.be/abc123' });
  const mountedStates = [];

  const result = await bootstrapHomeApp(root, {
    loadPlatformLanding: async (locale, platformId) => loadPlatformLanding(locale, platformId),
    loadPlatformLandingSection: async () => {
      throw new TypeError('error loading dynamically imported module: net::ERR_INTERNET_DISCONNECTED');
    },
    mountApp: (state) => {
      mountedStates.push(state);
    },
  });

  assert.equal(result.mounted, true);
  assert.equal(result.degraded, true);
  assert.equal(mountedStates.length, 1);
  assert.equal(mountedStates[0].locale, 'en');
  assert.equal(mountedStates[0].platformId, 'youtube');
  assert.equal(mountedStates[0].inputUrl, 'https://youtu.be/abc123');
  assert.equal(mountedStates[0].platformLandingLoadFailed, true);
});

test('bootstrapHomeApp preserves SSR hydration on healthy platform page load', async () => {
  resetPlatformLandingCache();
  const { root } = createFakeRoot({ locale: 'en', platformId: 'youtube', inputValue: '' });
  const fakeComponent = { name: 'PlatformLandingSection' };
  const mountedStates = [];

  const result = await bootstrapHomeApp(root, {
    loadPlatformLanding: async (locale, platformId) => loadPlatformLanding(locale, platformId),
    loadPlatformLandingSection: async () => ({ default: fakeComponent }),
    mountApp: (state) => {
      mountedStates.push(state);
    },
  });

  assert.equal(result.mounted, true);
  assert.equal(result.degraded, false);
  assert.equal(mountedStates.length, 1);
  assert.equal(mountedStates[0].prerendered, true);
  assert.equal(mountedStates[0].platformLanding?.id, 'youtube');
  assert.equal(mountedStates[0].platformLandingComponent, fakeComponent);
  assert.equal(mountedStates[0].platformLandingLoadFailed, false);
});

test('platformLandingLoader clears rejected promise caches so retries succeed after transient failures', async () => {
  const src = await readFile(new URL('../src/seo/platformLandingLoader.ts', import.meta.url), 'utf8');
  assert.match(src, /enCatalogPromise\s*=\s*null/, 'enCatalogPromise must clear on rejection');
  assert.match(src, /zhCatalogPromise\s*=\s*null/, 'zhCatalogPromise must clear on rejection');

  const appSrc = await readFile(new URL('../src/App.vue', import.meta.url), 'utf8');
  assert.ok(appSrc.includes('window.addEventListener("online", onNetworkOnline)'), 'App.vue must auto-retry on network recovery');
  assert.ok(appSrc.includes('window.removeEventListener("online", onNetworkOnline)'), 'App.vue must clean up online listener');
  assert.ok(appSrc.includes('data-platform-landing-fallback="true"'), 'App.vue must expose inline degraded recovery banner');
  assert.ok(appSrc.includes('data-platform-landing-retry="true"'), 'App.vue must expose manual retry control');
});

test('isSafeLocalAssetChunkUrl strictly allows same-origin /assets/*.js chunks and rejects traversal or external origins', () => {
  assert.equal(isSafeLocalAssetChunkUrl('/assets/PlatformLandingSection-Bc0vqGEk.js'), true);
  assert.equal(isSafeLocalAssetChunkUrl('/assets/platformLandingContent.en-KBNoDTb5.js'), true);
  for (const unsafe of [
    '',
    null,
    undefined,
    'https://evil.example/assets/a.js',
    '//evil.example/assets/a.js',
    '/assets/../evil.js',
    '/assets/sub/a.js',
    '/assets/a.css',
    '/assets/a.js?x=1',
    'javascript:alert(1)',
  ]) {
    assert.equal(isSafeLocalAssetChunkUrl(unsafe), false, `expected unsafe chunk URL to be rejected: ${String(unsafe)}`);
  }
});
