// ============================================================================
// Pure SLA Effective Success Rate & Synthetic Probe Isolation Calculations
// Self-contained module (zero DOM, Vue, Chrome, or extension dependencies)
// ============================================================================

import type {
  DailyPlatformStats,
  DailyStatsBucket,
} from "./statsTypes.generated";

export const EXCLUDED_NON_UPSTREAM_CODES: ReadonlySet<string> = new Set([
  "RATE_LIMITED",
  "INVALID_INPUT",
  "UNSUPPORTED_PLATFORM",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "METHOD_NOT_ALLOWED",
  "SCHEMA_VERSION_MISMATCH",
]);

export const EXCLUDED_CONTENT_BOUNDARY_CODES: ReadonlySet<string> = new Set([
  "CONTENT_UNAVAILABLE",
]);

export interface EffectiveExclusionBreakdown {
  nonUpstream: number;
  contentUnavailable: number;
  egressRestricted: number;
  syntheticProbe: number;
}

export interface EffectiveSuccessRateOptions {
  platform?: string;
  tiktokProxyConfigured?: boolean;
  syntheticTotal?: number;
  syntheticOk?: number;
  syntheticByCode?: Record<string, number> | Map<string, number> | null;
}

export interface EffectiveSuccessRateSummary {
  excludedCount: number;
  effectiveOk: number;
  effectiveTotal: number;
  effectiveSuccessRate: number | null;
  exclusionBreakdown: EffectiveExclusionBreakdown;
}

export interface DailyBucketSlaSummary {
  total: number;
  ok: number;
  failed: number;
  successRate: number | null;
  syntheticProbeTotal: number;
  syntheticProbeOk: number;
  syntheticProbeFailed: number;
  organicTotal: number;
  organicOk: number;
  organicFailed: number;
  excludedCount: number;
  effectiveOk: number;
  effectiveTotal: number;
  effectiveSuccessRate: number | null;
  exclusionBreakdown: EffectiveExclusionBreakdown;
}

function safeRatePct(ok: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  const pct = (Math.max(0, ok) / total) * 100;
  return Math.max(0, Math.min(100, pct));
}

function toEntries(
  src: Record<string, number> | Map<string, number> | null | undefined,
): Array<[string, number]> {
  if (!src) return [];
  if (src instanceof Map) {
    return Array.from(src.entries());
  }
  if (typeof src === "object") {
    return Object.entries(src);
  }
  return [];
}

/**
 * Reports whether `platform` is currently a known server-egress-restricted
 * platform where upstream IP blocks (`UPSTREAM_BLOCKED`) reflect known datacenter
 * IP boundaries rather than parser regressions:
 * - `tiktok`: restricted only when `tiktokProxyConfigured === false`
 * - `vimeo` (and normalized yt-dlp sub-extractors `vimeo_*`): always egress-restricted
 */
export function isEgressRestrictedPlatform(
  platform: string | null | undefined,
  tiktokProxyConfigured = false,
): boolean {
  const key = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  if (!key) return false;
  if (key === "tiktok") return !tiktokProxyConfigured;
  if (key === "vimeo" || key.startsWith("vimeo_")) return true;
  return false;
}

