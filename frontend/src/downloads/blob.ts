import type { DownloadObserver, DownloadRequest, DownloadSnapshot } from "./types";
import { mediaCredentials, mediaUrl, networkWait, throwIfAborted } from "./file";
import { attachmentFormat } from "../../public/downloads/media-format.js";
import { openSource } from "./native";
import { resolveDecodedLength } from "../../public/downloads/decoded-length.js";
import { isMobileBrowser } from "../ssr/initialState";
import { formatDownloadText } from "../utils/downloadI18n";

const IDLE_TIMEOUT_MS = 30000;
export const SMALL_FAILOVER_HEADER_MS = 5_000;
export const SMALL_FAILOVER_TRICKLE_BYTES = 64 * 1024;
export const SMALL_FAILOVER_TRICKLE_MS = 1_500;
export const MOBILE_BLOB_MAX_BYTES = 150 * 1024 * 1024;
export const MOBILE_BLOB_TOTAL_BUDGET_BYTES = 180 * 1024 * 1024;
export const BLOB_URL_REVOKE_DELAY_MS = 45_000;

export class MobileBlobSizeLimitError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "MobileBlobSizeLimitError";
  }
}

export type MobileBlobShareOutcome =
  | "shared"
  | "cancelled"
  | "unsupported"
  | "expired"
  | "failed";

interface RetainedBlobRecord {
  id: string;
  url: string;
  bytes: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  blob?: Blob;
  filename: string;
  mime: string;
}

const retainedBlobs = new Set<RetainedBlobRecord>();
const retainedBlobsById = new Map<string, RetainedBlobRecord>();
const retainedBlobListeners = new Set<(id: string, active: boolean) => void>();
let retainedBlobBytes = 0;
let pagehideBound = false;
let queue: Promise<void> = Promise.resolve();

function notifyRetainedBlobChange(id: string, active: boolean): void {
  for (const listener of [...retainedBlobListeners]) {
    try {
      listener(id, active);
    } catch {
      /* Listener failure must never interrupt blob cleanup. */
    }
  }
}

export function subscribeRetainedBlobChanges(
  listener: (id: string, active: boolean) => void,
): () => void {
  retainedBlobListeners.add(listener);
  return () => {
    retainedBlobListeners.delete(listener);
  };
}

function revokeRetainedBlob(record: RetainedBlobRecord): void {
  if (!retainedBlobs.delete(record)) return;
  if (retainedBlobsById.get(record.id) === record) {
    retainedBlobsById.delete(record.id);
  }
  clearTimeout(record.timer);
  retainedBlobBytes = Math.max(0, retainedBlobBytes - record.bytes);
  const hadMobileBlob = Boolean(record.blob);
  record.blob = undefined;
  try { URL.revokeObjectURL(record.url); } catch { /* ignore */ }
  if (hadMobileBlob) {
    notifyRetainedBlobChange(record.id, false);
  }
}

export function revokeAllRetainedBlobs(): void {
  for (const record of [...retainedBlobs]) {
    revokeRetainedBlob(record);
  }
}

export function releaseRetainedBlobById(id: string): void {
  const existing = retainedBlobsById.get(id);
  if (existing) {
    revokeRetainedBlob(existing);
  }
}

export function hasRetainedMobileBlob(id: string): boolean {
  const record = retainedBlobsById.get(id);
  return Boolean(record && record.blob);
}

export function canShareRetainedMobileBlob(id: string): boolean {
  const record = retainedBlobsById.get(id);
  if (!record?.blob) return false;
  if (
    typeof navigator === "undefined" ||
    typeof navigator.share !== "function" ||
    typeof File !== "function"
  ) {
    return false;
  }
  if (typeof navigator.canShare !== "function") {
    return true;
  }
  try {
    const file = new File([record.blob], record.filename, {
      type: record.mime || "application/octet-stream",
    });
    return Boolean(navigator.canShare({ files: [file] }));
  } catch {
    return false;
  }
}

/**
 * MUST be called synchronously inside a user click gesture (zero `await` before
 * `navigator.share(...)`) so mobile browsers preserve transient user activation
 * and never reject with `NotAllowedError`.
 */
