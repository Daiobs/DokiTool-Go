"""Pure-stdlib JSON-RPC 2.0 stdio MCP server for dokitool-agent.

100% read-only by default. File writes and ffmpeg execution require explicit opt-in flags.
Stdout emits strictly newline-delimited JSON-RPC 2.0 responses; diagnostics go to stderr.
"""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
from typing import Any, Callable, TextIO

from api_client import DokiToolAPIError, DokiToolClient, summarize_parse_result, summarize_platforms
from downloader import DownloadError, download_media
from security import AGENT_VERSION, MAX_SUBTITLE_BYTES, SafeHTTPFetcher, SecurityError, redact_sensitive, validate_output_dir
from subtitles import extract_subtitles_from_data

MCP_PROTOCOL_VERSION = "2024-11-05"
SERVER_INFO = {"name": "dokitool-agent", "version": AGENT_VERSION}
MAX_MCP_LINE_BYTES = 1024 * 1024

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
        "name": "dokitool_parse_media",
        "description": "Parse a single share URL or share text into normalized Unified-v1 media items, variants, and subtitle track metadata (read-only).",
        "annotations": dict(_READ_ONLY_ANNOTATIONS),
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Share URL or share text containing a URL."},
                "platform": {"type": "string", "description": "Optional platform ID (omit or 'all' for auto-routing)."},
                "debug": {"type": "boolean", "description": "Include full diagnostic variants view."},
                "resolve_item_id": {"type": "string", "description": "Optional deferred item_id to resolve via /api/resolve."},
            },
            "required": ["url"],
            "additionalProperties": False,
        },
    },
    {
        "name": "dokitool_extract_subtitles",
        "description": "Discover and directly fetch public subtitle tracks (<= 5 MiB per track / <= 10 MiB total cap, zero-Cookie, anti-SSRF) rendered as plain text, VTT, SRT, or raw (read-only).",
        "annotations": dict(_READ_ONLY_ANNOTATIONS),
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Share URL or share text containing a URL."},
                "platform": {"type": "string", "description": "Optional platform ID."},
                "lang": {"type": "string", "description": "Preferred BCP-47 language code or comma-separated priority list (e.g. 'zh,en')."},
                "track_kind": {"type": "string", "enum": ["all", "manual", "auto"], "default": "all"},
                "format": {"type": "string", "enum": ["text", "vtt", "srt", "raw"], "default": "text"},
                "all_tracks": {"type": "boolean", "default": False},
                "list_only": {"type": "boolean", "default": False},
            },
            "required": ["url"],
            "additionalProperties": False,
        },
    },
)

