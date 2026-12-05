import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { createServer } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");

let vite;
let writeCoalescerMod;
let rangeWorkerPoolMod;
let opfsSinkMod;
let opfsStreamTransferMod;
let extensionDownloadMod;
let dashMuxEngineMod;
let youtubeMuxDownloadMod;
let batchZipDownloadMod;
let segmentsDownloadMod;

test.before(async () => {
  vite = await createServer({
    root: frontendRoot,
    configFile: false,
    logLevel: "error",
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
  });
  writeCoalescerMod = await vite.ssrLoadModule(
    "/src/extension/transport/writeCoalescer.ts",
  );
  rangeWorkerPoolMod = await vite.ssrLoadModule(
    "/src/extension/transport/rangeWorkerPool.ts",
  );
  opfsSinkMod = await vite.ssrLoadModule("/src/extension/transport/opfsSink.ts");
  opfsStreamTransferMod = await vite.ssrLoadModule(
    "/src/extension/opfsStreamTransfer.ts",
  );
  extensionDownloadMod = await vite.ssrLoadModule(
    "/src/extension/extensionDownload.ts",
  );
  dashMuxEngineMod = await vite.ssrLoadModule("/src/extension/dashMuxEngine.ts");
  youtubeMuxDownloadMod = await vite.ssrLoadModule(
    "/src/extension/youtubeMuxDownload.ts",
  );
  batchZipDownloadMod = await vite.ssrLoadModule(
    "/src/extension/transport/batchZipDownload.ts",
  );
  segmentsDownloadMod = await vite.ssrLoadModule(
    "/src/extension/transport/segmentsDownload.ts",
  );
});

test.after(async () => {
  await vite?.close();
});

function createInstrumentedMockOpfs() {
  const files = new Map();
  const writeEvents = [];
  const truncateEvents = [];

  const storage = {
    async getDirectory() {
      return {
        async getFileHandle(name, opts) {
          if (!files.has(name)) {
            if (!opts?.create) throw new Error(`File not found: ${name}`);
            files.set(name, new Uint8Array(0));
          }
          return {
            async createWritable() {
              let buf = new Uint8Array(0);
              let cursor = 0;
              let closed = false;
              const ensureSize = (size) => {
                if (size <= buf.byteLength) return;
                const next = new Uint8Array(size);
                next.set(buf);
                buf = next;
              };
              return {
                async write(chunk) {
                  if (closed) throw new Error("writable already closed");
                  if (chunk instanceof Uint8Array) {
                    writeEvents.push({ name, pos: cursor, len: chunk.byteLength });
                    ensureSize(cursor + chunk.byteLength);
                    buf.set(chunk, cursor);
                    cursor += chunk.byteLength;
                  } else if (chunk && chunk.type === "write") {
                    const pos =
                      typeof chunk.position === "number" ? chunk.position : cursor;
                    const data =
                      chunk.data instanceof Uint8Array
                        ? chunk.data
                        : new Uint8Array(chunk.data);
                    writeEvents.push({ name, pos, len: data.byteLength });
                    ensureSize(pos + data.byteLength);
                    buf.set(data, pos);
                    cursor = pos + data.byteLength;
                  } else if (chunk && chunk.type === "truncate") {
                    truncateEvents.push({ name, size: chunk.size });
                    const next = new Uint8Array(chunk.size);
                    next.set(buf.subarray(0, Math.min(buf.byteLength, chunk.size)));
                    buf = next;
                    if (cursor > chunk.size) cursor = chunk.size;
                  }
                },
                async truncate(size) {
                  if (closed) throw new Error("writable already closed");
                  truncateEvents.push({ name, size });
                  const next = new Uint8Array(size);
                  next.set(buf.subarray(0, Math.min(buf.byteLength, size)));
                  buf = next;
                  if (cursor > size) cursor = size;
                },
                async close() {
                  if (closed) return;
                  closed = true;
                  files.set(name, buf.slice());
                },
                async abort() {
                  closed = true;
                },
              };
            },
            async getFile() {
              const data = files.get(name) ?? new Uint8Array(0);
              return new File([data], name);
            },
          };
        },
        async removeEntry(name) {
          files.delete(name);
        },
        async *keys() {
          for (const k of files.keys()) yield k;
        },
      };
    },
  };

  return { storage, files, writeEvents, truncateEvents };
}

function createTrackedUrlApi() {
  let seq = 0;
  const activeBlobs = new Map();
  return {
    activeBlobs,
    createObjectURL(blob) {
      const url = `blob:mock/${++seq}`;
      activeBlobs.set(url, blob);
      return url;
    },
    revokeObjectURL(url) {
      activeBlobs.delete(url);
    },
  };
}

function makePatternBytes(length, seed = 1) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = (i * 31 + seed * 17) & 0xff;
  }
  return out;
}

function makeChunkedStream(bytes, chunkSize) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, offset + chunkSize);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

test("B6 OPFS semantics 1: openOpfsSink stays 100% transparent (zero hidden buffering) & supports interleaved writeAt/truncate", async () => {
  const opfs = createInstrumentedMockOpfs();
  const opener = opfsSinkMod.createOpfsSinkOpener({
    opfsStorage: opfs.storage,
    webLocks: null,
    nowFn: () => 1_700_000_000_000,
  });

  const sink = await opener.openOpfsSink("transparent-task", "application/octet-stream");
  await sink.write(new Uint8Array([1, 2, 3, 4]));
  assert.equal(opfs.writeEvents.length, 1, "write() must reach OPFS immediately with 0 hidden buffering");
  await sink.writeAt(10, new Uint8Array([9, 8]));
  assert.equal(opfs.writeEvents.length, 2, "writeAt() must reach OPFS immediately");
  await sink.writeAt(2, new Uint8Array([7, 7]));
  assert.equal(opfs.writeEvents.length, 3);
  await sink.truncate(6);
  assert.deepEqual(
    opfs.truncateEvents.map((e) => e.size),
    [6],
  );

  const blob = await sink.closeAndGetBlob();
  const actual = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual([...actual], [1, 2, 7, 7, 0, 0]);
  await sink.cleanup();
  assert.equal(opfs.files.size, 0);
  assert.equal(opener.activeOpfsNames.size, 0);
});

