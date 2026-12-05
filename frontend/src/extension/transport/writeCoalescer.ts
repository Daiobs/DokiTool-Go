/**
 * Caller-side OPFS write coalescing utilities.
 *
 * Design invariant:
 * - `openOpfsSink` stays 100% transparent (zero hidden buffering) so callers using
 *   interleaved `writeAt` / `truncate` / `rawWritable` retain exact byte semantics.
 * - Coalescing is applied explicitly by callers per contiguous stream or per
 *   Range worker via `createContiguousWriteCoalescer`, or around a `StreamingStoreZip`
 *   sink via `createCoalescedZipSink`.
 * - A 2 MiB coalescing threshold cuts OPFS `FileSystemWritableFileStream.write()`
 *   IPC round-trips by ~128x for typical 16 KiB network chunks while bounding
 *   unflushed heap per stream/worker to <= 2 MiB.
 */

export const DEFAULT_OPFS_WRITE_COALESCE_BYTES = 2 * 1024 * 1024;

export interface ContiguousWriteCoalescerOptions {
  /** Threshold in bytes at which accumulated chunks flush automatically (default: 2 MiB). */
  thresholdBytes?: number;
  /** Starting file offset when using positional `writeAt` mode (default: 0). */
  startOffset?: number;
  /** Positional writer (`sink.writeAt`). When omitted, sequential `write` is used. */
  writeAt?: (position: number, chunk: Uint8Array) => Promise<void>;
  /** Sequential writer (`sink.write`). Required when `writeAt` is omitted. */
  write?: (chunk: Uint8Array) => Promise<void>;
  /** Invoked ONLY AFTER bytes have been committed to the underlying sink. */
  onCommitted?: (flushedBytes: number, newCommittedOffset: number) => void;
  /** Invoked whenever an underlying sink write throws. */
  onWriteError?: (err: unknown) => void;
}

export interface ContiguousWriteCoalescer {
  readonly thresholdBytes: number;
  readonly pendingBytes: number;
  readonly committedBytes: number;
  readonly committedOffset: number;
  /**
   * Copies and buffers `chunk` into the coalescer's internal staging buffer,
   * automatically flushing once `pendingBytes >= thresholdBytes`.
   *
   * Ownership contract: callers may freely mutate or reuse `chunk` immediately
   * after `append()` resolves (including BYOB / scratch-buffer readers);
   * buffered bytes are copied synchronously and never alias the caller's view.
   */
  append(chunk: Uint8Array): Promise<void>;
  /** Flushes all buffered bytes to the underlying sink. Returns bytes flushed. */
  flush(): Promise<number>;
  /** Discards any unflushed bytes without touching the underlying sink (e.g. on abort/error). */
  discard(): void;
  /** Resets committed offset after an explicit caller seek/retry (discards unflushed bytes). */
  resetOffset(newStartOffset: number): void;
}

export function mergeByteParts(parts: Uint8Array[], totalLen: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const merged = new Uint8Array(totalLen);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    merged.set(part, off);
    off += part.byteLength;
  }
  return merged;
}

function normalizeThreshold(raw?: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return DEFAULT_OPFS_WRITE_COALESCE_BYTES;
}

