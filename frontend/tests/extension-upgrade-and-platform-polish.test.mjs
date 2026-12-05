import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { shouldAutoUpgradeDefaultVariant } from "../src/core/media/variantDefaultUpgrade.ts";
import {
  buildCanonicalVariantDescriptor,
  resolveVariantResolution,
  sortVariantsCanonical,
} from "../src/core/media/variantSort.ts";
import { LATEST_EXTENSION_VERSION } from "../src/core/extensionRelease.ts";
import { probeAndOrderSources } from "../src/downloads/routeProbe.ts";
import { createApiClient } from "../src/extension/bg/apiClient.ts";
import { createYouTubeDownloadController } from "../src/composables/download/youtubeMux.ts";
import { loadSfc } from "./helpers/loadSfc.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");

const makeProgressiveVariant = (id, width, height, codec, bitrateBps, fps = 30) => ({
  variant: {
    id,
    state: "ready",
    label: `${Math.min(width, height)}p`,
    metadata: {
      width,
      height,
      fps,
      has_audio: true,
      video_codec: codec,
      video_bitrate_bps: bitrateBps,
    },
    delivery: {
      kind: "file",
      sources: [{ id: `s-${id}`, url: `https://cdn.example.test/${id}.mp4`, browser_fetch: "allowed" }],
    },
  },
  downloadable: true,
});

