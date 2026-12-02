import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  loadExtensionFlowModules,
  loadSidePanelSfc,
  mountSfcTree,
  buildSampleBilibiliDashMedia,
} from "./helpers/extensionDownloadFlowHarness.mjs";

let storage;
let uiTargetHelpersMod;
let sidePanelResultModelMod;
let SidePanelResult;

before(async () => {
  ({ storage, uiTargetHelpersMod } = await loadExtensionFlowModules());
  sidePanelResultModelMod = await import(
    "../src/extension/sidePanelResultModel.ts"
  );
  SidePanelResult = await loadSidePanelSfc(
    "../src/extension/components/SidePanelResult.vue",
  );
});

beforeEach(() => {
  storage.resetInMemoryExtensionStorage();
});

function buildDouyinMultiBitrateMedia() {
  return {
    platform: "douyin",
    content_id: "7704056737233449610",
    title: "抖音多码率同分辨率测试",
    source_url: "https://www.douyin.com/video/7704056737233449610",
    default_item_id: "dy-1",
    items: [
      {
        id: "dy-1",
        index: 1,
        type: "video",
        state: "ready",
        duration_ms: 45_000,
        default: {
          variant_id: "dy-1080-high",
          url: "https://v26-web.douyinvod.com/dy-1080-high.mp4",
        },
        variants: [
          {
            id: "dy-1080-high",
            state: "ready",
            label: "1080p",
            metadata: {
              width: 1080,
              height: 1920,
              fps: 30,
              video_codec: "avc1.640028",
              bitrate_bps: 5_400_000,
              has_audio: true,
              extension: "mp4",
              mime_type: "video/mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  url: "https://v26-web.douyinvod.com/dy-1080-high.mp4",
                  size_bytes: 30_400_000,
                },
              ],
            },
          },
          {
            id: "dy-1080-mid",
            state: "ready",
            label: "1080p",
            metadata: {
              width: 1080,
              height: 1920,
              fps: 30,
              video_codec: "hvc1.1.6.L120",
              bitrate_bps: 2_700_000,
              has_audio: true,
              extension: "mp4",
              mime_type: "video/mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  url: "https://v26-web.douyinvod.com/dy-1080-mid.mp4",
                  size_bytes: 15_200_000,
                },
              ],
            },
          },
          {
            id: "dy-1080-low",
            state: "ready",
            label: "1080p",
            metadata: {
              width: 1080,
              height: 1920,
              fps: 30,
              video_codec: "avc1.640028",
              bitrate_bps: 1_600_000,
              has_audio: true,
              extension: "mp4",
              mime_type: "video/mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  url: "https://v26-web.douyinvod.com/dy-1080-low.mp4",
                  size_bytes: 9_000_000,
                },
              ],
            },
          },
          {
            id: "dy-720",
            state: "ready",
            label: "720p",
            metadata: {
              width: 720,
              height: 1280,
              fps: 30,
              video_codec: "avc1.64001f",
              bitrate_bps: 1_200_000,
              has_audio: true,
              extension: "mp4",
              mime_type: "video/mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  url: "https://v26-web.douyinvod.com/dy-720.mp4",
                  size_bytes: 6_800_000,
                },
              ],
            },
          },
        ],
      },
    ],
    attachments: [
      {
        id: "dy-bgm",
        role: "background_audio",
        title: "背景原声",
        resource: {
          id: "dy-bgm-res",
          role: "audio",
          metadata: {
            audio_codec: "mp4a.40.2",
            audio_bitrate_bps: 128_000,
            extension: "m4a",
            mime_type: "audio/mp4",
            has_audio: true,
          },
          delivery: {
            kind: "file",
            sources: [
              {
                url: "https://sf3-cdn-tos.douyinstatic.com/bgm.m4a",
                size_bytes: 720_000,
              },
            ],
          },
        },
      },
    ],
  };
}

