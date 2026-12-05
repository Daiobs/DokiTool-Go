import { isWhitelistedMediaUrl } from "./hostWhitelist";
import { ExtensionDownloadError, throwIfAborted } from "./opfsStreamTransfer";

/** Hard global cap matching Chrome's 6-connection per-origin limit. */
export const DEFAULT_HLS_PREFETCH_MAX_IN_FLIGHT = 6;
/** Background prefetch concurrency cap (leaves >= 2 slots open for foreground Mediabunny). */
export const DEFAULT_HLS_PREFETCH_BG_CONCURRENCY = 4;
/** Forward lookahead window (segments ahead of the active foreground segment). */
export const DEFAULT_HLS_PREFETCH_LOOKAHEAD = 6;
/**
 * Logical accounting ceiling for buffered + in-flight reserved prefetch bytes (16 MiB).
 * Note: bounds prefetcher-held segment payloads (`bufferedBytes + inFlightReservedBytes`);
 * total browser process RSS additionally includes transient `Response` slices handed to
 * Mediabunny, V8/Chromium stream buffers, and muxer state.
 */
export const DEFAULT_HLS_PREFETCH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/** Single-segment ceiling above which prefetch aborts and falls back to streaming passthrough (4 MiB). */
export const DEFAULT_HLS_PREFETCH_MAX_SEGMENT_BYTES = 4 * 1024 * 1024;
/** Conservative reservation per in-flight segment when Content-Length is absent (2 MiB). */
export const DEFAULT_HLS_PREFETCH_UNKNOWN_RESERVE_BYTES = 2 * 1024 * 1024;

export interface HlsPrefetchConfig {
  /** Instant rollback switch (defaults to `true`). */
  enabled?: boolean;
  /** Global semaphore ceiling shared by foreground + background (clamped to 1..6). */
  maxInFlight?: number;
  /** Max concurrent background prefetches (clamped to 1..max(1, maxInFlight - 1)). */
  bgConcurrency?: number;
  /** Max segments to prefetch ahead of foreground consumption cursor. */
  lookahead?: number;
  /** Hard ceiling for `bufferedBytes + inFlightReservedBytes` (default 16 MiB). */
  maxBufferBytes?: number;
  /** Segments larger than this abort prefetch and pass through to foreground (default 4 MiB). */
  maxSegmentBytes?: number;
  /** Reservation for segments without upfront Content-Length (default 2 MiB). */
  unknownReserveBytes?: number;
}

export interface ParsedMediaPlaylistForPrefetch {
  segments: string[];
  initSegmentUrl: string | null;
  bypassed: boolean;
  bypassReason?: "byterange" | "encrypted_key" | "empty";
}

function parseHlsAttrMethod(line: string): string {
  const m = /\bMETHOD=([^,\r\n]+)/i.exec(line);
  return m ? m[1].replace(/^"|"$/g, "").trim().toUpperCase() : "";
}

/**
 * Extracts ordered media segment URLs from an HLS Media Playlist and enforces
 * explicit bypass for `#EXT-X-BYTERANGE` and encrypted `#EXT-X-KEY` playlists.
 */
