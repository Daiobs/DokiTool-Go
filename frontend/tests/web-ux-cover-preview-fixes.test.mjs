import test from "node:test";
import assert from "node:assert/strict";
import { createRenderer, createSSRApp, h, nextTick, reactive, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { analyzeBatchMedia } from "../src/core/batchMediaHelpers.ts";
import {
  buildPlayerQualityTagText,
  resolveCompactPreviewQualityLabel,
} from "../src/components/result/resultPresentation.ts";
import {
  WEB_QUALITY_PREFERENCE_STORAGE_KEY,
  normalizeWebQualityPreference,
  readWebQualityPreference,
  selectWebPreferredQualityOption,
  writeWebQualityPreference,
} from "../src/components/result/webQualityPreference.ts";
import {
  DEFAULT_COVER_FETCH_TIMEOUT_MS,
  buildCoverFilename,
  classifyWebCoverDelivery,
  downloadWebCoverAsset,
  inferCoverImageExtension,
} from "../src/composables/download/coverDownload.ts";
import {
  buildZipBatchKey,
  createPublicDownloadActions,
} from "../src/composables/download/archive.ts";
import { t as resultT } from "../src/components/result/resultI18n.ts";
import { createSnapshotHelpers } from "../src/composables/download/helpers.ts";
import { useVideoSelection } from "../src/composables/useVideoSelection.ts";
import { loadSfc } from "./helpers/loadSfc.mjs";

const PROD_ORIGIN = "https://snap.dokitool.com";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    clear() {
      map.clear();
    },
  };
}

function createVNodeRenderer() {
  const teleportTarget = { type: "body", props: {}, children: [], parent: null };
  const { render } = createRenderer({
    patchProp(el, key, _prev, next) {
      if (next === null || next === undefined) delete el.props[key];
      else el.props[key] = next;
    },
    insert(child, parent, anchor) {
      if (!parent) return;
      child.parent = parent;
      const idx = anchor ? parent.children.indexOf(anchor) : -1;
      if (idx >= 0) parent.children.splice(idx, 0, child);
      else parent.children.push(child);
    },
    remove(child) {
      const p = child.parent;
      if (!p) return;
      const idx = p.children.indexOf(child);
      if (idx >= 0) p.children.splice(idx, 1);
      child.parent = null;
    },
    createElement(type) {
      return { type, props: {}, children: [], parent: null };
    },
    createText(text) {
      return { type: "#text", text, props: {}, children: [], parent: null };
    },
    createComment(text) {
      return { type: "#comment", text, props: {}, children: [], parent: null };
    },
    setText(node, text) {
      node.text = text;
    },
    setElementText(el, text) {
      el.children = text
        ? [{ type: "#text", text, props: {}, children: [], parent: el }]
        : [];
    },
    parentNode(node) {
      return node.parent;
    },
    nextSibling(node) {
      const p = node.parent;
      if (!p) return null;
      const idx = p.children.indexOf(node);
      return idx >= 0 ? (p.children[idx + 1] ?? null) : null;
    },
    querySelector() {
      return teleportTarget;
    },
  });
  return { render };
}

function findAll(node, pred, acc = []) {
  if (!node) return acc;
  if (pred(node)) acc.push(node);
  for (const child of node.children || []) findAll(child, pred, acc);
  return acc;
}

function textOf(node) {
  if (!node) return "";
  if (node.type === "#text") return node.text || "";
  return (node.children || []).map(textOf).join("");
}

function hasClass(node, cls) {
  const raw = node?.props?.class;
  if (!raw) return false;
  return String(raw).split(/\s+/).includes(cls);
}

// ============================================================================
// W1: Web `/batch/` Weibo Cover Referer-Blocked Guard (`ERR_BLOCKED_BY_ORB`)
// ============================================================================

