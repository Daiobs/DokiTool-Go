import test, { before } from "node:test";
import assert from "node:assert/strict";
import * as mediabunny from "mediabunny";
import {
  extractAv1SequenceHeaderFromAv1C,
  extractAv1SequenceHeaderObu,
  inspectAv1ConfigBoxesInMp4,
  patchAv1ConfigInMoov,
  patchAv1ConfigInMp4Buffer,
} from "../src/utils/av1Mp4Patch.js";
import {
  loadExtensionFlowModules,
  createMockOpfs,
  createTrackedUrlApi,
  createSyntheticDashTrackBuffers,
  makeDeterministicPayload,
  parseTestRangeHeader,
} from "./helpers/extensionDownloadFlowHarness.mjs";

let extensionDownloadMod;
let youtubeMuxMod;
let uiTargetHelpersMod;
let opfsStreamTransferMod;
let downloadCoordinatorMod;
let storageMod;

before(async () => {
  const mods = await loadExtensionFlowModules();
  extensionDownloadMod = mods.extensionDownloadMod;
  uiTargetHelpersMod = mods.uiTargetHelpersMod;
  opfsStreamTransferMod = mods.opfsStreamTransferMod;
  storageMod = await import("../src/extension/storage.ts");
  youtubeMuxMod = await import("../src/extension/youtubeMuxDownload.ts");
  downloadCoordinatorMod = await import(
    "../src/extension/bg/downloadCoordinator.ts"
  );
});

/**
 * Counts top-level ISO BMFF `moof` boxes and returns their byte offsets so
 * tests can assert the synthetic fragmented fMP4 genuinely exceeds the
 * historical 10 MiB pull-cache ceiling per fragment.
 */
function findTopLevelMoofOffsets(buf) {
  const offsets = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  while (pos + 8 <= buf.byteLength) {
    let size = view.getUint32(pos);
    const type = String.fromCharCode(
      buf[pos + 4],
      buf[pos + 5],
      buf[pos + 6],
      buf[pos + 7],
    );
    if (size === 1) {
      if (pos + 16 > buf.byteLength) break;
      const hi = view.getUint32(pos + 8);
      const lo = view.getUint32(pos + 12);
      size = hi * 0x100000000 + lo;
    } else if (size === 0) {
      size = buf.byteLength - pos;
    }
    if (size < 8 || pos + size > buf.byteLength) break;
    if (type === "moof") {
      offsets.push(pos);
    }
    pos += size;
  }
  return offsets;
}

/**
 * Generates a real fragmented fMP4 (`fastStart: "fragmented"`) with 2 fragments
 * where each fragment (`moof` + `mdat`) is ~12.5 MiB (> historical 10 MiB cache),
 * plus a matching fragmented AAC audio track.
 */
async function createLargeFragmentedMp4Fixture() {
  const avcC = new Uint8Array([
    1, 0x42, 0xc0, 0x1e, 0xff, 0xe1, 0x00, 0x09, 0x67, 0x42, 0xc0, 0x1e, 0xd9,
    0x03, 0xc8, 0x40, 0x00, 0x01, 0x00, 0x04, 0x68, 0xcb, 0x83, 0xcb,
  ]);
  const videoTarget = new mediabunny.BufferTarget();
  const videoOut = new mediabunny.Output({
    format: new mediabunny.Mp4OutputFormat({ fastStart: "fragmented" }),
    target: videoTarget,
  });
  const videoSrc = new mediabunny.EncodedVideoPacketSource("avc");
  videoOut.addVideoTrack(videoSrc);
  await videoOut.start();

  // 2 fragments x 50 frames (2s each @ 25fps) x 256 KiB/frame = ~12.5 MiB/fragment (~25 MiB total)
  const frameLen = 256 * 1024;
  const keyTemplate = new Uint8Array(frameLen);
  new DataView(keyTemplate.buffer).setUint32(0, frameLen - 4);
  keyTemplate[4] = 0x65;
  const deltaTemplate = new Uint8Array(frameLen);
  new DataView(deltaTemplate.buffer).setUint32(0, frameLen - 4);
  deltaTemplate[4] = 0x41;

  for (let i = 0; i < 100; i++) {
    const isKey = i % 50 === 0;
    await videoSrc.add(
      new mediabunny.EncodedPacket(
        isKey ? keyTemplate : deltaTemplate,
        isKey ? "key" : "delta",
        i * 0.04,
        0.04,
      ),
      i === 0
        ? {
            decoderConfig: {
              codec: "avc1.42c01e",
              codedWidth: 3840,
              codedHeight: 2160,
              description: avcC,
            },
          }
        : undefined,
    );
  }
  videoSrc.close();
  await videoOut.finalize();

  const audioTarget = new mediabunny.BufferTarget();
  const audioOut = new mediabunny.Output({
    format: new mediabunny.Mp4OutputFormat({ fastStart: "fragmented" }),
    target: audioTarget,
  });
  const audioSrc = new mediabunny.EncodedAudioPacketSource("aac");
  audioOut.addAudioTrack(audioSrc);
  await audioOut.start();
  const audioFrame = new Uint8Array(4096);
  audioFrame[0] = 0xde;
  for (let i = 0; i < 100; i++) {
    await audioSrc.add(
      new mediabunny.EncodedPacket(audioFrame, "key", i * 0.04, 0.04),
      i === 0
        ? {
            decoderConfig: {
              codec: "mp4a.40.2",
              numberOfChannels: 2,
              sampleRate: 48000,
              description: new Uint8Array([0x11, 0x90]),
            },
          }
        : undefined,
    );
  }
  audioSrc.close();
  await audioOut.finalize();

  return {
    videoBytes: new Uint8Array(videoTarget.buffer),
    audioBytes: new Uint8Array(audioTarget.buffer),
  };
}

/**
 * Generates a real WebM (VP9 video + Opus audio) fixture via Mediabunny.
 */
async function createSyntheticWebmTrackBuffers() {
  const videoTarget = new mediabunny.BufferTarget();
  const videoOut = new mediabunny.Output({
    format: new mediabunny.WebMOutputFormat(),
    target: videoTarget,
  });
  const videoSrc = new mediabunny.EncodedVideoPacketSource("vp9");
  videoOut.addVideoTrack(videoSrc);
  await videoOut.start();
  for (let i = 0; i < 8; i++) {
    const pkt = new Uint8Array(4096);
    pkt[0] = i === 0 ? 0x82 : 0x86;
    await videoSrc.add(
      new mediabunny.EncodedPacket(pkt, i === 0 ? "key" : "delta", i * 0.04, 0.04),
      i === 0
        ? {
            decoderConfig: {
              codec: "vp09.00.10.08",
              codedWidth: 1920,
              codedHeight: 1080,
            },
          }
        : undefined,
    );
  }
  videoSrc.close();
  await videoOut.finalize();

  const audioTarget = new mediabunny.BufferTarget();
  const audioOut = new mediabunny.Output({
    format: new mediabunny.WebMOutputFormat(),
    target: audioTarget,
  });
  const audioSrc = new mediabunny.EncodedAudioPacketSource("opus");
  audioOut.addAudioTrack(audioSrc);
  await audioOut.start();
  const opusHead = new Uint8Array([
    0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 2, 0x38, 0x01, 0x80,
    0xbb, 0x00, 0x00, 0, 0, 0,
  ]);
  for (let i = 0; i < 8; i++) {
    const pkt = new Uint8Array(1024);
    pkt[0] = 0xf8;
    await audioSrc.add(
      new mediabunny.EncodedPacket(pkt, "key", i * 0.04, 0.04),
      i === 0
        ? {
            decoderConfig: {
              codec: "opus",
              numberOfChannels: 2,
              sampleRate: 48000,
              description: opusHead,
            },
          }
        : undefined,
    );
  }
  audioSrc.close();
  await audioOut.finalize();

  return {
    videoBytes: new Uint8Array(videoTarget.buffer),
    audioBytes: new Uint8Array(audioTarget.buffer),
  };
}

