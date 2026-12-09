import {
  DEFAULT_BATCH_POOL_SPECS,
  MAX_PACER_RETRY_AFTER_SECONDS,
  RATE_LIMIT_SAFETY_MARGIN_MS,
  abortableSleep,
  type BatchRateLimitPacer,
  type BatchRateLimitPoolId,
  type PoolBucketSpec,
} from "../core/rateLimitPacer";

export const BATCH_POOL_LOCK_PREFIX = "dokitool:batch-pool:";
export const BATCH_PACER_BROADCAST_CHANNEL = "dokitool:batch-pacer:v1";
export const BATCH_PACER_STORAGE_KEY_PREFIX = "dokitool:batch-pacer:v1:";

const VALID_BATCH_POOL_IDS: ReadonlySet<string> = new Set<BatchRateLimitPoolId>([
  "parse",
  "slow_parse",
  "generic_slow",
  "youtube_ejs",
  "tiktok_finalize",
]);

const DEFAULT_WAITING_NOTIFY_DELAY_MS = 80;
const MAX_SYNC_RETRY_AFTER_SECONDS = MAX_PACER_RETRY_AFTER_SECONDS;
const MAX_SYNC_BLOCKED_WAIT_MS =
  MAX_SYNC_RETRY_AFTER_SECONDS * 1000 + RATE_LIMIT_SAFETY_MARGIN_MS;
const MAX_PERSISTED_STATE_TTL_MS = 180_000;
const MAX_PERSISTED_CLOCK_SKEW_MS = 5_000;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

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
  specs?: Readonly<Record<BatchRateLimitPoolId, PoolBucketSpec>>;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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
  /**
   * Optional Storage override for persisting minimal non-PII per-pool numeric
   * token/cooldown snapshots across late-opening or refreshed tabs (R196-01).
   * - `undefined`: auto-detect `window.localStorage` in browser windows.
   * - `null`: disable persistent pacer snapshots.
   */
  storage?: StorageLike | null;
  storageKeyPrefix?: string;
  lockPrefix?: string;
  channelName?: string;
  tabId?: string;
}

export interface PersistedPacingWaitOptions {
  signal?: AbortSignal;
  onWaitTick?: (remainingSeconds: number, poolId: BatchRateLimitPoolId) => void;
}

export interface BatchPoolCoordinator {
  withPoolLock<T>(
    poolId: BatchRateLimitPoolId,
    options: BatchPoolLockOptions,
    fn: () => Promise<T>,
  ): Promise<T>;
  /**
   * Reconciles this tab's in-memory pacer against any persisted per-pool snapshot
   * written by an earlier or refreshed tab, waiting out any active cooldown or
   * burst refill window with abortable countdown ticks before returning.
   */
  waitForPersistedPacing?(
    poolId: BatchRateLimitPoolId,
    options?: PersistedPacingWaitOptions,
  ): Promise<void>;
  /**
   * Returns the current non-mutating remaining wait time (in ms) for `poolId`
   * across both the cross-tab persisted snapshot and the local in-memory pacer.
   */
  getPoolWaitMs?(poolId: BatchRateLimitPoolId): number;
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

function resolveDefaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    const ls = window.localStorage;
    if (
      ls &&
      typeof ls.getItem === "function" &&
      typeof ls.setItem === "function" &&
      typeof ls.removeItem === "function"
    ) {
      return ls;
    }
  } catch {
    // Private browsing or blocked storage access -> degrade silently
  }
  return null;
}

interface PersistedPoolSnapshot {
  tokens: number;
  at: number;
  blockedUntil: number;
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
  const specs = options.specs ?? DEFAULT_BATCH_POOL_SPECS;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? abortableSleep;
  const lockPrefix = options.lockPrefix ?? BATCH_POOL_LOCK_PREFIX;
  const channelName = options.channelName ?? BATCH_PACER_BROADCAST_CHANNEL;
  const storageKeyPrefix =
    options.storageKeyPrefix ?? BATCH_PACER_STORAGE_KEY_PREFIX;
  const selfTabId = options.tabId ?? defaultTabId();

  const configuredWebLocks =
    options.webLocks === undefined ? resolveDefaultWebLocks() : options.webLocks;
  let webLocksDisabled = !configuredWebLocks;

