import type { Source } from "../types/media";
import { isTbvideoVideoItem } from "../core/media";
import { mediaUrl } from "./file";
import { inspectNativeResponse } from "./native";
import type { SourceProbe } from "./types";
import {
  sourceAvailable,
  sourceRoutes,
  sourceUrl,
  type TargetContext,
} from "../utils/mediaContract";

export const ROUTE_PROBE_MAX_SOURCES = 3;
export const ROUTE_PROBE_MIN_FILE_BYTES = 2 * 1024 * 1024;
export const ROUTE_PROBE_BYTES = 512 * 1024;
export const ROUTE_PROBE_LARGE_FILE_THRESHOLD_BYTES = 50 * 1024 * 1024;
export const ROUTE_PROBE_LARGE_BYTES = 2 * 1024 * 1024;
export const ROUTE_PROBE_TIMEOUT_MS = 3000;
export const ROUTE_PROBE_EARLY_SETTLE_MIN_MS = 350;
export const ROUTE_PROBE_EARLY_SETTLE_MAX_MS = 900;
export const ROUTE_PROBE_EARLY_SETTLE_MULTIPLIER = 1.5;

// A4-3 capability + measured-throughput adaptive OPFS thresholds
// (backed by controlled headless Chrome Web SW vs Extension 4x4 MiB OPFS benchmark):
// - Below 20 MiB, OPFS finalize + chrome.downloads copy overhead is not worth 2x disk writes.
// - At >= 5 MiB/s single-connection throughput (typical mainland direct fiber), Web SW direct
//   streaming avoids 2x OPFS disk writes while saturating single-stream speed cleanly.
// - Below 5 MiB/s with CORS-hidden Content-Range (where Web SW strictly falls back to 1 stream),
//   Extension 4-way OPFS Range delivers 1.8x-3.5x net end-to-end speedup with zero domain hardcoding.
export const ADAPTIVE_OPFS_MIN_SIZE_BYTES = 20 * 1024 * 1024;
export const ADAPTIVE_OPFS_MAX_SINGLE_STREAM_BPS = 5 * 1024 * 1024;

const BAD_PROBE_CONTENT_TYPE =
  /\b(?:text\/html|application\/xhtml\+xml|application\/(?:vnd\.apple\.|x-)?mpegurl|audio\/mpegurl|application\/dash\+xml|application\/json)\b/i;
const BAD_PROBE_PREFIX = /^\s*(?:<!doctype\b|<html\b|#EXTM3U\b|\{"|\[\{)/i;

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "com.hk",
  "com.tw",
  "com.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "com.sg",
  "com.br",
  "co.in",
  "com.mx",
]);

export interface RouteProbeObservation {
  source: Source;
  url: string;
  ok: boolean;
  complete: boolean;
  timedOut: boolean;
  earlySettled?: boolean;
  contentRangeExposed?: boolean;
  /** Present only when the CDN ignored Range and returned a verified complete 200 GET response. */
  completeProbe?: SourceProbe;
  bytesRead: number;
  elapsedMs: number;
  bytesPerSecond: number;
}

export interface RouteProbeOptions {
  maxSources?: number;
  probeBytes?: number;
  sizeBytes?: number;
  timeoutMs?: number;
  earlySettleGraceMs?: number;
  fetchImpl?: typeof fetch;
  nowFn?: () => number;
}

export interface RouteProbeResult {
  didProbe: boolean;
  primary: Source | undefined;
  primaryObservation?: RouteProbeObservation;
  url: string;
  routes: string[];
  orderedSources: Source[];
  observations: RouteProbeObservation[];
}

function isDirectCorsAllowed(source: Source): boolean {
  return (
    source.browser_fetch === "allowed" &&
    (!source.access || source.access === "direct")
  );
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Aborted", "AbortError");
  }
}

