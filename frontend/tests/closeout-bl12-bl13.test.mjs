import test from "node:test";
import assert from "node:assert/strict";
import { createSSRApp, h, reactive } from "vue";
import { renderToString } from "vue/server-renderer";
import { loadSfc, loadSfcModule } from "./helpers/loadSfc.mjs";

const PROD_ORIGIN = "https://snap.dokitool.com";
const CJK_RE = /[\u4e00-\u9fff]/;

const { createWebExternalBridge } = await loadSfcModule(
  new URL("../src/extension/bg/webExternalBridge.ts", import.meta.url),
);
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

function makeMockStore(resultData) {
  let seq = 1;
  const store = reactive({
    resultData,
    resultVersion: 1,
    downloads: [],
    addDownload(init) {
      const id = seq++;
      store.downloads.push(
        reactive({
          id,
          status: "queued",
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
  return store;
}

function makeBilibiliMuxMedia(ver = 1) {
  return {
    platform: "bilibili",
    content_id: "BV14J4114768",
    title: "B站多P作用域契约测试",
    source_url: "https://www.bilibili.com/video/BV14J4114768?p=300",
    refresh_url:
      "/api/parse?schema_version=1.0&platform=bilibili&url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV14J4114768%3Fp%3D300",
    default_item_id: "BV14J4114768-p300",
    items: [
      {
        id: "BV14J4114768-p300",
        index: 1,
        type: "video",
        title: "P300",
        state: "ready",
        default: { variant_id: "bili-1080p-dash" },
        variants: [
          {
            id: "bili-1080p-dash",
            label: "1080P 高清",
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
                  id: "dash-v-1080",
                  role: "video",
                  metadata: { width: 1920, height: 1080, container: "mp4", evidence: "upstream" },
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "s-v",
                        url: `https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/p300-video-v${ver}.m4s`,
                        size_bytes: 1500,
                      },
                    ],
                  },
                },
                {
                  id: "dash-a-1080",
                  role: "audio",
                  metadata: { container: "m4a", evidence: "upstream" },
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "s-a",
                        url: `https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/p300-audio-v${ver}.m4s`,
                        size_bytes: 900,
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
    attachments: [
      {
        id: "bilibili-audio-p300",
        role: "background_audio",
        title: "P300 原声音轨",
        resource: {
          id: "res-bili-a-p300",
          role: "audio",
          metadata: { extension: "m4a", container: "m4a", mime_type: "audio/mp4", evidence: "upstream" },
          delivery: {
            kind: "file",
            sources: [
              {
                id: "s-att-a",
                url: `https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/p300-att-audio-v${ver}.m4s`,
                size_bytes: 900,
              },
            ],
          },
        },
      },
    ],
  };
}

function makeInstagramSplitMedia(ver = 1, includeAudio = true) {
  return {
    platform: "instagram",
    content_id: "CTApqC8BGWd",
    title: "Instagram Split HD",
    source_url: "https://www.instagram.com/p/CTApqC8BGWd/",
    refresh_url:
      "/api/parse?schema_version=1.0&platform=instagram&url=https%3A%2F%2Fwww.instagram.com%2Fp%2FCTApqC8BGWd%2F",
    default_item_id: "ig-1",
    items: [
      {
        id: "ig-1",
        index: 1,
        type: "video",
        state: "ready",
        default: {
          variant_id: "ig-720",
          source_id: "s-ig-v",
          url: `https://scontent.cdninstagram.com/v/ig-720-v${ver}.mp4`,
        },
        variants: [
          {
            id: "ig-720",
            label: "720p",
            state: "ready",
            metadata: {
              width: 720,
              height: 1280,
              extension: "mp4",
              container: "mp4",
              video_codec: "avc1",
              mime_type: "video/mp4",
              has_audio: false,
              evidence: "upstream",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-ig-v",
                  url: `https://scontent.cdninstagram.com/v/ig-720-v${ver}.mp4`,
                  size_bytes: 1500,
                },
              ],
            },
          },
        ],
      },
    ],
    ...(includeAudio
      ? {
          attachments: [
            {
              id: "ig-audio-1",
              role: "background_audio",
              title: "原声音频",
              resource: {
                id: "ig-audio-res",
                role: "audio",
                metadata: {
                  extension: "m4a",
                  container: "m4a",
                  audio_codec: "mp4a.40.2",
                  mime_type: "audio/mp4",
                  has_audio: true,
                  evidence: "upstream",
                },
                delivery: {
                  kind: "file",
                  sources: [
                    {
                      id: "s-ig-a",
                      url: `https://scontent.cdninstagram.com/a/ig-audio-v${ver}.m4a`,
                      size_bytes: 880,
                    },
                  ],
                },
              },
            },
          ],
        }
      : {}),
  };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("waitFor timeout");
}

test("BL-12 Part 1: WEB_EXT_GET_TASK_STATUS exposes only whitelisted sanitized errorCode on failed tasks", async () => {
  const tasks = new Map();
  const webBridgeTaskIds = new Set(["t-expired", "t-unlisted", "t-unknown-code", "t-running"]);
  tasks.set("t-expired", {
    taskId: "t-expired",
    status: "failed",
    percent: 0,
    loaded: 0,
    total: 0,
    speed: 0,
    filename: "video.mp4",
    error: "CDN HTTP 403 at https://secret.example/x?sign=LEAK",
    lastErrorCode: "MEDIA_URL_EXPIRED",
  });
  tasks.set("t-unlisted", {
    taskId: "t-unlisted",
    status: "failed",
    percent: 0,
    loaded: 0,
    total: 0,
    speed: 0,
    filename: "video.mp4",
    error: "Unwhitelisted CDN",
    lastErrorCode: "UNWHITELISTED_CDN",
  });
  tasks.set("t-unknown-code", {
    taskId: "t-unknown-code",
    status: "failed",
    percent: 0,
    loaded: 0,
    total: 0,
    speed: 0,
    filename: "video.mp4",
    error: "Internal failure",
    lastErrorCode: "SECRET_INTERNAL_CODE",
  });
  tasks.set("t-running", {
    taskId: "t-running",
    status: "downloading",
    percent: 25,
    loaded: 250,
    total: 1000,
    speed: 100,
    filename: "video.mp4",
    lastErrorCode: "MEDIA_URL_EXPIRED",
  });

  const bridge = createWebExternalBridge({
    chromeApi: {
      runtime: {
        getManifest: () => ({
          version: "0.1.1",
          externally_connectable: { matches: ["https://snap.dokitool.com/*"] },
        }),
      },
    },
    storage: {
      getSettings: async () => ({
        apiBaseUrl: PROD_ORIGIN,
        subfolderPrefix: "",
        useSaveFilePicker: false,
      }),
    },
    tasks,
    webBridgeTaskIds,
    parseYouTubeViaOffscreen: async () => {
      throw new Error("unused");
    },
    parseTikTokViaOffscreen: async () => {
      throw new Error("unused");
    },
    enqueueDownloadItems: async () => ({ tasks: [] }),
    cancelTaskById: async () => ({ taskId: "", cancelled: false }),
    isExtensionTaskTerminal: () => false,
    onMediaPayloadEnqueued: () => {},
  });

  const sender = { url: "https://snap.dokitool.com/" };
  const call = (msg) =>
    new Promise((resolve) => {
      bridge.handleExternalRuntimeMessage(msg, sender, resolve);
    });

  const expired = await call({ type: "WEB_EXT_GET_TASK_STATUS", taskId: "t-expired" });
  assert.equal(expired.ok, true);
  assert.equal(expired.data.errorCode, "MEDIA_URL_EXPIRED");
  assert.doesNotMatch(expired.data.error, /secret\.example|sign=LEAK/);

  const unlisted = await call({ type: "WEB_EXT_GET_TASK_STATUS", taskId: "t-unlisted" });
  assert.equal(unlisted.ok, true);
  assert.equal(unlisted.data.errorCode, "UNWHITELISTED_CDN");

  const unknown = await call({ type: "WEB_EXT_GET_TASK_STATUS", taskId: "t-unknown-code" });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.data.errorCode, undefined);

  const running = await call({ type: "WEB_EXT_GET_TASK_STATUS", taskId: "t-running" });
  assert.equal(running.ok, true);
  assert.equal(running.data.errorCode, undefined);
});

test("BL-12 Part 2: Bilibili mux auto-refreshes once on MEDIA_URL_EXPIRED, avoids infinite loop on persistent 403, and manual refresh recovers with fresh URLs", async () => {
  const prevChrome = globalThis.chrome;
  const enqueuedPayloads = [];
  let mode = "always_403";
  let extTaskSeq = 0;

  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          cb({
            ok: true,
            data: {
              version: "0.1.1",
              extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
              capabilities: ["dash_mux", "direct_download"],
            },
          });
          return;
        }
        if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
          extTaskSeq += 1;
          const tid = `ext-${extTaskSeq}`;
          enqueuedPayloads.push({ tid, payload: msg.payload });
          cb({ ok: true, data: { taskId: tid, status: "queued" } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          if (mode === "always_403") {
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: "failed",
                phase: "failed",
                progress: 0,
                loadedBytes: 0,
                totalBytes: 2400,
                speedBytesPerSec: 0,
                filename: "bili.mp4",
                error: "链接已过期（HTTP 403）",
                errorCode: "MEDIA_URL_EXPIRED",
              },
            });
            return;
          }
          cb({
            ok: true,
            data: {
              taskId: msg.taskId,
              status: "completed",
              phase: "completed",
              progress: 100,
              loadedBytes: 2400,
              totalBytes: 2400,
              speedBytesPerSec: 0,
              filename: "bili.mp4",
            },
          });
          return;
        }
        cb({ ok: true, data: {} });
      },
    },
  };
  invalidateExtensionPingCache();

  try {
    let parseVer = 1;
    const store = makeMockStore(makeBilibiliMuxMedia(1));
    const selection = useVideoSelection({ videoStore: store });
    selection.reset();
    const toasts = [];
    const resolveCalls = [];

    const dl = useMediaDownload({
      videoStore: store,
      showToast: (msg, type) => toasts.push({ msg, type }),
      selection,
      resolveItem: async (item, _signal, opts) => {
        parseVer += 1;
        resolveCalls.push({ itemId: item.id, refreshUrl: opts?.refreshUrl });
        const fresh = makeBilibiliMuxMedia(parseVer);
        opts?.onRefreshedMedia?.(fresh);
        return fresh.items[0];
      },
    });

    await dl.downloadMainVideo();
    await waitFor(() => store.downloads[0]?.status === "failed");

    // Auto-refreshed strictly ONCE (initial v1 + auto-refreshed v2)
    assert.equal(resolveCalls.length, 1, "must auto-refresh strictly once on persistent 403");
    assert.equal(enqueuedPayloads.length, 2, "must enqueue initial + 1 auto-refreshed attempt");
    assert.match(enqueuedPayloads[0].payload.dashMux.videoRoutes[0], /p300-video-v1\.m4s/);
    assert.match(enqueuedPayloads[1].payload.dashMux.videoRoutes[0], /p300-video-v2\.m4s/);
    assert.equal(store.downloads[0].refreshAvailable, true, "failed mux task must expose manual refresh button");

    // Manual refresh after CDN recovers must re-parse v3 and complete cleanly
    mode = "succeed";
    await dl.handleRefreshDownload(store.downloads[0].id);
    await waitFor(() => store.downloads[0]?.status === "completed");

    assert.equal(resolveCalls.length, 2, "manual refresh must trigger fresh resolveItem");
    assert.equal(enqueuedPayloads.length, 3);
    assert.match(enqueuedPayloads[2].payload.dashMux.videoRoutes[0], /p300-video-v3\.m4s/);
    assert.match(enqueuedPayloads[2].payload.dashMux.audioRoutes[0], /p300-audio-v3\.m4s/);
  } finally {
    globalThis.chrome = prevChrome;
    invalidateExtensionPingCache();
  }
});

