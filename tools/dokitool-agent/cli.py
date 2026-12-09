#!/usr/bin/env python3
"""Command-line interface for dokitool-agent (platforms, parse, subtitles, download, mcp).

Zero third-party dependencies (Python 3.9+ standard library only).
Tokens are read strictly from environment variables (DOKITOOL_API_TOKEN / DOKITOOL_OWNER_TOKEN);
passing --token or -t on the command line is explicitly rejected.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Sequence

import urllib.parse

if __package__:
    from .api_client import (
        CLIENT_PARSE_ENV_VAR,
        CLIENT_PARSE_MODES,
        DEFAULT_DIGEST_DESC_CHARS,
        DEFAULT_DIGEST_ITEM_LIMIT,
        DokiToolAPIError,
        DokiToolAuthError,
        DokiToolClient,
        MAX_TRIAGE_URLS_CLI,
        MAX_TRIAGE_WORKERS,
        MAX_TRIAGE_WORKERS_AUTH,
        SCHEMA_VERSION,
        build_media_digest,
        summarize_parse_result,
        summarize_platforms,
        triage_media_urls,
    )
    from .chunked_downloader import DEFAULT_CONNECTIONS, MAX_CONNECTIONS
    from .downloader import (
        DEFAULT_MULTI_ITEM_CONCURRENCY,
        DownloadError,
        MAX_MULTI_ITEM_CONCURRENCY,
        MAX_MULTI_ITEM_DOWNLOAD,
        download_media,
        write_subtitle_files,
    )
    from .file_lock import FileLockTimeoutError
    from .hls_downloader import VALID_HLS_ENGINES
    from .mcp_server import DEFAULT_MCP_MAX_CONCURRENCY, DokiToolMCPServer, HARD_MAX_MCP_CONCURRENCY
    from .media_bundle import (
        DEFAULT_MAX_ASR_WAV_BYTES,
        DEFAULT_MAX_BUNDLE_BYTES,
        DEFAULT_MAX_KEYFRAMES,
        DEFAULT_MIN_GAP_SEC,
        DEFAULT_SCENE_THRESHOLD,
        HARD_MAX_ASR_WAV_BYTES,
        HARD_MAX_BUNDLE_BYTES,
        build_multimodal_bundle,
    )
    from .security import (
        AGENT_VERSION,
        DEFAULT_API_BASE,
        MAX_SUBTITLE_BYTES,
        SecurityError,
        is_hosted_public_api_base,
        redact_sensitive,
    )
    from .subtitles import (
        DEFAULT_ANCHOR_INTERVAL_SEC,
        SubtitleDownloadError,
        extract_subtitles_from_data,
        extract_subtitles_with_refresh,
    )
else:
    _MODULE_DIR = str(Path(__file__).resolve().parent)
    if _MODULE_DIR not in sys.path:
        sys.path.insert(0, _MODULE_DIR)

    from api_client import (
        CLIENT_PARSE_ENV_VAR,
        CLIENT_PARSE_MODES,
        DEFAULT_DIGEST_DESC_CHARS,
        DEFAULT_DIGEST_ITEM_LIMIT,
        DokiToolAPIError,
        DokiToolAuthError,
        DokiToolClient,
        MAX_TRIAGE_URLS_CLI,
        MAX_TRIAGE_WORKERS,
        MAX_TRIAGE_WORKERS_AUTH,
        SCHEMA_VERSION,
        build_media_digest,
        summarize_parse_result,
        summarize_platforms,
        triage_media_urls,
    )
    from chunked_downloader import DEFAULT_CONNECTIONS, MAX_CONNECTIONS
    from downloader import (
        DEFAULT_MULTI_ITEM_CONCURRENCY,
        DownloadError,
        MAX_MULTI_ITEM_CONCURRENCY,
        MAX_MULTI_ITEM_DOWNLOAD,
        download_media,
        write_subtitle_files,
    )
    from file_lock import FileLockTimeoutError
    from hls_downloader import VALID_HLS_ENGINES
    from mcp_server import DEFAULT_MCP_MAX_CONCURRENCY, DokiToolMCPServer, HARD_MAX_MCP_CONCURRENCY
    from media_bundle import (
        DEFAULT_MAX_ASR_WAV_BYTES,
        DEFAULT_MAX_BUNDLE_BYTES,
        DEFAULT_MAX_KEYFRAMES,
        DEFAULT_MIN_GAP_SEC,
        DEFAULT_SCENE_THRESHOLD,
        HARD_MAX_ASR_WAV_BYTES,
        HARD_MAX_BUNDLE_BYTES,
        build_multimodal_bundle,
    )
    from security import (
        AGENT_VERSION,
        DEFAULT_API_BASE,
        MAX_SUBTITLE_BYTES,
        SecurityError,
        is_hosted_public_api_base,
        redact_sensitive,
    )
    from subtitles import (
        DEFAULT_ANCHOR_INTERVAL_SEC,
        SubtitleDownloadError,
        extract_subtitles_from_data,
        extract_subtitles_with_refresh,
    )


def _has_forbidden_token_flag(argv: Sequence[str]) -> bool:
    for arg in argv:
        if arg == "--":
            break
        if arg in ("--token", "-t") or arg.startswith("--token=") or (arg.startswith("-t") and len(arg) > 2):
            return True
    return False


def _add_shared_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--api-base",
        default=os.environ.get("DOKITOOL_API_BASE", DEFAULT_API_BASE),
        help="DokiTool API origin (default: $DOKITOOL_API_BASE or https://snap.dokitool.com)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=60.0,
        help="HTTP timeout in seconds (default: 60)",
    )
    parser.add_argument(
        "--format",
        choices=("json", "text"),
        default="json",
        help="CLI output format (default: json)",
    )
    parser.add_argument(
        "--no-proxy",
        action="store_true",
        help="Bypass HTTP_PROXY/HTTPS_PROXY/ALL_PROXY and enforce direct IP-pinned connections",
    )
    parser.add_argument(
        "--client-parse",
        choices=CLIENT_PARSE_MODES,
        default=None,
        help=f"Client-egress cooperative parsing for YouTube/TikTok (auto|only|off; default: ${CLIENT_PARSE_ENV_VAR} or auto)",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="dokitool-agent",
        description="Zero-dependency DokiTool Agent CLI & default read-only stdio MCP server.",
        allow_abbrev=False,
    )
    parser.add_argument("--version", action="version", version=f"dokitool-agent {AGENT_VERSION}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_plat = sub.add_parser("platforms", help="List enabled platforms on the DokiTool instance", allow_abbrev=False)
    _add_shared_args(p_plat)

    p_inspect = sub.add_parser("inspect", help="High-density, context-bounded media digest without raw signed CDN URLs", allow_abbrev=False)
    _add_shared_args(p_inspect)
    p_inspect.add_argument("url", help="Share URL or share text containing a URL")
    p_inspect.add_argument("--platform", help="Optional platform ID (default: auto-routing)")
    p_inspect.add_argument("--resolve-item", help="Resolve a specific deferred item_id via /api/resolve")
    p_inspect.add_argument("--item-offset", type=int, default=0, help="Item pagination offset (default: 0)")
    p_inspect.add_argument("--item-limit", type=int, default=DEFAULT_DIGEST_ITEM_LIMIT, help=f"Max items per page (default: {DEFAULT_DIGEST_ITEM_LIMIT})")
    p_inspect.add_argument("--max-description-chars", type=int, default=DEFAULT_DIGEST_DESC_CHARS, help=f"Max description characters (default: {DEFAULT_DIGEST_DESC_CHARS})")

    p_parse = sub.add_parser("parse", help="Parse a single share URL or share text", allow_abbrev=False)
    _add_shared_args(p_parse)
    p_parse.add_argument("url", help="Share URL or share text containing a URL")
    p_parse.add_argument("--platform", help="Optional platform ID (default: auto-routing)")
    p_parse.add_argument("--debug", action="store_true", help="Request debug diagnostic view")
    p_parse.add_argument("--resolve-item", help="Resolve a specific deferred item_id via /api/resolve")
    p_parse.add_argument("--item-offset", type=int, default=0, help="Optional item pagination offset (default: 0)")
    p_parse.add_argument("--item-limit", type=int, default=None, help="Optional max items returned")
    p_parse.add_argument("--raw", action="store_true", help="Include raw Unified-v1 JSON envelope")

    p_triage = sub.add_parser(
        "triage",
        help=(
            f"Clean, deduplicate, and triage up to {MAX_TRIAGE_URLS_CLI} share URLs/texts "
            "(exit codes: 0=all ok, 4=partial, 1=all failed, 3=auth error)"
        ),
        allow_abbrev=False,
    )
    _add_shared_args(p_triage)
    p_triage.add_argument("urls", nargs="+", help=f"1..{MAX_TRIAGE_URLS_CLI} share URLs or share-text strings")
    p_triage.add_argument("--platform", help="Optional explicit platform ID applied to all URLs")
    p_triage.add_argument(
        "--workers",
        type=int,
        default=2,
        help=f"Bounded concurrency (1..{MAX_TRIAGE_WORKERS} anonymous hosted, up to {MAX_TRIAGE_WORKERS_AUTH} with DOKITOOL_API_TOKEN / self-hosted, default: 2)",
    )

    p_sub = sub.add_parser("subtitles", help="Discover and extract public subtitle tracks", allow_abbrev=False)
    _add_shared_args(p_sub)
    p_sub.add_argument("url", help="Share URL or share text containing a URL")
    p_sub.add_argument("--platform", help="Optional platform ID")
    p_sub.add_argument("--lang", help="Language code or comma-separated list (e.g. zh,en)")
    p_sub.add_argument("--track-kind", choices=("all", "manual", "auto"), default="all")
    p_sub.add_argument("--sub-format", choices=("text", "timestamped", "vtt", "srt", "raw"), default="text")
    p_sub.add_argument("--start-sec", type=float, default=None, help="Optional inclusive window start time in seconds")
    p_sub.add_argument("--end-sec", type=float, default=None, help="Optional inclusive window end time in seconds")
    p_sub.add_argument("--anchor-interval", type=int, default=DEFAULT_ANCHOR_INTERVAL_SEC, help=f"Timestamp anchor interval in seconds for --sub-format timestamped (default: {DEFAULT_ANCHOR_INTERVAL_SEC})")
    p_sub.add_argument("--offset-chars", type=int, default=0, help="Optional character pagination offset (default: 0)")
    p_sub.add_argument("--max-chars", type=int, default=None, help="Optional maximum characters returned per track")
    p_sub.add_argument("--list-only", action="store_true", help="Only list available subtitle tracks")
    p_sub.add_argument("--all-tracks", action="store_true", help="Fetch all matching subtitle tracks")
    p_sub.add_argument("--allow-write", action="store_true", help="Explicit opt-in to write subtitle files locally")
    p_sub.add_argument("--output-dir", type=Path, help="Jailed directory for writing subtitle files (requires --allow-write)")
    p_sub.add_argument("--overwrite", action="store_true", help="Allow replacing existing files in --output-dir")

    p_dl = sub.add_parser("download", help="Download media locally (explicit --allow-write --output-dir required)", allow_abbrev=False)
    _add_shared_args(p_dl)
    p_dl.add_argument("url", help="Share URL or share text containing a URL")
    p_dl.add_argument("--platform", help="Optional platform ID")
    p_dl.add_argument("--item-id", help="Optional item ID to download")
    p_dl.add_argument("--variant-id", help="Optional variant ID to download")
    p_dl.add_argument("--attachment-id", help="Optional standalone media/audio attachment ID to download (e.g. background_audio or ASR audio_attachment)")
    p_dl.add_argument("--all-items", action="store_true", help=f"Download all items of a multi-item album/collection in one parse (fail-closed if >{MAX_MULTI_ITEM_DOWNLOAD} items)")
    p_dl.add_argument("--item-ids", nargs="+", help=f"Explicit list of 1..{MAX_MULTI_ITEM_DOWNLOAD} item IDs to download in one parse")
    p_dl.add_argument("--filename", help="Optional target basename strictly inside --output-dir")
    p_dl.add_argument("--allow-write", action="store_true", help="Required explicit opt-in to write files")
    p_dl.add_argument("--output-dir", type=Path, help="Required jailed output directory")
    p_dl.add_argument("--overwrite", action="store_true", help="Allow replacing existing files in --output-dir (default: no-clobber)")
    p_dl.add_argument("--allow-ffmpeg", action="store_true", help="Explicit opt-in to run local ffmpeg for mux or HLS remux variants")
    p_dl.add_argument("--connections", type=int, default=DEFAULT_CONNECTIONS, help=f"Concurrent Range connections for >=4 MiB files or HLS segments (1..{MAX_CONNECTIONS}, default: {DEFAULT_CONNECTIONS})")
    p_dl.add_argument(
        "--max-concurrency",
        type=int,
        default=DEFAULT_MULTI_ITEM_CONCURRENCY,
        help=f"Max concurrent items for --all-items / --item-ids (1..{MAX_MULTI_ITEM_CONCURRENCY}, default: {DEFAULT_MULTI_ITEM_CONCURRENCY}; pass 1 for serial)",
    )
    p_dl.add_argument("--resume", action="store_true", help="Opt-in resumable downloads via jailed .record.json sidecar inside --output-dir")
    p_dl.add_argument("--hls-engine", choices=VALID_HLS_ENGINES, default="builtin", help="HLS VOD download engine (builtin pure-stdlib or local-only ffmpeg remux)")
    p_dl.add_argument("--with-subtitles", action="store_true", help="Also fetch and save matching subtitles")
    p_dl.add_argument("--lang", help="Subtitle language filter when --with-subtitles is set")
    p_dl.add_argument("--track-kind", choices=("all", "manual", "auto"), default="all")
    p_dl.add_argument("--sub-format", choices=("text", "timestamped", "vtt", "srt", "raw"), default="vtt")

    p_bundle = sub.add_parser(
        "bundle",
        help=(
            "Build a sanitized multimodal raw-material bundle in one /api/parse "
            "(explicit --allow-write --output-dir required; exit codes: 0=ok, 4=partial under --all-items, 1=failed, 2=invalid args, 3=auth error)"
        ),
        allow_abbrev=False,
    )
    _add_shared_args(p_bundle)
    p_bundle.add_argument("url", help="Share URL or share text containing a URL")
    p_bundle.add_argument("--platform", help="Optional platform ID")
    p_bundle.add_argument("--item-id", help="Optional single item ID to bundle")
    p_bundle.add_argument(
        "--all-items",
        action="store_true",
        help=(
            f"Bundle all items of a multi-item post in one parse using each item's default downloadable variant "
            f"(fail-closed if >{MAX_MULTI_ITEM_DOWNLOAD} items; exits 4 with manifest status=partial if some items fail while others succeed)"
        ),
    )
    p_bundle.add_argument("--variant-id", help="Optional explicit variant ID to bundle")
    p_bundle.add_argument("--allow-write", action="store_true", help="Required explicit opt-in to write bundle files")
    p_bundle.add_argument("--output-dir", type=Path, help="Required jailed output directory")
    p_bundle.add_argument("--overwrite", action="store_true", help="Allow atomically replacing an existing bundle directory")
    p_bundle.add_argument("--allow-ffmpeg", action="store_true", help="Explicit opt-in for local ffmpeg/ffprobe keyframes and ASR WAV")
    p_bundle.add_argument("--no-keyframes", action="store_true", help="Disable scene-cut keyframe extraction")
    p_bundle.add_argument("--prepare-asr-audio", action="store_true", help="Export 16kHz mono PCM WAV for local downstream ASR")
    p_bundle.add_argument("--no-compact-video", action="store_true", help="Download default highest variant instead of compact <=720p analysis variant")
    p_bundle.add_argument("--max-keyframes", type=int, default=DEFAULT_MAX_KEYFRAMES, help=f"Max extracted keyframes (default: {DEFAULT_MAX_KEYFRAMES})")
    p_bundle.add_argument("--scene-threshold", type=float, default=DEFAULT_SCENE_THRESHOLD, help=f"Scene-cut threshold (default: {DEFAULT_SCENE_THRESHOLD})")
    p_bundle.add_argument("--min-gap-sec", type=float, default=DEFAULT_MIN_GAP_SEC, help=f"Minimum gap between keyframes in seconds (default: {DEFAULT_MIN_GAP_SEC})")
    p_bundle.add_argument(
        "--max-asr-wav-bytes",
        type=int,
        default=DEFAULT_MAX_ASR_WAV_BYTES,
        help=f"Max 16kHz mono PCM WAV bytes (default: {DEFAULT_MAX_ASR_WAV_BYTES}, hard cap: {HARD_MAX_ASR_WAV_BYTES})",
    )
    p_bundle.add_argument(
        "--max-bundle-bytes",
        type=int,
        default=DEFAULT_MAX_BUNDLE_BYTES,
        help=(
            f"Max total staged bundle bytes (default: {DEFAULT_MAX_BUNDLE_BYTES}, hard cap: {HARD_MAX_BUNDLE_BYTES}; "
            "manifest limits.total_bundle_bytes records media and derivative bytes before writing manifest.json)"
        ),
    )
    p_bundle.add_argument("--subtitle-lang", help="Optional subtitle language filter")
    p_bundle.add_argument(
        "--subtitle-kind",
        choices=("all", "manual", "auto"),
        default="all",
        help="Optional subtitle track kind filter (default: all)",
    )
    p_bundle.add_argument("--no-subtitles", action="store_true", help="Skip subtitle extraction")

    p_auth = sub.add_parser("verify-auth", help="Verify least-privilege Agent/Friend/Owner Bearer key isolation without printing tokens", allow_abbrev=False)
    _add_shared_args(p_auth)
    p_auth.add_argument("--expect-role", choices=("agent", "friend", "owner"), default="agent", help="Expected Bearer key role (default: agent)")
    p_auth.add_argument("--authorized-url", help="Optional public share URL expected to succeed (HTTP 200 OK) under key platform scope")
    p_auth.add_argument("--authorized-platform", help="Optional explicit platform ID for --authorized-url")
    p_auth.add_argument("--forbidden-url", help="Optional public share URL outside key platforms whitelist (expected HTTP 403 FORBIDDEN)")
    p_auth.add_argument("--forbidden-platform", help="Optional explicit platform ID for --forbidden-url")
    p_auth.add_argument(
        "--require-patrol",
        action="store_true",
        help="Fail closed if /api/monitor/patrol returns HTTP 404 instead of marking it UNVERIFIED",
    )

    p_mcp = sub.add_parser("mcp", help="Run JSON-RPC 2.0 stdio MCP server (read-only by default)", allow_abbrev=False)
    p_mcp.add_argument(
        "--api-base",
        default=os.environ.get("DOKITOOL_API_BASE", DEFAULT_API_BASE),
        help="DokiTool API origin (default: $DOKITOOL_API_BASE or https://snap.dokitool.com)",
    )
    p_mcp.add_argument("--timeout", type=float, default=60.0, help="HTTP timeout in seconds (default: 60)")
    p_mcp.add_argument("--no-proxy", action="store_true", help="Bypass HTTP_PROXY/HTTPS_PROXY/ALL_PROXY and enforce direct IP-pinned connections")
    p_mcp.add_argument(
        "--client-parse",
        choices=CLIENT_PARSE_MODES,
        default=None,
        help=f"Client-egress cooperative parsing for YouTube/TikTok (auto|only|off; default: ${CLIENT_PARSE_ENV_VAR} or auto)",
    )
    p_mcp.add_argument("--allow-write", action="store_true", help="Explicit opt-in to expose dokitool_download_media and dokitool_build_bundle")
    p_mcp.add_argument("--output-dir", type=Path, help="Jailed output root for opt-in writes (requires --allow-write)")
    p_mcp.add_argument("--allow-ffmpeg", action="store_true", help="Explicit opt-in to allow local ffmpeg/ffprobe muxing, keyframes, and ASR WAV in MCP write tools")
    p_mcp.add_argument(
        "--max-concurrency",
        type=int,
        default=DEFAULT_MCP_MAX_CONCURRENCY,
        help=f"Max concurrent MCP tool calls (1..{HARD_MAX_MCP_CONCURRENCY}, default: {DEFAULT_MCP_MAX_CONCURRENCY}; pass 1 for strict serial rollback)",
    )
    p_mcp.add_argument(
        "--allow-anonymous",
        action="store_true",
        help=(
            "Explicit opt-in to run MCP without DOKITOOL_API_TOKEN against snap.dokitool.com "
            "(remains subject to server-side anonymous rate limits; does not auto-throttle batch calls)"
        ),
    )
    return parser


def _emit_output(payload: dict[str, Any], fmt: str, text_renderer: Any = None) -> None:
    if fmt == "text" and text_renderer is not None:
        sys.stdout.write(text_renderer(payload))
    else:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    sys.stdout.flush()


def _render_platforms_text(summary: dict[str, Any]) -> str:
    lines = [f"{p['id']}\t{p.get('name') or ''}\t{','.join(p.get('capabilities') or [])}" for p in summary["platforms"]]
    return ("\n".join(lines) + "\n") if lines else ""


def _format_size_short(size_bytes: Any) -> str:
    if not isinstance(size_bytes, int) or size_bytes <= 0:
        return ""
    if size_bytes >= 1024 * 1024 * 1024:
        return f"{size_bytes / (1024 * 1024 * 1024):.1f}GiB"
    if size_bytes >= 1024 * 1024:
        return f"{size_bytes / (1024 * 1024):.1f}MiB"
    if size_bytes >= 1024:
        return f"{size_bytes / 1024:.0f}KiB"
    return f"{size_bytes}B"


_MAX_CLI_HINTS = 4
_MAX_CLI_HINT_CHARS = 320
_TEXT_DUBBED_AUDIO_RE = re.compile(r"(配音|\bdub(?:bed)?\b|auto[\s_-]*dub|descriptive|description|translated)", re.IGNORECASE)


def _primary_lang_subtag(lang: Any) -> str:
    text = str(lang or "").strip().lower().replace("_", "-")
    if not text:
        return ""
    return text.split("-", 1)[0]


def _format_parse_url_summary(raw_url: Any) -> str:
    """Render a compact, query-free URL summary for human-readable parse text output."""
    if not isinstance(raw_url, str) or not raw_url.strip():
        return "none"
    text = raw_url.strip()
    try:
        parsed = urllib.parse.urlsplit(text)
    except ValueError:
        return "provided (full URL in --format json)"
    path = parsed.path or "/"
    if len(path) > 48:
        path = f"{path[:28]}...{path[-16:]}"
    has_query = bool(parsed.query)
    scheme = parsed.scheme.lower()
    if scheme in ("http", "https") and parsed.hostname:
        host = parsed.hostname.lower().rstrip(".")
        host_fmt = f"[{host}]" if ":" in host else host
        try:
            port = parsed.port
        except ValueError:
            port = None
        default_port = 443 if scheme == "https" else 80
        port_suffix = f":{port}" if port and port != default_port else ""
        base = f"{scheme}://{host_fmt}{port_suffix}{path}"
        return f"{base} (signed; full URL in --format json)" if has_query else base
    if text.startswith("/api/"):
        return f"{path} (signed; full URL in --format json)" if has_query else path
    return "provided (full URL in --format json)"


def _write_cli_hints(steps: Any) -> None:
    if isinstance(steps, str):
        raw_steps: Sequence[Any] = (steps,)
    elif isinstance(steps, Sequence) and not isinstance(steps, (bytes, bytearray)):
        raw_steps = steps
    else:
        return
    seen: set[str] = set()
    emitted = 0
    for raw in raw_steps:
        text = redact_sensitive(str(raw or "").strip())
        if not text:
            continue
        if len(text) > _MAX_CLI_HINT_CHARS:
            text = text[: _MAX_CLI_HINT_CHARS - 3].rstrip() + "..."
        if text in seen:
            continue
        seen.add(text)
        sys.stderr.write(f"hint: {text}\n")
        emitted += 1
        if emitted >= _MAX_CLI_HINTS:
            break


def _render_parse_text(summary: dict[str, Any]) -> str:
    lines = [
        f"platform: {summary.get('platform')}",
        f"title: {summary.get('title') or ''}",
        f"items: {len(summary.get('items') or [])}",
        f"subtitles: {len(summary.get('subtitles') or [])}",
    ]
    audio_atts = summary.get("audio_attachments") or []
    if audio_atts:
        lines.append(f"audio_attachments: {len(audio_atts)}")
    for warn in summary.get("warnings") or []:
        if isinstance(warn, dict):
            w_code = str(warn.get("code") or "WARNING").strip()
            w_msg = str(warn.get("message") or "").strip()
            w_item = str(warn.get("item_id") or "").strip()
            item_part = f" (item={w_item})" if w_item else ""
            if w_msg:
                lines.append(f"warning: [{w_code}]{item_part} {w_msg}")
        elif isinstance(warn, str) and warn.strip():
            lines.append(f"warning: {warn.strip()}")
    for item in summary.get("items") or []:
        default_url = (item.get("default") or {}).get("url") if isinstance(item.get("default"), dict) else None
        rec = item.get("recommended_selection") if isinstance(item.get("recommended_selection"), dict) else {}
        rec_vid = rec.get("default_variant_id") or "none"
        best_ff = rec.get("best_with_ffmpeg_variant_id")
        rec_note = f"default={rec_vid}" + (f" best_with_ffmpeg={best_ff}" if best_ff and best_ff != rec_vid else "")
        lines.append(
            f"- {item.get('id')} [{item.get('type')}/{item.get('state')}] {rec_note} "
            f"url={_format_parse_url_summary(default_url)}"
        )
        variants_list = [v for v in (item.get("variants") or []) if isinstance(v, dict)]
        main_audio_bases = {
            _primary_lang_subtag(v.get("audio_language"))
            for v in variants_list
            if v.get("is_audio_only")
            and str(v.get("audio_language_role") or "").strip().lower() == "main"
            and _primary_lang_subtag(v.get("audio_language"))
        }
        for var in variants_list:
            tags: list[str] = [str(var.get("delivery_kind") or "unknown")]
            lang = str(var.get("audio_language") or "").strip()
            role = str(var.get("audio_language_role") or "").strip()
            if var.get("is_audio_only"):
                if lang:
                    tags.append(f"audio:{lang}" + (f"/{role}" if role else ""))
                else:
                    tags.append("audio")
            elif var.get("has_audio") is False:
                tags.append("video-only")
            elif lang:
                # Progressive video tracks (e.g. YouTube itag 18) can carry negative upstream
                # language_preference relative to DASH main audio despite matching the primary
                # language; omit the ambiguous '/alternate' suffix in human text while keeping
                # raw Unified-v1 metadata untouched in JSON.
                display_role = role
                if (
                    var.get("delivery_kind") == "file"
                    and display_role.lower() == "alternate"
                    and _primary_lang_subtag(lang) in main_audio_bases
                    and not _TEXT_DUBBED_AUDIO_RE.search(f"{var.get('label') or ''} {var.get('id') or ''}")
                ):
                    display_role = ""
                tags.append(f"audio:{lang}" + (f"/{display_role}" if display_role else ""))
            size_txt = _format_size_short(var.get("size_bytes"))
            if size_txt:
                tags.append(size_txt)
            cap = var.get("agent_download") if isinstance(var.get("agent_download"), dict) else {}
            if cap.get("mode"):
                tags.append(f"agent={cap['mode']}")
            comp_id = str(cap.get("companion_audio_variant_id") or "").strip()
            if comp_id:
                comp_lang = str(cap.get("companion_audio_language") or "").strip()
                comp_role = str(cap.get("companion_audio_role") or "").strip()
                comp_suffix = f":{comp_lang}" + (f"/{comp_role}" if comp_role and comp_role != "neutral" else "") if comp_lang else ""
                tags.append(f"companion={comp_id}{comp_suffix}")
            lines.append(f"    * {var.get('id')} ({var.get('label') or ''}) [{' | '.join(tags)}]")
    return "\n".join(lines) + "\n"


def _render_download_text(result: dict[str, Any]) -> str:
    lines = [
        f"platform: {result.get('platform') or ''}",
    ]
    if result.get("mode") == "multi_item":
        lines.append(
            f"multi_item: status={result.get('status') or 'ok'} ok={result.get('ok_count', 0)}/{result.get('requested_count', 0)} "
            f"error={result.get('error_count', 0)}"
        )
    elif result.get("attachment_id"):
        lines.append(
            f"attachment: {result.get('attachment_id')} ({result.get('attachment_role') or 'attachment'})"
        )
    else:
        lines.append(
            f"item: {result.get('item_id') or ''}  variant: {result.get('variant_id') or ''}"
        )
    lines.append(f"output_dir: {result.get('output_dir') or ''}")
    for entry in result.get("files") or []:
        if not isinstance(entry, dict):
            continue
        size_txt = _format_size_short(entry.get("bytes")) or f"{entry.get('bytes', 0)}B"
        extras: list[str] = [str(entry.get("role") or "file"), size_txt]
        if entry.get("item_id") and result.get("mode") == "multi_item":
            extras.append(f"item={entry['item_id']}")
        if entry.get("audio_included") is False:
            extras.append("silent")
        elif entry.get("companion_audio_id"):
            extras.append(f"muxed_audio={entry['companion_audio_id']}")
        lines.append(f"- {entry.get('file') or ''} [{' | '.join(extras)}]")
    for row in result.get("item_results") or []:
        if isinstance(row, dict) and row.get("status") == "error":
            err = row.get("error") if isinstance(row.get("error"), dict) else {}
            lines.append(
                f"error: item={row.get('item_id') or ''} [{err.get('code') or 'ERROR'}] {err.get('message') or ''}"
            )
    for sub in result.get("subtitle_files") or []:
        if isinstance(sub, dict):
            lines.append(f"- subtitle: {sub.get('file') or ''} ({sub.get('language') or ''}/{sub.get('track_kind') or ''})")
    for warn in result.get("warnings") or []:
        lines.append(f"warning: {warn}")
    return "\n".join(lines) + "\n"


def _render_subtitles_text(result: dict[str, Any]) -> str:
    tracks = result.get("tracks") or []
    if len(tracks) == 1:
        return str(tracks[0].get("content") or "")
    if not tracks:
        lines = [
            f"{t['language']}\t{t['track_kind']}\t{t['format']}\t{t['title']}"
            for t in (result.get("available_tracks") or [])
        ]
        return ("\n".join(lines) + "\n") if lines else "No matching subtitle tracks.\n"
    blocks = [f"=== {t['language']} ({t['track_kind']}) ===\n{t['content']}" for t in tracks]
    return "\n".join(blocks)


def _render_inspect_text(digest: dict[str, Any]) -> str:
    overview = digest.get("media_overview") or {}
    author_name = (digest.get("author") or {}).get("name") if isinstance(digest.get("author"), dict) else ""
    lines = [
        f"platform: {digest.get('platform') or ''}",
        f"title: {digest.get('title') or ''}",
    ]
    if author_name:
        lines.append(f"author: {author_name}")
    if digest.get("published_at"):
        lines.append(f"published_at: {digest['published_at']}")
    if isinstance(digest.get("duration_ms"), int) and digest["duration_ms"] > 0:
        lines.append(f"duration_sec: {digest['duration_ms'] / 1000.0:.1f}")
    if digest.get("statistics"):
        stats_str = ", ".join(f"{k}={v}" for k, v in digest["statistics"].items())
        lines.append(f"statistics: {stats_str}")
    if digest.get("tags"):
        lines.append(f"tags: {', '.join(digest['tags'])}")
    if digest.get("description"):
        lines.append(f"description: {digest['description']}")
    lines.append(
        f"items: total={overview.get('items_total', 0)} ready={overview.get('ready_count', 0)} "
        f"deferred={overview.get('deferred_count', 0)} subtitles={overview.get('subtitle_count', 0)}"
    )
    if overview.get("subtitle_languages"):
        lines.append(f"subtitle_languages: {', '.join(overview['subtitle_languages'])}")
    for item in digest.get("items") or []:
        parts = [f"{item.get('type')}/{item.get('state')}"]
        if item.get("resolutions"):
            parts.append("res=" + ",".join(f"{h}p" for h in item["resolutions"][:4]))
        asr = item.get("asr_audio_candidate")
        if isinstance(asr, dict) and asr.get("source"):
            asr_tag = asr["source"]
            if asr.get("actionable_via_download_tool") is False:
                asr_tag += ":discovery_only"
            parts.append(f"asr={asr_tag}")
        title_part = f" {item['title']}" if item.get("title") else ""
        lines.append(f"- {item.get('id')} [{' | '.join(parts)}]{title_part}")
    pag = digest.get("item_pagination") or {}
    if pag.get("has_more"):
        lines.append(f"... more items available (next --item-offset {pag.get('next_offset')})")
    return "\n".join(lines) + "\n"


def _render_triage_text(report: dict[str, Any]) -> str:
    status_tag = report.get("status") or ("ok" if report.get("error_count", 0) == 0 else "partial")
    lines = [
        f"triage: status={status_tag} unique={report.get('unique_count', 0)} ok={report.get('ok_count', 0)} "
        f"error={report.get('error_count', 0)} duplicates={report.get('duplicate_count', 0)}"
    ]
    for row in report.get("results") or []:
        if row.get("status") == "ok":
            subs = f"subs={row.get('subtitle_count', 0)}"
            asr = f"asr={row.get('asr_audio_source', 'none')}"
            lines.append(
                f"[{row['index'] + 1}] OK  {row.get('platform') or '-'} | {row.get('title') or ''} "
                f"({subs}, {asr}, items={row.get('items_total', 0)})"
            )
        else:
            err = row.get("error") or {}
            lines.append(
                f"[{row['index'] + 1}] ERR {err.get('code') or 'ERROR'}: {err.get('message') or ''}"
            )
    return "\n".join(lines) + "\n"


def _resolve_optional_item(client: DokiToolClient, env: dict[str, Any], resolve_item: str | None) -> dict[str, Any]:
    if not resolve_item:
        return env
    data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else {}
    raw_items = data.get("items")
    items = raw_items if isinstance(raw_items, list) else []
    target = next((it for it in items if isinstance(it, dict) and it.get("id") == resolve_item), None)
    if target is None:
        raise DokiToolAPIError(404, "CONTENT_UNAVAILABLE", f"Item not found: {resolve_item}")
    resolve_url = target.get("resolve_url")
    if target.get("state") == "deferred" and isinstance(resolve_url, str) and resolve_url.strip():
        return client.resolve(resolve_url)
    return env


def _cmd_inspect(client: DokiToolClient, args: argparse.Namespace) -> int:
    env = _resolve_optional_item(
        client,
        client.parse(args.url, platform=args.platform, debug=False),
        args.resolve_item,
    )
    digest = build_media_digest(
        env,
        item_offset=int(args.item_offset),
        item_limit=int(args.item_limit),
        max_description_chars=int(args.max_description_chars),
        extra_secrets=client._extra_secrets(),
    )
    _emit_output(digest, args.format, _render_inspect_text)
    return 0


def _cmd_parse(client: DokiToolClient, args: argparse.Namespace) -> int:
    env = _resolve_optional_item(
        client,
        client.parse(args.url, platform=args.platform, debug=args.debug),
        args.resolve_item,
    )
    _emit_output(
        summarize_parse_result(
            env,
            include_raw=args.raw,
            extra_secrets=client._extra_secrets(),
            item_offset=int(getattr(args, "item_offset", 0) or 0),
            item_limit=getattr(args, "item_limit", None),
        ),
        args.format,
        _render_parse_text,
    )
    return 0


def _cmd_triage(client: DokiToolClient, args: argparse.Namespace) -> int:
    report = triage_media_urls(
        client,
        args.urls,
        platform=args.platform,
        max_workers=int(args.workers),
        max_urls=MAX_TRIAGE_URLS_CLI,
        extra_secrets=client._extra_secrets(),
    )
    _emit_output(report, args.format, _render_triage_text)
    if report["ok_count"] > 0 and report["error_count"] == 0:
        return 0
    if report["ok_count"] > 0:
        return 4
    return 1


def _cmd_subtitles(client: DokiToolClient, args: argparse.Namespace) -> int:
    if args.allow_write and args.output_dir is None:
        sys.stderr.write("error: --allow-write requires --output-dir\n")
        return 2
    if args.output_dir is not None and not args.allow_write:
        sys.stderr.write("error: writing subtitle files requires explicit --allow-write alongside --output-dir\n")
        return 2
    env = client.parse(args.url, platform=args.platform)
    data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else None
    if data is None:
        raise DokiToolAPIError(200, "INVALID_RESPONSE", "Server returned OK envelope without a valid data object")
    result = extract_subtitles_with_refresh(
        client,
        args.url,
        data,
        lang=args.lang,
        track_kind=args.track_kind,
        output_format=args.sub_format,
        select_all=args.all_tracks,
        list_only=args.list_only,
        max_bytes=MAX_SUBTITLE_BYTES,
        start_sec=getattr(args, "start_sec", None),
        end_sec=getattr(args, "end_sec", None),
        anchor_interval_sec=int(getattr(args, "anchor_interval", DEFAULT_ANCHOR_INTERVAL_SEC)),
        offset_chars=int(getattr(args, "offset_chars", 0) or 0),
        max_chars=getattr(args, "max_chars", None),
    )
    if args.allow_write and args.output_dir is not None and result["tracks"]:
        prefix = f"{result.get('platform') or 'media'}_{result.get('content_id') or 'sub'}"
        result["saved_files"] = write_subtitle_files(
            result["tracks"], args.output_dir, allow_write=True, stem_prefix=prefix,
            overwrite=bool(getattr(args, "overwrite", False)),
        )
    _emit_output(result, args.format, _render_subtitles_text)
    return 0


def _cmd_download(client: DokiToolClient, args: argparse.Namespace) -> int:
    if not args.allow_write or args.output_dir is None:
        sys.stderr.write("error: download requires both --allow-write and --output-dir <dir>\n")
        return 2
    if args.connections < 1 or args.connections > MAX_CONNECTIONS:
        sys.stderr.write(f"error: --connections must be between 1 and {MAX_CONNECTIONS}\n")
        return 2
    item_conc = int(getattr(args, "max_concurrency", DEFAULT_MULTI_ITEM_CONCURRENCY))
    if item_conc < 1 or item_conc > MAX_MULTI_ITEM_CONCURRENCY:
        sys.stderr.write(f"error: --max-concurrency must be between 1 and {MAX_MULTI_ITEM_CONCURRENCY}\n")
        return 2
    result = download_media(
        client,
        args.url,
        args.output_dir,
        allow_write=True,
        allow_ffmpeg=args.allow_ffmpeg,
        overwrite=bool(getattr(args, "overwrite", False)),
        platform=args.platform,
        item_id=args.item_id,
        variant_id=args.variant_id,
        attachment_id=getattr(args, "attachment_id", None),
        all_items=bool(getattr(args, "all_items", False)),
        item_ids=getattr(args, "item_ids", None),
        filename=args.filename,
        include_subtitles=args.with_subtitles,
        subtitle_lang=args.lang,
        subtitle_kind=args.track_kind,
        subtitle_format=args.sub_format,
        connections=int(args.connections),
        resume=bool(getattr(args, "resume", False)),
        hls_engine=str(getattr(args, "hls_engine", "builtin")),
        item_concurrency=item_conc,
    )
    _emit_output(result, args.format, _render_download_text)
    if result.get("status") == "partial":
        return 4
    return 0


def _render_bundle_text(res: dict[str, Any]) -> str:
    manifest = res.get("manifest") if isinstance(res.get("manifest"), dict) else {}
    prov = manifest.get("provenance") if isinstance(manifest.get("provenance"), dict) else {}
    limits = manifest.get("limits") if isinstance(manifest.get("limits"), dict) else {}
    subs = manifest.get("subtitles") if isinstance(manifest.get("subtitles"), dict) else {}
    kf = manifest.get("keyframes") if isinstance(manifest.get("keyframes"), dict) else {}
    asr = manifest.get("asr_audio") if isinstance(manifest.get("asr_audio"), dict) else {}
    media = manifest.get("media") if isinstance(manifest.get("media"), dict) else {}
    bundle_status = str(manifest.get("status") or "ok")
    lines = [
        f"bundle_dir: {res.get('bundle_dir', '')}",
        f"status: {bundle_status}",
        f"platform: {prov.get('platform', '')} | content_id: {prov.get('content_id', '')}",
    ]
    if manifest.get("all_items"):
        total_items = int(manifest.get("item_count") or 0)
        failed_items = int(manifest.get("failed_item_count") or 0)
        ok_items = int(
            manifest.get("ok_item_count")
            if manifest.get("ok_item_count") is not None
            else max(0, total_items - failed_items)
        )
        lines.append(
            f"items: status={bundle_status} ok={ok_items}/{total_items} "
            f"failed={failed_items} (all_items=true)"
        )
        for row in manifest.get("items") or []:
            if isinstance(row, dict) and row.get("status") != "ok":
                err = row.get("error") if isinstance(row.get("error"), dict) else {}
                lines.append(
                    f"failed_item: index={row.get('index', '')} item={row.get('item_id') or ''} "
                    f"[{err.get('code') or 'ERROR'}] {err.get('message') or ''}"
                )
    elif media.get("relative_path"):
        lines.append(f"media: {media['relative_path']} ({_format_size_short(media.get('bytes')) or '0B'})")
    if limits.get("total_bundle_bytes") is not None:
        lines.append(
            f"total_bytes (pre-manifest): {limits['total_bundle_bytes']} / {limits.get('max_bundle_bytes', '')}"
        )
    lines.append(
        f"subtitles: {subs.get('count', 0)} | keyframes: {kf.get('status', 'none')} "
        f"({len(kf.get('frames') or [])}) | asr_audio: {asr.get('status', 'none')}"
    )
    for warn in manifest.get("warnings") or []:
        lines.append(f"warning: {warn}")
    return "\n".join(lines) + "\n"


def _cmd_bundle(client: DokiToolClient, args: argparse.Namespace) -> int:
    if not args.allow_write or args.output_dir is None:
        sys.stderr.write("error: bundle requires both --allow-write and --output-dir <dir>\n")
        return 2
    res = build_multimodal_bundle(
        client,
        args.url,
        args.output_dir,
        allow_write=True,
        allow_ffmpeg=bool(args.allow_ffmpeg),
        overwrite=bool(args.overwrite),
        platform=args.platform,
        item_id=args.item_id,
        all_items=bool(args.all_items),
        variant_id=args.variant_id,
        prefer_compact_video=not bool(args.no_compact_video),
        extract_keyframes=not bool(args.no_keyframes),
        prepare_asr_audio=bool(args.prepare_asr_audio),
        include_subtitles=not bool(args.no_subtitles),
        subtitle_lang=args.subtitle_lang,
        subtitle_kind=str(getattr(args, "subtitle_kind", "all") or "all"),
        max_keyframes=int(args.max_keyframes),
        scene_threshold=float(args.scene_threshold),
        min_gap_sec=float(args.min_gap_sec),
        max_asr_wav_bytes=int(args.max_asr_wav_bytes),
        max_bundle_bytes=int(args.max_bundle_bytes),
    )
    _emit_output(res, args.format, _render_bundle_text)
    if isinstance(res.get("manifest"), dict) and res["manifest"].get("status") == "partial":
        return 4
    return 0


def run_verify_auth(
    client: DokiToolClient,
    *,
    expect_role: str = "agent",
    authorized_url: str | None = None,
    authorized_platform: str | None = None,
    forbidden_url: str | None = None,
    forbidden_platform: str | None = None,
    require_patrol: bool = False,
) -> dict[str, Any]:
    """Execute zero-plaintext least-privilege Bearer key verification matrix."""
    if not client.has_token:
        raise SecurityError(
            "verify-auth requires DOKITOOL_API_TOKEN (or DOKITOOL_OWNER_TOKEN) set in the environment"
        )
    api_host = (urllib.parse.urlsplit(client.api_base).hostname or "").lower()
    checks: list[dict[str, Any]] = []

    # 1. Catalog access (/api/platforms -> 200 OK)
    cat_res = client.probe_endpoint(f"/api/platforms?schema_version={SCHEMA_VERSION}")
    cat_ok = cat_res["http_status"] == 200 and cat_res["code"] == "OK"
    checks.append({
        "name": "catalog_access",
        "expected": "HTTP 200 OK",
        "status": "PASS" if cat_ok else "FAIL",
        "passed": cat_ok,
        **cat_res,
    })

    # 2. /api/stats role isolation
    stats_res = client.probe_endpoint(f"/api/stats?schema_version={SCHEMA_VERSION}")
    if expect_role == "owner":
        stats_ok = stats_res["http_status"] == 200 and stats_res["code"] == "OK"
        stats_expected = "HTTP 200 OK"
    else:
        stats_ok = (
            stats_res["http_status"] == 403
            and stats_res["code"] == "FORBIDDEN"
            and stats_res["retryable"] is False
        )
        stats_expected = "HTTP 403 FORBIDDEN (non-owner isolation)"
    checks.append({
        "name": "stats_role_isolation",
        "expected": stats_expected,
        "status": "PASS" if stats_ok else "FAIL",
        "passed": stats_ok,
        **stats_res,
    })

    # 3. /api/monitor/patrol role isolation (explicitly distinguish 404 UNVERIFIED vs PASS, or FAIL under --require-patrol)
    patrol_res = client.probe_endpoint(f"/api/monitor/patrol?schema_version={SCHEMA_VERSION}")
    if expect_role == "owner":
        patrol_verified = patrol_res["http_status"] == 200 and patrol_res["code"] == "OK"
        patrol_expected = (
            "HTTP 200 OK" if require_patrol else "HTTP 200 OK (404 reported as UNVERIFIED on pre-patrol backend)"
        )
    else:
        patrol_verified = (
            patrol_res["http_status"] == 403
            and patrol_res["code"] == "FORBIDDEN"
            and patrol_res["retryable"] is False
        )
        patrol_expected = (
            "HTTP 403 FORBIDDEN"
            if require_patrol
            else "HTTP 403 FORBIDDEN (404 reported as UNVERIFIED on pre-patrol backend)"
        )
    patrol_note = ""
    if patrol_verified:
        patrol_status = "PASS"
        patrol_ok = True
    elif patrol_res["http_status"] == 404:
        if require_patrol:
            patrol_status = "FAIL"
            patrol_ok = False
            patrol_note = "endpoint returned HTTP 404 while --require-patrol is enabled"
        else:
            patrol_status = "UNVERIFIED"
            patrol_ok = True
            patrol_note = "endpoint returned HTTP 404 (pre-patrol backend or unrouted); pass --require-patrol to fail closed"
    else:
        patrol_status = "FAIL"
        patrol_ok = False
    patrol_entry: dict[str, Any] = {
        "name": "patrol_role_isolation",
        "expected": patrol_expected,
        "status": patrol_status,
        "passed": patrol_ok,
        **patrol_res,
    }
    if patrol_note:
        patrol_entry["note"] = patrol_note
    checks.append(patrol_entry)

    # 4. Optional authorized platform parse check (explicit SKIP when omitted)
    if authorized_url and authorized_url.strip():
        params: dict[str, str] = {"schema_version": SCHEMA_VERSION, "url": authorized_url.strip()}
        if authorized_platform and authorized_platform.strip():
            params["platform"] = authorized_platform.strip()
        auth_res = client.probe_endpoint(f"/api/parse?{urllib.parse.urlencode(params)}")
        auth_ok = auth_res["http_status"] == 200 and auth_res["code"] == "OK"
        checks.append({
            "name": "authorized_parse",
            "expected": "HTTP 200 OK",
            "status": "PASS" if auth_ok else "FAIL",
            "passed": auth_ok,
            **auth_res,
        })
    else:
        checks.append({
            "name": "authorized_parse",
            "expected": "HTTP 200 OK",
            "status": "SKIP",
            "passed": True,
            "http_status": None,
            "code": "SKIPPED",
            "retryable": None,
            "latency_ms": 0,
            "note": "not tested (--authorized-url not provided)",
        })

    # 5. Optional forbidden platform scope check (explicit SKIP when omitted)
    if forbidden_url and forbidden_url.strip():
        params = {"schema_version": SCHEMA_VERSION, "url": forbidden_url.strip()}
        if forbidden_platform and forbidden_platform.strip():
            params["platform"] = forbidden_platform.strip()
        forb_res = client.probe_endpoint(f"/api/parse?{urllib.parse.urlencode(params)}")
        forb_ok = (
            forb_res["http_status"] == 403
            and forb_res["code"] == "FORBIDDEN"
            and forb_res["retryable"] is False
        )
        checks.append({
            "name": "forbidden_platform_scope",
            "expected": "HTTP 403 FORBIDDEN (platform allowlist enforced)",
            "status": "PASS" if forb_ok else "FAIL",
            "passed": forb_ok,
            **forb_res,
        })
    else:
        checks.append({
            "name": "forbidden_platform_scope",
            "expected": "HTTP 403 FORBIDDEN (platform allowlist enforced)",
            "status": "SKIP",
            "passed": True,
            "http_status": None,
            "code": "SKIPPED",
            "retryable": None,
            "latency_ms": 0,
            "note": "not tested (--forbidden-url not provided)",
        })

    summary = {
        "pass": sum(1 for c in checks if c["status"] == "PASS"),
        "fail": sum(1 for c in checks if c["status"] == "FAIL"),
        "unverified": sum(1 for c in checks if c["status"] == "UNVERIFIED"),
        "skip": sum(1 for c in checks if c["status"] == "SKIP"),
    }
    passed = all(chk["passed"] for chk in checks)
    return {
        "api_host": api_host,
        "expected_role": expect_role,
        "token_configured": True,
        "passed": passed,
        "verified": passed and summary["unverified"] == 0 and summary["skip"] == 0,
        "summary": summary,
        "checks": checks,
    }


def _render_verify_auth_text(report: dict[str, Any]) -> str:
    summary = report.get("summary") or {}
    lines = [
        f"api_host: {report['api_host']}",
        f"expected_role: {report['expected_role']}",
        (
            f"passed: {report['passed']} | verified: {report.get('verified', False)} "
            f"(pass={summary.get('pass', 0)}, fail={summary.get('fail', 0)}, "
            f"unverified={summary.get('unverified', 0)}, skip={summary.get('skip', 0)})"
        ),
    ]
    for chk in report["checks"]:
        mark = str(chk.get("status") or ("PASS" if chk["passed"] else "FAIL"))
        if mark == "SKIP":
            note = chk.get("note") or "skipped"
            lines.append(f"- [SKIP] {chk['name']}: {note}")
            continue
        detail = (
            f"- [{mark}] {chk['name']}: HTTP {chk['http_status']} {chk['code']} "
            f"({chk['latency_ms']} ms) | expected: {chk['expected']}"
        )
        if chk.get("note"):
            detail += f" | note: {chk['note']}"
        lines.append(detail)
    return "\n".join(lines) + "\n"


def _cmd_verify_auth(client: DokiToolClient, args: argparse.Namespace) -> int:
    report = run_verify_auth(
        client,
        expect_role=args.expect_role,
        authorized_url=args.authorized_url,
        authorized_platform=args.authorized_platform,
        forbidden_url=args.forbidden_url,
        forbidden_platform=args.forbidden_platform,
        require_patrol=bool(getattr(args, "require_patrol", False)),
    )
    _emit_output(report, args.format, _render_verify_auth_text)
    return 0 if report["passed"] else 1


def main(argv: Sequence[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    if _has_forbidden_token_flag(raw_argv):
        sys.stderr.write(
            "error: --token/-t CLI flag is forbidden for security; set DOKITOOL_API_TOKEN "
            "(or DOKITOOL_OWNER_TOKEN) in the environment instead\n"
        )
        return 2

    parser = build_parser()
    try:
        args = parser.parse_args(raw_argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2

    client: DokiToolClient | None = None
    try:
        client = DokiToolClient(
            api_base=args.api_base,
            timeout=args.timeout,
            no_proxy=bool(getattr(args, "no_proxy", False)),
            client_parse_mode=getattr(args, "client_parse", None),
            parse_cache_ttl=(60.0 if args.command == "mcp" else 0.0),
        )
        if args.command == "platforms":
            _emit_output(summarize_platforms(client.list_platforms()), args.format, _render_platforms_text)
            return 0
        if args.command == "inspect":
            return _cmd_inspect(client, args)
        if args.command == "parse":
            return _cmd_parse(client, args)
        if args.command == "triage":
            return _cmd_triage(client, args)
        if args.command == "subtitles":
            return _cmd_subtitles(client, args)
        if args.command == "download":
            return _cmd_download(client, args)
        if args.command == "bundle":
            return _cmd_bundle(client, args)
        if args.command == "verify-auth":
            return _cmd_verify_auth(client, args)
        if args.command == "mcp":
            if (args.allow_write and args.output_dir is None) or (args.output_dir is not None and not args.allow_write):
                sys.stderr.write("error: MCP opt-in writes require both --allow-write and --output-dir <dir>\n")
                return 2
            if args.allow_ffmpeg and not (args.allow_write and args.output_dir is not None):
                sys.stderr.write("error: --allow-ffmpeg requires --allow-write and --output-dir <dir>\n")
                return 2
            if (
                not args.allow_anonymous
                and is_hosted_public_api_base(client.api_base)
                and not client.has_token
            ):
                sys.stderr.write(
                    "security error: MCP server targeting hosted https://snap.dokitool.com requires "
                    "DOKITOOL_API_TOKEN in the environment to protect the shared anonymous human pool.\n"
                    "hint: Set DOKITOOL_API_TOKEN, point --api-base to a self-hosted instance, or pass "
                    "--allow-anonymous explicitly (subject to server-side anonymous rate limits).\n"
                )
                return 2
            mcp_conc = int(getattr(args, "max_concurrency", DEFAULT_MCP_MAX_CONCURRENCY))
            if mcp_conc < 1 or mcp_conc > HARD_MAX_MCP_CONCURRENCY:
                sys.stderr.write(f"error: --max-concurrency must be between 1 and {HARD_MAX_MCP_CONCURRENCY}\n")
                return 2
            server = DokiToolMCPServer(
                client,
                allow_write=args.allow_write,
                output_dir=args.output_dir,
                allow_ffmpeg=args.allow_ffmpeg,
                allow_anonymous_hosted=bool(args.allow_anonymous),
                max_concurrency=mcp_conc,
            )
            return server.serve_forever()
        return 2
    except KeyboardInterrupt:
        sys.stderr.write("interrupted\n")
        return 130
    except DokiToolAuthError as exc:
        sys.stderr.write(f"auth error: {redact_sensitive(str(exc))}\n")
        next_steps = exc.guidance.get("next_steps") if isinstance(getattr(exc, "guidance", None), dict) else None
        _write_cli_hints(next_steps)
        return 3
    except SecurityError as exc:
        sys.stderr.write(f"security error: {redact_sensitive(str(exc))}\n")
        return 2
    except DokiToolAPIError as exc:
        sys.stderr.write(f"error: {redact_sensitive(str(exc))}\n")
        next_steps = exc.guidance.get("next_steps") if isinstance(getattr(exc, "guidance", None), dict) else None
        _write_cli_hints(next_steps)
        return 1
    except DownloadError as exc:
        sys.stderr.write(f"error: {redact_sensitive(str(exc))}\n")
        _write_cli_hints(getattr(exc, "next_step", None))
        return 1
    except SubtitleDownloadError as exc:
        sys.stderr.write(f"error: {redact_sensitive(str(exc))}\n")
        _write_cli_hints(exc.next_steps)
        return 1
    except FileLockTimeoutError as exc:
        sys.stderr.write(f"error: {redact_sensitive(str(exc))}\n")
        _write_cli_hints(exc.next_step)
        return 1
    except (ValueError, OSError, RuntimeError) as exc:
        sys.stderr.write(f"error: {redact_sensitive(str(exc))}\n")
        return 1
    finally:
        if client is not None:
            client.close()


if __name__ == "__main__":
    raise SystemExit(main())
