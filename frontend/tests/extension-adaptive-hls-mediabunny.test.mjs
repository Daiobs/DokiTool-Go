import test, { before } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import * as mediabunny from "mediabunny";
import {
  loadExtensionFlowModules,
  createMockOpfs,
  createTrackedUrlApi,
  createSyntheticMp4MuxStreams,
  makeTestOpfsSink,
} from "./helpers/extensionDownloadFlowHarness.mjs";
import {
  executeAdaptiveHlsMux,
  inspectHlsPlaylistText,
  selectAdaptiveHlsTracks,
} from "../src/extension/hlsMuxDownload.ts";

let extensionDownloadMod;
let uiTargetHelpersMod;
let targetSpecBuilderMod;
let specRefresherMod;
let mediaContractMod;

before(async () => {
  ({
    extensionDownloadMod,
    uiTargetHelpersMod,
    targetSpecBuilderMod,
    specRefresherMod,
    mediaContractMod,
  } = await loadExtensionFlowModules());
});

/**
 * Splits a Mediabunny fragmented MP4 buffer (`ftyp + moov + moof + mdat ...`)
 * into `{ init, media }` at the first `moof` box boundary for HLS `EXT-X-MAP` + segment tests.
 */
function splitFragmentedMp4(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (type === "moof") {
      return {
        init: bytes.subarray(0, offset),
        media: bytes.subarray(offset),
      };
    }
    if (size < 8) break;
    offset += size;
  }
  throw new Error("Could not find moof box in fragmented MP4 fixture");
}

function makeResponseWithUrl(body, init, finalUrl) {
  const resp = new Response(body, init);
  Object.defineProperty(resp, "url", { value: finalUrl });
  return resp;
}

test("inspectHlsPlaylistText enforces DRM, AES-128 HTTPS/whitelist, live VOD, and 4h duration boundaries", () => {
  const base = "https://v1.pinimg.com/videos/mc/hls/aa/bb/master.m3u8";

  // 1) SAMPLE-AES DRM rejected
  assert.throws(
    () =>
      inspectHlsPlaylistText(
        `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://v1.pinimg.com/k.key"\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n`,
        base,
      ),
    (err) => err?.code === "DRM_NOT_SUPPORTED",
  );

  // 2) Non-identity KEYFORMAT rejected as DRM
  assert.throws(
    () =>
      inspectHlsPlaylistText(
        `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=AES-128,URI="https://v1.pinimg.com/k.key",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n`,
        base,
      ),
    (err) => err?.code === "DRM_NOT_SUPPORTED",
  );

  // 3) Plain HTTP AES-128 key rejected
  assert.throws(
    () =>
      inspectHlsPlaylistText(
        `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=AES-128,URI="http://v1.pinimg.com/k.key"\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n`,
        base,
      ),
    (err) => err?.code === "HLS_INSECURE_KEY_URI",
  );

  // 4) Unwhitelisted AES-128 key host rejected
  assert.throws(
    () =>
      inspectHlsPlaylistText(
        `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=AES-128,URI="https://evil.example.com/k.key"\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n`,
        base,
      ),
    (err) => err?.code === "UNWHITELISTED_CDN",
  );

  // 5) Live media playlist (missing ENDLIST & PLAYLIST-TYPE:VOD) rejected
  assert.throws(
    () =>
      inspectHlsPlaylistText(
        `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:4.0,\nseg100.ts\n`,
        base,
      ),
    (err) => err?.code === "HLS_LIVE_NOT_SUPPORTED",
  );

  // 6) Duration exceeding 4h cap rejected
  assert.throws(
    () =>
      inspectHlsPlaylistText(
        `#EXTM3U\n#EXT-X-TARGETDURATION:20000\n#EXTINF:15000.0,\nlong.ts\n#EXT-X-ENDLIST\n`,
        base,
      ),
    (err) => err?.code === "HLS_DURATION_LIMIT",
  );

  // 7) Valid AES-128 HTTPS whitelisted VOD playlist accepted and marked requiresMediabunny
  const valid = inspectHlsPlaylistText(
    `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=AES-128,URI="keys/seg.key",KEYFORMAT="identity"\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n`,
    base,
  );
  assert.equal(valid.hasAes128, true);
  assert.equal(valid.requiresMediabunny, true);
  assert.deepEqual(valid.keyUrls, ["https://v1.pinimg.com/videos/mc/hls/aa/bb/keys/seg.key"]);
});

