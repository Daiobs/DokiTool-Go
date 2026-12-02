export const MIN_STABLE_ETA_SPEED_BPS = 1024;
export const MIN_ETA_WARMUP_BYTES = 256 * 1024;
export const MIN_ETA_WARMUP_RATIO = 0.02;
export const MAX_PLAUSIBLE_ETA_SECONDS = 24 * 3600;

/**
 * Computes an honest remaining-time estimate (ETA) strictly when:
 * - task is actively transferring (`status === "downloading"`),
 * - exact total byte size is known (`total > 0` and `totalIsExact !== false`),
 * - partial progress has been recorded (`0 < loaded < total`) past warmup,
 * - measured transfer speed is stable & non-trivial (`>= 1 KB/s`), and
 * - resulting ETA is within a plausible bound (`<= 24h`).
 * Never fabricates an ETA when total size is unknown (`total <= 0`), only
 * estimated (`totalIsExact === false`), or during post-transfer `muxing`/`saving` phases.
 */
export function formatRemainingEta(
  loaded: number,
  total: number,
  speedBytesPerSec?: number,
  status?: string,
  totalIsExact?: boolean,
  locale: string = "zh-CN",
): string {
  if (totalIsExact === false) {
    return "";
  }
  if (status !== undefined && status !== "downloading") {
    return "";
  }
  if (
    !Number.isFinite(total) ||
    total <= 0 ||
    !Number.isFinite(loaded) ||
    loaded <= 0 ||
    loaded >= total
  ) {
    return "";
  }
  const warmupBytes = Math.min(
    MIN_ETA_WARMUP_BYTES,
    total * MIN_ETA_WARMUP_RATIO,
  );
  if (loaded < warmupBytes) {
    return "";
  }
  if (
    typeof speedBytesPerSec !== "number" ||
    !Number.isFinite(speedBytesPerSec) ||
    speedBytesPerSec < MIN_STABLE_ETA_SPEED_BPS
  ) {
    return "";
  }
  const remainingSec = (total - loaded) / speedBytesPerSec;
  if (
    !Number.isFinite(remainingSec) ||
    remainingSec <= 0 ||
    remainingSec > MAX_PLAUSIBLE_ETA_SECONDS
  ) {
    return "";
  }
  const isEn = locale === "en";
  if (remainingSec < 1) {
    return isEn ? "Almost done" : "即将完成";
  }
  const totalSecs = Math.ceil(remainingSec);
  if (totalSecs < 60) {
    return isEn ? `${totalSecs}s left` : `剩余 ${totalSecs} 秒`;
  }
  if (totalSecs < 3600) {
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    if (isEn) {
      return secs > 0 ? `${mins}m ${secs}s left` : `${mins}m left`;
    }
    return secs > 0 ? `剩余 ${mins} 分 ${secs} 秒` : `剩余 ${mins} 分`;
  }
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  if (isEn) {
    return mins > 0 ? `${hours}h ${mins}m left` : `${hours}h left`;
  }
  return mins > 0 ? `剩余 ${hours} 小时 ${mins} 分` : `剩余 ${hours} 小时`;
}