  const storage: StorageLike | null =
    options.storage === undefined ? resolveDefaultStorage() : options.storage;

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

  function storageKeyFor(poolId: BatchRateLimitPoolId): string {
    return `${storageKeyPrefix}${poolId}`;
  }

  function safeRemoveStorage(poolId: BatchRateLimitPoolId): void {
    if (!storage) return;
    try {
      storage.removeItem(storageKeyFor(poolId));
    } catch {
      // Ignore storage cleanup errors
    }
  }

  function readPersistedPoolState(
    poolId: BatchRateLimitPoolId,
    nowMs: number,
  ): PersistedPoolSnapshot | null {
    if (!storage) return null;
    let raw: string | null = null;
    try {
      raw = storage.getItem(storageKeyFor(poolId));
    } catch {
      return null;
    }
    if (!raw) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      safeRemoveStorage(poolId);
      return null;
    }
    if (!parsed || typeof parsed !== "object") {
      safeRemoveStorage(poolId);
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      rec.v !== 1 ||
      typeof rec.t !== "number" ||
      !Number.isFinite(rec.t) ||
      typeof rec.a !== "number" ||
      !Number.isFinite(rec.a) ||
      typeof rec.b !== "number" ||
      !Number.isFinite(rec.b)
    ) {
      safeRemoveStorage(poolId);
      return null;
    }

    const parsedA = rec.a;
    // Discard stale (> 3 min) or future-skewed timestamps (> 5s ahead of local clock)
    if (
      parsedA > nowMs + MAX_PERSISTED_CLOCK_SKEW_MS ||
      nowMs - parsedA > MAX_PERSISTED_STATE_TTL_MS
    ) {
      safeRemoveStorage(poolId);
      return null;
    }

    const spec = specs[poolId];
    const clampedT = Math.min(spec.capacity, Math.max(0, rec.t));
    const clampedB = Math.min(
      nowMs + MAX_SYNC_BLOCKED_WAIT_MS,
      Math.max(0, rec.b),
    );
    const refilledTokens =
      clampedB > parsedA
        ? nowMs < clampedB
          ? 0
          : Math.min(
              spec.capacity,
              1 + (nowMs - clampedB) / spec.refillIntervalMs,
            )
        : Math.min(
            spec.capacity,
            Math.max(
              0,
              clampedT + Math.max(0, nowMs - parsedA) / spec.refillIntervalMs,
            ),
          );
    const activeBlockedUntil = clampedB > nowMs ? clampedB : 0;

    if (refilledTokens >= spec.capacity && activeBlockedUntil === 0) {
      safeRemoveStorage(poolId);
      return null;
    }

