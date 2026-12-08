import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { createPinia, setActivePinia } from "pinia";

let vite, videoStoreMod, selectionMod, downloadMod, helpersMod;
const orig = {
  fetch: globalThis.fetch,
  window: globalThis.window,
  location: globalThis.location,
  document: globalThis.document,
  sessionStorage: globalThis.sessionStorage,
  localStorage: globalThis.localStorage,
  createObjectURL: URL.createObjectURL,
  revokeObjectURL: URL.revokeObjectURL,
  chrome: globalThis.chrome,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await sleep(10);
  }
  return false;
}

before(async () => {
  globalThis.window = globalThis;
  globalThis.location = new URL("https://snap.dokitool.com/");
  globalThis.document = {
    body: { appendChild() {} },
    createElement: (tag) => ({
      tag,
      style: {},
      setAttribute(k, v) {
        this[k] = v;
      },
      click() {},
      remove() {},
    }),
  };
  const memStorage = () => ({
    _m: new Map(),
    getItem(k) {
      return this._m.get(k) ?? null;
    },
    setItem(k, v) {
      this._m.set(k, String(v));
    },
    removeItem(k) {
      this._m.delete(k);
    },
  });
  globalThis.sessionStorage = memStorage();
  globalThis.localStorage = memStorage();
  URL.createObjectURL = () => "blob:refresh-recovery-test";
  URL.revokeObjectURL = () => {};

  vite = await createServer({
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    appType: "custom",
    logLevel: "error",
  });
  videoStoreMod = await vite.ssrLoadModule("/src/stores/video.ts");
  selectionMod = await vite.ssrLoadModule("/src/composables/useVideoSelection.ts");
  downloadMod = await vite.ssrLoadModule("/src/composables/useMediaDownload.ts");
  helpersMod = await vite.ssrLoadModule("/src/composables/download/helpers.ts");
});

beforeEach(() => {
  delete globalThis.chrome;
  globalThis.fetch = async () => {
    throw new Error("unexpected fetch");
  };
});

after(async () => {
  globalThis.fetch = orig.fetch;
  globalThis.window = orig.window;
  globalThis.location = orig.location;
  globalThis.document = orig.document;
  globalThis.sessionStorage = orig.sessionStorage;
  globalThis.localStorage = orig.localStorage;
  URL.createObjectURL = orig.createObjectURL;
  URL.revokeObjectURL = orig.revokeObjectURL;
  if (orig.chrome === undefined) delete globalThis.chrome;
  else globalThis.chrome = orig.chrome;
  await vite?.close();
});

function buildHarness(media, resolveItemImpl) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const videoStore = videoStoreMod.useVideoStore(pinia);
  videoStore.setResult(media);
  const selection = selectionMod.useVideoSelection({ videoStore });
  const toasts = [];
  const dl = downloadMod.useMediaDownload({
    videoStore,
    selection,
    showToast: (msg, type) => toasts.push({ msg, type }),
    locale: { value: "zh-CN" },
    resolveItem: resolveItemImpl,
  });
  const helpers = helpersMod.createSnapshotHelpers({
    videoStore,
    selection,
    apiContext: { apiOrigin: "https://snap.dokitool.com" },
    resolveItem: resolveItemImpl,
    getLocale: () => "zh-CN",
  });
  return { videoStore, selection, dl, helpers, toasts };
}

