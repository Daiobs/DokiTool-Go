import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extractShareUrl } from "../src/utils/urlExtractor.ts";
import {
  buildExtensionCanonicalUrl,
  buildExtensionHeadMeta,
  buildExtensionHreflangAlternates,
  buildExtensionRoutePath,
  buildPlatformFallbackHeadMeta,
  getAllSsgRoutes,
  parseAppRoute,
} from "../src/seo/routes.ts";
import {
  getClientInitialState,
  isInAppBrowser,
  isMobileBrowser,
} from "../src/ssr/initialState.ts";
import { bootstrapHomeApp } from "../src/ssr/bootstrapHomeApp.ts";
import { useExtensionRuntime } from "../src/composables/useExtensionRuntime.ts";
import { triggerSubtitleBlobDownload } from "../src/core/media/subtitleController.ts";

test("extractShareUrl cleans emojis, zero-width chars, scheme-less short links, trailing punctuation, and multi-URL snippets", () => {
  // Adjacent Emoji & CJK
  assert.equal(
    extractShareUrl("小红书好物分享 https://xhslink.com/a/abc123🔥快来围观"),
    "https://xhslink.com/a/abc123",
  );
  // Zero-width characters embedded inside Douyin share text
  assert.equal(
    extractShareUrl("8.43 复制打开抖音\u200B https://v.douyin.com/iRNBho6u/\uFEFF 看看视频"),
    "https://v.douyin.com/iRNBho6u/",
  );
  // Scheme-less short links
  assert.equal(
    extractShareUrl("复制这段打开抖音 v.douyin.com/AbCd1234/ 直接看4K"),
    "https://v.douyin.com/AbCd1234/",
  );
  assert.equal(
    extractShareUrl("看这个笔记 xhslink.com/a/xyz987!"),
    "https://xhslink.com/a/xyz987",
  );
  assert.equal(
    extractShareUrl("B站视频 b23.tv/BV1xx411c7mD)"),
    "https://b23.tv/BV1xx411c7mD",
  );
  // Trailing ASCII closing punctuation while keeping balanced parens
  assert.equal(
    extractShareUrl("Check (https://youtu.be/dQw4w9WgXcQ?t=10)."),
    "https://youtu.be/dQw4w9WgXcQ?t=10",
  );
  assert.equal(
    extractShareUrl("https://example.com/wiki/Video_(format)!!"),
    "https://example.com/wiki/Video_(format)",
  );
  // Multi-URL chat snippet prefers recognized platform URL over unrelated first URL
  assert.equal(
    extractShareUrl(
      "My blog https://example.org/post and the actual clip https://www.douyin.com/video/7123456789012345678?foo=1#frag",
    ),
    "https://www.douyin.com/video/7123456789012345678?foo=1",
  );
});

test("P3 #2: buildPlatformFallbackHeadMeta preserves platform canonical, hreflang, and title during degraded navigation", () => {
  const zhMeta = buildPlatformFallbackHeadMeta("zh-CN", "douyin");
  assert.equal(zhMeta.canonical, "https://snap.dokitool.com/douyin/");
  assert.equal(zhMeta.htmlLang, "zh-CN");
  assert.ok(zhMeta.title.includes("抖音"));
  assert.deepEqual(zhMeta.alternates, [
    { hreflang: "zh-CN", href: "https://snap.dokitool.com/douyin/" },
    { hreflang: "en", href: "https://snap.dokitool.com/en/douyin/" },
    { hreflang: "x-default", href: "https://snap.dokitool.com/en/douyin/" },
  ]);

  const enMeta = buildPlatformFallbackHeadMeta("en", "youtube");
  assert.equal(enMeta.canonical, "https://snap.dokitool.com/en/youtube/");
  assert.equal(enMeta.htmlLang, "en");
  assert.ok(enMeta.title.includes("YouTube"));
  assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(enMeta)), false, "EN fallback head meta must not leak CJK");
});

