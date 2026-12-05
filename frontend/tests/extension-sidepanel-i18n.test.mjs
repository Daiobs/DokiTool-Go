import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FRONTEND_DIR,
  loadExtensionFlowModules,
  loadSidePanelSfc,
  mountSfcTree,
  buildSampleBilibiliDashMedia,
  createOwnerStatsFixture,
} from "./helpers/extensionDownloadFlowHarness.mjs";

const CJK_RE = /[\u4e00-\u9fff]/;

function visibleTextOf(node, skipPredicate = null) {
  if (!node || node.type === "#comment") return "";
  if (skipPredicate && skipPredicate(node)) return "";
  return [
    node.text || "",
    ...(node.children || []).map((c) => visibleTextOf(c, skipPredicate)),
  ].join("");
}

function isAutonymLocaleControl(node) {
  const testId = node?.props?.["data-testid"];
  return (
    testId === "header-locale-btn" ||
    testId === "settings-locale-radiogroup"
  );
}

let storage;
let sidePanelHost;
let uiTargetHelpers;
let i18nMod;
let resultModelMod;
let SidePanelHeader;
let SidePanelSettings;
let SidePanelDownloads;
let SidePanelBatchQueue;
let SidePanelSubtitlePanel;
let SidePanelResult;
let SidePanelApp;

before(async () => {
  ({ storage, sidePanelHostMod: sidePanelHost, uiTargetHelpersMod: uiTargetHelpers } =
    await loadExtensionFlowModules());
  i18nMod = await import("../src/extension/i18n.ts");
  resultModelMod = await import("../src/extension/sidePanelResultModel.ts");
  SidePanelHeader = await loadSidePanelSfc(
    "../src/extension/components/SidePanelHeader.vue",
  );
  SidePanelSettings = await loadSidePanelSfc(
    "../src/extension/components/SidePanelSettings.vue",
  );
  SidePanelDownloads = await loadSidePanelSfc(
    "../src/extension/components/SidePanelDownloads.vue",
  );
  SidePanelBatchQueue = await loadSidePanelSfc(
    "../src/extension/components/SidePanelBatchQueue.vue",
  );
  SidePanelSubtitlePanel = await loadSidePanelSfc(
    "../src/extension/components/SidePanelSubtitlePanel.vue",
  );
  SidePanelResult = await loadSidePanelSfc(
    "../src/extension/components/SidePanelResult.vue",
  );
  SidePanelApp = await loadSidePanelSfc("../src/extension/SidePanelApp.vue");
});

beforeEach(() => {
  storage.resetInMemoryExtensionStorage();
});