test("B6 OPFS semantics 2: createContiguousWriteCoalescer batches 128x16KiB into 1x2MiB write, tracks committedOffset strictly, and discards cleanly", async () => {
  const writes = [];
  let failNext = false;
  const coalescer = writeCoalescerMod.createContiguousWriteCoalescer({
    thresholdBytes: writeCoalescerMod.DEFAULT_OPFS_WRITE_COALESCE_BYTES,
    startOffset: 100,
    async writeAt(pos, chunk) {
      if (failNext) {
        failNext = false;
        throw new Error("simulated disk error");
      }
      writes.push({ pos, len: chunk.byteLength, first: chunk[0], last: chunk[chunk.byteLength - 1] });
    },
  });

  assert.equal(coalescer.thresholdBytes, 2 * 1024 * 1024);
  const chunk16k = new Uint8Array(16 * 1024).fill(0x5a);
  for (let i = 0; i < 127; i++) {
    await coalescer.append(chunk16k);
  }
  assert.equal(writes.length, 0, "must stay buffered below 2 MiB");
  assert.equal(coalescer.committedOffset, 100);
  assert.equal(coalescer.pendingBytes, 127 * 16 * 1024);

  // 128th chunk hits exact 2 MiB -> single OPFS writeAt(100, 2 MiB)
  await coalescer.append(chunk16k);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].pos, 100);
  assert.equal(writes[0].len, 2 * 1024 * 1024);
  assert.equal(coalescer.committedOffset, 100 + 2 * 1024 * 1024);
  assert.equal(coalescer.pendingBytes, 0);

  // Write failure must NOT advance committedOffset
  failNext = true;
  await coalescer.append(new Uint8Array([0x11, 0x22]));
  await assert.rejects(() => coalescer.flush(), /simulated disk error/);
  assert.equal(coalescer.committedOffset, 100 + 2 * 1024 * 1024);

  // discard() drops dirty bytes without writing to sink
  await coalescer.append(new Uint8Array([0x99, 0x88, 0x77]));
  coalescer.discard();
  assert.equal(coalescer.pendingBytes, 0);
  await coalescer.flush();
  assert.equal(writes.length, 1);
});

test("B6 OPFS semantics 2b (#151 ownership contract): reusing & mutating a scratch Uint8Array after append() never corrupts buffered or flushed bytes", async () => {
  const retainedChunks = [];
  const coalescer = writeCoalescerMod.createContiguousWriteCoalescer({
    thresholdBytes: 8,
    async write(chunk) {
      // Retain raw reference without copying to verify sink isolation too
      retainedChunks.push(chunk);
    },
  });

  // Case 1: Caller reuses a single 3-byte scratch buffer across multiple sub-threshold appends
  const scratch = new Uint8Array([1, 2, 3]);
  await coalescer.append(scratch);
  scratch.set([0xff, 0xff, 0xff]); // Mutate immediately after append()!

  scratch.set([4, 5, 6]);
  await coalescer.append(scratch);
  scratch.fill(0xee);

  // Case 2: Next append crosses threshold (6 + 3 > 8) -> flushes [1..6], buffers [7, 8, 9]
  scratch.set([7, 8, 9]);
  await coalescer.append(scratch);
  scratch.fill(0xdd);

  // Case 3: >= threshold single chunk immediately flushes buffered [7, 8, 9] and writes [10..17]
  const bigScratch = new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17]);
  await coalescer.append(bigScratch);
  bigScratch.fill(0xcc); // Mutate immediately after append()!

  // Case 4: Trailing sub-threshold chunk + explicit flush
  scratch.set([18, 19, 20]);
  await coalescer.append(scratch);
  scratch.fill(0xbb);
  await coalescer.flush();

  const combined = [];
  for (const c of retainedChunks) {
    combined.push(...c);
  }
  assert.deepEqual(
    combined,
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    "mutating caller scratch buffers after append() must NEVER corrupt coalesced writes",
  );
});

