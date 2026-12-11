import test from "node:test";
import assert from "node:assert/strict";
import { createRenderer, h, nextTick, reactive, ref } from "vue";
import { loadSfc } from "./helpers/loadSfc.mjs";
import {
  createDownloadManager,
  isAndroidExternalDownloadManagerBrowser,
  shouldBypassStreamingOnMobile,
} from "../src/downloads/manager.ts";
import {
  downloadBlob,
  getRetainedBlobBytes,
  hasRetainedMobileBlob,
  canShareRetainedMobileBlob,
  MOBILE_BLOB_MAX_BYTES,
  MobileBlobSizeLimitError,
  revokeAllRetainedBlobs,
} from "../src/downloads/blob.ts";
import { useMediaDownload } from "../src/composables/useMediaDownload.ts";
import { useVideoSelection } from "../src/composables/useVideoSelection.ts";
import { buildMonitorKpiViewModel } from "../src/monitor/monitorViewModel.ts";

const CJK_RE = /[\u4e00-\u9fff]/;

const ANDROID_MIUI_UA =
  "Mozilla/5.0 (Linux; U; Android 14; zh-cn; 23116PN5BC Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/112.0.5615.136 Mobile Safari/537.36 XiaoMi/MiuiBrowser/18.4.120111";
const ANDROID_QUARK_UA =
  "Mozilla/5.0 (Linux; U; Android 14; zh-CN; V2324A Build/UP1A.231005.007) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/112.0.5615.136 Quark/6.12.5.390 Mobile Safari/537.36";
const ANDROID_WEBVIEW_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A.240305.019; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36";
const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const DESKTOP_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function withMockNavigator(props, fn) {
  const orig = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: props,
  });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (orig) Object.defineProperty(globalThis, "navigator", orig);
      else delete globalThis.navigator;
    });
}

function createHeadlessRenderer() {
  const root = { tag: "root", props: {}, children: [] };
  const renderer = createRenderer({
    patchProp(el, key, _prev, next) {
      el.props[key] = next;
    },
    insert(child, parent, anchor) {
      child.parent = parent;
      const idx = anchor ? parent.children.indexOf(anchor) : -1;
      if (idx >= 0) parent.children.splice(idx, 0, child);
      else parent.children.push(child);
    },
    remove(child) {
      const parent = child.parent;
      if (!parent) return;
      const idx = parent.children.indexOf(child);
      if (idx >= 0) parent.children.splice(idx, 1);
      child.parent = null;
    },
    createElement: (tag) => ({ tag, props: {}, children: [], parent: null }),
    createText: (text) => ({ tag: "#text", text, props: {}, children: [], parent: null }),
    createComment: (text) => ({ tag: "#comment", text, props: {}, children: [], parent: null }),
    setText(node, text) { node.text = text; },
    setElementText(el, text) { el.children = text ? [{ tag: "#text", text, props: {}, children: [], parent: el }] : []; },
    parentNode: (node) => node.parent || null,
    nextSibling(node) {
      const p = node.parent;
      if (!p) return null;
      const idx = p.children.indexOf(node);
      return idx >= 0 ? p.children[idx + 1] || null : null;
    },
    querySelector: () => null,
    setScopeId() {},
  });
  return { renderer, root };
}

function descendants(node, pred, out = []) {
  if (!node) return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) descendants(child, pred, out);
  return out;
}

function textOf(node) {
  if (!node) return "";
  if (node.tag === "#text") return String(node.text || "");
  return (node.children || []).map(textOf).join("");
}

function makeRealDownloadStore(resultData = null) {
  let seq = 1;
  return reactive({
    resultData,
    resultVersion: 1,
    downloads: [],
    resolvingItems: new Set(),
    setResult(m) { this.resultData = m; this.resultVersion += 1; },
    clearResult() { this.resultData = null; this.resultVersion += 1; },
    addDownload(init) {
      const id = seq++;
      this.downloads.push({ id, status: "preparing", percent: 0, loaded: 0, total: 0, speed: 0, elapsed: 0, averageSpeed: 0, transferred: 0, error: null, abortController: null, ...init });
      return id;
    },
    updateDownload(id, patch) {
      const idx = this.downloads.findIndex((d) => d.id === id);
      if (idx >= 0) this.downloads[idx] = { ...this.downloads[idx], ...patch };
    },
    removeDownload(id) {
      const idx = this.downloads.findIndex((d) => d.id === id);
      if (idx >= 0) {
        this.downloads[idx].abortController?.abort();
        this.downloads.splice(idx, 1);
      }
    },
    cancelDownload(id) {
      const item = this.downloads.find((d) => d.id === id);
      if (item) {
        item.abortController?.abort();
        this.updateDownload(id, { status: "cancelled", speed: 0, observation: undefined, abortController: null });
      }
    },
  });
}

