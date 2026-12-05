import type { ZipWritableSink } from "./streamingStoreZip";

export const WEB_ZIP_OPFS_PREFIX = "dokitool-web-zip-";
export const WEB_ZIP_COALESCE_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MiB
const WEB_ZIP_OPFS_MIN_HEADROOM_BYTES = 16 * 1024 * 1024; // 16 MiB
const WEB_ZIP_STALE_TEMP_AGE_MS = 5 * 60 * 1000; // 5 min

export interface WebOpfsWritableLike {
  write(
    data:
      | Uint8Array
      | { type: "write"; position: number; data: Uint8Array }
      | { type: "truncate"; size: number },
  ): Promise<void>;
  truncate?(size: number): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface WebOpfsFileHandleLike {
  createWritable(): Promise<WebOpfsWritableLike>;
  getFile(): Promise<File>;
}

export interface WebOpfsDirectoryLike {
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<WebOpfsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
  entries?(): AsyncIterableIterator<[string, unknown]>;
}

export interface WebStorageLike {
  getDirectory?(): Promise<WebOpfsDirectoryLike>;
  estimate?(): Promise<{ quota?: number; usage?: number }>;
}

export interface WebZipSink extends ZipWritableSink {
  readonly storageMode: "opfs" | "memory-blob";
  closeAndGetBlob(): Promise<Blob>;
  scheduleCleanupAfterDownload(delayMs?: number): void;
  cleanup(): Promise<void>;
}

let webZipTempSeq = 0;

/**
 * Append-only Blob sink fallback used when OPFS is unavailable or restricted
 * (e.g. Chromium Incognito / SecurityError / low quota / Node test harnesses).
 *
 * Intentionally omits `writeAt`/`truncate` so `StreamingStoreZip` uses standard
 * PKZIP Data Descriptors (`0x0808`), enabling zero-copy `new Blob(parts)` (~1x
 * browser Blink Blob memory, avoiding JSZip's 2.1x-3x V8 heap copies).
 */
export function createMemoryBlobZipSink(): WebZipSink {
  let parts: BlobPart[] = [];
  let closed = false;
  let cleaned = false;

  return {
    storageMode: "memory-blob",

    async write(chunk: Uint8Array): Promise<void> {
      if (closed || cleaned) {
        throw new Error("ZIP 写入目标已关闭");
      }
      if (chunk.byteLength === 0) return;
      // Defensive copy if caller reuses an underlying ArrayBuffer slice.
      const copy = new Uint8Array(chunk.byteLength);
      copy.set(chunk);
      parts.push(copy);
    },

    async closeAndGetBlob(): Promise<Blob> {
      if (cleaned) {
        throw new Error("ZIP 写入目标已清理");
      }
      closed = true;
      const blob = new Blob(parts, { type: "application/zip" });
      parts = [];
      return blob;
    },

    scheduleCleanupAfterDownload(): void {
      parts = [];
      cleaned = true;
    },

    async cleanup(): Promise<void> {
      parts = [];
      cleaned = true;
    },
  };
}

function parseWebZipTempTimestamp(name: string): number | null {
  if (!name.startsWith(WEB_ZIP_OPFS_PREFIX) || !name.endsWith(".zip")) {
    return null;
  }
  const body = name.slice(WEB_ZIP_OPFS_PREFIX.length, -4);
  const dashIdx = body.indexOf("-");
  const tsStr = dashIdx >= 0 ? body.slice(0, dashIdx) : body;
  const ts = Number.parseInt(tsStr, 10);
  return Number.isFinite(ts) && ts > 0 ? ts : null;
}

async function sweepStaleWebZipOpfsFiles(
  rootDir: WebOpfsDirectoryLike,
  nowMs: number,
  activeName: string,
): Promise<void> {
  if (typeof rootDir.entries !== "function") return;
  try {
    for await (const [name] of rootDir.entries()) {
      if (name === activeName) continue;
      const ts = parseWebZipTempTimestamp(name);
      if (ts !== null && nowMs - ts > WEB_ZIP_STALE_TEMP_AGE_MS) {
        await rootDir.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // Best-effort sweep only.
  }
}

/**
 * Interval-aware 2 MiB write-coalescing OPFS sink for `StreamingStoreZip`.
 *
 * - Sequential writes accumulate in a single reusable 2 MiB RAM buffer (~13 IPC
 *   writes for a 25 MiB 100-image archive instead of 200+ writes).
 * - In-RAM local header patches (12-byte CRC/size backfills for all `< 2 MiB`
 *   entries) mutate the unflushed staging buffer directly with ZERO OPFS IPC.
 * - Random-access patches outside the buffer flush cleanly first and perform a
 *   single positioned write.
 * - `truncate(size)` trims inside the buffer when possible or truncates OPFS.
 * - `closeAndGetBlob()` returns a disk-backed `File` from OPFS (`handle.getFile()`),
 *   delivering O(W) content RAM + O(E) ZIP metadata RAM.
 */
export function createCoalescedOpfsZipSink(params: {
  rootDir: WebOpfsDirectoryLike;
  handle: WebOpfsFileHandleLike;
  writable: WebOpfsWritableLike;
  tempName: string;
  coalesceBytes?: number;
}): WebZipSink {
  const { rootDir, handle, writable, tempName } = params;
  const coalesceCap = Math.max(
    64 * 1024,
    Math.floor(params.coalesceBytes ?? WEB_ZIP_COALESCE_BUFFER_BYTES),
  );
  let stageBuf: Uint8Array | null = new Uint8Array(coalesceCap);
  let bufStartOffset = 0;
  let bufLen = 0;
  let logicalEnd = 0;
  let closed = false;
  let cleaned = false;
  let scheduledCleanupTimer: ReturnType<typeof setTimeout> | null = null;

  const flushStage = async (): Promise<void> => {
    if (!stageBuf || bufLen === 0) return;
    const pos = bufStartOffset;
    const len = bufLen;
    bufStartOffset += len;
    bufLen = 0;
    // `await writable.write(...)` completes before `stageBuf` is written again,
    // so `subarray` avoids allocating a 2 MiB copy on every flush.
    await writable.write({
      type: "write",
      position: pos,
      data: stageBuf.subarray(0, len),
    });
  };

  const writePositioned = async (
    position: number,
    chunk: Uint8Array,
  ): Promise<void> => {
    if (closed || cleaned) {
      throw new Error("ZIP 写入目标已关闭");
    }
    if (chunk.byteLength === 0) return;
    if (!stageBuf) {
      stageBuf = new Uint8Array(coalesceCap);
    }
    const writeEnd = position + chunk.byteLength;

    // Case 1: In-RAM patch completely inside the current unflushed staging buffer
    // (covers 100% of < 2 MiB image/file Local Header 12-byte CRC/size patches!).
    if (
      bufLen > 0 &&
      position >= bufStartOffset &&
      writeEnd <= bufStartOffset + bufLen
    ) {
      stageBuf.set(chunk, position - bufStartOffset);
      return;
    }

    // Case 2: Exact sequential append at the end of the staging buffer.
    if (position === bufStartOffset + bufLen) {
      if (bufLen + chunk.byteLength <= stageBuf.byteLength) {
        stageBuf.set(chunk, bufLen);
        bufLen += chunk.byteLength;
        if (writeEnd > logicalEnd) logicalEnd = writeEnd;
        return;
      }
      await flushStage();
      if (chunk.byteLength < stageBuf.byteLength) {
        stageBuf.set(chunk, 0);
        bufStartOffset = position;
        bufLen = chunk.byteLength;
        if (writeEnd > logicalEnd) logicalEnd = writeEnd;
        return;
      }
      await writable.write({ type: "write", position, data: chunk });
      bufStartOffset = writeEnd;
      bufLen = 0;
      if (writeEnd > logicalEnd) logicalEnd = writeEnd;
      return;
    }

    // Case 3: Random-access write (e.g. Local Header patch for a >= 2 MiB entry).
    await flushStage();
    await writable.write({ type: "write", position, data: chunk });
    if (writeEnd > logicalEnd) {
      logicalEnd = writeEnd;
      bufStartOffset = logicalEnd;
    }
  };

  return {
    storageMode: "opfs",

    async write(chunk: Uint8Array): Promise<void> {
      await writePositioned(logicalEnd, chunk);
    },

    async writeAt(position: number, chunk: Uint8Array): Promise<void> {
      await writePositioned(position, chunk);
    },

    async truncate(size: number): Promise<void> {
      if (closed || cleaned) {
        throw new Error("ZIP 写入目标已关闭");
      }
      const nextSize = Math.max(0, Math.floor(size));
      // Fast path: truncation target lies inside the unflushed RAM staging buffer.
      if (
        nextSize >= bufStartOffset &&
        nextSize <= bufStartOffset + bufLen
      ) {
        bufLen = nextSize - bufStartOffset;
        logicalEnd = nextSize;
        return;
      }
      // Target is before unflushed buffer: discard buffered tail and truncate file on disk.
      bufLen = 0;
      bufStartOffset = nextSize;
      logicalEnd = nextSize;
      if (typeof writable.truncate === "function") {
        await writable.truncate(nextSize);
      } else {
        await writable.write({ type: "truncate", size: nextSize });
      }
    },

    async closeAndGetBlob(): Promise<Blob> {
      if (cleaned) {
        throw new Error("ZIP 写入目标已清理");
      }
      if (!closed) {
        await flushStage();
        stageBuf = null;
        await writable.close();
        closed = true;
      }
      return await handle.getFile();
    },

    scheduleCleanupAfterDownload(delayMs = 45_000): void {
      if (scheduledCleanupTimer !== null) {
        clearTimeout(scheduledCleanupTimer);
        scheduledCleanupTimer = null;
      }
      if (delayMs <= 0) {
        cleaned = true;
        stageBuf = null;
        void rootDir.removeEntry(tempName).catch(() => {});
        return;
      }
      const timer = setTimeout(() => {
        scheduledCleanupTimer = null;
        cleaned = true;
        stageBuf = null;
        void rootDir.removeEntry(tempName).catch(() => {});
      }, delayMs);
      (timer as { unref?: () => void })?.unref?.();
      scheduledCleanupTimer = timer;
    },

    async cleanup(): Promise<void> {
      if (scheduledCleanupTimer !== null) {
        clearTimeout(scheduledCleanupTimer);
        scheduledCleanupTimer = null;
      }
      if (cleaned) return;
      cleaned = true;
      stageBuf = null;
      bufLen = 0;
      if (!closed) {
        closed = true;
        try {
          if (typeof writable.abort === "function") {
            await writable.abort();
          } else {
            await writable.close();
          }
        } catch {
          // Ignore close/abort errors during cleanup.
        }
      }
      await rootDir.removeEntry(tempName).catch(() => {});
    },
  };
}

/**
 * Opens an OPFS-backed streaming ZIP sink with 2 MiB coalescing when available
 * and quota permits; transparently falls back to `createMemoryBlobZipSink()` in
 * Incognito / restricted / low-quota / Node environments.
 */
export async function openWebZipSink(options?: {
  storage?: WebStorageLike | null;
  knownEstimatedBytes?: number;
  coalesceBytes?: number;
  now?: () => number;
}): Promise<WebZipSink> {
  const storage =
    options?.storage !== undefined
      ? options.storage
      : typeof navigator !== "undefined"
        ? (navigator.storage as WebStorageLike | undefined)
        : undefined;

  if (!storage || typeof storage.getDirectory !== "function") {
    return createMemoryBlobZipSink();
  }

  const nowMs = options?.now ? options.now() : Date.now();
  const knownBytes = Math.max(0, options?.knownEstimatedBytes ?? 0);

  if (typeof storage.estimate === "function") {
    try {
      const est = await storage.estimate();
      const quota = typeof est?.quota === "number" ? est.quota : 0;
      const usage = typeof est?.usage === "number" ? est.usage : 0;
      if (quota > 0) {
        const remaining = Math.max(0, quota - usage);
        const required = knownBytes + WEB_ZIP_OPFS_MIN_HEADROOM_BYTES;
        if (remaining < required) {
          return createMemoryBlobZipSink();
        }
      }
    } catch {
      // Ignore estimate failures; fall through to actual getDirectory/createWritable probe.
    }
  }

  let rootDir: WebOpfsDirectoryLike | null = null;
  const tempName = `${WEB_ZIP_OPFS_PREFIX}${nowMs}-${++webZipTempSeq}.zip`;
  try {
    rootDir = await storage.getDirectory();
    const handle = await rootDir.getFileHandle(tempName, { create: true });
    const writable = await handle.createWritable();
    void sweepStaleWebZipOpfsFiles(rootDir, nowMs, tempName);
    return createCoalescedOpfsZipSink({
      rootDir,
      handle,
      writable,
      tempName,
      coalesceBytes: options?.coalesceBytes,
    });
  } catch {
    if (rootDir) {
      await rootDir.removeEntry(tempName).catch(() => {});
    }
    return createMemoryBlobZipSink();
  }
}