test("W1: analyzeBatchMedia strips referer-blocked Weibo covers (sinaimg.cn / weibocdn.com) and preserves renderable CDNs", () => {
  const weiboMedia = {
    platform: "weibo",
    title: "Weibo sample video",
    source_url: "https://weibo.com/tv/show/1034:5339966948180025",
    cover: { url: "https://wx1.sinaimg.cn/large/cover.jpg" },
    default_item_id: "wb-1",
    items: [
      {
        id: "wb-1",
        type: "video",
        cover: { url: "https://tvax1.sinaimg.cn/orj480/poster.jpg" },
        default: {
          variant_id: "v-1",
          source_id: "s-1",
          url: "https://f.video.weibocdn.com/o0/video.mp4",
        },
        variants: [
          {
            id: "v-1",
            label: "1080p",
            metadata: { width: 1920, height: 1080, has_audio: true },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-1",
                  url: "https://f.video.weibocdn.com/o0/video.mp4",
                  browser_fetch: "blocked",
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const weiboAnalysis = analyzeBatchMedia(weiboMedia, {
    apiOrigin: PROD_ORIGIN,
    extensionConnected: false,
  });
  assert.equal(
    weiboAnalysis.coverUrl,
    "",
    "must omit *.sinaimg.cn coverUrl so /batch/ never triggers 403 ERR_BLOCKED_BY_ORB",
  );

  // Also test *.weibocdn.com cover URL
  const weibocdnCoverMedia = {
    ...weiboMedia,
    cover: { url: "https://f.video.weibocdn.com/poster.jpg" },
    items: [
      {
        ...weiboMedia.items[0],
        cover: { url: "https://f.video.weibocdn.com/poster.jpg" },
      },
    ],
  };
  assert.equal(
    analyzeBatchMedia(weibocdnCoverMedia, { apiOrigin: PROD_ORIGIN }).coverUrl,
    "",
    "must omit *.weibocdn.com coverUrl",
  );

  // Mixed fallback: blocked primary cover skipped in favor of renderable cover
  const biliMedia = {
    platform: "bilibili",
    title: "Bilibili sample",
    source_url: "https://www.bilibili.com/video/BV1uv411q7Mv",
    default_item_id: "b-1",
    items: [
      {
        id: "b-1",
        type: "video",
        cover: { url: "https://i2.hdslb.com/bfs/archive/sample.jpg" },
        default: {
          variant_id: "v-1",
          source_id: "s-1",
          url: "https://upos-sz-mirrorcos.bilivideo.com/sample.mp4",
        },
        variants: [
          {
            id: "v-1",
            label: "720p",
            metadata: { width: 1280, height: 720, has_audio: true },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-1",
                  url: "https://upos-sz-mirrorcos.bilivideo.com/sample.mp4",
                },
              ],
            },
          },
        ],
      },
    ],
  };
  assert.equal(
    analyzeBatchMedia(biliMedia, { apiOrigin: PROD_ORIGIN }).coverUrl,
    "https://i2.hdslb.com/bfs/archive/sample.jpg",
    "must preserve renderable non-referer-blocked covers",
  );
});

test("W1: BatchParsePage.vue never emits <img> for referer-blocked coverUrl even as defense-in-depth", async () => {
  const mockItems = [
    {
      id: "item-wb",
      url: "https://weibo.com/tv/show/1034:5339966948180025",
      platform: "weibo",
      platformLabel: "微博",
      status: "success",
      stageText: "",
      warnings: [],
      analysis: {
        title: "Weibo item",
        author: "Creator",
        coverUrl: "https://wx1.sinaimg.cn/large/should-not-render.jpg",
        durationSec: 15,
        subtitleCount: 0,
        mediaKind: "video",
        imageCount: 0,
        livePhotoCount: 0,
        deliveryMode: "extension_required",
        requiresExtension: true,
        extensionReady: false,
        primaryQualityLabel: "1080p",
        primaryDownloadUrl: "",
        exportResources: [],
        canSendToExtension: true,
      },
    },
    {
      id: "item-bili",
      url: "https://www.bilibili.com/video/BV1uv411q7Mv",
      platform: "bilibili",
      platformLabel: "B站",
      status: "success",
      stageText: "",
      warnings: [],
      analysis: {
        title: "Bili item",
        author: "UP",
        coverUrl: "https://i2.hdslb.com/bfs/archive/ok.jpg",
        durationSec: 60,
        subtitleCount: 0,
        mediaKind: "video",
        imageCount: 0,
        livePhotoCount: 0,
        deliveryMode: "direct_web",
        requiresExtension: false,
        extensionReady: false,
        primaryQualityLabel: "720p",
        primaryDownloadUrl: "https://cdn.example/video.mp4",
        exportResources: [],
        canSendToExtension: false,
      },
    },
  ];
  const BatchParsePage = await loadSfc(
    new URL("../src/components/BatchParsePage.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
        "./AppIcon.vue": {
          default: { render: (_, { attrs }) => h("i", attrs) },
        },
        "../composables/useBatchParser": {
          useBatchParser: () => ({
            rawInput: ref(""),
            items: ref(mockItems),
            filteredItems: ref(mockItems),
            activeFilter: ref("all"),
            isRunning: ref(false),
            wasStopped: ref(false),
            hasResults: ref(true),
            hasSkipped: ref(false),
            failedOrTimeoutCount: ref(0),
            completedCount: ref(2),
            totalExportableResources: ref(1),
            preview: ref({
              items: [],
              overflowItems: [],
              overflowCount: 0,
              duplicateCount: 0,
              ignoredLineCount: 0,
              healedWrapCount: 0,
              totalUniqueCount: 0,
              maxUrls: 8,
              inputTruncated: false,
            }),
            stats: ref({
              total: 2,
              completed: 2,
              success: 2,
              failed: 0,
              timeout: 0,
              skipped: 0,
              video: 2,
              image: 0,
              running: 0,
              pending: 0,
              extensionRequired: 1,
              extensionReady: 0,
              directWeb: 1,
            }),
            buildExportText: () => "",
            recomputeAnalysisForItems: () => {},
            startBatch: () => {},
            stopBatch: () => {},
            resumeBatch: () => {},
            retryItem: () => {},
            retryFailedItems: () => {},
            clearAll: () => {},
          }),
        },
      },
    },
  );

  const html = await renderToString(
    createSSRApp({
      render: () =>
        h(BatchParsePage, {
          locale: "zh-CN",
          isReady: true,
        }),
    }),
  );
  assert.match(
    html,
    /https:\/\/i2\.hdslb\.com\/bfs\/archive\/ok\.jpg/,
    "BatchParsePage must still render non-referer-blocked cover images",
  );
  assert.doesNotMatch(
    html,
    /sinaimg\.cn/,
    "BatchParsePage must never emit a sinaimg.cn <img> tag",
  );
});

// ============================================================================
// W2: Web Player Preview vs Download Quality Honesty
// ============================================================================

test("W2: buildPlayerQualityTagText distinguishes audible compatible fallback preview vs genuine silent preview", () => {
  const v4k = {
    id: "v-4k",
    label: "2160p60 (4K · 仅视频无声)",
    metadata: { width: 3840, height: 2160, fps: 60, has_audio: false },
    delivery: { kind: "file", sources: [] },
  };
  const v360 = {
    id: "v-360",
    label: "360p (含音频)",
    metadata: { width: 640, height: 360, has_audio: true },
    delivery: { kind: "file", sources: [] },
  };

  assert.equal(resolveCompactPreviewQualityLabel(v360), "360p");

  // 1) Audible 360p compatible fallback preview while downloading 4K mux
  assert.equal(
    buildPlayerQualityTagText(v4k, "2160p60 (4K)", true, "zh-CN", {
      isCompatibleFallbackPreview: true,
      previewQualityLabel: "360p",
      previewHasAudio: true,
    }),
    "2160p60 · 4K（预览 360p · 下载无损合流）",
  );
  assert.equal(
    buildPlayerQualityTagText(v4k, "2160p60 (4K)", true, "en", {
      isCompatibleFallbackPreview: true,
      previewQualityLabel: "360p",
      previewHasAudio: true,
    }),
    "2160p60 · 4K (Preview 360p · Lossless mux on download)",
  );

  // 2) Compatible fallback preview with unknown resolution -> generic compat notice
  assert.equal(
    buildPlayerQualityTagText(v4k, "4K", true, "zh-CN", {
      isCompatibleFallbackPreview: true,
      previewQualityLabel: "",
      previewHasAudio: true,
    }),
    "4K（兼容流预览 · 下载无损合流）",
  );

  // 3) Truly silent video preview (no audible fallback available) -> preserves honest Silent preview wording
  assert.equal(
    buildPlayerQualityTagText(v4k, "2160p60 (4K)", true, "zh-CN"),
    "2160p60 · 4K（预览无声 · 下载含音频）",
  );
  assert.equal(
    buildPlayerQualityTagText(v4k, "2160p60 (4K)", true, "en"),
    "2160p60 · 4K (Silent preview · Audio included on download)",
  );
});

test("W2: ResultSection renders honest preview chip for Bilibili DASH fallback AND truly silent split-mux", async () => {
  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
        "../utils/extendedIconPaths": {},
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );

  const biliDashMedia = {
    platform: "bilibili",
    title: "Bilibili DASH Honesty Test",
    source_url: "https://www.bilibili.com/video/BV1uv411q7Mv",
    cover: { url: "https://i2.hdslb.com/bfs/archive/bili.jpg" },
    default_item_id: "bili-1",
    items: [
      {
        id: "bili-1",
        type: "video",
        cover: { url: "https://i2.hdslb.com/bfs/archive/bili.jpg" },
        default: {
          variant_id: "v-720-mp4",
          source_id: "s-720",
          url: "https://upos-sz-mirrorcos.bilivideo.com/prog720.mp4",
        },
        variants: [
          {
            id: "v-1080-dash",
            label: "1080P60",
            metadata: {
              width: 1920,
              height: 1080,
              fps: 60,
              has_audio: true,
              container: "mp4",
              extension: "mp4",
            },
            delivery: {
              kind: "mux",
              resources: [
                {
                  id: "r-v",
                  role: "video",
                  metadata: { width: 1920, height: 1080, video_codec: "avc1.640032" },
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "sv",
                        url: "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/v1080.m4s",
                      },
                    ],
                  },
                },
                {
                  id: "r-a",
                  role: "audio",
                  metadata: { audio_codec: "mp4a.40.2" },
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "sa",
                        url: "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/a192.m4s",
                      },
                    ],
                  },
                },
              ],
            },
          },
          {
            id: "v-720-mp4",
            label: "720P",
            metadata: {
              width: 1280,
              height: 720,
              has_audio: true,
              container: "mp4",
              extension: "mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-720",
                  url: "https://upos-sz-mirrorcos.bilivideo.com/prog720.mp4",
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const videoStore = reactive({ resultData: biliDashMedia });
  const selection = useVideoSelection({ videoStore });
  selection.syncResult();

  const html = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: biliDashMedia,
          resultVersion: 1,
          locale: "zh-CN",
          selection,
          isDownloading: false,
          resolvingIds: new Set(),
          formatNumber: (n) => String(n),
          formatDuration: (ms) => `${Math.round(ms / 1000)}s`,
          extensionState: {
            connected: true,
            version: "0.1.13",
            capabilities: ["dash_mux", "direct_download"],
          },
        }),
    }),
  );

  // Connected extension auto-upgrades to 1080P60 DASH while player previews 720p progressive MP4
  assert.match(html, /1080P60（预览 720p · 下载无损合流）/);
  assert.doesNotMatch(html, /预览无声/);
  // Also verifies W3 cover download & copy buttons appear on ResultVideoStageCard
  assert.match(html, /data-download-cover-btn/);
  assert.match(html, /data-copy-cover-btn/);
});

