import test from "node:test";
import assert from "node:assert/strict";
import * as vue from "vue";
import { renderToString } from "vue/server-renderer";
import { loadSfc } from "./helpers/loadSfc.mjs";
import {
  analyzeBatchMedia,
  pickPrimaryBatchItem,
} from "../src/core/batchMediaHelpers.ts";
import { createPublicDownloadActions } from "../src/composables/download/archive.ts";
import {
  resolveExecutionPlan,
  formatPreActionNoticeMessage,
} from "../src/core/media/executionPlanner.ts";
import { createExtensionBridgeRunner } from "../src/composables/download/extensionBridgeRunner.ts";
import { invalidateExtensionPingCache } from "../src/services/extensionBridge.ts";
import { useBatchParser } from "../src/composables/useBatchParser.ts";
import { useVideoParser } from "../src/composables/useVideoParser.ts";
import { useVideoSelection } from "../src/composables/useVideoSelection.ts";
import { useMediaDownload } from "../src/composables/useMediaDownload.ts";
import { createRateLimitPacer } from "../src/core/rateLimitPacer.ts";
import {
  EXTENSION_DECLARED_PERMISSIONS,
  detectDesktopGuideOs,
} from "../src/core/extensionPermissions.ts";
import { EXTENSION_DNR_RULE_IDS } from "../src/extension/dnrRules.ts";
import "../src/utils/extendedIconPaths.ts";

const { createRenderer, createSSRApp, h, markRaw, nextTick, reactive, ref } = vue;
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
      focus() {},
      select() {},
      scrollIntoView() {},
      getRootNode() { return null; },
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
    parentNode: (node) => node?.parent ?? null,
    nextSibling: (node) => {
      if (!node?.parent) return null;
      const idx = node.parent.children.indexOf(node);
      return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null;
    },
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
      if (!child?.parent) return;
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

function makeDownloadHarness(overrides = {}) {
  const enqueued = [];
  const archived = [];
  const toasts = [];
  const actions = createPublicDownloadActions({
    videoStore: { resultData: null, resultVersion: 1, downloads: [] },
    selection: {
      list: { value: [] },
      visibleList: { value: [] },
      currentVideo: { value: null },
      getBatchVideos: () => [],
      selectionFor: () => null,
    },
    apiContext: { apiOrigin: "https://snap.dokitool.com" },
    getLocale: overrides.getLocale ?? (() => "en"),
    t: (k) => k,
    showToast: (msg, type) => toasts.push({ msg, type }),
    snapshotItem: (item, choice) => ({
      item,
      choice,
      version: 1,
      title: item.title || "x",
      platform: "x",
      selectionKey: item.id,
    }),
    snapshotFromMedia: (media, item, choice, ver) => ({
      item,
      choice,
      version: ver,
      title: media.title || "x",
      platform: media.platform || "x",
      selectionKey: `${ver}:${item.id}`,
    }),
    enqueueItem:
      overrides.enqueueItem ??
      (async (snap, _retry, _refresh, opts) => {
        enqueued.push({ id: snap.item.id, state: snap.item.state, choice: snap.choice, opts });
        return true;
      }),
    archiveItems:
      overrides.archiveItems ??
      (async (snaps, zipName) => {
        archived.push({ zipName, ids: snaps.map((s) => s.item.id) });
      }),
    downloadFile: async () => {},
  });
  return { actions, enqueued, archived, toasts };
}

test("Area A1: mixed video+image and multi-P video works deliver all ready items across single-card & extensionOnly without dropping N-1", async () => {
  const mixedMedia = {
    platform: "x",
    content_id: "mix-42",
    title: "Mixed Showcase",
    default_item_id: "v-1",
    items: [
      {
        id: "v-1",
        type: "video",
        state: "ready",
        default: { variant_id: "vv-1", source_id: "s-1", url: "https://video.twimg.com/v1.mp4" },
        variants: [
          {
            id: "vv-1",
            state: "ready",
            label: "1080p",
            metadata: { extension: "mp4", has_audio: true, height: 1080 },
            delivery: {
              kind: "file",
              sources: [{ id: "s-1", url: "https://video.twimg.com/v1.mp4", browser_fetch: "allowed" }],
            },
          },
        ],
      },
      {
        id: "img-2",
        type: "image",
        state: "ready",
        default: { variant_id: "vi-2", source_id: "s-2", url: "https://pbs.twimg.com/media/img2.jpg" },
        variants: [
          {
            id: "vi-2",
            state: "ready",
            label: "orig",
            metadata: { extension: "jpg" },
            delivery: {
              kind: "file",
              sources: [{ id: "s-2", url: "https://pbs.twimg.com/media/img2.jpg", browser_fetch: "allowed" }],
            },
          },
        ],
      },
      {
        id: "img-3",
        type: "image",
        state: "ready",
        default: { variant_id: "vi-3", source_id: "s-3", url: "https://pbs.twimg.com/media/img3.jpg" },
        variants: [
          {
            id: "vi-3",
            state: "ready",
            label: "orig",
            metadata: { extension: "jpg" },
            delivery: {
              kind: "file",
              sources: [{ id: "s-3", url: "https://pbs.twimg.com/media/img3.jpg", browser_fetch: "allowed" }],
            },
          },
        ],
      },
    ],
  };

  const analysis = analyzeBatchMedia(mixedMedia, {
    extensionConnected: true,
    extensionCapabilities: ["direct_download"],
  });
  assert.equal(analysis.primaryKind, "mixed");
  assert.equal(analysis.readyItemCount, 3);
  assert.equal(analysis.unavailableItemCount, 0);
  assert.equal(analysis.extensionEligibleCount, 3);
  assert.equal(analysis.canExtensionDownload, true);
  assert.equal(analysis.exportResources.length, 3);
  assert.deepEqual(Object.keys(analysis.itemSelections).sort(), ["img-2", "img-3", "v-1"]);

  // Single-card download delivers all 3 items
  const hSingle = makeDownloadHarness();
  let singleOutcome = null;
  const okSingle = await hSingle.actions.downloadExternalMedia(mixedMedia, {
    selection: analysis.primarySelection,
    itemSelections: analysis.itemSelections,
    preferExtensionDirect: true,
    onOutcome: (o) => { singleOutcome = o; },
  });
  assert.equal(okSingle, true);
  assert.deepEqual(hSingle.enqueued.map((e) => e.id), ["v-1", "img-2", "img-3"]);
  assert.equal(singleOutcome.queuedCount, 3);
  assert.equal(singleOutcome.skippedUnavailableCount, 0);

  // Send All to Extension (`extensionOnly: true`) also delivers all 3 items with per-item selections
  const hExt = makeDownloadHarness();
  let extOutcome = null;
  const okExt = await hExt.actions.downloadExternalMedia(mixedMedia, {
    selection: analysis.primarySelection,
    itemSelections: analysis.itemSelections,
    preferExtensionDirect: true,
    extensionOnly: true,
    onOutcome: (o) => { extOutcome = o; },
  });
  assert.equal(okExt, true);
  assert.deepEqual(hExt.enqueued.map((e) => e.id), ["v-1", "img-2", "img-3"]);
  assert.equal(hExt.enqueued[1].choice.variant_id, "vi-2");
  assert.equal(extOutcome.queuedCount, 3);
  assert.equal(extOutcome.skippedLivePhotoCount, 0);
});

test("Area A2/A3: Live Photo skip is explicitly reported via onOutcome; unavailable items cannot enqueue and partial-unavailable picks ready item", async () => {
  // 1) Mixed image + live_photo under extensionOnly reports exact skippedLivePhotoCount
  const liveAlbum = {
    platform: "douyin",
    content_id: "alb-lp-1",
    title: "Live Album",
    default_item_id: "img-1",
    items: [
      {
        id: "img-1",
        type: "image",
        state: "ready",
        default: { variant_id: "v1", source_id: "s1", url: "https://p3-sign.douyinpic.com/1.jpg" },
        variants: [{ id: "v1", state: "ready", delivery: { kind: "file", sources: [{ id: "s1", url: "https://p3-sign.douyinpic.com/1.jpg", browser_fetch: "allowed" }] } }],
      },
      {
        id: "lp-2",
        type: "live_photo",
        state: "ready",
        default: { variant_id: "vp" },
        variants: [{ id: "vp", state: "ready", delivery: { kind: "pair", resources: [{ id: "r1", role: "image", delivery: { kind: "file", sources: [{ id: "si", url: "https://p3-sign.douyinpic.com/2.jpg" }] } }, { id: "r2", role: "motion", delivery: { kind: "file", sources: [{ id: "sm", url: "https://v26-web.douyinvod.com/2.mp4" }] } }] } }],
      },
    ],
  };
  const hLp = makeDownloadHarness();
  let lpOutcome = null;
  const okLp = await hLp.actions.downloadExternalMedia(liveAlbum, {
    preferExtensionDirect: true,
    extensionOnly: true,
    onOutcome: (o) => { lpOutcome = o; },
  });
  assert.equal(okLp, true);
  assert.deepEqual(hLp.enqueued.map((e) => e.id), ["img-1"]);
  assert.equal(lpOutcome.queuedCount, 1);
  assert.equal(lpOutcome.skippedLivePhotoCount, 1);

  // 2) Fully unavailable post returns false, enqueues 0 items, and shows warning toast
  const allUnavail = {
    platform: "douyin",
    content_id: "unavail-only",
    title: "Deleted Post",
    default_item_id: "u-1",
    items: [{ id: "u-1", type: "video", state: "unavailable", unavailable_reason: "deleted" }],
  };
  const unavailAnalysis = analyzeBatchMedia(allUnavail, { extensionConnected: false, extensionCapabilities: [] });
  assert.equal(unavailAnalysis.deliveryMode, "unavailable");
  assert.equal(unavailAnalysis.readyItemCount, 0);
  assert.equal(unavailAnalysis.unavailableItemCount, 1);

  const hUnavail = makeDownloadHarness();
  let unavailOutcome = null;
  const okUnavail = await hUnavail.actions.downloadExternalMedia(allUnavail, {
    onOutcome: (o) => { unavailOutcome = o; },
  });
  assert.equal(okUnavail, false);
  assert.equal(hUnavail.enqueued.length, 0);
  assert.equal(unavailOutcome.skippedUnavailableCount, 1);
  assert.equal(hUnavail.toasts.length, 1);
  assert.equal(hUnavail.toasts[0].type, "warning");

  // 3) Partial unavailable (`default_item_id` or `items[0]` unavailable, `items[1]` ready)
  const partialUnavail = {
    platform: "douyin",
    content_id: "partial-ok",
    title: "Partial Post",
    default_item_id: "u-0",
    items: [
      { id: "u-0", type: "video", state: "unavailable", unavailable_reason: "deleted" },
      {
        id: "v-1",
        type: "video",
        state: "ready",
        default: { variant_id: "vv-1", source_id: "s-1", url: "https://v26-web.douyinvod.com/ok.mp4" },
        variants: [{ id: "vv-1", state: "ready", delivery: { kind: "file", sources: [{ id: "s-1", url: "https://v26-web.douyinvod.com/ok.mp4", browser_fetch: "allowed" }] } }],
      },
    ],
  };
  assert.equal(pickPrimaryBatchItem(partialUnavail)?.id, "v-1");
  const partialAnalysis = analyzeBatchMedia(partialUnavail, { extensionConnected: false, extensionCapabilities: [] });
  assert.equal(partialAnalysis.primaryItem?.id, "v-1");
  assert.equal(partialAnalysis.readyItemCount, 1);
  assert.equal(partialAnalysis.unavailableItemCount, 1);
  assert.equal(partialAnalysis.deliveryMode, "direct_web");

  const hPartial = makeDownloadHarness();
  let partialOutcome = null;
  const okPartial = await hPartial.actions.downloadExternalMedia(partialUnavail, {
    selection: partialAnalysis.primarySelection,
    itemSelections: partialAnalysis.itemSelections,
    onOutcome: (o) => { partialOutcome = o; },
  });
  assert.equal(okPartial, true);
  assert.deepEqual(hPartial.enqueued.map((e) => ({ id: e.id, vid: e.choice?.variant_id })), [{ id: "v-1", vid: "vv-1" }]);
  assert.equal(partialOutcome.queuedCount, 1);
  assert.equal(partialOutcome.skippedUnavailableCount, 1);
});

