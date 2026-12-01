import test from "node:test";
import assert from "node:assert/strict";
import { createSSRApp, h, reactive } from "vue";
import { renderToString } from "vue/server-renderer";
import * as mediabunny from "mediabunny";
import {
  computeSplitMuxEarliestExpiresAtMs,
  resolveWhitelistedExtensionSplitMuxSpec,
  toOffscreenDashMuxSpec,
} from "../src/core/media/index.ts";
import { buildAllQualityOptions } from "../src/components/result/resultPresentation.ts";
import {
  createMockOpfs,
  createSyntheticMp4MuxStreams,
  loadExtensionFlowModules,
  makeTestOpfsSink,
} from "./helpers/extensionDownloadFlowHarness.mjs";
import { loadSfc, loadSfcModule } from "./helpers/loadSfc.mjs";

const PROD_ORIGIN = "https://snap.dokitool.com";
const VIDEO_720_URL =
  "https://scontent-nrt1-1.cdninstagram.com/v/t50.2886-16/ig-video-720p.mp4?efg=test";
const VIDEO_480_URL =
  "https://scontent-nrt1-1.cdninstagram.com/v/t50.2886-16/ig-video-480p.mp4?efg=test";
const AUDIO_M4A_URL =
  "https://scontent-nrt1-1.cdninstagram.com/v/t50.2886-16/ig-audio-aac.m4a?efg=test";
const AUDIO_ATT_URL =
  "https://scontent-nrt1-1.cdninstagram.com/v/t50.2886-16/ig-audio-att.m4a?efg=test";

function buildInstagramSplitMedia(overrides = {}) {
  const videoExpires = overrides.videoExpiresAt ?? "2099-12-01T15:00:00Z";
  const audioExpires = overrides.audioExpiresAt ?? "2099-12-01T14:30:00Z";
  const includeAudioVariant = overrides.includeAudioVariant !== false;
  const includeAttachment = overrides.includeAttachment !== false;
  const videoUrl = overrides.videoUrl ?? VIDEO_720_URL;
  const audioUrl = overrides.audioUrl ?? AUDIO_M4A_URL;

  const variants = [
    {
      id: "v-ig-720",
      label: "720p（仅视频无声）",
      state: "ready",
      metadata: {
        width: 720,
        height: 1280,
        fps: 30,
        video_codec: "avc1.64001F",
        extension: "mp4",
        container: "mp4",
        mime_type: "video/mp4",
        has_audio: false,
        bitrate_bps: 1_800_000,
      },
      delivery: {
        kind: "file",
        sources: [
          {
            id: "s-v720",
            url: videoUrl,
            access: "direct",
            size_bytes: 2_500_000,
            expires_at: videoExpires,
          },
        ],
      },
    },
    {
      id: "v-ig-480",
      label: "480p（仅视频无声）",
      state: "ready",
      metadata: {
        width: 480,
        height: 854,
        fps: 30,
        video_codec: "avc1.64001E",
        extension: "mp4",
        container: "mp4",
        mime_type: "video/mp4",
        has_audio: false,
        bitrate_bps: 900_000,
      },
      delivery: {
        kind: "file",
        sources: [
          {
            id: "s-v480",
            url: VIDEO_480_URL,
            access: "direct",
            size_bytes: 1_200_000,
            expires_at: videoExpires,
          },
        ],
      },
    },
  ];

  if (includeAudioVariant) {
    variants.push({
      id: "v-ig-audio",
      label: "原声 M4A",
      state: "ready",
      metadata: {
        audio_codec: "mp4a.40.5",
        extension: "m4a",
        container: "m4a",
        mime_type: "audio/mp4",
        has_audio: true,
        audio_bitrate_bps: 128_000,
      },
      delivery: {
        kind: "file",
        sources: [
          {
            id: "s-aud",
            url: audioUrl,
            access: "direct",
            size_bytes: 240_000,
            expires_at: audioExpires,
          },
        ],
      },
    });
  }

  return {
    platform: "instagram",
    content_id: "CTApqC8BGWd",
    title: "Instagram Split HD Reel",
    source_url: "https://www.instagram.com/p/CTApqC8BGWd/",
    refresh_url: "/api/parse?url=https%3A%2F%2Fwww.instagram.com%2Fp%2FCTApqC8BGWd%2F",
    default_item_id: "ig-1",
    items: [
      {
        id: "ig-1",
        index: 1,
        type: "video",
        state: "ready",
        duration_ms: 15_000,
        variants,
        default: {
          variant_id: "v-ig-720",
          source_id: "s-v720",
          url: videoUrl,
          access: "direct",
          expires_at: videoExpires,
        },
      },
    ],
    attachments: includeAttachment
      ? [
          {
            id: "att-ig-audio",
            role: "background_audio",
            title: "Instagram 原声音频",
            resource: {
              id: "res-ig-audio",
              role: "audio",
              metadata: {
                audio_codec: "mp4a.40.5",
                extension: "m4a",
                container: "m4a",
                mime_type: "audio/mp4",
                has_audio: true,
                audio_bitrate_bps: 96_000,
              },
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "s-att-aud",
                    url: AUDIO_ATT_URL,
                    access: "direct",
                    size_bytes: 180_000,
                    expires_at: audioExpires,
                  },
                ],
              },
            },
          },
        ]
      : [],
  };
}

