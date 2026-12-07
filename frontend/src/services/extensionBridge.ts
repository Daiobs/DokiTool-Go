import { syncWebSaveFilePickerPreference } from "../downloads/saveFilePicker";
import {
  DOKITOOL_EXTENSION_ID,
  WEB_BRIDGE_CAPABILITIES,
  errRpc,
  type ExtensionRpcResponse,
  type WebBridgeCapability,
  type WebExtCancelTaskData,
  type WebExtEnqueueMediaData,
  type WebExtEnqueuePayload,
  type WebExtOpenTaskFolderData,
  type WebExtParseTikTokData,
  type WebExtParseYouTubeData,
  type WebExtPingData,
  type WebExtTaskStatusData,
  type WebToExtensionRequest,
  type WebToExtensionResponseMap,
} from "../extension/protocol";

export { DOKITOOL_EXTENSION_ID };

export const EXTENSION_BRIDGE_PING_TIMEOUT_MS = 800 as const;
export const EXTENSION_BRIDGE_PING_CACHE_TTL_MS = 3000 as const;
export const EXTENSION_BRIDGE_RPC_TIMEOUT_MS = 5000 as const;
export const EXTENSION_BRIDGE_YOUTUBE_PARSE_TIMEOUT_MS = 30000 as const;
export const EXTENSION_BRIDGE_TIKTOK_PARSE_TIMEOUT_MS = 35000 as const;

const KNOWN_WEB_BRIDGE_CAPABILITIES = new Set<string>(WEB_BRIDGE_CAPABILITIES);
const PING_INVALIDATING_CODES = new Set<string>([
  "NO_CHROME_RUNTIME",
  "BRIDGE_TIMEOUT",
  "EXTENSION_UNAVAILABLE",
  "EMPTY_RESPONSE",
  "BRIDGE_ERROR",
]);

interface CachedPingEntry {
  runtime: ChromeExternalRuntimeLike;
  sendMessage: ChromeExternalRuntimeLike["sendMessage"];
  extensionId: string;
  state: ExtensionBridgeState;
  cachedAt: number;
}

let cachedPing: CachedPingEntry | null = null;
let lastNotifiedStateKey = "";
let nextBridgeRpcSeq = 0;
let latestAuthoritativeSeq = 0;
let latestLiveResponseSeq = 0;
let cacheInvalidationEpoch = 0;
const inFlightSerializedRpcLocks = new Map<string, Promise<void>>();
let latestBridgeState: ExtensionBridgeState = {
  connected: false,
  version: "",
  extensionId: "",
  capabilities: [],
  useSaveFilePicker: false,
};
const bridgeStateListeners = new Set<(state: ExtensionBridgeState) => void>();

function serializeBridgeStateKey(state: ExtensionBridgeState): string {
  return [
    state.connected ? "1" : "0",
    state.version,
    state.extensionId,
    state.useSaveFilePicker ? "1" : "0",
    state.capabilities.join(","),
  ].join("|");
}

function cloneBridgeState(state: ExtensionBridgeState): ExtensionBridgeState {
  return {
    connected: state.connected,
    version: state.version,
    extensionId: state.extensionId,
    capabilities: [...state.capabilities],
    useSaveFilePicker: state.useSaveFilePicker,
  };
}

function notifyBridgeState(state: ExtensionBridgeState): void {
  const key = serializeBridgeStateKey(state);
  if (key === lastNotifiedStateKey) return;
  lastNotifiedStateKey = key;
  for (const listener of [...bridgeStateListeners]) {
    try {
      listener(cloneBridgeState(state));
    } catch {
      // Never let a UI subscriber failure break extension RPC resolution.
    }
  }
}

function isLiveAuthenticatedBridgeResponse(
  resp: ExtensionRpcResponse<unknown>,
): boolean {
  if (resp.ok) return true;
  if (resp.code === "FORBIDDEN_ORIGIN") return false;
  if (resp.code && PING_INVALIDATING_CODES.has(resp.code)) return false;
  return true;
}

function recordLiveBridgeResponse(rpcSeq: number): void {
  if (rpcSeq > latestLiveResponseSeq) {
    latestLiveResponseSeq = rpcSeq;
  }
}