test("BL-12 Part 3: Instagram split-mux auto-refreshes with fresh audio attachment, and fails closed if audio disappears on refresh", async () => {
  const prevChrome = globalThis.chrome;
  const enqueuedPayloads = [];
  let extTaskSeq = 0;
  let failFirstTask = true;

  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          cb({
            ok: true,
            data: {
              version: "0.1.1",
              extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
              capabilities: ["dash_mux", "direct_download"],
            },
          });
          return;
        }
        if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
          extTaskSeq += 1;
          const tid = `ig-ext-${extTaskSeq}`;
          enqueuedPayloads.push({ tid, payload: msg.payload });
          cb({ ok: true, data: { taskId: tid, status: "queued" } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          if (failFirstTask) {
            failFirstTask = false;
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: "failed",
                phase: "failed",
                progress: 0,
                loadedBytes: 0,
                totalBytes: 2380,
                speedBytesPerSec: 0,
                filename: "ig.mp4",
                error: "HTTP 403",
                errorCode: "MEDIA_URL_EXPIRED",
              },
            });
            return;
          }
          cb({
            ok: true,
            data: {
              taskId: msg.taskId,
              status: "completed",
              phase: "completed",
              progress: 100,
              loadedBytes: 2380,
              totalBytes: 2380,
              speedBytesPerSec: 0,
              filename: "ig.mp4",
            },
          });
          return;
        }
        cb({ ok: true, data: {} });
      },
    },
  };
  invalidateExtensionPingCache();

  try {
    // 3a: Refresh returns fresh video + fresh audio attachment -> auto-recovers!
    const storeOk = makeMockStore(makeInstagramSplitMedia(1, true));
    const selOk = useVideoSelection({ videoStore: storeOk });
    selOk.reset();
    const dlOk = useMediaDownload({
      videoStore: storeOk,
      showToast: () => {},
      selection: selOk,
      resolveItem: async (_item, _signal, opts) => {
        const fresh = makeInstagramSplitMedia(2, true);
        opts?.onRefreshedMedia?.(fresh);
        return fresh.items[0];
      },
    });
    await dlOk.downloadMainVideo();
    await waitFor(() => storeOk.downloads[0]?.status === "completed");
    assert.equal(enqueuedPayloads.length, 2);
    assert.match(enqueuedPayloads[1].payload.dashMux.videoRoutes[0], /ig-720-v2\.mp4/);
    assert.match(enqueuedPayloads[1].payload.dashMux.audioRoutes[0], /ig-audio-v2\.m4a/);

    // 3b: Refresh omits audio attachment -> MUST FAIL CLOSED without downgrading to silent download!
    enqueuedPayloads.length = 0;
    failFirstTask = true;
    const storeFail = makeMockStore(makeInstagramSplitMedia(1, true));
    const selFail = useVideoSelection({ videoStore: storeFail });
    selFail.reset();
    const dlFail = useMediaDownload({
      videoStore: storeFail,
      showToast: () => {},
      selection: selFail,
      resolveItem: async (_item, _signal, opts) => {
        const freshNoAudio = makeInstagramSplitMedia(2, false);
        opts?.onRefreshedMedia?.(freshNoAudio);
        return freshNoAudio.items[0];
      },
    });
    await dlFail.downloadMainVideo();
    await waitFor(() => storeFail.downloads[0]?.status === "failed");
    assert.equal(enqueuedPayloads.length, 1, "must not re-enqueue silent video when audio disappeared on refresh");
    assert.match(storeFail.downloads[0].error || "", /未找到可用音频轨/);
  } finally {
    globalThis.chrome = prevChrome;
    invalidateExtensionPingCache();
  }
});

