import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { createStreamingStoreZipWriter } from "../src/core/zip/streamingStoreZip.ts";
import {
  WEB_ZIP_COALESCE_BUFFER_BYTES,
  createCoalescedOpfsZipSink,
  createMemoryBlobZipSink,
  openWebZipSink,
} from "../src/core/zip/webOpfsZipSink.ts";
import { createArchiveController } from "../src/composables/download/archive.ts";
import { getDownloadTarget } from "../src/utils/mediaContract.ts";

function makeFakeOpfsStorage({ failMode = null, quota = 2 * 1024 * 1024 * 1024, usage = 0 } = {}) {
  const files = new Map();
  const writeOps = [];
  const truncateOps = [];
  const removed = [];

  const rootDir = {
    async getFileHandle(name, opts) {
      if (failMode === "getFileHandle") {
        throw new DOMException("Incognito denied", "SecurityError");
      }
      if (!files.has(name) && opts?.create) {
        files.set(name, new Uint8Array(0));
      }
      if (!files.has(name)) {
        throw new Error(`NotFound: ${name}`);
      }
      return {
        async createWritable() {
          if (failMode === "createWritable") {
            throw new DOMException("Not allowed", "NotAllowedError");
          }
          let buf = new Uint8Array(files.get(name));
          let closed = false;
          const ensureLen = (len) => {
            if (len <= buf.byteLength) return;
            const next = new Uint8Array(len);
            next.set(buf);
            buf = next;
          };
          return {
            async write(arg) {
              if (closed) throw new Error("writable closed");
              if (arg instanceof Uint8Array) {
                const pos = buf.byteLength;
                ensureLen(pos + arg.byteLength);
                buf.set(arg, pos);
                writeOps.push({ position: pos, bytes: arg.byteLength });
              } else if (arg?.type === "write") {
                ensureLen(arg.position + arg.data.byteLength);
                buf.set(arg.data, arg.position);
                writeOps.push({ position: arg.position, bytes: arg.data.byteLength });
              } else if (arg?.type === "truncate") {
                buf = buf.slice(0, arg.size);
                truncateOps.push(arg.size);
              }
            },
            async truncate(size) {
              if (closed) throw new Error("writable closed");
              buf = buf.slice(0, size);
              truncateOps.push(size);
            },
            async close() {
              closed = true;
              files.set(name, buf);
            },
            async abort() {
              closed = true;
            },
          };
        },
        async getFile() {
          const data = files.get(name) ?? new Uint8Array(0);
          return new File([data], name, { type: "application/zip" });
        },
      };
    },
    async removeEntry(name) {
      removed.push(name);
      files.delete(name);
    },
    async *entries() {
      for (const [k, v] of files.entries()) {
        yield [k, v];
      }
    },
  };

  return {
    files,
    writeOps,
    truncateOps,
    removed,
    storage: {
      async estimate() {
        return { quota, usage };
      },
      async getDirectory() {
        if (failMode === "getDirectory") {
          throw new DOMException("Incognito OPFS blocked", "SecurityError");
        }
        return rootDir;
      },
    },
  };
}