test("P0 [manager.ts]: domestic Android OEM/WebView bypasses SW virtual iframe; standard mobile streams only > 150 MiB; desktop stays streaming-first", async () => {
  const baseReq = (extra = {}) => ({
    id: "mob-1",
    url: "https://v26-luna.douyinvod.com/video/clip.mp4",
    routes: [],
    filename: "douyin_clip.mp4",
    locale: "zh-CN",
    ...extra,
  });
  const doneSnap = (input, transport) => ({
    ...input,
    transport,
    status: "completed",
    loaded: 1024,
    total: 1024,
    speed: 0,
    elapsed: 1,
    averageSpeed: 1024,
  });

  // 1) Classifier checks across OEM / WebView / Standard Chrome / Desktop
  assert.equal(isAndroidExternalDownloadManagerBrowser(ANDROID_MIUI_UA), true);
  assert.equal(isAndroidExternalDownloadManagerBrowser(ANDROID_QUARK_UA), true);
  assert.equal(isAndroidExternalDownloadManagerBrowser(ANDROID_WEBVIEW_UA), true);
  assert.equal(isAndroidExternalDownloadManagerBrowser(ANDROID_CHROME_UA), false);
  assert.equal(isAndroidExternalDownloadManagerBrowser(DESKTOP_CHROME_UA), false);

  // 2) Domestic Android OEM (MIUI): <= 150 MiB goes straight to Blob (0 SW calls!)
  await withMockNavigator({ userAgent: ANDROID_MIUI_UA, maxTouchPoints: 5 }, async () => {
    const calls = [];
    const manager = createDownloadManager({
      probeNative: async () => { calls.push("probe"); return null; },
      handoffNative: () => calls.push("native"),
      downloadStreaming: async (input) => { calls.push("sw"); return doneSnap(input, "browser_streaming"); },
      downloadBlob: async (input) => { calls.push("blob"); return doneSnap(input, "browser_blob"); },
    });
    const res = await manager.run(
      baseReq({ sourceSizes: { "https://v26-luna.douyinvod.com/video/clip.mp4": 12 * 1024 * 1024 } }),
      new AbortController().signal,
      () => {},
    );
    assert.deepEqual(calls, ["blob"]);
    assert.equal(res.transport, "browser_blob");
    assert.equal(res.status, "completed");

    // 2b) Domestic Android OEM: known > 150 MiB NEVER touches SW virtual iframe; rescues native attachment if available, else throws honest MobileBlobSizeLimitError
    calls.length = 0;
    await assert.rejects(
      manager.run(
        baseReq({ sourceSizes: { "https://v26-luna.douyinvod.com/video/clip.mp4": MOBILE_BLOB_MAX_BYTES + 1024 } }),
        new AbortController().signal,
        () => {},
      ),
      (err) => err instanceof MobileBlobSizeLimitError && err instanceof RangeError,
    );
    assert.deepEqual(calls, ["probe"], "OEM > 150 MiB must check real CDN attachment and NEVER touch SW");

    // 2c) Domestic Android OEM: unknown-size file hitting MobileBlobSizeLimitError inside downloadBlob NEVER falls into SW virtual iframe
    calls.length = 0;
    const managerOver = createDownloadManager({
      probeNative: async () => { calls.push("probe"); return null; },
      handoffNative: () => calls.push("native"),
      downloadStreaming: async (input) => { calls.push("sw"); return doneSnap(input, "browser_streaming"); },
      downloadBlob: async () => { calls.push("blob"); throw new MobileBlobSizeLimitError("too large"); },
    });
    await assert.rejects(
      managerOver.run(baseReq(), new AbortController().signal, () => {}),
      (err) => err instanceof MobileBlobSizeLimitError,
    );
    assert.deepEqual(calls, ["blob", "probe"], "OEM browser must NEVER enter SW virtual iframe after Blob size limit");
  });

  // 3) Standard Android Chrome: <= 150 MiB goes Blob-first; > 150 MiB (known OR discovered in Blob) seamlessly streams via SW
  await withMockNavigator({ userAgent: ANDROID_CHROME_UA, maxTouchPoints: 5 }, async () => {
    const calls = [];
    const manager = createDownloadManager({
      probeNative: async () => { calls.push("probe"); return null; },
      handoffNative: () => calls.push("native"),
      downloadStreaming: async (input) => { calls.push("sw"); return doneSnap(input, "browser_streaming"); },
      downloadBlob: async (input) => { calls.push("blob"); return doneSnap(input, "browser_blob"); },
    });
    const small = await manager.run(
      baseReq({ sourceSizes: { "https://v26-luna.douyinvod.com/video/clip.mp4": 18 * 1024 * 1024 } }),
      new AbortController().signal,
      () => {},
    );
    assert.deepEqual(calls, ["blob"]);
    assert.equal(small.transport, "browser_blob");

    calls.length = 0;
    const large = await manager.run(
      baseReq({ sourceSizes: { "https://v26-luna.douyinvod.com/video/clip.mp4": MOBILE_BLOB_MAX_BYTES + 1024 * 1024 } }),
      new AbortController().signal,
      () => {},
    );
    assert.deepEqual(calls, ["sw"]);
    assert.equal(large.transport, "browser_streaming");

    calls.length = 0;
    const managerUnknownLarge = createDownloadManager({
      probeNative: async () => { calls.push("probe"); return null; },
      handoffNative: () => calls.push("native"),
      downloadStreaming: async (input) => { calls.push("sw"); return doneSnap(input, "browser_streaming"); },
      downloadBlob: async () => { calls.push("blob"); throw new MobileBlobSizeLimitError("too large"); },
    });
    const discoveredLarge = await managerUnknownLarge.run(baseReq(), new AbortController().signal, () => {});
    assert.deepEqual(calls, ["blob", "probe", "sw"]);
    assert.equal(discoveredLarge.transport, "browser_streaming");
  });

  // 4) Desktop Chrome: strictly streaming-first (unchanged)
  await withMockNavigator({ userAgent: DESKTOP_CHROME_UA, maxTouchPoints: 0 }, async () => {
    const policy = shouldBypassStreamingOnMobile(baseReq());
    assert.equal(policy.bypass, false);
    const calls = [];
    const manager = createDownloadManager({
      probeNative: async () => { calls.push("probe"); return null; },
      handoffNative: () => calls.push("native"),
      downloadStreaming: async (input) => { calls.push("sw"); return doneSnap(input, "browser_streaming"); },
      downloadBlob: async (input) => { calls.push("blob"); return doneSnap(input, "browser_blob"); },
    });
    const res = await manager.run(baseReq(), new AbortController().signal, () => {});
    assert.deepEqual(calls, ["sw"]);
    assert.equal(res.transport, "browser_streaming");
  });
});