test("shouldAutoUpgradeDefaultVariant guards extreme aspect ratios, rotated/missing metadata, codec vs unequal bitrate, and downloadability", () => {
  const hevc4k12m = makeProgressiveVariant("v-hevc-12m", 3840, 2160, "hevc", 12_000_000);
  const h2644k12m = makeProgressiveVariant("v-h264-12m", 3840, 2160, "h264", 12_000_000);
  const h2644k18m = makeProgressiveVariant("v-h264-18m", 3840, 2160, "h264", 18_000_000);
  const h2644kLow2m = makeProgressiveVariant("v-h264-2m", 3840, 2160, "h264", 2_000_000);
  const av14k15m = makeProgressiveVariant("v-av1-15m", 3840, 2160, "av1", 15_000_000);
  const hevc4k15m = makeProgressiveVariant("v-hevc-15m", 3840, 2160, "hevc", 15_000_000);
  const untagged4k = makeProgressiveVariant("v-untagged", 3840, 2160, "", 0);

  // Equal or higher bitrate more-compatible codec upgrades safely; never auto-downgrades compatibility or high-bitrate master.
  assert.equal(shouldAutoUpgradeDefaultVariant(hevc4k12m, h2644k12m), true);
  assert.equal(shouldAutoUpgradeDefaultVariant(hevc4k12m, h2644k18m), true);
  assert.equal(shouldAutoUpgradeDefaultVariant(hevc4k12m, h2644kLow2m), false);
  assert.equal(shouldAutoUpgradeDefaultVariant(av14k15m, hevc4k12m), false);
  assert.equal(shouldAutoUpgradeDefaultVariant(av14k15m, hevc4k15m), true);
  assert.equal(shouldAutoUpgradeDefaultVariant(h2644k12m, hevc4k12m), false);
  assert.equal(shouldAutoUpgradeDefaultVariant(h2644k12m, av14k15m), false);
  assert.equal(shouldAutoUpgradeDefaultVariant(h2644k12m, h2644k18m), true);
  assert.equal(shouldAutoUpgradeDefaultVariant(h2644k18m, h2644k12m), false);
  // Untagged default must not be spuriously overridden when bitrate/codec are absent
  assert.equal(shouldAutoUpgradeDefaultVariant(untagged4k, h2644k18m), false);

  // Unknown bitrate on both: still upgrades HEVC -> H.264 when file size does not shrink.
  const hevcNoBr = makeProgressiveVariant("v-hevc-nobr", 1920, 1080, "hevc", 0);
  const h264NoBr = makeProgressiveVariant("v-h264-nobr", 1920, 1080, "h264", 0);
  assert.equal(shouldAutoUpgradeDefaultVariant(hevcNoBr, h264NoBr), true);
  hevcNoBr.variant.delivery.sources[0].size_bytes = 50_000_000;
  h264NoBr.variant.delivery.sources[0].size_bytes = 12_000_000;
  assert.equal(shouldAutoUpgradeDefaultVariant(hevcNoBr, h264NoBr), false);

  // Extreme aspect-ratio strips (2560x480 / 3840x480 / 480x2560) must never outrank 1080p!
  const fhd = makeProgressiveVariant("v-1080p", 1920, 1080, "h264", 6_000_000);
  const banner2560 = makeProgressiveVariant("v-2560x480", 2560, 480, "h264", 2_000_000);
  const bannerRotated = makeProgressiveVariant("v-480x2560", 480, 2560, "h264", 2_000_000);
  const strip3840 = makeProgressiveVariant("v-3840x720", 3840, 720, "h264", 3_000_000);
  assert.ok(resolveVariantResolution(banner2560.variant).resolutionTier < 1080);
  assert.ok(resolveVariantResolution(bannerRotated.variant).resolutionTier < 1080);
  assert.ok(resolveVariantResolution(strip3840.variant).resolutionTier <= 1080);
  assert.equal(shouldAutoUpgradeDefaultVariant(fhd, banner2560), false);
  assert.equal(shouldAutoUpgradeDefaultVariant(fhd, bannerRotated), false);
  const sortedExtreme = sortVariantsCanonical([banner2560, fhd], (o, i) =>
    buildCanonicalVariantDescriptor({ variant: o.variant, downloadable: o.downloadable, originalIndex: i }),
  );
  assert.equal(sortedExtreme[0].variant.id, "v-1080p");

  // Genuine rotated 2K (1440x2560) and ultrawide 4K (3840x1600) still classify as 2K / 4K and outrank 1080p.
  const portrait2k = makeProgressiveVariant("v-2k-portrait", 1440, 2560, "hevc", 8_000_000);
  const ultrawide4k = makeProgressiveVariant("v-4k-ultrawide", 3840, 1600, "hevc", 14_000_000);
  assert.equal(resolveVariantResolution(portrait2k.variant).resolutionTier, 1440);
  assert.equal(resolveVariantResolution(ultrawide4k.variant).resolutionTier, 2160);
  assert.equal(shouldAutoUpgradeDefaultVariant(fhd, portrait2k), true);
  assert.equal(shouldAutoUpgradeDefaultVariant(fhd, ultrawide4k), true);

  // Within same 4K tier, narrower letterboxed 3840x1600 H.264 must not replace full 3840x2160 HEVC.
  const ultrawide4kH264 = makeProgressiveVariant("v-4k-uw-h264", 3840, 1600, "h264", 18_000_000);
  assert.equal(shouldAutoUpgradeDefaultVariant(hevc4k12m, ultrawide4kH264), false);

  // Silent or lower-pixel original_endpoint and undownloadable variants must never auto-replace audible default.
  const silentOrig = makeProgressiveVariant("v-orig-silent", 3840, 2160, "h264", 20_000_000);
  silentOrig.variant.provenance = "original_endpoint";
  silentOrig.variant.metadata.has_audio = false;
  assert.equal(shouldAutoUpgradeDefaultVariant(fhd, silentOrig), false);

  const lowerOrig = makeProgressiveVariant("v-orig-720p", 1280, 720, "h264", 10_000_000);
  lowerOrig.variant.provenance = "original_endpoint";
  assert.equal(shouldAutoUpgradeDefaultVariant(fhd, lowerOrig), false);

  const undownloadable4k = { ...h2644k18m, downloadable: false };
  assert.equal(shouldAutoUpgradeDefaultVariant(fhd, undownloadable4k), false);
});

test("routeProbe captures completeProbe only on HTTP 200 complete responses (never on HTTP 206 partial responses)", async () => {
  const sources = [
    { id: "s1", url: "https://cdn-a.example.test/video.mp4", browser_fetch: "allowed" },
    { id: "s2", url: "https://cdn-b.example.test/video.mp4", browser_fetch: "allowed" },
  ];

  // 200 OK complete response -> completeProbe populated
  const res200 = await probeAndOrderSources(sources, {}, new AbortController().signal, {
    probeBytes: 16,
    fetchImpl: async () =>
      new Response(new Uint8Array(16).fill(1), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "16" },
      }),
  });
  assert.equal(res200.didProbe, true);
  assert.ok(res200.primaryObservation?.completeProbe);
  assert.equal(res200.primaryObservation.completeProbe.url, res200.url);
  assert.equal(res200.primaryObservation.completeProbe.attachment, null);

  // 206 Partial Content -> completeProbe stays undefined (never inferred from partial response)
  const res206 = await probeAndOrderSources(sources, {}, new AbortController().signal, {
    probeBytes: 16,
    fetchImpl: async () =>
      new Response(new Uint8Array(16).fill(1), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-15/1024",
        },
      }),
  });
  assert.equal(res206.didProbe, true);
  assert.equal(res206.primaryObservation?.completeProbe, undefined);
});

