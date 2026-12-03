import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  loadExtensionFlowModules,
  createMockOpfs,
  createTrackedUrlApi,
  loadSidePanelSfc,
  mountSfcTree,
  buildSampleBilibiliDashMedia,
  makeTestOpfsSink,
} from "./helpers/extensionDownloadFlowHarness.mjs";
import {
  createUserscriptController,
  sendHelperRequest,
} from "../src/utils/youtubeHelperCore.js";
import { createDownloadCoordinator } from "../src/extension/bg/downloadCoordinator.ts";
import { createMultiPartQueue } from "../src/extension/bg/multiPartQueue.ts";
import { fetchYouTubeTrackToOpfs } from "../src/extension/youtubeMuxDownload.ts";
import { buildEnqueueItemsForMedia } from "../src/extension/planning/enqueuePlanBuilder.ts";
import { localizeExtensionError } from "../src/extension/i18n.ts";

let storage;
let extensionDownloadMod;
let targetSpecBuilderMod;
let specRefresherMod;
let SidePanelResult;
let SidePanelApp;

before(async () => {
  ({
    storage,
    extensionDownloadMod,
    targetSpecBuilderMod,
    specRefresherMod,
  } = await loadExtensionFlowModules());
  SidePanelResult = await loadSidePanelSfc(
    "../src/extension/components/SidePanelResult.vue",
  );
  SidePanelApp = await loadSidePanelSfc("../src/extension/SidePanelApp.vue");
});

beforeEach(() => {
  storage.resetInMemoryExtensionStorage();
});

const BASE_SETTINGS = {
  apiBaseUrl: "https://snap.dokitool.com",
  bearerToken: "",
  qualityPreference: "best",
  batchSaveMode: "zip",
  subfolderPrefix: "",
  autoFollowTab: true,
  useSaveFilePicker: false,
  theme: "system",
  locale: "zh-CN",
};

function makeResp(status, body = "", headers = {}) {
  const bytes =
    body instanceof Uint8Array ? body : new TextEncoder().encode(body);
  return new Response(bytes, { status, headers });
}

test("extensionDownload emits MEDIA_URL_EXPIRED + httpStatus and fast-fails on 403/410 for hls, segments, and batch_zip", async () => {
  const scenarios = [
    {
      name: "hls manifest 403",
      spec: {
        kind: "hls",
        apiOrigin: "https://snap.dokitool.com",
        routes: ["https://upos-sz-mirrorcos.bilivideo.com/live/expired.m3u8"],
        filename: "hls_manifest.ts",
      },
      expectedStatus: 403,
      expectedMaxCalls: 1,
      fetchImpl: async () => makeResp(403, "Forbidden"),
    },
    {
      name: "hls BYTERANGE segment 410",
      spec: {
        kind: "hls",
        apiOrigin: "https://snap.dokitool.com",
        routes: ["https://upos-sz-mirrorcos.bilivideo.com/live/ok.m3u8"],
        filename: "hls_seg.ts",
      },
      expectedStatus: 410,
      expectedMaxCalls: 2,
      fetchImpl: async (url) => {
        if (String(url).endsWith(".m3u8")) {
          return makeResp(
            200,
            "#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\n#EXT-X-BYTERANGE:16@0\nseg0.ts\n#EXT-X-ENDLIST\n",
          );
        }
        return makeResp(410, "Gone");
      },
    },
    {
      name: "segments single-route 403 fast-fail",
      spec: {
        kind: "segments",
        apiOrigin: "https://snap.dokitool.com",
        routes: ["https://upos-sz-mirrorcos.bilivideo.com/seg0.flv"],
        filename: "seg_403.flv",
        segments: [
          {
            url: "https://upos-sz-mirrorcos.bilivideo.com/seg0.flv",
          },
        ],
      },
      expectedStatus: 403,
      expectedMaxCalls: 1,
      fetchImpl: async () => makeResp(403, "Forbidden"),
    },
    {
      name: "batch_zip entry 403",
      spec: {
        kind: "batch_zip",
        apiOrigin: "https://snap.dokitool.com",
        routes: ["https://sns-webpic-qc.xhscdn.com/p1.jpg"],
        filename: "album.zip",
        zipEntries: [
          {
            entryName: "001.jpg",
            routes: ["https://sns-webpic-qc.xhscdn.com/p1.jpg"],
          },
        ],
      },
      expectedStatus: 403,
      expectedMaxCalls: 1,
      fetchImpl: async () => makeResp(403, "Forbidden"),
    },
  ];

  for (const tc of scenarios) {
    let calls = 0;
    const errors = [];
    const { root } = createMockOpfs();
    const { urlApi } = createTrackedUrlApi();
    const dl = extensionDownloadMod.createOffscreenDownloadExecutor({
      fetchImpl: async (url, init) => {
        calls += 1;
        return tc.fetchImpl(url, init);
      },
      getOpfsRoot: async () => root,
      urlApi,
      onError: (msg) => errors.push(msg),
    });

    dl.startTask(`t-${tc.name}`, tc.spec);
    await dl.waitForIdle();
    dl.dispose();

    assert.equal(errors.length, 1, `${tc.name}: expected exactly 1 error`);
    assert.equal(
      errors[0].code,
      "MEDIA_URL_EXPIRED",
      `${tc.name}: expected MEDIA_URL_EXPIRED`,
    );
    assert.equal(
      errors[0].httpStatus,
      tc.expectedStatus,
      `${tc.name}: expected httpStatus=${tc.expectedStatus}`,
    );
    assert.ok(
      calls <= tc.expectedMaxCalls,
      `${tc.name}: expected <= ${tc.expectedMaxCalls} fetch calls (fast-fail), got ${calls}`,
    );
  }
});

