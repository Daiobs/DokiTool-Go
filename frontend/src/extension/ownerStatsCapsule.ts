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

export const OWNER_CAPSULE_EXCLUDED_NON_UPSTREAM_CODES: ReadonlySet<string> =
  new Set([
    "INVALID_INPUT",
    "UNSUPPORTED_PLATFORM",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "METHOD_NOT_ALLOWED",
    "SCHEMA_VERSION_MISMATCH",
  ]);

export const OWNER_CAPSULE_EXCLUDED_CONTENT_BOUNDARY_CODES: ReadonlySet<string> =
  new Set(["CONTENT_UNAVAILABLE", "NO_MEDIA"]);

export const OWNER_CAPSULE_EXCLUDED_SERVICE_UNCONFIGURED_CODES: ReadonlySet<string> =
  new Set(["SERVICE_NOT_CONFIGURED"]);

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

function isNonNegFiniteNum(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
}

function isNonNegSafeInt(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0;
}

function safeNonNegInt(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : 0;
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

function parseStrictCodeCounts(
  raw: unknown,
  expectedFailed: number,
): Record<string, number> | null {
  if (raw === undefined) {
    return expectedFailed === 0 ? {} : null;
  }
  if (!isRecord(raw)) return null;
  const out: Record<string, number> = {};
  let nonOkSum = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (!isNonNegSafeInt(v)) return null;
    out[k] = v;
    if (String(k || "").trim().toUpperCase() !== "OK") {
      nonOkSum += v;
    }
  }
  if (expectedFailed > 0 && nonOkSum !== expectedFailed) {
    return null;
  }
  return out;
}

function parseStrictOptionalFailureSubCounter(
  raw: unknown,
  failed: number,
): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isNonNegSafeInt(raw) || raw > failed) return { ok: false };
  return { ok: true, value: raw };
}

function parseDailyPlatformEntry(
  raw: unknown,
): OwnerCapsuleDailyPlatformEntry | null {
  if (!isRecord(raw)) return null;
  if (!isNonNegSafeInt(raw.total) || !isNonNegSafeInt(raw.ok)) {
    return null;
  }
  if (raw.failed !== undefined && !isNonNegSafeInt(raw.failed)) {
    return null;
  }
  const total = raw.total;
  const ok = raw.ok;
  if (ok > total) return null;
  const failed = raw.failed !== undefined ? raw.failed : total - ok;
  if (failed > total || ok + failed !== total) {
    return null;
  }

  const byCode = parseStrictCodeCounts(raw.by_code, failed);
  if (byCode === null) return null;

  const adm429 = parseStrictOptionalFailureSubCounter(
    raw.admission_rate_limited,
    failed,
  );
  const up429 = parseStrictOptionalFailureSubCounter(
    raw.upstream_rate_limited,
    failed,
  );
  const egress = parseStrictOptionalFailureSubCounter(
    raw.egress_restricted,
    failed,
  );
  const egressProxied = parseStrictOptionalFailureSubCounter(
    raw.egress_proxied_blocked,
    failed,
  );
  const contentBoundary = parseStrictOptionalFailureSubCounter(
    raw.content_boundary_blocked,
    failed,
  );
  const secRejected = parseStrictOptionalFailureSubCounter(
    raw.security_rejected_blocked,
    failed,
  );
  const negBlocked = parseStrictOptionalFailureSubCounter(
    raw.negative_cache_blocked,
    failed,
  );
  const negUnavail = parseStrictOptionalFailureSubCounter(
    raw.negative_cache_unavailable,
    failed,
  );
  const platDisabled = parseStrictOptionalFailureSubCounter(
    raw.platform_disabled,
    failed,
  );
  const contentUnavail = parseStrictOptionalFailureSubCounter(
    raw.content_boundary_unavailable,
    failed,
  );
  if (
    !adm429.ok ||
    !up429.ok ||
    !egress.ok ||
    !egressProxied.ok ||
    !contentBoundary.ok ||
    !secRejected.ok ||
    !negBlocked.ok ||
    !negUnavail.ok ||
    !platDisabled.ok ||
    !contentUnavail.ok
  ) {
    return null;
  }

  return {
    total,
    ok,
    failed,
    by_code: byCode,
    ...(adm429.value !== undefined
      ? { admission_rate_limited: adm429.value }
      : {}),
    ...(up429.value !== undefined ? { upstream_rate_limited: up429.value } : {}),
    ...(egress.value !== undefined ? { egress_restricted: egress.value } : {}),
    ...(egressProxied.value !== undefined
      ? { egress_proxied_blocked: egressProxied.value }
      : {}),
    ...(contentBoundary.value !== undefined
      ? { content_boundary_blocked: contentBoundary.value }
      : {}),
    ...(secRejected.value !== undefined
      ? { security_rejected_blocked: secRejected.value }
      : {}),
    ...(negBlocked.value !== undefined
      ? { negative_cache_blocked: negBlocked.value }
      : {}),
    ...(negUnavail.value !== undefined
      ? { negative_cache_unavailable: negUnavail.value }
      : {}),
    ...(platDisabled.value !== undefined
      ? { platform_disabled: platDisabled.value }
      : {}),
    ...(contentUnavail.value !== undefined
      ? { content_boundary_unavailable: contentUnavail.value }
      : {}),
  };
}

