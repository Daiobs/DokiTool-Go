import {
  formatShanghaiTimestamp,
  formatStatsPlatformLabel,
} from "./statsTypes";

export type PatrolTier = "tier_a" | "tier_b";
export type PatrolTierFilter = "all" | PatrolTier | "issues";
export type PatrolStatus = "PASS" | "WARN" | "SAMPLE_STALE" | "FAIL" | "SKIP";
export type PatrolSource = "" | "patrol" | "smoke" | "canary" | "manual";
export type PatrolLoadError = "SNAPSHOT_INVALID" | "SNAPSHOT_UNREADABLE";

export interface PatrolSummary {
  total: number;
  pass: number;
  warn: number;
  sample_stale: number;
  fail: number;
  skip: number;
}

export interface PatrolPlatformEntry {
  id: string;
  tier: PatrolTier;
  status: PatrolStatus;
  http_status: number | null;
  code: string;
  latency_ms: number;
  last_verified_at: string;
  last_ok_at: string;
  consecutive_failures: number;
  source: Exclude<PatrolSource, "">;
  note: string;
}

export interface PatrolSnapshot {
  enabled: boolean;
  available: boolean;
  stale: boolean;
  load_error?: PatrolLoadError;
  generated_at_utc: string;
  target_host: string;
  source: PatrolSource;
  summary: PatrolSummary;
  platforms: PatrolPlatformEntry[];
}

export interface PatrolStatusBadgeView {
  label: string;
  tone: "ok" | "warn" | "danger" | "muted";
}

const VALID_TIERS: ReadonlySet<string> = new Set(["tier_a", "tier_b"]);
const VALID_STATUSES: ReadonlySet<string> = new Set([
  "PASS",
  "WARN",
  "SAMPLE_STALE",
  "FAIL",
  "SKIP",
]);
const VALID_SOURCES: ReadonlySet<string> = new Set([
  "patrol",
  "smoke",
  "canary",
  "manual",
]);
const VALID_LOAD_ERRORS: ReadonlySet<string> = new Set([
  "SNAPSHOT_INVALID",
  "SNAPSHOT_UNREADABLE",
]);

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isValidPatrolSummary(value: unknown): value is PatrolSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return (
    isNonNegInt(s.total) &&
    isNonNegInt(s.pass) &&
    isNonNegInt(s.warn) &&
    isNonNegInt(s.sample_stale) &&
    isNonNegInt(s.fail) &&
    isNonNegInt(s.skip)
  );
}

function isValidPatrolPlatformEntry(value: unknown): value is PatrolPlatformEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  if (typeof e.id !== "string" || e.id.length === 0 || e.id.length > 32) {
    return false;
  }
  if (typeof e.tier !== "string" || !VALID_TIERS.has(e.tier)) return false;
  if (typeof e.status !== "string" || !VALID_STATUSES.has(e.status)) {
    return false;
  }
  if (
    e.http_status !== null &&
    (typeof e.http_status !== "number" ||
      !Number.isInteger(e.http_status) ||
      e.http_status < 100 ||
      e.http_status > 599)
  ) {
    return false;
  }
  if (typeof e.code !== "string" || e.code.length === 0 || e.code.length > 64) {
    return false;
  }
  if (!isNonNegInt(e.latency_ms) || !isNonNegInt(e.consecutive_failures)) {
    return false;
  }
  if (typeof e.last_verified_at !== "string" || typeof e.last_ok_at !== "string") {
    return false;
  }
  if (typeof e.source !== "string" || !VALID_SOURCES.has(e.source)) {
    return false;
  }
  if (typeof e.note !== "string" || e.note.length > 240) return false;
  return true;
}

export function isValidPatrolSnapshot(value: unknown): value is PatrolSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const d = value as Record<string, unknown>;
  if (
    typeof d.enabled !== "boolean" ||
    typeof d.available !== "boolean" ||
    typeof d.stale !== "boolean"
  ) {
    return false;
  }
  if (
    d.load_error !== undefined &&
    (typeof d.load_error !== "string" || !VALID_LOAD_ERRORS.has(d.load_error))
  ) {
    return false;
  }
  if (
    typeof d.generated_at_utc !== "string" ||
    typeof d.target_host !== "string"
  ) {
    return false;
  }
  if (
    typeof d.source !== "string" ||
    (d.source !== "" && !VALID_SOURCES.has(d.source))
  ) {
    return false;
  }
  if (!isValidPatrolSummary(d.summary)) return false;
  if (!Array.isArray(d.platforms) || d.platforms.length > 64) return false;
  return d.platforms.every(isValidPatrolPlatformEntry);
}

export function formatPatrolStatusBadge(
  status: PatrolStatus,
): PatrolStatusBadgeView {
  switch (status) {
    case "PASS":
      return { label: "通过", tone: "ok" };
    case "WARN":
      return { label: "已知受限", tone: "warn" };
    case "SAMPLE_STALE":
      return { label: "样本失效", tone: "warn" };
    case "FAIL":
      return { label: "失败", tone: "danger" };
    case "SKIP":
      return { label: "已跳过", tone: "muted" };
  }
}

export function formatPatrolTierLabel(tier: PatrolTier): string {
  return tier === "tier_a" ? "核心" : "长尾";
}

export function formatPatrolSourceLabel(source: PatrolSource): string {
  switch (source) {
    case "patrol":
      return "定时巡检";
    case "smoke":
      return "发版验收导入";
    case "canary":
      return "金丝雀探测";
    case "manual":
      return "人工复测";
    default:
      return "—";
  }
}

export function formatPatrolPlatformLabel(id: string): string {
  return formatStatsPlatformLabel(id);
}

export function formatPatrolTimestamp(raw: string): string {
  if (!raw) return "—";
  const formatted = formatShanghaiTimestamp(raw);
  return formatted || raw;
}

export function filterPatrolPlatforms(
  platforms: readonly PatrolPlatformEntry[],
  tierFilter: PatrolTierFilter,
): PatrolPlatformEntry[] {
  if (tierFilter === "all") return [...platforms];
  if (tierFilter === "issues") {
    return platforms.filter(
      (entry) => entry.status !== "PASS" && entry.status !== "SKIP",
    );
  }
  return platforms.filter((entry) => entry.tier === tierFilter);
}
