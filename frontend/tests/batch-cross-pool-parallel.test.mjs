import test from "node:test";
import assert from "node:assert/strict";
import { createSSRApp, effectScope, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import {
  MAX_PACER_RETRY_AFTER_SECONDS,
  RATE_LIMIT_SAFETY_MARGIN_MS,
  createRateLimitPacer,
} from "../src/core/rateLimitPacer.ts";
import {
  createBatchPoolCoordinator,
  BATCH_POOL_LOCK_PREFIX,
  BATCH_PACER_STORAGE_KEY_PREFIX,
} from "../src/utils/batchPoolCoordinator.ts";
import {
  DEFAULT_BATCH_MAX_CONCURRENCY,
  useBatchParser,
} from "../src/composables/useBatchParser.ts";
import { HttpStatusError } from "../src/composables/useVideoParser.ts";
import { loadSfc } from "./helpers/loadSfc.mjs";

function makeEnvelope(id, platform = "douyin", url = `https://cdn.example.com/${id}.mp4`) {
  return {
    schema_version: "1.0",
    code: "OK",
    data: {
      platform,
      content_id: id,
      title: `Demo ${id}`,
      author: { name: "Creator" },
      default_item_id: `item-${id}`,
      items: [
        {
          id: `item-${id}`,
          type: "video",
          state: "ready",
          cover: { url: `https://cdn.example.com/${id}.jpg` },
          default: { variant_id: "v-1080", source_id: "s-1", url },
          variants: [
            {
              id: "v-1080",
              label: "1080p",
              metadata: {
                width: 1080,
                height: 1920,
                extension: "mp4",
                has_audio: true,
                duration_ms: 10_000,
              },
              delivery: {
                kind: "file",
                sources: [{ id: "s-1", url, browser_fetch: "allowed" }],
              },
            },
          ],
        },
      ],
    },
  };
}

function makeFastPacer(clockRef = { now: 10_000 }) {
  return createRateLimitPacer({
    interItemGapMs: 0,
    now: () => clockRef.now,
    sleep: async (ms, signal) => {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      clockRef.now += ms;
    },
  });
}

function createMockWebLocks() {
  const held = new Set();
  const queues = new Map();
  const events = [];

  function pump(name) {
    if (held.has(name)) return;
    const q = queues.get(name);
    while (q && q.length > 0) {
      const next = q.shift();
      if (next.canceled) continue;
      next.cleanup?.();
      held.add(name);
      events.push({ type: "acquire", name });
      Promise.resolve()
        .then(() => next.callback({ name, mode: "exclusive" }))
        .then(
          (val) => {
            held.delete(name);
            events.push({ type: "release", name });
            pump(name);
            next.resolve(val);
          },
          (err) => {
            held.delete(name);
            events.push({ type: "release", name });
            pump(name);
            next.reject(err);
          },
        );
      return;
    }
  }

  return {
    events,
    held,
    request(name, options, callback) {
      const signal = options?.signal;
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason ?? new DOMException("Aborted", "AbortError"),
        );
      }
      return new Promise((resolve, reject) => {
        const waiter = { callback, resolve, reject, canceled: false, cleanup: null };
        const onAbort = () => {
          if (waiter.canceled) return;
          waiter.canceled = true;
          const q = queues.get(name);
          if (q) {
            const idx = q.indexOf(waiter);
            if (idx >= 0) q.splice(idx, 1);
          }
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        };
        if (signal) {
          waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
          signal.addEventListener("abort", onAbort, { once: true });
        }
        if (!queues.has(name)) queues.set(name, []);
        queues.get(name).push(waiter);
        pump(name);
      });
    },
  };
}

function createMockBroadcastHub() {
  const peers = new Set();
  let closedCount = 0;
  return {
    get activeCount() {
      return peers.size;
    },
    get closedCount() {
      return closedCount;
    },
    factory: () => {
      const ch = {
        onmessage: null,
        postMessage(data) {
          const clone = structuredClone(data);
          for (const other of peers) {
            if (other !== ch) {
              other.onmessage?.({ data: clone });
            }
          }
        },
        close() {
          if (peers.delete(ch)) {
            closedCount++;
          }
        },
      };
      peers.add(ch);
      return ch;
    },
  };
}

async function waitUntil(pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 8));
  }
}

test("same-pool batch preserves strict concurrency=1 and exact original order with 0 extra 429s", async () => {
  const locale = ref("zh-CN");
  const pacer = makeFastPacer();
  let activeParse = 0;
  let maxActiveParse = 0;
  const startedOrder = [];

  const batch = useBatchParser({
    locale,
    pacer,
    fetchParse: async (url) => {
      activeParse++;
      maxActiveParse = Math.max(maxActiveParse, activeParse);
      startedOrder.push(url);
      await new Promise((r) => setTimeout(r, 12));
      activeParse--;
      const id = url.slice(-4);
      return { payload: makeEnvelope(id, "douyin"), cacheHit: true };
    },
  });

  const urls = [
    "https://www.douyin.com/video/1111111111111110001",
    "https://www.douyin.com/video/1111111111111110002",
    "https://www.douyin.com/video/1111111111111110003",
    "https://www.douyin.com/video/1111111111111110004",
  ];
  batch.startBatch(urls.join("\n"));
  await waitUntil(() => !batch.isRunning.value);

  assert.equal(maxActiveParse, 1, "same-pool items must never overlap");
  assert.deepEqual(startedOrder, urls, "same-pool items must preserve strict FIFO order");
  assert.equal(batch.stats.value.success, 4);
  assert.deepEqual(
    batch.items.value.map((it) => it.index),
    [1, 2, 3, 4],
  );
});

