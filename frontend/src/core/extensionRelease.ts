import extensionReleaseMeta from "./extensionReleaseMeta.json";
import type { KnownExtensionCapability } from "./extensionBridgeContract";

export {
  BRIDGED_WEB_ENQUEUE_KINDS,
  EXTENSION_DOWNLOAD_CAPABILITIES,
  EXTENSION_PARSE_CAPABILITIES,
  KNOWN_EXTENSION_CAPABILITIES,
  OFFSCREEN_DOWNLOAD_KINDS,
  OFFSCREEN_KIND_BRIDGE_MATRIX,
  WEB_ENQUEUE_KIND_TO_CAPABILITY,
  deriveAdvertisedBridgeCapabilities,
  type BridgedWebEnqueueKind,
  type ExtensionDownloadCapability,
  type ExtensionExecutionChannel,
  type ExtensionParseCapability,
  type KnownExtensionCapability,
  type OffscreenBridgePolicy,
  type OffscreenDownloadKind,
} from "./extensionBridgeContract";

/**
 * Lightweight extension release metadata & SemVer comparison utilities.
 *
 * Kept strictly separate from `core/media/executionPlanner.ts` so the Web SPA
 * initial bundle (`HeaderNav.vue` / `useExtensionRuntime.ts`) never pulls heavy
 * execution-planning or media-policy logic into `assets/main-*.js`.
 */

const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+$/;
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

export const LATEST_EXTENSION_VERSION: string = rawReleaseVersion;
export const EXTENSION_RELEASE_ID: string = rawReleaseExtensionId;
export const EXTENSION_VERSION_PATH = "/helper/extension-version.json" as const;
export const EXTENSION_ZIP_PATH =
  "/helper/dokitool-chrome-extension.zip" as const;

export interface ParsedExtensionVersionPayload {
  version: string;
  downloadUrl: string;
  sha256?: string;
}

export const MIN_EXTENSION_YOUTUBE_VERSION = "0.1.0" as const;
export const MIN_EXTENSION_TIKTOK_VERSION = "0.1.0" as const;

export interface ClientCapabilityEnvironment {
  extensionConnected: boolean;
  extensionVersion: string;
  extensionCapabilities: ReadonlyArray<string>;
  swMultiRangeAvailable?: boolean;
}

export interface ClientParseRoute {
  channel: "extension_client_parse" | "server_api";
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^v/i, "")
    .split("-")[0];
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function isExtensionVersionOutdated(
  installedVersion: string | null | undefined,
  latestVersion: string = LATEST_EXTENSION_VERSION,
): boolean {
  if (!installedVersion || !parseSemverTuple(installedVersion)) return false;
  return compareSemver(installedVersion, latestVersion) < 0;
}

export function isValidSameOriginExtensionDownloadUrl(
  raw: unknown,
  origin: string,
): boolean {
  if (raw === undefined) return true;
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("@")) return false;
  try {
    const u = new URL(trimmed, origin);
    return (
      u.origin === origin &&
      u.pathname === EXTENSION_ZIP_PATH &&
      !u.search &&
      !u.hash &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

export function parseExtensionVersionPayload(
  rawBody: unknown,
  origin: string,
): ParsedExtensionVersionPayload | null {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return null;
  }
  const body = rawBody as Record<string, unknown>;
  const version = typeof body.version === "string" ? body.version.trim() : "";
  if (!STRICT_SEMVER_RE.test(version)) return null;
  if (!isValidSameOriginExtensionDownloadUrl(body.download_url, origin)) {
    return null;
  }
  const rawSha = typeof body.sha256 === "string" ? body.sha256.trim() : "";
  const sha256 = /^[a-f0-9]{64}$/i.test(rawSha) ? rawSha.toLowerCase() : undefined;
  return {
    version,
    downloadUrl: `${origin}${EXTENSION_ZIP_PATH}`,
    ...(sha256 ? { sha256 } : {}),
  };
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

export function hasClientExtensionCapability(
  env: ClientCapabilityEnvironment,
  cap: KnownExtensionCapability,
): boolean {
  return Boolean(
    env.extensionConnected && env.extensionCapabilities.includes(cap),
  );
}

export function resolveClientParseRoute(
  requiresClientSession: boolean,
  env: ClientCapabilityEnvironment,
  requiredCapability: "youtube_parse" | "tiktok_parse" = "youtube_parse",
): ClientParseRoute {
  if (!requiresClientSession) {
    return { channel: "server_api" };
  }
  if (hasClientExtensionCapability(env, requiredCapability)) {
    return { channel: "extension_client_parse" };
  }
  return { channel: "server_api" };
}
