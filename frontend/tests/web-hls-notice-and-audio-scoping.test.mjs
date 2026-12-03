import test from "node:test";
import assert from "node:assert/strict";
import * as vue from "vue";
import { renderToString } from "vue/server-renderer";
import { loadSfc } from "./helpers/loadSfc.mjs";
import {
  formatPreActionNoticeMessage,
  resolveExecutionPlan,
} from "../src/core/media/executionPlanner.ts";
import { isAttachmentScopedToItem } from "../src/core/media/index.ts";
import { useVideoSelection } from "../src/composables/useVideoSelection.ts";
import "../src/utils/extendedIconPaths.ts";

const { createSSRApp, h, reactive } = vue;
const CJK_RE = /[\u4e00-\u9fff]/;

test("formatPreActionNoticeMessage distinguishes whitelisted vs non-whitelisted HLS streams in ZH and EN without misleading extension CTA", () => {
  const nonWhitelistedZhConnected = formatPreActionNoticeMessage(
    "hls_browser_cors_notice",
    "zh-CN",
    { isExtensionConnected: true, whitelistedForExtension: false },
  );
  const nonWhitelistedZhDisconnected = formatPreActionNoticeMessage(
    "hls_browser_cors_notice",
    "zh-CN",
    { isExtensionConnected: false, whitelistedForExtension: false },
  );
  assert.equal(nonWhitelistedZhConnected, nonWhitelistedZhDisconnected);
  assert.match(nonWhitelistedZhConnected, /不在扩展白名单内/);
  assert.doesNotMatch(nonWhitelistedZhConnected, /侧边栏|改用 Chrome 扩展|安装/);

  const nonWhitelistedEn = formatPreActionNoticeMessage(
    "hls_browser_cors_notice",
    "en",
    { isExtensionConnected: true, whitelistedForExtension: false },
  );
  assert.match(nonWhitelistedEn, /outside the extension whitelist/i);
  assert.doesNotMatch(nonWhitelistedEn, /SidePanel|install the Chrome extension/i);
  assert.equal(CJK_RE.test(nonWhitelistedEn), false);

  const whitelistedZhConnected = formatPreActionNoticeMessage(
    "hls_browser_cors_notice",
    "zh-CN",
    { isExtensionConnected: true, whitelistedForExtension: true },
  );
  assert.match(whitelistedZhConnected, /扩展侧边栏/);

  const whitelistedEnDisconnected = formatPreActionNoticeMessage(
    "hls_browser_cors_notice",
    "en",
    { isExtensionConnected: false, whitelistedForExtension: true },
  );
  assert.match(whitelistedEnDisconnected, /Chrome extension/i);
  assert.equal(CJK_RE.test(whitelistedEnDisconnected), false);

  const plan = resolveExecutionPlan(
    { deliveryKind: "hls", whitelistedForExtension: false },
    {
      extensionConnected: false,
      extensionVersion: "",
      extensionCapabilities: [],
      swMultiRangeAvailable: true,
    },
  );
  assert.equal(plan.preActionNotice, "hls_browser_cors_notice");
  assert.equal(plan.requiresUpgradeNotice, false);
});

test("ResultSection renders honest non-whitelisted Tier-2 HLS notice without recommending SidePanel or extension", async () => {
  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      resolve: (spec) => {
        if (spec.endsWith("apiConfig")) return { apiConfig: { baseUrl: "" } };
        return undefined;
      },
      modules: {
        "./AppIcon.vue": { default: { render: () => h("i") } },
      },
    },
  );

  const makeHlsWork = (url) => ({
    platform: "vimeo",
    title: "Tier-2 HLS Demo",
    source_url: "https://vimeo.com/76979871",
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
            id: "hls-720",
            label: "720p HLS",
            state: "ready",
            metadata: { width: 1280, height: 720, extension: "ts", has_audio: true },
            delivery: {
              kind: "hls",
              scope: "single",
              sources: [{ id: "h1", url }],
            },
          },
        ],
      },
    ],
  });

  const renderFor = async (url, locale, connected) => {
    const data = makeHlsWork(url);
    const store = reactive({ resultData: data });
    const sel = useVideoSelection({ videoStore: store });
    sel.reset();
    sel.choose({ variant_id: "hls-720" }, "v1");
    return renderToString(
      createSSRApp({
        render: () =>
          h(ResultSection, {
            resultData: data,
            resultVersion: 1,
            locale,
            selection: sel,
            isDownloading: false,
            resolvingIds: new Set(),
            formatNumber: (n) => String(n ?? ""),
            formatDuration: (s) => `${s}s`,
            extensionState: connected
              ? {
                  connected: true,
                  version: "0.1.4",
                  capabilities: ["direct_download", "dash_mux"],
                }
              : { connected: false, version: "", capabilities: [] },
          }),
      }),
    );
  };

  // Non-whitelisted Tier-2 HLS host (skyfire.vimeocdn.com is not in extension whitelist)
  const unwhitelistedZh = await renderFor(
    "https://skyfire.vimeocdn.com/hls/720p.m3u8",
    "zh-CN",
    true,
  );
  assert.match(unwhitelistedZh, /不在扩展白名单内/);
  assert.doesNotMatch(unwhitelistedZh, /扩展侧边栏中流式保存/);

  const unwhitelistedEn = await renderFor(
    "https://skyfire.vimeocdn.com/hls/720p.m3u8",
    "en",
    false,
  );
  assert.match(unwhitelistedEn, /outside the extension whitelist/i);
  assert.doesNotMatch(unwhitelistedEn, /install the Chrome extension/i);
  assert.equal(CJK_RE.test(unwhitelistedEn), false);

  // Whitelisted HLS host (v1.pinimg.com IS in extension whitelist) retains SidePanel/extension guidance
  const whitelistedZh = await renderFor(
    "https://v1.pinimg.com/videos/mc/hls/aa/bb/cc_720w.m3u8",
    "zh-CN",
    true,
  );
  assert.match(whitelistedZh, /扩展侧边栏/);
  assert.doesNotMatch(whitelistedZh, /不在扩展白名单内/);
});