test("selectAdaptiveHlsTracks enforces Q3 quality preference, never silently drops audio, and rejects live tracks", async () => {
  const mkAudio = (id, bitrate, def = false) => ({
    id,
    type: "audio",
    getCodec: async () => "aac",
    getBitrate: async () => bitrate,
    getDisposition: async () => ({ default: def }),
    isLive: async () => false,
  });
  const aLow = mkAudio("a-low", 64_000, false);
  const aHigh = mkAudio("a-high", 128_000, true);

  const mkVideo = (id, w, h, bitrate, pairables, opts = {}) => ({
    id,
    type: "video",
    displayWidth: w,
    displayHeight: h,
    getCodec: async () => opts.codec ?? "avc",
    getBitrate: async () => bitrate,
    hasOnlyKeyPackets: async () => Boolean(opts.onlyKey),
    getPairableAudioTracks: async () => pairables,
    isLive: async () => Boolean(opts.live),
  });

  const v4kSilent = mkVideo("v-4k-silent", 3840, 2160, 12_000_000, []);
  const v1080 = mkVideo("v-1080", 1920, 1080, 4_000_000, [aLow, aHigh]);
  const v720 = mkVideo("v-720", 1280, 720, 2_000_000, [aLow, aHigh]);
  const vTrick = mkVideo("v-trick", 3840, 2160, 20_000_000, [aHigh], { onlyKey: true });

  const supportedVideo = new Set(["avc", "hevc", "av1"]);
  const supportedAudio = new Set(["aac", "opus"]);

  // 1) "best" NEVER picks silent 4K over audible 1080p, and skips trick-play track
  const best = await selectAdaptiveHlsTracks({
    videoTracks: [vTrick, v4kSilent, v720, v1080],
    audioTracks: [aLow, aHigh],
    supportedVideoCodecs: supportedVideo,
    supportedAudioCodecs: supportedAudio,
    hlsOptions: { mode: "adaptive", qualityPreference: "best" },
  });
  assert.equal(best.videoTrack?.id, "v-1080");
  assert.equal(best.audioTrack?.id, "a-high");
  assert.equal(best.isAudioOnly, false);

  // 2) preferredHeight: 720 selects 720p rendition
  const pref720 = await selectAdaptiveHlsTracks({
    videoTracks: [v1080, v720],
    audioTracks: [aLow, aHigh],
    supportedVideoCodecs: supportedVideo,
    supportedAudioCodecs: supportedAudio,
    hlsOptions: { mode: "adaptive", preferredHeight: 720 },
  });
  assert.equal(pref720.videoTrack?.id, "v-720");
  assert.equal(pref720.audioTrack?.id, "a-high");

  // 3) qualityPreference: "audio" selects default/highest audio track only
  const audioOnly = await selectAdaptiveHlsTracks({
    videoTracks: [v1080, v720],
    audioTracks: [aLow, aHigh],
    supportedVideoCodecs: supportedVideo,
    supportedAudioCodecs: supportedAudio,
    hlsOptions: { mode: "adaptive", qualityPreference: "audio" },
  });
  assert.equal(audioOnly.videoTrack, null);
  assert.equal(audioOnly.audioTrack?.id, "a-high");
  assert.equal(audioOnly.isAudioOnly, true);

  // 4) Live track rejected fail-closed
  const vLive = mkVideo("v-live", 1920, 1080, 3_000_000, [aHigh], { live: true });
  await assert.rejects(
    () =>
      selectAdaptiveHlsTracks({
        videoTracks: [vLive],
        audioTracks: [aHigh],
        supportedVideoCodecs: supportedVideo,
        supportedAudioCodecs: supportedAudio,
      }),
    (err) => err?.code === "HLS_LIVE_NOT_SUPPORTED",
  );
});

