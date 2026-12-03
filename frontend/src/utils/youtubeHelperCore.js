// Shared YouTube media core reused by the DokiTool Chrome MV3 extension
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
  MIN_YOUTUBE_HELPER_VERSION,
  extractVisitorDataFromSwResponse,
  isHelperVersionSupported,
  isValidGooglevideoPlaybackUrl,
  isValidSignatureTimestamp,
  isValidTVHTML5Client,
  isValidVisitorDataToken,
  isValidYouTubeVideoId,
  sanitizeHelperFilename,
} from "./youtube/helperValidation.js";
import { buildTVHTML5PlayerPayload, sanitizePlayerApiResponse } from "./youtube/playerPayload.js";
import { extractUrlClen } from "./youtube/muxSelector.js";

export * from "./youtube/helperValidation.js";
export {
  buildTVHTML5PlayerPayload,
  sanitizePlayerApiResponse,
  sanitizeVideoDetails,
} from "./youtube/playerPayload.js";
export * from "./youtube/muxSelector.js";

export const YOUTUBE_OPFS_TEMP_PREFIX = "dokitool-yt-tmp-";
export const YOUTUBE_FILE_PICKER_ID = "dokitool-youtube";
export const DEFAULT_OPFS_CLEANUP_DELAY_MS = 120 * 1000;
export const MAX_OPFS_CLEANUP_DELAY_MS = 30 * 60 * 1000;
export const OPFS_CLEANUP_BYTES_PER_SECOND = 5 * 1024 * 1024;
export const OPFS_STALE_TEMP_MAX_AGE_MS = 60 * 60 * 1000;
export const OPFS_QUOTA_HEADROOM_FACTOR = 1.2;

export function computeOpfsCleanupDelayMs(byteLength) {
  const bytes = Math.max(0, Number(byteLength) || 0);
  const estimatedMs = Math.ceil(bytes / OPFS_CLEANUP_BYTES_PER_SECOND) * 1000;
  return Math.min(
    MAX_OPFS_CLEANUP_DELAY_MS,
    Math.max(DEFAULT_OPFS_CLEANUP_DELAY_MS, estimatedMs),
  );
}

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

export const YOUTUBE_HELPER_REQUEST_EVENT = "dokitool:youtube-helper:request";
export const YOUTUBE_HELPER_RESPONSE_EVENT = "dokitool:youtube-helper:response";
export const YOUTUBE_HELPER_PROGRESS_EVENT = "dokitool:youtube-helper:progress";

export const YOUTUBE_SW_DATA_URL = "https://www.youtube.com/sw.js_data";
export const YOUTUBE_PLAYER_API_URL =
  "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
export const VISITOR_DATA_TTL_MS = 30 * 60 * 1000;

