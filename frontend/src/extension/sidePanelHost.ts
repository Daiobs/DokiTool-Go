import {
  validateApiBaseUrl,
  type ApiBaseUrlValidationResult,
} from "./hostWhitelist";
import {
  resolveEffectiveExtensionLocale,
  type EffectiveExtensionLocale,
  type ExtensionLocaleMode,
} from "./i18n";
import {
  SIDEPANEL_PORT_NAME,
  errRpc,
  isBackgroundBroadcast,
  type BackgroundToSidePanelBroadcast,
  type ExtensionRpcResponse,
  type ExtensionThemeMode,
  type SidePanelResponseMap,
  type SidePanelToBackgroundRequest,
} from "./protocol";
import {
  DEFAULT_EXTENSION_SETTINGS,
  normalizeExtensionLocaleMode,
  normalizeExtensionThemeMode,
} from "./storage";

export const PORT_RECONNECT_DELAY_MS = 250;
export const EXTENSION_THEME_CACHE_KEY = "dokitool_ext_theme_v1" as const;
export const EXTENSION_LOCALE_CACHE_KEY = "dokitool_ext_locale_v1" as const;
export const EXTENSION_THEME_SWITCHING_CLASS = "sp-theme-switching" as const;

// ============================================================================
// SidePanel Theme Sync Helpers (Zero-Flash Boot + Authoritative Storage Sync)
// ============================================================================

export function readCachedExtensionTheme(): ExtensionThemeMode {
  try {
    if (typeof localStorage !== "undefined") {
      return normalizeExtensionThemeMode(
        localStorage.getItem(EXTENSION_THEME_CACHE_KEY),
      );
    }
  } catch {
    // Ignore storage access restrictions
  }
  return "system";
}

let pendingThemeSwitchRaf1: number | null = null;
let pendingThemeSwitchRaf2: number | null = null;

function resolveEffectiveExtensionTheme(
  theme: ExtensionThemeMode,
): "light" | "dark" {
  if (theme === "light" || theme === "dark") {
    return theme;
  }
  try {
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
    ) {
      return "dark";
    }
  } catch {
    // Ignore matchMedia errors in stubbed test environments
  }
  return "light";
}

function readCurrentEffectiveRootTheme(
  root: HTMLElement | null,
): "light" | "dark" {
  const raw = root?.dataset?.theme;
  if (raw === "light" || raw === "dark") {
    return raw;
  }
  return resolveEffectiveExtensionTheme("system");
}

function clearPendingThemeSwitchRafs(): void {
  const cancelRaf =
    typeof globalThis.cancelAnimationFrame === "function"
      ? globalThis.cancelAnimationFrame.bind(globalThis)
      : null;
  if (pendingThemeSwitchRaf1 !== null) {
    cancelRaf?.(pendingThemeSwitchRaf1);
    pendingThemeSwitchRaf1 = null;
  }
  if (pendingThemeSwitchRaf2 !== null) {
    cancelRaf?.(pendingThemeSwitchRaf2);
    pendingThemeSwitchRaf2 = null;
  }
}

