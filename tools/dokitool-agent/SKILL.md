---
name: dokitool-agent
description: Zero-dependency DokiTool Agent CLI and default read-only stdio MCP server for context-efficient media inspection, Unified-v1 subtitle windowing/extraction (manual/auto track_kind), controlled batch triage, and explicit opt-in local downloads.
---

# DokiTool Agent Skill (`tools/dokitool-agent`)

Use this skill whenever an AI agent or automation script needs to inspect supported platforms, obtain a context-bounded media digest (caption/description, publish time, stats, ASR audio candidates, paginated items), triage a batch of share links, extract windowed/timestamped public subtitles directly on the client, or optionally download media into a jailed output directory.

## Security Guardrails (Mandatory)

1. **Env-only authentication (NEVER pass `--token` or `-t`)**:
   - Configure `DOKITOOL_API_TOKEN` (preferred) or `DOKITOOL_OWNER_TOKEN` in the process environment.
   - Passing `--token` or `-t` on the command line is rejected with exit code `2` so secrets never leak via process `argv`/`ps` or shell history.
   - Never print tokens, `Authorization` headers, or signed CDN query strings into logs, issues, or tool outputs.
2. **Hosted MCP token guard**:
   - Running `mcp` against the official public hosted hostnames (`snap.dokitool.com` / `www.snap.dokitool.com`) without `DOKITOOL_API_TOKEN` fails closed (`rc=2`) so automated MCP sessions do not crowd the shared anonymous human pool. Set `DOKITOOL_API_TOKEN`, point `--api-base` to a self-hosted instance, or pass `--allow-anonymous` explicitly (custom reverse proxies are outside this hostname check, and `--allow-anonymous` remains subject to server-side anonymous rate limits without auto-throttling batch tools).
   - MCP protocol scope: implements the handshake-based legacy `initialize` protocol family (`2024-11-05` through `2025-11-25`; stateless `2026-07-28` `server/discover` is not yet implemented and returns `-32601`).
3. **Read-only by default**:
   - CLI `platforms`, `inspect`, `parse`, `triage`, and `subtitles` (without `--allow-write`) and MCP server `mcp` perform zero local file writes and zero subprocess executions.
   - Local file writing (`download`, `bundle`, or `subtitles --allow-write`) ALWAYS requires BOTH `--allow-write` and `--output-dir <dir>` (all writes are canonicalized and strictly jailed inside `--output-dir`; `..`, absolute paths, and symlinks are rejected).
   - **File-lock concurrency boundary**: On POSIX (macOS/Linux), concurrent writes to the same target path serialize via per-path `fcntl.flock` + in-process `RLock` (`DOKITOOL_AGENT_LOCK_TIMEOUT`, default 30s). On **Windows** (no `fcntl`), locking is **in-process thread serialization only** with no cross-OS-process mutual exclusion — avoid launching parallel Windows CLI/MCP processes writing the same `--filename` / `--output-dir`.
   - Local `ffmpeg` muxing for `mux` delivery variants (and optional keyframe/WAV preparation in `bundle`) requires explicit `--allow-ffmpeg` in addition to `--allow-write --output-dir <dir>`.
4. **Zero-Cookie, zero server media proxying, secondary anti-SSRF & proxy boundary**:
   - Subtitles and media are fetched directly from CDN/timedtext URLs with zero `Cookie` storage/transmission and a hard `5 MiB` cap per subtitle track.
   - Every media, subtitle, and HTTP redirect hop URL is validated client-side against private/loopback/link-local/CGNAT/internal targets and DNS resolution. In direct mode (or with `--no-proxy`), the transport pins the connection to the validated public IP while preserving `Host` and TLS SNI (`server_hostname`).
   - **Proxy trust boundary**: when `HTTP_PROXY` / `HTTPS_PROXY` is configured in the environment and `--no-proxy` is NOT passed, outbound routing and remote DNS resolution are trusted to the user-configured proxy server. Pass `--no-proxy` on any subcommand to force direct IP-pinned connections.
   - `Referer: https://www.bilibili.com/` is sent only to narrow Bilibili CDN hosts, `Referer: https://www.tiktok.com/` only to narrow HTTPS cookie-free TikTok CDN subdomains, and `Referer: https://weibo.com/` only to narrow HTTPS Weibo CDN subdomains (`*.weibocdn.com`, `*.sinaimg.cn`); zero `Referer` is sent elsewhere.

## Platform Notes

- **Subtitles**: Uses Unified-v1 `data.attachments[role="subtitle"]` with `track_kind: "manual" | "auto"` (YouTube & `ytengine` public captions), with bounded `1×` `403/410` auto-refresh preserving semantic track identity (`language` + `track_kind`) and invalidating stale MCP parse cache on refresh. Bilibili AI/CC subtitles require login cookies and are intentionally unsupported under the zero-Cookie rule; bilingual timeline merging is exclusive to the Chrome MV3 Extension SidePanel.
- **No-subtitle short videos**: Douyin, Xiaohongshu, Kuaishou, Weibo, and X typically lack public subtitle tracks. Use `inspect` / `dokitool_inspect_media` first to read `description` (note copy / caption / tweet text) and check `asr_audio_candidate`: candidates with `actionable_via_download_tool=true` (`source` = `audio_variant` / `smallest_progressive_video` with `consumption_mode="download_variant"`, or direct `file` `audio_attachment` with `consumption_mode="download_attachment"`, all carrying ready-to-use `download_args`) can be passed directly to `dokitool_download_media` (passing `attachment_id`, never `variant_id`, for `audio_attachment`); non-`file` (`hls`/`segments`) `audio_attachment` candidates remain honestly tagged `consumption_mode="discovery_only"`.
- **YouTube**: Standard web/extension flows use the browser YouTube Helper; on instances without `DOKITOOL_YTDLP_YOUTUBE_ENABLED`, `/api/parse` returns HTTP `503 SERVICE_NOT_CONFIGURED`.