test("SidePanel i18n storage defaults, persistence, migration fallback, and auto browser detection", async () => {
  const localArea = storage.createMemoryStorageArea();
  const extStorage = storage.createExtensionStorage({ local: localArea });

  assert.equal(storage.DEFAULT_EXTENSION_SETTINGS.locale, "auto");
  assert.equal(storage.isExtensionLocaleMode("auto"), true);
  assert.equal(storage.isExtensionLocaleMode("zh-CN"), true);
  assert.equal(storage.isExtensionLocaleMode("en"), true);
  assert.equal(storage.isExtensionLocaleMode("fr"), false);
  assert.equal(storage.normalizeExtensionLocaleMode("invalid"), "auto");

  const initial = await extStorage.getSettings();
  assert.equal(initial.locale, "auto");

  for (const mode of ["en", "zh-CN", "auto"]) {
    const saved = await extStorage.updateSettings({ locale: mode });
    assert.equal(saved.locale, mode);
    const reloaded = await extStorage.getSettings();
    assert.equal(reloaded.locale, mode);
  }

  // Corrupt or missing stored locale migrates safely to "auto" without losing other fields
  await localArea.set({
    [storage.STORAGE_KEYS.SETTINGS]: {
      apiBaseUrl: "https://snap.dokitool.com",
      bearerToken: "doki_keep_me",
      theme: "dark",
      locale: "bogus",
    },
  });
  const migrated = await extStorage.getSettings();
  assert.equal(migrated.locale, "auto");
  assert.equal(migrated.bearerToken, "doki_keep_me");
  assert.equal(migrated.theme, "dark");

  // Auto browser language resolution matrix
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("auto", "zh-CN"), "zh-CN");
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("auto", "zh-TW"), "zh-CN");
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("auto", "zh_HK"), "zh-CN");
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("auto", "en-US"), "en");
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("auto", "en"), "en");
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("auto", "ja-JP"), "en");
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("auto", ""), "zh-CN");
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("en", "zh-CN"), "en");
  assert.equal(i18nMod.resolveEffectiveExtensionLocale("zh-CN", "en-US"), "zh-CN");

  // applyExtensionLocale syncs document.documentElement.lang, document.title, and localStorage cache
  const origDoc = globalThis.document;
  const origLs = globalThis.localStorage;
  const store = new Map();
  const fakeDoc = { documentElement: { lang: "zh-CN" }, title: "" };
  const fakeLs = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  try {
    globalThis.document = fakeDoc;
    globalThis.localStorage = fakeLs;

    const effEn = sidePanelHost.applyExtensionLocale("en");
    assert.equal(effEn, "en");
    assert.equal(fakeDoc.documentElement.lang, "en");
    assert.equal(fakeDoc.title, "DokiTool Media Downloader");
    assert.equal(
      store.get(sidePanelHost.EXTENSION_LOCALE_CACHE_KEY),
      "en",
    );
    assert.equal(sidePanelHost.readCachedExtensionLocale(), "en");

    // Reset DOM and confirm boot helper restores cached "en"
    fakeDoc.documentElement.lang = "zh-CN";
    fakeDoc.title = "";
    assert.equal(sidePanelHost.applyCachedExtensionLocale(), "en");
    assert.equal(fakeDoc.documentElement.lang, "en");
    assert.equal(fakeDoc.title, "DokiTool Media Downloader");

    // Preview without persisting cache keeps cached value untouched
    const previewZh = sidePanelHost.applyExtensionLocale("zh-CN", {
      persistCache: false,
    });
    assert.equal(previewZh, "zh-CN");
    assert.equal(fakeDoc.documentElement.lang, "zh-CN");
    assert.equal(sidePanelHost.readCachedExtensionLocale(), "en");
  } finally {
    globalThis.document = origDoc;
    globalThis.localStorage = origLs;
  }
});

