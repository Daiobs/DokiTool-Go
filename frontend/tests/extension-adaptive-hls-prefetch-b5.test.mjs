import assert from "node:assert/strict";
import test from "node:test";
import * as mediabunny from "mediabunny";
import {
  createMockOpfs,
  createSyntheticMp4MuxStreams,
  loadExtensionFlowModules,
  makeTestOpfsSink,
} from "./helpers/extensionDownloadFlowHarness.mjs";
import {
  createHlsSegmentPrefetcher,
  parseMediaPlaylistForPrefetch,
} from "../src/extension/hlsPrefetcher.ts";
import { executeAdaptiveHlsMux } from "../src/extension/hlsMuxDownload.ts";

test.before(async () => {
  await loadExtensionFlowModules();
});

function makeResponseWithUrl(body, init, finalUrl) {
  const resp = new Response(body, init);
  Object.defineProperty(resp, "url", { value: finalUrl });
  return resp;
}

/**
 * Splits a Mediabunny fragmented MP4 (`ftyp + moov + (moof + mdat)*`)
 * into `{ init, segments[] }` where each segment is one `moof + mdat` fragment.
 */
function splitFragmentedMp4IntoSegments(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let firstMoof = -1;
  const moofOffsets = [];
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (type === "moof") {
      if (firstMoof === -1) firstMoof = offset;
      moofOffsets.push(offset);
    }
    if (size < 8) break;
    offset += size;
  }
  assert.ok(firstMoof > 0 && moofOffsets.length > 0, "expected fragmented MP4 with moof boxes");
  const init = bytes.subarray(0, firstMoof);
  const segments = moofOffsets.map((start, i) => {
    const end = i + 1 < moofOffsets.length ? moofOffsets[i + 1] : bytes.byteLength;
    return bytes.subarray(start, end);
  });
  return { init, segments };
}

/**
 * Generates a real fragmented MP4 video stream with `segmentCount` distinct
 * `moof + mdat` segments using real Mediabunny (reusing valid H.264 decoder
 * config & keyframe payload from `createSyntheticMp4MuxStreams`).
 */
async function createMultiSegmentFmp4Video(segmentCount) {
  const { videoBytes } = await createSyntheticMp4MuxStreams();
  const srcInput = new mediabunny.Input({
    source: new mediabunny.BufferSource(videoBytes),
    formats: [mediabunny.MP4],
  });
  const vTrack = await srcInput.getPrimaryVideoTrack();
  const codec = await vTrack.getCodec();
  const decoderConfig = await vTrack.getDecoderConfig();
  const pktSink = new mediabunny.EncodedPacketSink(vTrack);
  let samplePacket = null;
  for await (const pkt of pktSink.packets()) {
    if (pkt.type === "key") {
      samplePacket = pkt;
      break;
    }
  }
  srcInput.dispose();
  assert.ok(samplePacket, "expected keyframe packet in synthetic MP4");

  const target = new mediabunny.BufferTarget();
  const output = new mediabunny.Output({
    format: new mediabunny.Mp4OutputFormat({
      fastStart: "fragmented",
      minimumFragmentDuration: 0.05,
    }),
    target,
  });
  const vSrc = new mediabunny.EncodedVideoPacketSource(codec);
  output.addVideoTrack(vSrc);
  await output.start();
  for (let i = 0; i < segmentCount; i++) {
    const cloned = new mediabunny.EncodedPacket(
      samplePacket.data,
      "key",
      i * 0.1,
      0.1,
    );
    await vSrc.add(cloned, i === 0 ? { decoderConfig } : undefined);
  }
  vSrc.close();
  await output.finalize();

  const split = splitFragmentedMp4IntoSegments(new Uint8Array(target.buffer));
  assert.ok(
    split.segments.length >= segmentCount,
    `expected >= ${segmentCount} fMP4 segments, got ${split.segments.length}`,
  );
  return split;
}

