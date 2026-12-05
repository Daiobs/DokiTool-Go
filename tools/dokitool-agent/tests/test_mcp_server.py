"""Offline unit tests for tools/dokitool-agent/mcp_server.py (stdio JSON-RPC 2.0 MCP)."""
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
import mcp_server  # noqa: E402
import security  # noqa: E402


class _MCPMockHandler(BaseHTTPRequestHandler):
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

        if parsed.path == "/api/platforms":
            self._send_json(200, {
                "schema_version": "1.0",
                "code": "OK",
                "data": {"platforms": [{"id": "youtube", "name": "YouTube", "site_url": "https://www.youtube.com/", "capabilities": ["video"]}]},
            })
            return

        if parsed.path == "/api/parse":
            target = (qs.get("url") or [""])[0]
            if "auth-fail" in target:
                self._send_json(401, {
                    "schema_version": "1.0",
                    "code": "INVALID_INPUT",
                    "error": {"code": "INVALID_INPUT", "message": "Rejected https://cdn.example.com/a.mp4?sig=LEAKED_SIG", "retryable": False},
                })
                return
            if "partial-gallery" in target:
                self._send_json(200, {
                    "schema_version": "1.0",
                    "code": "OK",
                    "data": {
                        "platform": "xiaohongshu",
                        "content_id": "gal42",
                        "title": "Partial Gallery",
                        "source_url": "https://www.xiaohongshu.com/explore/gal42?xsec_token=SECRET_XSEC",
                        "items": [
                            {
                                "id": "img-1",
                                "type": "image",
                                "state": "ready",
                                "default": {"variant_id": "v1", "source_id": "s1", "url": f"{self.base_url}/cdn/img1.jpg?sign=LEAKED_SIGN_1"},
                                "variants": [{
                                    "id": "v1",
                                    "label": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": f"{self.base_url}/cdn/img1.jpg?sign=LEAKED_SIGN_1"}]},
                                }],
                            },
                            {
                                "id": "img-2",
                                "type": "image",
                                "state": "ready",
                                "default": {"variant_id": "v2", "source_id": "s2", "url": f"{self.base_url}/cdn/missing.jpg"},
                                "variants": [{
                                    "id": "v2",
                                    "label": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s2", "url": f"{self.base_url}/cdn/missing.jpg"}]},
                                }],
                            },
                        ],
                    },
                })
                return
            if "mux" in target:
                variants = [{
                    "id": "mux-1",
                    "label": "1080p",
                    "state": "ready",
                    "delivery": {
                        "kind": "mux",
                        "output": {"container": "mp4", "extension": "mp4"},
                        "resources": [
                            {"id": "v", "role": "video", "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/v.mp4"}]}},
                            {"id": "a", "role": "audio", "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/a.m4a"}]}},
                        ],
                    },
                }]
                default_sel = None
            else:
                variants = [{
                    "id": "file-1",
                    "label": "720p",
                    "state": "ready",
                    "metadata": {"extension": "mp4", "mime_type": "video/mp4"},
                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": f"{self.base_url}/cdn/video.mp4"}]},
                }]
                default_sel = {"variant_id": "file-1", "source_id": "s1", "url": f"{self.base_url}/cdn/video.mp4"}

            self._send_json(200, {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "youtube",
                    "content_id": "mcp123",
                    "title": "MCP Sample",
                    "source_url": "https://www.youtube.com/watch?v=mcp123",
                    "items": [{"id": "item-1", "type": "video", "state": "ready", "default": default_sel, "variants": variants}],
                    "attachments": [{
                        "id": "sub-en",
                        "role": "subtitle",
                        "language": "en",
                        "title": "English",
                        "track_kind": "manual",
                        "resource": {
                            "id": "res-sub-en",
                            "role": "subtitle",
                            "metadata": {"container": "vtt", "extension": "vtt", "mime_type": "text/vtt"},
                            "delivery": {"kind": "file", "sources": [{"url": f"{self.base_url}/cdn/en.vtt"}]},
                        },
                    }],
                },
            })
            return

        if parsed.path == "/cdn/en.vtt":
            body = b"WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nMCP subtitle line\n"
            self.send_response(200)
            self.send_header("Content-Type", "text/vtt")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/cdn/img1.jpg":
            body = b"\xff\xd8\xff\xe0" + b"J" * 32 + b"\xff\xd9"
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path in ("/cdn/video.mp4", "/cdn/v.mp4", "/cdn/a.m4a"):
            body = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"X" * 32
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_response(404)
        self.end_headers()