test("ExtensionDownloadModal renders versioned download filename, up-to-date banner, and overwrite pitfall guidance", async () => {
  const ExtensionDownloadModal = await loadSfc(
    new URL("../src/components/ExtensionDownloadModal.vue", import.meta.url),
  );
  const renderModal = async (props) => {
    const ctx = {};
    await renderToString(
      createSSRApp({ render: () => h(ExtensionDownloadModal, props) }),
      ctx,
    );
    return String(ctx.teleports?.body || "");
  };

  const upgradeHtml = await renderModal({
    locale: "zh-CN",
    extensionConnected: true,
    extensionVersion: "0.0.9",
  });
  const expectedZip = `dokitool-chrome-extension-v${LATEST_EXTENSION_VERSION}.zip`;
  assert.ok(
    upgradeHtml.includes(`download="${expectedZip}"`),
    "expected versioned ZIP download filename attribute",
  );
  assert.ok(
    upgradeHtml.includes(`>${expectedZip}<`),
    "expected Step 1 inline <code> filename to match versioned ZIP download name",
  );
  assert.equal(
    upgradeHtml.includes(">dokitool-chrome-extension.zip<"),
    false,
    "Step 1 inline <code> must not hardcode unversioned dokitool-chrome-extension.zip",
  );
  assert.ok(upgradeHtml.includes("data-extension-overwrite-tip"));
  assert.ok(upgradeHtml.includes("(1)"));
  assert.ok(upgradeHtml.includes("来源"));

  const upToDateHtml = await renderModal({
    locale: "en",
    extensionConnected: true,
    extensionVersion: LATEST_EXTENSION_VERSION,
  });
  assert.ok(upToDateHtml.includes("data-extension-up-to-date"));
  assert.ok(upToDateHtml.includes(`v${LATEST_EXTENSION_VERSION}`));
  assert.equal(upToDateHtml.includes("data-extension-overwrite-tip"), false);
});

