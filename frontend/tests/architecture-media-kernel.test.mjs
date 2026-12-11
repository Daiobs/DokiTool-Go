import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { runArchitectureBoundaryCheck } from "../scripts/check-architecture-boundaries.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");
const PROD_API_ORIGIN = "https://snap.dokitool.com";

let vite;
let mediaKernel;
let capabilityHub;
let resultPresentation;
let uiTargetHelpers;
let extensionDownload;

test.before(async () => {
  vite = await createServer({
    root: frontendRoot,
    configFile: false,
    logLevel: "error",
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
  });
  mediaKernel = await vite.ssrLoadModule("/src/core/media/index.ts");
  capabilityHub = await vite.ssrLoadModule("/src/core/capabilityHub.ts");
  resultPresentation = await vite.ssrLoadModule(
    "/src/components/result/resultPresentation.ts",
  );
  uiTargetHelpers = await vite.ssrLoadModule(
    "/src/extension/uiTargetHelpers.ts",
  );
  extensionDownload = await vite.ssrLoadModule(
    "/src/extension/extensionDownload.ts",
  );
});

test.after(async () => {
  await vite?.close();
});

test("Architecture Boundary Gate: zero business-layer platform hardcoding, import purity, and solid CSS fallbacks", () => {
  const result = runArchitectureBoundaryCheck();
  assert.equal(
    result.passed,
    true,
    `Expected 0 architecture boundary violations, got:\n${result.violations.join("\n")}`,
  );
  assert.ok(result.businessFilesChecked >= 20);
  assert.ok(result.importDirectionFilesChecked >= 10);
  assert.ok(result.cssFilesChecked >= 15);
});

