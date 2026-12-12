"""Offline tests for Ghost-inspired concurrent chunked downloader, .record.json resume,
HLS VOD downloader (builtin + local-only ffmpeg remux), and zero-plaintext verify-auth CLI.
"""
from __future__ import annotations

import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import cli  # noqa: E402
from api_client import DokiToolClient  # noqa: E402
import chunked_downloader  # noqa: E402
from chunked_downloader import (  # noqa: E402
    build_resume_paths,
    download_url_chunked_or_stream,
    parse_content_range,
)
from downloader import DownloadError, download_media  # noqa: E402
import hls_downloader  # noqa: E402
from hls_downloader import (  # noqa: E402
    HLSDownloadError,
    VALID_HLS_ENGINES,
    _detect_assembled_hls_ext,
    download_hls_to_staged_part,
    parse_master_playlist_best_uri,
    parse_vod_media_playlist,
    sanitized_subprocess_env,
)
from http_transport import SafeHTTPFetcher  # noqa: E402
from mcp_server import DokiToolMCPServer  # noqa: E402
from security import SecurityError, SizeLimitExceededError  # noqa: E402


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _make_loopback_fetcher(port: int) -> SafeHTTPFetcher:
    """Create a SafeHTTPFetcher permitting only the test's own 127.0.0.1:port origin."""
    return SafeHTTPFetcher(
        timeout=10.0,
        no_proxy=True,
        allowed_media_ports=None,
        allowed_loopback_origin=("http", "127.0.0.1", port),
    )


