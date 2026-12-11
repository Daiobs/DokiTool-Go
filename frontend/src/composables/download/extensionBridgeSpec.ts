import type { ReadyVariant } from "../../types/media";
import {
  availableSources,
  readyItem,
  readyVariant,
  sourceRoutes,
} from "../../utils/mediaContract";
import {
  isAudioOnlyVariant,
  resolveProtectedExtensionAudioRoutes,
  resolveWhitelistedExtensionHlsRoutes,
  resolveWhitelistedExtensionMuxSpec,
} from "../../core/media";
import {
  WEB_ENQUEUE_KIND_TO_CAPABILITY,
  type ExtensionDownloadCapability,
} from "../../core/extensionRelease";
import type {
  WebExtEnqueuePayload,
  WebExtHlsOptionsPayload,
} from "../../extension/protocol";
import {
  formatSavePathLabel,
  type DownloadMessageKey,
  type SavePathKey,
} from "../../utils/downloadI18n";
import { filenameFor, type ItemSnapshot } from "./helpers";

/**
 * Extracts every media URL carried by any `WebExtEnqueuePayload` variant so
 * `UNWHITELISTED_CDN` upgrade detection covers all bridged download kinds
 * (including `dash_mux`, `youtube_mux`, and `hls_download`).
 */
export function extractPayloadCandidateRoutes(
  payload: WebExtEnqueuePayload,
): string[] {
  switch (payload.kind) {
    case "direct_download":
    case "hls_download":
      return payload.routes;
    case "youtube_direct":
      return [payload.url];
    case "dash_mux":
      return [...payload.dashMux.videoRoutes, ...payload.dashMux.audioRoutes];
    case "youtube_mux":
      return [payload.youtubeMux.videoUrl, payload.youtubeMux.audioUrl];
    default: {
      const _exhaustive: never = payload;
      void _exhaustive;
      return [];
    }
  }
}

function parsePositiveBoundInt(
  raw: unknown,
  maxValue: number,
): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const rounded = Math.round(raw);
  return Number.isSafeInteger(rounded) && rounded >= 1 && rounded <= maxValue
    ? rounded
    : undefined;
}

function sanitizeOptionalRepId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.includes("://") ||
    !/^[A-Za-z0-9._:@/+=-]{1,128}$/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export function buildHlsWebBridgePayload(params: {
  platform: string;
  title: string;
  filename: string;
  routes: string[];
  variant: ReadyVariant;
  mode: "adaptive" | "single";
  sizeBytes?: number;
}): Extract<WebExtEnqueuePayload, { kind: "hls_download" }> {
  const { platform, title, filename, routes, variant, mode, sizeBytes } = params;
  const audioOnly = isAudioOnlyVariant(variant);
  const preferredHeight = parsePositiveBoundInt(
    variant.metadata?.height,
    8640,
  );
  const preferredBitrate = parsePositiveBoundInt(
    variant.metadata?.video_bitrate_bps ?? variant.metadata?.bitrate_bps,
    200_000_000,
  );
  const selection =
    variant.delivery.kind === "hls" ? variant.delivery.selection : undefined;
  const videoRepresentationId = sanitizeOptionalRepId(
    selection?.video_representation_id,
  );
  const audioRepresentationId = sanitizeOptionalRepId(
    selection?.audio_representation_id,
  );
  const hls: WebExtHlsOptionsPayload = {
    mode,
    ...(audioOnly ? { qualityPreference: "audio" } : {}),
    ...(preferredHeight !== undefined ? { preferredHeight } : {}),
    ...(preferredBitrate !== undefined ? { preferredBitrate } : {}),
    ...(videoRepresentationId ? { videoRepresentationId } : {}),
    ...(audioRepresentationId ? { audioRepresentationId } : {}),
  };
  const mimeType: "video/mp4" | "audio/mp4" | "video/mp2t" =
    mode === "adaptive"
      ? audioOnly
        ? "audio/mp4"
        : "video/mp4"
      : filename.toLowerCase().endsWith(".m4a")
        ? "audio/mp4"
        : filename.toLowerCase().endsWith(".ts")
          ? "video/mp2t"
          : "video/mp4";
  return {
    kind: "hls_download",
    platform: platform || "media",
    title: title || filename,
    filename,
    routes,
    hls,
    ...(sizeBytes && Number.isSafeInteger(sizeBytes) && sizeBytes > 0
      ? { sizeBytes }
      : {}),
    mimeType,
  };
}

export type EnqueueRejectReason = "in_flight" | "extension_unavailable";

export interface BridgeEnqueueItemOptions {
  separateOnly?: boolean;
  autoRefreshUsed?: boolean;
  requireSplitMux?: boolean;
  preferExtensionDirect?: boolean;
  extensionOnly?: boolean;
}

export interface BuiltExtensionBridgeSpec {
  filename: string;
  payload: WebExtEnqueuePayload;
  savePathKey: SavePathKey;
  savePathLabel: string;
  startStatusKey: DownloadMessageKey;
  startStatusText: string;
  selectionKey: string;
  requiredCapability: ExtensionDownloadCapability;
  missingCapabilityToastKey: DownloadMessageKey;
}

export interface BuildExtensionBridgeSpecDeps {
  apiContext: { apiOrigin: string };
  getLocale: () => string;
  t: (
    key: DownloadMessageKey,
    params?: Record<string, string | number>,
  ) => string;
}