test("SidePanel i18n dynamic translators cover statuses, errors, warnings, bidirectional ZH<->EN, and preserve unknown upstream diagnostics", () => {
  // Platform labels
  assert.equal(i18nMod.localizeExtensionPlatformLabel("bilibili", "en"), "Bilibili");
  assert.equal(i18nMod.localizeExtensionPlatformLabel("抖音", "en"), "Douyin");
  assert.equal(i18nMod.localizeExtensionPlatformLabel("小红书", "en"), "Xiaohongshu");
  assert.equal(i18nMod.localizeExtensionPlatformLabel("抖音", "zh-CN"), "抖音");

  // Status text translations (exact + regex parameterized)
  const statusSamples = [
    ["排队中...", "Queued…"],
    ["正在流式下载...", "Streaming download…"],
    ["无损合流中...", "Muxing losslessly…"],
    ["正在交接浏览器落盘...", "Handing off to Chrome…"],
    ["已完成", "Completed"],
    ["已取消", "Cancelled"],
    ["后台休眠中断，点击重试将重新解析", "Interrupted by browser sleep — retry to re-parse"],
    ["正在下载分片 3/12...", "Downloading segment 3/12…"],
    ["正在流式写入打包文件 4/9...", "Packing file 4/9…"],
    ["备用线路 2/3 下载中...", "Downloading via mirror 2/3…"],
    ["YouTube 分块并发下载中（68%）...", "Downloading YouTube chunks (68%)…"],
    ["等待 5 秒后重试...", "Retrying in 5s…"],
  ];
  for (const [zh, expected] of statusSamples) {
    const out = i18nMod.localizeExtensionTaskStatusText(zh, "en");
    assert.equal(out, expected);
    assert.equal(CJK_RE.test(out), false, `CJK leak in statusText: ${out}`);
    assert.equal(i18nMod.localizeExtensionTaskStatusText(zh, "zh-CN"), zh);
  }

  // Parse stage translations
  assert.equal(
    i18nMod.localizeExtensionParseStageText("正在解密高画质签名 (3/3)…", "en"),
    "Decoding high-quality streams (3/3)…",
  );
  assert.equal(
    i18nMod.localizeExtensionParseStageText("正在通过扩展协同解析 TikTok 页面...", "en"),
    "Co-parsing TikTok page via extension…",
  );

  // Known error translations + HTTP/byte preservation + ZIP eligibility reasons
  assert.equal(
    i18nMod.localizeExtensionError("当前凭据无权访问该平台", "en"),
    "Your current credentials do not have access to this platform.",
  );
  assert.equal(
    i18nMod.localizeExtensionError("视频轨返回 HTTP 403", "en"),
    "Video track returned HTTP 403.",
  );
  assert.equal(
    i18nMod.localizeExtensionError("媒体源下载字节数不完整（1024 / 4096）", "en"),
    "Media source download incomplete (1024 / 4096 bytes).",
  );
  assert.equal(
    i18nMod.localizeExtensionError("浏览器保存中断（NETWORK_FAILED）", "en"),
    "Browser save interrupted (NETWORK_FAILED).",
  );
  const zipReasonEn = i18nMod.localizeExtensionError(
    "DASH 音视频分离流需使用「存子文件夹」逐集无损合流（零内存上限）",
    "en",
  );
  assert.equal(CJK_RE.test(zipReasonEn), false);
  assert.match(zipReasonEn, /Subfolder/i);

  // Bidirectional EN -> ZH for known structured messages
  assert.equal(
    i18nMod.localizeExtensionError(
      "Your current credentials do not have access to this platform.",
      "zh-CN",
    ),
    "当前凭据无权访问该平台",
  );
  assert.equal(
    i18nMod.localizeExtensionError(
      "Authentication credentials are invalid.",
      "zh-CN",
    ),
    "认证凭据无效",
  );

  // Unknown upstream diagnostic strings MUST be preserved verbatim in both locales!
  const upstreamDiag = "Upstream CDN error 0x992F: custom-edge-node-sg04 rejected handshake";
  assert.equal(i18nMod.localizeExtensionError(upstreamDiag, "en"), upstreamDiag);
  assert.equal(i18nMod.localizeExtensionError(upstreamDiag, "zh-CN"), upstreamDiag);
  const upstreamZhDiag = "上游自定义诊断：区域节点 42 临时维护";
  assert.equal(i18nMod.localizeExtensionError(upstreamZhDiag, "en"), upstreamZhDiag);

  // Filename warning translation
  const fnWarnEn = i18nMod.localizeExtensionFilenameWarning(
    "检测到其他下载类扩展改写了保存文件名，建议开启「下载时询问保存位置」或停用冲突扩展。",
    "en",
  );
  assert.equal(CJK_RE.test(fnWarnEn), false);
  assert.match(fnWarnEn, /Ask where to save each file/);

  // Pure result model helpers in EN
  const lpOpts = resultModelMod.getLivePhotoFilterOptions("en");
  assert.deepEqual(
    lpOpts.map((o) => o.label),
    ["Video + Cover", "Motion only", "Cover only"],
  );
  assert.equal(resultModelMod.formatQualityPreferenceLabel("best", "en"), "Best quality");
  assert.equal(
    resultModelMod.resolveDirectCopyButtonTitle(true, "en"),
    "Split video/audio streams require lossless muxing via extension",
  );
});

