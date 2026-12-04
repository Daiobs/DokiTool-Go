import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LOAD_BUDGET_TIERS,
  evaluateLoadBudgets,
} from "../scripts/check-load-budget.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");

test("load-budget contract: dual-tier Soft Warn vs Hard Fail evaluation", () => {
  assert.deepEqual(DEFAULT_LOAD_BUDGET_TIERS.initialJavaScriptBytes, {
    soft: 120_000,
    hard: 150_000,
  });
  assert.deepEqual(DEFAULT_LOAD_BUDGET_TIERS.initialCssBytes, {
    soft: 16_000,
    hard: 20_000,
  });
  assert.deepEqual(DEFAULT_LOAD_BUDGET_TIERS.initialHtmlBytes, {
    soft: 18_000,
    hard: 24_000,
  });
  assert.deepEqual(DEFAULT_LOAD_BUDGET_TIERS.conservativeInitialBytes, {
    soft: 230_000,
    hard: 280_000,
  });
  assert.deepEqual(DEFAULT_LOAD_BUDGET_TIERS.parsePhaseAsyncJsBytes, {
    soft: 160_000,
    hard: null,
  });

  // 1) All metrics within soft tier -> pass with zero warnings/failures
  const healthy = evaluateLoadBudgets({
    initialJavaScriptBytes: 76_000,
    initialCssBytes: 13_900,
    initialHtmlBytes: 11_000,
    conservativeInitialBytes: 180_000,
    parsePhaseAsyncJsBytes: 90_000,
  });
  assert.equal(healthy.passed, true);
  assert.equal(healthy.warnings.length, 0);
  assert.equal(healthy.failures.length, 0);

  // 2) Exceeding soft tier (<= hard) -> passes with explicit warning
  const softWarn = evaluateLoadBudgets({
    initialJavaScriptBytes: 125_000,
    initialCssBytes: 17_500,
    initialHtmlBytes: 19_000,
    conservativeInitialBytes: 240_000,
    parsePhaseAsyncJsBytes: 175_000,
  });
  assert.equal(softWarn.passed, true, "soft budget breach must warn without failing hard gate");
  assert.equal(softWarn.warnings.length, 5);
  assert.equal(softWarn.failures.length, 0);
  assert.ok(softWarn.warnings.some((w) => w.includes("initialJavaScriptBytes")));
  assert.ok(softWarn.warnings.some((w) => w.includes("parsePhaseAsyncJsBytes")));

  // 3) Exceeding hard tier -> hard failure (parsePhaseAsyncJsBytes remains observability-only)
  const hardFail = evaluateLoadBudgets({
    initialJavaScriptBytes: 150_001,
    initialCssBytes: 20_001,
    initialHtmlBytes: 24_001,
    conservativeInitialBytes: 280_001,
    parsePhaseAsyncJsBytes: 500_000,
  });
  assert.equal(hardFail.passed, false);
  assert.equal(hardFail.failures.length, 4);
  assert.equal(hardFail.warnings.length, 1);
  assert.ok(hardFail.failures.some((f) => f.includes("initialJavaScriptBytes")));
  assert.ok(hardFail.failures.some((f) => f.includes("initialCssBytes")));
  assert.ok(hardFail.failures.some((f) => f.includes("initialHtmlBytes")));
  assert.ok(hardFail.failures.some((f) => f.includes("conservativeInitialBytes")));

  // 4) Non-finite metric fails closed
  const badMetric = evaluateLoadBudgets({
    initialJavaScriptBytes: NaN,
    initialCssBytes: 10_000,
    initialHtmlBytes: 10_000,
    conservativeInitialBytes: 100_000,
    parsePhaseAsyncJsBytes: 50_000,
  });
  assert.equal(badMetric.passed, false);
  assert.equal(badMetric.failures.length, 1);
});

test("PR 3 initial-load invariants: Options API disabled, ParticlesCanvas async, PlatformGrid uses static SVG assets, and App.vue skips redundant mount reflow", () => {
  const viteConfig = fs.readFileSync(path.join(frontendRoot, "vite.config.js"), "utf8");
  assert.match(viteConfig, /__VUE_OPTIONS_API__\s*:\s*false/);

  const appVue = fs.readFileSync(path.join(frontendRoot, "src/App.vue"), "utf8");
  assert.match(appVue, /const ParticlesCanvas = defineAsyncComponent\(/);
  assert.match(appVue, /<ParticlesCanvas v-if="isReady"/);
  assert.match(appVue, /root\.classList\.contains\("dark"\)\s*===\s*targetDark/);

  const platformGrid = fs.readFileSync(
    path.join(frontendRoot, "src/components/PlatformGrid.vue"),
    "utf8",
  );
  assert.doesNotMatch(platformGrid, /data:image\/svg\+xml/);
  for (const name of ["pinterest", "tiktok", "x", "youtube", "facebook", "tumblr", "instagram"]) {
    assert.ok(
      fs.existsSync(path.join(frontendRoot, "src/assets/platforms", `${name}.svg`)),
      `expected static brand asset frontend/src/assets/platforms/${name}.svg`,
    );
  }

  const footerVue = fs.readFileSync(
    path.join(frontendRoot, "src/components/FooterSection.vue"),
    "utf8",
  );
  assert.doesNotMatch(footerVue, /\.footer-link\s*>\s*i\s*\{\s*display:\s*none/i);
});