test("cross-pool mixed batch eliminates slow HoL blocking while enforcing per-pool<=1 and global<=3 with fixed card order", async () => {
  const locale = ref("en");
  const pacer = makeFastPacer();
  const extensionState = ref({
    connected: true,
    version: "0.1.14",
    extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
    capabilities: ["youtube_parse", "tiktok_parse", "direct_download"],
    useSaveFilePicker: false,
  });

  const inFlightByPool = {
    parse: 0,
    slow_parse: 0,
    generic_slow: 0,
    youtube_ejs: 0,
    tiktok_finalize: 0,
  };
  const maxByPool = { ...inFlightByPool };
  let totalInFlight = 0;
  let maxTotalInFlight = 0;
  const finishOrder = [];
  let releaseSlowX = null;
  let releaseGeneric = null;

  const track = async (pool, id, work) => {
    inFlightByPool[pool]++;
    maxByPool[pool] = Math.max(maxByPool[pool], inFlightByPool[pool]);
    totalInFlight++;
    maxTotalInFlight = Math.max(maxTotalInFlight, totalInFlight);
    try {
      const res = await work();
      finishOrder.push(id);
      return res;
    } finally {
      inFlightByPool[pool]--;
      totalInFlight--;
    }
  };

  const batch = useBatchParser({
    locale,
    extensionState,
    pacer,
    pingExtension: async () => ({ ...extensionState.value }),
    fetchParse: async (url, signal) => {
      if (url.includes("x.com/u/status/1")) {
        return track("slow_parse", "x-1", async () => {
          await new Promise((resolve, reject) => {
            releaseSlowX = resolve;
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
          return { payload: makeEnvelope("x1", "x"), cacheHit: false };
        });
      }
      if (url.includes("instagram.com/reel/2")) {
        return track("slow_parse", "ig-2", async () => {
          await new Promise((r) => setTimeout(r, 15));
          return { payload: makeEnvelope("ig2", "instagram"), cacheHit: false };
        });
      }
      if (url.includes("vimeo.com/3")) {
        return track("generic_slow", "gen-3", async () => {
          await new Promise((resolve, reject) => {
            releaseGeneric = resolve;
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
          return { payload: makeEnvelope("gen3", "generic"), cacheHit: false };
        });
      }
      if (url.includes("douyin.com/video/4")) {
        return track("parse", "dy-4", async () => {
          await new Promise((r) => setTimeout(r, 10));
          return { payload: makeEnvelope("dy4", "douyin"), cacheHit: true };
        });
      }
      return track("parse", "dy-5", async () => {
        await new Promise((r) => setTimeout(r, 10));
        return { payload: makeEnvelope("dy5", "douyin"), cacheHit: true };
      });
    },
    parseYouTubeViaExtension: async (videoId) =>
      track("youtube_ejs", "yt-6", async () => {
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true, data: { media: makeEnvelope(videoId, "youtube").data } };
      }),
    parseTikTokViaExtension: async () =>
      track("tiktok_finalize", "tt-7", async () => {
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true, data: { media: makeEnvelope("tt7", "tiktok").data } };
      }),
  });

  batch.startBatch(
    [
      "https://x.com/u/status/1",
      "https://www.instagram.com/reel/2/",
      "https://vimeo.com/3",
      "https://www.douyin.com/video/4",
      "https://www.douyin.com/video/5",
      "https://youtu.be/dQw4w9WgXcQ",
      "https://www.tiktok.com/@demo/video/7123456789012345678",
    ].join("\n"),
  );

  // Even while slow #1 (x.com) and #3 (vimeo) are STILL blocked, fast #4/#5 (parse), #6 (youtube_ejs), #7 (tiktok) MUST finish!
  await waitUntil(() => Boolean(releaseSlowX) && Boolean(releaseGeneric) && batch.items.value[3].status === "success" && batch.items.value[4].status === "success");
  assert.equal(batch.items.value[0].status, "parsing", "slow x.com #1 is still in-flight");
  assert.equal(batch.items.value[1].status, "queued", "same-pool slow instagram #2 must stay queued behind x.com #1");
  assert.equal(batch.items.value[2].status, "parsing", "generic vimeo #3 is still in-flight");
  assert.equal(batch.items.value[3].status, "success", "fast douyin #4 bypassed HoL slow links");
  assert.equal(batch.items.value[4].status, "success", "fast douyin #5 bypassed HoL slow links");
  assert.equal(batch.activeItemIds.value.length, 3, "activeItemIds reports concurrent active items");

  // Unblock slow items and finish batch
  releaseSlowX();
  releaseGeneric();
  await waitUntil(() => !batch.isRunning.value);

  assert.equal(batch.stats.value.success, 7);
  assert.ok(
    maxTotalInFlight > 1 && maxTotalInFlight <= DEFAULT_BATCH_MAX_CONCURRENCY,
    `expected cross-pool concurrency in (1, ${DEFAULT_BATCH_MAX_CONCURRENCY}], got ${maxTotalInFlight}`,
  );
  for (const [pool, peak] of Object.entries(maxByPool)) {
    assert.ok(peak <= 1, `pool ${pool} exceeded ClientConcurrency=1 (peak=${peak})`);
  }
  assert.ok(
    finishOrder.indexOf("dy-4") < finishOrder.indexOf("x-1"),
    `fast item dy-4 must complete before slow HoL x-1: ${JSON.stringify(finishOrder)}`,
  );
  // Card array ordering MUST remain strictly fixed by original index 1..7
  assert.deepEqual(
    batch.items.value.map((it) => it.index),
    [1, 2, 3, 4, 5, 6, 7],
  );
});

test("TikTok 404 fallback releases tiktok_finalize lock BEFORE acquiring parse lock (zero deadlock, zero parse overlap)", async () => {
  const locale = ref("en");
  const pacer = makeFastPacer();
  const mockLocks = createMockWebLocks();
  const coordinator = createBatchPoolCoordinator({
    pacer,
    webLocks: mockLocks,
    createBroadcastChannel: null,
  });
  const extensionState = ref({
    connected: true,
    version: "0.1.14",
    extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
    capabilities: ["tiktok_parse"],
    useSaveFilePicker: false,
  });

  let activeParse = 0;
  let maxActiveParse = 0;
  let releaseDouyin = null;

  const batch = useBatchParser({
    locale,
    extensionState,
    pacer,
    poolCoordinator: coordinator,
    pingExtension: async () => ({ ...extensionState.value }),
    parseTikTokViaExtension: async () => {
      // Confirm tiktok_finalize lock is currently held while parse lock is NOT held by TikTok
      assert.equal(mockLocks.held.has(`${BATCH_POOL_LOCK_PREFIX}tiktok_finalize`), true);
      await new Promise((r) => setTimeout(r, 10));
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "接口不存在",
      };
    },
    fetchParse: async (url, signal) => {
      activeParse++;
      maxActiveParse = Math.max(maxActiveParse, activeParse);
      try {
        if (url.includes("douyin.com")) {
          // Hold parse lock while TikTok hits 404 and attempts fallback into `parse`
          await new Promise((resolve, reject) => {
            releaseDouyin = resolve;
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
          return { payload: makeEnvelope("dy1", "douyin"), cacheHit: false };
        }
        // When TikTok fallback enters `parse`, `tiktok_finalize` lock MUST already be released (non-nested!)
        assert.equal(
          mockLocks.held.has(`${BATCH_POOL_LOCK_PREFIX}tiktok_finalize`),
          false,
          "tiktok_finalize lock must be released BEFORE acquiring parse lock",
        );
        assert.equal(
          mockLocks.held.has(`${BATCH_POOL_LOCK_PREFIX}parse`),
          true,
          "TikTok fallback must hold exclusive parse lock",
        );
        return { payload: makeEnvelope("tk-fb", "tiktok"), cacheHit: false };
      } finally {
        activeParse--;
      }
    },
  });

  batch.startBatch(
    [
      "https://www.tiktok.com/@creator/video/7123456789012345678",
      "https://www.douyin.com/video/9999999999999999999",
    ].join("\n"),
  );

  // Wait until Douyin holds parse AND TikTok has finished tiktok_finalize (released lock) and is waiting on parse
  await waitUntil(
    () =>
      Boolean(releaseDouyin) &&
      mockLocks.events.some(
        (e) => e.type === "release" && e.name === `${BATCH_POOL_LOCK_PREFIX}tiktok_finalize`,
      ),
  );
  assert.equal(maxActiveParse, 1, "TikTok fallback must wait for Douyin to release parse lock");

  releaseDouyin();
  await waitUntil(() => !batch.isRunning.value);

  assert.equal(batch.stats.value.success, 2);
  assert.equal(maxActiveParse, 1, "parse pool concurrency must never exceed 1 during TikTok fallback");
  assert.equal(mockLocks.held.size, 0, "all locks must be released when batch completes");
});

test("YouTube non-video fallback uses slow_parse exclusively without touching youtube_ejs or overlapping X/Instagram", async () => {
  const locale = ref("en");
  const pacer = makeFastPacer();
  const mockLocks = createMockWebLocks();
  const coordinator = createBatchPoolCoordinator({
    pacer,
    webLocks: mockLocks,
    createBroadcastChannel: null,
  });

  let activeSlow = 0;
  let maxActiveSlow = 0;

  const batch = useBatchParser({
    locale,
    pacer,
    poolCoordinator: coordinator,
    pingExtension: async () => ({
      connected: false,
      version: "",
      extensionId: "",
      capabilities: [],
      useSaveFilePicker: false,
    }),
    fetchParse: async (url) => {
      activeSlow++;
      maxActiveSlow = Math.max(maxActiveSlow, activeSlow);
      await new Promise((r) => setTimeout(r, 15));
      activeSlow--;
      if (url.includes("playlist")) {
        return { payload: makeEnvelope("yt-pl", "youtube"), cacheHit: false };
      }
      return { payload: makeEnvelope("x-1", "x"), cacheHit: false };
    },
  });

  batch.startBatch(
    [
      "https://www.youtube.com/playlist?list=PL123456",
      "https://x.com/user/status/1899001122334455667",
      "https://youtu.be/dQw4w9WgXcQ",
    ].join("\n"),
  );

  await waitUntil(() => !batch.isRunning.value);

  assert.equal(maxActiveSlow, 1, "YouTube playlist and X must serialize on slow_parse");
  assert.equal(batch.items.value[0].status, "success");
  assert.equal(batch.items.value[1].status, "success");
  assert.equal(batch.items.value[2].status, "failed");
  assert.equal(batch.items.value[2].errorCode, "HELPER_REQUIRED");
  assert.equal(
    mockLocks.events.some((e) => e.name === `${BATCH_POOL_LOCK_PREFIX}youtube_ejs`),
    false,
    "disconnected YouTube video & non-video playlist must acquire 0 youtube_ejs locks",
  );
  assert.equal(mockLocks.held.size, 0);
});

test("cross-tab Web Locks + BroadcastChannel eliminate dual-tab concurrency & rate-limit 429s and propagate cache refunds", async () => {
  const clockRef = { now: 100_000 };
  const sharedLocks = createMockWebLocks();
  const bcHub = createMockBroadcastHub();

  // Shared faithful server pool state for `parse`: burst=4, refill=5000ms, clientSlots=1
  const serverParse = { tokens: 4, at: clockRef.now, active: 0, maxActive: 0, r429Rate: 0, r429Conc: 0 };
  const refillServer = () => {
    const dt = Math.max(0, (clockRef.now - serverParse.at) / 1000);
    serverParse.tokens = Math.min(4, serverParse.tokens + dt * (12 / 60));
    serverParse.at = clockRef.now;
  };

  const makeTab = (tabId) => {
    const pacer = createRateLimitPacer({
      interItemGapMs: 0,
      now: () => clockRef.now,
      sleep: async (ms, signal) => {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        clockRef.now += ms;
        await new Promise((r) => setTimeout(r, 2));
      },
    });
    const coordinator = createBatchPoolCoordinator({
      pacer,
      webLocks: sharedLocks,
      createBroadcastChannel: bcHub.factory,
      tabId,
    });
    const batch = useBatchParser({
      locale: ref("en"),
      pacer,
      poolCoordinator: coordinator,
      now: () => clockRef.now,
      fetchParse: async (url) => {
        const isCached = url.includes("cached");
        if (isCached) {
          await new Promise((r) => setTimeout(r, 5));
          return { payload: makeEnvelope("c", "douyin"), cacheHit: true };
        }
        refillServer();
        if (serverParse.tokens < 1) {
          serverParse.r429Rate++;
          throw new HttpStatusError("Rate limited", 429, 5, "RATE_LIMITED");
        }
        if (serverParse.active >= 1) {
          serverParse.r429Conc++;
          throw new HttpStatusError("Concurrency limited", 429, 1, "RATE_LIMITED");
        }
        serverParse.tokens -= 1;
        serverParse.active++;
        serverParse.maxActive = Math.max(serverParse.maxActive, serverParse.active);
        try {
          await new Promise((r) => setTimeout(r, 8));
          clockRef.now += 200;
          return { payload: makeEnvelope(url.slice(-4), "douyin"), cacheHit: false };
        } finally {
          serverParse.active--;
        }
      },
    });
    return { batch, pacer, coordinator };
  };

  const tabA = makeTab("tab-A");
  const tabB = makeTab("tab-B");

  // 1. Two tabs concurrently run 3 cold + 3 cold = 6 cold items on shared IP (exceeding Burst=4!)
  tabA.batch.startBatch(
    [
      "https://www.douyin.com/video/1000000000000000001",
      "https://www.douyin.com/video/1000000000000000002",
      "https://www.douyin.com/video/1000000000000000003",
    ].join("\n"),
  );
  tabB.batch.startBatch(
    [
      "https://www.douyin.com/video/2000000000000000001",
      "https://www.douyin.com/video/2000000000000000002",
      "https://www.douyin.com/video/2000000000000000003",
    ].join("\n"),
  );

  await waitUntil(() => !tabA.batch.isRunning.value && !tabB.batch.isRunning.value);

  assert.equal(tabA.batch.stats.value.success, 3);
  assert.equal(tabB.batch.stats.value.success, 3);
  assert.equal(serverParse.maxActive, 1, "cross-tab Web Locks must keep server concurrency <= 1");
  assert.equal(serverParse.r429Conc, 0, "cross-tab Web Locks must eliminate concurrency 429s");
  assert.equal(serverParse.r429Rate, 0, "BroadcastChannel token sync must eliminate burst-overflow rate 429s");

  // 2. Cache-hit refund broadcast: Tab A gets a cache hit -> Tab B's token count does NOT drop
  clockRef.now += 60_000; // fully refill both pacers to 4
  const beforeTokens = tabB.pacer.peekTokens("parse");
  assert.equal(beforeTokens, 4);
  tabA.batch.startBatch("https://www.douyin.com/video/cached0000000000001");
  await waitUntil(() => !tabA.batch.isRunning.value);
  assert.equal(
    tabB.pacer.peekTokens("parse"),
    4,
    "cache-hit refund broadcast must restore peer tab's token bucket to full capacity",
  );

  tabA.coordinator.dispose();
  tabB.coordinator.dispose();
  assert.equal(bcHub.activeCount, 0, "disposing coordinators must close all BroadcastChannels");
  assert.equal(bcHub.closedCount, 2);
});

test("batchPoolCoordinator degrades gracefully on Web Locks SecurityError, BroadcastChannel error, and waiting AbortSignal", async () => {
  const pacer = makeFastPacer();
  let securityAttempts = 0;

  // Web Locks throws SecurityError (e.g. sandboxed iframe / opaque origin), BroadcastChannel throws SecurityError
  const coordinator = createBatchPoolCoordinator({
    pacer,
    webLocks: {
      request: async () => {
        securityAttempts++;
        throw new DOMException("SecurityError: locks blocked", "SecurityError");
      },
    },
    createBroadcastChannel: () => {
      throw new DOMException("SecurityError: channel blocked", "SecurityError");
    },
  });

  assert.equal(coordinator.isUsingWebLocks(), true);

  let active = 0;
  let maxActive = 0;
  let releaseFirst = null;
  let waitedNoticeFired = false;

  const first = coordinator.withPoolLock("parse", {}, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => {
      releaseFirst = r;
    });
    active--;
    return "first-ok";
  });

  await waitUntil(() => Boolean(releaseFirst));
  assert.equal(securityAttempts, 1, "SecurityError should disable Web Locks after first failure");
  assert.equal(coordinator.isUsingWebLocks(), false, "must fall back to in-tab FIFO mutex");

  // Second caller queues behind first and aborts while waiting -> must reject immediately without disturbing first or third
  const abortCtrl = new AbortController();
  const second = coordinator.withPoolLock(
    "parse",
    {
      signal: abortCtrl.signal,
      waitingNotifyDelayMs: 5,
      onWaitingForLock: () => {
        waitedNoticeFired = true;
      },
    },
    async () => "never-runs",
  );

  const third = coordinator.withPoolLock("parse", {}, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    active--;
    return "third-ok";
  });

  await waitUntil(() => waitedNoticeFired);
  abortCtrl.abort(new DOMException("Stopped", "AbortError"));
  await assert.rejects(() => second, (err) => err?.name === "AbortError");

  releaseFirst();
  assert.equal(await first, "first-ok");
  assert.equal(await third, "third-ok");
  assert.equal(maxActive, 1, "fallback in-tab FIFO mutex must still guarantee concurrency = 1");
  coordinator.dispose();
});

