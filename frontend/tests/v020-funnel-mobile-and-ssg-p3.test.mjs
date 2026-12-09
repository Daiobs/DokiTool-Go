import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extractShareUrl } from "../src/utils/urlExtractor.ts";
import {
  buildBatchCanonicalUrl,
  buildBatchHreflangAlternates,
  buildBatchRoutePath,
  buildExtensionCanonicalUrl,
  buildExtensionHreflangAlternates,
  buildExtensionRoutePath,
  getAllSsgRoutes,
  parseAppRoute,
} from "../src/seo/routes.ts";
import {
  buildBatchHeadMeta,
  buildExtensionHeadMeta,
  buildPlatformFallbackHeadMeta,
} from "../src/seo/headMeta.ts";
import {
  getClientInitialState,
  isInAppBrowser,
  isMobileBrowser,
} from "../src/ssr/initialState.ts";
import { bootstrapHomeApp } from "../src/ssr/bootstrapHomeApp.ts";
import { useExtensionRuntime } from "../src/composables/useExtensionRuntime.ts";
import { triggerSubtitleBlobDownload } from "../src/core/media/subtitleController.ts";
import { EXTENSION_DECLARED_PERMISSIONS } from "../src/core/extensionPermissions.ts";
import { copyTextToClipboard } from "../src/utils/clipboard.ts";
import {
  EXPECTED_PERMISSIONS,
  FORBIDDEN_PERMISSIONS,
  createExtensionManifest,
} from "../scripts/build-extension.mjs";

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

test("42 SSG routes include /batch/, /en/batch/, /extension/, and /en/extension/ with valid metadata and zero CJK in EN", () => {
  const routes = getAllSsgRoutes();
  assert.equal(routes.length, 42);
  assert.deepEqual(parseAppRoute("/batch/"), {
    kind: "batch",
    locale: "zh-CN",
    platformId: null,
    path: "/batch/",
  });
  assert.deepEqual(parseAppRoute("/batch"), {
    kind: "batch",
    locale: "zh-CN",
    platformId: null,
    path: "/batch/",
  });
  assert.deepEqual(parseAppRoute("/en/batch/"), {
    kind: "batch",
    locale: "en",
    platformId: null,
    path: "/en/batch/",
  });
  assert.equal(buildBatchRoutePath("zh-CN"), "/batch/");
  assert.equal(buildBatchRoutePath("en"), "/en/batch/");
  assert.equal(buildBatchCanonicalUrl("en"), "https://snap.dokitool.com/en/batch/");
  assert.deepEqual(buildBatchHreflangAlternates(), [
    { hreflang: "zh-CN", href: "https://snap.dokitool.com/batch/" },
    { hreflang: "en", href: "https://snap.dokitool.com/en/batch/" },
    { hreflang: "x-default", href: "https://snap.dokitool.com/en/batch/" },
  ]);
  const zhBatch = buildBatchHeadMeta("zh-CN");
  const enBatch = buildBatchHeadMeta("en");
  assert.ok(zhBatch.title.includes("批量解析"));
  assert.ok(enBatch.title.includes("Batch"));
  assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(enBatch)), false, "EN batch head meta must have zero CJK");
  assert.equal(/\b2k\b/i.test(JSON.stringify(zhBatch) + JSON.stringify(enBatch)), false);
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

test("B-1: ExtensionGuidePage declared permissions stay in exact 1:1 SSOT parity with build-extension.mjs and manifest.json", async () => {
  const manifest = await createExtensionManifest({ devLoopback: false });
  const displayedNames = EXTENSION_DECLARED_PERMISSIONS.map((entry) => entry.name);

  assert.deepEqual(
    displayedNames,
    [...EXPECTED_PERMISSIONS],
    "Displayed extension permissions must exactly match EXPECTED_PERMISSIONS in build-extension.mjs",
  );
  assert.deepEqual(
    [...displayedNames].sort(),
    [...manifest.permissions].sort(),
    "Displayed extension permissions must exactly match shipped manifest.json permissions",
  );
  assert.equal(displayedNames.includes("tabs"), true, "Real tabs permission must be disclosed");
  assert.equal(displayedNames.includes("downloads.open"), false, "Nonexistent downloads.open must not be listed");
  for (const forbidden of FORBIDDEN_PERMISSIONS) {
    assert.equal(displayedNames.includes(forbidden), false, `Forbidden permission ${forbidden} must not appear`);
  }
  for (const entry of EXTENSION_DECLARED_PERMISSIONS) {
    assert.ok(entry.purposeZh.trim().length > 0, `${entry.name} requires Chinese purpose`);
    assert.ok(entry.purposeEn.trim().length > 0, `${entry.name} requires English purpose`);
    assert.equal(
      /[\u4e00-\u9fff]/.test(entry.purposeEn),
      false,
      `${entry.name} English purpose must not leak CJK`,
    );
  }

  const guideSrc = await readFile(
    new URL("../src/components/ExtensionGuidePage.vue", import.meta.url),
    "utf8",
  );
  assert.match(guideSrc, /EXTENSION_DECLARED_PERMISSIONS/);
  assert.equal(guideSrc.includes("downloads.open"), false);
});