function createGooglevideoRangeFetch({
  videoBytes,
  audioBytes,
  videoItag = "401",
  audioItag = "140",
  videoMime = "video/mp4",
  audioMime = "audio/mp4",
  chunkDelayMs = 0,
  redirectFirstTo = null,
  status = 200,
  onRequest = null,
}) {
  const countsByTrack = { video: new Map(), audio: new Map() };
  const chunkLengths = { video: [], audio: [] };
  const inFlight = { video: 0, audio: 0, total: 0 };
  const peakInFlight = { video: 0, audio: 0, total: 0 };
  const seenUrls = [];
  const seenHeaders = [];
  let redirectedOnce = false;

  const fetchImpl = async (rawUrl, init) => {
    const urlStr = String(rawUrl);
    seenUrls.push(urlStr);
    seenHeaders.push(init || {});
    onRequest?.(urlStr, init);
    const u = new URL(urlStr);
    const isVideo = u.searchParams.get("itag") === videoItag;
    const track = isVideo ? "video" : "audio";
    const fullBuf = isVideo ? videoBytes : audioBytes;
    const rangeParam = u.searchParams.get("range") || "";

    if (rangeParam && rangeParam !== "0-0") {
      countsByTrack[track].set(
        rangeParam,
        (countsByTrack[track].get(rangeParam) || 0) + 1,
      );
    }

    inFlight[track] += 1;
    inFlight.total += 1;
    peakInFlight[track] = Math.max(peakInFlight[track], inFlight[track]);
    peakInFlight.total = Math.max(peakInFlight.total, inFlight.total);

    try {
      if (chunkDelayMs > 0) {
        await new Promise((r) => setTimeout(r, chunkDelayMs));
      }
      let slice = fullBuf;
      let start = 0;
      let end = fullBuf.byteLength - 1;
      if (rangeParam) {
        const [s, e] = rangeParam.split("-").map(Number);
        start = s;
        end = Math.min(fullBuf.byteLength - 1, e);
        slice = fullBuf.subarray(start, end + 1);
        if (rangeParam !== "0-0") {
          chunkLengths[track].push(slice.byteLength);
        }
      }

      const headers = new Headers({
        "Content-Type": isVideo ? videoMime : audioMime,
        "Content-Length": String(slice.byteLength),
      });
      if (rangeParam === "0-0" || status === 206) {
        headers.set(
          "Content-Range",
          `bytes ${start}-${start + slice.byteLength - 1}/${fullBuf.byteLength}`,
        );
      }

      const resp = new Response(slice.slice(), {
        status: rangeParam === "0-0" ? 206 : status,
        headers,
      });
      if (redirectFirstTo && isVideo && !redirectedOnce) {
        redirectedOnce = true;
        const redirUrl = new URL(redirectFirstTo);
        if (rangeParam) redirUrl.searchParams.set("range", rangeParam);
        const rn = u.searchParams.get("rn");
        if (rn) redirUrl.searchParams.set("rn", rn);
        Object.defineProperty(resp, "url", { value: redirUrl.toString() });
      }
      return resp;
    } finally {
      inFlight[track] = Math.max(0, inFlight[track] - 1);
      inFlight.total = Math.max(0, inFlight.total - 1);
    }
  };

  const countDuplicates = () => {
    let dup = 0;
    for (const track of ["video", "audio"]) {
      for (const count of countsByTrack[track].values()) {
        if (count > 1) dup += count - 1;
      }
    }
    return dup;
  };

  return {
    fetchImpl,
    countsByTrack,
    chunkLengths,
    peakInFlight,
    seenUrls,
    seenHeaders,
    countDuplicates,
  };
}