test("useBatchParser handles 429/5xx recovery, concurrent retryItem while running, clearAll, and onScopeDispose cleanup", async () => {
  const locale = ref("zh-CN");
  const pacer = makeFastPacer();
  const bcHub = createMockBroadcastHub();
  let releaseSlow = null;
  let failFast503Once = true;
  let failSlow429Once = true;
  let calls = 0;
  let clock = 50_000;
  const retryPacer = createRateLimitPacer({
    interItemGapMs: 0,
    now: () => clock,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      clock += ms;
    },
  });

  let batch;
  const scope = effectScope();
  scope.run(() => {
    batch = useBatchParser({
      locale,
      pacer: retryPacer,
      now: () => clock,
      fetchParse: async (url, signal) => {
        calls++;
        if (url.includes("x.com")) {
          if (failSlow429Once) {
            failSlow429Once = false;
            throw new HttpStatusError("Rate limited", 429, 1, "RATE_LIMITED");
          }
          await new Promise((resolve, reject) => {
            releaseSlow = resolve;
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
          return { payload: makeEnvelope("x1", "x"), cacheHit: false };
        }
        if (url.includes("douyin.com/video/1") && failFast503Once) {
          failFast503Once = false;
          throw new HttpStatusError("Upstream 503", 503, undefined, "UPSTREAM_ERROR");
        }
        return { payload: makeEnvelope("dy1", "douyin"), cacheHit: false };
      },
    });
  });

  batch.startBatch(
    [
      "https://x.com/u/status/1234567890",
      "https://www.douyin.com/video/1",
    ].join("\n"),
  );

  // Wait until Douyin #2 fails (503) while slow X #1 recovers from HTTP 429 and enters its retry
  await waitUntil(() => Boolean(releaseSlow) && batch.items.value[1].status === "failed", 4000);
  assert.equal(batch.isRunning.value, true);

  // Retry failed Douyin #2 WHILE X #1 is still in-flight -> must schedule & succeed immediately!
  batch.retryItem(batch.items.value[1].id);
  await waitUntil(() => batch.items.value[1].status === "success");
  assert.equal(batch.items.value[0].status, "parsing", "X #1 continues uninterrupted while #2 retried");

  releaseSlow();
  await waitUntil(() => !batch.isRunning.value);
  assert.equal(batch.stats.value.success, 2);
  assert.equal(calls, 4, "expected 1x 429 + 1x retry for X plus 1x 503 + 1x retry for Douyin");

  // Verify auto-owned BroadcastChannel closes cleanly on scope dispose
  const prevWin = globalThis.window;
  const prevBC = globalThis.BroadcastChannel;
  const scopeBcHub = createMockBroadcastHub();
  globalThis.window = {};
  globalThis.BroadcastChannel = function MockBC() {
    return scopeBcHub.factory();
  };
  try {
    const ownedScope = effectScope();
    ownedScope.run(() => {
      useBatchParser({ locale, pacer: retryPacer });
    });
    assert.equal(scopeBcHub.activeCount, 1);
    ownedScope.stop();
    assert.equal(scopeBcHub.activeCount, 0, "onScopeDispose must close auto-owned BroadcastChannel");
    assert.equal(scopeBcHub.closedCount, 1);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevBC === undefined) delete globalThis.BroadcastChannel;
    else globalThis.BroadcastChannel = prevBC;
  }

  // Start another run and dispose scope mid-flight -> must abort cleanly
  releaseSlow = null;
  batch.startBatch("https://x.com/u/status/9999999999");
  await waitUntil(() => Boolean(releaseSlow));
  scope.stop();
  batch.clearAll();
  assert.equal(batch.isRunning.value, false);
  assert.equal(batch.items.value.length, 0);
});

