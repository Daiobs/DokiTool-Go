import test from "node:test";
import assert from "node:assert/strict";
import { createSSRApp, h, reactive } from "vue";
import { renderToString } from "vue/server-renderer";
import JSZip from "jszip";
import {
  MAX_WEB_ZIP_ARCHIVE_BYTES,
  MAX_WEB_ZIP_DEFERRED_ITEMS,
  evaluateSingleTargetForWebZip,
  evaluateWebZipBatchCapability,
  formatWebZipBlockedMessage,
} from "../src/core/media/index.ts";
import {
  createArchiveController,
  createPublicDownloadActions,
} from "../src/composables/download/archive.ts";
import { getDownloadTarget } from "../src/utils/mediaContract.ts";
import { loadSfc, loadSfcModule } from "./helpers/loadSfc.mjs";

const API_CTX = { apiOrigin: "https://snap.dokitool.com" };

function makeBilibili540PWork(totalEpisodes = 540) {
  const p2Ready = {
    id: "BV14J4114768-p2",
    type: "video",
    index: 2,
    title: "P2 课程导学",
    state: "ready",
    default: {
      variant_id: "mp4-720",
      source_id: "akam",
      url: "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/p2_720p.mp4",
    },
    variants: [
      {
        id: "mp4-720",
        label: "720p",
        state: "ready",
        metadata: {
          width: 1280,
          height: 720,
          has_audio: true,
          extension: "mp4",
          mime_type: "video/mp4",
        },
        delivery: {
          kind: "file",
          sources: [
            {
              id: "akam",
              url: "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/p2_720p.mp4",
              access: "direct",
            },
          ],
        },
      },
      {
        id: "dash-80-avc",
        label: "1080p DASH",
        state: "ready",
        metadata: {
          width: 1920,
          height: 1080,
          has_audio: true,
          extension: "mp4",
          mime_type: "video/mp4",
        },
        delivery: {
          kind: "mux",
          output: {
            container: "mp4",
            extension: "mp4",
            mime_type: "video/mp4",
          },
          resources: [
            {
              id: "v",
              role: "video",
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "bv",
                    url: "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/p2_v.m4s",
                    access: "direct",
                    browser_fetch: "blocked",
                  },
                ],
              },
            },
            {
              id: "a",
              role: "audio",
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "ba",
                    url: "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/p2_a.m4s",
                    access: "direct",
                    browser_fetch: "blocked",
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  };

  const items = [];
  for (let i = 1; i <= totalEpisodes; i++) {
    if (i === 2) {
      items.push(p2Ready);
    } else {
      items.push({
        id: `BV14J4114768-p${i}`,
        type: "video",
        index: i,
        title: `P${i} 分集`,
        state: "deferred",
        default: null,
        default_unavailable_reason: "needs_resolve",
        resolve_url: `/api/resolve?schema_version=1.0&item_id=BV14J4114768-p${i}`,
      });
    }
  }
  return {
    platform: "bilibili",
    content_id: "BV14J4114768",
    title: "540P 编程课程合集",
    source_url: "https://www.bilibili.com/video/BV14J4114768?p=2",
    default_item_id: "BV14J4114768-p2",
    items,
  };
}

function makeReadyFileItem(id, url, options = {}) {
  const variants = [
    {
      id: "file-720",
      label: "720p",
      state: "ready",
      metadata: {
        width: 1280,
        height: 720,
        has_audio: true,
        extension: options.ext || "mp4",
        mime_type: options.mime || "video/mp4",
      },
      delivery: {
        kind: "file",
        sources: [
          {
            id: "s1",
            url,
            access: "direct",
            ...(options.sizeBytes ? { size_bytes: options.sizeBytes } : {}),
            ...(options.browserFetch ? { browser_fetch: options.browserFetch } : {}),
          },
        ],
      },
    },
  ];
  if (options.withOptionalMux) {
    variants.push({
      id: "mux-1080",
      label: "1080p DASH",
      state: "ready",
      metadata: {
        width: 1920,
        height: 1080,
        has_audio: true,
        extension: "mp4",
        mime_type: "video/mp4",
      },
      delivery: {
        kind: "mux",
        output: { container: "mp4", extension: "mp4", mime_type: "video/mp4" },
        resources: [
          {
            id: "v",
            role: "video",
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "mv",
                  url: "https://cdn.example.test/v.m4s",
                  access: "direct",
                },
              ],
            },
          },
          {
            id: "a",
            role: "audio",
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "ma",
                  url: "https://cdn.example.test/a.m4s",
                  access: "direct",
                },
              ],
            },
          },
        ],
      },
    });
  }
  return {
    id,
    type: options.type || "video",
    index: options.index || 1,
    state: "ready",
    default: { variant_id: "file-720", source_id: "s1", url },
    variants,
  };
}