export function applyExtensionTheme(
  theme: ExtensionThemeMode | unknown,
  options?: {
    persistCache?: boolean;
    rootElement?: HTMLElement | null;
    suppressTransitions?: boolean;
  },
): ExtensionThemeMode {
  const normalized = normalizeExtensionThemeMode(theme);
  const root =
    options?.rootElement !== undefined
      ? options.rootElement
      : typeof document !== "undefined"
        ? document.documentElement
        : null;

  const prevEffective = readCurrentEffectiveRootTheme(root);
  const nextEffective = resolveEffectiveExtensionTheme(normalized);
  const themeVisuallyChanged = prevEffective !== nextEffective;
  const hasClassList = Boolean(
    root?.classList &&
      typeof root.classList.add === "function" &&
      typeof root.classList.remove === "function",
  );
  const shouldSuppressTransitions =
    options?.suppressTransitions !== false &&
    themeVisuallyChanged &&
    hasClassList;

  if (shouldSuppressTransitions && root) {
    clearPendingThemeSwitchRafs();
    root.classList.add(EXTENSION_THEME_SWITCHING_CLASS);
  }

  if (root && root.dataset) {
    if (normalized === "light" || normalized === "dark") {
      root.dataset.theme = normalized;
    } else {
      delete root.dataset.theme;
    }
  }

  if (shouldSuppressTransitions && root) {
    // Flush computed styles synchronously while transitions are suppressed so
    // surfaces and controls snap atomically to the new theme.
    void (root.ownerDocument?.body?.offsetHeight ?? root.offsetHeight);
    const scheduleRaf =
      typeof globalThis.requestAnimationFrame === "function"
        ? globalThis.requestAnimationFrame.bind(globalThis)
        : null;
    if (scheduleRaf) {
      pendingThemeSwitchRaf1 = scheduleRaf(() => {
        pendingThemeSwitchRaf1 = null;
        pendingThemeSwitchRaf2 = scheduleRaf(() => {
          pendingThemeSwitchRaf2 = null;
          root.classList.remove(EXTENSION_THEME_SWITCHING_CLASS);
        });
      });
    } else {
      root.classList.remove(EXTENSION_THEME_SWITCHING_CLASS);
    }
  }

  if (options?.persistCache !== false) {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(EXTENSION_THEME_CACHE_KEY, normalized);
      }
    } catch {
      // Ignore storage access restrictions
    }
  }

  return normalized;
}

export function applyCachedExtensionTheme(
  rootElement?: HTMLElement | null,
): ExtensionThemeMode {
  const cached = readCachedExtensionTheme();
  return applyExtensionTheme(cached, {
    persistCache: false,
    rootElement,
    suppressTransitions: false,
  });
}

export function getNextExtensionTheme(
  current: ExtensionThemeMode | unknown,
): ExtensionThemeMode {
  const normalized = normalizeExtensionThemeMode(current);
  if (normalized === "system") return "light";
  if (normalized === "light") return "dark";
  return "system";
}

// ============================================================================
// SidePanel Locale Sync Helpers (Zero-Flash Boot + Authoritative Storage Sync)
// ============================================================================

export function detectExtensionBrowserLanguage(
  explicitBrowserLang?: string,
): string {
  if (typeof explicitBrowserLang === "string" && explicitBrowserLang.trim()) {
    return explicitBrowserLang.trim();
  }
  if (
    typeof window !== "undefined" &&
    typeof window.navigator?.language === "string" &&
    window.navigator.language.trim()
  ) {
    return window.navigator.language.trim();
  }
  const g = globalThis as unknown as {
    chrome?: { i18n?: { getUILanguage?: () => string } };
  };
  const uiLang = g.chrome?.i18n?.getUILanguage?.();
  if (typeof uiLang === "string" && uiLang.trim()) {
    return uiLang.trim();
  }
  return "zh-CN";
}

export function readCachedExtensionLocale(): ExtensionLocaleMode {
  try {
    if (typeof localStorage !== "undefined") {
      return normalizeExtensionLocaleMode(
        localStorage.getItem(EXTENSION_LOCALE_CACHE_KEY),
      );
    }
  } catch {
    // Ignore storage access restrictions
  }
  return "auto";
}

export function resolveExtensionLocaleFromPreference(
  mode: ExtensionLocaleMode | unknown,
  explicitBrowserLang?: string,
): EffectiveExtensionLocale {
  return resolveEffectiveExtensionLocale(
    normalizeExtensionLocaleMode(mode),
    detectExtensionBrowserLanguage(explicitBrowserLang),
  );
}