test("36 SSG routes include /extension/ and /en/extension/ with valid metadata and zero CJK in EN", () => {
  const routes = getAllSsgRoutes();
  assert.equal(routes.length, 36);
  assert.deepEqual(parseAppRoute("/extension/"), {
    kind: "extension",
    locale: "zh-CN",
    platformId: null,
    path: "/extension/",
  });
  assert.deepEqual(parseAppRoute("/extension"), {
    kind: "extension",
    locale: "zh-CN",
    platformId: null,
    path: "/extension/",
  });
  assert.deepEqual(parseAppRoute("/en/extension/"), {
    kind: "extension",
    locale: "en",
    platformId: null,
    path: "/en/extension/",
  });
  assert.equal(buildExtensionRoutePath("zh-CN"), "/extension/");
  assert.equal(buildExtensionRoutePath("en"), "/en/extension/");
  assert.equal(buildExtensionCanonicalUrl("en"), "https://snap.dokitool.com/en/extension/");
  assert.deepEqual(buildExtensionHreflangAlternates(), [
    { hreflang: "zh-CN", href: "https://snap.dokitool.com/extension/" },
    { hreflang: "en", href: "https://snap.dokitool.com/en/extension/" },
    { hreflang: "x-default", href: "https://snap.dokitool.com/en/extension/" },
  ]);

  const zhExt = buildExtensionHeadMeta("zh-CN");
  const enExt = buildExtensionHeadMeta("en");
  assert.ok(zhExt.title.includes("Chrome MV3"));
  assert.ok(enExt.title.includes("Chrome MV3"));
  assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(enExt)), false, "EN extension head meta must have zero CJK");
  assert.equal(/\b2k\b/i.test(JSON.stringify(zhExt) + JSON.stringify(enExt)), false);
});

test("P3 #1: getClientInitialState reads per-locale landing chunk hints and extension metadata, and bootstrapHomeApp handles extension fail-open", async () => {
  const homeRoot = {
    dataset: {
      prerendered: "true",
      locale: "zh-CN",
      landingChunkZh: "/assets/platformLandingContent.zh-AAA.js",
      landingChunkEn: "/assets/platformLandingContent.en-BBB.js",
      landingSectionChunk: "/assets/PlatformLandingSection-CCC.js",
      extensionGuideChunk: "/assets/ExtensionGuidePage-DDD.js",
    },
    querySelector: () => ({ value: "" }),
  };
  const parsed = getClientInitialState(homeRoot);
  assert.deepEqual(parsed.platformLandingChunks, {
    "zh-CN": "/assets/platformLandingContent.zh-AAA.js",
    en: "/assets/platformLandingContent.en-BBB.js",
  });
  assert.equal(parsed.platformLandingSectionChunk, "/assets/PlatformLandingSection-CCC.js");
  assert.equal(parsed.extensionGuideChunk, "/assets/ExtensionGuidePage-DDD.js");

  const extRoot = {
    dataset: {
      prerendered: "true",
      locale: "en",
      routeKind: "extension",
      extensionSha256: "a".repeat(64),
      extensionZipBytes: "245760",
    },
    querySelector: () => null,
  };
  const mounted = [];
  const res = await bootstrapHomeApp(extRoot, {
    loadPlatformLanding: async () => {
      throw new Error("should not be called");
    },
    loadPlatformLandingSection: async () => {
      throw new Error("should not be called");
    },
    loadExtensionGuide: async () => {
      throw new Error("404 chunk not found");
    },
    mountApp: (state) => mounted.push(state),
  });
  assert.equal(res.mounted, true);
  assert.equal(res.degraded, true);
  assert.equal(mounted[0].routeKind, "extension");
  assert.equal(mounted[0].prerendered, false);
  assert.equal(mounted[0].extensionGuideLoadFailed, true);
  assert.equal(mounted[0].extensionSha256, "a".repeat(64));
  assert.equal(mounted[0].extensionZipBytes, 245760);
});

