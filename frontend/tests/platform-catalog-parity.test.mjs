import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkPlatformCatalogSnapshot,
  loadSingleSourcePlatformConfigs,
  resolveDisplayDomains,
} from "../scripts/generate-platform-catalog.mjs";
import * as urlMatcher from "../src/extension/urlMatcher.ts";
import * as webPlatformDomains from "../src/utils/webPlatformDomains.ts";
import { detectUrlPlatform, detectClientAssistedParseKind } from "../src/utils/parseHelpers.ts";
import { extractShareUrl } from "../src/utils/urlExtractor.ts";
import { extractBatchUrls } from "../src/core/batchUrlExtractor.ts";
import { localizeApiErrorMessage } from "../src/utils/parseErrorI18n.ts";
import {
  localizeExtensionError,
  localizeExtensionPlatformLabel,
} from "../src/extension/i18n.ts";
import { extractFirstValidSelectionUrl } from "../src/extension/bg/tabSyncPrivacyFirewall.ts";
import { KNOWN_EXTENSION_CAPABILITIES } from "../src/core/capabilityHub.ts";
import { WEB_BRIDGE_CAPABILITIES } from "../src/extension/protocol.ts";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(TESTS_DIR, "..");
const GENERATOR_SCRIPT = path.join(
  FRONTEND_ROOT,
  "scripts",
  "generate-platform-catalog.mjs",
);
const GENERATED_CATALOG_PATH = path.join(
  FRONTEND_ROOT,
  "src",
  "generated",
  "platform-catalog.json",
);