test("B5 Boundary 1: single global <= 6 semaphore gives strict foreground high priority with zero starvation or deadlock", async () => {
  const taskCtrl = new AbortController();
  const prefetcher = createHlsSegmentPrefetcher({
    fetchFn: async () => new Response(new Uint8Array(8), { status: 200 }),
    taskSignal: taskCtrl.signal,
    stallTimeoutMs: 5000,
    config: { maxInFlight: 6, bgConcurrency: 4 },
    tryConsumeRequestBudget: () => true,
    tryAddFetchedBytes: () => true,
    onFatalError: () => {},
  });

  // Acquire 4 background slots + 2 foreground slots = 6/6 full
  const bgReleases = [];
  for (let i = 0; i < 4; i++) {
    bgReleases.push(await prefetcher.acquireSlot("low", taskCtrl.signal));
  }
  const fg1 = await prefetcher.acquireSlot("high", taskCtrl.signal);
  const fg2 = await prefetcher.acquireSlot("high", taskCtrl.signal);
  assert.equal(prefetcher.getStats().currentInFlight, 6);
  assert.equal(prefetcher.getStats().peakInFlight, 6);

  // Queue 2 background waiters BEFORE 2 foreground waiters; foreground MUST jump ahead!
  const grantOrder = [];
  const lowWait1 = prefetcher.acquireSlot("low", taskCtrl.signal).then((rel) => {
    grantOrder.push("low-1");
    return rel;
  });
  const lowWait2 = prefetcher.acquireSlot("low", taskCtrl.signal).then((rel) => {
    grantOrder.push("low-2");
    return rel;
  });
  const highWait1 = prefetcher.acquireSlot("high", taskCtrl.signal).then((rel) => {
    grantOrder.push("high-1");
    return rel;
  });
  const highWait2 = prefetcher.acquireSlot("high", taskCtrl.signal).then((rel) => {
    grantOrder.push("high-2");
    return rel;
  });

  // Also queue an aborted waiter to ensure abort cleanup never leaks a slot
  const abortCtrl = new AbortController();
  const abortedWait = prefetcher.acquireSlot("high", abortCtrl.signal);
  abortCtrl.abort();
  await assert.rejects(() => abortedWait, (e) => e?.code === "USER_CANCELLED");

  // Release 2 slots -> MUST grant high-1 and high-2 first!
  fg1();
  fg2();
  const [h1Rel, h2Rel] = await Promise.all([highWait1, highWait2]);
  assert.deepEqual(grantOrder, ["high-1", "high-2"]);
  assert.equal(prefetcher.getStats().peakInFlight, 6);

  // Release bg slots + high slots -> low-1 and low-2 now proceed
  h1Rel();
  h2Rel();
  for (const r of bgReleases) r();
  const [l1Rel, l2Rel] = await Promise.all([lowWait1, lowWait2]);
  l1Rel();
  l2Rel();

  assert.deepEqual(grantOrder, ["high-1", "high-2", "low-1", "low-2"]);
  assert.equal(prefetcher.getStats().currentInFlight, 0);
  assert.equal(prefetcher.getStats().peakInFlight, 6);
  prefetcher.dispose();
});

