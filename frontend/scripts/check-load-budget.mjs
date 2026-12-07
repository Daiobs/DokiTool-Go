// Inspect the production import graph, not a warmed developer browser.
// Dual-tier (Soft Warn / Hard Fail) transfer-size and structural async-isolation gate.
// For real browser Web Vitals & interaction latency, run `npm run bench:load-perf`.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

export const DEFAULT_LOAD_BUDGET_TIERS = Object.freeze({
  initialJavaScriptBytes: Object.freeze({ soft: 120_000, hard: 150_000 }),
  initialCssBytes: Object.freeze({ soft: 16_000, hard: 20_000 }),
  initialHtmlBytes: Object.freeze({ soft: 18_000, hard: 24_000 }),
  conservativeInitialBytes: Object.freeze({ soft: 230_000, hard: 280_000 }),
  parsePhaseAsyncJsBytes: Object.freeze({ soft: 160_000, hard: null }),
});

const TEXT_COMPRESSIBLE_RE = /\.(?:html|js|css|svg)$/i;

function compressTextSizes(data) {
  const gzBytes = gzipSync(data).length;
  const brBytes = brotliCompressSync(data, {
    params: {
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
    },
  }).length;
  return { gzBytes, brBytes };
}

export function evaluateLoadBudgets(
  metrics,
  tiers = DEFAULT_LOAD_BUDGET_TIERS,
) {
  const warnings = [];
  const failures = [];
  for (const [metric, limits] of Object.entries(tiers)) {
    const value = Number(metrics?.[metric]);
    if (!Number.isFinite(value)) {
      failures.push(`${metric}: missing or non-finite value (${metrics?.[metric]})`);
      continue;
    }
    if (typeof limits?.hard === "number" && value > limits.hard) {
      failures.push(
        `${metric}: ${value} B exceeds hard budget ${limits.hard} B (soft=${limits.soft ?? "none"} B)`,
      );
    } else if (typeof limits?.soft === "number" && value > limits.soft) {
      warnings.push(
        `${metric}: ${value} B exceeds soft budget ${limits.soft} B (hard=${limits.hard ?? "observability-only"} B)`,
      );
    }
  }
  return {
    passed: failures.length === 0,
    warnings,
    failures,
  };
}