test("generate-platform-catalog.mjs --check passes on committed snapshot and rejects drift", async () => {
  const res = spawnSync(process.execPath, [GENERATOR_SCRIPT, "--check"], {
    cwd: FRONTEND_ROOT,
    encoding: "utf8",
  });
  assert.equal(
    res.status,
    0,
    `expected --check exit 0, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
  );
  assert.match(res.stdout, /PASSED \(18 platforms\)/);

  // Unknown CLI flag must fail closed.
  const badFlag = spawnSync(process.execPath, [GENERATOR_SCRIPT, "--bogus"], {
    cwd: FRONTEND_ROOT,
    encoding: "utf8",
  });
  assert.notEqual(badFlag.status, 0, "unknown CLI flag must exit non-zero");

  // Drift detection against a stale copy must fail cleanly without mutating disk catalog.
  const tempDir = await mkdtemp(path.join(tmpdir(), "dokitool-catalog-check-"));
  try {
    const staleFile = path.join(tempDir, "stale-platform-catalog.json");
    await writeFile(staleFile, '{"schema_version":"1.0","code":"OK","data":{"platforms":[]}}\n', "utf8");
    const driftResult = await checkPlatformCatalogSnapshot(staleFile);
    assert.equal(driftResult.ok, false);
    assert.match(driftResult.reason, /out of date/);

    const missingResult = await checkPlatformCatalogSnapshot(
      path.join(tempDir, "does-not-exist.json"),
    );
    assert.equal(missingResult.ok, false);
    assert.match(missingResult.reason, /missing generated catalog/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("single-source backend/config/platforms.json matches generated platform-catalog.json with zero private field leakage", async () => {
  const { registry, corePlatforms, optionalPlatforms } =
    await loadSingleSourcePlatformConfigs();
  assert.equal(corePlatforms.length, 13, "platforms.json must contain 13 default core platforms");
  assert.deepEqual(
    optionalPlatforms.map((p) => p.id),
    ["x", "youtube", "instagram", "facebook", "tumblr"],
  );
  const zuiyouEntry = corePlatforms.find((p) => p.id === "zuiyou");
  assert.ok(zuiyouEntry);
  assert.deepEqual(zuiyouEntry.exact_domains, ["share.xiaochuankeji.cn"]);

  // Trap 2: facebook must keep exact_domains distinct from display_domains.
  const fbExtra = optionalPlatforms.find((p) => p.id === "facebook");
  assert.ok(fbExtra);
  assert.deepEqual(fbExtra.domains, []);
  assert.deepEqual(fbExtra.exact_domains, [
    "www.facebook.com",
    "facebook.com",
    "m.facebook.com",
    "web.facebook.com",
    "fb.watch",
  ]);
  assert.deepEqual(fbExtra.display_domains, ["facebook.com", "fb.watch"]);
  assert.deepEqual(resolveDisplayDomains(fbExtra), ["facebook.com", "fb.watch"]);

  const xExtra = optionalPlatforms.find((p) => p.id === "x");
  assert.deepEqual(resolveDisplayDomains(xExtra), [
    "x.com",
    "twitter.com",
    "t.co",
  ]);

  const diskCatalog = JSON.parse(await readFile(GENERATED_CATALOG_PATH, "utf8"));
  assert.equal(diskCatalog.schema_version, "1.0");
  assert.equal(diskCatalog.code, "OK");
  assert.equal(diskCatalog.data.platforms.length, 18);
  assert.deepEqual(
    diskCatalog.data.platforms,
    registry.map(({ id, name, site_url, icon, capabilities }) => ({
      id,
      name,
      site_url,
      ...(icon ? { icon } : {}),
      capabilities,
    })),
  );
  for (const entry of diskCatalog.data.platforms) {
    assert.equal("domains" in entry, false);
    assert.equal("exact_domains" in entry, false);
    assert.equal("display_domains" in entry, false);
    assert.equal("optional" in entry, false);
    assert.equal("file" in entry, false);
    assert.equal("adapter" in entry, false);
  }
});

test("webPlatformDomains.ts and extension urlMatcher.ts both stay in 100% 18-platform parity with backend/config/platforms.json", async () => {
  const { registry } = await loadSingleSourcePlatformConfigs();

  assert.deepEqual(
    [...webPlatformDomains.WEB_SUPPORTED_PLATFORM_IDS],
    registry.map((p) => p.id),
  );
  assert.equal(webPlatformDomains.WEB_PLATFORM_DOMAIN_SPECS.length, 18);
  assert.deepEqual(
    [...urlMatcher.SUPPORTED_PLATFORM_IDS],
    registry.map((p) => p.id),
  );
  assert.equal(urlMatcher.PLATFORM_DOMAIN_SPECS.length, 18);

  const registryById = new Map(registry.map((p) => [p.id, p]));
  for (let i = 0; i < registry.length; i++) {
    const src = registry[i];
    const spec = webPlatformDomains.WEB_PLATFORM_DOMAIN_SPECS[i];
    assert.equal(spec.id, src.id);
    assert.equal(spec.label, src.name);

    const expectedDomains = Array.isArray(src.domains) ? src.domains : [];
    const expectedExact = Array.isArray(src.exact_domains)
      ? src.exact_domains
      : [];

    assert.deepEqual(
      spec.domains ? [...spec.domains] : [],
      expectedDomains,
      `web domains drift for platform ${src.id}`,
    );
    assert.deepEqual(
      spec.exactDomains ? [...spec.exactDomains] : [],
      expectedExact,
      `web exactDomains drift for platform ${src.id}`,
    );

    for (const exactHost of expectedExact) {
      assert.equal(
        webPlatformDomains.matchWebPlatformDomainHost(exactHost)?.id,
        src.id,
        `web exact host ${exactHost} must match ${src.id}`,
      );
      assert.equal(
        webPlatformDomains.matchWebPlatformDomainHost(`sub.${exactHost}`),
        null,
        `subdomain of web exact host ${exactHost} must be rejected`,
      );
    }
  }

  for (let i = 0; i < registry.length; i++) {
    const src = registry[i];
    const spec = urlMatcher.PLATFORM_DOMAIN_SPECS[i];
    assert.equal(spec.id, src.id);
    assert.ok(registryById.get(spec.id), `extension platform ${spec.id} must exist in backend/config/platforms.json`);
    assert.equal(spec.label, src.name);

    const expectedDomains = Array.isArray(src.domains) ? src.domains : [];
    const expectedExact = Array.isArray(src.exact_domains)
      ? src.exact_domains
      : [];

    assert.deepEqual(
      spec.domains ? [...spec.domains] : [],
      expectedDomains,
      `domains drift for platform ${src.id}`,
    );
    assert.deepEqual(
      spec.exactDomains ? [...spec.exactDomains] : [],
      expectedExact,
      `exactDomains drift for platform ${src.id}`,
    );

    for (const domain of expectedDomains) {
      assert.equal(
        urlMatcher.matchSupportedPlatformUrl(`https://${domain}/item/123`)?.platform,
        src.id,
        `apex domain ${domain} must match ${src.id}`,
      );
      assert.equal(
        urlMatcher.matchSupportedPlatformUrl(`https://www.${domain}/item/123`)?.platform,
        src.id,
        `www subdomain of ${domain} must match ${src.id}`,
      );
      assert.equal(
        urlMatcher.matchSupportedPlatformUrl(`https://evil${domain}/item/123`),
        null,
        `lookalike prefix evil${domain} must be rejected`,
      );
      assert.equal(
        urlMatcher.matchSupportedPlatformUrl(`https://${domain}.evil.example/item/123`),
        null,
        `lookalike suffix ${domain}.evil.example must be rejected`,
      );
    }

    for (const exactHost of expectedExact) {
      assert.equal(
        urlMatcher.matchSupportedPlatformUrl(`https://${exactHost}/item/123`)?.platform,
        src.id,
        `exact host ${exactHost} must match ${src.id}`,
      );
      assert.equal(
        urlMatcher.matchSupportedPlatformUrl(`https://sub.${exactHost}/item/123`),
        null,
        `subdomain of exact host ${exactHost} must be rejected`,
      );
    }
  }
});