test("executeAdaptiveHlsMux remuxes split-audio fMP4 BYTERANGE HLS Master into valid MP4 via real Mediabunny", async () => {
  const { videoBytes, audioBytes } = await createSyntheticMp4MuxStreams();
  const vParts = splitFragmentedMp4(videoBytes);
  const aParts = splitFragmentedMp4(audioBytes);
  const combinedVideoFile = new Uint8Array(vParts.init.byteLength + vParts.media.byteLength);
  combinedVideoFile.set(vParts.init, 0);
  combinedVideoFile.set(vParts.media, vParts.init.byteLength);

  const base = "https://v1.pinimg.com/videos/iht/hls/demo";
  const masterUrl = `${base}/master.m3u8`;
  const videoPlUrl = `${base}/v1080.m3u8`;
  const audioPlUrl = `${base}/a128.m3u8`;
  const videoSegUrl = `${base}/v1080.cmfv`;
  const audioInitUrl = `${base}/a_init.mp4`;
  const audioSegUrl = `${base}/a_seg0.m4s`;

  const masterM3u8 = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Original",DEFAULT=YES,AUTOSELECT=YES,URI="a128.m3u8"`,
    `#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud"`,
    "v1080.m3u8",
  ].join("\n");

  const videoM3u8 = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-MAP:URI="v1080.cmfv",BYTERANGE="${vParts.init.byteLength}@0"`,
    "#EXTINF:0.160,",
    `#EXT-X-BYTERANGE:${vParts.media.byteLength}@${vParts.init.byteLength}`,
    "v1080.cmfv",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const audioM3u8 = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-MAP:URI="a_init.mp4"`,
    "#EXTINF:0.160,",
    "a_seg0.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const seenPlaylistRanges = [];
  const seenCredentials = [];

  const mockFetch = async (rawUrl, init) => {
    const url = String(rawUrl);
    seenCredentials.push(init?.credentials);
    const reqHeaders = new Headers(init?.headers);
    if (url.endsWith(".m3u8")) {
      seenPlaylistRanges.push(reqHeaders.get("range"));
    }
    if (url === masterUrl) {
      return makeResponseWithUrl(masterM3u8, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, url);
    }
    if (url === videoPlUrl) {
      return makeResponseWithUrl(videoM3u8, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, url);
    }
    if (url === audioPlUrl) {
      return makeResponseWithUrl(audioM3u8, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, url);
    }
    if (url === videoSegUrl) {
      const range = reqHeaders.get("range");
      const m = /^bytes=(\d+)-(\d*)$/.exec(range || "");
      if (m) {
        const s = Number(m[1]);
        const e = m[2] ? Math.min(combinedVideoFile.byteLength - 1, Number(m[2])) : combinedVideoFile.byteLength - 1;
        const slice = combinedVideoFile.subarray(s, e + 1);
        return makeResponseWithUrl(
          slice,
          {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": `bytes ${s}-${e}/${combinedVideoFile.byteLength}`,
              "content-length": String(slice.byteLength),
            },
          },
          url,
        );
      }
      return makeResponseWithUrl(combinedVideoFile, { status: 200, headers: { "content-type": "video/mp4" } }, url);
    }
    if (url === audioInitUrl) {
      return makeResponseWithUrl(aParts.init, { status: 200, headers: { "content-type": "audio/mp4" } }, url);
    }
    if (url === audioSegUrl) {
      return makeResponseWithUrl(aParts.media, { status: 200, headers: { "content-type": "audio/mp4" } }, url);
    }
    return makeResponseWithUrl("Not found", { status: 404 }, url);
  };

  const opfs = createMockOpfs();
  let handedOffBlob = null;
  let handedOffSpec = null;

  await executeAdaptiveHlsMux({
    taskId: "hls-split-fmp4-test",
    spec: {
      kind: "hls",
      apiOrigin: "https://snap.dokitool.com",
      routes: [masterUrl],
      filename: "pin_demo.mp4",
      mimeType: "video/mp4",
      hlsOptions: { mode: "adaptive", qualityPreference: "best" },
    },
    signal: new AbortController().signal,
    fetchFn: mockFetch,
    opfsStorage: opfs.storage,
    openOpfsSink: makeTestOpfsSink(opfs),
    reportProgress: () => {},
    handoffSinkAndWaitRelease: async ({ spec, sink }) => {
      handedOffSpec = spec;
      handedOffBlob = await sink.closeAndGetBlob();
      await sink.cleanup();
    },
    mediabunnyMod: mediabunny,
  });

  assert.ok(handedOffBlob && handedOffBlob.size > 0, "must produce non-empty MP4 blob");
  assert.equal(handedOffSpec?.mimeType, "video/mp4");
  assert.equal(opfs.files.size, 0, "0 OPFS residue after release");
  assert.ok(seenCredentials.every((c) => c === "omit"), "every fetch must enforce credentials: omit");
  assert.ok(
    seenPlaylistRanges.every((r) => r === null),
    `open-ended Range: bytes=0- must be stripped on .m3u8 playlists, saw ${JSON.stringify(seenPlaylistRanges)}`,
  );

  // Verify the produced MP4 has BOTH h264 video and aac audio via Mediabunny demuxer
  const verifyInput = new mediabunny.Input({
    source: new mediabunny.BlobSource(handedOffBlob),
    formats: mediabunny.ALL_FORMATS,
  });
  try {
    const outVideos = await verifyInput.getVideoTracks();
    const outAudios = await verifyInput.getAudioTracks();
    assert.equal(outVideos.length, 1, "remuxed MP4 must contain 1 video track");
    assert.equal(outAudios.length, 1, "remuxed MP4 must contain 1 audio track");
    assert.equal(outVideos[0].codec, "avc");
    assert.equal(outAudios[0].codec, "aac");
  } finally {
    verifyInput.dispose();
  }
});

test("executeAdaptiveHlsMux decrypts RFC 8216 HTTPS AES-128 HLS VOD and rejects malformed >16B keys", async () => {
  const { videoBytes } = await createSyntheticMp4MuxStreams();
  const vParts = splitFragmentedMp4(videoBytes);
  const rawKey = new Uint8Array(16);
  for (let i = 0; i < 16; i++) rawKey[i] = i + 1;
  const iv = new Uint8Array(16);
  iv[15] = 1;
  const cryptoKey = await webcrypto.subtle.importKey("raw", rawKey, { name: "AES-CBC" }, false, ["encrypt"]);
  const encryptedMedia = new Uint8Array(
    await webcrypto.subtle.encrypt({ name: "AES-CBC", iv }, cryptoKey, vParts.media),
  );

  const base = "https://v1.pinimg.com/videos/aes/demo";
  const playlistUrl = `${base}/vod.m3u8`;
  const keyUrl = `${base}/k16.key`;
  const initUrl = `${base}/init.mp4`;
  const segUrl = `${base}/seg0.enc.m4s`;

  const vodM3u8 = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-MAP:URI="init.mp4"`,
    `#EXT-X-KEY:METHOD=AES-128,URI="k16.key",KEYFORMAT="identity",IV=0x00000000000000000000000000000001`,
    "#EXTINF:0.160,",
    "seg0.enc.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const makeAesFetch = (keyBody) => async (rawUrl) => {
    const url = String(rawUrl);
    if (url === playlistUrl) {
      return makeResponseWithUrl(vodM3u8, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, url);
    }
    if (url === keyUrl) {
      return makeResponseWithUrl(keyBody, { status: 200, headers: { "content-type": "application/octet-stream" } }, url);
    }
    if (url === initUrl) {
      return makeResponseWithUrl(vParts.init, { status: 200, headers: { "content-type": "video/mp4" } }, url);
    }
    if (url === segUrl) {
      return makeResponseWithUrl(encryptedMedia, { status: 200, headers: { "content-type": "video/mp4" } }, url);
    }
    return makeResponseWithUrl("Not found", { status: 404 }, url);
  };

  // 1) Valid 16-byte HTTPS AES-128 key decrypts and remuxes cleanly
  const opfs1 = createMockOpfs();
  let outBlob = null;
  await executeAdaptiveHlsMux({
    taskId: "hls-aes128-ok",
    spec: {
      kind: "hls",
      apiOrigin: "https://snap.dokitool.com",
      routes: [playlistUrl],
      filename: "aes_ok.mp4",
      mimeType: "video/mp4",
      hlsOptions: { mode: "adaptive" },
    },
    signal: new AbortController().signal,
    fetchFn: makeAesFetch(rawKey),
    opfsStorage: opfs1.storage,
    openOpfsSink: makeTestOpfsSink(opfs1),
    reportProgress: () => {},
    handoffSinkAndWaitRelease: async ({ sink }) => {
      outBlob = await sink.closeAndGetBlob();
      await sink.cleanup();
    },
    mediabunnyMod: mediabunny,
  });
  assert.ok(outBlob && outBlob.size > 0);
  assert.equal(opfs1.files.size, 0);

  const verifyInput = new mediabunny.Input({
    source: new mediabunny.BlobSource(outBlob),
    formats: mediabunny.ALL_FORMATS,
  });
  try {
    const vTracks = await verifyInput.getVideoTracks();
    assert.equal(vTracks.length, 1);
    assert.equal(vTracks[0].codec, "avc");
  } finally {
    verifyInput.dispose();
  }

  // 2) Malformed 32-byte key fails closed with HLS_SIZE_LIMIT / HLS_KEY_INVALID and 0 OPFS residue
  const opfs2 = createMockOpfs();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-aes128-badkey",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [playlistUrl],
          filename: "aes_bad.mp4",
          mimeType: "video/mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        fetchFn: makeAesFetch(new Uint8Array(32)),
        opfsStorage: opfs2.storage,
        openOpfsSink: makeTestOpfsSink(opfs2),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "HLS_SIZE_LIMIT" || err?.code === "HLS_KEY_INVALID",
  );
  assert.equal(opfs2.files.size, 0);
});