test("B6 OPFS semantics 3: createCoalescedZipSink handles in-RAM writeAt patching, out-of-buffer writeAt, in/pre-buffer truncate, and dirty discard on cleanup", async () => {
  const opfs = createInstrumentedMockOpfs();
  const opener = opfsSinkMod.createOpfsSinkOpener({
    opfsStorage: opfs.storage,
    webLocks: null,
    nowFn: () => 1_700_000_000_001,
  });

  const rawSink = await opener.openOpfsSink("zip-coalesced", "application/zip");
  const wrapped = writeCoalescerMod.createCoalescedZipSink(rawSink, 64);

  // 1) In-RAM writeAt patch (0 OPFS IPCs)
  await wrapped.write(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  await wrapped.writeAt(2, new Uint8Array([0xaa, 0xbb]));
  assert.equal(opfs.writeEvents.length, 0, "in-buffer writeAt must patch RAM without flushing");

  // 2) In-RAM truncate rollback (0 OPFS IPCs)
  await wrapped.truncate(6);
  assert.equal(opfs.truncateEvents.length, 0);

  // 3) Flush past 64B threshold, then out-of-buffer writeAt
  const tail = new Uint8Array(64).fill(0x22);
  await wrapped.write(tail);
  assert.ok(opfs.writeEvents.length >= 1);
  await wrapped.writeAt(0, new Uint8Array([0xfe, 0xed]));

  // 4) Pre-buffer truncate discards dirty tail without wasting an extra flush
  const writesBefore = opfs.writeEvents.length;
  await wrapped.write(new Uint8Array([0x99, 0x99, 0x99]));
  await wrapped.truncate(8);
  assert.equal(opfs.writeEvents.length, writesBefore, "truncating before bufStart must NOT flush discarded tail");

  const blob = await wrapped.closeAndGetBlob();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual([...bytes], [0xfe, 0xed, 0xaa, 0xbb, 5, 6, 0x22, 0x22]);
  await wrapped.cleanup();
  assert.equal(opfs.files.size, 0);

  // 5) Cleanup discards buffered bytes without writing
  const rawSink2 = await opener.openOpfsSink("zip-abort", "application/zip");
  const wrapped2 = writeCoalescerMod.createCoalescedZipSink(rawSink2, 64);
  const wCount = opfs.writeEvents.length;
  await wrapped2.write(new Uint8Array([1, 2, 3, 4]));
  await wrapped2.cleanup(new Error("aborted"));
  assert.equal(opfs.writeEvents.length, wCount, "cleanup() must discard dirty buffer without flushing");
  assert.equal(opfs.files.size, 0);
});

test("B6 OPFS semantics 4: openRawOpfsWritable + wrapRawWritableForStreamTarget supports beforeClose moov patch and forceAbort cleanup", async () => {
  const opfs = createInstrumentedMockOpfs();
  const opener = opfsSinkMod.createOpfsSinkOpener({
    opfsStorage: opfs.storage,
    webLocks: null,
    nowFn: () => 1_700_000_000_002,
  });

  const rawHandle = await opener.openRawOpfsWritable("mux-raw-1", "video/mp4", "out");
  let beforeCloseCalledWith = 0;
  const wrapped = opfsSinkMod.wrapRawWritableForStreamTarget(rawHandle.rawWritable, {
    async beforeClose({ maxWrittenEnd, writePatch }) {
      beforeCloseCalledWith = maxWrittenEnd;
      await writePatch({
        type: "write",
        position: 4,
        data: new Uint8Array([0xde, 0xad]),
      });
    },
  });

  const writer = wrapped.stream.getWriter();
  await writer.write(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  await writer.close();
  rawHandle.markWritableClosed();

  assert.equal(beforeCloseCalledWith, 8);
  const outBlob = await rawHandle.closeAndGetBlob();
  assert.deepEqual(
    [...new Uint8Array(await outBlob.arrayBuffer())],
    [1, 2, 3, 4, 0xde, 0xad, 7, 8],
  );
  await rawHandle.cleanup();
  assert.equal(opfs.files.size, 0);
});

test("B6 OPFS semantics 5 & hedged-200 fix: 2 MiB coalesced single-stream + hedged backup 200 OK resumes from winning mirror first", async () => {
  const opfs = createInstrumentedMockOpfs();
  const opener = opfsSinkMod.createOpfsSinkOpener({
    opfsStorage: opfs.storage,
    webLocks: null,
    nowFn: () => 1_700_000_000_003,
  });

  // 5 MiB file delivered in 64 KiB chunks -> with 2 MiB coalescing, <= 5 OPFS writes instead of 80!
  const totalBytes = 5 * 1024 * 1024;
  const payload = makePatternBytes(totalBytes, 7);
  const cutAt = 2 * 1024 * 1024 + 256 * 1024; // 2.25 MiB (crosses first 2 MiB flush + 256 KiB buffered!)
  const primaryUrl = "https://v.douyinvod.com/slow-primary.mp4";
  const mirrorUrl = "https://v.douyinvod.com/fast-mirror.mp4";
  const requestedRoutes = [];
  let mirrorCalls = 0;

  const mockFetch = async (url, init) => {
    const range = init?.headers?.Range || "";
    requestedRoutes.push({ url, range });
    if (url === primaryUrl) {
      // Primary stalls until aborted by hedge winner
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    }
    if (url === mirrorUrl) {
      mirrorCalls += 1;
      if (mirrorCalls === 1) {
        // Mirror wins hedge race with HTTP 200 OK (ignoring Range) and drops at cutAt!
        let off = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (off >= cutAt) {
              controller.error(new Error("mid-stream disconnect"));
              return;
            }
            const end = Math.min(cutAt, off + 64 * 1024);
            controller.enqueue(payload.subarray(off, end));
            off = end;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": String(totalBytes),
          },
        });
      }
      // Second call MUST be Range resume on mirrorUrl starting at exact cutAt!
      const match = /^bytes=(\d+)-$/.exec(range);
      assert.ok(match, `expected open-ended Range header on resume, got "${range}"`);
      const start = Number(match[1]);
      assert.equal(start, cutAt, "mid-stream drop must flush valid buffered bytes before Range resume");
      return new Response(makeChunkedStream(payload.subarray(start), 64 * 1024), {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": `bytes ${start}-${totalBytes - 1}/${totalBytes}`,
          "Content-Length": String(totalBytes - start),
        },
      });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  const result = await opfsStreamTransferMod.streamResumableRouteToOpfs({
    taskId: "hedge-200-resume",
    routes: [primaryUrl, mirrorUrl],
    spec: {
      kind: "direct_file",
      apiOrigin: "https://snap.dokitool.com",
      routes: [primaryUrl, mirrorUrl],
      filename: "hedge.mp4",
    },
    fetchFn: mockFetch,
    openOpfsSink: opener.openOpfsSink,
    signal: new AbortController().signal,
    maxConcurrency: 4,
    probeHedgeDelayMs: 15,
  });

  // Verify hedged-200 bug fix: resume request went to mirrorUrl (winning route), NOT primaryUrl!
  const resumeReq = requestedRoutes.find((r) => r.range.startsWith(`bytes=${cutAt}-`));
  assert.ok(resumeReq, "expected resume request after mid-stream drop");
  assert.equal(
    resumeReq.url,
    mirrorUrl,
    "hedged 200 OK resume must try winning mirror FIRST instead of stalled primary",
  );
  assert.equal(result.resumedCount, 1);
  assert.equal(result.route, mirrorUrl);

  // Verify 2 MiB coalescing dramatically reduced OPFS writes (80 chunks -> <= 4 OPFS writes!)
  assert.ok(
    opfs.writeEvents.length <= 5,
    `expected <= 5 coalesced OPFS writes for 5 MiB stream, got ${opfs.writeEvents.length}`,
  );

  const blob = await result.sink.closeAndGetBlob();
  const actual = new Uint8Array(await blob.arrayBuffer());
  assert.equal(actual.byteLength, payload.byteLength);
  assert.deepEqual(actual, payload);
  await result.sink.cleanup();
});

