import type { Variant } from "../../types/media";
import {
  resolveVariantResolution,
  videoCodecCompatibilityRank,
} from "./variantSort";

/**
 * Pure default-variant selection & automatic quality upgrade rules shared
 * across Web SPA, Extension SidePanel, and Extension Quick Download.
 *
 * Extracted cohesively from `variantSort.ts` to keep every `src/core/**`
 * module well below the 600-line complexity cap.
 */

/**
 * Resolves the effective default variant option for an item given already
 * canonically sorted options and an optional explicit user manual choice.
 *
 * - If the user manually selected a variant ID present in `sortedOptions`, keeps it.
 * - Otherwise selects the top-ranked downloadable video option (or top downloadable
 *   option if audio-only), enabling automatic upgrade (e.g. Web 720p -> 1080p H.264
 *   when the extension connects, and XHS 4K original endpoint by default).
 */
export function resolveEffectiveDefaultVariant<
  T extends {
    variant: { id: string };
    downloadable: boolean;
    isAudioOnly?: boolean;
  },
>(
  sortedOptions: ReadonlyArray<T>,
  userManualVariantId?: string | null,
): T | null {
  if (!sortedOptions.length) return null;
  if (userManualVariantId) {
    const manual = sortedOptions.find(
      (opt) => opt.variant.id === userManualVariantId,
    );
    if (manual) return manual;
  }
  const topDownloadableVideo = sortedOptions.find(
    (opt) => opt.downloadable && !opt.isAudioOnly,
  );
  if (topDownloadableVideo) return topDownloadableVideo;
  const topDownloadable = sortedOptions.find((opt) => opt.downloadable);
  return topDownloadable ?? sortedOptions[0] ?? null;
}

/**
 * Determines whether the Web UI should automatically upgrade the active variant
 * from the server's `item.default` to `bestOption` when the user has not made
 * an explicit manual selection.
 *
 * Preserves three Unified-v1 / playback invariants:
 * - Never auto-selects when `item.default` is absent (`defaultOption == null`),
 *   keeping the explicit "请先选择画质" prompt for processing-required items.
 * - Never silently replaces an unprobed (`resolutionTier === 0`) server default
 *   with a backup unless `bestOption` is an unlocked `extensionMux` or
 *   `provenance === "original_endpoint"`.
 * - Never degrades an inline-audible server default into a silent-preview split
 *   track (`has_audio === false`) unless `extensionMux` (with playable fallback)
 *   is handling playback & muxing.
 */
