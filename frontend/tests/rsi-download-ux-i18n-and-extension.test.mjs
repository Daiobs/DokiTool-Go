import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as vue from "vue";
import { loadSfc, loadSfcModule } from "./helpers/loadSfc.mjs";
import {
  loadExtensionFlowModules,
  loadSidePanelSfc,
  mountSfcTree,
  createMockMv3Environment,
} from "./helpers/extensionDownloadFlowHarness.mjs";
import { formatRemainingEta } from "../src/core/media/index.ts";
import {
  createLocalizedMessage,
  formatDownloadMessage,
  localizeApiErrorMessage,
  localizeDownloadError,
  localizeSavePathLabel,
  translateStatusTextForLocale,
} from "../src/utils/downloadI18n.ts";
import { resolveDecodedLength } from "../public/downloads/decoded-length.js";
import { downloadBlob } from "../src/downloads/blob.ts";
import { createTaskControls } from "../src/composables/download/taskControls.ts";
import { useVideoParser } from "../src/composables/useVideoParser.ts";

const { createRenderer, h, markRaw, nextTick, ref } = vue;

let DownloadCard;
let HeroSection;
let SidePanelDownloads;
let storage;
let sidePanelHostMod;
let uiTargetHelpersMod;
let backgroundMod;
let extensionDownloadMod;

before(async () => {
  const transition = { setup: (_, { slots }) => () => slots.default?.() };
  DownloadCard = await loadSfc(
    new URL("../src/components/DownloadCard.vue", import.meta.url),
    {
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        vue: { ...vue, Transition: transition, TransitionGroup: transition },
      },
    },
  );
  HeroSection = await loadSfc(
    new URL("../src/components/HeroSection.vue", import.meta.url),
    {
      resolve: (spec) => {
        if (spec.endsWith("apiConfig")) return { apiConfig: { baseUrl: "" } };
        return undefined;
      },
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        vue: { ...vue, Transition: transition, TransitionGroup: transition },
      },
    },
  );
  ({ storage, sidePanelHostMod, uiTargetHelpersMod, backgroundMod } = await loadExtensionFlowModules());
  extensionDownloadMod = await import("../src/extension/extensionDownload.ts");
  SidePanelDownloads = await loadSidePanelSfc(
    "../src/extension/components/SidePanelDownloads.vue",
  );
});

beforeEach(() => {
  storage.resetInMemoryExtensionStorage();
});

const textOf = (node) =>
  [node.text || "", ...(node.children || []).map(textOf)].join("");
const descendants = (node, pred) => [
  ...(pred(node) ? [node] : []),
  ...(node.children || []).flatMap((c) => descendants(c, pred)),
];

async function mountDownloadCard(t, downloads, { locale = "zh-CN", retryingFailed = false } = {}) {
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
  };
  const values = new Map([["dokitool.download-panel", "expanded"]]);
  const memStorage = {
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, String(v)),
    removeItem: (k) => values.delete(k),
  };
  globalThis.window = {
    location: { search: "" },
    localStorage: memStorage,
    sessionStorage: memStorage,
    setTimeout,
    clearTimeout,
  };
  globalThis.document = { activeElement: null };

  const element = (type, text = "") =>
    markRaw({
      type,
      text,
      props: {},
      children: [],
      parent: null,
      style: {},
      contains(node) {
        for (let cur = node; cur; cur = cur.parent) if (cur === this) return true;
        return false;
      },
      setAttribute(name, value) {
        this.props[name] = value;
      },
      removeAttribute(name) {
        delete this.props[name];
      },
      getAttribute(name) {
        return this.props[name];
      },
    });
  const detach = (node) => {
    if (node.parent) {
      node.parent.children = node.parent.children.filter((c) => c !== node);
    }
    node.parent = null;
  };
  const renderer = createRenderer({
    createElement: element,
    createText: (txt) => element("#text", txt),
    createComment: (txt) => element("#comment", txt),
    setText(node, txt) {
      node.text = txt;
    },
    setElementText(node, txt) {
      node.text = txt;
      node.children = [];
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) =>
      node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    insert(node, parent, anchor) {
      detach(node);
      node.parent = parent;
      const idx = parent.children.indexOf(anchor);
      parent.children.splice(idx < 0 ? parent.children.length : idx, 0, node);
    },
    remove: detach,
    patchProp(node, key, _, value) {
      node.props[key] = value;
      if (key === "style" && value) Object.assign(node.style, value);
    },
  });

  const state = ref(downloads);
  const localeRef = ref(locale);
  const retryingRef = ref(retryingFailed);
  const events = [];
  const root = element("root");
  const app = renderer.createApp({
    render: () =>
      h(DownloadCard, {
        downloads: state.value,
        locale: localeRef.value,
        retryingFailed: retryingRef.value,
        onRetryFailed: (ids) => events.push(["retry-failed", ids]),
        onRetry: (id) => events.push(["retry", id]),
        onCancel: (id) => events.push(["cancel", id]),
      }),
  });
  let stopped = false;
  const stop = () => {
    if (!stopped) {
      app.unmount();
      stopped = true;
    }
  };
  t.after(() => {
    stop();
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });
  const flush = async () => {
    await nextTick();
    await nextTick();
  };
  app.mount(root);
  await flush();
  return { root, state, locale: localeRef, retrying: retryingRef, events, flush, stop };
}

test("Shared formatRemainingEta: bilingual ZH/EN formatting and strict honesty guards", () => {
  // Exact byte transfer past warmup
  assert.equal(
    formatRemainingEta(2 * 1024 * 1024, 12 * 1024 * 1024, 1024 * 1024, "downloading", true, "zh-CN"),
    "剩余 10 秒",
  );
  assert.equal(
    formatRemainingEta(2 * 1024 * 1024, 12 * 1024 * 1024, 1024 * 1024, "downloading", true, "en"),
    "10s left",
  );
  assert.equal(
    formatRemainingEta(10 * 1024 * 1024, 15 * 1024 * 1024, 1024 * 1024, "downloading", true, "en"),
    "5s left",
  );
  assert.equal(
    formatRemainingEta(10 * 1024 * 1024, 10.4 * 1024 * 1024, 1024 * 1024, "downloading", true, "en"),
    "Almost done",
  );
  assert.equal(
    formatRemainingEta(10 * 1024 * 1024, 100 * 1024 * 1024, 1024 * 1024, "downloading", true, "en"),
    "1m 30s left",
  );
  assert.equal(
    formatRemainingEta(10 * 1024 * 1024, 3730 * 1024 * 1024, 1024 * 1024, "downloading", true, "en"),
    "1h 2m left",
  );

  // Strict honesty guards: suppress when totalIsExact is false, status != downloading, warmup not reached, or speed < 1 KiB/s
  assert.equal(
    formatRemainingEta(2 * 1024 * 1024, 12 * 1024 * 1024, 1024 * 1024, "downloading", false, "en"),
    "",
  );
  assert.equal(
    formatRemainingEta(2 * 1024 * 1024, 12 * 1024 * 1024, 1024 * 1024, "muxing", true, "en"),
    "",
  );
  assert.equal(
    formatRemainingEta(2 * 1024 * 1024, 12 * 1024 * 1024, 1024 * 1024, "saving", true, "zh-CN"),
    "",
  );
  assert.equal(
    formatRemainingEta(100 * 1024, 100 * 1024 * 1024, 1024 * 1024, "downloading", true, "en"),
    "",
  );
  assert.equal(
    formatRemainingEta(2 * 1024 * 1024, 12 * 1024 * 1024, 512, "downloading", true, "en"),
    "",
  );
  assert.equal(
    formatRemainingEta(2 * 1024 * 1024, 90000 * 1024 * 1024, 1024 * 1024, "downloading", true, "en"),
    "",
  );
});

