import { acquireBufferedSlot } from "../../downloads/buffered";
import {
  evaluateSingleTargetForWebZip,
  evaluateWebZipBatchCapability,
  extractDescriptionTitleFallback,
  formatWebZipBlockedMessage,
  isRefererBlockedWebImageUrl,
  isTbvideoVideoItem,
  type WebZipCapabilityDecision,
} from "../../core/media";
import type {
  Attachment,
  MediaItem,
  MediaSelection,
  Resource,
  ToastType,
  UnifiedMedia,
} from "../../types/media";
import {
  readyItem,
  readyVariant,
  resourceSource,
  sourceUrl,
  type DownloadTarget,
} from "../../utils/mediaContract";
import type { HlsSegment } from "../../utils/segmentDownload";
import { buildArchiveFilename } from "../../utils/videoFilename";
import {
  createLocalizedMessage,
  formatDownloadText,
  localizeDownloadError,
  type DownloadMessageKey,
} from "../../utils/downloadI18n";
import type { useVideoStore } from "../../stores/video";
import type { VideoSelection } from "../useVideoSelection";
import {
  abortable,
  checkAbort,
  filenameFor,
  freeze,
  MAX_ARCHIVE_BYTES,
  triggerBrowserDownload,
  type ArchiveEntry,
  type ItemSnapshot,
  type SegmentArchiveModule,
} from "./helpers";
import type { StreamingStoreZipWriter } from "../../core/zip/streamingStoreZip";
import type { WebZipSink } from "../../core/zip/webOpfsZipSink";
import { downloadWebCoverAsset } from "./coverDownload";

const WEB_ZIP_CONCURRENCY = 6;
const WEB_ZIP_MAX_WINDOW_BYTES = 16 * 1024 * 1024; // 16 MiB bounded in-flight window
const WEB_ZIP_STREAM_CHUNK_BYTES = 256 * 1024;

export interface ExternalMediaDownloadOutcome {
  totalItems: number;
  readyItems: number;
  queuedCount: number;
  skippedLivePhotoCount: number;
  skippedUnavailableCount: number;
  skippedDeferredCount: number;
  skippedUnsupportedCount: number;
  skippedInFlightCount: number;
  skippedExtensionRequiredCount: number;
  viaZip: boolean;
  deduped?: boolean;
  notifiedByArchive?: boolean;
}

type HandoffBatchSummary = {
  queuedCount: number;
  skippedLivePhotoCount: number;
  skippedUnsupportedCount: number;
  skippedInFlightCount?: number;
  skippedExtensionRequiredCount?: number;
  notifiedByArchive?: boolean;
};

type StreamingArchiveBuilder = (
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
  setStatus: (
    statusText: string,
    status?: "preparing" | "downloading",
    statusMessage?: ReturnType<typeof createLocalizedMessage>,
  ) => void,
  segmentMod: SegmentArchiveModule,
  zipWriter: StreamingStoreZipWriter,
  monitor: { receive: (count: number) => void; finish: () => void },
) => Promise<{ entryCount: number; totalBytes: number }>;

