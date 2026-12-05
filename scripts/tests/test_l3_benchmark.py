from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
BENCHMARK_PATH = REPO_ROOT / "scripts" / "l3-benchmark" / "benchmark.py"
CORPUS_PATH = REPO_ROOT / "scripts" / "l3-benchmark" / "corpus.json"
PLATFORMS_JSON_PATH = REPO_ROOT / "backend" / "config" / "platforms.json"


def _load_benchmark_module():
    spec = importlib.util.spec_from_file_location("l3_benchmark_mod", BENCHMARK_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    import sys
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


bm = _load_benchmark_module()


class L3BenchmarkCorpusAndSanitizationTests(unittest.TestCase):
    def test_independent_corpus_covers_16_core_and_3_tier_b_scenarios(self) -> None:
        scenarios = bm.load_corpus(CORPUS_PATH)
        self.assertEqual(len(scenarios), 19)

        platforms_cfg = json.loads(PLATFORMS_JSON_PATH.read_text(encoding="utf-8"))
        core_list = platforms_cfg["platforms"] if isinstance(platforms_cfg, dict) else platforms_cfg
        core_ids = {item["id"] for item in core_list}
        corpus_core_ids = {sc.platform for sc in scenarios if sc.tier == "core"}
        corpus_tier_b_ids = {sc.platform for sc in scenarios if sc.tier == "tier_b"}
        self.assertEqual(corpus_core_ids, core_ids)
        self.assertEqual(corpus_tier_b_ids, {"vimeo", "dailymotion", "soundcloud"})
        for sc in scenarios:
            if sc.tier == "tier_b":
                self.assertEqual(sc.pool, "generic_slow")

    def test_validate_base_url_and_proxy_url_fail_closed(self) -> None:
        self.assertEqual(bm.validate_base_url("https://snap.dokitool.com/"), "https://snap.dokitool.com")
        self.assertEqual(bm.validate_base_url("http://127.0.0.1:8080"), "http://127.0.0.1:8080")
        with self.assertRaises(bm.BenchmarkError):
            bm.validate_base_url("http://snap.dokitool.com")
        with self.assertRaises(bm.BenchmarkError):
            bm.validate_base_url("https://user:pass@snap.dokitool.com")

        self.assertEqual(bm.validate_proxy_url("http://127.0.0.1:8080"), "http://127.0.0.1:8080")
        self.assertEqual(bm.validate_proxy_url("http://[::1]:8080"), "http://[::1]:8080")
        self.assertIsNone(bm.validate_proxy_url(None))
        with self.assertRaises(bm.BenchmarkError):
            bm.validate_proxy_url("http://user:pass@127.0.0.1:8080")
        with self.assertRaises(bm.BenchmarkError):
            bm.validate_proxy_url("socks5://127.0.0.1:1080")
        with self.assertRaises(bm.BenchmarkError):
            bm.validate_proxy_url("http://127.0.0.1:abc")
        with self.assertRaises(bm.BenchmarkError):
            bm.validate_proxy_url("http://127.0.0.1:99999")
        with self.assertRaises(bm.BenchmarkError):
            bm.main(["--dry-run", "--profile", "proxy"])

    def test_cdn_scheme_redirect_and_mux_extraction_security(self) -> None:
        import urllib.error
        import urllib.request

        # Non-HTTP(S) schemes, credentials, loopback, and private suffixes must be rejected
        for bad in (
            "file://evil.example/etc/passwd",
            "ftp://cdn.example.com/v.mp4",
            "https://user:pass@cdn.example.com/v.mp4",
            "https://127.0.0.1/v.mp4",
            "https://internal.lan/v.mp4",
        ):
            self.assertEqual(bm.sanitize_cdn_host(bad), "", f"must reject {bad}")

        session = bm.HttpSession(proxy_url=None, timeout_sec=5.0)
        file_probe = session.probe_cdn_range("file://evil.example/etc/passwd")
        self.assertFalse(file_probe.ok)
        self.assertEqual(file_probe.error, "unsafe_or_missing_host")

        # Verify HTTP(S)-only opener registers HTTPErrorProcessor & UnknownHandler while excluding File/FTP/Data handlers
        for opener in (session._api_opener, session._cdn_opener):
            handler_types = {type(h) for h in opener.handlers}
            self.assertIn(urllib.request.HTTPErrorProcessor, handler_types)
            self.assertIn(urllib.request.UnknownHandler, handler_types)
            self.assertIn(urllib.request.HTTPDefaultErrorHandler, handler_types)
            self.assertIn(bm._SafeRedirectHandler, handler_types)
            self.assertNotIn(urllib.request.FileHandler, handler_types)
            self.assertNotIn(urllib.request.FTPHandler, handler_types)
            self.assertNotIn(urllib.request.DataHandler, handler_types)
            self.assertTrue(
                any(isinstance(h, urllib.request.HTTPErrorProcessor) for h in opener.process_response.get("http", ()))
            )
            self.assertTrue(
                any(isinstance(h, urllib.request.HTTPErrorProcessor) for h in opener.process_response.get("https", ()))
            )
            with self.assertRaises(urllib.error.URLError):
                opener.open(urllib.request.Request("file:///etc/passwd"))

        # Runtime check against loopback HTTP server: 403 HTML raises HTTPError (not JSONDecodeError),
        # and 302 redirect invokes _SafeRedirectHandler end-to-end.
        import http.server
        import threading

        visited_paths: list[str] = []

        class _TestHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                visited_paths.append(self.path)
                if "case-403" in self.path:
                    self.send_response(403)
                    self.send_header("Content-Type", "text/html")
                    self.end_headers()
                    self.wfile.write(b"<html>Forbidden</html>")
                elif "case-302" in self.path:
                    self.send_response(302)
                    self.send_header("Location", "/final-ok")
                    self.end_headers()
                else:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"code":"OK","data":{"items":[]}}')

            def log_message(self, format: str, *args: object) -> None:
                return

        srv = http.server.HTTPServer(("127.0.0.1", 0), _TestHandler)
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{srv.server_port}"
            st403, _h403, body403, _ms403, err403 = session.request_parse(
                base_url=base, target_url="https://example.com/case-403", bearer_token=None
            )
            self.assertEqual(st403, 403)
            self.assertIsNone(body403)
            self.assertEqual(err403, "HTTP 403")

            st302, _h302, body302, _ms302, err302 = session.request_parse(
                base_url=base, target_url="https://example.com/case-302", bearer_token=None
            )
            self.assertEqual(st302, 200)
            self.assertEqual((body302 or {}).get("code"), "OK")
            self.assertEqual(err302, "")
            self.assertIn("/final-ok", visited_paths)
        finally:
            srv.shutdown()
            srv.server_close()

        # Safe redirect handler strips Authorization cross-origin and blocks unsafe CDN redirect targets
        api_redir = bm._SafeRedirectHandler(require_public_cdn_host=False)
        req = urllib.request.Request(
            "https://snap.dokitool.com/api/parse",
            headers={"Authorization": "Bearer supersecret123456"},
        )
        redirected = api_redir.redirect_request(req, None, 302, "Found", {}, "https://other.example.com/x")
        self.assertIsNotNone(redirected)
        self.assertFalse(any(k.lower() == "authorization" for k in redirected.headers))

        cdn_redir = bm._SafeRedirectHandler(require_public_cdn_host=True)
        cdn_req = urllib.request.Request("https://cdn.example.com/video.mp4")
        with self.assertRaises(urllib.error.HTTPError):
            cdn_redir.redirect_request(cdn_req, None, 302, "Found", {}, "http://127.0.0.1:8080/internal")
        with self.assertRaises(urllib.error.HTTPError):
            cdn_redir.redirect_request(cdn_req, None, 302, "Found", {}, "file:///etc/passwd")

        # Mux delivery.resources[*].delivery.sources extraction
        mux_payload = {
            "data": {
                "items": [
                    {
                        "variants": [
                            {
                                "delivery": {
                                    "kind": "mux",
                                    "resources": [
                                        {
                                            "role": "video",
                                            "delivery": {
                                                "kind": "file",
                                                "sources": [
                                                    {"url": "https://upos-sz-mirrorcos.bilivideo.com/v.m4s", "browser_fetch": "allowed"}
                                                ],
                                            },
                                        },
                                        {
                                            "role": "audio",
                                            "delivery": {
                                                "kind": "file",
                                                "sources": [
                                                    {"url": "https://upos-sz-mirrorali.bilivideo.com/a.m4s", "browser_fetch": "allowed"}
                                                ],
                                            },
                                        },
                                    ],
                                }
                            }
                        ]
                    }
                ]
            }
        }
        srcs, hosts = bm.extract_candidate_sources(mux_payload)
        self.assertEqual(len(srcs), 2)
        self.assertEqual(hosts, ["upos-sz-mirrorcos.bilivideo.com", "upos-sz-mirrorali.bilivideo.com"])

    def test_fail_closed_sanitization_blocks_paths_ips_tokens_and_signed_queries(self) -> None:
        clean = json.dumps({"cdn_hosts": ["v26-cold.douyinvod.com"], "code": "OK"})
        bm.assert_sanitized_text(clean)

        for tainted in (
            "/Users/alice/report.json",
            "/home/ubuntu/report.json",
            r"C:\Users\alice\report.json",
            json.dumps({"path": r"C:\Users\alice\report.json"}),
            "file:///tmp/x",
            "127.0.0.1:9999",
            "198.51.100.42",
            "Authorization: Bearer abcdefgh12345678",
            "https://cdn.example.com/v.mp4?token=secret123",
            "https://cdn.example.com/v.mp4?sig=abc123",
        ):
            with self.assertRaises(bm.BenchmarkError, msg=f"must reject {tainted}"):
                bm.assert_sanitized_text(tainted)

        with self.assertRaises(bm.BenchmarkError):
            bm.assert_sanitized_text("custom proxy http://proxy.internal:8888", extra_forbidden=("http://proxy.internal:8888",))

    def test_four_pool_interleaving_cold_warm_cache_and_sanitized_outputs(self) -> None:
        clock = {"now": 0.0}
        sleeps: list[float] = []

        def fake_now() -> float:
            return clock["now"]

        def fake_sleep(sec: float) -> None:
            sleeps.append(sec)
            clock["now"] += sec

        scenarios = [
            bm.CorpusScenario("s_parse_1", "douyin", "core", "parse", "domestic", "https://www.douyin.com/video/1"),
            bm.CorpusScenario("s_parse_2", "bilibili", "core", "parse", "domestic", "https://www.bilibili.com/video/BV1"),
            bm.CorpusScenario("s_slow_1", "x", "core", "slow_parse", "overseas", "https://x.com/i/status/1"),
            bm.CorpusScenario("s_yt_1", "youtube", "core", "youtube_slow", "overseas", "https://www.youtube.com/watch?v=abc"),
            bm.CorpusScenario("s_gen_1", "vimeo", "tier_b", "generic_slow", "overseas", "https://vimeo.com/1"),
        ]

        seen_calls: list[tuple[str | None, str]] = []

        class FakeSession:
            def __init__(self, proxy_url: str | None, _timeout: float) -> None:
                self.proxy_url = proxy_url
                self.counts: dict[str, int] = {}

            def request_parse(self, *, base_url: str, target_url: str, bearer_token: str | None):
                seen_calls.append((self.proxy_url, target_url))
                self.counts[target_url] = self.counts.get(target_url, 0) + 1
                cache_hdr = "miss" if self.counts[target_url] == 1 else "hit"
                return (
                    200,
                    {"x-dokitool-cache": cache_hdr},
                    {
                        "code": "OK",
                        "data": {
                            "items": [
                                {
                                    "variants": [
                                        {
                                            "delivery": {
                                                "kind": "file",
                                                "sources": [
                                                    {
                                                        "url": "https://v26-cold.douyinvod.com/v.mp4?token=SHOULD_NEVER_LEAK&sig=123",
                                                        "browser_fetch": "allowed",
                                                        "access": "direct",
                                                    }
                                                ],
                                            }
                                        }
                                    ]
                                }
                            ]
                        },
                    },
                    42,
                    "",
                )

            def probe_cdn_range(
                self,
                raw_url: str,
                *,
                probe_bytes: int = bm.DEFAULT_PROBE_BYTES,
                origin: str = bm.DEFAULT_BASE_URL,
            ):
                return bm.CdnProbeMetrics(
                    host=bm.sanitize_cdn_host(raw_url),
                    http_status=206,
                    ok=True,
                    bytes_read=probe_bytes,
                    elapsed_ms=50,
                    bytes_per_second=10_485_760,
                    content_range_exposed=False,
                )

        pacer = bm.PoolPacer(now_fn=fake_now, sleep_fn=fake_sleep)
        fake_proxy = "http://proxy.example.invalid:3128"
        report = bm.run_benchmark(
            base_url="https://snap.dokitool.com",
            scenarios=scenarios,
            profile="dual",
            proxy_url=fake_proxy,
            bearer_token="secret-bearer-token-never-emit",
            rounds=2,
            probe_cdn=True,
            pacer=pacer,
            session_factory=FakeSession,
        )

        # 2 exit modes * 2 rounds * 5 scenarios = 20 runs
        self.assertEqual(report["summary"]["total_runs"], 20)
        self.assertEqual(report["summary"]["ok_runs"], 20)
        self.assertEqual(report["summary"]["cache_hit_runs"], 10)
        # First 4 scenarios in round 1 come from 4 distinct pools -> zero sleep before first 4 calls!
        self.assertEqual(len(seen_calls), 20)
        # Canonical output order preserved per round
        round1_ids = [r["scenario_id"] for r in report["results"][:5]]
        self.assertEqual(round1_ids, [sc.scenario_id for sc in scenarios])
        # Sanitized CDN host only (no query strings / tokens)
        self.assertEqual(report["results"][0]["cdn_hosts"], ["v26-cold.douyinvod.com"])
        self.assertEqual(report["results"][0]["cdn_probe"]["content_range_exposed"], False)

        with tempfile.TemporaryDirectory() as tmp:
            out_json = Path(tmp) / "out.json"
            out_md = Path(tmp) / "out.md"
            json_text, md_text = bm.write_sanitized_outputs(
                report,
                output_json=out_json,
                output_md=out_md,
                extra_forbidden=(fake_proxy, "secret-bearer-token-never-emit"),
            )
            self.assertNotIn("SHOULD_NEVER_LEAK", json_text)
            self.assertNotIn(fake_proxy, json_text)
            self.assertNotIn("secret-bearer-token-never-emit", md_text)
            self.assertTrue(out_json.is_file())
            self.assertTrue(out_md.is_file())


if __name__ == "__main__":
    unittest.main()
