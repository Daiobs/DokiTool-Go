import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const distDir = path.join(root, 'dist');
const templatePath = path.join(distDir, 'index.html');
const template = await readFile(templatePath, 'utf8');
assert.ok(template.includes('<div id="app"></div>'), 'Expected the clean client build before prerendering');

const assetEntries = await readdir(path.join(distDir, 'assets'));
function findSingleAsset(prefix) {
  const matches = assetEntries.filter((name) => name.startsWith(prefix) && name.endsWith('.js'));
  assert.equal(matches.length, 1, `Expected 1 built JS chunk for ${prefix}, found ${JSON.stringify(matches)}`);
  return `/assets/${matches[0]}`;
}
const landingChunks = {
  'zh-CN': findSingleAsset('platformLandingContent.zh-'),
  en: findSingleAsset('platformLandingContent.en-'),
  section: findSingleAsset('PlatformLandingSection-'),
  extensionGuide: findSingleAsset('ExtensionGuidePage-'),
  batchPage: findSingleAsset('BatchParsePage-'),
};

let extensionSha256 = '';
let extensionZipBytes = 0;
try {
  const extVerRaw = await readFile(path.join(distDir, 'helper', 'extension-version.json'), 'utf8');
  const extVer = JSON.parse(extVerRaw);
  if (typeof extVer?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(extVer.sha256.trim())) {
    extensionSha256 = extVer.sha256.trim().toLowerCase();
  }
} catch {
  // Optional if extension build ran separately; runtime fetch fills SHA-256.
}
try {
  const zipStat = await stat(path.join(distDir, 'helper', 'dokitool-chrome-extension.zip'));
  if (Number.isFinite(zipStat.size) && zipStat.size > 0) {
    extensionZipBytes = zipStat.size;
  }
} catch {
  // Optional
}

function escapeHtmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function serializeJsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

