import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { shouldAutoUpgradeDefaultVariant } from "../src/core/media/variantDefaultUpgrade.ts";
import { LATEST_EXTENSION_VERSION } from "../src/core/extensionRelease.ts";
import { probeAndOrderSources } from "../src/downloads/routeProbe.ts";
import { createApiClient } from "../src/extension/bg/apiClient.ts";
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

test("shouldAutoUpgradeDefaultVariant upgrades same-tier codec (H.264 > HEVC > AV1) and higher bitrate while preserving untagged defaults", () => {
  const hevc4k = makeProgressiveVariant("v-hevc", 3840, 2160, "hevc", 12_000_000);
  const h2644k = makeProgressiveVariant("v-h264", 3840, 2160, "h264", 10_000_000);
  const av14k = makeProgressiveVariant("v-av1", 3840, 2160, "av1", 15_000_000);
  const h2644kHighBitrate = makeProgressiveVariant("v-h264-hi", 3840, 2160, "h264", 18_000_000);
  const untagged4k = makeProgressiveVariant("v-untagged", 3840, 2160, "", 0);

  assert.equal(shouldAutoUpgradeDefaultVariant(hevc4k, h2644k), true);
  assert.equal(shouldAutoUpgradeDefaultVariant(h2644k, hevc4k), false);
  assert.equal(shouldAutoUpgradeDefaultVariant(av14k, hevc4k), true);
  assert.equal(shouldAutoUpgradeDefaultVariant(h2644k, h2644kHighBitrate), true);
  assert.equal(shouldAutoUpgradeDefaultVariant(h2644kHighBitrate, h2644k), false);
  // Untagged default must not be spuriously overridden when bitrate/codec are absent
  assert.equal(shouldAutoUpgradeDefaultVariant(untagged4k, h2644k), false);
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
  assert.ok(
    upgradeHtml.includes(`download="dokitool-chrome-extension-v${LATEST_EXTENSION_VERSION}.zip"`),
    "expected versioned ZIP download filename attribute",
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