test("executeAdaptiveHlsMux fails closed on unwhitelisted redirect, HTTP 403 MEDIA_URL_EXPIRED, 206 Range mismatch, and unintended discard", async () => {
  const masterUrl = "https://v1.pinimg.com/videos/mc/hls/aa/master.m3u8";

  // 1) Post-redirect unwhitelisted CDN host -> UNWHITELISTED_CDN
  const opfsRedir = createMockOpfs();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-redir-blocked",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [masterUrl],
          filename: "redir.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        fetchFn: async () =>
          makeResponseWithUrl(
            "#EXTM3U\n#EXT-X-ENDLIST\n",
            { status: 200 },
            "https://evil-cdn.untrusted.example/master.m3u8",
          ),
        opfsStorage: opfsRedir.storage,
        openOpfsSink: makeTestOpfsSink(opfsRedir),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "UNWHITELISTED_CDN",
  );
  assert.equal(opfsRedir.files.size, 0);

  // 2) HTTP 403 on manifest -> MEDIA_URL_EXPIRED with httpStatus: 403 (triggers specRefresher)
  const opfs403 = createMockOpfs();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-403-expired",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [masterUrl],
          filename: "exp.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        fetchFn: async (u) => makeResponseWithUrl("Forbidden", { status: 403 }, String(u)),
        opfsStorage: opfs403.storage,
        openOpfsSink: makeTestOpfsSink(opfs403),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "MEDIA_URL_EXPIRED" && err?.httpStatus === 403,
  );
  assert.equal(opfs403.files.size, 0);

  // 3) 206 Range mismatch (wrong start offset returned by server) -> HLS_RANGE_MISMATCH
  const { videoBytes } = await createSyntheticMp4MuxStreams();
  const vParts = splitFragmentedMp4(videoBytes);
  const combined = new Uint8Array(vParts.init.byteLength + vParts.media.byteLength);
  combined.set(vParts.init, 0);
  combined.set(vParts.media, vParts.init.byteLength);
  const byterangePlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:4",
    `#EXT-X-MAP:URI="seg.cmfv",BYTERANGE="${vParts.init.byteLength}@0"`,
    "#EXTINF:2.0,",
    `#EXT-X-BYTERANGE:${vParts.media.byteLength}@${vParts.init.byteLength}`,
    "seg.cmfv",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const rangeBaseUrl = "https://v1.pinimg.com/videos/iht/hls/range-check/video.m3u8";
  const rangeSegUrl = "https://v1.pinimg.com/videos/iht/hls/range-check/seg.cmfv";

  const opfsRangeMismatch = createMockOpfs();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-range-mismatch",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [rangeBaseUrl],
          filename: "range_bad.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        fetchFn: async (rawUrl) => {
          const u = String(rawUrl);
          if (u === rangeBaseUrl) {
            return makeResponseWithUrl(byterangePlaylist, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, u);
          }
          // Server lies with wrong start offset (99 instead of requested start)
          return makeResponseWithUrl(
            combined.slice(0, 64),
            {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": `bytes 99-162/${combined.byteLength}`,
              },
            },
            u,
          );
        },
        opfsStorage: opfsRangeMismatch.storage,
        openOpfsSink: makeTestOpfsSink(opfsRangeMismatch),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "HLS_RANGE_MISMATCH",
  );
  assert.equal(opfsRangeMismatch.files.size, 0);

  // 4) Unintended Mediabunny track discard (reason: "cannot_copy") -> HLS_LOSSLESS_COPY_UNSUPPORTED
  const opfsDiscard = createMockOpfs();
  const fakeTrack = {
    id: 1,
    type: "video",
    displayWidth: 1280,
    displayHeight: 720,
    getCodec: async () => "avc",
    getBitrate: async () => 1_000_000,
    hasOnlyKeyPackets: async () => false,
    getPairableAudioTracks: async () => [],
    isLive: async () => false,
  };
  const fakeMb = {
    HLS_FORMATS: [{}],
    UrlSource: class {},
    Input: class {
      async getVideoTracks() {
        return [fakeTrack];
      }
      async getAudioTracks() {
        return [];
      }
      dispose() {}
    },
    Mp4OutputFormat: class {
      getSupportedVideoCodecs() {
        return ["avc"];
      }
      getSupportedAudioCodecs() {
        return ["aac"];
      }
    },
    StreamTarget: class {},
    Output: class {
      async finalize() {}
      async cancel() {}
    },
    Conversion: {
      async init() {
        return {
          isValid: true,
          discardedTracks: [{ track: fakeTrack, reason: "cannot_copy" }],
          utilizedTracks: [],
          async execute() {},
          async cancel() {},
        };
      },
    },
  };
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-cannot-copy",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [masterUrl],
          filename: "badcopy.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        fetchFn: async () => makeResponseWithUrl("", { status: 200 }, masterUrl),
        opfsStorage: opfsDiscard.storage,
        openOpfsSink: makeTestOpfsSink(opfsDiscard),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: fakeMb,
      }),
    (err) => err?.code === "HLS_LOSSLESS_COPY_UNSUPPORTED",
  );
  assert.equal(opfsDiscard.files.size, 0);
});