export function buildExtensionBridgeSpec(
  snapshot: ItemSnapshot,
  deps: BuildExtensionBridgeSpecDeps,
): BuiltExtensionBridgeSpec | null {
  const { apiContext, getLocale, t } = deps;
  if (!readyItem(snapshot.item)) return null;
  const variantId =
    snapshot.choice?.variant_id || snapshot.item.default?.variant_id;
  const variant = variantId
    ? snapshot.item.variants.find((candidate) => candidate.id === variantId)
    : undefined;
  if (!readyVariant(variant)) return null;

  if (variant.delivery.kind === "mux") {
    const dashMux = resolveWhitelistedExtensionMuxSpec(
      variant,
      apiContext,
      undefined,
      { itemDurationMs: snapshot.item.duration_ms },
    );
    if (!dashMux) return null;
    const filename = filenameFor(snapshot, dashMux.outputContainer, variant);
    const exactTotal =
      dashMux.videoSize && dashMux.audioSize
        ? dashMux.videoSize + dashMux.audioSize
        : 0;
    return {
      filename,
      payload: {
        kind: "dash_mux",
        platform: snapshot.platform || "media",
        title: snapshot.title || snapshot.item.title || filename,
        filename,
        dashMux: {
          videoRoutes: dashMux.videoRoutes,
          audioRoutes: dashMux.audioRoutes,
          ...(dashMux.videoSize ? { videoSize: dashMux.videoSize } : {}),
          ...(dashMux.audioSize ? { audioSize: dashMux.audioSize } : {}),
          ...(dashMux.estimatedVideoSize
            ? { estimatedVideoSize: dashMux.estimatedVideoSize }
            : {}),
          ...(dashMux.estimatedAudioSize
            ? { estimatedAudioSize: dashMux.estimatedAudioSize }
            : {}),
          outputContainer: "mp4",
        },
        ...(exactTotal > 0 ? { sizeBytes: exactTotal } : {}),
        mimeType: "video/mp4",
      },
      savePathKey: "ext_mux",
      savePathLabel: formatSavePathLabel("ext_mux", getLocale()),
      startStatusKey: "status_ext_mux_taken_over",
      startStatusText: t("status_ext_mux_taken_over"),
      selectionKey: JSON.stringify([
        snapshot.version,
        snapshot.item.id,
        variant.id,
        "ext-dash-mux",
      ]),
      requiredCapability: WEB_ENQUEUE_KIND_TO_CAPABILITY.dash_mux,
      missingCapabilityToastKey: "toast_install_ext_mux",
    };
  }

  if (
    variant.delivery.kind === "hls" &&
    variant.delivery.scope !== "single"
  ) {
    const routes = resolveWhitelistedExtensionHlsRoutes(variant, apiContext);
    if (!routes || routes.length === 0) return null;
    const audioOnly = isAudioOnlyVariant(variant);
    const ext = audioOnly ? "m4a" : "mp4";
    const filename = filenameFor(snapshot, ext, variant);
    const payload = buildHlsWebBridgePayload({
      platform: snapshot.platform || "media",
      title: snapshot.title || snapshot.item.title || filename,
      filename,
      routes,
      variant,
      mode: "adaptive",
    });
    return {
      filename,
      payload,
      savePathKey: "ext_hls",
      savePathLabel: formatSavePathLabel("ext_hls", getLocale()),
      startStatusKey: "status_ext_hls_taken_over",
      startStatusText: t("status_ext_hls_taken_over"),
      selectionKey: JSON.stringify([
        snapshot.version,
        snapshot.item.id,
        variant.id,
        "ext-adaptive-hls",
      ]),
      requiredCapability: WEB_ENQUEUE_KIND_TO_CAPABILITY.hls_download,
      missingCapabilityToastKey: "toast_install_ext_hls",
    };
  }

  if (
    snapshot.isAttachment &&
    snapshot.item.type === "audio" &&
    variant.delivery.kind === "file"
  ) {
    const routes = resolveProtectedExtensionAudioRoutes(
      { delivery: variant.delivery },
      apiContext,
    );
    if (routes && routes.length > 0) {
      const audioBaseSnapshot: ItemSnapshot = {
        ...snapshot,
        isAttachment: false,
      };
      const filename = filenameFor(audioBaseSnapshot, "m4a", variant);
      const primaryRoute = routes[0];
      const matchedSource = availableSources(variant.delivery.sources).find(
        (src) => sourceRoutes(src, apiContext).includes(primaryRoute),
      );
      const sizeBytes =
        matchedSource?.size_bytes ?? variant.delivery.sources[0]?.size_bytes;
      return {
        filename,
        payload: {
          kind: "direct_download",
          platform: snapshot.platform || "media",
          title: snapshot.title || snapshot.item.title || filename,
          filename,
          routes,
          ...(sizeBytes ? { sizeBytes } : {}),
          mimeType: "audio/mp4",
        },
        savePathKey: "ext_direct",
        savePathLabel: formatSavePathLabel("ext_direct", getLocale()),
        startStatusKey: "status_ext_bg_audio",
        startStatusText: t("status_ext_bg_audio"),
        selectionKey: JSON.stringify([
          snapshot.version,
          snapshot.item.id,
          variant.id,
          "ext-direct-audio",
        ]),
        requiredCapability: WEB_ENQUEUE_KIND_TO_CAPABILITY.direct_download,
        missingCapabilityToastKey: "toast_install_ext_first",
      };
    }
  }

  return null;
}
