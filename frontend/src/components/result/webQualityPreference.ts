/**
 * Pure Web SPA quality preference persistence (`localStorage`) & option selector,
 * mirroring the Extension SidePanel's `best` / `1080p` / `audio` preference without
 * touching any extension code or bundle inputs.
 */
import type { Variant } from "../../types/media";
import {
  isAudioOnlyVariant,
  resolveEffectiveDefaultVariant,
  resolveVariantResolution,
  shouldAutoUpgradeDefaultVariant,
} from "../../core/media";

export type WebQualityPreference = "best" | "1080p" | "audio";

export const WEB_QUALITY_PREFERENCE_STORAGE_KEY = "dokitool:web-quality-pref";

const VALID_PREFERENCES = new Set<WebQualityPreference>([
  "best",
  "1080p",
  "audio",
]);

export function normalizeWebQualityPreference(
  raw: unknown,
): WebQualityPreference {
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase() as WebQualityPreference;
    if (VALID_PREFERENCES.has(trimmed)) {
      return trimmed;
    }
  }
  return "best";
}

function resolveStorage(override?: Pick<Storage, "getItem" | "setItem"> | null) {
  if (override !== undefined) return override;
  if (typeof window !== "undefined" && window.localStorage) {
    return window.localStorage;
  }
  const globalStorage = (globalThis as { localStorage?: Storage }).localStorage;
  return globalStorage ?? null;
}

export function readWebQualityPreference(
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): WebQualityPreference {
  try {
    const store = resolveStorage(storage);
    if (!store || typeof store.getItem !== "function") return "best";
    return normalizeWebQualityPreference(
      store.getItem(WEB_QUALITY_PREFERENCE_STORAGE_KEY),
    );
  } catch {
    return "best";
  }
}

export function writeWebQualityPreference(
  preference: WebQualityPreference,
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): WebQualityPreference {
  const normalized = normalizeWebQualityPreference(preference);
  try {
    const store = resolveStorage(storage);
    if (store && typeof store.setItem === "function") {
      store.setItem(WEB_QUALITY_PREFERENCE_STORAGE_KEY, normalized);
    }
  } catch {
    // Restricted storage (private browsing/sandboxed iframe) stays in-memory only.
  }
  return normalized;
}

export interface WebQualityOptionCandidate {
  variant: Variant;
  source?: { id?: string; size_bytes?: number } | null;
  downloadable: boolean;
  extensionMux?: boolean;
  extensionHls?: boolean;
  clientSplitMux?: boolean;
}

function hasEffectiveAudio(option: WebQualityOptionCandidate): boolean {
  if (isAudioOnlyVariant(option.variant)) return true;
  if (option.extensionMux || option.extensionHls || option.clientSplitMux) {
    return true;
  }
  return (
    option.variant.state === "deferred" ||
    option.variant.metadata?.has_audio !== false
  );
}

function audioFormatRank(option: WebQualityOptionCandidate): number {
  const meta =
    option.variant.state !== "deferred" ? option.variant.metadata : undefined;
  const ext = String(meta?.extension || meta?.container || "").toLowerCase();
  const mime = String(meta?.mime_type || "").toLowerCase();
  if (ext === "m4a" || mime === "audio/mp4" || mime === "audio/m4a") return 3;
  if (ext === "mp3" || mime === "audio/mpeg") return 2;
  if (ext === "webm" || mime === "audio/webm") return 1;
  return 0;
}

function audioBitrateOf(option: WebQualityOptionCandidate): number {
  const meta =
    option.variant.state !== "deferred" ? option.variant.metadata : undefined;
  const bps = Number(meta?.audio_bitrate_bps ?? meta?.bitrate_bps ?? 0);
  return Number.isFinite(bps) && bps > 0 ? bps : 0;
}

/**
 * Selects the target auto-selected quality option on Web SPA according to the
 * user's saved preference while strictly preserving Unified-v1 invariants:
 * - `"best"` keeps exact legacy `resolveEffectiveDefaultVariant` + `shouldAutoUpgradeDefaultVariant`
 *   behavior so default users and existing fixtures see 0 unintended shifts.
 * - Never auto-selects when `defaultOption` is absent unless an `extensionHls` unlock exists,
 *   preserving explicit quality selection prompts for processing-required works.
 * - Never degrades an audible `defaultOption` into a silent-only non-muxed stream.
 */
export function selectWebPreferredQualityOption<
  T extends WebQualityOptionCandidate,
>(
  sortedOptions: ReadonlyArray<T>,
  defaultOption: T | null,
  preference: WebQualityPreference,
): T | null {
  const downloadable = sortedOptions.filter((opt) => opt.downloadable);
  if (!downloadable.length) return null;

  const pref = normalizeWebQualityPreference(preference);
  const best = resolveEffectiveDefaultVariant(sortedOptions, null);

  if (!defaultOption) {
    return best && shouldAutoUpgradeDefaultVariant(null, best) ? best : null;
  }

  if (pref === "best") {
    return best && shouldAutoUpgradeDefaultVariant(defaultOption, best)
      ? best
      : null;
  }

  if (pref === "audio") {
    const audioCandidates = downloadable
      .filter((opt) => isAudioOnlyVariant(opt.variant))
      .sort((a, b) => {
        const fmtDiff = audioFormatRank(b) - audioFormatRank(a);
        if (fmtDiff !== 0) return fmtDiff;
        const bpsDiff = audioBitrateOf(b) - audioBitrateOf(a);
        if (bpsDiff !== 0) return bpsDiff;
        return (b.source?.size_bytes ?? 0) - (a.source?.size_bytes ?? 0);
      });
    if (audioCandidates.length > 0) {
      return audioCandidates[0];
    }
    return best && shouldAutoUpgradeDefaultVariant(defaultOption, best)
      ? best
      : defaultOption;
  }

  // pref === "1080p"
  const defaultAudible = hasEffectiveAudio(defaultOption);
  const videoPool = downloadable.filter((opt) => {
    if (isAudioOnlyVariant(opt.variant)) return false;
    if (defaultAudible && !hasEffectiveAudio(opt)) return false;
    return true;
  });
  if (!videoPool.length) {
    return best && shouldAutoUpgradeDefaultVariant(defaultOption, best)
      ? best
      : defaultOption;
  }

  // `sortedOptions` is already canonically sorted best-first, so the first option
  // with `0 < resolutionTier <= 1088` is the highest quality within 1080p.
  const within1080 = videoPool.find((opt) => {
    const tier = resolveVariantResolution(opt.variant).resolutionTier;
    return tier > 0 && tier <= 1088;
  });
  if (within1080) {
    return within1080;
  }

  // If the server default itself has no probed resolution or is already within 1080p, keep it.
  const defaultTier = resolveVariantResolution(defaultOption.variant).resolutionTier;
  if (!isAudioOnlyVariant(defaultOption.variant) && defaultTier <= 1088) {
    return defaultOption;
  }

  // Otherwise pick the lowest resolution above 1088p (closest to 1080p).
  const above1080 = videoPool
    .map((opt) => ({
      opt,
      tier: resolveVariantResolution(opt.variant).resolutionTier,
    }))
    .filter((entry) => entry.tier > 1088)
    .sort((a, b) => a.tier - b.tier);
  if (above1080.length > 0) {
    return above1080[0].opt;
  }

  return defaultOption;
}