test("SidePanel planning unlocks whitelisted Pinterest/X adaptive HLS to OPFS MP4, preserves hlsOptions on 403 refresh, and keeps non-whitelisted Tier-2 external_only + Web contract unchanged", async () => {
  const apiOrigin = "https://snap.dokitool.com";
  const pinMasterUrl = "https://v1.pinimg.com/videos/mc/hls/aa/bb/cc.m3u8";
  const pinMasterUrlFresh = "https://v1.pinimg.com/videos/mc/hls/aa/bb/cc_fresh.m3u8";
  const tier2MasterUrl = "https://skyfire.vimeocdn.com/adaptive/master.m3u8";

  const makeAdaptiveMedia = (platform, url) => ({
    platform,
    content_id: "pin-664281013778109217",
    source_url: "https://www.pinterest.com/pin/664281013778109217/",
    title: "Adaptive HLS Pin",
    default_item_id: "v1",
    items: [
      {
        id: "v1",
        type: "video",
        state: "ready",
        default: null,
        default_unavailable_reason: "processing_required",
        variants: [
          {
            id: "hls-adaptive",
            label: "720p HLS",
            state: "ready",
            metadata: { width: 720, height: 1280, extension: "m3u8", has_audio: true },
            delivery: {
              kind: "hls",
              scope: "adaptive",
              sources: [{ id: "h1", url }],
            },
          },
        ],
      },
    ],
  });

  // 1) Web SPA default getDownloadTarget (allowAdaptiveHls unset) remains unsupported
  const pinMedia = makeAdaptiveMedia("pinterest", pinMasterUrl);
  const webTarget = mediaContractMod.getDownloadTarget(
    pinMedia.items[0],
    { variant_id: "hls-adaptive" },
    { apiOrigin },
  );
  assert.equal(webTarget.kind, "unsupported");

  // 2) Extension SidePanel unlocks whitelisted Pinterest adaptive HLS as OPFS .mp4
  const pinOpts = uiTargetHelpersMod.buildSidePanelQualityOptions(
    pinMedia,
    pinMedia.items[0],
    apiOrigin,
  );
  assert.equal(pinOpts.length, 1);
  assert.equal(pinOpts[0].deliveryMode, "opfs");
  assert.equal(pinOpts[0].downloadable, true);
  assert.equal(pinOpts[0].resolvedExt, "mp4");
  assert.equal(pinOpts[0].formatMime, "video/mp4");

  const spec = targetSpecBuilderMod.buildSpecFromOption({
    media: pinMedia,
    option: pinOpts[0],
    filename: "Adaptive_HLS_Pin.mp4",
    apiOrigin,
    refreshContext: targetSpecBuilderMod.buildRefreshContextForOption({
      media: pinMedia,
      item: pinMedia.items[0],
      option: pinOpts[0],
    }),
  });
  assert.equal(spec.kind, "hls");
  assert.equal(spec.hlsOptions?.mode, "adaptive");
  assert.equal(spec.hlsOptions?.preferredHeight, 1280);

  // 3) Enqueue plan builder also produces adaptive .mp4 spec
  const enqueued = extensionDownloadMod.buildEnqueueItemsForMedia(pinMedia, {
    apiOrigin,
    qualityPreference: "1080p",
  });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].spec.kind, "hls");
  assert.equal(enqueued[0].spec.hlsOptions?.mode, "adaptive");
  assert.equal(enqueued[0].spec.hlsOptions?.qualityPreference, "1080p");
  assert.match(enqueued[0].spec.filename, /\.mp4$/);

  // 4) specRefresher preserves hlsOptions.mode === "adaptive" across 403 refresh
  const refresher = specRefresherMod.createSpecRefresher({
    nowFn: () => Date.now(),
    parseSupportedUrlInternal: async () => makeAdaptiveMedia("pinterest", pinMasterUrlFresh),
    resolveLazyItemInternal: async () => makeAdaptiveMedia("pinterest", pinMasterUrlFresh),
  });
  const refreshedSpec = await refresher.refreshSpecFromContext(spec, {
    apiBaseUrl: apiOrigin,
  });
  assert.equal(refreshedSpec.kind, "hls");
  assert.deepEqual(refreshedSpec.routes, [pinMasterUrlFresh]);
  assert.equal(refreshedSpec.hlsOptions?.mode, "adaptive");
  assert.equal(refreshedSpec.hlsOptions?.preferredHeight, 1280);

  // 5) Non-whitelisted Tier-2 adaptive HLS stays external_only (zero whitelist expansion)
  const tier2Media = makeAdaptiveMedia("vimeo", tier2MasterUrl);
  const tier2Opts = uiTargetHelpersMod.buildSidePanelQualityOptions(
    tier2Media,
    tier2Media.items[0],
    apiOrigin,
  );
  assert.equal(tier2Opts[0].deliveryMode, "external_only");
  assert.equal(tier2Opts[0].downloadable, false);
  assert.match(tier2Opts[0].externalOnlyReason || "", /白名单/);
});

