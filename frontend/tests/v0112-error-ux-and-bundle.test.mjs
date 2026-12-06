import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRenderer, h, nextTick, ref } from "vue";
import { loadSfc } from "./helpers/loadSfc.mjs";
import { resolveErrorGuidance } from "../src/core/media/errorGuidance.ts";
import { formatMediaWarnings } from "../src/core/media/resultFormatters.ts";
import { localizeApiErrorMessage } from "../src/utils/parseErrorI18n.ts";
import { localizeExtensionError } from "../src/extension/i18n.ts";
import { runYouTubeHelperParse } from "../src/utils/parseHelpers.ts";
import { createTaskControls } from "../src/composables/download/taskControls.ts";
import { createWebExternalBridge } from "../src/extension/bg/webExternalBridge.ts";

function createTestHost() {
  const mkNode = (type, text = "") => ({
    type,
    text,
    props: {},
    children: [],
    parent: null,
  });
  const detach = (n) => {
    if (n.parent) {
      n.parent.children = n.parent.children.filter((c) => c !== n);
    }
    n.parent = null;
  };
  const renderer = createRenderer({
    createElement: (tag) => mkNode(tag),
    createText: (txt) => mkNode("#text", txt),
    createComment: (txt) => mkNode("#comment", txt),
    setText(n, txt) {
      n.text = txt;
    },
    setElementText(n, txt) {
      n.text = txt;
      n.children = [];
    },
    parentNode: (n) => n.parent,
    nextSibling: () => null,
    insert(n, parent, anchor) {
      detach(n);
      n.parent = parent;
      if (anchor) {
        const idx = parent.children.indexOf(anchor);
        if (idx >= 0) {
          parent.children.splice(idx, 0, n);
          return;
        }
      }
      parent.children.push(n);
    },
    remove: detach,
    patchProp(n, k, _prev, v) {
      if (v === null || v === undefined) delete n.props[k];
      else n.props[k] = v;
    },
  });
  const textOf = (node) =>
    [node?.text || "", ...(node?.children || []).map(textOf)].join("");
  const findAll = (node, pred, acc = []) => {
    if (!node) return acc;
    if (pred(node)) acc.push(node);
    for (const c of node.children || []) findAll(c, pred, acc);
    return acc;
  };
  return { renderer, mkNode, textOf, findAll };
}

test("E-2.1: high-frequency backend and YouTube/TikTok errors localize cleanly to EN with zero CJK leaks on both Web and Extension", () => {
  const highFreqZhErrors = [
    "需要登录，暂不支持",
    "该内容受年龄或敏感内容限制，无法解析",
    "fb.watch 短链需要登录才能展开，请在浏览器中打开后复制 facebook.com 的完整视频链接",
    "该内容受 DRM 数字版权保护，无法解析下载",
    "该内容存在地区访问限制，当前服务节点无法解析",
    "暂不支持直播中、已下播或尚未开播的内容解析",
    "上游触发人机验证或风控拦截，暂无法无凭据解析",
    "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析",
    "TikTok 当前触发登录或区域访问验证，请稍后重试",
    "该 TikTok 作品已删除、设为私密或当前区域不可见",
    "该 YouTube 视频受年龄限制，需登录账号验证；DokiTool 坚持零 Cookie 边界，暂不支持解析受限视频",
    "该 YouTube 视频仅限频道会员观看；DokiTool 坚持零 Cookie 边界，暂不支持解析会员专属视频",
    "该 YouTube 视频为私密视频，无法公开访问",
    "当前网络出口被 YouTube 要求验证，请更换节点后重试",
    "YouTube 返回不可播放状态（UNPLAYABLE）",
    "所选第 2 个视频不存在或不可用",
    "所选第 3 张图片不存在或不可用",
  ];
  for (const zh of highFreqZhErrors) {
    const webEn = localizeApiErrorMessage(zh, { locale: "en" });
    const extEn = localizeExtensionError(zh, "en");
    assert.ok(webEn && webEn !== zh, `Web EN missing for: ${zh}`);
    assert.ok(extEn && extEn !== zh, `Extension EN missing for: ${zh}`);
    assert.equal(
      /[\u4e00-\u9fff]/.test(webEn),
      false,
      `Web EN leaked CJK for "${zh}": ${webEn}`,
    );
    assert.equal(
      /[\u4e00-\u9fff]/.test(extEn),
      false,
      `Extension EN leaked CJK for "${zh}": ${extEn}`,
    );
  }
});