test("youtubeHelperCore fast-fails 403/410 with MEDIA_URL_EXPIRED and preserves httpStatus over IPC", async () => {
  // 1. ensureSize HTTP 403 (youtube_direct without clen)
  let probeCalls = 0;
  const target1 = new EventTarget();
  const unmount1 = createUserscriptController({
    eventTarget: target1,
    muxConfig: { chunkSize: 4096, maxRetries: 3, retryBaseDelayMs: 5 },
    gmXmlhttpRequest(details) {
      probeCalls += 1;
      details.onload({
        status: 403,
        responseHeaders: "",
        response: new ArrayBuffer(0),
      });
    },
  }).mount();

  try {
    await assert.rejects(
      sendHelperRequest(
        "download",
        {
          url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=18&expire=9999999999",
          filename: "expired_direct.mp4",
        },
        { eventTarget: target1, timeoutMs: 5000 },
      ),
      (err) => {
        assert.equal(err.code, "MEDIA_URL_EXPIRED");
        assert.equal(err.httpStatus, 403);
        return true;
      },
    );
    assert.equal(probeCalls, 1);
  } finally {
    unmount1();
  }

  // 2. downloadSingleChunk HTTP 410 (known clen -> skips 0-0 probe, hits chunk 0 -> fast-fails without retries)
  let chunkCalls = 0;
  const target2 = new EventTarget();
  const unmount2 = createUserscriptController({
    eventTarget: target2,
    muxConfig: { chunkSize: 4096, maxRetries: 3, retryBaseDelayMs: 5 },
    gmXmlhttpRequest(details) {
      chunkCalls += 1;
      details.onload({
        status: 410,
        responseHeaders: "",
        response: new ArrayBuffer(0),
      });
    },
  }).mount();

  try {
    await assert.rejects(
      sendHelperRequest(
        "download",
        {
          url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=18&clen=4096&expire=9999999999",
          filename: "expired_chunk.mp4",
          sizeBytes: 4096,
        },
        { eventTarget: target2, timeoutMs: 5000 },
      ),
      (err) => {
        assert.equal(err.code, "MEDIA_URL_EXPIRED");
        assert.equal(err.httpStatus, 410);
        return true;
      },
    );
    assert.equal(chunkCalls, 1, "chunk 410 must fast-fail without burning maxRetries");
  } finally {
    unmount2();
  }
});

test("youtubeMuxDownload fetchYouTubeTrackToOpfs fast-fails chunk 403/410 with MEDIA_URL_EXPIRED without burning maxRetries", async () => {
  let fetchCalls = 0;
  const trackUrl =
    "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&clen=16384&expire=9999999999";
  await assert.rejects(
    fetchYouTubeTrackToOpfs({
      taskId: "yt-fastfail-1",
      spec: {
        kind: "youtube_mux",
        apiOrigin: "https://snap.dokitool.com",
        routes: [trackUrl],
        filename: "yt.mp4",
        youtubeMux: {
          videoUrl: trackUrl,
          audioUrl: trackUrl,
          outputContainer: "mp4",
        },
      },
      trackParams: {
        role: "video",
        routes: [trackUrl],
        estimatedSize: 16384,
        signal: new AbortController().signal,
        onProgress: () => {},
      },
      fetchFn: async () => {
        fetchCalls += 1;
        return makeResp(403, "Forbidden");
      },
      openOpfsSink: makeTestOpfsSink(createMockOpfs()),
      chunkSizeBytes: 16384,
      concurrency: 1,
      maxRetries: 3,
      retryBaseDelayMs: 5,
    }),
    (err) => {
      assert.equal(err.code, "MEDIA_URL_EXPIRED");
      assert.equal(err.httpStatus, 403);
      return true;
    },
  );
  assert.equal(
    fetchCalls,
    1,
    "youtubeMuxDownload must fast-fail 403 on attempt 1 without 3 retries",
  );
});