test("Shared Media Kernel: Web and Extension produce 100% byte-identical canonical variant ordering across XHS, Bilibili, YouTube, and Tier-2 mux fixtures", () => {
  const context = { apiOrigin: PROD_API_ORIGIN };

  // 1. Xiaohongshu: 720p listed first (backend default), 2160x3840 original_endpoint listed second
  const xhsMedia = {
    schema_version: "1.0",
    platform: "xiaohongshu",
    platform_name: "小红书",
    content_id: "xhs_4k_sort_fixture",
    title: "小红书 4K 排序回归",
    default_item_id: "item-1",
    items: [
      {
        id: "item-1",
        index: 0,
        type: "video",
        state: "ready",
        default: { variant_id: "xhs-720p", source_id: "s-720" },
        variants: [
          {
            id: "xhs-720p",
            label: "720p",
            state: "ready",
            provenance: "transcode",
            metadata: {
              width: 720,
              height: 1280,
              video_codec: "avc1.640028",
              container: "mp4",
              has_audio: true,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-720",
                  url: "https://sns-video-bd.xhscdn.com/stream/720p.mp4",
                  size_bytes: 5_000_000,
                },
              ],
            },
          },
          {
            id: "xhs-orig-4k",
            label: "原始入口",
            state: "ready",
            provenance: "original_endpoint",
            metadata: {
              width: 2160,
              height: 3840,
              video_codec: "hev1.1.6.L150.90",
              container: "mp4",
              has_audio: true,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-orig",
                  url: "https://sns-video-bd.xhscdn.com/stream/orig-4k.mp4",
                  size_bytes: 28_000_000,
                },
              ],
            },
          },
          {
            id: "xhs-1080p",
            label: "1080p",
            state: "ready",
            provenance: "transcode",
            metadata: {
              width: 1080,
              height: 1920,
              video_codec: "avc1.640028",
              container: "mp4",
              has_audio: true,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-1080",
                  url: "https://sns-video-bd.xhscdn.com/stream/1080p.mp4",
                  size_bytes: 12_000_000,
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const webXhsIds = resultPresentation
    .buildAllQualityOptions(xhsMedia.items[0], null, null, context)
    .map((o) => o.variant.id);
  const extXhsIds = uiTargetHelpers
    .buildSidePanelQualityOptions(xhsMedia, xhsMedia.items[0], PROD_API_ORIGIN)
    .map((o) => o.variant.id);
  assert.deepEqual(webXhsIds, ["xhs-orig-4k", "xhs-1080p", "xhs-720p"]);
  assert.deepEqual(
    webXhsIds,
    extXhsIds,
    "Web and Extension XHS variant order must be 100% identical",
  );
  const xhsDefault = mediaKernel.resolveEffectiveDefaultVariant(
    resultPresentation.buildAllQualityOptions(xhsMedia.items[0], null, null, context),
    null,
  );
  assert.equal(xhsDefault.variant.id, "xhs-orig-4k");
  const xhsQuickPlan = extensionDownload.selectVariantByPreference(
    xhsMedia.items[0],
    [],
    "best",
    PROD_API_ORIGIN,
  );
  assert.equal(xhsQuickPlan.variant.id, "xhs-orig-4k");

  // 2. Bilibili: 720p file + 3x 1080p DASH mux (AV1, HEVC, H.264) in deliberately scrambled order
  const biliMedia = {
    schema_version: "1.0",
    platform: "bilibili",
    platform_name: "B站",
    content_id: "BV1SortTest001",
    title: "B站单P排序测试",
    default_item_id: "p1",
    items: [
      {
        id: "p1",
        index: 0,
        type: "video",
        state: "ready",
        default: { variant_id: "bili-720p", source_id: "s-720" },
        variants: [
          {
            id: "bili-720p",
            label: "720p",
            state: "ready",
            metadata: {
              width: 1280,
              height: 720,
              video_codec: "avc1.640028",
              container: "mp4",
              has_audio: true,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-720",
                  url: "https://upos-sz-mirrorcosov.bilivideo.com/720p.mp4",
                  size_bytes: 14_000_000,
                },
              ],
            },
          },
          {
            id: "dash-80-av1",
            label: "1080p",
            state: "ready",
            metadata: {
              width: 1920,
              height: 1080,
              fps: 30,
              video_codec: "av01.0.08M.08",
              audio_codec: "mp4a.40.2",
              container: "mp4",
            },
            delivery: {
              kind: "mux",
              output: { container: "mp4", extension: "mp4" },
              resources: [
                {
                  id: "video",
                  role: "video",
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "v-av1",
                        url: "https://upos-sz-mirrorcosov.bilivideo.com/1080-av1.m4s",
                        size_bytes: 22_000_000,
                      },
                    ],
                  },
                },
                {
                  id: "audio",
                  role: "audio",
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "a-aac",
                        url: "https://upos-sz-mirrorcosov.bilivideo.com/audio.m4s",
                        size_bytes: 2_400_000,
                      },
                    ],
                  },
                },
              ],
            },
          },
          {
            id: "dash-80-hevc",
            label: "1080p",
            state: "ready",
            metadata: {
              width: 1920,
              height: 1080,
              fps: 30,
              video_codec: "hev1.1.6.L120.90",
              audio_codec: "mp4a.40.2",
              container: "mp4",
            },
            delivery: {
              kind: "mux",
              output: { container: "mp4", extension: "mp4" },
              resources: [
                {
                  id: "video",
                  role: "video",
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "v-hevc",
                        url: "https://upos-sz-mirrorcosov.bilivideo.com/1080-hevc.m4s",
                        size_bytes: 25_000_000,
                      },
                    ],
                  },
                },
                {
                  id: "audio",
                  role: "audio",
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "a-aac2",
                        url: "https://upos-sz-mirrorcosov.bilivideo.com/audio.m4s",
                        size_bytes: 2_400_000,
                      },
                    ],
                  },
                },
              ],
            },
          },
          {
            id: "dash-80-avc",
            label: "1080p",
            state: "ready",
            metadata: {
              width: 1920,
              height: 1080,
              fps: 30,
              video_codec: "avc1.640032",
              audio_codec: "mp4a.40.2",
              container: "mp4",
            },
            delivery: {
              kind: "mux",
              output: { container: "mp4", extension: "mp4" },
              resources: [
                {
                  id: "video",
                  role: "video",
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "v-avc",
                        url: "https://upos-sz-mirrorcosov.bilivideo.com/1080-avc.m4s",
                        size_bytes: 40_000_000,
                      },
                    ],
                  },
                },
                {
                  id: "audio",
                  role: "audio",
                  delivery: {
                    kind: "file",
                    sources: [
                      {
                        id: "a-aac3",
                        url: "https://upos-sz-mirrorcosov.bilivideo.com/audio.m4s",
                        size_bytes: 2_400_000,
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  };

  // Disconnected Web: 720p is the only downloadable tier -> ranks #1 and selected by default
  const webBiliOff = resultPresentation.buildAllQualityOptions(
    biliMedia.items[0],
    null,
    null,
    context,
    { allowExtensionDashMux: false },
  );
  assert.equal(webBiliOff[0].variant.id, "bili-720p");
  assert.equal(
    mediaKernel.resolveEffectiveDefaultVariant(webBiliOff, null).variant.id,
    "bili-720p",
  );

  // Connected Web vs Extension: 100% identical ordering [H.264 1080p, HEVC 1080p, AV1 1080p, 720p]
  const webBiliOn = resultPresentation.buildAllQualityOptions(
    biliMedia.items[0],
    null,
    null,
    context,
    { allowExtensionDashMux: true },
  );
  const extBili = uiTargetHelpers.buildSidePanelQualityOptions(
    biliMedia,
    biliMedia.items[0],
    PROD_API_ORIGIN,
  );
  const expectedBiliOrder = [
    "dash-80-avc",
    "dash-80-hevc",
    "dash-80-av1",
    "bili-720p",
  ];
  assert.deepEqual(
    webBiliOn.map((o) => o.variant.id),
    expectedBiliOrder,
  );
  assert.deepEqual(
    extBili.filter((o) => o.kind === "variant").map((o) => o.variant.id),
    expectedBiliOrder,
    "Web (connected) and Extension Bilibili variant order must be 100% identical",
  );
  // Synthesized standalone audio attachment on SidePanel always sits after all video tiers
  const extBiliAttachments = extBili.filter((o) => o.kind === "attachment");
  if (extBiliAttachments.length > 0) {
    assert.equal(extBili.at(-1).kind, "attachment");
  }
  // Dynamic default auto-upgrades to 1080p H.264, while respecting explicit manual override
  assert.equal(
    mediaKernel.resolveEffectiveDefaultVariant(webBiliOn, null).variant.id,
    "dash-80-avc",
  );
  assert.equal(
    mediaKernel.resolveEffectiveDefaultVariant(webBiliOn, "bili-720p").variant.id,
    "bili-720p",
  );

  // 3. YouTube: 360p muxed, 1080p30 split, 4K60 split, 1080p60 split, audio m4a -> identical on Web & Extension
  const ytMedia = {
    schema_version: "1.0",
    platform: "youtube",
    platform_name: "YouTube",
    content_id: "dQw4w9WgXcQ",
    title: "YouTube 4K60 排序回归",
    default_item_id: "yt-1",
    items: [
      {
        id: "yt-1",
        index: 0,
        type: "video",
        state: "ready",
        default: { variant_id: "yt-360", source_id: "s-360" },
        variants: [
          {
            id: "yt-audio",
            label: "音频 M4A",
            state: "ready",
            metadata: {
              audio_codec: "mp4a.40.2",
              mime_type: "audio/mp4",
              container: "m4a",
              has_audio: true,
              audio_bitrate_bps: 128_000,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-aud",
                  url: "https://rr1---sn-demo.googlevideo.com/videoplayback?itag=140",
                  size_bytes: 3_000_000,
                },
              ],
            },
          },
          {
            id: "yt-360",
            label: "360p",
            state: "ready",
            metadata: {
              width: 640,
              height: 360,
              fps: 30,
              video_codec: "avc1.42001E",
              audio_codec: "mp4a.40.2",
              has_audio: true,
              container: "mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-360",
                  url: "https://rr1---sn-demo.googlevideo.com/videoplayback?itag=18",
                  size_bytes: 8_000_000,
                },
              ],
            },
          },
          {
            id: "yt-1080p30",
            label: "1080p",
            state: "ready",
            metadata: {
              width: 1920,
              height: 1080,
              fps: 30,
              video_codec: "avc1.640028",
              has_audio: false,
              container: "mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-1080-30",
                  url: "https://rr1---sn-demo.googlevideo.com/videoplayback?itag=137",
                  size_bytes: 40_000_000,
                },
              ],
            },
          },
          {
            id: "yt-1080p60",
            label: "1080p60",
            state: "ready",
            metadata: {
              width: 1920,
              height: 1080,
              fps: 60,
              video_codec: "avc1.64002A",
              has_audio: false,
              container: "mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-1080-60",
                  url: "https://rr1---sn-demo.googlevideo.com/videoplayback?itag=299",
                  size_bytes: 60_000_000,
                },
              ],
            },
          },
          {
            id: "yt-4k60",
            label: "4K60",
            state: "ready",
            metadata: {
              width: 3840,
              height: 2160,
              fps: 60,
              video_codec: "av01.0.13M.08",
              has_audio: false,
              container: "mp4",
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-4k60",
                  url: "https://rr1---sn-demo.googlevideo.com/videoplayback?itag=401",
                  size_bytes: 180_000_000,
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const ytMuxPairs = new Map([
    ["yt-4k60", { ok: true }],
    ["yt-1080p60", { ok: true }],
    ["yt-1080p30", { ok: true }],
  ]);
  const webYtIds = resultPresentation
    .buildAllQualityOptions(ytMedia.items[0], null, null, context, {
      muxPairsByVariantId: ytMuxPairs,
    })
    .map((o) => o.variant.id);
  const extYtIds = uiTargetHelpers
    .buildSidePanelQualityOptions(ytMedia, ytMedia.items[0], PROD_API_ORIGIN)
    .map((o) => o.variant.id);
  const expectedYtOrder = [
    "yt-4k60",
    "yt-1080p60",
    "yt-1080p30",
    "yt-360",
    "yt-audio",
  ];
  assert.deepEqual(webYtIds, expectedYtOrder);
  assert.deepEqual(
    webYtIds,
    extYtIds,
    "Web and Extension YouTube variant order must be 100% identical",
  );

  // 4. Non-Bilibili Tier-2 platform returning standard `delivery.kind === "mux"` MUST NOT be blocked
  const vimeoMuxItem = {
    id: "vimeo-1",
    index: 0,
    type: "video",
    state: "ready",
    default: null,
    variants: [
      {
        id: "vimeo-1080-mux",
        label: "1080p",
        state: "ready",
        metadata: {
          width: 1920,
          height: 1080,
          video_codec: "avc1.640028",
          audio_codec: "mp4a.40.2",
          container: "mp4",
        },
        delivery: {
          kind: "mux",
          output: { container: "mp4", extension: "mp4" },
          resources: [
            {
              id: "video",
              role: "video",
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "v-1",
                    url: "https://vod-progressive.akamaized.net/vimeo-video.m4s",
                  },
                ],
              },
            },
            {
              id: "audio",
              role: "audio",
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "a-1",
                    url: "https://vod-progressive.akamaized.net/vimeo-audio.m4s",
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  };
  const extractedMux = resultPresentation.extractMuxVariants(vimeoMuxItem);
  assert.equal(extractedMux.length, 1);
  assert.equal(extractedMux[0].id, "vimeo-1080-mux");
  const webVimeoOpts = resultPresentation.buildAllQualityOptions(
    vimeoMuxItem,
    null,
    null,
    context,
    { allowExtensionDashMux: true },
  );
  assert.equal(webVimeoOpts[0].extensionMux, true);
  assert.equal(webVimeoOpts[0].downloadable, true);

  // 5. Unwhitelisted third-party mux domain MUST NOT claim extension mux availability
  const unwhitelistedMuxItem = {
    ...vimeoMuxItem,
    id: "unwhitelisted-1",
    variants: [
      {
        ...vimeoMuxItem.variants[0],
        id: "unwhitelisted-1080-mux",
        delivery: {
          ...vimeoMuxItem.variants[0].delivery,
          resources: [
            {
              id: "video",
              role: "video",
              delivery: {
                kind: "file",
                sources: [
                  { id: "v-u", url: "https://media.example.test/video.m4s" },
                ],
              },
            },
            {
              id: "audio",
              role: "audio",
              delivery: {
                kind: "file",
                sources: [
                  { id: "a-u", url: "https://media.example.test/audio.m4s" },
                ],
              },
            },
          ],
        },
      },
    ],
  };
  assert.equal(
    resultPresentation.extractMuxVariants(unwhitelistedMuxItem, context).length,
    0,
  );
  const webUnwhitelistedOpts = resultPresentation.buildAllQualityOptions(
    unwhitelistedMuxItem,
    null,
    null,
    context,
    { allowExtensionDashMux: true },
  );
  assert.equal(webUnwhitelistedOpts[0].extensionMux, false);
  assert.equal(webUnwhitelistedOpts[0].downloadable, false);

  // 6. Cinema 4K 60fps (3840x2026@60) sorts above 16:9 4K 30fps (3840x2160@30)
  const cinemaItem = {
    id: "cinema-1",
    index: 0,
    type: "video",
    state: "ready",
    default: { variant_id: "v-4k30", source_id: "s-30" },
    variants: [
      {
        id: "v-4k30",
        label: "4K",
        state: "ready",
        metadata: { width: 3840, height: 2160, fps: 30, has_audio: true },
        delivery: {
          kind: "file",
          sources: [{ id: "s-30", url: "https://cdn.example.test/4k30.mp4" }],
        },
      },
      {
        id: "v-cinema-4k60",
        label: "2026p60 (4K)",
        state: "ready",
        metadata: { width: 3840, height: 2026, fps: 60, has_audio: true },
        delivery: {
          kind: "file",
          sources: [{ id: "s-60", url: "https://cdn.example.test/4k60.mp4" }],
        },
      },
    ],
  };
  assert.deepEqual(
    resultPresentation
      .buildAllQualityOptions(cinemaItem, null, null, context)
      .map((o) => o.variant.id),
    ["v-cinema-4k60", "v-4k30"],
  );

  // 7. shouldAutoUpgradeDefaultVariant guards all Unified-v1 & playback invariants
  assert.equal(
    mediaKernel.shouldAutoUpgradeDefaultVariant(null, webBiliOn[0]),
    false,
    "never auto-select when item.default is absent",
  );
  assert.equal(
    mediaKernel.shouldAutoUpgradeDefaultVariant(
      webBiliOn.find((o) => o.variant.id === "bili-720p"),
      webBiliOn[0],
    ),
    true,
    "auto-upgrades Bilibili 720p to unlocked 1080p H.264 extensionMux",
  );
  const webXhsOpts = resultPresentation.buildAllQualityOptions(
    xhsMedia.items[0],
    null,
    null,
    context,
  );
  assert.equal(
    mediaKernel.shouldAutoUpgradeDefaultVariant(
      webXhsOpts.find((o) => o.variant.id === "xhs-720p"),
      webXhsOpts[0],
    ),
    true,
    "auto-upgrades XHS 720p to original_endpoint 4K",
  );
  const unprobedDefault = {
    variant: {
      id: "v0",
      state: "ready",
      metadata: { extension: "mp4" },
      delivery: { kind: "file", sources: [{ id: "s0", url: "https://media.test/main.mp4" }] },
    },
    downloadable: true,
  };
  const labeledBackup = {
    variant: {
      id: "v1",
      label: "720p",
      state: "ready",
      metadata: { extension: "mp4" },
      delivery: { kind: "file", sources: [{ id: "s1", url: "https://media.test/720p.mp4" }] },
    },
    downloadable: true,
  };
  assert.equal(
    mediaKernel.shouldAutoUpgradeDefaultVariant(unprobedDefault, labeledBackup),
    false,
    "never discards an unprobed primary default for a labeled backup",
  );
});

test("Capability Hub: enforces priority Connected Extension > Web SW > Direct and SemVer update checks", () => {
  const extFullEnv = {
    extensionConnected: true,
    extensionVersion: capabilityHub.LATEST_EXTENSION_VERSION,
    extensionCapabilities: [
      "dash_mux",
      "direct_download",
      "youtube_parse",
      "youtube_mux",
    ],
    swMultiRangeAvailable: true,
  };
  const bareWebEnv = {
    extensionConnected: false,
    extensionVersion: "",
    extensionCapabilities: [],
    swMultiRangeAvailable: true,
  };

  // Connected extension handles client-session parse & split mux; bare web falls back cleanly
  assert.equal(
    capabilityHub.resolveClientParseRoute(true, extFullEnv).channel,
    "extension_client_parse",
  );
  assert.equal(
    capabilityHub.resolveClientParseRoute(true, bareWebEnv).channel,
    "server_api",
  );

  const ytSplitPlanExt = capabilityHub.resolveExecutionPlan(
    {
      deliveryKind: "file",
      hasSplitMuxPair: true,
      requiresClientSession: true,
      whitelistedForExtension: true,
    },
    extFullEnv,
  );
  assert.equal(ytSplitPlanExt.channel, "extension_youtube_mux");
  assert.equal(ytSplitPlanExt.usesExtension, true);

  const ytSplitPlanBare = capabilityHub.resolveExecutionPlan(
    {
      deliveryKind: "file",
      hasSplitMuxPair: true,
      requiresClientSession: true,
      whitelistedForExtension: true,
    },
    bareWebEnv,
  );
  assert.equal(ytSplitPlanBare.channel, "blocked");
  assert.equal(ytSplitPlanBare.requiresUpgradeNotice, true);

  // Generic mux unlocked via connected extension, blocked otherwise
  assert.equal(
    capabilityHub.resolveExecutionPlan(
      { deliveryKind: "mux", whitelistedForExtension: true },
      extFullEnv,
    ).channel,
    "extension_mux",
  );
  assert.equal(
    capabilityHub.resolveExecutionPlan(
      { deliveryKind: "mux", whitelistedForExtension: true },
      bareWebEnv,
    ).channel,
    "blocked",
  );

  // SemVer update detection
  assert.equal(capabilityHub.compareSemver("4.1.0", "4.2.0"), -1);
  assert.equal(capabilityHub.compareSemver("4.2.0", "4.2.0"), 0);
  assert.equal(capabilityHub.compareSemver("4.2.1", "4.2.0"), 1);
  assert.equal(
    capabilityHub.isExtensionVersionOutdated("4.1.0", "4.2.0"),
    true,
  );
  assert.equal(
    capabilityHub.isExtensionVersionOutdated("4.2.0", "4.2.0"),
    false,
  );
  assert.equal(capabilityHub.isExtensionVersionOutdated("", "4.2.0"), false);

  // Release meta JSON matches LATEST_EXTENSION_VERSION
  const metaJson = JSON.parse(
    fs.readFileSync(
      path.join(frontendRoot, "src", "core", "extensionReleaseMeta.json"),
      "utf8",
    ),
  );
  assert.equal(capabilityHub.LATEST_EXTENSION_VERSION, metaJson.version);
});

test("Round 2 regressions: loopback apiOrigin mux whitelist, mixed-route stripping, source/fallback pairing, and label-inferred 1080p60 > 1080p+ > 1080p", () => {
  const prodContext = { apiOrigin: PROD_API_ORIGIN };
  const loopbackContext = { apiOrigin: "http://127.0.0.1:4173" };

  // 1. Loopback apiOrigin allows local 127.0.0.1:<port> mux streams while public HTTPS stays fail-closed
  const loopbackMuxItem = {
    id: "loopback-mux-1",
    index: 0,
    type: "video",
    state: "ready",
    default: null,
    variants: [
      {
        id: "local-1080-mux",
        label: "1080p",
        state: "ready",
        metadata: { width: 1920, height: 1080, video_codec: "avc1.640028" },
        delivery: {
          kind: "mux",
          output: { container: "mp4", extension: "mp4" },
          resources: [
            {
              id: "video",
              role: "video",
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "v-local",
                    url: "http://127.0.0.1:4173/media/video-1080.mp4",
                  },
                ],
              },
            },
            {
              id: "audio",
              role: "audio",
              delivery: {
                kind: "file",
                sources: [
                  {
                    id: "a-local",
                    url: "http://127.0.0.1:4173/media/audio.m4a",
                    browser_fetch: "blocked",
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  };

  assert.equal(
    mediaKernel.resolveWhitelistedExtensionMuxSpec(
      loopbackMuxItem.variants[0],
      prodContext,
    ),
    null,
    "public https apiOrigin must reject loopback mux URLs",
  );
  const loopbackResolved = mediaKernel.resolveWhitelistedExtensionMuxSpec(
    loopbackMuxItem.variants[0],
    loopbackContext,
  );
  assert.ok(loopbackResolved, "loopback apiOrigin must allow its own origin mux");
  assert.deepEqual(loopbackResolved.videoRoutes, [
    "http://127.0.0.1:4173/media/video-1080.mp4",
  ]);
  assert.deepEqual(loopbackResolved.audioRoutes, [
    "http://127.0.0.1:4173/media/audio.m4a",
  ]);
  assert.equal(
    mediaKernel.isMuxSpecWhitelistedForExtension(
      mediaKernel.extractMuxSpec(loopbackMuxItem.variants[0], loopbackContext),
      loopbackContext,
    ),
    true,
  );
  const loopbackWebOpts = resultPresentation.buildAllQualityOptions(
    loopbackMuxItem,
    null,
    null,
    loopbackContext,
    { allowExtensionDashMux: true },
  );
  assert.equal(loopbackWebOpts[0].extensionMux, true);
  assert.equal(loopbackWebOpts[0].downloadable, true);
  assert.deepEqual(
    mediaKernel.resolveProtectedExtensionAudioRoutes(
      loopbackMuxItem.variants[0].delivery.resources[1],
      loopbackContext,
    ),
    ["http://127.0.0.1:4173/media/audio.m4a"],
  );
  assert.equal(
    mediaKernel.resolveProtectedExtensionAudioRoutes(
      loopbackMuxItem.variants[0].delivery.resources[1],
      prodContext,
    ),
    null,
  );

  // 2. Mixed whitelisted + unwhitelisted routes: strips unwhitelisted mirrors and preserves accurate per-Source fallback_urls pairing
  const mixedMuxVariant = {
    id: "mixed-mux",
    label: "1080p",
    state: "ready",
    metadata: { width: 1920, height: 1080, video_codec: "avc1.640028" },
    delivery: {
      kind: "mux",
      output: { container: "mp4", extension: "mp4" },
      resources: [
        {
          id: "video",
          role: "video",
          delivery: {
            kind: "file",
            sources: [
              {
                id: "v-primary",
                url: "https://upos-sz-mirrorcosov.bilivideo.com/v1080.m4s",
                fallback_urls: ["https://upos-sz-mirrorcosov.bilivideo.com/v1080.m4s?cred=alt"],
              },
              {
                id: "v-backup",
                url: "https://cdn-unwhitelisted.example.org/v1080-backup.m4s",
              },
            ],
          },
        },
        {
          id: "audio",
          role: "audio",
          delivery: {
            kind: "file",
            sources: [
              {
                id: "a-unavail",
                url: "https://cdn-unwhitelisted.example.org/dead.m4s",
                availability: "unavailable",
              },
              {
                id: "a-primary",
                url: "https://vod-progressive.akamaized.net/audio-1.m4a",
                fallback_urls: ["https://vod-progressive.akamaized.net/audio-1.m4a?cred=alt"],
              },
              {
                id: "a-unwhitelisted-mirror",
                url: "https://cdn-unwhitelisted.example.org/audio-mirror.m4a",
              },
              {
                id: "a-blocked",
                url: "https://upos-sz-mirrorcosov.bilivideo.com/audio-2.m4s",
                browser_fetch: "blocked",
              },
            ],
          },
        },
      ],
    },
  };
  const filteredMux = mediaKernel.resolveWhitelistedExtensionMuxSpec(
    mixedMuxVariant,
    prodContext,
  );
  assert.ok(filteredMux);
  assert.deepEqual(filteredMux.videoRoutes, [
    "https://upos-sz-mirrorcosov.bilivideo.com/v1080.m4s",
    "https://upos-sz-mirrorcosov.bilivideo.com/v1080.m4s?cred=alt",
  ]);
  assert.deepEqual(filteredMux.audioRoutes, [
    "https://vod-progressive.akamaized.net/audio-1.m4a",
    "https://vod-progressive.akamaized.net/audio-1.m4a?cred=alt",
    "https://upos-sz-mirrorcosov.bilivideo.com/audio-2.m4s",
  ]);
  // Even with unavailable source + same-origin fallback_urls shifting array indices, source #3's browser_fetch="blocked" is paired accurately!
  assert.deepEqual(
    mediaKernel.resolveProtectedExtensionAudioRoutes(
      mixedMuxVariant.delivery.resources[1],
      prodContext,
    ),
    [
      "https://vod-progressive.akamaized.net/audio-1.m4a",
      "https://vod-progressive.akamaized.net/audio-1.m4a?cred=alt",
      "https://upos-sz-mirrorcosov.bilivideo.com/audio-2.m4s",
    ],
  );
  // Purely non-protected whitelisted audio (e.g. douyinvod without browser_fetch="blocked") returns null -> stays native Web audio
  assert.equal(
    mediaKernel.resolveProtectedExtensionAudioRoutes(
      {
        delivery: {
          kind: "file",
          sources: [
            { id: "a-open", url: "https://v26-web.douyinvod.com/open.m4a" },
          ],
        },
      },
      prodContext,
    ),
    null,
  );

  // 3. Known 1920x1080 without numeric metadata.fps sorts 1080p60 > 1080p+ > 1080p identically on Web & Extension
  const labelFpsMedia = {
    schema_version: "1.0",
    platform: "bilibili",
    platform_name: "B站",
    content_id: "label-fps-sort",
    title: "标签帧率与高码率档位排序",
    default_item_id: "item-fps",
    items: [
      {
        id: "item-fps",
        index: 0,
        type: "video",
        state: "ready",
        default: { variant_id: "v-1080", source_id: "s-1080" },
        variants: [
          {
            id: "v-1080",
            label: "1080p",
            state: "ready",
            metadata: {
              width: 1920,
              height: 1080,
              video_codec: "avc1.640028",
              has_audio: true,
            },
            delivery: {
              kind: "file",
              sources: [
                { id: "s-1080", url: "https://upos-sz-mirrorcosov.bilivideo.com/1080.mp4" },
              ],
            },
          },
          {
            id: "v-1080-plus",
            label: "1080p+",
            state: "ready",
            metadata: {
              width: 1920,
              height: 1080,
              video_codec: "avc1.640028",
              has_audio: true,
            },
            delivery: {
              kind: "file",
              sources: [
                { id: "s-1080p", url: "https://upos-sz-mirrorcosov.bilivideo.com/1080plus.mp4" },
              ],
            },
          },
          {
            id: "v-1080-60",
            label: "1080p60",
            state: "ready",
            metadata: {
              width: 1920,
              height: 1080,
              video_codec: "avc1.640028",
              has_audio: true,
            },
            delivery: {
              kind: "file",
              sources: [
                { id: "s-1080-60", url: "https://upos-sz-mirrorcosov.bilivideo.com/1080p60.mp4" },
              ],
            },
          },
        ],
      },
    ],
  };
  const webLabelOrder = resultPresentation
    .buildAllQualityOptions(labelFpsMedia.items[0], null, null, prodContext)
    .map((o) => o.variant.id);
  const extLabelOrder = uiTargetHelpers
    .buildSidePanelQualityOptions(labelFpsMedia, labelFpsMedia.items[0], PROD_API_ORIGIN)
    .map((o) => o.variant.id);
  assert.deepEqual(webLabelOrder, ["v-1080-60", "v-1080-plus", "v-1080"]);
  assert.deepEqual(extLabelOrder, ["v-1080-60", "v-1080-plus", "v-1080"]);
  assert.equal(
    extensionDownload.selectVariantByPreference(
      labelFpsMedia.items[0],
      [],
      "best",
      PROD_API_ORIGIN,
    ).variant.id,
    "v-1080-60",
  );
});

test("P2: prefersExtensionDirectAcceleration and resolveAcceleratedExtensionDirectRoutes identify whitelisted slow progressive CDNs cleanly", () => {
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/720p.mp4",
    ),
    true,
  );
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://cn-sh-fx-01.bilivideo.cn/upgcxcode/720p.mp4",
    ),
    true,
  );
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/720p.mp4",
    ),
    true,
  );
  assert.equal(
    mediaKernel.isRefererProtectedMediaRoute(
      "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/720p.mp4",
    ),
    true,
  );
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://bili-edge.akamaized.net/media/720p.mp4",
    ),
    true,
  );
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://edge-mirror.akamaized.net/upgcxcode/123/720p.mp4",
    ),
    true,
  );
  // Generic non-Bilibili *.akamaized.net URLs (e.g. Vimeo / Facebook) must NEVER be misrouted
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://vod-progressive.akamaized.net/exp=123/vimeo.mp4",
    ),
    false,
  );
  assert.equal(
    mediaKernel.isRefererProtectedMediaRoute(
      "https://vod-progressive.akamaized.net/exp=123/vimeo.mp4",
    ),
    false,
  );
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://akamaized.net/upgcxcode/720p.mp4",
    ),
    false,
  );
  assert.equal(
    mediaKernel.resolveAcceleratedExtensionDirectRoutes(
      {
        delivery: {
          kind: "file",
          sources: [
            { id: "v1", url: "https://vod-progressive.akamaized.net/exp=123/vimeo.mp4" },
          ],
        },
      },
      { apiOrigin: PROD_API_ORIGIN },
    ),
    null,
  );
  assert.equal(
    mediaKernel.resolveProtectedExtensionAudioRoutes(
      {
        delivery: {
          kind: "file",
          sources: [
            { id: "a1", url: "https://vod-progressive.akamaized.net/exp=123/audio.m4a" },
          ],
        },
      },
      { apiOrigin: PROD_API_ORIGIN },
    ),
    null,
  );
  // Reject non-slow hosts, http:, credentials, and relay sources
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://sns-video-bd.xhscdn.com/stream/720p.mp4",
    ),
    false,
  );
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "http://upos-sz-mirrorcos.bilivideo.com/720p.mp4",
    ),
    false,
  );
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://user:pass@upos-sz-mirrorcos.bilivideo.com/720p.mp4",
    ),
    false,
  );
  assert.equal(
    mediaKernel.prefersExtensionDirectAcceleration(
      "https://upos-sz-mirrorcos.bilivideo.com/720p.mp4",
      { access: "relay" },
    ),
    false,
  );

  // resolveAcceleratedExtensionDirectRoutes keeps only whitelisted routes and filters out unwhitelisted sources
  const routes = mediaKernel.resolveAcceleratedExtensionDirectRoutes(
    {
      delivery: {
        kind: "file",
        sources: [
          {
            id: "s1",
            url: "https://upos-sz-mirrorcos.bilivideo.com/720p.mp4",
          },
          {
            id: "s2",
            url: "https://upos-hz-mirrorakam.akamaized.net/720p.mp4",
          },
          {
            id: "s3",
            url: "https://evil-unwhitelisted.example/720p.mp4",
          },
        ],
      },
    },
    { apiOrigin: PROD_API_ORIGIN },
  );
  assert.deepEqual(routes, [
    "https://upos-sz-mirrorcos.bilivideo.com/720p.mp4",
    "https://upos-hz-mirrorakam.akamaized.net/720p.mp4",
  ]);

  // Normal fast CDN returns null (no extension hijack)
  assert.equal(
    mediaKernel.resolveAcceleratedExtensionDirectRoutes(
      {
        delivery: {
          kind: "file",
          sources: [
            { id: "s1", url: "https://sns-video-bd.xhscdn.com/stream/1080p.mp4" },
          ],
        },
      },
      { apiOrigin: PROD_API_ORIGIN },
    ),
    null,
  );

  // Route capping (> 8 whitelisted routes) aligns strictly with webExternalBridge MAX=8 across all 3 resolvers
  const tenVideoSources = Array.from({ length: 10 }, (_, idx) => ({
    id: `v-${idx}`,
    url: `https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/v-${idx}.m4s`,
  }));
  const tenAudioSources = Array.from({ length: 10 }, (_, idx) => ({
    id: `a-${idx}`,
    url: `https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/a-${idx}.m4s`,
  }));
  const cappedMux = mediaKernel.resolveWhitelistedExtensionMuxSpec(
    {
      id: "v-10-routes",
      label: "1080p",
      state: "ready",
      metadata: { width: 1920, height: 1080, video_codec: "avc1.640028" },
      delivery: {
        kind: "mux",
        output: { container: "mp4", extension: "mp4" },
        resources: [
          { id: "video", role: "video", delivery: { kind: "file", sources: tenVideoSources } },
          { id: "audio", role: "audio", delivery: { kind: "file", sources: tenAudioSources } },
        ],
      },
    },
    { apiOrigin: PROD_API_ORIGIN },
  );
  assert.ok(cappedMux);
  assert.equal(cappedMux.videoRoutes.length, 8);
  assert.equal(cappedMux.audioRoutes.length, 8);
  assert.equal(cappedMux.videoRoutes[0], tenVideoSources[0].url);
  assert.equal(cappedMux.videoRoutes[7], tenVideoSources[7].url);

  const cappedProtectedAudio = mediaKernel.resolveProtectedExtensionAudioRoutes(
    { delivery: { kind: "file", sources: tenAudioSources } },
    { apiOrigin: PROD_API_ORIGIN },
  );
  assert.ok(cappedProtectedAudio);
  assert.equal(cappedProtectedAudio.length, 8);
  assert.equal(cappedProtectedAudio[7], tenAudioSources[7].url);

  const cappedAccelerated = mediaKernel.resolveAcceleratedExtensionDirectRoutes(
    { delivery: { kind: "file", sources: tenVideoSources } },
    { apiOrigin: PROD_API_ORIGIN },
  );
  assert.ok(cappedAccelerated);
  assert.equal(cappedAccelerated.length, 8);
  assert.equal(cappedAccelerated[7], tenVideoSources[7].url);
});

