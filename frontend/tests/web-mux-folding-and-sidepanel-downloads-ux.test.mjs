import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as vue from "vue";
import { loadSfc } from "./helpers/loadSfc.mjs";
import {
  loadExtensionFlowModules,
  loadSidePanelSfc,
  mountSfcTree,
  createMockMv3Environment,
} from "./helpers/extensionDownloadFlowHarness.mjs";
import { groupVariantsForDisplay } from "../src/utils/mediaSources.ts";
import { buildAllQualityOptions } from "../src/components/result/resultPresentation.ts";

let storage;
let uiTargetHelpersMod;
let backgroundMod;
let taskHistoryMod;
let SidePanelDownloads;
let SidePanelApp;
let ResultVariantPicker;

before(async () => {
  ({ storage, uiTargetHelpersMod, backgroundMod } = await loadExtensionFlowModules());
  taskHistoryMod = await import("../src/extension/bg/taskHistoryStore.ts");
  SidePanelDownloads = await loadSidePanelSfc(
    "../src/extension/components/SidePanelDownloads.vue",
  );
  SidePanelApp = await loadSidePanelSfc("../src/extension/SidePanelApp.vue");
  ResultVariantPicker = await loadSfc(
    new URL("../src/components/result/ResultVariantPicker.vue", import.meta.url),
    {
      resolve: (spec) => {
        if (spec === "vue") return vue;
        if (spec.endsWith("apiConfig")) return { apiConfig: { baseUrl: "" } };
        return undefined;
      },
      modules: {
        "../AppIcon.vue": { default: { render: (_, { attrs }) => vue.h("i", attrs) } },
      },
    },
  );
});

beforeEach(() => {
  storage.resetInMemoryExtensionStorage();
});

function makeBilibiliDashMuxVariant({
  id,
  label = "1080p",
  width = 1920,
  height = 1080,
  fps = 30,
  codec = "avc1.640028",
  bitrateBps = 3_200_000,
  hdrType,
  metaOnResourceOnly = false,
  videoUrl = `https://upos-sz-mirrorcos.bilivideo.com/${id}.m4s`,
  audioUrl = "https://upos-sz-mirrorcos.bilivideo.com/audio.m4s",
}) {
  const videoMeta = {
    width,
    height,
    fps,
    video_codec: codec,
    video_bitrate_bps: bitrateBps,
    bitrate_bps: bitrateBps,
    ...(hdrType ? { hdr_type: hdrType } : {}),
  };
  return {
    id,
    state: "ready",
    label,
    metadata: metaOnResourceOnly
      ? {
          extension: "mp4",
          mime_type: "video/mp4",
        }
      : {
          ...videoMeta,
          audio_codec: "mp4a.40.2",
          audio_bitrate_bps: 132_000,
          has_audio: true,
          extension: "mp4",
          mime_type: "video/mp4",
        },
    delivery: {
      kind: "mux",
      resources: [
        {
          role: "video",
          metadata: videoMeta,
          delivery: {
            kind: "file",
            sources: [{ id: `${id}-v`, url: videoUrl, size_bytes: 28_000_000 }],
          },
        },
        {
          role: "audio",
          metadata: { audio_codec: "mp4a.40.2", bitrate_bps: 132_000 },
          delivery: {
            kind: "file",
            sources: [{ id: `${id}-a`, url: audioUrl, size_bytes: 2_000_000 }],
          },
        },
      ],
    },
  };
}