export function createContiguousWriteCoalescer(
  options: ContiguousWriteCoalescerOptions,
): ContiguousWriteCoalescer {
  const thresholdBytes = normalizeThreshold(options.thresholdBytes);
  const writeAtFn = options.writeAt;
  const writeFn = options.write;
  if (!writeAtFn && !writeFn) {
    throw new Error("createContiguousWriteCoalescer requires writeAt or write");
  }

  let baseOffset =
    typeof options.startOffset === "number" &&
    Number.isSafeInteger(options.startOffset) &&
    options.startOffset >= 0
      ? options.startOffset
      : 0;
  let committedBytes = 0;
  let stageBuf: Uint8Array | null = null;
  let pendingBytes = 0;

  const writeBatch = async (batch: Uint8Array): Promise<number> => {
    const bytesToFlush = batch.byteLength;
    const writePos = baseOffset + committedBytes;
    try {
      if (writeAtFn) {
        await writeAtFn(writePos, batch);
      } else {
        await writeFn!(batch);
      }
    } catch (err) {
      options.onWriteError?.(err);
      throw err;
    }
    committedBytes += bytesToFlush;
    options.onCommitted?.(bytesToFlush, baseOffset + committedBytes);
    return bytesToFlush;
  };

  const flush = async (): Promise<number> => {
    if (pendingBytes <= 0 || !stageBuf) return 0;
    const bytesToFlush = pendingBytes;
    const buf = stageBuf;
    pendingBytes = 0;
    // When flushing a full threshold buffer, hand `buf` directly (single copy total)
    // and allocate lazily on the next append; for partial flushes, slice an owned copy
    // so retained sink references can never alias subsequent staged writes.
    let batch: Uint8Array;
    if (bytesToFlush === buf.byteLength) {
      stageBuf = null;
      batch = buf;
    } else {
      batch = buf.slice(0, bytesToFlush);
    }
    return writeBatch(batch);
  };

  return {
    get thresholdBytes() {
      return thresholdBytes;
    },
    get pendingBytes() {
      return pendingBytes;
    },
    get committedBytes() {
      return committedBytes;
    },
    get committedOffset() {
      return baseOffset + committedBytes;
    },
    async append(chunk: Uint8Array): Promise<void> {
      if (!chunk || chunk.byteLength === 0) return;
      if (chunk.byteLength >= thresholdBytes) {
        if (pendingBytes > 0) {
          await flush();
        }
        // Defensive copy protects against callers reusing `chunk` after append()
        // when the underlying sink retains the Uint8Array reference.
        await writeBatch(chunk.slice());
        return;
      }
      if (pendingBytes + chunk.byteLength > thresholdBytes) {
        await flush();
      }
      if (!stageBuf) {
        stageBuf = new Uint8Array(thresholdBytes);
      }
      stageBuf.set(chunk, pendingBytes);
      pendingBytes += chunk.byteLength;
      if (pendingBytes >= thresholdBytes) {
        await flush();
      }
    },
    flush,
    discard(): void {
      pendingBytes = 0;
      stageBuf = null;
    },
    resetOffset(newStartOffset: number): void {
      pendingBytes = 0;
      stageBuf = null;
      baseOffset = Math.max(0, Math.floor(newStartOffset));
      committedBytes = 0;
    },
  };
}

export interface CoalescedZipSinkLike {
  tempName?: string;
  write(chunk: Uint8Array): Promise<void>;
  writeAt?(position: number, chunk: Uint8Array): Promise<void>;
  truncate?(size: number): Promise<void>;
  closeAndGetBlob(): Promise<Blob | File>;
  cleanup(reason?: unknown): Promise<void>;
}

export interface CoalescedZipSinkWrapper extends CoalescedZipSinkLike {
  /** Flushes any buffered bytes to the underlying sink before closing. */
  flush(): Promise<void>;
  /** Discards unflushed bytes without touching the underlying sink. */
  discard(): void;
}

/**
 * Wraps a transparent `OpfsSinkLike` for `StreamingStoreZip` with an interval-aware
 * 2 MiB write buffer that:
 * - Coalesces sequential `write()` calls into <= 2 MiB IPC flushes;
 * - Patches `writeAt()` in-RAM with 0 IPCs when the target span is still inside
 *   the active buffer (covering almost all ZIP local-header CRC/size backpatches);
 * - Flushes before forwarding out-of-buffer `writeAt()` calls;
 * - Handles `truncate()` in-RAM when inside the active buffer, or discards stale
 *   buffered tail bytes and delegates to `rawSink.truncate()` when truncating earlier;
 * - Never flushes dirty bytes on `cleanup()`.
 */
