"""Zero-dependency DokiTool Unified Media v1 Agent CLI & default read-only stdio MCP server.

Python 3.9+ standard library only (zero third-party runtime dependencies).
"""
from __future__ import annotations

from .api_client import (
    DokiToolClient,
    build_media_digest,
    summarize_parse_result,
    summarize_platforms,
    triage_media_urls,
)
from .cli import main
from .dokitool_agent import (
    create_client,
    create_mcp_server,
    extract_subtitles_for_url,
    inspect_media_url,
    parse_and_summarize,
)
from .mcp_server import DokiToolMCPServer, MCP_PROTOCOL_VERSION, SUPPORTED_MCP_PROTOCOL_VERSIONS
from .security import AGENT_VERSION, DEFAULT_API_BASE, SafeHTTPFetcher

__version__ = AGENT_VERSION
__all__ = (
    "__version__",
    "AGENT_VERSION",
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
    "summarize_parse_result",
    "summarize_platforms",
    "main",
)