test("Web groupVariantsForDisplay folds same-tier mux variants (H.264/HEVC/AV1) while keeping 60fps, 1080p+, HDR, audio-only, and original_endpoint distinct", () => {
  const v1080Avc = makeBilibiliDashMuxVariant({
    id: "bili-1080-avc",
    label: "1080p",
    codec: "avc1.640028",
    bitrateBps: 3_600_000,
  });
  const v1080Hevc = makeBilibiliDashMuxVariant({
    id: "bili-1080-hevc",
    label: "1080p",
    codec: "hev1.1.6.L120.90",
    bitrateBps: 2_800_000,
    metaOnResourceOnly: true,
  });
  const v1080Av1 = makeBilibiliDashMuxVariant({
    id: "bili-1080-av1",
    label: "1080p",
    codec: "av01.0.08M.08",
    bitrateBps: 2_100_000,
  });
  const v1080p60Avc = makeBilibiliDashMuxVariant({
    id: "bili-1080p60-avc",
    label: "1080p60",
    fps: 60,
    codec: "avc1.640032",
    bitrateBps: 6_000_000,
  });
  const v1080p60Hevc = makeBilibiliDashMuxVariant({
    id: "bili-1080p60-hevc",
    label: "1080p60",
    fps: 60,
    codec: "hev1.1.6.L123.90",
    bitrateBps: 4_500_000,
  });
  const v1080Plus = makeBilibiliDashMuxVariant({
    id: "bili-1080plus-avc",
    label: "1080p+",
    fps: 30,
    codec: "avc1.640028",
    bitrateBps: 5_500_000,
  });
  const v1080Hdr = makeBilibiliDashMuxVariant({
    id: "bili-1080-hdr",
    label: "1080p HDR",
    fps: 30,
    codec: "hev1.2.4.L120.90",
    hdrType: "hdr10",
  });
  const vSilent1080 = {
    id: "file-1080-silent",
    state: "ready",
    label: "1080p",
    metadata: {
      width: 1920,
      height: 1080,
      fps: 30,
      video_codec: "avc1.640028",
      has_audio: false,
    },
    delivery: {
      kind: "file",
      sources: [{ id: "s-silent", url: "https://cdn.example.test/silent.mp4" }],
    },
  };
  const vOriginal1080 = {
    id: "file-1080-orig",
    state: "ready",
    label: "1080p 原画",
    provenance: "original_endpoint",
    metadata: {
      width: 1920,
      height: 1080,
      fps: 30,
      video_codec: "avc1.640028",
      has_audio: true,
    },
    delivery: {
      kind: "file",
      sources: [{ id: "s-orig", url: "https://cdn.example.test/orig.mp4" }],
    },
  };
  const vAudioOnly = {
    id: "audio-192k",
    state: "ready",
    label: "Audio 192kbps",
    metadata: {
      has_audio: true,
      audio_codec: "mp4a.40.2",
      mime_type: "audio/mp4",
    },
    delivery: {
      kind: "file",
      sources: [{ id: "s-aud", url: "https://cdn.example.test/audio.m4a" }],
    },
  };

  const groups = groupVariantsForDisplay([
    v1080p60Avc,
    v1080p60Hevc,
    v1080Plus,
    v1080Hdr,
    v1080Avc,
    v1080Hevc,
    v1080Av1,
    vSilent1080,
    vOriginal1080,
    vAudioOnly,
  ]);

  assert.equal(groups.length, 7, "1080p60 (2->1) and 1080p (3->1) fold cleanly while distinct tiers stay separate");
  assert.deepEqual(
    groups[0].map((v) => v.id),
    ["bili-1080p60-avc", "bili-1080p60-hevc"],
  );
  assert.deepEqual(
    groups[1].map((v) => v.id),
    ["bili-1080plus-avc"],
  );
  assert.deepEqual(
    groups[2].map((v) => v.id),
    ["bili-1080-hdr"],
  );
  assert.deepEqual(
    groups[3].map((v) => v.id),
    ["bili-1080-avc", "bili-1080-hevc", "bili-1080-av1"],
  );
  assert.deepEqual(
    groups[4].map((v) => v.id),
    ["file-1080-silent"],
  );
  assert.deepEqual(
    groups[5].map((v) => v.id),
    ["file-1080-orig"],
  );
  assert.deepEqual(
    groups[6].map((v) => v.id),
    ["audio-192k"],
  );
});

