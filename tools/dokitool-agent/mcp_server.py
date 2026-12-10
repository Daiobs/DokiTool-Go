"""Pure-stdlib JSON-RPC 2.0 stdio MCP server for dokitool-agent.

Implements the handshake-based legacy MCP `initialize` protocol family (2024-11-05 through
2025-11-25; stateless 2026-07-28 `server/discover` is not yet implemented and returns -32601).
100% read-only by default. File writes and ffmpeg execution require explicit opt-in flags.
Stdout emits strictly newline-delimited JSON-RPC 2.0 responses; diagnostics go to stderr.
"""
from __future__ import annotations

from concurrent.futures import Future, ThreadPoolExecutor
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys
import threading
from typing import Any, Callable, TextIO

if __package__:
    from .api_client import (
        DEFAULT_DIGEST_DESC_CHARS,
        DEFAULT_DIGEST_ITEM_LIMIT,
        DokiToolAPIError,
        DokiToolClient,
        MAX_DIGEST_DESC_CHARS,
        MAX_DIGEST_ITEM_LIMIT,
        MAX_TRIAGE_URLS_MCP,
        MAX_TRIAGE_WORKERS,
        MAX_TRIAGE_WORKERS_AUTH,
        build_media_digest,
        max_triage_workers_for_client,
        summarize_parse_result,
        summarize_platforms,
        triage_media_urls,
    )
    from .downloader import DownloadError, MAX_MULTI_ITEM_DOWNLOAD, download_media
    from .file_lock import FileLockTimeoutError
    from .media_bundle import (
        DEFAULT_MAX_ASR_WAV_BYTES,
        DEFAULT_MAX_BUNDLE_BYTES,
        DEFAULT_MAX_KEYFRAMES,
        DEFAULT_MIN_GAP_SEC,
        DEFAULT_SCENE_THRESHOLD,
        HARD_MAX_ASR_WAV_BYTES,
        HARD_MAX_BUNDLE_BYTES,
        HARD_MAX_KEYFRAMES,
        build_multimodal_bundle,
    )
    from .security import (
        AGENT_VERSION,
        MAX_SUBTITLE_BYTES,
        SafeHTTPFetcher,
        SecurityError,
        is_hosted_public_api_base,
        redact_sensitive,
        validate_output_dir,
    )
    from .subtitles import (
        DEFAULT_ANCHOR_INTERVAL_SEC,
        DEFAULT_MCP_SUBTITLE_MAX_CHARS,
        HARD_MAX_SUBTITLE_CHARS,
        MAX_ANCHOR_INTERVAL_SEC,
        MIN_ANCHOR_INTERVAL_SEC,
        SubtitleDownloadError,
        extract_subtitles_from_data,
        extract_subtitles_with_refresh,
    )
else:
    _MODULE_DIR = str(Path(__file__).resolve().parent)
    if _MODULE_DIR not in sys.path:
        sys.path.insert(0, _MODULE_DIR)
    from api_client import (
        DEFAULT_DIGEST_DESC_CHARS,
        DEFAULT_DIGEST_ITEM_LIMIT,
        DokiToolAPIError,
        DokiToolClient,
        MAX_DIGEST_DESC_CHARS,
        MAX_DIGEST_ITEM_LIMIT,
        MAX_TRIAGE_URLS_MCP,
        MAX_TRIAGE_WORKERS,
        MAX_TRIAGE_WORKERS_AUTH,
        build_media_digest,
        max_triage_workers_for_client,
        summarize_parse_result,
        summarize_platforms,
        triage_media_urls,
    )
    from downloader import DownloadError, MAX_MULTI_ITEM_DOWNLOAD, download_media
    from file_lock import FileLockTimeoutError
    from media_bundle import (
        DEFAULT_MAX_ASR_WAV_BYTES,
        DEFAULT_MAX_BUNDLE_BYTES,
        DEFAULT_MAX_KEYFRAMES,
        DEFAULT_MIN_GAP_SEC,
        DEFAULT_SCENE_THRESHOLD,
        HARD_MAX_ASR_WAV_BYTES,
        HARD_MAX_BUNDLE_BYTES,
        HARD_MAX_KEYFRAMES,
        build_multimodal_bundle,
    )
    from security import (
        AGENT_VERSION,
        MAX_SUBTITLE_BYTES,
        SafeHTTPFetcher,
        SecurityError,
        is_hosted_public_api_base,
        redact_sensitive,
        validate_output_dir,
    )
    from subtitles import (
        DEFAULT_ANCHOR_INTERVAL_SEC,
        DEFAULT_MCP_SUBTITLE_MAX_CHARS,
        HARD_MAX_SUBTITLE_CHARS,
        MAX_ANCHOR_INTERVAL_SEC,
        MIN_ANCHOR_INTERVAL_SEC,
        SubtitleDownloadError,
        extract_subtitles_from_data,
        extract_subtitles_with_refresh,
    )

SUPPORTED_MCP_PROTOCOL_VERSIONS: tuple[str, ...] = (
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
)
MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0]
SERVER_INFO = {"name": "dokitool-agent", "version": AGENT_VERSION}
MAX_MCP_LINE_BYTES = 1024 * 1024


def negotiate_protocol_version(requested: Any) -> str:
    """Negotiate MCP protocolVersion against declared supported versions (spec-compliant fallback)."""
    if isinstance(requested, str):
        candidate = requested.strip()
        if candidate in SUPPORTED_MCP_PROTOCOL_VERSIONS:
            return candidate
    return MCP_PROTOCOL_VERSION

_READ_ONLY_ANNOTATIONS: dict[str, bool] = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": True,
}
_WRITE_ANNOTATIONS: dict[str, bool] = {
    "readOnlyHint": False,
    "destructiveHint": True,
    "idempotentHint": False,
    "openWorldHint": True,
}

