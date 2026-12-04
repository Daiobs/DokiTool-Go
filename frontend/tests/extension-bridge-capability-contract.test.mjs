import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import {
  BRIDGED_WEB_ENQUEUE_KINDS,
  KNOWN_EXTENSION_CAPABILITIES,
  OFFSCREEN_DOWNLOAD_KINDS,
  OFFSCREEN_KIND_BRIDGE_MATRIX,
  WEB_ENQUEUE_KIND_TO_CAPABILITY,
  deriveAdvertisedBridgeCapabilities,
} from "../src/core/extensionBridgeContract.ts";
import {
  formatPreActionNoticeMessage,
  resolveExecutionPlan,
} from "../src/core/media/executionPlanner.ts";
import { shouldAutoUpgradeDefaultVariant } from "../src/core/media/variantDefaultUpgrade.ts";
import { resolveWhitelistedExtensionHlsRoutes } from "../src/core/media/muxSpec.ts";
import {
  DOKITOOL_EXTENSION_ID,
  WEB_BRIDGE_CAPABILITIES,
  WEB_EXT_EXPOSED_ERROR_CODES,
} from "../src/extension/protocol.ts";
import { createWebExternalBridge } from "../src/extension/bg/webExternalBridge.ts";
import { PROD_API_ORIGIN } from "../src/extension/hostWhitelist.ts";
import {
  invalidateExtensionPingCache,
  pingInstalledExtension,
  sendExternalExtensionMessage,
} from "../src/services/extensionBridge.ts";
import { useExtensionRuntime } from "../src/composables/useExtensionRuntime.ts";
import { useVideoSelection } from "../src/composables/useVideoSelection.ts";
import { useMediaDownload } from "../src/composables/useMediaDownload.ts";
import { extractPayloadCandidateRoutes } from "../src/composables/download/extensionBridgeRunner.ts";
import { buildAllQualityOptions } from "../src/components/result/resultPresentation.ts";
import {
  localizeDownloadError,
  translateStatusTextForLocale,
} from "../src/utils/downloadI18n.ts";
import {
  localizeExtensionError,
  localizeExtensionTaskStatusText,
} from "../src/extension/i18n.ts";
import {
  HLS_STATUS_PARSING,
  HLS_STATUS_REMUXING,
} from "../src/extension/hlsMuxDownload.ts";