test("Web ResultVariantPicker + compact mux folding promotes active AV1 variant on collapse and renders +N badge & codec from mux video resource", () => {
  const item = {
    id: "bili-p1",
    type: "video",
    state: "ready",
    default: { variant_id: "bili-1080-avc" },
    variants: [
      makeBilibiliDashMuxVariant({
        id: "bili-1080-av1",
        label: "1080p",
        codec: "av01.0.08M.08",
        bitrateBps: 2_100_000,
      }),
      makeBilibiliDashMuxVariant({
        id: "bili-1080-hevc",
        label: "1080p",
        codec: "hev1.1.6.L120.90",
        bitrateBps: 2_800_000,
        metaOnResourceOnly: true,
      }),
      makeBilibiliDashMuxVariant({
        id: "bili-1080-avc",
        label: "1080p",
        codec: "avc1.640028",
        bitrateBps: 3_600_000,
      }),
    ],
  };

  const buildCompactView = (selectedVariantId, showAll) => {
    const allOptions = buildAllQualityOptions(
      item,
      { variant_id: selectedVariantId },
      { kind: "unsupported", message: "mux" },
      { apiOrigin: "https://snap.dokitool.com" },
      { allowExtensionDashMux: true },
    );
    const downloadable = allOptions.filter((o) => o.downloadable);
    const groups = groupVariantsForDisplay(downloadable.map((o) => o.variant));
    if (showAll) {
      return { options: downloadable, downloadableCount: downloadable.length, hasHidden: groups.length < downloadable.length };
    }
    const byId = new Map(downloadable.map((o) => [o.variant.id, o]));
    const compact = groups.map((g) => {
      const members = g.map((v) => byId.get(v.id)).filter(Boolean);
      const chosen = members.find((m) => m.active) || members[0];
      const others = members.filter((m) => m !== chosen);
      return {
        ...chosen,
        hiddenVariantCount: others.length,
        hiddenCodecs: ["HEVC", "AV1"],
      };
    });
    return { options: compact, downloadableCount: downloadable.length, hasHidden: groups.length < downloadable.length };
  };

  // 1) Default compact view shows H.264 first with +2 变体 and toggle button
  const compactDefault = buildCompactView("bili-1080-avc", false);
  assert.equal(compactDefault.hasHidden, true);
  assert.equal(compactDefault.options.length, 1);
  assert.equal(compactDefault.options[0].variant.id, "bili-1080-avc");

  const pickerDefault = mountSfcTree(ResultVariantPicker, {
    locale: "zh-CN",
    currentItemId: "bili-p1",
    qualityOptions: compactDefault.options,
    downloadableCount: compactDefault.downloadableCount,
    hasHiddenQualityVariants: compactDefault.hasHidden,
    showAllQualityVariants: false,
    isExtensionConnected: true,
    displayVariantLabel: (v) => v.label || v.id,
    formatOptionSize: () => "约 30 MB",
  });
  try {
    const badge = pickerDefault.findAll((n) => n.props?.["data-testid"] === "rs-folded-variants-badge")[0];
    assert.ok(badge, "Compact view must show +2 变体 badge");
    assert.match(pickerDefault.textOf(badge), /\+2 变体/);
    const toggle = pickerDefault.findAll((n) => n.props?.class === "rs-quality-display-toggle")[0];
    assert.ok(toggle);
    assert.match(pickerDefault.textOf(toggle), /全部可下载版本 \(3\)/);
  } finally {
    pickerDefault.unmount();
  }

  // 2) User selects AV1 in expanded view, then collapses back -> AV1 stays promoted and active!
  const compactAv1 = buildCompactView("bili-1080-av1", false);
  assert.equal(compactAv1.options.length, 1);
  assert.equal(compactAv1.options[0].variant.id, "bili-1080-av1");
  assert.equal(compactAv1.options[0].active, true);

  // 3) Expanded view shows all 3 variants including HEVC codec read from mux video resource metadata
  const expanded = buildCompactView("bili-1080-av1", true);
  assert.equal(expanded.options.length, 3);
  const pickerExpanded = mountSfcTree(ResultVariantPicker, {
    locale: "zh-CN",
    currentItemId: "bili-p1",
    qualityOptions: expanded.options,
    downloadableCount: expanded.downloadableCount,
    hasHiddenQualityVariants: expanded.hasHidden,
    showAllQualityVariants: true,
    isExtensionConnected: true,
    displayVariantLabel: (v) => v.label || v.id,
    formatOptionSize: () => "约 30 MB",
  });
  try {
    const badges = pickerExpanded.findAll((n) => n.props?.["data-testid"] === "rs-folded-variants-badge");
    assert.equal(badges.length, 0, "Expanded view must not render folded badges");
    const fullText = pickerExpanded.textOf(pickerExpanded.root);
    assert.match(fullText, /H\.264/);
    assert.match(fullText, /HEVC/, "HEVC codec must be extracted from mux video resource metadata");
    assert.match(fullText, /AV1/);
    assert.match(fullText, /精简展示/);
  } finally {
    pickerExpanded.unmount();
  }
});