// ============================================================================
// W3: Web High-Res Video/Audio Cover Download + Live Photo Covers ZIP Fix
// ============================================================================

test("W3: classifyWebCoverDelivery and downloadWebCoverAsset handle CORS-open, Pinterest CORS-blocked, and Weibo Referer-blocked covers honestly", async () => {
  const apiContext = { apiOrigin: PROD_ORIGIN };

  // Extension inference
  assert.equal(inferCoverImageExtension("https://i.ytimg.com/vi/abc/hqdefault.jpg", "image/webp"), "webp");
  assert.equal(inferCoverImageExtension("https://p3-sign.toutiaoimg.com/poster~tplv.image", "image/png; charset=utf-8"), "png");
  assert.equal(inferCoverImageExtension("https://file.ippzone.com/img/frame/id/165822485", null), "jpg");
  assert.equal(
    buildCoverFilename({
      title: "Demo Title",
      fallback: "vid1",
      url: "https://i2.hdslb.com/bfs/archive/abc.jpg",
      contentType: "image/jpeg",
    }),
    "Demo Title_cover.jpg",
  );

  // Route classification
  assert.equal(
    classifyWebCoverDelivery("https://i2.hdslb.com/bfs/archive/abc.jpg", {
      isExtensionConnected: false,
      apiContext,
    }).route,
    "web_blob_fetch",
  );
  assert.equal(
    classifyWebCoverDelivery("https://i.pinimg.com/originals/ab/cd/ef.png", {
      isExtensionConnected: false,
      apiContext,
    }).route,
    "cors_blocked_open_tab",
  );
  assert.equal(
    classifyWebCoverDelivery("https://i.pinimg.com/originals/ab/cd/ef.png", {
      isExtensionConnected: true,
      apiContext,
    }).route,
    "extension_direct",
  );
  assert.equal(
    classifyWebCoverDelivery("https://wx1.sinaimg.cn/large/test.jpg", {
      isExtensionConnected: false,
      apiContext,
    }).route,
    "referer_blocked_needs_extension",
  );
  assert.equal(
    classifyWebCoverDelivery("https://wx1.sinaimg.cn/large/test.jpg", {
      isExtensionConnected: true,
      apiContext,
    }).route,
    "extension_direct",
  );

  // 1) Normal CORS-open cover -> fetch(omit, no-referrer) -> Blob -> same-origin blob: <a download> (NEVER cross-origin anchor!)
  const fetchCalls = [];
  const downloads = [];
  const revoked = [];
  const toasts = [];
  const resOk = await downloadWebCoverAsset(
    {
      url: "https://i2.hdslb.com/bfs/archive/abc.jpg",
      title: "Bili Video",
      fallback: "bv1",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      showToast: (msg, type) => toasts.push({ msg, type }),
      isExtensionConnected: async () => false,
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url, init });
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      },
      urlApi: {
        createObjectURL: () => "blob:https://snap.dokitool.com/cover-1",
        revokeObjectURL: (u) => revoked.push(u),
      },
      triggerDownload: (url, filename, newTab) => {
        downloads.push({ url, filename, newTab });
        return true;
      },
      scheduleRevoke: (fn) => fn(),
    },
  );
  assert.equal(resOk.ok, true);
  assert.equal(resOk.route, "web_blob_fetch");
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].init.credentials, "omit");
  assert.equal(fetchCalls[0].init.referrerPolicy, "no-referrer");
  assert.deepEqual(downloads, [
    {
      url: "blob:https://snap.dokitool.com/cover-1",
      filename: "Bili Video_cover.jpg",
      newTab: false,
    },
  ]);
  assert.deepEqual(revoked, ["blob:https://snap.dokitool.com/cover-1"]);

  // 2) Weibo cover WITHOUT extension -> blocks doomed fetch/open, invokes onRequireExtension
  let extPrompted = 0;
  let weiboFetched = 0;
  const resWbNoExt = await downloadWebCoverAsset(
    {
      url: "https://wx1.sinaimg.cn/large/test.jpg",
      title: "Weibo Post",
      fallback: "wb1",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      showToast: (msg, type) => toasts.push({ msg, type }),
      isExtensionConnected: async () => false,
      onRequireExtension: () => {
        extPrompted += 1;
      },
      fetchImpl: async () => {
        weiboFetched += 1;
        return new Response("");
      },
      triggerDownload: () => {
        throw new Error("must not attempt raw download on Weibo without extension");
      },
    },
  );
  assert.equal(resWbNoExt.ok, false);
  assert.equal(resWbNoExt.route, "referer_blocked_needs_extension");
  assert.equal(extPrompted, 1);
  assert.equal(weiboFetched, 0);

  // 3) Weibo cover WITH extension -> delegates to extension with browser_fetch="blocked"
  const delegatedItems = [];
  const resWbExt = await downloadWebCoverAsset(
    {
      url: "https://wx1.sinaimg.cn/large/test.jpg",
      title: "Weibo Post",
      fallback: "wb1",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      showToast: () => {},
      isExtensionConnected: async () => true,
      delegateToExtension: async (item) => {
        delegatedItems.push(item);
        return true;
      },
    },
  );
  assert.equal(resWbExt.ok, true);
  assert.equal(resWbExt.route, "extension_direct");
  assert.equal(delegatedItems.length, 1);
  assert.equal(
    delegatedItems[0].variants[0].delivery.sources[0].browser_fetch,
    "blocked",
  );

  // 4) Pinterest cover WITHOUT extension -> opens safely in new tab (newTab=true, never same-tab navigation)
  const pinOpens = [];
  const resPinNoExt = await downloadWebCoverAsset(
    {
      url: "https://i.pinimg.com/originals/ab/cd/ef.png",
      title: "Pin",
      fallback: "pin1",
    },
    {
      apiContext,
      getLocale: () => "en",
      showToast: () => {},
      isExtensionConnected: async () => false,
      triggerDownload: (url, filename, newTab) => {
        pinOpens.push({ url, filename, newTab });
        return true;
      },
    },
  );
  assert.equal(resPinNoExt.ok, true);
  assert.equal(resPinNoExt.route, "cors_blocked_open_tab");
  assert.equal(pinOpens.length, 1);
  assert.equal(pinOpens[0].newTab, true);

  // 5) Unexpected text/html 200 disguised response -> rejected & safely falls back to new tab
  const htmlFallbackOpens = [];
  const resHtml = await downloadWebCoverAsset(
    {
      url: "https://cdn.example/cover.jpg",
      title: "Disguised",
      fallback: "h1",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      showToast: () => {},
      isExtensionConnected: async () => false,
      fetchImpl: async () =>
        new Response("<html>403</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      urlApi: {
        createObjectURL: () => "blob:never",
        revokeObjectURL: () => {},
      },
      triggerDownload: (url, filename, newTab) => {
        htmlFallbackOpens.push({ url, filename, newTab });
        return true;
      },
    },
  );
  assert.equal(resHtml.route, "fallback_open_tab");
  assert.equal(htmlFallbackOpens.length, 1);
  assert.equal(htmlFallbackOpens[0].newTab, true);

  // 6) Oversized Content-Length (>25 MiB) rejected before buffering and aborts cleanly (never opens tab)
  const oversizedOpens = [];
  const oversizedToasts = [];
  const resOversized = await downloadWebCoverAsset(
    {
      url: "https://cdn.example/huge.png",
      title: "Huge Cover",
      fallback: "big1",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      showToast: (msg, type) => oversizedToasts.push({ msg, type }),
      isExtensionConnected: async () => false,
      fetchImpl: async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: {
            "content-type": "image/png",
            "content-length": String(30 * 1024 * 1024),
          },
        }),
      urlApi: {
        createObjectURL: () => "blob:never-big",
        revokeObjectURL: () => {},
      },
      triggerDownload: (url, filename, newTab) => {
        oversizedOpens.push({ url, filename, newTab });
        return true;
      },
    },
  );
  assert.equal(resOversized.ok, false);
  assert.equal(resOversized.route, "failed");
  assert.equal(oversizedOpens.length, 0);
  assert.match(oversizedToasts[0]?.msg || "", /25 MiB/);

  // 7) Runtime CORS fetch error on whitelisted CDN with connected extension delegates cleanly
  const corsDelegated = [];
  const resCorsExt = await downloadWebCoverAsset(
    {
      url: "https://i2.hdslb.com/bfs/archive/runtime-cors.jpg",
      title: "CORS Cover",
      fallback: "c1",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      showToast: () => {},
      isExtensionConnected: async () => true,
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
      delegateToExtension: async (item) => {
        corsDelegated.push(item);
        return true;
      },
    },
  );
  assert.equal(resCorsExt.ok, true);
  assert.equal(resCorsExt.route, "fallback_extension");
  assert.equal(corsDelegated.length, 1);

  // 8) Runtime CORS fetch error on non-whitelisted CDN never leaks to extension; opens safely in new tab
  const nonWhitelistOpens = [];
  const resNonWhitelistCors = await downloadWebCoverAsset(
    {
      url: "https://cdn.example/runtime-cors.jpg",
      title: "Unlisted Cover",
      fallback: "c2",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      showToast: () => {},
      isExtensionConnected: async () => true,
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
      delegateToExtension: async () => {
        throw new Error("must not delegate non-whitelisted URL to extension");
      },
      triggerDownload: (url, filename, newTab) => {
        nonWhitelistOpens.push({ url, filename, newTab });
        return true;
      },
    },
  );
  assert.equal(resNonWhitelistCors.ok, true);
  assert.equal(resNonWhitelistCors.route, "fallback_open_tab");
  assert.equal(nonWhitelistOpens.length, 1);
  assert.equal(nonWhitelistOpens[0].newTab, true);
});

