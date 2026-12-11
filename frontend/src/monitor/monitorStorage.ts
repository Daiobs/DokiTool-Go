import { isValidStatsSnapshot, type StatsSnapshot } from "./statsTypes";
import { isValidPatrolSnapshot, type PatrolSnapshot } from "./patrolTypes";
import {
  isValidFeedbackId,
  isValidFeedbackInboxSnapshot,
  type FeedbackInboxSnapshot,
} from "./feedbackTypes";

// ============================================================================
// Constants & Types
// ============================================================================

export type MonitorThemeMode = "system" | "light" | "dark";
export type OwnerTokenSource = "session" | "local" | null;

export const MONITOR_THEME_STORAGE_KEY = "dokitool_monitor_theme";
export const MONITOR_AUTO_REFRESH_STORAGE_KEY = "dokitool_monitor_auto_refresh";
export const OWNER_TOKEN_SESSION_KEY = "dokitool_monitor_owner_token_session";
export const OWNER_TOKEN_LOCAL_KEY = "dokitool_monitor_owner_token_local";

export const SAME_ORIGIN_STATS_URL = "/api/stats?schema_version=1.0";
export const SAME_ORIGIN_PATROL_URL = "/api/monitor/patrol?schema_version=1.0";
export const SAME_ORIGIN_FEEDBACK_URL = "/api/monitor/feedback?schema_version=1.0";
export const SAME_ORIGIN_FEEDBACK_SCREENSHOT_URL =
  "/api/monitor/feedback/screenshot?schema_version=1.0";
export const MONITOR_UNAUTHORIZED_MESSAGE =
  "HTTP 401：当前凭据无效或非 owner 角色（/api/stats 仅对 owner 开放）";
export const MONITOR_PATROL_UNAUTHORIZED_MESSAGE =
  "HTTP 401：巡检接口鉴权失败（/api/monitor/patrol 仅对 owner 开放）";
export const MONITOR_FEEDBACK_UNAUTHORIZED_MESSAGE =
  "HTTP 401：反馈接口鉴权失败（/api/monitor/feedback 仅对 owner 开放）";

export interface StoredOwnerToken {
  token: string;
  source: OwnerTokenSource;
}

export type OwnerTokenValidationResult =
  | { ok: true; token: string }
  | { ok: false; error: string };

export type FetchSameOriginOwnerStatsResult =
  | { ok: true; stats: StatsSnapshot; fetchedAt: number }
  | {
      ok: false;
      kind: "unauthorized" | "error";
      status: number;
      message: string;
    };

export type FetchSameOriginOwnerPatrolResult =
  | { ok: true; patrol: PatrolSnapshot; fetchedAt: number }
  | {
      ok: false;
      kind: "unauthorized" | "not_found" | "error";
      status: number;
      message: string;
    };

export type FetchSameOriginOwnerFeedbackResult =
  | { ok: true; inbox: FeedbackInboxSnapshot; fetchedAt: number }
  | {
      ok: false;
      kind: "unauthorized" | "not_found" | "error";
      status: number;
      message: string;
    };

export type FetchSameOriginOwnerFeedbackScreenshotResult =
  | { ok: true; dataUrl: string }
  | {
      ok: false;
      kind: "unauthorized" | "not_found" | "error";
      status: number;
      message: string;
    };

// ============================================================================
// Storage Access Helpers (Safe under Private / Restricted Browsing)
// ============================================================================

function safeStorageGet(storage: Storage | undefined, key: string): string {
  if (!storage) return "";
  try {
    const val = storage.getItem(key);
    return typeof val === "string" ? val : "";
  } catch {
    return "";
  }
}

function safeStorageSet(
  storage: Storage | undefined,
  key: string,
  value: string,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeStorageRemove(storage: Storage | undefined, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage quota/security errors
  }
}

function getLocalStorage(): Storage | undefined {
  try {
    return typeof globalThis.localStorage !== "undefined"
      ? globalThis.localStorage
      : undefined;
  } catch {
    return undefined;
  }
}

function getSessionStorage(): Storage | undefined {
  try {
    return typeof globalThis.sessionStorage !== "undefined"
      ? globalThis.sessionStorage
      : undefined;
  } catch {
    return undefined;
  }
}

// ============================================================================
// Theme Persistence & DOM Sync
// ============================================================================

export function normalizeMonitorTheme(value: unknown): MonitorThemeMode {
  if (value === "light" || value === "dark" || value === "system") {
    return value;
  }
  return "system";
}

export function readMonitorTheme(): MonitorThemeMode {
  return normalizeMonitorTheme(
    safeStorageGet(getLocalStorage(), MONITOR_THEME_STORAGE_KEY),
  );
}

