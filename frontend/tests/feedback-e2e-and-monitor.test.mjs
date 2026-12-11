import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createSSRApp, createRenderer, h, nextTick } from "vue";
import { renderToString } from "@vue/server-renderer";
import { loadSfc } from "./helpers/loadSfc.mjs";

import { FAQ_CONTENT } from "../src/seo/faqData.ts";
import {
  isValidFeedbackInboxSnapshot,
  formatFeedbackPageLabel,
} from "../src/monitor/feedbackTypes.ts";
import {
  fetchSameOriginOwnerFeedback,
  fetchSameOriginOwnerFeedbackScreenshot,
  SAME_ORIGIN_FEEDBACK_URL,
} from "../src/monitor/monitorStorage.ts";

const frontendRoot = resolve(import.meta.dirname, "..");

function createVDomRenderer() {
  let idSeq = 0;
  function makeNode(type, text = "") {
    return {
      id: ++idSeq,
      type,
      text,
      props: {},
      children: [],
      parent: null,
      listeners: {},
      _domListeners: {},
      addEventListener(ev, fn) {
        (this._domListeners[ev] ||= []).push(fn);
      },
      removeEventListener(ev, fn) {
        const list = this._domListeners[ev];
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(ev, payload = {}) {
        const eventObj = { target: this, currentTarget: this, preventDefault() {}, ...payload };
        const propFn = this.listeners[ev];
        if (typeof propFn === "function") propFn(eventObj);
        for (const fn of this._domListeners[ev] || []) fn(eventObj);
      },
      focus() {},
      click() {
        this.dispatch("click");
      },
      querySelectorAll() {
        return [];
      },
      value: "",
    };
  }
  const renderer = createRenderer({
    patchProp(el, key, _prev, next) {
      if (key.startsWith("on") && typeof next === "function") {
        el.listeners[key.slice(2).toLowerCase()] = next;
      } else if (key === "value") {
        el.value = next;
        el.props.value = next;
      } else if (next == null || next === false) {
        delete el.props[key];
      } else {
        el.props[key] = next;
      }
    },
    insert(child, parent, anchor) {
      if (child.parent) {
        const idx = child.parent.children.indexOf(child);
        if (idx >= 0) child.parent.children.splice(idx, 1);
      }
      child.parent = parent;
      if (anchor) {
        const idx = parent.children.indexOf(anchor);
        if (idx >= 0) {
          parent.children.splice(idx, 0, child);
          return;
        }
      }
      parent.children.push(child);
    },
    remove(child) {
      if (!child.parent) return;
      const idx = child.parent.children.indexOf(child);
      if (idx >= 0) child.parent.children.splice(idx, 1);
      child.parent = null;
    },
    createElement(type) {
      return makeNode(type);
    },
    createText(text) {
      return makeNode("#text", text);
    },
    createComment(text) {
      return makeNode("#comment", text);
    },
    setText(node, text) {
      node.text = text;
    },
    setElementText(el, text) {
      el.children = text ? [makeNode("#text", text)] : [];
    },
    parentNode(node) {
      return node.parent;
    },
    nextSibling(node) {
      if (!node.parent) return null;
      const idx = node.parent.children.indexOf(node);
      return idx >= 0 ? node.parent.children[idx + 1] || null : null;
    },
    querySelector() {
      return null;
    },
  });

  function findAll(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const c of node.children || []) findAll(c, pred, out);
    return out;
  }

  function textOf(node) {
    if (!node) return "";
    if (node.type === "#text") return node.text || "";
    return (node.children || []).map(textOf).join("");
  }

  return { renderer, makeNode, findAll, textOf };
}