test("downloadCoordinator conservative native expiry recovery: SERVER_FORBIDDEN refreshes once, 404/410/401/USER_CANCELED fail closed", async () => {
  const runCase = async ({
    firstReason,
    secondState = "complete",
    secondReason,
  }) => {
    const tasks = new Map();
    const pendingBlobDownloads = new Map();
    const prepareCalls = [];
    let nextDlId = 100;
    const downloadedUrls = [];

    const fakeChrome = {
      downloads: {
        download: async ({ url }) => {
          downloadedUrls.push(url);
          return ++nextDlId;
        },
        cancel: async () => {},
        search: async () => [],
      },
      offscreen: {
        createDocument: async () => {},
        closeDocument: async () => {},
      },
    };

    const coordinator = createDownloadCoordinator({
      chromeApi: fakeChrome,
      tasks,
      parseAbortControllers: new Map(),
      pendingBlobDownloads,
      offscreenIdleCloseMs: 60_000,
      nextId: (prefix) => `${prefix}-native-1`,
      insertOrUpdateTask: (t) => tasks.set(t.id, t),
      countActiveTasks: () =>
        Array.from(tasks.values()).filter(
          (t) =>
            t.status !== "completed" &&
            t.status !== "failed" &&
            t.status !== "cancelled",
        ).length,
      notifyIfCompletelyIdle: () => {},
      storage: {
        getSettings: async () => BASE_SETTINGS,
        recordSavedWork: async () => {},
      },
      syncDynamicDnrRules: async () => [],
      resolveExtraAllowedMediaOrigins: async () => [],
      prepareSpecForDispatch: async ({ spec, dispatchOpts }) => {
        prepareCalls.push({
          forceRefresh: Boolean(dispatchOpts?.forceRefresh),
          route: spec.routes[0],
        });
        if (dispatchOpts?.forceRefresh) {
          return {
            ok: true,
            enrichedSpec: {
              ...spec,
              routes: ["https://cdn.example-tier2.org/video_fresh.mp4"],
            },
            effectiveAllowedOrigins: [],
          };
        }
        return {
          ok: true,
          enrichedSpec: spec,
          effectiveAllowedOrigins: [],
        };
      },
      broadcastTasksUpdated: async () => {},
      updateBadge: () => {},
      trackBackgroundJob: (p) => p,
      nowFn: () => 1_700_000_000_000,
      isDisposed: () => false,
      maxConcurrentSpecDispatches: 2,
    });

    const spec = {
      kind: "direct_file",
      apiOrigin: "https://snap.dokitool.com",
      routes: ["https://cdn.example-tier2.org/video_expired.mp4"],
      filename: "tier2.mp4",
      refreshContext: {
        parseUrl: "https://www.reddit.com/r/videos/comments/abc123/test/",
        platform: "reddit",
        itemId: "item-1",
        variantId: "v-1",
      },
    };
    const taskId = "task-native-1";
    tasks.set(taskId, {
      id: taskId,
      title: "Tier2 Video",
      filename: "tier2.mp4",
      platform: "reddit",
      status: "queued",
      statusText: "排队中...",
      percent: 0,
      loaded: 0,
      total: 0,
      speed: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      retryPayload: { kind: "spec", spec },
    });

    await coordinator.dispatchSpecTaskToOffscreen(taskId, spec);
    assert.equal(downloadedUrls.length, 1);
    const firstId = nextDlId;

    coordinator.onChromeDownloadChanged({
      id: firstId,
      state: { current: "interrupted" },
      error: { current: firstReason },
    });
    await new Promise((r) => setTimeout(r, 25));

    if (downloadedUrls.length === 2) {
      const secondId = nextDlId;
      coordinator.onChromeDownloadChanged({
        id: secondId,
        state: { current: secondState },
        ...(secondReason ? { error: { current: secondReason } } : {}),
      });
      await new Promise((r) => setTimeout(r, 25));
    }

    return {
      task: tasks.get(taskId),
      prepareCalls,
      downloadedUrls,
    };
  };

  // 1. SERVER_FORBIDDEN (403) refreshes once and completes with fresh URL
  const ok403 = await runCase({
    firstReason: "SERVER_FORBIDDEN",
    secondState: "complete",
  });
  assert.equal(ok403.prepareCalls.length, 2);
  assert.equal(ok403.prepareCalls[1].forceRefresh, true);
  assert.deepEqual(ok403.downloadedUrls, [
    "https://cdn.example-tier2.org/video_expired.mp4",
    "https://cdn.example-tier2.org/video_fresh.mp4",
  ]);
  assert.equal(ok403.task.status, "completed");
  assert.equal(ok403.task.autoRefreshCount, 1);

  // 2. Persistent SERVER_FORBIDDEN after 1 refresh stops (zero infinite loop) and records MEDIA_URL_EXPIRED
  const persist403 = await runCase({
    firstReason: "SERVER_FORBIDDEN",
    secondState: "interrupted",
    secondReason: "SERVER_FORBIDDEN",
  });
  assert.equal(persist403.prepareCalls.length, 2);
  assert.equal(persist403.task.status, "failed");
  assert.equal(persist403.task.lastErrorCode, "MEDIA_URL_EXPIRED");
  assert.equal(persist403.task.lastErrorHttpStatus, 403);

  // 3. Conservative fail-closed on SERVER_BAD_CONTENT (404), SERVER_FAILED (410/429/500), SERVER_UNAUTHORIZED (401), USER_CANCELED
  for (const reason of [
    "SERVER_BAD_CONTENT",
    "SERVER_FAILED",
    "SERVER_UNAUTHORIZED",
    "USER_CANCELED",
  ]) {
    const res = await runCase({ firstReason: reason });
    assert.equal(
      res.prepareCalls.length,
      1,
      `${reason} must NOT trigger automatic native refresh`,
    );
    assert.equal(res.downloadedUrls.length, 1);
    assert.equal(
      res.task.status,
      reason === "USER_CANCELED" ? "cancelled" : "failed",
    );
  }
});