test("SidePanelHeader, SidePanelSettings, SidePanelDownloads, SidePanelBatchQueue, SidePanelSubtitlePanel, and SidePanelResult render cleanly in EN without CJK leaks", async () => {
  const baseSettings = {
    ...storage.DEFAULT_EXTENSION_SETTINGS,
    locale: "en",
  };

  // 1) SidePanelHeader in EN + toggle-locale emit
  let headerToggled = 0;
  const headerTree = mountSfcTree(
    SidePanelHeader,
    {
      mode: "single",
      settings: baseSettings,
      connection: null,
      batchUrlCount: 3,
      ownerConfirmed: false,
      initialStateReady: true,
      locale: "en",
    },
    { onToggleLocale: () => { headerToggled += 1; } },
  );
  await headerTree.flush();
  const headerTextNoAutonym = visibleTextOf(headerTree.root, isAutonymLocaleControl);
  assert.equal(CJK_RE.test(headerTextNoAutonym), false, `Header EN CJK leak: ${headerTextNoAutonym}`);
  assert.match(headerTextNoAutonym, /Anon/);
  assert.match(headerTextNoAutonym, /Single/);
  assert.match(headerTextNoAutonym, /Batch/);
  assert.match(headerTextNoAutonym, /Follow tab/);
  const localeBtn = headerTree.findAll(
    (n) => n.props?.["data-testid"] === "header-locale-btn",
  )[0];
  assert.equal(visibleTextOf(localeBtn).trim(), "中");
  await headerTree.fire(localeBtn, "onClick");
  assert.equal(headerToggled, 1);
  headerTree.unmount();

  // 2) SidePanelSettings in EN: language radiogroup, live preview, cancel restore
  const previewEvents = [];
  let settingsClosed = 0;
  const settingsTree = mountSfcTree(
    SidePanelSettings,
    {
      open: true,
      settings: baseSettings,
      connection: {
        ok: true,
        status: 200,
        authMode: "anonymous",
        platformCount: 16,
        message: "OK",
      },
      locale: "en",
    },
    {
      onPreviewLocale: (val) => previewEvents.push(val),
      onClose: () => { settingsClosed += 1; },
    },
  );
  await settingsTree.flush();
  const settingsTextNoAutonym = visibleTextOf(settingsTree.root, isAutonymLocaleControl);
  assert.equal(
    CJK_RE.test(settingsTextNoAutonym),
    false,
    `Settings EN CJK leak: ${settingsTextNoAutonym}`,
  );
  assert.match(settingsTextNoAutonym, /Settings & Auth/);
  assert.match(settingsTextNoAutonym, /Language/);
  assert.match(settingsTextNoAutonym, /Save/);
  const zhRadio = settingsTree.findAll(
    (n) => n.props?.["data-locale-choice"] === "zh-CN",
  )[0];
  await settingsTree.fire(zhRadio, "onClick");
  assert.equal(previewEvents.at(-1), "zh-CN");
  assert.match(visibleTextOf(settingsTree.root), /设置与专属鉴权/);
  // Cancel restores locale preview to null
  const closeBtn = settingsTree.findAll(
    (n) => n.type === "button" && visibleTextOf(n).trim() === "取消",
  )[0];
  await settingsTree.fire(closeBtn, "onClick");
  assert.equal(settingsClosed, 1);
  assert.equal(previewEvents.at(-1), null);
  settingsTree.unmount();

  // 3) SidePanelDownloads in EN with active + failed + completed history + honest ETA
  const now = Date.now();
  const sampleTasks = [
    {
      taskId: "t-active-1",
      title: "Sample 4K Clip",
      platform: "youtube",
      filename: "DokiTool/sample-1.mp4",
      status: "downloading",
      statusText: "正在流式下载...",
      loaded: 20 * 1024 * 1024,
      total: 100 * 1024 * 1024,
      totalIsExact: true,
      percent: 20,
      speed: 1 * 1024 * 1024,
      createdAt: now - 10_000,
      updatedAt: now,
    },
    {
      taskId: "t-active-2",
      title: "Sample Bili Clip",
      platform: "bilibili",
      filename: "DokiTool/sample-2.mp4",
      status: "muxing",
      statusText: "无损合流中...",
      loaded: 50 * 1024 * 1024,
      total: 50 * 1024 * 1024,
      totalIsExact: true,
      percent: 96,
      speed: 0,
      createdAt: now - 9_000,
      updatedAt: now,
    },
    {
      taskId: "t-fail-1",
      title: "Expired Clip A",
      platform: "douyin",
      filename: "DokiTool/fail-1.mp4",
      status: "failed",
      statusText: "下载失败",
      error: "媒体源签名链接已过期（HTTP 403）",
      loaded: 0,
      total: 0,
      percent: 0,
      speed: 0,
      canRetry: true,
      sourcePageUrl: "https://www.douyin.com/video/123",
      createdAt: now - 8_000,
      updatedAt: now,
    },
    {
      taskId: "t-fail-2",
      title: "Restored Sleep Clip",
      platform: "xiaohongshu",
      filename: "DokiTool/fail-2.mp4",
      status: "failed",
      statusText: "后台休眠中断，点击重试将重新解析",
      error: "后台休眠中断，点击重试将重新解析",
      persistedFromHistory: true,
      canRetry: true,
      loaded: 0,
      total: 0,
      percent: 0,
      speed: 0,
      sourcePageUrl: "https://www.xiaohongshu.com/explore/456",
      createdAt: now - 7_000,
      updatedAt: now,
    },
    {
      taskId: "t-done-1",
      title: "Finished Video",
      platform: "tiktok",
      filename: "DokiTool/done-1.mp4",
      status: "completed",
      statusText: "已完成",
      filenameWarning:
        "检测到其他下载类扩展改写了保存文件名，建议开启「下载时询问保存位置」或停用冲突扩展。",
      persistedFromHistory: true,
      chromeDownloadId: 77,
      loaded: 5 * 1024 * 1024,
      total: 5 * 1024 * 1024,
      percent: 100,
      speed: 0,
      createdAt: now - 6_000,
      updatedAt: now,
    },
  ];
  const dlTree = mountSfcTree(SidePanelDownloads, {
    tasks: sampleTasks,
    expanded: true,
    locale: "en",
  });
  await dlTree.flush();
  const dlText = visibleTextOf(dlTree.root);
  assert.equal(CJK_RE.test(dlText), false, `Downloads EN CJK leak: ${dlText}`);
  assert.match(dlText, /Cancel all/);
  assert.match(dlText, /Retry failed \(2\)/);
  assert.match(dlText, /Clear/);
  assert.match(dlText, /Streaming download/);
  assert.match(dlText, /Muxing losslessly/);
  assert.match(dlText, /left/);
  assert.match(dlText, /History/);
  assert.match(dlText, /Show folder/);
  assert.match(dlText, /Media source signed link expired \(HTTP 403\)/);
  assert.match(dlText, /Ask where to save each file/);
  dlTree.unmount();

  // 4) SidePanelBatchQueue in EN
  const batchTree = mountSfcTree(SidePanelBatchQueue, {
    modelValue:
      "https://www.douyin.com/video/7123456789012345678\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ",
    settings: baseSettings,
    tasks: [],
    activeBatchGroupId: "",
    submitting: false,
    locale: "en",
  });
  await batchTree.flush();
  const batchText = visibleTextOf(batchTree.root);
  assert.equal(CJK_RE.test(batchText), false, `BatchQueue EN CJK leak: ${batchText}`);
  assert.match(batchText, /2 valid links/);
  assert.match(batchText, /Douyin ×1/);
  assert.match(batchText, /YouTube ×1/);
  assert.match(batchText, /Parse & download all \(2\)/);
  batchTree.unmount();

  // 5) SidePanelSubtitlePanel in EN
  const mediaWithSubs = {
    schema_version: "1.0",
    platform: "youtube",
    content_id: "sub_en_demo",
    title: "Demo Video",
    source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    items: [],
    attachments: [
      {
        id: "sub-en",
        role: "subtitle",
        title: "English",
        language: "en",
        track_kind: "manual",
        resource: {
          id: "r-sub-en",
          role: "subtitle",
          metadata: { format: "vtt" },
          delivery: {
            kind: "file",
            sources: [
              {
                id: "s-sub-en",
                url: "https://www.youtube.com/api/timedtext?v=abc&lang=en",
                access: "direct",
              },
            ],
          },
        },
      },
      {
        id: "sub-ext",
        role: "subtitle",
        title: "External Track",
        language: "ja",
        track_kind: "auto",
        resource: {
          id: "r-sub-ext",
          role: "subtitle",
          metadata: { format: "srt" },
          delivery: {
            kind: "file",
            sources: [
              {
                id: "s-sub-ext",
                url: "https://unlisted.example.org/subs/ja.srt",
                access: "direct",
              },
            ],
          },
        },
      },
    ],
  };
  const subTree = mountSfcTree(SidePanelSubtitlePanel, {
    media: mediaWithSubs,
    apiOrigin: "https://snap.dokitool.com",
    locale: "en",
  });
  await subTree.flush();
  const subText = visibleTextOf(subTree.root);
  assert.equal(CJK_RE.test(subText), false, `SubtitlePanel EN CJK leak: ${subText}`);
  assert.match(subText, /Subtitles/);
  assert.match(subText, /2 tracks/);
  assert.match(subText, /Manual/);
  assert.match(subText, /Auto/);
  assert.match(subText, /External/);
  assert.match(subText, /Copy link/);
  subTree.unmount();

  // 6) SidePanelResult in EN (Bilibili DASH sample with English title)
  const biliMedia = buildSampleBilibiliDashMedia();
  biliMedia.title = "Bilibili 1080P Sample";
  biliMedia.items[0].title = "Bilibili 1080P Sample";
  const resTree = mountSfcTree(SidePanelResult, {
    media: biliMedia,
    workFingerprint: "bili-sample-1",
    isSaved: true,
    settings: baseSettings,
    resolvingItemIds: new Set(),
    locale: "en",
  });
  await resTree.flush();
  const resText = visibleTextOf(resTree.root);
  assert.equal(CJK_RE.test(resText), false, `Result EN CJK leak: ${resText}`);
  assert.match(resText, /Bilibili/);
  assert.match(resText, /Saved/);
  assert.match(resText, /Refresh/);
  assert.match(resText, /Quality & Audio Tracks/);
  assert.match(resText, /Preset: Best quality/);
  resTree.unmount();
});

