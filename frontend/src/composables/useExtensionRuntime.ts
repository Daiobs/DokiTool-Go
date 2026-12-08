import { ref, type Ref } from "vue";
import {
  EXTENSION_VERSION_PATH,
  LATEST_EXTENSION_VERSION,
  createCompiledDownloadableExtensionRelease,
  parseExtensionVersionPayload,
  resolveDownloadableExtensionRelease,
  type DownloadableExtensionRelease,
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
  initialVersion?: string;
  initialSha256?: string;
  initialZipBytes?: number | null;
  onStateChange?: (state: WebExtensionRuntimeState) => void;
}

export interface UseExtensionRuntimeReturn {
  extensionState: Ref<WebExtensionRuntimeState>;
  downloadableRelease: Ref<DownloadableExtensionRelease>;
  latestExtensionVersion: Ref<string>;
  latestExtensionSha256: Ref<string>;
  latestExtensionZipBytes: Ref<number | null>;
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
 * `/helper/extension-version.json` downloadable-release synchronization.
 *
 * Strictly separates three states:
 * 1. `downloadableRelease` (synced bidirectionally — both upgrade AND rollback —
 *    atomically from same-origin `/helper/extension-version.json`, binding
 *    `version`, `downloadUrl`, `filename`, `sha256`, and `sizeBytes`).
 * 2. `extensionState` (user's installed extension observed via `WEB_EXT_PING`;
 *    never mutated by `/helper/extension-version.json`).
 * 3. Upgrade/capability relation computed downstream via
 *    `evaluateExtensionVersionRelation` so a rolled-back server (`0.1.13`)
 *    never prompts a user running `0.1.14` to downgrade.
 *
 * - Zero `setInterval` polling.
 * - Coalesces concurrent `WEB_EXT_PING` probes and version checks via in-flight
 *   Promise locks (prevents double pings on rapid `visibilitychange` + `focus`).
 */
export function useExtensionRuntime(
  options: UseExtensionRuntimeOptions = {},
): UseExtensionRuntimeReturn {
  const nowFn = options.now ?? (() => Date.now());
  const extensionState = ref<WebExtensionRuntimeState>(
    createEmptyExtensionRuntimeState(),
  );
  const initialRelease = createCompiledDownloadableExtensionRelease({
    version: options.initialVersion,
    sha256: options.initialSha256,
    sizeBytes: options.initialZipBytes,
  });
  const downloadableRelease = ref<DownloadableExtensionRelease>(initialRelease);
  const latestExtensionVersion = ref<string>(initialRelease.version);
  const latestExtensionSha256 = ref<string>(initialRelease.sha256);
  const latestExtensionZipBytes = ref<number | null>(initialRelease.sizeBytes);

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
          lastVersionCheckAt = nowFn();
          const nextRelease = resolveDownloadableExtensionRelease(
            downloadableRelease.value,
            parsed,
          );
          downloadableRelease.value = nextRelease;
          latestExtensionVersion.value = nextRelease.version;
          latestExtensionSha256.value = nextRelease.sha256;
          latestExtensionZipBytes.value = nextRelease.sizeBytes;
          if (isClientSingletonRuntime) {
            sharedClientLatestExtensionVersion.value = nextRelease.version;
          }
        }
      } catch {
        // Silent fail-safe: retain previous downloadableRelease without locking
        // cooldown so the next modal open / visibility return retries cleanly.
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
    downloadableRelease,
    latestExtensionVersion,
    latestExtensionSha256,
    latestExtensionZipBytes,
    probeExtension,
    refreshLatestExtensionVersion,
    scheduleIdleVersionCheck,
    dispose,
  };
}