test("[Process SLO 1] Fragmented fMP4 (>10 MiB/fragment): both primary two-phase OPFS (8 MiB x 4) and low-quota (<2.2x) 1x pull-streaming fallback achieve duplicateRangeRequests === 0, honest ETA, and 0 OPFS residue", async () => {
  const { videoBytes, audioBytes } = await createLargeFragmentedMp4Fixture();
  const totalBytes = videoBytes.byteLength + audioBytes.byteLength;

  // Verify fixture genuinely has >= 2 fragments and single fragment > historical 10 MiB cache!
  const moofOffsets = findTopLevelMoofOffsets(videoBytes);
  assert.ok(
    moofOffsets.length >= 2,
    `expected fragmented fMP4 with >=2 moof fragments, got ${moofOffsets.length}`,
  );
  const firstFragSpan = moofOffsets[1] - moofOffsets[0];
  assert.ok(
    firstFragSpan > 10 * 1024 * 1024,
    `single fMP4 fragment (${firstFragSpan} B) must exceed historical 10 MiB cache ceiling`,
  );

  const videoUrl = `https://rr1---sn-slo.googlevideo.com/videoplayback?itag=401&clen=${videoBytes.byteLength}`;
  const audioUrl = `https://rr1---sn-slo.googlevideo.com/videoplayback?itag=140&clen=${audioBytes.byteLength}`;

  // 1A) Primary Two-Phase OPFS Path (quota >= 2.2x)
  {
    let fakeNow = 10_000;
    const opfs = createMockOpfs({ quota: Math.ceil(totalBytes * 3) });
    const urlApi = createTrackedUrlApi();
    const net = createGooglevideoRangeFetch({
      videoBytes,
      audioBytes,
      chunkDelayMs: 6,
      onRequest: () => {
        fakeNow += 200;
      },
    });
    const modes = [];
    const progressEvents = [];
    const errors = [];
    let handedOffBytes = null;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: net.fetchImpl,
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      now: () => fakeNow,
      progressThrottleMs: 0,
      mediabunnyImpl: mediabunny,
      onYouTubeMuxModeSelected: (_id, mode, reason) =>
        modes.push({ mode, reason }),
      onProgress: (msg) => progressEvents.push(msg),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        assert.equal(
          opfs.files.size,
          1,
          "only final muxed output OPFS file may remain at handoff (2 intermediate track files cleaned immediately)",
        );
        const blob = urlApi.activeBlobs.get(msg.blobUrl);
        handedOffBytes = new Uint8Array(await blob.arrayBuffer());
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: 101 };
      },
    });

    try {
      executor.startTask("yt-slo-two-phase", {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [videoUrl],
        filename: "DokiTool/fmp4-4k60-two-phase.mp4",
        mimeType: "video/mp4",
        sizeBytes: totalBytes,
        youtubeMux: {
          videoUrl,
          audioUrl,
          videoSize: videoBytes.byteLength,
          audioSize: audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();

      assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
      assert.deepEqual(modes, [{ mode: "two_phase_opfs", reason: undefined }]);
      assert.equal(
        net.countDuplicates(),
        0,
        "Primary two-phase OPFS path MUST have duplicateRangeRequests === 0",
      );
      // Verify 8 MiB video chunk sizing & Chrome <= 6 connection cap (4 video + 2 audio)
      assert.ok(
        net.chunkLengths.video.some(
          (len) => len === youtubeMuxMod.DEFAULT_YOUTUBE_OPFS_VIDEO_CHUNK_BYTES,
        ),
        `expected 8 MiB video chunks, got ${JSON.stringify(net.chunkLengths.video)}`,
      );
      assert.ok(
        net.peakInFlight.video >= 2 && net.peakInFlight.video <= 4,
        `expected video concurrency in 2..4, got ${net.peakInFlight.video}`,
      );
      assert.ok(
        net.peakInFlight.audio >= 1 && net.peakInFlight.audio <= 2,
        `expected audio concurrency in 1..2, got ${net.peakInFlight.audio}`,
      );
      assert.ok(
        net.peakInFlight.total <= 6,
        `total concurrent googlevideo connections must stay <= 6, got ${net.peakInFlight.total}`,
      );

      // Verify unified status lifecycle: downloading (with honest ETA!) -> muxing (speed=0) -> saving (speed=0)
      const dlEvents = progressEvents.filter((e) => e.status === "downloading");
      const muxEvents = progressEvents.filter((e) => e.status === "muxing");
      const saveEvents = progressEvents.filter((e) => e.status === "saving");
      assert.ok(dlEvents.length > 0, "must emit downloading events during Phase 1");
      assert.ok(muxEvents.length > 0, "must emit muxing events during Phase 2");
      assert.ok(saveEvents.length > 0, "must emit saving events during Phase 3");
      assert.ok(
        dlEvents.some(
          (e) =>
            uiTargetHelpersMod.formatRemainingEta(
              e.loaded,
              e.total,
              e.speed,
              e.status,
            ) !== "",
        ),
        "Phase 1 downloading ticks must produce honest non-empty ETA",
      );
      for (const m of muxEvents) assert.equal(m.speed, 0, "muxing speed must be 0");
      for (const s of saveEvents) assert.equal(s.speed, 0, "saving speed must be 0");

      assert.equal(opfs.files.size, 0, "0 OPFS temp files after RELEASE_BLOB");
      assert.equal(urlApi.activeBlobs.size, 0, "0 active Blob URLs after RELEASE_BLOB");

      // Verify output decodes cleanly via Mediabunny with both tracks
      const checkIn = new mediabunny.Input({
        source: new mediabunny.BufferSource(handedOffBytes),
        formats: [mediabunny.MP4],
      });
      try {
        assert.ok(await checkIn.getPrimaryVideoTrack());
        assert.ok(await checkIn.getPrimaryAudioTrack());
      } finally {
        checkIn.dispose();
      }
    } finally {
      executor.dispose();
    }
  }

  // 1B) Low OPFS Quota (< 2.2x, e.g. 1.5x) -> Automatic Seamless 1x Pull-Streaming Fallback (0 errors, 0 duplicates, 0 OPFS residue!)
  {
    let fakeNow = 20_000;
    const tightQuota = Math.floor(totalBytes * 1.5); // >= 1.2x (fits 1x OPFS) and < 2.2x (below two-phase threshold!)
    const opfs = createMockOpfs({ quota: tightQuota });
    const urlApi = createTrackedUrlApi();
    const net = createGooglevideoRangeFetch({
      videoBytes,
      audioBytes,
      onRequest: () => {
        fakeNow += 150;
      },
    });
    const modes = [];
    const progressEvents = [];
    const errors = [];
    let handedOffBytes = null;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: net.fetchImpl,
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      now: () => fakeNow,
      progressThrottleMs: 0,
      mediabunnyImpl: mediabunny,
      youtubeMuxConfig: { progressThrottleMs: 0 },
      onYouTubeMuxModeSelected: (_id, mode, reason) =>
        modes.push({ mode, reason }),
      onProgress: (msg) => progressEvents.push(msg),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        const blob = urlApi.activeBlobs.get(msg.blobUrl);
        handedOffBytes = new Uint8Array(await blob.arrayBuffer());
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: 102 };
      },
    });

    try {
      executor.startTask("yt-slo-low-quota-fallback", {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [videoUrl],
        filename: "DokiTool/fmp4-4k60-low-quota.mp4",
        mimeType: "video/mp4",
        sizeBytes: totalBytes,
        youtubeMux: {
          videoUrl,
          audioUrl,
          videoSize: videoBytes.byteLength,
          audioSize: audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();

      assert.equal(errors.length, 0, `low-quota fallback must succeed with 0 errors: ${JSON.stringify(errors)}`);
      assert.deepEqual(modes, [
        { mode: "pull_stream_fallback", reason: "quota_below_2_2x" },
      ]);
      assert.equal(
        net.countDuplicates(),
        0,
        "Hardened 64 MiB pull-streaming fallback MUST have duplicateRangeRequests === 0 on >10 MiB fragmented fMP4",
      );
      assert.ok(
        progressEvents.some(
          (e) =>
            e.status === "downloading" &&
            uiTargetHelpersMod.formatRemainingEta(
              e.loaded,
              e.total,
              e.speed,
              e.status,
            ) !== "",
        ),
        "Pull-streaming fallback must report status='downloading' and produce honest ETA",
      );
      assert.equal(opfs.files.size, 0, "0 OPFS temp files left after low-quota fallback completes");
      assert.equal(urlApi.activeBlobs.size, 0);

      const checkIn = new mediabunny.Input({
        source: new mediabunny.BufferSource(handedOffBytes),
        formats: [mediabunny.MP4],
      });
      try {
        assert.ok(await checkIn.getPrimaryVideoTrack());
        assert.ok(await checkIn.getPrimaryAudioTrack());
      } finally {
        checkIn.dispose();
      }
    } finally {
      executor.dispose();
    }
  }

  // 1B-2) Mid-flight unknown-size quota discovery (< 2.2x after range=0-0 size probe)
  //       aborts two-phase cleanly with 0 OPFS track residue and falls back to 1x pull-streaming!
  {
    const noClenVideoUrl = "https://rr1---sn-slo.googlevideo.com/videoplayback?itag=401";
    const noClenAudioUrl = "https://rr1---sn-slo.googlevideo.com/videoplayback?itag=140";
    // Quota is >= 64 MiB unknown-size precheck floor? No: scale quota to 70 MiB and use
    // a synthetic response that declares 40 MiB? Better: pass quota = 1.6x of actual
    // while keeping precheck floor satisfied by using a custom estimate() that reports
    // 80 MiB on call 1 (precheck) and tightQuota on subsequent calls (simulating concurrent disk drop)!
    const tightMidQuota = Math.floor(totalBytes * 1.5);
    const opfs = createMockOpfs({ quota: tightMidQuota });
    let estCall = 0;
    const origEstimate = opfs.storage.estimate.bind(opfs.storage);
    opfs.storage.estimate = async () => {
      estCall += 1;
      if (estCall === 1) {
        return { quota: 200 * 1024 * 1024, usage: 0 };
      }
      return origEstimate();
    };
    const urlApi = createTrackedUrlApi();
    const net = createGooglevideoRangeFetch({
      videoBytes,
      audioBytes,
    });
    const modes = [];
    const errors = [];
    let handedOffBytes = null;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: net.fetchImpl,
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      mediabunnyImpl: mediabunny,
      onYouTubeMuxModeSelected: (_id, mode, reason) =>
        modes.push({ mode, reason }),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        const blob = urlApi.activeBlobs.get(msg.blobUrl);
        handedOffBytes = new Uint8Array(await blob.arrayBuffer());
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: 104 };
      },
    });

    try {
      executor.startTask("yt-slo-midflight-fallback", {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [noClenVideoUrl],
        filename: "midflight-fallback.mp4",
        mimeType: "video/mp4",
        youtubeMux: {
          videoUrl: noClenVideoUrl,
          audioUrl: noClenAudioUrl,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 0, `mid-flight quota fallback must succeed: ${JSON.stringify(errors)}`);
      assert.equal(modes.length, 2);
      assert.equal(modes[0].mode, "two_phase_opfs");
      assert.equal(modes[1].mode, "pull_stream_fallback");
      assert.ok(handedOffBytes && handedOffBytes.byteLength > 0);
      assert.equal(opfs.files.size, 0, "0 OPFS temp files after mid-flight fallback");
    } finally {
      executor.dispose();
    }
  }

  // 1C) OPFS Unavailable (opfsStorage: null) -> Seamless Fallback with 0 errors & 0 duplicates
  {
    const smallTracks = await createSyntheticDashTrackBuffers("avc");
    const smallVideoUrl = `https://rr1---sn-slo.googlevideo.com/videoplayback?itag=137&clen=${smallTracks.videoBytes.byteLength}`;
    const smallAudioUrl = `https://rr1---sn-slo.googlevideo.com/videoplayback?itag=140&clen=${smallTracks.audioBytes.byteLength}`;
    const urlApi = createTrackedUrlApi();
    const net = createGooglevideoRangeFetch({
      videoBytes: smallTracks.videoBytes,
      audioBytes: smallTracks.audioBytes,
      videoItag: "137",
    });
    const modes = [];
    const errors = [];
    let handedOffSize = 0;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: net.fetchImpl,
      opfsStorage: null,
      webLocks: null,
      urlApi,
      mediabunnyImpl: mediabunny,
      onYouTubeMuxModeSelected: (_id, mode, reason) =>
        modes.push({ mode, reason }),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        handedOffSize = msg.sizeBytes || 0;
        setTimeout(() => {
          executor.releaseBlob({ taskId: msg.taskId, blobUrl: msg.blobUrl });
        }, 0);
        return { chromeDownloadId: 103 };
      },
    });

    try {
      executor.startTask("yt-slo-no-opfs", {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [smallVideoUrl],
        filename: "no-opfs.mp4",
        mimeType: "video/mp4",
        youtubeMux: {
          videoUrl: smallVideoUrl,
          audioUrl: smallAudioUrl,
          videoSize: smallTracks.videoBytes.byteLength,
          audioSize: smallTracks.audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 0);
      assert.deepEqual(modes, [
        { mode: "pull_stream_fallback", reason: "opfs_unavailable" },
      ]);
      assert.ok(handedOffSize > 0);
      assert.equal(net.countDuplicates(), 0);
    } finally {
      executor.dispose();
    }
  }
});

