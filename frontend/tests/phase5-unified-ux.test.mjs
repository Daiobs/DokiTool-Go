import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as vue from "vue";
import { loadSfc, loadSfcModule } from "./helpers/loadSfc.mjs";
import {
  classifyErrorCategory,
  describeUnifiedErrorCode,
  resolveErrorGuidance,
} from "../src/core/media/errorGuidance.ts";
import { formatMediaWarnings } from "../src/core/media/resultFormatters.ts";
import {
  audioTrackRoleRank,
  classifyAudioTrackRole,
  compareCanonicalVariantDesc,
  formatAudioLanguageBadge,
} from "../src/core/media/variantSort.ts";
import { variantSpecifications } from "../src/utils/mediaSources.ts";
import {
  extractEnvelopeWarnings,
  mergeMediaWarnings,
  validateMediaEnvelope,
  withEnvelopeWarnings,
} from "../src/utils/mediaContract.ts";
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
  const portal = element("portal");
  const renderer = createRenderer({
    querySelector: () => portal,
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
    "drm_maybe_protected",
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
    await new Promise((resolve) => setTimeout(resolve, 0));
    await vue.nextTick();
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
  assert.equal(poolRows[0].tone, "warn", "recovered fast pool (active=1/16, queued=0, timeout=2) must color warn, not critical danger");
  assert.equal(poolRows[0].liveTone, "normal");
  assert.equal(poolRows[0].hasHistoricalPressure, true);
  const compRows = monitorVm.buildYtdlpCompartmentPoolRows(stats);
  assert.equal(compRows[0].tone, "warn", "idle youtube compartment with historical timeout=1 must color warn, not critical danger");
  assert.equal(compRows[0].liveTone, "normal");
  assert.equal(compRows[0].hasHistoricalPressure, true);

  // Sustained Route C+ finalize failures degrade TikTok status even with proxy hydration traffic
  const tkVm = monitorVm.buildTikTokRiskViewModel(stats.tiktok);
  assert.equal(tkVm.statusLabel, "存在风控/降级");
  assert.equal(tkVm.statusTone, "warn");

  const summary = monitorVm.evaluateMonitorHealthAndAlerts(stats, patrol);
  // Still critical because patrol has a live FAIL (PATROL_PLATFORM_FAIL), while recovered pools stay warn
  assert.equal(summary.level, "critical");
  const codes = new Set(summary.alerts.map((a) => a.code));
  assert.ok(codes.has("POOL_FAST_HISTORY_WARN"));
  assert.ok(codes.has("COMPARTMENT_YOUTUBE_HISTORY_WARN"));
  assert.equal(codes.has("POOL_FAST_DANGER"), false);
  assert.equal(codes.has("COMPARTMENT_YOUTUBE_DANGER"), false);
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

  // 3. TikTokRiskCard binds dynamic mon-yth-item--danger when proxied WAF fails,
  //    and calm mon-yth-item--muted when unproxied (known egress restriction, M-3)
  const TikTokRiskCard = await loadSfc(
    new URL("../src/monitor/components/TikTokRiskCard.vue", import.meta.url),
    { resolve: (spec) => (spec === "vue" ? vue : undefined) },
  );
  const tkCardProxied = mountComponent(TikTokRiskCard, {
    tiktok: {
      proxy_configured: true,
      transport_mode: "chrome150",
      hydration_ok: 1,
      waf_blocked: 9,
      content_not_found: 0,
      play_302_ok: 0,
      play_302_failed: 5,
    },
  });
  try {
    const hydTile = tkCardProxied.findAll((n) => n.props?.["data-tiktok-field"] === "hydration_rate")[0];
    const playTile = tkCardProxied.findAll((n) => n.props?.["data-tiktok-field"] === "play_302_rate")[0];
    assert.match(String(hydTile.props.class || ""), /mon-yth-item--danger/);
    assert.doesNotMatch(String(hydTile.props.class || ""), /mon-yth-item--ok/);
    assert.match(String(playTile.props.class || ""), /mon-yth-item--danger/);
  } finally {
    tkCardProxied.unmount();
  }

  const tkCardUnproxied = mountComponent(TikTokRiskCard, {
    tiktok: {
      proxy_configured: false,
      transport_mode: "standard",
      hydration_ok: 0,
      waf_blocked: 1,
      content_not_found: 0,
      play_302_ok: 0,
      play_302_failed: 0,
    },
  });
  try {
    const hydTile = tkCardUnproxied.findAll((n) => n.props?.["data-tiktok-field"] === "hydration_rate")[0];
    const wafBanner = tkCardUnproxied.findByTestId("tiktok-waf-banner")[0];
    assert.match(String(hydTile.props.class || ""), /mon-yth-item--muted/);
    assert.match(String(wafBanner.props.class || ""), /mon-yth-banner--info/);
  } finally {
    tkCardUnproxied.unmount();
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

test("Phase 5 RSI UX: Web silent-video CTA, Bilibili multi-P ZIP block/handoff, and Extension protocol/SidePanelResult regressions", async () => {
  // 1. Web SPA honest silent-video CTA label (non-YouTube split video without mux)
  const pres = await import("../src/components/result/resultPresentation.ts");
  const igSilentVariant = {
    id: "ig-1080-silent",
    label: "1080p (仅视频无声)",
    metadata: { width: 1080, height: 1920, has_audio: false, extension: "mp4", mime_type: "video/mp4" },
    delivery: { kind: "file", sources: [{ id: "s1", url: "https://scontent.cdninstagram.com/v/1.mp4", access: "direct" }] },
  };
  assert.equal(
    pres.resolvePrimaryDownloadCtaLabel({
      locale: "zh-CN",
      needsQualitySelection: false,
      isActiveYouTubeSplitVideo: false,
      hasActiveYouTubeMuxPair: false,
      isActiveYouTubeAudioOnly: false,
      hasActiveExtensionMux: false,
      activeVariant: igSilentVariant,
    }),
    "下载无声视频",
  );
  assert.equal(
    pres.resolvePrimaryDownloadCtaLabel({
      locale: "en",
      needsQualitySelection: false,
      isActiveYouTubeSplitVideo: false,
      hasActiveYouTubeMuxPair: false,
      isActiveYouTubeAudioOnly: false,
      hasActiveExtensionMux: false,
      activeVariant: igSilentVariant,
    }),
    "Download Silent Video",
  );
  // When extension DASH mux IS active, keep normal video CTA (not silent)
  assert.equal(
    pres.resolvePrimaryDownloadCtaLabel({
      locale: "zh-CN",
      needsQualitySelection: false,
      isActiveYouTubeSplitVideo: false,
      hasActiveYouTubeMuxPair: false,
      isActiveYouTubeAudioOnly: false,
      hasActiveExtensionMux: true,
      activeVariant: igSilentVariant,
    }),
    "下载视频",
  );

  // 2. Web SPA multi-P Bilibili ZIP handoff: auto-upgraded mux or deferred-only episodes must NOT crash archiveItems
  const { createPublicDownloadActions } = await import("../src/composables/download/archive.ts");
  const biliMultiP = {
    platform: "bilibili",
    content_id: "BV1test12345",
    source_url: "https://www.bilibili.com/video/BV1test12345",
    default_item_id: "p1",
    items: [
      {
        id: "p1",
        type: "video",
        state: "ready",
        index: 1,
        default: { variant_id: "p1-mp4", source_id: "s1" },
        variants: [
          {
            id: "p1-dash-1080",
            label: "1080p DASH",
            state: "ready",
            metadata: { width: 1920, height: 1080, has_audio: true, extension: "mp4" },
            delivery: {
              kind: "mux",
              resources: [
                { role: "video", delivery: { kind: "file", sources: [{ id: "v1", url: "https://upos-sz-mirrorcos.bilivideo.com/v.m4s", access: "direct", browser_fetch: "blocked" }] } },
                { role: "audio", delivery: { kind: "file", sources: [{ id: "a1", url: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s", access: "direct", browser_fetch: "blocked" }] } },
              ],
            },
          },
          {
            id: "p1-mp4",
            label: "720p MP4",
            state: "ready",
            metadata: { width: 1280, height: 720, has_audio: true, extension: "mp4" },
            delivery: { kind: "file", sources: [{ id: "s1", url: "https://upos-sz-mirrorcos.bilivideo.com/p1.mp4", access: "direct", browser_fetch: "blocked" }] },
          },
        ],
      },
      { id: "p2", type: "video", state: "deferred", index: 2, resolve_url: "/api/resolve?item_id=p2" },
    ],
  };
  let archivedCalled = 0;
  const enqueuedIds = [];
  const toasts = [];
  const actions = createPublicDownloadActions({
    videoStore: { resultData: biliMultiP },
    showToast: (msg, type) => toasts.push({ msg, type }),
    selection: {
      list: { value: biliMultiP.items },
      getBatchVideos: () => biliMultiP.items,
    },
    apiContext: { apiOrigin: "https://snap.dokitool.com" },
    snapshotItem: (item) => ({
      item,
      choice: item.id === "p1" ? { variant_id: "p1-dash-1080" } : null,
      resultData: biliMultiP,
    }),
    isExtensionConnected: async () => true,
    enqueueItem: async (snap) => {
      enqueuedIds.push(snap.item.id);
      return true;
    },
    archiveItems: async () => {
      archivedCalled += 1;
    },
  });
  // Trigger A: P1 auto-upgraded to mux + deferred P2 -> delegates to connected extension instead of crashing archiveItems
  await actions.downloadVideosAsZip(biliMultiP.items);
  assert.equal(archivedCalled, 0, "mux + deferred Bilibili batch must not enter browser archiveItems");
  assert.deepEqual(enqueuedIds, ["p1", "p2"]);
  // Trigger B: Only deferred P2 selected -> still detected via blocked sibling P1
  enqueuedIds.length = 0;
  await actions.downloadVideosAsZip([biliMultiP.items[1]]);
  assert.equal(archivedCalled, 0, "deferred-only Bilibili selection must not enter browser archiveItems");
  assert.deepEqual(enqueuedIds, ["p2"]);

  // 3. Extension errRpc preserves retryAfterSeconds AND retryable (L4 parity: retryable UPSTREAM_BLOCKED/LOGIN_REQUIRED keep Retry button)
  const protocol = await import("../src/extension/protocol.ts");
  const rateLimitedRpc = protocol.errRpc("Too many requests", {
    code: "RATE_LIMITED",
    status: 429,
    retryable: true,
    retryAfterSeconds: 18,
  });
  assert.equal(rateLimitedRpc.ok, false);
  assert.equal(rateLimitedRpc.retryable, true);
  assert.equal(rateLimitedRpc.retryAfterSeconds, 18);
  const ext429Guidance = resolveErrorGuidance({
    code: rateLimitedRpc.code,
    status: rateLimitedRpc.status,
    retryable: rateLimitedRpc.retryable,
    retryAfterSeconds: rateLimitedRpc.retryAfterSeconds,
    message: rateLimitedRpc.error,
    locale: "zh-CN",
    client: "extension",
  });
  assert.equal(ext429Guidance.category, "rate_limited");
  assert.match(ext429Guidance.hint, /18\s*秒/);

  const retryableBlockedRpc = protocol.errRpc("Pinterest 暂时拒绝访问，请稍后重试", {
    code: "UPSTREAM_BLOCKED",
    status: 403,
    retryable: true,
  });
  assert.equal(retryableBlockedRpc.retryable, true);
  assert.equal(
    resolveErrorGuidance({
      code: retryableBlockedRpc.code,
      status: retryableBlockedRpc.status,
      retryable: retryableBlockedRpc.retryable,
      message: retryableBlockedRpc.error,
      locale: "zh-CN",
      client: "extension",
    }).retryRecommended,
    true,
    "retryable UPSTREAM_BLOCKED must preserve Retry button in Extension SidePanel",
  );
  const nonRetryableBlockedRpc = protocol.errRpc("该内容受 DRM 数字版权保护，无法解析下载", {
    code: "UPSTREAM_BLOCKED",
    status: 403,
    retryable: false,
  });
  assert.equal(nonRetryableBlockedRpc.retryable, false);
  assert.equal(
    resolveErrorGuidance({
      code: nonRetryableBlockedRpc.code,
      status: nonRetryableBlockedRpc.status,
      retryable: nonRetryableBlockedRpc.retryable,
      message: nonRetryableBlockedRpc.error,
      locale: "zh-CN",
      client: "extension",
    }).retryRecommended,
    false,
    "non-retryable UPSTREAM_BLOCKED (e.g. DRM) must hide Retry button",
  );
  assert.equal(
    resolveErrorGuidance({
      code: "LOGIN_REQUIRED",
      retryable: true,
      message: "当前网络出口被 YouTube 要求验证，请更换节点后重试",
      locale: "zh-CN",
      client: "extension",
    }).retryRecommended,
    true,
    "YouTube LOGIN_REQUIRED with retryable=true must preserve Retry button",
  );

  // 4. L1/L3 regression guard: SidePanelApp wires parseErrorRetryable + completionNotice (no toast clobber on partial-skip ZIP)
  const spAppSrc = readFileSync(
    new URL("../src/extension/SidePanelApp.vue", import.meta.url),
    "utf8",
  );
  const spResultSrc = readFileSync(
    new URL("../src/extension/components/SidePanelResult.vue", import.meta.url),
    "utf8",
  );
  assert.match(spAppSrc, /retryable:\s*parseErrorRetryable\.value/);
  assert.match(spAppSrc, /payload\.completionNotice\?\.message/);
  assert.match(spResultSrc, /completionNotice/);
});

test("Phase 5 PR #106 closeout: top-level DRM_MAYBE_PROTECTED warnings propagate safely across contract, Web SPA, and MV3 SidePanel", async () => {
  const drmEnvelope = GOLDEN.drm_maybe_protected;
  const beforeSnapshot = JSON.stringify(drmEnvelope);

  // 1. validateMediaEnvelope keeps its untouched wire-data contract (zero mutation)
  const rawData = validateMediaEnvelope(drmEnvelope);
  assert.deepEqual(rawData, drmEnvelope.data);
  assert.equal(JSON.stringify(drmEnvelope), beforeSnapshot);
  assert.equal("warnings" in rawData, false);

  // 2. withEnvelopeWarnings attaches sanitized warnings without mutating input
  const mediaWithWarnings = withEnvelopeWarnings(rawData, drmEnvelope);
  assert.equal(mediaWithWarnings.warnings?.length, 1);
  assert.equal(mediaWithWarnings.warnings?.[0].code, "DRM_MAYBE_PROTECTED");
  assert.match(mediaWithWarnings.warnings?.[0].message || "", /DRM/);
  assert.equal(JSON.stringify(drmEnvelope), beforeSnapshot);

  // 3. No-warning envelopes return identical reference with zero overhead
  const cleanData = validateMediaEnvelope(GOLDEN.referer_and_relay_item);
  assert.equal(withEnvelopeWarnings(cleanData, GOLDEN.referer_and_relay_item), cleanData);

  // 4. Fail-closed warning sanitization: drops unknown item_id, strips control chars, deduplicates, escapes as plain text
  const dirtyEnvelope = {
    ...drmEnvelope,
    warnings: [
      { code: "DRM_MAYBE_PROTECTED", message: "Line1\r\n<img src=x onerror=alert(1)>" },
      { code: "DRM_MAYBE_PROTECTED", message: "Line1 <img src=x onerror=alert(1)>" },
      { code: "PARTIAL_RESULT", message: "Unknown item ref", item_id: "non-existent-item" },
      { code: "PARTIAL_RESULT", message: "Valid item ref", item_id: "video-drm-maybe" },
      { code: "BAD\nCODE", message: "control char in code" },
    ],
  };
  const extracted = extractEnvelopeWarnings(dirtyEnvelope, rawData);
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].code, "DRM_MAYBE_PROTECTED");
  assert.equal(extracted[0].message, "Line1 <img src=x onerror=alert(1)>");
  assert.equal(extracted[1].item_id, "video-drm-maybe");

  const merged = mergeMediaWarnings(mediaWithWarnings.warnings, [
    { code: "DRM_MAYBE_PROTECTED", message: drmEnvelope.warnings[0].message },
    { code: "PARTIAL_RESULT", message: "仅部分条目可用", item_id: "video-drm-maybe" },
  ]);
  assert.equal(merged?.length, 2);

  // 5. Shared SSOT formatting (zh-CN + en localization, honest non-bypass DRM copy)
  const zhFormatted = formatMediaWarnings(mediaWithWarnings.warnings, "zh-CN");
  assert.equal(zhFormatted.length, 1);
  assert.match(zhFormatted[0].title, /DRM/);
  assert.match(zhFormatted[0].message, /DRM/);
  const enFormatted = formatMediaWarnings(mediaWithWarnings.warnings, "en");
  assert.equal(enFormatted.length, 1);
  assert.match(enFormatted[0].title, /DRM/i);
  assert.match(enFormatted[0].message, /DRM-protected/i);
  assert.match(enFormatted[0].message, /does not bypass DRM/i);

  // 6. Real MV3 SidePanelResult.vue renders the warning banner visibly (plain text, zero v-html)
  const SidePanelResult = await loadSfc(
    new URL("../src/extension/components/SidePanelResult.vue", import.meta.url),
  );
  const spMounted = mountComponent(SidePanelResult, {
    media: mediaWithWarnings,
    workFingerprint: "vimeo:drmMaybe999000",
    isSaved: false,
    settings: {
      apiBaseUrl: "https://snap.dokitool.com",
      bearerToken: "",
      qualityPreference: "best",
      batchSaveMode: "subfolder",
      theme: "system",
      autoSyncTab: true,
    },
    resolvingItemIds: new Set(),
  });
  try {
    const banners = spMounted.findByTestId("sp-warnings-banner");
    assert.equal(banners.length, 1, "MV3 SidePanelResult must render sp-warnings-banner");
    const bannerText = spMounted.textOf(banners[0]);
    assert.match(bannerText, /可能受 DRM 加密保护/);
    assert.match(bannerText, /下载后可能无法正常播放/);
  } finally {
    spMounted.unmount();
  }

  // 7. Real Web ResultSection.vue mounts and renders warning banner in both zh-CN and en (plain interpolation, zero v-html)
  const { useVideoSelection } = await loadSfcModule(
    new URL("../src/composables/useVideoSelection.ts", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
      },
    },
  );
  const ResultSection = await loadSfc(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    {
      modules: {
        "../services/apiConfig": { apiConfig: { baseUrl: "" } },
        "./AppIcon.vue": { default: { render: (_, { attrs }) => h("i", attrs) } },
      },
    },
  );
  const store = vue.reactive({ resultData: mediaWithWarnings });
  const realSelection = useVideoSelection({ videoStore: store });
  realSelection.syncResult();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = { body: { style: {} } };
  try {
    for (const [locale, expectedTitle, expectedDesc] of [
      ["zh-CN", /可能受 DRM 加密保护/, /下载后可能无法正常播放/],
      ["en", /Possible DRM Protection/, /does not bypass DRM/],
    ]) {
      const rsMounted = mountComponent(ResultSection, {
        resultData: mediaWithWarnings,
        resultVersion: 1,
        locale,
        selection: markRaw(realSelection),
        isDownloading: false,
        resolvingIds: new Set(),
        formatNumber: (n) => String(n),
        formatDuration: (n) => String(n),
        extensionState: { connected: false, version: "", extensionId: "", capabilities: [] },
      });
      try {
        const banners = rsMounted.findByTestId("result-warnings-banner");
        assert.equal(banners.length, 1, `ResultSection (${locale}) must render result-warnings-banner`);
        const text = rsMounted.textOf(banners[0]);
        assert.match(text, expectedTitle);
        assert.match(text, expectedDesc);
      } finally {
        rsMounted.unmount();
      }
    }
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
    if (origDocument === undefined) delete globalThis.document;
    else globalThis.document = origDocument;
  }

  const resultSectionSrc = readFileSync(
    new URL("../src/components/ResultSection.vue", import.meta.url),
    "utf8",
  );
  const useVideoParserSrc = readFileSync(
    new URL("../src/composables/useVideoParser.ts", import.meta.url),
    "utf8",
  );
  const bgApiClientSrc = readFileSync(
    new URL("../src/extension/bg/apiClient.ts", import.meta.url),
    "utf8",
  );
  assert.match(resultSectionSrc, /data-testid="result-warnings-banner"/);
  assert.match(resultSectionSrc, /formatMediaWarnings\(props\.resultData\?\.warnings/);
  assert.doesNotMatch(resultSectionSrc, /v-html/);
  assert.match(useVideoParserSrc, /withEnvelopeWarnings\(/);
  assert.match(useVideoParserSrc, /extractEnvelopeWarnings\(/);
  assert.match(bgApiClientSrc, /withEnvelopeWarnings\(/);
  assert.match(bgApiClientSrc, /mergeMediaWarnings\(/);

  // 8. Real extension bg/apiClient.parseSupportedUrlInternal preserves envelope.warnings end-to-end
  const { createApiClient } = await import("../src/extension/bg/apiClient.ts");
  const apiClient = createApiClient({
    chromeApi: { runtime: { getManifest: () => ({ version: "0.1.0" }) } },
    storage: {
      getSettings: async () => ({
        apiBaseUrl: "https://snap.dokitool.com",
        bearerToken: "",
        qualityPreference: "best",
        batchSaveMode: "subfolder",
        theme: "system",
        autoSyncTab: true,
      }),
    },
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "Content-Type": "application/json" }),
      json: async () => structuredClone(drmEnvelope),
    }),
    nowFn: () => Date.now(),
    syncDynamicDnrRules: async () => [],
    sendToOffscreen: async () => {
      throw new Error("unexpected offscreen call");
    },
  });
  const extParsed = await apiClient.parseSupportedUrlInternal(
    {
      platform: "vimeo",
      url: "https://vimeo.com/999000111",
      rawUrl: "https://vimeo.com/999000111",
    },
    {
      apiBaseUrl: "https://snap.dokitool.com",
      bearerToken: "",
      qualityPreference: "best",
      batchSaveMode: "subfolder",
      theme: "system",
      autoSyncTab: true,
    },
  );
  assert.equal(extParsed.warnings?.length, 1);
  assert.equal(extParsed.warnings?.[0].code, "DRM_MAYBE_PROTECTED");
});
