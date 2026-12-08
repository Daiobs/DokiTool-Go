import extensionReleaseMeta from "./extensionReleaseMeta.json";
import { EXTENSION_RELEASE_ID } from "./extensionIdentity";
import {
  STRICT_SEMVER_RE,
  compareSemver,
  isExtensionVersionOutdated as isExtensionVersionOutdatedStrict,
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
  parseExtensionVersionPayload,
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

export function isExtensionVersionOutdated(
  installedVersion: string | null | undefined,
  latestVersion: string = LATEST_EXTENSION_VERSION,
): boolean {
  return isExtensionVersionOutdatedStrict(installedVersion, latestVersion);
}

export function resolveEffectiveLatestExtensionVersion(
  compiledVersion: string,
  remoteVersion: string | null | undefined,
): string {
  const base = STRICT_SEMVER_RE.test(String(compiledVersion || "").trim())
    ? String(compiledVersion).trim()
    : LATEST_EXTENSION_VERSION;
  const candidate = String(remoteVersion || "").trim();
  if (!STRICT_SEMVER_RE.test(candidate)) return base;
  return compareSemver(candidate, base) > 0 ? candidate : base;
}