export function parseMediaPlaylistForPrefetch(
  text: string,
  baseUrl: string,
): ParsedMediaPlaylistForPrefetch {
  const cleaned = text.replace(/^\uFEFF/, "");
  let hasByteRange = false;
  let hasEncryptionKey = false;
  let initSegmentUrl: string | null = null;
  const segments: string[] = [];

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith("#EXT-X-BYTERANGE:")) {
      hasByteRange = true;
      break;
    }
    if (upper.startsWith("#EXT-X-KEY:")) {
      const method = parseHlsAttrMethod(line.slice("#EXT-X-KEY:".length));
      if (method && method !== "NONE") {
        hasEncryptionKey = true;
        break;
      }
      continue;
    }
    if (upper.startsWith("#EXT-X-MAP:")) {
      if (/\bBYTERANGE=/i.test(line)) {
        hasByteRange = true;
        break;
      }
      const uriMatch = /\bURI="([^"]+)"/i.exec(line);
      if (uriMatch?.[1]) {
        try {
          initSegmentUrl = new URL(uriMatch[1], baseUrl).href;
        } catch {
          // Ignore malformed URI; foreground parser handles it
        }
      }
      continue;
    }
    if (!line.startsWith("#")) {
      try {
        segments.push(new URL(line, baseUrl).href);
      } catch {
        // Ignore malformed segment URI; foreground parser handles it
      }
    }
  }

  if (hasByteRange) {
    return {
      segments: [],
      initSegmentUrl: null,
      bypassed: true,
      bypassReason: "byterange",
    };
  }
  if (hasEncryptionKey) {
    return {
      segments: [],
      initSegmentUrl: null,
      bypassed: true,
      bypassReason: "encrypted_key",
    };
  }
  if (segments.length === 0) {
    return {
      segments: [],
      initSegmentUrl,
      bypassed: true,
      bypassReason: "empty",
    };
  }
  return {
    segments,
    initSegmentUrl,
    bypassed: false,
  };
}

export interface HlsPrefetcherStats {
  enabled: boolean;
  active: boolean;
  maxInFlight: number;
  currentInFlight: number;
  peakInFlight: number;
  currentBgInFlight: number;
  bufferedBytes: number;
  inFlightReservedBytes: number;
  peakTotalMemoryBytes: number;
  cacheHits: number;
  inFlightCoalescedHits: number;
  passthroughSkips: number;
  bypassedPlaylists: number;
  cachedEntryCount: number;
}

export interface HlsSegmentPrefetcherParams {
  fetchFn: typeof fetch;
  taskSignal: AbortSignal;
  allowedOrigins?: string[];
  stallTimeoutMs: number;
  config?: HlsPrefetchConfig;
  /** Shared task-level HTTP request counter hook; returns false if budget exceeded. */
  tryConsumeRequestBudget: () => boolean;
  /** Shared task-level total bytes counter hook; returns false if budget exceeded. */
  tryAddFetchedBytes: (deltaBytes: number) => boolean;
  /** Invoked on fatal security/expiry errors (403/410 MEDIA_URL_EXPIRED, UNWHITELISTED_CDN). */
  onFatalError: (err: ExtensionDownloadError) => void;
}