function commitAuthoritativeBridgeState(
  rpcSeq: number,
  nextState: ExtensionBridgeState,
): ExtensionBridgeState {
  // Reject stale commits whose sequence predates a newer authoritative state,
  // and reject stale disconnect commits whose sequence predates any newer live
  // authenticated RPC response (e.g. an older Ping timing out after a newer
  // business RPC already succeeded) without blocking a legitimate in-flight
  // Ping from committing its capability snapshot.
  if (
    rpcSeq < latestAuthoritativeSeq ||
    (!nextState.connected && rpcSeq < latestLiveResponseSeq)
  ) {
    return cloneBridgeState(latestBridgeState);
  }
  latestAuthoritativeSeq = rpcSeq;
  if (nextState.connected) {
    recordLiveBridgeResponse(rpcSeq);
  }
  latestBridgeState = cloneBridgeState(nextState);
  syncWebSaveFilePickerPreference(
    latestBridgeState.connected && latestBridgeState.useSaveFilePicker,
  );
  if (!latestBridgeState.connected) {
    cachedPing = null;
  }
  notifyBridgeState(latestBridgeState);
  return cloneBridgeState(latestBridgeState);
}

export function getLatestExtensionBridgeState(): ExtensionBridgeState {
  return cloneBridgeState(latestBridgeState);
}

export function subscribeExtensionBridgeState(
  listener: (state: ExtensionBridgeState) => void,
): () => void {
  bridgeStateListeners.add(listener);
  return () => {
    bridgeStateListeners.delete(listener);
  };
}

export function invalidateExtensionPingCache(): void {
  cacheInvalidationEpoch += 1;
  cachedPing = null;
}

export interface ExtensionBridgeState {
  connected: boolean;
  version: string;
  extensionId: string;
  capabilities: WebBridgeCapability[];
  useSaveFilePicker: boolean;
}

export const DISCONNECTED_EXTENSION_STATE: Readonly<ExtensionBridgeState> =
  Object.freeze({
    connected: false,
    version: "",
    extensionId: "",
    capabilities: [],
    useSaveFilePicker: false,
  });

interface ChromeExternalRuntimeLike {
  lastError?: { message?: string };
  sendMessage?: (
    extensionId: string,
    message: unknown,
    callback?: (response: unknown) => void,
  ) => Promise<unknown> | void;
}

function getChromeExternalRuntime(): ChromeExternalRuntimeLike | null {
  const g = globalThis as unknown as {
    chrome?: { runtime?: ChromeExternalRuntimeLike };
  };
  const runtime = g.chrome?.runtime;
  if (!runtime || typeof runtime.sendMessage !== "function") {
    return null;
  }
  return runtime;
}

async function waitForSerializedRpcSlot(
  slotKey: string,
  signal?: AbortSignal,
  onWaiting?: () => void,
): Promise<boolean> {
  while (true) {
    if (signal?.aborted) return false;
    const prev = inFlightSerializedRpcLocks.get(slotKey);
    if (!prev) return true;
    onWaiting?.();
    let onAbort: (() => void) | null = null;
    try {
      const aborted = await new Promise<boolean>((resolve) => {
        if (signal?.aborted) {
          resolve(true);
          return;
        }
        onAbort = () => resolve(true);
        signal?.addEventListener("abort", onAbort, { once: true });
        prev.then(
          () => resolve(false),
          () => resolve(false),
        );
      });
      if (aborted || signal?.aborted) return false;
    } finally {
      if (onAbort) {
        signal?.removeEventListener("abort", onAbort);
      }
    }
  }
}

async function sendExternalExtensionMessageWithSeq<
  T extends WebToExtensionRequest["type"],
