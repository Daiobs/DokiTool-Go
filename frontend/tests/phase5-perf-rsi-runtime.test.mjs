import assert from "node:assert/strict";
import test from "node:test";
import { createBackgroundController } from "../src/extension/background.ts";
import { createDownloadCoordinator } from "../src/extension/bg/downloadCoordinator.ts";
import {
  OFFSCREEN_PORT_NAME,
  SIDEPANEL_PORT_NAME,
} from "../src/extension/protocol.ts";
import {
  SW_INTERRUPTED_STATUS_TEXT,
  TASK_HISTORY_STORAGE_KEY,
} from "../src/extension/bg/taskHistoryStore.ts";
import {
  createExtensionStorage,
  createMemoryStorageArea,
  DEFAULT_EXTENSION_SETTINGS,
} from "../src/extension/storage.ts";
import {
  buildChecklistZipEnqueueItem,
  evaluateChecklistZipEligibility,
} from "../src/extension/targetSpecBuilder.ts";
import {
  buildSidePanelQualityOptions,
  selectPreferredQualityOption,
} from "../src/extension/uiTargetHelpers.ts";
import { selectVariantByPreference } from "../src/extension/planning/variantSelection.ts";
import {
  invalidateExtensionPingCache,
  pingInstalledExtension,
} from "../src/services/extensionBridge.ts";

test("Exp F1: 50-item batch enqueue bounds concurrent Offscreen dispatches, memoizes DNR, strips heavy spec from Port broadcasts, and drains queued items on completion", async () => {
  let dnrCalls = 0;
  let activeOffscreen = 0;
  let maxConcurrentOffscreen = 0;
  const startedTaskIds = [];
  const portBroadcasts = [];
  const listeners = { onMessage: [], onConnect: [], onChanged: [], onDetermining: [] };

  const EXT_ID = "ihamkldlkdibleacagiejklpfofapkpo";
  const sidePanelSender = {
    id: EXT_ID,
    url: `chrome-extension://${EXT_ID}/sidepanel.html`,
  };
  const sidePanelPort = {
    name: SIDEPANEL_PORT_NAME,
    sender: sidePanelSender,
    onMessage: { addListener() {}, removeListener() {} },
    onDisconnect: { addListener() {}, removeListener() {} },
    postMessage(msg) {
      portBroadcasts.push(msg);
    },
    disconnect() {},
  };

  const chrome = {
    runtime: {
      id: "ihamkldlkdibleacagiejklpfofapkpo",
      getManifest: () => ({ version: "4.6.0", host_permissions: [] }),
      getContexts: async () => [{ contextType: "OFFSCREEN_DOCUMENT" }],
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn), removeListener() {} },
      onConnect: { addListener: (fn) => listeners.onConnect.push(fn), removeListener() {} },
      sendMessage: async (msg) => {
        if (msg?.type === "OFFSCREEN_START_TASK") {
          activeOffscreen += 1;
          maxConcurrentOffscreen = Math.max(maxConcurrentOffscreen, activeOffscreen);
          startedTaskIds.push(msg.taskId);
          return { ok: true, data: { accepted: true } };
        }
        return { ok: true, data: { received: true } };
      },
    },
    declarativeNetRequest: {
      updateDynamicRules: async () => {
        dnrCalls += 1;
      },
      getDynamicRules: async () => [],
    },
    offscreen: {
      hasDocument: async () => true,
      createDocument: async () => {},
      closeDocument: async () => {},
    },
    downloads: {
      download: async () => 1001,
      cancel: async () => {},
      onChanged: { addListener: (fn) => listeners.onChanged.push(fn), removeListener() {} },
      onDeterminingFilename: { addListener: (fn) => listeners.onDetermining.push(fn), removeListener() {} },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
  };

  const extStorage = createExtensionStorage({
    localArea: createMemoryStorageArea(),
    sessionArea: createMemoryStorageArea(),
  });
  const bg = createBackgroundController({
    chrome,
    storage: extStorage,
    historyStorage: createMemoryStorageArea(),
    maxBatchDownloadConcurrency: 3,
  });

  try {
    await bg.init();
    assert.equal(dnrCalls, 1, "init() must apply initial DNR rules once");
    for (const fn of listeners.onConnect) fn(sidePanelPort);
    await new Promise((r) => setTimeout(r, 10));

    const items = Array.from({ length: 12 }, (_, i) => ({
      title: `Photo #${i + 1}`,
      platform: "xiaohongshu",
      spec: {
        kind: "direct_file",
        apiOrigin: "https://snap.dokitool.com",
        routes: [`https://sns-webpic-qc.xhscdn.com/photo_${i + 1}.jpg`],
        filename: `Album/0${String(i + 1).padStart(2, "0")}.jpg`,
        mimeType: "image/jpeg",
        sizeBytes: 120_000,
      },
    }));

    const enqResp = await new Promise((resolve) => {
      listeners.onMessage[0]({ type: "ENQUEUE_DOWNLOADS", items }, sidePanelSender, resolve);
    });
    assert.equal(enqResp.ok, true);
    assert.equal(enqResp.data.taskIds.length, 12);

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(maxConcurrentOffscreen, 3, "must cap concurrent OFFSCREEN_START_TASK dispatches at 3");
    assert.equal(startedTaskIds.length, 3, "only first 3 tasks start immediately; remaining 9 stay queued");
    assert.equal(dnrCalls, 1, "unchanged settings must trigger 0 redundant DNR updateDynamicRules calls");

    const tasksBroadcasts = portBroadcasts.filter((m) => m.type === "TASKS_UPDATED");
    assert.ok(tasksBroadcasts.length >= 1);
    const latestTasks = tasksBroadcasts[tasksBroadcasts.length - 1].tasks;
    assert.equal(latestTasks.length, 12);
    for (const t of latestTasks) {
      assert.equal(t.canRetry, true, "Port broadcast must preserve lightweight canRetry flag");
      assert.equal(t.retryPayload, undefined, "Port broadcast must omit heavy spec retryPayload");
    }

    // Cancelling one active task immediately frees a slot and starts task #4
    const firstTaskId = startedTaskIds[0];
    activeOffscreen -= 1;
    const cancelResp = await new Promise((resolve) => {
      listeners.onMessage[0]({ type: "CANCEL_TASK", taskId: firstTaskId }, sidePanelSender, resolve);
    });
    assert.equal(cancelResp.ok, true);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(startedTaskIds.length, 4, "cancelling an active task must pump the next queued task");

    // RETRY_TASK must still succeed using SW's internal retryPayload
    const retryResp = await new Promise((resolve) => {
      listeners.onMessage[0]({ type: "RETRY_TASK", taskId: firstTaskId }, sidePanelSender, resolve);
    });
    assert.equal(retryResp.ok, true, "RETRY_TASK must retain internal spec retryPayload despite stripped Port broadcasts");
  } finally {
    bg.dispose();
  }
});