function makePairItem({
  imageUrl,
  motionUrl,
  expiresAt,
  imageId = "img-1",
  motionId = "mot-1",
  motionDeliveryKind = "file",
} = {}) {
  const mkSource = (id, url) => ({
    id,
    url,
    browser_fetch: "allowed",
    ...(expiresAt ? { expires_at: expiresAt } : {}),
  });
  const motionDelivery =
    motionDeliveryKind === "hls"
      ? { kind: "hls", scope: "single", sources: [mkSource("s-mot", motionUrl)] }
      : { kind: "file", sources: [mkSource("s-mot", motionUrl)] };
  return {
    id: "lp-1",
    type: "live_photo",
    title: "LivePhoto Item",
    resolve_url: "/api/resolve?item=lp-1",
    variants: [
      {
        id: "pair-v1",
        metadata: { container: "zip", extension: "zip" },
        delivery: {
          kind: "pair",
          resources: [
            {
              id: imageId,
              role: "image",
              metadata: { container: "jpg", extension: "jpg", mime_type: "image/jpeg" },
              delivery: { kind: "file", sources: [mkSource("s-img", imageUrl)] },
            },
            {
              id: motionId,
              role: "motion",
              metadata: { container: "mp4", extension: "mp4", mime_type: "video/mp4" },
              delivery: motionDelivery,
            },
          ],
        },
      },
    ],
    default: null,
    default_unavailable_reason: "processing_required",
  };
}

function makeSingleHlsItem({ url, expiresAt, scope = "single" } = {}) {
  return {
    id: "hls-1",
    type: "video",
    title: "Single HLS Video",
    resolve_url: "/api/resolve?item=hls-1",
    variants: [
      {
        id: "hls-v1",
        metadata: { container: "mp4", extension: "mp4" },
        delivery: {
          kind: "hls",
          scope,
          sources: [
            {
              id: "h0",
              url,
              browser_fetch: "allowed",
              ...(expiresAt ? { expires_at: expiresAt } : {}),
            },
          ],
        },
      },
    ],
    default: null,
    default_unavailable_reason: "processing_required",
  };
}

function makeSegmentsItem({ urls, expiresAt } = {}) {
  return {
    id: "seg-1",
    type: "video",
    title: "Segments Video",
    resolve_url: "/api/resolve?item=seg-1",
    variants: [
      {
        id: "seg-v1",
        metadata: { container: "mp4", extension: "mp4" },
        delivery: {
          kind: "segments",
          join: "byte_concat",
          join_evidence: "validated_fragment_layout",
          output: { container: "mp4", extension: "mp4" },
          pieces: urls.map((u, idx) => ({
            sources: [
              {
                id: `p${idx}`,
                url: u,
                browser_fetch: "allowed",
                ...(expiresAt ? { expires_at: expiresAt } : {}),
              },
            ],
          })),
        },
      },
    ],
    default: null,
    default_unavailable_reason: "processing_required",
  };
}

function makeFileItem({ id = "file-1", variantId = "v0", url, expiresAt } = {}) {
  return {
    id,
    type: "video",
    title: "File Video",
    resolve_url: `/api/resolve?item=${id}`,
    variants: [
      {
        id: variantId,
        metadata: { container: "mp4", extension: "mp4", mime_type: "video/mp4" },
        delivery: {
          kind: "file",
          sources: [
            {
              id: "s0",
              url,
              browser_fetch: "allowed",
              ...(expiresAt ? { expires_at: expiresAt } : {}),
            },
          ],
        },
      },
    ],
    default: { variant_id: variantId, source_id: "s0" },
  };
}

test("Live Photo pair manual refresh recovers and fetches fresh image + motion URLs", async () => {
  const stale = makePairItem({
    imageUrl: "https://cdn.test/stale.jpg",
    motionUrl: "https://cdn.test/stale.mp4",
  });
  const fresh = makePairItem({
    imageUrl: "https://cdn.test/fresh.jpg",
    motionUrl: "https://cdn.test/fresh.mp4",
  });
  const fetched = [];
  let resolveCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    fetched.push(u);
    if (u.includes("stale")) return new Response("expired", { status: 403 });
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: {
        "Content-Type": u.endsWith(".jpg") ? "image/jpeg" : "video/mp4",
        "Content-Length": "4",
      },
    });
  };
  const media = {
    platform: "xiaohongshu",
    title: "LivePhoto Work",
    refresh_url: "https://www.xiaohongshu.com/explore/abc",
    items: [stale],
  };
  const { videoStore, dl } = buildHarness(media, async () => {
    resolveCalls++;
    return fresh;
  });
  await dl.downloadExternalMedia(media);
  assert.equal(await waitUntil(() => videoStore.downloads[0]?.status === "failed"), true);
  assert.equal(videoStore.downloads[0].refreshAvailable, true);

  await dl.handleRefreshDownload(videoStore.downloads[0].id);
  assert.equal(await waitUntil(() => videoStore.downloads[0]?.status === "completed"), true);
  assert.equal(resolveCalls, 1);
  assert.ok(fetched.includes("https://cdn.test/fresh.jpg"));
  assert.ok(fetched.includes("https://cdn.test/fresh.mp4"));
});