class MCPServerTests(unittest.TestCase):
    def setUp(self) -> None:
        handler_cls = type("BoundMCPHandler", (_MCPMockHandler,), {})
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

    def test_readonly_default_lifecycle_hides_and_rejects_download_and_stdout_json_purity(self) -> None:
        srv = mcp_server.DokiToolMCPServer(self.client, fetcher=self.local_fetcher)
        requests = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}}),
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "ping"}),
            json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}),
            json.dumps({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/1"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "dokitool_list_platforms", "arguments": {}}}),
            json.dumps({"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://example.com/v/1"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "dokitool_extract_subtitles", "arguments": {"url": "https://example.com/v/1", "lang": "en", "track_kind": "manual", "format": "text"}}}),
            "{broken-json",
            json.dumps({"jsonrpc": "2.0", "id": 8, "method": "unknown/method"}),
        ]
        stdin = io.StringIO("\n".join(requests) + "\n")
        stdout = io.StringIO()
        stderr = io.StringIO()

        rc = srv.serve_forever(stdin=stdin, stdout=stdout, stderr=stderr)
        self.assertEqual(rc, 0)
        self.assertIn("mode=read-only", stderr.getvalue())

        # Every single stdout line MUST parse as clean JSON-RPC 2.0 (notifications emit no line).
        raw_lines = [line for line in stdout.getvalue().splitlines() if line]
        self.assertEqual(len(raw_lines), 9)
        responses = [json.loads(line) for line in raw_lines]
        by_id = {resp.get("id"): resp for resp in responses if resp.get("id") is not None}

        self.assertEqual(by_id[1]["result"]["serverInfo"]["name"], "dokitool-agent")
        self.assertEqual(by_id[2]["result"], {})

        tool_names = [t["name"] for t in by_id[3]["result"]["tools"]]
        self.assertEqual(
            tool_names,
            [
                "dokitool_list_platforms",
                "dokitool_inspect_media",
                "dokitool_parse_media",
                "dokitool_extract_subtitles",
                "dokitool_triage_urls",
            ],
        )
        self.assertNotIn("dokitool_download_media", tool_names)

        # Explicitly calling dokitool_download_media in read-only mode MUST be rejected.
        self.assertIn("error", by_id[4])
        self.assertEqual(by_id[4]["error"]["code"], -32602)

        # Read-only tools succeed cleanly.
        self.assertFalse(by_id[5]["result"]["isError"])
        self.assertEqual(by_id[5]["result"]["structuredContent"]["count"], 1)
        self.assertFalse(by_id[6]["result"]["isError"])
        self.assertEqual(by_id[6]["result"]["structuredContent"]["platform"], "youtube")
        self.assertFalse(by_id[7]["result"]["isError"])
        self.assertEqual(by_id[7]["result"]["structuredContent"]["tracks"][0]["content"], "MCP subtitle line\n")

        # Parse error & unknown method
        parse_err = next(r for r in responses if r.get("id") is None)
        self.assertEqual(parse_err["error"]["code"], -32700)
        self.assertEqual(by_id[8]["error"]["code"], -32601)

    def test_opt_in_write_jail_symlink_escape_ffmpeg_gate_and_redaction(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            out_dir = tmp_path / "mcp_out"
            out_dir.mkdir()
            outside_file = tmp_path / "outside.txt"
            outside_file.write_text("do-not-touch", encoding="utf-8")
            (out_dir / "sym_escape.mp4").symlink_to(outside_file)

            # Invalid flag combinations rejected at constructor and CLI level
            with self.assertRaises(security.SecurityError):
                mcp_server.DokiToolMCPServer(self.client, allow_write=True, output_dir=None)
            with self.assertRaises(security.SecurityError):
                mcp_server.DokiToolMCPServer(self.client, allow_write=False, output_dir=out_dir)
            with self.assertRaises(security.SecurityError):
                mcp_server.DokiToolMCPServer(self.client, allow_write=False, allow_ffmpeg=True)

            err_buf = io.StringIO()
            with mock.patch("sys.stderr", err_buf):
                self.assertEqual(cli.main(["mcp", "--api-base", self.base_url, "--allow-write"]), 2)
                self.assertEqual(cli.main(["mcp", "--api-base", self.base_url, "--allow-ffmpeg"]), 2)

            # Write-enabled (without ffmpeg)
            rw_srv = mcp_server.DokiToolMCPServer(
                self.client, allow_write=True, output_dir=out_dir, allow_ffmpeg=False, fetcher=self.local_fetcher
            )
            names = [t["name"] for t in rw_srv.tool_definitions()]
            self.assertIn("dokitool_download_media", names)

            # Valid jailed download succeeds
            ok_resp = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 10, "method": "tools/call",
                "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/1", "filename": "ok.mp4"}},
            })
            self.assertFalse(ok_resp["result"]["isError"])
            self.assertTrue((out_dir / "ok.mp4").is_file())

            # Path traversal and symlink escape rejected
            for bad_fn in ("../escape.mp4", "sym_escape.mp4", "/tmp/abs.mp4"):
                bad_resp = rw_srv.handle_request({
                    "jsonrpc": "2.0", "id": 11, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/1", "filename": bad_fn}},
                })
                self.assertTrue(bad_resp["result"]["isError"], msg=bad_fn)
                self.assertEqual(bad_resp["result"]["structuredContent"]["error"]["code"], "SECURITY_ERROR")
            self.assertEqual(outside_file.read_text(encoding="utf-8"), "do-not-touch")

            # ffmpeg gate: blocked without --allow-ffmpeg
            mux_blocked = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 12, "method": "tools/call",
                "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/mux", "mux_with_ffmpeg": True}},
            })
            self.assertTrue(mux_blocked["result"]["isError"])
            self.assertEqual(mux_blocked["result"]["structuredContent"]["error"]["code"], "FFMPEG_DISABLED")

            # ffmpeg enabled: succeeds with shell=False
            def _fake_ffmpeg(cmd, **kwargs):
                self.assertFalse(kwargs.get("shell"))
                Path(cmd[-1]).write_bytes(b"MUXED")
                return subprocess.CompletedProcess(cmd, 0, b"", b"")

            ff_srv = mcp_server.DokiToolMCPServer(
                self.client,
                allow_write=True,
                output_dir=out_dir,
                allow_ffmpeg=True,
                fetcher=self.local_fetcher,
                subprocess_runner=_fake_ffmpeg,
            )
            # Even when server started with --allow-ffmpeg, per-call mux_with_ffmpeg=False/omitted MUST refuse mux!
            mux_per_call_blocked = ff_srv.handle_request({
                "jsonrpc": "2.0", "id": 125, "method": "tools/call",
                "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/mux", "filename": "no_mux.mp4"}},
            })
            self.assertTrue(mux_per_call_blocked["result"]["isError"])
            self.assertFalse((out_dir / "no_mux.mp4").exists())

            with mock.patch("shutil.which", return_value="/usr/bin/ffmpeg"):
                mux_ok = ff_srv.handle_request({
                    "jsonrpc": "2.0", "id": 13, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/mux", "filename": "m.mp4", "mux_with_ffmpeg": True}},
                })
            self.assertFalse(mux_ok["result"]["isError"])
            self.assertEqual((out_dir / "m.mp4").read_bytes(), b"MUXED")

            # Non-string optional args return clean INVALID_INPUT tool error without crashing MCP
            for bad_args in (
                {"url": "https://example.com/v/1", "platform": 123},
                {"url": "https://example.com/v/1", "filename": 123},
                {"url": "https://example.com/v/1", "subtitle_lang": 42},
            ):
                bad_type_resp = rw_srv.handle_request({
                    "jsonrpc": "2.0", "id": 135, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": bad_args},
                })
                self.assertTrue(bad_type_resp["result"]["isError"])
                self.assertEqual(bad_type_resp["result"]["structuredContent"]["error"]["code"], "INVALID_INPUT")

            # OSError inside tool execution returns redacted TOOL_ERROR without crashing
            with mock.patch("mcp_server.download_media", side_effect=PermissionError("denied https://cdn.test/v?sig=OS_SECRET")):
                os_err_resp = rw_srv.handle_request({
                    "jsonrpc": "2.0", "id": 136, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/1"}},
                })
            self.assertTrue(os_err_resp["result"]["isError"])
            self.assertEqual(os_err_resp["result"]["structuredContent"]["error"]["code"], "TOOL_ERROR")
            self.assertNotIn("OS_SECRET", json.dumps(os_err_resp))

            # Unknown arguments (additionalProperties: false), invalid enum, and no-clobber default
            unknown_arg_resp = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 137, "method": "tools/call",
                "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://example.com/v/1", "evil": 1}},
            })
            self.assertTrue(unknown_arg_resp["result"]["isError"])
            self.assertEqual(unknown_arg_resp["result"]["structuredContent"]["error"]["code"], "INVALID_INPUT")

            bad_enum_resp = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 138, "method": "tools/call",
                "params": {"name": "dokitool_extract_subtitles", "arguments": {"url": "https://example.com/v/1", "format": "exe"}},
            })
            self.assertTrue(bad_enum_resp["result"]["isError"])
            self.assertEqual(bad_enum_resp["result"]["structuredContent"]["error"]["code"], "INVALID_INPUT")

            # Notification tools/call (missing id) must not execute side effects
            notif_resp = rw_srv.handle_request({
                "jsonrpc": "2.0", "method": "tools/call",
                "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/1", "filename": "notif.mp4"}},
            })
            self.assertIsNone(notif_resp)
            self.assertFalse((out_dir / "notif.mp4").exists())

            # No-clobber default in MCP download tool unless overwrite=True
            no_clobber_resp = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 139, "method": "tools/call",
                "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/1", "filename": "ok.mp4"}},
            })
            self.assertTrue(no_clobber_resp["result"]["isError"])
            self.assertEqual(no_clobber_resp["result"]["structuredContent"]["error"]["code"], "TOOL_ERROR")
            overwrite_resp = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 140, "method": "tools/call",
                "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v/1", "filename": "ok.mp4", "overwrite": True}},
            })
            self.assertFalse(overwrite_resp["result"]["isError"])

            # Oversized stdin line returns -32600 without OOM
            oversized = io.StringIO("x" * (mcp_server.MAX_MCP_LINE_BYTES + 128) + "\n")
            ov_out = io.StringIO()
            rw_srv.serve_forever(stdin=oversized, stdout=ov_out, stderr=io.StringIO())
            self.assertEqual(json.loads(ov_out.getvalue().strip())["error"]["code"], -32600)

            # Tool annotations present
            dl_def = next(t for t in rw_srv.tool_definitions() if t["name"] == "dokitool_download_media")
            self.assertTrue(dl_def["annotations"]["destructiveHint"])
            self.assertFalse(dl_def["annotations"]["readOnlyHint"])

            # Error redaction: signed query params & env token never leaked
            secret = "MCPSecretToken1234567890ABCDEFGHIJKLM"
            with mock.patch.dict("os.environ", {"DOKITOOL_API_TOKEN": secret}, clear=False):
                redacted = rw_srv.handle_request({
                    "jsonrpc": "2.0", "id": 14, "method": "tools/call",
                    "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://example.com/auth-fail"}},
                })
            self.assertTrue(redacted["result"]["isError"])
            err_text = json.dumps(redacted)
            self.assertNotIn("LEAKED_SIG", err_text)
            self.assertNotIn(secret, err_text)

    def test_real_subprocess_stdio_mcp_stdout_purity(self) -> None:
        entry = AGENT_DIR / "dokitool_agent.py"
        payload = (
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}) + "\n"
            + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}) + "\n"
        )
        proc = subprocess.run(
            [sys.executable, "-B", str(entry), "mcp", "--api-base", self.base_url],
            input=payload,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        lines = [line for line in proc.stdout.splitlines() if line]
        self.assertEqual(len(lines), 2)
        parsed = [json.loads(line) for line in lines]
        self.assertEqual(parsed[0]["id"], 1)
        tool_names = [t["name"] for t in parsed[1]["result"]["tools"]]
        self.assertEqual(
            tool_names,
            [
                "dokitool_list_platforms",
                "dokitool_inspect_media",
                "dokitool_parse_media",
                "dokitool_extract_subtitles",
                "dokitool_triage_urls",
            ],
        )
        self.assertIn("mode=read-only", proc.stderr)

    def test_mcp_and_api_client_survive_malformed_ok_envelopes_without_crashing(self) -> None:
        # 1. api_client.api_get rejects OK envelope with missing/null/non-dict data cleanly
        for bad_payload in (
            {"schema_version": "1.0", "code": "OK"},
            {"schema_version": "1.0", "code": "OK", "data": None},
            {"schema_version": "1.0", "code": "OK", "data": ["not-a-dict"]},
        ):
            raw = json.dumps(bad_payload).encode("utf-8")
            fake_resp = security.FetchResponse(status=200, url=f"{self.base_url}/api/parse", headers={}, body=raw)
            with mock.patch.object(self.local_fetcher, "fetch_bytes", return_value=fake_resp):
                with self.assertRaises(api_client.DokiToolAPIError) as ctx:
                    self.client.parse("https://example.com/v/malformed")
                self.assertEqual(ctx.exception.code, "INVALID_RESPONSE")

        # 2. summarize_platforms tolerates non-list capabilities without TypeError
        summary = api_client.summarize_platforms({
            "code": "OK",
            "data": {"platforms": [{"id": "yt", "name": "YT", "capabilities": 12345}]},
        })
        self.assertEqual(summary["count"], 1)
        self.assertEqual(summary["platforms"][0]["capabilities"], [])

        # 3. MCP server survives malformed client responses and continues serving subsequent RPCs
        srv = mcp_server.DokiToolMCPServer(self.client, fetcher=self.local_fetcher)
        with mock.patch.object(self.client, "parse", return_value={"code": "OK", "data": None}):
            stdin_lines = "\n".join([
                json.dumps({
                    "jsonrpc": "2.0", "id": 101, "method": "tools/call",
                    "params": {"name": "dokitool_extract_subtitles", "arguments": {"url": "https://example.com/v/1"}},
                }),
                json.dumps({
                    "jsonrpc": "2.0", "id": 102, "method": "tools/call",
                    "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://example.com/v/1", "resolve_item_id": "item-1"}},
                }),
                json.dumps({"jsonrpc": "2.0", "id": 103, "method": "ping"}),
            ]) + "\n"
            out_buf = io.StringIO()
            rc = srv.serve_forever(stdin=io.StringIO(stdin_lines), stdout=out_buf, stderr=io.StringIO())
        self.assertEqual(rc, 0)
        resps = [json.loads(ln) for ln in out_buf.getvalue().splitlines() if ln.strip()]
        by_id = {r["id"]: r for r in resps}
        self.assertEqual(set(by_id.keys()), {101, 102, 103})
        self.assertTrue(by_id[101]["result"]["isError"])
        self.assertEqual(by_id[101]["result"]["structuredContent"]["error"]["code"], "INVALID_RESPONSE")
        self.assertTrue(by_id[102]["result"]["isError"])
        self.assertEqual(by_id[102]["result"]["structuredContent"]["error"]["code"], "INVALID_RESPONSE")
        self.assertEqual(by_id[103]["result"], {})

        # 4. Unexpected non-RuntimeError inside a tool is caught as INTERNAL_ERROR rather than killing MCP
        with mock.patch.object(self.client, "list_platforms", side_effect=TypeError("unexpected type drift")):
            resp = srv.handle_request({
                "jsonrpc": "2.0", "id": 104, "method": "tools/call",
                "params": {"name": "dokitool_list_platforms", "arguments": {}},
            })
        self.assertTrue(resp["result"]["isError"])
        self.assertEqual(resp["result"]["structuredContent"]["error"]["code"], "INTERNAL_ERROR")

    def test_dokitool_build_bundle_mcp_security_gates_partial_and_ffmpeg(self) -> None:
        # 1. Read-only mode hides and rejects dokitool_build_bundle with JSON-RPC -32602
        ro_srv = mcp_server.DokiToolMCPServer(self.client, fetcher=self.local_fetcher)
        ro_names = [t["name"] for t in ro_srv.tool_definitions()]
        self.assertNotIn("dokitool_build_bundle", ro_names)
        ro_rejected = ro_srv.handle_request({
            "jsonrpc": "2.0", "id": 201, "method": "tools/call",
            "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/v/1"}},
        })
        self.assertIn("error", ro_rejected)
        self.assertEqual(ro_rejected["error"]["code"], -32602)
        self.assertIn("read-only mode", ro_rejected["error"]["message"])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            out_dir = tmp_path / "bundles"
            out_dir.mkdir()
            outside_target = tmp_path / "outside_dir"
            outside_target.mkdir()
            sentinel = outside_target / "keep.txt"
            sentinel.write_text("intact", encoding="utf-8")

            spawned_cmds: list[list[str]] = []

            def _forbidden_runner(cmd, **kwargs):
                spawned_cmds.append(list(cmd))
                raise AssertionError(f"subprocess should not run when ffmpeg is disabled: {cmd}")

            # 2. Write-enabled mode (without --allow-ffmpeg)
            rw_srv = mcp_server.DokiToolMCPServer(
                self.client,
                allow_write=True,
                output_dir=out_dir,
                allow_ffmpeg=False,
                fetcher=self.local_fetcher,
                subprocess_runner=_forbidden_runner,
            )
            rw_tools = {t["name"]: t for t in rw_srv.tool_definitions()}
            self.assertIn("dokitool_build_bundle", rw_tools)
            bundle_def = rw_tools["dokitool_build_bundle"]
            self.assertTrue(bundle_def["annotations"]["destructiveHint"])
            self.assertFalse(bundle_def["annotations"]["readOnlyHint"])
            props = bundle_def["inputSchema"]["properties"]
            self.assertFalse(props["extract_keyframes"]["default"])
            self.assertFalse(props["prepare_asr_audio"]["default"])
            self.assertFalse(props["mux_with_ffmpeg"]["default"])
            self.assertFalse(props["overwrite"]["default"])

            # 2a. Explicit ffmpeg opt-in flags fail closed BEFORE touching network or disk
            for flag_name in ("extract_keyframes", "prepare_asr_audio", "mux_with_ffmpeg"):
                blocked = rw_srv.handle_request({
                    "jsonrpc": "2.0", "id": 202, "method": "tools/call",
                    "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/v/1", flag_name: True}},
                })
                self.assertTrue(blocked["result"]["isError"], msg=flag_name)
                self.assertEqual(blocked["result"]["structuredContent"]["error"]["code"], "FFMPEG_DISABLED", msg=flag_name)
            self.assertEqual(spawned_cmds, [])

            # 2b. Default call succeeds with zero subprocesses, builds manifest + media + subtitles
            ok_resp = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 203, "method": "tools/call",
                "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/v/1"}},
            })
            self.assertFalse(ok_resp["result"]["isError"], msg=ok_resp)
            sc = ok_resp["result"]["structuredContent"]
            self.assertEqual(sc["status"], "ok")
            self.assertEqual(sc["manifest"]["status"], "ok")
            self.assertEqual(sc["manifest"]["provenance"]["parse_api_calls"], 1)
            self.assertEqual(sc["manifest"]["subtitles"]["count"], 1)
            self.assertEqual(sc["manifest"]["keyframes"]["status"], "skipped_disabled")
            self.assertEqual(sc["manifest"]["asr_audio"]["status"], "skipped_disabled")
            self.assertFalse(sc["manifest"]["honesty"]["semantic_video_understanding_executed"])
            self.assertFalse(sc["manifest"]["honesty"]["asr_transcription_executed"])
            self.assertTrue(Path(sc["manifest_path"]).is_file())
            self.assertEqual(spawned_cmds, [])

            # 2c. No-clobber by default; overwrite=True atomically replaces
            no_clobber = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 204, "method": "tools/call",
                "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/v/1"}},
            })
            self.assertTrue(no_clobber["result"]["isError"])
            overwritten = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 205, "method": "tools/call",
                "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/v/1", "overwrite": True}},
            })
            self.assertFalse(overwritten["result"]["isError"])

            # 2d. Partial multi-item gallery returns isError=False with honest status="partial" & redacted URLs
            partial_resp = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 206, "method": "tools/call",
                "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/partial-gallery", "all_items": True}},
            })
            self.assertFalse(partial_resp["result"]["isError"], msg=partial_resp)
            psc = partial_resp["result"]["structuredContent"]
            self.assertEqual(psc["status"], "partial")
            self.assertEqual(psc["manifest"]["status"], "partial")
            self.assertEqual(psc["manifest"]["ok_item_count"], 1)
            self.assertEqual(psc["manifest"]["failed_item_count"], 1)
            dumped = json.dumps(psc)
            self.assertNotIn("LEAKED_SIGN_1", dumped)
            self.assertNotIn("SECRET_XSEC", dumped)

            # 2e. Invalid all_items + item_id combination rejected cleanly
            bad_combo = rw_srv.handle_request({
                "jsonrpc": "2.0", "id": 207, "method": "tools/call",
                "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/v/1", "all_items": True, "item_id": "item-1"}},
            })
            self.assertTrue(bad_combo["result"]["isError"])
            self.assertEqual(bad_combo["result"]["structuredContent"]["error"]["code"], "INVALID_INPUT")

            # 2f. Pre-planted symlink bundle dir is rejected with SECURITY_ERROR even when overwrite=True
            sym_out = tmp_path / "sym_bundles"
            sym_out.mkdir()
            (sym_out / "youtube_mcp123_bundle").symlink_to(outside_target)
            sym_srv = mcp_server.DokiToolMCPServer(
                self.client, allow_write=True, output_dir=sym_out, allow_ffmpeg=False, fetcher=self.local_fetcher
            )
            sym_resp = sym_srv.handle_request({
                "jsonrpc": "2.0", "id": 208, "method": "tools/call",
                "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/v/1", "overwrite": True}},
            })
            self.assertTrue(sym_resp["result"]["isError"])
            self.assertEqual(sym_resp["result"]["structuredContent"]["error"]["code"], "SECURITY_ERROR")
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "intact")

            # 3. Write + --allow-ffmpeg mode
            ff_calls: list[list[str]] = []

            def _fake_media_runner(cmd, **kwargs):
                ff_calls.append(list(cmd))
                exe = Path(cmd[0]).name
                if exe == "ffprobe":
                    payload = json.dumps({
                        "format": {"duration": "4.0", "bit_rate": "128000", "format_name": "mp4"},
                        "streams": [
                            {"codec_type": "video", "codec_name": "h264", "width": 640, "height": 360},
                            {"codec_type": "audio", "codec_name": "aac", "sample_rate": "44100", "channels": 2},
                        ],
                    })
                    return subprocess.CompletedProcess(cmd, 0, payload, "")
                # ffmpeg invocations: pass1 scene detect, keyframe extract, or ASR WAV export
                out_arg = cmd[-1]
                if out_arg == "-":
                    return subprocess.CompletedProcess(cmd, 0, "", "[Parsed_showinfo] n:0 pts_time:1.0\n")
                out_path = Path(out_arg)
                if out_path.suffix == ".jpg":
                    out_path.write_bytes(b"\xff\xd8\xff\xe0" + b"K" * 64 + b"\xff\xd9")
                elif out_path.suffix == ".wav":
                    out_path.write_bytes(b"RIFF" + b"\x00" * 100)
                return subprocess.CompletedProcess(cmd, 0, "", "")

            ff_out = tmp_path / "ff_bundles"
            ff_out.mkdir()
            ff_srv = mcp_server.DokiToolMCPServer(
                self.client,
                allow_write=True,
                output_dir=ff_out,
                allow_ffmpeg=True,
                fetcher=self.local_fetcher,
                which_fn=lambda tool: f"/usr/bin/{tool}" if tool in ("ffmpeg", "ffprobe") else None,
                subprocess_runner=_fake_media_runner,
            )

            # 3a. Even when --allow-ffmpeg is enabled on server, omitting opt-in flags runs ZERO ffmpeg/ffprobe calls
            ff_default = ff_srv.handle_request({
                "jsonrpc": "2.0", "id": 209, "method": "tools/call",
                "params": {"name": "dokitool_build_bundle", "arguments": {"url": "https://example.com/v/1"}},
            })
            self.assertFalse(ff_default["result"]["isError"])
            self.assertEqual(ff_calls, [], "Default dokitool_build_bundle must not spawn ffmpeg/ffprobe without explicit opt-in")

            # 3b. Opting into extract_keyframes + prepare_asr_audio runs local ffmpeg/ffprobe and indexes outputs
            ff_optin = ff_srv.handle_request({
                "jsonrpc": "2.0", "id": 210, "method": "tools/call",
                "params": {
                    "name": "dokitool_build_bundle",
                    "arguments": {
                        "url": "https://example.com/v/1",
                        "overwrite": True,
                        "extract_keyframes": True,
                        "prepare_asr_audio": True,
                        "max_keyframes": 4,
                    },
                },
            })
            self.assertFalse(ff_optin["result"]["isError"], msg=ff_optin)
            fsc = ff_optin["result"]["structuredContent"]
            self.assertGreater(len(ff_calls), 0)
            self.assertEqual(fsc["manifest"]["keyframes"]["status"], "extracted")
            self.assertGreaterEqual(fsc["manifest"]["keyframes"]["kept_frames"], 1)
            self.assertEqual(fsc["manifest"]["asr_audio"]["status"], "ready_for_downstream_asr_not_executed")
            self.assertFalse(fsc["manifest"]["honesty"]["semantic_video_understanding_executed"])
            self.assertFalse(fsc["manifest"]["honesty"]["asr_transcription_executed"])


if __name__ == "__main__":
    unittest.main()