test("Area A4: Mobile YouTube & TikTok preserve HELPER_REQUIRED / UPSTREAM_BLOCKED and relocalize cleanly across ZH <-> EN", async () => {
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148 Safari/604.1",
      maxTouchPoints: 5,
    },
  });
  try {
    // 1) Batch parser on mobile
    let clock = 1000;
    const locale = ref("zh-CN");
    const batch = useBatchParser({
      locale,
      extensionState: ref({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
      pacer: createRateLimitPacer({ interItemGapMs: 0, now: () => clock, sleep: async (ms) => { clock += ms; } }),
      now: () => clock,
      pingExtension: async () => ({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
      fetchParse: async () => {
        const err = Object.assign(new Error("Upstream blocked"), { code: "UPSTREAM_BLOCKED", status: 403 });
        throw err;
      },
    });
    batch.startBatch("https://youtu.be/dQw4w9WgXcQ\nhttps://www.tiktok.com/@demo/video/7400000000000000001");
    for (let i = 0; i < 60 && batch.isRunning.value; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(batch.items.value[0].errorCode, "HELPER_REQUIRED");
    assert.equal(batch.items.value[0].errorRetryable, false);
    assert.equal(batch.items.value[1].errorCode, "UPSTREAM_BLOCKED");
    assert.equal(batch.items.value[1].errorRetryable, false);
    assert.match(batch.items.value[0].errorMessage, /桌面端/);

    // Switch locale live to English -> both errors relocalize with ZERO CJK leaks
    locale.value = "en";
    await nextTick();
    assert.equal(CJK_RE.test(batch.items.value[0].errorMessage), false);
    assert.equal(CJK_RE.test(batch.items.value[1].errorMessage), false);
    assert.match(batch.items.value[0].errorMessage, /desktop Chrome\/Edge/i);
    assert.match(batch.items.value[1].errorMessage, /desktop Chrome\/Edge/i);

    // 2) Single-link useVideoParser on mobile YouTube -> HELPER_REQUIRED + live ZH/EN switch
    const singleLocale = ref("zh-CN");
    const store = reactive({ resultData: null, resultVersion: 0, setResult(m) { this.resultData = m; }, clearResult() { this.resultData = null; } });
    const parser = useVideoParser({
      videoStore: store,
      locale: singleLocale,
      showToast: () => {},
      pingExtension: async () => ({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
    });
    parser.inputUrl.value = "https://youtu.be/dQw4w9WgXcQ";
    await parser.parseVideo();
    assert.equal(parser.parseErrorCode.value, "HELPER_REQUIRED");
    assert.equal(parser.parseErrorRetryable.value, false);
    assert.match(parser.parseError.value, /桌面端/);
    singleLocale.value = "en";
    await nextTick();
    assert.equal(CJK_RE.test(parser.parseError.value), false);
    assert.match(parser.parseError.value, /desktop Chrome\/Edge/i);
  } finally {
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    else delete globalThis.navigator;
  }
});


test("Area A5: BatchParsePage UI disables unavailable cards, discloses skipped Live Photos honestly, and discloses omitted/protected export links", async () => {
  const BatchParsePage = await loadSfc(
    new URL("../src/components/BatchParsePage.vue", import.meta.url),
    {
      resolve: (spec) =>
        spec.endsWith("/apiConfig") ? { apiConfig: { baseUrl: "" } } : undefined,
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "../utils/clipboard": { copyTextToClipboard: async () => true },
      },
    },
  );
  const { renderer, root } = createHeadlessRenderer();
  const toasts = [];
  const dispatched = [];
  const locale = ref("en");
  const isMobile = ref(false);
  const extState = ref({
    connected: true,
    version: "0.1.19",
    extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
    capabilities: ["direct_download", "dash_mux", "hls_download"],
    useSaveFilePicker: false,
  });

  // Mount component with an unavailable card & a live-photo mixed album card by injecting via fetch
  const origFetch = globalThis.fetch;
  const origDocumentCtor = globalThis.Document;
  const origShadowRootCtor = globalThis.ShadowRoot;
  if (typeof globalThis.Document === "undefined") {
    globalThis.Document = class MockDocument {};
  }
  if (typeof globalThis.ShadowRoot === "undefined") {
    globalThis.ShadowRoot = class MockShadowRoot {};
  }
  globalThis.fetch = async (url) => {
    const raw = String(url);
    if (raw.includes("unavail-case")) {
      return new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "OK",
          data: {
            platform: "douyin",
            content_id: "unavail-case",
            source_url: "https://v.douyin.com/unavail-case/",
            title: "Removed Clip",
            items: [
              {
                id: "u-1",
                type: "video",
                state: "unavailable",
                default: null,
                default_unavailable_reason: "unavailable",
                error: { code: "NOT_FOUND", message: "deleted" },
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        schema_version: "1.0",
        code: "OK",
        data: {
          platform: "douyin",
          content_id: "lp-mix-case",
          source_url: "https://x.com/demo/status/1800000000000000001",
          title: "Album With Live",
          default_item_id: "i-1",
          items: [
            {
              id: "i-1",
              type: "image",
              state: "ready",
              default: { variant_id: "v1", source_id: "s1", url: "https://p3-sign.douyinpic.com/a.jpg" },
              variants: [
                {
                  id: "v1",
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "s1",
                        url: "https://p3-sign.douyinpic.com/a.jpg",
                        access: "direct",
                        browser_fetch: "blocked",
                      },
                    ],
                  },
                },
              ],
            },
            {
              id: "lp-2",
              type: "live_photo",
              state: "ready",
              default: null,
              default_unavailable_reason: "processing_required",
              variants: [
                {
                  id: "vp",
                  delivery: {
                    kind: "pair",
                    resources: [
                      {
                        id: "r1",
                        role: "image",
                        delivery: {
                          kind: "file",
                          sources: [
                            {
                              id: "si",
                              url: "https://p3-sign.douyinpic.com/b.jpg",
                              access: "direct",
                              browser_fetch: "allowed",
                            },
                          ],
                        },
                      },
                      {
                        id: "r2",
                        role: "motion",
                        delivery: {
                          kind: "file",
                          sources: [
                            {
                              id: "sm",
                              url: "https://v26-web.douyinvod.com/b.mp4",
                              access: "direct",
                              browser_fetch: "allowed",
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const app = renderer.createApp({
      render: () =>
        h(BatchParsePage, {
          locale: locale.value,
          isMobile: isMobile.value,
          extensionState: extState.value,
          initialBatchInput:
            "https://v.douyin.com/unavail-case/\nhttps://x.com/demo/status/1800000000000000001",
          onShowToast: (msg, type) => toasts.push({ msg, type }),
          onDownloadBatchMedia: (payload) => {
            dispatched.push(payload);
            if (payload.extensionOnly) {
              payload.onOutcome?.({
                totalItems: 2,
                readyItems: 2,
                queuedCount: 1,
                skippedLivePhotoCount: 1,
                skippedUnavailableCount: 0,
                skippedUnsupportedCount: 0,
                viaZip: false,
              });
              payload.onDone?.(true);
            }
          },
        }),
    });
    app.mount(root);
    await nextTick();

    const startBtn = descendants(root, (n) => n.props?.["data-batch-start-btn"] !== undefined)[0];
    assert.ok(startBtn, "start button rendered");
    startBtn.props.onClick();
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 15));
      await nextTick();
      const cards = descendants(root, (n) => n.props?.["data-batch-item-status"] === "success");
      if (cards.length === 2) break;
    }

    // 1) Unavailable card has disabled download button & unavailable note
    const downloadBtns = descendants(root, (n) => n.props?.["data-batch-item-download"] !== undefined);
    assert.equal(downloadBtns.length, 2);
    assert.equal(downloadBtns[0].props.disabled, true);
    assert.match(textOf(downloadBtns[0]), /Unavailable/);

    // 2) Send All to Extension reports skipped Live Photo as info toast (NOT green success)
    const sendAllBtn = descendants(root, (n) => n.props?.["data-batch-send-all-ext"] !== undefined)[0];
    assert.ok(sendAllBtn, "send-all button rendered");
    await sendAllBtn.props.onClick();
    await nextTick();
    const extToast = toasts.find((t) => /Live Photo/i.test(t.msg));
    assert.ok(extToast, "must disclose skipped Live Photo in toast");
    assert.equal(extToast.type, "info", "partial Live Photo skip must never masquerade as green success");
    assert.equal(CJK_RE.test(extToast.msg), false);

    // 3) Copy Direct URLs on multi-resource card has plural label and discloses Referer-protected link
    const copyBtns = descendants(root, (n) => n.props?.["data-batch-item-copy-direct"] !== undefined);
    assert.equal(copyBtns.length, 1);
    assert.match(textOf(copyBtns[0]), /Copy 3 Direct URLs/);
    await copyBtns[0].props.onClick();
    await nextTick();
    const copyToast = toasts.find((t) => /Referer-protected/i.test(t.msg));
    assert.ok(copyToast, "must disclose Referer-protected links on Copy Direct URLs");
    assert.equal(copyToast.type, "info");

    app.unmount();
  } finally {
    globalThis.fetch = origFetch;
    if (origDocumentCtor === undefined) delete globalThis.Document;
    else globalThis.Document = origDocumentCtor;
    if (origShadowRootCtor === undefined) delete globalThis.ShadowRoot;
    else globalThis.ShadowRoot = origShadowRootCtor;
  }
});

test("Area B1/B2: executionPlanner emits preActionNotice for browserFetchBlocked & non-YT split mux, and extensionBridgeRunner preflights dash_mux & handles UNSUPPORTED_ACTION", async () => {
  const noExt = {
    extensionConnected: false,
    extensionVersion: "",
    extensionCapabilities: [],
    swMultiRangeAvailable: true,
  };
  const dashMuxExt = {
    extensionConnected: true,
    extensionVersion: "0.1.19",
    extensionCapabilities: ["dash_mux", "direct_download"],
    swMultiRangeAvailable: true,
  };

  // B1: browserFetchBlocked emits preActionNotice
  const blockedPlan = resolveExecutionPlan(
    { deliveryKind: "file", browserFetchBlocked: true, whitelistedForExtension: true },
    noExt,
  );
  assert.equal(blockedPlan.preActionNotice, "extension_direct_required");

  // B1: Non-YouTube split mux uses dash_mux when connected, and discloses extension_mux_required when absent
  const igNoExt = resolveExecutionPlan(
    { deliveryKind: "file", hasSplitMuxPair: true, requiresClientSession: false, whitelistedForExtension: true },
    noExt,
  );
  assert.equal(igNoExt.canDownload, true);
  assert.equal(igNoExt.requiresUpgradeNotice, true);
  assert.equal(igNoExt.preActionNotice, "extension_mux_required");

  const igWithExt = resolveExecutionPlan(
    { deliveryKind: "file", hasSplitMuxPair: true, requiresClientSession: false, whitelistedForExtension: true },
    dashMuxExt,
  );
  assert.equal(igWithExt.channel, "extension_mux");
  assert.equal(igWithExt.usesExtension, true);

  // Mobile vs desktop pre-action notice localization (ZH & EN, zero CJK in EN)
  for (const kind of ["cors_manual_save", "extension_direct_required", "extension_mux_required", "extension_hls_required", "hls_browser_cors_notice"]) {
    const enMobile = formatPreActionNoticeMessage(kind, "en", { isMobile: true, whitelistedForExtension: true });
    const zhMobile = formatPreActionNoticeMessage(kind, "zh-CN", { isMobile: true, whitelistedForExtension: true });
    assert.match(enMobile, /desktop Chrome\/Edge/i);
    assert.equal(CJK_RE.test(enMobile), false);
    assert.match(zhMobile, /桌面端/);
  }

  // B2: extensionBridgeRunner verifies dash_mux capability & surfaces toast_install_ext_mux + onRequireExtension
  const prevChrome = globalThis.chrome;
  try {
    // Subcase 1: No extension installed
    delete globalThis.chrome;
    invalidateExtensionPingCache();
    let reqCalls = 0;
    const toasts1 = [];
    const dlMap1 = new Map();
    let id1 = 1;
    const runner1 = createExtensionBridgeRunner({
      videoStore: {
        addDownload: (init) => { const id = id1++; dlMap1.set(id, { id, ...init }); return id; },
        updateDownload: (id, patch) => { dlMap1.set(id, { ...(dlMap1.get(id) || { id }), ...patch }); },
      },
      apiContext: { apiOrigin: "https://snap.dokitool.com" },
      getLocale: () => "en",
      t: (k) => k,
      showToast: (msg, type) => toasts1.push({ msg, type }),
      onRequireExtension: () => { reqCalls += 1; },
      taskFor: (id) => dlMap1.get(id),
      ownsTask: (id, ctrl) => dlMap1.get(id)?.abortController === ctrl,
      selectionInFlight: () => false,
      selectionBusyNotice: () => {},
      refreshable: () => false,
      refreshSnapshotItem: async () => { throw new Error("unused"); },
      fileTaskSelections: new Map(),
      videoRetries: new Map(),
      enqueueItem: async () => false,
      downloadFile: async () => {},
    });
    const muxSnapshot = {
      version: 1,
      platform: "bilibili",
      title: "Bili 1080P",
      item: {
        id: "v1",
        type: "video",
        state: "ready",
        default: { variant_id: "mux1" },
        variants: [{
          id: "mux1",
          state: "ready",
          delivery: {
            kind: "mux",
            output_container: "mp4",
            resources: [
              { id: "v", role: "video", delivery: { kind: "file", sources: [{ id: "vs1", url: "https://upos-sz-mirrorcos.bilivideo.com/v.m4s" }] } },
              { id: "a", role: "audio", delivery: { kind: "file", sources: [{ id: "as1", url: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s" }] } },
            ],
          },
        }],
      },
      choice: { variant_id: "mux1" },
    };
    const ok1 = await runner1.tryHandleExtensionBridgeEnqueue(muxSnapshot);
    assert.equal(ok1, false);
    assert.equal(reqCalls, 1);
    assert.equal(dlMap1.get(1)?.errorMessage?.key, "toast_install_ext_mux");
    assert.equal(toasts1[0]?.type, "warning");

    // Subcase 2: Connected outdated extension returning UNSUPPORTED_ACTION on enqueue -> upgrade flow
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          if (msg.type === "WEB_EXT_PING") {
            cb({ ok: true, data: { version: "0.0.9", extensionId: "ihamkldlkdibleacagiejklpfofapkpo", capabilities: ["dash_mux"] } });
            return;
          }
          if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
            cb({ ok: false, code: "UNSUPPORTED_ACTION", error: "unsupported" });
            return;
          }
          cb({ ok: true, data: {} });
        },
      },
    };
    invalidateExtensionPingCache();
    let reqCalls2 = 0;
    const dlMap2 = new Map();
    let id2 = 1;
    const runner2 = createExtensionBridgeRunner({
      videoStore: {
        addDownload: (init) => { const id = id2++; dlMap2.set(id, { id, ...init }); return id; },
        updateDownload: (id, patch) => { dlMap2.set(id, { ...(dlMap2.get(id) || { id }), ...patch }); },
      },
      apiContext: { apiOrigin: "https://snap.dokitool.com" },
      getLocale: () => "en",
      t: (k) => k,
      showToast: () => {},
      onRequireExtension: () => { reqCalls2 += 1; },
      taskFor: (id) => dlMap2.get(id),
      ownsTask: (id, ctrl) => dlMap2.get(id)?.abortController === ctrl,
      selectionInFlight: () => false,
      selectionBusyNotice: () => {},
      refreshable: () => false,
      refreshSnapshotItem: async () => { throw new Error("unused"); },
      fileTaskSelections: new Map(),
      videoRetries: new Map(),
      enqueueItem: async () => false,
      downloadFile: async () => {},
    });
    const ok2 = await runner2.tryHandleExtensionBridgeEnqueue(muxSnapshot);
    assert.equal(ok2, false);
    assert.equal(reqCalls2, 1);
    assert.equal(dlMap2.get(1)?.extErrorCode, "UNSUPPORTED_ACTION");
    assert.equal(dlMap2.get(1)?.statusMessage?.key, "status_ext_outdated");
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    invalidateExtensionPingCache();
  }
});

test("Area B3/B4: ResultSection surfaces pre-action split-mux/upgrade CTA and mobile desktop-only framing; HeroSection classifies HELPER_REQUIRED in ZH & EN", async () => {
  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      resolve: (spec) =>
        spec.endsWith("/apiConfig") ? { apiConfig: { baseUrl: "" } } : undefined,
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "../AppIcon.vue": { default: { render: () => h("i") } },
        "../utils/extendedIconPaths": {},
      },
    },
  );
  const igSplitMedia = {
    schema_version: "1.0",
    platform: "instagram",
    content_id: "ig-split-1",
    title: "IG HD Reel",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: { variant_id: "hd-silent", source_id: "s1", url: "https://scontent.cdninstagram.com/v.mp4" },
        variants: [
          {
            id: "hd-silent",
            state: "ready",
            label: "1080p",
            metadata: { extension: "mp4", width: 1080, height: 1920, has_audio: false, video_codec: "avc1" },
            delivery: { kind: "file", sources: [{ id: "s1", url: "https://scontent.cdninstagram.com/v.mp4", browser_fetch: "allowed" }] },
          },
        ],
      },
    ],
    attachments: [
      {
        id: "mux-audio-v1",
        role: "background_audio",
        title: "Original Audio (M4A)",
        resource: {
          id: "aud-1",
          role: "audio",
          metadata: { extension: "m4a", audio_codec: "mp4a.40.2" },
          delivery: { kind: "file", sources: [{ id: "as1", url: "https://scontent.cdninstagram.com/a.m4a", browser_fetch: "allowed" }] },
        },
      },
    ],
  };

  // 1) Outdated connected extension (lacking dash_mux) renders Upgrade extension CTA
  const store1 = reactive({ resultData: igSplitMedia, resultVersion: 1, resolvingItems: new Set() });
  const sel1 = useVideoSelection({ videoStore: store1 });
  sel1.reset();
  const outdatedHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: igSplitMedia,
          resultVersion: 1,
          locale: "en",
          isMobile: false,
          selection: sel1,
          formatNumber: String,
          formatDuration: String,
          extensionState: { connected: true, version: "0.0.9", extensionId: "x", capabilities: ["direct_download"] },
          latestExtensionVersion: "0.1.19",
        }),
    }),
  );
  assert.ok(outdatedHtml.includes("data-preaction-delivery-hint"), "split mux must display pre-action disclosure");
  assert.ok(outdatedHtml.includes("data-preaction-install-cta"), "connected outdated extension must still render upgrade CTA");
  assert.match(outdatedHtml, /Upgrade extension/);
  assert.equal(CJK_RE.test(outdatedHtml), false);

  // 2) Mobile rendering shows desktop-only framing instead of "Install extension"
  const mobileHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: igSplitMedia,
          resultVersion: 1,
          locale: "zh-CN",
          isMobile: true,
          selection: sel1,
          formatNumber: String,
          formatDuration: String,
          extensionState: { connected: false, version: "", extensionId: "", capabilities: [] },
          latestExtensionVersion: "0.1.19",
        }),
    }),
  );
  assert.match(mobileHtml, /桌面端/);
  assert.match(mobileHtml, /查看桌面端扩展指南/);

  // 3) HeroSection classifies HELPER_REQUIRED cleanly on mobile in both EN and ZH
  const HeroSection = await loadSfc(
    new URL("../src/components/HeroSection.vue", import.meta.url),
    {
      resolve: (spec) =>
        spec.endsWith("/apiConfig") ? { apiConfig: { baseUrl: "" } } : undefined,
      modules: { "./AppIcon.vue": { default: { render: () => h("i") } } },
    },
  );
  const heroEn = await renderToString(
    createSSRApp({
      render: () =>
        h(HeroSection, {
          inputUrl: "https://youtu.be/dQw4w9WgXcQ",
          isMobile: true,
          isError: true,
          parseError: "YouTube requires the desktop Chrome/Edge DokiTool extension.",
          parseErrorCode: "HELPER_REQUIRED",
          parseErrorRetryable: false,
          locale: "en",
          currentPlatform: "all",
        }),
    }),
  );
  assert.match(heroEn, /Desktop Chrome Extension Required/);
  assert.match(heroEn, /Desktop Chrome Extension Guide/);
  assert.equal(heroEn.includes('data-testid="parse-error-retry-btn"'), false);
  assert.equal(CJK_RE.test(heroEn), false);

  const heroZh = await renderToString(
    createSSRApp({
      render: () =>
        h(HeroSection, {
          inputUrl: "https://youtu.be/dQw4w9WgXcQ",
          isMobile: true,
          isError: true,
          parseError: "YouTube 需要桌面端 Chrome/Edge 的 DokiTool 官方扩展",
          parseErrorCode: "HELPER_REQUIRED",
          parseErrorRetryable: false,
          locale: "zh-CN",
          currentPlatform: "all",
        }),
    }),
  );
  assert.match(heroZh, /需使用桌面端 Chrome 扩展/);
  assert.match(heroZh, /查看桌面端 Chrome 扩展指南/);
});