test("Web DownloadCard: honest ETA gating, Retry failed (N) eligibility, and reactive zh-CN <-> en switching", async (t) => {
  const tasks = [
    {
      id: 1,
      filename: "video_exact.mp4",
      status: "downloading",
      progressKind: "bytes",
      loaded: 20 * 1024 * 1024,
      total: 40 * 1024 * 1024,
      totalIsExact: true,
      speed: 2 * 1024 * 1024,
      percent: 50,
      statusText: "扩展下载中...",
      statusMessage: createLocalizedMessage("status_ext_downloading"),
      savePathKey: "ext_direct",
      savePath: "extension",
      savePathLabel: "保存路径：Chrome 扩展后台下载",
    },
    {
      id: 2,
      filename: "zip_est.zip",
      status: "downloading",
      progressKind: "bytes",
      loaded: 20 * 1024 * 1024,
      total: 40 * 1024 * 1024,
      totalIsExact: false,
      speed: 2 * 1024 * 1024,
      percent: 50,
      statusText: "正在流式写入打包文件 1/3...",
    },
    {
      id: 3,
      filename: "yt_mux.mp4",
      status: "downloading",
      extPhase: "muxing",
      progressKind: "bytes",
      loaded: 30 * 1024 * 1024,
      total: 40 * 1024 * 1024,
      totalIsExact: true,
      speed: 2 * 1024 * 1024,
      percent: 75,
      statusText: "扩展无损合流中...",
    },
    {
      id: 4,
      filename: "fail_1.mp4",
      url: "https://cdn.example.test/1.mp4",
      status: "failed",
      progressKind: "bytes",
      loaded: 0,
      total: 0,
      percent: 0,
      error: "签名链接已过期",
      extErrorCode: "MEDIA_URL_EXPIRED",
      statusText: "下载失败",
    },
    {
      id: 5,
      filename: "fail_2.mp4",
      url: "https://cdn.example.test/2.mp4",
      status: "interrupted",
      progressKind: "bytes",
      loaded: 100,
      total: 200,
      percent: 50,
      error: "Custom upstream HTTP 503 trace",
      statusText: "下载连接已中断",
    },
    {
      id: 6,
      filename: "cancelled.mp4",
      url: "https://cdn.example.test/c.mp4",
      status: "cancelled",
      progressKind: "bytes",
      loaded: 0,
      total: 0,
      percent: 0,
      statusText: "已取消",
    },
    {
      id: 7,
      filename: "lost.mp4",
      deliveryId: "d-lost",
      status: "failed",
      progressKind: "bytes",
      loaded: 0,
      total: 0,
      percent: 0,
      statusText: "下载连接已中断",
    },
    {
      id: 8,
      filename: "blocked.mp4",
      url: "https://cdn.example.test/nr.mp4",
      status: "failed",
      canRetry: false,
      progressKind: "bytes",
      loaded: 0,
      total: 0,
      percent: 0,
      statusText: "未授权媒体域名",
    },
  ];

  const view = await mountDownloadCard(t, tasks, { locale: "zh-CN" });

  // Only id=1 should render data-download-eta (id=2 has totalIsExact=false, id=3 has extPhase=muxing)
  const zhEtaNodes = descendants(view.root, (n) => "data-download-eta" in (n.props || {}));
  assert.equal(zhEtaNodes.length, 1);
  assert.match(textOf(zhEtaNodes[0]), /剩余 10 秒/);

  // Batch retry button renders strictly for the 2 retryable failed/interrupted tasks
  const zhRetryBtn = descendants(
    view.root,
    (n) => "data-download-retry-failed" in (n.props || {}),
  )[0];
  assert.ok(zhRetryBtn, "Retry failed button must render for >=2 retryable failed tasks");
  assert.match(textOf(zhRetryBtn), /重试失败 \(2\)/);
  zhRetryBtn.props.onClick();
  await view.flush();
  assert.deepEqual(view.events, [["retry-failed", [4, 5]]]);

  // Switch locale mid-task to English -> ETA, batch button, statusText, savePath, and error reactively flip to EN
  view.locale.value = "en";
  await view.flush();

  const enEtaNodes = descendants(view.root, (n) => "data-download-eta" in (n.props || {}));
  assert.equal(enEtaNodes.length, 1);
  assert.match(textOf(enEtaNodes[0]), /10s left/);

  const enRetryBtn = descendants(
    view.root,
    (n) => "data-download-retry-failed" in (n.props || {}),
  )[0];
  assert.match(textOf(enRetryBtn), /Retry failed \(2\)/);

  const fullEnText = textOf(view.root);
  assert.match(fullEnText, /Downloading via extension/);
  assert.match(fullEnText, /Chrome extension background download/);
  assert.match(fullEnText, /Packing file 1\/3/);
  assert.match(fullEnText, /Muxing losslessly in extension/);
  assert.match(fullEnText, /Custom upstream HTTP 503 trace/);
  assert.ok(
    !/[\u4e00-\u9fff]/.test(fullEnText),
    `Expected zero CJK leaks in English DownloadCard render, got: ${fullEnText}`,
  );

  // Drop down to 1 retryable failed task -> Retry failed button disappears
  view.state.value = tasks.filter((item) => item.id !== 5);
  await view.flush();
  assert.equal(
    descendants(view.root, (n) => "data-download-retry-failed" in (n.props || {})).length,
    0,
  );
  view.stop();
});

