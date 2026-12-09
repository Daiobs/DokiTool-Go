# `tools/dokitool-agent` — Zero-Dependency CLI & Stdio MCP Server

A self-contained, zero-third-party-dependency Python 3.9+ standard-library toolkit and PEP 517 installable package for interacting with any DokiTool Unified Media v1 (`schema_version=1.0`) API instance:

- **Context-efficient Media Ingestion CLI & MCP**:
  - `inspect` / `dokitool_inspect_media` (recommended first step for LLMs): recovers bounded `title`, `author`, `description`, `published_at`, `tags`, `statistics`, `duration_ms`, subtitle catalog, honest `asr_audio_candidate` (prioritizing directly downloadable `audio_variant` > `smallest_progressive_video` > direct `file` `audio_attachment` with `actionable_via_download_tool=true` and matching `download_args`, while keeping non-`file` `hls`/`segments` attachments honestly tagged `discovery_only`), and paginated items with **zero raw signed CDN URLs** (compressing 540-part Bilibili courses by >98% on the MCP wire).
  - `triage` / `dokitool_triage_urls`: cleans, deduplicates, and triages multi-URL batches with bounded concurrency (`1..3`), per-item error isolation, explicit batch `status` (`ok` / `partial` / `error`; CLI exit codes `0` / `4` / `1`, `3` on auth error), and fail-closed HTTP `401` abort (stops dispatching remaining queued URLs and cancels pending tasks where possible; already in-flight requests up to `max_workers` may finish).
  - `parse` / `dokitool_parse_media`: full normalized Unified-v1 view with optional `item_offset`/`item_limit` pagination and `resolve_item_id`.
  - `subtitles` / `dokitool_extract_subtitles`: discovers and extracts public subtitle tracks (`manual`/`auto`, `<= 5 MiB` per track / `<= 10 MiB` total cap) with time-window slicing (`start_sec`/`end_sec`), compact `[MM:SS]`/`[H:MM:SS]` timestamp anchors (`timestamped`), character pagination (`offset_chars`/`max_chars`), bounded `1×` `403/410` auto-refresh with semantic track identity conservation (`extract_subtitles_with_refresh`, invalidating stale MCP parse cache on refresh), and pure-stdlib VTT/SRT/TTML/SRV3/JSON3 conversion (bilingual timeline merging is exclusive to the Chrome MV3 Extension SidePanel).
