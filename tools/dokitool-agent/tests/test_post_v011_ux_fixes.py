"""Regression tests for post-v0.1.1 Agent CLI/MCP UX fixes (P1-2 & P2-1/2/3/5)."""
from __future__ import annotations

import errno
import http.client
import io
import json
from pathlib import Path
import socket
import ssl
import sys
import tempfile
import unittest
from unittest import mock
import urllib.error

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import api_client  # noqa: E402
import cli  # noqa: E402
import downloader  # noqa: E402
import hls_downloader  # noqa: E402
import mcp_server  # noqa: E402
import security  # noqa: E402


class ConditionalProxyHintTests(unittest.TestCase):
    """P1-2: Conditional, platform-agnostic proxy guidance on external HTTPS CDN disconnects."""

    def _run_route_failure(
        self,
        exc: Exception,
        urls: list[str],
        *,
        env: dict[str, str] | None = None,
        no_proxy: bool = False,
    ) -> downloader.DownloadError:
        fake_client = mock.Mock()
        fake_client.no_proxy = no_proxy
        fake_client.fetcher = mock.Mock(no_proxy=no_proxy)
        with tempfile.TemporaryDirectory() as td:
            out_dir = Path(td).resolve()
            with mock.patch.dict("os.environ", env or {}, clear=True), mock.patch.object(
                downloader, "download_url_chunked_or_stream", side_effect=exc
            ):
                with self.assertRaises(downloader.DownloadError) as ctx:
                    downloader._download_routes_to_staged_part(
                        fake_client,
                        urls,
                        out_dir,
                        "demo",
                        {},
                        explicit_filename=None,
                        max_bytes=1024 * 1024,
                    )
                return ctx.exception

    def test_ssl_eof_and_network_disconnects_suggest_env_proxy_conditionally_across_platforms(self) -> None:
        cdn_urls = [
            "https://rr4---sn-test.googlevideo.com/videoplayback?expire=9999&sig=TOPSECRET_SIG_999",
        ]
        qualifying_errors: list[tuple[str, Exception]] = [
            ("urlerror_ssl_eof", urllib.error.URLError(ssl.SSLEOFError(8, "EOF occurred in violation of protocol"))),
            ("direct_ssl_eof", ssl.SSLEOFError(8, "UNEXPECTED_EOF_WHILE_READING")),
            ("conn_reset", urllib.error.URLError(ConnectionResetError(errno.ECONNRESET, "Connection reset by peer"))),
            ("remote_disconnected", urllib.error.URLError(http.client.RemoteDisconnected("Remote end closed connection"))),
            ("timeout", TimeoutError("HTTP request exceeded total time budget")),
            ("net_unreach", urllib.error.URLError(OSError(errno.ENETUNREACH, "Network is unreachable"))),
            ("dns_gaierror", urllib.error.URLError(socket.gaierror(-2, "Name or service not known"))),
        ]
        for plat in ("darwin", "linux", "win32"):
            with mock.patch.object(sys, "platform", plat):
                for label, exc in qualifying_errors:
                    with self.subTest(platform=plat, case=label):
                        dl_err = self._run_route_failure(exc, cdn_urls, env={}, no_proxy=False)
                        self.assertEqual(dl_err.category, "timeout_or_network")
                        self.assertIs(dl_err.retryable, True)
                        self.assertIsNotNone(dl_err.next_step)
                        assert dl_err.next_step is not None
                        self.assertIn("HTTPS_PROXY", dl_err.next_step)
                        self.assertIn("HTTP_PROXY", dl_err.next_step)
                        self.assertIn("does not automatically inherit", dl_err.next_step)
                        self.assertNotIn("TOPSECRET_SIG_999", str(dl_err))
                        self.assertNotIn("TOPSECRET_SIG_999", dl_err.next_step)

    def test_no_proxy_flag_and_configured_https_proxy_do_not_mislead_or_leak_credentials(self) -> None:
        cdn_urls = ["https://scontent-nrt1-1.cdninstagram.com/v/t50.2886-16/demo.mp4?oh=SECRET_OH_123"]
        ssl_eof = urllib.error.URLError(ssl.SSLEOFError(8, "EOF occurred in violation of protocol"))

        # 1. Explicit --no-proxy: must state --no-proxy is active, not claim setting HTTPS_PROXY will auto-work
        err_no_proxy = self._run_route_failure(ssl_eof, cdn_urls, env={}, no_proxy=True)
        self.assertEqual(err_no_proxy.category, "timeout_or_network")
        self.assertIs(err_no_proxy.retryable, True)
        assert err_no_proxy.next_step is not None
        self.assertIn("--no-proxy", err_no_proxy.next_step)
        self.assertNotIn("does not automatically inherit", err_no_proxy.next_step)

        # 2. HTTPS_PROXY already configured and applicable: must NOT claim proxy is unset or echo proxy creds
        proxy_val = "http://alice:SuperSecretProxyPass88@127.0.0.1:7890"
        err_with_proxy = self._run_route_failure(
            ssl_eof, cdn_urls, env={"HTTPS_PROXY": proxy_val}, no_proxy=False
        )
        self.assertEqual(err_with_proxy.category, "timeout_or_network")
        self.assertIs(err_with_proxy.retryable, True)
        assert err_with_proxy.next_step is not None
        self.assertIn("configured HTTPS_PROXY", err_with_proxy.next_step)
        self.assertNotIn("does not automatically inherit", err_with_proxy.next_step)
        self.assertNotIn("SuperSecretProxyPass88", err_with_proxy.next_step)
        self.assertNotIn("127.0.0.1:7890", err_with_proxy.next_step)
        self.assertNotIn("SECRET_OH_123", str(err_with_proxy))

        # 3. HTTPS_PROXY set, but NO_PROXY bypasses target host -> no applicable proxy -> conditional hint applies
        err_bypassed = self._run_route_failure(
            ssl_eof,
            cdn_urls,
            env={"HTTPS_PROXY": proxy_val, "NO_PROXY": "cdninstagram.com"},
            no_proxy=False,
        )
        assert err_bypassed.next_step is not None
        self.assertIn("does not automatically inherit", err_bypassed.next_step)
        self.assertNotIn("SuperSecretProxyPass88", err_bypassed.next_step)

    def test_never_misattributes_cert_verify_http_status_ssrf_local_io_or_loopback_to_proxy(self) -> None:
        cdn_urls = ["https://rr4---sn-test.googlevideo.com/videoplayback?sig=HIDDEN_SIG"]

        # 1. TLS certificate / hostname verification errors must NEVER blame proxy or suggest weakening TLS
        for cert_err in (
            urllib.error.URLError(ssl.SSLCertVerificationError(1, "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed")),
            urllib.error.URLError(ssl.SSLError("hostname mismatch: certificate doesn't match host")),
            urllib.error.URLError(ssl.SSLError("[SSL: SSLV3_ALERT_BAD_CERTIFICATE] sslv3 alert bad certificate")),
            ssl.SSLError("certificate expired: cert_untrusted"),
            ssl.SSLError("IP address mismatch: host does not match SAN"),
            ssl.CertificateError("hostname 'a' doesn't match 'b'"),
        ):
            with self.subTest(cert_err=str(cert_err)):
                dl_err = self._run_route_failure(cert_err, cdn_urls, env={}, no_proxy=False)
                self.assertEqual(dl_err.category, "timeout_or_network")
                self.assertIs(dl_err.retryable, False)
                assert dl_err.next_step is not None
                self.assertNotIn("HTTPS_PROXY", dl_err.next_step)
                self.assertIn("do not disable TLS verification", dl_err.next_step)

        # 2. HTTP 401/403/404/410/429/503 must NEVER suggest proxy
        for status in (401, 404, 429, 503):
            with self.subTest(http_status=status):
                http_err = security.HTTPStatusError(status, cdn_urls[0], {}, b"denied")
                dl_err = self._run_route_failure(http_err, cdn_urls, env={}, no_proxy=False)
                self.assertNotIn("HTTPS_PROXY", str(dl_err.next_step or ""))
                self.assertNotIn("HIDDEN_SIG", str(dl_err))
        # Direct classifier check for 403/410 as well
        for status in (403, 410):
            _cat, _retry, hint = downloader.classify_cdn_transport_error(
                security.HTTPStatusError(status, cdn_urls[0], {}, b""), cdn_urls, no_proxy=False
            )
            self.assertNotIn("HTTPS_PROXY", str(hint or ""))

        # 3. SecurityError (SSRF / private IP / invalid URL) propagates as SecurityError (never wrapped as proxy hint)
        fake_client = mock.Mock(no_proxy=False, fetcher=mock.Mock(no_proxy=False))
        with tempfile.TemporaryDirectory() as td:
            out_dir = Path(td).resolve()
            with mock.patch.dict("os.environ", {}, clear=True), mock.patch.object(
                downloader, "download_url_chunked_or_stream", side_effect=security.SecurityError("Non-public IP literal is forbidden")
            ):
                with self.assertRaises(security.SecurityError):
                    downloader._download_routes_to_staged_part(
                        fake_client, cdn_urls, out_dir, "demo", {}, explicit_filename=None, max_bytes=1024 * 1024
                    )

        # 4. Local filesystem OSError (ENOSPC) must NOT be misclassified as proxy issue
        local_io = OSError(errno.ENOSPC, "No space left on device")
        dl_io = self._run_route_failure(local_io, cdn_urls, env={}, no_proxy=False)
        self.assertIsNone(dl_io.next_step)

        # 5. Loopback HTTPS must NOT trigger external CDN proxy hint
        loopback_err = self._run_route_failure(
            ssl.SSLEOFError(8, "EOF"), ["https://127.0.0.1:8443/media.mp4"], env={}, no_proxy=False
        )
        assert loopback_err.next_step is not None
        self.assertNotIn("HTTPS_PROXY", loopback_err.next_step)

    def test_hls_route_ssl_eof_chains_cause_and_emits_conditional_proxy_hint(self) -> None:
        fake_client = mock.Mock(no_proxy=False, fetcher=mock.Mock(no_proxy=False))
        hls_variant = {
            "id": "v-hls",
            "state": "ready",
            "metadata": {"extension": "m4a"},
            "delivery": {
                "kind": "hls",
                "sources": [{"url": "https://cf-hls-media.sndcdn.com/playlist.m3u8?Policy=SECRET_POL"}],
            },
        }
        with tempfile.TemporaryDirectory() as td:
            out_dir = Path(td).resolve()
            with mock.patch.dict("os.environ", {}, clear=True), mock.patch.object(
                hls_downloader,
                "_resolve_vod_playlist",
                side_effect=urllib.error.URLError(ssl.SSLEOFError(8, "EOF occurred in violation of protocol")),
            ):
                with self.assertRaises(downloader.DownloadError) as ctx:
                    downloader._download_variant_files(
                        fake_client,
                        hls_variant,
                        None,
                        out_dir,
                        "sc",
                        explicit_filename=None,
                        allow_ffmpeg=False,
                        max_media_bytes=1024 * 1024,
                        subprocess_runner=mock.Mock(),
                        hls_engine="builtin",
                    )
        self.assertEqual(ctx.exception.category, "timeout_or_network")
        self.assertIs(ctx.exception.retryable, True)
        assert ctx.exception.next_step is not None
        self.assertIn("HTTPS_PROXY", ctx.exception.next_step)
        self.assertNotIn("SECRET_POL", str(ctx.exception))

    def test_hls_double_wrapped_segment_ssl_eof_cert_verify_and_http_status_errors(self) -> None:
        """L5 regression: _fetch_hls_segment_bytes / _resolve_vod_playlist wrap errors in HLSDownloadError,
        then download_hls_to_staged_part wraps a second time; classifier must unwrap the full chain."""
        playlist = hls_downloader.ParsedMediaPlaylist(
            init_segment=None,
            segments=(
                hls_downloader.HLSSegment(
                    index=0,
                    url="https://cf-hls-media.sndcdn.com/seg0.m4s?Policy=SEG_SECRET",
                    byte_range=None,
                ),
            ),
            has_discontinuity=False,
        )
        hls_variant = {
            "id": "v-hls",
            "state": "ready",
            "metadata": {"extension": "m4a"},
            "delivery": {
                "kind": "hls",
                "sources": [{"url": "https://cf-hls-media.sndcdn.com/playlist.m3u8?Policy=PL_SECRET"}],
            },
        }
        fake_fetcher = mock.Mock(no_proxy=False)
        fake_client = mock.Mock(no_proxy=False, fetcher=fake_fetcher)

        with tempfile.TemporaryDirectory() as td:
            out_dir = Path(td).resolve()

            # (a) HLS segment double-wrapped URLError(SSLEOFError) -> conditional HTTPS_PROXY hint
            fake_fetcher.open_url.side_effect = urllib.error.URLError(
                ssl.SSLEOFError(8, "EOF occurred in violation of protocol")
            )
            with mock.patch.dict("os.environ", {}, clear=True), mock.patch.object(
                hls_downloader, "_resolve_vod_playlist", return_value=playlist
            ):
                with self.assertRaises(downloader.DownloadError) as ctx_eof:
                    downloader._download_variant_files(
                        fake_client, hls_variant, None, out_dir, "sc",
                        explicit_filename=None, allow_ffmpeg=False, max_media_bytes=1024 * 1024,
                        subprocess_runner=mock.Mock(), hls_engine="builtin",
                    )
            self.assertEqual(ctx_eof.exception.category, "timeout_or_network")
            self.assertIs(ctx_eof.exception.retryable, True)
            assert ctx_eof.exception.next_step is not None
            self.assertIn("HTTPS_PROXY", ctx_eof.exception.next_step)
            self.assertNotIn("SEG_SECRET", str(ctx_eof.exception))

            # (b) HLS segment double-wrapped SSLCertVerificationError -> cert verification error, NEVER proxy
            fake_fetcher.open_url.side_effect = urllib.error.URLError(
                ssl.SSLCertVerificationError(1, "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed")
            )
            with mock.patch.dict("os.environ", {}, clear=True), mock.patch.object(
                hls_downloader, "_resolve_vod_playlist", return_value=playlist
            ):
                with self.assertRaises(downloader.DownloadError) as ctx_cert:
                    downloader._download_variant_files(
                        fake_client, hls_variant, None, out_dir, "sc",
                        explicit_filename=None, allow_ffmpeg=False, max_media_bytes=1024 * 1024,
                        subprocess_runner=mock.Mock(), hls_engine="builtin",
                    )
            self.assertEqual(ctx_cert.exception.category, "timeout_or_network")
            self.assertIs(ctx_cert.exception.retryable, False)
            assert ctx_cert.exception.next_step is not None
            self.assertNotIn("HTTPS_PROXY", ctx_cert.exception.next_step)
            self.assertIn("do not disable TLS verification", ctx_cert.exception.next_step)

            # (c) HLS segment double-wrapped HTTPStatusError(429/503) -> HTTP category, NEVER proxy
            for status, want_cat in ((429, "rate_limited"), (503, "service_unavailable")):
                with self.subTest(hls_http_status=status):
                    fake_fetcher.open_url.side_effect = security.HTTPStatusError(
                        status, "https://cf-hls-media.sndcdn.com/seg0.m4s?Policy=SEG_SECRET", {}, b"busy"
                    )
                    with mock.patch.dict("os.environ", {}, clear=True), mock.patch.object(
                        hls_downloader, "_resolve_vod_playlist", return_value=playlist
                    ):
                        with self.assertRaises(downloader.DownloadError) as ctx_http:
                            downloader._download_variant_files(
                                fake_client, hls_variant, None, out_dir, "sc",
                                explicit_filename=None, allow_ffmpeg=False, max_media_bytes=1024 * 1024,
                                subprocess_runner=mock.Mock(), hls_engine="builtin",
                            )
                    self.assertEqual(ctx_http.exception.category, want_cat)
                    self.assertIs(ctx_http.exception.retryable, True)
                    self.assertNotIn("HTTPS_PROXY", str(ctx_http.exception.next_step or ""))

    def test_windows_wsa_network_errno_triggers_conditional_proxy_hint(self) -> None:
        cdn_urls = ["https://rr4---sn-test.googlevideo.com/videoplayback?sig=W"]
        wsa_enetunreach = 10051
        with mock.patch.object(downloader, "_NETWORK_ERRNOS", downloader._NETWORK_ERRNOS | {wsa_enetunreach}):
            dl_err = self._run_route_failure(
                urllib.error.URLError(OSError(wsa_enetunreach, "A socket operation was attempted to an unreachable network")),
                cdn_urls,
                env={},
                no_proxy=False,
            )
        self.assertEqual(dl_err.category, "timeout_or_network")
        self.assertIs(dl_err.retryable, True)
        assert dl_err.next_step is not None
        self.assertIn("HTTPS_PROXY", dl_err.next_step)


