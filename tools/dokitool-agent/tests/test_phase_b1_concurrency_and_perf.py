"""Phase B1 regression & verification tests for Agent CLI & MCP concurrency safety (C1/C4/C5) and B7 speedups."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import api_client  # noqa: E402
import cli  # noqa: E402
import downloader  # noqa: E402
import http_transport  # noqa: E402
import mcp_server  # noqa: E402
import media_bundle  # noqa: E402
import security  # noqa: E402
import subtitles  # noqa: E402


class _StubFetcher:
    def __init__(self, handler):
        self._handler = handler
        self.calls: list[str] = []
        self._lock = threading.Lock()

    def fetch_bytes(self, url: str, **kwargs):
        with self._lock:
            self.calls.append(url)
        return self._handler(url, kwargs)

    def close(self) -> None:
        pass


class _DummyConn:
    def __init__(self, label: str) -> None:
        self.label = label
        self.sock = object()
        self.closed = False

    def close(self) -> None:
        self.closed = True
        self.sock = None


class PhaseB1AgentConcurrencyAndPerfTests(unittest.TestCase):
    def test_c1_instance_401_circuit_breaker_scoped_exclusion_and_probe_isolation(self) -> None:
        calls = {"global_401": 0, "scoped_401": 0, "ok": 0}
        lock = threading.Lock()

        def handler(url: str, _kw: dict) -> security.FetchResponse:
            if "scoped-denied" in url:
                with lock:
                    calls["scoped_401"] += 1
                body = json.dumps({
                    "code": "INVALID_INPUT",
                    "error": {"code": "INVALID_INPUT", "message": "当前凭据无权访问该平台", "retryable": False},
                }).encode("utf-8")
                raise security.HTTPStatusError(401, url, {}, body)
            if "bad-token" in url:
                with lock:
                    calls["global_401"] += 1
                body = json.dumps({
                    "code": "UNAUTHORIZED",
                    "error": {"code": "UNAUTHORIZED", "message": "Invalid Bearer token", "retryable": False},
                }).encode("utf-8")
                raise security.HTTPStatusError(401, url, {}, body)
            if "/api/stats" in url:
                body = json.dumps({"code": "UNAUTHORIZED", "error": {"code": "UNAUTHORIZED", "message": "当前凭据无权访问统计接口"}}).encode("utf-8")
                raise security.HTTPStatusError(401, url, {}, body)
            with lock:
                calls["ok"] += 1
            return security.FetchResponse(
                status=200,
                url=url,
                headers={"content-type": "application/json"},
                body=json.dumps({"code": "OK", "data": {"platform": "x", "content_id": "ok1", "items": []}}).encode("utf-8"),
            )

        client = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com",
            token="A" * 40,
            fetcher=_StubFetcher(handler),  # type: ignore[arg-type]
        )

        # 1. Per-platform scope 401 raises DokiToolAuthError but does NOT trip global circuit
        with self.assertRaises(api_client.DokiToolAuthError):
            client.parse("https://example.com/scoped-denied")
        self.assertEqual(calls["scoped_401"], 1)
        ok_res = client.parse("https://example.com/allowed")
        self.assertEqual(ok_res["code"], "OK")
        self.assertEqual(calls["ok"], 1)

        # 2. Global invalid-token 401 trips instance circuit; subsequent concurrent calls fail fast with 0 extra HTTP hits
        with self.assertRaises(api_client.DokiToolAuthError):
            client.parse("https://example.com/bad-token")
        self.assertEqual(calls["global_401"], 1)

        def _call_after_trip(idx: int) -> str:
            try:
                client.parse(f"https://example.com/after-{idx}")
                return "unexpected_ok"
            except api_client.DokiToolAuthError as exc:
                return str(exc)

        with ThreadPoolExecutor(max_workers=4) as pool:
            msgs = list(pool.map(_call_after_trip, range(8)))
        self.assertEqual(len(msgs), 8)
        self.assertTrue(all("circuit open" in m for m in msgs))
        self.assertEqual(calls["global_401"], 1)
        self.assertEqual(calls["ok"], 1)

        # 3. probe_endpoint() bypasses circuit breaker (verify-auth contract preserved)
        probe_res = client.probe_endpoint("/api/stats")
        self.assertEqual(probe_res["http_status"], 401)

        # 4. reset_auth_circuit() restores normal operation
        client.reset_auth_circuit()
        ok_res2 = client.parse("https://example.com/allowed-again")
        self.assertEqual(ok_res2["code"], "OK")
        self.assertEqual(calls["ok"], 2)

    def test_c1_parse_singleflight_and_invalidation_generation_guard(self) -> None:
        started = threading.Event()
        release = threading.Event()
        calls = {"n": 0}
        lock = threading.Lock()

        def handler(url: str, _kw: dict) -> security.FetchResponse:
            with lock:
                calls["n"] += 1
                call_num = calls["n"]
            if call_num == 1:
                started.set()
                release.wait(timeout=3.0)
            payload = {
                "code": "OK",
                "data": {"platform": "x", "content_id": f"v{call_num}", "items": []},
            }
            return security.FetchResponse(
                status=200, url=url, headers={"content-type": "application/json"},
                body=json.dumps(payload).encode("utf-8"),
            )

        client = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com",
            token="B" * 40,
            fetcher=_StubFetcher(handler),  # type: ignore[arg-type]
            parse_cache_ttl=60.0,
        )

        # 1. 4 concurrent identical misses coalesce into 1 upstream /api/parse call
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(client.parse, "https://example.com/same") for _ in range(4)]
            self.assertTrue(started.wait(timeout=2.0))
            time.sleep(0.03)
            release.set()
            results = [f.result() for f in futs]
        self.assertEqual(calls["n"], 1)
        self.assertEqual([r["data"]["content_id"] for r in results], ["v1", "v1", "v1", "v1"])
        # Mutating caller's returned dict must not poison cached copy
        results[0]["data"]["content_id"] = "mutated"
        self.assertEqual(client.parse("https://example.com/same")["data"]["content_id"], "v1")

        # 2. Invalidation mid-flight prevents stale payload repopulation
        started.clear()
        release.clear()
        calls["n"] = 0
        client.invalidate_parse_cache()
        with ThreadPoolExecutor(max_workers=1) as pool:
            fut = pool.submit(client.parse, "https://example.com/stale-race")
            self.assertTrue(started.wait(timeout=2.0))
            client.invalidate_parse_cache("https://example.com/stale-race")
            release.set()
            r1 = fut.result()
        self.assertEqual(r1["data"]["content_id"], "v1")
        # Next call MUST miss cache and fetch v2 because v1 was invalidated mid-flight
        r2 = client.parse("https://example.com/stale-race")
        self.assertEqual(r2["data"]["content_id"], "v2")
        self.assertEqual(calls["n"], 2)

    def test_c4_connection_pool_deque_bounds_and_dns_singleflight_safety(self) -> None:
        # 1. Pool O(1) deque LIFO borrow + per-key cap + global cap FIFO eviction + close_all
        pool = http_transport._PinnedConnectionPool(max_idle_total=3, max_idle_per_key=2, idle_ttl=30.0)
        c1, c2, c3, c4 = _DummyConn("c1"), _DummyConn("c2"), _DummyConn("c3"), _DummyConn("c4")
        k1 = ("https", "a.example", 443, "93.184.216.34")
        k2 = ("https", "b.example", 443, "93.184.216.35")
        pool.release(k1, c1)  # type: ignore[arg-type]
        pool.release(k1, c2)  # type: ignore[arg-type]
        pool.release(k1, c3)  # type: ignore[arg-type]  # exceeds per-key=2 -> evicts c1
        self.assertTrue(c1.closed)
        self.assertFalse(c2.closed)
        self.assertFalse(c3.closed)
        borrowed = pool.borrow("https", "a.example", 443, ["93.184.216.34"])
        self.assertIsNotNone(borrowed)
        assert borrowed is not None
        self.assertIs(borrowed[0], c3)  # LIFO hottest socket
        pool.release(k1, c3)  # type: ignore[arg-type]
        pool.release(k2, c4)  # type: ignore[arg-type]
        c5 = _DummyConn("c5")
        pool.release(("https", "c.example", 443, "93.184.216.36"), c5)  # type: ignore[arg-type]  # exceeds total=3 -> evicts oldest (c2)
        self.assertTrue(c2.closed)
        pool.close_all()
        self.assertTrue(c3.closed and c4.closed and c5.closed)

        # 2. DNS singleflight coalesces concurrent cold lookups and respects invalidation generation + deadline
        fetcher = http_transport.SafeHTTPFetcher(timeout=5.0)
        started = threading.Event()
        release = threading.Event()
        dns_calls = {"n": 0}
        dns_lock = threading.Lock()

        def fake_getaddrinfo(host, port, *_args, **_kwargs):
            with dns_lock:
                dns_calls["n"] += 1
                num = dns_calls["n"]
            if num == 1:
                started.set()
                release.wait(timeout=3.0)
            ip = "93.184.216.34" if num == 1 else "93.184.216.35"
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))]

        with mock.patch("socket.getaddrinfo", side_effect=fake_getaddrinfo):
            with ThreadPoolExecutor(max_workers=4) as ex:
                futs = [
                    ex.submit(fetcher._validate_hop, "https://cdn.example.com/a.mp4", allow_loopback=False, media_mode=True)
                    for _ in range(4)
                ]
                self.assertTrue(started.wait(timeout=2.0))
                # Waiter with expired deadline must time out rather than block forever
                with self.assertRaises(TimeoutError):
                    fetcher._validate_hop(
                        "https://cdn.example.com/a.mp4",
                        allow_loopback=False,
                        media_mode=True,
                        deadline=time.monotonic() + 0.02,
                    )
                release.set()
                ips_list = [f.result()[1] for f in futs]
            self.assertEqual(dns_calls["n"], 1)
            self.assertEqual(ips_list, [("93.184.216.34",)] * 4)

            # Invalidation mid-flight prevents stale IP write-back
            fetcher._invalidate_dns_host("cdn.example.com")
            started.clear()
            release.clear()
            dns_calls["n"] = 0
            with ThreadPoolExecutor(max_workers=1) as ex:
                f = ex.submit(fetcher._validate_hop, "https://cdn.example.com/b.mp4", allow_loopback=False, media_mode=True)
                self.assertTrue(started.wait(timeout=2.0))
                fetcher._invalidate_dns_host("cdn.example.com")
                release.set()
                self.assertEqual(f.result()[1], ("93.184.216.34",))
            # Must re-resolve and get second IP (stale IP was not cached)
            _, ips2 = fetcher._validate_hop("https://cdn.example.com/b.mp4", allow_loopback=False, media_mode=True)
            self.assertEqual(ips2, ("93.184.216.35",))
            self.assertEqual(dns_calls["n"], 2)

    def test_c5_mcp_bounded_concurrency_stdout_framing_and_serial_rollback(self) -> None:
        in_flight = 0
        peak_in_flight = 0
        lock = threading.Lock()

        def slow_parse(url: str, *, platform: str | None = None, debug: bool = False, bypass_cache: bool = False):
            nonlocal in_flight, peak_in_flight
            del platform, debug, bypass_cache
            with lock:
                in_flight += 1
                peak_in_flight = max(peak_in_flight, in_flight)
            try:
                time.sleep(0.08)
                return {
                    "schema_version": "1.0",
                    "code": "OK",
                    "data": {"platform": "x", "content_id": url.rsplit("/", 1)[-1], "title": "T", "items": []},
                }
            finally:
                with lock:
                    in_flight -= 1

        client = api_client.DokiToolClient(api_base="http://127.0.0.1:18080", token=None)

        # 1. Concurrent mode (max_concurrency=4): 4x80ms calls finish in <220ms with valid NDJSON lines and EOF drain
        srv4 = mcp_server.DokiToolMCPServer(client, max_concurrency=4)
        reqs = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
            *[
                json.dumps({
                    "jsonrpc": "2.0", "id": 10 + i, "method": "tools/call",
                    "params": {"name": "dokitool_inspect_media", "arguments": {"url": f"https://example.com/v/{i}"}},
                })
                for i in range(4)
            ],
            json.dumps({"jsonrpc": "2.0", "id": 99, "method": "ping"}),
        ]
        out4 = io.StringIO()
        err4 = io.StringIO()
        with mock.patch.object(client, "parse", side_effect=slow_parse):
            t0 = time.monotonic()
            rc = srv4.serve_forever(stdin=io.StringIO("\n".join(reqs) + "\n"), stdout=out4, stderr=err4)
            elapsed_ms = (time.monotonic() - t0) * 1000.0
        self.assertEqual(rc, 0)
        self.assertIn("max_concurrency=4", err4.getvalue())
        lines4 = [ln for ln in out4.getvalue().splitlines() if ln.strip()]
        self.assertEqual(len(lines4), 6)
        parsed4 = [json.loads(ln) for ln in lines4]
        self.assertEqual(parsed4[0]["id"], 1, "initialize must execute synchronously first")
        self.assertEqual({r["id"] for r in parsed4}, {1, 10, 11, 12, 13, 99})
        self.assertGreaterEqual(peak_in_flight, 2, "Expected concurrent execution under max_concurrency=4")
        self.assertLess(elapsed_ms, 260.0, f"4x80ms concurrent calls took too long: {elapsed_ms:.1f}ms")

        # 2. Serial rollback mode (max_concurrency=1): strict FIFO order [1, 10, 11, 99]
        srv1 = mcp_server.DokiToolMCPServer(client, max_concurrency=1)
        out1 = io.StringIO()
        reqs_serial = [reqs[0], reqs[1], reqs[2], reqs[-1]]
        with mock.patch.object(client, "parse", side_effect=slow_parse):
            rc1 = srv1.serve_forever(stdin=io.StringIO("\n".join(reqs_serial) + "\n"), stdout=out1, stderr=io.StringIO())
        self.assertEqual(rc1, 0)
        parsed1 = [json.loads(ln) for ln in out1.getvalue().splitlines() if ln.strip()]
        self.assertEqual([r["id"] for r in parsed1], [1, 10, 11, 99])

    def test_b7_triage_bearer_tiering_anonymous_cap_vs_authenticated_8(self) -> None:
        anon_hosted = api_client.DokiToolClient(api_base="https://snap.dokitool.com", token=None)
        auth_hosted = api_client.DokiToolClient(api_base="https://snap.dokitool.com", token="T" * 40)
        self.assertEqual(api_client.max_triage_workers_for_client(anon_hosted), 3)
        self.assertEqual(api_client.max_triage_workers_for_client(auth_hosted), 8)
        with self.assertRaises(ValueError):
            api_client.triage_media_urls(anon_hosted, ["https://example.com/1"], max_workers=4)

        peak = 0
        active = 0
        lock = threading.Lock()
        barrier = threading.Barrier(6, timeout=3.0)

        def fake_parse(url: str, *, platform: str | None = None, debug: bool = False, bypass_cache: bool = False):
            nonlocal active, peak
            del platform, debug, bypass_cache
            with lock:
                active += 1
                peak = max(peak, active)
            try:
                try:
                    barrier.wait()
                except threading.BrokenBarrierError:
                    pass
                return {"code": "OK", "data": {"platform": "x", "content_id": url.rsplit("/", 1)[-1], "title": "T", "items": []}}
            finally:
                with lock:
                    active -= 1

        urls = [f"https://example.com/u{i}" for i in range(12)]
        with mock.patch.object(auth_hosted, "parse", side_effect=fake_parse):
            rep = api_client.triage_media_urls(auth_hosted, urls, max_workers=8, max_urls=20)
        self.assertEqual(rep["status"], "ok")
        self.assertEqual(rep["ok_count"], 12)
        self.assertGreaterEqual(peak, 6)

    def test_b7_subtitles_concurrent_4_workers_order_budget_and_5xx_fast_fallback(self) -> None:
        vtt_body = b"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nLine\n"
        # 1. 5xx fast fallback: primary returns 503 -> switches immediately to mirror (2 RTT instead of 3)
        hit_seq: list[str] = []

        def fallback_handler(url: str, _kw: dict) -> security.FetchResponse:
            hit_seq.append(url)
            if url.endswith("/primary.vtt"):
                raise security.HTTPStatusError(503, url, {}, b"Service Unavailable")
            return security.FetchResponse(status=200, url=url, headers={}, body=vtt_body)

        track = subtitles.SubtitleTrack(
            id="sub-fast", language="en", title="EN", track_kind="manual",
            source_format="vtt", mime_type="text/vtt",
            urls=("https://cdn.example.com/primary.vtt", "https://cdn.example.com/mirror.vtt"),
        )
        ex = subtitles.fetch_and_extract_track(track, _StubFetcher(fallback_handler))  # type: ignore[arg-type]
        self.assertEqual(hit_seq, ["https://cdn.example.com/primary.vtt", "https://cdn.example.com/mirror.vtt"])
        self.assertIn("Line", ex.content)

        # 2. 8 tracks with 35ms RTT run concurrently with max_workers=4 and preserve deterministic order
        def slow_sub_handler(url: str, _kw: dict) -> security.FetchResponse:
            time.sleep(0.035)
            lang = url.rsplit("/", 1)[-1].split(".")[0]
            body = f"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello {lang}\n".encode("utf-8")
            return security.FetchResponse(status=200, url=url, headers={}, body=body)

        data = {
            "platform": "youtube",
            "content_id": "sub8",
            "title": "Sub8",
            "attachments": [
                {
                    "id": f"s-{i}",
                    "role": "subtitle",
                    "language": f"l{i}",
                    "title": f"Lang {i}",
                    "track_kind": "manual",
                    "resource": {
                        "delivery": {"kind": "file", "sources": [{"url": f"https://cdn.example.com/l{i}.vtt", "access": "direct"}]},
                        "metadata": {"mime_type": "text/vtt", "extension": "vtt"},
                    },
                }
                for i in range(8)
            ],
        }
        t0 = time.monotonic()
        res_par = subtitles.extract_subtitles_from_data(
            data, _StubFetcher(slow_sub_handler), select_all=True, max_workers=4,  # type: ignore[arg-type]
        )
        par_ms = (time.monotonic() - t0) * 1000.0
        self.assertEqual([t["id"] for t in res_par["tracks"]], [f"s-{i}" for i in range(8)])
        self.assertLess(par_ms, 190.0, f"8x35ms with 4 workers took too long: {par_ms:.1f}ms")

        # 3. Shared total byte cap enforced cleanly across concurrent workers
        with self.assertRaises(security.SizeLimitExceededError):
            subtitles.extract_subtitles_from_data(
                data, _StubFetcher(slow_sub_handler), select_all=True, max_workers=4, max_total_bytes=120,  # type: ignore[arg-type]
            )

    def test_b7_parallel_mux_and_pair_with_resume_no_rlock_deadlock_and_bugfixes(self) -> None:
        # Local loopback server serving split video + audio + pair + standalone attachment + subtitles
        video_bytes = b"\x00\x00\x00\x18ftypmp42" + b"V" * 4096
        audio_bytes = b"\x00\x00\x00\x18ftypM4A " + b"A" * 2048
        img_bytes = b"\xff\xd8\xff\xe0" + b"I" * 1024 + b"\xff\xd9"
        vtt_bytes = b"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nSub ok\n"

        class _H(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                if self.path.startswith("/api/parse"):
                    base = f"http://127.0.0.1:{self.server.server_port}"
                    if "pair" in self.path:
                        items = [{
                            "id": "p1", "index": 1, "type": "live_photo", "state": "ready",
                            "default": {"variant_id": "lp", "source_id": "s1"},
                            "variants": [{
                                "id": "lp", "label": "Live", "state": "ready",
                                "delivery": {
                                    "kind": "pair",
                                    "resources": [
                                        {"role": "image", "delivery": {"kind": "file", "sources": [{"id": "s1", "url": f"{base}/img.jpg", "access": "direct"}]}, "metadata": {"extension": "jpg"}},
                                        {"role": "motion", "delivery": {"kind": "file", "sources": [{"id": "s2", "url": f"{base}/vid.mp4", "access": "direct"}]}, "metadata": {"extension": "mp4"}},
                                    ],
                                },
                            }],
                        }]
                        attachments = []
                    elif "att" in self.path:
                        items = []
                        attachments = [
                            {
                                "id": "bg-audio",
                                "role": "background_audio",
                                "resource": {
                                    "delivery": {"kind": "file", "sources": [{"id": "a1", "url": f"{base}/aud.m4a", "access": "direct"}]},
                                    "metadata": {"extension": "m4a"},
                                },
                            },
                            {
                                "id": "sub1",
                                "role": "subtitle",
                                "language": "en",
                                "track_kind": "manual",
                                "resource": {
                                    "delivery": {"kind": "file", "sources": [{"id": "sub1", "url": f"{base}/sub.vtt", "access": "direct"}]},
                                    "metadata": {"extension": "vtt", "mime_type": "text/vtt"},
                                },
                            },
                        ]
                    elif "album" in self.path:
                        items = [
                            {
                                "id": f"img-{i}", "index": i, "type": "image", "state": "ready",
                                "default": {"variant_id": "v1", "source_id": "s1"},
                                "variants": [{
                                    "id": "v1", "label": "Orig", "state": "ready",
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": f"{base}/slow-img-{i}.jpg", "access": "direct"}]},
                                    "metadata": {"extension": "jpg"},
                                }],
                            }
                            for i in range(1, 13)
                        ]
                        attachments = []
                    else:
                        items = [{
                            "id": "m1", "index": 1, "type": "video", "state": "ready",
                            "default": {"variant_id": "mux1", "source_id": "v1"},
                            "variants": [{
                                "id": "mux1", "label": "1080p", "state": "ready",
                                "delivery": {
                                    "kind": "mux",
                                    "output": {"container": "mp4", "extension": "mp4"},
                                    "resources": [
                                        {"role": "video", "delivery": {"kind": "file", "sources": [{"id": "v1", "url": f"{base}/vid.mp4", "access": "direct"}]}, "metadata": {"extension": "mp4"}},
                                        {"role": "audio", "delivery": {"kind": "file", "sources": [{"id": "a1", "url": f"{base}/aud.m4a", "access": "direct"}]}, "metadata": {"extension": "m4a"}},
                                    ],
                                },
                            }],
                        }]
                        attachments = []
                    body = json.dumps({"schema_version": "1.0", "code": "OK", "data": {"platform": "x", "content_id": "c1", "title": "T", "items": items, "attachments": attachments}}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.startswith("/slow-img-"):
                    time.sleep(0.035)
                    payload = img_bytes
                elif self.path == "/vid.mp4":
                    time.sleep(0.03)
                    payload = video_bytes
                elif self.path == "/aud.m4a":
                    time.sleep(0.03)
                    payload = audio_bytes
                elif self.path == "/img.jpg":
                    time.sleep(0.03)
                    payload = img_bytes
                elif self.path == "/sub.vtt":
                    payload = vtt_bytes
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _H)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{srv.server_port}"
            local_fetcher = security.SafeHTTPFetcher(
                allowed_media_ports=None,
                allowed_loopback_origin=("http", "127.0.0.1", srv.server_port),
            )
            client = api_client.DokiToolClient(api_base=base, fetcher=local_fetcher)

            def fake_mux_runner(cmd, **_kw):
                Path(cmd[-1]).write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"M" * 512)
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
                # 1. Mux with resume=True & connections=4 MUST NOT deadlock on file_lock RLock
                with mock.patch.object(downloader.shutil, "which", return_value="/usr/bin/ffmpeg"):
                    res_mux = downloader.download_media(
                        client, "https://example.com/mux", root / "mux",
                        allow_write=True, allow_ffmpeg=True, connections=4, resume=True,
                        subprocess_runner=fake_mux_runner,
                    )
                self.assertEqual(len(res_mux["files"]), 1)
                self.assertEqual(res_mux["files"][0]["role"], "muxed")

                # 2. LivePhoto pair with resume=True & connections=4 MUST NOT deadlock and keeps image before motion
                res_pair = downloader.download_media(
                    client, "https://example.com/pair", root / "pair",
                    allow_write=True, connections=4, resume=True,
                )
                self.assertEqual([f["role"] for f in res_pair["files"]], ["image", "motion"])

                # 3. Standalone attachment_id + include_subtitles=True (previously NameError)
                res_att = downloader.download_media(
                    client, "https://example.com/att", root / "att",
                    allow_write=True, attachment_id="bg-audio", include_subtitles=True,
                )
                self.assertEqual(len(res_att["files"]), 1)
                self.assertEqual(len(res_att["subtitle_files"]), 1)

                # 4. 12-item album concurrent download (6 workers) finishes much faster than 12*35ms=420ms & preserves order
                t0 = time.monotonic()
                res_album = downloader.download_media(
                    client, "https://example.com/album", root / "album",
                    allow_write=True, all_items=True, item_concurrency=6,
                )
                album_ms = (time.monotonic() - t0) * 1000.0
                self.assertEqual(res_album["status"], "ok")
                self.assertEqual(res_album["ok_count"], 12)
                self.assertEqual([r["index"] for r in res_album["item_results"]], list(range(1, 13)))
                names = [f["file"] for f in res_album["files"]]
                self.assertEqual(names, sorted(names))
                self.assertLess(album_ms, 280.0, f"12x35ms with 6 workers took too long: {album_ms:.1f}ms")
            local_fetcher.close()
        finally:
            srv.shutdown()
            srv.server_close()

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg/ffprobe required")
    def test_b7_media_bundle_ffmpeg_fusion_reduces_subprocesses_and_uses_stdlib_wave(self) -> None:
        ffmpeg = shutil.which("ffmpeg")
        ffprobe = shutil.which("ffprobe")
        assert ffmpeg and ffprobe
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            vid = root / "scene12.mp4"
            colors = ["red", "blue", "green", "yellow", "magenta", "cyan", "orange", "purple", "white", "navy", "lime", "teal"]
            inputs: list[str] = []
            filt: list[str] = []
            for i, c in enumerate(colors):
                inputs += ["-f", "lavfi", "-i", f"color=c={c}:s=640x360:d=1:r=24"]
                filt.append(f"[{i}:v]")
            inputs += ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=12"]
            subprocess.run(
                [ffmpeg, "-hide_banner", "-nostdin", "-y", *inputs, "-filter_complex", "".join(filt) + f"concat=n={len(colors)}:v=1:a=0[v]",
                 "-map", "[v]", "-map", f"{len(colors)}:a", "-c:v", "libx264", "-preset", "ultrafast",
                 "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(vid)],
                check=True, capture_output=True, timeout=30,
            )

            spawned: list[str] = []

            def counting_runner(cmd, **kw):
                spawned.append(Path(cmd[0]).name)
                return subprocess.run(cmd, **kw)

            desc = media_bundle.probe_media_descriptor(vid, allow_ffmpeg=True, ffprobe_bin=ffprobe, subprocess_runner=counting_runner)
            kf = media_bundle.extract_stratified_scene_keyframes(
                vid, root / "kf", allow_ffmpeg=True, ffmpeg_bin=ffmpeg,
                duration_sec=12.0, min_gap_sec=0.5, max_frames=12, subprocess_runner=counting_runner,
            )
            asr = media_bundle.export_asr_ready_audio(
                vid, root / "asr.wav", allow_ffmpeg=True, ffmpeg_bin=ffmpeg, ffprobe_bin=ffprobe,
                duration_sec=12.0, subprocess_runner=counting_runner,
            )

            self.assertEqual(kf["status"], "extracted")
            self.assertGreaterEqual(kf["kept_frames"], 10)
            self.assertEqual(asr["status"], "ready_for_downstream_asr_not_executed")
            self.assertEqual(asr["descriptor"]["audio"]["sample_rate"], 16000)
            self.assertEqual(asr["descriptor"]["audio"]["channels"], 1)
            self.assertEqual(asr["descriptor"]["format_name"], "wav")
            # Must be exactly 4 subprocesses total: 1 primary ffprobe + 1 Pass-1 ffmpeg + 1 fused Pass-2 ffmpeg + 1 ASR ffmpeg (0 WAV ffprobe!)
            self.assertEqual(len(spawned), 4, f"Expected 4 fused subprocesses, got {len(spawned)}: {spawned}")
            self.assertEqual(spawned.count("ffprobe"), 1, f"WAV probe must use zero-subprocess stdlib wave, got {spawned}")

    def test_br1_overwrite_true_over_budget_preserves_preexisting_files_and_caps_disk(self) -> None:
        """B-R1 negative test: concurrent overwrite=True over-budget must NEVER clobber/delete preexisting files
        and peak live disk occupancy across concurrent workers must stay <= max_media_bytes."""
        item_size = 200 * 1024  # 200 KiB per item
        budget_cap = 320 * 1024  # fits strictly 1 item (200 KiB), NOT 2 items (400 KiB)
        chunk_size = 32 * 1024
        payloads = {
            f"i{i}": bytes([0x40 + i]) * item_size
            for i in range(1, 5)
        }
        barrier = threading.Barrier(2, timeout=2.0)

        class _BR1Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                path = self.path.split("?", 1)[0]
                if path.startswith("/media/unknown/"):
                    iid = path.rsplit("/", 1)[-1].replace(".mp4", "")
                    body = payloads[iid]
                    # Synchronize first two workers so both enter streaming concurrently
                    if iid in ("i1", "i2"):
                        try:
                            barrier.wait()
                        except threading.BrokenBarrierError:
                            pass
                    # Omit Content-Length (Transfer-Encoding: chunked) to exercise live streaming budget
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    for off in range(0, len(body), chunk_size):
                        piece = body[off : off + chunk_size]
                        try:
                            self.wfile.write(f"{len(piece):x}\r\n".encode("ascii"))
                            self.wfile.write(piece)
                            self.wfile.write(b"\r\n")
                            self.wfile.flush()
                            time.sleep(0.005)
                        except OSError:
                            return
                    try:
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                    except OSError:
                        return
                    return
                if path.startswith("/media/known/"):
                    iid = path.rsplit("/", 1)[-1].replace(".mp4", "")
                    body = payloads[iid]
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    try:
                        self.wfile.write(body)
                        self.wfile.flush()
                    except OSError:
                        return
                    return
                if path.startswith("/media/refresh/"):
                    iid = path.rsplit("/", 1)[-1].replace(".mp4", "")
                    if "fresh=1" not in self.path:
                        self.send_response(403)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    body = payloads[iid]
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if path == "/media/flaky/i2.mp4":
                    self.send_response(500)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _BR1Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            class _FakeBR1Client:
                def __init__(self, fetcher: http_transport.SafeHTTPFetcher, mode: str) -> None:
                    self.fetcher = fetcher
                    self.no_proxy = True
                    self.mode = mode
                    self.refreshed = 0

                def _make_data(self, fresh: bool = False) -> dict[str, Any]:
                    items = []
                    for i in range(1, 5):
                        iid = f"i{i}"
                        if self.mode == "unknown":
                            url = f"http://127.0.0.1:{port}/media/unknown/{iid}.mp4"
                            src: dict[str, Any] = {"id": "s1", "url": url, "access": "direct"}
                        elif self.mode == "known":
                            url = f"http://127.0.0.1:{port}/media/known/{iid}.mp4"
                            src = {"id": "s1", "url": url, "access": "direct", "size_bytes": item_size}
                        else:
                            if i == 1:
                                q = "?fresh=1" if fresh else ""
                                url = f"http://127.0.0.1:{port}/media/refresh/{iid}.mp4{q}"
                            else:
                                url = f"http://127.0.0.1:{port}/media/flaky/{iid}.mp4"
                            src = {"id": "s1", "url": url, "access": "direct"}
                        items.append({
                            "id": iid,
                            "type": "video",
                            "state": "ready",
                            "variants": [{
                                "id": f"v{i}",
                                "state": "ready",
                                "metadata": {"extension": "mp4", "has_audio": True},
                                "delivery": {"kind": "file", "sources": [src]},
                            }],
                        })
                    return {
                        "schema_version": "1",
                        "platform": "demo",
                        "content_id": "br1cid",
                        "source_url": "https://example.com/br1",
                        "items": items if self.mode != "refresh_flaky" else items[:2],
                        "attachments": [],
                    }

                def parse(self, url: str, **kw: Any) -> dict[str, Any]:
                    return {"ok": True, "data": self._make_data(fresh=False)}

                def refresh(self, data: dict[str, Any], **kw: Any) -> dict[str, Any]:
                    self.refreshed += 1
                    return {"ok": True, "data": self._make_data(fresh=True)}

            import urllib.parse
            fetcher = http_transport.SafeHTTPFetcher(
                timeout=5.0, no_proxy=True,
                url_validator=lambda u, **kw: urllib.parse.urlsplit(u),
                resolver=lambda h, p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", p))],
                allowed_media_ports=frozenset({80, 443, port}),
            )
            try:
                with tempfile.TemporaryDirectory() as td:
                    root = Path(td)

                    # Case 1: Unknown-length chunked streams + overwrite=True + preexisting valid files + disk sampling
                    dir_unknown = root / "unknown_overwrite"
                    dir_unknown.mkdir()
                    sentinels: dict[int, tuple[Path, bytes]] = {}
                    for i in range(1, 5):
                        fname = f"demo_br1cid_{i:03d}_i{i}.mp4"
                        sentinel = f"PREEXISTING_VALID_CONTENT_ITEM_{i}".encode("ascii") * 4
                        p = dir_unknown / fname
                        p.write_bytes(sentinel)
                        sentinels[i] = (p, sentinel)

                    # Monitor live disk usage in dir_unknown (excluding the preexisting small sentinels)
                    sentinel_total = sum(len(s) for _, s in sentinels.values())
                    peak_new_disk_bytes = 0
                    stop_monitor = threading.Event()

                    def _monitor_disk() -> None:
                        nonlocal peak_new_disk_bytes
                        while not stop_monitor.is_set():
                            cur_total = 0
                            for entry in list(dir_unknown.iterdir()):
                                try:
                                    cur_total += entry.stat().st_size
                                except OSError:
                                    pass
                            # Subtract only unchanged sentinel bytes that haven't been overwritten yet
                            new_bytes = max(0, cur_total - sentinel_total)
                            if new_bytes > peak_new_disk_bytes:
                                peak_new_disk_bytes = new_bytes
                            time.sleep(0.002)

                    mon = threading.Thread(target=_monitor_disk, daemon=True)
                    mon.start()
                    try:
                        res = downloader.download_media(
                            _FakeBR1Client(fetcher, "unknown"),  # type: ignore[arg-type]
                            "https://example.com/br1",
                            dir_unknown,
                            allow_write=True,
                            all_items=True,
                            overwrite=True,
                            max_media_bytes=budget_cap,
                            item_concurrency=4,
                            connections=1,
                        )
                    finally:
                        stop_monitor.set()
                        mon.join(timeout=2.0)

                    self.assertEqual(res["status"], "partial")
                    self.assertEqual(res["ok_count"], 1, f"expected 1 item to succeed without starvation: {res}")
                    self.assertEqual(res["error_count"], 3)
                    self.assertEqual(res["total_bytes"], item_size)
                    self.assertLessEqual(
                        peak_new_disk_bytes,
                        budget_cap,
                        f"Concurrent live disk occupancy {peak_new_disk_bytes} exceeded cumulative budget {budget_cap}",
                    )
                    # Every rejected item MUST still have its EXACT original preexisting bytes intact!
                    for row in res["item_results"]:
                        idx = row["index"]
                        fpath, orig_bytes = sentinels[idx]
                        self.assertTrue(fpath.exists(), f"Preexisting file {fpath.name} was deleted!")
                        if row["status"] == "ok":
                            self.assertEqual(fpath.read_bytes(), payloads[f"i{idx}"])
                        else:
                            self.assertEqual(row["error"]["code"], "MEDIA_SIZE_LIMIT_EXCEEDED")
                            self.assertEqual(
                                fpath.read_bytes(),
                                orig_bytes,
                                f"Preexisting file {fpath.name} was clobbered/corrupted on over-budget rejection!",
                            )
                    # Zero leftover .part/.staged temp files
                    leftovers = [p.name for p in dir_unknown.iterdir() if p.name.startswith(".")]
                    self.assertEqual(leftovers, [], f"Orphan temp files remained: {leftovers}")

                    # Case 2: overwrite=False collision on item 1 refunds budget so item 2 succeeds cleanly
                    dir_noclobber = root / "noclobber_refund"
                    dir_noclobber.mkdir()
                    p1 = dir_noclobber / "demo_br1cid_001_i1.mp4"
                    p1.write_bytes(b"PROTECTED_ITEM_1")
                    res_nc = downloader.download_media(
                        _FakeBR1Client(fetcher, "known"),  # type: ignore[arg-type]
                        "https://example.com/br1",
                        dir_noclobber,
                        allow_write=True,
                        item_ids=["i1", "i2"],
                        overwrite=False,
                        max_media_bytes=budget_cap,
                        item_concurrency=2,
                        connections=1,
                    )
                    self.assertEqual(res_nc["status"], "partial")
                    self.assertEqual(res_nc["ok_count"], 1)
                    self.assertEqual(res_nc["error_count"], 1)
                    self.assertEqual(p1.read_bytes(), b"PROTECTED_ITEM_1")
                    p2 = dir_noclobber / "demo_br1cid_002_i2.mp4"
                    self.assertEqual(p2.read_bytes(), payloads["i2"])
                    self.assertEqual([p.name for p in dir_noclobber.iterdir() if p.name.startswith(".")], [])

                    # Case 3: 403 refresh succeeds on item 1 while item 2 error preserves preexisting overwrite=True file
                    dir_rf = root / "refresh_and_error"
                    dir_rf.mkdir()
                    p2_rf = dir_rf / "demo_br1cid_002_i2.mp4"
                    p2_rf.write_bytes(b"KEEP_EXISTING_ON_ERROR")
                    fake_rf = _FakeBR1Client(fetcher, "refresh_flaky")
                    res_rf = downloader.download_media(
                        fake_rf,  # type: ignore[arg-type]
                        "https://example.com/br1",
                        dir_rf,
                        allow_write=True,
                        all_items=True,
                        overwrite=True,
                        max_media_bytes=budget_cap,
                        item_concurrency=2,
                        connections=1,
                    )
                    self.assertEqual(fake_rf.refreshed, 1)
                    self.assertEqual(res_rf["ok_count"], 1)
                    self.assertEqual(res_rf["error_count"], 1)
                    self.assertEqual((dir_rf / "demo_br1cid_001_i1.mp4").read_bytes(), payloads["i1"])
                    self.assertEqual(p2_rf.read_bytes(), b"KEEP_EXISTING_ON_ERROR")
                    self.assertEqual([p.name for p in dir_rf.iterdir() if p.name.startswith(".")], [])
            finally:
                fetcher.close()
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