test("Single-rendition HLS manual refresh recovers and fetches fresh manifest + segments", async () => {
  const stale = makeSingleHlsItem({ url: "https://cdn.test/stale.m3u8" });
  const fresh = makeSingleHlsItem({ url: "https://cdn.test/fresh.m3u8" });
  const fetched = [];
  let resolveCalls = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    fetched.push(`${init?.method || "GET"}:${u}`);
    if (u.includes("stale.m3u8")) {
      return new Response("#EXTM3U\n#EXTINF:2,\nstale-seg0.mp4\n#EXT-X-ENDLIST", {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      });
    }
    if (u.includes("stale-seg0.mp4")) return new Response("expired", { status: 403 });
    if (u.includes("fresh.m3u8")) {
      return new Response("#EXTM3U\n#EXTINF:2,\nfresh-seg0.mp4\n#EXT-X-ENDLIST", {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      });
    }
    if (init?.method === "HEAD") {
      return new Response(null, { status: 200, headers: { "Content-Length": "4" } });
    }
    return new Response(new Uint8Array([5, 6, 7, 8]), {
      status: 200,
      headers: { "Content-Type": "video/mp4", "Content-Length": "4" },
    });
  };
  const media = {
    platform: "kuaishou",
    title: "Single HLS Work",
    refresh_url: "https://www.kuaishou.com/short-video/abc",
    items: [stale],
  };
  const { videoStore, dl } = buildHarness(media, async () => {
    resolveCalls++;
    return fresh;
  });
  await dl.downloadExternalMedia(media, { selection: { variant_id: "hls-v1" } });
  assert.equal(await waitUntil(() => videoStore.downloads[0]?.status === "failed"), true);
  assert.equal(videoStore.downloads[0].refreshAvailable, true);

  await dl.handleRefreshDownload(videoStore.downloads[0].id);
  assert.equal(await waitUntil(() => videoStore.downloads[0]?.status === "completed"), true);
  assert.equal(resolveCalls, 1);
  assert.ok(fetched.some((entry) => entry.includes("fresh.m3u8")));
  assert.ok(fetched.some((entry) => entry.includes("fresh-seg0.mp4")));
});

test("Explicit byte_concat segments manual refresh recovers and fetches fresh pieces", async () => {
  const stale = makeSegmentsItem({
    urls: ["https://cdn.test/stale-p0.mp4", "https://cdn.test/stale-p1.mp4"],
  });
  const fresh = makeSegmentsItem({
    urls: ["https://cdn.test/fresh-p0.mp4", "https://cdn.test/fresh-p1.mp4"],
  });
  const fetched = [];
  let resolveCalls = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    fetched.push(`${init?.method || "GET"}:${u}`);
    if (u.includes("stale")) return new Response("expired", { status: 403 });
    if (init?.method === "HEAD") {
      return new Response(null, { status: 200, headers: { "Content-Length": "4" } });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "Content-Type": "video/mp4", "Content-Length": "4" },
    });
  };
  const media = {
    platform: "generic",
    title: "Segments Work",
    refresh_url: "https://example.com/seg-work",
    items: [stale],
  };
  const { videoStore, dl } = buildHarness(media, async () => {
    resolveCalls++;
    return fresh;
  });
  await dl.downloadExternalMedia(media, { selection: { variant_id: "seg-v1" } });
  assert.equal(await waitUntil(() => videoStore.downloads[0]?.status === "failed"), true);
  assert.equal(videoStore.downloads[0].refreshAvailable, true);

  await dl.handleRefreshDownload(videoStore.downloads[0].id);
  assert.equal(await waitUntil(() => videoStore.downloads[0]?.status === "completed"), true);
  assert.equal(resolveCalls, 1);
  assert.ok(fetched.some((entry) => entry.includes("fresh-p0.mp4")));
  assert.ok(fetched.some((entry) => entry.includes("fresh-p1.mp4")));
});

