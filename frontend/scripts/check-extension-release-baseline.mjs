import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildExtension,
  computeExtensionContentHashes,
  loadExtensionReleaseMetaSync,
} from "./build-extension.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(frontendRoot, "..");
export const DEFAULT_BASELINE_PATH = path.join(
  frontendRoot,
  "src",
  "core",
  "extensionReleaseBaseline.json",
);
export const DEFAULT_ALLOWED_SIGNERS_PATH = path.join(
  repoRoot,
  "ops",
  "release",
  "allowed_signers",
);
export const DEFAULT_SIGNATURE_VERIFIER_PATH = path.join(
  repoRoot,
  "scripts",
  "verify-release-signature.py",
);
export const DEFAULT_SIGNER_PRINCIPAL = "release@dokitool.com";
export const DEFAULT_SIGNING_NAMESPACE = "dokitool-release";
export const DEFAULT_RELEASE_REPO = "Daiobs/DokiTool-Go";

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const STABLE_TAG_RE = /^v\d+\.\d+\.\d+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA40_RE = /^[0-9a-f]{40}$/;

export function compareSemver(a, b) {
  const pa = String(a).trim().split(".").map(Number);
  const pb = String(b).trim().split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function validateBaselineObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return "extensionReleaseBaseline must be a JSON object";
  }
  if (raw.schema_version !== 1) {
    return `invalid schema_version: expected 1, got ${JSON.stringify(raw.schema_version)}`;
  }
  if (
    typeof raw.released_extension_version !== "string" ||
    !SEMVER_RE.test(raw.released_extension_version.trim())
  ) {
    return `invalid released_extension_version: ${JSON.stringify(raw.released_extension_version)}`;
  }
  if (
    typeof raw.released_tag !== "string" ||
    !STABLE_TAG_RE.test(raw.released_tag.trim())
  ) {
    return `invalid released_tag: ${JSON.stringify(raw.released_tag)}`;
  }
  if (
    typeof raw.released_source_sha !== "string" ||
    !SHA40_RE.test(raw.released_source_sha.trim().toLowerCase())
  ) {
    return `invalid released_source_sha: ${JSON.stringify(raw.released_source_sha)}`;
  }
  for (const hashKey of ["released_zip_sha256", "content_sha256", "logic_sha256"]) {
    const val = raw[hashKey];
    if (typeof val !== "string" || !SHA256_RE.test(val.trim().toLowerCase())) {
      return `invalid ${hashKey}: ${JSON.stringify(val)}`;
    }
  }
  return null;
}

/**
 * Evaluates the current extension build against the last officially released
 * stable extension baseline (`extensionReleaseBaseline.json`).
 *
 * Modes:
 * - `ci`: enforces baseline schema validity, blocks version regressions and
 *   empty bumps (version bumped with identical `logicSha256`), and emits a
 *   structured `bump_required_before_release` advisory when extension logic
 *   changed since the last release while `extension_version` has not yet been
 *   bumped (allowing multi-PR feature batches without premature version churn).
 * - `release`: fail-closed minting gate used by `.github/workflows/release-build.yml`.
 *   Blocks ANY unbumped extension logic change unless `allowUnbumpedCandidate`
 *   is explicitly enabled for ad-hoc `build-<7hex>` candidate snapshots.
 */