test("B6 OPFS semantics 6: Multi-Range 2 MiB coalescing reduces IPC writes & mid-chunk retry preserves exact cursor alignment", async () => {
  const opfs = createInstrumentedMockOpfs();
  const opener = opfsSinkMod.createOpfsSinkOpener({
    opfsStorage: opfs.storage,
    webLocks: null,
    nowFn: () => 1_700_000_000_004,
  });

  // 12 MiB file split into 4 MiB chunks, streamed in 64 KiB network chunks (192 network chunks -> ~6 OPFS writes)
  const totalBytes = 12 * 1024 * 1024;
  const payload = makePatternBytes(totalBytes, 13);
  const url = "https://v.douyinvod.com/multi-range-12m.mp4";
  let droppedChunk1Once = false;

  const mockFetch = async (_u, init) => {
    const range = init?.headers?.Range || "";
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match, `expected Range header, got ${range}`);
    const start = Number(match[1]);
    const end = Math.min(totalBytes - 1, Number(match[2]));
    const slice = payload.subarray(start, end + 1);

    // Drop chunk 1 halfway (at 2.5 MiB into the 4 MiB chunk) once to verify coalesced partial flush + exact retry
    if (start === 4 * 1024 * 1024 && !droppedChunk1Once) {
      droppedChunk1Once = true;
      const partialLen = 2 * 1024 * 1024 + 512 * 1024;
      let off = 0;
      const failStream = new ReadableStream({
        pull(controller) {
          if (off >= partialLen) {
            controller.error(new Error("chunk 1 transient drop"));
            return;
          }
          const next = Math.min(partialLen, off + 64 * 1024);
          controller.enqueue(slice.subarray(off, next));
          off = next;
        },
      });
      return new Response(failStream, {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": `bytes ${start}-${end}/${totalBytes}`,
          "Content-Length": String(slice.byteLength),
        },
      });
    }

    return new Response(makeChunkedStream(slice, 64 * 1024), {
      status: 206,
      headers: {
        "Content-Type": "video/mp4",
        "Content-Range": `bytes ${start}-${end}/${totalBytes}`,
        "Content-Length": String(slice.byteLength),
      },
    });
  };

  const result = await opfsStreamTransferMod.streamResumableRouteToOpfs({
    taskId: "multi-range-coalesce",
    routes: [url],
    spec: {
      kind: "direct_file",
      apiOrigin: "https://snap.dokitool.com",
      routes: [url],
      filename: "multi.mp4",
    },
    fetchFn: mockFetch,
    openOpfsSink: opener.openOpfsSink,
    signal: new AbortController().signal,
    maxConcurrency: 4,
    rangeChunkSizeBytes: 4 * 1024 * 1024,
  });

  assert.equal(result.parallelUsed, true);
  assert.equal(result.resumedCount, 1);
  // 192 x 64 KiB chunks coalesced at 2 MiB -> <= 10 OPFS writeAt IPCs (vs 192!)
  assert.ok(
    opfs.writeEvents.length <= 10,
    `expected <= 10 coalesced OPFS writeAt calls for 12 MiB multi-range, got ${opfs.writeEvents.length}`,
  );
  const blob = await result.sink.closeAndGetBlob();
  const actual = new Uint8Array(await blob.arrayBuffer());
  assert.equal(actual.byteLength, payload.byteLength);
  assert.deepEqual(actual, payload);
  await result.sink.cleanup();
});