test("urlMatcher.ts intentional shortlink/subdomain rules and Facebook exact-host semantics", () => {
  const shortlinkCases = [
    ["https://v.douyin.com/iRNBho6/", "douyin", false],
    ["https://v.kuaishou.com/abc123", "kuaishou", false],
    ["https://b23.tv/BV1xx411c7mD", "bilibili", false],
    ["https://xhslink.com/o/ATlAvhS71F8", "xiaohongshu", false],
    ["https://www.rednote.com/explore/65a1b2c3d4e5f6a7b8c9d0e1", "xiaohongshu", false],
    ["https://t.co/Zgzhvix8ES", "x", false],
    ["https://youtu.be/dQw4w9WgXcQ", "youtube", false],
    ["https://instagr.am/p/aye83DjauH/", "instagram", false],
    ["https://share.xiaochuankeji.cn/hybrid/share/post?pid=163566379", "zuiyou", false],
    ["https://pin.it/3abcXYZ", "pinterest", false],
    ["https://jp.pinterest.com/pin/858146903966145191/sent/", "pinterest", false],
    ["https://vm.tiktok.com/ZM8abc123/", "tiktok", false],
    ["https://vt.tiktok.com/ZS9xyz789/", "tiktok", false],
    ["https://www.tiktok.com/@creator/photo/7399999999999999999", "tiktok", false],
    ["https://jimeng.jianying.com/s/TestCode001/?t=8011", "jimeng", false],
    ["https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001", "jimeng", false],
    ["https://dreamina.capcut.com/activities/share/mproject?id=7000000000000000002&scene=cast_template_draft", "jimeng", false],
    ["https://www.doubao.com/thread/x00000000000000000000000000000001", "doubao", false],
    ["https://doubao.com/thread/a000000000001", "doubao", false],
    ["https://fb.watch/vtkorrRM0p/", "facebook", false],
    ["https://maskofthedragon.tumblr.com/post/626907179849564160", "tumblr", false],
  ];
  for (const [sampleUrl, wantPlatform, wantFeed] of shortlinkCases) {
    const matched = urlMatcher.matchSupportedPlatformUrl(sampleUrl);
    assert.ok(matched, `expected ${sampleUrl} to match ${wantPlatform}`);
    assert.equal(matched.platform, wantPlatform);
    assert.equal(matched.isLikelyFeedOrHome, wantFeed);
  }

  for (const badZuiyou of [
    "https://xiaochuankeji.cn/hybrid/share/post?pid=163566379",
    "https://www.share.xiaochuankeji.cn/hybrid/share/post?pid=163566379",
    "https://sub.share.xiaochuankeji.cn/hybrid/share/post?pid=163566379",
  ]) {
    assert.equal(
      urlMatcher.matchSupportedPlatformUrl(badZuiyou),
      null,
      `${badZuiyou} must not match zuiyou`,
    );
  }

  for (const okFb of [
    "https://www.facebook.com/watch/?v=647537299265662",
    "https://facebook.com/watch/?v=647537299265662",
    "https://m.facebook.com/watch/?v=647537299265662",
    "https://web.facebook.com/watch/?v=647537299265662",
    "https://fb.watch/vtkorrRM0p/",
  ]) {
    const matched = urlMatcher.matchSupportedPlatformUrl(okFb);
    assert.equal(matched?.platform, "facebook", `${okFb} must match facebook`);
  }

  for (const rejectedFb of [
    "https://developers.facebook.com/docs/video",
    "https://business.facebook.com/watch/?v=647537299265662",
    "https://graph.facebook.com/v18.0/video",
    "https://touch.facebook.com/watch/?v=647537299265662",
    "https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.com",
    "https://www.fb.watch/vtkorrRM0p/",
    "https://sub.fb.watch/vtkorrRM0p/",
  ]) {
    assert.equal(
      urlMatcher.matchSupportedPlatformUrl(rejectedFb),
      null,
      `${rejectedFb} must NOT be classified as core facebook`,
    );
  }
});