test("formatTaskPercent and formatRemainingEta enforce honesty and avoid YouTube duplicate %", () => {
  const { formatTaskPercent, formatRemainingEta } = uiTargetHelpersMod;

  // Percent formatting
  assert.equal(
    formatTaskPercent({ status: "downloading", percent: 42.4, total: 1000, statusText: "正在流式下载..." }),
    "42%",
  );
  assert.equal(
    formatTaskPercent({ status: "muxing", percent: 94, total: 1000, statusText: "无损合流中..." }),
    "94%",
  );
  assert.equal(
    formatTaskPercent({
      status: "downloading",
      percent: 45,
      total: 1000,
      statusText: "YouTube 分块并发下载中（45%）...",
    }),
    "",
    "Must not duplicate % when YouTube statusText already contains a percentage",
  );
  assert.equal(
    formatTaskPercent({
      status: "muxing",
      percent: 72,
      total: 1000,
      statusText: "YouTube 无损合流中（72%）...",
    }),
    "",
  );
  assert.equal(
    formatTaskPercent({ status: "downloading", percent: 0, total: 0, statusText: "正在收集打包文件 1/5..." }),
    "",
    "Indeterminate unknown-total 0% task must not display fake 0%",
  );
  assert.equal(
    formatTaskPercent({ status: "queued", percent: 0, total: 1000, statusText: "排队等待下载..." }),
    "",
  );
  assert.equal(
    formatTaskPercent({ status: "completed", percent: 100, total: 1000, statusText: "已完成" }),
    "",
  );

  // Honest ETA formatting
  assert.equal(formatRemainingEta(500_000, 1_000_000, 100_000, "downloading"), "剩余 5 秒");
  assert.equal(formatRemainingEta(10_000_000, 130_000_000, 1_000_000, "downloading"), "剩余 2 分");
  assert.equal(formatRemainingEta(10_000_000, 145_000_000, 1_000_000, "downloading"), "剩余 2 分 15 秒");
  assert.equal(formatRemainingEta(10_000_000, 4_210_000_000, 1_000_000, "downloading"), "剩余 1 小时 10 分");
  assert.equal(formatRemainingEta(999_500, 1_000_000, 1_000_000, "downloading"), "即将完成");

  // Strict non-fabrication boundaries
  assert.equal(formatRemainingEta(5_000_000, 0, 2_000_000, "downloading"), "", "Unknown total must never fabricate ETA");
  assert.equal(formatRemainingEta(0, 10_000_000, 2_000_000, "downloading"), "", "Zero loaded bytes must not fabricate ETA");
  assert.equal(formatRemainingEta(5_000_000, 10_000_000, 500, "downloading"), "", "Unstable <1 KB/s speed must not fabricate ETA");
  assert.equal(formatRemainingEta(1, 500_000_000_000, 1024, "downloading"), "", ">24h ETA must be suppressed");
  assert.equal(formatRemainingEta(5_000_000, 10_000_000, 2_000_000, "muxing"), "", "Post-download muxing phase must not show download ETA");
  assert.equal(formatRemainingEta(5_000_000, 10_000_000, 2_000_000, "saving"), "");
});

