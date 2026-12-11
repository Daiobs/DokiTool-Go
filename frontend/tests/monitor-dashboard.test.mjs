import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as vue from "vue";
import * as statsTypes from "../src/monitor/statsTypes.ts";
import * as monitorStorage from "../src/monitor/monitorStorage.ts";
import * as monitorViewModel from "../src/monitor/monitorViewModel.ts";
import { loadSfc } from "./helpers/loadSfc.mjs";

const { createRenderer, h, markRaw, nextTick, ref } = vue;

const __dirname = dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = resolve(__dirname, "..");

const VALID_OWNER_TOKEN = "owner_token_1234567890_abcdefghijklmnopqrstuvwxyz";
const VALID_FRIEND_TOKEN = "friend_token_1234567890_abcdefghijklmnopqrstuvwxyz";
const STALE_LOCAL_TOKEN = "stale_local_token_1234567890_abcdefghijklmnopqrst";

let MonitorApp;

const PassthroughTransition = {
  inheritAttrs: false,
  setup: (_props, { slots }) => () => slots.default?.(),
};

async function loadMonitorSfc(relPathFromTests) {
  return loadSfc(new URL(relPathFromTests, import.meta.url), {
    resolve(spec) {
      if (spec === "vue") {
        return {
          ...vue,
          Transition: PassthroughTransition,
          TransitionGroup: PassthroughTransition,
        };
      }
      return undefined;
    },
  });
}

function createMemoryWebStorage() {
  const data = new Map();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    key(index) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key) {
      data.delete(key);
    },
    setItem(key, value) {
      data.set(String(key), String(value));
    },
    _dump() {
      return Object.fromEntries(data.entries());
    },
  };
}

function createMockDocument() {
  const docListeners = new Map();
  const attrs = new Map();
  let visibilityState = "visible";
  const dataset = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === "string") {
          return attrs.get(`data-${prop}`);
        }
        return undefined;
      },
      set(_target, prop, value) {
        if (typeof prop === "string") {
          attrs.set(`data-${prop}`, String(value));
        }
        return true;
      },
      deleteProperty(_target, prop) {
        if (typeof prop === "string") {
          attrs.delete(`data-${prop}`);
        }
        return true;
      },
    },
  );

  return {
    documentElement: {
      dataset,
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
    },
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(evt, fn) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Set());
      docListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
    emitVisibility(nextState) {
      visibilityState = nextState;
      for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) {
        fn({ type: "visibilitychange" });
      }
    },
  };
}

function createMockWindow(initial = {}) {
  const replaceCalls = [];
  const location = {
    origin: initial.origin ?? "https://snap.dokitool.com",
    pathname: initial.pathname ?? "/monitor",
    search: initial.search ?? "",
    hash: initial.hash ?? "",
  };
  return {
    location,
    history: {
      replaceState(state, unused, url) {
        replaceCalls.push({ state, unused, url });
        if (typeof url === "string") {
          const hashIdx = url.indexOf("#");
          const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
          const qIdx = beforeHash.indexOf("?");
          location.pathname = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
          location.search = qIdx >= 0 ? beforeHash.slice(qIdx) : "";
          location.hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
        }
      },
    },
    _replaceCalls: replaceCalls,
  };
}

