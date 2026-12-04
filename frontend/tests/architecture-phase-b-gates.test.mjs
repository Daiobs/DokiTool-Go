import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
  SHARED_BACKEND_API_ERROR_TO_EN,
  SHARED_EXT_ERROR_CODE_TO_EN,
  SHARED_FILENAME_WARNING_EN,
} from "../src/core/media/sharedErrorI18n.ts";
import {
  localizeDownloadError,
  localizeFilenameWarning,
} from "../src/utils/downloadI18n.ts";
import { localizeApiErrorMessage } from "../src/utils/parseErrorI18n.ts";
import {
  localizeExtensionError,
  localizeExtensionFilenameWarning,
} from "../src/extension/i18n.ts";
import { groupVariantsForDisplay } from "../src/utils/mediaSources.ts";
import { groupSidePanelQualityOptions } from "../src/extension/sidePanelResultModel.ts";
import {
  buildSidePanelQualityOptions,
  selectPreferredQualityOption,
} from "../src/extension/uiTargetHelpers.ts";

const FRONTEND_DIR = fileURLToPath(new URL("..", import.meta.url));
const SRC_DIR = join(FRONTEND_DIR, "src");

function walkFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (/\.(?:[cm]?[jt]s|vue)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

test("Phase B-5 Gate 1: zero reverse imports from src/extension/** into src/components/**", () => {
  const extDir = join(SRC_DIR, "extension");
  const files = walkFiles(extDir);
  assert.ok(files.length > 10, "expected extension source files");
  const violations = [];
  const importSpecRe =
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const full of files) {
    const src = readFileSync(full, "utf8");
    const rel = relative(SRC_DIR, full).replace(/\\/g, "/");
    let m;
    while ((m = importSpecRe.exec(src)) !== null) {
      const spec = m[1] || m[2] || "";
      if (
        /(?:^|\/)\.\.\/components\//.test(spec) ||
        spec.includes("components/result/")
      ) {
        violations.push(`${rel} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Found forbidden src/extension/** -> src/components/** reverse imports: ${violations.join(", ")}`,
  );
});

test("Phase B-5 Gate 2: cross-end i18n SSOT parity across Web downloadI18n, parseErrorI18n, and Extension i18n", () => {
  const barrel = readFileSync(join(SRC_DIR, "core/media/index.ts"), "utf8");
  assert.equal(
    barrel.includes("sharedErrorI18n"),
    false,
    "sharedErrorI18n.ts must never be re-exported from core/media/index.ts",
  );

  for (const [code, expectedEn] of Object.entries(SHARED_EXT_ERROR_CODE_TO_EN)) {
    const webEn = localizeDownloadError("原始错误", undefined, "en", code);
    const extEn = localizeExtensionError("原始错误", "en", code);
    assert.equal(
      webEn,
      expectedEn,
      `Web downloadI18n drifted on EXT_ERROR_CODE ${code}`,
    );
    assert.equal(
      extEn,
      expectedEn,
      `Extension i18n drifted on EXT_ERROR_CODE ${code}`,
    );
  }

  for (const [rawZh, expectedEn] of Object.entries(
    SHARED_BACKEND_API_ERROR_TO_EN,
  )) {
    const parseEn = localizeApiErrorMessage(rawZh, { locale: "en" });
    const extEn = localizeExtensionError(rawZh, "en");
    assert.equal(
      parseEn,
      expectedEn,
      `Web parseErrorI18n drifted on backend error "${rawZh}"`,
    );
    assert.equal(
      extEn,
      expectedEn,
      `Extension i18n drifted on backend error "${rawZh}"`,
    );
  }

  const sampleZhWarning =
    "检测到其他下载类扩展改写了保存文件名，可在设置中开启「下载时询问保存位置」或停用冲突扩展。";
  assert.equal(
    localizeFilenameWarning(sampleZhWarning, "en"),
    SHARED_FILENAME_WARNING_EN,
    "Web downloadI18n filename warning drifted from shared SSOT",
  );
  assert.equal(
    localizeExtensionFilenameWarning(sampleZhWarning, "en"),
    SHARED_FILENAME_WARNING_EN,
    "Extension i18n filename warning drifted from shared SSOT",
  );
});

test("Phase B-5 Gate 3: Web groupVariantsForDisplay and Extension groupSidePanelQualityOptions keep HDR10 / Dolby Vision / SDR strictly partitioned", () => {
  const makeVideoVariant = (id, label, opts = {}) => ({
    id,
    state: "ready",
    label,
    metadata: {
      width: opts.width ?? 3840,
      height: opts.height ?? 2160,
      fps: opts.fps ?? 30,
      video_codec: opts.codec ?? "h265",
      has_audio: true,
      ...(opts.hdr_type ? { hdr_type: opts.hdr_type } : {}),
    },
    delivery: {
      kind: "file",
      sources: [
        {
          id: `${id}_s0`,
          url: `https://cdn.example.com/${id}.mp4`,
          browser_fetch: "allowed",
          size_bytes: opts.sizeBytes ?? 10_000_000,
        },
      ],
    },
  });

  const variants = [
    makeVideoVariant("v_4k_dv", "4K Dolby Vision", {
      hdr_type: "dolby_vision",
      codec: "hevc",
    }),
    makeVideoVariant("v_4k_hdr10", "4K HDR10", {
      hdr_type: "hdr10",
      codec: "av1",
    }),
    makeVideoVariant("v_4k_sdr_av1", "4K", { codec: "av1" }),
    makeVideoVariant("v_4k_sdr_h264", "4K", { codec: "h264" }),
    makeVideoVariant("v_1080_60", "1080p60", {
      width: 1920,
      height: 1080,
      fps: 60,
    }),
    makeVideoVariant("v_1080_plus", "1080p+", {
      width: 1920,
      height: 1080,
      fps: 30,
    }),
    makeVideoVariant("v_1080_std", "1080p", {
      width: 1920,
      height: 1080,
      fps: 30,
    }),
  ];

  const webGroups = groupVariantsForDisplay(variants);
  const webGroupIds = webGroups.map((g) => g.map((v) => v.id));

  // SDR AV1 + SDR H264 collapse into one 4K SDR group; DV & HDR10 stay distinct.
  assert.deepEqual(webGroupIds, [
    ["v_4k_dv"],
    ["v_4k_hdr10"],
    ["v_4k_sdr_av1", "v_4k_sdr_h264"],
    ["v_1080_60"],
    ["v_1080_plus"],
    ["v_1080_std"],
  ]);

  const extOptions = variants.map((variant) => ({
    key: `variant:${variant.id}`,
    kind: "variant",
    variant,
    titleLabel: variant.label,
    videoCodec: variant.metadata.video_codec,
    downloadTarget: {
      kind: "file",
      item: { id: "item-1", type: "video", state: "ready", variants },
      variant,
      source: variant.delivery.sources[0],
      url: variant.delivery.sources[0].url,
      routes: [variant.delivery.sources[0].url],
    },
    downloadable: true,
    deliveryMode: "opfs",
    isAudioOnly: false,
    effectiveHasAudio: true,
    shortEdge: Math.min(variant.metadata.width, variant.metadata.height),
    bitrateBps: 0,
    sizeBytes: variant.delivery.sources[0].size_bytes,
    muxPair: null,
    isDashMux: false,
    resolvedExt: "mp4",
    directUrl: variant.delivery.sources[0].url,
    copyUrl: variant.delivery.sources[0].url,
    routes: [variant.delivery.sources[0].url],
  }));

  const extPlan = groupSidePanelQualityOptions(extOptions);
  assert.equal(
    extPlan.compactEntries.length,
    webGroups.length,
    "Web and Extension must produce identical compact quality group counts when HDR variants are present",
  );
  const compactKeys = extPlan.compactEntries.map((e) => e.option.key);
  assert.deepEqual(compactKeys, [
    "variant:v_4k_dv",
    "variant:v_4k_hdr10",
    "variant:v_4k_sdr_av1",
    "variant:v_1080_60",
    "variant:v_1080_plus",
    "variant:v_1080_std",
  ]);
  assert.equal(extPlan.compactEntries[2].hiddenVariantCount, 1);
});

test("Phase B-5 Gate 4: ResultVariantPicker and ResultSection parse-phase chunks stay decoupled from downloadI18n and errorGuidance", () => {
  const pickerSrc = readFileSync(
    join(SRC_DIR, "components/result/ResultVariantPicker.vue"),
    "utf8",
  );
  assert.equal(
    pickerSrc.includes("downloadI18n"),
    false,
    "ResultVariantPicker.vue must use core/media/resultFormatters instead of pulling downloadI18n into parse-phase chunk",
  );
  const resultSectionSrc = readFileSync(
    join(SRC_DIR, "components/ResultSection.vue"),
    "utf8",
  );
  assert.equal(
    resultSectionSrc.includes("errorGuidance"),
    false,
    "ResultSection.vue must not statically import errorGuidance",
  );
});

test("Phase B-5 Gate 5: SidePanelResult evaluates item quality options lazily and avoids O(N) upfront scans on 100-item collections", () => {
  const sidePanelSrc = readFileSync(
    join(SRC_DIR, "extension/components/SidePanelResult.vue"),
    "utf8",
  );
  assert.equal(
    sidePanelSrc.includes("buildPreferredOptionKeyMap"),
    false,
    "SidePanelResult.vue must not eagerly call buildPreferredOptionKeyMap across all items on mount or preference switch",
  );
  assert.ok(
    sidePanelSrc.includes("qualityOptionsCache"),
    "SidePanelResult.vue must cache quality options lazily per item",
  );

  // Measure Before (eager 100-item scan) vs After (lazy active-item-only planning)
  const items = Array.from({ length: 100 }, (_, i) => ({
    id: `ep_${i + 1}`,
    type: "video",
    state: "ready",
    title: `Episode ${i + 1}`,
    duration_ms: 120_000,
    variants: [
      {
        id: `v_4k_${i}`,
        state: "ready",
        label: "4K",
        metadata: { width: 3840, height: 2160, fps: 60, video_codec: "hevc", has_audio: true },
        delivery: {
          kind: "file",
          sources: [{ id: "s0", url: `https://upos-sz-mirrorcos.bilivideo.com/ep${i}_4k.mp4`, size_bytes: 50_000_000 }],
        },
      },
      {
        id: `v_1080_60_${i}`,
        state: "ready",
        label: "1080p60",
        metadata: { width: 1920, height: 1080, fps: 60, video_codec: "av1", has_audio: true },
        delivery: {
          kind: "file",
          sources: [{ id: "s0", url: `https://upos-sz-mirrorcos.bilivideo.com/ep${i}_1080_60.mp4`, size_bytes: 25_000_000 }],
        },
      },
      {
        id: `v_1080_${i}`,
        state: "ready",
        label: "1080p",
        metadata: { width: 1920, height: 1080, fps: 30, video_codec: "h264", has_audio: true },
        delivery: {
          kind: "file",
          sources: [{ id: "s0", url: `https://upos-sz-mirrorcos.bilivideo.com/ep${i}_1080.mp4`, size_bytes: 18_000_000 }],
        },
      },
      {
        id: `v_720_${i}`,
        state: "ready",
        label: "720p",
        metadata: { width: 1280, height: 720, fps: 30, video_codec: "h264", has_audio: true },
        delivery: {
          kind: "file",
          sources: [{ id: "s0", url: `https://upos-sz-mirrorcos.bilivideo.com/ep${i}_720.mp4`, size_bytes: 10_000_000 }],
        },
      },
    ],
  }));
  const media = {
    schema_version: "1",
    platform: "bilibili",
    content_id: "BV1phaseB5",
    source_url: "https://www.bilibili.com/video/BV1phaseB5",
    title: "100-Episode Collection",
    items,
    attachments: [],
  };

  // Warmup JIT
  buildSidePanelQualityOptions(media, items[0], "https://doki.example.com", {
    locale: "zh-CN",
  });

  const t0 = performance.now();
  const eagerKeys = new Map();
  for (const item of items) {
    const opts = buildSidePanelQualityOptions(
      media,
      item,
      "https://doki.example.com",
      { locale: "zh-CN" },
    );
    const picked = selectPreferredQualityOption(opts, "1080p");
    if (picked) eagerKeys.set(item.id, picked.key);
  }
  const eagerMs = performance.now() - t0;

  const t1 = performance.now();
  const activeOpts = buildSidePanelQualityOptions(
    media,
    items[0],
    "https://doki.example.com",
    { locale: "zh-CN" },
  );
  const lazyPicked = selectPreferredQualityOption(activeOpts, "1080p");
  const lazyMs = performance.now() - t1;

  assert.equal(lazyPicked?.key, eagerKeys.get(items[0].id));
  assert.ok(
    eagerMs > lazyMs * 10,
    `Expected lazy active-item evaluation (${lazyMs.toFixed(3)}ms) to be >10x faster than eager 100-item scan (${eagerMs.toFixed(3)}ms)`,
  );
});

test("Phase B-5 Gate 6: file LOC ratchets keep decomposed download orchestrators bounded", () => {
  const useMediaDownloadLines = readFileSync(
    join(SRC_DIR, "composables/useMediaDownload.ts"),
    "utf8",
  ).split("\n").length;
  const bridgeRunnerLines = readFileSync(
    join(SRC_DIR, "composables/download/extensionBridgeRunner.ts"),
    "utf8",
  ).split("\n").length;

  assert.ok(
    useMediaDownloadLines <= 1100,
    `useMediaDownload.ts grew to ${useMediaDownloadLines} lines (budget <= 1100; pre-Phase-B was 1846)`,
  );
  assert.ok(
    bridgeRunnerLines <= 750,
    `extensionBridgeRunner.ts grew to ${bridgeRunnerLines} lines (budget <= 750; pre-Phase-B was 1857)`,
  );
});
