import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as vue from "vue";
import { renderToString } from "vue/server-renderer";
import JSZip from "jszip";
import * as mediabunny from "mediabunny";
import {
  loadExtensionFlowModules,
  createMockOpfs,
  createTrackedUrlApi,
  createMockMv3Environment,
  createSyntheticDashTrackBuffers,
  makeDeterministicPayload,
  parseTestRangeHeader,
  makeTestOpfsSink,
} from "./helpers/extensionDownloadFlowHarness.mjs";
import { loadSfc } from "./helpers/loadSfc.mjs";

let protocol;
let storage;
let dashMuxSpecMod;
let opfsStreamTransferMod;
let dashMuxDownloadMod;
let dashMuxEngineMod;
let extensionDownloadMod;
let streamingStoreZipMod;
let backgroundMod;
let DownloadCard;

before(async () => {
  ({
    protocol,
    storage,
    dashMuxSpecMod,
    opfsStreamTransferMod,
    dashMuxDownloadMod,
    dashMuxEngineMod,
    extensionDownloadMod,
    backgroundMod,
  } = await loadExtensionFlowModules());
  streamingStoreZipMod = await import("../src/extension/streamingStoreZip.ts");
  DownloadCard = await loadSfc(
    new URL("../src/components/DownloadCard.vue", import.meta.url),
  );
});

beforeEach(() => {
  storage.resetInMemoryExtensionStorage();
});

function verifyZipWithPython(zipBytes, expectedEntries) {
  const py = `
import base64, io, json, sys, zipfile
payload = json.loads(sys.stdin.read())
raw = base64.b64decode(payload["b64"])
with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
    bad = zf.testzip()
    if bad is not None:
        raise SystemExit(f"testzip failed on {bad}")
    out = {}
    for info in zf.infolist():
        out[info.filename] = {
            "compress_type": info.compress_type,
            "data_b64": base64.b64encode(zf.read(info.filename)).decode("ascii"),
        }
    print(json.dumps(out))
`;
  const stdout = execFileSync("python3", ["-c", py], {
    input: JSON.stringify({ b64: Buffer.from(zipBytes).toString("base64") }),
    encoding: "utf8",
  });
  const parsed = JSON.parse(stdout);
  assert.deepEqual(
    Object.keys(parsed).sort(),
    Object.keys(expectedEntries).sort(),
  );
  for (const [name, expectedBuf] of Object.entries(expectedEntries)) {
    assert.equal(parsed[name].compress_type, 0, `${name} must use STORE (method 0)`);
    assert.deepEqual(
      Buffer.from(parsed[name].data_b64, "base64"),
      Buffer.from(expectedBuf),
      `${name} content must be byte-identical`,
    );
  }
}

function makeInMemorySeekableSink() {
  let buf = new Uint8Array(0);
  let cursor = 0;
  const ensureSize = (size) => {
    if (size <= buf.byteLength) return;
    const next = new Uint8Array(size);
    next.set(buf);
    buf = next;
  };
  return {
    async write(chunk) {
      ensureSize(cursor + chunk.byteLength);
      buf.set(chunk, cursor);
      cursor += chunk.byteLength;
    },
    async writeAt(position, chunk) {
      ensureSize(position + chunk.byteLength);
      buf.set(chunk, position);
    },
    async truncate(size) {
      buf = buf.slice(0, size);
      if (cursor > size) cursor = size;
    },
    async close() {},
    getBytes() {
      return buf.slice();
    },
  };
}

