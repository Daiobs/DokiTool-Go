import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as vue from "vue";
import { loadSfc } from "./helpers/loadSfc.mjs";
import {
  classifyErrorCategory,
  describeUnifiedErrorCode,
  resolveErrorGuidance,
} from "../src/core/media/errorGuidance.ts";
import {
  audioTrackRoleRank,
  classifyAudioTrackRole,
  compareCanonicalVariantDesc,
  formatAudioLanguageBadge,
} from "../src/core/media/variantSort.ts";
import { variantSpecifications } from "../src/utils/mediaSources.ts";
import { validateMediaEnvelope } from "../src/utils/mediaContract.ts";
import { findBestYouTubeAudioCandidate } from "../src/composables/download/youtubeMux.ts";
import {
  buildSidePanelQualityOptions,
  findBestStandaloneAudioForYouTube,
  selectPreferredQualityOption,
} from "../src/extension/uiTargetHelpers.ts";
import { selectDefaultQualityCandidate } from "../src/extension/sidePanelResultModel.ts";
import { selectVariantByPreference } from "../src/extension/planning/variantSelection.ts";
import * as monitorVm from "../src/monitor/monitorViewModel.ts";
import * as patrolTypes from "../src/monitor/patrolTypes.ts";

const { createRenderer, h, markRaw, nextTick, ref } = vue;

const GOLDEN = JSON.parse(
  readFileSync(
    new URL("./fixtures/phase5-unified-ux-golden.json", import.meta.url),
    "utf8",
  ),
);

function mountComponent(Component, initialProps = {}, listeners = {}) {
  const element = (type, text = "") => {
    const domListeners = new Map();
    return markRaw({
      type,
      text,
      props: {},
      children: [],
      parent: null,
      style: {},
      _listeners: domListeners,
    });
  };
  const detach = (node) => {
    if (node.parent) {
      node.parent.children = node.parent.children.filter((c) => c !== node);
    }
    node.parent = null;
  };
  const renderer = createRenderer({
    createElement: element,
    createText: (text) => element("#text", text),
    createComment: (text) => element("#comment", text),
    setText(node, text) {
      node.text = text;
    },
    setElementText(node, text) {
      node.text = text;
      node.children = [];
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) =>
      node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    insert(node, parent, anchor) {
      detach(node);
      node.parent = parent;
      const idx = parent.children.indexOf(anchor);
      parent.children.splice(idx < 0 ? parent.children.length : idx, 0, node);
    },
    remove: detach,
    patchProp(node, key, _prev, value) {
      node.props[key] = value;
      if (key === "style" && value && typeof value === "object") {
        Object.assign(node.style, value);
      }
    },
  });

  const propsRef = ref({ ...initialProps });
  const root = element("root");
  const app = renderer.createApp({
    render: () => h(Component, { ...propsRef.value, ...listeners }),
  });
  app.mount(root);

  const textOf = (node = root) =>
    [node.text || "", ...(node.children || []).map(textOf)].join("");
  const findAll = (predicate, node = root) => [
    ...(predicate(node) ? [node] : []),
    ...(node.children || []).flatMap((child) => findAll(predicate, child)),
  ];
  const findByTestId = (testId) =>
    findAll((n) => n.props?.["data-testid"] === testId);
  const fire = async (node, eventProp, payload = {}) => {
    const fn = node?.props?.[eventProp];
    if (typeof fn === "function") {
      await fn(payload);
    }
    await nextTick();
    await nextTick();
  };
  return {
    root,
    propsRef,
    textOf,
    findAll,
    findByTestId,
    fire,
    unmount: () => app.unmount(),
  };
}