test("B4 WebOpfsZipSink: 2 MiB coalescing patches <2 MiB headers in RAM, flushes >2 MiB cleanly, handles truncate & cleanup, and passes JSZip + Python zipfile", async () => {
  const fake = makeFakeOpfsStorage();
  const sink = await openWebZipSink({
    storage: fake.storage,
    knownEstimatedBytes: 4 * 1024 * 1024,
    coalesceBytes: WEB_ZIP_COALESCE_BUFFER_BYTES,
  });
  assert.equal(sink.storageMode, "opfs");
  const writer = createStreamingStoreZipWriter(sink, { now: () => Date.UTC(2026, 11, 4, 12, 0, 0) });
  assert.equal(writer.supportsRollback, true);

  // 1) Write 10 small entries (100 KiB each = 1 MiB < 2 MiB): all local header patches stay in RAM -> 0 OPFS writes until >2 MiB or close!
  const expected = new Map();
  for (let i = 0; i < 10; i++) {
    const payload = new Uint8Array(100 * 1024);
    payload.fill((i + 17) & 0xff);
    const name = await writer.beginEntry(`small_${String(i).padStart(2, "0")}.bin`);
    await writer.writeChunk(payload);
    await writer.finishEntry();
    expected.set(name, payload);
  }
  assert.equal(fake.writeOps.length, 0, "all 10 small entries + in-RAM CRC header patches must fit inside 2 MiB buffer with 0 OPFS IPCs");

  // 2) Rollback an aborted entry inside RAM buffer (0 truncate IPCs!)
  await writer.beginEntry("aborted_inside_buf.bin");
  await writer.writeChunk(new Uint8Array(4096).fill(0xaa));
  await writer.rollbackEntry();
  assert.equal(fake.truncateOps.length, 0, "rollback inside unflushed staging buffer must not issue OPFS truncate");

  // 3) Write a 2.5 MiB entry (> 2 MiB -> flushes to OPFS, then patches local header at flushed offset)
  const big = new Uint8Array(2.5 * 1024 * 1024);
  for (let i = 0; i < big.byteLength; i += 4096) big[i] = (i >>> 12) & 0xff;
  await writer.beginEntry("large_video.mp4");
  for (let off = 0; off < big.byteLength; off += 256 * 1024) {
    await writer.writeChunk(big.subarray(off, Math.min(big.byteLength, off + 256 * 1024)));
  }
  await writer.finishEntry();
  expected.set("large_video.mp4", big);

  // 4) Rollback an entry that spans past a flush (issues real OPFS truncate)
  await writer.beginEntry("aborted_flushed.bin");
  await writer.writeChunk(new Uint8Array(2.2 * 1024 * 1024).fill(0x55));
  await writer.rollbackEntry();
  assert.ok(fake.truncateOps.length >= 1, "rollback past flushed boundary must truncate OPFS file");

  // 5) Duplicate filename dedup
  const dupName = await writer.beginEntry("small_00.bin");
  assert.equal(dupName, "small_00 (2).bin");
  const dupBytes = new TextEncoder().encode("deduped-ok");
  await writer.writeChunk(dupBytes);
  await writer.finishEntry();
  expected.set(dupName, dupBytes);

  const fin = await writer.finalize();
  assert.equal(fin.entryCount, 12);
  const blob = await sink.closeAndGetBlob();
  const zipBytes = new Uint8Array(await blob.arrayBuffer());

  // Verify with JSZip
  const loaded = await JSZip.loadAsync(zipBytes);
  assert.equal(Object.keys(loaded.files).length, 12);
  for (const [name, exp] of expected.entries()) {
    const actual = await loaded.file(name).async("uint8array");
    assert.equal(actual.byteLength, exp.byteLength, `length mismatch for ${name}`);
    assert.equal(actual[0], exp[0], `head byte mismatch for ${name}`);
    assert.equal(actual[actual.byteLength - 1], exp[exp.byteLength - 1], `tail byte mismatch for ${name}`);
  }

  // Verify with Python stdlib zipfile.ZipFile.testzip()
  const tmpFile = path.join(os.tmpdir(), `dokitool-b4-zip-${Date.now()}.zip`);
  try {
    fs.writeFileSync(tmpFile, zipBytes);
    const pyOut = execFileSync(
      "python3",
      ["-B", "-c", `import zipfile, sys; z = zipfile.ZipFile(sys.argv[1]); bad = z.testzip(); assert bad is None, bad; print(len(z.namelist()))`, tmpFile],
      { encoding: "utf8" },
    ).trim();
    assert.equal(pyOut, "12");
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }

  // Cleanup removes temp file from OPFS
  sink.scheduleCleanupAfterDownload(0);
  assert.equal(fake.files.size, 0);
  assert.equal(fake.removed.length, 1);
});