test("Core resolveWhitelistedExtensionSplitMuxSpec pairs Instagram HD split MP4+AAC and enforces strict fail-closed guards", () => {
  const media = buildInstagramSplitMedia();
  const item = media.items[0];
  const v720 = item.variants[0];
  const ctx = { apiOrigin: PROD_ORIGIN, now: Date.parse("2099-12-01T14:00:00Z") };

  // 1) Pairs 720p video with highest-bitrate AAC audio variant and computes earliest expiry across both streams
  const spec = resolveWhitelistedExtensionSplitMuxSpec(
    v720,
    item.variants,
    media.attachments,
    ctx,
    undefined,
    item.id,
  );
  assert.ok(spec);
  assert.equal(spec.kind, "split_mux");
  assert.equal(spec.outputContainer, "mp4");
  assert.deepEqual(spec.videoRoutes, [VIDEO_720_URL]);
  assert.deepEqual(spec.audioRoutes, [AUDIO_M4A_URL]);
  assert.equal(spec.videoSize, 2_500_000);
  assert.equal(spec.audioSize, 240_000);
  assert.equal(spec.audioVariantId, "v-ig-audio");

  const earliestExp = computeSplitMuxEarliestExpiresAtMs(
    v720,
    spec,
    item.variants,
    media.attachments,
    ctx.now,
  );
  assert.equal(
    earliestExp,
    Date.parse("2099-12-01T14:30:00Z"),
    "earliest expiry must pick the earlier audio expires_at",
  );

  const offscreenSpec = toOffscreenDashMuxSpec(spec);
  assert.deepEqual(offscreenSpec, {
    videoRoutes: [VIDEO_720_URL],
    audioRoutes: [AUDIO_M4A_URL],
    videoSize: 2_500_000,
    audioSize: 240_000,
    outputContainer: "mp4",
  });

  // 2) Falls back to background_audio attachment when no standalone audio variant is present
  const attOnlyMedia = buildInstagramSplitMedia({ includeAudioVariant: false });
  const attSpec = resolveWhitelistedExtensionSplitMuxSpec(
    attOnlyMedia.items[0].variants[0],
    attOnlyMedia.items[0].variants,
    attOnlyMedia.attachments,
    ctx,
    undefined,
    "ig-1",
  );
  assert.ok(attSpec);
  assert.deepEqual(attSpec.audioRoutes, [AUDIO_ATT_URL]);
  assert.equal(attSpec.audioAttachmentId, "att-ig-audio");

  // 3) Rejects YouTube *.googlevideo.com streams (kept strictly on dedicated youtube_mux pipeline)
  const ytSplitMedia = buildInstagramSplitMedia({
    videoUrl: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
    audioUrl: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=140",
    includeAttachment: false,
  });
  assert.equal(
    resolveWhitelistedExtensionSplitMuxSpec(
      ytSplitMedia.items[0].variants[0],
      ytSplitMedia.items[0].variants,
      [],
      ctx,
    ),
    null,
  );

  // 4) Rejects unwhitelisted third-party origins for either video or audio
  const unwhitelistedVideo = buildInstagramSplitMedia({
    videoUrl: "https://evil-cdn.example.test/video.mp4",
  });
  assert.equal(
    resolveWhitelistedExtensionSplitMuxSpec(
      unwhitelistedVideo.items[0].variants[0],
      unwhitelistedVideo.items[0].variants,
      unwhitelistedVideo.attachments,
      ctx,
    ),
    null,
  );
  const unwhitelistedAudio = buildInstagramSplitMedia({
    audioUrl: "https://evil-cdn.example.test/audio.m4a",
    includeAttachment: false,
  });
  assert.equal(
    resolveWhitelistedExtensionSplitMuxSpec(
      unwhitelistedAudio.items[0].variants[0],
      unwhitelistedAudio.items[0].variants,
      [],
      ctx,
    ),
    null,
  );

  // 5) Rejects WebM/VP9 video or WebM/Opus/MP3-only audio (never forces incompatible codecs into MP4 dash_mux)
  const vp9Variant = {
    ...v720,
    metadata: { ...v720.metadata, video_codec: "vp09.00.31.08", extension: "webm", container: "webm", mime_type: "video/webm" },
  };
  assert.equal(
    resolveWhitelistedExtensionSplitMuxSpec(vp9Variant, item.variants, media.attachments, ctx),
    null,
  );
  const opusOnlyAudio = {
    ...item.variants[2],
    metadata: {
      audio_codec: "opus",
      extension: "webm",
      container: "webm",
      mime_type: "audio/webm",
      has_audio: true,
    },
  };
  assert.equal(
    resolveWhitelistedExtensionSplitMuxSpec(v720, [v720, opusOnlyAudio], [], ctx),
    null,
  );
  const mp3OnlyAudio = {
    ...item.variants[2],
    metadata: {
      audio_codec: "mp3",
      extension: "mp3",
      container: "mp3",
      mime_type: "audio/mpeg",
      has_audio: true,
    },
  };
  assert.equal(
    resolveWhitelistedExtensionSplitMuxSpec(v720, [v720, mp3OnlyAudio], [], ctx),
    null,
  );

  // 6) Respects multi-P scoped attachment IDs across both exact and hyphen-suffixed BVID forms (G3-V4-02)
  const crossPartAtt = {
    ...media.attachments[0],
    id: "bilibili-audio-p2",
  };
  assert.equal(
    resolveWhitelistedExtensionSplitMuxSpec(v720, [v720], [crossPartAtt], ctx, undefined, "p1"),
    null,
  );
  // Positive: full BVID item.id paired with both `bilibili-audio-p300` and exact `bilibili-audio-BV14J4114768-p300`
  const biliSuffixMatch = resolveWhitelistedExtensionSplitMuxSpec(
    v720,
    [v720],
    [{ ...media.attachments[0], id: "bilibili-audio-p300" }],
    ctx,
    undefined,
    "BV14J4114768-p300",
  );
  assert.ok(biliSuffixMatch, "BV14J4114768-p300 must pair with bilibili-audio-p300");
  assert.equal(biliSuffixMatch.audioAttachmentId, "bilibili-audio-p300");

  const biliExactMatch = resolveWhitelistedExtensionSplitMuxSpec(
    v720,
    [v720],
    [{ ...media.attachments[0], id: "bilibili-audio-BV14J4114768-p300" }],
    ctx,
    undefined,
    "BV14J4114768-p300",
  );
  assert.ok(biliExactMatch, "BV14J4114768-p300 must pair with exact bilibili-audio-BV14J4114768-p300");
  assert.equal(biliExactMatch.audioAttachmentId, "bilibili-audio-BV14J4114768-p300");

  const muxSuffixMatch = resolveWhitelistedExtensionSplitMuxSpec(
    v720,
    [v720],
    [{ ...media.attachments[0], id: "mux-audio-p300" }],
    ctx,
    undefined,
    "BV14J4114768-p300",
  );
  assert.ok(muxSuffixMatch, "BV14J4114768-p300 must pair with mux-audio-p300");

  // Negative: wrong episode, non-hyphen partial suffix, empty suffix, and p10 vs p1 MUST all be rejected
  for (const [targetItemId, badAttId] of [
    ["BV14J4114768-p300", "bilibili-audio-p999"],
    ["BV14J4114768-p300", "mux-audio-p999"],
    ["BV14J4114768-p300", "bilibili-audio-00"],
    ["BV14J4114768-p10", "bilibili-audio-p1"],
    ["BV14J4114768-p300", "bilibili-audio-"],
  ]) {
    assert.equal(
      resolveWhitelistedExtensionSplitMuxSpec(
        v720,
        [v720],
        [{ ...media.attachments[0], id: badAttId }],
        ctx,
        undefined,
        targetItemId,
      ),
      null,
      `itemId=${targetItemId} must reject scoped attachment ${badAttId}`,
    );
  }
});