- **Zero-Cookie Client-Egress Cooperative Parsing (YouTube + TikTok)**: for Bearer-authenticated callers (`DOKITOOL_API_TOKEN`) or self-hosted/loopback instances, `dokitool-agent` automatically runs client-egress cooperative parsing (`--client-parse auto`, strict client-only via `--client-parse only`, or server-only via `--client-parse off` / `DOKITOOL_AGENT_CLIENT_PARSE=off`) for **YouTube** (singleflight `/api/youtube/context` + `sw.js_data` -> `www.youtube.com` TVHTML5 -> `POST /api/youtube/finalize`, with `googlevideo.com` `met` readiness gating, subtitles, audio/bundle, `403/410` refresh, and opt-in `--allow-ffmpeg` local muxing) and **TikTok** (shortlink + hydration with honest `DokiToolAgent` UA + `/aweme/v1/play/` 302 -> `POST /api/tiktok/finalize`, Video + Photo Mode + `Referer` direct download) without requiring Chrome. In `auto` mode, if client egress hits `CLIENT_EGRESS_BLOCKED` / `CLIENT_EGRESS_UNREACHABLE`, `dokitool-agent` performs at most one bounded server `/api/parse` fallback per platform per 60 s window (preserving self-hosted proxy servers and regional-block availability while preventing hosted pool amplification); if the server also fails, the original `CLIENT_EGRESS_*` (`egress_scope: "client_egress"`) attribution is preserved cleanly.
- **Ghost-inspired pure-stdlib concurrent chunked downloader & resume**: automatically activates multi-connection `os.pwrite` Range downloading with dynamic work-stealing on `>= 4 MiB` Range-capable files (`--connections 4`), includes `googlevideo.com/videoplayback` `met` readiness gating, falls back seamlessly to single-stream on non-Range / small files, and supports opt-in `--resume` via jailed non-secret `.record.json` sidecars.
- **VOD HLS download support (`delivery.kind == "hls"`)**: built-in pure-stdlib single-rendition VOD HLS engine (default, zero external deps; supports `#EXT-X-MAP` fMP4 init + `#EXT-X-BYTERANGE`, rejects live/encrypted/discontinuity playlists fail-closed, preserves honest `.ts` / `.aac` / `.m4a` / `.mp4` suffixes) plus opt-in `--hls-engine ffmpeg` (`--allow-ffmpeg`, local `-protocol_whitelist file` remux only; EVERY manifest and segment fetch stays 100% inside `SafeHTTPFetcher`).
- **Zero-plaintext least-privilege auth verification (`verify-auth`)**: verifies `/api/platforms`, `/api/stats` & `/api/monitor/patrol` role isolation, authorized platform parse, and forbidden platform allowlist rejection reading strictly from `DOKITOOL_API_TOKEN` without ever printing the token.
- **Default 100% read-only JSON-RPC 2.0 stdio MCP server**: implements the handshake-based legacy MCP `initialize` protocol family (`2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`; stateless `2026-07-28` `server/discover` is not yet implemented and returns `-32601`), fail-closed `DOKITOOL_API_TOKEN` guard for the official hosted `snap.dokitool.com` / `www.snap.dokitool.com` hostnames (protecting the shared human anonymous pool; self-hosted origins and loopback work without a token, custom reverse proxies are outside this hostname check, and `--allow-anonymous` explicitly opts in while remaining subject to server-side anonymous rate limits without auto-throttling batch calls), and explicit opt-in gating for local writes (`--allow-write --output-dir <dir>`) and local `ffmpeg` muxing (`--allow-ffmpeg`).
- **Agent skill file**: see [SKILL.md](SKILL.md) (bundled inside the wheel as package data `dokitool_agent/SKILL.md`).

## Requirements

- **Python 3.9+** (standard library only; zero runtime `pip` dependencies).
- Optional: `ffmpeg` / `ffprobe` on `PATH` only if you explicitly enable `--allow-ffmpeg` (for `mux` split-stream remuxing, `--hls-engine ffmpeg`, or `bundle` scene-cut keyframes / 16 kHz WAV ASR export).

## Installation & Execution Modes

### 1. Run directly from a repo checkout (zero install)

```bash
python3 tools/dokitool-agent/dokitool_agent.py --help
# Direct MCP entrypoint also works:
python3 tools/dokitool-agent/mcp_server.py --api-base http://127.0.0.1:9080
```

### 2. Install locally as a clean zero-dependency PEP 517 package

Installs a single namespaced `dokitool_agent` package (zero top-level `site-packages` pollution) and exposes both the `dokitool-agent` CLI command and `python -m dokitool_agent`:

```bash
# Into a dedicated virtualenv or via pipx (local / offline wheel install):
pip install --no-deps ./tools/dokitool-agent
# Or editable install from a git checkout so `git pull` updates take effect immediately:
pip install --no-deps -e ./tools/dokitool-agent
# or:
pipx install ./tools/dokitool-agent
```

### 3. Upgrading an Existing Installation

Because `tools/dokitool-agent` is distributed via the repository (not PyPI), non-editable installs copy files into `site-packages` and will keep running the old version after `git pull` until reinstalled:

```bash
# Pull the target release tag / main, reinstall the zero-dependency package, and verify version:
pip install --no-deps --upgrade --force-reinstall ./tools/dokitool-agent
dokitool-agent --version
# Or with pipx:
pipx install --force ./tools/dokitool-agent
```

> **Long-lived MCP clients (Claude Desktop / Cursor / Codex)**: after upgrading `dokitool-agent`, restart the MCP server / client session so the stdio subprocess reloads the updated version.

## Module Layout

