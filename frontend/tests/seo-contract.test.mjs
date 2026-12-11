import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildSitemapXml } from '../scripts/generate-sitemap.mjs';
import { renderLlmsFullText } from '../scripts/generate-llms-full.mjs';
import { PLATFORM_LANDING_ZH } from '../src/seo/platformLandingContent.zh.ts';
import { PLATFORM_LANDING_EN } from '../src/seo/platformLandingContent.en.ts';
import { EXTENSION_DECLARED_PERMISSIONS } from '../src/core/extensionPermissions.ts';
import {
  buildCanonicalUrl,
  buildHreflangAlternates,
  buildRoutePath,
  getAllSsgRoutes,
  parseAppRoute,
} from '../src/seo/routes.ts';

const homepage = 'https://snap.dokitool.com/';
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const corePlatforms = JSON.parse(await readFile(new URL('../../backend/config/platforms.json', import.meta.url), 'utf8'));
const meta = [...html.matchAll(/<meta\s+(?:name|property)="([^"]+)"\s+content="([^"]*)"\s*\/?>/g)];
const metadata = new Map(meta.map(([, name, content]) => [name, content]));

test('canonical and social metadata identify the same real homepage and image', async () => {
  assert.deepEqual([...html.matchAll(/<link\s+rel="canonical"\s+href="([^"]+)"/g)].map(match => match[1]), [homepage]);
  assert.deepEqual(
    [...html.matchAll(/<link\s+rel="alternate"\s+hreflang="([^"]+)"\s+href="([^"]+)"/g)].map(m => [m[1], m[2]]),
    [
      ['zh-CN', 'https://snap.dokitool.com/'],
      ['en', 'https://snap.dokitool.com/en/'],
      ['x-default', 'https://snap.dokitool.com/en/'],
    ],
  );
  for (const name of ['og:type', 'og:locale', 'og:site_name', 'og:title', 'og:description', 'og:url', 'og:image', 'og:image:alt', 'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt']) {
    assert.equal(meta.filter(match => match[1] === name).length, 1, `${name} must appear once`);
    assert.ok(metadata.get(name)?.trim(), `${name} must not be empty`);
  }
  assert.equal(metadata.get('og:url'), homepage);
  assert.equal(metadata.get('og:type'), 'website');
  assert.equal(metadata.get('twitter:card'), 'summary_large_image');
  assert.equal(metadata.get('og:title'), html.match(/<title>(.*?)<\/title>/s)[1]);
  assert.equal(metadata.get('twitter:title'), metadata.get('og:title'));
  assert.equal(metadata.get('twitter:image'), metadata.get('og:image'));
  const imageUrl = new URL(metadata.get('og:image'));
  assert.equal(imageUrl.origin, new URL(homepage).origin);
  assert.equal(imageUrl.search + imageUrl.hash, '');
  const image = await sharp(fileURLToPath(new URL(`../public${imageUrl.pathname}`, import.meta.url))).metadata();
  assert.equal(image.format, 'png');
  assert.equal(image.width, Number(metadata.get('og:image:width')));
  assert.equal(image.height, Number(metadata.get('og:image:height')));
  assert.equal(image.width, 1200);
  assert.equal(image.height, 630);
});

test('structured data declares the application without invented reviews or search endpoints', () => {
  const blocks = [...html.matchAll(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  assert.equal(blocks.length, 1);
  const graph = JSON.parse(blocks[0][1]);
  assert.equal(graph['@context'], 'https://schema.org');
  assert.deepEqual(graph['@graph'].map(item => item['@type']).sort(), ['WebApplication', 'WebSite']);
  const website = graph['@graph'].find(item => item['@type'] === 'WebSite');
  const app = graph['@graph'].find(item => item['@type'] === 'WebApplication');
  for (const item of graph['@graph']) {
    assert.equal(item.url, homepage);
    assert.equal(item.name, 'DokiTool');
    assert.equal(item.inLanguage, 'zh-CN');
    assert.ok(item.description.length > 10);
    for (const inventedField of ['aggregateRating', 'review', 'potentialAction']) assert.equal(item[inventedField], undefined);
  }
  assert.equal(app.isPartOf['@id'], website['@id']);
  assert.equal(app.applicationCategory, 'MultimediaApplication');
  assert.equal(app.isAccessibleForFree, true);
  assert.ok(corePlatforms.length >= 16, 'expected at least 16 core platforms in backend/config/platforms.json');
  for (const platform of corePlatforms) {
    const name = platform.name;
    assert.ok(metadata.get('description')?.includes(name), `meta description must include core platform ${name}`);
    assert.ok(metadata.get('keywords')?.includes(name), `meta keywords must include core platform ${name}`);
    assert.ok(app.description.includes(name), `WebApplication description must include core platform ${name}`);
  }
  assert.ok(!metadata.get('description')?.includes('Dailymotion'));
  assert.ok(!metadata.get('keywords')?.includes('Dailymotion'));
  assert.ok(!app.description.includes('Dailymotion'));
});

test('crawler files expose all 42 multilingual canonical routes with hreflang and keep APIs/monitor out of the crawl plan', async () => {
  const robots = await readFile(new URL('../public/robots.txt', import.meta.url), 'utf8');
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.match(robots, /^Disallow: \/api\/$/m);
  assert.match(robots, /^Disallow: \/monitor$/m);
  assert.match(robots, /^Sitemap: https:\/\/snap\.dokitool\.com\/sitemap\.xml$/m);
  assert.doesNotMatch(robots, /^Disallow:\s*\/$/m);
  const sitemap = await readFile(new URL('../public/sitemap.xml', import.meta.url), 'utf8');
  assert.match(sitemap, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9" xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml">/);
  const expectedSitemap = buildSitemapXml(corePlatforms.map(p => p.id));
  assert.equal(sitemap, expectedSitemap, 'sitemap.xml must stay byte-identical to backend/config/platforms.json SSOT');
  const locs = [...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]);
  assert.equal(locs.length, (corePlatforms.length + 3) * 2);
  assert.ok(locs.includes(homepage));
  assert.ok(locs.includes('https://snap.dokitool.com/en/'));
  assert.ok(locs.includes('https://snap.dokitool.com/batch/'));
  assert.ok(locs.includes('https://snap.dokitool.com/en/batch/'));
  assert.ok(locs.includes('https://snap.dokitool.com/extension/'));
  assert.ok(locs.includes('https://snap.dokitool.com/en/extension/'));
  for (const p of corePlatforms) {
    assert.ok(locs.includes(`https://snap.dokitool.com/${p.id}/`), `missing ZH sitemap URL for ${p.id}`);
    assert.ok(locs.includes(`https://snap.dokitool.com/en/${p.id}/`), `missing EN sitemap URL for ${p.id}`);
  }
  assert.doesNotMatch(sitemap, /<lastmod>|<changefreq>|<priority>/);
});

test('16-platform ZH/EN landing content is factual, non-doorway, zero-2K, zero-CJK in EN, and routes round-trip cleanly', () => {
  const CJK_RE = /[\u4e00-\u9fff]/;
  const BANNED_2K_RE = /\b2k\b/i;
  const BANNED_TERMS_RE = /Tampermonkey|GM_xmlhttpRequest|Dailymotion|双语字幕提取/i;

  assert.equal(BANNED_2K_RE.test(html), false, 'index.html SEO metadata must not mix 2K into marketing copy');

  const zhTitles = new Set();
  const zhDescs = new Set();
  const zhH1s = new Set();
  const enTitles = new Set();
  const enDescs = new Set();
  const enH1s = new Set();

  for (const p of corePlatforms) {
    const zh = PLATFORM_LANDING_ZH[p.id];
    const en = PLATFORM_LANDING_EN[p.id];
    assert.ok(zh, `Missing ZH landing content for ${p.id}`);
    assert.ok(en, `Missing EN landing content for ${p.id}`);

    assert.equal(zh.id, p.id);
    assert.equal(en.id, p.id);
    assert.equal(zh.locale, 'zh-CN');
    assert.equal(en.locale, 'en');
    assert.ok(zh.highlights.length >= 3 && en.highlights.length >= 3);
    assert.ok(zh.steps.length >= 3 && en.steps.length >= 3);
    assert.ok(zh.faqs.length >= 4 && en.faqs.length >= 4);

    // Anti-doorway uniqueness invariants
    assert.equal(zhTitles.has(zh.title), false, `Duplicate ZH title on ${p.id}`);
    assert.equal(zhDescs.has(zh.metaDescription), false, `Duplicate ZH metaDescription on ${p.id}`);
    assert.equal(zhH1s.has(zh.heroH1), false, `Duplicate ZH heroH1 on ${p.id}`);
    assert.equal(enTitles.has(en.title), false, `Duplicate EN title on ${p.id}`);
    assert.equal(enDescs.has(en.metaDescription), false, `Duplicate EN metaDescription on ${p.id}`);
    assert.equal(enH1s.has(en.heroH1), false, `Duplicate EN heroH1 on ${p.id}`);
    zhTitles.add(zh.title);
    zhDescs.add(zh.metaDescription);
    zhH1s.add(zh.heroH1);
    enTitles.add(en.title);
    enDescs.add(en.metaDescription);
    enH1s.add(en.heroH1);

    const zhSerialized = JSON.stringify(zh);
    const enSerialized = JSON.stringify(en);
    assert.equal(BANNED_2K_RE.test(zhSerialized), false, `ZH landing content for ${p.id} must not mention 2K`);
    assert.equal(BANNED_2K_RE.test(enSerialized), false, `EN landing content for ${p.id} must not mention 2K`);
    assert.equal(BANNED_TERMS_RE.test(zhSerialized), false, `ZH landing content for ${p.id} hit retired term`);
    assert.equal(BANNED_TERMS_RE.test(enSerialized), false, `EN landing content for ${p.id} hit retired term`);
    assert.equal(CJK_RE.test(enSerialized), false, `EN landing content for ${p.id} leaked CJK`);
  }

  // Flagship pillar checks
  assert.ok(PLATFORM_LANDING_ZH.douyin.heroH1.includes('4K'));
  assert.equal(PLATFORM_LANDING_ZH.douyin.deliveryMode, 'pure-web');
  assert.ok(PLATFORM_LANDING_EN.douyin.heroH1.includes('4K'));
  assert.equal(PLATFORM_LANDING_EN.douyin.deliveryMode, 'pure-web');
  assert.ok(PLATFORM_LANDING_ZH.youtube.heroH1.includes('4K60'));
  assert.equal(PLATFORM_LANDING_ZH.youtube.deliveryMode, 'extension-required');
  assert.ok(PLATFORM_LANDING_EN.youtube.heroH1.includes('4K60'));
  assert.equal(PLATFORM_LANDING_EN.youtube.deliveryMode, 'extension-required');

  // Route parsing & canonical hreflang symmetry
  assert.deepEqual(parseAppRoute('/'), { kind: 'home', locale: 'zh-CN', platformId: null, path: '/' });
  assert.deepEqual(parseAppRoute('/en/'), { kind: 'home', locale: 'en', platformId: null, path: '/en/' });
  assert.deepEqual(parseAppRoute('/en'), { kind: 'home', locale: 'en', platformId: null, path: '/en/' });
  assert.deepEqual(parseAppRoute('/douyin/'), { kind: 'platform', locale: 'zh-CN', platformId: 'douyin', path: '/douyin/' });
  assert.deepEqual(parseAppRoute('/en/youtube/'), { kind: 'platform', locale: 'en', platformId: 'youtube', path: '/en/youtube/' });
  assert.equal(buildRoutePath('zh-CN', 'douyin'), '/douyin/');
  assert.equal(buildRoutePath('en', 'youtube'), '/en/youtube/');
  assert.equal(buildCanonicalUrl('en', 'youtube'), 'https://snap.dokitool.com/en/youtube/');
  assert.deepEqual(buildHreflangAlternates('douyin'), [
    { hreflang: 'zh-CN', href: 'https://snap.dokitool.com/douyin/' },
    { hreflang: 'en', href: 'https://snap.dokitool.com/en/douyin/' },
    { hreflang: 'x-default', href: 'https://snap.dokitool.com/en/douyin/' },
  ]);
});

test('Caddy routes crawler, llms.txt, llms-full.txt, and share files directly before the final static fallback without SPA soft-404 try_files or public /openapi.json', async () => {
  const caddy = await readFile(new URL('../../ops/examples/snap.caddy', import.meta.url), 'utf8');
  assert.doesNotMatch(
    caddy,
    /try_files\s+\{path\}\s+\/index\.html/,
    'snap.caddy must not contain SPA soft-404 fallback `try_files {path} /index.html`',
  );
  assert.equal(
    caddy.includes('/openapi.json'),
    false,
    'snap.caddy must NOT mount /openapi.json on public static routes',
  );
  const fallbackMatch = /\n[ \t]*handle\s*\{\s*\n[ \t]*root \* \/srv\/dokitool\/current\/frontend\/dist/.exec(caddy);
  assert.ok(fallbackMatch, 'snap.caddy must contain the final static fallback `handle {` block');
  for (const [path, contentType] of [
    ['/robots.txt', 'text/plain; charset=utf-8'],
    ['/sitemap.xml', 'application/xml; charset=utf-8'],
    ['/llms.txt', 'text/plain; charset=utf-8'],
    ['/llms-full.txt', 'text/plain; charset=utf-8'],
    ['/social/dokitool-share-v1.png', 'image/png'],
  ]) {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blocks = [...caddy.matchAll(new RegExp(`handle ${escaped} \\{([^{}]+)\\}`, 'g'))];
    assert.equal(blocks.length, 1, `${path} needs one exact, non-wildcard handle`);
    assert.match(blocks[0][1], /root \* \/srv\/dokitool\/current\/frontend\/dist/);
    assert.match(blocks[0][1], /\bfile_server\b/);
    assert.ok(blocks[0][1].includes(`header Content-Type "${contentType}"`));
    assert.match(blocks[0][1], /header Cache-Control "no-cache"/);
    assert.doesNotMatch(blocks[0][1], /try_files|rewrite|pass_thru|index\.html/);
    assert.ok(
      blocks[0].index < fallbackMatch.index,
      `${path} must appear before the final static fallback handle {`,
    );
  }
});

test('public/llms.txt exists, links to /llms-full.txt, tightens hosted non-free-API notice, and covers SSOT core platforms and agent CLI/MCP commands', async () => {
  const llms = await readFile(new URL('../public/llms.txt', import.meta.url), 'utf8');
  assert.ok(llms.includes('DokiTool'), 'public/llms.txt must mention DokiTool');
  assert.ok(
    llms.includes('https://snap.dokitool.com/llms-full.txt'),
    'public/llms.txt must link to https://snap.dokitool.com/llms-full.txt',
  );
  assert.match(
    llms,
    /not\*\* a free keyless public REST API|strict per-IP anonymous rate limits/i,
    'public/llms.txt must clearly declare hosted non-free-API / strict rate-limit boundary',
  );
  assert.equal(
    /https:\/\/snap\.dokitool\.com\/api\//i.test(llms),
    false,
    'public/llms.txt must not print runnable https://snap.dokitool.com/api/ endpoints',
  );
  assert.ok(
    llms.includes('https://snap.example.com/api/parse'),
    'public/llms.txt API examples must use placeholder origin https://snap.example.com',
  );
  for (const platform of corePlatforms) {
    const escapedId = platform.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedName = platform.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pat = new RegExp(`\\b${escapedId}\\b|${escapedName}`, 'i');
    assert.match(llms, pat, `public/llms.txt must mention core platform ${platform.id} (${platform.name})`);
  }
  assert.match(
    llms,
    /no[- ]?cookie|cookie[- ]?free|zero\s+(?:user\s+)?cookies?|无\s*cookie|不(?:需要|收集|携带).*cookie/i,
    'public/llms.txt must describe the no-cookie architecture',
  );
  for (const needle of ['`inspect`', '`triage`', 'dokitool-agent', '2024-11-05']) {
    assert.ok(llms.includes(needle), `public/llms.txt must document ${needle}`);
  }
});

test('public/llms-full.txt stays deterministically byte-identical to SSOT generator and enforces security & honesty boundaries', async () => {
  const [tracked, rendered1, rendered2, productVersionRaw, releaseMetaRaw, unifiedSchemaRaw] = await Promise.all([
    readFile(new URL('../public/llms-full.txt', import.meta.url), 'utf8'),
    renderLlmsFullText(),
    renderLlmsFullText(),
    readFile(new URL('../../VERSION', import.meta.url), 'utf8'),
    readFile(new URL('../src/core/extensionReleaseMeta.json', import.meta.url), 'utf8'),
    readFile(new URL('../../docs/schema/unified-v1/unified-v1.schema.json', import.meta.url), 'utf8'),
  ]);
  assert.equal(rendered1, rendered2, 'generate-llms-full.mjs must be 100% deterministic (zero timestamps)');
  assert.equal(
    tracked,
    rendered1,
    'frontend/public/llms-full.txt drifted from SSOT sources; run `node frontend/scripts/generate-llms-full.mjs`',
  );

  const byteLen = Buffer.byteLength(tracked, 'utf8');
  assert.ok(
    byteLen >= 20_000 && byteLen <= 80_000,
    `public/llms-full.txt expected rich factual reference size (20-80 KB), got ${byteLen} bytes`,
  );

  // SSOT coverage: product version, extension version/ID/permissions, all 42 routes, all 18 platforms, all 19 unified-v1 error codes
  const productVersion = productVersionRaw.trim();
  assert.match(productVersion, /^\d+\.\d+\.\d+$/, `root VERSION must be semver: ${productVersion}`);
  assert.ok(tracked.includes(`DokiTool \`v${productVersion}\``), 'llms-full.txt must include exact product version from VERSION');
  const releaseMeta = JSON.parse(releaseMetaRaw);
  assert.ok(tracked.includes(`\`v${releaseMeta.version}\``), 'llms-full.txt must include exact extension version');
  assert.ok(tracked.includes(`\`${releaseMeta.extensionId}\``), 'llms-full.txt must include fixed Extension ID');
  for (const perm of EXTENSION_DECLARED_PERMISSIONS) {
    assert.ok(tracked.includes(`\`${perm.name}\``), `llms-full.txt must document extension permission ${perm.name}`);
  }
  for (const route of getAllSsgRoutes()) {
    assert.ok(
      tracked.includes(`https://snap.dokitool.com${route.path}`),
      `llms-full.txt must document canonical route ${route.path}`,
    );
  }
  const errorCodes = JSON.parse(unifiedSchemaRaw).$defs.APIError.properties.code.enum;
  assert.equal(errorCodes.length, 19, 'unified-v1 frozen APIError.code enum must remain 19 values');
  for (const code of errorCodes) {
    assert.ok(tracked.includes(`\`${code}\``), `llms-full.txt must document unified-v1 error code ${code}`);
  }

  // Hosted safety & anti-abuse framing
  assert.ok(tracked.includes('Not a Free Keyless Public REST API'), 'llms-full.txt must explicitly disclaim free keyless REST API');
  assert.ok(tracked.includes('https://snap.example.com/api/parse'), 'llms-full.txt API examples must use placeholder https://snap.example.com');
  assert.ok(tracked.includes('Authorization: Bearer <DOKITOOL_API_TOKEN>'), 'llms-full.txt must demonstrate env-only Bearer placeholder');
  assert.equal(
    /https:\/\/snap\.dokitool\.com\/api\//i.test(tracked),
    false,
    'llms-full.txt must NEVER print runnable https://snap.dokitool.com/api/ examples',
  );
  assert.equal(/\b2k\b/i.test(tracked), false, 'llms-full.txt must not claim 2K');
  assert.equal(
    /Tampermonkey|GM_xmlhttpRequest|Dailymotion|双语字幕提取|\bdaiobs\b/i.test(tracked),
    false,
    'llms-full.txt must contain zero retired terms or GitHub owner leaks',
  );
  // Private-repo convergence: zero outdated open-source self-hosted / public agent distribution promises
  for (const [label, text] of [['llms.txt', await readFile(new URL('../public/llms.txt', import.meta.url), 'utf8')], ['llms-full.txt', tracked]]) {
    assert.equal(
      /self-hosted DokiTool Go instance|PEP 517 installable package|distributed alongside the DokiTool project package|distributed inside `tools\/dokitool-agent/i.test(text),
      false,
      `${label} must not advertise outdated open-source self-hosted or public dokitool-agent package distribution`,
    );
    assert.match(text, /\/api\/feedback/, `${label} must document in-app feedback endpoint and 30-day retention`);
    assert.match(text, /\/api\/monitor\/feedback/, `${label} must document Owner read-only feedback monitor endpoint`);
  }
});

test('public/llms.txt Chrome extension version matches extensionReleaseMeta.json SSOT', async () => {
  const [llms, releaseMetaRaw] = await Promise.all([
    readFile(new URL('../public/llms.txt', import.meta.url), 'utf8'),
    readFile(new URL('../src/core/extensionReleaseMeta.json', import.meta.url), 'utf8'),
  ]);
  const releaseMeta = JSON.parse(releaseMetaRaw);
  assert.equal(
    typeof releaseMeta.version,
    'string',
    'extensionReleaseMeta.json must declare a string version',
  );
  assert.match(
    releaseMeta.version,
    /^\d+\.\d+\.\d+$/,
    `extensionReleaseMeta.json version must be semver: ${releaseMeta.version}`,
  );
  const expectedVersionTag = `v${releaseMeta.version}`;
  assert.ok(
    llms.includes(expectedVersionTag),
    `public/llms.txt must contain exact extension version ${expectedVersionTag} from src/core/extensionReleaseMeta.json`,
  );
  const extLine = llms
    .split('\n')
    .find((line) => /^-\s+chrome\s+mv3\s+extension\b/i.test(line));
  assert.ok(extLine, 'public/llms.txt must contain the Chrome MV3 Extension line');
  assert.ok(
    extLine.includes(`\`${expectedVersionTag}\``),
    `public/llms.txt Chrome MV3 Extension line must reference \`${expectedVersionTag}\`, got: ${extLine}`,
  );
});

test('public favicon.ico exists with a valid ICO header and non-empty icon directory', async () => {
  const ico = await readFile(new URL('../public/favicon.ico', import.meta.url));
  assert.ok(ico.byteLength >= 70, 'favicon.ico must contain header, directory entry, and image payload');
  assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved field must be 0');
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type field must be 1');
  assert.ok(ico.readUInt16LE(4) >= 1, 'ICO must declare at least one icon image');
});