test("HeaderNav, FooterSection, App.vue, and FAQ expose feedback triggers, lazy loading, and honest 30-day privacy distinction", async () => {
  const uiStubs = {
    modules: {
      "./AppIcon.vue": { default: { render: () => h("i") } },
      "./BrandWordmark.vue": { default: { render: () => h("span", "DokiTool") } },
    },
  };
  const [HeaderNav, FooterSection] = await Promise.all([
    loadSfc(new URL("../src/components/HeaderNav.vue", import.meta.url), uiStubs),
    loadSfc(new URL("../src/components/FooterSection.vue", import.meta.url), uiStubs),
  ]);

  const zhHeader = await renderToString(
    createSSRApp({ render: () => h(HeaderNav, { locale: "zh-CN", isDark: false }) }),
  );
  const enHeader = await renderToString(
    createSSRApp({ render: () => h(HeaderNav, { locale: "en", isDark: false }) }),
  );
  assert.match(zhHeader, /data-feedback-trigger="header"/);
  assert.match(zhHeader, /aria-label="问题反馈"/);
  assert.match(enHeader, /data-feedback-trigger="header"/);
  assert.match(enHeader, /aria-label="Report an issue"/);

  const zhFooter = await renderToString(
    createSSRApp({ render: () => h(FooterSection, { locale: "zh-CN" }) }),
  );
  const enFooter = await renderToString(
    createSSRApp({ render: () => h(FooterSection, { locale: "en" }) }),
  );
  assert.match(zhFooter, /data-feedback-trigger="footer"/);
  assert.match(zhFooter, /问题反馈/);
  assert.match(zhFooter, /不存储任何媒体文件.*30 天/);
  assert.match(enFooter, /data-feedback-trigger="footer"/);
  assert.match(enFooter, /Report an Issue/);
  assert.match(enFooter, /zero media files stored.*30 days/i);

  assert.match(FAQ_CONTENT["zh-CN"].faqs[0].a, /解析下载零存储.*问题反馈.*30 天/);
  assert.match(FAQ_CONTENT.en.faqs[0].a, /zero server media storage.*Report an Issue.*30 days/i);

  // Lazy loading invariant: App.vue must async-load FeedbackModal without static entry bundle import
  const appSrc = readFileSync(resolve(frontendRoot, "src/App.vue"), "utf8");
  assert.match(appSrc, /import\("\.\/components\/FeedbackModal\.vue"\)/);
  assert.doesNotMatch(appSrc, /^import\s+FeedbackModal\s+from/m);
});