export function evaluateExtensionReleaseBaseline({
  currentVersion,
  currentContentSha256,
  currentLogicSha256,
  baseline,
  mode = "ci",
  allowUnbumpedCandidate = false,
}) {
  if (mode !== "ci" && mode !== "release") {
    return {
      passed: false,
      status: "invalid_mode",
      mode,
      error: `unsupported mode ${JSON.stringify(mode)} (expected 'ci' or 'release')`,
      advisory: null,
    };
  }

  const baselineErr = validateBaselineObject(baseline);
  if (baselineErr) {
    return {
      passed: false,
      status: "invalid_baseline",
      mode,
      error: baselineErr,
      advisory: null,
    };
  }

  const curVer = String(currentVersion || "").trim();
  const curContent = String(currentContentSha256 || "").trim().toLowerCase();
  const curLogic = String(currentLogicSha256 || "").trim().toLowerCase();
  if (!SEMVER_RE.test(curVer)) {
    return {
      passed: false,
      status: "invalid_current_version",
      mode,
      error: `invalid current extension version: ${JSON.stringify(currentVersion)}`,
      advisory: null,
    };
  }
  if (!SHA256_RE.test(curContent) || !SHA256_RE.test(curLogic)) {
    return {
      passed: false,
      status: "invalid_current_hashes",
      mode,
      error: "current contentSha256 and logicSha256 must be valid 64-hex SHA-256 digests",
      advisory: null,
    };
  }

  const baseVer = baseline.released_extension_version.trim();
  const baseContent = baseline.content_sha256.trim().toLowerCase();
  const baseLogic = baseline.logic_sha256.trim().toLowerCase();
  const baseTag = baseline.released_tag.trim();

  const verCmp = compareSemver(curVer, baseVer);
  const logicChanged = curLogic !== baseLogic;
  const contentChanged = curContent !== baseContent;

  const baseResult = {
    mode,
    currentVersion: curVer,
    baselineVersion: baseVer,
    baselineTag: baseTag,
    currentContentSha256: curContent,
    currentLogicSha256: curLogic,
    baselineContentSha256: baseContent,
    baselineLogicSha256: baseLogic,
    logicChanged,
    contentChanged,
  };

  if (verCmp < 0) {
    return {
      ...baseResult,
      passed: false,
      status: "version_regressed",
      error: `extension_version regressed below released baseline ${baseTag} (${curVer} < ${baseVer})`,
      advisory: null,
    };
  }

  if (verCmp > 0) {
    if (!logicChanged) {
      return {
        ...baseResult,
        passed: false,
        status: "empty_bump",
        error: `extension_version bumped (${baseVer} -> ${curVer}) while extension logicSha256 is identical to released baseline ${baseTag}; revert unnecessary extension version bump`,
        advisory: null,
      };
    }
    return {
      ...baseResult,
      passed: true,
      status: "pending_release_bump",
      error: null,
      advisory: `Extension logic changed since ${baseTag} and extension_version is already bumped (${baseVer} -> ${curVer}); multi-PR batch changes remain valid until ${curVer} is released and baseline advances.`,
    };
  }

  // verCmp === 0
  if (!logicChanged) {
    if (contentChanged) {
      return {
        ...baseResult,
        passed: false,
        status: "content_logic_inconsistent",
        error: `extension contentSha256 drifted from baseline ${baseTag} while logicSha256 and version (${curVer}) stayed equal`,
        advisory: null,
      };
    }
    return {
      ...baseResult,
      passed: true,
      status: "unchanged",
      error: null,
      advisory: null,
    };
  }

  // verCmp === 0 && logicChanged
  if (mode === "release" && !allowUnbumpedCandidate) {
    return {
      ...baseResult,
      passed: false,
      status: "unbumped_extension_change",
      error: `extension logicSha256 changed since released baseline ${baseTag} (${baseLogic.slice(0, 12)} -> ${curLogic.slice(0, 12)}) while extension_version remained ${curVer}; bump frontend/src/core/extensionReleaseMeta.json before minting a release`,
      advisory: null,
    };
  }

  return {
    ...baseResult,
    passed: true,
    status:
      mode === "release"
        ? "unbumped_candidate_allowed"
        : "bump_required_before_release",
    error: null,
    advisory: `Extension logic changed since released baseline ${baseTag} (${baseLogic.slice(0, 12)} -> ${curLogic.slice(0, 12)}) while extension_version is still ${curVer}. Bump frontend/src/core/extensionReleaseMeta.json before minting a stable or -rc release.`,
  };
}

/**
 * Constructs the next `extensionReleaseBaseline.json` strictly from a verified
 * stable GitHub Release `release-manifest.json` + matching `dokitool-chrome-extension.zip`.
 * Refuses prereleases, tampered archives, mismatched hashes, or version regressions.
 */