    return {
      tokens: refilledTokens,
      at: nowMs,
      blockedUntil: activeBlockedUntil,
    };
  }

  function persistPoolEvent(
    op: PacerSyncMessage["op"],
    poolId: BatchRateLimitPoolId,
    retryAfterSeconds?: number,
  ): void {
    if (disposed || !storage) return;
    const spec = specs[poolId];
    const nowMs = now();
    const prev = readPersistedPoolState(poolId, nowMs) ?? {
      tokens: spec.capacity,
      at: nowMs,
      blockedUntil: 0,
    };
    let nextT = prev.tokens;
    let nextB = prev.blockedUntil;
    if (op === "consume") {
      nextT = Math.max(0, prev.tokens - 1);
      nextB =
        prev.blockedUntil > nowMs
          ? Math.max(prev.blockedUntil, nowMs + spec.refillIntervalMs)
          : 0;
    } else if (op === "refund") {
      nextT = Math.min(spec.capacity, prev.tokens + 1);
      if (nextB <= nowMs) nextB = 0;
    } else if (op === "rate_limit") {
      nextT = 0;
      const waitMs =
        typeof retryAfterSeconds === "number" &&
        Number.isFinite(retryAfterSeconds) &&
        retryAfterSeconds > 0
          ? Math.min(MAX_SYNC_RETRY_AFTER_SECONDS, Math.ceil(retryAfterSeconds)) *
              1000 +
            RATE_LIMIT_SAFETY_MARGIN_MS
          : spec.refillIntervalMs;
      nextB = Math.max(prev.blockedUntil, nowMs + waitMs);
    }

    if (nextT >= spec.capacity && nextB <= nowMs) {
      safeRemoveStorage(poolId);
      return;
    }

    try {
      storage.setItem(
        storageKeyFor(poolId),
        JSON.stringify({
          v: 1,
          t: Math.round(nextT * 10_000) / 10_000,
          a: nowMs,
          b: nextB,
        }),
      );
    } catch {
      // Ignore QuotaExceededError / SecurityError and continue in-memory
    }
  }

  function computePersistedWaitMs(
    poolId: BatchRateLimitPoolId,
    snap: PersistedPoolSnapshot,
    nowMs: number,
  ): number {
    if (snap.blockedUntil > nowMs) {
      return snap.blockedUntil - nowMs;
    }
    return snap.tokens < 1
      ? Math.ceil(
          Math.max(0, (1 - snap.tokens) * specs[poolId].refillIntervalMs - 1e-9),
        )
      : 0;
  }

  function getPoolWaitMs(poolId: BatchRateLimitPoolId): number {
    if (disposed) return 0;
    const nowMs = now();
    const snap = readPersistedPoolState(poolId, nowMs);
    const persistedWaitMs = snap ? computePersistedWaitMs(poolId, snap, nowMs) : 0;
    const localWaitMs = pacer?.getWaitMs?.(poolId) ?? 0;
    return Math.max(persistedWaitMs, localWaitMs);
  }

  async function waitForPersistedPacing(
    poolId: BatchRateLimitPoolId,
    waitOptions: PersistedPacingWaitOptions = {},
  ): Promise<void> {
    if (disposed || !storage || !pacer) return;
    const signal = waitOptions.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    let waitedAny = false;
    let showCountdown = false;
    let lastReportedSec = -1;
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const nowMs = now();
      const snap = readPersistedPoolState(poolId, nowMs);
      if (!snap) return;

      const requiredWaitMs = computePersistedWaitMs(poolId, snap, nowMs);
      if (requiredWaitMs <= 0) {
        if (waitedAny) {
          // After waiting until 1 token is available on the server, trim any excess
          // fresh-tab burst tokens down to 1 so the immediately following pacer.acquire
          // leaves 0 tokens instead of letting a late-opening tab burst further.
          const excessTokens = Math.floor(pacer.peekTokens(poolId) - 1 + 0.0001);
          for (let i = 0; i < excessTokens; i++) {
            pacer.consumeToken(poolId);
          }
          return;
        }
        // Persisted snapshot has >= 1 token available now; align fresh-tab burst down
        // if another tab already spent part of this pool's burst.
        const localTokens = pacer.peekTokens(poolId);
        const deficit = Math.ceil(Math.max(0, localTokens - snap.tokens - 0.001));
        const maxSafeDeduct = Math.max(0, Math.floor(localTokens - 1 + 0.0001));
        const deduct = Math.min(deficit, maxSafeDeduct);
        for (let i = 0; i < deduct; i++) {
          pacer.consumeToken(poolId);
        }
        return;
      }

      waitedAny = true;
      if (requiredWaitMs >= 1000) {
        showCountdown = true;
      }
      if (showCountdown) {
        const remainingSec = Math.max(1, Math.ceil(requiredWaitMs / 1000));
        if (remainingSec !== lastReportedSec) {
          lastReportedSec = remainingSec;
          waitOptions.onWaitTick?.(remainingSec, poolId);
        }
        await sleep(Math.min(1000, requiredWaitMs), signal);
      } else {
        await sleep(requiredWaitMs, signal);
      }
    }
  }

  function postSync(
    op: PacerSyncMessage["op"],
    poolId: BatchRateLimitPoolId,
    retryAfterSeconds?: number,
  ): void {
    persistPoolEvent(op, poolId, retryAfterSeconds);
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
    waitForPersistedPacing,
    getPoolWaitMs,
    notifyTokenConsumed: (poolId) => postSync("consume", poolId),
    notifyTokenRefunded: (poolId) => postSync("refund", poolId),
    notifyRateLimited: (poolId, retryAfterSeconds) =>
      postSync("rate_limit", poolId, retryAfterSeconds),
    isUsingWebLocks: () => !webLocksDisabled && Boolean(configuredWebLocks),
    dispose,
  };
}