test("BatchParsePage renders honest parallel multi-pool banner, waiting-for-pool pill, and fixed card order", async () => {
  const mockItems = ref([
    {
      id: "b-1",
      index: 1,
      url: "https://x.com/u/status/1",
      platform: "x",
      platformLabel: "X",
      dedupeKey: "x:1",
      isGeneric: false,
      warnings: [],
      status: "parsing",
      stageText: "正在识别链接并提取无水印媒体信息…",
      cooldownSeconds: 0,
      elapsedMs: 0,
      cacheHit: false,
      media: null,
      analysis: null,
      errorMessage: "",
      errorCode: "",
      extensionAction: "",
    },
    {
      id: "b-2",
      index: 2,
      url: "https://www.douyin.com/video/2",
      platform: "douyin",
      platformLabel: "抖音",
      dedupeKey: "dy:2",
      isGeneric: false,
      warnings: [],
      status: "parsing",
      stageText: "正在识别链接并提取无水印媒体信息…",
      cooldownSeconds: 0,
      elapsedMs: 0,
      cacheHit: false,
      media: null,
      analysis: null,
      errorMessage: "",
      errorCode: "",
      extensionAction: "",
    },
    {
      id: "b-3",
      index: 3,
      url: "https://www.instagram.com/reel/3/",
      platform: "instagram",
      platformLabel: "Instagram",
      dedupeKey: "ig:3",
      isGeneric: false,
      warnings: [],
      status: "waiting",
      stageText: "等待同通道解析完成…",
      cooldownSeconds: 0,
      elapsedMs: 0,
      cacheHit: false,
      media: null,
      analysis: null,
      errorMessage: "",
      errorCode: "",
      extensionAction: "",
    },
  ]);

  const BatchParsePage = await loadSfc(
    new URL("../src/components/BatchParsePage.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "../composables/useBatchParser": {
          useBatchParser: () => ({
            rawInput: ref(""),
            preview: ref({ items: [], overflowItems: [], duplicateCount: 0, ignoredLineCount: 0, healedWrapCount: 0 }),
            items: mockItems,
            filteredItems: mockItems,
            activeFilter: ref("all"),
            stats: ref({ total: 3, success: 0, failed: 0, timeout: 0, skipped: 0, video: 0, image: 0, platforms: [] }),
            isRunning: ref(true),
            wasStopped: ref(false),
            activeItemId: ref("b-1"),
            activeItemIds: ref(["b-1", "b-2", "b-3"]),
            hasResults: ref(true),
            hasSkipped: ref(false),
            failedOrTimeoutCount: ref(0),
            completedCount: ref(0),
            exportRecords: ref([]),
            totalExportableResources: ref(0),
            buildExportText: () => "",
            recomputeAnalysisForItems: () => {},
            startBatch: () => ({ items: [], overflowItems: [] }),
            stopBatch: () => {},
            resumeBatch: () => {},
            retryItem: () => {},
            retryFailedItems: () => {},
            clearAll: () => {},
          }),
        },
      },
    },
  );

  const zhHtml = await renderToString(
    createSSRApp({
      render: () => h(BatchParsePage, { locale: "zh-CN", isReady: true }),
    }),
  );
  assert.match(zhHtml, /正在跨通道并行解析 2 条（已完成 0\/3）（另 1 条等待限流\/通道）/);
  assert.match(zhHtml, /等待通道…/, "waiting item with cooldownSeconds=0 must show Waiting pill, not 冷却 0s");
  assert.doesNotMatch(zhHtml, /冷却 0s/);
  assert.doesNotMatch(zhHtml, /正在逐条解析/);

  const enHtml = await renderToString(
    createSSRApp({
      render: () => h(BatchParsePage, { locale: "en", isReady: true }),
    }),
  );
  assert.match(enHtml, /Parsing 2 links across independent pools \(0\/3 completed\) \(1 pacing\)/);
  assert.match(enHtml, /Waiting…/);
  assert.doesNotMatch(enHtml, /Pacing 0s/);
  assert.doesNotMatch(enHtml, /Parsing sequentially/);
});

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test("R196-01: late-opening / refreshed tab honors persisted burst & 429 cooldown snapshots with 0 avoidable 429s and 0 false cache throttle", async () => {
  const clockRef = { now: 200_000 };
  const sharedLocks = createMockWebLocks();
  const sharedStorage = createMemoryStorage();
  const bcHub = createMockBroadcastHub();
  const sleepVirtual = async (ms, signal) => {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    clockRef.now += ms;
    await Promise.resolve();
  };

  // Faithful server pools for `parse` and `youtube_ejs` (burst=4, 12/min, clientSlots=1)
  const serverPools = {
    parse: { tokens: 4, at: clockRef.now, active: 0, r429Rate: 0, r429Conc: 0 },
    youtube_ejs: { tokens: 4, at: clockRef.now, active: 0, r429Rate: 0, r429Conc: 0 },
  };
  const refillSrv = (poolId) => {
    const p = serverPools[poolId];
    const dtSec = Math.max(0, (clockRef.now - p.at) / 1000);
    p.tokens = Math.min(4, p.tokens + dtSec * (12 / 60));
    p.at = clockRef.now;
  };

  const createLateCapableTab = (tabId, extensionConnected = true) => {
    const extState = ref({
      connected: extensionConnected,
      version: "0.1.14",
      extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
      capabilities: extensionConnected ? ["youtube_parse"] : [],
      useSaveFilePicker: false,
    });
    const pacer = createRateLimitPacer({
      interItemGapMs: 0,
      now: () => clockRef.now,
      sleep: sleepVirtual,
    });
    const coordinator = createBatchPoolCoordinator({
      pacer,
      now: () => clockRef.now,
      sleep: sleepVirtual,
      webLocks: sharedLocks,
      createBroadcastChannel: bcHub.factory,
      storage: sharedStorage,
      tabId,
    });
    const batch = useBatchParser({
      locale: ref("en"),
      extensionState: extState,
      pacer,
      poolCoordinator: coordinator,
      now: () => clockRef.now,
      pingExtension: async () => ({ ...extState.value }),
      fetchParse: async (url) => {
        if (url.includes("cached")) {
          clockRef.now += 50;
          return { payload: makeEnvelope("c", "douyin"), cacheHit: true };
        }
        refillSrv("parse");
        const p = serverPools.parse;
        if (p.tokens < 1) {
          p.r429Rate++;
          throw new HttpStatusError("Rate limited", 429, 5, "RATE_LIMITED");
        }
        if (p.active >= 1) {
          p.r429Conc++;
          throw new HttpStatusError("Concurrency limited", 429, 1, "RATE_LIMITED");
        }
        p.tokens -= 1;
        p.active++;
        clockRef.now += 200;
        p.active--;
        return { payload: makeEnvelope(url.slice(-4), "douyin"), cacheHit: false };
      },
      parseYouTubeViaExtension: async (videoId) => {
        refillSrv("youtube_ejs");
        const p = serverPools.youtube_ejs;
        if (p.tokens < 1) {
          p.r429Rate++;
          return { ok: false, status: 429, code: "RATE_LIMITED", retryAfterSeconds: 5, error: "Rate limited" };
        }
        p.tokens -= 1;
        clockRef.now += 200;
        return { ok: true, data: { media: makeEnvelope(videoId, "youtube").data } };
      },
    });
    return { batch, coordinator };
  };

  // 1. Tab A exhausts full `parse` burst (4 cold links) and CLOSES before Tab B even exists
  const tabA1 = createLateCapableTab("A1", false);
  tabA1.batch.startBatch(
    [
      "https://www.douyin.com/video/1111111111111111001",
      "https://www.douyin.com/video/1111111111111111002",
      "https://www.douyin.com/video/1111111111111111003",
      "https://www.douyin.com/video/1111111111111111004",
    ].join("\n"),
  );
  await waitUntil(() => !tabA1.batch.isRunning.value);
  tabA1.coordinator.dispose();

  // Persisted storage value must contain ONLY minimal numeric keys {v, t, a, b} (zero URLs / PII)
  const storedRaw = sharedStorage.getItem(`${BATCH_PACER_STORAGE_KEY_PREFIX}parse`);
  assert.ok(storedRaw, "exhausted parse pool must persist numeric snapshot");
  const storedObj = JSON.parse(storedRaw);
  assert.deepEqual(Object.keys(storedObj).sort(), ["a", "b", "t", "v"]);
  assert.equal(storedRaw.includes("douyin"), false, "persisted snapshot must never contain URLs or PII");

  // 200ms later, late Tab B1 opens fresh (missed all BroadcastChannel events) and runs 3 cold parse links
  clockRef.now += 200;
  const tabB1 = createLateCapableTab("B1", false);
  tabB1.batch.startBatch(
    [
      "https://www.douyin.com/video/2222222222222222001",
      "https://www.douyin.com/video/2222222222222222002",
      "https://www.douyin.com/video/2222222222222222003",
    ].join("\n"),
  );
  await waitUntil(() => !tabB1.batch.isRunning.value);
  tabB1.coordinator.dispose();
  assert.equal(tabB1.batch.stats.value.success, 3);
  assert.equal(serverPools.parse.r429Rate, 0, "late Tab B must incur 0 rate-limit 429s after Tab A exhausted burst");
  assert.equal(serverPools.parse.r429Conc, 0);

  // 2. Non-retried `youtube_ejs`: Tab A exhausts 4 YouTube links & closes -> late Tab B runs 2 YouTube links with 100% success!
  const tabA2 = createLateCapableTab("A2", true);
  tabA2.batch.startBatch(
    [
      "https://youtu.be/aaaaaaaaaa1",
      "https://youtu.be/aaaaaaaaaa2",
      "https://youtu.be/aaaaaaaaaa3",
      "https://youtu.be/aaaaaaaaaa4",
    ].join("\n"),
  );
  await waitUntil(() => !tabA2.batch.isRunning.value);
  tabA2.coordinator.dispose();

  clockRef.now += 200;
  const tabB2 = createLateCapableTab("B2", true);
  tabB2.batch.startBatch(
    [
      "https://youtu.be/bbbbbbbbbb1",
      "https://youtu.be/bbbbbbbbbb2",
    ].join("\n"),
  );
  await waitUntil(() => !tabB2.batch.isRunning.value);
  tabB2.coordinator.dispose();
  assert.equal(tabB2.batch.stats.value.success, 2, "late Tab B YouTube batch must achieve 100% success (0 hard 429 failures)");
  assert.equal(serverPools.youtube_ejs.r429Rate, 0);

  // 3. Zero false throttling after cache hits: refill fully, Tab A3 runs 4 CACHED links -> storage cleans up -> Tab B3 runs 4 cold links with 0ms pacing wait!
  clockRef.now += 60_000;
  const tabA3 = createLateCapableTab("A3", false);
  tabA3.batch.startBatch(
    [
      "https://www.douyin.com/video/cached00000000001",
      "https://www.douyin.com/video/cached00000000002",
      "https://www.douyin.com/video/cached00000000003",
      "https://www.douyin.com/video/cached00000000004",
    ].join("\n"),
  );
  await waitUntil(() => !tabA3.batch.isRunning.value);
  tabA3.coordinator.dispose();
  assert.equal(
    sharedStorage.getItem(`${BATCH_PACER_STORAGE_KEY_PREFIX}parse`),
    null,
    "fully refunded cache hits must auto-clean persisted storage entry",
  );

  const beforeB3 = clockRef.now;
  const tabB3 = createLateCapableTab("B3", false);
  tabB3.batch.startBatch(
    [
      "https://www.douyin.com/video/3333333333333333001",
      "https://www.douyin.com/video/3333333333333333002",
      "https://www.douyin.com/video/3333333333333333003",
      "https://www.douyin.com/video/3333333333333333004",
    ].join("\n"),
  );
  await waitUntil(() => !tabB3.batch.isRunning.value);
  tabB3.coordinator.dispose();
  assert.equal(tabB3.batch.stats.value.success, 4);
  assert.equal(
    clockRef.now - beforeB3,
    800,
    "4 cold links after refunded cache hits must incur 0ms false pacing wait (4 * 200ms fetch only)",
  );
});