test("MV3 Extension SidePanel, planner, real Mediabunny OPFS mux, and specRefresher close Instagram HD audio end-to-end", async () => {
  const {
    dashMuxEngineMod,
    extensionDownloadMod,
    uiTargetHelpersMod,
    targetSpecBuilderMod,
    specRefresherMod,
  } = await loadExtensionFlowModules();

  const media = buildInstagramSplitMedia();
  const item = media.items[0];
  const now = Date.parse("2099-12-01T14:00:00Z");

  // 1) SidePanel quality options upgrade split silent HD to audible OPFS dashMux
  const options = uiTargetHelpersMod.buildSidePanelQualityOptions(
    media,
    item,
    PROD_ORIGIN,
    { now },
  );
  const opt720 = options.find((o) => o.variant.id === "v-ig-720");
  assert.ok(opt720);
  assert.equal(opt720.isDashMux, true);
  assert.equal(opt720.effectiveHasAudio, true);
  assert.equal(opt720.deliveryMode, "opfs");
  assert.equal(opt720.downloadable, true);
  assert.equal(opt720.audioBadge?.text, "自动无损合流原声");
  assert.doesNotMatch(opt720.titleLabel, /仅视频无声/);
  assert.deepEqual(opt720.dashMux?.videoRoutes, [VIDEO_720_URL]);
  assert.deepEqual(opt720.dashMux?.audioRoutes, [AUDIO_M4A_URL]);

  const preferred = uiTargetHelpersMod.selectPreferredQualityOption(
    options,
    item,
    "best",
    media,
    PROD_ORIGIN,
  );
  assert.equal(preferred?.variant.id, "v-ig-720");

  const refreshCtx = targetSpecBuilderMod.buildRefreshContextForOption({
    media,
    item,
    option: opt720,
    now,
  });
  assert.equal(refreshCtx?.expiresAtMs, Date.parse("2099-12-01T14:30:00Z"));

  const builtSpec = targetSpecBuilderMod.buildSpecFromOption({
    media,
    option: opt720,
    filename: "DokiTool/ig-reel.mp4",
    apiOrigin: PROD_ORIGIN,
    refreshContext: refreshCtx,
  });
  assert.equal(builtSpec.kind, "dash_mux");
  assert.equal(builtSpec.mimeType, "video/mp4");
  assert.equal(builtSpec.sizeBytes, 2_740_000);
  assert.deepEqual(builtSpec.dashMux?.videoRoutes, [VIDEO_720_URL]);
  assert.deepEqual(builtSpec.dashMux?.audioRoutes, [AUDIO_M4A_URL]);

  // 2) selectVariantByPreference + buildEnqueueItemsForMedia (both default and explicit choice)
  const bestPlan = extensionDownloadMod.selectVariantByPreference(
    item,
    media.attachments,
    "best",
    PROD_ORIGIN,
    now,
  );
  assert.equal(bestPlan?.variant.id, "v-ig-720");
  assert.ok(bestPlan?.dashMux);
  assert.deepEqual(bestPlan.dashMux.audioRoutes, [AUDIO_M4A_URL]);

  const enqueuedExplicit = extensionDownloadMod.buildEnqueueItemsForMedia(media, {
    apiOrigin: PROD_ORIGIN,
    itemIds: ["ig-1"],
    variantSelections: { "ig-1": { variant_id: "v-ig-480" } },
    now,
  });
  assert.equal(enqueuedExplicit.length, 1);
  assert.equal(enqueuedExplicit[0].spec.kind, "dash_mux");
  assert.deepEqual(enqueuedExplicit[0].spec.dashMux?.videoRoutes, [VIDEO_480_URL]);
  assert.deepEqual(enqueuedExplicit[0].spec.dashMux?.audioRoutes, [AUDIO_M4A_URL]);
  assert.equal(
    enqueuedExplicit[0].spec.refreshContext?.expiresAtMs,
    Date.parse("2099-12-01T14:30:00Z"),
  );

  // 3) Real Mediabunny lossless OPFS mux produces a valid audible MP4 (video + audio tracks)
  const { videoBytes, audioBytes } = await createSyntheticMp4MuxStreams();
  const openOpfsSink = makeTestOpfsSink(createMockOpfs());
  const muxedSink = await dashMuxEngineMod.runDashMuxToOpfs({
    taskId: "ig-split-mux-1",
    spec: builtSpec.dashMux,
    fetchTrackToOpfs: async ({ role }) => {
      const bytes = role === "video" ? videoBytes : audioBytes;
      const trackSink = await openOpfsSink("ig-split-mux-1", "video/mp4", role);
      await trackSink.write(bytes);
      const blob = await trackSink.closeAndGetBlob();
      return { blob, sink: trackSink, byteLength: bytes.byteLength };
    },
    openOpfsSink,
    signal: new AbortController().signal,
  });
  const muxedBlob = await muxedSink.closeAndGetBlob();
  const muxedInput = new mediabunny.Input({
    source: new mediabunny.BufferSource(await muxedBlob.arrayBuffer()),
    formats: mediabunny.ALL_FORMATS,
  });
  try {
    const vTrack = await muxedInput.getPrimaryVideoTrack();
    const aTrack = await muxedInput.getPrimaryAudioTrack();
    assert.ok(vTrack, "muxed Instagram MP4 must contain a primary video track");
    assert.ok(aTrack, "muxed Instagram MP4 must contain a primary audio track");
  } finally {
    muxedInput.dispose();
  }

  // 4) specRefresher preserves kind="dash_mux" on URL refresh and fails closed if audio disappears
  const rotatedVideoUrl =
    "https://scontent-nrt1-2.cdninstagram.com/v/t50.2886-16/ig-video-720p-fresh.mp4?efg=rotated";
  const rotatedAudioUrl =
    "https://scontent-nrt1-2.cdninstagram.com/v/t50.2886-16/ig-audio-fresh.m4a?efg=rotated";
  const freshMedia = buildInstagramSplitMedia({
    videoUrl: rotatedVideoUrl,
    audioUrl: rotatedAudioUrl,
    videoExpiresAt: "2099-12-01T18:00:00Z",
    audioExpiresAt: "2099-12-01T17:15:00Z",
  });
  const refresherOk = specRefresherMod.createSpecRefresher({
    nowFn: () => now,
    parseSupportedUrlInternal: async () => freshMedia,
    resolveLazyItemInternal: async () => freshMedia,
  });
  const refreshedSpec = await refresherOk.refreshSpecFromContext(
    builtSpec,
    { apiBaseUrl: PROD_ORIGIN, qualityPreference: "best" },
    new AbortController().signal,
  );
  assert.equal(refreshedSpec.kind, "dash_mux");
  assert.deepEqual(refreshedSpec.dashMux?.videoRoutes, [rotatedVideoUrl]);
  assert.deepEqual(refreshedSpec.dashMux?.audioRoutes, [rotatedAudioUrl]);
  assert.equal(
    refreshedSpec.refreshContext?.expiresAtMs,
    Date.parse("2099-12-01T17:15:00Z"),
  );

  // Fail-closed: if refreshed payload has no audio track, NEVER silently downgrade to direct_file
  const silentOnlyFreshMedia = buildInstagramSplitMedia({
    videoUrl: rotatedVideoUrl,
    includeAudioVariant: false,
    includeAttachment: false,
  });
  const refresherSilent = specRefresherMod.createSpecRefresher({
    nowFn: () => now,
    parseSupportedUrlInternal: async () => silentOnlyFreshMedia,
    resolveLazyItemInternal: async () => silentOnlyFreshMedia,
  });
  await assert.rejects(
    () =>
      refresherSilent.refreshSpecFromContext(
        builtSpec,
        { apiBaseUrl: PROD_ORIGIN, qualityPreference: "best" },
        new AbortController().signal,
      ),
    /未找到可用音频轨/,
  );
});

