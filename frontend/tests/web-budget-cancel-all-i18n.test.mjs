import test, { before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as vue from "vue";
import { loadSfc, loadSfcModule } from "./helpers/loadSfc.mjs";
import { localizeDownloadError } from "../src/utils/downloadI18n.ts";
import { createTaskControls, isWebTaskBatchCancellable } from "../src/composables/download/taskControls.ts";

const { createRenderer, h, markRaw, nextTick, reactive, ref } = vue;

let DownloadCard;
let VideoPlaylist;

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
  VideoPlaylist = await loadSfc(
    new URL("../src/components/VideoPlaylist.vue", import.meta.url),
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
});

const textOf = (node) =>
  node.type === "#comment"
    ? ""
    : [node.text || "", ...(node.children || []).map(textOf)].join("");
const descendants = (node, pred) => [
  ...(pred(node) ? [node] : []),
  ...(node.children || []).flatMap((c) => descendants(c, pred)),
];

function createHeadlessRenderer() {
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
  return { element, renderer };
}

async function mountDownloadCard(t, downloads, { locale = "zh-CN", retryingFailed = false, cancellingAll = false } = {}) {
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

  const { element, renderer } = createHeadlessRenderer();
  const state = ref(downloads);
  const localeRef = ref(locale);
  const retryingRef = ref(retryingFailed);
  const cancellingRef = ref(cancellingAll);
  const events = [];
  const root = element("root");
  const app = renderer.createApp({
    render: () =>
      h(DownloadCard, {
        downloads: state.value,
        locale: localeRef.value,
        retryingFailed: retryingRef.value,
        cancellingAll: cancellingRef.value,
        onCancelAll: (ids) => events.push(["cancel-all", ids]),
        onRetryFailed: (ids) => events.push(["retry-failed", ids]),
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
  return { root, state, locale: localeRef, retrying: retryingRef, cancelling: cancellingRef, events, flush, stop };
}

test("PR #125 Budget Gate: useVideoParser & HeroSection have zero static imports of downloadI18n or errorGuidance, and iconPaths splits core vs extended cleanly", () => {
  const parserSrc = fs.readFileSync(
    new URL("../src/composables/useVideoParser.ts", import.meta.url),
    "utf8",
  );
  const heroSrc = fs.readFileSync(
    new URL("../src/components/HeroSection.vue", import.meta.url),
    "utf8",
  );
  const parseErrorI18nSrc = fs.readFileSync(
    new URL("../src/utils/parseErrorI18n.ts", import.meta.url),
    "utf8",
  );
  const coreIconsSrc = fs.readFileSync(
    new URL("../src/utils/iconPaths.ts", import.meta.url),
    "utf8",
  );
  const extIconsSrc = fs.readFileSync(
    new URL("../src/utils/extendedIconPaths.ts", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(parserSrc, /from\s+["'][^"']*downloadI18n["']/);
  assert.doesNotMatch(parserSrc, /from\s+["'][^"']*errorGuidance["']/);
  assert.doesNotMatch(heroSrc, /from\s+["'][^"']*downloadI18n["']/);
  assert.doesNotMatch(heroSrc, /from\s+["'][^"']*errorGuidance["']/);
  assert.doesNotMatch(parseErrorI18nSrc, /from\s+["'][^"']*downloadI18n["']/);

  // Core iconPaths keeps landing-page icons and excludes extended result/download icons
  assert.match(coreIconsSrc, /"wand-magic-sparkles":/);
  assert.match(coreIconsSrc, /"sun":\s*\{\s*"viewBox":\s*"0 0 24 24"/);
  assert.doesNotMatch(coreIconsSrc, /"file-zipper":/);
  assert.doesNotMatch(coreIconsSrc, /"cloud-arrow-down":/);
  assert.doesNotMatch(coreIconsSrc, /"tower-broadcast":/);
  assert.match(extIconsSrc, /"file-zipper":/);
  assert.match(extIconsSrc, /"cloud-arrow-down":/);
  assert.match(extIconsSrc, /"tower-broadcast":/);
});

test("PR #125 Web DownloadCard: Cancel all appears strictly for >=2 active non-observation tasks, switches ZH <-> EN, and coexists cleanly with Retry failed (N)", async (t) => {
  const baseTasks = [
    { id: 1, filename: "a.mp4", status: "downloading", progressKind: "bytes", loaded: 50, total: 100, percent: 50 },
    { id: 2, filename: "b.mp4", status: "queued", progressKind: "bytes", loaded: 0, total: 100, percent: 0 },
    { id: 3, filename: "obs.mp4", status: "downloading", observation: "unknown", progressKind: "bytes", loaded: 10, total: 100, percent: 10 },
    { id: 4, filename: "done.mp4", status: "completed", progressKind: "bytes", loaded: 100, total: 100, percent: 100 },
    { id: 5, filename: "f1.mp4", url: "https://cdn.example.test/f1.mp4", status: "failed", progressKind: "bytes", loaded: 0, total: 0, percent: 0 },
    { id: 6, filename: "f2.mp4", url: "https://cdn.example.test/f2.mp4", status: "interrupted", progressKind: "bytes", loaded: 0, total: 0, percent: 0 },
  ];

  // Only 1 genuinely cancellable active task (id=3 has observation='unknown') -> Cancel all hidden
  const view = await mountDownloadCard(t, baseTasks.filter((x) => x.id !== 2), { locale: "zh-CN" });
  assert.equal(descendants(view.root, (n) => "data-download-cancel-all" in (n.props || {})).length, 0);

  // 2 active + 2 retryable failed -> BOTH buttons render inside dual batch bar
  view.state.value = baseTasks;
  await view.flush();
  assert.equal(descendants(view.root, (n) => "data-download-dual-batch-bar" in (n.props || {})).length, 1);
  const cancelBtnZh = descendants(view.root, (n) => "data-download-cancel-all" in (n.props || {}))[0];
  assert.ok(cancelBtnZh);
  assert.equal(textOf(cancelBtnZh).trim(), "全部取消");
  cancelBtnZh.props.onClick();
  await view.flush();
  assert.deepEqual(view.events, [["cancel-all", [1, 2]]]);

  // Cancelling state disables button & updates label
  view.cancelling.value = true;
  await view.flush();
  assert.equal(descendants(view.root, (n) => "data-download-cancel-all" in (n.props || {}))[0].props.disabled, true);
  assert.equal(textOf(descendants(view.root, (n) => "data-download-cancel-all" in (n.props || {}))[0]).trim(), "取消中…");

  // Switch to English -> Cancelling… / Cancel all with zero CJK leaks
  view.locale.value = "en";
  await view.flush();
  assert.equal(textOf(descendants(view.root, (n) => "data-download-cancel-all" in (n.props || {}))[0]).trim(), "Cancelling…");
  view.cancelling.value = false;
  await view.flush();
  assert.equal(textOf(descendants(view.root, (n) => "data-download-cancel-all" in (n.props || {}))[0]).trim(), "Cancel all");
  assert.match(textOf(descendants(view.root, (n) => "data-download-retry-failed" in (n.props || {}))[0]), /Retry failed \(2\)/);
  assert.ok(!/[\u4e00-\u9fff]/.test(textOf(view.root)));
  view.stop();
});

test("PR #125 taskControls.cancelAllDownloads: safely cancels direct, streaming, and extension-delegated tasks individually while protecting terminal & observation tasks", async () => {
  const c1 = new AbortController();
  const c2 = new AbortController();
  const c3 = new AbortController();
  const c4 = new AbortController();
  const cObs = new AbortController();

  const cancelledExtTaskIds = [];
  c3.signal.addEventListener("abort", () => {
    cancelledExtTaskIds.push("ext-web-delegated-3");
  });

  const tasks = [
    { id: 1, filename: "native.mp4", status: "downloading", transport: "save_file_picker", abortController: c1, progressKind: "bytes", loaded: 10, total: 100, percent: 10 },
    { id: 2, filename: "stream.mp4", status: "preparing", transport: "browser_streaming", deliveryId: "del-2", abortController: c2, progressKind: "bytes", loaded: 0, total: 100, percent: 0 },
    { id: 3, filename: "ext.mp4", status: "queued", transport: "extension", extTaskId: "ext-web-delegated-3", abortController: c3, progressKind: "bytes", loaded: 0, total: 100, percent: 0 },
    { id: 4, filename: "obs.mp4", status: "downloading", observation: "unknown", transport: "browser_streaming", deliveryId: "del-obs", abortController: cObs, progressKind: "bytes", loaded: 50, total: 100, percent: 50 },
    { id: 5, filename: "done.mp4", status: "completed", progressKind: "bytes", loaded: 100, total: 100, percent: 100 },
    { id: 6, filename: "failed.mp4", status: "failed", error: "HTTP 500", progressKind: "bytes", loaded: 0, total: 0, percent: 0 },
    { id: 7, filename: "rec.mp4", status: "downloading", recoveryExpired: true, abortController: c4, progressKind: "bytes", loaded: 10, total: 100, percent: 10 },
  ];

  assert.equal(isWebTaskBatchCancellable(tasks[0]), true);
  assert.equal(isWebTaskBatchCancellable(tasks[1]), true);
  assert.equal(isWebTaskBatchCancellable(tasks[2]), true);
  assert.equal(isWebTaskBatchCancellable(tasks[3]), false, "observation=unknown must not be batch-cancelled");
  assert.equal(isWebTaskBatchCancellable(tasks[4]), false, "completed task must not be batch-cancelled");
  assert.equal(isWebTaskBatchCancellable(tasks[5]), false, "failed task must not be batch-cancelled");
  assert.equal(isWebTaskBatchCancellable(tasks[6]), false, "recoveryExpired task must not be batch-cancelled");

  let releaseStreamingCancel;
  const streamingCancelGate = new Promise((r) => { releaseStreamingCancel = r; });
  const streamingCancelled = [];
  const toasts = [];
  const states = [];
  const locale = ref("en");

  const videoStore = {
    downloads: tasks,
    updateDownload(id, patch) {
      const row = tasks.find((t) => t.id === id);
      if (row) Object.assign(row, patch);
    },
    removeDownload() {},
    cancelDownload(id) {
      const row = tasks.find((t) => t.id === id);
      if (row) {
        row.abortController?.abort();
        row.status = "cancelled";
        row.abortController = null;
      }
    },
  };

  const controls = createTaskControls({
    videoStore,
    getLocale: () => locale.value,
    onCancellingAllChange: (v) => states.push(v),
    showToast: (msg, type) => toasts.push({ msg, type }),
    loadStreaming: async () => ({
      hasStreamingTask: () => true,
      cancelStreaming: async (deliveryId) => {
        streamingCancelled.push(deliveryId);
        await streamingCancelGate;
      },
      forgetStreaming: async () => {},
      queryStreaming: async () => null,
    }),
    taskFor: (id) => tasks.find((t) => t.id === id),
    pendingTaskActions: new Set(),
    deliveryTasks: new Map(),
    archiveRetries: new Map(),
    videoRetries: new Map(),
    fileTaskSelections: new Map(),
    sourceContexts: new Map(),
    selectionInFlight: () => false,
    selectionBusyNotice: () => {},
    downloadFile: async () => {},
    downloadSegments: async () => {},
  });

  // Trigger two overlapping calls -> re-entrancy lock blocks second call
  const p1 = controls.cancelAllDownloads();
  const p2 = controls.cancelAllDownloads();
  releaseStreamingCancel();
  await Promise.all([p1, p2]);

  assert.deepEqual(states, [true, false]);
  assert.equal(tasks[0].status, "cancelled");
  assert.equal(c1.signal.aborted, true);
  assert.equal(tasks[1].status, "cancelled");
  assert.deepEqual(streamingCancelled, ["del-2"]);
  assert.equal(tasks[2].status, "cancelled");
  assert.deepEqual(cancelledExtTaskIds, ["ext-web-delegated-3"]);
  // Protected tasks remain completely untouched
  assert.equal(tasks[3].status, "downloading");
  assert.equal(tasks[3].observation, "unknown");
  assert.equal(cObs.signal.aborted, false);
  assert.equal(tasks[4].status, "completed");
  assert.equal(tasks[5].status, "failed");
  assert.equal(tasks[6].status, "downloading");
  assert.equal(c4.signal.aborted, false);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].msg, "Cancelled 3 download(s)");
});

test("PR #125 useMediaDownload.cancelAllDownloads only sends WEB_EXT_CANCEL_TASK for Web-delegated task IDs, never CANCEL_ALL_ACTIVE_TASKS", async () => {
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
  const sentMessages = [];
  let extSeq = 0;

  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        sentMessages.push(msg);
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
          extSeq += 1;
          cb({ ok: true, data: { taskId: `web-ext-${extSeq}`, status: "queued" } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          cb({
            ok: true,
            data: {
              taskId: msg.taskId,
              status: "active",
              phase: "downloading",
              progress: 20,
              loadedBytes: 1_000_000,
              totalBytes: 5_000_000,
              totalIsExact: true,
              speedBytesPerSec: 500_000,
              filename: "video.mp4",
            },
          });
          return;
        }
        cb({ ok: true, data: { cancelled: true } });
      },
    },
  };
  invalidateExtensionPingCache();

  let seq = 1;
  const makeItem = (id, title) => ({
    id,
    index: 1,
    type: "video",
    title,
    state: "ready",
    default: { variant_id: `${id}-v` },
    variants: [
      {
        id: `${id}-v`,
        label: "1080P",
        state: "ready",
        metadata: { width: 1920, height: 1080, extension: "mp4", container: "mp4", video_codec: "avc1", audio_codec: "mp4a", mime_type: "video/mp4", has_audio: true, evidence: "upstream" },
        delivery: {
          kind: "mux",
          output: { container: "mp4", extension: "mp4", mime_type: "video/mp4" },
          resources: [
            { id: `${id}-rv`, role: "video", metadata: { width: 1920, height: 1080, container: "mp4", evidence: "upstream" }, delivery: { kind: "file", sources: [{ id: "sv", url: `https://upos-sz-mirrorcos.bilivideo.com/${id}-v.m4s`, size_bytes: 3_000_000 }] } },
            { id: `${id}-ra`, role: "audio", metadata: { container: "m4a", evidence: "upstream" }, delivery: { kind: "file", sources: [{ id: "sa", url: `https://upos-sz-mirrorcos.bilivideo.com/${id}-a.m4s`, size_bytes: 2_000_000 }] } },
          ],
        },
      },
    ],
  });

  const store = reactive({
    resultData: {
      platform: "bilibili",
      content_id: "BV1CancelAllExt",
      title: "Cancel All Isolation",
      source_url: "https://www.bilibili.com/video/BV1CancelAllExt",
      default_item_id: "p1",
      items: [makeItem("p1", "P1"), makeItem("p2", "P2")],
    },
    resultVersion: 1,
    downloads: [],
    addDownload(init) {
      const id = seq++;
      store.downloads.push(reactive({ id, status: "queued", progressKind: "bytes", percent: 0, loaded: 0, total: 0, speed: 0, ...init }));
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
    const toasts = [];
    const dl = useMediaDownload({
      videoStore: store,
      locale: ref("zh-CN"),
      showToast: (msg, type) => toasts.push({ msg, type }),
      selection,
      resolveItem: async (item) => item,
    });

    await Promise.all([dl.downloadVideoByIndex(0), dl.downloadVideoByIndex(1)]);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && store.downloads.filter((d) => d.extTaskId).length < 2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(store.downloads.length, 2);
    assert.deepEqual(store.downloads.map((d) => d.extTaskId), ["web-ext-1", "web-ext-2"]);

    await dl.cancelAllDownloads();
    assert.equal(store.downloads.every((d) => d.status === "cancelled"), true);

    const cancelMsgs = sentMessages.filter((m) => m.type === "WEB_EXT_CANCEL_TASK");
    assert.deepEqual(cancelMsgs.map((m) => m.taskId).sort(), ["web-ext-1", "web-ext-2"]);
    assert.equal(
      sentMessages.some((m) => m.type === "CANCEL_ALL_ACTIVE_TASKS"),
      false,
      "Web cancelAllDownloads must never broadcast extension-wide CANCEL_ALL_ACTIVE_TASKS",
    );
    assert.equal(toasts.at(-1)?.msg, "已取消 2 个下载任务");
  } finally {
    globalThis.chrome = prevChrome;
    invalidateExtensionPingCache();
  }
});

test("PR #125 EN Polish: VideoPlaylist renders bilingual toolbar & aria-label and downloadI18n covers mediaDelivery & segmentDownload errors", async () => {
  const { element, renderer } = createHeadlessRenderer();
  const localeRef = ref("zh-CN");
  const selectedRef = ref(new Set([0]));
  const videos = [
    { id: "ep-1", index: 1, title: "Part 1", type: "video", state: "ready", variants: [], default: null },
    { id: "ep-2", index: 2, title: "Part 2", type: "video", state: "deferred", variants: [], default: null },
  ];
  const root = element("root");
  const app = renderer.createApp({
    render: () =>
      h(VideoPlaylist, {
        videos,
        currentIndex: 0,
        selectedSet: selectedRef.value,
        total: 2,
        resolvingIds: new Set(["ep-2"]),
        locale: localeRef.value,
      }),
  });
  app.mount(root);
  await nextTick();
  try {
    assert.match(textOf(root), /已选\s*1\s*\/\s*2/);
    assert.match(textOf(root), /全选/);
    const resolvingZh = descendants(root, (n) => String(n.props?.class || "").includes("vlib-ep-resolving"))[0];
    assert.equal(resolvingZh?.props?.["aria-label"], "解析中");

    localeRef.value = "en";
    await nextTick();
    assert.match(textOf(root), /Selected\s*1\s*\/\s*2/);
    assert.match(textOf(root), /Select all/);
    const resolvingEn = descendants(root, (n) => String(n.props?.class || "").includes("vlib-ep-resolving"))[0];
    assert.equal(resolvingEn?.props?.["aria-label"], "Resolving");
    assert.ok(!/[\u4e00-\u9fff]/.test(textOf(root)), `Expected zero CJK leaks in EN VideoPlaylist, got: ${textOf(root)}`);

    selectedRef.value = new Set([0, 1]);
    await nextTick();
    assert.match(textOf(root), /Clear/);
  } finally {
    app.unmount();
  }

  // Exact EN mappings for all mediaDelivery.ts & segmentDownload.ts Chinese error strings
  const expectedMappings = [
    "资源没有可用来源，请重新解析",
    "该版本需要重封装，当前暂不支持",
    "自适应 HLS 需要服务端选定完整清单，当前暂不支持",
    "HLS 清单不可读取，或需要当前不支持的处理能力",
    "该资源不支持分段交付",
    "该资源需要处理，当前不能作为完整文件下载",
    "该资源需要 DASH 处理，当前暂不支持",
    "音视频合并尚未支持",
  ];
  for (const zhErr of expectedMappings) {
    const enErr = localizeDownloadError(zhErr, undefined, "en");
    assert.ok(enErr && enErr !== zhErr, `Expected English translation for: ${zhErr}`);
    assert.ok(!/[\u4e00-\u9fff]/.test(enErr), `Unexpected CJK leak in EN translation of "${zhErr}": ${enErr}`);
    assert.equal(localizeDownloadError(zhErr, undefined, "zh-CN"), zhErr);
  }
  const unknownDiag = "上游自定义错误：签名已失效 (trace=9876)";
  assert.equal(localizeDownloadError(unknownDiag, undefined, "en"), unknownDiag);
});