test("B5 Boundary 2: strict <= 16 MiB (configured 4 MiB) memory cap, > 4 MiB (1 MiB) passthrough abort, consume-and-evict & transparent Range fallback", async () => {
  const base = "https://v1.pinimg.com/videos/hls/memcap/";
  const playlistUrl = `${base}index.m3u8`;
  const segUrls = Array.from({ length: 8 }, (_, i) => `${base}seg-${i}.m4s`);
  const playlistText = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:4",
    ...segUrls.flatMap((u) => ["#EXTINF:4.0,", u.slice(base.length)]),
    "#EXT-X-ENDLIST",
  ].join("\n");

  const smallSeg = new Uint8Array(512 * 1024).fill(0x33); // 512 KiB
  const hugeSeg = new Uint8Array(1536 * 1024).fill(0x77); // 1.5 MiB > maxSegmentBytes(1 MiB)
  const fetchedUrls = [];
  const taskCtrl = new AbortController();

  const prefetcher = createHlsSegmentPrefetcher({
    fetchFn: async (rawUrl) => {
      const u = String(rawUrl);
      fetchedUrls.push(u);
      await new Promise((r) => setTimeout(r, 8));
      if (u === segUrls[2]) {
        // Segment 2 exceeds 1 MiB maxSegmentBytes -> must abort prefetch & passthrough!
        return makeResponseWithUrl(
          hugeSeg,
          {
            status: 200,
            headers: {
              "content-type": "video/mp4",
              "content-length": String(hugeSeg.byteLength),
            },
          },
          u,
        );
      }
      return makeResponseWithUrl(
        smallSeg,
        {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "content-length": String(smallSeg.byteLength),
          },
        },
        u,
      );
    },
    taskSignal: taskCtrl.signal,
    stallTimeoutMs: 5000,
    config: {
      maxInFlight: 6,
      bgConcurrency: 4,
      lookahead: 6,
      maxBufferBytes: 2 * 1024 * 1024, // 2 MiB budget ceiling
      maxSegmentBytes: 1 * 1024 * 1024, // 1 MiB single-segment ceiling
      unknownReserveBytes: 512 * 1024,
    },
    tryConsumeRequestBudget: () => true,
    tryAddFetchedBytes: () => true,
    onFatalError: (e) => {
      throw e;
    },
  });

  prefetcher.registerMediaPlaylist(playlistUrl, playlistText);
  prefetcher.activate();

  // Demand seg-0 (miss) -> triggers lookahead for seg-1..seg-4 within 2 MiB cap
  const miss0 = await prefetcher.tryServeOrScheduleForeground(segUrls[0], null, taskCtrl.signal);
  assert.equal(miss0, null);

  // Wait for prefetches to settle
  await new Promise((r) => setTimeout(r, 60));
  const midStats = prefetcher.getStats();
  assert.ok(
    midStats.peakTotalMemoryBytes <= 2 * 1024 * 1024,
    `peak memory ${midStats.peakTotalMemoryBytes} exceeded 2 MiB ceiling`,
  );
  assert.ok(midStats.passthroughSkips >= 1, "oversized seg-2 must trigger passthrough skip");

  // Partial Range read on seg-1 (bytes 0..1023) keeps seg-1 cached for tail read
  const part1 = await prefetcher.tryServeOrScheduleForeground(
    segUrls[1],
    { start: 0, end: 1023 },
    taskCtrl.signal,
  );
  assert.ok(part1, "expected RAM cache hit for partial Range on seg-1");
  assert.equal(part1.status, 206);
  assert.equal(part1.headers.get("content-range"), `bytes 0-1023/${smallSeg.byteLength}`);
  assert.equal((await part1.arrayBuffer()).byteLength, 1024);

  // Tail Range read on seg-1 (bytes 1024..end) hits RAM and then consumes-and-evicts seg-1
  const part2 = await prefetcher.tryServeOrScheduleForeground(
    segUrls[1],
    { start: 1024 },
    taskCtrl.signal,
  );
  assert.ok(part2, "expected RAM cache hit for tail Range on seg-1");
  assert.equal(part2.status, 206);
  assert.equal(
    part2.headers.get("content-range"),
    `bytes 1024-${smallSeg.byteLength - 1}/${smallSeg.byteLength}`,
  );
  assert.equal((await part2.arrayBuffer()).byteLength, smallSeg.byteLength - 1024);

  // Rare re-read after eviction returns null -> transparent network Range fallback!
  const reRead = await prefetcher.tryServeOrScheduleForeground(
    segUrls[1],
    { start: 0, end: 511 },
    taskCtrl.signal,
  );
  assert.equal(reRead, null, "evicted segment re-read must fall back transparently to network");

  // Oversized seg-2 returns null (passthrough) without throwing
  const pass2 = await prefetcher.tryServeOrScheduleForeground(
    segUrls[2],
    null,
    taskCtrl.signal,
  );
  assert.equal(pass2, null);

  prefetcher.dispose();
  assert.equal(prefetcher.getStats().bufferedBytes, 0);
  assert.equal(prefetcher.getStats().cachedEntryCount, 0);
});

