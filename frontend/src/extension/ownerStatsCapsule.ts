/**
 * Tolerant, self-contained Owner Status Capsule parser & today SLA summarizer.
 *
 * Intentionally decoupled from `frontend/src/monitor/*` so routine `/monitor`
 * dashboard schema/metric evolutions never trigger Chrome MV3 extension bundle
 * churn or 502 schema rejections on unrelated fields.
 *
 * Trust & graceful degradation guarantees:
 * 1. Rejects non-object / malformed payloads (e.g. `{ broken: true }`, missing
 *    or corrupted `daily` entries) so bogus 200 responses still return STATS_FAILED.
 * 2. Ignores unknown or evolving subtrees (`circuit_breakers`, `youtube_helper`,
 *    `ytdlp_pools`, `ejs_pool`, `tiktok`, `api_keys`, `hourly`, `runtime_policy`,
 *    etc.) so unrelated monitor changes never break the Owner capsule.
 * 3. Computes authoritative effective success rate using the same point-in-time
 *    exclusion accounting as `/monitor` when `daily[last].by_platform` is usable,
 *    and degrades honestly to raw success rate (`rateBasis: "raw"`) when platform
 *    breakdowns are absent or reshaped — never fabricating 100% and never hiding
 *    the "Open Parse Monitor dashboard" button on valid owner 200 OK responses.
 */

export interface OwnerCapsuleDailyPlatformEntry {
  total: number;
  ok: number;
  failed: number;
  by_code?: Record<string, number>;
  admission_rate_limited?: number;
  upstream_rate_limited?: number;
  egress_restricted?: number;
  egress_proxied_blocked?: number;
  content_boundary_blocked?: number;
  security_rejected_blocked?: number;
  negative_cache_blocked?: number;
  negative_cache_unavailable?: number;
  platform_disabled?: number;
  content_boundary_unavailable?: number;
}

export interface OwnerCapsuleDailyBucket {
  date: string;
  total: number;
  ok: number;
  failed: number;
  by_platform?: Record<string, OwnerCapsuleDailyPlatformEntry>;
  /** True when `by_platform` was missing, non-object, or contained unparseable entries. */
  by_platform_degraded?: boolean;
}

export interface OwnerCapsuleShanghaiSummary {
  enabled?: boolean;
  mode: string;
  waiting_workers: number;
}

export interface OwnerCapsuleRuntimeSummary {
  version?: string;
}

export interface OwnerCapsuleStats {
  started_at?: string;
  generated_at?: string;
  uptime_seconds?: number;
  daily: OwnerCapsuleDailyBucket[];
  shanghai?: OwnerCapsuleShanghaiSummary;
  runtime?: OwnerCapsuleRuntimeSummary;
}

export interface OwnerStatsResult {
  stats: OwnerCapsuleStats;
  apiOrigin: string;
  fetchedAt: number;
}

export type OwnerCapsuleRateBasis = "effective" | "raw" | "empty";

export interface OwnerTodayCapsuleSummary {
  date: string;
  total: number;
  ok: number;
  failed: number;
  successRate: number | null;
  excludedCount: number;
  effectiveOk: number;
  effectiveTotal: number;
  effectiveSuccessRate: number | null;
  rateBasis: OwnerCapsuleRateBasis;
}

const EXCLUDED_NON_UPSTREAM_CODES: ReadonlySet<string> = new Set([
  "INVALID_INPUT",
  "UNSUPPORTED_PLATFORM",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "METHOD_NOT_ALLOWED",
  "SCHEMA_VERSION_MISMATCH",
]);

const EXCLUDED_SERVICE_UNCONFIGURED_CODES: ReadonlySet<string> = new Set([
  "SERVICE_NOT_CONFIGURED",
]);

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

function isNonNegFiniteNum(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
}

function safeNonNegInt(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : 0;
}

function optionalNonNegInt(raw: unknown): number | undefined {
  return isNonNegFiniteNum(raw) ? Math.floor(raw) : undefined;
}