export function createCoalescedZipSink(
  rawSink: CoalescedZipSinkLike,
  thresholdBytes = DEFAULT_OPFS_WRITE_COALESCE_BYTES,
): CoalescedZipSinkWrapper {
  const limit = normalizeThreshold(thresholdBytes);
  const canWriteAt = typeof rawSink.writeAt === "function";
  const canTruncate = typeof rawSink.truncate === "function";

  let stageBuf: Uint8Array | null = null;
  let bufStart = 0;
  let bufLen = 0;

  const ensureStageBuf = (): Uint8Array => {
    if (!stageBuf) {
      stageBuf = new Uint8Array(limit);
    }
    return stageBuf;
  };

  const flush = async (): Promise<void> => {
    if (bufLen <= 0 || !stageBuf) return;
    const len = bufLen;
    const start = bufStart;
    // Copy exact slice so mock sinks holding chunk references never see aliased writes
    const payload = stageBuf.slice(0, len);
    bufStart = start + len;
    bufLen = 0;
    if (canWriteAt) {
      await rawSink.writeAt!(start, payload);
    } else {
      await rawSink.write(payload);
    }
  };

  const discard = (): void => {
    bufLen = 0;
    stageBuf = null;
  };

  const wrapper: CoalescedZipSinkWrapper = {
    get tempName() {
      return rawSink.tempName;
    },
    async write(chunk: Uint8Array): Promise<void> {
      if (!chunk || chunk.byteLength === 0) return;
      if (chunk.byteLength >= limit) {
        await flush();
        const start = bufStart;
        bufStart = start + chunk.byteLength;
        if (canWriteAt) {
          await rawSink.writeAt!(start, chunk);
        } else {
          await rawSink.write(chunk);
        }
        return;
      }
      if (bufLen + chunk.byteLength > limit) {
        await flush();
      }
      const buf = ensureStageBuf();
      buf.set(chunk, bufLen);
      bufLen += chunk.byteLength;
      if (bufLen >= limit) {
        await flush();
      }
    },
    ...(canWriteAt
      ? {
          async writeAt(position: number, chunk: Uint8Array): Promise<void> {
            if (!chunk || chunk.byteLength === 0) return;
            const bufEnd = bufStart + bufLen;
            // Fast path 1: contiguous append at the exact buffer tail
            // (e.g. StreamingStoreZip.writeSequential via writeAt(currentOffset, data)).
            if (position === bufEnd) {
              await wrapper.write(chunk);
              return;
            }
            const end = position + chunk.byteLength;
            // Fast path 2: in-place patch inside the active RAM buffer
            // (e.g. ZIP local-header CRC-32 / size backpatch).
            if (
              stageBuf &&
              bufLen > 0 &&
              position >= bufStart &&
              end <= bufEnd
            ) {
              stageBuf.set(chunk, position - bufStart);
              return;
            }
            await flush();
            await rawSink.writeAt!(position, chunk);
          },
        }
      : {}),
    ...(canTruncate
      ? {
          async truncate(size: number): Promise<void> {
            if (size >= bufStart && size <= bufStart + bufLen) {
              bufLen = size - bufStart;
              return;
            }
            if (size < bufStart) {
              // Target truncation is before the buffered tail: drop dirty tail
              // without wasting an IPC write before truncating.
              bufLen = 0;
              await rawSink.truncate!(size);
              bufStart = size;
              return;
            }
            // Extending past buffered tail: flush first, then truncate/extend.
            await flush();
            await rawSink.truncate!(size);
            bufStart = size;
          },
        }
      : {}),
    flush,
    discard,
    async closeAndGetBlob(): Promise<Blob | File> {
      await flush();
      stageBuf = null;
      return rawSink.closeAndGetBlob();
    },
    async cleanup(reason?: unknown): Promise<void> {
      discard();
      await rawSink.cleanup(reason);
    },
  };

  return wrapper;
}