export function writeMonitorTheme(mode: MonitorThemeMode): void {
  safeStorageSet(
    getLocalStorage(),
    MONITOR_THEME_STORAGE_KEY,
    normalizeMonitorTheme(mode),
  );
}

let monitorThemeFrame1 = 0;
let monitorThemeFrame2 = 0;

export function applyMonitorTheme(mode: MonitorThemeMode): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const root = document.documentElement;
  const normalized = normalizeMonitorTheme(mode);
  const hasRaf =
    typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function" &&
    typeof window.cancelAnimationFrame === "function";

  if (hasRaf) {
    if (monitorThemeFrame1) {
      window.cancelAnimationFrame(monitorThemeFrame1);
      monitorThemeFrame1 = 0;
    }
    if (monitorThemeFrame2) {
      window.cancelAnimationFrame(monitorThemeFrame2);
      monitorThemeFrame2 = 0;
    }
  }
  root.classList?.add?.("theme-switching");

  if (normalized === "light" || normalized === "dark") {
    if (typeof root.setAttribute === "function") {
      root.setAttribute("data-theme", normalized);
    }
    if (root.dataset) {
      root.dataset.theme = normalized;
    }
  } else {
    if (typeof root.removeAttribute === "function") {
      root.removeAttribute("data-theme");
    }
    if (root.dataset) {
      delete root.dataset.theme;
    }
  }

  if (document.body) {
    void document.body.offsetHeight;
  }
  if (hasRaf) {
    monitorThemeFrame1 = window.requestAnimationFrame(() => {
      monitorThemeFrame1 = 0;
      monitorThemeFrame2 = window.requestAnimationFrame(() => {
        monitorThemeFrame2 = 0;
        root.classList?.remove?.("theme-switching");
      });
    });
  } else {
    root.classList?.remove?.("theme-switching");
  }
}

export function getNextMonitorTheme(mode: MonitorThemeMode): MonitorThemeMode {
  const normalized = normalizeMonitorTheme(mode);
  if (normalized === "system") return "light";
  if (normalized === "light") return "dark";
  return "system";
}

// ============================================================================
// Auto-Refresh Preference Persistence & CSP-Safe Clipboard Copy
// ============================================================================

export function readMonitorAutoRefresh(): boolean {
  return (
    safeStorageGet(getLocalStorage(), MONITOR_AUTO_REFRESH_STORAGE_KEY) === "1"
  );
}

