// Shared YouTube media core for the DokiTool Chrome MV3 extension
// (Offscreen TVHTML5 player, chunked googlevideo downloads, Mediabunny OPFS muxing)
// and Web URL/mux-pair helpers.

import {
  extractAv1SequenceHeaderFromAv1C,
  extractAv1SequenceHeaderObu,
  isAv1VideoCodec,
  patchAv1ConfigInMoov,
  patchAv1ConfigInMp4Buffer,
} from "./av1Mp4Patch.js";
import {
  extractVisitorDataFromSwResponse,
  isValidGooglevideoPlaybackUrl,
  isValidSignatureTimestamp,
  isValidTVHTML5Client,
  isValidVisitorDataToken,
  isValidYouTubeVideoId,
  sanitizeHelperFilename,
} from "./youtube/helperValidation.js";
import {
  buildTVHTML5PlayerPayload,
  sanitizePlayerApiResponse,
} from "./youtube/playerPayload.js";
import { extractUrlClen } from "./youtube/muxSelector.js";

export * from "./youtube/helperValidation.js";
export {
  buildTVHTML5PlayerPayload,
  sanitizePlayerApiResponse,
  sanitizeVideoDetails,
} from "./youtube/playerPayload.js";
export * from "./youtube/muxSelector.js";

export const YOUTUBE_OPFS_TEMP_PREFIX = "dokitool-yt-tmp-";
export const OPFS_STALE_TEMP_MAX_AGE_MS = 60 * 60 * 1000;
export const OPFS_QUOTA_HEADROOM_FACTOR = 1.2;

export const DEFAULT_MUX_CHUNK_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MUX_AUDIO_CHUNK_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MUX_INITIAL_CHUNK_BYTES = 512 * 1024;
const DEFAULT_MUX_VIDEO_CACHE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MUX_AUDIO_CACHE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MUX_PROGRESS_THROTTLE_MS = 200;
export const DEFAULT_MUX_VIDEO_CONCURRENCY = 3;
export const DEFAULT_MUX_AUDIO_CONCURRENCY = 2;
export const DEFAULT_MUX_MAX_RETRIES = 3;
export const MAX_IN_MEMORY_MUX_BYTES = 1024 * 1024 * 1024;

export const YOUTUBE_SW_DATA_URL = "https://www.youtube.com/sw.js_data";
export const YOUTUBE_PLAYER_API_URL =
  "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
export const VISITOR_DATA_TTL_MS = 30 * 60 * 1000;
export const YOUTUBE_TVHTML5_USER_AGENT =
  "Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1";

let opfsTempCounter = 0;
let runtimeReqCounter = 0;

function nextRuntimeRequestId(prefix = "yt-op") {
  runtimeReqCounter += 1;
  return `${prefix}-${Date.now()}-${runtimeReqCounter}`;
}

export async function cleanupLeftoverYouTubeOpfsTempFiles(options) {
  const opts = options || {};
  const nav = typeof navigator !== "undefined" ? navigator : null;
  const storage =
    opts.storage !== undefined ? opts.storage : nav && nav.storage;
  if (!storage || typeof storage.getDirectory !== "function") {
    return 0;
  }
  let root;
  try {
    root = await storage.getDirectory();
  } catch {
    return 0;
  }
  if (!root || typeof root.removeEntry !== "function") {
    return 0;
  }
  const locks = opts.locks !== undefined ? opts.locks : nav && nav.locks;
  const nowFn = typeof opts.now === "function" ? opts.now : Date.now;
  const maxAgeMs =
    Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0
      ? opts.maxAgeMs
      : OPFS_STALE_TEMP_MAX_AGE_MS;
  const active = opts.activeNames;

  const candidates = [];
  try {
    const iter =
      (typeof root.keys === "function" && root.keys()) ||
      (typeof root.entries === "function" && root.entries()) ||
      (typeof root.values === "function" && root.values());
    if (iter) {
      for await (const entry of iter) {
        const name =
          typeof entry === "string"
            ? entry
            : Array.isArray(entry)
              ? entry[0]
              : entry && entry.name;
        if (
          typeof name === "string" &&
          name.startsWith(YOUTUBE_OPFS_TEMP_PREFIX) &&
          !(active && active.has(name))
        ) {
          candidates.push(name);
        }
      }
    }
  } catch {
    // Ignore directory iteration failures on restricted profiles
  }

  const isStaleEnough = async (name) => {
    if ((active && active.has(name)) || typeof root.getFileHandle !== "function") {
      return false;
    }
    const handle = await root.getFileHandle(name);
    if (!handle || typeof handle.getFile !== "function") return false;
    const file = await handle.getFile();
    const mtime = Number(file && file.lastModified);
    return Number.isFinite(mtime) && mtime > 0 && nowFn() - mtime > maxAgeMs;
  };

  let removed = 0;
  for (const name of candidates) {
    const lockName = name.endsWith(".crswap") ? name.slice(0, -7) : name;
    if (active && (active.has(name) || active.has(lockName))) continue;
    let lockChecked = false;
    if (locks && typeof locks.request === "function") {
      try {
        await locks.request(
          lockName,
          { mode: "exclusive", ifAvailable: true },
          async (lock) => {
            lockChecked = true;
            if (lock && (await isStaleEnough(name))) {
              await root.removeEntry(name);
              removed += 1;
            }
          },
        );
      } catch {
        // Fall through to age check only if locks.request itself threw
      }
    }
    if (!lockChecked) {
      try {
        if (await isStaleEnough(name)) {
          await root.removeEntry(name);
          removed += 1;
        }
      } catch {
        // Ignore locked or already-removed entries
      }
    }
  }
  return removed;
}