test("Web ResultSection + resultPresentation render split-mux accurately both with and without Chrome extension", async () => {
  const { useVideoSelection } = await loadSfcModule(
    new URL("../src/composables/useVideoSelection.ts", import.meta.url),
    { modules: { "../services/apiConfig": { apiConfig: { baseUrl: PROD_ORIGIN } } } },
  );
  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: PROD_ORIGIN } },
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
        "./VideoPlaylist.vue": { default: { render: () => h("div") } },
      },
    },
  );

  const media = buildInstagramSplitMedia();

  // Direct buildAllQualityOptions contract check
  const optsWithExt = buildAllQualityOptions(
    media.items[0],
    null,
    null,
    { apiOrigin: PROD_ORIGIN },
    { allowExtensionDashMux: true, attachments: media.attachments },
  );
  const ig720Ext = optsWithExt.find((o) => o.variant.id === "v-ig-720");
  assert.equal(ig720Ext?.extensionMux, true);
  assert.equal(ig720Ext?.dashMux?.kind, "split_mux");
  assert.equal(ig720Ext?.downloadable, true);

  const optsNoExt = buildAllQualityOptions(
    media.items[0],
    null,
    null,
    { apiOrigin: PROD_ORIGIN },
    { allowExtensionDashMux: false, attachments: media.attachments },
  );
  const ig720NoExt = optsNoExt.find((o) => o.variant.id === "v-ig-720");
  assert.equal(ig720NoExt?.extensionMux, false);
  assert.equal(ig720NoExt?.downloadable, true);

  const renderWithExtensionState = async (extensionState) => {
    const videoStore = reactive({ resultData: media });
    const selection = useVideoSelection({ videoStore });
    selection.reset();
    const app = createSSRApp({
      render: () =>
        h(ResultSection, {
          resultData: media,
          resultVersion: 1,
          locale: "zh-CN",
          selection,
          isDownloading: false,
          resolvingIds: new Set(),
          formatNumber: (n) => String(n),
          formatDuration: (ms) => `${Math.round(ms / 1000)}s`,
          extensionState,
        }),
    });
    return renderToString(app);
  };

  // 1) Extension connected -> lossless mux CTA + preview-silent/download-audio badge + no install hint
  const connectedHtml = await renderWithExtensionState({
    connected: true,
    version: "4.5.2",
    capabilities: ["dash_mux", "direct_download"],
  });
  assert.match(connectedHtml, /data-extension-dash-mux-save="true"/);
  assert.match(connectedHtml, /预览无声 · 下载含音频/);
  assert.match(connectedHtml, /下载视频/);
  assert.doesNotMatch(connectedHtml, /下载无声视频/);
  assert.doesNotMatch(connectedHtml, /data-testid="extension-install-hint"/);

  // 2) Extension disconnected -> honest silent video CTA + unobtrusive lossless-mux install hint
  const disconnectedHtml = await renderWithExtensionState({
    connected: false,
    version: "",
    capabilities: [],
  });
  assert.doesNotMatch(disconnectedHtml, /data-extension-dash-mux-save="true"/);
  assert.match(disconnectedHtml, /下载无声视频/);
  assert.match(disconnectedHtml, /data-testid="extension-install-hint"/);
  assert.match(disconnectedHtml, /需要 720p 无损合流/);

  // 3) ResultVariantPicker directly renders 扩展无损合流 when connected and 仅视频无声 when disconnected
  const ResultVariantPicker = await loadSfc(
    new URL("../src/components/result/ResultVariantPicker.vue", import.meta.url),
    {
      modules: {
        "../AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );
  const pickerConnectedHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultVariantPicker, {
          locale: "zh-CN",
          currentItemId: "ig-1",
          qualityOptions: optsWithExt,
          downloadableCount: optsWithExt.length,
          isExtensionConnected: true,
          displayVariantLabel: (v) => v.label,
          formatOptionSize: () => "2.7 MB",
        }),
    }),
  );
  assert.match(pickerConnectedHtml, /data-extension-mux-tag/);
  assert.match(pickerConnectedHtml, /扩展无损合流/);
  assert.doesNotMatch(pickerConnectedHtml, /data-silent-video-tag/);

  const pickerDisconnectedHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultVariantPicker, {
          locale: "zh-CN",
          currentItemId: "ig-1",
          qualityOptions: optsNoExt,
          downloadableCount: optsNoExt.length,
          isExtensionConnected: false,
          displayVariantLabel: (v) => v.label,
          formatOptionSize: () => "2.5 MB",
        }),
    }),
  );
  assert.match(pickerDisconnectedHtml, /data-silent-video-tag/);
  assert.match(pickerDisconnectedHtml, /仅视频无声/);
  assert.doesNotMatch(pickerDisconnectedHtml, /data-extension-mux-tag/);
});