export function writeMonitorAutoRefresh(enabled: boolean): void {
  safeStorageSet(
    getLocalStorage(),
    MONITOR_AUTO_REFRESH_STORAGE_KEY,
    enabled ? "1" : "0",
  );
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const value = typeof text === "string" ? text : "";
  if (!value) return false;
  try {
    if (
      typeof globalThis.navigator !== "undefined" &&
      globalThis.navigator?.clipboard &&
      typeof globalThis.navigator.clipboard.writeText === "function"
    ) {
      await globalThis.navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall back to execCommand below when clipboard API is blocked
  }

  if (
    typeof document === "undefined" ||
    typeof document.createElement !== "function" ||
    !document.body ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.className = "mon-sr-only";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    return Boolean(document.execCommand("copy"));
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

// ============================================================================
// Dual-Tier Owner Token Storage (sessionStorage default > localStorage opt-in)
// ============================================================================

export function readStoredOwnerToken(): StoredOwnerToken {
  const sessionToken = safeStorageGet(
    getSessionStorage(),
    OWNER_TOKEN_SESSION_KEY,
  ).trim();
  if (sessionToken) {
    return { token: sessionToken, source: "session" };
  }

  const localToken = safeStorageGet(
    getLocalStorage(),
    OWNER_TOKEN_LOCAL_KEY,
  ).trim();
  if (localToken) {
    return { token: localToken, source: "local" };
  }

  return { token: "", source: null };
}

export function saveOwnerToken(
  token: string,
  remember: boolean,
): "session" | "local" {
  const normalized = token.trim();
  if (remember) {
    safeStorageSet(getLocalStorage(), OWNER_TOKEN_LOCAL_KEY, normalized);
    safeStorageRemove(getSessionStorage(), OWNER_TOKEN_SESSION_KEY);
    return "local";
  }
  safeStorageSet(getSessionStorage(), OWNER_TOKEN_SESSION_KEY, normalized);
  safeStorageRemove(getLocalStorage(), OWNER_TOKEN_LOCAL_KEY);
  return "session";
}

export function clearStoredOwnerToken(): void {
  safeStorageRemove(getSessionStorage(), OWNER_TOKEN_SESSION_KEY);
  safeStorageRemove(getLocalStorage(), OWNER_TOKEN_LOCAL_KEY);
}

// ============================================================================
// URL Hygiene & Owner Bearer Token Validation
// ============================================================================

export function stripUrlQueryAndHash(): boolean {
  if (typeof window === "undefined" || !window.location) return false;
  if (!window.location.search && !window.location.hash) return false;
  try {
    const cleanPath = window.location.pathname || "/";
    window.history?.replaceState?.(null, "", cleanPath);
    return true;
  } catch {
    return false;
  }
}

export function validateOwnerBearerToken(
  raw: string,
): OwnerTokenValidationResult {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token) {
    return {
      ok: false,
      error: "请输入管理员（owner）Bearer Token",
    };
  }
  if (token.length < 32 || token.length > 512) {
    return {
      ok: false,
      error: "Owner Bearer Token 长度须为 32～512 个可见 ASCII 字符",
    };
  }
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (code < 33 || code > 126) {
      return {
        ok: false,
        error: "Owner Bearer Token 仅允许可见非空白 ASCII 字符（禁止空格、换行或控制字符）",
      };
    }
  }
  return { ok: true, token };
}

// ============================================================================
// Same-Origin Cookie-Free Read-Only `/api/stats` Client
// ============================================================================

export async function fetchSameOriginOwnerStats(
  token: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<FetchSameOriginOwnerStatsResult> {
  const normalizedToken = typeof token === "string" ? token.trim() : "";
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      kind: "error",
      status: 0,
      message: "当前运行环境不支持 fetch 请求",
    };
  }

  try {
    const resp = await fetchImpl(SAME_ORIGIN_STATS_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${normalizedToken}`,
        Accept: "application/json",
      },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });

    const payload = await resp.json().catch(() => null);

    if (
      resp.status === 200 &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "OK" &&
      isValidStatsSnapshot((payload as { data?: unknown }).data)
    ) {
      return {
        ok: true,
        stats: (payload as { data: StatsSnapshot }).data,
        fetchedAt: Date.now(),
      };
    }

    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        kind: "unauthorized",
        status: resp.status,
        message:
          resp.status === 403
            ? "当前凭据角色无权访问监控接口（需要 owner 角色令牌）"
            : MONITOR_UNAUTHORIZED_MESSAGE,
      };
    }

    if (resp.status === 200) {
      return {
        ok: false,
        kind: "error",
        status: 200,
        message: "监控快照响应结构异常，请检查服务端版本",
      };
    }

    return {
      ok: false,
      kind: "error",
      status: resp.status,
      message: `监控接口请求失败（HTTP ${resp.status}）`,
    };
  } catch (err) {
    return {
      ok: false,
      kind: "error",
      status: 0,
      message:
        err instanceof Error && err.message
          ? err.message
          : "无法连接监控接口，请检查网络或服务状态",
    };
  }
}

// ============================================================================
// Same-Origin Cookie-Free Read-Only `/api/monitor/patrol` Client
// ============================================================================

export async function fetchSameOriginOwnerPatrol(
  token: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<FetchSameOriginOwnerPatrolResult> {
  const normalizedToken = typeof token === "string" ? token.trim() : "";
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      kind: "error",
      status: 0,
      message: "当前运行环境不支持 fetch 请求",
    };
  }

  try {
    const resp = await fetchImpl(SAME_ORIGIN_PATROL_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${normalizedToken}`,
        Accept: "application/json",
      },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });

    if (resp.status === 404) {
      return {
        ok: false,
        kind: "not_found",
        status: 404,
        message: "服务端尚未提供 /api/monitor/patrol 接口",
      };
    }

    const payload = await resp.json().catch(() => null);

    if (
      resp.status === 200 &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "OK" &&
      isValidPatrolSnapshot((payload as { data?: unknown }).data)
    ) {
      return {
        ok: true,
        patrol: (payload as { data: PatrolSnapshot }).data,
        fetchedAt: Date.now(),
      };
    }

    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        kind: "unauthorized",
        status: resp.status,
        message:
          resp.status === 403
            ? "当前凭据角色无权访问巡检快照接口（需要 owner 角色令牌）"
            : MONITOR_PATROL_UNAUTHORIZED_MESSAGE,
      };
    }

    if (resp.status === 200) {
      return {
        ok: false,
        kind: "error",
        status: 200,
        message: "巡检快照响应结构异常，请检查服务端版本",
      };
    }

    return {
      ok: false,
      kind: "error",
      status: resp.status,
      message: `巡检快照接口请求失败（HTTP ${resp.status}）`,
    };
  } catch (err) {
    return {
      ok: false,
      kind: "error",
      status: 0,
      message:
        err instanceof Error && err.message
          ? err.message
          : "无法连接巡检快照接口",
    };
  }
}