## Recommended Agent Workflow

1. Start with `dokitool_inspect_media` (or CLI `inspect`) instead of raw `parse` to get caption/description, publish time, duration, stats, subtitle availability, and `asr_audio_candidate` without raw signed CDN URLs or 500-item context bloat.
2. If subtitles exist, call `dokitool_extract_subtitles` with `format="timestamped"` (and `start_sec`/`end_sec` or `offset_chars`/`max_chars` for long videos) so every claim has `[MM:SS]` timestamp provenance.
3. For 2–10 links, call `dokitool_triage_urls` (or CLI `triage`, exit codes `0`=all ok, `4`=partial, `1`=all failed, `3`=auth error) for a deduplicated comparison table with per-URL failure isolation and HTTP `401` queue cancellation (in-flight requests up to `max_workers` may finish before failing closed).
4. Only invoke `dokitool_download_media` or `dokitool_build_bundle` when opt-in write mode is explicitly enabled and local files (e.g., an `actionable_via_download_tool=true` `asr_audio_candidate` using its `download_args`, a requested video variant, or a sanitized single-parse multimodal raw-material bundle) are actually needed. Keep `extract_keyframes`, `prepare_asr_audio`, and `mux_with_ffmpeg` omitted/`false` unless the MCP server was explicitly started with `--allow-ffmpeg`.

## CLI Quick Reference

All commands use Python 3.9+ standard library only (`pip install --no-deps ./tools/dokitool-agent` provides the `dokitool-agent` command, or invoke `python3 tools/dokitool-agent/dokitool_agent.py` directly).

```bash
export DOKITOOL_API_BASE="https://snap.example.com"
export DOKITOOL_API_TOKEN="<your-token-from-secret-store>"

# 1. List enabled platforms
dokitool-agent platforms

# 2. High-density media digest (recommended first step; zero raw signed CDN URLs)
dokitool-agent inspect "https://example.com/video/123" --format text

# 3. Controlled batch triage (up to 20 URLs in CLI)
dokitool-agent triage "https://example.com/v/1" "https://example.com/v/2" --format text

# 4. Full normalized parse view (optional pagination)
dokitool-agent parse "https://example.com/video/123" --item-offset 0 --item-limit 20

# 5. Windowed / timestamped subtitle extraction (read-only)
dokitool-agent subtitles "https://example.com/video/123" --list-only
dokitool-agent subtitles "https://example.com/video/123" \
  --lang zh,en --sub-format timestamped --start-sec 120 --end-sec 300 --anchor-interval 30 --format text

# 6. Explicit opt-in local download (strictly jailed to --output-dir; supports --all-items & --attachment-id)
dokitool-agent download "https://example.com/video/123" \
  --allow-write --output-dir ./downloads --connections 4 --resume --with-subtitles --lang en --sub-format vtt
dokitool-agent download "https://example.com/gallery/456" --allow-write --output-dir ./downloads --all-items
dokitool-agent download "https://example.com/video/123" --allow-write --output-dir ./downloads --attachment-id att-audio-1

# 7. Optional client-side multimodal raw-material bundle (single /api/parse; supports --subtitle-kind {all,manual,auto}, --no-keyframes --prepare-asr-audio compact ASR-only audio selection, and --all-items)
dokitool-agent bundle "https://example.com/video/123" \
  --allow-write --output-dir ./bundles --allow-ffmpeg --subtitle-kind manual --no-keyframes --prepare-asr-audio
dokitool-agent bundle "https://example.com/gallery/456" \
  --allow-write --output-dir ./bundles --all-items --max-bundle-bytes 268435456

# 8. Zero-plaintext Agent Key least-privilege verification (reads DOKITOOL_API_TOKEN from env only)
dokitool-agent verify-auth \
  --expect-role agent --authorized-url "https://example.com/allowed" --forbidden-url "https://example.com/denied" --format text
```

## MCP Server Configuration

### Read-Only Default (Recommended)

Exposes ONLY `dokitool_list_platforms`, `dokitool_inspect_media`, `dokitool_parse_media`, `dokitool_extract_subtitles`, and `dokitool_triage_urls`:

```json
{
  "mcpServers": {
    "dokitool": {
      "command": "dokitool-agent",
      "args": ["mcp"],
      "env": {
        "DOKITOOL_API_BASE": "https://snap.dokitool.com",
        "DOKITOOL_API_TOKEN": "<your-token-from-secret-store>"
      }
    }
  }
}
```

### Repo-Checkout Fallback (No Install)

```json
{
  "mcpServers": {
    "dokitool": {
      "command": "python3",
      "args": ["tools/dokitool-agent/dokitool_agent.py", "mcp"],
      "env": {
        "DOKITOOL_API_BASE": "https://snap.example.com",
        "DOKITOOL_API_TOKEN": "<your-token-from-secret-store>"
      }
    }
  }
}
```

### Explicit Opt-In Write Mode (Optional)

Adds `dokitool_download_media` and `dokitool_build_bundle`, strictly jailed to `--output-dir` (add `"--allow-ffmpeg"` only if local `ffmpeg`/`ffprobe` muxing, scene-cut keyframes, or 16 kHz ASR WAV export is explicitly needed):

```json
{
  "mcpServers": {
    "dokitool": {
      "command": "dokitool-agent",
      "args": [
        "mcp",
        "--allow-write",
        "--output-dir",
        "./downloads"
      ],
      "env": {
        "DOKITOOL_API_BASE": "https://snap.dokitool.com",
        "DOKITOOL_API_TOKEN": "<your-token-from-secret-store>"
      }
    }
  }
}
```