function buildRenderedDocument(baseTemplate, { locale, routeKind, platformId, markup, head }) {
  // Runs before the stylesheet, touching only <html> (outside Vue's subtree).
  // Byte-identical across every SSG page so ops/examples/snap.caddy's pinned CSP hash matches all routes.
  const themeBootstrap = `<script id="dokitool-theme-bootstrap">(()=>{let t;try{t=localStorage.getItem('theme')}catch{}const d=t==='dark'||(t!=='light'&&!!window.matchMedia?.('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',d);document.documentElement.style.colorScheme=d?'dark':'light'})()</script>`;
  const noScript = locale === 'en'
    ? '<noscript><p style="padding:1rem;text-align:center">Page content is visible; parsing and downloading require JavaScript. Please enable JavaScript and retry.</p></noscript>'
    : '<noscript><p style="padding:1rem;text-align:center">页面内容已显示；解析和下载需要 JavaScript，请启用后重试。</p></noscript>';

  const alternatesHtml = head.alternates
    .map(
      (alt) =>
        `    <link rel="alternate" hreflang="${escapeHtmlAttr(alt.hreflang)}" href="${escapeHtmlAttr(alt.href)}" />`,
    )
    .join('\n');

  const appAttrs = [
    'id="app"',
    'data-prerendered="true"',
    `data-locale="${escapeHtmlAttr(locale)}"`,
    ...(routeKind === 'extension' ? ['data-route-kind="extension"'] : []),
    ...(routeKind === 'batch' ? ['data-route-kind="batch"'] : []),
    ...(platformId ? [`data-platform-id="${escapeHtmlAttr(platformId)}"`] : []),
    `data-landing-chunk-zh="${escapeHtmlAttr(landingChunks['zh-CN'])}"`,
    `data-landing-chunk-en="${escapeHtmlAttr(landingChunks.en)}"`,
    `data-landing-section-chunk="${escapeHtmlAttr(landingChunks.section)}"`,
    `data-extension-guide-chunk="${escapeHtmlAttr(landingChunks.extensionGuide)}"`,
    `data-batch-page-chunk="${escapeHtmlAttr(landingChunks.batchPage)}"`,
    ...(platformId
      ? [`data-landing-chunk="${escapeHtmlAttr(landingChunks[locale] || landingChunks['zh-CN'])}"`]
      : []),
    ...(routeKind === 'extension' && extensionSha256
      ? [`data-extension-sha256="${escapeHtmlAttr(extensionSha256)}"`]
      : []),
    ...(routeKind === 'extension' && extensionZipBytes > 0
      ? [`data-extension-zip-bytes="${escapeHtmlAttr(extensionZipBytes)}"`]
      : []),
  ].join(' ');

  let html = baseTemplate;
  html = html.replace(/<html\s+lang="[^"]*"/i, `<html lang="${escapeHtmlAttr(head.htmlLang)}"`);
  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlText(head.title)}</title>`);
  html = html.replace(
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="description" content="${escapeHtmlAttr(head.description)}">`,
  );
  html = html.replace(
    /<meta\s+name="keywords"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="keywords" content="${escapeHtmlAttr(head.keywords)}">`,
  );
  html = html.replace(
    /<link\s+rel="canonical"\s+href="[^"]*"\s*\/>(?:\s*<link\s+rel="alternate"\s+hreflang="[^"]*"\s+href="[^"]*"\s*\/>)*/i,
    `<link rel="canonical" href="${escapeHtmlAttr(head.canonical)}" />\n${alternatesHtml}`,
  );
  html = html.replace(
    /<meta\s+property="og:locale"\s+content="[^"]*"\s*\/>/i,
    `<meta property="og:locale" content="${escapeHtmlAttr(head.ogLocale)}" />`,
  );
  html = html.replace(
    /<meta\s+property="og:title"\s+content="[^"]*"\s*\/>/i,
    `<meta property="og:title" content="${escapeHtmlAttr(head.title)}" />`,
  );
  html = html.replace(
    /<meta\s+property="og:description"\s+content="[^"]*"\s*\/>/i,
    `<meta property="og:description" content="${escapeHtmlAttr(head.ogDescription)}" />`,
  );
  html = html.replace(
    /<meta\s+property="og:url"\s+content="[^"]*"\s*\/>/i,
    `<meta property="og:url" content="${escapeHtmlAttr(head.canonical)}" />`,
  );
  html = html.replace(
    /<meta\s+property="og:image:alt"\s+content="[^"]*"\s*\/>/i,
    `<meta property="og:image:alt" content="${escapeHtmlAttr(head.ogImageAlt)}" />`,
  );
  html = html.replace(
    /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/>/i,
    `<meta name="twitter:title" content="${escapeHtmlAttr(head.title)}" />`,
  );
  html = html.replace(
    /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/>/i,
    `<meta name="twitter:description" content="${escapeHtmlAttr(head.ogDescription)}" />`,
  );
  html = html.replace(
    /<meta\s+name="twitter:image:alt"\s+content="[^"]*"\s*\/>/i,
    `<meta name="twitter:image:alt" content="${escapeHtmlAttr(head.ogImageAlt)}" />`,
  );
  html = html.replace(
    /<script\s+type="application\/ld\+json">[\s\S]*?<\/script>/i,
    `<script type="application/ld+json">${serializeJsonLd(head.jsonLd)}</script>`,
  );
  html = html
    .replace('<div id="app"></div>', `<div ${appAttrs}>${markup}</div>${noScript}`)
    .replace(/(<meta charset="UTF-8"\s*\/>)/i, `$1\n    ${themeBootstrap}`);

  assert.ok(html.includes(themeBootstrap), `The early theme bootstrap must precede styles (${head.canonical})`);
  return html;
}

// Vue exposes its renderer at the same locked version as the client runtime.
// The temporary server bundle is never copied into the static release.
await build({
  root,
  build: {
    ssr: 'src/ssr/entry-server.ts',
    outDir: '.ssg',
    emptyOutDir: true,
    copyPublicDir: false,
    manifest: false,
    minify: false,
    rollupOptions: { output: { entryFileNames: 'entry-server.mjs' } },
  },
});

const { getAllSsgRoutes, renderPage } = await import(
  pathToFileURL(path.join(root, '.ssg/entry-server.mjs')).href,
);
const routes = getAllSsgRoutes();
assert.equal(routes.length, 42, `Expected 42 SSG routes (2 home + 2 batch + 2 extension + 18x2 platforms), got ${routes.length}`);

let homeBytes = 0;
for (const route of routes) {
  const { markup, head } = await renderPage({
    locale: route.locale,
    routeKind: route.kind,
    platformId: route.platformId,
    ...(route.kind === 'extension'
      ? { extensionSha256, extensionZipBytes }
      : {}),
  });
  if (route.kind === 'extension') {
    assert.ok(markup.includes('data-extension-guide-page="true"'), `Prerendered ${route.path} must render ExtensionGuidePage`);
    assert.ok(markup.includes('data-extension-guide-zip-link'), `Prerendered ${route.path} must expose ZIP download CTA`);
  } else if (route.kind === 'batch') {
    assert.ok(markup.includes('data-batch-parse-page="true"'), `Prerendered ${route.path} must render BatchParsePage`);
    assert.ok(markup.includes('data-batch-input'), `Prerendered ${route.path} must expose the editable batch textarea`);
    const expectedReadyText = route.locale === 'en' ? 'Preparing' : '正在准备';
    assert.ok(
      markup.includes(expectedReadyText),
      `Prerendered ${route.path} must honestly indicate it is not interactive yet`,
    );
  } else {
    assert.ok(markup.includes('data-initial-url'), `Prerendered ${route.path} must expose the editable URL input`);
    const expectedReadyText = route.locale === 'en' ? 'Preparing' : '正在准备';
    assert.ok(
      markup.includes(expectedReadyText),
      `Prerendered ${route.path} must honestly indicate it is not interactive yet`,
    );
  }
  assert.doesNotMatch(
    markup,
    /<!--teleport (?:start|end|anchor)/,
    `Prerendered ${route.path} must not emit body teleport anchors`,
  );

  const html = buildRenderedDocument(template, {
    locale: route.locale,
    routeKind: route.kind,
    platformId: route.platformId,
    markup,
    head,
  });
  if (route.locale === 'en') {
    const enAuditHtml = html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\sdata-reserve-zh="[^"]*"/g, '')
      .replace(/<option[^>]*value="zh-CN"[^>]*>中文<\/option>/g, '');
    assert.equal(
      /[\u4e00-\u9fff]/.test(enAuditHtml),
      false,
      `Prerendered English page ${route.path} leaked CJK characters: ${JSON.stringify(enAuditHtml.match(/[\u4e00-\u9fff]+/g))}`,
    );
  }

  const relOut = route.path === '/' ? 'index.html' : `${route.path.replace(/^\/|\/$/g, '')}/index.html`;
  const absOut = path.join(distDir, relOut);
  await mkdir(path.dirname(absOut), { recursive: true });
  await writeFile(absOut, html, 'utf8');
  if (route.path === '/') {
    homeBytes = Buffer.byteLength(html);
  }
}

console.log(
  `Prerendered ${routes.length} static SSG pages (ZH homepage: ${homeBytes} HTML bytes); no runtime server required.`,
);