test("R196-01: persisted storage validates TTL, clock skew, malformed JSON, storage SecurityError, and AbortSignal cancellation", async () => {
  const clockRef = { now: 500_000 };
  const pacer = makeFastPacer(clockRef);
  const storage = createMemoryStorage();
  const key = `${BATCH_PACER_STORAGE_KEY_PREFIX}parse`;

  const coordinator = createBatchPoolCoordinator({
    pacer,
    now: () => clockRef.now,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      clockRef.now += ms;
    },
    webLocks: null,
    createBroadcastChannel: null,
    storage,
  });

  // 1. Corrupt JSON -> discarded & cleaned without error
  storage.setItem(key, "{not-valid-json");
  await coordinator.waitForPersistedPacing("parse");
  assert.equal(storage.getItem(key), null);

  // 2. Stale TTL (> 180s) -> discarded & cleaned with 0ms wait
  storage.setItem(key, JSON.stringify({ v: 1, t: 0, a: clockRef.now - 200_000, b: clockRef.now + 5000 }));
  const tBeforeStale = clockRef.now;
  await coordinator.waitForPersistedPacing("parse");
  assert.equal(clockRef.now, tBeforeStale);
  assert.equal(storage.getItem(key), null);

  // 3. Future clock skew (> 5s ahead) -> discarded & cleaned with 0ms wait
  storage.setItem(key, JSON.stringify({ v: 1, t: 0, a: clockRef.now + 20_000, b: clockRef.now + 30_000 }));
  const tBeforeFuture = clockRef.now;
  await coordinator.waitForPersistedPacing("parse");
  assert.equal(clockRef.now, tBeforeFuture);
  assert.equal(storage.getItem(key), null);

  // 4. AbortSignal during persisted cooldown wait rejects immediately
  storage.setItem(key, JSON.stringify({ v: 1, t: 0, a: clockRef.now, b: clockRef.now + 10_000 }));
  const abortCtrl = new AbortController();
  const ticks = [];
  const blockingCoord = createBatchPoolCoordinator({
    pacer: makeFastPacer(clockRef),
    now: () => clockRef.now,
    sleep: async (_ms, signal) =>
      new Promise((_res, rej) => {
        signal?.addEventListener("abort", () => rej(signal.reason ?? new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      }),
    webLocks: null,
    createBroadcastChannel: null,
    storage,
  });
  const waitP = blockingCoord.waitForPersistedPacing("parse", {
    signal: abortCtrl.signal,
    onWaitTick: (s) => ticks.push(s),
  });
  await waitUntil(() => ticks.length >= 1);
  abortCtrl.abort(new DOMException("Stopped", "AbortError"));
  await assert.rejects(() => waitP, (err) => err?.name === "AbortError");
  blockingCoord.dispose();

  // 5. Blocked storage (private mode / SecurityError / QuotaExceededError) degrades silently
  const throwingStorage = {
    getItem: () => {
      throw new DOMException("SecurityError", "SecurityError");
    },
    setItem: () => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    },
    removeItem: () => {
      throw new DOMException("SecurityError", "SecurityError");
    },
  };
  const safeCoord = createBatchPoolCoordinator({
    pacer: makeFastPacer(clockRef),
    webLocks: null,
    createBroadcastChannel: null,
    storage: throwingStorage,
  });
  safeCoord.notifyTokenConsumed("parse");
  safeCoord.notifyRateLimited("parse", 5);
  safeCoord.notifyTokenRefunded("parse");
  await safeCoord.waitForPersistedPacing("parse");
  safeCoord.dispose();
  coordinator.dispose();
});