test("Phase 5 golden error taxonomy matches across Web and Extension guidance", () => {
  // Verify every embedded Unified-v1 golden fixture satisfies strict mediaContract validation
  for (const key of [
    "youtube_multilang_split",
    "dailymotion_hls_no_default",
    "referer_and_relay_item",
  ]) {
    validateMediaEnvelope(GOLDEN[key]);
  }
  for (const tc of GOLDEN.error_guidance_cases) {
    const cat = classifyErrorCategory({
      code: tc.code,
      status: tc.status,
    });
    assert.equal(
      cat,
      tc.expected_category,
      `category mismatch for ${tc.code}/${tc.status}`,
    );

    const webGuide = resolveErrorGuidance({
      code: tc.code,
      status: tc.status,
      retryable: tc.retryable,
      retryAfterSeconds: tc.retry_after_seconds,
      locale: "zh-CN",
      client: "web",
    });
    assert.equal(webGuide.category, tc.expected_category);
    assert.equal(webGuide.retryRecommended, tc.expected_retry);
    assert.ok(webGuide.title.length > 0);
    assert.ok(webGuide.hint.length > 0);

    const extGuide = resolveErrorGuidance({
      code: tc.code,
      status: tc.status,
      retryable: tc.retryable,
      retryAfterSeconds: tc.retry_after_seconds,
      locale: "en",
      client: "extension",
    });
    assert.equal(extGuide.category, tc.expected_category);
    assert.equal(extGuide.retryRecommended, tc.expected_retry);
    assert.ok(extGuide.title.length > 0);
    assert.ok(extGuide.hint.length > 0);
  }

  assert.match(describeUnifiedErrorCode("UPSTREAM_BLOCKED", "zh-CN"), /风控|受限/);
  assert.match(describeUnifiedErrorCode("UPSTREAM_TIMEOUT", "en"), /timeout/i);

  // L3 regression: structured 404/400/503 must NOT be hijacked by timeout/network wording,
  // while Chrome's native "Failed to fetch" MUST map to timeout_or_network.
  const structured404WithNetworkWord = resolveErrorGuidance({
    code: "CONTENT_UNAVAILABLE",
    status: 404,
    message: "upstream network timeout while checking deleted video",
    retryable: false,
  });
  assert.equal(structured404WithNetworkWord.category, "content_unavailable");
  assert.equal(structured404WithNetworkWord.retryRecommended, false);

  const chromeFetchErr = resolveErrorGuidance({
    code: "",
    message: "Failed to fetch",
  });
  assert.equal(chromeFetchErr.category, "timeout_or_network");
  assert.equal(chromeFetchErr.retryRecommended, true);

  // L4 regression: Audio Description & translated tracks classify as alternate (rank 0)
  assert.equal(
    classifyAudioTrackRole({ label: "English (Audio Description)" }),
    "alternate",
  );
  assert.equal(
    classifyAudioTrackRole({ label: "Spanish translated audio" }),
    "alternate",
  );
});

