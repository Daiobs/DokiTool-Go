import type { ReadyVariant, Source } from "../types/media";
import {
  availableSources,
  deliveryRoutes,
  sourcesOf,
  type TargetContext,
} from "../utils/mediaContract";
import type { OffscreenDashMuxSpec } from "./protocol";

const MAX_ESTIMATED_TRACK_BYTES = 16 * 1024 * 1024 * 1024;

function parsePositiveSafeByteSize(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : undefined;
}

function parsePositiveFiniteNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? raw
    : undefined;
}

/**
 * Estimates track byte size from `(bitrateBps * durationMs) / 8000`.
 * Returns `undefined` when metadata is missing, invalid, or exceeds the 16 GiB sanity cap.
 */
export function estimateTrackBytesFromBitrate(
  bitrateBps: unknown,
  durationMs: unknown,
): number | undefined {
  const bps = parsePositiveFiniteNumber(bitrateBps);
  const dur = parsePositiveFiniteNumber(durationMs);
  if (!bps || !dur) return undefined;
  const est = Math.round((bps * dur) / 8000);
  if (!Number.isSafeInteger(est) || est <= 0 || est > MAX_ESTIMATED_TRACK_BYTES) {
    return undefined;
  }
  return est;
}

/**
 * Extracts non-authoritative bitrate×duration track byte estimates for a `mux`
 * variant (using optional `itemDurationMs` fallback when `variant.metadata.duration_ms`
 * is absent, as on Bilibili DASH responses).
 */
export function estimateDashMuxTrackSizes(
  variant: ReadyVariant,
  itemDurationMs?: number,
): { estimatedVideoSize?: number; estimatedAudioSize?: number } {
  const videoRes =
    variant.delivery.kind === "mux"
      ? variant.delivery.resources.find((r) => r.role === "video")
      : undefined;
  const audioRes =
    variant.delivery.kind === "mux"
      ? variant.delivery.resources.find((r) => r.role === "audio")
      : undefined;
  const durationMs =
    parsePositiveFiniteNumber(variant.metadata?.duration_ms) ??
    parsePositiveFiniteNumber(videoRes?.metadata?.duration_ms) ??
    parsePositiveFiniteNumber(audioRes?.metadata?.duration_ms) ??
    parsePositiveFiniteNumber(itemDurationMs);
  if (!durationMs) return {};

  const videoBps =
    parsePositiveFiniteNumber(videoRes?.metadata?.video_bitrate_bps) ??
    parsePositiveFiniteNumber(videoRes?.metadata?.bitrate_bps) ??
    parsePositiveFiniteNumber(variant.metadata?.video_bitrate_bps);
  const audioBps =
    parsePositiveFiniteNumber(audioRes?.metadata?.audio_bitrate_bps) ??
    parsePositiveFiniteNumber(audioRes?.metadata?.bitrate_bps) ??
    parsePositiveFiniteNumber(variant.metadata?.audio_bitrate_bps);

  const estimatedVideoSize = estimateTrackBytesFromBitrate(videoBps, durationMs);
  const estimatedAudioSize = estimateTrackBytesFromBitrate(audioBps, durationMs);
  return {
    ...(estimatedVideoSize ? { estimatedVideoSize } : {}),
    ...(estimatedAudioSize ? { estimatedAudioSize } : {}),
  };
}

/**
 * Enriches an existing `OffscreenDashMuxSpec` with bitrate×duration estimates
 * for tracks whose exact `videoSize` / `audioSize` is absent.
 */
export function enrichDashMuxSpecWithEstimates(
  spec: OffscreenDashMuxSpec,
  variant: ReadyVariant,
  itemDurationMs?: number,
): OffscreenDashMuxSpec {
  const needsVideoEst = !spec.videoSize && !spec.estimatedVideoSize;
  const needsAudioEst = !spec.audioSize && !spec.estimatedAudioSize;
  if (!needsVideoEst && !needsAudioEst) return spec;
  const estimates = estimateDashMuxTrackSizes(variant, itemDurationMs);
  const estV = needsVideoEst ? estimates.estimatedVideoSize : undefined;
  const estA = needsAudioEst ? estimates.estimatedAudioSize : undefined;
  if (!estV && !estA) return spec;
  return {
    ...spec,
    ...(estV ? { estimatedVideoSize: estV } : {}),
    ...(estA ? { estimatedAudioSize: estA } : {}),
  };
}