export async function verifyOfficialReleaseManifestProvenance({
  manifestPath,
  zipPath,
  verifyMode = "openssh",
  sigPath = "",
  allowedSignersPath = DEFAULT_ALLOWED_SIGNERS_PATH,
  principal = DEFAULT_SIGNER_PRINCIPAL,
  namespace = DEFAULT_SIGNING_NAMESPACE,
  repo = DEFAULT_RELEASE_REPO,
  verifierScriptPath = DEFAULT_SIGNATURE_VERIFIER_PATH,
  pythonBin = process.env.PYTHON || "python3",
}) {
  if (!["openssh", "slsa", "both", "auto"].includes(verifyMode)) {
    throw new Error(
      `unsupported --verify-mode=${JSON.stringify(verifyMode)} (expected openssh, slsa, both, or auto)`,
    );
  }
  const absManifest = path.resolve(manifestPath);
  const absZip = path.resolve(zipPath);
  const absVerifier = path.resolve(verifierScriptPath);
  if (!fs.existsSync(absManifest)) {
    throw new Error(`manifest file not found: ${absManifest}`);
  }
  if (!fs.existsSync(absZip)) {
    throw new Error(`extension ZIP file not found: ${absZip}`);
  }
  if (!fs.existsSync(absVerifier)) {
    throw new Error(`release signature verifier not found: ${absVerifier}`);
  }

  const effectiveSigPath = path.resolve(sigPath || `${absManifest}.sig`);
  const effectiveAllowedSigners = path.resolve(allowedSignersPath);
  if (verifyMode === "openssh" || verifyMode === "both") {
    if (!fs.existsSync(effectiveSigPath)) {
      throw new Error(
        `refusing to advance baseline from unsigned manifest: missing signature file ${effectiveSigPath}`,
      );
    }
    if (!fs.existsSync(effectiveAllowedSigners)) {
      throw new Error(
        `refusing to advance baseline: missing allowed_signers trust root ${effectiveAllowedSigners}`,
      );
    }
  }

  // Stage dokitool-chrome-extension.zip in an isolated temp artifacts dir so
  // verify-release-signature.py binds the exact ZIP bytes even when --zip has
  // a custom filename or resides outside the manifest's directory.
  const stagingDir = await fsp.mkdtemp(
    path.join(os.tmpdir(), "dokitool-baseline-verify-"),
  );
  try {
    await fsp.copyFile(
      absZip,
      path.join(stagingDir, "dokitool-chrome-extension.zip"),
    );
    const args = [
      "-B",
      absVerifier,
      "--mode",
      verifyMode,
      "--manifest",
      absManifest,
      "--artifacts-dir",
      stagingDir,
      "--require-artifacts",
      "dokitool-chrome-extension.zip",
      "--json",
    ];
    if (verifyMode !== "slsa") {
      args.push(
        "--sig",
        effectiveSigPath,
        "--allowed-signers",
        effectiveAllowedSigners,
        "--principal",
        principal,
        "--namespace",
        namespace,
      );
    }
    if (verifyMode === "slsa" || verifyMode === "both" || verifyMode === "auto") {
      args.push("--repo", repo);
    }
    let rawOut = "";
    try {
      rawOut = execFileSync(pythonBin, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const stderr = String(err?.stderr || "").trim();
      const stdout = String(err?.stdout || "").trim();
      throw new Error(
        `official release provenance verification failed (${verifyMode}): ${stderr || stdout || err?.message || err}`,
      );
    }
    const report = JSON.parse(rawOut);
    if (!report || report.passed !== true) {
      throw new Error(
        `official release provenance verification did not pass: ${JSON.stringify(report)}`,
      );
    }
    return report;
  } finally {
    await fsp.rm(stagingDir, { recursive: true, force: true });
  }
}

export async function buildAdvancedBaselineFromVerifiedRelease({
  manifest,
  zipPath,
  previousBaseline = null,
}) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("manifest must be a JSON object");
  }
  if (manifest.release_channel !== "stable") {
    throw new Error(
      `refusing to advance baseline from non-stable release_channel=${JSON.stringify(manifest.release_channel)}`,
    );
  }
  const sourceRef = String(manifest.source_ref || "").trim();
  if (sourceRef !== "refs/heads/main") {
    throw new Error(
      `refusing to advance baseline from non-main source_ref=${JSON.stringify(manifest.source_ref)}`,
    );
  }
  const releaseTag = String(manifest.release_tag || "").trim();
  if (!STABLE_TAG_RE.test(releaseTag)) {
    throw new Error(`refusing to advance baseline from non-stable release_tag=${JSON.stringify(releaseTag)}`);
  }
  const sourceSha = String(manifest.source_sha || "").trim().toLowerCase();
  if (!SHA40_RE.test(sourceSha)) {
    throw new Error(`invalid manifest source_sha=${JSON.stringify(manifest.source_sha)}`);
  }

  const extVer = String(
    manifest.extension_version ?? manifest.product_version ?? "",
  ).trim();
  if (!SEMVER_RE.test(extVer)) {
    throw new Error(`invalid manifest extension_version=${JSON.stringify(extVer)}`);
  }

  const zipArtifactMeta = manifest.artifacts?.["dokitool-chrome-extension.zip"];
  const expectedZipSha = String(zipArtifactMeta?.sha256 || "")
    .trim()
    .toLowerCase();
  if (!SHA256_RE.test(expectedZipSha)) {
    throw new Error("manifest missing valid artifacts['dokitool-chrome-extension.zip'].sha256");
  }

  const zipBuf = await fsp.readFile(path.resolve(zipPath));
  const actualZipSha = crypto.createHash("sha256").update(zipBuf).digest("hex");
  if (actualZipSha !== expectedZipSha) {
    throw new Error(
      `extension ZIP SHA-256 mismatch vs manifest (expected=${expectedZipSha}, actual=${actualZipSha})`,
    );
  }
  if (zipArtifactMeta?.size_bytes !== undefined) {
    if (
      typeof zipArtifactMeta.size_bytes !== "number" ||
      !Number.isSafeInteger(zipArtifactMeta.size_bytes) ||
      zipArtifactMeta.size_bytes !== zipBuf.length
    ) {
      throw new Error(
        `extension ZIP size_bytes mismatch vs manifest (expected=${zipArtifactMeta.size_bytes}, actual=${zipBuf.length})`,
      );
    }
  }
  const distZipSha = String(
    manifest.frontend_dist_files?.["helper/dokitool-chrome-extension.zip"] || "",
  )
    .trim()
    .toLowerCase();
  if (distZipSha && distZipSha !== actualZipSha) {
    throw new Error(
      `manifest frontend_dist_files['helper/dokitool-chrome-extension.zip'] mismatch (expected=${distZipSha}, actual=${actualZipSha})`,
    );
  }

  const hashes = await computeExtensionContentHashes(zipBuf);
  if (!SEMVER_RE.test(String(hashes.version || "")) || hashes.version !== extVer) {
    throw new Error(
      `extension ZIP manifest.json version (${hashes.version || "missing"}) != release manifest extension_version (${extVer})`,
    );
  }
  const manifestContentSha = String(manifest.extension_content_sha256 || "")
    .trim()
    .toLowerCase();
  const manifestLogicSha = String(manifest.extension_logic_sha256 || "")
    .trim()
    .toLowerCase();
  if (manifestContentSha && manifestContentSha !== hashes.contentSha256) {
    throw new Error(
      `manifest extension_content_sha256 mismatch (manifest=${manifestContentSha}, computed=${hashes.contentSha256})`,
    );
  }
  if (manifestLogicSha && manifestLogicSha !== hashes.logicSha256) {
    throw new Error(
      `manifest extension_logic_sha256 mismatch (manifest=${manifestLogicSha}, computed=${hashes.logicSha256})`,
    );
  }

  if (previousBaseline) {
    const prevErr = validateBaselineObject(previousBaseline);
    if (prevErr) {
      throw new Error(`existing baseline is invalid: ${prevErr}`);
    }
    const cmp = compareSemver(extVer, previousBaseline.released_extension_version);
    if (cmp < 0) {
      throw new Error(
        `refusing to regress baseline version (${previousBaseline.released_extension_version} -> ${extVer})`,
      );
    }
    if (
      cmp === 0 &&
      hashes.logicSha256 !== previousBaseline.logic_sha256.trim().toLowerCase()
    ) {
      throw new Error(
        `refusing to overwrite baseline at same extension_version ${extVer} with differing logic_sha256`,
      );
    }
  }

  const nextBaseline = {
    schema_version: 1,
    released_extension_version: extVer,
    released_tag: releaseTag,
    released_source_sha: sourceSha,
    released_zip_sha256: actualZipSha,
    content_sha256: hashes.contentSha256,
    logic_sha256: hashes.logicSha256,
  };
  const nextErr = validateBaselineObject(nextBaseline);
  if (nextErr) {
    throw new Error(`generated baseline failed validation: ${nextErr}`);
  }
  return nextBaseline;
}