test("SidePanelDownloads renders percent & honest ETA and exposes Retry All Failed button only for >=2 retryable failed tasks", () => {
  const tasks = [
    {
      taskId: "t-dl-exact",
      title: "B站长视频",
      platform: "bilibili",
      filename: "bili_long.mp4",
      status: "downloading",
      statusText: "正在下载音视频轨道...",
      percent: 50,
      loaded: 50_000_000,
      total: 100_000_000,
      speed: 2_500_000,
      createdAt: 4000,
      updatedAt: 4000,
    },
    {
      taskId: "t-dl-unknown",
      title: "未知总大小图集ZIP",
      platform: "xiaohongshu",
      filename: "album.zip",
      status: "downloading",
      statusText: "正在收集打包文件 2/9...",
      percent: 22,
      loaded: 4_000_000,
      total: 0,
      speed: 1_500_000,
      createdAt: 3500,
      updatedAt: 3500,
    },
    {
      taskId: "t-yt-pct",
      title: "YouTube 4K",
      platform: "youtube",
      filename: "yt_4k.mp4",
      status: "downloading",
      statusText: "YouTube 分块并发下载中（63%）...",
      percent: 63,
      loaded: 63_000_000,
      total: 100_000_000,
      speed: 5_000_000,
      createdAt: 3000,
      updatedAt: 3000,
    },
    {
      taskId: "t-fail-1",
      title: "失败1",
      platform: "douyin",
      filename: "f1.mp4",
      status: "failed",
      statusText: "下载失败",
      error: "网络中断",
      percent: 0,
      loaded: 0,
      total: 0,
      speed: 0,
      createdAt: 2000,
      updatedAt: 2000,
    },
    {
      taskId: "t-fail-unwhitelisted",
      title: "白名单拦截",
      platform: "unknown",
      filename: "blocked.mp4",
      status: "failed",
      statusText: "未授权媒体域名",
      error: "域名未在白名单",
      unwhitelistedHost: "evil.example",
      percent: 0,
      loaded: 0,
      total: 0,
      speed: 0,
      createdAt: 1500,
      updatedAt: 1500,
    },
  ];

  // With only 1 retryable failed task (+ 1 unwhitelisted non-retryable), Retry All button must NOT appear
  const emitted = [];
  const tree1 = mountSfcTree(SidePanelDownloads, {
    tasks,
    expanded: true,
    onRetryAllFailed: (ids) => emitted.push(ids),
  });
  try {
    assert.equal(
      tree1.findAll((n) => n.props?.["data-testid"] === "retry-all-failed-btn").length,
      0,
      "Must not show Retry All Failed when < 2 retryable failed tasks exist",
    );
    const pctNodes = tree1.findAll((n) => n.props?.["data-testid"] === "task-percent");
    assert.deepEqual(
      pctNodes.map((n) => tree1.textOf(n).trim()),
      ["50%", "22%"],
      "Active tasks without % in statusText show percent; YouTube task with embedded % is not duplicated",
    );
    const etaNodes = tree1.findAll((n) => n.props?.["data-testid"] === "task-eta");
    assert.deepEqual(
      etaNodes.map((n) => tree1.textOf(n).trim()),
      ["· 剩余 20 秒", "· 剩余 8 秒"],
      "Only exact-total active downloads show ETA; unknown-total task omits ETA",
    );
  } finally {
    tree1.unmount();
  }

  // Add a 2nd retryable failed task -> Retry All Failed button appears and emits strictly the 2 retryable IDs
  const tasks2 = [
    ...tasks,
    {
      taskId: "t-fail-2",
      title: "失败2",
      platform: "bilibili",
      filename: "f2.mp4",
      status: "failed",
      statusText: "下载失败",
      error: "签名过期",
      percent: 0,
      loaded: 0,
      total: 0,
      speed: 0,
      createdAt: 1000,
      updatedAt: 1000,
    },
  ];
  const tree2 = mountSfcTree(SidePanelDownloads, {
    tasks: tasks2,
    expanded: true,
    onRetryAllFailed: (ids) => emitted.push(ids),
  });
  try {
    const retryAllBtn = tree2.findAll((n) => n.props?.["data-testid"] === "retry-all-failed-btn")[0];
    assert.ok(retryAllBtn, "Retry All Failed button must appear for >=2 retryable failed tasks");
    assert.match(tree2.textOf(retryAllBtn), /重试失败 \(2\)/);
    retryAllBtn.props.onClick();
    assert.deepEqual(emitted, [["t-fail-1", "t-fail-2"]]);
  } finally {
    tree2.unmount();
  }
});