function mountSfcTree(Component, initialProps = {}, listeners = {}) {
  const element = (type, text = "") => {
    const domListeners = new Map();
    return markRaw({
      type,
      text,
      value: "",
      checked: false,
      props: {},
      children: [],
      parent: null,
      style: {},
      addEventListener(evt, fn) {
        if (!domListeners.has(evt)) domListeners.set(evt, new Set());
        domListeners.get(evt).add(fn);
      },
      removeEventListener(evt, fn) {
        domListeners.get(evt)?.delete(fn);
      },
      dispatchEvent(evtObj) {
        const set = domListeners.get(evtObj?.type);
        if (set) {
          for (const fn of [...set]) fn(evtObj);
        }
      },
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
      parent.children.splice(
        idx < 0 ? parent.children.length : idx,
        0,
        node,
      );
    },
    remove: detach,
    patchProp(node, key, _prev, value) {
      node.props[key] = value;
      if (key === "value") node.value = value ?? "";
      if (key === "checked") node.checked = Boolean(value);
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
  const flush = async () => {
    await nextTick();
    await nextTick();
  };
  const fire = async (node, eventProp, arg) => {
    assert.ok(node, `Expected target node for ${eventProp}`);
    const handler = node.props[eventProp];
    assert.ok(handler, `Expected ${eventProp} handler on <${node.type}>`);
    for (const fn of [handler].flat()) {
      await fn(arg);
    }
    await flush();
  };
  const setInputValue = async (node, value) => {
    assert.ok(node, "Expected input node");
    node.value = value;
    if (node.props["onUpdate:modelValue"]) {
      for (const fn of [node.props["onUpdate:modelValue"]].flat()) {
        await fn(value);
      }
    } else if (node.props.onInput) {
      for (const fn of [node.props.onInput].flat()) {
        await fn({ target: { value } });
      }
    }
    await flush();
  };
  const setCheckboxValue = async (node, checked) => {
    assert.ok(node, "Expected checkbox node");
    node.checked = Boolean(checked);
    if (node.props["onUpdate:modelValue"]) {
      for (const fn of [node.props["onUpdate:modelValue"]].flat()) {
        await fn(Boolean(checked));
      }
    } else if (node.props.onChange) {
      for (const fn of [node.props.onChange].flat()) {
        await fn({ target: { checked: Boolean(checked) } });
      }
    }
    await flush();
  };

  return {
    root,
    propsRef,
    textOf,
    findAll,
    findByTestId,
    flush,
    fire,
    setInputValue,
    setCheckboxValue,
    unmount() {
      app.unmount();
    },
  };
}

// ============================================================================
// Shared Rich Stats Fixture (with generic_slow & ytdlp_generic + excluded codes)
// ============================================================================

function createRichStatsSnapshot(overrides = {}) {
  const emptyBuckets = {
    "<=10": 10,
    "<=50": 40,
    "<=100": 80,
    "<=250": 120,
    "<=500": 160,
    "<=1000": 190,
    "<=2500": 210,
    "<=5000": 218,
    "<=10000": 220,
    "<=30000": 220,
    "+Inf": 220,
  };
  const emptyHist = {
    count: 220,
    sum_ms: 48_000,
    max_ms: 4200,
    buckets: emptyBuckets,
  };
  const makeDailyDate = (daysAgo) => {
    const baseMs = Date.UTC(2026, 10, 22, 0, 0, 0);
    const d = new Date(baseMs - daysAgo * 86_400_000);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  };

  const daily = [];
  for (let i = 29; i >= 0; i--) {
    const date = makeDailyDate(i);
    if (i === 0) {
      // Today: total=120, ok=108, failed=12
      // Full success rate = 108/120 = 90.0%
      // Excluded codes: bilibili RATE_LIMITED(4) + unknown INVALID_INPUT(3) + ytdlp_other UNSUPPORTED_PLATFORM(1) = 8
      // Effective total = 120 - 8 = 112 -> Effective success rate = 108/112 = 96.4285...% (96.4%)
      daily.push({
        date,
        total: 120,
        ok: 108,
        failed: 12,
        cache_hits: 38,
        shanghai_hits: 24,
        latency_ms: { p50_ms: 140, p95_ms: 820, max_ms: 3100 },
        by_platform: {
          douyin: {
            total: 50,
            ok: 49,
            failed: 1,
            by_code: { OK: 49, UPSTREAM_TIMEOUT: 1 },
            p95_ms: 420,
          },
          bilibili: {
            total: 40,
            ok: 34,
            failed: 6,
            by_code: { OK: 34, UPSTREAM_BLOCKED: 2, RATE_LIMITED: 4 },
            admission_rate_limited: 4,
            p95_ms: 910,
          },
          vimeo: {
            total: 17,
            ok: 17,
            failed: 0,
            by_code: { OK: 17 },
            p95_ms: 650,
          },
          ytdlp_other: {
            total: 10,
            ok: 8,
            failed: 2,
            by_code: { OK: 8, NO_MEDIA: 1, UNSUPPORTED_PLATFORM: 1 },
            p95_ms: 1200,
          },
          unknown: {
            total: 3,
            ok: 0,
            failed: 3,
            by_code: { INVALID_INPUT: 3 },
            p95_ms: 12,
          },
        },
      });
    } else if (i === 1) {
      daily.push({
        date,
        total: 100,
        ok: 88,
        failed: 12,
        cache_hits: 22,
        shanghai_hits: 15,
        latency_ms: { p50_ms: 180, p95_ms: 980, max_ms: 3500 },
        by_platform: {
          xiaohongshu: {
            total: 60,
            ok: 50,
            failed: 10,
            by_code: { OK: 50, UPSTREAM_BLOCKED: 6, UPSTREAM_TIMEOUT: 4 },
            p95_ms: 1100,
          },
          youtube: {
            total: 40,
            ok: 38,
            failed: 2,
            by_code: { OK: 38, CONTENT_UNAVAILABLE: 2 },
            p95_ms: 520,
          },
        },
      });
    } else if (i === 5) {
      daily.push({
        date,
        total: 40,
        ok: 38,
        failed: 2,
        cache_hits: 10,
        shanghai_hits: 4,
        latency_ms: { p50_ms: 160, p95_ms: 700, max_ms: 1900 },
        by_platform: {
          weibo: {
            total: 40,
            ok: 38,
            failed: 2,
            by_code: { OK: 38, UPSTREAM_UNAVAILABLE: 2 },
            p95_ms: 700,
          },
        },
      });
    } else if (i === 15) {
      daily.push({
        date,
        total: 30,
        ok: 27,
        failed: 3,
        cache_hits: 5,
        shanghai_hits: 0,
        latency_ms: { p50_ms: 210, p95_ms: 1500, max_ms: 4100 },
        by_platform: {
          tumblr: {
            total: 30,
            ok: 27,
            failed: 3,
            by_code: { OK: 27, UPSTREAM_TIMEOUT: 3 },
            p95_ms: 1500,
          },
        },
      });
    } else {
      daily.push({
        date,
        total: 0,
        ok: 0,
        failed: 0,
        cache_hits: 0,
        shanghai_hits: 0,
        latency_ms: { p50_ms: 0, p95_ms: 0, max_ms: 0 },
        by_platform: {},
      });
    }
  }

  const hourly = [];
  for (let hIdx = 0; hIdx < 24; hIdx++) {
    const hh = String(hIdx).padStart(2, "0");
    hourly.push({
      hour_start: `2026-11-22T${hh}:00:00+08:00`,
      total: hIdx >= 20 ? 18 : hIdx % 3 === 0 ? 6 : 2,
      ok: hIdx >= 20 ? 17 : hIdx % 3 === 0 ? 5 : 2,
      failed: hIdx >= 20 ? 1 : hIdx % 3 === 0 ? 1 : 0,
      cache_hits: hIdx >= 20 ? 7 : 1,
    });
  }

  return {
    started_at: "2026-11-20T08:00:00Z",
    generated_at: "2026-11-22T15:30:00Z",
    uptime_seconds: 199_800,
    requests: {
      total: 315,
      by_channel: { anonymous: 115, owner: 200 },
      by_platform_code_channel: [
        { platform: "douyin", code: "OK", channel: "owner", count: 120 },
        { platform: "douyin", code: "UPSTREAM_TIMEOUT", channel: "anonymous", count: 5 },
        { platform: "bilibili", code: "OK", channel: "owner", count: 80 },
        { platform: "bilibili", code: "UPSTREAM_BLOCKED", channel: "anonymous", count: 5 },
        { platform: "bilibili", code: "UNAUTHORIZED", channel: "anonymous", count: 5 },
        { platform: "vimeo", code: "OK", channel: "owner", count: 60 },
        { platform: "ytdlp_other", code: "OK", channel: "owner", count: 25 },
        { platform: "unknown", code: "INVALID_INPUT", channel: "anonymous", count: 15 },
      ],
    },
    cache: {
      enabled: true,
      entries: 64,
      bytes: 2_621_440,
      max_entries: 1000,
      max_bytes: 67_108_864,
      total: { hits: 140, misses: 60, singleflight_shared: 18, uncacheable: 12 },
      by_channel: {
        anonymous: { hits: 50, misses: 30, singleflight_shared: 6, uncacheable: 4 },
        owner: { hits: 90, misses: 30, singleflight_shared: 12, uncacheable: 8 },
      },
    },
    admission: {
      fast: {
        active: 3,
        queued: 1,
        concurrency_limit: 8,
        queue_limit: 32,
        waited: 12,
        granted: 200,
        timeout: 0,
        full: 0,
        canceled: 1,
        wait_ms_total: 420,
        wait_ms_max: 85,
      },
      slow: {
        active: 2,
        queued: 0,
        concurrency_limit: 4,
        queue_limit: 16,
        waited: 8,
        granted: 40,
        timeout: 1,
        full: 0,
        canceled: 0,
        wait_ms_total: 1200,
        wait_ms_max: 450,
      },
      generic_slow: {
        active: 1,
        queued: 2,
        concurrency_limit: 2,
        queue_limit: 8,
        waited: 5,
        granted: 18,
        timeout: 0,
        full: 1,
        canceled: 0,
        wait_ms_total: 900,
        wait_ms_max: 340,
      },
      owner: {
        active: 1,
        queued: 0,
        concurrency_limit: 6,
        queue_limit: 24,
        waited: 0,
        granted: 95,
        timeout: 0,
        full: 0,
        canceled: 0,
        wait_ms_total: 0,
        wait_ms_max: 0,
      },
    },
    api_keys: [
      {
        id: "owner-main",
        role: "owner",
        enabled: true,
        active: 1,
        slow_active: 0,
        queued: 0,
        concurrency_limit: 8,
        slow_concurrency_limit: 4,
        queue_limit: 20,
        requests_total: 200,
        ok: 196,
        errors: 4,
        cache_hits: 90,
        rate_limited: 0,
        unauthorized: 0,
        waited: 2,
        granted: 200,
        timeout: 0,
        full: 0,
        canceled: 0,
        wait_ms_total: 35,
        wait_ms_max: 20,
      },
      {
        id: "friend-alice",
        role: "friend",
        enabled: true,
        active: 0,
        slow_active: 0,
        queued: 0,
        concurrency_limit: 2,
        slow_concurrency_limit: 1,
        queue_limit: 4,
        requests_total: 42,
        ok: 39,
        errors: 3,
        cache_hits: 14,
        rate_limited: 2,
        unauthorized: 1,
        waited: 5,
        granted: 40,
        timeout: 0,
        full: 0,
        canceled: 0,
        wait_ms_total: 250,
        wait_ms_max: 110,
      },
    ],
    ytdlp: {
      enabled: true,
      concurrency_limit: 3,
      active: 1,
      waiting: 2,
      total: {
        acquired_count: 55,
        wait_count: 7,
        canceled_count: 1,
        wait_ms_total: 1800,
        wait_ms_max: 620,
        wait_ms: emptyHist,
      },
      by_channel: {
        anonymous: {
          acquired_count: 20,
          wait_count: 5,
          canceled_count: 1,
          wait_ms_total: 1400,
          wait_ms_max: 620,
          wait_ms: emptyHist,
        },
        owner: {
          acquired_count: 35,
          wait_count: 2,
          canceled_count: 0,
          wait_ms_total: 400,
          wait_ms_max: 250,
          wait_ms: emptyHist,
        },
      },
    },
    ytdlp_generic: {
      enabled: true,
      concurrency_limit: 2,
      active: 1,
      waiting: 1,
      total: {
        acquired_count: 19,
        wait_count: 3,
        canceled_count: 0,
        wait_ms_total: 750,
        wait_ms_max: 310,
        wait_ms: emptyHist,
      },
      by_channel: {
        anonymous: {
          acquired_count: 9,
          wait_count: 2,
          canceled_count: 0,
          wait_ms_total: 500,
          wait_ms_max: 310,
          wait_ms: emptyHist,
        },
        owner: {
          acquired_count: 10,
          wait_count: 1,
          canceled_count: 0,
          wait_ms_total: 250,
          wait_ms_max: 180,
          wait_ms: emptyHist,
        },
      },
    },
    shanghai: {
      enabled: true,
      mode: "pull",
      waiting_workers: 2,
      queued_tasks: 0,
      pending_tasks: 1,
      total: {
        hits: 85,
        fallbacks: 15,
        canceled: 0,
        queue_waits: 10,
        queue_granted: 10,
        queue_timeouts: 0,
        queue_wait_ms_total: 320,
        queue_wait_ms_max: 60,
      },
      by_channel: {
        anonymous: {
          hits: 30,
          fallbacks: 8,
          canceled: 0,
          queue_waits: 6,
          queue_granted: 6,
          queue_timeouts: 0,
          queue_wait_ms_total: 200,
          queue_wait_ms_max: 60,
        },
        owner: {
          hits: 55,
          fallbacks: 7,
          canceled: 0,
          queue_waits: 4,
          queue_granted: 4,
          queue_timeouts: 0,
          queue_wait_ms_total: 120,
          queue_wait_ms_max: 45,
        },
      },
      by_platform: {
        douyin: {
          hits: 60,
          fallbacks: 10,
          canceled: 0,
          queue_waits: 6,
          queue_granted: 6,
          queue_timeouts: 0,
          queue_wait_ms_total: 180,
          queue_wait_ms_max: 50,
        },
        bilibili: {
          hits: 25,
          fallbacks: 5,
          canceled: 0,
          queue_waits: 4,
          queue_granted: 4,
          queue_timeouts: 0,
          queue_wait_ms_total: 140,
          queue_wait_ms_max: 60,
        },
      },
    },
    parse_latency_ms: {
      total: emptyHist,
      by_channel: { anonymous: emptyHist, owner: emptyHist },
    },
    runtime: {
      version: "v4.1.0-prc",
      shanghai_mode: "pull",
      shanghai_bilibili: true,
      bilibili_dash: true,
      youtube_helper: true,
      xhs_transport: "chrome131",
      ytdlp_enabled: true,
      ytdlp_generic_enabled: true,
      tbvideo_pipigx: true,
      tbvideo_zuiyou: true,
      stats_persistence_enabled: true,
    },
    daily,
    hourly,
    ...overrides,
  };
}

let savedGlobals = {};

before(async () => {
  MonitorApp = await loadMonitorSfc("../src/monitor/MonitorApp.vue");
});

beforeEach(() => {
  savedGlobals = {
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    document: globalThis.document,
    window: globalThis.window,
    fetch: globalThis.fetch,
  };
  globalThis.localStorage = createMemoryWebStorage();
  globalThis.sessionStorage = createMemoryWebStorage();
  globalThis.document = createMockDocument();
  globalThis.window = createMockWindow();
});

after(() => {
  for (const [k, v] of Object.entries(savedGlobals)) {
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
});

// ============================================================================
// 1. statsTypes.ts Unit Tests (Backward Compatibility + Dual Success Rate)
// ============================================================================

test("statsTypes: validation guard supports both new (generic_slow/ytdlp_generic) and legacy snapshots, computes dual success rates & 5-window health", () => {
  const rich = createRichStatsSnapshot();
  assert.equal(statsTypes.isValidStatsSnapshot(rich), true);

  // Backward compatibility: older snapshot WITHOUT generic_slow / ytdlp_generic
  const legacy = createRichStatsSnapshot();
  delete legacy.admission.generic_slow;
  delete legacy.ytdlp_generic;
  assert.equal(statsTypes.isValidStatsSnapshot(legacy), true);

  // Reject malformed optional pools when present
  const badGenericSlow = createRichStatsSnapshot();
  badGenericSlow.admission.generic_slow = { active: "bad" };
  assert.equal(statsTypes.isValidStatsSnapshot(badGenericSlow), false);

  const badYtdlpGeneric = createRichStatsSnapshot();
  badYtdlpGeneric.ytdlp_generic = { active: NaN, concurrency_limit: 2 };
  assert.equal(statsTypes.isValidStatsSnapshot(badYtdlpGeneric), false);

  assert.equal(statsTypes.isValidStatsSnapshot(null), false);
  assert.equal(statsTypes.isValidStatsSnapshot({ ...rich, runtime: undefined }), false);
  assert.equal(statsTypes.isValidStatsSnapshot({ ...rich, daily: "bad" }), false);
  assert.equal(statsTypes.isValidStatsSnapshot({ ...rich, hourly: [{ bad: true }] }), false);

  // Excluded non-upstream codes contract (RATE_LIMITED is NEVER unconditionally excluded: J-R1)
  assert.deepEqual(
    [...statsTypes.EXCLUDED_NON_UPSTREAM_CODES].sort(),
    [
      "FORBIDDEN",
      "INVALID_INPUT",
      "METHOD_NOT_ALLOWED",
      "SCHEMA_VERSION_MISMATCH",
      "UNAUTHORIZED",
      "UNSUPPORTED_PLATFORM",
    ],
  );

  // computeEffectiveSuccessRate unit tests (Record & Map; explicit admissionRateLimited separates local vs upstream 429)
  const eff1 = statsTypes.computeEffectiveSuccessRate(
    90,
    100,
    {
      OK: 90,
      RATE_LIMITED: 4,
      INVALID_INPUT: 2,
      UNSUPPORTED_PLATFORM: 1,
      UNAUTHORIZED: 1,
      UPSTREAM_BLOCKED: 2,
    },
    { admissionRateLimited: 4, upstreamRateLimited: 0 },
  );
  assert.equal(eff1.excludedCount, 8);
  assert.equal(eff1.effectiveTotal, 92);
  assert.equal(Number(eff1.effectiveSuccessRate.toFixed(2)), 97.83);

  const effMap = statsTypes.computeEffectiveSuccessRate(
    0,
    5,
    new Map([["INVALID_INPUT", 5]]),
  );
  assert.equal(effMap.excludedCount, 5);
  assert.equal(effMap.effectiveTotal, 0);
  assert.equal(effMap.effectiveSuccessRate, null);

  // Today vs Yesterday dual success rate
  const tv = statsTypes.computeTodayVsYesterday(rich);
  assert.equal(tv.date, "2026-11-22");
  assert.equal(tv.yesterdayDate, "2026-11-21");
  assert.equal(tv.total, 120);
  assert.equal(tv.ok, 108);
  assert.equal(tv.failed, 12);
  assert.equal(tv.successRate, 90);
  assert.equal(tv.excludedCount, 9); // 4 admission_429 + 4 client_4xx + 1 NO_MEDIA
  assert.equal(tv.effectiveTotal, 111); // 120 - 9
  assert.equal(Number(tv.effectiveSuccessRate.toFixed(1)), 97.3);
  assert.equal(tv.deltaTotal, 20);
  assert.equal(tv.deltaRatePct, 2); // 90.0 - 88.0

  // 5-window platform health aggregation + per-platform effective rate
  const todayRows = statsTypes.aggregatePlatformHealth(rich, "today");
  assert.deepEqual(
    todayRows.map((r) => r.platform),
    ["douyin", "bilibili", "vimeo", "ytdlp_other", "unknown"],
  );
  const biliRow = todayRows.find((r) => r.platform === "bilibili");
  assert.ok(biliRow);
  assert.equal(biliRow.label, "B站");
  assert.equal(biliRow.successRate, 85); // 34 / 40
  assert.equal(biliRow.excludedCount, 4); // RATE_LIMITED: 4
  assert.equal(biliRow.effectiveTotal, 36); // 40 - 4
  assert.equal(Number(biliRow.effectiveSuccessRate.toFixed(1)), 94.4); // 34 / 36

  const unknownToday = todayRows.find((r) => r.platform === "unknown");
  assert.ok(unknownToday);
  assert.equal(unknownToday.label, "无效输入 / 未路由");
  assert.equal(unknownToday.excludedCount, 3);
  assert.equal(unknownToday.effectiveTotal, 0);
  assert.equal(unknownToday.effectiveSuccessRate, null);

  // 14 core platform labels (self-contained, zero extension import)
  assert.equal(statsTypes.formatStatsPlatformLabel("douyin"), "抖音");
  assert.equal(statsTypes.formatStatsPlatformLabel("bilibili"), "B站");
  assert.equal(statsTypes.formatStatsPlatformLabel("weibo"), "微博");
  assert.equal(statsTypes.formatStatsPlatformLabel("toutiao"), "今日头条");
  assert.equal(statsTypes.formatStatsPlatformLabel("kuaishou"), "快手");
  assert.equal(statsTypes.formatStatsPlatformLabel("pipixia"), "皮皮虾");
  assert.equal(statsTypes.formatStatsPlatformLabel("pipigx"), "皮皮搞笑");
  assert.equal(statsTypes.formatStatsPlatformLabel("zuiyou"), "最右");
  assert.equal(statsTypes.formatStatsPlatformLabel("xiaohongshu"), "小红书");
  assert.equal(statsTypes.formatStatsPlatformLabel("x"), "X / Twitter");
  assert.equal(statsTypes.formatStatsPlatformLabel("youtube"), "YouTube");
  assert.equal(statsTypes.formatStatsPlatformLabel("instagram"), "Instagram");
  assert.equal(statsTypes.formatStatsPlatformLabel("facebook"), "Facebook");
  assert.equal(statsTypes.formatStatsPlatformLabel("tumblr"), "Tumblr");
  // Tier-2 friendly names, special error buckets & Title-Case fallback
  assert.equal(statsTypes.formatStatsPlatformLabel("ytdlp_other"), "其他站点 (yt-dlp)");
  assert.equal(statsTypes.formatStatsPlatformLabel("ytdlp_unmatched"), "未匹配站点 (Tier-2)");
  assert.equal(statsTypes.formatStatsPlatformLabel("unknown"), "无效输入 / 未路由");
  assert.equal(statsTypes.formatStatsPlatformLabel("vimeo"), "Vimeo");
  assert.equal(statsTypes.formatStatsPlatformLabel("tiktok"), "TikTok");
  assert.equal(statsTypes.formatStatsPlatformLabel("tedtalk"), "TED");
  assert.equal(statsTypes.formatStatsPlatformLabel("ted_talk"), "TED");
  assert.equal(statsTypes.formatStatsPlatformLabel("archiveorg"), "Internet Archive");
  assert.equal(statsTypes.formatStatsPlatformLabel("archive_org"), "Internet Archive");
  assert.equal(statsTypes.formatStatsPlatformLabel("dailymotion"), "Dailymotion");
  assert.equal(statsTypes.formatStatsPlatformLabel("soundcloud"), "SoundCloud");
  assert.equal(statsTypes.formatStatsPlatformLabel("twitch"), "Twitch");
  assert.equal(statsTypes.formatStatsPlatformLabel("reddit"), "Reddit");
  assert.equal(statsTypes.formatStatsPlatformLabel("pinterest"), "Pinterest");
  assert.equal(statsTypes.formatStatsPlatformLabel("vk"), "VK");
  assert.equal(statsTypes.formatStatsPlatformLabel("nicovideo"), "Niconico");
  assert.equal(statsTypes.formatStatsPlatformLabel("rutube"), "RuTube");
  assert.equal(statsTypes.formatStatsPlatformLabel("okru"), "OK.ru");
  assert.equal(statsTypes.formatStatsPlatformLabel("kick"), "Kick");
  assert.equal(statsTypes.formatStatsPlatformLabel("bandcamp"), "Bandcamp");
  assert.equal(statsTypes.formatStatsPlatformLabel("my_custom_site"), "My Custom Site");
  assert.equal(statsTypes.formatStatsPlatformLabel("nebula"), "Nebula");
  assert.equal(statsTypes.formatStatsPlatformLabel("site_17live"), "17live");

  // Version badge formatting (40-char SHA -> 7-char, short non-SHA preserved)
  const fullSha = "0a3e4d4123456789abcdef0123456789abcdef01";
  assert.deepEqual(statsTypes.formatMonitorVersionBadge(fullSha), {
    display: "0a3e4d4",
    full: fullSha,
    isShortened: true,
  });
  assert.deepEqual(statsTypes.formatMonitorVersionBadge("abcdef012345"), {
    display: "abcdef0",
    full: "abcdef012345",
    isShortened: true,
  });
  assert.deepEqual(statsTypes.formatMonitorVersionBadge(`${fullSha}-dirty`), {
    display: "0a3e4d4-dirty",
    full: `${fullSha}-dirty`,
    isShortened: true,
  });
  assert.deepEqual(statsTypes.formatMonitorVersionBadge("dev"), {
    display: "dev",
    full: "dev",
    isShortened: false,
  });
  assert.deepEqual(statsTypes.formatMonitorVersionBadge("v4.1.0-prc"), {
    display: "v4.1.0-prc",
    full: "v4.1.0-prc",
    isShortened: false,
  });
  assert.deepEqual(statsTypes.formatMonitorVersionBadge(""), {
    display: "unknown",
    full: "unknown",
    isShortened: false,
  });

  // since_start window effective rate excludes UNAUTHORIZED & INVALID_INPUT
  const sinceStartRows = statsTypes.aggregatePlatformHealth(rich, "since_start");
  const biliSinceStart = sinceStartRows.find((r) => r.platform === "bilibili");
  assert.ok(biliSinceStart);
  assert.equal(biliSinceStart.total, 90);
  assert.equal(biliSinceStart.excludedCount, 5); // UNAUTHORIZED: 5
  assert.equal(biliSinceStart.effectiveTotal, 85);
  assert.equal(Number(biliSinceStart.effectiveSuccessRate.toFixed(1)), 94.1);

  // Formatters & SVG charts
  assert.equal(statsTypes.formatUptimeDuration(0), "0秒");
  assert.equal(statsTypes.formatUptimeDuration(199_800), "2天 7小时 30分");
  assert.equal(statsTypes.formatPercent(0, 0), "—");
  assert.equal(statsTypes.formatPercent(108, 120), "90.0%");
  assert.equal(statsTypes.formatBytesCompact(2_621_440), "2.5 MB");
  assert.equal(statsTypes.formatShanghaiHourLabel("2026-11-22T00:00:00Z"), "08:00");
  assert.equal(statsTypes.resolveYtdlpQueuedCount(rich.ytdlp_generic), 1);

  const chart7 = statsTypes.buildDailyChartPoints(rich.daily, 7);
  assert.equal(chart7.points.length, 7);
  assert.ok(chart7.ratePathD.includes("M"));
  const chart30 = statsTypes.buildDailyChartPoints(rich.daily, 30);
  assert.equal(chart30.points.length, 30);
  const hourlyGeom = statsTypes.buildHourlyChartPoints(rich.hourly);
  assert.equal(hourlyGeom.points.length, 24);
});

// ============================================================================
// 2. monitorStorage.ts Unit Tests (Dual-Tier Storage, Validation, Fetch)
// ============================================================================

test("monitorStorage: dual-tier storage semantics, theme sync, URL strip, token validation, and cookie-free same-origin fetch", async () => {
  // Theme cycle & DOM attribute sync
  assert.equal(monitorStorage.readMonitorTheme(), "system");
  assert.equal(monitorStorage.getNextMonitorTheme("system"), "light");
  assert.equal(monitorStorage.getNextMonitorTheme("light"), "dark");
  assert.equal(monitorStorage.getNextMonitorTheme("dark"), "system");

  // Auto-refresh preference persistence (defaults false, safe round-trip)
  assert.equal(monitorStorage.readMonitorAutoRefresh(), false);
  monitorStorage.writeMonitorAutoRefresh(true);
  assert.equal(
    globalThis.localStorage.getItem(monitorStorage.MONITOR_AUTO_REFRESH_STORAGE_KEY),
    "1",
  );
  assert.equal(monitorStorage.readMonitorAutoRefresh(), true);
  monitorStorage.writeMonitorAutoRefresh(false);
  assert.equal(monitorStorage.readMonitorAutoRefresh(), false);

  monitorStorage.writeMonitorTheme("dark");
  assert.equal(monitorStorage.readMonitorTheme(), "dark");
  monitorStorage.applyMonitorTheme("dark");
  assert.equal(globalThis.document.documentElement.getAttribute("data-theme"), "dark");
  monitorStorage.applyMonitorTheme("system");
  assert.equal(globalThis.document.documentElement.getAttribute("data-theme"), null);

  // Dual-tier token storage: session default clears stale localStorage
  globalThis.localStorage.setItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY, STALE_LOCAL_TOKEN);
  assert.deepEqual(monitorStorage.readStoredOwnerToken(), {
    token: STALE_LOCAL_TOKEN,
    source: "local",
  });

  const savedSession = monitorStorage.saveOwnerToken(VALID_OWNER_TOKEN, false);
  assert.equal(savedSession, "session");
  assert.equal(
    globalThis.sessionStorage.getItem(monitorStorage.OWNER_TOKEN_SESSION_KEY),
    VALID_OWNER_TOKEN,
  );
  assert.equal(
    globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
    null,
    "remember=false must actively wipe stale localStorage credential",
  );
  assert.deepEqual(monitorStorage.readStoredOwnerToken(), {
    token: VALID_OWNER_TOKEN,
    source: "session",
  });

  // Opt-in remember=true writes localStorage & wipes sessionStorage
  const savedLocal = monitorStorage.saveOwnerToken(VALID_OWNER_TOKEN, true);
  assert.equal(savedLocal, "local");
  assert.equal(
    globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
    VALID_OWNER_TOKEN,
  );
  assert.equal(
    globalThis.sessionStorage.getItem(monitorStorage.OWNER_TOKEN_SESSION_KEY),
    null,
    "remember=true must wipe sessionStorage so source unambiguously reports local",
  );
  assert.deepEqual(monitorStorage.readStoredOwnerToken(), {
    token: VALID_OWNER_TOKEN,
    source: "local",
  });

  // Priority: if both somehow exist, session wins over local
  globalThis.sessionStorage.setItem(
    monitorStorage.OWNER_TOKEN_SESSION_KEY,
    VALID_FRIEND_TOKEN,
  );
  assert.deepEqual(monitorStorage.readStoredOwnerToken(), {
    token: VALID_FRIEND_TOKEN,
    source: "session",
  });

  // Clear wipes BOTH
  monitorStorage.clearStoredOwnerToken();
  assert.equal(
    globalThis.sessionStorage.getItem(monitorStorage.OWNER_TOKEN_SESSION_KEY),
    null,
  );
  assert.equal(
    globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
    null,
  );
  assert.deepEqual(monitorStorage.readStoredOwnerToken(), {
    token: "",
    source: null,
  });

  // URL strip query & hash
  globalThis.window = createMockWindow({
    pathname: "/monitor",
    search: "?token=leak",
    hash: "#secret",
  });
  assert.equal(monitorStorage.stripUrlQueryAndHash(), true);
  assert.equal(globalThis.window.location.pathname, "/monitor");
  assert.equal(globalThis.window.location.search, "");
  assert.equal(globalThis.window.location.hash, "");
  assert.equal(monitorStorage.stripUrlQueryAndHash(), false);

  // Token validation (32..512 printable ASCII 33..126, trims leading/trailing whitespace)
  assert.equal(monitorStorage.validateOwnerBearerToken("").ok, false);
  assert.equal(monitorStorage.validateOwnerBearerToken("a".repeat(31)).ok, false);
  assert.equal(monitorStorage.validateOwnerBearerToken("a".repeat(513)).ok, false);
  assert.equal(
    monitorStorage.validateOwnerBearerToken("a".repeat(16) + " " + "b".repeat(16)).ok,
    false,
  );
  assert.equal(
    monitorStorage.validateOwnerBearerToken("a".repeat(31) + "\n").ok,
    false,
  );
  assert.equal(
    monitorStorage.validateOwnerBearerToken("a".repeat(32) + "中").ok,
    false,
  );
  const validTrimmed = monitorStorage.validateOwnerBearerToken(
    `  ${"A".repeat(32)}  `,
  );
  assert.equal(validTrimmed.ok, true);
  assert.equal(validTrimmed.token, "A".repeat(32));
  assert.equal(monitorStorage.validateOwnerBearerToken("z".repeat(512)).ok, true);

  // Same-origin fetch contract (200 / 401 / 500 / malformed)
  const sampleStats = createRichStatsSnapshot();
  const fetchCalls = [];
  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    const auth = init?.headers?.Authorization || "";
    if (auth === `Bearer ${VALID_OWNER_TOKEN}`) {
      return new Response(
        JSON.stringify({ schema_version: "1.0", code: "OK", data: sampleStats }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (auth === `Bearer ${VALID_FRIEND_TOKEN}`) {
      return new Response(
        JSON.stringify({ schema_version: "1.0", code: "UNAUTHORIZED" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }
    if (auth === "Bearer malformed_token_1234567890_abcdefghijklmnop") {
      return new Response(
        JSON.stringify({ schema_version: "1.0", code: "OK", data: { invalid: 1 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("server error", { status: 500 });
  };

  const okRes = await monitorStorage.fetchSameOriginOwnerStats(
    VALID_OWNER_TOKEN,
    mockFetch,
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.stats.runtime.version, "v4.1.0-prc");
  assert.equal(fetchCalls[0].url, "/api/stats?schema_version=1.0");
  assert.equal(fetchCalls[0].init.method, "GET");
  assert.equal(fetchCalls[0].init.credentials, "omit");
  assert.equal(fetchCalls[0].init.cache, "no-store");
  assert.equal(fetchCalls[0].init.referrerPolicy, "no-referrer");
  assert.equal(fetchCalls[0].init.headers.Authorization, `Bearer ${VALID_OWNER_TOKEN}`);
  assert.equal(fetchCalls[0].init.headers.Accept, "application/json");

  const unauthRes = await monitorStorage.fetchSameOriginOwnerStats(
    VALID_FRIEND_TOKEN,
    mockFetch,
  );
  assert.equal(unauthRes.ok, false);
  assert.equal(unauthRes.kind, "unauthorized");
  assert.equal(unauthRes.status, 401);
  assert.equal(
    unauthRes.message,
    "HTTP 401：当前凭据无效或非 owner 角色（/api/stats 仅对 owner 开放）",
  );

  const badShapeRes = await monitorStorage.fetchSameOriginOwnerStats(
    "malformed_token_1234567890_abcdefghijklmnop",
    mockFetch,
  );
  assert.equal(badShapeRes.ok, false);
  assert.equal(badShapeRes.kind, "error");

  const err500Res = await monitorStorage.fetchSameOriginOwnerStats(
    "server_error_token_1234567890_abcdefghijklmno",
    mockFetch,
  );
  assert.equal(err500Res.ok, false);
  assert.equal(err500Res.kind, "error");
  assert.equal(err500Res.status, 500);
});

// ============================================================================
// 3. Static CSP, Security & Isolation Audit
// ============================================================================

test("static CSP & isolation audit: zero inline script/style/v-show/v-html and zero ../extension imports across all src/monitor/** files", () => {
  const monitorHtml = readFileSync(resolve(FRONTEND_DIR, "monitor.html"), "utf8");
  const monitorDir = resolve(FRONTEND_DIR, "src/monitor");

  const requiredMonitorFiles = [
    "MonitorApp.vue",
    "components/YouTubeHelperCard.vue",
    "components/ProtectionPolicySection.vue",
    "monitor.css",
    "statsTypes.ts",
    "statsValidation.ts",
    "chartGeometry.ts",
    "monitorStorage.ts",
    "main.ts",
  ];

  const walkMonitorRelFiles = (dir, prefix = "") => {
    const out = [];
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        out.push(...walkMonitorRelFiles(resolve(dir, ent.name), rel));
      } else if (ent.isFile()) {
        out.push(rel);
      }
    }
    return out.sort();
  };

  const allMonitorRelFiles = walkMonitorRelFiles(monitorDir);
  for (const reqFile of requiredMonitorFiles) {
    assert.equal(
      allMonitorRelFiles.includes(reqFile),
      true,
      `expected ${reqFile} to exist under src/monitor/`,
    );
  }

  // monitor.html meta hardening
  assert.match(
    monitorHtml,
    /<meta\s+name="robots"\s+content="noindex,\s*nofollow,\s*noarchive"\s*\/>/i,
  );
  assert.match(
    monitorHtml,
    /<meta\s+name="referrer"\s+content="no-referrer"\s*\/>/i,
  );
  assert.match(monitorHtml, /http-equiv="Content-Security-Policy"/i);
  assert.match(monitorHtml, /default-src 'none'/);
  assert.match(monitorHtml, /script-src 'self'/);
  assert.match(monitorHtml, /style-src 'self'/);
  assert.match(monitorHtml, /connect-src 'self'/);
  assert.match(monitorHtml, /base-uri 'none'/);
  assert.match(monitorHtml, /form-action 'none'/);
  assert.equal(
    monitorHtml.includes("frame-ancestors"),
    false,
    "<meta> CSP must NOT include frame-ancestors (triggers Chrome console warning)",
  );
  assert.equal(monitorHtml.includes("unsafe-inline"), false);
  assert.equal(/\bstyle\s*=/i.test(monitorHtml), false);

  // Every <script> in monitor.html must reference external src=
  const scriptTags = monitorHtml.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
  assert.equal(scriptTags.length, 1);
  assert.match(scriptTags[0], /\bsrc="\/src\/monitor\/main\.ts"/);
  assert.match(scriptTags[0], />\s*<\/script>/);

  // Scan ALL files under src/monitor/ for strict CSP, read-only & zero extension coupling
  for (const relPath of allMonitorRelFiles) {
    const content = readFileSync(resolve(monitorDir, relPath), "utf8");
    assert.equal(/\bstyle\s*=/i.test(content), false, `${relPath}: zero inline style=`);
    assert.equal(/:style\s*=/i.test(content), false, `${relPath}: zero dynamic :style=`);
    assert.equal(/v-bind:style/i.test(content), false, `${relPath}: zero v-bind:style`);
    assert.equal(
      /\bv-show\b/i.test(content),
      false,
      `${relPath}: zero v-show (violates strict CSP style-src 'self')`,
    );
    assert.equal(/\bv-html\b/i.test(content), false, `${relPath}: zero v-html`);
    assert.equal(/\binnerHTML\b/.test(content), false, `${relPath}: zero innerHTML`);
    assert.equal(
      content.includes("../extension") || content.includes("../../extension"),
      false,
      `${relPath}: must not import anything from ../extension/* or ../../extension/*`,
    );
    if (relPath.endsWith(".vue")) {
      assert.equal(
        content.includes("扩展侧边栏"),
        false,
        `${relPath}: zero extension sidebar copy`,
      );
      assert.equal(
        content.includes("点击右上角「设置」"),
        false,
        `${relPath}: zero extension settings copy`,
      );
      assert.equal(
        content.includes("chrome-extension://"),
        false,
        `${relPath}: zero chrome-extension:// URLs`,
      );
    }
  }
});

// ============================================================================
// 4. Mounted MonitorApp.vue Full Flow (Locked, 401, 200 Dual Rate, 6 Pools, Lock)
// ============================================================================

test("MonitorApp.vue: locked state machine, 401 exact banner, 200 session unlock, dual rate, 6 pools, sorting, visibility pause, and lock wipe", async () => {
  const sampleStats = createRichStatsSnapshot();
  const fetchCalls = [];
  let forceRefresh401 = false;

  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    const auth = init?.headers?.Authorization || "";
    if (!forceRefresh401 && auth === `Bearer ${VALID_OWNER_TOKEN}`) {
      return new Response(
        JSON.stringify({ schema_version: "1.0", code: "OK", data: sampleStats }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ schema_version: "1.0", code: "UNAUTHORIZED" }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
  };

  // Pre-seed stale localStorage token? No — first verify completely cold locked state!
  const mounted = mountSfcTree(MonitorApp);
  try {
    await mounted.flush();

    // A. Locked state: 0 fetches, neutral badge, NO owner badge, NO refresh/auto-refresh/lock buttons, 0 stats
    assert.equal(fetchCalls.length, 0);
    assert.equal(mounted.findByTestId("monitor-unlock-form").length, 1);
    assert.equal(mounted.findByTestId("monitor-locked-badge").length, 1);
    assert.match(
      mounted.textOf(mounted.findByTestId("monitor-locked-badge")[0]),
      /未解锁 · 需 Owner 鉴权/,
    );
    assert.equal(mounted.findByTestId("monitor-owner-badge").length, 0);
    assert.equal(mounted.findByTestId("monitor-refresh-btn").length, 0);
    assert.equal(mounted.findByTestId("monitor-auto-refresh-toggle").length, 0);
    assert.equal(mounted.findByTestId("monitor-lock-btn").length, 0);
    assert.equal(mounted.findByTestId("monitor-theme-toggle").length, 1);
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 0);
    assert.equal(mounted.findByTestId("section-runtime-pools").length, 0);
    assert.equal(mounted.findByTestId("section-charts").length, 0);
    assert.equal(mounted.findByTestId("section-platform-health").length, 0);
    assert.equal(mounted.findByTestId("section-api-keys").length, 0);

    // Input starts masked (password) & remember checkbox defaults to unchecked
    const tokenInput = mounted.findByTestId("monitor-token-input")[0];
    const visBtn = mounted.findByTestId("monitor-token-visibility-btn")[0];
    const rememberBox = mounted.findByTestId("monitor-remember-checkbox")[0];
    const form = mounted.findByTestId("monitor-unlock-form")[0];

    assert.equal(tokenInput.props.type, "password");
    assert.equal(Boolean(rememberBox.checked), false);
    await mounted.fire(visBtn, "onClick");
    assert.equal(mounted.findByTestId("monitor-token-input")[0].props.type, "text");
    await mounted.fire(visBtn, "onClick");
    assert.equal(mounted.findByTestId("monitor-token-input")[0].props.type, "password");

    // Client-side validation rejects short token with ZERO network fetch
    await mounted.setInputValue(tokenInput, "too-short");
    await mounted.fire(form, "onSubmit", { preventDefault() {} });
    assert.equal(fetchCalls.length, 0);
    assert.equal(mounted.findByTestId("monitor-auth-error").length, 1);

    // B. 401 unlock failure with valid-length friend token
    await mounted.setInputValue(tokenInput, VALID_FRIEND_TOKEN);
    await mounted.fire(form, "onSubmit", { preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    await mounted.flush();

    assert.equal(fetchCalls.length, 1);
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 0);
    assert.equal(mounted.findByTestId("monitor-owner-badge").length, 0);
    const errEl = mounted.findByTestId("monitor-auth-error")[0];
    assert.ok(errEl);
    assert.equal(
      mounted.textOf(errEl).trim(),
      "HTTP 401：当前凭据无效或非 owner 角色（/api/stats 仅对 owner 开放）",
    );
    assert.equal(mounted.textOf().includes(VALID_FRIEND_TOKEN), false);
    assert.equal(
      globalThis.sessionStorage.getItem(monitorStorage.OWNER_TOKEN_SESSION_KEY),
      null,
    );
    assert.equal(
      globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
      null,
    );

    // C. 200 unlock with remember UNCHECKED -> sessionStorage only + wipes stale localStorage
    globalThis.localStorage.setItem(
      monitorStorage.OWNER_TOKEN_LOCAL_KEY,
      STALE_LOCAL_TOKEN,
    );
    await mounted.setInputValue(tokenInput, VALID_OWNER_TOKEN);
    await mounted.fire(form, "onSubmit", { preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    await mounted.flush();

    assert.equal(
      globalThis.sessionStorage.getItem(monitorStorage.OWNER_TOKEN_SESSION_KEY),
      VALID_OWNER_TOKEN,
    );
    assert.equal(
      globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
      null,
      "unlocking with remember=false must wipe stale localStorage key",
    );

    // Topbar transitioned cleanly to unlocked state
    assert.equal(mounted.findByTestId("monitor-locked-badge").length, 0);
    assert.equal(mounted.findByTestId("monitor-owner-badge").length, 1);
    assert.match(
      mounted.textOf(mounted.findByTestId("monitor-credential-source")[0]),
      /会话级凭据/,
    );
    assert.equal(mounted.findByTestId("monitor-refresh-btn").length, 1);
    assert.equal(mounted.findByTestId("monitor-auto-refresh-toggle").length, 1);
    assert.equal(mounted.findByTestId("monitor-lock-btn").length, 1);

    // Raw owner token NEVER appears in rendered DOM text
    assert.equal(mounted.textOf().includes(VALID_OWNER_TOKEN), false);

    // Zero inline style props on any rendered element
    const nodesWithInlineStyle = mounted.findAll(
      (n) => n.props && ("style" in n.props || Object.keys(n.style || {}).length > 0),
    );
    assert.equal(
      nodesWithInlineStyle.length,
      0,
      "strict CSP requires zero inline style mutations on rendered nodes",
    );

    // All 5 sections rendered
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 1);
    assert.equal(mounted.findByTestId("section-runtime-pools").length, 1);
    assert.equal(mounted.findByTestId("section-charts").length, 1);
    assert.equal(mounted.findByTestId("section-platform-health").length, 1);
    assert.equal(mounted.findByTestId("section-api-keys").length, 1);

    // Dual success rate KPI check (Primary SLA 97.3% excluding 9 incl. NO_MEDIA + Secondary Raw 90.0% 108/120)
    const rateCardText = mounted.textOf(mounted.findByTestId("kpi-success-rate")[0]);
    assert.match(rateCardText, /SLA 口径/);
    assert.match(rateCardText, /97\.3%/);
    const effRateText = mounted.textOf(
      mounted.findByTestId("kpi-effective-success-rate")[0],
    );
    assert.match(effRateText, /97\.3%/);
    const rawRateText = mounted.textOf(
      mounted.findByTestId("kpi-raw-success-rate")[0],
    );
    assert.match(rawRateText, /全量原始/);
    assert.match(rawRateText, /90\.0%/);
    assert.match(rawRateText, /108\/120/);
    const exclText = mounted.textOf(mounted.findByTestId("kpi-sla-exclusions")[0]);
    assert.match(exclText, /准入 429 4/);
    assert.match(exclText, /调用方 4xx 4/);

    // All 6 concurrency pools rendered (including generic_slow & ytdlp_generic)
    const poolIds = mounted
      .findAll((n) => Boolean(n.props?.["data-pool-id"]))
      .map((n) => n.props["data-pool-id"]);
    assert.deepEqual(poolIds, [
      "fast",
      "slow",
      "generic_slow",
      "owner",
      "ytdlp",
      "ytdlp_generic",
    ]);

    // SVG charts 7d / 30d & 24h
    assert.equal(mounted.findByTestId("daily-bar-group").length, 7);
    assert.equal(mounted.findByTestId("hourly-bar-group").length, 24);
    await mounted.fire(mounted.findByTestId("daily-range-30d")[0], "onClick");
    assert.equal(mounted.findByTestId("daily-bar-group").length, 30);

    // Platform health effective rate column & sorting
    const biliRowNode = mounted
      .findByTestId("platform-health-row")
      .find((n) => n.props["data-platform"] === "bilibili");
    assert.ok(biliRowNode);
    assert.match(mounted.textOf(biliRowNode), /85\.0%/); // full rate
    assert.match(mounted.textOf(biliRowNode), /94\.4%/); // effective rate

    const sortEffBtn = mounted.findByTestId("sort-effective-success-rate")[0];
    await mounted.fire(sortEffBtn, "onClick");
    const sortedPlatformsDesc = mounted
      .findByTestId("platform-health-row")
      .map((n) => n.props["data-platform"]);
    assert.equal(sortedPlatformsDesc[0], "vimeo"); // 100.0%
    assert.equal(sortedPlatformsDesc[sortedPlatformsDesc.length - 1], "unknown"); // null

    // Visibility pause/resume on 30s auto-refresh
    const autoBtn = mounted.findByTestId("monitor-auto-refresh-toggle")[0];
    await mounted.fire(autoBtn, "onClick");
    assert.match(mounted.textOf(autoBtn), /30s 自动刷新：开/);

    const callsBeforeHide = fetchCalls.length;
    globalThis.document.emitVisibility("hidden");
    await mounted.flush();
    assert.match(mounted.textOf(autoBtn), /30s 自动刷新：已暂停/);
    assert.equal(fetchCalls.length, callsBeforeHide);

    globalThis.document.emitVisibility("visible");
    await new Promise((r) => setTimeout(r, 20));
    await mounted.flush();
    assert.equal(fetchCalls.length, callsBeforeHide + 1);

    // D. 401 during manual refresh while unlocked -> auto-locks & wipes storage
    forceRefresh401 = true;
    await mounted.fire(mounted.findByTestId("monitor-refresh-btn")[0], "onClick");
    await new Promise((r) => setTimeout(r, 20));
    await mounted.flush();

    assert.equal(mounted.findByTestId("monitor-unlock-form").length, 1);
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 0);
    assert.equal(
      mounted.textOf(mounted.findByTestId("monitor-auth-error")[0]).trim(),
      "HTTP 401：当前凭据无效或非 owner 角色（/api/stats 仅对 owner 开放）",
    );
    assert.equal(
      globalThis.sessionStorage.getItem(monitorStorage.OWNER_TOKEN_SESSION_KEY),
      null,
    );
  } finally {
    mounted.unmount();
  }
});

test("MonitorApp.vue: remember-device unlock stores in localStorage, manual lock wipes both storages, and legacy snapshots without generic pools still render 6 pools safely", async () => {
  const legacyStats = createRichStatsSnapshot();
  delete legacyStats.admission.generic_slow;
  delete legacyStats.ytdlp_generic;

  globalThis.fetch = async (_url, init) => {
    if (init?.headers?.Authorization === `Bearer ${VALID_OWNER_TOKEN}`) {
      return new Response(
        JSON.stringify({ schema_version: "1.0", code: "OK", data: legacyStats }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("{}", { status: 401 });
  };

  const mounted = mountSfcTree(MonitorApp);
  try {
    await mounted.flush();

    const tokenInput = mounted.findByTestId("monitor-token-input")[0];
    const rememberBox = mounted.findByTestId("monitor-remember-checkbox")[0];
    const form = mounted.findByTestId("monitor-unlock-form")[0];

    await mounted.setInputValue(tokenInput, VALID_OWNER_TOKEN);
    await mounted.setCheckboxValue(rememberBox, true);
    await mounted.fire(form, "onSubmit", { preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    await mounted.flush();

    assert.equal(
      globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
      VALID_OWNER_TOKEN,
    );
    assert.equal(
      globalThis.sessionStorage.getItem(monitorStorage.OWNER_TOKEN_SESSION_KEY),
      null,
    );
    assert.match(
      mounted.textOf(mounted.findByTestId("monitor-credential-source")[0]),
      /本机已记住/,
    );

    // Legacy snapshot without generic_slow / ytdlp_generic renders 6 pool rows cleanly with 0 fallback
    const poolNodes = mounted.findAll((n) => Boolean(n.props?.["data-pool-id"]));
    assert.equal(poolNodes.length, 6);
    const genericSlowNode = poolNodes.find(
      (n) => n.props["data-pool-id"] === "generic_slow",
    );
    assert.ok(genericSlowNode);
    assert.match(mounted.textOf(genericSlowNode), /活跃 0 \/ 0/);

    // Click "锁定 / 清除凭据" -> wipes both storages, clears stats, returns to unlock card
    await mounted.fire(mounted.findByTestId("monitor-lock-btn")[0], "onClick");

    assert.equal(
      globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
      null,
    );
    assert.equal(
      globalThis.sessionStorage.getItem(monitorStorage.OWNER_TOKEN_SESSION_KEY),
      null,
    );
    assert.equal(mounted.findByTestId("monitor-unlock-form").length, 1);
    assert.equal(mounted.findByTestId("monitor-locked-badge").length, 1);
    assert.equal(mounted.findByTestId("monitor-owner-badge").length, 0);
    assert.equal(mounted.findByTestId("monitor-refresh-btn").length, 0);
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("MonitorApp.vue: auto-unlocks from pre-stored localStorage token and strips URL query/hash on mount", async () => {
  const sampleStats = createRichStatsSnapshot();
  globalThis.window = createMockWindow({
    pathname: "/monitor",
    search: "?token=should_be_stripped",
    hash: "#frag",
  });
  globalThis.localStorage.setItem(
    monitorStorage.OWNER_TOKEN_LOCAL_KEY,
    VALID_OWNER_TOKEN,
  );
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: sampleStats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    assert.equal(globalThis.window.location.search, "");
    assert.equal(globalThis.window.location.hash, "");
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 1);
    assert.match(
      mounted.textOf(mounted.findByTestId("monitor-credential-source")[0]),
      /本机已记住/,
    );
  } finally {
    mounted.unmount();
  }
});

test("MonitorApp.vue: 40-char SHA version copy, process-memory copy, Shanghai by_platform, pool semantics, home link, and persisted auto-refresh", async () => {
  const fullSha = "0a3e4d4123456789abcdef0123456789abcdef01";
  const sampleStats = createRichStatsSnapshot();
  sampleStats.runtime.version = fullSha;
  // Simulate post-restart state where persisted today shanghai_hits (24) > in-memory hits (5)
  sampleStats.shanghai.total.hits = 5;
  sampleStats.shanghai.total.fallbacks = 2;
  sampleStats.shanghai.by_platform.douyin.hits = 4;
  sampleStats.shanghai.by_platform.douyin.fallbacks = 1;
  sampleStats.shanghai.by_platform.bilibili.hits = 1;
  sampleStats.shanghai.by_platform.bilibili.fallbacks = 1;

  // Pre-seed auto-refresh preference BEFORE mounting locked -> must make 0 fetches while locked!
  monitorStorage.writeMonitorAutoRefresh(true);

  const copiedTexts = [];
  const prevNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        async writeText(txt) {
          copiedTexts.push(txt);
        },
      },
    },
  });

  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: sampleStats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const mounted = mountSfcTree(MonitorApp);
  try {
    await mounted.flush();

    // 1) Locked state: 0 fetches even with persisted auto-refresh=true, and top-bar origin is <a href="/">
    assert.equal(fetchCalls.length, 0);
    const homeLink = mounted.findByTestId("monitor-home-link")[0];
    assert.ok(homeLink);
    assert.equal(homeLink.type, "a");
    assert.equal(homeLink.props.href, "/");
    assert.match(mounted.textOf(homeLink), /https:\/\/snap\.dokitool\.com/);

    // 2) Unlock -> persisted auto-refresh preference restores to ON automatically
    await mounted.setInputValue(
      mounted.findByTestId("monitor-token-input")[0],
      VALID_OWNER_TOKEN,
    );
    await mounted.fire(
      mounted.findByTestId("monitor-unlock-form")[0],
      "onSubmit",
      { preventDefault() {} },
    );
    await new Promise((r) => setTimeout(r, 20));
    await mounted.flush();

    const autoBtn = mounted.findByTestId("monitor-auto-refresh-toggle")[0];
    assert.match(mounted.textOf(autoBtn), /30s 自动刷新：开/);

    // Toggling off persists "0" to localStorage
    await mounted.fire(autoBtn, "onClick");
    assert.match(mounted.textOf(autoBtn), /30s 自动刷新：关/);
    assert.equal(monitorStorage.readMonitorAutoRefresh(), false);

    // 3) KPI Card #5 version badge & Runtime Matrix Cell #1: crisp 7-char SHA + full hover title + click-to-copy + "已复制" feedback
    const kpiVerBtn = mounted.findByTestId("kpi-version-badge")[0];
    const matrixVerBtn = mounted.findByTestId("runtime-version-pill")[0];
    assert.ok(kpiVerBtn);
    assert.ok(matrixVerBtn);
    assert.equal(mounted.textOf(kpiVerBtn).trim(), "0a3e4d4");
    assert.equal(mounted.textOf(matrixVerBtn).trim(), "0a3e4d4");
    assert.equal(kpiVerBtn.props.title, `点击复制完整版本: ${fullSha}`);
    assert.equal(matrixVerBtn.props.title, `点击复制完整版本: ${fullSha}`);

    await mounted.fire(kpiVerBtn, "onClick");
    assert.equal(copiedTexts[0], fullSha);
    assert.equal(mounted.textOf(mounted.findByTestId("kpi-version-badge")[0]).trim(), "已复制");

    await mounted.fire(matrixVerBtn, "onClick");
    assert.equal(copiedTexts[1], fullSha);
    assert.equal(mounted.textOf(mounted.findByTestId("runtime-version-pill")[0]).trim(), "已复制");

    // 4) Process-memory "本次启动" clarity on KPI Cards #3 & #4 + Shanghai per-platform breakdown
    const cacheCardText = mounted.textOf(mounted.findByTestId("kpi-cache")[0]);
    assert.match(cacheCardText, /本次启动命中 140 \/ 未命中 60/);

    const shanghaiCardText = mounted.textOf(mounted.findByTestId("kpi-shanghai")[0]);
    assert.match(shanghaiCardText, /今日上海命中 24/);
    assert.match(shanghaiCardText, /本次启动命中 5 \/ 回退 2/);
    const shPlatText = mounted.textOf(mounted.findByTestId("kpi-shanghai-platforms")[0]);
    assert.match(shPlatText, /抖音\s*命中 4 \/ 回退 1/);
    assert.match(shPlatText, /B 站\s*命中 1 \/ 回退 1/);

    // 5) Concurrency pools copy: admission pools labeled "排队放行", yt-dlp pools labeled "共享总网关槽位"
    const poolNodes = mounted.findAll((n) => Boolean(n.props?.["data-pool-id"]));
    for (const id of ["fast", "slow", "generic_slow", "owner"]) {
      const node = poolNodes.find((n) => n.props["data-pool-id"] === id);
      assert.ok(node);
      assert.match(mounted.textOf(node), /排队放行/);
    }
    for (const id of ["ytdlp", "ytdlp_generic"]) {
      const node = poolNodes.find((n) => n.props["data-pool-id"] === id);
      assert.ok(node);
      assert.match(mounted.textOf(node), /共享总网关槽位/);
    }

    // 6) Zero inline style attributes anywhere on rendered tree
    const nodesWithInlineStyle = mounted.findAll(
      (n) => n.props && ("style" in n.props || Object.keys(n.style || {}).length > 0),
    );
    assert.equal(nodesWithInlineStyle.length, 0);
  } finally {
    mounted.unmount();
    if (prevNavigator === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: prevNavigator,
      });
    }
  }
});

test("Post-#37: statsTypes & MonitorApp.vue render ytdlp_pools, stale_hits, circuit_breakers, and runtime_policy strictly read-only with zero inline styles", async () => {
  const makeCompartment = (overrides = {}) => ({
    enabled: true,
    active: 1,
    queued: 0,
    concurrency_limit: 4,
    queue_limit: 32,
    waited: 3,
    granted: 25,
    timeout: 0,
    full: 0,
    canceled: 0,
    wait_ms_total: 420,
    wait_ms_max: 180,
    ...overrides,
  });

  const post37Stats = createRichStatsSnapshot({
    cache: {
      enabled: true,
      entries: 96,
      bytes: 4_194_304,
      max_entries: 1000,
      max_bytes: 67_108_864,
      total: {
        hits: 140,
        misses: 60,
        stale_hits: 17,
        singleflight_shared: 18,
        uncacheable: 12,
      },
      by_channel: {
        anonymous: {
          hits: 50,
          misses: 30,
          stale_hits: 11,
          singleflight_shared: 6,
          uncacheable: 4,
        },
        owner: {
          hits: 90,
          misses: 30,
          stale_hits: 6,
          singleflight_shared: 12,
          uncacheable: 8,
        },
      },
    },
    ytdlp_pools: {
      youtube: makeCompartment({ active: 2, queued: 1, concurrency_limit: 4, queue_limit: 32 }),
      social: makeCompartment({ active: 3, queued: 4, concurrency_limit: 4, queue_limit: 32 }),
      generic: makeCompartment({ active: 1, queued: 0, concurrency_limit: 2, queue_limit: 16 }),
      youtube_ejs: makeCompartment({ active: 2, queued: 0, concurrency_limit: 6, queue_limit: 64 }),
    },
    circuit_breakers: [
      {
        platform: "douyin",
        state: "closed",
        consecutive_failures: 0,
        window_failures: 0,
        window_total: 10,
        open_until: "",
        disabled_by_config: false,
      },
      {
        platform: "kuaishou",
        state: "half_open",
        consecutive_failures: 3,
        window_failures: 6,
        window_total: 10,
        open_until: "",
        disabled_by_config: false,
      },
      {
        platform: "instagram",
        state: "open",
        consecutive_failures: 5,
        window_failures: 8,
        window_total: 10,
        open_until: "2026-11-24T06:00:00Z",
        disabled_by_config: false,
      },
      {
        platform: "tumblr",
        state: "open",
        consecutive_failures: 0,
        window_failures: 0,
        window_total: 0,
        open_until: "",
        disabled_by_config: true,
      },
    ],
    runtime_policy: {
      config_file_active: true,
      reload_count: 3,
      last_reloaded_at: "2026-11-24T05:30:00Z",
      youtube_slots: 4,
      social_slots: 4,
      generic_slots: 2,
      youtube_ejs_concurrency: 6,
      fast_per_platform_max_concurrency: 24,
      circuit_breaker_enabled: true,
      disabled_platforms: ["tumblr"],
      youtube_parse_ttl_seconds: 120,
      stale_if_error_ttl_seconds: 600,
      upstream_blocked_neg_ttl_seconds: 5,
    },
  });

  // 1) Schema validator accepts new fields AND rejects malformed optional fields
  assert.equal(statsTypes.isValidStatsSnapshot(post37Stats), true);

  const badStale = structuredClone(post37Stats);
  badStale.cache.total.stale_hits = "oops";
  assert.equal(statsTypes.isValidStatsSnapshot(badStale), false);

  const badPools = structuredClone(post37Stats);
  delete badPools.ytdlp_pools.youtube_ejs;
  assert.equal(statsTypes.isValidStatsSnapshot(badPools), false);

  const badCb = structuredClone(post37Stats);
  badCb.circuit_breakers[0].state = "tripped";
  assert.equal(statsTypes.isValidStatsSnapshot(badCb), false);

  const badPolicy = structuredClone(post37Stats);
  badPolicy.runtime_policy.disabled_platforms = "tumblr";
  assert.equal(statsTypes.isValidStatsSnapshot(badPolicy), false);

  // Badge formatter checks
  assert.deepEqual(
    statsTypes.formatCircuitBreakerBadge({ state: "closed", disabled_by_config: false }),
    { label: "正常", tone: "ok" },
  );
  assert.deepEqual(
    statsTypes.formatCircuitBreakerBadge({ state: "half_open", disabled_by_config: false }),
    { label: "半开探活", tone: "warn" },
  );
  assert.deepEqual(
    statsTypes.formatCircuitBreakerBadge({ state: "open", disabled_by_config: false }),
    { label: "熔断保护中", tone: "danger" },
  );
  assert.deepEqual(
    statsTypes.formatCircuitBreakerBadge({ state: "open", disabled_by_config: true }),
    { label: "熔断保护中（运维禁用）", tone: "danger" },
  );

  // 2) Mount MonitorApp.vue with Post-#37 snapshot and assert strictly read-only rendering
  globalThis.localStorage.setItem(
    monitorStorage.OWNER_TOKEN_LOCAL_KEY,
    VALID_OWNER_TOKEN,
  );
  const fetchRequests = [];
  globalThis.fetch = async (url, init) => {
    fetchRequests.push({ url, method: init?.method || "GET" });
    return new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: post37Stats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    // Only GET /api/stats and read-only GET /api/monitor/{patrol,feedback} — zero write HTTP methods
    assert.ok(fetchRequests.length >= 1 && fetchRequests.length <= 3);
    assert.equal(fetchRequests[0].url, "/api/stats?schema_version=1.0");
    assert.ok(
      fetchRequests.every(
        (req) =>
          req.method === "GET" &&
          (req.url === "/api/stats?schema_version=1.0" ||
            req.url === "/api/monitor/patrol?schema_version=1.0" ||
            req.url === "/api/monitor/feedback?schema_version=1.0"),
      ),
    );

    // Stale hits rendered on cache KPI card
    const staleEl = mounted.findByTestId("kpi-cache-stale-hits")[0];
    assert.ok(staleEl);
    assert.match(mounted.textOf(staleEl), /过期兜底命中 17/);

    // All 4 compartment pools rendered with active/limit & queued/queue_limit
    const compWrap = mounted.findByTestId("ytdlp-compartment-pools")[0];
    assert.ok(compWrap);
    const compRows = mounted.findAll((n) => Boolean(n.props?.["data-compartment-pool-id"]));
    assert.deepEqual(
      compRows.map((n) => n.props["data-compartment-pool-id"]),
      ["youtube", "social", "generic", "youtube_ejs"],
    );
    const compText = mounted.textOf(compWrap);
    assert.match(compText, /YouTube 舱/);
    assert.match(compText, /活跃 2 \/ 4 · 排队\s*1 \/ 32/);
    assert.match(compText, /社交慢链舱/);
    assert.match(compText, /活跃 3 \/ 4 · 排队\s*4 \/ 32/);
    assert.match(compText, /长尾 Generic 舱/);
    assert.match(compText, /活跃 1 \/ 2 · 排队\s*0 \/ 16/);
    assert.match(compText, /YouTube EJS 池/);
    assert.match(compText, /活跃 2 \/ 6 · 排队\s*0 \/ 64/);

    // Circuit breakers card renders all 4 state labels
    const cbCard = mounted.findByTestId("card-circuit-breakers")[0];
    assert.ok(cbCard);
    const cbItems = mounted.findByTestId("circuit-breaker-item");
    assert.equal(cbItems.length, 4);
    const cbTextByPlat = Object.fromEntries(
      cbItems.map((n) => [n.props["data-platform"], mounted.textOf(n)]),
    );
    assert.match(cbTextByPlat.douyin, /抖音.*正常/);
    assert.match(cbTextByPlat.kuaishou, /快手.*半开探活/);
    assert.match(cbTextByPlat.instagram, /Instagram.*熔断保护中/);
    assert.match(cbTextByPlat.tumblr, /Tumblr.*熔断保护中（运维禁用）/);

    // Runtime policy read-only summary renders key parameters with ZERO forms/inputs/selects/textareas
    const policyCard = mounted.findByTestId("card-runtime-policy")[0];
    assert.ok(policyCard);
    const policyText = mounted.textOf(policyCard);
    assert.match(policyText, /热配置已激活/);
    assert.match(policyText, /3 次/);
    assert.match(policyText, /YT 4 · 社交 4 · 通用 2 · EJS 6/);
    assert.match(policyText, /24 并发/);
    assert.match(policyText, /120s/);
    assert.match(policyText, /600s/);
    assert.match(policyText, /5s/);
    assert.match(policyText, /Tumblr/);

    // Strictly read-only unlocked DOM: zero <form>, <input>, <select>, <textarea>, <script>, and zero inline style=
    const writeControls = mounted.findAll((n) =>
      ["form", "input", "select", "textarea", "script"].includes(n.type),
    );
    assert.equal(
      writeControls.length,
      0,
      "unlocked /monitor dashboard must be 100% read-only with zero form/input/script controls",
    );
    const nodesWithInlineStyle = mounted.findAll(
      (n) => n.props && ("style" in n.props || Object.keys(n.style || {}).length > 0),
    );
    assert.equal(
      nodesWithInlineStyle.length,
      0,
      "strict CSP requires zero inline style attributes anywhere in MonitorApp.vue",
    );
  } finally {
    mounted.unmount();
  }
});

// ============================================================================
// 5. Batch A PR A2: YouTube Helper Telemetry & Tier-2 Generic Circuit Breaker
// ============================================================================

function createYouTubeHelperStats(overrides = {}) {
  return {
    enabled: true,
    disabled_by_config: false,
    active_player_cached: true,
    active_variant: "tv",
    refresh_attempts: 20,
    refresh_successes: 19,
    refresh_failures: 1,
    cooldown_skips: 0,
    consecutive_failures: 0,
    in_cooldown: false,
    challenge_lru_entries: 1024,
    challenge_lru_hits: 900,
    challenge_lru_misses: 100,
    ...overrides,
  };
}

function createGenericCircuitBreaker(overrides = {}) {
  return {
    platform: "ytdlp_generic",
    state: "closed",
    consecutive_failures: 0,
    window_failures: 1,
    window_total: 25,
    open_until: "",
    disabled_by_config: false,
    ...overrides,
  };
}

function assertUnlockedReadOnlyAndStrictCsp(mounted, contextLabel) {
  const writeControls = mounted.findAll((n) =>
    ["form", "input", "select", "textarea", "script"].includes(n.type),
  );
  assert.equal(
    writeControls.length,
    0,
    `${contextLabel}: unlocked /monitor dashboard must be 100% read-only with zero form/input/select/textarea/script controls`,
  );
  const nodesWithInlineStyle = mounted.findAll(
    (n) => n.props && ("style" in n.props || Object.keys(n.style || {}).length > 0),
  );
  assert.equal(
    nodesWithInlineStyle.length,
    0,
    `${contextLabel}: strict CSP requires zero inline style attributes on rendered nodes`,
  );
}

test("PR A2: validation guards (isValidStatsSnapshot, isValidYouTubeHelperStats, isValidGenericCircuitBreaker) and formatters cover all states & invalid shapes", () => {
  // Valid 13-field youtube_helper across allowed variants ("tv", "main", "")
  const healthyHelper = createYouTubeHelperStats();
  assert.equal(statsTypes.isValidYouTubeHelperStats(healthyHelper), true);
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ active_variant: "main" })),
    true,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ active_variant: "" })),
    true,
  );

  // Reject invalid youtube_helper shapes
  assert.equal(statsTypes.isValidYouTubeHelperStats(null), false);
  assert.equal(statsTypes.isValidYouTubeHelperStats([]), false);
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ active_variant: "bogus" })),
    false,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ refresh_attempts: -1 })),
    false,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ refresh_successes: NaN })),
    false,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ challenge_lru_entries: -5 })),
    false,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ challenge_lru_hits: Infinity })),
    false,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ consecutive_failures: -1 })),
    false,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ cooldown_skips: -2 })),
    false,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ enabled: "true" })),
    false,
  );
  assert.equal(
    statsTypes.isValidYouTubeHelperStats(createYouTubeHelperStats({ in_cooldown: 0 })),
    false,
  );

  // Reject when ANY of the 13 required fields is missing
  const all13Fields = Object.keys(healthyHelper);
  assert.equal(all13Fields.length, 13);
  for (const field of all13Fields) {
    const missingOne = createYouTubeHelperStats();
    delete missingOne[field];
    assert.equal(
      statsTypes.isValidYouTubeHelperStats(missingOne),
      false,
      `youtube_helper missing required field "${field}" must be rejected`,
    );
  }

  // Valid generic_circuit_breaker across states
  assert.equal(statsTypes.isValidGenericCircuitBreaker(createGenericCircuitBreaker()), true);
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(
      createGenericCircuitBreaker({ state: "open", open_until: "2026-11-25T10:00:00Z" }),
    ),
    true,
  );
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(
      createGenericCircuitBreaker({ state: "half_open", disabled_by_config: true }),
    ),
    true,
  );

  // Reject invalid generic_circuit_breaker shapes (wrong platform, invalid state, negative/NaN)
  assert.equal(statsTypes.isValidGenericCircuitBreaker(null), false);
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(createGenericCircuitBreaker({ platform: "vimeo" })),
    false,
  );
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(createGenericCircuitBreaker({ platform: "youtube" })),
    false,
  );
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(createGenericCircuitBreaker({ state: "tripped" })),
    false,
  );
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(
      createGenericCircuitBreaker({ consecutive_failures: -1 }),
    ),
    false,
  );
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(createGenericCircuitBreaker({ window_failures: NaN })),
    false,
  );
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(createGenericCircuitBreaker({ window_total: -3 })),
    false,
  );
  assert.equal(
    statsTypes.isValidGenericCircuitBreaker(
      createGenericCircuitBreaker({ disabled_by_config: "no" }),
    ),
    false,
  );

  // isValidStatsSnapshot: valid with both fields + rolling-upgrade compat (both undefined) + invalid rejection
  const fullSnap = createRichStatsSnapshot({
    youtube_helper: healthyHelper,
    generic_circuit_breaker: createGenericCircuitBreaker(),
  });
  assert.equal(statsTypes.isValidStatsSnapshot(fullSnap), true);

  const rollingUpgradeSnap = createRichStatsSnapshot();
  assert.equal(rollingUpgradeSnap.youtube_helper, undefined);
  assert.equal(rollingUpgradeSnap.generic_circuit_breaker, undefined);
  assert.equal(statsTypes.isValidStatsSnapshot(rollingUpgradeSnap), true);

  assert.equal(
    statsTypes.isValidStatsSnapshot(
      createRichStatsSnapshot({
        youtube_helper: createYouTubeHelperStats({ active_variant: "bogus" }),
      }),
    ),
    false,
  );
  assert.equal(
    statsTypes.isValidStatsSnapshot(
      createRichStatsSnapshot({
        youtube_helper: createYouTubeHelperStats({ challenge_lru_misses: -1 }),
      }),
    ),
    false,
  );
  assert.equal(
    statsTypes.isValidStatsSnapshot(
      createRichStatsSnapshot({
        generic_circuit_breaker: createGenericCircuitBreaker({ platform: "vimeo" }),
      }),
    ),
    false,
  );
  assert.equal(
    statsTypes.isValidStatsSnapshot(
      createRichStatsSnapshot({
        generic_circuit_breaker: createGenericCircuitBreaker({ state: "broken" }),
      }),
    ),
    false,
  );
  // shanghai.connected_nodes: valid non-neg int accepted; negative or string rejected; undefined accepted for rolling upgrades
  const withNodes = createRichStatsSnapshot();
  withNodes.shanghai = { ...withNodes.shanghai, connected_nodes: 2 };
  assert.equal(statsTypes.isValidStatsSnapshot(withNodes), true);
  const badNegNodes = createRichStatsSnapshot();
  badNegNodes.shanghai = { ...badNegNodes.shanghai, connected_nodes: -1 };
  assert.equal(statsTypes.isValidStatsSnapshot(badNegNodes), false);
  const badStrNodes = createRichStatsSnapshot();
  badStrNodes.shanghai = { ...badStrNodes.shanghai, connected_nodes: "sh-1" };
  assert.equal(statsTypes.isValidStatsSnapshot(badStrNodes), false);

  // formatYouTubeHelperBadge across all precedence states
  assert.equal(statsTypes.YOUTUBE_HELPER_CHALLENGE_LRU_CAPACITY, 4096);
  assert.deepEqual(
    statsTypes.formatYouTubeHelperBadge({
      enabled: true,
      disabled_by_config: true,
      active_player_cached: true,
      in_cooldown: true,
    }),
    { label: "运维已禁用", tone: "danger" },
  );
  assert.deepEqual(
    statsTypes.formatYouTubeHelperBadge({
      enabled: false,
      disabled_by_config: false,
      active_player_cached: false,
      in_cooldown: false,
    }),
    { label: "未启用", tone: "muted" },
  );
  assert.deepEqual(
    statsTypes.formatYouTubeHelperBadge({
      enabled: true,
      disabled_by_config: false,
      active_player_cached: true,
      in_cooldown: true,
    }),
    { label: "冷却退避中", tone: "warn" },
  );
  assert.deepEqual(
    statsTypes.formatYouTubeHelperBadge({
      enabled: true,
      disabled_by_config: false,
      active_player_cached: false,
      in_cooldown: true,
    }),
    { label: "冷却退避中", tone: "danger" },
  );
  assert.deepEqual(
    statsTypes.formatYouTubeHelperBadge({
      enabled: true,
      disabled_by_config: false,
      active_player_cached: true,
      in_cooldown: false,
    }),
    { label: "预热就绪", tone: "ok" },
  );
  assert.deepEqual(
    statsTypes.formatYouTubeHelperBadge({
      enabled: true,
      disabled_by_config: false,
      active_player_cached: false,
      in_cooldown: false,
    }),
    { label: "待预热", tone: "warn" },
  );

  // formatYouTubeHelperVariant across "tv", "main", "", null/undefined, and unknown variant
  assert.deepEqual(statsTypes.formatYouTubeHelperVariant("tv"), {
    label: "tv",
    detail: "TV 首选变体",
    tone: "ok",
    isDegraded: false,
  });
  assert.deepEqual(statsTypes.formatYouTubeHelperVariant("main"), {
    label: "main（降级回退）",
    detail: "TV 不可用，已自动回退主站播放器",
    tone: "warn",
    isDegraded: true,
  });
  assert.deepEqual(statsTypes.formatYouTubeHelperVariant(""), {
    label: "—",
    detail: "尚未缓存活动变体",
    tone: "muted",
    isDegraded: false,
  });
  assert.deepEqual(statsTypes.formatYouTubeHelperVariant(undefined), {
    label: "—",
    detail: "尚未缓存活动变体",
    tone: "muted",
    isDegraded: false,
  });
  assert.deepEqual(statsTypes.formatYouTubeHelperVariant("web_embedded"), {
    label: "web_embedded",
    detail: "非默认变体",
    tone: "warn",
    isDegraded: true,
  });
});