test("R191-01: downloadWebCoverAsset enforces fetch/stream timeouts, external cancellation with reader.cancel(), and accurate handoff/browser-download wording", async () => {
  const apiContext = { apiOrigin: PROD_ORIGIN };
  assert.ok(DEFAULT_COVER_FETCH_TIMEOUT_MS >= 10_000);

  // Copy Cover button i18n accurately states Copy Cover URL (not bitmap copy)
  assert.equal(resultT("zh-CN", "copyCover"), "复制封面链接");
  assert.equal(resultT("en", "copyCover"), "Copy Cover URL");

  // 1) Normal Web Blob download toast accurately says browser download started (never claims disk save completed)
  const zhToasts = [];
  const enToasts = [];
  for (const [loc, bucket] of [
    ["zh-CN", zhToasts],
    ["en", enToasts],
  ]) {
    const res = await downloadWebCoverAsset(
      {
        url: "https://i2.hdslb.com/bfs/archive/honest.jpg",
        title: "Honest Cover",
        fallback: "h1",
      },
      {
        apiContext,
        getLocale: () => loc,
        showToast: (msg, type) => bucket.push({ msg, type }),
        isExtensionConnected: async () => false,
        fetchImpl: async (_url, init) => {
          assert.ok(init?.signal instanceof AbortSignal, "must wire AbortSignal into fetch");
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        },
        urlApi: {
          createObjectURL: () => "blob:https://snap.dokitool.com/honest",
          revokeObjectURL: () => {},
        },
        triggerDownload: () => true,
        scheduleRevoke: (fn) => fn(),
      },
    );
    assert.equal(res.ok, true);
    assert.equal(res.route, "web_blob_fetch");
  }
  assert.match(zhToasts[0].msg, /已发起浏览器下载封面/);
  assert.doesNotMatch(zhToasts[0].msg, /已保存封面/);
  assert.match(enToasts[0].msg, /Browser download started for cover/);
  assert.doesNotMatch(enToasts[0].msg, /Saved cover/);

  // 2) triggerDownload returning false revokes blob URL immediately and reports honest failure
  const immediateRevoked = [];
  const failTriggerToasts = [];
  const resTriggerFail = await downloadWebCoverAsset(
    {
      url: "https://i2.hdslb.com/bfs/archive/fail-trigger.jpg",
      title: "Blocked Anchor",
      fallback: "f1",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      showToast: (msg, type) => failTriggerToasts.push({ msg, type }),
      isExtensionConnected: async () => false,
      fetchImpl: async () =>
        new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      urlApi: {
        createObjectURL: () => "blob:https://snap.dokitool.com/fail-trigger",
        revokeObjectURL: (u) => immediateRevoked.push(u),
      },
      triggerDownload: () => false,
    },
  );
  assert.equal(resTriggerFail.ok, false);
  assert.equal(resTriggerFail.route, "failed");
  assert.deepEqual(immediateRevoked, ["blob:https://snap.dokitool.com/fail-trigger"]);
  assert.match(failTriggerToasts[0].msg, /未能发起封面下载/);

  // 3) Stalled fetch() times out cleanly (no hung promise, no false CORS new-tab popup)
  let fetchSignalAborted = false;
  const timeoutToasts = [];
  let timeoutTabOpened = 0;
  const resFetchTimeout = await downloadWebCoverAsset(
    {
      url: "https://i2.hdslb.com/bfs/archive/stalled.jpg",
      title: "Stalled",
      fallback: "t1",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      timeoutMs: 35,
      showToast: (msg, type) => timeoutToasts.push({ msg, type }),
      isExtensionConnected: async () => false,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            reject(init.signal.reason || new DOMException("Aborted", "AbortError"));
          });
        }),
      urlApi: {
        createObjectURL: () => "blob:never",
        revokeObjectURL: () => {},
      },
      triggerDownload: () => {
        timeoutTabOpened += 1;
        return true;
      },
    },
  );
  assert.equal(fetchSignalAborted, true);
  assert.equal(resFetchTimeout.ok, false);
  assert.equal(resFetchTimeout.route, "timed_out");
  assert.equal(timeoutTabOpened, 0, "timeout must NOT open a blank fallback tab");
  assert.match(timeoutToasts[0].msg, /超时/);

  // 4) Mid-stream hung reader.read() times out and invokes reader.cancel() + releaseLock()
  let readerCancelled = false;
  let readerReleased = false;
  const streamTimeoutToasts = [];
  const resStreamTimeout = await downloadWebCoverAsset(
    {
      url: "https://i2.hdslb.com/bfs/archive/slow-body.jpg",
      title: "Slow Body",
      fallback: "t2",
    },
    {
      apiContext,
      getLocale: () => "en",
      timeoutMs: 40,
      showToast: (msg, type) => streamTimeoutToasts.push({ msg, type }),
      isExtensionConnected: async () => false,
      fetchImpl: async () => {
        let reads = 0;
        const fakeResp = {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/jpeg" }),
          body: {
            getReader() {
              return {
                read() {
                  reads += 1;
                  if (reads === 1) {
                    return Promise.resolve({
                      done: false,
                      value: new Uint8Array([0xff, 0xd8]),
                    });
                  }
                  return new Promise(() => {}); // hangs forever until cancelled
                },
                cancel() {
                  readerCancelled = true;
                  return Promise.resolve();
                },
                releaseLock() {
                  readerReleased = true;
                },
              };
            },
          },
        };
        return fakeResp;
      },
      urlApi: {
        createObjectURL: () => "blob:never",
        revokeObjectURL: () => {},
      },
      triggerDownload: () => {
        throw new Error("must not open tab on stream timeout");
      },
    },
  );
  assert.equal(resStreamTimeout.ok, false);
  assert.equal(resStreamTimeout.route, "timed_out");
  assert.equal(readerCancelled, true, "must cancel hung stream reader on timeout");
  assert.equal(readerReleased, true, "must release reader lock in finally");
  assert.match(streamTimeoutToasts[0].msg, /timed out/i);

  // 5) External AbortSignal cancellation aborts mid-read cleanly with reader.cancel(), 0 toasts, 0 fallback tabs
  const externalAc = new AbortController();
  let cancelReaderCancelled = false;
  const cancelToasts = [];
  const cancelPromise = downloadWebCoverAsset(
    {
      url: "https://i2.hdslb.com/bfs/archive/cancelled.jpg",
      title: "Cancel Me",
      fallback: "c-ext",
    },
    {
      apiContext,
      getLocale: () => "zh-CN",
      timeoutMs: 5000,
      signal: externalAc.signal,
      showToast: (msg, type) => cancelToasts.push({ msg, type }),
      isExtensionConnected: async () => false,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/jpeg" }),
        body: {
          getReader() {
            return {
              read() {
                setTimeout(() => externalAc.abort(), 15);
                return new Promise(() => {});
              },
              cancel() {
                cancelReaderCancelled = true;
                return Promise.resolve();
              },
              releaseLock() {},
            };
          },
        },
      }),
      urlApi: {
        createObjectURL: () => "blob:never",
        revokeObjectURL: () => {},
      },
      triggerDownload: () => {
        throw new Error("must not trigger fallback download on external cancel");
      },
    },
  );
  const resCancelled = await cancelPromise;
  assert.equal(resCancelled.ok, false);
  assert.equal(resCancelled.route, "cancelled");
  assert.equal(cancelReaderCancelled, true);
  assert.equal(cancelToasts.length, 0);

  // 6) Weibo extension queue handoff shows accurate queued wording (not saved) in zh-CN & en
  const extToasts = [];
  for (const loc of ["zh-CN", "en"]) {
    const resExt = await downloadWebCoverAsset(
      {
        url: "https://wx1.sinaimg.cn/large/weibo-queue.jpg",
        title: "Weibo Queue",
        fallback: "wq1",
      },
      {
        apiContext,
        getLocale: () => loc,
        showToast: (msg, type) => extToasts.push({ loc, msg, type }),
        isExtensionConnected: async () => true,
        delegateToExtension: async () => true,
      },
    );
    assert.equal(resExt.ok, true);
    assert.equal(resExt.route, "extension_direct");
  }
  assert.match(extToasts[0].msg, /扩展下载队列/);
  assert.match(extToasts[1].msg, /queued in the Chrome extension/i);
});