export function applyExtensionLocale(
  mode: ExtensionLocaleMode | unknown,
  options?: {
    persistCache?: boolean;
    rootElement?: HTMLElement | null;
    browserLanguage?: string;
  },
): EffectiveExtensionLocale {
  const normalized = normalizeExtensionLocaleMode(mode);
  const effective = resolveExtensionLocaleFromPreference(
    normalized,
    options?.browserLanguage,
  );
  const root =
    options?.rootElement !== undefined
      ? options.rootElement
      : typeof document !== "undefined"
        ? document.documentElement
        : null;
  if (root) {
    root.lang = effective;
  }
  if (typeof document !== "undefined" && options?.rootElement === undefined) {
    document.title =
      effective === "en"
        ? "DokiTool Media Downloader"
        : "DokiTool 素材下载助手";
  }
  if (options?.persistCache !== false) {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(EXTENSION_LOCALE_CACHE_KEY, normalized);
      }
    } catch {
      // Ignore storage access restrictions
    }
  }
  return effective;
}

export function applyCachedExtensionLocale(
  rootElement?: HTMLElement | null,
): EffectiveExtensionLocale {
  const cached = readCachedExtensionLocale();
  return applyExtensionLocale(cached, {
    persistCache: false,
    rootElement,
  });
}

// ============================================================================
// Minimal Chrome MV3 Runtime Facade (zero `@types/chrome` dependency)
// ============================================================================

interface ChromePortLike {
  name: string;
  onMessage: {
    addListener(cb: (msg: unknown) => void): void;
    removeListener(cb: (msg: unknown) => void): void;
  };
  onDisconnect: {
    addListener(cb: () => void): void;
    removeListener(cb: () => void): void;
  };
  postMessage(msg: unknown): void;
  disconnect(): void;
}

