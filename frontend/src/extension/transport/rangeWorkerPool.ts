/**
 * Shared bounded concurrent Range worker pool used by both `opfsStreamTransfer`
 * (`direct_file` / `dash_mux`) and `youtubeMuxDownload` (`youtube_mux`).
 *
 * Guarantees:
 * - Zero sibling leaks: fatal worker error aborts sibling workers via `poolAbort`
 *   and awaits `Promise.allSettled(workers)` before returning/throwing.
 * - Strict error precedence: `MEDIA_URL_EXPIRED` overrides secondary abort errors
 *   and generic errors so callers can trigger signed-URL refresh deterministically.
 * - Always cleans up the parent `AbortSignal` listener in `finally`.
 */

function isAbortLike(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; cancelled?: boolean };
  return (
    e.cancelled === true ||
    e.name === "AbortError" ||
    e.code === "USER_CANCELLED"
  );
}

function isMediaUrlExpiredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { code?: unknown }).code === "MEDIA_URL_EXPIRED";
}

export interface BoundedRangeWorkerPoolParams<T> {
  items: readonly T[];
  concurrency: number;
  signal: AbortSignal;
  worker: (item: T, index: number, poolSignal: AbortSignal) => Promise<void>;
  /** Optional hook invoked when parent `signal` is already aborted on completion. */
  throwIfAborted: (signal: AbortSignal) => void;
}

export async function runBoundedRangeWorkerPool<T>(
  params: BoundedRangeWorkerPoolParams<T>,
): Promise<void> {
  const { items, concurrency, signal, worker, throwIfAborted } = params;
  throwIfAborted(signal);
  if (items.length === 0) return;

  const workerCount = Math.max(
    1,
    Math.min(Math.floor(concurrency) || 1, items.length),
  );

  const poolAbort = new AbortController();
  const onParentAbort = () => {
    if (!poolAbort.signal.aborted) {
      poolAbort.abort(signal.reason);
    }
  };
  if (signal.aborted) {
    poolAbort.abort(signal.reason);
  } else {
    signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let nextIdx = 0;
  let fatalError: unknown = null;

  const recordFatalError = (err: unknown): void => {
    const isExpired = isMediaUrlExpiredError(err);
    const isSecondaryAbort =
      !signal.aborted && isAbortLike(err, poolAbort.signal);
    const currentFatal: unknown = fatalError;
    const currentIsExpired = isMediaUrlExpiredError(currentFatal);
    if (
      currentFatal === null ||
      (isExpired && !currentIsExpired) ||
      (!isSecondaryAbort && isAbortLike(currentFatal, poolAbort.signal))
    ) {
      fatalError = err;
    }
  };

  const runWorker = async (): Promise<void> => {
    for (;;) {
      if (poolAbort.signal.aborted || signal.aborted || fatalError !== null) {
        return;
      }
      const myIdx = nextIdx;
      if (myIdx >= items.length) {
        return;
      }
      nextIdx += 1;
      try {
        await worker(items[myIdx], myIdx, poolAbort.signal);
      } catch (err) {
        recordFatalError(err);
        if (!poolAbort.signal.aborted) {
          poolAbort.abort();
        }
        return;
      }
    }
  };

  const workers: Array<Promise<void>> = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(runWorker());
  }

  try {
    await Promise.allSettled(workers);
  } finally {
    signal.removeEventListener("abort", onParentAbort);
  }

  throwIfAborted(signal);
  if (fatalError !== null) {
    throw fatalError;
  }
}
