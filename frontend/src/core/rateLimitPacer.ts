/**
 * Client-side 5-pool adaptive rate-limit pacer mirroring DokiTool Go's anonymous
 * admission pools (`backend/internal/api/admission_config.go` & `platform_traits.go`).
 *
 * Design goals:
 * - Never weaken or bypass server rate limits — instead proactively pace batch items
 *   per admission compartment so an 8-link batch finishes cleanly with 0 anonymous 429s.
 * - Refund the consumed token immediately when `X-DokiTool-Cache: hit` confirms the
 *   server served from the cheap `Catalog` pool, avoiding unnecessary 5s idle waits.
 * - Synchronize dynamically when an external tab/device triggers a real HTTP `429`
 *   by honoring `Retry-After`.
 */

export type BatchRateLimitPoolId =
  | "parse"
  | "slow_parse"
  | "generic_slow"
  | "youtube_ejs"
  | "tiktok_finalize";

export interface PoolBucketSpec {
  readonly capacity: number;
  readonly refillIntervalMs: number;
}

export const MAX_PACER_RETRY_AFTER_SECONDS = 120;
export const RATE_LIMIT_SAFETY_MARGIN_MS = 250;

export const DEFAULT_BATCH_POOL_SPECS: Readonly<
  Record<BatchRateLimitPoolId, PoolBucketSpec>
> = Object.freeze({
  // Fast pure-Go platforms: ClientBurst=4, 12 req/min (5.0s/token + 200ms margin)
  parse: Object.freeze({ capacity: 4, refillIntervalMs: 5200 }),
  // Social slow pool (x, instagram, facebook, tumblr): ClientBurst=4, 12 req/min
  slow_parse: Object.freeze({ capacity: 4, refillIntervalMs: 5200 }),
  // Tier-2 named generic yt-dlp: ClientBurst=3, 6 req/min (10.0s/token + 200ms margin)
  generic_slow: Object.freeze({ capacity: 3, refillIntervalMs: 10200 }),
  // Extension cooperative YouTube finalize: ClientBurst=4, 12 req/min (no cache fast path)
  youtube_ejs: Object.freeze({ capacity: 4, refillIntervalMs: 5200 }),
  // Extension cooperative TikTok finalize: ClientBurst=4, 12 req/min (no cache fast path)
  tiktok_finalize: Object.freeze({ capacity: 4, refillIntervalMs: 5200 }),
});

// Mirrors `slowEngine: true` in `backend/internal/api/platform_traits.go` (excluding youtube)
const SOCIAL_SLOW_PLATFORM_IDS: ReadonlySet<string> = new Set([
  "x",
  "instagram",
  "facebook",
  "tumblr",
]);

export function classifyBatchRateLimitPool(params: {
  platform: string;
  isGeneric?: boolean;
  viaYouTubeExtension?: boolean;
  viaTikTokExtension?: boolean;
}): BatchRateLimitPoolId {
  if (params.viaYouTubeExtension) return "youtube_ejs";
  if (params.viaTikTokExtension) return "tiktok_finalize";
  if (params.isGeneric || params.platform === "generic") return "generic_slow";
  const normalized = String(params.platform || "")
    .trim()
    .toLowerCase();
  // Standard `/api/parse` treats YouTube as `slowEngine: true` (`slow_parse`);
  // only cooperative extension finalize hits the dedicated `youtube_ejs` pool.
  if (normalized === "youtube" || SOCIAL_SLOW_PLATFORM_IDS.has(normalized)) {
    return "slow_parse";
  }
  return "parse";
}