test("U-01: Bilibili DASH bitrate estimation + dual-track honest progress never spikes to 80% or regresses when audio finishes before video", async () => {
  const { videoBytes, audioBytes } = await createSyntheticDashTrackBuffers();
  const variant = {
    id: "dash-80-avc",
    state: "ready",
    label: "1080P 高清",
    metadata: {
      width: 1920,
      height: 1080,
      video_codec: "avc1.640028",
      audio_codec: "mp4a.40.2",
      video_bitrate_bps: 4_000_000,
      audio_bitrate_bps: 128_000,
    },
    delivery: {
      kind: "mux",
      output: { container: "mp4", extension: "mp4", mime_type: "video/mp4" },
      resources: [
        {
          id: "vid",
          role: "video",
          metadata: { video_bitrate_bps: 4_000_000 },
          delivery: {
            kind: "file",
            sources: [{ url: "https://upos-sz-mirrorcos.bilivideo.com/v1.m4s" }],
          },
        },
        {
          id: "aud",
          role: "audio",
          metadata: { audio_bitrate_bps: 128_000 },
          delivery: {
            kind: "file",
            sources: [{ url: "https://upos-sz-mirrorcos.bilivideo.com/a1.m4s" }],
          },
        },
      ],
    },
  };

  // Exact sizes omitted, item.duration_ms supplied (real Bilibili API shape)
  const extracted = dashMuxSpecMod.extractDashMuxSpec(
    variant,
    { apiOrigin: "https://snap.dokitool.com" },
    { itemDurationMs: 600_000 },
  );
  assert.ok(extracted);
  assert.equal(extracted.videoSize, undefined, "must not fabricate exact videoSize");
  assert.equal(extracted.audioSize, undefined, "must not fabricate exact audioSize");
  assert.equal(extracted.estimatedVideoSize, 300_000_000);
  assert.equal(extracted.estimatedAudioSize, 9_600_000);

  // Reproduce the exact 80% -> 4% bug timing via real executeOffscreenDownloadExecutor:
  // audio completes immediately while video waits before returning its 206 response.
  const opfs = createMockOpfs();
  const urlApi = createTrackedUrlApi();
  const progressEvents = [];
  const errors = [];
  const handoffs = [];
  let releaseVideo;
  const videoGate = new Promise((res) => {
    releaseVideo = res;
  });
  let audioDoneSeen = false;

  const mockFetch = async (url, init = {}) => {
    const isAudio = String(url).includes("/a1.m4s");
    const data = isAudio ? audioBytes : videoBytes;
    if (!isAudio) {
      await videoGate;
    }
    const range = parseTestRangeHeader(init.headers?.Range, data.byteLength);
    const slice = range ? data.subarray(range.start, range.end + 1) : data;
    const headers = new Headers({
      "Content-Type": isAudio ? "audio/mp4" : "video/mp4",
      "Content-Length": String(slice.byteLength),
      ...(range
        ? { "Content-Range": `bytes ${range.start}-${range.end}/${data.byteLength}` }
        : {}),
    });
    const res = new Response(slice, { status: range ? 206 : 200, headers });
    if (isAudio) {
      setTimeout(() => {
        audioDoneSeen = true;
        releaseVideo();
      }, 25);
    }
    return res;
  };

  let executor;
  executor = extensionDownloadMod.createOffscreenDownloadExecutor({
    fetchImpl: mockFetch,
    opfsStorage: opfs.storage,
    webLocks: opfs.locks,
    urlApi,
    progressThrottleMs: 0,
    mediabunnyImpl: mediabunny,
    onProgress(msg) {
      progressEvents.push({ ...msg });
    },
    onError(msg) {
      errors.push(msg);
    },
    async handoffBlobDownload(msg) {
      handoffs.push(msg);
      setTimeout(() => {
        executor.releaseBlob({
          taskId: msg.taskId,
          blobUrl: msg.blobUrl,
          opfsTempName: msg.opfsTempName,
        });
      }, 0);
      return { chromeDownloadId: 301 };
    },
  });

  try {
    executor.startTask("u01-bili", {
      kind: "dash_mux",
      apiOrigin: "https://snap.dokitool.com",
      routes: extracted.videoRoutes,
      filename: "bili-1080p.mp4",
      mimeType: "video/mp4",
      dashMux: {
        ...extracted,
        estimatedVideoSize: videoBytes.byteLength * 20,
        estimatedAudioSize: audioBytes.byteLength,
      },
    });
    await executor.waitForIdle();
    assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
    assert.equal(audioDoneSeen, true);
    assert.equal(handoffs.length, 1);
    assert.ok(progressEvents.length >= 3);

    // Monotonic invariant: progress NEVER regresses even by 1%
    for (let i = 1; i < progressEvents.length; i++) {
      assert.ok(
        progressEvents[i].percent >= progressEvents[i - 1].percent,
        `progress regressed from ${progressEvents[i - 1].percent}% (${progressEvents[i - 1].statusText}) to ${progressEvents[i].percent}% (${progressEvents[i].statusText})`,
      );
    }

    // Audio finished while video hadn't started -> MUST report audio-done dual-track copy and stay far below 80%
    const audioDoneEvents = progressEvents.filter(
      (ev) => ev.statusText === dashMuxEngineMod.DASH_STATUS_AUDIO_DONE_VIDEO_DOWNLOADING,
    );
    assert.ok(
      audioDoneEvents.length >= 1,
      `expected "${dashMuxEngineMod.DASH_STATUS_AUDIO_DONE_VIDEO_DOWNLOADING}", saw: ${progressEvents.map((e) => e.statusText).join(" | ")}`,
    );
    assert.ok(
      audioDoneEvents[0].percent <= 15,
      `when only audio completed, percent must stay small (got ${audioDoneEvents[0].percent}%)`,
    );
    assert.equal(
      audioDoneEvents[0].total,
      0,
      "must not display audio-only byte size as total before video size is confirmed",
    );

    // Once video confirmed, exact total appears and transitions to muxing
    assert.ok(
      progressEvents.some(
        (ev) => ev.total === videoBytes.byteLength + audioBytes.byteLength,
      ),
      "exact combined total must be reported once both tracks confirm Content-Range",
    );
    assert.ok(
      progressEvents.some(
        (ev) => ev.statusText === dashMuxEngineMod.DASH_STATUS_MUXING,
      ),
      "must report lossless muxing status",
    );
  } finally {
    executor.dispose();
  }
});

test("U-01 worst-case (zero metadata) caps audio-only progress at <=10%, reports video-done-first copy, and guards BufferTarget memory limit", async () => {
  const { videoBytes, audioBytes } = await createSyntheticDashTrackBuffers();

  // (a) Zero metadata: audio finishes before video responds
  {
    const opfs = createMockOpfs();
    const urlApi = createTrackedUrlApi();
    const events = [];
    const errors = [];
    let releaseVideo;
    const videoGate = new Promise((r) => {
      releaseVideo = r;
    });
    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: async (url) => {
        const isAudio = String(url).includes("/a-zero.m4s");
        if (!isAudio) await videoGate;
        const data = isAudio ? audioBytes : videoBytes;
        if (isAudio) setTimeout(() => releaseVideo(), 20);
        return new Response(data, {
          status: 200,
          headers: { "Content-Length": String(data.byteLength) },
        });
      },
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      progressThrottleMs: 0,
      mediabunnyImpl: mediabunny,
      onProgress: (ev) => events.push({ ...ev }),
      onError: (e) => errors.push(e),
      handoffBlobDownload: async (msg) => {
        setTimeout(() => executor.releaseBlob(msg), 0);
        return { chromeDownloadId: 302 };
      },
    });
    try {
      executor.startTask("u01-zero-meta", {
        kind: "dash_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: ["https://upos-sz-mirrorcos.bilivideo.com/v-zero.m4s"],
        filename: "zero.mp4",
        mimeType: "video/mp4",
        dashMux: {
          videoRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/v-zero.m4s"],
          audioRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/a-zero.m4s"],
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 0);
      const audioOnlyEvent = events.find(
        (e) => e.statusText === dashMuxEngineMod.DASH_STATUS_AUDIO_DONE_VIDEO_DOWNLOADING,
      );
      assert.ok(audioOnlyEvent);
      assert.ok(audioOnlyEvent.percent <= 10, `expected <=10%, got ${audioOnlyEvent.percent}`);
      for (let i = 1; i < events.length; i++) {
        assert.ok(events[i].percent >= events[i - 1].percent);
      }
    } finally {
      executor.dispose();
    }
  }

  // (b) Video-done-first branch
  {
    const opfs = createMockOpfs();
    const urlApi = createTrackedUrlApi();
    const events = [];
    const errors = [];
    let releaseAudio;
    const audioGate = new Promise((r) => {
      releaseAudio = r;
    });
    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: async (url) => {
        const isVideo = String(url).includes("/v-first.m4s");
        if (!isVideo) await audioGate;
        const data = isVideo ? videoBytes : audioBytes;
        if (isVideo) setTimeout(() => releaseAudio(), 20);
        return new Response(data, {
          status: 200,
          headers: { "Content-Length": String(data.byteLength) },
        });
      },
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      progressThrottleMs: 0,
      mediabunnyImpl: mediabunny,
      onProgress: (ev) => events.push({ ...ev }),
      onError: (e) => errors.push(e),
      handoffBlobDownload: async (msg) => {
        setTimeout(() => executor.releaseBlob(msg), 0);
        return { chromeDownloadId: 303 };
      },
    });
    try {
      executor.startTask("u01-video-first", {
        kind: "dash_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: ["https://upos-sz-mirrorcos.bilivideo.com/v-first.m4s"],
        filename: "vfirst.mp4",
        mimeType: "video/mp4",
        dashMux: {
          videoRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/v-first.m4s"],
          audioRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/a-first.m4s"],
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 0);
      assert.ok(
        events.some(
          (e) => e.statusText === dashMuxEngineMod.DASH_STATUS_VIDEO_DONE_AUDIO_DOWNLOADING,
        ),
        "must report video-done-audio-downloading when video finishes first",
      );
    } finally {
      executor.dispose();
    }
  }

  // (c) BufferTarget memory OOM guard when OPFS is unavailable
  {
    const opfs = createMockOpfs();
    const openSink = makeTestOpfsSink(opfs);
    await assert.rejects(
      () =>
        dashMuxEngineMod.runDashMuxToOpfs({
          taskId: "u01-oom-guard",
          spec: {
            videoRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/v-oom.m4s"],
            audioRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/a-oom.m4s"],
            outputContainer: "mp4",
          },
          signal: new AbortController().signal,
          mediabunnyModule: mediabunny,
          maxBufferTargetBytes: 1024, // smaller than video + audio
          openOpfsSink: async () => {
            const sink = await openSink("u01-oom-out", "video/mp4", "out");
            return { ...sink, rawWritable: undefined }; // force BufferTarget fallback
          },
          fetchTrackToOpfs: async ({ role }) => {
            const bytes = role === "audio" ? audioBytes : videoBytes;
            const sink = await openSink("u01-oom", "video/mp4", role);
            await sink.write(bytes);
            const blob = await sink.closeAndGetBlob();
            return {
              blob,
              byteLength: bytes.byteLength,
              tempName: sink.tempName,
              cleanup: sink.cleanup,
            };
          },
        }),
      (err) => err?.code === "MUX_TOO_LARGE_FOR_MEMORY",
    );
  }
});

