import { probeNative, handoffNative } from "./native";
import { downloadBlob, MOBILE_BLOB_MAX_BYTES, MobileBlobSizeLimitError } from "./blob";
import { downloadStreaming } from "./streaming";
import { extensionOf, extensionsFor, mediaUrl } from "./file";
import { StreamingPreStartError, StreamingUnavailableError, type DownloadObserver, type DownloadRequest, type DownloadSnapshot, type SourceProbe } from "./types";
import { isInAppBrowser, isMobileBrowser } from "../ssr/initialState";
import { formatDownloadText } from "../utils/downloadI18n";

const ANDROID_EXTERNAL_DL_MANAGER_RE =
  /;\s*wv\)|\bMiuiBrowser\b|\bXiaoMi\/|\bVivoBrowser\b|\bHeyTapBrowser\b|\bOPPOBrowser\b|\bHuaweiBrowser\b|\bHMSCore\b|\bHonorBrowser\b|\bQuark\b|\bUCBrowser\b|\bUBrowser\b|\bMQQBrowser\b|\bSogouMobileBrowser\b|\bQHBrowser\b|\b360 Aphone\b/i;

/**
 * Identifies mobile Android OEM browsers, Android WebViews, and in-app browsers
 * whose out-of-process DownloadListener/DownloadManager hijacks Service Worker
 * virtual `/downloads/file/<id>/<token>` URLs and stalls at `<unknown> 0%` (404).
 */
export function isAndroidExternalDownloadManagerBrowser(
  ua = typeof navigator === "undefined" ? "" : navigator.userAgent,
): boolean {
  if (!ua) return false;
  if (isInAppBrowser(ua)) return true;
  if (ANDROID_EXTERNAL_DL_MANAGER_RE.test(ua)) return true;
  // Standard Android WebView signature (`Android` + `Version/x.y Chrome/...`).
  return /Android/i.test(ua) && /\bVersion\/\d+(?:\.\d+)*\s+Chrome\//i.test(ua);
}

function resolveKnownRequestBytes(request: DownloadRequest, targetUrl: string): number {
  const sizes = request.sourceSizes;
  if (!sizes) return 0;
  const candidate = sizes[targetUrl] ?? sizes[request.url] ?? 0;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? candidate : 0;
}

export function shouldBypassStreamingOnMobile(
  request: DownloadRequest,
  ua?: string,
): { bypass: boolean; knownBytes: number; externalDownloadManager: boolean } {
  const externalDownloadManager = isAndroidExternalDownloadManagerBrowser(ua);
  if (request.tbvideo || !isMobileBrowser(ua)) {
    return { bypass: false, knownBytes: 0, externalDownloadManager };
  }
  const targetUrl = mediaUrl(request.url);
  const knownBytes = resolveKnownRequestBytes(request, targetUrl);
  // On mobile: bypass SW virtual iframe for all files <= MOBILE_BLOB_MAX_BYTES
  // (or unknown size bounded inside downloadBlob), and ALWAYS bypass SW on
  // Android OEM/WebView browsers where virtual SW URLs cannot survive DownloadManager.
  const bypass =
    externalDownloadManager ||
    knownBytes === 0 ||
    knownBytes <= MOBILE_BLOB_MAX_BYTES;
  return { bypass, knownBytes, externalDownloadManager };
}

const transports = { probeNative, handoffNative, downloadStreaming, downloadBlob };
type Transports = typeof transports;

/** The queue bounds preparation as well as transfers. The Worker also bounds
 * transfers across tabs; Blob has its own stricter, one-at-a-time memory budget. */
