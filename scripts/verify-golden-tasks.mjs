#!/usr/bin/env node
/**
 * Cross-Surface Golden Task Evaluator (SE-1: Web-only, Web+Real MV3 Extension, Agent CLI/MCP).
 *
 * Drives ALL THREE real, unmodified clients against the single schema-validated
 * `tests/golden-tasks/contract.json` over an isolated loopback CONNECT + ephemeral TLS
 * server (zero external network, zero modified production code, zero third-party deps).
 *
 * Hard rules:
 * - Strictly silent headless Chrome (`--headless=new --no-first-run
 *   --no-default-browser-check --use-mock-keychain --password-store=basic`).
 * - Guaranteed teardown of all Chrome child process groups, proxy/TLS servers, and temp
 *   directories in `finally` & signal handlers, plus post-cleanup residual process check.
 * - Real media track inspection (`probeMediaFile`: ISO BMFF `vide`/`soun` + `ffprobe`) so
 *   silent MP4 files NEVER falsely pass muxed video+audio checks.
 * - Explicitly distinguishes `RECORD_REPLAY`, `LIVE_BROWSER`, and `LIVE_CDN` levels, and
 *   models legitimate cross-surface capability differences rather than forcing fake parity.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, until } from "./download-browser-session.mjs";
import { probeMediaFile } from "./media-probe.mjs";
import { discoverChromeBinary } from "./prod-smoke/stage2_browser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_CONTRACT_PATH = path.join(
  HARNESS_REPO_ROOT,
  "tests",
  "golden-tasks",
  "contract.json",
);

const ALLOWED_MOCK_HOSTS = [
  "snap.dokitool.com",
  "sns-webpic-qc.xhscdn.com",
  "scontent.cdninstagram.com",
  "i.pinimg.com",
  "v3-web.douyinvod.com",
  "sf3-cdn-tos.douyinstatic.com",
  "upos-sz-mirrorcos.bilivideo.com",
];

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function parseArgs(argv) {
  const opts = {
    targetRoot: HARNESS_REPO_ROOT,
    contractPath: DEFAULT_CONTRACT_PATH,
    profile: "report", // report | baseline | candidate | strict-all
    outPath: "",
    chromeBin: "",
    pythonBin: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target-root" && argv[i + 1]) {
      opts.targetRoot = path.resolve(argv[++i]);
    } else if (arg === "--contract" && argv[i + 1]) {
      opts.contractPath = path.resolve(argv[++i]);
    } else if (arg === "--profile" && argv[i + 1]) {
      opts.profile = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.outPath = path.resolve(argv[++i]);
    } else if (arg === "--chrome-bin" && argv[i + 1]) {
      opts.chromeBin = path.resolve(argv[++i]);
    } else if (arg === "--python-bin" && argv[i + 1]) {
      opts.pythonBin = path.resolve(argv[++i]);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/verify-golden-tasks.mjs [--target-root <repo>] [--contract <json>] [--profile report|baseline|candidate|strict-all] [--out <json>] [--chrome-bin <path>] [--python-bin <path>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!["report", "baseline", "candidate", "strict-all"].includes(opts.profile)) {
    throw new Error(`Invalid --profile: ${opts.profile}`);
  }
  return opts;
}

function discoverSslCapablePython(caCertPath, preferredBin = "") {
  const candidates = [
    preferredBin,
    process.env.DOKITOOL_PYTHON_BIN || "",
    path.join(HARNESS_REPO_ROOT, ".venv", "bin", "python"),
    "python3",
    "python3.13",
    "python3.12",
    "python3.11",
    "python3.10",
    "python3.9",
  ].filter(Boolean);

  for (const bin of candidates) {
    try {
      const out = execFileSync(
        bin,
        [
          "-c",
          "import ssl; s = ssl.create_default_context().cert_store_stats(); print(s.get('x509', 0))",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, SSL_CERT_FILE: caCertPath },
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5_000,
        },
      ).trim();
      if (Number(out) === 1) {
        return bin;
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    "No Python interpreter honoring SSL_CERT_FILE found (macOS Apple LibreSSL ignores SSL_CERT_FILE; install OpenSSL-backed python3 or pass --python-bin).",
  );
}

async function generateEphemeralTlsCert(tlsDir) {
  await fsp.mkdir(tlsDir, { recursive: true });
  const caKeyPath = path.join(tlsDir, "ca-key.pem");
  const caCertPath = path.join(tlsDir, "ca-cert.pem");
  const keyPath = path.join(tlsDir, "golden-key.pem");
  const csrPath = path.join(tlsDir, "golden.csr");
  const certPath = path.join(tlsDir, "golden-cert.pem");
  const extPath = path.join(tlsDir, "leaf-ext.cnf");
  const sanEntries = [...ALLOWED_MOCK_HOSTS.map((h) => `DNS:${h}`), "IP:127.0.0.1"].join(",");

  // 1. Ephemeral local CA trusted exclusively via SSL_CERT_FILE for isolated Agent subprocesses
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=DokiTool-SE1-Ephemeral-CA",
      "-keyout",
      caKeyPath,
      "-out",
      caCertPath,
    ],
    { stdio: "pipe" },
  );

  // 2. Leaf server certificate signed by ephemeral CA with SANs for allowed mock hosts
  await fsp.writeFile(
    extPath,
    [
      "basicConstraints = CA:FALSE",
      "keyUsage = digitalSignature, keyEncipherment",
      "extendedKeyUsage = serverAuth",
      `subjectAltName = ${sanEntries}`,
      "",
    ].join("\n"),
    "utf8",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-subj",
      "/CN=snap.dokitool.com",
      "-keyout",
      keyPath,
      "-out",
      csrPath,
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      csrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAcreateserial",
      "-out",
      certPath,
      "-days",
      "1",
      "-extfile",
      extPath,
    ],
    { stdio: "pipe" },
  );

  const [keyPem, certPem, caCertPem] = await Promise.all([
    fsp.readFile(keyPath, "utf8"),
    fsp.readFile(certPath, "utf8"),
    fsp.readFile(caCertPath, "utf8"),
  ]);
  const spkiDer = createPublicKey(certPem).export({ type: "spki", format: "der" });
  const spkiHash = createHash("sha256").update(spkiDer).digest("base64");
  return { keyPath, certPath, caCertPath, keyPem, certPem: `${certPem}\n${caCertPem}`, spkiHash };
}

function serveBytes(req, res, buf, headers = {}) {
  const total = buf.length;
  const headerRange = req.headers.range;
  let start = 0;
  let end = total - 1;
  let partial = false;
  if (typeof headerRange === "string") {
    const m = /^bytes=(\d+)-(\d*)$/i.exec(headerRange.trim());
    if (m) {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      partial = true;
    }
  }
  const slice = buf.subarray(start, end + 1);
  const outHeaders = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Length": String(slice.length),
    ...headers,
  };
  if (partial) outHeaders["Content-Range"] = `bytes ${start}-${end}/${total}`;
  res.writeHead(partial ? 206 : 200, outHeaders);
  res.end(req.method === "HEAD" ? undefined : slice);
}

async function listSavedFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...(await listSavedFiles(abs)));
    else if (!ent.name.endsWith(".crdownload") && !ent.name.endsWith(".part")) out.push(abs);
  }
  return out.sort();
}

function spawnAsync(cmd, args, { env, input, timeoutMs = 25_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env,
      stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill("SIGKILL"); } catch {}
        resolve({ rc: 124, stdout: Buffer.concat(outChunks).toString("utf8"), stderr: "ETIMEDOUT" });
      }
    }, timeoutMs);
    child.stdout?.on("data", (c) => outChunks.push(c));
    child.stderr?.on("data", (c) => errChunks.push(c));
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ rc: 1, stdout: Buffer.concat(outChunks).toString("utf8"), stderr: String(err?.message || err) });
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          rc: typeof code === "number" ? code : 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
        });
      }
    });
    if (input !== undefined && child.stdin) {
      child.stdin.end(input, "utf8");
    }
  });
}

async function runAgentCli(pythonBin, agentScript, args, envExtra) {
  return spawnAsync(pythonBin, [agentScript, ...args], {
    env: { ...process.env, ...envExtra },
    timeoutMs: 25_000,
  });
}

async function runAgentMcpInspect(pythonBin, agentScript, targetUrl, envExtra) {
  const lines = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "se1-harness", version: "1.0" } },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "dokitool_inspect_media", arguments: { url: targetUrl } },
    }),
  ].join("\n") + "\n";

  const res = await spawnAsync(
    pythonBin,
    [agentScript, "mcp", "--allow-anonymous"],
    {
      input: lines,
      env: { ...process.env, ...envExtra },
      timeoutMs: 20_000,
    },
  );
  const responses = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const initResp = responses.find((r) => r.id === 1);
  const callResp = responses.find((r) => r.id === 2);
  return { rc: res.rc, stderr: res.stderr.slice(0, 240), initResp, callResp };
}

function countResidualProfileChrome(runDir) {
  try {
    const out = execFileSync("pgrep", ["-f", runDir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean).length;
  } catch {
    return 0;
  }
}

export async function runGoldenTasksEvaluation(opts) {
  const tStart = Date.now();
  const targetRoot = opts.targetRoot;
  const distDir = path.join(targetRoot, "frontend", "dist");
  const extDir = path.join(targetRoot, "frontend", "dist-extension");
  const agentScript = path.join(targetRoot, "tools", "dokitool-agent", "dokitool_agent.py");
  const fixturesDir = path.join(HARNESS_REPO_ROOT, "frontend", "tests", "fixtures", "download");

  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    throw new Error(`Missing built frontend dist at ${distDir}; build frontend first.`);
  }
  if (!fs.existsSync(path.join(extDir, "manifest.json"))) {
    throw new Error(`Missing built MV3 extension at ${extDir}; build frontend first.`);
  }
  if (!fs.existsSync(agentScript)) {
    throw new Error(`Missing Agent CLI script at ${agentScript}`);
  }

  const contract = JSON.parse(fs.readFileSync(opts.contractPath, "utf8"));
  const tasksById = new Map(contract.tasks.map((t) => [t.task_id, t]));
  const extMeta = JSON.parse(
    fs.readFileSync(path.join(targetRoot, "frontend", "src", "core", "extensionReleaseMeta.json"), "utf8"),
  );
  const extensionId = extMeta.extensionId;

  const avcMp4 = await fsp.readFile(path.join(fixturesDir, "one-frame-avc.mp4"));
  const audioM4a = await fsp.readFile(path.join(fixturesDir, "one-frame-audio.m4a"));
  const sampleJpg = await fsp.readFile(path.join(fixturesDir, "sample.jpg"));
  const catalogJson = await fsp.readFile(
    path.join(targetRoot, "frontend", "src", "generated", "platform-catalog.json"),
  );

  const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dokitool-se1-golden-"));
  const tls = await generateEphemeralTlsCert(path.join(runDir, "tls"));
  const chromeInfo = discoverChromeBinary({ cliChromeBin: opts.chromeBin || undefined });

  const state = {
    parseCalls: [],
    igVideoHits: [],
    igAudioHits: [],
    biliHits: [],
    pinHits: [],
    xhsHits: [],
    dyHits: [],
    igForce403Once: false,
    igOmitAudioOnRefresh: false,
    biliForce403: false,
    biliParseSeq: 0,
  };

  function resolveEnvelopeForUrl(targetUrl) {
    if (targetUrl.includes("golden_xhs_9photos")) return tasksById.get("xhs-album-9-photos").envelope;
    if (targetUrl.includes("CTApqC8BGWd")) {
      const base = structuredClone(tasksById.get("instagram-split-hd-mux").envelope);
      if (state.igOmitAudioOnRefresh) {
        delete base.data.attachments;
      }
      return base;
    }
    if (targetUrl.includes("858146903966145191")) return tasksById.get("pinterest-cors-image").envelope;
    if (targetUrl.includes("7704056737233449610")) return tasksById.get("douyin-4k-and-bgm-audio").envelope;
    if (targetUrl.includes("GoldenHlsAudioNeg")) return tasksById.get("hls-audio-attachment-negative").envelope;
    if (targetUrl.includes("BV14J4114768")) {
      state.biliParseSeq += 1;
      const seq = state.biliParseSeq;
      const base = structuredClone(tasksById.get("bilibili-multip-scope-and-403-expiry").envelope);
      // Rotate CDN URL path on every /api/parse so 403 refresh proves fresh URLs (never stale v1) are fetched
      const raw = JSON.stringify(base)
        .replaceAll("p300-video-v1.m4s", `p300-video-v${seq}.m4s`)
        .replaceAll("p300-audio-v1.m4s", `p300-audio-v${seq}.m4s`)
        .replaceAll("p300-720p-v1.mp4", `p300-720p-v${seq}.mp4`);
      return JSON.parse(raw);
    }
    return null;
  }

  const httpsServer = https.createServer({ key: tls.keyPem, cert: tls.certPem }, (req, res) => {
    const host = String(req.headers.host || "").split(":")[0].toLowerCase();
    const url = new URL(req.url || "/", `https://${host || "snap.dokitool.com"}`);

    if (host === "scontent.cdninstagram.com") {
      const isAudio = url.pathname.startsWith("/a/");
      const rec = { path: url.pathname, cookie: req.headers.cookie || null };
      if (isAudio) state.igAudioHits.push(rec);
      else state.igVideoHits.push(rec);
      if (state.igForce403Once) {
        state.igForce403Once = false;
        res.writeHead(403, { "Access-Control-Allow-Origin": "*" });
        return res.end("expired");
      }
      return serveBytes(req, res, isAudio ? audioM4a : avcMp4, {
        "Content-Type": isAudio ? "audio/mp4" : "video/mp4",
        "Access-Control-Allow-Origin": "*",
      });
    }

    if (host === "upos-sz-mirrorcos.bilivideo.com") {
      state.biliHits.push({
        path: url.pathname,
        referer: req.headers.referer || null,
        cookie: req.headers.cookie || null,
      });
      if (state.biliForce403) {
        res.writeHead(403, { "Access-Control-Allow-Origin": "*" });
        return res.end("expired");
      }
      const isAudio = url.pathname.includes("audio");
      return serveBytes(req, res, isAudio ? audioM4a : avcMp4, {
        "Content-Type": isAudio ? "audio/mp4" : "video/mp4",
        "Access-Control-Allow-Origin": "*",
      });
    }

    if (host === "i.pinimg.com") {
      state.pinHits.push({ path: url.pathname, cookie: req.headers.cookie || null });
      // Deliberately omit Access-Control-Allow-Origin to mirror real Pinterest CORS restriction
      return serveBytes(req, res, sampleJpg, { "Content-Type": "image/jpeg" });
    }

    if (host === "sns-webpic-qc.xhscdn.com") {
      state.xhsHits.push({ path: url.pathname, cookie: req.headers.cookie || null });
      return serveBytes(req, res, sampleJpg, {
        "Content-Type": "image/jpeg",
        "Access-Control-Allow-Origin": "*",
      });
    }

    if (host === "v3-web.douyinvod.com" || host === "sf3-cdn-tos.douyinstatic.com") {
      const isAudio = host === "sf3-cdn-tos.douyinstatic.com";
      state.dyHits.push({ host, path: url.pathname, cookie: req.headers.cookie || null });
      return serveBytes(req, res, isAudio ? audioM4a : avcMp4, {
        "Content-Type": isAudio ? "audio/mp4" : "video/mp4",
        "Access-Control-Allow-Origin": "*",
      });
    }

    if (host === "snap.dokitool.com") {
      if (url.pathname === "/api/platforms") {
        return res.writeHead(200, { "Content-Type": "application/json" }).end(catalogJson);
      }
      if (url.pathname === "/api/parse") {
        const targetUrl = url.searchParams.get("url") || "";
        state.parseCalls.push(targetUrl);
        const env = resolveEnvelopeForUrl(targetUrl);
        if (!env) {
          return res.writeHead(404, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              schema_version: "1.0",
              code: "CONTENT_UNAVAILABLE",
              error: { code: "CONTENT_UNAVAILABLE", message: "unknown fixture" },
            }),
          );
        }
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(env));
      }
      const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const abs = path.join(distDir, decodeURIComponent(reqPath));
      if (abs.startsWith(distDir) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const ext = path.extname(abs).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME_MAP[ext] || "application/octet-stream" });
        return fs.createReadStream(abs).pipe(res);
      }
      return res.writeHead(404).end("not found");
    }

    res.writeHead(404).end();
  });

  await new Promise((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
  const httpsPort = httpsServer.address().port;

  const proxyServer = http.createServer((_req, res) => res.writeHead(405).end());
  proxyServer.on("connect", (req, clientSocket, head) => {
    const [host] = String(req.url || "").split(":");
    if (!ALLOWED_MOCK_HOSTS.includes(host.toLowerCase())) {
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(httpsPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxyServer.address().port;

  const chromeChildren = [];
  const cleanupChildren = () => {
    for (const child of chromeChildren) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      try { child.kill("SIGKILL"); } catch {}
    }
  };
  const onSignal = () => {
    cleanupChildren();
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  async function launchChrome({ name, withExtension }) {
    const profileDir = path.join(runDir, `profile-${name}`);
    const downloadDir = path.join(runDir, `downloads-${name}`);
    await fsp.mkdir(path.join(profileDir, "Default"), { recursive: true });
    await fsp.mkdir(downloadDir, { recursive: true });
    await fsp.writeFile(
      path.join(profileDir, "Default", "Preferences"),
      JSON.stringify({
        download: { default_directory: downloadDir, prompt_for_download: false, directory_upgrade: true },
        profile: { default_content_setting_values: { automatic_downloads: 1 } },
      }),
      "utf8",
    );
    const args = [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      "--password-store=basic",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-default-apps",
      "--disable-component-update",
      "--no-pings",
      "--mute-audio",
      "--window-size=1440,900",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      `--proxy-server=http://127.0.0.1:${proxyPort}`,
      `--ignore-certificate-errors-spki-list=${tls.spkiHash}`,
    ];
    const supportsCliLoadExtension = /chrome for testing|chromium|ms-playwright/i.test(chromeInfo.path);
    if (withExtension) {
      args.push("--enable-unsafe-extension-debugging");
      if (supportsCliLoadExtension) {
        args.push(`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`);
      }
    }
    args.push("about:blank");

    const child = spawn(chromeInfo.path, args, {
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe"],
    });
    chromeChildren.push(child);

    const activePortFile = path.join(profileDir, "DevToolsActivePort");
    await until(async () => {
      try {
        return (await fsp.readFile(activePortFile, "utf8")).trim().split(/\r?\n/).length >= 2;
      } catch {
        return false;
      }
    }, `Chrome DevToolsActivePort (${name})`, 20_000);

    const browser = await connect(profileDir);
    if (withExtension && !supportsCliLoadExtension) {
      await browser.send("Extensions.loadUnpacked", { path: extDir });
      await delay(150);
    }
    const attach = async (targetId) =>
      (await browser.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    const evalIn = async (sessionId, expression, userGesture = false) => {
      const reply = await browser.send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true, userGesture },
        sessionId,
      );
      if (reply.exceptionDetails) {
        throw new Error(
          reply.exceptionDetails.exception?.description ||
            reply.exceptionDetails.text ||
            "Runtime.evaluate exception",
        );
      }
      return reply.result?.value;
    };
    return { child, browser, attach, evalIn, downloadDir };
  }

  const checks = [];
  const addCheck = (entry) => checks.push(entry);

  const report = {
    contract_version: contract.contract_version,
    profile: opts.profile,
    verification_levels: ["RECORD_REPLAY", "LIVE_BROWSER"],
    live_cdn_executed: false,
    chrome_source: chromeInfo.source,
    chrome_binary: path.basename(chromeInfo.path),
    extension_id: extensionId,
    extension_version: extMeta.version,
    false_pass_probes: {},
    checks,
    metrics: {},
    residual_chrome: -1,
  };

  try {
    // -------------------------------------------------------------------------
    // 0. FALSE-PASS NEGATIVE PROBE: confirm media-probe rejects silent video MP4
    // -------------------------------------------------------------------------
    const silentProbe = probeMediaFile(path.join(fixturesDir, "one-frame-avc.mp4"));
    const audioOnlyProbe = probeMediaFile(path.join(fixturesDir, "one-frame-audio.m4a"));
    report.false_pass_probes.silent_mp4_rejected_as_mux = {
      passed: silentProbe.validFtyp === true && silentProbe.hasVideo === true && silentProbe.hasAudio === false,
      probeBackend: silentProbe.probeBackend,
      handlers: silentProbe.handlers,
    };
    report.false_pass_probes.audio_only_m4a_detected = {
      passed: audioOnlyProbe.validFtyp === true && audioOnlyProbe.hasVideo === false && audioOnlyProbe.hasAudio === true,
      probeBackend: audioOnlyProbe.probeBackend,
      handlers: audioOnlyProbe.handlers,
    };

    // -------------------------------------------------------------------------
    // 1. LIVE_BROWSER: Web SPA + Real Unmodified MV3 Extension
    // -------------------------------------------------------------------------
    const instExt = await launchChrome({ name: "web-plus-mv3", withExtension: true });
    await until(async () => {
      const { targetInfos } = await instExt.browser.send("Target.getTargets");
      return (targetInfos || []).some(
        (t) => t.type === "service_worker" && t.url?.startsWith(`chrome-extension://${extensionId}/`),
      );
    }, "MV3 Service Worker active", 15_000);

    const { targetId: webId } = await instExt.browser.send("Target.createTarget", {
      url: "https://snap.dokitool.com/",
    });
    const webSess = await instExt.attach(webId);
    await until(
      () =>
        instExt.evalIn(
          webSess,
          "(() => { const i = document.querySelector('input[data-initial-url]'); const b = document.querySelector('button.enterprise-btn'); return Boolean(i && b && !b.disabled); })()",
        ),
      "Web SPA hydrated",
      15_000,
    );

    const ping = await until(
      () =>
        instExt.evalIn(
          webSess,
          `new Promise((resolve) => {
            if (!window.chrome?.runtime?.sendMessage) return resolve(null);
            chrome.runtime.sendMessage(${JSON.stringify(extensionId)}, { type: "WEB_EXT_PING" }, (r) => resolve(r?.ok ? r.data : null));
          })`,
        ),
      "WEB_EXT_PING",
      15_000,
    );
    addCheck({
      id: "mv3-sw-and-bridge-handshake",
      surface: "web_plus_mv3",
      level: "LIVE_BROWSER",
      problem_ids: ["PRB-14"],
      tier: "baseline",
      passed:
        ping?.extensionId === extensionId &&
        Array.isArray(ping?.capabilities) &&
        ping.capabilities.includes("dash_mux") &&
        ping.capabilities.includes("direct_download"),
      evidence: { version: ping?.version, capabilities: ping?.capabilities },
    });

    async function parseInWeb(sess, inst, targetUrl, titleFragment) {
      await inst.evalIn(
        sess,
        `(() => {
          const i = document.querySelector('input[data-initial-url]');
          i.value = ${JSON.stringify(targetUrl)};
          i.dispatchEvent(new Event('input', { bubbles: true }));
        })()`,
        true,
      );
      await delay(40);
      await inst.evalIn(sess, `document.querySelector('button.enterprise-btn').click()`, true);
      await until(
        () =>
          inst.evalIn(
            sess,
            `document.body.innerText.includes(${JSON.stringify(titleFragment)}) && !!document.querySelector('button.rs-btn--primary')`,
          ),
        `render ${titleFragment}`,
        12_000,
      );
      await delay(300);
    }

    // 1a. Instagram split-stream HD lossless MP4 mux (BL-03)
    {
      await parseInWeb(webSess, instExt, "https://www.instagram.com/p/CTApqC8BGWd/", "Instagram Split HD Golden");
      const primaryText = await instExt.evalIn(
        webSess,
        `document.querySelector('button.rs-btn--primary')?.textContent?.trim() || ''`,
      );
      const before = new Set(await listSavedFiles(instExt.downloadDir));
      await instExt.evalIn(webSess, `document.querySelector('button.rs-btn--primary').click()`, true);
      const savedPath = await until(async () => {
        const now = await listSavedFiles(instExt.downloadDir);
        return now.find((f) => !before.has(f) && f.endsWith(".mp4")) || null;
      }, "Instagram MP4 saved", 20_000);
      const probe = probeMediaFile(savedPath);
      addCheck({
        id: "instagram-split-hd-mux/web_plus_mv3",
        task_id: "instagram-split-hd-mux",
        surface: "web_plus_mv3",
        level: "LIVE_BROWSER",
        problem_ids: ["BL-03", "PRB-14"],
        tier: "candidate",
        passed: probe.validFtyp && probe.hasVideo && probe.hasAudio && state.igAudioHits.length >= 1,
        evidence: {
          primaryText,
          savedBytes: probe.bytes,
          probeBackend: probe.probeBackend,
          hasVideo: probe.hasVideo,
          hasAudio: probe.hasAudio,
          igVideoHits: state.igVideoHits.length,
          igAudioHits: state.igAudioHits.length,
          zeroCookies: [...state.igVideoHits, ...state.igAudioHits].every((r) => r.cookie === null),
        },
      });
    }

    // 1b. Instagram SidePanel 403 refresh without audio MUST fail closed (BL-03 L2)
    {
      const { targetId: spId } = await instExt.browser.send("Target.createTarget", {
        url: `chrome-extension://${extensionId}/sidepanel.html`,
      });
      const spSess = await instExt.attach(spId);
      await until(
        () =>
          instExt.evalIn(
            spSess,
            "document.readyState === 'complete' && Boolean(globalThis.chrome?.runtime?.sendMessage)",
          ),
        "SidePanel loaded",
      );
      state.igForce403Once = true;
      state.igOmitAudioOnRefresh = true;
      const before = new Set(await listSavedFiles(instExt.downloadDir));
      const enq = await instExt.evalIn(
        spSess,
        `chrome.runtime.sendMessage({
          type: "ENQUEUE_DOWNLOADS",
          items: [{
            title: "SE1_IG_403_NoDowngrade",
            platform: "instagram",
            spec: {
              kind: "dash_mux",
              apiOrigin: "https://snap.dokitool.com",
              routes: ["https://scontent.cdninstagram.com/v/ig-720p-v1.mp4"],
              filename: "SE1_IG_403_NoDowngrade.mp4",
              mimeType: "video/mp4",
              dashMux: {
                videoRoutes: ["https://scontent.cdninstagram.com/v/ig-720p-v1.mp4"],
                audioRoutes: ["https://scontent.cdninstagram.com/a/ig-audio-v1.m4a"],
                videoSize: ${avcMp4.length},
                audioSize: ${audioM4a.length},
                outputContainer: "mp4",
              },
              refreshContext: {
                parseUrl: "https://www.instagram.com/p/CTApqC8BGWd/",
                platform: "instagram",
                itemId: "ig-item-1",
                variantId: "ig-720p-video-only",
              },
            },
          }],
        })`,
      );
      const tid = enq?.data?.taskIds?.[0];
      const done = await until(async () => {
        const st = await instExt.evalIn(spSess, `chrome.runtime.sendMessage({ type: "GET_INITIAL_STATE" })`);
        const t = st?.data?.tasks?.find((x) => x.taskId === tid);
        return t && ["completed", "failed", "cancelled"].includes(t.status) ? t : null;
      }, "IG 403 refresh terminal", 20_000);
      const newFiles = (await listSavedFiles(instExt.downloadDir)).filter((f) => !before.has(f));
      state.igForce403Once = false;
      state.igOmitAudioOnRefresh = false;
      addCheck({
        id: "instagram-split-hd-mux/sidepanel_403_no_downgrade",
        task_id: "instagram-split-hd-mux",
        surface: "web_plus_mv3",
        level: "LIVE_BROWSER",
        problem_ids: ["BL-03", "PRB-14"],
        tier: "candidate",
        passed: done.status === "failed" && newFiles.length === 0,
        evidence: {
          status: done.status,
          error: done.error || null,
          silentFilesWritten: newFiles.length,
        },
      });
    }

    // 1c. Bilibili Multi-P 1080P DASH + MV3 DNR Referer + zero Cookie + media probe
    {
      state.biliHits.length = 0;
      state.biliForce403 = false;
      await parseInWeb(webSess, instExt, "https://www.bilibili.com/video/BV14J4114768?p=300", "B站多P作用域契约测试");
      const before = new Set(await listSavedFiles(instExt.downloadDir));
      await instExt.evalIn(webSess, `document.querySelector('button.rs-btn--primary').click()`, true);
      const savedPath = await until(async () => {
        const now = await listSavedFiles(instExt.downloadDir);
        return now.find((f) => !before.has(f) && f.endsWith(".mp4")) || null;
      }, "Bilibili MP4 saved", 20_000);
      const probe = probeMediaFile(savedPath);
      const dnrValid =
        state.biliHits.length >= 2 &&
        state.biliHits.every((r) => r.referer === "https://www.bilibili.com/" && r.cookie === null);
      addCheck({
        id: "bilibili-multip-scope-and-403-expiry/web_plus_mv3_happy",
        task_id: "bilibili-multip-scope-and-403-expiry",
        surface: "web_plus_mv3",
        level: "LIVE_BROWSER",
        problem_ids: ["G3-V4-02", "PRB-14"],
        tier: "baseline",
        passed: probe.validFtyp && probe.hasVideo && probe.hasAudio && dnrValid,
        evidence: {
          savedBytes: probe.bytes,
          probeBackend: probe.probeBackend,
          hasVideo: probe.hasVideo,
          hasAudio: probe.hasAudio,
          dnrValid,
          biliHitsCount: state.biliHits.length,
        },
      });
    }

    // 1d. BL-12 Closure: Bilibili 403 signed-URL expiry auto-recovery (1x cap) + manual refresh-and-retry on Web+MV3
    {
      state.biliForce403 = true;
      await parseInWeb(
        webSess,
        instExt,
        "https://www.bilibili.com/video/BV14J4114768?p=300&expired=1",
        "B站多P作用域契约测试",
      );
      const parseBefore = state.parseCalls.filter((u) => u.includes("BV14J4114768")).length;
      const hitsBefore = state.biliHits.length;
      await instExt.evalIn(webSess, `document.querySelector('button.rs-btn--primary').click()`, true);
      const failCard = await until(
        () =>
          instExt.evalIn(
            webSess,
            `(() => {
              const cards = [...document.querySelectorAll('[data-download-state]')];
              const failed = cards.find((c) => c.dataset.downloadState === 'failed');
              if (!failed) return null;
              const btns = [...failed.querySelectorAll('button')].map((b) => (b.textContent || '').trim()).filter(Boolean);
              return {
                hasRefreshLinkBtn: btns.some((t) => /刷新链接|Refresh link/i.test(t)),
                buttons: btns,
              };
            })()`,
          ),
        "BL-12 failed download card",
        15_000,
      );
      const parseAfterAuto = state.parseCalls.filter((u) => u.includes("BV14J4114768")).length;
      const autoReparseCount = parseAfterAuto - parseBefore;
      const autoHits = state.biliHits.slice(hitsBefore).map((h) => h.path);
      const autoUsedRotatedUrl = new Set(autoHits.filter((p) => p.includes("video"))).size >= 2;

      // Now clear 403 and click the manual "刷新链接并重试" button on the failed card to verify fresh recovery saves valid h264+aac MP4!
      state.biliForce403 = false;
      let manualRecoveryOk = false;
      let manualProbe = null;
      let manualParseDelta = 0;
      let manualUsedFreshUrl = false;
      if (failCard.hasRefreshLinkBtn) {
        const beforeManualFiles = new Set(await listSavedFiles(instExt.downloadDir));
        const hitsBeforeManual = state.biliHits.length;
        await instExt.evalIn(
          webSess,
          `(() => {
            const failed = [...document.querySelectorAll('[data-download-state]')].find((c) => c.dataset.downloadState === 'failed');
            const details = failed?.querySelector('details');
            if (details) details.open = true;
            const btn = [...(failed?.querySelectorAll('button') || [])].find((b) => /刷新链接|Refresh link/i.test(b.textContent || ''));
            if (!btn) throw new Error('missing refresh button');
            btn.click();
          })()`,
          true,
        );
        const recoveredPath = await until(async () => {
          const now = await listSavedFiles(instExt.downloadDir);
          return now.find((f) => !beforeManualFiles.has(f) && f.endsWith(".mp4")) || null;
        }, "BL-12 manual refresh recovered MP4", 20_000);
        manualProbe = probeMediaFile(recoveredPath);
        manualParseDelta =
          state.parseCalls.filter((u) => u.includes("BV14J4114768")).length - parseAfterAuto;
        const manualHits = state.biliHits.slice(hitsBeforeManual).map((h) => h.path);
        const prevVideoPaths = new Set(autoHits.filter((p) => p.includes("video")));
        manualUsedFreshUrl = manualHits.some((p) => p.includes("video") && !prevVideoPaths.has(p));
        manualRecoveryOk = Boolean(
          manualProbe?.validFtyp &&
            manualProbe?.hasVideo &&
            manualProbe?.hasAudio &&
            manualParseDelta === 1 &&
            manualUsedFreshUrl,
        );
      }

      addCheck({
        id: "bilibili-multip-scope-and-403-expiry/bl12_403_recovery",
        task_id: "bilibili-multip-scope-and-403-expiry",
        surface: "web_plus_mv3",
        level: "LIVE_BROWSER",
        problem_ids: ["BL-12", "PRB-14"],
        tier: "candidate",
        passed:
          autoReparseCount === 1 &&
          autoUsedRotatedUrl &&
          failCard.hasRefreshLinkBtn &&
          manualRecoveryOk,
        evidence: {
          autoReparseCount,
          autoUsedRotatedUrl,
          hasRefreshLinkBtn: failCard.hasRefreshLinkBtn,
          buttons: failCard.buttons,
          manualParseDelta,
          manualUsedFreshUrl,
          manualProbeBackend: manualProbe?.probeBackend || null,
          manualHasVideo: manualProbe?.hasVideo ?? false,
          manualHasAudio: manualProbe?.hasAudio ?? false,
        },
      });
    }

    // 1e. Pinterest direct JPEG download WITH MV3 extension (capability diff vs pure Web)
    {
      const before = new Set(await listSavedFiles(instExt.downloadDir));
      const enq = await instExt.evalIn(
        webSess,
        `new Promise((resolve) => {
          chrome.runtime.sendMessage(${JSON.stringify(extensionId)}, {
            type: "WEB_EXT_ENQUEUE_MEDIA",
            payload: {
              kind: "direct_download",
              platform: "pinterest",
              title: "Pinterest Architecture Poster",
              filename: "Pinterest_Architecture_Poster.jpg",
              routes: ["https://i.pinimg.com/originals/ab/cd/ef/poster.jpg"],
              mimeType: "image/jpeg",
            },
          }, resolve);
        })`,
      );
      const savedPath = await until(async () => {
        const now = await listSavedFiles(instExt.downloadDir);
        return now.find((f) => !before.has(f) && f.endsWith(".jpg")) || null;
      }, "Pinterest JPEG via MV3 extension", 15_000);
      const jpgBuf = await fsp.readFile(savedPath);
      addCheck({
        id: "pinterest-cors-image/web_plus_mv3_direct_jpeg",
        task_id: "pinterest-cors-image",
        surface: "web_plus_mv3",
        level: "LIVE_BROWSER",
        problem_ids: ["BL-04", "PRB-14"],
        tier: "baseline",
        passed: enq?.ok === true && jpgBuf.subarray(0, 4).toString("hex") === "ffd8ffe0",
        evidence: {
          savedBytes: jpgBuf.length,
          jpegMagic: jpgBuf.subarray(0, 4).toString("hex"),
          zeroCookies: state.pinHits.every((r) => r.cookie === null),
        },
      });
    }

    await instExt.browser.send("Browser.close").catch(() => {});

    // -------------------------------------------------------------------------
    // 2. LIVE_BROWSER: Pure Web SPA (NO Extension — explicit capability diffs)
    // -------------------------------------------------------------------------
    const instWeb = await launchChrome({ name: "web-only", withExtension: false });
    const { targetId: wOnlyId } = await instWeb.browser.send("Target.createTarget", {
      url: "https://snap.dokitool.com/",
    });
    const wOnlySess = await instWeb.attach(wOnlyId);
    await until(
      () =>
        instWeb.evalIn(
          wOnlySess,
          "(() => { const i = document.querySelector('input[data-initial-url]'); const b = document.querySelector('button.enterprise-btn'); return Boolean(i && b && !b.disabled); })()",
        ),
      "Web-only SPA hydrated",
      15_000,
    );

    // 2a. Pinterest pure-Web CORS image guidance (BL-04)
    {
      await parseInWeb(
        wOnlySess,
        instWeb,
        "https://www.pinterest.com/pin/858146903966145191/",
        "Pinterest Architecture Poster",
      );
      await instWeb.evalIn(wOnlySess, `document.querySelector('button.rs-btn--primary').click()`, true);
      const pinUi = await until(
        () =>
          instWeb.evalIn(
            wOnlySess,
            `(() => {
              const cards = [...document.querySelectorAll('[data-download-state]')];
              if (!cards.length) return null;
              const text = cards.map((c) => c.innerText).join(' ');
              if (!/图片另存为|视频另存为|打开源链接/.test(text)) return null;
              return {
                states: cards.map((c) => c.dataset.downloadState),
                hasImageSaveHint: text.includes('图片另存为'),
                hasMisleadingVideoSaveHint: text.includes('视频另存为'),
                hasOpenSourceLabel: text.includes('打开源链接'),
              };
            })()`,
          ),
        "Pinterest CORS manual fallback",
        15_000,
      );
      addCheck({
        id: "pinterest-cors-image/web_only_cors_guidance",
        task_id: "pinterest-cors-image",
        surface: "web_only",
        level: "LIVE_BROWSER",
        problem_ids: ["BL-04", "PRB-14"],
        tier: "candidate",
        passed:
          pinUi.states.includes("manual") &&
          pinUi.hasImageSaveHint === true &&
          pinUi.hasMisleadingVideoSaveHint === false,
        evidence: pinUi,
      });
    }

    // 2b. Instagram pure-Web honest silent label + extension mux hint (capability diff)
    {
      await parseInWeb(
        wOnlySess,
        instWeb,
        "https://www.instagram.com/p/CTApqC8BGWd/",
        "Instagram Split HD Golden",
      );
      const igPureWeb = await instWeb.evalIn(
        wOnlySess,
        `(() => {
          const primaryText = document.querySelector('button.rs-btn--primary')?.textContent?.trim() || '';
          const bodyText = document.body.innerText || '';
          return {
            primaryText,
            honestSilentLabel: /下载无声视频/.test(primaryText),
            hasExtensionMuxHint: /无损合流.*扩展|安装 Chrome 扩展/.test(bodyText),
          };
        })()`,
      );
      addCheck({
        id: "instagram-split-hd-mux/web_only_honest_silent_diff",
        task_id: "instagram-split-hd-mux",
        surface: "web_only",
        level: "LIVE_BROWSER",
        problem_ids: ["BL-03", "PRB-14"],
        tier: "candidate",
        passed: igPureWeb.honestSilentLabel && igPureWeb.hasExtensionMuxHint,
        evidence: igPureWeb,
      });
    }

    await instWeb.browser.send("Browser.close").catch(() => {});

    // -------------------------------------------------------------------------
    // 3. RECORD_REPLAY: Real Unmodified Agent CLI & Stdio MCP against SAME Server
    // -------------------------------------------------------------------------
    const pythonBin = discoverSslCapablePython(tls.caCertPath, opts.pythonBin);
    const agentEnv = {
      DOKITOOL_API_BASE: "https://snap.dokitool.com",
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      SSL_CERT_FILE: tls.caCertPath,
      NO_PROXY: "",
      no_proxy: "",
    };

    // 3a. Xiaohongshu 9-photo album: inspect metadata + single-parse --all-items 9/9 JPEG (BL-01)
    {
      const mcp = await runAgentMcpInspect(
        pythonBin,
        agentScript,
        "https://www.xiaohongshu.com/explore/golden_xhs_9photos",
        agentEnv,
      );
      const digest = mcp.callResp?.result?.structuredContent || {};
      const digestRaw = JSON.stringify(digest);
      const hasDesc = typeof digest.description === "string" && digest.description.includes("京都红叶季");
      const zeroSignedUrls = !digestRaw.includes("xhscdn.com/golden/");

      const outAllDir = path.join(runDir, "agent-xhs-all");
      await fsp.mkdir(outAllDir, { recursive: true });
      const parsesBefore = state.parseCalls.filter((u) => u.includes("golden_xhs_9photos")).length;
      const dlAll = await runAgentCli(
        pythonBin,
        agentScript,
        [
          "download",
          "https://www.xiaohongshu.com/explore/golden_xhs_9photos",
          "--allow-write",
          "--output-dir",
          outAllDir,
          "--all-items",
        ],
        agentEnv,
      );
      const parsesAfter = state.parseCalls.filter((u) => u.includes("golden_xhs_9photos")).length;
      const savedJpgs = (await listSavedFiles(outAllDir)).filter((f) => f.endsWith(".jpg"));
      const validJpgs = savedJpgs.filter(
        (f) => fs.readFileSync(f).subarray(0, 4).toString("hex") === "ffd8ffe0",
      );

      addCheck({
        id: "xhs-album-9-photos/agent_cli_mcp",
        task_id: "xhs-album-9-photos",
        surface: "agent_cli_mcp",
        level: "RECORD_REPLAY",
        problem_ids: ["BL-01", "PRB-14"],
        tier: "candidate",
        passed:
          hasDesc &&
          zeroSignedUrls &&
          dlAll.rc === 0 &&
          validJpgs.length === 9 &&
          parsesAfter - parsesBefore === 1,
        evidence: {
          mcpProtocolVersion: mcp.initResp?.result?.protocolVersion,
          mcpIsError: Boolean(mcp.callResp?.result?.isError),
          hasDesc,
          zeroSignedUrls,
          downloadRc: dlAll.rc,
          savedValidJpegs: validJpgs.length,
          parseCallsForAllItems: parsesAfter - parsesBefore,
        },
      });
    }

    // 3b. Douyin standalone --attachment-id background-audio zero-ffmpeg (BL-02)
    {
      const outDyDir = path.join(runDir, "agent-douyin-audio");
      await fsp.mkdir(outDyDir, { recursive: true });
      const dlAtt = await runAgentCli(
        pythonBin,
        agentScript,
        [
          "download",
          "https://www.douyin.com/jingxuan?modal_id=7704056737233449610",
          "--allow-write",
          "--output-dir",
          outDyDir,
          "--attachment-id",
          "background-audio",
        ],
        agentEnv,
      );
      const savedAudio = (await listSavedFiles(outDyDir))[0] || null;
      const audioProbe = savedAudio ? probeMediaFile(savedAudio) : null;
      addCheck({
        id: "douyin-4k-and-bgm-audio/agent_attachment_zero_ffmpeg",
        task_id: "douyin-4k-and-bgm-audio",
        surface: "agent_cli_mcp",
        level: "RECORD_REPLAY",
        problem_ids: ["BL-02", "PRB-14"],
        tier: "candidate",
        passed: dlAtt.rc === 0 && Boolean(audioProbe?.validFtyp && audioProbe?.hasAudio && !audioProbe?.hasVideo),
        evidence: {
          downloadRc: dlAtt.rc,
          savedFile: savedAudio ? path.basename(savedAudio) : null,
          probeBackend: audioProbe?.probeBackend || null,
          hasAudio: audioProbe?.hasAudio ?? false,
          hasVideo: audioProbe?.hasVideo ?? false,
        },
      });
    }

    // 3c. HLS background_audio negative contract (G3-V4-01)
    {
      const mcp = await runAgentMcpInspect(
        pythonBin,
        agentScript,
        "https://www.instagram.com/p/GoldenHlsAudioNeg/",
        agentEnv,
      );
      const digest = mcp.callResp?.result?.structuredContent || {};
      const asr = digest.items?.[0]?.asr_audio_candidate || {};
      const outNegDir = path.join(runDir, "agent-hls-neg");
      await fsp.mkdir(outNegDir, { recursive: true });
      const dlNeg = await runAgentCli(
        pythonBin,
        agentScript,
        [
          "download",
          "https://www.instagram.com/p/GoldenHlsAudioNeg/",
          "--allow-write",
          "--output-dir",
          outNegDir,
          "--attachment-id",
          "hls-audio-only",
        ],
        agentEnv,
      );
      const hlsInspectHonest =
        asr.actionable_via_download_tool === false &&
        asr.consumption_mode === "discovery_only" &&
        asr.delivery_kind === "hls" &&
        !asr.download_args;
      const dlRejectedUnsupported =
        dlNeg.rc !== 0 && /UNSUPPORTED_ATTACHMENT|unsupported delivery/i.test(dlNeg.stderr + dlNeg.stdout);
      addCheck({
        id: "hls-audio-attachment-negative/agent_fail_closed",
        task_id: "hls-audio-attachment-negative",
        surface: "agent_cli_mcp",
        level: "RECORD_REPLAY",
        problem_ids: ["G3-V4-01", "PRB-14"],
        tier: "candidate",
        passed: hlsInspectHonest && dlRejectedUnsupported,
        evidence: {
          asr_consumption_mode: asr.consumption_mode ?? null,
          asr_actionable: asr.actionable_via_download_tool ?? null,
          asr_delivery_kind: asr.delivery_kind ?? null,
          hasDownloadArgs: Boolean(asr.download_args),
          downloadAttachmentRc: dlNeg.rc,
          rejectedAsUnsupportedAttachment: dlRejectedUnsupported,
        },
      });
    }

    // 3d. Pinterest direct JPEG save via Agent CLI (baseline cross-surface parity)
    {
      const outPinDir = path.join(runDir, "agent-pinterest");
      await fsp.mkdir(outPinDir, { recursive: true });
      const dlPin = await runAgentCli(
        pythonBin,
        agentScript,
        [
          "download",
          "https://www.pinterest.com/pin/858146903966145191/",
          "--allow-write",
          "--output-dir",
          outPinDir,
        ],
        agentEnv,
      );
      const savedJpg = (await listSavedFiles(outPinDir)).find((f) => f.endsWith(".jpg")) || null;
      const magic = savedJpg ? fs.readFileSync(savedJpg).subarray(0, 4).toString("hex") : "";
      addCheck({
        id: "pinterest-cors-image/agent_direct_jpeg",
        task_id: "pinterest-cors-image",
        surface: "agent_cli_mcp",
        level: "RECORD_REPLAY",
        problem_ids: ["BL-04", "PRB-14"],
        tier: "baseline",
        passed: dlPin.rc === 0 && magic === "ffd8ffe0",
        evidence: {
          downloadRc: dlPin.rc,
          jpegMagic: magic,
          ...(dlPin.rc !== 0 ? { errSnippet: dlPin.stderr.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 200) } : {}),
        },
      });
    }
  } finally {
    cleanupChildren();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await new Promise((r) => httpsServer.close(r)).catch(() => {});
    await new Promise((r) => proxyServer.close(r)).catch(() => {});
    await delay(150);
    report.residual_chrome = countResidualProfileChrome(runDir);
    await fsp.rm(runDir, { recursive: true, force: true }).catch(() => {});
  }

  // Compute SE-1 structured metrics
  const totalChecks = checks.length;
  const passedChecks = checks.filter((c) => c.passed).length;
  const baselineChecks = checks.filter((c) => c.tier === "baseline");
  const candidateChecks = checks.filter((c) => c.tier === "candidate");
  const knownOpenChecks = checks.filter((c) => Boolean(c.known_open_bug));
  const falsePassProbesAllOk = Object.values(report.false_pass_probes).every((p) => p.passed);
  const surfacesCovered = [...new Set(checks.map((c) => c.surface))].sort();

  report.metrics = {
    wall_clock_ms: Date.now() - tStart,
    total_checks: totalChecks,
    passed_checks: passedChecks,
    complete_task_success_rate: Number((passedChecks / Math.max(1, totalChecks)).toFixed(4)),
    baseline_passed: `${baselineChecks.filter((c) => c.passed).length}/${baselineChecks.length}`,
    candidate_passed: `${candidateChecks.filter((c) => c.passed).length}/${candidateChecks.length}`,
    known_open_bugs_red: knownOpenChecks.filter((c) => !c.passed).map((c) => c.known_open_bug),
    false_pass_probe_failures: falsePassProbesAllOk ? 0 : 1,
    surfaces_covered: surfacesCovered,
  };

  if (opts.outPath) {
    await fsp.mkdir(path.dirname(opts.outPath), { recursive: true });
    await fsp.writeFile(opts.outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  // Enforce profile exit criteria
  let profileFailed = !falsePassProbesAllOk || report.residual_chrome !== 0;
  if (opts.profile === "baseline") {
    profileFailed = profileFailed || baselineChecks.some((c) => !c.passed);
  } else if (opts.profile === "candidate") {
    profileFailed =
      profileFailed ||
      baselineChecks.some((c) => !c.passed) ||
      candidateChecks.some((c) => !c.passed);
  } else if (opts.profile === "strict-all") {
    profileFailed = profileFailed || checks.some((c) => !c.passed);
  }

  report.profile_passed = !profileFailed;
  return report;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runGoldenTasksEvaluation(opts);
  console.log(JSON.stringify(report, null, 2));
  if (!report.profile_passed) {
    process.exit(1);
  }
}
