import { buildSafeDownloadPath, formatBatchItemIndex } from "../filenameSanitizer";
import {
  ExtensionDownloadError,
  isAbortLikeError,
  streamResponseBodyToWriter,
  throwIfAborted,
  whitelistedFetch,
  type OpfsSinkLike,
} from "../opfsStreamTransfer";
import {
  ARCHIVE_LIMIT_ERROR,
  MAX_BATCH_ZIP_BYTES,
} from "../planning/enqueuePlanBuilder";
import type { OffscreenDownloadSpec, OffscreenZipEntrySpec } from "../protocol";
import { createStreamingStoreZipWriter } from "../streamingStoreZip";
import type { TaskProgressReporter } from "./progressReporter";
import {
  makeHttpStatusDownloadError,
  streamSingleSegment,
} from "./segmentsDownload";
import {
  DEFAULT_OPFS_WRITE_COALESCE_BYTES,
  createCoalescedZipSink,
  mergeByteParts,
} from "./writeCoalescer";

export const DEFAULT_BATCH_ZIP_CONCURRENCY = 6;
export const DEFAULT_BATCH_ZIP_MAX_WINDOW_BYTES = 16 * 1024 * 1024;
export const BATCH_ZIP_DIRECT_STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024;

export function sanitizeZipEntryPath(
  rawEntryName: string,
  fallbackIdx: number,
): string {
  const parts = rawEntryName
    .split(/[/\\]+/)
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..");
  if (parts.length === 0) {
    return `${formatBatchItemIndex(fallbackIdx + 1)}.bin`;
  }
  const last = parts[parts.length - 1];
  const dot = last.lastIndexOf(".");
  const ext = dot > 0 ? last.slice(dot + 1) : "";
  const stem = dot > 0 ? last.slice(0, dot) : last;
  const folderPrefix = parts.slice(0, -1).join("/");
  return buildSafeDownloadPath({
    prefix: folderPrefix,
    stem,
    ext,
  });
}

export interface ExecuteBatchZipParams {
  taskId: string;
  spec: OffscreenDownloadSpec;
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
  nowFn: () => number;
  stallTimeoutMs?: number;
  concurrency?: number;
  maxWindowBytes?: number;
  writeCoalesceBytes?: number;
}

/**
 * Executes `spec.kind === "batch_zip"` with a 6-way bounded concurrent
 * producer-consumer fetch pipeline (16 MiB RAM window + live 500 MiB archive
 * cap + direct streaming for >= 8 MiB / segmented entries) feeding an ordered
 * `StreamingStoreZip` wrapped in an interval-aware 2 MiB coalesced OPFS sink.
 */
