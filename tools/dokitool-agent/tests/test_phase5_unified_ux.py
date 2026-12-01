"""Phase 5 cross-language golden contract & Agent CLI/MCP capability regression tests."""
from __future__ import annotations

import copy
import http.server
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.parse

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import api_client  # noqa: E402
import cli  # noqa: E402
import downloader  # noqa: E402
import mcp_server  # noqa: E402
import security  # noqa: E402

GOLDEN_PATH = (
    AGENT_DIR.parents[1] / "frontend" / "tests" / "fixtures" / "phase5-unified-ux-golden.json"
)
GOLDEN = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))


class _Phase5MockHandler(BaseHTTPRequestHandler):
    base_url = ""

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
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
            if "blocked" in target:
                self._send_json(
                    403,
                    {
                        "schema_version": "1.0",
                        "code": "UPSTREAM_BLOCKED",
                        "error": {
                            "code": "UPSTREAM_BLOCKED",
                            "message": "TikTok egress blocked",
                            "retryable": False,
                        },
                    },
                )
                return
            if "relay" in target:
                env = json.loads(json.dumps(GOLDEN["referer_and_relay_item"]))
                self._send_json(200, env)
                return
            if "drm-maybe" in target:
                env = json.loads(json.dumps(GOLDEN["drm_maybe_protected"]))
                for var in env["data"]["items"][0]["variants"]:
                    for src in (var.get("delivery") or {}).get("sources") or []:
                        src["url"] = src["url"].replace("https://cdn.example.test", self.base_url)
                if env["data"]["items"][0].get("default"):
                    env["data"]["items"][0]["default"]["url"] = env["data"]["items"][0]["default"]["url"].replace(
                        "https://cdn.example.test", self.base_url
                    )
                self._send_json(200, env)
                return
            env = json.loads(json.dumps(GOLDEN["youtube_multilang_split"]))
            for var in env["data"]["items"][0]["variants"]:
                for src in (var.get("delivery") or {}).get("sources") or []:
                    src["url"] = src["url"].replace("https://cdn.example.test", self.base_url)
            if env["data"]["items"][0].get("default"):
                env["data"]["items"][0]["default"]["url"] = env["data"]["items"][0]["default"]["url"].replace(
                    "https://cdn.example.test", self.base_url
                )
            self._send_json(200, env)
            return

        if parsed.path.startswith(("/yt/", "/vimeo/")):
            body = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + parsed.path.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_response(404)
        self.end_headers()