export function createYouTubeOffscreenRuntime(options = {}) {
  const {
    fetchFn,
    opfsStorage,
    webLocks,
    now = () => Date.now(),
    mediabunny = null,
    muxConfig = {},
    saveBuffer = null,
    saveOpfsFile = null,
  } = options;

  let memoryVisitorCache = null;
  let disposed = false;
  const activeCancelStates = new Set();
  const activeOpfsTempNames = new Set();
  const OEMBED_PREFETCH_TTL_MS = 60 * 1000;
  const MAX_PENDING_OEMBED_ENTRIES = 8;
  const pendingOembedMap = new Map();
  let muxRnCounter = 0;

  function resolveFetch() {
    const fn = fetchFn ?? globalThis.fetch;
    if (typeof fn !== "function") {
      throw makeCodedError("FETCH_UNAVAILABLE", "当前环境不支持 fetch");
    }
    return fn;
  }

  function makeCodedError(code, message, httpStatus) {
    const err = new Error(message);
    err.code = code;
    if (typeof httpStatus === "number" && Number.isFinite(httpStatus)) {
      err.httpStatus = httpStatus;
    }
    return err;
  }

  function makeUserCancelledError(message = "已取消保存") {
    const err = new Error(message);
    err.name = "AbortError";
    err.code = "USER_CANCELLED";
    return err;
  }

  function positiveSafeInt(val) {
    const n = typeof val === "string" ? Number(val.trim()) : Number(val);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }

  function wrapLocalWritableStream(rawWritable) {
    if (!rawWritable || typeof rawWritable !== "object") {
      return { stream: null, setBeforeClose() {}, forceAbort: async () => {} };
    }
    const hasGetWriter = typeof rawWritable.getWriter === "function";
    const hasWrite = typeof rawWritable.write === "function";
    if (typeof WritableStream !== "function") {
      return {
        stream: rawWritable,
        setBeforeClose() {},
        async forceAbort(reason) {
          try {
            await rawWritable.abort?.(reason);
          } catch {
            // Ignore
          }
        },
      };
    }
    if (!hasGetWriter && !hasWrite) {
      return { stream: null, setBeforeClose() {}, forceAbort: async () => {} };
    }
    let underlyingWriter = null;
    let beforeCloseHook = null;
    let maxWrittenEnd = 0;
    let seqCursor = 0;

    const recordWriteSpan = (chunk) => {
      if (chunk instanceof Uint8Array) {
        seqCursor += chunk.byteLength;
        if (seqCursor > maxWrittenEnd) maxWrittenEnd = seqCursor;
        return;
      }
      if (chunk && typeof chunk === "object") {
        const dataLen =
          chunk.data instanceof Uint8Array
            ? chunk.data.byteLength
            : chunk.data instanceof ArrayBuffer
              ? chunk.data.byteLength
              : ArrayBuffer.isView(chunk.data)
                ? chunk.data.byteLength
                : 0;
        if (dataLen > 0) {
          const startPos =
            typeof chunk.position === "number" &&
            Number.isFinite(chunk.position) &&
            chunk.position >= 0
              ? chunk.position
              : seqCursor;
          seqCursor = startPos + dataLen;
          if (seqCursor > maxWrittenEnd) maxWrittenEnd = seqCursor;
        }
      }
    };

    const writeRaw = async (chunk) => {
      if (underlyingWriter) {
        await underlyingWriter.write(chunk);
      } else {
        await rawWritable.write(chunk);
      }
      recordWriteSpan(chunk);
    };

    const stream = new WritableStream({
      start() {
        if (hasGetWriter && !hasWrite) {
          underlyingWriter = rawWritable.getWriter();
        }
      },
      async write(chunk) {
        await writeRaw(chunk);
      },
      async close() {
        if (typeof beforeCloseHook === "function") {
          await beforeCloseHook({
            maxWrittenEnd,
            writePatch: (patchChunk) => writeRaw(patchChunk),
          });
        }
        if (underlyingWriter) {
          await underlyingWriter.close();
          try {
            underlyingWriter.releaseLock?.();
          } catch {
            // Ignore
          }
          underlyingWriter = null;
        } else if (typeof rawWritable.close === "function") {
          await rawWritable.close();
        }
      },
      async abort(reason) {
        if (underlyingWriter) {
          await underlyingWriter.abort(reason);
          try {
            underlyingWriter.releaseLock?.();
          } catch {
            // Ignore
          }
          underlyingWriter = null;
        } else if (typeof rawWritable.abort === "function") {
          await rawWritable.abort(reason);
        }
      },
    });
    return {
      stream,
      setBeforeClose(fn) {
        beforeCloseHook = typeof fn === "function" ? fn : null;
      },
      async forceAbort(reason) {
        try {
          await stream.abort(reason);
        } catch {
          // Stream may be locked by StreamTarget or a manual writer
        }
        if (underlyingWriter) {
          try {
            await underlyingWriter.abort(reason);
          } catch {
            // Ignore
          }
          try {
            underlyingWriter.releaseLock?.();
          } catch {
            // Ignore
          }
          underlyingWriter = null;
        }
        if (typeof rawWritable.abort === "function") {
          try {
            await rawWritable.abort(reason);
          } catch {
            // Ignore
          }
        } else if (typeof rawWritable.close === "function") {
          try {
            await rawWritable.close();
          } catch {
            // Ignore
          }
        }
      },
    };
  }

  function sanitizeOpfsTaskId(rawTaskId) {
    if (typeof rawTaskId !== "string" && typeof rawTaskId !== "number") {
      return "task";
    }
    const cleaned = String(rawTaskId)
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64);
    return cleaned || "task";
  }

  function resolveOpfsStorage() {
    if (opfsStorage !== undefined && opfsStorage !== null) {
      return opfsStorage;
    }
    if (opfsStorage === null) {
      return null;
    }
    return typeof navigator !== "undefined" ? navigator.storage : null;
  }

  function resolveWebLocks() {
    if (webLocks !== undefined && webLocks !== null) {
      return webLocks;
    }
    if (webLocks === null) {
      return null;
    }
    return typeof navigator !== "undefined" ? navigator.locks : null;
  }

  async function acquireOpfsTempLock(locks, lockName) {
    if (!locks || typeof locks.request !== "function") {
      return () => {};
    }
    let releaseHold = null;
    const holdPromise = new Promise((resolve) => {
      releaseHold = resolve;
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseHold?.();
    };
    let onGranted;
    let onFailed;
    const granted = new Promise((resolve, reject) => {
      onGranted = resolve;
      onFailed = reject;
    });
    try {
      const reqPromise = locks.request(
        lockName,
        { mode: "exclusive" },
        () => {
          onGranted();
          return holdPromise;
        },
      );
      if (reqPromise && typeof reqPromise.catch === "function") {
        reqPromise.catch((err) => onFailed(err));
      }
      await granted;
      if (released) releaseHold?.();
      return release;
    } catch {
      release();
      return () => {};
    }
  }

  function createMemoryFallbackTarget() {
    return {
      mode: "memory_buffer",
      writable: null,
      tempName: null,
      async verifyResolvedSize() {
        return true;
      },
      async finalizeAndSave() {},
      async abortAndCleanup() {},
    };
  }

  async function openStreamingSaveTarget({
    cleanFilename,
    mimeType,
    estimatedBytes,
    taskId,
    cancelState,
    saveOpfsFileFn,
  }) {
    const storage = resolveOpfsStorage();
    if (
      storage &&
      typeof storage.getDirectory === "function" &&
      typeof storage.estimate === "function"
    ) {
      let quota = 0;
      let usage = 0;
      let opfsEligible = false;
      try {
        const est = await storage.estimate();
        if (cancelState.aborted) throw makeUserCancelledError();
        quota = Number(est?.quota);
        usage = Math.max(0, Number(est?.usage ?? 0));
        const remaining = quota - usage;
        const required =
          estimatedBytes > 0
            ? Math.ceil(estimatedBytes * OPFS_QUOTA_HEADROOM_FACTOR)
            : 64 * 1024 * 1024;
        opfsEligible =
          Number.isFinite(quota) && quota > 0 && remaining >= required;
      } catch (estErr) {
        if (
          cancelState.aborted ||
          estErr?.code === "USER_CANCELLED" ||
          estErr?.name === "AbortError"
        ) {
          throw makeUserCancelledError();
        }
        opfsEligible = false;
      }

      if (opfsEligible) {
        let opfsRoot = null;
        let releaseWebLock = () => {};
        const safeTask = sanitizeOpfsTaskId(taskId);
        const tempName = `${YOUTUBE_OPFS_TEMP_PREFIX}${safeTask}-${now()}-${++opfsTempCounter}.part`;
        activeOpfsTempNames.add(tempName);
        try {
          releaseWebLock = await acquireOpfsTempLock(
            resolveWebLocks(),
            tempName,
          );
          if (cancelState.aborted) throw makeUserCancelledError();
          opfsRoot = await storage.getDirectory();
          if (cancelState.aborted) throw makeUserCancelledError();
          const fileHandle = await opfsRoot.getFileHandle(tempName, {
            create: true,
          });
          if (cancelState.aborted) throw makeUserCancelledError();
          const rawWritable = await fileHandle.createWritable();
          const wrapped = wrapLocalWritableStream(rawWritable);
          if (!wrapped.stream) {
            throw new Error("OPFS writable unavailable");
          }

          let cleaned = false;
          let streamClosedCleanly = false;
          const removeTemp = async () => {
            if (cleaned) return;
            cleaned = true;
            try {
              await opfsRoot.removeEntry(tempName);
            } catch {
              // Ignore if already removed
            }
            activeOpfsTempNames.delete(tempName);
            releaseWebLock();
          };
          const cleanupImmediate = async (reason) => {
            if (cleaned) return;
            if (!streamClosedCleanly) {
              await wrapped.forceAbort(reason);
            }
            await removeTemp();
          };

          if (cancelState.aborted) {
            await cleanupImmediate();
            throw makeUserCancelledError();
          }

          return {
            mode: "opfs",
            writable: wrapped.stream,
            setBeforeClose: wrapped.setBeforeClose,
            tempName,
            async verifyResolvedSize(actualBytes) {
              const remaining = quota - usage;
              const required = Math.ceil(
                Math.max(0, Number(actualBytes) || 0) *
                  OPFS_QUOTA_HEADROOM_FACTOR,
              );
              if (remaining < required) {
                await cleanupImmediate();
                return false;
              }
              return true;
            },
            async finalizeAndSave() {
              streamClosedCleanly = true;
              if (cancelState.aborted) {
                await cleanupImmediate();
                throw makeUserCancelledError();
              }
              const file = await fileHandle.getFile();
              if (cancelState.aborted) {
                await cleanupImmediate();
                throw makeUserCancelledError();
              }
              if (!file || file.size === 0) {
                await cleanupImmediate();
                throw makeCodedError("MUX_EMPTY_OUTPUT", "输出文件为空");
              }
              if (typeof saveOpfsFileFn !== "function") {
                await cleanupImmediate();
                throw makeCodedError(
                  "SAVE_UNAVAILABLE",
                  "当前 Offscreen 环境未提供 OPFS 保存回调",
                );
              }
              try {
                await saveOpfsFileFn(file, cleanFilename, mimeType, tempName);
              } finally {
                await removeTemp();
              }
            },
            abortAndCleanup: cleanupImmediate,
          };
        } catch (opfsErr) {
          try {
            await opfsRoot?.removeEntry?.(tempName);
          } catch {
            // Ignore
          }
          activeOpfsTempNames.delete(tempName);
          releaseWebLock();
          if (
            cancelState.aborted ||
            opfsErr?.code === "USER_CANCELLED" ||
            opfsErr?.name === "AbortError"
          ) {
            throw makeUserCancelledError();
          }
          // Non-abort OPFS initialization error -> fall back to memory buffer
        }
      }
    }

    return createMemoryFallbackTarget();
  }

  function readCachedVisitorEntry() {
    const current = now();
    if (
      memoryVisitorCache &&
      typeof memoryVisitorCache.expiresAt === "number" &&
      current < memoryVisitorCache.expiresAt &&
      isValidVisitorDataToken(memoryVisitorCache.value)
    ) {
      return {
        value: memoryVisitorCache.value.trim(),
        expiresAt: memoryVisitorCache.expiresAt,
      };
    }
    memoryVisitorCache = null;
    return null;
  }

  function readCachedVisitorData() {
    return readCachedVisitorEntry()?.value || "";
  }

  function writeCachedVisitorData(value) {
    if (!isValidVisitorDataToken(value)) return;
    memoryVisitorCache = {
      value: value.trim(),
      expiresAt: now() + VISITOR_DATA_TTL_MS,
    };
  }

  async function fetchYouTubeText({
    url,
    method = "GET",
    headers,
    body,
    timeoutMs = 15000,
    signal,
  }) {
    if (signal?.aborted) {
      throw makeUserCancelledError();
    }
    const fetchImpl = resolveFetch();
    const controller = new AbortController();
    let timedOut = false;
    let timer = null;

    const onExternalAbort = () => {
      controller.abort(makeUserCancelledError());
    };
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("YOUTUBE_FETCH_TIMEOUT"));
      }, timeoutMs);
      timer?.unref?.();
    }

    try {
      const resp = await fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      const responseText = await resp.text();
      return {
        status: resp.status,
        statusText: resp.statusText || "",
        finalUrl:
          typeof resp.url === "string" && resp.url.trim()
            ? resp.url.trim()
            : url,
        responseText,
      };
    } catch (err) {
      if (signal?.aborted) {
        throw makeUserCancelledError();
      }
      if (timedOut) {
        throw new Error("请求 YouTube 接口超时");
      }
      if (err instanceof Error && err.message) {
        throw err;
      }
      throw new Error("请求 YouTube 接口网络失败");
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
    }
  }

  async function getVisitorData(reqOptions = {}) {
    const cached = readCachedVisitorData();
    if (cached) return cached;
    const resp = await fetchYouTubeText({
      method: "GET",
      url: YOUTUBE_SW_DATA_URL,
      timeoutMs: Math.min(10000, positiveSafeInt(reqOptions?.timeoutMs) || 10000),
      signal: reqOptions?.signal,
      headers: {
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    const text = typeof resp?.responseText === "string" ? resp.responseText : "";
    const token = extractVisitorDataFromSwResponse(text);
    if (token) {
      writeCachedVisitorData(token);
    }
    return token;
  }

  async function fetchYouTubeOembed(videoId, reqOptions = {}) {
    if (!isValidYouTubeVideoId(videoId)) return null;
    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId.trim()}`)}&format=json`;
      const oembedResp = await fetchYouTubeText({
        method: "GET",
        url: oembedUrl,
        timeoutMs: Math.min(8000, positiveSafeInt(reqOptions?.timeoutMs) || 8000),
        signal: reqOptions?.signal,
        headers: {
          Accept: "application/json",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
      if (
        !oembedResp ||
        oembedResp.status < 200 ||
        oembedResp.status >= 300 ||
        !oembedResp.responseText
      ) {
        return null;
      }
      const oembed = JSON.parse(oembedResp.responseText);
      if (!oembed || typeof oembed !== "object") return null;
      const out = {};
      if (typeof oembed.title === "string" && oembed.title.trim()) {
        out.title = oembed.title.trim();
      }
      if (typeof oembed.author_name === "string" && oembed.author_name.trim()) {
        out.author = oembed.author_name.trim();
      }
      if (
        typeof oembed.thumbnail_url === "string" &&
        oembed.thumbnail_url.trim()
      ) {
        out.thumbnail = oembed.thumbnail_url.trim();
      }
      return Object.keys(out).length > 0 ? out : null;
    } catch {
      return null;
    }
  }

  function prunePendingOembed(reserveSlot = false) {
    const current = now();
    for (const [k, entry] of pendingOembedMap.entries()) {
      if (current >= entry.expiresAt) {
        if (!entry.settled) {
          try {
            entry.abortController?.abort();
          } catch {}
        }
        pendingOembedMap.delete(k);
      }
    }
    const maxSize = reserveSlot
      ? Math.max(0, MAX_PENDING_OEMBED_ENTRIES - 1)
      : MAX_PENDING_OEMBED_ENTRIES;
    while (pendingOembedMap.size > maxSize) {
      const oldestKey = pendingOembedMap.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = pendingOembedMap.get(oldestKey);
      if (evicted && !evicted.settled) {
        try {
          evicted.abortController?.abort();
        } catch {}
      }
      pendingOembedMap.delete(oldestKey);
    }
  }

  function startNonBlockingOembed(videoId, reqOptions = {}) {
    if (!isValidYouTubeVideoId(videoId)) return { entry: null, created: false };
    const key = videoId.trim();
    const existing = pendingOembedMap.get(key);
    if (existing && now() < existing.expiresAt) {
      return { entry: existing, created: false };
    }
    if (existing) {
      if (!existing.settled) {
        try {
          existing.abortController?.abort();
        } catch {}
      }
      pendingOembedMap.delete(key);
    }
    prunePendingOembed(true);
    const abortController =
      typeof AbortController === "function" ? new AbortController() : null;
    const entry = {
      settled: false,
      value: null,
      expiresAt: now() + OEMBED_PREFETCH_TTL_MS,
      abortController,
      promise: null,
    };
    entry.promise = fetchYouTubeOembed(key, {
      timeoutMs: reqOptions?.timeoutMs,
      ...(abortController ? { signal: abortController.signal } : {}),
    })
      .then((val) => {
        entry.settled = true;
        entry.value = val;
        // Never negative-cache transient oEmbed failures across retries.
        if (!val && pendingOembedMap.get(key) === entry) {
          pendingOembedMap.delete(key);
        }
        return val;
      })
      .catch(() => {
        entry.settled = true;
        entry.value = null;
        if (pendingOembedMap.get(key) === entry) {
          pendingOembedMap.delete(key);
        }
        return null;
      });
    pendingOembedMap.set(key, entry);
    return { entry, created: true };
  }

  async function resolvePendingOrFetchOembed(videoId, reqOptions = {}) {
    if (!isValidYouTubeVideoId(videoId)) return null;
    prunePendingOembed();
    const key = videoId.trim();
    const existing = pendingOembedMap.get(key);
    if (existing && now() < existing.expiresAt) {
      if (existing.settled) {
        return existing.value;
      }
      if (reqOptions?.signal) {
        if (reqOptions.signal.aborted) {
          throw makeUserCancelledError();
        }
        return await new Promise((resolve, reject) => {
          const onAbort = () => reject(makeUserCancelledError());
          reqOptions.signal.addEventListener("abort", onAbort, { once: true });
          existing.promise.then(
            (val) => {
              reqOptions.signal.removeEventListener("abort", onAbort);
              resolve(val);
            },
            () => {
              reqOptions.signal.removeEventListener("abort", onAbort);
              resolve(null);
            },
          );
        });
      }
      return await existing.promise;
    }
    return await fetchYouTubeOembed(key, reqOptions);
  }

  async function requestPrefetch(payload, reqOptions = {}) {
    if (!payload || typeof payload !== "object") {
      throw new Error("预取请求参数无效");
    }
    const videoId =
      typeof payload.video_id === "string" ? payload.video_id.trim() : "";
    if (!isValidYouTubeVideoId(videoId)) {
      throw new Error("非法的 video_id");
    }
    if (reqOptions?.signal?.aborted) {
      throw makeUserCancelledError();
    }
    // Kick off oEmbed concurrently as a non-blocking fallback prefetch so a slow
    // oEmbed response never delays POST /youtubei/v1/player when TVHTML5 already
    // supplies full videoDetails.title; requestPlayer reuses the in-flight promise
    // only if TVHTML5 omits title. If this prefetch itself is aborted while
    // waiting on getVisitorData, cancel any oEmbed fetch we just started.
    const { entry: oembedEntry, created: createdOembed } =
      startNonBlockingOembed(videoId, reqOptions);
    const cancelOwnedOembed = () => {
      if (createdOembed && oembedEntry && !oembedEntry.settled) {
        try {
          oembedEntry.abortController?.abort(makeUserCancelledError());
        } catch {}
        if (pendingOembedMap.get(videoId) === oembedEntry) {
          pendingOembedMap.delete(videoId);
        }
      }
    };
    const signal = reqOptions?.signal;
    if (signal) {
      signal.addEventListener("abort", cancelOwnedOembed, { once: true });
    }
    let visitorData = "";
    try {
      const token = await getVisitorData(reqOptions);
      if (typeof token === "string") {
        visitorData = token;
      }
    } catch {
      visitorData = "";
    } finally {
      if (signal) {
        signal.removeEventListener("abort", cancelOwnedOembed);
      }
    }
    if (signal?.aborted) {
      cancelOwnedOembed();
      throw makeUserCancelledError();
    }
    const cachedEntry = visitorData ? readCachedVisitorEntry() : null;
    const visitorDataExpiresAt =
      cachedEntry && cachedEntry.value === visitorData
        ? cachedEntry.expiresAt
        : undefined;
    return {
      visitorData,
      ...(typeof visitorDataExpiresAt === "number"
        ? { visitorDataExpiresAt }
        : {}),
      oembed: oembedEntry?.settled ? oembedEntry.value : null,
    };
  }

  async function requestPlayer(payload, reqOptions = {}) {
    if (!payload || typeof payload !== "object") {
      throw new Error("播放器请求参数无效");
    }
    const { video_id, signature_timestamp, client } = payload;
    if (!isValidYouTubeVideoId(video_id)) {
      throw new Error("非法的 video_id");
    }
    if (!isValidSignatureTimestamp(signature_timestamp)) {
      throw new Error("非法的 signature_timestamp");
    }
    if (!isValidTVHTML5Client(client)) {
      throw new Error("非法的客户端参数：仅允许 TVHTML5");
    }

    const prefetchedOembed =
      payload.oembed && typeof payload.oembed === "object"
        ? payload.oembed
        : null;

    // Never write a caller-supplied payload.visitor_data back into Offscreen's
    // memoryVisitorCache with a fresh 30-minute TTL: doing so would let an
    // almost-expired Background token re-seed Offscreen and bounce back into
    // Background across the 30-minute boundary ("ping-pong TTL extension").
    // Only fresh sw.js_data fetches inside getVisitorData() populate memoryVisitorCache.
    let visitorData = isValidVisitorDataToken(payload.visitor_data)
      ? payload.visitor_data.trim()
      : "";
    if (!visitorData) {
      try {
        visitorData = await getVisitorData(reqOptions);
      } catch (err) {
        if (reqOptions?.signal?.aborted || err?.code === "USER_CANCELLED") {
          throw makeUserCancelledError();
        }
        visitorData = "";
      }
    }

    const requestBody = buildTVHTML5PlayerPayload({
      video_id,
      signature_timestamp,
      client,
      visitorData,
    });

    const headers = {
      "Content-Type": "application/json",
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent": YOUTUBE_TVHTML5_USER_AGENT,
      "X-YouTube-Client-Name": "7",
      "X-YouTube-Client-Version": client.version,
      Origin: "https://www.youtube.com",
      Referer: "https://www.youtube.com/tv",
    };
    if (visitorData) {
      headers["X-Goog-Visitor-Id"] = visitorData;
    }

    const resp = await fetchYouTubeText({
      method: "POST",
      url: YOUTUBE_PLAYER_API_URL,
      timeoutMs: positiveSafeInt(reqOptions?.timeoutMs) || 15000,
      signal: reqOptions?.signal,
      headers,
      body: JSON.stringify(requestBody),
    });

    if (!resp || resp.status < 200 || resp.status >= 300) {
      throw new Error(`YouTube 播放器接口返回 HTTP ${resp?.status ?? 0}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(resp.responseText);
    } catch {
      throw new Error("YouTube 播放器接口返回非 JSON 数据");
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.playabilityStatus?.status === "LOGIN_REQUIRED"
    ) {
      // Invalidate Offscreen's 30-minute memoryVisitorCache as well so an
      // immediate retry while Offscreen is still alive genuinely refreshes
      // sw.js_data instead of re-pinning the flagged visitor token.
      memoryVisitorCache = null;
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.playabilityStatus?.status === "OK" &&
      (!parsed.videoDetails ||
        typeof parsed.videoDetails.title !== "string" ||
        !parsed.videoDetails.title.trim())
    ) {
      try {
        const oembed =
          prefetchedOembed ||
          (await resolvePendingOrFetchOembed(video_id, reqOptions));
        if (oembed && typeof oembed === "object") {
          const vd =
            parsed.videoDetails && typeof parsed.videoDetails === "object"
              ? { ...parsed.videoDetails }
              : {};
          if (!vd.title && typeof oembed.title === "string") {
            vd.title = oembed.title;
          }
          if (
            !vd.author &&
            typeof (oembed.author || oembed.author_name) === "string"
          ) {
            vd.author = oembed.author || oembed.author_name;
          }
          const thumbUrl = oembed.thumbnail || oembed.thumbnail_url;
          if (
            !vd.thumbnail &&
            typeof thumbUrl === "string" &&
            thumbUrl.trim()
          ) {
            vd.thumbnail = { thumbnails: [{ url: thumbUrl.trim() }] };
          }
          parsed.videoDetails = vd;
        }
      } catch {
        // Best-effort oEmbed metadata enrichment on www.youtube.com
      }
    }
    return sanitizePlayerApiResponse(parsed);
  }

  function abortCancelState(cancelState) {
    if (!cancelState) return;
    cancelState.aborted = true;
    for (const h of Array.from(cancelState.handles || [])) {
      try {
        h?.abort?.();
      } catch {
        // Ignore
      }
    }
    cancelState.handles?.clear?.();
    for (const fn of Array.from(cancelState.abortListeners || [])) {
      try {
        fn();
      } catch {
        // Ignore
      }
    }
    cancelState.abortListeners?.clear?.();
  }

  function abortableSleep(ms, cancelState) {
    if (!(ms > 0)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (cancelState.aborted) {
        reject(makeUserCancelledError());
        return;
      }
      const timer = setTimeout(() => {
        cancelState.abortListeners.delete(onCancel);
        resolve();
      }, ms);
      const onCancel = () => {
        clearTimeout(timer);
        reject(makeUserCancelledError());
      };
      cancelState.abortListeners.add(onCancel);
    });
  }

  async function fetchYouTubeRangeBuffer(
    reqUrl,
    timeoutMs,
    cancelState,
    onChunkProgress,
  ) {
    if (cancelState.aborted) {
      throw makeUserCancelledError();
    }
    if (!isValidGooglevideoPlaybackUrl(reqUrl)) {
      throw makeCodedError(
        "INVALID_MEDIA_URL",
        "拒绝请求：仅允许 https://*.googlevideo.com/videoplayback 地址",
      );
    }
    const fetchImpl = resolveFetch();
    const controller = new AbortController();
    let timedOut = false;
    let timer = null;

    const handle = {
      abort() {
        controller.abort();
      },
    };
    const onCancel = () => {
      controller.abort();
    };
    cancelState.handles.add(handle);
    cancelState.abortListeners.add(onCancel);

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("YOUTUBE_CHUNK_TIMEOUT"));
      }, timeoutMs);
      timer?.unref?.();
    }

    try {
      const resp = await fetchImpl(reqUrl, {
        method: "GET",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });

      const finalUrl =
        typeof resp.url === "string" && resp.url.trim()
          ? resp.url.trim()
          : reqUrl;
      const contentRange = resp.headers?.get?.("content-range") || "";

      if (resp.status !== 200 && resp.status !== 206) {
        void resp.body?.cancel?.().catch(() => {});
        return {
          status: resp.status,
          finalUrl,
          contentRange,
          buffer: new Uint8Array(0),
        };
      }

      let bytes;
      if (
        typeof onChunkProgress === "function" &&
        resp.body &&
        typeof resp.body.getReader === "function"
      ) {
        const reader = resp.body.getReader();
        const chunks = [];
        let loaded = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (cancelState.aborted) {
              void reader.cancel().catch(() => {});
              throw makeUserCancelledError();
            }
            if (value && value.byteLength > 0) {
              chunks.push(value);
              loaded += value.byteLength;
              try {
                onChunkProgress(loaded);
              } catch {
                // Ignore progress callback errors
              }
            }
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Ignore
          }
        }
        bytes = new Uint8Array(loaded);
        let offset = 0;
        for (const part of chunks) {
          bytes.set(part, offset);
          offset += part.byteLength;
        }
      } else {
        const ab = await resp.arrayBuffer();
        bytes = new Uint8Array(ab);
      }

      if (cancelState.aborted) {
        throw makeUserCancelledError();
      }
      return {
        status: resp.status,
        finalUrl,
        contentRange,
        buffer: bytes,
      };
    } catch (err) {
      if (cancelState.aborted || err?.code === "USER_CANCELLED") {
        throw makeUserCancelledError();
      }
      if (timedOut) {
        throw new Error("读取媒体分块超时");
      }
      if (err && typeof err.code === "string" && err.code) {
        throw err;
      }
      throw err instanceof Error ? err : new Error("读取媒体分块网络失败");
    } finally {
      if (timer !== null) clearTimeout(timer);
      cancelState.handles.delete(handle);
      cancelState.abortListeners.delete(onCancel);
    }
  }

  function extractMetSeconds(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const metRaw = (u.searchParams.get("met") || "").split(",")[0];
      const n = Number(metRaw);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  function createChunkedGooglevideoSource(
    initialUrl,
    declaredSize,
    streamOpts,
    cancelState,
    onProgressTick,
    onStatusNote,
  ) {
    const {
      chunkSize,
      concurrency,
      maxRetries,
      maxCachedChunks,
      retryBaseDelayMs,
      chunkTimeoutMs,
      CustomSourceCtor,
    } = streamOpts;
    const firstChunkSize = Math.min(
      chunkSize,
      positiveSafeInt(streamOpts.initialChunkSize) || chunkSize,
    );

    const computeTotalChunks = (size) => {
      if (size <= 0) return 0;
      if (size <= firstChunkSize) return 1;
      return 1 + Math.ceil((size - firstChunkSize) / chunkSize);
    };
    const chunkStartOffset = (chunkIdx) =>
      chunkIdx <= 0 ? 0 : firstChunkSize + (chunkIdx - 1) * chunkSize;
    const chunkEndOffset = (chunkIdx, size) => {
      const start = chunkStartOffset(chunkIdx);
      const span = chunkIdx === 0 ? firstChunkSize : chunkSize;
      return Math.min(size - 1, start + span - 1);
    };
    const chunkIndexForOffset = (byteOffset) =>
      byteOffset < firstChunkSize
        ? 0
        : 1 + Math.floor((byteOffset - firstChunkSize) / chunkSize);

    let activeBaseUrl = initialUrl.trim();
    let resolvedSize =
      positiveSafeInt(declaredSize) || extractUrlClen(activeBaseUrl);
    let totalChunks = computeTotalChunks(resolvedSize);
    let loadedBytes = 0;
    const completedChunks = new Set();
    const inFlightLoaded = new Map();
    const cache = new Map();
    const inFlight = new Map();
    const prefetchQueue = [];
    let useTick = 0;
    let sequentialCursorChunk = -1;
    let protectedStartChunk = -1;
    let protectedEndChunk = -1;
    let activeNetSlots = 0;
    const netSlotWaiters = [];
    const LOOKAHEAD_PROBE_MAX_BYTES = 256 * 1024;

    function acquireNetSlot() {
      if (activeNetSlots < concurrency) {
        activeNetSlots++;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        netSlotWaiters.push(resolve);
      });
    }

    function releaseNetSlot() {
      const next = netSlotWaiters.shift();
      if (next) {
        next();
      } else {
        activeNetSlots = Math.max(0, activeNetSlots - 1);
      }
    }

    async function ensureMetGate() {
      const metSec = extractMetSeconds(activeBaseUrl);
      if (metSec <= 0) return;
      const waitMs = Math.ceil((metSec + 4.5) * 1000 - now());
      if (waitMs > 0 && waitMs <= 15000) {
        if (waitMs > 300 && typeof onStatusNote === "function") {
          const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
          onStatusNote(`等待媒体节点就绪（约 ${waitSec} 秒）…`);
        }
        try {
          await abortableSleep(waitMs, cancelState);
        } finally {
          if (waitMs > 300 && typeof onStatusNote === "function") {
            onStatusNote("");
          }
        }
      }
    }

    function adoptFinalUrl(finalUrl) {
      if (typeof finalUrl !== "string" || !finalUrl.trim()) return;
      if (!isValidGooglevideoPlaybackUrl(finalUrl)) {
        throw makeCodedError(
          "DISALLOWED_REDIRECT",
          "媒体重定向地址不在允许的 *.googlevideo.com/videoplayback 范围内",
        );
      }
      const fu = new URL(finalUrl.trim());
      fu.searchParams.delete("range");
      fu.searchParams.delete("rn");
      activeBaseUrl = fu.toString();
    }

    function isProtectedChunk(idx) {
      return (
        protectedStartChunk >= 0 &&
        idx >= protectedStartChunk &&
        idx <= protectedEndChunk
      );
    }

    function touchCache(chunkIdx, bytes) {
      cache.set(chunkIdx, { data: bytes, lastUsed: ++useTick });
      while (cache.size > maxCachedChunks) {
        let oldestKey = null;
        let oldestTick = Infinity;
        // Pass 1: Strictly evict already-consumed chunks behind the active cursor
        if (protectedStartChunk > 0) {
          for (const [k, v] of cache.entries()) {
            if (k === chunkIdx || k >= protectedStartChunk) continue;
            if (v.lastUsed < oldestTick) {
              oldestTick = v.lastUsed;
              oldestKey = k;
            }
          }
        }
        // Pass 2: Evict oldest chunk outside the protected [start..end] window
        if (oldestKey === null) {
          for (const [k, v] of cache.entries()) {
            if (k === chunkIdx || isProtectedChunk(k)) continue;
            if (v.lastUsed < oldestTick) {
              oldestTick = v.lastUsed;
              oldestKey = k;
            }
          }
        }
        // Pass 3: Last resort if protected window itself exceeds maxCachedChunks
        if (oldestKey === null) {
          for (const [k, v] of cache.entries()) {
            if (k === chunkIdx) continue;
            if (v.lastUsed < oldestTick) {
              oldestTick = v.lastUsed;
              oldestKey = k;
            }
          }
        }
        if (oldestKey !== null) cache.delete(oldestKey);
        else break;
      }
    }

    async function ensureSize() {
      if (cancelState.aborted) throw makeUserCancelledError();
      if (resolvedSize > 0) {
        totalChunks = computeTotalChunks(resolvedSize);
        return resolvedSize;
      }
      await ensureMetGate();
      const u = new URL(activeBaseUrl);
      u.searchParams.set("range", "0-0");
      u.searchParams.set("rn", String(++muxRnCounter));
      const resp = await fetchYouTubeRangeBuffer(
        u.toString(),
        Math.min(20000, chunkTimeoutMs),
        cancelState,
      );
      if (resp?.finalUrl) adoptFinalUrl(resp.finalUrl);
      if (resp?.status === 403 || resp?.status === 410) {
        throw makeCodedError(
          "MEDIA_URL_EXPIRED",
          `媒体源签名链接已过期（HTTP ${resp.status}）`,
          resp.status,
        );
      }
      const clenParam = extractUrlClen(resp?.finalUrl || activeBaseUrl);
      const headerMatch = /bytes\s+0-0\/(\d+)/i.exec(
        String(resp?.contentRange || ""),
      );
      const parsed = headerMatch ? Number(headerMatch[1]) : clenParam;
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw makeCodedError(
          "MUX_SIZE_UNKNOWN",
          `无法获取媒体流总字节数（HTTP ${resp?.status ?? 0}）`,
        );
      }
      resolvedSize = parsed;
      totalChunks = computeTotalChunks(resolvedSize);
      return resolvedSize;
    }

    async function downloadSingleChunk(chunkIdx) {
      await acquireNetSlot();
      try {
        if (cancelState.aborted) throw makeUserCancelledError();
        await ensureMetGate();
        const size = await ensureSize();
        const start = chunkStartOffset(chunkIdx);
        const end = chunkEndOffset(chunkIdx, size);
        const expectedLen = end - start + 1;

        let lastErr = null;
        try {
          for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (cancelState.aborted) throw makeUserCancelledError();
            inFlightLoaded.delete(chunkIdx);
            if (attempt > 0) {
              await abortableSleep(
                retryBaseDelayMs * Math.pow(2, attempt - 1),
                cancelState,
              );
            }
            const u = new URL(activeBaseUrl);
            u.searchParams.set("range", `${start}-${end}`);
            u.searchParams.set("rn", String(++muxRnCounter));
            let resp;
            try {
              resp = await fetchYouTubeRangeBuffer(
                u.toString(),
                chunkTimeoutMs,
                cancelState,
                (chunkLoaded) => {
                  if (completedChunks.has(chunkIdx)) return;
                  inFlightLoaded.set(chunkIdx, Math.min(expectedLen, chunkLoaded));
                  onProgressTick(false);
                },
              );
            } catch (err) {
              inFlightLoaded.delete(chunkIdx);
              if (
                cancelState.aborted ||
                err?.code === "USER_CANCELLED" ||
                err?.code === "INVALID_MEDIA_URL" ||
                err?.code === "DISALLOWED_REDIRECT"
              ) {
                throw err;
              }
              lastErr = err;
              if (attempt === maxRetries) throw err;
              continue;
            }
            if (resp?.finalUrl) {
              adoptFinalUrl(resp.finalUrl);
            }
            if (resp?.status !== 200 && resp?.status !== 206) {
              inFlightLoaded.delete(chunkIdx);
              if (resp?.status === 403 || resp?.status === 410) {
                throw makeCodedError(
                  "MEDIA_URL_EXPIRED",
                  `分块 #${chunkIdx} 签名链接已过期（HTTP ${resp.status}）`,
                  resp.status,
                );
              }
              lastErr = makeCodedError(
                "MUX_CHUNK_HTTP_ERROR",
                `分块 #${chunkIdx} 请求失败（HTTP ${resp?.status ?? 0}）`,
                typeof resp?.status === "number" ? resp.status : undefined,
              );
              if (attempt === maxRetries) throw lastErr;
              continue;
            }
            const u8 = resp.buffer instanceof Uint8Array ? resp.buffer : null;
            const gotLen = u8 ? u8.byteLength : 0;
            if (gotLen !== expectedLen) {
              inFlightLoaded.delete(chunkIdx);
              lastErr = makeCodedError(
                "MUX_CHUNK_TRUNCATED",
                `分块 #${chunkIdx} 字节不完整（收到 ${gotLen}，预期 ${expectedLen}）`,
              );
              if (attempt === maxRetries) throw lastErr;
              continue;
            }
            inFlightLoaded.delete(chunkIdx);
            if (!completedChunks.has(chunkIdx)) {
              completedChunks.add(chunkIdx);
              loadedBytes += gotLen;
              onProgressTick(true);
            }
            touchCache(chunkIdx, u8);
            return u8;
          }
          throw lastErr || new Error(`分块 #${chunkIdx} 重试耗尽`);
        } finally {
          inFlightLoaded.delete(chunkIdx);
        }
      } finally {
        releaseNetSlot();
      }
    }

    function getChunk(chunkIdx) {
      if (cancelState.aborted) {
        return Promise.reject(makeUserCancelledError());
      }
      if (cache.has(chunkIdx)) {
        const entry = cache.get(chunkIdx);
        entry.lastUsed = ++useTick;
        return Promise.resolve(entry.data);
      }
      if (inFlight.has(chunkIdx)) {
        return inFlight.get(chunkIdx);
      }
      const p = downloadSingleChunk(chunkIdx).finally(() => {
        inFlight.delete(chunkIdx);
        pumpPrefetch();
      });
      inFlight.set(chunkIdx, p);
      return p;
    }

    function pumpPrefetch() {
      while (
        !cancelState.aborted &&
        prefetchQueue.length > 0 &&
        inFlight.size < concurrency
      ) {
        const nextIdx = prefetchQueue.shift();
        if (cache.has(nextIdx) || inFlight.has(nextIdx)) continue;
        getChunk(nextIdx)
          .catch(() => {})
          .finally(() => {
            pumpPrefetch();
          });
      }
    }

    function schedulePrefetchFrom(
      startChunkIdx,
      activeStartChunk = Math.max(0, startChunkIdx - 1),
      preserveProtectedEnd = false,
    ) {
      if (!totalChunks || cancelState.aborted) return;
      protectedStartChunk = Math.max(0, activeStartChunk);
      const nextEnd = Math.min(
        Math.max(0, totalChunks - 1),
        startChunkIdx + concurrency - 1,
      );
      protectedEndChunk = preserveProtectedEnd
        ? Math.max(protectedEndChunk, nextEnd)
        : nextEnd;
      prefetchQueue.length = 0;
      const limit = Math.min(totalChunks, startChunkIdx + concurrency);
      for (let idx = startChunkIdx; idx < limit; idx++) {
        if (!cache.has(idx) && !inFlight.has(idx)) {
          prefetchQueue.push(idx);
        }
      }
      pumpPrefetch();
    }

    const customSource =
      typeof CustomSourceCtor === "function"
        ? new CustomSourceCtor({
            maxCacheSize: 8 * 1024 * 1024,
            getSize: () => ensureSize(),
            read: async (start, end) => {
              if (cancelState.aborted) throw makeUserCancelledError();
              const size = await ensureSize();
              const clampedEnd = Math.min(size, end);
              const len = clampedEnd - start;
              if (len <= 0) return new Uint8Array(0);

              const firstChunk = chunkIndexForOffset(start);
              const lastChunk = chunkIndexForOffset(clampedEnd - 1);
              const isForwardHeaderProbe =
                sequentialCursorChunk >= 0 &&
                firstChunk > sequentialCursorChunk + 1 &&
                len <= LOOKAHEAD_PROBE_MAX_BYTES;

              if (isForwardHeaderProbe) {
                const anchorStart =
                  protectedStartChunk >= 0
                    ? Math.min(protectedStartChunk, sequentialCursorChunk)
                    : sequentialCursorChunk;
                protectedStartChunk = Math.max(0, anchorStart);
                protectedEndChunk = Math.max(
                  protectedEndChunk,
                  Math.min(Math.max(0, totalChunks - 1), lastChunk),
                );
              } else {
                sequentialCursorChunk = lastChunk;
                protectedStartChunk = firstChunk;
                protectedEndChunk = Math.min(
                  Math.max(0, totalChunks - 1),
                  lastChunk + concurrency,
                );
              }

              const advancePrefetch = () => {
                if (isForwardHeaderProbe) {
                  schedulePrefetchFrom(
                    sequentialCursorChunk + 1,
                    protectedStartChunk,
                    true,
                  );
                } else {
                  schedulePrefetchFrom(lastChunk + 1, firstChunk, false);
                }
              };

              if (firstChunk === lastChunk) {
                const chunkBytes = await getChunk(firstChunk);
                advancePrefetch();
                const offset = start - chunkStartOffset(firstChunk);
                return chunkBytes.slice(offset, offset + len);
              }

              const needed = [];
              for (let c = firstChunk; c <= lastChunk; c++) {
                needed.push(getChunk(c));
              }
              const chunks = await Promise.all(needed);
              advancePrefetch();
              const out = new Uint8Array(len);
              let written = 0;
              for (let i = 0; i < chunks.length; i++) {
                const c = firstChunk + i;
                const chunkBytes = chunks[i];
                const chunkStart = chunkStartOffset(c);
                const sliceStart = Math.max(0, start - chunkStart);
                const sliceEnd = Math.min(
                  chunkBytes.byteLength,
                  clampedEnd - chunkStart,
                );
                const part = chunkBytes.subarray(sliceStart, sliceEnd);
                out.set(part, written);
                written += part.byteLength;
              }
              return out;
            },
          })
        : null;

    return {
      source: customSource,
      ensureSize,
      getTotalChunks: () => totalChunks,
      getChunk,
      schedulePrefetchFrom,
      evictChunk: (idx) => {
        cache.delete(idx);
        pumpPrefetch();
      },
      getKnownSize: () => resolvedSize,
      getLoadedBytes: () => {
        let activeBytes = 0;
        for (const [idx, val] of inFlightLoaded.entries()) {
          if (!completedChunks.has(idx)) {
            activeBytes += val;
          }
        }
        const total = loadedBytes + activeBytes;
        return resolvedSize > 0 ? Math.min(resolvedSize, total) : total;
      },
      clear: () => {
        prefetchQueue.length = 0;
        inFlightLoaded.clear();
        cache.clear();
      },
    };
  }

  function invokeSaveBuffer(saveBufferFn, arrayBuffer, filename, mimeType) {
    if (typeof saveBufferFn !== "function") {
      throw makeCodedError(
        "SAVE_UNAVAILABLE",
        "当前 Offscreen 环境未提供内存文件保存回调",
      );
    }
    return saveBufferFn(arrayBuffer, filename, mimeType);
  }

  function createLinkedCancelState(signal) {
    const cancelState = {
      aborted: Boolean(disposed || signal?.aborted),
      handles: new Set(),
      abortListeners: new Set(),
    };
    activeCancelStates.add(cancelState);
    const onExternalAbort = () => {
      abortCancelState(cancelState);
    };
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    return {
      cancelState,
      detach() {
        if (signal) {
          signal.removeEventListener("abort", onExternalAbort);
        }
        activeCancelStates.delete(cancelState);
      },
    };
  }

  async function downloadDirect(payload) {
    if (!payload || typeof payload !== "object") {
      throw new Error("下载请求参数无效");
    }
    const { url, filename, signal, onProgress } = payload;
    if (!isValidGooglevideoPlaybackUrl(url)) {
      throw makeCodedError(
        "INVALID_MEDIA_URL",
        "拒绝下载：仅允许 https://*.googlevideo.com/videoplayback 地址",
      );
    }
    const cleanName = sanitizeHelperFilename(filename);
    if (!cleanName.ok) {
      throw makeCodedError("INVALID_FILENAME", `拒绝下载：${cleanName.error}`);
    }
    resolveFetch();

    const effectiveSaveOpfsFile =
      typeof payload.saveOpfsFile === "function"
        ? payload.saveOpfsFile
        : saveOpfsFile;
    const effectiveSaveBuffer =
      typeof payload.saveBuffer === "function"
        ? payload.saveBuffer
        : saveBuffer;

    const lowerName = cleanName.filename.toLowerCase();
    const acceptExt = lowerName.endsWith(".m4a")
      ? ".m4a"
      : lowerName.endsWith(".webm")
        ? ".webm"
        : ".mp4";
    const mimeType =
      acceptExt === ".m4a"
        ? "audio/mp4"
        : acceptExt === ".webm"
          ? "video/webm"
          : "video/mp4";

    const chunkSize =
      acceptExt === ".m4a"
        ? positiveSafeInt(muxConfig.audioChunkSize) ||
          (positiveSafeInt(muxConfig.chunkSize)
            ? Math.min(
                positiveSafeInt(muxConfig.chunkSize),
                DEFAULT_MUX_AUDIO_CHUNK_BYTES,
              )
            : DEFAULT_MUX_AUDIO_CHUNK_BYTES)
        : positiveSafeInt(muxConfig.chunkSize) || DEFAULT_MUX_CHUNK_BYTES;
    const initialChunkSize =
      positiveSafeInt(muxConfig.initialChunkSize) ||
      DEFAULT_MUX_INITIAL_CHUNK_BYTES;
    const progressThrottleMs =
      Number.isFinite(muxConfig.progressThrottleMs) &&
      muxConfig.progressThrottleMs >= 0
        ? muxConfig.progressThrottleMs
        : DEFAULT_MUX_PROGRESS_THROTTLE_MS;
    const concurrency =
      acceptExt === ".m4a"
        ? positiveSafeInt(muxConfig.audioConcurrency) ||
          DEFAULT_MUX_AUDIO_CONCURRENCY
        : positiveSafeInt(muxConfig.videoConcurrency) ||
          DEFAULT_MUX_VIDEO_CONCURRENCY;
    const maxRetries =
      Number.isInteger(muxConfig.maxRetries) && muxConfig.maxRetries >= 0
        ? muxConfig.maxRetries
        : DEFAULT_MUX_MAX_RETRIES;
    const retryBaseDelayMs =
      Number.isFinite(muxConfig.retryBaseDelayMs) &&
      muxConfig.retryBaseDelayMs >= 0
        ? muxConfig.retryBaseDelayMs
        : 500;
    const chunkTimeoutMs = positiveSafeInt(muxConfig.chunkTimeoutMs) || 60000;
    const maxBufferBytes =
      positiveSafeInt(muxConfig.maxBufferBytes) || MAX_IN_MEMORY_MUX_BYTES;

    const requestId = nextRuntimeRequestId("yt-dl");
    const { cancelState, detach } = createLinkedCancelState(signal);
    let saveTarget = null;
    let stream = null;
    let streamWriter = null;

    try {
      if (cancelState.aborted) throw makeUserCancelledError();
      const estSize = positiveSafeInt(payload.size) || extractUrlClen(url);
      saveTarget = await openStreamingSaveTarget({
        cleanFilename: cleanName.filename,
        mimeType,
        estimatedBytes: estSize,
        taskId: payload.taskId || requestId,
        cancelState,
        saveOpfsFileFn: effectiveSaveOpfsFile,
      });

      let lastReportedLoaded = 0;
      let lastEmitAt = 0;
      let currentStatusText = "";
      let currentPhase = "downloading";
      const emitProgress = (force = false) => {
        if (!stream || cancelState.aborted || typeof onProgress !== "function") {
          return;
        }
        const nowMs = now();
        if (
          !force &&
          progressThrottleMs > 0 &&
          nowMs - lastEmitAt < progressThrottleMs
        ) {
          return;
        }
        const knownSize = stream.getKnownSize();
        const total = knownSize || estSize;
        const totalIsExact = knownSize > 0;
        const rawLoaded = stream.getLoadedBytes();
        const boundedLoaded = total > 0 ? Math.min(total, rawLoaded) : rawLoaded;
        const loaded = Math.max(lastReportedLoaded, boundedLoaded);
        lastReportedLoaded = loaded;
        lastEmitAt = nowMs;
        const percent =
          total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
        try {
          onProgress({
            requestId,
            loaded,
            total,
            totalIsExact,
            percent,
            phase: currentPhase,
            mode: saveTarget?.mode,
            ...(currentStatusText ? { statusText: currentStatusText } : {}),
          });
        } catch {
          // Ignore caller progress callback errors
        }
      };
      const handleStatusNote = (note) => {
        const nextNote = typeof note === "string" ? note : "";
        if (nextNote === currentStatusText) return;
        currentStatusText = nextNote;
        emitProgress(true);
      };

      stream = createChunkedGooglevideoSource(
        url,
        estSize,
        {
          chunkSize,
          initialChunkSize,
          concurrency,
          maxRetries,
          maxCachedChunks: Math.max(2, concurrency + 1),
          retryBaseDelayMs,
          chunkTimeoutMs,
          CustomSourceCtor: null,
        },
        cancelState,
        emitProgress,
        handleStatusNote,
      );

      const totalBytes = await stream.ensureSize();
      if (
        saveTarget.mode === "opfs" &&
        !(await saveTarget.verifyResolvedSize(totalBytes))
      ) {
        saveTarget = createMemoryFallbackTarget();
      }

      if (!saveTarget.writable && totalBytes >= maxBufferBytes) {
        throw makeCodedError(
          "MUX_TOO_LARGE_FOR_MEMORY",
          "当前环境 OPFS 空间不足以流式落盘，且文件不小于 1 GB",
        );
      }

      const totalChunks = stream.getTotalChunks();
      stream.schedulePrefetchFrom(0);

      if (saveTarget.writable) {
        streamWriter = saveTarget.writable.getWriter();
        for (let idx = 0; idx < totalChunks; idx++) {
          if (cancelState.aborted) throw makeUserCancelledError();
          const chunk = await stream.getChunk(idx);
          stream.schedulePrefetchFrom(idx + 1);
          await streamWriter.write(chunk);
          stream.evictChunk(idx);
        }
        await streamWriter.close();
        try {
          streamWriter.releaseLock?.();
        } catch {
          // Ignore
        }
        streamWriter = null;
        currentPhase = "saving";
        emitProgress(true);
        await saveTarget.finalizeAndSave();
        return { filename: cleanName.filename, mode: saveTarget.mode };
      }

      const out = new Uint8Array(totalBytes);
      let offset = 0;
      for (let idx = 0; idx < totalChunks; idx++) {
        if (cancelState.aborted) throw makeUserCancelledError();
        const chunk = await stream.getChunk(idx);
        stream.schedulePrefetchFrom(idx + 1);
        out.set(chunk, offset);
        offset += chunk.byteLength;
        stream.evictChunk(idx);
      }
      currentPhase = "saving";
      emitProgress(true);
      await invokeSaveBuffer(
        effectiveSaveBuffer,
        out.buffer,
        cleanName.filename,
        mimeType,
      );
      return { filename: cleanName.filename, mode: "memory_buffer" };
    } catch (err) {
      if (streamWriter) {
        try {
          await streamWriter.abort?.(err);
        } catch {
          // Ignore
        }
        try {
          streamWriter.releaseLock?.();
        } catch {
          // Ignore
        }
        streamWriter = null;
      }
      await saveTarget?.abortAndCleanup?.(err);
      throw err;
    } finally {
      abortCancelState(cancelState);
      detach();
      stream?.clear();
    }
  }

  async function downloadMux(payload) {
    if (!payload || typeof payload !== "object") {
      throw makeCodedError("INVALID_MUX_PARAMS", "合流请求参数无效");
    }
    const {
      videoUrl,
      audioUrl,
      filename,
      outputContainer,
      signal,
      onProgress,
    } = payload;
    if (
      !isValidGooglevideoPlaybackUrl(videoUrl) ||
      !isValidGooglevideoPlaybackUrl(audioUrl)
    ) {
      throw makeCodedError(
        "INVALID_MEDIA_URL",
        "拒绝合流：仅允许 https://*.googlevideo.com/videoplayback 地址",
      );
    }
    if (outputContainer !== "mp4" && outputContainer !== "webm") {
      throw makeCodedError(
        "UNSUPPORTED_CONTAINER",
        "仅支持封装为 mp4 或 webm 容器",
      );
    }
    const cleanName = sanitizeHelperFilename(filename);
    if (!cleanName.ok) {
      throw makeCodedError("INVALID_FILENAME", `拒绝合流：${cleanName.error}`);
    }
    const expectedExt = `.${outputContainer}`;
    if (!cleanName.filename.toLowerCase().endsWith(expectedExt)) {
      throw makeCodedError(
        "CONTAINER_FILENAME_MISMATCH",
        `文件名后缀与目标容器（${expectedExt}）不一致`,
      );
    }
    if (!mediabunny || typeof mediabunny.Input !== "function") {
      throw makeCodedError("MEDIABUNNY_UNAVAILABLE", "合流组件尚未加载");
    }
    resolveFetch();

    const effectiveSaveOpfsFile =
      typeof payload.saveOpfsFile === "function"
        ? payload.saveOpfsFile
        : saveOpfsFile;
    const effectiveSaveBuffer =
      typeof payload.saveBuffer === "function"
        ? payload.saveBuffer
        : saveBuffer;

    const chunkSize =
      positiveSafeInt(muxConfig.chunkSize) || DEFAULT_MUX_CHUNK_BYTES;
    const audioChunkSize =
      positiveSafeInt(muxConfig.audioChunkSize) ||
      (positiveSafeInt(muxConfig.chunkSize)
        ? Math.min(chunkSize, DEFAULT_MUX_AUDIO_CHUNK_BYTES)
        : DEFAULT_MUX_AUDIO_CHUNK_BYTES);
    const initialChunkSize =
      positiveSafeInt(muxConfig.initialChunkSize) ||
      DEFAULT_MUX_INITIAL_CHUNK_BYTES;
    const progressThrottleMs =
      Number.isFinite(muxConfig.progressThrottleMs) &&
      muxConfig.progressThrottleMs >= 0
        ? muxConfig.progressThrottleMs
        : DEFAULT_MUX_PROGRESS_THROTTLE_MS;
    const videoConcurrency =
      positiveSafeInt(muxConfig.videoConcurrency) ||
      DEFAULT_MUX_VIDEO_CONCURRENCY;
    const audioConcurrency =
      positiveSafeInt(muxConfig.audioConcurrency) ||
      DEFAULT_MUX_AUDIO_CONCURRENCY;
    const maxRetries =
      Number.isInteger(muxConfig.maxRetries) && muxConfig.maxRetries >= 0
        ? muxConfig.maxRetries
        : DEFAULT_MUX_MAX_RETRIES;
    const retryBaseDelayMs =
      Number.isFinite(muxConfig.retryBaseDelayMs) &&
      muxConfig.retryBaseDelayMs >= 0
        ? muxConfig.retryBaseDelayMs
        : 500;
    const chunkTimeoutMs =
      positiveSafeInt(muxConfig.chunkTimeoutMs) || 60000;
    const maxBufferBytes =
      positiveSafeInt(muxConfig.maxBufferBytes) || MAX_IN_MEMORY_MUX_BYTES;

    const requestId = nextRuntimeRequestId("yt-mux");
    const { cancelState, detach } = createLinkedCancelState(signal);

    const mimeType = outputContainer === "webm" ? "video/webm" : "video/mp4";
    const estVideo =
      positiveSafeInt(payload.videoSize) || extractUrlClen(videoUrl);
    const estAudio =
      positiveSafeInt(payload.audioSize) || extractUrlClen(audioUrl);

    let saveTarget = null;
    let vStream = null;
    let aStream = null;
    let vInput = null;
    let aInput = null;

    try {
      if (cancelState.aborted) throw makeUserCancelledError();
      saveTarget = await openStreamingSaveTarget({
        cleanFilename: cleanName.filename,
        mimeType,
        estimatedBytes: estVideo + estAudio,
        taskId: payload.taskId || requestId,
        cancelState,
        saveOpfsFileFn: effectiveSaveOpfsFile,
      });

      if (!saveTarget.writable && estVideo + estAudio >= maxBufferBytes) {
        throw makeCodedError(
          "MUX_TOO_LARGE_FOR_MEMORY",
          "当前环境 OPFS 空间不足以流式落盘，且预计文件不小于 1 GB",
        );
      }

      let lastReportedLoaded = 0;
      let lastEmitAt = 0;
      let currentStatusText = "";
      let currentPhase = "downloading";
      const emitProgress = (force = false) => {
        if (
          !vStream ||
          !aStream ||
          cancelState.aborted ||
          typeof onProgress !== "function"
        ) {
          return;
        }
        const nowMs = now();
        if (
          !force &&
          progressThrottleMs > 0 &&
          nowMs - lastEmitAt < progressThrottleMs
        ) {
          return;
        }
        const vKnown = vStream.getKnownSize();
        const aKnown = aStream.getKnownSize();
        const total = (vKnown || estVideo) + (aKnown || estAudio);
        const totalIsExact = vKnown > 0 && aKnown > 0;
        const rawLoaded = vStream.getLoadedBytes() + aStream.getLoadedBytes();
        const boundedLoaded = total > 0 ? Math.min(total, rawLoaded) : rawLoaded;
        const loaded = Math.max(lastReportedLoaded, boundedLoaded);
        lastReportedLoaded = loaded;
        lastEmitAt = nowMs;
        const percent =
          total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
        try {
          onProgress({
            requestId,
            loaded,
            total,
            totalIsExact,
            percent,
            phase: currentPhase,
            mode: saveTarget?.mode,
            ...(currentStatusText ? { statusText: currentStatusText } : {}),
          });
        } catch {
          // Ignore caller progress callback errors
        }
      };
      const handleStatusNote = (note) => {
        const nextNote = typeof note === "string" ? note : "";
        if (nextNote === currentStatusText) return;
        currentStatusText = nextNote;
        emitProgress(true);
      };

      const videoCacheBytes =
        positiveSafeInt(muxConfig.videoCacheBytes) ||
        DEFAULT_MUX_VIDEO_CACHE_BYTES;
      const audioCacheBytes =
        positiveSafeInt(muxConfig.audioCacheBytes) ||
        DEFAULT_MUX_AUDIO_CACHE_BYTES;
      const maxVideoCachedChunks = Math.max(
        videoConcurrency + 2,
        Math.min(64, Math.max(16, Math.ceil(videoCacheBytes / chunkSize))),
      );
      const maxAudioCachedChunks = Math.max(
        audioConcurrency + 2,
        Math.min(32, Math.max(8, Math.ceil(audioCacheBytes / audioChunkSize))),
      );

      vStream = createChunkedGooglevideoSource(
        videoUrl,
        estVideo,
        {
          chunkSize,
          initialChunkSize,
          concurrency: videoConcurrency,
          maxRetries,
          maxCachedChunks: maxVideoCachedChunks,
          retryBaseDelayMs,
          chunkTimeoutMs,
          CustomSourceCtor: mediabunny.CustomSource,
        },
        cancelState,
        emitProgress,
        handleStatusNote,
      );
      aStream = createChunkedGooglevideoSource(
        audioUrl,
        estAudio,
        {
          chunkSize: audioChunkSize,
          initialChunkSize,
          concurrency: audioConcurrency,
          maxRetries,
          maxCachedChunks: maxAudioCachedChunks,
          retryBaseDelayMs,
          chunkTimeoutMs,
          CustomSourceCtor: mediabunny.CustomSource,
        },
        cancelState,
        emitProgress,
        handleStatusNote,
      );

      const [resolvedVSize, resolvedASize] = await Promise.all([
        vStream.ensureSize(),
        aStream.ensureSize(),
      ]);
      if (
        saveTarget.mode === "opfs" &&
        !(await saveTarget.verifyResolvedSize(resolvedVSize + resolvedASize))
      ) {
        saveTarget = createMemoryFallbackTarget();
      }
      if (
        !saveTarget.writable &&
        resolvedVSize + resolvedASize >= maxBufferBytes
      ) {
        throw makeCodedError(
          "MUX_TOO_LARGE_FOR_MEMORY",
          "当前环境 OPFS 空间不足以流式落盘，且文件不小于 1 GB",
        );
      }

      vInput = new mediabunny.Input({
        source: vStream.source,
        formats: [mediabunny.MP4, mediabunny.WEBM],
      });
      aInput = new mediabunny.Input({
        source: aStream.source,
        formats: [mediabunny.MP4, mediabunny.WEBM],
      });

      const [vTrack, aTrack] = await Promise.all([
        vInput.getPrimaryVideoTrack(),
        aInput.getPrimaryAudioTrack(),
      ]);
      if (!vTrack) {
        throw makeCodedError("MUX_NO_VIDEO_TRACK", "视频流中未找到主视频轨");
      }
      if (!aTrack) {
        throw makeCodedError("MUX_NO_AUDIO_TRACK", "音频流中未找到主音轨");
      }

      const [vCodec, aCodec, vDecoderConfig, aDecoderConfig] =
        await Promise.all([
          vTrack.getCodec(),
          aTrack.getCodec(),
          vTrack.getDecoderConfig(),
          aTrack.getDecoderConfig(),
        ]);
      if (!vCodec || !aCodec) {
        throw makeCodedError(
          "MUX_CODEC_UNSUPPORTED",
          `音视频编码不支持转封装（video=${vCodec || "未知"}, audio=${aCodec || "未知"}）`,
        );
      }

      const isAv1Mp4 = outputContainer === "mp4" && isAv1VideoCodec(vCodec);
      let av1SeqHeaderObu = null;
      let capturedMoov = null;

      if (isAv1Mp4 && typeof saveTarget.setBeforeClose === "function") {
        saveTarget.setBeforeClose(async ({ maxWrittenEnd, writePatch }) => {
          if (
            !av1SeqHeaderObu ||
            !capturedMoov ||
            capturedMoov.position < 0 ||
            capturedMoov.position + capturedMoov.data.byteLength !==
              maxWrittenEnd
          ) {
            return;
          }
          const patchedMoov = patchAv1ConfigInMoov(
            capturedMoov.data,
            av1SeqHeaderObu,
          );
          if (patchedMoov) {
            await writePatch({
              type: "write",
              position: capturedMoov.position,
              data: patchedMoov,
            });
          }
        });
      }

      const format =
        outputContainer === "webm"
          ? new mediabunny.WebMOutputFormat()
          : new mediabunny.Mp4OutputFormat({
              fastStart: false,
              ...(isAv1Mp4
                ? {
                    onMoov(data, position) {
                      capturedMoov = { data, position };
                    },
                  }
                : {}),
            });
      const target = saveTarget.writable
        ? new mediabunny.StreamTarget(saveTarget.writable, {
            chunked: true,
            chunkSize: 8 * 1024 * 1024,
          })
        : new mediabunny.BufferTarget();
      const output = new mediabunny.Output({ format, target });

      const vOut = new mediabunny.EncodedVideoPacketSource(vCodec);
      const aOut = new mediabunny.EncodedAudioPacketSource(aCodec);
      output.addVideoTrack(vOut, { rotation: vTrack.rotation });
      output.addAudioTrack(aOut);

      await output.start();

      const vSink = new mediabunny.EncodedPacketSink(vTrack);
      const aSink = new mediabunny.EncodedPacketSink(aTrack);
      const vIter = vSink.packets()[Symbol.asyncIterator]();
      const aIter = aSink.packets()[Symbol.asyncIterator]();

      let [vNext, aNext] = await Promise.all([vIter.next(), aIter.next()]);
      let vFirst = true;
      let aFirst = true;

      while (!vNext.done || !aNext.done) {
        if (cancelState.aborted) throw makeUserCancelledError();
        const takeVideo =
          !vNext.done &&
          (aNext.done || vNext.value.timestamp <= aNext.value.timestamp);
        if (takeVideo) {
          if (isAv1Mp4 && !av1SeqHeaderObu && vNext.value?.data) {
            av1SeqHeaderObu = extractAv1SequenceHeaderObu(vNext.value.data);
          }
          await vOut.add(
            vNext.value,
            vFirst && vDecoderConfig
              ? { decoderConfig: vDecoderConfig }
              : undefined,
          );
          vFirst = false;
          vNext = await vIter.next();
        } else {
          await aOut.add(
            aNext.value,
            aFirst && aDecoderConfig
              ? { decoderConfig: aDecoderConfig }
              : undefined,
          );
          aFirst = false;
          aNext = await aIter.next();
        }
      }

      if (
        isAv1Mp4 &&
        !av1SeqHeaderObu &&
        vDecoderConfig &&
        typeof vDecoderConfig === "object"
      ) {
        av1SeqHeaderObu = extractAv1SequenceHeaderFromAv1C(
          vDecoderConfig.description,
        );
      }

      vOut.close();
      aOut.close();
      currentPhase = "muxing";
      emitProgress(true);
      await output.finalize();

      currentPhase = "saving";
      emitProgress(true);
      if (saveTarget.writable) {
        await saveTarget.finalizeAndSave();
      } else {
        let outBuf = target.buffer;
        if (!outBuf || outBuf.byteLength === 0) {
          throw makeCodedError("MUX_EMPTY_OUTPUT", "合流输出为空");
        }
        if (isAv1Mp4 && av1SeqHeaderObu) {
          const patched = patchAv1ConfigInMp4Buffer(outBuf, av1SeqHeaderObu);
          if (patched) {
            outBuf = patched.buffer.slice(
              patched.byteOffset,
              patched.byteOffset + patched.byteLength,
            );
          }
        }
        if (outBuf.byteLength >= maxBufferBytes) {
          throw makeCodedError(
            "MUX_TOO_LARGE_FOR_MEMORY",
            "内存合流输出不小于 1 GB，已中止",
          );
        }
        await invokeSaveBuffer(
          effectiveSaveBuffer,
          outBuf,
          cleanName.filename,
          mimeType,
        );
      }

      return {
        filename: cleanName.filename,
        mode: saveTarget.mode,
      };
    } catch (err) {
      await saveTarget?.abortAndCleanup?.(err);
      throw err;
    } finally {
      abortCancelState(cancelState);
      detach();
      vStream?.clear();
      aStream?.clear();
      try {
        vInput?.dispose?.();
      } catch {
        // Ignore
      }
      try {
        aInput?.dispose?.();
      } catch {
        // Ignore
      }
    }
  }

  function cleanupStaleOpfsTempFiles() {
    return cleanupLeftoverYouTubeOpfsTempFiles({
      storage: resolveOpfsStorage(),
      locks: resolveWebLocks(),
      now,
      activeNames: activeOpfsTempNames,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const cs of Array.from(activeCancelStates)) {
      abortCancelState(cs);
    }
    activeCancelStates.clear();
    for (const entry of pendingOembedMap.values()) {
      if (!entry.settled) {
        try {
          entry.abortController?.abort();
        } catch {}
      }
    }
    pendingOembedMap.clear();
  }

  return {
    getVisitorData,
    requestPrefetch,
    requestPlayer,
    downloadDirect,
    downloadMux,
    cleanupStaleOpfsTempFiles,
    dispose,
  };
}