test("specRefresher routes YouTube/TikTok refresh via client-assisted parseSupportedUrlInternal and fail-closes youtube_mux without audio", async () => {
  const youtubeUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
  const ytSpec = {
    kind: "youtube_mux",
    apiOrigin: "https://snap.dokitool.com",
    routes: ["https://rr1---sn-old.googlevideo.com/videoplayback?itag=137"],
    filename: "yt_1080p.mp4",
    mimeType: "video/mp4",
    youtubeMux: {
      videoUrl: "https://rr1---sn-old.googlevideo.com/videoplayback?itag=137",
      audioUrl: "https://rr1---sn-old.googlevideo.com/videoplayback?itag=140",
      outputContainer: "mp4",
    },
    refreshContext: {
      parseUrl: youtubeUrl,
      platform: "youtube",
      itemId: "yt-main",
      variantId: "v-137",
      // Present on Unified-v1 wire (OmitItemResolveURL=false); MUST NOT hijack YouTube refresh to server /api/resolve
      resolveUrl:
        "/api/resolve?schema_version=1.0&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DdQw4w9WgXcQ&item_id=yt-main",
    },
  };

  let parseCalls = 0;
  let resolveCalls = 0;

  const refresherOk = specRefresherMod.createSpecRefresher({
    parseSupportedUrlInternal: async (matched) => {
      parseCalls += 1;
      assert.equal(matched.platform, "youtube");
      return {
        platform: "youtube",
        content_id: "dQw4w9WgXcQ",
        source_url: youtubeUrl,
        items: [
          {
            id: "yt-main",
            type: "video",
            state: "ready",
            variants: [
              {
                id: "v-137",
                state: "ready",
                metadata: {
                  extension: "mp4",
                  mime_type: "video/mp4",
                  video_codec: "avc1.640028",
                  has_audio: false,
                  height: 1080,
                },
                delivery: {
                  kind: "file",
                  sources: [
                    {
                      id: "sv",
                      url: "https://rr2---sn-fresh.googlevideo.com/videoplayback?itag=137&expire=9999999999",
                      size_bytes: 2048,
                    },
                  ],
                },
              },
            ],
          },
        ],
        attachments: [
          {
            id: "yt-audio-140",
            role: "background_audio",
            resource: {
              id: "ra-140",
              role: "audio",
              metadata: {
                extension: "m4a",
                mime_type: "audio/mp4",
                audio_codec: "mp4a.40.2",
                has_audio: true,
              },
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "sa",
                    url: "https://rr2---sn-fresh.googlevideo.com/videoplayback?itag=140&expire=9999999999",
                    size_bytes: 512,
                  },
                ],
              },
            },
          },
        ],
      };
    },
    resolveLazyItemInternal: async () => {
      resolveCalls += 1;
      throw new Error("should not call server /api/resolve for YouTube");
    },
    nowFn: () => 1_700_000_000_000,
  });

  const refreshed = await refresherOk.refreshSpecFromContext(
    ytSpec,
    BASE_SETTINGS,
  );
  assert.equal(parseCalls, 1);
  assert.equal(resolveCalls, 0);
  assert.equal(refreshed.kind, "youtube_mux");
  assert.match(refreshed.youtubeMux.videoUrl, /rr2---sn-fresh/);
  assert.match(refreshed.youtubeMux.audioUrl, /itag=140/);

  // Fail-closed: if re-parsed YouTube media lacks audio track, NEVER silently downgrade to video-only direct_file
  const refresherNoAudio = specRefresherMod.createSpecRefresher({
    parseSupportedUrlInternal: async () => ({
      platform: "youtube",
      content_id: "dQw4w9WgXcQ",
      source_url: youtubeUrl,
      items: [
        {
          id: "yt-main",
          type: "video",
          state: "ready",
          variants: [
            {
              id: "v-137",
              state: "ready",
              metadata: {
                extension: "mp4",
                mime_type: "video/mp4",
                video_codec: "avc1.640028",
                has_audio: false,
                height: 1080,
              },
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "sv",
                    url: "https://rr2---sn-fresh.googlevideo.com/videoplayback?itag=137",
                  },
                ],
              },
            },
          ],
        },
      ],
      attachments: [],
    }),
    resolveLazyItemInternal: async () => {
      throw new Error("should not call /api/resolve");
    },
    nowFn: () => 1_700_000_000_000,
  });

  await assert.rejects(
    refresherNoAudio.refreshSpecFromContext(ytSpec, BASE_SETTINGS),
    /重新解析后未找到可用音频轨，无法无损合流/,
  );
});

