import { sourceUrl } from "../../utils/mediaContract";
import {
  executeAdaptiveHlsMux,
  inspectHlsPlaylistText,
} from "../hlsMuxDownload";
import {
  ExtensionDownloadError,
  assertWhitelistedUrl,
  buildEffectiveExtraOrigins,
  isAbortLikeError,
  streamResponseBodyToWriter,
  throwIfAborted,
  whitelistedFetch,
  type OpfsSinkLike,
  type OpfsStorageLike,
} from "../opfsStreamTransfer";
import { ARCHIVE_LIMIT_ERROR } from "../planning/enqueuePlanBuilder";
import type { OffscreenDownloadSpec, OffscreenSegmentSpec } from "../protocol";
import type { TaskProgressReporter } from "./progressReporter";
import {
  DEFAULT_OPFS_WRITE_COALESCE_BYTES,
  createContiguousWriteCoalescer,
  mergeByteParts,
} from "./writeCoalescer";

export const MAX_HLS_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_SINGLE_SEGMENT_BYTES = 512 * 1024 * 1024;
export const MAX_SEGMENTS_TOTAL_BYTES = 8 * 1024 * 1024 * 1024;
export const DEFAULT_SEGMENTS_CONCURRENCY = 6;
export const DEFAULT_SEGMENTS_MAX_WINDOW_BYTES = 16 * 1024 * 1024;
export const SEGMENTS_DIRECT_STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024;

export function makeHttpStatusDownloadError(
  status: number,
  fallbackMessage: string,
): ExtensionDownloadError {
  if (status === 403 || status === 410) {
    return new ExtensionDownloadError(
      `媒体源签名链接已过期（HTTP ${status}）`,
      { code: "MEDIA_URL_EXPIRED", httpStatus: status },
    );
  }
  return new ExtensionDownloadError(fallbackMessage, { httpStatus: status });
}

