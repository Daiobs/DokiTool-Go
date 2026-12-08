import { ref, type Ref } from "vue";
import {
  EXTENSION_VERSION_PATH,
  LATEST_EXTENSION_VERSION,
  compareSemver,
  parseExtensionVersionPayload,
  resolveEffectiveLatestExtensionVersion,
  type KnownExtensionCapability,
} from "../core/extensionRelease";
import type { ExtensionBridgeState } from "../services/extensionBridge";

export const MODAL_VERSION_CHECK_COOLDOWN_MS = 60_000 as const;
export const VISIBILITY_VERSION_CHECK_COOLDOWN_MS = 300_000 as const;
export const WEB_VERSION_CHECK_TIMEOUT_MS = 3500 as const;

export interface WebExtensionRuntimeState {
  connected: boolean;
  version: string;
  extensionId: string;
  capabilities: KnownExtensionCapability[];
  useSaveFilePicker: boolean;
}

export function createEmptyExtensionRuntimeState(): WebExtensionRuntimeState {
  return {
    connected: false,
    version: "",
    extensionId: "",
    capabilities: [],
    useSaveFilePicker: false,
  };
}

const sharedClientExtensionState = ref<WebExtensionRuntimeState>(
  createEmptyExtensionRuntimeState(),
);
const sharedClientLatestExtensionVersion = ref<string>(LATEST_EXTENSION_VERSION);

/**
 * Client-only shared reactive snapshot kept in sync with the primary browser
 * `useExtensionRuntime` instance (never populated during SSR or mocked unit tests).
 */
export function getSharedClientExtensionRuntimeState(): Readonly<
  Ref<WebExtensionRuntimeState>
> {
  return sharedClientExtensionState;
}

/**
 * Returns the latest extension SemVer observed by the primary browser
 * `useExtensionRuntime` instance, falling back to compile-time
 * `LATEST_EXTENSION_VERSION` before runtime sync completes or during SSR.
 */
export function getSharedLatestExtensionVersion(): string {
  return sharedClientLatestExtensionVersion.value || LATEST_EXTENSION_VERSION;
}

export interface UseExtensionRuntimeOptions {
  fetchImpl?: typeof fetch;
  pingImpl?: () => Promise<ExtensionBridgeState>;
  now?: () => number;
  initialSha256?: string;
  onStateChange?: (state: WebExtensionRuntimeState) => void;
}

export interface UseExtensionRuntimeReturn {
  extensionState: Ref<WebExtensionRuntimeState>;
  latestExtensionVersion: Ref<string>;
  latestExtensionSha256: Ref<string>;
  probeExtension: () => Promise<WebExtensionRuntimeState>;
  refreshLatestExtensionVersion: (opts?: {
    force?: boolean;
    cooldownMs?: number;
  }) => Promise<string>;
  scheduleIdleVersionCheck: () => void;
  dispose: () => void;
}

/**
 * Single source of truth for Web SPA extension runtime state & live
 * `/helper/extension-version.json` version synchronization.
 *
 * - Zero `setInterval` polling.
 * - Coalesces concurrent `WEB_EXT_PING` probes and version checks via in-flight
 *   Promise locks (prevents double pings on rapid `visibilitychange` + `focus`).
 * - Monotonically raises `latestExtensionVersion` only when same-origin
 *   `/helper/extension-version.json` returns a strictly newer SemVer.
 */