test("P1-Batch429: YouTube & TikTok helpers auto-retry explicit 429/RATE_LIMITED lock-free with zero double-wait, zero double-deduction, and peer-tab race safety", async () => {
  const clockRef = { now: 300_000 };
  const sharedLocks = createMockWebLocks();
  const sharedStorage = createMemoryStorage();
  const bcHub = createMockBroadcastHub();

  // Subcase 1: YouTube 429 (Retry-After: 5) releases `youtube_ejs` lock during cooldown,
  // allows peer tab immediate lock acquisition, incurs exact 5250ms wait (0 double-wait),
  // and keeps local pacer + persisted snapshot consistent so item #2 waits 1 full refill.
  {
    let lockObservedFreeDuringSleep = false;
    let peerAcquiredLockDuringSleep = false;
    let sleepHookFired = false;
    const ytSleep = async (ms, signal) => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      if (!sleepHookFired && sharedStorage.getItem(`${BATCH_PACER_STORAGE_KEY_PREFIX}youtube_ejs`)) {
        const snap = JSON.parse(sharedStorage.getItem(`${BATCH_PACER_STORAGE_KEY_PREFIX}youtube_ejs`));
        if (snap.b > clockRef.now) {
          sleepHookFired = true;
          lockObservedFreeDuringSleep = !sharedLocks.held.has(`${BATCH_POOL_LOCK_PREFIX}youtube_ejs`);
          await sharedLocks.request(`${BATCH_POOL_LOCK_PREFIX}youtube_ejs`, {}, async () => {
            peerAcquiredLockDuringSleep = true;
          });
        }
      }
      clockRef.now += ms;
      await Promise.resolve();
    };

    const pacer = createRateLimitPacer({
      interItemGapMs: 0,
      now: () => clockRef.now,
      sleep: ytSleep,
    });
    const coordinator = createBatchPoolCoordinator({
      pacer,
      now: () => clockRef.now,
      sleep: ytSleep,
      webLocks: sharedLocks,
      createBroadcastChannel: bcHub.factory,
      storage: sharedStorage,
      tabId: "yt-tab-1",
    });
    const extState = ref({
      connected: true,
      version: "0.1.14",
      extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
      capabilities: ["youtube_parse", "tiktok_parse"],
      useSaveFilePicker: false,
    });

    const ytCallTimes = [];
    let ytFirst429 = true;
    const batch = useBatchParser({
      locale: ref("zh-CN"),
      extensionState: extState,
      pacer,
      poolCoordinator: coordinator,
      now: () => clockRef.now,
      sleep: ytSleep,
      pingExtension: async () => ({ ...extState.value }),
      parseYouTubeViaExtension: async (videoId) => {
        assert.equal(
          sharedLocks.held.has(`${BATCH_POOL_LOCK_PREFIX}youtube_ejs`),
          true,
          "RPC itself must execute under exclusive youtube_ejs pool lock",
        );
        ytCallTimes.push({ videoId, at: clockRef.now });
        if (videoId === "yt429aaaa01" && ytFirst429) {
          ytFirst429 = false;
          return {
            ok: false,
            status: 429,
            code: "RATE_LIMITED",
            retryAfterSeconds: 5,
            error: "Too many requests",
          };
        }
        clockRef.now += 100;
        return { ok: true, data: { media: makeEnvelope(videoId, "youtube").data } };
      },
    });

    batch.startBatch(
      [
        "https://youtu.be/yt429aaaa01",
        "https://youtu.be/yt429aaaa02",
      ].join("\n"),
    );
    await waitUntil(() => !batch.isRunning.value);

    assert.equal(batch.stats.value.success, 2);
    assert.equal(lockObservedFreeDuringSleep, true, "youtube_ejs lock MUST be released during 429 cooldown wait");
    assert.equal(peerAcquiredLockDuringSleep, true, "peer tab must be able to acquire youtube_ejs lock while Tab A sleeps");
    assert.equal(ytCallTimes.length, 3, "expected 1x 429 + 1x retry for #1 + 1x call for #2");
    assert.equal(
      ytCallTimes[1].at - ytCallTimes[0].at,
      5250,
      `YouTube 429 Retry-After=5 must wait exact 5250ms (0 double-wait), got ${ytCallTimes[1].at - ytCallTimes[0].at}ms`,
    );
    assert.equal(
      ytCallTimes[2].at - ytCallTimes[1].at,
      5200,
      `Item #2 after 429 retry must dispatch exact 1 refillIntervalMs (5200ms) after Attempt 2 (100ms RPC + 5100ms remaining refill; no early fire, no double-deduction), got ${ytCallTimes[2].at - ytCallTimes[1].at}ms`,
    );
    const persistedAfter = JSON.parse(sharedStorage.getItem(`${BATCH_PACER_STORAGE_KEY_PREFIX}youtube_ejs`));
    assert.equal(persistedAfter.t, 0, "persisted snapshot must reflect 0 tokens remaining after item #2");
    assert.equal(persistedAfter.b, 0, "persisted blockedUntil must clear after successful consume");
    assert.equal(sharedLocks.held.size, 0);
    coordinator.dispose();
  }

  // Subcase 2: TikTok short Retry-After=2 (< refillIntervalMs=5200) AND omitted Retry-After
  // both release `tiktok_finalize` lock during cooldown and incur 0 double-wait!
  {
    sharedStorage.map.clear();
    clockRef.now = 400_000;
    const lockHeldDuringTikTokSleep = [];
    const ttSleep = async (ms, signal) => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      lockHeldDuringTikTokSleep.push(sharedLocks.held.has(`${BATCH_POOL_LOCK_PREFIX}tiktok_finalize`));
      clockRef.now += ms;
      await Promise.resolve();
    };
    const pacer = createRateLimitPacer({
      interItemGapMs: 0,
      now: () => clockRef.now,
      sleep: ttSleep,
    });
    const coordinator = createBatchPoolCoordinator({
      pacer,
      now: () => clockRef.now,
      sleep: ttSleep,
      webLocks: sharedLocks,
      createBroadcastChannel: bcHub.factory,
      storage: sharedStorage,
      tabId: "tt-tab-1",
    });
    const extState = ref({
      connected: true,
      version: "0.1.14",
      extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
      capabilities: ["tiktok_parse"],
      useSaveFilePicker: false,
    });

    const ttCallTimes = [];
    let failCount = 0;
    const batch = useBatchParser({
      locale: ref("en"),
      extensionState: extState,
      pacer,
      poolCoordinator: coordinator,
      now: () => clockRef.now,
      sleep: ttSleep,
      pingExtension: async () => ({ ...extState.value }),
      parseTikTokViaExtension: async (url) => {
        ttCallTimes.push({ url, at: clockRef.now });
        failCount++;
        if (failCount === 1) {
          // Short Retry-After=2 (< 5.2s refillIntervalMs!)
          return {
            ok: false,
            status: 429,
            code: "RATE_LIMITED",
            retryAfterSeconds: 2,
            error: "Rate limited",
          };
        }
        if (failCount === 2) {
          // Explicit RATE_LIMITED with omitted retryAfterSeconds -> fallback to refillIntervalMs (5200ms)
          return {
            ok: false,
            status: 429,
            code: "RATE_LIMITED",
            error: "Rate limited",
          };
        }
        return { ok: true, data: { media: makeEnvelope("tt-ok", "tiktok").data } };
      },
    });

    batch.startBatch("https://www.tiktok.com/@demo/video/7234567890123456789");
    await waitUntil(() => !batch.isRunning.value);

    assert.equal(batch.stats.value.success, 1);
    assert.equal(ttCallTimes.length, 3, "expected 2 bounded retries then success on 3rd attempt");
    assert.equal(
      ttCallTimes[1].at - ttCallTimes[0].at,
      2250,
      `short Retry-After=2 must wait exact 2250ms (never inflated to 5200ms), got ${ttCallTimes[1].at - ttCallTimes[0].at}ms`,
    );
    assert.equal(
      ttCallTimes[2].at - ttCallTimes[1].at,
      5200,
      `omitted retryAfterSeconds must fall back cleanly to 5200ms refillIntervalMs, got ${ttCallTimes[2].at - ttCallTimes[1].at}ms`,
    );
    assert.ok(lockHeldDuringTikTokSleep.length > 0);
    assert.equal(
      lockHeldDuringTikTokSleep.every((held) => held === false),
      true,
      "tiktok_finalize lock must NEVER be held during any cooldown sleep",
    );
    assert.equal(sharedLocks.held.size, 0);
    coordinator.dispose();
  }

  // Subcase 3: Two tabs racing on `youtube_ejs` after Tab A's 429 cooldown:
  // Tab B consumes the refilled token first; Tab A releases lock when it discovers
  // Tab B consumed the token, waits outside lock for the next refill, and finishes with 0 avoidable 429s!
  {
    sharedStorage.map.clear();
    clockRef.now = 500_000;
    const srv = { tokens: 4, at: clockRef.now, active: 0, maxActive: 0, r429: 0 };
    const refillSrv = () => {
      const dt = Math.max(0, (clockRef.now - srv.at) / 1000);
      srv.tokens = Math.min(4, srv.tokens + dt * (12 / 60));
      srv.at = clockRef.now;
    };
    const makeTab = (tabId, injectFirst429) => {
      let didInject = false;
      const tabSleep = async (ms, signal) => {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
        clockRef.now += ms;
        await new Promise((r) => setTimeout(r, 2));
      };
      const pacer = createRateLimitPacer({
        interItemGapMs: 0,
        now: () => clockRef.now,
        sleep: tabSleep,
      });
      const coordinator = createBatchPoolCoordinator({
        pacer,
        now: () => clockRef.now,
        sleep: tabSleep,
        webLocks: sharedLocks,
        createBroadcastChannel: bcHub.factory,
        storage: sharedStorage,
        tabId,
      });
      const extState = ref({
        connected: true,
        version: "0.1.14",
        extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
        capabilities: ["youtube_parse"],
        useSaveFilePicker: false,
      });
      const batch = useBatchParser({
        locale: ref("en"),
        extensionState: extState,
        pacer,
        poolCoordinator: coordinator,
        now: () => clockRef.now,
        sleep: tabSleep,
        pingExtension: async () => ({ ...extState.value }),
        parseYouTubeViaExtension: async (videoId) => {
          refillSrv();
          if (injectFirst429 && !didInject) {
            didInject = true;
            srv.tokens = 0;
            return {
              ok: false,
              status: 429,
              code: "RATE_LIMITED",
              retryAfterSeconds: 5,
              error: "Shared NAT rate limited",
            };
          }
          if (srv.tokens < 1 || srv.active >= 1) {
            srv.r429++;
            return {
              ok: false,
              status: 429,
              code: "RATE_LIMITED",
              retryAfterSeconds: 5,
              error: "Avoidable 429",
            };
          }
          srv.tokens -= 1;
          srv.active++;
          srv.maxActive = Math.max(srv.maxActive, srv.active);
          await new Promise((r) => setTimeout(r, 4));
          clockRef.now += 200;
          srv.active--;
          return { ok: true, data: { media: makeEnvelope(videoId, "youtube").data } };
        },
      });
      return { batch, coordinator };
    };

    const tabA = makeTab("race-A", true);
    const tabB = makeTab("race-B", false);
    tabA.batch.startBatch("https://youtu.be/raceaaaaaa1");
    tabB.batch.startBatch("https://youtu.be/racebbbbbb2");
    await waitUntil(() => !tabA.batch.isRunning.value && !tabB.batch.isRunning.value);

    assert.equal(tabA.batch.stats.value.success, 1);
    assert.equal(tabB.batch.stats.value.success, 1);
    assert.equal(srv.maxActive, 1, "cross-tab exclusive lock must keep youtube_ejs concurrency <= 1");
    assert.equal(srv.r429, 0, "coordinated lock-free retry + persisted snapshot must produce 0 avoidable 429s");
    assert.equal(sharedLocks.held.size, 0);
    tabA.coordinator.dispose();
    tabB.coordinator.dispose();
  }
});