test("Web taskControls.handleRetryFailedDownloads: re-entrancy, deduplication, MEDIA_URL_EXPIRED refresh, and EN toasts", async () => {
  const tasks = [
    {
      id: 101,
      filename: "one.mp4",
      url: "https://cdn.example.test/same.mp4",
      status: "failed",
      extErrorCode: "MEDIA_URL_EXPIRED",
      refreshAvailable: true,
      progressKind: "bytes",
      loaded: 0,
      total: 0,
      percent: 0,
    },
    {
      id: 102,
      filename: "dup.mp4",
      url: "https://cdn.example.test/same.mp4",
      status: "failed",
      progressKind: "bytes",
      loaded: 0,
      total: 0,
      percent: 0,
    },
    {
      id: 103,
      filename: "pack.zip",
      status: "interrupted",
      progressKind: "archive",
      loaded: 0,
      total: 0,
      percent: 0,
    },
    {
      id: 104,
      filename: "live.mp4",
      url: "https://cdn.example.test/live.mp4",
      status: "downloading",
      progressKind: "bytes",
      loaded: 50,
      total: 100,
      percent: 50,
    },
  ];
  const videoStore = {
    downloads: tasks,
    updateDownload: (id, patch) => {
      const t = tasks.find((x) => x.id === id);
      if (t) Object.assign(t, patch);
    },
    removeDownload: (id) => {
      const idx = tasks.findIndex((t) => t.id === id);
      if (idx >= 0) tasks.splice(idx, 1);
    },
    cancelDownload: () => {},
  };

  const toasts = [];
  const launched = [];
  const retryingStates = [];
  let releaseVideoRetry;
  const videoRetryGate = new Promise((resolve) => {
    releaseVideoRetry = resolve;
  });

  const videoRetries = new Map([
    [
      101,
      async (refresh) => {
        await videoRetryGate;
        launched.push({ kind: "video", id: 101, refresh: Boolean(refresh) });
        return true;
      },
    ],
  ]);
  const archiveRetries = new Map([
    [
      103,
      async () => {
        launched.push({ kind: "archive", id: 103 });
      },
    ],
  ]);

  const controls = createTaskControls({
    videoStore,
    getLocale: () => "en",
    onRetryingFailedChange: (v) => retryingStates.push(v),
    showToast: (msg, type) => toasts.push({ msg, type }),
    loadStreaming: async () => ({
      cancelDelivery: async () => {},
      queryDelivery: async () => null,
    }),
    taskFor: (id) => tasks.find((t) => t.id === id),
    pendingTaskActions: new Set(),
    deliveryTasks: new Map(),
    archiveRetries,
    videoRetries,
    fileTaskSelections: new Map([
      [101, "sel-same"],
      [102, "sel-same"],
    ]),
    sourceContexts: new Map(),
    selectionInFlight: () => false,
    selectionBusyNotice: () => {},
    downloadFile: async (url, filename, id) => {
      launched.push({ kind: "file", id, url, filename });
    },
    downloadSegments: async () => {},
  });

  // Fire two overlapping batch retry calls -> second must be blocked by re-entrancy lock
  const p1 = controls.handleRetryFailedDownloads([101, 102, 103, 104]);
  const p2 = controls.handleRetryFailedDownloads([101, 103]);
  releaseVideoRetry();
  await Promise.all([p1, p2]);

  assert.deepEqual(retryingStates, [true, false]);
  assert.equal(launched.length, 2, "Duplicate selection task and active task must not be double-launched");
  assert.deepEqual(launched[0], { kind: "video", id: 101, refresh: true });
  assert.deepEqual(launched[1], { kind: "archive", id: 103 });
  assert.equal(tasks.some((t) => t.id === 104), true, "Active task must remain untouched");
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /Retrying 2 failed download\(s\)/);
  assert.ok(!/[\u4e00-\u9fff]/.test(toasts[0].msg));
});

test("Web useVideoParser in EN locale emits English error messages without CJK leaks", async () => {
  const toasts = [];
  const store = {
    loading: false,
    error: "",
    result: null,
    selectedItemIndex: 0,
    parseDuration: 0,
    parseSource: "",
    setLoading(v) {
      this.loading = v;
    },
    setError(v) {
      this.error = v;
    },
    setResult(v) {
      this.result = v;
    },
    clearResult() {
      this.result = null;
    },
    setSelectedItemIndex(v) {
      this.selectedItemIndex = v;
    },
    setParseDuration(v) {
      this.parseDuration = v;
    },
    setParseSource(v) {
      this.parseSource = v;
    },
  };
  const parser = useVideoParser({
    videoStore: store,
    locale: ref("en"),
    showToast: (msg, type) => toasts.push({ msg, type }),
  });

  parser.inputUrl.value = "   ";
  await parser.parseVideo();
  assert.match(parser.parseError.value, /Please enter a valid share link/i);
  assert.ok(!/[\u4e00-\u9fff]/.test(parser.parseError.value));

  // Also test HTTP error path in EN mode
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response("not-json", { status: 502, headers: { "content-type": "text/plain" } });
  try {
    parser.inputUrl.value = "https://www.douyin.com/video/1234567890123456789";
    await parser.parseVideo();
    assert.match(parser.parseError.value, /HTTP 502/i);
    assert.ok(!/[\u4e00-\u9fff]/.test(parser.parseError.value));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Extension executeBatchZip marks streaming progress totalIsExact=false and saving totalIsExact=true", async () => {
  const progressEvents = [];
  const errors = [];
  let executor;
  executor = extensionDownloadMod.createOffscreenDownloadExecutor({
    fetchImpl: async () => {
      const body = new Uint8Array(64 * 1024).fill(0x41);
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          "content-length": String(body.byteLength),
        },
      });
    },
    onProgress: (evt) => progressEvents.push(evt),
    onError: (evt) => errors.push(evt),
    handoffBlobDownload: async (msg) => {
      queueMicrotask(() => {
        executor.releaseBlob({
          taskId: msg.taskId,
          blobUrl: msg.blobUrl,
          opfsTempName: msg.opfsTempName,
        });
      });
      return { chromeDownloadId: 91 };
    },
  });

  try {
    executor.startTask("zip-honest-1", {
      kind: "batch_zip",
      filename: "gallery_2P.zip",
      mimeType: "application/zip",
      routes: [],
      zipEntries: [
        {
          entryName: "01.jpg",
          routes: ["https://sns-webpic-qc.xhscdn.com/1.jpg"],
          sizeBytes: 64 * 1024,
        },
        {
          entryName: "02.jpg",
          routes: ["https://sns-webpic-qc.xhscdn.com/2.jpg"],
          sizeBytes: 64 * 1024,
        },
      ],
    });
    await executor.waitForIdle();
  } finally {
    executor.dispose();
  }

  assert.deepEqual(errors, []);
  const downloadingEvents = progressEvents.filter((e) => e.status === "downloading");
  assert.ok(downloadingEvents.length >= 2, "Expected streaming downloading progress events");
  for (const evt of downloadingEvents) {
    assert.equal(
      evt.totalIsExact,
      false,
      "Streaming batch_zip progress must mark totalIsExact=false so ETA is not fabricated from metadata estimates",
    );
  }
  const savingEvent = progressEvents.find((e) => e.status === "saving");
  assert.ok(savingEvent);
  assert.equal(savingEvent.totalIsExact, true);
});

