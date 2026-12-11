#!/usr/bin/env node
/**
 * Offline unit & loopback mock headless Chrome tests for scripts/prod-smoke/stage2_browser.mjs.
 *
 * Zero external network requests and zero third-party dependencies.
 * - Pure unit tests always execute (suitable for CI `repo-contracts` via DOKITOOL_STAGE2_SKIP_BROWSER=1).
 * - Loopback mock headless Chrome E2E tests execute whenever Chrome is available
 *   (and are enforced via DOKITOOL_STAGE2_REQUIRE_BROWSER=1 in CI `frontend-and-browser`).
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import {
  ChromeProcessPool,
  DOKITOOL_EXTENSION_ID,
  EXPECTED_BRIDGE_CAPABILITIES,
  MANDATORY_HEADLESS_FLAGS,
  REQUIRED_STATIC_ENTRY_ROUTES,
  RedactionViolationError,
  Stage2Error,
  assertPathNotGitTracked,
  buildCapabilityCoverage,
  discoverChromeBinary,
  isYoutubeLocalEgressVerificationAlert,
  parseCliArgs,
  parseZipBuffer,
  renderJsonReport,
  renderMarkdownReport,
  resolveProxyConfig,
  runStage2,
  sanitizeHostname,
  sanitizeText,
  scanSensitiveOutput,
  syncExtensionAtomic,
  validateBaseUrl,
  validateExtensionArchive,
  validateProxyUrl,
  verifyRedactedOutput,
  verifyYoutubeServerContext,
} from "./stage2_browser.mjs";

const TEST_MANIFEST_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA1H7x6y1gizzFTJNvaVoImjO/bVzcAK2Yf2yVsV/8Cci1ODkiJbJkEm0B5BdLh8TCfvaIh2KvO170x8/xCkI1vGQwVqYTRfFUffTXAfPRPt0ih4IPmkfR4Onof0b1avZ8zD76WxRb0fv094afOItMzygdpHeCL50v1gCvIazVo6b+B5ZgX+WTtp2u/ULNvjiE9Cz0cPUepsgoNov0kRG3sK2e58YO0pRBxrd4dwZFxTNzWekYEmmxMDeZGqUaSRClSXeQVw+lSM3NsvXzxK2tlPbbt0DH2MXiR0SQcmvbvP40H0AamKLWYcJTEYCsMbVBRWuXMagJr9/kEtXA6sNYrQIDAQAB";

const MINI_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082",
  "hex",
);

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..");
const EXTENSION_RELEASE_META = JSON.parse(
  fs.readFileSync(
    path.join(REPO_ROOT, "frontend", "src", "core", "extensionReleaseMeta.json"),
    "utf8",
  ),
);
const REPO_EXT_VERSION = String(EXTENSION_RELEASE_META.version);
const REPO_WORKER_BUILD = (() => {
  const src = fs.readFileSync(
    path.join(REPO_ROOT, "frontend", "public", "downloads", "worker.js"),
    "utf8",
  );
  const m = /const\s+BUILD\s*=\s*"([^"]+)"/.exec(src);
  return m ? m[1] : "downloads-20261124.2";
})();

function buildTestZip(entries, { useDeflate = true } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data, methodOverride, crcOverride } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
    const crc = crcOverride !== undefined ? crcOverride >>> 0 : zlib.crc32(dataBuf) >>> 0;
    const method = methodOverride !== undefined ? methodOverride : useDeflate ? 8 : 0;
    const payload = method === 8 ? zlib.deflateRawSync(dataBuf) : dataBuf;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildValidExtensionManifest(overrides = {}) {
  return {
    manifest_version: 3,
    key: TEST_MANIFEST_PUBLIC_KEY,
    name: "DokiTool Test Extension",
    version: REPO_EXT_VERSION,
    permissions: [
      "sidePanel",
      "offscreen",
      "downloads",
      "storage",
      "contextMenus",
      "tabs",
      "declarativeNetRequestWithHostAccess",
    ],
    icons: {
      16: "icons/icon-16.png",
      32: "icons/icon-32.png",
      48: "icons/icon-48.png",
      128: "icons/icon-128.png",
    },
    side_panel: { default_path: "sidepanel.html" },
    background: { service_worker: "background.js", type: "module" },
    host_permissions: ["https://snap.dokitool.com/*"],
    optional_host_permissions: ["http://127.0.0.1/*", "http://localhost/*"],
    externally_connectable: {
      matches: ["https://snap.dokitool.com/*"],
    },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self';",
    },
    ...overrides,
  };
}

function buildValidExtensionZip(manifestOverrides = {}, extraEntries = []) {
  const manifest = buildValidExtensionManifest(manifestOverrides);
  const backgroundJs = `
chrome.runtime.onMessageExternal.addListener((req, _sender, sendResponse) => {
  if (req && req.type === "WEB_EXT_PING") {
    const m = chrome.runtime.getManifest();
    sendResponse({
      ok: true,
      data: {
        version: m.version,
        extensionId: chrome.runtime.id,
        capabilities: ${JSON.stringify([...EXPECTED_BRIDGE_CAPABILITIES])},
      },
    });
    return true;
  }
  sendResponse({ ok: false, error: "unsupported" });
  return true;
});
`;
  const entries = [
    { name: "manifest.json", data: JSON.stringify(manifest, null, 2) },
    { name: "background.js", data: backgroundJs },
    { name: "sidepanel.html", data: "<!doctype html><title>Sidepanel</title>" },
    { name: "offscreen.html", data: "<!doctype html><title>Offscreen</title>" },
    { name: "icons/icon-16.png", data: MINI_PNG },
    { name: "icons/icon-32.png", data: MINI_PNG },
    { name: "icons/icon-48.png", data: MINI_PNG },
    { name: "icons/icon-128.png", data: MINI_PNG },
    ...extraEntries,
  ];
  return buildTestZip(entries);
}

// ============================================================================
// 1. Pure Offline Unit Tests
// ============================================================================

describe("CLI parsing and URL/proxy security boundaries", () => {
  test("parses valid defaults and rejects unsafe flag combinations", () => {
    const def = parseCliArgs([]);
    assert.equal(def.baseUrl, "https://snap.dokitool.com");
    assert.equal(def.profile, "lite");
    assert.equal(def.skipHttpChecks, false);
    assert.equal(def.withMuxSave, false);
    assert.equal(def.strictYoutubeEgress, false);
    assert.equal(def.format, "both");

    const full = parseCliArgs([
      "--profile=full",
      "--with-mux-save",
      "--strict-youtube-egress",
      "--skip-http-checks",
      "--timeout",
      "45",
      "--expected-ext-files=13",
      "--format=md",
    ]);
    assert.equal(full.profile, "full");
    assert.equal(full.withMuxSave, true);
    assert.equal(full.strictYoutubeEgress, true);
    assert.equal(full.skipHttpChecks, true);
    assert.equal(full.timeoutSeconds, 45);
    assert.equal(full.expectedExtFiles, 13);
    assert.equal(full.format, "md");

    assert.throws(() => parseCliArgs(["--profile", "turbo"]), Stage2Error);
    assert.throws(() => parseCliArgs(["--with-mux-save"]), /requires --profile full/);
    assert.throws(() => parseCliArgs(["--strict-youtube-egress"]), /requires --profile full/);
    assert.throws(() => parseCliArgs(["--unknown-flag"]), Stage2Error);
    assert.throws(() => parseCliArgs(["--timeout", "0"]), Stage2Error);
    assert.throws(() => parseCliArgs(["--expected-ext-files", "0"]), Stage2Error);
    assert.throws(() => parseCliArgs(["--base-url"]), Stage2Error);
    assert.throws(() => parseCliArgs(["--format", "xml"]), Stage2Error);
  });

  test("validateBaseUrl accepts safe origins and rejects credentials, paths, or remote HTTP", () => {
    const prod = validateBaseUrl("https://snap.dokitool.com/");
    assert.equal(prod.origin, "https://snap.dokitool.com");
    assert.equal(prod.isLoopback, false);
    assert.equal(prod.targetHost, "snap.dokitool.com");

    const localIp = validateBaseUrl("http://127.0.0.1:8080");
    assert.equal(localIp.isLoopback, true);
    assert.equal(localIp.targetHost, "<ip-redacted>");

    const localName = validateBaseUrl("http://localhost:3000");
    assert.equal(localName.isLoopback, true);
    assert.equal(localName.targetHost, "localhost");

    for (const bad of [
      "http://snap.dokitool.com",
      "https://user:pass@snap.dokitool.com",
      "https://user@snap.dokitool.com",
      "https://@snap.dokitool.com",
      "https://snap.dokitool.com/monitor",
      "https://snap.dokitool.com/?debug=1",
      "https://snap.dokitool.com/#hash",
      "ftp://snap.dokitool.com",
      "not-a-url",
    ]) {
      assert.throws(() => validateBaseUrl(bad), Stage2Error, `must reject ${bad}`);
    }
  });

  test("proxy validation rejects credentials and honors loopback & NO_PROXY bypass", () => {
    for (const bad of [
      "http://alice:secret@127.0.0.1:8080",
      "http://alice@proxy.internal:3128",
      "http://@proxy.internal:3128",
      "socks5://127.0.0.1:1080",
      "http://proxy.internal:8080/path",
    ]) {
      assert.throws(() => validateProxyUrl(bad), Stage2Error, `must reject ${bad}`);
    }

    const remoteTarget = validateBaseUrl("https://snap.dokitool.com");
    const loopTarget = validateBaseUrl("http://127.0.0.1:9999");

    // Credentials in --proxy are rejected even when targeting loopback.
    assert.throws(
      () =>
        resolveProxyConfig({
          cliProxy: "http://u:p@127.0.0.1:8888",
          env: {},
          target: loopTarget,
        }),
      /credentials are forbidden/,
    );

    // Credentials in env HTTPS_PROXY are rejected for remote targets.
    assert.throws(
      () =>
        resolveProxyConfig({
          cliProxy: "",
          env: { HTTPS_PROXY: "http://u:p@127.0.0.1:8888" },
          target: remoteTarget,
        }),
      /credentials are forbidden/,
    );

    // Loopback target always bypasses env proxy.
    const loopRes = resolveProxyConfig({
      cliProxy: "",
      env: { HTTP_PROXY: "http://127.0.0.1:8888", HTTPS_PROXY: "http://127.0.0.1:8888" },
      target: loopTarget,
    });
    assert.equal(loopRes.proxy, null);
    assert.equal(loopRes.mode, "direct");
    assert.equal(loopRes.forceNoProxy, true);

    // NO_PROXY bypasses env proxy on suffix match.
    const bypassRes = resolveProxyConfig({
      cliProxy: "",
      env: {
        HTTPS_PROXY: "http://127.0.0.1:8888",
        NO_PROXY: "localhost,.dokitool.com",
      },
      target: remoteTarget,
    });
    assert.equal(bypassRes.proxy, null);
    assert.equal(bypassRes.mode, "direct");

    // Valid env proxy without NO_PROXY match is selected cleanly.
    const activeEnvRes = resolveProxyConfig({
      cliProxy: "",
      env: { HTTPS_PROXY: "http://127.0.0.1:8888" },
      target: remoteTarget,
    });
    assert.equal(activeEnvRes.mode, "env-proxy");
    assert.equal(activeEnvRes.proxy.port, 8888);
  });
});

describe("Fail-closed redaction scanner & receipt rendering", () => {
  test("intercepts URLs, IPv4/IPv6, tokens, Bearer, ticket, sig, query strings, and local paths", () => {
    const leaks = [
      ["URL", "checked https://snap.dokitool.com/index.html ok"],
      ["WS URL", "connected ws://127.0.0.1:9222/devtools"],
      ["IPv4", "resolved 203.0.113.42 in 10ms"],
      ["IPv4 loopback", "server on 127.0.0.1 ok"],
      ["IPv6", "peer [2001:db8::1] connected"],
      ["xsec_token", "param xsec_token=AB123456"],
      ["owner_token", "field owner_token: secret"],
      ["Bearer", "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9"],
      ["ticket", "weibo ticket=abc123456"],
      ["sign", "cdn sign=deadbeef01"],
      ["sig", "param sig=xyz987"],
      ["query string", "/api/parse?url=abc"],
      ["macOS path", "binary at /Users/alice/work/chrome"],
      ["Linux home path", "cached under /home/runner/.cache/ms-playwright"],
      ["Windows path", "saved in C:\\Users\\bob\\Downloads\\file.mp4"],
      ["Windows JSON escaped path", '"note": "C:\\\\Users\\\\bob\\\\Downloads"'],
      ["relay path", "hit /api/media/weibo directly"],
    ];

    for (const [label, sample] of leaks) {
      assert.throws(
        () => verifyRedactedOutput(sample, { homeDir: "/custom/home/dir" }),
        RedactionViolationError,
        `expected scanner to reject ${label}: ${sample}`,
      );
      const scrubbed = sanitizeText(sample);
      const remaining = scanSensitiveOutput(scrubbed, { homeDir: "/custom/home/dir" });
      assert.deepEqual(
        remaining,
        [],
        `sanitizeText should scrub ${label} completely (got: ${scrubbed}, violations: ${remaining})`,
      );
    }
  });

  test("allows clean Chrome versions, semver, UTC timestamps, and sanitized hostnames", () => {
    const clean = [
      "target_host: snap.dokitool.com",
      "generated_at_utc: 2026-11-24T08:09:48Z",
      "browser_version: HeadlessChrome/149.0.7827.55",
      `extension_version: ${REPO_EXT_VERSION}`,
      `workerBuild=${REPO_WORKER_BUILD}`,
      "media_hostnames: upos-sz-mirrorcosov.bilivideo.com, rr4---sn-ajoguc-5t.googlevideo.com",
    ].join("\n");
    assert.deepEqual(scanSensitiveOutput(clean, { homeDir: "/Users/fakeuser" }), []);
    assert.equal(sanitizeHostname("127.0.0.1"), "<ip-redacted>");
    assert.equal(sanitizeHostname("https://SNAP.DokiTool.com:443/path"), "https");
    assert.equal(sanitizeHostname("SNAP.DOKITOOL.COM."), "snap.dokitool.com");
  });

  test("renders compliant Markdown & JSON receipts and fails closed if tainted", () => {
    const baseReport = {
      schema_version: "1.0",
      tool: "stage2_browser",
      profile: "lite",
      skip_http_checks: false,
      release_tag: "build-c41fffd",
      source_sha: "c41fffde9b006020e4e985e8b1b06c2524561bc6",
      generated_at_utc: "2026-11-24T06:00:00Z",
      target_host: "snap.dokitool.com",
      elapsed_ms: 8250,
      passed: true,
      environment: {
        platform: "darwin",
        arch: "arm64",
        browser_version: "HeadlessChrome/149.0.7827.55",
        headless_flags: [...MANDATORY_HEADLESS_FLAGS],
        proxy_mode: "direct",
        extension_version: REPO_EXT_VERSION,
        extension_id: DOKITOOL_EXTENSION_ID,
        residual_chrome: 0,
      },
      redaction_scan: { passed: true, sensitive_items: 0 },
      summary: { total: 2, pass: 2, fail: 0, skip: 0 },
      checks: [
        {
          id: "artifact_extension_zip",
          group: "artifact_verify",
          status: "PASS",
          elapsed_ms: 320,
          media_hostnames: [],
          note: `size=471581B, files=13, v${REPO_EXT_VERSION}`,
        },
        {
          id: "ext_bridge_handshake",
          group: "official_extension_chrome",
          status: "PASS",
          elapsed_ms: 1900,
          media_hostnames: ["snap.dokitool.com"],
          note: `WEB_EXT_PING ok (v${REPO_EXT_VERSION}), csp=0`,
        },
      ],
    };

    const jsonOut = renderJsonReport(baseReport, { homeDir: "/Users/fakeuser" });
    const mdOut = renderMarkdownReport(baseReport, { homeDir: "/Users/fakeuser" });
    assert.ok(mdOut.includes("## 发布回执（阶段二：无头静默浏览器复测）"));
    assert.ok(mdOut.includes("`build-c41fffd` (`c41fffd`)"));
    assert.ok(mdOut.includes("RESIDUAL_CHROME=0"));
    assert.ok(mdOut.includes("脱敏扫描: 0 敏感项"));
    assert.ok(mdOut.includes("| `artifact_extension_zip` |"));
    assert.equal(JSON.parse(jsonOut).passed, true);

    const tainted = structuredClone(baseReport);
    tainted.checks[0].note = "leaked /Users/alice/secret.key";
    assert.throws(
      () => renderJsonReport(tainted, { homeDir: "/Users/fakeuser" }),
      RedactionViolationError,
    );
    assert.throws(
      () => renderMarkdownReport(tainted, { homeDir: "/Users/fakeuser" }),
      RedactionViolationError,
    );

    const warnReport = structuredClone(baseReport);
    warnReport.profile = "full";
    warnReport.summary = { total: 3, pass: 2, warn: 1, fail: 0, skip: 0 };
    warnReport.checks.push({
      id: "full_parse_youtube",
      group: "full_live_parse",
      status: "WARN",
      elapsed_ms: 4200,
      media_hostnames: [],
      note: "local egress LOGIN_REQUIRED (server /api/youtube/context ok: playerId=2a1b3c4d, sts=20793, client=TVHTML5; extBadge=true, biliLiveParse=PASS, csp=0; re-run on clean node or --strict-youtube-egress to assert YouTube live media)",
    });
    warnReport.capability_coverage = buildCapabilityCoverage(warnReport.checks, {
      withMuxSave: false,
      strictYoutubeEgress: false,
    });
    const warnJson = renderJsonReport(warnReport, { homeDir: "/Users/fakeuser" });
    const warnMd = renderMarkdownReport(warnReport, { homeDir: "/Users/fakeuser" });
    assert.ok(warnMd.includes("PASS=2, WARN=1, FAIL=0, SKIP=0"));
    assert.ok(warnMd.includes("| `full_parse_youtube` | `full_live_parse` | **WARN** |"));
    assert.ok(warnMd.includes("**能力覆盖**"));
    assert.ok(warnMd.includes("ytLiveMedia=false"));
    assert.ok(warnMd.includes("fullYoutubeProven=false"));
    assert.ok(warnMd.includes("--strict-youtube-egress"));
    const parsedWarnJson = JSON.parse(warnJson);
    assert.equal(parsedWarnJson.passed, true);
    assert.deepEqual(parsedWarnJson.capability_coverage, {
      extension_bridge: true,
      bilibili_live_parse: false,
      youtube_server_context: true,
      youtube_live_media: false,
      mux_save: false,
      mux_save_source: "not_run",
      strict_youtube_egress: false,
      full_youtube_proven: false,
      degraded_checks: ["full_parse_youtube"],
    });

    const cleanFullCoverage = buildCapabilityCoverage(
      [
        { id: "ext_bridge_handshake", status: "PASS", note: "ok" },
        { id: "full_parse_bilibili", status: "PASS", note: "ok" },
        { id: "full_parse_youtube", status: "PASS", note: "ok" },
        { id: "full_mux_save", status: "PASS", note: "saved=10240B, container=mp4(ftyp)" },
      ],
      { withMuxSave: true, strictYoutubeEgress: true },
    );
    assert.deepEqual(cleanFullCoverage, {
      extension_bridge: true,
      bilibili_live_parse: true,
      youtube_server_context: true,
      youtube_live_media: true,
      mux_save: true,
      mux_save_source: "youtube_mux",
      strict_youtube_egress: true,
      full_youtube_proven: true,
      degraded_checks: [],
    });
  });

  test("classifies YouTube egress verification alerts fail-closed and verifies /api/youtube/context", async () => {
    assert.equal(
      isYoutubeLocalEgressVerificationAlert({
        hasYtAlert: true,
        ytAlertKind: "egress_verification",
        ytAlertText: "",
      }),
      true,
    );
    assert.equal(
      isYoutubeLocalEgressVerificationAlert({
        hasYtAlert: true,
        ytAlertKind: "restricted_content",
        ytAlertText: "当前网络出口被 YouTube 要求验证，请更换节点后重试",
      }),
      false,
    );
    assert.equal(
      isYoutubeLocalEgressVerificationAlert({
        hasYtAlert: true,
        ytAlertKind: "",
        ytAlertText: "当前网络出口被 YouTube 要求验证，请更换节点后重试",
      }),
      true,
    );
    assert.equal(
      isYoutubeLocalEgressVerificationAlert({
        hasYtAlert: true,
        ytAlertKind: "",
        ytAlertText: "YouTube requested verification for your current network exit. Switch nodes and retry.",
      }),
      true,
    );
    assert.equal(
      isYoutubeLocalEgressVerificationAlert({
        hasYtAlert: true,
        ytAlertKind: "",
        ytAlertText: "该 YouTube 视频受账号或权限限制，零 Cookie 模式暂不支持解析",
      }),
      false,
    );
    assert.equal(
      isYoutubeLocalEgressVerificationAlert({
        hasYtAlert: false,
        ytAlertKind: "egress_verification",
        ytAlertText: "",
      }),
      false,
    );

    const makeMockClient = (status, bodyObj) => ({
      async get(urlPath) {
        assert.equal(urlPath, "/api/youtube/context?schema_version=1.0");
        return {
          status,
          body: Buffer.from(
            typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj),
            "utf8",
          ),
        };
      },
    });

    const okRes = await verifyYoutubeServerContext(
      makeMockClient(200, {
        schema_version: "1.0",
        code: "OK",
        data: {
          player_id: "2a1b3c4d",
          signature_timestamp: 20793,
          client: { name: "TVHTML5", version: "5.20260707" },
        },
      }),
    );
    assert.deepEqual(okRes, {
      ok: true,
      playerId: "2a1b3c4d",
      sts: 20793,
      clientName: "TVHTML5",
    });

    for (const [label, client] of [
      ["http-502", makeMockClient(502, { schema_version: "1.0", code: "UPSTREAM_UNAVAILABLE" })],
      ["bad-json", makeMockClient(200, "{not-json")],
      ["bad-code", makeMockClient(200, { schema_version: "1.0", code: "SERVICE_NOT_CONFIGURED" })],
      [
        "bad-player-id",
        makeMockClient(200, {
          schema_version: "1.0",
          code: "OK",
          data: { player_id: "nothex!", signature_timestamp: 20793, client: { name: "TVHTML5" } },
        }),
      ],
      [
        "bad-sts",
        makeMockClient(200, {
          schema_version: "1.0",
          code: "OK",
          data: { player_id: "2a1b3c4d", signature_timestamp: 0, client: { name: "TVHTML5" } },
        }),
      ],
      [
        "bad-client",
        makeMockClient(200, {
          schema_version: "1.0",
          code: "OK",
          data: { player_id: "2a1b3c4d", signature_timestamp: 20793, client: { name: "WEB" } },
        }),
      ],
    ]) {
      const bad = await verifyYoutubeServerContext(client);
      assert.equal(bad.ok, false, `expected ${label} to fail context verification`);
    }
  });
});

describe("Chrome auto-discovery, ZIP validation, and --sync-local-extension safety", () => {
  test("EXPECTED_BRIDGE_CAPABILITIES stays in 1:1 parity with KNOWN_EXTENSION_CAPABILITIES (including hls_download) and covers all 4 static entry routes", () => {
    const contractPath = path.resolve(
      REPO_ROOT,
      "frontend/src/core/extensionBridgeContract.ts",
    );
    const contractSrc = fs.readFileSync(contractPath, "utf8");
    const blockMatch = contractSrc.match(
      /export const KNOWN_EXTENSION_CAPABILITIES\s*=\s*\[([\s\S]*?)\]\s*as const/,
    );
    assert.ok(blockMatch, "must locate KNOWN_EXTENSION_CAPABILITIES in extensionBridgeContract.ts");
    const knownCaps = [...blockMatch[1].matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
    assert.ok(knownCaps.includes("hls_download"));
    assert.deepEqual([...EXPECTED_BRIDGE_CAPABILITIES].sort(), [...knownCaps].sort());
    assert.deepEqual(
      REQUIRED_STATIC_ENTRY_ROUTES.map((r) => r.route),
      ["/batch/", "/en/batch/", "/extension/", "/en/extension/"],
    );
  });

  test("discovers highest Playwright chromium revision before system fallback", () => {
    const fakeHome = "/virtual-home";
    const cacheRoot = path.join(fakeHome, "Library", "Caches", "ms-playwright");
    const rev1217 = path.join(
      cacheRoot,
      "chromium-1217",
      "chrome-mac-arm64",
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    );
    const rev1240 = path.join(
      cacheRoot,
      "chromium-1240",
      "chrome-mac-arm64",
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    );
    const fakeFiles = new Set([cacheRoot, rev1217, rev1240]);

    const picked = discoverChromeBinary({
      env: {},
      platform: "darwin",
      arch: "arm64",
      homeDir: fakeHome,
      existsSync: (p) => fakeFiles.has(p),
      readdirSync: () => ["chromium-1217", "chromium-900", "chromium-1240", "ffmpeg-1011"],
      isExecutable: (p) => p === rev1217 || p === rev1240,
    });
    assert.equal(picked.source, "playwright-cache");
    assert.equal(picked.revision, 1240);
    assert.equal(picked.path, rev1240);

    // DOKITOOL_CHROME_BIN takes precedence over Playwright cache.
    const customBin = "/opt/custom/chrome";
    const fromEnv = discoverChromeBinary({
      env: { DOKITOOL_CHROME_BIN: customBin },
      platform: "darwin",
      arch: "arm64",
      homeDir: fakeHome,
      isExecutable: (p) => p === path.resolve(customBin),
    });
    assert.equal(fromEnv.source, "env");
    assert.equal(fromEnv.path, path.resolve(customBin));
  });

  test("validates extension ZIP integrity and rejects security violations", () => {
    const prodTarget = validateBaseUrl("https://snap.dokitool.com");
    const validZip = buildValidExtensionZip();
    const sha = crypto.createHash("sha256").update(validZip).digest("hex");
    const manifestData = {
      artifacts: {
        "dokitool-chrome-extension.zip": { sha256: sha, size_bytes: validZip.length },
      },
      frontend_dist_files: {
        "helper/dokitool-chrome-extension.zip": sha,
      },
    };

    const info = validateExtensionArchive(validZip, {
      target: prodTarget,
      manifestData,
      expectedExtVersion: REPO_EXT_VERSION,
      expectedExtFiles: 8,
    });
    assert.equal(info.extensionId, DOKITOOL_EXTENSION_ID);
    assert.equal(info.version, REPO_EXT_VERSION);
    assert.equal(info.fileCount, 8);
    assert.equal(info.manifestVerifiedAgainstRelease, true);

    // D2-M1: manifestData.extension_version defaults expectedExtVersion when CLI flag is omitted
    const infoFromManifestExtVer = validateExtensionArchive(validZip, {
      target: prodTarget,
      manifestData: { ...manifestData, extension_version: REPO_EXT_VERSION },
      expectedExtFiles: 8,
    });
    assert.equal(infoFromManifestExtVer.version, REPO_EXT_VERSION);
    assert.throws(
      () =>
        validateExtensionArchive(validZip, {
          target: prodTarget,
          manifestData: { ...manifestData, extension_version: "9.9.9" },
        }),
      /extension version mismatch \(expected=9\.9\.9/,
    );

    // NV-11: release-manifest missing digest keys fails closed instead of silently passing.
    assert.throws(
      () => validateExtensionArchive(validZip, { target: prodTarget, manifestData: {} }),
      /missing valid artifacts/,
    );

    // Rejects SHA mismatch vs release manifest.
    assert.throws(
      () =>
        validateExtensionArchive(validZip, {
          target: prodTarget,
          manifestData: {
            artifacts: {
              "dokitool-chrome-extension.zip": {
                sha256: "0".repeat(64),
                size_bytes: validZip.length,
              },
            },
          },
        }),
      /SHA-256 mismatch/,
    );

    // Rejects forbidden & unallowlisted permissions (including optional_permissions), content_scripts, wildcards, monitor.html.
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip({ permissions: ["cookies", "storage"] }),
          { target: prodTarget },
        ),
      /forbidden permission.*cookies/,
    );
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip({ permissions: ["storage", "nativeMessaging"] }),
          { target: prodTarget },
        ),
      /unallowlisted permission.*nativeMessaging/,
    );
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip({ optional_permissions: ["cookies"] }),
          { target: prodTarget },
        ),
      /forbidden permission.*cookies/,
    );
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip({ content_scripts: [{ matches: ["https://snap.dokitool.com/*"], js: ["a.js"] }] }),
          { target: prodTarget },
        ),
      /content_scripts/,
    );
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip({ host_permissions: ["<all_urls>"] }),
          { target: prodTarget },
        ),
      /wildcard host permission/,
    );
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip({
            externally_connectable: {
              matches: ["https://snap.dokitool.com/*", "https://evil.example/*"],
            },
          }),
          { target: prodTarget },
        ),
      /externally_connectable/,
    );
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip({}, [{ name: "MONITOR.HTML", data: "<html></html>" }]),
          { target: prodTarget },
        ),
      /monitor bundle/,
    );

    // _locales & __MSG_*__ fail-closed validation when default_locale or placeholders are present.
    const validLocaleZip = buildValidExtensionZip(
      {
        default_locale: "en",
        name: "__MSG_extName__",
        description: "__MSG_extDescription__",
        action: { default_title: "__MSG_actionDefaultTitle__" },
      },
      [
        {
          name: "_locales/en/messages.json",
          data: JSON.stringify({
            extName: { message: "DokiTool Media Downloader" },
            extDescription: { message: "Zero-cookie media downloader" },
            actionDefaultTitle: { message: "Open DokiTool Side Panel" },
          }),
        },
        {
          name: "_locales/zh_CN/messages.json",
          data: JSON.stringify({
            extName: { message: "DokiTool 素材下载助手" },
            extDescription: { message: "零 Cookie 媒体下载助手" },
            actionDefaultTitle: { message: "打开 DokiTool 侧边栏" },
          }),
        },
      ],
    );
    const validLocaleRes = validateExtensionArchive(validLocaleZip, { target: prodTarget });
    assert.equal(validLocaleRes.fileCount, 10);

    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip(
            { default_locale: "en", name: "__MSG_extName__" },
            [{ name: "_locales/en/evil.js", data: "alert(1)" }],
          ),
          { target: prodTarget },
        ),
      /forbidden file under _locales\//,
    );
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip(
            { default_locale: "en", name: "__MSG_extName__" },
            [{ name: "_locales/en/messages.json", data: JSON.stringify({}) }],
          ),
          { target: prodTarget },
        ),
      /missing non-empty message for extName/,
    );
    assert.throws(
      () =>
        validateExtensionArchive(
          buildValidExtensionZip(
            {
              default_locale: "en",
              externally_connectable: { matches: ["__MSG_extName__"] },
            },
            [
              {
                name: "_locales/en/messages.json",
                data: JSON.stringify({ extName: { message: "DokiTool" } }),
              },
            ],
          ),
          { target: prodTarget },
        ),
      /forbidden inside security-sensitive manifest fields|externally_connectable/,
    );

    // NV-10: Rejects case-colliding ZIP entries, trailing dots/spaces, colons, corrupt CRC, zip-slip, truncated CD.
    const caseCollideZip = buildTestZip([
      { name: "manifest.json", data: "{}" },
      { name: "Manifest.json", data: "{}" },
    ]);
    assert.throws(() => parseZipBuffer(caseCollideZip), /duplicate or case-colliding ZIP entry/);

    for (const badZipPath of ["../escape.txt", "bad:ads.js", "trail.", "trail ", "ctrl\x07.js"]) {
      const badPathZip = buildTestZip([{ name: badZipPath, data: "bad" }]);
      assert.throws(() => parseZipBuffer(badPathZip), /unsafe ZIP entry/);
    }

    const badCrcZip = buildTestZip([
      { name: "manifest.json", data: "{}", crcOverride: 0xdeadbeef },
    ]);
    assert.throws(() => parseZipBuffer(badCrcZip), /CRC32 mismatch/);

    const truncatedCdZip = Buffer.from(
      buildTestZip([{ name: "manifest.json", data: "{}" }]),
    );
    const eocdPos = truncatedCdZip.length - 22;
    const cdStart = truncatedCdZip.readUInt32LE(eocdPos + 16);
    assert.equal(truncatedCdZip.readUInt32LE(cdStart), 0x02014b50);
    // Inflate extraLen beyond central directory bounds while keeping fixed 46B header valid.
    truncatedCdZip.writeUInt16LE(512, cdStart + 30);
    assert.throws(
      () => parseZipBuffer(truncatedCdZip),
      /truncated ZIP central directory entry/,
    );
  });

  test("ChromeProcessPool shutdown latch blocks late launch and deduplicates cleanupAll", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "stage2-pool-latch-"));
    try {
      const markerFile = path.join(tmpRoot, "spawned.marker");
      let sentinelBin = path.join(tmpRoot, "nonexistent-chrome-bin");
      if (process.platform !== "win32") {
        sentinelBin = path.join(tmpRoot, "fake-chrome.sh");
        await fsp.writeFile(
          sentinelBin,
          `#!/bin/sh\necho spawned > "${markerFile}"\nexit 0\n`,
          { mode: 0o755 },
        );
      }

      // 1. After cleanupAll(), concurrent calls share the same promise and launch() fails closed without spawning.
      const pool1 = new ChromeProcessPool(sentinelBin, {
        mode: "direct",
        proxy: null,
        forceNoProxy: true,
      });
      const pool1Tmp = await pool1.init();
      assert.equal(fs.existsSync(pool1Tmp), true);

      const cleanP1 = pool1.cleanupAll();
      const cleanP2 = pool1.cleanupAll();
      assert.strictEqual(cleanP1, cleanP2);
      const cleanRes1 = await cleanP1;
      assert.equal(cleanRes1.residualChrome, 0);
      assert.equal(pool1.closing, true);
      assert.equal(pool1.cleanedUp, true);
      assert.equal(fs.existsSync(pool1Tmp), false);

      await assert.rejects(
        () => pool1.launch({ name: "late-worker" }),
        (err) => err instanceof Stage2Error && /shutting down/.test(err.message),
      );
      assert.equal(pool1.instances.length, 0);
      assert.equal(fs.existsSync(markerFile), false);
      assert.equal(fs.existsSync(pool1Tmp), false);

      // 2. Mid-flight launch() racing with cleanupAll() before init() aborts without spawning or leaking tmpRoot.
      const pool2 = new ChromeProcessPool(sentinelBin, {
        mode: "direct",
        proxy: null,
        forceNoProxy: true,
      });
      const launchP2 = pool2.launch({ name: "raced-before-init" });
      const cleanP3 = pool2.cleanupAll();
      await assert.rejects(
        launchP2,
        (err) => err instanceof Stage2Error && /shutting down/.test(err.message),
      );
      const cleanRes2 = await cleanP3;
      assert.equal(cleanRes2.residualChrome, 0);
      assert.equal(pool2.instances.length, 0);
      assert.equal(fs.existsSync(markerFile), false);
      if (pool2.tmpRoot) {
        assert.equal(fs.existsSync(pool2.tmpRoot), false);
      }

      // 3. Mid-flight launch() racing with cleanupAll() after init() aborts before spawn() and removes tmpRoot.
      const pool3 = new ChromeProcessPool(sentinelBin, {
        mode: "direct",
        proxy: null,
        forceNoProxy: true,
      });
      const pool3Tmp = await pool3.init();
      const launchP3 = pool3.launch({ name: "raced-after-init" });
      const cleanP4 = pool3.cleanupAll();
      await assert.rejects(
        launchP3,
        (err) => err instanceof Stage2Error && /shutting down/.test(err.message),
      );
      const cleanRes3 = await cleanP4;
      assert.equal(cleanRes3.residualChrome, 0);
      assert.equal(pool3.instances.length, 0);
      assert.equal(fs.existsSync(markerFile), false);
      assert.equal(fs.existsSync(pool3Tmp), false);
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("--sync-local-extension refuses Git-tracked paths and atomically syncs untracked dirs", async () => {
    // Must refuse tracked paths in the real repository.
    assert.throws(
      () => assertPathNotGitTracked(path.join(REPO_ROOT, "scripts", "prod-smoke")),
      /tracked by Git/,
    );
    assert.throws(() => assertPathNotGitTracked(REPO_ROOT), /repository root/);

    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "stage2-sync-test-"));
    try {
      const repoDir = path.join(tmpRoot, "repo");
      await fsp.mkdir(path.join(repoDir, "tracked_dir"), { recursive: true });
      await fsp.writeFile(path.join(repoDir, ".gitignore"), "dist-ext/\n", "utf8");
      await fsp.writeFile(path.join(repoDir, "tracked_dir", "keep.txt"), "original\n", "utf8");
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.invalid"], {
        cwd: repoDir,
        stdio: "ignore",
      });
      execFileSync("git", ["add", ".gitignore", "tracked_dir/keep.txt"], {
        cwd: repoDir,
        stdio: "ignore",
      });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

      const validZipBuf = buildValidExtensionZip();
      const validZipSha = crypto.createHash("sha256").update(validZipBuf).digest("hex");
      const unverifiedArchive = validateExtensionArchive(validZipBuf, {
        target: validateBaseUrl("https://snap.dokitool.com"),
      });
      // NV-11: syncExtensionAtomic refuses unverified archive without --manifest digest proof.
      await assert.rejects(
        () => syncExtensionAtomic(unverifiedArchive, path.join(repoDir, "dist-ext")),
        /not verified against --manifest/,
      );
      await assert.rejects(
        () =>
          runStage2({
            baseUrl: "http://127.0.0.1:9",
            syncLocalExtension: path.join(repoDir, "dist-ext"),
          }),
        /--sync-local-extension requires --manifest/,
      );

      const archiveInfo = validateExtensionArchive(validZipBuf, {
        target: validateBaseUrl("https://snap.dokitool.com"),
        manifestData: {
          artifacts: {
            "dokitool-chrome-extension.zip": {
              sha256: validZipSha,
              size_bytes: validZipBuf.length,
            },
          },
          frontend_dist_files: {
            "helper/dokitool-chrome-extension.zip": validZipSha,
          },
        },
      });

      // Must reject Git-tracked dir, tracked file, repo root, and .git.
      for (const forbidden of [
        repoDir,
        path.join(repoDir, ".git"),
        path.join(repoDir, "tracked_dir"),
        path.join(repoDir, "tracked_dir", "keep.txt"),
      ]) {
        await assert.rejects(
          () => syncExtensionAtomic(archiveInfo, forbidden),
          Stage2Error,
          `must reject tracked target ${forbidden}`,
        );
      }
      assert.equal(
        await fsp.readFile(path.join(repoDir, "tracked_dir", "keep.txt"), "utf8"),
        "original\n",
      );

      // Must succeed on gitignored / untracked dir (both initial create and atomic overwrite).
      const untrackedTarget = path.join(repoDir, "dist-ext");
      const first = await syncExtensionAtomic(archiveInfo, untrackedTarget);
      assert.equal(first.synced, true);
      assert.equal(first.fileCount, 8);
      assert.equal(
        JSON.parse(await fsp.readFile(path.join(untrackedTarget, "manifest.json"), "utf8")).version,
        REPO_EXT_VERSION,
      );

      // NV-11: monotonic anti-downgrade refuses older extension version over newer installed directory.
      const olderZip = buildValidExtensionZip({ version: "0.0.9" });
      const olderSha = crypto.createHash("sha256").update(olderZip).digest("hex");
      const olderInfo = validateExtensionArchive(olderZip, {
        target: validateBaseUrl("https://snap.dokitool.com"),
        manifestData: {
          artifacts: {
            "dokitool-chrome-extension.zip": { sha256: olderSha, size_bytes: olderZip.length },
          },
        },
      });
      await assert.rejects(
        () => syncExtensionAtomic(olderInfo, untrackedTarget),
        /refusing extension downgrade/,
      );

      // Add a stale file and verify atomic sync replaces directory cleanly with zero leftover staging dirs.
      await fsp.writeFile(path.join(untrackedTarget, "stale.txt"), "old", "utf8");
      const second = await syncExtensionAtomic(archiveInfo, untrackedTarget);
      assert.equal(second.synced, true);
      assert.equal(fs.existsSync(path.join(untrackedTarget, "stale.txt")), false);
      const siblings = await fsp.readdir(repoDir);
      assert.equal(
        siblings.some((name) => name.includes(".stage-") || name.includes(".prev-")),
        false,
      );
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 2. Local Loopback Mock End-to-End Headless Chrome Tests
// ============================================================================

async function startMockSiteServer({
  injectHomeCspViolation = false,
  bilibiliMode = "ok",
  youtubeMode = "ok",
  youtubeContextStatus = 200,
  breakStaticRoute = "",
  batchChunkMode = "ok",
  extGuideChunkMode = "ok",
  mobileOverflowWidth = 0,
} = {}) {
  const themeBootstrapCode =
    "(()=>{document.documentElement.style.colorScheme='light'})()";
  const themeHash = crypto
    .createHash("sha256")
    .update(themeBootstrapCode, "utf8")
    .digest("base64");

  const mainJsRaw = Buffer.from(
    `const app = document.getElementById('app');
const header = document.createElement('header');
header.textContent = 'DokiTool Mock Header';
const box = document.createElement('div');
const input = document.createElement('input');
input.setAttribute('data-initial-url', '');
const btn = document.createElement('button');
btn.className = 'parse-state-btn';
btn.textContent = '开始解析';
const heroErrorHost = document.createElement('div');
heroErrorHost.id = 'mock-hero-error-host';
const resultHost = document.createElement('div');
resultHost.id = 'mock-result-host';
const renderParseErrorPanel = (msg) => {
  heroErrorHost.innerHTML = '';
  const panel = document.createElement('div');
  panel.className = 'parse-error-panel';
  panel.setAttribute('role', 'alert');
  panel.textContent = msg;
  heroErrorHost.appendChild(panel);
};
btn.addEventListener('click', () => {
  const raw = (input.value || '').trim();
  heroErrorHost.innerHTML = '';
  resultHost.innerHTML = '';
  const sec = document.createElement('section');
  sec.className = 'rs';
  const extBadge = document.createElement('span');
  extBadge.setAttribute('data-testid', 'extension-connected-badge');
  extBadge.textContent = '扩展已连接';
  sec.appendChild(extBadge);
  if (/bilibili\\.com/i.test(raw)) {
    const biliMode = ${JSON.stringify(bilibiliMode)};
    if (biliMode === 'parse_error') {
      renderParseErrorPanel('Bilibili upstream parse failed');
      return;
    }
    const badge = document.createElement('span');
    badge.setAttribute('data-testid', 'result-platform-badge');
    badge.setAttribute('data-platform', 'bilibili');
    badge.textContent = 'Bilibili';
    const dl = document.createElement('button');
    dl.className = 'rs-btn--primary';
    if (biliMode !== 'progressive') {
      dl.setAttribute('data-extension-dash-mux-save', 'true');
      dl.textContent = '合成并下载 1080P';
    } else {
      dl.textContent = '下载视频';
    }
    dl.addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = '/mock-media/bili-mux.mp4';
      a.download = 'mock-bilibili-1080p.mp4';
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
    sec.append(badge, dl);
  } else if (/youtube\\.com|youtu\\.be/i.test(raw)) {
    const ytMode = ${JSON.stringify(youtubeMode)};
    if (ytMode === 'parse_error_only') {
      renderParseErrorPanel('YouTube helper bridge failed unexpectedly');
      return;
    }
    const badge = document.createElement('span');
    badge.setAttribute('data-testid', 'result-platform-badge');
    badge.setAttribute('data-platform', 'youtube');
    badge.textContent = 'YouTube';
    sec.appendChild(badge);
    if (ytMode === 'egress_verification' || ytMode === 'restricted_content') {
      const msg =
        ytMode === 'restricted_content'
          ? '该 YouTube 视频受账号或权限限制，零 Cookie 模式暂不支持解析'
          : '当前网络出口被 YouTube 要求验证，请更换节点后重试';
      // Mirror real SPA coexistence: parseHelpers.ts calls both setResult() and setError(),
      // mounting HeroSection .parse-error-panel alongside ResultSection .rs-yt-helper-alert.
      renderParseErrorPanel(msg);
      const alertEl = document.createElement('div');
      alertEl.className = 'rs-yt-helper-alert';
      alertEl.setAttribute('data-yt-alert-kind', ytMode);
      alertEl.textContent = msg;
      sec.appendChild(alertEl);
    } else {
      const dl = document.createElement('button');
      dl.className = 'rs-btn--primary';
      dl.setAttribute('data-youtube-mux-save', 'true');
      dl.textContent = '下载 1080P';
      sec.appendChild(dl);
    }
  }
  resultHost.appendChild(sec);
});
box.append(input, btn, heroErrorHost);
app.append(header, box, resultHost);
`,
    "utf8",
  );
  const mockMp4Bytes = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]),
    Buffer.alloc(2048, 0x00),
  ]);
  const mainJsBr = zlib.brotliCompressSync(mainJsRaw);

  const monitorJsRaw = Buffer.from(
    `const app = document.getElementById('app');
const main = document.createElement('main');
main.className = 'monitor-root';
main.textContent = 'Monitor Ready';
app.appendChild(main);
`,
    "utf8",
  );
  const overflowRule =
    mobileOverflowWidth > 0
      ? `.monitor-root,[data-batch-parse-page],[data-extension-guide-page]{min-width:${mobileOverflowWidth}px;width:${mobileOverflowWidth}px;box-sizing:border-box}`
      : "";
  const monitorCssRaw = Buffer.from(
    mobileOverflowWidth > 0
      ? `html,body{margin:0;padding:0;width:100%}${overflowRule}\n`
      : "html,body{margin:0;padding:0;width:100%;overflow-x:hidden}.monitor-root{max-width:100%;padding:12px;box-sizing:border-box}\n",
    "utf8",
  );
  const sharedPageCssRaw = Buffer.from(
    `html,body{margin:0;padding:0;width:100%}${overflowRule}\n`,
    "utf8",
  );
  const batchEntryJsRaw = Buffer.from(
    batchChunkMode === "noop_entry"
      ? "// intentional no-op entry script (zero hydration)\n"
      : `const app = document.getElementById('app');
(async () => {
  try {
    const mod = await import('/assets/batch-chunk-Mock1234.js');
    mod.hydrateBatch(app);
  } catch {
    app.innerHTML = '<canvas class="particle-canvas"></canvas><section data-batch-page-fallback="true" role="status">fallback</section>';
  }
})();
`,
    "utf8",
  );
  const batchChunkJsRaw = Buffer.from(
    batchChunkMode === "delay_throw"
      ? `throw new Error('simulated batch chunk crash');\n`
      : `export function hydrateBatch(app) {
  if (!app.querySelector('canvas.particle-canvas')) {
    const c = document.createElement('canvas');
    c.className = 'particle-canvas';
    app.prepend(c);
  }
  const textarea = app.querySelector('[data-batch-input], textarea');
  const startBtn = app.querySelector('[data-batch-start-btn]');
  if (!textarea || !startBtn) return;
  const sync = () => {
    const hasUrl = /https?:\\/\\//i.test(textarea.value || '');
    startBtn.disabled = !hasUrl;
  };
  startBtn.textContent = document.documentElement.lang === 'en' ? 'Start Batch Parse' : '开始批量解析';
  textarea.addEventListener('input', sync);
  sync();
}
`,
    "utf8",
  );
  const extGuideEntryJsRaw = Buffer.from(
    extGuideChunkMode === "noop_entry"
      ? "// intentional no-op entry script (zero hydration)\n"
      : `const app = document.getElementById('app');
(async () => {
  try {
    const mod = await import('/assets/ext-guide-chunk-Mock1234.js');
    mod.hydrateExtensionGuide(app);
  } catch {
    app.innerHTML = '<canvas class="particle-canvas"></canvas><section data-extension-guide-fallback="true" role="status">fallback</section>';
  }
})();
`,
    "utf8",
  );
  const extGuideChunkJsRaw = Buffer.from(
    extGuideChunkMode === "delay_throw"
      ? `throw new Error('simulated extension guide chunk crash');\n`
      : `export function hydrateExtensionGuide(app) {
  if (!app.querySelector('canvas.particle-canvas')) {
    const c = document.createElement('canvas');
    c.className = 'particle-canvas';
    app.prepend(c);
  }
  const tabs = Array.from(app.querySelectorAll('[role="tablist"] button[role="tab"]'));
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      for (const other of tabs) {
        other.setAttribute('aria-selected', other === tab ? 'true' : 'false');
      }
    });
  }
}
`,
    "utf8",
  );

  const workerJsRaw = Buffer.from(
    `const PROTOCOL = 1;
const BUILD = "downloads-mock-2026.1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  const port = event.ports && event.ports[0];
  if (!port) return;
  if (event.data && event.data.protocol === PROTOCOL && event.data.action === "ping") {
    port.postMessage({
      protocol: PROTOCOL,
      workerBuild: BUILD,
      workerInstance: "mock-instance",
      capabilities: { admission: true, recovery: true, tbvideo: true },
    });
  }
});
`,
    "utf8",
  );

  const bridgeHtml = Buffer.from(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Bridge</title></head><body id="dokitool-download-bridge"></body></html>',
    "utf8",
  );
  const llmsTxt = Buffer.from("# DokiTool Mock LLMs\n", "utf8");

  const extZip = buildValidExtensionZip({
    externally_connectable: {
      matches: ["http://127.0.0.1/*"],
    },
  });
  const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
  const extVersionJson = Buffer.from(
    JSON.stringify({
      version: REPO_EXT_VERSION,
      download_url: "/helper/dokitool-chrome-extension.zip",
      sha256: sha256(extZip),
    }),
    "utf8",
  );

  const extraInlineViolation = injectHomeCspViolation
    ? "<script>window.__INLINE_VIOLATION__ = 1;</script>"
    : "";
  const homeHtml = Buffer.from(
    `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>DokiTool Mock</title>
  <script id="dokitool-theme-bootstrap">${themeBootstrapCode}</script>
  ${extraInlineViolation}
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/assets/main-Mock1234.js"></script>
</body>
</html>`,
    "utf8",
  );

  const monitorHtml = Buffer.from(
    `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DokiTool Monitor Mock</title>
  <link rel="stylesheet" href="/assets/monitor-Mock1234.css">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/assets/monitor-Mock1234.js"></script>
</body>
</html>`,
    "utf8",
  );

  const batchHtmlZh = Buffer.from(
    `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DokiTool Batch Mock</title>
  <link rel="stylesheet" href="/assets/shared-Mock1234.css">
  <script id="dokitool-theme-bootstrap">${themeBootstrapCode}</script>
</head>
<body>
  <div id="app">
    <section data-batch-parse-page="true">
      <textarea data-batch-input></textarea>
      <button type="button" data-batch-start-btn disabled>正在准备…</button>
    </section>
  </div>
  <script type="module" src="/assets/batch-entry-Mock1234.js"></script>
</body>
</html>`,
    "utf8",
  );
  const batchHtmlEn = Buffer.from(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DokiTool Batch Mock EN</title>
  <link rel="stylesheet" href="/assets/shared-Mock1234.css">
  <script id="dokitool-theme-bootstrap">${themeBootstrapCode}</script>
</head>
<body>
  <div id="app">
    <section data-batch-parse-page="true">
      <textarea data-batch-input></textarea>
      <button type="button" data-batch-start-btn disabled>Preparing…</button>
    </section>
  </div>
  <script type="module" src="/assets/batch-entry-Mock1234.js"></script>
</body>
</html>`,
    "utf8",
  );
  const extGuideHtmlZh = Buffer.from(
    `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DokiTool Extension Guide Mock</title>
  <link rel="stylesheet" href="/assets/shared-Mock1234.css">
  <script id="dokitool-theme-bootstrap">${themeBootstrapCode}</script>
</head>
<body>
  <div id="app">
    <article data-extension-guide-page="true">
      <a href="/helper/dokitool-chrome-extension.zip" data-extension-guide-zip-link>Download</a>
      <code data-extension-pinned-id>${DOKITOOL_EXTENSION_ID}</code>
      <div role="tablist">
        <button type="button" role="tab" aria-selected="true">首次安装</button>
        <button type="button" role="tab" aria-selected="false">覆盖升级</button>
      </div>
    </article>
  </div>
  <script type="module" src="/assets/ext-guide-entry-Mock1234.js"></script>
</body>
</html>`,
    "utf8",
  );
  const extGuideHtmlEn = Buffer.from(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DokiTool Extension Guide Mock EN</title>
  <link rel="stylesheet" href="/assets/shared-Mock1234.css">
  <script id="dokitool-theme-bootstrap">${themeBootstrapCode}</script>
</head>
<body>
  <div id="app">
    <article data-extension-guide-page="true">
      <a href="/helper/dokitool-chrome-extension.zip" data-extension-guide-zip-link>Download</a>
      <code data-extension-pinned-id>${DOKITOOL_EXTENSION_ID}</code>
      <div role="tablist">
        <button type="button" role="tab" aria-selected="true">First Install</button>
        <button type="button" role="tab" aria-selected="false">Overwrite Upgrade</button>
      </div>
    </article>
  </div>
  <script type="module" src="/assets/ext-guide-entry-Mock1234.js"></script>
</body>
</html>`,
    "utf8",
  );

  const manifestObj = {
    schema_version: "1.0",
    release_tag: "build-mock123",
    source_sha: "mock1234567890abcdef1234567890abcdef1234",
    artifacts: {
      "dokitool-chrome-extension.zip": {
        sha256: sha256(extZip),
        size_bytes: extZip.length,
      },
    },
    frontend_dist_files: {
      "assets/main-Mock1234.js": sha256(mainJsRaw),
      "assets/main-Mock1234.js.br": sha256(mainJsBr),
      "batch/index.html": sha256(batchHtmlZh),
      "en/batch/index.html": sha256(batchHtmlEn),
      "extension/index.html": sha256(extGuideHtmlZh),
      "en/extension/index.html": sha256(extGuideHtmlEn),
      "downloads/worker.js": sha256(workerJsRaw),
      "helper/dokitool-chrome-extension.zip": sha256(extZip),
      "helper/extension-version.json": sha256(extVersionJson),
      "llms.txt": sha256(llmsTxt),
    },
  };

  const baseHeaders = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (pathname === "/" || pathname === "/index.html") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": `default-src 'self'; script-src 'self' 'sha256-${themeHash}'; style-src 'self' 'unsafe-inline'; worker-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`,
      });
      res.end(homeHtml);
      return;
    }

    const staticRouteBodies = {
      "/batch/": batchHtmlZh,
      "/en/batch/": batchHtmlEn,
      "/extension/": extGuideHtmlZh,
      "/en/extension/": extGuideHtmlEn,
    };
    if (Object.hasOwn(staticRouteBodies, pathname)) {
      if (breakStaticRoute === pathname) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": `default-src 'self'; script-src 'self' 'sha256-${themeHash}'; style-src 'self' 'unsafe-inline'; worker-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`,
      });
      res.end(staticRouteBodies[pathname]);
      return;
    }

    if (pathname === "/monitor" || pathname === "/monitor.html") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(monitorHtml);
      return;
    }

    if (pathname === "/downloads/bridge.html") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "SAMEORIGIN",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      });
      res.end(bridgeHtml);
      return;
    }

    if (pathname === "/downloads/worker.js") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Frame-Options": "DENY",
      });
      res.end(workerJsRaw);
      return;
    }

    if (pathname === "/assets/main-Mock1234.js") {
      const ae = String(req.headers["accept-encoding"] || "");
      const headers = {
        ...baseHeaders,
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Frame-Options": "DENY",
        Vary: "Accept-Encoding",
      };
      if (/\bbr\b/i.test(ae)) {
        headers["Content-Encoding"] = "br";
        res.writeHead(200, headers);
        res.end(mainJsBr);
      } else {
        res.writeHead(200, headers);
        res.end(mainJsRaw);
      }
      return;
    }

    if (pathname === "/assets/monitor-Mock1234.js") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Frame-Options": "DENY",
      });
      res.end(monitorJsRaw);
      return;
    }

    if (pathname === "/assets/monitor-Mock1234.css") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Frame-Options": "DENY",
      });
      res.end(monitorCssRaw);
      return;
    }

    if (pathname === "/assets/shared-Mock1234.css") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Frame-Options": "DENY",
      });
      res.end(sharedPageCssRaw);
      return;
    }

    if (pathname === "/assets/batch-entry-Mock1234.js") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Frame-Options": "DENY",
      });
      res.end(batchEntryJsRaw);
      return;
    }

    if (pathname === "/assets/batch-chunk-Mock1234.js") {
      const delay = batchChunkMode === "delay_404" || batchChunkMode === "delay_throw" ? 250 : 0;
      setTimeout(() => {
        if (batchChunkMode === "delay_404") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("chunk not found");
          return;
        }
        res.writeHead(200, {
          ...baseHeaders,
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Frame-Options": "DENY",
        });
        res.end(batchChunkJsRaw);
      }, delay);
      return;
    }

    if (pathname === "/assets/ext-guide-entry-Mock1234.js") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Frame-Options": "DENY",
      });
      res.end(extGuideEntryJsRaw);
      return;
    }

    if (pathname === "/assets/ext-guide-chunk-Mock1234.js") {
      const delay = extGuideChunkMode === "delay_404" || extGuideChunkMode === "delay_throw" ? 250 : 0;
      setTimeout(() => {
        if (extGuideChunkMode === "delay_404") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("chunk not found");
          return;
        }
        res.writeHead(200, {
          ...baseHeaders,
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Frame-Options": "DENY",
        });
        res.end(extGuideChunkJsRaw);
      }, delay);
      return;
    }

    if (pathname === "/favicon.ico") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "image/png",
        "Cache-Control": "no-cache",
        "X-Frame-Options": "DENY",
      });
      res.end(MINI_PNG);
      return;
    }

    if (pathname === "/llms.txt") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Frame-Options": "DENY",
      });
      res.end(llmsTxt);
      return;
    }

    if (pathname === "/helper/dokitool-chrome-extension.zip") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "application/zip",
        "Cache-Control": "no-cache",
        "X-Frame-Options": "DENY",
      });
      res.end(extZip);
      return;
    }

    if (pathname === "/helper/extension-version.json") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
      });
      res.end(extVersionJson);
      return;
    }

    if (pathname === "/api/youtube/context") {
      if (youtubeContextStatus === 200) {
        res.writeHead(200, {
          ...baseHeaders,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
        });
        res.end(
          JSON.stringify({
            schema_version: "1.0",
            code: "OK",
            data: {
              player_id: "2a1b3c4d",
              signature_timestamp: 20793,
              client: { name: "TVHTML5", version: "5.20260707" },
              expires_at: "2026-12-09T00:00:00Z",
              supports_captions: true,
            },
          }),
        );
      } else {
        res.writeHead(youtubeContextStatus, {
          ...baseHeaders,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
        });
        res.end(
          JSON.stringify({
            schema_version: "1.0",
            code: "UPSTREAM_UNAVAILABLE",
            error: {
              code: "UPSTREAM_UNAVAILABLE",
              message: "无法获取 YouTube 播放器上下文",
              retryable: true,
            },
          }),
        );
      }
      return;
    }

    if (pathname === "/mock-media/bili-mux.mp4") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "video/mp4",
        "Content-Disposition": 'attachment; filename="mock-bilibili-1080p.mp4"',
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
      });
      res.end(mockMp4Bytes);
      return;
    }

    if (pathname === "/api/stats") {
      res.writeHead(401, {
        ...baseHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
      });
      res.end(
        JSON.stringify({
          schema_version: "1.0",
          code: "UNAUTHORIZED",
          error: { code: "UNAUTHORIZED", message: "未授权", retryable: false },
        }),
      );
      return;
    }

    res.writeHead(404, {
      ...baseHeaders,
      "Content-Type": "text/plain; charset=utf-8",
      "X-Frame-Options": "DENY",
    });
    res.end("not found\n");
  });

  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    manifestObj,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

describe("Loopback mock end-to-end headless Chrome verification", () => {
  const skipBrowser = process.env.DOKITOOL_STAGE2_SKIP_BROWSER === "1";
  const requireBrowser = process.env.DOKITOOL_STAGE2_REQUIRE_BROWSER === "1";
  const discoveredChrome = skipBrowser ? null : discoverChromeBinary();

  test("passes full lite profile (HTTP + pure-web Chrome + official extension Chrome + atomic sync) with zero residual Chrome", async (t) => {
    if (skipBrowser) {
      t.skip("browser tests disabled via DOKITOOL_STAGE2_SKIP_BROWSER=1");
      return;
    }
    if (!discoveredChrome) {
      if (requireBrowser) {
        assert.fail("Chrome binary required (DOKITOOL_STAGE2_REQUIRE_BROWSER=1) but not found");
      }
      t.skip("Chrome binary not available in local environment");
      return;
    }

    const mock = await startMockSiteServer();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "stage2-e2e-"));
    try {
      const manifestPath = path.join(tmpDir, "release-manifest.json");
      const syncDir = path.join(tmpDir, "synced-extension");
      await fsp.writeFile(manifestPath, JSON.stringify(mock.manifestObj, null, 2), "utf8");

      const report = await runStage2({
        baseUrl: mock.baseUrl,
        profile: "lite",
        manifestPath,
        syncLocalExtension: syncDir,
        expectedExtFiles: 8,
        expectedExtVersion: REPO_EXT_VERSION,
        timeoutSeconds: 20,
      });

      assert.equal(
        report.passed,
        true,
        `expected lite mock run to pass: ${JSON.stringify(report.checks, null, 2)}`,
      );
      assert.equal(report.summary.fail, 0);
      assert.equal(report.summary.skip, 0);
      assert.equal(report.environment.residual_chrome, 0);
      assert.equal(report.environment.extension_id, DOKITOOL_EXTENSION_ID);
      assert.equal(report.environment.extension_version, REPO_EXT_VERSION);
      assert.equal(report.target_host, "<ip-redacted>");

      const byId = new Map(report.checks.map((c) => [c.id, c]));
      for (const id of [
        "artifact_extension_zip",
        "sync_local_extension",
        "http_worker_build",
        "http_home_headers",
        "http_monitor_headers",
        "http_static_routes",
        "http_precompressed_br",
        "http_llms_txt",
        "http_extension_version_json",
        "http_true_404",
        "http_api_stats_unauth",
        "web_home_hydration",
        "web_sw_bridge",
        "web_monitor_responsive",
        "web_batch_hydration",
        "web_extension_guide_hydration",
        "ext_bridge_handshake",
      ]) {
        assert.equal(byId.get(id)?.status, "PASS", `expected check ${id} to PASS`);
      }

      assert.equal(fs.existsSync(path.join(syncDir, "manifest.json")), true);

      // Rendered JSON and Markdown must pass fail-closed redaction with 0 violations.
      const jsonText = renderJsonReport(report);
      const mdText = renderMarkdownReport(report);
      assert.doesNotThrow(() => verifyRedactedOutput(jsonText));
      assert.doesNotThrow(() => verifyRedactedOutput(mdText));
      assert.ok(mdText.includes("`build-mock123` (`mock123`)"));
    } finally {
      await mock.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("honors --skip-http-checks and fails closed on CSP violations", async (t) => {
    if (skipBrowser) {
      t.skip("browser tests disabled via DOKITOOL_STAGE2_SKIP_BROWSER=1");
      return;
    }
    if (!discoveredChrome) {
      if (requireBrowser) {
        assert.fail("Chrome binary required (DOKITOOL_STAGE2_REQUIRE_BROWSER=1) but not found");
      }
      t.skip("Chrome binary not available in local environment");
      return;
    }

    const mock = await startMockSiteServer({ injectHomeCspViolation: true });
    try {
      const report = await runStage2({
        baseUrl: mock.baseUrl,
        profile: "lite",
        skipHttpChecks: true,
        timeoutSeconds: 20,
      });

      assert.equal(report.passed, false);
      assert.equal(report.environment.residual_chrome, 0);
      const byId = new Map(report.checks.map((c) => [c.id, c]));
      assert.equal(byId.get("http_home_headers")?.status, "SKIP");
      assert.equal(byId.get("http_static_routes")?.status, "SKIP");
      assert.equal(byId.get("http_true_404")?.status, "SKIP");
      assert.equal(byId.get("web_home_hydration")?.status, "FAIL");
      assert.match(byId.get("web_home_hydration")?.note || "", /CSP violations=/);
      assert.equal(byId.get("web_sw_bridge")?.status, "PASS");
      assert.equal(byId.get("web_monitor_responsive")?.status, "PASS");
      assert.equal(byId.get("web_batch_hydration")?.status, "PASS");
      assert.equal(byId.get("web_extension_guide_hydration")?.status, "PASS");
      assert.equal(byId.get("ext_bridge_handshake")?.status, "FAIL");
      assert.match(byId.get("ext_bridge_handshake")?.note || "", /CSP violations=/);
    } finally {
      await mock.close();
    }

    // Also prove http_static_routes & web_batch_hydration fail closed when /batch/ returns 404
    const brokenBatchMock = await startMockSiteServer({ breakStaticRoute: "/batch/" });
    try {
      const brokenReport = await runStage2({
        baseUrl: brokenBatchMock.baseUrl,
        profile: "lite",
        timeoutSeconds: 4,
      });
      assert.equal(brokenReport.passed, false);
      assert.equal(brokenReport.environment.residual_chrome, 0);
      const brokenById = new Map(brokenReport.checks.map((c) => [c.id, c]));
      assert.equal(brokenById.get("http_static_routes")?.status, "FAIL");
      assert.match(brokenById.get("http_static_routes")?.note || "", /\/batch\/ HTTP 404/);
      assert.equal(brokenById.get("web_batch_hydration")?.status, "FAIL");
    } finally {
      await brokenBatchMock.close();
    }
  });

  test("213-P1-1: /batch/ and /extension/ fail closed on delayed lazy-chunk 404, runtime throw, and no-op static script", async (t) => {
    if (skipBrowser) {
      t.skip("browser tests disabled via DOKITOOL_STAGE2_SKIP_BROWSER=1");
      return;
    }
    if (!discoveredChrome) {
      if (requireBrowser) {
        assert.fail("Chrome binary required (DOKITOOL_STAGE2_REQUIRE_BROWSER=1) but not found");
      }
      t.skip("Chrome binary not available in local environment");
      return;
    }

    for (const mode of ["delay_404", "delay_throw", "noop_entry"]) {
      const mock = await startMockSiteServer({
        batchChunkMode: mode,
        extGuideChunkMode: mode,
      });
      try {
        const report = await runStage2({
          baseUrl: mock.baseUrl,
          profile: "lite",
          skipHttpChecks: true,
          timeoutSeconds: mode === "noop_entry" ? 3 : 8,
        });
        assert.equal(report.passed, false, `mode=${mode} must fail closed`);
        assert.equal(report.environment.residual_chrome, 0);
        const byId = new Map(report.checks.map((c) => [c.id, c]));
        assert.equal(
          byId.get("web_batch_hydration")?.status,
          "FAIL",
          `web_batch_hydration must FAIL under mode=${mode}`,
        );
        assert.equal(
          byId.get("web_extension_guide_hydration")?.status,
          "FAIL",
          `web_extension_guide_hydration must FAIL under mode=${mode}`,
        );
        if (mode !== "noop_entry") {
          assert.match(byId.get("web_batch_hydration")?.note || "", /fallback/i);
          assert.match(byId.get("web_extension_guide_hydration")?.note || "", /fallback/i);
        }
      } finally {
        await mock.close();
      }
    }
  });

  test("213-P1-2: mobile 390x844 overflow detection catches (390px, 1440px] pure-mobile overflow across /monitor, /batch/, and /extension/", async (t) => {
    if (skipBrowser) {
      t.skip("browser tests disabled via DOKITOOL_STAGE2_SKIP_BROWSER=1");
      return;
    }
    if (!discoveredChrome) {
      if (requireBrowser) {
        assert.fail("Chrome binary required (DOKITOOL_STAGE2_REQUIRE_BROWSER=1) but not found");
      }
      t.skip("Chrome binary not available in local environment");
      return;
    }

    // 600px fits cleanly inside desktop 1440x900 (0px overflow) while overflowing mobile 390x844 by +210px.
    const mock = await startMockSiteServer({ mobileOverflowWidth: 600 });
    try {
      const report = await runStage2({
        baseUrl: mock.baseUrl,
        profile: "lite",
        skipHttpChecks: true,
        timeoutSeconds: 10,
      });
      assert.equal(report.passed, false);
      assert.equal(report.environment.residual_chrome, 0);
      const byId = new Map(report.checks.map((c) => [c.id, c]));
      for (const id of [
        "web_monitor_responsive",
        "web_batch_hydration",
        "web_extension_guide_hydration",
      ]) {
        assert.equal(byId.get(id)?.status, "FAIL", `${id} must catch 600px mobile overflow`);
        assert.match(
          byId.get(id)?.note || "",
          /mobile 390x844 overflow=/,
          `${id} must report mobile 390x844 overflow`,
        );
        assert.doesNotMatch(
          byId.get(id)?.note || "",
          /desktop overflow=/,
          `${id} must have 0 desktop overflow for 600px width`,
        );
      }
    } finally {
      await mock.close();
    }
  });

  test("relies on Default/Preferences rather than CDP Browser.setDownloadBehavior allow mode and uses pipe transport on POSIX", async () => {
    const src = await fsp.readFile(
      new URL("./stage2_browser.mjs", import.meta.url),
      "utf8",
    );
    assert.match(src, /default_directory:\s*downloadDir/);
    assert.doesNotMatch(src, /browser\.send\(\s*["']Browser\.setDownloadBehavior["']/);
    assert.match(src, /--remote-debugging-pipe/);
  });

  test("P0-2: direct CLI subprocess exits cleanly without hanging after emitting reports", async (t) => {
    if (skipBrowser) {
      t.skip("browser tests disabled via DOKITOOL_STAGE2_SKIP_BROWSER=1");
      return;
    }
    if (!discoveredChrome) {
      if (requireBrowser) {
        assert.fail("Chrome binary required (DOKITOOL_STAGE2_REQUIRE_BROWSER=1) but not found");
      }
      t.skip("Chrome binary not available in local environment");
      return;
    }

    const mock = await startMockSiteServer();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "stage2-cli-exit-"));
    try {
      const jsonOut = path.join(tmpDir, "report.json");
      const mdOut = path.join(tmpDir, "report.md");
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("./stage2_browser.mjs", import.meta.url)),
          "--base-url",
          mock.baseUrl,
          "--profile",
          "lite",
          "--format",
          "json",
          "--json-out",
          jsonOut,
          "--md-out",
          mdOut,
          "--timeout",
          "20",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      let firstOutputAt = 0;
      child.stdout.on("data", (d) => {
        if (!firstOutputAt) firstOutputAt = Date.now();
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });

      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`stage2_browser.mjs hung after writing output (stderr=${stderr})`));
        }, 30_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      const exitedAfterOutputMs = firstOutputAt ? Date.now() - firstOutputAt : 0;
      assert.equal(exitCode, 0, `expected CLI exit 0, got ${exitCode}: ${stderr}`);
      assert.ok(
        exitedAfterOutputMs < 2000,
        `expected CLI process to exit within 2000ms after output, took ${exitedAfterOutputMs}ms`,
      );
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.passed, true);
      assert.equal(parsed.environment.residual_chrome, 0);
      assert.equal(fs.existsSync(jsonOut), true);
      assert.equal(fs.existsSync(mdOut), true);
    } finally {
      await mock.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("degrades YouTube local egress LOGIN_REQUIRED to WARN with healthy /api/youtube/context and falls back --with-mux-save to Bilibili DASH", async (t) => {
    if (skipBrowser) {
      t.skip("browser tests disabled via DOKITOOL_STAGE2_SKIP_BROWSER=1");
      return;
    }
    if (!discoveredChrome) {
      if (requireBrowser) {
        assert.fail("Chrome binary required (DOKITOOL_STAGE2_REQUIRE_BROWSER=1) but not found");
      }
      t.skip("Chrome binary not available in local environment");
      return;
    }

    const mock = await startMockSiteServer({
      youtubeMode: "egress_verification",
      youtubeContextStatus: 200,
    });
    try {
      // 1. Default full profile + --with-mux-save: YouTube -> WARN, Bilibili -> PASS, mux save falls back to Bilibili -> PASS!
      const report = await runStage2({
        baseUrl: mock.baseUrl,
        profile: "full",
        skipHttpChecks: true,
        withMuxSave: true,
        parsePacingMs: 50,
        timeoutSeconds: 20,
      });

      assert.equal(
        report.passed,
        true,
        `expected WARN report to pass: ${JSON.stringify(report.checks, null, 2)}`,
      );
      assert.equal(report.summary.fail, 0);
      assert.equal(report.summary.warn, 1);
      assert.equal(report.environment.residual_chrome, 0);
      const byId = new Map(report.checks.map((c) => [c.id, c]));
      assert.equal(byId.get("full_parse_bilibili")?.status, "PASS");
      assert.equal(byId.get("full_parse_youtube")?.status, "WARN");
      assert.match(byId.get("full_parse_youtube")?.note || "", /local egress LOGIN_REQUIRED/);
      assert.match(byId.get("full_parse_youtube")?.note || "", /playerId=2a1b3c4d/);
      assert.match(byId.get("full_parse_youtube")?.note || "", /sts=20793/);
      assert.equal(byId.get("full_mux_save")?.status, "PASS");
      assert.match(byId.get("full_mux_save")?.note || "", /fallbackSource=bilibili_dash_mux/);
      assert.deepEqual(report.capability_coverage, {
        extension_bridge: true,
        bilibili_live_parse: true,
        youtube_server_context: true,
        youtube_live_media: false,
        mux_save: true,
        mux_save_source: "bilibili_dash_mux",
        strict_youtube_egress: false,
        full_youtube_proven: false,
        degraded_checks: ["full_parse_youtube"],
      });

      const jsonText = renderJsonReport(report);
      const mdText = renderMarkdownReport(report);
      assert.doesNotThrow(() => verifyRedactedOutput(jsonText));
      assert.doesNotThrow(() => verifyRedactedOutput(mdText));
      assert.ok(mdText.includes("WARN=1, FAIL=0"));
      assert.ok(mdText.includes("ytServerContext=true, ytLiveMedia=false"));
      assert.ok(mdText.includes("source=bilibili_dash_mux"));

      // 2. --strict-youtube-egress forces FAIL on the exact same mock!
      const strictReport = await runStage2({
        baseUrl: mock.baseUrl,
        profile: "full",
        skipHttpChecks: true,
        strictYoutubeEgress: true,
        parsePacingMs: 50,
        timeoutSeconds: 20,
      });
      assert.equal(strictReport.passed, false);
      assert.equal(strictReport.summary.warn, 0);
      assert.equal(strictReport.environment.residual_chrome, 0);
      assert.equal(strictReport.capability_coverage.strict_youtube_egress, true);
      assert.equal(strictReport.capability_coverage.youtube_live_media, false);
      assert.equal(strictReport.capability_coverage.full_youtube_proven, false);
      const strictYt = strictReport.checks.find((c) => c.id === "full_parse_youtube");
      assert.equal(strictYt?.status, "FAIL");
      assert.match(strictYt?.note || "", /--strict-youtube-egress/);
    } finally {
      await mock.close();
    }

    // 3. When YouTube is WARN and Bilibili default variant is progressive (muxAttr=false),
    // --with-mux-save honestly degrades full_mux_save to WARN (never false PASS, never false FAIL).
    const progMock = await startMockSiteServer({
      bilibiliMode: "progressive",
      youtubeMode: "egress_verification",
      youtubeContextStatus: 200,
    });
    try {
      const progReport = await runStage2({
        baseUrl: progMock.baseUrl,
        profile: "full",
        skipHttpChecks: true,
        withMuxSave: true,
        parsePacingMs: 50,
        timeoutSeconds: 20,
      });
      assert.equal(progReport.passed, true);
      assert.equal(progReport.summary.fail, 0);
      assert.equal(progReport.summary.warn, 2);
      assert.equal(progReport.environment.residual_chrome, 0);
      const byId = new Map(progReport.checks.map((c) => [c.id, c]));
      assert.equal(byId.get("full_parse_youtube")?.status, "WARN");
      assert.equal(byId.get("full_mux_save")?.status, "WARN");
      assert.match(byId.get("full_mux_save")?.note || "", /muxAttr=false/);
      assert.deepEqual(progReport.capability_coverage, {
        extension_bridge: true,
        bilibili_live_parse: true,
        youtube_server_context: true,
        youtube_live_media: false,
        mux_save: false,
        mux_save_source: "unverified",
        strict_youtube_egress: false,
        full_youtube_proven: false,
        degraded_checks: ["full_parse_youtube", "full_mux_save"],
      });
      assert.doesNotThrow(() => verifyRedactedOutput(renderJsonReport(progReport)));
      assert.doesNotThrow(() => verifyRedactedOutput(renderMarkdownReport(progReport)));
    } finally {
      await progMock.close();
    }
  });

  test("fails closed on YouTube WARN when /api/youtube/context is broken or alert is restricted_content", async (t) => {
    if (skipBrowser) {
      t.skip("browser tests disabled via DOKITOOL_STAGE2_SKIP_BROWSER=1");
      return;
    }
    if (!discoveredChrome) {
      if (requireBrowser) {
        assert.fail("Chrome binary required (DOKITOOL_STAGE2_REQUIRE_BROWSER=1) but not found");
      }
      t.skip("Chrome binary not available in local environment");
      return;
    }

    // 1. Broken /api/youtube/context (HTTP 502) must remain HARD FAIL
    const brokenCtxMock = await startMockSiteServer({
      youtubeMode: "egress_verification",
      youtubeContextStatus: 502,
    });
    try {
      const report = await runStage2({
        baseUrl: brokenCtxMock.baseUrl,
        profile: "full",
        skipHttpChecks: true,
        parsePacingMs: 50,
        timeoutSeconds: 20,
      });
      assert.equal(report.passed, false);
      assert.equal(report.summary.warn, 0);
      assert.equal(report.environment.residual_chrome, 0);
      const ytCheck = report.checks.find((c) => c.id === "full_parse_youtube");
      assert.equal(ytCheck?.status, "FAIL");
      assert.match(ytCheck?.note || "", /context verification failed/);
    } finally {
      await brokenCtxMock.close();
    }

    // 2. restricted_content (age/members/private) with coexisting .parse-error-panel must remain HARD FAIL
    const restrictedMock = await startMockSiteServer({
      youtubeMode: "restricted_content",
      youtubeContextStatus: 200,
    });
    try {
      const report = await runStage2({
        baseUrl: restrictedMock.baseUrl,
        profile: "full",
        skipHttpChecks: true,
        parsePacingMs: 50,
        timeoutSeconds: 20,
      });
      assert.equal(report.passed, false);
      assert.equal(report.summary.warn, 0);
      assert.equal(report.environment.residual_chrome, 0);
      const ytCheck = report.checks.find((c) => c.id === "full_parse_youtube");
      assert.equal(ytCheck?.status, "FAIL");
      assert.match(ytCheck?.note || "", /restricted_content/);
      assert.match(ytCheck?.note || "", /parse error panel:/);
    } finally {
      await restrictedMock.close();
    }

    // 3. Pure .parse-error-panel (no .rs-yt-helper-alert) and Bilibili .parse-error-panel stay HARD FAIL
    const ytErrOnlyMock = await startMockSiteServer({
      youtubeMode: "parse_error_only",
      youtubeContextStatus: 200,
    });
    try {
      const report = await runStage2({
        baseUrl: ytErrOnlyMock.baseUrl,
        profile: "full",
        skipHttpChecks: true,
        parsePacingMs: 50,
        timeoutSeconds: 20,
      });
      assert.equal(report.passed, false);
      assert.equal(report.summary.warn, 0);
      assert.equal(report.environment.residual_chrome, 0);
      const ytCheck = report.checks.find((c) => c.id === "full_parse_youtube");
      assert.equal(ytCheck?.status, "FAIL");
      assert.match(ytCheck?.note || "", /parse error panel: YouTube helper bridge failed unexpectedly/);
    } finally {
      await ytErrOnlyMock.close();
    }

    const biliErrMock = await startMockSiteServer({
      bilibiliMode: "parse_error",
      youtubeMode: "egress_verification",
      youtubeContextStatus: 200,
    });
    try {
      const report = await runStage2({
        baseUrl: biliErrMock.baseUrl,
        profile: "full",
        skipHttpChecks: true,
        parsePacingMs: 50,
        timeoutSeconds: 20,
      });
      assert.equal(report.passed, false);
      assert.equal(report.summary.warn, 0);
      assert.equal(report.environment.residual_chrome, 0);
      const biliCheck = report.checks.find((c) => c.id === "full_parse_bilibili");
      const ytCheck = report.checks.find((c) => c.id === "full_parse_youtube");
      assert.equal(biliCheck?.status, "FAIL");
      assert.match(biliCheck?.note || "", /parse error panel: Bilibili upstream parse failed/);
      // When Bilibili failed, YouTube egress verification must NOT degrade to WARN!
      assert.equal(ytCheck?.status, "FAIL");
    } finally {
      await biliErrMock.close();
    }
  });
});