test("R191-02: zipBatchKey isolates concurrent delivery intents (Live Photos vs Covers) while still deduplicating identical double-clicks", async () => {
  const makeLiveItem = (idx) => ({
    id: `live-conc-${idx}`,
    index: idx,
    type: "live_photo",
    variants: [
      {
        id: "pair-1",
        delivery: {
          kind: "pair",
          resources: [
            {
              id: `img-${idx}`,
              role: "image",
              metadata: { extension: "jpg", mime_type: "image/jpeg" },
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: `s-img-${idx}`,
                    url: `https://sns-webpic-qc.xhscdn.com/conc-cover-${idx}.jpg`,
                    size_bytes: 50_000,
                  },
                ],
              },
            },
            {
              id: `mov-${idx}`,
              role: "motion",
              metadata: { extension: "mp4", mime_type: "video/mp4" },
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: `s-mov-${idx}`,
                    url: `https://sns-video-qn.xhscdn.com/conc-motion-${idx}.mp4`,
                    size_bytes: 1_200_000,
                  },
                ],
              },
            },
          ],
        },
      },
    ],
    default: { variant_id: "pair-1" },
  });

  // 1) Pure buildZipBatchKey unit invariant: different resource.role / resource.id / batchIntent produce distinct keys
  const baseSnap = {
    item: { id: "live-1", type: "live_photo" },
    choice: { variant_id: "pair-1" },
    version: 1,
  };
  const imgSnap = {
    ...baseSnap,
    resource: { id: "img-1", role: "image", source_id: "s-img-1" },
  };
  const movSnap = {
    ...baseSnap,
    resource: { id: "mov-1", role: "motion", source_id: "s-mov-1" },
  };
  assert.notEqual(
    buildZipBatchKey([baseSnap], "media:live"),
    buildZipBatchKey([imgSnap], "media:covers"),
  );
  assert.notEqual(
    buildZipBatchKey([imgSnap]),
    buildZipBatchKey([movSnap]),
    "must distinguish resource.role/id even under identical default batchIntent",
  );
  assert.notEqual(
    buildZipBatchKey([baseSnap], "media:live"),
    buildZipBatchKey([baseSnap], "media:all"),
  );

  // 2) Deterministic concurrent race: firing downloadAllMedia('live') and downloadAllMedia('covers')
  // simultaneously while archiveItems is still pending MUST run BOTH (zero collision drop)
  const apiContext = { apiOrigin: PROD_ORIGIN };
  const videoStore = reactive({
    resultVersion: 7,
    resultData: {
      platform: "xiaohongshu",
      title: "Concurrent Live Album",
      content_id: "conc-1",
      items: [makeLiveItem(1), makeLiveItem(2)],
    },
    downloads: [],
  });
  const selection = useVideoSelection({ videoStore });
  const snapHelpers = createSnapshotHelpers({
    videoStore,
    selection,
    resolveItem: async (it) => it,
    apiContext,
  });

  const archiveLog = [];
  const releaseGates = [];
  const actions = createPublicDownloadActions({
    videoStore,
    showToast: () => {},
    getLocale: () => "zh-CN",
    selection,
    apiContext,
    snapshotItem: snapHelpers.snapshotItem,
    snapshotFromMedia: snapHelpers.snapshotFromMedia,
    snapshotTarget: snapHelpers.snapshotTarget,
    isExtensionConnected: async () => false,
    enqueueItem: async () => true,
    archiveItems: async (snaps, filename) => {
      archiveLog.push({
        filename,
        roles: snaps.map((s) => s.resource?.role ?? "pair"),
      });
      await new Promise((resolve) => releaseGates.push(resolve));
    },
  });

  // Fire 'live' + 'covers' + duplicate 'covers' concurrently while in-flight
  const pLive = actions.downloadAllMedia("live");
  const pCovers1 = actions.downloadAllMedia("covers");
  const pCovers2 = actions.downloadAllMedia("covers");
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(
    archiveLog.length,
    2,
    "live + covers must both run concurrently while duplicate covers click is deduplicated",
  );
  assert.deepEqual(archiveLog[0].roles, ["pair", "pair"]);
  assert.deepEqual(archiveLog[1].roles, ["image", "image"]);

  for (const release of releaseGates) release();
  await Promise.all([pLive, pCovers1, pCovers2]);
});

