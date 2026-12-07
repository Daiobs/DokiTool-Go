import test from "node:test";
import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { createRenderer, h, nextTick, ref } from "vue";
import { loadSfc } from "./helpers/loadSfc.mjs";

import { useVideoStore } from "../src/stores/video.ts";
import {
  invalidateExtensionPingCache,
  parseTikTokViaExtension,
  parseYouTubeViaExtension,
} from "../src/services/extensionBridge.ts";
import { useVideoParser } from "../src/composables/useVideoParser.ts";
import {
  downloadBlob,
  MOBILE_BLOB_MAX_BYTES,
  MOBILE_BLOB_TOTAL_BUDGET_BYTES,
  revokeAllRetainedBlobs,
} from "../src/downloads/blob.ts";
import { localizeDownloadError } from "../src/utils/downloadI18n.ts";

const CJK_RE = /[\u4e00-\u9fff]/;

function makeMemoryNode(type, text = "") {
  return {
    type,
    text,
    props: {},
    style: {},
    children: [],
    parent: null,
  };
}

function createMemoryRenderer() {
  return createRenderer({
    patchProp(el, key, _prev, next) {
      if (key === "style" && next && typeof next === "object") {
        el.style = { ...next };
      }
      el.props[key] = next;
    },
    insert(child, parent, anchor) {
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
    createElement: (tag) => makeMemoryNode(tag),
    createText: (text) => makeMemoryNode("#text", text),
    createComment: (text) => makeMemoryNode("#comment", text),
    setText: (node, text) => {
      node.text = text;
    },
    setElementText: (el, text) => {
      el.children = [makeMemoryNode("#text", text)];
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) => {
      if (!node.parent) return null;
      const idx = node.parent.children.indexOf(node);
      return idx >= 0 ? node.parent.children[idx + 1] ?? null : null;
    },
    querySelector: () => null,
    setScopeId: () => {},
    cloneNode: (node) => ({ ...node, children: [...node.children] }),
  });
}

function findAll(node, pred, out = []) {
  if (!node) return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) findAll(child, pred, out);
  return out;
}

function textOf(node) {
  if (!node) return "";
  if (node.type === "#text") return node.text || "";
  return (node.children || []).map(textOf).join("");
}

test("Batch 1B [Low-C1]: useVideoStore removes all 7 zero-consumer dead progress & activeDownloads exports", () => {
  setActivePinia(createPinia());
  const store = useVideoStore();
  for (const removed of [
    "showProgress",
    "progressText",
    "progressStatus",
    "progressPercent",
    "setProgress",
    "hideProgress",
    "activeDownloads",
  ]) {
    assert.equal(removed in store, false, `dead store property ${removed} must be removed`);
  }
  assert.equal(typeof store.setResult, "function");
  assert.equal(typeof store.addDownload, "function");
});

