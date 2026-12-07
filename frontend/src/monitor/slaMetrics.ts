// ============================================================================
// Pure SLA Effective Success Rate & Heuristic Probe Stratification Engine
// Self-contained module (zero DOM, Vue, Chrome, or extension dependencies)
//
// Trust & attribution invariants:
// 1. RATE_LIMITED is NEVER blindly excluded: only server-attributed local
//    admission throttling (`admission_rate_limited`) is excluded; upstream 429
//    (`upstream_rate_limited`) remains a real SLA failure; legacy unattributed
//    RATE_LIMITED counts stay conservatively in the denominator and are disclosed.
// 2. Authoritative SLA & alerts NEVER exclude unauthenticated User-Agent
//    heuristic probes (`synthetic_*`): spoofing Patrol/Smoke User-Agent cannot
//    hide failures or blind health alerts. Heuristic organic estimates are
//    exposed separately with explicit completeness checks.
// 3. Legacy snapshots containing `synthetic_probe_total > 0` without complete
//    ok/failed or per-platform splits mark heuristic organic estimates as
//    incomplete (`null`) instead of silently fabricating 100%.
// 4. Historical daily SLA uses point-in-time recorded `egress_restricted`
//    counters rather than retroactively applying current `proxy_configured`
//    across past days.
// ============================================================================

import type {
  DailyPlatformStats,
  DailyStatsBucket,
} from "./statsTypes.generated";

/**
 * Deterministic client/auth 4xx outcome codes excluded from upstream SLA.
 * Note: `RATE_LIMITED` is intentionally NOT in this set because upstream 429
 * is a real service/upstream failure while only local `admission_429` is excluded.
 */