function safeRatePct(ok: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  const pct = (Math.max(0, ok) / total) * 100;
  return Math.max(0, Math.min(100, pct));
}

function isVimeoPlatformKey(platform: string): boolean {
  const key = platform.trim().toLowerCase();
  return key === "vimeo" || key.startsWith("vimeo_");
}

function parseCodeCounts(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, number> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw)) {
    if (isNonNegFiniteNum(v)) {
      out[k] = Math.floor(v);
      hasAny = true;
    }
  }
  return hasAny ? out : {};
}

function parseDailyPlatformEntry(
  raw: unknown,
): OwnerCapsuleDailyPlatformEntry | null {
  if (!isRecord(raw)) return null;
  if (!isNonNegFiniteNum(raw.total) || !isNonNegFiniteNum(raw.ok)) {
    return null;
  }
  const total = Math.floor(raw.total);
  const ok = Math.min(total, Math.floor(raw.ok));
  const failed = isNonNegFiniteNum(raw.failed)
    ? Math.floor(raw.failed)
    : Math.max(0, total - ok);

  const byCode = parseCodeCounts(raw.by_code);
  const adm429 = optionalNonNegInt(raw.admission_rate_limited);
  const up429 = optionalNonNegInt(raw.upstream_rate_limited);
  const egress = optionalNonNegInt(raw.egress_restricted);
  const egressProxied = optionalNonNegInt(raw.egress_proxied_blocked);
  const contentBoundary = optionalNonNegInt(raw.content_boundary_blocked);
  const secRejected = optionalNonNegInt(raw.security_rejected_blocked);
  const negBlocked = optionalNonNegInt(raw.negative_cache_blocked);
  const negUnavail = optionalNonNegInt(raw.negative_cache_unavailable);
  const platDisabled = optionalNonNegInt(raw.platform_disabled);
  const contentUnavail = optionalNonNegInt(raw.content_boundary_unavailable);

  return {
    total,
    ok,
    failed,
    ...(byCode !== undefined ? { by_code: byCode } : {}),
    ...(adm429 !== undefined ? { admission_rate_limited: adm429 } : {}),
    ...(up429 !== undefined ? { upstream_rate_limited: up429 } : {}),
    ...(egress !== undefined ? { egress_restricted: egress } : {}),
    ...(egressProxied !== undefined
      ? { egress_proxied_blocked: egressProxied }
      : {}),
    ...(contentBoundary !== undefined
      ? { content_boundary_blocked: contentBoundary }
      : {}),
    ...(secRejected !== undefined
      ? { security_rejected_blocked: secRejected }
      : {}),
    ...(negBlocked !== undefined ? { negative_cache_blocked: negBlocked } : {}),
    ...(negUnavail !== undefined
      ? { negative_cache_unavailable: negUnavail }
      : {}),
    ...(platDisabled !== undefined ? { platform_disabled: platDisabled } : {}),
    ...(contentUnavail !== undefined
      ? { content_boundary_unavailable: contentUnavail }
      : {}),
  };
}

function parseDailyBucket(raw: unknown): OwnerCapsuleDailyBucket | null {
  if (!isRecord(raw)) return null;
  if (
    !isNonNegFiniteNum(raw.total) ||
    !isNonNegFiniteNum(raw.ok) ||
    (raw.failed !== undefined && !isNonNegFiniteNum(raw.failed))
  ) {
    return null;
  }
  const total = Math.floor(raw.total);
  const ok = Math.min(total, Math.floor(raw.ok));
  const failed = isNonNegFiniteNum(raw.failed)
    ? Math.floor(raw.failed)
    : Math.max(0, total - ok);
  const date = typeof raw.date === "string" ? raw.date.trim() : "";

  let byPlatform: Record<string, OwnerCapsuleDailyPlatformEntry> | undefined;
  let byPlatformDegraded = false;
  if (isRecord(raw.by_platform)) {
    const parsedMap: Record<string, OwnerCapsuleDailyPlatformEntry> = {};
    for (const [platKey, platVal] of Object.entries(raw.by_platform)) {
      const parsedEntry = parseDailyPlatformEntry(platVal);
      if (parsedEntry) {
        parsedMap[platKey] = parsedEntry;
      } else {
        byPlatformDegraded = true;
      }
    }
    byPlatform = parsedMap;
  } else {
    byPlatformDegraded = true;
  }

  return {
    date,
    total,
    ok,
    failed,
    ...(byPlatform !== undefined ? { by_platform: byPlatform } : {}),
    ...(byPlatformDegraded ? { by_platform_degraded: true } : {}),
  };
}

