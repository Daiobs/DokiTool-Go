import type { OffscreenToBackgroundMessage } from "../protocol";

export const DEFAULT_PROGRESS_THROTTLE_MS = 150;
export const SPEED_WINDOW_MS = 2500;
export const SPEED_EWMA_TAU_MS = 1200;
export const SPEED_STALE_ZERO_MS = 2500;
export const SPEED_COLD_START_REBASE_MS = 1000;

export interface TaskProgressUpdate {
  status?: "downloading" | "muxing" | "saving";
  statusText: string;
  loaded: number;
  total: number;
  totalIsExact?: boolean;
  percent?: number;
  speed?: number;
  allowReset?: boolean;
  resetSpeed?: boolean;
  routeSwitched?: boolean;
}

export type TaskProgressReporter = (
  update: TaskProgressUpdate,
  force?: boolean,
) => void;

/**
 * Pure mathematical sliding 2.5s time-window + continuous-time EWMA (tau ≈ 1.2s)
 * speed estimator shared across all download channels:
 * - Holds smoothed speed across brief chunk transitions and only decays to 0
 *   when no new bytes arrive for >= 2500ms, eliminating sawtooth zero flicker.
 * - Rebases on first-byte arrival after a >1s connection/hedge/met-gate idle wait
 *   so pre-transfer TTFB latency never drags down reported throughput or ETA.
 * - Never triggers heuristic rate-ratio jumps on single-source concurrent chunk
 *   bursts; only rebases the measurement anchor when the transport layer
 *   explicitly signals a route switch (`markRouteSwitch`) or reset (`reset`).
 */
export function createSmoothedSpeedEstimator(options?: {
  startedAt?: number;
  windowMs?: number;
  tauMs?: number;
  staleZeroMs?: number;
  coldStartRebaseMs?: number;
}) {
  const windowMs = options?.windowMs ?? SPEED_WINDOW_MS;
  const tauMs = options?.tauMs ?? SPEED_EWMA_TAU_MS;
  const staleZeroMs = options?.staleZeroMs ?? SPEED_STALE_ZERO_MS;
  const coldStartRebaseMs =
    options?.coldStartRebaseMs ?? SPEED_COLD_START_REBASE_MS;
  let startAt = options?.startedAt ?? Date.now();
  const samples: Array<{ t: number; bytes: number }> = [{ t: startAt, bytes: 0 }];
  let lastProgressAt = startAt;
  let lastBytes = 0;
  let lastUpdateAt = startAt;
  let ewmaSpeed = 0;
  let hasSpeed = false;

  const rebaseWindow = (
    now: number,
    currentBytes: number,
    clearCurrentSpeed: boolean,
  ): void => {
    const cleanBytes =
      Number.isFinite(currentBytes) && currentBytes > 0 ? currentBytes : 0;
    startAt = now;
    samples.length = 0;
    samples.push({ t: now, bytes: cleanBytes });
    lastProgressAt = now;
    lastBytes = cleanBytes;
    lastUpdateAt = now;
    hasSpeed = false;
    if (clearCurrentSpeed) {
      ewmaSpeed = 0;
    }
  };

  return {
    reset(now = Date.now(), currentBytes = 0): void {
      rebaseWindow(now, currentBytes, true);
    },
    markRouteSwitch(now = Date.now(), currentBytes = lastBytes): void {
      rebaseWindow(now, Math.max(lastBytes, currentBytes), false);
    },
    update(loadedBytes: number, now: number): number {
      const bytes = Math.max(
        lastBytes,
        Number.isFinite(loadedBytes) && loadedBytes > 0 ? loadedBytes : 0,
      );
      if (bytes > lastBytes) {
        if (lastBytes === 0 && !hasSpeed && now - startAt > coldStartRebaseMs) {
          rebaseWindow(now, bytes, true);
          return 0;
        }

        const dtMs = Math.max(1, now - lastUpdateAt);
        const tail = samples[samples.length - 1];
        if (tail && tail.t === now) {
          tail.bytes = bytes;
        } else {
          samples.push({ t: now, bytes });
        }
        const cutoff = now - windowMs;
        while (samples.length > 2 && samples[1].t <= cutoff) {
          samples.shift();
        }
        const anchor = samples[0];
        const spanSec = (now - anchor.t) / 1000;
        if (spanSec >= 0.05) {
          const windowRate = (bytes - anchor.bytes) / spanSec;
          if (!hasSpeed) {
            ewmaSpeed = windowRate;
            hasSpeed = true;
          } else {
            const alpha = 1 - Math.exp(-dtMs / tauMs);
            ewmaSpeed += alpha * (windowRate - ewmaSpeed);
          }
        }
        lastProgressAt = now;
        lastBytes = bytes;
        lastUpdateAt = now;
      } else if (now - lastProgressAt >= staleZeroMs) {
        ewmaSpeed = 0;
        hasSpeed = false;
        samples.length = 0;
        samples.push({ t: now, bytes });
        lastUpdateAt = now;
      }
      return Math.max(0, Math.round(ewmaSpeed));
    },
    current(): number {
      return Math.max(0, Math.round(ewmaSpeed));
    },
  };
}