export const EXCLUDED_NON_UPSTREAM_CODES: ReadonlySet<string> = new Set([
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

export type SyntheticBreakdownStatus = "none" | "complete" | "incomplete_legacy";

export interface EffectiveExclusionBreakdown {
  admissionRateLimited: number;
  client4xx: number;
  /** Compatibility aggregate: admissionRateLimited + client4xx */
  nonUpstream: number;
  contentUnavailable: number;
  egressRestricted: number;
  /**
   * Unauthenticated UA heuristic probe volume observed in this window.
   * Recorded for transparent stratification ONLY; NEVER subtracted from
   * authoritative `effectiveTotal` / `effectiveSuccessRate`.
   */
  syntheticProbe: number;
  /** Upstream HTTP 429 counts explicitly kept inside the SLA denominator as real failures. */
  upstreamRateLimited: number;
  /** Legacy RATE_LIMITED counts lacking admission/upstream split (kept conservatively in SLA). */
  unattributedRateLimited: number;
  /** Legacy TikTok UPSTREAM_BLOCKED counts lacking point-in-time proxy attribution (kept conservatively in SLA). */
  unattributedTikTokBlocked: number;
}

export interface EffectiveSuccessRateOptions {
  platform?: string;
  /**
   * Only set true for single-process `since_start` snapshots where process-wide
   * `tiktok.proxy_configured` is constant since startup. Historical daily buckets
   * MUST keep this false so changing today's proxy switch never rewrites past days.
   */
  allowCurrentProxyInference?: boolean;
  tiktokProxyConfigured?: boolean;
  /** Server-attributed local admission HTTP 429 count (non-upstream, excluded). */
  admissionRateLimited?: number;
  /** Server-attributed upstream HTTP 429 count (real upstream failure, retained). */
  upstreamRateLimited?: number;
  /**
   * When true, `admissionRateLimited` is authoritative for the entire window
   * (e.g. live `since_start` counters) so remaining RATE_LIMITED is known to be upstream.
   */
  rateLimitAttributionComplete?: boolean;
  /** Point-in-time recorded known egress-restricted UPSTREAM_BLOCKED count. */
  egressRestricted?: number;
  /** Point-in-time recorded proxied TikTok UPSTREAM_BLOCKED count (real failure). */
  egressProxiedBlocked?: number;
  /** Unauthenticated UA heuristic probe counts (stratification/reference only). */
  syntheticTotal?: number;
  syntheticOk?: number;
  syntheticFailed?: number;
  syntheticByCode?: Record<string, number> | Map<string, number> | null;
}

export interface EffectiveSuccessRateSummary {
  excludedCount: number;
  effectiveOk: number;
  effectiveTotal: number;
  effectiveSuccessRate: number | null;
  exclusionBreakdown: EffectiveExclusionBreakdown;
  syntheticBreakdownComplete: boolean;
  syntheticStatus: SyntheticBreakdownStatus;
  organicHeuristicTotal: number;
  organicHeuristicOk: number | null;
  organicHeuristicFailed: number | null;
  organicHeuristicRate: number | null;
}

export interface DailyBucketSlaSummary {
  total: number;
  ok: number;
  failed: number;
  successRate: number | null;
  syntheticProbeTotal: number;
  syntheticProbeOk: number | null;
  syntheticProbeFailed: number | null;
  syntheticBreakdownComplete: boolean;
  syntheticStatus: SyntheticBreakdownStatus;
  organicTotal: number;
  organicOk: number | null;
  organicFailed: number | null;
  /** Unauthenticated UA-heuristic organic raw rate (null when legacy split is incomplete). */
  organicHeuristicRate: number | null;
  /** Authoritative SLA counters (never excludes unauthenticated UA probes). */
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

function safeNonNeg(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : 0;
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

export function isVimeoPlatformKey(platform: string | null | undefined): boolean {
  const key = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  return key === "vimeo" || key.startsWith("vimeo_");
}

/**
 * Reports whether `platform` is a known datacenter egress-restricted platform
 * given a point-in-time `tiktokProxyConfigured` state:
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
  if (isVimeoPlatformKey(key)) return true;
  return false;
}

export function computeEffectiveSuccessRate(
  ok: number,
  total: number,
  byCode: Record<string, number> | Map<string, number> | null | undefined,
  options?: EffectiveSuccessRateOptions,
): EffectiveSuccessRateSummary {
  const safeTotal = safeNonNeg(total);
  const safeOk = Math.min(safeTotal, safeNonNeg(ok));
  const safeFailed = Math.max(0, safeTotal - safeOk);

  const normalizedPlatform =
    typeof options?.platform === "string"
      ? options.platform.trim().toLowerCase()
      : "";

  let client4xx = 0;
  let contentUnavailable = 0;
  let totalRateLimited = 0;
  let totalUpstreamBlocked = 0;

  for (const [rawCode, rawCount] of toEntries(byCode)) {
    const count = safeNonNeg(rawCount);
    if (count <= 0) continue;
    const code = String(rawCode || "").trim().toUpperCase();
    if (code === "OK") continue;
    if (EXCLUDED_NON_UPSTREAM_CODES.has(code)) {
      client4xx += count;
    } else if (EXCLUDED_CONTENT_BOUNDARY_CODES.has(code)) {
      contentUnavailable += count;
    } else if (code === "RATE_LIMITED") {
      totalRateLimited += count;
    } else if (code === "UPSTREAM_BLOCKED") {
      totalUpstreamBlocked += count;
    }
  }

  // 1. RATE_LIMITED attribution (J-R1):
  //    Only explicit server-attributed local admission 429 is excluded.
  //    Upstream 429 and legacy unattributed 429 remain in the SLA denominator.
  const rawAdm429 = safeNonNeg(options?.admissionRateLimited);
  const rawUp429 = safeNonNeg(options?.upstreamRateLimited);
  const admissionRateLimited = Math.min(totalRateLimited, rawAdm429);
  const remaining429 = Math.max(0, totalRateLimited - admissionRateLimited);
  let upstreamRateLimited = 0;
  let unattributedRateLimited = 0;
  if (options?.rateLimitAttributionComplete) {
    upstreamRateLimited = remaining429;
  } else {
    upstreamRateLimited = Math.min(remaining429, rawUp429);
    unattributedRateLimited = Math.max(0, remaining429 - upstreamRateLimited);
  }

  // 2. Egress restriction attribution (J-R4):
  //    Daily historical records use point-in-time recorded `egressRestricted` /
  //    `egressProxiedBlocked` counters and NEVER rewrite past days from current
  //    `tiktokProxyConfigured`. Vimeo is unconditionally datacenter-blocked.
  let egressRestricted = 0;
  let unattributedTikTokBlocked = 0;
  if (totalUpstreamBlocked > 0) {
    const recordedEgress = Math.min(
      totalUpstreamBlocked,
      safeNonNeg(options?.egressRestricted),
    );
    const recordedProxied = Math.min(
      Math.max(0, totalUpstreamBlocked - recordedEgress),
      safeNonNeg(options?.egressProxiedBlocked),
    );
    const remainingBlocked = Math.max(
      0,
      totalUpstreamBlocked - recordedEgress - recordedProxied,
    );

    if (isVimeoPlatformKey(normalizedPlatform)) {
      // Vimeo has never had a dedicated egress proxy, so all Vimeo UPSTREAM_BLOCKED
      // (both point-in-time recorded and legacy snapshots) is invariant egress boundary.
      egressRestricted = totalUpstreamBlocked;
    } else if (normalizedPlatform === "tiktok") {
      if (options?.allowCurrentProxyInference && remainingBlocked > 0) {
        // Single-process `since_start` window where proxy_configured is fixed since boot.
        egressRestricted =
          recordedEgress +
          (options.tiktokProxyConfigured ? 0 : remainingBlocked);
      } else {
        // Historical daily bucket: only exclude point-in-time recorded counts;
        // disclose legacy unattributed TikTok blocks without retroactive rewriting.
        egressRestricted = recordedEgress;
        unattributedTikTokBlocked = remainingBlocked;
      }
    } else {
      egressRestricted = recordedEgress;
    }
  }

  // 3. Authoritative SLA exclusions (strictly capped against safeFailed; NEVER excludes unauthenticated UA probes).
  let remainingFailed = safeFailed;
  const cappedAdmission429 = Math.min(admissionRateLimited, remainingFailed);
  remainingFailed -= cappedAdmission429;
  const cappedClient4xx = Math.min(client4xx, remainingFailed);
  remainingFailed -= cappedClient4xx;
  const cappedContentUnavailable = Math.min(contentUnavailable, remainingFailed);
  remainingFailed -= cappedContentUnavailable;
  const cappedEgressRestricted = Math.min(egressRestricted, remainingFailed);

  const nonUpstream = cappedAdmission429 + cappedClient4xx;
  const excludedCount =
    nonUpstream + cappedContentUnavailable + cappedEgressRestricted;
  const effectiveTotal = Math.max(0, safeTotal - excludedCount);
  const effectiveOk = Math.min(safeOk, effectiveTotal);
  const effectiveSuccessRate = safeRatePct(effectiveOk, effectiveTotal);

  // 4. Separate unauthenticated UA-heuristic probe accounting (J-R2 + J-R3):
  //    Never alters effectiveOk/effectiveTotal; requires complete split before reporting organic rate.
  let synCodeSum = 0;
  let synCodeOk = 0;
  for (const [rawCode, rawCount] of toEntries(options?.syntheticByCode)) {
    const count = safeNonNeg(rawCount);
    if (count <= 0) continue;
    synCodeSum += count;
    if (String(rawCode || "").trim().toUpperCase() === "OK") {
      synCodeOk += count;
    }
  }
  const hasExplicitSynTotal = typeof options?.syntheticTotal === "number";
  const hasExplicitSynOk = typeof options?.syntheticOk === "number";
  const hasExplicitSynFailed = typeof options?.syntheticFailed === "number";
  const rawSynTotal = hasExplicitSynTotal
    ? safeNonNeg(options?.syntheticTotal)
    : synCodeSum;
  const synTotal = Math.min(safeTotal, rawSynTotal);

  let syntheticStatus: SyntheticBreakdownStatus = "none";
  let syntheticBreakdownComplete = true;
  let organicHeuristicOk: number | null = safeOk;
  let organicHeuristicFailed: number | null = safeFailed;
  const organicHeuristicTotal = Math.max(0, safeTotal - synTotal);

  if (synTotal > 0) {
    const splitFromCounts =
      hasExplicitSynOk &&
      hasExplicitSynFailed &&
      safeNonNeg(options?.syntheticOk) + safeNonNeg(options?.syntheticFailed) ===
        rawSynTotal;
    const splitFromCodes = synCodeSum === rawSynTotal && synCodeSum > 0;
    if (splitFromCounts || splitFromCodes) {
      const synOk = Math.min(
        safeOk,
        synTotal,
        splitFromCounts ? safeNonNeg(options?.syntheticOk) : synCodeOk,
      );
      const synFailed = Math.max(0, synTotal - synOk);
      syntheticStatus = "complete";
      syntheticBreakdownComplete = true;
      organicHeuristicOk = Math.max(0, safeOk - synOk);
      organicHeuristicFailed = Math.max(0, safeFailed - synFailed);
    } else {
      // Legacy / incomplete synthetic attribution: refuse to guess syntheticOk=0 (prevents 100% inflation).
      syntheticStatus = "incomplete_legacy";
      syntheticBreakdownComplete = false;
      organicHeuristicOk = null;
      organicHeuristicFailed = null;
    }
  }

  const organicHeuristicRate =
    syntheticBreakdownComplete && organicHeuristicOk !== null
      ? safeRatePct(organicHeuristicOk, organicHeuristicTotal)
      : null;

  return {
    excludedCount,
    effectiveOk,
    effectiveTotal,
    effectiveSuccessRate,
    exclusionBreakdown: {
      admissionRateLimited: cappedAdmission429,
      client4xx: cappedClient4xx,
      nonUpstream,
      contentUnavailable: cappedContentUnavailable,
      egressRestricted: cappedEgressRestricted,
      syntheticProbe: synTotal,
      upstreamRateLimited,
      unattributedRateLimited,
      unattributedTikTokBlocked,
    },
    syntheticBreakdownComplete,
    syntheticStatus,
    organicHeuristicTotal,
    organicHeuristicOk,
    organicHeuristicFailed,
    organicHeuristicRate,
  };
}

/**
 * Computes day-level authoritative SLA effective success rate and separate
 * unauthenticated UA-heuristic organic stratification:
 * - Authoritative SLA NEVER excludes unauthenticated UA probes (J-R2).
 * - Only server-attributed local `admission_rate_limited` is excluded; upstream 429
 *   and legacy unattributed 429 remain failures (J-R1).
 * - Uses point-in-time persisted `egress_restricted` counters so changing today's
 *   TikTok proxy configuration NEVER rewrites historical days (J-R4).
 * - Legacy snapshots with `synthetic_probe_total > 0` lacking ok/failed splits mark
 *   heuristic organic rates as incomplete (`null`) rather than inflating to 100% (J-R3).
 */
export function computeDailyBucketSla(
  bucket: DailyStatsBucket | null | undefined,
  _deprecatedCurrentTikTokProxyConfigured = false,
): DailyBucketSlaSummary {
  void _deprecatedCurrentTikTokProxyConfigured;
  const total = safeNonNeg(bucket?.total);
  const ok = Math.min(total, safeNonNeg(bucket?.ok));
  const failed =
    typeof bucket?.failed === "number" && Number.isFinite(bucket.failed)
      ? Math.max(0, Math.floor(bucket.failed))
      : Math.max(0, total - ok);
  const successRate = safeRatePct(ok, total);

  const rawSynTotal = safeNonNeg(bucket?.synthetic_probe_total);
  const rawSynOk = safeNonNeg(bucket?.synthetic_probe_ok);
  const rawSynFailed = safeNonNeg(bucket?.synthetic_probe_failed);
  const syntheticProbeTotal = Math.min(total, rawSynTotal);

  let syntheticStatus: SyntheticBreakdownStatus = "none";
  let syntheticBreakdownComplete = true;
  let syntheticProbeOk: number | null = 0;
  let syntheticProbeFailed: number | null = 0;
  const organicTotal = Math.max(0, total - syntheticProbeTotal);
  let organicOk: number | null = ok;
  let organicFailed: number | null = failed;

  if (syntheticProbeTotal > 0) {
    // Complete new snapshots always preserve invariant synthetic_probe_ok + synthetic_probe_failed == synthetic_probe_total.
    if (
      rawSynOk + rawSynFailed === rawSynTotal &&
      rawSynOk <= ok &&
      rawSynFailed <= failed
    ) {
      syntheticStatus = "complete";
      syntheticBreakdownComplete = true;
      syntheticProbeOk = Math.min(ok, syntheticProbeTotal, rawSynOk);
      syntheticProbeFailed = Math.max(0, syntheticProbeTotal - syntheticProbeOk);
      organicOk = Math.max(0, ok - syntheticProbeOk);
      organicFailed = Math.max(0, failed - syntheticProbeFailed);
    } else {
      // Legacy schema_version=1 snapshot missing ok/failed breakdown (J-R3):
      // explicitly report incomplete/unknown rather than silently treating all probes as failed.
      syntheticStatus = "incomplete_legacy";
      syntheticBreakdownComplete = false;
      syntheticProbeOk = null;
      syntheticProbeFailed = null;
      organicOk = null;
      organicFailed = null;
    }
  }

  const organicHeuristicRate =
    syntheticBreakdownComplete && organicOk !== null
      ? safeRatePct(organicOk, organicTotal)
      : null;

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
      syntheticBreakdownComplete,
      syntheticStatus,
      organicTotal,
      organicOk,
      organicFailed,
      organicHeuristicRate,
      excludedCount: 0,
      effectiveOk: ok,
      effectiveTotal: total,
      effectiveSuccessRate: successRate,
      exclusionBreakdown: {
        admissionRateLimited: 0,
        client4xx: 0,
        nonUpstream: 0,
        contentUnavailable: 0,
        egressRestricted: 0,
        syntheticProbe: syntheticProbeTotal,
        upstreamRateLimited: 0,
        unattributedRateLimited: 0,
        unattributedTikTokBlocked: 0,
      },
    };
  }

  let admissionRateLimited = 0;
  let client4xx = 0;
  let contentUnavailable = 0;
  let egressRestricted = 0;
  let upstreamRateLimited = 0;
  let unattributedRateLimited = 0;
  let unattributedTikTokBlocked = 0;

  for (const [platform, pStats] of platformEntries) {
    if (!pStats || typeof pStats !== "object") continue;
    const eff = computeEffectiveSuccessRate(
      pStats.ok ?? 0,
      pStats.total ?? 0,
      pStats.by_code,
      {
        platform,
        allowCurrentProxyInference: false,
        admissionRateLimited: pStats.admission_rate_limited,
        upstreamRateLimited: pStats.upstream_rate_limited,
        egressRestricted: pStats.egress_restricted,
        egressProxiedBlocked: pStats.egress_proxied_blocked,
        syntheticTotal: pStats.synthetic_total,
        syntheticOk: pStats.synthetic_ok,
        syntheticFailed: pStats.synthetic_failed,
        syntheticByCode: pStats.synthetic_by_code,
      },
    );
    admissionRateLimited += eff.exclusionBreakdown.admissionRateLimited;
    client4xx += eff.exclusionBreakdown.client4xx;
    contentUnavailable += eff.exclusionBreakdown.contentUnavailable;
    egressRestricted += eff.exclusionBreakdown.egressRestricted;
    upstreamRateLimited += eff.exclusionBreakdown.upstreamRateLimited;
    unattributedRateLimited += eff.exclusionBreakdown.unattributedRateLimited;
    unattributedTikTokBlocked += eff.exclusionBreakdown.unattributedTikTokBlocked;
  }

  let remainingFailed = failed;
  const cappedAdmission429 = Math.min(admissionRateLimited, remainingFailed);
  remainingFailed -= cappedAdmission429;
  const cappedClient4xx = Math.min(client4xx, remainingFailed);
  remainingFailed -= cappedClient4xx;
  const cappedContentUnavailable = Math.min(contentUnavailable, remainingFailed);
  remainingFailed -= cappedContentUnavailable;
  const cappedEgressRestricted = Math.min(egressRestricted, remainingFailed);

  const nonUpstream = cappedAdmission429 + cappedClient4xx;
  const excludedCount =
    nonUpstream + cappedContentUnavailable + cappedEgressRestricted;
  const effectiveTotal = Math.max(0, total - excludedCount);
  const effectiveOk = Math.min(ok, effectiveTotal);
  const effectiveSuccessRate = safeRatePct(effectiveOk, effectiveTotal);

  return {
    total,
    ok,
    failed,
    successRate,
    syntheticProbeTotal,
    syntheticProbeOk,
    syntheticProbeFailed,
    syntheticBreakdownComplete,
    syntheticStatus,
    organicTotal,
    organicOk,
    organicFailed,
    organicHeuristicRate,
    excludedCount,
    effectiveOk,
    effectiveTotal,
    effectiveSuccessRate,
    exclusionBreakdown: {
      admissionRateLimited: cappedAdmission429,
      client4xx: cappedClient4xx,
      nonUpstream,
      contentUnavailable: cappedContentUnavailable,
      egressRestricted: cappedEgressRestricted,
      syntheticProbe: syntheticProbeTotal,
      upstreamRateLimited,
      unattributedRateLimited,
      unattributedTikTokBlocked,
    },
  };
}