class AgentCliP2UxFixesTests(unittest.TestCase):
    """P2-1 (text URL summary), P2-2 (multi-hint CLI stderr), P2-3 (360p role), P2-5 (TikTok 403 ordering)."""

    def test_p2_1_and_p2_3_render_parse_text_hides_signed_query_and_refines_360p_progressive_role(self) -> None:
        signed_url = (
            "https://rr4---sn-test.googlevideo.com/videoplayback"
            "?expire=1799999999&itag=18&sig=SUPER_LONG_SIGNATURE_SECRET_1234567890"
        )
        raw_envelope = {
            "schema_version": "1.0",
            "code": "OK",
            "data": {
                "platform": "youtube",
                "content_id": "0e3GPea1Tyg",
                "title": "Multilang Demo",
                "items": [
                    {
                        "id": "yt-1",
                        "type": "video",
                        "state": "ready",
                        "default": {"variant_id": "v360-en", "url": signed_url},
                        "variants": [
                            {
                                "id": "v360-en",
                                "label": "360p (含音频)",
                                "state": "ready",
                                "metadata": {
                                    "width": 640,
                                    "height": 360,
                                    "has_audio": True,
                                    "audio_language": "en",
                                    "audio_language_role": "alternate",
                                    "extension": "mp4",
                                },
                                "delivery": {"kind": "file", "sources": [{"url": signed_url, "access": "direct"}]},
                            },
                            {
                                "id": "v360-es",
                                "label": "360p (含音频)",
                                "state": "ready",
                                "metadata": {
                                    "width": 640,
                                    "height": 360,
                                    "has_audio": True,
                                    "audio_language": "es",
                                    "audio_language_role": "alternate",
                                    "extension": "mp4",
                                },
                                "delivery": {"kind": "file", "sources": [{"url": signed_url, "access": "direct"}]},
                            },
                            {
                                "id": "a-en-main",
                                "label": "M4A 原声",
                                "state": "ready",
                                "metadata": {
                                    "mime_type": "audio/mp4",
                                    "extension": "m4a",
                                    "audio_language": "en-US",
                                    "audio_language_role": "main",
                                },
                                "delivery": {"kind": "file", "sources": [{"url": "https://rr4---sn-test.googlevideo.com/a?sig=S", "access": "direct"}]},
                            },
                            {
                                "id": "a-es-dub",
                                "label": "M4A 配音",
                                "state": "ready",
                                "metadata": {
                                    "mime_type": "audio/mp4",
                                    "extension": "m4a",
                                    "audio_language": "es",
                                    "audio_language_role": "alternate",
                                },
                                "delivery": {"kind": "file", "sources": [{"url": "https://rr4---sn-test.googlevideo.com/b?sig=S", "access": "direct"}]},
                            },
                        ],
                    }
                ],
            },
        }
        summary = api_client.summarize_parse_result(raw_envelope)

        # JSON summary MUST keep raw Unified-v1 fields untouched
        self.assertEqual(summary["items"][0]["default"]["url"], signed_url)
        v360_json = next(v for v in summary["items"][0]["variants"] if v["id"] == "v360-en")
        self.assertEqual(v360_json["audio_language_role"], "alternate")

        # Human text output MUST hide signed query string and omit ambiguous /alternate on matching-language progressive track
        txt = cli._render_parse_text(summary)
        self.assertIn("url=https://rr4---sn-test.googlevideo.com/videoplayback (signed; full URL in --format json)", txt)
        self.assertNotIn("SUPER_LONG_SIGNATURE_SECRET_1234567890", txt)
        self.assertNotIn("expire=1799999999", txt)
        self.assertIn("* v360-en (360p (含音频)) [file | audio:en | agent=direct_file]", txt)
        self.assertNotIn("v360-en (360p (含音频)) [file | audio:en/alternate", txt)
        # Different-language progressive track & standalone audio tracks retain explicit roles
        self.assertIn("* v360-es (360p (含音频)) [file | audio:es/alternate | agent=direct_file]", txt)
        self.assertIn("* a-en-main (M4A 原声) [file | audio:en-US/main | agent=direct_file]", txt)
        self.assertIn("* a-es-dub (M4A 配音) [file | audio:es/alternate | agent=direct_file]", txt)

    def test_p2_2_and_p2_5_cli_prints_all_bounded_hints_and_prioritizes_mv3_extension_for_tiktok_403(self) -> None:
        exc = api_client.DokiToolAPIError(
            403,
            "UPSTREAM_BLOCKED",
            "TikTok 当前触发访问验证，请稍后重试",
            retryable=True,
        )
        # Backend retryable=True stays honestly preserved, while Chrome MV3 extension step comes first
        self.assertIs(exc.guidance["retryable"], True)
        self.assertEqual(len(exc.guidance["next_steps"]), 2)
        self.assertIn("Chrome MV3 extension", exc.guidance["next_steps"][0])
        self.assertIn("Retry later", exc.guidance["next_steps"][1])

        # CLI prints BOTH hints to stderr without truncating step 2
        err_buf = io.StringIO()
        out_buf = io.StringIO()
        with mock.patch.object(api_client.DokiToolClient, "parse", side_effect=exc), mock.patch(
            "sys.stderr", err_buf
        ), mock.patch("sys.stdout", out_buf):
            rc = cli.main(["parse", "https://www.tiktok.com/@demo/video/123"])
        self.assertEqual(rc, 1)
        self.assertEqual(out_buf.getvalue(), "")
        hint_lines = [ln for ln in err_buf.getvalue().splitlines() if ln.startswith("hint: ")]
        self.assertEqual(len(hint_lines), 2)
        self.assertIn("Chrome MV3 extension", hint_lines[0])
        self.assertIn("Retry later", hint_lines[1])

        # MCP error envelope also exposes Chrome MV3 extension first and preserves retryable=True
        fake_client = mock.Mock()
        fake_client.parse.side_effect = exc
        fake_client._extra_secrets.return_value = ()
        srv = mcp_server.DokiToolMCPServer(fake_client, fetcher=mock.Mock())
        mcp_resp = srv.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://www.tiktok.com/@demo/video/123"}},
            }
        )
        assert mcp_resp is not None
        err_obj = mcp_resp["result"]["structuredContent"]["error"]
        self.assertIs(err_obj["retryable"], True)
        self.assertIn("Chrome MV3 extension", err_obj["next_steps"][0])
        self.assertIn("Retry later", err_obj["next_steps"][1])

        # Auth 401 prints BOTH auth hints, and _write_cli_hints deduplicates, bounds, and redacts secrets
        err_auth = io.StringIO()
        auth_exc = api_client.DokiToolAuthError(401, "INVALID_INPUT", "认证凭据无效", retryable=False)
        with mock.patch.object(api_client.DokiToolClient, "list_platforms", side_effect=auth_exc), mock.patch(
            "sys.stderr", err_auth
        ):
            rc_auth = cli.main(["platforms"])
        self.assertEqual(rc_auth, 3)
        auth_hints = [ln for ln in err_auth.getvalue().splitlines() if ln.startswith("hint: ")]
        self.assertEqual(len(auth_hints), 2)

        buf = io.StringIO()
        with mock.patch("sys.stderr", buf):
            cli._write_cli_hints([
                "Step 1 with https://cdn.test/a?sig=LEAK_ME",
                "Step 1 with https://cdn.test/a?sig=LEAK_ME",
                "Step 2 Bearer SECRETTOKEN123456",
                "Step 3",
                "Step 4",
                "Step 5 must be capped",
            ])
        written = buf.getvalue()
        self.assertNotIn("LEAK_ME", written)
        self.assertNotIn("SECRETTOKEN123456", written)
        self.assertNotIn("Step 5 must be capped", written)
        self.assertEqual(len(written.splitlines()), 4)

        # Bytes input must not be iterated byte-by-byte, and IPv6/port formatting stays valid
        buf_bytes = io.StringIO()
        with mock.patch("sys.stderr", buf_bytes):
            cli._write_cli_hints(b"raw-bytes")
        self.assertEqual(buf_bytes.getvalue(), "")
        self.assertEqual(
            cli._format_parse_url_summary("https://[2001:db8::1]:8443/v?sig=1"),
            "https://[2001:db8::1]:8443/v (signed; full URL in --format json)",
        )
        self.assertEqual(
            cli._format_parse_url_summary("https://cdn.example.test:80/clip.mp4"),
            "https://cdn.example.test:80/clip.mp4",
        )


if __name__ == "__main__":
    unittest.main()
