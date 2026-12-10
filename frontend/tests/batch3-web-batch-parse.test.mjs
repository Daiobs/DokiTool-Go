import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSSRApp, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import {
  BATCH_MAX_OVERFLOW_STORE,
  BATCH_MAX_SCAN_CHARS,
  BATCH_MAX_SCAN_LINES,
  BATCH_MAX_URLS,
  extractBatchUrls,
  healHardWrappedText,
} from "../src/core/batchUrlExtractor.ts";
import {
  MAX_HEALED_LINE_LENGTH,
  extractShareUrl,
} from "../src/utils/urlExtractor.ts";
import {
  classifyBatchRateLimitPool,
  createRateLimitPacer,
} from "../src/core/rateLimitPacer.ts";
import {
  analyzeBatchMedia,
  computeBatchStats,
  filterBatchItems,
  formatBatchExport,
} from "../src/core/batchMediaHelpers.ts";
import { useBatchParser } from "../src/composables/useBatchParser.ts";
import { getClientInitialState } from "../src/ssr/initialState.ts";
import { bootstrapHomeApp } from "../src/ssr/bootstrapHomeApp.ts";
import { loadSfc, loadSfcModule } from "./helpers/loadSfc.mjs";

const PROTOTYPE_SCREENSHOT_PAYLOAD = [
  "https://www.douyin.com/user/self?from_tab_name=main&modal_id=7323177294577552667&showTab=record",
  "https://www.douyin.com/user/self?from_tab_name=main&modal_id=7674273370980644459",
  "https://www.douyin.com/user/self?from_tab_name=main&modal_id=7669858827638845160&showSubTab=video&showTab=post",
  "52 【Darling darling, I love you my baby - 苍蓝ya | 小红书 - 你的生活兴趣社区】 😆 JTHQvCGNOTpltpT 😆 https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?",
  "source=webshare&xhsshare=pc_web&xsec_token=AB0e8Y7kJEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share",
  "45 【像你这么有趣的人，我还是第一次遇见 - 苍蓝ya | 小红书 - 你的生活兴趣社区】 😆 npBIy0qIIoiWcXM 😆 https://www.xiaohongshu.com/discovery/item/6a0f05c9000000000803155e?",
  "source=webshare&xhsshare=pc_web&xsec_token=ABnpMBCjTPyRyxwBtpr9CQAvLq98_J8QZu4ajOgDFgImU=&xsec_source=pc_share",
  "52 【于是拍出了游戏封面的样子 - 苍蓝ya | 小红书 - 你的生活兴趣社区】 😆 qSEdTmmj5xUjIqS 😆 https://www.xiaohongshu.com/discovery/item/69fc73730000000001a0367a1?",
].join("\n");

test("Batch 3 URL extractor heals prototype hard-wrapped Xiaohongshu xsec_token links, Douyin modal_id links, emojis, zero-width chars, and warnings", () => {
  const res = extractBatchUrls(PROTOTYPE_SCREENSHOT_PAYLOAD);
  assert.equal(res.maxUrls, 8);
  assert.equal(res.healedWrapCount, 2, "must auto-heal both hard-wrapped Xiaohongshu xsec_token lines");
  assert.equal(res.items.length, 6);
  assert.equal(res.duplicateCount, 0);
  assert.equal(res.overflowItems.length, 0);

  // Douyin modal_id canonical dedupe keys
  assert.equal(res.items[0].platform, "douyin");
  assert.equal(res.items[0].dedupeKey, "douyin:item:7323177294577552667");
  assert.deepEqual(res.items[0].warnings, []);
  assert.equal(res.items[1].dedupeKey, "douyin:item:7674273370980644459");
  assert.equal(res.items[2].dedupeKey, "douyin:item:7669858827638845160");

  // Hard-wrapped Xiaohongshu links keep intact xsec_token=...=
  assert.equal(
    res.items[3].url,
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xhsshare=pc_web&xsec_token=AB0e8Y7kJEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share",
  );
  assert.deepEqual(res.items[3].warnings, []);
  assert.equal(
    res.items[4].url,
    "https://www.xiaohongshu.com/discovery/item/6a0f05c9000000000803155e?source=webshare&xhsshare=pc_web&xsec_token=ABnpMBCjTPyRyxwBtpr9CQAvLq98_J8QZu4ajOgDFgImU=&xsec_source=pc_share",
  );
  assert.deepEqual(res.items[4].warnings, []);

  // Trailing '?' stripped and missing xsec_token softly flagged
  assert.equal(
    res.items[5].url,
    "https://www.xiaohongshu.com/discovery/item/69fc73730000000001a0367a1",
  );
  assert.deepEqual(res.items[5].warnings, ["xhs_missing_xsec_token"]);

  // Single-link extractShareUrl also heals hard-wrapped Xiaohongshu paste
  const singleWrapped =
    "52 【测试】 😆 https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?\nsource=webshare&xsec_token=AB0e8Y7k=";
  assert.equal(
    extractShareUrl(singleWrapped),
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7k=",
  );
});

test("Batch 3 URL extractor aligns with PLATFORM_DOMAIN_SPECS SSOT, preserves frozen xhs.com exclusion, deduplicates, caps at 8, and blocks SSRF hosts", () => {
  const messy = [
    // Zero-width & adjacent Emoji / Japanese / Korean
    "复制打开\u200B https://v.douyin.com/iRNBho6u/\uFEFF🔥太棒了",
    "https://x.com/user/status/1899001122334455667すごい！",
    // Scheme-less SSOT domains (newly aligned: rednote, izuiyou, pipigx, toutiaoimg, pinterest.jp)
    "看看这个 rednote.com/explore/6a0d9ad20000000006037a46?xsec_token=tok1",
    "最右 share izuiyou.com/detail/12345678",
    "皮皮搞笑 pipigx.com/detail/998877",
    "日区图 pinterest.jp/pin/123456789012345678/",
    // Balanced parens vs unmatched parens
    "(https://youtu.be/dQw4w9WgXcQ?t=10).",
    "https://www.douyin.com/video/7323177294577552667",
    // Duplicate of previous Douyin video via modal_id -> must dedupe!
    "https://www.douyin.com/user/self?modal_id=7323177294577552667&showTab=record",
    // Duplicate of YouTube via watch?v= -> must dedupe!
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=tracking",
    // 9th & 10th unique links -> must land in overflowItems (hard cap 8)
    "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    "https://www.instagram.com/reel/CxYz1234567/",
    // Frozen xhs.com must NOT match core xiaohongshu (treated as generic if path present, never core)
    // Blocked/SSRF/invalid lines must be ignored
    "http://127.0.0.1/video/1",
    "https://localhost/video/2",
    "https://snap.dokitool.com/batch/",
    "https://user:pass@douyin.com/video/123",
    "https://douyin.com:8443/video/123",
    "chrome://extensions",
    "just plain text without any links",
  ].join("\n");

  const res = extractBatchUrls(messy);
  assert.equal(res.items.length, BATCH_MAX_URLS);
  assert.equal(res.overflowItems.length, 2);
  assert.equal(res.duplicateCount, 2);
  assert.equal(res.ignoredLineCount, 7);

  assert.equal(res.items[0].url, "https://v.douyin.com/iRNBho6u/");
  assert.equal(res.items[1].url, "https://x.com/user/status/1899001122334455667");
  assert.equal(res.items[2].platform, "xiaohongshu");
  assert.equal(res.items[3].platform, "zuiyou");
  assert.equal(res.items[4].platform, "pipigx");
  assert.equal(res.items[5].platform, "pinterest");
  assert.equal(res.items[6].youtubeVideoId, "dQw4w9WgXcQ");

  // Verify xhs.com is NOT matched as core xiaohongshu (frozen gateway contract preserved)
  const xhsAlias = extractBatchUrls("https://xhs.com/explore/6a0d9ad20000000006037a46");
  assert.equal(xhsAlias.items[0].platform, "generic");
  assert.equal(xhsAlias.items[0].isGeneric, true);

  // Bare Douyin user profile without modal_id gets soft warning
  const bareProfile = extractBatchUrls("https://www.douyin.com/user/self?showTab=record");
  assert.equal(bareProfile.items.length, 1);
  assert.deepEqual(bareProfile.items[0].warnings, ["likely_feed_or_profile"]);

  // Bare generic root domain without path/query is ignored
  const bareGeneric = extractBatchUrls("https://vimeo.com/");
  assert.equal(bareGeneric.items.length, 0);

  // Separate consecutive URLs are NEVER falsely merged by healHardWrappedText
  const twoUrls = healHardWrappedText(
    "https://www.douyin.com/video/1111111111111111111/\nhttps://www.douyin.com/video/2222222222222222222/",
  );
  assert.equal(twoUrls.healedWrapCount, 0);
  assert.equal(twoUrls.lines.length, 2);
});

test("Batch 3 hard-wrap healing never corrupts completed URLs ending in / or ? and extracts CJK/Emoji-adjacent schemeless links", () => {
  // 1. Douyin short link ending with `/` followed by Xiaohongshu share snippet
  const douyinThenXhs = [
    "https://v.douyin.com/iYabc123/",
    "52 【Darling darling】 😆 JTHQvCGNOTpltpT 😆 https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?xsec_token=abc=",
  ].join("\n");
  const r1 = extractBatchUrls(douyinThenXhs);
  assert.equal(r1.healedWrapCount, 0);
  assert.deepEqual(
    r1.items.map((it) => it.url),
    [
      "https://v.douyin.com/iYabc123/",
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?xsec_token=abc=",
    ],
  );

  // 2. Standard multi-line Douyin share text with date/code on the next line
  const douyinMultiline = [
    "https://v.douyin.com/iYabc123/",
    "09/23 a@b.c 复制此链接，打开Dou音搜索，直接观看视频！",
  ].join("\n");
  assert.equal(extractShareUrl(douyinMultiline), "https://v.douyin.com/iYabc123/");
  assert.deepEqual(
    extractBatchUrls(douyinMultiline).items.map((it) => it.url),
    ["https://v.douyin.com/iYabc123/"],
  );

  // 3. Truncated Xiaohongshu link ending in `?` followed by another share snippet
  const truncatedThenNext = [
    "52 【笔记1】 😆 https://www.xiaohongshu.com/discovery/item/69fc73730000000001a0367a1?",
    "45 【笔记2】 😆 https://www.xiaohongshu.com/discovery/item/6a0f05c9000000000803155e?xsec_token=xyz=",
  ].join("\n");
  assert.deepEqual(
    extractBatchUrls(truncatedThenNext).items.map((it) => it.url),
    [
      "https://www.xiaohongshu.com/discovery/item/69fc73730000000001a0367a1",
      "https://www.xiaohongshu.com/discovery/item/6a0f05c9000000000803155e?xsec_token=xyz=",
    ],
  );

  // 4. Bilibili URL ending in `/` followed by English prose + YouTube link
  const biliThenYt =
    "https://www.bilibili.com/video/BV1xx411c7mD/\nHello check https://youtu.be/dQw4w9WgXcQ";
  assert.deepEqual(
    extractBatchUrls(biliThenYt).items.map((it) => it.url),
    [
      "https://www.bilibili.com/video/BV1xx411c7mD/",
      "https://youtu.be/dQw4w9WgXcQ",
    ],
  );

  // 5. Genuine 3-line wrapped xsec_token, wrap before `?`, and wrap after `/item/` still heal cleanly
  const threeLineWrapped = [
    "52 【测试】 😆 https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?",
    "source=webshare&xhsshare=pc_web&xsec_token=AB0e8Y7k",
    "JEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share",
  ].join("\n");
  assert.equal(
    extractBatchUrls(threeLineWrapped).items[0].url,
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xhsshare=pc_web&xsec_token=AB0e8Y7kJEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share",
  );
  const slashIdWrap =
    "https://www.xiaohongshu.com/discovery/item/\n6a0d9ad20000000006037a46?xsec_token=tok99=";
  assert.equal(
    extractBatchUrls(slashIdWrap).items[0].url,
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?xsec_token=tok99=",
  );
  const beforeQueryWrap =
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46\n?source=webshare&xsec_token=tok88=";
  assert.equal(
    extractBatchUrls(beforeQueryWrap).items[0].url,
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=tok88=",
  );

  // 6. Schemeless short URLs directly adjacent to CJK or Emoji without spaces
  const adjacentSchemeless =
    "看这个视频v.douyin.com/iYabc123/复制此链接\n🔥xhslink.com/a/abc123🔥\nnotdouyin.com/video/1\nuser@douyin.com/video/2";
  const rAdj = extractBatchUrls(adjacentSchemeless);
  assert.deepEqual(
    rAdj.items.map((it) => it.url),
    ["https://v.douyin.com/iYabc123/", "https://xhslink.com/a/abc123"],
  );
  assert.equal(
    extractShareUrl("看这个视频v.douyin.com/iYabc123/复制此链接"),
    "https://v.douyin.com/iYabc123/",
  );
});