test("B4 WebOpfsZipSink: seamless fallback to append-only Blob(parts) on SecurityError, NotAllowedError, low quota, or missing OPFS", async () => {
  for (const scenario of [
    { name: "missing-opfs", storage: null },
    { name: "incognito-getDirectory", storage: makeFakeOpfsStorage({ failMode: "getDirectory" }).storage },
    { name: "incognito-getFileHandle", storage: makeFakeOpfsStorage({ failMode: "getFileHandle" }).storage },
    { name: "incognito-createWritable", storage: makeFakeOpfsStorage({ failMode: "createWritable" }).storage },
    { name: "low-quota", storage: makeFakeOpfsStorage({ quota: 20 * 1024 * 1024, usage: 10 * 1024 * 1024 }).storage, knownEstimatedBytes: 15 * 1024 * 1024 },
  ]) {
    const sink = await openWebZipSink({
      storage: scenario.storage,
      knownEstimatedBytes: scenario.knownEstimatedBytes ?? 0,
    });
    assert.equal(sink.storageMode, "memory-blob", `${scenario.name} must fall back to memory-blob`);
    const writer = createStreamingStoreZipWriter(sink);
    assert.equal(writer.supportsRollback, false);
    await writer.beginEntry("001_incognito.txt");
    await writer.writeChunk(new TextEncoder().encode(`fallback:${scenario.name}`));
    await writer.finishEntry();
    await writer.finalize();
    const blob = await sink.closeAndGetBlob();
    const parsed = await JSZip.loadAsync(await blob.arrayBuffer());
    assert.equal(await parsed.file("001_incognito.txt").async("string"), `fallback:${scenario.name}`);
    await sink.cleanup();
  }
});