test("single-parse album batch_zip attaches batchEntries and refreshes strictly by identity (fail-closed on drift/missing/oversize)", async () => {
  const albumUrl = "https://www.xiaohongshu.com/explore/album_refresh_test";
  const makeAlbumMedia = ({
    contentId = "xhs_album_1",
    platform = "xiaohongshu",
    host = "https://sns-webpic-qc.xhscdn.com",
    version = "v1",
    omitSecond = false,
    secondVariantId = "v-2",
    sizeBytes = 1024,
  } = {}) => ({
    platform,
    content_id: contentId,
    title: "Kyoto Album",
    source_url: albumUrl,
    default_item_id: "img-1",
    items: [
      {
        id: "img-1",
        index: 1,
        type: "image",
        state: "ready",
        default: { variant_id: "v-1", source_id: "s-1", url: `${host}/${version}_1.jpg` },
        variants: [
          {
            id: "v-1",
            state: "ready",
            label: "原图",
            metadata: { extension: "jpg", mime_type: "image/jpeg" },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-1",
                  url: `${host}/${version}_1.jpg`,
                  size_bytes: sizeBytes,
                },
              ],
            },
          },
        ],
      },
      ...(omitSecond
        ? []
        : [
            {
              id: "img-2",
              index: 2,
              type: "image",
              state: "ready",
              default: {
                variant_id: secondVariantId,
                source_id: "s-2",
                url: `${host}/${version}_2.jpg`,
              },
              variants: [
                {
                  id: secondVariantId,
                  state: "ready",
                  label: "原图",
                  metadata: { extension: "jpg", mime_type: "image/jpeg" },
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "s-2",
                        url: `${host}/${version}_2.jpg`,
                        size_bytes: sizeBytes,
                      },
                    ],
                  },
                },
              ],
            },
          ]),
    ],
  });

  const mediaV1 = makeAlbumMedia({ version: "v1" });
  const builtChecklist = targetSpecBuilderMod.buildChecklistZipEnqueueItem({
    media: mediaV1,
    entries: mediaV1.items.map((item, idx) => ({ item, ordinalIndex: idx + 1 })),
    totalCount: 2,
    settings: BASE_SETTINGS,
    livePhotoFilter: "both",
  });
  assert.equal(builtChecklist.ok, true);
  const zipSpec = builtChecklist.item.spec;
  assert.equal(zipSpec.kind, "batch_zip");
  assert.equal(zipSpec.refreshContext?.contentId, "xhs_album_1");
  assert.equal(zipSpec.refreshContext?.batchEntries?.length, 2);

  // Planning builder parity
  const planned = buildEnqueueItemsForMedia(mediaV1, {
    apiOrigin: "https://snap.dokitool.com",
    batchSaveMode: "zip",
  });
  assert.equal(planned.length, 1);
  assert.equal(planned[0].spec.refreshContext?.batchEntries?.length, 2);

  // 1. Happy path: exact identity match refreshes both entries cleanly
  const refresherOk = specRefresherMod.createSpecRefresher({
    parseSupportedUrlInternal: async () => makeAlbumMedia({ version: "v2" }),
    resolveLazyItemInternal: async () => {
      throw new Error("unexpected resolve");
    },
    nowFn: () => 1_700_000_000_000,
  });
  const refreshed = await refresherOk.refreshSpecFromContext(
    zipSpec,
    BASE_SETTINGS,
  );
  assert.equal(refreshed.kind, "batch_zip");
  assert.equal(refreshed.zipEntries.length, 2);
  assert.deepEqual(
    refreshed.zipEntries.map((e) => e.entryName),
    zipSpec.zipEntries.map((e) => e.entryName),
  );
  assert.match(refreshed.zipEntries[0].routes[0], /v2_1\.jpg$/);
  assert.match(refreshed.zipEntries[1].routes[0], /v2_2\.jpg$/);

  // 2. Fail-closed adversarial cases: contentId drift, missing content_id, unexpected content_id, missing item, variant change, unwhitelisted host, oversize
  const adversarialCases = [
    {
      name: "content_id mismatch",
      media: makeAlbumMedia({ contentId: "xhs_other_work", version: "v2" }),
      pattern: /作品身份已变化/,
    },
    {
      name: "refreshed content_id missing while original had contentId",
      media: { ...makeAlbumMedia({ version: "v2" }), content_id: undefined },
      pattern: /缺少作品身份/,
    },
    {
      name: "missing item 2",
      media: makeAlbumMedia({ omitSecond: true, version: "v2" }),
      pattern: /部分条目已不可用/,
    },
    {
      name: "variant changed",
      media: makeAlbumMedia({ secondVariantId: "v-2-downgraded", version: "v2" }),
      pattern: /画质\/条目版本已变化/,
    },
    {
      name: "unwhitelisted refreshed host",
      media: makeAlbumMedia({ host: "https://evil.untrusted-cdn.invalid", version: "v2" }),
      pattern: /不在扩展打包白名单内/,
    },
    {
      name: "exceeds 500 MiB after refresh",
      media: makeAlbumMedia({ sizeBytes: 300 * 1024 * 1024, version: "v2" }),
      pattern: /500 MB/,
    },
  ];
  for (const ac of adversarialCases) {
    const r = specRefresherMod.createSpecRefresher({
      parseSupportedUrlInternal: async () => ac.media,
      resolveLazyItemInternal: async () => {
        throw new Error("unexpected resolve");
      },
      nowFn: () => 1_700_000_000_000,
    });
    await assert.rejects(
      r.refreshSpecFromContext(zipSpec, BASE_SETTINGS),
      ac.pattern,
      `${ac.name} must fail closed`,
    );
  }

  // Original missing contentId + refreshed suddenly introducing content_id must also fail closed
  const noIdSpec = {
    ...zipSpec,
    refreshContext: {
      ...zipSpec.refreshContext,
      contentId: undefined,
    },
  };
  const refresherUnexpectedId = specRefresherMod.createSpecRefresher({
    parseSupportedUrlInternal: async () =>
      makeAlbumMedia({ contentId: "xhs_unexpected_id", version: "v2" }),
    resolveLazyItemInternal: async () => {
      throw new Error("unexpected resolve");
    },
    nowFn: () => 1_700_000_000_000,
  });
  await assert.rejects(
    refresherUnexpectedId.refreshSpecFromContext(noIdSpec, BASE_SETTINGS),
    /作品身份已变化/,
  );
});