export function useExtensionRuntime(
  options: UseExtensionRuntimeOptions = {},
): UseExtensionRuntimeReturn {
  const nowFn = options.now ?? (() => Date.now());
  const extensionState = ref<WebExtensionRuntimeState>(
    createEmptyExtensionRuntimeState(),
  );
  const latestExtensionVersion = ref<string>(LATEST_EXTENSION_VERSION);
  const latestExtensionSha256 = ref<string>(
    typeof options.initialSha256 === "string" &&
      /^[a-f0-9]{64}$/i.test(options.initialSha256.trim())
      ? options.initialSha256.trim().toLowerCase()
      : "",
  );

  let disposed = false;
  let probeInFlight: Promise<WebExtensionRuntimeState> | null = null;
  let versionFetchInFlight: Promise<string> | null = null;
  let lastVersionCheckAt = 0;
  let versionAbortController: AbortController | null = null;
  let idleHandle: number | ReturnType<typeof setTimeout> | null = null;
  let idleUsesRic = false;
  let unsubscribeBridgeState: (() => void) | null = null;

  const isClientSingletonRuntime =
    !options.pingImpl && typeof window !== "undefined";

  const isSameState = (
    a: WebExtensionRuntimeState,
    b: WebExtensionRuntimeState,
  ): boolean =>
    a.connected === b.connected &&
    a.version === b.version &&
    a.extensionId === b.extensionId &&
    a.useSaveFilePicker === b.useSaveFilePicker &&
    a.capabilities.length === b.capabilities.length &&
    a.capabilities.every((cap, idx) => cap === b.capabilities[idx]);

  const applyState = (next: Partial<WebExtensionRuntimeState> | null | undefined) => {
    const normalized: WebExtensionRuntimeState = {
      connected: Boolean(next?.connected),
      version: typeof next?.version === "string" ? next.version : "",
      extensionId: typeof next?.extensionId === "string" ? next.extensionId : "",
      capabilities: Array.isArray(next?.capabilities)
        ? ([...next.capabilities] as KnownExtensionCapability[])
        : [],
      useSaveFilePicker: Boolean(next?.connected && next?.useSaveFilePicker),
    };
    if (isSameState(extensionState.value, normalized)) {
      if (
        isClientSingletonRuntime &&
        !isSameState(sharedClientExtensionState.value, normalized)
      ) {
        sharedClientExtensionState.value = {
          ...normalized,
          capabilities: [...normalized.capabilities],
        };
      }
      return extensionState.value;
    }
    extensionState.value = normalized;
    if (isClientSingletonRuntime) {
      sharedClientExtensionState.value = {
        ...normalized,
        capabilities: [...normalized.capabilities],
      };
    }
    options.onStateChange?.(normalized);
    return normalized;
  };

  const probeExtension = async (): Promise<WebExtensionRuntimeState> => {
    if (disposed) return extensionState.value;
    if (probeInFlight) return probeInFlight;

    probeInFlight = (async () => {
      try {
        if (options.pingImpl) {
          const state = await options.pingImpl();
          if (disposed) return extensionState.value;
          return applyState(state);
        }
        const bridge = await import("../services/extensionBridge");
        if (!disposed && !unsubscribeBridgeState) {
          unsubscribeBridgeState = bridge.subscribeExtensionBridgeState(
            (observed) => {
              if (!disposed) applyState(observed);
            },
          );
        }
        await bridge.pingInstalledExtension();
        if (disposed) return extensionState.value;
        // Reconcile against the sequence-ordered authoritative bridge snapshot
        // so an out-of-order earlier ping can never overwrite a newer disconnect,
        // reconnect, or extension upgrade notification.
        return applyState(bridge.getLatestExtensionBridgeState());
      } catch {
        if (disposed) return extensionState.value;
        return applyState(createEmptyExtensionRuntimeState());
      } finally {
        probeInFlight = null;
      }
    })();

    return probeInFlight;
  };

  const refreshLatestExtensionVersion = async (opts?: {
    force?: boolean;
    cooldownMs?: number;
  }): Promise<string> => {
    if (disposed) return latestExtensionVersion.value;
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== "function") return latestExtensionVersion.value;

    const currentOrigin =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "";
    if (!currentOrigin || !/^https?:\/\//i.test(currentOrigin)) {
      return latestExtensionVersion.value;
    }

    const cooldownMs = opts?.cooldownMs ?? MODAL_VERSION_CHECK_COOLDOWN_MS;
    const now = nowFn();
    if (
      !opts?.force &&
      lastVersionCheckAt > 0 &&
      now - lastVersionCheckAt < cooldownMs
    ) {
      return latestExtensionVersion.value;
    }
    if (versionFetchInFlight) return versionFetchInFlight;

    lastVersionCheckAt = now;
    versionFetchInFlight = (async () => {
      const controller = new AbortController();
      versionAbortController = controller;
      const timer = setTimeout(
        () => controller.abort(),
        WEB_VERSION_CHECK_TIMEOUT_MS,
      );
      try {
        const resp = await fetchFn(EXTENSION_VERSION_PATH, {
          method: "GET",
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!resp.ok) return latestExtensionVersion.value;
        if (resp.url) {
          const finalUrl = new URL(resp.url, currentOrigin);
          if (
            finalUrl.origin !== currentOrigin ||
            finalUrl.pathname !== EXTENSION_VERSION_PATH
          ) {
            return latestExtensionVersion.value;
          }
        }
        const parsed = parseExtensionVersionPayload(
          await resp.json(),
          currentOrigin,
        );
        if (!disposed && parsed) {
          const nextVersion = resolveEffectiveLatestExtensionVersion(
            latestExtensionVersion.value,
            parsed.version,
          );
          latestExtensionVersion.value = nextVersion;
          if (isClientSingletonRuntime) {
            sharedClientLatestExtensionVersion.value = nextVersion;
          }
          if (
            parsed.sha256 &&
            compareSemver(parsed.version, nextVersion) >= 0
          ) {
            latestExtensionSha256.value = parsed.sha256;
          }
        }
      } catch {
        // Silent fail-safe: retain compile-time LATEST_EXTENSION_VERSION
      } finally {
        clearTimeout(timer);
        if (versionAbortController === controller) {
          versionAbortController = null;
        }
        versionFetchInFlight = null;
      }
      return latestExtensionVersion.value;
    })();

    return versionFetchInFlight;
  };

  const scheduleIdleVersionCheck = () => {
    if (disposed || idleHandle !== null || typeof window === "undefined") return;
    const ric = (
      window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof ric === "function") {
      idleUsesRic = true;
      idleHandle = ric(
        () => {
          idleHandle = null;
          void refreshLatestExtensionVersion({ cooldownMs: 0 });
        },
        { timeout: 3000 },
      );
      return;
    }
    idleUsesRic = false;
    idleHandle = setTimeout(() => {
      idleHandle = null;
      void refreshLatestExtensionVersion({ cooldownMs: 0 });
    }, 1500);
  };

  const dispose = () => {
    disposed = true;
    unsubscribeBridgeState?.();
    unsubscribeBridgeState = null;
    versionAbortController?.abort();
    versionAbortController = null;
    if (idleHandle !== null) {
      if (idleUsesRic && typeof window !== "undefined") {
        const cic = (
          window as unknown as { cancelIdleCallback?: (id: number) => void }
        ).cancelIdleCallback;
        cic?.(idleHandle as number);
      } else {
        clearTimeout(idleHandle as ReturnType<typeof setTimeout>);
      }
      idleHandle = null;
    }
  };

  return {
    extensionState,
    latestExtensionVersion,
    latestExtensionSha256,
    probeExtension,
    refreshLatestExtensionVersion,
    scheduleIdleVersionCheck,
    dispose,
  };
}