test("P1-1: DASH quota preflight uses bitrate estimates and mid-flight onTracksTotalResolved aborts early with 0 OPFS residue", async () => {
  // 1) Preflight uses estimatedVideoSize + estimatedAudioSize when exact sizes are missing
  const preBytes = dashMuxDownloadMod.computePreDownloadDashQuotaBytes({
    kind: "dash_mux",
    apiOrigin: "https://snap.dokitool.com",
    routes: ["https://upos-sz-mirrorcos.bilivideo.com/v.m4s"],
    filename: "video.mp4",
    mimeType: "video/mp4",
    dashMux: {
      videoRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/v.m4s"],
      audioRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/a.m4s"],
      estimatedVideoSize: 100 * 1024 * 1024,
      estimatedAudioSize: 5 * 1024 * 1024,
      outputContainer: "mp4",
    },
  });
  assert.equal(preBytes, Math.ceil((105 * 1024 * 1024) * 2.15));

  // 2) Mid-flight early abort when neither exact nor estimated sizes existed,
  //    but real Content-Range reveals tracks exceed remaining OPFS quota.
  const chunkBuf = makeDeterministicPayload(64 * 1024, 11);
  const audioBuf = makeDeterministicPayload(16 * 1024, 22);
  const fakeVideoTotal = 60 * 1024 * 1024;
  const fakeAudioTotal = 16 * 1024;
  // 80 MiB quota passes initial 64 MiB unknown-size floor, but fails 60 MiB * 2.15 = 129 MiB mid-flight!
  const opfs = createMockOpfs({ quota: 80 * 1024 * 1024 });
  const urlApi = createTrackedUrlApi();
  const errors = [];
  let videoFetches = 0;

  const executor = extensionDownloadMod.createOffscreenDownloadExecutor({
    fetchImpl: async (url, init = {}) => {
      const isVideo = String(url).includes("v-huge");
      if (isVideo) {
        videoFetches++;
        const range = parseTestRangeHeader(init.headers?.Range, fakeVideoTotal);
        const start = range ? range.start : 0;
        const end = Math.min(
          range ? range.end : start + chunkBuf.byteLength - 1,
          start + chunkBuf.byteLength - 1,
        );
        const slice = chunkBuf.subarray(0, end - start + 1);
        // Slow down chunk 1 slightly if it were ever scheduled so mid-flight abort triggers cleanly
        if (videoFetches > 1) {
          await new Promise((r) => setTimeout(r, 30));
        }
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${start}-${end}/${fakeVideoTotal}`,
          },
        });
      }
      const range = parseTestRangeHeader(init.headers?.Range, fakeAudioTotal);
      const slice = range ? audioBuf.subarray(range.start, range.end + 1) : audioBuf;
      return new Response(slice, {
        status: range ? 206 : 200,
        headers: {
          "Content-Length": String(slice.byteLength),
          ...(range
            ? { "Content-Range": `bytes ${range.start}-${range.end}/${fakeAudioTotal}` }
            : {}),
        },
      });
    },
    opfsStorage: opfs.storage,
    webLocks: opfs.locks,
    urlApi,
    mediabunnyImpl: mediabunny,
    onError: (e) => errors.push(e),
    handoffBlobDownload: async () => {
      throw new Error("must not handoff on mid-flight quota abort");
    },
  });

  try {
    executor.startTask("p1-1-midflight", {
      kind: "dash_mux",
      apiOrigin: "https://snap.dokitool.com",
      routes: ["https://upos-sz-mirrorcos.bilivideo.com/v-huge.m4s"],
      filename: "huge.mp4",
      mimeType: "video/mp4",
      dashMux: {
        videoRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/v-huge.m4s"],
        audioRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/a-huge.m4s"],
        outputContainer: "mp4",
      },
    });
    await executor.waitForIdle();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "OPFS_QUOTA_EXCEEDED");
    assert.ok(
      videoFetches <= 5,
      `mid-flight quota abort must stop early instead of fetching 60 MiB (got ${videoFetches} fetches)`,
    );
    assert.equal(opfs.files.size, 0, "must leave 0 OPFS residue on mid-flight abort");
  } finally {
    executor.dispose();
  }
});

test("P1-2: StreamingStoreZipWriter produces valid STORE ZIPs in both seekable (Mode A + rollback) and Data-Descriptor (Mode B) modes, and executeBatchZip reports honest unknown-size progress", async () => {
  const f1 = makeDeterministicPayload(4096, 1);
  const f2 = makeDeterministicPayload(2500, 2);
  const f3 = makeDeterministicPayload(512, 3);

  // Mode A: seekable sink with writeAt + truncate, duplicate filename disambiguation, UTF-8, and aborted entry rollback
  const sinkA = makeInMemorySeekableSink();
  const writerA = streamingStoreZipMod.createStreamingStoreZipWriter(sinkA);
  assert.equal(writerA.supportsRollback, true);

  await writerA.beginEntry("中文封面.jpg");
  await writerA.writeChunk(f1.subarray(0, 1000));
  await writerA.writeChunk(f1.subarray(1000));
  await writerA.finishEntry();

  // Simulate mid-entry route failure -> rollback -> retry cleanly
  await writerA.beginEntry("clip.mp4");
  await writerA.writeChunk(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  await writerA.rollbackEntry();

  await writerA.beginEntry("clip.mp4");
  await writerA.writeChunk(f2);
  await writerA.finishEntry();

  // Duplicate name should be disambiguated cleanly to clip (2).mp4
  const dedupName = await writerA.beginEntry("clip.mp4");
  assert.equal(dedupName, "clip (2).mp4");
  await writerA.writeChunk(f3);
  await writerA.finishEntry();

  await writerA.finalize();
  const zipBytesA = sinkA.getBytes();

  // Validate with BOTH JSZip and Python zipfile.ZipFile.testzip()
  const loadedA = await JSZip.loadAsync(zipBytesA);
  assert.deepEqual(
    new Uint8Array(await loadedA.file("中文封面.jpg").async("uint8array")),
    f1,
  );
  assert.deepEqual(
    new Uint8Array(await loadedA.file("clip.mp4").async("uint8array")),
    f2,
  );
  assert.deepEqual(
    new Uint8Array(await loadedA.file("clip (2).mp4").async("uint8array")),
    f3,
  );
  verifyZipWithPython(zipBytesA, {
    "中文封面.jpg": f1,
    "clip.mp4": f2,
    "clip (2).mp4": f3,
  });

  // Mode B: append-only sink WITHOUT writeAt/truncate (PKZIP Data Descriptor 0x0808 fallback)
  const modeBChunks = [];
  let modeBLength = 0;
  const appendOnlySink = {
    async write(chunk) {
      const copy = new Uint8Array(chunk.byteLength);
      copy.set(chunk);
      modeBChunks.push(copy);
      modeBLength += copy.byteLength;
    },
    async close() {},
  };
  const writerB = streamingStoreZipMod.createStreamingStoreZipWriter(appendOnlySink);
  assert.equal(writerB.supportsRollback, false);
  await writerB.beginEntry("图集_01.png");
  await writerB.writeChunk(f1);
  await writerB.finishEntry();
  await writerB.beginEntry("sub/视频_02.mp4");
  await writerB.writeChunk(f2);
  await writerB.finishEntry();
  await writerB.finalize();

  const zipBytesB = new Uint8Array(modeBLength);
  let pos = 0;
  for (const c of modeBChunks) {
    zipBytesB.set(c, pos);
    pos += c.byteLength;
  }
  const loadedB = await JSZip.loadAsync(zipBytesB);
  assert.deepEqual(
    new Uint8Array(await loadedB.file("图集_01.png").async("uint8array")),
    f1,
  );
  verifyZipWithPython(zipBytesB, {
    "图集_01.png": f1,
    "sub/视频_02.mp4": f2,
  });

  // executeBatchZip end-to-end with unknown sizes & route failover:
  // 1) never reports loaded === total while incomplete (total must remain 0)
  // 2) rolls back failed route 0 partial chunk and packs clean ZIP from route 1
  const opfs = createMockOpfs();
  const urlApi = createTrackedUrlApi();
  const progressEvents = [];
  const errors = [];
  let handedOffBytes = null;

  let executor;
  executor = extensionDownloadMod.createOffscreenDownloadExecutor({
    fetchImpl: async (url) => {
      if (String(url).includes("bad-partial")) {
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new Uint8Array(16).fill(0xff));
            ctrl.error(new TypeError("network interrupted"));
          },
        });
        return new Response(stream, { status: 200 });
      }
      const payload = String(url).includes("good-01") ? f1 : f2;
      return new Response(payload, { status: 200 });
    },
    opfsStorage: opfs.storage,
    webLocks: opfs.locks,
    urlApi,
    progressThrottleMs: 0,
    onProgress: (ev) => progressEvents.push({ ...ev }),
    onError: (e) => errors.push(e),
    handoffBlobDownload: async (msg) => {
      const blob = urlApi.activeBlobs.get(msg.blobUrl);
      assert.ok(blob, "must hand off finalized ZIP blob");
      handedOffBytes = new Uint8Array(await blob.arrayBuffer());
      setTimeout(() => executor.releaseBlob(msg), 0);
      return { chromeDownloadId: 88 };
    },
  });

  try {
    executor.startTask("p1-2-zip-unknown", {
      kind: "batch_zip",
      apiOrigin: "https://snap.dokitool.com",
      routes: [],
      filename: "album_2P.zip",
      mimeType: "application/zip",
      zipEntries: [
        {
          entryName: "01_图.jpg",
          routes: [
            "https://sns-webpic-qc.xhscdn.com/bad-partial.jpg",
            "https://sns-webpic-qc.xhscdn.com/good-01.jpg",
          ],
        },
        {
          entryName: "02_图.jpg",
          routes: ["https://sns-webpic-qc.xhscdn.com/good-02.jpg"],
        },
      ],
    });
    await executor.waitForIdle();
    assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
    assert.ok(handedOffBytes);
    verifyZipWithPython(handedOffBytes, {
      "01_图.jpg": f1,
      "02_图.jpg": f2,
    });

    // Honest unknown-size progress: while collecting entries, total stays 0 (no fake loaded===total);
    // once all entries finish and ZIP finalizes (98%), exact combined total appears.
    const collectingProgress = progressEvents.filter(
      (e) => e.status === "downloading" && e.statusText.includes("正在收集打包文件"),
    );
    assert.ok(collectingProgress.length >= 2);
    for (const ev of collectingProgress) {
      assert.equal(ev.total, 0, "unknown-size batch_zip must not fabricate loaded===total while collecting entries");
    }
    const finalizedProgress = progressEvents.find(
      (e) => e.statusText === "正在写入 ZIP 压缩包...",
    );
    assert.ok(finalizedProgress);
    assert.equal(finalizedProgress.total, f1.byteLength + f2.byteLength);
    for (let i = 1; i < progressEvents.length; i++) {
      assert.ok(progressEvents[i].percent >= progressEvents[i - 1].percent);
    }
  } finally {
    executor.dispose();
  }
});

test("P1-3: executeSegmentsList preserves monotonic byte-based progress with uneven segments instead of reverting to segment-count ratio", async () => {
  const seg0 = makeDeterministicPayload(800, 10);
  const seg1 = makeDeterministicPayload(100, 11);
  const seg2 = makeDeterministicPayload(100, 12);
  const seg3 = makeDeterministicPayload(100, 13);
  const totalBytes = seg0.byteLength + seg1.byteLength + seg2.byteLength + seg3.byteLength;
  const payloads = [seg0, seg1, seg2, seg3];

  const opfs = createMockOpfs();
  const urlApi = createTrackedUrlApi();
  const progressEvents = [];
  const errors = [];

  let executor;
  executor = extensionDownloadMod.createOffscreenDownloadExecutor({
    fetchImpl: async (url) => {
      const idx = Number(String(url).match(/seg-(\d+)\.ts/)?.[1] || 0);
      return new Response(payloads[idx], {
        status: 200,
        headers: { "Content-Length": String(payloads[idx].byteLength) },
      });
    },
    opfsStorage: opfs.storage,
    webLocks: opfs.locks,
    urlApi,
    progressThrottleMs: 0,
    onProgress: (ev) => progressEvents.push({ ...ev }),
    onError: (e) => errors.push(e),
    handoffBlobDownload: async (msg) => {
      setTimeout(() => executor.releaseBlob(msg), 0);
      return { chromeDownloadId: 91 };
    },
  });

  try {
    executor.startTask("p1-3-segments", {
      kind: "segments",
      apiOrigin: "https://snap.dokitool.com",
      routes: [],
      filename: "uneven.mp4",
      mimeType: "video/mp4",
      sizeBytes: totalBytes,
      segments: payloads.map((_, i) => ({
        url: `https://v26-web.douyinvod.com/seg-${i}.ts`,
        routes: [`https://v26-web.douyinvod.com/seg-${i}.ts`],
      })),
    });
    await executor.waitForIdle();
    assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
    assert.ok(progressEvents.length >= 4);
    for (let i = 1; i < progressEvents.length; i++) {
      assert.ok(
        progressEvents[i].percent >= progressEvents[i - 1].percent,
        `segments progress regressed from ${progressEvents[i - 1].percent}% to ${progressEvents[i].percent}%`,
      );
    }
    const seg0Done = progressEvents.find((e) => e.loaded >= 800);
    assert.ok(
      seg0Done && seg0Done.percent >= 70,
      `expected >=70% after 800/1100 bytes, got ${seg0Done?.percent}%`,
    );
  } finally {
    executor.dispose();
  }
});