| File | Responsibility |
| --- | --- |
| `pyproject.toml` | Zero-dependency PEP 517 build metadata (`package-dir = { dokitool_agent = "." }`, dynamic version synced to `AGENT_VERSION`, `dokitool-agent` console script). |
| `__init__.py` / `__main__.py` | Clean `dokitool_agent` package exports and `python -m dokitool_agent` entrypoint. |
| `security.py` | Env-only token loader, `--api-base` & hosted public origin check, secondary client-side anti-SSRF & DNS validator, narrow Bilibili / TikTok / Weibo `Referer` helper, output-root path & symlink jail, token/URL redaction. |
| `http_transport.py` | Zero-Cookie bounded HTTP fetcher (`GET`/`POST`, `hop_validator`, zero-body `return_redirect`) with direct-connection IP pinning (mitigating DNS rebinding TOCTOU while preserving `Host` & TLS SNI `server_hostname`), opt-in HTTP proxy support (`HTTP_PROXY`/`HTTPS_PROXY`/HTTP-form `ALL_PROXY`, delegating remote DNS in no-direct-DNS / Fake-IP sandboxes while keeping protocol-level anti-SSRF and failing closed on `socks5://`), per-hop redirect re-validation, and `--no-proxy` bypass. |
| `client_parse.py` | Zero-Cookie client-egress cooperative parser for YouTube (`TVHTML5` + `/api/youtube/context` + `/api/youtube/finalize`, thread-safe singleflight context/`visitorData` cache with TTL & failure invalidation) and TikTok (shortlinks + hydration + `/aweme/v1/play/` 302 + `/api/tiktok/finalize`), strict minimal outbound host/path allowlists, `--client-parse {auto,only,off}` policy with 60 s bounded fallback cooldowns, and honest `CLIENT_EGRESS_BLOCKED` / `CLIENT_EGRESS_UNREACHABLE` attribution. |
| `api_client.py` | Unified-v1 API client (`platforms`, `parse`, `resolve`, cooperative dispatch & `refresh` routing, `api_post`), HTTP `401` immediate abort, `429 Retry-After` and retryable `503`/`502`/`504` backoff, normalized summary, `build_media_digest`, `select_asr_audio_candidate`, and `triage_media_urls`. |
| `subtitles.py` | `Attachment.track_kind` discovery/filtering, language prefix/exact ranking, `<= 5 MiB` client fetch, bounded `1×` `403/410` refresh with semantic track identity conservation (`extract_subtitles_with_refresh`), pure-stdlib VTT/SRT/TTML/SRV3/JSON3 parsing, time-window slicing (`start_sec`/`end_sec`), `[MM:SS]` timestamp anchors (`timestamped`), and character pagination (`offset_chars`/`max_chars`). |
| `downloader.py` | Explicit opt-in media & subtitle writer strictly jailed to `--output-dir`, atomic `.part` to target replacement, `403`/`410` single refresh retry, opt-in `ffmpeg` muxer (`shell=False`), and HLS / chunked routing. |
| `file_lock.py` | Bounded-timeout (default 30 s, configurable via `DOKITOOL_AGENT_LOCK_TIMEOUT`) re-entrant path locks with structured `FILE_LOCK_TIMEOUT` errors: in-process thread locks plus POSIX `flock` + inode verification on Linux/macOS; Windows (no `fcntl`) provides in-process thread serialization only (no cross-process mutual exclusion). |
| `chunked_downloader.py` | Pure-stdlib concurrent Range downloader using `os.pwrite`, dynamic work-stealing tail splitting, automatic single-stream fallback, and opt-in jailed `.record.json` resume (stores integrity metadata only, zero signed URLs or tokens). |
| `hls_downloader.py` | Pure-stdlib VOD HLS downloader (`#EXT-X-ENDLIST` required, `#EXT-X-KEY` encrypted streams rejected fail-closed, all manifests & segments fetched strictly via `SafeHTTPFetcher`), with optional `--hls-engine ffmpeg` (local `-protocol_whitelist file` remux only). |
| `media_bundle.py` | Optional client-side multimodal raw-material bundle builder (`dokitool-agent bundle` / `python -m dokitool_agent.media_bundle`): single-parse compact download (including `--subtitle-kind {all,manual,auto}`, `--no-keyframes --prepare-asr-audio` ASR-only compact audio-track preference via `select_asr_audio_variant`, and bounded `--all-items` multi-item bundles using each item's default downloadable variant, emitting `status: "partial"` + `failed_item_count` and exit code `4` on partial item failure), LivePhoto `pair` companion indexing, optional stratified local `ffmpeg` scene-cut keyframes + subtitle alignment, `ffprobe` descriptors, bounded 16 kHz mono WAV ASR preparation (`--max-asr-wav-bytes`), and total bundle size enforcement (`--max-bundle-bytes`; `limits.total_bundle_bytes` reports media + derivative bytes before writing `manifest.json`) into a sanitized `manifest.json` (zero signed CDN URLs, zero online AI tokens). |
| `mcp_server.py` | Pure-stdlib newline-delimited JSON-RPC 2.0 stdio MCP server (`initialize` spec negotiation, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) and hosted MCP token guard. |
| `cli.py` | Argument parser (`allow_abbrev=False`), `--token`/`-t` rejection, subcommand handlers (`platforms`, `inspect`, `parse`, `triage`, `subtitles`, `download`, `bundle`, `verify-auth`, `mcp`), JSON/text formatters. |
| `dokitool_agent.py` | Directly executable entrypoint and high-level Python facade. |

## Security Model

1. **No `--token` / `-t` CLI flags**: Tokens are read exclusively from `DOKITOOL_API_TOKEN` (fallback: `DOKITOOL_OWNER_TOKEN`) and sent only as `Authorization: Bearer <token>` to `--api-base` (never forwarded to CDNs, never followed across HTTP redirects).
2. **Public hosted MCP token guard**: Starting `dokitool-agent mcp` against the official public hosted hostnames (`snap.dokitool.com` / `www.snap.dokitool.com`) without `DOKITOOL_API_TOKEN` fails closed (`rc=2`) to avoid crowding the shared human anonymous pool. Configure `DOKITOOL_API_TOKEN`, point `--api-base` to your self-hosted `dokitool serve` instance, or pass `--allow-anonymous` explicitly (note: custom reverse proxies pointing to hosted origins are outside this client-side hostname check, and `--allow-anonymous` remains subject to server-side anonymous rate limits without auto-throttling batch tools).
3. **HTTPS enforcement for API origin**: Non-loopback `--api-base` must use `https://`. Plaintext `http://` is permitted only for local loopback instances (`127.0.0.1`, `localhost`, `::1`).
4. **Secondary client-side anti-SSRF, Opt-in HTTP Proxy Boundary & Direct IP Pinning**: Every media, subtitle, cooperative upstream, and redirect hop URL is validated before any proxy or socket call for `http`/`https` scheme, no userinfo, no private/loopback/link-local/CGNAT/Fake-IP/ULA/unspecified literals, no `.localhost`/`.local`/`.internal`/`.corp` suffixes, standard ports `{80,443}`, and no `https -> http` downgrade. In direct mode (when no environment proxy applies, or with `--no-proxy`), `http_transport.py` validates local public DNS and dials the pinned IP directly while preserving `Host` and TLS SNI. When an opt-in HTTP proxy (`HTTP_PROXY`/`HTTPS_PROXY` or HTTP-form `ALL_PROXY`) is configured and `--no-proxy` is omitted, protocol-level anti-SSRF and narrow host allowlists stay enforced while remote DNS resolution is delegated to the configured proxy (supporting no-direct-DNS sandboxes & Fake-IP environments); unsupported stdlib schemes (`socks5://`, `socks4://`, `https://`) fail closed with a clear diagnostic `SecurityError`.
5. **Minimal Cooperative Outbound Allowlist & Local IP vs Cloud Sandbox Honesty**: Cooperative parsing contacts ONLY `https://www.youtube.com` (`/sw.js_data`, `/oembed`, `/youtubei/v1/player`) and `https://{www,vm,vt,m}.tiktok.com` / `https://tiktok.com` (never sending `Authorization` or `Cookie`, never spoofing Chrome UA on TikTok). Local/residential IPs run YouTube/TikTok end-to-end without Chrome; in `auto` mode, if datacenter/sandbox/regional egress hits `CLIENT_EGRESS_BLOCKED` / `CLIENT_EGRESS_UNREACHABLE`, `dokitool-agent` performs at most one bounded server `/api/parse` fallback per platform per 60 s window (and skips dead client egress for 60 s when the server succeeds). If the server also fails, the original `CLIENT_EGRESS_BLOCKED` / `CLIENT_EGRESS_UNREACHABLE` with `egress_scope: "client_egress"` is preserved (remedies: opt-in HTTP proxy, bridging to a local MCP instance, or `--client-parse only|off` / `DOKITOOL_AGENT_CLIENT_PARSE=only|off`, which MCP tool arguments cannot override; no server proxy is promised).
6. **Zero Cookie, narrow Referer & controlled file extensions**: Custom `OpenerDirector` omits `HTTPCookieProcessor`, `HTTPRedirectHandler`, `FileHandler`, and `FTPHandler`. `Referer: https://www.bilibili.com/` is attached only to narrow Bilibili CDN hosts, `Referer: https://www.tiktok.com/` only to narrow HTTPS cookie-free TikTok CDN subdomains, and `Referer: https://weibo.com/` only to narrow HTTPS Weibo CDN subdomains (`*.weibocdn.com`, `*.sinaimg.cn`). Downloaded filenames infer extensions strictly from an allowlisted media/subtitle suffix set and reject dangerous suffixes on `--filename`.
7. **Read-only MCP default & jailed writes**: Without `--allow-write --output-dir <dir>`, `dokitool_download_media` and `dokitool_build_bundle` are absent from `tools/list` and rejected by `tools/call`. With opt-in enabled, all writes resolve inside `--output-dir` via `Path.resolve()` + `relative_to()` with strict rejection of `..`, absolute paths, and symlinks; `dokitool_build_bundle` keeps `extract_keyframes`, `prepare_asr_audio`, and `mux_with_ffmpeg` disabled by default and requires explicit `--allow-ffmpeg` before spawning any `ffmpeg`/`ffprobe` subprocess.
8. **Redacted diagnostics**: Tokens, `Bearer` headers, and signed CDN URL query strings are redacted from stderr logs, CLI errors, MCP error payloads, and `dokitool_inspect_media` digests.
9. **Cross-platform file lock boundary (Windows)**: On POSIX (`Linux` / `macOS`), `file_lock.py` enforces both in-process thread serialization and OS-level `fcntl.flock` cross-process exclusion with bounded timeout (`DOKITOOL_AGENT_LOCK_TIMEOUT`, default `30 s`). On Windows (where Python stdlib omits `fcntl`), `file_lock.py` intentionally falls back to in-process thread locking only to stay zero-dependency; separate concurrent OS processes writing the exact same target path on Windows are not mutually excluded — pass distinct `--filename` or `--output-dir` paths when running parallel Windows CLI/MCP processes (native Windows cross-process locking is tracked as a separate future enhancement).

## Usage Examples

```bash
export DOKITOOL_API_BASE="https://snap.dokitool.com"
export DOKITOOL_API_TOKEN="<your-token-from-secret-store>"

# List platforms
dokitool-agent platforms --format text

# High-density context-bounded media digest (zero raw signed CDN URLs)
dokitool-agent inspect "https://www.bilibili.com/video/BV14J4114768?p=2" --item-limit 10 --format text

# Controlled batch triage (deduplicates, isolates per-URL failures; exit codes: 0=all ok, 4=partial, 1=all failed, 3=auth error)
dokitool-agent triage "https://example.com/v/1" "https://example.com/v/2" --workers 2 --format text

# Parse full normalized view (optional pagination & deferred item resolve)
dokitool-agent parse "https://example.com/video/123" --resolve-item p2

# Inspect or extract windowed / timestamped subtitles (read-only by default)
dokitool-agent subtitles "https://example.com/video/123" --list-only
dokitool-agent subtitles "https://example.com/video/123" \
  --lang zh,en --sub-format timestamped --start-sec 600 --end-sec 900 --anchor-interval 30 --format text

# Opt-in local download (jailed to --output-dir; concurrent Range + optional --resume / --hls-engine / --all-items / --attachment-id)
dokitool-agent download "https://example.com/video/123" \
  --allow-write --output-dir ./downloads --connections 4 --resume --with-subtitles --lang en
dokitool-agent download "https://example.com/gallery/456" --allow-write --output-dir ./downloads --all-items
dokitool-agent download "https://example.com/video/123" --allow-write --output-dir ./downloads --attachment-id att-audio-1

# Optional client-side multimodal raw-material bundle (single /api/parse; supports --subtitle-kind {all,manual,auto}, --no-keyframes --prepare-asr-audio for compact ASR-only audio selection, and --all-items)
dokitool-agent bundle "https://example.com/video/123" \
  --allow-write --output-dir ./bundles --allow-ffmpeg --subtitle-kind manual --no-keyframes --prepare-asr-audio
dokitool-agent bundle "https://example.com/gallery/456" \
  --allow-write --output-dir ./bundles --all-items --max-bundle-bytes 268435456

# Start stdio MCP server (read-only default; requires DOKITOOL_API_TOKEN for snap.dokitool.com)
dokitool-agent mcp
```

## Standard MCP Client Configuration

After installing `dokitool-agent` (or replacing `"command": "dokitool-agent"` with `"command": "python3", "args": ["tools/dokitool-agent/dokitool_agent.py", "mcp"]`), paste into Claude Desktop, Cursor, Codex, or Antigravity MCP config:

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

## MCP Tools

| Tool | Availability | Purpose |
| --- | --- | --- |
| `dokitool_list_platforms` | Always (read-only) | Return enabled platforms and capabilities. |
| `dokitool_inspect_media` | Always (read-only) | Recommended first step: high-density digest (caption/description, published time, stats, duration, ASR audio candidate, subtitle summary, paginated items, zero raw signed CDN URLs). |
| `dokitool_parse_media` | Always (read-only) | Full normalized Unified-v1 items/variants view (supports optional `resolve_item_id`, `item_offset`, `item_limit`). |
| `dokitool_extract_subtitles` | Always (read-only) | Discover and fetch public subtitles (`<= 5 MiB`) as `text`, `timestamped`, `vtt`, `srt`, or `raw`, with `start_sec`/`end_sec` windowing and `offset_chars`/`max_chars` pagination (default 16,000 chars). |
| `dokitool_triage_urls` | Always (read-only) | Clean, deduplicate, and triage up to 10 share URLs/texts with bounded concurrency (`1..3`), per-item error isolation, explicit `ok`/`partial`/`error` status, and HTTP `401` abort (stops dispatching remaining queued URLs; already in-flight requests up to `max_workers` may finish before failing closed). |
| `dokitool_download_media` | Only with `--allow-write --output-dir` | Save media (single item, bounded multi-item via `all_items`/`item_ids`, standalone direct `file` `attachment_id`, and optional subtitles) atomically inside `--output-dir`; `mux` / split-stream auto-muxing additionally requires `--allow-ffmpeg`. |
| `dokitool_build_bundle` | Only with `--allow-write --output-dir` | Build a sanitized, SHA-256-indexed local multimodal raw-material bundle (`manifest.json`, compact `<=720p` video or default multi-item `all_items` bundle with honest `status: "partial"` + `failed_item_count` on partial failure, and optional subtitles) atomically inside `--output-dir` in one `/api/parse`; opt-in `extract_keyframes`, `prepare_asr_audio`, and `mux_with_ffmpeg` default to `false` and additionally require `--allow-ffmpeg`. |

## Running Offline Unit Tests

```bash
python3 -m unittest discover -s tools/dokitool-agent/tests -p 'test_*.py' -v
```