test("multiPartQueue fails with clean user-facing error (never TypeError) when resolved part yields no downloadable spec", async () => {
  const tasks = new Map();
  const queue = createMultiPartQueue({
    tasks,
    parseAbortControllers: new Map(),
    storage: { getSettings: async () => BASE_SETTINGS },
    resolveLazyItemInternal: async () => ({
      platform: "bilibili",
      content_id: "BV1EMPTY",
      source_url: "https://www.bilibili.com/video/BV1EMPTY",
      items: [
        {
          id: "p2",
          type: "video",
          state: "ready",
          variants: [],
        },
      ],
    }),
    resolveExtraAllowedMediaOrigins: async () => [],
    enrichSpecAllowedOrigins: async (spec) => spec,
    dispatchSpecTaskToOffscreen: async () => {},
    waitTaskSettled: async () => {},
    insertOrUpdateTask: (t) => tasks.set(t.taskId, t),
    nextId: (prefix) => (prefix === "task" ? "mp-empty-1" : "mp-batch-1"),
    updateBadge: () => {},
    broadcastTasksUpdated: async () => {},
    onTaskHistoryChange: async () => {},
    scheduleOffscreenIdleCloseIfIdle: () => {},
    notifyIfCompletelyIdle: () => {},
    nowFn: () => 1_700_000_000_000,
    isDisposed: () => false,
    trackBackgroundJob: (p) => p,
    maxBatchDownloadConcurrency: 2,
  });

  await queue.enqueueMultiPartItems({
    type: "ENQUEUE_MULTIPART_ITEMS",
    media: {
      platform: "bilibili",
      contentId: "BV1EMPTY",
      title: "Empty Resolved Ep",
      sourceUrl: "https://www.bilibili.com/video/BV1EMPTY",
      totalItemCount: 2,
    },
    items: [
      {
        itemId: "p2",
        index: 2,
        state: "deferred",
        title: "Part 2",
        resolveUrl:
          "/api/resolve?schema_version=1.0&url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1EMPTY&item_id=p2",
      },
    ],
    qualityPreference: "best",
    subfolderPrefix: "",
  });
  await new Promise((r) => setTimeout(r, 30));

  const task = tasks.get("mp-empty-1");
  assert.equal(task.status, "failed");
  assert.ok(task.error && typeof task.error === "string");
  assert.doesNotMatch(task.error, /TypeError|undefined/);
  assert.equal(
    localizeExtensionError("分集解析完成但当前无可下载的媒体线路", "en"),
    "Episode resolved, but no downloadable media route is available.",
  );
});