class ChunkedAndHLSDownloaderTests(unittest.TestCase):
    def test_concurrent_pwrite_chunked_download_and_dynamic_work_stealing(self) -> None:
        # 512 KiB synthetic MP4 payload (valid ftyp header + deterministic body)
        body = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + bytes((i * 31) % 256 for i in range(512 * 1024 - 24))
        expected_sha = hashlib.sha256(body).hexdigest()
        etag = '"v1-chunked-512k"'
        range_requests: list[str] = []
        req_lock = threading.Lock()

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                rng = self.headers.get("Range")
                if rng and rng.startswith("bytes="):
                    with req_lock:
                        range_requests.append(rng)
                    spec = rng.split("=", 1)[1]
                    start_s, end_s = spec.split("-", 1)
                    start = int(start_s)
                    end = int(end_s) if end_s else len(body) - 1
                    end = min(end, len(body) - 1)
                    slice_bytes = body[start : end + 1]
                    self.send_response(206)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("ETag", etag)
                    self.send_header("Content-Range", f"bytes {start}-{end}/{len(body)}")
                    self.send_header("Content-Length", str(len(slice_bytes)))
                    self.end_headers()
                    self.wfile.write(slice_bytes)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp)
                part = out_dir / ".vid.part"
                fetcher = _make_loopback_fetcher(port)
                written, hdrs, _final, stats = download_url_chunked_or_stream(
                    fetcher,
                    f"http://127.0.0.1:{port}/video.mp4",
                    part,
                    out_dir,
                    connections=4,
                    min_chunked_bytes=64 * 1024,
                    min_split_bytes=64 * 1024,
                )
                self.assertEqual(written, len(body))
                self.assertEqual(stats["mode"], "chunked")
                self.assertGreaterEqual(len(range_requests), 4)
                self.assertEqual(hashlib.sha256(part.read_bytes()).hexdigest(), expected_sha)
                self.assertEqual(hdrs.get("etag"), etag)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_200_fallback_consumes_open_stream_without_second_request(self) -> None:
        body = b"\x00\x00\x00\x18ftypmp42" + b"X" * (128 * 1024)
        get_count = 0

        class NoRangeHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                nonlocal get_count
                get_count += 1
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), NoRangeHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp)
                part = out_dir / ".single.part"
                fetcher = _make_loopback_fetcher(port)
                written, _hdrs, _final, stats = download_url_chunked_or_stream(
                    fetcher,
                    f"http://127.0.0.1:{port}/norange.mp4",
                    part,
                    out_dir,
                    connections=4,
                    min_chunked_bytes=32 * 1024,
                )
                self.assertEqual(written, len(body))
                self.assertEqual(stats["mode"], "stream")
                self.assertEqual(get_count, 1)
                self.assertEqual(part.read_bytes(), body)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_resume_record_json_recovers_after_403_refresh_and_cleans_up(self) -> None:
        body = b"\x00\x00\x00\x18ftypmp42" + bytes((i * 17) % 256 for i in range(256 * 1024 - 12))
        expected_sha = hashlib.sha256(body).hexdigest()
        etag = '"resume-etag-1"'
        state = {"etag": etag, "ranges_seen": []}

        class ResumeHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path.startswith("/api/parse"):
                    token_param = "fresh" if state.get("refreshed") else "expired"
                    state["refreshed"] = True
                    payload = {
                        "schema_version": "1.0",
                        "code": "OK",
                        "data": {
                            "platform": "douyin",
                            "content_id": "resume123",
                            "source_url": "https://www.douyin.com/video/123",
                            "items": [
                                {
                                    "id": "item1",
                                    "type": "video",
                                    "state": "ready",
                                    "variants": [
                                        {
                                            "id": "v1",
                                            "delivery": {
                                                "kind": "file",
                                                "sources": [
                                                    {
                                                        "id": "s1",
                                                        "url": f"http://127.0.0.1:{port}/media/{token_param}?sig=secret_sig",
                                                        "access": "direct",
                                                    }
                                                ],
                                            },
                                            "metadata": {"extension": "mp4"},
                                        }
                                    ],
                                }
                            ],
                        },
                    }
                    raw = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                if self.path.startswith("/media/expired"):
                    rng = self.headers.get("Range", "")
                    if rng == "bytes=0-0":
                        self.send_response(206)
                        self.send_header("ETag", state["etag"])
                        self.send_header("Content-Range", f"bytes 0-0/{len(body)}")
                        self.send_header("Content-Length", "1")
                        self.end_headers()
                        self.wfile.write(body[:1])
                        return
                    # Expire halfway through
                    self.send_response(403)
                    self.end_headers()
                    return

                if self.path.startswith("/media/fresh"):
                    rng = self.headers.get("Range", "")
                    state["ranges_seen"].append(rng)
                    spec = rng.split("=", 1)[1]
                    start_s, end_s = spec.split("-", 1)
                    start = int(start_s)
                    end = min(int(end_s), len(body) - 1)
                    chunk = body[start : end + 1]
                    self.send_response(206)
                    self.send_header("ETag", state["etag"])
                    self.send_header("Content-Range", f"bytes {start}-{end}/{len(body)}")
                    self.send_header("Content-Length", str(len(chunk)))
                    self.end_headers()
                    self.wfile.write(chunk)

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), ResumeHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp)
                # Pre-seed half-completed .part + .record.json matching resume key
                stem = "douyin_resume123_item1"
                resume_key = "douyin|resume123|item1|v1|:file"
                part_path, rec_path = build_resume_paths(out_dir, stem, resume_key)
                buf = bytearray(len(body))
                half = len(body) // 2
                buf[:half] = body[:half]
                part_path.write_bytes(bytes(buf))
                rec_path.write_text(
                    json.dumps(
                        {
                            "version": 1,
                            "total_size": len(body),
                            "etag": etag,
                            "last_modified": "",
                            "completed_ranges": [[0, half - 1]],
                            "ranges_sha256": hashlib.sha256(body[:half]).hexdigest(),
                        }
                    ),
                    encoding="utf-8",
                )
                # Ensure record file never contains URLs or tokens
                self.assertNotIn("secret_sig", rec_path.read_text(encoding="utf-8"))

                fetcher = _make_loopback_fetcher(port)
                client = DokiToolClient(api_base=f"http://127.0.0.1:{port}", fetcher=fetcher)
                res = download_media(
                    client,
                    "https://www.douyin.com/video/123",
                    out_dir,
                    allow_write=True,
                    connections=2,
                    resume=True,
                    min_chunked_bytes=32 * 1024,
                    min_split_bytes=32 * 1024,
                )
                saved = out_dir / res["files"][0]["file"]
                self.assertEqual(hashlib.sha256(saved.read_bytes()).hexdigest(), expected_sha)
                self.assertEqual(res["files"][0]["transfer"]["resumed_bytes"], half)
                # Sidecar .record.json must be cleaned up after atomic commit
                self.assertFalse(rec_path.exists())
                # Verify fresh URL only fetched the upper half (>= half), not byte 1..half-1!
                non_probe_starts = [
                    int(r.split("=", 1)[1].split("-", 1)[0])
                    for r in state["ranges_seen"]
                    if r != "bytes=0-0"
                ]
                self.assertTrue(non_probe_starts and all(s >= half for s in non_probe_starts))
        finally:
            srv.shutdown()
            srv.server_close()

    def test_hls_vod_fmp4_ts_honesty_and_fail_closed_security(self) -> None:
        # 1. Fail-closed unit checks on playlist parser
        with self.assertRaises(HLSDownloadError):
            parse_vod_media_playlist("#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n", "https://cdn.example.com/live.m3u8")
        with self.assertRaises(HLSDownloadError):
            parse_vod_media_playlist(
                '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n',
                "https://cdn.example.com/enc.m3u8",
            )

        # 2. Live loopback VOD HLS server: fMP4 audio (#EXT-X-MAP + #EXT-X-BYTERANGE) & MPEG-TS
        # Exercise real top-level box lengths in this range fixture. The
        # decoder-backed test in test_hls_completeness covers actual samples.
        def box(kind, payload):
            return (8 + len(payload)).to_bytes(4, "big") + kind + payload

        fmp4_init = box(b"ftyp", b"M4A \x00\x00\x00\x00M4A isom") + box(b"moov", b"movie")
        fmp4_seg1 = box(b"moof", b"1") + box(b"mdat", b"SEG1_AUDIO_DATA_" * 32)
        fmp4_seg2 = box(b"moof", b"2") + box(b"mdat", b"SEG2_AUDIO_DATA_" * 32)
        fmp4_bundle = fmp4_init + fmp4_seg1 + fmp4_seg2

        ts_pkt1 = b"\x47" + b"\x11" * 187
        ts_pkt2 = b"\x47" + b"\x22" * 187

        class HLSHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path == "/master.m3u8":
                    pl = (
                        "#EXTM3U\n"
                        "#EXT-X-STREAM-INF:BANDWIDTH=64000\nlow.m3u8\n"
                        "#EXT-X-STREAM-INF:BANDWIDTH=128000\naudio/high.m3u8\n"
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(pl)))
                    self.end_headers()
                    self.wfile.write(pl)
                    return
                if self.path == "/audio/high.m3u8":
                    pl = (
                        "#EXTM3U\n"
                        f'#EXT-X-MAP:URI="track.m4s",BYTERANGE="{len(fmp4_init)}@0"\n'
                        f"#EXTINF:4.0,\n#EXT-X-BYTERANGE:{len(fmp4_seg1)}@{len(fmp4_init)}\ntrack.m4s\n"
                        f"#EXTINF:4.0,\n#EXT-X-BYTERANGE:{len(fmp4_seg2)}\ntrack.m4s\n"
                        "#EXT-X-ENDLIST\n"
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(pl)))
                    self.end_headers()
                    self.wfile.write(pl)
                    return
                if self.path == "/audio/track.m4s":
                    rng = self.headers.get("Range", "")
                    if rng.startswith("bytes="):
                        s, e = [int(x) for x in rng.split("=", 1)[1].split("-", 1)]
                        chunk = fmp4_bundle[s : e + 1]
                        self.send_response(206)
                        self.send_header("Content-Range", f"bytes {s}-{e}/{len(fmp4_bundle)}")
                        self.send_header("Content-Length", str(len(chunk)))
                        self.end_headers()
                        self.wfile.write(chunk)
                        return
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(fmp4_bundle)))
                    self.end_headers()
                    self.wfile.write(fmp4_bundle)
                    return
                if self.path == "/ts.m3u8":
                    pl = "#EXTM3U\n#EXTINF:2.0,\nseg0.ts\n#EXTINF:2.0,\nseg1.ts\n#EXT-X-ENDLIST\n".encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(pl)))
                    self.end_headers()
                    self.wfile.write(pl)
                    return
                if self.path == "/seg0.ts":
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(ts_pkt1)))
                    self.end_headers()
                    self.wfile.write(ts_pkt1)
                    return
                if self.path == "/seg1.ts":
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(ts_pkt2)))
                    self.end_headers()
                    self.wfile.write(ts_pkt2)
                    return
                if self.path == "/ssrf.m3u8":
                    pl = "#EXTM3U\n#EXTINF:2.0,\nhttp://169.254.169.254/latest/meta-data/\n#EXT-X-ENDLIST\n".encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(pl)))
                    self.end_headers()
                    self.wfile.write(pl)
                    return
                self.send_response(404)
                self.end_headers()

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), HLSHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp)
                fetcher = _make_loopback_fetcher(port)

                # fMP4 master -> audio/high.m3u8 -> exact assembled bytes + .m4a ext
                part, nbytes, ext, expired = download_hls_to_staged_part(
                    fetcher,
                    [f"http://127.0.0.1:{port}/master.m3u8"],
                    out_dir,
                    "sc_track",
                    {"mime_type": "audio/mp4"},
                    hls_engine="builtin",
                    connections=2,
                )
                self.assertFalse(expired)
                self.assertEqual(ext, "m4a")
                self.assertEqual(nbytes, len(fmp4_bundle))
                self.assertEqual(part.read_bytes(), fmp4_bundle)
                part.unlink()

                # MPEG-TS saved honestly as .ts; refusing .mp4 explicit filename without ffmpeg
                client = DokiToolClient(api_base=f"http://127.0.0.1:{port}", fetcher=fetcher)
                fake_parse = {
                    "schema_version": "1.0",
                    "code": "OK",
                    "data": {
                        "platform": "soundcloud",
                        "content_id": "ts1",
                        "items": [
                            {
                                "id": "i1",
                                "type": "video",
                                "state": "ready",
                                "variants": [
                                    {
                                        "id": "v1",
                                        "delivery": {
                                            "kind": "hls",
                                            "sources": [{"id": "s1", "url": f"http://127.0.0.1:{port}/ts.m3u8", "access": "direct"}],
                                        },
                                    }
                                ],
                            }
                        ],
                    },
                }
                with mock.patch.object(client, "parse", return_value=fake_parse):
                    with self.assertRaises(DownloadError):
                        download_media(
                            client,
                            "https://soundcloud.com/a/b",
                            out_dir,
                            allow_write=True,
                            filename="mislabeled.mp4",
                        )
                    res_ts = download_media(
                        client,
                        "https://soundcloud.com/a/b",
                        out_dir,
                        allow_write=True,
                    )
                    self.assertTrue(res_ts["files"][0]["file"].endswith(".ts"))
                    self.assertEqual((out_dir / res_ts["files"][0]["file"]).read_bytes(), ts_pkt1 + ts_pkt2)

                    # ffmpeg engine requires --allow-ffmpeg, and when allowed invokes ONLY local -protocol_whitelist file
                    with self.assertRaises(DownloadError):
                        download_media(
                            client, "https://soundcloud.com/a/b", out_dir,
                            allow_write=True, hls_engine="ffmpeg", allow_ffmpeg=False,
                        )

                    seen_cmds: list[list[str]] = []

                    def fake_ffmpeg(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[bytes]:
                        seen_cmds.append(cmd)
                        Path(cmd[-1]).write_bytes(b"\x00\x00\x00\x18ftypmp42remuxed")
                        return subprocess.CompletedProcess(cmd, 0, b"", b"")

                    with mock.patch("hls_downloader.shutil.which", return_value="/usr/bin/ffmpeg"):
                        res_ff = download_media(
                            client, "https://soundcloud.com/a/b", out_dir,
                            allow_write=True, hls_engine="ffmpeg", allow_ffmpeg=True,
                            filename="remuxed.mp4", subprocess_runner=fake_ffmpeg,
                        )
                    self.assertEqual(res_ff["files"][0]["file"], "remuxed.mp4")
                    self.assertEqual(len(seen_cmds), 1)
                    self.assertIn("-protocol_whitelist", seen_cmds[0])
                    self.assertIn("file", seen_cmds[0])
                    # Verify zero remote http:// URLs ever passed to ffmpeg!
                    self.assertFalse(any("http://" in arg or "https://" in arg for arg in seen_cmds[0]))

                    # External remote HLS downloaders (e.g. n_m3u8dl_re) are strictly unsupported
                    # so EVERY manifest/segment fetch stays inside SafeHTTPFetcher guardrails.
                    with self.assertRaises(DownloadError):
                        download_media(
                            client, "https://soundcloud.com/a/b", out_dir,
                            allow_write=True, hls_engine="n_m3u8dl_re",
                        )
                    self.assertEqual(VALID_HLS_ENGINES, ("builtin", "ffmpeg"))
                    # CLI parser must reject removed --allow-external-hls and --hls-engine n_m3u8dl_re
                    with self.assertRaises(SystemExit), mock.patch("sys.stderr", io.StringIO()):
                        cli.build_parser().parse_args(["download", "https://example.com/v", "--allow-external-hls"])
                    with self.assertRaises(SystemExit), mock.patch("sys.stderr", io.StringIO()):
                        cli.build_parser().parse_args(["download", "https://example.com/v", "--hls-engine", "n_m3u8dl_re"])

                    # _SharedByteBudget must deterministically raise SizeLimitExceededError once tripped
                    budget = hls_downloader._SharedByteBudget(100)
                    budget.reserve(60)
                    with self.assertRaises(SizeLimitExceededError):
                        budget.reserve(50)
                    with self.assertRaises(SizeLimitExceededError):
                        budget.check_canceled()
                    with self.assertRaises(SizeLimitExceededError):
                        budget.reserve(1)

                # SSRF segment URL inside playlist must raise SecurityError fail-closed
                with self.assertRaises(SecurityError):
                    download_hls_to_staged_part(
                        fetcher,
                        [f"http://127.0.0.1:{port}/ssrf.m3u8"],
                        out_dir,
                        "ssrf",
                        None,
                    )
        finally:
            srv.shutdown()
            srv.server_close()

    def test_verify_auth_least_privilege_matrix_and_zero_plaintext_token(self) -> None:
        agent_tok = "agent_secret_token_" + ("x" * 32)
        owner_tok = "owner_secret_token_" + ("y" * 32)

        class AuthHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def _json(self, status: int, obj: dict[str, object]) -> None:
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                auth = self.headers.get("Authorization", "")
                is_owner = auth == f"Bearer {owner_tok}"
                is_agent = auth == f"Bearer {agent_tok}"
                if not (is_owner or is_agent):
                    self._json(401, {"schema_version": "1.0", "code": "UNAUTHORIZED", "error": {"code": "UNAUTHORIZED", "message": "bad token", "retryable": False}})
                    return
                if self.path.startswith("/api/platforms"):
                    self._json(200, {"schema_version": "1.0", "code": "OK", "data": {"platforms": []}})
                    return
                if self.path.startswith("/api/stats") or self.path.startswith("/api/monitor/patrol"):
                    if is_owner:
                        self._json(200, {"schema_version": "1.0", "code": "OK", "data": {}})
                    else:
                        self._json(403, {"schema_version": "1.0", "code": "FORBIDDEN", "error": {"code": "FORBIDDEN", "message": "owner only", "retryable": False}})
                    return
                if self.path.startswith("/api/parse"):
                    if "bilibili.com" in self.path and is_agent:
                        self._json(403, {"schema_version": "1.0", "code": "FORBIDDEN", "error": {"code": "FORBIDDEN", "message": "platform denied", "retryable": False}})
                    else:
                        self._json(200, {"schema_version": "1.0", "code": "OK", "data": {"platform": "douyin"}})
                    return
                self._json(404, {"schema_version": "1.0", "code": "NOT_FOUND"})

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), AuthHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            # 1. Valid least-privilege agent key passes all 5 checks with zero token leakage
            out_buf = io.StringIO()
            err_buf = io.StringIO()
            with mock.patch.dict(os.environ, {"DOKITOOL_API_TOKEN": agent_tok}, clear=False):
                with mock.patch.object(sys, "stdout", out_buf), mock.patch.object(sys, "stderr", err_buf):
                    rc = cli.main([
                        "verify-auth",
                        "--api-base", f"http://127.0.0.1:{port}",
                        "--expect-role", "agent",
                        "--authorized-url", "https://www.douyin.com/video/123?sig=secret_query",
                        "--forbidden-url", "https://www.bilibili.com/video/BV1xx411c7mD",
                    ])
            self.assertEqual(rc, 0, err_buf.getvalue())
            stdout_text = out_buf.getvalue()
            self.assertNotIn(agent_tok, stdout_text)
            self.assertNotIn("secret_query", stdout_text)
            report = json.loads(stdout_text)
            self.assertTrue(report["passed"])
            self.assertEqual(len(report["checks"]), 5)

            # 2. Owner key tested with --expect-role agent MUST FAIL (detects over-privileged key!)
            out_buf2 = io.StringIO()
            with mock.patch.dict(os.environ, {"DOKITOOL_API_TOKEN": owner_tok}, clear=False):
                with mock.patch.object(sys, "stdout", out_buf2):
                    rc2 = cli.main([
                        "verify-auth",
                        "--api-base", f"http://127.0.0.1:{port}",
                        "--expect-role", "agent",
                    ])
            self.assertEqual(rc2, 1)
            report2 = json.loads(out_buf2.getvalue())
            self.assertFalse(report2["passed"])
            self.assertNotIn(owner_tok, out_buf2.getvalue())

            # 3. Missing token env fails with exit code 2 (SecurityError)
            env_without = {k: v for k, v in os.environ.items() if k not in ("DOKITOOL_API_TOKEN", "DOKITOOL_OWNER_TOKEN")}
            err_buf3 = io.StringIO()
            with mock.patch.dict(os.environ, env_without, clear=True):
                with mock.patch.object(sys, "stderr", err_buf3):
                    rc3 = cli.main(["verify-auth", "--api-base", f"http://127.0.0.1:{port}"])
            self.assertEqual(rc3, 2)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_resume_etag_mismatch_invalidates_stale_record_and_redownloads(self) -> None:
        fresh_body = b"\x00\x00\x00\x18ftypmp42" + b"N" * (128 * 1024 - 12)
        expected_sha = hashlib.sha256(fresh_body).hexdigest()

        class EtagHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                rng = self.headers.get("Range", "bytes=0-0")
                s, e = [int(x) for x in rng.split("=", 1)[1].split("-", 1)]
                e = min(e, len(fresh_body) - 1)
                chunk = fresh_body[s : e + 1]
                self.send_response(206)
                self.send_header("ETag", '"etag-v2-new"')
                self.send_header("Content-Range", f"bytes {s}-{e}/{len(fresh_body)}")
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), EtagHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp)
                part_path, rec_path = build_resume_paths(out_dir, "vid", "etag-key")
                # Stale corrupted .part from old ETag
                part_path.write_bytes(b"Z" * len(fresh_body))
                rec_path.write_text(
                    json.dumps({
                        "version": 1,
                        "total_size": len(fresh_body),
                        "etag": '"etag-v1-old"',
                        "last_modified": "",
                        "completed_ranges": [[0, len(fresh_body) // 2]],
                    }),
                    encoding="utf-8",
                )
                fetcher = _make_loopback_fetcher(port)
                written, _hdrs, _final, stats = download_url_chunked_or_stream(
                    fetcher,
                    f"http://127.0.0.1:{port}/video.mp4",
                    part_path,
                    out_dir,
                    connections=2,
                    resume=True,
                    record_path=rec_path,
                    min_chunked_bytes=32 * 1024,
                    min_split_bytes=32 * 1024,
                )
                self.assertEqual(written, len(fresh_body))
                self.assertEqual(stats["resumed_bytes"], 0)
                self.assertEqual(hashlib.sha256(part_path.read_bytes()).hexdigest(), expected_sha)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_parse_content_range_helper(self) -> None:
        self.assertEqual(parse_content_range("bytes 0-0/1024"), (0, 0, 1024))
        self.assertEqual(parse_content_range("bytes 10-20/*"), (10, 20, None))
        self.assertIsNone(parse_content_range("bytes 20-10/1024"))
        self.assertIsNone(parse_content_range("bytes 0-1024/1024"))
        self.assertIsNone(parse_content_range("items 0-5/10"))

    def test_round2_p0_p1_p2_regressions(self) -> None:
        # P0-1: _pwrite_all failure must NOT record unwritten bytes in .record.json
        body = b"\x00\x00\x00\x18ftypmp42" + b"A" * (128 * 1024 - 12)

        class RangeOnlyHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path == "/big.m3u8":
                    pl = "#EXTM3U\n#EXTINF:2.0,\nbigseg1.ts\n#EXTINF:2.0,\nbigseg2.ts\n#EXT-X-ENDLIST\n".encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(pl)))
                    self.end_headers()
                    self.wfile.write(pl)
                    return
                if self.path in ("/bigseg1.ts", "/bigseg2.ts"):
                    seg = b"\x47" + b"\x33" * (64 * 1024 - 1)
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(seg)))
                    self.end_headers()
                    self.wfile.write(seg)
                    return
                if self.path == "/shortbr.m3u8":
                    pl = "#EXTM3U\n#EXTINF:2.0,\n#EXT-X-BYTERANGE:100@50\nshort.bin\n#EXT-X-ENDLIST\n".encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(pl)))
                    self.end_headers()
                    self.wfile.write(pl)
                    return
                if self.path == "/short.bin":
                    # Ignores Range and returns only 20 bytes (< end 149)
                    self.send_response(200)
                    self.send_header("Content-Length", "20")
                    self.end_headers()
                    self.wfile.write(b"0" * 20)
                    return
                rng = self.headers.get("Range", "bytes=0-0")
                s, e = [int(x) for x in rng.split("=", 1)[1].split("-", 1)]
                e = min(e, len(body) - 1)
                chunk = body[s : e + 1]
                self.send_response(206)
                self.send_header("ETag", '"strong-p0-etag"')
                self.send_header("Content-Range", f"bytes {s}-{e}/{len(body)}")
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), RangeOnlyHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp)
                fetcher = _make_loopback_fetcher(port)

                # P0-1: Fail every pwrite after byte 0 (probe) -> committed_ranges must stay [[0, 0]] only!
                part_path, rec_path = build_resume_paths(out_dir, "p0test", "p0-key")
                real_pwrite = chunked_downloader._pwrite_all

                def failing_pwrite(fd: int, data: bytes, offset: int, seek_lock: object = None) -> None:
                    if offset > 0:
                        raise OSError("simulated ENOSPC")
                    real_pwrite(fd, data, offset, seek_lock)

                with mock.patch.object(chunked_downloader, "_pwrite_all", side_effect=failing_pwrite):
                    with self.assertRaises(OSError):
                        download_url_chunked_or_stream(
                            fetcher, f"http://127.0.0.1:{port}/file.mp4", part_path, out_dir,
                            connections=2, resume=True, record_path=rec_path,
                            min_chunked_bytes=32 * 1024, min_split_bytes=32 * 1024,
                        )
                rec_doc = json.loads(rec_path.read_text(encoding="utf-8"))
                self.assertEqual(rec_doc["completed_ranges"], [[0, 0]])

                # P0-2: Shared HLS byte budget enforces max_bytes across concurrent segments
                with self.assertRaises(SizeLimitExceededError):
                    download_hls_to_staged_part(
                        fetcher, [f"http://127.0.0.1:{port}/big.m3u8"], out_dir, "big", None,
                        connections=2, max_bytes=80 * 1024,
                    )

                # P1-3: Weak ETag must NOT be accepted for resume
                self.assertFalse(chunked_downloader._validators_compatible('W/"abc"', "", 'W/"abc"', ""))
                self.assertTrue(chunked_downloader._validators_compatible('"abc"', "", '"abc"', ""))

                # P1-5: Post-ordered #EXT-X-MEDIA external AUDIO and empty #EXT-X-KEY METHOD fail closed
                post_order_master = (
                    "#EXTM3U\n"
                    '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="aud"\nvideo.m3u8\n'
                    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",URI="audio.m3u8"\n'
                )
                with self.assertRaises(HLSDownloadError):
                    parse_master_playlist_best_uri(post_order_master, "https://cdn.example.com/m.m3u8")
                with self.assertRaises(HLSDownloadError):
                    parse_vod_media_playlist(
                        "#EXTM3U\n#EXT-X-KEY:URI=\"k.key\"\n#EXTINF:2.0,\ns.ts\n#EXT-X-ENDLIST\n",
                        "https://cdn.example.com/e.m3u8",
                    )

                # P1-6: Short 200 on #EXT-X-BYTERANGE must raise HLSDownloadError (never silent corruption)
                with self.assertRaises(HLSDownloadError):
                    download_hls_to_staged_part(
                        fetcher, [f"http://127.0.0.1:{port}/shortbr.m3u8"], out_dir, "shortbr", None,
                    )

                # P1-7: Subprocess env strips DOKITOOL tokens and optional proxy vars
                with mock.patch.dict(
                    os.environ,
                    {"DOKITOOL_API_TOKEN": "tok_secret_1234", "DOKITOOL_OWNER_TOKEN": "own_secret_1234", "HTTP_PROXY": "http://proxy:8080"},
                    clear=False,
                ):
                    env_clean = sanitized_subprocess_env(strip_proxy=False)
                    self.assertNotIn("DOKITOOL_API_TOKEN", env_clean)
                    self.assertNotIn("DOKITOOL_OWNER_TOKEN", env_clean)
                    self.assertIn("HTTP_PROXY", env_clean)
                    env_no_proxy = sanitized_subprocess_env(strip_proxy=True)
                    self.assertNotIn("HTTP_PROXY", env_no_proxy)

                # P2-10: ID3v2-prefixed ADTS AAC detected accurately as .aac (not .mp3)
                id3_aac = b"ID3\x04\x00\x00\x00\x00\x00\x04TEST" + b"\xff\xf1\x50\x80\x00\x1f\xfc"
                self.assertEqual(_detect_assembled_hls_ext(id3_aac, None, has_init_map=False), "aac")

                # P2-11: MCP dokitool_download_media argument validation & gating
                client = DokiToolClient(api_base=f"http://127.0.0.1:{port}", fetcher=fetcher)
                mcp = DokiToolMCPServer(client, allow_write=True, output_dir=out_dir, allow_ffmpeg=False)
                # Reject boolean as integer connections
                r_bool = mcp.handle_request({
                    "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v", "connections": True}},
                })
                self.assertTrue(r_bool["result"]["isError"])
                # Reject out-of-range connections > 16
                r_max = mcp.handle_request({
                    "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v", "connections": 32}},
                })
                self.assertTrue(r_max["result"]["isError"])
                # Reject n_m3u8dl_re in MCP enum
                r_ext = mcp.handle_request({
                    "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v", "hls_engine": "n_m3u8dl_re"}},
                })
                self.assertTrue(r_ext["result"]["isError"])
                # Reject hls_engine=ffmpeg when allow_ffmpeg=False
                r_ff = mcp.handle_request({
                    "jsonrpc": "2.0", "id": 4, "method": "tools/call",
                    "params": {"name": "dokitool_download_media", "arguments": {"url": "https://example.com/v", "hls_engine": "ffmpeg"}},
                })
                self.assertTrue(r_ff["result"]["isError"])
                self.assertEqual(r_ff["result"]["structuredContent"]["error"]["code"], "FFMPEG_DISABLED")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_hls_playlist_blocks_https_to_http_downgrade_and_bad_schemes(self) -> None:
        # Master playlist HTTPS -> HTTP downgrade must fail closed with SecurityError
        master_downgrade = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\nhttp://cdn.example.com/sub.m3u8\n"
        with self.assertRaises(SecurityError):
            parse_master_playlist_best_uri(master_downgrade, "https://cdn.example.com/master.m3u8")

        # Media playlist #EXT-X-MAP HTTPS -> HTTP downgrade must fail closed
        map_downgrade = (
            '#EXTM3U\n#EXT-X-MAP:URI="http://cdn.example.com/init.mp4"\n'
            "#EXTINF:4.0,\nhttps://cdn.example.com/seg0.m4s\n#EXT-X-ENDLIST\n"
        )
        with self.assertRaises(SecurityError):
            parse_vod_media_playlist(map_downgrade, "https://cdn.example.com/media.m3u8")

        # Media playlist segment HTTPS -> HTTP downgrade must fail closed
        seg_downgrade = "#EXTM3U\n#EXTINF:4.0,\nhttp://cdn.example.com/seg0.ts\n#EXT-X-ENDLIST\n"
        with self.assertRaises(SecurityError):
            parse_vod_media_playlist(seg_downgrade, "https://cdn.example.com/media.m3u8")

        # Non-HTTP scheme (file://) rejected fail-closed
        file_scheme = "#EXTM3U\n#EXTINF:4.0,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n"
        with self.assertRaises(SecurityError):
            parse_vod_media_playlist(file_scheme, "https://cdn.example.com/media.m3u8")

        # HTTPS -> HTTPS relative & absolute children remain allowed
        ok_media = (
            '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n'
            "#EXTINF:4.0,\nhttps://cdn2.example.com/seg0.m4s\n#EXT-X-ENDLIST\n"
        )
        parsed = parse_vod_media_playlist(ok_media, "https://cdn.example.com/dir/media.m3u8")
        self.assertEqual(parsed.init_segment.url, "https://cdn.example.com/dir/init.mp4")
        self.assertEqual(parsed.segments[0].url, "https://cdn2.example.com/seg0.m4s")

    def test_hls_byterange_200_streaming_prefix_discard_and_shared_budget_cap(self) -> None:
        # 200 KiB deterministic payload served by a Range-ignoring HTTP 200 server
        payload = bytes((i * 19 + 7) % 256 for i in range(200 * 1024))
        stats = {"wire_sent": 0}
        stats_lock = threading.Lock()

        class RangeIgnoringHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path == "/single_high_offset.m3u8":
                    pl = (
                        "#EXTM3U\n"
                        "#EXTINF:4.0,\n"
                        "#EXT-X-BYTERANGE:1024@150000\n"
                        "bundle.m4s\n"
                        "#EXT-X-ENDLIST\n"
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(pl)))
                    self.end_headers()
                    self.wfile.write(pl)
                    return
                if self.path == "/amp.m3u8":
                    # 10 x 4 KiB slices across 0..40 KiB: output is 40 KiB,
                    # but ignoring Range requires 4+8+...+40 = 220 KiB wire bytes!
                    lines = ["#EXTM3U"]
                    for idx in range(10):
                        lines.append("#EXTINF:2.0,")
                        lines.append(f"#EXT-X-BYTERANGE:4096@{idx * 4096}")
                        lines.append("bundle.m4s")
                    lines.append("#EXT-X-ENDLIST")
                    pl = ("\n".join(lines) + "\n").encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(pl)))
                    self.end_headers()
                    self.wfile.write(pl)
                    return
                if self.path == "/bundle.m4s":
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    try:
                        # Write in 4 KiB chunks so early client close stops sending
                        for off in range(0, len(payload), 4096):
                            blk = payload[off : off + 4096]
                            self.wfile.write(blk)
                            self.wfile.flush()
                            with stats_lock:
                                stats["wire_sent"] += len(blk)
                    except OSError:
                        pass
                    return
                self.send_response(404)
                self.end_headers()

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), RangeIgnoringHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp)
                fetcher = _make_loopback_fetcher(port)

                # 1. Single high-offset BYTERANGE on 200 server extracts exact slice while discarding prefix on the fly
                part, nbytes, _ext, expired = download_hls_to_staged_part(
                    fetcher,
                    [f"http://127.0.0.1:{port}/single_high_offset.m3u8"],
                    out_dir,
                    "single_br",
                    None,
                    connections=1,
                    max_bytes=200 * 1024,
                )
                self.assertFalse(expired)
                self.assertEqual(nbytes, 1024)
                self.assertEqual(part.read_bytes(), payload[150000 : 150000 + 1024])
                part.unlink()

                # 2. Multi-segment BYTERANGE amplification on 200 server MUST trip SizeLimitExceededError at max_bytes
                with self.assertRaises(SizeLimitExceededError):
                    download_hls_to_staged_part(
                        fetcher,
                        [f"http://127.0.0.1:{port}/amp.m3u8"],
                        out_dir,
                        "amp_br",
                        None,
                        connections=4,
                        max_bytes=40 * 1024,
                    )
        finally:
            srv.shutdown()
            srv.server_close()

    def test_chunked_validator_drift_and_resume_corruption_recovery(self) -> None:
        body = b"\x00\x00\x00\x18ftypmp42" + bytes((i * 29 + 3) % 256 for i in range(128 * 1024 - 12))
        expected_sha = hashlib.sha256(body).hexdigest()
        mode = {"kind": "weak_etag", "fail_after_first_chunk": False}
        mode_lock = threading.Lock()

        class ValidatorHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                rng = self.headers.get("Range", "bytes=0-0")
                s, e = [int(x) for x in rng.split("=", 1)[1].split("-", 1)]
                e = min(e, len(body) - 1)
                chunk = body[s : e + 1]
                with mode_lock:
                    cur_mode = mode["kind"]
                    should_fail = mode["fail_after_first_chunk"]
                if cur_mode == "interrupt_once" and s >= len(body) // 2 and should_fail:
                    self.send_response(503)
                    self.end_headers()
                    return
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {s}-{e}/{len(body)}")
                self.send_header("Content-Length", str(len(chunk)))
                if cur_mode == "weak_etag":
                    self.send_header("ETag", '"strong-v1"' if rng == "bytes=0-0" else 'W/"strong-v1"')
                elif cur_mode == "lm_drift_when_etag_omitted":
                    if rng == "bytes=0-0":
                        self.send_header("ETag", '"strong-v1"')
                        self.send_header("Last-Modified", "Mon, 01 Jan 2026 00:00:00 GMT")
                    else:
                        # Edge omits ETag on 206 but serves newer Last-Modified
                        self.send_header("Last-Modified", "Tue, 02 Jan 2026 00:00:00 GMT")
                elif cur_mode == "validatorless":
                    pass
                else:
                    self.send_header("ETag", '"resume-integrity-v1"')
                self.end_headers()
                self.wfile.write(chunk)

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), ValidatorHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp)
                fetcher = _make_loopback_fetcher(port)

                # 1. Strong ETag weakened mid-transfer -> rejected
                mode["kind"] = "weak_etag"
                with self.assertRaises(IOError):
                    download_url_chunked_or_stream(
                        fetcher, f"http://127.0.0.1:{port}/v.mp4", out_dir / ".weak.part", out_dir,
                        connections=2, min_chunked_bytes=32 * 1024, min_split_bytes=32 * 1024,
                    )

                # 2. Last-Modified drift when ETag omitted on 206 -> rejected even though probe had strong ETag
                mode["kind"] = "lm_drift_when_etag_omitted"
                with self.assertRaises(IOError):
                    download_url_chunked_or_stream(
                        fetcher, f"http://127.0.0.1:{port}/v.mp4", out_dir / ".lmdrift.part", out_dir,
                        connections=2, min_chunked_bytes=32 * 1024, min_split_bytes=32 * 1024,
                    )

                # 3. Validator-less CDN remains compatible with concurrent chunked download
                mode["kind"] = "validatorless"
                part_vl = out_dir / ".vl.part"
                written_vl, _h, _f, stats_vl = download_url_chunked_or_stream(
                    fetcher, f"http://127.0.0.1:{port}/v.mp4", part_vl, out_dir,
                    connections=2, min_chunked_bytes=32 * 1024, min_split_bytes=32 * 1024,
                )
                self.assertEqual(written_vl, len(body))
                self.assertEqual(stats_vl["mode"], "chunked")
                self.assertEqual(hashlib.sha256(part_vl.read_bytes()).hexdigest(), expected_sha)

                # 4. Interrupted --resume records ranges_sha256; bit-flipping .part forces clean redownload!
                mode["kind"] = "interrupt_once"
                mode["fail_after_first_chunk"] = True
                part_r, rec_r = build_resume_paths(out_dir, "corrupt", "corrupt-key")
                with self.assertRaises(Exception):
                    download_url_chunked_or_stream(
                        fetcher, f"http://127.0.0.1:{port}/v.mp4", part_r, out_dir,
                        connections=2, resume=True, record_path=rec_r,
                        min_chunked_bytes=32 * 1024, min_split_bytes=32 * 1024,
                    )
                rec_doc = json.loads(rec_r.read_text(encoding="utf-8"))
                self.assertRegex(rec_doc.get("ranges_sha256", ""), r"^[0-9a-f]{64}$")

                # Corrupt byte 0 in-place while preserving exact file size total_size
                corrupted = bytearray(part_r.read_bytes())
                corrupted[0] ^= 0xFF
                part_r.write_bytes(bytes(corrupted))

                # Resume must detect hash mismatch, discard corrupted .part, and redownload full valid file
                mode["fail_after_first_chunk"] = False
                written_ok, _h2, _f2, stats_ok = download_url_chunked_or_stream(
                    fetcher, f"http://127.0.0.1:{port}/v.mp4", part_r, out_dir,
                    connections=2, resume=True, record_path=rec_r,
                    min_chunked_bytes=32 * 1024, min_split_bytes=32 * 1024,
                )
                self.assertEqual(written_ok, len(body))
                self.assertEqual(stats_ok["resumed_bytes"], 0)
                self.assertEqual(hashlib.sha256(part_r.read_bytes()).hexdigest(), expected_sha)

                # 5. Legacy / unverified .record.json lacking ranges_sha256 MUST fail closed (never reuse unverified bytes)
                part_u, rec_u = build_resume_paths(out_dir, "unverified", "unverified-key")
                part_u.write_bytes(b"\x00" * len(body))
                rec_u.write_text(
                    json.dumps({
                        "version": 1,
                        "total_size": len(body),
                        "etag": '"resume-integrity-v1"',
                        "last_modified": "",
                        "completed_ranges": [[0, len(body) // 2 - 1]],
                    }),
                    encoding="utf-8",
                )
                written_u, _h3, _f3, stats_u = download_url_chunked_or_stream(
                    fetcher, f"http://127.0.0.1:{port}/v.mp4", part_u, out_dir,
                    connections=2, resume=True, record_path=rec_u,
                    min_chunked_bytes=32 * 1024, min_split_bytes=32 * 1024,
                )
                self.assertEqual(written_u, len(body))
                self.assertEqual(stats_u["resumed_bytes"], 0)
                self.assertEqual(hashlib.sha256(part_u.read_bytes()).hexdigest(), expected_sha)

                # 6. Platforms without os.pread (e.g. Windows) verify ranges_sha256 via lseek+lock without RuntimeError
                part_w, rec_w = build_resume_paths(out_dir, "nopread", "nopread-key")
                half = len(body) // 2
                part_w.write_bytes(body[:half] + (b"\x00" * (len(body) - half)))
                half_sha = hashlib.sha256(body[:half]).hexdigest()
                rec_w.write_text(
                    json.dumps({
                        "version": 1,
                        "total_size": len(body),
                        "etag": '"resume-integrity-v1"',
                        "last_modified": "",
                        "completed_ranges": [[0, half - 1]],
                        "ranges_sha256": half_sha,
                    }),
                    encoding="utf-8",
                )
                with mock.patch.object(os, "pread", None, create=True):
                    written_w, _hw, _fw, stats_w = download_url_chunked_or_stream(
                        fetcher, f"http://127.0.0.1:{port}/v.mp4", part_w, out_dir,
                        connections=2, resume=True, record_path=rec_w,
                        min_chunked_bytes=32 * 1024, min_split_bytes=32 * 1024,
                    )
                self.assertEqual(written_w, len(body))
                self.assertEqual(stats_w["resumed_bytes"], half)
                self.assertEqual(hashlib.sha256(part_w.read_bytes()).hexdigest(), expected_sha)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_verify_auth_patrol_404_unverified_require_patrol_and_skip_semantics(self) -> None:
        agent_tok = "agent_verify_404_token_" + ("z" * 24)

        class PrePatrolHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def _json(self, status: int, obj: dict[str, object]) -> None:
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                if self.headers.get("Authorization") != f"Bearer {agent_tok}":
                    self._json(401, {"schema_version": "1.0", "code": "UNAUTHORIZED", "error": {"code": "UNAUTHORIZED", "retryable": False}})
                    return
                if self.path.startswith("/api/platforms"):
                    self._json(200, {"schema_version": "1.0", "code": "OK", "data": {"platforms": []}})
                    return
                if self.path.startswith("/api/stats"):
                    self._json(403, {"schema_version": "1.0", "code": "FORBIDDEN", "error": {"code": "FORBIDDEN", "retryable": False}})
                    return
                if self.path.startswith("/api/monitor/patrol"):
                    self._json(404, {"schema_version": "1.0", "code": "NOT_FOUND", "error": {"code": "NOT_FOUND", "retryable": False}})
                    return
                self._json(404, {"schema_version": "1.0", "code": "NOT_FOUND"})

        srv = _ThreadingHTTPServer(("127.0.0.1", 0), PrePatrolHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            # 1. Default mode: 404 patrol is explicitly UNVERIFIED (never PASS) and omitted URL checks are SKIP
            out_json = io.StringIO()
            with mock.patch.dict(os.environ, {"DOKITOOL_API_TOKEN": agent_tok}, clear=False):
                with mock.patch.object(sys, "stdout", out_json):
                    rc = cli.main([
                        "verify-auth",
                        "--api-base", f"http://127.0.0.1:{port}",
                        "--expect-role", "agent",
                    ])
            self.assertEqual(rc, 0)
            rep = json.loads(out_json.getvalue())
            self.assertTrue(rep["passed"])
            self.assertFalse(rep["verified"])
            self.assertEqual(rep["summary"], {"pass": 2, "fail": 0, "unverified": 1, "skip": 2})
            by_name = {c["name"]: c for c in rep["checks"]}
            self.assertEqual(by_name["patrol_role_isolation"]["status"], "UNVERIFIED")
            self.assertEqual(by_name["authorized_parse"]["status"], "SKIP")
            self.assertEqual(by_name["forbidden_platform_scope"]["status"], "SKIP")

            # 2. Text mode clearly displays [UNVERIFIED] and [SKIP] (never [PASS] for 404)
            out_txt = io.StringIO()
            with mock.patch.dict(os.environ, {"DOKITOOL_API_TOKEN": agent_tok}, clear=False):
                with mock.patch.object(sys, "stdout", out_txt):
                    rc_txt = cli.main([
                        "verify-auth",
                        "--api-base", f"http://127.0.0.1:{port}",
                        "--expect-role", "agent",
                        "--format", "text",
                    ])
            self.assertEqual(rc_txt, 0)
            txt = out_txt.getvalue()
            self.assertIn("[UNVERIFIED] patrol_role_isolation", txt)
            self.assertNotIn("[PASS] patrol_role_isolation", txt)
            self.assertIn("[SKIP] authorized_parse", txt)
            self.assertIn("[SKIP] forbidden_platform_scope", txt)
            self.assertNotIn(agent_tok, txt)

            # 3. --require-patrol fails closed (exit 1, status=FAIL) when /api/monitor/patrol returns 404
            out_req = io.StringIO()
            with mock.patch.dict(os.environ, {"DOKITOOL_API_TOKEN": agent_tok}, clear=False):
                with mock.patch.object(sys, "stdout", out_req):
                    rc_req = cli.main([
                        "verify-auth",
                        "--api-base", f"http://127.0.0.1:{port}",
                        "--expect-role", "agent",
                        "--require-patrol",
                    ])
            self.assertEqual(rc_req, 1)
            rep_req = json.loads(out_req.getvalue())
            self.assertFalse(rep_req["passed"])
            self.assertFalse(rep_req["verified"])
            self.assertEqual(rep_req["summary"]["fail"], 1)
            by_name_req = {c["name"]: c for c in rep_req["checks"]}
            self.assertEqual(by_name_req["patrol_role_isolation"]["status"], "FAIL")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_googlevideo_met_readiness_wait_bounds_and_host_scope(self) -> None:
        sleeps: list[float] = []
        base_now = 1776000000.0
        # 1) Fresh googlevideo URL (met == now, comma-separated): sleeps ~4.5s
        u_fresh = f"https://rr2---sn-test.googlevideo.com/videoplayback?itag=137&met={int(base_now)},"
        slept = chunked_downloader.wait_for_googlevideo_readiness(
            u_fresh, now_fn=lambda: base_now + 1.0, sleep_fn=sleeps.append
        )
        self.assertAlmostEqual(slept, 3.5, places=3)
        self.assertEqual(len(sleeps), 1)

        # 2) Already propagated (met + 4.5 <= now) -> zero sleep
        sleeps.clear()
        self.assertEqual(
            chunked_downloader.wait_for_googlevideo_readiness(
                u_fresh, now_fn=lambda: base_now + 5.0, sleep_fn=sleeps.append
            ),
            0.0,
        )
        self.assertEqual(sleeps, [])

        # 3) Wild future clock skew (> 15s wait) -> ignored safely (zero sleep)
        u_skew = f"https://rr2---sn-test.googlevideo.com/videoplayback?itag=137&met={int(base_now + 120)}"
        self.assertEqual(
            chunked_downloader.wait_for_googlevideo_readiness(
                u_skew, now_fn=lambda: base_now, sleep_fn=sleeps.append
            ),
            0.0,
        )
        self.assertEqual(sleeps, [])

        # 4) Non-googlevideo host or non-/videoplayback path or plaintext http -> zero sleep
        for other in (
            f"https://cdn.example.com/videoplayback?met={int(base_now)}",
            f"https://rr2---sn-test.googlevideo.com/other?met={int(base_now)}",
            f"http://rr2---sn-test.googlevideo.com/videoplayback?met={int(base_now)}",
        ):
            self.assertEqual(
                chunked_downloader.wait_for_googlevideo_readiness(
                    other, now_fn=lambda: base_now, sleep_fn=sleeps.append
                ),
                0.0,
            )
        self.assertEqual(sleeps, [])

        # 5) Already-expired deadline raises TimeoutError instead of sleeping past budget
        import time as _time
        with self.assertRaises(TimeoutError):
            chunked_downloader.wait_for_googlevideo_readiness(
                u_fresh,
                now_fn=lambda: base_now,
                sleep_fn=sleeps.append,
                deadline=_time.monotonic() - 0.1,
            )

        # 6) P2-205-8: NaN, -inf, and negative met values return 0.0 safely
        for bad_met in ("NaN", "nan", "-inf", "inf", "-100", "0", "abc"):
            self.assertEqual(
                chunked_downloader.extract_googlevideo_met_seconds(
                    f"https://rr2---sn-test.googlevideo.com/videoplayback?itag=137&met={bad_met}"
                ),
                0.0,
                msg=bad_met,
            )

        # 7) P2-205-8: Single-stream (<4 MiB / connections=1) path also invokes wait_for_googlevideo_readiness before fetching
        body = b"0123456789abcdef" * 64
        order: list[str] = []
        class _FakeSingleFetcher:
            timeout = 5.0
            def download_to_file(
                self, u: str, dest_path: Path, output_dir: Path, **kwargs: object
            ) -> tuple[int, dict[str, str], str]:
                order.append("download")
                dest_path.write_bytes(body)
                return len(body), {"content-length": str(len(body))}, u

        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = Path(tmpdir) / "small.mp4"
            readiness_calls: list[str] = []
            def _record_ready(u: str, **kw: object) -> float:
                order.append("ready")
                readiness_calls.append(u)
                return 0.0
            with mock.patch.object(
                chunked_downloader,
                "wait_for_googlevideo_readiness",
                side_effect=_record_ready,
            ):
                nbytes, _hdrs, _final_url, stats = chunked_downloader.download_url_chunked_or_stream(
                    _FakeSingleFetcher(),  # type: ignore[arg-type]
                    u_fresh,
                    out_path,
                    Path(tmpdir),
                    connections=1,
                    min_chunked_bytes=4 * 1024 * 1024,
                )
            self.assertEqual(nbytes, len(body))
            self.assertEqual(stats["mode"], "stream")
            self.assertEqual(readiness_calls, [u_fresh])
            self.assertEqual(order, ["ready", "download"])


if __name__ == "__main__":
    unittest.main()
