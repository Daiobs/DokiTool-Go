"""Offline tests for PEP 517 packaging hygiene, MCP negotiation, hosted token guard,
high-density media digest, ASR audio selection, windowed subtitles, and batch triage.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import threading
import unittest
from unittest import mock
import urllib.parse

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import api_client  # noqa: E402
import cli  # noqa: E402
import mcp_server  # noqa: E402
import security  # noqa: E402
import subtitles  # noqa: E402


def _build_540p_bilibili_envelope(base_url: str, *, active_index: int = 1) -> dict:
    items = []
    item_ids = []
    for i in range(1, 541):
        iid = f"BV14J4114768-p{i}"
        item_ids.append(iid)
        if i == active_index + 1:
            items.append({
                "id": iid,
                "type": "video",
                "state": "ready",
                "title": f"Episode {i:03d} Active",
                "duration_ms": 480_280,
                "default": {
                    "variant_id": "prog-720p",
                    "source_id": "origin-1",
                    "url": f"{base_url}/cdn/ep{i}.mp4?sig=VERY_LONG_SIGNED_QUERY_" + ("A" * 600),
                    "access": "direct",
                },
                "variants": [
                    {
                        "id": "prog-720p",
                        "label": "720p",
                        "state": "ready",
                        "metadata": {
                            "width": 1280, "height": 720, "fps": 30, "has_audio": True,
                            "extension": "mp4", "mime_type": "video/mp4", "size_bytes": 45_000_000,
                        },
                        "delivery": {
                            "kind": "file",
                            "sources": [{"id": "origin-1", "url": f"{base_url}/cdn/ep{i}.mp4?sig=SECRET", "access": "direct", "size_bytes": 45_000_000}],
                        },
                    },
                    {
                        "id": "dash-1080p",
                        "label": "1080p",
                        "state": "ready",
                        "metadata": {"width": 1920, "height": 1080, "fps": 30, "has_audio": True, "extension": "mp4"},
                        "delivery": {
                            "kind": "mux",
                            "resources": [
                                {"id": "v", "role": "video", "delivery": {"kind": "file", "sources": [{"url": f"{base_url}/cdn/v.m4s?sig=SECRET"}]}},
                                {"id": "a", "role": "audio", "delivery": {"kind": "file", "sources": [{"url": f"{base_url}/cdn/a.m4s?sig=SECRET"}]}},
                            ],
                        },
                    },
                ],
            })
        else:
            items.append({
                "id": iid,
                "type": "video",
                "state": "deferred",
                "title": f"Episode {i:03d} Lesson",
                "duration_ms": 300_000,
                "default": None,
                "default_unavailable_reason": "needs_resolve",
                "resolve_url": f"/api/resolve?schema_version=1.0&platform=bilibili&url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV14J4114768&item_id={iid}",
            })
    return {
        "schema_version": "1.0",
        "code": "OK",
        "data": {
            "platform": "bilibili",
            "content_id": "BV14J4114768",
            "title": "Python 540-Part Complete Course",
            "description": "Full course syllabus with https://example.org/syllabus?part=1 and notes.",
            "published_at": "2019-12-21T15:48:07Z",
            "author": {"id": "12345", "name": "CourseAuthor"},
            "source_url": "https://www.bilibili.com/video/BV14J4114768",
            "cover": {"url": f"{base_url}/cdn/cover.jpg?sig=SECRET"},
            "statistics": {
                "views": {"value": 987654, "state": "known"},
                "likes": {"value": 12345, "state": "known"},
                "shares": {"value": 999, "state": "unverified"},
            },
            "tags": ["python", "tutorial", "python"],
            "default_item_id": f"BV14J4114768-p{active_index + 1}",
            "groups": [{"id": "parts", "kind": "multipart", "complete": True, "total_count": 540, "item_ids": item_ids}],
            "items": items,
            "attachments": [
                {
                    "id": f"bilibili-audio-p{active_index + 1}",
                    "role": "background_audio",
                    "title": "Course Audio",
                    "resource": {
                        "id": "res-bgm",
                        "role": "audio",
                        "metadata": {"extension": "m4a", "audio_bitrate_bps": 64000},
                        "delivery": {"kind": "file", "sources": [{"url": f"{base_url}/cdn/bgm.m4a?sig=SECRET"}]},
                    },
                },
                {
                    "id": "bilibili-audio-p999",
                    "role": "background_audio",
                    "title": "Wrong Episode Audio",
                    "resource": {
                        "id": "res-bgm-wrong",
                        "role": "audio",
                        "metadata": {"extension": "m4a", "audio_bitrate_bps": 32000},
                        "delivery": {"kind": "file", "sources": [{"url": f"{base_url}/cdn/wrong.m4a?sig=SECRET"}]},
                    },
                },
            ],
        },
    }


def _build_long_vtt(cue_count: int = 360, step_sec: int = 20) -> str:
    """Build a synthetic 2-hour WebVTT transcript (360 cues x 20s = 7200s)."""
    blocks = ["WEBVTT"]
    for i in range(cue_count):
        start_s = i * step_sec
        end_s = start_s + step_sec - 1
        sh, rem = divmod(start_s, 3600)
        sm, ss = divmod(rem, 60)
        eh, erem = divmod(end_s, 3600)
        em, es = divmod(erem, 60)
        blocks.append(
            f"{sh:02d}:{sm:02d}:{ss:02d}.000 --> {eh:02d}:{em:02d}:{es:02d}.000\n"
            f"Segment {i:03d}: discussing architecture point {i} in detail."
        )
    return "\n\n".join(blocks) + "\n"


class _IngestionMockHandler(BaseHTTPRequestHandler):
    base_url = ""
    parse_calls: list[str] = []

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        if parsed.path == "/api/parse":
            target = (qs.get("url") or [""])[0]
            self.parse_calls.append(target)
            if "auth401" in target:
                self._send_json(401, {
                    "schema_version": "1.0",
                    "code": "INVALID_INPUT",
                    "error": {"code": "INVALID_INPUT", "message": "Invalid Bearer token", "retryable": False},
                })
                return
            if "missing404" in target:
                self._send_json(404, {
                    "schema_version": "1.0",
                    "code": "CONTENT_UNAVAILABLE",
                    "error": {"code": "CONTENT_UNAVAILABLE", "message": "Deleted post", "retryable": False},
                })
                return
            if "bilibili540" in target:
                active = 299 if "p=300" in target else 1
                self._send_json(200, _build_540p_bilibili_envelope(self.base_url, active_index=active))
                return
            if "longsub" in target:
                self._send_json(200, {
                    "schema_version": "1.0",
                    "code": "OK",
                    "data": {
                        "platform": "youtube",
                        "content_id": "long1234567",
                        "title": "2-Hour Systems Talk",
                        "description": "Deep dive into distributed systems.",
                        "published_at": "2026-10-01T12:00:00Z",
                        "author": {"id": "ch1", "name": "SysConf"},
                        "source_url": "https://www.youtube.com/watch?v=long1234567",
                        "items": [{
                            "id": "v1",
                            "type": "video",
                            "state": "ready",
                            "duration_ms": 7_200_000,
                            "default": {"variant_id": "v-360p", "url": f"{self.base_url}/cdn/v360.mp4?sig=SECRET"},
                            "variants": [
                                {
                                    "id": "v-360p", "label": "360p", "state": "ready",
                                    "metadata": {"width": 640, "height": 360, "has_audio": True, "extension": "mp4", "size_bytes": 120_000_000},
                                    "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/v360.mp4?sig=SECRET", "size_bytes": 120_000_000}]},
                                },
                                {
                                    "id": "a-dub-low", "label": "Spanish Dub 48k", "state": "ready",
                                    "metadata": {"extension": "m4a", "mime_type": "audio/mp4", "audio_language": "es", "audio_language_role": "alternate", "audio_bitrate_bps": 48_000, "size_bytes": 4_000_000},
                                    "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/a_es.m4a?sig=SECRET", "size_bytes": 4_000_000}]},
                                },
                                {
                                    "id": "a-orig-64k", "label": "English Original 64k", "state": "ready",
                                    "metadata": {"extension": "m4a", "mime_type": "audio/mp4", "audio_language": "en-US", "audio_language_role": "main", "audio_bitrate_bps": 64_000, "size_bytes": 6_000_000},
                                    "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/a_en64.m4a?sig=SECRET", "size_bytes": 6_000_000}]},
                                },
                                {
                                    "id": "a-orig-128k", "label": "English Original 128k", "state": "ready",
                                    "metadata": {"extension": "m4a", "mime_type": "audio/mp4", "audio_language": "en-US", "audio_language_role": "main", "audio_bitrate_bps": 128_000, "size_bytes": 12_000_000},
                                    "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/a_en128.m4a?sig=SECRET", "size_bytes": 12_000_000}]},
                                },
                            ],
                        }],
                        "attachments": [{
                            "id": "sub-en",
                            "role": "subtitle",
                            "language": "en",
                            "title": "English",
                            "track_kind": "manual",
                            "resource": {
                                "id": "res-sub-en",
                                "role": "subtitle",
                                "metadata": {"extension": "vtt", "mime_type": "text/vtt"},
                                "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/long.vtt?sig=SECRET_TIMEDTEXT"}]},
                            },
                        }],
                    },
                })
                return
            self._send_json(200, {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "xhs999",
                    "title": "XHS Note Title",
                    "description": "Detailed Xiaohongshu photo note caption with tips.",
                    "published_at": "2026-11-04T00:35:09Z",
                    "author": {"id": "u1", "name": "NoteCreator"},
                    "source_url": "https://www.xiaohongshu.com/explore/xhs999",
                    "items": [
                        {
                            "id": f"image-{i}",
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "url": f"{self.base_url}/cdn/img{i}.jpg?sig=IMG_SECRET"},
                            "variants": [{
                                "id": "orig",
                                "label": "Original",
                                "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/img{i}.jpg?sig=IMG_SECRET"}]},
                            }],
                        }
                        for i in range(1, 10)
                    ],
                },
            })
            return

        if parsed.path == "/cdn/long.vtt":
            body = _build_long_vtt().encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/vtt")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_response(404)
        self.end_headers()


class PackagingAndProtocolTests(unittest.TestCase):
    def test_pyproject_toml_zero_dep_and_ssot_metadata(self) -> None:
        pyproject = AGENT_DIR / "pyproject.toml"
        self.assertTrue(pyproject.is_file(), "tools/dokitool-agent/pyproject.toml must exist")
        text = pyproject.read_text(encoding="utf-8")
        self.assertIn('name = "dokitool-agent"', text)
        self.assertIn('requires-python = ">=3.9"', text)
        self.assertIn("dependencies = []", text)
        self.assertIn('dynamic = ["version"]', text)
        self.assertIn('version = { attr = "dokitool_agent.security.AGENT_VERSION" }', text)
        self.assertIn('dokitool-agent = "dokitool_agent.cli:main"', text)
        self.assertIn('packages = ["dokitool_agent"]', text)
        self.assertIn('dokitool_agent = "."', text)
        self.assertTrue((AGENT_DIR / "__init__.py").is_file())
        self.assertTrue((AGENT_DIR / "__main__.py").is_file())

    def test_mcp_protocol_version_negotiation_is_spec_compliant(self) -> None:
        self.assertEqual(mcp_server.negotiate_protocol_version("2024-11-05"), "2024-11-05")
        self.assertEqual(mcp_server.negotiate_protocol_version("2025-03-26"), "2025-03-26")
        self.assertEqual(mcp_server.negotiate_protocol_version("2025-06-18"), "2025-06-18")
        self.assertEqual(mcp_server.negotiate_protocol_version("2025-11-25"), "2025-11-25")
        # Unsupported/unknown versions MUST fall back to server's latest supported version, never echo blindly.
        self.assertEqual(mcp_server.negotiate_protocol_version("2099-01-01"), mcp_server.MCP_PROTOCOL_VERSION)
        self.assertEqual(mcp_server.negotiate_protocol_version(""), mcp_server.MCP_PROTOCOL_VERSION)
        self.assertEqual(mcp_server.negotiate_protocol_version(None), mcp_server.MCP_PROTOCOL_VERSION)
        self.assertEqual(mcp_server.negotiate_protocol_version(12345), mcp_server.MCP_PROTOCOL_VERSION)

    def test_hosted_mcp_token_guard_fails_closed_unless_token_or_explicit_opt_in(self) -> None:
        self.assertTrue(security.is_hosted_public_api_base("https://snap.dokitool.com"))
        self.assertTrue(security.is_hosted_public_api_base("https://SNAP.DOKITOOL.COM/"))
        self.assertTrue(security.is_hosted_public_api_base("https://www.snap.dokitool.com"))
        self.assertFalse(security.is_hosted_public_api_base("https://selfhosted.example.com"))
        self.assertFalse(security.is_hosted_public_api_base("http://127.0.0.1:9080"))
        self.assertFalse(security.is_hosted_public_api_base(mock.Mock()))

        with mock.patch.dict("os.environ", {}, clear=True):
            hosted_client = api_client.DokiToolClient("https://snap.dokitool.com")
            with self.assertRaises(security.SecurityError):
                mcp_server.DokiToolMCPServer(hosted_client)

            # Explicit allow_anonymous_hosted succeeds
            srv_anon = mcp_server.DokiToolMCPServer(hosted_client, allow_anonymous_hosted=True)
            self.assertTrue(srv_anon.allow_anonymous_hosted)

            # Custom self-hosted HTTPS origin does NOT require token
            selfhosted = api_client.DokiToolClient("https://media.example.org")
            srv_self = mcp_server.DokiToolMCPServer(selfhosted)
            self.assertFalse(srv_self.allow_write)

        # Hosted origin with valid Bearer token succeeds
        tok = "A" * 40
        with mock.patch.dict("os.environ", {"DOKITOOL_API_TOKEN": tok}, clear=True):
            authed = api_client.DokiToolClient("https://snap.dokitool.com")
            srv_authed = mcp_server.DokiToolMCPServer(authed)
            self.assertEqual(srv_authed.negotiated_protocol_version, mcp_server.MCP_PROTOCOL_VERSION)

        # CLI `mcp` targeting default hosted origin fails closed with exit code 2
        with mock.patch.dict("os.environ", {}, clear=True):
            err_buf = io.StringIO()
            with mock.patch("sys.stderr", err_buf):
                rc = cli.main(["mcp"])
            self.assertEqual(rc, 2)
            self.assertIn("DOKITOOL_API_TOKEN", err_buf.getvalue())

    def test_mcp_server_py_direct_execution_works(self) -> None:
        script = AGENT_DIR / "mcp_server.py"
        payload = (
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2099-12-31"}}) + "\n"
            + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "ping"}) + "\n"
        )
        proc = subprocess.run(
            [sys.executable, "-B", str(script), "--api-base", "http://127.0.0.1:19999"],
            input=payload,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        lines = [json.loads(ln) for ln in proc.stdout.splitlines() if ln.strip()]
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0]["result"]["protocolVersion"], mcp_server.MCP_PROTOCOL_VERSION)
        self.assertEqual(lines[1]["result"], {})


class MediaIngestionLayerTests(unittest.TestCase):
    def setUp(self) -> None:
        handler_cls = type("BoundIngestionHandler", (_IngestionMockHandler,), {"parse_calls": []})
        self.handler_cls = handler_cls
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"
        handler_cls.base_url = self.base_url
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.local_fetcher = security.SafeHTTPFetcher(
            timeout=5.0,
            url_validator=lambda u, **kw: urllib.parse.urlsplit(u),
        )
        self.client = api_client.DokiToolClient(self.base_url, fetcher=self.local_fetcher)

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2.0)

    def test_digest_recovers_metadata_strips_signed_urls_and_compresses_540p(self) -> None:
        env = _build_540p_bilibili_envelope(self.base_url, active_index=299)
        full_summary = api_client.summarize_parse_result(env)
        digest = api_client.build_media_digest(env, item_offset=0, item_limit=20)

        full_bytes = len(json.dumps(full_summary, ensure_ascii=False).encode("utf-8"))
        digest_bytes = len(json.dumps(digest, ensure_ascii=False).encode("utf-8"))
        self.assertGreater(full_bytes, 150_000)
        self.assertLess(digest_bytes, 8_000)
        self.assertLess(digest_bytes / full_bytes, 0.05, "540P digest must reduce size by >95%")

        # Preserves rich Unified-v1 content fields while dropping unverified counters
        self.assertEqual(digest["published_at"], "2019-12-21T15:48:07Z")
        self.assertIn("https://example.org/syllabus?part=1", digest["description"])
        self.assertEqual(digest["statistics"], {"views": 987654, "likes": 12345})
        self.assertNotIn("shares", digest["statistics"])
        self.assertEqual(digest["tags"], ["python", "tutorial"])
        self.assertEqual(digest["media_overview"]["items_total"], 540)
        self.assertEqual(digest["media_overview"]["ready_count"], 1)
        self.assertEqual(digest["media_overview"]["deferred_count"], 539)
        self.assertTrue(digest["item_pagination"]["has_more"])
        self.assertEqual(digest["item_pagination"]["next_offset"], 20)

        # Active item #300 outside page 0..20 is surfaced explicitly in focused_item
        self.assertEqual(digest["focused_item"]["id"], "BV14J4114768-p300")
        # Item-scoped audio attachment matches p300 and skips p999
        asr = digest["focused_item"]["asr_audio_candidate"]
        self.assertEqual(asr["source"], "audio_attachment")
        self.assertEqual(asr["attachment_id"], "bilibili-audio-p300")

        # Zero signed CDN URLs leaked into digest
        serialized = json.dumps(digest, ensure_ascii=False)
        self.assertNotIn("VERY_LONG_SIGNED_QUERY", serialized)
        self.assertNotIn("?sig=SECRET", serialized)

    def test_asr_audio_candidate_prefers_smallest_main_audio_over_dubbed_and_handles_albums(self) -> None:
        srv = mcp_server.DokiToolMCPServer(self.client, fetcher=self.local_fetcher)
        # 1. Multi-language YouTube picks smallest 'main' audio (a-orig-64k), NOT smaller dubbed 'alternate' (a-dub-low)
        resp_yt = srv.handle_request({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "dokitool_inspect_media", "arguments": {"url": "https://www.youtube.com/watch?v=longsub"}},
        })
        self.assertFalse(resp_yt["result"]["isError"])
        sc_yt = resp_yt["result"]["structuredContent"]
        self.assertEqual(sc_yt["items"][0]["asr_audio_candidate"]["source"], "audio_variant")
        self.assertEqual(sc_yt["items"][0]["asr_audio_candidate"]["variant_id"], "a-orig-64k")
        self.assertNotIn("SECRET", json.dumps(sc_yt))

        # 2. Xiaohongshu 9-image album preserves full note caption, zero signed URLs, no bogus ASR audio
        resp_xhs = srv.handle_request({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": "dokitool_inspect_media", "arguments": {"url": "https://www.xiaohongshu.com/explore/xhs999"}},
        })
        self.assertFalse(resp_xhs["result"]["isError"])
        sc_xhs = resp_xhs["result"]["structuredContent"]
        self.assertIn("Detailed Xiaohongshu photo note caption", sc_xhs["description"])
        self.assertEqual(sc_xhs["media_overview"]["types"], {"image": 9})
        self.assertNotIn("asr_audio_candidate", sc_xhs["items"][0])
        self.assertNotIn("IMG_SECRET", json.dumps(sc_xhs))

    def test_long_subtitle_windowing_anchors_pagination_and_fail_closed_validation(self) -> None:
        srv = mcp_server.DokiToolMCPServer(self.client, fetcher=self.local_fetcher)

        # 1. Timestamped window slice [3600s, 3680s] -> uses [H:MM:SS] anchors and strips track URLs in MCP
        resp_win = srv.handle_request({
            "jsonrpc": "2.0", "id": 10, "method": "tools/call",
            "params": {
                "name": "dokitool_extract_subtitles",
                "arguments": {
                    "url": "https://www.youtube.com/watch?v=longsub",
                    "lang": "en",
                    "format": "timestamped",
                    "start_sec": 3600,
                    "end_sec": 3680,
                    "anchor_interval_sec": 30,
                },
            },
        })
        self.assertFalse(resp_win["result"]["isError"])
        sc = resp_win["result"]["structuredContent"]
        self.assertNotIn("url", sc["available_tracks"][0])
        self.assertNotIn("SECRET_TIMEDTEXT", json.dumps(sc))
        tr = sc["tracks"][0]
        self.assertEqual(tr["total_cue_count"], 360)
        self.assertEqual(tr["cue_count"], 5)
        self.assertIn("[1:00:00]", tr["content"])
        self.assertIn("[1:00:40]", tr["content"])
        self.assertNotIn("Segment 000:", tr["content"])

        # 2. Paginate through full 2-hour timestamped transcript with tight max_chars=2500
        collected = []
        offset = 0
        pages = 0
        while True:
            resp_p = srv.handle_request({
                "jsonrpc": "2.0", "id": 20 + pages, "method": "tools/call",
                "params": {
                    "name": "dokitool_extract_subtitles",
                    "arguments": {
                        "url": "https://www.youtube.com/watch?v=longsub",
                        "lang": "en",
                        "format": "timestamped",
                        "offset_chars": offset,
                        "max_chars": 2500,
                    },
                },
            })
            self.assertFalse(resp_p["result"]["isError"])
            t = resp_p["result"]["structuredContent"]["tracks"][0]
            self.assertLessEqual(len(t["content"]), 2500)
            collected.append(t["content"])
            pages += 1
            if not t.get("truncated"):
                break
            offset = t["next_offset_chars"]
            self.assertLess(pages, 30)
        self.assertGreater(pages, 5)
        joined = "".join(collected)
        self.assertIn("Segment 000:", joined)
        self.assertIn("Segment 359:", joined)

        # 3. Fail-closed on invalid window args (end <= start, raw + start_sec, NaN)
        for bad_args in (
            {"url": "https://www.youtube.com/watch?v=longsub", "start_sec": 100, "end_sec": 50},
            {"url": "https://www.youtube.com/watch?v=longsub", "format": "raw", "start_sec": 10},
            {"url": "https://www.youtube.com/watch?v=longsub", "start_sec": math.nan},
            {"url": "https://www.youtube.com/watch?v=longsub", "anchor_interval_sec": 2},
        ):
            bad_resp = srv.handle_request({
                "jsonrpc": "2.0", "id": 99, "method": "tools/call",
                "params": {"name": "dokitool_extract_subtitles", "arguments": bad_args},
            })
            self.assertTrue(bad_resp["result"]["isError"])
            self.assertEqual(bad_resp["result"]["structuredContent"]["error"]["code"], "INVALID_INPUT")

    def test_triage_urls_dedup_error_isolation_and_401_fast_abort(self) -> None:
        srv = mcp_server.DokiToolMCPServer(self.client, fetcher=self.local_fetcher)

        # 1. Mixed batch: duplicate stripped, 404 isolated, valid items succeed in original order
        resp = srv.handle_request({
            "jsonrpc": "2.0", "id": 30, "method": "tools/call",
            "params": {
                "name": "dokitool_triage_urls",
                "arguments": {
                    "urls": [
                        "https://www.xiaohongshu.com/explore/xhs999",
                        "https://www.xiaohongshu.com/explore/xhs999",
                        "https://example.com/missing404",
                        "https://www.youtube.com/watch?v=longsub",
                    ],
                    "max_workers": 2,
                },
            },
        })
        self.assertFalse(resp["result"]["isError"])
        sc = resp["result"]["structuredContent"]
        self.assertEqual(sc["submitted_count"], 4)
        self.assertEqual(sc["unique_count"], 3)
        self.assertEqual(sc["duplicate_count"], 1)
        self.assertEqual(sc["ok_count"], 2)
        self.assertEqual(sc["error_count"], 1)
        self.assertEqual([r["status"] for r in sc["results"]], ["ok", "error", "ok"])
        self.assertEqual(sc["results"][1]["error"]["code"], "CONTENT_UNAVAILABLE")
        self.assertEqual(sc["results"][2]["asr_audio_source"], "audio_variant")

        # 2. HTTP 401 MUST immediately abort remaining URLs (never loop into 429)
        self.handler_cls.parse_calls.clear()
        resp_401 = srv.handle_request({
            "jsonrpc": "2.0", "id": 31, "method": "tools/call",
            "params": {
                "name": "dokitool_triage_urls",
                "arguments": {
                    "urls": [
                        "https://example.com/auth401",
                        "https://www.xiaohongshu.com/explore/xhs999",
                        "https://www.youtube.com/watch?v=longsub",
                    ],
                    "max_workers": 1,
                },
            },
        })
        self.assertTrue(resp_401["result"]["isError"])
        self.assertEqual(resp_401["result"]["structuredContent"]["error"]["category"], "auth_error")
        self.assertEqual(len(self.handler_cls.parse_calls), 1, "Must abort batch immediately on HTTP 401")

        # 3. Exceeding MCP maxItems (10) fails closed
        resp_too_many = srv.handle_request({
            "jsonrpc": "2.0", "id": 32, "method": "tools/call",
            "params": {
                "name": "dokitool_triage_urls",
                "arguments": {"urls": [f"https://example.com/{i}" for i in range(11)]},
            },
        })
        self.assertTrue(resp_too_many["result"]["isError"])
        self.assertEqual(resp_too_many["result"]["structuredContent"]["error"]["code"], "INVALID_INPUT")

        # 4. L2/L3 adversarial guards: duplicate flood, oversized entry, and malformed OK data=None never silent-PASS
        with self.assertRaises(ValueError):
            api_client.triage_media_urls(self.client, ["https://example.com/dup"] * 50, max_urls=10)
        with self.assertRaises(ValueError):
            api_client.triage_media_urls(self.client, ["https://example.com/" + ("x" * 9000)], max_urls=10)
        with mock.patch.object(self.client, "parse", return_value={"code": "OK", "data": None}):
            malformed_report = api_client.triage_media_urls(self.client, ["https://example.com/malformed"])
        self.assertEqual(malformed_report["ok_count"], 0)
        self.assertEqual(malformed_report["error_count"], 1)
        self.assertEqual(malformed_report["results"][0]["status"], "error")
        self.assertEqual(malformed_report["results"][0]["error"]["code"], "INVALID_RESPONSE")

    def test_cli_inspect_and_triage_text_output(self) -> None:
        out_buf = io.StringIO()
        with mock.patch.object(cli, "DokiToolClient", return_value=self.client):
            with mock.patch("sys.stdout", out_buf):
                rc = cli.main(["inspect", "https://www.bilibili.com/video/bilibili540", "--format", "text"])
        self.assertEqual(rc, 0)
        text = out_buf.getvalue()
        self.assertIn("platform: bilibili", text)
        self.assertIn("published_at: 2019-12-21T15:48:07Z", text)
        self.assertIn("more items available", text)

        out_triage = io.StringIO()
        with mock.patch.object(cli, "DokiToolClient", return_value=self.client):
            with mock.patch("sys.stdout", out_triage):
                rc2 = cli.main([
                    "triage",
                    "https://www.xiaohongshu.com/explore/xhs999",
                    "https://example.com/missing404",
                    "--format", "text",
                ])
        self.assertEqual(rc2, 0)
        self.assertIn("OK  xiaohongshu", out_triage.getvalue())
        self.assertIn("ERR CONTENT_UNAVAILABLE", out_triage.getvalue())


if __name__ == "__main__":
    unittest.main()
