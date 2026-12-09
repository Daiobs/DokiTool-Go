import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRenderer, h, nextTick, reactive, ref } from "vue";
import { loadSfc } from "./helpers/loadSfc.mjs";
import { resolveErrorGuidance } from "../src/core/media/errorGuidance.ts";
import { formatMediaWarnings } from "../src/core/media/resultFormatters.ts";
import { localizeApiErrorMessage } from "../src/utils/parseErrorI18n.ts";
import { localizeExtensionError } from "../src/extension/i18n.ts";
import { runYouTubeHelperParse } from "../src/utils/parseHelpers.ts";
import { createTaskControls } from "../src/composables/download/taskControls.ts";
import { useMediaDownload } from "../src/composables/useMediaDownload.ts";
import { revokeAllRetainedBlobs } from "../src/downloads/blob.ts";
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
    !node || node.type === "#comment"
      ? ""
      : [node.text || "", ...(node.children || []).map(textOf)].join("");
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
    parseError: "上游解析超时，请稍后重试",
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

test("J-R6.2 [Web/Mobile E2E]: expired 403 CDN download fails cleanly, ordinary retry stays ordinary, and refresh recovery + MV3 MEDIA_URL_EXPIRED retry both fetch fresh 200 bytes end-to-end", async () => {
  const expiredUrl = "https://cdn.example.test/media/expired-sig.mp4?exp=1";
  const freshUrl = "https://cdn.example.test/media/fresh-sig.mp4?exp=9999999999";
  const expectedPayload = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

  const makeItem = (url) => ({
    id: "item-1",
    index: 1,
    type: "video",
    title: "Expiry Recovery Clip",
    default: { variant_id: "v-720p", source_id: "src-1" },
    variants: [
      {
        id: "v-720p",
        label: "720p MP4",
        metadata: { mime_type: "video/mp4", width: 1280, height: 720 },
        delivery: {
          kind: "file",
          sources: [
            {
              id: "src-1",
              url,
              access: "direct",
              browser_fetch: "allowed",
              size_bytes: expectedPayload.byteLength,
            },
          ],
        },
      },
    ],
  });

  let nextTaskId = 1;
  const videoStore = reactive({
    resultVersion: 1,
    resultData: {
      schema_version: "1.0",
      platform: "douyin",
      content_id: "7770001",
      title: "Expiry Recovery Clip",
      refresh_url: "/api/parse?url=https%3A%2F%2Fexample.test%2Fv%2F7770001",
      items: [makeItem(expiredUrl)],
    },
    downloads: [],
    addDownload(init) {
      const id = nextTaskId++;
      this.downloads.push({ id, status: "queued", ...init });
      return id;
    },
    updateDownload(id, patch) {
      const target = this.downloads.find((d) => d.id === id);
      if (target) Object.assign(target, patch);
    },
    cancelDownload(id) {
      const target = this.downloads.find((d) => d.id === id);
      if (target) target.status = "cancelled";
    },
    removeDownload(id) {
      const idx = this.downloads.findIndex((d) => d.id === id);
      if (idx >= 0) this.downloads.splice(idx, 1);
    },
  });

  const selection = {
    currentVideo: ref(videoStore.resultData.items[0]),
    currentVideoUrl: ref(expiredUrl),
    currentSelection: ref({ variant_id: "v-720p", source_id: "src-1" }),
    selectionFor: () => ({ variant_id: "v-720p", source_id: "src-1" }),
    choose() {},
  };

  const resolveCalls = [];
  const fetchCalls = [];
  const createdBlobs = [];
  const clickedDownloads = [];

  const origFetch = globalThis.fetch;
  const origDocument = globalThis.document;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init?.method || "GET").toUpperCase();
    fetchCalls.push({ method, url });
    // probeNative sends HEAD -> decline native attachment so flow runs downloadBlob
    if (method === "HEAD") {
      return new Response(null, { status: 405 });
    }
    if (url === expiredUrl) {
      return new Response("Forbidden", { status: 403 });
    }
    if (url === freshUrl) {
      return new Response(expectedPayload, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(expectedPayload.byteLength),
        },
      });
    }
    return new Response("Not Found", { status: 404 });
  };

  globalThis.document = {
    body: {
      appendChild() {},
    },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        href: "",
        download: "",
        referrerPolicy: "",
        style: {},
        click() {
          clickedDownloads.push({ href: el.href, download: el.download });
        },
        remove() {},
        addEventListener() {},
        removeEventListener() {},
      };
      return el;
    },
  };

  URL.createObjectURL = (blob) => {
    createdBlobs.push(blob);
    return `blob:https://snap.example.test/blob-${createdBlobs.length}`;
  };
  URL.revokeObjectURL = () => {};

  const waitForStatus = async (id, wantStatuses, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const task = videoStore.downloads.find((d) => d.id === id);
      if (task && wantStatuses.includes(task.status) && !task.abortController) {
        return task;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(
      `Timed out waiting for task ${id} status in ${JSON.stringify(wantStatuses)}, got ${JSON.stringify(videoStore.downloads.find((d) => d.id === id))}`,
    );
  };

  try {
    const dl = useMediaDownload({
      videoStore,
      showToast() {},
      selection,
      locale: ref("en"),
      resolveItem: async (_item, _signal, opts) => {
        resolveCalls.push(opts?.refreshUrl || "");
        return makeItem(freshUrl);
      },
    });

    // Step 1: Initial download against expired signed URL fails with HTTP 403 and advertises refreshAvailable
    await dl.downloadMainVideo();
    assert.equal(videoStore.downloads.length, 1);
    const taskId = videoStore.downloads[0].id;
    const failedTask = await waitForStatus(taskId, ["failed"]);
    assert.equal(failedTask.refreshAvailable, true, "task must advertise refreshAvailable=true for DownloadCard Refresh action");
    assert.match(String(failedTask.error || ""), /403/);
    assert.equal(resolveCalls.length, 0, "initial download must not call resolveItem before refresh");

    // Step 2: Ordinary Web retry stays ordinary (never silently re-parses without explicit refresh or MEDIA_URL_EXPIRED code)
    await dl.handleRetryDownload(taskId);
    await waitForStatus(taskId, ["failed"]);
    assert.equal(resolveCalls.length, 0, "ordinary Web retry must not call resolveItem");

    // Step 3: Explicit Refresh link & retry (auto-expanded in DownloadCard on failure) re-parses once
    // and completes real byte transfer from the fresh 200 URL
    await dl.handleRefreshDownload(taskId);
    const recoveredTask = await waitForStatus(taskId, ["completed"]);
    assert.equal(resolveCalls.length, 1, "handleRefreshDownload must re-parse exactly once");
    assert.equal(resolveCalls[0], "/api/parse?url=https%3A%2F%2Fexample.test%2Fv%2F7770001");
    assert.equal(recoveredTask.status, "completed");
    assert.equal(recoveredTask.percent, 100);
    assert.equal(recoveredTask.loaded, expectedPayload.byteLength);
    assert.equal(recoveredTask.url, freshUrl);
    assert.equal(createdBlobs.length, 1, "must materialize downloaded Blob");
    const deliveredBytes = new Uint8Array(await createdBlobs[0].arrayBuffer());
    assert.deepEqual(deliveredBytes, expectedPayload, "delivered Blob bytes must exactly match fresh 200 payload");
    assert.equal(clickedDownloads.length, 1, "must trigger browser Blob download handoff");

    // Step 4: When a task carries extErrorCode=MEDIA_URL_EXPIRED (e.g. MV3-bridged expiry failure),
    // single-task handleRetryDownload(id) WITHOUT refresh arg auto-refreshes and completes real byte transfer
    await dl.handleClearCompleted(taskId);
    await dl.downloadMainVideo();
    const taskId2 = videoStore.downloads[0].id;
    await waitForStatus(taskId2, ["failed"]);
    videoStore.updateDownload(taskId2, { extErrorCode: "MEDIA_URL_EXPIRED" });
    await dl.handleRetryDownload(taskId2);
    const autoRecovered = await waitForStatus(taskId2, ["completed"]);
    assert.equal(resolveCalls.length, 2, "MEDIA_URL_EXPIRED single-task retry must auto-refresh via resolveItem");
    assert.equal(autoRecovered.status, "completed");
    assert.equal(autoRecovered.loaded, expectedPayload.byteLength);
    assert.equal(createdBlobs.length, 2, "auto-refreshed task must materialize real fresh Blob payload");
    assert.ok(
      fetchCalls.some((c) => c.method === "GET" && c.url === expiredUrl) &&
        fetchCalls.some((c) => c.method === "GET" && c.url === freshUrl),
      "must first fail on expiredUrl and then succeed on freshUrl",
    );
  } finally {
    revokeAllRetainedBlobs();
    globalThis.fetch = origFetch;
    globalThis.document = origDocument;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});