test("Batch 1B [RSI-06]: cancelling cooperative extension parse aborts caller immediately and serializes same-channel resubmission without colliding on finalize slot", async () => {
  const prevChrome = globalThis.chrome;
  invalidateExtensionPingCache();

  const dispatched = [];
  const pendingCallbacks = [];
  globalThis.chrome = {
    runtime: {
      sendMessage: (_extId, msg, cb) => {
        dispatched.push(msg.type);
        pendingCallbacks.push({ type: msg.type, cb });
      },
    },
  };

  try {
    // 1. Start YouTube extension parse #1 and abort immediately via AbortController
    const ac1 = new AbortController();
    const p1 = parseYouTubeViaExtension("dQw4w9WgXcQ", {
      locale: "zh-CN",
      signal: ac1.signal,
      timeoutMs: 5000,
    });
    await Promise.resolve();
    assert.deepEqual(dispatched, ["WEB_EXT_PARSE_YOUTUBE"]);
    ac1.abort();
    const res1 = await p1;
    assert.equal(res1.ok, false);
    assert.equal(res1.code, "ABORTED");

    // 2. Immediately resubmit YouTube parse #2 while extension #1 is still in flight:
    //    must wait for slot release (calling onWaitingPreviousCancel) instead of firing concurrently!
    let waitedForPrev = 0;
    const ac2 = new AbortController();
    const p2 = parseYouTubeViaExtension("9bZkp7q19f0", {
      locale: "en",
      signal: ac2.signal,
      timeoutMs: 5000,
      onWaitingPreviousCancel: () => {
        waitedForPrev += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(waitedForPrev, 1, "resubmitted YouTube parse must wait for cancelled #1 slot");
    assert.equal(
      dispatched.filter((t) => t === "WEB_EXT_PARSE_YOUTUBE").length,
      1,
      "must NOT dispatch second WEB_EXT_PARSE_YOUTUBE concurrently while #1 is still settling",
    );

    // 3. Independent channel (TikTok) is NOT blocked by a settling YouTube cancel
    const pTikTok = parseTikTokViaExtension("https://www.tiktok.com/@a/video/123", {
      locale: "en",
      timeoutMs: 5000,
    });
    await Promise.resolve();
    assert.equal(
      dispatched.filter((t) => t === "WEB_EXT_PARSE_TIKTOK").length,
      1,
      "TikTok parse must proceed independently of YouTube slot",
    );
    pendingCallbacks.find((x) => x.type === "WEB_EXT_PARSE_TIKTOK").cb({
      ok: true,
      data: { media: { platform: "tiktok", items: [] } },
    });
    const ttRes = await pTikTok;
    assert.equal(ttRes.ok, true);

    // 4. Once YouTube #1 settles in extension background, queued YouTube #2 dispatches cleanly
    pendingCallbacks[0].cb({
      ok: true,
      data: { media: { platform: "youtube", items: [] } },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      dispatched.filter((t) => t === "WEB_EXT_PARSE_YOUTUBE").length,
      2,
      "YouTube #2 must dispatch after #1 settles",
    );
    pendingCallbacks[pendingCallbacks.length - 1].cb({
      ok: true,
      data: { media: { platform: "youtube", items: [] } },
    });
    const res2 = await p2;
    assert.equal(res2.ok, true);

    // 5. Aborting a queued waiter wakes immediately without dispatching
    const ac3 = new AbortController();
    const p3 = parseYouTubeViaExtension("aaaaaaaaaaa", {
      signal: ac3.signal,
      timeoutMs: 5000,
    });
    ac3.abort();
    await p3;
    const ac4 = new AbortController();
    const p4 = parseYouTubeViaExtension("bbbbbbbbbbb", {
      signal: ac4.signal,
      timeoutMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 10));
    ac4.abort();
    const res4 = await p4;
    assert.equal(res4.ok, false);
    assert.equal(res4.code, "ABORTED");
    // Settle #3 callback so slot is clean
    pendingCallbacks[pendingCallbacks.length - 1].cb({ ok: false, code: "TIMEOUT", error: "done" });
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("Batch 1B [RSI-07]: homepage standard parse retries 429 with backoff, enforces post-error cooldown, clears on URL edit, and disables HeroSection retry buttons", async () => {
  setActivePinia(createPinia());
  const videoStore = useVideoStore();
  const locale = ref("en");
  const prevFetch = globalThis.fetch;

  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "RATE_LIMITED",
          error: {
            code: "RATE_LIMITED",
            message: "Too many requests",
            retryable: true,
            retry_after_seconds: 1,
          },
        }),
        { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "1" } },
      );
    }
    return new Response(
      JSON.stringify({
        schema_version: "1.0",
        code: "OK",
        data: {
          platform: "douyin",
          content_id: "7400000000000000123",
          source_url: "https://www.douyin.com/video/7400000000000000123",
          title: "Recovered after 429",
          items: [
            {
              id: "video-1",
              type: "video",
              index: 1,
              state: "ready",
              default: { variant_id: "v-1", url: "https://v26-web.douyinvod.com/test.mp4" },
              variants: [
                {
                  id: "v-1",
                  state: "ready",
                  metadata: { has_audio: true, width: 1080, height: 1920 },
                  delivery: {
                    kind: "file",
                    sources: [{ url: "https://v26-web.douyinvod.com/test.mp4" }],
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

  try {
    const parser = useVideoParser({
      videoStore,
      locale,
      showToast: () => {},
    });
    parser.inputUrl.value = "https://www.douyin.com/video/7400000000000000123";
    await parser.parseVideo();
    assert.equal(fetchCalls, 2, "standard single-URL parse must auto-retry 429 once via withRateLimitRetry");
    assert.equal(videoStore.resultData?.title, "Recovered after 429");
    assert.equal(parser.retryCooldownSeconds.value, 0);

    // Next: UPSTREAM_BLOCKED triggers 5s retry cooldown and blocks immediate duplicate clicks
    let blockedCalls = 0;
    globalThis.fetch = async () => {
      blockedCalls += 1;
      return new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "UPSTREAM_BLOCKED",
          error: { code: "UPSTREAM_BLOCKED", message: "blocked", retryable: true },
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    };
    parser.inputUrl.value = "https://www.douyin.com/video/7400000000000000456";
    await parser.parseVideo();
    assert.equal(blockedCalls, 1);
    assert.equal(parser.retryCooldownSeconds.value, 5);

    // Immediate duplicate parseVideo() while cooling down is ignored
    await parser.parseVideo();
    assert.equal(blockedCalls, 1, "parseVideo must ignore spam clicks while retryCooldownSeconds > 0");

    // Editing inputUrl immediately clears cooldown so a different link parses right away
    parser.inputUrl.value = "https://www.douyin.com/video/7400000000000000789";
    assert.equal(parser.retryCooldownSeconds.value, 0);

    // P1-185-2 regression: local PLATFORM_MISMATCH never starts a retry cooldown
    parser.currentPlatform.value = "douyin";
    parser.inputUrl.value = "https://www.bilibili.com/video/BV1xx411c7mD";
    await parser.parseVideo();
    assert.equal(parser.parseErrorCode.value, "PLATFORM_MISMATCH");
    assert.equal(
      parser.retryCooldownSeconds.value,
      0,
      "PLATFORM_MISMATCH local preflight must NOT start retry cooldown",
    );
    parser.currentPlatform.value = "all";

    // P2-185-2 regression: TikTok server fallback (without extension) also auto-retries transient 429
    let tiktokCalls = 0;
    const prevChrome = globalThis.chrome;
    globalThis.chrome = undefined;
    globalThis.fetch = async () => {
      tiktokCalls += 1;
      if (tiktokCalls === 1) {
        return new Response(
          JSON.stringify({
            schema_version: "1.0",
            code: "RATE_LIMITED",
            error: {
              code: "RATE_LIMITED",
              message: "Rate limited",
              retryable: true,
              retry_after_seconds: 1,
            },
          }),
          { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "1" } },
        );
      }
      return new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "OK",
          data: {
            platform: "tiktok",
            content_id: "7400000000000000999",
            source_url: "https://www.tiktok.com/@demo/video/7400000000000000999",
            title: "TikTok recovered after 429",
            items: [
              {
                id: "video-1",
                type: "video",
                index: 1,
                state: "ready",
                default: { variant_id: "v-1", url: "https://v16-webapp.tiktokcdn.com/video.mp4" },
                variants: [
                  {
                    id: "v-1",
                    state: "ready",
                    metadata: { has_audio: true, width: 720, height: 1280 },
                    delivery: {
                      kind: "file",
                      sources: [{ url: "https://v16-webapp.tiktokcdn.com/video.mp4" }],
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
    try {
      parser.inputUrl.value = "https://www.tiktok.com/@demo/video/7400000000000000999";
      await parser.parseVideo();
      assert.equal(tiktokCalls, 2, "TikTok server fallback must auto-retry transient 429 via withRateLimitRetry");
      assert.equal(videoStore.resultData?.title, "TikTok recovered after 429");
      assert.equal(parser.retryCooldownSeconds.value, 0);
    } finally {
      globalThis.chrome = prevChrome;
    }

    // Mounted HeroSection.vue disables retry & submit buttons and shows countdown text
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
    const renderer = createMemoryRenderer();
    const root = makeMemoryNode("div");
    const app = renderer.createApp({
      render: () =>
        h(HeroSection, {
          inputUrl: "https://www.douyin.com/video/7400000000000000456",
          isReady: true,
          isMobile: false,
          isLoading: false,
          isError: true,
          parseError: "Rate limited",
          parseErrorCode: "RATE_LIMITED",
          parseErrorStatus: 429,
          parseErrorRetryable: true,
          retryCooldownSeconds: 4,
          locale: "en",
          currentPlatform: "all",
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
      assert.ok(retryBtn);
      assert.equal(retryBtn.props.disabled, true);
      assert.match(textOf(retryBtn), /4s/);

      const submitBtn = findAll(root, (n) =>
        String(n.props?.class || "").includes("hero-submit-btn"),
      )[0];
      assert.ok(submitBtn);
      assert.equal(submitBtn.props.disabled, true);
      assert.match(textOf(submitBtn), /4s/);
    } finally {
      app.unmount();
    }
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Batch 1B [RSI-10]: mobile Blob memory safety RangeErrors honor locale='en' with zero CJK leaks and localizeDownloadError translates Chinese originals", async () => {
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevFetch = globalThis.fetch;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  revokeAllRetainedBlobs();

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" },
  });

  try {
    // 1. Over single-file 150 MB mobile limit with locale="en" -> English RangeError, zero CJK
    globalThis.fetch = async () =>
      new Response(new ReadableStream({ start(c) { c.close(); } }), {
        status: 200,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(MOBILE_BLOB_MAX_BYTES + 1024),
        },
      });
    await assert.rejects(
      downloadBlob(
        {
          id: "mob-en-150",
          url: "https://v26-web.douyinvod.com/huge.mp4",
          routes: [],
          filename: "huge.mp4",
          locale: "en",
        },
        new AbortController().signal,
        () => {},
      ),
      (err) => {
        assert.ok(err instanceof RangeError);
        assert.match(err.message, /150 MB/);
        assert.equal(CJK_RE.test(err.message), false, `EN mobile RangeError leaked CJK: ${err.message}`);
        return true;
      },
    );

    // 2. Cumulative 180 MB retained budget check via downloadBlob with locale="en"
    let blobSeq = 0;
    URL.createObjectURL = () => `blob:test-${++blobSeq}`;
    URL.revokeObjectURL = () => {};
    const prevDoc = globalThis.document;
    globalThis.document = {
      createElement: () => ({ click() {}, remove() {}, setAttribute() {}, style: {} }),
      body: { appendChild() {}, removeChild() {} },
    };
    try {
      const oneMiB = new Uint8Array(1024 * 1024);
      let callIdx = 0;
      globalThis.fetch = async () => {
        callIdx += 1;
        if (callIdx === 1) {
          // 110 MiB first download (reuses single 1 MiB buffer, succeeds cleanly)
          let sent = 0;
          return new Response(
            new ReadableStream({
              pull(c) {
                if (sent < 110) {
                  sent += 1;
                  c.enqueue(oneMiB);
                } else {
                  c.close();
                }
              },
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "video/mp4",
                "Content-Length": String(110 * 1024 * 1024),
              },
            },
          );
        }
        // Second 100 MiB download (<= 150 MiB single limit, but 110 + 100 = 210 > 180 MiB total budget!)
        return new Response(new ReadableStream({ start(c) { c.close(); } }), {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": String(100 * 1024 * 1024),
          },
        });
      };
      await downloadBlob(
        {
          id: "mob-en-retain-1",
          url: "https://v26-web.douyinvod.com/a.mp4",
          routes: [],
          filename: "a.mp4",
          locale: "en",
        },
        new AbortController().signal,
        () => {},
      );
      await assert.rejects(
        downloadBlob(
          {
            id: "mob-en-retain-2",
            url: "https://v26-web.douyinvod.com/b.mp4",
            routes: [],
            filename: "b.mp4",
            locale: "en",
          },
          new AbortController().signal,
          () => {},
        ),
        (err) => {
          assert.ok(err instanceof RangeError);
          assert.match(err.message, /180 MB/);
          assert.equal(CJK_RE.test(err.message), false, `EN mobile budget RangeError leaked CJK: ${err.message}`);
          return true;
        },
      );
      assert.equal(MOBILE_BLOB_TOTAL_BUDGET_BYTES, 180 * 1024 * 1024);
    } finally {
      globalThis.document = prevDoc;
      revokeAllRetainedBlobs();
    }

    // 3. localizeDownloadError dynamically translates all Chinese mobile OOM & route errors to English
    for (const zh of [
      "没有可用的下载线路",
      "文件体积超过移动端内存安全上限（150 MB），请点击「打开源链接」由系统浏览器直接保存",
      "移动端浏览器仍有刚保存的大文件尚未释放内存（总预算 180 MB），请等待约 12 秒后再试，或点击「打开源链接」直接保存",
      "移动端浏览器累计待释放内存超过安全上限（180 MB），请等待约 9 秒后再试，或点击「打开源链接」直接保存",
    ]) {
      const en = localizeDownloadError(zh, undefined, "en");
      assert.equal(CJK_RE.test(en), false, `localizeDownloadError leaked CJK for "${zh}": "${en}"`);
      assert.equal(localizeDownloadError(zh, undefined, "zh-CN"), zh);
    }
  } finally {
    globalThis.fetch = prevFetch;
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
    revokeAllRetainedBlobs();
    if (prevNavigator) {
      Object.defineProperty(globalThis, "navigator", prevNavigator);
    } else {
      delete globalThis.navigator;
    }
  }
});
