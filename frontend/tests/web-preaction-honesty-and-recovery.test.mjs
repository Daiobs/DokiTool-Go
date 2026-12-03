import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as vue from "vue";
import { renderToString } from "vue/server-renderer";
import { loadSfc } from "./helpers/loadSfc.mjs";
import {
  resolveExecutionPlan,
  formatPreActionNoticeMessage,
} from "../src/core/media/executionPlanner.ts";
import { localizeDownloadError } from "../src/utils/downloadI18n.ts";
import { createSnapshotHelpers } from "../src/composables/download/helpers.ts";
import { useMediaDownload } from "../src/composables/useMediaDownload.ts";
import { useVideoParser } from "../src/composables/useVideoParser.ts";
import { useVideoSelection } from "../src/composables/useVideoSelection.ts";
import "../src/utils/extendedIconPaths.ts";

const { createRenderer, createSSRApp, h, markRaw, nextTick, reactive, ref } = vue;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");

const CJK_RE = /[\u4e00-\u9fff]/;

function createHeadlessRenderer() {
  const element = (type, text = "") =>
    markRaw({
      type,
      text,
      props: {},
      children: [],
      parent: null,
      style: {},
      options: [],
      addEventListener() {},
      removeEventListener() {},
    });
  const renderer = createRenderer({
    createElement: (type) => element(type),
    createText: (text) => element("#text", text),
    createComment: (text) => element("#comment", text),
    setText(node, text) {
      node.text = text;
    },
    setElementText(node, text) {
      node.children = text ? [element("#text", text)] : [];
    },
    parentNode: (node) => node.parent,
    nextSibling: () => null,
    insert(child, parent, anchor) {
      child.parent = parent;
      if (anchor) {
        const idx = parent.children.indexOf(anchor);
        if (idx >= 0) {
          parent.children.splice(idx, 0, child);
          return;
        }
      }
      parent.children.push(child);
    },
    remove(child) {
      if (!child.parent) return;
      child.parent.children = child.parent.children.filter((c) => c !== child);
      child.parent = null;
    },
    patchProp(node, key, _prev, next) {
      if (key === "style" && next && typeof next === "object") {
        Object.assign(node.style, next);
      } else {
        node.props[key] = next;
      }
    },
  });
  return { renderer, root: element("root") };
}

const textOf = (node) =>
  node.type === "#comment"
    ? ""
    : [node.text || "", ...(node.children || []).map(textOf)].join("");

const descendants = (node, pred) => [
  ...(pred(node) ? [node] : []),
  ...(node.children || []).flatMap((c) => descendants(c, pred)),
];

test("PR-3 [Budget + Planner]: executionPlanner distinguishes cors_manual_save & hls_browser_cors_notice and stays outside initial chunk budget", () => {
  const disconnectedEnv = {
    extensionConnected: false,
    extensionVersion: "",
    extensionCapabilities: [],
    swMultiRangeAvailable: true,
  };
  const corsPlan = resolveExecutionPlan(
    {
      deliveryKind: "file",
      corsBlockedDirect: true,
      whitelistedForExtension: true,
    },
    disconnectedEnv,
  );
  assert.equal(corsPlan.channel, "browser_direct");
  assert.equal(corsPlan.manualSaveRequired, true);
  assert.equal(corsPlan.preActionNotice, "cors_manual_save");
  assert.equal(corsPlan.requiresUpgradeNotice, true);
  assert.match(
    formatPreActionNoticeMessage(corsPlan.preActionNotice, "zh-CN", {
      whitelistedForExtension: true,
    }),
    /CORS/,
  );
  const enCors = formatPreActionNoticeMessage(corsPlan.preActionNotice, "en", {
    whitelistedForExtension: true,
  });
  assert.match(enCors, /CORS/);
  assert.equal(CJK_RE.test(enCors), false);

  const unwhitelistedCors = resolveExecutionPlan(
    {
      deliveryKind: "file",
      corsBlockedDirect: true,
      whitelistedForExtension: false,
    },
    disconnectedEnv,
  );
  assert.equal(unwhitelistedCors.channel, "browser_direct");
  assert.equal(unwhitelistedCors.manualSaveRequired, true);
  assert.equal(unwhitelistedCors.requiresUpgradeNotice, false);

  const hlsPlan = resolveExecutionPlan(
    { deliveryKind: "hls" },
    disconnectedEnv,
  );
  assert.equal(hlsPlan.preActionNotice, "hls_browser_cors_notice");
  assert.match(
    formatPreActionNoticeMessage(hlsPlan.preActionNotice, "zh-CN", {
      isExtensionConnected: false,
    }),
    /HLS/,
  );
  const enHls = formatPreActionNoticeMessage(hlsPlan.preActionNotice, "en", {
    isExtensionConnected: true,
  });
  assert.match(enHls, /HLS/);
  assert.equal(CJK_RE.test(enHls), false);

  // Static guard: extensionRelease.ts has 0 import of executionPlanner & budget check forbids executionPlanner in initial chunks
  const releaseSrc = fs.readFileSync(
    path.join(FRONTEND_ROOT, "src/core/extensionRelease.ts"),
    "utf8",
  );
  assert.doesNotMatch(releaseSrc, /\b(?:import|export)\b[^;\n]*executionPlanner/);
  const budgetSrc = fs.readFileSync(
    path.join(FRONTEND_ROOT, "scripts/check-load-budget.mjs"),
    "utf8",
  );
  assert.match(budgetSrc, /executionPlanner/);
});