function parseCliArgs(argv) {
  const opts = {
    mode: "ci",
    zip: "",
    dir: "",
    baseline: DEFAULT_BASELINE_PATH,
    allowUnbumpedCandidate: false,
    advanceFromManifest: "",
    sig: "",
    allowedSigners: DEFAULT_ALLOWED_SIGNERS_PATH,
    verifyMode: "openssh",
    principal: DEFAULT_SIGNER_PRINCIPAL,
    namespace: DEFAULT_SIGNING_NAMESPACE,
    repo: DEFAULT_RELEASE_REPO,
    write: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode") {
      opts.mode = argv[++i] || "";
    } else if (arg === "--zip") {
      opts.zip = argv[++i] || "";
    } else if (arg === "--dir") {
      opts.dir = argv[++i] || "";
    } else if (arg === "--baseline") {
      opts.baseline = argv[++i] || "";
    } else if (arg === "--allow-unbumped-candidate") {
      opts.allowUnbumpedCandidate = true;
    } else if (arg === "--advance-from-manifest") {
      opts.advanceFromManifest = argv[++i] || "";
    } else if (arg === "--sig") {
      opts.sig = argv[++i] || "";
    } else if (arg === "--allowed-signers") {
      opts.allowedSigners = argv[++i] || "";
    } else if (arg === "--verify-mode") {
      opts.verifyMode = argv[++i] || "";
    } else if (arg === "--principal") {
      opts.principal = argv[++i] || "";
    } else if (arg === "--namespace") {
      opts.namespace = argv[++i] || "";
    } else if (arg === "--repo") {
      opts.repo = argv[++i] || "";
    } else if (arg === "--write") {
      opts.write = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const baselinePath = path.resolve(opts.baseline);

  if (opts.advanceFromManifest) {
    if (!opts.zip) {
      throw new Error("--advance-from-manifest requires --zip <path/to/dokitool-chrome-extension.zip>");
    }
    // Fail-closed cryptographic provenance verification via scripts/verify-release-signature.py
    // before trusting ANY manifest to advance extensionReleaseBaseline.json.
    await verifyOfficialReleaseManifestProvenance({
      manifestPath: opts.advanceFromManifest,
      zipPath: opts.zip,
      verifyMode: opts.verifyMode,
      sigPath: opts.sig,
      allowedSignersPath: opts.allowedSigners,
      principal: opts.principal,
      namespace: opts.namespace,
      repo: opts.repo,
    });
    const manifest = JSON.parse(
      await fsp.readFile(path.resolve(opts.advanceFromManifest), "utf8"),
    );
    const previousBaseline = fs.existsSync(baselinePath)
      ? JSON.parse(await fsp.readFile(baselinePath, "utf8"))
      : null;
    const nextBaseline = await buildAdvancedBaselineFromVerifiedRelease({
      manifest,
      zipPath: opts.zip,
      previousBaseline,
    });
    const rendered = `${JSON.stringify(nextBaseline, null, 2)}\n`;
    if (opts.write) {
      await fsp.writeFile(baselinePath, rendered, "utf8");
    }
    process.stdout.write(rendered);
    return;
  }

  const baseline = JSON.parse(await fsp.readFile(baselinePath, "utf8"));
  const { version: currentVersion } = loadExtensionReleaseMetaSync();

  let tempDir = "";
  try {
    let source = opts.zip || opts.dir;
    if (!source) {
      tempDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), "dokitool-ext-baseline-"),
      );
      await buildExtension({ outDir: tempDir, quiet: true });
      source = tempDir;
    }
    const hashes = await computeExtensionContentHashes(source);
    const result = evaluateExtensionReleaseBaseline({
      currentVersion,
      currentContentSha256: hashes.contentSha256,
      currentLogicSha256: hashes.logicSha256,
      baseline,
      mode: opts.mode,
      allowUnbumpedCandidate: opts.allowUnbumpedCandidate,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.advisory) {
      process.stderr.write(`[ext-baseline:${result.status}] ${result.advisory}\n`);
    }
    if (!result.passed) {
      process.stderr.write(`[ext-baseline:FAIL] ${result.error}\n`);
      process.exitCode = 1;
    }
  } finally {
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`[ext-baseline:ERROR] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