test("P0 [real downloadBlob + useMediaDownload + DownloadCard]: mobile blob retains File for synchronous user-gesture Web Share API Level 2 without NotAllowedError, cleans up on Clear/expiry", async () => {
  const DownloadCard = await loadSfc(
    new URL("../src/components/DownloadCard.vue", import.meta.url),
    {
      modules: {
        "../utils/extendedIconPaths": {},
        "./AppIcon.vue": { default: { render: () => h("i") } },
      },
    },
  );

  const prevFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;

  const anchorClicks = [];
  const revokedUrls = [];
  let blobUrlSeq = 0;
  let shareCalls = [];
  let shareImpl = async (data) => { shareCalls.push(data); };

  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  globalThis.fetch = async () =>
    new Response(mp4Bytes, {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": String(mp4Bytes.byteLength) },
    });
  URL.createObjectURL = () => `blob:https://snap.dokitool.com/mock-${++blobUrlSeq}`;
  URL.revokeObjectURL = (u) => { revokedUrls.push(u); };
  globalThis.window = {
    location: { origin: "https://snap.dokitool.com", search: "" },
    addEventListener() {},
    removeEventListener() {},
    open: () => ({ closed: false }),
  };
  globalThis.document = {
    createElement(tag) {
      return {
        tag,
        href: "",
        download: "",
        referrerPolicy: "",
        target: "",
        rel: "",
        click() { anchorClicks.push({ href: this.href, download: this.download, target: this.target }); },
        remove() {},
      };
    },
    body: { appendChild() {} },
  };

  try {
    await withMockNavigator(
      {
        userAgent: ANDROID_MIUI_UA,
        maxTouchPoints: 5,
        canShare: (data) => Array.isArray(data?.files) && data.files.length > 0,
        share: (data) => shareImpl(data),
      },
      async () => {
        revokeAllRetainedBlobs();
        const media = {
          platform: "douyin",
          content_id: "dy-mob-1",
          title: "Mobile Clip",
          default_item_id: "v1",
          items: [
            {
              id: "v1",
              type: "video",
              state: "ready",
              default: { variant_id: "vv1", source_id: "s1", url: "https://v26-luna.douyinvod.com/video/mob.mp4" },
              variants: [
                {
                  id: "vv1",
                  state: "ready",
                  label: "1080p",
                  metadata: { extension: "mp4", mime_type: "video/mp4" },
                  delivery: {
                    kind: "file",
                    sources: [{ id: "s1", url: "https://v26-luna.douyinvod.com/video/mob.mp4", access: "direct", browser_fetch: "allowed", size_bytes: mp4Bytes.byteLength }],
                  },
                },
              ],
            },
          ],
        };
        const store = makeRealDownloadStore(media);
        const sel = useVideoSelection({ videoStore: store });
        sel.reset();
        const toasts = [];
        const locale = ref("en");
        const dl = useMediaDownload({
          videoStore: store,
          selection: sel,
          locale,
          resolveItem: async (it) => it,
          showToast: (msg, type) => toasts.push({ msg, type }),
        });

        await dl.downloadMainVideo();
        await nextTick();
        await new Promise((r) => setTimeout(r, 20));
        await nextTick();

        assert.equal(store.downloads.length, 1);
        const task = store.downloads[0];
        assert.equal(task.transport, "browser_blob");
        assert.equal(task.status, "completed");
        assert.equal(hasRetainedMobileBlob(task.deliveryId), true);
        assert.equal(canShareRetainedMobileBlob(task.deliveryId), true);
        assert.equal(getRetainedBlobBytes(), mp4Bytes.byteLength);
        assert.deepEqual(dl.mobileBlobActions.value[task.id], { canShare: true });

        // Mount real DownloadCard.vue in EN and verify mobile rescue UI & zero CJK leaks
        const { renderer, root } = createHeadlessRenderer();
        const app = renderer.createApp({
          render: () =>
            h(DownloadCard, {
              downloads: store.downloads,
              locale: locale.value,
              mobileBlobActions: dl.mobileBlobActions.value,
              onShareFile: (id) => dl.handleShareMobileDownload(id),
              onResaveFile: (id) => dl.handleResaveMobileDownload(id),
              onHandoff: (id) => dl.handleBrowserDownload(id),
              onClearCompleted: (id) => dl.handleClearCompleted(id),
            }),
        });
        app.mount(root);
        await nextTick();

        const rescueEl = descendants(root, (n) => n.props?.["data-mobile-blob-rescue"] !== undefined)[0];
        assert.ok(rescueEl, "mobile rescue bar must render for completed mobile browser_blob");
        assert.equal(CJK_RE.test(textOf(rescueEl)), false, `EN rescue UI must have zero CJK leaks: ${textOf(rescueEl)}`);

        const shareBtn = descendants(root, (n) => n.props?.["data-download-mobile-share"] !== undefined)[0];
        assert.ok(shareBtn, "Share / Save button rendered");

        // CRITICAL INVARIANT: navigator.share MUST fire SYNCHRONOUSLY inside click handler (before first await!)
        let calledSynchronously = false;
        let resolveShare;
        shareImpl = (data) => {
          calledSynchronously = true;
          shareCalls.push(data);
          return new Promise((r) => { resolveShare = r; });
        };
        const sharePromise = shareBtn.props.onClick();
        assert.equal(calledSynchronously, true, "navigator.share MUST be invoked synchronously inside user click gesture to preserve transient user activation");
        assert.equal(shareCalls.length, 1);
        assert.equal(shareCalls[0].files[0].size, mp4Bytes.byteLength);
        assert.match(shareCalls[0].files[0].name, /\.mp4$/);
        resolveShare();
        await sharePromise;

        // Share AbortError (user cancelled share sheet) -> silent, no warning/error toast
        toasts.length = 0;
        shareImpl = async () => { throw new DOMException("Share canceled", "AbortError"); };
        await shareBtn.props.onClick();
        assert.equal(toasts.length, 0, "cancelling OS share sheet must not emit error toast");

        // Share failure (e.g., NotAllowedError) -> falls back cleanly to retrigger blob save + info toast
        const clicksBefore = anchorClicks.length;
        shareImpl = async () => { throw new DOMException("blocked", "NotAllowedError"); };
        shareBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(anchorClicks.length, clicksBefore + 1, "failed share should re-trigger blob anchor save");
        assert.equal(toasts.some((t) => t.type === "info"), true);

        // Resave button works synchronously
        const resaveBtn = descendants(root, (n) => n.props?.["data-download-mobile-resave"] !== undefined)[0];
        const clicksBeforeResave = anchorClicks.length;
        resaveBtn.props.onClick();
        assert.equal(anchorClicks.length, clicksBeforeResave + 1);

        // Clearing completed download immediately revokes retained blob & frees 180 MiB budget
        await dl.handleClearCompleted(task.id);
        await nextTick();
        assert.equal(store.downloads.length, 0);
        assert.equal(getRetainedBlobBytes(), 0, "clearing completed task must immediately release retained mobile blob bytes");
        assert.equal(dl.mobileBlobActions.value[task.id], undefined);
        assert.ok(revokedUrls.length >= 1);

        app.unmount();
      },
    );
  } finally {
    revokeAllRetainedBlobs();
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
  }
});