test("Extension cancelTaskById terminal guard & atomic CANCEL_ALL_ACTIVE_TASKS RPC protect completed/failed tasks and block queued batch starts", async () => {
  const env = createMockMv3Environment({ autoCompleteDownloads: false });
  const offscreenCancelledTaskIds = [];
  const origSend = env.chrome.runtime.sendMessage;
  env.chrome.runtime.sendMessage = async (msg) => {
    if (msg?.type === "OFFSCREEN_PING") {
      return { ok: true, data: { alive: true } };
    }
    if (msg?.type === "OFFSCREEN_START_TASK") {
      return { ok: true, data: { accepted: true } };
    }
    if (msg?.type === "OFFSCREEN_CANCEL_TASK") {
      offscreenCancelledTaskIds.push(msg.taskId);
      return { ok: true, data: { cancelled: true } };
    }
    if (msg?.type === "RELEASE_BLOB") {
      return { ok: true, data: { released: true } };
    }
    return origSend(msg);
  };

  let parseCalls = 0;
  let releaseParse1;
  const parse1Gate = new Promise((resolve) => {
    releaseParse1 = resolve;
  });

  const controller = backgroundMod.createBackgroundController({
    chrome: env.chrome,
    storage: storage.createExtensionStorage(env.storageArea),
    maxBatchDownloadConcurrency: 1,
    fetchImpl: async (_url, init) => {
      parseCalls += 1;
      if (parseCalls === 1) {
        await new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" })),
          );
          parse1Gate.then(resolve);
        });
      }
      return new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "OK",
          data: {
            platform: "douyin",
            content_id: `id-${parseCalls}`,
            title: `Work ${parseCalls}`,
            items: [
              {
                id: "item-1",
                type: "video",
                state: "ready",
                variants: [
                  {
                    id: "v1",
                    label: "720p",
                    delivery: {
                      kind: "file",
                      sources: [{ url: "https://v26-web.douyinvod.com/test.mp4" }],
                    },
                  },
                ],
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  await controller.init();

  const sidePanelSender = {
    id: env.chrome.runtime.id,
    url: `chrome-extension://${env.chrome.runtime.id}/sidepanel.html`,
  };
  const sendRpc = (msg) =>
    new Promise((resolve) => {
      controller.handleRuntimeMessage(msg, sidePanelSender, resolve);
    });

  // 1. Seed a completed task via enqueue -> handoff -> complete delta
  const enq1 = await sendRpc({
    type: "ENQUEUE_DOWNLOADS",
    items: [
      {
        title: "Completed Video",
        platform: "douyin",
        spec: {
          kind: "single_file",
          filename: "done.mp4",
          routes: ["https://v26-web.douyinvod.com/done.mp4"],
        },
      },
    ],
  });
  const doneTaskId = enq1.data.taskIds[0];
  const offscreenSender = {
    id: env.chrome.runtime.id,
    url: `chrome-extension://${env.chrome.runtime.id}/offscreen.html`,
  };
  const handoffRes = await new Promise((resolve) => {
    controller.handleRuntimeMessage(
      {
        type: "HANDOFF_BLOB_DOWNLOAD",
        taskId: doneTaskId,
        blobUrl: "blob:chrome-extension://test/done",
        filename: "done.mp4",
      },
      offscreenSender,
      resolve,
    );
  });
  const doneDownloadId = handoffRes.data.chromeDownloadId;
  assert.equal(typeof doneDownloadId, "number");
  env.emitDownloadChanged({ id: doneDownloadId, state: { current: "complete" } });
  await new Promise((r) => setTimeout(r, 20));

  // Cancel on completed task MUST be a safe no-op and never cancel its Chrome download
  const cancelCompletedRes = await sendRpc({ type: "CANCEL_TASK", taskId: doneTaskId });
  assert.equal(cancelCompletedRes.ok, true);
  assert.equal(cancelCompletedRes.data.cancelled, false);
  assert.equal(env.cancelledDownloads.includes(doneDownloadId), false);
  let snap = await controller.getSnapshot();
  assert.equal(snap.tasks.find((t) => t.taskId === doneTaskId)?.status, "completed");

  // 2. Start a 3-URL batch queue (concurrency=1 -> 1 parsing + 2 queued)
  const batchRes = await sendRpc({
    type: "ENQUEUE_BATCH_URLS",
    urls: [
      "https://www.douyin.com/video/1111111111111111111",
      "https://www.douyin.com/video/2222222222222222222",
      "https://www.douyin.com/video/3333333333333333333",
    ],
  });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.data.taskIds.length, 3);
  await new Promise((r) => setTimeout(r, 15));

  // 3. Call atomic CANCEL_ALL_ACTIVE_TASKS
  const cancelAllRes = await sendRpc({ type: "CANCEL_ALL_ACTIVE_TASKS" });
  assert.equal(cancelAllRes.ok, true);
  assert.equal(cancelAllRes.data.cancelledCount, 3);
  releaseParse1();
  await controller.waitForIdle();

  snap = await controller.getSnapshot();
  assert.equal(snap.tasks.find((t) => t.taskId === doneTaskId)?.status, "completed");
  for (const bid of batchRes.data.taskIds) {
    assert.equal(snap.tasks.find((t) => t.taskId === bid)?.status, "cancelled");
  }
  assert.equal(
    parseCalls,
    1,
    "Queued batch URLs #2 and #3 must never start parsing after CANCEL_ALL_ACTIVE_TASKS",
  );

  // Calling CANCEL_ALL_ACTIVE_TASKS again when idle returns 0 cleanly
  const cancelAgain = await sendRpc({ type: "CANCEL_ALL_ACTIVE_TASKS" });
  assert.equal(cancelAgain.ok, true);
  assert.equal(cancelAgain.data.cancelledCount, 0);

  controller.dispose();
});

test("SidePanelDownloads renders Cancel All button only when activeCount >= 2 and emits cancel-all-active", () => {
  const baseTask = (taskId, status) => ({
    taskId,
    title: taskId,
    platform: "douyin",
    filename: `${taskId}.mp4`,
    status,
    statusText: status,
    percent: status === "completed" ? 100 : 20,
    loaded: 100,
    total: 500,
    speed: status === "downloading" ? 1024 * 1024 : 0,
    createdAt: 1000,
    updatedAt: 1000,
  });

  // 1 active + 1 completed -> no Cancel All button
  const tree1 = mountSfcTree(SidePanelDownloads, {
    tasks: [baseTask("a1", "downloading"), baseTask("c1", "completed")],
    expanded: true,
  });
  try {
    assert.equal(
      tree1.findAll((n) => n.props?.["data-testid"] === "cancel-all-active-btn").length,
      0,
    );
  } finally {
    tree1.unmount();
  }

  // 2 active -> Cancel All button appears and emits cancel-all-active
  let cancelAllCalls = 0;
  const tree2 = mountSfcTree(SidePanelDownloads, {
    tasks: [baseTask("a1", "downloading"), baseTask("a2", "queued")],
    expanded: true,
    onCancelAllActive: () => {
      cancelAllCalls += 1;
    },
  });
  try {
    const btn = tree2.findAll((n) => n.props?.["data-testid"] === "cancel-all-active-btn")[0];
    assert.ok(btn, "Cancel All button must appear for >=2 active tasks");
    assert.match(tree2.textOf(btn), /全部取消/);
    btn.props.onClick();
    assert.equal(cancelAllCalls, 1);
  } finally {
    tree2.unmount();
  }
});

test("Extension applyExtensionTheme: atomic sp-theme-switching class suppression, idempotency, and CSS contract", () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const rafQueue = new Map();
  let nextRafId = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };

  try {
    const classes = new Set();
    let flushReads = 0;
    const fakeRoot = {
      dataset: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
      ownerDocument: {
        body: {
          get offsetHeight() {
            flushReads += 1;
            return 600;
          },
        },
      },
    };

    // Boot cache apply suppresses nothing
    sidePanelHostMod.applyExtensionTheme("light", {
      persistCache: false,
      rootElement: fakeRoot,
      suppressTransitions: false,
    });
    assert.equal(fakeRoot.dataset.theme, "light");
    assert.equal(classes.has("sp-theme-switching"), false);
    assert.equal(flushReads, 0);

    // Repeating same resolved theme is a no-op (zero reflow, zero switching class)
    sidePanelHostMod.applyExtensionTheme("light", {
      persistCache: false,
      rootElement: fakeRoot,
    });
    assert.equal(classes.has("sp-theme-switching"), false);
    assert.equal(flushReads, 0);

    // Flipping light -> dark adds sp-theme-switching, forces style flush, removes after double rAF
    sidePanelHostMod.applyExtensionTheme("dark", {
      persistCache: false,
      rootElement: fakeRoot,
    });
    assert.equal(fakeRoot.dataset.theme, "dark");
    assert.equal(classes.has("sp-theme-switching"), true);
    assert.equal(flushReads, 1);
    assert.equal(rafQueue.size, 1);

    // Drain frame 1 -> schedules frame 2, class still present
    const [id1, cb1] = [...rafQueue.entries()][0];
    rafQueue.delete(id1);
    cb1(16);
    assert.equal(classes.has("sp-theme-switching"), true);
    assert.equal(rafQueue.size, 1);

    // Drain frame 2 -> class removed cleanly
    const [id2, cb2] = [...rafQueue.entries()][0];
    rafQueue.delete(id2);
    cb2(32);
    assert.equal(classes.has("sp-theme-switching"), false);
    assert.equal(rafQueue.size, 0);

    // Static CSS invariant: sidepanel.css disables transition without disabling @keyframes animation
    const cssText = fs.readFileSync(
      new URL("../src/extension/sidepanel.css", import.meta.url),
      "utf8",
    );
    assert.match(cssText, /html\.sp-theme-switching[\s\S]*transition:\s*none\s*!important/);
    assert.doesNotMatch(
      cssText,
      /html\.sp-theme-switching[\s\S]*\{[^}]*animation:\s*none/,
      "Atomic theme switching must preserve @keyframes spinner/indeterminate animations",
    );
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test("downloadI18n helpers preserve diagnostics while localizing standard labels", () => {
  assert.equal(
    localizeSavePathLabel("保存路径：Chrome 扩展后台下载", "ext_direct", "extension", "en"),
    "Save path: Chrome extension background download",
  );
  assert.equal(
    localizeSavePathLabel("保存路径：Chrome 扩展后台下载", "ext_direct", "extension", "zh-CN"),
    "保存路径：Chrome 扩展后台下载",
  );
  assert.equal(
    translateStatusTextForLocale("正在流式写入打包文件 2/4...", undefined, "en"),
    "Packing file 2/4…",
  );
  assert.equal(
    localizeDownloadError("资源不是完整文件响应（HTTP 403）", undefined, "en"),
    "Upstream did not return a complete file (HTTP 403).",
  );
  assert.equal(
    formatDownloadMessage(createLocalizedMessage("toast_retry_failed_started", { count: 3 }), "en"),
    "Retrying 3 failed download(s)",
  );
});

test("Finding A: resolveDecodedLength and downloadBlob never promote unverified sourceSize to totalIsExact=true", async () => {
  // 1. CORS response without exposed Content-Encoding falls back to sourceSize for integrity check,
  //    but MUST mark totalIsExact=false so Web ETA does not treat parser metadata as response-verified length.
  const corsNoEncodingResp = {
    type: "cors",
    headers: new Headers({ "content-length": "4096" }),
  };
  assert.deepEqual(resolveDecodedLength(corsNoEncodingResp, 4096), {
    total: 4096,
    totalIsExact: false,
  });

  // 2. Explicit Content-Encoding: identity verifies Content-Length independently -> totalIsExact=true
  const corsIdentityResp = {
    type: "cors",
    headers: new Headers({
      "content-length": "4096",
      "content-encoding": "identity",
    }),
  };
  assert.deepEqual(resolveDecodedLength(corsIdentityResp, 4096), {
    total: 4096,
    totalIsExact: true,
  });

  // 3. Mismatched identity Content-Length vs sourceSize still throws integrity error
  assert.throws(
    () => resolveDecodedLength(corsIdentityResp, 2048),
    /下载长度与来源声明不一致/,
  );

  // 4. Non-CORS response without Content-Length + sourceSize -> total preserved, totalIsExact=false
  const noLenResp = { type: "basic", headers: new Headers() };
  assert.deepEqual(resolveDecodedLength(noLenResp, 4096), {
    total: 4096,
    totalIsExact: false,
  });

  // 5. End-to-end downloadBlob check: CORS sourceSize fallback vs identity Content-Length
  const prevFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  const prevLocation = globalThis.location;
  const payload = new Uint8Array(2048).fill(0x55);
  globalThis.location = {
    origin: "https://snap.dokitool.com",
    href: "https://snap.dokitool.com/",
  };
  globalThis.document = {
    createElement: () => ({ click() {}, remove() {}, setAttribute() {} }),
    body: { appendChild() {} },
  };
  URL.createObjectURL = () => "blob:test-a";
  URL.revokeObjectURL = () => {};

  try {
    const snapshotsFallback = [];
    globalThis.fetch = async () => {
      const resp = new Response(payload, {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": String(payload.byteLength) },
      });
      Object.defineProperty(resp, "type", { value: "cors" });
      return resp;
    };
    await downloadBlob(
      {
        id: "blob-cors-fallback",
        url: "https://cdn.example.test/video.mp4",
        routes: ["https://cdn.example.test/video.mp4"],
        sourceSizes: { "https://cdn.example.test/video.mp4": payload.byteLength },
        filename: "sample.mp4",
      },
      new AbortController().signal,
      (snap) => snapshotsFallback.push(snap),
    );
    const dlFallback = snapshotsFallback.find((s) => s.status === "downloading");
    assert.ok(dlFallback);
    assert.equal(dlFallback.total, payload.byteLength);
    assert.equal(
      dlFallback.totalIsExact,
      false,
      "CORS fallback to sourceSize must keep totalIsExact=false during downloading",
    );
    assert.equal(snapshotsFallback.at(-1)?.status, "completed");
    assert.equal(snapshotsFallback.at(-1)?.totalIsExact, true);

    const snapshotsIdentity = [];
    globalThis.fetch = async () => {
      const resp = new Response(payload, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(payload.byteLength),
          "content-encoding": "identity",
        },
      });
      Object.defineProperty(resp, "type", { value: "cors" });
      return resp;
    };
    await downloadBlob(
      {
        id: "blob-cors-identity",
        url: "https://cdn.example.test/video2.mp4",
        routes: ["https://cdn.example.test/video2.mp4"],
        sourceSizes: { "https://cdn.example.test/video2.mp4": payload.byteLength },
        filename: "sample2.mp4",
      },
      new AbortController().signal,
      (snap) => snapshotsIdentity.push(snap),
    );
    const dlIdentity = snapshotsIdentity.find((s) => s.status === "downloading");
    assert.ok(dlIdentity);
    assert.equal(dlIdentity.total, payload.byteLength);
    assert.equal(
      dlIdentity.totalIsExact,
      true,
      "Verified identity Content-Length must set totalIsExact=true during downloading",
    );
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
    globalThis.location = prevLocation;
  }
});

test("Finding B: EN mode localizes known structured backend JSON errors while preserving unknown upstream diagnostics", async () => {
  const toasts = [];
  const store = {
    loading: false,
    error: "",
    result: null,
    selectedItemIndex: 0,
    parseDuration: 0,
    parseSource: "",
    setLoading(v) { this.loading = v; },
    setError(v) { this.error = v; },
    setResult(v) { this.result = v; },
    clearResult() { this.result = null; },
    setSelectedItemIndex(v) { this.selectedItemIndex = v; },
    setParseDuration(v) { this.parseDuration = v; },
    setParseSource(v) { this.parseSource = v; },
  };
  const locale = ref("en");
  const parser = useVideoParser({
    videoStore: store,
    locale,
    showToast: (msg, type) => toasts.push({ msg, type }),
  });

  const prevFetch = globalThis.fetch;
  try {
    // 1. Go backend 400 UNSUPPORTED_PLATFORM Chinese JSON -> English in parseError & toast
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "UNSUPPORTED_PLATFORM",
          error: { code: "UNSUPPORTED_PLATFORM", message: "暂不支持该平台链接解析", retryable: false },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    parser.inputUrl.value = "https://unsupported.example.test/post/1";
    await parser.parseVideo();
    assert.equal(parser.parseError.value, "This platform is not currently supported.");
    assert.equal(toasts.at(-1)?.msg, "This platform is not currently supported.");
    assert.ok(!/[\u4e00-\u9fff]/.test(parser.parseError.value));

    // 2. Go backend 503 circuit breaker Chinese JSON -> English with retryAfter preserved
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "UPSTREAM_UNAVAILABLE",
          error: {
            code: "UPSTREAM_UNAVAILABLE",
            message: "小红书上游服务暂时响应异常，已触发快速保护，请稍后重试",
            retryable: true,
            retry_after_seconds: 15,
          },
        }),
        { status: 503, headers: { "content-type": "application/json", "retry-after": "15" } },
      );
    parser.inputUrl.value = "https://www.xiaohongshu.com/explore/abc123";
    await parser.parseVideo();
    assert.match(parser.parseError.value, /15s/);
    assert.ok(!/[\u4e00-\u9fff]/.test(parser.parseError.value));

    // 3. Unknown detailed upstream diagnostic string MUST be preserved verbatim
    const unknownDiag = "自定义上游诊断：该稿件仅限认证用户观看 (err=40312)";
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "UPSTREAM_BLOCKED",
          error: { code: "UPSTREAM_BLOCKED", message: unknownDiag, retryable: false },
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    parser.inputUrl.value = "https://www.douyin.com/video/1234567890123456789";
    await parser.parseVideo();
    assert.equal(
      parser.parseError.value,
      unknownDiag,
      "Unknown upstream diagnostic must be preserved verbatim instead of being overwritten",
    );

    // 4. HeroSection reactively localizes a known Chinese backend parseError when toggling zh-CN -> en
    assert.equal(
      localizeApiErrorMessage("暂不支持该平台链接解析", { code: "UNSUPPORTED_PLATFORM", locale: "zh-CN" }),
      "暂不支持该平台链接解析",
    );
    const heroTree = mountSfcTree(HeroSection, {
      inputUrl: "https://unsupported.example.test/post/1",
      isReady: true,
      isLoading: false,
      isError: true,
      parseError: "暂不支持该平台链接解析",
      parseErrorCode: "UNSUPPORTED_PLATFORM",
      parseErrorStatus: 400,
      locale: "en",
      currentPlatform: "all",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await nextTick();
      const msgNode = heroTree.findAll((n) => String(n.props?.class || "").includes("parse-error-message"))[0];
      assert.ok(msgNode);
      assert.equal(heroTree.textOf(msgNode).trim(), "This platform is not currently supported.");
    } finally {
      heroTree.unmount();
    }
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Finding C: handleRetryFailedDownloads excludes immediate false and immediate rejection from started count", async () => {
  const tasks = [
    { id: 201, filename: "ok.mp4", url: "https://cdn.example.test/ok.mp4", status: "failed", progressKind: "bytes", loaded: 0, total: 0, percent: 0 },
    { id: 202, filename: "refused.mp4", url: "https://cdn.example.test/refused.mp4", status: "failed", progressKind: "bytes", loaded: 0, total: 0, percent: 0 },
    { id: 203, filename: "rejected.mp4", url: "https://cdn.example.test/rejected.mp4", status: "failed", progressKind: "bytes", loaded: 0, total: 0, percent: 0 },
  ];
  const pendingTaskActions = new Set();
  const toasts = [];
  let finishInFlight;
  const inFlightPromise = new Promise((resolve) => {
    finishInFlight = resolve;
  });

  const videoRetries = new Map([
    [201, async () => { await inFlightPromise; return true; }],
    [202, async () => false],
    [203, async () => { throw new Error("immediate refusal"); }],
  ]);

  const controls = createTaskControls({
    videoStore: {
      downloads: tasks,
      updateDownload() {},
      removeDownload() {},
      cancelDownload() {},
    },
    getLocale: () => "en",
    showToast: (msg, type) => toasts.push({ msg, type }),
    loadStreaming: async () => ({ cancelDelivery: async () => {}, queryDelivery: async () => null }),
    taskFor: (id) => tasks.find((t) => t.id === id),
    pendingTaskActions,
    deliveryTasks: new Map(),
    archiveRetries: new Map(),
    videoRetries,
    fileTaskSelections: new Map(),
    sourceContexts: new Map(),
    selectionInFlight: () => false,
    selectionBusyNotice: () => {},
    downloadFile: async () => {},
    downloadSegments: async () => {},
  });

  await controls.handleRetryFailedDownloads([201, 202, 203]);
  assert.equal(toasts.length, 1);
  assert.equal(
    toasts[0].msg,
    "Retrying 1 failed download(s); 2 skipped",
    "Only genuinely in-flight retry should be counted as started; immediate false and immediate rejection must be counted as skipped",
  );
  assert.equal(pendingTaskActions.has(201), true, "In-flight task keeps pending lock until settlement");
  assert.equal(pendingTaskActions.has(202), false, "Immediately refused task releases pending lock");
  assert.equal(pendingTaskActions.has(203), false, "Immediately rejected task releases pending lock");

  finishInFlight();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingTaskActions.has(201), false, "In-flight task releases pending lock after completion");
});

