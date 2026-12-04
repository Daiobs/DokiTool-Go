#!/usr/bin/env node
/**
 * Repeatable Headless Chrome Web Vitals & Interaction Latency Benchmark.
 *
 * Serves `frontend/dist` with production-aligned Caddy caching (`no-store` for
 * `index.html`, immutable long-cache for `/assets/*`) and precompressed `.br`/`.gz`
 * sidecar negotiation, then drives Headless Chrome (`--headless=new`) over CDP to
 * measure Cold/Warm initial load across Broadband, Fast 4G (4x CPU), and Slow 4G
 * (4x CPU), plus synthetic client-side Parse->Result render latency.
 *
 * Methodology boundary:
 * - `Parse->Result` intercepts `/api/parse` with a local synthetic Unified v1
 *   response to isolate async parse-chunk loading + Vue rendering latency; it does
 *   NOT measure live upstream platform parsing or network round-trip latency.
 * - Simulated CDP network/CPU profiles provide repeatable relative regression
 *   baselines rather than direct production RUM measurements.
 *
 * Usage:
 *   node scripts/measure-load-perf.mjs [--runs=3] [--json]
 *   DOKITOOL_CHROME_BIN=/path/to/chrome node scripts/measure-load-perf.mjs
 */
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(FRONTEND_ROOT, "dist");

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".css", ".svg", ".json", ".txt"]);

const SAMPLE_PARSE_ENVELOPE = {
  schema_version: "1.0",
  code: "OK",
  data: {
    platform: "xiaohongshu",
    content_id: "perf_bench_1",
    title: "DokiTool Perf Benchmark Sample",
    source_url: "https://www.xiaohongshu.com/explore/perf_bench_1",
    author: { id: "perf-author", name: "DokiBench" },
    items: [
      {
        id: "item-1",
        type: "video",
        default: {
          variant_id: "v-1080p",
          url: "https://media.example.test/perf_1080p.mp4",
          source_id: "s-1",
        },
        variants: [
          {
            id: "v-1080p",
            metadata: {
              width: 1920,
              height: 1080,
              has_audio: true,
              evidence: "upstream",
              size_bytes: 8_400_000,
            },
            delivery: {
              kind: "file",
              sources: [
                {
                  id: "s-1",
                  url: "https://media.example.test/perf_1080p.mp4",
                },
              ],
            },
          },
        ],
      },
    ],
  },
};

function discoverPlaywrightChrome() {
  if (process.env.DOKITOOL_CHROME_BIN && fs.existsSync(process.env.DOKITOOL_CHROME_BIN)) {
    return process.env.DOKITOOL_CHROME_BIN;
  }
  const home = os.homedir();
  const cacheDirs = [
    path.join(home, "Library", "Caches", "ms-playwright"),
    path.join(home, ".cache", "ms-playwright"),
  ];
  for (const cacheDir of cacheDirs) {
    if (!fs.existsSync(cacheDir)) continue;
    const dirs = fs
      .readdirSync(cacheDir)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidates = [
        path.join(
          cacheDir,
          dir,
          "chrome-mac-arm64",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        ),
        path.join(
          cacheDir,
          dir,
          "chrome-mac-x64",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        ),
        path.join(cacheDir, dir, "chrome-linux", "chrome"),
        path.join(cacheDir, dir, "chrome-linux64", "chrome"),
      ];
      for (const bin of candidates) {
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  return null;
}

function median(values) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

function startDistServer(platformsPayload) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/platforms") {
      const body = JSON.stringify({
        schema_version: "1.0",
        code: "OK",
        data: { platforms: platformsPayload },
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(body);
      return;
    }
    if (reqUrl.pathname === "/api/parse") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(SAMPLE_PARSE_ENVELOPE));
      return;
    }

    const relPath =
      reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname.replace(/^\/+/, "");
    const absPath = path.resolve(DIST_DIR, relPath);
    if (!absPath.startsWith(DIST_DIR + path.sep) && absPath !== path.join(DIST_DIR, "index.html")) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const ext = path.extname(absPath).toLowerCase();
    const contentType = MIME_BY_EXT[ext] || "application/octet-stream";
    const acceptEnc = String(req.headers["accept-encoding"] || "");
    const isHashedAsset = relPath.startsWith("assets/");
    const cacheControl = isHashedAsset
      ? "public, max-age=31536000, immutable"
      : "no-store";

    let buf;
    let contentEncoding = null;
    if (acceptEnc.includes("br") && fs.existsSync(`${absPath}.br`)) {
      buf = await fsp.readFile(`${absPath}.br`);
      contentEncoding = "br";
    } else if (acceptEnc.includes("gzip") && fs.existsSync(`${absPath}.gz`)) {
      buf = await fsp.readFile(`${absPath}.gz`);
      contentEncoding = "gzip";
    } else {
      const rawBuf = await fsp.readFile(absPath);
      if (COMPRESSIBLE_EXTS.has(ext) && acceptEnc.includes("br")) {
        buf = zlib.brotliCompressSync(rawBuf, {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
        });
        contentEncoding = "br";
      } else if (COMPRESSIBLE_EXTS.has(ext) && acceptEnc.includes("gzip")) {
        buf = zlib.gzipSync(rawBuf, { level: 6 });
        contentEncoding = "gzip";
      } else {
        buf = rawBuf;
      }
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(buf.length),
      "Cache-Control": cacheControl,
      ...(contentEncoding ? { "Content-Encoding": contentEncoding, Vary: "Accept-Encoding" } : {}),
    });
    res.end(buf);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const fn of handlers) fn(msg.params);
        }
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }
  close() {
    try {
      this.ws?.close();
    } catch {
      // Ignore
    }
  }
}

