export interface FeedbackScreenshotMeta {
  ext: "jpg" | "png" | "webp";
  mime_type: "image/jpeg" | "image/png" | "image/webp";
  width: number;
  height: number;
  size_bytes: number;
  sha256: string;
}

export interface FeedbackRecord {
  schema_version: 1;
  id: string;
  created_at: string;
  expires_at: string;
  description: string;
  contact?: string;
  locale?: "" | "zh-CN" | "en";
  page?: string;
  has_screenshot: boolean;
  screenshot?: FeedbackScreenshotMeta;
}

export interface FeedbackInboxSnapshot {
  enabled: boolean;
  retention_days: number;
  total: number;
  with_screenshot: number;
  used_bytes: number;
  max_bytes: number;
  max_items: number;
  items: FeedbackRecord[];
}

const FEEDBACK_ID_RE = /^fb_[0-9]{14}_[a-f0-9]{12}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ALLOWED_EXT = new Set(["jpg", "png", "webp"]);
const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isNonNegInt(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val) && val >= 0;
}

export function isValidFeedbackId(id: unknown): id is string {
  return typeof id === "string" && FEEDBACK_ID_RE.test(id);
}

function isValidScreenshotMeta(raw: unknown): raw is FeedbackScreenshotMeta {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.ext === "string" &&
    ALLOWED_EXT.has(raw.ext) &&
    typeof raw.mime_type === "string" &&
    ALLOWED_MIME.has(raw.mime_type) &&
    isNonNegInt(raw.width) &&
    raw.width >= 1 &&
    raw.width <= 8192 &&
    isNonNegInt(raw.height) &&
    raw.height >= 1 &&
    raw.height <= 8192 &&
    isNonNegInt(raw.size_bytes) &&
    raw.size_bytes >= 1 &&
    raw.size_bytes <= 5 * 1024 * 1024 &&
    typeof raw.sha256 === "string" &&
    SHA256_RE.test(raw.sha256)
  );
}

function isValidFeedbackRecord(raw: unknown): raw is FeedbackRecord {
  if (!isRecord(raw)) return false;
  if (
    raw.schema_version !== 1 ||
    !isValidFeedbackId(raw.id) ||
    typeof raw.created_at !== "string" ||
    typeof raw.expires_at !== "string" ||
    typeof raw.description !== "string" ||
    raw.description.length === 0 ||
    typeof raw.has_screenshot !== "boolean"
  ) {
    return false;
  }
  if (raw.contact !== undefined && typeof raw.contact !== "string") return false;
  if (
    raw.locale !== undefined &&
    raw.locale !== "" &&
    raw.locale !== "zh-CN" &&
    raw.locale !== "en"
  ) {
    return false;
  }
  if (raw.page !== undefined && typeof raw.page !== "string") return false;
  if (raw.has_screenshot) {
    if (!isValidScreenshotMeta(raw.screenshot)) return false;
  } else if (raw.screenshot !== undefined) {
    return false;
  }
  return true;
}

export function isValidFeedbackInboxSnapshot(
  raw: unknown,
): raw is FeedbackInboxSnapshot {
  if (!isRecord(raw)) return false;
  if (
    typeof raw.enabled !== "boolean" ||
    !isNonNegInt(raw.retention_days) ||
    raw.retention_days < 1 ||
    !isNonNegInt(raw.total) ||
    !isNonNegInt(raw.with_screenshot) ||
    !isNonNegInt(raw.used_bytes) ||
    !isNonNegInt(raw.max_bytes) ||
    raw.max_bytes < 1 ||
    !isNonNegInt(raw.max_items) ||
    raw.max_items < 1 ||
    !Array.isArray(raw.items)
  ) {
    return false;
  }
  return raw.items.every(isValidFeedbackRecord);
}

export function formatFeedbackTimestamp(iso: string): string {
  if (!iso) return "—";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(dt);
  } catch {
    return iso.replace("T", " ").replace("Z", " UTC");
  }
}

export function formatFeedbackPageLabel(page?: string): string {
  if (!page || page === "home") return "首页";
  if (page === "batch") return "批量解析";
  if (page === "extension") return "扩展引导";
  return page;
}
