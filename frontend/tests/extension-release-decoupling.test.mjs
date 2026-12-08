import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { build as viteBuild } from "vite";
import vue from "@vitejs/plugin-vue";
import { createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { loadSfc } from "./helpers/loadSfc.mjs";

import {
  DOKITOOL_EXTENSION_MANIFEST_KEY,
  buildExtension,
  computeExtensionContentHashes,
  deriveExtensionIdFromManifestKey,
  packageExtensionZip,
} from "../scripts/build-extension.mjs";
import {
  DEFAULT_BASELINE_PATH,
  buildAdvancedBaselineFromVerifiedRelease,
  evaluateExtensionReleaseBaseline,
  verifyOfficialReleaseManifestProvenance,
} from "../scripts/check-extension-release-baseline.mjs";
import { checkForExtensionUpdate } from "../src/extension/versionCheck.ts";
import { runArchitectureBoundaryCheck } from "../scripts/check-architecture-boundaries.mjs";
import { EXTENSION_RELEASE_ID } from "../src/core/extensionIdentity.ts";
import {
  LATEST_EXTENSION_VERSION,
  buildExtensionDownloadFilename,
  createCompiledDownloadableExtensionRelease,
  evaluateExtensionVersionRelation,
  parseExtensionVersionPayload,
  resolveDownloadableExtensionRelease,
  resolveEffectiveLatestExtensionVersion,
} from "../src/core/extensionRelease.ts";
import { useExtensionRuntime } from "../src/composables/useExtensionRuntime.ts";
import { createExtensionTaskStateMapper } from "../src/composables/download/extensionTaskStateMapper.ts";
import { formatDownloadText } from "../src/utils/downloadI18n.ts";
import {
  OWNER_CAPSULE_EXCLUDED_CONTENT_BOUNDARY_CODES,
  OWNER_CAPSULE_EXCLUDED_NON_UPSTREAM_CODES,
  OWNER_CAPSULE_EXCLUDED_SERVICE_UNCONFIGURED_CODES,
  computeOwnerTodayCapsuleSummary,
  parseOwnerCapsuleStats,
} from "../src/extension/ownerStatsCapsule.ts";
import {
  EXCLUDED_CONTENT_BOUNDARY_CODES,
  EXCLUDED_NON_UPSTREAM_CODES,
  EXCLUDED_SERVICE_UNCONFIGURED_CODES,
  computeDailyBucketSla,
} from "../src/monitor/slaMetrics.ts";
import {
  computeTodayVsYesterday,
  isValidStatsSnapshot,
} from "../src/monitor/statsTypes.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(frontendRoot, "..");

test("PR-A1 counterfactual: changing extension version produces 0 JS/CSS/HTML/chunk drift and identical logicSha256", async () => {
  const tmpRoot = await fsp.mkdtemp(
    path.join(os.tmpdir(), "dokitool-ext-decouple-"),
  );
  try {
    const outA = path.join(tmpRoot, "ext-a");
    const outB = path.join(tmpRoot, "ext-b");
    const zipA = path.join(tmpRoot, "pkg", "dokitool-chrome-extension.zip");

    const resA = await buildExtension({
      outDir: outA,
      quiet: true,
      manifestVersionOverride: "0.1.13",
    });
    const resB = await buildExtension({
      outDir: outB,
      quiet: true,
      manifestVersionOverride: "9.9.9",
    });

    assert.equal(resA.manifest.version, "0.1.13");
    assert.equal(resB.manifest.version, "9.9.9");

    const hashesA = await computeExtensionContentHashes(outA);
    const hashesB = await computeExtensionContentHashes(outB);

    assert.equal(hashesA.fileCount, hashesB.fileCount);
    assert.notEqual(
      hashesA.contentSha256,
      hashesB.contentSha256,
      "contentSha256 must change when manifest.json.version changes",
    );
    assert.equal(
      hashesA.logicSha256,
      hashesB.logicSha256,
      "logicSha256 must be strictly 0 diff when only version changes",
    );

    const pathsA = Object.keys(hashesA.entries).sort();
    const pathsB = Object.keys(hashesB.entries).sort();
    assert.deepEqual(
      pathsA,
      pathsB,
      "Chunk filenames and file inventory must remain 100% identical across version-only changes",
    );

    const diffPaths = pathsA.filter(
      (rel) => hashesA.entries[rel] !== hashesB.entries[rel],
    );
    assert.deepEqual(
      diffPaths,
      ["INSTALL-UPGRADE.txt", "manifest.json"],
      `Only manifest.json and INSTALL-UPGRADE.txt may change across version-only changes; got: ${diffPaths.join(", ")}`,
    );

    for (const rel of pathsA) {
      if (!rel.endsWith(".js") && !rel.endsWith(".mjs")) continue;
      const jsA = await fsp.readFile(path.join(outA, rel), "utf8");
      const jsB = await fsp.readFile(path.join(outB, rel), "utf8");
      assert.equal(
        jsA.includes("0.1.13"),
        false,
        `${rel} must not inline version literal "0.1.13"`,
      );
      assert.equal(
        jsB.includes("9.9.9"),
        false,
        `${rel} must not inline version literal "9.9.9"`,
      );
    }

    // manifestVersionOverride + zipOut must fail closed
    await assert.rejects(
      () =>
        buildExtension({
          outDir: path.join(tmpRoot, "ext-reject"),
          zipOut: path.join(tmpRoot, "reject.zip"),
          quiet: true,
          manifestVersionOverride: "9.9.9",
        }),
      /Refusing to package a manifestVersionOverride/,
    );

    // Production packaged ZIP hashes must match unpacked directory hashes identically
    const outProd = path.join(tmpRoot, "ext-prod");
    await buildExtension({ outDir: outProd, zipOut: zipA, quiet: true });
    const dirHashes = await computeExtensionContentHashes(outProd);
    const zipPathHashes = await computeExtensionContentHashes(zipA);
    const zipBufHashes = await computeExtensionContentHashes(
      await fsp.readFile(zipA),
    );
    assert.equal(zipPathHashes.contentSha256, dirHashes.contentSha256);
    assert.equal(zipPathHashes.logicSha256, dirHashes.logicSha256);
    assert.equal(zipBufHashes.contentSha256, dirHashes.contentSha256);
    assert.equal(zipBufHashes.logicSha256, dirHashes.logicSha256);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("PR-A1 CWD independence: invoking build-extension.mjs from repo root vs frontend/ produces byte-identical outputs", async () => {
  const tmpRoot = await fsp.mkdtemp(
    path.join(os.tmpdir(), "dokitool-ext-cwd-"),
  );
  try {
    const outFromRepo = path.join(tmpRoot, "from-repo");
    const outFromFrontend = path.join(tmpRoot, "from-frontend");

    execFileSync(
      process.execPath,
      [
        path.join("frontend", "scripts", "build-extension.mjs"),
        "--quiet",
        "--out-dir",
        outFromRepo,
      ],
      { cwd: repoRoot, stdio: "pipe" },
    );
    execFileSync(
      process.execPath,
      [
        path.join("scripts", "build-extension.mjs"),
        "--quiet",
        "--out-dir",
        outFromFrontend,
      ],
      { cwd: frontendRoot, stdio: "pipe" },
    );

    const hRepo = await computeExtensionContentHashes(outFromRepo);
    const hFe = await computeExtensionContentHashes(outFromFrontend);
    assert.equal(
      hRepo.entries["background.js"],
      hFe.entries["background.js"],
      "background.js must be 100% CWD-independent (esbuild absWorkingDir)",
    );
    assert.equal(hRepo.contentSha256, hFe.contentSha256);
    assert.equal(hRepo.logicSha256, hFe.logicSha256);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("PR-A1 Owner capsule: SLA parity with monitor/statsTypes, forward schema tolerance, malformed rejection, and raw degradation", () => {
  const richSnapshot = {
    started_at: "2026-12-08T00:00:00Z",
    generated_at: "2026-12-08T08:00:00Z",
    uptime_seconds: 28800,
    requests: {
      total: 200,
      by_channel: { anonymous: 150, owner: 50 },
      by_platform_code_channel: [],
    },
    cache: {
      enabled: true,
      entries: 12,
      bytes: 4096,
      max_entries: 1000,
      max_bytes: 10485760,
      total: { hits: 10, misses: 20, singleflight_shared: 1, uncacheable: 0 },
      by_channel: {
        anonymous: { hits: 8, misses: 15, singleflight_shared: 1, uncacheable: 0 },
        owner: { hits: 2, misses: 5, singleflight_shared: 0, uncacheable: 0 },
      },
    },
    admission: {
      fast: { active: 0, queued: 0, concurrency_limit: 10, queue_limit: 20, waited: 0, granted: 0, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0 },
      slow: { active: 0, queued: 0, concurrency_limit: 2, queue_limit: 4, waited: 0, granted: 0, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0 },
      owner: { active: 0, queued: 0, concurrency_limit: 4, queue_limit: 8, waited: 0, granted: 0, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0 },
    },
    api_keys: [],
    ytdlp: {
      active: 0,
      concurrency_limit: 2,
      total: { acquired_count: 0, wait_count: 0, canceled_count: 0, wait_ms_total: 0, wait_ms_max: 0, wait_ms: { count: 0, sum_ms: 0, max_ms: 0, buckets: { "<=10": 0, "<=50": 0, "<=100": 0, "<=250": 0, "<=500": 0, "<=1000": 0, "<=2500": 0, "<=5000": 0, "<=10000": 0, "<=30000": 0, "+Inf": 0 } } },
      by_channel: {
        anonymous: { acquired_count: 0, wait_count: 0, canceled_count: 0, wait_ms_total: 0, wait_ms_max: 0, wait_ms: { count: 0, sum_ms: 0, max_ms: 0, buckets: { "<=10": 0, "<=50": 0, "<=100": 0, "<=250": 0, "<=500": 0, "<=1000": 0, "<=2500": 0, "<=5000": 0, "<=10000": 0, "<=30000": 0, "+Inf": 0 } } },
        owner: { acquired_count: 0, wait_count: 0, canceled_count: 0, wait_ms_total: 0, wait_ms_max: 0, wait_ms: { count: 0, sum_ms: 0, max_ms: 0, buckets: { "<=10": 0, "<=50": 0, "<=100": 0, "<=250": 0, "<=500": 0, "<=1000": 0, "<=2500": 0, "<=5000": 0, "<=10000": 0, "<=30000": 0, "+Inf": 0 } } },
      },
    },
    shanghai: {
      enabled: true,
      mode: "pull",
      waiting_workers: 3,
      queued_tasks: 0,
      pending_tasks: 0,
      total: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
      by_channel: {
        anonymous: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
        owner: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
      },
      by_platform: {
        douyin: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
        bilibili: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
      },
    },
    parse_latency_ms: {
      total: { count: 0, sum_ms: 0, max_ms: 0, buckets: { "<=10": 0, "<=50": 0, "<=100": 0, "<=250": 0, "<=500": 0, "<=1000": 0, "<=2500": 0, "<=5000": 0, "<=10000": 0, "<=30000": 0, "+Inf": 0 } },
      by_channel: {
        anonymous: { count: 0, sum_ms: 0, max_ms: 0, buckets: { "<=10": 0, "<=50": 0, "<=100": 0, "<=250": 0, "<=500": 0, "<=1000": 0, "<=2500": 0, "<=5000": 0, "<=10000": 0, "<=30000": 0, "+Inf": 0 } },
        owner: { count: 0, sum_ms: 0, max_ms: 0, buckets: { "<=10": 0, "<=50": 0, "<=100": 0, "<=250": 0, "<=500": 0, "<=1000": 0, "<=2500": 0, "<=5000": 0, "<=10000": 0, "<=30000": 0, "+Inf": 0 } },
      },
    },
    runtime: {
      version: "7ba6df8",
      shanghai_mode: "pull",
      shanghai_bilibili: true,
      bilibili_dash: true,
      youtube_helper: true,
      xhs_transport: "chrome131",
      ytdlp_enabled: true,
      ytdlp_generic_enabled: false,
      tbvideo_pipigx: true,
      tbvideo_zuiyou: true,
      stats_persistence_enabled: true,
    },
    daily: [
      {
        date: "2026-12-08",
        total: 150,
        ok: 118,
        failed: 32,
        cache_hits: 20,
        shanghai_hits: 15,
        latency_ms: { p50_ms: 120, p95_ms: 600, max_ms: 2100 },
        by_platform: {
          bilibili: {
            total: 60,
            ok: 55,
            failed: 5,
            by_code: { OK: 55, UPSTREAM_UNAVAILABLE: 3, UPSTREAM_BLOCKED: 2 },
            content_boundary_unavailable: 2,
            platform_disabled: 1,
            negative_cache_blocked: 1,
            p95_ms: 500,
          },
          tiktok: {
            total: 30,
            ok: 20,
            failed: 10,
            by_code: { OK: 20, UPSTREAM_BLOCKED: 6, RATE_LIMITED: 4 },
            egress_restricted: 4,
            egress_proxied_blocked: 1,
            security_rejected_blocked: 1,
            admission_rate_limited: 2,
            upstream_rate_limited: 2,
            p95_ms: 700,
          },
          vimeo_ondemand: {
            total: 10,
            ok: 6,
            failed: 4,
            by_code: { OK: 6, UPSTREAM_BLOCKED: 4 },
            p95_ms: 400,
          },
          youtube: {
            total: 30,
            ok: 25,
            failed: 5,
            by_code: {
              OK: 25,
              CONTENT_UNAVAILABLE: 3,
              NO_MEDIA: 1,
              SERVICE_NOT_CONFIGURED: 1,
            },
            negative_cache_unavailable: 1,
            p95_ms: 900,
          },
          unknown: {
            total: 20,
            ok: 12,
            failed: 8,
            by_code: { OK: 12, INVALID_INPUT: 5, UPSTREAM_TIMEOUT: 3 },
            p95_ms: 20,
          },
        },
      },
    ],
    hourly: [],
  };

  // 1) Golden cross-equivalence with monitor/statsTypes.computeTodayVsYesterday
  assert.equal(isValidStatsSnapshot(richSnapshot), true);
  const parsed = parseOwnerCapsuleStats(richSnapshot);
  assert.ok(parsed);
  const capsuleSummary = computeOwnerTodayCapsuleSummary(parsed);
  const monitorSummary = computeTodayVsYesterday(richSnapshot);
  assert.equal(capsuleSummary.rateBasis, "effective");
  assert.equal(capsuleSummary.total, monitorSummary.total);
  assert.equal(capsuleSummary.ok, monitorSummary.ok);
  assert.equal(capsuleSummary.failed, monitorSummary.failed);
  assert.equal(capsuleSummary.excludedCount, monitorSummary.excludedCount);
  assert.equal(capsuleSummary.effectiveOk, monitorSummary.effectiveOk);
  assert.equal(capsuleSummary.effectiveTotal, monitorSummary.effectiveTotal);
  assert.equal(capsuleSummary.successRate, monitorSummary.successRate);
  assert.equal(
    capsuleSummary.effectiveSuccessRate,
    monitorSummary.effectiveSuccessRate,
  );

  // 2) Forward schema evolution resilience (mutating unrelated monitor subtrees must NOT 502)
  const evolvedSnapshot = {
    started_at: "2026-12-08T00:00:00Z",
    circuit_breakers: [{ platform: "x", state: "future_quarantined_enum" }],
    youtube_helper: { enabled: true, active_variant: "future_ios_variant" },
    hourly: null,
    ytdlp_pools: null,
    runtime_policy: { future_field: 42 },
    shanghai: { mode: "pull", waiting_workers: 4, extra_future_field: "ok" },
    daily: richSnapshot.daily,
  };
  assert.equal(
    isValidStatsSnapshot(evolvedSnapshot),
    false,
    "legacy strict monitor validator would reject evolved subtrees",
  );
  const parsedEvolved = parseOwnerCapsuleStats(evolvedSnapshot);
  assert.ok(
    parsedEvolved,
    "tolerant Owner capsule parser must accept evolved unrelated subtrees",
  );
  assert.equal(parsedEvolved.shanghai?.waiting_workers, 4);
  assert.equal(
    computeOwnerTodayCapsuleSummary(parsedEvolved).effectiveSuccessRate,
    monitorSummary.effectiveSuccessRate,
  );

  // 3) Malformed payloads & corrupt arithmetic invariants (R190-04a) must be rejected fail-closed
  for (const bad of [
    null,
    undefined,
    "str",
    [],
    {},
    { broken: true },
    { daily: "bad" },
    { daily: [{ bad: true }] },
    { daily: [] }, // no valid stats anchor
    { started_at: "2026-12-08T00:00:00Z", daily: [{ date: "2026-12-08", total: 10, ok: 11, failed: 0 }] }, // ok > total
    { started_at: "2026-12-08T00:00:00Z", daily: [{ date: "2026-12-08", total: 10, ok: 8, failed: 50 }] }, // failed > total
    { started_at: "2026-12-08T00:00:00Z", daily: [{ date: "2026-12-08", total: 10, ok: 6, failed: 3 }] }, // ok + failed !== total
    { started_at: "2026-12-08T00:00:00Z", daily: [{ date: "2026-12-08", total: 10.5, ok: 8, failed: 2 }] }, // fractional float
    { started_at: "2026-12-08T00:00:00Z", daily: [{ date: "2026-12-08", total: -1, ok: 0, failed: 0 }] }, // negative total
    { started_at: "2026-12-08T00:00:00Z", daily: [{ date: "2026-12-08", total: Number.NaN, ok: 0, failed: 0 }] }, // NaN
  ]) {
    assert.equal(
      parseOwnerCapsuleStats(bad),
      null,
      `expected malformed payload ${JSON.stringify(bad)} to be rejected`,
    );
  }

  // 4) Fresh-boot empty daily with valid anchor succeeds cleanly
  const freshBoot = parseOwnerCapsuleStats({
    started_at: "2026-12-08T00:00:00Z",
    daily: [],
    shanghai: { mode: "pull", waiting_workers: 1 },
  });
  assert.ok(freshBoot);
  const freshSummary = computeOwnerTodayCapsuleSummary(freshBoot);
  assert.equal(freshSummary.rateBasis, "empty");
  assert.equal(freshSummary.total, 0);
  assert.equal(freshSummary.effectiveSuccessRate, null);

  // 5) Missing, empty, corrupted, or sum-mismatched by_platform degrades honestly to raw rate (R190-04b/c)
  const degradationCases = [
    {
      label: "missing by_platform",
      bucket: { date: "2026-12-08", total: 100, ok: 85, failed: 15 },
    },
    {
      label: "empty by_platform object when total > 0",
      bucket: { date: "2026-12-08", total: 100, ok: 85, failed: 15, by_platform: {} },
    },
    {
      label: "platform missing by_code when failed > 0",
      bucket: {
        date: "2026-12-08",
        total: 100,
        ok: 85,
        failed: 15,
        by_platform: { bilibili: { total: 100, ok: 85, failed: 15 } },
      },
    },
    {
      label: "platform by_code contains negative/non-integer count",
      bucket: {
        date: "2026-12-08",
        total: 100,
        ok: 85,
        failed: 15,
        by_platform: {
          bilibili: { total: 100, ok: 85, failed: 15, by_code: { OK: 85, INVALID_INPUT: -1, UPSTREAM_TIMEOUT: 15 } },
        },
      },
    },
    {
      label: "platform by_code non-OK sum does not match platform failed",
      bucket: {
        date: "2026-12-08",
        total: 100,
        ok: 85,
        failed: 15,
        by_platform: {
          bilibili: { total: 100, ok: 85, failed: 15, by_code: { OK: 85, INVALID_INPUT: 5 } },
        },
      },
    },
    {
      label: "platform exclusion sub-counter corrupted (negative or > failed)",
      bucket: {
        date: "2026-12-08",
        total: 100,
        ok: 85,
        failed: 15,
        by_platform: {
          bilibili: {
            total: 100,
            ok: 85,
            failed: 15,
            by_code: { OK: 85, RATE_LIMITED: 15 },
            admission_rate_limited: 99,
          },
        },
      },
    },
    {
      label: "platform failed field invalid string",
      bucket: {
        date: "2026-12-08",
        total: 100,
        ok: 85,
        failed: 15,
        by_platform: {
          bilibili: {
            total: 100,
            ok: 85,
            failed: "bad",
            by_code: { OK: 85, UPSTREAM_TIMEOUT: 15 },
          },
        },
      },
    },
    {
      label: "platform totals sum mismatch against bucket totals",
      bucket: {
        date: "2026-12-08",
        total: 100,
        ok: 85,
        failed: 15,
        by_platform: {
          bilibili: {
            total: 50,
            ok: 45,
            failed: 5,
            by_code: { OK: 45, UPSTREAM_TIMEOUT: 5 },
          },
        },
      },
    },
  ];
  for (const { label, bucket } of degradationCases) {
    const parsedDegraded = parseOwnerCapsuleStats({
      started_at: "2026-12-08T00:00:00Z",
      daily: [bucket],
    });
    assert.ok(parsedDegraded, `expected valid top-level bucket to parse for degradation case: ${label}`);
    const sum = computeOwnerTodayCapsuleSummary(parsedDegraded);
    assert.equal(sum.rateBasis, "raw", `case "${label}" MUST degrade to raw rateBasis`);
    assert.equal(sum.successRate, 85);
    assert.equal(sum.effectiveSuccessRate, 85);
    assert.equal(sum.excludedCount, 0);
  }

  // Direct defensive guard: manually constructed corrupt stats (failed > total) must NEVER fabricate 100%
  const directCorruptSummary = computeOwnerTodayCapsuleSummary({
    daily: [
      {
        date: "2026-12-08",
        total: 10,
        ok: 8,
        failed: 50,
        by_platform: {
          unknown: {
            total: 10,
            ok: 8,
            failed: 2,
            by_code: { OK: 8, INVALID_INPUT: 2 },
          },
        },
      },
    ],
  });
  assert.equal(directCorruptSummary.rateBasis, "raw");
  assert.equal(directCorruptSummary.effectiveSuccessRate, 80);

  // 6) R190-04d: Long-term SLA taxonomy drift guard against monitor/slaMetrics.ts (test-time only)
  assert.deepEqual(
    [...OWNER_CAPSULE_EXCLUDED_NON_UPSTREAM_CODES].sort(),
    [...EXCLUDED_NON_UPSTREAM_CODES].sort(),
    "EXCLUDED_NON_UPSTREAM_CODES drifted from monitor/slaMetrics.ts",
  );
  assert.deepEqual(
    [...OWNER_CAPSULE_EXCLUDED_CONTENT_BOUNDARY_CODES].sort(),
    [...EXCLUDED_CONTENT_BOUNDARY_CODES].sort(),
    "EXCLUDED_CONTENT_BOUNDARY_CODES drifted from monitor/slaMetrics.ts",
  );
  assert.deepEqual(
    [...OWNER_CAPSULE_EXCLUDED_SERVICE_UNCONFIGURED_CODES].sort(),
    [...EXCLUDED_SERVICE_UNCONFIGURED_CODES].sort(),
    "EXCLUDED_SERVICE_UNCONFIGURED_CODES drifted from monitor/slaMetrics.ts",
  );

  // Multi-vector per-code & attribution matrix cross-checked directly against computeDailyBucketSla
  const parityVectors = [
    ...[...EXCLUDED_NON_UPSTREAM_CODES].map((code) => ({
      name: `non-upstream:${code}`,
      platform: "unknown",
      entry: { total: 20, ok: 15, failed: 5, by_code: { OK: 15, [code]: 3, UPSTREAM_TIMEOUT: 2 } },
    })),
    ...[...EXCLUDED_CONTENT_BOUNDARY_CODES].map((code) => ({
      name: `content-boundary:${code}`,
      platform: "youtube",
      entry: { total: 20, ok: 14, failed: 6, by_code: { OK: 14, [code]: 4, UPSTREAM_TIMEOUT: 2 } },
    })),
    ...[...EXCLUDED_SERVICE_UNCONFIGURED_CODES].map((code) => ({
      name: `service-unconfigured:${code}`,
      platform: "youtube",
      entry: { total: 20, ok: 16, failed: 4, by_code: { OK: 16, [code]: 3, UPSTREAM_TIMEOUT: 1 } },
    })),
    {
      name: "rate-limit-split",
      platform: "douyin",
      entry: {
        total: 20,
        ok: 10,
        failed: 10,
        by_code: { OK: 10, RATE_LIMITED: 10 },
        admission_rate_limited: 4,
        upstream_rate_limited: 6,
      },
    },
    {
      name: "upstream-blocked-full-attribution",
      platform: "tiktok",
      entry: {
        total: 30,
        ok: 15,
        failed: 15,
        by_code: { OK: 15, UPSTREAM_BLOCKED: 15 },
        egress_restricted: 3,
        egress_proxied_blocked: 2,
        content_boundary_blocked: 2,
        security_rejected_blocked: 1,
        negative_cache_blocked: 2,
      },
    },
    {
      name: "vimeo-blocked-fallback",
      platform: "vimeo",
      entry: {
        total: 20,
        ok: 12,
        failed: 8,
        by_code: { OK: 12, UPSTREAM_BLOCKED: 8 },
        egress_restricted: 2,
      },
    },
    {
      name: "upstream-unavailable-attribution",
      platform: "bilibili",
      entry: {
        total: 20,
        ok: 11,
        failed: 9,
        by_code: { OK: 11, UPSTREAM_UNAVAILABLE: 9 },
        platform_disabled: 3,
        content_boundary_unavailable: 2,
      },
    },
    {
      name: "content-unavailable-negative-cache",
      platform: "xhs",
      entry: {
        total: 20,
        ok: 14,
        failed: 6,
        by_code: { OK: 14, CONTENT_UNAVAILABLE: 6 },
        negative_cache_unavailable: 2,
      },
    },
  ];
  for (const vec of parityVectors) {
    const bucket = {
      date: "2026-12-08",
      total: vec.entry.total,
      ok: vec.entry.ok,
      failed: vec.entry.failed,
      cache_hits: 0,
      shanghai_hits: 0,
      latency_ms: { p50_ms: 100, p95_ms: 200, max_ms: 300 },
      by_platform: {
        [vec.platform]: {
          ...vec.entry,
          cache_hits: 0,
          p50_ms: 100,
          p95_ms: 200,
          max_ms: 300,
          cold_ok: 0,
          cold_p50_ms: 0,
          cold_p95_ms: 0,
          cold_max_ms: 0,
        },
      },
    };
    const parsedVec = parseOwnerCapsuleStats({
      started_at: "2026-12-08T00:00:00Z",
      daily: [bucket],
    });
    assert.ok(parsedVec, `vector ${vec.name} must parse cleanly`);
    const cap = computeOwnerTodayCapsuleSummary(parsedVec);
    const mon = computeDailyBucketSla(bucket);
    assert.equal(cap.rateBasis, "effective", `vector ${vec.name} should be effective`);
    assert.equal(cap.excludedCount, mon.excludedCount, `excludedCount drift on ${vec.name}`);
    assert.equal(cap.effectiveOk, mon.effectiveOk, `effectiveOk drift on ${vec.name}`);
    assert.equal(cap.effectiveTotal, mon.effectiveTotal, `effectiveTotal drift on ${vec.name}`);
    assert.equal(cap.effectiveSuccessRate, mon.effectiveSuccessRate, `effectiveSuccessRate drift on ${vec.name}`);
  }
});

test("PR-A1/R190-05 Architecture Boundary Gate 4f: blocks relative & @/ runtime imports from monitor/* and version modules while allowing import type and shared src/core/*", () => {
  const tmpRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "dokitool-ext-iso-gate-"),
  );
  try {
    const writeRel = (rel, content) => {
      const abs = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    };
    writeRel(
      "src/style.css",
      "@media (forced-colors: active) { .btn { border: 1px solid ButtonText; } }\n",
    );
    writeRel(
      "src/assets/design-system.css",
      "@media (forced-colors: active) { .ux-btn-primary { border: 1px solid ButtonText; } }\n",
    );
    writeRel(
      "src/extension/badMonitor.ts",
      'import { isValidStatsSnapshot } from "../monitor/statsTypes";\nexport const x = isValidStatsSnapshot;\n',
    );
    writeRel(
      "src/extension/badMonitorAlias.ts",
      'import { computeDailyBucketSla } from "@/monitor/slaMetrics";\nexport const y = computeDailyBucketSla;\n',
    );
    writeRel(
      "src/extension/BadMonitor.vue",
      '<script setup lang="ts">\nimport { computeDailyBucketSla } from "../monitor/slaMetrics";\nvoid computeDailyBucketSla;\n</script>\n',
    );
    writeRel(
      "src/extension/badRelease.ts",
      'import { LATEST_EXTENSION_VERSION } from "../core/extensionRelease";\nexport const v = LATEST_EXTENSION_VERSION;\n',
    );
    writeRel(
      "src/extension/badMeta.ts",
      'import meta from "../core/extensionReleaseMeta.json";\nexport const m = meta;\n',
    );
    writeRel(
      "src/extension/badMetaAlias.ts",
      'import meta from "@/core/extensionReleaseMeta.json";\nexport const m2 = meta;\n',
    );
    writeRel(
      "src/extension/badHub.ts",
      'import { LATEST_EXTENSION_VERSION } from "../core/capabilityHub";\nexport const h = LATEST_EXTENSION_VERSION;\n',
    );
    // Allowed zero-runtime type imports & pure shared src/core/* contracts (MUST NOT trigger 4f)
    writeRel(
      "src/extension/goodSharedAndTypes.ts",
      [
        'import type { StatsSnapshot } from "@/monitor/statsTypes";',
        'import { type KnownExtensionCapability } from "../core/extensionRelease";',
        'import { compareSemver } from "@/core/extensionRuntimeContract";',
        'import { EXTENSION_RELEASE_ID } from "../core/extensionIdentity";',
        "export type S = StatsSnapshot;",
        "export type K = KnownExtensionCapability;",
        "export const ok = [compareSemver, EXTENSION_RELEASE_ID];",
        "",
      ].join("\n"),
    );

    const res = runArchitectureBoundaryCheck({
      frontendRoot: tmpRoot,
      legacyRatchets: {},
    });
    assert.equal(res.passed, false);
    assert.ok(
      res.violations.some(
        (v) =>
          v.includes("[extension-monitor-isolation]") &&
          v.includes("badMonitor.ts"),
      ),
    );
    assert.ok(
      res.violations.some(
        (v) =>
          v.includes("[extension-monitor-isolation]") &&
          v.includes("badMonitorAlias.ts"),
      ),
    );
    assert.ok(
      res.violations.some(
        (v) =>
          v.includes("[extension-monitor-isolation]") &&
          v.includes("BadMonitor.vue"),
      ),
    );
    assert.ok(
      res.violations.some(
        (v) =>
          v.includes("[extension-version-isolation]") &&
          v.includes("badRelease.ts"),
      ),
    );
    assert.ok(
      res.violations.some(
        (v) =>
          v.includes("[extension-version-isolation]") &&
          v.includes("badMeta.ts"),
      ),
    );
    assert.ok(
      res.violations.some(
        (v) =>
          v.includes("[extension-version-isolation]") &&
          v.includes("badMetaAlias.ts"),
      ),
    );
    assert.ok(
      res.violations.some(
        (v) =>
          v.includes("[extension-version-isolation]") &&
          v.includes("badHub.ts"),
      ),
    );
    assert.equal(
      res.violations.some((v) => v.includes("goodSharedAndTypes.ts")),
      false,
      `type-only and pure shared core imports must NOT be rejected: ${JSON.stringify(res.violations)}`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PR-A1 identity parity and extensionTaskStateMapper live latest version override", async () => {
  const releaseMeta = JSON.parse(
    await fsp.readFile(
      path.join(frontendRoot, "src", "core", "extensionReleaseMeta.json"),
      "utf8",
    ),
  );
  assert.equal(EXTENSION_RELEASE_ID, releaseMeta.extensionId);
  assert.equal(
    EXTENSION_RELEASE_ID,
    deriveExtensionIdFromManifestKey(DOKITOOL_EXTENSION_MANIFEST_KEY),
  );
  assert.equal(LATEST_EXTENSION_VERSION, releaseMeta.version);

  const updates = [];
  const toasts = [];
  let requiredCalled = 0;
  const mapper = createExtensionTaskStateMapper({
    videoStore: {
      updateDownload(id, patch) {
        updates.push({ id, patch });
      },
    },
    getLocale: () => "en",
    t: (key, params) => `${key}:${params?.version ?? ""}`,
    showToast: (msg, type) => toasts.push({ msg, type }),
    onRequireExtension: () => {
      requiredCalled += 1;
    },
    taskFor: () => undefined,
    ownsTask: () => true,
    refreshable: () => false,
    unconfirmedExtTasks: new Map(),
    getLatestExtensionVersion: () => "0.9.5",
  });

  mapper.markExtensionUpgradeRequired(42, "UNSUPPORTED_KIND");
  assert.equal(requiredCalled, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].patch.error, "toast_ext_upgrade_required:0.9.5");
  assert.equal(toasts[0].msg, "toast_ext_upgrade_required:0.9.5");
});

test("PR-A2 3-entrypoint extension transitive closure stays decoupled and 100% covered by release-change-surface.py", async () => {
  const repoRoot = path.resolve(frontendRoot, "..");
  const extensionSrcDir = path.join(frontendRoot, "src", "extension");
  const normalizeRepoRel = (absPath) => {
    const resolved = path.resolve(absPath);
    const rel = path.relative(repoRoot, resolved).split(path.sep).join("/");
    if (!rel || rel.startsWith("..") || rel.includes("/node_modules/") || rel.startsWith("node_modules/")) {
      return null;
    }
    return rel;
  };

  // 1) Collect background.ts + hostWhitelist.ts esbuild transitive dependency graph
  const bgMeta = await esbuild.build({
    entryPoints: [path.join(extensionSrcDir, "background.ts")],
    absWorkingDir: frontendRoot,
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
  });
  const hostWhitelistMeta = await esbuild.build({
    entryPoints: [path.join(extensionSrcDir, "hostWhitelist.ts")],
    absWorkingDir: frontendRoot,
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "node",
    target: "es2022",
  });

  // 2) Collect sidepanel.html + offscreen.html Vite/Rollup transitive module graph
  const viteBuilt = await viteBuild({
    configFile: false,
    root: extensionSrcDir,
    base: "./",
    publicDir: false,
    logLevel: "silent",
    plugins: [vue()],
    resolve: {
      alias: {
        "@": path.join(frontendRoot, "src"),
      },
    },
    css: {
      postcss: {
        plugins: [],
      },
    },
    build: {
      write: false,
      assetsInlineLimit: 0,
      chunkSizeWarningLimit: 1200,
      target: "es2022",
      modulePreload: { polyfill: false },
      rollupOptions: {
        input: {
          sidepanel: path.join(extensionSrcDir, "sidepanel.html"),
          offscreen: path.join(extensionSrcDir, "offscreen.html"),
        },
      },
    },
  });

  const bundledClosure = new Set();
  for (const meta of [bgMeta.metafile, hostWhitelistMeta.metafile]) {
    for (const inputKey of Object.keys(meta?.inputs ?? {})) {
      const cleanKey = inputKey.split("?")[0];
      const absPath = path.resolve(frontendRoot, cleanKey);
      if (!fs.existsSync(absPath)) continue;
      const rel = normalizeRepoRel(absPath);
      if (rel) bundledClosure.add(rel);
    }
  }

  const rollupOutputs = Array.isArray(viteBuilt) ? viteBuilt : [viteBuilt];
  for (const out of rollupOutputs) {
    for (const item of out?.output ?? []) {
      if (item?.type !== "chunk" || !item.modules) continue;
      for (const rawId of Object.keys(item.modules)) {
        if (!rawId || rawId.startsWith("\0")) continue;
        const cleanId = rawId.split("?")[0];
        if (!fs.existsSync(cleanId)) continue;
        const rel = normalizeRepoRel(cleanId);
        if (rel) bundledClosure.add(rel);
      }
    }
  }

  // Sanity assertions: all 3 entrypoints & known external shared utilities are captured
  for (const expectedMember of [
    "frontend/src/extension/background.ts",
    "frontend/src/extension/SidePanelApp.vue",
    "frontend/src/extension/offscreen.ts",
    "frontend/src/services/tbvideo.ts",
    "frontend/src/utils/youtubeHelperCore.js",
    "frontend/public/downloads/decoded-length.js",
  ]) {
    assert.equal(
      bundledClosure.has(expectedMember),
      true,
      `3-entrypoint closure must contain ${expectedMember}`,
    );
  }

  // Assert zero forbidden decoupled modules exist anywhere in the bundled JS/Vue closure
  const forbiddenInClosure = [...bundledClosure].filter(
    (rel) =>
      rel.startsWith("frontend/src/monitor/") ||
      rel === "frontend/src/core/extensionRelease.ts" ||
      rel === "frontend/src/core/extensionReleaseMeta.json" ||
      rel === "frontend/src/core/capabilityHub.ts",
  );
  assert.deepEqual(
    forbiddenInClosure,
    [],
    `Extension 3-entrypoint closure must not pull decoupled modules: ${forbiddenInClosure.join(", ")}`,
  );

  // Union with direct non-JS build inputs read by build-extension.mjs
  const allExtensionInputs = new Set([
    ...bundledClosure,
    "frontend/src/extension/sidepanel.html",
    "frontend/src/extension/offscreen.html",
    "frontend/src/core/extensionReleaseMeta.json",
    "frontend/scripts/build-extension.mjs",
    "frontend/brand-originals/dokitool-favicon.png",
    "frontend/public/licenses/mediabunny-MPL-2.0.txt",
    "frontend/package.json",
    "frontend/package-lock.json",
  ]);
  const sortedInputs = [...allExtensionInputs].sort();

  // Verify every single file in the closure is classified as extension_zip=True by release-change-surface.py
  const pyCheck = `
import importlib.util, json, sys
from pathlib import Path
script_path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("rcs_meta_check", script_path)
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
paths = json.loads(sys.stdin.read())
uncovered = []
for p in paths:
    res = mod.classify_release_surface([p])
    if res.fail_closed or not res.extension_zip or res.stage2_browser_profile != "full":
        uncovered.append({"path": p, "fail_closed": res.fail_closed, "extension_zip": res.extension_zip, "stage2": res.stage2_browser_profile})
print(json.dumps({"checked": len(paths), "uncovered": uncovered}))
`;
  const scriptPath = path.join(repoRoot, "scripts", "release-change-surface.py");
  const pyStdout = execFileSync("python3", ["-B", "-c", pyCheck, scriptPath], {
    cwd: repoRoot,
    input: JSON.stringify(sortedInputs),
    encoding: "utf8",
  });
  const result = JSON.parse(pyStdout);
  assert.equal(result.checked, sortedInputs.length);
  assert.deepEqual(
    result.uncovered,
    [],
    `Uncovered extension build inputs in release-change-surface.py: ${JSON.stringify(result.uncovered)}`,
  );
});

test("PR-A3 D2-M1+B1: live baseline integrity, historical v0.1.13 migration guard, multi-PR batching, trusted advancement, and Python/Node hash parity", async () => {
  const repoRoot = path.resolve(frontendRoot, "..");
  const liveBaseline = JSON.parse(await fsp.readFile(DEFAULT_BASELINE_PATH, "utf8"));
  const extMeta = JSON.parse(
    await fsp.readFile(path.join(frontendRoot, "src/core/extensionReleaseMeta.json"), "utf8"),
  );
  assert.equal(liveBaseline.schema_version, 1);
  assert.match(liveBaseline.released_tag, /^v\d+\.\d+\.\d+$/);
  assert.match(liveBaseline.released_extension_version, /^\d+\.\d+\.\d+$/);
  assert.match(liveBaseline.released_source_sha, /^[0-9a-f]{40}$/);
  assert.match(liveBaseline.released_zip_sha256, /^[0-9a-f]{64}$/);
  assert.match(liveBaseline.content_sha256, /^[0-9a-f]{64}$/);
  assert.match(liveBaseline.logic_sha256, /^[0-9a-f]{64}$/);

  const baseline = {
    schema_version: 1,
    released_extension_version: "0.1.13",
    released_tag: "v0.1.13",
    released_source_sha: "7ba6df897d42cd4b3fc4507333b37bdd3fdbda5f",
    released_zip_sha256: "175c74bcff4ad1cc6adda7577310eab0942104b3e085f39ff9e1c4cddb179f45",
    content_sha256: "fddd7a68a485acd892887bc8846ddd4fbbac2ad5e6082ad6eff930be6a7ba9f4",
    logic_sha256: "a59967107946003f8da6b8c5a7ec5780f2a12318dcf44a51c606cf0789699d34",
  };

  const tmpRoot = await fsp.mkdtemp(
    path.join(os.tmpdir(), "dokitool-d2-baseline-test-"),
  );
  try {
    const outDir = path.join(tmpRoot, "unpacked");
    const zipPath = path.join(tmpRoot, "dokitool-chrome-extension.zip");
    const built = await buildExtension({ outDir, zipOut: zipPath, quiet: true });
    const nodeHashes = await computeExtensionContentHashes(zipPath);

    // 0) Live baseline matches current build when extension_version == released_extension_version
    if (extMeta.version === liveBaseline.released_extension_version) {
      assert.equal(nodeHashes.contentSha256, liveBaseline.content_sha256);
      assert.equal(nodeHashes.logicSha256, liveBaseline.logic_sha256);
    }

    // 1) Cross-language Python vs Node contentSha256 & logicSha256 exact parity
    const pyScript = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("brm_parity", Path(sys.argv[1]))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(json.dumps(mod.compute_extension_zip_content_hashes(Path(sys.argv[2]))))
`;
    const pyOut = JSON.parse(
      execFileSync(
        "python3",
        ["-B", "-c", pyScript, path.join(repoRoot, "scripts", "build-release-manifest.py"), zipPath],
        { encoding: "utf8" },
      ),
    );
    assert.equal(pyOut.content_sha256, nodeHashes.contentSha256);
    assert.equal(pyOut.logic_sha256, nodeHashes.logicSha256);
    assert.equal(pyOut.file_count, nodeHashes.fileCount);

    // 2) Initial migration (R190-02): post-PR-#190 HEAD differs from v0.1.13 authentic baseline ->
    //    release mode MUST FAIL CLOSED while extension_version stays 0.1.13!
    assert.notEqual(
      nodeHashes.logicSha256,
      baseline.logic_sha256,
      "post-PR-#190 extension logic must differ from authentic v0.1.13 baseline",
    );
    const releaseUnbumped = evaluateExtensionReleaseBaseline({
      currentVersion: "0.1.13",
      currentContentSha256: nodeHashes.contentSha256,
      currentLogicSha256: nodeHashes.logicSha256,
      baseline,
      mode: "release",
    });
    assert.equal(releaseUnbumped.passed, false);
    assert.equal(releaseUnbumped.status, "unbumped_extension_change");

    // CI mode passes with explicit bump_required_before_release advisory (enabling multi-PR feature batches)
    const ciUnbumped = evaluateExtensionReleaseBaseline({
      currentVersion: "0.1.13",
      currentContentSha256: nodeHashes.contentSha256,
      currentLogicSha256: nodeHashes.logicSha256,
      baseline,
      mode: "ci",
    });
    assert.equal(ciUnbumped.passed, true);
    assert.equal(ciUnbumped.status, "bump_required_before_release");

    // build-<7hex> candidate prerelease allows unbumped snapshot when explicitly opted in
    const candidateUnbumped = evaluateExtensionReleaseBaseline({
      currentVersion: "0.1.13",
      currentContentSha256: nodeHashes.contentSha256,
      currentLogicSha256: nodeHashes.logicSha256,
      baseline,
      mode: "release",
      allowUnbumpedCandidate: true,
    });
    assert.equal(candidateUnbumped.passed, true);
    assert.equal(candidateUnbumped.status, "unbumped_candidate_allowed");

    // 3) Bumping extension_version to 0.1.14 unblocks release mode AND supports multi-PR batching
    const bumpedPr1 = evaluateExtensionReleaseBaseline({
      currentVersion: "0.1.14",
      currentContentSha256: nodeHashes.contentSha256,
      currentLogicSha256: nodeHashes.logicSha256,
      baseline,
      mode: "release",
    });
    assert.equal(bumpedPr1.passed, true);
    assert.equal(bumpedPr1.status, "pending_release_bump");

    // PR 2 in same release batch further modifies extension logic while staying at 0.1.14 -> STILL PASSES!
    const bumpedPr2 = evaluateExtensionReleaseBaseline({
      currentVersion: "0.1.14",
      currentContentSha256: "a".repeat(64),
      currentLogicSha256: "b".repeat(64),
      baseline,
      mode: "release",
    });
    assert.equal(bumpedPr2.passed, true);
    assert.equal(bumpedPr2.status, "pending_release_bump");

    // 4) Trusted post-release baseline advancement from verified stable release v0.1.14
    const extV14Dir = path.join(tmpRoot, "ext-v14");
    const zipV14Path = path.join(tmpRoot, "dokitool-chrome-extension-v14.zip");
    await buildExtension({
      outDir: extV14Dir,
      manifestVersionOverride: "0.1.14",
      quiet: true,
    });
    const packagedV14 = await packageExtensionZip(extV14Dir, zipV14Path);
    const builtV14 = { zip: packagedV14 };
    const hashesV14 = await computeExtensionContentHashes(zipV14Path);
    assert.equal(hashesV14.logicSha256, nodeHashes.logicSha256);

    const fakeStableV14Manifest = {
      schema_version: "1.0",
      release_channel: "stable",
      release_tag: "v0.1.14",
      source_ref: "refs/heads/main",
      source_sha: "c".repeat(40),
      source_tree: "d".repeat(40),
      product_version: "0.1.14",
      extension_version: "0.1.14",
      extension_content_sha256: hashesV14.contentSha256,
      extension_logic_sha256: hashesV14.logicSha256,
      artifacts: {
        "dokitool-chrome-extension.zip": { sha256: builtV14.zip.sha256, size_bytes: builtV14.zip.sizeBytes },
      },
      frontend_dist_files: {
        "helper/dokitool-chrome-extension.zip": builtV14.zip.sha256,
      },
    };
    const advanced = await buildAdvancedBaselineFromVerifiedRelease({
      manifest: fakeStableV14Manifest,
      zipPath: zipV14Path,
      previousBaseline: baseline,
    });
    assert.equal(advanced.released_extension_version, "0.1.14");
    assert.equal(advanced.released_tag, "v0.1.14");
    assert.equal(advanced.logic_sha256, hashesV14.logicSha256);

    // Rejects prerelease, non-main source_ref, tampered ZIP, size_bytes mismatch, internal version mismatch, or regression
    await assert.rejects(
      () =>
        buildAdvancedBaselineFromVerifiedRelease({
          manifest: { ...fakeStableV14Manifest, release_channel: "prerelease", release_tag: "v0.1.14-rc.1" },
          zipPath: zipV14Path,
          previousBaseline: baseline,
        }),
      /non-stable/,
    );
    await assert.rejects(
      () =>
        buildAdvancedBaselineFromVerifiedRelease({
          manifest: { ...fakeStableV14Manifest, source_ref: "refs/heads/evil-branch" },
          zipPath: zipV14Path,
          previousBaseline: baseline,
        }),
      /non-main/,
    );
    await assert.rejects(
      () =>
        buildAdvancedBaselineFromVerifiedRelease({
          manifest: {
            ...fakeStableV14Manifest,
            artifacts: { "dokitool-chrome-extension.zip": { sha256: "0".repeat(64), size_bytes: builtV14.zip.sizeBytes } },
          },
          zipPath: zipV14Path,
          previousBaseline: baseline,
        }),
      /SHA-256 mismatch/,
    );
    await assert.rejects(
      () =>
        buildAdvancedBaselineFromVerifiedRelease({
          manifest: {
            ...fakeStableV14Manifest,
            artifacts: { "dokitool-chrome-extension.zip": { sha256: builtV14.zip.sha256, size_bytes: 123 } },
          },
          zipPath: zipV14Path,
          previousBaseline: baseline,
        }),
      /size_bytes mismatch/,
    );
    await assert.rejects(
      () =>
        buildAdvancedBaselineFromVerifiedRelease({
          manifest: {
            ...fakeStableV14Manifest,
            extension_version: "0.1.15",
          },
          zipPath: zipV14Path, // built with explicit manifestVersionOverride 0.1.14 != manifest extension_version 0.1.15
          previousBaseline: baseline,
        }),
      /manifest\.json version/,
    );
    await assert.rejects(
      () =>
        buildAdvancedBaselineFromVerifiedRelease({
          manifest: fakeStableV14Manifest,
          zipPath: zipV14Path,
          previousBaseline: { ...baseline, released_extension_version: "0.1.15" },
        }),
      /regress baseline/,
    );

    // 4b) R192-02b: Real OpenSSH Ed25519 provenance verification on --advance-from-manifest CLI
    const provDir = path.join(tmpRoot, "prov");
    await fsp.mkdir(provDir, { recursive: true });
    const mfPath = path.join(provDir, "release-manifest.json");
    await fsp.writeFile(mfPath, `${JSON.stringify(fakeStableV14Manifest, null, 2)}\n`, "utf8");
    const unsignedBaselineOut = path.join(provDir, "baseline-out.json");
    await fsp.writeFile(unsignedBaselineOut, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");

    // Unsigned manifest MUST fail closed!
    await assert.rejects(
      () =>
        verifyOfficialReleaseManifestProvenance({
          manifestPath: mfPath,
          zipPath: zipV14Path,
          verifyMode: "openssh",
        }),
      /unsigned manifest|missing signature/,
    );

    // Sign with a real ephemeral Ed25519 key + verify CLI passes with matching allowed_signers and rejects wrong key / tampering
    const keyPath = path.join(provDir, "release_ed25519");
    const wrongKeyPath = path.join(provDir, "wrong_ed25519");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", keyPath]);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", wrongKeyPath]);
    const pubParts = (await fsp.readFile(`${keyPath}.pub`, "utf8")).trim().split(/\s+/);
    const wrongPubParts = (await fsp.readFile(`${wrongKeyPath}.pub`, "utf8")).trim().split(/\s+/);
    const allowedSigners = path.join(provDir, "allowed_signers");
    const wrongAllowedSigners = path.join(provDir, "wrong_allowed_signers");
    await fsp.writeFile(
      allowedSigners,
      `release@dokitool.com namespaces="dokitool-release" ${pubParts[0]} ${pubParts[1]}\n`,
      "utf8",
    );
    await fsp.writeFile(
      wrongAllowedSigners,
      `release@dokitool.com namespaces="dokitool-release" ${wrongPubParts[0]} ${wrongPubParts[1]}\n`,
      "utf8",
    );
    execFileSync("ssh-keygen", ["-Y", "sign", "-f", keyPath, "-n", "dokitool-release", mfPath], {
      stdio: "ignore",
    });
    const sigPath = `${mfPath}.sig`;

    // Wrong allowed_signers key MUST fail closed
    await assert.rejects(
      () =>
        verifyOfficialReleaseManifestProvenance({
          manifestPath: mfPath,
          zipPath: zipV14Path,
          verifyMode: "openssh",
          sigPath,
          allowedSignersPath: wrongAllowedSigners,
        }),
      /provenance verification failed/,
    );

    // Authentic signed manifest + matching allowed_signers succeeds via real CLI
    const cliOut = execFileSync(
      process.execPath,
      [
        path.join(frontendRoot, "scripts", "check-extension-release-baseline.mjs"),
        "--advance-from-manifest",
        mfPath,
        "--zip",
        zipV14Path,
        "--sig",
        sigPath,
        "--allowed-signers",
        allowedSigners,
        "--baseline",
        unsignedBaselineOut,
        "--write",
      ],
      { encoding: "utf8" },
    );
    const writtenBaseline = JSON.parse(await fsp.readFile(unsignedBaselineOut, "utf8"));
    assert.equal(writtenBaseline.released_tag, "v0.1.14");
    assert.equal(writtenBaseline.released_extension_version, "0.1.14");
    assert.equal(writtenBaseline.logic_sha256, hashesV14.logicSha256);
    assert.equal(JSON.parse(cliOut).released_tag, "v0.1.14");

    // Tampering manifest after signing MUST fail closed even with same .sig
    await fsp.writeFile(
      mfPath,
      `${JSON.stringify({ ...fakeStableV14Manifest, extension_logic_sha256: "0".repeat(64) }, null, 2)}\n`,
      "utf8",
    );
    await assert.rejects(
      () =>
        verifyOfficialReleaseManifestProvenance({
          manifestPath: mfPath,
          zipPath: zipV14Path,
          verifyMode: "openssh",
          sigPath,
          allowedSignersPath: allowedSigners,
        }),
      /provenance verification failed/,
    );

    // 5) After baseline advances to v0.1.14: pure product release v0.1.15 passes with 0 extension bump;
    //    empty extension bump (0.1.14 -> 0.1.15 with unchanged logic) FAILS CLOSED in BOTH ci and release!
    const pureProduct = evaluateExtensionReleaseBaseline({
      currentVersion: "0.1.14",
      currentContentSha256: hashesV14.contentSha256,
      currentLogicSha256: hashesV14.logicSha256,
      baseline: advanced,
      mode: "release",
    });
    assert.equal(pureProduct.passed, true);
    assert.equal(pureProduct.status, "unchanged");

    for (const mode of ["ci", "release"]) {
      const emptyBump = evaluateExtensionReleaseBaseline({
        currentVersion: "0.1.15",
        currentContentSha256: "d".repeat(64),
        currentLogicSha256: nodeHashes.logicSha256,
        baseline: advanced,
        mode,
      });
      assert.equal(emptyBump.passed, false, `empty bump must fail closed in ${mode} mode`);
      assert.equal(emptyBump.status, "empty_bump");
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("D3-B (R190-03): three-state bidirectional rollback sync binds filename/SHA-256/size atomically and never prompts ahead users to downgrade", async () => {
  const sha14 = "a".repeat(64);
  const sha13 = "b".repeat(64);
  const sha12 = "c".repeat(64);
  const origin = "https://snap.dokitool.com";

  // 1) Pure bidirectional version & relation contracts
  assert.equal(resolveEffectiveLatestExtensionVersion("0.1.13", "0.1.14"), "0.1.14");
  assert.equal(resolveEffectiveLatestExtensionVersion("0.1.14", "0.1.13"), "0.1.13");
  assert.equal(resolveEffectiveLatestExtensionVersion("0.1.14", "bad-ver"), "0.1.14");
  assert.equal(resolveEffectiveLatestExtensionVersion("0.1.14", null), "0.1.14");

  assert.equal(evaluateExtensionVersionRelation("0.1.14", "0.1.13", false), "disconnected");
  assert.equal(evaluateExtensionVersionRelation("0.1.12", "0.1.13", true), "outdated");
  assert.equal(evaluateExtensionVersionRelation("0.1.13", "0.1.13", true), "current");
  assert.equal(evaluateExtensionVersionRelation("0.1.14", "0.1.13", true), "ahead");
  assert.equal(evaluateExtensionVersionRelation("invalid", "0.1.13", true), "current");
  assert.equal(buildExtensionDownloadFilename("0.1.13"), "dokitool-chrome-extension-v0.1.13.zip");
  assert.equal(buildExtensionDownloadFilename("invalid"), "dokitool-chrome-extension.zip");

  // parseExtensionVersionPayload strictly parses optional positive safe integer size_bytes
  const parsedWithSize = parseExtensionVersionPayload(
    {
      version: "0.1.13",
      download_url: "/helper/dokitool-chrome-extension.zip",
      sha256: sha13.toUpperCase(),
      size_bytes: 545381,
    },
    origin,
  );
  assert.deepEqual(parsedWithSize, {
    version: "0.1.13",
    downloadUrl: `${origin}/helper/dokitool-chrome-extension.zip`,
    sha256: sha13,
    sizeBytes: 545381,
  });
  const parsedBadSize = parseExtensionVersionPayload(
    {
      version: "0.1.13",
      download_url: "/helper/dokitool-chrome-extension.zip",
      sha256: sha13,
      size_bytes: -12,
    },
    origin,
  );
  assert.equal(parsedBadSize?.version, "0.1.13");
  assert.equal("sizeBytes" in (parsedBadSize || {}), false);

  // Atomic tuple transitions: upgrade, rollback, legacy-omitted-field clearing, invalid fail-safe
  const compiled14 = createCompiledDownloadableExtensionRelease({
    version: "0.1.14",
    sha256: sha14,
    sizeBytes: 560000,
  });
  assert.equal(compiled14.filename, "dokitool-chrome-extension-v0.1.14.zip");
  assert.equal(compiled14.source, "compiled");

  const rolledBack13 = resolveDownloadableExtensionRelease(compiled14, parsedWithSize);
  assert.deepEqual(rolledBack13, {
    version: "0.1.13",
    downloadUrl: "/helper/dokitool-chrome-extension.zip",
    filename: "dokitool-chrome-extension-v0.1.13.zip",
    sha256: sha13,
    sizeBytes: 545381,
    source: "live",
  });

  // Legacy rollback payload without size_bytes or sha256 MUST clear stale 0.1.13/0.1.14 metadata!
  const legacyRollback12 = resolveDownloadableExtensionRelease(rolledBack13, {
    version: "0.1.12",
    downloadUrl: `${origin}/helper/dokitool-chrome-extension.zip`,
  });
  assert.equal(legacyRollback12.version, "0.1.12");
  assert.equal(legacyRollback12.filename, "dokitool-chrome-extension-v0.1.12.zip");
  assert.equal(legacyRollback12.sha256, "");
  assert.equal(legacyRollback12.sizeBytes, null);

  // Same-version SHA change without size_bytes clears stale sizeBytes
  const sameVerNewSha = resolveDownloadableExtensionRelease(rolledBack13, {
    version: "0.1.13",
    downloadUrl: `${origin}/helper/dokitool-chrome-extension.zip`,
    sha256: sha12,
  });
  assert.equal(sameVerNewSha.sha256, sha12);
  assert.equal(sameVerNewSha.sizeBytes, null);

  // R192-04a(i): Same version with SHA transitioning from unknown ("") -> known (sha13)
  // WITHOUT size_bytes MUST NOT retain unverified SSR sizeBytes; WITH size_bytes binds atomically!
  const compiledUnknownSha = createCompiledDownloadableExtensionRelease({
    version: "0.1.13",
    sha256: "",
    sizeBytes: 545381,
  });
  const unknownToKnownNoSize = resolveDownloadableExtensionRelease(compiledUnknownSha, {
    version: "0.1.13",
    downloadUrl: `${origin}/helper/dokitool-chrome-extension.zip`,
    sha256: sha13,
  });
  assert.equal(unknownToKnownNoSize.sha256, sha13);
  assert.equal(unknownToKnownNoSize.sizeBytes, null);
  const unknownToKnownWithSize = resolveDownloadableExtensionRelease(compiledUnknownSha, {
    version: "0.1.13",
    downloadUrl: `${origin}/helper/dokitool-chrome-extension.zip`,
    sha256: sha13,
    sizeBytes: 538958,
  });
  assert.equal(unknownToKnownWithSize.sha256, sha13);
  assert.equal(unknownToKnownWithSize.sizeBytes, 538958);

  // R192-04a(ii): Same version where remote omits BOTH sha256 and size_bytes MUST clear unproven sha/size,
  // while same version with CONFIRMED identical sha256 preserves verified SSR sizeBytes!
  const sameVerNoShaOrSize = resolveDownloadableExtensionRelease(rolledBack13, {
    version: "0.1.13",
    downloadUrl: `${origin}/helper/dokitool-chrome-extension.zip`,
  });
  assert.equal(sameVerNoShaOrSize.sha256, "");
  assert.equal(sameVerNoShaOrSize.sizeBytes, null);

  const sameVerSameShaLegacyNoSize = resolveDownloadableExtensionRelease(rolledBack13, {
    version: "0.1.13",
    downloadUrl: `${origin}/helper/dokitool-chrome-extension.zip`,
    sha256: sha13,
  });
  assert.equal(sameVerSameShaLegacyNoSize.sha256, sha13);
  assert.equal(sameVerSameShaLegacyNoSize.sizeBytes, 545381);

  // Invalid / null remote preserves previous release atomically
  assert.deepEqual(resolveDownloadableExtensionRelease(rolledBack13, null), rolledBack13);

  // 2) Live useExtensionRuntime long-lived tab counterfactual (0.1.14 tab -> rollback 0.1.13 -> legacy 0.1.12 -> error)
  const prevWin = globalThis.window;
  globalThis.window = { location: { origin } };
  const responses = [
    () =>
      new Response(
        JSON.stringify({
          version: "0.1.13",
          download_url: "/helper/dokitool-chrome-extension.zip",
          sha256: sha13,
          size_bytes: 545381,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    () =>
      new Response(
        JSON.stringify({
          version: "0.1.12",
          download_url: "/helper/dokitool-chrome-extension.zip",
          sha256: sha12,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    () => new Response("upstream error", { status: 503 }),
  ];
  let fetchStep = 0;
  const runtime = useExtensionRuntime({
    initialVersion: "0.1.14",
    initialSha256: sha14,
    initialZipBytes: 560000,
    pingImpl: async () => ({
      connected: true,
      version: "0.1.14",
      extensionId: EXTENSION_RELEASE_ID,
      capabilities: ["dash_mux", "direct_download", "youtube_parse", "youtube_mux"],
      useSaveFilePicker: false,
    }),
    fetchImpl: async () => responses[Math.min(fetchStep++, responses.length - 1)](),
  });
  try {
    await runtime.probeExtension();
    assert.equal(runtime.extensionState.value.version, "0.1.14");
    assert.equal(runtime.latestExtensionVersion.value, "0.1.14");
    assert.equal(runtime.latestExtensionSha256.value, sha14);
    assert.equal(runtime.latestExtensionZipBytes.value, 560000);

    // Server rolls back 0.1.14 -> 0.1.13: downloadable tuple switches atomically, installed state untouched
    await runtime.refreshLatestExtensionVersion({ force: true });
    assert.equal(runtime.latestExtensionVersion.value, "0.1.13");
    assert.equal(runtime.latestExtensionSha256.value, sha13);
    assert.equal(runtime.latestExtensionZipBytes.value, 545381);
    assert.equal(runtime.downloadableRelease.value.filename, "dokitool-chrome-extension-v0.1.13.zip");
    assert.equal(runtime.downloadableRelease.value.source, "live");
    assert.equal(runtime.extensionState.value.version, "0.1.14");

    // Legacy rollback to 0.1.12 without size_bytes clears stale 545381 to null
    await runtime.refreshLatestExtensionVersion({ force: true });
    assert.equal(runtime.latestExtensionVersion.value, "0.1.12");
    assert.equal(runtime.latestExtensionSha256.value, sha12);
    assert.equal(runtime.latestExtensionZipBytes.value, null);
    assert.equal(runtime.extensionState.value.version, "0.1.14");

    // Network/HTTP 503 failure retains previous valid 0.1.12 state without corruption
    await runtime.refreshLatestExtensionVersion({ force: true });
    assert.equal(runtime.latestExtensionVersion.value, "0.1.12");
    assert.equal(runtime.latestExtensionSha256.value, sha12);
    assert.equal(runtime.latestExtensionZipBytes.value, null);
  } finally {
    runtime.dispose();
    globalThis.window = prevWin;
  }

  // 3) Mounted SFC anti-downgrade & atomic filename/SHA-256 verification
  const appIconStub = { default: { render: (_, { attrs }) => h("i", attrs) } };
  const HeaderNav = await loadSfc(
    new URL("../src/components/HeaderNav.vue", import.meta.url),
    {
      modules: {
        "./AppIcon.vue": appIconStub,
        "./BrandWordmark.vue": { default: { render: () => h("span", "DokiTool") } },
      },
    },
  );
  const headerAheadHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(HeaderNav, {
          locale: "zh-CN",
          extensionConnected: true,
          extensionVersion: "0.1.14",
          latestExtensionVersion: "0.1.13",
        }),
    }),
  );
  assert.ok(headerAheadHtml.includes('data-extension-connected="true"'));
  assert.equal(headerAheadHtml.includes("data-extension-outdated"), false);
  assert.equal(headerAheadHtml.includes("有新版"), false);

  const headerOutdatedHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(HeaderNav, {
          locale: "zh-CN",
          extensionConnected: true,
          extensionVersion: "0.1.12",
          latestExtensionVersion: "0.1.13",
        }),
    }),
  );
  assert.ok(headerOutdatedHtml.includes('data-extension-outdated="true"'));
  assert.ok(headerOutdatedHtml.includes("有新版 v0.1.13"));

  const ExtensionDownloadModal = await loadSfc(
    new URL("../src/components/ExtensionDownloadModal.vue", import.meta.url),
  );
  const renderModal = async (props) => {
    const ctx = {};
    await renderToString(createSSRApp({ render: () => h(ExtensionDownloadModal, props) }), ctx);
    return String(ctx.teleports?.body || "");
  };
  for (const [locale, expectedSnippet] of [
    ["zh-CN", "无需降级"],
    ["en", "no downgrade"],
  ]) {
    const modalAhead = await renderModal({
      locale,
      extensionConnected: true,
      extensionVersion: "0.1.14",
      latestExtensionVersion: "0.1.13",
      latestExtensionSha256: sha13,
    });
    assert.ok(modalAhead.includes('data-extension-modal-mode="install"'));
    assert.ok(modalAhead.includes('data-extension-version-relation="ahead"'));
    assert.ok(modalAhead.includes("data-extension-up-to-date"));
    assert.ok(modalAhead.includes(expectedSnippet));
    assert.ok(modalAhead.includes('download="dokitool-chrome-extension-v0.1.13.zip"'));
    assert.ok(modalAhead.includes(sha13));
    assert.equal(modalAhead.includes("dokitool-chrome-extension-v0.1.14.zip"), false);
    assert.equal(modalAhead.includes("data-extension-overwrite-tip"), false);
  }
  const modalOutdated = await renderModal({
    locale: "zh-CN",
    extensionConnected: true,
    extensionVersion: "0.1.12",
    latestExtensionVersion: "0.1.13",
    latestExtensionSha256: sha13,
  });
  assert.ok(modalOutdated.includes('data-extension-modal-mode="upgrade"'));
  assert.ok(modalOutdated.includes('data-extension-version-relation="outdated"'));
  assert.ok(modalOutdated.includes("从 v0.1.12 升级至 v0.1.13"));

  const ExtensionGuidePage = await loadSfc(
    new URL("../src/components/ExtensionGuidePage.vue", import.meta.url),
    { modules: { "./AppIcon.vue": appIconStub } },
  );
  const guideAheadHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ExtensionGuidePage, {
          locale: "zh-CN",
          extensionConnected: true,
          extensionVersion: "0.1.14",
          latestExtensionVersion: "0.1.13",
          latestExtensionSha256: sha13,
          extensionZipBytes: null,
        }),
    }),
  );
  assert.ok(guideAheadHtml.includes('data-extension-guide-status="connected"'));
  assert.ok(guideAheadHtml.includes('data-extension-version-relation="ahead"'));
  assert.ok(guideAheadHtml.includes("无需降级"));
  assert.ok(guideAheadHtml.includes('download="dokitool-chrome-extension-v0.1.13.zip"'));
  assert.ok(guideAheadHtml.includes(sha13));
  assert.equal(guideAheadHtml.includes("dokitool-chrome-extension-v0.1.14.zip"), false);
  assert.equal(guideAheadHtml.includes("547 KB"), false);

  const CapabilityUpgradeNotice = await loadSfc(
    new URL("../src/components/result/CapabilityUpgradeNotice.vue", import.meta.url),
    { modules: { "../AppIcon.vue": appIconStub } },
  );
  const noticeAheadZh = await renderToString(
    createSSRApp({
      render: () =>
        h(CapabilityUpgradeNotice, {
          open: true,
          isClientMounted: false,
          mode: "client_session",
          locale: "zh-CN",
          latestExtensionVersion: "0.1.13",
          youtubeHelper: {
            status: "outdated",
            extensionVersion: "0.1.14",
            min_version: "0.1.15",
          },
        }),
    }),
  );
  assert.ok(noticeAheadZh.includes('data-upgrade-reason="capability_unavailable"'));
  assert.ok(noticeAheadZh.includes("无需降级"));
  assert.equal(noticeAheadZh.includes("升级 DokiTool 扩展至"), false);

  const noticeOutdatedEn = await renderToString(
    createSSRApp({
      render: () =>
        h(CapabilityUpgradeNotice, {
          open: true,
          isClientMounted: false,
          mode: "client_session",
          locale: "en",
          latestExtensionVersion: "0.1.13",
          youtubeHelper: {
            status: "outdated",
            extensionVersion: "0.1.12",
            min_version: "0.1.13",
          },
        }),
    }),
  );
  assert.ok(noticeOutdatedEn.includes('data-upgrade-reason="outdated_extension"'));
  assert.ok(noticeOutdatedEn.includes("Upgrade DokiTool Extension to v0.1.13"));

  // 4) extensionTaskStateMapper anti-downgrade guard (ahead=0.1.14 vs hosted=0.1.13 vs outdated=0.1.12)
  const updates = [];
  const toasts = [];
  let modalPrompts = 0;
  const mapper = createExtensionTaskStateMapper({
    videoStore: { updateDownload: (id, patch) => updates.push({ id, patch }) },
    getLocale: () => "zh-CN",
    t: (key, params) => formatDownloadText(key, "zh-CN", params),
    showToast: (message, type) => toasts.push({ message, type }),
    onRequireExtension: () => {
      modalPrompts++;
    },
    taskFor: () => undefined,
    ownsTask: () => true,
    refreshable: () => false,
    unconfirmedExtTasks: new Map(),
    getLatestExtensionVersion: () => "0.1.13",
  });

  mapper.markExtensionUpgradeRequired(101, "UNSUPPORTED_CAPABILITY", "0.1.14");
  assert.equal(modalPrompts, 0, "ahead user (0.1.14 >= hosted 0.1.13) must NOT receive downgrade modal prompt");
  assert.equal(updates[0].patch.statusMessage.key, "status_ext_failed");
  assert.equal(updates[0].patch.errorMessage.key, "toast_ext_capability_unavailable");
  assert.ok(toasts[0].message.includes("无需降级"));

  mapper.markExtensionUpgradeRequired(102, "UNSUPPORTED_CAPABILITY", "0.1.12");
  assert.equal(modalPrompts, 1, "genuinely outdated user (0.1.12 < hosted 0.1.13) MUST receive upgrade prompt");
  assert.equal(updates[1].patch.statusMessage.key, "status_ext_outdated");
  assert.equal(updates[1].patch.errorMessage.key, "toast_ext_upgrade_required");
  assert.ok(toasts[1].message.includes("v0.1.13"));

  // 5) R192-04b: Failed version check (HTTP 502 / network error / invalid JSON) MUST NOT lock
  //    cooldown, so immediate modal open retries with cache:"no-store" and syncs rollback cleanly!
  {
    const prevWin2 = globalThis.window;
    globalThis.window = { location: { origin } };
    let nowMs = 1_000_000;
    let calls = 0;
    const observedCacheModes = [];
    const rt2 = useExtensionRuntime({
      now: () => nowMs,
      initialVersion: "0.1.14",
      initialSha256: sha14,
      initialZipBytes: 560000,
      pingImpl: async () => ({
        connected: true,
        version: "0.1.14",
        extensionId: EXTENSION_RELEASE_ID,
        capabilities: ["dash_mux", "direct_download", "youtube_parse", "youtube_mux"],
        useSaveFilePicker: false,
      }),
      fetchImpl: async (_url, init) => {
        calls++;
        observedCacheModes.push({ cache: init?.cache, credentials: init?.credentials });
        if (calls === 1) return new Response("bad gateway", { status: 502 });
        if (calls === 2) throw new Error("network down");
        return new Response(
          JSON.stringify({
            version: "0.1.13",
            download_url: "/helper/dokitool-chrome-extension.zip",
            sha256: sha13,
            size_bytes: 545381,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    try {
      // Attempt 1 (502): retains 0.1.14, does NOT lock 60s cooldown
      await rt2.refreshLatestExtensionVersion({ cooldownMs: 60_000 });
      assert.equal(calls, 1);
      assert.equal(rt2.latestExtensionVersion.value, "0.1.14");

      // 1s later: attempt 2 (network throw) STILL runs immediately (not blocked by 60s cooldown)
      nowMs += 1_000;
      await rt2.refreshLatestExtensionVersion({ cooldownMs: 60_000 });
      assert.equal(calls, 2);
      assert.equal(rt2.latestExtensionVersion.value, "0.1.14");

      // 1s later: attempt 3 (200 OK rollback to 0.1.13) runs immediately and syncs atomically!
      nowMs += 1_000;
      await rt2.refreshLatestExtensionVersion({ cooldownMs: 60_000 });
      assert.equal(calls, 3);
      assert.equal(rt2.latestExtensionVersion.value, "0.1.13");
      assert.equal(rt2.latestExtensionSha256.value, sha13);
      assert.equal(rt2.latestExtensionZipBytes.value, 545381);

      // 5s later (within 60s cooldown AFTER success): throttled -> no 4th fetch!
      nowMs += 5_000;
      await rt2.refreshLatestExtensionVersion({ cooldownMs: 60_000 });
      assert.equal(calls, 3);

      // Every single fetch strictly used cache: "no-store" & credentials: "omit"
      assert.equal(observedCacheModes.length, 3);
      for (const req of observedCacheModes) {
        assert.equal(req.cache, "no-store");
        assert.equal(req.credentials, "omit");
      }
    } finally {
      rt2.dispose();
      globalThis.window = prevWin2;
    }
  }

  // 6) R192-04c: Existing v0.1.0–v0.1.13 extension versionCheck.ts compatibility with both
  //    new extension-version.json (with size_bytes) and legacy payload (without size_bytes)
  for (const payload of [
    { version: "0.1.13", download_url: "/helper/dokitool-chrome-extension.zip", sha256: sha13, size_bytes: 545381 },
    { version: "0.1.13", download_url: "/helper/dokitool-chrome-extension.zip", sha256: sha13 },
  ]) {
    const mockFetch = async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const u0 = await checkForExtensionUpdate({ installedVersion: "0.1.0", fetchImpl: mockFetch });
    assert.equal(u0?.latestVersion, "0.1.13");
    const u12 = await checkForExtensionUpdate({ installedVersion: "0.1.12", fetchImpl: mockFetch });
    assert.equal(u12?.latestVersion, "0.1.13");
    const u13 = await checkForExtensionUpdate({ installedVersion: "0.1.13", fetchImpl: mockFetch });
    assert.equal(u13, null);
    const u14 = await checkForExtensionUpdate({ installedVersion: "0.1.14", fetchImpl: mockFetch });
    assert.equal(u14, null, "ahead extension v0.1.14 must never get downgrade badge when server serves v0.1.13");
  }
});