function asciiPrefix(bytes: Uint8Array): string {
  let text = "";
  const limit = Math.min(bytes.byteLength, 64);
  for (let i = 0; i < limit; i++) {
    const code = bytes[i];
    if (code === 0) break;
    text += code < 128 ? String.fromCharCode(code) : " ";
  }
  return text;
}

function buildRoutesForOrder(
  orderedSources: Source[],
  context: TargetContext,
): string[] {
  const seen = new Set<string>();
  const routes: string[] = [];
  for (const source of orderedSources) {
    for (const route of sourceRoutes(source, context)) {
      if (!seen.has(route)) {
        seen.add(route);
        routes.push(route);
      }
    }
  }
  return routes;
}

function positiveSizeBytes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function maxPositiveSourceSize(sources: Source[]): number | undefined {
  let max: number | undefined;
  for (const source of sources) {
    const size = positiveSizeBytes(source?.size_bytes);
    if (size !== undefined && (max === undefined || size > max)) {
      max = size;
    }
  }
  return max;
}

export function extractHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return "";
  }
}

/**
 * Lightweight zero-hardcoding eTLD+1 extractor for cross-domain route diversity.
 */
export function extractRegistrableDomain(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!clean) return "";
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean) || clean.includes(":")) {
    return clean;
  }
  const labels = clean.split(".").filter(Boolean);
  if (labels.length <= 2) return clean;
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/**
 * Zero-hardcoding candidate sampling across eligible CORS-readable direct sources:
 * 1. Always includes `eligible[0]` (server primary recommendation).
 * 2. Cross-eTLD+1 pass: picks the first unseen registrable domain scanning forward
 *    (`1..len-1`), leaving one slot for Pass 3 when `maxSources >= 3` and tail hosts differ.
 * 3. Tail heterogeneous full-hostname pass: reverse-scans (`len-1..1`) to pick a distinct
 *    tail hostname (preferring an unseen eTLD+1 if present, else first unseen full hostname),
 *    so overseas/alternate tail CDNs are probed alongside primary head routes.
 * 4. Head backfill pass: fills any remaining slots forward (`1..len-1`), preferring unseen
 *    full hostnames first, then remaining indices.
 * Selected candidates are returned in ascending original index order so `observations[0]`
 * always corresponds to `eligible[0]` and tie-breaks preserve server priority.
 */
export function selectProbeCandidates(
  eligible: Source[],
  context: TargetContext = {},
  maxSources = ROUTE_PROBE_MAX_SOURCES,
): Source[] {
  if (maxSources <= 0 || eligible.length === 0) return [];
  if (eligible.length <= maxSources) return [...eligible];

  const meta = eligible.map((source, index) => {
    const url = sourceUrl(source, context);
    const host = extractHostname(url);
    const root = extractRegistrableDomain(host);
    return { source, index, host, root };
  });

  const pickedIndices = new Set<number>([0]);
  const seenHosts = new Set<string>(meta[0].host ? [meta[0].host] : []);
  const seenRoots = new Set<string>(meta[0].root ? [meta[0].root] : []);

  const pick = (idx: number) => {
    pickedIndices.add(idx);
    if (meta[idx].host) seenHosts.add(meta[idx].host);
    if (meta[idx].root) seenRoots.add(meta[idx].root);
  };

  // Pass 1: Cross-eTLD+1 forward scan (reserving 1 slot for Pass 2 when maxSources >= 3)
  const crossRootTarget =
    maxSources >= 3 ? maxSources - 1 : maxSources;
  for (let i = 1; i < meta.length && pickedIndices.size < crossRootTarget; i++) {
    const { root } = meta[i];
    if (root && !seenRoots.has(root)) {
      pick(i);
    }
  }

  // Pass 2: Tail heterogeneous full-hostname reverse scan (preferring unseen eTLD+1 first)
  if (pickedIndices.size < maxSources) {
    let tailPick = -1;
    for (let i = meta.length - 1; i >= 1; i--) {
      if (pickedIndices.has(i)) continue;
      if (meta[i].root && !seenRoots.has(meta[i].root)) {
        tailPick = i;
        break;
      }
    }
    if (tailPick === -1) {
      for (let i = meta.length - 1; i >= 1; i--) {
        if (pickedIndices.has(i)) continue;
        if (meta[i].host && !seenHosts.has(meta[i].host)) {
          tailPick = i;
          break;
        }
      }
    }
    if (tailPick !== -1) {
      pick(tailPick);
    }
  }

  // Pass 3a: Head backfill with unseen full hostnames
  for (let i = 1; i < meta.length && pickedIndices.size < maxSources; i++) {
    if (pickedIndices.has(i)) continue;
    if (meta[i].host && !seenHosts.has(meta[i].host)) {
      pick(i);
    }
  }

  // Pass 3b: Head backfill with any remaining candidates
  for (let i = 1; i < meta.length && pickedIndices.size < maxSources; i++) {
    if (pickedIndices.has(i)) continue;
    pick(i);
  }

  return Array.from(pickedIndices)
    .sort((a, b) => a - b)
    .map((idx) => eligible[idx]);
}