function parseDetail(rawDetail) {
  if (typeof rawDetail !== "string" || !rawDetail) return null;
  try {
    const parsed = JSON.parse(rawDetail);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function dispatchBridgeEvent(eventTarget, eventName, payloadObj) {
  if (!eventTarget || typeof eventTarget.dispatchEvent !== "function") return;
  const jsonText = JSON.stringify(payloadObj);
  const EventCtor =
    (typeof window !== "undefined" && window.CustomEvent) ||
    globalThis.CustomEvent;
  if (typeof EventCtor === "function") {
    eventTarget.dispatchEvent(new EventCtor(eventName, { detail: jsonText }));
  }
}

let opfsTempCounter = 0;

export async function cleanupLeftoverYouTubeOpfsTempFiles(options) {
  const opts = options || {};
  const nav =
    (opts.pageWindow && opts.pageWindow.navigator) ||
    (typeof navigator !== "undefined" ? navigator : null);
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

export function createUserscriptController(options = {}) {
  const {
    gmXmlhttpRequest,
    gmDownload,
    eventTarget = typeof window !== "undefined" ? window : globalThis,
    pageWindow = (typeof document !== "undefined" && document?.defaultView) ||
      (typeof window !== "undefined" ? window : globalThis),
    opfsStorage = null,
    webLocks = null,
    now = () => Date.now(),
    version = MIN_YOUTUBE_HELPER_VERSION,
    mediabunny = null,
    muxConfig = {},
    saveBuffer = null,
    saveOpfsFile = null,
  } = options;

  let memoryVisitorCache = null;
  const activeDownloads = new Map();
  const activeOpfsTempNames = new Set();
  let muxRnCounter = 0;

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
    return (
      opfsStorage ||
      pageWindow?.navigator?.storage ||
      (typeof navigator !== "undefined" ? navigator.storage : null)
    );
  }

  function resolveWebLocks() {
    return (
      webLocks ||
      pageWindow?.navigator?.locks ||
      (typeof navigator !== "undefined" ? navigator.locks : null)
    );
  }

  function scheduleCleanupTimer(fn, delayMs) {
    const timer =
      typeof pageWindow?.setTimeout === "function"
        ? pageWindow.setTimeout(fn, delayMs)
        : setTimeout(fn, delayMs);
    timer?.unref?.();
    return timer;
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

  async function openPickerSaveTarget({
    cleanFilename,
    mimeType,
    fileDescription,
    acceptExt,
    cancelState,
  }) {
    if (typeof pageWindow?.showSaveFilePicker !== "function") {
      return null;
    }
    try {
      const fileHandle = await pageWindow.showSaveFilePicker({
        id: YOUTUBE_FILE_PICKER_ID,
        suggestedName: cleanFilename,
        types: [
          {
            description: fileDescription,
            accept: { [mimeType]: [acceptExt] },
          },
        ],
      });
      if (cancelState.aborted) throw makeUserCancelledError();
      const rawWritable = await fileHandle.createWritable();
      const wrapped = wrapLocalWritableStream(rawWritable);
      if (!wrapped.stream) return null;
      let finalized = false;
      return {
        mode: "stream_picker",
        writable: wrapped.stream,
        setBeforeClose: wrapped.setBeforeClose,
        tempName: null,
        async verifyResolvedSize() {
          return true;
        },
        async finalizeAndSave() {
          finalized = true;
        },
        async abortAndCleanup(reason) {
          if (finalized) return;
          await wrapped.forceAbort(reason);
        },
      };
    } catch (pickerErr) {
      if (
        cancelState.aborted ||
        pickerErr?.name === "AbortError" ||
        pickerErr?.code === "USER_CANCELLED"
      ) {
        throw makeUserCancelledError();
      }
      return null;
    }
  }

  async function openStreamingSaveTarget({
    cleanFilename,
    mimeType,
    fileDescription,
    acceptExt,
    estimatedBytes,
    taskId,
    cancelState,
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
          const cleanupImmediate = async (reason) => {
            if (cleaned) return;
            cleaned = true;
            if (!streamClosedCleanly) {
              await wrapped.forceAbort(reason);
            }
            try {
              await opfsRoot.removeEntry(tempName);
            } catch {
              // Ignore if already removed
            }
            activeOpfsTempNames.delete(tempName);
            releaseWebLock();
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
              const delayMs =
                Number.isFinite(muxConfig.opfsCleanupDelayMs) &&
                muxConfig.opfsCleanupDelayMs >= 0
                  ? muxConfig.opfsCleanupDelayMs
                  : computeOpfsCleanupDelayMs(file.size);

              if (typeof saveOpfsFile === "function") {
                await saveOpfsFile(file, cleanFilename, mimeType, tempName);
                const removeTemp = async () => {
                  if (cleaned) return;
                  cleaned = true;
                  try {
                    await opfsRoot.removeEntry(tempName);
                  } catch {
                    // Ignore
                  }
                  activeOpfsTempNames.delete(tempName);
                  releaseWebLock();
                };
                if (delayMs === 0) {
                  await removeTemp();
                } else {
                  scheduleCleanupTimer(() => {
                    void removeTemp();
                  }, delayMs);
                }
                return;
              }

              const doc =
                pageWindow?.document ||
                (typeof document !== "undefined" ? document : null);
              const URLObj = pageWindow?.URL || globalThis.URL;
              if (
                !doc ||
                typeof doc.createElement !== "function" ||
                typeof URLObj?.createObjectURL !== "function"
              ) {
                await cleanupImmediate();
                throw makeCodedError(
                  "SAVE_UNAVAILABLE",
                  "当前环境无法触发 OPFS 文件下载",
                );
              }
              const blobUrl = URLObj.createObjectURL(file);
              try {
                const anchor = doc.createElement("a");
                anchor.href = blobUrl;
                anchor.download = cleanFilename;
                anchor.rel = "noopener";
                anchor.style.display = "none";
                (doc.body || doc.documentElement)?.appendChild?.(anchor);
                anchor.click();
                anchor.remove?.();
              } catch (clickErr) {
                try {
                  URLObj.revokeObjectURL?.(blobUrl);
                } catch {
                  // Ignore
                }
                await cleanupImmediate();
                throw clickErr;
              }

              const delayedCleanup = async () => {
                if (cleaned) return;
                cleaned = true;
                try {
                  URLObj.revokeObjectURL?.(blobUrl);
                } catch {
                  // Ignore
                }
                try {
                  await opfsRoot.removeEntry(tempName);
                } catch {
                  // Ignore
                }
                activeOpfsTempNames.delete(tempName);
                releaseWebLock();
              };
              if (delayMs === 0) {
                await delayedCleanup();
              } else {
                scheduleCleanupTimer(() => {
                  void delayedCleanup();
                }, delayMs);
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
          // Non-abort OPFS initialization error -> fall through to showSaveFilePicker
        }
      }
    }

    const pickerTarget = await openPickerSaveTarget({
      cleanFilename,
      mimeType,
      fileDescription,
      acceptExt,
      cancelState,
    });
    if (pickerTarget) {
      return pickerTarget;
    }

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

  function positiveSafeInt(val) {
    const n = typeof val === "string" ? Number(val.trim()) : Number(val);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }

  function readCachedVisitorData() {
    const current = now();
    if (
      memoryVisitorCache &&
      typeof memoryVisitorCache.expiresAt === "number" &&
      current < memoryVisitorCache.expiresAt &&
      isValidVisitorDataToken(memoryVisitorCache.value)
    ) {
      return memoryVisitorCache.value.trim();
    }
    memoryVisitorCache = null;
    return "";
  }

  function writeCachedVisitorData(value) {
    if (!isValidVisitorDataToken(value)) return;
    memoryVisitorCache = {
      value: value.trim(),
      expiresAt: now() + VISITOR_DATA_TTL_MS,
    };
  }

  function gmRequest(reqConfig) {
    return new Promise((resolve, reject) => {
      if (typeof gmXmlhttpRequest !== "function") {
        reject(new Error("GM_xmlhttpRequest 不可用"));
        return;
      }
      gmXmlhttpRequest({
        ...reqConfig,
        anonymous: true,
        onload(response) {
          resolve(response);
        },
        onerror() {
          reject(new Error("请求 YouTube 接口网络失败"));
        },
        ontimeout() {
          reject(new Error("请求 YouTube 接口超时"));
        },
      });
    });
  }

  async function getVisitorData() {
    const cached = readCachedVisitorData();
    if (cached) return cached;
    const resp = await gmRequest({
      method: "GET",
      url: YOUTUBE_SW_DATA_URL,
      timeout: 10000,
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

  async function fetchYouTubeOembed(videoId) {
    if (!isValidYouTubeVideoId(videoId)) return null;
    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId.trim()}`)}&format=json`;
      const oembedResp = await gmRequest({
        method: "GET",
        url: oembedUrl,
        timeout: 8000,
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

  async function handlePrefetchAction(payload) {
    if (!payload || typeof payload !== "object") {
      throw new Error("预取请求参数无效");
    }
    const videoId = typeof payload.video_id === "string" ? payload.video_id.trim() : "";
    if (!isValidYouTubeVideoId(videoId)) {
      throw new Error("非法的 video_id");
    }
    const [visitorSettled, oembedSettled] = await Promise.allSettled([
      getVisitorData(),
      fetchYouTubeOembed(videoId),
    ]);
    return {
      visitorData:
        visitorSettled.status === "fulfilled" &&
        typeof visitorSettled.value === "string"
          ? visitorSettled.value
          : "",
      oembed:
        oembedSettled.status === "fulfilled" ? oembedSettled.value : null,
    };
  }

  async function handlePlayerAction(payload) {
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

    let visitorData = isValidVisitorDataToken(payload.visitor_data)
      ? payload.visitor_data.trim()
      : "";
    if (!visitorData) {
      try {
        visitorData = await getVisitorData();
      } catch {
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
      "User-Agent":
        "Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1",
      "X-YouTube-Client-Name": "7",
      "X-YouTube-Client-Version": client.version,
      Origin: "https://www.youtube.com",
      Referer: "https://www.youtube.com/tv",
    };
    if (visitorData) {
      headers["X-Goog-Visitor-Id"] = visitorData;
    }

    const resp = await gmRequest({
      method: "POST",
      url: YOUTUBE_PLAYER_API_URL,
      timeout: 15000,
      headers,
      data: JSON.stringify(requestBody),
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
      parsed.playabilityStatus?.status === "OK" &&
      (!parsed.videoDetails ||
        typeof parsed.videoDetails.title !== "string" ||
        !parsed.videoDetails.title.trim())
    ) {
      try {
        const oembed =
          prefetchedOembed || (await fetchYouTubeOembed(video_id));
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

  function runLegacyGmDownload(requestId, rawUrl, cleanFilename) {
    return new Promise((resolve, reject) => {
      if (typeof gmDownload !== "function") {
        reject(new Error("GM_download 不可用"));
        return;
      }
      const lowerName = cleanFilename.toLowerCase();
      const useNativeMode =
        lowerName.endsWith(".m4a") || lowerName.endsWith(".webm");
      const handle = gmDownload({
        url: rawUrl.trim(),
        name: cleanFilename,
        saveAs: false,
        anonymous: true,
        ...(useNativeMode ? { mode: "native" } : {}),
        onprogress(progress) {
          const loaded = Number(progress?.loaded ?? progress?.done ?? 0);
          const total = Number(progress?.total ?? progress?.totalSize ?? 0);
          const percent =
            total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
          dispatchBridgeEvent(eventTarget, YOUTUBE_HELPER_PROGRESS_EVENT, {
            requestId,
            loaded: Number.isFinite(loaded) && loaded > 0 ? loaded : 0,
            total: Number.isFinite(total) && total > 0 ? total : 0,
            percent,
            mode: "gm_download",
          });
        },
        onload() {
          activeDownloads.delete(requestId);
          resolve({ filename: cleanFilename, mode: "gm_download" });
        },
        onerror(err) {
          activeDownloads.delete(requestId);
          const detail =
            err && typeof err.error === "string" ? ` (${err.error})` : "";
          reject(new Error(`GM_download 保存失败${detail}`));
        },
        ontimeout() {
          activeDownloads.delete(requestId);
          reject(new Error("GM_download 保存超时"));
        },
      });
      if (handle && typeof handle.abort === "function") {
        activeDownloads.set(requestId, handle);
      }
    });
  }

  async function handleDownloadAction(requestId, payload) {
    if (!payload || typeof payload !== "object") {
      throw new Error("下载请求参数无效");
    }
    const { url, filename } = payload;
    if (!isValidGooglevideoPlaybackUrl(url)) {
      throw new Error(
        "拒绝下载：仅允许 https://*.googlevideo.com/videoplayback 地址",
      );
    }
    const cleanName = sanitizeHelperFilename(filename);
    if (!cleanName.ok) {
      throw new Error(`拒绝下载：${cleanName.error}`);
    }

    if (typeof gmXmlhttpRequest !== "function") {
      return runLegacyGmDownload(requestId, url, cleanName.filename);
    }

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
    const fileDescription =
      acceptExt === ".m4a"
        ? "M4A Audio"
        : acceptExt === ".webm"
          ? "WebM Media"
          : "MP4 Video";

    const chunkSize =
      acceptExt === ".m4a"
        ? positiveSafeInt(muxConfig.audioChunkSize) ||
          (positiveSafeInt(muxConfig.chunkSize)
            ? Math.min(positiveSafeInt(muxConfig.chunkSize), DEFAULT_MUX_AUDIO_CHUNK_BYTES)
            : DEFAULT_MUX_AUDIO_CHUNK_BYTES)
        : positiveSafeInt(muxConfig.chunkSize) || DEFAULT_MUX_CHUNK_BYTES;
    const initialChunkSize =
      positiveSafeInt(muxConfig.initialChunkSize) || DEFAULT_MUX_INITIAL_CHUNK_BYTES;
    const progressThrottleMs =
      Number.isFinite(muxConfig.progressThrottleMs) && muxConfig.progressThrottleMs >= 0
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

    const cancelState = {
      aborted: false,
      handles: new Set(),
      abortListeners: new Set(),
    };
    let saveTarget = null;
    let stream = null;
    let streamWriter = null;

    activeDownloads.set(requestId, {
      abort() {
        abortCancelState(cancelState);
      },
    });

    try {
      const estSize = positiveSafeInt(payload.size) || extractUrlClen(url);
      saveTarget = await openStreamingSaveTarget({
        cleanFilename: cleanName.filename,
        mimeType,
        fileDescription,
        acceptExt,
        estimatedBytes: estSize,
        taskId: payload.taskId || requestId,
        cancelState,
      });

      let lastReportedLoaded = 0;
      let lastEmitAt = 0;
      let currentStatusText = "";
      let currentPhase = "downloading";
      const emitProgress = (force = false) => {
        if (!stream || cancelState.aborted) return;
        const nowMs = now();
        if (!force && progressThrottleMs > 0 && nowMs - lastEmitAt < progressThrottleMs) {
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
        dispatchBridgeEvent(eventTarget, YOUTUBE_HELPER_PROGRESS_EVENT, {
          requestId,
          loaded,
          total,
          totalIsExact,
          percent,
          phase: currentPhase,
          mode: saveTarget?.mode,
          ...(currentStatusText ? { statusText: currentStatusText } : {}),
        });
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
        saveTarget =
          (await openPickerSaveTarget({
            cleanFilename: cleanName.filename,
            mimeType,
            fileDescription,
            acceptExt,
            cancelState,
          })) || {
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

      if (!saveTarget.writable && totalBytes >= maxBufferBytes) {
        stream.clear();
        activeDownloads.delete(requestId);
        if (typeof gmDownload === "function") {
          return runLegacyGmDownload(requestId, url, cleanName.filename);
        }
        throw makeCodedError(
          "MUX_TOO_LARGE_FOR_MEMORY",
          "当前环境不支持流式落盘，且文件不小于 1 GB",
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
      await defaultSaveBufferToPage(out.buffer, cleanName.filename, mimeType);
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
      activeDownloads.delete(requestId);
      stream?.clear();
    }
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

  function gmRequestRangeBuffer(reqUrl, timeoutMs, cancelState, onChunkProgress) {
    return new Promise((resolve, reject) => {
      if (cancelState.aborted) {
        reject(makeUserCancelledError());
        return;
      }
      if (typeof gmXmlhttpRequest !== "function") {
        reject(makeCodedError("GM_XHR_UNAVAILABLE", "GM_xmlhttpRequest 不可用"));
        return;
      }
      if (!isValidGooglevideoPlaybackUrl(reqUrl)) {
        reject(
          makeCodedError(
            "INVALID_MEDIA_URL",
            "拒绝请求：仅允许 https://*.googlevideo.com/videoplayback 地址",
          ),
        );
        return;
      }
      let finished = false;
      let handle = null;
      const onCancel = () => {
        if (finished) return;
        finished = true;
        try {
          handle?.abort?.();
        } catch {
          // Ignore abort errors
        }
        reject(makeUserCancelledError());
      };
      cancelState.abortListeners.add(onCancel);
      const finish = (fn) => {
        if (finished) return;
        finished = true;
        cancelState.abortListeners.delete(onCancel);
        if (handle) cancelState.handles.delete(handle);
        fn();
      };
      handle = gmXmlhttpRequest({
        method: "GET",
        url: reqUrl,
        responseType: "arraybuffer",
        anonymous: true,
        timeout: timeoutMs,
        ...(typeof onChunkProgress === "function"
          ? {
              onprogress(ev) {
                if (finished || cancelState.aborted) return;
                const chunkLoaded = Number(ev?.loaded);
                if (Number.isFinite(chunkLoaded) && chunkLoaded >= 0) {
                  onChunkProgress(chunkLoaded);
                }
              },
            }
          : {}),
        onload(response) {
          finish(() => resolve(response));
        },
        onerror() {
          finish(() => reject(new Error("读取媒体分块网络失败")));
        },
        ontimeout() {
          finish(() => reject(new Error("读取媒体分块超时")));
        },
        onabort() {
          finish(() => reject(makeUserCancelledError()));
        },
      });
      if (handle && !finished) {
        cancelState.handles.add(handle);
      }
    });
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
        // Pass 1: Strictly evict already-consumed chunks strictly behind the active
        // read cursor first so unconsumed mdat / lookahead chunks are never evicted
        // ahead of older consumed chunks.
        if (protectedStartChunk > 0) {
          for (const [k, v] of cache.entries()) {
            if (k === chunkIdx || k >= protectedStartChunk) continue;
            if (v.lastUsed < oldestTick) {
              oldestTick = v.lastUsed;
              oldestKey = k;
            }
          }
        }
        // Pass 2: Evict oldest chunk outside the protected [start..end] window.
        if (oldestKey === null) {
          for (const [k, v] of cache.entries()) {
            if (k === chunkIdx || isProtectedChunk(k)) continue;
            if (v.lastUsed < oldestTick) {
              oldestTick = v.lastUsed;
              oldestKey = k;
            }
          }
        }
        // Pass 3: Absolute last resort if the protected window itself exceeds maxCachedChunks.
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
      const resp = await gmRequestRangeBuffer(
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
        String(resp?.responseHeaders || ""),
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
              resp = await gmRequestRangeBuffer(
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
                err?.code === "INVALID_MEDIA_URL"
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
            const rawBuf = resp?.response;
            const u8 =
              rawBuf instanceof Uint8Array
                ? rawBuf
                : rawBuf instanceof ArrayBuffer
                  ? new Uint8Array(rawBuf)
                  : ArrayBuffer.isView(rawBuf)
                    ? new Uint8Array(
                        rawBuf.buffer,
                        rawBuf.byteOffset,
                        rawBuf.byteLength,
                      )
                    : null;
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
                // Mediabunny is peeking ahead at an upcoming moof/sidx box while
                // still consuming the current fragment's mdat chunks: keep the
                // active mdat window protected instead of jumping past it!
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

  function defaultSaveBufferToPage(arrayBuffer, filename, mimeType) {
    if (typeof saveBuffer === "function") {
      return saveBuffer(arrayBuffer, filename, mimeType);
    }
    const doc =
      pageWindow?.document ||
      (typeof document !== "undefined" ? document : null);
    const BlobCtor = pageWindow?.Blob || globalThis.Blob;
    const URLObj = pageWindow?.URL || globalThis.URL;
    if (
      !doc ||
      typeof doc.createElement !== "function" ||
      typeof BlobCtor !== "function" ||
      typeof URLObj?.createObjectURL !== "function"
    ) {
      throw makeCodedError(
        "SAVE_UNAVAILABLE",
        "当前环境无法触发内存合流文件下载",
      );
    }
    const blob = new BlobCtor([arrayBuffer], { type: mimeType });
    const blobUrl = URLObj.createObjectURL(blob);
    try {
      const anchor = doc.createElement("a");
      anchor.href = blobUrl;
      anchor.download = filename;
      anchor.rel = "noopener";
      anchor.style.display = "none";
      (doc.body || doc.documentElement)?.appendChild?.(anchor);
      anchor.click();
      anchor.remove?.();
    } finally {
      setTimeout(() => {
        try {
          URLObj.revokeObjectURL(blobUrl);
        } catch {
          // Ignore revoke errors
        }
      }, 30000);
    }
  }

  async function handleMuxDownloadAction(requestId, payload) {
    if (!payload || typeof payload !== "object") {
      throw makeCodedError("INVALID_MUX_PARAMS", "合流请求参数无效");
    }
    const { videoUrl, audioUrl, filename, outputContainer } = payload;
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
    if (typeof gmXmlhttpRequest !== "function") {
      throw makeCodedError("GM_XHR_UNAVAILABLE", "GM_xmlhttpRequest 不可用");
    }

    const chunkSize = positiveSafeInt(muxConfig.chunkSize) || DEFAULT_MUX_CHUNK_BYTES;
    const audioChunkSize =
      positiveSafeInt(muxConfig.audioChunkSize) ||
      (positiveSafeInt(muxConfig.chunkSize)
        ? Math.min(chunkSize, DEFAULT_MUX_AUDIO_CHUNK_BYTES)
        : DEFAULT_MUX_AUDIO_CHUNK_BYTES);
    const initialChunkSize =
      positiveSafeInt(muxConfig.initialChunkSize) || DEFAULT_MUX_INITIAL_CHUNK_BYTES;
    const progressThrottleMs =
      Number.isFinite(muxConfig.progressThrottleMs) && muxConfig.progressThrottleMs >= 0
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

    const cancelState = {
      aborted: false,
      handles: new Set(),
      abortListeners: new Set(),
      writable: null,
    };
    activeDownloads.set(requestId, {
      abort() {
        abortCancelState(cancelState);
      },
    });

    const mimeType = outputContainer === "webm" ? "video/webm" : "video/mp4";
    const fileDescription =
      outputContainer === "webm" ? "WebM Video" : "MP4 Video";
    const acceptExt = `.${outputContainer}`;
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
      saveTarget = await openStreamingSaveTarget({
        cleanFilename: cleanName.filename,
        mimeType,
        fileDescription,
        acceptExt,
        estimatedBytes: estVideo + estAudio,
        taskId: payload.taskId || requestId,
        cancelState,
      });

      if (!saveTarget.writable && estVideo + estAudio >= maxBufferBytes) {
        throw makeCodedError(
          "MUX_TOO_LARGE_FOR_MEMORY",
          "当前环境不支持流式落盘（OPFS / showSaveFilePicker），且预计文件不小于 1 GB",
        );
      }

      let lastReportedLoaded = 0;
      let lastEmitAt = 0;
      let currentStatusText = "";
      let currentPhase = "downloading";
      const emitProgress = (force = false) => {
        if (!vStream || !aStream || cancelState.aborted) return;
        const nowMs = now();
        if (!force && progressThrottleMs > 0 && nowMs - lastEmitAt < progressThrottleMs) {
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
        dispatchBridgeEvent(eventTarget, YOUTUBE_HELPER_PROGRESS_EVENT, {
          requestId,
          loaded,
          total,
          totalIsExact,
          percent,
          phase: currentPhase,
          mode: saveTarget?.mode,
          ...(currentStatusText ? { statusText: currentStatusText } : {}),
        });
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
        saveTarget =
          (await openPickerSaveTarget({
            cleanFilename: cleanName.filename,
            mimeType,
            fileDescription,
            acceptExt,
            cancelState,
          })) || {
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
      if (
        !saveTarget.writable &&
        resolvedVSize + resolvedASize >= maxBufferBytes
      ) {
        throw makeCodedError(
          "MUX_TOO_LARGE_FOR_MEMORY",
          "当前环境不支持流式落盘（OPFS / showSaveFilePicker），且文件不小于 1 GB",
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
        await defaultSaveBufferToPage(outBuf, cleanName.filename, mimeType);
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
      activeDownloads.delete(requestId);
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

  async function handleRequestObject(message) {
    if (!message || typeof message !== "object") {
      return null;
    }
    const { requestId, action, payload } = message;
    if (typeof requestId !== "string" || !requestId.trim()) {
      return null;
    }
    try {
      switch (action) {
        case "ping":
          return {
            requestId,
            ok: true,
            data: {
              version,
              name: "DokiTool YouTube Helper",
            },
          };
        case "prefetch": {
          const data = await handlePrefetchAction(payload);
          return { requestId, ok: true, data };
        }
        case "player": {
          const data = await handlePlayerAction(payload);
          return { requestId, ok: true, data };
        }
        case "download": {
          const data = await handleDownloadAction(requestId, payload);
          return { requestId, ok: true, data };
        }
        case "mux_download": {
          const data = await handleMuxDownloadAction(requestId, payload);
          return { requestId, ok: true, data };
        }
        case "cancel_download": {
          const targetId = payload?.targetRequestId;
          if (typeof targetId === "string" && activeDownloads.has(targetId)) {
            const handle = activeDownloads.get(targetId);
            activeDownloads.delete(targetId);
            try {
              handle.abort();
            } catch {
              // Ignore abort errors
            }
          }
          return { requestId, ok: true, data: { cancelled: true } };
        }
        default:
          return {
            requestId,
            ok: false,
            error: {
              code: "UNSUPPORTED_ACTION",
              message: "不支持的助手操作",
            },
          };
      }
    } catch (error) {
      return {
        requestId,
        ok: false,
        error: {
          code:
            error && typeof error.code === "string" && error.code
              ? error.code
              : "HELPER_REJECTED",
          message: error instanceof Error ? error.message : "助手执行失败",
          ...(typeof error?.httpStatus === "number" &&
          Number.isFinite(error.httpStatus)
            ? { httpStatus: error.httpStatus }
            : {}),
        },
      };
    }
  }

  function onRequestEvent(event) {
    const message = parseDetail(event?.detail);
    if (!message) return;
    void handleRequestObject(message).then((response) => {
      if (response) {
        dispatchBridgeEvent(
          eventTarget,
          YOUTUBE_HELPER_RESPONSE_EVENT,
          response,
        );
      }
    });
  }

  function mount() {
    void cleanupLeftoverYouTubeOpfsTempFiles({
      storage: resolveOpfsStorage(),
      locks: resolveWebLocks(),
      now,
      activeNames: activeOpfsTempNames,
      pageWindow,
    }).catch(() => {});
    if (eventTarget && typeof eventTarget.addEventListener === "function") {
      eventTarget.addEventListener(
        YOUTUBE_HELPER_REQUEST_EVENT,
        onRequestEvent,
      );
    }
    return () => {
      if (
        eventTarget &&
        typeof eventTarget.removeEventListener === "function"
      ) {
        eventTarget.removeEventListener(
          YOUTUBE_HELPER_REQUEST_EVENT,
          onRequestEvent,
        );
      }
    };
  }

  return {
    mount,
    handleRequestObject,
    getVisitorData,
  };
}

let reqCounter = 0;
function nextRequestId(prefix = "yt-req") {
  reqCounter += 1;
  return `${prefix}-${Date.now()}-${reqCounter}`;
}

export function sendHelperRequest(action, payload = {}, options = {}) {
  const {
    eventTarget = typeof window !== "undefined" ? window : globalThis,
    timeoutMs = 15000,
    signal,
    onProgress,
  } = options;

  const requestId = nextRequestId(action);
  return new Promise((resolve, reject) => {
    if (
      !eventTarget ||
      typeof eventTarget.addEventListener !== "function" ||
      typeof eventTarget.dispatchEvent !== "function"
    ) {
      reject(new Error("当前环境不支持助手通信"));
      return;
    }
    if (signal && signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      eventTarget.removeEventListener(
        YOUTUBE_HELPER_RESPONSE_EVENT,
        onResponse,
      );
      if (typeof onProgress === "function") {
        eventTarget.removeEventListener(
          YOUTUBE_HELPER_PROGRESS_EVENT,
          onProgressEvent,
        );
      }
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (action === "download" || action === "mux_download") {
        dispatchBridgeEvent(eventTarget, YOUTUBE_HELPER_REQUEST_EVENT, {
          requestId: nextRequestId("cancel"),
          action: "cancel_download",
          payload: { targetRequestId: requestId },
        });
      }
      reject(new DOMException("Aborted", "AbortError"));
    };

    const onProgressEvent = (event) => {
      const detail = parseDetail(event && event.detail);
      if (!detail || detail.requestId !== requestId) return;
      onProgress(detail);
    };

    const onResponse = (event) => {
      const detail = parseDetail(event && event.detail);
      if (!detail || detail.requestId !== requestId || settled) return;
      settled = true;
      cleanup();
      if (detail.ok) {
        resolve(detail.data);
      } else {
        const errInfo = detail.error || {};
        const code = errInfo.code;
        const err = new Error(
          errInfo.message ||
            (code === "USER_CANCELLED" ? "Aborted" : "助手请求失败"),
        );
        if (code === "USER_CANCELLED") {
          err.name = "AbortError";
        }
        if (code) {
          err.code = code;
        }
        if (
          typeof errInfo.httpStatus === "number" &&
          Number.isFinite(errInfo.httpStatus)
        ) {
          err.httpStatus = errInfo.httpStatus;
        }
        reject(err);
      }
    };

    eventTarget.addEventListener(YOUTUBE_HELPER_RESPONSE_EVENT, onResponse);
    if (typeof onProgress === "function") {
      eventTarget.addEventListener(
        YOUTUBE_HELPER_PROGRESS_EVENT,
        onProgressEvent,
      );
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("助手响应超时"));
      }, timeoutMs);
    }

    dispatchBridgeEvent(eventTarget, YOUTUBE_HELPER_REQUEST_EVENT, {
      requestId,
      action,
      payload,
    });
  });
}

export async function pingYouTubeHelper(options = {}) {
  const { timeoutMs = 600, eventTarget } = options;
  const missing = { installed: false, version: null, supported: false };
  try {
    const data = await sendHelperRequest(
      "ping",
      {},
      { timeoutMs, eventTarget },
    );
    const version =
      data && typeof data.version === "string" ? data.version.trim() : "";
    if (!version) return missing;
    return {
      installed: true,
      version,
      supported: isHelperVersionSupported(version, MIN_YOUTUBE_HELPER_VERSION),
    };
  } catch {
    return missing;
  }
}

export async function requestYouTubePrefetchViaHelper(payload, options = {}) {
  return sendHelperRequest("prefetch", payload, {
    timeoutMs: 8000,
    ...options,
  });
}

export async function requestYouTubePlayerViaHelper(payload, options = {}) {
  return sendHelperRequest("player", payload, {
    timeoutMs: 20000,
    ...options,
  });
}

export async function downloadViaYouTubeHelper(payload, options = {}) {
  return sendHelperRequest(
    "download",
    {
      url: payload.url,
      filename: payload.filename,
      size: payload.size,
      taskId: payload.taskId,
    },
    {
      timeoutMs: 0,
      onProgress: payload.onProgress,
      signal: payload.signal,
      eventTarget: options.eventTarget,
    },
  );
}

export async function muxDownloadViaYouTubeHelper(payload, options = {}) {
  return sendHelperRequest(
    "mux_download",
    {
      videoUrl: payload.videoUrl,
      audioUrl: payload.audioUrl,
      videoSize: payload.videoSize,
      audioSize: payload.audioSize,
      filename: payload.filename,
      outputContainer: payload.outputContainer,
      taskId: payload.taskId,
    },
    {
      timeoutMs: 0,
      onProgress: payload.onProgress,
      signal: payload.signal,
      eventTarget: options.eventTarget,
    },
  );
}