test("P1 [useMediaDownload.ts]: selectionInFlight respects recoveryExpired so expired unconfirmed tasks never deadlock same-quality downloads", async () => {
  const media = {
    platform: "douyin",
    content_id: "dy-rec-1",
    title: "Recovery Test Clip",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: { variant_id: "vv1", source_id: "s1", url: "https://v26-luna.douyinvod.com/video/rec.mp4" },
        variants: [
          {
            id: "vv1",
            state: "ready",
            label: "1080p",
            metadata: { extension: "mp4", mime_type: "video/mp4" },
            delivery: {
              kind: "file",
              sources: [{ id: "s1", url: "https://v26-luna.douyinvod.com/video/rec.mp4", access: "direct", browser_fetch: "allowed" }],
            },
          },
        ],
      },
    ],
  };

  const prevFetch = globalThis.fetch;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  let fetchCount = 0;
  let releaseFirstFetch;
  globalThis.fetch = () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return new Promise((resolve) => {
        releaseFirstFetch = () =>
          resolve(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "video/mp4", "content-length": "4" } }));
      });
    }
    return Promise.resolve(
      new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "video/mp4", "content-length": "4" } }),
    );
  };
  URL.createObjectURL = () => "blob:https://snap.dokitool.com/rec-test";
  URL.revokeObjectURL = () => {};
  globalThis.window = { location: { origin: "https://snap.dokitool.com", search: "" }, addEventListener() {}, removeEventListener() {} };
  globalThis.document = {
    createElement: () => ({ click() {}, remove() {} }),
    body: { appendChild() {} },
  };

  try {
    await withMockNavigator({ userAgent: DESKTOP_CHROME_UA, maxTouchPoints: 0 }, async () => {
      const store = makeRealDownloadStore(media);
      const sel = useVideoSelection({ videoStore: store });
      sel.reset();
      const toasts = [];
      const dl = useMediaDownload({
        videoStore: store,
        selection: sel,
        locale: ref("en"),
        resolveItem: async (it) => it,
        showToast: (msg, type) => toasts.push({ msg, type }),
      });

      // Start 1st download (will stay in-flight waiting on fetch since Node has no SW -> falls back to Blob)
      const firstRun = dl.downloadMainVideo();
      for (let i = 0; i < 40 && store.downloads.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(store.downloads.length, 1);
      const firstId = store.downloads[0].id;

      // Simulate active unconfirmed SW task (`status: "downloading", observation: "unknown", recoveryExpired: false`)
      store.updateDownload(firstId, {
        transport: "browser_streaming",
        status: "downloading",
        observation: "unknown",
        recoveryExpired: false,
      });

      // While NOT expired: re-clicking same quality MUST be blocked (anti-duplicate invariant intact!)
      toasts.length = 0;
      await dl.downloadMainVideo();
      assert.equal(store.downloads.length, 1, "active non-expired unknown task must still block duplicate start");
      assert.equal(toasts.length, 1, "busy notice toast must fire while non-expired");

      // Transition to expired unconfirmed (`recoveryExpired: true`, status STILL "downloading" just like streaming.ts#L76!)
      store.updateDownload(firstId, {
        status: "downloading",
        observation: "unknown",
        recoveryExpired: true,
      });

      // Now clicking same quality MUST SUCCEED and NOT be deadlocked!
      toasts.length = 0;
      releaseFirstFetch?.();
      await firstRun.catch(() => {});
      // Re-assert expired state on firstId (simulating historical expired SW card)
      store.updateDownload(firstId, {
        transport: "browser_streaming",
        status: "downloading",
        observation: "unknown",
        recoveryExpired: true,
      });

      await dl.downloadMainVideo();
      assert.equal(store.downloads.length, 2, "expired unconfirmed task MUST NOT deadlock downloading the same quality again");
      for (let i = 0; i < 40 && store.downloads[1].status !== "completed"; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(store.downloads[1].status, "completed");

      // If expired task is re-queried (`recoveryExpired` cleared back to false), dedup protection re-engages!
      store.updateDownload(firstId, {
        transport: "browser_streaming",
        status: "downloading",
        observation: "unknown",
        recoveryExpired: false,
      });
      await dl.downloadMainVideo();
      assert.equal(store.downloads.length, 2, "re-queried active unknown task resumes dedup protection");
    });
  } finally {
    revokeAllRetainedBlobs();
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
  }
});