test("P1-1 data-table: evaluateWebZipBatchCapability enforces consistent pre-checks across 540P, optional mux, deferred cap, CORS, and size limits", () => {
  const bili540 = makeBilibili540PWork(540);
  const p1 = bili540.items[0]; // deferred
  const p2 = bili540.items[1]; // ready 720p file + optional 1080p mux
  const p3 = bili540.items[2]; // deferred

  // 1. Default all 540 items (0 selected) -> blocked upfront
  const dAll = evaluateWebZipBatchCapability({
    entries: bili540.items.map((item) => ({ item })),
    allWorkItems: bili540.items,
    apiContext: API_CTX,
  });
  assert.equal(dAll.eligible, false);
  assert.equal(dAll.reason, "deferred_with_complex_media");
  assert.equal(dAll.deferredCount, 539);
  assert.equal(dAll.canOfferExtensionFallback, true);

  // 2. 2-item batch (ready P2 + deferred P1) -> blocked upfront despite P2's default being file!
  const dTwoMixed = evaluateWebZipBatchCapability({
    entries: [{ item: p1 }, { item: p2 }],
    allWorkItems: bili540.items,
    apiContext: API_CTX,
  });
  assert.equal(dTwoMixed.eligible, false);
  assert.equal(dTwoMixed.reason, "deferred_with_complex_media");

  // 3. 2 deferred items (P1 + P3) -> blocked upfront via ready sibling P2
  const dTwoDeferred = evaluateWebZipBatchCapability({
    entries: [{ item: p1 }, { item: p3 }],
    allWorkItems: bili540.items,
    apiContext: API_CTX,
  });
  assert.equal(dTwoDeferred.eligible, false);
  assert.equal(dTwoDeferred.reason, "deferred_with_complex_media");

  // 4. Only 1 ready item (P2 with 720p file selected, 0 deferred) -> allowed (optional sibling mux does NOT over-block selected clean file)
  const dSingleReady = evaluateWebZipBatchCapability({
    entries: [{ item: p2 }],
    allWorkItems: bili540.items,
    apiContext: API_CTX,
  });
  assert.equal(dSingleReady.eligible, true);
  assert.equal(dSingleReady.reason, null);

  // 5. Two ALREADY-READY clean file items that ALSO carry unselected optional mux variants -> allowed!
  const readyOptA = makeReadyFileItem("opt-a", "https://media.example.test/a.mp4", {
    index: 1,
    withOptionalMux: true,
    sizeBytes: 1024,
  });
  const readyOptB = makeReadyFileItem("opt-b", "https://media.example.test/b.mp4", {
    index: 2,
    withOptionalMux: true,
    sizeBytes: 2048,
  });
  const dReadyOptMux = evaluateWebZipBatchCapability({
    entries: [{ item: readyOptA }, { item: readyOptB }],
    allWorkItems: [readyOptA, readyOptB],
    apiContext: API_CTX,
  });
  assert.equal(dReadyOptMux.eligible, true);
  assert.equal(dReadyOptMux.knownBytes, 3072);

  // 6. Switching one ready item's explicit choice to mux-1080 -> immediately blocked as requires_mux
  const dSelectedMux = evaluateWebZipBatchCapability({
    entries: [
      { item: readyOptA, choice: { variant_id: "mux-1080" } },
      { item: readyOptB },
    ],
    allWorkItems: [readyOptA, readyOptB],
    apiContext: API_CTX,
  });
  assert.equal(dSelectedMux.eligible, false);
  assert.equal(dSelectedMux.reason, "requires_mux");

  // 7. Pure-file work with NO mux/blocked siblings: > MAX_WEB_ZIP_DEFERRED_ITEMS deferred -> blocked as too_many_deferred
  const pureReady = makeReadyFileItem("pure-1", "https://media.example.test/p1.mp4", { index: 1 });
  const pureDeferred = Array.from({ length: MAX_WEB_ZIP_DEFERRED_ITEMS + 2 }, (_, idx) => ({
    id: `pure-d-${idx + 2}`,
    type: "video",
    index: idx + 2,
    state: "deferred",
    default: null,
    default_unavailable_reason: "needs_resolve",
    resolve_url: `/api/resolve?item_id=pure-d-${idx + 2}`,
  }));
  const dTooManyDeferred = evaluateWebZipBatchCapability({
    entries: [{ item: pureReady }, ...pureDeferred.map((item) => ({ item }))],
    allWorkItems: [pureReady, ...pureDeferred],
    apiContext: API_CTX,
  });
  assert.equal(dTooManyDeferred.eligible, false);
  assert.equal(dTooManyDeferred.reason, "too_many_deferred");

  // 8. Pure-file work with small deferred count (<= MAX_WEB_ZIP_DEFERRED_ITEMS) -> allowed for bounded resolve
  const dSmallDeferred = evaluateWebZipBatchCapability({
    entries: [{ item: pureReady }, { item: pureDeferred[0] }, { item: pureDeferred[1] }],
    allWorkItems: [pureReady, ...pureDeferred],
    apiContext: API_CTX,
  });
  assert.equal(dSmallDeferred.eligible, true);
  assert.equal(dSmallDeferred.deferredCount, 2);

  // 9. Upfront declared total size > 500 MiB -> blocked as size_limit_exceeded
  const bigA = makeReadyFileItem("big-a", "https://media.example.test/big-a.mp4", {
    sizeBytes: 300 * 1024 * 1024,
  });
  const bigB = makeReadyFileItem("big-b", "https://media.example.test/big-b.mp4", {
    sizeBytes: 250 * 1024 * 1024,
  });
  const dOversize = evaluateWebZipBatchCapability({
    entries: [{ item: bigA }, { item: bigB }],
    allWorkItems: [bigA, bigB],
    apiContext: API_CTX,
    maxArchiveBytes: MAX_WEB_ZIP_ARCHIVE_BYTES,
  });
  assert.equal(dOversize.eligible, false);
  assert.equal(dOversize.reason, "size_limit_exceeded");

  // 10. Unavailable item -> unavailable_or_expired (no extension fallback)
  const unavail = {
    id: "u-1",
    type: "video",
    state: "unavailable",
    default: null,
    default_unavailable_reason: "unavailable",
    error: { code: "CONTENT_UNAVAILABLE", message: "已下架" },
  };
  const dUnavail = evaluateWebZipBatchCapability({
    entries: [{ item: pureReady }, { item: unavail }],
    allWorkItems: [pureReady, unavail],
    apiContext: API_CTX,
  });
  assert.equal(dUnavail.eligible, false);
  assert.equal(dUnavail.reason, "unavailable_or_expired");
  assert.equal(dUnavail.canOfferExtensionFallback, false);

  // 11. UI hint copy must stay concise, accurate, and never promise non-existent Web muxing or leak "打包ZIP" button copy
  const zhHint = formatWebZipBlockedMessage("deferred_with_complex_media", "zh-CN", "ui");
  assert.match(zhHint, /未解析分集|音视频合流/);
  assert.match(zhHint, /Chrome 扩展/);
  assert.doesNotMatch(zhHint, /打包ZIP/);
  const enHint = formatWebZipBlockedMessage("deferred_with_complex_media", "en", "ui");
  assert.match(enHint, /Web ZIP is unavailable/);
});