interface CachedSegmentEntry {
  url: string;
  finalUrl: string;
  contentType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

interface InFlightPrefetchEntry {
  url: string;
  controller: AbortController;
  reservedBytes: number;
  promise: Promise<CachedSegmentEntry | null>;
}

interface RegisteredPlaylist {
  playlistUrl: string;
  segments: string[];
  cursor: number;
}

export interface HlsSegmentPrefetcher {
  /** Acquires a slot from the single global <= 6 semaphore (foreground uses `"high"`). */
  acquireSlot(
    priority: "high" | "low",
    signal: AbortSignal,
  ): Promise<() => void>;
  /** Registers an inspected HLS Media Playlist (does not start fetching until activated + demanded). */
  registerMediaPlaylist(
    playlistUrl: string,
    playlistText: string,
  ): ParsedMediaPlaylistForPrefetch;
  /** Enables background lookahead once Mediabunny track selection finishes. */
  activate(): void;
  /**
   * Attempts to serve a foreground segment request from RAM cache or coalesced
   * in-flight prefetch, and advances lookahead scheduling for its playlist.
   * Returns a ready `Response` on hit, or `null` to fall back to network fetch.
   */
  tryServeOrScheduleForeground(
    url: string,
    requestedRange: { start: number; end?: number } | null,
    signal: AbortSignal,
  ): Promise<Response | null>;
  /** Immediately aborts all background prefetches and clears RAM cache without disposing semaphore. */
  abortAllPrefetches(reason?: unknown): void;
  /** Full deterministic teardown invoked in `finally`. */
  dispose(reason?: unknown): void;
  getStats(): HlsPrefetcherStats;
}

function clampInt(raw: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

export function createHlsSegmentPrefetcher(
  params: HlsSegmentPrefetcherParams,
): HlsSegmentPrefetcher {
  const {
    fetchFn,
    taskSignal,
    allowedOrigins,
    stallTimeoutMs,
    config,
    tryConsumeRequestBudget,
    tryAddFetchedBytes,
    onFatalError,
  } = params;

  const enabled = config?.enabled !== false;
  const maxInFlight = clampInt(
    config?.maxInFlight,
    1,
    DEFAULT_HLS_PREFETCH_MAX_IN_FLIGHT,
    DEFAULT_HLS_PREFETCH_MAX_IN_FLIGHT,
  );
  const bgConcurrency = clampInt(
    config?.bgConcurrency,
    1,
    Math.max(1, maxInFlight - 1),
    Math.min(DEFAULT_HLS_PREFETCH_BG_CONCURRENCY, Math.max(1, maxInFlight - 1)),
  );
  const lookahead = clampInt(
    config?.lookahead,
    1,
    16,
    DEFAULT_HLS_PREFETCH_LOOKAHEAD,
  );
  const maxBufferBytes = clampInt(
    config?.maxBufferBytes,
    1024 * 1024,
    DEFAULT_HLS_PREFETCH_MAX_BUFFER_BYTES,
    DEFAULT_HLS_PREFETCH_MAX_BUFFER_BYTES,
  );
  const maxSegmentBytes = clampInt(
    config?.maxSegmentBytes,
    256 * 1024,
    Math.min(DEFAULT_HLS_PREFETCH_MAX_SEGMENT_BYTES, maxBufferBytes),
    Math.min(DEFAULT_HLS_PREFETCH_MAX_SEGMENT_BYTES, maxBufferBytes),
  );
  const unknownReserveBytes = clampInt(
    config?.unknownReserveBytes,
    64 * 1024,
    maxSegmentBytes,
    Math.min(DEFAULT_HLS_PREFETCH_UNKNOWN_RESERVE_BYTES, maxSegmentBytes),
  );

  let disposed = false;
  let active = false;
  let prefetchesHalted = false;
  let prefetchAbort = new AbortController();

  // Single global <= 6 semaphore with strict foreground priority queue
  let currentInFlight = 0;
  let peakInFlight = 0;
  let currentBgInFlight = 0;
  const highWaiters: Array<() => void> = [];
  const lowWaiters: Array<() => void> = [];

  // Bounded RAM cache (insertion order = LRU order) + in-flight map
  const cache = new Map<string, CachedSegmentEntry>();
  const inFlightPrefetches = new Map<string, InFlightPrefetchEntry>();
  const passthroughUrls = new Set<string>();
  const playlists = new Map<string, RegisteredPlaylist>();
  const segmentIndexLookup = new Map<
    string,
    { playlistUrl: string; index: number }
  >();

  let bufferedBytes = 0;
  let inFlightReservedBytes = 0;
  let peakTotalMemoryBytes = 0;
  let cacheHits = 0;
  let inFlightCoalescedHits = 0;
  let passthroughSkips = 0;
  let bypassedPlaylists = 0;

  const updatePeakMemory = () => {
    const total = bufferedBytes + inFlightReservedBytes;
    if (total > peakTotalMemoryBytes) {
      peakTotalMemoryBytes = total;
    }
  };

  const pumpSemaphore = () => {
    while (currentInFlight < maxInFlight) {
      if (highWaiters.length > 0) {
        const next = highWaiters.shift()!;
        next();
        continue;
      }
      if (lowWaiters.length > 0 && currentBgInFlight < bgConcurrency) {
        const next = lowWaiters.shift()!;
        next();
        continue;
      }
      break;
    }
  };

  const acquireSlot = (
    priority: "high" | "low",
    signal: AbortSignal,
  ): Promise<() => void> => {
    if (signal.aborted) {
      return Promise.reject(
        new ExtensionDownloadError("已取消", {
          code: "USER_CANCELLED",
          cancelled: true,
        }),
      );
    }

    const canGrantNow =
      priority === "high"
        ? currentInFlight < maxInFlight
        : currentInFlight < maxInFlight &&
          highWaiters.length === 0 &&
          currentBgInFlight < bgConcurrency;

    const createRelease = (): (() => void) => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        currentInFlight = Math.max(0, currentInFlight - 1);
        if (priority === "low") {
          currentBgInFlight = Math.max(0, currentBgInFlight - 1);
        }
        pumpSemaphore();
        if (enabled && active && !prefetchesHalted && !disposed) {
          schedulePendingPrefetches();
        }
      };
    };

    if (canGrantNow) {
      currentInFlight += 1;
      if (priority === "low") currentBgInFlight += 1;
      if (currentInFlight > peakInFlight) peakInFlight = currentInFlight;
      return Promise.resolve(createRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      const queue = priority === "high" ? highWaiters : lowWaiters;
      let settled = false;

      const onGrant = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          pumpSemaphore();
          reject(
            new ExtensionDownloadError("已取消", {
              code: "USER_CANCELLED",
              cancelled: true,
            }),
          );
          return;
        }
        currentInFlight += 1;
        if (priority === "low") currentBgInFlight += 1;
        if (currentInFlight > peakInFlight) peakInFlight = currentInFlight;
        resolve(createRelease());
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = queue.indexOf(onGrant);
        if (idx >= 0) queue.splice(idx, 1);
        reject(
          new ExtensionDownloadError("已取消", {
            code: "USER_CANCELLED",
            cancelled: true,
          }),
        );
      };

      signal.addEventListener("abort", onAbort, { once: true });
      queue.push(onGrant);
    });
  };

  const clearCache = () => {
    cache.clear();
    bufferedBytes = 0;
  };

  const evictStaleBehindCursorEntries = (neededBytes: number): void => {
    if (bufferedBytes + inFlightReservedBytes + neededBytes <= maxBufferBytes) {
      return;
    }
    for (const [cachedUrl, cachedEntry] of Array.from(cache.entries())) {
      const ref = segmentIndexLookup.get(cachedUrl);
      const pl = ref ? playlists.get(ref.playlistUrl) : undefined;
      if (!pl || ref!.index < pl.cursor) {
        evictCacheEntryIfPresent(cachedEntry);
        if (bufferedBytes + inFlightReservedBytes + neededBytes <= maxBufferBytes) {
          return;
        }
      }
    }
  };

  const abortAllPrefetches = (reason?: unknown) => {
    prefetchesHalted = true;
    if (!prefetchAbort.signal.aborted) {
      prefetchAbort.abort(reason);
    }
    for (const entry of inFlightPrefetches.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason);
      }
    }
    inFlightPrefetches.clear();
    inFlightReservedBytes = 0;
    clearCache();
  };

  const onTaskAbort = () => {
    abortAllPrefetches(taskSignal.reason);
  };
  if (taskSignal.aborted) {
    abortAllPrefetches(taskSignal.reason);
  } else {
    taskSignal.addEventListener("abort", onTaskAbort, { once: true });
  }

  const startBackgroundPrefetch = (url: string): void => {
    if (
      !enabled ||
      !active ||
      disposed ||
      prefetchesHalted ||
      taskSignal.aborted ||
      cache.has(url) ||
      inFlightPrefetches.has(url) ||
      passthroughUrls.has(url)
    ) {
      return;
    }

    // Never prefetch non-whitelisted URLs in background
    const wl = isWhitelistedMediaUrl(url, allowedOrigins);
    if (!wl.allowed) {
      return;
    }

    // Enforce strict 16 MiB memory budget BEFORE reserving (evict behind-cursor LRU if needed)
    const initialReserve = unknownReserveBytes;
    evictStaleBehindCursorEntries(initialReserve);
    if (bufferedBytes + inFlightReservedBytes + initialReserve > maxBufferBytes) {
      return;
    }

    // Reserve memory upfront so concurrent launches never burst past 16 MiB
    inFlightReservedBytes += initialReserve;
    updatePeakMemory();

    const controller = new AbortController();
    const linkAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(prefetchAbort.signal.reason);
      }
    };
    if (prefetchAbort.signal.aborted) {
      linkAbort();
    } else {
      prefetchAbort.signal.addEventListener("abort", linkAbort, { once: true });
    }

    const entry: InFlightPrefetchEntry = {
      url,
      controller,
      reservedBytes: initialReserve,
      promise: Promise.resolve(null),
    };

    const releaseReservation = () => {
      if (entry.reservedBytes > 0) {
        inFlightReservedBytes = Math.max(
          0,
          inFlightReservedBytes - entry.reservedBytes,
        );
        entry.reservedBytes = 0;
      }
    };

    entry.promise = (async (): Promise<CachedSegmentEntry | null> => {
      let releaseSlot: (() => void) | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        releaseSlot = await acquireSlot("low", controller.signal);
        if (
          disposed ||
          prefetchesHalted ||
          taskSignal.aborted ||
          controller.signal.aborted
        ) {
          return null;
        }
        if (!tryConsumeRequestBudget()) {
          return null;
        }

        timer = setTimeout(() => {
          if (!controller.signal.aborted) {
            controller.abort(new Error("prefetch_timeout"));
          }
        }, stallTimeoutMs);

        const resp = await fetchFn(url, {
          method: "GET",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          redirect: "follow",
          signal: controller.signal,
        });
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }

        const finalUrl =
          typeof resp.url === "string" && resp.url.trim()
            ? resp.url.trim()
            : url;
        const postWl = isWhitelistedMediaUrl(finalUrl, allowedOrigins);
        if (!postWl.allowed) {
          void resp.body?.cancel?.().catch(() => {});
          const wlErr = new ExtensionDownloadError(
            postWl.reason || "HLS 重定向目标不在扩展白名单内，已拦截下载",
            {
              code: "UNWHITELISTED_CDN",
              unwhitelistedHost: postWl.hostname || undefined,
            },
          );
          abortAllPrefetches(wlErr);
          onFatalError(wlErr);
          return null;
        }

        // Boundary 4: HTTP 403/410 -> immediate fast abort -> MEDIA_URL_EXPIRED
        if (resp.status === 403 || resp.status === 410) {
          void resp.body?.cancel?.().catch(() => {});
          const expErr = new ExtensionDownloadError(
            `媒体源签名链接已过期（HTTP ${resp.status}）`,
            { code: "MEDIA_URL_EXPIRED", httpStatus: resp.status },
          );
          abortAllPrefetches(expErr);
          onFatalError(expErr);
          return null;
        }

        if (resp.status !== 200) {
          // Non-fatal speculative error -> let foreground handle authoritatively
          void resp.body?.cancel?.().catch(() => {});
          return null;
        }

        const contentType =
          resp.headers?.get?.("content-type") || "application/octet-stream";
        const hasEncoding = Boolean(
          resp.headers?.get?.("content-encoding")?.trim(),
        );
        const rawCl = !hasEncoding
          ? resp.headers?.get?.("content-length")?.trim() || ""
          : "";
        const declaredCl = /^\d+$/.test(rawCl) ? Number(rawCl) : 0;

        // Boundary 2: > 4 MiB single segment -> abort prefetch & mark passthrough
        if (declaredCl > maxSegmentBytes) {
          void resp.body?.cancel?.().catch(() => {});
          passthroughUrls.add(url);
          passthroughSkips += 1;
          return null;
        }

        if (declaredCl > 0) {
          const otherReserved = Math.max(
            0,
            inFlightReservedBytes - entry.reservedBytes,
          );
          if (bufferedBytes + otherReserved + declaredCl > maxBufferBytes) {
            // Budget tight: cancel speculative prefetch cleanly; foreground fetches directly
            void resp.body?.cancel?.().catch(() => {});
            return null;
          }
          inFlightReservedBytes = otherReserved + declaredCl;
          entry.reservedBytes = declaredCl;
          updatePeakMemory();
        }

        // Read body while strictly enforcing maxSegmentBytes (4 MiB) and maxBufferBytes (16 MiB)
        const parts: Uint8Array[] = [];
        let readBytes = 0;

        if (!resp.body) {
          const ab = await resp.arrayBuffer();
          const buf = new Uint8Array(ab);
          if (buf.byteLength > maxSegmentBytes) {
            passthroughUrls.add(url);
            passthroughSkips += 1;
            return null;
          }
          const otherReserved = Math.max(
            0,
            inFlightReservedBytes - entry.reservedBytes,
          );
          if (bufferedBytes + otherReserved + buf.byteLength > maxBufferBytes) {
            return null;
          }
          if (!tryAddFetchedBytes(buf.byteLength)) {
            return null;
          }
          parts.push(buf);
          readBytes = buf.byteLength;
        } else {
          const reader = resp.body.getReader();
          try {
            for (;;) {
              if (
                disposed ||
                prefetchesHalted ||
                taskSignal.aborted ||
                controller.signal.aborted
              ) {
                void reader.cancel().catch(() => {});
                return null;
              }
              let chunkTimer: ReturnType<typeof setTimeout> | null = null;
              let chunkTimedOut = false;
              const readPromise = reader.read();
              const timeoutPromise = new Promise<never>((_res, rej) => {
                chunkTimer = setTimeout(() => {
                  chunkTimedOut = true;
                  void readPromise.catch(() => {});
                  const err = new Error("prefetch_chunk_timeout");
                  rej(err);
                  void reader.cancel(err).catch(() => {});
                }, stallTimeoutMs);
              });
              let readRes: ReadableStreamReadResult<Uint8Array>;
              try {
                readRes = await Promise.race([readPromise, timeoutPromise]);
              } finally {
                if (chunkTimer !== null) clearTimeout(chunkTimer);
              }
              if (chunkTimedOut) return null;
              if (readRes.done) break;
              const val = readRes.value;
              if (!val || val.byteLength === 0) continue;

              readBytes += val.byteLength;
              if (readBytes > maxSegmentBytes) {
                void reader.cancel().catch(() => {});
                passthroughUrls.add(url);
                passthroughSkips += 1;
                return null;
              }
              // Keep live reservation >= readBytes so total memory NEVER exceeds maxBufferBytes
              if (readBytes > entry.reservedBytes) {
                const otherReserved = Math.max(
                  0,
                  inFlightReservedBytes - entry.reservedBytes,
                );
                if (bufferedBytes + otherReserved + readBytes > maxBufferBytes) {
                  void reader.cancel().catch(() => {});
                  return null;
                }
                inFlightReservedBytes = otherReserved + readBytes;
                entry.reservedBytes = readBytes;
                updatePeakMemory();
              }
              if (!tryAddFetchedBytes(val.byteLength)) {
                void reader.cancel().catch(() => {});
                return null;
              }
              parts.push(val.slice());
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // Ignore
            }
          }
        }

        if (declaredCl > 0 && readBytes !== declaredCl) {
          // Truncated speculative prefetch -> drop so foreground retries authoritatively
          return null;
        }
        if (
          disposed ||
          prefetchesHalted ||
          taskSignal.aborted ||
          controller.signal.aborted
        ) {
          return null;
        }

        const merged = new Uint8Array(readBytes);
        let off = 0;
        for (const p of parts) {
          merged.set(p, off);
          off += p.byteLength;
        }

        const otherReserved = Math.max(
          0,
          inFlightReservedBytes - entry.reservedBytes,
        );
        if (bufferedBytes + otherReserved + merged.byteLength > maxBufferBytes) {
          return null;
        }

        // Atomically transition from inFlightReservedBytes -> bufferedBytes
        releaseReservation();
        const cached: CachedSegmentEntry = {
          url,
          finalUrl,
          contentType,
          bytes: merged,
        };
        setCacheEntry(cached);
        updatePeakMemory();
        return cached;
      } catch {
        // Speculative background failure is swallowed cleanly (fatal errors already triggered onFatalError)
        return null;
      } finally {
        if (timer !== null) clearTimeout(timer);
        prefetchAbort.signal.removeEventListener("abort", linkAbort);
        releaseReservation();
        inFlightPrefetches.delete(url);
        releaseSlot?.();
      }
    })();

    inFlightPrefetches.set(url, entry);
  };

  const schedulePendingPrefetches = () => {
    if (!enabled || !active || disposed || prefetchesHalted || taskSignal.aborted) {
      return;
    }
    for (const pl of playlists.values()) {
      if (pl.cursor < 0) continue; // Only prefetch playlists actually demanded by foreground!
      const start = pl.cursor + 1;
      const end = Math.min(pl.segments.length, start + lookahead);
      for (let i = start; i < end; i++) {
        if (
          currentBgInFlight >= bgConcurrency ||
          currentInFlight >= maxInFlight
        ) {
          return;
        }
        evictStaleBehindCursorEntries(unknownReserveBytes);
        if (
          bufferedBytes + inFlightReservedBytes + unknownReserveBytes >
          maxBufferBytes
        ) {
          return;
        }
        const segUrl = pl.segments[i];
        if (
          !cache.has(segUrl) &&
          !inFlightPrefetches.has(segUrl) &&
          !passthroughUrls.has(segUrl)
        ) {
          startBackgroundPrefetch(segUrl);
        }
      }
    }
  };

  const setCacheEntry = (entry: CachedSegmentEntry): void => {
    const prev = cache.get(entry.url);
    if (prev) {
      bufferedBytes = Math.max(0, bufferedBytes - prev.bytes.byteLength);
    }
    cache.set(entry.url, entry);
    bufferedBytes += entry.bytes.byteLength;
  };

  const evictCacheEntryIfPresent = (entry: CachedSegmentEntry): boolean => {
    // Only decrement `bufferedBytes` when this exact entry is still present in `cache`
    // so multiple foreground waiters coalesced onto one singleflight promise NEVER
    // double-decrement `bufferedBytes` or undercount remaining cached segments.
    if (cache.get(entry.url) !== entry) {
      return false;
    }
    cache.delete(entry.url);
    bufferedBytes = Math.max(0, bufferedBytes - entry.bytes.byteLength);
    return true;
  };

  const buildResponseFromCache = (
    cached: CachedSegmentEntry,
    requestedRange: { start: number; end?: number } | null,
  ): Response | null => {
    const total = cached.bytes.byteLength;
    if (!requestedRange) {
      // Full GET -> consume-and-evict at most once across coalesced waiters
      evictCacheEntryIfPresent(cached);
      const resp = new Response(cached.bytes, {
        status: 200,
        statusText: "OK",
        headers: {
          "content-type": cached.contentType,
          "content-length": String(total),
        },
      });
      Object.defineProperty(resp, "url", { value: cached.finalUrl });
      return resp;
    }

    const start = requestedRange.start;
    if (start >= total) {
      return null; // Fall back to network
    }
    const end =
      requestedRange.end !== undefined
        ? Math.min(requestedRange.end, total - 1)
        : total - 1;
    if (end < start) {
      return null;
    }
    const slice = cached.bytes.slice(start, end + 1);
    if (end === total - 1) {
      // Tail reached -> consume-and-evict at most once across coalesced waiters
      evictCacheEntryIfPresent(cached);
    } else if (cache.get(cached.url) === cached) {
      // Touch LRU order ONLY while this entry is still live in `cache`
      // (never resurrect an already-evicted entry without accounting its bytes).
      cache.delete(cached.url);
      cache.set(cached.url, cached);
    }
    const resp = new Response(slice, {
      status: 206,
      statusText: "Partial Content",
      headers: {
        "content-type": cached.contentType,
        "content-range": `bytes ${start}-${end}/${total}`,
        "content-length": String(slice.byteLength),
      },
    });
    Object.defineProperty(resp, "url", { value: cached.finalUrl });
    return resp;
  };

  return {
    acquireSlot,

    registerMediaPlaylist(
      playlistUrl: string,
      playlistText: string,
    ): ParsedMediaPlaylistForPrefetch {
      const parsed = parseMediaPlaylistForPrefetch(playlistText, playlistUrl);
      if (parsed.bypassed) {
        if (
          parsed.bypassReason === "byterange" ||
          parsed.bypassReason === "encrypted_key"
        ) {
          bypassedPlaylists += 1;
        }
        return parsed;
      }
      playlists.set(playlistUrl, {
        playlistUrl,
        segments: parsed.segments,
        cursor: -1,
      });
      for (let i = 0; i < parsed.segments.length; i++) {
        const segUrl = parsed.segments[i];
        if (!segmentIndexLookup.has(segUrl)) {
          segmentIndexLookup.set(segUrl, { playlistUrl, index: i });
        }
      }
      return parsed;
    },

    activate(): void {
      if (!enabled || disposed || prefetchesHalted) return;
      active = true;
      schedulePendingPrefetches();
    },

    async tryServeOrScheduleForeground(
      url: string,
      requestedRange: { start: number; end?: number } | null,
      signal: AbortSignal,
    ): Promise<Response | null> {
      throwIfAborted(signal);
      if (!enabled || disposed) {
        return null;
      }

      // Advance playlist cursor ONLY once active (after Mediabunny track selection),
      // preventing wasted lookahead on unselected master-playlist renditions during probing.
      if (active) {
        const ref = segmentIndexLookup.get(url);
        if (ref) {
          const pl = playlists.get(ref.playlistUrl);
          if (pl && ref.index > pl.cursor) {
            pl.cursor = ref.index;
          }
        }
      }

      // 1) Immediate RAM cache hit
      const cached = cache.get(url);
      if (cached) {
        const resp = buildResponseFromCache(cached, requestedRange);
        if (resp) {
          cacheHits += 1;
          schedulePendingPrefetches();
          return resp;
        }
      }

      // 2) Coalesce onto an already in-flight background prefetch for the exact same segment
      const inflight = inFlightPrefetches.get(url);
      if (inflight) {
        schedulePendingPrefetches();
        const completed = await new Promise<CachedSegmentEntry | null>(
          (resolve, reject) => {
            if (signal.aborted) {
              reject(
                new ExtensionDownloadError("已取消", {
                  code: "USER_CANCELLED",
                  cancelled: true,
                }),
              );
              return;
            }
            const onAbort = () => {
              reject(
                new ExtensionDownloadError("已取消", {
                  code: "USER_CANCELLED",
                  cancelled: true,
                }),
              );
            };
            signal.addEventListener("abort", onAbort, { once: true });
            inflight.promise.then(
              (res) => {
                signal.removeEventListener("abort", onAbort);
                resolve(res);
              },
              (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
          },
        );
        throwIfAborted(signal);
        if (disposed) {
          return null;
        }
        if (completed) {
          const resp = buildResponseFromCache(completed, requestedRange);
          if (resp) {
            inFlightCoalescedHits += 1;
            schedulePendingPrefetches();
            return resp;
          }
        }
      }

      // 3) Cache miss -> trigger lookahead for subsequent segments while foreground fetches this one
      schedulePendingPrefetches();
      return null;
    },

    abortAllPrefetches,

    dispose(reason?: unknown): void {
      if (disposed) return;
      disposed = true;
      active = false;
      taskSignal.removeEventListener("abort", onTaskAbort);
      abortAllPrefetches(reason);
      playlists.clear();
      segmentIndexLookup.clear();
      passthroughUrls.clear();
    },

    getStats(): HlsPrefetcherStats {
      return {
        enabled,
        active,
        maxInFlight,
        currentInFlight,
        peakInFlight,
        currentBgInFlight,
        bufferedBytes,
        inFlightReservedBytes,
        peakTotalMemoryBytes,
        cacheHits,
        inFlightCoalescedHits,
        passthroughSkips,
        bypassedPlaylists,
        cachedEntryCount: cache.size,
      };
    },
  };
}