test("isAttachmentScopedToItem aligns ResultDetailsSidebar and muxSpec across exact, suffix, empty-suffix, and non-prefix boundaries", async () => {
  assert.equal(isAttachmentScopedToItem({ id: "bilibili-audio-p1" }, "p1"), true);
  assert.equal(isAttachmentScopedToItem({ id: "bilibili-audio-p1" }, "video-p1"), true);
  assert.equal(isAttachmentScopedToItem({ id: "bilibili-audio-p1" }, "video-p11"), false);
  assert.equal(isAttachmentScopedToItem({ id: "bilibili-audio-p2" }, "video-p1"), false);
  assert.equal(isAttachmentScopedToItem({ id: "mux-audio-ep3" }, "item-ep3"), true);
  assert.equal(isAttachmentScopedToItem({ id: "mux-audio-ep3" }, "item-ep30"), false);
  assert.equal(isAttachmentScopedToItem({ id: "bilibili-audio-" }, "p1"), false);
  assert.equal(isAttachmentScopedToItem({ id: "mux-audio-" }, "p1"), false);
  assert.equal(isAttachmentScopedToItem({ id: "bgm-global" }, "video-p1"), true);
  assert.equal(isAttachmentScopedToItem({ id: "bilibili-audio-p2" }, ""), true);

  const ResultDetailsSidebar = await loadSfc(
    new URL("../src/components/result/ResultDetailsSidebar.vue", import.meta.url),
    {
      resolve: (spec) => {
        if (spec.endsWith("apiConfig")) return { apiConfig: { baseUrl: "" } };
        return undefined;
      },
      modules: {
        "../AppIcon.vue": { default: { render: () => h("i") } },
      },
    },
  );

  const html = await renderToString(
    createSSRApp({
      render: () =>
        h(ResultDetailsSidebar, {
          locale: "en",
          activeTab: "music",
          currentItem: { id: "video-p1", type: "video", state: "ready", variants: [] },
          qualityOptions: [],
          attachments: [
            {
              id: "bilibili-audio-p1",
              role: "background_audio",
              title: "Matched Part 1 Audio",
              resource: {
                role: "audio",
                delivery: {
                  kind: "file",
                  sources: [{ id: "a1", url: "https://upos-sz-mirrorcos.bilivideo.com/p1.m4s" }],
                },
              },
            },
            {
              id: "bilibili-audio-p11",
              role: "background_audio",
              title: "Wrong Part 11 Audio",
              resource: {
                role: "audio",
                delivery: {
                  kind: "file",
                  sources: [{ id: "a11", url: "https://upos-sz-mirrorcos.bilivideo.com/p11.m4s" }],
                },
              },
            },
            {
              id: "mux-audio-p2",
              role: "background_audio",
              title: "Wrong Part 2 Mux Audio",
              resource: {
                role: "audio",
                delivery: {
                  kind: "file",
                  sources: [{ id: "a2", url: "https://upos-sz-mirrorcos.bilivideo.com/p2.m4s" }],
                },
              },
            },
          ],
          resultData: { platform: "bilibili", title: "Multi-P Demo", items: [] },
          displayVariantLabel: () => "",
          formatOptionSize: () => "",
          formatDuration: () => "",
          formatNumber: () => "",
          safeImageUrl: () => "",
        }),
    }),
  );

  assert.match(html, /Matched Part 1 Audio/);
  assert.doesNotMatch(html, /Wrong Part 11 Audio/);
  assert.doesNotMatch(html, /Wrong Part 2 Mux Audio/);
});