test("parseHelpers.detectUrlPlatform stays in 100% parity with backend/config/platforms.json (pin.it, regional Pinterest, zuiyou exact, facebook exact)", async () => {
  const { registry } = await loadSingleSourcePlatformConfigs();

  for (const src of registry) {
    const expectedDomains = Array.isArray(src.domains) ? src.domains : [];
    const expectedExact = Array.isArray(src.exact_domains)
      ? src.exact_domains
      : [];

    for (const domain of expectedDomains) {
      assert.equal(
        detectUrlPlatform(`https://${domain}/item/123`),
        src.id,
        `detectUrlPlatform must match apex ${domain} -> ${src.id}`,
      );
      assert.equal(
        detectUrlPlatform(`https://www.${domain}/item/123`),
        src.id,
        `detectUrlPlatform must match www.${domain} -> ${src.id}`,
      );
      assert.equal(
        detectUrlPlatform(`https://evil${domain}/item/123`),
        null,
        `detectUrlPlatform must reject lookalike evil${domain}`,
      );
      assert.equal(
        detectUrlPlatform(`https://${domain}.evil.example/item/123`),
        null,
        `detectUrlPlatform must reject lookalike ${domain}.evil.example`,
      );
    }

    for (const exactHost of expectedExact) {
      assert.equal(
        detectUrlPlatform(`https://${exactHost}/item/123`),
        src.id,
        `detectUrlPlatform must match exact host ${exactHost} -> ${src.id}`,
      );
      assert.equal(
        detectUrlPlatform(`https://sub.${exactHost}/item/123`),
        null,
        `detectUrlPlatform must reject subdomain sub.${exactHost}`,
      );
    }
  }

  // Explicit drift regressions from A1-1
  for (const pinUrl of [
    "https://pin.it/3abcXYZ",
    "https://www.pinterest.jp/pin/858146903966145191/",
    "https://pinterest.co.uk/pin/858146903966145191/",
    "https://de.pinterest.de/pin/858146903966145191/",
    "https://www.pinterest.com.au/pin/858146903966145191/",
    "https://www.pinterest.com.mx/pin/858146903966145191/",
  ]) {
    assert.equal(detectUrlPlatform(pinUrl), "pinterest", `expected ${pinUrl} -> pinterest`);
  }

  for (const badZuiyou of [
    "https://sub.share.xiaochuankeji.cn/hybrid/share/post?pid=123",
    "https://www.share.xiaochuankeji.cn/hybrid/share/post?pid=123",
    "https://xiaochuankeji.cn/hybrid/share/post?pid=123",
  ]) {
    assert.equal(detectUrlPlatform(badZuiyou), null, `expected ${badZuiyou} -> null`);
  }

  for (const badFb of [
    "https://developers.facebook.com/docs/video",
    "https://business.facebook.com/watch/?v=123",
    "https://graph.facebook.com/v18.0/video",
    "https://www.fb.watch/vtkorrRM0p/",
    "https://sub.fb.watch/vtkorrRM0p/",
  ]) {
    assert.equal(detectUrlPlatform(badFb), null, `expected ${badFb} -> null`);
  }

  // Client-assisted cooperative parse routing helper
  assert.equal(detectClientAssistedParseKind("https://www.youtube.com/watch?v=I9JvDaciaFk", "all"), "youtube_helper");
  assert.equal(detectClientAssistedParseKind("https://youtu.be/I9JvDaciaFk", "youtube"), "youtube_helper");
  assert.equal(detectClientAssistedParseKind("https://www.youtube.com/watch?v=I9JvDaciaFk", "douyin"), null);
  assert.equal(detectClientAssistedParseKind("https://www.tiktok.com/@i/video/123", "all"), "tiktok_helper");
  assert.equal(detectClientAssistedParseKind("https://vm.tiktok.com/ZM8abc/", "tiktok"), "tiktok_helper");
  assert.equal(detectClientAssistedParseKind("https://www.tiktok.com/@i/video/123", "bilibili"), null);
  assert.equal(detectClientAssistedParseKind("https://evil.example/?q=youtube.com", "all"), null);
});

test("jimeng/dreamina and doubao exact-host detection, share extraction, and batch deduplication work in pure Web", () => {
  assert.equal(detectUrlPlatform("https://jimeng.jianying.com/s/TestCode001/?t=8011"), "jimeng");
  assert.equal(detectUrlPlatform("https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001"), "jimeng");
  assert.equal(detectUrlPlatform("https://dreamina.capcut.com/activities/share/mproject?id=7000000000000000002"), "jimeng");
  assert.equal(detectUrlPlatform("https://sub.jimeng.jianying.com/s/TestCode001/"), null);
  assert.equal(detectUrlPlatform("https://jianying.com/ai-tool/work-detail/7000000000000000001"), null);

  assert.equal(detectUrlPlatform("https://www.doubao.com/thread/x00000000000000000000000000000001"), "doubao");
  assert.equal(detectUrlPlatform("https://doubao.com/thread/a000000000001"), "doubao");
  assert.equal(detectUrlPlatform("https://api.doubao.com/thread/x00000000000000000000000000000001"), null);
  assert.equal(detectUrlPlatform("https://evil-doubao.com/thread/x00000000000000000000000000000001"), null);

  assert.equal(
    extractShareUrl("看看这个即梦模板 jimeng.jianying.com/s/TestCode001/?t=8011 太棒了"),
    "https://jimeng.jianying.com/s/TestCode001/?t=8011",
  );
  assert.equal(
    extractShareUrl("豆包分享 https://www.doubao.com/thread/x00000000000000000000000000000001/ 快来查看"),
    "https://www.doubao.com/thread/x00000000000000000000000000000001/",
  );

  const batch = extractBatchUrls([
    "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001?itemType=9",
    "https://jimeng.jianying.com/activities/reflux/mproject?id=7000000000000000001&scene=cast",
    "https://www.doubao.com/thread/x00000000000000000000000000000001?from=copy",
    "https://doubao.com/thread/x00000000000000000000000000000001/",
  ].join("\n"));
  assert.equal(batch.items.length, 2, "equivalent Jimeng and Doubao share URLs must deduplicate");
  assert.equal(batch.duplicateCount, 2);
  assert.deepEqual(
    batch.items.map((it) => it.platform),
    ["jimeng", "doubao"],
  );

  // P2 #6: batchUrlExtractor Jimeng parity with backend urlpolicy/jimeng.go
  const jimengQueryFallthrough = extractBatchUrls(
    "https://jimeng.jianying.com/activities/reflux/mproject?id=notanid&work_id=7000000000000000005",
  );
  assert.equal(jimengQueryFallthrough.items.length, 1);
  assert.deepEqual(jimengQueryFallthrough.items[0].warnings, []);

  const jimengBadCases = extractBatchUrls([
    "https://jimeng.jianying.com/s/TestCode001/extra",
    "https://jimeng.jianying.com/random-page?id=7000000000000000006",
    "https://jimeng.jianying.com/ai-tool/work-detail/0000700000000000000001",
  ].join("\n"));
  assert.equal(jimengBadCases.items.length, 3);
  for (const item of jimengBadCases.items) {
    assert.ok(
      item.warnings.includes("likely_feed_or_profile"),
      `expected likely_feed_or_profile warning for ${item.rawUrl}, got ${JSON.stringify(item.warnings)}`,
    );
  }
});