/**
 * Tolerantly validates and projects an `/api/stats` `data` object into the
 * minimal `OwnerCapsuleStats` contract required by the SidePanel Owner capsule.
 *
 * Returns `null` for non-object or malformed payloads so callers can fail cleanly.
 */
export function parseOwnerCapsuleStats(raw: unknown): OwnerCapsuleStats | null {
  if (!isRecord(raw)) return null;
  if (!Array.isArray(raw.daily)) return null;

  const daily: OwnerCapsuleDailyBucket[] = [];
  for (const item of raw.daily) {
    const bucket = parseDailyBucket(item);
    if (!bucket) return null;
    daily.push(bucket);
  }

  // When `daily` is empty (fresh boot), require at least one standard stats
  // anchor so arbitrary `{ daily: [] }` payloads are not blindly accepted.
  if (daily.length === 0) {
    const hasAnchor =
      typeof raw.started_at === "string" ||
      typeof raw.generated_at === "string" ||
      isNonNegFiniteNum(raw.uptime_seconds) ||
      isRecord(raw.requests) ||
      isRecord(raw.runtime) ||
      isRecord(raw.shanghai);
    if (!hasAnchor) return null;
  }

  let shanghai: OwnerCapsuleShanghaiSummary | undefined;
  if (isRecord(raw.shanghai)) {
    const mode =
      typeof raw.shanghai.mode === "string" && raw.shanghai.mode.trim()
        ? raw.shanghai.mode.trim()
        : raw.shanghai.enabled === false
          ? "off"
          : "unknown";
    const waitingWorkers = safeNonNegInt(raw.shanghai.waiting_workers);
    shanghai = {
      ...(typeof raw.shanghai.enabled === "boolean"
        ? { enabled: raw.shanghai.enabled }
        : {}),
      mode,
      waiting_workers: waitingWorkers,
    };
  }

  let runtime: OwnerCapsuleRuntimeSummary | undefined;
  if (isRecord(raw.runtime) && typeof raw.runtime.version === "string") {
    runtime = { version: raw.runtime.version };
  }

  return {
    ...(typeof raw.started_at === "string"
      ? { started_at: raw.started_at }
      : {}),
    ...(typeof raw.generated_at === "string"
      ? { generated_at: raw.generated_at }
      : {}),
    ...(isNonNegFiniteNum(raw.uptime_seconds)
      ? { uptime_seconds: raw.uptime_seconds }
      : {}),
    daily,
    ...(shanghai ? { shanghai } : {}),
    ...(runtime ? { runtime } : {}),
  };
}

