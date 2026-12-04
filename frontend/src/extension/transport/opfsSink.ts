import {
  YOUTUBE_OPFS_TEMP_PREFIX,
  cleanupLeftoverYouTubeOpfsTempFiles,
} from "../../utils/youtubeHelperCore";
import {
  ExtensionDownloadError,
  resolveBlobMimeType,
  throwIfAborted,
  type OpfsDirectoryLike,
  type OpfsSinkLike,
  type OpfsStorageLike,
  type OpfsWritableChunk,
  type OpfsWritableLike,
  type WebLocksLike,
} from "../opfsStreamTransfer";
import {
  EXTENSION_OPFS_TEMP_PREFIX,
  type HandOffBlobDownloadResult,
  type OffscreenDownloadSpec,
  type OffscreenToBackgroundMessage,
} from "../protocol";
import type { UrlObjectApiLike } from "../youtubeExtensionBridge";
import type { TaskProgressReporter } from "./progressReporter";

export function sanitizeOpfsTaskSlug(taskId: string): string {
  const cleaned = taskId
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || "task";
}

export async function acquireExclusiveWebLock(
  locks: WebLocksLike | LockManager | null | undefined,
  lockName: string,
): Promise<() => void> {
  if (!locks || typeof locks.request !== "function") {
    return () => {};
  }
  let releaseHold!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseHold();
  };

  let onGranted!: () => void;
  let onFailed!: (err: unknown) => void;
  const granted = new Promise<void>((resolve, reject) => {
    onGranted = resolve;
    onFailed = reject;
  });

  try {
    const req = (locks as WebLocksLike).request(
      lockName,
      { mode: "exclusive" },
      () => {
        onGranted();
        return holdPromise;
      },
    );
    req.catch(onFailed);
    await granted;
    if (released) {
      releaseHold();
    }
    return release;
  } catch {
    release();
    return () => {};
  }
}

export async function cleanupStaleExtensionOpfsFiles(options?: {
  storage?: OpfsStorageLike | StorageManager | null;
  locks?: WebLocksLike | LockManager | null;
  activeNames?: ReadonlySet<string>;
  now?: () => number;
}): Promise<number> {
  const storage =
    options?.storage !== undefined
      ? options.storage
      : typeof navigator !== "undefined"
        ? navigator.storage
        : null;
  const locks =
    options?.locks !== undefined
      ? options.locks
      : typeof navigator !== "undefined"
        ? navigator.locks
        : null;
  const activeNames = options?.activeNames;

  let removed = 0;

  if (storage && typeof storage.getDirectory === "function") {
    try {
      const root = (await storage.getDirectory()) as OpfsDirectoryLike;
      if (root && typeof root.removeEntry === "function") {
        const candidates: string[] = [];
        const iter =
          (typeof root.keys === "function" && root.keys()) ||
          (typeof root.entries === "function" && root.entries()) ||
          (typeof root.values === "function" && root.values());
        if (iter) {
          for await (const entry of iter as AsyncIterable<unknown>) {
            const name =
              typeof entry === "string"
                ? entry
                : Array.isArray(entry)
                  ? String(entry[0] ?? "")
                  : typeof entry === "object" && entry !== null
                    ? String((entry as { name?: unknown }).name ?? "")
                    : "";
            if (
              name.startsWith(EXTENSION_OPFS_TEMP_PREFIX) &&
              !(activeNames && activeNames.has(name))
            ) {
              candidates.push(name);
            }
          }
        }

        for (const name of candidates) {
          const baseLockName = name.endsWith(".crswap")
            ? name.slice(0, -7)
            : name;
          if (
            activeNames &&
            (activeNames.has(name) || activeNames.has(baseLockName))
          ) {
            continue;
          }
          if (locks && typeof locks.request === "function") {
            await (locks as WebLocksLike).request(
              baseLockName,
              { mode: "exclusive", ifAvailable: true },
              async (lock) => {
                if (!lock) return;
                try {
                  await root.removeEntry(name);
                  removed += 1;
                } catch {
                  // Ignore already removed
                }
              },
            );
          } else {
            try {
              await root.removeEntry(name);
              removed += 1;
            } catch {
              // Ignore
            }
          }
        }
      }
    } catch {
      // Ignore OPFS access errors in restricted environments
    }
  }

  try {
    removed += await cleanupLeftoverYouTubeOpfsTempFiles({
      storage: storage as StorageManager | null,
      locks: locks as LockManager | null,
      now: options?.now,
      maxAgeMs: 0,
      activeNames: activeNames
        ? new Set(
            Array.from(activeNames).filter((n) =>
              n.startsWith(YOUTUBE_OPFS_TEMP_PREFIX),
            ),
          )
        : null,
    });
  } catch {
    // Ignore
  }

  return removed;
}