interface ChromeRuntimeLike {
  id?: string;
  lastError?: { message?: string };
  getURL?: (path: string) => string;
  sendMessage?: (
    message: unknown,
    callback?: (response: unknown) => void,
  ) => Promise<unknown> | void;
  connect?: (connectInfo?: { name?: string }) => ChromePortLike;
  onMessage?: {
    addListener(
      cb: (
        message: unknown,
        sender: unknown,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void,
    ): void;
    removeListener(
      cb: (
        message: unknown,
        sender: unknown,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void,
    ): void;
  };
}

interface ChromePermissionsLike {
  request?: (permissions: { origins: string[] }) => Promise<boolean>;
  contains?: (permissions: { origins: string[] }) => Promise<boolean>;
}

interface ChromeTabRecordLike {
  id?: number;
  windowId?: number;
  url?: string;
}

interface ChromeTabsLike {
  create?: (createProperties: {
    url: string;
    active?: boolean;
  }) => Promise<unknown> | void;
  query?: (queryInfo: {
    url?: string | string[];
  }) => Promise<ChromeTabRecordLike[]>;
  update?: (
    tabId: number,
    updateProperties: { active?: boolean },
  ) => Promise<unknown> | void;
}

interface ChromeWindowsLike {
  update?: (
    windowId: number,
    updateInfo: { focused?: boolean },
  ) => Promise<unknown> | void;
}

function getChromeNamespace(): {
  runtime?: ChromeRuntimeLike;
  permissions?: ChromePermissionsLike;
  tabs?: ChromeTabsLike;
  windows?: ChromeWindowsLike;
} {
  const g = globalThis as unknown as {
    chrome?: {
      runtime?: ChromeRuntimeLike;
      permissions?: ChromePermissionsLike;
      tabs?: ChromeTabsLike;
      windows?: ChromeWindowsLike;
    };
  };
  return g.chrome ?? {};
}

export async function sendSidePanelRequest<
  T extends SidePanelToBackgroundRequest["type"],
>(
  request: Extract<SidePanelToBackgroundRequest, { type: T }>,
): Promise<ExtensionRpcResponse<SidePanelResponseMap[T]>> {
  const runtime = getChromeNamespace().runtime;
  if (!runtime?.sendMessage) {
    return errRpc("扩展后台通信接口不可用（请在 Chrome 扩展环境中运行）", {
      code: "NO_RUNTIME",
    });
  }

  try {
    const raw = await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const done = (val: unknown, err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(val);
      };

      try {
        const maybePromise = runtime.sendMessage!(request, (response) => {
          const lastErr = runtime.lastError;
          if (lastErr) {
            done(
              undefined,
              new Error(lastErr.message || "后台服务通信中断，请重试"),
            );
            return;
          }
          done(response);
        });
        if (
          maybePromise &&
          typeof (maybePromise as Promise<unknown>).then === "function"
        ) {
          (maybePromise as Promise<unknown>).then(
            (val) => done(val),
            (err) =>
              done(
                undefined,
                err instanceof Error ? err : new Error(String(err)),
              ),
          );
        }
      } catch (err) {
        done(undefined, err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (
      typeof raw === "object" &&
      raw !== null &&
      typeof (raw as { ok?: unknown }).ok === "boolean"
    ) {
      return raw as ExtensionRpcResponse<SidePanelResponseMap[T]>;
    }
    return errRpc("后台未返回有效响应，请重试", { code: "EMPTY_RESPONSE" });
  } catch (error) {
    return errRpc(
      error instanceof Error ? error.message : "与扩展后台通信失败",
      { code: "IPC_ERROR" },
    );
  }
}

export function createSidePanelBroadcastBridge(
  onBroadcast: (msg: BackgroundToSidePanelBroadcast) => void,
): { dispose: () => void } {
  let disposed = false;
  let port: ChromePortLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const handleIncoming = (msg: unknown) => {
    if (disposed) return;
    if (isBackgroundBroadcast(msg)) {
      onBroadcast(msg);
    }
  };

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectPort();
    }, PORT_RECONNECT_DELAY_MS);
  };

  const connectPort = () => {
    if (disposed) return;
    const runtime = getChromeNamespace().runtime;
    if (!runtime?.connect) return;
    try {
      const nextPort = runtime.connect({ name: SIDEPANEL_PORT_NAME });
      port = nextPort;
      nextPort.onMessage.addListener(handleIncoming);
      nextPort.onDisconnect.addListener(() => {
        // Touch runtime.lastError so Chrome doesn't log unchecked lastError on SW cycle
        void runtime.lastError;
        if (port === nextPort) {
          port = null;
        }
        scheduleReconnect();
      });
    } catch {
      port = null;
      scheduleReconnect();
    }
  };

  // Fallback runtime.onMessage listener: strictly inspects broadcasts ONLY and
  // ALWAYS returns `false` without calling `sendResponse` so it never races background/offscreen!
  const onRuntimeMessage = (msg: unknown): boolean => {
    if (!disposed && isBackgroundBroadcast(msg)) {
      onBroadcast(msg);
    }
    return false;
  };

  const runtime = getChromeNamespace().runtime;
  runtime?.onMessage?.addListener(onRuntimeMessage);
  connectPort();

  return {
    dispose() {
      disposed = true;
      clearReconnect();
      runtime?.onMessage?.removeListener(onRuntimeMessage);
      if (port) {
        try {
          port.disconnect();
        } catch {
          // Ignore disconnect errors on teardown
        }
        port = null;
      }
    },
  };
}

/**
 * Requests optional loopback host permission (`http://127.0.0.1/*` or `http://localhost/*`).
 * IMPORTANT: Calls `chrome.permissions.request({ origins: [validated.origin + "/*"] })`
 * synchronously on the very first line before any `await` to preserve Chrome's transient user gesture!
 */
export async function requestLoopbackOriginPermissionOnGesture(
  validated: ApiBaseUrlValidationResult,
): Promise<boolean> {
  if (!validated.ok || !validated.isLoopback) {
    return true;
  }
  const permissions = getChromeNamespace().permissions;
  if (!permissions?.request) {
    return true;
  }

  const exactOriginPattern = `${validated.origin}/*`;
  let hostWildcardPattern = exactOriginPattern;
  try {
    const parsed = new URL(validated.origin);
    hostWildcardPattern = `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    // Keep exactOriginPattern
  }

  try {
    // Synchronous call right inside the user click handler before any await!
    const granted = await permissions.request({
      origins: [exactOriginPattern],
    });
    if (granted) return true;
  } catch {
    if (hostWildcardPattern !== exactOriginPattern) {
      try {
        const grantedHost = await permissions.request({
          origins: [hostWildcardPattern],
        });
        if (grantedHost) return true;
      } catch {
        // Fall through to contains check (e.g. --dev-loopback already in host_permissions)
      }
    }
  }

  if (permissions.contains) {
    try {
      return await permissions.contains({ origins: [hostWildcardPattern] });
    } catch {
      return false;
    }
  }
  return false;
}

export function openSafeHttpTab(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }
  const safeHref = parsed.toString();
  const tabs = getChromeNamespace().tabs;
  if (tabs?.create) {
    try {
      void tabs.create({ url: safeHref, active: true });
      return true;
    } catch {
      // Fall back to window.open
    }
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(safeHref, "_blank", "noopener,noreferrer");
    return true;
  }
  return false;
}

/**
 * Opens the Web Owner Parse Monitor Dashboard (`${apiOrigin}/monitor`) in a browser tab.
 * Validates `apiBaseUrl` (defaulting to `DEFAULT_EXTENSION_SETTINGS.apiBaseUrl`), NEVER
 * appends query params, `#hash`, or any Bearer token, and reuses an already-open
 * `/monitor` or `/monitor.html` tab for the same origin when `chrome.tabs.query` and
 * `chrome.tabs.update` are available; otherwise opens a new tab via `chrome.tabs.create`.
 * Safe no-op (`false`) on invalid URLs or outside a Chrome extension runtime.
 */
export async function openMonitorDashboardTab(
  apiBaseUrl?: string,
): Promise<boolean> {
  const validated = validateApiBaseUrl(
    apiBaseUrl || DEFAULT_EXTENSION_SETTINGS.apiBaseUrl,
  );
  if (!validated.ok) {
    return false;
  }

  const monitorUrl = `${validated.origin}/monitor`;
  const monitorHtmlUrl = `${validated.origin}/monitor.html`;
  const { tabs, windows } = getChromeNamespace();

  const findMatchingTab = (
    candidates: unknown,
    requireExplicitUrl: boolean,
  ): ChromeTabRecordLike | undefined => {
    if (!Array.isArray(candidates)) return undefined;
    return candidates.find((tab) => {
      if (typeof tab?.id !== "number" || !Number.isInteger(tab.id)) {
        return false;
      }
      if (typeof tab.url !== "string" || !tab.url) {
        return !requireExplicitUrl;
      }
      return (
        tab.url === monitorUrl ||
        tab.url === `${monitorUrl}/` ||
        tab.url === monitorHtmlUrl
      );
    });
  };

  const activateTab = async (existing: ChromeTabRecordLike): Promise<boolean> => {
    if (typeof existing.id !== "number" || !tabs?.update) return false;
    await tabs.update(existing.id, { active: true });
    if (typeof existing.windowId === "number" && windows?.update) {
      try {
        await windows.update(existing.windowId, { focused: true });
      } catch {
        // Best-effort window focus
      }
    }
    return true;
  };

  if (tabs?.query && tabs?.update) {
    try {
      const existingTabs = await tabs.query({
        url: [monitorUrl, monitorHtmlUrl],
      });
      const existing = findMatchingTab(existingTabs, false);
      if (existing) {
        return await activateTab(existing);
      }
    } catch {
      // Chrome MV3 match patterns forbid explicit ports (e.g. http://127.0.0.1:18080).
      // Retry with portless host patterns and strictly filter by exact tab.url.
      try {
        const parsedOrigin = new URL(validated.origin);
        if (parsedOrigin.port !== "") {
          const portlessOrigin = `${parsedOrigin.protocol}//${parsedOrigin.hostname}`;
          const fallbackTabs = await tabs.query({
            url: [`${portlessOrigin}/monitor`, `${portlessOrigin}/monitor.html`],
          });
          const existing = findMatchingTab(fallbackTabs, true);
          if (existing) {
            return await activateTab(existing);
          }
        }
      } catch {
        // Fall through to tabs.create
      }
    }
  }

  if (tabs?.create) {
    try {
      await tabs.create({ url: monitorUrl, active: true });
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}
