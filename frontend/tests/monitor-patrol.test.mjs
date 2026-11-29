import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as vue from "vue";
import * as patrolTypes from "../src/monitor/patrolTypes.ts";
import * as monitorStorage from "../src/monitor/monitorStorage.ts";
import { loadSfc } from "./helpers/loadSfc.mjs";

const { createRenderer, h, markRaw, nextTick, ref } = vue;

const VALID_OWNER_TOKEN = "owner_token_1234567890_abcdefghijklmnopqrstuvwxyz";

let PlatformPatrolCard;

function createSamplePatrolSnapshot(overrides = {}) {
  return {
    enabled: true,
    available: true,
    stale: false,
    generated_at_utc: "2026-11-29T10:00:00Z",
    target_host: "snap.dokitool.com",
    source: "patrol",
    summary: {
      total: 3,
      pass: 2,
      warn: 1,
      sample_stale: 0,
      fail: 0,
      skip: 0,
    },
    platforms: [
      {
        id: "douyin",
        tier: "tier_a",
        status: "PASS",
        http_status: 200,
        code: "OK",
        latency_ms: 820,
        last_verified_at: "2026-11-29T10:00:00Z",
        last_ok_at: "2026-11-29T10:00:00Z",
        consecutive_failures: 0,
        source: "patrol",
        note: "items=1",
      },
      {
        id: "tiktok",
        tier: "tier_a",
        status: "WARN",
        http_status: 403,
        code: "UPSTREAM_BLOCKED",
        latency_ms: 1320,
        last_verified_at: "2026-11-29T10:00:00Z",
        last_ok_at: "2026-11-28T03:00:00Z",
        consecutive_failures: 0,
        source: "patrol",
        note: "known egress restriction",
      },
      {
        id: "dailymotion",
        tier: "tier_b",
        status: "PASS",
        http_status: 200,
        code: "OK",
        latency_ms: 2150,
        last_verified_at: "2026-11-29T10:00:00Z",
        last_ok_at: "2026-11-29T10:00:00Z",
        consecutive_failures: 0,
        source: "patrol",
        note: "items=1",
      },
    ],
    ...overrides,
  };
}

function mountCard(initialProps = {}, listeners = {}) {
  const element = (type, text = "") =>
    markRaw({
      type,
      text,
      props: {},
      children: [],
      parent: null,
      style: {},
    });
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
    render: () => h(PlatformPatrolCard, { ...propsRef.value, ...listeners }),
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
  return {
    root,
    propsRef,
    textOf,
    findAll,
    findByTestId,
    flush,
    unmount: () => app.unmount(),
  };
}

let origFetch;

before(async () => {
  origFetch = globalThis.fetch;
  PlatformPatrolCard = await loadSfc(
    new URL("../src/monitor/components/PlatformPatrolCard.vue", import.meta.url),
    {
      resolve(spec) {
        if (spec === "vue") return vue;
        return undefined;
      },
    },
  );
});

beforeEach(() => {
  globalThis.fetch = origFetch;
});

after(() => {
  globalThis.fetch = origFetch;
});

test("patrolTypes: isValidPatrolSnapshot accepts valid snapshots and rejects malformed shapes", () => {
  assert.equal(patrolTypes.isValidPatrolSnapshot(createSamplePatrolSnapshot()), true);
  assert.equal(
    patrolTypes.isValidPatrolSnapshot({
      enabled: false,
      available: false,
      stale: false,
      generated_at_utc: "",
      target_host: "",
      source: "",
      summary: { total: 0, pass: 0, warn: 0, sample_stale: 0, fail: 0, skip: 0 },
      platforms: [],
    }),
    true,
  );
  assert.equal(patrolTypes.isValidPatrolSnapshot(null), false);
  assert.equal(
    patrolTypes.isValidPatrolSnapshot(createSamplePatrolSnapshot({ source: "bogus" })),
    false,
  );
  assert.equal(
    patrolTypes.isValidPatrolSnapshot(createSamplePatrolSnapshot({ load_error: "INTERNAL" })),
    false,
  );
  assert.equal(
    patrolTypes.isValidPatrolSnapshot(
      createSamplePatrolSnapshot({
        platforms: [{ ...createSamplePatrolSnapshot().platforms[0], status: "UNKNOWN" }],
      }),
    ),
    false,
  );
});