_READ_ONLY_TOOLS: tuple[dict[str, Any], ...] = (
    {
        "name": "dokitool_list_platforms",
        "description": "List enabled media platforms and capabilities on the configured DokiTool API instance (read-only).",
        "annotations": dict(_READ_ONLY_ANNOTATIONS),
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "dokitool_inspect_media",
        "description": "Recommended first-step media perception digest (read-only): returns bounded title, author, published_at, description/caption, tags, statistics, duration, subtitle catalog, honest asr_audio_candidate (with actionable_via_download_tool and download_variant / download_attachment / discovery_only consumption_mode), and paginated items with zero raw signed CDN URLs.",
        "annotations": dict(_READ_ONLY_ANNOTATIONS),
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Share URL or share text containing a URL."},
                "platform": {"type": "string", "description": "Optional platform ID (omit or 'all' for auto-routing)."},
                "resolve_item_id": {"type": "string", "description": "Optional deferred item_id to resolve via /api/resolve."},
                "item_offset": {"type": "integer", "minimum": 0, "default": 0, "description": "Start index for item pagination (default: 0)."},
                "item_limit": {"type": "integer", "minimum": 1, "maximum": MAX_DIGEST_ITEM_LIMIT, "default": DEFAULT_DIGEST_ITEM_LIMIT, "description": f"Max items returned per page (1..{MAX_DIGEST_ITEM_LIMIT}, default: {DEFAULT_DIGEST_ITEM_LIMIT})."},
                "max_description_chars": {"type": "integer", "minimum": 0, "maximum": MAX_DIGEST_DESC_CHARS, "default": DEFAULT_DIGEST_DESC_CHARS, "description": f"Max description characters to include (0..{MAX_DIGEST_DESC_CHARS}, default: {DEFAULT_DIGEST_DESC_CHARS})."},
            },
            "required": ["url"],
            "additionalProperties": False,
        },
    },
    {
        "name": "dokitool_parse_media",
        "description": "Parse a single share URL or share text into full normalized Unified-v1 media items, variants, and subtitle track metadata (read-only; supports optional item_offset/item_limit pagination for multi-part media).",
        "annotations": dict(_READ_ONLY_ANNOTATIONS),
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Share URL or share text containing a URL."},
                "platform": {"type": "string", "description": "Optional platform ID (omit or 'all' for auto-routing)."},
                "debug": {"type": "boolean", "description": "Include full diagnostic variants view."},
                "resolve_item_id": {"type": "string", "description": "Optional deferred item_id to resolve via /api/resolve."},
                "item_offset": {"type": "integer", "minimum": 0, "description": "Optional start index for item pagination."},
                "item_limit": {"type": "integer", "minimum": 1, "maximum": 100, "description": "Optional max items to return."},
            },
            "required": ["url"],
            "additionalProperties": False,
        },
    },
    {
        "name": "dokitool_extract_subtitles",
        "description": "Discover and directly fetch public subtitle tracks (<= 5 MiB per track / <= 10 MiB total cap, zero-Cookie, anti-SSRF) with optional time-window slicing (start_sec/end_sec), compact timestamp anchors (format='timestamped'), and character pagination (offset_chars/max_chars) (read-only).",
        "annotations": dict(_READ_ONLY_ANNOTATIONS),
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Share URL or share text containing a URL."},
                "platform": {"type": "string", "description": "Optional platform ID."},
                "lang": {"type": "string", "description": "Preferred BCP-47 language code or comma-separated priority list (e.g. 'zh,en')."},
                "track_kind": {"type": "string", "enum": ["all", "manual", "auto"], "default": "all"},
                "format": {"type": "string", "enum": ["text", "timestamped", "vtt", "srt", "raw"], "default": "text"},
                "all_tracks": {"type": "boolean", "default": False},
                "list_only": {"type": "boolean", "default": False},
                "start_sec": {"type": "number", "minimum": 0, "description": "Optional inclusive window start timestamp in seconds."},
                "end_sec": {"type": "number", "minimum": 0, "description": "Optional inclusive window end timestamp in seconds (must be > start_sec)."},
                "anchor_interval_sec": {"type": "integer", "minimum": MIN_ANCHOR_INTERVAL_SEC, "maximum": MAX_ANCHOR_INTERVAL_SEC, "default": DEFAULT_ANCHOR_INTERVAL_SEC, "description": f"Interval in seconds between [MM:SS] anchors for format='timestamped' ({MIN_ANCHOR_INTERVAL_SEC}..{MAX_ANCHOR_INTERVAL_SEC}, default: {DEFAULT_ANCHOR_INTERVAL_SEC})."},
                "offset_chars": {"type": "integer", "minimum": 0, "default": 0, "description": "Character offset into the rendered subtitle track for pagination."},
                "max_chars": {"type": "integer", "minimum": 1, "maximum": HARD_MAX_SUBTITLE_CHARS, "default": DEFAULT_MCP_SUBTITLE_MAX_CHARS, "description": f"Max characters returned per track (default: {DEFAULT_MCP_SUBTITLE_MAX_CHARS}, max: {HARD_MAX_SUBTITLE_CHARS})."},
            },
            "required": ["url"],
            "additionalProperties": False,
        },
    },
    {
        "name": "dokitool_triage_urls",
        "description": f"Clean, deduplicate, and triage up to {MAX_TRIAGE_URLS_MCP} share URLs/texts with bounded concurrency, per-item failure isolation, and HTTP 401 abort (stops dispatching remaining queued URLs and cancels pending tasks where possible; already in-flight requests up to max_workers may finish before failing closed) (read-only).",
        "annotations": dict(_READ_ONLY_ANNOTATIONS),
        "inputSchema": {
            "type": "object",
            "properties": {
                "urls": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "maxItems": MAX_TRIAGE_URLS_MCP,
                    "description": f"List of 1..{MAX_TRIAGE_URLS_MCP} share URLs or share-text snippets.",
                },
                "platform": {"type": "string", "description": "Optional explicit platform ID applied to all URLs."},
                "max_workers": {"type": "integer", "minimum": 1, "maximum": MAX_TRIAGE_WORKERS_AUTH, "default": 2, "description": f"Bounded concurrency (1..{MAX_TRIAGE_WORKERS} anonymous hosted, up to {MAX_TRIAGE_WORKERS_AUTH} with DOKITOOL_API_TOKEN / self-hosted, default: 2)."},
            },
            "required": ["urls"],
            "additionalProperties": False,
        },
    },
)

