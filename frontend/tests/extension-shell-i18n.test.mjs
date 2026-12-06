import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  EXTENSION_DEFAULT_LOCALE,
  EXTENSION_REQUIRED_LOCALES,
  buildExtension,
  createExtensionManifest,
  verifyExtensionDist,
  verifyExtensionZip,
  packageExtensionZip,
} from "../scripts/build-extension.mjs";
import {
  getExtensionContextMenuTitles,
  localizeExtensionError,
  localizeExtensionParseStageText,
  localizeExtensionTaskStatusText,
} from "../src/extension/i18n.ts";
import {
  DEFAULT_ACTION_TITLE,
  DEFAULT_ACTION_TITLE_EN,
  computeActionIndicator,
} from "../src/extension/bg/types.ts";
import { createBackgroundController } from "../src/extension/background.ts";
import { createExtensionStorage } from "../src/extension/storage.ts";
import {
  CONTEXT_MENU_INSPECT_ID,
  CONTEXT_MENU_PARSE_SELECTION_ID,
  CONTEXT_MENU_QUICK_DOWNLOAD_ID,
} from "../src/extension/protocol.ts";
import {
  createMockMv3Environment,
} from "./helpers/extensionDownloadFlowHarness.mjs";

function createInMemoryStorageArea() {
  const store = new Map();
  return {
    async get(keys) {
      if (typeof keys === "string") {
        return store.has(keys) ? { [keys]: store.get(keys) } : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (store.has(k)) out[k] = store.get(k);
        return out;
      }
      return Object.fromEntries(store.entries());
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) store.set(k, v);
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
    },
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");
const CJK_RE = /[\u4e00-\u9fff]/;

test("MV3 manifest uses default_locale + __MSG_*__ display fields with zero security surface change", async () => {
  const manifest = await createExtensionManifest({ devLoopback: false });

  assert.equal(manifest.default_locale, EXTENSION_DEFAULT_LOCALE);
  assert.equal(manifest.name, "__MSG_extName__");
  assert.equal(manifest.short_name, "__MSG_extShortName__");
  assert.equal(manifest.description, "__MSG_extDescription__");
  assert.equal(manifest.action.default_title, "__MSG_actionDefaultTitle__");
  assert.equal(
    manifest.commands["open-dokitool-sidepanel"].description,
    "__MSG_commandOpenSidepanelDesc__",
  );

  // Strict security boundary invariants unchanged
  assert.equal(manifest.content_scripts, undefined);
  assert.deepEqual(manifest.externally_connectable, {
    matches: ["https://snap.dokitool.com/*"],
  });
  assert.equal(
    manifest.content_security_policy.extension_pages,
    "script-src 'self'; object-src 'self';",
  );
  assert.deepEqual(manifest.permissions, [
    "sidePanel",
    "offscreen",
    "downloads",
    "storage",
    "contextMenus",
    "tabs",
    "declarativeNetRequestWithHostAccess",
  ]);
  assert.deepEqual(manifest.optional_host_permissions, [
    "http://127.0.0.1/*",
    "http://localhost/*",
  ]);

  const sidepanelHtml = fs.readFileSync(
    path.join(frontendRoot, "src/extension/sidepanel.html"),
    "utf8",
  );
  assert.ok(
    sidepanelHtml.includes("<title>DokiTool</title>"),
    "sidepanel.html must use brand-neutral initial title before JS locale sync",
  );
  assert.equal(
    CJK_RE.test(sidepanelHtml),
    false,
    "sidepanel.html must not contain hardcoded CJK text",
  );
});

test("buildExtension packages _locales/{en,zh_CN,zh_TW} and fail-closed gates reject tampered locale bundles", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "dokitool-ext-i18n-"));
  try {
    const outDir = path.join(tmpRoot, "dist-ext");
    const zipPath = path.join(tmpRoot, "dokitool-chrome-extension.zip");

    const built = await buildExtension({
      devLoopback: false,
      outDir,
      zipOut: zipPath,
      quiet: true,
    });
    assert.ok(built.zip, "ZIP output must be produced");

    for (const loc of EXTENSION_REQUIRED_LOCALES) {
      const msgPath = path.join(outDir, "_locales", loc, "messages.json");
      assert.ok(fs.existsSync(msgPath), `missing _locales/${loc}/messages.json`);
      const parsed = JSON.parse(await fsp.readFile(msgPath, "utf8"));
      assert.ok(parsed.extName?.message);
      assert.ok(parsed.extDescription?.message);
      assert.ok(parsed.actionDefaultTitle?.message);
      assert.ok(parsed.commandOpenSidepanelDesc?.message);
      if (loc === "en") {
        assert.equal(
          CJK_RE.test(JSON.stringify(parsed)),
          false,
          "_locales/en/messages.json must contain zero CJK characters",
        );
      }
    }

    // Negative 1: stray JS file inside _locales/
    const rogueScript = path.join(outDir, "_locales", "en", "evil.js");
    await fsp.writeFile(rogueScript, "console.log(1);\n", "utf8");
    await assert.rejects(
      () => verifyExtensionDist(outDir, { devLoopback: false }),
      /Forbidden or malformed file inside _locales\//,
    );
    await fsp.rm(rogueScript, { force: true });

    // Negative 2: missing required message key in zh_CN
    const zhPath = path.join(outDir, "_locales", "zh_CN", "messages.json");
    const origZh = await fsp.readFile(zhPath, "utf8");
    const brokenZh = JSON.parse(origZh);
    delete brokenZh.actionDefaultTitle;
    await fsp.writeFile(zhPath, JSON.stringify(brokenZh, null, 2), "utf8");
    await assert.rejects(
      () => verifyExtensionDist(outDir, { devLoopback: false }),
      /missing from _locales\/zh_CN\/messages\.json/,
    );

    // Negative 3: ZIP verifier also rejects tampered locale catalog
    const brokenZip = path.join(tmpRoot, "broken.zip");
    await packageExtensionZip(outDir, brokenZip);
    await assert.rejects(
      () => verifyExtensionZip(brokenZip),
      /missing from _locales\/zh_CN\/messages\.json/,
    );
    await fsp.writeFile(zhPath, origZh, "utf8");

    // Negative 4: CJK leaked into _locales/en/messages.json
    const enPath = path.join(outDir, "_locales", "en", "messages.json");
    const origEn = await fsp.readFile(enPath, "utf8");
    const cjkEn = JSON.parse(origEn);
    cjkEn.actionDefaultTitle.message = "Open 侧边栏";
    await fsp.writeFile(enPath, JSON.stringify(cjkEn, null, 2), "utf8");
    await assert.rejects(
      () => verifyExtensionDist(outDir, { devLoopback: false }),
      /CJK character leaked/,
    );
    await fsp.writeFile(enPath, origEn, "utf8");

    // Negative 5: __MSG_ placeholder inside security-sensitive manifest field
    const manifestPath = path.join(outDir, "manifest.json");
    const origManifest = await fsp.readFile(manifestPath, "utf8");
    const badManifest = JSON.parse(origManifest);
    badManifest.externally_connectable.matches = ["__MSG_extName__"];
    await fsp.writeFile(manifestPath, JSON.stringify(badManifest, null, 2), "utf8");
    await assert.rejects(
      () => verifyExtensionDist(outDir, { devLoopback: false }),
      /forbidden inside security-sensitive manifest fields/,
    );
    await fsp.writeFile(manifestPath, origManifest, "utf8");

    // Restored dist passes cleanly
    await verifyExtensionDist(outDir, { devLoopback: false });
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Background shell localizes context menus, toolbar tooltip & placeholders from chrome.i18n and live UPDATE_SETTINGS", async () => {
  const env = createMockMv3Environment({ uiLanguage: "en-US" });
  const storage = createExtensionStorage({
    local: createInMemoryStorageArea(),
  });
  const bg = createBackgroundController({
    chrome: env.chrome,
    storage,
    badgeProgressThrottleMs: 0,
  });

  try {
    await bg.init();

    // Auto + en-US UI language -> English context menus & toolbar title
    const enMenus = getExtensionContextMenuTitles("en");
    assert.equal(env.createdMenus.length, 3);
    assert.deepEqual(
      env.createdMenus.map((m) => [m.id, m.title]),
      [
        [CONTEXT_MENU_INSPECT_ID, enMenus.inspect],
        [CONTEXT_MENU_QUICK_DOWNLOAD_ID, enMenus.quickDownload],
        [CONTEXT_MENU_PARSE_SELECTION_ID, enMenus.parseSelection],
      ],
    );
    for (const m of env.createdMenus) {
      assert.equal(CJK_RE.test(m.title), false, `EN context menu leaked CJK: ${m.title}`);
    }

    const titleEventsAfterInit = env.badgeHistory.filter((e) => e.kind === "title");
    assert.equal(
      titleEventsAfterInit.at(-1)?.title,
      DEFAULT_ACTION_TITLE_EN,
    );

    // Quick-download unsupported URL in EN -> English placeholder title + failed terminal badge
    env.emitContextMenuClick(
      {
        menuItemId: CONTEXT_MENU_QUICK_DOWNLOAD_ID,
        linkUrl: "http://127.0.0.1/private.mp4",
      },
      { id: 1, windowId: 10, url: "https://example.com/" },
    );
    await bg.waitForIdle();

    const snapEn = await bg.getSnapshot();
    assert.equal(snapEn.tasks[0]?.title, "Unsupported link");
    assert.equal(
      env.badgeHistory.filter((e) => e.kind === "title").at(-1)?.title,
      "DokiTool · A background download failed (click to review or retry)",
    );

    // Switch settings.locale -> zh-CN via SidePanel RPC: updates menus AND refreshes terminal tooltip without clearing "!"
    const sender = {
      id: env.chrome.runtime.id,
      url: `chrome-extension://${env.chrome.runtime.id}/sidepanel.html`,
    };
    const updateResp = await new Promise((resolve) => {
      bg.handleRuntimeMessage(
        { type: "UPDATE_SETTINGS", patch: { locale: "zh-CN" } },
        sender,
        resolve,
      );
    });
    assert.equal(updateResp.ok, true);

    const zhMenus = getExtensionContextMenuTitles("zh-CN");
    assert.deepEqual(
      env.createdMenus.map((m) => [m.id, m.title]),
      [
        [CONTEXT_MENU_INSPECT_ID, zhMenus.inspect],
        [CONTEXT_MENU_QUICK_DOWNLOAD_ID, zhMenus.quickDownload],
        [CONTEXT_MENU_PARSE_SELECTION_ID, zhMenus.parseSelection],
      ],
    );
    assert.equal(
      env.badgeHistory.filter((e) => e.kind === "title").at(-1)?.title,
      "DokiTool · 有后台任务失败（点击打开侧边栏查看或重试）",
    );
    // Terminal "!" badge must remain intact when switching locale
    assert.equal(
      env.badgeHistory.filter((e) => e.kind === "text").at(-1)?.text,
      "!",
    );

    // Switch back to en -> updates menus & terminal tooltip to EN again
    await new Promise((resolve) => {
      bg.handleRuntimeMessage(
        { type: "UPDATE_SETTINGS", patch: { locale: "en" } },
        sender,
        resolve,
      );
    });
    assert.equal(env.createdMenus[0].title, enMenus.inspect);
    assert.equal(
      env.badgeHistory.filter((e) => e.kind === "title").at(-1)?.title,
      "DokiTool · A background download failed (click to review or retry)",
    );
  } finally {
    bg.dispose();
  }
});