test("executeAdaptiveHlsMux blocks HTTPS->HTTP AES-128 key redirect downgrade even on whitelisted httpHosts CDN", async () => {
  const { videoBytes } = await createSyntheticMp4MuxStreams();
  const vParts = splitFragmentedMp4(videoBytes);
  const rawKey = new Uint8Array(16).fill(0x2a);
  const baseUrl = "https://upos-sz-mirrorcos.bilivideo.com/hls/aes/";
  const playlistUrl = `${baseUrl}vod.m3u8`;
  const keyHttpsUrl = `${baseUrl}k.key`;
  const keyHttpUrl = "http://upos-sz-mirrorcos.bilivideo.com/hls/aes/k.key";

  const vodM3u8 = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:4",
    `#EXT-X-KEY:METHOD=AES-128,URI="${keyHttpsUrl}",IV=0x00000000000000000000000000000001`,
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:2.0,",
    "seg.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const opfs = createMockOpfs();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-key-downgrade",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [playlistUrl],
          filename: "downgrade.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        fetchFn: async (rawUrl) => {
          const u = String(rawUrl);
          if (u === playlistUrl) {
            return makeResponseWithUrl(vodM3u8, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, u);
          }
          if (u === keyHttpsUrl) {
            // Simulates 302 redirect from https://*.bilivideo.com -> http://*.bilivideo.com (which is in httpHosts!)
            return makeResponseWithUrl(rawKey, { status: 200, headers: { "content-type": "application/octet-stream" } }, keyHttpUrl);
          }
          if (u === `${baseUrl}init.mp4`) {
            return makeResponseWithUrl(vParts.init, { status: 200, headers: { "content-type": "video/mp4" } }, u);
          }
          return makeResponseWithUrl(vParts.media, { status: 200, headers: { "content-type": "video/mp4" } }, u);
        },
        opfsStorage: opfs.storage,
        openOpfsSink: makeTestOpfsSink(opfs),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "HLS_INSECURE_KEY_URI",
  );
  assert.equal(opfs.files.size, 0);
});

test("executeAdaptiveHlsMux enforces task-level request and byte budgets across multiple candidate routes and internal retries", async () => {
  const route1 = "https://v1.pinimg.com/videos/mc/hls/budget/r1.m3u8";
  const route2 = "https://v1.pinimg.com/videos/mc/hls/budget/r2.m3u8";

  // 1) Task-level maxRequests=3 across 2 routes with HTTP 500 internal retries:
  //    route1 consumes 2 actual fetch calls (attempt 0 + attempt 1), route2 attempt 0 is #3,
  //    route2 attempt 1 exceeds maxRequests=3 -> HLS_REQUEST_LIMIT with exactly 3 fetchFn calls!
  let fetchCalls = 0;
  const opfsReq = createMockOpfs();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-task-req-budget",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [route1, route2],
          filename: "req_cap.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        maxRequests: 3,
        fetchFn: async (rawUrl) => {
          fetchCalls += 1;
          return makeResponseWithUrl("Server Error", { status: 503 }, String(rawUrl));
        },
        opfsStorage: opfsReq.storage,
        openOpfsSink: makeTestOpfsSink(opfsReq),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "HLS_REQUEST_LIMIT",
  );
  assert.equal(fetchCalls, 3);
  assert.equal(opfsReq.files.size, 0);

  // 2) Task-level maxTotalBytes across 2 routes: route1 reads 700 B playlist then fails on child,
  //    route2 reads another 700 B playlist -> cumulative 1400 B > maxTotalBytes(1000) -> HLS_SIZE_LIMIT!
  const padComment = `# ${"x".repeat(620)}`;
  const paddedMaster = [
    "#EXTM3U",
    padComment,
    "#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360",
    "missing_child.m3u8",
  ].join("\n");
  assert.ok(Buffer.byteLength(paddedMaster) > 600 && Buffer.byteLength(paddedMaster) < 900);

  const opfsBytes = createMockOpfs();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-task-byte-budget",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [route1, route2],
          filename: "byte_cap.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        maxTotalBytes: 1000,
        fetchFn: async (rawUrl) => {
          const u = String(rawUrl);
          if (u === route1 || u === route2) {
            return makeResponseWithUrl(paddedMaster, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, u);
          }
          return makeResponseWithUrl("Not Found", { status: 404 }, u);
        },
        opfsStorage: opfsBytes.storage,
        openOpfsSink: makeTestOpfsSink(opfsBytes),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "HLS_SIZE_LIMIT",
  );
  assert.equal(opfsBytes.files.size, 0);
});