test("B6 dashMuxEngine hot-loop: 5,000 muxed packets emit <= 18 muxing progress events instead of 5,000+", async () => {
  const opfs = createInstrumentedMockOpfs();
  const opener = opfsSinkMod.createOpfsSinkOpener({
    opfsStorage: opfs.storage,
    webLocks: null,
    nowFn: () => 1_700_000_000_005,
  });

  const packetCount = 2500; // 2500 video + 2500 audio = 5000 packets
  const fakePktData = new Uint8Array(100);
  const makePackets = () => ({
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < packetCount; i++) {
        yield { timestamp: i * 0.016, data: fakePktData };
      }
    },
  });

  let addedVideo = 0;
  let addedAudio = 0;
  const fakeMediabunny = {
    ALL_FORMATS: ["mp4"],
    Input: class {
      async getPrimaryVideoTrack() {
        return {
          getCodec: async () => "avc",
          getDecoderConfig: async () => ({ codec: "avc1" }),
        };
      }
      async getPrimaryAudioTrack() {
        return {
          getCodec: async () => "aac",
          getDecoderConfig: async () => ({ codec: "mp4a.40.2" }),
        };
      }
      dispose() {}
    },
    BlobSource: class {},
    Output: class {
      constructor({ target }) {
        this.target = target;
      }
      addVideoTrack() {}
      addAudioTrack() {}
      async start() {}
      async finalize() {
        this.target.buffer = new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]).buffer;
      }
    },
    Mp4OutputFormat: class {},
    BufferTarget: class {
      buffer = null;
    },
    EncodedVideoPacketSource: class {
      async add() {
        addedVideo += 1;
      }
      close() {}
    },
    EncodedAudioPacketSource: class {
      async add() {
        addedAudio += 1;
      }
      close() {}
    },
    EncodedPacketSink: class {
      packets() {
        return makePackets();
      }
    },
  };

  const progressUpdates = [];
  const trackTotalBytes = packetCount * 2 * fakePktData.byteLength;
  const outSink = await dashMuxEngineMod.runDashMuxToOpfs({
    taskId: "mux-hotloop-test",
    spec: {
      videoRoutes: ["https://v.douyinvod.com/v.m4s"],
      audioRoutes: ["https://v.douyinvod.com/a.m4s"],
      videoSize: trackTotalBytes / 2,
      audioSize: trackTotalBytes / 2,
      outputContainer: "mp4",
    },
    async fetchTrackToOpfs({ role, onProgress }) {
      const s = await opener.openOpfsSink("mux-hotloop-test", "video/mp4", role);
      const b = new Uint8Array(trackTotalBytes / 2);
      await s.write(b);
      onProgress({ loaded: b.byteLength, total: b.byteLength, totalIsExact: true });
      const blob = await s.closeAndGetBlob();
      return { blob, sink: s, byteLength: b.byteLength };
    },
    openOpfsSink: opener.openOpfsSink,
    openRawOpfsWritable: opener.openRawOpfsWritable,
    signal: new AbortController().signal,
    mediabunnyMod: fakeMediabunny,
    onProgress: (u) => progressUpdates.push(u),
  });

  assert.equal(addedVideo, packetCount);
  assert.equal(addedAudio, packetCount);
  const muxEvents = progressUpdates.filter((u) => u.status === "muxing");
  assert.ok(
    muxEvents.length >= 2 && muxEvents.length <= 18,
    `expected 2..18 monotonic muxing progress events for 5000 packets, got ${muxEvents.length}`,
  );
  // Strictly non-decreasing percents
  for (let i = 1; i < muxEvents.length; i++) {
    assert.ok(muxEvents[i].percent > muxEvents[i - 1].percent);
  }
  await outSink.cleanup();
  assert.equal(opfs.files.size, 0);
});

test("B6 TS-HLS 6-way concurrent prefetch: inverted delays preserve exact 0..N-1 order, coalesces OPFS writes, and propagates 403 MEDIA_URL_EXPIRED", async () => {
  const opfs = createInstrumentedMockOpfs();
  const urlApi = createTrackedUrlApi();
  const segCount = 24;
  const segSize = 128 * 1024; // 24 * 128 KiB = 3 MiB -> 2 coalesced OPFS writes instead of 24+!
  const expectedSegments = Array.from({ length: segCount }, (_, i) =>
    makePatternBytes(segSize, i + 1),
  );
  const expectedMerged = new Uint8Array(segCount * segSize);
  expectedSegments.forEach((buf, i) => expectedMerged.set(buf, i * segSize));

  let inFlight = 0;
  let peakInFlight = 0;
  const handedOff = [];
  const errors = [];

  const mockFetch = async (url) => {
    const m = /seg-(\d+)\.ts$/.exec(url);
    assert.ok(m, `unexpected segment URL ${url}`);
    const idx = Number(m[1]);
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    try {
      // Inverted delay: earlier segments finish slower than later segments to prove strict ordering
      const delayMs = ((segCount - idx) % 6) * 6 + 4;
      await new Promise((r) => setTimeout(r, delayMs));
      return new Response(expectedSegments[idx], {
        status: 200,
        headers: {
          "Content-Type": "video/mp2t",
          "Content-Length": String(segSize),
        },
      });
    } finally {
      inFlight -= 1;
    }
  };

  const executor = extensionDownloadMod.createOffscreenDownloadExecutor({
    fetchImpl: mockFetch,
    opfsStorage: opfs.storage,
    urlApi,
    onError: (e) => errors.push(e),
    async handoffBlobDownload(msg) {
      const blob = urlApi.activeBlobs.get(msg.blobUrl);
      handedOff.push(new Uint8Array(await blob.arrayBuffer()));
      queueMicrotask(() =>
        executor.releaseBlob({
          taskId: msg.taskId,
          blobUrl: msg.blobUrl,
          opfsTempName: msg.opfsTempName,
        }),
      );
      return { chromeDownloadId: 701 };
    },
  });

  executor.startTask("ts-hls-6way", {
    kind: "segments",
    apiOrigin: "https://snap.dokitool.com",
    routes: [],
    filename: "video.ts",
    mimeType: "video/mp2t",
    segments: Array.from({ length: segCount }, (_, i) => ({
      url: `https://v.douyinvod.com/hls/seg-${i}.ts`,
    })),
  });
  await executor.waitForIdle();

  assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
  assert.ok(peakInFlight >= 4 && peakInFlight <= 6, `expected 4..6 concurrent segment fetches, got ${peakInFlight}`);
  assert.ok(opfs.writeEvents.length <= 3, `expected <= 3 coalesced OPFS writes for 3 MiB TS-HLS, got ${opfs.writeEvents.length}`);
  assert.equal(handedOff.length, 1);
  assert.deepEqual(handedOff[0], expectedMerged);
  assert.equal(opfs.files.size, 0);

  // Negative case: 403 on segment #5 aborts siblings and surfaces MEDIA_URL_EXPIRED
  const expErrors = [];
  const expExec = extensionDownloadMod.createOffscreenDownloadExecutor({
    fetchImpl: async (url) => {
      if (url.endsWith("seg-5.ts")) {
        return new Response("expired", { status: 403 });
      }
      await new Promise((r) => setTimeout(r, 15));
      return new Response(new Uint8Array(1024), { status: 200 });
    },
    opfsStorage: opfs.storage,
    urlApi,
    onError: (e) => expErrors.push(e),
    handoffBlobDownload: async () => ({ chromeDownloadId: 702 }),
  });
  expExec.startTask("ts-hls-403", {
    kind: "segments",
    apiOrigin: "https://snap.dokitool.com",
    routes: [],
    filename: "expired.ts",
    segments: Array.from({ length: 12 }, (_, i) => ({
      url: `https://v.douyinvod.com/hls/seg-${i}.ts`,
    })),
  });
  await expExec.waitForIdle();
  assert.equal(expErrors.length, 1);
  assert.equal(expErrors[0].code, "MEDIA_URL_EXPIRED");
  assert.equal(opfs.files.size, 0);
});