test("Web useMediaDownload dispatches Instagram split video to extension dash_mux when connected and handles pure-Web Pinterest CORS images accurately", async () => {
  const { useVideoSelection } = await loadSfcModule(
    new URL("../src/composables/useVideoSelection.ts", import.meta.url),
    { modules: { "../services/apiConfig": { apiConfig: { baseUrl: PROD_ORIGIN } } } },
  );
  const { useMediaDownload } = await loadSfcModule(
    new URL("../src/composables/useMediaDownload.ts", import.meta.url),
    { modules: { "../services/apiConfig": { apiConfig: { baseUrl: PROD_ORIGIN } } } },
  );

  const makeMockStore = (resultData) => {
    let nextId = 1;
    const downloads = [];
    return {
      resultData,
      resultVersion: 1,
      downloads,
      addDownload(entry) {
        const id = nextId++;
        downloads.push({ id, ...entry });
        return id;
      },
      updateDownload(id, patch) {
        const idx = downloads.findIndex((d) => d.id === id);
        if (idx >= 0) Object.assign(downloads[idx], patch);
      },
      removeDownload(id) {
        const idx = downloads.findIndex((d) => d.id === id);
        if (idx >= 0) downloads.splice(idx, 1);
      },
    };
  };

  // --- Part A: Instagram split video with connected Chrome extension dispatches kind="dash_mux" ---
  {
    const media = buildInstagramSplitMedia();
    const store = makeMockStore(media);
    const selection = useVideoSelection({ videoStore: store });
    selection.reset();
    const toasts = [];
    const sentMessages = [];

    const prevChrome = globalThis.chrome;
    globalThis.chrome = {
      runtime: {
        lastError: null,
        sendMessage(_extId, message, cb) {
          sentMessages.push(message);
          if (message.type === "WEB_EXT_PING") {
            cb({
              ok: true,
              data: {
                version: "4.5.2",
                extensionId: "ihamkldlkdibleacagiejklpfofapkpo",
                capabilities: ["dash_mux", "direct_download"],
              },
            });
            return;
          }
          if (message.type === "WEB_EXT_ENQUEUE_MEDIA") {
            cb({ ok: true, data: { taskId: "ext-task-ig-1" } });
            return;
          }
          if (message.type === "WEB_EXT_GET_TASK_STATUS") {
            cb({
              ok: true,
              data: {
                taskId: "ext-task-ig-1",
                status: "completed",
                phase: "completed",
                filename: "DokiTool/Instagram_Split_HD_Reel.mp4",
                progress: 100,
                loadedBytes: 2_740_000,
                totalBytes: 2_740_000,
              },
            });
            return;
          }
          cb({ ok: false, error: "unexpected" });
        },
      },
    };

    try {
      const dl = useMediaDownload({
        videoStore: store,
        showToast: (msg, type) => toasts.push({ msg, type }),
        selection,
        resolveItem: async (it) => it,
      });
      const ok = await dl.downloadMainVideo();
      assert.notEqual(ok, false);
      const enqueueMsg = sentMessages.find((m) => m.type === "WEB_EXT_ENQUEUE_MEDIA");
      assert.ok(enqueueMsg, "must dispatch WEB_EXT_ENQUEUE_MEDIA for Instagram split video");
      assert.equal(enqueueMsg.payload.kind, "dash_mux");
      assert.equal(enqueueMsg.payload.mimeType, "video/mp4");
      assert.deepEqual(enqueueMsg.payload.dashMux.videoRoutes, [VIDEO_720_URL]);
      assert.deepEqual(enqueueMsg.payload.dashMux.audioRoutes, [AUDIO_M4A_URL]);
      assert.equal(enqueueMsg.payload.dashMux.outputContainer, "mp4");
      // Wait briefly for the first status poll (40ms) to settle cleanly
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(store.downloads[0]?.status, "completed");
    } finally {
      globalThis.chrome = prevChrome;
    }
  }

  // --- Part B: Pure-Web Pinterest single-image CORS-blocked download opens raw image tab & shows 图片另存为 ---
  {
    const pinUrl = "https://i.pinimg.com/originals/aa/bb/cc/pinterest-sample.jpg";
    const pinMedia = {
      platform: "pinterest",
      content_id: "858146903966145191",
      title: "Pinterest Sample Pin",
      source_url: "https://www.pinterest.com/pin/858146903966145191/",
      default_item_id: "pin-img-1",
      items: [
        {
          id: "pin-img-1",
          index: 1,
          type: "image",
          state: "ready",
          variants: [
            {
              id: "orig",
              state: "ready",
              metadata: { extension: "jpg", mime_type: "image/jpeg", width: 1200, height: 1800 },
              delivery: {
                kind: "file",
                sources: [{ id: "s1", url: pinUrl, access: "direct" }],
              },
            },
          ],
          default: { variant_id: "orig", source_id: "s1", url: pinUrl },
        },
      ],
    };

    const clickedAnchors = [];
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    const prevNavigator = globalThis.navigator;
    const prevChrome = globalThis.chrome;
    const prevFetch = globalThis.fetch;

    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error("must not call cross-origin Web fetch on Pinterest CORS image");
    };
    globalThis.chrome = undefined;
    globalThis.window = { open: () => ({}) };
    Object.defineProperty(globalThis, "navigator", {
      value: { userActivation: { isActive: true } },
      configurable: true,
    });
    globalThis.document = {
      body: {
        appendChild() {},
      },
      createElement(tag) {
        const el = {
          tag,
          href: "",
          download: "",
          referrerPolicy: "",
          target: "",
          rel: "",
          addEventListener() {},
          removeEventListener() {},
          remove() {},
          click() {
            clickedAnchors.push({
              href: el.href,
              download: el.download,
              target: el.target,
              rel: el.rel,
              referrerPolicy: el.referrerPolicy,
            });
          },
        };
        return el;
      },
    };

    try {
      const store = makeMockStore(pinMedia);
      const selection = useVideoSelection({ videoStore: store });
      selection.reset();
      const toasts = [];
      const dl = useMediaDownload({
        videoStore: store,
        showToast: (msg, type) => toasts.push({ msg, type }),
        selection,
        resolveItem: async (it) => it,
      });

      await dl.downloadAllImages();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(fetchCalls, 0, "must perform zero cross-origin fetches on Pinterest image");
      assert.equal(clickedAnchors.length, 1, "must open raw Pinterest image in 1 click");
      assert.equal(clickedAnchors[0].href, pinUrl);
      assert.equal(clickedAnchors[0].target, "_blank");
      assert.equal(clickedAnchors[0].referrerPolicy, "no-referrer");

      const task = store.downloads[0];
      assert.equal(task.status, "manual");
      assert.equal(task.statusText, "打开源链接");
      assert.equal(task.nativeAvailable, true);
      assert.match(task.fallbackReason || "", /CORS/);
      assert.match(task.fallbackReason || "", /图片另存为/);
      assert.doesNotMatch(task.fallbackReason || "", /视频另存为/);
      assert.ok(
        toasts.some((t) => t.msg.includes("图片另存为") && !t.msg.includes("视频另存为")),
        "toast must show image save guidance, never video save guidance",
      );

      // Clicking "打开源链接" handoff on the image card keeps manual state and shows image guidance
      toasts.length = 0;
      dl.handleBrowserDownload(task.id);
      assert.equal(clickedAnchors.length, 2);
      assert.equal(store.downloads[0].status, "manual");
      assert.equal(store.downloads[0].statusText, "打开源链接");
      assert.ok(
        toasts.some((t) => t.msg.includes("图片另存为") && !t.msg.includes("视频另存为")),
      );

      // Popup-blocked environment still shows image guidance cleanly
      Object.defineProperty(globalThis, "navigator", {
        value: { userActivation: { isActive: false } },
        configurable: true,
      });
      const blockedStore = makeMockStore(pinMedia);
      const blockedToasts = [];
      const blockedDl = useMediaDownload({
        videoStore: blockedStore,
        showToast: (msg, type) => blockedToasts.push({ msg, type }),
        selection: useVideoSelection({ videoStore: blockedStore }),
        resolveItem: async (it) => it,
      });
      await blockedDl.downloadAllImages();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(blockedStore.downloads[0].status, "manual");
      assert.equal(blockedStore.downloads[0].statusText, "打开源链接");
      assert.match(blockedStore.downloads[0].fallbackReason || "", /点击下载卡片中的「打开源链接」/);
      assert.match(blockedStore.downloads[0].fallbackReason || "", /图片另存为/);
      assert.doesNotMatch(blockedStore.downloads[0].fallbackReason || "", /视频另存为/);
    } finally {
      globalThis.document = prevDocument;
      globalThis.window = prevWindow;
      Object.defineProperty(globalThis, "navigator", {
        value: prevNavigator,
        configurable: true,
      });
      globalThis.chrome = prevChrome;
      globalThis.fetch = prevFetch;
    }
  }
});

test("DownloadCard renders 图片另存为 for manual image tasks and preserves 视频另存为 for manual video tasks", async () => {
  const DownloadCard = await loadSfc(
    new URL("../src/components/DownloadCard.vue", import.meta.url),
    {
      modules: {
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );

  const renderManual = async (filename, url) => {
    const app = createSSRApp({
      render: () =>
        h(DownloadCard, {
          downloads: [
            {
              id: 1,
              filename,
              url,
              status: "manual",
              statusText: "打开源链接",
              nativeAvailable: true,
              loaded: 0,
              total: 0,
              percent: 0,
            },
          ],
        }),
    });
    return renderToString(app);
  };

  const imgHtml = await renderManual(
    "pinterest-sample.jpg",
    "https://i.pinimg.com/originals/aa/bb/cc/pinterest-sample.jpg",
  );
  assert.match(imgHtml, /图片另存为/);
  assert.doesNotMatch(imgHtml, /视频另存为/);

  const vidHtml = await renderManual(
    "toutiao-sample.mp4",
    "https://v3-web.toutiaovod.com/sample/video/mp4/?mime_type=video_mp4",
  );
  assert.match(vidHtml, /视频另存为/);
  assert.doesNotMatch(vidHtml, /图片另存为/);
});