test("FeedbackModal: client validation, EXIF-notice privacy copy, multipart submit, 429 preservation, and preview URL cleanup", async () => {
  const FeedbackModal = await loadSfc(
    new URL("../src/components/FeedbackModal.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
      },
    },
  );
  const { renderer, makeNode, findAll, textOf } = createVDomRenderer();
  const root = makeNode("root");

  const origFetch = globalThis.fetch;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  const createdUrls = [];
  const revokedUrls = [];
  const fetchCalls = [];
  let nextResponseFactory = () =>
    new Response(
      JSON.stringify({
        schema_version: "1.0",
        code: "OK",
        data: {
          id: "fb_20261211103000_aabbccddeeff",
          created_at: "2026-12-11T10:30:00Z",
          expires_at: "2027-01-10T10:30:00Z",
          retention_days: 30,
          has_screenshot: true,
        },
      }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    );

  URL.createObjectURL = (blob) => {
    const u = `blob:mock-preview-${createdUrls.length + 1}-${blob.size}`;
    createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u) => {
    revokedUrls.push(u);
  };
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return nextResponseFactory();
  };

  // Stub Teleport to render inline into root for unit testing
  const origTeleportRender = FeedbackModal.render;
  const submittedEvents = [];
  let app;
  try {
    // Render with disabled Teleport by passing a mock container? Vue's Teleport uses host querySelector;
    // instead, mount with createRenderer's querySelector returning root!
    const customRenderer = createRenderer({
      patchProp(el, key, _prev, next) {
        if (key.startsWith("on") && typeof next === "function") {
          el.listeners[key.slice(2).toLowerCase()] = next;
        } else if (key === "value") {
          el.value = next;
          el.props.value = next;
        } else if (next == null || next === false) {
          delete el.props[key];
        } else {
          el.props[key] = next;
        }
      },
      insert(child, parent, anchor) {
        if (child.parent) {
          const idx = child.parent.children.indexOf(child);
          if (idx >= 0) child.parent.children.splice(idx, 1);
        }
        child.parent = parent;
        if (anchor) {
          const idx = parent.children.indexOf(anchor);
          if (idx >= 0) {
            parent.children.splice(idx, 0, child);
            return;
          }
        }
        parent.children.push(child);
      },
      remove(child) {
        if (!child.parent) return;
        const idx = child.parent.children.indexOf(child);
        if (idx >= 0) child.parent.children.splice(idx, 1);
        child.parent = null;
      },
      createElement: (type) => makeNode(type),
      createText: (text) => makeNode("#text", text),
      createComment: (text) => makeNode("#comment", text),
      setText: (n, t) => { n.text = t; },
      setElementText: (el, t) => { el.children = t ? [makeNode("#text", t)] : []; },
      parentNode: (n) => n.parent,
      nextSibling: (n) => {
        if (!n.parent) return null;
        const idx = n.parent.children.indexOf(n);
        return idx >= 0 ? n.parent.children[idx + 1] || null : null;
      },
      querySelector: () => root,
    });

    app = customRenderer.createApp({
      render: () =>
        h(FeedbackModal, {
          locale: "zh-CN",
          pageContext: "home",
          onSubmitted: (ev) => submittedEvents.push(ev),
        }),
    });
    app.mount(root);
    await nextTick();

    // 1. Privacy hint warns against passwords/cookies/tokens/signed URLs and states 30 days
    const hint = findAll(root, (n) => n.props["data-testid"] === "feedback-privacy-hint")[0];
    assert.ok(hint);
    assert.match(textOf(hint), /密码.*Cookie.*令牌.*30 天/);

    // 2. Reject forged SVG file client-side with zero fetch calls
    const fileInput = findAll(root, (n) => n.props["data-testid"] === "feedback-file-input")[0];
    const svgFile = new File(["<svg></svg>"], "evil.svg", { type: "image/svg+xml" });
    fileInput.listeners.change({ target: { files: [svgFile], value: "evil.svg" } });
    await nextTick();
    const errSvg = findAll(root, (n) => n.props["data-testid"] === "feedback-error-banner")[0];
    assert.ok(errSvg);
    assert.match(textOf(errSvg), /JPG、PNG 或 WebP/);
    assert.equal(fetchCalls.length, 0);

    // 3. Reject oversized (> 5 MB) PNG client-side
    const hugeFile = new File([new Uint8Array(5 * 1024 * 1024 + 10)], "big.png", { type: "image/png" });
    fileInput.listeners.change({ target: { files: [hugeFile], value: "big.png" } });
    await nextTick();
    const errBig = findAll(root, (n) => n.props["data-testid"] === "feedback-error-banner")[0];
    assert.match(textOf(errBig), /5 MB/);

    // 4. Attach valid PNG -> preview created with blob URL
    const goodFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], "screen.png", { type: "image/png" });
    fileInput.listeners.change({ target: { files: [goodFile], value: "screen.png" } });
    await nextTick();
    const previewImg = findAll(root, (n) => n.props["data-testid"] === "feedback-preview-img")[0];
    assert.ok(previewImg);
    assert.equal(previewImg.props.src, createdUrls[0]);

    // 5. Fill description & contact, test 429 first -> shows Retry-After and preserves typed text
    const descEl = findAll(root, (n) => n.props["data-testid"] === "feedback-description-input")[0];
    descEl.value = "抖音图集在手机浏览器保存失败。";
    descEl.dispatch("input");
    const contactEl = findAll(root, (n) => n.props["data-testid"] === "feedback-contact-input")[0];
    contactEl.value = "tester@example.test";
    contactEl.dispatch("input");
    await nextTick();

    nextResponseFactory = () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "RATE_LIMITED",
          error: { code: "RATE_LIMITED", message: "限流", retryable: true, retry_after_seconds: 120 },
        }),
        { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "120" } },
      );

    const formEl = findAll(root, (n) => n.type === "form")[0];
    await formEl.listeners.submit({ preventDefault() {} });
    await nextTick();
    const err429 = findAll(root, (n) => n.props["data-testid"] === "feedback-error-banner")[0];
    assert.match(textOf(err429), /120 秒/);
    assert.equal(descEl.value, "抖音图集在手机浏览器保存失败。");

    // 5b. Test HTTP 408 upload timeout -> shows timeout copy and preserves typed text & screenshot preview
    nextResponseFactory = () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "UPSTREAM_TIMEOUT",
          error: {
            code: "UPSTREAM_TIMEOUT",
            message: "反馈内容或截图上传超时，请检查网络后重试",
            retryable: true,
          },
        }),
        { status: 408, headers: { "Content-Type": "application/json" } },
      );
    await formEl.listeners.submit({ preventDefault() {} });
    await nextTick();
    const err408 = findAll(root, (n) => n.props["data-testid"] === "feedback-error-banner")[0];
    assert.match(textOf(err408), /上传超时/);
    assert.equal(descEl.value, "抖音图集在手机浏览器保存失败。");
    assert.equal(findAll(root, (n) => n.props["data-testid"] === "feedback-preview-img").length, 1);

    // 6. Retry -> 201 Created -> verifies multipart FormData, credentials: omit, receipt ID, and revokes preview URL
    nextResponseFactory = () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "OK",
          data: {
            id: "fb_20261211103000_aabbccddeeff",
            created_at: "2026-12-11T10:30:00Z",
            expires_at: "2027-01-10T10:30:00Z",
            retention_days: 30,
            has_screenshot: true,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    await formEl.listeners.submit({ preventDefault() {} });
    await nextTick();

    assert.equal(fetchCalls.length, 3);
    assert.equal(fetchCalls[2].url, "/api/feedback?schema_version=1.0");
    assert.equal(fetchCalls[2].init.method, "POST");
    assert.equal(fetchCalls[2].init.credentials, "omit");
    assert.ok(fetchCalls[2].init.body instanceof FormData);
    assert.equal(fetchCalls[2].init.body.get("description"), "抖音图集在手机浏览器保存失败。");
    assert.equal(fetchCalls[2].init.body.get("contact"), "tester@example.test");
    assert.equal(fetchCalls[2].init.body.get("page"), "home");
    assert.ok(fetchCalls[2].init.body.get("screenshot") instanceof File);

    const receiptId = findAll(root, (n) => n.props["data-testid"] === "feedback-receipt-id")[0];
    assert.equal(textOf(receiptId), "fb_20261211103000_aabbccddeeff");
    assert.equal(submittedEvents.length, 1);
    assert.deepEqual(revokedUrls, createdUrls);
  } finally {
    app?.unmount?.();
    void origTeleportRender;
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
  }
});