function makeBridgeHarness(options = {}) {
  const tasks = new Map();
  const webBridgeTaskIds = new Set();
  const enqueuedSpecs = [];
  let seq = 0;

  const bridge = createWebExternalBridge({
    chromeApi: {
      runtime: {
        id: DOKITOOL_EXTENSION_ID,
        getManifest: () => ({
          version: options.version || "0.1.6",
          externally_connectable: {
            matches: ["https://snap.dokitool.com/*"],
          },
        }),
      },
      downloads: { show: () => {} },
    },
    storage: {
      getSettings: async () => ({
        apiBaseUrl: "http://127.0.0.1:9999",
        bearerToken: "secret-owner-token-never-leak",
        subfolderPrefix: "DokiTool",
        useSaveFilePicker: false,
      }),
    },
    tasks,
    webBridgeTaskIds,
    parseYouTubeViaOffscreen: async () => ({
      schema_version: "1.0",
      platform: "youtube",
      items: [],
    }),
    ...(options.omitTikTok
      ? {}
      : {
          parseTikTokViaOffscreen: async () => ({
            schema_version: "1.0",
            platform: "tiktok",
            items: [],
          }),
        }),
    enqueueDownloadItems: async (items) => {
      const created = items.map((item) => {
        seq += 1;
        const taskId = `bridge-task-${seq}`;
        enqueuedSpecs.push({ taskId, item });
        const task = {
          taskId,
          title: item.title,
          filename: item.spec.filename,
          platform: item.platform,
          status: "queued",
          statusText: "排队中...",
          percent: 0,
          loaded: 0,
          total: item.spec.sizeBytes || 0,
          speed: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        tasks.set(taskId, task);
        return task;
      });
      return { taskIds: created.map((t) => t.taskId), tasks: created };
    },
    cancelTaskById: async (taskId) => ({ taskId, cancelled: true }),
  });

  const sendExternal = (msg, sender = { origin: PROD_API_ORIGIN, url: `${PROD_API_ORIGIN}/`, tab: { id: 7 } }) =>
    new Promise((resolve) => {
      bridge.handleExternalRuntimeMessage(msg, sender, resolve);
    });

  return { bridge, tasks, webBridgeTaskIds, enqueuedSpecs, sendExternal };
}

function makeMinimalVideoStore(resultData) {
  const downloads = [];
  let seq = 0;
  return {
    resultData,
    resultVersion: 1,
    downloads,
    addDownload(init) {
      seq += 1;
      downloads.push({ id: seq, ...init });
      return seq;
    },
    updateDownload(id, patch) {
      const idx = downloads.findIndex((d) => d.id === id);
      if (idx >= 0) downloads[idx] = { ...downloads[idx], ...patch };
    },
    removeDownload(id) {
      const idx = downloads.findIndex((d) => d.id === id);
      if (idx >= 0) downloads.splice(idx, 1);
    },
  };
}

const VALID_PAYLOADS_BY_KIND = {
  direct_download: {
    kind: "direct_download",
    platform: "weibo",
    filename: "clip.mp4",
    routes: ["https://f.video.weibocdn.com/test/clip.mp4"],
  },
  youtube_direct: {
    kind: "youtube_direct",
    platform: "youtube",
    filename: "yt.mp4",
    url: "https://rr1---sn-abc.googlevideo.com/videoplayback?id=1",
  },
  youtube_mux: {
    kind: "youtube_mux",
    platform: "youtube",
    filename: "yt-4k.mp4",
    youtubeMux: {
      videoUrl: "https://rr1---sn-abc.googlevideo.com/videoplayback?v=1",
      audioUrl: "https://rr1---sn-abc.googlevideo.com/videoplayback?a=1",
      outputContainer: "mp4",
    },
  },
  dash_mux: {
    kind: "dash_mux",
    platform: "bilibili",
    filename: "bili.mp4",
    dashMux: {
      videoRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/v.m4s"],
      audioRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/a.m4s"],
      outputContainer: "mp4",
    },
  },
  hls_download: {
    kind: "hls_download",
    platform: "pinterest",
    filename: "pin.mp4",
    routes: ["https://v1.pinimg.com/videos/iht/hls/a1/b2/c3/master.m3u8"],
    hls: { mode: "adaptive", preferredHeight: 1080 },
  },
};

test("Exhaustive contract: every OffscreenDownloadKind is classified, bridged kinds execute in real webExternalBridge, and WEB_EXT_PING capabilities derive strictly from active handlers", async () => {
  assert.strictEqual(WEB_BRIDGE_CAPABILITIES, KNOWN_EXTENSION_CAPABILITIES);
  assert.deepEqual(
    Object.keys(OFFSCREEN_KIND_BRIDGE_MATRIX).sort(),
    [...OFFSCREEN_DOWNLOAD_KINDS].sort(),
  );

  // Live ping with full handlers
  const full = makeBridgeHarness();
  const ping = await full.sendExternal({ type: "WEB_EXT_PING" });
  assert.equal(ping.ok, true);
  assert.deepEqual(ping.data.capabilities, [...KNOWN_EXTENSION_CAPABILITIES]);

  // Live ping when optional parseTikTokViaOffscreen is omitted -> tiktok_parse MUST NOT be advertised
  const withoutTk = makeBridgeHarness({ omitTikTok: true });
  const pingNoTk = await withoutTk.sendExternal({ type: "WEB_EXT_PING" });
  assert.equal(pingNoTk.ok, true);
  assert.equal(pingNoTk.data.capabilities.includes("tiktok_parse"), false);
  assert.equal(pingNoTk.data.capabilities.includes("hls_download"), true);

  // Every bridged webEnqueueKind MUST be accepted by live WEB_EXT_ENQUEUE_MEDIA
  for (const webKind of BRIDGED_WEB_ENQUEUE_KINDS) {
    const cap = WEB_ENQUEUE_KIND_TO_CAPABILITY[webKind];
    assert.ok(
      ping.data.capabilities.includes(cap),
      `WEB_EXT_PING must advertise capability ${cap} for bridged kind ${webKind}`,
    );
    const resp = await full.sendExternal({
      type: "WEB_EXT_ENQUEUE_MEDIA",
      payload: VALID_PAYLOADS_BY_KIND[webKind],
    });
    assert.equal(resp.ok, true, `real bridge handler must accept ${webKind}: ${JSON.stringify(resp)}`);
  }

  // Planner channel parity for every bridged matrix entry
  const fullEnv = {
    extensionConnected: true,
    extensionVersion: "0.1.6",
    extensionCapabilities: ping.data.capabilities,
  };
  const noExtEnv = {
    extensionConnected: false,
    extensionVersion: "",
    extensionCapabilities: [],
  };
  assert.equal(
    resolveExecutionPlan({ deliveryKind: "mux", whitelistedForExtension: true }, fullEnv).channel,
    OFFSCREEN_KIND_BRIDGE_MATRIX.dash_mux.executionChannel,
  );
  assert.equal(
    resolveExecutionPlan({ deliveryKind: "mux", whitelistedForExtension: true }, noExtEnv).channel,
    "blocked",
  );
  assert.equal(
    resolveExecutionPlan({ deliveryKind: "hls", hlsScope: "adaptive", whitelistedForExtension: true }, fullEnv).channel,
    OFFSCREEN_KIND_BRIDGE_MATRIX.hls.executionChannel,
  );
  assert.equal(
    resolveExecutionPlan({ deliveryKind: "hls", hlsScope: "single", whitelistedForExtension: true }, fullEnv).channel,
    OFFSCREEN_KIND_BRIDGE_MATRIX.hls.executionChannel,
  );
  assert.equal(
    resolveExecutionPlan({ deliveryKind: "file", browserFetchBlocked: true, whitelistedForExtension: true }, fullEnv).channel,
    OFFSCREEN_KIND_BRIDGE_MATRIX.direct_file.executionChannel,
  );
  assert.equal(
    resolveExecutionPlan({ deliveryKind: "file", hasSplitMuxPair: true, requiresClientSession: true, whitelistedForExtension: true }, fullEnv).channel,
    OFFSCREEN_KIND_BRIDGE_MATRIX.youtube_mux.executionChannel,
  );

  // Helper derivation sanity check
  assert.deepEqual(
    deriveAdvertisedBridgeCapabilities({
      registeredEnqueueKinds: ["direct_download"],
      hasYouTubeParse: false,
      hasTikTokParse: false,
    }),
    ["direct_download"],
  );
});

test("External hls_download security boundary: rejects unwhitelisted CDNs, invalid options, spoofed headers/origins, and exposes sanitized HLS/DRM error codes", async () => {
  const { sendExternal, enqueuedSpecs, tasks } = makeBridgeHarness();

  // 1. Unwhitelisted CDN rejected fail-closed
  const badHost = await sendExternal({
    type: "WEB_EXT_ENQUEUE_MEDIA",
    payload: {
      kind: "hls_download",
      platform: "generic",
      filename: "clip.mp4",
      routes: ["https://evil-unlisted.example.com/master.m3u8"],
      hls: { mode: "adaptive" },
    },
  });
  assert.equal(badHost.ok, false);
  assert.equal(badHost.code, "UNWHITELISTED_CDN");

  // 2. Invalid hls options rejected fail-closed
  const badPayloads = [
    { hls: null },
    { hls: { mode: "dash" } },
    { hls: { mode: "adaptive", qualityPreference: "4k" } },
    { hls: { mode: "adaptive", preferredHeight: 0 } },
    { hls: { mode: "adaptive", preferredHeight: 99999 } },
    { hls: { mode: "adaptive", preferredBitrate: -10 } },
    { hls: { mode: "adaptive", videoRepresentationId: "https://evil.test/v" } },
    { hls: { mode: "adaptive", audioRepresentationId: "bad id with spaces" } },
  ];
  for (const extra of badPayloads) {
    const res = await sendExternal({
      type: "WEB_EXT_ENQUEUE_MEDIA",
      payload: {
        kind: "hls_download",
        platform: "pinterest",
        filename: "pin.mp4",
        routes: ["https://v1.pinimg.com/videos/iht/hls/a/b/c/master.m3u8"],
        ...extra,
      },
    });
    assert.equal(res.ok, false, `expected INVALID_PAYLOAD for ${JSON.stringify(extra)}`);
    assert.equal(res.code, "INVALID_PAYLOAD");
  }

  // 3. Valid adaptive HLS ignores spoofed internal fields & enforces safe extension + isolateExtraAllowedOrigins
  const okRes = await sendExternal({
    type: "WEB_EXT_ENQUEUE_MEDIA",
    payload: {
      kind: "hls_download",
      platform: "x",
      filename: "../../evil/../../video.exe",
      routes: ["https://video.twimg.com/amplify_video/123/pl/master.m3u8"],
      hls: {
        mode: "adaptive",
        preferredHeight: 1080,
        preferredBitrate: 4_500_000,
        videoRepresentationId: "avc1_1080p",
        audioRepresentationId: "mp4a_main",
      },
      // Spoofed internal fields must be ignored completely
      headers: { Referer: "https://evil.test/", Cookie: "sid=1" },
      extraAllowedOrigins: ["https://evil.test"],
      apiOrigin: "https://evil.test",
      refreshContext: { parseUrl: "https://evil.test" },
    },
  });
  assert.equal(okRes.ok, true);
  const created = enqueuedSpecs[enqueuedSpecs.length - 1];
  assert.equal(created.item.spec.kind, "hls");
  assert.equal(created.item.spec.apiOrigin, PROD_API_ORIGIN);
  assert.equal(created.item.spec.isolateExtraAllowedOrigins, true);
  assert.equal(created.item.spec.extraAllowedOrigins, undefined);
  assert.equal(created.item.spec.refreshContext, undefined);
  assert.equal(created.item.spec.mimeType, "video/mp4");
  assert.ok(created.item.spec.filename.endsWith(".mp4"), `got ${created.item.spec.filename}`);
  assert.equal(created.item.spec.filename.includes(".."), false);
  assert.deepEqual(created.item.spec.hlsOptions, {
    mode: "adaptive",
    preferredHeight: 1080,
    preferredBitrate: 4_500_000,
    videoRepresentationId: "avc1_1080p",
    audioRepresentationId: "mp4a_main",
  });

  // 4. Adaptive audio-only forces .m4a + audio/mp4
  const audioRes = await sendExternal({
    type: "WEB_EXT_ENQUEUE_MEDIA",
    payload: {
      kind: "hls_download",
      platform: "pinterest",
      filename: "track.ts",
      routes: ["https://v1.pinimg.com/videos/iht/hls/a/b/c/master.m3u8"],
      hls: { mode: "adaptive", qualityPreference: "audio" },
    },
  });
  assert.equal(audioRes.ok, true);
  const audioSpec = enqueuedSpecs[enqueuedSpecs.length - 1].item.spec;
  assert.ok(audioSpec.filename.endsWith(".m4a"));
  assert.equal(audioSpec.mimeType, "audio/mp4");

  // 5. WEB_EXT_GET_TASK_STATUS exposes HLS/DRM error codes and redacts URLs
  const failedTask = tasks.get(okRes.data.taskId);
  failedTask.status = "failed";
  failedTask.lastErrorCode = "DRM_NOT_SUPPORTED";
  failedTask.error = "检测到 DRM 加密流 https://secret.example.com/key?tok=abc";
  const stResp = await sendExternal({
    type: "WEB_EXT_GET_TASK_STATUS",
    taskId: okRes.data.taskId,
  });
  assert.equal(stResp.ok, true);
  assert.equal(stResp.data.errorCode, "DRM_NOT_SUPPORTED");
  assert.equal(stResp.data.error.includes("secret.example.com"), false);
  assert.ok(stResp.data.error.includes("[redacted-url]"));

  // Internal/non-exposed error code stays hidden
  failedTask.lastErrorCode = "INTERNAL_DEBUG_SECRET";
  const stResp2 = await sendExternal({
    type: "WEB_EXT_GET_TASK_STATUS",
    taskId: okRes.data.taskId,
  });
  assert.equal(stResp2.ok, true);
  assert.equal(stResp2.data.errorCode, undefined);
});

test("Backward compatibility with v0.1.5 extension (lacking hls_download) vs v0.1.6+ extension: planner, options, auto-upgrade, and fail-closed download guard", async () => {
  const oldV015Env = {
    extensionConnected: true,
    extensionVersion: "0.1.5",
    extensionCapabilities: [
      "dash_mux",
      "direct_download",
      "youtube_parse",
      "youtube_mux",
      "tiktok_parse",
    ],
  };
  const newEnv = {
    extensionConnected: true,
    extensionVersion: "0.1.6",
    extensionCapabilities: [...KNOWN_EXTENSION_CAPABILITIES],
  };

  // Planner on old v0.1.5 extension
  const oldAdaptivePlan = resolveExecutionPlan(
    { deliveryKind: "hls", hlsScope: "adaptive", whitelistedForExtension: true },
    oldV015Env,
  );
  assert.equal(oldAdaptivePlan.channel, "blocked");
  assert.equal(oldAdaptivePlan.requiresUpgradeNotice, true);
  assert.equal(oldAdaptivePlan.preActionNotice, "extension_hls_required");
  assert.match(
    formatPreActionNoticeMessage(oldAdaptivePlan.preActionNotice, "zh-CN", {
      isExtensionConnected: true,
    }),
    /升级扩展/,
  );

  // Unwhitelisted adaptive HLS never recommends installing/upgrading extension
  const unwhitelistedAdaptive = resolveExecutionPlan(
    { deliveryKind: "hls", hlsScope: "adaptive", whitelistedForExtension: false },
    newEnv,
  );
  assert.equal(unwhitelistedAdaptive.channel, "blocked");
  assert.equal(unwhitelistedAdaptive.requiresUpgradeNotice, false);
  assert.equal(unwhitelistedAdaptive.preActionNotice, "hls_browser_cors_notice");

  // Single HLS on old v0.1.5 gracefully falls back to browser_direct
  const oldSinglePlan = resolveExecutionPlan(
    { deliveryKind: "hls", hlsScope: "single", whitelistedForExtension: true },
    oldV015Env,
  );
  assert.equal(oldSinglePlan.channel, "browser_direct");
  assert.equal(oldSinglePlan.canDownload, true);

  // Pinterest pure-HLS item (default: null) + non-whitelisted Tier-2 HLS variant
  const pinterestItem = {
    id: "pin-1",
    index: 1,
    type: "video",
    state: "ready",
    title: "Pinterest Adaptive HLS",
    default: null,
    variants: [
      {
        id: "v-pin-hls",
        label: "HLS 1080p",
        metadata: { width: 1080, height: 1920, has_video: true, has_audio: true, container: "mp4" },
        delivery: {
          kind: "hls",
          scope: "adaptive",
          sources: [{ id: "s1", url: "https://v1.pinimg.com/videos/iht/hls/a/b/c/master.m3u8", access: "direct" }],
          selection: { video_representation_id: "v_1080", audio_representation_id: "a_main" },
        },
      },
      {
        id: "v-unlisted-hls",
        label: "HLS Unlisted",
        metadata: { width: 720, height: 1280, has_video: true, has_audio: true },
        delivery: {
          kind: "hls",
          scope: "adaptive",
          sources: [{ id: "s2", url: "https://cdn.unlisted-tier2.example/master.m3u8", access: "direct" }],
        },
      },
    ],
  };

  assert.deepEqual(
    resolveWhitelistedExtensionHlsRoutes(pinterestItem.variants[0], { apiOrigin: "" }),
    ["https://v1.pinimg.com/videos/iht/hls/a/b/c/master.m3u8"],
  );
  assert.equal(
    resolveWhitelistedExtensionHlsRoutes(pinterestItem.variants[1], { apiOrigin: "" }),
    null,
  );

  // Without hls_download (v0.1.5 or disconnected): whitelisted adaptive is lockedAdaptiveHls, unlisted is not
  const optsOld = buildAllQualityOptions(pinterestItem, null, null, { apiOrigin: "" }, { allowExtensionHls: false });
  const pinOptOld = optsOld.find((o) => o.variant.id === "v-pin-hls");
  const unlistedOptOld = optsOld.find((o) => o.variant.id === "v-unlisted-hls");
  assert.equal(pinOptOld.downloadable, false);
  assert.equal(pinOptOld.lockedAdaptiveHls, true);
  assert.equal(unlistedOptOld.downloadable, false);
  assert.equal(unlistedOptOld.lockedAdaptiveHls, false);
  assert.equal(shouldAutoUpgradeDefaultVariant(null, pinOptOld), false);

  // With hls_download (v0.1.6+): whitelisted adaptive unlocks & auto-selects when item.default is null; unlisted remains locked out!
  const optsNew = buildAllQualityOptions(pinterestItem, null, null, { apiOrigin: "" }, { allowExtensionHls: true });
  const pinOptNew = optsNew.find((o) => o.variant.id === "v-pin-hls");
  const unlistedOptNew = optsNew.find((o) => o.variant.id === "v-unlisted-hls");
  assert.equal(pinOptNew.downloadable, true);
  assert.equal(pinOptNew.extensionHls, true);
  assert.equal(unlistedOptNew.downloadable, false);
  assert.equal(unlistedOptNew.extensionHls, false);
  assert.equal(shouldAutoUpgradeDefaultVariant(null, pinOptNew), true);

  // Must NEVER downgrade equal-resolution progressive MP4 into adaptive HLS
  const equalMp4Opt = {
    variant: { id: "v-mp4", state: "ready", metadata: { width: 1080, height: 1920, has_audio: true }, delivery: { kind: "file", sources: [] } },
    downloadable: true,
    extensionHls: false,
  };
  assert.equal(shouldAutoUpgradeDefaultVariant(equalMp4Opt, pinOptNew), false);

  // useMediaDownload fail-closed guard against old v0.1.5 extension (NEVER sends hls_download!)
  const prevChrome = globalThis.chrome;
  try {
    invalidateExtensionPingCache();
    const sentMsgs = [];
    let requireExtCalls = 0;
    const toasts = [];
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          sentMsgs.push(msg);
          if (msg.type === "WEB_EXT_PING") {
            cb({
              ok: true,
              data: {
                version: "0.1.5",
                extensionId: DOKITOOL_EXTENSION_ID,
                capabilities: oldV015Env.extensionCapabilities,
              },
            });
            return;
          }
          cb({ ok: false, error: "should not be called", code: "INVALID_PAYLOAD" });
        },
      },
    };
    const resultData = {
      schema_version: "1.0",
      platform: "pinterest",
      content_id: "pin-1",
      title: "Pinterest Adaptive HLS",
      items: [pinterestItem],
      default_item_id: "pin-1",
    };
    const videoStore = makeMinimalVideoStore(resultData);
    const extRef = ref({
      connected: true,
      version: "0.1.5",
      extensionId: DOKITOOL_EXTENSION_ID,
      capabilities: [...oldV015Env.extensionCapabilities],
      useSaveFilePicker: false,
    });
    const selection = useVideoSelection({ videoStore, extensionState: extRef });
    selection.syncResult();
    selection.choose({ variant_id: "v-pin-hls" }, "pin-1");

    const dl = useMediaDownload({
      videoStore,
      selection,
      showToast: (m, t) => toasts.push({ m, t }),
      locale: ref("en"),
      onRequireExtension: () => {
        requireExtCalls += 1;
      },
    });
    await dl.downloadMainVideo();
    assert.equal(
      sentMsgs.some((m) => m.type === "WEB_EXT_ENQUEUE_MEDIA"),
      false,
      "must NEVER send hls_download to an old v0.1.5 extension lacking hls_download capability",
    );
    assert.equal(requireExtCalls, 1);
    assert.equal(videoStore.downloads[0].extErrorCode, "UNSUPPORTED_CAPABILITY");
    assert.ok(toasts.some((entry) => entry.t === "warning"));

    // Now upgrade mock extension to v0.1.6 WITH hls_download -> enqueues hls_download with delivery.selection!
    invalidateExtensionPingCache();
    sentMsgs.length = 0;
    extRef.value = {
      connected: true,
      version: "0.1.6",
      extensionId: DOKITOOL_EXTENSION_ID,
      capabilities: [...KNOWN_EXTENSION_CAPABILITIES],
      useSaveFilePicker: false,
    };
    assert.equal(selection.currentTarget.value?.kind, "hls");

    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          sentMsgs.push(msg);
          if (msg.type === "WEB_EXT_PING") {
            cb({
              ok: true,
              data: {
                version: "0.1.6",
                extensionId: DOKITOOL_EXTENSION_ID,
                capabilities: [...KNOWN_EXTENSION_CAPABILITIES],
              },
            });
            return;
          }
          if (msg.type === "WEB_EXT_ENQUEUE_MEDIA") {
            cb({ ok: true, data: { taskId: "hls-task-1", status: "queued" } });
            return;
          }
          if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
            cb({
              ok: true,
              data: {
                taskId: "hls-task-1",
                status: "completed",
                phase: "completed",
                progress: 100,
                loadedBytes: 1_012_084,
                totalBytes: 1_012_084,
                totalIsExact: true,
                speedBytesPerSec: 0,
                filename: "DokiTool/pin.mp4",
                canOpenFolder: true,
              },
            });
            return;
          }
          cb({ ok: false, error: "unexpected" });
        },
      },
    };
    await dl.downloadMainVideo();
    const enq = sentMsgs.find((m) => m.type === "WEB_EXT_ENQUEUE_MEDIA");
    assert.ok(enq);
    assert.equal(enq.payload.kind, "hls_download");
    assert.equal(enq.payload.hls.mode, "adaptive");
    assert.equal(enq.payload.hls.preferredHeight, 1920);
    assert.equal(enq.payload.hls.videoRepresentationId, "v_1080");
    assert.equal(enq.payload.hls.audioRepresentationId, "a_main");
  } finally {
    invalidateExtensionPingCache();
    globalThis.chrome = prevChrome;
  }
});