test("W3: downloadAllMedia('covers') packs multi-item Live Photo covers into a single ZIP via runZipOrGuard instead of 180ms scattered loop", async () => {
  const makeLiveItem = (idx, host = "sns-webpic-qc.xhscdn.com") => ({
    id: `live-${idx}`,
    index: idx,
    type: "live_photo",
    variants: [
      {
        id: "pair-1",
        delivery: {
          kind: "pair",
          resources: [
            {
              id: `img-${idx}`,
              role: "image",
              metadata: { extension: "jpg", mime_type: "image/jpeg" },
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: `s-img-${idx}`,
                    url: `https://${host}/cover-${idx}.jpg`,
                    size_bytes: 50_000,
                  },
                ],
              },
            },
            {
              id: `mov-${idx}`,
              role: "motion",
              metadata: { extension: "mp4", mime_type: "video/mp4" },
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: `s-mov-${idx}`,
                    url: `https://sns-video-qn.xhscdn.com/motion-${idx}.mp4`,
                    size_bytes: 1_500_000,
                  },
                ],
              },
            },
          ],
        },
      },
    ],
    default: { variant_id: "pair-1" },
  });

  const apiContext = { apiOrigin: PROD_ORIGIN };
  const videoStore = reactive({
    resultVersion: 1,
    resultData: {
      platform: "xiaohongshu",
      title: "Live Album",
      content_id: "note-1",
      items: [makeLiveItem(1), makeLiveItem(2), makeLiveItem(3)],
    },
    downloads: [],
  });
  const selection = useVideoSelection({ videoStore });
  const snapHelpers = createSnapshotHelpers({
    videoStore,
    selection,
    resolveItem: async (it) => it,
    apiContext,
  });

  const archivedCalls = [];
  const enqueuedCalls = [];
  const actions = createPublicDownloadActions({
    videoStore,
    showToast: () => {},
    getLocale: () => "zh-CN",
    selection,
    apiContext,
    snapshotItem: snapHelpers.snapshotItem,
    snapshotFromMedia: snapHelpers.snapshotFromMedia,
    snapshotTarget: snapHelpers.snapshotTarget,
    isExtensionConnected: async () => false,
    enqueueItem: async (snap) => {
      enqueuedCalls.push(snap);
      return true;
    },
    archiveItems: async (snaps, filename) => {
      archivedCalls.push({ snaps, filename });
    },
  });

  // 1) 3 Live Photos -> single archiveItems call containing ONLY the 3 `role: "image"` cover resources
  const t0 = Date.now();
  await actions.downloadAllMedia("covers");
  const elapsed = Date.now() - t0;
  assert.equal(enqueuedCalls.length, 0, "must NOT scatter 3 individual enqueueItem calls");
  assert.equal(archivedCalls.length, 1, "must pack all 3 Live Photo covers into 1 ZIP");
  assert.equal(archivedCalls[0].snaps.length, 3);
  assert.deepEqual(
    archivedCalls[0].snaps.map((s) => s.resource?.role),
    ["image", "image", "image"],
  );
  assert.ok(elapsed < 150, `must not sleep 180ms per cover (took ${elapsed}ms)`);

  // 2) Single Live Photo -> direct single enqueueItem (no unnecessary 1-file ZIP)
  videoStore.resultData = {
    platform: "xiaohongshu",
    title: "Single Live",
    content_id: "note-2",
    items: [makeLiveItem(1)],
  };
  await actions.downloadAllMedia("covers");
  assert.equal(archivedCalls.length, 1);
  assert.equal(enqueuedCalls.length, 1);
  assert.equal(enqueuedCalls[0].resource?.role, "image");

  // 3) Weibo referer-blocked Live Photo covers without extension -> blocks doomed Web ZIP & prompts extension
  let prompted = 0;
  videoStore.resultData = {
    platform: "weibo",
    title: "Weibo Live",
    content_id: "wb-live",
    items: [
      makeLiveItem(1, "wx1.sinaimg.cn"),
      makeLiveItem(2, "wx2.sinaimg.cn"),
    ],
  };
  const wbActions = createPublicDownloadActions({
    videoStore,
    showToast: () => {},
    getLocale: () => "zh-CN",
    selection,
    apiContext,
    snapshotItem: snapHelpers.snapshotItem,
    snapshotFromMedia: snapHelpers.snapshotFromMedia,
    snapshotTarget: snapHelpers.snapshotTarget,
    isExtensionConnected: async () => false,
    onRequireExtension: () => {
      prompted += 1;
    },
    enqueueItem: async () => true,
    archiveItems: async () => {
      throw new Error("must not run Web ZIP on referer-blocked Weibo Live covers");
    },
  });
  await wbActions.downloadAllMedia("covers");
  assert.equal(prompted, 1);

  // 4) downloadCover on Weibo with connected extension delegates clean deterministic _cover snapshot (no stale refreshUrl)
  const delegatedCoverSnaps = [];
  videoStore.resultData = {
    platform: "weibo",
    title: "Weibo Video",
    source_url: "https://weibo.com/tv/show/1034:5339966948180025",
    content_id: "wb-vid-1",
    cover: { url: "https://wx1.sinaimg.cn/large/cover.jpg" },
    items: [
      {
        id: "wb-v-1",
        type: "video",
        cover: { url: "https://wx1.sinaimg.cn/large/cover.jpg" },
        variants: [],
      },
    ],
  };
  const wbCoverActions = createPublicDownloadActions({
    videoStore,
    showToast: () => {},
    getLocale: () => "zh-CN",
    selection,
    apiContext,
    snapshotItem: snapHelpers.snapshotItem,
    snapshotFromMedia: snapHelpers.snapshotFromMedia,
    snapshotTarget: snapHelpers.snapshotTarget,
    isExtensionConnected: async () => true,
    enqueueItem: async (snap) => {
      delegatedCoverSnaps.push(snap);
      return true;
    },
    archiveItems: async () => {},
  });
  const delegatedOk = await wbCoverActions.downloadCover();
  assert.equal(delegatedOk, true);
  assert.equal(delegatedCoverSnaps.length, 1);
  assert.equal(delegatedCoverSnaps[0].title, "Weibo Video_cover");
  assert.equal(delegatedCoverSnaps[0].refreshUrl, undefined);
  assert.equal(delegatedCoverSnaps[0].total, 1);
  assert.equal(delegatedCoverSnaps[0].item.id, "cover-wb-vid-1-0");
  assert.equal(
    delegatedCoverSnaps[0].item.variants[0].delivery.sources[0].browser_fetch,
    "blocked",
  );
});