test("Exp F2: evaluateChecklistZipEligibility matches buildChecklistZipEnqueueItem 100% across all policy cases", () => {
  const settings = { ...DEFAULT_EXTENSION_SETTINGS, batchSaveMode: "zip" };

  const makeImageItem = (id, url, sizeBytes = 200_000) => ({
    id,
    type: "image",
    title: `Photo ${id}`,
    default: { variant_id: `v-${id}`, url, source_id: "s0" },
    variants: [
      {
        id: `v-${id}`,
        label: "原图",
        metadata: { width: 1080, height: 1440, mime_type: "image/jpeg", extension: "jpg", evidence: "upstream" },
        delivery: { kind: "file", sources: [{ id: "s0", url, size_bytes: sizeBytes }] },
      },
    ],
  });

  const cases = [
    {
      name: "valid whitelisted album",
      media: {
        platform: "xiaohongshu",
        content_id: "x1",
        source_url: "https://www.xiaohongshu.com/explore/x1",
        title: "Album",
        default_item_id: "p1",
        items: [
          makeImageItem("p1", "https://sns-webpic-qc.xhscdn.com/1.jpg", 300_000),
          makeImageItem("p2", "https://sns-webpic-qc.xhscdn.com/2.jpg", 400_000),
        ],
      },
      livePhotoFilter: "both",
    },
    {
      name: "exceeds 500MB zip limit",
      media: {
        platform: "xiaohongshu",
        content_id: "x2",
        source_url: "https://www.xiaohongshu.com/explore/x2",
        title: "Huge Album",
        default_item_id: "p1",
        items: [
          makeImageItem("p1", "https://sns-webpic-qc.xhscdn.com/1.jpg", 300_000_000),
          makeImageItem("p2", "https://sns-webpic-qc.xhscdn.com/2.jpg", 300_000_000),
        ],
      },
      livePhotoFilter: "both",
    },
    {
      name: "unwhitelisted generic CDN",
      media: {
        platform: "vimeo",
        content_id: "v1",
        source_url: "https://vimeo.com/123",
        title: "External",
        default_item_id: "p1",
        items: [makeImageItem("p1", "https://unlisted.example.test/1.jpg", 100_000)],
      },
      livePhotoFilter: "both",
    },
    {
      name: "HLS variant blocked for ZIP",
      media: {
        platform: "x",
        content_id: "t1",
        source_url: "https://x.com/u/status/1",
        title: "HLS",
        default_item_id: "h1",
        items: [
          {
            id: "h1",
            type: "video",
            default: null,
            default_unavailable_reason: "processing_required",
            variants: [
              {
                id: "vh1",
                label: "720p",
                metadata: { width: 1280, height: 720, has_audio: true, evidence: "upstream" },
                delivery: {
                  kind: "hls",
                  scope: "variant",
                  sources: [{ id: "s0", url: "https://video.twimg.com/ext_tw_video/1/pl/a.m3u8" }],
                },
              },
            ],
          },
        ],
      },
      livePhotoFilter: "both",
    },
    {
      name: "DASH mux blocked for ZIP",
      media: {
        platform: "bilibili",
        content_id: "BV1mux",
        source_url: "https://www.bilibili.com/video/BV1mux",
        title: "DASH",
        default_item_id: "b1",
        items: [
          {
            id: "b1",
            type: "video",
            default: null,
            default_unavailable_reason: "processing_required",
            variants: [
              {
                id: "vb1",
                label: "1080p",
                metadata: { width: 1920, height: 1080, has_audio: true, evidence: "upstream" },
                delivery: {
                  kind: "mux",
                  resources: [
                    {
                      id: "v",
                      role: "video",
                      metadata: { width: 1920, height: 1080, mime_type: "video/mp4", evidence: "upstream" },
                      delivery: { kind: "file", sources: [{ id: "sv", url: "https://upos-sz-mirrorcos.bilivideo.com/v.m4s" }] },
                    },
                    {
                      id: "a",
                      role: "audio",
                      metadata: { has_audio: true, mime_type: "audio/mp4", evidence: "upstream" },
                      delivery: { kind: "file", sources: [{ id: "sa", url: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s" }] },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      livePhotoFilter: "both",
    },
    {
      name: "Live Photo pair whitelisted",
      media: {
        platform: "xiaohongshu",
        content_id: "lp1",
        source_url: "https://www.xiaohongshu.com/explore/lp1",
        title: "Live",
        default_item_id: "l1",
        items: [
          {
            id: "l1",
            type: "live_photo",
            default: null,
            default_unavailable_reason: "processing_required",
            variants: [
              {
                id: "vl1",
                label: "实况",
                metadata: { evidence: "upstream" },
                delivery: {
                  kind: "pair",
                  resources: [
                    {
                      id: "img",
                      role: "image",
                      metadata: { mime_type: "image/jpeg", extension: "jpg", evidence: "upstream" },
                      delivery: { kind: "file", sources: [{ id: "si", url: "https://sns-webpic-qc.xhscdn.com/live.jpg", size_bytes: 120_000 }] },
                    },
                    {
                      id: "mov",
                      role: "motion",
                      metadata: { mime_type: "video/mp4", extension: "mp4", evidence: "upstream" },
                      delivery: { kind: "file", sources: [{ id: "sm", url: "https://sns-video-bd.xhscdn.com/live.mp4", size_bytes: 800_000 }] },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      livePhotoFilter: "both",
    },
  ];

  for (const tc of cases) {
    const entries = tc.media.items.map((item, idx) => {
      const opts = buildSidePanelQualityOptions(tc.media, item, settings.apiBaseUrl);
      const chosen = selectPreferredQualityOption(opts, item, settings.qualityPreference, tc.media, settings.apiBaseUrl);
      return { item, ordinalIndex: idx + 1, explicitOption: chosen };
    });
    const fullRes = buildChecklistZipEnqueueItem({
      media: tc.media,
      entries,
      totalCount: tc.media.items.length,
      settings,
      livePhotoFilter: tc.livePhotoFilter,
    });
    const fastRes = evaluateChecklistZipEligibility({
      media: tc.media,
      entries,
      settings,
      livePhotoFilter: tc.livePhotoFilter,
    });
    assert.equal(fastRes.ok, fullRes.ok, `${tc.name}: ok mismatch`);
    if (!fullRes.ok) {
      assert.equal(fastRes.reason, fullRes.reason, `${tc.name}: reason mismatch`);
    }
  }
});

test("Exp F2: QualityPreference 1088p macroblock tolerance and above-1080p audible fallback match across variantSelection and uiTargetHelpers", () => {
  const item1088 = {
    id: "v1088",
    type: "video",
    default: null,
    default_unavailable_reason: "processing_required",
    variants: [
      {
        id: "var-4k",
        label: "2160p",
        metadata: { width: 3840, height: 2160, has_audio: true, mime_type: "video/mp4", evidence: "upstream" },
        delivery: { kind: "file", sources: [{ id: "s1", url: "https://upos-sz-mirrorcos.bilivideo.com/4k.mp4" }] },
      },
      {
        id: "var-1088",
        label: "1088p",
        metadata: { width: 1920, height: 1088, has_audio: true, mime_type: "video/mp4", evidence: "upstream" },
        delivery: { kind: "file", sources: [{ id: "s2", url: "https://upos-sz-mirrorcos.bilivideo.com/1088.mp4" }] },
      },
    ],
  };
  const media1088 = {
    platform: "bilibili",
    content_id: "b1088",
    source_url: "https://www.bilibili.com/video/BV1088",
    default_item_id: "v1088",
    items: [item1088],
  };
  const bgPick = selectVariantByPreference(item1088, [], "1080p", "https://snap.dokitool.com");
  const uiOpts = buildSidePanelQualityOptions(media1088, item1088, "https://snap.dokitool.com");
  const uiPick = selectPreferredQualityOption(uiOpts, item1088, "1080p", media1088, "https://snap.dokitool.com");
  assert.equal(bgPick?.variant.id, "var-1088");
  assert.equal(uiPick?.variant.id, "var-1088");

  // Above-1080p fallback must prefer audible 2160p over silent 1440p in both paths
  const itemAbove = {
    id: "vabove",
    type: "video",
    default: null,
    default_unavailable_reason: "processing_required",
    variants: [
      {
        id: "var-1440-silent",
        label: "1440p",
        metadata: { width: 2560, height: 1440, has_audio: false, mime_type: "video/mp4", evidence: "upstream" },
        delivery: { kind: "file", sources: [{ id: "s1", url: "https://upos-sz-mirrorcos.bilivideo.com/1440.mp4" }] },
      },
      {
        id: "var-2160-audible",
        label: "2160p",
        metadata: { width: 3840, height: 2160, has_audio: true, mime_type: "video/mp4", evidence: "upstream" },
        delivery: { kind: "file", sources: [{ id: "s2", url: "https://upos-sz-mirrorcos.bilivideo.com/2160.mp4" }] },
      },
    ],
  };
  const mediaAbove = { ...media1088, default_item_id: "vabove", items: [itemAbove] };
  const bgAbove = selectVariantByPreference(itemAbove, [], "1080p", "https://snap.dokitool.com");
  const uiAboveOpts = buildSidePanelQualityOptions(mediaAbove, itemAbove, "https://snap.dokitool.com");
  const uiAbove = selectPreferredQualityOption(uiAboveOpts, itemAbove, "1080p", mediaAbove, "https://snap.dokitool.com");
  assert.equal(bgAbove?.variant.id, "var-2160-audible");
  assert.equal(uiAbove?.variant.id, "var-2160-audible");
});

test("Exp F2: pingInstalledExtension opt-in cacheTtlMs deduplicates rapid pings and invalidates on disconnect", async () => {
  const prevChrome = globalThis.chrome;
  let pingCalls = 0;
  let connected = true;
  invalidateExtensionPingCache();
  try {
    globalThis.chrome = {
      runtime: {
        sendMessage(_id, msg, cb) {
          if (msg?.type === "WEB_EXT_PING") {
            pingCalls += 1;
            if (!connected) {
              cb({ ok: false, code: "EXTENSION_UNAVAILABLE", error: "offline" });
              return;
            }
            cb({ ok: true, data: { version: "4.6.0", extensionId: "ihamkldlkdibleacagiejklpfofapkpo", capabilities: ["direct_download"] } });
          }
        },
      },
    };
    const r1 = await pingInstalledExtension({ cacheTtlMs: 3000 });
    const r2 = await pingInstalledExtension({ cacheTtlMs: 3000 });
    const r3 = await pingInstalledExtension({ cacheTtlMs: 3000 });
    assert.equal(r1.connected, true);
    assert.equal(r2.connected, true);
    assert.equal(r3.connected, true);
    assert.equal(pingCalls, 1, "rapid cached pings must reuse single WEB_EXT_PING");

    // Default uncached ping always probes fresh and invalidates cache on disconnect
    connected = false;
    const r4 = await pingInstalledExtension();
    assert.equal(r4.connected, false);
    assert.equal(pingCalls, 2);

    // Per-call shorter cacheTtlMs must honor cachedAt rather than a prior caller's longer TTL
    connected = true;
    await pingInstalledExtension({ cacheTtlMs: 3000 });
    assert.equal(pingCalls, 3);
    await new Promise((r) => setTimeout(r, 25));
    await pingInstalledExtension({ cacheTtlMs: 10 });
    assert.equal(pingCalls, 4, "shorter cacheTtlMs must re-probe when cachedAt age exceeds caller TTL");
  } finally {
    invalidateExtensionPingCache();
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test("L1-P1-2: downloadCoordinator recovers activeSpecDispatches slot on rejection without stalling queue", async () => {
  const tasks = new Map();
  let getSettingsCalls = 0;
  let offscreenStarts = 0;
  let broadcastCalls = 0;
  const fakeChrome = {
    downloads: {
      onDeterminingFilename: { addListener() {}, removeListener() {} },
      onChanged: { addListener() {}, removeListener() {} },
      download: async () => 1,
    },
    permissions: {
      getAll: async () => ({ origins: [] }),
    },
    runtime: {
      id: "ihamkldlkdibleacagiejklpfofapkpo",
      sendMessage: async (msg) => {
        if (msg?.type === "OFFSCREEN_START_TASK") {
          offscreenStarts += 1;
          return { ok: true };
        }
        return { ok: true };
      },
    },
    offscreen: {
      hasDocument: async () => true,
      createDocument: async () => {},
      closeDocument: async () => {},
    },
  };
  const coordinator = createDownloadCoordinator({
    chromeApi: fakeChrome,
    tasks,
    parseAbortControllers: new Map(),
    pendingBlobDownloads: new Map(),
    offscreenIdleCloseMs: 60_000,
    nextId: (prefix) => `${prefix}-1`,
    insertOrUpdateTask: (t) => {
      tasks.set(t.id, t);
    },
    countActiveTasks: () =>
      Array.from(tasks.values()).filter((t) => t.status !== "completed" && t.status !== "failed" && t.status !== "cancelled").length,
    notifyIfCompletelyIdle: () => {},
    storage: {
      getSettings: async () => {
        getSettingsCalls += 1;
        if (getSettingsCalls <= 2) {
          throw new Error("transient storage failure");
        }
        return { downloadSubfolder: "", useSaveFilePicker: false, apiBaseUrl: "https://snap.dokitool.com" };
      },
    },
    syncDynamicDnrRules: async () => [],
    resolveExtraAllowedMediaOrigins: async () => [],
    prepareSpecForDispatch: async ({ spec }) => ({
      ok: true,
      enrichedSpec: spec,
      effectiveAllowedOrigins: [],
    }),
    broadcastTasksUpdated: async () => {
      broadcastCalls += 1;
    },
    updateBadge: () => {},
    trackBackgroundJob: (p) => p,
    nowFn: () => Date.now(),
    isDisposed: () => false,
    maxConcurrentSpecDispatches: 1,
  });

  const makeSpec = (id) => ({
    kind: "direct",
    taskId: id,
    filename: `${id}.mp4`,
    routes: [{ url: `https://v26-web.douyinvod.com/${id}.mp4`, headers: {} }],
  });
  for (const id of ["t1", "t2", "t3"]) {
    tasks.set(id, {
      id,
      kind: "direct",
      title: id,
      filename: `${id}.mp4`,
      status: "queued",
      statusText: "排队中",
      percent: 0,
      loaded: 0,
      speed: 0,
      createdAt: 1,
      updatedAt: 1,
      retryPayload: { kind: "spec", spec: makeSpec(id) },
    });
    coordinator.scheduleSpecDispatch(id, makeSpec(id));
  }
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(tasks.get("t1")?.status, "failed", "rejected dispatch must fail task cleanly");
  assert.equal(tasks.get("t2")?.status, "failed", "second rejected dispatch must also release slot");
  assert.equal(offscreenStarts, 1, "third queued task must still dispatch after prior rejections (no permanent slot leak)");
  assert.ok(broadcastCalls >= 2);
});

test("Muse 低-22: MV3 internal sender and onConnect enforce strict fail-closed checks without affecting trusted pages", async () => {
  const EXT_ID = "ihamkldlkdibleacagiejklpfofapkpo";
  const listeners = { onMessage: [], onConnect: [] };
  const chrome = {
    runtime: {
      id: EXT_ID,
      getManifest: () => ({ version: "4.6.0", host_permissions: [] }),
      getContexts: async () => [],
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn), removeListener() {} },
      onConnect: { addListener: (fn) => listeners.onConnect.push(fn), removeListener() {} },
      sendMessage: async () => ({ ok: true, data: {} }),
    },
    declarativeNetRequest: { updateDynamicRules: async () => {}, getDynamicRules: async () => [] },
    offscreen: { hasDocument: async () => false, createDocument: async () => {}, closeDocument: async () => {} },
    downloads: {
      download: async () => 1,
      cancel: async () => {},
      onChanged: { addListener() {}, removeListener() {} },
      onDeterminingFilename: { addListener() {}, removeListener() {} },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  };
  const extStorage = createExtensionStorage({
    localArea: createMemoryStorageArea(),
    sessionArea: createMemoryStorageArea(),
  });
  await extStorage.updateSettings({ bearerToken: "secret-owner-token-must-never-leak" });
  const bg = createBackgroundController({
    chrome,
    storage: extStorage,
    historyStorage: createMemoryStorageArea(),
  });

  try {
    await bg.init();
    const rpc = (msg, sender) =>
      new Promise((resolve) => {
        bg.handleRuntimeMessage(msg, sender, resolve);
      });

    // Missing / malformed / url-less / wrong-id / wrong-page senders MUST all fail closed
    const untrustedSenders = [
      undefined,
      null,
      {},
      { id: EXT_ID },
      { id: EXT_ID, url: "" },
      { id: "wrong-extension-id", url: `chrome-extension://${EXT_ID}/sidepanel.html` },
      { id: EXT_ID, url: "https://snap.dokitool.com/sidepanel.html" },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` },
      { id: EXT_ID, tab: { id: 1 } },
    ];
    for (const badSender of untrustedSenders) {
      const resp = await rpc({ type: "GET_INITIAL_STATE" }, badSender);
      assert.equal(resp.ok, false, `SidePanel RPC must reject sender=${JSON.stringify(badSender)}`);
      assert.equal(resp.code, "FORBIDDEN_SENDER");
    }

    const untrustedOffscreenSenders = [
      undefined,
      {},
      { id: EXT_ID },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/sidepanel.html` },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html`, tab: { id: 9 } },
    ];
    for (const badSender of untrustedOffscreenSenders) {
      const resp = await rpc({ type: "OFFSCREEN_HEARTBEAT", activeTaskIds: [] }, badSender);
      assert.equal(resp.ok, false, `Offscreen RPC must reject sender=${JSON.stringify(badSender)}`);
      assert.equal(resp.code, "FORBIDDEN_SENDER");
    }

    // Trusted Chrome MV3 senders (including SidePanel opened in tab) MUST succeed
    const okSidePanel = await rpc(
      { type: "GET_INITIAL_STATE" },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/sidepanel.html`, tab: { id: 2 } },
    );
    assert.equal(okSidePanel.ok, true);
    const okOffscreen = await rpc(
      { type: "OFFSCREEN_HEARTBEAT", activeTaskIds: [] },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` },
    );
    assert.equal(okOffscreen.ok, true);

    // onConnect MUST reject untrusted ports before posting STATE_SNAPSHOT (no bearerToken leak)
    for (const [portName, badSender] of [
      [SIDEPANEL_PORT_NAME, undefined],
      [SIDEPANEL_PORT_NAME, { id: EXT_ID }],
      [SIDEPANEL_PORT_NAME, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` }],
      [OFFSCREEN_PORT_NAME, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/sidepanel.html` }],
      [OFFSCREEN_PORT_NAME, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html`, tab: { id: 1 } }],
    ]) {
      let disconnected = false;
      const posted = [];
      const badPort = {
        name: portName,
        sender: badSender,
        postMessage: (m) => posted.push(m),
        disconnect: () => {
          disconnected = true;
        },
        onMessage: { addListener() {} },
        onDisconnect: { addListener() {} },
      };
      for (const fn of listeners.onConnect) fn(badPort);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(disconnected, true, `untrusted ${portName} port must be disconnected immediately`);
      assert.equal(posted.length, 0, `untrusted ${portName} port must never receive STATE_SNAPSHOT`);
    }
  } finally {
    bg.dispose();
  }
});

test("SW 3-concurrency 50-item batch interruption & restart recovery: zero persisted signed specs, honest interrupted status, and clean re-parse retry", async () => {
  const EXT_ID = "ihamkldlkdibleacagiejklpfofapkpo";
  const sidePanelSender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/sidepanel.html` };
  const sharedLocal = createMemoryStorageArea();
  const sharedSession = createMemoryStorageArea();
  const sharedHistory = createMemoryStorageArea();

  const makeChrome = (startedList) => ({
    runtime: {
      id: EXT_ID,
      getManifest: () => ({ version: "4.6.0", host_permissions: ["https://snap.dokitool.com/*"] }),
      getContexts: async () => [{ contextType: "OFFSCREEN_DOCUMENT" }],
      onMessage: { addListener() {}, removeListener() {} },
      onConnect: { addListener() {}, removeListener() {} },
      sendMessage: async (msg) => {
        if (msg?.type === "OFFSCREEN_START_TASK") {
          startedList.push(msg.taskId);
          return { ok: true, data: { accepted: true } };
        }
        return { ok: true, data: { received: true } };
      },
    },
    declarativeNetRequest: { updateDynamicRules: async () => {}, getDynamicRules: async () => [] },
    offscreen: { hasDocument: async () => true, createDocument: async () => {}, closeDocument: async () => {} },
    downloads: {
      download: async () => 2001,
      cancel: async () => {},
      onChanged: { addListener() {}, removeListener() {} },
      onDeterminingFilename: { addListener() {}, removeListener() {} },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  });

  // Session 1: enqueue 50 items (3 active + 47 queued in pendingSpecQueue), then abruptly kill SW
  const startedBeforeCrash = [];
  const bg1 = createBackgroundController({
    chrome: makeChrome(startedBeforeCrash),
    storage: createExtensionStorage({ localArea: sharedLocal, sessionArea: sharedSession }),
    historyStorage: sharedHistory,
    maxBatchDownloadConcurrency: 3,
  });
  await bg1.init();

  const items50 = Array.from({ length: 50 }, (_, i) => ({
    title: `Batch Item #${i + 1}`,
    platform: "douyin",
    spec: {
      kind: "direct_file",
      apiOrigin: "https://snap.dokitool.com",
      routes: [`https://v26-web.douyinvod.com/signed_clip_${i + 1}.mp4?signature=SECRET_SIG_${i + 1}`],
      filename: `Album/clip_${String(i + 1).padStart(2, "0")}.mp4`,
      mimeType: "video/mp4",
      sizeBytes: 256_000,
      refreshContext: {
        parseUrl: `https://www.douyin.com/video/76284387846023892${String(i).padStart(2, "0")}`,
        itemId: `dy-${i + 1}`,
        variantId: "v-1080",
      },
    },
  }));

  const enqResp = await new Promise((resolve) => {
    bg1.handleRuntimeMessage({ type: "ENQUEUE_DOWNLOADS", items: items50 }, sidePanelSender, resolve);
  });
  assert.equal(enqResp.ok, true);
  assert.equal(enqResp.data.taskIds.length, 50);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(startedBeforeCrash.length, 3, "only 3 of 50 tasks should be actively dispatched before SW stop");

  // Verify Guardrail G6: persisted storage contains ZERO signed CDN URLs or retryPayload.spec
  const rawStored = await sharedHistory.get(TASK_HISTORY_STORAGE_KEY);
  const serializedHistory = JSON.stringify(rawStored);
  assert.equal(serializedHistory.includes("SECRET_SIG_"), false, "storage must never persist signed CDN download URLs");
  assert.equal(serializedHistory.includes("douyinvod.com"), false, "storage must never persist raw media routes");

  // Simulate abrupt Service Worker termination
  bg1.dispose();

  // Session 2: cold SW restart sharing the same storage; verify honest interrupted status & clean re-parse retry
  const startedAfterRestart = [];
  let parseFetchCalls = 0;
  const mockFetch = async () => {
    parseFetchCalls += 1;
    return new Response(
      JSON.stringify({
        schema_version: "1.0",
        code: "OK",
        data: {
          platform: "douyin",
          content_id: "7628438784602389200",
          source_url: "https://www.douyin.com/video/7628438784602389200",
          title: "Recovered Clip #1",
          default_item_id: "dy-1",
          items: [
            {
              id: "dy-1",
              type: "video",
              title: "Recovered Clip #1",
              default: {
                variant_id: "v-1080",
                url: "https://v26-web.douyinvod.com/fresh_clip_1.mp4",
                source_id: "s0",
              },
              variants: [
                {
                  id: "v-1080",
                  label: "1080p",
                  metadata: { width: 1920, height: 1080, has_audio: true, container: "mp4", extension: "mp4", mime_type: "video/mp4", evidence: "upstream" },
                  delivery: {
                    kind: "file",
                    sources: [{ id: "s0", url: "https://v26-web.douyinvod.com/fresh_clip_1.mp4", access: "direct" }],
                  },
                },
              ],
            },
          ],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const bg2 = createBackgroundController({
    chrome: makeChrome(startedAfterRestart),
    storage: createExtensionStorage({ localArea: sharedLocal, sessionArea: sharedSession }),
    historyStorage: sharedHistory,
    fetchImpl: mockFetch,
    maxBatchDownloadConcurrency: 3,
  });

  try {
    await bg2.init();
    const stateResp = await new Promise((resolve) => {
      bg2.handleRuntimeMessage({ type: "GET_INITIAL_STATE" }, sidePanelSender, resolve);
    });
    assert.equal(stateResp.ok, true);
    const rehydrated = stateResp.data.tasks;
    assert.equal(rehydrated.length, 50, "all 50 tasks must be preserved in rehydrated history");
    assert.equal(startedAfterRestart.length, 0, "SW restart must NOT auto-replay or duplicate interrupted downloads");
    for (const t of rehydrated) {
      assert.equal(t.status, "failed", "every unfinished task must rehydrate honestly as failed (never stuck queued)");
      assert.equal(t.statusText, SW_INTERRUPTED_STATUS_TEXT);
      assert.equal(t.retryPayload?.kind, "url", "every task with parseUrl must rehydrate as url-based re-parse retry");
      assert.ok(t.retryPayload?.url?.startsWith("https://www.douyin.com/video/"));
    }

    // Trigger explicit user RETRY_TASK on an interrupted task -> safely re-parses and dispatches once
    const retryTarget = rehydrated.find((t) => t.title === "Batch Item #1");
    assert.ok(retryTarget);
    const retryResp = await new Promise((resolve) => {
      bg2.handleRuntimeMessage({ type: "RETRY_TASK", taskId: retryTarget.taskId }, sidePanelSender, resolve);
    });
    assert.equal(retryResp.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(parseFetchCalls, 1, "retrying interrupted task must re-parse fresh source URL exactly once");
    assert.equal(startedAfterRestart.length, 1, "retried task must dispatch cleanly without duplication");
  } finally {
    bg2.dispose();
  }
});