async function writeArchiveEntryToZip(
  zipWriter: StreamingStoreZipWriter,
  entry: ArchiveEntry,
  signal: AbortSignal,
  onBytes?: (count: number) => void,
): Promise<number> {
  checkAbort(signal);
  await zipWriter.beginEntry(entry.filename);
  let written = 0;
  try {
    if (entry.data instanceof Uint8Array) {
      const buf = entry.data;
      for (let offset = 0; offset < buf.byteLength; offset += WEB_ZIP_STREAM_CHUNK_BYTES) {
        checkAbort(signal);
        const end = Math.min(buf.byteLength, offset + WEB_ZIP_STREAM_CHUNK_BYTES);
        const slice = buf.subarray(offset, end);
        await zipWriter.writeChunk(slice);
        written += slice.byteLength;
        onBytes?.(slice.byteLength);
      }
    } else if (typeof entry.data.stream === "function") {
      const reader = entry.data.stream().getReader();
      try {
        for (;;) {
          checkAbort(signal);
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await zipWriter.writeChunk(value);
            written += value.byteLength;
            onBytes?.(value.byteLength);
          }
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = new Uint8Array(await entry.data.arrayBuffer());
      for (let offset = 0; offset < buf.byteLength; offset += WEB_ZIP_STREAM_CHUNK_BYTES) {
        checkAbort(signal);
        const end = Math.min(buf.byteLength, offset + WEB_ZIP_STREAM_CHUNK_BYTES);
        const slice = buf.subarray(offset, end);
        await zipWriter.writeChunk(slice);
        written += slice.byteLength;
        onBytes?.(slice.byteLength);
      }
    }
    await zipWriter.finishEntry();
    return written;
  } catch (err) {
    await zipWriter.rollbackEntry().catch(() => {});
    throw err;
  }
}

export function archiveFilenameFor(
  resultData: UnifiedMedia | null,
  snapshots: ItemSnapshot[],
): string {
  return buildArchiveFilename({
    title:
      resultData?.title?.trim() ||
      snapshots.find((s) => s.item.title?.trim())?.item.title?.trim() ||
      extractDescriptionTitleFallback(resultData?.description),
    author: resultData?.author?.name?.trim() || resultData?.author?.id?.trim(),
    count: snapshots.length,
    fallback:
      resultData?.content_id ||
      resultData?.source_url ||
      snapshots[0]?.item.id ||
      "archive",
  });
}

export function createArchiveController(deps: {
  videoStore: ReturnType<typeof useVideoStore>;
  showToast: (message: string, type?: ToastType, duration?: number) => unknown;
  getLocale?: () => string;
  apiContext: { apiOrigin: string };
  archiveRetries: Map<number, () => Promise<void>>;
  ownsTask: (id: number, controller: AbortController) => boolean;
  monitorTransfer: (
    id: number,
    controller: AbortController,
    startedAt?: number,
    bytes?: boolean,
  ) => { receive: (count: number) => void; finish: () => void };
  snapshotTarget: (snapshot: ItemSnapshot, item: MediaItem) => DownloadTarget;
  selectionFor?: (itemId: string) => MediaSelection | null;
  preparedSnapshot: (
    snapshot: ItemSnapshot,
    item: MediaItem,
    target: Extract<DownloadTarget, { variant: unknown }>,
  ) => ItemSnapshot;
  resolvedTarget: (
    snapshot: ItemSnapshot,
    signal: AbortSignal,
    refresh?: boolean,
    onRateLimitWait?: (seconds: number) => void,
  ) => Promise<{
    item: MediaItem;
    target: Extract<DownloadTarget, { variant: unknown }>;
  }>;
}) {
  const {
    videoStore,
    showToast,
    apiContext,
    archiveRetries,
    ownsTask,
    monitorTransfer,
    snapshotTarget,
    selectionFor,
    preparedSnapshot,
    resolvedTarget,
  } = deps;

  const getLocale = () => deps.getLocale?.() ?? "zh-CN";
  const t = (
    key: DownloadMessageKey,
    params?: Record<string, string | number>,
  ) => formatDownloadText(key, getLocale(), params);

  async function runArchive(
    filename: string,
    build: StreamingArchiveBuilder,
    retryId?: number,
    knownEstimatedBytes = 0,
  ): Promise<void> {
    const id =
      retryId ??
      videoStore.addDownload({
        filename,
        status: "preparing",
        statusText: t("status_preparing_generic"),
        statusMessage: createLocalizedMessage("status_preparing_generic"),
      });
    const controller = new AbortController();
    archiveRetries.set(id, () =>
      runArchive(filename, build, id, knownEstimatedBytes),
    );
    videoStore.updateDownload(id, {
      abortController: controller,
      status: "preparing",
      statusText: t("status_archive_preparing"),
      statusMessage: createLocalizedMessage("status_archive_preparing"),
      percent: 0,
      error: null,
      errorMessage: null,
      progressKind: "archive",
      nativeAvailable: false,
      elapsed: 0,
      speed: 0,
      averageSpeed: 0,
    });
    const monitor = monitorTransfer(id, controller, Date.now(), true);
    let release: (() => void) | undefined;
    let sink: WebZipSink | null = null;
    let completed = false;
    try {
      videoStore.updateDownload(id, {
        status: "queued",
        statusText: t("status_archive_waiting"),
        statusMessage: createLocalizedMessage("status_archive_waiting"),
      });
      release = await acquireBufferedSlot(controller.signal);
      checkAbort(controller.signal);
      videoStore.updateDownload(id, {
        status: "preparing",
        statusText: t("status_archive_preparing"),
        statusMessage: createLocalizedMessage("status_archive_preparing"),
      });
      const [zipMod, sinkMod, segmentMod] = await abortable(
        Promise.all([
          import("../../core/zip/streamingStoreZip"),
          import("../../core/zip/webOpfsZipSink"),
          import("../../utils/segmentDownload"),
        ]),
        controller.signal,
      );
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) return;
      sink = await sinkMod.openWebZipSink({ knownEstimatedBytes });
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) return;
      const zipWriter = zipMod.createStreamingStoreZipWriter(sink);
      videoStore.updateDownload(id, {
        status: "downloading",
        statusText: t("status_archive_packing"),
        statusMessage: createLocalizedMessage("status_archive_packing"),
      });
      const built = await build(
        controller.signal,
        (done, total) => {
          checkAbort(controller.signal);
          if (!ownsTask(id, controller)) return;
          videoStore.updateDownload(id, {
            percent: Math.min(95, Math.round((done / total) * 95)),
            statusText: t("status_archive_progress", { done, total }),
            statusMessage: createLocalizedMessage("status_archive_progress", {
              done,
              total,
            }),
          });
        },
        (statusText, status, statusMessage) => {
          if (ownsTask(id, controller)) {
            videoStore.updateDownload(id, {
              ...(status ? { status } : {}),
              statusText,
              statusMessage: statusMessage ?? null,
            });
          }
        },
        segmentMod,
        zipWriter,
        monitor,
      );
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) return;
      if (!built.entryCount) throw new Error(t("err_archive_empty"));
      videoStore.updateDownload(id, {
        percent: 97,
        statusText: t("status_archive_generating"),
        statusMessage: createLocalizedMessage("status_archive_generating"),
      });
      const { entryCount } = await zipWriter.finalize();
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) return;
      const blob = await sink.closeAndGetBlob();
      checkAbort(controller.signal);
      if (!ownsTask(id, controller)) return;
      const blobUrl = URL.createObjectURL(blob);
      triggerBrowserDownload(blobUrl, filename);
      completed = true;
      (
        setTimeout(() => URL.revokeObjectURL(blobUrl), 45_000) as {
          unref?: () => void;
        }
      )?.unref?.();
      sink.scheduleCleanupAfterDownload(45_000);
      monitor.finish();
      videoStore.updateDownload(id, {
        status: "completed",
        statusText: t("status_completed_short"),
        statusMessage: createLocalizedMessage("status_completed_short"),
        percent: 100,
        abortController: null,
      });
      archiveRetries.delete(id);
      showToast(t("toast_archive_done", { count: entryCount }));
    } catch (error) {
      if (sink && !completed) {
        await sink.cleanup().catch(() => {});
      }
      if (
        videoStore.downloads.find((task) => task.id === id)?.abortController !==
        controller
      )
        return;
      monitor.finish();
      if (
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        videoStore.updateDownload(id, {
          status: "cancelled",
          statusText: t("status_cancelled"),
          statusMessage: createLocalizedMessage("status_cancelled"),
          abortController: null,
        });
        return;
      }
      const rawMessage =
        error instanceof Error && error.message ? error.message : "";
      const localizedReason = rawMessage
        ? localizeDownloadError(rawMessage, undefined, getLocale())
        : t("status_archive_failed");
      videoStore.updateDownload(id, {
        status: "failed",
        statusText: t("status_archive_failed"),
        statusMessage: createLocalizedMessage("status_archive_failed"),
        error: localizedReason,
        errorMessage: rawMessage
          ? null
          : createLocalizedMessage("status_archive_failed"),
        abortController: null,
      });
      showToast(t("toast_archive_failed", { reason: localizedReason }), "error");
    } finally {
      if (sink && !completed) {
        await sink.cleanup().catch(() => {});
      }
      release?.();
      monitor.finish();
    }
  }

  async function archiveItems(
    snapshots: ItemSnapshot[],
    filename: string,
    retryId?: number,
    externalWorkItems?: MediaItem[],
  ): Promise<void> {
    if (!snapshots.length) return;
    if (snapshots.some((s) => isTbvideoVideoItem(s.item))) return;
    let knownEstimatedBytes = 0;
    if (retryId === undefined) {
      const precheck = evaluateWebZipBatchCapability({
        entries: snapshots.map((s) => ({
          item: s.item,
          choice: s.choice ?? null,
          target: snapshotTarget(s, s.item),
        })),
        allWorkItems: externalWorkItems ?? (videoStore.resultData?.items || []),
        selectionFor: externalWorkItems ? null : (selectionFor || null),
        apiContext,
        maxArchiveBytes: MAX_ARCHIVE_BYTES,
      });
      knownEstimatedBytes = precheck.knownBytes;
      if (!precheck.eligible && precheck.reason !== "size_limit_exceeded") {
        const msg = formatWebZipBlockedMessage(
          precheck.reason,
          getLocale(),
          "toast",
        );
        if (msg) showToast(msg, "warning", 5000);
        return;
      }
    }
    const taskSnapshots = [...snapshots];
    await runArchive(
      filename,
      async (signal, progress, setStatus, segmentMod, zipWriter, monitor) => {
        segmentMod.assertArchiveKnownSizeLimit(
          taskSnapshots.map((s) => snapshotTarget(s, s.item)),
          apiContext,
          MAX_ARCHIVE_BYTES,
        );

        let archiveBytes = 0;
        let writtenEntryCount = 0;
        let completedItems = 0;
        const totalItems = taskSnapshots.length;

        const baseFor = (index: number) =>
          `${String(index + 1).padStart(3, "0")}_${filenameFor(taskSnapshots[index], "bin").replace(/\.bin$/, "")}`;

        const resolveAndValidateItem = async (index: number) => {
          const snapshot = taskSnapshots[index];
          const preTarget = snapshotTarget(snapshot, snapshot.item);
          if (preTarget.kind === "needs_resolve") {
            const msg = createLocalizedMessage("status_archive_resolving_item", {
              index: index + 1,
              total: totalItems,
            });
            setStatus(t(msg.key, msg.params), "preparing", msg);
          }
          const { item, target } = await resolvedTarget(
            snapshot,
            signal,
            false,
            (sec) => {
              const msg = createLocalizedMessage("status_rate_limit_wait_item", {
                sec,
                index: index + 1,
                total: totalItems,
              });
              setStatus(t(msg.key, msg.params), "preparing", msg);
            },
          );
          taskSnapshots[index] = preparedSnapshot(snapshot, item, target);
          const targetCheck = evaluateSingleTargetForWebZip(
            item,
            target,
            apiContext,
          );
          if (!targetCheck.ok) {
            if (targetCheck.reason === "cors_or_referer_blocked") {
              throw new Error(t("err_archive_cors"));
            }
            throw new Error(t("err_archive_unsupported"));
          }
          return {
            item,
            target,
            knownBytes: targetCheck.knownBytes,
          };
        };

        // Process contiguous runs of already-ready items via a bounded 6-way
        // streaming producer-consumer pipeline (<= 16 MiB window) while treating
        // deferred `needs_resolve` items as ordered barriers so resolve status
        // and fail-fast semantics remain 100% deterministic.
        let cursor = 0;
        while (cursor < totalItems) {
          checkAbort(signal);
          const pre = snapshotTarget(
            taskSnapshots[cursor],
            taskSnapshots[cursor].item,
          );
          if (pre.kind === "needs_resolve") {
            const prepared = await resolveAndValidateItem(cursor);
            if (archiveBytes + prepared.knownBytes > MAX_ARCHIVE_BYTES) {
              throw new Error(t("err_archive_limit"));
            }
            const fetchMsg = createLocalizedMessage(
              "status_archive_fetching_item",
              { done: completedItems, total: totalItems, index: cursor + 1 },
            );
            setStatus(t(fetchMsg.key, fetchMsg.params), "downloading", fetchMsg);
            const base = baseFor(cursor);
            if (
              prepared.target.kind === "file" &&
              zipWriter.supportsRollback &&
              prepared.knownBytes >=
                segmentMod.WEB_ZIP_DIRECT_STREAM_THRESHOLD_BYTES
            ) {
              const streamed = await segmentMod.streamArchiveFileToZipWriter({
                target: prepared.target,
                base,
                apiContext,
                signal,
                maxArchiveBytes: MAX_ARCHIVE_BYTES,
                currentBytes: archiveBytes,
                zipWriter,
                onBytesWritten: (n) => monitor.receive(n),
              });
              archiveBytes = streamed.totalBytes;
              writtenEntryCount += streamed.entryCount;
            } else {
              const collected = await segmentMod.collectArchiveTargetEntries({
                itemId: taskSnapshots[cursor].item.id,
                target: prepared.target,
                base,
                apiContext,
                signal,
                maxArchiveBytes: MAX_ARCHIVE_BYTES,
                currentBytes: archiveBytes,
                segmentConcurrency: segmentMod.ZIP_LOW_BATCH_SEGMENT_CONCURRENCY,
              });
              for (const entry of collected.entries) {
                const n = await writeArchiveEntryToZip(
                  zipWriter,
                  entry,
                  signal,
                  (delta) => monitor.receive(delta),
                );
                archiveBytes += n;
                if (archiveBytes > MAX_ARCHIVE_BYTES) {
                  throw new Error(segmentMod.ARCHIVE_LIMIT_ERROR);
                }
                writtenEntryCount += 1;
              }
            }
            completedItems += 1;
            progress(completedItems, totalItems);
            cursor += 1;
            continue;
          }

          // Collect contiguous run of non-deferred items [runStart, runEnd)
          const runStart = cursor;
          let runEnd = cursor;
          while (
            runEnd < totalItems &&
            snapshotTarget(taskSnapshots[runEnd], taskSnapshots[runEnd].item)
              .kind !== "needs_resolve"
          ) {
            runEnd += 1;
          }

          // Prepare & validate each ready item in the contiguous run up front
          const runPrepared: Array<{
            index: number;
            item: MediaItem;
            target: Extract<DownloadTarget, { variant: unknown }>;
            knownBytes: number;
            directStream: boolean;
          }> = [];
          let runKnownSum = archiveBytes;
          for (let idx = runStart; idx < runEnd; idx++) {
            const prepared = await resolveAndValidateItem(idx);
            runKnownSum += prepared.knownBytes;
            if (runKnownSum > MAX_ARCHIVE_BYTES) {
              throw new Error(t("err_archive_limit"));
            }
            const directStream =
              prepared.target.kind === "file" &&
              zipWriter.supportsRollback &&
              prepared.knownBytes >=
                segmentMod.WEB_ZIP_DIRECT_STREAM_THRESHOLD_BYTES;
            runPrepared.push({
              index: idx,
              item: prepared.item,
              target: prepared.target,
              knownBytes: prepared.knownBytes,
              directStream,
            });
          }

          // Bounded producer-consumer streaming for [0 .. runPrepared.length - 1]
          const batchAbort = new AbortController();
          const onOuterAbort = () => batchAbort.abort(signal.reason);
          signal.addEventListener("abort", onOuterAbort, { once: true });

          const readySlots = new Map<
            number,
            { entries: ArchiveEntry[]; bytes: number }
          >();
          let nextProduce = 0;
          let nextConsume = 0;
          let inFlightCount = 0;
          let bufferedWindowBytes = 0;
          let liveInFlightBytes = 0;
          let producerError: unknown = null;
          const activeProducers = new Set<Promise<void>>();
          const windowWaiters = new Set<() => void>();
          let wakeResolve: (() => void) | null = null;
          const notify = () => {
            if (wakeResolve) {
              const fn = wakeResolve;
              wakeResolve = null;
              fn();
            }
            if (windowWaiters.size > 0) {
              const snapshot = [...windowWaiters];
              windowWaiters.clear();
              for (const fn of snapshot) fn();
            }
          };
          const waitForWindowOrAbort = () =>
            new Promise<void>((resolve) => {
              const done = () => {
                windowWaiters.delete(done);
                batchAbort.signal.removeEventListener("abort", done);
                resolve();
              };
              windowWaiters.add(done);
              batchAbort.signal.addEventListener("abort", done, { once: true });
            });
          const waitForEvent = () =>
            new Promise<void>((resolve) => {
              wakeResolve = resolve;
            });

          const startEligibleProducers = () => {
            while (
              !producerError &&
              !batchAbort.signal.aborted &&
              nextProduce < runPrepared.length &&
              inFlightCount < WEB_ZIP_CONCURRENCY
            ) {
              const slotItem = runPrepared[nextProduce];
              // Direct-stream large files (> 8 MiB) are consumed directly at consumer head.
              if (slotItem.directStream) {
                break;
              }
              // Always allow the consumer head item to start so no single item can deadlock the window.
              const isHead = nextProduce === nextConsume;
              if (
                !isHead &&
                bufferedWindowBytes + liveInFlightBytes >=
                  WEB_ZIP_MAX_WINDOW_BYTES
              ) {
                break;
              }
              const pos = nextProduce++;
              inFlightCount += 1;
              const p = (async () => {
                let itemLiveDelta = 0;
                try {
                  const base = baseFor(slotItem.index);
                  const collected = await segmentMod.collectArchiveTargetEntries({
                    itemId: slotItem.item.id,
                    target: slotItem.target,
                    base,
                    apiContext,
                    signal: batchAbort.signal,
                    maxArchiveBytes: MAX_ARCHIVE_BYTES,
                    currentBytes: archiveBytes + bufferedWindowBytes,
                    segmentConcurrency:
                      runPrepared.length <= 2
                        ? segmentMod.ZIP_LOW_BATCH_SEGMENT_CONCURRENCY
                        : 1,
                    onDeltaBytes: async (delta) => {
                      if (delta < 0) {
                        const release = Math.min(itemLiveDelta, -delta);
                        itemLiveDelta -= release;
                        liveInFlightBytes = Math.max(
                          0,
                          liveInFlightBytes - release,
                        );
                        notify();
                        return;
                      }
                      itemLiveDelta += delta;
                      liveInFlightBytes += delta;
                      if (
                        delta > 0 &&
                        archiveBytes + bufferedWindowBytes + liveInFlightBytes >
                          MAX_ARCHIVE_BYTES
                      ) {
                        const capErr = new Error(segmentMod.ARCHIVE_LIMIT_ERROR);
                        if (!producerError) {
                          producerError = capErr;
                          batchAbort.abort(capErr);
                        }
                        notify();
                        throw capErr;
                      }
                      // True ReadableStream backpressure: non-head producers pause once live+buffered
                      // window reaches 16 MiB so unknown-size streams (both `file` and `hls`/`segments`)
                      // cannot amplify browser RAM.
                      while (
                        delta > 0 &&
                        pos !== nextConsume &&
                        !batchAbort.signal.aborted &&
                        !producerError &&
                        bufferedWindowBytes + liveInFlightBytes >=
                          WEB_ZIP_MAX_WINDOW_BYTES
                      ) {
                        await waitForWindowOrAbort();
                      }
                      if (batchAbort.signal.aborted) {
                        throw batchAbort.signal.reason ?? new DOMException("Aborted", "AbortError");
                      }
                    },
                  });
                  let slotBytes = 0;
                  for (const e of collected.entries) {
                    slotBytes +=
                      e.data instanceof Blob
                        ? e.data.size
                        : e.data.byteLength;
                  }
                  if (!batchAbort.signal.aborted && !producerError) {
                    liveInFlightBytes = Math.max(
                      0,
                      liveInFlightBytes - itemLiveDelta,
                    );
                    itemLiveDelta = 0;
                    bufferedWindowBytes += slotBytes;
                    readySlots.set(pos, {
                      entries: collected.entries,
                      bytes: slotBytes,
                    });
                  }
                } catch (err) {
                  if (!producerError) {
                    producerError = err;
                    batchAbort.abort(err);
                  }
                } finally {
                  if (itemLiveDelta > 0) {
                    liveInFlightBytes = Math.max(
                      0,
                      liveInFlightBytes - itemLiveDelta,
                    );
                  }
                  inFlightCount -= 1;
                  notify();
                }
              })();
              activeProducers.add(p);
              void p.finally(() => activeProducers.delete(p));
            }
          };

          try {
            const firstMsg = createLocalizedMessage(
              "status_archive_fetching_item",
              { done: completedItems, total: totalItems, index: runStart + 1 },
            );
            setStatus(t(firstMsg.key, firstMsg.params), "downloading", firstMsg);

            while (nextConsume < runPrepared.length) {
              checkAbort(signal);
              if (producerError) throw producerError;

              const currentSpec = runPrepared[nextConsume];
              if (currentSpec.directStream && nextProduce === nextConsume) {
                // Direct-stream > 8 MiB file straight to OPFS without buffering in RAM
                nextProduce += 1;
                const fetchMsg = createLocalizedMessage(
                  "status_archive_fetching_item",
                  {
                    done: completedItems,
                    total: totalItems,
                    index: currentSpec.index + 1,
                  },
                );
                setStatus(
                  t(fetchMsg.key, fetchMsg.params),
                  "downloading",
                  fetchMsg,
                );
                const streamed = await segmentMod.streamArchiveFileToZipWriter({
                  target: currentSpec.target as Extract<
                    DownloadTarget,
                    { kind: "file"; variant: unknown }
                  >,
                  base: baseFor(currentSpec.index),
                  apiContext,
                  signal: batchAbort.signal,
                  maxArchiveBytes: MAX_ARCHIVE_BYTES,
                  currentBytes: archiveBytes,
                  zipWriter,
                  onBytesWritten: (n) => monitor.receive(n),
                });
                archiveBytes = streamed.totalBytes;
                writtenEntryCount += streamed.entryCount;
                completedItems += 1;
                nextConsume += 1;
                progress(completedItems, totalItems);
                startEligibleProducers();
                continue;
              }

              startEligibleProducers();

              const ready = readySlots.get(nextConsume);
              if (!ready) {
                if (producerError) throw producerError;
                await waitForEvent();
                continue;
              }
              readySlots.delete(nextConsume);

              try {
                if (archiveBytes + ready.bytes > MAX_ARCHIVE_BYTES) {
                  throw new Error(segmentMod.ARCHIVE_LIMIT_ERROR);
                }
                for (let ei = 0; ei < ready.entries.length; ei++) {
                  const entry = ready.entries[ei];
                  const written = await writeArchiveEntryToZip(
                    zipWriter,
                    entry,
                    signal,
                    (delta) => monitor.receive(delta),
                  );
                  // Drop reference immediately so GC can reclaim Blob/buffer during streaming.
                  (ready.entries as Array<ArchiveEntry | null>)[ei] = null;
                  archiveBytes += written;
                  if (archiveBytes > MAX_ARCHIVE_BYTES) {
                    throw new Error(segmentMod.ARCHIVE_LIMIT_ERROR);
                  }
                  writtenEntryCount += 1;
                }
              } finally {
                bufferedWindowBytes = Math.max(
                  0,
                  bufferedWindowBytes - ready.bytes,
                );
                notify();
              }

              completedItems += 1;
              nextConsume += 1;
              notify();
              progress(completedItems, totalItems);
              startEligibleProducers();
            }
          } catch (err) {
            batchAbort.abort(err);
            readySlots.clear();
            await Promise.allSettled([...activeProducers]);
            throw err;
          } finally {
            signal.removeEventListener("abort", onOuterAbort);
            if (activeProducers.size > 0) {
              batchAbort.abort();
              await Promise.allSettled([...activeProducers]);
            }
          }

          cursor = runEnd;
        }

        return { entryCount: writtenEntryCount, totalBytes: archiveBytes };
      },
      retryId,
      knownEstimatedBytes,
    );
  }

  async function downloadSegments(
    segments: (HlsSegment | string)[],
    filename: string,
    downloadId: number,
    abortController = new AbortController(),
    startedAt = Date.now(),
  ): Promise<void> {
    videoStore.updateDownload(downloadId, {
      abortController,
      progressKind: "segments",
      nativeAvailable: false,
      error: null,
      errorMessage: null,
      speed: 0,
      averageSpeed: 0,
      elapsed: 0,
    });
    const monitor = monitorTransfer(
      downloadId,
      abortController,
      startedAt,
      true,
    );
    let release: (() => void) | undefined;
    try {
      videoStore.updateDownload(downloadId, {
        status: "queued",
        statusText: t("status_archive_waiting"),
        statusMessage: createLocalizedMessage("status_archive_waiting"),
      });
      release = await acquireBufferedSlot(abortController.signal);
      checkAbort(abortController.signal);
      videoStore.updateDownload(downloadId, {
        status: "downloading",
        statusText: t("status_segments_downloading"),
        statusMessage: createLocalizedMessage("status_segments_downloading"),
        percent: 0,
        loaded: 0,
        total: 0,
      });
      const { mergeAndDownload } = await import("../../utils/segmentDownload");
      checkAbort(abortController.signal);
      const ok = await mergeAndDownload(segments, {
        signal: abortController.signal,
        filename,
        onDeltaBytes: (delta) => {
          if (delta > 0) monitor.receive(delta);
        },
        onRetry: (info) => {
          if (!ownsTask(downloadId, abortController)) return;
          const key =
            info.kind === "route_switch"
              ? "status_segments_switching_route"
              : "status_segments_retrying";
          const msg = createLocalizedMessage(key, {
            segment: info.segment,
            total: info.segmentCount,
            percent: info.percent,
          });
          videoStore.updateDownload(downloadId, {
            statusText: t(msg.key, msg.params),
            statusMessage: msg,
          });
        },
        onProgress: (p) => {
          const msg = createLocalizedMessage("status_segments_progress", {
            segment: p.segment,
            total: p.segmentCount,
            percent: p.percent,
          });
          videoStore.updateDownload(downloadId, {
            loaded: p.loaded,
            total: p.total,
            percent: p.percent,
            statusText: t(msg.key, msg.params),
            statusMessage: msg,
          });
        },
      });
      if (!ok) throw new Error(t("err_segments_empty"));
      if (!ownsTask(downloadId, abortController)) return;
      monitor.finish();
      videoStore.updateDownload(downloadId, {
        status: "completed",
        statusText: t("status_completed_short"),
        statusMessage: createLocalizedMessage("status_completed_short"),
        percent: 100,
        loaded: 0,
        total: 0,
        abortController: null,
      });
    } catch (error) {
      if (!ownsTask(downloadId, abortController)) return;
      monitor.finish();
      if (
        abortController.signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        videoStore.updateDownload(downloadId, {
          status: "cancelled",
          statusText: t("status_cancelled"),
          statusMessage: createLocalizedMessage("status_cancelled"),
          abortController: null,
        });
        return;
      }
      const rawMessage =
        error instanceof Error && error.message ? error.message : "";
      const localizedReason = rawMessage
        ? localizeDownloadError(rawMessage, undefined, getLocale())
        : t("status_failed");
      videoStore.updateDownload(downloadId, {
        status: "failed",
        statusText: t("status_failed"),
        statusMessage: createLocalizedMessage("status_failed"),
        error: localizedReason,
        errorMessage: rawMessage
          ? null
          : createLocalizedMessage("status_failed"),
        abortController: null,
      });
      showToast(t("toast_segments_failed", { reason: localizedReason }), "error");
    } finally {
      release?.();
      monitor.finish();
    }
  }

  return {
    runArchive,
    archiveItems,
    downloadSegments,
  };
}

