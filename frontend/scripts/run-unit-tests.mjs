#!/usr/bin/env node
/**
 * Unified auto-discovering unit-test runner for `frontend/tests/*.test.mjs`.
 *
 * Registers the zero-extra-dependency TypeScript ESM loader (`register-ts.mjs`)
 * and runs unit test suites with bounded file-level parallelism (overridable via
 * `DOKITOOL_TEST_CONCURRENCY` or `--test-concurrency`), isolating CPU-bound
 * wall-clock benchmark suites (`subtitle-engine.test.mjs`) into an uncontended
 * serial pass so tight latency budgets remain deterministic on 2-4 vCPU CI runners.
 * Excludes `prerender.test.mjs`, which requires a completed `dist/` build and
 * runs via `npm run build` / `npm run test:ssg`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(scriptDir, "..");
const testsDir = path.join(frontendRoot, "tests");

const EXCLUDED_TESTS = new Set(["prerender.test.mjs"]);
// CPU-bound wall-clock microbenchmark suites must run uncontended so small CI
// runners do not starve tight `< 250ms` / `< 500ms` latency assertions.
const UNCONTENDED_SERIAL_TESTS = new Set(["subtitle-engine.test.mjs"]);

const discoveredFiles = fs
  .readdirSync(testsDir, { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isFile() &&
      entry.name.endsWith(".test.mjs") &&
      !EXCLUDED_TESTS.has(entry.name),
  )
  .map((entry) => entry.name)
  .sort();

if (discoveredFiles.length === 0) {
  console.error("run-unit-tests: no test files discovered under frontend/tests/");
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const defaultConcurrency = Math.max(
  1,
  Math.min(
    8,
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length || 1,
  ),
);
const envConcurrency = Number.parseInt(
  process.env.DOKITOOL_TEST_CONCURRENCY ?? "",
  10,
);
const testConcurrency =
  Number.isFinite(envConcurrency) && envConcurrency >= 1
    ? envConcurrency
    : defaultConcurrency;
const hasExplicitConcurrency = extraArgs.some(
  (arg) => arg === "--test-concurrency" || arg.startsWith("--test-concurrency="),
);
const explicitTestFiles = extraArgs.filter((arg) => arg.endsWith(".test.mjs"));
const flagArgs = extraArgs.filter((arg) => !arg.endsWith(".test.mjs"));

function runNodeTests(files, concurrency) {
  if (files.length === 0) return 0;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "./tests/helpers/register-ts.mjs",
      "--test",
      ...(hasExplicitConcurrency ? [] : [`--test-concurrency=${concurrency}`]),
      ...flagArgs,
      ...files,
    ],
    {
      cwd: frontendRoot,
      stdio: "inherit",
    },
  );
  if (result.error) {
    console.error(`run-unit-tests: failed to spawn node: ${result.error.message}`);
    return 1;
  }
  return result.status ?? (result.signal ? 1 : 0);
}

if (explicitTestFiles.length > 0) {
  process.exit(runNodeTests(explicitTestFiles, testConcurrency));
}

const parallelFiles = discoveredFiles
  .filter((name) => !UNCONTENDED_SERIAL_TESTS.has(name))
  .map((name) => path.posix.join("tests", name));
const serialFiles = discoveredFiles
  .filter((name) => UNCONTENDED_SERIAL_TESTS.has(name))
  .map((name) => path.posix.join("tests", name));

const parallelStatus = runNodeTests(parallelFiles, testConcurrency);
if (parallelStatus !== 0) {
  process.exit(parallelStatus);
}
process.exit(runNodeTests(serialFiles, 1));