test("Handshake state machine syncs disconnect/reconnect/upgrade from extensionBridge into useExtensionRuntime in real time", async () => {
  const prevChrome = globalThis.chrome;
  let currentMode = "v015";
  try {
    invalidateExtensionPingCache();
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          if (currentMode === "disconnected") {
            globalThis.chrome.runtime.lastError = { message: "Could not establish connection." };
            cb(undefined);
            delete globalThis.chrome.runtime.lastError;
            return;
          }
          if (msg.type === "WEB_EXT_PING") {
            cb({
              ok: true,
              data: {
                version: currentMode === "v015" ? "0.1.5" : "0.1.6",
                extensionId: DOKITOOL_EXTENSION_ID,
                capabilities:
                  currentMode === "v015"
                    ? ["dash_mux", "direct_download"]
                    : [...KNOWN_EXTENSION_CAPABILITIES],
              },
            });
            return;
          }
          cb({ ok: false, error: "unexpected" });
        },
      },
    };

    const rt = useExtensionRuntime();
    try {
      await rt.probeExtension();
      assert.equal(rt.extensionState.value.connected, true);
      assert.equal(rt.extensionState.value.version, "0.1.5");
      assert.equal(rt.extensionState.value.capabilities.includes("hls_download"), false);

      // Mid-session disconnect observed by an external RPC -> runtime immediately syncs to disconnected!
      currentMode = "disconnected";
      const failedRpc = await sendExternalExtensionMessage({
        type: "WEB_EXT_GET_TASK_STATUS",
        taskId: "t1",
      });
      assert.equal(failedRpc.ok, false);
      assert.equal(rt.extensionState.value.connected, false);
      assert.deepEqual(rt.extensionState.value.capabilities, []);

      // Extension upgraded & reconnected -> ping immediately pushes hls_download into runtime!
      currentMode = "v016";
      await pingInstalledExtension({ force: true });
      assert.equal(rt.extensionState.value.connected, true);
      assert.equal(rt.extensionState.value.version, "0.1.6");
      assert.equal(rt.extensionState.value.capabilities.includes("hls_download"), true);
    } finally {
      rt.dispose();
    }
  } finally {
    invalidateExtensionPingCache();
    globalThis.chrome = prevChrome;
  }
});