export function resolveRouteProbeBytes(
  options: Pick<RouteProbeOptions, "probeBytes" | "sizeBytes"> = {},
  sources: Source[] = [],
  available: Source[] = sources,
): number {
  if (
    options.probeBytes !== undefined &&
    Number.isFinite(options.probeBytes)
  ) {
    return Math.max(1, Math.floor(options.probeBytes));
  }
  const knownSizeBytes =
    positiveSizeBytes(options.sizeBytes) ??
    maxPositiveSourceSize(available) ??
    maxPositiveSourceSize(sources);
  if (
    knownSizeBytes !== undefined &&
    knownSizeBytes > ROUTE_PROBE_LARGE_FILE_THRESHOLD_BYTES
  ) {
    return ROUTE_PROBE_LARGE_BYTES;
  }
  return ROUTE_PROBE_BYTES;
}

export function shouldProbeRoutes(
  sources: Source[],
  context: TargetContext = {},
  maxSources = ROUTE_PROBE_MAX_SOURCES,
): boolean {
  const available = sources.filter((source) =>
    sourceAvailable(source, context.now),
  );
  if (available.length <= 1 || maxSources <= 0) return false;
  const eligible = available.filter(isDirectCorsAllowed);
  if (eligible.length === 0) return false;
  if (eligible.length === 1 && eligible[0] === available[0]) return false;
  return true;
}

/**
 * Known small complete files (<= 2 MiB) skip multi-route Range probing when
 * `available[0]` is already a CORS-readable direct CDN source, avoiding
 * 1.5 MiB (up to 3 x 512 KiB) probe traffic amplification and 350–900ms
 * early-settle wait while preserving all backup routes in `target.routes` for
 * fast failover on primary failure. Unknown-size files/images NEVER skip.
 */
export function shouldSkipSmallFileRouteProbe(params: {
  available: Source[];
  sizeBytes?: number;
  probeBytes?: number;
}): boolean {
  const { available, sizeBytes, probeBytes } = params;
  if (probeBytes !== undefined && Number.isFinite(probeBytes)) {
    return false;
  }
  const primary = available[0];
  if (!primary || !isDirectCorsAllowed(primary)) {
    return false;
  }
  const knownSize =
    positiveSizeBytes(sizeBytes) ?? positiveSizeBytes(primary.size_bytes);
  if (knownSize === undefined || knownSize > ROUTE_PROBE_MIN_FILE_BYTES) {
    return false;
  }
  const maxDeclared = maxPositiveSourceSize(available);
  if (maxDeclared !== undefined && maxDeclared > ROUTE_PROBE_MIN_FILE_BYTES) {
    return false;
  }
  return true;
}