test("SidePanelResult disables ZIP upfront when only deferred episodes are selected (sibling DASH check + deferred subfolder guidance)", async () => {
  const base = buildSampleBilibiliDashMedia();
  const media = {
    ...base,
    items: [
      base.items[0],
      {
        id: "p2",
        index: 2,
        type: "video",
        state: "deferred",
        title: "Part 2",
        resolve_url:
          "/api/resolve?schema_version=1.0&url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1GJ411x7h7&item_id=p2",
      },
      {
        id: "p3",
        index: 3,
        type: "video",
        state: "deferred",
        title: "Part 3",
        resolve_url:
          "/api/resolve?schema_version=1.0&url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1GJ411x7h7&item_id=p3",
      },
    ],
  };
  const view = mountSfcTree(SidePanelResult, {
    media,
    settings: BASE_SETTINGS,
    locale: "zh-CN",
    workFingerprint: "bilibili:BV1GJ411x7h7",
    isSaved: false,
    resolvingItemIds: new Set(),
  });
  try {
    await view.flush();
    // Uncheck p1 (first checkbox in multi-P checklist) so only deferred p2/p3 remain checked
    const checkboxes = view.findAll(
      (n) =>
        n.type === "button" &&
        typeof n.props?.class === "string" &&
        n.props.class.includes("sp-ep-row__check"),
    );
    assert.ok(checkboxes.length >= 2);
    await view.fire(checkboxes[0], "onClick", { stopPropagation() {} });
    await view.flush();

    const zipPill = view.findAll(
      (n) => n.type === "button" && n.props?.["data-save-mode"] === "zip",
    )[0];
    assert.ok(zipPill, "ZIP toggle pill rendered");
    assert.equal(
      Boolean(zipPill.props.disabled),
      true,
      "ZIP pill MUST be disabled when only deferred items are checked",
    );
  } finally {
    view.unmount();
  }
});

