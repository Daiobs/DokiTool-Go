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
});