test("PR-3 [Decision #4A]: ResultVariantPicker renders inline locked ready dashMux candidates, excludes deferred, folds >3, emits open-extension, and localizes EN errors", async () => {
  const ResultVariantPicker = await loadSfc(
    new URL("../src/components/result/ResultVariantPicker.vue", import.meta.url),
    {
      modules: {
        "../AppIcon.vue": { default: { render: () => h("i") } },
      },
    },
  );
  const makeDashOption = (id, label, state = "ready") => ({
    dashMux: true,
    variant: {
      id,
      label,
      state,
      metadata: { width: 1920, height: 1080, video_codec: "avc1" },
      delivery: { kind: "mux", resources: [] },
    },
    capabilities: ["mux"],
    downloadTarget: { kind: "unsupported", message: "需要扩展本地合流" },
  });
  const qualityOptions = [
    {
      active: true,
      variant: {
        id: "mp4-720",
        label: "720p",
        state: "ready",
        metadata: { width: 1280, height: 720, has_audio: true },
        delivery: { kind: "file", sources: [{ id: "s1", url: "https://media.test/720.mp4" }] },
      },
      capabilities: [],
    },
  ];
  const otherQualityOptions = [
    makeDashOption("mux-4k", "4K"),
    makeDashOption("mux-1080p60", "1080p60"),
    makeDashOption("mux-1080p-plus", "1080p+"),
    makeDashOption("mux-1080p", "1080p"),
    makeDashOption("mux-deferred-8k", "8K", "deferred"),
    {
      dashMux: false,
      variant: {
        id: "raw-dash",
        label: "Adaptive DASH",
        state: "ready",
        metadata: { width: 3840, height: 2160 },
        delivery: {
          kind: "dash",
          sources: [{ id: "mpd-1", url: "https://media.test/master.mpd" }],
        },
      },
      capabilities: ["dash"],
      downloadTarget: {
        kind: "unsupported",
        message: "该版本需要 dash，当前暂不支持",
      },
    },
  ];

  let openExtClicks = 0;
  const { renderer, root } = createHeadlessRenderer();
  const state = reactive({ locale: "en", isExtensionConnected: false });
  const app = renderer.createApp({
    render: () =>
      h(ResultVariantPicker, {
        locale: state.locale,
        currentItemId: "v1",
        qualityOptions,
        downloadableCount: 1,
        otherQualityOptions,
        isExtensionConnected: state.isExtensionConnected,
        displayVariantLabel: (v) => v.label,
        formatOptionSize: () => "10 MB",
        onOpenExtension: () => {
          openExtClicks++;
        },
      }),
  });
  app.mount(root);
  await nextTick();

  // Only 1 selectable .rs-backup-item (720p)
  const selectable = descendants(
    root,
    (n) => typeof n.props.class === "string" && n.props.class.includes("rs-backup-item"),
  );
  assert.equal(selectable.length, 1);

  // 4 ready dashMux candidates -> 3 shown inline initially, deferred 8K strictly excluded!
  let locked = descendants(root, (n) => n.props["data-locked-extension-mux"] === "true");
  assert.equal(locked.length, 3);
  assert.equal(textOf(root).includes("8K"), false, "deferred candidate must never be shown as locked ready tier");

  // Expand toggle reveals 4th ready candidate
  const toggleBtn = descendants(root, (n) => "data-locked-toggle-more" in n.props)[0];
  assert.ok(toggleBtn, "must render fold toggle when > 3 locked dashMux options");
  assert.match(textOf(toggleBtn), /1 more/);
  toggleBtn.props.onClick();
  await nextTick();
  locked = descendants(root, (n) => n.props["data-locked-extension-mux"] === "true");
  assert.equal(locked.length, 4);

  // Unlock CTA emits open-extension
  const unlockBtn = descendants(root, (n) => "data-locked-unlock-cta" in n.props)[0];
  assert.ok(unlockBtn);
  unlockBtn.props.onClick();
  await nextTick();
  assert.equal(openExtClicks, 1);

  // EN mode localizes non-dashMux otherQualityOptions message without CJK leaks
  const allTextEn = textOf(root);
  assert.equal(CJK_RE.test(allTextEn), false, `unexpected CJK leak in EN ResultVariantPicker: ${allTextEn}`);

  // When extension connects, locked rows disappear completely
  state.isExtensionConnected = true;
  await nextTick();
  assert.equal(
    descendants(root, (n) => n.props["data-locked-extension-mux"] === "true").length,
    0,
  );
});