test("P1-1 execution layer: blocks Bilibili 540P without 0% orphan tasks, deduplicates click races, and preserves extension handoff & direct archiveItems guard", async () => {
  const bili540 = makeBilibili540PWork(540);
  const twoBatch = [bili540.items[0], bili540.items[1]];

  // A. Non-extension click on 2-item Bilibili 540P batch -> 0 archiveItems, 0 downloads, 1 warning toast, 1 extension guide
  {
    const downloads = [];
    const toasts = [];
    let archiveCalls = 0;
    let requireExtCalls = 0;
    let resolveExtCheck;
    const extGate = new Promise((resolve) => {
      resolveExtCheck = () => resolve(false);
    });

    const actions = createPublicDownloadActions({
      videoStore: { resultData: bili540, downloads },
      showToast: (msg, type) => toasts.push({ msg, type }),
      selection: {
        selectionFor: () => null,
        list: { value: bili540.items },
        getBatchVideos: () => twoBatch,
      },
      apiContext: API_CTX,
      snapshotItem: (item) => ({ item, choice: null, version: 1 }),
      isExtensionConnected: () => extGate,
      onRequireExtension: () => {
        requireExtCalls++;
      },
      enqueueItem: async () => true,
      archiveItems: async () => {
        archiveCalls++;
      },
    });

    // Simulate rapid double-click race while isExtensionConnected() is still pending
    const p1 = actions.downloadVideosAsZip(twoBatch);
    const p2 = actions.downloadVideosAsZip(twoBatch);
    resolveExtCheck();
    await Promise.all([p1, p2]);

    assert.equal(archiveCalls, 0, "must never invoke archiveItems on blocked Bilibili 540P batch");
    assert.equal(downloads.length, 0, "must leave zero 0% orphan download tasks");
    assert.equal(requireExtCalls, 1, "rapid double-click must not double-trigger extension modal");
    assert.equal(toasts.length, 1, "rapid double-click must emit only one warning toast");
    assert.equal(toasts[0].type, "warning");
    assert.match(toasts[0].msg, /网页 ZIP 不适用/);
  }

  // B. Connected extension -> delegates selected items to enqueueItem without JSZip
  {
    const enqueued = [];
    const toasts = [];
    let archiveCalls = 0;
    const actions = createPublicDownloadActions({
      videoStore: { resultData: bili540 },
      showToast: (msg, type) => toasts.push({ msg, type }),
      selection: {
        selectionFor: () => null,
        list: { value: bili540.items },
        getBatchVideos: () => twoBatch,
      },
      apiContext: API_CTX,
      snapshotItem: (item) => ({ item, choice: null, version: 1 }),
      isExtensionConnected: async () => true,
      enqueueItem: async (snap) => {
        enqueued.push(snap.item.id);
        return true;
      },
      archiveItems: async () => {
        archiveCalls++;
      },
    });
    await actions.downloadVideosAsZip(twoBatch);
    assert.equal(archiveCalls, 0);
    assert.deepEqual(enqueued, ["BV14J4114768-p1", "BV14J4114768-p2"]);
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].msg, /扩展逐项下载/);
  }

  // C. Direct bypass call to archiveItems() on blocked batch -> still guarded BEFORE runArchive (0 download records!)
  {
    const downloads = [];
    const toasts = [];
    const videoStore = {
      resultData: bili540,
      downloads,
      addDownload: (entry) => {
        downloads.push({ id: downloads.length + 1, ...entry });
        return downloads.length;
      },
      updateDownload: () => {},
    };
    const ctrl = createArchiveController({
      videoStore,
      showToast: (msg, type) => toasts.push({ msg, type }),
      apiContext: API_CTX,
      archiveRetries: new Map(),
      ownsTask: () => true,
      monitorTransfer: () => ({ receive: () => {}, finish: () => {} }),
      snapshotTarget: (s, item) => getDownloadTarget(item, s.choice ?? null, API_CTX),
      preparedSnapshot: (s) => s,
      resolvedTarget: async () => {
        throw new Error("must not call resolvedTarget on precheck-blocked archiveItems");
      },
    });
    await ctrl.archiveItems(
      twoBatch.map((item) => ({ item, choice: null, version: 1 })),
      "bypass.zip",
    );
    assert.equal(downloads.length, 0, "direct archiveItems bypass must not create a 0% task");
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].type, "warning");
  }
});