test("BL-12 Part 4: protected Bilibili audio attachment supports refreshAvailable and fresh attachment re-parse", async () => {
  const prevChrome = globalThis.chrome;
  const enqueuedPayloads = [];
  let extTaskSeq = 0;
  let failFirst = true;

  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        if (msg.type === "WEB_EXT_PING") {
          cb({
            ok: true,
            data: {
              version: "0.1.1",
              extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
              capabilities: ["dash_mux", "direct_download"],
            },
          });
          return;
        }
        if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
          extTaskSeq += 1;
          const tid = `att-ext-${extTaskSeq}`;
          enqueuedPayloads.push({ tid, payload: msg.payload });
          cb({ ok: true, data: { taskId: tid, status: "queued" } });
          return;
        }
        if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
          if (failFirst) {
            failFirst = false;
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: "failed",
                phase: "failed",
                progress: 0,
                loadedBytes: 0,
                totalBytes: 900,
                speedBytesPerSec: 0,
                filename: "audio.m4a",
                error: "HTTP 403",
                errorCode: "MEDIA_URL_EXPIRED",
              },
            });
            return;
          }
          cb({
            ok: true,
            data: {
              taskId: msg.taskId,
              status: "completed",
              phase: "completed",
              progress: 100,
              loadedBytes: 900,
              totalBytes: 900,
              speedBytesPerSec: 0,
              filename: "audio.m4a",
            },
          });
          return;
        }
        cb({ ok: true, data: {} });
      },
    },
  };

  invalidateExtensionPingCache();

  try {
    const mediaV1 = makeBilibiliMuxMedia(1);
    const store = makeMockStore(mediaV1);
    const sel = useVideoSelection({ videoStore: store });
    sel.reset();
    let seenAttachmentId = null;
    const dl = useMediaDownload({
      videoStore: store,
      showToast: () => {},
      selection: sel,
      resolveItem: async (item, _signal, opts) => {
        seenAttachmentId = opts?.attachmentId ?? null;
        const fresh = makeBilibiliMuxMedia(2);
        const att = fresh.attachments[0];
        return {
          ...item,
          variants: [{ id: "resource", metadata: att.resource.metadata, delivery: att.resource.delivery }],
        };
      },
    });
    dl.downloadMusic(mediaV1.attachments[0]);
    await waitFor(() => store.downloads[0]?.status === "completed");
    assert.equal(seenAttachmentId, "bilibili-audio-p300");
    assert.equal(enqueuedPayloads.length, 2);
    assert.match(enqueuedPayloads[0].payload.routes[0], /p300-att-audio-v1\.m4s/);
    assert.match(enqueuedPayloads[1].payload.routes[0], /p300-att-audio-v2\.m4s/);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("BL-13: DownloadCard renders complete English UI with ZERO CJK leaks across all states, and preserves zh-CN", async () => {
  const DownloadCard = await loadSfc(
    new URL("../src/components/DownloadCard.vue", import.meta.url),
  );

  const allStateTasks = [
    {
      id: 1,
      filename: "clip_active.mp4",
      status: "downloading",
      statusText: "扩展已接管，正在无损合流...",
      savePath: "extension",
      savePathLabel: "保存路径：Chrome 扩展后台无损合流",
      progressKind: "bytes",
      loaded: 1024 * 512,
      total: 1024 * 1024,
      speed: 256 * 1024,
      percent: 50,
      elapsed: 4.2,
    },
    {
      id: 2,
      filename: "clip_done.mp4",
      status: "completed",
      statusText: "已通过扩展保存",
      progressKind: "bytes",
      transferred: 1024 * 1024,
      averageSpeed: 512 * 1024,
      elapsed: 75,
    },
    {
      id: 3,
      filename: "clip_expired.mp4",
      status: "failed",
      statusText: "扩展下载失败",
      error: "HTTP 403 link expired",
      refreshAvailable: true,
      nativeAvailable: true,
      url: "https://cdn.example.com/clip.mp4",
      elapsed: 2.5,
    },
    {
      id: 4,
      filename: "poster.jpg",
      status: "manual",
      statusText: "打开源链接",
      nativeAvailable: true,
      url: "https://i.pinimg.com/originals/poster.jpg",
    },
    {
      id: 5,
      filename: "video_manual.mp4",
      status: "manual",
      statusText: "打开源链接",
      nativeAvailable: true,
      url: "https://cdn.example.com/video_manual.mp4",
    },
    {
      id: 6,
      filename: "handed.mp4",
      status: "handed-off",
      statusText: "已交给浏览器",
    },
    {
      id: 7,
      filename: "unconfirmed.mp4",
      status: "downloading",
      transport: "browser_streaming",
      observation: "unknown",
      ownerGone: true,
      recoveryExpired: true,
    },
    {
      id: 8,
      filename: "stalled.mp4",
      status: "downloading",
      observation: "stalled",
      progressKind: "archive",
      percent: 33,
    },
    {
      id: 9,
      filename: "renamed.mp4",
      status: "cancelled",
      statusText: "已取消",
      filenameWarning: "Download filename was overridden by another extension.",
    },
    {
      id: 10,
      filename: "rate_limited.mp4",
      status: "preparing",
      statusText: "请求受限，等待 5 秒后重试...",
    },
  ];

  const enHtml = await renderToString(
    createSSRApp({
      render: () => h(DownloadCard, { downloads: allStateTasks, locale: "en" }),
    }),
  );

  // Strip HTML tags and inspect visible text & attributes for zero CJK leaks
  assert.doesNotMatch(
    enHtml,
    CJK_RE,
    `DownloadCard in locale="en" leaked CJK characters: ${enHtml.match(/[\u4e00-\u9fff]+/g)?.join(", ")}`,
  );
  assert.ok(enHtml.includes("Extension muxing losslessly…"));
  assert.ok(enHtml.includes("Save path: Chrome extension lossless mux"));
  assert.ok(enHtml.includes("Transfer complete; please confirm the saved file in your browser."));
  assert.ok(enHtml.includes("Refresh link &amp; retry"));
  assert.ok(enHtml.includes("Save image as…"));
  assert.ok(enHtml.includes("Save video as…"));
  assert.ok(enHtml.includes("Unable to confirm download result; please check your browser downloads list."));
  assert.ok(enHtml.includes("Check status again"));
  assert.ok(enHtml.includes("Clear finished"));
  assert.ok(enHtml.includes("Rate limited, retrying in 5s…"));
  assert.ok(enHtml.includes("1m 15s"));

  // Verify zh-CN baseline remains fully intact
  const zhHtml = await renderToString(
    createSSRApp({
      render: () => h(DownloadCard, { downloads: allStateTasks, locale: "zh-CN" }),
    }),
  );
  assert.ok(zhHtml.includes("刷新链接并重试"));
  assert.ok(zhHtml.includes("图片另存为"));
  assert.ok(zhHtml.includes("视频另存为"));
  assert.ok(zhHtml.includes("清除已结束"));
  assert.ok(zhHtml.includes("1 分 15 秒"));
});