test("Optional C [/monitor KPI 2]: renders organic heuristic substrip when probes exist, guards legacy incomplete snapshots, and keeps authoritative SLA unaltered", () => {
  const baseStats = (dailyToday) => ({
    uptime_seconds: 3600,
    runtime: { version: "0.1.19" },
    cache: { enabled: true, total: { hits: 10, misses: 2 } },
    daily: [dailyToday],
    requests: { total: 60, by_channel: { anonymous: 60, owner: 0 }, by_platform_code_channel: [] },
  });

  // 1) Production 59/60 scenario (54 probes with 1 YouTube bot-check failure; 6/6 real organic users = 100.0%)
  const vmComplete = buildMonitorKpiViewModel(
    baseStats({
      date: "2026-12-10",
      total: 60,
      ok: 59,
      failed: 1,
      by_code: { OK: 59, UPSTREAM_BLOCKED: 1 },
      synthetic_probe_total: 54,
      synthetic_probe_ok: 53,
      synthetic_probe_failed: 1,
    }),
    Date.now(),
    "session",
    "system",
  );
  assert.equal(vmComplete.effectiveSuccessRateText, "98.3%", "authoritative SLA must NEVER subtract unauthenticated UA probes");
  assert.equal(vmComplete.organicHeuristicRateText, "100.0%");
  assert.equal(vmComplete.organicSubstripDetailText, "6/6");

  // 2) Legacy incomplete snapshot (synthetic_probe_total > 0 without ok/failed split) -> MUST NOT fabricate 100%
  const vmIncomplete = buildMonitorKpiViewModel(
    baseStats({
      date: "2026-12-10",
      total: 60,
      ok: 59,
      failed: 1,
      by_code: { OK: 59, UPSTREAM_BLOCKED: 1 },
      synthetic_probe_total: 54,
    }),
    Date.now(),
    "session",
    "system",
  );
  assert.equal(vmIncomplete.organicHeuristicRateText, "—");
  assert.equal(vmIncomplete.organicSubstripDetailText, "旧快照口径不完整");
});
