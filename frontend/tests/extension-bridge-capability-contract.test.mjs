import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
  getLatestExtensionBridgeState,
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
    cancelDownload(id) {
      const idx = downloads.findIndex((d) => d.id === id);
      if (idx < 0) return;
      downloads[idx].abortController?.abort?.();
      downloads[idx] = {
        ...downloads[idx],
        status: "cancelled",
        abortController: null,
      };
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
    // Drain the decoupled 40ms completion poll before teardown so no timer leaks into later tests
    const drainStart = Date.now();
    while (videoStore.downloads[1]?.status !== "completed" && Date.now() - drainStart < 1500) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(videoStore.downloads[1]?.status, "completed");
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

test("Compile-time exhaustiveness locks truly fail tsc on missing/extra bridge kinds, matrix entries, and handler maps", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const frontendRoot = path.resolve(testDir, "..");
  const tscBin = path.join(frontendRoot, "node_modules", ".bin", "tsc");
  assert.ok(fs.existsSync(tscBin), `tsc binary missing at ${tscBin}`);

  const protocolPath = path.join(frontendRoot, "src", "extension", "protocol.ts");
  const contractPath = path.join(frontendRoot, "src", "core", "extensionBridgeContract.ts");
  const protocolSrc = fs.readFileSync(protocolPath, "utf8");

  // Confirm protocol.ts uses `AssertTrue<IsExactEqual<...>>` (never silently resolving to `never`).
  assert.match(protocolSrc, /type\s+IsExactEqual<A,\s*B>/);
  assert.match(protocolSrc, /type\s+AssertTrue<T\s+extends\s+true>\s*=\s*T;/);
  assert.match(
    protocolSrc,
    /export\s+type\s+_WebBridgeKindExhaustivenessCheck\s*=\s*AssertTrue<\s*IsExactEqual<WebExtEnqueuePayload\["kind"\],\s*BridgedWebEnqueueKind>\s*>;/,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dokitool-bridge-tsc-neg-"));
  const runTscSnippet = (filename, content) => {
    const filePath = path.join(tmpDir, filename);
    fs.writeFileSync(filePath, content, "utf8");
    const res = spawnSync(
      tscBin,
      [
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--target",
        "ES2022",
        "--module",
        "ESNext",
        "--moduleResolution",
        "bundler",
        filePath,
      ],
      { cwd: frontendRoot, encoding: "utf8" },
    );
    return {
      status: res.status,
      output: `${res.stdout || ""}\n${res.stderr || ""}`.trim(),
    };
  };

  const relProtocol = path.relative(tmpDir, protocolPath).replace(/\\/g, "/").replace(/\.ts$/, "");
  const relContract = path.relative(tmpDir, contractPath).replace(/\\/g, "/").replace(/\.ts$/, "");

  try {
    // 1) Positive baseline: real exported types satisfy exact equality lock
    const positive = runTscSnippet(
      "positive.ts",
      `import type { WebExtEnqueuePayload, WebBridgeCapability } from "${relProtocol}";
import type { BridgedWebEnqueueKind, KnownExtensionCapability } from "${relContract}";
type IsExactEqual<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type AssertTrue<T extends true> = T;
export type _OkKinds = AssertTrue<IsExactEqual<WebExtEnqueuePayload["kind"], BridgedWebEnqueueKind>>;
export type _OkCaps = AssertTrue<IsExactEqual<WebBridgeCapability, KnownExtensionCapability>>;
`,
    );
    assert.equal(positive.status, 0, `positive baseline must compile cleanly:\n${positive.output}`);

    // 2) Negative: missing bridged kind in payload union MUST fail with TS2344
    const missingKind = runTscSnippet(
      "missing_kind.ts",
      `import type { WebExtEnqueuePayload } from "${relProtocol}";
import type { BridgedWebEnqueueKind } from "${relContract}";
type IsExactEqual<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type AssertTrue<T extends true> = T;
type BrokenPayloadKind = Exclude<WebExtEnqueuePayload["kind"], "hls_download">;
export type _MustFail = AssertTrue<IsExactEqual<BrokenPayloadKind, BridgedWebEnqueueKind>>;
`,
    );
    assert.notEqual(missingKind.status, 0, "missing bridged kind must fail tsc");
    assert.match(missingKind.output, /TS2344/);

    // 3) Negative: extra unregistered kind in payload union MUST fail with TS2344
    const extraKind = runTscSnippet(
      "extra_kind.ts",
      `import type { WebExtEnqueuePayload } from "${relProtocol}";
import type { BridgedWebEnqueueKind } from "${relContract}";
type IsExactEqual<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type AssertTrue<T extends true> = T;
type BrokenPayloadKind = WebExtEnqueuePayload["kind"] | "unregistered_ghost";
export type _MustFail = AssertTrue<IsExactEqual<BrokenPayloadKind, BridgedWebEnqueueKind>>;
`,
    );
    assert.notEqual(extraKind.status, 0, "extra unregistered kind must fail tsc");
    assert.match(extraKind.output, /TS2344/);

    // 4) Negative: OFFSCREEN_KIND_BRIDGE_MATRIX omitting a new OffscreenDownloadKind MUST fail tsc
    const missingMatrix = runTscSnippet(
      "missing_matrix.ts",
      `import { OFFSCREEN_KIND_BRIDGE_MATRIX, type OffscreenBridgePolicy, type OffscreenDownloadKind } from "${relContract}";
type ExtendedKind = OffscreenDownloadKind | "future_engine";
export const brokenMatrix = {
  ...OFFSCREEN_KIND_BRIDGE_MATRIX,
} satisfies Readonly<Record<ExtendedKind, OffscreenBridgePolicy>>;
`,
    );
    assert.notEqual(missingMatrix.status, 0, "matrix missing new OffscreenDownloadKind must fail tsc");
    assert.match(missingMatrix.output, /TS1360|TS2741/);

    // 5) Negative: handler map omitting a BridgedWebEnqueueKind MUST fail tsc
    const missingHandler = runTscSnippet(
      "missing_handler.ts",
      `import type { BridgedWebEnqueueKind } from "${relContract}";
type HandlerMap = Readonly<Record<BridgedWebEnqueueKind, () => void>>;
export const brokenHandlers: HandlerMap = {
  dash_mux: () => {},
  youtube_mux: () => {},
  youtube_direct: () => {},
  direct_download: () => {},
};
`,
    );
    assert.notEqual(missingHandler.status, 0, "handler map missing hls_download must fail tsc");
    assert.match(missingHandler.output, /TS2741/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Handshake causal ordering prevents stale in-flight pings from resurrecting capabilities across disconnect, upgrade, and slow RPC races", async () => {
  const prevChrome = globalThis.chrome;
  const pendingCalls = [];
  try {
    invalidateExtensionPingCache();
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          pendingCalls.push({ msg, cb });
        },
      },
    };

    const rt = useExtensionRuntime();
    try {
      // Case A: probe#1 in flight -> concurrent RPC fails (disconnect) -> probe#1 resolves late with old connected state.
      // useExtensionRuntime MUST immediately observe the disconnect during probeInFlight and NEVER resurrect old capabilities!
      const probe1Promise = rt.probeExtension();
      const waitStart = Date.now();
      while (pendingCalls.length < 1 && Date.now() - waitStart < 1000) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(pendingCalls.length, 1);
      assert.equal(pendingCalls[0].msg.type, "WEB_EXT_PING");

      const rpcPromise = sendExternalExtensionMessage({
        type: "WEB_EXT_GET_TASK_STATUS",
        taskId: "t-race",
      });
      assert.equal(pendingCalls.length, 2);
      assert.equal(pendingCalls[1].msg.type, "WEB_EXT_GET_TASK_STATUS");

      // Concurrent newer RPC fails with EXTENSION_UNAVAILABLE while probe#1 is still in flight
      globalThis.chrome.runtime.lastError = { message: "Receiving end does not exist." };
      pendingCalls[1].cb(undefined);
      delete globalThis.chrome.runtime.lastError;
      const rpcRes = await rpcPromise;
      assert.equal(rpcRes.ok, false);
      assert.equal(rt.extensionState.value.connected, false);
      assert.deepEqual(rt.extensionState.value.capabilities, []);

      // Now stale probe#1 returns an earlier connected snapshot -> MUST be ignored!
      pendingCalls[0].cb({
        ok: true,
        data: {
          version: "0.1.5",
          extensionId: DOKITOOL_EXTENSION_ID,
          capabilities: ["dash_mux", "direct_download"],
        },
      });
      const probe1Result = await probe1Promise;
      assert.equal(probe1Result.connected, false);
      assert.deepEqual(probe1Result.capabilities, []);
      assert.equal(rt.extensionState.value.connected, false);
      assert.equal(getLatestExtensionBridgeState().connected, false);

      // Case B: Out-of-order upgrade race: ping#A (v0.1.5 old) sent before ping#B (v0.1.6 upgraded),
      // ping#B completes first -> ping#A completes second -> v0.1.6 capabilities MUST remain active!
      pendingCalls.length = 0;
      const pingOldPromise = pingInstalledExtension({ force: true });
      const pingUpgradedPromise = pingInstalledExtension({ force: true });
      assert.equal(pendingCalls.length, 2);

      pendingCalls[1].cb({
        ok: true,
        data: {
          version: "0.1.6",
          extensionId: DOKITOOL_EXTENSION_ID,
          capabilities: [...KNOWN_EXTENSION_CAPABILITIES],
        },
      });
      await pingUpgradedPromise;
      assert.equal(rt.extensionState.value.connected, true);
      assert.equal(rt.extensionState.value.version, "0.1.6");
      assert.equal(rt.extensionState.value.capabilities.includes("hls_download"), true);

      // Stale ping#A arrives late with v0.1.5 without hls_download -> MUST NOT downgrade!
      pendingCalls[0].cb({
        ok: true,
        data: {
          version: "0.1.5",
          extensionId: DOKITOOL_EXTENSION_ID,
          capabilities: ["dash_mux", "direct_download"],
        },
      });
      const staleRes = await pingOldPromise;
      assert.equal(staleRes.version, "0.1.6");
      assert.equal(staleRes.capabilities.includes("hls_download"), true);
      assert.equal(rt.extensionState.value.version, "0.1.6");
      assert.equal(rt.extensionState.value.capabilities.includes("hls_download"), true);

      // Case C: Earlier slow ping fails AFTER a newer reconnect ping succeeded -> MUST NOT disconnect!
      pendingCalls.length = 0;
      const slowFailPing = pingInstalledExtension({ force: true });
      const fastReconnectPing = pingInstalledExtension({ force: true });
      pendingCalls[1].cb({
        ok: true,
        data: {
          version: "0.1.6",
          extensionId: DOKITOOL_EXTENSION_ID,
          capabilities: [...KNOWN_EXTENSION_CAPABILITIES],
        },
      });
      await fastReconnectPing;
      globalThis.chrome.runtime.lastError = { message: "Stale timeout" };
      pendingCalls[0].cb(undefined);
      delete globalThis.chrome.runtime.lastError;
      const slowFailRes = await slowFailPing;
      assert.equal(slowFailRes.connected, true);
      assert.equal(rt.extensionState.value.connected, true);

      // Case D: Earlier business RPC times out AFTER a newer reconnect ping succeeded -> MUST NOT disconnect!
      pendingCalls.length = 0;
      const staleRpc = sendExternalExtensionMessage({
        type: "WEB_EXT_GET_TASK_STATUS",
        taskId: "t-old",
      });
      const freshPing = pingInstalledExtension({ force: true });
      pendingCalls[1].cb({
        ok: true,
        data: {
          version: "0.1.6",
          extensionId: DOKITOOL_EXTENSION_ID,
          capabilities: [...KNOWN_EXTENSION_CAPABILITIES],
        },
      });
      await freshPing;
      globalThis.chrome.runtime.lastError = { message: "Old RPC failed" };
      pendingCalls[0].cb(undefined);
      delete globalThis.chrome.runtime.lastError;
      await staleRpc;
      assert.equal(rt.extensionState.value.connected, true);
      assert.equal(getLatestExtensionBridgeState().connected, true);
    } finally {
      rt.dispose();
    }
  } finally {
    invalidateExtensionPingCache();
    globalThis.chrome = prevChrome;
  }
});