test("P1-Batch429: bounded retry caps at 3 attempts, fails fast on Retry-After>15 / retryable=false / non-429 errors, releases standard parse lock on 429, and aborts cleanly", async () => {
  const clockRef = { now: 600_000 };
  const sharedLocks = createMockWebLocks();
  const sharedStorage = createMemoryStorage();
  const fastSleep = async (ms, signal) => {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    clockRef.now += ms;
    await Promise.resolve();
  };
  const extState = ref({
    connected: true,
    version: "0.1.14",
    extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
    capabilities: ["youtube_parse", "tiktok_parse"],
    useSaveFilePicker: false,
  });

  // 1. Exhausted 429 retries cap strictly at 3 total calls (1 initial + 2 retries)
  {
    let calls = 0;
    const pacer = createRateLimitPacer({ interItemGapMs: 0, now: () => clockRef.now, sleep: fastSleep });
    const coord = createBatchPoolCoordinator({
      pacer,
      now: () => clockRef.now,
      sleep: fastSleep,
      webLocks: sharedLocks,
      createBroadcastChannel: null,
      storage: sharedStorage,
    });
    const batch = useBatchParser({
      locale: ref("en"),
      extensionState: extState,
      pacer,
      poolCoordinator: coord,
      now: () => clockRef.now,
      sleep: fastSleep,
      pingExtension: async () => ({ ...extState.value }),
      parseYouTubeViaExtension: async () => {
        calls++;
        return { ok: false, status: 429, code: "RATE_LIMITED", retryAfterSeconds: 2, error: "Still limited" };
      },
    });
    batch.startBatch("https://youtu.be/exhaust0001");
    await waitUntil(() => !batch.isRunning.value);
    assert.equal(calls, 3, "bounded 429 retry must stop after 1 initial + 2 retries = 3 total attempts");
    assert.equal(batch.items.value[0].status, "failed");
    assert.equal(batch.items.value[0].errorCode, "RATE_LIMITED");
    assert.equal(batch.items.value[0].errorStatus, 429);
    assert.equal(sharedLocks.held.size, 0);
    coord.dispose();
  }

  // 2. Retry-After > 15, retryable=false, and non-rate-limit errors (403 UPSTREAM_BLOCKED, 503, LOGIN_REQUIRED, 429+LOGIN_REQUIRED) make 0 retries
  const noRetryCases = [
    {
      name: "yt-retryAfter-30",
      url: "https://youtu.be/noretry0001",
      kind: "yt",
      resp: { ok: false, status: 429, code: "RATE_LIMITED", retryAfterSeconds: 30, error: "Long cooldown" },
      expectPersistedBlock: true,
    },
    {
      name: "yt-retryable-false",
      url: "https://youtu.be/noretry0002",
      kind: "yt",
      resp: { ok: false, status: 429, code: "RATE_LIMITED", retryable: false, retryAfterSeconds: 2, error: "Blocked" },
      expectPersistedBlock: true,
    },
    {
      name: "yt-login-required",
      url: "https://youtu.be/noretry0003",
      kind: "yt",
      resp: { ok: false, status: 429, code: "LOGIN_REQUIRED", retryable: false, error: "Sign in required" },
      expectPersistedBlock: false,
    },
    {
      name: "yt-503-non-rate-limit",
      url: "https://youtu.be/noretry0004",
      kind: "yt",
      resp: { ok: false, status: 503, code: "UPSTREAM_UNAVAILABLE", retryAfterSeconds: 2, error: "503" },
      expectPersistedBlock: false,
    },
    {
      name: "tt-403-waf-upstream-blocked",
      url: "https://www.tiktok.com/@demo/video/7000000000000000001",
      kind: "tt",
      resp: { ok: false, status: 403, code: "UPSTREAM_BLOCKED", error: "WAF" },
      expectPersistedBlock: false,
    },
    {
      name: "tt-retryAfter-20",
      url: "https://www.tiktok.com/@demo/video/7000000000000000002",
      kind: "tt",
      resp: { ok: false, status: 429, code: "RATE_LIMITED", retryAfterSeconds: 20, error: "Long cooldown" },
      expectPersistedBlock: true,
    },
  ];
  for (const tc of noRetryCases) {
    sharedStorage.map.clear();
    let calls = 0;
    const pacer = createRateLimitPacer({ interItemGapMs: 0, now: () => clockRef.now, sleep: fastSleep });
    const coord = createBatchPoolCoordinator({
      pacer,
      now: () => clockRef.now,
      sleep: fastSleep,
      webLocks: sharedLocks,
      createBroadcastChannel: null,
      storage: sharedStorage,
    });
    const batch = useBatchParser({
      locale: ref("en"),
      extensionState: extState,
      pacer,
      poolCoordinator: coord,
      now: () => clockRef.now,
      sleep: fastSleep,
      pingExtension: async () => ({ ...extState.value }),
      parseYouTubeViaExtension: async () => {
        calls++;
        return tc.resp;
      },
      parseTikTokViaExtension: async () => {
        calls++;
        return tc.resp;
      },
    });
    batch.startBatch(tc.url);
    await waitUntil(() => !batch.isRunning.value);
    assert.equal(calls, 1, `${tc.name} must NOT auto-retry (got ${calls} calls)`);
    assert.equal(batch.items.value[0].status, "failed", `${tc.name} must settle failed`);
    const poolKey = `${BATCH_PACER_STORAGE_KEY_PREFIX}${tc.kind === "yt" ? "youtube_ejs" : "tiktok_finalize"}`;
    const snap = JSON.parse(sharedStorage.getItem(poolKey));
    if (tc.expectPersistedBlock) {
      assert.ok(snap.b > clockRef.now, `${tc.name} must still record pool cooldown in persisted snapshot`);
    } else {
      assert.equal(snap.b, 0, `${tc.name} must not poison pool cooldown`);
    }
    assert.equal(sharedLocks.held.size, 0);
    coord.dispose();
  }

  // 3. stopBatch() during 429 retry cooldown cancels immediately with 0 further calls & 0 held locks
  {
    sharedStorage.map.clear();
    let calls = 0;
    let enteredCooldown = false;
    const blockingSleep = (_ms, signal) =>
      new Promise((_res, rej) => {
        enteredCooldown = true;
        const onAbort = () => rej(signal.reason ?? new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    const pacer = createRateLimitPacer({ interItemGapMs: 0, now: () => clockRef.now, sleep: blockingSleep });
    const coord = createBatchPoolCoordinator({
      pacer,
      now: () => clockRef.now,
      sleep: blockingSleep,
      webLocks: sharedLocks,
      createBroadcastChannel: null,
      storage: sharedStorage,
    });
    const batch = useBatchParser({
      locale: ref("zh-CN"),
      extensionState: extState,
      pacer,
      poolCoordinator: coord,
      now: () => clockRef.now,
      sleep: blockingSleep,
      pingExtension: async () => ({ ...extState.value }),
      parseYouTubeViaExtension: async () => {
        calls++;
        return { ok: false, status: 429, code: "RATE_LIMITED", retryAfterSeconds: 8, error: "Rate limited" };
      },
    });
    batch.startBatch("https://youtu.be/abort429001");
    await waitUntil(() => enteredCooldown);
    assert.equal(sharedLocks.held.size, 0, "lock must NOT be held while waiting for 429 retry");
    batch.stopBatch();
    await waitUntil(() => !batch.isRunning.value);
    assert.equal(calls, 1, "aborted 429 cooldown must not trigger retry");
    assert.equal(batch.items.value[0].status, "skipped");
    assert.equal(sharedLocks.held.size, 0);
    coord.dispose();
  }

  // 4. Standard `/api/parse` 429 retry ALSO releases cross-tab pool lock during cooldown
  {
    sharedStorage.map.clear();
    let stdLockFreeDuringSleep = false;
    let stdCalls = 0;
    const stdSleep = async (ms, signal) => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      stdLockFreeDuringSleep = !sharedLocks.held.has(`${BATCH_POOL_LOCK_PREFIX}slow_parse`);
      clockRef.now += ms;
      await Promise.resolve();
    };
    const pacer = createRateLimitPacer({ interItemGapMs: 0, now: () => clockRef.now, sleep: stdSleep });
    const coord = createBatchPoolCoordinator({
      pacer,
      now: () => clockRef.now,
      sleep: stdSleep,
      webLocks: sharedLocks,
      createBroadcastChannel: null,
      storage: sharedStorage,
    });
    const batch = useBatchParser({
      locale: ref("en"),
      pacer,
      poolCoordinator: coord,
      now: () => clockRef.now,
      sleep: stdSleep,
      fetchParse: async () => {
        stdCalls++;
        if (stdCalls === 1) {
          throw new HttpStatusError("Rate limited", 429, 5, "RATE_LIMITED");
        }
        return { payload: makeEnvelope("x-rec", "x"), cacheHit: false };
      },
    });
    batch.startBatch("https://x.com/user/status/1900000000000000001");
    await waitUntil(() => !batch.isRunning.value);
    assert.equal(batch.stats.value.success, 1);
    assert.equal(stdCalls, 2);
    assert.equal(stdLockFreeDuringSleep, true, "standard /api/parse 429 retry must also release slow_parse lock during cooldown");
    assert.equal(sharedLocks.held.size, 0);
    coord.dispose();
  }
});

test("P1-Batch429-Hardening: active 429 cooldown survives consume sync, default interItemGapMs incurs 0 in-lock trim sleep, waits react to mid-sleep refund/429, and deferral avoids parsing flicker", async () => {
  // 1. Out-of-order consumeToken / notifyTokenConsumed never shortens an active 15s 429 cooldown
  {
    let now = 800_000;
    const storage = createMemoryStorage();
    const pacer = createRateLimitPacer({
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const coord = createBatchPoolCoordinator({
      pacer,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      webLocks: null,
      createBroadcastChannel: null,
      storage,
    });
    pacer.recordRateLimit("youtube_ejs", 15);
    coord.notifyRateLimited("youtube_ejs", 15);
    now += 100;
    pacer.consumeToken("youtube_ejs");
    coord.notifyTokenConsumed("youtube_ejs");
    assert.equal(
      pacer.getWaitMs("youtube_ejs"),
      15_150,
      "local pacer must never shorten active 15s 429 cooldown on consumeToken",
    );
    assert.equal(
      coord.getPoolWaitMs("youtube_ejs"),
      15_150,
      "persisted storage must never erase active 15s 429 cooldown on notifyTokenConsumed",
    );
    coord.dispose();
  }

  // 2. Fresh-tab burst trim with real default interItemGapMs=150 incurs 0ms spurious in-lock sleep
  {
    let now = 850_000;
    let inLockSleepMs = 0;
    const storage = createMemoryStorage();
    storage.setItem(
      `${BATCH_PACER_STORAGE_KEY_PREFIX}youtube_ejs`,
      JSON.stringify({ v: 1, t: 2, a: now, b: 0 }),
    );
    const pacer = createRateLimitPacer({
      // Real default interItemGapMs (150ms)
      now: () => now,
      sleep: async (ms) => {
        inLockSleepMs += ms;
        now += ms;
      },
    });
    const coord = createBatchPoolCoordinator({
      pacer,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      webLocks: null,
      createBroadcastChannel: null,
      storage,
    });
    await coord.waitForPersistedPacing("youtube_ejs");
    await pacer.acquire("youtube_ejs");
    assert.equal(
      inLockSleepMs,
      0,
      "fresh-tab burst trim must not pollute lastDispatchAt or force spurious 150ms in-lock sleep",
    );
    coord.dispose();
  }

  // 3. waitForPersistedPacing & waitForCooldown react dynamically on each 1s tick to peer cache refund AND extended 429
  {
    let now = 900_000;
    const storage = createMemoryStorage();
    storage.setItem(
      `${BATCH_PACER_STORAGE_KEY_PREFIX}parse`,
      JSON.stringify({ v: 1, t: 0, a: now, b: 0 }),
    );
    let sleptRefundMs = 0;
    const pacer = createRateLimitPacer({
      interItemGapMs: 0,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const coord = createBatchPoolCoordinator({
      pacer,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        sleptRefundMs += ms;
        if (sleptRefundMs === 1000) {
          storage.setItem(
            `${BATCH_PACER_STORAGE_KEY_PREFIX}parse`,
            JSON.stringify({ v: 1, t: 1, a: now, b: 0 }),
          );
        }
      },
      webLocks: null,
      createBroadcastChannel: null,
      storage,
    });
    await coord.waitForPersistedPacing("parse");
    assert.equal(
      sleptRefundMs,
      1000,
      "waitForPersistedPacing must wake on next 1s tick after peer cache-hit refund",
    );
    coord.dispose();

    // Extended 429 during cooldown updates countdown ticks smoothly without waiting out old deadline
    now = 920_000;
    const storage2 = createMemoryStorage();
    storage2.setItem(
      `${BATCH_PACER_STORAGE_KEY_PREFIX}youtube_ejs`,
      JSON.stringify({ v: 1, t: 0, a: now, b: now + 5250 }),
    );
    let sleptExtMs = 0;
    const ticks = [];
    const pacer2 = createRateLimitPacer({
      interItemGapMs: 0,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const coord2 = createBatchPoolCoordinator({
      pacer: pacer2,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        sleptExtMs += ms;
        if (sleptExtMs === 1000) {
          storage2.setItem(
            `${BATCH_PACER_STORAGE_KEY_PREFIX}youtube_ejs`,
            JSON.stringify({ v: 1, t: 0, a: now, b: now + 10_250 }),
          );
        }
      },
      webLocks: null,
      createBroadcastChannel: null,
      storage: storage2,
    });
    await coord2.waitForPersistedPacing("youtube_ejs", {
      onWaitTick: (sec) => ticks.push(sec),
    });
    assert.equal(ticks[0], 6);
    assert.equal(
      ticks[1],
      11,
      `extended 429 at t+1s must update countdown immediately on next tick (got ${JSON.stringify(ticks)})`,
    );
    assert.equal(sleptExtMs, 11_250);
    coord2.dispose();
  }

  // 4. Lock deferral (inLockWaitMs >= 500ms) never flickers item status/stageText to parsing before slot acquisition
  {
    let now = 960_000;
    const storage = createMemoryStorage();
    let releasePeerLock;
    const peerLockHeld = new Promise((r) => {
      releasePeerLock = r;
    });
    const customLocks = {
      async request(_name, _opts, cb) {
        await peerLockHeld;
        return cb({});
      },
    };
    let sawFalseParsingStageBeforeRpc = false;
    let rpcCalled = false;
    let itemRef;
    const checkFlicker = () => {
      if (
        !rpcCalled &&
        itemRef?.status === "parsing" &&
        itemRef?.stageText === "Detecting platform & extracting media…"
      ) {
        sawFalseParsingStageBeforeRpc = true;
      }
    };
    const sleep = async (ms) => {
      checkFlicker();
      now += ms;
      await Promise.resolve();
    };
    const pacer = createRateLimitPacer({
      interItemGapMs: 0,
      now: () => now,
      sleep,
    });
    const coord = createBatchPoolCoordinator({
      pacer,
      now: () => now,
      sleep,
      webLocks: customLocks,
      createBroadcastChannel: null,
      storage,
    });
    const extState = ref({
      connected: true,
      version: "0.1.14",
      extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
      capabilities: ["youtube_parse"],
      useSaveFilePicker: false,
    });
    const batch = useBatchParser({
      locale: ref("en"),
      extensionState: extState,
      pacer,
      poolCoordinator: coord,
      now: () => now,
      sleep,
      pingExtension: async () => ({ ...extState.value }),
      parseYouTubeViaExtension: async () => {
        rpcCalled = true;
        return { ok: true, data: { media: makeEnvelope("defer-ok", "youtube").data } };
      },
    });
    batch.startBatch("https://youtu.be/deferflick1");
    await waitUntil(() => batch.items.value[0]?.status === "waiting");
    itemRef = batch.items.value[0];
    storage.setItem(
      `${BATCH_PACER_STORAGE_KEY_PREFIX}youtube_ejs`,
      JSON.stringify({ v: 1, t: 0, a: now, b: now + 600 }),
    );
    releasePeerLock();
    await waitUntil(() => !batch.isRunning.value);
    assert.equal(batch.stats.value.success, 1);
    assert.equal(
      sawFalseParsingStageBeforeRpc,
      false,
      "deferring out of pool lock must never flicker item into parsing stage before acquiring slot",
    );
    coord.dispose();
  }
});

test("R200-01: local pacer and cross-tab coordinator share exact 120s + 250ms Retry-After cap without boundary drift or cross-pool interference", async () => {
  const expectedMaxWaitMs =
    MAX_PACER_RETRY_AFTER_SECONDS * 1000 + RATE_LIMIT_SAFETY_MARGIN_MS;
  assert.equal(MAX_PACER_RETRY_AFTER_SECONDS, 120);
  assert.equal(expectedMaxWaitMs, 120_250);

  let now = 500_000;
  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };
  const listeners = new Set();
  const makeChannel = () => {
    const ch = {
      onmessage: null,
      postMessage(data) {
        for (const peer of listeners) {
          if (peer !== ch) peer.onmessage?.({ data });
        }
      },
      close() {
        listeners.delete(ch);
      },
    };
    listeners.add(ch);
    return ch;
  };
  const sleep = async (ms) => {
    now += ms;
  };

  // 1. Exact 120s boundary (Instagram API max): zero 250ms tail drift across local pacer, live peer tab, and late-opening tab!
  const pacerA = createRateLimitPacer({ interItemGapMs: 0, now: () => now, sleep });
  const pacerB = createRateLimitPacer({ interItemGapMs: 0, now: () => now, sleep });
  const coordA = createBatchPoolCoordinator({
    pacer: pacerA,
    now: () => now,
    sleep,
    webLocks: null,
    createBroadcastChannel: makeChannel,
    storage,
  });
  const coordB = createBatchPoolCoordinator({
    pacer: pacerB,
    now: () => now,
    sleep,
    webLocks: null,
    createBroadcastChannel: makeChannel,
    storage,
  });

  pacerA.recordRateLimit("slow_parse", 120);
  coordA.notifyRateLimited("slow_parse", 120);

  assert.equal(pacerA.getWaitMs("slow_parse"), expectedMaxWaitMs);
  assert.equal(coordA.getPoolWaitMs("slow_parse"), expectedMaxWaitMs);
  assert.equal(pacerB.getWaitMs("slow_parse"), expectedMaxWaitMs);
  assert.equal(coordB.getPoolWaitMs("slow_parse"), expectedMaxWaitMs);

  // Late-opening Tab C reads persisted storage only: must observe the exact same 120_250ms wait!
  const pacerC = createRateLimitPacer({ interItemGapMs: 0, now: () => now, sleep });
  const coordC = createBatchPoolCoordinator({
    pacer: pacerC,
    now: () => now,
    sleep,
    webLocks: null,
    createBroadcastChannel: null,
    storage,
  });
  assert.equal(coordC.getPoolWaitMs("slow_parse"), expectedMaxWaitMs);

  // 2. Extreme Retry-After (> 120s, e.g., proxy returning 3600s): BOTH local pacer and cross-tab sync clamp identically to 120_250ms!
  now += 50_000;
  pacerA.recordRateLimit("parse", 3600);
  coordA.notifyRateLimited("parse", 3600);
  assert.equal(pacerA.getWaitMs("parse"), expectedMaxWaitMs);
  assert.equal(pacerB.getWaitMs("parse"), expectedMaxWaitMs);
  assert.equal(coordA.getPoolWaitMs("parse"), expectedMaxWaitMs);
  assert.equal(coordB.getPoolWaitMs("parse"), expectedMaxWaitMs);
  assert.equal(coordC.getPoolWaitMs("parse"), expectedMaxWaitMs);

  // 3. Cross-pool independence & cache refund unaffected during clamped 120s block on `parse`
  assert.equal(pacerA.getWaitMs("youtube_ejs"), 0);
  assert.equal(coordC.getPoolWaitMs("youtube_ejs"), 0);
  pacerA.consumeToken("youtube_ejs");
  coordA.notifyTokenConsumed("youtube_ejs");
  pacerA.refundToken("youtube_ejs");
  coordA.notifyTokenRefunded("youtube_ejs");
  assert.equal(coordC.getPoolWaitMs("youtube_ejs"), 0);
  assert.equal(coordC.getPoolWaitMs("parse"), expectedMaxWaitMs);

  // 4. Abort during clamped 120s wait exits immediately
  const abortCtrl = new AbortController();
  abortCtrl.abort(new DOMException("Cancelled", "AbortError"));
  await assert.rejects(
    () => coordC.waitForPersistedPacing("parse", { signal: abortCtrl.signal }),
    (err) => err?.name === "AbortError",
  );

  coordA.dispose();
  coordB.dispose();
  coordC.dispose();
});