export interface RawOpfsWritableHandle {
  tempName?: string;
  rawWritable?: OpfsWritableLike;
  write(chunk: Uint8Array): Promise<void>;
  markWritableClosed(): void;
  closeAndGetBlob(): Promise<Blob | File>;
  cleanup(reason?: unknown): Promise<void>;
}

export interface WrappedWritableStream {
  stream: WritableStream<unknown>;
  forceAbort(reason?: unknown): Promise<void>;
}

export interface WrappedWritableBeforeCloseContext {
  maxWrittenEnd: number;
  writePatch(chunk: OpfsWritableChunk): Promise<void>;
}

/**
 * Wraps an OPFS `FileSystemWritableFileStream` (or mock writable supporting
 * `{ type: "write", data, position }`) into a standard `WritableStream` instance
 * required by `mediabunny`'s `StreamTarget`, keeping an unlocked `forceAbort`
 * escape hatch for deterministic cleanup and an optional `beforeClose` hook
 * (used for trailing `moov` AV1 patching before `close()`).
 */
export function wrapRawWritableForStreamTarget(
  rawWritable: {
    write(chunk: Uint8Array | OpfsWritableChunk): Promise<void>;
    close(): Promise<void>;
    abort?(reason?: unknown): Promise<void>;
    getWriter?(): WritableStreamDefaultWriter<unknown>;
  },
  options?: {
    beforeClose?: (ctx: WrappedWritableBeforeCloseContext) => Promise<void>;
  },
): WrappedWritableStream {
  const hasWrite = typeof rawWritable.write === "function";
  const hasGetWriter = typeof rawWritable.getWriter === "function";
  const beforeClose = options?.beforeClose;
  let underlyingWriter: WritableStreamDefaultWriter<unknown> | null = null;
  let maxWrittenEnd = 0;
  let seqCursor = 0;

  const recordWriteSpan = (chunk: unknown): void => {
    if (chunk instanceof Uint8Array) {
      seqCursor += chunk.byteLength;
      if (seqCursor > maxWrittenEnd) maxWrittenEnd = seqCursor;
      return;
    }
    if (chunk && typeof chunk === "object") {
      const c = chunk as {
        data?: unknown;
        position?: unknown;
      };
      const dataLen =
        c.data instanceof Uint8Array
          ? c.data.byteLength
          : c.data instanceof ArrayBuffer
            ? c.data.byteLength
            : ArrayBuffer.isView(c.data)
              ? c.data.byteLength
              : 0;
      if (dataLen > 0) {
        const startPos =
          typeof c.position === "number" &&
          Number.isFinite(c.position) &&
          c.position >= 0
            ? c.position
            : seqCursor;
        seqCursor = startPos + dataLen;
        if (seqCursor > maxWrittenEnd) maxWrittenEnd = seqCursor;
      }
    }
  };

  const writeRaw = async (chunk: unknown): Promise<void> => {
    if (underlyingWriter) {
      await underlyingWriter.write(chunk);
    } else {
      await rawWritable.write(chunk as Uint8Array | OpfsWritableChunk);
    }
    recordWriteSpan(chunk);
  };

  const stream = new WritableStream<unknown>({
    start() {
      if (hasGetWriter && !hasWrite) {
        underlyingWriter = rawWritable.getWriter!();
      }
    },
    async write(chunk) {
      await writeRaw(chunk);
    },
    async close() {
      if (beforeClose) {
        await beforeClose({
          maxWrittenEnd,
          writePatch: (patchChunk) => writeRaw(patchChunk),
        });
      }
      if (underlyingWriter) {
        await underlyingWriter.close();
        try {
          underlyingWriter.releaseLock();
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
          underlyingWriter.releaseLock();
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
    async forceAbort(reason?: unknown) {
      try {
        await stream.abort(reason);
      } catch {
        // Stream may still be locked by StreamTarget's internal writer
      }
      if (underlyingWriter) {
        try {
          await underlyingWriter.abort(reason);
        } catch {
          // Ignore
        }
        try {
          underlyingWriter.releaseLock();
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

/**
 * Factory creating transparent OPFS sink openers (`openOpfsSink` and dedicated
 * `openRawOpfsWritable` for Mediabunny `StreamTarget`) with shared WebLock and
 * `activeOpfsNames` lifecycle tracking.
 *
 * `openOpfsSink` NEVER introduces hidden buffering — every `write()`, `writeAt()`,
 * and `truncate()` executes directly in strict FIFO order on the underlying OPFS
 * writable stream (or in-memory fallback). Callers opt in to 2 MiB coalescing
 * explicitly via `createContiguousWriteCoalescer` or `createCoalescedZipSink`.
 */
export function createOpfsSinkOpener(params: {
  opfsStorage: OpfsStorageLike | StorageManager | null;
  webLocks: WebLocksLike | LockManager | null;
  nowFn: () => number;
}) {
  const { opfsStorage, webLocks, nowFn } = params;
  const activeOpfsNames = new Set<string>();
  let tempSeq = 0;

  const openOpfsSink = async (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ): Promise<OpfsSinkLike> => {
    if (opfsStorage && typeof opfsStorage.getDirectory === "function") {
      const cleanTag =
        typeof tag === "string" && tag.trim()
          ? `${sanitizeOpfsTaskSlug(tag)}-`
          : "";
      const tempName = `${EXTENSION_OPFS_TEMP_PREFIX}${cleanTag}${sanitizeOpfsTaskSlug(taskId)}-${nowFn()}-${++tempSeq}.tmp`;
      activeOpfsNames.add(tempName);
      const releaseLock = await acquireExclusiveWebLock(webLocks, tempName);
      let root: OpfsDirectoryLike | null = null;
      let writable: OpfsWritableLike | null = null;
      let closed = false;
      let cleaned = false;
      let writeQueue: Promise<void> = Promise.resolve();
      let writeQueueError: unknown = null;
      let cleanupPromise: Promise<void> | null = null;

      try {
        const dir =
          (await opfsStorage.getDirectory()) as unknown as OpfsDirectoryLike;
        root = dir;
        const handle = await dir.getFileHandle(tempName, { create: true });
        writable = await handle.createWritable();

        const enqueueWrite = (op: () => Promise<void>): Promise<void> => {
          const task = writeQueue.then(async () => {
            if (closed || cleaned) {
              throw new ExtensionDownloadError("临时文件写入流已关闭");
            }
            await op();
          });
          writeQueue = task.catch((err) => {
            if (writeQueueError === null) {
              writeQueueError = err;
            }
          });
          return task;
        };

        const cleanup = (reason?: unknown): Promise<void> => {
          if (cleanupPromise) return cleanupPromise;
          cleaned = true;
          cleanupPromise = (async () => {
            try {
              await writeQueue;
            } catch {
              // Ignore write queue errors during teardown
            }
            if (!closed && writable) {
              closed = true;
              try {
                await writable.abort?.(reason);
              } catch {
                // Ignore
              }
            }
            try {
              await root?.removeEntry(tempName);
            } catch {
              // Ignore NotFound
            }
            activeOpfsNames.delete(tempName);
            releaseLock();
          })();
          return cleanupPromise;
        };

        return {
          tempName,
          rawWritable: writable,
          write(chunk: Uint8Array) {
            return enqueueWrite(() => writable!.write(chunk));
          },
          writeAt(position: number, chunk: Uint8Array) {
            if (!Number.isSafeInteger(position) || position < 0) {
              return Promise.reject(
                new ExtensionDownloadError(`无效的 OPFS 写入偏移：${position}`),
              );
            }
            return enqueueWrite(() =>
              writable!.write({ type: "write", position, data: chunk }),
            );
          },
          truncate(size: number) {
            if (!Number.isSafeInteger(size) || size < 0) {
              return Promise.reject(
                new ExtensionDownloadError(`无效的 OPFS 截断长度：${size}`),
              );
            }
            return enqueueWrite(async () => {
              if (typeof writable!.truncate === "function") {
                await writable!.truncate(size);
              } else {
                await writable!.write({ type: "truncate", size });
              }
            });
          },
          markWritableClosed() {
            closed = true;
          },
          async closeAndGetBlob(): Promise<Blob | File> {
            await writeQueue;
            if (cleaned) {
              throw new ExtensionDownloadError("临时文件已被清理");
            }
            if (writeQueueError !== null) {
              throw writeQueueError;
            }
            if (!closed) {
              closed = true;
              await writable!.close();
            }
            const rawFile = await handle.getFile();
            if (!rawFile || rawFile.size === 0) {
              await cleanup();
              throw new ExtensionDownloadError("下载产物为空");
            }
            return rawFile;
          },
          cleanup,
        };
      } catch (err) {
        try {
          await root?.removeEntry(tempName);
        } catch {
          // Ignore
        }
        activeOpfsNames.delete(tempName);
        releaseLock();
        throw err;
      }
    }

    // Fallback when OPFS is absent in a stripped test environment
    const segments: Array<{ position: number; data: Uint8Array }> = [];
    let seqCursor = 0;
    let maxEnd = 0;
    let memWriteQueue: Promise<void> = Promise.resolve();
    let memWriteError: unknown = null;
    let memClosed = false;
    let memCleaned = false;

    const enqueueMemWrite = (op: () => void): Promise<void> => {
      const task = memWriteQueue.then(() => {
        if (memClosed || memCleaned) {
          throw new ExtensionDownloadError("临时文件写入流已关闭");
        }
        op();
      });
      memWriteQueue = task.catch((err) => {
        if (memWriteError === null) {
          memWriteError = err;
        }
      });
      return task;
    };

    return {
      tempName: undefined as string | undefined,
      write(chunk: Uint8Array) {
        const copy = chunk.slice();
        return enqueueMemWrite(() => {
          segments.push({ position: seqCursor, data: copy });
          seqCursor += copy.byteLength;
          if (seqCursor > maxEnd) maxEnd = seqCursor;
        });
      },
      writeAt(position: number, chunk: Uint8Array) {
        if (!Number.isSafeInteger(position) || position < 0) {
          return Promise.reject(
            new ExtensionDownloadError(`无效的写入偏移：${position}`),
          );
        }
        const copy = chunk.slice();
        return enqueueMemWrite(() => {
          segments.push({ position, data: copy });
          const end = position + copy.byteLength;
          if (end > maxEnd) maxEnd = end;
        });
      },
      truncate(size: number) {
        if (!Number.isSafeInteger(size) || size < 0) {
          return Promise.reject(
            new ExtensionDownloadError(`无效的截断长度：${size}`),
          );
        }
        return enqueueMemWrite(() => {
          for (let i = segments.length - 1; i >= 0; i--) {
            const seg = segments[i];
            if (seg.position >= size) {
              segments.splice(i, 1);
            } else if (seg.position + seg.data.byteLength > size) {
              segments[i] = {
                position: seg.position,
                data: seg.data.subarray(0, size - seg.position),
              };
            }
          }
          maxEnd = size;
          if (seqCursor > size) seqCursor = size;
        });
      },
      async closeAndGetBlob(): Promise<Blob> {
        await memWriteQueue;
        if (memCleaned) {
          throw new ExtensionDownloadError("临时文件已被清理");
        }
        if (memWriteError !== null) {
          throw memWriteError;
        }
        memClosed = true;
        if (maxEnd === 0) {
          segments.length = 0;
          throw new ExtensionDownloadError("下载产物为空");
        }
        let strictlySequential = true;
        let expectedPos = 0;
        for (const seg of segments) {
          if (seg.position !== expectedPos) {
            strictlySequential = false;
            break;
          }
          expectedPos += seg.data.byteLength;
        }
        let blob: Blob;
        if (strictlySequential && expectedPos === maxEnd) {
          blob = new Blob(
            segments.map((s) => s.data) as BlobPart[],
            { type: mimeType || "application/octet-stream" },
          );
        } else {
          const assembled = new Uint8Array(maxEnd);
          for (const seg of segments) {
            assembled.set(seg.data, seg.position);
          }
          blob = new Blob([assembled], {
            type: mimeType || "application/octet-stream",
          });
        }
        segments.length = 0;
        if (blob.size === 0) {
          throw new ExtensionDownloadError("下载产物为空");
        }
        return blob;
      },
      async cleanup() {
        memCleaned = true;
        try {
          await memWriteQueue;
        } catch {
          // Ignore
        }
        segments.length = 0;
        seqCursor = 0;
        maxEnd = 0;
      },
    };
  };

  /**
   * Dedicated raw OPFS writable opener for Mediabunny `StreamTarget` outputs.
   * Explicitly separates direct `FileSystemWritableFileStream` ownership from
   * general buffered/coalesced streaming sinks while reusing WebLock + cleanup.
   */
  const openRawOpfsWritable = async (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ): Promise<RawOpfsWritableHandle> => {
    const sink = await openOpfsSink(taskId, mimeType, tag);
    return {
      tempName: sink.tempName,
      rawWritable: sink.rawWritable,
      write: (chunk) => sink.write(chunk),
      markWritableClosed: () => sink.markWritableClosed?.(),
      closeAndGetBlob: () => sink.closeAndGetBlob(),
      cleanup: (reason) => sink.cleanup(reason),
    };
  };

  return {
    activeOpfsNames,
    openOpfsSink,
    openRawOpfsWritable,
  };
}

interface PendingBlobRelease {
  taskId: string;
  blobUrl: string;
  opfsTempName?: string;
  resolve: () => void;
}

export function createBlobHandoffManager(params: {
  urlApi: UrlObjectApiLike;
  handoffBlobDownload: (
    message: Extract<
      OffscreenToBackgroundMessage,
      { type: "HANDOFF_BLOB_DOWNLOAD" }
    >,
  ) => Promise<HandOffBlobDownloadResult | void>;
  notifyIfIdle: () => void;
}) {
  const { urlApi, handoffBlobDownload, notifyIfIdle } = params;
  const pendingBlobs = new Map<string, PendingBlobRelease>();

  const handoffSinkAndWaitRelease = async (handoffParams: {
    taskId: string;
    spec: OffscreenDownloadSpec;
    sink: OpfsSinkLike;
    signal: AbortSignal;
    reportProgress: TaskProgressReporter;
  }): Promise<void> => {
    const { taskId, spec, sink, signal, reportProgress } = handoffParams;
    throwIfAborted(signal);
    const fileBlob = await sink.closeAndGetBlob();
    throwIfAborted(signal);

    const effectiveMime = resolveBlobMimeType(spec.filename, spec.mimeType);
    const leafFilename =
      (spec.filename || "")
        .split(/[/\\]+/)
        .map((segment) => segment.trim())
        .filter(Boolean)
        .pop() || "download.bin";
    const isMatchingFile =
      typeof File === "function" &&
      fileBlob instanceof File &&
      fileBlob.name === leafFilename &&
      fileBlob.type === effectiveMime;
    const typedBlob: Blob = isMatchingFile
      ? fileBlob
      : typeof File === "function"
        ? new File([fileBlob], leafFilename, { type: effectiveMime })
        : fileBlob.type === effectiveMime
          ? fileBlob
          : new Blob([fileBlob], { type: effectiveMime });
    const blobUrl = urlApi.createObjectURL(typedBlob);
    let resolveRelease!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });

    pendingBlobs.set(blobUrl, {
      taskId,
      blobUrl,
      opfsTempName: sink.tempName,
      resolve: resolveRelease,
    });

    reportProgress(
      {
        status: "saving",
        statusText: "正在交接浏览器落盘...",
        loaded: fileBlob.size,
        total: fileBlob.size,
        totalIsExact: true,
        percent: 99,
      },
      true,
    );

    try {
      await handoffBlobDownload({
        type: "HANDOFF_BLOB_DOWNLOAD",
        taskId,
        blobUrl,
        filename: spec.filename,
        mimeType: spec.mimeType,
        sizeBytes: fileBlob.size,
        ...(sink.tempName ? { opfsTempName: sink.tempName } : {}),
      });
      await releasePromise;
    } finally {
      pendingBlobs.delete(blobUrl);
      try {
        urlApi.revokeObjectURL(blobUrl);
      } catch {
        // Ignore
      }
      await sink.cleanup();
      notifyIfIdle();
    }
  };

  return {
    handoffSinkAndWaitRelease,
    releaseBlob(blobUrl: string): boolean {
      const own = pendingBlobs.get(blobUrl);
      if (!own) return false;
      pendingBlobs.delete(blobUrl);
      own.resolve();
      return true;
    },
    cancelTaskBlobs(taskId: string): boolean {
      let found = false;
      for (const [blobUrl, pending] of Array.from(pendingBlobs.entries())) {
        if (pending.taskId === taskId) {
          pendingBlobs.delete(blobUrl);
          pending.resolve();
          found = true;
        }
      }
      return found;
    },
    getPendingBlobCount(): number {
      return pendingBlobs.size;
    },
    disposeAll(): void {
      for (const [, pending] of Array.from(pendingBlobs.entries())) {
        pending.resolve();
      }
      pendingBlobs.clear();
    },
  };
}