>(
  request: Extract<WebToExtensionRequest, { type: T }>,
  options?: {
    timeoutMs?: number;
    extensionId?: string;
    signal?: AbortSignal;
    onTransportSettled?: () => void;
  },
): Promise<{
  response: ExtensionRpcResponse<WebToExtensionResponseMap[T]>;
  rpcSeq: number;
}> {
  const rpcSeq = ++nextBridgeRpcSeq;
  if (options?.signal?.aborted) {
    options.onTransportSettled?.();
    return {
      response: errRpc("已取消扩展解析", { code: "ABORTED" }),
      rpcSeq,
    };
  }
  const runtime = getChromeExternalRuntime();
  if (!runtime?.sendMessage) {
    options?.onTransportSettled?.();
    commitAuthoritativeBridgeState(rpcSeq, DISCONNECTED_EXTENSION_STATE);
    return {
      response: errRpc("未检测到 Chrome 扩展运行环境", {
        code: "NO_CHROME_RUNTIME",
      }),
      rpcSeq,
    };
  }

  const extensionId = options?.extensionId || DOKITOOL_EXTENSION_ID;
  const timeoutMs = Math.max(
    50,
    options?.timeoutMs ?? EXTENSION_BRIDGE_RPC_TIMEOUT_MS,
  );
  const signal = options?.signal;

  const response = await new Promise<
    ExtensionRpcResponse<WebToExtensionResponseMap[T]>
  >((resolve) => {
    let callerSettled = false;
    let transportSettled = false;
    const markTransportSettled = () => {
      if (transportSettled) return;
      transportSettled = true;
      clearTimeout(timer);
      options?.onTransportSettled?.();
    };
    const cleanupAbort = () => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }
    };
    const finish = (
      resp: ExtensionRpcResponse<WebToExtensionResponseMap[T]>,
    ) => {
      markTransportSettled();
      cleanupAbort();
      if (!resp.ok && resp.code && PING_INVALIDATING_CODES.has(resp.code)) {
        commitAuthoritativeBridgeState(rpcSeq, DISCONNECTED_EXTENSION_STATE);
      } else if (isLiveAuthenticatedBridgeResponse(resp)) {
        recordLiveBridgeResponse(rpcSeq);
      }
      if (callerSettled) return;
      callerSettled = true;
      resolve(resp);
    };
    const handleAbort = () => {
      cleanupAbort();
      if (callerSettled) return;
      callerSettled = true;
      // Only unref the background settle watchdog AFTER the caller has aborted so
      // active timeout tests stay ref'd while awaiting, yet cancelled background
      // watchers never keep the Node event loop alive.
      (timer as { unref?: () => void })?.unref?.();
      // Do NOT invalidate bridge state or prematurely release transport lock:
      // the underlying Chrome extension RPC may still be finishing its finalize
      // call in the background, and markTransportSettled() will fire once it settles
      // or times out.
      resolve(errRpc("已取消扩展解析", { code: "ABORTED" }));
    };

    const timer = setTimeout(() => {
      finish(errRpc("连接 Chrome 扩展超时", { code: "BRIDGE_TIMEOUT" }));
    }, timeoutMs);

    if (signal) {
      signal.addEventListener("abort", handleAbort, { once: true });
      if (signal.aborted) {
        handleAbort();
        markTransportSettled();
        return;
      }
    }

    const normalizeRawResponse = (raw: unknown) => {
      if (
        raw &&
        typeof raw === "object" &&
        typeof (raw as { ok?: unknown }).ok === "boolean"
      ) {
        finish(raw as ExtensionRpcResponse<WebToExtensionResponseMap[T]>);
        return;
      }
      finish(
        errRpc("Chrome 扩展未返回有效响应", { code: "EMPTY_RESPONSE" }),
      );
    };

    try {
      const maybePromise = runtime.sendMessage!(
        extensionId,
        request,
        (rawResp) => {
          const lastErr = runtime.lastError;
          if (lastErr) {
            finish(
              errRpc(lastErr.message || "无法连接到 Chrome 扩展", {
                code: "EXTENSION_UNAVAILABLE",
              }),
            );
            return;
          }
          normalizeRawResponse(rawResp);
        },
      );
      if (
        maybePromise &&
        typeof (maybePromise as Promise<unknown>).then === "function"
      ) {
        (maybePromise as Promise<unknown>).then(
          (val) => normalizeRawResponse(val),
          (err) =>
            finish(
              errRpc(
                err instanceof Error && err.message
                  ? err.message
                  : "与 Chrome 扩展通信失败",
                { code: "EXTENSION_UNAVAILABLE" },
              ),
            ),
        );
      }
    } catch (err) {
      finish(
        errRpc(
          err instanceof Error && err.message
            ? err.message
            : "调用 Chrome 扩展失败",
          { code: "BRIDGE_ERROR" },
        ),
      );
    }
  });

  return { response, rpcSeq };
}