test("Extension-delegated single-rendition HLS auto-refreshes and re-delegates on MEDIA_URL_EXPIRED", async () => {
  const stale = makeSingleHlsItem({
    url: "https://video.twimg.com/ext_tw_video/stale.m3u8",
  });
  const fresh = makeSingleHlsItem({
    url: "https://video.twimg.com/ext_tw_video/fresh.m3u8",
  });
  const enqueuedPayloads = [];
  let resolveCalls = 0;

  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        if (msg?.type === "WEB_EXT_PING") {
          cb({
            ok: true,
            data: {
              version: "0.1.13",
              capabilities: ["direct_download", "dash_mux", "hls_mux", "hls_download"],
            },
          });
          return;
        }
        if (msg?.type === "WEB_EXT_ENQUEUE_MEDIA") {
          enqueuedPayloads.push(msg.payload);
          const taskId = `ext-hls-${enqueuedPayloads.length}`;
          cb({ ok: true, data: { taskId, filename: msg.payload.filename } });
          return;
        }
        if (msg?.type === "WEB_EXT_GET_TASK_STATUS") {
          if (msg.taskId === "ext-hls-1") {
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: "failed",
                error: "媒体源签名链接已过期（HTTP 403）",
                errorCode: "MEDIA_URL_EXPIRED",
                filename: "Ext Single HLS.mp4",
              },
            });
            return;
          }
          cb({
            ok: true,
            data: {
              taskId: msg.taskId,
              status: "completed",
              loaded: 4096,
              total: 4096,
              totalIsExact: true,
              filename: "Ext Single HLS.mp4",
            },
          });
          return;
        }
        cb({ ok: true, data: {} });
      },
    },
  };

  const media = {
    platform: "x",
    title: "Ext Single HLS",
    refresh_url: "https://x.com/user/status/123",
    items: [stale],
  };
  const { videoStore, dl } = buildHarness(media, async () => {
    resolveCalls++;
    return fresh;
  });
  await dl.downloadExternalMedia(media, { selection: { variant_id: "hls-v1" } });
  assert.equal(
    await waitUntil(() => videoStore.downloads[0]?.status === "completed", 5000),
    true,
  );
  assert.equal(resolveCalls, 1);
  assert.equal(enqueuedPayloads.length, 2);
  assert.ok(JSON.stringify(enqueuedPayloads[0]).includes("stale.m3u8"));
  assert.ok(JSON.stringify(enqueuedPayloads[1]).includes("fresh.m3u8"));
});