function buildYouTube4kWith360pPreviewMedia() {
  return {
    platform: "youtube",
    content_id: "dQw4w9WgXcQ",
    title: "YouTube 4K60 + 360p Preview Test",
    source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    default_item_id: "yt-1",
    items: [
      {
        id: "yt-1",
        index: 1,
        type: "video",
        state: "ready",
        duration_ms: 212_000,
        default: {
          variant_id: "yt-360p-prog",
          url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=18",
        },
        variants: [
          {
            id: "yt-4k60-av1",
            state: "ready",
            label: "4K60",
            metadata: {
              width: 3840,
              height: 2160,
              fps: 60,
              video_codec: "av01.0.13M.08",
              video_bitrate_bps: 18_500_000,
              has_audio: false,
              extension: "mp4",
              mime_type: "video/mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=401",
                  size_bytes: 490_000_000,
                },
              ],
            },
          },
          {
            id: "yt-360p-prog",
            state: "ready",
            label: "360p",
            metadata: {
              width: 640,
              height: 360,
              fps: 30,
              video_codec: "avc1.42001E",
              bitrate_bps: 650_000,
              has_audio: true,
              extension: "mp4",
              mime_type: "video/mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=18",
                  size_bytes: 17_200_000,
                },
              ],
            },
          },
          {
            id: "yt-audio-m4a",
            state: "ready",
            label: "原声 (M4A)",
            metadata: {
              audio_codec: "mp4a.40.2",
              audio_bitrate_bps: 128_000,
              has_audio: true,
              extension: "m4a",
              mime_type: "audio/mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=140",
                  size_bytes: 3_400_000,
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

test("U-02: SidePanel folds Bilibili 1080p H.264/HEVC/AV1 DASH and Douyin multi-bitrate variants, exposes Mbps/Kbps chips, keeps standalone audio visible, and promotes active selection on collapse", async () => {
  const apiOrigin = "https://snap.dokitool.com";
  const settings = {
    ...storage.DEFAULT_EXTENSION_SETTINGS,
    apiBaseUrl: apiOrigin,
    qualityPreference: "best",
  };

  // (a) Bilibili DASH: compact view folds H.264/HEVC/AV1 into H.264 (+2 变体),
  //     expanding exposes all 5, selecting AV1 and collapsing promotes AV1 (never disappears!)
  const biliMedia = buildSampleBilibiliDashMedia();
  const biliOpts = uiTargetHelpersMod.buildSidePanelQualityOptions(
    biliMedia,
    biliMedia.items[0],
    apiOrigin,
  );
  const avcOpt = biliOpts.find((o) => o.variant.id === "dash-80-avc");
  const av1Opt = biliOpts.find((o) => o.variant.id === "dash-80-av1");
  const audioOpt = biliOpts.find((o) => o.kind === "attachment");
  assert.ok(avcOpt.specs.includes("2.6 Mbps"), `expected 2.6 Mbps in ${avcOpt.specs}`);
  assert.ok(audioOpt.specs.includes("200 Kbps"), `expected 200 Kbps in ${audioOpt.specs}`);

  const planDefault = sidePanelResultModelMod.groupSidePanelQualityOptions(
    biliOpts,
    avcOpt.key,
  );
  assert.equal(planDefault.hasHiddenVariants, true);
  assert.equal(planDefault.totalCount, 5);
  assert.equal(planDefault.compactEntries.length, 3); // 1080p H.264 (+2), 720p durl, M4A audio
  assert.equal(planDefault.compactEntries[0].option.variant.id, "dash-80-avc");
  assert.equal(planDefault.compactEntries[0].hiddenVariantCount, 2);
  assert.deepEqual(planDefault.compactEntries[0].hiddenCodecs, ["HEVC", "AV1"]);

  // Active-selection promotion invariant: selecting AV1 promotes AV1 into compact view!
  const planAv1Active = sidePanelResultModelMod.groupSidePanelQualityOptions(
    biliOpts,
    av1Opt.key,
  );
  assert.equal(planAv1Active.compactEntries[0].option.variant.id, "dash-80-av1");
  assert.equal(planAv1Active.compactEntries[0].hiddenVariantCount, 2);
  assert.deepEqual(planAv1Active.compactEntries[0].hiddenCodecs, ["H.264", "HEVC"]);

  // Interactive SFC test on Bilibili: expand -> select AV1 -> collapse -> AV1 stays selected & visible!
  const biliView = mountSfcTree(SidePanelResult, {
    media: biliMedia,
    workFingerprint: "bilibili:u02-test",
    isSaved: false,
    settings,
    resolvingItemIds: new Set(),
  });
  try {
    await biliView.flush();
    const cardsCompact = biliView.findAll(
      (n) =>
        n.type === "button" &&
        typeof n.props.class === "string" &&
        n.props.class.includes("sp-variant-card"),
    );
    assert.equal(cardsCompact.length, 3, "compact view shows 3 cards (1080p + 720p + M4A)");
    const toggleBtn = biliView.findAll(
      (n) => n.props["data-testid"] === "sp-quality-display-toggle",
    )[0];
    assert.ok(toggleBtn);
    assert.ok(biliView.textOf(toggleBtn).includes("全部版本 (5)"));

    // Expand to all 5
    await biliView.fire(toggleBtn, "onClick");
    const cardsAll = biliView.findAll(
      (n) =>
        n.type === "button" &&
        typeof n.props.class === "string" &&
        n.props.class.includes("sp-variant-card"),
    );
    assert.equal(cardsAll.length, 5);
    const av1Card = cardsAll.find((n) => biliView.textOf(n).includes("AV1"));
    assert.ok(av1Card);
    await biliView.fire(av1Card, "onClick");

    // Collapse back to compact view: AV1 MUST remain visible and active!
    const collapseBtn = biliView.findAll(
      (n) => n.props["data-testid"] === "sp-quality-display-toggle",
    )[0];
    assert.ok(biliView.textOf(collapseBtn).includes("精简展示"));
    await biliView.fire(collapseBtn, "onClick");

    const cardsAfterCollapse = biliView.findAll(
      (n) =>
        n.type === "button" &&
        typeof n.props.class === "string" &&
        n.props.class.includes("sp-variant-card"),
    );
    assert.equal(cardsAfterCollapse.length, 3);
    assert.ok(
      biliView.textOf(cardsAfterCollapse[0]).includes("AV1"),
      "collapsing after picking AV1 must keep AV1 visible instead of hiding or reverting it",
    );
    assert.ok(
      cardsAfterCollapse[0].props.class.includes("sp-variant-card--active"),
      "promoted AV1 card must remain active",
    );
  } finally {
    biliView.unmount();
  }

  // (b) Douyin multi-bitrate same-resolution 1080p: collapses 3 bitrates -> 1 (+2 变体),
  //     and expanding exposes 5.4 Mbps / 2.7 Mbps / 1.6 Mbps + 128 Kbps BGM
  const dyMedia = buildDouyinMultiBitrateMedia();
  const dyView = mountSfcTree(SidePanelResult, {
    media: dyMedia,
    workFingerprint: "douyin:u02-test",
    isSaved: false,
    settings,
    resolvingItemIds: new Set(),
  });
  try {
    await dyView.flush();
    const compactCards = dyView.findAll(
      (n) =>
        n.type === "button" &&
        typeof n.props.class === "string" &&
        n.props.class.includes("sp-variant-card"),
    );
    assert.equal(compactCards.length, 3, "Douyin compact shows 1080p top + 720p + BGM");
    const compactText = dyView.textOf();
    assert.ok(compactText.includes("5.4 Mbps"));
    assert.ok(compactText.includes("128 Kbps"));
    assert.ok(compactText.includes("+2 变体"));

    const toggleBtn = dyView.findAll(
      (n) => n.props["data-testid"] === "sp-quality-display-toggle",
    )[0];
    await dyView.fire(toggleBtn, "onClick");
    const allText = dyView.textOf();
    assert.ok(allText.includes("5.4 Mbps"));
    assert.ok(allText.includes("2.7 Mbps"));
    assert.ok(allText.includes("1.6 Mbps"));
  } finally {
    dyView.unmount();
  }
});

test("P3-7: Stage preview-vs-download badge derives preview & download tiers dynamically (never hardcodes 720p) and clears when switching to direct stream", async () => {
  const apiOrigin = "https://snap.dokitool.com";
  const settings = {
    ...storage.DEFAULT_EXTENSION_SETTINGS,
    apiBaseUrl: apiOrigin,
    qualityPreference: "best",
  };

  // YouTube 4K60 mux with 360p progressive preview -> MUST say "预览 360p · 下载 4K60 合流" (NOT 720p!)
  const ytMedia = buildYouTube4kWith360pPreviewMedia();
  const ytView = mountSfcTree(SidePanelResult, {
    media: ytMedia,
    workFingerprint: "youtube:p37-test",
    isSaved: false,
    settings,
    resolvingItemIds: new Set(),
  });
  try {
    await ytView.flush();
    const diffChips = ytView.findAll(
      (n) => n.props["data-testid"] === "sp-preview-download-diff-chip",
    );
    assert.equal(diffChips.length, 1);
    const chipText = ytView.textOf(diffChips[0]);
    assert.ok(
      chipText.includes("预览 360p") && chipText.includes("下载 4K60 合流"),
      `expected dynamic 360p -> 4K60 notice, got: ${chipText}`,
    );
    assert.equal(chipText.includes("720p"), false, "must NEVER hardcode 720p");

    // Switching selection to the 360p direct progressive stream clears the fallback preview badge!
    const progCard = ytView.findAll(
      (n) =>
        n.type === "button" &&
        typeof n.props.class === "string" &&
        n.props.class.includes("sp-variant-card") &&
        ytView.textOf(n).includes("360p"),
    )[0];
    assert.ok(progCard);
    await ytView.fire(progCard, "onClick");
    const chipsAfterSwitch = ytView.findAll(
      (n) => n.props["data-testid"] === "sp-preview-download-diff-chip",
    );
    assert.equal(
      chipsAfterSwitch.length,
      0,
      "switching to playable direct variant must remove fallback preview badge",
    );
  } finally {
    ytView.unmount();
  }
});