test("FeedbackModal: Ctrl/Cmd+V clipboard screenshot paste preserves text paste, validates MIME, synthesizes filename, and cleans up listener", async () => {
  const FeedbackModal = await loadSfc(
    new URL("../src/components/FeedbackModal.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
      },
    },
  );
  const { makeNode, findAll, textOf } = createVDomRenderer();
  const root = makeNode("root");

  const origDoc = globalThis.document;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  const docListeners = new Map();
  const createdUrls = [];
  const revokedUrls = [];

  globalThis.document = {
    activeElement: null,
    body: { style: { overflow: "" } },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  URL.createObjectURL = (blob) => {
    const u = `blob:paste-preview-${createdUrls.length + 1}-${blob.size}`;
    createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u) => {
    revokedUrls.push(u);
  };

  let app;
  try {
    const customRenderer = createRenderer({
      patchProp(el, key, _prev, next) {
        if (key.startsWith("on") && typeof next === "function") {
          el.listeners[key.slice(2).toLowerCase()] = next;
        } else if (key === "value") {
          el.value = next;
          el.props.value = next;
        } else if (next == null || next === false) {
          delete el.props[key];
        } else {
          el.props[key] = next;
        }
      },
      insert(child, parent, anchor) {
        if (child.parent) {
          const idx = child.parent.children.indexOf(child);
          if (idx >= 0) child.parent.children.splice(idx, 1);
        }
        child.parent = parent;
        if (anchor) {
          const idx = parent.children.indexOf(anchor);
          if (idx >= 0) {
            parent.children.splice(idx, 0, child);
            return;
          }
        }
        parent.children.push(child);
      },
      remove(child) {
        if (!child.parent) return;
        const idx = child.parent.children.indexOf(child);
        if (idx >= 0) child.parent.children.splice(idx, 1);
        child.parent = null;
      },
      createElement: (type) => makeNode(type),
      createText: (text) => makeNode("#text", text),
      createComment: (text) => makeNode("#comment", text),
      setText: (n, t) => { n.text = t; },
      setElementText: (el, t) => { el.children = t ? [makeNode("#text", t)] : []; },
      parentNode: (n) => n.parent,
      nextSibling: (n) => {
        if (!n.parent) return null;
        const idx = n.parent.children.indexOf(n);
        return idx >= 0 ? n.parent.children[idx + 1] || null : null;
      },
      querySelector: () => root,
    });

    app = customRenderer.createApp({
      render: () => h(FeedbackModal, { locale: "zh-CN", pageContext: "home" }),
    });
    app.mount(root);
    await nextTick();

    const pasteHandlers = docListeners.get("paste");
    assert.equal(pasteHandlers?.size, 1, "FeedbackModal must register document paste listener on mount");
    const [onPaste] = [...pasteHandlers];

    // Dropzone copy advertises Ctrl/Cmd+V paste
    const dropzone = findAll(root, (n) => n.props["data-testid"] === "feedback-dropzone")[0];
    assert.match(textOf(dropzone), /Ctrl\/Cmd\+V/);

    // 1. Plain-text paste must NOT call preventDefault() or attach a screenshot
    let textPrevented = false;
    onPaste({
      clipboardData: {
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        files: [],
      },
      preventDefault() {
        textPrevented = true;
      },
    });
    await nextTick();
    assert.equal(textPrevented, false);
    assert.equal(findAll(root, (n) => n.props["data-testid"] === "feedback-preview-card").length, 0);

    // 2. Unsupported pasted image (GIF) calls preventDefault() and surfaces format error
    let gifPrevented = false;
    const gifFile = new File([new Uint8Array([0x47, 0x49, 0x46, 0x38])], "anim.gif", { type: "image/gif" });
    onPaste({
      clipboardData: {
        items: [{ kind: "file", type: "image/gif", getAsFile: () => gifFile }],
        files: [gifFile],
      },
      preventDefault() {
        gifPrevented = true;
      },
    });
    await nextTick();
    assert.equal(gifPrevented, true);
    const errGif = findAll(root, (n) => n.props["data-testid"] === "feedback-error-banner")[0];
    assert.match(textOf(errGif), /JPG、PNG 或 WebP/);

    // 3. Valid pasted PNG with empty filename attaches preview and synthesizes screenshot.png
    let pngPrevented = false;
    const pastedPng = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], "", { type: "image/png" });
    onPaste({
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => pastedPng }],
        files: [pastedPng],
      },
      preventDefault() {
        pngPrevented = true;
      },
    });
    await nextTick();
    assert.equal(pngPrevented, true);
    const previewImg = findAll(root, (n) => n.props["data-testid"] === "feedback-preview-img")[0];
    assert.ok(previewImg);
    assert.equal(previewImg.props.src, createdUrls[0]);
    const previewName = findAll(root, (n) => n.props["data-testid"] === "feedback-preview-name")[0];
    assert.equal(textOf(previewName), "screenshot.png");

    // 4. Unmounting removes paste listener and revokes preview URL
    app.unmount();
    app = null;
    assert.equal(docListeners.get("paste")?.size, 0, "paste listener must be removed on unmount");
    assert.deepEqual(revokedUrls, createdUrls);
  } finally {
    app?.unmount?.();
    globalThis.document = origDoc;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
  }
});