function computePlatformExclusions(
  platform: string,
  entry: OwnerCapsuleDailyPlatformEntry,
): {
  admissionRateLimited: number;
  client4xx: number;
  contentUnavailable: number;
  noMedia: number;
  contentBoundaryBlocked: number;
  serviceUnconfigured: number;
  platformDisabled: number;
  securityRejected: number;
  negativeCacheBlocked: number;
  egressRestricted: number;
} {
  const safeTotal = safeNonNegInt(entry.total);
  const safeOk = Math.min(safeTotal, safeNonNegInt(entry.ok));
  const safeFailed = Math.max(0, safeTotal - safeOk);

  let client4xx = 0;
  let contentUnavailable = 0;
  let noMedia = 0;
  let serviceUnconfigured = 0;
  let totalRateLimited = 0;
  let totalUpstreamBlocked = 0;
  let totalUpstreamUnavailable = 0;

  if (entry.by_code) {
    for (const [rawCode, rawCount] of Object.entries(entry.by_code)) {
      const count = safeNonNegInt(rawCount);
      if (count <= 0) continue;
      const code = String(rawCode || "").trim().toUpperCase();
      if (code === "OK") continue;
      if (EXCLUDED_NON_UPSTREAM_CODES.has(code)) {
        client4xx += count;
      } else if (code === "CONTENT_UNAVAILABLE") {
        contentUnavailable += count;
      } else if (code === "NO_MEDIA") {
        noMedia += count;
      } else if (EXCLUDED_SERVICE_UNCONFIGURED_CODES.has(code)) {
        serviceUnconfigured += count;
      } else if (code === "RATE_LIMITED") {
        totalRateLimited += count;
      } else if (code === "UPSTREAM_BLOCKED") {
        totalUpstreamBlocked += count;
      } else if (code === "UPSTREAM_UNAVAILABLE") {
        totalUpstreamUnavailable += count;
      }
    }
  }

  const admissionRateLimited = Math.min(
    totalRateLimited,
    safeNonNegInt(entry.admission_rate_limited),
  );

  let egressRestricted = 0;
  let contentBoundaryBlocked = 0;
  let securityRejected = 0;
  let negativeCacheBlocked = 0;
  if (totalUpstreamBlocked > 0) {
    let remBlocked = totalUpstreamBlocked;
    const takeBlocked = (raw: unknown): number => {
      const n = Math.min(remBlocked, safeNonNegInt(raw));
      remBlocked -= n;
      return n;
    };
    const recordedEgress = takeBlocked(entry.egress_restricted);
    void takeBlocked(entry.egress_proxied_blocked);
    contentBoundaryBlocked = takeBlocked(entry.content_boundary_blocked);
    securityRejected = takeBlocked(entry.security_rejected_blocked);
    negativeCacheBlocked = takeBlocked(entry.negative_cache_blocked);
    const remainingBlocked = remBlocked;

    egressRestricted = isVimeoPlatformKey(platform)
      ? recordedEgress + remainingBlocked
      : recordedEgress;
  }

  let platformDisabled = 0;
  let contentBoundaryUnavailable = 0;
  if (totalUpstreamUnavailable > 0) {
    platformDisabled = Math.min(
      totalUpstreamUnavailable,
      safeNonNegInt(entry.platform_disabled),
    );
    contentBoundaryUnavailable = Math.min(
      Math.max(0, totalUpstreamUnavailable - platformDisabled),
      safeNonNegInt(entry.content_boundary_unavailable),
    );
  }
  const totalContentBoundaryBlocked =
    contentBoundaryBlocked + contentBoundaryUnavailable;

  const negativeCacheUnavailable = Math.min(
    contentUnavailable,
    safeNonNegInt(entry.negative_cache_unavailable),
  );
  const coldContentUnavailable = Math.max(
    0,
    contentUnavailable - negativeCacheUnavailable,
  );
  const totalNegativeCacheReplay =
    negativeCacheBlocked + negativeCacheUnavailable;

  let remainingFailed = safeFailed;
  const capFail = (n: number): number => {
    const out = Math.min(n, remainingFailed);
    remainingFailed -= out;
    return out;
  };

  return {
    admissionRateLimited: capFail(admissionRateLimited),
    client4xx: capFail(client4xx),
    contentUnavailable: capFail(coldContentUnavailable),
    noMedia: capFail(noMedia),
    contentBoundaryBlocked: capFail(totalContentBoundaryBlocked),
    serviceUnconfigured: capFail(serviceUnconfigured),
    platformDisabled: capFail(platformDisabled),
    securityRejected: capFail(securityRejected),
    negativeCacheBlocked: capFail(totalNegativeCacheReplay),
    egressRestricted: capFail(egressRestricted),
  };
}

/**
 * Computes the today headline summary for the SidePanel Owner capsule.
 * Mirrors `computeDailyBucketSla` from `/monitor` when `by_platform` is present,
 * and falls back cleanly to raw success rate (`rateBasis: "raw"`) otherwise.
 */
