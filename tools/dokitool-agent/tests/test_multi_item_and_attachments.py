"""Tests for M1 single-parse multi-item album/multi-P downloads and standalone attachment downloads."""
from __future__ import annotations

import copy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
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


class _MockM1Handler(BaseHTTPRequestHandler):
    parse_calls: list[str] = []
    resolve_calls: list[str] = []
    media_hits: list[str] = []
    expire_once_keys: set[str] = set()
    auth_fail_on_resolve_id: str | None = None

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def _send_json(self, status: int, obj: dict) -> None:
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _base(self) -> str:
        host, port = self.server.server_address[:2]
        return f"http://{host}:{port}"

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        base = self._base()

        if parsed.path == "/api/parse":
            target = (qs.get("url") or [""])[0]
            self.__class__.parse_calls.append(target)

            if "xhs-album9" in target:
                items = [
                    {
                        "id": f"img-{i}",
                        "type": "image",
                        "state": "ready",
                        "title": f"Photo {i}",
                        "default": {"variant_id": f"v-{i}"},
                        "variants": [{
                            "id": f"v-{i}",
                            "state": "ready",
                            "label": "Original",
                            "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                            "delivery": {
                                "kind": "file",
                                "sources": [{"id": f"s-{i}", "url": f"{base}/cdn/img/{i}.jpg"}],
                            },
                        }],
                    }
                    for i in range(1, 10)
                ]
                self._send_json(200, {
                    "schema_version": "1.0",
                    "code": "OK",
                    "data": {
                        "platform": "xiaohongshu",
                        "content_id": "xhs999",
                        "title": "9-photo travel note",
                        "source_url": target,
                        "default_item_id": "img-1",
                        "items": items,
                    },
                })
                return

            if "xhs-partial" in target:
                items = [
                    {
                        "id": "img-ok-1",
                        "type": "image",
                        "state": "ready",
                        "default": {"variant_id": "v-1"},
                        "variants": [{
                            "id": "v-1", "state": "ready",
                            "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                            "delivery": {"kind": "file", "sources": [{"id": "s-1", "url": f"{base}/cdn/img/1.jpg"}]},
                        }],
                    },
                    {
                        "id": "img-404",
                        "type": "image",
                        "state": "ready",
                        "default": {"variant_id": "v-2"},
                        "variants": [{
                            "id": "v-2", "state": "ready",
                            "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                            "delivery": {"kind": "file", "sources": [{"id": "s-2", "url": f"{base}/cdn/missing.jpg"}]},
                        }],
                    },
                    {
                        "id": "img-ok-3",
                        "type": "image",
                        "state": "ready",
                        "default": {"variant_id": "v-3"},
                        "variants": [{
                            "id": "v-3", "state": "ready",
                            "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                            "delivery": {"kind": "file", "sources": [{"id": "s-3", "url": f"{base}/cdn/img/3.jpg"}]},
                        }],
                    },
                ]
                self._send_json(200, {
                    "schema_version": "1.0", "code": "OK",
                    "data": {
                        "platform": "xiaohongshu", "content_id": "xhspartial",
                        "title": "Partial album", "source_url": target,
                        "default_item_id": "img-ok-1", "items": items,
                    },
                })
                return

            if "bili-huge25" in target:
                items = [
                    {
                        "id": f"ep-{i}",
                        "type": "video",
                        "state": "ready" if i == 1 else "deferred",
                        "resolve_url": f"/api/resolve?schema_version=1.0&url={urllib.parse.quote(target, safe='')}&item_id=ep-{i}",
                        "variants": ([{
                            "id": "v-ep1", "state": "ready",
                            "metadata": {"extension": "mp4", "mime_type": "video/mp4", "has_audio": True},
                            "delivery": {"kind": "file", "sources": [{"id": "s1", "url": f"{base}/cdn/ep/1.mp4"}]},
                        }] if i == 1 else []),
                    }
                    for i in range(1, 26)
                ]
                self._send_json(200, {
                    "schema_version": "1.0", "code": "OK",
                    "data": {
                        "platform": "bilibili", "content_id": "BV1HUGE25",
                        "title": "25-part course", "source_url": target,
                        "default_item_id": "ep-1", "items": items,
                    },
                })
                return

            if "ig-split-att" in target:
                self._send_json(200, {
                    "schema_version": "1.0", "code": "OK",
                    "data": {
                        "platform": "instagram", "content_id": "CTApqC8BGWd",
                        "title": "Instagram Reel", "source_url": target,
                        "refresh_url": f"/api/parse?schema_version=1.0&url={urllib.parse.quote(target, safe='')}",
                        "default_item_id": "video-1",
                        "items": [{
                            "id": "video-1", "type": "video", "state": "ready",
                            "variants": [{
                                "id": "v-720-silent", "state": "ready", "label": "720p (仅视频无声)",
                                "metadata": {"extension": "mp4", "video_codec": "avc1.64001F", "has_audio": False, "height": 720},
                                "delivery": {"kind": "file", "sources": [{"id": "sv", "url": f"{base}/cdn/ig_video.mp4"}]},
                            }],
                        }],
                        "attachments": [
                            {
                                "id": "att-ig-audio",
                                "role": "background_audio",
                                "title": "Original Audio",
                                "resource": {
                                    "id": "res-ig-a",
                                    "role": "audio",
                                    "metadata": {"audio_codec": "mp4a.40.5", "has_audio": True},
                                    "delivery": {"kind": "file", "sources": [{"id": "sa", "url": f"{base}/cdn/ig_audio_track"}]},
                                },
                            },
                            {
                                "id": "att-sub-en",
                                "role": "subtitle",
                                "language": "en",
                                "track_kind": "manual",
                                "resource": {
                                    "id": "res-sub",
                                    "role": "subtitle",
                                    "metadata": {"extension": "vtt", "mime_type": "text/vtt"},
                                    "delivery": {"kind": "file", "sources": [{"id": "ss", "url": f"{base}/cdn/sub.vtt"}]},
                                },
                            },
                        ],
                    },
                })
                return

        if parsed.path == "/api/resolve":
            iid = (qs.get("item_id") or [""])[0]
            self.__class__.resolve_calls.append(iid)
            if self.__class__.auth_fail_on_resolve_id and iid == self.__class__.auth_fail_on_resolve_id:
                self._send_json(401, {
                    "schema_version": "1.0",
                    "code": "INVALID_INPUT",
                    "error": {"code": "INVALID_INPUT", "message": "Invalid Bearer token", "retryable": False},
                })
                return
            ep_num = iid.replace("ep-", "")
            self._send_json(200, {
                "schema_version": "1.0", "code": "OK",
                "data": {
                    "platform": "bilibili", "content_id": "BV1HUGE25",
                    "title": "25-part course",
                    "source_url": (qs.get("url") or [""])[0],
                    "default_item_id": iid,
                    "items": [{
                        "id": iid, "type": "video", "state": "ready",
                        "variants": [{
                            "id": f"v-{iid}", "state": "ready",
                            "metadata": {"extension": "mp4", "mime_type": "video/mp4", "has_audio": True},
                            "delivery": {"kind": "file", "sources": [{"id": f"s-{iid}", "url": f"{base}/cdn/ep/{ep_num}.mp4"}]},
                        }],
                    }],
                    "attachments": [{
                        "id": f"bilibili-audio-{iid}",
                        "role": "background_audio",
                        "title": f"Audio {iid}",
                        "resource": {
                            "id": f"ra-{iid}", "role": "audio",
                            "metadata": {"extension": "m4a", "mime_type": "audio/mp4", "has_audio": True},
                            "delivery": {"kind": "file", "sources": [{"id": f"sa-{iid}", "url": f"{base}/cdn/audio/{ep_num}.m4a"}]},
                        },
                    }],
                },
            })
            return

        if parsed.path.startswith("/cdn/"):
            self.__class__.media_hits.append(parsed.path)
            if parsed.path == "/cdn/missing.jpg":
                self.send_response(404)
                self.end_headers()
                return
            if parsed.path in self.__class__.expire_once_keys:
                self.__class__.expire_once_keys.remove(parsed.path)
                self.send_response(403)
                self.end_headers()
                return
            if parsed.path.startswith("/cdn/img/"):
                payload = b"\xff\xd8\xff\xe0" + f"IMG:{parsed.path}".encode("utf-8") + (b"A" * 120)
                ctype = "image/jpeg"
            elif parsed.path == "/cdn/ig_audio_track":
                payload = b"\x00\x00\x00\x18ftypM4A " + (b"B" * 200)
                ctype = "application/octet-stream"
            elif parsed.path.endswith(".m4a"):
                payload = b"\x00\x00\x00\x18ftypM4A " + (b"C" * 160)
                ctype = "audio/mp4"
            else:
                payload = b"\x00\x00\x00\x18ftypmp42" + f"MP4:{parsed.path}".encode("utf-8") + (b"D" * 180)
                ctype = "video/mp4"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        self.send_response(404)
        self.end_headers()


class MultiItemAndAttachmentDownloadTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _MockM1Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        cls.thread.start()
        cls.api_base = f"http://127.0.0.1:{cls.port}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=3)

    def setUp(self) -> None:
        _MockM1Handler.parse_calls = []
        _MockM1Handler.resolve_calls = []
        _MockM1Handler.media_hits = []
        _MockM1Handler.expire_once_keys = set()
        _MockM1Handler.auth_fail_on_resolve_id = None
        self.fetcher = security.SafeHTTPFetcher(
            timeout=5.0,
            url_validator=lambda u, **kw: urllib.parse.urlsplit(u),
        )
        self.client = api_client.DokiToolClient(
            api_base=self.api_base,
            fetcher=self.fetcher,
            timeout=5.0,
        )

    def test_album9_single_parse_all_items_vs_default_omission_warning(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dokitool-m1-album-") as tmp:
            out_single = Path(tmp) / "single"
            out_all = Path(tmp) / "all"

            # 1. Default single-item download saves default item AND emits explicit omission warning (no silent 89% drop)
            res_single = downloader.download_media(
                self.client, "https://xhslink.com/o/xhs-album9", out_single, allow_write=True,
            )
            self.assertEqual(len(_MockM1Handler.parse_calls), 1)
            self.assertEqual(len(res_single["files"]), 1)
            self.assertEqual(res_single["omitted_item_count"], 8)
            self.assertTrue(any("--all-items" in w and "8 more item(s) omitted" in w for w in res_single.get("warnings", [])))

            # 2. --all-items downloads all 9 images in ONE single /api/parse call with deterministic 001..009 names
            _MockM1Handler.parse_calls.clear()
            res_all = downloader.download_media(
                self.client, "https://xhslink.com/o/xhs-album9", out_all, allow_write=True, all_items=True,
            )
            self.assertEqual(len(_MockM1Handler.parse_calls), 1, "all_items must parse exactly once")
            self.assertEqual(res_all["status"], "ok")
            self.assertEqual(res_all["mode"], "multi_item")
            self.assertEqual(res_all["requested_count"], 9)
            self.assertEqual(res_all["ok_count"], 9)
            self.assertEqual(res_all["error_count"], 0)
            self.assertEqual(len(res_all["files"]), 9)
            names = [f["file"] for f in res_all["files"]]
            self.assertEqual(names, sorted(names))
            self.assertTrue(all(f"_{idx:03d}_" in names[idx - 1] for idx in range(1, 10)))
            for f in res_all["files"]:
                self.assertTrue((out_all / f["file"]).is_file())

    def test_multi_item_bounds_deferred_resolve_partial_failure_and_auth_abort(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dokitool-m1-multi-") as tmp:
            out_dir = Path(tmp)

            # 1. all_items on >20 item work fails closed (never silently truncates 25 -> 20)
            with self.assertRaises(downloader.DownloadError) as ctx:
                downloader.download_media(
                    self.client, "https://www.bilibili.com/video/bili-huge25", out_dir,
                    allow_write=True, all_items=True,
                )
            self.assertEqual(ctx.exception.code, "MULTI_ITEM_LIMIT_EXCEEDED")

            # 2. Explicit item_ids downloads ready + deferred episodes with deduplication in one parse
            _MockM1Handler.parse_calls.clear()
            _MockM1Handler.resolve_calls.clear()
            res_eps = downloader.download_media(
                self.client, "https://www.bilibili.com/video/bili-huge25", out_dir / "eps",
                allow_write=True, item_ids=["ep-1", "ep-3", "ep-3", "ep-5"],
            )
            self.assertEqual(len(_MockM1Handler.parse_calls), 1)
            self.assertEqual(_MockM1Handler.resolve_calls, ["ep-3", "ep-5"])
            self.assertEqual(res_eps["status"], "ok")
            self.assertEqual(res_eps["requested_count"], 3)
            self.assertEqual(res_eps["ok_count"], 3)
            self.assertEqual(len(res_eps["files"]), 3)

            # 3. Unknown item_id fails closed BEFORE downloading any files
            with self.assertRaises(downloader.DownloadError) as miss_ctx:
                downloader.download_media(
                    self.client, "https://www.bilibili.com/video/bili-huge25", out_dir / "miss",
                    allow_write=True, item_ids=["ep-1", "ep-999"],
                )
            self.assertEqual(miss_ctx.exception.code, "CONTENT_UNAVAILABLE")
            self.assertEqual(list((out_dir / "miss").iterdir()), [])

            # 4. Partial failure isolates 404 item and returns status='partial' + CLI exit code 4
            buf = io.StringIO()
            with mock.patch("sys.stdout", buf), mock.patch.object(
                cli, "DokiToolClient", return_value=self.client,
            ):
                rc = cli.main([
                    "download", "https://xhslink.com/o/xhs-partial",
                    "--allow-write", "--output-dir", str(out_dir / "partial"),
                    "--all-items", "--format", "json",
                ])
            self.assertEqual(rc, 4)
            parsed_out = json.loads(buf.getvalue())
            self.assertEqual(parsed_out["status"], "partial")
            self.assertEqual(parsed_out["ok_count"], 2)
            self.assertEqual(parsed_out["error_count"], 1)
            self.assertEqual(len(parsed_out["files"]), 2)

            # 5. Cumulative byte cap prevents N-item disk amplification
            res_cap = downloader.download_media(
                self.client, "https://xhslink.com/o/xhs-album9", out_dir / "capped",
                allow_write=True, all_items=True, max_media_bytes=200,
            )
            self.assertEqual(res_cap["status"], "partial")
            self.assertEqual(res_cap["ok_count"], 1)
            self.assertEqual(res_cap["error_count"], 8)
            self.assertLessEqual(res_cap["total_bytes"], 200)

            # 6. HTTP 401 on deferred resolve aborts immediately (never swallowed as per-item error)
            _MockM1Handler.auth_fail_on_resolve_id = "ep-3"
            with self.assertRaises(api_client.DokiToolAuthError):
                downloader.download_media(
                    self.client, "https://www.bilibili.com/video/bili-huge25", out_dir / "auth",
                    allow_write=True, item_ids=["ep-1", "ep-3", "ep-5"],
                )

    def test_standalone_attachment_download_instagram_asr_refresh_deferred_and_mcp_e2e(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dokitool-m1-att-") as tmp:
            out_dir = Path(tmp)
            srv = mcp_server.DokiToolMCPServer(
                self.client, allow_write=True, output_dir=out_dir, fetcher=self.fetcher,
            )

            # 1. Inspect Instagram silent-video-only + background_audio -> actionable download_attachment
            insp = srv.handle_request({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": "dokitool_inspect_media", "arguments": {"url": "https://www.instagram.com/p/ig-split-att/"}},
            })
            self.assertFalse(insp["result"]["isError"])
            sc = insp["result"]["structuredContent"]
            asr = sc["items"][0]["asr_audio_candidate"]
            self.assertEqual(asr["source"], "audio_attachment")
            self.assertTrue(asr["actionable_via_download_tool"])
            self.assertEqual(asr["consumption_mode"], "download_attachment")
            self.assertEqual(asr["download_args"], {"item_id": "video-1", "attachment_id": "att-ig-audio"})

            # 2. Download audio_attachment via MCP with 1x CDN 403 expiry refresh retry & codec-based .m4a inference
            _MockM1Handler.expire_once_keys.add("/cdn/ig_audio_track")
            dl = srv.handle_request({
                "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                "params": {
                    "name": "dokitool_download_media",
                    "arguments": {"url": "https://www.instagram.com/p/ig-split-att/", **asr["download_args"]},
                },
            })
            self.assertFalse(dl["result"]["isError"], msg=dl)
            dl_sc = dl["result"]["structuredContent"]
            self.assertEqual(dl_sc["attachment_id"], "att-ig-audio")
            self.assertEqual(dl_sc["attachment_role"], "background_audio")
            saved_name = dl_sc["files"][0]["file"]
            self.assertTrue(saved_name.endswith(".m4a"), msg=saved_name)
            self.assertTrue((out_dir / saved_name).is_file())

            # 3. Deferred Bilibili episode attachment download auto-resolves episode first
            dl_def_att = downloader.download_media(
                self.client, "https://www.bilibili.com/video/bili-huge25", out_dir,
                allow_write=True, item_id="ep-4", attachment_id="bilibili-audio-ep-4",
            )
            self.assertEqual(dl_def_att["attachment_id"], "bilibili-audio-ep-4")
            self.assertTrue((out_dir / dl_def_att["files"][0]["file"]).is_file())

            # 4. Subtitle attachment fails closed (directs user to subtitles tool)
            bad_sub = srv.handle_request({
                "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                "params": {
                    "name": "dokitool_download_media",
                    "arguments": {"url": "https://www.instagram.com/p/ig-split-att/", "attachment_id": "att-sub-en"},
                },
            })
            self.assertTrue(bad_sub["result"]["isError"])
            self.assertEqual(bad_sub["result"]["structuredContent"]["error"]["code"], "INVALID_INPUT")

            # 5. Mutually exclusive parameter combinations fail closed before hitting network
            _MockM1Handler.parse_calls.clear()
            for bad_args in (
                {"url": "https://xhslink.com/o/xhs-album9", "all_items": True, "filename": "a.jpg"},
                {"url": "https://xhslink.com/o/xhs-album9", "all_items": True, "item_ids": ["img-1"]},
                {"url": "https://xhslink.com/o/xhs-album9", "item_ids": ["img-1"], "variant_id": "v-1"},
                {"url": "https://www.instagram.com/p/ig-split-att/", "attachment_id": "att-ig-audio", "variant_id": "v-720-silent"},
                {"url": "https://www.instagram.com/p/ig-split-att/", "attachment_id": "att-ig-audio", "all_items": True},
            ):
                resp = srv.handle_request({
                    "jsonrpc": "2.0", "id": 4, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": bad_args},
                })
                self.assertTrue(resp["result"]["isError"], msg=bad_args)
            self.assertEqual(_MockM1Handler.parse_calls, [], "invalid combinations must fail closed before network calls")

            # 6. MCP multi-item album download succeeds end-to-end
            dl_mcp_all = srv.handle_request({
                "jsonrpc": "2.0", "id": 5, "method": "tools/call",
                "params": {
                    "name": "dokitool_download_media",
                    "arguments": {"url": "https://xhslink.com/o/xhs-album9", "all_items": True},
                },
            })
            self.assertFalse(dl_mcp_all["result"]["isError"], msg=dl_mcp_all)
            self.assertEqual(dl_mcp_all["result"]["structuredContent"]["ok_count"], 9)

    def test_audio_attachment_delivery_kind_contract_consistency_file_vs_hls(self) -> None:
        """G3-V4-01: inspect/digest must only claim download_attachment for delivery.kind=='file'."""
        # 1. Schema-valid background_audio with delivery.kind='hls' (silent video only):
        #    inspect MUST mark discovery_only (actionable=False, no download_args), matching downloader rejection.
        hls_only_env = {
            "schema_version": "1.0",
            "code": "OK",
            "data": {
                "platform": "instagram",
                "content_id": "ig-hls-att-only",
                "title": "HLS Audio Attachment Sample",
                "source_url": "https://www.instagram.com/p/ig-hls-att-only/",
                "default_item_id": "video-1",
                "items": [{
                    "id": "video-1",
                    "index": 1,
                    "type": "video",
                    "state": "ready",
                    "variants": [{
                        "id": "v-720-silent",
                        "label": "720p (video only)",
                        "metadata": {"extension": "mp4", "mime_type": "video/mp4", "width": 720, "height": 1280, "has_audio": False},
                        "delivery": {"kind": "file", "sources": [{"id": "s-v", "url": f"{self.api_base}/cdn/ig_silent_720.mp4", "access": "direct"}]},
                    }],
                    "default": {"variant_id": "v-720-silent", "source_id": "s-v", "url": f"{self.api_base}/cdn/ig_silent_720.mp4", "access": "direct"},
                }],
                "attachments": [{
                    "id": "att-hls-bgm",
                    "role": "background_audio",
                    "title": "HLS Audio Stream",
                    "resource": {
                        "id": "res-hls-bgm",
                        "role": "audio",
                        "metadata": {"extension": "m3u8", "mime_type": "application/vnd.apple.mpegurl", "audio_bitrate_bps": 64000},
                        "delivery": {
                            "kind": "hls",
                            "sources": [{"id": "s-hls", "url": f"{self.api_base}/cdn/bgm.m3u8", "access": "direct"}],
                        },
                    },
                }],
            },
        }
        hls_digest = api_client.build_media_digest(hls_only_env)
        hls_asr = hls_digest["items"][0]["asr_audio_candidate"]
        self.assertEqual(hls_asr["source"], "audio_attachment")
        self.assertEqual(hls_asr["consumption_mode"], "discovery_only")
        self.assertFalse(hls_asr["actionable_via_download_tool"])
        self.assertEqual(hls_asr["delivery_kind"], "hls")
        self.assertNotIn("download_args", hls_asr)
        self.assertTrue(any("unsupported delivery kind 'hls'" in hint for hint in hls_digest.get("next_actions", [])))
        with self.assertRaises(downloader.DownloadError) as ctx:
            downloader._select_attachment(hls_only_env["data"], "att-hls-bgm")
        self.assertEqual(ctx.exception.code, "UNSUPPORTED_ATTACHMENT")

        # 2. Audible progressive video + HLS background_audio -> related_audio_attachment stays discovery_only
        prog_with_hls_att = copy.deepcopy(hls_only_env)
        prog_with_hls_att["data"]["items"][0]["variants"][0]["metadata"]["has_audio"] = True
        prog_digest = api_client.build_media_digest(prog_with_hls_att)
        rel_att = prog_digest["items"][0]["asr_audio_candidate"]["related_audio_attachment"]
        self.assertEqual(rel_att["attachment_id"], "att-hls-bgm")
        self.assertEqual(rel_att["consumption_mode"], "discovery_only")
        self.assertFalse(rel_att["actionable_via_download_tool"])
        self.assertNotIn("download_args", rel_att)

        # 3. Mixed lower-bitrate HLS + higher-bitrate direct 'file' attachment:
        #    inspect MUST prefer the directly downloadable 'file' attachment and mark it actionable.
        mixed_env = copy.deepcopy(hls_only_env)
        mixed_env["data"]["attachments"].append({
            "id": "att-file-bgm",
            "role": "background_audio",
            "title": "Direct File Audio",
            "resource": {
                "id": "res-file-bgm",
                "role": "audio",
                "metadata": {"extension": "m4a", "mime_type": "audio/mp4", "audio_codec": "mp4a.40.5", "audio_bitrate_bps": 128000},
                "delivery": {
                    "kind": "file",
                    "sources": [{"id": "s-file", "url": f"{self.api_base}/cdn/ig_audio_track", "access": "direct"}],
                },
            },
        })
        mixed_digest = api_client.build_media_digest(mixed_env)
        mixed_asr = mixed_digest["items"][0]["asr_audio_candidate"]
        self.assertEqual(mixed_asr["source"], "audio_attachment")
        self.assertEqual(mixed_asr["attachment_id"], "att-file-bgm")
        self.assertEqual(mixed_asr["delivery_kind"], "file")
        self.assertEqual(mixed_asr["consumption_mode"], "download_attachment")
        self.assertTrue(mixed_asr["actionable_via_download_tool"])
        self.assertEqual(mixed_asr["download_args"], {"item_id": "video-1", "attachment_id": "att-file-bgm"})
        selected = downloader._select_attachment(mixed_env["data"], "att-file-bgm")
        self.assertEqual(selected["id"], "att-file-bgm")


if __name__ == "__main__":
    unittest.main()