_DOWNLOAD_TOOL: dict[str, Any] = {
    "name": "dokitool_download_media",
    "description": "Download media (and optional subtitles) directly from CDN into the server's configured jailed --output-dir (explicit opt-in only; no-clobber by default unless overwrite=true; set mux_with_ffmpeg=true to merge DASH mux or split video-only streams with best companion audio).",
    "annotations": dict(_WRITE_ANNOTATIONS),
    "inputSchema": {
        "type": "object",
        "properties": {
            "url": {"type": "string", "description": "Share URL or share text."},
            "platform": {"type": "string", "description": "Optional platform ID."},
            "item_id": {"type": "string", "description": "Optional item ID to download."},
            "variant_id": {"type": "string", "description": "Optional variant ID to download."},
            "filename": {"type": "string", "description": "Optional target basename strictly inside --output-dir (passive media/subtitle extension, no slashes or '..')."},
            "overwrite": {"type": "boolean", "default": False, "description": "Allow replacing an existing target file inside --output-dir (default: false, no-clobber)."},
            "include_subtitles": {"type": "boolean", "default": False},
            "subtitle_lang": {"type": "string"},
            "subtitle_kind": {"type": "string", "enum": ["all", "manual", "auto"], "default": "all"},
            "subtitle_format": {"type": "string", "enum": ["text", "vtt", "srt", "raw"], "default": "vtt"},
            "mux_with_ffmpeg": {"type": "boolean", "default": False},
            "connections": {"type": "integer", "minimum": 1, "maximum": 16, "default": 4},
            "resume": {"type": "boolean", "default": False},
            "hls_engine": {"type": "string", "enum": ["builtin", "ffmpeg"], "default": "builtin"},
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
    extra_secrets: tuple[str, ...] = (),
) -> dict[str, Any]:
    safe_msg = redact_sensitive(message, extra_secrets=extra_secrets)
    err_obj: dict[str, Any] = {"code": code, "message": safe_msg}
    if category:
        err_obj["category"] = category
    if retryable is not None:
        err_obj["retryable"] = bool(retryable)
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


class DokiToolMCPServer:
    """Stdio MCP server exposing read-only DokiTool tools by default, with explicit opt-in write."""

    def __init__(
        self,
        client: DokiToolClient,
        *,
        allow_write: bool = False,
        output_dir: Path | None = None,
        allow_ffmpeg: bool = False,
        fetcher: SafeHTTPFetcher | None = None,
        subprocess_runner: Callable[..., Any] = subprocess.run,
    ) -> None:
        if allow_write and output_dir is None:
            raise SecurityError("--allow-write requires --output-dir")
        if output_dir is not None and not allow_write:
            raise SecurityError("--output-dir requires --allow-write")
        if allow_ffmpeg and not (allow_write and output_dir is not None):
            raise SecurityError("--allow-ffmpeg requires both --allow-write and --output-dir")

        self.client = client
        self.allow_write = bool(allow_write and output_dir is not None)
        self.output_dir = validate_output_dir(output_dir, create=True) if self.allow_write and output_dir else None
        self.allow_ffmpeg = bool(allow_ffmpeg and self.allow_write)
        self.fetcher = fetcher or client.fetcher
        self._subprocess_runner = subprocess_runner

    def _extra_secrets(self) -> tuple[str, ...]:
        fn = getattr(self.client, "_extra_secrets", None)
        return tuple(fn()) if callable(fn) else ()

    def tool_definitions(self) -> list[dict[str, Any]]:
        tools = [dict(tool) for tool in _READ_ONLY_TOOLS]
        if self.allow_write and self.output_dir is not None:
            tools.append(dict(_DOWNLOAD_TOOL))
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
            allowed_enum = spec.get("enum")
            if allowed_enum is not None and val not in allowed_enum:
                raise ValueError(f"Argument '{key}' must be one of {', '.join(str(x) for x in allowed_enum)}")

    def _call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        tool_def = next((t for t in self.tool_definitions() if t["name"] == name), None)
        if tool_def is None:
            return _tool_error(f"Unknown tool: {name}", code="UNKNOWN_TOOL")
        self._validate_tool_arguments(tool_def, arguments)

        if name == "dokitool_list_platforms":
            return _tool_ok(summarize_platforms(self.client.list_platforms()))

        if name == "dokitool_parse_media":
            raw_url = _opt_str(arguments, "url")
            if not raw_url or not raw_url.strip():
                return _tool_error("Missing required string argument: url", code="INVALID_INPUT")
            env = self.client.parse(
                raw_url.strip(),
                platform=_opt_str(arguments, "platform"),
                debug=_opt_bool(arguments, "debug", False),
            )
            data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else None
            if data is None:
                return _tool_error("Server returned malformed parse response without data object", code="INVALID_RESPONSE")
            resolve_item_id = _opt_str(arguments, "resolve_item_id")
            if resolve_item_id and resolve_item_id.strip():
                raw_items = data.get("items")
                items = raw_items if isinstance(raw_items, list) else []
                target = next((it for it in items if isinstance(it, dict) and it.get("id") == resolve_item_id), None)
                if target is None:
                    return _tool_error(
                        f"Item not found: {resolve_item_id}",
                        code="CONTENT_UNAVAILABLE",
                        category="content_unavailable",
                        retryable=False,
                        next_steps=["Call dokitool_parse_media without resolve_item_id to inspect available item IDs."],
                    )
                resolve_url = target.get("resolve_url") if isinstance(target, dict) else None
                if target.get("state") == "deferred" and isinstance(resolve_url, str) and resolve_url.strip():
                    env = self.client.resolve(resolve_url)
            return _tool_ok(summarize_parse_result(env, extra_secrets=self._extra_secrets()))

        if name == "dokitool_extract_subtitles":
            raw_url = _opt_str(arguments, "url")
            if not raw_url or not raw_url.strip():
                return _tool_error("Missing required string argument: url", code="INVALID_INPUT")
            env = self.client.parse(raw_url.strip(), platform=_opt_str(arguments, "platform"))
            data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else None
            if data is None:
                return _tool_error("Server returned malformed parse response without data object", code="INVALID_RESPONSE")
            res = extract_subtitles_from_data(
                data,
                self.fetcher,
                lang=_opt_str(arguments, "lang"),
                track_kind=_opt_str(arguments, "track_kind") or "all",
                output_format=_opt_str(arguments, "format") or "text",
                select_all=_opt_bool(arguments, "all_tracks", False),
                list_only=_opt_bool(arguments, "list_only", False),
                max_bytes=MAX_SUBTITLE_BYTES,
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
            client_proto = params.get("protocolVersion")
            proto = client_proto if isinstance(client_proto, str) and client_proto.strip() else MCP_PROTOCOL_VERSION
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

            if name == "dokitool_download_media" and not (self.allow_write and self.output_dir is not None):
                return _jsonrpc_error(
                    req_id,
                    -32602,
                    "Tool 'dokitool_download_media' is disabled in read-only mode (start with --allow-write --output-dir)",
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
            f"[dokitool-agent] MCP stdio server ready (mode={mode}, ffmpeg={self.allow_ffmpeg}, api={self.client.api_base})\n"
        )
        err_stream.flush()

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
            if response is not None:
                out_stream.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n")
                out_stream.flush()
        return 0