test("5-pool rate-limit pacer enforces burst + refill per compartment, refunds on cache hits, isolates cross-pool bursts, and honors 429 Retry-After", async () => {
  assert.equal(classifyBatchRateLimitPool({ platform: "douyin" }), "parse");
  assert.equal(classifyBatchRateLimitPool({ platform: "x" }), "slow_parse");
  assert.equal(classifyBatchRateLimitPool({ platform: "instagram" }), "slow_parse");
  assert.equal(classifyBatchRateLimitPool({ platform: "youtube" }), "slow_parse");
  assert.equal(classifyBatchRateLimitPool({ platform: "generic", isGeneric: true }), "generic_slow");
  assert.equal(
    classifyBatchRateLimitPool({ platform: "youtube", viaYouTubeExtension: true }),
    "youtube_ejs",
  );
  assert.equal(
    classifyBatchRateLimitPool({ platform: "tiktok", viaTikTokExtension: true }),
    "tiktok_finalize",
  );

  // Virtual clock for deterministic 0ms testing
  let clock = 10_000;
  const slept = [];
  const pacer = createRateLimitPacer({
    interItemGapMs: 150,
    now: () => clock,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      slept.push(ms);
      clock += ms;
    },
  });

  // 1. First 4 cold `parse` items consume Burst=4 with only 150ms inter-item gaps (0 cooldown ticks)
  const ticks = [];
  for (let i = 0; i < 4; i++) {
    await pacer.acquire("parse", { onWaitTick: (s) => ticks.push(s) });
  }
  assert.equal(ticks.length, 0, "first 4 items fit within Burst=4 with 0 cooldown waits");

  // 2. Cross-pool `youtube_ejs` has independent Burst=4 -> 0 cooldown ticks even when `parse` is empty!
  await pacer.acquire("youtube_ejs", { onWaitTick: (s) => ticks.push(s) });
  assert.equal(ticks.length, 0, "independent pool must not wait on another pool's empty bucket");

  // 3. 5th cold `parse` item triggers polite cooldown (~5s)
  const fifthTicks = [];
  const fifthRes = await pacer.acquire("parse", {
    onWaitTick: (s) => fifthTicks.push(s),
  });
  assert.ok(fifthRes.waitedMs >= 4500, `expected ~5s cooldown on 5th parse item, got ${fifthRes.waitedMs}ms`);
  assert.ok(fifthTicks.length >= 4, `expected countdown ticks, got ${JSON.stringify(fifthTicks)}`);

  // 4. Cache-hit token refund allows 8 cached items without ANY 5s cooldown wait!
  pacer.reset();
  const cachedTicks = [];
  for (let i = 0; i < 8; i++) {
    await pacer.acquire("parse", { onWaitTick: (s) => cachedTicks.push(s) });
    pacer.refundToken("parse");
  }
  assert.equal(cachedTicks.length, 0, "8 cache hits must incur 0 cooldown waits");

  // 5. Generic slow pool: Burst=3, 4th item waits ~10s
  pacer.reset();
  const genericTicks = [];
  for (let i = 0; i < 3; i++) {
    await pacer.acquire("generic_slow", { onWaitTick: (s) => genericTicks.push(s) });
  }
  assert.equal(genericTicks.length, 0);
  const g4 = await pacer.acquire("generic_slow", {
    onWaitTick: (s) => genericTicks.push(s),
  });
  assert.ok(g4.waitedMs >= 9500, `generic_slow 4th item must wait ~10s, got ${g4.waitedMs}ms`);

  // 6. Reactive 429 Retry-After sync
  pacer.reset();
  pacer.recordRateLimit("parse", 7);
  const after429Ticks = [];
  const after429 = await pacer.acquire("parse", {
    onWaitTick: (s) => after429Ticks.push(s),
  });
  assert.ok(after429.waitedMs >= 7000, `must honor 7s Retry-After, got ${after429.waitedMs}ms`);
  assert.equal(after429Ticks[0], 8); // 7000 + 250ms safety margin -> ceil 8s

  // 7. Reactive 429 retry token consumption prevents Item 2 from firing immediately after retry
  pacer.reset();
  await pacer.acquire("parse");
  pacer.recordRateLimit("parse", 5);
  // Simulate withRateLimitRetry sleeping 5.2s and then firing its retry (consuming the newly refilled server token)
  clock += 5200;
  pacer.consumeToken("parse");
  const afterRetry = await pacer.acquire("parse");
  assert.ok(
    afterRetry.waitedMs >= 4500,
    `Item 2 after 429 retry must wait a full refill interval, got ${afterRetry.waitedMs}ms`,
  );

  // 8. Abort during cooldown rejects immediately
  const abortCtrl = new AbortController();
  pacer.recordRateLimit("parse", 10);
  abortCtrl.abort();
  await assert.rejects(
    () => pacer.acquire("parse", { signal: abortCtrl.signal }),
    (err) => err?.name === "AbortError",
  );
});