test("P2-5: Adaptive multi-CDN probe hedge rescues slow primary, skips backup on fast primary, never hedges /api/ relay, and shifts chunks to faster mirror", async () => {
  const payload = makeDeterministicPayload(48 * 1024, 55);
  const routes = [
    "https://upos-sz-mirrorcos.bilivideo.com/slow-primary.m4s",
    "https://upos-sz-mirrorali.bilivideo.com/fast-mirror.m4s",
  ];
  const baseSpec = {
    kind: "direct_file",
    apiOrigin: "https://snap.dokitool.com",
    routes,
    filename: "video.mp4",
    mimeType: "video/mp4",
  };

  // (a) Slow primary (>25ms) -> direct backup wins & primary signal is aborted
  {
    const opfs = createMockOpfs();
    let primaryAborted = false;
    const res = await opfsStreamTransferMod.streamResumableRouteToOpfs({
      taskId: "p25-hedge",
      routes,
      spec: baseSpec,
      apiOrigin: "https://snap.dokitool.com",
      openOpfsSink: makeTestOpfsSink(opfs),
      signal: new AbortController().signal,
      probeHedgeDelayMs: 25,
      rangeChunkSizeBytes: 16 * 1024,
      minParallelRangeBytes: 24 * 1024,
      maxConcurrency: 2,
      fetchFn: async (url, init = {}) => {
        if (String(url).includes("slow-primary")) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 250);
            init.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                primaryAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
        }
        const range = parseTestRangeHeader(init.headers?.Range, payload.byteLength);
        const slice = range ? payload.subarray(range.start, range.end + 1) : payload;
        return new Response(slice, {
          status: range ? 206 : 200,
          headers: {
            "Content-Length": String(slice.byteLength),
            ...(range
              ? { "Content-Range": `bytes ${range.start}-${range.end}/${payload.byteLength}` }
              : {}),
          },
        });
      },
    });
    try {
      assert.equal(res.route, routes[1], "fast backup mirror must win probe hedge");
      assert.equal(primaryAborted, true, "losing slow primary request must be aborted");
      const blob = await res.sink.closeAndGetBlob();
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), payload);
    } finally {
      await res.sink.cleanup();
    }
  }

  // (b) Fast primary (<250ms) -> zero requests sent to backup mirror
  {
    const opfs = createMockOpfs();
    const fetchedUrls = [];
    const res = await opfsStreamTransferMod.streamResumableRouteToOpfs({
      taskId: "p25-fast",
      routes,
      spec: baseSpec,
      apiOrigin: "https://snap.dokitool.com",
      openOpfsSink: makeTestOpfsSink(opfs),
      signal: new AbortController().signal,
      probeHedgeDelayMs: 250,
      rangeChunkSizeBytes: 24 * 1024,
      minParallelRangeBytes: 32 * 1024,
      maxConcurrency: 2,
      fetchFn: async (url, init = {}) => {
        fetchedUrls.push(String(url));
        const range = parseTestRangeHeader(init.headers?.Range, payload.byteLength);
        const slice = range ? payload.subarray(range.start, range.end + 1) : payload;
        return new Response(slice, {
          status: range ? 206 : 200,
          headers: {
            "Content-Length": String(slice.byteLength),
            ...(range
              ? { "Content-Range": `bytes ${range.start}-${range.end}/${payload.byteLength}` }
              : {}),
          },
        });
      },
    });
    try {
      assert.equal(res.route, routes[0]);
      assert.ok(
        fetchedUrls.every((u) => u.includes("slow-primary")),
        `fast primary must send 0 extra mirror requests, got: ${fetchedUrls.join(", ")}`,
      );
      const blob = await res.sink.closeAndGetBlob();
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), payload);
    } finally {
      await res.sink.cleanup();
    }
  }

  // (c) /api/ relay backup must NEVER be hedged even when primary is slow
  {
    const opfs = createMockOpfs();
    const relayRoutes = [
      "https://upos-sz-mirrorcos.bilivideo.com/slow-only-direct.m4s",
      "https://snap.dokitool.com/api/v1/relay?token=abc",
    ];
    let relayCalled = false;
    const res = await opfsStreamTransferMod.streamResumableRouteToOpfs({
      taskId: "p25-no-relay",
      routes: relayRoutes,
      spec: { ...baseSpec, routes: relayRoutes },
      apiOrigin: "https://snap.dokitool.com",
      openOpfsSink: makeTestOpfsSink(opfs),
      signal: new AbortController().signal,
      probeHedgeDelayMs: 15,
      rangeChunkSizeBytes: 24 * 1024,
      minParallelRangeBytes: 32 * 1024,
      maxConcurrency: 2,
      fetchFn: async (url, init = {}) => {
        if (String(url).includes("/api/")) relayCalled = true;
        await new Promise((r) => setTimeout(r, 40));
        const range = parseTestRangeHeader(init.headers?.Range, payload.byteLength);
        const slice = range ? payload.subarray(range.start, range.end + 1) : payload;
        return new Response(slice, {
          status: range ? 206 : 200,
          headers: {
            "Content-Length": String(slice.byteLength),
            ...(range
              ? { "Content-Range": `bytes ${range.start}-${range.end}/${payload.byteLength}` }
              : {}),
          },
        });
      },
    });
    try {
      assert.equal(relayCalled, false, "/api/ relay must NEVER be probed/hedged");
      assert.equal(res.route, relayRoutes[0]);
      const blob = await res.sink.closeAndGetBlob();
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), payload);
    } finally {
      await res.sink.cleanup();
    }
  }

  // (d) Fast-TTFB but slow-body primary explores untried direct mirror and locks onto faster mirror
  {
    const opfs = createMockOpfs();
    const chunkRoutes = [];
    const res = await opfsStreamTransferMod.streamResumableRouteToOpfs({
      taskId: "p25-ewma",
      routes,
      spec: baseSpec,
      apiOrigin: "https://snap.dokitool.com",
      openOpfsSink: makeTestOpfsSink(opfs),
      signal: new AbortController().signal,
      probeHedgeDelayMs: 250,
      rangeChunkSizeBytes: 8 * 1024, // 6 chunks total
      minParallelRangeBytes: 16 * 1024,
      maxConcurrency: 2,
      slowRouteExploreThresholdBps: 500_000, // 500 KB/s threshold
      fetchFn: async (url, init = {}) => {
        chunkRoutes.push(String(url));
        const range = parseTestRangeHeader(init.headers?.Range, payload.byteLength);
        const slice = range ? payload.subarray(range.start, range.end + 1) : payload;
        if (String(url).includes("slow-primary")) {
          const stream = new ReadableStream({
            async start(ctrl) {
              await new Promise((r) => setTimeout(r, 65));
              ctrl.enqueue(slice);
              ctrl.close();
            },
          });
          return new Response(stream, {
            status: range ? 206 : 200,
            headers: {
              "Content-Length": String(slice.byteLength),
              ...(range
                ? { "Content-Range": `bytes ${range.start}-${range.end}/${payload.byteLength}` }
                : {}),
            },
          });
        }
        return new Response(slice, {
          status: range ? 206 : 200,
          headers: {
            "Content-Length": String(slice.byteLength),
            ...(range
              ? { "Content-Range": `bytes ${range.start}-${range.end}/${payload.byteLength}` }
              : {}),
          },
        });
      },
    });
    try {
      assert.equal(chunkRoutes.length, 6);
      assert.ok(chunkRoutes[0].includes("slow-primary"), "chunk 0 starts on primary");
      const fastMirrorChunks = chunkRoutes.filter((u) => u.includes("fast-mirror"));
      assert.ok(
        fastMirrorChunks.length >= 4,
        `expected EWMA mirror exploration to route remaining chunks to fast-mirror, got: ${chunkRoutes.join(", ")}`,
      );
      const blob = await res.sink.closeAndGetBlob();
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), payload);
    } finally {
      await res.sink.cleanup();
    }
  }
});