export function triggerRetainedMobileBlobShare(
  id: string,
): Promise<MobileBlobShareOutcome> {
  const record = retainedBlobsById.get(id);
  if (!record?.blob) return Promise.resolve("expired");
  if (
    typeof navigator === "undefined" ||
    typeof navigator.share !== "function" ||
    typeof File !== "function"
  ) {
    return Promise.resolve("unsupported");
  }
  let file: File;
  try {
    file = new File([record.blob], record.filename, {
      type: record.mime || "application/octet-stream",
    });
  } catch {
    return Promise.resolve("failed");
  }
  if (typeof navigator.canShare === "function") {
    try {
      if (!navigator.canShare({ files: [file] })) {
        return Promise.resolve("unsupported");
      }
    } catch {
      return Promise.resolve("unsupported");
    }
  }
  let sharePromise: Promise<void>;
  try {
    sharePromise = navigator.share({
      files: [file],
      title: record.filename,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return Promise.resolve("cancelled");
    }
    return Promise.resolve("failed");
  }
  return Promise.resolve(sharePromise).then(
    () => "shared" as const,
    (error: unknown) => {
      if (error instanceof Error && error.name === "AbortError") {
        return "cancelled" as const;
      }
      return "failed" as const;
    },
  );
}

/** Re-triggers `<a href="blob:..." download>` synchronously inside a user click gesture. */
export function retriggerRetainedMobileBlobDownload(id: string): boolean {
  const record = retainedBlobsById.get(id);
  if (!record) return false;
  try {
    openSource(record.url, record.filename, false);
    return true;
  } catch {
    return false;
  }
}

function ensurePagehideCleanupBound(): void {
  if (pagehideBound || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  pagehideBound = true;
  // Release retained Blob URLs on unload/bfcache exit, never on visibilitychange
  // because iOS Safari download sheets and Files handoff can background the tab
  // while the browser is still reading the Blob URL.
  window.addEventListener("pagehide", revokeAllRetainedBlobs);
}

function trackRetainedBlobUrl(params: {
  id: string;
  url: string;
  bytes: number;
  filename: string;
  mime: string;
  blob?: Blob;
}): void {
  ensurePagehideCleanupBound();
  const previous = retainedBlobsById.get(params.id);
  if (previous) {
    // Keep any earlier objectUrl alive until its own timer/pagehide revokes it
    // so an in-progress OS save sheet is never interrupted, but release its
    // mobile share reference if superseded by a newer record for the same id.
    previous.blob = undefined;
  }
  const safeBytes = Math.max(0, Number.isFinite(params.bytes) ? params.bytes : 0);
  const record: RetainedBlobRecord = {
    id: params.id,
    url: params.url,
    bytes: safeBytes,
    expiresAt: Date.now() + BLOB_URL_REVOKE_DELAY_MS,
    timer: setTimeout(() => revokeRetainedBlob(record), BLOB_URL_REVOKE_DELAY_MS),
    blob: params.blob,
    filename: params.filename,
    mime: params.mime,
  };
  (record.timer as { unref?: () => void })?.unref?.();
  retainedBlobs.add(record);
  retainedBlobsById.set(record.id, record);
  retainedBlobBytes += safeBytes;
  if (record.blob) {
    notifyRetainedBlobChange(record.id, true);
  }
}

function estimateMobileBudgetWaitSeconds(overflowBytes: number): number {
  const ordered = [...retainedBlobs].sort((a, b) => a.expiresAt - b.expiresAt);
  let freed = 0;
  const now = Date.now();
  for (const entry of ordered) {
    freed += entry.bytes;
    if (freed >= overflowBytes) {
      return Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
    }
  }
  return Math.ceil(BLOB_URL_REVOKE_DELAY_MS / 1000);
}

/** Exposes currently retained unrevoked Blob URL bytes (used for diagnostics/tests). */
export function getRetainedBlobBytes(): number {
  return retainedBlobBytes;
}

/** One page-side Blob at a time; a cancelled waiter must never retain the queue. */
async function acquire(signal: AbortSignal): Promise<() => void> {
  throwIfAborted(signal);
  const previous = queue;
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  queue = previous.then(() => current);
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try { await Promise.race([previous, cancelled]); throwIfAborted(signal); return release; }
  catch (error) { release(); throw error; }
  finally { signal.removeEventListener("abort", abort); }
}

/** Serial compatibility transport. The coordinator alone decides whether fallback is safe. */
export async function downloadBlob(request: DownloadRequest, signal: AbortSignal, onUpdate: DownloadObserver): Promise<DownloadSnapshot> {
  const startedAt = request.startedAt ?? Date.now();
  let transferStartedAt: number | undefined;
  let snapshot: DownloadSnapshot = { id: request.id, transport: "browser_blob", status: "queued", filename: request.filename, url: request.url, loaded: 0, total: 0, totalIsExact: false, speed: 0, elapsed: 0, averageSpeed: 0 };
  const publish = (patch: Partial<DownloadSnapshot>) => {
    const now = Date.now();
    const transferElapsed = transferStartedAt === undefined ? 0 : Math.max((now - transferStartedAt) / 1000, 0.001);
    snapshot = { ...snapshot, ...patch, elapsed: Math.max(0, (now - startedAt) / 1000), transferElapsed };
    snapshot.averageSpeed = transferElapsed ? snapshot.loaded / transferElapsed : 0;
    onUpdate({ ...snapshot });
  };
  publish({});
  let release: (() => void) | undefined;
  try {
    release = await acquire(signal);
    const routes = [...new Set([request.url, ...request.routes])].slice(0, 3);
    let failure: unknown = new Error(formatDownloadText("err_no_download_route", request.locale));
    for (let routeIdx = 0; routeIdx < routes.length; routeIdx++) {
      const route = routes[routeIdx];
      const guardSlowRoute = request.smallRouteFailover === true && routeIdx < routes.length - 1;
      throwIfAborted(signal);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let response: Response | undefined;
      let progressTimer: ReturnType<typeof setInterval> | undefined;
      const chunks: BlobPart[] = [];
      let materializing = false;
      try {
        const url = mediaUrl(route);
        transferStartedAt = undefined;
        publish({ status: "preparing", url, loaded: 0, total: 0, totalIsExact: false, speed: 0, averageSpeed: 0, error: undefined });
        const headerDeadline = guardSlowRoute ? Date.now() + SMALL_FAILOVER_HEADER_MS : 0;
        response = await networkWait(
          fetch(url, { method: "GET", mode: "cors", credentials: mediaCredentials(url), referrerPolicy: "no-referrer", signal: controller.signal }),
          controller,
          guardSlowRoute ? SMALL_FAILOVER_HEADER_MS : IDLE_TIMEOUT_MS,
        );
        throwIfAborted(signal);
        if (response.status !== 200 || response.type === "opaque" || response.headers.has("content-range") || !response.body) throw new Error(`资源不是完整文件响应（HTTP ${response.status}）`);
        const { total, totalIsExact } = resolveDecodedLength(response, request.sourceSizes?.[url]);
        const isMobile = isMobileBrowser();
        if (isMobile && total > MOBILE_BLOB_MAX_BYTES) {
          throw new MobileBlobSizeLimitError(formatDownloadText("err_mobile_blob_single_limit", request.locale));
        }
        if (isMobile && (retainedBlobBytes >= MOBILE_BLOB_TOTAL_BUDGET_BYTES || (total > 0 && retainedBlobBytes + total > MOBILE_BLOB_TOTAL_BUDGET_BYTES))) {
          const overflow = Math.max(1, retainedBlobBytes + total - MOBILE_BLOB_TOTAL_BUDGET_BYTES);
          const waitSec = estimateMobileBudgetWaitSeconds(overflow);
          throw new RangeError(formatDownloadText("err_mobile_blob_budget_retained", request.locale, { sec: waitSec }));
        }
        const { filename, mime: type } = attachmentFormat(request.filename, response.headers.get("content-type"), request.formatMime);
        reader = response.body.getReader();
        let loaded = 0, sampleBytes = 0, sampleTime = Date.now();
        let lastReceivedAt = 0;
        let trickleDeadline = 0;
        publish({ status: "downloading", filename, total, totalIsExact });
        progressTimer = setInterval(() => {
          const now = Date.now();
          const currentSpeed = (loaded - sampleBytes) / Math.max((now - sampleTime) / 1000, 0.001);
          const speed = now - lastReceivedAt > 3000 ? 0 : snapshot.speed ? snapshot.speed * 0.6 + currentSpeed * 0.4 : currentSpeed;
          publish({ loaded, speed });
          sampleBytes = loaded; sampleTime = now;
        }, 500);
        while (true) {
          let readTimeoutMs = IDLE_TIMEOUT_MS;
          if (guardSlowRoute && loaded === 0) {
            readTimeoutMs = headerDeadline - Date.now();
            if (readTimeoutMs <= 0) throw new Error("主线路响应过慢，切换备用线路");
          } else if (guardSlowRoute && loaded < SMALL_FAILOVER_TRICKLE_BYTES) {
            readTimeoutMs = trickleDeadline - Date.now();
            if (readTimeoutMs <= 0) throw new Error("主线路传输过慢，切换备用线路");
          }
          const { done, value } = await networkWait(reader.read(), controller, readTimeoutMs);
          throwIfAborted(signal);
          if (done) break;
          if (!value.byteLength) continue;
          if (!loaded) {
            const prefix = new TextDecoder().decode(value.subarray(0, 100)).trimStart();
            if (/^(?:<!doctype|<html|#EXTM3U|\{"|\[\{)/i.test(prefix)) throw new Error("资源返回了页面或播放清单，不能作为完整视频保存");
            transferStartedAt = Date.now();
            if (guardSlowRoute) trickleDeadline = transferStartedAt + SMALL_FAILOVER_TRICKLE_MS;
          }
          loaded += value.byteLength;
          lastReceivedAt = Date.now();
          if (isMobile && loaded > MOBILE_BLOB_MAX_BYTES) {
            throw new MobileBlobSizeLimitError(formatDownloadText("err_mobile_blob_single_limit", request.locale));
          }
          if (isMobile && retainedBlobBytes + loaded > MOBILE_BLOB_TOTAL_BUDGET_BYTES) {
            const waitSec = estimateMobileBudgetWaitSeconds(retainedBlobBytes + loaded - MOBILE_BLOB_TOTAL_BUDGET_BYTES);
            throw new RangeError(formatDownloadText("err_mobile_blob_budget_total", request.locale, { sec: waitSec }));
          }
          if (total && loaded > total) throw new Error("下载内容超过声明大小，文件不完整或响应异常");
          // Fetch owns a distinct byte chunk; avoid an extra whole-file copy before Blob construction.
          chunks.push(value as BlobPart);
        }
        if (!loaded || (total && loaded !== total)) throw new Error(`下载不完整：期望 ${total || "未知"} 字节，实际 ${loaded} 字节`);
        throwIfAborted(signal);
        // Allocation or handoff failure must not retry every source and allocate the file again.
        materializing = true;
        const resolvedMime = type || "application/octet-stream";
        const blob = new Blob(chunks, { type: resolvedMime });
        const objectUrl = URL.createObjectURL(blob);
        chunks.length = 0;
        try {
          openSource(objectUrl, filename, false);
        } catch (handoffError) {
          try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
          throw handoffError;
        }
        trackRetainedBlobUrl({
          id: request.id,
          url: objectUrl,
          bytes: loaded,
          filename,
          mime: resolvedMime,
          ...(isMobile ? { blob } : {}),
        });
        publish({ status: "completed", loaded, total: total || loaded, totalIsExact: true, speed: 0 });
        return snapshot;
      } catch (error) {
        throwIfAborted(signal);
        if (materializing || error instanceof RangeError) throw error;
        failure = error;
      } finally {
        clearInterval(progressTimer);
        chunks.length = 0;
        controller.abort();
        void (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => {});
        signal.removeEventListener("abort", abort);
      }
    }
    throw failure;
  } catch (error) {
    publish({ status: signal.aborted ? "cancelled" : "failed", speed: 0, error: signal.aborted ? undefined : error instanceof Error ? error.message : "下载失败" });
    throw error;
  } finally { release?.(); }
}