export function computeEffectiveSuccessRate(
  ok: number,
  total: number,
  byCode: Record<string, number> | Map<string, number> | null | undefined,
  options?: EffectiveSuccessRateOptions,
): EffectiveSuccessRateSummary {
  const safeTotal = Number.isFinite(total) ? Math.max(0, total) : 0;
  const safeOk = Number.isFinite(ok) ? Math.min(safeTotal, Math.max(0, ok)) : 0;

  const synByCodeMap = new Map<string, number>();
  let synCodeSum = 0;
  for (const [rawCode, rawCount] of toEntries(options?.syntheticByCode)) {
    if (!Number.isFinite(rawCount) || rawCount <= 0) continue;
    const code = String(rawCode || "").trim().toUpperCase();
    const prev = synByCodeMap.get(code) ?? 0;
    synByCodeMap.set(code, prev + rawCount);
    synCodeSum += rawCount;
  }

  const rawSynOk =
    typeof options?.syntheticOk === "number" && Number.isFinite(options.syntheticOk)
      ? Math.max(0, options.syntheticOk)
      : (synByCodeMap.get("OK") ?? 0);
  const synOk = Math.min(safeOk, rawSynOk);

  const rawSynTotal =
    typeof options?.syntheticTotal === "number" && Number.isFinite(options.syntheticTotal)
      ? Math.max(0, options.syntheticTotal)
      : synCodeSum;
  const synTotal = Math.min(safeTotal, Math.max(synOk, rawSynTotal));

  const organicTotal = Math.max(0, safeTotal - synTotal);
  const organicOk = Math.max(0, safeOk - synOk);
  const organicFailed = Math.max(0, organicTotal - organicOk);

  const egressRestrictedPlat = isEgressRestrictedPlatform(
    options?.platform,
    Boolean(options?.tiktokProxyConfigured),
  );

  let nonUpstream = 0;
  let contentUnavailable = 0;
  let egressRestricted = 0;

  for (const [rawCode, rawCount] of toEntries(byCode)) {
    if (!Number.isFinite(rawCount) || rawCount <= 0) continue;
    const code = String(rawCode || "").trim().toUpperCase();
    if (code === "OK") continue;
    const synCount = synByCodeMap.get(code) ?? 0;
    const organicCodeCount = Math.max(0, rawCount - synCount);
    if (organicCodeCount <= 0) continue;

    if (EXCLUDED_NON_UPSTREAM_CODES.has(code)) {
      nonUpstream += organicCodeCount;
    } else if (EXCLUDED_CONTENT_BOUNDARY_CODES.has(code)) {
      contentUnavailable += organicCodeCount;
    } else if (code === "UPSTREAM_BLOCKED" && egressRestrictedPlat) {
      egressRestricted += organicCodeCount;
    }
  }

  // Cap failure exclusions so malformed fixtures can never push effectiveTotal below organicOk.
  let remainingFailed = organicFailed;
  const cappedNonUpstream = Math.min(nonUpstream, remainingFailed);
  remainingFailed -= cappedNonUpstream;
  const cappedContentUnavailable = Math.min(contentUnavailable, remainingFailed);
  remainingFailed -= cappedContentUnavailable;
  const cappedEgressRestricted = Math.min(egressRestricted, remainingFailed);

  const excludedCount =
    cappedNonUpstream + cappedContentUnavailable + cappedEgressRestricted;
  const effectiveTotal = Math.max(0, organicTotal - excludedCount);
  const effectiveOk = Math.min(organicOk, effectiveTotal);
  const effectiveSuccessRate = safeRatePct(effectiveOk, effectiveTotal);

  return {
    excludedCount,
    effectiveOk,
    effectiveTotal,
    effectiveSuccessRate,
    exclusionBreakdown: {
      nonUpstream: cappedNonUpstream,
      contentUnavailable: cappedContentUnavailable,
      egressRestricted: cappedEgressRestricted,
      syntheticProbe: synTotal,
    },
  };
}