/**
 * Capability + measured-throughput A4-3 decision rule (zero domain/platform hardcoding):
 * Returns true only when a large file (>= 20 MiB) completed route probing cleanly,
 * did NOT expose `Content-Range` via CORS (forcing Web SW into single-stream fallback),
 * AND measured single-connection throughput is below 5 MiB/s (so 4-way Extension OPFS
 * delivers clear net speedup without penalizing fast mainland direct connections).
 */
export function shouldPreferAdaptiveExtensionOpfs(params: {
  observation?: RouteProbeObservation | null;
  sizeBytes?: number;
}): boolean {
  const { observation, sizeBytes } = params;
  if (
    !observation ||
    !observation.ok ||
    !observation.complete ||
    observation.timedOut
  ) {
    return false;
  }
  if (observation.contentRangeExposed !== false) {
    return false;
  }
  if (
    typeof sizeBytes !== "number" ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes < ADAPTIVE_OPFS_MIN_SIZE_BYTES
  ) {
    return false;
  }
  return (
    Number.isFinite(observation.bytesPerSecond) &&
    observation.bytesPerSecond > 0 &&
    observation.bytesPerSecond < ADAPTIVE_OPFS_MAX_SINGLE_STREAM_BPS
  );
}

async function probeSingleSource(
  source: Source,
  context: TargetContext,
  signal: AbortSignal,
  settleSignal: AbortSignal,
  probeBytes: number,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  nowFn: () => number,
): Promise<RouteProbeObservation> {
  throwIfAborted(signal);
  const url = sourceUrl(source, context);
  const attempt = new AbortController();
  let timedOut = false;
  let earlySettled = false;
  const onParentAbort = () => attempt.abort(signal.reason);
  const onEarlySettleAbort = () => {
    if (attempt.signal.aborted) return;
    earlySettled = true;
    attempt.abort();
  };
  signal.addEventListener("abort", onParentAbort, { once: true });
  if (settleSignal.aborted) {
    earlySettled = true;
    attempt.abort();
  } else {
    settleSignal.addEventListener("abort", onEarlySettleAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (attempt.signal.aborted) return;
    timedOut = true;
    attempt.abort();
  }, timeoutMs);

  let transferStartedAt: number | undefined;
  let bytesRead = 0;
  let checkedPrefix = false;
  let contentRangeExposed: boolean | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Range: `bytes=0-${probeBytes - 1}` },
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: attempt.signal,
    });
    throwIfAborted(signal);
    if (attempt.signal.aborted) {
      await response.body?.cancel?.().catch(() => {});
      throw new DOMException("Aborted", "AbortError");
    }
    transferStartedAt = nowFn();

    // Many media CDNs return HTTP 206 with Access-Control-Allow-Origin: * without listing
    // Content-Range in Access-Control-Expose-Headers, so browser CORS filtering hides
    // Content-Range (null). Only HTTP 206 carries Content-Range semantics; HTTP 200
    // (server ignored Range) leaves contentRangeExposed undefined so A4-3 never misclassifies it.
    const contentRange = response.headers.get("content-range");
    contentRangeExposed =
      response.status === 206 ? contentRange !== null : undefined;
    const validStatus =
      response.status === 206
        ? contentRange === null ||
          /^bytes\s+0-\d+\/(?:\d+|\*)$/i.test(contentRange)
        : response.status === 200;
    const completeProbe: SourceProbe | undefined =
      response.status === 200 &&
      response.type !== "opaque" &&
      !response.headers.has("content-range")
        ? {
            url: mediaUrl(url),
            attachment: inspectNativeResponse(response, url),
          }
        : undefined;
    const contentType = response.headers.get("content-type") || "";
    if (
      response.type === "opaque" ||
      !validStatus ||
      BAD_PROBE_CONTENT_TYPE.test(contentType) ||
      !response.body ||
      typeof response.body.getReader !== "function"
    ) {
      const elapsedMs = Math.max(1, nowFn() - transferStartedAt);
      await response.body?.cancel?.().catch(() => {});
      return {
        source,
        url,
        ok: false,
        complete: false,
        timedOut: false,
        contentRangeExposed,
        bytesRead: 0,
        elapsedMs,
        bytesPerSecond: 0,
      };
    }

    reader = response.body.getReader();
    while (bytesRead < probeBytes) {
      if (attempt.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (!checkedPrefix) {
        checkedPrefix = true;
        if (BAD_PROBE_PREFIX.test(asciiPrefix(value))) {
          bytesRead = 0;
          break;
        }
      }
      bytesRead += Math.min(value.byteLength, probeBytes - bytesRead);
      if (bytesRead >= probeBytes) break;
    }

    const elapsedMs = Math.max(1, nowFn() - transferStartedAt);
    attempt.abort();
    await reader.cancel().catch(() => {});
    throwIfAborted(signal);

    if (bytesRead <= 0) {
      return {
        source,
        url,
        ok: false,
        complete: false,
        timedOut: false,
        contentRangeExposed,
        bytesRead: 0,
        elapsedMs,
        bytesPerSecond: 0,
      };
    }
    return {
      source,
      url,
      ok: true,
      complete: true,
      timedOut: false,
      contentRangeExposed,
      ...(completeProbe ? { completeProbe } : {}),
      bytesRead,
      elapsedMs,
      bytesPerSecond: (bytesRead * 1000) / elapsedMs,
    };
  } catch {
    clearTimeout(timer);
    const elapsedMs =
      transferStartedAt !== undefined
        ? Math.max(1, nowFn() - transferStartedAt)
        : 0;
    await reader?.cancel?.().catch(() => {});
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted", "AbortError");
    }
    if (earlySettled && !timedOut) {
      return {
        source,
        url,
        ok: false,
        complete: false,
        timedOut: false,
        earlySettled: true,
        ...(contentRangeExposed !== undefined ? { contentRangeExposed } : {}),
        bytesRead: 0,
        elapsedMs,
        bytesPerSecond: 0,
      };
    }
    if (transferStartedAt !== undefined && timedOut && bytesRead > 0) {
      return {
        source,
        url,
        ok: true,
        complete: false,
        timedOut: true,
        ...(contentRangeExposed !== undefined ? { contentRangeExposed } : {}),
        bytesRead,
        elapsedMs,
        bytesPerSecond: (bytesRead * 1000) / elapsedMs,
      };
    }
    return {
      source,
      url,
      ok: false,
      complete: false,
      timedOut,
      ...(contentRangeExposed !== undefined ? { contentRangeExposed } : {}),
      bytesRead: 0,
      elapsedMs,
      bytesPerSecond: 0,
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
    settleSignal.removeEventListener("abort", onEarlySettleAbort);
  }
}