test("Invariant #1: already-expired (needs_refresh) pair/hls/segments snapshots preserve declared delivery kind", async () => {
  const past = "2000-01-01T00:00:00Z";
  const future = "2099-01-01T00:00:00Z";

  const cases = [
    {
      name: "expired pair",
      stale: makePairItem({
        imageUrl: "https://cdn.test/stale.jpg",
        motionUrl: "https://cdn.test/stale.mp4",
        expiresAt: past,
      }),
      freshSame: makePairItem({
        imageUrl: "https://cdn.test/fresh.jpg",
        motionUrl: "https://cdn.test/fresh.mp4",
        expiresAt: future,
      }),
      freshDrifted: {
        ...makeSingleHlsItem({ url: "https://cdn.test/drifted.m3u8", expiresAt: future }),
        id: "lp-1",
        type: "live_photo",
        variants: [
          {
            id: "pair-v1",
            metadata: { container: "mp4", extension: "mp4" },
            delivery: {
              kind: "hls",
              scope: "single",
              sources: [{ id: "h0", url: "https://cdn.test/drifted.m3u8", expires_at: future }],
            },
          },
        ],
      },
      choice: { variant_id: "pair-v1" },
      expectedKind: "pair",
    },
    {
      name: "expired single hls",
      stale: makeSingleHlsItem({ url: "https://cdn.test/stale.m3u8", expiresAt: past }),
      freshSame: makeSingleHlsItem({ url: "https://cdn.test/fresh.m3u8", expiresAt: future }),
      freshDrifted: {
        ...makeFileItem({ id: "hls-1", variantId: "hls-v1", url: "https://cdn.test/drifted.mp4", expiresAt: future }),
      },
      choice: { variant_id: "hls-v1" },
      expectedKind: "hls",
    },
    {
      name: "expired segments",
      stale: makeSegmentsItem({ urls: ["https://cdn.test/stale-p0.mp4"], expiresAt: past }),
      freshSame: makeSegmentsItem({ urls: ["https://cdn.test/fresh-p0.mp4"], expiresAt: future }),
      freshDrifted: makeFileItem({
        id: "seg-1",
        variantId: "seg-v1",
        url: "https://cdn.test/drifted.mp4",
        expiresAt: future,
      }),
      choice: { variant_id: "seg-v1" },
      expectedKind: "segments",
    },
  ];

  for (const c of cases) {
    // Verify pre-refresh snapshotTarget genuinely returns transient "needs_refresh"
    const media = { platform: "kuaishou", title: c.name, items: [c.stale] };
    const { helpers: hOk } = buildHarness(media, async () => c.freshSame);
    const snap = hOk.snapshotItem(c.stale, c.choice);
    assert.equal(hOk.snapshotTarget(snap, c.stale).kind, "needs_refresh", `${c.name} should start as needs_refresh`);
    assert.equal(hOk.refreshable(snap), true, `${c.name} should remain refreshable`);

    // Explicit refresh=true succeeds when declared kind is preserved
    const okExplicit = await hOk.resolvedTarget(snap, new AbortController().signal, true);
    assert.equal(okExplicit.target.kind, c.expectedKind);

    // Implicit needs_refresh (refresh=false) succeeds when declared kind is preserved
    const okImplicit = await hOk.resolvedTarget(snap, new AbortController().signal, false);
    assert.equal(okImplicit.target.kind, c.expectedKind);

    // Cross-kind drift MUST fail closed for BOTH refresh=true and implicit needs_refresh
    const { helpers: hDrift } = buildHarness(media, async () => c.freshDrifted);
    await assert.rejects(
      hDrift.resolvedTarget(snap, new AbortController().signal, true),
      /刷新响应与原作品不一致/,
      `${c.name} explicit refresh drift must fail closed`,
    );
    await assert.rejects(
      hDrift.resolvedTarget(snap, new AbortController().signal, false),
      /刷新响应与原作品不一致/,
      `${c.name} implicit needs_refresh drift must fail closed`,
    );
  }
});

