import extensionReleaseMeta from "./extensionReleaseMeta.json";
import { EXTENSION_RELEASE_ID } from "./extensionIdentity";
import {
  EXTENSION_ZIP_PATH,
  STRICT_SEMVER_RE,
  compareSemver,
  isExtensionVersionOutdated as isExtensionVersionOutdatedStrict,
  parseExtensionVersionPayload as parseExtensionVersionPayloadStrict,
  parseSemverTuple,
  type ParsedExtensionVersionPayload,
} from "./extensionRuntimeContract";

export {
  BRIDGED_WEB_ENQUEUE_KINDS,
  EXTENSION_DOWNLOAD_CAPABILITIES,
  EXTENSION_PARSE_CAPABILITIES,
  EXTENSION_RELEASE_ID,
  EXTENSION_VERSION_PATH,
  EXTENSION_ZIP_PATH,
  KNOWN_EXTENSION_CAPABILITIES,
  MIN_EXTENSION_TIKTOK_VERSION,
  MIN_EXTENSION_YOUTUBE_VERSION,
  OFFSCREEN_DOWNLOAD_KINDS,
  OFFSCREEN_KIND_BRIDGE_MATRIX,
  WEB_ENQUEUE_KIND_TO_CAPABILITY,
  compareSemver,
  deriveAdvertisedBridgeCapabilities,
  hasClientExtensionCapability,
  isValidSameOriginExtensionDownloadUrl,
  resolveClientParseRoute,
  type BridgedWebEnqueueKind,
  type ClientCapabilityEnvironment,
  type ClientParseRoute,
  type ExtensionDownloadCapability,
  type ExtensionExecutionChannel,
  type ExtensionParseCapability,
  type KnownExtensionCapability,
  type OffscreenBridgePolicy,
  type OffscreenDownloadKind,
  type ParsedExtensionVersionPayload,
} from "./extensionRuntimeContract";

/**
 * Web SPA compile-time extension release metadata & SemVer comparison utilities.
 *
 * Kept strictly separate from `core/media/executionPlanner.ts` so the Web SPA
 * initial bundle (`HeaderNav.vue` / `useExtensionRuntime.ts`) never pulls heavy
 * execution-planning or media-policy logic into `assets/main-*.js`.
 *
 * Chrome MV3 extension bundles (`src/extension/**`) MUST import from
 * `core/extensionRuntimeContract` / `core/extensionBridgeContract` instead so
 * compile-time `extensionReleaseMeta.json.version` is never inlined into
 * extension JavaScript bundles.
 */

const STRICT_EXTENSION_ID_RE = /^[a-p]{32}$/;

const rawReleaseVersion = String(extensionReleaseMeta.version ?? "").trim();
if (!STRICT_SEMVER_RE.test(rawReleaseVersion)) {
  throw new Error(
    `Invalid extensionReleaseMeta.json version: ${JSON.stringify(extensionReleaseMeta.version)}`,
  );
}
const rawReleaseExtensionId = String(
  extensionReleaseMeta.extensionId ?? "",
).trim();
if (!STRICT_EXTENSION_ID_RE.test(rawReleaseExtensionId)) {
  throw new Error(
    `Invalid extensionReleaseMeta.json extensionId: ${JSON.stringify(extensionReleaseMeta.extensionId)}`,
  );
}
if (rawReleaseExtensionId !== EXTENSION_RELEASE_ID) {
  throw new Error(
    `extensionReleaseMeta.json extensionId (${rawReleaseExtensionId}) != EXTENSION_RELEASE_ID (${EXTENSION_RELEASE_ID})`,
  );
}

export const LATEST_EXTENSION_VERSION: string = rawReleaseVersion;

export type ExtensionVersionRelation =
  | "disconnected"
  | "outdated"
  | "current"
  | "ahead";

export interface ParsedDownloadableExtensionVersionPayload
  extends ParsedExtensionVersionPayload {
  sizeBytes?: number;
}

export interface DownloadableExtensionRelease {
  version: string;
  downloadUrl: string;
  filename: string;
  sha256: string;
  sizeBytes: number | null;
  source: "compiled" | "live";
}

const STRICT_SHA256_RE = /^[a-f0-9]{64}$/i;

function normalizePositiveSafeInt(raw: unknown): number | null {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : null;
}

function normalizeSha256(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return STRICT_SHA256_RE.test(s) ? s.toLowerCase() : "";
}

export function buildExtensionDownloadFilename(
  version: string | null | undefined,
): string {
  const trimmed = String(version || "").trim();
  return STRICT_SEMVER_RE.test(trimmed)
    ? `dokitool-chrome-extension-v${trimmed}.zip`
    : "dokitool-chrome-extension.zip";
}

export function parseExtensionVersionPayload(
  rawBody: unknown,
  origin: string,
): ParsedDownloadableExtensionVersionPayload | null {
  const base = parseExtensionVersionPayloadStrict(rawBody, origin);
  if (!base) return null;
  const body = rawBody as Record<string, unknown>;
  const sizeBytes = normalizePositiveSafeInt(body.size_bytes);
  return {
    ...base,
    ...(sizeBytes !== null ? { sizeBytes } : {}),
  };
}