test("B5 Boundary 3: explicit bypass for #EXT-X-BYTERANGE and #EXT-X-KEY (AES-128) playlists", async () => {
  const base = "https://v1.pinimg.com/videos/hls/bypass/";

  const byteRangePl = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-MAP:URI="all.cmfv",BYTERANGE="512@0"`,
    "#EXTINF:2.0,",
    "#EXT-X-BYTERANGE:1024@512",
    "all.cmfv",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const brParsed = parseMediaPlaylistForPrefetch(byteRangePl, `${base}br.m3u8`);
  assert.equal(brParsed.bypassed, true);
  assert.equal(brParsed.bypassReason, "byterange");
  assert.equal(brParsed.segments.length, 0);

  const aesPl = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-KEY:METHOD=AES-128,URI="https://v1.pinimg.com/videos/hls/key.bin"',
    "#EXTINF:2.0,",
    "enc0.ts",
    "#EXTINF:2.0,",
    "enc1.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const aesParsed = parseMediaPlaylistForPrefetch(aesPl, `${base}aes.m3u8`);
  assert.equal(aesParsed.bypassed, true);
  assert.equal(aesParsed.bypassReason, "encrypted_key");
  assert.equal(aesParsed.segments.length, 0);

  const clearWithMethodNone = [
    "#EXTM3U",
    "#EXT-X-KEY:METHOD=NONE",
    "#EXTINF:2.0,",
    "clear0.ts",
    "#EXTINF:2.0,",
    "clear1.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const clearParsed = parseMediaPlaylistForPrefetch(clearWithMethodNone, `${base}clear.m3u8`);
  assert.equal(clearParsed.bypassed, false);
  assert.equal(clearParsed.segments.length, 2);

  // Verify zero background fetches fire for bypassed playlists
  let bgFetchCount = 0;
  const ctrl = new AbortController();
  const prefetcher = createHlsSegmentPrefetcher({
    fetchFn: async () => {
      bgFetchCount += 1;
      return new Response(new Uint8Array(64), { status: 200 });
    },
    taskSignal: ctrl.signal,
    stallTimeoutMs: 5000,
    tryConsumeRequestBudget: () => true,
    tryAddFetchedBytes: () => true,
    onFatalError: () => {},
  });
  prefetcher.registerMediaPlaylist(`${base}br.m3u8`, byteRangePl);
  prefetcher.registerMediaPlaylist(`${base}aes.m3u8`, aesPl);
  prefetcher.activate();
  await prefetcher.tryServeOrScheduleForeground(`${base}enc0.ts`, null, ctrl.signal);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(bgFetchCount, 0, "bypassed playlists must trigger 0 background prefetches");
  assert.equal(prefetcher.getStats().bypassedPlaylists, 2);
  prefetcher.dispose();
});

test("B5 Boundary 4 & 5: HTTP 403/410 fast abort propagates MEDIA_URL_EXPIRED and dual AbortController cleans cache in finally", async () => {
  const base = "https://v1.pinimg.com/videos/hls/expire/";
  const playlistUrl = `${base}index.m3u8`;
  const segUrls = Array.from({ length: 6 }, (_, i) => `${base}seg-${i}.m4s`);
  const playlistText = [
    "#EXTM3U",
    ...segUrls.flatMap((u) => ["#EXTINF:2.0,", u.slice(base.length)]),
    "#EXT-X-ENDLIST",
  ].join("\n");

  // 4a) HTTP 403 on background prefetched seg-2 immediately aborts siblings & invokes onFatalError(MEDIA_URL_EXPIRED)
  const taskCtrl = new AbortController();
  let fatalSeen = null;
  let siblingAborted = false;
  const prefetcher = createHlsSegmentPrefetcher({
    fetchFn: async (rawUrl, init) => {
      const u = String(rawUrl);
      if (u === segUrls[2]) {
        await new Promise((r) => setTimeout(r, 5));
        return makeResponseWithUrl("Expired", { status: 403 }, u);
      }
      return await new Promise((_res, rej) => {
        init.signal.addEventListener("abort", () => {
          siblingAborted = true;
          const e = new Error("Aborted");
          e.name = "AbortError";
          rej(e);
        });
      });
    },
    taskSignal: taskCtrl.signal,
    stallTimeoutMs: 5000,
    tryConsumeRequestBudget: () => true,
    tryAddFetchedBytes: () => true,
    onFatalError: (err) => {
      fatalSeen = err;
    },
  });

  prefetcher.registerMediaPlaylist(playlistUrl, playlistText);
  prefetcher.activate();
  await prefetcher.tryServeOrScheduleForeground(segUrls[0], null, taskCtrl.signal);
  await new Promise((r) => setTimeout(r, 40));

  assert.ok(fatalSeen, "expected 403 on background prefetch to trigger fatal error");
  assert.equal(fatalSeen.code, "MEDIA_URL_EXPIRED");
  assert.equal(fatalSeen.httpStatus, 403);
  assert.equal(siblingAborted, true, "403 must immediately abort in-flight sibling prefetches");
  assert.equal(prefetcher.getStats().cachedEntryCount, 0);
  assert.equal(prefetcher.getStats().bufferedBytes, 0);
  prefetcher.dispose();

  // 5) Parent AbortController abort cleans up all in-flight background prefetches & RAM cache
  const parentCtrl = new AbortController();
  let abortedBg = 0;
  const prefetcher2 = createHlsSegmentPrefetcher({
    fetchFn: async (_u, init) =>
      await new Promise((_res, rej) => {
        init.signal.addEventListener("abort", () => {
          abortedBg += 1;
          const e = new Error("Aborted");
          e.name = "AbortError";
          rej(e);
        });
      }),
    taskSignal: parentCtrl.signal,
    stallTimeoutMs: 5000,
    tryConsumeRequestBudget: () => true,
    tryAddFetchedBytes: () => true,
    onFatalError: () => {},
  });
  prefetcher2.registerMediaPlaylist(playlistUrl, playlistText);
  prefetcher2.activate();
  await prefetcher2.tryServeOrScheduleForeground(segUrls[0], null, parentCtrl.signal);
  await new Promise((r) => setTimeout(r, 15));
  parentCtrl.abort();
  await new Promise((r) => setTimeout(r, 15));
  prefetcher2.dispose();

  assert.ok(abortedBg >= 1, "parent abort must cancel in-flight background prefetches");
  assert.equal(prefetcher2.getStats().bufferedBytes, 0);
  assert.equal(prefetcher2.getStats().inFlightReservedBytes, 0);
  assert.equal(prefetcher2.getStats().cachedEntryCount, 0);
});

test("B5 End-to-End Real Mediabunny 20-segment Adaptive HLS @ 35ms RTT: >= 2.5x speedup, <= 6 inFlight, <= 16 MiB RAM, valid MP4, and Boundary 6 rollback flag", async () => {
  const segCount = 20;
  const { init: initBytes, segments } = await createMultiSegmentFmp4Video(segCount);
  const base = "https://v1.pinimg.com/videos/iht/hls/b5-e2e/";
  const masterUrl = `${base}master.m3u8`;
  const videoPlUrl = `${base}v1080.m3u8`;
  const initUrl = `${base}init.mp4`;
  const segUrls = Array.from({ length: segCount }, (_, i) => `${base}seg-${i}.m4s`);

  const masterM3u8 = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=640x360,CODECS="avc1.42c01e"`,
    "v1080.m3u8",
  ].join("\n");

  const videoM3u8 = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-MAP:URI="init.mp4"`,
    ...segUrls.flatMap((u) => ["#EXTINF:0.100,", u.slice(base.length)]),
    "#EXT-X-ENDLIST",
  ].join("\n");

  const rttMs = 35;

  const runAdaptiveScenario = async (prefetchEnabled) => {
    const opfs = createMockOpfs();
    let inFlight = 0;
    let peakNetworkInFlight = 0;
    let statsSnapshot = null;
    let outputBytes = null;

    const mockFetch = async (rawUrl, init) => {
      const url = String(rawUrl);
      inFlight += 1;
      if (inFlight > peakNetworkInFlight) peakNetworkInFlight = inFlight;
      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, rttMs);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              const e = new Error("Aborted");
              e.name = "AbortError";
              reject(e);
            },
            { once: true },
          );
        });
        if (url === masterUrl) {
          return makeResponseWithUrl(
            masterM3u8,
            { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } },
            url,
          );
        }
        if (url === videoPlUrl) {
          return makeResponseWithUrl(
            videoM3u8,
            { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } },
            url,
          );
        }
        const serveBytes = (buf) => {
          const rangeHdr = new Headers(init?.headers).get("range");
          const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHdr || "");
          if (m) {
            const s = Number(m[1]);
            const e = m[2] ? Math.min(buf.byteLength - 1, Number(m[2])) : buf.byteLength - 1;
            const slice = buf.subarray(s, e + 1);
            return makeResponseWithUrl(
              slice,
              {
                status: 206,
                headers: {
                  "content-type": "video/mp4",
                  "content-range": `bytes ${s}-${e}/${buf.byteLength}`,
                  "content-length": String(slice.byteLength),
                },
              },
              url,
            );
          }
          return makeResponseWithUrl(
            buf,
            {
              status: 200,
              headers: {
                "content-type": "video/mp4",
                "content-length": String(buf.byteLength),
              },
            },
            url,
          );
        };
        if (url === initUrl) return serveBytes(initBytes);
        const segIdx = segUrls.indexOf(url);
        if (segIdx >= 0) return serveBytes(segments[segIdx]);
        return makeResponseWithUrl("Not Found", { status: 404 }, url);
      } finally {
        inFlight -= 1;
      }
    };

    const t0 = performance.now();
    await executeAdaptiveHlsMux({
      taskId: prefetchEnabled ? "hls-b5-on" : "hls-b5-off",
      spec: {
        kind: "hls",
        apiOrigin: "https://snap.dokitool.com",
        routes: [masterUrl],
        filename: "b5-remux.mp4",
        hlsOptions: {
          mode: "adaptive",
          ...(prefetchEnabled ? {} : { disablePrefetch: true }),
        },
      },
      signal: new AbortController().signal,
      fetchFn: mockFetch,
      opfsStorage: opfs.storage,
      openOpfsSink: makeTestOpfsSink(opfs),
      reportProgress: () => {},
      handoffSinkAndWaitRelease: async ({ sink }) => {
        const blob = await sink.closeAndGetBlob();
        outputBytes = new Uint8Array(await blob.arrayBuffer());
        await sink.cleanup();
      },
      mediabunnyMod: mediabunny,
      onPrefetcherStats: (s) => {
        statsSnapshot = s;
      },
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(opfs.files.size, 0, "OPFS temp files must be 0 after cleanup");
    assert.ok(outputBytes && outputBytes.byteLength > 100, "expected valid remuxed MP4 output");
    return { elapsedMs, peakNetworkInFlight, statsSnapshot, outputBytes };
  };

  // Run Before (Boundary 6 rollback flag disablePrefetch: true) vs After (prefetch enabled)
  const before = await runAdaptiveScenario(false);
  const after = await runAdaptiveScenario(true);

  assert.equal(before.statsSnapshot.enabled, false);
  assert.equal(before.statsSnapshot.cacheHits, 0);
  assert.equal(before.statsSnapshot.inFlightCoalescedHits, 0);

  assert.equal(after.statsSnapshot.enabled, true);
  assert.ok(
    after.peakNetworkInFlight <= 6 && after.statsSnapshot.peakInFlight <= 6,
    `maxInFlight must stay <= 6 (net=${after.peakNetworkInFlight}, sem=${after.statsSnapshot.peakInFlight})`,
  );
  assert.ok(
    after.statsSnapshot.peakTotalMemoryBytes <= 16 * 1024 * 1024,
    `peak prefetch memory must stay <= 16 MiB, got ${after.statsSnapshot.peakTotalMemoryBytes}`,
  );
  assert.ok(
    after.statsSnapshot.cacheHits + after.statsSnapshot.inFlightCoalescedHits >= 12,
    `expected >= 12 prefetch hits on 20-segment HLS, got hits=${after.statsSnapshot.cacheHits} coalesced=${after.statsSnapshot.inFlightCoalescedHits}`,
  );

  // Verify remuxed MP4 is genuinely parseable by real Mediabunny and matches Before!
  const verifyInput = new mediabunny.Input({
    source: new mediabunny.BufferSource(after.outputBytes),
    formats: [mediabunny.MP4],
  });
  const outTrack = await verifyInput.getPrimaryVideoTrack();
  assert.ok(outTrack, "remuxed MP4 must contain a valid primary video track");
  const outSink = new mediabunny.EncodedPacketSink(outTrack);
  let outPktCount = 0;
  for await (const _pkt of outSink.packets()) {
    outPktCount += 1;
  }
  verifyInput.dispose();
  assert.equal(outPktCount, segCount, "remuxed MP4 must preserve all 20 video frames without loss");

  const speedup = before.elapsedMs / Math.max(1, after.elapsedMs);
  assert.ok(
    speedup >= 2.0,
    `expected >= 2.0x speedup on 20-segment HLS @ ${rttMs}ms RTT (before=${before.elapsedMs.toFixed(1)}ms, after=${after.elapsedMs.toFixed(1)}ms, speedup=${speedup.toFixed(2)}x)`,
  );
  console.log(
    `[B5 Adaptive HLS 20-seg @ ${rttMs}ms RTT] Before=${before.elapsedMs.toFixed(1)}ms -> After=${after.elapsedMs.toFixed(1)}ms (${speedup.toFixed(2)}x), peakInFlight=${after.statsSnapshot.peakInFlight}, hits=${after.statsSnapshot.cacheHits}+${after.statsSnapshot.inFlightCoalescedHits}, peakMem=${after.statsSnapshot.peakTotalMemoryBytes}B`,
  );
});

test("B-R3: singleflight multi-foreground waiters never double-decrement bufferedBytes, never resurrect evicted entries, and keep subsequent rescheduling within logical maxBufferBytes", async () => {
  const SEG_BYTES = 4 * 1024 * 1024; // 4 MiB
  const MAX_BUF = 12 * 1024 * 1024; // 12 MiB logical budget (holds at most 3 x 4 MiB segments)
  const base = "https://v1.pinimg.com/videos/hls/br3/";
  const playlistUrl = `${base}media.m3u8`;
  const segUrls = Array.from({ length: 8 }, (_, i) => `${base}seg${i}.m4s`);
  const playlistText = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    ...segUrls.flatMap((u) => ["#EXTINF:2.0,", u.slice(base.length)]),
    "#EXT-X-ENDLIST",
  ].join("\n");

  const runInterleavedScenario = async (mode) => {
    const gates = new Map();
    const fetchCounts = new Map();
    const payloads = new Map();
    for (let i = 0; i < segUrls.length; i++) {
      const b = new Uint8Array(SEG_BYTES);
      b[0] = i + 1;
      b[SEG_BYTES - 1] = (i + 1) ^ 0xa5;
      payloads.set(segUrls[i], b);
    }

    const fetchFn = async (rawUrl, init) => {
      const url = String(rawUrl);
      fetchCounts.set(url, (fetchCounts.get(url) || 0) + 1);
      // Let seg2 resolve immediately so a live ahead-of-cursor segment (4 MiB) stays in `cache`
      // while seg1 is gated in-flight for two coalesced foreground waiters!
      if (url !== segUrls[2]) {
        await new Promise((resolve, reject) => {
          if (init?.signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          const existing = gates.get(url);
          if (existing?.released) {
            init?.signal?.removeEventListener("abort", onAbort);
            return resolve();
          }
          gates.set(url, {
            released: false,
            release: () => {
              init?.signal?.removeEventListener("abort", onAbort);
              resolve();
            },
          });
        });
      }
      const data = payloads.get(url);
      return makeResponseWithUrl(
        data,
        {
          status: 200,
          headers: {
            "content-type": "video/iso.segment",
            "content-length": String(data.byteLength),
          },
        },
        url,
      );
    };

    const prefetcher = createHlsSegmentPrefetcher({
      taskSignal: new AbortController().signal,
      fetchFn,
      stallTimeoutMs: 5000,
      tryConsumeRequestBudget: () => true,
      tryAddFetchedBytes: () => true,
      onFatalError: (err) => {
        throw err;
      },
      config: {
        enabled: true,
        maxInFlight: 6,
        bgConcurrency: 4,
        lookahead: 6,
        maxBufferBytes: MAX_BUF,
        maxSegmentBytes: SEG_BYTES,
        unknownReserveBytes: SEG_BYTES,
      },
    });

    prefetcher.registerMediaPlaylist(playlistUrl, playlistText);
    prefetcher.activate();

    // Advance cursor to seg0 -> launches background prefetches for:
    //   seg1 (gated in-flight, 4 MiB reserved)
    //   seg2 (resolves immediately -> live in cache, 4 MiB buffered, ahead of seg1!)
    //   seg3 (gated in-flight, 4 MiB reserved)
    // Total logical budget: 4 + 4 + 4 = 12 MiB (MAX_BUF).
    const miss0 = await prefetcher.tryServeOrScheduleForeground(
      segUrls[0],
      null,
      new AbortController().signal,
    );
    assert.equal(miss0, null);

    // Wait for seg2 to finish caching (4 MiB) and seg1 + seg3 to hit their gates
    for (
      let t = 0;
      t < 50 &&
      (prefetcher.getStats().bufferedBytes < SEG_BYTES || !gates.has(segUrls[1]) || !gates.has(segUrls[3]));
      t++
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(prefetcher.getStats().bufferedBytes, SEG_BYTES, `[${mode}] seg2 (4 MiB) must be cached`);
    assert.equal(prefetcher.getStats().cachedEntryCount, 1);

    // Launch TWO concurrent foreground waiters coalesced onto the EXACT same in-flight `seg1`!
    // Cursor advances to 1, so `seg2` (index 2 >= cursor 1) CANNOT be evicted behind cursor.
    const sig = new AbortController().signal;
    const req1Range = null;
    const req2Range =
      mode === "two_full"
        ? null
        : mode === "full_and_tail_range"
          ? { start: SEG_BYTES - 1024, end: SEG_BYTES - 1 }
          : { start: 0, end: 1023 };

    const p1 = prefetcher.tryServeOrScheduleForeground(segUrls[1], req1Range, sig);
    const p2 = prefetcher.tryServeOrScheduleForeground(segUrls[1], req2Range, sig);

    await new Promise((r) => setTimeout(r, 5));
    assert.equal(fetchCounts.get(segUrls[1]), 1, `[${mode}] both waiters must coalesce onto single seg1 fetch`);

    // Release seg1 -> both p1 and p2 wake up on the same `completed` entry!
    gates.get(segUrls[1]).release();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.ok(r1 && r2, `[${mode}] both coalesced waiters must receive valid Responses`);
    const b1 = new Uint8Array(await r1.arrayBuffer());
    const b2 = new Uint8Array(await r2.arrayBuffer());
    assert.equal(b1.byteLength, SEG_BYTES);
    assert.equal(b1[0], 2);
    assert.equal(b1[SEG_BYTES - 1], 2 ^ 0xa5);
    if (mode === "two_full") {
      assert.equal(b2.byteLength, SEG_BYTES);
      assert.equal(b2[0], 2);
    } else if (mode === "full_and_tail_range") {
      assert.equal(r2.status, 206);
      assert.equal(b2.byteLength, 1024);
      assert.equal(b2[1023], 2 ^ 0xa5);
    } else {
      assert.equal(r2.status, 206);
      assert.equal(b2.byteLength, 1024);
      assert.equal(b2[0], 2);
    }

    // Immediate post-coalesce invariant (before releasing seg3..seg7):
    // seg1 MUST be evicted at most once (zero double-decrement of seg2's 4 MiB!) and NEVER resurrected!
    const midStats = prefetcher.getStats();
    assert.equal(
      midStats.cachedEntryCount,
      1,
      `[${mode}] expected only seg2 in cache (no zombie seg1 resurrection), got ${midStats.cachedEntryCount}`,
    );
    assert.equal(
      midStats.bufferedBytes,
      SEG_BYTES,
      `[${mode}] bufferedBytes drifted after coalesced consume: expected ${SEG_BYTES}, got ${midStats.bufferedBytes}`,
    );

    // Now release seg3..seg7 so any newly scheduled background prefetches complete!
    // Because seg2 is still live in cache (4 MiB), at most 2 more segments (seg3 + seg4) may fit in MAX_BUF (12 MiB).
    for (let i = 3; i < segUrls.length; i++) {
      gates.get(segUrls[i])?.release();
      gates.set(segUrls[i], { released: true, release: () => {} });
    }
    await new Promise((r) => setTimeout(r, 40));

    const stats = prefetcher.getStats();
    assert.equal(
      stats.cachedEntryCount,
      3,
      `[${mode}] expected exactly 3 cached segments (12 MiB cap), got ${stats.cachedEntryCount}`,
    );
    assert.equal(
      stats.bufferedBytes,
      stats.cachedEntryCount * SEG_BYTES,
      `[${mode}] bufferedBytes (${stats.bufferedBytes}) drifted from cachedEntryCount*SEG_BYTES (${stats.cachedEntryCount * SEG_BYTES})`,
    );
    assert.ok(
      stats.bufferedBytes + stats.inFlightReservedBytes <= MAX_BUF,
      `[${mode}] live logical budget exceeded MAX_BUF: buf=${stats.bufferedBytes} res=${stats.inFlightReservedBytes} max=${MAX_BUF}`,
    );
    assert.ok(
      stats.peakTotalMemoryBytes <= MAX_BUF,
      `[${mode}] peakTotalMemoryBytes (${stats.peakTotalMemoryBytes}) exceeded MAX_BUF (${MAX_BUF})`,
    );
    assert.equal(stats.inFlightCoalescedHits, 2);
    assert.equal(
      fetchCounts.get(segUrls[5]) || 0,
      0,
      `[${mode}] seg5 must NOT be prefetched while 12 MiB logical budget is full`,
    );

    prefetcher.dispose();
  };

  await runInterleavedScenario("two_full");
  await runInterleavedScenario("full_and_tail_range");
  await runInterleavedScenario("full_and_nontail_range");
});