_DOWNLOAD_TOOL: dict[str, Any] = {
    "name": "dokitool_download_media",
    "description": "Download media (single item, bounded multi-item album/multi-P via all_items/item_ids up to 20 items in one parse, or standalone audio attachment via attachment_id) and optional subtitles directly from CDN into the server's configured jailed --output-dir (explicit opt-in only; no-clobber by default unless overwrite=true; set mux_with_ffmpeg=true to merge DASH mux or split video-only streams with best companion audio).",
    "annotations": dict(_WRITE_ANNOTATIONS),
    "inputSchema": {
        "type": "object",
        "properties": {
            "url": {"type": "string", "description": "Share URL or share text."},
            "platform": {"type": "string", "description": "Optional platform ID."},
            "item_id": {"type": "string", "description": "Optional single item ID to download (or deferred episode ID when resolving an item-scoped attachment_id)."},
            "variant_id": {"type": "string", "description": "Optional variant ID to download (single-item mode only)."},
            "attachment_id": {"type": "string", "description": "Optional standalone audio/media attachment ID (e.g. background_audio or ASR audio_attachment) to download directly without ffmpeg."},
            "all_items": {"type": "boolean", "default": False, "description": f"Download all items of a multi-item album/post in one parse (fails closed if post has >{MAX_MULTI_ITEM_DOWNLOAD} items)."},
            "item_ids": {
                "type": "array",
                "items": {"type": "string"},
                "minItems": 1,
                "maxItems": MAX_MULTI_ITEM_DOWNLOAD,
                "description": f"Explicit ordered list of 1..{MAX_MULTI_ITEM_DOWNLOAD} item IDs to download in one parse.",
            },
            "filename": {"type": "string", "description": "Optional target basename strictly inside --output-dir (single-item/attachment mode only; passive media/subtitle extension, no slashes or '..')."},
            "overwrite": {"type": "boolean", "default": False, "description": "Allow replacing an existing target file inside --output-dir (default: false, no-clobber)."},
            "include_subtitles": {"type": "boolean", "default": False},
            "subtitle_lang": {"type": "string"},
            "subtitle_kind": {"type": "string", "enum": ["all", "manual", "auto"], "default": "all"},
            "subtitle_format": {"type": "string", "enum": ["text", "timestamped", "vtt", "srt", "raw"], "default": "vtt"},
            "mux_with_ffmpeg": {"type": "boolean", "default": False},
            "connections": {"type": "integer", "minimum": 1, "maximum": 16, "default": 4},
            "resume": {"type": "boolean", "default": False},
            "hls_engine": {"type": "string", "enum": ["builtin", "ffmpeg"], "default": "builtin"},
        },
        "required": ["url"],
        "additionalProperties": False,
    },
}

_BUNDLE_TOOL: dict[str, Any] = {
    "name": "dokitool_build_bundle",
    "description": (
        "Build a sanitized, SHA-256-indexed local multimodal raw-material bundle "
        "(manifest.json, media, optional subtitles, and opt-in local ffmpeg keyframes/16kHz ASR WAV) "
        "inside the server's jailed --output-dir in ONE /api/parse call "
        "(explicit --allow-write --output-dir required; no-clobber by default unless overwrite=true; "
        "extract_keyframes, prepare_asr_audio, and mux_with_ffmpeg default to false and additionally require --allow-ffmpeg; "
        "all_items bundles each item's default downloadable variant and returns status='partial' with failed_item_count if some items fail while usable items remain)."
    ),
    "annotations": dict(_WRITE_ANNOTATIONS),
    "inputSchema": {
        "type": "object",
        "properties": {
            "url": {"type": "string", "description": "Share URL or share text containing a URL."},
            "platform": {"type": "string", "description": "Optional platform ID."},
            "item_id": {"type": "string", "description": "Optional single item ID to bundle (cannot be combined with all_items)."},
            "all_items": {
                "type": "boolean",
                "default": False,
                "description": f"Bundle all items of a multi-item post in one parse using each item's default downloadable variant (fails closed if >{MAX_MULTI_ITEM_DOWNLOAD} items; returns status='partial' and failed_item_count on partial failure).",
            },
            "variant_id": {"type": "string", "description": "Optional explicit variant ID to bundle (single-item mode only; cannot be combined with all_items)."},
            "prefer_compact_video": {
                "type": "boolean",
                "default": True,
                "description": "Prefer a compact <=720p progressive video variant for analysis efficiency when variant_id is omitted (single-item mode only; default: true).",
            },
            "overwrite": {
                "type": "boolean",
                "default": False,
                "description": "Allow atomically replacing an existing bundle directory inside --output-dir (default: false, no-clobber).",
            },
            "include_subtitles": {"type": "boolean", "default": True, "description": "Extract matching public subtitles into subtitles/ (default: true)."},
            "subtitle_lang": {"type": "string", "description": "Optional preferred BCP-47 subtitle language code or comma-separated priority list (e.g. 'zh,en')."},
            "subtitle_kind": {"type": "string", "enum": ["all", "manual", "auto"], "default": "all"},
            "extract_keyframes": {
                "type": "boolean",
                "default": False,
                "description": "Opt-in local ffmpeg stratified scene-cut keyframe extraction (default: false; requires --allow-ffmpeg).",
            },
            "prepare_asr_audio": {
                "type": "boolean",
                "default": False,
                "description": "Opt-in local ffmpeg 16kHz mono PCM WAV export for downstream ASR (default: false; requires --allow-ffmpeg).",
            },
            "mux_with_ffmpeg": {
                "type": "boolean",
                "default": False,
                "description": "Opt-in local ffmpeg muxing when downloading split DASH/mux variants (default: false; requires --allow-ffmpeg).",
            },
            "max_keyframes": {
                "type": "integer",
                "minimum": 1,
                "maximum": HARD_MAX_KEYFRAMES,
                "default": DEFAULT_MAX_KEYFRAMES,
                "description": f"Maximum extracted keyframes per video item (1..{HARD_MAX_KEYFRAMES}, default: {DEFAULT_MAX_KEYFRAMES}).",
            },
            "scene_threshold": {
                "type": "number",
                "minimum": 0.01,
                "maximum": 1.0,
                "default": DEFAULT_SCENE_THRESHOLD,
                "description": f"ffmpeg scene-cut threshold (0.01..1.0, default: {DEFAULT_SCENE_THRESHOLD}).",
            },
            "min_gap_sec": {
                "type": "number",
                "minimum": 0.0,
                "maximum": 60.0,
                "default": DEFAULT_MIN_GAP_SEC,
                "description": f"Minimum gap in seconds between extracted keyframes (0..60, default: {DEFAULT_MIN_GAP_SEC}).",
            },
            "max_asr_wav_bytes": {
                "type": "integer",
                "minimum": 1,
                "maximum": HARD_MAX_ASR_WAV_BYTES,
                "default": DEFAULT_MAX_ASR_WAV_BYTES,
                "description": f"Maximum 16kHz mono PCM WAV bytes (1..{HARD_MAX_ASR_WAV_BYTES}, default: {DEFAULT_MAX_ASR_WAV_BYTES}).",
            },
            "max_bundle_bytes": {
                "type": "integer",
                "minimum": 1,
                "maximum": HARD_MAX_BUNDLE_BYTES,
                "default": DEFAULT_MAX_BUNDLE_BYTES,
                "description": (
                    f"Maximum total staged bundle bytes (1..{HARD_MAX_BUNDLE_BYTES}, default: {DEFAULT_MAX_BUNDLE_BYTES}; "
                    "manifest limits.total_bundle_bytes reports media & derivative bytes before writing manifest.json)."
                ),
            },
        },
        "required": ["url"],
        "additionalProperties": False,
    },
}