export function createDownloadManager(implementations: Transports = transports) {
  let active = 0;
  const waiting: (() => void)[] = [];

  async function acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        const index = waiting.indexOf(start);
        if (index >= 0) waiting.splice(index, 1);
        reject(new DOMException("Aborted", "AbortError"));
      };
      const start = () => {
        signal.removeEventListener("abort", abort);
        active++;
        resolve();
      };
      if (active < 2) start();
      else { waiting.push(start); signal.addEventListener("abort", abort, { once: true }); }
    });
    return () => { active--; waiting.shift()?.(); };
  }

  async function run(
    request: DownloadRequest,
    signal: AbortSignal,
    observe: DownloadObserver,
    options?: {
      onStreamingUnavailable?: () => Promise<boolean>;
    },
  ): Promise<DownloadSnapshot> {
    const startedAt = request.startedAt ?? Date.now();
    request = { ...request, startedAt };
    let snapshot: DownloadSnapshot = {
      id: request.id, transport: "browser_streaming", status: "queued",
      filename: request.filename, url: request.url,
      loaded: 0, total: 0, speed: 0, elapsed: 0, averageSpeed: 0,
    };
    const publish: DownloadObserver = next => { snapshot = { ...next, elapsed: Math.max(next.elapsed, (Date.now() - startedAt) / 1000) }; observe(snapshot); };
    publish(snapshot);
    let release: (() => void) | undefined;
    try {
      release = await acquire(signal);
      signal.throwIfAborted();
      publish({ ...snapshot, status: "preparing" });
      if (request.tbvideo) {
        // No source, an older Worker, or a blocked candidate all leave the player available.
        // Only start the validated range transport. Native probes and Blob would read an unverified file.
        try {
          if (request.url) return await implementations.downloadStreaming(request, signal, publish);
        } catch (error) {
          if (signal.aborted || error instanceof Error && ["AbortError", "StreamingStateUnknownError"].includes(error.name)) throw error;
          if (error instanceof StreamingUnavailableError && options?.onStreamingUnavailable) {
            const delegated = await options.onStreamingUnavailable();
            if (delegated) {
              return { ...snapshot, status: "handed-off" };
            }
            signal.throwIfAborted();
          }
        }
        const manual: DownloadSnapshot = { ...snapshot, status: "manual", speed: 0, error: undefined };
        publish(manual);
        return manual;
      }
      const tryHandoffEligibleAttachment = (
        attachment: SourceProbe["attachment"],
      ): DownloadSnapshot | null => {
        // A native handoff can't change the CDN's filename after the browser takes over.
        if (
          attachment &&
          (!request.formatMime ||
            extensionsFor(request.formatMime).includes(
              extensionOf(attachment.filename),
            ))
        ) {
          implementations.handoffNative(attachment.url, attachment.filename);
          const result: DownloadSnapshot = {
            ...snapshot,
            ...attachment,
            transport: "browser_native",
            status: "handed-off",
          };
          publish(result);
          return result;
        }
        return null;
      };

      const targetUrl = mediaUrl(request.url);
      const hasMatchingCompleteProbe = request.probe?.url === targetUrl;
      // Fast path (0 extra network requests): if an earlier complete HTTP 200
      // probe for this exact URL already confirmed an eligible attachment, hand
      // it off directly without starting SW or buffering in Blob.
      if (hasMatchingCompleteProbe) {
        const handedOff = tryHandoffEligibleAttachment(request.probe!.attachment);
        if (handedOff) return handedOff;
      }

      // Mobile Blob-first: bypass Service Worker virtual iframe URLs
      // (`/downloads/file/<id>/<token>`) which Android OEM browsers / WebViews
      // hand off to out-of-process DownloadManagers (resulting in HTTP 404 and
      // `<unknown> 0%`). Desktop browsers remain strictly streaming-first.
      const mobilePolicy = shouldBypassStreamingOnMobile(request);
      if (mobilePolicy.bypass) {
        if (mobilePolicy.knownBytes > MOBILE_BLOB_MAX_BYTES) {
          if (!hasMatchingCompleteProbe) {
            const attachment = await implementations.probeNative(request, signal);
            signal.throwIfAborted();
            const handedOff = tryHandoffEligibleAttachment(attachment);
            if (handedOff) return handedOff;
          }
          throw new MobileBlobSizeLimitError(
            formatDownloadText("err_mobile_blob_single_limit", request.locale),
          );
        }
        try {
          return await implementations.downloadBlob(request, signal, publish);
        } catch (blobError) {
          if (signal.aborted || (blobError instanceof Error && blobError.name === "AbortError")) {
            throw blobError;
          }
          if (blobError instanceof MobileBlobSizeLimitError) {
            if (!hasMatchingCompleteProbe) {
              const attachment = await implementations.probeNative(request, signal);
              signal.throwIfAborted();
              const handedOff = tryHandoffEligibleAttachment(attachment);
              if (handedOff) return handedOff;
            }
            if (mobilePolicy.externalDownloadManager) {
              throw blobError;
            }
            // Standard mobile browsers (e.g. Android Chrome / iOS Safari) can
            // fall through to SW streaming when an unknown-size file turns out
            // to exceed the 150 MiB in-RAM Blob cap.
          } else {
            throw blobError;
          }
        }
      }

      // Streaming-first: go straight to Service Worker streaming without firing a
      // redundant unbounded full GET (`probeNative`) ahead of every Web download.
      try {
        return await implementations.downloadStreaming(request, signal, publish);
      } catch (error) {
        if (error instanceof Error && error.name === "StreamingStateUnknownError") throw error;
        signal.throwIfAborted();
        if (error instanceof Error && error.name === "AbortError") throw error;
        const isStreamingUnavailable = error instanceof StreamingUnavailableError;
        const isPreStartFailure = error instanceof StreamingPreStartError;
        // A failed source, a lost START acknowledgement or an interrupted stream
        // is never permission to create a second download behind the user's back.
        if (!isStreamingUnavailable && !isPreStartFailure) throw error;
        if (isStreamingUnavailable && options?.onStreamingUnavailable) {
          const delegated = await options.onStreamingUnavailable();
          if (delegated) {
            return { ...snapshot, status: "handed-off" };
          }
          signal.throwIfAborted();
        }
        // Before START no SW download was initiated, so checking for a verified
        // native attachment cannot cause a duplicate transfer and preserves native
        // attachment eligibility across both capability and pre-START setup failures.
        if (!hasMatchingCompleteProbe) {
          const attachment = await implementations.probeNative(request, signal);
          signal.throwIfAborted();
          const handedOff = tryHandoffEligibleAttachment(attachment);
          if (handedOff) return handedOff;
        }
        // Only genuine streaming capability/policy unavailability permits falling
        // back to RAM-buffered Blob; operational pre-START SW failures rethrow the
        // original error when no native attachment is available.
        if (!isStreamingUnavailable) throw error;
        return await implementations.downloadBlob(request, signal, publish);
      }
    } catch (error) {
      if (error instanceof Error && error.name === "StreamingStateUnknownError") throw error;
      const cancelled = signal.aborted || error instanceof Error && error.name === "AbortError";
      // Only the transport's confirmed terminal snapshot owns a cancellation reason.
      const cancellationReason = snapshot.status === "cancelled" && !snapshot.observation ? snapshot.error : undefined;
      publish({ ...snapshot, speed: 0, status: cancelled ? "cancelled" : "failed",
        error: cancelled ? cancellationReason : error instanceof Error ? error.message : "下载失败" });
      throw error;
    } finally { release?.(); }
  }

  return { run };
}

export const downloadManager = createDownloadManager();