test("PR A2 MonitorApp.vue: healthy tv + closed generic breaker renders all 13 fields, SVG LRU bar, G3 isolation, and strict CSP/read-only", async () => {
  const healthyStats = createRichStatsSnapshot({
    youtube_helper: createYouTubeHelperStats({
      active_variant: "tv",
      refresh_attempts: 20,
      refresh_successes: 19,
      refresh_failures: 1,
      consecutive_failures: 0,
      cooldown_skips: 0,
      in_cooldown: false,
      challenge_lru_entries: 1024,
      challenge_lru_hits: 900,
      challenge_lru_misses: 100,
    }),
    circuit_breakers: [
      {
        platform: "douyin",
        state: "closed",
        consecutive_failures: 0,
        window_failures: 0,
        window_total: 12,
        open_until: "",
        disabled_by_config: false,
      },
      {
        platform: "youtube",
        state: "closed",
        consecutive_failures: 0,
        window_failures: 1,
        window_total: 20,
        open_until: "",
        disabled_by_config: false,
      },
    ],
    generic_circuit_breaker: createGenericCircuitBreaker({
      state: "closed",
      consecutive_failures: 0,
      window_failures: 1,
      window_total: 25,
    }),
  });

  globalThis.localStorage.setItem(
    monitorStorage.OWNER_TOKEN_LOCAL_KEY,
    VALID_OWNER_TOKEN,
  );
  const fetchMethods = [];
  globalThis.fetch = async (_url, init) => {
    fetchMethods.push(init?.method || "GET");
    return new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: healthyStats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    assert.ok(fetchMethods.length >= 1 && fetchMethods.every((m) => m === "GET"));

    // YouTubeHelperCard rendered cleanly in healthy tv state
    const ytCard = mounted.findByTestId("card-youtube-helper")[0];
    assert.ok(ytCard);
    const statusBadge = mounted.findByTestId("yt-helper-status-badge")[0];
    assert.ok(statusBadge);
    assert.equal(mounted.textOf(statusBadge).trim(), "预热就绪");
    assert.match(String(statusBadge.props.class || ""), /\bsp-badge--saved\b/);

    const variantBadge = mounted.findByTestId("yt-helper-variant-badge")[0];
    assert.ok(variantBadge);
    assert.equal(mounted.textOf(variantBadge).trim(), "tv");
    assert.equal(variantBadge.props["data-variant"], "tv");
    assert.equal(
      String(variantBadge.props.class || "").includes("mon-yth-variant-badge--degraded"),
      false,
    );

    // Zero alert banners in healthy state
    assert.equal(mounted.findByTestId("yt-helper-disabled-banner").length, 0);
    assert.equal(mounted.findByTestId("yt-helper-cooldown-banner").length, 0);
    assert.equal(mounted.findByTestId("yt-helper-degraded-banner").length, 0);

    // All 18 data-yt-helper-field elements present
    const fieldNames = mounted
      .findAll((n) => typeof n.props?.["data-yt-helper-field"] === "string")
      .map((n) => n.props["data-yt-helper-field"])
      .sort();
    assert.deepEqual(fieldNames, [
      "active_player_cached",
      "active_variant",
      "challenge_lru_entries",
      "challenge_lru_hits",
      "challenge_lru_misses",
      "consecutive_failures",
      "cooldown_skips",
      "disabled_by_config",
      "enabled",
      "finalize_errors",
      "finalize_latency_max_ms",
      "finalize_latency_sum_ms",
      "finalize_ok",
      "finalize_requests",
      "in_cooldown",
      "refresh_attempts",
      "refresh_failures",
      "refresh_successes",
    ]);

    // Pure SVG <rect> LRU bar (1024 / 4096 = 25.0%)
    const lruSvg = mounted.findByTestId("yt-helper-lru-bar")[0];
    assert.ok(lruSvg);
    assert.equal(lruSvg.type, "svg");
    const rects = mounted.findAll((n) => n.type === "rect", lruSvg);
    assert.equal(rects.length, 2);
    assert.equal(String(rects[0].props.width), "100");
    assert.equal(Number(rects[1].props.width), 25);
    assert.match(String(rects[1].props.class || ""), /\bmon-bar-fill--ok\b/);

    const ytCardText = mounted.textOf(ytCard);
    assert.match(ytCardText, /成功率 95\.0%/);
    assert.match(ytCardText, /命中率 90\.0%/);
    assert.match(ytCardText, /1024 \/\s*4096（25\.0%）/);

    // Guardrail G3: core circuit-breaker-item list isolated from generic-circuit-breaker-item
    const coreCbPlatforms = mounted
      .findByTestId("circuit-breaker-item")
      .map((n) => n.props["data-platform"]);
    assert.deepEqual(coreCbPlatforms, ["douyin", "youtube"]);
    assert.equal(coreCbPlatforms.includes("ytdlp_generic"), false);

    assert.equal(mounted.findByTestId("generic-circuit-breaker-section").length, 1);
    const genericItem = mounted.findByTestId("generic-circuit-breaker-item")[0];
    assert.ok(genericItem);
    assert.equal(genericItem.props["data-platform"], "ytdlp_generic");
    assert.equal(genericItem.props["data-cb-state"], "closed");
    assert.equal(
      mounted.textOf(mounted.findByTestId("generic-circuit-breaker-badge")[0]).trim(),
      "正常",
    );
    assert.equal(
      mounted.textOf(mounted.findByTestId("generic-cb-summary-badge")[0]).trim(),
      "长尾：正常",
    );

    assertUnlockedReadOnlyAndStrictCsp(mounted, "PR A2 healthy tv + closed generic");
  } finally {
    mounted.unmount();
  }
});