export function parseByteRangeDirective(
  value: string,
  previousEndExclusive: number | null,
): { start: number; length: number } | null {
  const match = /^(\d+)(?:@(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const length = Number(match[1]);
  const start =
    match[2] !== undefined ? Number(match[2]) : (previousEndExclusive ?? 0);
  return Number.isSafeInteger(start) &&
    start >= 0 &&
    Number.isSafeInteger(length) &&
    length > 0
    ? { start, length }
    : null;
}

export async function resolveHlsVodSegments(params: {
  manifestUrl: string;
  spec: OffscreenDownloadSpec;
  signal: AbortSignal;
  fetchFn: typeof fetch;
  stallTimeoutMs?: number;
}): Promise<OffscreenSegmentSpec[]> {
  const { manifestUrl, spec, signal, fetchFn, stallTimeoutMs } = params;
  const fetchOpts = stallTimeoutMs !== undefined ? { stallTimeoutMs } : undefined;
  const resp = await whitelistedFetch(
    fetchFn,
    manifestUrl,
    spec,
    { method: "GET" },
    signal,
    fetchOpts,
  );
  if (resp.status !== 200) {
    void resp.body?.cancel?.().catch(() => {});
    throw makeHttpStatusDownloadError(
      resp.status,
      `HLS 清单返回 HTTP ${resp.status}`,
    );
  }
  const baseManifestUrl =
    typeof resp.url === "string" && resp.url.trim()
      ? resp.url.trim()
      : manifestUrl;

  const manifestParts: Uint8Array[] = [];
  let manifestBytes = 0;
  await streamResponseBodyToWriter({
    response: resp,
    write: async (chunk) => {
      manifestParts.push(chunk.slice());
      manifestBytes += chunk.byteLength;
    },
    signal,
    stallTimeoutMs,
    maxBytes: MAX_HLS_MANIFEST_BYTES,
    maxBytesError: "HLS 清单体积超过安全上限",
  });
  const manifestBuf = mergeByteParts(manifestParts, manifestBytes);
  const text = new TextDecoder("utf-8").decode(manifestBuf);
  const allowedOrigins = buildEffectiveExtraOrigins(
    spec.apiOrigin,
    spec.extraAllowedOrigins,
  );
  const inspection = inspectHlsPlaylistText(text, baseManifestUrl, {
    allowedOrigins,
  });
  if (inspection.requiresMediabunny) {
    throw new ExtensionDownloadError("ESCALATE_ADAPTIVE_HLS", {
      code: "ESCALATE_ADAPTIVE_HLS",
    });
  }

  const segments: OffscreenSegmentSpec[] = [];
  let previousEnd: number | null = null;
  let previousUrl = "";
  let pendingRange: string | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-MAP:")) {
      const uri = /URI="([^"]+)"/.exec(line)?.[1];
      if (!uri || segments.length > 0) {
        throw new ExtensionDownloadError("HLS 初始化段格式无效");
      }
      const resolvedUrl = sourceUrl({ url: new URL(uri, baseManifestUrl).href });
      assertWhitelistedUrl(resolvedUrl, spec);
      const rawRange = /BYTERANGE="([^"]+)"/.exec(line)?.[1];
      const range = rawRange ? parseByteRangeDirective(rawRange, null) : null;
      if (rawRange && !range) {
        throw new ExtensionDownloadError("HLS 初始化段字节范围无效");
      }
      segments.push({ url: resolvedUrl, ...(range || {}) });
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      if (pendingRange !== null) {
        throw new ExtensionDownloadError("HLS 连续 BYTERANGE 指令无效");
      }
      pendingRange = line.slice("#EXT-X-BYTERANGE:".length);
    } else if (!line.startsWith("#")) {
      const resolvedUrl = sourceUrl({ url: new URL(line, baseManifestUrl).href });
      assertWhitelistedUrl(resolvedUrl, spec);
      if (
        pendingRange &&
        !pendingRange.includes("@") &&
        (previousEnd === null || resolvedUrl !== previousUrl)
      ) {
        throw new ExtensionDownloadError("HLS 隐式连续字节区间缺少前置偏移");
      }
      const range: { start: number; length: number } | null = pendingRange
        ? parseByteRangeDirective(pendingRange, previousEnd)
        : null;
      if (pendingRange && !range) {
        throw new ExtensionDownloadError("HLS 分片字节范围无效");
      }
      segments.push({ url: resolvedUrl, ...(range || {}) });
      previousEnd = range ? range.start + range.length : null;
      previousUrl = resolvedUrl;
      pendingRange = null;
      if (segments.length > 2000) {
        throw new ExtensionDownloadError("HLS 分片数量超过 2000 上限");
      }
    }
  }

  if (segments.length === 0 || pendingRange !== null) {
    throw new ExtensionDownloadError("HLS 清单未解析出有效分片");
  }
  return segments;
}

export interface StreamSingleSegmentParams {
  seg: OffscreenSegmentSpec;
  spec: OffscreenDownloadSpec;
  signal: AbortSignal;
  fetchFn: typeof fetch;
  stallTimeoutMs?: number;
  write?: (chunk: Uint8Array) => Promise<void>;
  writeAt?: (offsetInSegment: number, chunk: Uint8Array) => Promise<void>;
  rollbackAttempt?: () => Promise<void>;
  onChunkBytes?: (bytes: number) => void;
  onAttemptBytes?: (bytesInAttempt: number) => void;
  onBufferedChunk?: (chunkBytes: number) => Promise<void> | void;
  onAttemptReset?: (discardedBytes: number) => void;
  /**
   * When set in buffered mode (`!writeAt`), throws `SEGMENT_DIRECT_STREAM_REQUIRED`
   * immediately if response `Content-Length` >= this threshold so the caller can
   * stream large segments directly to OPFS without buffering them in RAM.
   */
  directStreamThresholdBytes?: number;
  maxBytes?: number;
  maxBytesError?: string;
}

const SEGMENT_DIRECT_STREAM_CODE = "SEGMENT_DIRECT_STREAM_REQUIRED";

