import test from "node:test";
import assert from "node:assert/strict";
import { createSSRApp, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import {
  BATCH_MAX_URLS,
  extractBatchUrls,
  healHardWrappedText,
} from "../src/core/batchUrlExtractor.ts";
import { extractShareUrl } from "../src/utils/urlExtractor.ts";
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
import { loadSfc } from "./helpers/loadSfc.mjs";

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

test("useBatchParser enforces concurrency=1, handles Stop->Skipped->Resume, single-item retry, timeout, cache refund, and YouTube extension honesty", async () => {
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
        // Hold 3rd item so we can test Stop -> Skipped -> Resume
        if (url.includes("3333333333333333333") && resolvers.length === 0) {
          await new Promise((resolve, reject) => {
            resolvers.push(resolve);
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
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
    "https://youtu.be/dQw4w9WgXcQ",
  ].join("\n");

  const extracted = batch.startBatch(input);
  assert.equal(extracted.items.length, 4);

  // Wait until item #3 is actively parsing (blocked on our resolver)
  for (let i = 0; i < 40 && batch.items.value[2].status !== "parsing"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(maxInFlight, 1, "batch queue must strictly enforce concurrency = 1");
  assert.equal(batch.items.value[0].status, "success");
  assert.equal(batch.items.value[0].cacheHit, true);
  assert.equal(batch.items.value[1].status, "timeout");
  assert.equal(batch.items.value[2].status, "parsing");
  assert.equal(batch.items.value[3].status, "queued");

  // Stop mid-batch -> items #3 and #4 become skipped; #1 & #2 preserved
  batch.stopBatch();
  assert.equal(batch.isRunning.value, false);
  assert.equal(batch.items.value[0].status, "success");
  assert.equal(batch.items.value[1].status, "timeout");
  assert.equal(batch.items.value[2].status, "skipped");
  assert.equal(batch.items.value[3].status, "skipped");
  assert.equal(batch.hasSkipped.value, true);

  // Resume -> parses skipped items #3 (succeeds) and #4 (YouTube without extension -> honest failed + install CTA)
  batch.resumeBatch();
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.isRunning.value, false);
  assert.equal(batch.items.value[2].status, "success");
  assert.equal(batch.items.value[3].status, "failed");
  assert.equal(batch.items.value[3].errorCode, "HELPER_REQUIRED");
  assert.equal(batch.items.value[3].extensionAction, "install");

  // Single-item retry on timed-out item #2 -> now succeeds
  batch.retryItem(batch.items.value[1].id);
  for (let i = 0; i < 60 && batch.isRunning.value; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(batch.items.value[1].status, "success");
  assert.equal(batch.stats.value.success, 3);
  assert.equal(batch.stats.value.failed, 1);
  assert.equal(batch.stats.value.timeout, 0);

  // Export formats only include genuinely succeeded items (zero helper_required placeholder leaks!)
  const urlsExport = batch.buildExportText("urls");
  assert.equal(urlsExport.split("\n").length, 3);
  assert.equal(urlsExport.includes("helper_required"), false);
  const mdExport = batch.buildExportText("markdown");
  assert.ok(mdExport.includes("[Demo 111](https://cdn.example.com/111.mp4)"));
  const aria2Export = batch.buildExportText("aria2");
  assert.ok(aria2Export.includes("  out=Demo 111.mp4"));
  const jsonExport = JSON.parse(batch.buildExportText("json"));
  assert.equal(jsonExport.count, 3);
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
  assert.deepEqual(acquiredPools, ["slow_parse", "parse"]);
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