test("PR A2 MonitorApp.vue: degraded main + cooldown banners and generic_circuit_breaker open / half_open / disabled_by_config states", async () => {
  let currentStats = createRichStatsSnapshot({
    youtube_helper: createYouTubeHelperStats({
      enabled: true,
      disabled_by_config: false,
      active_player_cached: true,
      active_variant: "main",
      refresh_attempts: 15,
      refresh_successes: 9,
      refresh_failures: 6,
      consecutive_failures: 4,
      cooldown_skips: 9,
      in_cooldown: true,
      challenge_lru_entries: 3800,
      challenge_lru_hits: 400,
      challenge_lru_misses: 100,
    }),
    // Omit core circuit_breakers to also verify G3 subsection renders independently
    generic_circuit_breaker: createGenericCircuitBreaker({
      state: "open",
      consecutive_failures: 6,
      window_failures: 8,
      window_total: 10,
      open_until: "2026-11-25T10:00:00Z",
      disabled_by_config: false,
    }),
  });

  globalThis.localStorage.setItem(
    monitorStorage.OWNER_TOKEN_LOCAL_KEY,
    VALID_OWNER_TOKEN,
  );
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: currentStats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    // 1) Degraded main + in_cooldown (cached -> warn) + generic breaker open
    const statusBadge = mounted.findByTestId("yt-helper-status-badge")[0];
    assert.equal(mounted.textOf(statusBadge).trim(), "冷却退避中");
    assert.match(String(statusBadge.props.class || ""), /\bsp-badge--warn\b/);

    const variantBadge = mounted.findByTestId("yt-helper-variant-badge")[0];
    assert.equal(mounted.textOf(variantBadge).trim(), "main（降级回退）");
    assert.equal(variantBadge.props["data-variant"], "main");
    assert.match(
      String(variantBadge.props.class || ""),
      /\bmon-yth-variant-badge--degraded\b/,
    );

    assert.equal(mounted.findByTestId("yt-helper-disabled-banner").length, 0);
    const cooldownBanner = mounted.findByTestId("yt-helper-cooldown-banner")[0];
    assert.ok(cooldownBanner);
    assert.match(mounted.textOf(cooldownBanner), /已连续失败 4 次/);
    assert.match(mounted.textOf(cooldownBanner), /跳过刷新\s*9 次/);

    const degradedBanner = mounted.findByTestId("yt-helper-degraded-banner")[0];
    assert.ok(degradedBanner);
    assert.match(mounted.textOf(degradedBanner), /main（降级回退）/);

    // High LRU occupancy (3800 / 4096 = 92.8%) switches SVG fill rect to danger tone
    const lruRects = mounted.findAll(
      (n) => n.type === "rect",
      mounted.findByTestId("yt-helper-lru-bar")[0],
    );
    assert.match(String(lruRects[1].props.class || ""), /\bmon-bar-fill--danger\b/);

    // Generic breaker open state (isolated with 0 core circuit-breaker-items)
    assert.equal(mounted.findByTestId("circuit-breaker-item").length, 0);
    const openGeneric = mounted.findByTestId("generic-circuit-breaker-item")[0];
    assert.ok(openGeneric);
    assert.equal(openGeneric.props["data-platform"], "ytdlp_generic");
    assert.equal(openGeneric.props["data-cb-state"], "open");
    assert.equal(
      mounted.textOf(mounted.findByTestId("generic-circuit-breaker-badge")[0]).trim(),
      "熔断保护中",
    );
    assert.equal(
      mounted.textOf(mounted.findByTestId("generic-cb-summary-badge")[0]).trim(),
      "长尾：熔断保护中",
    );
    assert.match(mounted.textOf(openGeneric), /恢复 11-25 18:00:00/);
    assertUnlockedReadOnlyAndStrictCsp(mounted, "PR A2 degraded main + generic open");

    // 2) Refresh to generic_circuit_breaker half_open + uncached cooldown (danger)
    currentStats = createRichStatsSnapshot({
      youtube_helper: createYouTubeHelperStats({
        active_player_cached: false,
        active_variant: "main",
        in_cooldown: true,
        consecutive_failures: 5,
        cooldown_skips: 12,
      }),
      generic_circuit_breaker: createGenericCircuitBreaker({
        state: "half_open",
        consecutive_failures: 2,
        window_failures: 4,
        window_total: 10,
        open_until: "",
        disabled_by_config: false,
      }),
    });
    await mounted.fire(mounted.findByTestId("monitor-refresh-btn")[0], "onClick");
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    assert.match(
      String(mounted.findByTestId("yt-helper-status-badge")[0].props.class || ""),
      /\bmon-badge--danger\b/,
    );
    const halfOpenGeneric = mounted.findByTestId("generic-circuit-breaker-item")[0];
    assert.equal(halfOpenGeneric.props["data-cb-state"], "half_open");
    assert.equal(
      mounted.textOf(mounted.findByTestId("generic-circuit-breaker-badge")[0]).trim(),
      "半开探活",
    );
    assert.equal(
      mounted.textOf(mounted.findByTestId("generic-cb-summary-badge")[0]).trim(),
      "长尾：半开探活",
    );
    assertUnlockedReadOnlyAndStrictCsp(mounted, "PR A2 generic half_open");

    // 3) Refresh to generic_circuit_breaker disabled_by_config: true
    currentStats = createRichStatsSnapshot({
      youtube_helper: createYouTubeHelperStats({
        active_variant: "main",
        in_cooldown: true,
        consecutive_failures: 5,
        cooldown_skips: 14,
      }),
      generic_circuit_breaker: createGenericCircuitBreaker({
        state: "open",
        consecutive_failures: 0,
        window_failures: 0,
        window_total: 0,
        open_until: "",
        disabled_by_config: true,
      }),
    });
    await mounted.fire(mounted.findByTestId("monitor-refresh-btn")[0], "onClick");
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    assert.equal(
      mounted.textOf(mounted.findByTestId("generic-circuit-breaker-badge")[0]).trim(),
      "熔断保护中（运维禁用）",
    );
    assert.equal(
      mounted.textOf(mounted.findByTestId("generic-cb-summary-badge")[0]).trim(),
      "长尾：熔断保护中（运维禁用）",
    );
    assertUnlockedReadOnlyAndStrictCsp(mounted, "PR A2 generic disabled_by_config");
  } finally {
    mounted.unmount();
  }
});