test("[Process SLO 2] Dual-container lossless two-phase OPFS muxing (MP4 AV1+AAC & WebM VP9+Opus), 6-connection cap, met gate, sticky 302 adoptFinalUrl, and strict googlevideo redirect rejection", async () => {
  // 2A) Concurrency cap strictly obeys <= Chrome's 6 per-origin connection limit
  assert.deepEqual(youtubeMuxMod.resolveYouTubeOpfsTrackConcurrency(), {
    videoConcurrency: 4,
    audioConcurrency: 2,
  });
  const capped = youtubeMuxMod.resolveYouTubeOpfsTrackConcurrency({
    videoConcurrency: 12,
    audioConcurrency: 4,
  });
  assert.ok(
    capped.videoConcurrency + capped.audioConcurrency <= 6,
    `concurrency sum must never exceed 6, got ${JSON.stringify(capped)}`,
  );

  // 2B) MP4 (AV1 + AAC) + met gate wait + 302 adoptFinalUrl sticky pinning + zero HTTP Range header
  {
    const av1Tracks = await createSyntheticDashTrackBuffers("av1");
    let fakeNow = 1_700_000_000_000;
    const metSec = Math.floor((fakeNow - 4_000) / 1000); // 0.5s left on 4.5s met gate -> emits note & waits
    const initialVideoUrl = `https://rr1---sn-origin.googlevideo.com/videoplayback?itag=401&met=${metSec}&clen=${av1Tracks.videoBytes.byteLength}`;
    const pinnedVideoUrl = `https://rr9---sn-pinned.googlevideo.com/videoplayback?itag=401&met=${metSec}&clen=${av1Tracks.videoBytes.byteLength}`;
    const audioUrl = `https://rr1---sn-origin.googlevideo.com/videoplayback?itag=140&met=${metSec}&clen=${av1Tracks.audioBytes.byteLength}`;

    const opfs = createMockOpfs({ quota: 200_000_000 });
    const urlApi = createTrackedUrlApi();
    const net = createGooglevideoRangeFetch({
      videoBytes: av1Tracks.videoBytes,
      audioBytes: av1Tracks.audioBytes,
      redirectFirstTo: pinnedVideoUrl,
    });
    const progressEvents = [];
    const errors = [];
    let handedOffBytes = null;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: net.fetchImpl,
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      now: () => fakeNow,
      progressThrottleMs: 0,
      mediabunnyImpl: mediabunny,
      youtubeMuxConfig: {
        chunkSize: Math.max(512, Math.floor(av1Tracks.videoBytes.byteLength / 3)),
        videoConcurrency: 1,
        audioConcurrency: 1,
      },
      onProgress: (msg) => progressEvents.push(msg),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        const blob = urlApi.activeBlobs.get(msg.blobUrl);
        handedOffBytes = new Uint8Array(await blob.arrayBuffer());
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: 201 };
      },
    });

    try {
      executor.startTask("yt-slo-av1-mp4", {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [initialVideoUrl],
        filename: "av1-4k.mp4",
        mimeType: "video/mp4",
        youtubeMux: {
          videoUrl: initialVideoUrl,
          audioUrl,
          videoSize: av1Tracks.videoBytes.byteLength,
          audioSize: av1Tracks.audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();

      assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
      assert.equal(net.countDuplicates(), 0);
      assert.ok(
        progressEvents.some((e) => e.statusText.includes("等待媒体节点就绪")),
        "must emit met-gate waiting note when within 4.5s window",
      );
      assert.ok(
        net.seenUrls.some((u) => u.startsWith("https://rr9---sn-pinned.googlevideo.com/videoplayback")),
        "subsequent video chunks must adopt 302 redirected googlevideo host via adoptFinalUrl",
      );
      for (const init of net.seenHeaders) {
        assert.equal(init.credentials, "omit");
        assert.equal(init.referrerPolicy, "no-referrer");
        assert.equal(init.cache, "no-store");
        assert.equal(
          Boolean(init.headers && ("Range" in init.headers || "range" in init.headers)),
          false,
          "YouTube requests must use ?range= query params without HTTP Range header",
        );
      }

      const verifyIn = new mediabunny.Input({
        source: new mediabunny.BufferSource(handedOffBytes),
        formats: [mediabunny.MP4],
      });
      try {
        const vt = await verifyIn.getPrimaryVideoTrack();
        const at = await verifyIn.getPrimaryAudioTrack();
        assert.ok(vt && at);
        assert.equal(await vt.getCodec(), "av1");
      } finally {
        verifyIn.dispose();
      }
      assert.equal(opfs.files.size, 0);
    } finally {
      executor.dispose();
    }
  }

  // 2C) WebM (VP9 + Opus) two-phase OPFS lossless muxing through shared dashMuxEngine
  {
    const webmTracks = await createSyntheticWebmTrackBuffers();
    const videoUrl = `https://rr2---sn-webm.googlevideo.com/videoplayback?itag=315&clen=${webmTracks.videoBytes.byteLength}`;
    const audioUrl = `https://rr2---sn-webm.googlevideo.com/videoplayback?itag=251&clen=${webmTracks.audioBytes.byteLength}`;
    const opfs = createMockOpfs({ quota: 200_000_000 });
    const urlApi = createTrackedUrlApi();
    const net = createGooglevideoRangeFetch({
      videoBytes: webmTracks.videoBytes,
      audioBytes: webmTracks.audioBytes,
      videoItag: "315",
      audioItag: "251",
      videoMime: "video/webm",
      audioMime: "audio/webm",
    });
    const modes = [];
    const errors = [];
    let handedOffBytes = null;
    let handedOffMime = "";

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: net.fetchImpl,
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      mediabunnyImpl: mediabunny,
      onYouTubeMuxModeSelected: (_id, mode) => modes.push(mode),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        handedOffMime = msg.mimeType || "";
        const blob = urlApi.activeBlobs.get(msg.blobUrl);
        handedOffBytes = new Uint8Array(await blob.arrayBuffer());
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: 202 };
      },
    });

    try {
      executor.startTask("yt-slo-vp9-webm", {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [videoUrl],
        filename: "DokiTool/vp9-opus.webm",
        mimeType: "video/webm",
        youtubeMux: {
          videoUrl,
          audioUrl,
          videoSize: webmTracks.videoBytes.byteLength,
          audioSize: webmTracks.audioBytes.byteLength,
          outputContainer: "webm",
        },
      });
      await executor.waitForIdle();

      assert.equal(errors.length, 0, `WebM mux errors: ${JSON.stringify(errors)}`);
      assert.deepEqual(modes, ["two_phase_opfs"]);
      assert.equal(handedOffMime, "video/webm");
      assert.equal(net.countDuplicates(), 0);
      assert.equal(opfs.files.size, 0);

      const verifyIn = new mediabunny.Input({
        source: new mediabunny.BufferSource(handedOffBytes),
        formats: [mediabunny.WEBM],
      });
      try {
        const vt = await verifyIn.getPrimaryVideoTrack();
        const at = await verifyIn.getPrimaryAudioTrack();
        assert.ok(vt && at, "WebM output must contain both VP9 video and Opus audio tracks");
        assert.equal(await vt.getCodec(), "vp9");
        assert.equal(await at.getCodec(), "opus");
      } finally {
        verifyIn.dispose();
      }
    } finally {
      executor.dispose();
    }
  }

  // 2D) Non-googlevideo 302 redirect is strictly rejected (never relaxes *.googlevideo.com whitelist)
  {
    const tracks = await createSyntheticDashTrackBuffers("avc");
    const videoUrl = `https://rr1---sn-sec.googlevideo.com/videoplayback?itag=137&clen=${tracks.videoBytes.byteLength}`;
    const audioUrl = `https://rr1---sn-sec.googlevideo.com/videoplayback?itag=140&clen=${tracks.audioBytes.byteLength}`;
    const opfs = createMockOpfs({ quota: 200_000_000 });
    const urlApi = createTrackedUrlApi();
    const errors = [];

    const executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: async (rawUrl) => {
        const resp = new Response(tracks.videoBytes.slice(), {
          status: 200,
          headers: { "Content-Length": String(tracks.videoBytes.byteLength) },
        });
        if (String(rawUrl).includes("itag=137")) {
          Object.defineProperty(resp, "url", {
            value: "https://evil.example.com/videoplayback",
          });
        }
        return resp;
      },
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      mediabunnyImpl: mediabunny,
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload() {
        throw new Error("must not handoff on disallowed redirect");
      },
    });
    try {
      executor.startTask("yt-slo-bad-redir", {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [videoUrl],
        filename: "evil.mp4",
        youtubeMux: {
          videoUrl,
          audioUrl,
          videoSize: tracks.videoBytes.byteLength,
          audioSize: tracks.audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 1);
      assert.ok(
        errors[0].code === "UNWHITELISTED_CDN" ||
          errors[0].code === "DISALLOWED_REDIRECT",
        `expected strict whitelist/redirect error, got ${JSON.stringify(errors[0])}`,
      );
      assert.equal(opfs.files.size, 0, "0 OPFS temp files after rejected redirect");
    } finally {
      executor.dispose();
    }
  }
});