test("E-2.2: non-retryable policy restrictions give honest zero-cookie guidance without falsely pushing Chrome extension", () => {
  const cases = [
    {
      name: "YouTube age-restricted",
      code: "LOGIN_REQUIRED",
      retryable: false,
      message:
        "This YouTube video is age-restricted and requires sign-in. DokiTool stays zero-cookie and cannot parse restricted videos.",
      mustNotMatch: /Chrome MV3 extension/i,
      mustMatch: /zero-cookie/i,
    },
    {
      name: "DRM protected",
      code: "UPSTREAM_BLOCKED",
      retryable: false,
      message: "This content is DRM-protected and cannot be downloaded.",
      mustNotMatch: /Chrome MV3 extension/i,
      mustMatch: /does not bypass DRM/i,
    },
    {
      name: "Geo restricted",
      code: "UPSTREAM_BLOCKED",
      retryable: false,
      message:
        "This content is geo-restricted and cannot be accessed from the current server region.",
      mustNotMatch: /Chrome MV3 extension/i,
      mustMatch: /specific regions/i,
    },
    {
      name: "fb.watch short link",
      code: "UPSTREAM_BLOCKED",
      retryable: false,
      message:
        "fb.watch short links require login to expand. Open it in your browser and copy the full facebook.com video URL.",
      mustNotMatch: /Chrome MV3 extension/i,
      mustMatch: /facebook\.com/i,
    },
    {
      name: "Livestream unsupported",
      code: "CONTENT_UNAVAILABLE",
      retryable: false,
      message: "Live, upcoming, or ended livestreams are not supported.",
      mustNotMatch: /Chrome MV3 extension/i,
      mustMatch: /VOD replay/i,
    },
  ];

  for (const tc of cases) {
    const g = resolveErrorGuidance({
      code: tc.code,
      retryable: tc.retryable,
      message: tc.message,
      locale: "en",
      client: "web",
    });
    assert.equal(g.retryRecommended, false, `${tc.name}: retryRecommended must stay false`);
    assert.equal(g.openOriginalRecommended, true, `${tc.name}: openOriginalRecommended must be true`);
    assert.doesNotMatch(g.hint, tc.mustNotMatch, `${tc.name}: hint must not recommend extension`);
    assert.match(g.hint, tc.mustMatch, `${tc.name}: hint should explain exact constraint`);
  }
});

test("E-2.3: webExternalBridge propagates retryable & retryAfterSeconds and runYouTubeHelperParse avoids misleading switch-node fallback on non-retryable LOGIN_REQUIRED", async () => {
  const bridge = createWebExternalBridge({
    chromeApi: {
      runtime: {
        id: "ihamkldlkdibleacagiejklpfofapkpo",
        getManifest: () => ({ version: "0.1.11" }),
      },
    },
    storage: {
      getSettings: async () => ({
        apiBaseUrl: "https://snap.dokitool.com",
        bearerToken: "",
        subfolderPrefix: "DokiTool",
      }),
    },
    tasks: new Map(),
    webBridgeTaskIds: new Set(),
    parseYouTubeViaOffscreen: async () => {
      const err = new Error(
        "该 YouTube 视频受年龄限制，需登录账号验证；DokiTool 坚持零 Cookie 边界，暂不支持解析受限视频",
      );
      err.code = "LOGIN_REQUIRED";
      err.retryable = false;
      err.status = 403;
      throw err;
    },
    enqueueDownloadItems: async () => ({ taskIds: [], tasks: [] }),
    cancelTaskById: async (taskId) => ({ taskId, cancelled: false }),
  });

  const rpcResp = await new Promise((resolve) => {
    bridge.handleExternalRuntimeMessage(
      { type: "WEB_EXT_PARSE_YOUTUBE", videoId: "dQw4w9WgXcQ", locale: "en" },
      { origin: "https://snap.dokitool.com", url: "https://snap.dokitool.com/" },
      resolve,
    );
  });
  assert.equal(rpcResp.ok, false);
  assert.equal(rpcResp.code, "LOGIN_REQUIRED");
  assert.equal(rpcResp.retryable, false);
  assert.equal(rpcResp.status, 403);

  // runYouTubeHelperParse must throw cleanly (zero fallback ResultSection media) when retryable === false
  let setResultCalled = false;
  let caughtErr = null;
  try {
    await runYouTubeHelperParse({
      videoId: "dQw4w9WgXcQ",
      locale: "en",
      signal: new AbortController().signal,
      isCurrent: () => true,
      pingExtension: async () => ({
        connected: true,
        version: "0.1.11",
        extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
        capabilities: ["youtube_parse"],
        useSaveFilePicker: false,
      }),
      parseYouTubeViaExtension: async () => rpcResp,
      onHelperReady: () => {},
      setResult: () => {
        setResultCalled = true;
      },
      setError: () => {},
    });
  } catch (err) {
    caughtErr = err;
  }
  assert.equal(setResultCalled, false, "non-retryable LOGIN_REQUIRED must not emit misleading switch-node ResultSection fallback");
  assert.ok(caughtErr);
  assert.equal(caughtErr.code, "LOGIN_REQUIRED");
  assert.equal(caughtErr.retryable, false);
});

