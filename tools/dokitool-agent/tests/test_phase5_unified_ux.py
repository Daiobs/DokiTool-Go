"""Phase 5 cross-language golden contract & Agent CLI/MCP capability regression tests."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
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

        if parsed.path.startswith("/yt/"):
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
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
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
                "_download_routes_atomic",
                return_value=(preserved_part, 0, True, {}),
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


if __name__ == "__main__":
    unittest.main()