test("J-R6.2 [Mobile]: HeroSection renders actionable Retry and safe Open-original recovery controls on mobile viewport", async () => {
  const HeroSection = await loadSfc(
    new URL("../src/components/HeroSection.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "", catalogUrl: "/api/platforms" } },
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );
  const { loadParseErrorHelpers } = await import("../src/utils/parseErrorLoader.ts");
  await loadParseErrorHelpers();

  const { renderer, mkNode, textOf, findAll } = createTestHost();
  const root = mkNode("root");
  const parseClicks = [];
  const propsRef = ref({
    inputUrl: "https://www.tiktok.com/@demo/video/7400000000000000001",
    isReady: true,
    isMobile: true,
    isLoading: false,
    isError: true,
    parseError: "上游解析超时，请稍后重试",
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
        onParse: () => parseClicks.push("parse"),
      }),
  });
  app.mount(root);
  await nextTick();
  await nextTick();

  try {
    const retryBtn = findAll(
      root,
      (n) => n.props?.["data-testid"] === "parse-error-retry-btn",
    )[0];
    assert.ok(retryBtn, "mobile retryable error must expose inline Retry action");
    assert.equal(/[\u4e00-\u9fff]/.test(textOf(root)), false, "mobile EN error surface must not leak CJK");
    retryBtn.props.onClick();
    assert.deepEqual(parseClicks, ["parse"]);

    // Non-retryable restriction on mobile switches to honest Open-original action without Retry
    propsRef.value = {
      ...propsRef.value,
      parseError: "该 YouTube 视频受年龄限制，需登录账号验证；DokiTool 坚持零 Cookie 边界，暂不支持解析受限视频",
      parseErrorCode: "LOGIN_REQUIRED",
      parseErrorStatus: 403,
      parseErrorRetryable: false,
    };
    await nextTick();
    await nextTick();
    assert.equal(
      findAll(root, (n) => n.props?.["data-testid"] === "parse-error-retry-btn").length,
      0,
      "mobile non-retryable LOGIN_REQUIRED must hide inline Retry button",
    );
    const openLink = findAll(
      root,
      (n) => n.props?.["data-testid"] === "parse-error-open-original-link",
    )[0];
    assert.ok(openLink, "mobile non-retryable restriction must expose safe Open original link");
    assert.equal(openLink.props.rel, "noopener noreferrer");
    assert.equal(/[\u4e00-\u9fff]/.test(textOf(root)), false, "mobile EN non-retryable guidance must not leak CJK");
  } finally {
    app.unmount();
  }
});

