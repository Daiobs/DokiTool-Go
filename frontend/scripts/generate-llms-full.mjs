import { readFile, writeFile } from "node:fs/promises";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT_URL = new URL("../../", import.meta.url);
const PRODUCT_VERSION_PATH = new URL("../../VERSION", import.meta.url);
const PLATFORMS_PATH = new URL("../../backend/config/platforms.json", import.meta.url);
const EXT_META_PATH = new URL("../src/core/extensionReleaseMeta.json", import.meta.url);
const UNIFIED_SCHEMA_PATH = new URL(
  "../../docs/schema/unified-v1/unified-v1.schema.json",
  import.meta.url,
);
const AGENT_SECURITY_PATH = new URL(
  "../../tools/dokitool-agent/security.py",
  import.meta.url,
);
const AGENT_CLI_PATH = new URL("../../tools/dokitool-agent/cli.py", import.meta.url);
const AGENT_MCP_PATH = new URL(
  "../../tools/dokitool-agent/mcp_server.py",
  import.meta.url,
);
export const OUTPUT_PATH = new URL("../public/llms-full.txt", import.meta.url);

const TS_LOADER_FLAG = Symbol.for("dokitool.llmsFullTsLoaderRegistered");
let tsModulesPromise = null;

async function loadTsSsotModules() {
  if (!tsModulesPromise) {
    tsModulesPromise = (async () => {
      if (!globalThis[TS_LOADER_FLAG]) {
        register("../tests/helpers/ts-loader-hooks.mjs", import.meta.url);
        globalThis[TS_LOADER_FLAG] = true;
      }
      const [
        landingEnMod,
        landingZhMod,
        faqMod,
        routesMod,
        extPermsMod,
        extBridgeMod,
        errorGuidanceMod,
      ] = await Promise.all([
        import("../src/seo/platformLandingContent.en.ts"),
        import("../src/seo/platformLandingContent.zh.ts"),
        import("../src/seo/faqData.ts"),
        import("../src/seo/routes.ts"),
        import("../src/core/extensionPermissions.ts"),
        import("../src/core/extensionBridgeContract.ts"),
        import("../src/core/media/errorGuidance.ts"),
      ]);
      return {
        PLATFORM_LANDING_EN: landingEnMod.PLATFORM_LANDING_EN,
        PLATFORM_LANDING_ZH: landingZhMod.PLATFORM_LANDING_ZH,
        FAQ_CONTENT: faqMod.FAQ_CONTENT,
        SITE_ORIGIN: routesMod.SITE_ORIGIN,
        getAllSsgRoutes: routesMod.getAllSsgRoutes,
        EXTENSION_DECLARED_PERMISSIONS: extPermsMod.EXTENSION_DECLARED_PERMISSIONS,
        OFFSCREEN_DOWNLOAD_KINDS: extBridgeMod.OFFSCREEN_DOWNLOAD_KINDS,
        OFFSCREEN_KIND_BRIDGE_MATRIX: extBridgeMod.OFFSCREEN_KIND_BRIDGE_MATRIX,
        KNOWN_EXTENSION_CAPABILITIES: extBridgeMod.KNOWN_EXTENSION_CAPABILITIES,
        describeUnifiedErrorCode: errorGuidanceMod.describeUnifiedErrorCode,
        classifyErrorCategory: errorGuidanceMod.classifyErrorCategory,
      };
    })();
  }
  return tsModulesPromise;
}

function normalizeInline(value) {
  return String(value ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeTableCell(value) {
  return normalizeInline(value).replace(/\|/g, "\\|");
}

function formatPlatformDomains(entry) {
  const seen = new Set();
  const ordered = [];
  const pushAll = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const host = String(item ?? "").trim();
      if (!host || seen.has(host)) continue;
      seen.add(host);
      ordered.push(host);
    }
  };
  if (Array.isArray(entry.display_domains) && entry.display_domains.length > 0) {
    pushAll(entry.display_domains);
  } else {
    pushAll(entry.domains);
    pushAll(entry.exact_domains);
  }
  return ordered;
}