test("[Process SLO 3] Cross-channel contract across direct_file, dash_mux, hls, and batch_zip: 0 duplicate ranges, unified downloading/muxing/saving status & zero-speed post-transfer, burst-spike immunity, and explicit multi-mirror routeSwitch convergence", async () => {
  // 3A) direct_file multi-mirror failover emits explicit routeSwitched -> speed converges without fake spikes
  {
    const total = 10 * 1024 * 1024;
    const payload = makeDeterministicPayload(total, 77);
    const slowMirror = "https://upos-sz-mirrorcos.bilivideo.com/slo-direct.mp4";
    const fastMirror = "https://upos-sz-mirrorali.bilivideo.com/slo-direct.mp4";
    let fakeNow = 1_000;
    const seenRanges = new Map();
    let sawRouteSwitched = false;

    const opfs = createMockOpfs({ quota: 200_000_000 });
    const result = await opfsStreamTransferMod.streamResumableRouteToOpfs({
      taskId: "slo-direct-switch",
      routes: [slowMirror, fastMirror],
      spec: {
        kind: "direct_file",
        apiOrigin: "https://snap.dokitool.com",
        routes: [slowMirror, fastMirror],
        filename: "slo-direct.mp4",
      },
      fetchFn: async (rawUrl, init) => {
        const rangeHdr = init?.headers?.Range || init?.headers?.range || "";
        const parsed = parseTestRangeHeader(rangeHdr, total);
        assert.ok(parsed, `expected Range header, got ${rangeHdr}`);
        const key = `${parsed.start}-${parsed.end}`;
        seenRanges.set(key, (seenRanges.get(key) || 0) + 1);
        const slice = payload.subarray(parsed.start, parsed.end + 1);
        // Primary mirror is sluggish (~100 KB/s) so Chunk 1 explores fastMirror (~10 MB/s)!
        fakeNow += String(rawUrl) === slowMirror ? 10_000 : 400;
        return new Response(slice.slice(), {
          status: 206,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${parsed.start}-${parsed.end}/${total}`,
          },
        });
      },
      openOpfsSink: async (_tid, mime) => {
        const dir = await opfs.storage.getDirectory();
        const name = `slo-${Date.now()}.tmp`;
        const h = await dir.getFileHandle(name, { create: true });
        const w = await h.createWritable();
        let closed = false;
        return {
          tempName: name,
          async write(c) { await w.write(c); },
          async writeAt(pos, c) { await w.write({ type: "write", position: pos, data: c }); },
          async closeAndGetBlob() { closed = true; await w.close(); return h.getFile(); },
          async cleanup() {
            if (!closed) {
              closed = true;
              await w.abort?.().catch(() => {});
            }
            await dir.removeEntry(name).catch(() => {});
          },
        };
      },
      signal: new AbortController().signal,
      maxConcurrency: 2,
      now: () => fakeNow,
      onProgress(info) {
        if (info.routeSwitched) sawRouteSwitched = true;
      },
    });
    await result.sink.cleanup();

    assert.equal(result.byteLength, total);
    assert.equal(sawRouteSwitched, true, "switching from slow mirror to fast mirror must emit routeSwitched: true");
    for (const [k, cnt] of seenRanges.entries()) {
      assert.equal(cnt, 1, `direct_file range ${k} must not be duplicated (got ${cnt})`);
    }
  }

  // 3B) batch_zip transitions downloading -> saving (speed=0) for local ZIP finalize & handoff, and HLS stays downloading -> saving (speed=0)
  {
    const f1 = makeDeterministicPayload(32 * 1024, 1);
    const f2 = makeDeterministicPayload(32 * 1024, 2);
    const opfs = createMockOpfs({ quota: 100_000_000 });
    const urlApi = createTrackedUrlApi();
    const zipProgress = [];
    const hlsProgress = [];
    const errors = [];

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: async (rawUrl) => {
        const s = String(rawUrl);
        if (s.endsWith("playlist.m3u8")) {
          return new Response(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2.0,\nseg0.ts\n#EXTINF:2.0,\nseg1.ts\n#EXT-X-ENDLIST\n",
            { status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl" } },
          );
        }
        const buf = s.includes("1") ? f1 : f2;
        return new Response(buf.slice(), {
          status: 200,
          headers: { "Content-Length": String(buf.byteLength) },
        });
      },
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      progressThrottleMs: 0,
      onProgress: (msg) => {
        if (msg.taskId === "slo-zip") zipProgress.push(msg);
        if (msg.taskId === "slo-hls") hlsProgress.push(msg);
      },
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: 300 };
      },
    });

    try {
      executor.startTask("slo-zip", {
        kind: "batch_zip",
        apiOrigin: "https://snap.dokitool.com",
        routes: [],
        filename: "album.zip",
        mimeType: "application/zip",
        zipEntries: [
          { entryName: "01.jpg", routes: ["https://wx1.sinaimg.cn/1.jpg"], sizeBytes: f1.byteLength },
          { entryName: "02.jpg", routes: ["https://wx1.sinaimg.cn/2.jpg"], sizeBytes: f2.byteLength },
        ],
      });
      executor.startTask("slo-hls", {
        kind: "hls",
        apiOrigin: "https://snap.dokitool.com",
        routes: ["https://video.twimg.com/hls/playlist.m3u8"],
        filename: "clip.ts",
        mimeType: "video/mp2t",
      });
      await executor.waitForIdle();

      assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
      const zipFinalize = zipProgress.find(
        (e) => e.statusText === "正在写入 ZIP 压缩包...",
      );
      assert.ok(zipFinalize, "batch_zip must emit local finalize tick");
      assert.equal(
        zipFinalize.status,
        "saving",
        "batch_zip local ZIP finalize must report status='saving' (not 'downloading')",
      );
      assert.equal(zipFinalize.speed, 0, "batch_zip saving phase must have speed === 0");
      assert.ok(zipProgress.some((e) => e.status === "downloading"));

      assert.ok(hlsProgress.some((e) => e.status === "downloading"));
      const hlsSaving = hlsProgress.filter((e) => e.status === "saving");
      assert.ok(hlsSaving.length > 0);
      for (const s of hlsSaving) assert.equal(s.speed, 0);
      assert.equal(opfs.files.size, 0);
    } finally {
      executor.dispose();
    }
  }

  // 3C) dash_mux (Bilibili) Process SLO: 0 duplicate Range requests, downloading -> muxing (speed=0) -> saving (speed=0), 0 OPFS residue
  {
    const { videoBytes, audioBytes } = await createLargeFragmentedMp4Fixture();
    const vUrl = "https://upos-sz-mirrorcos.bilivideo.com/slo-dash-v.m4s";
    const aUrl = "https://upos-sz-mirrorcos.bilivideo.com/slo-dash-a.m4s";
    const opfs = createMockOpfs({ quota: (videoBytes.byteLength + audioBytes.byteLength) * 3 });
    const urlApi = createTrackedUrlApi();
    const seenDashRanges = { v: new Map(), a: new Map() };
    const progressEvents = [];
    const errors = [];
    let fakeNow = 50_000;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: async (rawUrl, init) => {
        const isV = String(rawUrl) === vUrl;
        const buf = isV ? videoBytes : audioBytes;
        const rangeHdr = init?.headers?.Range || init?.headers?.range || "";
        const parsed = parseTestRangeHeader(rangeHdr, buf.byteLength);
        fakeNow += 120;
        if (parsed) {
          const key = `${parsed.start}-${parsed.end}`;
          const map = isV ? seenDashRanges.v : seenDashRanges.a;
          map.set(key, (map.get(key) || 0) + 1);
          const slice = buf.subarray(parsed.start, parsed.end + 1);
          return new Response(slice.slice(), {
            status: 206,
            headers: {
              "Content-Type": isV ? "video/mp4" : "audio/mp4",
              "Content-Length": String(slice.byteLength),
              "Content-Range": `bytes ${parsed.start}-${parsed.end}/${buf.byteLength}`,
            },
          });
        }
        return new Response(buf.slice(), {
          status: 200,
          headers: {
            "Content-Type": isV ? "video/mp4" : "audio/mp4",
            "Content-Length": String(buf.byteLength),
          },
        });
      },
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      now: () => fakeNow,
      progressThrottleMs: 0,
      mediabunnyImpl: mediabunny,
      onProgress: (msg) => progressEvents.push(msg),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        assert.equal(opfs.files.size, 1);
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
      executor.startTask("slo-dash-mux", {
        kind: "dash_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [vUrl],
        filename: "DokiTool/slo-dash.mp4",
        mimeType: "video/mp4",
        dashMux: {
          videoRoutes: [vUrl],
          audioRoutes: [aUrl],
          videoSize: videoBytes.byteLength,
          audioSize: audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 0, `dash_mux SLO errors: ${JSON.stringify(errors)}`);
      for (const map of [seenDashRanges.v, seenDashRanges.a]) {
        for (const [k, cnt] of map.entries()) {
          assert.equal(cnt, 1, `dash_mux range ${k} must not be duplicated (got ${cnt})`);
        }
      }
      assert.ok(progressEvents.some((e) => e.status === "downloading"));
      const muxEvs = progressEvents.filter((e) => e.status === "muxing");
      const saveEvs = progressEvents.filter((e) => e.status === "saving");
      assert.ok(muxEvs.length > 0 && saveEvs.length > 0);
      for (const m of muxEvs) assert.equal(m.speed, 0);
      for (const s of saveEvs) assert.equal(s.speed, 0);
      assert.equal(opfs.files.size, 0);
    } finally {
      executor.dispose();
    }
  }
});

const SAMPLE_AV1_SEQ_HEADER_OBU = new Uint8Array([
  0x0a, 0x0b, 0x00, 0x00, 0x00, 0x04, 0x3c, 0xfe, 0xcc, 0x6a, 0xf9, 0x80, 0x40,
]);

/**
 * Generates a realistic fragmented AV1+AAC fixture whose first video sample
 * begins with an optional Temporal Delimiter OBU (`0x12 0x00`) followed by a
 * genuine `OBU_SEQUENCE_HEADER` (`obu_type === 1`) and a frame OBU.
 */
async function createRealisticAv1TrackBuffers() {
  const videoTarget = new mediabunny.BufferTarget();
  const videoOut = new mediabunny.Output({
    format: new mediabunny.Mp4OutputFormat({ fastStart: "fragmented" }),
    target: videoTarget,
  });
  const videoSrc = new mediabunny.EncodedVideoPacketSource("av1");
  videoOut.addVideoTrack(videoSrc);
  await videoOut.start();

  // Frame 0: Temporal Delimiter (0x12 0x00) + OBU_SEQUENCE_HEADER + dummy frame OBU (0x32 0x10 ...)
  const frameObu = new Uint8Array(18);
  frameObu[0] = 0x32; // obu_type=6 (OBU_FRAME), has_size_field=1
  frameObu[1] = 16;
  frameObu.fill(0xaa, 2);

  const keyPacket = new Uint8Array(
    2 + SAMPLE_AV1_SEQ_HEADER_OBU.byteLength + frameObu.byteLength,
  );
  keyPacket[0] = 0x12; // Temporal Delimiter OBU
  keyPacket[1] = 0x00;
  keyPacket.set(SAMPLE_AV1_SEQ_HEADER_OBU, 2);
  keyPacket.set(frameObu, 2 + SAMPLE_AV1_SEQ_HEADER_OBU.byteLength);

  const deltaPacket = new Uint8Array(2 + frameObu.byteLength);
  deltaPacket[0] = 0x12;
  deltaPacket[1] = 0x00;
  deltaPacket.set(frameObu, 2);

  const videoCfg = {
    codec: "av01.0.01M.08",
    codedWidth: 320,
    codedHeight: 184,
  };

  for (let i = 0; i < 6; i++) {
    await videoSrc.add(
      new mediabunny.EncodedPacket(
        i === 0 ? keyPacket : deltaPacket,
        i === 0 ? "key" : "delta",
        i * 0.04,
        0.04,
      ),
      i === 0 ? { decoderConfig: videoCfg } : undefined,
    );
  }
  videoSrc.close();
  await videoOut.finalize();

  const audioTarget = new mediabunny.BufferTarget();
  const audioOut = new mediabunny.Output({
    format: new mediabunny.Mp4OutputFormat({ fastStart: "fragmented" }),
    target: audioTarget,
  });
  const audioSrc = new mediabunny.EncodedAudioPacketSource("aac");
  audioOut.addAudioTrack(audioSrc);
  await audioOut.start();
  const audioFrame = new Uint8Array(512);
  audioFrame[0] = 0xde;
  for (let i = 0; i < 6; i++) {
    await audioSrc.add(
      new mediabunny.EncodedPacket(audioFrame, "key", i * 0.04, 0.04),
      i === 0
        ? {
            decoderConfig: {
              codec: "mp4a.40.2",
              numberOfChannels: 2,
              sampleRate: 48000,
              description: new Uint8Array([0x11, 0x90]),
            },
          }
        : undefined,
    );
  }
  audioSrc.close();
  await audioOut.finalize();

  return {
    videoBytes: new Uint8Array(videoTarget.buffer),
    audioBytes: new Uint8Array(audioTarget.buffer),
  };
}

function assertValidPatchedAv1Mp4(mp4Bytes, label) {
  const boxes = inspectAv1ConfigBoxesInMp4(mp4Bytes);
  assert.equal(boxes.length, 1, `${label}: expected exactly 1 av1C box`);
  const av1c = boxes[0];
  assert.ok(
    av1c.payloadLength > 4,
    `${label}: av1C payloadLength must be > 4 (got ${av1c.payloadLength})`,
  );
  assert.equal(
    av1c.payloadLength,
    4 + SAMPLE_AV1_SEQ_HEADER_OBU.byteLength,
    `${label}: av1C payload must equal 4-byte header + Sequence Header OBU`,
  );
  assert.deepEqual(
    Array.from(av1c.configObus),
    Array.from(SAMPLE_AV1_SEQ_HEADER_OBU),
    `${label}: av1C configOBUs must contain exact Sequence Header OBU`,
  );
  const extracted = extractAv1SequenceHeaderObu(av1c.configObus);
  assert.ok(extracted, `${label}: configOBUs must parse as valid OBU_SEQUENCE_HEADER`);
  // Patcher must be idempotent once configOBUs is present
  assert.equal(
    patchAv1ConfigInMp4Buffer(mp4Bytes, SAMPLE_AV1_SEQ_HEADER_OBU),
    null,
    `${label}: already-patched AV1 MP4 must be a safe no-op`,
  );
}

test("[Process SLO 4] AV1 MP4 av1C configOBUs (Apple VideoToolbox -12911 fix): OBU extraction + YouTube two-phase OPFS + Bilibili DASH (StreamTarget & BufferTarget) + YouTube 1x pull-stream fallback (OPFS & BufferTarget)", async () => {
  // 4A) Pure OBU extraction edge cases
  {
    const withTdAndMeta = new Uint8Array([
      0x12, 0x00, // Temporal Delimiter (obu_type=2)
      0x2a, 0x02, 0x01, 0x02, // Metadata OBU (obu_type=5, size=2)
      ...SAMPLE_AV1_SEQ_HEADER_OBU,
      0x32, 0x01, 0xff, // Frame OBU
    ]);
    assert.deepEqual(
      Array.from(extractAv1SequenceHeaderObu(withTdAndMeta)),
      Array.from(SAMPLE_AV1_SEQ_HEADER_OBU),
      "must skip Temporal Delimiter (0x12 0x00) and Metadata OBUs to extract OBU_SEQUENCE_HEADER",
    );
    assert.equal(
      extractAv1SequenceHeaderObu(new Uint8Array([0x8a, 0x01, 0x00])),
      null,
      "must reject OBU with forbidden MSB=1",
    );
    assert.equal(
      extractAv1SequenceHeaderObu(new Uint8Array([0x08, 0x00, 0x00])),
      null,
      "must reject OBU without obu_has_size_field",
    );
    const fullAv1C = new Uint8Array([
      0x81, 0x01, 0x0c, 0x00,
      ...SAMPLE_AV1_SEQ_HEADER_OBU,
    ]);
    assert.deepEqual(
      Array.from(extractAv1SequenceHeaderFromAv1C(fullAv1C)),
      Array.from(SAMPLE_AV1_SEQ_HEADER_OBU),
      "fallback av1C description extractor must recover Sequence Header OBU",
    );
    assert.equal(
      patchAv1ConfigInMoov(new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]), SAMPLE_AV1_SEQ_HEADER_OBU),
      null,
      "empty moov without av1C must return null",
    );
  }

  const av1Tracks = await createRealisticAv1TrackBuffers();

  // 4B) YouTube two-phase OPFS (`youtube_mux` -> dashMuxEngine StreamTarget)
  {
    const videoUrl = `https://rr1---sn-av1c.googlevideo.com/videoplayback?itag=399&clen=${av1Tracks.videoBytes.byteLength}`;
    const audioUrl = `https://rr1---sn-av1c.googlevideo.com/videoplayback?itag=140&clen=${av1Tracks.audioBytes.byteLength}`;
    const opfs = createMockOpfs({ quota: 200_000_000 });
    const urlApi = createTrackedUrlApi();
    const net = createGooglevideoRangeFetch({
      videoBytes: av1Tracks.videoBytes,
      audioBytes: av1Tracks.audioBytes,
      videoItag: "399",
      audioItag: "140",
    });
    const modes = [];
    const errors = [];
    let handedOffBytes = null;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: net.fetchImpl,
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      mediabunnyImpl: mediabunny,
      onYouTubeMuxModeSelected: (_id, mode) => modes.push(mode),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        const blob = urlApi.activeBlobs.get(msg.blobUrl);
        handedOffBytes = new Uint8Array(await blob.arrayBuffer());
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: 401 };
      },
    });
    try {
      executor.startTask("yt-av1c-twophase", {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [videoUrl],
        filename: "yt-av1c.mp4",
        mimeType: "video/mp4",
        youtubeMux: {
          videoUrl,
          audioUrl,
          videoSize: av1Tracks.videoBytes.byteLength,
          audioSize: av1Tracks.audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
      assert.deepEqual(modes, ["two_phase_opfs"]);
      assert.ok(handedOffBytes && handedOffBytes.byteLength > 0);
      assertValidPatchedAv1Mp4(handedOffBytes, "youtube_mux two_phase_opfs");

      const verifyIn = new mediabunny.Input({
        source: new mediabunny.BufferSource(handedOffBytes),
        formats: [mediabunny.MP4],
      });
      try {
        assert.equal(await (await verifyIn.getPrimaryVideoTrack()).getCodec(), "av1");
        assert.equal(await (await verifyIn.getPrimaryAudioTrack()).getCodec(), "aac");
      } finally {
        verifyIn.dispose();
      }
      assert.equal(opfs.files.size, 0);
    } finally {
      executor.dispose();
    }
  }

  // 4C) Bilibili AV1 DASH (`dash_mux` -> both StreamTarget OPFS and BufferTarget fallback)
  for (const useOpfs of [true, false]) {
    const vUrl = "https://upos-sz-mirrorcos.bilivideo.com/av1c-dash-v.m4s";
    const aUrl = "https://upos-sz-mirrorcos.bilivideo.com/av1c-dash-a.m4s";
    const opfs = useOpfs ? createMockOpfs({ quota: 200_000_000 }) : null;
    const urlApi = createTrackedUrlApi();
    const errors = [];
    let handedOffBytes = null;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: async (rawUrl) => {
        const isV = String(rawUrl) === vUrl;
        const buf = isV ? av1Tracks.videoBytes : av1Tracks.audioBytes;
        return new Response(buf.slice(), {
          status: 200,
          headers: {
            "Content-Type": isV ? "video/mp4" : "audio/mp4",
            "Content-Length": String(buf.byteLength),
          },
        });
      },
      opfsStorage: useOpfs ? opfs.storage : null,
      webLocks: useOpfs ? opfs.locks : null,
      urlApi,
      mediabunnyImpl: mediabunny,
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        const blob = urlApi.activeBlobs.get(msg.blobUrl);
        handedOffBytes = new Uint8Array(await blob.arrayBuffer());
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: useOpfs ? 402 : 403 };
      },
    });
    try {
      executor.startTask(useOpfs ? "bili-av1c-stream" : "bili-av1c-buffer", {
        kind: "dash_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [vUrl],
        filename: "bili-av1c.mp4",
        mimeType: "video/mp4",
        dashMux: {
          videoRoutes: [vUrl],
          audioRoutes: [aUrl],
          videoSize: av1Tracks.videoBytes.byteLength,
          audioSize: av1Tracks.audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 0, `unexpected errors (useOpfs=${useOpfs}): ${JSON.stringify(errors)}`);
      assert.ok(handedOffBytes && handedOffBytes.byteLength > 0);
      assertValidPatchedAv1Mp4(
        handedOffBytes,
        useOpfs ? "dash_mux StreamTarget OPFS" : "dash_mux BufferTarget",
      );
      if (opfs) assert.equal(opfs.files.size, 0);
    } finally {
      executor.dispose();
    }
  }

  // 4D) YouTube 1x pull-streaming fallback (`youtubeHelperCore.js` -> both OPFS StreamTarget & BufferTarget)
  for (const mode of ["low_quota_opfs", "no_opfs_buffer"]) {
    const videoUrl = `https://rr2---sn-av1c-fb.googlevideo.com/videoplayback?itag=399&clen=${av1Tracks.videoBytes.byteLength}`;
    const audioUrl = `https://rr2---sn-av1c-fb.googlevideo.com/videoplayback?itag=140&clen=${av1Tracks.audioBytes.byteLength}`;
    const totalInput = av1Tracks.videoBytes.byteLength + av1Tracks.audioBytes.byteLength;
    const opfs =
      mode === "low_quota_opfs"
        ? createMockOpfs({ quota: Math.floor(totalInput * 1.6) }) // < 2.2x -> triggers 1x pull fallback in OPFS
        : null;
    const urlApi = createTrackedUrlApi();
    const net = createGooglevideoRangeFetch({
      videoBytes: av1Tracks.videoBytes,
      audioBytes: av1Tracks.audioBytes,
      videoItag: "399",
      audioItag: "140",
    });
    const modes = [];
    const errors = [];
    let handedOffBytes = null;

    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: net.fetchImpl,
      opfsStorage: opfs ? opfs.storage : null,
      webLocks: opfs ? opfs.locks : null,
      urlApi,
      mediabunnyImpl: mediabunny,
      onYouTubeMuxModeSelected: (_id, m) => modes.push(m),
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        const blob = urlApi.activeBlobs.get(msg.blobUrl);
        handedOffBytes = new Uint8Array(await blob.arrayBuffer());
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: mode === "low_quota_opfs" ? 404 : 405 };
      },
    });
    try {
      executor.startTask(`yt-av1c-fallback-${mode}`, {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [videoUrl],
        filename: `yt-av1c-${mode}.mp4`,
        mimeType: "video/mp4",
        youtubeMux: {
          videoUrl,
          audioUrl,
          videoSize: av1Tracks.videoBytes.byteLength,
          audioSize: av1Tracks.audioBytes.byteLength,
          outputContainer: "mp4",
        },
      });
      await executor.waitForIdle();
      assert.equal(errors.length, 0, `unexpected errors (${mode}): ${JSON.stringify(errors)}`);
      assert.deepEqual(modes, ["pull_stream_fallback"]);
      assert.ok(handedOffBytes && handedOffBytes.byteLength > 0);
      assertValidPatchedAv1Mp4(handedOffBytes, `youtube_mux pull_stream_fallback (${mode})`);
      const verifyIn = new mediabunny.Input({
        source: new mediabunny.BufferSource(handedOffBytes),
        formats: [mediabunny.MP4],
      });
      try {
        assert.equal(await (await verifyIn.getPrimaryVideoTrack()).getCodec(), "av1");
        assert.equal(await (await verifyIn.getPrimaryAudioTrack()).getCodec(), "aac");
      } finally {
        verifyIn.dispose();
      }
      if (opfs) assert.equal(opfs.files.size, 0);
    } finally {
      executor.dispose();
    }
  }
});