export function isExtensionVersionOutdated(
  installedVersion: string | null | undefined,
  latestVersion: string = LATEST_EXTENSION_VERSION,
): boolean {
  return isExtensionVersionOutdatedStrict(installedVersion, latestVersion);
}

/**
 * Classifies the user's installed extension against the currently hosted
 * downloadable package (`downloadableVersion`).
 *
 * - `"disconnected"`: no extension connected in this browser.
 * - `"outdated"`: installed < hosted (genuine upgrade available).
 * - `"current"`: installed === hosted (or malformed SemVer fail-safe).
 * - `"ahead"`: installed > hosted (e.g. server rolled back from 0.1.14 to 0.1.13
 *   while user already runs 0.1.14 — NEVER prompt to downgrade!).
 */
export function evaluateExtensionVersionRelation(
  installedVersion: string | null | undefined,
  downloadableVersion: string = LATEST_EXTENSION_VERSION,
  connected: boolean = true,
): ExtensionVersionRelation {
  if (!connected) return "disconnected";
  if (!installedVersion || !parseSemverTuple(installedVersion)) return "current";
  if (!downloadableVersion || !parseSemverTuple(downloadableVersion)) {
    return "current";
  }
  const cmp = compareSemver(installedVersion, downloadableVersion);
  if (cmp < 0) return "outdated";
  if (cmp > 0) return "ahead";
  return "current";
}

/**
 * Resolves the authoritative hosted downloadable extension version.
 *
 * Unlike a monotonic high-water mark, this accepts BOTH upgrades (`0.1.13 ->
 * 0.1.14`) and production rollbacks (`0.1.14 -> 0.1.13`) from same-origin
 * `/helper/extension-version.json` so long-lived tabs never advertise a stale
 * filename or SHA-256 that disagrees with the ZIP bytes Caddy actually serves.
 */
export function resolveEffectiveLatestExtensionVersion(
  compiledVersion: string,
  remoteVersion: string | null | undefined,
): string {
  const base = STRICT_SEMVER_RE.test(String(compiledVersion || "").trim())
    ? String(compiledVersion).trim()
    : LATEST_EXTENSION_VERSION;
  const candidate = String(remoteVersion || "").trim();
  if (!STRICT_SEMVER_RE.test(candidate)) return base;
  return candidate;
}

export function createCompiledDownloadableExtensionRelease(opts?: {
  version?: string;
  sha256?: string;
  sizeBytes?: number | null;
}): DownloadableExtensionRelease {
  const version = STRICT_SEMVER_RE.test(String(opts?.version || "").trim())
    ? String(opts?.version).trim()
    : LATEST_EXTENSION_VERSION;
  return {
    version,
    downloadUrl: EXTENSION_ZIP_PATH,
    filename: buildExtensionDownloadFilename(version),
    sha256: normalizeSha256(opts?.sha256),
    sizeBytes: normalizePositiveSafeInt(opts?.sizeBytes),
    source: "compiled",
  };
}

/**
 * Atomically binds `{ version, downloadUrl, filename, sha256, sizeBytes }` to
 * a single validated `/helper/extension-version.json` response.
 *
 * - Invalid / null `remote` retains `current` safely (fail-safe on network/404).
 * - Preserves `current.sizeBytes` when `remote` omits `size_bytes` ONLY IF both
 *   `version` AND non-empty 64-hex `sha256` match `current` (proving the same
 *   underlying ZIP artifact, e.g. fresh SSR page synced against legacy v0.1.13
 *   `/helper/extension-version.json`).
 * - Whenever `version` changes (upgrade OR rollback), `sha256` transitions from
 *   unknown (`""`) to known, `sha256` changes at the same version, OR `remote`
 *   omits `sha256`, any omitted field is atomically cleared (`""` / `null`)
 *   rather than mixing unproven metadata across artifacts.
 */
export function resolveDownloadableExtensionRelease(
  current: DownloadableExtensionRelease,
  remote: ParsedDownloadableExtensionVersionPayload | null | undefined,
): DownloadableExtensionRelease {
  if (!remote || !STRICT_SEMVER_RE.test(remote.version)) {
    return current;
  }
  const nextVersion = resolveEffectiveLatestExtensionVersion(
    current.version,
    remote.version,
  );
  const remoteSha = normalizeSha256(remote.sha256);
  const versionChanged = nextVersion !== current.version;
  const provenSameArtifact =
    !versionChanged &&
    Boolean(remoteSha) &&
    Boolean(current.sha256) &&
    remoteSha === current.sha256;
  const remoteSize = normalizePositiveSafeInt(remote.sizeBytes);
  const nextSize =
    remoteSize !== null
      ? remoteSize
      : provenSameArtifact
        ? current.sizeBytes
        : null;
  return {
    version: nextVersion,
    downloadUrl: EXTENSION_ZIP_PATH,
    filename: buildExtensionDownloadFilename(nextVersion),
    sha256: remoteSha,
    sizeBytes: nextSize,
    source: "live",
  };
}