def _jsonrpc_result(req_id: Any, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _jsonrpc_error(
    req_id: Any, code: int, message: str, *, extra_secrets: tuple[str, ...] = ()
) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": code, "message": redact_sensitive(message, extra_secrets=extra_secrets)},
    }


def _tool_ok(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
        "structuredContent": payload,
        "isError": False,
    }


def _tool_error(
    message: str,
    *,
    code: str = "ERROR",
    category: str | None = None,
    retryable: bool | None = None,
    next_steps: list[str] | None = None,
    egress_scope: str | None = None,
    extra_secrets: tuple[str, ...] = (),
) -> dict[str, Any]:
    safe_msg = redact_sensitive(message, extra_secrets=extra_secrets)
    err_obj: dict[str, Any] = {"code": code, "message": safe_msg}
    if category:
        err_obj["category"] = category
    if retryable is not None:
        err_obj["retryable"] = bool(retryable)
    if egress_scope:
        err_obj["egress_scope"] = egress_scope
    if next_steps:
        err_obj["next_steps"] = [
            redact_sensitive(str(step), extra_secrets=extra_secrets)
            for step in next_steps
            if str(step).strip()
        ]
    payload = {"error": err_obj}
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
        "structuredContent": payload,
        "isError": True,
    }


def _opt_str(arguments: dict[str, Any], key: str) -> str | None:
    val = arguments.get(key)
    if val is None:
        return None
    if not isinstance(val, str):
        raise ValueError(f"Argument '{key}' must be a string")
    return val


def _opt_bool(arguments: dict[str, Any], key: str, default: bool = False) -> bool:
    val = arguments.get(key)
    if val is None:
        return default
    if not isinstance(val, bool):
        raise ValueError(f"Argument '{key}' must be a boolean")
    return val


def _opt_int(arguments: dict[str, Any], key: str, default: int, *, minimum: int, maximum: int) -> int:
    val = arguments.get(key)
    if val is None:
        return default
    if type(val) is not int or val < minimum or val > maximum:
        raise ValueError(f"Argument '{key}' must be an integer between {minimum} and {maximum}")
    return val


def _opt_float(arguments: dict[str, Any], key: str, default: float, *, minimum: float, maximum: float) -> float:
    val = arguments.get(key)
    if val is None:
        return default
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
        raise ValueError(f"Argument '{key}' must be a finite number")
    fval = float(val)
    if fval < minimum or fval > maximum:
        raise ValueError(f"Argument '{key}' must be between {minimum} and {maximum}")
    return fval


DEFAULT_MCP_MAX_CONCURRENCY = 4
HARD_MAX_MCP_CONCURRENCY = 8