test("computeActionIndicator produces zero-CJK English tooltips across all states and preserves Chinese defaults", () => {
  const singleTask = {
    taskId: "t1",
    title: "Demo Clip",
    filename: "demo.mp4",
    platform: "youtube",
    status: "downloading",
    statusText: "",
    percent: 42,
    loaded: 420,
    total: 1000,
    speed: 2_500_000,
    createdAt: 1,
    updatedAt: 1,
  };
  const secondTask = {
    ...singleTask,
    taskId: "t2",
    title: "Episode 2",
    status: "queued",
    percent: 0,
    loaded: 0,
    speed: 0,
  };

  const enStates = [
    computeActionIndicator([], undefined, "en"),
    computeActionIndicator([singleTask], undefined, "en"),
    computeActionIndicator([singleTask, secondTask], undefined, "en"),
    computeActionIndicator([], "completed", "en"),
    computeActionIndicator([], "failed", "en"),
  ];
  for (const state of enStates) {
    assert.equal(CJK_RE.test(state.title), false, `EN tooltip leaked CJK: ${state.title}`);
  }
  assert.equal(enStates[0].title, DEFAULT_ACTION_TITLE_EN);
  assert.match(enStates[1].title, /^DokiTool · Downloading 42% \(2\.5 MB\/s\)\nDemo Clip$/);
  assert.match(enStates[2].title, /^DokiTool · Downloading 2 tasks · Total 21% \(2\.5 MB\/s\)\nCurrent: Demo Clip \(42%\)$/);

  // Default locale remains zh-CN for backward compatibility
  assert.equal(computeActionIndicator([]).title, DEFAULT_ACTION_TITLE);
});