test("Status polling loss prevents orphaned/duplicate extension tasks across retry, reconnect, cancel, completed-adopt, refresh-retry, and TASK_NOT_FOUND", async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const waitUntil = async (pred, timeoutMs = 5000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("Timed out waiting for condition");
  };

  const sampleMedia = {
    schema_version: "1.0",
    platform: "pinterest",
    content_id: "pin-999",
    title: "Poll Recovery Test",
    source_url: "https://www.pinterest.com/pin/999/",
    refresh_url: "/api/parse?url=https%3A%2F%2Fwww.pinterest.com%2Fpin%2F999%2F",
    default_item_id: "item-1",
    items: [
      {
        id: "item-1",
        state: "ready",
        type: "video",
        default: { variant_id: "v-hls" },
        variants: [
          {
            id: "v-hls",
            state: "ready",
            label: "720P",
            metadata: { height: 720, has_audio: true, evidence: "upstream" },
            delivery: {
              kind: "hls",
              scope: "adaptive",
              sources: [
                { id: "s1", url: "https://v1.pinimg.com/videos/iht/hls/recovery.m3u8" },
              ],
            },
          },
        ],
      },
    ],
  };

  const setupDownloadHarness = () => {
    const videoStore = makeMinimalVideoStore(sampleMedia);
    const extRef = ref({
      connected: true,
      version: "0.1.6",
      extensionId: DOKITOOL_EXTENSION_ID,
      capabilities: [...KNOWN_EXTENSION_CAPABILITIES],
      useSaveFilePicker: false,
    });
    const selection = useVideoSelection({ videoStore, extensionState: extRef });
    selection.syncResult();
    selection.choose({ variant_id: "v-hls" }, "item-1");
    const dl = useMediaDownload({
      videoStore,
      selection,
      showToast: () => {},
      locale: ref("en"),
      resolveItem: async () => sampleMedia.items[0],
    });
    return { videoStore, dl };
  };

  try {
    // Subcase 1: 5 consecutive poll failures while extension task keeps running -> user clicks Retry ->
    // MUST reattach to existing extTaskId (0 duplicate WEB_EXT_ENQUEUE_MEDIA), then complete!
    {
      invalidateExtensionPingCache();
      let enqueueCount = 0;
      let statusCallCount = 0;
      let mode = "fail_polls";

      globalThis.chrome = {
        runtime: {
          sendMessage(_extId, msg, cb) {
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
              enqueueCount += 1;
              cb({ ok: true, data: { taskId: `ext-task-${enqueueCount}`, status: "queued" } });
              return;
            }
            if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
              statusCallCount += 1;
              if (mode === "fail_polls") {
                cb({ ok: false, error: "Temporary SW timeout", code: "BRIDGE_TIMEOUT" });
                return;
              }
              if (mode === "still_running") {
                mode = "completed";
                cb({
                  ok: true,
                  data: {
                    taskId: msg.taskId,
                    status: "downloading",
                    phase: "downloading",
                    progress: 65,
                    loadedBytes: 650_000,
                    totalBytes: 1_000_000,
                    totalIsExact: true,
                    speedBytesPerSec: 120_000,
                    filename: "DokiTool/recovery.mp4",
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
                  loadedBytes: 1_000_000,
                  totalBytes: 1_000_000,
                  totalIsExact: true,
                  speedBytesPerSec: 0,
                  filename: "DokiTool/recovery.mp4",
                  canOpenFolder: true,
                },
              });
              return;
            }
            cb({ ok: false, error: "unexpected" });
          },
        },
      };

      const { videoStore, dl } = setupDownloadHarness();
      await dl.downloadMainVideo();
      assert.equal(enqueueCount, 1);
      await waitUntil(() => videoStore.downloads[0]?.status === "failed");
      assert.equal(statusCallCount, 5);
      assert.equal(videoStore.downloads[0].extTaskId, "ext-task-1");

      // Extension recovers; task is still running -> user clicks Retry -> MUST reattach, NOT re-enqueue!
      mode = "still_running";
      await dl.handleRetryDownload(videoStore.downloads[0].id);
      assert.equal(enqueueCount, 1, "Retry must reattach to running extTaskId instead of creating duplicate task");
      await waitUntil(() => videoStore.downloads[0]?.status === "completed");
      assert.equal(videoStore.downloads[0].extTaskId, "ext-task-1");
      assert.equal(videoStore.downloads[0].canOpenFolder, true);
    }

    // Subcase 2: Poll fails 5x -> extension reconnects (ping succeeds) while task still running ->
    // runner auto-restores downloading state AND user Cancel correctly sends WEB_EXT_CANCEL_TASK to original taskId!
    {
      invalidateExtensionPingCache();
      let enqueueCount = 0;
      const cancelledTaskIds = [];
      let mode = "fail_polls";

      globalThis.chrome = {
        runtime: {
          sendMessage(_extId, msg, cb) {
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
              enqueueCount += 1;
              cb({ ok: true, data: { taskId: `ext-reconn-${enqueueCount}`, status: "queued" } });
              return;
            }
            if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
              if (mode === "fail_polls") {
                cb({ ok: false, error: "Temporary disconnect", code: "EXTENSION_UNAVAILABLE" });
                return;
              }
              cb({
                ok: true,
                data: {
                  taskId: msg.taskId,
                  status: "downloading",
                  phase: "downloading",
                  progress: 50,
                  loadedBytes: 500_000,
                  totalBytes: 1_000_000,
                  totalIsExact: true,
                  speedBytesPerSec: 100_000,
                  filename: "DokiTool/recovery.mp4",
                },
              });
              return;
            }
            if (msg.type === "WEB_EXT_CANCEL_TASK") {
              cancelledTaskIds.push(msg.taskId);
              cb({ ok: true, data: { taskId: msg.taskId, cancelled: true } });
              return;
            }
            cb({ ok: false, error: "unexpected" });
          },
        },
      };

      const { videoStore, dl } = setupDownloadHarness();
      await dl.downloadMainVideo();
      await waitUntil(() => videoStore.downloads[0]?.status === "failed");
      assert.equal(videoStore.downloads[0].extTaskId, "ext-reconn-1");

      // Extension reconnects (ping transitions disconnected -> connected) -> runner auto-reconciles & reattaches!
      mode = "running";
      await pingInstalledExtension({ force: true });
      await waitUntil(() => videoStore.downloads[0]?.status === "downloading");
      assert.equal(enqueueCount, 1);

      // Now user clicks Cancel -> MUST cancel original ext-reconn-1!
      await dl.handleCancelDownload(videoStore.downloads[0].id);
      assert.deepEqual(cancelledTaskIds, ["ext-reconn-1"]);
      assert.equal(videoStore.downloads[0].status, "cancelled");
    }

    // Subcase 3: Poll fails 5x while task finishes in background -> Retry directly adopts completed state (0 duplicate enqueue)
    {
      invalidateExtensionPingCache();
      let enqueueCount = 0;
      let mode = "fail_polls";

      globalThis.chrome = {
        runtime: {
          sendMessage(_extId, msg, cb) {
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
              enqueueCount += 1;
              cb({ ok: true, data: { taskId: `ext-done-${enqueueCount}`, status: "queued" } });
              return;
            }
            if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
              if (mode === "fail_polls") {
                cb({ ok: false, error: "Temporary timeout", code: "BRIDGE_TIMEOUT" });
                return;
              }
              cb({
                ok: true,
                data: {
                  taskId: msg.taskId,
                  status: "completed",
                  phase: "completed",
                  progress: 100,
                  loadedBytes: 888_888,
                  totalBytes: 888_888,
                  totalIsExact: true,
                  speedBytesPerSec: 0,
                  filename: "DokiTool/done-in-bg.mp4",
                  canOpenFolder: true,
                },
              });
              return;
            }
            cb({ ok: false, error: "unexpected" });
          },
        },
      };

      const { videoStore, dl } = setupDownloadHarness();
      await dl.downloadMainVideo();
      await waitUntil(() => videoStore.downloads[0]?.status === "failed");
      mode = "completed";
      await dl.handleRetryDownload(videoStore.downloads[0].id);
      assert.equal(enqueueCount, 1, "Retry must adopt already-completed background task without re-enqueuing");
      assert.equal(videoStore.downloads[0].status, "completed");
      assert.equal(videoStore.downloads[0].canOpenFolder, true);
      assert.equal(videoStore.downloads[0].filename, "DokiTool/done-in-bg.mp4");
    }

    // Subcase 4: Refresh-retry (forceRefresh=true) after poll loss cancels old orphaned task BEFORE enqueuing refreshed task
    {
      invalidateExtensionPingCache();
      let enqueueCount = 0;
      const events = [];
      let mode = "fail_polls";

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ schema_version: "1.0", code: "OK", data: sampleMedia }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

      globalThis.chrome = {
        runtime: {
          sendMessage(_extId, msg, cb) {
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
              enqueueCount += 1;
              events.push(`enqueue:${enqueueCount}`);
              cb({ ok: true, data: { taskId: `ext-ref-${enqueueCount}`, status: "queued" } });
              return;
            }
            if (msg.type === "WEB_EXT_CANCEL_TASK") {
              events.push(`cancel:${msg.taskId}`);
              cb({ ok: true, data: { taskId: msg.taskId, cancelled: true } });
              return;
            }
            if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
              if (mode === "fail_polls") {
                cb({ ok: false, error: "Temporary timeout", code: "BRIDGE_TIMEOUT" });
                return;
              }
              cb({
                ok: true,
                data: {
                  taskId: msg.taskId,
                  status: "completed",
                  phase: "completed",
                  progress: 100,
                  loadedBytes: 42_000,
                  totalBytes: 42_000,
                  totalIsExact: true,
                  speedBytesPerSec: 0,
                  filename: "DokiTool/refreshed.mp4",
                  canOpenFolder: true,
                },
              });
              return;
            }
            cb({ ok: false, error: "unexpected" });
          },
        },
      };

      const { videoStore, dl } = setupDownloadHarness();
      await dl.downloadMainVideo();
      await waitUntil(() => videoStore.downloads[0]?.status === "failed");
      mode = "completed";
      await dl.handleRetryDownload(videoStore.downloads[0].id, true);
      await waitUntil(() => videoStore.downloads[0]?.status === "completed");
      assert.deepEqual(events, ["enqueue:1", "cancel:ext-ref-1", "enqueue:2"]);
    }

    // Subcase 5: TASK_NOT_FOUND fails fast on first poll (no wasted 5 retries) and subsequent Retry enqueues fresh task
    {
      invalidateExtensionPingCache();
      let enqueueCount = 0;
      let statusCalls = 0;

      globalThis.chrome = {
        runtime: {
          sendMessage(_extId, msg, cb) {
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
              enqueueCount += 1;
              cb({ ok: true, data: { taskId: `ext-tnf-${enqueueCount}`, status: "queued" } });
              return;
            }
            if (msg.type === "WEB_EXT_GET_TASK_STATUS") {
              statusCalls += 1;
              if (msg.taskId === "ext-tnf-1") {
                cb({ ok: false, error: "Task missing after SW reload", code: "TASK_NOT_FOUND" });
                return;
              }
              cb({
                ok: true,
                data: {
                  taskId: msg.taskId,
                  status: "completed",
                  phase: "completed",
                  progress: 100,
                  loadedBytes: 123_456,
                  totalBytes: 123_456,
                  totalIsExact: true,
                  speedBytesPerSec: 0,
                  filename: "DokiTool/recovery.mp4",
                  canOpenFolder: true,
                },
              });
              return;
            }
            cb({ ok: false, error: "unexpected" });
          },
        },
      };

      const { videoStore, dl } = setupDownloadHarness();
      await dl.downloadMainVideo();
      await waitUntil(() => videoStore.downloads[0]?.status === "failed", 1500);
      assert.equal(statusCalls, 1, "TASK_NOT_FOUND must fail fast without 5 retry polls");
      assert.equal(videoStore.downloads[0].extTaskId, undefined);

      await dl.handleRetryDownload(videoStore.downloads[0].id);
      assert.equal(enqueueCount, 2, "Retry after definitive TASK_NOT_FOUND must enqueue a new task");
      await waitUntil(() => videoStore.downloads[0]?.status === "completed", 1500);
    }
  } finally {
    invalidateExtensionPingCache();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});
