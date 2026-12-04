/**
 * Zero-dependency Single Source of Truth (SSOT) binding internal Offscreen
 * download engines (`OffscreenDownloadKind`), external Web bridge enqueue
 * payloads (`BridgedWebEnqueueKind`), handshake `capabilities`, and
 * `executionPlanner` channels.
 *
 * Kept strictly dependency-free so `core/extensionRelease.ts` (loaded in the
 * Web SPA initial chunk) never pulls heavy execution-planning or extension
 * protocol modules into `assets/main-*.js`.
 */

export const OFFSCREEN_DOWNLOAD_KINDS = [
  "direct_file",
  "youtube_direct",
  "youtube_mux",
  "dash_mux",
  "hls",
  "segments",
  "batch_zip",
] as const;

export type OffscreenDownloadKind = (typeof OFFSCREEN_DOWNLOAD_KINDS)[number];

export const EXTENSION_DOWNLOAD_CAPABILITIES = [
  "dash_mux",
  "direct_download",
  "hls_download",
  "youtube_mux",
] as const;

export type ExtensionDownloadCapability =
  (typeof EXTENSION_DOWNLOAD_CAPABILITIES)[number];

export const EXTENSION_PARSE_CAPABILITIES = [
  "youtube_parse",
  "tiktok_parse",
] as const;

export type ExtensionParseCapability =
  (typeof EXTENSION_PARSE_CAPABILITIES)[number];

export const KNOWN_EXTENSION_CAPABILITIES = [
  "dash_mux",
  "direct_download",
  "hls_download",
  "youtube_parse",
  "youtube_mux",
  "tiktok_parse",
] as const;

export type KnownExtensionCapability =
  (typeof KNOWN_EXTENSION_CAPABILITIES)[number];

export type ExtensionExecutionChannel =
  | "extension_direct"
  | "extension_youtube_mux"
  | "extension_mux"
  | "extension_hls";

export type OffscreenBridgePolicy =
  | {
      readonly bridged: true;
      readonly webEnqueueKind:
        | "direct_download"
        | "youtube_direct"
        | "youtube_mux"
        | "dash_mux"
        | "hls_download";
      readonly requiredCapability: ExtensionDownloadCapability;
      readonly executionChannel: ExtensionExecutionChannel;
    }
  | {
      readonly bridged: false;
      readonly reason: "unbridged_segments" | "sidepanel_batch_only";
    };

/**
 * Exhaustive classification matrix for every `OffscreenDownloadKind`.
 *
 * Adding a new engine kind to `OFFSCREEN_DOWNLOAD_KINDS` without explicitly
 * classifying it here (`bridged: true` with capability + execution channel, or
 * `bridged: false` with documented architectural reason) fails `vue-tsc`.
 */
export const OFFSCREEN_KIND_BRIDGE_MATRIX = {
  direct_file: {
    bridged: true,
    webEnqueueKind: "direct_download",
    requiredCapability: "direct_download",
    executionChannel: "extension_direct",
  },
  youtube_direct: {
    bridged: true,
    webEnqueueKind: "youtube_direct",
    requiredCapability: "direct_download",
    executionChannel: "extension_direct",
  },
  youtube_mux: {
    bridged: true,
    webEnqueueKind: "youtube_mux",
    requiredCapability: "youtube_mux",
    executionChannel: "extension_youtube_mux",
  },
  dash_mux: {
    bridged: true,
    webEnqueueKind: "dash_mux",
    requiredCapability: "dash_mux",
    executionChannel: "extension_mux",
  },
  hls: {
    bridged: true,
    webEnqueueKind: "hls_download",
    requiredCapability: "hls_download",
    executionChannel: "extension_hls",
  },
  segments: {
    bridged: false,
    reason: "unbridged_segments",
  },
  batch_zip: {
    bridged: false,
    reason: "sidepanel_batch_only",
  },
} as const satisfies Readonly<Record<OffscreenDownloadKind, OffscreenBridgePolicy>>;

type MatrixEntry = (typeof OFFSCREEN_KIND_BRIDGE_MATRIX)[OffscreenDownloadKind];
type BridgedMatrixEntry = Extract<MatrixEntry, { readonly bridged: true }>;

export type BridgedWebEnqueueKind = BridgedMatrixEntry["webEnqueueKind"];

export const BRIDGED_WEB_ENQUEUE_KINDS: readonly BridgedWebEnqueueKind[] =
  OFFSCREEN_DOWNLOAD_KINDS.flatMap((kind) => {
    const policy = OFFSCREEN_KIND_BRIDGE_MATRIX[kind];
    return policy.bridged ? [policy.webEnqueueKind] : [];
  });

export const WEB_ENQUEUE_KIND_TO_CAPABILITY: Readonly<
  Record<BridgedWebEnqueueKind, ExtensionDownloadCapability>
> = Object.freeze(
  Object.fromEntries(
    OFFSCREEN_DOWNLOAD_KINDS.flatMap((kind) => {
      const policy = OFFSCREEN_KIND_BRIDGE_MATRIX[kind];
      return policy.bridged
        ? [[policy.webEnqueueKind, policy.requiredCapability]]
        : [];
    }),
  ) as Record<BridgedWebEnqueueKind, ExtensionDownloadCapability>,
);

/**
 * Derives the live `WEB_EXT_PING` capabilities list strictly from actually
 * registered external bridge enqueue handlers and parse RPC handlers, making
 * unbacked static capability declarations structurally impossible.
 */
export function deriveAdvertisedBridgeCapabilities(params: {
  registeredEnqueueKinds: Iterable<BridgedWebEnqueueKind>;
  hasYouTubeParse: boolean;
  hasTikTokParse: boolean;
}): KnownExtensionCapability[] {
  const active = new Set<KnownExtensionCapability>();
  for (const kind of params.registeredEnqueueKinds) {
    const cap = WEB_ENQUEUE_KIND_TO_CAPABILITY[kind];
    if (cap) active.add(cap);
  }
  if (params.hasYouTubeParse) active.add("youtube_parse");
  if (params.hasTikTokParse) active.add("tiktok_parse");
  return KNOWN_EXTENSION_CAPABILITIES.filter((cap) => active.has(cap));
}