function extractAgentVersion(securitySrc) {
  const match = securitySrc.match(/^AGENT_VERSION(?:\s*:\s*str)?\s*=\s*["'](\d+\.\d+\.\d+)["']/m);
  if (!match) {
    throw new Error("Unable to extract AGENT_VERSION from tools/dokitool-agent/security.py");
  }
  return match[1];
}

function extractMcpProtocolVersions(mcpSrc) {
  const blockMatch = mcpSrc.match(
    /SUPPORTED_MCP_PROTOCOL_VERSIONS[^=]*=\s*\(([\s\S]*?)\)/,
  );
  if (!blockMatch) {
    throw new Error("Unable to extract SUPPORTED_MCP_PROTOCOL_VERSIONS from mcp_server.py");
  }
  const versions = [...blockMatch[1].matchAll(/["'](\d{4}-\d{2}-\d{2})["']/g)].map(
    (m) => m[1],
  );
  if (versions.length === 0) {
    throw new Error("SUPPORTED_MCP_PROTOCOL_VERSIONS extracted 0 protocol versions");
  }
  return versions;
}

function extractCliSubcommands(cliSrc) {
  const seen = new Set();
  const commands = [];
  const re = /add_parser\(\s*["']([a-z0-9-]+)["']/g;
  for (const match of cliSrc.matchAll(re)) {
    const cmd = match[1];
    if (!seen.has(cmd)) {
      seen.add(cmd);
      commands.push(cmd);
    }
  }
  if (commands.length === 0) {
    throw new Error("Unable to extract CLI subcommands from tools/dokitool-agent/cli.py");
  }
  return commands;
}

function extractMcpTools(mcpSrc) {
  const readOnlyIdx = mcpSrc.indexOf("_READ_ONLY_TOOLS");
  const downloadIdx = mcpSrc.indexOf("_DOWNLOAD_TOOL");
  if (readOnlyIdx < 0 || downloadIdx < 0 || downloadIdx <= readOnlyIdx) {
    throw new Error("Unable to locate _READ_ONLY_TOOLS and _DOWNLOAD_TOOL sections in mcp_server.py");
  }
  const seen = new Set();
  const tools = [];
  const re = /"name"\s*:\s*"(dokitool_[a-z0-9_]+)"/g;
  for (const match of mcpSrc.matchAll(re)) {
    const name = match[1];
    if (seen.has(name)) continue;
    seen.add(name);
    const mode =
      match.index >= readOnlyIdx && match.index < downloadIdx
        ? "read-only (default)"
        : "opt-in write (`--allow-write --output-dir`)";
    tools.push({ name, mode });
  }
  if (tools.length === 0) {
    throw new Error("Unable to extract MCP tools from tools/dokitool-agent/mcp_server.py");
  }
  return tools;
}

const CLI_COMMAND_SUMMARIES = Object.freeze({
  platforms: "List enabled platforms and capability flags on the target DokiTool instance (read-only).",
  inspect:
    "Context-bounded media perception digest returning title, author, publish time, description/caption, statistics, subtitle catalog, and honest `asr_audio_candidate` with zero raw signed CDN URLs (read-only).",
  parse:
    "Full normalized Unified-v1 parse payload with optional `--item-offset` / `--item-limit` pagination and `--resolve-item` deferred lookup (read-only).",
  triage:
    "Clean, deduplicate, and triage bounded URL batches with per-item failure isolation and HTTP `401` queue abort (`0`=ok, `4`=partial, `1`=all failed, `3`=auth error; read-only).",
  subtitles:
    "Discover and extract public subtitle tracks (VTT/SRT/TTML/SRV3/`json3`) with `[MM:SS]` timestamped output, time-window slicing (`--start-sec`/`--end-sec`), character pagination, and `403/410` auto-refresh (read-only by default; file writes require `--allow-write --output-dir`).",
  download:
    "Explicit opt-in direct CDN media download (`--all-items`, `--item-ids`, `--attachment-id`, concurrent Range/VOD HLS, default no-clobber, anti-SSRF IP pinning; requires `--allow-write --output-dir`, optional `--allow-ffmpeg` for mux).",
  bundle:
    "Explicit opt-in single-parse multimodal raw-material bundle (`manifest.json`, media, subtitles, optional `--allow-ffmpeg` scene-cut keyframes and 16 kHz mono PCM WAV ASR audio; requires `--allow-write --output-dir`).",
  "verify-auth":
    "Zero-plaintext Bearer token least-privilege isolation audit (`agent` / `friend` / `owner` role & platform scope check without printing secrets).",
  mcp:
    "Start the JSON-RPC 2.0 stdio MCP server (100% read-only by default; fails closed without `DOKITOOL_API_TOKEN` against hosted `snap.dokitool.com`).",
});

const MCP_TOOL_SUMMARIES = Object.freeze({
  dokitool_list_platforms:
    "List enabled platforms and declared capabilities on the target DokiTool instance.",
  dokitool_inspect_media:
    "Recommended first-step media digest: bounded metadata, caption/description, stats, subtitle catalog, and honest `asr_audio_candidate` with zero raw signed CDN URLs.",
  dokitool_parse_media:
    "Normalized Unified-v1 parse payload with optional `resolve_item_id`, `item_offset`, and `item_limit` pagination.",
  dokitool_extract_subtitles:
    "Fetch public subtitle tracks (5 MiB/track cap, zero-Cookie, anti-SSRF) with `start_sec`/`end_sec` slicing, `format='timestamped'` `[MM:SS]` anchors, and `offset_chars`/`max_chars` pagination.",
  dokitool_triage_urls:
    "Clean, deduplicate, and triage up to 10 share URLs/snippets with bounded concurrency, per-URL isolation, and HTTP `401` queue cancellation.",
  dokitool_download_media:
    "Download single item, bounded multi-item post (`all_items`/`item_ids`), or standalone audio attachment (`attachment_id`) into the jailed `--output-dir` (no-clobber default; `mux_with_ffmpeg` also requires `--allow-ffmpeg`).",
  dokitool_build_bundle:
    "Build a SHA-256-indexed local multimodal bundle in one parse inside the jailed `--output-dir` (`extract_keyframes`, `prepare_asr_audio`, and `mux_with_ffmpeg` additionally require `--allow-ffmpeg`).",
});

function formatPlatformDisplayLabel(enName, zhName) {
  const en = normalizeInline(enName);
  const zh = normalizeInline(zhName);
  if (!zh || en.toLowerCase() === zh.toLowerCase() || en.toLowerCase().startsWith(`${zh.toLowerCase()} (`)) {
    return en;
  }
  return `${en} (${zh})`;
}

function formatDeliveryModeLabel(mode) {
  switch (mode) {
    case "pure-web":
      return "Pure Web Ready (`pure-web`)";
    case "web-and-extension":
      return "Web + Chrome MV3 Extension (`web-and-extension`)";
    case "extension-required":
      return "Desktop Chrome MV3 Extension Required (`extension-required`)";
    default:
      return String(mode);
  }
}

export async function renderLlmsFullText() {
  const [
    tsSsot,
    productVersionRaw,
    platformsRaw,
    extMetaRaw,
    unifiedSchemaRaw,
    agentSecuritySrc,
    agentCliSrc,
    agentMcpSrc,
  ] = await Promise.all([
    loadTsSsotModules(),
    readFile(PRODUCT_VERSION_PATH, "utf8"),
    readFile(PLATFORMS_PATH, "utf8"),
    readFile(EXT_META_PATH, "utf8"),
    readFile(UNIFIED_SCHEMA_PATH, "utf8"),
    readFile(AGENT_SECURITY_PATH, "utf8"),
    readFile(AGENT_CLI_PATH, "utf8"),
    readFile(AGENT_MCP_PATH, "utf8"),
  ]);

  const {
    PLATFORM_LANDING_EN,
    PLATFORM_LANDING_ZH,
    FAQ_CONTENT,
    SITE_ORIGIN,
    getAllSsgRoutes,
    EXTENSION_DECLARED_PERMISSIONS,
    OFFSCREEN_DOWNLOAD_KINDS,
    OFFSCREEN_KIND_BRIDGE_MATRIX,
    KNOWN_EXTENSION_CAPABILITIES,
    describeUnifiedErrorCode,
    classifyErrorCategory,
  } = tsSsot;

  const productVersion = productVersionRaw.trim();
  if (!/^\d+\.\d+\.\d+$/.test(productVersion)) {
    throw new Error(`Invalid root VERSION semver: ${JSON.stringify(productVersionRaw)}`);
  }
  const platforms = JSON.parse(platformsRaw);
  const extMeta = JSON.parse(extMetaRaw);
  const unifiedSchema = JSON.parse(unifiedSchemaRaw);
  const apiErrorCodes = unifiedSchema?.$defs?.APIError?.properties?.code?.enum;

  if (!Array.isArray(platforms) || platforms.length === 0) {
    throw new Error("backend/config/platforms.json must be a non-empty array");
  }
  if (!extMeta?.version || !extMeta?.extensionId) {
    throw new Error("frontend/src/core/extensionReleaseMeta.json missing version or extensionId");
  }
  if (!Array.isArray(apiErrorCodes) || apiErrorCodes.length === 0) {
    throw new Error("unified-v1.schema.json missing $defs.APIError.properties.code.enum");
  }

  const agentVersion = extractAgentVersion(agentSecuritySrc);
  const mcpProtocolVersions = extractMcpProtocolVersions(agentMcpSrc);
  const cliCommands = extractCliSubcommands(agentCliSrc);
  const mcpTools = extractMcpTools(agentMcpSrc);
  const ssgRoutes = getAllSsgRoutes();

  const lines = [];
  const push = (...entries) => lines.push(...entries);

  push(
    "# DokiTool — Complete Product Capability Reference & Authorized Integration Guide",
    "",
    `> Deterministic SSOT-generated reference for DokiTool \`v${productVersion}\` (Chinese Home: ${SITE_ORIGIN}/ | English Home: ${SITE_ORIGIN}/en/ | Compact Index: ${SITE_ORIGIN}/llms.txt).`,
    "> Positioning: Managed hosted product capability manual plus authorized Bearer-token Agent CLI / Stdio MCP integration reference.",
    "",
    "## 1. Hosted Service Usage Boundary & Non-Free-API Notice",
    "",
    `- **Interactive Hosted Site**: \`${SITE_ORIGIN}\` is operated as a managed interactive Web and official Chrome MV3 Extension service protected by per-IP anonymous admission rate limits, bounded concurrency, and anti-abuse guardrails.`,
    "- **Not a Free Keyless Public REST API**: Do NOT target `https://snap.dokitool.com` with unauthenticated third-party scripts, automated crawlers, or bulk scraping jobs.",
    "- **Authorized Bearer-Token Automation**: All automated API integrations, Agent CLI commands, and MCP server sessions MUST authenticate with an explicitly issued Bearer key (`Authorization: Bearer <DOKITOOL_API_TOKEN>`, supplied via environment variables only — never in URL query parameters). Examples throughout this manual use the placeholder origin `https://snap.example.com`.",
    "- **OpenAPI Specification Boundary**: The machine-readable OpenAPI 3.1.0 contract (`docs/openapi.json`) and `unified-v1` JSON Schema are maintained for authorized operators and integration partners; `/openapi.json` is intentionally not mounted on public static routes.",
    "",
    "## 2. Architecture, Privacy & Honesty Principles",
    "",
    "- **Zero Server Media Proxying & Zero Media Storage (Browser-Direct CDN Downloads)**: The DokiTool backend performs share-link parsing and Unified JSON Contract v1.0 normalization only. Media bytes are fetched directly from upstream platform CDNs by the user's browser or the official Chrome MV3 extension, with zero server media storage.",
    "- **Zero Cookies & No Registration/Login (无 Cookie、免注册、免登录)**: DokiTool never requires account registration or platform login, and never reads, collects, or forwards browser site cookies.",
    "- **Optional In-App Issue Feedback (30-Day Auto-Purge)**: Voluntary reports submitted via the in-app feedback modal (`POST /api/feedback`) and optional screenshots (JPG/PNG/WebP `<= 5 MB`, EXIF/XMP/ICC metadata stripped automatically, never exposed as public static files) are retained solely for troubleshooting and automatically deleted after 30 days.",
    "- **Public Content Only & Honest Quality Reporting**: Only publicly accessible share links are supported (private, friends-only, paywalled, DRM-protected, and age-restricted content are rejected honestly). Available variants reflect authentic streams published by upstream platforms with zero fabricated or upscaled resolution claims.",
    "- **Anti-SSRF & Security Boundaries**: Backend parsers and the authorized `dokitool-agent` CLI enforce public-host validation, secondary DNS verification, and public IP pinning to block loopback, private, link-local, and internal network targets.",
    "- **Web Batch Parsing (`/batch/` & `/en/batch/`)**: Supports up to 8 share links per batch with automatic wrapped-URL healing, canonical deduplication, sequential single-concurrency client pacing (mirroring backend admission pools with cache-hit token refund), per-item status/retry/filtering, one-click link export (URLs / Markdown / aria2 / TXT / JSON), and official Chrome MV3 extension handoff.",
    "- **Optional Tier-2 Long-Tail Public Sites**: When the service enables `DOKITOOL_YTDLP_GENERIC_ENABLED` and `platform=all` (or omits `platform`), `GET /api/parse` also supports named `yt-dlp` extractors for public third-party media links while keeping blind generic scraping disabled.",
    "",
    `## 3. Canonical Multilingual Web Routes (${ssgRoutes.length} Pre-Rendered Routes)`,
    "",
    "| Route Kind | Chinese (`zh-CN`) | English (`en`) |",
    "| --- | --- | --- |",
  );

  // Pair ZH and EN routes deterministically in SSG order
  for (let i = 0; i < ssgRoutes.length; i += 2) {
    const zhRoute = ssgRoutes[i];
    const enRoute = ssgRoutes[i + 1];
    if (!zhRoute || !enRoute) {
      throw new Error("Expected paired zh-CN and en routes from getAllSsgRoutes()");
    }
    const label =
      zhRoute.kind === "platform"
        ? `Platform: \`${zhRoute.platformId}\``
        : zhRoute.kind === "extension"
          ? "Chrome MV3 Extension Guide"
          : zhRoute.kind === "batch"
            ? "Web Batch Parser (Up to 8 Links)"
            : "Homepage";
    push(`| ${label} | ${SITE_ORIGIN}${zhRoute.path} | ${SITE_ORIGIN}${enRoute.path} |`);
  }

  push(
    "",
    `## 4. Core Platforms Matrix (${platforms.length} Core Platforms)`,
    "",
    "All entries below are generated directly from `backend/config/platforms.json` and the bilingual landing SSOT modules.",
    "",
    "| Platform ID | Name (EN / ZH) | Delivery Mode | Max Quality | Capabilities | Domains | Landing Pages |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );

  for (const entry of platforms) {
    const en = PLATFORM_LANDING_EN[entry.id];
    const zh = PLATFORM_LANDING_ZH[entry.id];
    if (!en || !zh) {
      throw new Error(`Missing bilingual landing SSOT content for core platform ${entry.id}`);
    }
    const domains = formatPlatformDomains(entry);
    const domainSummary =
      domains.length > 4
        ? `${domains.slice(0, 4).join(", ")} (+${domains.length - 4} regional)`
        : domains.join(", ");
    const displayLabel = formatPlatformDisplayLabel(en.displayName, entry.name);
    push(
      `| \`${entry.id}\` | ${escapeTableCell(displayLabel)} | \`${en.deliveryMode}\` | ${escapeTableCell(en.maxQualityBadge)} | ${entry.capabilities.map((c) => `\`${c}\``).join(", ")} | ${escapeTableCell(domainSummary)} | [ZH](${SITE_ORIGIN}/${entry.id}/) · [EN](${SITE_ORIGIN}/en/${entry.id}/) |`,
    );
  }

  push("", "### Platform-by-Platform Capability & Boundary Details", "");

  for (const entry of platforms) {
    const en = PLATFORM_LANDING_EN[entry.id];
    const zh = PLATFORM_LANDING_ZH[entry.id];
    const domains = formatPlatformDomains(entry);
    const displayLabel = formatPlatformDisplayLabel(en.displayName, entry.name);

    push(
      `#### ${displayLabel} — \`${entry.id}\``,
      "",
      `- **Pages**: ${SITE_ORIGIN}/${entry.id}/ (\`zh-CN\`) | ${SITE_ORIGIN}/en/${entry.id}/ (\`en\`)`,
      `- **Delivery Mode**: ${formatDeliveryModeLabel(en.deliveryMode)} — ${normalizeInline(en.deliveryBadge)} (${normalizeInline(zh.deliveryBadge)})`,
      `- **Max Quality & Media Types**: ${normalizeInline(en.maxQualityBadge)} | ${normalizeInline(en.mediaTypesLabel)}`,
      `- **Supported Domains**: ${domains.map((d) => `\`${d}\``).join(", ")} — ${normalizeInline(en.supportedDomainsNote)}`,
      `- **Highlights**:`,
    );
    for (const h of en.highlights) {
      push(`  - **${normalizeInline(h.title)}**: ${normalizeInline(h.detail)}`);
    }
    push(
      `- **Honest Limits (EN)**: ${normalizeInline(en.honestLimits)}`,
      `- **诚实边界 (ZH)**: ${normalizeInline(zh.honestLimits)}`,
      "",
    );
  }

  push(
    `## 5. Official Chrome MV3 Extension (\`v${extMeta.version}\`)`,
    "",
    `- **Current Version**: \`v${extMeta.version}\` (single source of truth: \`frontend/src/core/extensionReleaseMeta.json\`)`,
    `- **Fixed Extension ID**: \`${extMeta.extensionId}\` (stable Web-to-Extension handshake and 2-step unpacked overwrite upgrade)`,
    `- **Download & Integrity Checksum**: ${SITE_ORIGIN}/helper/dokitool-chrome-extension.zip (HTTPS ZIP SHA-256 download-integrity metadata published at \`${SITE_ORIGIN}/helper/extension-version.json\`, alongside direct unpacked \`manifest.json\` inspection; desktop guide at ${SITE_ORIGIN}/extension/ and ${SITE_ORIGIN}/en/extension/)`,
    `- **Zero-Privilege-Creep Boundaries**: Zero \`<all_urls>\` host wildcards, zero \`content_scripts\` injection, zero user cookies (\`cookies\`, \`webRequest\`, \`scripting\`, \`debugger\`, \`browsingData\`, \`history\`, and \`webNavigation\` are strictly forbidden), and a local ${platforms.length}-platform privacy firewall for optional active-tab sync.`,
    "- **Local Lossless Processing**: Runs isolated Offscreen OPFS + Mediabunny stream-copy muxing (no re-encoding; AV1 MP4 `av1C` patching for native Apple QuickTime/iOS playback), whitelisted adaptive HLS lossless MP4 remuxing (Pinterest `v1.pinimg.com` & X `video.twimg.com`, AES-128 supported, DRM rejected), pure-client VTT/SRT single & bilingual subtitle export (5 MiB track cap), multi-part background queue, right-click selected-text parsing, and sanitized persisted task history.",
    "",
    `### Declared Minimal Permissions (${EXTENSION_DECLARED_PERMISSIONS.length} Permissions)`,
    "",
    "| Permission | Purpose (EN) | 用途说明 (ZH) |",
    "| --- | --- | --- |",
  );

  for (const perm of EXTENSION_DECLARED_PERMISSIONS) {
    push(
      `| \`${perm.name}\` | ${escapeTableCell(perm.purposeEn)} | ${escapeTableCell(perm.purposeZh)} |`,
    );
  }

  push(
    "",
    "### Offscreen Download Engines & Web Bridge Capabilities",
    "",
    `- **Advertised Handshake Capabilities**: ${KNOWN_EXTENSION_CAPABILITIES.map((c) => `\`${c}\``).join(", ")}`,
    "",
    "| Offscreen Engine Kind | Web Bridge Enqueue Kind | Required Capability | Execution Channel / Scope |",
    "| --- | --- | --- | --- |",
  );

  for (const kind of OFFSCREEN_DOWNLOAD_KINDS) {
    const policy = OFFSCREEN_KIND_BRIDGE_MATRIX[kind];
    if (policy.bridged) {
      push(
        `| \`${kind}\` | \`${policy.webEnqueueKind}\` | \`${policy.requiredCapability}\` | \`${policy.executionChannel}\` |`,
      );
    } else {
      push(
        `| \`${kind}\` | Not web-bridged | Extension side panel only | \`${policy.reason}\` |`,
      );
    }
  }

  push(
    "",
    "## 6. Frequently Asked Questions (Site-Wide FAQ)",
    "",
    "### English FAQ",
    "",
  );
  for (const item of FAQ_CONTENT.en.faqs) {
    push(`- **${normalizeInline(item.q)}**`, `  ${normalizeInline(item.a)}`);
  }

  push("", "### 中文常见问题", "");
  for (const item of FAQ_CONTENT["zh-CN"].faqs) {
    push(`- **${normalizeInline(item.q)}**`, `  ${normalizeInline(item.a)}`);
  }

  push(
    "",
    "## 7. Unified JSON Contract v1.0 & Complete Error Code Reference",
    "",
    "All Unified JSON Contract v1.0 endpoints require `schema_version=1.0`, return `application/json; charset=utf-8` with `Cache-Control: no-store`, and enforce explicit role/rate-limit admission policies.",
    "",
    "> **Placeholder Origin Notice**: The examples below use placeholder origin `https://snap.example.com` with `Authorization: Bearer <DOKITOOL_API_TOKEN>`. Do not run automated scripts without authorization against `https://snap.dokitool.com`.",
    "",
    "### Core Endpoints (Hosted & Authorized Usage)",
    "",
    "- `GET https://snap.example.com/api/platforms?schema_version=1.0` — List enabled platforms and capability flags.",
    "- `GET https://snap.example.com/api/parse?schema_version=1.0&url=<encoded_url>` — Parse a share URL or share text into unified media items, variants, attachments (subtitles/audio), and direct CDN sources (optional `platform`, `debug=1`).",
    "- `GET https://snap.example.com/api/resolve?schema_version=1.0&url=<encoded_url>&item_id=<id>` — Resolve deferred media items on demand (such as Bilibili multi-part episodes).",
    "- `POST https://snap.example.com/api/youtube/finalize?schema_version=1.0` & `POST https://snap.example.com/api/tiktok/finalize?schema_version=1.0` — Client cooperative finalize endpoints (used by the official Chrome MV3 extension and Bearer-authenticated `dokitool-agent` CLI / MCP).",
    "- `POST https://snap.example.com/api/feedback?schema_version=1.0` — Interactive Web in-app issue feedback submission (`multipart/form-data`, optional EXIF-stripped JPG/PNG/WebP screenshot `<= 5 MB`, isolated anti-spam budget, 30-day automatic cleanup).",
    "- `GET https://snap.example.com/api/stats`, `GET https://snap.example.com/api/monitor/patrol`, `GET https://snap.example.com/api/monitor/feedback`, and `GET https://snap.example.com/api/monitor/feedback/screenshot` — Strictly `owner`-role Bearer-authenticated read-only monitoring endpoints backing the `noindex` `/monitor` dashboard.",
    "",
    "```bash",
    "# Example authenticated parse call using an authorized Bearer token (placeholder origin)",
    'curl -sS -H "Authorization: Bearer <DOKITOOL_API_TOKEN>" \\',
    '  "https://snap.example.com/api/parse?schema_version=1.0&url=https%3A%2F%2Fexample.com%2Fvideo%2F123"',
    "```",
    "",
    `### Unified-v1 Error Codes (${apiErrorCodes.length} Frozen Contract Codes)`,
    "",
    "| Error Code | Category | Meaning (EN) | 含义 (ZH) |",
    "| --- | --- | --- | --- |",
  );

  for (const code of apiErrorCodes) {
    const category = classifyErrorCategory({ code });
    const labelEn = describeUnifiedErrorCode(code, "en");
    const labelZh = describeUnifiedErrorCode(code, "zh-CN");
    push(
      `| \`${code}\` | \`${category}\` | ${escapeTableCell(labelEn)} | ${escapeTableCell(labelZh)} |`,
    );
  }

  push(
    "",
    `## 8. Authorized \`dokitool-agent\` CLI / Stdio MCP Architecture (\`v${agentVersion}\`)`,
    "",
    `- **Availability & Runtime**: Zero-dependency Python 3.9+ stdlib client \`dokitool-agent\` (\`v${agentVersion}\`) maintained for authorized operators and Bearer-authenticated environments (not publicly distributed on PyPI or public wheel endpoints).`,
    `- **MCP Protocol Family**: JSON-RPC 2.0 over stdio supporting handshake-based \`initialize\` protocol versions ${mcpProtocolVersions.map((v) => `\`${v}\``).join(", ")} (stateless \`2026-07-28\` \`server/discover\` returns \`-32601\`).`,
    "- **Mandatory Security Guardrails**:",
    "  - **Env-Only Authentication**: Supply `DOKITOOL_API_TOKEN` via environment variables; passing `--token` / `-t` on CLI `argv` is rejected (exit code `2`) to prevent shell-history and `ps` exposure.",
    "  - **Fail-Closed Hosted MCP Guard**: Starting `dokitool-agent mcp` against hosted `snap.dokitool.com` without `DOKITOOL_API_TOKEN` fails closed (`rc=2`) to protect the interactive anonymous human pool.",
    "  - **Read-Only by Default**: `platforms`, `inspect`, `parse`, `triage`, `subtitles` (without `--allow-write`), and default `mcp` perform zero file writes and zero subprocess launches. Any local write requires BOTH `--allow-write` and a jailed `--output-dir`; local `ffmpeg` execution additionally requires `--allow-ffmpeg`.",
    "  - **Direct Anti-SSRF & Opt-In HTTP Proxy Boundary**: Validates every media, subtitle, cooperative upstream, and redirect hop URL against protocol-level anti-SSRF rules (no private/loopback/internal/Fake-IP literals, standard ports `{80,443}`, zero `https -> http` downgrade, zero cookies, 5 MiB subtitle cap). Direct connections pin validated public IPs while preserving `Host` and TLS SNI; when opt-in HTTP proxies (`HTTP_PROXY`/`HTTPS_PROXY` or HTTP-form `ALL_PROXY`, `http://host:port`) are set without `--no-proxy`, remote DNS is delegated to the configured proxy (unsupported `socks5://` fails closed with `SecurityError`).",
    "  - **Client-Egress Cooperative Parsing (YouTube & TikTok)**: Bearer-authenticated CLI/MCP sessions (`--client-parse auto`, strict `--client-parse only`, or server-only `--client-parse off` / `DOKITOOL_AGENT_CLIENT_PARSE=off`, unoverridable from MCP tool arguments) run zero-cookie client-egress cooperative parsing via a minimal host allowlist (`https://www.youtube.com` `/sw.js_data`, `/oembed`, `/youtubei/v1/player` and `https://{www,vm,vt,m}.tiktok.com` / `https://tiktok.com`, never leaking Bearer tokens or cookies, with singleflight cold-start coalescing for YouTube `context`/`visitorData`). Local/residential IPs support YouTube (subtitles, audio/bundle, `googlevideo.com` `met` readiness, opt-in `--allow-ffmpeg` muxing) and TikTok (shortlinks, Video & Photo Mode, `Referer` direct download) without Chrome; in `auto` mode, restricted cloud/regional egress hitting `CLIENT_EGRESS_BLOCKED` / `CLIENT_EGRESS_UNREACHABLE` performs at most one bounded server `/api/parse` fallback per platform per 60 s window and preserves the original `CLIENT_EGRESS_*` (`egress_scope: \"client_egress\"`) error when the server is also restricted — configure an opt-in HTTP proxy, bridge to a local MCP instance, or set `--client-parse only|off` (no hosted server proxy is promised).",
    "",
    `### Agent CLI Subcommands (${cliCommands.length} Commands)`,
    "",
    "| Subcommand | Summary |",
    "| --- | --- |",
  );

  for (const cmd of cliCommands) {
    const desc = CLI_COMMAND_SUMMARIES[cmd];
    if (!desc) {
      throw new Error(`Missing CLI_COMMAND_SUMMARIES entry for tools/dokitool-agent/cli.py subcommand ${cmd}`);
    }
    push(`| \`${cmd}\` | ${escapeTableCell(desc)} |`);
  }

  push(
    "",
    `### Stdio MCP Tools (${mcpTools.length} Tools)`,
    "",
    "| MCP Tool | Mode | Purpose |",
    "| --- | --- | --- |",
  );

  for (const tool of mcpTools) {
    const desc = MCP_TOOL_SUMMARIES[tool.name];
    if (!desc) {
      throw new Error(`Missing MCP_TOOL_SUMMARIES entry for tools/dokitool-agent/mcp_server.py tool ${tool.name}`);
    }
    push(`| \`${tool.name}\` | ${tool.mode} | ${escapeTableCell(desc)} |`);
  }

  push(
    "",
    "### Authorized CLI & Read-Only MCP Example Configuration",
    "",
    "```bash",
    'export DOKITOOL_API_BASE="https://snap.example.com"',
    'export DOKITOOL_API_TOKEN="<DOKITOOL_API_TOKEN>"',
    "",
    "# High-density media digest (zero raw signed CDN URLs)",
    'dokitool-agent inspect "https://example.com/video/123" --format text',
    "",
    "# Windowed timestamped subtitle extraction (read-only)",
    'dokitool-agent subtitles "https://example.com/video/123" --lang zh,en --sub-format timestamped --start-sec 0 --end-sec 300 --format text',
    "```",
    "",
    "```json",
    "{",
    '  "mcpServers": {',
    '    "dokitool": {',
    '      "command": "dokitool-agent",',
    '      "args": ["mcp"],',
    '      "env": {',
    '        "DOKITOOL_API_BASE": "https://snap.example.com",',
    '        "DOKITOOL_API_TOKEN": "<DOKITOOL_API_TOKEN>"',
    "      }",
    "    }",
    "  }",
    "}",
    "```",
    "",
    "## 9. Operational Monitoring",
    "",
    `- \`${SITE_ORIGIN}/monitor\` is a strictly read-only operational dashboard (\`noindex, nofollow, noarchive\`, zero \`/monitor\` write controls) backed by \`GET /api/stats\`, \`GET /api/monitor/patrol\`, \`GET /api/monitor/feedback\`, and \`GET /api/monitor/feedback/screenshot\`, all requiring an \`owner\`-role Bearer token.`,
    "",
  );

  return lines.join("\n");
}