test("J-R6.2 [MV3 SidePanel]: SidePanelDownloads localizes expired/failed tasks cleanly, emits retry/batch-retry, and blocks retry on unwhitelisted hosts", async () => {
  const SidePanelDownloads = await loadSfc(
    new URL("../src/extension/components/SidePanelDownloads.vue", import.meta.url),
    {
      modules: {
        "../sidePanelHost": {
          copyTextToClipboard: async () => true,
          openSafeHttpTab: () => {},
        },
      },
    },
  );
  const { renderer, mkNode, textOf, findAll } = createTestHost();
  const root = mkNode("root");
  const retrySingle = [];
  const retryBatch = [];

  const tasks = [
    {
      taskId: "t-expired",
      platform: "youtube",
      title: "Expired Clip",
      filename: "expired.mp4",
      status: "failed",
      statusText: "下载失败",
      error: "媒体直链已过期，请刷新重试",
      lastErrorCode: "MEDIA_URL_EXPIRED",
      loaded: 0,
      total: 1024,
      percent: 0,
      speed: 0,
      createdAt: 300,
    },
    {
      taskId: "t-netfail",
      platform: "douyin",
      title: "Network Reset Clip",
      filename: "net.mp4",
      status: "failed",
      statusText: "下载失败",
      error: "上游解析超时，请稍后重试",
      lastErrorCode: "NETWORK_ERROR",
      loaded: 512,
      total: 2048,
      percent: 25,
      speed: 0,
      createdAt: 200,
    },
    {
      taskId: "t-blocked-host",
      platform: "instagram",
      title: "Unwhitelisted CDN Clip",
      filename: "blocked.mp4",
      status: "failed",
      statusText: "下载失败",
      error: "已拦截直连",
      unwhitelistedHost: "untrusted-cdn.invalid",
      fallbackUrl: "https://untrusted-cdn.invalid/v.mp4",
      loaded: 0,
      total: 0,
      percent: 0,
      speed: 0,
      createdAt: 100,
    },
  ];

  const app = renderer.createApp({
    render: () =>
      h(SidePanelDownloads, {
        tasks,
        expanded: true,
        locale: "en",
        onRetryTask: (id) => retrySingle.push(id),
        onRetryAllFailed: (ids) => retryBatch.push(ids),
      }),
  });
  app.mount(root);
  await nextTick();
  await nextTick();

  try {
    const renderedText = textOf(root);
    assert.equal(
      /[\u4e00-\u9fff]/.test(renderedText),
      false,
      `MV3 SidePanelDownloads EN mode leaked CJK: ${renderedText}`,
    );
    assert.match(renderedText, /Refresh & Retry/);
    assert.match(renderedText, /untrusted-cdn\.invalid not allowlisted/);

    // Batch retry button only includes the 2 retryable tasks (excluding unwhitelistedHost)
    const batchBtn = findAll(
      root,
      (n) => n.props?.["data-testid"] === "retry-all-failed-btn",
    )[0];
    assert.ok(batchBtn, "expected batch retry-all-failed button for 2 retryable tasks");
    batchBtn.props.onClick();
    assert.deepEqual(retryBatch, [["t-expired", "t-netfail"]]);

    // Single-task retry buttons appear ONLY for retryable tasks (2 buttons, never for unwhitelistedHost)
    const singleRetryBtns = findAll(
      root,
      (n) =>
        n.type === "button" &&
        /^(?:Refresh & Retry|Retry)$/.test(textOf(n).trim()),
    );
    assert.equal(singleRetryBtns.length, 2, "unwhitelistedHost task must NOT render a Retry button");
    singleRetryBtns[0].props.onClick();
    assert.deepEqual(retrySingle, ["t-expired"]);
  } finally {
    app.unmount();
  }
});

test("YouTube helper alert exposes semantic data-yt-alert-kind for Stage-2 egress attribution without altering extension bundle", () => {
  const src = readFileSync(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    "utf8",
  );
  assert.match(
    src,
    /class="rs-yt-helper-alert"[\s\S]{0,160}:data-yt-alert-kind="[\s\S]*?'restricted_content'\s*:\s*'egress_verification'/,
    "ResultSection.vue must expose semantic data-yt-alert-kind distinguishing restricted_content vs egress_verification",
  );
  assert.match(
    src,
    /DokiTool 服务端与 Chrome 扩展工作正常/,
    "retryable YouTube alert should clearly attribute local/proxy egress verification vs healthy server/extension",
  );
});