/**
 * Pure, authoritative DASH mux spec extractor shared by SidePanel, Background,
 * and Offscreen without importing `mediabunny` or any Offscreen runtime code.
 *
 * Extracts a lossless MP4 `OffscreenDashMuxSpec` from a `delivery.kind === "mux"`
 * variant whose resources contain exactly 1 `video` (`kind: "file"`) and
 * 1 `audio` (`kind: "file"`) leaf stream with unexpired available routes.
 */
export function extractDashMuxSpec(
  variant: ReadyVariant,
  context: TargetContext = {},
  options?: { itemDurationMs?: number },
): OffscreenDashMuxSpec | null {
  if (variant.delivery.kind !== "mux") return null;
  const outputContainer = (
    variant.delivery.output?.container ||
    variant.delivery.output?.extension ||
    variant.metadata?.container ||
    variant.metadata?.extension ||
    "mp4"
  )
    .trim()
    .toLowerCase();
  if (outputContainer !== "mp4") {
    return null;
  }

  const videoResources = variant.delivery.resources.filter(
    (r) => r.role === "video",
  );
  const audioResources = variant.delivery.resources.filter(
    (r) => r.role === "audio",
  );
  if (videoResources.length !== 1 || audioResources.length !== 1) {
    return null;
  }
  const videoRes = videoResources[0];
  const audioRes = audioResources[0];
  if (
    videoRes.delivery.kind !== "file" ||
    audioRes.delivery.kind !== "file"
  ) {
    return null;
  }

  const availVideo = availableSources(videoRes.delivery.sources, context.now);
  const availAudio = availableSources(audioRes.delivery.sources, context.now);
  if (!availVideo.length || !availAudio.length) {
    return null;
  }

  let videoRoutes: string[];
  let audioRoutes: string[];
  try {
    videoRoutes = deliveryRoutes(availVideo, context);
    audioRoutes = deliveryRoutes(availAudio, context);
  } catch {
    return null;
  }
  if (!videoRoutes.length || !audioRoutes.length) {
    return null;
  }

  const videoSize = parsePositiveSafeByteSize(availVideo[0]?.size_bytes);
  const audioSize = parsePositiveSafeByteSize(availAudio[0]?.size_bytes);
  const estimates =
    !videoSize || !audioSize
      ? estimateDashMuxTrackSizes(variant, options?.itemDurationMs)
      : {};
  const estimatedVideoSize = !videoSize ? estimates.estimatedVideoSize : undefined;
  const estimatedAudioSize = !audioSize ? estimates.estimatedAudioSize : undefined;

  return {
    videoRoutes,
    audioRoutes,
    ...(videoSize ? { videoSize } : {}),
    ...(audioSize ? { audioSize } : {}),
    ...(estimatedVideoSize ? { estimatedVideoSize } : {}),
    ...(estimatedAudioSize ? { estimatedAudioSize } : {}),
    outputContainer: "mp4",
  };
}

/**
 * Returns the earliest finite `expires_at` epoch timestamp (ms) across a set of
 * candidate sources, ignoring unavailable or missing expiration fields.
 */
export function computeEarliestExpiresAtMs(
  sources: ReadonlyArray<Source | null | undefined>,
): number | undefined {
  let earliest: number | undefined;
  for (const src of sources) {
    if (!src || src.availability === "unavailable" || !src.expires_at) {
      continue;
    }
    const ms = Date.parse(src.expires_at);
    if (!Number.isFinite(ms)) continue;
    if (earliest === undefined || ms < earliest) {
      earliest = ms;
    }
  }
  return earliest;
}

/**
 * Computes the earliest candidate `expires_at` timestamp (ms) for a variant's
 * active delivery sources (honoring `now` when unexpired sources exist).
 */
export function extractVariantEarliestExpiresAtMs(
  variant: ReadyVariant,
  now?: number,
): number | undefined {
  const delivery = variant.delivery;
  if (delivery.kind === "mux") {
    const candidates: Source[] = [];
    for (const res of delivery.resources) {
      if (
        (res.role === "video" || res.role === "audio") &&
        res.delivery.kind === "file"
      ) {
        const avail = availableSources(res.delivery.sources, now);
        candidates.push(...(avail.length ? avail : res.delivery.sources));
      }
    }
    return computeEarliestExpiresAtMs(candidates);
  }
  const allSources = sourcesOf(delivery);
  const avail = availableSources(allSources, now);
  return computeEarliestExpiresAtMs(avail.length ? avail : allSources);
}