test("B6 Extension batch_zip 6-way concurrent fetch + 2 MiB coalesced StreamingStoreZip: exact ZIP order, minimal OPFS IPCs, and YouTube 2 MiB coalescing constant", async () => {
  assert.equal(
    youtubeMuxDownloadMod.YOUTUBE_OPFS_WRITE_COALESCE_BYTES,
    2 * 1024 * 1024,
    "YouTube OPFS write coalescing must be upgraded from 256 KiB to 2 MiB",
  );

  const opfs = createInstrumentedMockOpfs();
  const urlApi = createTrackedUrlApi();
  const entryCount = 24;
  const entrySize = 100 * 1024; // 24 * 100 KiB = 2.4 MiB -> <= 4 coalesced OPFS writes (vs 72+!)
  const payloads = Array.from({ length: entryCount }, (_, i) =>
    makePatternBytes(entrySize, i + 101),
  );

  let inFlight = 0;
  let peakInFlight = 0;
  const handedOff = [];
  const errors = [];

  const mockFetch = async (url) => {
    const m = /img-(\d+)\.jpg$/.exec(url);
    assert.ok(m, `unexpected zip entry URL ${url}`);
    const idx = Number(m[1]);
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    try {
      const delayMs = ((entryCount - idx) % 6) * 5 + 3;
      await new Promise((r) => setTimeout(r, delayMs));
      return new Response(payloads[idx], {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": String(entrySize),
        },
      });
    } finally {
      inFlight -= 1;
    }
  };

  const executor = extensionDownloadMod.createOffscreenDownloadExecutor({
    fetchImpl: mockFetch,
    opfsStorage: opfs.storage,
    urlApi,
    onError: (e) => errors.push(e),
    async handoffBlobDownload(msg) {
      const blob = urlApi.activeBlobs.get(msg.blobUrl);
      handedOff.push(new Uint8Array(await blob.arrayBuffer()));
      queueMicrotask(() =>
        executor.releaseBlob({
          taskId: msg.taskId,
          blobUrl: msg.blobUrl,
          opfsTempName: msg.opfsTempName,
        }),
      );
      return { chromeDownloadId: 801 };
    },
  });

  executor.startTask("zip-6way", {
    kind: "batch_zip",
    apiOrigin: "https://snap.dokitool.com",
    routes: [],
    filename: "gallery.zip",
    mimeType: "application/zip",
    zipEntries: Array.from({ length: entryCount }, (_, i) => ({
      entryName: `${String(i + 1).padStart(3, "0")}.jpg`,
      routes: [`https://sns-img-bd.xhscdn.com/gallery/img-${i}.jpg`],
      sizeBytes: entrySize,
    })),
  });
  await executor.waitForIdle();

  assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
  assert.ok(peakInFlight >= 4 && peakInFlight <= 6, `expected 4..6 concurrent ZIP fetches, got ${peakInFlight}`);
  // 24 entries x 3 writes each (header + body + patch) = 72 IPCs without coalescing;
  // with 2 MiB createCoalescedZipSink -> <= 5 OPFS writes!
  assert.ok(
    opfs.writeEvents.length <= 6,
    `expected <= 6 coalesced OPFS writes for 24-entry 2.4 MiB ZIP, got ${opfs.writeEvents.length}`,
  );
  assert.equal(handedOff.length, 1);

  const parsedZip = await JSZip.loadAsync(handedOff[0]);
  const zipNames = Object.keys(parsedZip.files);
  assert.equal(zipNames.length, entryCount);
  for (let i = 0; i < entryCount; i++) {
    const expectedName = `${String(i + 1).padStart(3, "0")}.jpg`;
    assert.equal(zipNames[i], expectedName, `entry ${i} must preserve exact ZIP ordering`);
    const actualBytes = await parsedZip.files[expectedName].async("uint8array");
    assert.deepEqual(actualBytes, payloads[i]);
  }
  assert.equal(opfs.files.size, 0);
});

test("B6 runBoundedRangeWorkerPool: MEDIA_URL_EXPIRED takes strict precedence over sibling secondary AbortErrors", async () => {
  const parentCtrl = new AbortController();
  const items = [0, 1, 2, 3, 4, 5];

  await assert.rejects(
    () =>
      rangeWorkerPoolMod.runBoundedRangeWorkerPool({
        items,
        concurrency: 4,
        signal: parentCtrl.signal,
        throwIfAborted: opfsStreamTransferMod.throwIfAborted,
        async worker(item, _idx, poolSignal) {
          if (item === 2) {
            await new Promise((r) => setTimeout(r, 10));
            throw new opfsStreamTransferMod.ExtensionDownloadError("expired", {
              code: "MEDIA_URL_EXPIRED",
              httpStatus: 403,
            });
          }
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 200);
            poolSignal.addEventListener("abort", () => {
              clearTimeout(t);
              const e = new Error("Aborted");
              e.name = "AbortError";
              reject(e);
            });
          });
        },
      }),
    (err) => err?.code === "MEDIA_URL_EXPIRED" && err?.httpStatus === 403,
  );
});

