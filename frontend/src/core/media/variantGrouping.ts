import type { Variant } from "../../types/media";

/**
 * Resolves a canonical non-SDR HDR discriminator tag (`hdr10`, `hdr10_plus`,
 * `hlg`, `dolby_vision`, `hdr_unknown`) from variant-level or mux video-track
 * metadata. Returns `""` for SDR / unspecified tracks so SDR variants collapse
 * cleanly while HDR tracks are NEVER collapsed into SDR tiers on either Web or
 * Extension SidePanel.
 */
export function resolveVariantHdrTag(variant: Variant | null | undefined): string {
  if (!variant || variant.state === "deferred") return "";
  const videoRes =
    variant.delivery.kind === "mux"
      ? variant.delivery.resources.find((r) => r.role === "video")
      : undefined;
  const rawHdr = variant.metadata?.hdr_type ?? videoRes?.metadata?.hdr_type;
  return rawHdr && rawHdr !== "sdr" ? String(rawHdr) : "";
}

export interface VideoVariantGroupKeyParams {
  resolutionBucket: number;
  fps: number;
  tierSubRank: number;
  hasAudio: boolean;
  hdrTag: string;
  /** Optional provenance discriminator (`1` = original_endpoint, `0` = standard). */
  isOriginalProvenance?: boolean;
}

/**
 * Single authoritative grouping-key builder shared across Web
 * (`groupVariantsForDisplay`) and Extension SidePanel
 * (`groupSidePanelQualityOptions`) so both surfaces enforce identical
 * `(resolution, fps, tierSubRank, hasAudio, hdrTag[, provenance])` separation.
 */
export function buildVideoVariantGroupKey(
  params: VideoVariantGroupKeyParams,
): string {
  const fpsBucket = params.fps >= 50 ? 60 : 30;
  const audioBucket = params.hasAudio ? 1 : 0;
  if (params.isOriginalProvenance !== undefined) {
    return JSON.stringify([
      "video",
      params.resolutionBucket,
      fpsBucket,
      params.tierSubRank,
      audioBucket,
      params.hdrTag,
      params.isOriginalProvenance ? 1 : 0,
    ]);
  }
  return JSON.stringify([
    "video",
    params.resolutionBucket,
    fpsBucket,
    params.tierSubRank,
    audioBucket,
    params.hdrTag,
  ]);
}