function parseDailyBucket(raw: unknown): OwnerCapsuleDailyBucket | null {
  if (!isRecord(raw)) return null;
  if (
    !isNonNegSafeInt(raw.total) ||
    !isNonNegSafeInt(raw.ok) ||
    (raw.failed !== undefined && !isNonNegSafeInt(raw.failed))
  ) {
    return null;
  }
  const total = raw.total;
  const ok = raw.ok;
  if (ok > total) return null;
  const failed = raw.failed !== undefined ? raw.failed : total - ok;
  if (failed > total || ok + failed !== total) {
    return null;
  }
  const date = typeof raw.date === "string" ? raw.date.trim() : "";

  let byPlatform: Record<string, OwnerCapsuleDailyPlatformEntry> | undefined;
  let byPlatformDegraded = false;
  if (isRecord(raw.by_platform)) {
    const parsedMap: Record<string, OwnerCapsuleDailyPlatformEntry> = {};
    let sumTotal = 0;
    let sumOk = 0;
    let sumFailed = 0;
    let entryCount = 0;
    for (const [platKey, platVal] of Object.entries(raw.by_platform)) {
      const parsedEntry = parseDailyPlatformEntry(platVal);
      if (parsedEntry) {
        parsedMap[platKey] = parsedEntry;
        sumTotal += parsedEntry.total;
        sumOk += parsedEntry.ok;
        sumFailed += parsedEntry.failed;
        entryCount += 1;
      } else {
        byPlatformDegraded = true;
      }
    }
    if (
      total > 0 &&
      (entryCount === 0 ||
        sumTotal !== total ||
        sumOk !== ok ||
        sumFailed !== failed)
    ) {
      byPlatformDegraded = true;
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
      if (OWNER_CAPSULE_EXCLUDED_NON_UPSTREAM_CODES.has(code)) {
        client4xx += count;
      } else if (
        OWNER_CAPSULE_EXCLUDED_CONTENT_BOUNDARY_CODES.has(code) &&
        code === "CONTENT_UNAVAILABLE"
      ) {
        contentUnavailable += count;
      } else if (
        OWNER_CAPSULE_EXCLUDED_CONTENT_BOUNDARY_CODES.has(code) &&
        code === "NO_MEDIA"
      ) {
        noMedia += count;
      } else if (OWNER_CAPSULE_EXCLUDED_SERVICE_UNCONFIGURED_CODES.has(code)) {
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

  const rawTotal = today?.total;
  const rawOk = today?.ok;
  const rawFailed = today?.failed;
  const bucketCountsConsistent =
    isNonNegSafeInt(rawTotal) &&
    isNonNegSafeInt(rawOk) &&
    rawOk <= rawTotal &&
    (rawFailed === undefined ||
      (isNonNegSafeInt(rawFailed) &&
        rawFailed <= rawTotal &&
        rawOk + rawFailed === rawTotal));

  const total = safeNonNegInt(rawTotal);
  const ok = Math.min(total, safeNonNegInt(rawOk));
  const failed = bucketCountsConsistent
    ? rawFailed !== undefined
      ? rawFailed
      : total - ok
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
    bucketCountsConsistent &&
    !today?.by_platform_degraded &&
    today?.by_platform !== undefined &&
    typeof today.by_platform === "object";
  const platformEntries = hasUsablePlatformBreakdown
    ? Object.entries(today.by_platform as Record<string, OwnerCapsuleDailyPlatformEntry>)
    : [];

  let sumPlatTotal = 0;
  let sumPlatOk = 0;
  let sumPlatFailed = 0;
  let platformBreakdownConsistent =
    hasUsablePlatformBreakdown && platformEntries.length > 0;
  if (platformBreakdownConsistent) {
    for (const [, pStats] of platformEntries) {
      if (
        !pStats ||
        typeof pStats !== "object" ||
        !isNonNegSafeInt(pStats.total) ||
        !isNonNegSafeInt(pStats.ok) ||
        !isNonNegSafeInt(pStats.failed) ||
        pStats.ok > pStats.total ||
        pStats.failed > pStats.total ||
        pStats.ok + pStats.failed !== pStats.total ||
        (pStats.failed > 0 && !isRecord(pStats.by_code))
      ) {
        platformBreakdownConsistent = false;
        break;
      }
      sumPlatTotal += pStats.total;
      sumPlatOk += pStats.ok;
      sumPlatFailed += pStats.failed;
    }
    if (
      sumPlatTotal !== total ||
      sumPlatOk !== ok ||
      sumPlatFailed !== failed
    ) {
      platformBreakdownConsistent = false;
    }
  }

  if (!platformBreakdownConsistent) {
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