export function buildZipBatchKey(
  snapshots: ReadonlyArray<ItemSnapshot>,
  batchIntent = "default",
): string {
  const itemsKey = snapshots
    .map((s) =>
      [
        s.item.id,
        s.choice?.variant_id || "",
        s.choice?.source_id || "",
        s.resource?.role || "",
        s.resource?.id || "",
        s.resource?.source_id || "",
        s.isAttachment ? `att:${s.attachmentId || ""}` : "",
        s.isExternal ? "ext" : "",
        s.version ?? 0,
      ].join(":"),
    )
    .join("|");
  return `${batchIntent}::${itemsKey}`;
}

export function createPublicDownloadActions(deps: {
  videoStore: ReturnType<typeof useVideoStore>;
  showToast: (message: string, type?: ToastType, duration?: number) => unknown;
  getLocale?: () => string;
  selection: VideoSelection;
  apiContext: { apiOrigin: string };
  snapshotItem: (item: MediaItem, choice?: MediaSelection | null) => ItemSnapshot;
  snapshotFromMedia?: (
    media: UnifiedMedia,
    item: MediaItem,
    choice?: MediaSelection | null,
    version?: number,
  ) => ItemSnapshot;
  snapshotTarget?: (snapshot: ItemSnapshot, item: MediaItem) => DownloadTarget;
  isExtensionConnected?: () => Promise<boolean>;
  onRequireExtension?: () => void;
  consumeLastEnqueueRejectReason?: (
    snapshot?: ItemSnapshot,
  ) => "in_flight" | "extension_unavailable" | null;
  enqueueItem: (
    snapshot: ItemSnapshot,
    retryId?: number,
    refresh?: boolean,
    options?: {
      separateOnly?: boolean;
      preferExtensionDirect?: boolean;
      extensionOnly?: boolean;
    },
  ) => Promise<boolean>;
  archiveItems: (
    snapshots: ItemSnapshot[],
    filename: string,
    retryId?: number,
    externalWorkItems?: MediaItem[],
  ) => Promise<void>;
}) {
  const {
    videoStore,
    showToast,
    selection,
    apiContext,
    snapshotItem,
    snapshotFromMedia,
    snapshotTarget,
    isExtensionConnected,
    onRequireExtension,
    consumeLastEnqueueRejectReason,
    enqueueItem,
    archiveItems,
  } = deps;

  const getLocale = () => deps.getLocale?.() ?? "zh-CN";
  const t = (
    key: DownloadMessageKey,
    params?: Record<string, string | number>,
  ) => formatDownloadText(key, getLocale(), params);

  const activeZipPreflights = new Set<string>();

  function zipBatchDecision(
    snapshots: ItemSnapshot[],
    externalWorkItems?: MediaItem[],
  ): WebZipCapabilityDecision {
    return evaluateWebZipBatchCapability({
      entries: snapshots.map((s) => ({
        item: s.item,
        choice: s.choice ?? null,
        target:
          typeof snapshotTarget === "function"
            ? snapshotTarget(s, s.item)
            : undefined,
      })),
      allWorkItems: externalWorkItems ?? (videoStore.resultData?.items || []),
      selectionFor: externalWorkItems
        ? null
        : (id) => selection?.selectionFor?.(id) || null,
      apiContext,
      maxArchiveBytes: MAX_ARCHIVE_BYTES,
    });
  }

  function zipBatchKey(
    snapshots: ItemSnapshot[],
    batchIntent?: string,
  ): string {
    return buildZipBatchKey(snapshots, batchIntent);
  }

  async function handleWebZipBlockedBatch(
    snapshots: ItemSnapshot[],
    decision: WebZipCapabilityDecision,
    handoffOptions?: {
      extensionOnlyHandoff?: boolean;
      preferExtensionDirect?: boolean;
      resolvedExtensionConnected?: boolean;
      extraSkippedUnavailableCount?: number;
      extraSkippedDeferredCount?: number;
      onHandoffSummary?: (summary: HandoffBatchSummary) => void;
    },
  ): Promise<boolean> {
    if (!decision.canOfferExtensionFallback) {
      const msg = formatWebZipBlockedMessage(
        decision.reason,
        getLocale(),
        "toast",
      );
      if (msg) showToast(msg, "warning", 5000);
      handoffOptions?.onHandoffSummary?.({
        queuedCount: 0,
        skippedLivePhotoCount: 0,
        skippedUnsupportedCount: snapshots.length,
        notifiedByArchive: Boolean(msg),
      });
      return false;
    }
    const extConnected =
      typeof handoffOptions?.resolvedExtensionConnected === "boolean"
        ? handoffOptions.resolvedExtensionConnected
        : isExtensionConnected
          ? await isExtensionConnected()
          : Boolean(handoffOptions?.preferExtensionDirect);
    if (extConnected) {
      if (handoffOptions?.extensionOnlyHandoff) {
        let acceptedCount = 0;
        let skippedLivePhotoCount = 0;
        let skippedUnsupportedCount = 0;
        let skippedInFlightCount = 0;
        let skippedExtensionRequiredCount = 0;
        for (const snapshot of snapshots) {
          if (snapshot.item.type === "live_photo") {
            skippedLivePhotoCount += 1;
            continue;
          }
          const ok = await enqueueItem(snapshot, undefined, false, {
            preferExtensionDirect: true,
            extensionOnly: true,
          });
          if (ok) acceptedCount += 1;
          else {
            const reason = consumeLastEnqueueRejectReason?.(snapshot);
            if (reason === "in_flight") skippedInFlightCount += 1;
            else if (reason === "extension_unavailable")
              skippedExtensionRequiredCount += 1;
            else skippedUnsupportedCount += 1;
          }
        }
        const extraUnavailable = handoffOptions.extraSkippedUnavailableCount ?? 0;
        const extraDeferred = handoffOptions.extraSkippedDeferredCount ?? 0;
        handoffOptions.onHandoffSummary?.({
          queuedCount: acceptedCount,
          skippedLivePhotoCount,
          skippedUnsupportedCount,
          skippedInFlightCount,
          skippedExtensionRequiredCount,
          notifiedByArchive: true,
        });
        const en = getLocale() === "en";
        const skipNotes: string[] = [];
        if (skippedLivePhotoCount > 0) {
          skipNotes.push(
            en
              ? `${skippedLivePhotoCount} Live Photo item(s)`
              : `${skippedLivePhotoCount} 项实况照片`,
          );
        }
        if (extraUnavailable > 0) {
          skipNotes.push(
            en
              ? `${extraUnavailable} unavailable item(s)`
              : `${extraUnavailable} 项不可用资源`,
          );
        }
        if (extraDeferred > 0) {
          skipNotes.push(
            en
              ? `${extraDeferred} deferred part(s) (open Full Details)`
              : `${extraDeferred} 项待解析分 P（请打开完整详情）`,
          );
        }
        if (skippedExtensionRequiredCount > 0) {
          skipNotes.push(
            en
              ? `${skippedExtensionRequiredCount} item(s) require connected/updated extension`
              : `${skippedExtensionRequiredCount} 项需连接或升级扩展`,
          );
        }
        if (skippedUnsupportedCount > 0) {
          skipNotes.push(
            en
              ? `${skippedUnsupportedCount} non-whitelisted/unsupported item(s)`
              : `${skippedUnsupportedCount} 项非白名单或不支持条目`,
          );
        }
        const totalSkipped =
          skippedLivePhotoCount +
          extraUnavailable +
          extraDeferred +
          skippedExtensionRequiredCount +
          skippedUnsupportedCount;
        if (acceptedCount > 0) {
          const baseMsg = formatWebZipBlockedMessage(
            decision.reason,
            getLocale(),
            "ext_handoff",
          );
          const msg =
            skipNotes.length > 0
              ? en
                ? `${baseMsg} (${acceptedCount} queued; ${totalSkipped} skipped: ${skipNotes.join("; ")})`
                : `${baseMsg}（已派发 ${acceptedCount} 项，跳过 ${totalSkipped} 项：${skipNotes.join("、")}）`
              : baseMsg;
          showToast(msg, "info", skipNotes.length > 0 ? 5500 : 4000);
          return true;
        }
        if (
          skippedInFlightCount > 0 &&
          skippedExtensionRequiredCount === 0 &&
          skippedUnsupportedCount === 0 &&
          skippedLivePhotoCount === 0
        ) {
          showToast(
            en
              ? "All eligible items in this album are already downloading in the queue."
              : "该图集可下载条目均已在下载队列中，无需重复提交。",
            "info",
            4000,
          );
          return false;
        }
        const emptyExtMsg =
          skippedExtensionRequiredCount > 0
            ? en
              ? "The DokiTool Chrome extension disconnected or needs an update to handle these items."
              : "DokiTool Chrome 扩展已断开或需要升级后才能处理当前条目。"
            : decision.reason === "size_limit_exceeded"
              ? en
                ? "Album exceeds the 500 MB Web ZIP limit and contains only Live Photos or non-whitelisted sources unavailable for extension batch handoff. Open Full Details to save in smaller batches or individually."
                : "所选图集超过 500 MB 网页 ZIP 上限，且条目均为实况照片或非扩展白名单源，无法通过扩展批量直下；请打开完整详情分批勾选或逐项保存"
              : en
                ? "Web ZIP is unavailable and no items in this album are eligible for extension direct handoff (non-whitelisted or Live Photos). Open Full Details or copy direct links instead."
                : "受浏览器 CORS 或防盗链限制无法打包 ZIP，且当前图集没有符合扩展白名单直下的条目（非白名单或实况照片），请打开完整详情或复制直链保存";
        showToast(emptyExtMsg, "warning", 5000);
        return false;
      }
      showToast(
        formatWebZipBlockedMessage(decision.reason, getLocale(), "ext_handoff"),
        "info",
        4000,
      );
      let queuedCount = 0;
      let skippedUnsupportedCount = 0;
      let skippedInFlightCount = 0;
      let skippedExtensionRequiredCount = 0;
      for (const snapshot of snapshots) {
        const ok = await enqueueItem(snapshot);
        if (ok) queuedCount += 1;
        else {
          const reason = consumeLastEnqueueRejectReason?.(snapshot);
          if (reason === "in_flight") skippedInFlightCount += 1;
          else if (reason === "extension_unavailable")
            skippedExtensionRequiredCount += 1;
          else skippedUnsupportedCount += 1;
        }
      }
      handoffOptions?.onHandoffSummary?.({
        queuedCount,
        skippedLivePhotoCount: 0,
        skippedUnsupportedCount,
        skippedInFlightCount,
        skippedExtensionRequiredCount,
        notifiedByArchive: true,
      });
      return queuedCount > 0;
    }
    showToast(
      formatWebZipBlockedMessage(decision.reason, getLocale(), "toast"),
      "warning",
      5000,
    );
    handoffOptions?.onHandoffSummary?.({
      queuedCount: 0,
      skippedLivePhotoCount: 0,
      skippedUnsupportedCount: 0,
      skippedExtensionRequiredCount: snapshots.length,
      notifiedByArchive: true,
    });
    onRequireExtension?.();
    return false;
  }

  async function runZipOrGuard(
    snapshots: ItemSnapshot[],
    zipName: string,
    externalWorkItems?: MediaItem[],
    handoffOptions?: {
      extensionOnlyHandoff?: boolean;
      preferExtensionDirect?: boolean;
      batchIntent?: string;
      extraSkippedUnavailableCount?: number;
      extraSkippedDeferredCount?: number;
      onHandoffSummary?: (summary: HandoffBatchSummary) => void;
      onZipArchiveAccepted?: () => void;
      onDeduped?: () => void;
    },
  ): Promise<boolean> {
    const key = zipBatchKey(snapshots, handoffOptions?.batchIntent);
    if (activeZipPreflights.has(key)) {
      handoffOptions?.onDeduped?.();
      return false;
    }
    activeZipPreflights.add(key);
    try {
      const decision = zipBatchDecision(snapshots, externalWorkItems);
      if (!decision.eligible) {
        let resolvedExtensionConnected: boolean | undefined;
        if (decision.reason === "size_limit_exceeded") {
          resolvedExtensionConnected = isExtensionConnected
            ? await isExtensionConnected()
            : Boolean(handoffOptions?.preferExtensionDirect);
          if (!resolvedExtensionConnected) {
            await archiveItems(snapshots, zipName, undefined, externalWorkItems);
            handoffOptions?.onZipArchiveAccepted?.();
            return true;
          }
        }
        return await handleWebZipBlockedBatch(snapshots, decision, {
          ...handoffOptions,
          ...(resolvedExtensionConnected !== undefined
            ? { resolvedExtensionConnected }
            : {}),
        });
      }
      await archiveItems(snapshots, zipName, undefined, externalWorkItems);
      handoffOptions?.onZipArchiveAccepted?.();
      return true;
    } finally {
      activeZipPreflights.delete(key);
    }
  }

  async function downloadVideosAsZip(items: MediaItem[], zipName?: string) {
    if (!items.length) {
      showToast(t("toast_no_downloadable_items"), "warning");
      return;
    }
    const snapshots = items.map((item) => snapshotItem(item));
    await runZipOrGuard(
      snapshots,
      zipName || archiveFilenameFor(videoStore.resultData, snapshots),
      undefined,
      { batchIntent: "videos:zip" },
    );
  }
  async function downloadSelected() {
    const snapshots = selection
      .getBatchVideos()
      .map((item) => snapshotItem(item));
    for (const snapshot of snapshots) await enqueueItem(snapshot);
  }
  async function downloadAllVideos() {
    const snapshots = selection.list.value.map((item) => snapshotItem(item));
    for (const snapshot of snapshots) await enqueueItem(snapshot);
  }
  async function downloadMainVideo() {
    if (selection.currentVideo.value)
      await enqueueItem(snapshotItem(selection.currentVideo.value));
  }
  function downloadVideoByIndex(index: number) {
    const item = selection.visibleList.value[index];
    if (item) void enqueueItem(snapshotItem(item));
  }
  function downloadBackupVideo(choice: MediaSelection) {
    const item = selection.currentVideo.value;
    if (item) void enqueueItem(snapshotItem(item, choice));
  }
  async function downloadYouTubeSeparate(choice?: MediaSelection) {
    const item = selection.currentVideo.value;
    if (item) {
      await enqueueItem(snapshotItem(item, choice), undefined, false, {
        separateOnly: true,
      });
    }
  }
  function downloadImage(item: MediaItem) {
    void enqueueItem(snapshotItem(item));
  }
  async function enqueueResource(
    resource: Resource,
    title?: string,
    attachmentId?: string,
  ) {
    const item: MediaItem = {
      id: resource.id,
      type: resource.role === "image" ? "image" : "audio",
      title,
      variants: [
        {
          id: "resource",
          metadata: resource.metadata,
          delivery: resource.delivery,
        },
      ],
      default: null,
      default_unavailable_reason: "processing_required",
    };
    await enqueueItem(
      freeze({
        ...snapshotItem(item, { variant_id: "resource" }),
        isAttachment: true,
        ...(attachmentId ? { attachmentId } : {}),
      }),
    );
  }
  function downloadMusic(attachment: Attachment) {
    void enqueueResource(
      freeze(attachment.resource),
      attachment.title,
      attachment.id,
    );
  }
  function buildPairResourceSnapshot(
    item: MediaItem,
    role: "image" | "motion",
  ): ItemSnapshot | null {
    if (!readyItem(item)) return null;
    const choice =
      selection.selectionFor(item.id) ||
      (item.default?.variant_id
        ? { variant_id: item.default.variant_id }
        : defaultPairChoiceFor(item));
    const variant = choice
      ? item.variants.find((candidate) => candidate.id === choice.variant_id)
      : item.variants.length === 1
        ? item.variants[0]
        : undefined;
    if (!readyVariant(variant) || variant.delivery.kind !== "pair") {
      return null;
    }
    const resource = variant.delivery.resources.find(
      (candidate) => candidate.role === role,
    );
    if (!resource) return null;
    const source =
      resourceSource(resource, apiContext) ||
      ("sources" in resource.delivery
        ? resource.delivery.sources[0]
        : undefined);
    return freeze({
      ...snapshotItem(item, { variant_id: variant.id }),
      resource: {
        id: resource.id,
        role: resource.role,
        ...(source?.id ? { source_id: source.id } : {}),
      },
    });
  }

  function pairResource(item: MediaItem, role: "image" | "motion"): Promise<boolean> {
    if (!readyItem(item)) return Promise.resolve(false);
    const choice = selection.selectionFor(item.id);
    const snapshot = buildPairResourceSnapshot(item, role);
    if (!snapshot) {
      showToast(
        choice
          ? t("toast_live_version_unavailable")
          : t("toast_live_select_first"),
        "warning",
      );
      return Promise.resolve(false);
    }
    return enqueueItem(snapshot);
  }
  const downloadLiveVideo = (item: MediaItem) => pairResource(item, "motion");
  const downloadLiveCover = (item: MediaItem) => pairResource(item, "image");
  async function downloadCover(
    rawUrl?: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<boolean> {
    const currentVideo = selection.currentVideo.value;
    const coverSource = currentVideo?.cover || videoStore.resultData?.cover;
    const resolvedUrl = rawUrl?.trim()
      ? rawUrl.trim()
      : coverSource
        ? sourceUrl(coverSource, apiContext)
        : "";
    const title =
      videoStore.resultData?.title?.trim() ||
      currentVideo?.title?.trim() ||
      extractDescriptionTitleFallback(videoStore.resultData?.description);
    const outcome = await downloadWebCoverAsset(
      {
        url: resolvedUrl,
        title,
        fallback:
          videoStore.resultData?.content_id ||
          currentVideo?.id ||
          videoStore.resultData?.source_url ||
          "cover",
        index: selection.isMulti.value ? currentVideo?.index : undefined,
        total: videoStore.resultData?.items?.length,
      },
      {
        apiContext,
        getLocale,
        showToast,
        isExtensionConnected,
        onRequireExtension,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        delegateToExtension: (coverItem) => {
          const baseSnap = snapshotItem(coverItem, {
            variant_id: "cover",
            source_id: "cover-src",
          });
          return enqueueItem(
            freeze({
              ...baseSnap,
              title: coverItem.title,
              description: undefined,
              refreshUrl: undefined,
              total: 1,
            }),
            undefined,
            false,
            { preferExtensionDirect: true },
          );
        },
      },
    );
    return outcome.ok;
  }
  async function downloadAllMedia(
    mode: "all" | "images" | "live" | "covers" = "all",
  ) {
    const items =
      videoStore.resultData?.items.filter(
        (item) =>
          mode === "all" ||
          (mode === "images" && item.type === "image") ||
          (["live", "covers"].includes(mode) && item.type === "live_photo"),
      ) || [];
    if (mode === "covers") {
      const coverSnapshots = items
        .map((item) => buildPairResourceSnapshot(item, "image"))
        .filter((s): s is ItemSnapshot => s !== null);
      if (!coverSnapshots.length) {
        showToast(t("toast_no_downloadable_items"), "warning");
        return;
      }
      if (coverSnapshots.length === 1) {
        await enqueueItem(coverSnapshots[0]);
        return;
      }
      const hasRefererBlockedCover = coverSnapshots.some((snap) => {
        const snapTarget =
          typeof snapshotTarget === "function"
            ? snapshotTarget(snap, snap.item)
            : null;
        return (
          snapTarget?.kind === "file" &&
          isRefererBlockedWebImageUrl(snapTarget.url)
        );
      });
      if (hasRefererBlockedCover) {
        await handleWebZipBlockedBatch(coverSnapshots, {
          eligible: false,
          reason: "cors_or_referer_blocked",
          deferredCount: 0,
          knownBytes: 0,
          hasUnknownSize: true,
          canOfferExtensionFallback: true,
        });
        return;
      }
      await runZipOrGuard(
        coverSnapshots,
        archiveFilenameFor(videoStore.resultData, coverSnapshots),
        undefined,
        { batchIntent: "media:covers" },
      );
      return;
    }
    const snapshots = items.map((item) =>
      snapshotItem(
        item,
        selection.selectionFor(item.id) ||
          (readyItem(item) &&
          item.variants.length === 1 &&
          readyVariant(item.variants[0]) &&
          item.variants[0].delivery.kind === "pair"
            ? { variant_id: item.variants[0].id }
            : null),
      ),
    );
    if (!snapshots.length) {
      showToast(t("toast_no_downloadable_items"), "warning");
      return;
    }
    if (snapshots.length === 1 && snapshots[0].item.type !== "live_photo") {
      await enqueueItem(snapshots[0]);
      return;
    }
    await runZipOrGuard(
      snapshots,
      archiveFilenameFor(videoStore.resultData, snapshots),
      undefined,
      { batchIntent: `media:${mode}` },
    );
  }
  const downloadAllImages = () => downloadAllMedia("images");

  let batchSnapshotVersion = 1_000_000;
  const externalMediaVersions = new WeakMap<UnifiedMedia, number>();
  function versionForExternalMedia(media: UnifiedMedia): number {
    let ver = externalMediaVersions.get(media);
    if (ver === undefined) {
      ver = ++batchSnapshotVersion;
      externalMediaVersions.set(media, ver);
    }
    return ver;
  }
  function defaultPairChoiceFor(item: MediaItem): MediaSelection | null {
    if (item.default || !readyItem(item)) return null;
    const pairVariant = item.variants.find(
      (v) => readyVariant(v) && v.delivery.kind === "pair",
    );
    return pairVariant ? { variant_id: pairVariant.id } : null;
  }
  async function downloadExternalMedia(
    media: UnifiedMedia,
    options?: {
      selection?: MediaSelection | null;
      itemSelections?: Record<string, MediaSelection | null | undefined>;
      preferExtensionDirect?: boolean;
      extensionOnly?: boolean;
      onOutcome?: (outcome: ExternalMediaDownloadOutcome) => void;
    },
  ): Promise<boolean> {
    if (
      !snapshotFromMedia ||
      !media ||
      !Array.isArray(media.items) ||
      media.items.length === 0
    ) {
      return false;
    }
    const ver = versionForExternalMedia(media);
    // Strictly deliver only `state: "ready"` items here. Deferred multi-part
    // items (e.g. Bilibili P2..PN) must never trigger unbounded rate-limit-
    // bypassing `/api/parse` storms from `/batch/`; users resolve them on demand
    // inside Full Details.
    const deliverableItems = media.items.filter((it) => readyItem(it));
    const skippedDeferredCount = media.items.filter(
      (it) => it.state === "deferred",
    ).length;
    const skippedUnavailableCount = Math.max(
      0,
      media.items.length - deliverableItems.length - skippedDeferredCount,
    );

    if (deliverableItems.length === 0) {
      options?.onOutcome?.({
        totalItems: media.items.length,
        readyItems: 0,
        queuedCount: 0,
        skippedLivePhotoCount: 0,
        skippedUnavailableCount,
        skippedDeferredCount,
        skippedUnsupportedCount: 0,
        skippedInFlightCount: 0,
        skippedExtensionRequiredCount: 0,
        viaZip: false,
      });
      if (!options?.extensionOnly) {
        if (skippedDeferredCount > 0) {
          showToast(
            getLocale() === "en"
              ? `Open Full Details to load and select quality for ${skippedDeferredCount} deferred part(s).`
              : `该作品的 ${skippedDeferredCount} 个待解析分 P 请点击「完整详情」按需加载并选择清晰度下载。`,
            "info",
            5000,
          );
        } else {
          showToast(t("toast_no_downloadable_items"), "warning");
        }
      }
      return false;
    }

    const defaultDeliverable = media.default_item_id
      ? deliverableItems.find((it) => it.id === media.default_item_id)
      : undefined;
    const primaryItem = defaultDeliverable ?? deliverableItems[0];

    const selectionForItem = (item: MediaItem): MediaSelection | null =>
      options?.itemSelections?.[item.id] ??
      (item.id === primaryItem.id ? options?.selection : null) ??
      defaultPairChoiceFor(item);

    const enqueueOpts =
      options?.preferExtensionDirect || options?.extensionOnly
        ? {
            preferExtensionDirect: true,
            ...(options?.extensionOnly ? { extensionOnly: true } : {}),
          }
        : undefined;

    if (options?.extensionOnly) {
      let queuedCount = 0;
      let skippedLivePhotoCount = 0;
      let skippedUnsupportedCount = 0;
      let skippedInFlightCount = 0;
      let skippedExtensionRequiredCount = 0;
      for (const it of deliverableItems) {
        if (it.type === "live_photo") {
          skippedLivePhotoCount += 1;
          continue;
        }
        const snap = snapshotFromMedia(media, it, selectionForItem(it), ver);
        const ok = await enqueueItem(
          snap,
          undefined,
          false,
          { preferExtensionDirect: true, extensionOnly: true },
        );
        if (ok) queuedCount += 1;
        else {
          const reason = consumeLastEnqueueRejectReason?.(snap);
          if (reason === "in_flight") skippedInFlightCount += 1;
          else if (reason === "extension_unavailable")
            skippedExtensionRequiredCount += 1;
          else skippedUnsupportedCount += 1;
        }
      }
      options.onOutcome?.({
        totalItems: media.items.length,
        readyItems: deliverableItems.length,
        queuedCount,
        skippedLivePhotoCount,
        skippedUnavailableCount,
        skippedDeferredCount,
        skippedUnsupportedCount,
        skippedInFlightCount,
        skippedExtensionRequiredCount,
        viaZip: false,
      });
      return queuedCount > 0;
    }

    const isAlbumWork =
      deliverableItems.length > 1 &&
      deliverableItems.every(
        (it) => it.type === "image" || it.type === "live_photo",
      );

    if (isAlbumWork) {
      const snapshots = deliverableItems.map((it) =>
        snapshotFromMedia(media, it, selectionForItem(it), ver),
      );
      let handoffSummary: HandoffBatchSummary | null = null;
      let zipAccepted = false;
      let deduped = false;
      const accepted = await runZipOrGuard(
        snapshots,
        archiveFilenameFor(media, snapshots),
        deliverableItems,
        {
          extensionOnlyHandoff: true,
          preferExtensionDirect: Boolean(options?.preferExtensionDirect),
          batchIntent: options?.preferExtensionDirect
            ? "external:ext-prefer"
            : "external:album",
          extraSkippedUnavailableCount: skippedUnavailableCount,
          extraSkippedDeferredCount: skippedDeferredCount,
          onHandoffSummary: (summary) => {
            handoffSummary = summary;
          },
          onZipArchiveAccepted: () => {
            zipAccepted = true;
          },
          onDeduped: () => {
            deduped = true;
          },
        },
      );
      if (deduped) {
        options?.onOutcome?.({
          totalItems: media.items.length,
          readyItems: deliverableItems.length,
          queuedCount: 0,
          skippedLivePhotoCount: 0,
          skippedUnavailableCount,
          skippedDeferredCount,
          skippedUnsupportedCount: 0,
          skippedInFlightCount: deliverableItems.length,
          skippedExtensionRequiredCount: 0,
          viaZip: false,
          deduped: true,
        });
        return false;
      }
      const summary = handoffSummary as HandoffBatchSummary | null;
      options?.onOutcome?.({
        totalItems: media.items.length,
        readyItems: deliverableItems.length,
        queuedCount: zipAccepted
          ? deliverableItems.length
          : summary
            ? summary.queuedCount
            : accepted
              ? deliverableItems.length
              : 0,
        skippedLivePhotoCount: summary?.skippedLivePhotoCount ?? 0,
        skippedUnavailableCount,
        skippedDeferredCount,
        skippedUnsupportedCount: summary
          ? summary.skippedUnsupportedCount
          : accepted
            ? 0
            : deliverableItems.length,
        skippedInFlightCount: summary?.skippedInFlightCount ?? 0,
        skippedExtensionRequiredCount:
          summary?.skippedExtensionRequiredCount ?? 0,
        viaZip: zipAccepted,
        notifiedByArchive: Boolean(summary?.notifiedByArchive),
      });
      return accepted;
    }

    if (deliverableItems.length > 1) {
      let queuedCount = 0;
      let skippedUnsupportedCount = 0;
      let skippedInFlightCount = 0;
      let skippedExtensionRequiredCount = 0;
      for (const it of deliverableItems) {
        const snap = snapshotFromMedia(media, it, selectionForItem(it), ver);
        const ok = await enqueueItem(
          snap,
          undefined,
          false,
          enqueueOpts,
        );
        if (ok) queuedCount += 1;
        else {
          const reason = consumeLastEnqueueRejectReason?.(snap);
          if (reason === "in_flight") skippedInFlightCount += 1;
          else if (reason === "extension_unavailable")
            skippedExtensionRequiredCount += 1;
          else skippedUnsupportedCount += 1;
        }
      }
      if (queuedCount === 0 && skippedExtensionRequiredCount > 0) {
        onRequireExtension?.();
      }
      options?.onOutcome?.({
        totalItems: media.items.length,
        readyItems: deliverableItems.length,
        queuedCount,
        skippedLivePhotoCount: 0,
        skippedUnavailableCount,
        skippedDeferredCount,
        skippedUnsupportedCount,
        skippedInFlightCount,
        skippedExtensionRequiredCount,
        viaZip: false,
      });
      return queuedCount > 0;
    }

    const singleItem = deliverableItems[0];
    const singleSnap = snapshotFromMedia(
      media,
      singleItem,
      selectionForItem(singleItem),
      ver,
    );
    const ok = await enqueueItem(
      singleSnap,
      undefined,
      false,
      enqueueOpts,
    );
    const singleReason = ok ? null : consumeLastEnqueueRejectReason?.(singleSnap);
    const singleInFlight = singleReason === "in_flight";
    const singleExtUnavailable = singleReason === "extension_unavailable";
    if (!ok && singleExtUnavailable) {
      onRequireExtension?.();
    }
    options?.onOutcome?.({
      totalItems: media.items.length,
      readyItems: 1,
      queuedCount: ok ? 1 : 0,
      skippedLivePhotoCount: 0,
      skippedUnavailableCount,
      skippedDeferredCount,
      skippedUnsupportedCount:
        ok || singleInFlight || singleExtUnavailable ? 0 : 1,
      skippedInFlightCount: singleInFlight ? 1 : 0,
      skippedExtensionRequiredCount: singleExtUnavailable ? 1 : 0,
      viaZip: false,
    });
    return ok;
  }

  return {
    downloadVideosAsZip,
    downloadSelected,
    downloadAllVideos,
    downloadMainVideo,
    downloadVideoByIndex,
    downloadBackupVideo,
    downloadYouTubeSeparate,
    downloadImage,
    downloadMusic,
    downloadLiveVideo,
    downloadLiveCover,
    downloadCover,
    downloadAllMedia,
    downloadAllImages,
    downloadExternalMedia,
  };
}