function createTrackedWebLocks() {
  const heldLocks = new Set();
  let locksAcquired = 0;
  return {
    heldLocks,
    get locksAcquired() {
      return locksAcquired;
    },
    async request(name, optionsOrCb, maybeCb) {
      const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
      if (typeof cb !== "function") {
        throw new TypeError("WebLocks mock requires a callback function");
      }
      locksAcquired += 1;
      heldLocks.add(name);
      try {
        return await cb({ name });
      } finally {
        heldLocks.delete(name);
      }
    },
  };
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_res, rej) => {
    timer = setTimeout(() => {
      rej(new Error(`DEADLOCK_TIMEOUT (${ms}ms): ${label}`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

test("B6 R3 L1: executeBatchZip & executeSegmentsList never deadlock on abort across consumerWaiters, windowWaiters (16 MiB full), and direct_barrier, leaking 0 OPFS files and 0 WebLocks", async () => {
  const runBatchZipAbortScenario = async (scenario) => {
    const opfs = createInstrumentedMockOpfs();
    const webLocks = createTrackedWebLocks();
    const opener = opfsSinkMod.createOpfsSinkOpener({
      opfsStorage: opfs.storage,
      webLocks,
      nowFn: () => 1_700_000_001_000,
    });
    const abortCtrl = new AbortController();
    const reportProgress = () => {};

    let releaseHead = null;
    let headDone = false;
    let nonHeadReadyCount = 0;

    const entries =
      scenario === "direct_barrier_abort"
        ? [
            {
              entryName: "001.jpg",
              routes: ["https://sns-img-bd.xhscdn.com/r3/e0.jpg"],
              sizeBytes: 1024,
            },
            {
              entryName: "002.mp4",
              routes: ["https://sns-img-bd.xhscdn.com/r3/e1-big.mp4"],
              sizeBytes: 10 * 1024 * 1024, // >= 8 MiB direct_barrier -> parks Producer #2 on windowWaiters!
            },
          ]
        : scenario === "window_full_abort"
          ? [
              {
                entryName: "001.bin",
                routes: ["https://sns-img-bd.xhscdn.com/r3/e0.bin"],
                sizeBytes: 1024,
              },
              ...Array.from({ length: 5 }, (_, i) => ({
                entryName: `${String(i + 2).padStart(3, "0")}.bin`,
                routes: [`https://sns-img-bd.xhscdn.com/r3/e${i + 1}.bin`],
                sizeBytes: 3 * 1024 * 1024, // 5 x 3 MiB fills > 4 MiB test window -> parks producers on windowWaiters!
              })),
            ]
          : [
              // consumer_parked_abort: Entry 0 finishes immediately; Consumer writes Entry 0
              // and parks on consumerWaiters waiting for Entry 1 while Entry 1 is gated/window-paused
              {
                entryName: "001.jpg",
                routes: ["https://sns-img-bd.xhscdn.com/r3/e0.jpg"],
                sizeBytes: 1024,
              },
              {
                entryName: "002.jpg",
                routes: ["https://sns-img-bd.xhscdn.com/r3/e1.jpg"],
                sizeBytes: 1024,
              },
            ];

    const fetchFn = async (rawUrl, init) => {
      const url = String(rawUrl);
      if (scenario === "consumer_parked_abort") {
        if (url.endsWith("/e0.jpg")) {
          return new Response(new Uint8Array(1024).fill(1), {
            status: 200,
            headers: { "Content-Length": "1024" },
          });
        }
        // Hold e1 until aborted so Consumer finishes e0, calls wakeAll(windowWaiters), and parks on consumerWaiters!
        await new Promise((_res, rej) => {
          const onAb = () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            rej(e);
          };
          if (init?.signal?.aborted) return onAb();
          init?.signal?.addEventListener("abort", onAb, { once: true });
        });
      }

      if (url.endsWith("/e0.jpg") || url.endsWith("/e0.bin")) {
        // Hold head entry 0 until sibling producer parks on windowWaiters, then trigger exact race!
        await new Promise((resolve, reject) => {
          const onAb = () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            reject(e);
          };
          if (init?.signal?.aborted) return onAb();
          init?.signal?.addEventListener("abort", onAb, { once: true });
          releaseHead = () => {
            init?.signal?.removeEventListener("abort", onAb);
            headDone = true;
            resolve();
          };
        });
        return new Response(new Uint8Array(1024).fill(2), {
          status: 200,
          headers: { "Content-Length": "1024" },
        });
      }

      // Non-head entries in window_full_abort: stream 2 MiB chunks quickly to fill windowWaiters
      nonHeadReadyCount += 1;
      const body = new Uint8Array(2 * 1024 * 1024).fill(7);
      return new Response(makeChunkedStream(body, 512 * 1024), {
        status: 200,
        headers: { "Content-Length": String(body.byteLength) },
      });
    };

    const runPromise = batchZipDownloadMod.executeBatchZip({
      taskId: `r3-zip-${scenario}`,
      spec: {
        kind: "batch_zip",
        apiOrigin: "https://snap.dokitool.com",
        routes: [],
        filename: "abort-test.zip",
        mimeType: "application/zip",
        zipEntries: entries,
      },
      signal: abortCtrl.signal,
      fetchFn,
      openOpfsSink: opener.openOpfsSink,
      reportProgress,
      handoffSinkAndWaitRelease: async () => {
        throw new Error("should not reach handoff on abort");
      },
      concurrency: 4,
      maxWindowBytes: 4 * 1024 * 1024, // 4 MiB window so window_full_abort saturates deterministically
    });

    // Wait until target waiters are genuinely parked, then fire the exact abort race!
    await new Promise((r) => setTimeout(r, 25));
    if (scenario === "direct_barrier_abort") {
      // Exact Producer-deadlock interleaving: release Head (Producer #1 finishes, wakes consumerWaiters),
      // then abort IMMEDIATELY in the same microtask before Consumer resumes while Producer #2 is on windowWaiters!
      assert.ok(releaseHead, "expected head entry 0 to be held");
      releaseHead();
      queueMicrotask(() => abortCtrl.abort());
    } else if (scenario === "window_full_abort") {
      assert.ok(nonHeadReadyCount >= 2, "expected non-head producers to saturate window");
      abortCtrl.abort();
    } else {
      abortCtrl.abort();
    }

    await withTimeout(
      assert.rejects(
        () => runPromise,
        (err) => err?.code === "USER_CANCELLED" && err?.cancelled === true,
      ),
      800,
      `executeBatchZip/${scenario}`,
    );
    assert.equal(opfs.files.size, 0, `[batchZip/${scenario}] OPFS temp file leaked!`);
    assert.equal(opener.activeOpfsNames.size, 0, `[batchZip/${scenario}] activeOpfsNames leaked!`);
    assert.ok(webLocks.locksAcquired > 0, `[batchZip/${scenario}] expected WebLock to be acquired!`);
    assert.equal(webLocks.heldLocks.size, 0, `[batchZip/${scenario}] WebLock leaked!`);
    if (scenario === "direct_barrier_abort") {
      assert.equal(headDone, true);
    }
  };

  const runSegmentsAbortScenario = async (scenario) => {
    const opfs = createInstrumentedMockOpfs();
    const webLocks = createTrackedWebLocks();
    const opener = opfsSinkMod.createOpfsSinkOpener({
      opfsStorage: opfs.storage,
      webLocks,
      nowFn: () => 1_700_000_002_000,
    });
    const abortCtrl = new AbortController();
    const reportProgress = () => {};

    let releaseHead = null;
    let nonHeadReadyCount = 0;

    const segments =
      scenario === "direct_barrier_abort"
        ? [
            { url: "https://v.douyinvod.com/r3/seg0.ts" },
            {
              url: "https://v.douyinvod.com/r3/seg1-big.ts",
              length: 10 * 1024 * 1024, // >= 8 MiB direct_barrier -> parks Producer #2 on windowWaiters!
            },
            { url: "https://v.douyinvod.com/r3/seg2.ts" }, // >= 3 segments ensures concurrent pipeline (segments.length > 2)
          ]
        : scenario === "window_full_abort"
          ? [
              { url: "https://v.douyinvod.com/r3/seg0.ts" },
              ...Array.from({ length: 5 }, (_, i) => ({
                url: `https://v.douyinvod.com/r3/seg${i + 1}.ts`,
              })),
            ]
          : [
              // >= 3 segments ensures concurrent pipeline so Consumer writes seg0 and parks on consumerWaiters for seg1
              { url: "https://v.douyinvod.com/r3/seg0.ts" },
              { url: "https://v.douyinvod.com/r3/seg1.ts" },
              { url: "https://v.douyinvod.com/r3/seg2.ts" },
            ];

    const fetchFn = async (rawUrl, init) => {
      const url = String(rawUrl);
      if (scenario === "consumer_parked_abort") {
        if (url.endsWith("/seg0.ts")) {
          return new Response(new Uint8Array(1024).fill(3), {
            status: 200,
            headers: { "Content-Length": "1024" },
          });
        }
        await new Promise((_res, rej) => {
          const onAb = () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            rej(e);
          };
          if (init?.signal?.aborted) return onAb();
          init?.signal?.addEventListener("abort", onAb, { once: true });
        });
      }

      if (url.endsWith("/seg0.ts")) {
        await new Promise((resolve, reject) => {
          const onAb = () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            reject(e);
          };
          if (init?.signal?.aborted) return onAb();
          init?.signal?.addEventListener("abort", onAb, { once: true });
          releaseHead = () => {
            init?.signal?.removeEventListener("abort", onAb);
            resolve();
          };
        });
        return new Response(new Uint8Array(1024).fill(4), {
          status: 200,
          headers: { "Content-Length": "1024" },
        });
      }

      nonHeadReadyCount += 1;
      const body = new Uint8Array(2 * 1024 * 1024).fill(9);
      return new Response(makeChunkedStream(body, 512 * 1024), {
        status: 200,
        headers: { "Content-Length": String(body.byteLength) },
      });
    };

    const runPromise = segmentsDownloadMod.executeSegmentsList({
      taskId: `r3-seg-${scenario}`,
      spec: {
        kind: "segments",
        apiOrigin: "https://snap.dokitool.com",
        routes: [],
        filename: "abort-test.ts",
        mimeType: "video/mp2t",
        segments,
      },
      segments,
      signal: abortCtrl.signal,
      fetchFn,
      openOpfsSink: opener.openOpfsSink,
      reportProgress,
      handoffSinkAndWaitRelease: async () => {
        throw new Error("should not reach handoff on abort");
      },
      concurrency: 4,
      maxWindowBytes: 4 * 1024 * 1024,
    });

    await new Promise((r) => setTimeout(r, 25));
    if (scenario === "direct_barrier_abort") {
      assert.ok(releaseHead, "expected head seg0 to be held");
      releaseHead();
      queueMicrotask(() => abortCtrl.abort());
    } else if (scenario === "window_full_abort") {
      assert.ok(nonHeadReadyCount >= 2, "expected non-head segment producers to saturate window");
      abortCtrl.abort();
    } else {
      abortCtrl.abort();
    }

    await withTimeout(
      assert.rejects(
        () => runPromise,
        (err) => err?.code === "USER_CANCELLED" && err?.cancelled === true,
      ),
      800,
      `executeSegmentsList/${scenario}`,
    );
    assert.equal(opfs.files.size, 0, `[segments/${scenario}] OPFS temp file leaked!`);
    assert.equal(opener.activeOpfsNames.size, 0, `[segments/${scenario}] activeOpfsNames leaked!`);
    assert.ok(webLocks.locksAcquired > 0, `[segments/${scenario}] expected WebLock to be acquired!`);
    assert.equal(webLocks.heldLocks.size, 0, `[segments/${scenario}] WebLock leaked!`);
  };

  for (const s of ["direct_barrier_abort", "window_full_abort", "consumer_parked_abort"]) {
    await runBatchZipAbortScenario(s);
    await runSegmentsAbortScenario(s);
  }
});