test("executeAdaptiveHlsMux handles mid-stream media stall timeout, truncated 206 body, bounded Range errors, and Range-ignoring 200 sequential fallback", async () => {
  const { videoBytes } = await createSyntheticMp4MuxStreams();
  const vParts = splitFragmentedMp4(videoBytes);
  const combined = new Uint8Array(vParts.init.byteLength + vParts.media.byteLength);
  combined.set(vParts.init, 0);
  combined.set(vParts.media, vParts.init.byteLength);

  const baseUrl = "https://v1.pinimg.com/videos/iht/hls/stream-bounds/";
  const playlistUrl = `${baseUrl}video.m3u8`;
  const segUrl = `${baseUrl}seg.cmfv`;
  const byterangePlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:4",
    `#EXT-X-MAP:URI="seg.cmfv",BYTERANGE="${vParts.init.byteLength}@0"`,
    "#EXTINF:2.0,",
    `#EXT-X-BYTERANGE:${vParts.media.byteLength}@${vParts.init.byteLength}`,
    "seg.cmfv",
    "#EXT-X-ENDLIST",
  ].join("\n");

  // 1) HTTP 200 headers arrive immediately, then media segment body stalls forever -> HLS_TIMEOUT
  const opfsStall = createMockOpfs();
  const t0 = Date.now();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-media-stall",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [playlistUrl],
          filename: "stall.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        stallTimeoutMs: 60,
        fetchFn: async (rawUrl) => {
          const u = String(rawUrl);
          if (u === playlistUrl) {
            return makeResponseWithUrl(byterangePlaylist, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, u);
          }
          const stalledBody = new ReadableStream({
            pull() {
              return new Promise(() => {}); // hangs forever after 200 headers
            },
          });
          const r = new Response(stalledBody, { status: 200, headers: { "content-type": "video/mp4" } });
          Object.defineProperty(r, "url", { value: u });
          return r;
        },
        opfsStorage: opfsStall.storage,
        openOpfsSink: makeTestOpfsSink(opfsStall),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "HLS_TIMEOUT",
  );
  assert.ok(Date.now() - t0 < 2000, "stalled media segment must abort quickly on stallTimeoutMs");
  assert.equal(opfsStall.files.size, 0);

  // 2) Truncated 206 body (Content-Range promises full length, server closes cleanly after 24 bytes) -> HLS_RANGE_MISMATCH
  const opfsTrunc = createMockOpfs();
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-206-truncated",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [playlistUrl],
          filename: "trunc206.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        fetchFn: async (rawUrl, init) => {
          const u = String(rawUrl);
          if (u === playlistUrl) {
            return makeResponseWithUrl(byterangePlaylist, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, u);
          }
          const rangeHdr = new Headers(init?.headers).get("range") || "bytes=0-";
          const m = /^bytes=(\d+)-/.exec(rangeHdr);
          const start = m ? Number(m[1]) : 0;
          const end = combined.byteLength - 1;
          return makeResponseWithUrl(
            combined.slice(start, Math.min(combined.byteLength, start + 24)),
            {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": `bytes ${start}-${end}/${combined.byteLength}`,
              },
            },
            u,
          );
        },
        opfsStorage: opfsTrunc.storage,
        openOpfsSink: makeTestOpfsSink(opfsTrunc),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: mediabunny,
      }),
    (err) => err?.code === "HLS_RANGE_MISMATCH",
  );
  assert.equal(opfsTrunc.files.size, 0);

  // 3) Explicit bounded Range (bytes=100-199) getting incomplete 206 (100-149/1000) OR ignoring-Range 200 -> HLS_RANGE_MISMATCH
  for (const mode of ["incomplete-206", "ignored-200"]) {
    const opfsBounded = createMockOpfs();
    const fakeMbBounded = {
      HLS_FORMATS: [{}],
      UrlSource: class {
        constructor(_url, opts) {
          this._fetchFn = opts.fetchFn;
        }
      },
      Input: class {
        constructor({ source }) {
          this._source = source;
        }
        async getVideoTracks() {
          await this._source._fetchFn(segUrl, { headers: { Range: "bytes=100-199" } });
          return [];
        }
        async getAudioTracks() {
          return [];
        }
        dispose() {}
      },
      Mp4OutputFormat: class {},
      StreamTarget: class {},
      Output: class {},
      Conversion: { async init() { return {}; } },
    };
    await assert.rejects(
      () =>
        executeAdaptiveHlsMux({
          taskId: `hls-bounded-${mode}`,
          spec: {
            kind: "hls",
            apiOrigin: "https://snap.dokitool.com",
            routes: [playlistUrl],
            filename: "bounded.mp4",
            hlsOptions: { mode: "adaptive" },
          },
          signal: new AbortController().signal,
          fetchFn: async (u) => {
            if (mode === "incomplete-206") {
              return makeResponseWithUrl(
                new Uint8Array(50),
                { status: 206, headers: { "content-range": "bytes 100-149/1000" } },
                String(u),
              );
            }
            return makeResponseWithUrl(new Uint8Array(1000), { status: 200 }, String(u));
          },
          opfsStorage: opfsBounded.storage,
          openOpfsSink: makeTestOpfsSink(opfsBounded),
          reportProgress: () => {},
          handoffSinkAndWaitRelease: async () => {},
          mediabunnyMod: fakeMbBounded,
        }),
      (err) => err?.code === "HLS_RANGE_MISMATCH",
    );
    assert.equal(opfsBounded.files.size, 0);
  }

  // 4) Real Mediabunny EXT-X-BYTERANGE when server ignores open-ended Range (bytes=X-) and returns HTTP 200 OK
  //    -> Mediabunny sequential mode slices exact init+media bytes and remuxes cleanly!
  const opfs200 = createMockOpfs();
  let outBlob200 = null;
  await executeAdaptiveHlsMux({
    taskId: "hls-byterange-200-fallback",
    spec: {
      kind: "hls",
      apiOrigin: "https://snap.dokitool.com",
      routes: [playlistUrl],
      filename: "fallback200.mp4",
      hlsOptions: { mode: "adaptive" },
    },
    signal: new AbortController().signal,
    fetchFn: async (rawUrl) => {
      const u = String(rawUrl);
      if (u === playlistUrl) {
        return makeResponseWithUrl(byterangePlaylist, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }, u);
      }
      return makeResponseWithUrl(
        combined,
        { status: 200, headers: { "content-type": "video/mp4", "content-length": String(combined.byteLength) } },
        u,
      );
    },
    opfsStorage: opfs200.storage,
    openOpfsSink: makeTestOpfsSink(opfs200),
    reportProgress: () => {},
    handoffSinkAndWaitRelease: async ({ sink }) => {
      outBlob200 = await sink.closeAndGetBlob();
      await sink.cleanup();
    },
    mediabunnyMod: mediabunny,
  });
  assert.ok(outBlob200 && outBlob200.size > 0);
  assert.equal(opfs200.files.size, 0);
});