test("PR-3 [Decision #3]: ResultSubtitlePanel discloses CORS + offers Copy & safe Open links, and ResultDetailsSidebar guards non-file audio attachments", async () => {
  const ResultSubtitlePanel = await loadSfc(
    new URL("../src/components/result/ResultSubtitlePanel.vue", import.meta.url),
    {
      modules: {
        "../AppIcon.vue": { default: { render: () => h("i") } },
      },
    },
  );
  const tracks = [
    {
      id: "sub-en",
      language: "en",
      label: "English",
      format: "vtt",
      autoGenerated: false,
      routes: ["https://www.youtube.com/api/timedtext?v=abc&lang=en"],
    },
    {
      id: "sub-unsafe",
      language: "ja",
      label: "Unsafe",
      format: "vtt",
      autoGenerated: true,
      routes: ["javascript:alert(1)"],
    },
  ];
  const copied = [];
  const { renderer, root } = createHeadlessRenderer();
  const app = renderer.createApp({
    render: () =>
      h(ResultSubtitlePanel, {
        locale: "en",
        tracks,
        onCopyUrl: (u) => copied.push(u),
      }),
  });
  app.mount(root);
  await nextTick();

  const corsNotice = descendants(
    root,
    (n) => n.props["data-testid"] === "subtitle-cors-notice",
  );
  assert.equal(corsNotice.length, 1);
  assert.match(textOf(corsNotice[0]), /CORS/i);
  assert.equal(CJK_RE.test(textOf(root)), false);

  // Safe http(s): track renders Copy & Open; unsafe javascript: track renders neither
  const copyBtns = descendants(root, (n) => n.props["data-testid"] === "subtitle-copy-btn");
  assert.equal(copyBtns.length, 1);
  copyBtns[0].props.onClick();
  await nextTick();
  assert.deepEqual(copied, ["https://www.youtube.com/api/timedtext?v=abc&lang=en"]);

  const openLinks = descendants(root, (n) => n.props["data-testid"] === "subtitle-open-link");
  assert.equal(openLinks.length, 1);
  assert.equal(openLinks[0].props.href, "https://www.youtube.com/api/timedtext?v=abc&lang=en");
  assert.equal(openLinks[0].props.target, "_blank");
  assert.equal(openLinks[0].props.rel, "noopener noreferrer");

  // ResultDetailsSidebar non-file audio guard
  const ResultDetailsSidebar = await loadSfc(
    new URL("../src/components/result/ResultDetailsSidebar.vue", import.meta.url),
    {
      resolve: (spec) => {
        if (spec.endsWith("apiConfig")) return { apiConfig: { baseUrl: "" } };
        return undefined;
      },
      modules: {
        "../AppIcon.vue": { default: { render: () => h("i") } },
      },
    },
  );
  const sidebarHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultDetailsSidebar, {
          locale: "en",
          activeTab: "music",
          hasVideo: true,
          qualityOptions: [],
          attachments: [
            {
              id: "aud-hls-1",
              kind: "background_audio",
              title: "HLS Audio Track",
              resource: {
                role: "audio",
                delivery: {
                  kind: "hls",
                  sources: [{ id: "m1", url: "https://media.test/audio.m3u8" }],
                },
              },
            },
          ],
          resultData: { platform: "bilibili", title: "Demo", items: [] },
          displayVariantLabel: () => "",
          formatOptionSize: () => "",
          formatDuration: () => "",
          formatCount: () => "",
          formatDate: () => "",
        }),
    }),
  );
  assert.match(sidebarHtml, /data-nonfile-audio-notice/);
  assert.match(sidebarHtml, /Copy stream URL/);
  assert.equal(CJK_RE.test(sidebarHtml), false);

  // Multi-piece SegmentDelivery (`delivery.pieces`) shows non-file notice without misleading piece-0 copy link
  const segmentsHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultDetailsSidebar, {
          locale: "en",
          activeTab: "music",
          hasVideo: true,
          qualityOptions: [],
          attachments: [
            {
              id: "aud-seg-1",
              kind: "background_audio",
              title: "Segmented Audio Track",
              resource: {
                role: "audio",
                delivery: {
                  kind: "segments",
                  join: "byte_concat",
                  pieces: [
                    { index: 0, sources: [{ id: "p0", url: "https://media.test/seg0.ts" }] },
                  ],
                },
              },
            },
          ],
          resultData: { platform: "bilibili", title: "Demo", items: [] },
          displayVariantLabel: () => "",
          formatOptionSize: () => "",
          formatDuration: () => "",
          formatCount: () => "",
          formatDate: () => "",
        }),
    }),
  );
  assert.match(segmentsHtml, /data-nonfile-audio-notice/);
  assert.doesNotMatch(segmentsHtml, /Copy stream URL/);
});