test("SidePanelApp live switches ZH <-> EN via header toggle, persists UPDATE_SETTINGS, and translates parse errors bidirectionally", async () => {
  const origChrome = globalThis.chrome;
  const origDoc = globalThis.document;
  const origLs = globalThis.localStorage;
  const lsStore = new Map();
  const sentRequests = [];
  const fakeDoc = { documentElement: { lang: "zh-CN" }, title: "" };
  const fakeLs = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
  };

  let currentSettings = {
    ...storage.DEFAULT_EXTENSION_SETTINGS,
    bearerToken: "doki_owner_demo",
    locale: "en",
  };
  let nextParseError = {
    ok: false,
    error: "当前凭据无权访问该平台",
    code: "PLATFORM_FORBIDDEN",
    status: 401,
  };

  globalThis.document = fakeDoc;
  globalThis.localStorage = fakeLs;
  globalThis.chrome = {
    runtime: {
      sendMessage(req, cb) {
        sentRequests.push(req);
        if (req.type === "GET_INITIAL_STATE") {
          cb({
            ok: true,
            data: {
              settings: { ...currentSettings },
              connection: null,
              tabSync: null,
              tasks: [],
              savedWorkFingerprints: [],
              pendingIntent: null,
            },
          });
          return;
        }
        if (req.type === "FETCH_OWNER_STATS") {
          cb({
            ok: true,
            data: {
              stats: createOwnerStatsFixture(),
              fetchedAt: Date.now(),
            },
          });
          return;
        }
        if (req.type === "UPDATE_SETTINGS") {
          currentSettings = { ...currentSettings, ...req.patch };
          cb({ ok: true, data: { settings: { ...currentSettings } } });
          return;
        }
        if (req.type === "PARSE_URL") {
          cb(nextParseError);
          return;
        }
        cb({ ok: true, data: {} });
      },
      connect() {
        return {
          onMessage: { addListener() {}, removeListener() {} },
          onDisconnect: { addListener() {}, removeListener() {} },
          disconnect() {},
        };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
  };

  const tree = mountSfcTree(SidePanelApp, {});
  try {
    await tree.flush();
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();

    // Mounted in EN: owner pill, empty guide, and header have zero CJK
    const enBootText = visibleTextOf(tree.root, isAutonymLocaleControl);
    assert.equal(CJK_RE.test(enBootText), false, `SidePanelApp EN boot CJK leak: ${enBootText}`);
    assert.match(enBootText, /Today \d+/);
    assert.match(enBootText, /Monitor/);
    assert.match(enBootText, /Fast media collector ready/);
    assert.equal(fakeDoc.documentElement.lang, "en");

    // Trigger parse failure in EN mode -> error message & guidance both in EN
    const urlInput = tree.findAll((n) => n.type === "input")[0];
    urlInput.getRootNode = () => ({ activeElement: null });
    urlInput.value = "https://www.bilibili.com/video/BV1xx411c7mD";
    urlInput.dispatchEvent({ type: "input", target: urlInput });
    await tree.flush();
    const form = tree.findAll((n) => n.type === "form")[0];
    await tree.fire(form, "onSubmit", { preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();

    const parseReq = sentRequests.find((r) => r.type === "PARSE_URL");
    assert.equal(parseReq?.locale, "en");
    const errTextEn = visibleTextOf(tree.root, isAutonymLocaleControl);
    assert.equal(CJK_RE.test(errTextEn), false, `SidePanelApp EN error CJK leak: ${errTextEn}`);
    assert.match(errTextEn, /Your current credentials do not have access to this platform/);
    assert.match(errTextEn, /Check credentials/);

    // Live switch EN -> ZH via header button
    const localeBtn = tree.findAll(
      (n) => n.props?.["data-testid"] === "header-locale-btn",
    )[0];
    await tree.fire(localeBtn, "onClick");
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();

    const updateZh = sentRequests.find(
      (r) => r.type === "UPDATE_SETTINGS" && r.patch?.locale === "zh-CN",
    );
    assert.ok(updateZh, "Expected UPDATE_SETTINGS with locale zh-CN");
    assert.equal(fakeDoc.documentElement.lang, "zh-CN");
    const errTextZh = visibleTextOf(tree.root);
    assert.match(errTextZh, /当前凭据无权访问该平台/);
    assert.match(errTextZh, /检查凭据设置/);
    assert.match(errTextZh, /解析监控大盘/);

    // Live switch ZH -> EN again via header button
    await tree.fire(localeBtn, "onClick");
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();

    const updateEn = sentRequests.find(
      (r) => r.type === "UPDATE_SETTINGS" && r.patch?.locale === "en",
    );
    assert.ok(updateEn, "Expected UPDATE_SETTINGS with locale en");
    assert.equal(fakeDoc.documentElement.lang, "en");
    assert.match(
      visibleTextOf(tree.root, isAutonymLocaleControl),
      /Your current credentials do not have access to this platform/,
    );
  } finally {
    tree.unmount();
    globalThis.chrome = origChrome;
    globalThis.document = origDoc;
    globalThis.localStorage = origLs;
  }
});

test("SidePanelApp rapid header locale toggles coalesce safely without flicker, stale-snapshot overwrite, or stale-error rollback", async () => {
  const origChrome = globalThis.chrome;
  const origDoc = globalThis.document;
  const origLs = globalThis.localStorage;
  const lsStore = new Map();
  const fakeDoc = { documentElement: { lang: "zh-CN" }, title: "" };
  const fakeLs = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
  };

  let currentSettings = {
    ...storage.DEFAULT_EXTENSION_SETTINGS,
    locale: "en",
  };
  let portListener = null;
  const pendingUpdates = [];

  globalThis.document = fakeDoc;
  globalThis.localStorage = fakeLs;
  globalThis.chrome = {
    runtime: {
      sendMessage(req, cb) {
        if (req.type === "GET_INITIAL_STATE") {
          cb({
            ok: true,
            data: {
              settings: { ...currentSettings },
              connection: null,
              tabSync: null,
              tasks: [],
              savedWorkFingerprints: [],
              pendingIntent: null,
            },
          });
          return;
        }
        if (req.type === "UPDATE_SETTINGS") {
          pendingUpdates.push({ patch: { ...req.patch }, resolve: cb });
          return;
        }
        cb({ ok: true, data: {} });
      },
      connect() {
        return {
          onMessage: {
            addListener(fn) {
              portListener = fn;
            },
            removeListener() {},
          },
          onDisconnect: { addListener() {}, removeListener() {} },
          disconnect() {},
        };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
  };

  const tree = mountSfcTree(SidePanelApp, {});
  try {
    await tree.flush();
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();
    assert.equal(fakeDoc.documentElement.lang, "en");

    const localeBtn = tree.findAll(
      (n) => n.props?.["data-testid"] === "header-locale-btn",
    )[0];

    // Rapid double click: EN -> ZH -> EN while first UPDATE_SETTINGS is still pending
    await tree.fire(localeBtn, "onClick");
    assert.equal(fakeDoc.documentElement.lang, "zh-CN");
    assert.equal(pendingUpdates.length, 1);
    assert.equal(pendingUpdates[0].patch.locale, "zh-CN");

    await tree.fire(localeBtn, "onClick");
    assert.equal(fakeDoc.documentElement.lang, "en");
    // Serialized coalescing: second click queues instead of racing concurrently
    assert.equal(pendingUpdates.length, 1);

    // Stale STATE_SNAPSHOT broadcast from first write arrives mid-flight -> MUST NOT revert UI to zh-CN
    portListener?.({
      type: "STATE_SNAPSHOT",
      snapshot: {
        settings: { ...currentSettings, locale: "zh-CN" },
        connection: null,
        tabSync: null,
        tasks: [],
        savedWorkFingerprints: [],
        pendingIntent: null,
      },
    });
    await tree.flush();
    assert.equal(fakeDoc.documentElement.lang, "en");
    assert.equal(visibleTextOf(localeBtn).trim(), "中");

    // First RPC fails out-of-band while newer "en" click is queued -> no rollback, immediately dispatches "en"
    pendingUpdates.shift().resolve({
      ok: false,
      error: "后台服务通信中断，请重试",
    });
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();
    assert.equal(fakeDoc.documentElement.lang, "en");
    assert.equal(pendingUpdates.length, 1);
    assert.equal(pendingUpdates[0].patch.locale, "en");

    // Second RPC succeeds -> settles cleanly on "en" with zero error toast
    currentSettings = { ...currentSettings, locale: "en" };
    pendingUpdates.shift().resolve({
      ok: true,
      data: { settings: { ...currentSettings } },
    });
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();
    assert.equal(fakeDoc.documentElement.lang, "en");
    assert.equal(visibleTextOf(localeBtn).trim(), "中");
    assert.doesNotMatch(visibleTextOf(tree.root), /Lost connection/);

    // Now test failure of the final toggle: EN -> ZH fails -> rolls back to committed "en"
    await tree.fire(localeBtn, "onClick");
    assert.equal(fakeDoc.documentElement.lang, "zh-CN");
    assert.equal(pendingUpdates.length, 1);
    pendingUpdates.shift().resolve({
      ok: false,
      error: "后台服务通信中断，请重试",
    });
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();
    assert.equal(fakeDoc.documentElement.lang, "en");
    assert.equal(visibleTextOf(localeBtn).trim(), "中");
  } finally {
    tree.unmount();
    globalThis.chrome = origChrome;
    globalThis.document = origDoc;
    globalThis.localStorage = origLs;
  }
});

test("SidePanel i18n architectural guard: i18n.ts is host-pure and only imports pure sharedErrorI18n SSOT", async () => {
  const ts = (await import("typescript")).default;
  const forbiddenIds = new Set([
    "chrome",
    "window",
    "document",
    "localStorage",
    "sessionStorage",
    "navigator",
  ]);
  const allowedI18nImports = new Set(["../core/media/sharedErrorI18n"]);

  function scanHostPurity(relPath, allowedSpecifiers) {
    const src = readFileSync(join(FRONTEND_DIR, relPath), "utf8");
    const sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.Latest, true);
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt)) {
        const spec = ts.isStringLiteral(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text
          : "";
        assert.ok(
          allowedSpecifiers.has(spec),
          `${relPath} has disallowed module import "${spec}"`,
        );
      }
    }
    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      true,
      ts.LanguageVariant.Standard,
      src,
    );
    let token = scanner.scan();
    while (token !== ts.SyntaxKind.EndOfFileToken) {
      if (token === ts.SyntaxKind.Identifier) {
        const name = scanner.getTokenText();
        assert.equal(
          forbiddenIds.has(name),
          false,
          `${relPath} must not reference host global "${name}"`,
        );
      }
      token = scanner.scan();
    }
  }

  scanHostPurity("src/extension/i18n.ts", allowedI18nImports);
  scanHostPurity("src/core/media/sharedErrorI18n.ts", new Set());
});
