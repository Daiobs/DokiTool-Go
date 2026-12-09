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

test("webPlatformDomains.ts stays in 100% parity with 18-platform backend/config/platforms.json while frozen urlMatcher.ts stays exact 16-platform extension subset", async () => {
  const { registry } = await loadSingleSourcePlatformConfigs();

  assert.deepEqual(
    [...webPlatformDomains.WEB_SUPPORTED_PLATFORM_IDS],
    registry.map((p) => p.id),
  );
  assert.equal(webPlatformDomains.WEB_PLATFORM_DOMAIN_SPECS.length, 18);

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

  // Shipped Chrome MV3 extension v0.1.14 intentionally remains frozen on its 16-platform subset
  // (pure-Web platforms jimeng/doubao require zero extension diff).
  assert.equal(urlMatcher.PLATFORM_DOMAIN_SPECS.length, 16);
  for (const spec of urlMatcher.PLATFORM_DOMAIN_SPECS) {
    const src = registryById.get(spec.id);
    assert.ok(src, `extension platform ${spec.id} must exist in backend/config/platforms.json`);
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