test("E-2.4: HeroSection renders inline Retry and safe Open-original-link actions and uses Retry label on desktop error state", async () => {
  const HeroSection = await loadSfc(
    new URL("../src/components/HeroSection.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "", catalogUrl: "/api/platforms" } },
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );
  const { loadParseErrorHelpers } = await import(
    "../src/utils/parseErrorLoader.ts"
  );
  await loadParseErrorHelpers();

  const { renderer, mkNode, textOf, findAll } = createTestHost();
  const root = mkNode("root");
  const parsedEvents = [];
  const propsRef = ref({
    inputUrl: "https://www.instagram.com/p/Cdemo123/",
    isReady: true,
    isMobile: false,
    isLoading: false,
    isError: true,
    parseError: "上游响应超时，请稍后重试",
    parseErrorCode: "UPSTREAM_TIMEOUT",
    parseErrorStatus: 504,
    parseErrorRetryable: true,
    locale: "en",
    currentPlatform: "all",
  });

  const app = renderer.createApp({
    render: () =>
      h(HeroSection, {
        ...propsRef.value,
        onParse: () => parsedEvents.push("parse"),
      }),
  });
  app.mount(root);
  await nextTick();
  await nextTick();

  try {
    // 1. Desktop error button reads "Retry" (not "Failed")
    const parseBtn = findAll(root, (n) =>
      String(n.props?.class || "").includes("error-state-btn"),
    )[0];
    assert.ok(parseBtn);
    assert.match(textOf(parseBtn), /Retry/);
    assert.doesNotMatch(textOf(parseBtn), /Failed/);

    // 2. Retryable timeout error shows inline Retry button
    const retryBtn = findAll(
      root,
      (n) => n.props?.["data-testid"] === "parse-error-retry-btn",
    )[0];
    assert.ok(retryBtn, "expected inline Retry button for retryable parse error");
    retryBtn.props.onClick();
    assert.deepEqual(parsedEvents, ["parse"]);

    // 3. Non-retryable LOGIN_REQUIRED hides Retry button and renders safe Open original link
    propsRef.value = {
      ...propsRef.value,
      parseError: "需要登录，暂不支持",
      parseErrorCode: "LOGIN_REQUIRED",
      parseErrorStatus: 403,
      parseErrorRetryable: false,
    };
    await nextTick();
    await nextTick();
    assert.equal(
      findAll(root, (n) => n.props?.["data-testid"] === "parse-error-retry-btn")
        .length,
      0,
      "non-retryable restriction must hide inline Retry button",
    );
    const openLink = findAll(
      root,
      (n) => n.props?.["data-testid"] === "parse-error-open-original-link",
    )[0];
    assert.ok(openLink, "expected Open original link action");
    assert.equal(openLink.props.href, "https://www.instagram.com/p/Cdemo123/");
    assert.equal(openLink.props.rel, "noopener noreferrer");

    // 4. Unsafe javascript: URL never renders Open original link
    propsRef.value = {
      ...propsRef.value,
      inputUrl: "javascript:alert(1)",
    };
    await nextTick();
    assert.equal(
      findAll(
        root,
        (n) => n.props?.["data-testid"] === "parse-error-open-original-link",
      ).length,
      0,
      "javascript: URLs must never render as open-original anchor",
    );
  } finally {
    app.unmount();
  }
});

test("E-2.5: single-task handleRetryDownload auto-refreshes MEDIA_URL_EXPIRED failures and formatMediaWarnings localizes PARTIAL_RESULT in EN", async () => {
  const retryCalls = [];
  const task = {
    id: 42,
    filename: "video.mp4",
    status: "failed",
    extErrorCode: "MEDIA_URL_EXPIRED",
    refreshAvailable: true,
    canRetry: true,
    url: "https://cdn.example.test/expired.mp4",
  };
  const controls = createTaskControls({
    videoStore: {
      downloads: [task],
      updateDownload() {},
      cancelDownload() {},
      removeDownload() {},
    },
    showToast() {},
    getLocale: () => "en",
    loadStreaming: async () => {
      throw new Error("not used");
    },
    taskFor: (id) => (id === 42 ? task : undefined),
    pendingTaskActions: new Set(),
    deliveryTasks: new Map(),
    archiveRetries: new Map(),
    videoRetries: new Map([
      [
        42,
        async (refresh) => {
          retryCalls.push(Boolean(refresh));
          return true;
        },
      ],
    ]),
    fileTaskSelections: new Map(),
    sourceContexts: new Map(),
    selectionInFlight: () => false,
    selectionBusyNotice() {},
    downloadFile: async () => {},
    downloadSegments: async () => {},
  });

  await controls.handleRetryDownload(42);
  assert.deepEqual(
    retryCalls,
    [true],
    "single-task retry on MEDIA_URL_EXPIRED must automatically trigger refresh=true",
  );

  const partialEn = formatMediaWarnings(
    [{ code: "PARTIAL_RESULT", message: "仅部分条目可用" }],
    "en",
  );
  assert.equal(partialEn.length, 1);
  assert.equal(/[\u4e00-\u9fff]/.test(partialEn[0].message), false);
});

test("E-2.6: bundle diet invariants — errorGuidance decoupled from resultFormatters, seo/routes decoupled from headMeta, design-system pruned", () => {
  const errorGuidanceSrc = readFileSync(
    new URL("../src/core/media/errorGuidance.ts", import.meta.url),
    "utf8",
  );
  const routesSrc = readFileSync(
    new URL("../src/seo/routes.ts", import.meta.url),
    "utf8",
  );
  const designCssSrc = readFileSync(
    new URL("../src/assets/design-system.css", import.meta.url),
    "utf8",
  );
  const coreIconsSrc = readFileSync(
    new URL("../src/utils/iconPaths.ts", import.meta.url),
    "utf8",
  );
  const appSrc = readFileSync(
    new URL("../src/App.vue", import.meta.url),
    "utf8",
  );

  assert.equal(
    errorGuidanceSrc.includes("resultFormatters"),
    false,
    "errorGuidance.ts must not re-export from resultFormatters (keeps first-error chunk lightweight)",
  );
  assert.equal(
    routesSrc.includes("FAQPage") || routesSrc.includes("buildExtensionHeadMeta"),
    false,
    "seo/routes.ts must stay minimal and keep heavy FAQ/JSON-LD builders in seo/headMeta.ts",
  );
  assert.doesNotMatch(
    appSrc,
    /from\s+["']\.\/seo\/headMeta["']/,
    "App.vue must lazy-import ./seo/headMeta on navigation instead of statically bundling it",
  );
  assert.match(
    appSrc,
    /data-download-card-fallback/,
    "App.vue DownloadCard errorComponent must provide visible recovery fallback instead of silent null",
  );
  assert.equal(
    designCssSrc.includes(".ux-form-select") || designCssSrc.includes(".ux-radio"),
    false,
    "Unused form/radio/range CSS must stay pruned from initial design-system.css",
  );
  assert.equal(
    coreIconsSrc.includes('"film":') || coreIconsSrc.includes('"tumblr":'),
    false,
    "Non-initial platform/result SVG paths must live in extendedIconPaths.ts",
  );
});

test("E-2.7: DownloadCard auto-expands details on failed/manual tasks and keeps panel open past 5s when failed tasks need attention", async () => {
  const DownloadCard = await loadSfc(
    new URL("../src/components/DownloadCard.vue", import.meta.url),
    {
      modules: {
        "../utils/extendedIconPaths": {},
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );
  const { renderer, mkNode, findAll } = createTestHost();
  const root = mkNode("root");
  const tasksRef = ref([
    {
      id: 1,
      filename: "clip.mp4",
      status: "failed",
      error: "Signed media link expired",
      extErrorCode: "MEDIA_URL_EXPIRED",
      refreshAvailable: true,
      url: "https://cdn.example.test/clip.mp4",
    },
  ]);

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduled = new Map();
  let nextId = 1;
  globalThis.setTimeout = (fn, ms) => {
    const id = nextId++;
    scheduled.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    scheduled.delete(id);
  };

  const app = renderer.createApp({
    render: () => h(DownloadCard, { downloads: tasksRef.value, locale: "en" }),
  });
  try {
    app.mount(root);
    await nextTick();
    await nextTick();

    const detailsNodes = findAll(root, (n) => n.type === "details");
    assert.equal(detailsNodes.length, 1);
    assert.equal(
      detailsNodes[0].props.open,
      true,
      "failed task details must auto-expand so error text & refresh action are visible immediately",
    );

    // Transition from active -> failed must keep panel expanded and NOT schedule 5s auto-collapse
    tasksRef.value = [{ id: 2, filename: "active.mp4", status: "downloading", progressKind: "bytes", loaded: 10, total: 100, percent: 10 }];
    await nextTick();
    tasksRef.value = [{ id: 2, filename: "active.mp4", status: "failed", error: "Network reset", url: "https://cdn.example.test/a.mp4" }];
    await nextTick();
    assert.equal(
      scheduled.size,
      0,
      "failed task must NOT schedule 5s auto-collapse timer",
    );
    const listSection = findAll(root, (n) => n.props?.id === "download-panel-list")[0];
    assert.equal(listSection.props.hidden, false, "panel must remain expanded for failed task");
  } finally {
    app.unmount();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});