async function waitForDevToolsEndpoint(child, timeoutMs = 15_000) {
  let stderrBuf = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for Chrome DevTools WS. stderr:\n${stderrBuf}`)),
      timeoutMs,
    );
    const onData = (chunk) => {
      stderrBuf += String(chunk);
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (match) {
        clearTimeout(timer);
        child.stderr.off("data", onData);
        resolve(match[1]);
      }
    };
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}). stderr:\n${stderrBuf}`));
    });
  });
}

async function measureScenario(cdp, baseUrl, profile) {
  await cdp.send("Network.enable");
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Performance.enable");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuRate });
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: profile.latencyMs,
    downloadThroughput: profile.downloadBps,
    uploadThroughput: profile.uploadBps,
  });

  if (profile.cold) {
    await cdp.send("Page.navigate", { url: "about:blank" });
    await new Promise((r) => setTimeout(r, 100));
    await cdp.send("Network.clearBrowserCache");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  } else {
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
    await cdp.send("Page.navigate", { url: `${baseUrl}/` });
    await new Promise((r) => setTimeout(r, 800));
    await cdp.send("Page.navigate", { url: "about:blank" });
    await new Promise((r) => setTimeout(r, 150));
  }

  const reqTypes = new Map();
  let jsTransferBytes = 0;
  let htmlTransferBytes = 0;
  let totalTransferBytes = 0;
  const offReq = cdp.on("Network.requestWillBeSent", (p) => {
    reqTypes.set(p.requestId, { url: p.request.url, type: p.type });
  });
  const offFin = cdp.on("Network.loadingFinished", (p) => {
    const meta = reqTypes.get(p.requestId);
    const bytes = Number(p.encodedDataLength || 0);
    totalTransferBytes += bytes;
    if (meta?.type === "Script" || meta?.url?.endsWith(".js")) {
      jsTransferBytes += bytes;
    } else if (meta?.type === "Document") {
      htmlTransferBytes += bytes;
    }
  });

  const observerInit = `(() => {
    window.__perfObs = { lcp: null, cls: 0, longTaskTbt: 0 };
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__perfObs.lcp = e.startTime;
      }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (!e.hadRecentInput) window.__perfObs.cls += e.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.duration > 50) window.__perfObs.longTaskTbt += (e.duration - 50);
        }
      }).observe({ type: "longtask", buffered: true });
    } catch {}
  })();`;
  const { identifier: scriptId } = await cdp.send(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: observerInit },
  );

  try {
    const beforeMetrics = new Map(
      (await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]),
    );
    const navStarted = performance.now();
    await cdp.send("Page.navigate", { url: `${baseUrl}/` });

    // Wait until parse button is hydrated & enabled (no longer disabled / "正在准备")
    const deadline = Date.now() + 20_000;
    let readyMs = null;
    while (Date.now() < deadline) {
      const evalRes = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const btn = document.querySelector('input[data-initial-url]')?.parentElement?.querySelector('button');
          return Boolean(btn && !btn.disabled);
        })()`,
        returnByValue: true,
      });
      if (evalRes.result?.value === true) {
        readyMs = performance.now() - navStarted;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 350));

    const afterMetrics = new Map(
      (await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]),
    );
    const vitalsRes = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null;
        return {
          fcp,
          lcp: window.__perfObs?.lcp ?? fcp,
          cls: Number((window.__perfObs?.cls ?? 0).toFixed(4)),
          tbt: Math.round(window.__perfObs?.longTaskTbt ?? 0),
        };
      })()`,
      returnByValue: true,
    });
    const vitals = vitalsRes.result?.value || {};
    const scriptDeltaMs = Math.max(
      0,
      ((afterMetrics.get("ScriptDuration") || 0) - (beforeMetrics.get("ScriptDuration") || 0)) *
        1000,
    );
    const layoutDeltaMs = Math.max(
      0,
      ((afterMetrics.get("LayoutDuration") || 0) - (beforeMetrics.get("LayoutDuration") || 0)) *
        1000,
    );

    // Snapshot pure initial-load transfer bytes BEFORE triggering parse interaction
    const initialJsTransferBytes = jsTransferBytes;
    const initialHtmlTransferBytes = htmlTransferBytes;
    const initialTotalTransferBytes = totalTransferBytes;

    let parseInteractionMs = null;
    if (profile.measureParseInteraction) {
      const clickRes = await cdp.send("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const input = document.querySelector('input[data-initial-url]');
          const btn = input?.parentElement?.querySelector('button');
          if (!input || !btn) return null;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          setter?.call(input, 'https://www.xiaohongshu.com/explore/perf_bench_1');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          const t0 = performance.now();
          btn.click();
          const endAt = performance.now() + 10000;
          while (performance.now() < endAt) {
            if (document.body.innerText.includes('DokiTool Perf Benchmark Sample')) {
              return Math.round(performance.now() - t0);
            }
            await new Promise((r) => setTimeout(r, 15));
          }
          return null;
        })()`,
      });
      parseInteractionMs = clickRes.result?.value ?? null;
    }

    return {
      fcpMs: vitals.fcp !== null ? Math.round(vitals.fcp) : null,
      lcpMs: vitals.lcp !== null ? Math.round(vitals.lcp) : null,
      readyMs: readyMs !== null ? Math.round(readyMs) : null,
      tbtMs: vitals.tbt ?? 0,
      cls: vitals.cls ?? 0,
      scriptMs: Math.round(scriptDeltaMs),
      layoutMs: Math.round(layoutDeltaMs),
      jsTransferBytes: initialJsTransferBytes,
      htmlTransferBytes: initialHtmlTransferBytes,
      totalTransferBytes: initialTotalTransferBytes,
      parseInteractionMs,
    };
  } finally {
    offReq();
    offFin();
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
  }
}

async function main() {
  if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
    console.error("Missing frontend/dist/index.html — run `npm run build` first.");
    process.exit(1);
  }
  const chromeBin = discoverPlaywrightChrome();
  if (!chromeBin) {
    console.error("No Playwright Chromium binary found; set DOKITOOL_CHROME_BIN to a Chrome/Chromium executable.");
    process.exit(1);
  }
  const runsArg = process.argv.find((a) => a.startsWith("--runs="));
  const runs = Math.max(1, Number.parseInt(runsArg?.split("=")[1] || "3", 10) || 3);
  const jsonOnly = process.argv.includes("--json");

  const platformsPath = path.resolve(FRONTEND_ROOT, "..", "backend", "config", "platforms.json");
  const platformsPayload = fs.existsSync(platformsPath)
    ? JSON.parse(fs.readFileSync(platformsPath, "utf8"))
    : [];

  const { server, port } = await startDistServer(platformsPayload);
  const baseUrl = `http://127.0.0.1:${port}`;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dokitool-perf-chrome-"));
  let chromeChild = null;
  let cdp = null;

  const cleanup = async () => {
    cdp?.close();
    if (chromeChild && chromeChild.exitCode === null) {
      chromeChild.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      if (chromeChild.exitCode === null) {
        chromeChild.kill("SIGKILL");
      }
    }
    await new Promise((r) => server.close(r));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  };

  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    chromeChild = spawn(
      chromeBin,
      [
        "--headless=new",
        `--user-data-dir=${userDataDir}`,
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--use-mock-keychain",
        "--password-store=basic",
        "--disable-background-networking",
        "--disable-extensions",
        "--disable-gpu",
        "--window-size=1440,900",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const browserWsUrl = await waitForDevToolsEndpoint(chromeChild);
    const debugPort = new URL(browserWsUrl).port;
    let pageTarget = null;
    const targetDeadline = Date.now() + 8000;
    while (Date.now() < targetDeadline) {
      const targetsResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const targets = await targetsResp.json();
      pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) || null;
      if (pageTarget) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    if (!pageTarget) {
      const newResp = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, {
        method: "PUT",
      });
      if (newResp.ok) {
        pageTarget = await newResp.json();
      }
    }
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not acquire Chrome DevTools page target WebSocket URL");
    }
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();

    const profiles = [
      {
        name: "Broadband-Cold",
        cold: true,
        cpuRate: 1,
        latencyMs: 20,
        downloadBps: (100 * 1024 * 1024) / 8,
        uploadBps: (50 * 1024 * 1024) / 8,
        measureParseInteraction: true,
      },
      {
        name: "Broadband-Warm",
        cold: false,
        cpuRate: 1,
        latencyMs: 20,
        downloadBps: (100 * 1024 * 1024) / 8,
        uploadBps: (50 * 1024 * 1024) / 8,
        measureParseInteraction: false,
      },
      {
        name: "Fast4G-Cold-4xCPU",
        cold: true,
        cpuRate: 4,
        latencyMs: 40,
        downloadBps: (10 * 1024 * 1024) / 8,
        uploadBps: (3 * 1024 * 1024) / 8,
        measureParseInteraction: true,
      },
      {
        name: "Slow4G-Cold-4xCPU",
        cold: true,
        cpuRate: 4,
        latencyMs: 150,
        downloadBps: (1.6 * 1024 * 1024) / 8,
        uploadBps: (0.75 * 1024 * 1024) / 8,
        measureParseInteraction: false,
      },
    ];

    const summary = {};
    for (const profile of profiles) {
      const samples = [];
      for (let i = 0; i < runs; i++) {
        samples.push(await measureScenario(cdp, baseUrl, profile));
      }
      summary[profile.name] = {
        runs,
        median: {
          fcpMs: median(samples.map((s) => s.fcpMs)),
          lcpMs: median(samples.map((s) => s.lcpMs)),
          readyMs: median(samples.map((s) => s.readyMs)),
          tbtMs: median(samples.map((s) => s.tbtMs)),
          cls: median(samples.map((s) => s.cls)),
          scriptMs: median(samples.map((s) => s.scriptMs)),
          layoutMs: median(samples.map((s) => s.layoutMs)),
          jsTransferBytes: median(samples.map((s) => s.jsTransferBytes)),
          htmlTransferBytes: median(samples.map((s) => s.htmlTransferBytes)),
          totalTransferBytes: median(samples.map((s) => s.totalTransferBytes)),
          parseInteractionMs: median(samples.map((s) => s.parseInteractionMs)),
        },
        samples,
      };
    }

    if (jsonOnly) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`DokiTool Headless Chrome Performance Benchmark (median of ${runs} runs):`);
      console.log(
        "| Profile | FCP | LCP | Ready | TBT | CLS | Script | Layout | JS Xfer | HTML Xfer | Total Xfer | Parse->Result (Synthetic) |",
      );
      console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
      for (const [name, data] of Object.entries(summary)) {
        const m = data.median;
        console.log(
          `| ${name} | ${m.fcpMs}ms | ${m.lcpMs}ms | ${m.readyMs}ms | ${m.tbtMs}ms | ${m.cls} | ${m.scriptMs}ms | ${m.layoutMs}ms | ${(m.jsTransferBytes / 1024).toFixed(1)} KB | ${(m.htmlTransferBytes / 1024).toFixed(1)} KB | ${(m.totalTransferBytes / 1024).toFixed(1)} KB | ${m.parseInteractionMs !== null ? `${m.parseInteractionMs}ms` : "—"} |`,
        );
      }
      console.log(
        "\nNote: Parse->Result uses a local synthetic /api/parse fixture to isolate client async-chunk load and Vue render latency; it does not measure live upstream platform parsing latency.",
      );
      console.log("\nJSON:\n" + JSON.stringify(summary, null, 2));
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