test("i18n.ts translates previously uncovered background statusText, parse stages, and errors cleanly to English", () => {
  const statusSamples = [
    "正在准备 YouTube 音视频下载...",
    "正在准备音视频无损合流...",
    "正在准备下载...",
    "存储空间不足",
    "排队等待后台解析...",
    "正在后台解析分集地址...",
    "解析完成，排队下载...",
    "分集解析失败",
    "刷新链接失败",
    "重新排队下载...",
  ];
  for (const s of statusSamples) {
    const out = localizeExtensionTaskStatusText(s, "en");
    assert.equal(CJK_RE.test(out), false, `statusText leaked CJK: ${s} -> ${out}`);
    assert.ok(out.length > 0);
  }
  assert.equal(
    localizeExtensionTaskStatusText("正在准备音视频无损合流...", "en"),
    "Preparing lossless mux…",
  );

  const stage1 = localizeExtensionParseStageText("正在获取 TikTok 作品数据 (1/2)…", "en");
  const stage2 = localizeExtensionParseStageText("正在校验并生成下载方案 (2/2)…", "en");
  assert.ok(stage1.includes("(1/2)"), `Expected (1/2) preserved: ${stage1}`);
  assert.ok(stage2.includes("(2/2)"), `Expected (2/2) preserved: ${stage2}`);
  assert.equal(CJK_RE.test(stage1), false);
  assert.equal(CJK_RE.test(stage2), false);

  const errorSamples = [
    "请输入有效的公开媒体链接（已本地拦截内网、IP 与浏览器内部地址）",
    "未找到可重试的任务记录",
    "重试链接无效",
    "请求失败（HTTP 502）",
    "接口返回无效 JSON（HTTP 500）",
    "请求后端超时，请稍后重试",
    "YouTube 视频受年龄限制，零 Cookie 匿名模式无法解析",
    "YouTube 视频仅限频道会员观看，零 Cookie 模式不支持",
    "YouTube 当前节点要求人机验证，请稍后重试或更换节点",
    "Offscreen 执行器未响应",
    "调用浏览器原生下载失败",
  ];
  for (const err of errorSamples) {
    const out = localizeExtensionError(err, "en");
    assert.equal(CJK_RE.test(out), false, `error leaked CJK: ${err} -> ${out}`);
    assert.ok(out.length > 0);
  }
});