export async function sendExternalExtensionMessage<
  T extends WebToExtensionRequest["type"],
>(
  request: Extract<WebToExtensionRequest, { type: T }>,
  options?: {
    timeoutMs?: number;
    extensionId?: string;
    signal?: AbortSignal;
  },
): Promise<ExtensionRpcResponse<WebToExtensionResponseMap[T]>> {
  const { response } = await sendExternalExtensionMessageWithSeq(
    request,
    options,
  );
  return response;
}

async function sendSerializedExtensionParse<
  T extends "WEB_EXT_PARSE_YOUTUBE" | "WEB_EXT_PARSE_TIKTOK",
>(
  request: Extract<WebToExtensionRequest, { type: T }>,
  options?: {
    timeoutMs?: number;
    extensionId?: string;
    signal?: AbortSignal;
    onWaitingPreviousCancel?: () => void;
  },
): Promise<ExtensionRpcResponse<WebToExtensionResponseMap[T]>> {
  const slotKey: string = (request as { type: T }).type;
  const acquired = await waitForSerializedRpcSlot(
    slotKey,
    options?.signal,
    options?.onWaitingPreviousCancel,
  );
  if (!acquired || options?.signal?.aborted) {
    return errRpc("已取消扩展解析", { code: "ABORTED" });
  }
  let releaseLock!: () => void;
  const lockPromise = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  inFlightSerializedRpcLocks.set(slotKey, lockPromise);
  const onTransportSettled = () => {
    if (inFlightSerializedRpcLocks.get(slotKey) === lockPromise) {
      inFlightSerializedRpcLocks.delete(slotKey);
    }
    releaseLock();
  };
  try {
    const { response } = await sendExternalExtensionMessageWithSeq(request, {
      timeoutMs: options?.timeoutMs,
      extensionId: options?.extensionId,
      signal: options?.signal,
      onTransportSettled,
    });
    return response;
  } catch (err) {
    onTransportSettled();
    throw err;
  }
}

export async function pingInstalledExtension(options?: {
  timeoutMs?: number;
  extensionId?: string;
  force?: boolean;
  cacheTtlMs?: number;
  signal?: AbortSignal;
}): Promise<ExtensionBridgeState> {
  if (options?.signal?.aborted) {
    return cloneBridgeState(latestBridgeState);
  }
  const runtime = getChromeExternalRuntime();
  const targetExtensionId = options?.extensionId || DOKITOOL_EXTENSION_ID;
  const cacheTtlMs =
    !options?.force && typeof options?.cacheTtlMs === "number" && options.cacheTtlMs > 0
      ? options.cacheTtlMs
      : 0;
  const now = Date.now();
  if (
    cacheTtlMs > 0 &&
    runtime &&
    cachedPing &&
    cachedPing.runtime === runtime &&
    cachedPing.sendMessage === runtime.sendMessage &&
    cachedPing.extensionId === targetExtensionId &&
    now - cachedPing.cachedAt < cacheTtlMs
  ) {
    return cloneBridgeState(cachedPing.state);
  }

  const invalidationAtStart = cacheInvalidationEpoch;
  const { response: resp, rpcSeq } = await sendExternalExtensionMessageWithSeq(
    { type: "WEB_EXT_PING" },
    {
      timeoutMs: options?.timeoutMs ?? EXTENSION_BRIDGE_PING_TIMEOUT_MS,
      extensionId: options?.extensionId,
      signal: options?.signal,
    },
  );

  // Drop stale out-of-order ping responses or caller-aborted pings without
  // mutating authoritative connected bridge state.
  if ((!resp.ok && resp.code === "ABORTED") || rpcSeq < latestAuthoritativeSeq) {
    return cloneBridgeState(latestBridgeState);
  }

  if (!resp.ok) {
    return commitAuthoritativeBridgeState(rpcSeq, DISCONNECTED_EXTENSION_STATE);
  }

  const data = resp.data as WebExtPingData | undefined;
  const capabilities = Array.isArray(data?.capabilities)
    ? data.capabilities.filter((cap): cap is WebBridgeCapability =>
        KNOWN_WEB_BRIDGE_CAPABILITIES.has(cap),
      )
    : [];
  const useSaveFilePicker = data?.useSaveFilePicker === true;

  const state: ExtensionBridgeState = {
    connected: true,
    version: typeof data?.version === "string" ? data.version : "",
    extensionId:
      typeof data?.extensionId === "string" && data.extensionId
        ? data.extensionId
        : targetExtensionId,
    capabilities,
    useSaveFilePicker,
  };
  if (runtime && cacheInvalidationEpoch === invalidationAtStart) {
    cachedPing = {
      runtime,
      sendMessage: runtime.sendMessage,
      extensionId: targetExtensionId,
      state: cloneBridgeState(state),
      cachedAt: Date.now(),
    };
  }
  return commitAuthoritativeBridgeState(rpcSeq, state);
}

