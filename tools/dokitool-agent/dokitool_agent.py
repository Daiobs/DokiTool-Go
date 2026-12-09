#!/usr/bin/env python3
"""Executable entrypoint and high-level Python facade for tools/dokitool-agent.

Zero third-party dependencies (Python 3.9+ standard library only).
Run directly from any working directory:
    python3 tools/dokitool-agent/dokitool_agent.py platforms
    python3 tools/dokitool-agent/dokitool_agent.py parse <share_url>
    python3 tools/dokitool-agent/dokitool_agent.py subtitles <share_url> --lang zh
    python3 tools/dokitool-agent/dokitool_agent.py mcp
"""
from __future__ import annotations

import os
from pathlib import Path
import sys
from typing import Any, Sequence

if __package__:
    from .api_client import (
        DokiToolClient,
        build_media_digest,
        summarize_parse_result,
        summarize_platforms,
        triage_media_urls,
    )
    from .cli import main as cli_main
    from .mcp_server import (
        DEFAULT_MCP_MAX_CONCURRENCY,
        DokiToolMCPServer,
        MCP_PROTOCOL_VERSION,
        SUPPORTED_MCP_PROTOCOL_VERSIONS,
    )
    from .security import AGENT_VERSION, DEFAULT_API_BASE, MAX_SUBTITLE_BYTES, SafeHTTPFetcher
    from .subtitles import extract_subtitles_from_data
else:
    _AGENT_DIR = str(Path(__file__).resolve().parent)
    if _AGENT_DIR not in sys.path:
        sys.path.insert(0, _AGENT_DIR)

    from api_client import (
        DokiToolClient,
        build_media_digest,
        summarize_parse_result,
        summarize_platforms,
        triage_media_urls,
    )
    from cli import main as cli_main
    from mcp_server import (
        DEFAULT_MCP_MAX_CONCURRENCY,
        DokiToolMCPServer,
        MCP_PROTOCOL_VERSION,
        SUPPORTED_MCP_PROTOCOL_VERSIONS,
    )
    from security import AGENT_VERSION, DEFAULT_API_BASE, MAX_SUBTITLE_BYTES, SafeHTTPFetcher
    from subtitles import extract_subtitles_from_data

__version__ = AGENT_VERSION
__all__ = (
    "__version__",
    "DEFAULT_API_BASE",
    "MCP_PROTOCOL_VERSION",
    "SUPPORTED_MCP_PROTOCOL_VERSIONS",
    "DokiToolClient",
    "DokiToolMCPServer",
    "SafeHTTPFetcher",
    "create_client",
    "create_mcp_server",
    "inspect_media_url",
    "parse_and_summarize",
    "build_media_digest",
    "triage_media_urls",
    "extract_subtitles_for_url",
    "summarize_platforms",
    "main",
)


def create_client(
    api_base: str | None = None,
    *,
    timeout: float = 60.0,
    max_retries: int = 3,
    no_proxy: bool = False,
    client_parse_mode: str | None = None,
) -> DokiToolClient:
    """Create an env-authenticated DokiToolClient using DOKITOOL_API_BASE/DOKITOOL_API_TOKEN."""
    resolved_base = api_base or os.environ.get("DOKITOOL_API_BASE", DEFAULT_API_BASE)
    return DokiToolClient(
        api_base=resolved_base,
        timeout=timeout,
        max_retries=max_retries,
        no_proxy=no_proxy,
        client_parse_mode=client_parse_mode,
    )


def create_mcp_server(
    *,
    api_base: str | None = None,
    timeout: float = 60.0,
    no_proxy: bool = False,
    client_parse_mode: str | None = None,
    allow_write: bool = False,
    output_dir: str | Path | None = None,
    allow_ffmpeg: bool = False,
    allow_anonymous_hosted: bool = False,
    max_concurrency: int = DEFAULT_MCP_MAX_CONCURRENCY,
) -> DokiToolMCPServer:
    """Create a read-only-by-default stdio MCP server (writes/ffmpeg require explicit opt-in)."""
    client = create_client(
        api_base=api_base,
        timeout=timeout,
        no_proxy=no_proxy,
        client_parse_mode=client_parse_mode,
    )
    resolved_out = Path(output_dir) if output_dir is not None else None
    return DokiToolMCPServer(
        client,
        allow_write=allow_write,
        output_dir=resolved_out,
        allow_ffmpeg=allow_ffmpeg,
        allow_anonymous_hosted=allow_anonymous_hosted,
        max_concurrency=max_concurrency,
    )


def inspect_media_url(
    url: str,
    *,
    platform: str | None = None,
    item_offset: int = 0,
    item_limit: int = 20,
    max_description_chars: int = 2000,
    client: DokiToolClient | None = None,
) -> dict[str, Any]:
    """Parse a share URL and return a high-density, signed-URL-free media digest."""
    active_client = client or create_client()
    envelope = active_client.parse(url, platform=platform, debug=False)
    return build_media_digest(
        envelope,
        item_offset=item_offset,
        item_limit=item_limit,
        max_description_chars=max_description_chars,
        extra_secrets=active_client._extra_secrets(),
    )


def parse_and_summarize(
    url: str,
    *,
    platform: str | None = None,
    debug: bool = False,
    include_raw: bool = False,
    client: DokiToolClient | None = None,
) -> dict[str, Any]:
    """Parse a single share URL and return a normalized Unified-v1 summary."""
    active_client = client or create_client()
    envelope = active_client.parse(url, platform=platform, debug=debug)
    return summarize_parse_result(envelope, include_raw=include_raw)


def extract_subtitles_for_url(
    url: str,
    *,
    platform: str | None = None,
    lang: str | None = None,
    track_kind: str = "all",
    output_format: str = "text",
    select_all: bool = False,
    list_only: bool = False,
    client: DokiToolClient | None = None,
) -> dict[str, Any]:
    """Parse a URL and extract matching public subtitle tracks directly on the client."""
    active_client = client or create_client()
    envelope = active_client.parse(url, platform=platform)
    return extract_subtitles_from_data(
        envelope["data"],
        active_client.fetcher,
        lang=lang,
        track_kind=track_kind,
        output_format=output_format,
        select_all=select_all,
        list_only=list_only,
        max_bytes=MAX_SUBTITLE_BYTES,
    )


def main(argv: Sequence[str] | None = None) -> int:
    return cli_main(argv)


if __name__ == "__main__":
    raise SystemExit(main())