test("Issue #48 Batch 1: [P1-2] clientSplitMux auto-upgrade, [P1-4]/[P0-1] unified direct delegation traits & capabilityHub, and [P1-5] ugc_season placeholder title & _P<n> dedup", async () => {
  const videoFilenameMod = await vite.ssrLoadModule("/src/utils/videoFilename.ts");

  // 1. [P1-2] shouldAutoUpgradeDefaultVariant upgrades audible 360p to clientSplitMux 4K60/1080p60 when higher resolution
  const yt360 = {
    variant: {
      id: "v-18",
      label: "360p (含音频)",
      state: "ready",
      metadata: { width: 640, height: 360, fps: 30, has_audio: true },
      delivery: { kind: "file", sources: [{ id: "s18", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=18" }] },
    },
    downloadable: true,
    clientSplitMux: false,
  };
  const yt4kSplit = {
    variant: {
      id: "v-315",
      label: "2160p60",
      state: "ready",
      metadata: { width: 3840, height: 2160, fps: 60, has_audio: false },
      delivery: { kind: "file", sources: [{ id: "s315", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=315" }] },
    },
    downloadable: true,
    clientSplitMux: true,
  };
  assert.equal(
    mediaKernel.shouldAutoUpgradeDefaultVariant(yt360, yt4kSplit),
    true,
    "must auto-upgrade 360p default to clientSplitMux 4K60 when YouTube mux pair is ready",
  );
  assert.equal(
    mediaKernel.shouldAutoUpgradeDefaultVariant(yt360, { ...yt4kSplit, clientSplitMux: false }),
    false,
    "must NOT upgrade to silent split track when clientSplitMux is unavailable",
  );
  const progressive4k = {
    variant: {
      id: "v-prog-4k",
      label: "2160p",
      state: "ready",
      metadata: { width: 3840, height: 2160, fps: 30, has_audio: true },
      delivery: { kind: "file", sources: [{ id: "sp4k", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=99" }] },
    },
    downloadable: true,
    clientSplitMux: false,
  };
  const split1080 = {
    variant: {
      id: "v-137",
      label: "1080p",
      state: "ready",
      metadata: { width: 1920, height: 1080, fps: 30, has_audio: false },
      delivery: { kind: "file", sources: [{ id: "s137", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=137" }] },
    },
    downloadable: true,
    clientSplitMux: true,
  };
  assert.equal(
    mediaKernel.shouldAutoUpgradeDefaultVariant(progressive4k, split1080),
    false,
    "must never downgrade a higher-resolution progressive default to a lower-resolution split track",
  );

  // 2. [P1-4] & [P0-1] capabilityHub routes corsBlockedDirect, hasTbvideo, and SW-unavailable whitelisted files to extension_direct
  const extEnv = {
    extensionConnected: true,
    extensionVersion: capabilityHub.LATEST_EXTENSION_VERSION,
    extensionCapabilities: ["dash_mux", "direct_download", "youtube_parse", "youtube_mux"],
    swMultiRangeAvailable: true,
  };
  assert.equal(
    capabilityHub.resolveExecutionPlan(
      { deliveryKind: "file", corsBlockedDirect: true, whitelistedForExtension: true },
      extEnv,
    ).channel,
    "extension_direct",
  );
  assert.equal(
    capabilityHub.resolveExecutionPlan(
      { deliveryKind: "file", hasTbvideo: true, whitelistedForExtension: true },
      extEnv,
    ).channel,
    "extension_direct",
  );
  assert.equal(
    capabilityHub.resolveExecutionPlan(
      { deliveryKind: "file", whitelistedForExtension: true },
      { ...extEnv, swMultiRangeAvailable: false },
    ).channel,
    "extension_direct",
  );
  assert.equal(
    capabilityHub.resolveExecutionPlan(
      { deliveryKind: "file", corsBlockedDirect: true, whitelistedForExtension: false },
      extEnv,
    ).channel,
    "browser_direct",
    "unwhitelisted CORS-blocked domain must NEVER delegate to extension",
  );
  assert.equal(
    capabilityHub.resolveExecutionPlan(
      { deliveryKind: "file", whitelistedForExtension: false },
      { ...extEnv, swMultiRangeAvailable: false },
    ).channel,
    "browser_direct",
    "unwhitelisted domain must NEVER delegate to extension on SW failure",
  );

  // 3. [P1-4] inspectDirectFileExtensionTraits + buildDirectFileRoutesWithTbvideo
  const toutiaoTraits = mediaKernel.inspectDirectFileExtensionTraits({
    routes: ["https://v3-default.toutiaovod.com/abc123/video/tos/cn/stream"],
    context: { apiOrigin: PROD_API_ORIGIN },
  });
  assert.equal(toutiaoTraits.corsBlockedDirect, true);
  assert.equal(toutiaoTraits.whitelistedForExtension, true);
  assert.equal(toutiaoTraits.wantsProactiveExtensionDirect, true);

  const tbItem = {
    type: "video",
    tbvideo: {
      platform: "pipigx",
      pid: "1",
      vid: "2",
      sources: { s1: "https://tbvideo.ixiaochuan.cn/clip-candidate.mp4" },
    },
  };
  const tbRoutes = mediaKernel.buildDirectFileRoutesWithTbvideo(
    ["https://media.ippzone.com/clip-primary.mp4"],
    tbItem,
    "s1",
  );
  assert.deepEqual(tbRoutes, [
    "https://media.ippzone.com/clip-primary.mp4",
    "https://tbvideo.ixiaochuan.cn/clip-candidate.mp4",
  ]);
  const tbTraits = mediaKernel.inspectDirectFileExtensionTraits({
    routes: tbRoutes,
    item: tbItem,
    context: { apiOrigin: PROD_API_ORIGIN },
  });
  assert.equal(tbTraits.hasTbvideo, true);
  assert.equal(tbTraits.wantsProactiveExtensionDirect, true);
  assert.equal(tbTraits.whitelistedRoutes.length, 2);

  // 4. [P1-5] Placeholder part title detection, ugc_season single-P title resolution, and _P<n> idempotent dedup
  for (const ph of ["P1", "p01", "P12", "第1集", "第 2 话", "3期", "序列 01", "序列02", ""]) {
    assert.equal(mediaKernel.isPlaceholderPartTitle(ph), true, `expected placeholder: ${ph}`);
  }
  for (const real of ["P1 开场介绍", "真实教程标题", "Episode 1 Overview", "第1集：架构拆解"]) {
    assert.equal(mediaKernel.isPlaceholderPartTitle(real), false, `expected real title: ${real}`);
  }
  assert.equal(
    mediaKernel.resolvePreferredMediaTitle({
      isSingleItem: false,
      itemCount: 1,
      workTitle: "【合集】Go 并发原理全解析",
      itemTitle: "P1",
    }),
    "【合集】Go 并发原理全解析",
  );
  assert.equal(
    mediaKernel.resolvePreferredMediaTitle({
      isSingleItem: false,
      itemCount: 5,
      workTitle: "【合集】Go 并发原理全解析",
      itemTitle: "P1",
    }),
    "【合集】Go 并发原理全解析",
  );
  assert.equal(
    mediaKernel.resolvePreferredMediaTitle({
      isSingleItem: false,
      itemCount: 5,
      workTitle: "【合集】Go 并发原理全解析",
      itemTitle: "第二讲：Channel 源码",
    }),
    "第二讲：Channel 源码",
  );
  assert.equal(
    videoFilenameMod.buildMediaFilename({ title: "P1", index: 1, total: 2, fallback: "bili_1", extension: "mp4" }),
    "P1.mp4",
    "must never produce P1_P1.mp4",
  );
  assert.equal(
    videoFilenameMod.buildMediaFilename({ title: "合集视频_P1", index: 1, total: 3, fallback: "bili_2", extension: "mp4" }),
    "合集视频_P1.mp4",
    "must deduplicate trailing _P1 idempotently",
  );
  assert.equal(
    videoFilenameMod.buildMediaFilename({ title: "我的MVP1", index: 1, total: 3, fallback: "bili_3", extension: "mp4" }),
    "我的MVP1_P1.mp4",
    "must not strip non-boundary P1 suffix inside word",
  );
});

test("Architecture Boundary Gate: static import direction & planning host-purity negative checks", () => {
  const withTempFrontend = (files, fn) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dokitool-arch-gate-"));
    try {
      const writeRel = (rel, content) => {
        const abs = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
      };
      writeRel("src/style.css", "@media (forced-colors: active) { .btn { border: 1px solid ButtonText; } }\n");
      writeRel("src/assets/design-system.css", "@media (forced-colors: active) { .ux-btn-primary { border: 1px solid ButtonText; } }\n");
      for (const [rel, content] of Object.entries(files)) {
        writeRel(rel, content);
      }
      fn(tmpRoot);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };

  // 1) Clean fixture (including commented-out forbidden import) must pass cleanly
  withTempFrontend(
    {
      "src/extension/planning/cleanPlan.ts":
        "// import { x } from \"../opfsStreamTransfer\";\nexport const ok = 1;\n",
      "src/extension/bg/cleanBg.ts":
        "// import { buildEnqueueItemsForMedia } from \"../extensionDownload\";\nimport { ok } from \"../planning/cleanPlan\";\nexport const v = ok;\n",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot, legacyRatchets: {} });
      assert.equal(res.passed, true, `unexpected violations: ${res.violations.join("\n")}`);
      assert.equal(res.importDirectionFilesChecked, 2);
    },
  );

  // 2) bg/** -> ../extensionDownload (static & dynamic) must fail
  withTempFrontend(
    {
      "src/extension/bg/badStatic.ts":
        "import { buildEnqueueItemsForMedia } from \"../extensionDownload\";\nexport const fn = buildEnqueueItemsForMedia;\n",
      "src/extension/bg/badDynamic.ts":
        "export async function load() { return import(\"../extensionDownload\"); }\n",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot, legacyRatchets: {} });
      assert.equal(res.passed, false);
      assert.ok(res.violations.some((v) => v.includes("[import-direction]") && v.includes("badStatic.ts")));
      assert.ok(res.violations.some((v) => v.includes("[import-direction]") && v.includes("badDynamic.ts")));
    },
  );

  // 3) planning/** -> opfsStreamTransfer / jszip / bg/** / host side-effect globals must fail
  withTempFrontend(
    {
      "src/extension/planning/badOpfs.ts":
        "import { whitelistedFetch } from \"../opfsStreamTransfer\";\nexport const f = whitelistedFetch;\n",
      "src/extension/planning/badZip.ts":
        "import JSZip from \"jszip\";\nexport const z = JSZip;\n",
      "src/extension/planning/badBg.ts":
        "export { createSpecRefresher } from \"../bg/specRefresher\";\n",
      "src/extension/planning/badHost.ts":
        "export function peek() { return [chrome.runtime, navigator.storage, navigator.locks]; }\n",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot, legacyRatchets: {} });
      assert.equal(res.passed, false);
      assert.ok(res.violations.some((v) => v.includes("[import-direction]") && v.includes("badOpfs.ts")));
      assert.ok(res.violations.some((v) => v.includes("[import-direction]") && v.includes("badZip.ts")));
      assert.ok(res.violations.some((v) => v.includes("[import-direction]") && v.includes("badBg.ts")));
      assert.ok(res.violations.some((v) => v.includes("[planning-host-side-effect]") && v.includes("chrome-api")));
      assert.ok(res.violations.some((v) => v.includes("[planning-host-side-effect]") && v.includes("navigator-storage")));
      assert.ok(res.violations.some((v) => v.includes("[planning-host-side-effect]") && v.includes("navigator-locks")));
    },
  );

  // 4) Pure SFC view models (monitorViewModel.ts, sidePanelResultModel.ts) must reject .vue/vue/side-effect imports and browser globals
  withTempFrontend(
    {
      "src/monitor/monitorViewModel.ts":
        "import { computed } from \"vue\";\nimport MonitorApp from \"./MonitorApp.vue\";\nexport const bad = () => [computed, MonitorApp, window.location, document.body, fetch(\"/api\"), localStorage.getItem(\"k\")];\n",
      "src/extension/sidePanelResultModel.ts":
        "import SidePanelResult from \"./components/SidePanelResult.vue\";\nimport { buildEnqueueItemsForMedia } from \"./extensionDownload\";\nimport { ensureOffscreen } from \"./offscreen\";\nexport const bad = () => [SidePanelResult, buildEnqueueItemsForMedia, ensureOffscreen, chrome.runtime, navigator.storage];\n",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot, legacyRatchets: {} });
      assert.equal(res.passed, false);
      assert.ok(res.violations.some((v) => v.includes("[view-model-import-direction]") && v.includes("monitorViewModel.ts") && v.includes("\"vue\"")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-import-direction]") && v.includes("MonitorApp.vue")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-import-direction]") && v.includes("SidePanelResult.vue")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-import-direction]") && v.includes("extensionDownload")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-import-direction]") && v.includes("offscreen")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-host-side-effect]") && v.includes("window-global")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-host-side-effect]") && v.includes("document-global")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-host-side-effect]") && v.includes("fetch-call")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-host-side-effect]") && v.includes("web-storage")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-host-side-effect]") && v.includes("chrome-api")));
      assert.ok(res.violations.some((v) => v.includes("[view-model-host-side-effect]") && v.includes("navigator-storage")));
    },
  );

  // 5) A1-1 boundary gap regressions: camelCase *Platform.value, extension/planning/** platform literals, and extension tbvideo literals
  withTempFrontend(
    {
      "src/composables/badCamelPlatform.ts":
        "export const bad = (currentPlatform: { value: string }) => currentPlatform.value === \"youtube\" || currentPlatform.value === \"tiktok\";\n",
      "src/extension/planning/badPlanningPlatform.ts":
        "export const bad = (platform: string) => platform === \"zuiyou\" || platform === \"pipigx\";\n",
      "src/extension/bg/badBgTbvideo.ts":
        "export const bad = (freshMedia: { platform: string }) => freshMedia.platform === \"pipigx\";\n",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot, legacyRatchets: {} });
      assert.equal(res.passed, false);
      assert.ok(
        res.violations.some(
          (v) => v.includes("[platform-equality-branch]") && v.includes("badCamelPlatform.ts"),
        ),
      );
      assert.ok(
        res.violations.some(
          (v) => v.includes("[platform-equality-branch]") && v.includes("badPlanningPlatform.ts"),
        ),
      );
      assert.ok(
        res.violations.some(
          (v) => v.includes("[extension-tbvideo-hardcode]") && v.includes("badBgTbvideo.ts"),
        ),
      );
    },
  );

  // 6) Vue <style scoped> :global(.dark) truncation gate & dist bare .dark visual-property gate
  withTempFrontend(
    {
      "src/components/BadScopedDark.vue":
        "<template><div class=\"box\" /></template>\n<style scoped>\n:global(.dark) .box { background-color: #f43f5e; }\n:global(.dark) > .child { color: #fff; }\n</style>\n",
      "src/components/GoodScopedDark.vue":
        "<template><div class=\"box\" /></template>\n<style scoped>\n/* :global(.dark) .commented { color: red; } */\n.dark .box { background-color: #1e293b; }\n</style>\n",
      "dist/assets/bad-theme.css":
        ".dark{--color-page:#020617}html.dark{background-color:#0f172a;color-scheme:dark}.dark{background-color:#f43f5e}@media (min-width:1px){.other,.dark{box-shadow:0 0 10px #000;border-color:#a16207}}.dark .ok[data-v-1]{color:#fff}",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot, checkDist: true });
      assert.equal(res.passed, false);
      const scopedHits = res.violations.filter((v) => v.includes("[css-scoped-global-truncation]"));
      assert.equal(scopedHits.length, 2, `expected 2 scoped truncation violations, got: ${scopedHits.join("\n")}`);
      assert.ok(scopedHits.every((v) => v.includes("BadScopedDark.vue")));
      const distHits = res.violations.filter((v) => v.includes("[css-bare-dark-visual-rule]"));
      assert.equal(distHits.length, 2, `expected 2 bare .dark dist violations, got: ${distHits.join("\n")}`);
      assert.ok(distHits.some((v) => v.includes("background-color")));
      assert.ok(distHits.some((v) => v.includes("box-shadow") && v.includes("border-color")));
    },
  );

  withTempFrontend(
    {
      "src/components/CleanScopedDark.vue":
        "<template><div class=\"box\" /></template>\n<style scoped>\n.dark .box { background: #1e293b; color: #f8fafc; }\n</style>\n",
      "dist/assets/clean-theme.css":
        ".dark{--color-page:#020617;--scrollbar-root-track:#0f172a}html.dark{background-color:#0f172a;color-scheme:dark}.dark .box[data-v-123]{background:#1e293b;color:#f8fafc}",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot, checkDist: true });
      assert.equal(res.passed, true, `unexpected violations: ${res.violations.join("\n")}`);
    },
  );
});