test("Invariant #2: Live Photo single-resource projection preserves file kind and id+role identity", async () => {
  const past = "2000-01-01T00:00:00Z";
  const future = "2099-01-01T00:00:00Z";
  const stale = makePairItem({
    imageUrl: "https://cdn.test/stale.jpg",
    motionUrl: "https://cdn.test/stale.mp4",
    expiresAt: past,
  });
  const freshOk = makePairItem({
    imageUrl: "https://cdn.test/fresh.jpg",
    motionUrl: "https://cdn.test/fresh.mp4",
    expiresAt: future,
  });
  const freshWrongId = makePairItem({
    imageUrl: "https://cdn.test/fresh.jpg",
    motionUrl: "https://cdn.test/fresh.mp4",
    expiresAt: future,
    motionId: "mot-changed",
  });
  const freshDriftedToHls = makePairItem({
    imageUrl: "https://cdn.test/fresh.jpg",
    motionUrl: "https://cdn.test/fresh.m3u8",
    expiresAt: future,
    motionDeliveryKind: "hls",
  });

  const media = { platform: "xiaohongshu", title: "Live Resource", items: [stale] };
  const makeResourceSnap = (helpers, resourceOverride) => ({
    ...helpers.snapshotItem(stale, { variant_id: "pair-v1" }),
    resource: resourceOverride ?? { id: "mot-1", role: "motion", source_id: "s-mot" },
  });

  // 1. Valid single-resource refresh succeeds and stays projected as "file"
  const { helpers: hOk } = buildHarness(media, async () => freshOk);
  const snap = makeResourceSnap(hOk);
  assert.equal(hOk.snapshotTarget(snap, stale).kind, "needs_refresh");
  assert.equal(hOk.refreshable(snap), true);
  const res = await hOk.resolvedTarget(snap, new AbortController().signal, true);
  assert.equal(res.target.kind, "file");
  assert.equal(res.target.url, "https://cdn.test/fresh.mp4");

  // 2. Mismatched resource id on frozen snapshot is NOT refreshable (strict id && role)
  const mismatchedSnap = makeResourceSnap(hOk, { id: "mot-wrong", role: "motion", source_id: "s-mot" });
  assert.equal(hOk.refreshable(mismatchedSnap), false);

  // 3. Refreshed resource with changed id fails closed
  const { helpers: hWrongId } = buildHarness(media, async () => freshWrongId);
  await assert.rejects(
    hWrongId.resolvedTarget(snap, new AbortController().signal, true),
    /实况/,
  );

  // 4. Refreshed resource drifting from file -> hls fails closed with err_refresh_not_complete_file
  const { helpers: hDrift } = buildHarness(media, async () => freshDriftedToHls);
  await assert.rejects(
    hDrift.resolvedTarget(snap, new AbortController().signal, true),
    /原版本不再是完整文件/,
  );
});

test("Invariant #3: file->hls/pair/segments and single-hls->adaptive-hls drift fail closed", async () => {
  const origFile = makeFileItem({ url: "https://cdn.test/stale.mp4" });
  const media = { platform: "douyin", title: "Drift Matrix", items: [origFile] };

  const fileToHls = {
    ...origFile,
    variants: [
      {
        id: "v0",
        metadata: { container: "mp4", extension: "mp4" },
        delivery: {
          kind: "hls",
          scope: "single",
          sources: [{ id: "s0", url: "https://cdn.test/mutated.m3u8" }],
        },
      },
    ],
    default: null,
    default_unavailable_reason: "processing_required",
  };
  const { helpers: h1 } = buildHarness(media, async () => fileToHls);
  const snapFile = h1.snapshotItem(origFile, { variant_id: "v0", source_id: "s0" });
  await assert.rejects(
    h1.resolvedTarget(snapFile, new AbortController().signal, true),
    /原版本不再是完整文件/,
  );

  // Single HLS drifting into adaptive HLS must fail closed (unsupported)
  const origSingleHls = makeSingleHlsItem({ url: "https://cdn.test/stale.m3u8" });
  const driftedAdaptiveHls = makeSingleHlsItem({
    url: "https://cdn.test/adaptive.m3u8",
    scope: "adaptive",
  });
  const { helpers: h2 } = buildHarness(
    { platform: "kuaishou", title: "HLS Scope Drift", items: [origSingleHls] },
    async () => driftedAdaptiveHls,
  );
  const snapHls = h2.snapshotItem(origSingleHls, { variant_id: "hls-v1" });
  await assert.rejects(
    h2.resolvedTarget(snapHls, new AbortController().signal, true),
    /不支持/,
  );
});