export async function streamSingleSegment(
  params: StreamSingleSegmentParams,
): Promise<number> {
  const {
    seg,
    spec,
    signal,
    fetchFn,
    stallTimeoutMs,
    write,
    writeAt,
    rollbackAttempt,
    onChunkBytes,
    onAttemptBytes,
    onBufferedChunk,
    onAttemptReset,
    directStreamThresholdBytes,
    maxBytes,
    maxBytesError,
  } = params;
  const fetchOpts = stallTimeoutMs !== undefined ? { stallTimeoutMs } : undefined;
  const candidates = Array.from(
    new Set([seg.url, ...(seg.routes ?? [])].map((u) => u.trim()).filter(Boolean)),
  );
  if (candidates.length === 0) {
    throw new ExtensionDownloadError("分片缺少下载链接");
  }

  const hasRange =
    typeof seg.start === "number" &&
    typeof seg.length === "number" &&
    seg.start >= 0 &&
    seg.length > 0;
  const headers: Record<string, string> = {};
  if (hasRange) {
    headers.Range = `bytes=${seg.start!}-${seg.start! + seg.length! - 1}`;
  }

  let lastErr: unknown;
  const attempts = candidates.length > 1 ? candidates : [candidates[0], candidates[0]];

  for (let i = 0; i < attempts.length; i++) {
    throwIfAborted(signal);
    const url = attempts[i];
    const bufferedChunks: Uint8Array[] = [];
    let attemptBytes = 0;
    let bufferedBytes = 0;
    let sinkWriteFailed = false;
    try {
      const resp = await whitelistedFetch(
        fetchFn,
        url,
        spec,
        { method: "GET", headers },
        signal,
        fetchOpts,
      );
      if (resp.status === 403 || resp.status === 410) {
        void resp.body?.cancel?.().catch(() => {});
        throw makeHttpStatusDownloadError(
          resp.status,
          `分片请求失败（HTTP ${resp.status}）`,
        );
      }
      if (hasRange) {
        const cr = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(
          resp.headers.get("Content-Range") || "",
        );
        const expectedEnd = seg.start! + seg.length! - 1;
        if (
          resp.status !== 206 ||
          !cr ||
          Number(cr[1]) !== seg.start ||
          Number(cr[2]) !== expectedEnd
        ) {
          void resp.body?.cancel?.().catch(() => {});
          throw new ExtensionDownloadError(
            `分片服务器未返回预期字节区间（HTTP ${resp.status}）`,
            { httpStatus: resp.status },
          );
        }
      } else if (resp.status !== 200) {
        void resp.body?.cancel?.().catch(() => {});
        throw makeHttpStatusDownloadError(
          resp.status,
          `分片请求失败（HTTP ${resp.status}）`,
        );
      }

      if (!writeAt && directStreamThresholdBytes && directStreamThresholdBytes > 0) {
        const rawCl = resp.headers?.get?.("Content-Length")?.trim() || "";
        const declaredCl = /^\d+$/.test(rawCl) ? Number(rawCl) : 0;
        if (declaredCl >= directStreamThresholdBytes) {
          void resp.body?.cancel?.().catch(() => {});
          throw new ExtensionDownloadError(SEGMENT_DIRECT_STREAM_CODE, {
            code: SEGMENT_DIRECT_STREAM_CODE,
          });
        }
      }

      const bytesRead = await streamResponseBodyToWriter({
        response: resp,
        write: writeAt
          ? async (chunk) => {
              const offsetInSeg = attemptBytes;
              await writeAt(offsetInSeg, chunk);
              attemptBytes += chunk.byteLength;
              onAttemptBytes?.(attemptBytes);
            }
          : async (chunk) => {
              const copy = chunk.slice();
              bufferedChunks.push(copy);
              bufferedBytes += copy.byteLength;
              if (onBufferedChunk) {
                await onBufferedChunk(copy.byteLength);
              }
            },
        signal,
        stallTimeoutMs,
        maxBytes,
        maxBytesError,
        onSinkWriteError: () => {
          sinkWriteFailed = true;
        },
      });

      if (hasRange && bytesRead !== seg.length) {
        throw new ExtensionDownloadError("分片字节长度与声明区间不符");
      }

      if (!writeAt && write) {
        for (const chunk of bufferedChunks) {
          await write(chunk);
          onChunkBytes?.(chunk.byteLength);
        }
      }
      return bytesRead;
    } catch (err) {
      if (writeAt && attemptBytes > 0 && rollbackAttempt) {
        await rollbackAttempt();
      }
      if (!writeAt && bufferedBytes > 0 && onAttemptReset) {
        onAttemptReset(bufferedBytes);
      }
      if (isAbortLikeError(err, signal) || sinkWriteFailed) throw err;
      if (
        err instanceof ExtensionDownloadError &&
        (err.code === SEGMENT_DIRECT_STREAM_CODE ||
          err.code === "UNWHITELISTED_CDN" ||
          err.code === "MEDIA_URL_EXPIRED" ||
          err.code === "SEGMENTS_SIZE_LIMIT" ||
          err.message === ARCHIVE_LIMIT_ERROR ||
          (maxBytesError && err.message === maxBytesError))
      ) {
        if (
          err.code === SEGMENT_DIRECT_STREAM_CODE ||
          candidates.length === 1 ||
          err.code === "SEGMENTS_SIZE_LIMIT" ||
          err.message === ARCHIVE_LIMIT_ERROR
        ) {
          throw err;
        }
      }
      lastErr = err;
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new ExtensionDownloadError("分片下载失败");
}

export interface ExecuteSegmentsListParams {
  taskId: string;
  spec: OffscreenDownloadSpec;
  segments: OffscreenSegmentSpec[];
  signal: AbortSignal;
  fetchFn: typeof fetch;
  openOpfsSink: (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ) => Promise<OpfsSinkLike>;
  reportProgress: TaskProgressReporter;
  handoffSinkAndWaitRelease: (params: {
    taskId: string;
    spec: OffscreenDownloadSpec;
    sink: OpfsSinkLike;
    signal: AbortSignal;
    reportProgress: TaskProgressReporter;
  }) => Promise<void>;
  stallTimeoutMs?: number;
  concurrency?: number;
  maxWindowBytes?: number;
  writeCoalesceBytes?: number;
}

/**
 * Downloads TS-HLS / explicit segment lists using 6-way bounded concurrent
 * prefetch (16 MiB RAM window with async backpressure) + ordered `0..N-1`
 * 2 MiB coalesced OPFS streaming writes. Large segments (>= 8 MiB) or single-
 * segment tasks stream directly to OPFS without RAM buffering.
 */
export async function executeSegmentsList(
  params: ExecuteSegmentsListParams,
): Promise<void> {
  const {
    taskId,
    spec,
    segments,
    signal,
    fetchFn,
    openOpfsSink,
    reportProgress,
    handoffSinkAndWaitRelease,
    stallTimeoutMs,
    concurrency = DEFAULT_SEGMENTS_CONCURRENCY,
    maxWindowBytes = DEFAULT_SEGMENTS_MAX_WINDOW_BYTES,
    writeCoalesceBytes = DEFAULT_OPFS_WRITE_COALESCE_BYTES,
  } = params;

  if (segments.length === 0 || segments.length > 2000) {
    throw new ExtensionDownloadError("分片数量无效");
  }

  const exactSegmentsTotal = segments.every(
    (s) => typeof s.length === "number" && s.length > 0,
  );
  const knownTotal = exactSegmentsTotal
    ? segments.reduce((sum, s) => sum + (s.length || 0), 0)
    : spec.sizeBytes || 0;
  if (knownTotal > MAX_SEGMENTS_TOTAL_BYTES) {
    throw new ExtensionDownloadError("分片下载总大小超过 8 GiB 安全上限", {
      code: "SEGMENTS_SIZE_LIMIT",
    });
  }

  const sink = await openOpfsSink(taskId, spec.mimeType);
  const sinkHasWriteAt = typeof sink.writeAt === "function";
  let committedOffset = 0;

  const coalescer = createContiguousWriteCoalescer({
    thresholdBytes: writeCoalesceBytes,
    startOffset: 0,
    ...(sinkHasWriteAt
      ? { writeAt: (pos, chunk) => sink.writeAt!(pos, chunk) }
      : { write: (chunk) => sink.write(chunk) }),
  });

  const emitProgress = (
    loaded: number,
    segIdx: number,
    statusText: string,
    force = false,
  ) => {
    const totalForDisplay =
      knownTotal > 0 && loaded <= knownTotal ? knownTotal : 0;
    const pct =
      knownTotal > 0
        ? Math.min(99, Math.floor((loaded / knownTotal) * 100))
        : Math.min(99, Math.floor(((segIdx + 1) / segments.length) * 100));
    reportProgress(
      {
        status: "downloading",
        statusText,
        loaded,
        total: totalForDisplay,
        totalIsExact: exactSegmentsTotal && totalForDisplay > 0,
        percent: pct,
      },
      force,
    );
  };

  const streamDirectSegmentAtHead = async (i: number): Promise<void> => {
    throwIfAborted(signal);
    const seg = segments[i];
    const remainingTaskBytes = MAX_SEGMENTS_TOTAL_BYTES - committedOffset;
    if (remainingTaskBytes <= 0) {
      throw new ExtensionDownloadError("分片下载总大小超过 8 GiB 安全上限", {
        code: "SEGMENTS_SIZE_LIMIT",
      });
    }
    // Flush previously coalesced bytes before streaming directly so truncate rollback is exact
    await coalescer.flush();
    const baseOffset = committedOffset;
    const segMaxBytes = Math.min(MAX_SINGLE_SEGMENT_BYTES, remainingTaskBytes);
    const segMaxBytesError =
      segMaxBytes < MAX_SINGLE_SEGMENT_BYTES
        ? "分片下载总大小超过 8 GiB 安全上限"
        : "单个分片大小超过 512 MiB 安全上限";

    const segCoalescer = createContiguousWriteCoalescer({
      thresholdBytes: writeCoalesceBytes,
      startOffset: baseOffset,
      ...(sinkHasWriteAt
        ? { writeAt: (pos, chunk) => sink.writeAt!(pos, chunk) }
        : { write: (chunk) => sink.write(chunk) }),
    });

    const segBytes = await streamSingleSegment({
      seg,
      spec,
      signal,
      fetchFn,
      stallTimeoutMs,
      writeAt: async (_segOffset, chunk) => {
        await segCoalescer.append(chunk);
      },
      rollbackAttempt: async () => {
        segCoalescer.discard();
        segCoalescer.resetOffset(baseOffset);
        if (sink.truncate) {
          await sink.truncate(baseOffset);
        }
      },
      onAttemptBytes: (bytesInAttempt) => {
        const loaded = baseOffset + bytesInAttempt;
        const totalForDisplay =
          knownTotal > 0 && loaded <= knownTotal ? knownTotal : 0;
        const pct =
          knownTotal > 0
            ? Math.min(99, Math.floor((loaded / knownTotal) * 100))
            : Math.min(99, Math.floor(((i + 0.5) / segments.length) * 100));
        reportProgress({
          status: "downloading",
          statusText: `正在下载分片 ${i + 1}/${segments.length}...`,
          loaded,
          total: totalForDisplay,
          totalIsExact: exactSegmentsTotal && totalForDisplay > 0,
          percent: pct,
        });
      },
      maxBytes: segMaxBytes,
      maxBytesError: segMaxBytesError,
    });
    await segCoalescer.flush();
    committedOffset += segBytes;
    coalescer.resetOffset(committedOffset);
    emitProgress(
      committedOffset,
      i,
      `已合并分片 ${i + 1}/${segments.length}...`,
      i === segments.length - 1,
    );
  };

  try {
    // For 1-2 segments (e.g. init.mp4 + single media segment), stream directly
    // to OPFS with 2 MiB coalescing and exact truncate rollback without RAM buffering.
    const effectiveConcurrency =
      segments.length <= 2
        ? 1
        : Math.max(1, Math.min(Math.floor(concurrency) || 1, segments.length));

    if (effectiveConcurrency === 1) {
      for (let i = 0; i < segments.length; i++) {
        await streamDirectSegmentAtHead(i);
      }
    } else {
      const poolAbort = new AbortController();

      type SlotState =
        | { kind: "buffered"; data: Uint8Array; byteLength: number }
        | { kind: "direct_barrier" };
      const readySlots = new Map<number, SlotState>();
      const windowWaiters: Array<() => void> = [];
      const consumerWaiters: Array<() => void> = [];

      let nextFetchIdx = 0;
      let nextWriteIdx = 0;
      let bufferedWindowBytes = 0;
      let liveInFlightBytes = 0;
      let fatalError: unknown = null;
      let fatalErrorIndex = Number.POSITIVE_INFINITY;

      const wakeAll = (list: Array<() => void>) => {
        for (const fn of list.splice(0)) fn();
      };

      const wakeAllWaiters = () => {
        wakeAll(windowWaiters);
        wakeAll(consumerWaiters);
      };

      const isStopped = () =>
        signal.aborted || poolAbort.signal.aborted || fatalError !== null;

      const waitOnQueue = (queue: Array<() => void>): Promise<void> => {
        if (isStopped()) return Promise.resolve();
        return new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", done);
            poolAbort.signal.removeEventListener("abort", done);
            resolve();
          };
          queue.push(done);
          signal.addEventListener("abort", done, { once: true });
          poolAbort.signal.addEventListener("abort", done, { once: true });
          if (isStopped()) {
            done();
          }
        });
      };

      const onParentAbort = () => {
        if (!poolAbort.signal.aborted) {
          poolAbort.abort(signal.reason);
        }
        wakeAllWaiters();
      };
      if (signal.aborted) {
        poolAbort.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onParentAbort, { once: true });
      }

      const recordFatal = (err: unknown, index: number) => {
        const isExpired =
          err instanceof ExtensionDownloadError &&
          err.code === "MEDIA_URL_EXPIRED";
        const isLimit =
          err instanceof ExtensionDownloadError &&
          err.code === "SEGMENTS_SIZE_LIMIT";
        const currentIsExpired =
          fatalError instanceof ExtensionDownloadError &&
          fatalError.code === "MEDIA_URL_EXPIRED";
        const isSecondaryAbort =
          !signal.aborted && isAbortLikeError(err, poolAbort.signal);

        if (
          fatalError === null ||
          (isExpired && !currentIsExpired) ||
          (isLimit && !currentIsExpired) ||
          (!isSecondaryAbort &&
            (isAbortLikeError(fatalError, poolAbort.signal) ||
              index < fatalErrorIndex))
        ) {
          fatalError = err;
          fatalErrorIndex = index;
        }
        if (!poolAbort.signal.aborted) {
          poolAbort.abort();
        }
        wakeAllWaiters();
      };

      const waitForWindow = async (slotIndex: number): Promise<void> => {
        while (
          !isStopped() &&
          slotIndex !== nextWriteIdx &&
          bufferedWindowBytes + liveInFlightBytes >= maxWindowBytes
        ) {
          await waitOnQueue(windowWaiters);
        }
      };

      const runProducer = async (): Promise<void> => {
        try {
          for (;;) {
            if (isStopped()) return;
            const myIdx = nextFetchIdx;
            if (myIdx >= segments.length) return;
            nextFetchIdx += 1;

            const seg = segments[myIdx];
            if (
              typeof seg.length === "number" &&
              seg.length >= SEGMENTS_DIRECT_STREAM_THRESHOLD_BYTES
            ) {
              readySlots.set(myIdx, { kind: "direct_barrier" });
              wakeAll(consumerWaiters);
              // Wait until consumer completes this direct-stream barrier before
              // continuing so we don't starve or race memory ahead of large segments.
              while (!isStopped() && nextWriteIdx <= myIdx) {
                await waitOnQueue(windowWaiters);
              }
              continue;
            }

            await waitForWindow(myIdx);
            if (isStopped()) return;

            const segParts: Uint8Array[] = [];
            let segInFlight = 0;

            try {
              const segBytes = await streamSingleSegment({
                seg,
                spec,
                signal: poolAbort.signal,
                fetchFn,
                stallTimeoutMs,
                directStreamThresholdBytes: SEGMENTS_DIRECT_STREAM_THRESHOLD_BYTES,
                maxBytes: MAX_SINGLE_SEGMENT_BYTES,
                maxBytesError: "单个分片大小超过 512 MiB 安全上限",
                onBufferedChunk: async (chunkBytes) => {
                  segInFlight += chunkBytes;
                  liveInFlightBytes += chunkBytes;
                  if (
                    committedOffset + bufferedWindowBytes + liveInFlightBytes >
                    MAX_SEGMENTS_TOTAL_BYTES
                  ) {
                    throw new ExtensionDownloadError(
                      "分片下载总大小超过 8 GiB 安全上限",
                      { code: "SEGMENTS_SIZE_LIMIT" },
                    );
                  }
                  const liveLoaded =
                    committedOffset + bufferedWindowBytes + liveInFlightBytes;
                  emitProgress(
                    liveLoaded,
                    Math.max(nextWriteIdx, 0),
                    `正在下载分片 ${Math.min(segments.length, nextWriteIdx + 1)}/${segments.length}...`,
                  );
                  await waitForWindow(myIdx);
                },
                onAttemptReset: (discarded) => {
                  const sub = Math.min(segInFlight, discarded);
                  segInFlight -= sub;
                  liveInFlightBytes = Math.max(0, liveInFlightBytes - sub);
                  wakeAll(windowWaiters);
                },
                write: async (chunk) => {
                  segParts.push(chunk);
                },
              });

              liveInFlightBytes = Math.max(0, liveInFlightBytes - segInFlight);
              segInFlight = 0;
              const merged = mergeByteParts(segParts, segBytes);
              bufferedWindowBytes += merged.byteLength;
              readySlots.set(myIdx, {
                kind: "buffered",
                data: merged,
                byteLength: merged.byteLength,
              });
              wakeAll(consumerWaiters);
            } catch (err) {
              if (segInFlight > 0) {
                liveInFlightBytes = Math.max(0, liveInFlightBytes - segInFlight);
                segInFlight = 0;
                wakeAll(windowWaiters);
              }
              if (
                err instanceof ExtensionDownloadError &&
                err.code === SEGMENT_DIRECT_STREAM_CODE
              ) {
                readySlots.set(myIdx, { kind: "direct_barrier" });
                wakeAll(consumerWaiters);
                while (!isStopped() && nextWriteIdx <= myIdx) {
                  await waitOnQueue(windowWaiters);
                }
                continue;
              }
              recordFatal(err, myIdx);
              return;
            }
          }
        } finally {
          if (isStopped()) {
            wakeAllWaiters();
          }
        }
      };

      const runConsumer = async (): Promise<void> => {
        try {
          while (nextWriteIdx < segments.length) {
            if (isStopped()) return;
            const slot = readySlots.get(nextWriteIdx);
            if (!slot) {
              await waitOnQueue(consumerWaiters);
              continue;
            }
            const idx = nextWriteIdx;
            readySlots.delete(idx);

            if (slot.kind === "direct_barrier") {
              try {
                await streamDirectSegmentAtHead(idx);
              } catch (err) {
                recordFatal(err, idx);
                return;
              }
              nextWriteIdx += 1;
              wakeAll(windowWaiters);
              continue;
            }

            if (committedOffset + slot.byteLength > MAX_SEGMENTS_TOTAL_BYTES) {
              bufferedWindowBytes = Math.max(
                0,
                bufferedWindowBytes - slot.byteLength,
              );
              recordFatal(
                new ExtensionDownloadError("分片下载总大小超过 8 GiB 安全上限", {
                  code: "SEGMENTS_SIZE_LIMIT",
                }),
                idx,
              );
              return;
            }

            try {
              await coalescer.append(slot.data);
            } catch (err) {
              bufferedWindowBytes = Math.max(
                0,
                bufferedWindowBytes - slot.byteLength,
              );
              recordFatal(err, idx);
              return;
            }
            committedOffset += slot.byteLength;
            bufferedWindowBytes = Math.max(
              0,
              bufferedWindowBytes - slot.byteLength,
            );
            nextWriteIdx += 1;
            wakeAll(windowWaiters);
            emitProgress(
              committedOffset,
              idx,
              `已合并分片 ${idx + 1}/${segments.length}...`,
              idx === segments.length - 1,
            );
          }
        } finally {
          wakeAllWaiters();
        }
      };

      const producers: Array<Promise<void>> = [];
      for (let w = 0; w < effectiveConcurrency; w++) {
        producers.push(runProducer());
      }
      const consumer = runConsumer();

      try {
        await Promise.allSettled([...producers, consumer]);
      } finally {
        signal.removeEventListener("abort", onParentAbort);
        readySlots.clear();
      }

      throwIfAborted(signal);
      if (fatalError !== null) {
        throw fatalError;
      }
      await coalescer.flush();
    }

    await handoffSinkAndWaitRelease({
      taskId,
      spec,
      sink,
      signal,
      reportProgress,
    });
  } catch (err) {
    coalescer.discard();
    await sink.cleanup(err);
    throw err;
  }
}