test("parseErrorI18n localizes all jimeng/dreamina/doubao backend errors in EN with zero CJK leakage and vite SSG dev route includes jimeng|doubao", async () => {
  const cjkRe = /[\u3400-\u9fff]/;
  const backendMessages = [
    "请输入有效的即梦（Jimeng / Dreamina）作品链接或 /s/ 短链",
    "即梦作品 ID 无效",
    "即梦作品参数无效",
    "该即梦作品未提供可下载的视频或图片",
    "该即梦作品不存在或已下架",
    "该即梦作品不存在、已删除或不可公开访问",
    "该即梦作品为私密内容，无法公开解析",
    "该即梦作品需要登录权限或受限访问",
    "该即梦短链已失效或作品不存在",
    "该即梦短链已失效或未指向公开作品",
    "无法从即梦短链识别有效作品 ID，可能已失效",
    "即梦短链解析超时，请稍后重试",
    "即梦短链暂时无法解析，请稍后重试",
    "即梦短链服务暂时不可用，请稍后重试",
    "即梦短链返回异常状态，请稍后重试",
    "即梦短链返回空响应（可能触发风控限制），请稍后重试",
    "即梦短链跳转目标无效或缺失",
    "即梦短链跳转目标异常",
    "即梦短链跳转次数超过限制",
    "即梦触发访问验证，请稍后重试",
    "即梦请求过于频繁，请稍后重试",
    "即梦暂时拒绝访问，请稍后重试",
    "即梦上游请求超时，请稍后重试",
    "即梦上游暂时不可用，请稍后重试",
    "即梦上游服务暂时不可用，请稍后重试",
    "即梦上游返回空响应（可能触发风控限制），请稍后重试",
    "即梦作品元数据解析失败，请稍后重试",
    "即梦社区作品元数据解析失败，请稍后重试",
    "即梦业务接口返回异常格式，请稍后重试",
    "即梦业务接口返回异常，请稍后重试",
    "该 Dreamina 分享页未提供可下载媒体",
    "该 Dreamina 作品未提供可用视频流",
    "该 Dreamina 作品不存在或已下架",
    "该 Dreamina 作品不存在或暂不支持此分享页形态",
    "该 Dreamina 作品已失效或不可公开访问",
    "Dreamina 请求过于频繁，请稍后重试",
    "Dreamina 暂时拒绝访问，请稍后重试",
    "Dreamina 上游请求超时，请稍后重试",
    "Dreamina 上游暂时不可用，请稍后重试",
    "Dreamina 上游服务暂时不可用，请稍后重试",
    "Dreamina 上游返回空响应（可能触发风控限制），请稍后重试",
    "Dreamina 分享页未包含有效作品数据",
    "Dreamina 分享页数据解析失败",
    "请输入有效的豆包（Doubao）公开分享链接（https://www.doubao.com/thread/...）",
    "该豆包分享中未包含可下载的 AI 生成图片或视频",
    "该豆包分享中的媒体地址已过期或暂不可用，请稍后重试",
    "该豆包分享已失效",
    "该豆包分享不存在或已失效",
    "该豆包分享不存在、已失效或暂不支持公开解析",
    "该豆包分享不存在、已撤回或暂不支持公开访问",
    "该豆包分享不存在或未返回公开内容",
    "该豆包分享未包含公开对话内容或类型暂不支持",
    "该豆包分享当前不可公开访问或已失效",
    "该豆包分享属于企业内部内容，无法公开解析",
    "豆包请求过于频繁，请稍后重试",
    "豆包暂时拒绝访问，请稍后重试",
    "豆包上游访问受限，请稍后重试",
    "豆包上游请求超时，请稍后重试",
    "豆包上游暂时不可用，请稍后重试",
    "豆包上游返回异常状态，请稍后重试",
    "豆包分享数据解析失败，请稍后重试",
    "豆包页面请求超时，请稍后重试",
    "豆包页面暂时无法访问，请稍后重试",
    "豆包页面返回异常，请稍后重试",
    "豆包业务接口返回异常，请稍后重试",
  ];
  for (const msg of backendMessages) {
    const en = localizeApiErrorMessage(msg, { locale: "en" });
    assert.ok(en.length > 0 && !cjkRe.test(en), `CJK leaked in EN localization for ${msg}: got ${en}`);
    const extEn = localizeExtensionError(msg, "en");
    assert.ok(
      extEn.length > 0 && !cjkRe.test(extEn),
      `CJK leaked in Extension EN localization for ${msg}: got ${extEn}`,
    );
    assert.equal(extEn, en, `Extension EN error localization must stay in SSOT parity with Web for: ${msg}`);
  }
  assert.equal(localizeExtensionPlatformLabel("jimeng", "en"), "Jimeng");
  assert.equal(localizeExtensionPlatformLabel("doubao", "en"), "Doubao");
  assert.equal(localizeExtensionPlatformLabel("即梦", "en"), "Jimeng");
  assert.equal(localizeExtensionPlatformLabel("豆包", "en"), "Doubao");
  assert.equal(
    localizeExtensionError("条目源链接不在受支持的 18 个平台白名单内", "en"),
    "Item source link is outside the 18 supported core platforms.",
  );
  assert.equal(
    localizeExtensionError("未识别到支持的 18 个核心平台链接（本地隐私保护：未向后端发送任何请求）", "en"),
    "No supported core platform link detected (local privacy guard: 0 requests sent).",
  );

  // Extension share-link cleaning parity: zero-width chars, hard-wrapped URLs, scheme-less
  // jimeng/dreamina/doubao URLs, canonical deduplication, feed/home detection, and right-click selection.
  const messyExtBatch = [
    "看看这个即梦模板 \u200Bjimeng.jianying.com/s/TestCode001/?t=8011）太棒了",
    "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001?itemType=9",
    "https://jimeng.jianying.com/activities/reflux/mproject?\nid=7000000000000000001&scene=cast",
    "海外模板 https://dreamina.capcut.com/activities/share/mproject?\nid=7000000000000000002&scene=cast_template_draft",
    "\uFEFF豆包分享 www.doubao.com/thread/x00000000000000000000000000000001/ 快来查看",
    "https://doubao.com/thread/x00000000000000000000000000000001?from=copy",
  ].join("\n");
  const extExtracted = urlMatcher.extractSupportedUrlsFromText(messyExtBatch);
  assert.equal(extExtracted.items.length, 4, "expected 4 deduplicated jimeng/dreamina/doubao works");
  assert.equal(extExtracted.duplicateCount, 2);
  assert.deepEqual(
    extExtracted.items.map((it) => it.platform),
    ["jimeng", "jimeng", "jimeng", "doubao"],
  );
  assert.equal(extExtracted.items[0].url, "https://jimeng.jianying.com/s/TestCode001/?t=8011");
  assert.equal(
    extExtracted.items[2].url,
    "https://dreamina.capcut.com/activities/share/mproject?id=7000000000000000002&scene=cast_template_draft",
  );
  assert.equal(
    extExtracted.items[3].url,
    "https://www.doubao.com/thread/x00000000000000000000000000000001/",
  );

  // Feed/home suppression for auto-follow tab sync on jimeng/dreamina/doubao
  for (const feedUrl of [
    "https://jimeng.jianying.com/",
    "https://jimeng.jianying.com/ai-tool/home",
    "https://dreamina.capcut.com/",
    "https://www.doubao.com/",
    "https://www.doubao.com/chat/",
  ]) {
    const matched = urlMatcher.matchSupportedPlatformUrl(feedUrl);
    assert.ok(matched, `expected core platform match for ${feedUrl}`);
    assert.equal(matched.isLikelyFeedOrHome, true, `expected isLikelyFeedOrHome=true for ${feedUrl}`);
  }
  for (const nonExact of [
    "https://sub.jimeng.jianying.com/s/TestCode001/",
    "https://jianying.com/ai-tool/work-detail/7000000000000000001",
    "https://sub.dreamina.capcut.com/activities/share/mproject?id=7000000000000000002",
    "https://api.doubao.com/thread/x00000000000000000000000000000001",
  ]) {
    assert.equal(urlMatcher.matchSupportedPlatformUrl(nonExact), null, `exact-host boundary must reject ${nonExact}`);
  }

  // Right-click selection extractor: prefers 18-platform URL over unrelated generic URL,
  // heals wrapped query lines, cleans zero-width chars, and supports scheme-less links.
  assert.equal(
    extractFirstValidSelectionUrl(
      "访问 https://promo.example.com/ad 看即梦 \u200Bjimeng.jianying.com/s/TestCode001/?t=8011）",
    ),
    "https://jimeng.jianying.com/s/TestCode001/?t=8011",
  );
  assert.equal(
    extractFirstValidSelectionUrl(
      "https://dreamina.capcut.com/activities/share/mproject?\nid=7000000000000000002&scene=cast_template_draft",
    ),
    "https://dreamina.capcut.com/activities/share/mproject?id=7000000000000000002&scene=cast_template_draft",
  );
  assert.equal(
    extractFirstValidSelectionUrl("豆包 \uFEFFwww.doubao.com/thread/x00000000000000000000000000000001"),
    "https://www.doubao.com/thread/x00000000000000000000000000000001",
  );
  assert.equal(
    localizeApiErrorMessage("豆包请求过于频繁，请稍后重试", {
      locale: "en",
      code: "RATE_LIMITED",
      status: 429,
      retryAfterSeconds: 18,
    }),
    "Too many requests — please retry in 18s.",
  );

  // P2 #6: vite.config.js SSG_DEV_ROUTE_RE covers jimeng and doubao
  const viteConfigSrc = await readFile(path.join(FRONTEND_ROOT, "vite.config.js"), "utf8");
  const reMatch = viteConfigSrc.match(/const SSG_DEV_ROUTE_RE\s*=\s*(\/[^\n]+\/)/);
  assert.ok(reMatch, "SSG_DEV_ROUTE_RE must exist in vite.config.js");
  const devRe = new RegExp(reMatch[1].slice(1, -1));
  for (const route of ["/jimeng/", "/en/jimeng/", "/doubao/", "/en/doubao/"]) {
    assert.ok(devRe.test(route), `SSG_DEV_ROUTE_RE must match ${route}`);
  }
});

