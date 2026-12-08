import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, access, readdir, stat } from 'node:fs/promises';
import vm from 'node:vm';
import * as state from '../src/ssr/initialState.ts';

let html;
before(async () => {
  html = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8');
});

test('built homepage contains the actual content, local visuals and honest controls before JavaScript', async () => {
  assert.match(
    html,
    /<div id="app" data-prerendered="true" data-locale="zh-CN" data-landing-chunk-zh="\/assets\/platformLandingContent\.zh-[^"]+\.js" data-landing-chunk-en="\/assets\/platformLandingContent\.en-[^"]+\.js" data-landing-section-chunk="\/assets\/PlatformLandingSection-[^"]+\.js" data-extension-guide-chunk="\/assets\/ExtensionGuidePage-[^"]+\.js" data-batch-page-chunk="\/assets\/BatchParsePage-[^"]+\.js"><div/,
  );
  for (const content of ['DokiTool · 多平台解析', '轻松解析', '无水印', '抖音 4K', '免费', '支持的平台', '解析教程', 'DokiTool']) assert.ok(html.includes(content), `prerendered homepage missing expected copy: ${content}`);
  const headerAndHeroEnd = html.indexOf('id="Supported_Platforms"');
  assert.ok(headerAndHeroEnd > 0, 'prerendered HTML must contain Supported_Platforms');
  const l1Html = html.slice(html.indexOf('<header'), headerAndHeroEnd);
  assert.doesNotMatch(l1Html, /cookie|MV3|DASH|无损合流|纯网页开箱即用|短视频/i, 'L1 above-the-fold copy must stay jargon-free');
  assert.match(html, /<title>DokiTool \| 免费无水印视频与图集下载 - 抖音\/小红书\/B站\/YouTube<\/title>/);
  assert.match(html, /<input[^>]*data-initial-url[^>]*>/);
  const input = html.match(/<input[^>]*data-initial-url[^>]*>/)[0];
  assert.doesNotMatch(input, /\sdisabled(?:[\s=>])/);
  assert.match(input, /data-allow-mismatch="attribute"/);
  assert.match(html, /<button[^>]*disabled[^>]*>[\s\S]*?正在准备/);
  assert.deepEqual(
    [...html.matchAll(/data-platform-tab="([^"]+)"/g)].map(match => match[1]),
    ['all', 'douyin', 'kuaishou', 'bilibili', 'xiaohongshu', 'weibo', 'x', 'youtube', 'instagram', 'facebook'],
  );
  assert.ok(!html.includes('更多平台'));
  assert.doesNotMatch(html, /data-more-platforms-toggle|data-more-platform-tab/);
  const corePlatforms = JSON.parse(await readFile(new URL('../../backend/config/platforms.json', import.meta.url), 'utf8'));
  const supportedStart = html.indexOf('id="Supported_Platforms"');
  const courseStart = html.indexOf('id="course"');
  assert.ok(supportedStart !== -1 && courseStart > supportedStart, 'prerendered HTML must contain Supported_Platforms before course');
  const supportedSection = html.slice(supportedStart, courseStart);
  for (const platform of corePlatforms) {
    assert.ok(supportedSection.includes(platform.name), `prerendered Supported_Platforms must include ${platform.name}`);
    const escapedAlt = platform.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      supportedSection,
      new RegExp(`<img[^>]*alt="${escapedAlt}"[^>]*class="[^"]*\\bplatform-icon-img\\b[^"]*"`),
      `prerendered Supported_Platforms must render brand artwork <img> for core platform ${platform.id} (${platform.name})`,
    );
  }
  assert.ok(!supportedSection.includes('Dailymotion'), 'retired Dailymotion must not appear in Supported_Platforms');
  const faqStart = html.indexOf('id="faq"');
  assert.ok(faqStart !== -1, 'prerendered HTML must contain id="faq" section');
  const faqSection = html.slice(faqStart);
  assert.match(faqSection, /aria-expanded="false"/, 'prerendered FAQ triggers must declare aria-expanded');
  assert.match(faqSection, /aria-controls="faq-panel-0"/, 'prerendered FAQ triggers must wire aria-controls');
  for (const faqSnippet of [
    '不会收集你的账号信息或浏览器 Cookie',
    '免费的 Chrome 官方扩展',
    '仅处理公开可访问的分享链接',
  ]) {
    assert.ok(faqSection.includes(faqSnippet), `prerendered FAQ must expose answer text for crawlers/no-JS: ${faqSnippet}`);
  }
  assert.match(html, /<noscript>[\s\S]*?解析和下载需要 JavaScript/);
  const logos = [...html.matchAll(/<img[^>]*alt="DokiTool"[^>]*>/g)].map(match => match[0]);
  assert.ok(logos.length >= 1);
  for (const logo of logos) assert.doesNotMatch(logo, /opacity-0|visibility:\s*hidden|display:\s*none/);
  const resources = new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"?#]+)"/g)].map(match => match[1]));
  assert.ok(resources.size >= 10);
  for (const resource of resources) await access(new URL(`../dist${resource}`, import.meta.url));
  assert.ok(html.indexOf('dokitool-theme-bootstrap') < html.indexOf('rel="stylesheet"'));
});