test("PR-3 [Pre-action UI + >500 MB Extension Handoff]: ResultSection renders pre-action CORS & HLS hints, and connected extension hands off >500 MiB albums", async () => {
  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      resolve: (spec) => {
        if (spec.endsWith("apiConfig")) return { apiConfig: { baseUrl: "" } };
        return undefined;
      },
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
      },
    },
  );
  const pinVideoData = {
    platform: "pinterest",
    title: "Pin Video",
    source_url: "https://www.pinterest.com/pin/123/",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: {
          variant_id: "mp4",
          source_id: "s1",
          url: "https://v1.pinimg.com/videos/mc/720p/a/b/c.mp4",
        },
        variants: [
          {
            id: "mp4",
            label: "720p",
            state: "ready",
            metadata: { width: 720, height: 1280, extension: "mp4", has_audio: true },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s1",
                  url: "https://v1.pinimg.com/videos/mc/720p/a/b/c.mp4",
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const store1 = reactive({ resultData: pinVideoData });
  const sel1 = useVideoSelection({ videoStore: store1 });
  sel1.reset();
  const htmlPinDisconnected = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: pinVideoData,
          selection: sel1,
          locale: "zh-CN",
          extensionState: { connected: false, version: "", capabilities: [] },
        }),
    }),
  );
  assert.match(htmlPinDisconnected, /data-preaction-delivery-hint/);
  assert.match(htmlPinDisconnected, /CORS/);

  const htmlPinConnected = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: pinVideoData,
          selection: sel1,
          locale: "zh-CN",
          extensionState: {
            connected: true,
            version: "0.1.3",
            capabilities: ["direct_download", "dash_mux"],
          },
        }),
    }),
  );
  assert.doesNotMatch(htmlPinConnected, /data-preaction-delivery-hint/);

  // Single CORS-blocked image shows honest gallery pre-action hint
  const pinImageData = {
    platform: "pinterest",
    title: "Pin Image",
    source_url: "https://www.pinterest.com/pin/456/",
    default_item_id: "img1",
    items: [
      {
        id: "img1",
        type: "image",
        state: "ready",
        default: {
          variant_id: "orig",
          source_id: "s1",
          url: "https://i.pinimg.com/originals/aa/bb/cc.jpg",
        },
        variants: [
          {
            id: "orig",
            label: "原图",
            state: "ready",
            metadata: { extension: "jpg" },
            delivery: {
              kind: "file",
              sources: [{ id: "s1", url: "https://i.pinimg.com/originals/aa/bb/cc.jpg" }],
            },
          },
        ],
      },
    ],
  };
  const storeImg = reactive({ resultData: pinImageData });
  const selImg = useVideoSelection({ videoStore: storeImg });
  selImg.reset();
  const htmlImg = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: pinImageData,
          selection: selImg,
          locale: "en",
          extensionState: { connected: false, version: "", capabilities: [] },
        }),
    }),
  );
  assert.match(htmlImg, /data-gallery-batch-hint/);
  assert.match(htmlImg, /CORS/);

  // Mixed multi-video batch where current video (P1) is plain MP4, P2 is referer-protected, P3 is CORS-blocked:
  // pre-action batch hint must disclose restricted items upfront BEFORE clicking Download All / Download Selected
  const mixedBatchData = {
    platform: "douyin",
    title: "Mixed Multi Batch",
    source_url: "https://www.douyin.com/video/999",
    default_item_id: "p1",
    items: [
      {
        id: "p1",
        index: 1,
        type: "video",
        state: "ready",
        default: { variant_id: "mp4", source_id: "s1", url: "https://media.test/p1.mp4" },
        variants: [
          {
            id: "mp4",
            label: "720p",
            state: "ready",
            metadata: { width: 1280, height: 720, extension: "mp4", has_audio: true },
            delivery: { kind: "file", sources: [{ id: "s1", url: "https://media.test/p1.mp4" }] },
          },
        ],
      },
      {
        id: "p2",
        index: 2,
        type: "video",
        state: "ready",
        default: { variant_id: "mp4", source_id: "s2", url: "https://v16m-default.tiktokcdn-us.com/p2.mp4" },
        variants: [
          {
            id: "mp4",
            label: "1080p",
            state: "ready",
            metadata: { width: 1080, height: 1920, extension: "mp4", has_audio: true },
            delivery: {
              kind: "file",
              sources: [{ id: "s2", url: "https://v16m-default.tiktokcdn-us.com/p2.mp4", access: "direct", browser_fetch: "blocked" }],
            },
          },
        ],
      },
      {
        id: "p3",
        index: 3,
        type: "video",
        state: "ready",
        default: { variant_id: "mp4", source_id: "s3", url: "https://v1.pinimg.com/videos/mc/720p/p3.mp4" },
        variants: [
          {
            id: "mp4",
            label: "720p",
            state: "ready",
            metadata: { width: 720, height: 1280, extension: "mp4", has_audio: true },
            delivery: { kind: "file", sources: [{ id: "s3", url: "https://v1.pinimg.com/videos/mc/720p/p3.mp4" }] },
          },
        ],
      },
    ],
  };
  const storeMix = reactive({ resultData: mixedBatchData });
  const selMix = useVideoSelection({ videoStore: storeMix });
  selMix.reset();
  const htmlMixDisconnected = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: mixedBatchData,
          selection: selMix,
          locale: "en",
          extensionState: { connected: false, version: "", capabilities: [] },
        }),
    }),
  );
  assert.match(htmlMixDisconnected, /data-preaction-delivery-hint/);
  assert.match(htmlMixDisconnected, /1 referer-protected item/);
  assert.match(htmlMixDisconnected, /1 CORS-restricted item/);
  assert.match(htmlMixDisconnected, /data-preaction-install-cta/);

  // Once extension connects, referer-protected & CORS items are handled seamlessly -> batch warning clears
  const htmlMixConnected = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: mixedBatchData,
          selection: selMix,
          locale: "en",
          extensionState: {
            connected: true,
            version: "0.1.3",
            capabilities: ["direct_download", "dash_mux"],
          },
        }),
    }),
  );
  assert.doesNotMatch(htmlMixConnected, /data-preaction-delivery-hint/);

  // >500 MiB album with connected extension hands off cleanly via extension instead of failing ZIP card
  const origChrome = globalThis.chrome;
  const enqueuedUrls = [];
  globalThis.chrome = {
    runtime: {
      lastError: null,
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          cb({ ok: true, data: { version: "0.1.3", capabilities: ["direct_download", "dash_mux"] } });
          return;
        }
        if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
          enqueuedUrls.push(msg.payload?.url);
          cb({ ok: true, data: { taskId: `ext-${enqueuedUrls.length}` } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          cb({ ok: true, data: { status: "completed", loadedBytes: 100, totalBytes: 100 } });
          return;
        }
        cb({ ok: false, code: "UNSUPPORTED_ACTION" });
      },
    },
  };
  try {
    const twoHundredMiB = 200 * 1024 * 1024;
    const bigItems = [1, 2, 3].map((i) => ({
      id: `big-${i}`,
      type: "video",
      index: i,
      state: "ready",
      variants: [
        {
          id: "v0",
          state: "ready",
          metadata: { extension: "mp4", mime_type: "video/mp4" },
          delivery: {
            kind: "file",
            sources: [
              {
                id: "s0",
                url: `https://i.pinimg.com/originals/big-${i}.mp4`,
                size_bytes: twoHundredMiB,
              },
            ],
          },
        },
      ],
      default: { variant_id: "v0", source_id: "s0", url: `https://i.pinimg.com/originals/big-${i}.mp4` },
    }));
    const downloads = [];
    let nextId = 1;
    const store = {
      resultData: { platform: "pinterest", title: "Big Pin Album", items: bigItems },
      resultVersion: 1,
      downloads,
      addDownload(entry) {
        const id = nextId++;
        downloads.push({ id, ...entry });
        return id;
      },
      updateDownload(id, patch) {
        const row = downloads.find((d) => d.id === id);
        if (row) Object.assign(row, patch);
      },
      removeDownload(id) {
        const idx = downloads.findIndex((d) => d.id === id);
        if (idx >= 0) downloads.splice(idx, 1);
      },
    };
    const toasts = [];
    const dl = useMediaDownload({
      videoStore: store,
      showToast: (msg, type) => toasts.push({ msg, type }),
      selection: {
        currentVideo: { value: bigItems[0] },
        currentVideoUrl: { value: bigItems[0].default.url },
        currentSelection: { value: { variant_id: "v0", source_id: "s0" } },
        selectionFor: () => ({ variant_id: "v0", source_id: "s0" }),
        choose: () => {},
      },
      resolveItem: async (i) => i,
    });
    await dl.downloadVideosAsZip(bigItems);
    assert.equal(enqueuedUrls.length, 3, "connected extension must hand off all 3 items cleanly");
    assert.equal(
      downloads.some((d) => d.filename?.endsWith(".zip") && d.status === "failed"),
      false,
      "must not create a failed ZIP card when extension is connected",
    );
  } finally {
    if (origChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = origChrome;
  }
});