class DokiToolMCPServer:
    """Stdio MCP server exposing read-only DokiTool tools by default, with explicit opt-in write."""

    def __init__(
        self,
        client: DokiToolClient,
        *,
        allow_write: bool = False,
        output_dir: Path | None = None,
        allow_ffmpeg: bool = False,
        allow_anonymous_hosted: bool = False,
        max_concurrency: int = DEFAULT_MCP_MAX_CONCURRENCY,
        fetcher: SafeHTTPFetcher | None = None,
        which_fn: Callable[[str], str | None] = shutil.which,
        subprocess_runner: Callable[..., Any] = subprocess.run,
    ) -> None:
        if type(max_concurrency) is not int or not (1 <= max_concurrency <= HARD_MAX_MCP_CONCURRENCY):
            raise ValueError(f"max_concurrency must be an integer between 1 and {HARD_MAX_MCP_CONCURRENCY}")
        if allow_write and output_dir is None:
            raise SecurityError("--allow-write requires --output-dir")
        if output_dir is not None and not allow_write:
            raise SecurityError("--output-dir requires --allow-write")
        if allow_ffmpeg and not (allow_write and output_dir is not None):
            raise SecurityError("--allow-ffmpeg requires both --allow-write and --output-dir")
        if (
            not allow_anonymous_hosted
            and is_hosted_public_api_base(getattr(client, "api_base", ""))
            and not getattr(client, "has_token", False)
        ):
            raise SecurityError(
                "MCP server targeting the public hosted instance (snap.dokitool.com) requires "
                "DOKITOOL_API_TOKEN (set env var, point --api-base to a self-hosted instance, "
                "or pass --allow-anonymous explicitly; anonymous access remains subject to server-side rate limits)"
            )

        self.client = client
        self.allow_write = bool(allow_write and output_dir is not None)
        self.output_dir = validate_output_dir(output_dir, create=True) if self.allow_write and output_dir else None
        self.allow_ffmpeg = bool(allow_ffmpeg and self.allow_write)
        self.allow_anonymous_hosted = bool(allow_anonymous_hosted)
        self.max_concurrency = max_concurrency
        self.negotiated_protocol_version = MCP_PROTOCOL_VERSION
        self.fetcher = fetcher or client.fetcher
        self._which_fn = which_fn
        self._subprocess_runner = subprocess_runner
        self._stdout_lock = threading.Lock()

    def _extra_secrets(self) -> tuple[str, ...]:
        fn = getattr(self.client, "_extra_secrets", None)
        return tuple(fn()) if callable(fn) else ()

    def tool_definitions(self) -> list[dict[str, Any]]:
        tools = [dict(tool) for tool in _READ_ONLY_TOOLS]
        if self.allow_write and self.output_dir is not None:
            tools.append(dict(_DOWNLOAD_TOOL))
            tools.append(dict(_BUNDLE_TOOL))
        return tools

    def _validate_tool_arguments(self, tool_def: dict[str, Any], arguments: dict[str, Any]) -> None:
        schema = tool_def.get("inputSchema") or {}
        props = schema.get("properties") or {}
        if schema.get("additionalProperties") is False:
            extra = sorted(k for k in arguments if k not in props)
            if extra:
                raise ValueError(f"Unknown argument(s): {', '.join(extra)}")
        for req_key in schema.get("required") or ():
            if req_key not in arguments or arguments[req_key] is None:
                raise ValueError(f"Missing required argument: {req_key}")
        for key, val in arguments.items():
            if val is None:
                continue
            spec = props.get(key) or {}
            expected_type = spec.get("type")
            if expected_type == "string" and not isinstance(val, str):
                raise ValueError(f"Argument '{key}' must be a string")
            if expected_type == "boolean" and not isinstance(val, bool):
                raise ValueError(f"Argument '{key}' must be a boolean")
            if expected_type == "integer":
                if type(val) is not int:
                    raise ValueError(f"Argument '{key}' must be an integer")
                if "minimum" in spec and val < spec["minimum"]:
                    raise ValueError(f"Argument '{key}' must be >= {spec['minimum']}")
                if "maximum" in spec and val > spec["maximum"]:
                    raise ValueError(f"Argument '{key}' must be <= {spec['maximum']}")
            if expected_type == "number":
                if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
                    raise ValueError(f"Argument '{key}' must be a finite number")
                if "minimum" in spec and val < spec["minimum"]:
                    raise ValueError(f"Argument '{key}' must be >= {spec['minimum']}")
                if "maximum" in spec and val > spec["maximum"]:
                    raise ValueError(f"Argument '{key}' must be <= {spec['maximum']}")
            if expected_type == "array":
                if not isinstance(val, list):
                    raise ValueError(f"Argument '{key}' must be an array")
                if "minItems" in spec and len(val) < spec["minItems"]:
                    raise ValueError(f"Argument '{key}' must contain at least {spec['minItems']} item(s)")
                if "maxItems" in spec and len(val) > spec["maxItems"]:
                    raise ValueError(f"Argument '{key}' must contain at most {spec['maxItems']} item(s)")
                item_type = (spec.get("items") or {}).get("type")
                if item_type == "string" and not all(isinstance(x, str) for x in val):
                    raise ValueError(f"Every item in '{key}' must be a string")
            allowed_enum = spec.get("enum")
            if allowed_enum is not None and val not in allowed_enum:
                raise ValueError(f"Argument '{key}' must be one of {', '.join(str(x) for x in allowed_enum)}")

    def _parse_and_maybe_resolve(
        self,
        raw_url: str | None,
        *,
        platform: str | None = None,
        debug: bool = False,
        resolve_item_id: str | None = None,
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        if not raw_url or not raw_url.strip():
            return None, _tool_error("Missing required string argument: url", code="INVALID_INPUT")
        env = self.client.parse(raw_url.strip(), platform=platform, debug=debug)
        data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else None
        if data is None:
            return None, _tool_error("Server returned malformed parse response without data object", code="INVALID_RESPONSE")
        if resolve_item_id and resolve_item_id.strip():
            raw_items = data.get("items")
            items = raw_items if isinstance(raw_items, list) else []
            target = next((it for it in items if isinstance(it, dict) and it.get("id") == resolve_item_id), None)
            if target is None:
                return None, _tool_error(
                    f"Item not found: {resolve_item_id}",
                    code="CONTENT_UNAVAILABLE",
                    category="content_unavailable",
                    retryable=False,
                    next_steps=["Call dokitool_inspect_media or dokitool_parse_media without resolve_item_id to inspect available item IDs."],
                )
            resolve_url = target.get("resolve_url") if isinstance(target, dict) else None
            if target.get("state") == "deferred" and isinstance(resolve_url, str) and resolve_url.strip():
                env = self.client.resolve(resolve_url)
        return env, None

    def _call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        tool_def = next((t for t in self.tool_definitions() if t["name"] == name), None)
        if tool_def is None:
            return _tool_error(f"Unknown tool: {name}", code="UNKNOWN_TOOL")
        self._validate_tool_arguments(tool_def, arguments)

        if name == "dokitool_list_platforms":
            return _tool_ok(summarize_platforms(self.client.list_platforms()))

        if name == "dokitool_inspect_media":
            env, err = self._parse_and_maybe_resolve(
                _opt_str(arguments, "url"),
                platform=_opt_str(arguments, "platform"),
                debug=False,
                resolve_item_id=_opt_str(arguments, "resolve_item_id"),
            )
            if err is not None:
                return err
            assert env is not None
            return _tool_ok(
                build_media_digest(
                    env,
                    item_offset=_opt_int(arguments, "item_offset", 0, minimum=0, maximum=100_000),
                    item_limit=_opt_int(arguments, "item_limit", DEFAULT_DIGEST_ITEM_LIMIT, minimum=1, maximum=MAX_DIGEST_ITEM_LIMIT),
                    max_description_chars=_opt_int(arguments, "max_description_chars", DEFAULT_DIGEST_DESC_CHARS, minimum=0, maximum=MAX_DIGEST_DESC_CHARS),
                    extra_secrets=self._extra_secrets(),
                )
            )

        if name == "dokitool_parse_media":
            env, err = self._parse_and_maybe_resolve(
                _opt_str(arguments, "url"),
                platform=_opt_str(arguments, "platform"),
                debug=_opt_bool(arguments, "debug", False),
                resolve_item_id=_opt_str(arguments, "resolve_item_id"),
            )
            if err is not None:
                return err
            assert env is not None
            item_offset = _opt_int(arguments, "item_offset", 0, minimum=0, maximum=100_000)
            raw_limit = arguments.get("item_limit")
            item_limit = None if raw_limit is None else _opt_int(arguments, "item_limit", 20, minimum=1, maximum=100)
            return _tool_ok(
                summarize_parse_result(
                    env,
                    extra_secrets=self._extra_secrets(),
                    item_offset=item_offset,
                    item_limit=item_limit,
                )
            )

        if name == "dokitool_extract_subtitles":
            raw_url = _opt_str(arguments, "url")
            if not raw_url or not raw_url.strip():
                return _tool_error("Missing required string argument: url", code="INVALID_INPUT")
            env = self.client.parse(raw_url.strip(), platform=_opt_str(arguments, "platform"))
            data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else None
            if data is None:
                return _tool_error("Server returned malformed parse response without data object", code="INVALID_RESPONSE")
            start_raw = arguments.get("start_sec")
            end_raw = arguments.get("end_sec")
            res = extract_subtitles_with_refresh(
                self.client,
                raw_url.strip(),
                data,
                fetcher=self.fetcher,
                lang=_opt_str(arguments, "lang"),
                track_kind=_opt_str(arguments, "track_kind") or "all",
                output_format=_opt_str(arguments, "format") or "text",
                select_all=_opt_bool(arguments, "all_tracks", False),
                list_only=_opt_bool(arguments, "list_only", False),
                max_bytes=MAX_SUBTITLE_BYTES,
                start_sec=(float(start_raw) if start_raw is not None else None),
                end_sec=(float(end_raw) if end_raw is not None else None),
                anchor_interval_sec=_opt_int(
                    arguments,
                    "anchor_interval_sec",
                    DEFAULT_ANCHOR_INTERVAL_SEC,
                    minimum=MIN_ANCHOR_INTERVAL_SEC,
                    maximum=MAX_ANCHOR_INTERVAL_SEC,
                ),
                offset_chars=_opt_int(arguments, "offset_chars", 0, minimum=0, maximum=10_000_000),
                max_chars=_opt_int(
                    arguments,
                    "max_chars",
                    DEFAULT_MCP_SUBTITLE_MAX_CHARS,
                    minimum=1,
                    maximum=HARD_MAX_SUBTITLE_CHARS,
                ),
                redact_track_urls=True,
            )
            return _tool_ok(res)

        if name == "dokitool_triage_urls":
            urls = arguments.get("urls")
            if not isinstance(urls, list):
                return _tool_error("Argument 'urls' must be an array of strings", code="INVALID_INPUT")
            allowed_workers = max_triage_workers_for_client(self.client)
            res = triage_media_urls(
                self.client,
                urls,
                platform=_opt_str(arguments, "platform"),
                max_workers=_opt_int(arguments, "max_workers", 2, minimum=1, maximum=allowed_workers),
                max_urls=MAX_TRIAGE_URLS_MCP,
                extra_secrets=self._extra_secrets(),
            )
            return _tool_ok(res)

        if name == "dokitool_download_media":
            raw_url = _opt_str(arguments, "url")
            if not raw_url or not raw_url.strip():
                return _tool_error("Missing required string argument: url", code="INVALID_INPUT")
            want_ffmpeg = _opt_bool(arguments, "mux_with_ffmpeg", False)
            hls_engine = _opt_str(arguments, "hls_engine") or "builtin"
            if (want_ffmpeg or hls_engine == "ffmpeg") and not self.allow_ffmpeg:
                return _tool_error(
                    "ffmpeg muxing/remuxing is disabled; restart MCP server with --allow-ffmpeg",
                    code="FFMPEG_DISABLED",
                    category="service_unavailable",
                    retryable=False,
                    next_steps=[
                        "Restart MCP server with --allow-ffmpeg, or select a progressive / builtin-HLS variant that does not require ffmpeg.",
                    ],
                )
            raw_item_ids = arguments.get("item_ids")
            if raw_item_ids is not None and not isinstance(raw_item_ids, list):
                return _tool_error("item_ids must be an array of item ID strings", code="INVALID_INPUT")
            assert self.output_dir is not None
            res = download_media(
                self.client,
                raw_url.strip(),
                self.output_dir,
                allow_write=self.allow_write,
                allow_ffmpeg=(self.allow_ffmpeg and (want_ffmpeg or hls_engine == "ffmpeg")),
                overwrite=_opt_bool(arguments, "overwrite", False),
                platform=_opt_str(arguments, "platform"),
                item_id=_opt_str(arguments, "item_id"),
                variant_id=_opt_str(arguments, "variant_id"),
                attachment_id=_opt_str(arguments, "attachment_id"),
                all_items=_opt_bool(arguments, "all_items", False),
                item_ids=raw_item_ids,
                filename=_opt_str(arguments, "filename"),
                include_subtitles=_opt_bool(arguments, "include_subtitles", False),
                subtitle_lang=_opt_str(arguments, "subtitle_lang"),
                subtitle_kind=_opt_str(arguments, "subtitle_kind") or "all",
                subtitle_format=_opt_str(arguments, "subtitle_format") or "vtt",
                connections=_opt_int(arguments, "connections", 4, minimum=1, maximum=16),
                resume=_opt_bool(arguments, "resume", False),
                hls_engine=hls_engine,
                subprocess_runner=self._subprocess_runner,
            )
            return _tool_ok(res)

        if name == "dokitool_build_bundle":
            raw_url = _opt_str(arguments, "url")
            if not raw_url or not raw_url.strip():
                return _tool_error("Missing required string argument: url", code="INVALID_INPUT")
            want_keyframes = _opt_bool(arguments, "extract_keyframes", False)
            want_asr = _opt_bool(arguments, "prepare_asr_audio", False)
            want_mux = _opt_bool(arguments, "mux_with_ffmpeg", False)
            want_ffmpeg = want_keyframes or want_asr or want_mux
            if want_ffmpeg and not self.allow_ffmpeg:
                return _tool_error(
                    "Local ffmpeg/ffprobe bundle processing (extract_keyframes / prepare_asr_audio / mux_with_ffmpeg) is disabled; restart MCP server with --allow-ffmpeg",
                    code="FFMPEG_DISABLED",
                    category="service_unavailable",
                    retryable=False,
                    next_steps=[
                        "Restart MCP server with --allow-ffmpeg, or omit extract_keyframes / prepare_asr_audio / mux_with_ffmpeg to build a pure-stdlib media+subtitles bundle.",
                    ],
                )
            assert self.output_dir is not None
            res = build_multimodal_bundle(
                self.client,
                raw_url.strip(),
                self.output_dir,
                allow_write=self.allow_write,
                allow_ffmpeg=(self.allow_ffmpeg and want_ffmpeg),
                overwrite=_opt_bool(arguments, "overwrite", False),
                platform=_opt_str(arguments, "platform"),
                item_id=_opt_str(arguments, "item_id"),
                all_items=_opt_bool(arguments, "all_items", False),
                variant_id=_opt_str(arguments, "variant_id"),
                prefer_compact_video=_opt_bool(arguments, "prefer_compact_video", True),
                extract_keyframes=want_keyframes,
                prepare_asr_audio=want_asr,
                include_subtitles=_opt_bool(arguments, "include_subtitles", True),
                subtitle_lang=_opt_str(arguments, "subtitle_lang"),
                subtitle_kind=_opt_str(arguments, "subtitle_kind") or "all",
                max_keyframes=_opt_int(
                    arguments,
                    "max_keyframes",
                    DEFAULT_MAX_KEYFRAMES,
                    minimum=1,
                    maximum=HARD_MAX_KEYFRAMES,
                ),
                scene_threshold=_opt_float(
                    arguments,
                    "scene_threshold",
                    DEFAULT_SCENE_THRESHOLD,
                    minimum=0.01,
                    maximum=1.0,
                ),
                min_gap_sec=_opt_float(
                    arguments,
                    "min_gap_sec",
                    DEFAULT_MIN_GAP_SEC,
                    minimum=0.0,
                    maximum=60.0,
                ),
                max_asr_wav_bytes=_opt_int(
                    arguments,
                    "max_asr_wav_bytes",
                    DEFAULT_MAX_ASR_WAV_BYTES,
                    minimum=1,
                    maximum=HARD_MAX_ASR_WAV_BYTES,
                ),
                max_bundle_bytes=_opt_int(
                    arguments,
                    "max_bundle_bytes",
                    DEFAULT_MAX_BUNDLE_BYTES,
                    minimum=1,
                    maximum=HARD_MAX_BUNDLE_BYTES,
                ),
                which_fn=self._which_fn,
                subprocess_runner=self._subprocess_runner,
            )
            manifest = res.get("manifest") if isinstance(res.get("manifest"), dict) else {}
            return _tool_ok(
                {
                    "status": manifest.get("status", "ok"),
                    "bundle_dir": res.get("bundle_dir"),
                    "manifest_path": res.get("manifest_path"),
                    "manifest": manifest,
                }
            )

        return _tool_error(f"Unknown tool: {name}", code="UNKNOWN_TOOL")

    def handle_request(self, request: dict[str, Any]) -> dict[str, Any] | None:
        if not isinstance(request, dict):
            return _jsonrpc_error(None, -32600, "Invalid Request")
        req_id = request.get("id")
        is_notification = "id" not in request
        method = request.get("method")
        raw_params = request.get("params")
        if raw_params is not None and not isinstance(raw_params, dict):
            return None if is_notification else _jsonrpc_error(req_id, -32602, "Invalid params: expected object")
        params = raw_params if isinstance(raw_params, dict) else {}

        if not isinstance(method, str) or not method:
            return None if is_notification else _jsonrpc_error(req_id, -32600, "Invalid Request: missing method")

        if method.startswith("notifications/"):
            return None

        if is_notification:
            # Never execute RPC requests (especially tools/call with side effects) as notifications without an id.
            return None

        if method == "initialize":
            proto = negotiate_protocol_version(params.get("protocolVersion"))
            self.negotiated_protocol_version = proto
            return _jsonrpc_result(req_id, {
                "protocolVersion": proto,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": SERVER_INFO,
            })

        if method == "ping":
            return _jsonrpc_result(req_id, {})

        if method == "tools/list":
            return _jsonrpc_result(req_id, {"tools": self.tool_definitions()})

        if method == "tools/call":
            name = params.get("name")
            arguments = params.get("arguments")
            if not isinstance(name, str) or not name:
                return _jsonrpc_error(req_id, -32602, "Invalid params: missing tool name")
            if arguments is None:
                arguments = {}
            if not isinstance(arguments, dict):
                return _jsonrpc_error(req_id, -32602, "Invalid params: arguments must be an object")

            if name in ("dokitool_download_media", "dokitool_build_bundle") and not (
                self.allow_write and self.output_dir is not None
            ):
                return _jsonrpc_error(
                    req_id,
                    -32602,
                    f"Tool '{name}' is disabled in read-only mode (start with --allow-write --output-dir)",
                )
            known_names = {tool["name"] for tool in self.tool_definitions()}
            if name not in known_names:
                return _jsonrpc_error(
                    req_id, -32602, f"Unknown or disabled tool: {name}", extra_secrets=self._extra_secrets()
                )

            secrets_tuple = self._extra_secrets()
            try:
                result = self._call_tool(name, arguments)
            except SecurityError as exc:
                result = _tool_error(str(exc), code="SECURITY_ERROR", extra_secrets=secrets_tuple)
            except DokiToolAPIError as exc:
                guidance = getattr(exc, "guidance", None) or {}
                result = _tool_error(
                    str(exc),
                    code=exc.code,
                    category=guidance.get("category"),
                    retryable=guidance.get("retryable"),
                    next_steps=guidance.get("next_steps"),
                    egress_scope=getattr(exc, "egress_scope", None),
                    extra_secrets=secrets_tuple,
                )
            except ValueError as exc:
                result = _tool_error(
                    str(exc), code="INVALID_INPUT", category="invalid_input", retryable=False,
                    extra_secrets=secrets_tuple,
                )
            except DownloadError as exc:
                result = _tool_error(
                    str(exc),
                    code=getattr(exc, "code", "TOOL_ERROR") or "TOOL_ERROR",
                    category=getattr(exc, "category", None),
                    retryable=getattr(exc, "retryable", None),
                    next_steps=([exc.next_step] if getattr(exc, "next_step", None) else None),
                    extra_secrets=secrets_tuple,
                )
            except SubtitleDownloadError as exc:
                result = _tool_error(
                    str(exc),
                    code=exc.code or "SUBTITLE_FETCH_FAILED",
                    category=exc.category,
                    retryable=exc.retryable,
                    next_steps=(exc.next_steps or None),
                    extra_secrets=secrets_tuple,
                )
            except FileLockTimeoutError as exc:
                result = _tool_error(
                    str(exc),
                    code=exc.code,
                    category=exc.category,
                    retryable=exc.retryable,
                    next_steps=[exc.next_step],
                    extra_secrets=secrets_tuple,
                )
            except (OSError, RuntimeError) as exc:
                result = _tool_error(str(exc), code="TOOL_ERROR", extra_secrets=secrets_tuple)
            except Exception as exc:
                result = _tool_error(
                    f"Unexpected tool failure ({type(exc).__name__}): {exc}",
                    code="INTERNAL_ERROR",
                    extra_secrets=secrets_tuple,
                )
            return _jsonrpc_result(req_id, result)

        return _jsonrpc_error(req_id, -32601, f"Method not found: {method}", extra_secrets=self._extra_secrets())

    def handle_message(self, raw_line: str) -> dict[str, Any] | None:
        if len(raw_line.encode("utf-8", errors="ignore")) > MAX_MCP_LINE_BYTES:
            return _jsonrpc_error(None, -32600, f"Request exceeds maximum line size ({MAX_MCP_LINE_BYTES} bytes)")
        text = raw_line.strip()
        if not text:
            return None
        try:
            payload = json.loads(text)
        except ValueError:
            return _jsonrpc_error(None, -32700, "Parse error")
        return self.handle_request(payload)

    def serve_forever(
        self,
        stdin: TextIO | None = None,
        stdout: TextIO | None = None,
        stderr: TextIO | None = None,
    ) -> int:
        in_stream = sys.stdin if stdin is None else stdin
        out_stream = sys.stdout if stdout is None else stdout
        err_stream = sys.stderr if stderr is None else stderr

        mode = "read-write" if self.allow_write else "read-only"
        err_stream.write(
            f"[dokitool-agent] MCP stdio server ready (mode={mode}, ffmpeg={self.allow_ffmpeg}, "
            f"client_parse={getattr(self.client, 'client_parse_mode', 'auto')}, "
            f"max_concurrency={self.max_concurrency}, api={self.client.api_base})\n"
        )
        err_stream.flush()

        def _emit_response(resp: dict[str, Any] | None) -> None:
            if resp is None:
                return
            frame = json.dumps(resp, ensure_ascii=False, separators=(",", ":")) + "\n"
            with self._stdout_lock:
                out_stream.write(frame)
                out_stream.flush()

        if self.max_concurrency <= 1:
            while True:
                chunk = in_stream.readline(MAX_MCP_LINE_BYTES + 1)
                if not chunk:
                    break
                if len(chunk) > MAX_MCP_LINE_BYTES and not chunk.endswith("\n"):
                    while True:
                        discard = in_stream.readline(MAX_MCP_LINE_BYTES)
                        if not discard or discard.endswith("\n"):
                            break
                    response: dict[str, Any] | None = _jsonrpc_error(
                        None, -32600, f"Request exceeds maximum line size ({MAX_MCP_LINE_BYTES} bytes)"
                    )
                else:
                    response = self.handle_message(chunk)
                _emit_response(response)
            return 0

        # Bounded concurrent execution with backpressure semaphore, stdout frame lock,
        # synchronous initialize barrier, and graceful EOF drain before returning.
        inflight_sem = threading.Semaphore(self.max_concurrency * 2)
        pending_lock = threading.Lock()
        pending_futures: set[Future[None]] = set()

        def _drain_pending() -> None:
            with pending_lock:
                snapshot = list(pending_futures)
            for f in snapshot:
                try:
                    f.result()
                except Exception:
                    pass

        with ThreadPoolExecutor(max_workers=self.max_concurrency) as pool:
            def _dispatch_request(payload: dict[str, Any]) -> None:
                try:
                    resp = self.handle_request(payload)
                    _emit_response(resp)
                finally:
                    inflight_sem.release()

            while True:
                chunk = in_stream.readline(MAX_MCP_LINE_BYTES + 1)
                if not chunk:
                    break
                if len(chunk) > MAX_MCP_LINE_BYTES and not chunk.endswith("\n"):
                    while True:
                        discard = in_stream.readline(MAX_MCP_LINE_BYTES)
                        if not discard or discard.endswith("\n"):
                            break
                    _emit_response(
                        _jsonrpc_error(
                            None, -32600, f"Request exceeds maximum line size ({MAX_MCP_LINE_BYTES} bytes)"
                        )
                    )
                    continue
                if len(chunk.encode("utf-8", errors="ignore")) > MAX_MCP_LINE_BYTES:
                    _emit_response(
                        _jsonrpc_error(
                            None, -32600, f"Request exceeds maximum line size ({MAX_MCP_LINE_BYTES} bytes)"
                        )
                    )
                    continue
                text = chunk.strip()
                if not text:
                    continue
                try:
                    payload = json.loads(text)
                except ValueError:
                    _emit_response(_jsonrpc_error(None, -32700, "Parse error"))
                    continue
                if not isinstance(payload, dict):
                    _emit_response(_jsonrpc_error(None, -32600, "Invalid Request"))
                    continue
                method = payload.get("method")
                if method == "initialize":
                    _drain_pending()
                    _emit_response(self.handle_request(payload))
                    continue
                if method == "tools/call" and "id" in payload:
                    inflight_sem.acquire()
                    fut = pool.submit(_dispatch_request, payload)
                    with pending_lock:
                        pending_futures.add(fut)
                    def _cleanup_fut(done_fut: Future[None]) -> None:
                        with pending_lock:
                            pending_futures.discard(done_fut)
                    fut.add_done_callback(_cleanup_fut)
                else:
                    _emit_response(self.handle_request(payload))
            _drain_pending()
        return 0


def main(argv: list[str] | None = None) -> int:
    raw = list(sys.argv[1:] if argv is None else argv)
    if __package__:
        from .cli import main as cli_main
    else:
        from cli import main as cli_main
    return cli_main(["mcp", *raw])


if __name__ == "__main__":
    raise SystemExit(main())