test("SidePanelApp wires Retry All Failed button in SidePanelDownloads through real background RETRY_TASK flow", async () => {
  const prevChrome = globalThis.chrome;
  const prevDoc = globalThis.document;
  globalThis.document = {
    activeElement: null,
    documentElement: { dataset: {} },
  };
  const sharedLocal = storage.createMemoryStorageArea();
  await sharedLocal.set({
    [taskHistoryMod.TASK_HISTORY_STORAGE_KEY]: [
      {
        taskId: "fail-a",
        title: "失败作品 A",
        platform: "douyin",
        filename: "DokiTool/fail_a.mp4",
        status: "failed",
        statusText: "链接已过期",
        total: 4096,
        createdAt: 1000,
        updatedAt: 1100,
        sourcePageUrl: "https://www.douyin.com/video/7704056737233449001",
        itemId: "p1",
      },
      {
        taskId: "fail-b",
        title: "失败作品 B",
        platform: "douyin",
        filename: "DokiTool/fail_b.mp4",
        status: "failed",
        statusText: "连接中断",
        total: 4096,
        createdAt: 2000,
        updatedAt: 2100,
        sourcePageUrl: "https://www.douyin.com/video/7704056737233449002",
        itemId: "p1",
      },
      {
        taskId: "fail-noretry",
        title: "无源页失败",
        platform: "unknown",
        filename: "unsupported",
        status: "failed",
        statusText: "不支持的链接",
        createdAt: 500,
        updatedAt: 500,
      },
    ],
  });

  let offscreenListenerAttached = false;
  const env = createMockMv3Environment({
    localArea: sharedLocal,
    autoCompleteDownloads: true,
    spawnOffscreenHook: () => {
      if (offscreenListenerAttached) return;
      offscreenListenerAttached = true;
      env.chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg?.type === "OFFSCREEN_PING") {
          sendResponse({ ok: true, data: { ready: true, activeTaskCount: 0, pendingBlobCount: 0 } });
          return true;
        }
        if (msg?.type === "OFFSCREEN_START_TASK") {
          sendResponse({ ok: true, data: { accepted: true } });
          void env.chrome.runtime.sendMessage({
            type: "HANDOFF_BLOB_DOWNLOAD",
            taskId: msg.taskId,
            blobUrl: `blob:chrome-extension://${env.chrome.runtime.id}/mock-blob-${msg.taskId}`,
            filename: msg.spec.filename,
            sizeBytes: 4096,
          });
          return true;
        }
        if (msg?.type === "RELEASE_BLOB") {
          sendResponse({ ok: true, data: { released: true } });
          return true;
        }
        return false;
      });
    },
  });

  const retriedUrls = [];
  const bg = backgroundMod.createBackgroundController({
    chrome: env.chrome,
    storage: storage.createExtensionStorage(),
    historyStorage: sharedLocal,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes("/api/parse")) {
        retriedUrls.push(decodeURIComponent(u));
        const isA = u.includes("7704056737233449001");
        const cid = isA ? "7704056737233449001" : "7704056737233449002";
        const videoUrl = `https://v26-web.douyinvod.com/${cid}.mp4`;
        return new Response(
          JSON.stringify({
            schema_version: "1.0",
            code: "OK",
            data: {
              platform: "douyin",
              content_id: cid,
              title: isA ? "失败作品 A" : "失败作品 B",
              source_url: `https://www.douyin.com/video/${cid}`,
              generated_at: "2026-12-01T00:00:00Z",
              items: [
                {
                  id: "p1",
                  index: 1,
                  type: "video",
                  state: "ready",
                  title: isA ? "失败作品 A" : "失败作品 B",
                  default: { variant_id: "v1", source_id: "s1", url: videoUrl },
                  variants: [
                    {
                      id: "v1",
                      state: "ready",
                      label: "720p",
                      metadata: {
                        width: 1280,
                        height: 720,
                        has_audio: true,
                        container: "mp4",
                        extension: "mp4",
                        mime_type: "video/mp4",
                      },
                      delivery: {
                        kind: "file",
                        sources: [
                          {
                            id: "s1",
                            url: videoUrl,
                            size_bytes: 4096,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${u}`);
    },
  });
  await bg.init();
  const rawSendMessage = env.chrome.runtime.sendMessage.bind(env.chrome.runtime);
  env.chrome.runtime.sendMessage = (msg, cb) => {
    const p = rawSendMessage(msg);
    if (typeof cb === "function") {
      p.then((res) => cb(res));
      return undefined;
    }
    return p;
  };
  globalThis.chrome = env.chrome;

  const view = mountSfcTree(SidePanelApp);
  try {
    await new Promise((r) => setTimeout(r, 15));
    await view.flush(30);
    const retryAllBtn = view.findAll((n) => n.props?.["data-testid"] === "retry-all-failed-btn")[0];
    assert.ok(retryAllBtn, "SidePanelApp must surface Retry All Failed button for 2 retryable failed tasks");
    assert.match(view.textOf(retryAllBtn), /重试失败 \(2\)/);

    await view.fire(retryAllBtn, "onClick");
    await new Promise((r) => setTimeout(r, 25));
    await bg.waitForIdle();
    await view.flush(30);

    assert.equal(retriedUrls.length, 2, "Both retryable failed tasks must trigger re-parse & retry");
    assert.ok(retriedUrls.some((u) => u.includes("7704056737233449001")));
    assert.ok(retriedUrls.some((u) => u.includes("7704056737233449002")));

    const snap = await bg.getSnapshot();
    assert.equal(snap.tasks.find((t) => t.taskId === "fail-a")?.status, "completed");
    assert.equal(snap.tasks.find((t) => t.taskId === "fail-b")?.status, "completed");
    assert.equal(snap.tasks.find((t) => t.taskId === "fail-noretry")?.status, "failed");
  } finally {
    view.unmount();
    bg.dispose();
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