test("[Process SLO 5] ETA totalIsExact end-to-end suppression for estimated totals & youtubeMuxDownload response validation hardening", async () => {
  // 5A) Direct formatRemainingEta unit check with totalIsExact
  assert.equal(
    uiTargetHelpersMod.formatRemainingEta(
      2 * 1024 * 1024,
      10 * 1024 * 1024,
      1024 * 1024,
      "downloading",
      true,
    ),
    "剩余 8 秒",
  );
  assert.equal(
    uiTargetHelpersMod.formatRemainingEta(
      2 * 1024 * 1024,
      10 * 1024 * 1024,
      1024 * 1024,
      "downloading",
      false,
    ),
    "",
    "estimated-only total (totalIsExact === false) must never fabricate an ETA countdown",
  );

  // 5B) End-to-end propagation: direct_file without Content-Length (only spec.sizeBytes estimate)
  //     flows totalIsExact: false through offscreen -> downloadCoordinator -> task -> formatRemainingEta === ""
  {
    const chunkA = makeDeterministicPayload(512 * 1024, 11);
    const chunkB = makeDeterministicPayload(512 * 1024, 12);
    const estimatedTotal = 4 * 1024 * 1024;
    const opfs = createMockOpfs({ quota: 50_000_000 });
    const urlApi = createTrackedUrlApi();
    const tasksMap = new Map();
    let fakeNow = 10_000;
    const observedCoordinatorTasks = [];

    const storage = storageMod.createExtensionStorage({
      chromeStorage: {
        local: {
          async get() { return {}; },
          async set() {},
        },
      },
    });
    const coordinator = downloadCoordinatorMod.createDownloadCoordinator({
      chromeApi: { runtime: { id: "test-ext-id" } },
      storage,
      nowFn: () => fakeNow,
      offscreenIdleCloseMs: 60_000,
      isDisposed: () => false,
      nextId: (p) => `${p}-1`,
      tasks: tasksMap,
      parseAbortControllers: new Map(),
      pendingBlobDownloads: new Map(),
      insertOrUpdateTask: (t) => tasksMap.set(t.taskId, t),
      countActiveTasks: () => 1,
      trackBackgroundJob: (p) => p,
      notifyIfCompletelyIdle: () => {},
      updateBadge: () => {},
      broadcastTasksUpdated: async () => {
        const t = tasksMap.get("task-est-1");
        if (t) observedCoordinatorTasks.push({ ...t });
      },
      syncDynamicDnrRules: async () => [],
      resolveExtraAllowedMediaOrigins: async () => [],
      prepareSpecForDispatch: async () => ({ ok: false }),
    });
    tasksMap.set("task-est-1", {
      taskId: "task-est-1",
      title: "Estimated Size Video",
      filename: "est.mp4",
      platform: "douyin",
      status: "downloading",
      statusText: "正在准备下载...",
      percent: 0,
      loaded: 0,
      total: estimatedTotal,
      speed: 0,
      createdAt: fakeNow,
      updatedAt: fakeNow,
    });

    const progressMsgs = [];
    const errors = [];
    let executor;
    executor = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: async () => {
        // Respond 200 OK WITHOUT Content-Length (streaming estimated total only)
        const stream = new ReadableStream({
          async start(controller) {
            fakeNow += 300;
            controller.enqueue(chunkA);
            await new Promise((r) => setTimeout(r, 5));
            fakeNow += 300;
            controller.enqueue(chunkB);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      },
      opfsStorage: opfs.storage,
      webLocks: opfs.locks,
      urlApi,
      now: () => fakeNow,
      progressThrottleMs: 0,
      onProgress: (msg) => {
        progressMsgs.push(msg);
        void coordinator.handleOffscreenMessage(msg);
      },
      onError: (msg) => errors.push(msg),
      async handoffBlobDownload(msg) {
        setTimeout(() => {
          executor.releaseBlob({
            taskId: msg.taskId,
            blobUrl: msg.blobUrl,
            opfsTempName: msg.opfsTempName,
          });
        }, 0);
        return { chromeDownloadId: 501 };
      },
    });
    try {
      executor.startTask("task-est-1", {
        kind: "direct_file",
        apiOrigin: "https://snap.dokitool.com",
        routes: ["https://v3-web.douyinvod.com/est-video.mp4"],
        filename: "est.mp4",
        mimeType: "video/mp4",
        sizeBytes: estimatedTotal,
      });
      await executor.waitForIdle();
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
      const dlMsgs = progressMsgs.filter((m) => m.status === "downloading" && m.loaded > 0);
      assert.ok(dlMsgs.length >= 1);
      for (const m of dlMsgs) {
        assert.equal(m.total, estimatedTotal);
        assert.equal(
          m.totalIsExact,
          false,
          "direct_file without Content-Length must propagate totalIsExact: false",
        );
      }
      const coordDlTasks = observedCoordinatorTasks.filter(
        (t) => t.status === "downloading" && t.loaded > 0,
      );
      assert.ok(coordDlTasks.length >= 1);
      for (const t of coordDlTasks) {
        assert.equal(t.totalIsExact, false);
        assert.equal(
          uiTargetHelpersMod.formatRemainingEta(
            t.loaded,
            t.total,
            t.speed || 1024 * 1024,
            t.status,
            t.totalIsExact,
          ),
          "",
          "SidePanel ETA must stay hidden when task.totalIsExact === false",
        );
      }
    } finally {
      executor.dispose();
      coordinator.dispose();
    }
  }

  // 5C) youtubeMuxDownload lightweight response validation:
  //     - preserves 200 OK without Content-Range
  //     - accepts 206 with exact Content-Range
  //     - rejects 206 missing Content-Range / mismatched Content-Range / 200 with mismatched Content-Range
  //     - rejects 200/206 text/html error page on both chunk fetch and range=0-0 probe
  {
    const sampleTrack = makeDeterministicPayload(64 * 1024, 99);
    const baseSpec = {
      kind: "youtube_mux",
      apiOrigin: "https://snap.dokitool.com",
      routes: [],
      filename: "check.mp4",
      youtubeMux: {
        videoUrl: `https://rr1---sn-val.googlevideo.com/videoplayback?itag=399&clen=${sampleTrack.byteLength}`,
        audioUrl: `https://rr1---sn-val.googlevideo.com/videoplayback?itag=140&clen=1024`,
        outputContainer: "mp4",
      },
    };

    const runFetchTrack = async ({ url, estimatedSize, fetchFn }) => {
      const opfs = createMockOpfs({ quota: 50_000_000 });
      const openOpfsSink = async (tid, mime, tag) => {
        const dir = await opfs.storage.getDirectory();
        const name = `${tid}-${tag || "t"}.tmp`;
        const h = await dir.getFileHandle(name, { create: true });
        const w = await h.createWritable();
        let closed = false;
        return {
          tempName: name,
          async write(c) { await w.write(c); },
          async writeAt(pos, c) { await w.write({ type: "write", position: pos, data: c }); },
          async closeAndGetBlob() { closed = true; await w.close(); return h.getFile(); },
          async cleanup() {
            if (!closed) {
              closed = true;
              await w.abort?.().catch(() => {});
            }
            await dir.removeEntry(name).catch(() => {});
          },
        };
      };
      try {
        const res = await youtubeMuxMod.fetchYouTubeTrackToOpfs({
          taskId: "yt-val",
          spec: baseSpec,
          trackParams: {
            role: "video",
            routes: [url],
            estimatedSize,
            signal: new AbortController().signal,
            onProgress() {},
          },
          fetchFn,
          openOpfsSink,
          chunkSizeBytes: 32 * 1024,
          concurrency: 2,
          maxRetries: 0,
          retryBaseDelayMs: 0,
        });
        await res.sink.cleanup();
        return { ok: true, byteLength: res.byteLength, leftoverFiles: opfs.files.size };
      } catch (err) {
        return { ok: false, err, leftoverFiles: opfs.files.size };
      }
    };

    // (1) Normal Googlevideo `?range=` returning 200 OK without Content-Range succeeds
    const r200 = await runFetchTrack({
      url: baseSpec.youtubeMux.videoUrl,
      estimatedSize: sampleTrack.byteLength,
      fetchFn: async (rawUrl) => {
        const [s, e] = new URL(String(rawUrl)).searchParams.get("range").split("-").map(Number);
        const slice = sampleTrack.subarray(s, e + 1);
        return new Response(slice.slice(), {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Length": String(slice.byteLength) },
        });
      },
    });
    assert.equal(r200.ok, true);
    assert.equal(r200.byteLength, sampleTrack.byteLength);
    assert.equal(r200.leftoverFiles, 0);

    // (2) Valid 206 Partial Content with exact matching Content-Range succeeds
    const r206Ok = await runFetchTrack({
      url: baseSpec.youtubeMux.videoUrl,
      estimatedSize: sampleTrack.byteLength,
      fetchFn: async (rawUrl) => {
        const [s, e] = new URL(String(rawUrl)).searchParams.get("range").split("-").map(Number);
        const slice = sampleTrack.subarray(s, e + 1);
        return new Response(slice.slice(), {
          status: 206,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${s}-${e}/${sampleTrack.byteLength}`,
          },
        });
      },
    });
    assert.equal(r206Ok.ok, true);
    assert.equal(r206Ok.byteLength, sampleTrack.byteLength);
    assert.equal(r206Ok.leftoverFiles, 0);

    // (3) 206 missing Content-Range is rejected
    const r206Missing = await runFetchTrack({
      url: baseSpec.youtubeMux.videoUrl,
      estimatedSize: sampleTrack.byteLength,
      fetchFn: async (rawUrl) => {
        const [s, e] = new URL(String(rawUrl)).searchParams.get("range").split("-").map(Number);
        const slice = sampleTrack.subarray(s, e + 1);
        return new Response(slice.slice(), {
          status: 206,
          headers: { "Content-Type": "video/mp4", "Content-Length": String(slice.byteLength) },
        });
      },
    });
    assert.equal(r206Missing.ok, false);
    assert.equal(r206Missing.err.code, "MUX_CONTENT_RANGE_MISMATCH");
    assert.equal(r206Missing.leftoverFiles, 0);

    // (4) 206 with mismatched start/end/total Content-Range is rejected
    const r206Mismatch = await runFetchTrack({
      url: baseSpec.youtubeMux.videoUrl,
      estimatedSize: sampleTrack.byteLength,
      fetchFn: async (rawUrl) => {
        const [s, e] = new URL(String(rawUrl)).searchParams.get("range").split("-").map(Number);
        const slice = sampleTrack.subarray(s, e + 1);
        return new Response(slice.slice(), {
          status: 206,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${s}-${e}/${sampleTrack.byteLength + 100}`,
          },
        });
      },
    });
    assert.equal(r206Mismatch.ok, false);
    assert.equal(r206Mismatch.err.code, "MUX_CONTENT_RANGE_MISMATCH");
    assert.equal(r206Mismatch.leftoverFiles, 0);

    // (5) 200 carrying a mismatched Content-Range header is also rejected
    const r200BadCr = await runFetchTrack({
      url: baseSpec.youtubeMux.videoUrl,
      estimatedSize: sampleTrack.byteLength,
      fetchFn: async (rawUrl) => {
        const [s, e] = new URL(String(rawUrl)).searchParams.get("range").split("-").map(Number);
        const slice = sampleTrack.subarray(s, e + 1);
        return new Response(slice.slice(), {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${s + 1}-${e}/${sampleTrack.byteLength}`,
          },
        });
      },
    });
    assert.equal(r200BadCr.ok, false);
    assert.equal(r200BadCr.err.code, "MUX_CONTENT_RANGE_MISMATCH");
    assert.equal(r200BadCr.leftoverFiles, 0);

    // (6) text/html error page on chunk fetch is rejected
    const rHtmlChunk = await runFetchTrack({
      url: baseSpec.youtubeMux.videoUrl,
      estimatedSize: sampleTrack.byteLength,
      fetchFn: async () =>
        new Response("<html><body>Blocked</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    });
    assert.equal(rHtmlChunk.ok, false);
    assert.equal(rHtmlChunk.err.code, "MUX_INVALID_CONTENT_TYPE");
    assert.equal(rHtmlChunk.leftoverFiles, 0);

    // (7) text/html error page on range=0-0 size probe (no clen / no estimatedSize) is rejected
    const rHtmlProbe = await runFetchTrack({
      url: "https://rr1---sn-val.googlevideo.com/videoplayback?itag=399",
      estimatedSize: 0,
      fetchFn: async () =>
        new Response("<!doctype html><title>Error</title>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=UTF-8" },
        }),
    });
    assert.equal(rHtmlProbe.ok, false);
    assert.equal(rHtmlProbe.err.code, "MUX_INVALID_CONTENT_TYPE");
    assert.equal(rHtmlProbe.leftoverFiles, 0);
  }
});