export interface RateLimitPacerOptions {
  specs?: Readonly<Record<BatchRateLimitPoolId, PoolBucketSpec>>;
  interItemGapMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface AcquireSlotOptions {
  signal?: AbortSignal;
  onWaitTick?: (remainingSeconds: number, poolId: BatchRateLimitPoolId) => void;
}

export interface BatchRateLimitPacer {
  acquire(
    poolId: BatchRateLimitPoolId,
    options?: AcquireSlotOptions,
  ): Promise<{ waitedMs: number }>;
  getWaitMs?(poolId: BatchRateLimitPoolId): number;
  waitForCooldown?(
    poolId: BatchRateLimitPoolId,
    options?: AcquireSlotOptions,
  ): Promise<{ waitedMs: number }>;
  consumeToken(poolId: BatchRateLimitPoolId): void;
  refundToken(poolId: BatchRateLimitPoolId): void;
  recordRateLimit(poolId: BatchRateLimitPoolId, retryAfterSeconds?: number): void;
  peekTokens(poolId: BatchRateLimitPoolId): number;
  reset(): void;
}

interface PoolBucketState {
  tokens: number;
  lastRefillAt: number;
  blockedUntil: number;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  const abortErr = () =>
    signal?.reason ?? new DOMException("Aborted", "AbortError");
  if (signal?.aborted) return Promise.reject(abortErr());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortErr());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createRateLimitPacer(
  options: RateLimitPacerOptions = {},
): BatchRateLimitPacer {
  const specs = options.specs ?? DEFAULT_BATCH_POOL_SPECS;
  const interItemGapMs = Math.max(0, options.interItemGapMs ?? 150);
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? abortableSleep;

  const buckets = new Map<BatchRateLimitPoolId, PoolBucketState>();
  let lastDispatchAt = 0;

  function getBucket(poolId: BatchRateLimitPoolId): PoolBucketState {
    let state = buckets.get(poolId);
    if (!state) {
      state = {
        tokens: specs[poolId].capacity,
        lastRefillAt: now(),
        blockedUntil: 0,
      };
      buckets.set(poolId, state);
    }
    return state;
  }

  function refill(poolId: BatchRateLimitPoolId, currentMs: number): PoolBucketState {
    const spec = specs[poolId];
    const state = getBucket(poolId);
    if (state.blockedUntil > 0) {
      if (currentMs < state.blockedUntil) {
        state.tokens = 0;
        if (currentMs > state.lastRefillAt) {
          state.lastRefillAt = currentMs;
        }
        return state;
      }
      // Once an explicit server Retry-After cooldown elapses, 1 token is unlocked
      // and subsequent tokens continue refilling at the steady rate (matching
      // persisted cross-tab snapshot semantics in `batchPoolCoordinator.ts`).
      state.tokens = Math.min(
        spec.capacity,
        1 + (currentMs - state.blockedUntil) / spec.refillIntervalMs,
      );
      state.lastRefillAt = currentMs;
      state.blockedUntil = 0;
      return state;
    }
    if (currentMs > state.lastRefillAt) {
      const elapsed = currentMs - state.lastRefillAt;
      const gained = elapsed / spec.refillIntervalMs;
      state.tokens = Math.min(spec.capacity, state.tokens + gained);
      state.lastRefillAt = currentMs;
    }
    return state;
  }

  function computeRequiredWaitMs(
    poolId: BatchRateLimitPoolId,
    currentMs: number,
  ): number {
    const spec = specs[poolId];
    const state = refill(poolId, currentMs);
    const blockedWaitMs =
      state.blockedUntil > currentMs ? state.blockedUntil - currentMs : 0;
    if (blockedWaitMs > 0) {
      return blockedWaitMs;
    }
    return state.tokens < 1
      ? Math.ceil(Math.max(0, (1 - state.tokens) * spec.refillIntervalMs - 1e-9))
      : 0;
  }

  function getWaitMs(poolId: BatchRateLimitPoolId): number {
    if (!buckets.has(poolId)) return 0;
    return computeRequiredWaitMs(poolId, now());
  }

  async function waitPoolReady(
    poolId: BatchRateLimitPoolId,
    acquireOptions?: AcquireSlotOptions,
  ): Promise<number> {
    const abortErr = () =>
      acquireOptions?.signal?.reason ?? new DOMException("Aborted", "AbortError");
    if (acquireOptions?.signal?.aborted) throw abortErr();

    let waitedMs = 0;
    let showCountdown = false;
    let lastReportedSec = -1;
    while (true) {
      if (acquireOptions?.signal?.aborted) throw abortErr();
      const currentMs = now();
      const requiredWaitMs = computeRequiredWaitMs(poolId, currentMs);
      if (requiredWaitMs <= 0) {
        return waitedMs;
      }
      if (requiredWaitMs >= 1000) {
        showCountdown = true;
      }
      const stepMs = showCountdown
        ? Math.min(1000, requiredWaitMs)
        : requiredWaitMs;
      if (showCountdown) {
        const remainingSec = Math.max(1, Math.ceil(requiredWaitMs / 1000));
        if (remainingSec !== lastReportedSec) {
          lastReportedSec = remainingSec;
          acquireOptions?.onWaitTick?.(remainingSec, poolId);
        }
      }
      const beforeMs = now();
      await sleep(stepMs, acquireOptions?.signal);
      const elapsedMs = Math.max(0, now() - beforeMs);
      waitedMs += elapsedMs > 0 ? elapsedMs : stepMs;
    }
  }

  async function waitForCooldown(
    poolId: BatchRateLimitPoolId,
    acquireOptions?: AcquireSlotOptions,
  ): Promise<{ waitedMs: number }> {
    const waitedMs = await waitPoolReady(poolId, acquireOptions);
    return { waitedMs };
  }

  async function acquire(
    poolId: BatchRateLimitPoolId,
    acquireOptions?: AcquireSlotOptions,
  ): Promise<{ waitedMs: number }> {
    const abortErr = () =>
      acquireOptions?.signal?.reason ?? new DOMException("Aborted", "AbortError");
    if (acquireOptions?.signal?.aborted) throw abortErr();

    let waitedMs = 0;

    // Polite micro-gap between consecutive requests (including cache hits)
    if (interItemGapMs > 0 && lastDispatchAt > 0) {
      const sinceLast = now() - lastDispatchAt;
      if (sinceLast < interItemGapMs) {
        const gapWait = interItemGapMs - sinceLast;
        await sleep(gapWait, acquireOptions?.signal);
        waitedMs += gapWait;
      }
    }

    while (true) {
      if (acquireOptions?.signal?.aborted) throw abortErr();
      const currentMs = now();
      const requiredWaitMs = computeRequiredWaitMs(poolId, currentMs);

      if (requiredWaitMs <= 0) {
        const state = getBucket(poolId);
        state.tokens = Math.max(0, state.tokens - 1);
        state.lastRefillAt = currentMs;
        lastDispatchAt = currentMs;
        return { waitedMs };
      }

      waitedMs += await waitPoolReady(poolId, acquireOptions);
    }
  }

  function consumeToken(poolId: BatchRateLimitPoolId): void {
    const currentMs = now();
    const state = refill(poolId, currentMs);
    state.tokens = Math.max(0, state.tokens - 1);
    state.lastRefillAt = currentMs;
    if (state.blockedUntil > currentMs) {
      // Never shorten an active server Retry-After cooldown; if a consume
      // occurs near the end of cooldown, ensure at least one full refill
      // interval remains before the next dispatch.
      state.blockedUntil = Math.max(
        state.blockedUntil,
        currentMs + specs[poolId].refillIntervalMs,
      );
    }
  }

  function refundToken(poolId: BatchRateLimitPoolId): void {
    const spec = specs[poolId];
    const currentMs = now();
    const state = refill(poolId, currentMs);
    state.tokens = Math.min(spec.capacity, state.tokens + 1);
  }

  function recordRateLimit(
    poolId: BatchRateLimitPoolId,
    retryAfterSeconds?: number,
  ): void {
    const spec = specs[poolId];
    const currentMs = now();
    const state = refill(poolId, currentMs);
    state.tokens = 0;
    state.lastRefillAt = currentMs;
    const waitMs =
      typeof retryAfterSeconds === "number" &&
      Number.isFinite(retryAfterSeconds) &&
      retryAfterSeconds > 0
        ? Math.min(MAX_PACER_RETRY_AFTER_SECONDS, Math.ceil(retryAfterSeconds)) *
            1000 +
          RATE_LIMIT_SAFETY_MARGIN_MS
        : spec.refillIntervalMs;
    state.blockedUntil = Math.max(state.blockedUntil, currentMs + waitMs);
  }

  function peekTokens(poolId: BatchRateLimitPoolId): number {
    return refill(poolId, now()).tokens;
  }

  function reset(): void {
    buckets.clear();
    lastDispatchAt = 0;
  }

  return {
    acquire,
    getWaitMs,
    waitForCooldown,
    consumeToken,
    refundToken,
    recordRateLimit,
    peekTokens,
    reset,
  };
}