test('hydration starts with the emitted language while preserving pre-hydration live input', () => {
  const typed = '  https://example.com/video?text=用户提前填写  ';
  const root = { dataset: { prerendered: 'true' }, querySelector: () => ({ value: typed, getAttribute: () => '' }) };
  const initial = state.getClientInitialState(root);
  assert.deepEqual(initial, { prerendered: true, locale: 'zh-CN', isDark: false, inputUrl: typed });
  assert.equal(root.querySelector().value, typed, 'capture must not reset the live input');
  assert.equal(state.getClientInitialState({ ...root, querySelector: () => null }).inputUrl, '');

  const enPlatformRoot = {
    dataset: { prerendered: 'true', locale: 'en', platformId: 'youtube' },
    querySelector: () => ({ value: '', getAttribute: () => '' }),
  };
  assert.deepEqual(state.getClientInitialState(enPlatformRoot), {
    prerendered: true,
    locale: 'en',
    isDark: false,
    inputUrl: '',
    platformId: 'youtube',
  });
});

test('the real server-rendered homepage has no body teleports to hydrate', async () => {
  const { renderHome } = await import(new URL('../.ssg/entry-server.mjs', import.meta.url));
  const rendered = await renderHome();
  // Even a closed modal emits teleport anchors when its Teleport is mounted.
  // Without matching SSR target markup, hydrating it against body can consume
  // the application root. All body overlays must first mount on the client.
  assert.doesNotMatch(rendered, /<!--teleport (?:start|end|anchor)/);
  assert.doesNotMatch(html, /<!--teleport (?:start|end|anchor)/);
  assert.match(rendered, /data-initial-url/);
});

test('SSR homepage exposes Chrome extension triggers without mounting modal markup or body teleports', async () => {
  const { renderHome } = await import(new URL('../.ssg/entry-server.mjs', import.meta.url));
  const rendered = await renderHome();
  for (const doc of [html, rendered]) {
    assert.match(doc, /data-extension-modal-trigger="header"/);
    assert.match(doc, /data-extension-modal-trigger="footer"/);
    assert.ok(doc.includes('Chrome 扩展'), 'SSR homepage must render Chrome 扩展 entry label');
    assert.doesNotMatch(doc, /<!--teleport (?:start|end|anchor)/);
    assert.doesNotMatch(doc, /role="dialog"|extension-modal-title|data-extension-zip-link/);
  }
});

