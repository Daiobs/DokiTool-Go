import type {
  BatchRateLimitPacer,
  BatchRateLimitPoolId,
} from "../core/rateLimitPacer";

export const BATCH_POOL_LOCK_PREFIX = "dokitool:batch-pool:";
export const BATCH_PACER_BROADCAST_CHANNEL = "dokitool:batch-pacer:v1";

const VALID_BATCH_POOL_IDS: ReadonlySet<string> = new Set<BatchRateLimitPoolId>([
  "parse",
  "slow_parse",
  "generic_slow",
  "youtube_ejs",
  "tiktok_finalize",
]);

const DEFAULT_WAITING_NOTIFY_DELAY_MS = 80;
const MAX_SYNC_RETRY_AFTER_SECONDS = 120;

export interface WebLockManagerLike {
  request<T>(
    name: string,
    options: { signal?: AbortSignal },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface BatchPoolLockOptions {
  signal?: AbortSignal;
  onWaitingForLock?: () => void;
  waitingNotifyDelayMs?: number;
}

export interface BatchPoolCoordinatorOptions {
  pacer?: BatchRateLimitPacer;
  /**
   * Optional Web Locks implementation override.
   * - `undefined`: auto-detect `navigator.locks` when available.
   * - `null`: force in-tab FIFO fallback mutex (useful for isolated tests).
   */
  webLocks?: WebLockManagerLike | null;
  /**
   * Optional BroadcastChannel factory override for cross-tab pacer sync.
   * - `undefined`: auto-enable in browser windows (`typeof window !== "undefined"`).
   * - `null`: disable BroadcastChannel sync.
   */
  createBroadcastChannel?: ((name: string) => BroadcastChannelLike | null) | null;
  lockPrefix?: string;
  channelName?: string;
  tabId?: string;
}

export interface BatchPoolCoordinator {
  withPoolLock<T>(
    poolId: BatchRateLimitPoolId,
    options: BatchPoolLockOptions,
    fn: () => Promise<T>,
  ): Promise<T>;
  notifyTokenConsumed(poolId: BatchRateLimitPoolId): void;
  notifyTokenRefunded(poolId: BatchRateLimitPoolId): void;
  notifyRateLimited(
    poolId: BatchRateLimitPoolId,
    retryAfterSeconds?: number,
  ): void;
  isUsingWebLocks(): boolean;
  dispose(): void;
}

interface LocalWaiter {
  canceled: boolean;
  grant: () => void;
}

interface LocalPoolQueue {
  held: boolean;
  waiters: LocalWaiter[];
}

interface PacerSyncMessage {
  v: 1;
  tabId: string;
  op: "consume" | "refund" | "rate_limit";
  poolId: BatchRateLimitPoolId;
  retryAfterSeconds?: number;
}

function createAbortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException("Aborted", "AbortError");
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (
    error &&
    typeof error === "object" &&
    ((error as { name?: unknown }).name === "AbortError" ||
      (error as { code?: unknown }).code === "ABORTED")
  ) {
    return true;
  }
  return false;
}

function defaultTabId(): string {
  try {
    if (
      typeof crypto !== "undefined" &&
      typeof crypto.randomUUID === "function"
    ) {
      return crypto.randomUUID();
    }
  } catch {
    // Fall back to timestamp + Math.random when crypto.randomUUID is unavailable
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function resolveDefaultWebLocks(): WebLockManagerLike | null {
  if (
    typeof navigator !== "undefined" &&
    navigator.locks &&
    typeof navigator.locks.request === "function"
  ) {
    return navigator.locks as unknown as WebLockManagerLike;
  }
  return null;
}

function createDefaultBroadcastChannel(
  name: string,
): BroadcastChannelLike | null {
  if (
    typeof window === "undefined" ||
    typeof BroadcastChannel !== "function"
  ) {
    return null;
  }
  try {
    return new BroadcastChannel(name) as unknown as BroadcastChannelLike;
  } catch {
    return null;
  }
}

/**
 * Coordinates per-pool exclusive leases (`ClientConcurrency = 1` per backend admission pool)
 * and lightweight cross-tab token-bucket synchronization across same-origin tabs.
 *
 * Guarantees:
 * - Cross-tab exclusive serialization per pool via `navigator.locks` (auto-released by
 *   Chromium immediately if a holder tab crashes or closes), with transparent fallback to
 *   an abortable in-tab FIFO mutex if Web Locks is unsupported or throws `SecurityError`.
 * - Non-nested lease discipline: callers acquire a single pool lock per backend phase and
 *   release it in `finally` before transitioning to any fallback pool (zero AB/BA deadlock).
 * - Minimal non-PII `BroadcastChannel` pacer events (`consume` / `refund` / `rate_limit`)
 *   so simultaneous tabs sharing one IP avoid burst-exhaustion 429s while honoring cache refunds.
 */
export function createBatchPoolCoordinator(
  options: BatchPoolCoordinatorOptions = {},
): BatchPoolCoordinator {
  const pacer = options.pacer;
  const lockPrefix = options.lockPrefix ?? BATCH_POOL_LOCK_PREFIX;
  const channelName = options.channelName ?? BATCH_PACER_BROADCAST_CHANNEL;
  const selfTabId = options.tabId ?? defaultTabId();

  const configuredWebLocks =
    options.webLocks === undefined ? resolveDefaultWebLocks() : options.webLocks;
  let webLocksDisabled = !configuredWebLocks;

  let channel: BroadcastChannelLike | null = null;
  if (options.createBroadcastChannel !== null) {
    const factory =
      options.createBroadcastChannel ?? createDefaultBroadcastChannel;
    try {
      channel = factory(channelName);
    } catch {
      channel = null;
    }
  }

  let disposed = false;
  const localQueues = new Map<BatchRateLimitPoolId, LocalPoolQueue>();
  const pendingWaitTimers = new Set<ReturnType<typeof setTimeout>>();

  if (channel) {
    channel.onmessage = (event) => {
      if (disposed || !pacer) return;
      const raw = event?.data;
      if (!raw || typeof raw !== "object") return;
      const msg = raw as Record<string, unknown>;
      if (msg.v !== 1 || msg.tabId === selfTabId) return;
      if (
        typeof msg.poolId !== "string" ||
        !VALID_BATCH_POOL_IDS.has(msg.poolId)
      ) {
        return;
      }
      const poolId = msg.poolId as BatchRateLimitPoolId;
      if (msg.op === "consume") {
        pacer.consumeToken(poolId);
      } else if (msg.op === "refund") {
        pacer.refundToken(poolId);
      } else if (msg.op === "rate_limit") {
        const rawSec = msg.retryAfterSeconds;
        const retrySec =
          typeof rawSec === "number" &&
          Number.isFinite(rawSec) &&
          rawSec > 0
            ? Math.min(MAX_SYNC_RETRY_AFTER_SECONDS, Math.ceil(rawSec))
            : undefined;
        pacer.recordRateLimit(poolId, retrySec);
      }
    };
  }

  function postSync(
    op: PacerSyncMessage["op"],
    poolId: BatchRateLimitPoolId,
    retryAfterSeconds?: number,
  ): void {
    if (disposed || !channel) return;
    const payload: PacerSyncMessage = {
      v: 1,
      tabId: selfTabId,
      op,
      poolId,
      ...(typeof retryAfterSeconds === "number" &&
      Number.isFinite(retryAfterSeconds) &&
      retryAfterSeconds > 0
        ? {
            retryAfterSeconds: Math.min(
              MAX_SYNC_RETRY_AFTER_SECONDS,
              Math.ceil(retryAfterSeconds),
            ),
          }
        : {}),
    };
    try {
      channel.postMessage(payload);
    } catch {
      // Ignore post failures if channel was closed or restricted
    }
  }

  function armWaitNotice(
    lockOptions: BatchPoolLockOptions,
  ): () => void {
    if (!lockOptions.onWaitingForLock) return () => {};
    const delayMs = Math.max(
      0,
      lockOptions.waitingNotifyDelayMs ?? DEFAULT_WAITING_NOTIFY_DELAY_MS,
    );
    const timer = setTimeout(() => {
      pendingWaitTimers.delete(timer);
      if (!disposed && !lockOptions.signal?.aborted) {
        lockOptions.onWaitingForLock?.();
      }
    }, delayMs);
    pendingWaitTimers.add(timer);
    return () => {
      if (pendingWaitTimers.delete(timer)) {
        clearTimeout(timer);
      }
    };
  }

  function pumpLocalQueue(poolId: BatchRateLimitPoolId): void {
    const queue = localQueues.get(poolId);
    if (!queue || queue.held) return;
    while (queue.waiters.length > 0) {
      const next = queue.waiters.shift()!;
      if (next.canceled) continue;
      queue.held = true;
      next.grant();
      return;
    }
    localQueues.delete(poolId);
  }

  async function withLocalPoolLock<T>(
    poolId: BatchRateLimitPoolId,
    lockOptions: BatchPoolLockOptions,
    fn: () => Promise<T>,
  ): Promise<T> {
    const signal = lockOptions.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    let queue = localQueues.get(poolId);
    if (!queue) {
      queue = { held: false, waiters: [] };
      localQueues.set(poolId, queue);
    }

    if (!queue.held) {
      queue.held = true;
    } else {
      const cancelWaitNotice = armWaitNotice(lockOptions);
      try {
        await new Promise<void>((resolve, reject) => {
          const waiter: LocalWaiter = {
            canceled: false,
            grant: () => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            },
          };
          const onAbort = () => {
            if (waiter.canceled) return;
            waiter.canceled = true;
            const idx = queue!.waiters.indexOf(waiter);
            if (idx >= 0) queue!.waiters.splice(idx, 1);
            if (!queue!.held && queue!.waiters.length === 0) {
              localQueues.delete(poolId);
            }
            reject(createAbortError(signal));
          };
          queue!.waiters.push(waiter);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      } finally {
        cancelWaitNotice();
      }
    }

    try {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      return await fn();
    } finally {
      const current = localQueues.get(poolId);
      if (current) {
        current.held = false;
        pumpLocalQueue(poolId);
      }
    }
  }

  async function withPoolLock<T>(
    poolId: BatchRateLimitPoolId,
    lockOptions: BatchPoolLockOptions,
    fn: () => Promise<T>,
  ): Promise<T> {
    const signal = lockOptions.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    if (!webLocksDisabled && configuredWebLocks) {
      const lockName = `${lockPrefix}${poolId}`;
      const cancelWaitNotice = armWaitNotice(lockOptions);
      let callbackEntered = false;
      try {
        const reqOpts = signal ? { signal } : {};
        return await configuredWebLocks.request(lockName, reqOpts, async () => {
          callbackEntered = true;
          cancelWaitNotice();
          if (signal?.aborted) {
            throw createAbortError(signal);
          }
          return await fn();
        });
      } catch (err) {
        cancelWaitNotice();
        if (callbackEntered || isAbortLikeError(err, signal)) {
          throw err;
        }
        // Web Locks unavailable / blocked by origin policy (e.g. SecurityError in sandboxed/opaque origin):
        // degrade permanently for this instance to the abortable in-tab FIFO mutex.
        webLocksDisabled = true;
        return withLocalPoolLock(poolId, lockOptions, fn);
      }
    }

    return withLocalPoolLock(poolId, lockOptions, fn);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const timer of pendingWaitTimers) {
      clearTimeout(timer);
    }
    pendingWaitTimers.clear();
    if (channel) {
      try {
        channel.onmessage = null;
        channel.close();
      } catch {
        // Ignore close errors
      }
      channel = null;
    }
  }

  return {
    withPoolLock,
    notifyTokenConsumed: (poolId) => postSync("consume", poolId),
    notifyTokenRefunded: (poolId) => postSync("refund", poolId),
    notifyRateLimited: (poolId, retryAfterSeconds) =>
      postSync("rate_limit", poolId, retryAfterSeconds),
    isUsingWebLocks: () => !webLocksDisabled && Boolean(configuredWebLocks),
    dispose,
  };
}