test("PR A2 MonitorApp.vue: youtube_helper.disabled_by_config danger banner and legacy snapshot hides new sections cleanly", async () => {
  let currentStats = createRichStatsSnapshot({
    youtube_helper: createYouTubeHelperStats({
      enabled: true,
      disabled_by_config: true,
      active_player_cached: false,
      active_variant: "main",
      in_cooldown: true,
      consecutive_failures: 3,
      cooldown_skips: 2,
    }),
    circuit_breakers: [
      {
        platform: "bilibili",
        state: "closed",
        consecutive_failures: 0,
        window_failures: 0,
        window_total: 10,
        open_until: "",
        disabled_by_config: false,
      },
    ],
  });

  globalThis.localStorage.setItem(
    monitorStorage.OWNER_TOKEN_LOCAL_KEY,
    VALID_OWNER_TOKEN,
  );
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: currentStats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    // 1) youtube_helper.disabled_by_config: true -> danger badge "运维已禁用" + disabled banner only
    assert.equal(mounted.findByTestId("card-youtube-helper").length, 1);
    const disabledBadge = mounted.findByTestId("yt-helper-status-badge")[0];
    assert.equal(mounted.textOf(disabledBadge).trim(), "运维已禁用");
    assert.match(String(disabledBadge.props.class || ""), /\bmon-badge--danger\b/);

    assert.equal(mounted.findByTestId("yt-helper-disabled-banner").length, 1);
    assert.equal(mounted.findByTestId("yt-helper-cooldown-banner").length, 0);
    assert.equal(mounted.findByTestId("yt-helper-degraded-banner").length, 0);
    assert.equal(mounted.findByTestId("generic-circuit-breaker-section").length, 0);
    assertUnlockedReadOnlyAndStrictCsp(mounted, "PR A2 youtube_helper disabled_by_config");

    // 2) Legacy snapshot (without youtube_helper & generic_circuit_breaker) cleanly hides both
    currentStats = createRichStatsSnapshot({
      circuit_breakers: [
        {
          platform: "bilibili",
          state: "closed",
          consecutive_failures: 0,
          window_failures: 0,
          window_total: 10,
          open_until: "",
          disabled_by_config: false,
        },
      ],
    });
    await mounted.fire(mounted.findByTestId("monitor-refresh-btn")[0], "onClick");
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    assert.equal(mounted.findByTestId("card-youtube-helper").length, 0);
    assert.equal(mounted.findByTestId("generic-circuit-breaker-section").length, 0);
    assert.equal(mounted.findByTestId("generic-cb-summary-badge").length, 0);
    assert.equal(mounted.findByTestId("section-protection-policy").length, 1);
    assert.equal(mounted.findByTestId("circuit-breaker-item").length, 1);
    assertUnlockedReadOnlyAndStrictCsp(mounted, "PR A2 legacy snapshot");
  } finally {
    mounted.unmount();
  }
});

test("T6: YouTubeHelperCard.vue explicitly consumes and renders every field of YouTubeHelperStatsSnapshot", () => {
  const generatedSrc = readFileSync(
    join(FRONTEND_DIR, "src/monitor/statsTypes.generated.ts"),
    "utf8",
  );
  const ifaceMatch = generatedSrc.match(
    /export interface YouTubeHelperStatsSnapshot\s*\{([\s\S]*?)\n\}/,
  );
  assert.ok(ifaceMatch, "YouTubeHelperStatsSnapshot interface must exist in statsTypes.generated.ts");

  const fields = [];
  for (const line of ifaceMatch[1].split("\n")) {
    const m = line.match(/^\s*([a-zA-Z0-9_]+)\??\s*:/);
    if (m) fields.push(m[1]);
  }
  assert.ok(
    fields.length >= 13,
    `Expected at least 13 fields in YouTubeHelperStatsSnapshot, found ${fields.length}`,
  );

  const cardSrc = readFileSync(
    join(FRONTEND_DIR, "src/monitor/components/YouTubeHelperCard.vue"),
    "utf8",
  );
  for (const field of fields) {
    const accessRe = new RegExp(`(?:props\\.helper|helper|h)\\.${field}\\b`);
    const renderMarkerRe = new RegExp(
      `(?:data-yt-helper-field=["']${field}["']|field:\\s*["']${field}["'])`,
    );
    assert.match(
      cardSrc,
      accessRe,
      `YouTubeHelperCard.vue must read YouTubeHelperStatsSnapshot.${field}`,
    );
    assert.match(
      cardSrc,
      renderMarkerRe,
      `YouTubeHelperCard.vue must explicitly render field marker for ${field}`,
    );
  }
});

test("B1 MonitorApp.vue: renders TikTokRiskCard and ShanghaiTelemetryCard passively with scope tabs, strict CSP, and rolling legacy compatibility", async () => {
  const b1Stats = createRichStatsSnapshot({
    tiktok: {
      proxy_configured: true,
      transport_mode: "chrome131",
      hydration_ok: 24,
      waf_blocked: 2,
      content_not_found: 1,
      play_302_ok: 22,
      play_302_failed: 2,
    },
    shanghai: {
      enabled: true,
      mode: "pull",
      waiting_workers: 3,
      queued_tasks: 0,
      pending_tasks: 1,
      total: {
        hits: 60,
        fallbacks: 4,
        canceled: 1,
        queue_waits: 2,
        queue_granted: 2,
        queue_timeouts: 1,
        queue_wait_ms_total: 420,
        queue_wait_ms_max: 240,
        fallback_reasons: {
          offline: 0,
          queue_timeout: 1,
          worker_timeout: 1,
          upstream_empty: 1,
          dns_timeout: 0,
          validation_failed: 0,
          quality_mismatch: 1,
        },
        stage_latency_ms: {
          remote_wait: { count: 60, sum_ms: 18000, max_ms: 820 },
          validate: { count: 60, sum_ms: 1200, max_ms: 75 },
          dns_lookup: { count: 6, sum_ms: 300, max_ms: 90 },
          total: { count: 64, sum_ms: 20480, max_ms: 1180 },
        },
        dns_cache_hits: 54,
        dns_cache_misses: 6,
      },
      by_channel: {
        anonymous: {
          hits: 0,
          fallbacks: 0,
          canceled: 0,
          queue_waits: 0,
          queue_granted: 0,
          queue_timeouts: 0,
          queue_wait_ms_total: 0,
          queue_wait_ms_max: 0,
        },
        owner: {
          hits: 60,
          fallbacks: 4,
          canceled: 1,
          queue_waits: 2,
          queue_granted: 2,
          queue_timeouts: 1,
          queue_wait_ms_total: 420,
          queue_wait_ms_max: 240,
        },
      },
      by_platform: {
        douyin: {
          hits: 50,
          fallbacks: 3,
          canceled: 1,
          queue_waits: 2,
          queue_granted: 2,
          queue_timeouts: 1,
          queue_wait_ms_total: 420,
          queue_wait_ms_max: 240,
          fallback_reasons: {
            offline: 0,
            queue_timeout: 1,
            worker_timeout: 1,
            upstream_empty: 1,
            dns_timeout: 0,
            validation_failed: 0,
            quality_mismatch: 0,
          },
          stage_latency_ms: {
            remote_wait: { count: 50, sum_ms: 15000, max_ms: 820 },
            validate: { count: 50, sum_ms: 1000, max_ms: 75 },
            dns_lookup: { count: 5, sum_ms: 250, max_ms: 90 },
            total: { count: 53, sum_ms: 16960, max_ms: 1180 },
          },
          dns_cache_hits: 45,
          dns_cache_misses: 5,
        },
        bilibili: {
          hits: 10,
          fallbacks: 1,
          canceled: 0,
          queue_waits: 0,
          queue_granted: 0,
          queue_timeouts: 0,
          queue_wait_ms_total: 0,
          queue_wait_ms_max: 0,
          fallback_reasons: {
            offline: 0,
            queue_timeout: 0,
            worker_timeout: 0,
            upstream_empty: 0,
            dns_timeout: 0,
            validation_failed: 0,
            quality_mismatch: 1,
          },
          stage_latency_ms: {
            remote_wait: { count: 10, sum_ms: 3000, max_ms: 510 },
            validate: { count: 10, sum_ms: 200, max_ms: 35 },
            dns_lookup: { count: 1, sum_ms: 50, max_ms: 50 },
            total: { count: 11, sum_ms: 3520, max_ms: 680 },
          },
          dns_cache_hits: 9,
          dns_cache_misses: 1,
        },
      },
    },
  });

  globalThis.localStorage.setItem(
    monitorStorage.OWNER_TOKEN_LOCAL_KEY,
    VALID_OWNER_TOKEN,
  );
  const fetchedUrls = [];
  globalThis.fetch = async (url, init) => {
    fetchedUrls.push({ url: String(url), method: init?.method || "GET" });
    if (String(url).startsWith("/api/monitor/patrol")) {
      return new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "OK",
          data: {
            enabled: false,
            available: false,
            stale: false,
            generated_at_utc: "",
            target_host: "",
            source: "",
            summary: { total: 0, pass: 0, warn: 0, sample_stale: 0, fail: 0, skip: 0 },
            platforms: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: b1Stats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();
    assert.equal(
      fetchedUrls.filter((r) => r.url === "/api/stats?schema_version=1.0").length,
      1,
      "/monitor must issue single GET /api/stats on unlock",
    );
    assert.ok(
      fetchedUrls.every(
        (r) =>
          r.method === "GET" &&
          (r.url === "/api/stats?schema_version=1.0" ||
            r.url === "/api/monitor/patrol?schema_version=1.0" ||
            r.url === "/api/monitor/feedback?schema_version=1.0"),
      ),
      "/monitor must remain passive read-only GET",
    );
    const initialFetchCount = fetchedUrls.length;

    // TikTokRiskCard rendered with all fields & WAF banner (matching Go DTO transport_mode: chrome131/standard)
    const tkCard = mounted.findByTestId("card-tiktok-risk")[0];
    assert.ok(tkCard, "TikTokRiskCard must render when stats.tiktok is present");
    assert.equal(mounted.findByTestId("tiktok-waf-banner").length, 1);
    const tkText = mounted.textOf(tkCard);
    assert.match(tkText, /传输栈：chrome131/);
    assert.match(tkText, /88\.9%/); // 24 / (24+2+1)
    assert.match(tkText, /91\.7%/); // 22 / (22+2)

    // ShanghaiTelemetryCard rendered with 7 fallback reasons, 4 stages & DNS hit rate
    const shCard = mounted.findByTestId("card-shanghai-telemetry")[0];
    assert.ok(shCard, "ShanghaiTelemetryCard must render");
    const reasonNodes = mounted.findAll(
      (n) => typeof n.props?.["data-shanghai-reason"] === "string",
      shCard,
    );
    assert.equal(reasonNodes.length, 7);
    const stageNodes = mounted.findAll(
      (n) => typeof n.props?.["data-shanghai-stage"] === "string",
      shCard,
    );
    assert.equal(stageNodes.length, 4);
    assert.match(mounted.textOf(shCard), /90\.0%/); // DNS hit rate 54/60

    // Switching scope tabs to Bilibili updates counts purely client-side (zero extra fetch)
    const biliBtn = mounted.findByTestId("shanghai-scope-bilibili")[0];
    assert.ok(biliBtn);
    biliBtn.props.onClick?.();
    await mounted.flush();
    assert.equal(fetchedUrls.length, initialFetchCount, "switching telemetry scope must not trigger any network request");
    assert.match(mounted.textOf(shCard), /命中 10 · 回退 1 · 取消 0/);

    assertUnlockedReadOnlyAndStrictCsp(mounted, "B1 TikTok + Shanghai telemetry");
  } finally {
    mounted.unmount();
  }

  // Disabled Shanghai exit (enabled: false, mode: "off", 0 hits/fallbacks) must NOT render card
  // even when new Go backend populates zero-valued fallback_reasons / stage_latency_ms structs.
  const disabledShStats = createRichStatsSnapshot({
    shanghai: {
      enabled: false,
      mode: "off",
      waiting_workers: 0,
      queued_tasks: 0,
      pending_tasks: 0,
      total: {
        hits: 0,
        fallbacks: 0,
        canceled: 0,
        queue_waits: 0,
        queue_granted: 0,
        queue_timeouts: 0,
        queue_wait_ms_total: 0,
        queue_wait_ms_max: 0,
        fallback_reasons: {
          offline: 0,
          queue_timeout: 0,
          worker_timeout: 0,
          upstream_empty: 0,
          dns_timeout: 0,
          validation_failed: 0,
          quality_mismatch: 0,
        },
        stage_latency_ms: {
          remote_wait: { count: 0, sum_ms: 0, max_ms: 0 },
          validate: { count: 0, sum_ms: 0, max_ms: 0 },
          dns_lookup: { count: 0, sum_ms: 0, max_ms: 0 },
          total: { count: 0, sum_ms: 0, max_ms: 0 },
        },
        dns_cache_hits: 0,
        dns_cache_misses: 0,
      },
      by_channel: {
        anonymous: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
        owner: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
      },
      by_platform: {
        douyin: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
        bilibili: { hits: 0, fallbacks: 0, canceled: 0, queue_waits: 0, queue_granted: 0, queue_timeouts: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0 },
      },
    },
  });
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: disabledShStats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  const mountedDisabled = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mountedDisabled.flush();
    assert.equal(mountedDisabled.findByTestId("card-shanghai-telemetry").length, 0);
  } finally {
    mountedDisabled.unmount();
  }
});

test("MonitorApp.vue: /api/monitor/patrol 401/500/404 failures never lock /api/stats or clear Owner token", async () => {
  const stats = createRichStatsSnapshot();
  globalThis.localStorage.setItem(
    monitorStorage.OWNER_TOKEN_LOCAL_KEY,
    VALID_OWNER_TOKEN,
  );
  let patrolStatus = 401;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("/api/monitor/patrol")) {
      return new Response(
        JSON.stringify({
          schema_version: "1.0",
          code: "INVALID_INPUT",
          error: { code: "INVALID_INPUT", message: "denied", retryable: false },
        }),
        { status: patrolStatus, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ schema_version: "1.0", code: "OK", data: stats }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    // Dashboard stays unlocked and Owner token stays intact despite 401 on /api/monitor/patrol
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 1);
    assert.equal(mounted.findByTestId("monitor-unlock-form").length, 0);
    assert.equal(mounted.findByTestId("patrol-error-banner").length, 1);
    assert.equal(
      globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
      VALID_OWNER_TOKEN,
    );

    // Explicit click on patrol-refresh-btn receiving 401 STILL keeps /api/stats unlocked!
    mounted.findByTestId("patrol-refresh-btn")[0].props.onClick();
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 1);
    assert.equal(
      globalThis.localStorage.getItem(monitorStorage.OWNER_TOKEN_LOCAL_KEY),
      VALID_OWNER_TOKEN,
    );

    // 404 degrades gracefully to patrol-unsupported-state
    patrolStatus = 404;
    mounted.findByTestId("patrol-refresh-btn")[0].props.onClick();
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();
    assert.equal(mounted.findByTestId("patrol-unsupported-state").length, 1);
    assert.equal(mounted.findByTestId("section-kpi-cards").length, 1);
  } finally {
    mounted.unmount();
  }
});