test("Area C: ExtensionGuidePage OS detection, Windows/macOS switching in upgrade mode, First Install re-entry, and 1001-1011 DNR SSOT parity", async () => {
  // 1) Pure OS detector
  assert.equal(detectDesktopGuideOs(null), "windows");
  assert.equal(detectDesktopGuideOs({ userAgentData: { platform: "macOS", mobile: false } }), "macos");
  assert.equal(detectDesktopGuideOs({ userAgentData: { platform: "Windows", mobile: false } }), "windows");
  assert.equal(detectDesktopGuideOs({ platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }), "macos");
  assert.equal(detectDesktopGuideOs({ platform: "iPhone", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)" }), "windows");

  // 2) Mounted ExtensionGuidePage: outdated user starts in upgrade mode, can switch OS in upgrade mode, and can switch to First Install 3-step guide
  const ExtensionGuidePage = await loadSfc(
    new URL("../src/components/ExtensionGuidePage.vue", import.meta.url),
    {
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "../utils/clipboard": { copyTextToClipboard: async () => true },
      },
    },
  );
  const { renderer, root } = createHeadlessRenderer();
  const app = renderer.createApp({
    render: () =>
      h(ExtensionGuidePage, {
        locale: "en",
        extensionConnected: true,
        extensionVersion: "0.1.0",
        latestExtensionVersion: "0.1.19",
      }),
  });
  app.mount(root);
  await nextTick();

  const stepsEl = () => descendants(root, (n) => n.props?.["data-guide-active-mode"] !== undefined)[0];
  const step1El = () => descendants(root, (n) => n.props?.["data-guide-step1-desc"] !== undefined)[0];

  assert.equal(stepsEl().props["data-guide-active-mode"], "upgrade");
  // Switch to Windows explicitly and verify Windows upgrade instructions
  const winTab = descendants(root, (n) => n.props?.["data-guide-os-tab"] === "windows")[0];
  const macTab = descendants(root, (n) => n.props?.["data-guide-os-tab"] === "macos")[0];
  winTab.props.onClick();
  await nextTick();
  const winUpgradeCopy = textOf(step1El());
  assert.match(winUpgradeCopy, /Extract All/i);

  // Switch to macOS inside upgrade mode -> copy updates to Finder instructions
  macTab.props.onClick();
  await nextTick();
  const macUpgradeCopy = textOf(step1El());
  assert.match(macUpgradeCopy, /Finder/i);
  assert.notEqual(winUpgradeCopy, macUpgradeCopy);

  // Outdated user can switch back to First Install 3-step guide!
  const installTab = descendants(root, (n) => n.props?.["data-guide-mode-tab"] === "install")[0];
  assert.ok(installTab, "First Install tab must remain visible for outdated users");
  installTab.props.onClick();
  await nextTick();
  assert.equal(stepsEl().props["data-guide-active-mode"], "install");
  assert.equal(descendants(root, (n) => n.type === "li").length, 3);
  app.unmount();

  // 3) SSOT parity: DNR rule range matches EXTENSION_DNR_RULE_IDS (1001–1011, 11 rules)
  const expectedRange = `${Math.min(...EXTENSION_DNR_RULE_IDS)}–${Math.max(...EXTENSION_DNR_RULE_IDS)}`;
  assert.equal(expectedRange, "1001–1011");
  assert.equal(EXTENSION_DNR_RULE_IDS.length, 11);

  const dnrPerm = EXTENSION_DECLARED_PERMISSIONS.find((p) => p.name === "declarativeNetRequestWithHostAccess");
  assert.ok(dnrPerm?.purposeEn.includes(expectedRange));
  assert.ok(dnrPerm?.purposeZh.includes(expectedRange));

  const guideEnHtml = await renderToString(createSSRApp({ render: () => h(ExtensionGuidePage, { locale: "en" }) }));
  const guideZhHtml = await renderToString(createSSRApp({ render: () => h(ExtensionGuidePage, { locale: "zh-CN" }) }));
  assert.ok(guideEnHtml.includes(expectedRange));
  assert.ok(guideZhHtml.includes(expectedRange));
  assert.equal(guideEnHtml.includes("1006–1009"), false);
  assert.equal(CJK_RE.test(guideEnHtml), false);

  // ExtensionDownloadModal: DNR 1001-1011 + First Install toggle visible even when outdated
  const ExtensionDownloadModal = await loadSfc(
    new URL("../src/components/ExtensionDownloadModal.vue", import.meta.url),
  );
  const modalCtx = {};
  await renderToString(
    createSSRApp({
      render: () =>
        h(ExtensionDownloadModal, {
          locale: "en",
          extensionConnected: true,
          extensionVersion: "0.1.0",
          latestExtensionVersion: "0.1.19",
        }),
    }),
    modalCtx,
  );
  const modalHtml = String(modalCtx.teleports?.body || "");
  assert.ok(modalHtml.includes(expectedRange));
  assert.equal(modalHtml.includes("1006–1009"), false);
  assert.ok(modalHtml.includes('data-modal-guide-mode="install"'));
  assert.ok(modalHtml.includes('data-modal-guide-mode="upgrade"'));
  assert.match(modalHtml, /extension-initiated media downloads and zero-cookie parse requests/i);
});

function makeRealDownloadStore(initialResult = null) {
  let nextId = 1;
  const downloads = reactive([]);
  const resultData = ref(initialResult);
  const resultVersion = ref(1);
  return {
    get resultData() {
      return resultData.value;
    },
    set resultData(v) {
      resultData.value = v;
    },
    get resultVersion() {
      return resultVersion.value;
    },
    downloads,
    addDownload(init) {
      const id = nextId++;
      downloads.push({ id, ...init });
      return id;
    },
    updateDownload(id, patch) {
      const item = downloads.find((d) => d.id === id);
      if (item) Object.assign(item, patch);
    },
    removeDownload(id) {
      const idx = downloads.findIndex((d) => d.id === id);
      if (idx >= 0) downloads.splice(idx, 1);
    },
  };
}

test("Round 2 [212-P1-1]: real useMediaDownload blocks unmerged silent split video & mux in mixed works without extension/dash_mux", async () => {
  const igSplitVideoUrl = "https://scontent-lax3-1.cdninstagram.com/v/t50.2886-16/split-hd-720.mp4";
  const igSplitAudioUrl = "https://scontent-lax3-1.cdninstagram.com/v/t50.2886-16/split-audio.m4a";
  const directImgUrl = "https://pbs.twimg.com/media/mixed-img.jpg";

  const mixedSplitMedia = {
    platform: "instagram",
    content_id: "ig-mix-1",
    title: "Instagram Mixed Carousel",
    source_url: "https://www.instagram.com/p/demo123/",
    default_item_id: "v-split",
    attachments: [
      {
        id: "mux-audio-v-split",
        role: "background_audio",
        title: "Original Audio (M4A)",
        resource: {
          id: "aud-1",
          role: "audio",
          metadata: { extension: "m4a", mime_type: "audio/mp4", audio_codec: "mp4a.40.2" },
          delivery: {
            kind: "file",
            sources: [{ id: "sa1", url: igSplitAudioUrl, access: "direct", browser_fetch: "allowed" }],
          },
        },
      },
    ],
    items: [
      {
        id: "v-split",
        index: 1,
        type: "video",
        state: "ready",
        default: { variant_id: "vv-720", source_id: "sv1", url: igSplitVideoUrl },
        variants: [
          {
            id: "vv-720",
            state: "ready",
            label: "720p",
            metadata: { extension: "mp4", mime_type: "video/mp4", height: 720, has_audio: false },
            delivery: {
              kind: "file",
              sources: [{ id: "sv1", url: igSplitVideoUrl, access: "direct", browser_fetch: "allowed" }],
            },
          },
        ],
      },
      {
        id: "img-2",
        index: 2,
        type: "image",
        state: "ready",
        default: { variant_id: "vi-2", source_id: "si2", url: directImgUrl },
        variants: [
          {
            id: "vi-2",
            state: "ready",
            label: "orig",
            metadata: { extension: "jpg", mime_type: "image/jpeg" },
            delivery: {
              kind: "file",
              sources: [{ id: "si2", url: directImgUrl, access: "direct", browser_fetch: "allowed" }],
            },
          },
        ],
      },
    ],
  };

  // 1) Analysis must stay fail-closed (`extension_required`), matching Base SHA counterfactual
  const noExtAnalysis = analyzeBatchMedia(mixedSplitMedia, {
    extensionConnected: false,
    extensionCapabilities: [],
  });
  assert.equal(noExtAnalysis.deliveryMode, "extension_required");
  assert.equal(noExtAnalysis.requiresExtension, true);

  const outdatedExtAnalysis = analyzeBatchMedia(mixedSplitMedia, {
    extensionConnected: true,
    extensionVersion: "0.1.0",
    extensionCapabilities: ["direct_download"], // missing dash_mux
  });
  assert.equal(outdatedExtAnalysis.deliveryMode, "extension_required");
  assert.equal(outdatedExtAnalysis.requiresExtension, true);

  // Also verify [Bilibili DASH mux + direct image] without extension stays `extension_required`
  const biliMuxMixed = {
    platform: "bilibili",
    content_id: "BV1mix",
    title: "Bili Mux + Image",
    default_item_id: "b-mux",
    items: [
      {
        id: "b-mux",
        index: 1,
        type: "video",
        state: "ready",
        default: { variant_id: "mux-1080" },
        variants: [
          {
            id: "mux-1080",
            state: "ready",
            label: "1080p",
            metadata: { extension: "mp4", height: 1080, has_audio: true },
            delivery: {
              kind: "mux",
              output_container: "mp4",
              resources: [
                { id: "v", role: "video", delivery: { kind: "file", sources: [{ id: "vs", url: "https://upos-sz-mirrorcos.bilivideo.com/v.m4s" }] } },
                { id: "a", role: "audio", delivery: { kind: "file", sources: [{ id: "as", url: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s" }] } },
              ],
            },
          },
        ],
      },
      mixedSplitMedia.items[1],
    ],
  };
  const biliNoExt = analyzeBatchMedia(biliMuxMixed, {
    extensionConnected: false,
    extensionCapabilities: [],
  });
  assert.equal(biliNoExt.deliveryMode, "extension_required");
  assert.equal(biliNoExt.requiresExtension, true);

  // 2) Defense-in-depth: REAL useMediaDownload (zero mocked enqueueItem) must NEVER download unmerged silent split video!
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const fetchedUrls = [];
  globalThis.chrome = undefined;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : String(input?.url || "");
    fetchedUrls.push(url);
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { "content-type": "image/jpeg", "content-length": "4" },
    });
  };
  try {
    invalidateExtensionPingCache();
    const store = makeRealDownloadStore();
    const selection = useVideoSelection({ videoStore: store });
    const toasts = [];
    let requireExtCalls = 0;
    const dl = useMediaDownload({
      videoStore: store,
      selection,
      resolveItem: async (it) => it,
      showToast: (msg, type) => toasts.push({ msg, type }),
      onRequireExtension: () => {
        requireExtCalls += 1;
      },
    });
    let outcome = null;
    await dl.downloadExternalMedia(mixedSplitMedia, {
      selection: noExtAnalysis.primarySelection,
      itemSelections: noExtAnalysis.itemSelections,
      onOutcome: (o) => {
        outcome = o;
      },
    });
    assert.ok(outcome);
    assert.equal(outcome.skippedExtensionRequiredCount, 1, "unmerged split video must be blocked as extension_required");
    assert.equal(outcome.skippedUnsupportedCount, 0, "must not misclassify split video as unsupported");
    assert.equal(
      fetchedUrls.some((u) => u.includes("split-hd-720.mp4")),
      false,
      "must NEVER fetch or download unmerged video-only stream",
    );
    assert.equal(
      store.downloads.some((d) => d.status === "failed"),
      false,
      "blocked split video must not leak a stuck failed card",
    );

    // Direct call on [Bilibili DASH mux + image] without extension: mux must be skipped cleanly as extension_required, zero failed card!
    const store2 = makeRealDownloadStore();
    const selection2 = useVideoSelection({ videoStore: store2 });
    const dl2 = useMediaDownload({
      videoStore: store2,
      selection: selection2,
      resolveItem: async (it) => it,
      showToast: () => {},
      onRequireExtension: () => {
        requireExtCalls += 1;
      },
    });
    let muxOutcome = null;
    await dl2.downloadExternalMedia(biliMuxMixed, {
      selection: biliNoExt.primarySelection,
      itemSelections: biliNoExt.itemSelections,
      onOutcome: (o) => {
        muxOutcome = o;
      },
    });
    assert.ok(muxOutcome);
    assert.equal(muxOutcome.skippedExtensionRequiredCount, 1);
    assert.equal(muxOutcome.skippedUnsupportedCount, 0);
    assert.equal(store2.downloads.some((d) => d.status === "failed"), false);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
    invalidateExtensionPingCache();
  }
});

test("Round 2 [212-P1-2] & [212-P2-5]: real useMediaDownload skips deferred multi-P items (0 resolveItem storm) and cleans up mid-batch extensionOnly disconnects", async () => {
  const bili5P = {
    platform: "bilibili",
    content_id: "BV15pDemo",
    title: "Bilibili 5P Course",
    source_url: "https://www.bilibili.com/video/BV15pDemo",
    default_item_id: "p1",
    items: [
      {
        id: "p1",
        index: 1,
        type: "video",
        state: "ready",
        default: { variant_id: "p1-1080-mux" },
        variants: [
          {
            id: "p1-1080-mux",
            state: "ready",
            label: "1080p",
            metadata: { extension: "mp4", height: 1080, has_audio: true },
            delivery: {
              kind: "mux",
              output_container: "mp4",
              resources: [
                { id: "v", role: "video", delivery: { kind: "file", sources: [{ id: "vs", url: "https://upos-sz-mirrorcos.bilivideo.com/p1-v.m4s" }] } },
                { id: "a", role: "audio", delivery: { kind: "file", sources: [{ id: "as", url: "https://upos-sz-mirrorcos.bilivideo.com/p1-a.m4s" }] } },
              ],
            },
          },
        ],
      },
      { id: "p2", index: 2, type: "video", state: "deferred", title: "P2" },
      { id: "p3", index: 3, type: "video", state: "deferred", title: "P3" },
      { id: "p4", index: 4, type: "video", state: "deferred", title: "P4" },
      { id: "p5", index: 5, type: "video", state: "deferred", title: "P5" },
    ],
  };

  // 1) analyzeBatchMedia separates ready (1) vs deferred (4) accurately
  const analysis = analyzeBatchMedia(bili5P, {
    extensionConnected: true,
    extensionVersion: "0.1.19",
    extensionCapabilities: ["dash_mux", "direct_download", "hls_download"],
  });
  assert.equal(analysis.itemCount, 5);
  assert.equal(analysis.readyItemCount, 1);
  assert.equal(analysis.deferredItemCount, 4);
  assert.equal(analysis.unavailableItemCount, 0);
  assert.equal(analysis.extensionEligibleCount, 1);

  // 2) Real useMediaDownload with connected extension: 0 resolveItem calls, 1 mux enqueued (no 720P downgrade), skippedDeferredCount = 4
  const prevChrome = globalThis.chrome;
  let extConnected = true;
  const enqueuedPayloads = [];
  globalThis.chrome = {
    runtime: {
      lastError: null,
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          if (!extConnected) {
            cb({ ok: false, error: "disconnected" });
            return;
          }
          cb({
            ok: true,
            data: {
              version: "0.1.19",
              extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
              capabilities: ["dash_mux", "direct_download", "hls_download"],
            },
          });
          return;
        }
        if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
          if (!extConnected) {
            cb({ ok: false, code: "EXTENSION_UNAVAILABLE", error: "disconnected" });
            return;
          }
          enqueuedPayloads.push(msg.payload);
          cb({ ok: true, data: { taskId: `task-${enqueuedPayloads.length}` } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          cb({ ok: true, data: { status: "completed", phase: "completed", progress: 100 } });
          return;
        }
        cb({ ok: false, error: "unexpected" });
      },
    },
  };
  try {
    invalidateExtensionPingCache();
    let resolveCalls = 0;
    const store = makeRealDownloadStore();
    const selection = useVideoSelection({ videoStore: store });
    const toasts = [];
    const dl = useMediaDownload({
      videoStore: store,
      selection,
      resolveItem: async (it) => {
        resolveCalls += 1;
        return it;
      },
      showToast: (msg, type) => toasts.push({ msg, type }),
    });

    let outcome = null;
    const ok = await dl.downloadExternalMedia(bili5P, {
      selection: analysis.primarySelection,
      itemSelections: analysis.itemSelections,
      preferExtensionDirect: true,
      extensionOnly: true,
      onOutcome: (o) => {
        outcome = o;
      },
    });
    assert.equal(ok, true);
    assert.equal(resolveCalls, 0, "must NEVER fire unpaced resolveItem requests for deferred parts");
    assert.equal(enqueuedPayloads.length, 1);
    assert.equal(enqueuedPayloads[0].kind, "dash_mux");
    assert.equal(outcome.queuedCount, 1);
    assert.equal(outcome.skippedDeferredCount, 4);
    assert.equal(outcome.skippedUnsupportedCount, 0);

    // 3) [212-P2-5] Mid-batch disconnect during extensionOnly: 0 failed cards leaked, 0 per-item toast spam, classified as skippedExtensionRequiredCount
    extConnected = false;
    invalidateExtensionPingCache();
    const storeDisc = makeRealDownloadStore();
    const selDisc = useVideoSelection({ videoStore: storeDisc });
    const discToasts = [];
    let reqExtCalls = 0;
    const dlDisc = useMediaDownload({
      videoStore: storeDisc,
      selection: selDisc,
      resolveItem: async (it) => it,
      showToast: (msg, type) => discToasts.push({ msg, type }),
      onRequireExtension: () => {
        reqExtCalls += 1;
      },
    });
    let discOutcome = null;
    const discOk = await dlDisc.downloadExternalMedia(bili5P, {
      selection: analysis.primarySelection,
      itemSelections: analysis.itemSelections,
      preferExtensionDirect: true,
      extensionOnly: true,
      onOutcome: (o) => {
        discOutcome = o;
      },
    });
    assert.equal(discOk, false);
    assert.equal(storeDisc.downloads.length, 0, "extensionOnly disconnect must not leak stuck failed cards");
    assert.equal(discToasts.length, 0, "extensionOnly disconnect must not spam per-item toasts");
    assert.equal(reqExtCalls, 0, "extensionOnly disconnect must not spam per-item modal pops");
    assert.equal(discOutcome.skippedExtensionRequiredCount, 1);
    assert.equal(discOutcome.skippedUnsupportedCount, 0);
  } finally {
    globalThis.chrome = prevChrome;
    invalidateExtensionPingCache();
  }
});

test("Round 2 [212-P1-3]: HeroSection mobile preserves DRM, fb.watch, geo, zero-cookie login/age, and non-cooperative UPSTREAM_BLOCKED guidance", async () => {
  const parseErrorLoader = await import("../src/utils/parseErrorLoader.ts");
  await parseErrorLoader.loadParseErrorHelpers();
  const HeroSection = await loadSfc(
    new URL("../src/components/HeroSection.vue", import.meta.url),
    {
      resolve: (spec) =>
        spec.endsWith("/apiConfig") ? { apiConfig: { baseUrl: "" } } : undefined,
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "../utils/parseErrorLoader": parseErrorLoader,
      },
    },
  );
  const renderMobileHero = (props) =>
    renderToString(
      createSSRApp({
        render: () =>
          h(HeroSection, {
            isMobile: true,
            isError: true,
            parseErrorCode: "UPSTREAM_BLOCKED",
            locale: "en",
            currentPlatform: "all",
            ...props,
          }),
      }),
    );

  // 1) DRM must NOT tell mobile user to install desktop Chrome extension
  const drmHtml = await renderMobileHero({
    inputUrl: "https://example.com/drm-video",
    parseError: "This video is protected by DRM encryption",
    parseErrorRetryable: false,
  });
  assert.match(drmHtml, /DRM-Protected Content/);
  assert.match(drmHtml, /does not bypass DRM/);
  assert.doesNotMatch(drmHtml, /cooperative parsing requires desktop Chrome/i);

  // 2) fb.watch short link must preserve browser expansion guidance
  const fbHtml = await renderMobileHero({
    inputUrl: "https://fb.watch/abc123/",
    parseError: "Please open fb.watch link in browser first",
    parseErrorRetryable: false,
  });
  assert.match(fbHtml, /Short Link Needs Browser Expansion/);
  assert.match(fbHtml, /facebook\.com/);
  assert.doesNotMatch(fbHtml, /cooperative parsing requires desktop Chrome/i);

  // 3) Geo-restricted must preserve region notice
  const geoHtml = await renderMobileHero({
    inputUrl: "https://www.bilibili.com/video/BV1geo",
    parseError: "Video is geo-restricted and unavailable in your region",
    parseErrorRetryable: false,
  });
  assert.match(geoHtml, /Region-Restricted Content/);
  assert.doesNotMatch(geoHtml, /cooperative parsing requires desktop Chrome/i);

  // 4) Age/login/private must preserve zero-cookie policy statement
  const ageHtml = await renderMobileHero({
    inputUrl: "https://x.com/user/status/123",
    parseError: "This post is age-restricted and requires sign-in",
    parseErrorRetryable: false,
  });
  assert.match(ageHtml, /Account or Age Restriction/);
  assert.match(ageHtml, /zero-cookie/i);
  assert.doesNotMatch(ageHtml, /cooperative parsing requires desktop Chrome/i);

  // 5) Non-cooperative platform retryable UPSTREAM_BLOCKED must NOT claim cooperative desktop extension is required
  const douyinHtml = await renderMobileHero({
    inputUrl: "https://www.douyin.com/video/7400000000000000001",
    parseError: "Upstream risk control blocked request",
    parseErrorRetryable: true,
  });
  assert.doesNotMatch(douyinHtml, /cooperative parsing requires desktop Chrome/i);
  assert.doesNotMatch(douyinHtml, /Chrome MV3 extension/i);

  // 6) Cooperative mobile TikTok (runtime state: extensionAction="", desktopExtensionGuide=true) shows mobile desktop Chrome/Edge guidance + guide button
  const tiktokHtml = await renderMobileHero({
    inputUrl: "https://www.tiktok.com/@demo/video/7400000000000000001",
    parseError: "Server-side TikTok access is currently restricted. Cooperative TikTok parsing requires the desktop Chrome/Edge DokiTool extension.",
    parseErrorRetryable: false,
    extensionAction: "",
    desktopExtensionGuide: true,
  });
  assert.match(tiktokHtml, /desktop Chrome\/Edge/i);
  assert.match(tiktokHtml, /data-testid="parse-error-extension-btn"/);
});