test("Phase 5 multi-language audio role semantics align across Core, Web, and Chrome MV3 Extension", () => {
  const item = GOLDEN.youtube_multilang_split.data.items[0];
  const variants = item.variants;
  const esDub = variants.find((v) => v.id === "a-es-dub-256");
  const jaMain = variants.find((v) => v.id === "a-ja-main-128");
  const jaOpus = variants.find((v) => v.id === "a-ja-opus-160");

  // 1. Core 3-tier role ranking: main (2) > neutral (1) > alternate (0)
  assert.equal(classifyAudioTrackRole(jaMain), "main");
  assert.equal(classifyAudioTrackRole(esDub), "alternate");
  assert.equal(audioTrackRoleRank(jaMain), 2);
  assert.equal(audioTrackRoleRank(esDub), 0);
  assert.equal(formatAudioLanguageBadge(jaMain.metadata, "zh-CN"), "原声 · JA");
  assert.equal(formatAudioLanguageBadge(esDub.metadata, "zh-CN"), "配音 · ES-419");
  assert.equal(formatAudioLanguageBadge(jaMain.metadata, "en"), "Original · JA");

  // Canonical comparator puts original JA (128k) above dubbed ES (256k)
  const audioCandidates = [
    { id: esDub.id, isAudioOnly: true, bitrateBps: 256000, audioRoleRank: audioTrackRoleRank(esDub) },
    { id: jaMain.id, isAudioOnly: true, bitrateBps: 128000, audioRoleRank: audioTrackRoleRank(jaMain) },
  ].sort(compareCanonicalVariantDesc);
  assert.equal(audioCandidates[0].id, "a-ja-main-128");

  // 2. Web mediaSources & youtubeMux pick original JA over higher-bitrate dubbed ES
  const jaSpecs = variantSpecifications(jaMain, "zh-CN");
  assert.ok(jaSpecs.some((s) => s.includes("原声") && s.includes("JA")), `got ${JSON.stringify(jaSpecs)}`);
  const esSpecs = variantSpecifications(esDub, "zh-CN");
  assert.ok(esSpecs.some((s) => s.includes("配音") && s.includes("ES-419")), `got ${JSON.stringify(esSpecs)}`);

  const ytMuxItem = JSON.parse(JSON.stringify(item));
  for (const v of ytMuxItem.variants) {
    for (const s of v.delivery?.sources ?? []) {
      s.url = `https://rr1---sn-demo.googlevideo.com/videoplayback?id=${encodeURIComponent(v.id)}`;
    }
  }
  const webMuxAudio = findBestYouTubeAudioCandidate(
    ytMuxItem,
    GOLDEN.youtube_multilang_split.data.attachments,
    { apiOrigin: "https://snap.dokitool.com" },
  );
  assert.equal(
    webMuxAudio?.variant?.id,
    GOLDEN.youtube_multilang_split.expected.preferred_mp4_companion_audio_id,
  );

  // 3. Chrome MV3 Extension (uiTargetHelpers, sidePanelResultModel, variantSelection) all pick original JA
  const extAudio = findBestStandaloneAudioForYouTube(
    ytMuxItem,
    GOLDEN.youtube_multilang_split.data.attachments,
    "https://snap.dokitool.com",
  );
  assert.equal(
    extAudio?.variantId,
    GOLDEN.youtube_multilang_split.expected.preferred_mp4_companion_audio_id,
  );

  const ytMuxMedia = {
    ...GOLDEN.youtube_multilang_split.data,
    items: [ytMuxItem],
  };
  const extTargets = buildSidePanelQualityOptions(
    ytMuxMedia,
    ytMuxItem,
    "https://snap.dokitool.com",
  );
  const jaTarget = extTargets.find((t) => t.variant?.id === "a-ja-main-128");
  const esTarget = extTargets.find((t) => t.variant?.id === "a-es-dub-256");
  assert.ok(jaTarget?.audioBadge?.text?.includes("原声 · JA"), `got ${JSON.stringify(jaTarget?.audioBadge)}`);
  assert.ok(esTarget?.audioBadge?.text?.includes("配音 · ES-419"), `got ${JSON.stringify(esTarget?.audioBadge)}`);

  const extPrefAudio = selectPreferredQualityOption(
    extTargets,
    ytMuxItem,
    "audio",
    ytMuxMedia,
    "https://snap.dokitool.com",
  );
  assert.equal(extPrefAudio?.variant?.id, "a-ja-main-128");

  const sidePanelAudio = selectDefaultQualityCandidate(extTargets, ytMuxItem, "audio");
  assert.equal(sidePanelAudio?.variant?.id, "a-ja-main-128");

  const planningAudio = selectVariantByPreference(
    ytMuxItem,
    GOLDEN.youtube_multilang_split.data.attachments,
    "audio",
    "https://snap.dokitool.com",
  );
  assert.equal(planningAudio?.variant?.id, "a-ja-main-128");
  assert.ok(jaOpus);
});