test("EXT-X-SESSION-KEY validates AES-128 URIs, preserves clear variants on mixed Master, and classifies DRM failures accurately", async () => {
  const base = "https://v1.pinimg.com/videos/mc/hls/session/";

  // 1) Master with FairPlay EXT-X-SESSION-KEY sets hasDrmSessionKey=true without blind false-reject
  const fairPlayMaster = [
    "#EXTM3U",
    '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://drm.example.com/key"',
    "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360",
    "clear.m3u8",
  ].join("\n");
  const inspectedFp = inspectHlsPlaylistText(fairPlayMaster, `${base}master.m3u8`);
  assert.equal(inspectedFp.hasDrmSessionKey, true);
  assert.equal(inspectedFp.requiresMediabunny, true);

  // 2) Master with insecure http:// AES-128 EXT-X-SESSION-KEY fails closed immediately
  assert.throws(
    () =>
      inspectHlsPlaylistText(
        '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="http://v1.pinimg.com/k.key"\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nc.m3u8\n',
        `${base}master.m3u8`,
      ),
    (err) => err?.code === "HLS_INSECURE_KEY_URI",
  );

  // 3) Master with valid https:// whitelisted AES-128 EXT-X-SESSION-KEY registers key URL for 16B/HTTPS checks
  const aesSessionInsp = inspectHlsPlaylistText(
    '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="https://v1.pinimg.com/k.key"\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nc.m3u8\n',
    `${base}master.m3u8`,
  );
  assert.deepEqual(aesSessionInsp.keyUrls, ["https://v1.pinimg.com/k.key"]);

  // 4) Mixed Master (FairPlay EXT-X-SESSION-KEY + unencrypted clear child variant) still remuxes cleanly
  const { videoBytes } = await createSyntheticMp4MuxStreams();
  const vParts = splitFragmentedMp4(videoBytes);
  const clearChild = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:4",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:2.0,",
    "seg.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const opfsMixed = createMockOpfs();
  let mixedBlob = null;
  await executeAdaptiveHlsMux({
    taskId: "hls-session-key-mixed-clear",
    spec: {
      kind: "hls",
      apiOrigin: "https://snap.dokitool.com",
      routes: [`${base}master.m3u8`],
      filename: "mixed_clear.mp4",
      hlsOptions: { mode: "adaptive" },
    },
    signal: new AbortController().signal,
    fetchFn: async (rawUrl) => {
      const u = String(rawUrl);
      if (u === `${base}master.m3u8`) return makeResponseWithUrl(fairPlayMaster, { status: 200 }, u);
      if (u === `${base}clear.m3u8`) return makeResponseWithUrl(clearChild, { status: 200 }, u);
      if (u === `${base}init.mp4`) return makeResponseWithUrl(vParts.init, { status: 200 }, u);
      return makeResponseWithUrl(vParts.media, { status: 200 }, u);
    },
    opfsStorage: opfsMixed.storage,
    openOpfsSink: makeTestOpfsSink(opfsMixed),
    reportProgress: () => {},
    handoffSinkAndWaitRelease: async ({ sink }) => {
      mixedBlob = await sink.closeAndGetBlob();
      await sink.cleanup();
    },
    mediabunnyMod: mediabunny,
  });
  assert.ok(mixedBlob && mixedBlob.size > 0);
  assert.equal(opfsMixed.files.size, 0);

  // 5) DRM Master (FairPlay EXT-X-SESSION-KEY + unreadable/empty encrypted child) classifies as DRM_NOT_SUPPORTED
  const opfsDrm = createMockOpfs();
  const fakeDrmMb = {
    HLS_FORMATS: [{}],
    UrlSource: class {
      constructor(url, opts) {
        this._url = url;
        this._fetchFn = opts.fetchFn;
      }
    },
    Input: class {
      constructor({ source }) {
        this._source = source;
      }
      async getVideoTracks() {
        await this._source._fetchFn(this._source._url);
        return [];
      }
      async getAudioTracks() {
        return [];
      }
      dispose() {}
    },
    Mp4OutputFormat: class {},
    StreamTarget: class {},
    Output: class {},
    Conversion: { async init() { return {}; } },
  };
  await assert.rejects(
    () =>
      executeAdaptiveHlsMux({
        taskId: "hls-session-key-drm-classified",
        spec: {
          kind: "hls",
          apiOrigin: "https://snap.dokitool.com",
          routes: [`${base}master.m3u8`],
          filename: "drm.mp4",
          hlsOptions: { mode: "adaptive" },
        },
        signal: new AbortController().signal,
        fetchFn: async (u) => makeResponseWithUrl(fairPlayMaster, { status: 200 }, String(u)),
        opfsStorage: opfsDrm.storage,
        openOpfsSink: makeTestOpfsSink(opfsDrm),
        reportProgress: () => {},
        handoffSinkAndWaitRelease: async () => {},
        mediabunnyMod: fakeDrmMb,
      }),
    (err) => err?.code === "DRM_NOT_SUPPORTED",
  );
  assert.equal(opfsDrm.files.size, 0);
});