test("Round 2 [212-P1-4], [212-P2-3] & [212-P2-6]: executionPlanner precedence/unwhitelisted guard & ResultSection mux-only default:null + mobile ZIP notice", async () => {
  const noExtEnv = {
    extensionConnected: false,
    extensionVersion: "",
    extensionCapabilities: [],
    swMultiRangeAvailable: true,
  };
  const latestExtEnv = {
    extensionConnected: true,
    extensionVersion: "0.1.19",
    extensionCapabilities: ["dash_mux", "direct_download", "hls_download", "youtube_mux", "youtube_parse", "tiktok_parse"],
    swMultiRangeAvailable: true,
  };

  // 1) [212-P1-4] Non-YouTube hasSplitMuxPair MUST NOT bypass browserFetchBlocked or corsBlockedDirect
  const splitBlocked = resolveExecutionPlan(
    {
      deliveryKind: "file",
      hasSplitMuxPair: true,
      requiresClientSession: false,
      browserFetchBlocked: true,
      whitelistedForExtension: true,
    },
    noExtEnv,
  );
  assert.equal(splitBlocked.channel, "blocked");
  assert.equal(splitBlocked.canDownload, false);

  const splitCors = resolveExecutionPlan(
    {
      deliveryKind: "file",
      hasSplitMuxPair: true,
      requiresClientSession: false,
      corsBlockedDirect: true,
      whitelistedForExtension: true,
    },
    noExtEnv,
  );
  assert.equal(splitCors.channel, "browser_direct");
  assert.equal(splitCors.manualSaveRequired, true);

  // 2) [212-P1-4] Non-whitelisted host MUST set requiresUpgradeNotice=false & NEVER tell latest-extension user to upgrade
  const unwhitelistedBlocked = resolveExecutionPlan(
    {
      deliveryKind: "file",
      browserFetchBlocked: true,
      whitelistedForExtension: false,
    },
    latestExtEnv,
  );
  assert.equal(unwhitelistedBlocked.channel, "blocked");
  assert.equal(unwhitelistedBlocked.requiresUpgradeNotice, false);
  const unwhitelistedMsg = formatPreActionNoticeMessage(
    unwhitelistedBlocked.preActionNotice,
    "en",
    { isExtensionConnected: true, whitelistedForExtension: false },
  );
  assert.doesNotMatch(unwhitelistedMsg, /upgrade/i);
  assert.match(unwhitelistedMsg, /allowlist/i);

  // 3) Real ResultSection.vue SSR checks for [212-P1-4], [212-P2-3], and [212-P2-6]
  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      resolve: (spec) =>
        spec.endsWith("/apiConfig") ? { apiConfig: { baseUrl: "" } } : undefined,
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "./CapabilityUpgradeNotice.vue": { default: { render: () => h("div") } },
        "../utils/extendedIconPaths": {},
      },
    },
  );

  // 3a) [212-P2-3] mux-only video with default:null on initial render with outdated extension shows upgrade guidance!
  const muxOnlyMedia = {
    platform: "bilibili",
    content_id: "BV1muxOnly",
    title: "Bilibili 1080P Mux Only",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        index: 1,
        type: "video",
        state: "ready",
        default: null,
        default_unavailable_reason: "processing_required",
        variants: [
          {
            id: "mux-1080",
            state: "ready",
            label: "1080p",
            metadata: { extension: "mp4", height: 1080, has_audio: true },
            delivery: {
              kind: "mux",
              output_container: "mp4",
              resources: [
                { id: "v", role: "video", delivery: { kind: "file", sources: [{ id: "vs", url: "https://upos-sz-mirrorcos.bilivideo.com/v.m4s" }] } },
                { id: "a", role: "audio", delivery: { kind: "file", sources: [{ id: "as", url: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s" }] } },
              ],
            },
          },
        ],
      },
    ],
  };
  const muxStore = makeRealDownloadStore(muxOnlyMedia);
  const muxSel = useVideoSelection({ videoStore: muxStore });
  muxSel.reset();
  const outdatedMuxHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: muxOnlyMedia,
          resultVersion: 1,
          selection: muxSel,
          formatNumber: String,
          formatDuration: String,
          locale: "en",
          isMobile: false,
          extensionState: {
            connected: true,
            version: "0.1.0",
            extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
            capabilities: ["direct_download"], // missing dash_mux
            useSaveFilePicker: false,
          },
          latestExtensionVersion: "0.1.19",
        }),
    }),
  );
  assert.match(outdatedMuxHtml, /data-preaction-delivery-hint/);
  assert.match(outdatedMuxHtml, /Upgrade/i);
  assert.match(outdatedMuxHtml, /data-testid="extension-install-hint"/);

  // 3b) [212-P1-4] Latest v0.1.19 user with non-whitelisted browser_fetch:blocked file MUST NOT see "Upgrade extension"
  const unwhitelistedMedia = {
    platform: "ytgeneric",
    content_id: "unwl-1",
    title: "Unwhitelisted Blocked Video",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        index: 1,
        type: "video",
        state: "ready",
        default: { variant_id: "vv1", source_id: "s1", url: "https://unwhitelisted-cdn.example.net/v.mp4" },
        variants: [
          {
            id: "vv1",
            state: "ready",
            label: "720p",
            metadata: { extension: "mp4", has_audio: true },
            delivery: {
              kind: "file",
              sources: [{ id: "s1", url: "https://unwhitelisted-cdn.example.net/v.mp4", access: "direct", browser_fetch: "blocked" }],
            },
          },
        ],
      },
    ],
  };
  const unwlStore = makeRealDownloadStore(unwhitelistedMedia);
  const unwlSel = useVideoSelection({ videoStore: unwlStore });
  unwlSel.reset();
  const unwlHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: unwhitelistedMedia,
          resultVersion: 1,
          selection: unwlSel,
          formatNumber: String,
          formatDuration: String,
          locale: "en",
          isMobile: false,
          extensionState: {
            connected: true,
            version: "0.1.19",
            extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
            capabilities: ["dash_mux", "direct_download", "hls_download", "youtube_mux", "youtube_parse", "tiktok_parse"],
            useSaveFilePicker: false,
          },
          latestExtensionVersion: "0.1.19",
        }),
    }),
  );
  assert.match(unwlHtml, /data-preaction-delivery-hint/);
  assert.match(unwlHtml, /outside the extension download allowlist/i);
  assert.doesNotMatch(unwlHtml, /Upgrade extension/i);
  assert.doesNotMatch(unwlHtml, /upgrade your DokiTool Chrome extension/i);
  assert.doesNotMatch(unwlHtml, /Download via Extension/i);
  assert.doesNotMatch(unwlHtml, /Install Chrome Extension/i);

  // Also verify /batch/ analyzeBatchMedia never marks non-whitelisted browser_fetch:blocked as requiresExtension
  const unwlBatch = analyzeBatchMedia(unwhitelistedMedia, {
    extensionConnected: true,
    extensionVersion: "0.1.19",
    extensionCapabilities: ["dash_mux", "direct_download", "hls_download"],
  });
  assert.equal(unwlBatch.requiresExtension, false);
  assert.equal(unwlBatch.deliveryMode, "unavailable");

  // 3c) [212-P2-6] Mobile multi-image CORS-blocked album shows desktop Chrome/Edge mobile copy
  const pinGallery = {
    platform: "pinterest",
    content_id: "pin-gal-mob",
    title: "Mobile Pinterest Gallery",
    default_item_id: "i1",
    items: [
      {
        id: "i1",
        index: 1,
        type: "image",
        state: "ready",
        default: { variant_id: "v1", source_id: "s1", url: "https://i.pinimg.com/originals/1.jpg" },
        variants: [{ id: "v1", state: "ready", delivery: { kind: "file", sources: [{ id: "s1", url: "https://i.pinimg.com/originals/1.jpg", access: "direct" }] } }],
      },
      {
        id: "i2",
        index: 2,
        type: "image",
        state: "ready",
        default: { variant_id: "v2", source_id: "s2", url: "https://i.pinimg.com/originals/2.jpg" },
        variants: [{ id: "v2", state: "ready", delivery: { kind: "file", sources: [{ id: "s2", url: "https://i.pinimg.com/originals/2.jpg", access: "direct" }] } }],
      },
    ],
  };
  const galStore = makeRealDownloadStore(pinGallery);
  const galSel = useVideoSelection({ videoStore: galStore });
  galSel.reset();
  const mobGalHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: pinGallery,
          resultVersion: 1,
          selection: galSel,
          formatNumber: String,
          formatDuration: String,
          locale: "en",
          isMobile: true,
          extensionState: { connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false },
          latestExtensionVersion: "0.1.19",
        }),
    }),
  );
  assert.match(mobGalHtml, /desktop Chrome\/Edge/i);
});