export async function analyzeDistLoadBudget(
  distUrl = new URL("../dist/", import.meta.url),
  tiers = DEFAULT_LOAD_BUDGET_TIERS,
) {
  const manifest = JSON.parse(
    await readFile(new URL(".vite/manifest.json", distUrl), "utf8"),
  );
  const keys = new Set();
  const files = new Set(["index.html"]);
  function visit(key, visitedKeys, collectedFiles) {
    if (visitedKeys.has(key)) return;
    visitedKeys.add(key);
    const entry = manifest[key];
    assert.ok(entry, `Missing manifest entry: ${key}`);
    for (const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]) {
      collectedFiles.add(file);
    }
    for (const dependency of entry.imports ?? []) {
      visit(dependency, visitedKeys, collectedFiles);
    }
  }
  visit("index.html", keys, files);

  const resultKey = "src/components/ResultSection.vue";
  const particlesKey = "src/components/ParticlesCanvas.vue";
  const jszipKey = Object.keys(manifest).find(
    (key) =>
      key.toLowerCase().includes("jszip") ||
      String(manifest[key]?.name ?? "").toLowerCase().includes("jszip") ||
      String(manifest[key]?.file ?? "").toLowerCase().includes("jszip"),
  );
  const streamingZipKey =
    manifest["src/core/zip/streamingStoreZip.ts"]
      ? "src/core/zip/streamingStoreZip.ts"
      : Object.keys(manifest).find((key) => manifest[key].name === "streamingStoreZip");
  const webZipSinkKey =
    manifest["src/core/zip/webOpfsZipSink.ts"]
      ? "src/core/zip/webOpfsZipSink.ts"
      : Object.keys(manifest).find((key) => manifest[key].name === "webOpfsZipSink");
  const youtubeHelperKey = "src/utils/youtubeHelperCore.js";
  const youtubeHelperChunkKey = manifest[youtubeHelperKey]
    ? youtubeHelperKey
    : Object.keys(manifest).find((key) => manifest[key].name === "youtubeHelperCore");
  const youtubeValidationKey = "src/utils/youtube/helperValidation.js";
  const youtubeValidationChunkKey = manifest[youtubeValidationKey]
    ? youtubeValidationKey
    : Object.keys(manifest).find((key) => manifest[key].name === "helperValidation");
  const mediaDownloadKey = "src/composables/useMediaDownload.ts";
  const mediaDownloadChunkKey = manifest[mediaDownloadKey]
    ? mediaDownloadKey
    : Object.keys(manifest).find((key) => manifest[key].name === "useMediaDownload");
  const downloadCardKey = "src/components/DownloadCard.vue";
  const extensionModalKey = "src/components/ExtensionDownloadModal.vue";
  const platformLandingSectionKey = "src/components/PlatformLandingSection.vue";
  const extensionGuidePageKey = "src/components/ExtensionGuidePage.vue";
  const batchParsePageKey = "src/components/BatchParsePage.vue";
  const platformLandingZhKey = "src/seo/platformLandingContent.zh.ts";
  const platformLandingEnKey = "src/seo/platformLandingContent.en.ts";

  assert.ok(manifest[resultKey]?.isDynamicEntry, "Result UI must remain an independent async chunk");
  assert.ok(manifest[particlesKey]?.isDynamicEntry, "ParticlesCanvas must remain an independent async chunk");
  assert.equal(
    jszipKey,
    undefined,
    "JSZip must stay out of Web SPA dist entirely (replaced by shared core/zip/streamingStoreZip)",
  );
  assert.ok(
    streamingZipKey && manifest[streamingZipKey]?.isDynamicEntry,
    "StreamingStoreZip must remain an independent async chunk",
  );
  assert.ok(
    webZipSinkKey && manifest[webZipSinkKey]?.isDynamicEntry,
    "WebOpfsZipSink must remain an independent async chunk",
  );
  assert.equal(
    youtubeHelperChunkKey,
    undefined,
    "Heavy youtubeHelperCore.js must stay out of Web SPA dist entirely (extension-only)",
  );
  assert.ok(
    youtubeValidationChunkKey && manifest[youtubeValidationChunkKey]?.isDynamicEntry,
    "YouTube helperValidation must remain an independent async chunk",
  );
  assert.ok(
    mediaDownloadChunkKey && manifest[mediaDownloadChunkKey]?.isDynamicEntry,
    "Media download composable must remain an independent async chunk",
  );
  assert.ok(manifest[downloadCardKey]?.isDynamicEntry, "Download card UI must remain an independent async chunk");
  assert.ok(
    manifest[extensionModalKey]?.isDynamicEntry,
    "Extension download modal must remain an independent async chunk",
  );
  assert.ok(
    manifest[platformLandingSectionKey]?.isDynamicEntry,
    "PlatformLandingSection must remain an independent async chunk",
  );
  assert.ok(
    manifest[extensionGuidePageKey]?.isDynamicEntry,
    "ExtensionGuidePage must remain an independent async chunk",
  );
  assert.ok(
    manifest[batchParsePageKey]?.isDynamicEntry,
    "BatchParsePage must remain an independent async chunk",
  );
  assert.ok(
    manifest[platformLandingZhKey]?.isDynamicEntry &&
      manifest[platformLandingEnKey]?.isDynamicEntry,
    "Platform landing ZH/EN SEO copy catalogs must remain independent async chunks",
  );
  assert.ok(
    !keys.has(resultKey) &&
      !keys.has(particlesKey) &&
      !keys.has(streamingZipKey) &&
      !keys.has(webZipSinkKey),
    "Result UI, ParticlesCanvas, and StreamingStoreZip must not be in the initial static import graph",
  );
  assert.ok(
    !keys.has(youtubeHelperKey) &&
      !keys.has(youtubeValidationKey) &&
      !keys.has(youtubeValidationChunkKey) &&
      !keys.has(mediaDownloadKey) &&
      !keys.has(mediaDownloadChunkKey) &&
      !keys.has(downloadCardKey) &&
      !keys.has(extensionModalKey),
    "youtubeHelperCore, helperValidation, useMediaDownload, DownloadCard, and ExtensionDownloadModal must not be in the initial static import graph",
  );

  const forbiddenInitialChunkTokens = [
    "downloadI18n",
    "errorGuidance",
    "parseErrorI18n",
    "extendedIconPaths",
    "executionPlanner",
    "headMeta",
    "PlatformLandingSection",
    "ExtensionGuidePage",
    "BatchParsePage",
    "useBatchParser",
    "batchUrlExtractor",
    "rateLimitPacer",
    "batchMediaHelpers",
    "platformLandingContent",
  ];
  for (const token of forbiddenInitialChunkTokens) {
    assert.ok(
      ![...keys].some((key) => key.includes(token)) &&
        ![...files].some((file) => file.includes(token)),
      `${token} must remain outside the index.html initial static import graph`,
    );
  }

  assert.ok(
    manifest["monitor.html"],
    "Expected monitor.html multi-page entry in Vite manifest",
  );
  const isMonitorArtifact = (value) =>
    typeof value === "string" &&
    (value === "monitor.html" ||
      value.startsWith("src/monitor/") ||
      value.includes("assets/monitor-"));
  assert.ok(
    ![...keys].some(isMonitorArtifact) && ![...files].some(isMonitorArtifact),
    "Monitor dashboard chunks and assets must not enter index.html initial static import graph",
  );

  const assetNames = await readdir(new URL("assets/", distUrl));
  assert.ok(
    !assetNames.some((name) => /\.(woff2?|ttf|otf)$/i.test(name)),
    "UI must not regain external font dependencies",
  );

  const measured = [];
  for (const file of [...files].sort()) {
    const data = await readFile(new URL(file, distUrl));
    if (TEXT_COMPRESSIBLE_RE.test(file)) {
      const { gzBytes, brBytes } = compressTextSizes(data);
      measured.push({
        file,
        rawBytes: data.length,
        estimatedTransferBytes: gzBytes,
        brotliTransferBytes: brBytes,
      });
    } else {
      measured.push({
        file,
        rawBytes: data.length,
        estimatedTransferBytes: data.length,
        brotliTransferBytes: data.length,
      });
    }
  }

  // Parse-phase async JS observability: static closure of ResultSection excluding already-loaded initial files
  const parsePhaseKeys = new Set();
  const parsePhaseFiles = new Set();
  visit(resultKey, parsePhaseKeys, parsePhaseFiles);
  let parsePhaseAsyncJsBytes = 0;
  let parsePhaseAsyncJsBrotliBytes = 0;
  for (const file of [...parsePhaseFiles].sort()) {
    if (files.has(file) || !file.endsWith(".js")) continue;
    const data = await readFile(new URL(file, distUrl));
    const { gzBytes, brBytes } = compressTextSizes(data);
    parsePhaseAsyncJsBytes += gzBytes;
    parsePhaseAsyncJsBrotliBytes += brBytes;
  }

  const sumGz = (predicate) =>
    measured
      .filter(predicate)
      .reduce((bytes, item) => bytes + item.estimatedTransferBytes, 0);
  const sumBr = (predicate) =>
    measured
      .filter(predicate)
      .reduce((bytes, item) => bytes + item.brotliTransferBytes, 0);

  const metrics = {
    initialJavaScriptBytes: sumGz((item) => item.file.endsWith(".js")),
    initialCssBytes: sumGz((item) => item.file.endsWith(".css")),
    initialHtmlBytes: sumGz((item) => item.file === "index.html"),
    conservativeInitialBytes: sumGz(() => true),
    parsePhaseAsyncJsBytes,
  };
  const brotli = {
    initialJavaScriptBytes: sumBr((item) => item.file.endsWith(".js")),
    initialCssBytes: sumBr((item) => item.file.endsWith(".css")),
    initialHtmlBytes: sumBr((item) => item.file === "index.html"),
    conservativeInitialBytes: sumBr(() => true),
    parsePhaseAsyncJsBytes: parsePhaseAsyncJsBrotliBytes,
  };

  const evaluation = evaluateLoadBudgets(metrics, tiers);

  return {
    ...metrics,
    brotli,
    budgets: tiers,
    warnings: evaluation.warnings,
    failures: evaluation.failures,
    passed: evaluation.passed,
    note: "Gzip (level 6) is used for soft/hard budget gates; Brotli (q11) reports actual Chrome+Caddy wire transfer. conservativeInitialBytes counts static lazy platform artwork and touch icon. Run `npm run bench:load-perf` for real Headless Chrome Web Vitals & interaction latency.",
    files: measured,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const strictSoft = process.argv.includes("--strict-soft");
  const summary = await analyzeDistLoadBudget();
  console.log(JSON.stringify(summary, null, 2));
  for (const warn of summary.warnings) {
    console.warn(`[load-budget WARN] ${warn}`);
  }
  if (!summary.passed) {
    for (const fail of summary.failures) {
      console.error(`[load-budget FAIL] ${fail}`);
    }
    process.exit(1);
  }
  if (strictSoft && summary.warnings.length > 0) {
    console.error("[load-budget FAIL] --strict-soft enabled and soft budget warnings present");
    process.exit(1);
  }
}