test('early theme code honors stored preference and works when storage is blocked', () => {
  const bootstrap = html.match(/<script id="dokitool-theme-bootstrap">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(bootstrap);
  for (const { stored, systemDark, denied, expected } of [
    { stored: 'dark', systemDark: false, expected: true },
    { stored: 'light', systemDark: true, expected: false },
    { stored: null, systemDark: true, expected: true },
    { denied: true, systemDark: false, expected: false },
  ]) {
    const changes = [];
    const element = { classList: { toggle: (...args) => changes.push(args) }, style: {} };
    vm.runInNewContext(bootstrap, {
      localStorage: { getItem: () => { if (denied) throw new Error('blocked'); return stored; } },
      window: { matchMedia: () => ({ matches: systemDark }) },
      document: { documentElement: element },
    });
    assert.deepEqual(changes, [['dark', expected]]);
    assert.equal(element.style.colorScheme, expected ? 'dark' : 'light');
  }
});

test('#91 PR1 item 5: in-app browser UA detector matches WeChat/QQ/Douyin/Weibo only and keeps SSR/system browsers clean', async () => {
  assert.doesNotMatch(html, /data-in-app-browser-banner|请在系统浏览器中打开/);
  const { renderHome } = await import(new URL('../.ssg/entry-server.mjs', import.meta.url));
  const rendered = await renderHome();
  assert.doesNotMatch(rendered, /data-in-app-browser-banner|请在系统浏览器中打开/);

  for (const [label, ua] of [
    ['WeChat iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.50(0x18003237) NetType/WIFI'],
    ['WeChat Android', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/116.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.50.2701 WeChat/arm64'],
    ['QQ iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 QQ/9.0.70.631 V1_IPH_SQ_9.0.70_1_APP_A'],
    ['QQ Android', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 MQQBrowser/6.2 TBS/046900 Mobile Safari/537.36 V1_AND_SQ_9.0.70 PA QQ/9.0.70.16805'],
    ['Douyin iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 aweme_30.2.0 JsSdk/2.0'],
    ['Douyin Android', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36 AppName/aweme app_version/30.2.0 BytedanceWebview/d8a21c6'],
    ['Weibo iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Weibo (iPhone15,2__weibo__14.6.2__iphone__os17.5)'],
    ['Weibo Android', 'Mozilla/5.0 (Linux; Android 14; 23127PN0CC) AppleWebKit/537.36 Mobile Safari/537.36 Weibo (Xiaomi__weibo__14.6.2__android__android14)'],
  ]) {
    assert.equal(state.isInAppBrowser(ua), true, `${label} must be detected as in-app browser`);
  }

  for (const [label, ua] of [
    ['Desktop Chrome', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'],
    ['Android Chrome', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'],
    ['iOS Mobile Safari', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'],
    ['Firefox', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:128.0) Gecko/20100101 Firefox/128.0'],
    ['Edge', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0'],
    ['Standalone Android MQQBrowser', 'Mozilla/5.0 (Linux; U; Android 13; zh-cn; Pixel 7) AppleWebKit/537.36 Version/4.0 Chrome/109.0.5414.86 MQQBrowser/15.3 Mobile Safari/537.36'],
    ['Desktop QQBrowser', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/116.0.5845.97 Safari/537.36 QQBrowser/13.5.5653.400'],
    ['Empty/SSR UA', ''],
  ]) {
    assert.equal(state.isInAppBrowser(ua), false, `${label} must NOT be detected as in-app browser`);
  }
});

test('Post-#37 CSP hash drift guard: ops/examples/snap.caddy Content-Security-Policy matches exact SHA-256 of dokitool-theme-bootstrap', async () => {
  const match = html.match(/<script id="dokitool-theme-bootstrap">([\s\S]*?)<\/script>/);
  assert.ok(match && match[1], 'dist/index.html must contain <script id="dokitool-theme-bootstrap">');
  const expectedHash = `'sha256-${createHash('sha256').update(match[1], 'utf8').digest('base64')}'`;

  const caddy = await readFile(new URL('../../ops/examples/snap.caddy', import.meta.url), 'utf8');
  const cspLines = [...caddy.matchAll(/header\s+(?:@\S+\s+)?Content-Security-Policy\s+"([^"]+)"/g)].map(m => m[1]);
  assert.ok(cspLines.length >= 1, 'snap.caddy must declare Content-Security-Policy headers');
  assert.ok(
    cspLines.some(policy => policy.includes(expectedHash)),
    `snap.caddy Content-Security-Policy must include exact theme bootstrap hash ${expectedHash}`,
  );
});

test('Post-#37 precompressed static assets: dist/assets/*.js.br and .gz sidecars exist and are strictly smaller than originals', async () => {
  const assetsDirUrl = new URL('../dist/assets/', import.meta.url);
  const names = await readdir(assetsDirUrl);
  const brJs = names.filter(name => name.endsWith('.js.br'));
  const gzJs = names.filter(name => name.endsWith('.js.gz'));
  assert.ok(brJs.length >= 1, 'expected at least one precompressed dist/assets/*.js.br sidecar');
  assert.ok(gzJs.length >= 1, 'expected at least one precompressed dist/assets/*.js.gz sidecar');

  const sidecars = names.filter(name => name.endsWith('.br') || name.endsWith('.gz'));
  for (const sidecar of sidecars) {
    const rawName = sidecar.replace(/\.(?:br|gz)$/, '');
    assert.match(rawName, /\.(?:js|css|svg)$/i, `unexpected precompressed asset type: ${sidecar}`);
    const [sidecarInfo, rawInfo] = await Promise.all([
      stat(new URL(sidecar, assetsDirUrl)),
      stat(new URL(rawName, assetsDirUrl)),
    ]);
    assert.ok(
      sidecarInfo.size > 0 && sidecarInfo.size < rawInfo.size,
      `${sidecar} (${sidecarInfo.size} B) must be strictly smaller than ${rawName} (${rawInfo.size} B)`,
    );
  }
});

test('multi-page SSG emits all 38 static HTML pages with unique metadata, bidirectional hreflang, single H1, identical CSP bootstrap hash, and zero CJK on EN pages', async () => {
  const corePlatforms = JSON.parse(await readFile(new URL('../../backend/config/platforms.json', import.meta.url), 'utf8'));
  const homeBootstrap = html.match(/<script id="dokitool-theme-bootstrap">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(homeBootstrap, 'home page must contain theme bootstrap');

  const routeSpecs = [
    { rel: 'index.html', kind: 'home', locale: 'zh-CN', platformId: null, canonical: 'https://snap.dokitool.com/', zhUrl: 'https://snap.dokitool.com/', enUrl: 'https://snap.dokitool.com/en/' },
    { rel: 'en/index.html', kind: 'home', locale: 'en', platformId: null, canonical: 'https://snap.dokitool.com/en/', zhUrl: 'https://snap.dokitool.com/', enUrl: 'https://snap.dokitool.com/en/' },
    { rel: 'batch/index.html', kind: 'batch', locale: 'zh-CN', platformId: null, canonical: 'https://snap.dokitool.com/batch/', zhUrl: 'https://snap.dokitool.com/batch/', enUrl: 'https://snap.dokitool.com/en/batch/' },
    { rel: 'en/batch/index.html', kind: 'batch', locale: 'en', platformId: null, canonical: 'https://snap.dokitool.com/en/batch/', zhUrl: 'https://snap.dokitool.com/batch/', enUrl: 'https://snap.dokitool.com/en/batch/' },
    { rel: 'extension/index.html', kind: 'extension', locale: 'zh-CN', platformId: null, canonical: 'https://snap.dokitool.com/extension/', zhUrl: 'https://snap.dokitool.com/extension/', enUrl: 'https://snap.dokitool.com/en/extension/' },
    { rel: 'en/extension/index.html', kind: 'extension', locale: 'en', platformId: null, canonical: 'https://snap.dokitool.com/en/extension/', zhUrl: 'https://snap.dokitool.com/extension/', enUrl: 'https://snap.dokitool.com/en/extension/' },
    ...corePlatforms.flatMap((p) => [
      { rel: `${p.id}/index.html`, kind: 'platform', locale: 'zh-CN', platformId: p.id, canonical: `https://snap.dokitool.com/${p.id}/`, zhUrl: `https://snap.dokitool.com/${p.id}/`, enUrl: `https://snap.dokitool.com/en/${p.id}/` },
      { rel: `en/${p.id}/index.html`, kind: 'platform', locale: 'en', platformId: p.id, canonical: `https://snap.dokitool.com/en/${p.id}/`, zhUrl: `https://snap.dokitool.com/${p.id}/`, enUrl: `https://snap.dokitool.com/en/${p.id}/` },
    ]),
  ];
  assert.equal(routeSpecs.length, 38);

  const seenTitles = new Set();
  for (const spec of routeSpecs) {
    const pageHtml = await readFile(new URL(`../dist/${spec.rel}`, import.meta.url), 'utf8');
    assert.match(pageHtml, new RegExp(`<html lang="${spec.locale}"`), `${spec.rel} html lang mismatch`);
    const title = pageHtml.match(/<title>(.*?)<\/title>/s)?.[1] ?? '';
    assert.ok(title.length > 5, `${spec.rel} missing title`);
    assert.equal(seenTitles.has(title), false, `Duplicate <title> across SSG pages: ${title}`);
    seenTitles.add(title);

    const h1Count = [...pageHtml.matchAll(/<h1\b[^>]*>/gi)].length;
    assert.equal(h1Count, 1, `${spec.rel} must have exactly one semantic <h1>, got ${h1Count}`);

    assert.deepEqual(
      [...pageHtml.matchAll(/<link\s+rel="canonical"\s+href="([^"]+)"/g)].map(m => m[1]),
      [spec.canonical],
      `${spec.rel} canonical mismatch`,
    );
    assert.deepEqual(
      [...pageHtml.matchAll(/<link\s+rel="alternate"\s+hreflang="([^"]+)"\s+href="([^"]+)"/g)].map(m => [m[1], m[2]]),
      [
        ['zh-CN', spec.zhUrl],
        ['en', spec.enUrl],
        ['x-default', spec.enUrl],
      ],
      `${spec.rel} hreflang mismatch`,
    );

    const pageBootstrap = pageHtml.match(/<script id="dokitool-theme-bootstrap">([\s\S]*?)<\/script>/)?.[1];
    assert.equal(pageBootstrap, homeBootstrap, `${spec.rel} theme bootstrap must stay byte-identical for Caddy CSP hash`);
    assert.doesNotMatch(pageHtml, /<!--teleport (?:start|end|anchor)/, `${spec.rel} leaked teleport anchor`);

    const ldBlocks = [...pageHtml.matchAll(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.equal(ldBlocks.length, 1, `${spec.rel} must emit exactly one JSON-LD script`);
    const ld = JSON.parse(ldBlocks[0][1]);
    assert.equal(ld['@context'], 'https://schema.org');
    for (const node of ld['@graph']) {
      for (const forbidden of ['aggregateRating', 'review', 'potentialAction']) {
        assert.equal(node[forbidden], undefined, `${spec.rel} JSON-LD must not invent ${forbidden}`);
      }
    }

    if (spec.kind === 'batch') {
      assert.ok(pageHtml.includes('data-route-kind="batch"'), `${spec.rel} missing data-route-kind="batch"`);
      assert.ok(pageHtml.includes('data-batch-parse-page="true"'), `${spec.rel} missing BatchParsePage SSR markup`);
      assert.ok(pageHtml.includes('data-batch-input'), `${spec.rel} missing editable batch textarea`);
      const types = new Set(ld['@graph'].map(n => n['@type']));
      assert.ok(types.has('WebPage') && types.has('WebApplication') && types.has('BreadcrumbList'), `${spec.rel} JSON-LD must declare WebPage, WebApplication, and BreadcrumbList`);
    }

    if (spec.kind === 'extension') {
      assert.ok(pageHtml.includes('data-route-kind="extension"'), `${spec.rel} missing data-route-kind="extension"`);
      assert.ok(pageHtml.includes('data-extension-guide-page="true"'), `${spec.rel} missing ExtensionGuidePage SSR markup`);
      assert.ok(pageHtml.includes('data-extension-sha256'), `${spec.rel} missing SSR SHA-256 verification fingerprint`);
      const types = new Set(ld['@graph'].map(n => n['@type']));
      assert.ok(types.has('SoftwareApplication') && types.has('FAQPage') && types.has('BreadcrumbList'), `${spec.rel} JSON-LD must declare SoftwareApplication, FAQPage, and BreadcrumbList`);
    }

    if (spec.platformId) {
      assert.ok(pageHtml.includes(`data-platform-id="${spec.platformId}"`), `${spec.rel} missing data-platform-id`);
      assert.ok(pageHtml.includes(`data-platform-landing="${spec.platformId}"`), `${spec.rel} missing PlatformLandingSection SSR markup`);
      const types = new Set(ld['@graph'].map(n => n['@type']));
      assert.ok(types.has('FAQPage') && types.has('BreadcrumbList'), `${spec.rel} JSON-LD must declare FAQPage and BreadcrumbList`);
    }

    if (spec.locale === 'en') {
      const enAuditHtml = pageHtml
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\sdata-reserve-zh="[^"]*"/g, '')
        .replace(/<option[^>]*value="zh-CN"[^>]*>中文<\/option>/g, '');
      assert.equal(
        /[\u4e00-\u9fff]/.test(enAuditHtml),
        false,
        `English SSG page ${spec.rel} leaked CJK characters: ${JSON.stringify(enAuditHtml.match(/[\u4e00-\u9fff]+/g))}`,
      );
    }
    assert.equal(/\b2k\b/i.test(pageHtml), false, `SSG page ${spec.rel} must not contain 2K marketing copy`);
    assert.equal(/\bdaiobs\b/i.test(pageHtml), false, `SSG page ${spec.rel} must not expose personal maintainer identifier Daiobs`);
    assert.ok(pageHtml.includes('Powered by jiuhunwl'), `SSG page ${spec.rel} must preserve upstream Powered by jiuhunwl attribution`);
    assert.ok(pageHtml.includes('https://github.com/jiuhunwl'), `SSG page ${spec.rel} must preserve upstream jiuhunwl GitHub link`);
  }
});