/**
 * Probes up to N (<= 3) CORS-readable (`browser_fetch === "allowed"`) direct
 * sources chosen via zero-hardcoding diversity sampling (head primary +
 * cross-eTLD+1 + tail distinct full hostname), using bounded Range requests
 * (512 KiB for <= 50 MiB or unknown size, 2 MiB for > 50 MiB) with early-settle
 * grace windows after the first complete probe. Complete probes always outrank
 * timed-out partial reads so high-TTFB burst stalls cannot invert rankings.
 */
export async function probeAndOrderSources(
  sources: Source[],
  context: TargetContext = {},
  signal: AbortSignal,
  options: RouteProbeOptions = {},
): Promise<RouteProbeResult> {
  throwIfAborted(signal);
  const rawMaxSources =
    options.maxSources !== undefined && Number.isFinite(options.maxSources)
      ? Math.floor(options.maxSources)
      : ROUTE_PROBE_MAX_SOURCES;
  const maxSources = Math.min(
    ROUTE_PROBE_MAX_SOURCES,
    Math.max(0, rawMaxSources),
  );
  const timeoutMs = Math.max(1, options.timeoutMs ?? ROUTE_PROBE_TIMEOUT_MS);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowFn =
    options.nowFn ??
    (() =>
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now());

  const available = sources.filter((source) =>
    sourceAvailable(source, context.now),
  );
  if (available.length === 0) {
    return {
      didProbe: false,
      primary: undefined,
      url: "",
      routes: [],
      orderedSources: [],
      observations: [],
    };
  }

  if (
    typeof fetchImpl !== "function" ||
    !shouldProbeRoutes(available, context, maxSources)
  ) {
    const primary = available[0];
    return {
      didProbe: false,
      primary,
      url: sourceUrl(primary, context),
      routes: buildRoutesForOrder(available, context),
      orderedSources: available,
      observations: [],
    };
  }

  const probeBytes = resolveRouteProbeBytes(options, sources, available);
  const allEligible = available.filter(isDirectCorsAllowed);
  const sampled = selectProbeCandidates(allEligible, context, maxSources);

  const settleController = new AbortController();
  const batchStartedAt = nowFn();
  let earlySettleTimer: ReturnType<typeof setTimeout> | undefined;
  let remaining = sampled.length;

  let observations: RouteProbeObservation[];
  try {
    observations = await Promise.all(
      sampled.map((source) =>
        probeSingleSource(
          source,
          context,
          signal,
          settleController.signal,
          probeBytes,
          timeoutMs,
          fetchImpl,
          nowFn,
        ).then((obs) => {
          remaining -= 1;
          if (remaining <= 0 && earlySettleTimer !== undefined) {
            clearTimeout(earlySettleTimer);
            earlySettleTimer = undefined;
          } else if (
            obs.ok &&
            obs.complete &&
            remaining > 0 &&
            earlySettleTimer === undefined &&
            !settleController.signal.aborted
          ) {
            const firstCompleteTotalMs = Math.max(1, nowFn() - batchStartedAt);
            const rawGraceMs =
              options.earlySettleGraceMs !== undefined &&
              Number.isFinite(options.earlySettleGraceMs)
                ? Math.max(0, Math.floor(options.earlySettleGraceMs))
                : Math.min(
                    ROUTE_PROBE_EARLY_SETTLE_MAX_MS,
                    Math.max(
                      ROUTE_PROBE_EARLY_SETTLE_MIN_MS,
                      Math.round(
                        firstCompleteTotalMs * ROUTE_PROBE_EARLY_SETTLE_MULTIPLIER,
                      ),
                    ),
                  );
            const remainingBudgetMs = Math.max(0, timeoutMs - firstCompleteTotalMs);
            const graceMs = Math.min(rawGraceMs, remainingBudgetMs);
            if (graceMs <= 0) {
              settleController.abort();
            } else {
              earlySettleTimer = setTimeout(() => {
                settleController.abort();
              }, graceMs);
              (earlySettleTimer as { unref?: () => void })?.unref?.();
            }
          }
          return obs;
        }),
      ),
    );
  } finally {
    if (earlySettleTimer !== undefined) {
      clearTimeout(earlySettleTimer);
      earlySettleTimer = undefined;
    }
  }
  throwIfAborted(signal);

  const indexedWinners = observations
    .map((obs, index) => ({ obs, index }))
    .filter(({ obs }) => obs.ok && obs.bytesRead > 0)
    .sort((a, b) => {
      // Complete probes strictly outrank timed-out partial reads so a high-TTFB
      // initial-buffer burst that stalls before timeout can never beat a healthy route.
      if (a.obs.complete !== b.obs.complete) {
        return a.obs.complete ? -1 : 1;
      }
      if (!a.obs.complete && !b.obs.complete) {
        // Among partial timeouts (no complete route available), prefer more bytes actually delivered.
        if (b.obs.bytesRead !== a.obs.bytesRead) {
          return b.obs.bytesRead - a.obs.bytesRead;
        }
      }
      if (b.obs.bytesPerSecond !== a.obs.bytesPerSecond) {
        return b.obs.bytesPerSecond - a.obs.bytesPerSecond;
      }
      if (b.obs.bytesRead !== a.obs.bytesRead) {
        return b.obs.bytesRead - a.obs.bytesRead;
      }
      return a.index - b.index;
    });

  if (indexedWinners.length === 0) {
    const primary = available[0];
    return {
      didProbe: true,
      primary,
      url: sourceUrl(primary, context),
      routes: buildRoutesForOrder(available, context),
      orderedSources: available,
      observations,
    };
  }

  const winnerSet = new Set(indexedWinners.map(({ obs }) => obs.source));
  const orderedSources = [
    ...indexedWinners.map(({ obs }) => obs.source),
    ...available.filter((source) => !winnerSet.has(source)),
  ];
  const primary = orderedSources[0];
  const primaryObservation = indexedWinners[0]?.obs;
  return {
    didProbe: true,
    primary,
    primaryObservation,
    url: sourceUrl(primary, context),
    routes: buildRoutesForOrder(orderedSources, context),
    orderedSources,
    observations,
  };
}