export interface ExecuteHlsParams {
  taskId: string;
  spec: OffscreenDownloadSpec;
  signal: AbortSignal;
  fetchFn: typeof fetch;
  opfsStorage: OpfsStorageLike | StorageManager | null;
  openOpfsSink: (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ) => Promise<OpfsSinkLike>;
  createProgressReporter: (
    taskId: string,
    defaultStatus?: "downloading" | "muxing" | "saving",
  ) => TaskProgressReporter;
  handoffSinkAndWaitRelease: (params: {
    taskId: string;
    spec: OffscreenDownloadSpec;
    sink: OpfsSinkLike;
    signal: AbortSignal;
    reportProgress: TaskProgressReporter;
  }) => Promise<void>;
  mediabunnyMod?: Record<string, unknown> | null;
  stallTimeoutMs?: number;
  onEnterAdaptiveTask: (allowedOrigins: string[]) => void;
  onExitAdaptiveTask: () => void;
}

export async function executeHls(params: ExecuteHlsParams): Promise<void> {
  const {
    taskId,
    spec,
    signal,
    fetchFn,
    opfsStorage,
    openOpfsSink,
    createProgressReporter,
    handoffSinkAndWaitRelease,
    mediabunnyMod,
    stallTimeoutMs,
    onEnterAdaptiveTask,
    onExitAdaptiveTask,
  } = params;

  const manifestRoutes = spec.routes.map((r) => r.trim()).filter(Boolean);
  if (manifestRoutes.length === 0) {
    throw new ExtensionDownloadError("缺少 HLS 清单地址");
  }

  const runAdaptive = async (
    adaptiveSpec: OffscreenDownloadSpec,
  ): Promise<void> => {
    const allowedOrigins = buildEffectiveExtraOrigins(
      adaptiveSpec.apiOrigin,
      adaptiveSpec.extraAllowedOrigins,
    );
    await executeAdaptiveHlsMux({
      taskId,
      spec: adaptiveSpec,
      signal,
      fetchFn,
      opfsStorage,
      openOpfsSink,
      reportProgress: createProgressReporter(taskId, "downloading"),
      handoffSinkAndWaitRelease,
      allowedOrigins,
      mediabunnyMod,
      stallTimeoutMs,
      onEnterTask: () => onEnterAdaptiveTask(allowedOrigins),
      onExitTask: onExitAdaptiveTask,
    });
  };

  if (spec.hlsOptions?.mode === "adaptive") {
    await runAdaptive(spec);
    return;
  }

  let resolvedSegments: OffscreenSegmentSpec[] | null = null;
  let lastErr: unknown;
  for (const route of manifestRoutes) {
    throwIfAborted(signal);
    try {
      resolvedSegments = await resolveHlsVodSegments({
        manifestUrl: route,
        spec,
        signal,
        fetchFn,
        stallTimeoutMs,
      });
      break;
    } catch (err) {
      if (isAbortLikeError(err, signal)) throw err;
      if (
        err instanceof ExtensionDownloadError &&
        err.code === "ESCALATE_ADAPTIVE_HLS"
      ) {
        const audioOnly = spec.hlsOptions?.qualityPreference === "audio";
        const targetExt = audioOnly ? ".m4a" : ".mp4";
        const normalizedFilename = /\.ts$/i.test(spec.filename)
          ? spec.filename.replace(/\.ts$/i, targetExt)
          : spec.filename;
        const escalatedSpec: OffscreenDownloadSpec = {
          ...spec,
          filename: normalizedFilename,
          mimeType: audioOnly ? "audio/mp4" : "video/mp4",
          hlsOptions: {
            ...(spec.hlsOptions || {}),
            mode: "adaptive",
          },
        };
        await runAdaptive(escalatedSpec);
        return;
      }
      if (
        err instanceof ExtensionDownloadError &&
        (err.code === "DRM_NOT_SUPPORTED" ||
          err.code === "HLS_LIVE_NOT_SUPPORTED" ||
          err.code === "HLS_INSECURE_KEY_URI" ||
          err.code === "HLS_DURATION_LIMIT")
      ) {
        throw err;
      }
      lastErr = err;
    }
  }

  if (!resolvedSegments) {
    throw lastErr instanceof Error
      ? lastErr
      : new ExtensionDownloadError("HLS 清单解析失败");
  }

  await executeSegmentsList({
    taskId,
    spec,
    segments: resolvedSegments,
    signal,
    fetchFn,
    openOpfsSink,
    reportProgress: createProgressReporter(taskId, "downloading"),
    handoffSinkAndWaitRelease,
    stallTimeoutMs,
  });
}