function hasPlatformSyntheticBreakdown(
  byPlatform: Record<string, DailyPlatformStats> | undefined,
): boolean {
  if (!byPlatform || typeof byPlatform !== "object") return false;
  for (const pStats of Object.values(byPlatform)) {
    if (!pStats || typeof pStats !== "object") continue;
    if ((pStats.synthetic_total ?? 0) > 0) return true;
    if (
      pStats.synthetic_by_code &&
      typeof pStats.synthetic_by_code === "object" &&
      Object.keys(pStats.synthetic_by_code).length > 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes day-level SLA effective success rate while preserving full raw ledger
 * totals, per-platform `egress_restricted` awareness (`tiktok` without proxy & `vimeo`),
 * full-platform `CONTENT_UNAVAILABLE` exclusion, and synthetic probe isolation.
 */
export function computeDailyBucketSla(
  bucket: DailyStatsBucket | null | undefined,
  tiktokProxyConfigured = false,
): DailyBucketSlaSummary {
  const total = Math.max(0, Number.isFinite(bucket?.total) ? (bucket?.total ?? 0) : 0);
  const ok = Math.min(total, Math.max(0, Number.isFinite(bucket?.ok) ? (bucket?.ok ?? 0) : 0));
  const failed = Math.max(
    0,
    Number.isFinite(bucket?.failed) ? (bucket?.failed ?? total - ok) : total - ok,
  );
  const successRate = safeRatePct(ok, total);

  const rawSynTotal = Math.max(0, bucket?.synthetic_probe_total ?? 0);
  const rawSynOk = Math.max(0, bucket?.synthetic_probe_ok ?? 0);
  const syntheticProbeTotal = Math.min(total, rawSynTotal);
  const syntheticProbeOk = Math.min(ok, syntheticProbeTotal, rawSynOk);
  const syntheticProbeFailed = Math.max(0, syntheticProbeTotal - syntheticProbeOk);

  const organicTotal = Math.max(0, total - syntheticProbeTotal);
  const organicOk = Math.max(0, ok - syntheticProbeOk);
  const organicFailed = Math.max(0, organicTotal - organicOk);

  const byPlatform = bucket?.by_platform;
  const platformEntries =
    byPlatform && typeof byPlatform === "object" ? Object.entries(byPlatform) : [];

  if (platformEntries.length === 0) {
    return {
      total,
      ok,
      failed,
      successRate,
      syntheticProbeTotal,
      syntheticProbeOk,
      syntheticProbeFailed,
      organicTotal,
      organicOk,
      organicFailed,
      excludedCount: 0,
      effectiveOk: organicOk,
      effectiveTotal: organicTotal,
      effectiveSuccessRate: safeRatePct(organicOk, organicTotal),
      exclusionBreakdown: {
        nonUpstream: 0,
        contentUnavailable: 0,
        egressRestricted: 0,
        syntheticProbe: syntheticProbeTotal,
      },
    };
  }

  const perPlatSynthetic = hasPlatformSyntheticBreakdown(byPlatform);
  let nonUpstream = 0;
  let contentUnavailable = 0;
  let egressRestricted = 0;

  for (const [platform, pStats] of platformEntries) {
    if (!pStats || typeof pStats !== "object") continue;
    const eff = computeEffectiveSuccessRate(
      pStats.ok ?? 0,
      pStats.total ?? 0,
      pStats.by_code,
      {
        platform,
        tiktokProxyConfigured,
        syntheticTotal: perPlatSynthetic ? pStats.synthetic_total : 0,
        syntheticOk: perPlatSynthetic ? pStats.synthetic_ok : 0,
        syntheticByCode: perPlatSynthetic ? pStats.synthetic_by_code : undefined,
      },
    );
    nonUpstream += eff.exclusionBreakdown.nonUpstream;
    contentUnavailable += eff.exclusionBreakdown.contentUnavailable;
    egressRestricted += eff.exclusionBreakdown.egressRestricted;
  }

  // Cap combined failure exclusions against organicFailed (guards legacy snapshots
  // where day-level synthetic_probe_total > 0 without per-platform synthetic_by_code).
  let remainingFailed = organicFailed;
  const cappedNonUpstream = Math.min(nonUpstream, remainingFailed);
  remainingFailed -= cappedNonUpstream;
  const cappedContentUnavailable = Math.min(contentUnavailable, remainingFailed);
  remainingFailed -= cappedContentUnavailable;
  const cappedEgressRestricted = Math.min(egressRestricted, remainingFailed);

  const excludedCount =
    cappedNonUpstream + cappedContentUnavailable + cappedEgressRestricted;
  const effectiveTotal = Math.max(0, organicTotal - excludedCount);
  const effectiveOk = Math.min(organicOk, effectiveTotal);
  const effectiveSuccessRate = safeRatePct(effectiveOk, effectiveTotal);

  return {
    total,
    ok,
    failed,
    successRate,
    syntheticProbeTotal,
    syntheticProbeOk,
    syntheticProbeFailed,
    organicTotal,
    organicOk,
    organicFailed,
    excludedCount,
    effectiveOk,
    effectiveTotal,
    effectiveSuccessRate,
    exclusionBreakdown: {
      nonUpstream: cappedNonUpstream,
      contentUnavailable: cappedContentUnavailable,
      egressRestricted: cappedEgressRestricted,
      syntheticProbe: syntheticProbeTotal,
    },
  };
}