export async function parseYouTubeViaExtension(
  videoId: string,
  options?: {
    locale?: "zh-CN" | "en";
    timeoutMs?: number;
    extensionId?: string;
    signal?: AbortSignal;
    onWaitingPreviousCancel?: () => void;
  },
): Promise<ExtensionRpcResponse<WebExtParseYouTubeData>> {
  return sendSerializedExtensionParse(
    {
      type: "WEB_EXT_PARSE_YOUTUBE",
      videoId,
      ...(options?.locale ? { locale: options.locale } : {}),
    },
    {
      timeoutMs: options?.timeoutMs ?? EXTENSION_BRIDGE_YOUTUBE_PARSE_TIMEOUT_MS,
      extensionId: options?.extensionId,
      signal: options?.signal,
      onWaitingPreviousCancel: options?.onWaitingPreviousCancel,
    },
  );
}

export async function parseTikTokViaExtension(
  url: string,
  options?: {
    locale?: "zh-CN" | "en";
    timeoutMs?: number;
    extensionId?: string;
    signal?: AbortSignal;
    onWaitingPreviousCancel?: () => void;
  },
): Promise<ExtensionRpcResponse<WebExtParseTikTokData>> {
  return sendSerializedExtensionParse(
    {
      type: "WEB_EXT_PARSE_TIKTOK",
      url,
      ...(options?.locale ? { locale: options.locale } : {}),
    },
    {
      timeoutMs: options?.timeoutMs ?? EXTENSION_BRIDGE_TIKTOK_PARSE_TIMEOUT_MS,
      extensionId: options?.extensionId,
      signal: options?.signal,
      onWaitingPreviousCancel: options?.onWaitingPreviousCancel,
    },
  );
}

export async function enqueueMediaViaExtension(
  payload: WebExtEnqueuePayload,
  options?: {
    timeoutMs?: number;
    extensionId?: string;
  },
): Promise<ExtensionRpcResponse<WebExtEnqueueMediaData>> {
  return sendExternalExtensionMessage(
    {
      type: "WEB_EXT_ENQUEUE_MEDIA",
      payload,
    },
    options,
  );
}

export async function getExtensionTaskStatus(
  taskId: string,
  options?: {
    timeoutMs?: number;
    extensionId?: string;
  },
): Promise<ExtensionRpcResponse<WebExtTaskStatusData>> {
  return sendExternalExtensionMessage(
    {
      type: "WEB_EXT_GET_TASK_STATUS",
      taskId,
    },
    options,
  );
}

export async function cancelExtensionTask(
  taskId: string,
  options?: {
    timeoutMs?: number;
    extensionId?: string;
  },
): Promise<ExtensionRpcResponse<WebExtCancelTaskData>> {
  return sendExternalExtensionMessage(
    {
      type: "WEB_EXT_CANCEL_TASK",
      taskId,
    },
    options,
  );
}

export async function openExtensionTaskFolder(
  taskId: string,
  options?: {
    timeoutMs?: number;
    extensionId?: string;
  },
): Promise<ExtensionRpcResponse<WebExtOpenTaskFolderData>> {
  return sendExternalExtensionMessage(
    {
      type: "WEB_EXT_OPEN_TASK_FOLDER",
      taskId,
    },
    options,
  );
}

export function hasExtensionCapability(
  state: ExtensionBridgeState | null | undefined,
  capability: WebBridgeCapability,
): boolean {
  return Boolean(state?.connected && state.capabilities.includes(capability));
}