export function shouldAutoUpgradeDefaultVariant(
  defaultOption: {
    variant: Variant;
    downloadable?: boolean;
    extensionMux?: boolean;
    extensionHls?: boolean;
    clientSplitMux?: boolean;
  } | null,
  bestOption: {
    variant: Variant;
    downloadable: boolean;
    extensionMux?: boolean;
    extensionHls?: boolean;
    clientSplitMux?: boolean;
  } | null,
): boolean {
  if (!bestOption || !bestOption.downloadable) return false;
  if (!defaultOption) {
    // Allow auto-selecting an unlocked extension adaptive HLS variant when the
    // server omitted `item.default` (`default_unavailable_reason: "processing_required"`,
    // e.g. Pinterest pure-HLS posts), achieving one-click parity with SidePanel.
    return Boolean(bestOption.extensionHls);
  }
  if (bestOption.variant.id === defaultOption.variant.id) return false;

  if (bestOption.extensionMux && !defaultOption.extensionMux) {
    return true;
  }
  if (bestOption.extensionHls && !defaultOption.extensionHls) {
    if (defaultOption.downloadable === false) {
      return true;
    }
    const defaultRes = resolveVariantResolution(defaultOption.variant);
    const bestRes = resolveVariantResolution(bestOption.variant);
    if (
      bestRes.resolutionTier > defaultRes.resolutionTier ||
      (bestRes.resolutionTier === defaultRes.resolutionTier &&
        bestRes.fps > defaultRes.fps)
    ) {
      return true;
    }
    return false;
  }
  if (bestOption.clientSplitMux && !defaultOption.clientSplitMux) {
    const defaultRes = resolveVariantResolution(defaultOption.variant);
    const bestRes = resolveVariantResolution(bestOption.variant);
    if (
      defaultRes.resolutionTier <= 0 ||
      bestRes.resolutionTier > defaultRes.resolutionTier ||
      (bestRes.resolutionTier === defaultRes.resolutionTier &&
        bestRes.fps > defaultRes.fps)
    ) {
      return true;
    }
  }
  const bestMeta =
    bestOption.variant.state !== "deferred"
      ? bestOption.variant.metadata
      : undefined;
  const defaultMeta =
    defaultOption.variant.state !== "deferred"
      ? defaultOption.variant.metadata
      : undefined;

  if (bestMeta?.has_audio === false && defaultMeta?.has_audio !== false) {
    return false;
  }

  const defaultRes = resolveVariantResolution(defaultOption.variant);
  const bestRes = resolveVariantResolution(bestOption.variant);

  if (
    bestOption.variant.provenance === "original_endpoint" &&
    defaultOption.variant.provenance !== "original_endpoint"
  ) {
    if (
      bestRes.pixelArea > 0 &&
      defaultRes.pixelArea > 0 &&
      (bestRes.resolutionTier < defaultRes.resolutionTier ||
        bestRes.pixelArea < defaultRes.pixelArea)
    ) {
      return false;
    }
    return true;
  }

  if (defaultRes.resolutionTier <= 0) {
    return false;
  }
  if (bestRes.resolutionTier > defaultRes.resolutionTier) {
    return true;
  }
  if (bestRes.resolutionTier < defaultRes.resolutionTier) {
    return false;
  }
  if (bestRes.fps > defaultRes.fps) {
    return true;
  }
  if (bestRes.fps < defaultRes.fps) {
    return false;
  }
  if (bestRes.shortEdge > 0 && defaultRes.shortEdge > 0) {
    if (bestRes.shortEdge < defaultRes.shortEdge) return false;
    if (bestRes.shortEdge > defaultRes.shortEdge) return true;
  }
  if (bestRes.pixelArea > 0 && defaultRes.pixelArea > 0) {
    if (bestRes.pixelArea < defaultRes.pixelArea) return false;
    if (bestRes.pixelArea > defaultRes.pixelArea) return true;
  }
  const bestBitrate = Number(
    bestMeta?.video_bitrate_bps ?? bestMeta?.bitrate_bps ?? 0,
  );
  const defaultBitrate = Number(
    defaultMeta?.video_bitrate_bps ?? defaultMeta?.bitrate_bps ?? 0,
  );
  const bothBitratesKnown =
    Number.isFinite(bestBitrate) &&
    Number.isFinite(defaultBitrate) &&
    bestBitrate > 0 &&
    defaultBitrate > 0;
  const variantSizeBytes = (v: Variant): number => {
    if (v.state === "deferred" || v.delivery.kind !== "file") return 0;
    const raw = Number(v.delivery.sources[0]?.size_bytes ?? 0);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  };
  const bestSize = variantSizeBytes(bestOption.variant);
  const defaultSize = variantSizeBytes(defaultOption.variant);
  const bestCodecRank = videoCodecCompatibilityRank(bestMeta?.video_codec);
  const defaultCodecRank = videoCodecCompatibilityRank(defaultMeta?.video_codec);
  if (bestCodecRank > 0 && defaultCodecRank > 0) {
    if (bestCodecRank > defaultCodecRank) {
      // Never trade a substantially higher-bitrate HEVC/AV1 master for a
      // lower-bitrate compatibility stream (e.g. HEVC 8Mbps -> H.264 1.5Mbps).
      if (bothBitratesKnown && bestBitrate < defaultBitrate) return false;
      if (!bothBitratesKnown && bestSize > 0 && defaultSize > 0 && bestSize < defaultSize) {
        return false;
      }
      return true;
    }
    if (bestCodecRank < defaultCodecRank) return false;
  }
  return bothBitratesKnown && bestBitrate > defaultBitrate;
}