test("B4 archiveItems producer-consumer pipeline: 6-way concurrency speedup, strict 0..N-1 ordering under jitter, OPFS cleanup on abort", async () => {
  const API_CTX = { apiOrigin: "https://snap.dokitool.com" };
  const origFetch = globalThis.fetch;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  const origDoc = globalThis.document;
  const origNav = globalThis.navigator;

  const fakeOpfs = makeFakeOpfsStorage();
  const capturedBlobs = [];
  let activeFetches = 0;
  let peakFetches = 0;

  try {
    Object.defineProperty(globalThis, "navigator", {
      value: { storage: fakeOpfs.storage },
      configurable: true,
    });
    URL.createObjectURL = (blob) => {
      capturedBlobs.push(blob);
      return `blob:mock-${capturedBlobs.length}`;
    };
    URL.revokeObjectURL = () => {};
    globalThis.document = {
      body: { appendChild: () => {}, removeChild: () => {} },
      createElement: () => ({ style: {}, click: () => {}, remove: () => {} }),
    };

    // 18 images with out-of-order jitter (later items finish faster) -> verifies concurrency >= 4 & strict 0..17 order!
    const count = 18;
    globalThis.fetch = async (url) => {
      activeFetches += 1;
      peakFetches = Math.max(peakFetches, activeFetches);
      const m = /img-(\d+)\.jpg/.exec(String(url));
      const idx = m ? Number(m[1]) : 0;
      const delayMs = 20 + ((count - idx) % 6) * 8;
      await new Promise((r) => setTimeout(r, delayMs));
      activeFetches -= 1;
      const payload = new Uint8Array(64 * 1024);
      payload[0] = idx;
      payload[payload.byteLength - 1] = (idx ^ 0x5a) & 0xff;
      return new Response(payload, {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          "content-length": String(payload.byteLength),
        },
      });
    };

    const items = Array.from({ length: count }, (_, i) => ({
      id: `item-${i}`,
      index: i + 1,
      type: "image",
      state: "ready",
      default: { variant_id: "orig", source_id: "s1", url: `https://media.example.test/img-${i}.jpg` },
      variants: [{
        id: "orig",
        label: "原图",
        state: "ready",
        metadata: { extension: "jpg", mime_type: "image/jpeg" },
        delivery: { kind: "file", sources: [{ id: "s1", url: `https://media.example.test/img-${i}.jpg`, size_bytes: 64 * 1024 }] },
      }],
    }));
    const downloads = [];
    const videoStore = {
      resultData: { platform: "xiaohongshu", title: "Album18", items },
      downloads,
      addDownload: (entry) => {
        const rec = { id: downloads.length + 1, ...entry };
        downloads.push(rec);
        return rec.id;
      },
      updateDownload: (id, patch) => {
        Object.assign(downloads.find((d) => d.id === id), patch);
      },
    };
    const ctrl = createArchiveController({
      videoStore,
      showToast: () => {},
      apiContext: API_CTX,
      archiveRetries: new Map(),
      ownsTask: () => true,
      monitorTransfer: () => ({ receive: () => {}, finish: () => {} }),
      snapshotTarget: (s, item) => getDownloadTarget(item, s.choice ?? null, API_CTX),
      preparedSnapshot: (s, item) => ({ ...s, item }),
      resolvedTarget: async (snap) => ({ item: snap.item, target: getDownloadTarget(snap.item, null, API_CTX) }),
    });

    const t0 = performance.now();
    await ctrl.archiveItems(
      items.map((item, i) => ({ item, choice: null, version: 1, total: count, selectionKey: `k-${i}` })),
      "album18.zip",
    );
    const elapsedMs = performance.now() - t0;

    assert.equal(downloads[0].status, "completed");
    assert.ok(peakFetches >= 4 && peakFetches <= 6, `expected bounded 4..6 concurrent fetches, got peak=${peakFetches}`);
    assert.ok(elapsedMs < 500, `18 concurrent fetches should complete well below serial (~720ms), got ${elapsedMs.toFixed(1)}ms`);
    assert.equal(capturedBlobs.length, 1);

    const parsedZip = await JSZip.loadAsync(await capturedBlobs[0].arrayBuffer());
    const entryNames = Object.keys(parsedZip.files);
    assert.equal(entryNames.length, count);
    // Strict deterministic 001_..018_ archive order despite out-of-order network responses!
    for (let i = 0; i < count; i++) {
      const expectedPrefix = `${String(i + 1).padStart(3, "0")}_`;
      assert.ok(entryNames[i].startsWith(expectedPrefix), `entry ${i} (${entryNames[i]}) must start with ${expectedPrefix}`);
      const bytes = await parsedZip.file(entryNames[i]).async("uint8array");
      assert.equal(bytes[0], i);
      assert.equal(bytes[bytes.byteLength - 1], (i ^ 0x5a) & 0xff);
    }

    // Abort mid-download cleans up OPFS temp file immediately (zero orphaned files)
    const fakeAbortOpfs = makeFakeOpfsStorage();
    Object.defineProperty(globalThis, "navigator", {
      value: { storage: fakeAbortOpfs.storage },
      configurable: true,
    });
    let releaseFirst;
    globalThis.fetch = async (_url, init) =>
      new Promise((_resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (init?.signal?.aborted) return onAbort();
        init?.signal?.addEventListener("abort", onAbort, { once: true });
        releaseFirst = () => {};
      });
    const downloadsAbort = [];
    const storeAbort = {
      resultData: { platform: "xiaohongshu", title: "AbortTest", items: items.slice(0, 4) },
      downloads: downloadsAbort,
      addDownload: (entry) => {
        const rec = { id: downloadsAbort.length + 1, ...entry };
        downloadsAbort.push(rec);
        return rec.id;
      },
      updateDownload: (id, patch) => {
        Object.assign(downloadsAbort.find((d) => d.id === id), patch);
      },
    };
    const ctrlAbort = createArchiveController({
      videoStore: storeAbort,
      showToast: () => {},
      apiContext: API_CTX,
      archiveRetries: new Map(),
      ownsTask: () => true,
      monitorTransfer: () => ({ receive: () => {}, finish: () => {} }),
      snapshotTarget: (s, item) => getDownloadTarget(item, s.choice ?? null, API_CTX),
      preparedSnapshot: (s, item) => ({ ...s, item }),
      resolvedTarget: async (snap) => ({ item: snap.item, target: getDownloadTarget(snap.item, null, API_CTX) }),
    });
    const runP = ctrlAbort.archiveItems(
      items.slice(0, 4).map((item, i) => ({ item, choice: null, version: 1, total: 4, selectionKey: `a-${i}` })),
      "abort.zip",
    );
    for (let tries = 0; tries < 50 && !releaseFirst; tries++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    downloadsAbort[0].abortController.abort();
    await runP;
    assert.equal(downloadsAbort[0].status, "cancelled");
    assert.equal(fakeAbortOpfs.files.size, 0, "aborted OPFS ZIP temp file must be deleted immediately");
  } finally {
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
    globalThis.document = origDoc;
    Object.defineProperty(globalThis, "navigator", { value: origNav, configurable: true });
  }
});