// ============================================================================
// Same-Origin Cookie-Free Read-Only `/api/monitor/feedback` Client
// ============================================================================

const ALLOWED_FEEDBACK_SCREENSHOT_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  if (typeof globalThis.btoa === "function") {
    return globalThis.btoa(binary);
  }
  const Buf = (globalThis as { Buffer?: { from: (arr: Uint8Array) => { toString: (enc: string) => string } } }).Buffer;
  if (Buf) {
    return Buf.from(bytes).toString("base64");
  }
  throw new Error("当前环境缺少 base64 编码支持");
}

export async function fetchSameOriginOwnerFeedback(
  token: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<FetchSameOriginOwnerFeedbackResult> {
  const normalizedToken = typeof token === "string" ? token.trim() : "";
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      kind: "error",
      status: 0,
      message: "当前运行环境不支持 fetch 请求",
    };
  }

  try {
    const resp = await fetchImpl(SAME_ORIGIN_FEEDBACK_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${normalizedToken}`,
        Accept: "application/json",
      },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });

    if (resp.status === 404) {
      return {
        ok: false,
        kind: "not_found",
        status: 404,
        message: "服务端尚未提供 /api/monitor/feedback 接口",
      };
    }

    const payload = await resp.json().catch(() => null);
    if (
      resp.status === 200 &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "OK" &&
      isValidFeedbackInboxSnapshot((payload as { data?: unknown }).data)
    ) {
      return {
        ok: true,
        inbox: (payload as { data: FeedbackInboxSnapshot }).data,
        fetchedAt: Date.now(),
      };
    }

    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        kind: "unauthorized",
        status: resp.status,
        message:
          resp.status === 403
            ? "当前凭据角色无权访问问题反馈接口（需要 owner 角色令牌）"
            : MONITOR_FEEDBACK_UNAUTHORIZED_MESSAGE,
      };
    }

    if (resp.status === 200) {
      return {
        ok: false,
        kind: "error",
        status: 200,
        message: "问题反馈响应结构异常，请检查服务端版本",
      };
    }

    return {
      ok: false,
      kind: "error",
      status: resp.status,
      message: `问题反馈接口请求失败（HTTP ${resp.status}）`,
    };
  } catch (err) {
    return {
      ok: false,
      kind: "error",
      status: 0,
      message:
        err instanceof Error && err.message
          ? err.message
          : "无法连接问题反馈接口",
    };
  }
}

export async function fetchSameOriginOwnerFeedbackScreenshot(
  token: string,
  id: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<FetchSameOriginOwnerFeedbackScreenshotResult> {
  const normalizedToken = typeof token === "string" ? token.trim() : "";
  if (!isValidFeedbackId(id)) {
    return {
      ok: false,
      kind: "error",
      status: 400,
      message: "反馈编号格式无效",
    };
  }
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      kind: "error",
      status: 0,
      message: "当前运行环境不支持 fetch 请求",
    };
  }

  try {
    const url = `${SAME_ORIGIN_FEEDBACK_SCREENSHOT_URL}&id=${encodeURIComponent(id)}`;
    const resp = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${normalizedToken}`,
        Accept: "image/jpeg, image/png, image/webp",
      },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });

    if (resp.status === 404) {
      return {
        ok: false,
        kind: "not_found",
        status: 404,
        message: "截图不存在或已过期自动清理",
      };
    }
    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        kind: "unauthorized",
        status: resp.status,
        message: "截图鉴权失败（需要 owner 角色令牌）",
      };
    }
    if (resp.status !== 200) {
      return {
        ok: false,
        kind: "error",
        status: resp.status,
        message: `截图加载失败（HTTP ${resp.status}）`,
      };
    }

    const contentType = (resp.headers?.get?.("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!ALLOWED_FEEDBACK_SCREENSHOT_MIMES.has(contentType)) {
      return {
        ok: false,
        kind: "error",
        status: 200,
        message: "截图响应格式不受支持",
      };
    }

    const buf = await resp.arrayBuffer();
    if (buf.byteLength === 0 || buf.byteLength > 5 * 1024 * 1024) {
      return {
        ok: false,
        kind: "error",
        status: 200,
        message: "截图体积超出安全范围",
      };
    }
    const base64 = bytesToBase64(new Uint8Array(buf));
    return {
      ok: true,
      dataUrl: `data:${contentType};base64,${base64}`,
    };
  } catch (err) {
    return {
      ok: false,
      kind: "error",
      status: 0,
      message:
        err instanceof Error && err.message
          ? err.message
          : "无法加载截图，请稍后重试",
    };
  }
}