test("Phase 5 Web ResultVariantPicker and HeroSection render audio language, silent, referer, and contextual error guidance", async () => {
  const ResultVariantPicker = await loadSfc(
    new URL("../src/components/result/ResultVariantPicker.vue", import.meta.url),
    {
      resolve: (spec) => {
        if (spec === "vue") return vue;
        if (spec.endsWith("apiConfig")) return { apiConfig: { baseUrl: "" } };
        return undefined;
      },
      modules: {
        "../AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );
  const HeroSection = await loadSfc(
    new URL("../src/components/HeroSection.vue", import.meta.url),
    {
      resolve: (spec) => {
        if (spec === "vue") return vue;
        if (spec.endsWith("apiConfig")) return { apiConfig: { baseUrl: "" } };
        return undefined;
      },
      modules: {
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );

  const ytItem = GOLDEN.youtube_multilang_split.data.items[0];
  const refItem = GOLDEN.referer_and_relay_item.data.items[0];
  const v1080 = ytItem.variants.find((v) => v.id === "v-1080p-mp4");
  const aJa = ytItem.variants.find((v) => v.id === "a-ja-main-128");
  const vRef = refItem.variants.find((v) => v.id === "v-referer-mp4");
  const qualityOptions = [
    {
      id: "v-1080p-mp4",
      variant: v1080,
      source: v1080.delivery.sources[0],
      badges: [],
      capabilities: [],
      downloadable: true,
      active: true,
      extensionMux: false,
      clientSplitMux: false,
      url: "https://cdn.example.test/yt/1080p.mp4",
    },
    {
      id: "a-ja-main-128",
      variant: aJa,
      source: aJa.delivery.sources[0],
      badges: [],
      capabilities: [],
      downloadable: true,
      active: false,
      extensionMux: false,
      clientSplitMux: false,
      url: "https://cdn.example.test/yt/audio_ja_main.m4a",
    },
    {
      id: "v-referer-mp4",
      variant: vRef,
      source: vRef.delivery.sources[0],
      badges: [],
      capabilities: [],
      downloadable: true,
      active: false,
      extensionMux: false,
      clientSplitMux: false,
      url: "https://cdn.example.test/bili/ref.mp4",
    },
  ];

  const picker = mountComponent(ResultVariantPicker, {
    locale: "zh-CN",
    currentItemId: "video-1",
    qualityOptions,
    downloadableCount: 3,
    isExtensionConnected: false,
    displayVariantLabel: (v) => v.label || v.id,
    formatOptionSize: () => "",
  });
  try {
    const langTags = picker.findAll((n) => "data-audio-language-tag" in (n.props || {}));
    assert.equal(langTags.length, 1);
    assert.match(picker.textOf(langTags[0]), /原声 · JA/);

    const silentTags = picker.findAll((n) => "data-silent-video-tag" in (n.props || {}));
    assert.equal(silentTags.length, 1);
    assert.match(picker.textOf(silentTags[0]), /仅视频无声/);

    const extDirectTags = picker.findAll((n) => "data-extension-direct-tag" in (n.props || {}));
    assert.equal(extDirectTags.length, 1);
    assert.match(picker.textOf(extDirectTags[0]), /需扩展直下/);
  } finally {
    picker.unmount();
  }

  const hero = mountComponent(HeroSection, {
    inputUrl: "https://www.tiktok.com/@demo/video/123",
    isReady: true,
    isLoading: false,
    isError: true,
    parseError: "当前服务器出口受 TikTok 风控拦截",
    parseErrorCode: "UPSTREAM_BLOCKED",
    parseErrorStatus: 403,
    extensionAction: "install",
    locale: "zh-CN",
    currentPlatform: "all",
  });
  try {
    const errBox = hero.findAll((n) => n.props?.["data-error-category"] === "upstream_blocked");
    assert.equal(errBox.length, 1);
    const errText = hero.textOf(errBox[0]);
    assert.match(errText, /平台风控或出口受限/);
    assert.match(errText, /官方 Chrome 扩展/);
  } finally {
    hero.unmount();
  }
});

test("Phase 5 Track B2 Monitor diagnostics: pool timeouts, Patrol/Helper/TikTok alerts, dynamic tones & issues filter", async () => {
  // 1. Pool past timeouts color rows danger & raise alerts with actionable guidance
  const stats = {
    schema_version: "1.0",
    uptime_seconds: 3600,
    runtime: {
      version: "v0.1.0",
      shanghai_mode: "pull",
      shanghai_bilibili: true,
      bilibili_dash: true,
      youtube_helper: true,
      xhs_transport: "chrome150",
      ytdlp_enabled: true,
      ytdlp_generic_enabled: true,
      tbvideo_pipigx: false,
      tbvideo_zuiyou: false,
      stats_persistence_enabled: true,
    },
    requests: { total: 100, by_channel: { anonymous: 100 }, by_platform_code_channel: [] },
    parse_latency_ms: { total: { p50_ms: 80, p95_ms: 240, max_ms: 900 } },
    cache: { enabled: true, entries: 10, max_entries: 100, bytes: 1024, max_bytes: 102400, total: { hits: 50, misses: 50, stale_hits: 0, singleflight_shared: 0, uncacheable: 0 } },
    shanghai: { mode: "pull", waiting_workers: 2, queued_tasks: 0, pending_tasks: 0, total: { hits: 40, fallbacks: 1, queue_timeouts: 0 }, by_platform: { douyin: { hits: 30, fallbacks: 1 }, bilibili: { hits: 10, fallbacks: 0 } } },
    admission: {
      fast: { active: 1, queued: 0, concurrency_limit: 16, queue_limit: 64, waited: 2, granted: 98, timeout: 2, full: 0, canceled: 0, wait_ms_total: 100, wait_ms_max: 80 },
      slow: { active: 0, queued: 0, concurrency_limit: 8, queue_limit: 32, waited: 0, granted: 20, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0 },
      generic_slow: { active: 0, queued: 0, concurrency_limit: 4, queue_limit: 16, waited: 0, granted: 5, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0 },
      owner: { active: 0, queued: 0, concurrency_limit: 10, queue_limit: 20, waited: 0, granted: 5, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0 },
    },
    ytdlp: { active: 0, concurrency_limit: 4, waiting: 0, total: { acquired_count: 10, wait_count: 0, wait_ms_max: 0 } },
    ytdlp_pools: {
      youtube: { enabled: true, active: 0, concurrency_limit: 4, queued: 0, queue_limit: 12, waited: 0, granted: 10, timeout: 1, full: 0, wait_ms_max: 500 },
      social: { enabled: true, active: 0, concurrency_limit: 3, queued: 0, queue_limit: 10, waited: 0, granted: 5, timeout: 0, full: 0, wait_ms_max: 0 },
      generic: { enabled: false, active: 0, concurrency_limit: 2, queued: 0, queue_limit: 6, waited: 0, granted: 0, timeout: 0, full: 0, wait_ms_max: 0 },
      youtube_ejs: { enabled: true, active: 0, concurrency_limit: 2, queued: 0, queue_limit: 8, waited: 0, granted: 2, timeout: 0, full: 0, wait_ms_max: 0 },
    },
    youtube_helper: {
      enabled: true,
      disabled_by_config: false,
      active_player_cached: false,
      active_variant: "main",
      refresh_attempts: 4,
      refresh_successes: 0,
      refresh_failures: 4,
      cooldown_skips: 2,
      consecutive_failures: 4,
      in_cooldown: true,
      challenge_lru_entries: 0,
      challenge_lru_hits: 0,
      challenge_lru_misses: 0,
    },
    tiktok: {
      proxy_configured: true,
      transport_mode: "chrome150",
      hydration_ok: 20,
      waf_blocked: 0,
      content_not_found: 0,
      play_302_ok: 20,
      play_302_failed: 0,
      finalize_ok: 0,
      finalize_failed: 4,
    },
    daily: [{ date: "2026-11-30", total: 100, ok: 98, failed: 2, cache_hits: 20, shanghai_hits: 10, latency_ms: { p50_ms: 80, p95_ms: 240, max_ms: 900 }, by_platform: {} }],
    hourly: [],
    api_keys: [],
  };

  const patrol = {
    enabled: true,
    available: true,
    stale: true,
    generated_at_utc: "2026-11-27T00:00:00Z",
    target_host: "snap.dokitool.com",
    source: "patrol",
    summary: { total: 3, pass: 1, warn: 1, sample_stale: 0, fail: 1, skip: 0 },
    platforms: [
      { id: "douyin", tier: "tier_a", status: "PASS", http_status: 200, code: "OK", latency_ms: 500, last_verified_at: "2026-11-27T00:00:00Z", last_ok_at: "2026-11-27T00:00:00Z", consecutive_failures: 0, source: "patrol", note: "items=1" },
      { id: "tiktok", tier: "tier_a", status: "WARN", http_status: 403, code: "UPSTREAM_BLOCKED", latency_ms: 900, last_verified_at: "2026-11-27T00:00:00Z", last_ok_at: "", consecutive_failures: 0, source: "patrol", note: "known egress" },
      { id: "dailymotion", tier: "tier_b", status: "FAIL", http_status: 504, code: "UPSTREAM_TIMEOUT", latency_ms: 12000, last_verified_at: "2026-11-27T00:00:00Z", last_ok_at: "2026-11-26T00:00:00Z", consecutive_failures: 2, source: "patrol", note: "timeout" },
    ],
  };

  const poolRows = monitorVm.buildConcurrencyPoolRows(stats);
  assert.equal(poolRows[0].tone, "danger", "fast pool with timeout=2 must color danger even at low active ratio");
  const compRows = monitorVm.buildYtdlpCompartmentPoolRows(stats);
  assert.equal(compRows[0].tone, "danger", "youtube compartment with timeout=1 must color danger");

  // Sustained Route C+ finalize failures degrade TikTok status even with proxy hydration traffic
  const tkVm = monitorVm.buildTikTokRiskViewModel(stats.tiktok);
  assert.equal(tkVm.statusLabel, "存在风控/降级");
  assert.equal(tkVm.statusTone, "warn");

  const summary = monitorVm.evaluateMonitorHealthAndAlerts(stats, patrol);
  assert.equal(summary.level, "critical");
  const codes = new Set(summary.alerts.map((a) => a.code));
  assert.ok(codes.has("POOL_FAST_DANGER"));
  assert.ok(codes.has("COMPARTMENT_YOUTUBE_DANGER"));
  assert.ok(codes.has("YOUTUBE_HELPER_COOLDOWN"));
  assert.ok(codes.has("TIKTOK_RISK_DEGRADED"));
  assert.ok(codes.has("PATROL_STALE"));
  assert.ok(codes.has("PATROL_PLATFORM_FAIL"));
  for (const alert of summary.alerts) {
    assert.ok(typeof alert.action === "string" && alert.action.length > 0, `missing action on ${alert.code}`);
  }

  // 2. patrolTypes "issues" filter excludes PASS & SKIP
  assert.deepEqual(
    patrolTypes.filterPatrolPlatforms(patrol.platforms, "issues").map((p) => p.id),
    ["tiktok", "dailymotion"],
  );

  // 3. TikTokRiskCard binds dynamic mon-yth-item--danger instead of hardcoded mon-yth-item--ok
  const TikTokRiskCard = await loadSfc(
    new URL("../src/monitor/components/TikTokRiskCard.vue", import.meta.url),
    { resolve: (spec) => (spec === "vue" ? vue : undefined) },
  );
  const tkCard = mountComponent(TikTokRiskCard, {
    tiktok: {
      proxy_configured: false,
      transport_mode: "standard",
      hydration_ok: 1,
      waf_blocked: 9,
      content_not_found: 0,
      play_302_ok: 0,
      play_302_failed: 5,
    },
  });
  try {
    const hydTile = tkCard.findAll((n) => n.props?.["data-tiktok-field"] === "hydration_rate")[0];
    const playTile = tkCard.findAll((n) => n.props?.["data-tiktok-field"] === "play_302_rate")[0];
    assert.match(String(hydTile.props.class || ""), /mon-yth-item--danger/);
    assert.doesNotMatch(String(hydTile.props.class || ""), /mon-yth-item--ok/);
    assert.match(String(playTile.props.class || ""), /mon-yth-item--danger/);
  } finally {
    tkCard.unmount();
  }

  // 4. PlatformPatrolCard renders issues filter tab, last_verified_at & action hints
  const PlatformPatrolCard = await loadSfc(
    new URL("../src/monitor/components/PlatformPatrolCard.vue", import.meta.url),
    { resolve: (spec) => (spec === "vue" ? vue : undefined) },
  );
  const patrolCard = mountComponent(PlatformPatrolCard, {
    patrol,
    loading: false,
    unsupported: false,
    errorMessage: "",
  });
  try {
    const issuesBtn = patrolCard.findByTestId("patrol-filter-issues")[0];
    assert.ok(issuesBtn, "issues filter tab must exist");
    assert.match(patrolCard.textOf(issuesBtn), /异常\/受限 \(2\)/);
    await patrolCard.fire(issuesBtn, "onClick");
    const rows = patrolCard.findByTestId("patrol-platform-row");
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => r.props["data-patrol-platform"]),
      ["tiktok", "dailymotion"],
    );
    const hints = patrolCard.findByTestId("patrol-row-action-hint");
    assert.equal(hints.length, 2);
    assert.match(patrolCard.textOf(hints[0]), /Chrome 官方扩展|风控/);
    assert.match(patrolCard.textOf(hints[1]), /超时|DNS|P95/);
  } finally {
    patrolCard.unmount();
  }
});