test("PR-3 [Web 403 Refresh]: refreshable() supports resource/pair/hls/segments while keeping strict file source_id guard; YouTube/TikTok resolveItem routes via extension helpers", async () => {
  const videoStore = reactive({
    resultData: {
      platform: "xiaohongshu",
      title: "Live & HLS",
      source_url: "https://www.xiaohongshu.com/explore/abc",
      items: [],
    },
    resultVersion: 1,
  });
  const helpers = createSnapshotHelpers({
    videoStore,
    selection: undefined,
    resolveItem: async (item) => item,
    apiContext: { apiOrigin: "https://snap.dokitool.com" },
    t: (k) => k,
  });

  const pairItem = {
    id: "lp-1",
    type: "live_photo",
    state: "ready",
    resolve_url: "/api/v1/resolve?url=https%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2Fabc",
    variants: [
      {
        id: "lp",
        state: "ready",
        delivery: {
          kind: "pair",
          resources: [
            { id: "img", role: "image", delivery: { kind: "file", sources: [{ id: "s1", url: "https://sns-webpic-qc.xhscdn.com/a.jpg" }] } },
            { id: "mov", role: "video", delivery: { kind: "file", sources: [{ id: "s2", url: "https://sns-video-bd.xhscdn.com/a.mov" }] } },
          ],
        },
      },
    ],
    default: { variant_id: "lp" },
  };
  assert.equal(
    helpers.refreshable({
      item: pairItem,
      choice: { variant_id: "lp" },
      resource: { id: "mov", role: "video" },
    }),
    true,
    "LivePhoto single resource must be refreshable",
  );
  assert.equal(
    helpers.refreshable({
      item: pairItem,
      choice: { variant_id: "lp" },
    }),
    true,
    "LivePhoto pair must be refreshable",
  );

  const hlsItem = {
    id: "hls-1",
    type: "video",
    state: "ready",
    resolve_url: "/api/v1/resolve?url=https%3A%2F%2Fv.douyin.com%2Fabc",
    variants: [
      {
        id: "hls-720",
        state: "ready",
        delivery: { kind: "hls", url: "https://media.test/master.m3u8" },
      },
    ],
    default: { variant_id: "hls-720" },
  };
  assert.equal(
    helpers.refreshable({ item: hlsItem, choice: { variant_id: "hls-720" } }),
    true,
    "HLS variant must be refreshable",
  );

  const fileWithoutSourceId = {
    id: "f-no-sid",
    type: "video",
    state: "ready",
    resolve_url: "/api/v1/resolve?url=https%3A%2F%2Fv.douyin.com%2Fabc",
    variants: [
      {
        id: "v0",
        state: "ready",
        delivery: { kind: "file", sources: [{ url: "https://media.test/v.mp4" }] },
      },
    ],
    default: { variant_id: "v0" },
  };
  assert.equal(
    helpers.refreshable({ item: fileWithoutSourceId, choice: { variant_id: "v0" } }),
    false,
    "file variant without source_id must remain non-refreshable to prevent guessed source swap",
  );

  // useVideoParser.resolveItem routes YouTube refresh via extension helper with ZERO /api/v1/resolve calls
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  let serverResolveCalls = 0;
  let extParseCalls = 0;
  globalThis.fetch = async (url) => {
    serverResolveCalls++;
    throw new Error(`unexpected server fetch for YouTube refresh: ${url}`);
  };
  globalThis.chrome = {
    runtime: {
      lastError: null,
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          cb({ ok: true, data: { version: "0.1.3", capabilities: ["youtube_parse", "direct_download", "youtube_mux"] } });
          return;
        }
        if (msg.type === "WEB_EXT_PARSE_YOUTUBE") {
          extParseCalls++;
          cb({
            ok: true,
            data: {
              media: {
                schema_version: "1.0",
                platform: "youtube",
                title: "Fresh YT",
                source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                items: [
                  {
                    id: "yt-1",
                    type: "video",
                    state: "ready",
                    variants: [
                      {
                        id: "mp4-360",
                        state: "ready",
                        delivery: {
                          kind: "file",
                          sources: [{ id: "s1", url: "https://rr1---sn-abc.googlevideo.com/videoplayback?fresh=1" }],
                        },
                      },
                    ],
                    default: { variant_id: "mp4-360", source_id: "s1" },
                  },
                ],
                extra: { youtube_helper: { status: "ready", provider: "extension", version: "0.1.3" } },
              },
            },
          });
          return;
        }
        cb({ ok: false, code: "UNSUPPORTED_ACTION" });
      },
    },
  };
  try {
    const parserStore = reactive({
      resultData: {
        platform: "youtube",
        source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        items: [],
      },
      resultVersion: 1,
      mergeWarnings: () => {},
    });
    const parser = useVideoParser({
      videoStore: parserStore,
      locale: ref("en"),
      showToast: () => {},
      onBeforeParse: () => {},
      onAfterParse: () => {},
    });
    const refreshed = await parser.resolveItem(
      {
        id: "yt-1",
        type: "video",
        state: "ready",
        variants: [],
      },
      undefined,
      { refreshUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    );
    assert.equal(extParseCalls, 1, "YouTube refresh must route through WEB_EXT_PARSE_YOUTUBE");
    assert.equal(serverResolveCalls, 0, "YouTube refresh must make ZERO server /api/v1/resolve calls");
    assert.equal(
      refreshed.variants[0].delivery.sources[0].url,
      "https://rr1---sn-abc.googlevideo.com/videoplayback?fresh=1",
    );

    // When extension is disconnected, YouTube refresh throws helper guidance with ZERO server calls
    delete globalThis.chrome;
    await assert.rejects(
      () =>
        parser.resolveItem(
          { id: "yt-1", type: "video", state: "ready", variants: [] },
          undefined,
          { refreshUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
        ),
      /DokiTool Chrome extension/i,
    );
    assert.equal(serverResolveCalls, 0, "disconnected YouTube refresh must still make ZERO server calls");
  } finally {
    globalThis.fetch = origFetch;
    if (origChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = origChrome;
  }
});

test("PR-3 [DownloadCard + downloadI18n]: stalled tasks are batch-cancellable and SW/session/bridge errors translate to EN with 0 CJK leaks", async () => {
  const transition = { setup: (_, { slots }) => () => slots.default?.() };
  const DownloadCard = await loadSfc(
    new URL("../src/components/DownloadCard.vue", import.meta.url),
    {
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        vue: { ...vue, Transition: transition, TransitionGroup: transition },
      },
    },
  );
  let cancelAllCalls = 0;
  const { renderer, root } = createHeadlessRenderer();
  const app = renderer.createApp({
    render: () =>
      h(DownloadCard, {
        locale: "en",
        downloads: [
          { id: 1, filename: "a.mp4", status: "downloading", progress: 40 },
          {
            id: 2,
            filename: "b.mp4",
            status: "downloading",
            observation: "stalled",
            progress: 12,
          },
        ],
        onCancelAll: () => {
          cancelAllCalls++;
        },
      }),
  });
  app.mount(root);
  await nextTick();
  const cancelAllBtn = descendants(
    root,
    (n) => "data-download-cancel-all" in n.props,
  )[0];
  assert.ok(cancelAllBtn, "1 downloading + 1 stalled task must show Cancel all button");
  cancelAllBtn.props.onClick();
  await nextTick();
  assert.equal(cancelAllCalls, 1);

  const { isWebTaskBatchCancellable } = await import(
    "../src/composables/download/taskControls.ts"
  );
  assert.equal(
    isWebTaskBatchCancellable({
      id: 2,
      filename: "b.mp4",
      status: "downloading",
      observation: "stalled",
    }),
    true,
    "isWebTaskBatchCancellable must include stalled tasks",
  );
  assert.equal(
    isWebTaskBatchCancellable({
      id: 3,
      filename: "c.mp4",
      status: "downloading",
      observation: "unknown",
    }),
    false,
    "isWebTaskBatchCancellable must still exclude unknown tasks",
  );

  // Verify ALL newly mapped SW/session/bridge/mediaContract error strings translate cleanly to EN with 0 CJK leaks
  const zhErrors = [
    "下载服务版本不兼容，请刷新页面后重试",
    "下载服务应答超时，状态未知；请勿重复启动，刷新后检查任务",
    "下载服务查询或注册超时",
    "下载服务安装失败",
    "下载服务激活超时",
    "下载服务未激活",
    "下载服务正在更新，请稍后重试",
    "当前浏览器不支持流式下载",
    "下载连接页面加载失败",
    "下载连接页面无效",
    "下载连接未受下载服务控制",
    "无法确认下载连接的控制关系",
    "下载连接页面加载超时",
    "下载连接已释放",
    "等待下载空位超过 2 分钟，请在其他下载结束后重试",
    "当前排队或进行中的下载过多，请稍后重试",
    "来源超过 45 秒没有返回数据，请重新下载",
    "浏览器未接收下载，请重试或手动打开源链接",
    "下载响应无效",
    "不支持并发分片下载",
    "分片校验失败，来源内容可能已变化",
    "分片未返回完整内容",
    "分片连接空闲超时",
    "下载连接空闲超时",
    "无法读取媒体内容，请重试",
    "该版本需要 dash、remux，当前暂不支持",
    "该版本所需来源已过期",
    "该版本缺少可用的完整资源",
    "分片响应异常（HTTP 403）",
    "来源返回异常（HTTP 502）",
  ];
  for (const zh of zhErrors) {
    const en = localizeDownloadError(zh, undefined, "en");
    assert.ok(en && en !== zh, `must translate zh error: ${zh}`);
    assert.equal(
      CJK_RE.test(en),
      false,
      `translated EN error must have 0 CJK chars: ${zh} -> ${en}`,
    );
  }
});