test("fetchSameOriginOwnerPatrol: enforces Cookie-free GET and gracefully handles 200, 404, 401, and invalid JSON", async () => {
  const calls = [];
  const snap = createSamplePatrolSnapshot();
  const okRes = await monitorStorage.fetchSameOriginOwnerPatrol(
    VALID_OWNER_TOKEN,
    async (url, init) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify({ schema_version: "1.0", code: "OK", data: snap }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  );
  assert.equal(okRes.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/monitor/patrol?schema_version=1.0");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.referrerPolicy, "no-referrer");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${VALID_OWNER_TOKEN}`);

  const notFoundRes = await monitorStorage.fetchSameOriginOwnerPatrol(
    VALID_OWNER_TOKEN,
    async () => new Response("{}", { status: 404 }),
  );
  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.kind, "not_found");

  const unauthRes = await monitorStorage.fetchSameOriginOwnerPatrol(
    VALID_OWNER_TOKEN,
    async () => new Response("{}", { status: 401 }),
  );
  assert.equal(unauthRes.ok, false);
  assert.equal(unauthRes.kind, "unauthorized");
  assert.match(unauthRes.message, /\/api\/monitor\/patrol/);

  const malformedRes = await monitorStorage.fetchSameOriginOwnerPatrol(
    VALID_OWNER_TOKEN,
    async () =>
      new Response(
        JSON.stringify({ schema_version: "1.0", code: "OK", data: { bogus: true } }),
        { status: 200 },
      ),
  );
  assert.equal(malformedRes.ok, false);
  assert.equal(malformedRes.kind, "error");
});

test("PlatformPatrolCard.vue: renders matrix, supports client-side tier filter, stale banner, fallback states, and strict CSP", async () => {
  let refreshClicks = 0;
  const mounted = mountCard(
    {
      patrol: createSamplePatrolSnapshot({ stale: true }),
      loading: false,
      unsupported: false,
      errorMessage: "",
    },
    {
      onRefresh: () => {
        refreshClicks += 1;
      },
    },
  );

  try {
    await mounted.flush();
    assert.equal(mounted.findByTestId("patrol-stale-banner").length, 1);
    assert.equal(mounted.findByTestId("patrol-platform-row").length, 3);

    // Zero form/input/select/inline styles (strict CSP & read-only)
    assert.equal(
      mounted.findAll((n) => ["form", "input", "select", "textarea", "script"].includes(n.type)).length,
      0,
    );
    assert.equal(
      mounted.findAll((n) => n.props && ("style" in n.props || Object.keys(n.style || {}).length > 0)).length,
      0,
    );

    // Filter Tier-B
    mounted.findByTestId("patrol-filter-tier-b")[0].props.onClick();
    await mounted.flush();
    const tierBRows = mounted.findByTestId("patrol-platform-row");
    assert.equal(tierBRows.length, 1);
    assert.equal(tierBRows[0].props["data-patrol-platform"], "dailymotion");

    // Filter Tier-A
    mounted.findByTestId("patrol-filter-tier-a")[0].props.onClick();
    await mounted.flush();
    assert.equal(mounted.findByTestId("patrol-platform-row").length, 2);

    // Refresh button emits read-only refresh
    mounted.findByTestId("patrol-refresh-btn")[0].props.onClick();
    assert.equal(refreshClicks, 1);

    // Transient error preserves previously loaded matrix & shows non-blocking banner
    mounted.propsRef.value = {
      patrol: createSamplePatrolSnapshot({
        summary: { total: 3, pass: 2, warn: 0, sample_stale: 0, fail: 0, skip: 1 },
      }),
      loading: false,
      unsupported: false,
      errorMessage: "HTTP 401：巡检接口鉴权失败（/api/monitor/patrol 仅对 owner 开放）",
    };
    await mounted.flush();
    assert.equal(mounted.findByTestId("patrol-error-banner").length, 1);
    assert.equal(mounted.findByTestId("patrol-platform-row").length, 2); // still filtered to Tier-A from previous click

    // Skip-aware badge copy (never claims "全部通过" when skip > 0)
    mounted.propsRef.value = {
      patrol: createSamplePatrolSnapshot({
        summary: { total: 3, pass: 2, warn: 0, sample_stale: 0, fail: 0, skip: 1 },
      }),
      loading: false,
      unsupported: false,
      errorMessage: "",
    };
    await mounted.flush();
    assert.match(mounted.textOf(mounted.findByTestId("patrol-header-badge")[0]), /2\/3 通过（1 跳过）/);

    // Disabled state
    mounted.propsRef.value = {
      patrol: createSamplePatrolSnapshot({ enabled: false, available: false, platforms: [] }),
      loading: false,
      unsupported: false,
      errorMessage: "",
    };
    await mounted.flush();
    assert.equal(mounted.findByTestId("patrol-disabled-state").length, 1);

    // Unsupported 404 state
    mounted.propsRef.value = {
      patrol: null,
      loading: false,
      unsupported: true,
      errorMessage: "",
    };
    await mounted.flush();
    assert.equal(mounted.findByTestId("patrol-unsupported-state").length, 1);
  } finally {
    mounted.unmount();
  }
});