function callBackgroundRuntime(env, bg, msg) {
  const id = env.chrome.runtime.id;
  return new Promise((resolve) => {
    bg.handleRuntimeMessage(
      msg,
      { id, url: `chrome-extension://${id}/sidepanel.html` },
      resolve,
    );
  });
}

function callBackgroundExternal(bg, msg, sender) {
  return new Promise((resolve) => {
    bg.handleExternalRuntimeMessage(msg, sender, resolve);
  });
}

function attachFakeOffscreenHandoff(env, bg) {
  const id = env.chrome.runtime.id;
  env.chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== "OFFSCREEN_START_TASK") return false;
    const { taskId, spec } = msg;
    queueMicrotask(() => {
      bg.handleRuntimeMessage(
        {
          type: "HANDOFF_BLOB_DOWNLOAD",
          taskId,
          blobUrl: `blob:chrome-extension://${id}/${taskId}`,
          filename: spec.filename,
          byteLength: 2048,
        },
        { id, url: `chrome-extension://${id}/offscreen.html` },
        () => {},
      );
    });
    sendResponse({ ok: true, data: { accepted: true } });
    return false;
  });
}

test("P1-4: downloadCoordinator honors useSaveFilePicker (saveAs: true) for single dash_mux/batch_zip/native, while keeping grouped subfolder batches silent", async () => {
  const localArea = storage.createMemoryStorageArea();
  const sessionArea = storage.createMemoryStorageArea();
  const extStorage = storage.createExtensionStorage({
    local: localArea,
    session: sessionArea,
  });

  const env = createMockMv3Environment({
    autoCompleteDownloads: true,
  });

  await extStorage.updateSettings({
    useSaveFilePicker: true,
  });
  const bg = backgroundMod.createBackgroundController({
    chrome: env.chrome,
    storage: extStorage,
  });
  await bg.init();
  attachFakeOffscreenHandoff(env, bg);

  try {
    // 1) Single DASH mux (no groupBatchId) -> offscreen handoff -> saveAs: true
    const dashEnq = await callBackgroundRuntime(env, bg, {
      type: "ENQUEUE_DOWNLOADS",
      items: [
        {
          title: "bili-hd",
          platform: "bilibili",
          spec: {
            kind: "dash_mux",
            apiOrigin: "https://snap.dokitool.com",
            filename: "bili-hd.mp4",
            mimeType: "video/mp4",
            routes: ["https://upos-sz-mirrorcos.bilivideo.com/v.m4s"],
            dashMux: {
              videoRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/v.m4s"],
              audioRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/a.m4s"],
              outputContainer: "mp4",
            },
          },
        },
      ],
    });
    assert.equal(dashEnq.ok, true);

    // 2) Single ZIP archive (no groupBatchId) -> offscreen handoff -> saveAs: true
    const zipEnq = await callBackgroundRuntime(env, bg, {
      type: "ENQUEUE_DOWNLOADS",
      items: [
        {
          title: "album",
          platform: "xiaohongshu",
          spec: {
            kind: "batch_zip",
            apiOrigin: "https://snap.dokitool.com",
            filename: "album_3P.zip",
            mimeType: "application/zip",
            routes: [],
            zipEntries: [
              { entryName: "01.jpg", routes: ["https://sns-webpic-qc.xhscdn.com/1.jpg"] },
            ],
          },
        },
      ],
    });
    assert.equal(zipEnq.ok, true);

    // 3) Single native direct file (Tier-2 unwhitelisted route, no groupBatchId) -> saveAs: true
    const nativeSingle = await callBackgroundRuntime(env, bg, {
      type: "ENQUEUE_DOWNLOADS",
      items: [
        {
          title: "clip",
          platform: "vimeo",
          spec: {
            kind: "direct_file",
            apiOrigin: "https://snap.dokitool.com",
            filename: "clip.mp4",
            mimeType: "video/mp4",
            routes: ["https://cdn.example-tier2.org/clip.mp4"],
          },
        },
      ],
    });
    assert.equal(nativeSingle.ok, true);

    // 4) Grouped multi-file subfolder batch item (groupBatchId set) -> saveAs: false!
    const groupedItem = await callBackgroundRuntime(env, bg, {
      type: "ENQUEUE_DOWNLOADS",
      groupBatchId: "batch-folder-1",
      items: [
        {
          title: "album-1",
          platform: "xiaohongshu",
          spec: {
            kind: "direct_file",
            apiOrigin: "https://snap.dokitool.com",
            filename: "album/001.jpg",
            mimeType: "image/jpeg",
            routes: ["https://sns-webpic-qc.xhscdn.com/1.jpg"],
          },
        },
      ],
    });
    assert.equal(groupedItem.ok, true);

    await bg.waitForIdle();

    const byName = Object.fromEntries(
      env.downloadCalls.map((c) => [c.filename, c]),
    );
    assert.equal(byName["bili-hd.mp4"]?.saveAs, true, "single dash_mux must honor saveAs: true");
    assert.equal(byName["album_3P.zip"]?.saveAs, true, "single batch_zip must honor saveAs: true");
    assert.equal(byName["clip.mp4"]?.saveAs, true, "single native download must honor saveAs: true");
    assert.equal(
      byName["album/001.jpg"]?.saveAs,
      false,
      "multi-file subfolder batch item MUST stay silent (saveAs: false) to prevent N popups",
    );

    // 5) With useSaveFilePicker: false -> single download uses saveAs: false
    await extStorage.updateSettings({
      useSaveFilePicker: false,
    });
    await callBackgroundRuntime(env, bg, {
      type: "ENQUEUE_DOWNLOADS",
      items: [
        {
          title: "clip-off",
          platform: "vimeo",
          spec: {
            kind: "direct_file",
            apiOrigin: "https://snap.dokitool.com",
            filename: "clip-off.mp4",
            mimeType: "video/mp4",
            routes: ["https://cdn.example-tier2.org/clip-off.mp4"],
          },
        },
      ],
    });
    await bg.waitForIdle();
    const offCall = env.downloadCalls.find((c) => c.filename === "clip-off.mp4");
    assert.equal(offCall?.saveAs, false);
  } finally {
    bg.dispose?.();
  }
});