// ============================================================================
// W4: Web Quality Preference Persistence (`best` / `1080p` / `audio`)
// ============================================================================

test("W4: webQualityPreference persists safely and selects best / 1080p / audio while preserving Unified-v1 invariants", () => {
  assert.equal(normalizeWebQualityPreference("1080P"), "1080p");
  assert.equal(normalizeWebQualityPreference("audio"), "audio");
  assert.equal(normalizeWebQualityPreference("bogus"), "best");
  assert.equal(readWebQualityPreference(null), "best");

  const mem = createMemoryStorage();
  assert.equal(readWebQualityPreference(mem), "best");
  writeWebQualityPreference("1080p", mem);
  assert.equal(mem.getItem(WEB_QUALITY_PREFERENCE_STORAGE_KEY), "1080p");
  assert.equal(readWebQualityPreference(mem), "1080p");

  // Throwing storage degrades cleanly to "best"
  const throwingStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  assert.equal(readWebQualityPreference(throwingStorage), "best");
  assert.equal(writeWebQualityPreference("audio", throwingStorage), "audio");

  const opt4k = {
    variant: {
      id: "v-4k",
      label: "2160p60",
      metadata: { width: 3840, height: 2160, fps: 60, has_audio: false },
      delivery: { kind: "file", sources: [] },
    },
    downloadable: true,
    clientSplitMux: true,
  };
  const opt1080 = {
    variant: {
      id: "v-1080",
      label: "1080p60",
      metadata: { width: 1920, height: 1080, fps: 60, has_audio: false },
      delivery: { kind: "file", sources: [] },
    },
    downloadable: true,
    clientSplitMux: true,
  };
  const opt360 = {
    variant: {
      id: "v-360",
      label: "360p",
      metadata: { width: 640, height: 360, has_audio: true },
      delivery: { kind: "file", sources: [] },
    },
    downloadable: true,
  };
  const optWebmAudio = {
    variant: {
      id: "v-webm",
      label: "Audio WEBM",
      metadata: { has_audio: true, audio_codec: "opus", extension: "webm", mime_type: "audio/webm", audio_bitrate_bps: 160000 },
      delivery: { kind: "file", sources: [] },
    },
    downloadable: true,
  };
  const optM4a = {
    variant: {
      id: "v-m4a",
      label: "Audio M4A",
      metadata: { has_audio: true, audio_codec: "mp4a.40.2", extension: "m4a", mime_type: "audio/mp4", audio_bitrate_bps: 128000 },
      delivery: { kind: "file", sources: [] },
    },
    downloadable: true,
  };
  const sorted = [opt4k, opt1080, opt360, optWebmAudio, optM4a];

  assert.equal(selectWebPreferredQualityOption(sorted, opt360, "best")?.variant.id, "v-4k");
  assert.equal(selectWebPreferredQualityOption(sorted, opt360, "1080p")?.variant.id, "v-1080");
  assert.equal(selectWebPreferredQualityOption(sorted, opt360, "audio")?.variant.id, "v-m4a");

  // Preserves "select quality first" invariant when item.default is absent (and no extensionHls)
  assert.equal(selectWebPreferredQualityOption(sorted, null, "1080p"), null);
  assert.equal(selectWebPreferredQualityOption(sorted, null, "audio"), null);
});