export function createTaskProgressReporter(params: {
  taskId: string;
  defaultStatus?: "downloading" | "muxing" | "saving";
  nowFn: () => number;
  progressThrottleMs: number;
  onProgress?: (
    message: Extract<
      OffscreenToBackgroundMessage,
      { type: "OFFSCREEN_TASK_PROGRESS" }
    >,
  ) => void;
}): TaskProgressReporter {
  const {
    taskId,
    defaultStatus = "downloading",
    nowFn,
    progressThrottleMs,
    onProgress,
  } = params;
  const startedAt = nowFn();
  const speedEstimator = createSmoothedSpeedEstimator({ startedAt });
  let lastEmitAt = 0;
  let highWaterPercent = 0;
  let hasObservedBytes = false;

  return (update: TaskProgressUpdate, force = false) => {
    const now = nowFn();
    if (update.routeSwitched && !update.allowReset && !update.resetSpeed) {
      speedEstimator.markRouteSwitch(now, update.loaded);
    }
    if (!force && progressThrottleMs > 0 && now - lastEmitAt < progressThrottleMs) {
      return;
    }
    if (
      update.allowReset ||
      update.resetSpeed ||
      (update.loaded === 0 && !hasObservedBytes)
    ) {
      speedEstimator.reset(now, update.loaded);
      if (update.allowReset) {
        hasObservedBytes = update.loaded > 0;
      }
    }
    if (update.loaded > 0) {
      hasObservedBytes = true;
    }
    const smoothedSpeed = speedEstimator.update(update.loaded, now);
    lastEmitAt = now;
    const computedPercent =
      update.percent !== undefined
        ? update.percent
        : update.total > 0
          ? Math.min(99, Math.floor((update.loaded / update.total) * 100))
          : 0;
    const clampedPercent = Math.max(0, Math.min(99, computedPercent));
    const monotonicPercent = update.allowReset
      ? clampedPercent
      : Math.max(highWaterPercent, clampedPercent);
    highWaterPercent = monotonicPercent;

    const resolvedStatus = update.status ?? defaultStatus;
    onProgress?.({
      type: "OFFSCREEN_TASK_PROGRESS",
      taskId,
      status: resolvedStatus,
      statusText: update.statusText,
      percent: monotonicPercent,
      loaded: update.loaded,
      total: update.total,
      ...(update.totalIsExact !== undefined
        ? { totalIsExact: update.totalIsExact }
        : {}),
      speed:
        update.speed !== undefined
          ? Math.max(0, update.speed)
          : resolvedStatus === "saving" || resolvedStatus === "muxing"
            ? 0
            : smoothedSpeed,
    });
  };
}