test("P3-8: WEB_EXT_OPEN_TASK_FOLDER enforces origin+tabId+completed ownership, exposes canOpenFolder, and DownloadCard renders bilingual button & DASH stage copy", async () => {
  const localArea = storage.createMemoryStorageArea();
  const sessionArea = storage.createMemoryStorageArea();
  const extStorage = storage.createExtensionStorage({
    local: localArea,
    session: sessionArea,
  });

  const env = createMockMv3Environment({
    autoCompleteDownloads: true,
  });

  const bg = backgroundMod.createBackgroundController({
    chrome: env.chrome,
    storage: extStorage,
  });
  await bg.init();
  attachFakeOffscreenHandoff(env, bg);
  try {
    const ownerSender = {
      origin: "https://snap.dokitool.com",
      url: "https://snap.dokitool.com/",
      tab: { id: 42 },
    };
    const otherTabSender = {
      origin: "https://snap.dokitool.com",
      url: "https://snap.dokitool.com/",
      tab: { id: 99 },
    };
    const foreignOriginSender = {
      origin: "https://evil.example.com",
      url: "https://evil.example.com/",
      tab: { id: 42 },
    };

    const enq = await callBackgroundExternal(
      bg,
      {
        type: "WEB_EXT_ENQUEUE_MEDIA",
        payload: {
          kind: "dash_mux",
          platform: "bilibili",
          title: "owned-video",
          filename: "owned-video.mp4",
          mimeType: "video/mp4",
          dashMux: {
            videoRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/v-own.m4s"],
            audioRoutes: ["https://upos-sz-mirrorcos.bilivideo.com/a-own.m4s"],
            estimatedVideoSize: 50_000_000,
            estimatedAudioSize: 2_000_000,
            outputContainer: "mp4",
          },
        },
      },
      ownerSender,
    );
    assert.equal(enq.ok, true);
    const taskId = enq.data.taskId;
    await bg.waitForIdle();

    // Owner tab sees completed + canOpenFolder: true
    const statusRes = await callBackgroundExternal(
      bg,
      { type: "WEB_EXT_GET_TASK_STATUS", taskId },
      ownerSender,
    );
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.data.status, "completed");
    assert.equal(statusRes.data.canOpenFolder, true);

    // Other tab cannot query or open folder
    const otherStatus = await callBackgroundExternal(
      bg,
      { type: "WEB_EXT_GET_TASK_STATUS", taskId },
      otherTabSender,
    );
    assert.equal(otherStatus.ok, false);
    assert.equal(otherStatus.code, "TASK_NOT_FOUND");

    const otherOpen = await callBackgroundExternal(
      bg,
      { type: "WEB_EXT_OPEN_TASK_FOLDER", taskId },
      otherTabSender,
    );
    assert.equal(otherOpen.ok, false);
    assert.equal(otherOpen.code, "TASK_NOT_FOUND");

    // Foreign origin blocked
    const foreignOpen = await callBackgroundExternal(
      bg,
      { type: "WEB_EXT_OPEN_TASK_FOLDER", taskId },
      foreignOriginSender,
    );
    assert.equal(foreignOpen.ok, false);
    assert.equal(foreignOpen.code, "FORBIDDEN_ORIGIN");
    assert.equal(env.shownDownloads.length, 0);

    // Non-bridge SidePanel task cannot be opened by web page
    const spEnq = await callBackgroundRuntime(env, bg, {
      type: "ENQUEUE_DOWNLOADS",
      items: [
        {
          title: "sp",
          platform: "vimeo",
          spec: {
            kind: "direct_file",
            apiOrigin: "https://snap.dokitool.com",
            filename: "sp.mp4",
            mimeType: "video/mp4",
            routes: ["https://cdn.example-tier2.org/sp.mp4"],
          },
        },
      ],
    });
    const spTaskId = spEnq.data.tasks[0].taskId;
    await bg.waitForIdle();
    const spOpen = await callBackgroundExternal(
      bg,
      { type: "WEB_EXT_OPEN_TASK_FOLDER", taskId: spTaskId },
      ownerSender,
    );
    assert.equal(spOpen.ok, false);
    assert.equal(env.shownDownloads.length, 0);

    // Owner tab opens folder successfully
    const ownOpen = await callBackgroundExternal(
      bg,
      { type: "WEB_EXT_OPEN_TASK_FOLDER", taskId },
      ownerSender,
    );
    assert.equal(ownOpen.ok, true);
    assert.equal(ownOpen.data.opened, true);
    assert.equal(env.shownDownloads.length, 1);

    // DownloadCard.vue bilingual rendering & new DASH status copy (0 CJK in EN)
    const tasks = [
      {
        id: 1,
        filename: "done-ext.mp4",
        status: "completed",
        statusText: "已通过扩展保存",
        canOpenFolder: true,
        extTaskId: taskId,
        percent: 100,
        loaded: 1024,
        total: 1024,
        speed: 0,
        progressKind: "bytes",
        savePath: "extension",
        savePathLabel: "保存路径：Chrome 扩展后台无损合流",
      },
      {
        id: 2,
        filename: "done-web.mp4",
        status: "completed",
        statusText: "传输完成",
        canOpenFolder: false,
        percent: 100,
        loaded: 1024,
        total: 1024,
        speed: 0,
        progressKind: "bytes",
      },
      {
        id: 3,
        filename: "dash-active.mp4",
        status: "downloading",
        statusText: "音频轨已完成，高清视频轨下载中...",
        percent: 12,
        loaded: 5_000_000,
        total: 0,
        speed: 2_000_000,
        progressKind: "bytes",
      },
      {
        id: 4,
        filename: "dash-muxing.mp4",
        status: "downloading",
        statusText: "无损合流中...",
        percent: 88,
        loaded: 100_000_000,
        total: 100_000_000,
        speed: 0,
        progressKind: "bytes",
      },
    ];

    const zhHtml = await renderToString(
      vue.createSSRApp({ render: () => vue.h(DownloadCard, { downloads: tasks, locale: "zh-CN" }) }),
    );
    assert.ok(zhHtml.includes("data-download-open-folder"));
    assert.ok(zhHtml.includes("打开文件夹"));
    assert.equal(
      (zhHtml.match(/data-download-open-folder/g) || []).length,
      1,
      "only completed task with canOpenFolder=true should render Open Folder button",
    );
    assert.ok(zhHtml.includes("音频轨已完成，高清视频轨下载中..."));
    assert.ok(zhHtml.includes("12%"), "estimated DASH percent must render even while exact total is 0");

    const enHtml = await renderToString(
      vue.createSSRApp({ render: () => vue.h(DownloadCard, { downloads: tasks, locale: "en" }) }),
    );
    assert.ok(enHtml.includes("Show in folder"));
    assert.ok(enHtml.includes("Audio ready, downloading HD video…"));
    assert.ok(enHtml.includes("Muxing losslessly…"));
    assert.equal(
      /[\u4e00-\u9fff]/.test(enHtml),
      false,
      `DownloadCard locale="en" leaked CJK: ${enHtml.match(/[\u4e00-\u9fff]+/g)?.join(", ")}`,
    );
  } finally {
    bg.dispose?.();
  }
});