test("Round 2 [212-P2-1], [212-P2-2] & [212-P2-4]: album parity & single toast, ZH<->EN desktop YT relocalization, and mobile /batch/ extension guide CTA", async () => {
  // 1) [212-P2-1] [1 unavailable video, 2 ready images] classifies consistently as "album" (matching archive.ts isAlbumWork)
  const partialAlbum = {
    platform: "pinterest",
    content_id: "part-alb-1",
    title: "Partial Album",
    items: [
      { id: "v-dead", index: 1, type: "video", state: "unavailable" },
      {
        id: "i-1",
        index: 2,
        type: "image",
        state: "ready",
        default: { variant_id: "vi1", source_id: "s1", url: "https://i.pinimg.com/originals/a.jpg" },
        variants: [{ id: "vi1", state: "ready", delivery: { kind: "file", sources: [{ id: "s1", url: "https://i.pinimg.com/originals/a.jpg", access: "direct" }] } }],
      },
      {
        id: "i-2",
        index: 3,
        type: "image",
        state: "ready",
        default: { variant_id: "vi2", source_id: "s2", url: "https://i.pinimg.com/originals/b.jpg" },
        variants: [{ id: "vi2", state: "ready", delivery: { kind: "file", sources: [{ id: "s2", url: "https://i.pinimg.com/originals/b.jpg", access: "direct" }] } }],
      },
    ],
  };
  const partAnalysis = analyzeBatchMedia(partialAlbum, {
    extensionConnected: true,
    extensionCapabilities: ["direct_download"],
  });
  assert.equal(partAnalysis.primaryKind, "album");
  assert.equal(partAnalysis.readyItemCount, 2);
  assert.equal(partAnalysis.unavailableItemCount, 1);

  // Single unified toast (notifiedByArchive=true, includes unavailable count) + in-flight reason not counted as unsupported
  const toasts = [];
  let nextReject = null;
  const actions = createPublicDownloadActions({
    videoStore: { resultData: null, resultVersion: 1, downloads: [] },
    selection: { list: ref([]), visibleList: ref([]), currentVideo: ref(null), getBatchVideos: () => [], selectionFor: () => null },
    apiContext: { apiOrigin: "https://snap.dokitool.com" },
    getLocale: () => "en",
    showToast: (msg, type) => toasts.push({ msg, type }),
    snapshotItem: (item, choice) => ({ item, choice, version: 1, title: "x", platform: "pinterest", selectionKey: item.id }),
    snapshotFromMedia: (media, item, choice, ver) => ({ item, choice, version: ver, title: media.title, platform: media.platform, selectionKey: item.id, isExternal: true }),
    isExtensionConnected: async () => true,
    consumeLastEnqueueRejectReason: () => {
      const r = nextReject;
      nextReject = null;
      return r;
    },
    enqueueItem: async (snap) => {
      if (snap.item.id === "i-2") {
        nextReject = "in_flight";
        return false;
      }
      return true;
    },
    archiveItems: async () => {},
  });
  let albOutcome = null;
  await actions.downloadExternalMedia(partialAlbum, {
    preferExtensionDirect: true,
    onOutcome: (o) => {
      albOutcome = o;
    },
  });
  assert.equal(toasts.length, 1, "must emit exactly 1 unified toast");
  assert.match(toasts[0].msg, /1 unavailable item/);
  assert.equal(albOutcome.notifiedByArchive, true);
  assert.equal(albOutcome.skippedInFlightCount, 1);
  assert.equal(albOutcome.skippedUnsupportedCount, 0);

  // 2) [212-P2-2] Desktop YouTube missing extension error relocalizes cleanly ZH <-> EN + non-localized EN error switches back to ZH
  const locale = ref("zh-CN");
  let clock = 1000;
  const desktopBatch = useBatchParser({
    locale,
    extensionState: ref({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
    pacer: createRateLimitPacer({ interItemGapMs: 0, now: () => clock, sleep: async (ms) => { clock += ms; } }),
    now: () => clock,
    pingExtension: async () => ({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
    fetchParse: async () => {
      const err = Object.assign(new Error("Upstream blocked"), { code: "UPSTREAM_BLOCKED", status: 403 });
      throw err;
    },
  });
  desktopBatch.startBatch("https://youtu.be/dQw4w9WgXcQ\nhttps://www.douyin.com/video/7400000000000000001");
  for (let i = 0; i < 60 && desktopBatch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const ytItem = desktopBatch.items.value.find((it) => it.platform === "youtube");
  const dyItem = desktopBatch.items.value.find((it) => it.platform === "douyin");
  assert.ok(ytItem && dyItem);
  assert.equal(ytItem.errorCode, "HELPER_REQUIRED");
  assert.equal(CJK_RE.test(ytItem.errorMessage), true);
  // Switch zh-CN -> en: desktop YouTube error switches cleanly to English (0 CJK)
  locale.value = "en";
  await nextTick();
  assert.equal(CJK_RE.test(ytItem.errorMessage), false, `expected EN after toggle, got: ${ytItem.errorMessage}`);
  // Switch en -> zh-CN: non-localized EN API error switches back to Chinese cleanly!
  locale.value = "zh-CN";
  await nextTick();
  assert.equal(CJK_RE.test(dyItem.errorMessage), true, `expected ZH after toggle back, got: ${dyItem.errorMessage}`);

  // 3) [212-P2-4] Mobile BatchParsePage renders Desktop Chrome Extension Guide button for mobile YouTube & TikTok!
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148 Safari/604.1", maxTouchPoints: 5 },
  });
  try {
    const mobileBatch = useBatchParser({
      locale: ref("en"),
      extensionState: ref({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
      pacer: createRateLimitPacer({ interItemGapMs: 0, now: () => clock, sleep: async (ms) => { clock += ms; } }),
      now: () => clock,
      pingExtension: async () => ({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
      fetchParse: async () => {
        const err = Object.assign(new Error("Upstream blocked"), { code: "UPSTREAM_BLOCKED", status: 403 });
        throw err;
      },
    });
    mobileBatch.startBatch("https://youtu.be/dQw4w9WgXcQ\nhttps://www.tiktok.com/@demo/video/7400000000000000001");
    for (let i = 0; i < 60 && mobileBatch.isRunning.value; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    for (const it of mobileBatch.items.value) {
      assert.equal(it.desktopExtensionGuide, true, `mobile ${it.platform} item must set desktopExtensionGuide=true`);
    }
  } finally {
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    else delete globalThis.navigator;
  }
});

test("Round 3 [212-P1-1 Residual] & [212-R2-P1-1]: warm-ping enqueue fallback blocks silent split video, and download-drawer retry preserves task card + toast + retry handle", async () => {
  const igSplitVideoUrl = "https://scontent-lax3-1.cdninstagram.com/v/t50.2886-16/r3-split-hd.mp4";
  const igSplitAudioUrl = "https://scontent-lax3-1.cdninstagram.com/v/t50.2886-16/r3-split-audio.m4a";
  const directImgUrl = "https://pbs.twimg.com/media/r3-img.jpg";

  const mixedSplitMedia = {
    platform: "instagram",
    content_id: "ig-r3-1",
    title: "IG R3 Split Mix",
    source_url: "https://www.instagram.com/p/r3demo/",
    default_item_id: "v-split",
    attachments: [
      {
        id: "mux-audio-v-split",
        role: "background_audio",
        title: "Original Audio",
        resource: {
          id: "aud-1",
          role: "audio",
          metadata: { extension: "m4a", mime_type: "audio/mp4", audio_codec: "mp4a.40.2" },
          delivery: {
            kind: "file",
            sources: [{ id: "sa1", url: igSplitAudioUrl, access: "direct", browser_fetch: "allowed" }],
          },
        },
      },
    ],
    items: [
      {
        id: "v-split",
        index: 1,
        type: "video",
        state: "ready",
        default: { variant_id: "vv-720", source_id: "sv1", url: igSplitVideoUrl },
        variants: [
          {
            id: "vv-720",
            state: "ready",
            label: "720p",
            metadata: { extension: "mp4", mime_type: "video/mp4", height: 720, has_audio: false },
            delivery: {
              kind: "file",
              sources: [{ id: "sv1", url: igSplitVideoUrl, access: "direct", browser_fetch: "allowed" }],
            },
          },
        ],
      },
      {
        id: "img-2",
        index: 2,
        type: "image",
        state: "ready",
        default: { variant_id: "vi-2", source_id: "si2", url: directImgUrl },
        variants: [
          {
            id: "vi-2",
            state: "ready",
            label: "orig",
            metadata: { extension: "jpg", mime_type: "image/jpeg" },
            delivery: {
              kind: "file",
              sources: [{ id: "si2", url: directImgUrl, access: "direct", browser_fetch: "allowed" }],
            },
          },
        ],
      },
    ],
  };

  const biliMuxWork = {
    platform: "bilibili",
    content_id: "BV1r3mux",
    title: "Bili R3 Mux",
    source_url: "https://www.bilibili.com/video/BV1r3mux",
    default_item_id: "p1",
    items: [
      {
        id: "p1",
        index: 1,
        type: "video",
        state: "ready",
        default: { variant_id: "mux-1080" },
        variants: [
          {
            id: "mux-1080",
            state: "ready",
            label: "1080p",
            metadata: { extension: "mp4", height: 1080, has_audio: true },
            delivery: {
              kind: "mux",
              output_container: "mp4",
              resources: [
                { id: "v", role: "video", delivery: { kind: "file", sources: [{ id: "vs", url: "https://upos-sz-mirrorcos.bilivideo.com/r3-v.m4s" }] } },
                { id: "a", role: "audio", delivery: { kind: "file", sources: [{ id: "as", url: "https://upos-sz-mirrorcos.bilivideo.com/r3-a.m4s" }] } },
              ],
            },
          },
        ],
      },
    ],
  };

  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const fetchedUrls = [];
  let pingConnected = true;
  let enqueueMode = "fail_unavail"; // "ok" | "fail_unavail" | "fail_timeout"
  let statusMode = "failed"; // "failed" | "completed"
  let taskCounter = 0;

  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : String(input?.url || "");
    fetchedUrls.push(url);
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { "content-type": "image/jpeg", "content-length": "4" },
    });
  };
  globalThis.chrome = {
    runtime: {
      lastError: null,
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          if (!pingConnected) {
            cb({ ok: false, error: "disconnected" });
            return;
          }
          cb({
            ok: true,
            data: {
              version: "0.1.19",
              extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
              capabilities: ["dash_mux", "direct_download", "hls_download"],
            },
          });
          return;
        }
        if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
          if (enqueueMode === "fail_unavail") {
            cb({ ok: false, code: "EXTENSION_UNAVAILABLE", error: "sw asleep" });
            return;
          }
          if (enqueueMode === "fail_timeout") {
            cb({ ok: false, code: "BRIDGE_TIMEOUT", error: "timed out" });
            return;
          }
          taskCounter += 1;
          cb({ ok: true, data: { taskId: `r3-task-${taskCounter}` } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          if (statusMode === "failed") {
            cb({ ok: true, data: { status: "failed", phase: "failed", error: "transient cdn drop" } });
          } else {
            cb({ ok: true, data: { status: "completed", phase: "completed", progress: 100 } });
          }
          return;
        }
        cb({ ok: false, error: "unexpected" });
      },
    },
  };

  try {
    // 1) [212-P1-1 Residual] /batch/ mixedSplitMedia: ping succeeds (warm cache) -> WEB_EXT_ENQUEUE_MEDIA returns EXTENSION_UNAVAILABLE -> MUST NOT fetch silent split video!
    invalidateExtensionPingCache();
    const store1 = makeRealDownloadStore();
    const sel1 = useVideoSelection({ videoStore: store1 });
    const dl1 = useMediaDownload({
      videoStore: store1,
      selection: sel1,
      resolveItem: async (it) => it,
      showToast: () => {},
    });
    const analysis1 = analyzeBatchMedia(mixedSplitMedia, {
      extensionConnected: true,
      extensionCapabilities: ["dash_mux", "direct_download"],
    });
    let outcome1 = null;
    await dl1.downloadExternalMedia(mixedSplitMedia, {
      selection: analysis1.primarySelection,
      itemSelections: analysis1.itemSelections,
      preferExtensionDirect: true,
      onOutcome: (o) => {
        outcome1 = o;
      },
    });
    assert.equal(
      fetchedUrls.some((u) => u.includes("r3-split-hd.mp4")),
      false,
      "warm-ping enqueue fallback must NEVER download unmerged silent split video",
    );
    assert.equal(outcome1.skippedExtensionRequiredCount, 1);
    assert.equal(outcome1.skippedUnsupportedCount, 0);

    // 2) [212-P1-1 Residual] & [212-R2-P1-1] Homepage split-mux task fails -> drawer retry under BRIDGE_TIMEOUT (warm ping) AND under disconnected extension -> never downloads silent video, NEVER deletes card, preserves retry handle!
    fetchedUrls.length = 0;
    invalidateExtensionPingCache();
    pingConnected = true;
    enqueueMode = "ok";
    statusMode = "failed";
    const store2 = makeRealDownloadStore(mixedSplitMedia);
    const sel2 = useVideoSelection({ videoStore: store2 });
    sel2.reset();
    const toasts2 = [];
    let reqExt2 = 0;
    const dl2 = useMediaDownload({
      videoStore: store2,
      selection: sel2,
      resolveItem: async (it) => it,
      showToast: (msg, type) => toasts2.push({ msg, type }),
      onRequireExtension: () => {
        reqExt2 += 1;
      },
    });
    await dl2.downloadMainVideo();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(store2.downloads.length, 1);
    assert.equal(store2.downloads[0].status, "failed");
    const splitTaskId = store2.downloads[0].id;

    // 2a) Retry while ping cache warm, enqueue returns BRIDGE_TIMEOUT -> blocked, card KEPT, toast + onRequireExtension fired, 0 silent fetch!
    toasts2.length = 0;
    reqExt2 = 0;
    enqueueMode = "fail_timeout";
    await dl2.handleRetryDownload(splitTaskId, false);
    assert.equal(fetchedUrls.some((u) => u.includes("r3-split-hd.mp4")), false);
    assert.equal(store2.downloads.length, 1, "drawer retry must NEVER delete split-mux task card");
    assert.equal(store2.downloads[0].status, "failed");
    assert.ok(toasts2.length >= 1, "drawer retry must surface toast");
    assert.ok(reqExt2 >= 1, "drawer retry must trigger onRequireExtension");

    // 2b) Retry while extension fully disconnected -> card STILL kept, toast + onRequireExtension fired!
    toasts2.length = 0;
    reqExt2 = 0;
    pingConnected = false;
    invalidateExtensionPingCache();
    await dl2.handleRetryDownload(splitTaskId, false);
    assert.equal(store2.downloads.length, 1, "disconnected drawer retry must NEVER delete split-mux card");
    assert.equal(store2.downloads[0].status, "failed");
    assert.ok(toasts2.length >= 1);
    assert.ok(reqExt2 >= 1);

    // 2c) Reconnect extension -> retry handle is STILL intact and succeeds!
    pingConnected = true;
    enqueueMode = "ok";
    statusMode = "completed";
    invalidateExtensionPingCache();
    await dl2.handleRetryDownload(splitTaskId, false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(store2.downloads[0].status, "completed");

    // 3) [212-R2-P1-1] /batch/ mux task in download drawer -> fails -> extension disconnects -> drawer retry MUST keep card, emit toast + onRequireExtension, and succeed after reconnect!
    pingConnected = true;
    enqueueMode = "ok";
    statusMode = "failed";
    invalidateExtensionPingCache();
    const store3 = makeRealDownloadStore();
    const sel3 = useVideoSelection({ videoStore: store3 });
    const toasts3 = [];
    let reqExt3 = 0;
    const dl3 = useMediaDownload({
      videoStore: store3,
      selection: sel3,
      resolveItem: async (it) => it,
      showToast: (msg, type) => toasts3.push({ msg, type }),
      onRequireExtension: () => {
        reqExt3 += 1;
      },
    });
    const biliAnalysis = analyzeBatchMedia(biliMuxWork, {
      extensionConnected: true,
      extensionCapabilities: ["dash_mux", "direct_download"],
    });
    const sentBili = await dl3.downloadExternalMedia(biliMuxWork, {
      selection: biliAnalysis.primarySelection,
      itemSelections: biliAnalysis.itemSelections,
      preferExtensionDirect: true,
      extensionOnly: true,
    });
    assert.equal(sentBili, true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(store3.downloads.length, 1);
    assert.equal(store3.downloads[0].status, "failed");
    const biliTaskId = store3.downloads[0].id;

    // Disconnect extension and retry from download drawer
    toasts3.length = 0;
    reqExt3 = 0;
    pingConnected = false;
    invalidateExtensionPingCache();
    await dl3.handleRetryDownload(biliTaskId, false);
    assert.equal(store3.downloads.length, 1, "retrying /batch/ extension task when disconnected must NEVER delete card");
    assert.equal(store3.downloads[0].status, "failed");
    assert.ok(toasts3.length >= 1, "retrying /batch/ extension task must show toast");
    assert.ok(reqExt3 >= 1, "retrying /batch/ extension task must trigger onRequireExtension");

    // Reconnect and retry again -> succeeds!
    pingConnected = true;
    statusMode = "completed";
    invalidateExtensionPingCache();
    await dl3.handleRetryDownload(biliTaskId, false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(store3.downloads[0].status, "completed");
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
    invalidateExtensionPingCache();
  }
});

test("Round 3 [212-P2-5], [212-P2-4] & [212-R2-P2-2]: non-mux extensionOnly disconnect classification, WeakMap concurrency isolation, mobile retry guide reset, and backend ZH error fallback", async () => {
  // 1) [212-P2-5] Non-mux whitelisted extensionOnly disconnects classify as skippedExtensionRequiredCount (never skippedUnsupportedCount), while truly unwhitelisted stays skippedUnsupportedCount
  const prevChrome = globalThis.chrome;
  globalThis.chrome = undefined;
  try {
    invalidateExtensionPingCache();
    const store = makeRealDownloadStore();
    const sel = useVideoSelection({ videoStore: store });
    const dl = useMediaDownload({
      videoStore: store,
      selection: sel,
      resolveItem: async (it) => it,
      showToast: () => {},
    });

    // 1a) Whitelisted direct file (Douyin CDN) with extensionOnly while disconnected -> skippedExtensionRequiredCount = 1
    const whitelistedDirect = {
      platform: "douyin",
      content_id: "dy-wl-1",
      title: "Douyin Direct",
      default_item_id: "v1",
      items: [
        {
          id: "v1",
          type: "video",
          state: "ready",
          default: { variant_id: "vv1", source_id: "s1", url: "https://v26-web.douyinvod.com/demo.mp4" },
          variants: [{ id: "vv1", state: "ready", delivery: { kind: "file", sources: [{ id: "s1", url: "https://v26-web.douyinvod.com/demo.mp4", access: "direct", browser_fetch: "allowed" }] } }],
        },
      ],
    };
    let outDirect = null;
    await dl.downloadExternalMedia(whitelistedDirect, { extensionOnly: true, preferExtensionDirect: true, onOutcome: (o) => { outDirect = o; } });
    assert.equal(outDirect.skippedExtensionRequiredCount, 1);
    assert.equal(outDirect.skippedUnsupportedCount, 0);

    // 1b) Whitelisted referer-blocked direct file (Weibo CDN) -> skippedExtensionRequiredCount = 1
    const whitelistedBlocked = {
      platform: "weibo",
      content_id: "wb-blk-1",
      title: "Weibo Blocked",
      default_item_id: "v1",
      items: [
        {
          id: "v1",
          type: "video",
          state: "ready",
          default: { variant_id: "vv1", source_id: "s1", url: "https://f.video.weibocdn.com/demo.mp4" },
          variants: [{ id: "vv1", state: "ready", delivery: { kind: "file", sources: [{ id: "s1", url: "https://f.video.weibocdn.com/demo.mp4", access: "direct", browser_fetch: "blocked" }] } }],
        },
      ],
    };
    let outBlocked = null;
    await dl.downloadExternalMedia(whitelistedBlocked, { extensionOnly: true, preferExtensionDirect: true, onOutcome: (o) => { outBlocked = o; } });
    assert.equal(outBlocked.skippedExtensionRequiredCount, 1);
    assert.equal(outBlocked.skippedUnsupportedCount, 0);

    // 1c) Whitelisted single-stream HLS (video.twimg.com) -> skippedExtensionRequiredCount = 1
    const whitelistedHls = {
      platform: "x",
      content_id: "x-hls-1",
      title: "X HLS",
      default_item_id: "v1",
      items: [
        {
          id: "v1",
          type: "video",
          state: "ready",
          default: { variant_id: "vh1" },
          variants: [{ id: "vh1", state: "ready", delivery: { kind: "hls", scope: "single", sources: [{ id: "sh1", url: "https://video.twimg.com/ext_tw_video/1/pl/master.m3u8", access: "direct" }] } }],
        },
      ],
    };
    let outHls = null;
    await dl.downloadExternalMedia(whitelistedHls, { extensionOnly: true, preferExtensionDirect: true, onOutcome: (o) => { outHls = o; } });
    assert.equal(outHls.skippedExtensionRequiredCount, 1);
    assert.equal(outHls.skippedUnsupportedCount, 0);

    // 1d) Truly non-whitelisted CDN -> skippedUnsupportedCount = 1, skippedExtensionRequiredCount = 0
    const nonWhitelisted = {
      platform: "ytgeneric",
      content_id: "nonwl-1",
      title: "Other CDN",
      default_item_id: "v1",
      items: [
        {
          id: "v1",
          type: "video",
          state: "ready",
          default: { variant_id: "vv1", source_id: "s1", url: "https://obscure-cdn.example.org/video.mp4" },
          variants: [{ id: "vv1", state: "ready", delivery: { kind: "file", sources: [{ id: "s1", url: "https://obscure-cdn.example.org/video.mp4", access: "direct", browser_fetch: "allowed" }] } }],
        },
      ],
    };
    let outNonWl = null;
    await dl.downloadExternalMedia(nonWhitelisted, { extensionOnly: true, preferExtensionDirect: true, onOutcome: (o) => { outNonWl = o; } });
    assert.equal(outNonWl.skippedUnsupportedCount, 1);
    assert.equal(outNonWl.skippedExtensionRequiredCount, 0);
    assert.equal(store.downloads.length, 0);

    // 1e) [212-R2-P2-2] Concurrent Promise.all WeakMap isolation: interleaved rejections never clobber each other
    let concWl = null;
    let concNonWl = null;
    await Promise.all([
      dl.downloadExternalMedia(whitelistedDirect, { extensionOnly: true, preferExtensionDirect: true, onOutcome: (o) => { concWl = o; } }),
      dl.downloadExternalMedia(nonWhitelisted, { extensionOnly: true, preferExtensionDirect: true, onOutcome: (o) => { concNonWl = o; } }),
    ]);
    assert.equal(concWl.skippedExtensionRequiredCount, 1);
    assert.equal(concWl.skippedUnsupportedCount, 0);
    assert.equal(concNonWl.skippedUnsupportedCount, 1);
    assert.equal(concNonWl.skippedExtensionRequiredCount, 0);
  } finally {
    globalThis.chrome = prevChrome;
    invalidateExtensionPingCache();
  }

  // 2) [212-P2-4] Mobile TikTok retry turning into CONTENT_UNAVAILABLE clears desktopExtensionGuide + [212-R2-P2-2] ZH fallback & homepage useVideoParser propagation!
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148 Safari/604.1", maxTouchPoints: 5 },
  });
  try {
    const locale = ref("en");
    let clock = 1000;
    let attempt = 0;
    const batch = useBatchParser({
      locale,
      extensionState: ref({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
      pacer: createRateLimitPacer({ interItemGapMs: 0, now: () => clock, sleep: async (ms) => { clock += ms; } }),
      now: () => clock,
      pingExtension: async () => ({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
      fetchParse: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw Object.assign(new Error("Upstream blocked"), { code: "UPSTREAM_BLOCKED", status: 403 });
        }
        throw Object.assign(new Error("Content unavailable"), { code: "CONTENT_UNAVAILABLE", status: 404 });
      },
    });
    batch.startBatch("https://www.tiktok.com/@demo/video/7400000000000000001");
    for (let i = 0; i < 60 && batch.isRunning.value; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const tkItem = batch.items.value[0];
    assert.equal(tkItem.errorCode, "UPSTREAM_BLOCKED");
    assert.equal(tkItem.desktopExtensionGuide, true);

    // Retry -> now fails with CONTENT_UNAVAILABLE in catch branch -> desktopExtensionGuide MUST be cleared!
    batch.retryItem(tkItem.id);
    for (let i = 0; i < 60 && batch.isRunning.value; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(tkItem.errorCode, "CONTENT_UNAVAILABLE");
    assert.equal(tkItem.desktopExtensionGuide, false, "retrying into unrelated CONTENT_UNAVAILABLE must clear stale desktopExtensionGuide");
    assert.equal(tkItem.extensionAction, "");

    // Switch locale en -> zh-CN: CONTENT_UNAVAILABLE maps cleanly to Chinese fallback!
    locale.value = "zh-CN";
    await nextTick();
    assert.equal(CJK_RE.test(tkItem.errorMessage), true, `expected ZH fallback for CONTENT_UNAVAILABLE, got: ${tkItem.errorMessage}`);

    // 2b) Homepage useVideoParser mobile TikTok runtime propagation + reset on non-extension error
    let parseStep = 0;
    globalThis.fetch = async () => {
      parseStep += 1;
      if (parseStep === 1) {
        return new Response(
          JSON.stringify({ schema_version: "1.0", code: "UPSTREAM_BLOCKED", message: "Upstream blocked" }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ schema_version: "1.0", code: "CONTENT_UNAVAILABLE", message: "Not found" }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    };
    const hpLocale = ref("en");
    const hpStore = reactive({ resultData: null, resultVersion: 0, setResult(m) { this.resultData = m; }, clearResult() { this.resultData = null; } });
    const hpParser = useVideoParser({
      videoStore: hpStore,
      locale: hpLocale,
      showToast: () => {},
      pingExtension: async () => ({ connected: false, version: "", extensionId: "", capabilities: [], useSaveFilePicker: false }),
    });
    hpParser.inputUrl.value = "https://www.tiktok.com/@demo/video/7400000000000000001";
    await hpParser.parseVideo();
    assert.equal(hpParser.parseErrorCode.value, "UPSTREAM_BLOCKED");
    assert.equal(hpParser.extensionErrorAction.value, "");
    assert.equal(hpParser.desktopExtensionGuide.value, true, "homepage mobile TikTok must expose desktopExtensionGuide=true");

    hpParser.inputUrl.value = "https://v.douyin.com/removed-clip/";
    await hpParser.parseVideo();
    assert.equal(hpParser.parseErrorCode.value, "CONTENT_UNAVAILABLE");
    assert.equal(hpParser.desktopExtensionGuide.value, false, "non-extension error must reset desktopExtensionGuide=false");
  } finally {
    globalThis.fetch = origFetch;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    else delete globalThis.navigator;
  }
});