function makeVideoEnvelope(id, platform = "douyin", url = "https://cdn.example.com/v.mp4") {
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
              metadata: { width: 1080, height: 1920, extension: "mp4", has_audio: true, duration_ms: 15000 },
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

test("useBatchParser enforces per-pool concurrency=1, runs independent YouTube pool without HoL block, handles Stop->Skipped->Resume, single-item retry, timeout, cache refund, and YouTube extension honesty", async () => {
  const locale = ref("zh-CN");
  const extensionState = ref({
    connected: false,
    version: "",
    extensionId: "",
    capabilities: [],
    useSaveFilePicker: false,
  });

  let clock = 1000;
  const pacer = createRateLimitPacer({
    interItemGapMs: 0,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  let inFlight = 0;
  let maxInFlight = 0;
  const resolvers = [];
  let failOnceDone = false;

  const batch = useBatchParser({
    locale,
    extensionState,
    pacer,
    now: () => clock,
    pingExtension: async () => ({ ...extensionState.value }),
    fetchParse: async (url, signal) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (url.includes("1111111111111111111")) {
          // Succeed immediately with cache hit
          return { payload: makeVideoEnvelope("111", "douyin", "https://cdn.example.com/111.mp4"), cacheHit: true };
        }
        if (url.includes("2222222222222222222")) {
          if (!failOnceDone) {
            failOnceDone = true;
            const err = Object.assign(new Error("Parse request timed out — please retry."), {
              code: "UPSTREAM_TIMEOUT",
              isTimeout: true,
            });
            throw err;
          }
          return { payload: makeVideoEnvelope("222", "douyin", "https://cdn.example.com/222.mp4"), cacheHit: false };
        }
        // Hold 3rd item so we can test Stop -> Skipped -> Resume across in-flight #3 and queued same-pool #4
        if (url.includes("3333333333333333333") && resolvers.length === 0) {
          await new Promise((resolve, reject) => {
            resolvers.push(resolve);
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        }
        if (url.includes("4444444444444444444")) {
          return { payload: makeVideoEnvelope("444", "douyin", "https://cdn.example.com/444.mp4"), cacheHit: true };
        }
        return { payload: makeVideoEnvelope("333", "douyin", "https://cdn.example.com/333.mp4"), cacheHit: true };
      } finally {
        inFlight--;
      }
    },
  });

  const input = [
    "https://www.douyin.com/video/1111111111111111111",
    "https://www.douyin.com/video/2222222222222222222",
    "https://www.douyin.com/video/3333333333333333333",
    "https://www.douyin.com/video/4444444444444444444",
    "https://youtu.be/dQw4w9WgXcQ",
  ].join("\n");

  const extracted = batch.startBatch(input);
  assert.equal(extracted.items.length, 5);

  // Wait until item #3 is actively parsing (blocked on our resolver) and independent YouTube #5 has settled
  for (let i = 0; i < 40 && (batch.items.value[2].status !== "parsing" || batch.items.value[4].status !== "failed"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(maxInFlight, 1, "same-pool parse queue must strictly enforce concurrency = 1");
  assert.equal(batch.items.value[0].status, "success");
  assert.equal(batch.items.value[0].cacheHit, true);
  assert.equal(batch.items.value[1].status, "timeout");
  assert.equal(batch.items.value[2].status, "parsing");
  assert.equal(batch.items.value[3].status, "queued");
  assert.equal(batch.items.value[4].status, "failed");
  assert.equal(batch.items.value[4].errorCode, "HELPER_REQUIRED");
  assert.equal(batch.items.value[4].extensionAction, "install");

  // Stop mid-batch -> items #3 (parsing) and #4 (queued) become skipped; #1, #2 & #5 preserved
  batch.stopBatch();
  assert.equal(batch.isRunning.value, false);
  assert.equal(batch.items.value[0].status, "success");
  assert.equal(batch.items.value[1].status, "timeout");
  assert.equal(batch.items.value[2].status, "skipped");
  assert.equal(batch.items.value[3].status, "skipped");
  assert.equal(batch.items.value[4].status, "failed");
  assert.equal(batch.hasSkipped.value, true);

  // Resume -> parses skipped same-pool items #3 and #4 sequentially
  batch.resumeBatch();
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.isRunning.value, false);
  assert.equal(maxInFlight, 1, "resumed same-pool items must maintain concurrency = 1");
  assert.equal(batch.items.value[2].status, "success");
  assert.equal(batch.items.value[3].status, "success");

  // Single-item retry on timed-out item #2 -> now succeeds
  batch.retryItem(batch.items.value[1].id);
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.items.value[1].status, "success");
  assert.equal(batch.stats.value.success, 4);
  assert.equal(batch.stats.value.failed, 1);
  assert.equal(batch.stats.value.timeout, 0);

  // Export formats only include genuinely succeeded items (zero helper_required placeholder leaks!)
  const urlsExport = batch.buildExportText("urls");
  assert.equal(urlsExport.split("\n").length, 4);
  assert.equal(urlsExport.includes("helper_required"), false);
  const mdExport = batch.buildExportText("markdown");
  assert.ok(mdExport.includes("[Demo 111](https://cdn.example.com/111.mp4)"));
  const aria2Export = batch.buildExportText("aria2");
  assert.ok(aria2Export.includes("  out=Demo 111.mp4"));
  const jsonExport = JSON.parse(batch.buildExportText("json"));
  assert.equal(jsonExport.count, 4);
});

test("analyzeBatchMedia classifies pure-web vs extension-required vs extension-ready honestly and filters work", () => {
  const weiboBlocked = {
    platform: "weibo",
    content_id: "wb1",
    title: "Weibo Clip",
    default_item_id: "i1",
    items: [
      {
        id: "i1",
        type: "video",
        state: "ready",
        default: { variant_id: "v1", source_id: "s1", url: "https://f.video.weibocdn.com/a.mp4" },
        variants: [
          {
            id: "v1",
            label: "1080p",
            metadata: { height: 1080, extension: "mp4", has_audio: true },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s1",
                  url: "https://f.video.weibocdn.com/a.mp4",
                  browser_fetch: "blocked",
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const disconnected = analyzeBatchMedia(weiboBlocked, {
    extensionConnected: false,
    extensionCapabilities: [],
  });
  assert.equal(disconnected.deliveryMode, "extension_required");
  assert.equal(disconnected.requiresExtension, true);
  assert.equal(disconnected.canDirectWebDownload, false);

  const connected = analyzeBatchMedia(weiboBlocked, {
    extensionConnected: true,
    extensionVersion: "0.1.12",
    extensionCapabilities: ["direct_download"],
  });
  assert.equal(connected.deliveryMode, "extension_ready");
  assert.equal(connected.canExtensionDownload, true);
  assert.equal(connected.requiresExtension, false);

  // Non-whitelisted Tier-2 generic video & Live Photo must NOT claim `canExtensionDownload: true`
  const genericUnwhitelisted = makeVideoEnvelope("gen1", "generic", "https://obscure-cdn.example.org/video.mp4").data;
  const genericAnalysis = analyzeBatchMedia(genericUnwhitelisted, {
    extensionConnected: true,
    extensionVersion: "0.1.12",
    extensionCapabilities: ["direct_download"],
  });
  assert.equal(genericAnalysis.deliveryMode, "direct_web");
  assert.equal(genericAnalysis.canExtensionDownload, false, "non-whitelisted generic CDN must not inflate Send All to Extension count");

  const livePhotoWork = {
    platform: "douyin",
    content_id: "lp1",
    title: "Live Shot",
    default_item_id: "lp-i1",
    items: [
      {
        id: "lp-i1",
        type: "live_photo",
        state: "ready",
        default: { variant_id: "v-pair" },
        variants: [
          {
            id: "v-pair",
            label: "Live Photo",
            delivery: {
              kind: "pair",
              resources: [
                { id: "r-img", role: "image", delivery: { kind: "file", sources: [{ id: "s1", url: "https://p3-sign.douyinpic.com/a.jpg" }] } },
                { id: "r-mov", role: "motion", delivery: { kind: "file", sources: [{ id: "s2", url: "https://v26-web.douyinvod.com/a.mp4" }] } },
              ],
            },
          },
        ],
      },
    ],
  };
  const livePhotoAnalysis = analyzeBatchMedia(livePhotoWork, {
    extensionConnected: true,
    extensionVersion: "0.1.12",
    extensionCapabilities: ["direct_download"],
  });
  assert.equal(livePhotoAnalysis.deliveryMode, "direct_web");
  assert.equal(livePhotoAnalysis.canExtensionDownload, false, "Live Photo pair must not inflate Send All to Extension count");

  // Filter & stats helpers
  const sampleItems = [
    { status: "success", platform: "douyin", platformLabel: "抖音", analysis: { ...connected, hasVideo: true, hasImage: false } },
    { status: "failed", platform: "xiaohongshu", platformLabel: "小红书", analysis: null },
    { status: "timeout", platform: "youtube", platformLabel: "YouTube", analysis: null },
    { status: "skipped", platform: "douyin", platformLabel: "抖音", analysis: null },
  ];
  const st = computeBatchStats(sampleItems);
  assert.equal(st.total, 4);
  assert.equal(st.success, 1);
  assert.equal(st.failed, 1);
  assert.equal(st.timeout, 1);
  assert.equal(st.skipped, 1);
  assert.equal(st.video, 1);
  assert.equal(st.platforms.length, 3);
  assert.equal(filterBatchItems(sampleItems, "platform:douyin").length, 2);
  assert.equal(filterBatchItems(sampleItems, "timeout").length, 1);
  assert.equal(filterBatchItems(sampleItems, "video").length, 1);

  const txt = formatBatchExport(
    [
      {
        sourceUrl: "https://weibo.com/1/2",
        platform: "weibo",
        platformLabel: "微博",
        title: "Weibo Clip",
        author: "",
        qualityLabel: "1080p",
        resources: connected.exportResources,
      },
    ],
    "txt",
  );
  assert.ok(txt.includes("[1] Weibo Clip"));
  assert.ok(txt.includes("https://f.video.weibocdn.com/a.mp4"));
});

test("HeaderNav & FooterSection expose /batch/ links, route-aware anchors, and 1024-1280px anti-crowding classes", async () => {
  const HeaderNav = await loadSfc(
    new URL("../src/components/HeaderNav.vue", import.meta.url),
    {
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "./BrandWordmark.vue": { default: { render: () => h("span", "DokiTool") } },
      },
    },
  );
  const FooterSection = await loadSfc(
    new URL("../src/components/FooterSection.vue", import.meta.url),
    {
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "./BrandWordmark.vue": { default: { render: () => h("span", "DokiTool") } },
      },
    },
  );

  const zhBatchHeader = await renderToString(
    createSSRApp({
      render: () =>
        h(HeaderNav, {
          locale: "zh-CN",
          activeRouteKind: "batch",
          activePlatformId: null,
        }),
    }),
  );
  assert.match(zhBatchHeader, /href="\/batch\/"/);
  assert.match(zhBatchHeader, /批量解析/);
  assert.match(zhBatchHeader, /href="\/#Supported_Platforms"/);
  assert.match(zhBatchHeader, /href="\/#course"/);
  assert.match(zhBatchHeader, /href="\/#faq"/);
  assert.match(zhBatchHeader, /href="#ours"/);
  assert.match(zhBatchHeader, /hidden sm:block lg:hidden xl:block/);
  assert.match(zhBatchHeader, /lg:grid lg:grid-cols-\[1fr_auto_1fr\]/);

  const enBatchHeader = await renderToString(
    createSSRApp({
      render: () =>
        h(HeaderNav, {
          locale: "en",
          activeRouteKind: "batch",
          activePlatformId: null,
        }),
    }),
  );
  assert.match(enBatchHeader, /href="\/en\/batch\/"/);
  assert.match(enBatchHeader, /href="\/en\/#Supported_Platforms"/);
  assert.match(enBatchHeader, /href="\/en\/#faq"/);

  const zhBatchFooter = await renderToString(
    createSSRApp({
      render: () =>
        h(FooterSection, {
          locale: "zh-CN",
          activeRouteKind: "batch",
          activePlatformId: null,
        }),
    }),
  );
  assert.match(zhBatchFooter, /href="\/batch\/"/);
  assert.match(zhBatchFooter, /href="\/#Supported_Platforms"/);
  assert.match(zhBatchFooter, /href="\/#course"/);
  assert.match(zhBatchFooter, /href="\/#faq"/);
});

test("getClientInitialState & bootstrapHomeApp preserve live batch textarea input and fail-open gracefully on chunk load error", async () => {
  const preTyped = "https://www.douyin.com/video/1234567890123456789\nhttps://youtu.be/dQw4w9WgXcQ";
  const batchRoot = {
    dataset: {
      prerendered: "true",
      locale: "zh-CN",
      routeKind: "batch",
      batchPageChunk: "/assets/BatchParsePage-XYZ.js",
    },
    querySelector: (sel) =>
      sel === "[data-batch-input]" ? { value: preTyped } : null,
  };
  const initial = getClientInitialState(batchRoot);
  assert.equal(initial.routeKind, "batch");
  assert.equal(initial.batchInputText, preTyped);
  assert.equal(initial.batchPageChunk, "/assets/BatchParsePage-XYZ.js");

  const mounted = [];
  const res = await bootstrapHomeApp(batchRoot, {
    loadPlatformLanding: async () => {
      throw new Error("unexpected");
    },
    loadPlatformLandingSection: async () => {
      throw new Error("unexpected");
    },
    loadBatchPage: async () => {
      throw new Error("chunk 404");
    },
    mountApp: (state) => mounted.push(state),
  });
  assert.equal(res.mounted, true);
  assert.equal(res.degraded, true);
  assert.equal(mounted[0].routeKind, "batch");
  assert.equal(mounted[0].batchPageLoadFailed, true);
  assert.equal(mounted[0].batchInputText, preTyped);
});

test("useBatchParser Phase 1 extension cooperation succeeds for YouTube and TikTok when extension is connected", async () => {
  const locale = ref("en");
  const extensionState = ref({
    connected: true,
    version: "0.1.12",
    extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
    capabilities: [
      "youtube_parse",
      "tiktok_parse",
      "youtube_mux",
      "direct_download",
    ],
    useSaveFilePicker: false,
  });

  let clock = 5000;
  const pacer = createRateLimitPacer({
    interItemGapMs: 0,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  let serverCalls = 0;
  let ytCalls = 0;
  let tkCalls = 0;
  const batch = useBatchParser({
    locale,
    extensionState,
    pacer,
    now: () => clock,
    fetchParse: async () => {
      serverCalls++;
      throw new Error("should not call /api/parse when extension handles YT/TikTok");
    },
    pingExtension: async () => ({ ...extensionState.value }),
    parseYouTubeViaExtension: async (videoId) => {
      ytCalls++;
      return {
        ok: true,
        data: {
          media: {
            platform: "youtube",
            content_id: videoId,
            source_url: `https://www.youtube.com/watch?v=${videoId}`,
            title: "YT 4K60 Demo",
            default_item_id: "yt-1",
            items: [
              {
                id: "yt-1",
                type: "video",
                state: "ready",
                default: {
                  variant_id: "v-360",
                  source_id: "s-360",
                  url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18",
                },
                variants: [
                  {
                    id: "v-360",
                    label: "360p",
                    metadata: { width: 640, height: 360, has_audio: true, extension: "mp4" },
                    delivery: {
                      kind: "file",
                      sources: [{ id: "s-360", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18" }],
                    },
                  },
                  {
                    id: "v-2160",
                    label: "4K60",
                    metadata: { width: 3840, height: 2160, fps: 60, has_audio: false, video_codec: "avc1", extension: "mp4" },
                    delivery: {
                      kind: "file",
                      sources: [{ id: "s-2160", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=313", size_bytes: 50_000_000 }],
                    },
                  },
                  {
                    id: "a-140",
                    label: "Audio M4A",
                    metadata: { has_audio: true, audio_codec: "mp4a", mime_type: "audio/mp4", extension: "m4a" },
                    delivery: {
                      kind: "file",
                      sources: [{ id: "s-a140", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=140", size_bytes: 5_000_000 }],
                    },
                  },
                ],
              },
            ],
          },
        },
      };
    },
    parseTikTokViaExtension: async () => {
      tkCalls++;
      return {
        ok: true,
        data: {
          media: makeVideoEnvelope("tk1", "tiktok", "https://v16-webapp.tiktok.com/clip.mp4").data,
        },
      };
    },
  });

  batch.startBatch("https://youtu.be/dQw4w9WgXcQ\nhttps://www.tiktok.com/@creator/video/7123456789012345678");
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(serverCalls, 0);
  assert.equal(ytCalls, 1);
  assert.equal(tkCalls, 1);
  assert.equal(batch.stats.value.success, 2);
  assert.equal(batch.items.value[0].status, "success");
  assert.equal(batch.items.value[0].analysis.qualityLabel, "4K60");
  assert.equal(batch.items.value[0].analysis.deliveryMode, "extension_ready");
  // P1-187-1: YouTube 4K60 split video-only track MUST NOT leak into direct URL export;
  // export must fall back to the self-contained 360p (has_audio: true) stream.
  assert.equal(
    batch.items.value[0].analysis.primaryDirectUrl,
    "https://rr1---sn.googlevideo.com/videoplayback?itag=18",
  );
  assert.deepEqual(
    batch.items.value[0].analysis.exportResources.map((r) => ({
      url: r.url,
      qualityLabel: r.qualityLabel,
    })),
    [
      {
        url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18",
        qualityLabel: "360p",
      },
    ],
  );
  const exportedTxt = batch.buildExportText("txt");
  assert.doesNotMatch(exportedTxt, /itag=313/, "muted 4K60 video-only stream must never appear in export");
  assert.match(exportedTxt, /itag=18/);
  assert.match(exportedTxt, /\[360p\]/, "exported quality label must match actual exported direct stream, not 4K60");
  assert.equal(batch.items.value[1].status, "success");
});

test("useBatchParser stopBatch followed immediately by resumeBatch never lets stale aborted fetch clobber resumed item", async () => {
  const locale = ref("zh-CN");
  let callCount = 0;
  let rejectFirstStale = null;

  const batch = useBatchParser({
    locale,
    pacer: createRateLimitPacer({
      sleep: async () => {},
      specs: {
        parse: { capacity: 10, refillIntervalMs: 10 },
        slow_parse: { capacity: 10, refillIntervalMs: 10 },
        generic_slow: { capacity: 10, refillIntervalMs: 10 },
        youtube_ejs: { capacity: 10, refillIntervalMs: 10 },
        tiktok_finalize: { capacity: 10, refillIntervalMs: 10 },
      },
    }),
    fetchParse: async (url, signal) => {
      callCount++;
      if (callCount === 1) {
        // Simulate a slow fetch that rejects asynchronously AFTER resumeBatch has already started run 2
        return new Promise((_resolve, reject) => {
          rejectFirstStale = () => reject(new DOMException("Aborted", "AbortError"));
        });
      }
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      await new Promise((r) => setTimeout(r, 15));
      return {
        payload: makeVideoEnvelope(`ok-${callCount}`, "douyin", "https://cdn.example.com/ok.mp4"),
        cacheHit: false,
      };
    },
  });

  batch.startBatch("https://www.douyin.com/video/1111111111111111111");
  // Wait until call #1 is in-flight
  for (let i = 0; i < 30 && !rejectFirstStale; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(rejectFirstStale, "first fetch should be in-flight");
  assert.equal(batch.items.value[0].status, "parsing");

  // Stop and immediately resume BEFORE stale run #1 rejects
  batch.stopBatch();
  assert.equal(batch.items.value[0].status, "skipped");
  batch.resumeBatch();
  assert.equal(batch.isRunning.value, true);

  // Now release the stale run #1 rejection while run #2 is actively running
  rejectFirstStale();
  await new Promise((r) => setTimeout(r, 5));
  assert.notEqual(
    batch.items.value[0].status,
    "skipped",
    "stale aborted run must not overwrite resumed item status back to skipped",
  );

  for (let i = 0; i < 50 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.items.value[0].status, "success");
  assert.equal(batch.activeItemId.value, null);
});

test("useBatchParser acquires exact backend pools on TikTok fallback & YouTube non-video URLs, and consumes 0 youtube_ejs tokens when extension is disconnected", async () => {
  const locale = ref("en");
  const extensionState = ref({
    connected: false,
    version: "",
    extensionId: "",
    capabilities: [],
    useSaveFilePicker: false,
  });

  const acquiredPools = [];
  const consumedPools = [];
  const basePacer = createRateLimitPacer({
    interItemGapMs: 0,
    sleep: async () => {},
  });
  const spyPacer = {
    acquire: async (poolId, opts) => {
      acquiredPools.push(poolId);
      return basePacer.acquire(poolId, opts);
    },
    consumeToken: (poolId) => {
      consumedPools.push(poolId);
      basePacer.consumeToken(poolId);
    },
    refundToken: (poolId) => basePacer.refundToken(poolId),
    recordRateLimit: (poolId, sec) => basePacer.recordRateLimit(poolId, sec),
    peekTokens: (poolId) => basePacer.peekTokens(poolId),
    reset: () => basePacer.reset(),
  };

  let tikTokFallbackCalls = 0;
  const batch = useBatchParser({
    locale,
    extensionState,
    pacer: spyPacer,
    pingExtension: async () => ({
      connected: false,
      version: "",
      extensionId: "",
      capabilities: [],
      useSaveFilePicker: false,
    }),
    fetchParse: async (url) => {
      if (url.includes("tiktok.com")) {
        tikTokFallbackCalls++;
        return {
          payload: makeVideoEnvelope("tk-std", "tiktok", "https://v16-webapp.tiktok.com/a.mp4"),
          cacheHit: false,
        };
      }
      return {
        payload: makeVideoEnvelope("yt-pl", "youtube", "https://cdn.example.com/pl.mp4"),
        cacheHit: false,
      };
    },
  });

  batch.startBatch([
    "https://youtu.be/dQw4w9WgXcQ",
    "https://www.youtube.com/playlist?list=PL123456",
    "https://www.tiktok.com/@creator/video/7123456789012345678",
  ].join("\n"));

  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(batch.items.value[0].status, "failed");
  assert.equal(batch.items.value[0].errorCode, "HELPER_REQUIRED");
  assert.equal(batch.items.value[1].status, "success");
  assert.equal(batch.items.value[2].status, "success");
  assert.equal(tikTokFallbackCalls, 1);
  // Item 1 (YT video without extension) must NOT consume `youtube_ejs`;
  // Item 2 (YT playlist -> /api/parse) must acquire `slow_parse`;
  // Item 3 (TikTok without extension -> /api/parse) must acquire `parse`.
  // Both independent pools may acquire concurrently, so compare sorted multiset.
  assert.deepEqual([...acquiredPools].sort(), ["parse", "slow_parse"]);
  assert.deepEqual(consumedPools, []);
});

test("Batch external download snapshots isolate from homepage videoStore.resultData (YouTube helper pollution & corsDirectFallback)", async () => {
  const { createSnapshotHelpers } = await import("../src/composables/download/helpers.ts");
  const { createYouTubeDownloadController } = await import("../src/composables/download/youtubeMux.ts");
  const { handleCorsBlockedDirectDownload } = await import("../src/composables/download/corsDirectFallback.ts");

  const homeYouTubeResult = {
    platform: "youtube",
    content_id: "dQw4w9WgXcQ",
    title: "Homepage YT Video",
    default_item_id: "yt-1",
    items: [],
    extra: {
      youtube_helper: {
        status: "missing",
        provider: "extension",
        message: "Homepage YT helper missing",
      },
    },
  };
  const downloads = [];
  const toasts = [];
  const videoStore = {
    resultData: homeYouTubeResult,
    resultVersion: 42,
    downloads,
    addDownload: (d) => {
      const id = downloads.length + 1;
      downloads.push({ id, ...d });
      return id;
    },
    updateDownload: (id, patch) => {
      const target = downloads.find((d) => d.id === id);
      if (target) Object.assign(target, patch);
    },
    removeDownload: (id) => {
      const idx = downloads.findIndex((d) => d.id === id);
      if (idx >= 0) downloads.splice(idx, 1);
    },
  };

  const snapHelpers = createSnapshotHelpers({
    videoStore,
    apiContext: { apiOrigin: "https://snap.dokitool.com" },
    resolveItem: async () => {
      throw new Error("unexpected resolve");
    },
    selectionFor: () => null,
    getLocale: () => "en",
  });

  const douyinBatchMedia = makeVideoEnvelope("dy-batch-1", "douyin", "https://v26-web.douyinvod.com/clip.mp4").data;
  const douyinSnapshot = snapHelpers.snapshotFromMedia(douyinBatchMedia, douyinBatchMedia.items[0], null, 1001);
  assert.equal(douyinSnapshot.isExternal, true);
  assert.equal(douyinSnapshot.hasClientHelper, false);

  // 1. YouTube split controller must NOT mistake external Douyin snapshot for Homepage's missing YouTube helper!
  const ytCtrl = createYouTubeDownloadController({
    videoStore,
    apiContext: { apiOrigin: "https://snap.dokitool.com" },
    getLocale: () => "en",
    t: (k) => k,
    showToast: (m) => toasts.push(m),
    currentYouTubeHelper: () => homeYouTubeResult.extra.youtube_helper,
    snapshotTarget: snapHelpers.snapshotTarget,
    fileSelectionKey: snapHelpers.fileSelectionKey,
    selectionInFlight: () => false,
    selectionBusyNotice: () => {},
    ownsTask: () => true,
    loadStreaming: async () => {
      throw new Error("unexpected");
    },
    videoRetries: new Map(),
    fileTaskSelections: new Map(),
  });
  const ytDecision = ytCtrl.tryHandleYouTubeSplitEnqueue({
    snapshot: douyinSnapshot,
    refresh: false,
    enqueueItem: async () => true,
  });
  assert.equal(ytDecision, null, "external Douyin snapshot must NOT be hijacked or blocked by homepage youtube_helper");
  assert.equal(toasts.length, 0);

  // 2. corsDirectFallback with external YouTube progressive snapshot must use snapshot's youtubeHelper/title (even if homepage is empty or different)
  const ytBatchMedia = {
    platform: "youtube",
    content_id: "batchYtId01",
    title: "Batch YT Progressive",
    default_item_id: "yt-p1",
    extra: {
      youtube_helper: { status: "ready", provider: "extension", version: "0.1.12" },
    },
    items: [
      {
        id: "yt-p1",
        type: "video",
        state: "ready",
        default: { variant_id: "v360", source_id: "s360", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18" },
        variants: [
          {
            id: "v360",
            label: "360p",
            metadata: { height: 360, has_audio: true, extension: "mp4" },
            delivery: {
              kind: "file",
              sources: [{ id: "s360", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18", size_bytes: 12345 }],
            },
          },
        ],
      },
    ],
  };
  const ytBatchSnapshot = snapHelpers.snapshotFromMedia(ytBatchMedia, ytBatchMedia.items[0], null, 1002);
  const delegatedPayloads = [];
  const sourceContexts = new Map([
    [
      7,
      {
        snapshot: ytBatchSnapshot,
        routes: ["https://rr1---sn.googlevideo.com/videoplayback?itag=18"],
        selectedUrl: "https://rr1---sn.googlevideo.com/videoplayback?itag=18",
        resultVersion: 1002,
        sources: ytBatchMedia.items[0].variants[0].delivery.sources,
        formatMime: "video/mp4",
      },
    ],
  ]);
  const corsRes = await handleCorsBlockedDirectDownload(
    {
      url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18",
      filename: "Batch YT Progressive.mp4",
      downloadId: 7,
      deliveryId: "d-7",
      controller: new AbortController(),
    },
    {
      videoStore,
      apiContext: { apiOrigin: "https://snap.dokitool.com" },
      getLocale: () => "en",
      t: (k) => k,
      showToast: (m) => toasts.push(m),
      currentYouTubeHelper: () => homeYouTubeResult.extra.youtube_helper, // status: "missing" on homepage!
      sourceContexts,
      fileTaskSelections: new Map(),
      deliveryTasks: new Map(),
      ownsTask: () => true,
      loadExtensionBridge: async () => {
        throw new Error("unexpected");
      },
      pingExtensionForDownload: async () => {
        throw new Error("unexpected");
      },
      tryDelegateOptionalExtensionBridge: async ({ runParams }) => {
        delegatedPayloads.push(runParams.payload);
        return { delegated: true, accepted: true };
      },
    },
  );
  assert.equal(corsRes.handedOffToExtension, true);
  assert.equal(delegatedPayloads.length, 1);
  assert.equal(delegatedPayloads[0].kind, "youtube_direct");
  assert.equal(delegatedPayloads[0].title, "Batch YT Progressive");
  assert.equal(delegatedPayloads[0].platform, "youtube");
});

test("downloadExternalMedia routes albums cleanly: Web ZIP for CORS & live-photo mixed albums even with extension, extensionOnly handoff for non-CORS albums, and strict extensionOnly isolation", async () => {
  const { createSnapshotHelpers } = await import("../src/composables/download/helpers.ts");
  const { createPublicDownloadActions } = await import("../src/composables/download/archive.ts");
  const { createExtensionDirectDelegation } = await import(
    "../src/composables/download/extensionDirectDelegation.ts"
  );
  const { isWhitelistedMediaUrl } = await import("../src/extension/hostWhitelist.ts");

  const apiContext = { apiOrigin: "https://snap.dokitool.com" };

  const makeImageItem = (id, url, extraSource = {}) => ({
    id,
    type: "image",
    state: "ready",
    default: { variant_id: `v-${id}`, source_id: `s-${id}`, url },
    variants: [
      {
        id: `v-${id}`,
        label: "Original",
        metadata: { extension: "jpg" },
        delivery: {
          kind: "file",
          sources: [{ id: `s-${id}`, url, access: "direct", ...extraSource }],
        },
      },
    ],
  });

  const makeLivePhotoItem = (id, imgUrl, movUrl) => ({
    id,
    type: "live_photo",
    state: "ready",
    default: null,
    variants: [
      {
        id: `pair-${id}`,
        label: "Live Photo",
        delivery: {
          kind: "pair",
          resources: [
            {
              id: `r-img-${id}`,
              role: "image",
              delivery: { kind: "file", sources: [{ id: `si-${id}`, url: imgUrl, access: "direct" }] },
            },
            {
              id: `r-mov-${id}`,
              role: "motion",
              delivery: { kind: "file", sources: [{ id: `sm-${id}`, url: movUrl, access: "direct" }] },
            },
          ],
        },
      },
    ],
  });

  const makeHarness = ({ extConnected }) => {
    const toasts = [];
    const archiveCalls = [];
    const enqueueCalls = [];
    let requireExtCalls = 0;
    const videoStore = { resultData: null, resultVersion: 1, downloads: [] };
    const snapHelpers = createSnapshotHelpers({
      videoStore,
      apiContext,
      resolveItem: async () => {
        throw new Error("unexpected resolve");
      },
      selectionFor: () => null,
      getLocale: () => "zh-CN",
    });
    const actions = createPublicDownloadActions({
      videoStore,
      showToast: (msg, type) => toasts.push({ msg, type }),
      getLocale: () => "zh-CN",
      selection: { selectionFor: () => null },
      apiContext,
      snapshotItem: snapHelpers.snapshotItem,
      snapshotFromMedia: snapHelpers.snapshotFromMedia,
      snapshotTarget: snapHelpers.snapshotTarget,
      isExtensionConnected: async () => extConnected,
      onRequireExtension: () => {
        requireExtCalls++;
      },
      enqueueItem: async (snap, _retryId, _refresh, opts) => {
        const target = snapHelpers.snapshotTarget(snap, snap.item);
        const url = target.kind === "file" ? target.url : "";
        const whitelisted = Boolean(url && isWhitelistedMediaUrl(url).allowed);
        enqueueCalls.push({
          itemId: snap.item.id,
          itemType: snap.item.type,
          opts: opts ?? null,
          whitelisted,
        });
        if (opts?.extensionOnly) {
          return extConnected && snap.item.type !== "live_photo" && whitelisted;
        }
        return true;
      },
      archiveItems: async (snapshots, filename, _retryId, externalWorkItems) => {
        archiveCalls.push({
          count: snapshots.length,
          ids: snapshots.map((s) => s.item.id),
          choices: snapshots.map((s) => s.choice ?? null),
          filename,
          externalCount: externalWorkItems?.length ?? 0,
        });
      },
    });
    return { actions, toasts, archiveCalls, enqueueCalls, getRequireExtCalls: () => requireExtCalls };
  };

  // 1a. CORS-friendly Douyin/XHS pure-image album with extension connected -> single Web streaming ZIP (0 enqueueItem!)
  {
    const h = makeHarness({ extConnected: true });
    const xhsAlbum = {
      platform: "xiaohongshu",
      content_id: "xhs-alb-1",
      title: "XHS Pure Album",
      default_item_id: "img-1",
      items: [
        makeImageItem("img-1", "https://sns-webpic-qc.xhscdn.com/a.jpg"),
        makeImageItem("img-2", "https://sns-webpic-qc.xhscdn.com/b.jpg"),
      ],
    };
    const ok = await h.actions.downloadExternalMedia(xhsAlbum, {
      preferExtensionDirect: true,
    });
    assert.equal(ok, true);
    assert.equal(h.archiveCalls.length, 1, "CORS-friendly album must pack as single streaming ZIP even when extension is connected");
    assert.deepEqual(h.archiveCalls[0].ids, ["img-1", "img-2"]);
    assert.equal(h.archiveCalls[0].externalCount, 2);
    assert.equal(h.enqueueCalls.length, 0, "must not scatter CORS album into individual extension/web tasks");
  }

  // 1b. CORS-friendly mixed image + live_photo album with extension connected -> single Web streaming ZIP with pair variant preserved!
  {
    const h = makeHarness({ extConnected: true });
    const mixedLiveAlbum = {
      platform: "douyin",
      content_id: "dy-mixed-1",
      title: "Douyin Mixed Live Album",
      default_item_id: "img-1",
      items: [
        makeImageItem("img-1", "https://p3-sign.douyinpic.com/pic1.jpg"),
        makeLivePhotoItem(
          "lp-2",
          "https://p3-sign.douyinpic.com/live2.jpg",
          "https://v26-web.douyinvod.com/live2.mp4",
        ),
      ],
    };
    const ok = await h.actions.downloadExternalMedia(mixedLiveAlbum, {
      preferExtensionDirect: true,
    });
    assert.equal(ok, true);
    assert.equal(h.archiveCalls.length, 1, "mixed image + live_photo album must use single streaming ZIP");
    assert.deepEqual(h.archiveCalls[0].ids, ["img-1", "lp-2"]);
    assert.deepEqual(h.archiveCalls[0].choices, [
      { variant_id: "v-img-1", source_id: "s-img-1" },
      { variant_id: "pair-lp-2" },
    ]);
    assert.equal(h.enqueueCalls.length, 0, "must not loop enqueueItem on live_photo items");
  }

  // 1c. CORS-friendly non-whitelisted generic image album with extension connected -> single Web streaming ZIP (0 looped <a>.click()!)
  {
    const h = makeHarness({ extConnected: true });
    const genericCorsAlbum = {
      platform: "generic",
      content_id: "gen-alb-1",
      title: "Generic CORS Album",
      default_item_id: "g-1",
      items: [
        makeImageItem("g-1", "https://obscure-cdn.example.org/pic1.jpg"),
        makeImageItem("g-2", "https://obscure-cdn.example.org/pic2.jpg"),
      ],
    };
    const ok = await h.actions.downloadExternalMedia(genericCorsAlbum, {
      preferExtensionDirect: true,
    });
    assert.equal(ok, true);
    assert.equal(h.archiveCalls.length, 1);
    assert.equal(h.enqueueCalls.length, 0);
  }

  // 2a. Non-CORS Pinterest album with extension connected -> 0 archiveItems, extensionOnly: true per image + ext_handoff toast
  {
    const h = makeHarness({ extConnected: true });
    const pinAlbum = {
      platform: "pinterest",
      content_id: "pin-alb-1",
      title: "Pinterest Story Pin",
      default_item_id: "pin-1",
      items: [
        makeImageItem("pin-1", "https://i.pinimg.com/originals/11/11/a.jpg"),
        makeImageItem("pin-2", "https://i.pinimg.com/originals/22/22/b.jpg"),
      ],
    };
    const ok = await h.actions.downloadExternalMedia(pinAlbum, {
      preferExtensionDirect: true,
    });
    assert.equal(ok, true);
    assert.equal(h.archiveCalls.length, 0, "non-CORS Pinterest album must skip Web ZIP");
    assert.deepEqual(
      h.enqueueCalls.map((c) => ({ id: c.itemId, opts: c.opts })),
      [
        { id: "pin-1", opts: { preferExtensionDirect: true, extensionOnly: true } },
        { id: "pin-2", opts: { preferExtensionDirect: true, extensionOnly: true } },
      ],
    );
    assert.equal(h.toasts.length, 1);
    assert.equal(h.toasts[0].type, "info");
    assert.match(h.toasts[0].msg, /扩展逐项下载/);
  }

  // 2b. Non-CORS mixed album (1 Pinterest whitelisted + 1 non-whitelisted + 1 live_photo) with extension connected:
  //     skips live_photo, enforces extensionOnly: true so non-whitelisted never escapes to pure-Web <a>.click()!
  {
    const h = makeHarness({ extConnected: true });
    const nonCorsMixed = {
      platform: "pinterest",
      content_id: "pin-mix-1",
      title: "Mixed Non-CORS Album",
      default_item_id: "pin-1",
      items: [
        makeImageItem("pin-1", "https://i.pinimg.com/originals/11/11/a.jpg"),
        makeImageItem("ext-miss-2", "https://obscure-cdn.example.org/other.jpg"),
        makeLivePhotoItem(
          "lp-3",
          "https://p3-sign.douyinpic.com/live3.jpg",
          "https://v26-web.douyinvod.com/live3.mp4",
        ),
      ],
    };
    const ok = await h.actions.downloadExternalMedia(nonCorsMixed, {
      preferExtensionDirect: true,
    });
    assert.equal(ok, true);
    assert.equal(h.archiveCalls.length, 0);
    assert.deepEqual(
      h.enqueueCalls.map((c) => ({ id: c.itemId, opts: c.opts })),
      [
        { id: "pin-1", opts: { preferExtensionDirect: true, extensionOnly: true } },
        { id: "ext-miss-2", opts: { preferExtensionDirect: true, extensionOnly: true } },
      ],
      "live_photo must be skipped and non-whitelisted image must carry extensionOnly: true (zero Web fallback)",
    );
    assert.equal(h.toasts.length, 1);
    assert.equal(h.toasts[0].type, "info");
    assert.match(h.toasts[0].msg, /已改为通过扩展逐项下载/);
    assert.match(h.toasts[0].msg, /已派发 1 项，跳过 2 项/);
  }

  // 2c. Non-CORS album where ZERO items are whitelisted for extension (all blocked non-whitelisted) -> returns false + warning toast (no false ext_handoff and no misleading "install extension" prompt!)
  {
    const h = makeHarness({ extConnected: true });
    const unwhitelistedBlockedAlbum = {
      platform: "generic",
      content_id: "gen-blk-1",
      title: "Blocked Generic Album",
      default_item_id: "gb-1",
      items: [
        makeImageItem("gb-1", "https://obscure-cdn.example.org/1.jpg", { browser_fetch: "blocked" }),
        makeImageItem("gb-2", "https://obscure-cdn.example.org/2.jpg", { browser_fetch: "blocked" }),
      ],
    };
    const ok = await h.actions.downloadExternalMedia(unwhitelistedBlockedAlbum, {
      preferExtensionDirect: true,
    });
    assert.equal(ok, false);
    assert.equal(h.archiveCalls.length, 0);
    assert.equal(h.toasts.length, 1);
    assert.equal(h.toasts[0].type, "warning");
    assert.doesNotMatch(h.toasts[0].msg, /已改为通过扩展逐项下载/);
    assert.doesNotMatch(h.toasts[0].msg, /安装 DokiTool 扩展/);
  }

  // 2d. Non-CORS Pinterest album with extension disconnected -> 0 archiveItems, 0 enqueueItem, warning toast + onRequireExtension
  {
    const h = makeHarness({ extConnected: false });
    const pinAlbum = {
      platform: "pinterest",
      content_id: "pin-alb-2",
      title: "Pinterest Disconnected",
      default_item_id: "pin-1",
      items: [
        makeImageItem("pin-1", "https://i.pinimg.com/originals/11/11/a.jpg"),
        makeImageItem("pin-2", "https://i.pinimg.com/originals/22/22/b.jpg"),
      ],
    };
    const ok = await h.actions.downloadExternalMedia(pinAlbum, {
      preferExtensionDirect: false,
    });
    assert.equal(ok, false);
    assert.equal(h.archiveCalls.length, 0);
    assert.equal(h.enqueueCalls.length, 0);
    assert.equal(h.getRequireExtCalls(), 1);
    assert.equal(h.toasts.length, 1);
    assert.equal(h.toasts[0].type, "warning");
  }

  // 3. Bulk "Send All to Extension" (`extensionOnly: true`) on CORS-friendly mixed album:
  //    MUST bypass Web ZIP, skip live_photo, pass extensionOnly: true for every non-live item, zero Web escape!
  {
    const h = makeHarness({ extConnected: true });
    const corsMixedAlbum = {
      platform: "douyin",
      content_id: "dy-bulk-1",
      title: "Douyin Bulk Album",
      default_item_id: "dy-1",
      items: [
        makeImageItem("dy-1", "https://p3-sign.douyinpic.com/pic1.jpg"),
        makeImageItem("gen-2", "https://obscure-cdn.example.org/pic2.jpg"),
        makeLivePhotoItem(
          "lp-3",
          "https://p3-sign.douyinpic.com/live3.jpg",
          "https://v26-web.douyinvod.com/live3.mp4",
        ),
      ],
    };
    const ok = await h.actions.downloadExternalMedia(corsMixedAlbum, {
      preferExtensionDirect: true,
      extensionOnly: true,
    });
    assert.equal(ok, true);
    assert.equal(h.archiveCalls.length, 0, "extensionOnly: true must never trigger Web ZIP");
    assert.deepEqual(
      h.enqueueCalls.map((c) => ({ id: c.itemId, opts: c.opts, whitelisted: c.whitelisted })),
      [
        { id: "dy-1", opts: { preferExtensionDirect: true, extensionOnly: true }, whitelisted: true },
        { id: "gen-2", opts: { preferExtensionDirect: true, extensionOnly: true }, whitelisted: false },
      ],
    );

    // Pure live_photo album under extensionOnly: true -> 0 archiveCalls, 0 enqueueCalls, returns false
    const hLive = makeHarness({ extConnected: true });
    const pureLiveAlbum = {
      platform: "douyin",
      content_id: "dy-live-only",
      title: "Pure Live Album",
      default_item_id: "lp-1",
      items: [
        makeLivePhotoItem("lp-1", "https://p3-sign.douyinpic.com/1.jpg", "https://v26-web.douyinvod.com/1.mp4"),
        makeLivePhotoItem("lp-2", "https://p3-sign.douyinpic.com/2.jpg", "https://v26-web.douyinvod.com/2.mp4"),
      ],
    };
    const okLive = await hLive.actions.downloadExternalMedia(pureLiveAlbum, {
      extensionOnly: true,
    });
    assert.equal(okLive, false);
    assert.equal(hLive.archiveCalls.length, 0);
    assert.equal(hLive.enqueueCalls.length, 0);
  }

  // 4. extensionDirectDelegation with extensionOnly: true on non-whitelisted browser_fetch=blocked item
  //    removes placeholder silently with 0 toast / 0 onRequireExtension modal storms.
  {
    const downloads = [{ id: 1, status: "preparing" }];
    const toasts = [];
    let requireExt = 0;
    const videoStore = {
      resultData: null,
      resultVersion: 1,
      downloads,
      removeDownload: (id) => {
        const idx = downloads.findIndex((d) => d.id === id);
        if (idx >= 0) downloads.splice(idx, 1);
      },
      updateDownload: () => {},
    };
    const snapHelpers = createSnapshotHelpers({
      videoStore,
      apiContext,
      resolveItem: async () => {
        throw new Error("unexpected");
      },
      selectionFor: () => null,
      getLocale: () => "en",
    });
    const extDel = createExtensionDirectDelegation({
      videoStore,
      apiContext,
      getLocale: () => "en",
      t: (k) => k,
      showToast: (m) => toasts.push(m),
      onRequireExtension: () => {
        requireExt++;
      },
      ownsTask: () => true,
      refreshable: () => false,
      preparedSnapshot: (s) => s,
      deliveryTasks: new Map(),
      archiveRetries: new Map(),
      videoRetries: new Map(),
      fileTaskSelections: new Map(),
      sourceContexts: new Map(),
      enqueueItem: async () => false,
      loadExtensionBridge: async () => {
        throw new Error("unexpected");
      },
      pingExtensionForDownload: async () => {
        throw new Error("unexpected");
      },
      runExtensionBridgeDownload: async () => false,
      tryDelegateOptionalExtensionBridge: async () => ({ delegated: false, accepted: false }),
    });
    const blockedItem = makeImageItem("blk-1", "https://obscure-cdn.example.org/secret.jpg", {
      browser_fetch: "blocked",
    });
    const blockedMedia = {
      platform: "generic",
      content_id: "blk-media",
      title: "Blocked",
      default_item_id: "blk-1",
      items: [blockedItem],
    };
    const snap = snapHelpers.snapshotFromMedia(blockedMedia, blockedItem, null, 2001);
    const target = snapHelpers.snapshotTarget(snap, blockedItem);
    const out = await extDel.tryDelegateProactiveExtensionDirect({
      id: 1,
      controller: new AbortController(),
      snapshot: snap,
      item: blockedItem,
      target,
      selected: undefined,
      refresh: false,
      options: { preferExtensionDirect: true, extensionOnly: true },
    });
    assert.deepEqual(out, { handled: true, accepted: false });
    assert.equal(downloads.length, 0, "placeholder task must be removed");
    assert.equal(toasts.length, 0, "extensionOnly must not spam per-item blocked toasts");
    assert.equal(requireExt, 0, "extensionOnly must not spam per-item extension modals");
  }
});

test("BatchParsePage handleRetryFailedItems clears brokenCovers symmetrically for failed/timeout items while preserving untouched success items", async () => {
  const { computed } = await import("vue");

  const itemsRef = ref([
    {
      id: "batch-1",
      index: 1,
      url: "https://www.douyin.com/video/1111111111111111111",
      platform: "douyin",
      platformLabel: "抖音",
      dedupeKey: "douyin:item:1111111111111111111",
      isGeneric: false,
      warnings: [],
      status: "success",
      stageText: "",
      cooldownSeconds: 0,
      elapsedMs: 100,
      cacheHit: false,
      media: { platform: "douyin", content_id: "111", items: [] },
      analysis: {
        title: "Success Kept",
        author: "A",
        coverUrl: "https://cdn.example.com/cover1.jpg",
        primaryKind: "video",
        hasVideo: true,
        hasImage: false,
        itemCount: 1,
        videoCount: 1,
        imageCount: 0,
        livePhotoCount: 0,
        audioCount: 0,
        subtitleCount: 0,
        durationSec: 10,
        qualityLabel: "1080p",
        deliveryMode: "direct_web",
        canDirectWebDownload: true,
        canExtensionDownload: false,
        requiresExtension: false,
        primaryItem: null,
        primarySelection: null,
        exportResources: [],
        primaryDirectUrl: "",
      },
      errorMessage: "",
      errorCode: "",
      extensionAction: "",
    },
    {
      id: "batch-2",
      index: 2,
      url: "https://www.douyin.com/video/2222222222222222222",
      platform: "douyin",
      platformLabel: "抖音",
      dedupeKey: "douyin:item:2222222222222222222",
      isGeneric: false,
      warnings: [],
      status: "success",
      stageText: "",
      cooldownSeconds: 0,
      elapsedMs: 100,
      cacheHit: false,
      media: { platform: "douyin", content_id: "222", items: [] },
      analysis: {
        title: "Will Fail",
        author: "B",
        coverUrl: "https://cdn.example.com/cover2.jpg",
        primaryKind: "video",
        hasVideo: true,
        hasImage: false,
        itemCount: 1,
        videoCount: 1,
        imageCount: 0,
        livePhotoCount: 0,
        audioCount: 0,
        subtitleCount: 0,
        durationSec: 10,
        qualityLabel: "1080p",
        deliveryMode: "direct_web",
        canDirectWebDownload: true,
        canExtensionDownload: false,
        requiresExtension: false,
        primaryItem: null,
        primarySelection: null,
        exportResources: [],
        primaryDirectUrl: "",
      },
      errorMessage: "",
      errorCode: "",
      extensionAction: "",
    },
    {
      id: "batch-3",
      index: 3,
      url: "https://www.douyin.com/video/3333333333333333333",
      platform: "douyin",
      platformLabel: "抖音",
      dedupeKey: "douyin:item:3333333333333333333",
      isGeneric: false,
      warnings: [],
      status: "success",
      stageText: "",
      cooldownSeconds: 0,
      elapsedMs: 100,
      cacheHit: false,
      media: { platform: "douyin", content_id: "333", items: [] },
      analysis: {
        title: "Will Timeout",
        author: "C",
        coverUrl: "https://cdn.example.com/cover3.jpg",
        primaryKind: "video",
        hasVideo: true,
        hasImage: false,
        itemCount: 1,
        videoCount: 1,
        imageCount: 0,
        livePhotoCount: 0,
        audioCount: 0,
        subtitleCount: 0,
        durationSec: 10,
        qualityLabel: "1080p",
        deliveryMode: "direct_web",
        canDirectWebDownload: true,
        canExtensionDownload: false,
        requiresExtension: false,
        primaryItem: null,
        primarySelection: null,
        exportResources: [],
        primaryDirectUrl: "",
      },
      errorMessage: "",
      errorCode: "",
      extensionAction: "",
    },
  ]);

  let retryFailedCalls = 0;
  const retriedItemIds = [];
  const mockUseBatchParser = () => ({
    rawInput: ref(""),
    preview: computed(() => ({
      items: [],
      overflowItems: [],
      duplicateCount: 0,
      healedWrapCount: 0,
      ignoredLineCount: 0,
      maxUrls: 8,
    })),
    items: itemsRef,
    filteredItems: computed(() => itemsRef.value),
    activeFilter: ref("all"),
    stats: computed(() => computeBatchStats(itemsRef.value)),
    isRunning: ref(false),
    wasStopped: ref(false),
    hasResults: computed(() => itemsRef.value.length > 0),
    hasSkipped: computed(() => itemsRef.value.some((it) => it.status === "skipped")),
    failedOrTimeoutCount: computed(
      () => itemsRef.value.filter((it) => it.status === "failed" || it.status === "timeout").length,
    ),
    completedCount: computed(
      () => itemsRef.value.filter((it) => it.status === "success" || it.status === "failed" || it.status === "timeout").length,
    ),
    totalExportableResources: computed(() => 0),
    buildExportText: () => "",
    recomputeAnalysisForItems: () => {},
    startBatch: () => ({ items: [], overflowItems: [] }),
    stopBatch: () => {},
    resumeBatch: () => {},
    retryItem: (id) => {
      retriedItemIds.push(id);
    },
    retryFailedItems: () => {
      retryFailedCalls++;
    },
    clearAll: () => {
      itemsRef.value = [];
    },
  });

  const BatchParsePage = await loadSfc(
    new URL("../src/components/BatchParsePage.vue", import.meta.url),
    {
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
        "../composables/useBatchParser": { useBatchParser: mockUseBatchParser },
      },
    },
  );

  const renderFn = BatchParsePage.setup(
    {
      locale: "zh-CN",
      isReady: true,
      isMobile: false,
      initialBatchInput: "",
      extensionState: {
        connected: false,
        version: "",
        extensionId: "",
        capabilities: [],
        useSaveFilePicker: false,
      },
      latestExtensionVersion: "",
    },
    { emit: () => {}, slots: {}, attrs: {}, expose: () => {} },
  );

  const collectVNodes = (node, predicate, out = []) => {
    if (!node) return out;
    if (Array.isArray(node)) {
      for (const child of node) collectVNodes(child, predicate, out);
      return out;
    }
    if (typeof node === "object") {
      if (predicate(node)) out.push(node);
      if (node.children) collectVNodes(node.children, predicate, out);
    }
    return out;
  };

  const renderCache = [];
  const renderTree = () => renderFn({}, renderCache);

  // 1. All 3 items initially render their cover <img>; trigger @error on all 3 to populate brokenCovers
  const tree1 = renderTree();
  const imgs1 = collectVNodes(tree1, (n) => n.type === "img");
  assert.equal(imgs1.length, 3);
  for (const img of imgs1) {
    img.props.onError();
  }
  assert.equal(
    collectVNodes(renderTree(), (n) => n.type === "img").length,
    0,
    "all 3 covers should be hidden once marked broken",
  );

  // 2. Mark item #2 failed and item #3 timeout, then click "重试失败项" button
  itemsRef.value[1].status = "failed";
  itemsRef.value[1].errorMessage = "Upstream 502";
  itemsRef.value[2].status = "timeout";
  itemsRef.value[2].errorMessage = "Timed out";

  const treeFailed = renderTree();
  const retryFailedBtns = collectVNodes(
    treeFailed,
    (n) => n.type === "button" && n.props && "data-batch-retry-failed-btn" in n.props,
  );
  assert.equal(retryFailedBtns.length, 1, "Retry Failed button must render");
  retryFailedBtns[0].props.onClick();
  assert.equal(retryFailedCalls, 1, "handleRetryFailedItems must invoke retryFailedItems");

  // 3. Simulate retry succeeding for items #2 & #3 -> their covers MUST render again,
  //    while untouched item #1's broken cover MUST stay hidden!
  itemsRef.value[1].status = "success";
  itemsRef.value[2].status = "success";
  const imgsAfterRetryFailed = collectVNodes(renderTree(), (n) => n.type === "img");
  assert.deepEqual(
    imgsAfterRetryFailed.map((n) => n.props.src),
    ["https://cdn.example.com/cover2.jpg", "https://cdn.example.com/cover3.jpg"],
    "Retry Failed must clear brokenCovers for failed & timeout items while preserving untouched success item",
  );

  // 4. Verify symmetry with single-item retry button (handleRetryItem)
  imgsAfterRetryFailed[0].props.onError(); // mark batch-2 cover broken again
  assert.deepEqual(
    collectVNodes(renderTree(), (n) => n.type === "img").map((n) => n.props.src),
    ["https://cdn.example.com/cover3.jpg"],
  );
  itemsRef.value[1].status = "failed";
  const singleRetryBtns = collectVNodes(
    renderTree(),
    (n) => n.type === "button" && n.props && "data-batch-item-retry" in n.props,
  );
  assert.equal(singleRetryBtns.length, 1);
  singleRetryBtns[0].props.onClick();
  assert.deepEqual(retriedItemIds, ["batch-2"]);
  itemsRef.value[1].status = "success";
  assert.deepEqual(
    collectVNodes(renderTree(), (n) => n.type === "img").map((n) => n.props.src),
    ["https://cdn.example.com/cover2.jpg", "https://cdn.example.com/cover3.jpg"],
  );
});

test("analyzeBatchMedia handles Instagram HD split MP4+AAC, genuinely silent GIFs, unavailable primary sources, and mixed image+live_photo albums accurately", () => {
  // 1. Instagram HD split MP4+AAC: never falls back to audio-only .m4a!
  const igSplitMedia = {
    platform: "instagram",
    content_id: "ig-split-1",
    title: "IG HD Split Reel",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: null,
        default_unavailable_reason: "processing_required",
        variants: [
          {
            id: "v-1080",
            label: "1080p",
            metadata: {
              width: 1080,
              height: 1920,
              extension: "mp4",
              mime_type: "video/mp4",
              video_codec: "avc1",
              has_audio: false,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "sv",
                  url: "https://scontent.cdninstagram.com/v/video1080.mp4",
                  access: "direct",
                },
              ],
            },
          },
          {
            id: "a-aac",
            label: "Audio",
            metadata: {
              extension: "m4a",
              mime_type: "audio/mp4",
              audio_codec: "mp4a.40.2",
              has_audio: true,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "sa",
                  url: "https://scontent.cdninstagram.com/v/audio.m4a",
                  access: "direct",
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const igWithExt = analyzeBatchMedia(igSplitMedia, {
    extensionConnected: true,
    extensionVersion: "0.1.12",
    extensionCapabilities: ["direct_download", "dash_mux", "hls_download", "youtube_mux"],
  });
  assert.equal(igWithExt.primarySelection?.variant_id, "v-1080");
  assert.equal(igWithExt.deliveryMode, "extension_ready");
  assert.equal(igWithExt.requiresExtension, false);
  assert.equal(igWithExt.canExtensionDownload, true);
  assert.deepEqual(
    igWithExt.exportResources,
    [],
    "Instagram HD split silent video track must never leak into exportResources when connected",
  );
  assert.equal(igWithExt.primaryDirectUrl, "");

  const igWithoutExt = analyzeBatchMedia(igSplitMedia, {
    extensionConnected: false,
  });
  assert.equal(
    igWithoutExt.primarySelection?.variant_id,
    "v-1080",
    "disconnected video with only split-mux video + audio must stay on video variant (never silently select audio-only .m4a)",
  );
  assert.equal(igWithoutExt.deliveryMode, "extension_required");
  assert.equal(igWithoutExt.requiresExtension, true);
  assert.deepEqual(
    igWithoutExt.exportResources,
    [],
    "Instagram HD split silent video track must never leak into exportResources when disconnected",
  );
  assert.equal(igWithoutExt.primaryDirectUrl, "");

  // 2. Genuinely silent MP4 GIF/clip (has_audio: false, NO audio track) is direct-web downloadable
  const silentGifMedia = {
    platform: "x",
    content_id: "x-gif-1",
    title: "Silent Tweet GIF",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: {
          variant_id: "v-gif",
          source_id: "s1",
          url: "https://video.twimg.com/tweet_video/abc.mp4",
        },
        variants: [
          {
            id: "v-gif",
            label: "MP4",
            metadata: {
              width: 640,
              height: 360,
              extension: "mp4",
              mime_type: "video/mp4",
              has_audio: false,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s1",
                  url: "https://video.twimg.com/tweet_video/abc.mp4",
                  access: "direct",
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const silentNoExt = analyzeBatchMedia(silentGifMedia, { extensionConnected: false });
  assert.equal(silentNoExt.deliveryMode, "direct_web");
  assert.equal(silentNoExt.canDirectWebDownload, true);
  assert.equal(silentNoExt.requiresExtension, false);
  assert.equal(
    silentNoExt.primaryDirectUrl,
    "https://video.twimg.com/tweet_video/abc.mp4",
    "genuinely silent MP4 GIF without paired audio must keep direct URL export",
  );
  assert.equal(silentNoExt.exportResources.length, 1);

  // 3. Unavailable sources[0] falls back to available sources[1]
  const multiSourceMedia = {
    platform: "douyin",
    content_id: "dy-src-2",
    title: "Fallback Source Video",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: {
          variant_id: "v1080",
          source_id: "s-ok",
          url: "https://v26-web.douyinvod.com/ok.mp4",
        },
        variants: [
          {
            id: "v1080",
            label: "1080p",
            metadata: { width: 1080, height: 1920, extension: "mp4", has_audio: true },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-dead",
                  url: "https://dead.example.invalid/bad.mp4",
                  access: "direct",
                  availability: "unavailable",
                },
                {
                  id: "s-ok",
                  url: "https://v26-web.douyinvod.com/ok.mp4",
                  access: "direct",
                  availability: "available",
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const srcAnalysis = analyzeBatchMedia(multiSourceMedia, {
    extensionConnected: true,
    extensionVersion: "0.1.12",
    extensionCapabilities: ["direct_download"],
  });
  assert.equal(srcAnalysis.primarySelection?.source_id, "s-ok");
  assert.equal(srcAnalysis.canExtensionDownload, true);

  // 4. Mixed image + live_photo album classifies as primaryKind="album" with accurate counts
  const mixedAlbum = {
    platform: "xiaohongshu",
    content_id: "xhs-mix-kind",
    title: "Mixed Album",
    default_item_id: "i1",
    items: [
      {
        id: "i1",
        type: "image",
        state: "ready",
        default: { variant_id: "v1", source_id: "s1", url: "https://sns-webpic-qc.xhscdn.com/1.jpg" },
        variants: [{ id: "v1", delivery: { kind: "file", sources: [{ id: "s1", url: "https://sns-webpic-qc.xhscdn.com/1.jpg", access: "direct" }] } }],
      },
      {
        id: "lp1",
        type: "live_photo",
        state: "ready",
        default: null,
        default_unavailable_reason: "processing_required",
        variants: [
          {
            id: "pair-1",
            delivery: {
              kind: "pair",
              resources: [
                { id: "ri", role: "image", delivery: { kind: "file", sources: [{ id: "si", url: "https://sns-webpic-qc.xhscdn.com/lp.jpg", access: "direct" }] } },
                { id: "rm", role: "motion", delivery: { kind: "file", sources: [{ id: "sm", url: "https://sns-video-bd.xhscdn.com/lp.mp4", access: "direct" }] } },
              ],
            },
          },
        ],
      },
    ],
  };
  const mixedAnalysis = analyzeBatchMedia(mixedAlbum, { extensionConnected: false });
  assert.equal(mixedAnalysis.primaryKind, "album");
  assert.equal(mixedAnalysis.imageCount, 1);
  assert.equal(mixedAnalysis.livePhotoCount, 1);
});

test("healHardWrappedText preserves paragraph breaks across blank lines while still healing consecutive wrapped lines", () => {
  const separated = healHardWrappedText(
    "https://www.xiaohongshu.com/discovery/item/\n\n69fc73730000000001a0367a",
  );
  assert.equal(separated.healedWrapCount, 0);
  assert.equal(separated.lines.length, 2);

  const consecutive = healHardWrappedText(
    "https://www.xiaohongshu.com/discovery/item/\n69fc73730000000001a0367a?xsec_token=AB123=",
  );
  assert.equal(consecutive.healedWrapCount, 1);
  assert.deepEqual(consecutive.lines, [
    "https://www.xiaohongshu.com/discovery/item/69fc73730000000001a0367a?xsec_token=AB123=",
  ]);
});

test("downloadExternalMedia deduplicates concurrent double-clicks on same media, supports multi-variant live_photo, and real useMediaDownload enforces extension-only split-mux & Pinterest album handoff", async () => {
  const { createSnapshotHelpers } = await import("../src/composables/download/helpers.ts");
  const { createPublicDownloadActions } = await import("../src/composables/download/archive.ts");

  const apiOrigin = "https://snap.dokitool.com";
  const apiContext = { apiOrigin };

  // Part A: Double-click deduplication + multi-variant live_photo without default
  {
    let archiveStarts = 0;
    let releaseArchive;
    const archivedChoices = [];
    const videoStore = { resultData: null, resultVersion: 1, downloads: [] };
    const snapHelpers = createSnapshotHelpers({
      videoStore,
      apiContext,
      resolveItem: async () => {
        throw new Error("unexpected");
      },
      selectionFor: () => null,
      getLocale: () => "zh-CN",
    });
    const actions = createPublicDownloadActions({
      videoStore,
      showToast: () => {},
      getLocale: () => "zh-CN",
      selection: { selectionFor: () => null },
      apiContext,
      snapshotItem: snapHelpers.snapshotItem,
      snapshotFromMedia: snapHelpers.snapshotFromMedia,
      snapshotTarget: snapHelpers.snapshotTarget,
      isExtensionConnected: async () => false,
      enqueueItem: async () => true,
      archiveItems: async (snaps) => {
        archiveStarts++;
        archivedChoices.push(snaps.map((s) => s.choice));
        await new Promise((resolve) => {
          releaseArchive = resolve;
        });
      },
    });
    const multiPairAlbum = {
      platform: "douyin",
      content_id: "dy-mp-1",
      title: "Multi-Variant Live Album",
      default_item_id: "img-1",
      items: [
        {
          id: "img-1",
          type: "image",
          state: "ready",
          default: { variant_id: "v1", source_id: "s1", url: "https://p3-sign.douyinpic.com/1.jpg" },
          variants: [{ id: "v1", delivery: { kind: "file", sources: [{ id: "s1", url: "https://p3-sign.douyinpic.com/1.jpg", access: "direct" }] } }],
        },
        {
          id: "lp-multi",
          type: "live_photo",
          state: "ready",
          default: null,
          default_unavailable_reason: "processing_required",
          variants: [
            {
              id: "pair-hd",
              label: "HD",
              delivery: {
                kind: "pair",
                resources: [
                  { id: "r1", role: "image", delivery: { kind: "file", sources: [{ id: "si1", url: "https://p3-sign.douyinpic.com/lp1.jpg", access: "direct" }] } },
                  { id: "r2", role: "motion", delivery: { kind: "file", sources: [{ id: "sm1", url: "https://v26-web.douyinvod.com/lp1.mp4", access: "direct" }] } },
                ],
              },
            },
            {
              id: "pair-sd",
              label: "SD",
              delivery: {
                kind: "pair",
                resources: [
                  { id: "r3", role: "image", delivery: { kind: "file", sources: [{ id: "si2", url: "https://p3-sign.douyinpic.com/lp2.jpg", access: "direct" }] } },
                  { id: "r4", role: "motion", delivery: { kind: "file", sources: [{ id: "sm2", url: "https://v26-web.douyinvod.com/lp2.mp4", access: "direct" }] } },
                ],
              },
            },
          ],
        },
      ],
    };
    const p1 = actions.downloadExternalMedia(multiPairAlbum, { preferExtensionDirect: false });
    const p2 = actions.downloadExternalMedia(multiPairAlbum, { preferExtensionDirect: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(archiveStarts, 1, "concurrent double-click on same album must deduplicate via stable per-media version");
    assert.deepEqual(archivedChoices[0], [
      { variant_id: "v1", source_id: "s1" },
      { variant_id: "pair-hd" },
    ]);
    releaseArchive();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, true);
    assert.equal(r2, false);
  }

  // Part B: Real useMediaDownload integration (real enqueueItem + extensionDirectDelegation + extensionBridgeRunner)
  {
    const extBridge = await loadSfcModule(
      new URL("../src/services/extensionBridge.ts", import.meta.url),
    );
    const { invalidateExtensionPingCache } = extBridge;
    const { useVideoSelection } = await loadSfcModule(
      new URL("../src/composables/useVideoSelection.ts", import.meta.url),
      { modules: { "../services/apiConfig": { apiConfig: { baseUrl: apiOrigin } } } },
    );
    const { useMediaDownload } = await loadSfcModule(
      new URL("../src/composables/useMediaDownload.ts", import.meta.url),
      {
        modules: {
          "../services/apiConfig": { apiConfig: { baseUrl: apiOrigin } },
          "../services/extensionBridge": extBridge,
        },
      },
    );

    const makeStore = () => {
      let nextId = 1;
      const downloads = [];
      return {
        resultData: null,
        resultVersion: 1,
        downloads,
        addDownload(entry) {
          const id = nextId++;
          downloads.push({ id, ...entry });
          return id;
        },
        updateDownload(id, patch) {
          const idx = downloads.findIndex((d) => d.id === id);
          if (idx >= 0) Object.assign(downloads[idx], patch);
        },
        removeDownload(id) {
          const idx = downloads.findIndex((d) => d.id === id);
          if (idx >= 0) downloads.splice(idx, 1);
        },
      };
    };

    const prevChrome = globalThis.chrome;
    try {
      // B1. Real Pinterest 2-image album with connected extension -> dispatches 2 direct_download payloads via bridge
      invalidateExtensionPingCache();
      let taskSeq = 0;
      const enqueuedPayloads = [];
      let extCaps = ["direct_download", "dash_mux", "hls_download", "youtube_mux"];
      globalThis.chrome = {
        runtime: {
          lastError: null,
          sendMessage(_extId, message, cb) {
            if (message.type === "WEB_EXT_PING") {
              cb({
                ok: true,
                data: {
                  version: "0.1.12",
                  extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
                  capabilities: extCaps,
                },
              });
              return;
            }
            if (message.type === "WEB_EXT_ENQUEUE_MEDIA") {
              enqueuedPayloads.push(message.payload);
              cb({ ok: true, data: { taskId: `ext-batch-${++taskSeq}` } });
              return;
            }
            if (message.type === "WEB_EXT_GET_TASK_STATUS") {
              cb({
                ok: true,
                data: {
                  taskId: message.taskId,
                  status: "completed",
                  phase: "completed",
                  filename: "DokiTool/saved.jpg",
                  progress: 100,
                },
              });
              return;
            }
            cb({ ok: true, data: {} });
          },
        },
      };

      const store = makeStore();
      const selection = useVideoSelection({ videoStore: store });
      const toasts = [];
      const dl = useMediaDownload({
        videoStore: store,
        showToast: (msg, type) => toasts.push({ msg, type }),
        selection,
        locale: ref("zh-CN"),
        resolveItem: async () => {
          throw new Error("unexpected resolve");
        },
      });

      const pinAlbum = {
        platform: "pinterest",
        content_id: "pin-real-1",
        title: "Pin Real Album",
        default_item_id: "p1",
        items: [
          {
            id: "p1",
            type: "image",
            state: "ready",
            default: { variant_id: "vp1", source_id: "sp1", url: "https://i.pinimg.com/originals/11/11/a.jpg" },
            variants: [{ id: "vp1", metadata: { extension: "jpg" }, delivery: { kind: "file", sources: [{ id: "sp1", url: "https://i.pinimg.com/originals/11/11/a.jpg", access: "direct" }] } }],
          },
          {
            id: "p2",
            type: "image",
            state: "ready",
            default: { variant_id: "vp2", source_id: "sp2", url: "https://i.pinimg.com/originals/22/22/b.jpg" },
            variants: [{ id: "vp2", metadata: { extension: "jpg" }, delivery: { kind: "file", sources: [{ id: "sp2", url: "https://i.pinimg.com/originals/22/22/b.jpg", access: "direct" }] } }],
          },
        ],
      };
      const pinOk = await dl.downloadExternalMedia(pinAlbum, {
        preferExtensionDirect: true,
      });
      assert.equal(pinOk, true);
      assert.equal(enqueuedPayloads.length, 2);
      assert.deepEqual(
        enqueuedPayloads.map((p) => p.kind),
        ["direct_download", "direct_download"],
      );
      assert.deepEqual(
        enqueuedPayloads.map((p) => p.routes[0]),
        [
          "https://i.pinimg.com/originals/11/11/a.jpg",
          "https://i.pinimg.com/originals/22/22/b.jpg",
        ],
      );

      // B2. Instagram HD split MP4+AAC with extension having dash_mux -> dispatches dash_mux!
      const igSplitMedia = {
        platform: "instagram",
        content_id: "ig-real-1",
        title: "IG Real Split",
        default_item_id: "v1",
        items: [
          {
            id: "v1",
            type: "video",
            state: "ready",
            default: null,
            default_unavailable_reason: "processing_required",
            variants: [
              {
                id: "v-1080",
                label: "1080p",
                metadata: { width: 1080, height: 1920, extension: "mp4", mime_type: "video/mp4", video_codec: "avc1", has_audio: false },
                delivery: { kind: "file", sources: [{ id: "sv", url: "https://scontent.cdninstagram.com/v/video1080.mp4", access: "direct" }] },
              },
              {
                id: "a-aac",
                label: "Audio",
                metadata: { extension: "m4a", mime_type: "audio/mp4", audio_codec: "mp4a.40.2", has_audio: true },
                delivery: { kind: "file", sources: [{ id: "sa", url: "https://scontent.cdninstagram.com/v/audio.m4a", access: "direct" }] },
              },
            ],
          },
        ],
      };
      const igMuxOk = await dl.downloadExternalMedia(igSplitMedia, {
        selection: { variant_id: "v-1080", source_id: "sv" },
        preferExtensionDirect: true,
        extensionOnly: true,
      });
      assert.equal(igMuxOk, true);
      assert.equal(enqueuedPayloads[2]?.kind, "dash_mux");

      // B3. Older extension WITHOUT dash_mux under extensionOnly: true -> MUST NOT downgrade split video to muted direct_download!
      invalidateExtensionPingCache();
      extCaps = ["direct_download"];
      const igSplitNoMux = { ...igSplitMedia, content_id: "ig-real-2" };
      const beforePayloadCount = enqueuedPayloads.length;
      const beforeDownloadCount = store.downloads.length;
      const igRejected = await dl.downloadExternalMedia(igSplitNoMux, {
        selection: { variant_id: "v-1080", source_id: "sv" },
        preferExtensionDirect: true,
        extensionOnly: true,
      });
      assert.equal(igRejected, false, "split-mux video must never downgrade to muted direct_download when extension lacks dash_mux");
      assert.equal(enqueuedPayloads.length, beforePayloadCount, "must send 0 direct_download payloads for unmuxable split video");
      assert.equal(store.downloads.length, beforeDownloadCount, "placeholder task must be cleaned up");
    } finally {
      invalidateExtensionPingCache();
      globalThis.chrome = prevChrome;
    }
  }
});

test("P1-187-1: collectExportResources never leaks split video-only tracks across YouTube, Instagram, and attachment-paired streams", () => {
  // 1. YouTube with 4K60 split + 720p complete + 360p default complete:
  //    extension selects 4K60 for lossless mux, but exportResources falls back to highest self-contained complete stream (720p).
  const ytMulti = {
    platform: "youtube",
    content_id: "yt-p1-1",
    title: "YouTube 4K60 Plus 720p",
    default_item_id: "v1",
    extra: { youtube_helper: { status: "ready", provider: "extension" } },
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: {
          variant_id: "v-360",
          source_id: "s-360",
          url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18",
        },
        variants: [
          {
            id: "v-360",
            label: "360p",
            metadata: { width: 640, height: 360, has_audio: true, extension: "mp4" },
            delivery: {
              kind: "file",
              sources: [{ id: "s-360", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18" }],
            },
          },
          {
            id: "v-720",
            label: "720p",
            metadata: { width: 1280, height: 720, has_audio: true, extension: "mp4" },
            delivery: {
              kind: "file",
              sources: [{ id: "s-720", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=22" }],
            },
          },
          {
            id: "v-2160",
            label: "4K60",
            metadata: { width: 3840, height: 2160, fps: 60, has_audio: false, video_codec: "avc1", extension: "mp4" },
            delivery: {
              kind: "file",
              sources: [{ id: "s-2160", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=313" }],
            },
          },
          {
            id: "a-140",
            label: "Audio",
            metadata: { has_audio: true, audio_codec: "mp4a", mime_type: "audio/mp4", extension: "m4a" },
            delivery: {
              kind: "file",
              sources: [{ id: "s-a140", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=140" }],
            },
          },
        ],
      },
    ],
  };
  const ytMultiAnalysis = analyzeBatchMedia(ytMulti, {
    extensionConnected: true,
    extensionVersion: "0.1.12",
    extensionCapabilities: ["direct_download", "dash_mux", "hls_download", "youtube_mux"],
  });
  assert.equal(ytMultiAnalysis.primarySelection?.variant_id, "v-2160");
  assert.equal(ytMultiAnalysis.qualityLabel, "4K60");
  assert.equal(
    ytMultiAnalysis.primaryDirectUrl,
    "https://rr1---sn.googlevideo.com/videoplayback?itag=22",
    "export must pick highest self-contained complete stream (720p) rather than muted 4K60",
  );
  assert.equal(ytMultiAnalysis.exportResources[0]?.qualityLabel, "720p");

  // 2. YouTube with ONLY split video + standalone audio (no progressive fallback)
  const ytSplitOnly = {
    ...ytMulti,
    content_id: "yt-p1-2",
    items: [
      {
        ...ytMulti.items[0],
        default: null,
        variants: ytMulti.items[0].variants.filter((v) => v.id === "v-2160" || v.id === "a-140"),
      },
    ],
  };
  const ytSplitOnlyAnalysis = analyzeBatchMedia(ytSplitOnly, {
    extensionConnected: true,
    extensionVersion: "0.1.12",
    extensionCapabilities: ["direct_download", "dash_mux", "hls_download", "youtube_mux"],
  });
  assert.deepEqual(ytSplitOnlyAnalysis.exportResources, []);
  assert.equal(ytSplitOnlyAnalysis.primaryDirectUrl, "");

  // 3. Instagram HD split video where `default` ALSO points to the muted 1080p stream + audio in attachments
  const igAttachmentSplit = {
    platform: "instagram",
    content_id: "ig-p1-att",
    title: "IG Attachment Split",
    default_item_id: "v1",
    attachments: [
      {
        id: "mux-audio-v1",
        role: "audio",
        title: "Audio Track",
        resource: {
          id: "res-a1",
          role: "audio",
          metadata: { extension: "m4a", mime_type: "audio/mp4", audio_codec: "mp4a.40.2", has_audio: true },
          delivery: {
            kind: "file",
            sources: [{ id: "sa", url: "https://scontent.cdninstagram.com/v/audio.m4a", access: "direct" }],
          },
        },
      },
    ],
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: {
          variant_id: "v-1080",
          source_id: "sv",
          url: "https://scontent.cdninstagram.com/v/silent-1080p.mp4",
        },
        variants: [
          {
            id: "v-1080",
            label: "1080p",
            metadata: { width: 1080, height: 1920, extension: "mp4", mime_type: "video/mp4", video_codec: "avc1", has_audio: false },
            delivery: {
              kind: "file",
              sources: [{ id: "sv", url: "https://scontent.cdninstagram.com/v/silent-1080p.mp4", access: "direct" }],
            },
          },
        ],
      },
    ],
  };
  const igAttDisconnected = analyzeBatchMedia(igAttachmentSplit, { extensionConnected: false });
  assert.deepEqual(igAttDisconnected.exportResources, []);
  assert.equal(igAttDisconnected.primaryDirectUrl, "");
  assert.equal(igAttDisconnected.deliveryMode, "extension_required");
});

test("P2-187-1: pausing batch then retrying single/failed items preserves paused state while skipped items remain", async () => {
  const locale = ref("zh-CN");
  let resolveItem4 = null;
  let item3Attempts = 0;

  const batch = useBatchParser({
    locale,
    pacer: createRateLimitPacer({
      now: () => 0,
      sleep: async () => {},
      pools: {
        parse: { capacity: 10, refillIntervalMs: 100, minGapMs: 0 },
        slow_parse: { capacity: 10, refillIntervalMs: 100, minGapMs: 0 },
        generic_slow: { capacity: 10, refillIntervalMs: 100, minGapMs: 0 },
        youtube_ejs: { capacity: 10, refillIntervalMs: 100, minGapMs: 0 },
        tiktok_finalize: { capacity: 10, refillIntervalMs: 100, minGapMs: 0 },
      },
    }),
    fetchParse: async (url, signal) => {
      if (url.includes("/3")) {
        item3Attempts++;
        if (item3Attempts === 1) {
          const err = new Error("temporary fail");
          err.code = "UPSTREAM_ERROR";
          throw err;
        }
      }
      if (url.includes("/4") && !resolveItem4) {
        await new Promise((resolve, reject) => {
          resolveItem4 = resolve;
          signal.addEventListener("abort", () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        });
      }
      const id = url.slice(-1);
      return {
        payload: makeVideoEnvelope(`v-${id}`, "douyin", `https://cdn.example.com/${id}.mp4`),
        cacheHit: true,
      };
    },
  });

  batch.startBatch([
    "https://v.douyin.com/1",
    "https://v.douyin.com/2",
    "https://v.douyin.com/3",
    "https://v.douyin.com/4",
    "https://v.douyin.com/5",
  ].join("\n"));

  // Wait until item #4 is in-flight
  for (let i = 0; i < 60 && !resolveItem4; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(resolveItem4, "item 4 should be in-flight");
  batch.stopBatch();

  assert.equal(batch.wasStopped.value, true);
  assert.equal(batch.hasSkipped.value, true);
  assert.deepEqual(
    batch.items.value.map((it) => it.status),
    ["success", "success", "failed", "skipped", "skipped"],
  );

  // Retry failed item #3 while items #4 and #5 are still skipped
  batch.retryItem(batch.items.value[2].id);
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(
    batch.items.value.map((it) => it.status),
    ["success", "success", "success", "skipped", "skipped"],
  );
  assert.equal(batch.hasSkipped.value, true);
  assert.equal(
    batch.wasStopped.value,
    true,
    "single-item retry finishing with remaining skipped items must preserve paused state",
  );

  // Also test retryItem on one skipped item (still leaving 1 skipped) vs final skipped item
  batch.retryItem(batch.items.value[3].id);
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.hasSkipped.value, true);
  assert.equal(batch.wasStopped.value, true);

  batch.retryItem(batch.items.value[4].id);
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.hasSkipped.value, false);
  assert.equal(
    batch.wasStopped.value,
    false,
    "once the final skipped item finishes, wasStopped must clear so banner shows completed",
  );

  // Also verify retryFailedItems preserves paused state while skipped items remain
  batch.items.value[1].status = "failed";
  batch.items.value[4].status = "skipped";
  batch.wasStopped.value = true;
  batch.retryFailedItems();
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.items.value[1].status, "success");
  assert.equal(batch.hasSkipped.value, true);
  assert.equal(batch.wasStopped.value, true, "retryFailedItems must preserve paused state when skipped items remain");

  batch.resumeBatch();
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.hasSkipped.value, false);
  assert.equal(batch.wasStopped.value, false);
});

test("P2-187-2: size_limit_exceeded non-whitelisted album gives accurate guidance when extension is connected and enforces 500 MiB cap when disconnected", async () => {
  const { useMediaDownload } = await import("../src/composables/useMediaDownload.ts");
  const { useVideoSelection } = await import("../src/composables/useVideoSelection.ts");
  const { invalidateExtensionPingCache } = await import("../src/services/extensionBridge.ts");

  const makeStore = () => {
    const state = {
      resultData: null,
      resultVersion: 1,
      downloads: [],
      nextId: 1,
      addDownload(entry) {
        const id = state.nextId++;
        const task = { id, ...entry };
        state.downloads.push(task);
        return id;
      },
      updateDownload(id, patch) {
        const idx = state.downloads.findIndex((t) => t.id === id);
        if (idx >= 0) Object.assign(state.downloads[idx], patch);
      },
      removeDownload(id) {
        const idx = state.downloads.findIndex((t) => t.id === id);
        if (idx >= 0) state.downloads.splice(idx, 1);
      },
    };
    return state;
  };

  const oversizedNonWhitelistedAlbum = {
    platform: "generic",
    content_id: "big-album-1",
    title: "Oversized Generic Album",
    default_item_id: "i1",
    items: [1, 2].map((idx) => ({
      id: `i${idx}`,
      type: "image",
      state: "ready",
      default: {
        variant_id: `v${idx}`,
        source_id: `s${idx}`,
        url: `https://images.example-unlisted.test/photo-${idx}.jpg`,
      },
      variants: [
        {
          id: `v${idx}`,
          metadata: { extension: "jpg" },
          delivery: {
            kind: "file",
            sources: [
              {
                id: `s${idx}`,
                url: `https://images.example-unlisted.test/photo-${idx}.jpg`,
                access: "direct",
                size_bytes: 300 * 1024 * 1024, // 600 MiB total > 500 MiB cap
              },
            ],
          },
        },
      ],
    })),
  };

  // 1. Extension connected: no items eligible for extension handoff -> returns false with honest connected-extension toast (not telling user to install/use extension)
  const prevChrome = globalThis.chrome;
  try {
    invalidateExtensionPingCache();
    globalThis.chrome = {
      runtime: {
        lastError: null,
        sendMessage(_id, msg, cb) {
          if (msg.type === "WEB_EXT_PING") {
            cb({
              ok: true,
              data: { version: "0.1.12", capabilities: ["direct_download", "dash_mux", "hls_download", "youtube_mux"] },
            });
            return;
          }
          cb({ ok: true, data: {} });
        },
      },
    };
    const store = makeStore();
    const toasts = [];
    const dl = useMediaDownload({
      videoStore: store,
      showToast: (msg, type) => toasts.push({ msg, type }),
      selection: useVideoSelection({ videoStore: store }),
      locale: ref("zh-CN"),
      resolveItem: async () => {
        throw new Error("unexpected resolve");
      },
    });
    const ok = await dl.downloadExternalMedia(oversizedNonWhitelistedAlbum, {
      preferExtensionDirect: true,
    });
    assert.equal(ok, false);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].type, "warning");
    assert.match(toasts[0].msg, /500\s*MB/);
    assert.match(toasts[0].msg, /完整详情/);
    assert.doesNotMatch(
      toasts[0].msg,
      /或使用官方 Chrome 扩展/,
      "must not advise an already-connected extension user to use the Chrome extension",
    );

    // 2. Extension disconnected: runZipOrGuard delegates to archiveItems which aborts immediately at 500 MiB with 0 fetches
    invalidateExtensionPingCache();
    delete globalThis.chrome;
    let fetchCount = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCount++;
      throw new Error("should not fetch");
    };
    try {
      const store2 = makeStore();
      const dl2 = useMediaDownload({
        videoStore: store2,
        showToast: () => {},
        selection: useVideoSelection({ videoStore: store2 }),
        locale: ref("zh-CN"),
        resolveItem: async () => {
          throw new Error("unexpected resolve");
        },
      });
      await dl2.downloadExternalMedia(oversizedNonWhitelistedAlbum);
      assert.equal(fetchCount, 0, "disconnected oversized ZIP must abort before any network fetch");
      assert.equal(store2.downloads[0]?.status, "failed");
      assert.match(store2.downloads[0]?.error || "", /500\s*MB/);
    } finally {
      globalThis.fetch = prevFetch;
    }
  } finally {
    invalidateExtensionPingCache();
    globalThis.chrome = prevChrome;
  }
});

test("P2-187-3: App.vue clears initialBatchInput on consume and route exit; extensionDirectDelegation uses snapshot.version for SW fallback", () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const appSource = readFileSync(path.join(frontendRoot, "src/App.vue"), "utf8");
  const batchVueSource = readFileSync(
    path.join(frontendRoot, "src/components/BatchParsePage.vue"),
    "utf8",
  );
  const extDelegationSource = readFileSync(
    path.join(frontendRoot, "src/composables/download/extensionDirectDelegation.ts"),
    "utf8",
  );

  assert.match(
    batchVueSource,
    /emit\(["']consume-initial-input["']\)/,
    "BatchParsePage.vue must emit consume-initial-input after consuming initialBatchInput on mount",
  );
  assert.match(
    appSource,
    /@consume-initial-input="initialBatchInput = ''"/,
    "App.vue must clear initialBatchInput once BatchParsePage consumes it",
  );
  assert.match(
    appSource,
    /if\s*\(\s*safeRouteKind\s*!==\s*["']batch["']\s*\)\s*\{\s*initialBatchInput\.value\s*=\s*["']["']/,
    "App.vue must also clear initialBatchInput when leaving the /batch/ route",
  );
  assert.match(
    extDelegationSource,
    /context\?\.snapshot\?\.version\s*\?\?\s*videoStore\.resultVersion/,
    "tryDelegateSwFallbackExtensionDirect must prefer context.snapshot.version over videoStore.resultVersion",
  );
});

test("R187-01: Xiaohongshu dedup upgrades tokenless duplicate in place without mutating signed URLs across all 5 edge cases", () => {
  const noteId = "6a0d9ad20000000006037a46";
  const bareUrl = `https://www.xiaohongshu.com/explore/${noteId}`;
  const emptyTokenUrl = `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=`;
  const tokenUrlA = `https://www.xiaohongshu.com/discovery/item/${noteId}?source=webshare&xsec_token=AB0e8Y7kJEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share`;
  const tokenUrlB = `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=CD9x1Z2kJEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=app_share`;
  const shortUrl = "http://xhslink.com/a/K9xAbCdEfGh";

  // Case 1: First has no xsec_token, second has full xsec_token -> upgrade in place, keep original signed query verbatim, clear warning
  const c1 = extractBatchUrls(`${bareUrl}\n${tokenUrlA}`);
  assert.equal(c1.items.length, 1);
  assert.equal(c1.duplicateCount, 1);
  assert.equal(c1.items[0].url, tokenUrlA, "must upgrade to full xsec_token URL verbatim");
  assert.deepEqual(c1.items[0].warnings, [], "xhs_missing_xsec_token warning must clear after upgrade");

  // Also covers empty `xsec_token=` upgraded by non-empty token
  const c1Empty = extractBatchUrls(`${emptyTokenUrl}\n${tokenUrlA}`);
  assert.equal(c1Empty.items.length, 1);
  assert.equal(c1Empty.items[0].url, tokenUrlA);
  assert.deepEqual(c1Empty.items[0].warnings, []);

  // Case 2: First has xsec_token, second has no token -> keep first untouched
  const c2 = extractBatchUrls(`${tokenUrlA}\n${bareUrl}`);
  assert.equal(c2.items.length, 1);
  assert.equal(c2.duplicateCount, 1);
  assert.equal(c2.items[0].url, tokenUrlA);
  assert.deepEqual(c2.items[0].warnings, []);

  // Case 3: Both carry different tokens -> deterministically keep first without guessing validity or rewriting URL
  const c3 = extractBatchUrls(`${tokenUrlA}\n${tokenUrlB}`);
  assert.equal(c3.items.length, 1);
  assert.equal(c3.duplicateCount, 1);
  assert.equal(c3.items[0].url, tokenUrlA, "when both duplicates carry xsec_token, must keep first deterministically");

  // Case 4a: Duplicate at the 8-item cap edge — tokenless XHS at slot #1, 7 other URLs fill cap 8, tokenized XHS at line #9
  const filler7 = Array.from(
    { length: 7 },
    (_, i) => `https://www.douyin.com/video/${7323177294577552660n + BigInt(i)}`,
  );
  const c4a = extractBatchUrls([bareUrl, ...filler7, tokenUrlA].join("\n"));
  assert.equal(c4a.items.length, 8);
  assert.equal(c4a.overflowCount, 0, "upgrading an existing item in top-8 must not create an overflow entry");
  assert.equal(c4a.duplicateCount, 1);
  assert.equal(c4a.items[0].url, tokenUrlA, "slot #1 must be upgraded in place preserving original queue order");
  assert.equal(c4a.items[1].url, filler7[0]);
  assert.deepEqual(c4a.items[0].warnings, []);

  // Case 4b: Duplicate in overflow beyond 8-item cap (slot #9 tokenless, line #10 tokenized)
  const filler8 = [
    ...filler7,
    "https://www.douyin.com/video/7323177294577552699",
  ];
  const c4b = extractBatchUrls([...filler8, bareUrl, tokenUrlA].join("\n"));
  assert.equal(c4b.items.length, 8);
  assert.equal(c4b.overflowCount, 1);
  assert.equal(c4b.overflowItems.length, 1);
  assert.equal(c4b.overflowItems[0].url, tokenUrlA);
  assert.equal(c4b.duplicateCount, 1);

  // Case 5: Short xhslink.com URL + expanded full URL coexist without false merging (client has no network expansion)
  const c5 = extractBatchUrls(`${shortUrl}\n${tokenUrlA}`);
  assert.equal(c5.items.length, 2);
  assert.equal(c5.duplicateCount, 0);
  assert.equal(c5.items[0].dedupeKey, "xiaohongshu:short:a/K9xAbCdEfGh");
  assert.equal(c5.items[1].dedupeKey, `xiaohongshu:note:${noteId}`);
  assert.deepEqual(c5.items[0].warnings, []);
});

test("R187-02: extractBatchUrls stays linear and memory-bounded under ReDoS probes, huge wrap chains, and 10,000-link pastes", () => {
  // 1. ReDoS probe: URL with query followed by 40,000 ASCII chars without `=&` must finish in < 50ms (was ~770ms+)
  const redosPayload =
    "https://www.xiaohongshu.com/explore/6a0d9ad20000000006037a46?a=1\n" +
    "a".repeat(40_000) +
    "!";
  const t0 = performance.now();
  const rRedos = extractBatchUrls(redosPayload);
  const redosMs = performance.now() - t0;
  assert.equal(rRedos.items.length, 1);
  assert.ok(redosMs < 80, `ReDoS probe took ${redosMs.toFixed(1)}ms (expected linear < 80ms)`);

  // 2. Massive hard-wrap chain (5,000 lines) is capped cleanly by MAX_HEALED_LINE_LENGTH and scan line limit
  const wrapChain = [
    "https://www.xiaohongshu.com/explore/6a0d9ad20000000006037a46?",
    ...Array.from({ length: 5000 }, (_, i) => `&k${i}=v${i}`),
  ].join("\n");
  const t1 = performance.now();
  const rWrap = extractBatchUrls(wrapChain);
  const wrapMs = performance.now() - t1;
  assert.equal(rWrap.inputTruncated, true);
  assert.ok(wrapMs < 150, `wrapChain took ${wrapMs.toFixed(1)}ms (expected bounded < 150ms)`);

  // 3. 10,000 candidate links: bounded scan + bounded overflowItems array (<= BATCH_MAX_OVERFLOW_STORE) + accurate overflowCount
  const links10k = Array.from(
    { length: 10_000 },
    (_, i) => `https://www.douyin.com/video/${7000000000000000000n + BigInt(i)}`,
  ).join("\n");
  assert.ok(links10k.length > BATCH_MAX_SCAN_CHARS);
  const t2 = performance.now();
  const r10k = extractBatchUrls(links10k);
  const links10kMs = performance.now() - t2;
  assert.equal(r10k.items.length, 8);
  assert.equal(r10k.inputTruncated, true);
  assert.ok(
    r10k.overflowItems.length <= BATCH_MAX_OVERFLOW_STORE,
    `overflowItems must be capped at ${BATCH_MAX_OVERFLOW_STORE}, got ${r10k.overflowItems.length}`,
  );
  assert.ok(r10k.overflowCount > BATCH_MAX_OVERFLOW_STORE, "overflowCount preserves scanned excess count");
  assert.ok(links10kMs < 150, `10k links scan took ${links10kMs.toFixed(1)}ms (expected bounded < 150ms)`);

  // 4. Mid-query-value hard wrap healing still works accurately after linear regex fix
  const wrappedMidToken = [
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7kJEvOsA5",
    "Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share",
  ].join("\n");
  const rMid = extractBatchUrls(wrappedMidToken);
  assert.equal(rMid.healedWrapCount, 1);
  assert.equal(rMid.items.length, 1);
  assert.equal(
    rMid.items[0].url,
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7kJEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share",
  );
  assert.deepEqual(rMid.items[0].warnings, []);

  // 5. Line-limit truncation (> BATCH_MAX_SCAN_LINES short lines)
  const manyShortLines = Array.from({ length: BATCH_MAX_SCAN_LINES + 500 }, () => "noise").join("\n");
  const rLines = extractBatchUrls(manyShortLines);
  assert.equal(rLines.inputTruncated, true);
  assert.equal(rLines.items.length, 0);
});

test("P1-187-2: extractShareUrl & shared healer stay strictly linear and bounded under ReDoS, wrap chains, dotted lines, and unbalanced bracket probes", () => {
  const xhsBase = "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?xsec_token=abc";

  // 1. ReDoS 40KB mid-query probe (previously ~739ms in urlExtractor.ts#L130)
  const t0 = performance.now();
  const resRedos40k = extractShareUrl(`${xhsBase}\n${"a".repeat(40_000)}`);
  const msRedos40k = performance.now() - t0;
  assert.equal(resRedos40k, xhsBase);
  assert.ok(msRedos40k < 80, `extractShareUrl 40KB ReDoS probe took ${msRedos40k.toFixed(1)}ms`);

  // 2. ReDoS 3,900B probe strictly inside MAX_HEALED_LINE_LENGTH (directly exercises linear regex, not just length guard)
  const t1 = performance.now();
  const resRedos3900 = extractShareUrl(`${xhsBase}\n${"a".repeat(3_900)}`);
  const msRedos3900 = performance.now() - t1;
  assert.equal(resRedos3900, xhsBase);
  assert.ok(msRedos3900 < 80, `extractShareUrl 3.9KB mid-query probe took ${msRedos3900.toFixed(1)}ms`);

  // 3. Unbounded 5,000-line continuation wrap chain must stay capped <= MAX_HEALED_LINE_LENGTH
  const wrapChain5k = [
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?a=1",
    ...Array.from({ length: 5_000 }, (_, i) => `&k${i}=v${i}`),
  ].join("\n");
  const t2 = performance.now();
  const resWrap5k = extractShareUrl(wrapChain5k);
  const msWrap5k = performance.now() - t2;
  assert.ok(
    resWrap5k.length <= MAX_HEALED_LINE_LENGTH,
    `healed single URL must stay <= ${MAX_HEALED_LINE_LENGTH}, got ${resWrap5k.length}`,
  );
  assert.ok(msWrap5k < 100, `extractShareUrl 5,000-line wrap chain took ${msWrap5k.toFixed(1)}ms`);

  // 4. Long dotted non-URL line & trailing '=' + 40KB probe (previously ~473ms / ~748ms)
  const t3 = performance.now();
  extractShareUrl(`${"a.".repeat(15_000)}\n?foo=bar`);
  const msDotted = performance.now() - t3;
  assert.ok(msDotted < 80, `extractShareUrl dotted non-URL probe took ${msDotted.toFixed(1)}ms`);

  const t4 = performance.now();
  const resAssign = extractShareUrl(`https://example.com/?a=\n${"a".repeat(40_000)}!`);
  const msAssign = performance.now() - t4;
  assert.equal(resAssign, "https://example.com/?a=");
  assert.ok(msAssign < 80, `extractShareUrl '=' + 40KB probe took ${msAssign.toFixed(1)}ms`);

  // 5. Linear stripTrailingPunctuation on 40K/20K trailing parens in BOTH single & batch extractors
  const t5 = performance.now();
  assert.equal(extractShareUrl(")".repeat(40_000)), "");
  const resUrlParens = extractShareUrl(`https://example.com/a${")".repeat(20_000)}`);
  const batchParens = extractBatchUrls(`https://example.com/a${")".repeat(20_000)}`);
  const msParens = performance.now() - t5;
  assert.equal(resUrlParens, "https://example.com/a");
  assert.equal(batchParens.items.length, 1);
  assert.equal(batchParens.items[0].url, "https://example.com/a");
  assert.ok(msParens < 100, `trailing-paren linear stripping took ${msParens.toFixed(1)}ms`);

  // Balanced brackets still preserved cleanly
  assert.equal(
    extractShareUrl("https://example.com/wiki/Video_(format)!!"),
    "https://example.com/wiki/Video_(format)",
  );
  assert.equal(
    extractShareUrl("https://example.com/wiki/Video_(format)))"),
    "https://example.com/wiki/Video_(format)",
  );

  // 6. Positive healing verification for single-link Xiaohongshu hard wraps (single '=' and double '==' base64 padding)
  assert.equal(
    extractShareUrl(
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7kJEvOsA5\nOu79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share",
    ),
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7kJEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLmU=&xsec_source=pc_share",
  );
  assert.equal(
    extractShareUrl(
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7kJEvOsA5\nOu79MLy92FA0G51sLTVTrsykTlyLm==&xsec_source=pc_share",
    ),
    "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7kJEvOsA5Ou79MLy92FA0G51sLTVTrsykTlyLm==&xsec_source=pc_share",
  );

  // 7. SSOT structural guard: batchUrlExtractor delegates to urlExtractor's shared hardened healer (no duplicate ReDoS copy)
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const singleSrc = readFileSync(path.join(frontendRoot, "src/core/urlExtractor.ts"), "utf8");
  const batchSrc = readFileSync(path.join(frontendRoot, "src/core/batchUrlExtractor.ts"), "utf8");
  assert.doesNotMatch(
    singleSrc,
    /\[A-Za-z0-9\._~%\+-\]\+[^/\n]*\[A-Za-z0-9\._~%\+-\]\*/,
    "core/urlExtractor.ts must never reintroduce overlapping quantifier ReDoS regexes",
  );
  assert.match(
    batchSrc,
    /healHardWrappedShareText[\s\S]*from\s+["']\.\/urlExtractor["']/,
    "batchUrlExtractor.ts must share healHardWrappedShareText from core/urlExtractor.ts",
  );
  const extMatcherSrc = readFileSync(
    path.join(frontendRoot, "src/extension/urlMatcher.ts"),
    "utf8",
  );
  assert.match(
    extMatcherSrc,
    /healHardWrappedShareText[\s\S]*from\s+["']\.\.\/core\/urlExtractor["']/,
    "extension/urlMatcher.ts must share healHardWrappedShareText from core/urlExtractor.ts",
  );
});