export async function executeBatchZip(
  params: ExecuteBatchZipParams,
): Promise<void> {
  const {
    taskId,
    spec,
    signal,
    fetchFn,
    openOpfsSink,
    reportProgress,
    handoffSinkAndWaitRelease,
    nowFn,
    stallTimeoutMs,
    concurrency = DEFAULT_BATCH_ZIP_CONCURRENCY,
    maxWindowBytes = DEFAULT_BATCH_ZIP_MAX_WINDOW_BYTES,
    writeCoalesceBytes = DEFAULT_OPFS_WRITE_COALESCE_BYTES,
  } = params;
  const fetchOpts = stallTimeoutMs !== undefined ? { stallTimeoutMs } : undefined;
  const entries = spec.zipEntries ?? [];
  if (entries.length === 0) {
    throw new ExtensionDownloadError("ZIP 打包列表为空");
  }

  let upfrontBytes = 0;
  let allSizesKnown = true;
  for (const entry of entries) {
    const sz =
      typeof entry.sizeBytes === "number" &&
      Number.isFinite(entry.sizeBytes) &&
      entry.sizeBytes > 0
        ? entry.sizeBytes
        : 0;
    if (sz === 0) {
      allSizesKnown = false;
    }
    upfrontBytes += sz;
    if (upfrontBytes > MAX_BATCH_ZIP_BYTES) {
      throw new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR);
    }
  }

  const rawSink = await openOpfsSink(taskId, "application/zip");
  const coalescedSink = createCoalescedZipSink(rawSink, writeCoalesceBytes);
  const zipWriter = createStreamingStoreZipWriter(coalescedSink, { now: nowFn });
  let totalBytes = 0;

  const resolveZipDisplayTotal = (loadedBytes: number): number =>
    allSizesKnown && upfrontBytes > 0 && loadedBytes <= upfrontBytes
      ? upfrontBytes
      : 0;

  const computeZipEntryPercent = (
    entryIdx: number,
    entryLoaded: number,
    entryDeclaredLen: number,
    totalLoaded: number,
  ): number => {
    if (allSizesKnown && upfrontBytes > 0) {
      return Math.min(97, Math.floor((totalLoaded / upfrontBytes) * 97));
    }
    const frac =
      entryDeclaredLen > 0
        ? Math.min(0.95, entryLoaded / entryDeclaredLen)
        : entryLoaded > 0
          ? 0.5
          : 0;
    return Math.min(97, Math.floor(((entryIdx + frac) / entries.length) * 97));
  };

  const isDirectStreamEntry = (entry: OffscreenZipEntrySpec): boolean =>
    Boolean(
      (entry.segments && entry.segments.length > 0) ||
        (typeof entry.sizeBytes === "number" &&
          Number.isFinite(entry.sizeBytes) &&
          entry.sizeBytes >= BATCH_ZIP_DIRECT_STREAM_THRESHOLD_BYTES),
    );

  const validateEntryResponse = (
    resp: Response,
    entryIndex: number,
  ): number => {
    if (resp.status !== 200) {
      void resp.body?.cancel?.().catch(() => {});
      throw makeHttpStatusDownloadError(
        resp.status,
        `条目返回 HTTP ${resp.status}`,
      );
    }
    const contentType = String(resp.headers?.get?.("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (
      contentType === "text/html" ||
      contentType === "application/xhtml+xml" ||
      contentType === "image/svg+xml"
    ) {
      void resp.body?.cancel?.().catch(() => {});
      throw new ExtensionDownloadError(
        `打包条目 #${entryIndex + 1} 返回非媒体内容类型（${contentType}）`,
      );
    }
    const rawContentLen = resp.headers?.get?.("content-length") || "";
    return /^\d+$/.test(rawContentLen.trim())
      ? Number(rawContentLen.trim())
      : entries[entryIndex]?.sizeBytes || 0;
  };

  const streamDirectEntryAtHead = async (i: number): Promise<void> => {
    throwIfAborted(signal);
    const entry = entries[i];
    const safeEntryPath = sanitizeZipEntryPath(entry.entryName, i);
    const remaining = MAX_BATCH_ZIP_BYTES - totalBytes;
    if (remaining <= 0) {
      throw new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR);
    }

    if (entry.segments && entry.segments.length > 0) {
      let segBytes = 0;
      await zipWriter.beginEntry(safeEntryPath);
      try {
        for (const seg of entry.segments) {
          const left = remaining - segBytes;
          if (left <= 0) {
            throw new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR);
          }
          await streamSingleSegment({
            seg,
            spec,
            signal,
            fetchFn,
            stallTimeoutMs,
            write: async (chunk) => {
              await zipWriter.writeChunk(chunk);
              segBytes += chunk.byteLength;
              const curLoaded = totalBytes + segBytes;
              reportProgress({
                status: "downloading",
                statusText: `正在流式写入打包文件 ${i + 1}/${entries.length}...`,
                loaded: curLoaded,
                total: resolveZipDisplayTotal(curLoaded),
                totalIsExact: false,
                percent: computeZipEntryPercent(
                  i,
                  segBytes,
                  entry.sizeBytes || 0,
                  curLoaded,
                ),
              });
            },
            maxBytes: left,
            maxBytesError: ARCHIVE_LIMIT_ERROR,
          });
        }
        await zipWriter.finishEntry();
      } catch (err) {
        await zipWriter.rollbackEntry();
        throw err;
      }
      totalBytes += segBytes;
    } else {
      const routes = entry.routes.map((r) => r.trim()).filter(Boolean);
      if (routes.length === 0) {
        throw new ExtensionDownloadError(`打包条目 #${i + 1} 缺少下载线路`);
      }
      let entryWritten = false;
      let entryFinalBytes = 0;
      let lastRouteErr: unknown;

      for (const route of routes) {
        throwIfAborted(signal);
        let beganStreamingEntry = false;
        let sinkWriteFailed = false;
        try {
          const resp = await whitelistedFetch(
            fetchFn,
            route,
            spec,
            { method: "GET" },
            signal,
            fetchOpts,
          );
          const entryDeclaredLen = validateEntryResponse(resp, i);

          if (zipWriter.supportsRollback) {
            await zipWriter.beginEntry(safeEntryPath);
            beganStreamingEntry = true;
            let streamedLen = 0;
            await streamResponseBodyToWriter({
              response: resp,
              write: async (chunk) => {
                await zipWriter.writeChunk(chunk);
                streamedLen += chunk.byteLength;
                const curLoaded = totalBytes + streamedLen;
                reportProgress({
                  status: "downloading",
                  statusText: `正在流式写入打包文件 ${i + 1}/${entries.length}...`,
                  loaded: curLoaded,
                  total: resolveZipDisplayTotal(curLoaded),
                  totalIsExact: false,
                  percent: computeZipEntryPercent(
                    i,
                    streamedLen,
                    entryDeclaredLen,
                    curLoaded,
                  ),
                });
              },
              signal,
              stallTimeoutMs,
              maxBytes: remaining,
              maxBytesError: ARCHIVE_LIMIT_ERROR,
              onSinkWriteError: () => {
                sinkWriteFailed = true;
              },
            });
            await zipWriter.finishEntry();
            beganStreamingEntry = false;
            entryFinalBytes = streamedLen;
          } else {
            const parts: Uint8Array[] = [];
            let len = 0;
            await streamResponseBodyToWriter({
              response: resp,
              write: async (chunk) => {
                parts.push(chunk.slice());
                len += chunk.byteLength;
                const curLoaded = totalBytes + len;
                reportProgress({
                  status: "downloading",
                  statusText: `正在流式写入打包文件 ${i + 1}/${entries.length}...`,
                  loaded: curLoaded,
                  total: resolveZipDisplayTotal(curLoaded),
                  totalIsExact: false,
                  percent: computeZipEntryPercent(
                    i,
                    len,
                    entryDeclaredLen,
                    curLoaded,
                  ),
                });
              },
              signal,
              stallTimeoutMs,
              maxBytes: remaining,
              maxBytesError: ARCHIVE_LIMIT_ERROR,
            });
            await zipWriter.beginEntry(safeEntryPath);
            beganStreamingEntry = true;
            await zipWriter.writeChunk(mergeByteParts(parts, len));
            await zipWriter.finishEntry();
            beganStreamingEntry = false;
            entryFinalBytes = len;
          }
          entryWritten = true;
          break;
        } catch (err) {
          if (beganStreamingEntry) {
            await zipWriter.rollbackEntry();
          }
          if (isAbortLikeError(err, signal) || sinkWriteFailed) throw err;
          if (err instanceof Error && err.message === ARCHIVE_LIMIT_ERROR) {
            throw err;
          }
          lastRouteErr = err;
        }
      }
      if (!entryWritten) {
        throw lastRouteErr instanceof Error
          ? lastRouteErr
          : new ExtensionDownloadError(`打包条目 #${i + 1} 下载失败`);
      }
      totalBytes += entryFinalBytes;
    }

    const donePct =
      allSizesKnown && upfrontBytes > 0
        ? Math.min(97, Math.floor((totalBytes / upfrontBytes) * 97))
        : Math.min(97, Math.round(((i + 1) / entries.length) * 97));
    reportProgress(
      {
        status: "downloading",
        statusText: `正在收集打包文件 ${i + 1}/${entries.length}...`,
        loaded: totalBytes,
        total: resolveZipDisplayTotal(totalBytes),
        totalIsExact: false,
        percent: donePct,
      },
      true,
    );
  };

  try {
    const effectiveConcurrency = Math.max(
      1,
      Math.min(Math.floor(concurrency) || 1, entries.length),
    );

    if (effectiveConcurrency === 1) {
      for (let i = 0; i < entries.length; i++) {
        await streamDirectEntryAtHead(i);
      }
    } else {
      const poolAbort = new AbortController();

      type EntrySlot =
        | { kind: "buffered"; data: Uint8Array; byteLength: number }
        | { kind: "direct_barrier" };
      const readySlots = new Map<number, EntrySlot>();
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
          err instanceof Error && err.message === ARCHIVE_LIMIT_ERROR;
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

      const waitForWindow = async (entryIndex: number): Promise<void> => {
        while (
          !isStopped() &&
          entryIndex !== nextWriteIdx &&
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
            if (myIdx >= entries.length) return;
            nextFetchIdx += 1;

            const entry = entries[myIdx];
            if (isDirectStreamEntry(entry)) {
              readySlots.set(myIdx, { kind: "direct_barrier" });
              wakeAll(consumerWaiters);
              while (!isStopped() && nextWriteIdx <= myIdx) {
                await waitOnQueue(windowWaiters);
              }
              continue;
            }

            await waitForWindow(myIdx);
            if (isStopped()) return;

            const routes = entry.routes.map((r) => r.trim()).filter(Boolean);
            if (routes.length === 0) {
              recordFatal(
                new ExtensionDownloadError(`打包条目 #${myIdx + 1} 缺少下载线路`),
                myIdx,
              );
              return;
            }

            let entryFetched = false;
            let entryData: Uint8Array | null = null;
            let lastRouteErr: unknown;

            for (const route of routes) {
              if (isStopped()) return;
              let entryInFlight = 0;
              const parts: Uint8Array[] = [];
              try {
                const resp = await whitelistedFetch(
                  fetchFn,
                  route,
                  spec,
                  { method: "GET" },
                  poolAbort.signal,
                  fetchOpts,
                );
                const entryDeclaredLen = validateEntryResponse(resp, myIdx);
                if (
                  entryDeclaredLen > 0 &&
                  totalBytes +
                    bufferedWindowBytes +
                    liveInFlightBytes +
                    entryDeclaredLen >
                    MAX_BATCH_ZIP_BYTES
                ) {
                  void resp.body?.cancel?.().catch(() => {});
                  throw new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR);
                }
                if (
                  entryDeclaredLen >= BATCH_ZIP_DIRECT_STREAM_THRESHOLD_BYTES &&
                  zipWriter.supportsRollback
                ) {
                  // Hand off oversized unknown-upfront entry to direct head streaming
                  void resp.body?.cancel?.().catch(() => {});
                  readySlots.set(myIdx, { kind: "direct_barrier" });
                  wakeAll(consumerWaiters);
                  while (!isStopped() && nextWriteIdx <= myIdx) {
                    await waitOnQueue(windowWaiters);
                  }
                  entryFetched = true;
                  entryData = null;
                  break;
                }

                const len = await streamResponseBodyToWriter({
                  response: resp,
                  write: async (chunk) => {
                    const copy = chunk.slice();
                    parts.push(copy);
                    entryInFlight += copy.byteLength;
                    liveInFlightBytes += copy.byteLength;
                    const curLoaded =
                      totalBytes + bufferedWindowBytes + liveInFlightBytes;
                    if (curLoaded > MAX_BATCH_ZIP_BYTES) {
                      throw new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR);
                    }
                    reportProgress({
                      status: "downloading",
                      statusText: `正在流式写入打包文件 ${Math.min(entries.length, nextWriteIdx + 1)}/${entries.length}...`,
                      loaded: curLoaded,
                      total: resolveZipDisplayTotal(curLoaded),
                      totalIsExact: false,
                      percent: computeZipEntryPercent(
                        nextWriteIdx,
                        entryInFlight,
                        entryDeclaredLen,
                        curLoaded,
                      ),
                    });
                    await waitForWindow(myIdx);
                  },
                  signal: poolAbort.signal,
                  stallTimeoutMs,
                  maxBytes: MAX_BATCH_ZIP_BYTES,
                  maxBytesError: ARCHIVE_LIMIT_ERROR,
                });

                liveInFlightBytes = Math.max(0, liveInFlightBytes - entryInFlight);
                entryInFlight = 0;
                entryData = mergeByteParts(parts, len);
                entryFetched = true;
                break;
              } catch (err) {
                if (entryInFlight > 0) {
                  liveInFlightBytes = Math.max(
                    0,
                    liveInFlightBytes - entryInFlight,
                  );
                  entryInFlight = 0;
                  wakeAll(windowWaiters);
                }
                if (isAbortLikeError(err, poolAbort.signal)) {
                  recordFatal(err, myIdx);
                  return;
                }
                if (
                  err instanceof Error &&
                  err.message === ARCHIVE_LIMIT_ERROR
                ) {
                  recordFatal(err, myIdx);
                  return;
                }
                lastRouteErr = err;
              }
            }

            if (!entryFetched) {
              recordFatal(
                lastRouteErr instanceof Error
                  ? lastRouteErr
                  : new ExtensionDownloadError(`打包条目 #${myIdx + 1} 下载失败`),
                myIdx,
              );
              return;
            }

            if (entryData !== null) {
              bufferedWindowBytes += entryData.byteLength;
              readySlots.set(myIdx, {
                kind: "buffered",
                data: entryData,
                byteLength: entryData.byteLength,
              });
              wakeAll(consumerWaiters);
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
          while (nextWriteIdx < entries.length) {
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
                await streamDirectEntryAtHead(idx);
              } catch (err) {
                recordFatal(err, idx);
                return;
              }
              nextWriteIdx += 1;
              wakeAll(windowWaiters);
              continue;
            }

            if (totalBytes + slot.byteLength > MAX_BATCH_ZIP_BYTES) {
              bufferedWindowBytes = Math.max(
                0,
                bufferedWindowBytes - slot.byteLength,
              );
              recordFatal(new ExtensionDownloadError(ARCHIVE_LIMIT_ERROR), idx);
              return;
            }

            const safeEntryPath = sanitizeZipEntryPath(entries[idx].entryName, idx);
            try {
              await zipWriter.beginEntry(safeEntryPath);
              await zipWriter.writeChunk(slot.data);
              await zipWriter.finishEntry();
            } catch (err) {
              try {
                await zipWriter.rollbackEntry();
              } catch {
                // Ignore rollback failure when sink itself failed
              }
              bufferedWindowBytes = Math.max(
                0,
                bufferedWindowBytes - slot.byteLength,
              );
              recordFatal(err, idx);
              return;
            }

            totalBytes += slot.byteLength;
            bufferedWindowBytes = Math.max(
              0,
              bufferedWindowBytes - slot.byteLength,
            );
            nextWriteIdx += 1;
            wakeAll(windowWaiters);

            const donePct =
              allSizesKnown && upfrontBytes > 0
                ? Math.min(97, Math.floor((totalBytes / upfrontBytes) * 97))
                : Math.min(97, Math.round(((idx + 1) / entries.length) * 97));
            reportProgress(
              {
                status: "downloading",
                statusText: `正在收集打包文件 ${idx + 1}/${entries.length}...`,
                loaded: totalBytes,
                total: resolveZipDisplayTotal(totalBytes),
                totalIsExact: false,
                percent: donePct,
              },
              true,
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
    }

    throwIfAborted(signal);
    reportProgress(
      {
        status: "saving",
        statusText: "正在写入 ZIP 压缩包...",
        loaded: totalBytes,
        total: totalBytes,
        totalIsExact: true,
        percent: 98,
        speed: 0,
      },
      true,
    );
    await zipWriter.finalize();
    await coalescedSink.flush();

    await handoffSinkAndWaitRelease({
      taskId,
      spec: { ...spec, mimeType: "application/zip" },
      sink: rawSink,
      signal,
      reportProgress,
    });
  } catch (err) {
    coalescedSink.discard();
    await rawSink.cleanup(err);
    throw err;
  }
}