test("SidePanelApp header toggles (locale + theme + autoFollowTab) coalesce across keys without cross-clobbering or stale snapshot flicker", async () => {
  const origChrome = globalThis.chrome;
  const origDoc = globalThis.document;
  const origLs = globalThis.localStorage;
  let portListener = null;
  const pendingUpdates = [];
  let currentSettings = { ...BASE_SETTINGS, locale: "en", theme: "system", autoFollowTab: true };

  const fakeDoc = {
    documentElement: {
      lang: "en",
      dataset: {},
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, f) { f ? this._set.add(c) : this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
    },
    title: "",
  };
  globalThis.document = fakeDoc;
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.chrome = {
    runtime: {
      connect: () => ({
        onMessage: { addListener: (fn) => { portListener = fn; }, removeListener: () => {} },
        onDisconnect: { addListener: () => {}, removeListener: () => {} },
        disconnect: () => {},
      }),
      sendMessage: (msg, cb) => {
        if (msg.type === "GET_INITIAL_STATE") {
          cb({
            ok: true,
            data: {
              settings: { ...currentSettings },
              connection: null,
              tabSync: null,
              tasks: [],
              savedWorkFingerprints: [],
              pendingIntent: null,
            },
          });
          return;
        }
        if (msg.type === "UPDATE_SETTINGS") {
          pendingUpdates.push({ patch: msg.patch, resolve: cb });
          return;
        }
        cb({ ok: true, data: {} });
      },
      lastError: null,
    },
  };

  const tree = mountSfcTree(SidePanelApp, {});
  try {
    await new Promise((r) => setTimeout(r, 10));
    await tree.flush();

    const localeBtn = tree.findAll((n) => n.props?.["data-testid"] === "header-locale-btn")[0];
    const themeBtn = tree.findAll(
      (n) =>
        n.type === "button" &&
        typeof n.props?.class === "string" &&
        n.props.class.includes("sp-theme-btn"),
    )[0];
    const autoBtn = tree.findAll(
      (n) =>
        n.type === "button" &&
        typeof n.props?.class === "string" &&
        n.props.class.includes("sp-follow-pill"),
    )[0];
    assert.ok(localeBtn && themeBtn && autoBtn, "Header locale, theme, and auto-follow buttons found");

    // 1. Click locale -> RPC #1 in-flight
    await tree.fire(localeBtn, "onClick");
    assert.equal(pendingUpdates.length, 1);
    assert.deepEqual(pendingUpdates[0].patch, { locale: "zh-CN" });

    // 2. While RPC #1 is pending, click theme AND auto-follow -> queued, NOT racing concurrently
    await tree.fire(themeBtn, "onClick");
    await tree.fire(autoBtn, "onClick");
    assert.equal(pendingUpdates.length, 1);

    // 3. Stale snapshot with old theme/autoFollow arrives mid-flight -> MUST NOT clobber queued optimistic values
    portListener?.({
      type: "STATE_SNAPSHOT",
      snapshot: {
        settings: { ...currentSettings, locale: "zh-CN", theme: "system", autoFollowTab: true },
        connection: null,
        tabSync: null,
        tasks: [],
        savedWorkFingerprints: [],
        pendingIntent: null,
      },
    });
    await tree.flush();
    assert.equal(fakeDoc.documentElement.lang, "zh-CN");

    // 4. RPC #1 finishes -> coalesces BOTH queued theme + autoFollowTab into single RPC #2!
    currentSettings = { ...currentSettings, locale: "zh-CN" };
    pendingUpdates.shift().resolve({ ok: true, data: { settings: { ...currentSettings } } });
    await new Promise((r) => setTimeout(r, 15));
    await tree.flush();

    assert.equal(pendingUpdates.length, 1);
    assert.equal(pendingUpdates[0].patch.autoFollowTab, false);
    assert.ok(pendingUpdates[0].patch.theme && pendingUpdates[0].patch.theme !== "system");

    // 5. RPC #2 succeeds -> all 3 keys committed cleanly
    currentSettings = { ...currentSettings, ...pendingUpdates[0].patch };
    pendingUpdates.shift().resolve({ ok: true, data: { settings: { ...currentSettings } } });
    await new Promise((r) => setTimeout(r, 15));
    await tree.flush();
    assert.equal(pendingUpdates.length, 0);
  } finally {
    tree.unmount();
    globalThis.chrome = origChrome;
    globalThis.document = origDoc;
    globalThis.localStorage = origLs;
  }
});

test("i18n localizes all new PR-2 archive/deferred/multipart error strings to English with zero CJK leaks", () => {
  const samples = [
    "多P延迟解析条目请使用「存子文件夹」后台流式下载（支持断点与自动刷新）",
    "分集解析完成但当前无可下载的媒体线路",
    "当前压缩包不支持自动整包刷新，请重新解析或改用「存子文件夹」下载",
    "整包刷新失败：重新解析的作品身份已变化，已中止打包",
    "整包刷新失败：原选中的部分条目已不可用或变为延迟解析，请重新解析或改用「存子文件夹」",
    "重新解析后未找到可用音频轨，无法无损合流",
  ];
  for (const zh of samples) {
    const en = localizeExtensionError(zh, "en");
    assert.ok(en && en !== zh, `Expected EN translation for: ${zh}`);
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/, `EN translation must have 0 CJK: ${en}`);
  }
});