export async function probeFileTarget<
  T extends {
    source: Source;
    url: string;
    routes: string[];
    probeObservation?: RouteProbeObservation;
    variant: {
      metadata?: unknown;
      delivery: { kind: string; sources?: Source[] };
    };
  },
>(
  target: T,
  item: { type?: string; tbvideo?: { platform?: string } },
  platform: string | undefined,
  context: TargetContext,
  signal: AbortSignal,
  onStatus?: (statusText: string) => unknown,
  options: RouteProbeOptions = {},
): Promise<T & { probeObservation?: RouteProbeObservation; skippedSmallFileProbe?: boolean }> {
  throwIfAborted(signal);
  // Pair resources (live_photo motion/cover) keep single-save source selection
  // aligned with pair-ZIP archiving (first available source, retaining backups
  // in target.routes only on transport failure).
  if (item.type === "live_photo") {
    return target;
  }
  if (isTbvideoVideoItem(item)) {
    return target;
  }
  const sources =
    target.variant.delivery.kind === "file"
      ? (target.variant.delivery.sources ?? [])
      : [];
  const rawMaxSources =
    options.maxSources !== undefined && Number.isFinite(options.maxSources)
      ? Math.floor(options.maxSources)
      : ROUTE_PROBE_MAX_SOURCES;
  const maxSources = Math.min(
    ROUTE_PROBE_MAX_SOURCES,
    Math.max(0, rawMaxSources),
  );
  if (!shouldProbeRoutes(sources, context, maxSources)) return target;
  const available = sources.filter((source) =>
    sourceAvailable(source, context.now),
  );
  const metadataSize =
    target.variant.metadata && typeof target.variant.metadata === "object"
      ? positiveSizeBytes(
          (target.variant.metadata as { size_bytes?: unknown }).size_bytes,
        )
      : undefined;
  const sizeBytes =
    positiveSizeBytes(options.sizeBytes) ??
    positiveSizeBytes(target.source?.size_bytes) ??
    metadataSize;
  if (
    shouldSkipSmallFileRouteProbe({
      available,
      sizeBytes,
      probeBytes: options.probeBytes,
    })
  ) {
    return { ...target, skippedSmallFileProbe: true };
  }
  onStatus?.("正在优选下载线路...");
  const probed = await probeAndOrderSources(sources, context, signal, {
    ...options,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  });
  return probed.primary && probed.url
    ? {
        ...target,
        source: probed.primary,
        url: probed.url,
        routes: probed.routes,
        ...(probed.primaryObservation
          ? { probeObservation: probed.primaryObservation }
          : {}),
      }
    : target;
}

export default probeFileTarget;