test("expanded in-app WebView and mobile browser detection catches major domestic/global WebViews without false positives", () => {
  for (const [label, ua] of [
    ["Xiaohongshu", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 xhsdiscover/8.40.0"],
    ["Kuaishou", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile Safari/537.36 Kwai/12.1.10"],
    ["Bilibili", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 BiliApp/77500100"],
    ["Alipay", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AlipayClient/10.6.0"],
    ["DingTalk", "Mozilla/5.0 (Linux; Android 14) DingTalk/7.5.0"],
    ["Baidu", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) baiduboxapp/13.50.0"],
    ["Instagram", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Instagram 340.0.0"],
    ["Facebook", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) FBAN/FBIOS;FBAV/470.0"],
    ["TikTok", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) TikTok 35.1.0"],
  ]) {
    assert.equal(isInAppBrowser(ua), true, `${label} should be detected as in-app WebView`);
  }

  assert.equal(isMobileBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148 Safari/604.1", 5, false), true);
  assert.equal(isMobileBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", 5, false), true);
  assert.equal(isMobileBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0.0.0 Safari/537.36", 0, false), false);
});

test("useExtensionRuntime exposes latestExtensionSha256 and syncs valid 64-hex sha256 from extension-version.json", async () => {
  const prevWin = globalThis.window;
  globalThis.window = { location: { origin: "https://snap.dokitool.com" } };
  try {
    const sha = "0123456789abcdef".repeat(4);
    const rt = useExtensionRuntime({
      fetchImpl: async () => ({
        ok: true,
        url: "https://snap.dokitool.com/helper/extension-version.json",
        json: async () => ({
          version: "9.9.9",
          download_url: "/helper/dokitool-chrome-extension.zip",
          sha256: sha.toUpperCase(),
        }),
      }),
    });
    assert.equal(rt.latestExtensionSha256.value, "");
    await rt.refreshLatestExtensionVersion({ force: true });
    assert.equal(rt.latestExtensionVersion.value, "9.9.9");
    assert.equal(rt.latestExtensionSha256.value, sha);
    rt.dispose();
  } finally {
    globalThis.window = prevWin;
  }
});

test("triggerSubtitleBlobDownload uses 45s default revoke delay to protect iOS Safari download handoff", () => {
  let scheduledDelay = 0;
  const ok = triggerSubtitleBlobDownload("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHi\n", "test.vtt", "text/vtt", {
    BlobCtor: Blob,
    urlApi: { createObjectURL: () => "blob:test", revokeObjectURL: () => {} },
    doc: {
      body: { appendChild() {} },
      createElement: () => ({ style: {}, click() {}, remove() {} }),
    },
    scheduleRevoke: (_fn, delayMs) => {
      scheduledDelay = delayMs;
    },
  });
  assert.equal(ok, true);
  assert.equal(scheduledDelay, 45_000);
});

test("ExtensionGuidePage and platformLandingLoader enforce P3 #1 negative-cache bypass and EN zero-CJK copy", async () => {
  const loaderSrc = await readFile(
    new URL("../src/seo/platformLandingLoader.ts", import.meta.url),
    "utf8",
  );
  assert.match(loaderSrc, /zhBareImportFailed\s*=\s*true/);
  assert.match(loaderSrc, /enBareImportFailed\s*=\s*true/);
  assert.match(loaderSrc, /shouldBypassNegativeCache/);
});

test("R20-07: extension guide, SEO routes, and llms.txt accurately distinguish download integrity from signed release-manifest provenance", async () => {
  const [guideSrc, routesSrc, llmsSrc] = await Promise.all([
    readFile(new URL("../src/components/ExtensionGuidePage.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/seo/routes.ts", import.meta.url), "utf8"),
    readFile(new URL("../public/llms.txt", import.meta.url), "utf8"),
  ]);
  const combined = `${guideSrc}\n${routesSrc}\n${llmsSrc}`;
  assert.equal(/\bsigned\s+zip\b/i.test(combined), false, "must NOT claim the ZIP itself is signed");
  assert.equal(/公钥锁定/.test(combined), false, "must NOT imply manifest key alone authenticates publisher");
  assert.match(guideSrc, /release-manifest\.json/);
  assert.match(guideSrc, /SLSA v1/);
  assert.match(guideSrc, /data-extension-trust-note/);
  assert.match(routesSrc, /release-manifest\.json/);
  assert.match(llmsSrc, /release-manifest\.json/);
});