export function computeOwnerTodayCapsuleSummary(
  stats: OwnerCapsuleStats,
): OwnerTodayCapsuleSummary {
  const daily = Array.isArray(stats.daily) ? stats.daily : [];
  const today = daily.length > 0 ? daily[daily.length - 1] : undefined;

  const total = safeNonNegInt(today?.total);
  const ok = Math.min(total, safeNonNegInt(today?.ok));
  const failed =
    typeof today?.failed === "number" && Number.isFinite(today.failed)
      ? Math.max(0, Math.floor(today.failed))
      : Math.max(0, total - ok);
  const successRate = safeRatePct(ok, total);

  if (total <= 0) {
    return {
      date: today?.date ?? "",
      total: 0,
      ok: 0,
      failed: 0,
      successRate: null,
      excludedCount: 0,
      effectiveOk: 0,
      effectiveTotal: 0,
      effectiveSuccessRate: null,
      rateBasis: "empty",
    };
  }

  const hasUsablePlatformBreakdown =
    !today?.by_platform_degraded &&
    today?.by_platform !== undefined &&
    typeof today.by_platform === "object";
  const platformEntries = hasUsablePlatformBreakdown
    ? Object.entries(today.by_platform as Record<string, OwnerCapsuleDailyPlatformEntry>)
    : [];

  if (!hasUsablePlatformBreakdown) {
    return {
      date: today?.date ?? "",
      total,
      ok,
      failed,
      successRate,
      excludedCount: 0,
      effectiveOk: ok,
      effectiveTotal: total,
      effectiveSuccessRate: successRate,
      rateBasis: "raw",
    };
  }

  if (platformEntries.length === 0) {
    return {
      date: today?.date ?? "",
      total,
      ok,
      failed,
      successRate,
      excludedCount: 0,
      effectiveOk: ok,
      effectiveTotal: total,
      effectiveSuccessRate: successRate,
      rateBasis: "effective",
    };
  }

  let admissionRateLimited = 0;
  let client4xx = 0;
  let contentUnavailable = 0;
  let noMedia = 0;
  let contentBoundaryBlocked = 0;
  let serviceUnconfigured = 0;
  let platformDisabled = 0;
  let securityRejected = 0;
  let negativeCacheBlocked = 0;
  let egressRestricted = 0;

  for (const [platform, pStats] of platformEntries) {
    if (!pStats || typeof pStats !== "object") continue;
    const ex = computePlatformExclusions(platform, pStats);
    admissionRateLimited += ex.admissionRateLimited;
    client4xx += ex.client4xx;
    contentUnavailable += ex.contentUnavailable;
    noMedia += ex.noMedia;
    contentBoundaryBlocked += ex.contentBoundaryBlocked;
    serviceUnconfigured += ex.serviceUnconfigured;
    platformDisabled += ex.platformDisabled;
    securityRejected += ex.securityRejected;
    negativeCacheBlocked += ex.negativeCacheBlocked;
    egressRestricted += ex.egressRestricted;
  }

  let remainingFailed = failed;
  const capFail = (n: number): number => {
    const out = Math.min(n, remainingFailed);
    remainingFailed -= out;
    return out;
  };
  const excludedCount =
    capFail(admissionRateLimited) +
    capFail(client4xx) +
    capFail(contentUnavailable) +
    capFail(noMedia) +
    capFail(contentBoundaryBlocked) +
    capFail(serviceUnconfigured) +
    capFail(platformDisabled) +
    capFail(securityRejected) +
    capFail(negativeCacheBlocked) +
    capFail(egressRestricted);

  const effectiveTotal = Math.max(0, total - excludedCount);
  const effectiveOk = Math.min(ok, effectiveTotal);
  const effectiveSuccessRate = safeRatePct(effectiveOk, effectiveTotal);

  return {
    date: today?.date ?? "",
    total,
    ok,
    failed,
    successRate,
    excludedCount,
    effectiveOk,
    effectiveTotal,
    effectiveSuccessRate,
    rateBasis: "effective",
  };
}