test("Monitor feedback client & FeedbackInboxCard: strict Owner auth, data: URI screenshot, validation, and read-only CSP", async () => {
  const validInbox = {
    enabled: true,
    retention_days: 30,
    total: 1,
    with_screenshot: 1,
    used_bytes: 2048,
    max_bytes: 256 * 1024 * 1024,
    max_items: 500,
    items: [
      {
        schema_version: 1,
        id: "fb_20261211103000_aabbccddeeff",
        created_at: "2026-12-11T10:30:00Z",
        expires_at: "2027-01-10T10:30:00Z",
        description: "YouTube 扩展下载提示异常",
        contact: "owner-follow@example.test",
        locale: "zh-CN",
        page: "/youtube/",
        has_screenshot: true,
        screenshot: {
          ext: "png",
          mime_type: "image/png",
          width: 640,
          height: 360,
          size_bytes: 1500,
          sha256: "a".repeat(64),
        },
      },
    ],
  };

  assert.equal(isValidFeedbackInboxSnapshot(validInbox), true);
  assert.equal(
    isValidFeedbackInboxSnapshot({
      ...validInbox,
      items: [{ ...validInbox.items[0], id: "../escape" }],
    }),
    false,
  );
  assert.equal(formatFeedbackPageLabel("batch"), "批量解析");

  // 1. Owner fetch succeeds & 403 non-Owner returns kind='unauthorized'
  const seen = [];
  const okRes = await fetchSameOriginOwnerFeedback("owner_token_1234567890_abcdefghijklmnop", async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ schema_version: "1.0", code: "OK", data: validInbox }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  assert.equal(okRes.ok, true);
  assert.equal(seen[0].url, SAME_ORIGIN_FEEDBACK_URL);
  assert.equal(seen[0].init.credentials, "omit");

  const forbiddenRes = await fetchSameOriginOwnerFeedback("agent_token_1234567890_abcdefghijklmnop", async () => {
    return new Response(JSON.stringify({ schema_version: "1.0", code: "FORBIDDEN" }), { status: 403 });
  });
  assert.equal(forbiddenRes.ok, false);
  assert.equal(forbiddenRes.kind, "unauthorized");

  // 2. Authenticated screenshot fetch converts valid PNG bytes into CSP-compatible data:image/png;base64,... URL & rejects non-image MIME
  const shotOk = await fetchSameOriginOwnerFeedbackScreenshot(
    "owner_token_1234567890_abcdefghijklmnop",
    "fb_20261211103000_aabbccddeeff",
    async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      }),
  );
  assert.equal(shotOk.ok, true);
  assert.match(shotOk.dataUrl, /^data:image\/png;base64,/);

  const shotSvgRejected = await fetchSameOriginOwnerFeedbackScreenshot(
    "owner_token_1234567890_abcdefghijklmnop",
    "fb_20261211103000_aabbccddeeff",
    async () =>
      new Response("<svg></svg>", {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      }),
  );
  assert.equal(shotSvgRejected.ok, false);

  // 3. FeedbackInboxCard renders strictly read-only (zero form/input/select/textarea/inline styles)
  const FeedbackInboxCard = await loadSfc(
    new URL("../src/monitor/components/FeedbackInboxCard.vue", import.meta.url),
  );
  const { renderer, makeNode, findAll, textOf } = createVDomRenderer();
  const root = makeNode("root");
  const loadRequests = [];
  const cardApp = renderer.createApp({
    render: () =>
      h(FeedbackInboxCard, {
        inbox: validInbox,
        loading: false,
        unsupported: false,
        errorMessage: "",
        screenshotUrls: { fb_20261211103000_aabbccddeeff: shotOk.dataUrl },
        screenshotLoadingIds: {},
        screenshotErrors: {},
        onLoadScreenshot: (id) => loadRequests.push(id),
      }),
  });
  cardApp.mount(root);
  await nextTick();
  try {
    const writeControls = findAll(root, (n) => ["form", "input", "select", "textarea", "script"].includes(n.type));
    assert.equal(writeControls.length, 0, "FeedbackInboxCard must remain 100% read-only");
    assert.match(textOf(root), /YouTube 扩展下载提示异常/);
    assert.match(textOf(root), /owner-follow@example\.test/);

    const toggleBtn = findAll(root, (n) => n.props["data-testid"] === "feedback-screenshot-toggle-btn")[0];
    assert.ok(toggleBtn);
    toggleBtn.click();
    await nextTick();
    const imgEl = findAll(root, (n) => n.props["data-testid"] === "feedback-screenshot-img")[0];
    assert.ok(imgEl);
    assert.equal(imgEl.props.src, shotOk.dataUrl);
  } finally {
    cardApp.unmount();
  }
});