class Phase5UnifiedUXTests(unittest.TestCase):
    def setUp(self) -> None:
        handler_cls = type("BoundPhase5Handler", (_Phase5MockHandler,), {})
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"
        handler_cls.base_url = self.base_url
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.local_fetcher = security.SafeHTTPFetcher(
            timeout=5.0,
            url_validator=lambda u, **kw: urllib.parse.urlsplit(u),
        )
        self.client = api_client.DokiToolClient(
            self.base_url, max_retries=0, fetcher=self.local_fetcher
        )

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2.0)

    def test_golden_error_taxonomy_parity_with_typescript(self) -> None:
        for tc in GOLDEN["error_guidance_cases"]:
            with self.subTest(code=tc["code"], status=tc["status"]):
                guide = api_client.build_error_guidance(
                    tc["code"],
                    status=tc["status"],
                    retryable=tc["retryable"],
                    retry_after=tc.get("retry_after_seconds"),
                )
                self.assertEqual(guide["category"], tc["expected_category"])
                self.assertEqual(guide["retryable"], tc["expected_retry"])
                self.assertTrue(guide["summary"])
                self.assertTrue(guide["next_steps"])

    def test_multilang_parse_summary_companion_audio_and_text_render(self) -> None:
        yt_env = GOLDEN["youtube_multilang_split"]
        summary = api_client.summarize_parse_result(yt_env)
        item = summary["items"][0]
        self.assertEqual(
            item["recommended_selection"]["default_variant_id"],
            yt_env["expected"]["default_variant_id"],
        )
        self.assertEqual(
            item["recommended_selection"]["best_with_ffmpeg_variant_id"],
            yt_env["expected"]["best_with_ffmpeg_variant_id"],
        )
        self.assertEqual(len(summary["audio_attachments"]), 1)
        self.assertEqual(summary["audio_attachments"][0]["role"], "background_audio")

        by_id = {v["id"]: v for v in item["variants"]}
        # MP4 1080p pairs with original JA M4A (128k), NOT higher-bitrate dubbed ES M4A (256k)
        v1080 = by_id["v-1080p-mp4"]
        self.assertEqual(v1080["agent_download"]["mode"], "split_video_only")
        self.assertEqual(
            v1080["agent_download"]["companion_audio_variant_id"],
            yt_env["expected"]["preferred_mp4_companion_audio_id"],
        )
        self.assertEqual(v1080["agent_download"]["companion_audio_role"], "main")
        self.assertEqual(v1080["size_bytes"], 42000000)

        # WebM 4K pairs strictly with WebM Opus original, never cross-container M4A
        v2160 = by_id["v-2160p-webm"]
        self.assertEqual(
            v2160["agent_download"]["companion_audio_variant_id"],
            yt_env["expected"]["preferred_webm_companion_audio_id"],
        )

        # Audio language metadata preserved verbatim
        self.assertEqual(by_id["a-ja-main-128"]["audio_language"], "ja")
        self.assertEqual(by_id["a-ja-main-128"]["audio_language_role"], "main")
        self.assertEqual(by_id["a-es-dub-256"]["audio_language"], "es-419")
        self.assertEqual(by_id["a-es-dub-256"]["audio_language_role"], "alternate")

        # Text rendering surfaces audio language, video-only & capability mode cleanly
        rendered = cli._render_parse_text(summary)
        self.assertIn("audio:ja/main", rendered)
        self.assertIn("audio:es-419/alternate", rendered)
        self.assertIn("video-only", rendered)
        self.assertIn("best_with_ffmpeg=v-2160p-webm", rendered)

        # Dailymotion HLS default=null recommends HLS cleanly
        dm_env = GOLDEN["dailymotion_hls_no_default"]
        dm_summary = api_client.summarize_parse_result(dm_env)
        dm_item = dm_summary["items"][0]
        self.assertEqual(
            dm_item["recommended_selection"]["default_variant_id"],
            dm_env["expected"]["recommended_default_variant_id"],
        )
        self.assertEqual(
            dm_item["recommended_selection"]["selection_reason"],
            dm_env["expected"]["selection_reason"],
        )
        self.assertEqual(
            dm_item["variants"][0]["agent_download"]["mode"],
            dm_env["expected"]["agent_mode"],
        )

        # Referer-protected and relay-only variants are represented honestly
        ref_summary = api_client.summarize_parse_result(GOLDEN["referer_and_relay_item"])
        ref_by_id = {v["id"]: v for v in ref_summary["items"][0]["variants"]}
        self.assertEqual(ref_by_id["v-referer-mp4"]["browser_fetch"], "blocked")
        self.assertEqual(ref_by_id["v-relay-only"]["agent_download"]["mode"], "not_direct_downloadable")
        self.assertFalse(ref_by_id["v-relay-only"]["agent_download"]["can_download_with_ffmpeg"])

    def test_split_video_auto_mux_with_original_audio_and_silent_warning_without_ffmpeg(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            out_dir.mkdir()

            # 1. Without --allow-ffmpeg: saves silent video and emits explicit honest warning
            silent_res = downloader.download_media(
                self.client,
                "https://www.youtube.com/watch?v=ytPhase5Demo",
                out_dir,
                allow_write=True,
                allow_ffmpeg=False,
                variant_id="v-1080p-mp4",
                filename="silent_1080p.mp4",
            )
            self.assertEqual(silent_res["files"][0]["audio_included"], False)
            self.assertTrue(silent_res.get("warnings"))
            self.assertIn("a-ja-main-128", silent_res["warnings"][0])
            self.assertTrue((out_dir / "silent_1080p.mp4").is_file())

            # 2. With --allow-ffmpeg: auto-muxes with original JA audio (NOT dubbed ES) via jailed ffmpeg
            ffmpeg_cmds: list[list[str]] = []

            def fake_ffmpeg(cmd, **_kwargs):
                ffmpeg_cmds.append(list(cmd))
                out_target = Path(cmd[-1])
                # Verify both video and original audio inputs were downloaded & passed
                in_paths = [Path(cmd[i + 1]) for i, tok in enumerate(cmd) if tok == "-i"]
                self.assertEqual(len(in_paths), 2)
                self.assertIn(b"/yt/1080p.mp4", in_paths[0].read_bytes())
                self.assertIn(b"/yt/audio_ja_main.m4a", in_paths[1].read_bytes())
                out_target.write_bytes(b"\x00\x00\x00\x18ftypmp42MUXED_OK")
                return subprocess.CompletedProcess(cmd, 0, b"", b"")

            with mock.patch("shutil.which", return_value="/usr/bin/ffmpeg"):
                mux_res = downloader.download_media(
                    self.client,
                    "https://www.youtube.com/watch?v=ytPhase5Demo",
                    out_dir,
                    allow_write=True,
                    allow_ffmpeg=True,
                    variant_id="v-1080p-mp4",
                    filename="muxed_1080p.mp4",
                    subprocess_runner=fake_ffmpeg,
                )
            self.assertEqual(len(ffmpeg_cmds), 1)
            self.assertEqual(mux_res["files"][0]["role"], "muxed")
            self.assertEqual(mux_res["files"][0]["companion_audio_id"], "a-ja-main-128")
            self.assertTrue(mux_res["files"][0]["audio_included"])
            self.assertNotIn("warnings", mux_res)
            self.assertTrue((out_dir / "muxed_1080p.mp4").is_file())

    def test_relay_only_variant_raises_no_direct_url_instead_of_false_403_expiry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            out_dir.mkdir()
            with self.assertRaises(downloader.DownloadError) as ctx:
                downloader.download_media(
                    self.client,
                    "https://www.bilibili.com/video/relay",
                    out_dir,
                    allow_write=True,
                    variant_id="v-relay-only",
                )
            self.assertEqual(ctx.exception.code, "NO_DIRECT_URL")
            self.assertNotIn("403/410", str(ctx.exception))
            self.assertTrue(ctx.exception.next_step)

    def test_mcp_and_cli_surface_structured_error_guidance(self) -> None:
        srv = mcp_server.DokiToolMCPServer(self.client, fetcher=self.local_fetcher)
        resp = srv.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 42,
                "method": "tools/call",
                "params": {
                    "name": "dokitool_parse_media",
                    "arguments": {"url": "https://www.tiktok.com/@demo/video/blocked"},
                },
            }
        )
        self.assertTrue(resp["result"]["isError"])
        err = resp["result"]["structuredContent"]["error"]
        self.assertEqual(err["code"], "UPSTREAM_BLOCKED")
        self.assertEqual(err["category"], "upstream_blocked")
        self.assertEqual(err["retryable"], False)
        self.assertTrue(err["next_steps"])

        # CLI prints actionable hint line to stderr
        err_buf = io.StringIO()
        with mock.patch("sys.stderr", err_buf):
            rc = cli.main(["parse", "--api-base", self.base_url, "https://www.tiktok.com/@demo/video/blocked"])
        self.assertEqual(rc, 1)
        self.assertIn("UPSTREAM_BLOCKED", err_buf.getvalue())
        self.assertIn("hint:", err_buf.getvalue())

    def test_l1_l4_self_critique_regressions(self) -> None:
        # 1. Error precedence: structured 404 with "network timeout" wording stays content_unavailable
        g404 = api_client.build_error_guidance(
            "CONTENT_UNAVAILABLE", status=404, message="network timeout on deleted post", retryable=False
        )
        self.assertEqual(g404["category"], "content_unavailable")
        self.assertFalse(g404["retryable"])
        # Chrome native "Failed to fetch" maps to timeout_or_network
        g_fetch = api_client.build_error_guidance("", message="Failed to fetch")
        self.assertEqual(g_fetch["category"], "timeout_or_network")
        self.assertTrue(g_fetch["retryable"])

        # 2. Progressive video/mp4 omitting width/height/video_codec is NEVER classified as audio-only
        bare_video = {
            "id": "v-bare-mp4",
            "label": "MP4",
            "state": "ready",
            "provenance": "original_endpoint",
            "metadata": {"mime_type": "video/mp4", "extension": "mp4", "container": "mp4", "has_audio": True, "bitrate_bps": 9000000},
            "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example.test/v.mp4", "access": "direct"}]},
        }
        self.assertFalse(api_client.is_audio_only_variant(bare_video))
        self.assertEqual(api_client._summarize_variant(bare_video)["provenance"], "original_endpoint")

        # 3. Attachment-only background_audio (Unified-v1 schema-valid) pairs cleanly + guards Bilibili multi-P scope
        split_item = {
            "id": "p1",
            "type": "video",
            "state": "ready",
            "default": None,
            "variants": [
                {
                    "id": "v-1080p",
                    "label": "1080p",
                    "state": "ready",
                    "metadata": {"width": 1920, "height": 1080, "has_audio": False, "extension": "mp4", "mime_type": "video/mp4"},
                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example.test/v1080.mp4", "access": "direct"}]},
                },
                bare_video,
            ],
        }
        attachments = [
            {
                "id": "bilibili-audio-p2",
                "role": "background_audio",
                "language": "zh",
                "resource": {
                    "id": "res-p2",
                    "role": "audio",
                    "metadata": {"extension": "m4a", "mime_type": "audio/mp4", "bitrate_bps": 320000},
                    "delivery": {"kind": "file", "sources": [{"id": "s-p2", "url": "https://cdn.example.test/p2.m4a", "access": "direct"}]},
                },
            },
            {
                "id": "bilibili-audio-p1",
                "role": "background_audio",
                "language": "zh",
                "resource": {
                    "id": "res-p1",
                    "role": "audio",
                    "metadata": {"extension": "m4a", "mime_type": "audio/mp4", "bitrate_bps": 128000, "audio_language_role": "main"},
                    "delivery": {"kind": "file", "sources": [{"id": "s-p1", "url": "https://cdn.example.test/p1.m4a", "access": "direct"}]},
                },
            },
        ]
        comp = api_client.find_best_companion_audio(split_item, split_item["variants"][0], attachments)
        self.assertIsNotNone(comp)
        assert comp is not None
        self.assertEqual(comp["id"], "bilibili-audio-p1")

        # 4. parse recommended_selection & downloader._select_variant agree on fallback order + silent HLS + audio role
        mixed_env = {
            "schema_version": "1.0",
            "code": "OK",
            "data": {
                "platform": "dailymotion",
                "content_id": "m1",
                "items": [
                    {
                        "id": "item-1",
                        "type": "video",
                        "state": "ready",
                        "default": None,
                        "variants": [
                            {
                                "id": "v-silent-file",
                                "label": "1080p silent",
                                "state": "ready",
                                "metadata": {"width": 1920, "height": 1080, "has_audio": False, "extension": "mp4", "mime_type": "video/mp4"},
                                "delivery": {"kind": "file", "sources": [{"id": "s0", "url": "https://cdn.example.test/s.mp4", "access": "direct"}]},
                            },
                            {
                                "id": "v-hls-relay",
                                "label": "1080p relay hls",
                                "state": "ready",
                                "metadata": {"width": 1920, "height": 1080, "has_audio": True, "extension": "m3u8"},
                                "delivery": {"kind": "hls", "scope": "single", "sources": [{"id": "s1", "url": "/api/relay/a.m3u8", "access": "relay"}]},
                            },
                            {
                                "id": "v-hls-silent-1080",
                                "label": "1080p silent hls",
                                "state": "ready",
                                "metadata": {"width": 1920, "height": 1080, "has_audio": False, "extension": "m3u8"},
                                "delivery": {"kind": "hls", "scope": "single", "sources": [{"id": "s2", "url": "https://cdn.example.test/1080.m3u8", "access": "direct"}]},
                            },
                            {
                                "id": "v-hls-audible-720",
                                "label": "720p audible hls",
                                "state": "ready",
                                "metadata": {"width": 1280, "height": 720, "has_audio": True, "extension": "m3u8"},
                                "delivery": {"kind": "hls", "scope": "single", "sources": [{"id": "s3", "url": "https://cdn.example.test/720.m3u8", "access": "direct"}]},
                            },
                        ],
                    }
                ],
                "attachments": [],
            },
        }
        mixed_sum = api_client.summarize_parse_result(mixed_env)
        rec = mixed_sum["items"][0]["recommended_selection"]
        sel_var, _ = downloader._select_variant(mixed_env["data"]["items"][0], None)
        self.assertEqual(rec["default_variant_id"], sel_var["id"])
        self.assertEqual(sel_var["id"], "v-hls-silent-1080")
        # Audible 720p HLS beats silent 1080p HLS for best_with_ffmpeg_variant_id
        self.assertEqual(rec["best_with_ffmpeg_variant_id"], "v-hls-audible-720")

        # 5. Audio Description & deferred role parity with TS
        self.assertEqual(api_client.classify_audio_track_role({"label": "English (Audio Description)"}), "alternate")
        self.assertEqual(api_client.classify_audio_track_role({"state": "deferred", "label": "Original"}), "neutral")

        # 6. L1 resume preservation: split-video auto-mux expiry with resume=True does NOT unlink preserved .part
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            preserved_part = root / ".demo.part"
            preserved_part.write_bytes(b"partial-progress")
            yt_item = json.loads(json.dumps(GOLDEN["youtube_multilang_split"]["data"]["items"][0]))
            v1080 = next(v for v in yt_item["variants"] if v["id"] == "v-1080p-mp4")
            with mock.patch.object(
                downloader,
                "_download_routes_to_staged_part",
                return_value=(preserved_part, preserved_part, 0, True, None, {}),
            ):
                files, expired, _warnings = downloader._download_variant_files(
                    self.client,
                    v1080,
                    None,
                    root,
                    "demo",
                    explicit_filename=None,
                    allow_ffmpeg=True,
                    max_media_bytes=1024 * 1024,
                    subprocess_runner=subprocess.run,
                    resume=True,
                    resume_key_prefix="k1",
                    item=yt_item,
                    attachments=[],
                )
            self.assertEqual(files, [])
            self.assertTrue(expired)
            self.assertTrue(preserved_part.is_file(), "resume .part checkpoint must be preserved on 403/410 expiry")

    def test_mcp_structured_download_errors_resolve_item_id_mux_container_and_cli_text(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            srv = mcp_server.DokiToolMCPServer(
                self.client,
                allow_write=True,
                output_dir=out_dir,
                allow_ffmpeg=False,
                fetcher=self.local_fetcher,
            )

            # 1. NO_DIRECT_URL forwards category=content_unavailable, retryable=False, next_steps
            with mock.patch("mcp_server.download_media", side_effect=downloader.DownloadError(
                "Selected file variant has no direct downloadable CDN URL",
                code="NO_DIRECT_URL",
                category="content_unavailable",
                retryable=False,
                next_step="Choose another variant or use official Chrome MV3 extension.",
            )):
                no_direct = srv.handle_request({
                    "jsonrpc": "2.0", "id": 201, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/relay"}},
                })
            self.assertTrue(no_direct["result"]["isError"])
            err = no_direct["result"]["structuredContent"]["error"]
            self.assertEqual(err["code"], "NO_DIRECT_URL")
            self.assertEqual(err["category"], "content_unavailable")
            self.assertIs(err["retryable"], False)
            self.assertTrue(err.get("next_steps"))

            # 2. FFMPEG_DISABLED forwards category=service_unavailable, retryable=False, next_steps
            ff_dis = srv.handle_request({
                "jsonrpc": "2.0", "id": 202, "method": "tools/call",
                "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/1", "mux_with_ffmpeg": True}},
            })
            self.assertTrue(ff_dis["result"]["isError"])
            ff_err = ff_dis["result"]["structuredContent"]["error"]
            self.assertEqual(ff_err["code"], "FFMPEG_DISABLED")
            self.assertEqual(ff_err["category"], "service_unavailable")
            self.assertIs(ff_err["retryable"], False)
            self.assertTrue(ff_err.get("next_steps"))

            # 3. Unknown/generic DownloadError MUST NOT fabricate retryable=False or fake category
            with mock.patch("mcp_server.download_media", side_effect=downloader.DownloadError("unexpected opaque failure")):
                opaque = srv.handle_request({
                    "jsonrpc": "2.0", "id": 203, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/opaque"}},
                })
            opaque_err = opaque["result"]["structuredContent"]["error"]
            self.assertEqual(opaque_err["code"], "TOOL_ERROR")
            self.assertNotIn("category", opaque_err)
            self.assertNotIn("retryable", opaque_err)

            # 4. Unknown resolve_item_id returns structured CONTENT_UNAVAILABLE error (parity with CLI)
            fake_parse = {"schema_version": "1.0", "code": "OK", "data": {"platform": "bilibili", "content_id": "BV1", "items": [{"id": "p1", "type": "video", "state": "ready", "variants": []}]}}
            with mock.patch.object(self.client, "parse", return_value=fake_parse):
                missing_item = srv.handle_request({
                    "jsonrpc": "2.0", "id": 204, "method": "tools/call",
                    "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://www.bilibili.com/video/BV1", "resolve_item_id": "p99"}},
                })
            self.assertTrue(missing_item["result"]["isError"])
            miss_err = missing_item["result"]["structuredContent"]["error"]
            self.assertEqual(miss_err["code"], "CONTENT_UNAVAILABLE")
            self.assertEqual(miss_err["category"], "content_unavailable")
            self.assertIs(miss_err["retryable"], False)

            # 5. kind=="mux" respects explicit --filename .mkv container (passes -f matroska)
            seen_cmds: list[list[str]] = []
            def _fake_mux(cmd, **kwargs):
                seen_cmds.append(list(cmd))
                Path(cmd[-1]).write_bytes(b"MKV_DATA")
                return subprocess.CompletedProcess(cmd, 0, b"", b"")

            mux_variant = {
                "id": "v-dash-1080",
                "label": "1080p DASH",
                "state": "ready",
                "delivery": {
                    "kind": "mux",
                    "output": {"container": "mp4", "extension": "mp4"},
                    "resources": [
                        {"role": "video", "metadata": {"extension": "m4s"}, "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/yt/video.mp4", "access": "direct"}]}},
                        {"role": "audio", "metadata": {"extension": "m4s"}, "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/yt/audio-ja.m4a", "access": "direct"}]}},
                    ],
                },
            }
            with mock.patch("shutil.which", return_value="/usr/bin/ffmpeg"):
                files, expired, _ = downloader._download_variant_files(
                    self.client, mux_variant, None, out_dir, "bili",
                    explicit_filename="clip.mkv", allow_ffmpeg=True, max_media_bytes=1024 * 1024,
                    subprocess_runner=_fake_mux,
                )
            self.assertFalse(expired)
            self.assertEqual(files[0]["file"], "clip.mkv")
            self.assertTrue(seen_cmds)
            fmt_idx = seen_cmds[0].index("-f")
            self.assertEqual(seen_cmds[0][fmt_idx + 1], "matroska")

            # 6. CLI _render_parse_text shows progressive audio_language + split companion, and _render_download_text renders human text
            yt_env = json.loads(json.dumps(GOLDEN["youtube_multilang_split"]))
            v360 = next(v for v in yt_env["data"]["items"][0]["variants"] if v["id"] == "v-360p-mp4")
            v360["metadata"]["audio_language"] = "ja"
            v360["metadata"]["audio_language_role"] = "main"
            parse_txt = cli._render_parse_text(api_client.summarize_parse_result(yt_env))
            self.assertIn("v-360p-mp4 (360p (含音频)) [file | audio:ja/main", parse_txt)
            self.assertIn("companion=a-ja-main-128:ja/main", parse_txt)

            dl_txt = cli._render_download_text({
                "platform": "youtube",
                "item_id": "item-1",
                "variant_id": "v-1080p-mp4",
                "output_dir": str(out_dir),
                "files": [{"role": "muxed", "file": "clip.mp4", "bytes": 4096, "companion_audio_id": "a-ja-main"}],
                "subtitle_files": [{"file": "clip.en.manual.vtt", "language": "en", "track_kind": "manual"}],
                "warnings": ["demo warning"],
            })
            self.assertIn("clip.mp4 [muxed | 4KiB | muxed_audio=a-ja-main]", dl_txt)
            self.assertIn("subtitle: clip.en.manual.vtt", dl_txt)
            self.assertIn("warning: demo warning", dl_txt)

    def test_real_ffmpeg_and_ffprobe_e2e_split_mux_multilang_container_and_resume(self) -> None:
        ffmpeg_bin = shutil.which("ffmpeg")
        ffprobe_bin = shutil.which("ffprobe")
        if not ffmpeg_bin or not ffprobe_bin:
            self.skipTest("real ffmpeg and ffprobe binaries required for real mux E2E verification")

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            # Generate tiny, zero-copyright deterministic synthetic streams with real ffmpeg
            src_video = tmp_path / "src_video.mp4"
            src_audio_ja = tmp_path / "src_audio_ja.m4a"
            src_audio_es = tmp_path / "src_audio_es.m4a"
            for cmd in (
                [
                    ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "lavfi", "-i", "color=c=blue:s=160x120:r=15:d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", str(src_video),
                ],
                [
                    ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
                    "-c:a", "aac", "-b:a", "96k", "-metadata:s:a:0", "language=jpn", str(src_audio_ja),
                ],
                [
                    ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "lavfi", "-i", "sine=frequency=880:duration=1",
                    "-c:a", "aac", "-b:a", "192k", "-metadata:s:a:0", "language=spa", str(src_audio_es),
                ],
            ):
                gen = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False)
                self.assertEqual(gen.returncode, 0, msg=f"ffmpeg synth failed: {gen.stderr}")

            video_bytes = src_video.read_bytes()
            audio_ja_bytes = src_audio_ja.read_bytes()
            audio_es_bytes = src_audio_es.read_bytes()

            audio_fail_once = {"remaining": 0}
            always_403_audio = {"enabled": False}

            class _RealMediaHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:
                    return

                def do_GET(self) -> None:
                    parsed = urllib.parse.urlsplit(self.path)
                    if parsed.path == "/api/parse":
                        env = json.loads(json.dumps(GOLDEN["youtube_multilang_split"]))
                        base = f"http://127.0.0.1:{self.server.server_port}"
                        for var in env["data"]["items"][0]["variants"]:
                            if var["id"] == "v-1080p-mp4":
                                var["delivery"]["sources"][0]["url"] = f"{base}/real-video.mp4"
                            elif var["id"] == "a-ja-main-128":
                                var["delivery"]["sources"][0]["url"] = f"{base}/real-audio-ja.m4a"
                            elif var["id"] == "a-es-dub-256":
                                var["delivery"]["sources"][0]["url"] = f"{base}/real-audio-es.m4a"
                        for att in env["data"].get("attachments") or []:
                            res = att.get("resource") if isinstance(att, dict) else None
                            if isinstance(res, dict):
                                for src in (res.get("delivery") or {}).get("sources") or []:
                                    if isinstance(src, dict) and isinstance(src.get("url"), str):
                                        src["url"] = f"{base}/real-audio-ja.m4a"
                        body = json.dumps(env).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    if parsed.path == "/real-audio-ja.m4a":
                        if always_403_audio["enabled"]:
                            self.send_response(403)
                            self.end_headers()
                            return
                        if audio_fail_once["remaining"] > 0:
                            audio_fail_once["remaining"] -= 1
                            self.send_response(403)
                            self.end_headers()
                            return
                    assets = {
                        "/real-video.mp4": ("video/mp4", video_bytes),
                        "/real-audio-ja.m4a": ("audio/mp4", audio_ja_bytes),
                        "/real-audio-es.m4a": ("audio/mp4", audio_es_bytes),
                    }
                    if parsed.path in assets:
                        ctype, blob = assets[parsed.path]
                        self.send_response(200)
                        self.send_header("Content-Type", ctype)
                        self.send_header("Content-Length", str(len(blob)))
                        self.end_headers()
                        self.wfile.write(blob)
                        return
                    self.send_response(404)
                    self.end_headers()

            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _RealMediaHandler)
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
            thread.start()
            try:
                base_url = f"http://127.0.0.1:{server.server_port}"
                fetcher = security.SafeHTTPFetcher(
                    timeout=15.0,
                    url_validator=lambda u, **kw: urllib.parse.urlsplit(u),
                )
                client = api_client.DokiToolClient(api_base=base_url, max_retries=0, fetcher=fetcher)
                out_dir = tmp_path / "real_out"

                # 1. Real split-video + multilingual companion auto-mux (real subprocess.run + real ffmpeg)
                res_mp4 = downloader.download_media(
                    client,
                    "https://www.youtube.com/watch?v=realmux1234",
                    out_dir,
                    allow_write=True,
                    allow_ffmpeg=True,
                    variant_id="v-1080p-mp4",
                    filename="real_muxed.mp4",
                    subprocess_runner=subprocess.run,
                )
                self.assertEqual(res_mp4["files"][0]["role"], "muxed")
                self.assertEqual(res_mp4["files"][0]["companion_audio_id"], "a-ja-main-128")
                self.assertTrue(res_mp4["files"][0]["audio_included"])
                out_mp4 = out_dir / "real_muxed.mp4"
                self.assertTrue(out_mp4.is_file())

                probe_mp4 = subprocess.run(
                    [ffprobe_bin, "-v", "error", "-show_format", "-show_streams", "-of", "json", str(out_mp4)],
                    capture_output=True, text=True, timeout=15, check=False,
                )
                self.assertEqual(probe_mp4.returncode, 0, msg=probe_mp4.stderr)
                meta_mp4 = json.loads(probe_mp4.stdout)
                streams = meta_mp4.get("streams") or []
                v_streams = [s for s in streams if s.get("codec_type") == "video"]
                a_streams = [s for s in streams if s.get("codec_type") == "audio"]
                self.assertEqual(len(v_streams), 1)
                self.assertEqual(len(a_streams), 1)
                self.assertEqual(v_streams[0].get("codec_name"), "h264")
                self.assertEqual(v_streams[0].get("width"), 160)
                self.assertEqual(v_streams[0].get("height"), 120)
                self.assertEqual(a_streams[0].get("codec_name"), "aac")
                # Must have picked original Japanese track (language=jpn, ~96k), NOT higher-bitrate Spanish dub (spa, 192k)
                self.assertEqual((a_streams[0].get("tags") or {}).get("language"), "jpn")
                self.assertIn("mp4", str((meta_mp4.get("format") or {}).get("format_name") or ""))

                # 2. Real Matroska output container honesty via explicit --filename .mkv
                res_mkv = downloader.download_media(
                    client,
                    "https://www.youtube.com/watch?v=realmux1234",
                    out_dir,
                    allow_write=True,
                    allow_ffmpeg=True,
                    variant_id="v-1080p-mp4",
                    filename="real_muxed.mkv",
                    subprocess_runner=subprocess.run,
                )
                self.assertEqual(res_mkv["files"][0]["file"], "real_muxed.mkv")
                probe_mkv = subprocess.run(
                    [ffprobe_bin, "-v", "error", "-show_format", "-show_streams", "-of", "json", str(out_dir / "real_muxed.mkv")],
                    capture_output=True, text=True, timeout=15, check=False,
                )
                self.assertEqual(probe_mkv.returncode, 0, msg=probe_mkv.stderr)
                meta_mkv = json.loads(probe_mkv.stdout)
                self.assertIn("matroska", str((meta_mkv.get("format") or {}).get("format_name") or ""))
                self.assertEqual(len(meta_mkv.get("streams") or []), 2)

                # 3. Real 403 expiry on audio -> refresh recovery -> real ffmpeg mux -> clean temp teardown
                audio_fail_once["remaining"] = 1
                res_resumed = downloader.download_media(
                    client,
                    "https://www.youtube.com/watch?v=realmux1234",
                    out_dir,
                    allow_write=True,
                    allow_ffmpeg=True,
                    resume=True,
                    variant_id="v-1080p-mp4",
                    filename="real_resumed.mp4",
                    subprocess_runner=subprocess.run,
                )
                self.assertEqual(res_resumed["files"][0]["file"], "real_resumed.mp4")
                probe_resumed = subprocess.run(
                    [ffprobe_bin, "-v", "error", "-show_streams", "-of", "json", str(out_dir / "real_resumed.mp4")],
                    capture_output=True, text=True, timeout=15, check=False,
                )
                self.assertEqual(probe_resumed.returncode, 0, msg=probe_resumed.stderr)
                resumed_streams = json.loads(probe_resumed.stdout).get("streams") or []
                self.assertEqual(len(resumed_streams), 2)

                # 4. Verify zero leftover temp files in out_dir after real muxes
                leftovers = [p.name for p in out_dir.iterdir() if p.name.startswith(".") or "_tmp_" in p.name]
                self.assertEqual(leftovers, [])

                # 5. Persistent 403 expiry after refresh raises structured MEDIA_URL_EXPIRED (retryable=True)
                always_403_audio["enabled"] = True
                with self.assertRaises(downloader.DownloadError) as exp_ctx:
                    downloader.download_media(
                        client,
                        "https://www.youtube.com/watch?v=realmux1234",
                        out_dir,
                        allow_write=True,
                        allow_ffmpeg=True,
                        resume=True,
                        variant_id="v-1080p-mp4",
                        filename="real_expired.mp4",
                        subprocess_runner=subprocess.run,
                    )
                self.assertEqual(exp_ctx.exception.code, "MEDIA_URL_EXPIRED")
                self.assertEqual(exp_ctx.exception.category, "upstream_blocked")
                self.assertIs(exp_ctx.exception.retryable, True)
                self.assertTrue(exp_ctx.exception.next_step)
            finally:
                server.shutdown()
                server.server_close()

    def test_top_level_drm_maybe_protected_warning_across_cli_json_text_mcp_and_download(self) -> None:
        """PR #106 closeout: same deterministic DRM_MAYBE_PROTECTED envelope surfaces across CLI json/text, MCP parse, and download."""
        drm_url = "https://vimeo.com/999000111?case=drm-maybe"

        # 1. Real HTTP parse -> CLI JSON summary preserves structured warnings
        drm_env = self.client.parse(drm_url)
        summary = api_client.summarize_parse_result(drm_env)
        warnings = summary.get("warnings") or []
        self.assertEqual(len(warnings), 1)
        self.assertEqual(warnings[0]["code"], "DRM_MAYBE_PROTECTED")
        self.assertIn("DRM", warnings[0]["message"])

        # 2. CLI parse --format text prints explicit warning line
        text_out = cli._render_parse_text(summary)
        self.assertIn("warning: [DRM_MAYBE_PROTECTED]", text_out)
        self.assertIn("下载后可能无法正常播放", text_out)

        # 3. MCP dokitool_parse_media preserves warnings in structuredContent and JSON text
        srv = mcp_server.DokiToolMCPServer(self.client)
        mcp_resp = srv.handle_request({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": {
                "name": "dokitool_parse_media",
                "arguments": {"url": drm_url},
            },
        })
        assert mcp_resp is not None
        sc = mcp_resp["result"]["structuredContent"]
        self.assertEqual(sc["warnings"][0]["code"], "DRM_MAYBE_PROTECTED")
        self.assertIn("DRM_MAYBE_PROTECTED", mcp_resp["result"]["content"][0]["text"])

        # 4. Real HTTP download_media + MCP dokitool_download_media + CLI download --format text preserve top-level DRM warning
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            out_dir.mkdir()
            dl_res = downloader.download_media(
                self.client,
                drm_url,
                out_dir,
                allow_write=True,
                allow_ffmpeg=False,
                connections=1,
            )
            dl_warnings = dl_res.get("warnings") or []
            self.assertTrue(any("DRM_MAYBE_PROTECTED" in w for w in dl_warnings), msg=f"got {dl_warnings}")
            dl_text = cli._render_download_text(dl_res)
            self.assertIn("warning: [DRM_MAYBE_PROTECTED]", dl_text)

            rw_srv = mcp_server.DokiToolMCPServer(self.client, allow_write=True, output_dir=out_dir)
            mcp_dl = rw_srv.handle_request({
                "jsonrpc": "2.0",
                "id": 43,
                "method": "tools/call",
                "params": {
                    "name": "dokitool_download_media",
                    "arguments": {"url": drm_url, "filename": "drm_check.mp4"},
                },
            })
            assert mcp_dl is not None
            mcp_dl_warnings = mcp_dl["result"]["structuredContent"].get("warnings") or []
            self.assertTrue(any("DRM_MAYBE_PROTECTED" in w for w in mcp_dl_warnings), msg=f"got {mcp_dl_warnings}")


if __name__ == "__main__":
    unittest.main()