test("extractPayloadCandidateRoutes covers all 5 bridged kinds and HLS/DRM EN localization has zero CJK leaks", () => {
  for (const kind of BRIDGED_WEB_ENQUEUE_KINDS) {
    const routes = extractPayloadCandidateRoutes(VALID_PAYLOADS_BY_KIND[kind]);
    assert.ok(routes.length >= 1, `${kind} must extract candidate routes for UNWHITELISTED_CDN upgrade check`);
  }

  for (const status of [HLS_STATUS_PARSING, HLS_STATUS_REMUXING]) {
    const webEn = translateStatusTextForLocale(status, undefined, "en");
    const extEn = localizeExtensionTaskStatusText(status, "en");
    assert.ok(webEn && !/[\u4e00-\u9fff]/.test(webEn), `Web EN leaked CJK for ${status}: ${webEn}`);
    assert.ok(extEn && !/[\u4e00-\u9fff]/.test(extEn), `Ext EN leaked CJK for ${status}: ${extEn}`);
  }

  for (const code of WEB_EXT_EXPOSED_ERROR_CODES) {
    const webErrEn = localizeDownloadError("中文失败占位", undefined, "en", code);
    const extErrEn = localizeExtensionError("", "en", code);
    assert.ok(webErrEn && !/[\u4e00-\u9fff]/.test(webErrEn), `Web EN error code ${code} leaked CJK: ${webErrEn}`);
    assert.ok(extErrEn && !/[\u4e00-\u9fff]/.test(extErrEn), `Ext EN error code ${code} missing: ${extErrEn}`);
  }
});