test("W4: ResultSection interactive quality preference toggle switches active variant and persists across mounts", async () => {
  const prevStorage = globalThis.localStorage;
  const prevWindow = globalThis.window;
  const mem = createMemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: mem,
  });
  let nextRafId = 0;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      innerWidth: 1280,
      matchMedia: () => ({
        matches: true,
        addEventListener() {},
        removeEventListener() {},
      }),
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: () => ++nextRafId,
      cancelAnimationFrame() {},
      localStorage: mem,
    },
  });

  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
        "../utils/extendedIconPaths": {},
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );

  const media = {
    platform: "youtube",
    title: "Pref Test Video",
    source_url: "https://www.youtube.com/watch?v=I9JvDaciaFk",
    cover: { url: "https://i.ytimg.com/vi/I9JvDaciaFk/hqdefault.jpg" },
    default_item_id: "yt-pref",
    extra: {
      youtube_helper: { status: "ready", provider: "extension", version: "0.1.13" },
    },
    items: [
      {
        id: "yt-pref",
        type: "video",
        cover: { url: "https://i.ytimg.com/vi/I9JvDaciaFk/hqdefault.jpg" },
        default: {
          variant_id: "v-360",
          source_id: "s-360",
          url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18",
        },
        variants: [
          {
            id: "v-4k",
            label: "2160p60 (4K · 仅视频无声)",
            metadata: { width: 3840, height: 2160, fps: 60, has_audio: false, video_codec: "av01.0.13M.08", container: "mp4", extension: "mp4", mime_type: "video/mp4" },
            delivery: { kind: "file", sources: [{ id: "s-4k", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=401", size_bytes: 90_000_000 }] },
          },
          {
            id: "v-1080",
            label: "1080p60 (仅视频无声)",
            metadata: { width: 1920, height: 1080, fps: 60, has_audio: false, video_codec: "avc1.64002A", container: "mp4", extension: "mp4", mime_type: "video/mp4" },
            delivery: { kind: "file", sources: [{ id: "s-1080", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=299", size_bytes: 35_000_000 }] },
          },
          {
            id: "v-360",
            label: "360p (含音频)",
            metadata: { width: 640, height: 360, has_audio: true, video_codec: "avc1.42001E", container: "mp4", extension: "mp4", mime_type: "video/mp4" },
            delivery: { kind: "file", sources: [{ id: "s-360", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18", size_bytes: 12_000_000 }] },
          },
          {
            id: "v-m4a",
            label: "仅音频 M4A (128 kbps)",
            metadata: { has_audio: true, audio_codec: "mp4a.40.2", container: "m4a", extension: "m4a", mime_type: "audio/mp4" },
            delivery: { kind: "file", sources: [{ id: "s-m4a", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=140", size_bytes: 5_000_000 }] },
          },
        ],
      },
    ],
  };

  const { render } = createVNodeRenderer();
  const root = { type: "root", props: {}, children: [], parent: null };
  const videoStore = reactive({ resultData: media });
  const selection = useVideoSelection({ videoStore });
  selection.syncResult();

  const coverEvents = [];
  const copyEvents = [];

  const mountOne = async (resultVersion) => {
    render(
      h(ResultSection, {
        resultData: media,
        resultVersion,
        locale: "zh-CN",
        selection,
        isDownloading: false,
        resolvingIds: new Set(),
        formatNumber: (n) => String(n),
        formatDuration: (ms) => `${Math.round(ms / 1000)}s`,
        extensionState: {
          connected: true,
          version: "0.1.13",
          capabilities: ["youtube_parse", "dash_mux", "direct_download"],
        },
        onDownloadCover: (url) => coverEvents.push(url),
        onCopyUrl: (url) => copyEvents.push(url),
        onSwitchVideo: (choice) => selection.choose(choice),
      }),
      root,
    );
    await nextTick();
    await nextTick();
  };

  try {
    await mountOne(1);
    // Default "best" picks 4K and displays honest 360p compatible preview tag
    assert.equal(selection.currentSelection.value?.variant_id, "v-4k");
    const tagBtn = findAll(root, (n) => hasClass(n, "rs-quality-tag"))[0];
    assert.equal(textOf(tagBtn), "2160p60 · 4K（预览 360p · 下载无损合流）");

    // Verify cover download & copy buttons emit exact cover URL
    const dlCoverBtn = findAll(root, (n) => n.props && "data-download-cover-btn" in n.props)[0];
    const cpCoverBtn = findAll(root, (n) => n.props && "data-copy-cover-btn" in n.props)[0];
    assert.ok(dlCoverBtn && cpCoverBtn);
    dlCoverBtn.props.onClick();
    cpCoverBtn.props.onClick();
    assert.deepEqual(coverEvents, ["https://i.ytimg.com/vi/I9JvDaciaFk/hqdefault.jpg"]);
    assert.deepEqual(copyEvents, ["https://i.ytimg.com/vi/I9JvDaciaFk/hqdefault.jpg"]);

    // Click "1080p 优先" preference pill -> persists & switches immediately to v-1080
    const pref1080Btn = findAll(root, (n) => n.props?.["data-quality-pref"] === "1080p")[0];
    assert.ok(pref1080Btn, "quality preference pill must render in Quality tab");
    pref1080Btn.props.onClick();
    await nextTick();
    await nextTick();
    assert.equal(mem.getItem(WEB_QUALITY_PREFERENCE_STORAGE_KEY), "1080p");
    assert.equal(selection.currentSelection.value?.variant_id, "v-1080");

    // Click "仅音频" preference pill -> switches immediately to v-m4a
    const prefAudioBtn = findAll(root, (n) => n.props?.["data-quality-pref"] === "audio")[0];
    prefAudioBtn.props.onClick();
    await nextTick();
    await nextTick();
    assert.equal(mem.getItem(WEB_QUALITY_PREFERENCE_STORAGE_KEY), "audio");
    assert.equal(selection.currentSelection.value?.variant_id, "v-m4a");

    // Remount fresh result -> honors persisted "audio" preference automatically!
    render(null, root);
    await nextTick();
    selection.syncResult();
    await mountOne(2);
    assert.equal(selection.currentSelection.value?.variant_id, "v-m4a");
  } finally {
    render(null, root);
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: prevWindow,
      });
    }
    if (prevStorage === undefined) {
      delete globalThis.localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: prevStorage,
      });
    }
  }
});