test("Theme switching CSS invariants: opaque html root, variable-driven root scrollbar, and zero layout-shift controls", () => {
  const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const designCss = fs.readFileSync(path.join(frontendRoot, "src/assets/design-system.css"), "utf8");
  const styleCss = fs.readFileSync(path.join(frontendRoot, "src/style.css"), "utf8");
  const headerVue = fs.readFileSync(path.join(frontendRoot, "src/components/HeaderNav.vue"), "utf8");
  const heroVue = fs.readFileSync(path.join(frontendRoot, "src/components/HeroSection.vue"), "utf8");
  const monitorCss = fs.readFileSync(path.join(frontendRoot, "src/monitor/monitor.css"), "utf8");

  // 1) Opaque html / html.dark root backgrounds + color-scheme, no transition on html
  const htmlBlock = designCss.match(/\bhtml\s*\{([^}]*)\}/);
  assert.ok(htmlBlock, "design-system.css must define html rule");
  assert.match(htmlBlock[1], /background-color\s*:\s*#ffffff\b/i);
  assert.match(htmlBlock[1], /color-scheme\s*:\s*light\b/i);
  assert.doesNotMatch(htmlBlock[1], /\btransition\b/i);

  const htmlDarkBlock = designCss.match(/\bhtml\.dark\s*\{([^}]*)\}/);
  assert.ok(htmlDarkBlock, "design-system.css must define html.dark rule");
  assert.match(htmlDarkBlock[1], /background-color\s*:\s*#0f172a\b/i);
  assert.match(htmlDarkBlock[1], /color-scheme\s*:\s*dark\b/i);
  assert.doesNotMatch(htmlDarkBlock[1], /\btransition\b/i);

  // 2) Variable-driven scrollbar + opaque root viewport scrollbar (no broken `.dark ::-webkit-scrollbar-thumb`)
  assert.match(designCss, /--scrollbar-track\s*:/);
  assert.match(designCss, /--scrollbar-thumb\s*:/);
  assert.match(designCss, /--scrollbar-thumb-hover\s*:/);
  assert.match(designCss, /--scrollbar-root-track\s*:\s*#ffffff\b/i);
  assert.match(designCss, /--scrollbar-root-track\s*:\s*#0f172a\b/i);
  assert.match(designCss, /html::-webkit-scrollbar-track\s*\{[^}]*var\(--scrollbar-root-track\)/);
  assert.match(designCss, /html::-webkit-scrollbar-thumb\s*\{[^}]*var\(--scrollbar-root-thumb\)/);
  assert.doesNotMatch(designCss, /\.dark\s+::-webkit-scrollbar-thumb/);

  // 3) No duplicate global .platform-card rule in style.css
  assert.doesNotMatch(styleCss, /\.platform-card\s*\{/);

  // 4) HeaderNav fixed-dimension icon buttons & no invalid sm:h-18
  assert.doesNotMatch(headerVue, /\bsm:h-18\b/);
  const fixedHeaderBtns = headerVue.match(/w-9 h-9 inline-flex items-center justify-center shrink-0/g) || [];
  assert.equal(fixedHeaderBtns.length, 3, "HeaderNav feedback, theme toggle, and mobile menu buttons must all use fixed square w-9 h-9 flex boxes");

  // 5) HeroSection parse button icon has fixed-width w-4 box
  assert.match(heroVue, /inline-flex items-center justify-center w-4 shrink-0/);

  // 6) Monitor theme button has stable min-width + centered layout
  const monThemeBlock = monitorCss.match(/\.mon-theme-btn\s*\{([^}]*)\}/);
  assert.ok(monThemeBlock, "monitor.css must define .mon-theme-btn");
  assert.match(monThemeBlock[1], /justify-content\s*:\s*center\b/);
  assert.match(monThemeBlock[1], /min-width\s*:\s*\d+px\b/);

  // 7) Atomic theme switching suppresses transitions cleanly (no 300ms body transition lag or rapid-toggle strobe)
  assert.doesNotMatch(styleCss, /^body,\s*\n?\.theme-colors\s*\{/m, "body must not lag behind html with a 300ms theme transition");
  assert.match(styleCss, /html\.theme-switching[\s\S]*transition\s*:\s*none\s*!important/);
  assert.match(monitorCss, /html\.theme-switching[\s\S]*transition\s*:\s*none\s*!important/);
  const appVue = fs.readFileSync(path.join(frontendRoot, "src/App.vue"), "utf8");
  assert.match(appVue, /classList\?\.add\?\.\(["']theme-switching["']\)/);

  // 8) Light-mode sun icon uses crisp 24x24 solid-core + detached rays (not gear-like hollow FA6 sun)
  const iconPathsTs = fs.readFileSync(path.join(frontendRoot, "src/utils/iconPaths.ts"), "utf8");
  assert.match(iconPathsTs, /"sun":\s*\{\s*"viewBox":\s*"0 0 24 24"/);
  assert.doesNotMatch(iconPathsTs, /M361\.5 1\.2c5 2\.1/);

  // 9) Locale switch (zh-CN <-> en) stability invariants in HeaderNav, HeroSection, and TutorialSection
  assert.match(headerVue, /lg:grid-cols-\[1fr_auto_1fr\]/);
  assert.match(headerVue, /nav-link-stable/);
  assert.match(headerVue, /min-w-\[8rem\]/);
  assert.match(heroVue, /sm:min-h-\[3\.5rem\]/);
  assert.match(heroVue, /sm:min-w-\[11rem\]/);
  const tutorialVue = fs.readFileSync(path.join(frontendRoot, "src/components/TutorialSection.vue"), "utf8");
  assert.match(tutorialVue, /md:min-h-\[3\.75rem\]/);
});

test("PR 2 Architecture Health: zero-cycle src/extension DFS gate, host-purity on uiTargetHelpers/targetContext, and cross-module drift fixes", async () => {
  const withTempFrontend = (files, fn) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dokitool-cycle-gate-"));
    try {
      const writeRel = (rel, content) => {
        const abs = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
      };
      writeRel("src/style.css", "@media (forced-colors: active) { .btn { border: 1px solid ButtonText; } }\n");
      writeRel("src/assets/design-system.css", "@media (forced-colors: active) { .ux-btn-primary { border: 1px solid ButtonText; } }\n");
      for (const [rel, content] of Object.entries(files)) {
        writeRel(rel, content);
      }
      fn(tmpRoot);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };

  // 1) Circular import inside src/extension/** fails [extension-import-cycle]
  withTempFrontend(
    {
      "src/extension/alpha.ts": "import { b } from \"./beta\";\nexport const a = () => b;\n",
      "src/extension/beta.ts": "import { a } from \"./alpha\";\nexport const b = () => a;\n",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot });
      assert.equal(res.passed, false);
      assert.ok(
        res.violations.some((v) => v.includes("[extension-import-cycle]") && v.includes("extension/alpha -> extension/beta -> extension/alpha")),
        `expected extension cycle violation, got: ${res.violations.join("\n")}`,
      );
    },
  );

  // 2) Host-purity & direction checks on uiTargetHelpers / targetContext / bg / planning
  withTempFrontend(
    {
      "src/extension/uiTargetHelpers.ts":
        "import { openSafeHttpTab } from \"./sidePanelHost\";\nexport { buildSpecFromOption } from \"./targetSpecBuilder\";\nexport const leak = () => [openSafeHttpTab, window.location, chrome.tabs];\n",
      "src/extension/targetContext.ts":
        "import { x } from \"../components/result/resultI18n\";\nexport const bad = () => [x, document.body];\n",
      "src/extension/bg/badHostImport.ts":
        "import { openSafeHttpTab } from \"../sidePanelHost\";\nexport const f = openSafeHttpTab;\n",
      "src/extension/planning/badHelperImport.ts":
        "import { buildSidePanelQualityOptions } from \"../uiTargetHelpers\";\nexport const f = buildSidePanelQualityOptions;\n",
    },
    (tmpRoot) => {
      const res = runArchitectureBoundaryCheck({ frontendRoot: tmpRoot });
      assert.equal(res.passed, false);
      assert.ok(res.violations.some((v) => v.includes("[extension-helper-import-direction]") && v.includes("sidePanelHost")));
      assert.ok(res.violations.some((v) => v.includes("[extension-helper-import-direction]") && v.includes("targetSpecBuilder")));
      assert.ok(res.violations.some((v) => v.includes("[extension-helper-host-side-effect]") && v.includes("window-global")));
      assert.ok(res.violations.some((v) => v.includes("[extension-helper-host-side-effect]") && v.includes("chrome-api")));
      assert.ok(res.violations.some((v) => v.includes("[extension-helper-import-direction]") && v.includes("targetContext.ts")));
      assert.ok(res.violations.some((v) => v.includes("[import-direction]") && v.includes("badHostImport.ts")));
      assert.ok(res.violations.some((v) => v.includes("[import-direction]") && v.includes("badHelperImport.ts")));
    },
  );

  // 3) Drift 1: Adaptive HLS delivery.selection.{video_representation_id, audio_representation_id} preserved across targetSpecBuilder, enqueuePlanBuilder, and specRefresher
  const [targetSpecBuilder, enqueuePlanBuilder, variantSelection, sidePanelResultModel, specRefresherMod] =
    await Promise.all([
      vite.ssrLoadModule("/src/extension/targetSpecBuilder.ts"),
      vite.ssrLoadModule("/src/extension/planning/enqueuePlanBuilder.ts"),
      vite.ssrLoadModule("/src/extension/planning/variantSelection.ts"),
      vite.ssrLoadModule("/src/extension/sidePanelResultModel.ts"),
      vite.ssrLoadModule("/src/extension/bg/specRefresher.ts"),
    ]);

  const adaptiveHlsMedia = {
    platform: "pinterest",
    content_id: "pin-sel-1",
    title: "Adaptive Selection Parity",
    source_url: "https://www.pinterest.com/pin/123456/",
    default_item_id: "item-1",
    items: [
      {
        id: "item-1",
        index: 1,
        type: "video",
        state: "ready",
        default: { variant_id: "hls-720" },
        variants: [
          {
            id: "hls-720",
            state: "ready",
            label: "720p HLS",
            metadata: {
              extension: "mp4",
              mime_type: "video/mp4",
              height: 720,
              bitrate_bps: 1_800_000,
              has_audio: true,
            },
            delivery: {
              kind: "hls",
              scope: "adaptive",
              selection: {
                video_representation_id: "vid-720-avc",
                audio_representation_id: "aud-aac-en",
              },
              sources: [
                {
                  id: "s1",
                  url: "https://v1.pinimg.com/videos/iht/hls/demo/master.m3u8",
                  availability: "available",
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const spOpts = uiTargetHelpers.buildSidePanelQualityOptions(
    adaptiveHlsMedia,
    adaptiveHlsMedia.items[0],
    PROD_API_ORIGIN,
  );
  const builtSingle = targetSpecBuilder.buildSingleDownloadEnqueueItem({
    media: adaptiveHlsMedia,
    item: adaptiveHlsMedia.items[0],
    option: spOpts[0],
    settings: { apiBaseUrl: PROD_API_ORIGIN, subfolderPrefix: "" },
  });
  assert.equal(builtSingle.spec.kind, "hls");
  assert.equal(builtSingle.spec.hlsOptions?.videoRepresentationId, "vid-720-avc");
  assert.equal(builtSingle.spec.hlsOptions?.audioRepresentationId, "aud-aac-en");

  const planned = enqueuePlanBuilder.buildEnqueueItemsForMedia(adaptiveHlsMedia, {
    apiOrigin: PROD_API_ORIGIN,
  });
  assert.equal(planned.length, 1);
  assert.equal(planned[0].spec.hlsOptions?.videoRepresentationId, "vid-720-avc");
  assert.equal(planned[0].spec.hlsOptions?.audioRepresentationId, "aud-aac-en");

  const refresher = specRefresherMod.createSpecRefresher({
    parseSupportedUrlInternal: async () => ({
      ...adaptiveHlsMedia,
      items: [
        {
          ...adaptiveHlsMedia.items[0],
          variants: [
            {
              ...adaptiveHlsMedia.items[0].variants[0],
              delivery: {
                ...adaptiveHlsMedia.items[0].variants[0].delivery,
                selection: {
                  video_representation_id: "vid-720-avc-v2",
                  audio_representation_id: "aud-aac-en-v2",
                },
              },
            },
          ],
        },
      ],
    }),
    resolveLazyItemInternal: async () => {
      throw new Error("unexpected resolve");
    },
    nowFn: () => Date.now(),
  });
  const refreshedHls = await refresher.refreshSpecFromContext(builtSingle.spec, {
    apiBaseUrl: PROD_API_ORIGIN,
    bearerToken: "",
    qualityPreference: "best",
    batchSaveMode: "subfolder",
    subfolderPrefix: "",
    autoFollowTab: true,
    useSaveFilePicker: false,
    theme: "system",
    locale: "zh-CN",
  });
  assert.equal(refreshedHls.hlsOptions?.videoRepresentationId, "vid-720-avc-v2");
  assert.equal(refreshedHls.hlsOptions?.audioRepresentationId, "aud-aac-en-v2");

  // 3b) Refresh MUST clear stale videoRepresentationId/audioRepresentationId when the
  // refreshed variant omits selection (or drops audio_representation_id), and strip
  // hlsOptions.mode="adaptive" if the refreshed variant downgrades to scope="single".
  const refresherWithoutSel = specRefresherMod.createSpecRefresher({
    parseSupportedUrlInternal: async () => ({
      ...adaptiveHlsMedia,
      items: [
        {
          ...adaptiveHlsMedia.items[0],
          variants: [
            {
              ...adaptiveHlsMedia.items[0].variants[0],
              metadata: {
                ...adaptiveHlsMedia.items[0].variants[0].metadata,
                height: 1080,
                bitrate_bps: 3_200_000,
              },
              delivery: {
                kind: "hls",
                scope: "adaptive",
                sources: [
                  { id: "s1", url: "https://video.twimg.com/ext_tw_video/1/pu/pl/fresh.m3u8" },
                ],
              },
            },
          ],
        },
      ],
    }),
    resolveLazyItemInternal: async () => {
      throw new Error("unexpected resolve");
    },
    nowFn: () => Date.now(),
  });
  const refreshedCleared = await refresherWithoutSel.refreshSpecFromContext(builtSingle.spec, {
    apiBaseUrl: PROD_API_ORIGIN,
    bearerToken: "",
    qualityPreference: "best",
    batchSaveMode: "subfolder",
    subfolderPrefix: "",
    autoFollowTab: true,
    useSaveFilePicker: false,
    theme: "system",
    locale: "zh-CN",
  });
  assert.equal(refreshedCleared.hlsOptions?.mode, "adaptive");
  assert.equal(refreshedCleared.hlsOptions?.videoRepresentationId, undefined);
  assert.equal(refreshedCleared.hlsOptions?.audioRepresentationId, undefined);
  assert.equal(refreshedCleared.hlsOptions?.preferredHeight, 1080);
  assert.equal(refreshedCleared.hlsOptions?.preferredBitrate, 3_200_000);

  const refresherSingleScope = specRefresherMod.createSpecRefresher({
    parseSupportedUrlInternal: async () => ({
      ...adaptiveHlsMedia,
      items: [
        {
          ...adaptiveHlsMedia.items[0],
          variants: [
            {
              ...adaptiveHlsMedia.items[0].variants[0],
              delivery: {
                kind: "hls",
                scope: "single",
                sources: [
                  { id: "s1", url: "https://video.twimg.com/ext_tw_video/1/pu/pl/single.m3u8" },
                ],
              },
            },
          ],
        },
      ],
    }),
    resolveLazyItemInternal: async () => {
      throw new Error("unexpected resolve");
    },
    nowFn: () => Date.now(),
  });
  const refreshedSingle = await refresherSingleScope.refreshSpecFromContext(builtSingle.spec, {
    apiBaseUrl: PROD_API_ORIGIN,
    bearerToken: "",
    qualityPreference: "best",
    batchSaveMode: "subfolder",
    subfolderPrefix: "",
    autoFollowTab: true,
    useSaveFilePicker: false,
    theme: "system",
    locale: "zh-CN",
  });
  assert.equal(refreshedSingle.kind, "hls");
  assert.equal(refreshedSingle.hlsOptions, undefined);

  // 3c) Explicit contract verification of best-effort representation preference semantics
  // in selectAdaptiveHlsTracks:
  // - Exact demuxer track.id match wins when present (e.g. "2")
  // - Upstream extractor IDs (e.g. X's "hls-1080" / "hls-audio-128000-Audio") that do not
  //   equal Mediabunny's sequential numeric track.id ("1", "2") deterministically fall back
  //   to preferredHeight/preferredBitrate + audio disposition/bitrate instead of breaking X HLS.
  const hlsMuxMod = await import("../src/extension/hlsMuxDownload.ts");
  const mockAudioLow = {
    id: 10,
    getCodec: async () => "aac",
    getBitrate: async () => 64_000,
    getDisposition: async () => ({ default: false }),
  };
  const mockAudioMain = {
    id: 11,
    getCodec: async () => "aac",
    getBitrate: async () => 128_000,
    getDisposition: async () => ({ default: true }),
  };
  const mockVideo720 = {
    id: 1,
    getCodec: async () => "avc",
    getDisplayWidth: async () => 1280,
    getDisplayHeight: async () => 720,
    getBitrate: async () => 1_500_000,
    getPairableAudioTracks: async () => [mockAudioLow, mockAudioMain],
  };
  const mockVideo1080 = {
    id: 2,
    getCodec: async () => "avc",
    getDisplayWidth: async () => 1920,
    getDisplayHeight: async () => 1080,
    getBitrate: async () => 3_500_000,
    getPairableAudioTracks: async () => [mockAudioLow, mockAudioMain],
  };
  const exactTrackMatch = await hlsMuxMod.selectAdaptiveHlsTracks({
    videoTracks: [mockVideo720, mockVideo1080],
    audioTracks: [mockAudioLow, mockAudioMain],
    supportedVideoCodecs: new Set(["avc"]),
    supportedAudioCodecs: new Set(["aac"]),
    hlsOptions: {
      mode: "adaptive",
      videoRepresentationId: "1",
      audioRepresentationId: "10",
      preferredHeight: 1080,
    },
  });
  assert.equal(exactTrackMatch.videoTrack?.id, 1);
  assert.equal(exactTrackMatch.audioTrack?.id, 10);

  const upstreamHintFallback = await hlsMuxMod.selectAdaptiveHlsTracks({
    videoTracks: [mockVideo720, mockVideo1080],
    audioTracks: [mockAudioLow, mockAudioMain],
    supportedVideoCodecs: new Set(["avc"]),
    supportedAudioCodecs: new Set(["aac"]),
    hlsOptions: {
      mode: "adaptive",
      videoRepresentationId: "hls-720-upstream",
      audioRepresentationId: "hls-audio-128000-Audio",
      preferredHeight: 720,
      preferredBitrate: 1_500_000,
    },
  });
  assert.equal(
    upstreamHintFallback.videoTrack?.id,
    1,
    "Unmatched upstream extractor representation ID must deterministically fall back to preferredHeight/preferredBitrate (720p)",
  );
  assert.equal(
    upstreamHintFallback.audioTrack?.id,
    11,
    "Unmatched upstream audio representation ID must deterministically fall back to default/highest-bitrate pairable audio",
  );

  // 4) Drift 2: mux-audio- scoping honors isAttachmentScopedToItem in both uiTargetHelpers & planning/variantSelection
  assert.equal(
    uiTargetHelpers.isAttachmentApplicableToItem({ id: "mux-audio-p1" }, { id: "item-p1" }),
    true,
  );
  assert.equal(
    uiTargetHelpers.isAttachmentApplicableToItem({ id: "mux-audio-p2" }, { id: "item-p1" }),
    false,
  );
  const splitAudioItem = {
    id: "item-p1",
    index: 1,
    type: "video",
    state: "ready",
    variants: [],
  };
  const scopedAudioPlan = variantSelection.selectVariantByPreference(
    splitAudioItem,
    [
      {
        id: "mux-audio-p2",
        role: "background_audio",
        resource: {
          id: "a-p2",
          role: "audio",
          metadata: { extension: "m4a", mime_type: "audio/mp4", bitrate_bps: 320_000, has_audio: true },
          delivery: { kind: "file", sources: [{ id: "s2", url: "https://upos-sz-mirrorcos.bilivideo.com/p2.m4a" }] },
        },
      },
      {
        id: "mux-audio-p1",
        role: "background_audio",
        resource: {
          id: "a-p1",
          role: "audio",
          metadata: { extension: "m4a", mime_type: "audio/mp4", bitrate_bps: 128_000, has_audio: true },
          delivery: { kind: "file", sources: [{ id: "s1", url: "https://upos-sz-mirrorcos.bilivideo.com/p1.m4a" }] },
        },
      },
    ],
    "audio",
    PROD_API_ORIGIN,
  );
  assert.equal(scopedAudioPlan?.attachmentId, "mux-audio-p1");

  // 5) Drift 3: sidePanelResultModel.selectDefaultQualityCandidate prioritizes effectiveHasAudio on >1080p fallback
  const makeAbove1080Opt = (id, shortEdge, effectiveHasAudio) => ({
    key: id,
    kind: "variant",
    variant: { id, state: "ready", metadata: { height: shortEdge, has_audio: effectiveHasAudio }, delivery: { kind: "file", sources: [] } },
    shortEdge,
    height: shortEdge,
    fps: 30,
    bitrateBps: 5_000_000,
    sizeBytes: 10_000_000,
    resolvedExt: "mp4",
    isAudioOnly: false,
    effectiveHasAudio,
    downloadable: true,
    deliveryMode: "opfs",
    directUrl: `https://cdn.example.com/${id}.mp4`,
    copyUrl: `https://cdn.example.com/${id}.mp4`,
    routes: [`https://cdn.example.com/${id}.mp4`],
  });
  const silent1440 = makeAbove1080Opt("v-1440-silent", 1440, false);
  const audible2160 = makeAbove1080Opt("v-2160-audible", 2160, true);
  const pickedModel = sidePanelResultModel.selectDefaultQualityCandidate(
    [silent1440, audible2160],
    null,
    "1080p",
  );
  assert.equal(
    pickedModel?.key,
    "v-2160-audible",
    "1080p preference with only >1080p options must prefer audible stream over silent lower-height stream",
  );
});