test("PR 2 observability: busy Shanghai pull worker is NOT offline, 403 maps to unauthorized, and ejs_pool/cold latency validate", async () => {
  // 1. Pull mode with waiting_workers=0 but pending_tasks>0 or connected_nodes>0 must stay online (never false offline!)
  const busyStats = createRichStatsSnapshot({
    shanghai: {
      ...createRichStatsSnapshot().shanghai,
      mode: "pull",
      waiting_workers: 0,
      connected_nodes: 2,
      pending_tasks: 3,
      queued_tasks: 0,
    },
  });
  const busyHealth = monitorViewModel.summarizeShanghaiNodeHealth(busyStats);
  assert.equal(busyHealth.status, "online");
  assert.equal(busyHealth.connectedNodes, 2);
  assert.match(busyHealth.summaryText, /2 节点在线/);

  const trueOfflineStats = createRichStatsSnapshot({
    shanghai: {
      ...createRichStatsSnapshot().shanghai,
      mode: "pull",
      waiting_workers: 0,
      connected_nodes: 0,
      pending_tasks: 0,
      queued_tasks: 0,
    },
  });
  assert.equal(monitorViewModel.summarizeShanghaiNodeHealth(trueOfflineStats).status, "offline");

  // 2. 403 FORBIDDEN on /api/stats and /api/monitor/patrol returns kind='unauthorized'
  const mock403Fetch = async () =>
    new Response(
      JSON.stringify({
        schema_version: "1.0",
        code: "FORBIDDEN",
        error: { code: "FORBIDDEN", message: "当前凭据无权访问统计接口", retryable: false },
      }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );
  const st403 = await monitorStorage.fetchSameOriginOwnerStats(VALID_OWNER_TOKEN, mock403Fetch);
  assert.equal(st403.ok, false);
  assert.equal(st403.kind, "unauthorized");
  assert.equal(st403.status, 403);
  const pt403 = await monitorStorage.fetchSameOriginOwnerPatrol(VALID_OWNER_TOKEN, mock403Fetch);
  assert.equal(pt403.ok, false);
  assert.equal(pt403.kind, "unauthorized");
  assert.equal(pt403.status, 403);

  // 3. New ejs_pool, ejs_mode, and parse_latency_cold_ms pass statsValidation
  const withEjs = createRichStatsSnapshot({
    runtime: { ...createRichStatsSnapshot().runtime, ejs_mode: "pool" },
    parse_latency_cold_ms: createRichStatsSnapshot().parse_latency_ms,
    youtube_helper: {
      enabled: true,
      disabled_by_config: false,
      active_player_cached: true,
      active_variant: "tv",
      refresh_attempts: 2,
      refresh_successes: 2,
      refresh_failures: 0,
      cooldown_skips: 0,
      consecutive_failures: 0,
      in_cooldown: false,
      challenge_lru_entries: 12,
      challenge_lru_hits: 30,
      challenge_lru_misses: 4,
      ejs_pool: {
        mode: "pool",
        max_workers: 4,
        active_workers: 1,
        idle_workers: 2,
        spawning_workers: 0,
        pool_warm_hits: 10,
        pool_compiles: 2,
        cold_spawns: 3,
        stale_eof_retries: 0,
        oneshot_solves: 0,
        solve_latency_sum_ms: 480,
        solve_latency_max_ms: 120,
        recycles_by_reason: {
          max_requests: 1,
          unhealthy: 0,
          stale_eof: 0,
          burst_idle_evict: 0,
          rollover_evict: 0,
          timeout_kill: 0,
        },
      },
    },
  });
  assert.equal(statsTypes.isValidStatsSnapshot(withEjs), true);
  assert.equal(
    statsTypes.isValidStatsSnapshot({ ...withEjs, parse_latency_cold_ms: "bad" }),
    false,
  );
});

test("v0.1.12 C-2 & E-1: cross-node version mismatch alert, traffic stratification, failure attribution, admission rejections, and channel filter", () => {
  const base = createRichStatsSnapshot();
  const v0112 = createRichStatsSnapshot({
    runtime: { ...base.runtime, version: "2116e38829acb9c6551a17c985e016f627771980" },
    requests: {
      ...base.requests,
      by_role: { anonymous: 180, owner: 12, agent: 6, friend: 2 },
      by_traffic_source: { organic: 190, patrol: 8, smoke: 2 },
      by_traffic_source_outcome: {
        organic: { total: 190, ok: 175, failed: 15, rate_limited: 5 },
        patrol: { total: 8, ok: 7, failed: 1, rate_limited: 0 },
        smoke: { total: 2, ok: 2, failed: 0, rate_limited: 0 },
      },
      failure_attribution: {
        admission_429: 4,
        upstream_429: 1,
        circuit_open: 2,
        platform_disabled: 0,
        client_4xx: 3,
        upstream_failure: 6,
      },
    },
    admission: {
      ...base.admission,
      resolve: {
        active: 1, queued: 0, concurrency_limit: 8, queue_limit: 16,
        waited: 2, granted: 2, timeout: 0, full: 0, canceled: 0, wait_ms_total: 40, wait_ms_max: 25,
      },
      coalesce: {
        active: 3, queued: 0, concurrency_limit: 32, queue_limit: 0,
        waited: 0, granted: 0, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0,
      },
      rejections: {
        client_rate_limit: 3,
        client_concurrency: 1,
        global_rate_limit: 0,
        platform_rate_limit: 0,
        platform_concurrency: 0,
        queue_full: 0,
        queue_timeout: 0,
        client_table_full: 0,
        coalesce_global_limit: 0,
        coalesce_waiters_full: 2,
        finalize_body_gate: 0,
        auth_key_limit: 1,
        auth_failure_throttle: 0,
      },
    },
    shanghai: {
      ...base.shanghai,
      connected_nodes: 2,
      waiting_workers: 5,
      worker_versions: [
        { version: "2116e38829acb9c6551a17c985e016f627771980", connected_nodes: 1, waiting_workers: 3, pending_tasks: 0 },
        { version: "aaaaaaa111111111111111111111111111111111", connected_nodes: 1, waiting_workers: 2, pending_tasks: 1 },
      ],
    },
  });

  // 1. Validation accepts v0.1.12 fields and rejects malformed optional fields
  assert.equal(statsTypes.isValidStatsSnapshot(v0112), true);
  assert.equal(
    statsTypes.isValidStatsSnapshot({
      ...v0112,
      shanghai: { ...v0112.shanghai, worker_versions: [{ version: "", connected_nodes: 1, waiting_workers: 1, pending_tasks: 0 }] },
    }),
    false,
  );
  assert.equal(
    statsTypes.isValidStatsSnapshot({
      ...v0112,
      requests: { ...v0112.requests, by_role: { anonymous: -1, owner: 0, agent: 0, friend: 0 } },
    }),
    false,
  );

  // 2. Cross-node version alignment and SHANGHAI_VERSION_SPLIT alert (2+ distinct versions)
  const shSummary = monitorViewModel.summarizeShanghaiNodeHealth(v0112);
  assert.equal(shSummary.hasVersionDrift, true);
  assert.equal(shSummary.versionDriftKind, "split");
  assert.equal(shSummary.hasVersionMismatch, true);
  assert.equal(shSummary.workerVersions.length, 2);
  assert.equal(shSummary.workerVersions[0].alignment, "match");
  assert.equal(shSummary.workerVersions[1].alignment, "split");

  const health = monitorViewModel.evaluateMonitorHealthAndAlerts(v0112);
  const splitAlert = health.alerts.find((a) => a.code === "SHANGHAI_VERSION_SPLIT");
  assert.ok(splitAlert, "expected SHANGHAI_VERSION_SPLIT alert");
  assert.equal(splitAlert.severity, "warn");
  assert.match(splitAlert.detail, /aaaaaaa/);

  // 3. Shanghai telemetry scopes include by_channel (anonymous / owner) and DNS error counters
  const anonSh = monitorViewModel.buildShanghaiTelemetryViewModel(
    v0112.shanghai,
    "anonymous",
    v0112.runtime.version,
  );
  assert.equal(anonSh.scope, "anonymous");
  assert.equal(anonSh.hasVersionMismatch, true);
  assert.equal(typeof anonSh.dnsHostTimeouts, "number");
  assert.equal(typeof anonSh.dnsHostErrors, "number");
  assert.equal(typeof anonSh.dnsNonPublicRejected, "number");

  // 4. Traffic stratification, failure attribution & admission 429 rejections view model
  const strat = monitorViewModel.buildTrafficStratificationViewModel(v0112);
  assert.equal(strat.hasStratification, true);
  assert.equal(strat.sources[0].key, "organic");
  assert.equal(strat.sources[0].total, 190);
  assert.equal(strat.sources[0].ok, 175);
  assert.equal(strat.sources[0].rateLimited, 5);
  assert.equal(strat.totalAttributedFailures, 16);
  assert.equal(strat.totalAdmissionRejections, 7);
  assert.equal(strat.admissionRejections[0].key, "client_rate_limit");
  assert.equal(strat.admissionRejections[0].count, 3);

  // 5. Concurrency pools include resolve & coalesce when provided
  const poolIds = monitorViewModel.buildConcurrencyPoolRows(v0112).map((p) => p.id);
  assert.ok(poolIds.includes("resolve"));
  assert.ok(poolIds.includes("coalesce"));

  // 6. Platform Health since_start channel filter separates anonymous vs owner
  const anonRows = statsTypes.aggregatePlatformHealth(v0112, "since_start", "anonymous");
  const ownerRows = statsTypes.aggregatePlatformHealth(v0112, "since_start", "owner");
  const allRows = statsTypes.aggregatePlatformHealth(v0112, "since_start", "all");
  const sum = (rows) => rows.reduce((acc, r) => acc + r.total, 0);
  assert.equal(sum(anonRows) + sum(ownerRows), sum(allRows));
});

test("v0.1.12 Monitor Convergence (Scheme B): Shanghai skip noise fix, TikTok unproxied noise fix, SLA egress_restricted/CONTENT_UNAVAILABLE/Patrol isolation, and zero auto-fill CSS audit", () => {
  const rawBase = createRichStatsSnapshot();
  const idlePool = (limit, qLimit) => ({
    active: 0, queued: 0, concurrency_limit: limit, queue_limit: qLimit,
    waited: 0, granted: 10, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0,
  });
  const idleSlot = (limit) => ({
    enabled: true, active: 0, waiting: 0, concurrency_limit: limit,
    total: { acquired_count: 10, wait_count: 0, canceled_count: 0, wait_ms_total: 0, wait_ms_max: 0 },
  });
  const base = createRichStatsSnapshot({
    admission: {
      fast: idlePool(16, 64),
      resolve: idlePool(8, 32),
      coalesce: idlePool(32, 0),
      slow: idlePool(4, 16),
      generic_slow: idlePool(2, 8),
      owner: idlePool(8, 32),
    },
    ytdlp: idleSlot(4),
    ytdlp_generic: idleSlot(2),
    shanghai: {
      ...rawBase.shanghai,
      queued_tasks: 0,
      pending_tasks: 0,
      total: { ...rawBase.shanghai.total, hits: 20, fallbacks: 0, queue_timeouts: 0 },
    },
  });
  const makeHealthySnap = (overrides = {}) => ({ ...base, ...overrides });

  // 1. PR #178 P2-1: Single unified Shanghai version differing from Tokyo (normal skipped release) emits ZERO alerts
  const normalSkipSnap = makeHealthySnap({
    runtime: { ...base.runtime, version: "2116e38829acb9c6551a17c985e016f627771980" },
    shanghai: {
      ...base.shanghai,
      connected_nodes: 2,
      waiting_workers: 4,
      worker_versions: [
        { version: "f5c291a000000000000000000000000000000000", connected_nodes: 2, waiting_workers: 4, pending_tasks: 0 },
      ],
    },
  });
  const normalSh = monitorViewModel.summarizeShanghaiNodeHealth(normalSkipSnap);
  assert.equal(normalSh.hasVersionDrift, false);
  assert.equal(normalSh.versionDriftKind, "none");
  assert.equal(normalSh.workerVersions[0].alignment, "independent");
  const normalHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(normalSkipSnap);
  assert.equal(normalHealth.level, "healthy");
  assert.equal(
    normalHealth.alerts.some((a) => a.code.startsWith("SHANGHAI_VERSION_")),
    false,
    "single skipped Shanghai release must NOT trigger version mismatch alarm",
  );

  // Unknown version worker DOES trigger SHANGHAI_VERSION_UNKNOWN warning
  const unknownWorkerSnap = makeHealthySnap({
    runtime: { ...base.runtime, version: "2116e38829acb9c6551a17c985e016f627771980" },
    shanghai: {
      ...base.shanghai,
      connected_nodes: 1,
      waiting_workers: 2,
      worker_versions: [
        { version: "unknown", connected_nodes: 1, waiting_workers: 2, pending_tasks: 0 },
      ],
    },
  });
  const unknownHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(unknownWorkerSnap);
  assert.ok(
    unknownHealth.alerts.some((a) => a.code === "SHANGHAI_VERSION_UNKNOWN" && a.severity === "warn"),
    "unknown Shanghai worker version must emit SHANGHAI_VERSION_UNKNOWN warn",
  );

  // 2. M-3: Single unproxied TikTok WAF probe must NOT trigger TIKTOK_WAF_BLOCKED or pollute top health bar
  const unproxiedTkSnap = makeHealthySnap({
    tiktok: {
      proxy_configured: false,
      transport_mode: "chrome150",
      hydration_ok: 0,
      waf_blocked: 1,
      content_not_found: 0,
      play_302_ok: 0,
      play_302_failed: 0,
      finalize_ok: 0,
      finalize_failed: 0,
    },
  });
  const unproxiedTkHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(unproxiedTkSnap);
  assert.equal(unproxiedTkHealth.level, "healthy");
  assert.equal(unproxiedTkHealth.alerts.some((a) => a.code.startsWith("TIKTOK_")), false);

  // Proxied TikTok: 1 WAF hit -> warn (TIKTOK_RISK_DEGRADED), 3 WAF hits -> danger (TIKTOK_WAF_BLOCKED)
  const proxied1Waf = monitorViewModel.evaluateMonitorHealthAndAlerts(
    makeHealthySnap({
      tiktok: {
        proxy_configured: true,
        transport_mode: "chrome150",
        hydration_ok: 0,
        waf_blocked: 1,
        content_not_found: 0,
        play_302_ok: 0,
        play_302_failed: 0,
      },
    }),
  );
  assert.ok(proxied1Waf.alerts.some((a) => a.code === "TIKTOK_RISK_DEGRADED" && a.severity === "warn"));
  assert.equal(proxied1Waf.alerts.some((a) => a.code === "TIKTOK_WAF_BLOCKED"), false);

  const proxied3Waf = monitorViewModel.evaluateMonitorHealthAndAlerts(
    makeHealthySnap({
      tiktok: {
        proxy_configured: true,
        transport_mode: "chrome150",
        hydration_ok: 0,
        waf_blocked: 3,
        content_not_found: 0,
        play_302_ok: 0,
        play_302_failed: 0,
      },
    }),
  );
  assert.ok(proxied3Waf.alerts.some((a) => a.code === "TIKTOK_WAF_BLOCKED" && a.severity === "danger"));

  // 3. Mixed organic + patrol day with point-in-time tiktok/vimeo egress_restricted & youtube CONTENT_UNAVAILABLE
  const mixedDailyUnproxied = base.daily.map((d, idx) =>
    idx < base.daily.length - 1
      ? d
      : {
          ...d,
          total: 29,
          ok: 25,
          failed: 4,
          synthetic_probe_total: 19,
          synthetic_probe_ok: 17,
          synthetic_probe_failed: 2,
          by_platform: {
            douyin: {
              total: 25,
              ok: 25,
              failed: 0,
              by_code: { OK: 25 },
              synthetic_total: 17,
              synthetic_ok: 17,
              synthetic_failed: 0,
              synthetic_by_code: { OK: 17 },
              p95_ms: 300,
            },
            tiktok: {
              total: 2,
              ok: 0,
              failed: 2,
              by_code: { UPSTREAM_BLOCKED: 2 },
              egress_restricted: 2,
              synthetic_total: 1,
              synthetic_ok: 0,
              synthetic_failed: 1,
              synthetic_by_code: { UPSTREAM_BLOCKED: 1 },
              p95_ms: 420,
            },
            vimeo: {
              total: 1,
              ok: 0,
              failed: 1,
              by_code: { UPSTREAM_BLOCKED: 1 },
              egress_restricted: 1,
              synthetic_total: 1,
              synthetic_ok: 0,
              synthetic_failed: 1,
              synthetic_by_code: { UPSTREAM_BLOCKED: 1 },
              p95_ms: 510,
            },
            youtube: {
              total: 1,
              ok: 0,
              failed: 1,
              by_code: { CONTENT_UNAVAILABLE: 1 },
              p95_ms: 280,
            },
          },
        },
  );

  // 3a. Point-in-time unproxied tiktok (egress_restricted=2) + vimeo (1) + youtube CONTENT_UNAVAILABLE (1) excluded -> 25/25 = 100.0% authoritative SLA!
  //     Unauthenticated UA probes (19) are kept in authoritative SLA and reported separately in organicTotal/organicOk.
  const mixedUnproxied = makeHealthySnap({
    daily: mixedDailyUnproxied,
    tiktok: {
      proxy_configured: false,
      transport_mode: "chrome150",
      hydration_ok: 0,
      waf_blocked: 2,
      content_not_found: 0,
      play_302_ok: 0,
      play_302_failed: 0,
    },
  });
  assert.equal(statsTypes.isValidStatsSnapshot(mixedUnproxied), true);
  const mixedTv = statsTypes.computeTodayVsYesterday(mixedUnproxied);
  assert.equal(mixedTv.total, 29);
  assert.equal(mixedTv.ok, 25);
  assert.equal(mixedTv.syntheticProbeTotal, 19);
  assert.equal(mixedTv.syntheticBreakdownComplete, true);
  assert.equal(mixedTv.organicTotal, 10);
  assert.equal(mixedTv.organicOk, 8);
  assert.equal(mixedTv.effectiveOk, 25);
  assert.equal(mixedTv.effectiveTotal, 25);
  assert.equal(mixedTv.effectiveSuccessRate, 100);
  assert.deepEqual(mixedTv.exclusionBreakdown, {
    admissionRateLimited: 0,
    client4xx: 0,
    nonUpstream: 0,
    contentUnavailable: 1,
    noMedia: 0,
    contentBoundaryBlocked: 0,
    serviceUnconfigured: 0,
    platformDisabled: 0,
    securityRejected: 0,
    negativeCacheBlocked: 0,
    egressRestricted: 3,
    syntheticProbe: 19,
    upstreamRateLimited: 0,
    unattributedRateLimited: 0,
    unattributedTikTokBlocked: 0,
  });
  const mixedHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(mixedUnproxied);
  assert.equal(mixedHealth.level, "healthy");
  assert.equal(mixedHealth.primaryNodeStatus, "online");

  // Daily chart trend line plots SLA 100% (aligned with KPI 2 & top health bar)
  const mixedChart = monitorViewModel.buildMonitorDailyChartView(mixedUnproxied, 7, null);
  assert.equal(mixedChart.activePoint?.effectiveSuccessRate, 100);
  assert.equal(mixedChart.activePoint?.syntheticProbeTotal, 19);

  // 3b. Point-in-time proxied TikTok failures (`egress_proxied_blocked: 2`) remain real SLA failures (25/27 = 92.6%),
  //     and switching current `proxy_configured` NEVER alters historical day-level SLA!
  const mixedDailyProxied = mixedDailyUnproxied.map((d, idx) =>
    idx < mixedDailyUnproxied.length - 1
      ? d
      : {
          ...d,
          by_platform: {
            ...d.by_platform,
            tiktok: {
              ...d.by_platform.tiktok,
              egress_restricted: 0,
              egress_proxied_blocked: 2,
            },
          },
        },
  );
  const mixedProxied = makeHealthySnap({
    daily: mixedDailyProxied,
    tiktok: {
      proxy_configured: false, // Even if proxy is later disabled, historical proxied failures stay real failures!
      transport_mode: "chrome150",
      hydration_ok: 10,
      waf_blocked: 0,
      content_not_found: 0,
      play_302_ok: 10,
      play_302_failed: 0,
    },
  });
  const mixedProxiedTv = statsTypes.computeTodayVsYesterday(mixedProxied);
  assert.equal(mixedProxiedTv.effectiveOk, 25);
  assert.equal(mixedProxiedTv.effectiveTotal, 27);
  assert.equal(Number(mixedProxiedTv.effectiveSuccessRate.toFixed(1)), 92.6);
  assert.equal(mixedProxiedTv.exclusionBreakdown.egressRestricted, 1); // Only Vimeo (1), NOT proxied TikTok

  // 3c. Core platform (douyin) UPSTREAM_BLOCKED & non-vimeo Tier-2 (ytdlp_unmatched) UPSTREAM_BLOCKED are NEVER excluded
  assert.equal(statsTypes.isEgressRestrictedPlatform("douyin", false), false);
  assert.equal(statsTypes.isEgressRestrictedPlatform("ytdlp_unmatched", false), false);
  assert.equal(statsTypes.isEgressRestrictedPlatform("vimeo", false), true);
  assert.equal(statsTypes.isEgressRestrictedPlatform("vimeo_album", false), true);
  assert.equal(statsTypes.isEgressRestrictedPlatform("tiktok", false), true);
  assert.equal(statsTypes.isEgressRestrictedPlatform("tiktok", true), false);

  // 3d. Patrol-only low-traffic day (0 organic, 19 patrol with 2 point-in-time egress blocks):
  //     Authoritative SLA = 17/17 = 100% (healthy, zero false alarm); organicTotal = 0 & organicHeuristicRate = null.
  const patrolOnlyDaily = base.daily.map((d, idx) =>
    idx < base.daily.length - 1
      ? d
      : {
          ...d,
          total: 19,
          ok: 17,
          failed: 2,
          synthetic_probe_total: 19,
          synthetic_probe_ok: 17,
          synthetic_probe_failed: 2,
          by_platform: {
            douyin: {
              total: 17, ok: 17, failed: 0, by_code: { OK: 17 },
              synthetic_total: 17, synthetic_ok: 17, synthetic_failed: 0, synthetic_by_code: { OK: 17 },
              p95_ms: 210,
            },
            tiktok: {
              total: 1, ok: 0, failed: 1, by_code: { UPSTREAM_BLOCKED: 1 }, egress_restricted: 1,
              synthetic_total: 1, synthetic_ok: 0, synthetic_failed: 1, synthetic_by_code: { UPSTREAM_BLOCKED: 1 },
              p95_ms: 340,
            },
            vimeo: {
              total: 1, ok: 0, failed: 1, by_code: { UPSTREAM_BLOCKED: 1 }, egress_restricted: 1,
              synthetic_total: 1, synthetic_ok: 0, synthetic_failed: 1, synthetic_by_code: { UPSTREAM_BLOCKED: 1 },
              p95_ms: 480,
            },
          },
        },
  );
  const patrolOnlySnap = makeHealthySnap({ daily: patrolOnlyDaily });
  const patrolOnlyTv = statsTypes.computeTodayVsYesterday(patrolOnlySnap);
  assert.equal(patrolOnlyTv.total, 19);
  assert.equal(patrolOnlyTv.ok, 17);
  assert.equal(patrolOnlyTv.organicTotal, 0);
  assert.equal(patrolOnlyTv.organicHeuristicRate, null);
  assert.equal(patrolOnlyTv.effectiveTotal, 17);
  assert.equal(patrolOnlyTv.effectiveSuccessRate, 100);
  assert.equal(monitorViewModel.evaluateMonitorHealthAndAlerts(patrolOnlySnap).level, "healthy");

  // 4. CSS layout audit: zero auto-fill rules left in monitor.css (prevents M-2 / M-5 empty phantom tracks)
  const monitorCss = readFileSync(join(FRONTEND_DIR, "src/monitor/monitor.css"), "utf8");
  assert.equal(/\bauto-fill\b/.test(monitorCss), false, "monitor.css must not use auto-fill tracks that create wide right-side voids");
});

test("v0.1.12 Monitor UI RSI Round 2: bento grids, symmetric panels, chart aspect parity, patrol nowrap, and zero inline styles", () => {
  const monitorCss = readFileSync(join(FRONTEND_DIR, "src/monitor/monitor.css"), "utf8");
  const ytCardSrc = readFileSync(join(FRONTEND_DIR, "src/monitor/components/YouTubeHelperCard.vue"), "utf8");
  const shCardSrc = readFileSync(join(FRONTEND_DIR, "src/monitor/components/ShanghaiTelemetryCard.vue"), "utf8");
  const tkCardSrc = readFileSync(join(FRONTEND_DIR, "src/monitor/components/TikTokRiskCard.vue"), "utf8");
  const patrolCardSrc = readFileSync(join(FRONTEND_DIR, "src/monitor/components/PlatformPatrolCard.vue"), "utf8");
  const appSrc = readFileSync(join(FRONTEND_DIR, "src/monitor/MonitorApp.vue"), "utf8");

  // 1. 5-item & 7-item bento grids eliminate orphan rows in YouTubeHelperCard & ShanghaiTelemetryCard
  assert.match(ytCardSrc, /mon-yth-metrics-grid--5-bento/);
  assert.match(shCardSrc, /mon-yth-metrics-grid--7-bento/);
  assert.match(shCardSrc, /data-testid="shanghai-hit-rate-box"/);
  assert.match(monitorCss, /\.mon-yth-metrics-grid--5-bento\s*\{/);
  assert.match(monitorCss, /\.mon-yth-metrics-grid--7-bento\s*\{/);

  // 2. TikTokRiskCard concise panel title prevents header badge wrap; subtitle still notes /api/tiktok/finalize
  assert.match(tkCardSrc, /Route C\+ 扩展协作收口/);
  assert.doesNotMatch(tkCardSrc, /<h3[^>]*>Route C\+ 扩展协作收口（\/api\/tiktok\/finalize）<\/h3>/);
  assert.match(tkCardSrc, /\/api\/tiktok\/finalize/);

  // 3. ShanghaiTelemetryViewModel exposes direct hit/fallback rate telemetry for symmetric left-panel progress bar
  const shVm = monitorViewModel.buildShanghaiTelemetryViewModel(
    createRichStatsSnapshot().shanghai,
    "total",
    "v0.1.12",
  );
  assert.equal(shVm.totalDispatched, shVm.hits + shVm.fallbacks);
  assert.equal(typeof shVm.hitRateText, "string");
  assert.equal(typeof shVm.fallbackRateText, "string");
  assert.ok(shVm.hitRatioPct === null || (shVm.hitRatioPct >= 0 && shVm.hitRatioPct <= 100));

  // 4. Section 3 chart aspect parity: Hourly viewBox width 512 matches Daily 640 under 1.25fr : 1fr grid
  const hourlyView = monitorViewModel.buildMonitorHourlyChartView(createRichStatsSnapshot(), null);
  assert.equal(hourlyView.chart.width, 512);
  assert.equal(hourlyView.chart.height, 240);
  assert.match(appSrc, /mon-chart-card/);
  assert.match(appSrc, /mon-chart-toolbar--split/);

  // 5. Patrol matrix table prevents ms / widow-character wrapping
  assert.match(patrolCardSrc, /mon-table--patrol/);
  assert.match(patrolCardSrc, /mon-patrol-toolbar/);
  assert.match(monitorCss, /\.mon-table--patrol\s+td:nth-child\(1\)/);

  // 6. Responsive KPI grid keeps 5-col down to 1180px and uses 6-col bento below 1180px (zero 3+2 orphan hole)
  assert.match(monitorCss, /@media\s*\(max-width:\s*1179px\)\s*\{[\s\S]*?\.mon-kpi-grid\s*\{[\s\S]*?repeat\(6,/);
});

test("v0.1.12 Joint Review (J-R1..J-R4 & J-R6.3): upstream 429 retention, unauthenticated UA anti-blinding, legacy synthetic honesty, historical TikTok proxy immutability, and Shanghai 4-state versions", () => {
  const idlePool = (limit, qLimit) => ({
    active: 0, queued: 0, concurrency_limit: limit, queue_limit: qLimit,
    waited: 0, granted: 10, timeout: 0, full: 0, canceled: 0, wait_ms_total: 0, wait_ms_max: 0,
  });
  const idleSlot = (limit) => ({
    enabled: true, active: 0, waiting: 0, concurrency_limit: limit,
    total: { acquired_count: 10, wait_count: 0, canceled_count: 0, wait_ms_total: 0, wait_ms_max: 0 },
  });
  const rawBase = createRichStatsSnapshot();
  const base = createRichStatsSnapshot({
    admission: {
      fast: idlePool(16, 64), resolve: idlePool(8, 32), coalesce: idlePool(32, 0),
      slow: idlePool(4, 16), generic_slow: idlePool(2, 8), owner: idlePool(8, 32),
    },
    ytdlp: idleSlot(4),
    ytdlp_generic: idleSlot(2),
    shanghai: {
      ...rawBase.shanghai,
      queued_tasks: 0,
      pending_tasks: 0,
      total: { ...rawBase.shanghai.total, hits: 20, fallbacks: 0, queue_timeouts: 0 },
    },
  });

  // --- J-R1: Mixed upstream 429 (3) + local admission 429 (2) + OK (5) ---
  // Only admission_rate_limited (2) is excluded; upstream_rate_limited (3) remains an SLA failure -> 5/8 = 62.5%!
  const jr1Snap = {
    ...base,
    requests: {
      ...base.requests,
      total: 10,
      by_channel: { anonymous: 10, owner: 0 },
      failure_attribution: {
        admission_429: 2,
        upstream_429: 3,
        circuit_open: 0,
        platform_disabled: 0,
        client_4xx: 0,
        upstream_failure: 0,
      },
      by_platform_code_channel: [
        { platform: "instagram", code: "OK", channel: "anonymous", count: 5 },
        { platform: "instagram", code: "RATE_LIMITED", channel: "anonymous", count: 5 },
      ],
      admission_429_by_platform: [
        { platform: "instagram", channel: "anonymous", count: 2 },
      ],
    },
    daily: base.daily.map((d, idx) =>
      idx < base.daily.length - 1
        ? d
        : {
            ...d,
            total: 10,
            ok: 5,
            failed: 5,
            by_platform: {
              instagram: {
                total: 10,
                ok: 5,
                failed: 5,
                by_code: { OK: 5, RATE_LIMITED: 5 },
                admission_rate_limited: 2,
                upstream_rate_limited: 3,
                p95_ms: 350,
              },
            },
          },
    ),
  };
  assert.equal(statsTypes.isValidStatsSnapshot(jr1Snap), true);
  const jr1Today = statsTypes.computeTodayVsYesterday(jr1Snap);
  assert.equal(jr1Today.effectiveOk, 5);
  assert.equal(jr1Today.effectiveTotal, 8);
  assert.equal(jr1Today.effectiveSuccessRate, 62.5);
  assert.equal(jr1Today.exclusionBreakdown.admissionRateLimited, 2);
  assert.equal(jr1Today.exclusionBreakdown.upstreamRateLimited, 3);
  assert.equal(jr1Today.exclusionBreakdown.unattributedRateLimited, 0);
  const jr1Health = monitorViewModel.evaluateMonitorHealthAndAlerts(jr1Snap);
  assert.equal(jr1Health.level, "critical");
  assert.ok(jr1Health.alerts.some((a) => a.code === "EFFECTIVE_RATE_CRITICAL"));

  // since_start view also separates local admission_429_by_platform from upstream 429!
  const jr1SinceStart = statsTypes.aggregatePlatformHealth(jr1Snap, "since_start");
  const igSince = jr1SinceStart.find((r) => r.platform === "instagram");
  assert.ok(igSince);
  assert.equal(igSince.effectiveOk, 5);
  assert.equal(igSince.effectiveTotal, 8);
  assert.equal(igSince.effectiveSuccessRate, 62.5);
  assert.equal(igSince.exclusionBreakdown.admissionRateLimited, 2);
  assert.equal(igSince.exclusionBreakdown.upstreamRateLimited, 3);

  // Legacy unattributed RATE_LIMITED (no admission/upstream split) is conservatively NOT silently excluded
  const legacy429Eff = statsTypes.computeEffectiveSuccessRate(5, 10, { OK: 5, RATE_LIMITED: 5 });
  assert.equal(legacy429Eff.excludedCount, 0);
  assert.equal(legacy429Eff.effectiveTotal, 10);
  assert.equal(legacy429Eff.effectiveSuccessRate, 50);
  assert.equal(legacy429Eff.exclusionBreakdown.unattributedRateLimited, 5);

  // --- J-R2: Unauthenticated spoofed Patrol UA cannot hide failures or blind alerts ---
  const jr2Snap = {
    ...base,
    daily: base.daily.map((d, idx) =>
      idx < base.daily.length - 1
        ? d
        : {
            ...d,
            total: 25,
            ok: 5,
            failed: 20,
            synthetic_probe_total: 20,
            synthetic_probe_ok: 0,
            synthetic_probe_failed: 20,
            by_platform: {
              douyin: {
                total: 25,
                ok: 5,
                failed: 20,
                by_code: { OK: 5, UPSTREAM_UNAVAILABLE: 20 },
                synthetic_total: 20,
                synthetic_ok: 0,
                synthetic_failed: 20,
                synthetic_by_code: { UPSTREAM_UNAVAILABLE: 20 },
                p95_ms: 400,
              },
            },
          },
    ),
  };
  const jr2Today = statsTypes.computeTodayVsYesterday(jr2Snap);
  assert.equal(jr2Today.total, 25);
  assert.equal(jr2Today.ok, 5);
  assert.equal(jr2Today.effectiveOk, 5);
  assert.equal(jr2Today.effectiveTotal, 25, "spoofed unauthenticated Patrol UA MUST NOT be excluded from authoritative SLA");
  assert.equal(jr2Today.effectiveSuccessRate, 20);
  assert.equal(jr2Today.organicTotal, 5);
  assert.equal(jr2Today.organicOk, 5);
  assert.equal(jr2Today.organicHeuristicRate, 100);
  const jr2Health = monitorViewModel.evaluateMonitorHealthAndAlerts(jr2Snap);
  assert.equal(jr2Health.level, "critical");
  assert.equal(jr2Health.primaryNodeStatus, "offline");
  assert.ok(jr2Health.alerts.some((a) => a.code === "EFFECTIVE_RATE_CRITICAL"));

  // --- J-R3: Legacy schema_version=1 snapshot missing synthetic_probe_ok/failed never fabricates 100% ---
  const jr3Snap = {
    ...base,
    daily: base.daily.map((d, idx) =>
      idx < base.daily.length - 1
        ? d
        : {
            ...d,
            total: 20,
            ok: 10,
            failed: 10,
            synthetic_probe_total: 10,
            synthetic_probe_ok: 0,
            synthetic_probe_failed: 0,
            by_platform: {
              douyin: {
                total: 20,
                ok: 10,
                failed: 10,
                by_code: { OK: 10, UPSTREAM_UNAVAILABLE: 10 },
                p95_ms: 200,
              },
            },
          },
    ),
  };
  const jr3Today = statsTypes.computeTodayVsYesterday(jr3Snap);
  assert.equal(jr3Today.syntheticBreakdownComplete, false);
  assert.equal(jr3Today.syntheticStatus, "incomplete_legacy");
  assert.equal(jr3Today.syntheticProbeOk, null);
  assert.equal(jr3Today.syntheticProbeFailed, null);
  assert.equal(jr3Today.organicOk, null);
  assert.equal(jr3Today.organicFailed, null);
  assert.equal(jr3Today.organicHeuristicRate, null, "legacy incomplete snapshot must report unknown organic rate instead of 100%");
  assert.equal(jr3Today.effectiveOk, 10);
  assert.equal(jr3Today.effectiveTotal, 20);
  assert.equal(jr3Today.effectiveSuccessRate, 50);

  // --- J-R4: Toggling current stats.tiktok.proxy_configured NEVER mutates historical day SLA ---
  const histDaily = base.daily.map((d, idx) => {
    if (idx === base.daily.length - 2) {
      return {
        ...d,
        total: 10,
        ok: 5,
        failed: 5,
        by_platform: {
          douyin: { total: 5, ok: 5, failed: 0, by_code: { OK: 5 }, p95_ms: 100 },
          // Recorded at request time when proxy was OFF: egress_restricted = 5
          tiktok: { total: 5, ok: 0, failed: 5, by_code: { UPSTREAM_BLOCKED: 5 }, egress_restricted: 5, p95_ms: 300 },
        },
      };
    }
    if (idx === base.daily.length - 1) {
      return {
        ...d,
        total: 10,
        ok: 10,
        failed: 0,
        by_platform: {
          douyin: { total: 10, ok: 10, failed: 0, by_code: { OK: 10 }, p95_ms: 100 },
        },
      };
    }
    return d;
  });
  const jr4False = { ...base, daily: histDaily, tiktok: { proxy_configured: false, transport_mode: "chrome150", hydration_ok: 0, waf_blocked: 5, content_not_found: 0, play_302_ok: 0, play_302_failed: 0 } };
  const jr4True = { ...base, daily: histDaily, tiktok: { proxy_configured: true, transport_mode: "chrome150", hydration_ok: 10, waf_blocked: 0, content_not_found: 0, play_302_ok: 10, play_302_failed: 0 } };
  const tv4False = statsTypes.computeTodayVsYesterday(jr4False);
  const tv4True = statsTypes.computeTodayVsYesterday(jr4True);
  assert.equal(tv4False.yesterdayEffectiveSuccessRate, 100);
  assert.equal(tv4True.yesterdayEffectiveSuccessRate, 100, "changing current proxy_configured must NOT alter recorded historical yesterday SLA");
  assert.equal(tv4False.deltaEffectiveRatePct, tv4True.deltaEffectiveRatePct);

  // Legacy daily TikTok bucket without point-in-time egress attribution is ALSO immune to current proxy toggle
  const legacyHistDaily = histDaily.map((d, idx) =>
    idx !== histDaily.length - 2
      ? d
      : {
          ...d,
          by_platform: {
            ...d.by_platform,
            tiktok: { total: 5, ok: 0, failed: 5, by_code: { UPSTREAM_BLOCKED: 5 }, p95_ms: 300 },
          },
        },
  );
  const legFalse = statsTypes.computeTodayVsYesterday({ ...jr4False, daily: legacyHistDaily });
  const legTrue = statsTypes.computeTodayVsYesterday({ ...jr4True, daily: legacyHistDaily });
  assert.equal(legFalse.yesterdayEffectiveSuccessRate, 50);
  assert.equal(legTrue.yesterdayEffectiveSuccessRate, 50, "legacy unattributed TikTok history must not fluctuate when current proxy toggles");

  // --- J-R6.3: Shanghai 4-state version semantics (match / independent-no-alert / unknown / split + mixed split+unknown) ---
  const splitWithUnknownSnap = {
    ...base,
    runtime: { ...base.runtime, version: "2116e38829acb9c6551a17c985e016f627771980" },
    shanghai: {
      ...base.shanghai,
      connected_nodes: 2,
      waiting_workers: 4,
      worker_versions: [
        { version: "2116e38829acb9c6551a17c985e016f627771980", connected_nodes: 1, waiting_workers: 2, pending_tasks: 0 },
        { version: "unknown", connected_nodes: 1, waiting_workers: 2, pending_tasks: 0 },
      ],
    },
  };
  const splitSh = monitorViewModel.summarizeShanghaiNodeHealth(splitWithUnknownSnap);
  assert.equal(splitSh.versionDriftKind, "split");
  assert.equal(splitSh.hasPrimaryVersionDelta, false);
  const splitHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(splitWithUnknownSnap);
  const splitAlert = splitHealth.alerts.find((a) => a.code === "SHANGHAI_VERSION_SPLIT");
  assert.ok(splitAlert);
  assert.match(splitAlert.detail, /未知版本|unknown/, "split alert must also disclose unknown nodes when both coexist");

  const indepSnap = {
    ...base,
    runtime: { ...base.runtime, version: "2116e38829acb9c6551a17c985e016f627771980" },
    shanghai: {
      ...base.shanghai,
      connected_nodes: 2,
      waiting_workers: 4,
      worker_versions: [
        { version: "f5c291a000000000000000000000000000000000", connected_nodes: 2, waiting_workers: 4, pending_tasks: 0 },
      ],
    },
  };
  const indepSh = monitorViewModel.summarizeShanghaiNodeHealth(indepSnap);
  assert.equal(indepSh.hasPrimaryVersionDelta, true);
  assert.equal(indepSh.hasVersionDrift, false);
  assert.equal(indepSh.workerVersions[0].alignment, "independent");
  assert.equal(
    monitorViewModel.evaluateMonitorHealthAndAlerts(indepSnap).alerts.some((a) => a.code.startsWith("SHANGHAI_VERSION_")),
    false,
  );
});

test("Batch 1A: Decision 1A SLA attribution, 10-way failure panel, anti-whitewash soft alert, Organic table view & Cold P95 sorting", () => {
  const base = createRichStatsSnapshot();

  // 1. SLA exclusions: NO_MEDIA, SERVICE_NOT_CONFIGURED, content_boundary_blocked,
  //    content_boundary_unavailable, platform_disabled, security_rejected_blocked, negative_cache_blocked
  //    all exclude cleanly with zero double-subtraction while preserving real upstream failures.
  const b1aSnap = {
    ...base,
    requests: {
      ...base.requests,
      failure_attribution: {
        admission_429: 2,
        upstream_429: 1,
        circuit_open: 1,
        platform_disabled: 2,
        service_unconfigured: 3,
        content_boundary: 5,
        negative_cache_hit: 4,
        security_rejected: 2,
        client_4xx: 1,
        upstream_failure: 3,
      },
    },
    cache: {
      ...base.cache,
      total: { ...base.cache.total, negative_hits: 4 },
    },
    daily: [
      {
        ...base.daily[base.daily.length - 1],
        date: "2026-12-07",
        total: 35,
        ok: 20,
        failed: 15,
        synthetic_probe_total: 6,
        synthetic_probe_ok: 4,
        synthetic_probe_failed: 2,
        by_platform: {
          douyin: {
            total: 14,
            ok: 10,
            failed: 4,
            cache_hits: 3,
            by_code: { OK: 10, NO_MEDIA: 2, UPSTREAM_BLOCKED: 2 },
            negative_cache_blocked: 1, // 1 real UPSTREAM_BLOCKED + 1 negative cache replay
            synthetic_total: 2,
            synthetic_ok: 2,
            synthetic_failed: 0,
            synthetic_by_code: { OK: 2 },
            p50_ms: 80,
            p95_ms: 210,
            max_ms: 350,
            cold_ok: 7,
            cold_p50_ms: 190,
            cold_p95_ms: 420,
            cold_max_ms: 600,
          },
          bilibili: {
            total: 6,
            ok: 4,
            failed: 2,
            cache_hits: 1,
            by_code: { OK: 4, UPSTREAM_UNAVAILABLE: 2 },
            content_boundary_unavailable: 2, // Bilibili -101/-403 single-video login/VIP
            synthetic_total: 1,
            synthetic_ok: 1,
            synthetic_failed: 0,
            synthetic_by_code: { OK: 1 },
            p50_ms: 120,
            p95_ms: 300,
            max_ms: 480,
            cold_ok: 3,
            cold_p50_ms: 220,
            cold_p95_ms: 680,
            cold_max_ms: 900,
          },
          weibo: {
            total: 5,
            ok: 3,
            failed: 2,
            cache_hits: 0,
            by_code: { OK: 3, UPSTREAM_BLOCKED: 2 },
            content_boundary_blocked: 2, // Weibo ok == -100 login wall
            p50_ms: 90,
            p95_ms: 180,
            max_ms: 240,
            cold_ok: 3,
            cold_p50_ms: 90,
            cold_p95_ms: 180,
            cold_max_ms: 240,
          },
          youtube: {
            total: 5,
            ok: 2,
            failed: 3,
            cache_hits: 0,
            by_code: { OK: 2, SERVICE_NOT_CONFIGURED: 3 },
            synthetic_total: 1,
            synthetic_ok: 1,
            synthetic_failed: 0,
            synthetic_by_code: { OK: 1 },
            p50_ms: 50,
            p95_ms: 90,
            max_ms: 110,
            cold_ok: 2,
            cold_p50_ms: 50,
            cold_p95_ms: 90,
            cold_max_ms: 110,
          },
          facebook: {
            total: 2,
            ok: 0,
            failed: 2,
            cache_hits: 0,
            by_code: { UPSTREAM_UNAVAILABLE: 2 },
            platform_disabled: 2,
            p50_ms: 1,
            p95_ms: 2,
            max_ms: 3,
          },
          vimeo: {
            total: 2,
            ok: 0,
            failed: 2,
            cache_hits: 0,
            by_code: { UPSTREAM_BLOCKED: 2 },
            egress_restricted: 1,
            negative_cache_blocked: 1,
            synthetic_total: 2,
            synthetic_ok: 0,
            synthetic_failed: 2,
            synthetic_by_code: { UPSTREAM_BLOCKED: 2 },
            p50_ms: 40,
            p95_ms: 80,
            max_ms: 100,
          },
          dailymotion: {
            total: 1,
            ok: 1,
            failed: 0,
            cache_hits: 0,
            by_code: { OK: 1 },
            p50_ms: 300,
            p95_ms: 300,
            max_ms: 300,
          },
        },
      },
    ],
  };

  // Add one SSRF security rejection on dailymotion to verify security_rejected_blocked
  b1aSnap.daily[0].total += 1;
  b1aSnap.daily[0].failed += 1;
  b1aSnap.daily[0].by_platform.dailymotion.total = 2;
  b1aSnap.daily[0].by_platform.dailymotion.failed = 1;
  b1aSnap.daily[0].by_platform.dailymotion.by_code = { OK: 1, UPSTREAM_BLOCKED: 1 };
  b1aSnap.daily[0].by_platform.dailymotion.security_rejected_blocked = 1;

  const tv = statsTypes.computeTodayVsYesterday(b1aSnap);
  // 16 total failures:
  //   douyin: 2 NO_MEDIA + 1 negative_cache_blocked excluded, 1 REAL UPSTREAM_BLOCKED retained
  //   bilibili: 2 content_boundary_unavailable excluded
  //   weibo: 2 content_boundary_blocked excluded
  //   youtube: 3 SERVICE_NOT_CONFIGURED excluded
  //   facebook: 2 platform_disabled excluded
  //   vimeo: 1 egress_restricted + 1 negative_cache_blocked excluded (NO double count!)
  //   dailymotion: 1 security_rejected_blocked excluded
  // => 15 excluded, 1 real failure retained => effectiveTotal = 21, effectiveOk = 20 (95.2%)
  assert.equal(tv.excludedCount, 15);
  assert.equal(tv.effectiveTotal, 21);
  assert.equal(tv.effectiveOk, 20);
  assert.equal(Number(tv.effectiveSuccessRate.toFixed(1)), 95.2);
  assert.equal(tv.exclusionBreakdown.noMedia, 2);
  assert.equal(tv.exclusionBreakdown.contentBoundaryBlocked, 4);
  assert.equal(tv.exclusionBreakdown.serviceUnconfigured, 3);
  assert.equal(tv.exclusionBreakdown.platformDisabled, 2);
  assert.equal(tv.exclusionBreakdown.securityRejected, 1);
  assert.equal(tv.exclusionBreakdown.negativeCacheBlocked, 2);
  assert.equal(tv.exclusionBreakdown.egressRestricted, 1);

  // 2. 10-way failure attribution view model + KPI negative hits
  const strat = monitorViewModel.buildTrafficStratificationViewModel(b1aSnap);
  assert.equal(strat.failureAttribution.length, 10);
  assert.equal(strat.totalAttributedFailures, 24);
  const byKey = new Map(strat.failureAttribution.map((item) => [item.key, item]));
  assert.equal(byKey.get("service_unconfigured")?.count, 3);
  assert.equal(byKey.get("content_boundary")?.count, 5);
  assert.equal(byKey.get("negative_cache_hit")?.count, 4);
  assert.equal(byKey.get("security_rejected")?.count, 2);
  assert.equal(byKey.get("upstream_failure")?.count, 3);
  const kpi = monitorViewModel.buildMonitorKpiViewModel(b1aSnap, Date.now(), "session", "light");
  assert.equal(kpi.cacheNegativeHits, 4);

  // 3. Organic read-only Platform Health Table view hides patrol-only Vimeo & preserves exact real-user stats
  const allRows = monitorViewModel.buildSortedPlatformHealthRows(b1aSnap, "today", "coldP95Ms", "desc", "all", "all");
  assert.equal(allRows.some((r) => r.platform === "vimeo"), true);
  // Cold P95 desc sort puts bilibili (680ms) before douyin (420ms) before weibo (180ms)
  assert.equal(allRows[0].platform, "bilibili");
  assert.equal(allRows[1].platform, "douyin");
  assert.equal(allRows[2].platform, "weibo");

  const organicRows = monitorViewModel.buildSortedPlatformHealthRows(b1aSnap, "today", "total", "desc", "all", "organic");
  assert.equal(organicRows.some((r) => r.platform === "vimeo"), false, "patrol-only platform must be hidden in organic view");
  const orgDouyin = organicRows.find((r) => r.platform === "douyin");
  assert.ok(orgDouyin);
  assert.equal(orgDouyin.total, 12); // 14 - 2 patrol
  assert.equal(orgDouyin.ok, 8); // 10 - 2 patrol
  assert.equal(orgDouyin.failed, 4);

  // Conservative organic attribution: when patrol & organic share RATE_LIMITED,
  // patrol's count is deducted from excluded admission_rate_limited first so real
  // organic upstream 429s are never optimistically excluded.
  const shared429Snap = {
    ...b1aSnap,
    daily: [
      {
        ...b1aSnap.daily[0],
        by_platform: {
          douyin: {
            total: 3,
            ok: 1,
            failed: 2,
            by_code: { OK: 1, RATE_LIMITED: 2 },
            admission_rate_limited: 1,
            upstream_rate_limited: 1,
            synthetic_total: 1,
            synthetic_ok: 0,
            synthetic_failed: 1,
            synthetic_by_code: { RATE_LIMITED: 1 },
            p50_ms: 40,
            p95_ms: 80,
            max_ms: 100,
          },
        },
      },
    ],
  };
  const shared429Org = statsTypes.aggregatePlatformHealth(shared429Snap, "today", "all", "organic");
  assert.equal(shared429Org.length, 1);
  assert.equal(shared429Org[0].excludedCount, 0);
  assert.equal(shared429Org[0].effectiveSuccessRate, 50);

  // Legacy incomplete synthetic snapshot in organic view must NOT fabricate rates
  const legacyIncompleteSnap = {
    ...b1aSnap,
    daily: [
      {
        ...b1aSnap.daily[0],
        by_platform: {
          douyin: {
            total: 10,
            ok: 8,
            failed: 2,
            by_code: { OK: 8, UPSTREAM_TIMEOUT: 2 },
            synthetic_total: 3, // missing synthetic_ok / synthetic_failed
            p50_ms: 80,
            p95_ms: 200,
            max_ms: 300,
          },
        },
      },
    ],
  };
  const legacyOrgRows = statsTypes.aggregatePlatformHealth(legacyIncompleteSnap, "today", "all", "organic");
  assert.equal(legacyOrgRows.length, 1);
  assert.equal(legacyOrgRows[0].organicIncomplete, true);
  assert.equal(legacyOrgRows[0].successRate, null);
  assert.equal(legacyOrgRows[0].effectiveSuccessRate, null);

  // 4. Layer 2 Soft Anti-Whitewash Alert: fires on core platform with total>=5, ok===0, contentBoundary>=80%
  //    and NEVER relies on unauthenticated UA synthetic_* counters.
  const whitewashSnap = {
    ...base,
    daily: [
      {
        ...base.daily[base.daily.length - 1],
        date: "2026-12-07",
        total: 15,
        ok: 0,
        failed: 15,
        synthetic_probe_total: 15, // even if an attacker spoofs Patrol UA on all requests, alert MUST still fire!
        synthetic_probe_ok: 0,
        synthetic_probe_failed: 15,
        by_platform: {
          douyin: {
            total: 6,
            ok: 0,
            failed: 6,
            by_code: { NO_MEDIA: 5, CONTENT_UNAVAILABLE: 1 },
            synthetic_total: 6,
            synthetic_ok: 0,
            synthetic_failed: 6,
            p50_ms: 40,
            p95_ms: 80,
            max_ms: 100,
          },
          unknown: {
            total: 9,
            ok: 0,
            failed: 9,
            by_code: { NO_MEDIA: 9 },
            p50_ms: 10,
            p95_ms: 20,
            max_ms: 30,
          },
        },
      },
    ],
  };
  const wwHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(whitewashSnap);
  const wwAlert = wwHealth.alerts.find((a) => a.code === "PLATFORM_CONTENT_BOUNDARY_SPIKE_DOUYIN");
  assert.ok(wwAlert, "anti-whitewash soft alert must trigger on core platform douyin");
  assert.equal(wwAlert.severity, "warn");
  assert.equal(
    wwHealth.alerts.some((a) => a.code === "PLATFORM_CONTENT_BOUNDARY_SPIKE_UNKNOWN"),
    false,
    "anti-whitewash alert must not fire on unknown bucket",
  );

  // Does NOT trigger once douyin has >= 1 successful parse today
  const healthyDouyinSnap = {
    ...whitewashSnap,
    daily: [
      {
        ...whitewashSnap.daily[0],
        ok: 1,
        failed: 5,
        total: 6,
        by_platform: {
          douyin: {
            total: 6,
            ok: 1,
            failed: 5,
            by_code: { OK: 1, NO_MEDIA: 5 },
            p50_ms: 40,
            p95_ms: 80,
            max_ms: 100,
          },
        },
      },
    ],
  };
  const healthyCheck = monitorViewModel.evaluateMonitorHealthAndAlerts(healthyDouyinSnap);
  assert.equal(
    healthyCheck.alerts.some((a) => a.code === "PLATFORM_CONTENT_BOUNDARY_SPIKE_DOUYIN"),
    false,
  );

  // Mid-day / partial parser regression guard: even after earlier parses or patrol
  // succeeded (pOk > 0), >= 20 real origin samples with >= 60% cold content-boundary
  // responses MUST still surface PLATFORM_CONTENT_BOUNDARY_SPIKE_DOUYIN!
  const midDayRegressionSnap = {
    ...whitewashSnap,
    daily: [
      {
        ...whitewashSnap.daily[0],
        ok: 5,
        failed: 20,
        total: 25,
        by_platform: {
          douyin: {
            total: 25,
            ok: 5,
            failed: 20,
            by_code: { OK: 5, NO_MEDIA: 12, CONTENT_UNAVAILABLE: 8 },
            p50_ms: 35,
            p95_ms: 85,
            max_ms: 110,
          },
        },
      },
    ],
  };
  const midDayHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(midDayRegressionSnap);
  const midDayAlert = midDayHealth.alerts.find(
    (a) => a.code === "PLATFORM_CONTENT_BOUNDARY_SPIKE_DOUYIN",
  );
  assert.ok(
    midDayAlert,
    "mid-day parser regression (pOk=5, 20 cold NO_MEDIA/CONTENT_UNAVAILABLE, ratio=80% >= 60%) must trigger anti-whitewash alert",
  );
  assert.match(midDayAlert.detail, /成功 5 次.*20\/25 \(80%\)/);

  // Moderate 50% boundary share (10 OK + 10 NO_MEDIA) stays below 60% threshold -> no false alert
  const moderateSnap = {
    ...whitewashSnap,
    daily: [
      {
        ...whitewashSnap.daily[0],
        ok: 10,
        failed: 10,
        total: 20,
        by_platform: {
          douyin: {
            total: 20,
            ok: 10,
            failed: 10,
            by_code: { OK: 10, NO_MEDIA: 10 },
            p50_ms: 35,
            p95_ms: 85,
            max_ms: 110,
          },
        },
      },
    ],
  };
  assert.equal(
    monitorViewModel.evaluateMonitorHealthAndAlerts(moderateSnap).alerts.some(
      (a) => a.code === "PLATFORM_CONTENT_BOUNDARY_SPIKE_DOUYIN",
    ),
    false,
    "50% boundary ratio with pOk=10 must stay below 60% alert threshold",
  );

  // 5. Round 2 (P1-3): Bidirectional Layer 2 anti-whitewash accuracy + 10s CONTENT_UNAVAILABLE negative cache isolation
  // 5a. False-positive prevention: 1 cold CONTENT_UNAVAILABLE + 4 rapid 10s negative-cache retries
  //     => originSampleTotal = 1 < 5 => MUST NOT trigger PLATFORM_CONTENT_BOUNDARY_SPIKE_DOUYIN,
  //     and SLA keeps excludedCount = 5 (zero double-subtraction) with contentUnavailable = 1, negativeCacheBlocked = 4.
  const rapidRetrySnap = {
    ...whitewashSnap,
    daily: [
      {
        ...whitewashSnap.daily[0],
        total: 5,
        ok: 0,
        failed: 5,
        by_platform: {
          douyin: {
            total: 5,
            ok: 0,
            failed: 5,
            by_code: { CONTENT_UNAVAILABLE: 5 },
            negative_cache_unavailable: 4,
            p50_ms: 8,
            p95_ms: 120,
            max_ms: 150,
          },
        },
      },
    ],
  };
  const rapidRetryHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(rapidRetrySnap);
  assert.equal(
    rapidRetryHealth.alerts.some((a) => a.code === "PLATFORM_CONTENT_BOUNDARY_SPIKE_DOUYIN"),
    false,
    "1 cold CONTENT_UNAVAILABLE + 4 negative-cache retries must NOT false-alert",
  );
  const rapidRetrySla = statsTypes.computeTodayVsYesterday(rapidRetrySnap);
  assert.equal(rapidRetrySla.excludedCount, 5);
  assert.equal(rapidRetrySla.effectiveTotal, 0);
  assert.equal(rapidRetrySla.exclusionBreakdown.contentUnavailable, 1);
  assert.equal(rapidRetrySla.exclusionBreakdown.negativeCacheBlocked, 4);

  // 5b. False-negative (dilution) prevention: 5 cold content_boundary_blocked + 3 5s negative-cache replays
  //     + 2 INVALID_INPUT + 1 admission_rate_limited (total=11, raw ratio 5/11 = 45%)
  //     => originSampleTotal = 5, coldBoundaryCount = 5 (100%) => MUST trigger soft alert!
  const dilutedBreakSnap = {
    ...whitewashSnap,
    daily: [
      {
        ...whitewashSnap.daily[0],
        total: 11,
        ok: 0,
        failed: 11,
        by_platform: {
          douyin: {
            total: 11,
            ok: 0,
            failed: 11,
            by_code: {
              UPSTREAM_BLOCKED: 8,
              INVALID_INPUT: 2,
              RATE_LIMITED: 1,
            },
            content_boundary_blocked: 5,
            negative_cache_blocked: 3,
            admission_rate_limited: 1,
            p50_ms: 35,
            p95_ms: 90,
            max_ms: 120,
          },
        },
      },
    ],
  };
  const dilutedBreakHealth = monitorViewModel.evaluateMonitorHealthAndAlerts(dilutedBreakSnap);
  const dilutedAlert = dilutedBreakHealth.alerts.find(
    (a) => a.code === "PLATFORM_CONTENT_BOUNDARY_SPIKE_DOUYIN",
  );
  assert.ok(
    dilutedAlert,
    "genuine content-boundary regression must not be diluted below 80% by negative-cache/4xx/admission-429 noise",
  );
  assert.match(dilutedAlert.detail, /5\/5 \(100%\)/);

  // 6. Round 2 (P2-2): Organic row hides mixed probe+organic cacheHits while keeping exact organic-only cacheHits
  assert.equal(
    orgDouyin.cacheHits,
    null,
    "mixed probe+organic platform must hide ambiguous cacheHits in organic view",
  );
  const orgWeibo = organicRows.find((r) => r.platform === "weibo");
  assert.ok(orgWeibo);
  assert.equal(
    orgWeibo.cacheHits,
    0,
    "organic-only platform (synthetic_total=0) must preserve exact cacheHits (not null)",
  );
});

test("MonitorApp.vue (Round 2 P1-1 & P2-2): mounted organic view keeps single notice inside Section 4, suppresses mixed cacheHits, and labels full-traffic latency headers", async () => {
  const base = createRichStatsSnapshot();
  const sampleStats = {
    ...base,
    daily: [
      {
        ...base.daily[base.daily.length - 1],
        date: "2026-12-07",
        total: 27,
        ok: 27,
        failed: 0,
        cache_hits: 20,
        synthetic_probe_total: 21,
        synthetic_probe_ok: 21,
        synthetic_probe_failed: 0,
        by_platform: {
          douyin: {
            total: 19,
            ok: 19,
            failed: 0,
            cache_hits: 18,
            by_code: { OK: 19 },
            synthetic_total: 18,
            synthetic_ok: 18,
            synthetic_failed: 0,
            synthetic_by_code: { OK: 18 },
            p50_ms: 25,
            p95_ms: 120,
            max_ms: 200,
            cold_ok: 1,
            cold_p50_ms: 180,
            cold_p95_ms: 180,
            cold_max_ms: 180,
          },
          weibo: {
            total: 5,
            ok: 5,
            failed: 0,
            cache_hits: 2,
            by_code: { OK: 5 },
            p50_ms: 40,
            p95_ms: 95,
            max_ms: 110,
            cold_ok: 3,
            cold_p50_ms: 70,
            cold_p95_ms: 95,
            cold_max_ms: 110,
          },
          vimeo: {
            total: 3,
            ok: 3,
            failed: 0,
            cache_hits: 0,
            by_code: { OK: 3 },
            synthetic_total: 3,
            synthetic_ok: 3,
            synthetic_failed: 0,
            synthetic_by_code: { OK: 3 },
            p50_ms: 60,
            p95_ms: 140,
            max_ms: 150,
            cold_ok: 3,
            cold_p50_ms: 60,
            cold_p95_ms: 140,
            cold_max_ms: 150,
          },
        },
      },
    ],
  };

  const prevFetch = globalThis.fetch;
  globalThis.sessionStorage.clear();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.setItem(monitorStorage.OWNER_TOKEN_SESSION_KEY, VALID_OWNER_TOKEN);
  globalThis.fetch = async (url, init) => {
    const auth = init?.headers?.Authorization || "";
    if (String(url).includes("/api/stats") && auth === `Bearer ${VALID_OWNER_TOKEN}`) {
      return new Response(
        JSON.stringify({ schema_version: "1.0", code: "OK", data: sampleStats }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ code: "NOT_FOUND" }), { status: 404 });
  };

  const countTestIdInSubtree = (rootNode, testId) => {
    let count = 0;
    const walk = (n) => {
      if (!n || typeof n !== "object") return;
      if (n.props && n.props["data-testid"] === testId) count += 1;
      if (Array.isArray(n.children)) {
        for (const child of n.children) walk(child);
      }
    };
    walk(rootNode);
    return count;
  };

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 20));
    await mounted.flush();

    // Default "all" traffic view: 0 organic notices, full-traffic rows include vimeo and douyin cache 18
    assert.equal(mounted.findByTestId("health-organic-notice").length, 0);
    const secHealthAll = mounted.findByTestId("section-platform-health")[0];
    assert.ok(secHealthAll);
    assert.match(mounted.textOf(secHealthAll), /缓存 18/);
    assert.equal(mounted.textOf(secHealthAll).includes("P95 延迟 (全量)"), false);

    // Switch to "today" range + "organic" traffic view
    const todayBtn = mounted.findByTestId("health-range-today")[0];
    assert.ok(todayBtn);
    await mounted.fire(todayBtn, "onClick");
    const organicBtn = mounted.findByTestId("health-traffic-organic")[0];
    assert.ok(organicBtn);
    await mounted.fire(organicBtn, "onClick");

    // P1-1 invariant: EXACTLY ONE health-organic-notice globally, strictly inside Section 4 and 0 inside Section 5
    const allNotices = mounted.findByTestId("health-organic-notice");
    assert.equal(allNotices.length, 1, "page must render exactly one health-organic-notice");
    const secHealth = mounted.findByTestId("section-platform-health")[0];
    const secApiKeys = mounted.findByTestId("section-api-keys")[0];
    assert.ok(secHealth && secApiKeys);
    assert.equal(
      countTestIdInSubtree(secHealth, "health-organic-notice"),
      1,
      "health-organic-notice must live inside section-platform-health",
    );
    assert.equal(
      countTestIdInSubtree(secApiKeys, "health-organic-notice"),
      0,
      "section-api-keys must NOT render health-organic-notice",
    );

    // P2-2 invariant: latency headers explicitly disclose (全量); douyin (mixed) suppresses "缓存 18";
    // weibo (organic-only) preserves "缓存 2"; probe-only vimeo row is hidden.
    const healthText = mounted.textOf(secHealth);
    assert.equal(healthText.includes("P95 延迟 (全量)"), true);
    assert.equal(healthText.includes("冷解析 P95 (全量)"), true);
    const rows = mounted.findByTestId("platform-health-row");
    const rowByPlat = new Map(rows.map((r) => [r.props["data-platform"], r]));
    assert.equal(rowByPlat.has("vimeo"), false, "probe-only vimeo must be hidden");
    assert.equal(rowByPlat.has("douyin"), true);
    assert.equal(rowByPlat.has("weibo"), true);
    assert.equal(
      mounted.textOf(rowByPlat.get("douyin")).includes("缓存 18"),
      false,
      "mixed-traffic douyin must not display contradictory '缓存 18' alongside organic total 1",
    );
    assert.equal(
      mounted.textOf(rowByPlat.get("weibo")).includes("缓存 2"),
      true,
      "organic-only weibo must retain exact '缓存 2'",
    );

    // Switch back to "all" traffic view -> notice disappears and headers revert
    const allBtn = mounted.findByTestId("health-traffic-all")[0];
    assert.ok(allBtn);
    await mounted.fire(allBtn, "onClick");
    assert.equal(mounted.findByTestId("health-organic-notice").length, 0);
    assert.equal(mounted.textOf(mounted.findByTestId("section-platform-health")[0]).includes("P95 延迟 (全量)"), false);
  } finally {
    mounted.unmount();
    globalThis.fetch = prevFetch;
    globalThis.sessionStorage.clear();
    globalThis.localStorage.clear();
  }
});

test("MonitorApp feedback screenshot loading survives concurrent inbox refresh without deadlock while blocking stale writebacks after lock or unmount", async () => {
  const sampleStats = createRichStatsSnapshot();
  const feedbackIdA = "fb_20261211120000_aabbccddeeff";
  const feedbackIdB = "fb_20261211120100_112233445566";
  const pngBytesA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
  const pngBytesB = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);

  const makeFeedbackInbox = (ids) => ({
    enabled: true,
    retention_days: 30,
    total: ids.length,
    with_screenshot: ids.length,
    used_bytes: ids.length * 1024,
    max_bytes: 256 * 1024 * 1024,
    max_items: 500,
    items: ids.map((id) => ({
      schema_version: 1,
      id,
      created_at: "2026-12-11T12:00:00Z",
      expires_at: "2027-01-10T12:00:00Z",
      description: `Feedback ${id}`,
      contact: "",
      locale: "zh-CN",
      page: "home",
      has_screenshot: true,
      screenshot: {
        ext: "png",
        mime_type: "image/png",
        width: 64,
        height: 48,
        size_bytes: 9,
        sha256: "a".repeat(64),
      },
    })),
  });

  let activeIds = [feedbackIdA, feedbackIdB];
  const pendingScreenshots = [];
  let screenshotRequestCount = 0;

  const prevFetch = globalThis.fetch;
  globalThis.sessionStorage.clear();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.setItem(monitorStorage.OWNER_TOKEN_SESSION_KEY, VALID_OWNER_TOKEN);
  globalThis.fetch = async (url, init) => {
    const urlStr = String(url);
    const auth = init?.headers?.Authorization || "";
    if (auth !== `Bearer ${VALID_OWNER_TOKEN}`) {
      return new Response(JSON.stringify({ schema_version: "1.0", code: "UNAUTHORIZED" }), { status: 401 });
    }
    if (urlStr.includes("/api/stats")) {
      return new Response(JSON.stringify({ schema_version: "1.0", code: "OK", data: sampleStats }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (urlStr.includes("/api/monitor/feedback/screenshot")) {
      screenshotRequestCount += 1;
      return await new Promise((resolvePromise) => {
        pendingScreenshots.push({ url: urlStr, resolve: resolvePromise });
      });
    }
    if (urlStr.includes("/api/monitor/feedback")) {
      return new Response(JSON.stringify({ schema_version: "1.0", code: "OK", data: makeFeedbackInbox(activeIds) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ code: "NOT_FOUND" }), { status: 404 });
  };

  const findItemToggleBtn = (mounted, id) => {
    const items = mounted.findByTestId("feedback-item");
    const target = items.find((el) => el.props["data-feedback-id"] === id);
    assert.ok(target, `feedback-item ${id} must exist`);
    const stack = [target];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node?.props?.["data-testid"] === "feedback-screenshot-toggle-btn") return node;
      if (Array.isArray(node?.children)) stack.push(...node.children);
    }
    return null;
  };

  const mounted = mountSfcTree(MonitorApp);
  try {
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    // 1. Start loading screenshot for feedbackIdA, then trigger concurrent refreshFeedback()
    const toggleA1 = findItemToggleBtn(mounted, feedbackIdA);
    assert.ok(toggleA1);
    await mounted.fire(toggleA1, "onClick");
    assert.equal(pendingScreenshots.length, 1);
    assert.equal(Boolean(findItemToggleBtn(mounted, feedbackIdA).props.disabled), true);

    const refreshBtn = mounted.findByTestId("feedback-refresh-btn")[0];
    assert.ok(refreshBtn);
    await mounted.fire(refreshBtn, "onClick");
    await new Promise((r) => setTimeout(r, 15));
    await mounted.flush();

    // Resolve the in-flight screenshot AFTER concurrent refreshFeedback() completed
    pendingScreenshots.shift().resolve(
      new Response(pngBytesA, { status: 200, headers: { "Content-Type": "image/png" } }),
    );
    await new Promise((r) => setTimeout(r, 15));
    await mounted.flush();

    const toggleA2 = findItemToggleBtn(mounted, feedbackIdA);
    assert.equal(Boolean(toggleA2.props.disabled), false, "screenshot button must not deadlock disabled after concurrent refresh");
    assert.match(mounted.textOf(toggleA2), /收起截图/);
    const imgA = mounted.findByTestId("feedback-screenshot-img")[0];
    assert.ok(imgA, "screenshot must still render after concurrent inbox refresh");
    assert.match(imgA.props.src, /^data:image\/png;base64,/);

    // 2. Failed screenshot during concurrent refreshFeedback() must also release loading and allow retry
    const toggleB1 = findItemToggleBtn(mounted, feedbackIdB);
    await mounted.fire(toggleB1, "onClick");
    assert.equal(pendingScreenshots.length, 1);
    await mounted.fire(mounted.findByTestId("feedback-refresh-btn")[0], "onClick");
    await new Promise((r) => setTimeout(r, 15));
    await mounted.flush();

    pendingScreenshots.shift().resolve(
      new Response(JSON.stringify({ schema_version: "1.0", code: "INTERNAL_ERROR", error: { code: "INTERNAL_ERROR", message: "读取失败" } }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    await mounted.flush();

    const toggleB2 = findItemToggleBtn(mounted, feedbackIdB);
    assert.equal(Boolean(toggleB2.props.disabled), false, "failed screenshot must not stay disabled after concurrent refresh");
    assert.equal(mounted.findByTestId("feedback-screenshot-error").length, 1);

    // Collapse then re-expand feedbackIdB -> retries cleanly and succeeds
    await mounted.fire(toggleB2, "onClick");
    await mounted.fire(findItemToggleBtn(mounted, feedbackIdB), "onClick");
    assert.equal(pendingScreenshots.length, 1);
    pendingScreenshots.shift().resolve(
      new Response(pngBytesB, { status: 200, headers: { "Content-Type": "image/png" } }),
    );
    await new Promise((r) => setTimeout(r, 15));
    await mounted.flush();
    assert.equal(mounted.findByTestId("feedback-screenshot-img").length, 2);

    // 3. Locking dashboard mid-flight must block stale screenshot writeback even after immediate re-unlock
    // Refresh inbox to drop feedbackIdA so re-expanding a fresh item triggers a new fetch
    const feedbackIdC = "fb_20261211120200_fedcba987654";
    activeIds = [feedbackIdC];
    await mounted.fire(mounted.findByTestId("feedback-refresh-btn")[0], "onClick");
    await new Promise((r) => setTimeout(r, 15));
    await mounted.flush();

    const toggleC = findItemToggleBtn(mounted, feedbackIdC);
    await mounted.fire(toggleC, "onClick");
    assert.equal(pendingScreenshots.length, 1);
    const stalePreLockShot = pendingScreenshots.shift();

    const lockBtn = mounted.findByTestId("monitor-lock-btn")[0];
    assert.ok(lockBtn);
    await mounted.fire(lockBtn, "onClick");
    await mounted.flush();
    assert.equal(mounted.findByTestId("monitor-unlock-card").length, 1);

    // Re-unlock before the stale pre-lock screenshot resolves
    const tokenInput = mounted.findByTestId("monitor-token-input")[0];
    await mounted.setInputValue(tokenInput, VALID_OWNER_TOKEN);
    const unlockForm = mounted.findByTestId("monitor-unlock-form")[0];
    await mounted.fire(unlockForm, "onSubmit", { preventDefault() {} });
    await new Promise((r) => setTimeout(r, 25));
    await mounted.flush();

    // Now settle the stale pre-lock response: must NOT populate screenshot URL or hang loading
    stalePreLockShot.resolve(
      new Response(pngBytesA, { status: 200, headers: { "Content-Type": "image/png" } }),
    );
    await new Promise((r) => setTimeout(r, 15));
    await mounted.flush();
    assert.equal(mounted.findByTestId("feedback-screenshot-img").length, 0, "stale pre-lock screenshot must not write back after re-unlock");
    const toggleCAfterUnlock = findItemToggleBtn(mounted, feedbackIdC);
    assert.equal(Boolean(toggleCAfterUnlock.props.disabled), false);

    // 4. Unmounting mid-flight must safely ignore late screenshot response
    await mounted.fire(toggleCAfterUnlock, "onClick");
    assert.equal(pendingScreenshots.length, 1);
    const preUnmountShot = pendingScreenshots.shift();
    mounted.unmount();
    preUnmountShot.resolve(
      new Response(pngBytesB, { status: 200, headers: { "Content-Type": "image/png" } }),
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(screenshotRequestCount >= 5);
  } finally {
    try {
      mounted.unmount();
    } catch {
      // Already unmounted in assertion #4
    }
    globalThis.fetch = prevFetch;
    globalThis.sessionStorage.clear();
    globalThis.localStorage.clear();
  }
});

test("Wave 3: /monitor exposes coldP50Ms alongside coldP95Ms, evaluates 3-tier cold latency SLO badges, and raises soft alert on systemic P50 regressions", () => {
  // 1. Pure 3-tier SLO evaluation
  const fastNative = monitorViewModel.evaluatePlatformColdLatencySlo({
    platform: "kuaishou",
    coldP50Ms: 880,
    coldP95Ms: 1450,
  });
  assert.equal(fastNative.tier, "native_go");
  assert.equal(fastNative.status, "ok");

  const slowNative = monitorViewModel.evaluatePlatformColdLatencySlo({
    platform: "kuaishou",
    coldP50Ms: 1650,
    coldP95Ms: 2800,
  });
  assert.equal(slowNative.status, "warn");
  assert.equal(slowNative.badgeText, "超基线");

  const healthyDual = monitorViewModel.evaluatePlatformColdLatencySlo({
    platform: "douyin",
    coldP50Ms: 1950,
    coldP95Ms: 3200,
  });
  assert.equal(healthyDual.tier, "dual_node_original");
  assert.equal(healthyDual.status, "ok");

  const healthyYtdlp = monitorViewModel.evaluatePlatformColdLatencySlo({
    platform: "facebook",
    coldP50Ms: 2600,
    coldP95Ms: 4100,
  });
  assert.equal(healthyYtdlp.tier, "ytdlp");
  assert.equal(healthyYtdlp.status, "ok");

  // 2. aggregatePlatformHealth preserves coldP50Ms & coldOk, and evaluateMonitorHealthAndAlerts
  //    emits PLATFORM_COLD_LATENCY_SLO_WARN_KUAISHOU only when cold_ok >= 5 and cold_p50_ms > budget.
  const stats = createRichStatsSnapshot({
    daily: [
      {
        date: "2026-12-11",
        total: 30,
        ok: 30,
        failed: 0,
        cache_hits: 5,
        shanghai_hits: 5,
        latency_ms: { p50_ms: 950, p95_ms: 2900, max_ms: 3200 },
        by_platform: {
          kuaishou: {
            total: 10,
            ok: 10,
            failed: 0,
            p95_ms: 2850,
            cold_ok: 8,
            cold_p50_ms: 1750,
            cold_p95_ms: 2900,
            by_code: { OK: 10 },
          },
          toutiao: {
            total: 3,
            ok: 3,
            failed: 0,
            p95_ms: 2900,
            cold_ok: 3, // < 5 samples -> must NOT fire noisy soft alert
            cold_p50_ms: 1900,
            cold_p95_ms: 2900,
            by_code: { OK: 3 },
          },
          douyin: {
            total: 10,
            ok: 10,
            failed: 0,
            p95_ms: 3100,
            cold_ok: 8,
            cold_p50_ms: 1900,
            cold_p95_ms: 3200,
            by_code: { OK: 10 },
          },
        },
      },
    ],
  });

  const rows = statsTypes.aggregatePlatformHealth(stats, "today");
  const ksRow = rows.find((r) => r.platform === "kuaishou");
  assert.ok(ksRow);
  assert.equal(ksRow.coldP50Ms, 1750);
  assert.equal(ksRow.coldP95Ms, 2900);
  assert.equal(ksRow.coldOk, 8);

  const health = monitorViewModel.evaluateMonitorHealthAndAlerts(stats, null, null);
  const sloAlerts = health.alerts.filter((a) => a.code.startsWith("PLATFORM_COLD_LATENCY_SLO_WARN_"));
  assert.deepEqual(
    sloAlerts.map((a) => a.code),
    ["PLATFORM_COLD_LATENCY_SLO_WARN_KUAISHOU"],
    "only kuaishou (>= 5 cold samples & P50 > 1200ms) should trigger cold latency SLO soft alert",
  );
  assert.equal(sloAlerts[0].severity, "warn");
});