test("P1-1 small pure-file deferred ZIP: shows observable '解析分集 N/M' step and fails boundedly if resolved episode is mux/blocked/oversized", async () => {
  const readyItem1 = makeReadyFileItem("p1", "https://media.example.test/p1.mp4", {
    index: 1,
    sizeBytes: 8,
  });
  const deferredItem2 = {
    id: "p2",
    type: "video",
    index: 2,
    state: "deferred",
    default: null,
    default_unavailable_reason: "needs_resolve",
    resolve_url: "/api/resolve?item_id=p2",
  };
  const workData = {
    platform: "demo",
    title: "Small Pure Batch",
    default_item_id: "p1",
    items: [readyItem1, deferredItem2],
  };

  const origFetch = globalThis.fetch;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  const origDoc = globalThis.document;
  const capturedBlobs = [];
  URL.createObjectURL = (blob) => {
    capturedBlobs.push(blob);
    return "blob:test-zip";
  };
  URL.revokeObjectURL = () => {};
  globalThis.document = {
    createElement: () => ({
      click() {},
      remove() {},
      addEventListener() {},
      removeEventListener() {},
    }),
    body: { appendChild() {} },
  };

  try {
    // 1. Small deferred pure-file batch succeeds AND reports observable "解析分集 2/2..." with status="preparing"
    const statusHistory = [];
    const downloads = [];
    const videoStore = {
      resultData: workData,
      downloads,
      addDownload: (entry) => {
        const rec = { id: downloads.length + 1, ...entry };
        downloads.push(rec);
        return rec.id;
      },
      updateDownload: (id, patch) => {
        const rec = downloads.find((d) => d.id === id);
        Object.assign(rec, patch);
        if (patch.statusText || patch.status) {
          statusHistory.push({ status: rec.status, statusText: rec.statusText });
        }
      },
    };
    const payloadA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const payloadB = new Uint8Array([9, 8, 7, 6, 5, 4]);
    globalThis.fetch = async (url) => {
      const body = String(url).includes("p1") ? payloadA : payloadB;
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(body.byteLength),
        },
      });
    };
    const resolvedP2 = makeReadyFileItem("p2", "https://media.example.test/p2.mp4", {
      index: 2,
      sizeBytes: payloadB.byteLength,
    });
    const ctrl = createArchiveController({
      videoStore,
      showToast: () => {},
      apiContext: API_CTX,
      archiveRetries: new Map(),
      ownsTask: () => true,
      monitorTransfer: () => ({ receive: () => {}, finish: () => {} }),
      snapshotTarget: (s, item) => getDownloadTarget(item, s.choice ?? null, API_CTX),
      preparedSnapshot: (s, item) => ({ ...s, item }),
      resolvedTarget: async (snap) => {
        const item = snap.item.id === "p2" ? resolvedP2 : snap.item;
        return { item, target: getDownloadTarget(item, null, API_CTX) };
      },
    });
    await ctrl.archiveItems(
      [
        { item: readyItem1, choice: null, version: 1 },
        { item: deferredItem2, choice: null, version: 1 },
      ],
      "small_2P.zip",
    );
    assert.equal(downloads[0].status, "completed");
    assert.ok(
      statusHistory.some(
        (s) => s.status === "preparing" && s.statusText === "解析分集 2/2...",
      ),
      `expected observable preparing resolve status, got ${JSON.stringify(statusHistory)}`,
    );
    assert.equal(capturedBlobs.length, 1);
    const zip = await JSZip.loadAsync(await capturedBlobs[0].arrayBuffer());
    assert.equal(Object.keys(zip.files).length, 2);

    // 2. Post-resolve bounded failure when deferred item resolves to CORS/referer-blocked source (0 bytes fetched for p2!)
    const fetchedUrls = [];
    globalThis.fetch = async (url) => {
      fetchedUrls.push(String(url));
      return new Response(payloadA, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(payloadA.byteLength),
        },
      });
    };
    const downloads2 = [];
    const videoStore2 = {
      resultData: workData,
      downloads: downloads2,
      addDownload: (entry) => {
        const rec = { id: downloads2.length + 1, ...entry };
        downloads2.push(rec);
        return rec.id;
      },
      updateDownload: (id, patch) => {
        Object.assign(downloads2.find((d) => d.id === id), patch);
      },
    };
    const blockedP2 = makeReadyFileItem("p2", "https://v16.tiktokcdn.com/p2.mp4", {
      index: 2,
      browserFetch: "blocked",
    });
    const ctrl2 = createArchiveController({
      videoStore: videoStore2,
      showToast: () => {},
      apiContext: API_CTX,
      archiveRetries: new Map(),
      ownsTask: () => true,
      monitorTransfer: () => ({ receive: () => {}, finish: () => {} }),
      snapshotTarget: (s, item) => getDownloadTarget(item, s.choice ?? null, API_CTX),
      preparedSnapshot: (s, item) => ({ ...s, item }),
      resolvedTarget: async (snap) => {
        const item = snap.item.id === "p2" ? blockedP2 : snap.item;
        return { item, target: getDownloadTarget(item, null, API_CTX) };
      },
    });
    await ctrl2.archiveItems(
      [
        { item: readyItem1, choice: null, version: 1 },
        { item: deferredItem2, choice: null, version: 1 },
      ],
      "blocked_post_resolve.zip",
    );
    assert.equal(downloads2[0].status, "failed");
    assert.match(downloads2[0].error, /防盗链|Chrome 官方扩展/);
    assert.deepEqual(fetchedUrls, ["https://media.example.test/p1.mp4"]);
  } finally {
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
    globalThis.document = origDoc;
  }
});