export async function checkLlmsFullSnapshot(outputPath = OUTPUT_PATH) {
  const expected = await renderLlmsFullText();
  let current;
  try {
    current = await readFile(outputPath, "utf8");
  } catch (err) {
    return {
      ok: false,
      reason: `missing generated llms-full.txt at ${outputPath instanceof URL ? fileURLToPath(outputPath) : outputPath}: ${err.message}`,
      expected,
    };
  }
  if (current !== expected) {
    return {
      ok: false,
      reason:
        "frontend/public/llms-full.txt is out of date with repo SSOT sources; run `node frontend/scripts/generate-llms-full.mjs`",
      expected,
    };
  }
  return { ok: true, expected };
}

async function main(argv = process.argv.slice(2)) {
  const unknownArgs = argv.filter((arg) => arg !== "--check");
  if (unknownArgs.length > 0) {
    console.error(
      `Unknown argument(s): ${unknownArgs.join(", ")}. Usage: node frontend/scripts/generate-llms-full.mjs [--check]`,
    );
    process.exit(1);
  }
  const checkOnly = argv.includes("--check");
  if (checkOnly) {
    const result = await checkLlmsFullSnapshot();
    if (!result.ok) {
      console.error(`llms-full check FAILED: ${result.reason}`);
      process.exit(1);
    }
    const bytes = Buffer.byteLength(result.expected, "utf8");
    console.log(`llms-full check PASSED (${bytes} bytes, deterministic SSOT match)`);
    return;
  }

  const rendered = await renderLlmsFullText();
  await writeFile(OUTPUT_PATH, rendered, "utf8");
  const bytes = Buffer.byteLength(rendered, "utf8");
  const relPath = path.relative(fileURLToPath(REPO_ROOT_URL), fileURLToPath(OUTPUT_PATH));
  console.log(`Generated ${relPath} (${bytes} bytes)`);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  await main();
}