test("Finding D: parse errors created in EN switch bidirectionally EN <-> zh-CN without losing raw server diagnostics", async () => {
  const toasts = [];
  const store = {
    loading: false,
    error: "",
    result: null,
    selectedItemIndex: 0,
    parseDuration: 0,
    parseSource: "",
    setLoading(v) { this.loading = v; },
    setError(v) { this.error = v; },
    setResult(v) { this.result = v; },
    clearResult() { this.result = null; },
    setSelectedItemIndex(v) { this.selectedItemIndex = v; },
    setParseDuration(v) { this.parseDuration = v; },
    setParseSource(v) { this.parseSource = v; },
  };
  const locale = ref("en");
  const parser = useVideoParser({
    videoStore: store,
    locale,
    showToast: (msg, type) => toasts.push({ msg, type }),
  });

  const renderHeroError = () => {
    const tree = mountSfcTree(HeroSection, {
      inputUrl: parser.inputUrl.value,
      isReady: true,
      isLoading: false,
      isError: Boolean(parser.parseError.value),
      parseError: parser.parseError.value,
      parseErrorCode: parser.parseErrorCode.value,
      parseErrorStatus: parser.parseErrorStatus.value,
      parseErrorRetryAfter: parser.parseErrorRetryAfter.value,
      platformMismatch: parser.platformMismatchDetected.value,
      locale: locale.value,
      currentPlatform: parser.currentPlatform.value,
    });
    try {
      const msgNode = tree.findAll((n) => String(n.props?.class || "").includes("parse-error-message"))[0];
      return msgNode ? tree.textOf(msgNode).trim() : "";
    } finally {
      tree.unmount();
    }
  };

  const prevFetch = globalThis.fetch;
  try {
    // 1. Backend known Chinese error triggered while in EN -> EN -> zh-CN -> EN roundtrip
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "UNSUPPORTED_PLATFORM",
          error: { code: "UNSUPPORTED_PLATFORM", message: "暂不支持该平台链接解析", retryable: false },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    parser.inputUrl.value = "https://unsupported.example.test/post/1";
    await parser.parseVideo();
    assert.equal(parser.parseError.value, "This platform is not currently supported.");
    assert.equal(renderHeroError(), "This platform is not currently supported.");

    locale.value = "zh-CN";
    assert.equal(parser.parseError.value, "暂不支持该平台链接解析");
    assert.equal(renderHeroError(), "暂不支持该平台链接解析");

    locale.value = "en";
    assert.equal(parser.parseError.value, "This platform is not currently supported.");
    assert.equal(renderHeroError(), "This platform is not currently supported.");

    // 2. Backend 503 circuit breaker with Retry-After triggered in EN -> restores original Chinese in zh-CN
    const cbRaw = "小红书上游服务暂时响应异常，已触发快速保护，请稍后重试";
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "UPSTREAM_UNAVAILABLE",
          error: {
            code: "UPSTREAM_UNAVAILABLE",
            message: cbRaw,
            retryable: true,
            retry_after_seconds: 15,
          },
        }),
        { status: 503, headers: { "content-type": "application/json", "retry-after": "15" } },
      );
    parser.inputUrl.value = "https://www.xiaohongshu.com/explore/abc123";
    await parser.parseVideo();
    assert.match(parser.parseError.value, /15s/);
    assert.ok(!/[\u4e00-\u9fff]/.test(parser.parseError.value));

    locale.value = "zh-CN";
    assert.equal(parser.parseError.value, cbRaw);
    assert.equal(renderHeroError(), cbRaw);

    // 3. Invalid URL error triggered in EN -> switches back to zh-CN cleanly
    locale.value = "en";
    parser.inputUrl.value = "   ";
    await parser.parseVideo();
    assert.equal(parser.parseError.value, "Please enter a valid share link.");
    locale.value = "zh-CN";
    assert.equal(parser.parseError.value, "请输入有效分享链接");
    locale.value = "en";
    assert.equal(parser.parseError.value, "Please enter a valid share link.");

    // 4. HTTP 502 non-JSON error triggered in EN -> switches back to zh-CN cleanly
    globalThis.fetch = async () =>
      new Response("upstream gateway error", { status: 502, headers: { "content-type": "text/plain" } });
    parser.inputUrl.value = "https://www.douyin.com/video/1234567890123456789";
    await parser.parseVideo();
    assert.equal(parser.parseError.value, "API returned invalid data (HTTP 502)");
    locale.value = "zh-CN";
    assert.equal(parser.parseError.value, "接口返回无效数据（HTTP 502）");

    // 5. Client platform mismatch triggered in EN -> switches back to zh-CN cleanly
    locale.value = "en";
    parser.selectPlatform("bilibili");
    parser.inputUrl.value = "https://www.douyin.com/video/9876543210987654321";
    await parser.parseVideo();
    assert.match(parser.parseError.value, /Link does not match the selected platform/i);
    locale.value = "zh-CN";
    assert.equal(parser.parseError.value, "链接与所选平台不匹配，请切回「所有平台」再试");

    // 6. Unknown upstream diagnostic triggered in EN stays verbatim in both EN and zh-CN
    const unknownDiag = "自定义上游诊断：该稿件仅限认证用户观看 (err=40312)";
    locale.value = "en";
    parser.selectPlatform("all");
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "UPSTREAM_BLOCKED",
          error: { code: "UPSTREAM_BLOCKED", message: unknownDiag, retryable: false },
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    parser.inputUrl.value = "https://www.douyin.com/video/1122334455667788990";
    await parser.parseVideo();
    assert.equal(parser.parseError.value, unknownDiag);
    locale.value = "zh-CN";
    assert.equal(parser.parseError.value, unknownDiag);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Finding E: Web fails closed (totalIsExact=false, ETA hidden) when paired with legacy v0.1.2 extension omitting totalIsExact", async (t) => {
  const PROD_ORIGIN = "https://snap.dokitool.com";
  const { useMediaDownload } = await loadSfcModule(
    new URL("../src/composables/useMediaDownload.ts", import.meta.url),
    { modules: { "../services/apiConfig": { apiConfig: { baseUrl: PROD_ORIGIN } } } },
  );
  const { useVideoSelection } = await loadSfcModule(
    new URL("../src/composables/useVideoSelection.ts", import.meta.url),
    { modules: { "../services/apiConfig": { apiConfig: { baseUrl: PROD_ORIGIN } } } },
  );
  const { invalidateExtensionPingCache } = await loadSfcModule(
    new URL("../src/services/extensionBridge.ts", import.meta.url),
  );

  const prevChrome = globalThis.chrome;
  // Simulate legacy v0.1.2 extension first (omits totalIsExact), then modern exact=true, then exact=false, then completed
  let pollStage = "legacy_omitted";
  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          cb({
            ok: true,
            data: {
              version: "0.1.2",
              extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
              capabilities: ["dash_mux", "direct_download"],
            },
          });
          return;
        }
        if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
          cb({ ok: true, data: { taskId: "ext-legacy-1", status: "queued" } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          if (pollStage === "completed") {
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: "completed",
                phase: "completed",
                progress: 100,
                loadedBytes: 40_000_000,
                totalBytes: 40_000_000,
                speedBytesPerSec: 0,
                filename: "bili_legacy.mp4",
              },
            });
            return;
          }
          const base = {
            taskId: msg.taskId,
            status: "active",
            phase: "downloading",
            progress: 50,
            loadedBytes: 20_000_000,
            totalBytes: 40_000_000,
            speedBytesPerSec: 2_000_000,
            filename: "bili_legacy.mp4",
          };
          if (pollStage === "modern_exact_true") {
            cb({ ok: true, data: { ...base, totalIsExact: true } });
            return;
          }
          if (pollStage === "modern_exact_false") {
            cb({ ok: true, data: { ...base, totalIsExact: false } });
            return;
          }
          // legacy_omitted: v0.1.2 payload has totalBytes but omits totalIsExact
          cb({ ok: true, data: base });
          return;
        }
        cb({ ok: true, data: {} });
      },
    },
  };
  invalidateExtensionPingCache();

  const waitFor = async (pred, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("waitFor timeout");
  };

  let seq = 1;
  const store = vue.reactive({
    resultData: {
      platform: "bilibili",
      content_id: "BV1LegacyEtaTest",
      title: "Legacy Extension ETA Compatibility",
      source_url: "https://www.bilibili.com/video/BV1LegacyEtaTest",
      default_item_id: "item-1",
      items: [
        {
          id: "item-1",
          index: 1,
          type: "video",
          title: "P1",
          state: "ready",
          default: { variant_id: "bili-1080p" },
          variants: [
            {
              id: "bili-1080p",
              label: "1080P",
              state: "ready",
              metadata: {
                width: 1920,
                height: 1080,
                extension: "mp4",
                container: "mp4",
                video_codec: "avc1.640032",
                audio_codec: "mp4a.40.2",
                mime_type: "video/mp4",
                has_audio: true,
                evidence: "upstream",
              },
              delivery: {
                kind: "mux",
                output: { container: "mp4", extension: "mp4", mime_type: "video/mp4" },
                resources: [
                  {
                    id: "v",
                    role: "video",
                    metadata: { width: 1920, height: 1080, container: "mp4", evidence: "upstream" },
                    delivery: {
                      kind: "file",
                      sources: [
                        {
                          id: "sv",
                          url: "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/v.m4s",
                          size_bytes: 30_000_000,
                        },
                      ],
                    },
                  },
                  {
                    id: "a",
                    role: "audio",
                    metadata: { container: "m4a", evidence: "upstream" },
                    delivery: {
                      kind: "file",
                      sources: [
                        {
                          id: "sa",
                          url: "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/a.m4s",
                          size_bytes: 10_000_000,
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
    resultVersion: 1,
    downloads: [],
    addDownload(init) {
      const id = seq++;
      store.downloads.push(
        vue.reactive({
          id,
          status: "queued",
          progressKind: "bytes",
          percent: 0,
          loaded: 0,
          total: 0,
          speed: 0,
          ...init,
        }),
      );
      return id;
    },
    updateDownload(id, patch) {
      const row = store.downloads.find((d) => d.id === id);
      if (row) Object.assign(row, patch);
    },
    removeDownload(id) {
      const idx = store.downloads.findIndex((d) => d.id === id);
      if (idx >= 0) store.downloads.splice(idx, 1);
    },
    cancelDownload(id) {
      const row = store.downloads.find((d) => d.id === id);
      if (row) {
        row.abortController?.abort();
        row.status = "cancelled";
        row.abortController = null;
      }
    },
  });

  try {
    const selection = useVideoSelection({ videoStore: store });
    selection.reset();
    const dl = useMediaDownload({
      videoStore: store,
      showToast: () => {},
      selection,
    });

    const dlPromise = dl.downloadMainVideo();
    await waitFor(() => store.downloads[0]?.loaded === 20_000_000);

    // 1. Legacy v0.1.2 extension omits totalIsExact -> Web MUST fail closed to totalIsExact=false
    assert.equal(store.downloads[0].total, 40_000_000);
    assert.equal(store.downloads[0].speed, 2_000_000);
    assert.equal(
      store.downloads[0].totalIsExact,
      false,
      "Legacy extension omitting totalIsExact must fail closed to totalIsExact=false",
    );

    const view = await mountDownloadCard(t, [{ ...store.downloads[0] }], { locale: "zh-CN" });
    assert.equal(
      descendants(view.root, (n) => "data-download-eta" in (n.props || {})).length,
      0,
      "Web DownloadCard must suppress ETA when legacy extension omits totalIsExact",
    );

    // 2. Modern extension explicitly confirms totalIsExact: true -> ETA appears honestly
    pollStage = "modern_exact_true";
    await waitFor(() => store.downloads[0]?.totalIsExact === true);
    view.state.value = [{ ...store.downloads[0] }];
    await view.flush();
    const zhEta = descendants(view.root, (n) => "data-download-eta" in (n.props || {}));
    assert.equal(zhEta.length, 1);
    assert.match(textOf(zhEta[0]), /剩余 10 秒/);

    view.locale.value = "en";
    await view.flush();
    const enEta = descendants(view.root, (n) => "data-download-eta" in (n.props || {}));
    assert.equal(enEta.length, 1);
    assert.match(textOf(enEta[0]), /10s left/);

    // 3. Modern extension explicitly marks totalIsExact: false -> ETA hides again
    pollStage = "modern_exact_false";
    await waitFor(() => store.downloads[0]?.totalIsExact === false);
    view.state.value = [{ ...store.downloads[0] }];
    await view.flush();
    assert.equal(
      descendants(view.root, (n) => "data-download-eta" in (n.props || {})).length,
      0,
    );

    // 4. Belt-and-suspenders UI guard: even if a task object omits totalIsExact (undefined), DownloadCard hides ETA
    view.state.value = [
      {
        id: 99,
        filename: "unverified_undefined.mp4",
        status: "downloading",
        progressKind: "bytes",
        loaded: 20_000_000,
        total: 40_000_000,
        speed: 2_000_000,
        percent: 50,
      },
    ];
    await view.flush();
    assert.equal(
      descendants(view.root, (n) => "data-download-eta" in (n.props || {})).length,
      0,
      "Web DownloadCard must never render ETA unless totalIsExact === true",
    );
    view.stop();

    // Finish polling cleanly
    pollStage = "completed";
    await waitFor(() => store.downloads[0]?.status === "completed");
    await dlPromise;
  } finally {
    globalThis.chrome = prevChrome;
    invalidateExtensionPingCache();
  }
});