test("P1-1 UI layer (ResultSection.vue): hides ZIP & shows clear hint on non-ext Bilibili 540P, reacts to selection/quality/extension state, and keeps normal ZIP", async () => {
  const { useVideoSelection } = await loadSfcModule(
    new URL("../src/composables/useVideoSelection.ts", import.meta.url),
    { modules: { "../services/apiConfig": { apiConfig: { baseUrl: "" } } } },
  );
  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
        "./VideoPlaylist.vue": { default: { render: () => h("div", { class: "test-playlist" }) } },
      },
    },
  );

  const renderSection = async (resultData, selection, options = {}) => {
    const app = createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData,
          resultVersion: 1,
          locale: options.locale || "zh-CN",
          selection,
          isDownloading: false,
          resolvingIds: new Set(),
          formatNumber: (n) => String(n),
          formatDuration: (ms) => `${Math.round(ms / 1000)}s`,
          extensionState: options.extensionState || {
            connected: false,
            version: "",
            capabilities: [],
          },
        }),
    });
    return renderToString(app);
  };

  // 1. Bilibili 540P without extension:
  //    a) 0 selected (default all 540) -> ZIP hidden + clear Chinese hint shown
  const bili540 = makeBilibili540PWork(540);
  const store540 = reactive({ resultData: bili540 });
  const sel540 = useVideoSelection({ videoStore: store540 });
  sel540.reset();
  const htmlAll = await renderSection(bili540, sel540);
  assert.doesNotMatch(htmlAll, /打包ZIP/, "540P default-all without extension must hide ZIP button");
  assert.match(htmlAll, /data-batch-zip-hint/, "540P without extension must render clear ZIP guidance");
  assert.match(htmlAll, /网页 ZIP 不适用/);

  //    b) 2 selected (P1 deferred + P2 ready) -> ZIP STILL hidden + clear Chinese hint shown
  sel540.toggleSelect(0);
  sel540.toggleSelect(1);
  const htmlTwo = await renderSection(bili540, sel540);
  assert.doesNotMatch(htmlTwo, /打包ZIP/, "2-item Bilibili batch with deferred episode must hide ZIP button");
  assert.match(htmlTwo, /data-batch-zip-hint/);

  //    c) Select only P2 (ready 720p file, 0 deferred) -> ZIP button reactively appears as 选中打包ZIP!
  sel540.clearSelection();
  sel540.toggleSelect(1);
  const htmlOnlyReady = await renderSection(bili540, sel540);
  assert.match(htmlOnlyReady, /选中打包ZIP/, "single ready file selection must remain downloadable");
  assert.doesNotMatch(htmlOnlyReady, /data-batch-zip-hint/);

  //    d) Select all 540 -> ZIP hidden + hint shown
  sel540.selectAll();
  const htmlSelectAll = await renderSection(bili540, sel540);
  assert.doesNotMatch(htmlSelectAll, /打包ZIP/);
  assert.match(htmlSelectAll, /data-batch-zip-hint/);

  //    e) Connected MV3 extension -> ZIP hidden AND no "install extension" hint clutter; keeps 下载选中
  const htmlWithExt = await renderSection(bili540, sel540, {
    extensionState: {
      connected: true,
      version: "0.1.1",
      capabilities: ["dash_mux", "direct_download"],
    },
  });
  assert.doesNotMatch(htmlWithExt, /打包ZIP/);
  assert.doesNotMatch(htmlWithExt, /data-batch-zip-hint/, "connected extension must not show non-extension ZIP hint");
  assert.match(htmlWithExt, /下载选中/);

  // 2. Normal 2-video ready work (with optional unselected mux):
  //    - 0 selected -> 全部打包ZIP
  //    - 2 selected -> 选中打包ZIP
  //    - Switch item 1 quality to mux-1080 -> ZIP hidden + hint shown!
  const normalReadyWork = {
    platform: "douyin",
    title: "Normal Ready Dual",
    source_url: "https://www.douyin.com/video/123",
    default_item_id: "r1",
    items: [
      makeReadyFileItem("r1", "https://media.example.test/r1.mp4", {
        index: 1,
        withOptionalMux: true,
      }),
      makeReadyFileItem("r2", "https://media.example.test/r2.mp4", {
        index: 2,
        withOptionalMux: true,
      }),
    ],
  };
  const storeNormal = reactive({ resultData: normalReadyWork });
  const selNormal = useVideoSelection({ videoStore: storeNormal });
  selNormal.reset();
  const htmlNormalAll = await renderSection(normalReadyWork, selNormal);
  assert.match(htmlNormalAll, /全部打包ZIP/);

  selNormal.toggleSelect(0);
  selNormal.toggleSelect(1);
  const htmlNormalSel = await renderSection(normalReadyWork, selNormal);
  assert.match(htmlNormalSel, /选中打包ZIP/);

  selNormal.choose({ variant_id: "mux-1080" }, "r1");
  const htmlQualityMux = await renderSection(normalReadyWork, selNormal);
  assert.doesNotMatch(htmlQualityMux, /打包ZIP/, "switching selected quality to mux must immediately hide ZIP");
  assert.match(htmlQualityMux, /data-batch-zip-hint/);
});
