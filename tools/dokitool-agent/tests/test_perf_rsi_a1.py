"""Offline regression tests for Exp A1 Agent transport, chunked/HLS transfer, split-mux resume, and MCP parse cache."""
from __future__ import annotations

import http.server
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

AGENT_DIR = Path(__file__).resolve().parent.parent
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import api_client
import chunked_downloader
import downloader
import hls_downloader
import http_transport
from http_transport import SafeHTTPFetcher
import mcp_server
import security


class _CountingHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True

    def __init__(self, addr: tuple[str, int], handler_cls: type[http.server.BaseHTTPRequestHandler]) -> None:
        self.accept_count = 0
        self._accept_lock = threading.Lock()
        super().__init__(addr, handler_cls)

    def get_request(self):
        sock, addr = super().get_request()
        with self._accept_lock:
            self.accept_count += 1
        return sock, addr


class AgentPerfA1Tests(unittest.TestCase):
    def test_keepalive_pool_reuses_socket_and_retries_stale_idle_close(self) -> None:
        close_next_idle = {"drop": False}
        req_seen = {"count": 0}

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args) -> None:
                pass

            def do_GET(self) -> None:
                req_seen["count"] += 1
                if close_next_idle["drop"]:
                    # Simulate upstream abruptly closing a pooled idle keep-alive socket.
                    close_next_idle["drop"] = False
                    self.close_connection = True
                    self.connection.close()
                    return
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                self.wfile.write(body)

        srv = _CountingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        th.start()
        fetcher = SafeHTTPFetcher(
            timeout=5.0,
            no_proxy=True,
            allowed_media_ports=None,
            allowed_loopback_origin=("http", "127.0.0.1", port),
        )
        try:
            url = f"http://127.0.0.1:{port}/ping"
            for _ in range(25):
                resp = fetcher.fetch_bytes(url, max_bytes=4096, allow_loopback=True, media_mode=False)
                self.assertEqual(resp.status, 200)
            self.assertEqual(srv.accept_count, 1, "25 sequential HTTP/1.1 GETs must reuse 1 keep-alive TCP socket")

            # Force stale close on the next request -> must retry once on fresh socket seamlessly
            close_next_idle["drop"] = True
            resp2 = fetcher.fetch_bytes(url, max_bytes=4096, allow_loopback=True, media_mode=False)
            self.assertEqual(resp2.status, 200)
            self.assertEqual(srv.accept_count, 2)
        finally:
            fetcher.close()
            srv.shutdown()
            srv.server_close()

    def test_ssl_context_created_once_per_fetcher(self) -> None:
        fetcher = SafeHTTPFetcher(timeout=5.0, no_proxy=True)
        try:
            with mock.patch("http_transport.ssl.create_default_context", wraps=http_transport_ssl_default()) as spy:
                c1 = fetcher._get_ssl_context()
                c2 = fetcher._get_ssl_context()
                self.assertIs(c1, c2)
                self.assertEqual(spy.call_count, 1)
        finally:
            fetcher.close()

    def test_hls_sliding_window_and_transient_503_single_retry_without_retrying_403(self) -> None:
        seg_body = b"\x47" + (b"\x00" * 187) * 4
        attempts: dict[str, int] = {}
        lock = threading.Lock()

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args) -> None:
                pass

            def do_GET(self) -> None:
                with lock:
                    attempts[self.path] = attempts.get(self.path, 0) + 1
                    n = attempts[self.path]
                if self.path == "/ok.m3u8":
                    lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:2"]
                    for i in range(12):
                        lines.extend(["#EXTINF:1.0,", f"/seg/{i}.ts"])
                    lines.append("#EXT-X-ENDLIST")
                    body = ("\n".join(lines) + "\n").encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Connection", "keep-alive")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/exp.m3u8":
                    body = b"#EXTM3U\n#EXTINF:1.0,\n/seg/expired.ts\n#EXT-X-ENDLIST\n"
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/seg/expired.ts":
                    self.send_response(403)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if self.path == "/seg/5.ts" and n == 1:
                    self.send_response(503)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if self.path.startswith("/seg/"):
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(seg_body)))
                    self.send_header("Connection", "keep-alive")
                    self.end_headers()
                    self.wfile.write(seg_body)
                    return
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

        srv = _CountingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        th.start()
        fetcher = SafeHTTPFetcher(
            timeout=5.0,
            no_proxy=True,
            allowed_media_ports=None,
            allowed_loopback_origin=("http", "127.0.0.1", port),
        )
        try:
            base = f"http://127.0.0.1:{port}"
            with tempfile.TemporaryDirectory() as td:
                out_dir = Path(td)
                part, nbytes, ext, expired = hls_downloader.download_hls_to_staged_part(
                    fetcher, [f"{base}/ok.m3u8"], out_dir, "ok", {}, hls_engine="builtin", connections=4
                )
                self.assertFalse(expired)
                self.assertEqual(ext, "ts")
                self.assertEqual(nbytes, 12 * len(seg_body))
                self.assertEqual(attempts["/seg/5.ts"], 2, "transient 503 segment must retry once and succeed")

                _, _, _, expired2 = hls_downloader.download_hls_to_staged_part(
                    fetcher, [f"{base}/exp.m3u8"], out_dir, "exp", {}, hls_engine="builtin", connections=2
                )
                self.assertTrue(expired2)
                self.assertEqual(attempts["/seg/expired.ts"], 1, "403 expired segment must NEVER retry")
        finally:
            fetcher.close()
            srv.shutdown()
            srv.server_close()

    def test_split_mux_audio_403_refresh_preserves_completed_video_resume_checkpoint(self) -> None:
        video_bytes = b"V" * (128 * 1024)
        audio_bytes = b"A" * (64 * 1024)
        counters = {"video_data_reqs_before_refresh": 0, "video_data_reqs_after_refresh": 0, "audio_reqs": 0, "parse_reqs": 0}
        lock = threading.Lock()

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args) -> None:
                pass

            def do_GET(self) -> None:
                if self.path.startswith("/api/parse"):
                    with lock:
                        counters["parse_reqs"] += 1
                        pnum = counters["parse_reqs"]
                    base = f"http://127.0.0.1:{self.server.server_address[1]}"
                    env = {
                        "schema_version": "1.0",
                        "code": "OK",
                        "data": {
                            "platform": "bilibili",
                            "content_id": "BV1resume",
                            "source_url": "https://www.bilibili.com/video/BV1resume",
                            "title": "SplitMuxResume",
                            "default_item_id": "it1",
                            "items": [
                                {
                                    "id": "it1",
                                    "type": "video",
                                    "default": None,
                                    "default_unavailable_reason": "processing_required",
                                    "variants": [
                                        {
                                            "id": "v1080",
                                            "metadata": {"width": 1920, "height": 1080, "has_audio": False, "container": "mp4", "extension": "mp4", "evidence": "upstream"},
                                            "delivery": {"kind": "file", "sources": [{"id": "sv", "url": f"{base}/video.mp4"}]},
                                        },
                                        {
                                            "id": "a128",
                                            "metadata": {"has_audio": True, "mime_type": "audio/mp4", "extension": "m4a", "evidence": "upstream"},
                                            "delivery": {"kind": "file", "sources": [{"id": "sa", "url": f"{base}/audio.m4a?gen={pnum}"}]},
                                        },
                                    ],
                                }
                            ],
                        },
                    }
                    raw = json.dumps(env).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                if self.path == "/video.mp4":
                    rng = self.headers.get("Range", "")
                    if rng.startswith("bytes="):
                        s_s, e_s = rng[6:].split("-", 1)
                        s = int(s_s)
                        e = int(e_s) if e_s else len(video_bytes) - 1
                        if e > 0:
                            with lock:
                                if counters["parse_reqs"] <= 1:
                                    counters["video_data_reqs_before_refresh"] += 1
                                else:
                                    counters["video_data_reqs_after_refresh"] += 1
                        chunk = video_bytes[s : e + 1]
                        self.send_response(206)
                        self.send_header("Content-Range", f"bytes {s}-{e}/{len(video_bytes)}")
                        self.send_header("ETag", '"vid-v1"')
                        self.send_header("Content-Length", str(len(chunk)))
                        self.end_headers()
                        self.wfile.write(chunk)
                        return
                if self.path.startswith("/audio.m4a"):
                    with lock:
                        counters["audio_reqs"] += 1
                    if "gen=1" in self.path:
                        self.send_response(403)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    rng = self.headers.get("Range", "")
                    if rng.startswith("bytes="):
                        s_s, e_s = rng[6:].split("-", 1)
                        s = int(s_s)
                        e = int(e_s) if e_s else len(audio_bytes) - 1
                        chunk = audio_bytes[s : e + 1]
                        self.send_response(206)
                        self.send_header("Content-Range", f"bytes {s}-{e}/{len(audio_bytes)}")
                        self.send_header("ETag", '"aud-v2"')
                        self.send_header("Content-Length", str(len(chunk)))
                        self.end_headers()
                        self.wfile.write(chunk)
                        return
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

        srv = _CountingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        th.start()
        fetcher = SafeHTTPFetcher(
            timeout=5.0,
            no_proxy=True,
            allowed_media_ports=None,
            allowed_loopback_origin=("http", "127.0.0.1", port),
        )
        client = api_client.DokiToolClient(f"http://127.0.0.1:{port}", fetcher=fetcher)

        def fake_ffmpeg(cmd, **kwargs):
            # cmd ends with [..., "-f", mux_fmt, out_path]; copy input bytes so mux output is non-empty
            out_path = Path(cmd[-1])
            v_in = Path(cmd[cmd.index("-i") + 1])
            out_path.write_bytes(v_in.read_bytes()[:1024] + b"MUXED")
            return mock.Mock(returncode=0, stderr=b"")

        try:
            with tempfile.TemporaryDirectory() as td:
                out_dir = Path(td)
                with mock.patch("downloader.shutil.which", return_value="/usr/bin/ffmpeg"):
                    res = downloader.download_media(
                        client,
                        "https://www.bilibili.com/video/BV1resume",
                        out_dir,
                        allow_write=True,
                        allow_ffmpeg=True,
                        variant_id="v1080",
                        connections=2,
                        resume=True,
                        min_chunked_bytes=32 * 1024,
                        min_split_bytes=16 * 1024,
                        subprocess_runner=fake_ffmpeg,
                    )
                self.assertEqual(counters["parse_reqs"], 2, "must have refreshed parse envelope after audio 403")
                self.assertEqual(res["files"][0]["role"], "muxed")
                self.assertGreaterEqual(counters["video_data_reqs_before_refresh"], 1)
                self.assertEqual(
                    counters["video_data_reqs_after_refresh"],
                    0,
                    "post-refresh attempt must reuse 100% of completed video checkpoint with 0 data re-downloads",
                )
                # All temporary .part and .record.json sidecars cleaned up after successful mux
                leftovers = [p.name for p in out_dir.iterdir() if p.name.startswith(".")]
                self.assertEqual(leftovers, [])
        finally:
            srv.shutdown()
            client.close()
            srv.server_close()

    def test_mcp_opt_in_parse_cache_ttl_debug_bypass_and_refresh_invalidation(self) -> None:
        calls = {"parse": 0}

        class StubClient(api_client.DokiToolClient):
            def api_get(self, path_and_query: str):
                calls["parse"] += 1
                return {
                    "schema_version": "1.0",
                    "code": "OK",
                    "data": {
                        "platform": "douyin",
                        "content_id": f"cid-{calls['parse']}",
                        "source_url": "https://www.douyin.com/video/123",
                        "items": [],
                    },
                }

        # Default (CLI) has parse_cache_ttl=0 -> never caches
        cli_client = StubClient("https://snap.dokitool.com")
        cli_client.parse("https://www.douyin.com/video/123")
        cli_client.parse("https://www.douyin.com/video/123")
        self.assertEqual(calls["parse"], 2)

        # MCP opt-in cache hits on repeat parse, bypasses on debug=True, and invalidates on refresh()
        calls["parse"] = 0
        mcp_client = StubClient("https://snap.dokitool.com", parse_cache_ttl=60.0)
        p1 = mcp_client.parse("https://www.douyin.com/video/123")
        p2 = mcp_client.parse("https://www.douyin.com/video/123")
        self.assertEqual(calls["parse"], 1)
        self.assertEqual(p1["data"]["content_id"], p2["data"]["content_id"])
        # Mutating caller copy must not corrupt cached entry
        p2["data"]["content_id"] = "mutated"
        p3 = mcp_client.parse("https://www.douyin.com/video/123")
        self.assertEqual(p3["data"]["content_id"], "cid-1")
        # debug=True bypasses cache
        mcp_client.parse("https://www.douyin.com/video/123", debug=True)
        self.assertEqual(calls["parse"], 2)
        # refresh() bypasses and invalidates cache
        r = mcp_client.refresh(p1["data"], fallback_url="https://www.douyin.com/video/123")
        self.assertEqual(calls["parse"], 3)
        self.assertEqual(r["data"]["content_id"], "cid-3")

    def test_pooled_response_context_manager_non_2xx_error_and_unresumable_part_cleanup(self) -> None:
        # 1. Pooled response supports `with resp:` and raises HTTPStatusError on non-redirect 3xx (e.g., 304)
        class StatusHandler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args) -> None:
                pass

            def do_GET(self) -> None:
                if self.path == "/ok":
                    body = b"hello"
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/not-modified":
                    self.send_response(304)
                    self.end_headers()
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), StatusHandler)
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        port = srv.server_address[1]
        fetcher = http_transport.SafeHTTPFetcher(
            no_proxy=True,
            allowed_loopback_origin=("http", "127.0.0.1", port),
        )
        try:
            resp, _ = fetcher.open_url(f"http://127.0.0.1:{port}/ok", allow_loopback=True, media_mode=False)
            with resp:
                self.assertEqual(resp.getcode(), 200)
                self.assertEqual(resp.read(), b"hello")
            with self.assertRaises(security.HTTPStatusError) as ctx:
                fetcher.open_url(f"http://127.0.0.1:{port}/not-modified", allow_loopback=True, media_mode=False)
            self.assertEqual(ctx.exception.status, 304)
        finally:
            fetcher.close()
            srv.shutdown()
            srv.server_close()

        # 2. Split-mux with resume=True and resume_key_prefix=None cleans up random unresumable .part on failure
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            v_part = root / ".demo.1234.abcd.part"
            v_part.write_bytes(b"unresumable-video")
            item = {
                "id": "it1",
                "type": "video",
                "variants": [
                    {
                        "id": "v1080",
                        "metadata": {"width": 1920, "height": 1080, "has_audio": False, "container": "mp4", "extension": "mp4"},
                        "delivery": {"kind": "file", "sources": [{"id": "sv", "url": "https://cdn.example.com/v.mp4"}]},
                    },
                    {
                        "id": "a128",
                        "metadata": {"has_audio": True, "mime_type": "audio/mp4", "extension": "m4a"},
                        "delivery": {"kind": "file", "sources": [{"id": "sa", "url": "https://cdn.example.com/a.m4a"}]},
                    },
                ],
            }
            call_idx = {"n": 0}

            def fake_staged(*args, **kwargs):
                call_idx["n"] += 1
                if call_idx["n"] == 1:
                    return (v_part, v_part, len(b"unresumable-video"), False, None, {})
                raise downloader.DownloadError("simulated audio error", code="AUDIO_FAILED")

            fake_client = api_client.DokiToolClient("https://snap.dokitool.com")
            try:
                with mock.patch.object(downloader, "_download_routes_to_staged_part", side_effect=fake_staged):
                    with self.assertRaises(downloader.DownloadError):
                        downloader._download_variant_files(
                            fake_client,
                            item["variants"][0],
                            None,
                            root,
                            "demo",
                            explicit_filename=None,
                            allow_ffmpeg=True,
                            max_media_bytes=1024 * 1024,
                            subprocess_runner=subprocess.run,
                            resume=True,
                            resume_key_prefix=None,
                            item=item,
                            attachments=[],
                        )
                self.assertFalse(v_part.exists(), "unresumable random .part must be deleted when resume_key_prefix is None")
            finally:
                fake_client.close()

    def test_no_clobber_o_excl_fallback_blocks_concurrent_race_and_symlinks(self) -> None:
        import errno

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # 1) Clean fallback success when os.link raises ENOTSUP returns final inode & removes tmp
            tmp_ok = root / ".part-ok"
            tmp_ok.write_bytes(b"clean-fallback-payload")
            final_ok = root / "clean.mp4"
            with mock.patch("os.link", side_effect=OSError(errno.ENOTSUP, "hard links unsupported")):
                fid = downloader._commit_atomic_file(tmp_ok, final_ok, overwrite=False)
            self.assertFalse(tmp_ok.exists())
            self.assertEqual(final_ok.read_bytes(), b"clean-fallback-payload")
            st = os.lstat(final_ok)
            self.assertEqual(fid, (st.st_dev, st.st_ino))

            # 2) Concurrent 8-thread race on fallback path: exactly 1 wins, 7 raise FILE_EXISTS, zero clobber
            shared_final = root / "raced.mp4"
            tmps = []
            for i in range(8):
                p = root / f".part-race-{i}"
                p.write_bytes(f"winner-payload-{i:02d}".encode("ascii"))
                tmps.append((i, p))
            barrier = threading.Barrier(8)
            winners: list[int] = []
            errors: list[str] = []
            lock = threading.Lock()

            def worker(idx: int, src: Path) -> None:
                barrier.wait()
                try:
                    downloader._commit_atomic_file(src, shared_final, overwrite=False)
                    with lock:
                        winners.append(idx)
                except downloader.DownloadError as exc:
                    with lock:
                        errors.append(f"{exc.code}:{exc}")

            with mock.patch("os.link", side_effect=OSError(errno.EXDEV, "cross-device link")):
                threads = [threading.Thread(target=worker, args=(i, p)) for i, p in tmps]
                for th in threads:
                    th.start()
                for th in threads:
                    th.join(timeout=5)
            self.assertEqual(len(winners), 1)
            self.assertEqual(len(errors), 7)
            self.assertTrue(all(e.startswith("TOOL_ERROR:") and "no-clobber" in e for e in errors), errors)
            self.assertEqual(shared_final.read_bytes(), f"winner-payload-{winners[0]:02d}".encode("ascii"))

            # 3) Dangling symlink at final_path is never followed or clobbered
            dangling = root / "dangling.mp4"
            dangling.symlink_to(root / "nonexistent-target.mp4")
            tmp_sym = root / ".part-sym"
            tmp_sym.write_bytes(b"should-not-write")
            with mock.patch("os.link", side_effect=OSError(errno.EPERM, "operation not permitted")):
                with self.assertRaises(downloader.DownloadError) as ctx:
                    downloader._commit_atomic_file(tmp_sym, dangling, overwrite=False)
            self.assertEqual(ctx.exception.code, "TOOL_ERROR")
            self.assertIn("no-clobber", str(ctx.exception))
            self.assertTrue(dangling.is_symlink())
            self.assertFalse((root / "nonexistent-target.mp4").exists())

            # 4) Copy I/O error removes partial destination without deleting source tmp
            tmp_io = root / ".part-io"
            tmp_io.write_bytes(b"0123456789")
            final_io = root / "partial.mp4"
            with (
                mock.patch("os.link", side_effect=OSError(errno.ENOTSUP, "unsupported")),
                mock.patch("os.fsync", side_effect=OSError(errno.EIO, "simulated disk I/O error")),
            ):
                with self.assertRaises(OSError):
                    downloader._commit_atomic_file(tmp_io, final_io, overwrite=False)
            self.assertFalse(final_io.exists(), "partial destination must be unlinked on fallback write failure")
            self.assertTrue(tmp_io.exists(), "source tmp must remain for caller cleanup/resume")

            # 5) Failure in os.fstat/os.fdopen closes dst_fd cleanly and removes orphan destination
            tmp_fderr = root / ".part-fderr"
            tmp_fderr.write_bytes(b"payload")
            final_fderr = root / "fderr.mp4"
            with (
                mock.patch("os.link", side_effect=OSError(errno.ENOSYS, "function not implemented")),
                mock.patch("os.fdopen", side_effect=OSError(errno.EMFILE, "fdopen failed")),
            ):
                with self.assertRaises(OSError):
                    downloader._commit_atomic_file(tmp_fderr, final_fderr, overwrite=False)
            self.assertFalse(final_fderr.exists(), "orphan file must be removed if os.fdopen fails")
            self.assertTrue(tmp_fderr.exists())

    def test_token_redaction_charset_constructor_injection_and_owner_fallback_warning(self) -> None:
        import io
        import contextlib

        # Valid validate_token ASCII punctuation outside old [A-Za-z0-9._~+/=-]
        punct_tok = "tok!@#secret$%^&*()_+:;[]{}|1234567890"
        self.assertEqual(security.validate_token(punct_tok), punct_tok)

        # 1) Unknown Bearer token with ASCII punctuation is fully redacted by _BEARER_RE,
        #    and a Bearer token sharing a prefix with an env/extra secret never leaks its tail.
        with mock.patch.dict("os.environ", {}, clear=True):
            cleaned = security.redact_sensitive(f"Authorization: Bearer {punct_tok} failed")
            prefix_cleaned = security.redact_sensitive(
                f"Authorization: Bearer {punct_tok}.jwt_tail_secret_XYZ987 failed",
                extra_secrets=(punct_tok,),
            )
        self.assertNotIn("secret", cleaned)
        self.assertNotIn("1234567890", cleaned)
        self.assertIn("Bearer [REDACTED]", cleaned)
        self.assertNotIn("jwt_tail_secret_XYZ987", prefix_cleaned)
        self.assertIn("Bearer [REDACTED] failed", prefix_cleaned)

        # 2) Constructor-injected token (not in os.environ) is redacted across API errors, probes, & MCP
        with mock.patch.dict("os.environ", {}, clear=True):
            client = api_client.DokiToolClient("https://snap.dokitool.com", token=punct_tok, max_retries=0)
            try:
                fake_err = security.HTTPStatusError(
                    500,
                    "https://snap.dokitool.com/api/parse?url=x",
                    {},
                    json.dumps({"code": "UPSTREAM_ERROR", "error": {"code": "UPSTREAM_ERROR", "message": f"bad key {punct_tok}"}}).encode(),
                )
                with mock.patch.object(client.fetcher, "fetch_bytes", side_effect=fake_err):
                    with self.assertRaises(api_client.DokiToolAPIError) as api_ctx:
                        client.api_get("/api/platforms")
                self.assertNotIn(punct_tok, str(api_ctx.exception))
                self.assertIn("[REDACTED_TOKEN]", str(api_ctx.exception))

                # Network error path in probe_endpoint
                with mock.patch.object(client.fetcher, "fetch_bytes", side_effect=OSError(f"boom {punct_tok}")):
                    probe = client.probe_endpoint("/api/stats")
                self.assertNotIn(punct_tok, probe.get("note", ""))

                # MCP tool error & parse warning paths
                server = mcp_server.DokiToolMCPServer(client)
                with mock.patch.object(client, "parse", side_effect=RuntimeError(f"leaked {punct_tok}")):
                    rpc_resp = server.handle_request({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://example.com/v"}},
                    })
                self.assertNotIn(punct_tok, json.dumps(rpc_resp))

                with mock.patch.object(
                    client,
                    "parse",
                    return_value={
                        "code": "OK",
                        "data": {"platform": "douyin", "items": []},
                        "warnings": [{"code": "TEST_WARN", "message": f"echo {punct_tok}"}],
                    },
                ):
                    warn_resp = server.handle_request({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://example.com/v"}},
                    })
                self.assertNotIn(punct_tok, json.dumps(warn_resp))
            finally:
                client.close()

        # 3) DOKITOOL_OWNER_TOKEN fallback emits non-secret stderr notice while keeping stdout empty
        owner_tok = "owner_" + "Z" * 34
        api_tok = "agent_" + "A" * 34
        stderr_buf = io.StringIO()
        stdout_buf = io.StringIO()
        with (
            mock.patch.dict("os.environ", {"DOKITOOL_OWNER_TOKEN": owner_tok}, clear=True),
            contextlib.redirect_stderr(stderr_buf),
            contextlib.redirect_stdout(stdout_buf),
        ):
            c_owner = api_client.DokiToolClient("https://snap.dokitool.com")
            c_owner.close()
        self.assertEqual(stdout_buf.getvalue(), "")
        self.assertIn("DOKITOOL_OWNER_TOKEN", stderr_buf.getvalue())
        self.assertNotIn(owner_tok, stderr_buf.getvalue())

        stderr_buf2 = io.StringIO()
        with (
            mock.patch.dict("os.environ", {"DOKITOOL_API_TOKEN": api_tok, "DOKITOOL_OWNER_TOKEN": owner_tok}, clear=True),
            contextlib.redirect_stderr(stderr_buf2),
        ):
            c_api = api_client.DokiToolClient("https://snap.dokitool.com")
            c_api.close()
        self.assertEqual(stderr_buf2.getvalue(), "")

    def test_bilibili_referer_matcher_hardening_and_hls_session_key_and_fetch_bytes_truncation(self) -> None:
        # 1) Bilibili Referer matcher aligns hygiene with TikTok matcher while keeping real CDNs
        for good in (
            "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/v.m4s",
            "http://cn-sh-cm-01.bilivideo.cn:80/v.m4s",
            "https://i0.hdslb.com:443/bfs/archive/cover.jpg",
            "https://upos-hz-mirrorakam.akamaized.net/v.m4s",
            "https://bili-overseas.akamaized.net/v.m4s",
            "https://edge-node.akamaized.net/upgcxcode/99/88/a.m4s",
        ):
            self.assertTrue(security.is_bilibili_media_host(good), msg=good)
        for bad in (
            "ftp://upos-sz-mirrorcos.bilivideo.com/v.m4s",
            "https://user:pass@upos-sz-mirrorcos.bilivideo.com/v.m4s",
            "https://upos-sz-mirrorcos.bilivideo.com:8443/v.m4s",
            "http://upos-sz-mirrorcos.bilivideo.com:443/v.m4s",
            "https://1.2.3.4/upgcxcode/a.m4s",
            "https://upos-sz-mirrorcos.bilivideo.com/v.m4s#frag",
            "https://upos-sz-mirrorcos.bilivideo.com/v\\m4s",
            "https://bad_label.bilivideo.com/v.m4s",
            "https://akamaized.net/upgcxcode/a.m4s",
        ):
            self.assertFalse(security.is_bilibili_media_host(bad), msg=bad)

        # 2) HLS #EXT-X-SESSION-KEY rejected fail-closed in master and media playlists
        enc_master = (
            "#EXTM3U\n"
            '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="https://cdn.example.com/key"\n'
            "#EXT-X-STREAM-INF:BANDWIDTH=1000000\n"
            "media.m3u8\n"
        )
        with self.assertRaises(hls_downloader.HLSDownloadError):
            hls_downloader.parse_master_playlist_best_uri(enc_master, "https://cdn.example.com/master.m3u8")

        none_master = (
            "#EXTM3U\n"
            "#EXT-X-SESSION-KEY:METHOD=NONE\n"
            "#EXT-X-STREAM-INF:BANDWIDTH=1000000\n"
            "media.m3u8\n"
        )
        self.assertEqual(
            hls_downloader.parse_master_playlist_best_uri(none_master, "https://cdn.example.com/master.m3u8"),
            "https://cdn.example.com/media.m3u8",
        )

        enc_media = (
            "#EXTM3U\n"
            '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="https://cdn.example.com/key"\n'
            "#EXTINF:4.0,\n"
            "seg0.ts\n"
            "#EXT-X-ENDLIST\n"
        )
        with self.assertRaises(hls_downloader.HLSDownloadError):
            hls_downloader.parse_vod_media_playlist(enc_media, "https://cdn.example.com/media.m3u8")

        # 3) fetch_bytes detects truncated Content-Length response (check_complete=True)
        class TruncatedHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                self.send_response(200)
                self.send_header("Content-Type", "text/vtt")
                self.send_header("Content-Length", "100")
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(b"WEBVTT\n\n")
                self.wfile.flush()

            def log_message(self, format: str, *args: object) -> None:
                return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TruncatedHandler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        th.start()
        fetcher = security.SafeHTTPFetcher(timeout=5.0, no_proxy=True)
        try:
            with self.assertRaises(IOError) as io_ctx:
                fetcher.fetch_bytes(
                    f"http://127.0.0.1:{port}/sub.vtt",
                    max_bytes=1024,
                    allow_loopback=True,
                    media_mode=False,
                )
            self.assertIn("Truncated download", str(io_ctx.exception))
        finally:
            fetcher.close()
            srv.shutdown()
            srv.server_close()


def http_transport_ssl_default():
    import ssl
    return ssl.create_default_context


if __name__ == "__main__":
    unittest.main()