test("PR-3 [Web 403 Refresh - YouTube direct & mux]: youtube_direct auto-refreshes 1x on MEDIA_URL_EXPIRED and youtube_mux fails closed when refreshed media loses audio", async () => {
  const origChrome = globalThis.chrome;
  let enqueueAttempt = 0;
  const enqueuedPayloads = [];
  globalThis.chrome = {
    runtime: {
      lastError: null,
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          cb({
            ok: true,
            data: {
              version: "0.1.3",
              capabilities: ["direct_download", "youtube_mux", "youtube_parse"],
            },
          });
          return;
        }
        if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
          enqueueAttempt++;
          enqueuedPayloads.push(msg.payload);
          cb({ ok: true, data: { taskId: `yt-ext-${enqueueAttempt}` } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          const tid = msg.taskId || msg.payload?.taskId;
          if (tid === "yt-ext-1") {
            cb({
              ok: true,
              data: {
                status: "failed",
                errorCode: "MEDIA_URL_EXPIRED",
                error: "MEDIA_URL_EXPIRED",
              },
            });
            return;
          }
          cb({
            ok: true,
            data: {
              status: "completed",
              loadedBytes: 1024,
              totalBytes: 1024,
              totalIsExact: true,
            },
          });
          return;
        }
        cb({ ok: false, code: "UNSUPPORTED_ACTION" });
      },
    },
  };
  try {
    // 1. youtube_direct auto-refreshes once on MEDIA_URL_EXPIRED
    const ytDirectItem = {
      id: "yt-v1",
      type: "video",
      state: "ready",
      variants: [
        {
          id: "mp4-360",
          label: "360p",
          state: "ready",
          metadata: { width: 640, height: 360, extension: "mp4", mime_type: "video/mp4", has_audio: true },
          delivery: {
            kind: "file",
            sources: [
              { id: "s1", url: "https://rr1---sn-abc.googlevideo.com/videoplayback?exp=stale" },
            ],
          },
        },
      ],
      default: {
        variant_id: "mp4-360",
        source_id: "s1",
        url: "https://rr1---sn-abc.googlevideo.com/videoplayback?exp=stale",
      },
    };
    const ytDirectFresh = {
      ...ytDirectItem,
      variants: [
        {
          ...ytDirectItem.variants[0],
          delivery: {
            kind: "file",
            sources: [
              { id: "s1", url: "https://rr1---sn-abc.googlevideo.com/videoplayback?exp=fresh" },
            ],
          },
        },
      ],
      default: {
        variant_id: "mp4-360",
        source_id: "s1",
        url: "https://rr1---sn-abc.googlevideo.com/videoplayback?exp=fresh",
      },
    };
    let resolveCount = 0;
    const downloads = [];
    let nextId = 1;
    const store = {
      resultData: {
        platform: "youtube",
        title: "YT Direct",
        source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        items: [ytDirectItem],
        extra: { youtube_helper: { status: "ready", provider: "extension", version: "0.1.3" } },
      },
      resultVersion: 1,
      downloads,
      addDownload(entry) {
        const id = nextId++;
        downloads.push({ id, ...entry });
        return id;
      },
      updateDownload(id, patch) {
        const row = downloads.find((d) => d.id === id);
        if (row) Object.assign(row, patch);
      },
      removeDownload(id) {
        const idx = downloads.findIndex((d) => d.id === id);
        if (idx >= 0) downloads.splice(idx, 1);
      },
    };
    const dl = useMediaDownload({
      videoStore: store,
      showToast: () => {},
      selection: {
        currentVideo: { value: ytDirectItem },
        currentVideoUrl: { value: ytDirectItem.default.url },
        currentSelection: { value: { variant_id: "mp4-360", source_id: "s1" } },
        selectionFor: () => ({ variant_id: "mp4-360", source_id: "s1" }),
        choose: () => {},
      },
      resolveItem: async () => {
        resolveCount++;
        return ytDirectFresh;
      },
    });
    await dl.downloadMainVideo();
    // Wait for bridge poll + 1x auto-refresh to settle
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      downloads[0]?.status !== "completed" &&
      downloads[0]?.status !== "failed"
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(resolveCount, 1, "youtube_direct must auto-refresh once on MEDIA_URL_EXPIRED");
    assert.equal(downloads[0]?.status, "completed");
    assert.equal(enqueuedPayloads.length, 2);
    assert.match(enqueuedPayloads[1]?.url || "", /exp=fresh/);

    // 2. youtube_mux refresh fails closed if refreshed media loses audio pair
    enqueueAttempt = 0;
    enqueuedPayloads.length = 0;
    const ytMuxItem = {
      id: "yt-mux-1",
      type: "video",
      state: "ready",
      variants: [
        {
          id: "avc-1080",
          label: "1080p",
          state: "ready",
          metadata: {
            width: 1920,
            height: 1080,
            extension: "mp4",
            mime_type: "video/mp4",
            video_codec: "avc1.640028",
            has_audio: false,
          },
          delivery: {
            kind: "file",
            sources: [
              { id: "v1", url: "https://rr1---sn-abc.googlevideo.com/videoplayback?v=stale" },
            ],
          },
        },
        {
          id: "m4a-128",
          label: "Audio",
          state: "ready",
          metadata: {
            extension: "m4a",
            mime_type: "audio/mp4",
            audio_codec: "mp4a.40.2",
            has_audio: true,
          },
          delivery: {
            kind: "file",
            sources: [
              { id: "a1", url: "https://rr1---sn-abc.googlevideo.com/videoplayback?a=stale" },
            ],
          },
        },
      ],
      default: { variant_id: "avc-1080", source_id: "v1" },
    };
    const ytMuxRefreshedNoAudio = {
      ...ytMuxItem,
      variants: [ytMuxItem.variants[0]], // audio track missing after refresh!
    };
    const downloads2 = [];
    let nextId2 = 1;
    const store2 = {
      resultData: {
        platform: "youtube",
        title: "YT Mux",
        source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        items: [ytMuxItem],
        extra: { youtube_helper: { status: "ready", provider: "extension", version: "0.1.3" } },
      },
      resultVersion: 1,
      downloads: downloads2,
      addDownload(entry) {
        const id = nextId2++;
        downloads2.push({ id, ...entry });
        return id;
      },
      updateDownload(id, patch) {
        const row = downloads2.find((d) => d.id === id);
        if (row) Object.assign(row, patch);
      },
      removeDownload(id) {
        const idx = downloads2.findIndex((d) => d.id === id);
        if (idx >= 0) downloads2.splice(idx, 1);
      },
    };
    const dl2 = useMediaDownload({
      videoStore: store2,
      showToast: () => {},
      selection: {
        currentVideo: { value: ytMuxItem },
        currentVideoUrl: { value: ytMuxItem.variants[0].delivery.sources[0].url },
        currentSelection: { value: { variant_id: "avc-1080", source_id: "v1" } },
        selectionFor: () => ({ variant_id: "avc-1080", source_id: "v1" }),
        choose: () => {},
      },
      resolveItem: async (_item, _sig, opts) => {
        opts?.onRefreshedMedia?.({
          schema_version: "1.0",
          platform: "youtube",
          title: "YT Mux",
          items: [ytMuxRefreshedNoAudio],
          attachments: [],
        });
        return ytMuxRefreshedNoAudio;
      },
    });
    await dl2.downloadMainVideo();
    const deadline2 = Date.now() + 5000;
    while (
      Date.now() < deadline2 &&
      downloads2[0]?.status !== "completed" &&
      downloads2[0]?.status !== "failed"
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(downloads2[0]?.status, "failed", "youtube_mux refresh missing audio must fail closed");
    assert.equal(enqueuedPayloads.length, 1, "must NOT re-enqueue silent video-only fallback when audio disappears");
  } finally {
    if (origChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = origChrome;
  }
});