test("extension capability SSOT constant is shared identically between capabilityHub and protocol", () => {
  assert.strictEqual(WEB_BRIDGE_CAPABILITIES, KNOWN_EXTENSION_CAPABILITIES);
  assert.deepEqual(
    [...KNOWN_EXTENSION_CAPABILITIES],
    [
      "dash_mux",
      "direct_download",
      "hls_download",
      "youtube_parse",
      "youtube_mux",
      "tiktok_parse",
    ],
  );
});

test("PR #208 Round 2: P1-208-1 single-URL SidePanel sanitization, P2-208-1 dynamic platformCount fallback, and P2-208-2 XHS xsec_token duplicate upgrade", async () => {
  // P1-208-1: single-link extractors MUST run through shared core/urlExtractor.ts
  // (never bypassing via raw matchActiveParseUrl(rawText.trim()) which percent-encodes dirty suffixes).
  const singleLinkCases = [
    [
      "https://jimeng.jianying.com/s/TestCode001/）",
      "https://jimeng.jianying.com/s/TestCode001/",
      "jimeng",
      false,
    ],
    [
      "https://www.doubao.com/thread/x00000000000000000000000000000001\u200B",
      "https://www.doubao.com/thread/x00000000000000000000000000000001",
      "doubao",
      false,
    ],
    [
      "https://jimeng.jianying.com/s/TestCode001/太棒了",
      "https://jimeng.jianying.com/s/TestCode001/",
      "jimeng",
      false,
    ],
    [
      "https://jimeng.jianying.com/s/TestCode001/)",
      "https://jimeng.jianying.com/s/TestCode001/",
      "jimeng",
      false,
    ],
    [
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?xsec_token=abc.",
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?xsec_token=abc",
      "xiaohongshu",
      false,
    ],
    [
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?xsec_token=abc=",
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?xsec_token=abc=",
      "xiaohongshu",
      false,
    ],
    [
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?\nsource=webshare&xsec_token=TOKEN123==",
      "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=TOKEN123==",
      "xiaohongshu",
      false,
    ],
    [
      "\u200Bjimeng.jianying.com/s/TestCode001/?t=8011）",
      "https://jimeng.jianying.com/s/TestCode001/?t=8011",
      "jimeng",
      false,
    ],
  ];

  for (const [raw, wantUrl, wantPlatform, wantFeed] of singleLinkCases) {
    const active = urlMatcher.extractFirstActiveParseUrl(raw);
    assert.ok(active, `extractFirstActiveParseUrl must match ${JSON.stringify(raw)}`);
    assert.equal(active.url, wantUrl, `extractFirstActiveParseUrl cleaned URL mismatch for ${JSON.stringify(raw)}`);
    assert.equal(active.platform, wantPlatform);
    assert.equal(active.isLikelyFeedOrHome, wantFeed);

    const supported = urlMatcher.extractFirstSupportedUrl(raw);
    assert.ok(supported, `extractFirstSupportedUrl must match ${JSON.stringify(raw)}`);
    assert.equal(supported.url, wantUrl, `extractFirstSupportedUrl cleaned URL mismatch for ${JSON.stringify(raw)}`);
    assert.equal(supported.platform, wantPlatform);
    assert.equal(supported.isLikelyFeedOrHome, wantFeed);
  }

  // Balanced parentheses in generic URLs remain preserved; multi-URL snippets still prefer core platforms
  assert.equal(
    urlMatcher.extractFirstActiveParseUrl("https://en.wikipedia.org/wiki/Media_(arts)")?.url,
    "https://en.wikipedia.org/wiki/Media_(arts)",
  );
  assert.equal(
    urlMatcher.extractFirstActiveParseUrl(
      "https://promo.example.com/ad 看作品 https://jimeng.jianying.com/s/TestCode001/）",
    )?.url,
    "https://jimeng.jianying.com/s/TestCode001/",
  );

  // Privacy & anti-SSRF boundaries stay intact on single-link extractors
  for (const unsafe of [
    "https://user:pass@www.youtube.com/watch?v=I9JvDaciaFk",
    "https://www.youtube.com:8443/watch?v=I9JvDaciaFk",
    `${"file"}:///tmp/www.youtube.com/watch?v=I9JvDaciaFk`,
    "http://127.0.0.1:8080/watch?v=I9JvDaciaFk",
    "https://snap.dokitool.com/api/parse",
    "chrome://extensions",
  ]) {
    assert.equal(
      urlMatcher.extractFirstActiveParseUrl(unsafe),
      null,
      `extractFirstActiveParseUrl must reject unsafe input: ${unsafe}`,
    );
    assert.equal(
      urlMatcher.extractFirstSupportedUrl(unsafe),
      null,
      `extractFirstSupportedUrl must reject unsafe input: ${unsafe}`,
    );
  }

  // Structural guard: SidePanelApp.vue consumes urlMatcher's shared single-URL extractors directly
  const sidePanelSrc = await readFile(
    path.join(FRONTEND_ROOT, "src", "extension", "SidePanelApp.vue"),
    "utf8",
  );
  assert.match(sidePanelSrc, /extractFirstActiveParseUrl[\s\S]*from\s+["']\.\/urlMatcher["']/);
  assert.match(sidePanelSrc, /extractFirstSupportedUrl[\s\S]*from\s+["']\.\/urlMatcher["']/);
  assert.doesNotMatch(
    sidePanelSrc,
    /matchActiveParseUrl\s*\(\s*rawText\.trim\(\)/,
    "SidePanelApp.vue must not bypass core/urlExtractor.ts with direct matchActiveParseUrl(rawText.trim())",
  );

  // P2-208-1: SidePanelSettings.vue uses dynamic SUPPORTED_PLATFORM_IDS.length instead of hardcoded ?? 16
  const settingsSrc = await readFile(
    path.join(FRONTEND_ROOT, "src", "extension", "components", "SidePanelSettings.vue"),
    "utf8",
  );
  assert.match(settingsSrc, /res\.platformCount\s*\?\?\s*SUPPORTED_PLATFORM_IDS\.length/);
  assert.doesNotMatch(settingsSrc, /res\.platformCount\s*\?\?\s*16\b/);

  // P2-208-2: Xiaohongshu duplicate in-place upgrade when later copy carries xsec_token
  const xhsBareFirst = [
    "https://www.xiaohongshu.com/explore/66a1b2c3d4e5f6a7b8c9d0e1",
    "https://jimeng.jianying.com/s/TestCode001/?t=8011",
    "https://www.xiaohongshu.com/discovery/item/66a1b2c3d4e5f6a7b8c9d0e1?xsec_token=REAL_TOK_123&xsec_source=pc_share",
  ].join("\n");
  for (const fn of [
    urlMatcher.extractSupportedUrlsFromText,
    urlMatcher.extractActiveParseUrlsFromText,
  ]) {
    const res = fn(xhsBareFirst);
    assert.equal(res.items.length, 2);
    assert.equal(res.duplicateCount, 1);
    assert.equal(res.items[0].platform, "xiaohongshu", "upgraded item must stay in its original position");
    assert.ok(
      res.items[0].url.includes("xsec_token=REAL_TOK_123"),
      `expected duplicate XHS entry to upgrade in place with xsec_token, got ${res.items[0].url}`,
    );
    assert.equal(res.items[1].platform, "jimeng");

    // When the first copy already carries xsec_token, keep first-seen deterministically
    const xhsBothToken = [
      "https://www.xiaohongshu.com/explore/66a1b2c3d4e5f6a7b8c9d0e1?xsec_token=FIRST_TOK",
      "https://www.xiaohongshu.com/explore/66a1b2c3d4e5f6a7b8c9d0e1?xsec_token=SECOND_TOK",
    ].join("\n");
    const resBoth = fn(xhsBothToken);
    assert.equal(resBoth.items.length, 1);
    assert.equal(resBoth.duplicateCount, 1);
    assert.ok(resBoth.items[0].url.includes("xsec_token=FIRST_TOK"));
  }
});