test("B-2 & R20-07: public extension guide, SEO routes, llms.txt, and llms-full.txt stay honest and private-repo safe", async () => {
  const [guideSrc, modalSrc, routesSrc, headMetaSrc, llmsSrc, llmsFullSrc, footerSrc, indexHtml] = await Promise.all([
    readFile(new URL("../src/components/ExtensionGuidePage.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/components/ExtensionDownloadModal.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/seo/routes.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/seo/headMeta.ts", import.meta.url), "utf8"),
    readFile(new URL("../public/llms.txt", import.meta.url), "utf8"),
    readFile(new URL("../public/llms-full.txt", import.meta.url), "utf8"),
    readFile(new URL("../src/components/FooterSection.vue", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  const combined = `${guideSrc}\n${modalSrc}\n${routesSrc}\n${headMetaSrc}\n${llmsSrc}\n${llmsFullSrc}\n${footerSrc}\n${indexHtml}`;

  // R20-07 honesty boundary: never overclaim ZIP signing or standalone publisher auth from fixed ID.
  assert.equal(/\bsigned\s+zip\b/i.test(combined), false, "must NOT claim the ZIP itself is signed");
  assert.equal(/公钥锁定/.test(combined), false, "must NOT imply manifest key alone authenticates publisher");
  assert.match(guideSrc, /data-extension-trust-note/);
  assert.match(guideSrc, /\/helper\/extension-version\.json/);

  // B-2 private-repo compatibility: zero dead GitHub repo links or private-incompatible public verification promises.
  assert.equal(
    combined.includes("github.com/Daiobs/DokiTool-Go"),
    false,
    "public frontend surfaces must not embed Daiobs/DokiTool-Go links that 404 when repo turns private",
  );
  assert.equal(
    /GitHub Releases?/i.test(combined),
    false,
    "public frontend surfaces must not direct visitors to GitHub Releases",
  );
  assert.equal(
    /SLSA\s+v1/i.test(combined),
    false,
    "public frontend surfaces must not promise SLSA v1 public verification unavailable on GitHub Free Private",
  );
  assert.equal(
    /release-manifest\.json/i.test(combined),
    false,
    "public frontend surfaces must not direct external visitors to private release-manifest.json verification",
  );
});

test("B-3: copyTextToClipboard performs a single logical write with clean fallback and ExtensionGuidePage emits feedback-only events", async () => {
  // 1. Primary Clipboard API succeeds -> called exactly once, no textarea fallback touched.
  let writeCalls = 0;
  let lastWritten = "";
  let createElCalls = 0;
  const okPrimary = await copyTextToClipboard("chrome://extensions", {
    navigator: {
      clipboard: {
        writeText: async (text) => {
          writeCalls += 1;
          lastWritten = text;
        },
      },
    },
    document: {
      createElement: () => {
        createElCalls += 1;
        throw new Error("fallback should not be invoked when primary clipboard succeeds");
      },
    },
  });
  assert.equal(okPrimary, true);
  assert.equal(writeCalls, 1);
  assert.equal(lastWritten, "chrome://extensions");
  assert.equal(createElCalls, 0);

  // 2. Primary Clipboard API rejects (e.g. iOS Safari / non-secure context), textarea fallback succeeds -> still 1 writeText attempt and returns true.
  let fallbackWriteCalls = 0;
  let appended = false;
  let removed = false;
  let selected = false;
  let rangeArgs = null;
  let execCmd = "";
  const okFallback = await copyTextToClipboard("abc123", {
    navigator: {
      clipboard: {
        writeText: async () => {
          fallbackWriteCalls += 1;
          throw new Error("NotAllowedError");
        },
      },
    },
    document: {
      createElement: () => ({
        value: "",
        style: {},
        setAttribute() {},
        select() {
          selected = true;
        },
        setSelectionRange(start, end) {
          rangeArgs = [start, end];
        },
      }),
      body: {
        appendChild() {
          appended = true;
        },
        removeChild() {
          removed = true;
        },
      },
      execCommand(cmd) {
        execCmd = cmd;
        return true;
      },
    },
  });
  assert.equal(okFallback, true);
  assert.equal(fallbackWriteCalls, 1);
  assert.equal(appended, true);
  assert.equal(removed, true);
  assert.equal(selected, true);
  assert.deepEqual(rangeArgs, [0, 6]);
  assert.equal(execCmd, "copy");

  // 3. Both primary and fallback fail -> returns false cleanly and still removes textarea.
  let removedOnFail = false;
  const failRes = await copyTextToClipboard("abc123", {
    navigator: {
      clipboard: {
        writeText: async () => {
          throw new Error("denied");
        },
      },
    },
    document: {
      createElement: () => ({
        value: "",
        style: {},
        setAttribute() {},
        select() {},
      }),
      body: {
        appendChild() {},
        removeChild() {
          removedOnFail = true;
        },
      },
      execCommand: () => false,
    },
  });
  assert.equal(failRes, false);
  assert.equal(removedOnFail, true);
  assert.equal(await copyTextToClipboard("", {}), false);

  // 4. Component wiring contract: ExtensionGuidePage emits feedback-only boolean and App.vue never double-writes clipboard.
  const [guideSrc, appSrc] = await Promise.all([
    readFile(new URL("../src/components/ExtensionGuidePage.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/App.vue", import.meta.url), "utf8"),
  ]);
  assert.match(guideSrc, /copyTextToClipboard\(/);
  assert.match(guideSrc, /emit\("copy-feedback",\s*ok\)/);
  assert.equal(guideSrc.includes('"copy-text"'), false, "ExtensionGuidePage must not emit copy-text to avoid parent re-writes");
  assert.match(appSrc, /@copy-feedback="handleCopyFeedback"/);
  assert.equal(appSrc.includes('@copy-text="copyUrl"'), false, "App.vue must not wire ExtensionGuidePage copy events to copyUrl");
  const handlerMatch = appSrc.match(/const handleCopyFeedback = \(ok\) => \{[\s\S]*?\n\};/);
  assert.ok(handlerMatch, "App.vue must define handleCopyFeedback");
  assert.equal(
    /navigator\.clipboard|writeText|copyTextToClipboard|execCommand/.test(handlerMatch[0]),
    false,
    "handleCopyFeedback must only display toast feedback and never perform a second clipboard write",
  );
});