test("CapabilityUpgradeNotice shows latest extension version in CTA while preserving minimum requirement in copy", async () => {
  const CapabilityUpgradeNotice = await loadSfc(
    new URL("../src/components/result/CapabilityUpgradeNotice.vue", import.meta.url),
    {
      modules: {
        "../AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );
  const html = await renderToString(
    createSSRApp({
      render: () =>
        h(CapabilityUpgradeNotice, {
          open: true,
          isClientMounted: false,
          mode: "client_session",
          locale: "zh-CN",
          latestExtensionVersion: "0.1.8",
          youtubeHelper: {
            status: "outdated",
            extensionVersion: "0.0.9",
            min_version: "0.1.0",
          },
        }),
    }),
  );
  assert.ok(html.includes("v0.1.0+"), "minimum requirement preserved");
  assert.ok(html.includes("v0.1.8"), "latest target version surfaced in upgrade CTA");
});

test("Extension apiClient distinguishes non-retryable YouTube age/members/private LOGIN_REQUIRED from retryable bot checks", async () => {
  const makeClient = (playabilityStatus) =>
    createApiClient({
      chromeApi: {},
      storage: {
        getSettings: async () => ({
          apiBaseUrl: "https://snap.dokitool.com",
          bearerToken: "",
          subfolderPrefix: "",
          batchSaveMode: "subfolder",
          qualityPreference: "best",
          autoFollowTab: false,
          theme: "system",
          locale: "auto",
          useSaveFilePicker: false,
        }),
      },
      fetchFn: async (url) => {
        if (String(url).includes("/api/youtube/context")) {
          return new Response(
            JSON.stringify({
              schema_version: "1.0",
              code: "OK",
              data: {
                video_id: "dQw4w9WgXcQ",
                player_id: "testplayer",
                signature_timestamp: 20000,
                client: { clientName: "WEB", clientVersion: "2.20260101.00.00" },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`unexpected fetch ${url}`);
      },
      nowFn: () => 1762300800000,
      syncDynamicDnrRules: async () => [],
      sendToOffscreen: async ({ type }) => {
        if (type === "OFFSCREEN_YOUTUBE_PREFETCH") {
          return { visitorData: "Cgtest", oembed: null };
        }
        if (type === "OFFSCREEN_YOUTUBE_PLAYER") {
          return { player: { playabilityStatus } };
        }
        throw new Error(`unexpected offscreen message ${type}`);
      },
    });

  const baseParams = {
    videoId: "dQw4w9WgXcQ",
    apiOrigin: "https://snap.dokitool.com",
    authSettings: { bearerToken: "" },
    helperVersion: LATEST_EXTENSION_VERSION,
  };

  const ageClient = makeClient({
    status: "LOGIN_REQUIRED",
    reason: "Sign in to confirm your age. This video may be inappropriate for some users.",
  });
  await assert.rejects(
    ageClient.parseYouTubeViaOffscreen(baseParams),
    (err) => {
      assert.equal(err.code, "LOGIN_REQUIRED");
      assert.equal(err.retryable, false);
      assert.match(err.message, /年龄限制/);
      return true;
    },
  );

  const membersClient = makeClient({
    status: "LOGIN_REQUIRED",
    reason: "Join this channel to get access to members-only content.",
  });
  await assert.rejects(
    membersClient.parseYouTubeViaOffscreen(baseParams),
    (err) => {
      assert.equal(err.code, "LOGIN_REQUIRED");
      assert.equal(err.retryable, false);
      assert.match(err.message, /会员/);
      return true;
    },
  );

  const botClient = makeClient({
    status: "LOGIN_REQUIRED",
    reason: "Sign in to confirm you’re not a bot",
  });
  await assert.rejects(
    botClient.parseYouTubeViaOffscreen(baseParams),
    (err) => {
      assert.equal(err.code, "LOGIN_REQUIRED");
      assert.equal(err.retryable, true);
      assert.match(err.message, /更换节点/);
      return true;
    },
  );
});

test("build-extension.mjs embeds bilingual INSTALL-UPGRADE.txt guidance", () => {
  const buildScript = fs.readFileSync(
    path.join(frontendRoot, "scripts/build-extension.mjs"),
    "utf8",
  );
  assert.match(buildScript, /INSTALL-UPGRADE\.txt/);
  assert.match(buildScript, /chrome:\/\/extensions/);
});

test("youtubeMux separate-track fallback enables independent refresh for both variant and attachment audio sub-tasks", async () => {
  const videoUrl = "https://rr1---sn-test.googlevideo.com/videoplayback?id=vid1&mime=video%2Fmp4";
  const audioUrl = "https://rr1---sn-test.googlevideo.com/videoplayback?id=aud1&mime=audio%2Fmp4";

  const runCase = async ({ useAttachment }) => {
    const downloads = [];
    let nextId = 1;
    const videoStore = {
      resultData: {
        attachments: useAttachment
          ? [
              {
                id: "att-yt-audio-1",
                role: "background_audio",
                title: "Original Audio",
                resource: {
                  id: "res-aud-1",
                  role: "audio",
                  metadata: {
                    has_audio: true,
                    mime_type: "audio/mp4",
                    extension: "m4a",
                    audio_bitrate_bps: 128_000,
                  },
                  delivery: {
                    kind: "file",
                    sources: [{ id: "src-att-aud", url: audioUrl, browser_fetch: "allowed" }],
                  },
                },
              },
            ]
          : [],
      },
      addDownload(entry) {
        const id = nextId++;
        downloads.push({ id, ...entry });
        return id;
      },
      updateDownload(id, patch) {
        const rec = downloads.find((d) => d.id === id);
        if (rec) Object.assign(rec, patch);
      },
    };
    const sourceContexts = new Map();
    const videoRetries = new Map();
    const enqueueCalls = [];
    const videoVariant = {
      id: "yt-video-137",
      state: "ready",
      label: "1080p",
      metadata: {
        width: 1920,
        height: 1080,
        has_audio: false,
        video_codec: "avc1.640028",
        mime_type: "video/mp4",
        extension: "mp4",
      },
      delivery: {
        kind: "file",
        sources: [{ id: "src-vid", url: videoUrl, browser_fetch: "allowed" }],
      },
    };
    const audioVariant = {
      id: "yt-audio-140",
      state: "ready",
      label: "M4A Audio",
      metadata: {
        has_audio: true,
        mime_type: "audio/mp4",
        extension: "m4a",
        audio_bitrate_bps: 128_000,
      },
      delivery: {
        kind: "file",
        sources: [{ id: "src-aud", url: audioUrl, browser_fetch: "allowed" }],
      },
    };
    const item = {
      id: "yt-item-1",
      type: "video",
      title: "Demo Video",
      state: "ready",
      variants: useAttachment ? [videoVariant] : [videoVariant, audioVariant],
      default: { variant_id: videoVariant.id, source_id: "src-vid" },
    };
    const snapshot = {
      item,
      choice: { variant_id: videoVariant.id, source_id: "src-vid" },
      pinned: true,
      selectionKey: JSON.stringify({ variant_id: videoVariant.id, source_id: "src-vid" }),
      title: "Demo Video",
      platform: "youtube",
      refreshUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      hasClientHelper: true,
      version: 1,
    };

    const controller = createYouTubeDownloadController({
      videoStore,
      showToast: () => {},
      getLocale: () => "zh-CN",
      apiContext: { apiOrigin: "https://snap.dokitool.com" },
      currentYouTubeHelper: () => ({ status: "ready" }),
      sourceContexts,
      videoRetries,
      refreshable: (snap) =>
        Boolean(
          snap.refreshUrl &&
            snap.choice?.variant_id &&
            snap.choice?.source_id &&
            snap.item.variants.some((v) => v.id === snap.choice.variant_id),
        ),
      snapshotTarget: () => ({
        kind: "file",
        variant: videoVariant,
        source: videoVariant.delivery.sources[0],
        url: videoUrl,
        routes: [videoUrl],
      }),
      fileSelectionKey: () => "sel-vid",
      selectionInFlight: () => false,
      selectionBusyNotice: () => {},
      downloadFile: async () => {},
    });

    const ok = await controller.tryHandleYouTubeSplitEnqueue({
      snapshot,
      refresh: false,
      separateOnly: true,
      enqueueItem: async (snap, retryId, refresh, opts) => {
        enqueueCalls.push({ snap, retryId, refresh, opts });
        return true;
      },
    });
    assert.equal(ok, true);
    assert.equal(downloads.length, 2);
    const [videoTask, audioTask] = downloads;
    assert.equal(videoTask.refreshAvailable, true);
    assert.equal(audioTask.refreshAvailable, true);
    const audioCtx = sourceContexts.get(audioTask.id);
    assert.ok(audioCtx?.snapshot, "audio sourceContext must carry refresh snapshot");
    if (useAttachment) {
      assert.equal(audioCtx.snapshot.isAttachment, true);
      assert.equal(audioCtx.snapshot.attachmentId, "att-yt-audio-1");
      assert.equal(audioCtx.snapshot.item.type, "audio");
      assert.equal(audioCtx.snapshot.choice.variant_id, "resource");
      assert.equal(audioCtx.snapshot.choice.source_id, "src-att-aud");
    } else {
      assert.equal(audioCtx.snapshot.item.type, "video");
      assert.equal(audioCtx.snapshot.choice.variant_id, "yt-audio-140");
      assert.equal(audioCtx.snapshot.choice.source_id, "src-aud");
    }

    // Triggering refresh retry on the audio sub-task re-enqueues ONLY the audio sub-task with refresh=true.
    const audioRetry = videoRetries.get(audioTask.id);
    assert.equal(typeof audioRetry, "function");
    await audioRetry(true);
    assert.equal(enqueueCalls.length, 1);
    assert.equal(enqueueCalls[0].retryId, audioTask.id);
    assert.equal(enqueueCalls[0].refresh, true);
    assert.equal(enqueueCalls[0].snap, audioCtx.snapshot);
  };

  await runCase({ useAttachment: false });
  await runCase({ useAttachment: true });
});
