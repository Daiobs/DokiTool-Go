"""Offline unit tests for tools/dokitool-agent/security.py."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.parse

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import http_transport  # noqa: E402
import security  # noqa: E402


_PROXY_ENV_KEYS = (
    "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
)


def _clean_proxy_env(overrides: dict[str, str] | None = None) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in _PROXY_ENV_KEYS}
    if overrides:
        env.update(overrides)
    return env


def _fake_public_resolver(host: str, port: int, family: int = 0, socktype: int = 0):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]


def _make_private_resolver(ip_str: str):
    fam = socket.AF_INET6 if ":" in ip_str else socket.AF_INET

    def _resolver(host: str, port: int, family: int = 0, socktype: int = 0):
        return [(fam, socket.SOCK_STREAM, 6, "", (ip_str, port))]

    return _resolver


class _CookieAndRedirectHandler(BaseHTTPRequestHandler):
    recorded_cookies: list[str | None] = []
    recorded_referers: list[str | None] = []
    recorded_auths: list[str | None] = []
    recorded_hosts: list[str | None] = []

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def do_GET(self) -> None:  # noqa: N802
        self.__class__.recorded_cookies.append(self.headers.get("Cookie"))
        self.__class__.recorded_referers.append(self.headers.get("Referer"))
        self.__class__.recorded_auths.append(self.headers.get("Authorization"))
        self.__class__.recorded_hosts.append(self.headers.get("Host"))
        if self.path == "/redirect-hop2":
            port = self.server.server_address[1]
            self.send_response(302)
            self.send_header("Location", f"http://hop2.example.com:{port}/after-redirect")
            self.end_headers()
            return
        if self.path == "/set-cookie-redirect":
            self.send_response(302)
            self.send_header("Set-Cookie", "sid=secret-cookie-value; Path=/; HttpOnly")
            self.send_header("Location", "/after-redirect")
            self.end_headers()
            return
        if self.path == "/after-redirect":
            body = b"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n"
            self.send_response(200)
            self.send_header("Set-Cookie", "second=another-secret; Path=/")
            self.send_header("Content-Type", "text/vtt")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/redirect-to-loopback":
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:9/internal-secret")
            self.end_headers()
            return
        if self.path == "/oversize-cl":
            self.send_response(200)
            self.send_header("Content-Length", str(security.MAX_SUBTITLE_BYTES + 10))
            self.end_headers()
            return
        if self.path == "/oversize-stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            chunk = b"a" * 65536
            for _ in range(4):
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return
            return
        self.send_response(404)
        self.end_headers()


class SecurityTests(unittest.TestCase):
    def test_load_api_token_env_only_and_priority(self) -> None:
        api_tok = "A" * 40
        owner_tok = "B" * 40
        self.assertIsNone(security.load_api_token(required=False, env={}))
        with self.assertRaises(security.SecurityError):
            security.load_api_token(required=True, env={})
        self.assertEqual(
            security.load_api_token(env={"DOKITOOL_API_TOKEN": api_tok, "DOKITOOL_OWNER_TOKEN": owner_tok}),
            api_tok,
        )
        self.assertEqual(
            security.load_api_token(env={"DOKITOOL_OWNER_TOKEN": owner_tok}),
            owner_tok,
        )
        bad_secret = "too-short-secret-value"
        with self.assertRaises(security.SecurityError) as ctx:
            security.load_api_token(env={"DOKITOOL_API_TOKEN": bad_secret})
        self.assertNotIn(bad_secret, str(ctx.exception))

    def test_validate_api_base(self) -> None:
        self.assertEqual(security.validate_api_base("https://snap.dokitool.com/"), "https://snap.dokitool.com")
        self.assertEqual(security.validate_api_base("http://127.0.0.1:8080/"), "http://127.0.0.1:8080")
        self.assertEqual(security.validate_api_base("http://localhost:8080"), "http://localhost:8080")
        self.assertEqual(security.validate_api_base("http://[::1]:8080"), "http://[::1]:8080")
        for bad in (
            "http://snap.dokitool.com",
            "https://user:pass@snap.dokitool.com",
            "https://snap.dokitool.com?foo=1",
            "https://snap.dokitool.com#frag",
            "https://service.internal",
            "https://10.0.0.1",
            "https://169.254.169.254",
            "file:///etc/passwd",
        ):
            with self.subTest(api_base=bad):
                with self.assertRaises(security.SecurityError):
                    security.validate_api_base(bad)

    def test_ssrf_rejects_private_loopback_metadata_and_bad_schemes(self) -> None:
        forbidden_urls = [
            "http://127.0.0.1/sub.vtt", "https://127.0.0.2:443/sub.vtt",
            "http://[::1]/sub.vtt", "http://[::ffff:127.0.0.1]/sub.vtt",
            "http://10.0.0.1/sub.vtt", "https://172.16.0.1/sub.vtt", "https://192.168.1.5/sub.vtt",
            "http://169.254.169.254/latest/meta-data/", "http://[fe80::1]/sub.vtt",
            "http://[fec0::1]/sub.vtt", "http://[fc00::1]/sub.vtt", "http://[fd12:3456::1]/sub.vtt",
            "http://100.64.0.1/sub.vtt", "http://192.88.99.1/sub.vtt", "http://0.0.0.0/sub.vtt",
            "http://[::]/sub.vtt", "https://localhost/sub.vtt", "https://api.localhost/sub.vtt",
            "https://printer.local/sub.vtt", "https://metadata.google.internal/computeMetadata/v1/",
            "http://127.1/sub.vtt", "file:///etc/passwd", "ftp://example.com/sub.vtt",
            "data:text/plain;base64,SGVsbG8=", "https://user:secret@example.com/sub.vtt",
            "https://example.com/sub.vtt#frag",
        ]
        for url in forbidden_urls:
            with self.subTest(url=url):
                with self.assertRaises(security.SecurityError):
                    security.validate_remote_url(url, allow_loopback=False, resolver=_fake_public_resolver)

    def test_ssrf_rejects_dns_resolved_non_public_ips(self) -> None:
        for ip_str in ("127.0.0.1", "10.0.0.5", "169.254.169.254", "100.64.1.2", "192.88.99.1", "::1", "fc00::1", "fe80::1", "fec0::1"):
            with self.subTest(resolved_ip=ip_str):
                with self.assertRaises(security.SecurityError):
                    security.validate_remote_url(
                        "https://cdn.example.com/track.vtt",
                        allow_loopback=False,
                        resolver=_make_private_resolver(ip_str),
                    )
        parsed = security.validate_remote_url(
            "https://cdn.example.com/track.vtt",
            allow_loopback=False,
            resolver=_fake_public_resolver,
        )
        self.assertEqual(parsed.hostname, "cdn.example.com")

    def test_narrow_bilibili_referer_policy(self) -> None:
        bili_urls = [
            "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/video.m4s",
            "https://cn-sh-cm-01.bilivideo.cn/video.m4s",
            "https://i0.hdslb.com/bfs/archive/cover.jpg",
            "https://upos-hz-mirrorakam.akamaized.net/video.m4s",
            "https://bili-overseas.akamaized.net/video.m4s",
            "https://sub.bili.akamaized.net/video.m4s",
            "https://edge-node.akamaized.net/upgcxcode/99/88/audio.m4s",
            "https://edge-node.akamaized.net/mirror/upgcxcode/99/88/audio.m4s",
        ]
        for url in bili_urls:
            headers = security.build_media_headers(url, extra_headers={"Cookie": "bad=1", "Authorization": "Bearer X"})
            self.assertEqual(headers.get("Referer"), "https://www.bilibili.com/", msg=url)
            self.assertNotIn("Cookie", headers)
            self.assertNotIn("Authorization", headers)

        non_bili_urls = [
            "https://bilivideo.com/upgcxcode/apex.m4s",
            "https://bilivideo.cn/upgcxcode/apex.m4s",
            "https://hdslb.com/bfs/archive/apex.jpg",
            "https://akamaized.net/upgcxcode/apex.m4s",
            "https://vod-progressive.akamaized.net/vimeo/video.mp4",
            "https://www.youtube.com/api/timedtext?v=abc12345678&fmt=vtt",
            "https://evil-bilivideo.com/video.mp4",
            "https://video.twimg.com/ext_tw_video/1/pu/vid/a.mp4",
        ]
        for url in non_bili_urls:
            headers = security.build_media_headers(url)
            self.assertNotIn("Referer", headers, msg=url)

    def test_narrow_tiktok_referer_policy(self) -> None:
        import importlib.util
        batch_path = AGENT_DIR.parent.parent / "examples" / "agent_batch_download.py"
        spec = importlib.util.spec_from_file_location("agent_batch_download_tiktok_ref", batch_path)
        assert spec and spec.loader
        batch_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(batch_mod)

        tiktok_urls = [
            "https://v16-web-newkey.tiktokcdn.com/abc/video/tos/useast2a/1080.mp4",
            "https://v16m-default.tiktokcdn-us.com/abc/video/tos/useast5/1080.mp4?x-expires=1800000000",
            "https://v19-web-newkey.tiktokcdn-eu.com/abc/video/tos/no1a/720.mp4",
            "https://v16-cold.tiktokv.com/abc/video/tos/alisg/540.mp4",
            "https://p16-common-sign.tiktokcdn-us.com:443/tos-useast5/cover.jpeg",
        ]
        for url in tiktok_urls:
            self.assertTrue(security.is_tiktok_media_host(url), msg=url)
            headers = security.build_media_headers(
                url,
                extra_headers={"Cookie": "tt_chain_token=secret", "Authorization": "Bearer X", "Referer": "https://evil.example/"},
            )
            self.assertEqual(headers.get("Referer"), "https://www.tiktok.com/", msg=url)
            self.assertNotIn("Cookie", headers)
            self.assertNotIn("Authorization", headers)
            batch_headers = batch_mod.cdn_headers_for_url(url)
            self.assertEqual(batch_headers.get("Referer"), "https://www.tiktok.com/", msg=url)
            self.assertNotIn("Cookie", batch_headers)

        rejected_urls = [
            "http://v16-web-newkey.tiktokcdn.com/video/tos/1080.mp4",
            "https://v16-web-newkey.tiktokcdn.com:8443/video/tos/1080.mp4",
            "https://tiktokcdn.com/video/tos/1080.mp4",
            "https://tiktokv.com/video/tos/1080.mp4",
            "https://www.tiktok.com/aweme/v1/play/?video_id=123",
            "https://v16-webapp-prime.tiktok.com/video/tos/useast2a/1080.mp4",
            "https://evil-tiktokcdn.com/video.mp4",
            "https://tiktokcdn.com.evil.example/video.mp4",
            "https://..tiktokcdn.com/video.mp4",
            "https://_bad.tiktokcdn.com/video.mp4",
            "https://v16-web-newkey.tiktokcdn.com/video.mp4?tk=tt_chain_token",
            "https://v16-web-newkey.tiktokcdn.com/video.mp4?a=1;tk=tt_chain_token",
            "https://v16-web-newkey.tiktokcdn.com/video.mp4?TK=TT_CHAIN_TOKEN",
            "https://v16-web-newkey.tiktokcdn.com/video.mp4?%74%6b=tt%5fchain%5ftoken",
            "https://user:pass@v16-web-newkey.tiktokcdn.com/video.mp4",
            "https://v16-web-newkey.tiktokcdn.com:/video.mp4",
            "https://v16-web-newkey.tiktokcdn.com:0443/video.mp4",
            "https://v16-web-newkey.tiktokcdn.com../video.mp4",
            "https://v16-web-newkey.tiktokcdn.com/video.mp4#frag",
            "https://v16-web-newkey.tiktokcdn.com/video\\a.mp4",
            "https://v16-web-newkey.tiktokcdn.com/café.mp4",
            "https://v16-web-newkey.tiktokcdn.com/video.mp4\r\nX-Inject: 1",
        ]
        self.assertFalse(security.is_tiktok_media_host(None))  # type: ignore[arg-type]
        for url in rejected_urls:
            self.assertFalse(security.is_tiktok_media_host(url), msg=url)
            headers = security.build_media_headers(url)
            self.assertNotIn("Referer", headers, msg=url)
            batch_headers = batch_mod.cdn_headers_for_url(url)
            self.assertNotIn("Referer", batch_headers, msg=url)

    def test_narrow_weibo_referer_policy(self) -> None:
        import importlib.util
        batch_path = AGENT_DIR.parent.parent / "examples" / "agent_batch_download.py"
        spec = importlib.util.spec_from_file_location("agent_batch_download_weibo_ref", batch_path)
        assert spec and spec.loader
        batch_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(batch_mod)

        weibo_urls = [
            "https://f.video.weibocdn.com/o0/abc123.mp4?Expires=1800000000",
            "https://g.us.sinaimg.cn/o0/xyz789.mp4",
            "https://wx1.sinaimg.cn:443/large/cover.jpg",
            "https://f.video.weibocdn.com./o0/trailing-dot.mp4",
        ]
        for url in weibo_urls:
            self.assertTrue(security.is_weibo_media_host(url), msg=url)
            headers = security.build_media_headers(
                url,
                extra_headers={"Cookie": "SUB=secret", "Authorization": "Bearer X", "Referer": "https://evil.example/"},
            )
            self.assertEqual(headers.get("Referer"), "https://weibo.com/", msg=url)
            self.assertNotIn("Cookie", headers)
            self.assertNotIn("Authorization", headers)
            batch_headers = batch_mod.cdn_headers_for_url(url)
            self.assertEqual(batch_headers.get("Referer"), "https://weibo.com/", msg=url)
            self.assertNotIn("Cookie", batch_headers)

        rejected_urls = [
            "http://f.video.weibocdn.com/o0/cleartext.mp4",
            "http://wx1.sinaimg.cn/large/cleartext.jpg",
            "https://f.video.weibocdn.com:8443/o0/nonstandard-port.mp4",
            "https://f.video.weibocdn.com:0443/o0/leading-zero-port.mp4",
            "https://weibocdn.com/o0/apex.mp4",
            "https://sinaimg.cn/large/apex.jpg",
            "https://weibo.com/tv/show/1034:123",
            "https://www.weibo.com/123456/AbC",
            "https://evil-weibocdn.com/video.mp4",
            "https://weibocdn.com.evil.example/video.mp4",
            "https://sinaimg.cn.evil.example/cover.jpg",
            "https://..weibocdn.com/video.mp4",
            "https://_bad.weibocdn.com/video.mp4",
            "https://user:pass@f.video.weibocdn.com/video.mp4",
            "https://f.video.weibocdn.com:/video.mp4",
            "https://f.video.weibocdn.com/video.mp4#frag",
            "https://f.video.weibocdn.com/video\\a.mp4",
            "https://f.video.weibocdn.com/café.mp4",
            "https://f.video.weibocdn.com/video.mp4\r\nX-Inject: 1",
        ]
        self.assertFalse(security.is_weibo_media_host(None))  # type: ignore[arg-type]
        for url in rejected_urls:
            self.assertFalse(security.is_weibo_media_host(url), msg=url)
            headers = security.build_media_headers(url)
            self.assertNotIn("Referer", headers, msg=url)
            batch_headers = batch_mod.cdn_headers_for_url(url)
            self.assertNotIn("Referer", batch_headers, msg=url)

    def test_zero_cookie_and_redirect_revalidation_and_size_caps(self) -> None:
        _CookieAndRedirectHandler.recorded_cookies = []
        _CookieAndRedirectHandler.recorded_referers = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), _CookieAndRedirectHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            # 1) Real validator rejects direct loopback media fetch immediately.
            strict_fetcher = security.SafeHTTPFetcher(timeout=5.0)
            with self.assertRaises(security.SecurityError):
                strict_fetcher.fetch_bytes(f"http://127.0.0.1:{port}/after-redirect", max_bytes=1024)

            # 1b) Exact allowed_loopback_origin permits ONLY matching (scheme, host, port) and rejects other ports.
            pinned_local_fetcher = security.SafeHTTPFetcher(
                timeout=5.0,
                allowed_loopback_origin=("http", "127.0.0.1", port),
            )
            ok_local = pinned_local_fetcher.fetch_bytes(f"http://127.0.0.1:{port}/after-redirect", max_bytes=1024)
            self.assertEqual(ok_local.status, 200)
            other_port = port + 1 if port < 65535 else port - 1
            with self.assertRaises(security.SecurityError):
                pinned_local_fetcher.fetch_bytes(f"http://127.0.0.1:{other_port}/after-redirect", max_bytes=1024)

            # 2) Redirect-to-loopback test: allow ONLY hop 1 synthetic host, then enforce real validator on hop 2.
            base = f"http://127.0.0.1:{port}"
            calls = {"n": 0}

            def _allow_hop1_only(url: str, **kwargs):
                calls["n"] += 1
                if calls["n"] == 1:
                    return urllib.parse.urlsplit(url)
                return security.validate_remote_url(url, allow_loopback=False, resolver=_fake_public_resolver)

            hop_fetcher = security.SafeHTTPFetcher(timeout=5.0, url_validator=_allow_hop1_only)
            with self.assertRaises(security.SecurityError):
                hop_fetcher.fetch_bytes(f"{base}/redirect-to-loopback", max_bytes=4096)
            self.assertEqual(calls["n"], 2)

            # 3) Zero-Cookie test across redirect + second request against same local server.
            local_fetcher = security.SafeHTTPFetcher(
                timeout=5.0,
                url_validator=lambda u, **kw: urllib.parse.urlsplit(u),
            )
            resp1 = local_fetcher.fetch_bytes(f"{base}/set-cookie-redirect", max_bytes=4096)
            self.assertEqual(resp1.status, 200)
            self.assertIn(b"WEBVTT", resp1.body)
            resp2 = local_fetcher.fetch_bytes(f"{base}/after-redirect", max_bytes=4096)
            self.assertEqual(resp2.status, 200)
            self.assertTrue(len(_CookieAndRedirectHandler.recorded_cookies) >= 3)
            self.assertTrue(all(c is None for c in _CookieAndRedirectHandler.recorded_cookies))

            # 3b) Defense-in-depth: Authorization stripped on redirect hops even if media_mode=False.
            _CookieAndRedirectHandler.recorded_auths = []
            local_fetcher.fetch_bytes(
                f"{base}/set-cookie-redirect", max_bytes=4096,
                headers={"Authorization": "Bearer TestHeaderToken"},
                allow_redirects=True, media_mode=False,
            )
            self.assertEqual(_CookieAndRedirectHandler.recorded_auths, ["Bearer TestHeaderToken", None])

            # 4) Size cap enforcement (Content-Length and streaming body).
            with self.assertRaises(security.SizeLimitExceededError):
                local_fetcher.fetch_bytes(f"{base}/oversize-cl", max_bytes=security.MAX_SUBTITLE_BYTES)
            with self.assertRaises(security.SizeLimitExceededError):
                local_fetcher.fetch_bytes(f"{base}/oversize-stream", max_bytes=100 * 1024)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_output_root_path_and_symlink_jail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            out_dir = tmp_path / "out"
            out_dir.mkdir()
            outside = tmp_path / "outside.txt"
            outside.write_text("secret", encoding="utf-8")

            good = security.resolve_jailed_path(out_dir, "video_1.mp4")
            self.assertEqual(good, out_dir / "video_1.mp4")

            for bad_name in (
                "../outside.txt", "/etc/passwd", "sub/file.mp4", "..", ".", "a\\b.mp4", "",
                "bad\nname.mp4", "bad\rname.mp4", "bad\x7f.mp4",
                "video.mp4:stream", "C:drive.mp4", "trailing.", "trailing ",
                "CON.mp4", "NUL.txt", "COM1.vtt", "lpt9.mkv",
            ):
                with self.subTest(bad_name=bad_name):
                    with self.assertRaises(security.SecurityError):
                        security.resolve_jailed_path(out_dir, bad_name)

            # Leaf symlink escaping outside output_dir
            leaf_link = out_dir / "escape.mp4"
            leaf_link.symlink_to(outside)
            with self.assertRaises(security.SecurityError):
                security.resolve_jailed_path(out_dir, "escape.mp4")

            # Directory symlink escaping outside output_dir
            dir_link = out_dir / "dir_escape"
            dir_link.symlink_to(tmp_path)
            with self.assertRaises(security.SecurityError):
                security.resolve_jailed_path(out_dir, "dir_escape/outside.txt", allow_subdirs=True)

            # Output dir itself as symlink (even broken) is rejected
            broken_out = tmp_path / "broken_out"
            broken_out.symlink_to(tmp_path / "does_not_exist")
            with self.assertRaises(security.SecurityError):
                security.validate_output_dir(broken_out, create=True)

    def test_redact_sensitive_strips_tokens_and_signed_queries(self) -> None:
        secret = "SecretTokenValue1234567890ABCDEFGHIJ"
        with mock.patch.dict("os.environ", {"DOKITOOL_API_TOKEN": secret}, clear=False):
            raw = (
                f"Failed Authorization: Bearer {secret} fetching "
                "https://user:supersecret@cdn.example.com/video.mp4?sig=deadbeef&expires=1700000000"
            )
            cleaned = security.redact_sensitive(raw)
        self.assertNotIn(secret, cleaned)
        self.assertNotIn("deadbeef", cleaned)
        self.assertNotIn("supersecret", cleaned)
        self.assertIn("https://[REDACTED]@cdn.example.com/video.mp4?[REDACTED]", cleaned)
        self.assertIn("Bearer [REDACTED]", cleaned)

    def test_direct_ip_pinning_blocks_dns_rebinding_preserves_host_sni_and_no_proxy(self) -> None:
        _CookieAndRedirectHandler.recorded_hosts = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), _CookieAndRedirectHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            # 1) DNS flips from public IP on call 1 to 127.0.0.1 on call 2; transport must dial call-1 IP only.
            rebind_calls = {"n": 0}

            def _rebinding_resolver(host: str, p: int, family: int = 0, socktype: int = 0):
                rebind_calls["n"] += 1
                if host == "hop2.example.com":
                    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("1.1.1.1", p))]
                ip = "93.184.216.34" if rebind_calls["n"] == 1 else "127.0.0.1"
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, p))]

            dialed: list[tuple[str, int]] = []
            real_connect = http_transport._connect_pinned_ip

            def _intercept_dial(ip_str: str, p: int, timeout, source_address=None):
                dialed.append((ip_str, p))
                return real_connect("127.0.0.1", port, timeout, source_address)

            # Also set HTTP_PROXY in a clean env to prove --no-proxy bypasses env proxy and enforces IP pinning.
            clean_env = _clean_proxy_env({"HTTP_PROXY": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9"})
            with mock.patch.dict("os.environ", clean_env, clear=True), \
                 mock.patch.object(http_transport, "_connect_pinned_ip", side_effect=_intercept_dial), \
                 mock.patch("socket.getaddrinfo", side_effect=AssertionError("connect must not re-query DNS")):
                self.assertTrue(http_transport.has_env_proxy_for("http", "rebind.example.com", port))
                fetcher = http_transport.SafeHTTPFetcher(
                    timeout=5.0, no_proxy=True, resolver=_rebinding_resolver,
                    allowed_media_ports=frozenset({80, 443, port}),
                )
                resp = fetcher.fetch_bytes(f"http://rebind.example.com:{port}/redirect-hop2", max_bytes=4096)
            self.assertEqual(resp.status, 200)
            self.assertEqual(dialed, [("93.184.216.34", port), ("1.1.1.1", port)])
            self.assertEqual(_CookieAndRedirectHandler.recorded_hosts, [f"rebind.example.com:{port}", f"hop2.example.com:{port}"])

            # 2) HTTPS pinned connection dials validated numeric IP while preserving original SNI server_hostname.
            fake_ctx, fake_sock, fake_tls = mock.MagicMock(), mock.MagicMock(), mock.MagicMock()
            fake_ctx.wrap_socket.return_value = fake_tls
            with mock.patch.object(http_transport, "_connect_pinned_ip", return_value=fake_sock) as mock_dial:
                conn = http_transport._PinnedHTTPSConnection("sni.example.com", 443, context=fake_ctx, pinned_ips=("93.184.216.34",))
                conn.connect()
            mock_dial.assert_called_once_with("93.184.216.34", 443, conn.timeout, conn.source_address)
            fake_ctx.wrap_socket.assert_called_once_with(fake_sock, server_hostname="sni.example.com")
            self.assertIs(conn.sock, fake_tls)

            # 3) Loopback localhost API fetch resolves and pins loopback numeric IP without re-querying DNS at connect.
            lb_dialed: list[tuple[str, int]] = []
            with mock.patch.object(http_transport, "_connect_pinned_ip", side_effect=lambda ip, p, t, s=None: (lb_dialed.append((ip, p)), real_connect(ip, p, t, s))[1]), \
                 mock.patch("socket.getaddrinfo", side_effect=AssertionError("localhost connect must use pinned IP")):
                lb_fetcher = http_transport.SafeHTTPFetcher(timeout=5.0, resolver=_make_private_resolver("127.0.0.1"))
                lb_resp = lb_fetcher.fetch_bytes(f"http://localhost:{port}/after-redirect", max_bytes=4096, allow_loopback=True, media_mode=False)
            self.assertEqual(lb_resp.status, 200)
            self.assertEqual(lb_dialed, [("127.0.0.1", port)])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_proxy_env_case_isolation_and_localhost_pinning_validation(self) -> None:
        # R66-02: uppercase/lowercase proxy overrides and NO_PROXY matching under isolated env.
        with mock.patch.dict("os.environ", _clean_proxy_env({"HTTP_PROXY": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9", "http_proxy": ""}), clear=True):
            self.assertFalse(http_transport.has_env_proxy_for("http", "rebind.example.com", 80))
            self.assertTrue(http_transport.has_env_proxy_for("https", "rebind.example.com", 443))
        with mock.patch.dict("os.environ", _clean_proxy_env({"HTTP_PROXY": "http://127.0.0.1:9", "NO_PROXY": ".example.com"}), clear=True):
            self.assertFalse(http_transport.has_env_proxy_for("http", "rebind.example.com", 80))
            self.assertTrue(http_transport.has_env_proxy_for("http", "cdn.other.org", 80))
        with mock.patch.dict("os.environ", _clean_proxy_env({"http_proxy": "http://127.0.0.1:9", "no_proxy": "other.org"}), clear=True):
            self.assertTrue(http_transport.has_env_proxy_for("http", "rebind.example.com", 80))
            self.assertFalse(http_transport.has_env_proxy_for("http", "cdn.other.org", 80))
        # R66-03: localhost / *.localhost loopback pinning and fail-closed on non-loopback /etc/hosts override.
        self.assertEqual(security.validate_and_resolve_remote_url("http://127.0.0.1:8080/x", allow_loopback=True)[1], ("127.0.0.1",))
        self.assertEqual(security.validate_and_resolve_remote_url("http://[::1]:8080/x", allow_loopback=True)[1], ("::1",))
        self.assertEqual(security.validate_and_resolve_remote_url("http://localhost:8080/x", allow_loopback=True, resolve_dns=False)[1], ("127.0.0.1", "::1"))
        self.assertEqual(security.validate_and_resolve_remote_url("http://api.localhost:8080/x", allow_loopback=True, resolve_dns=False)[1], ("127.0.0.1", "::1"))
        multi_lb = lambda h, p, f=0, s=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", p)), (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", p)), (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", p))]
        self.assertEqual(security.validate_and_resolve_remote_url("http://localhost:8080/x", allow_loopback=True, resolver=multi_lb)[1], ("127.0.0.1", "::1"))
        for bad_ip in ("93.184.216.34", "10.0.0.1", "169.254.169.254"):
            with self.assertRaises(security.SecurityError):
                security.validate_and_resolve_remote_url("http://localhost:8080/x", allow_loopback=True, resolver=_make_private_resolver(bad_ip))

    def test_nv13_env_only_proxy_standard_ports_and_https_downgrade_protection(self) -> None:
        # 1) OS-level proxies must NEVER override empty process env proxies (IP pinning preserved).
        with mock.patch.dict("os.environ", _clean_proxy_env(), clear=True), \
             mock.patch("urllib.request.getproxies", return_value={"https": "http://os-proxy.internal:8080"}):
            self.assertFalse(http_transport.has_env_proxy_for("https", "cdn.example.com", 443))
            opener = http_transport.build_safe_opener(bypass_proxy=False, pinned_ips=("93.184.216.34",))
            proxy_handlers = [h for h in opener.handlers if isinstance(h, http_transport.urllib.request.ProxyHandler)]
            self.assertTrue(all(h.proxies == {} for h in proxy_handlers))

        # 2) Non-standard remote ports are rejected by default in media_mode.
        strict_fetcher = http_transport.SafeHTTPFetcher(timeout=5.0, resolver=_fake_public_resolver)
        with self.assertRaises(security.SecurityError):
            strict_fetcher.fetch_bytes("https://cdn.example.com:8443/track.vtt", max_bytes=1024)
        with self.assertRaises(security.SecurityError):
            strict_fetcher.fetch_bytes("http://cdn.example.com:6379/", max_bytes=1024)

        # 3) HTTPS -> HTTP redirect downgrade is rejected.
        import io
        def _fake_downgrade_opener(_bypass: bool):
            class _DowngradeOpener:
                def open(self, req, timeout=None):
                    raise http_transport.urllib.error.HTTPError(
                        req.full_url, 302, "Found", {"Location": "http://cdn.example.com/plain.vtt"}, io.BytesIO(b"")
                    )
            return _DowngradeOpener()

        dg_fetcher = http_transport.SafeHTTPFetcher(
            timeout=5.0, resolver=_fake_public_resolver, opener_factory=_fake_downgrade_opener,
        )
        with self.assertRaises(security.SecurityError) as ctx:
            dg_fetcher.fetch_bytes("https://cdn.example.com/start.vtt", max_bytes=1024)
        self.assertIn("downgrade", str(ctx.exception).lower())

    def test_nv14_batch_example_anti_ssrf_and_strict_extension_allowlist(self) -> None:
        import importlib.util
        batch_path = AGENT_DIR.parent.parent / "examples" / "agent_batch_download.py"
        spec = importlib.util.spec_from_file_location("agent_batch_download_sec", batch_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        # Rejects non-media executable extensions in API metadata
        for bad_ext in ("exe", "sh", "bat", "ps1", "html"):
            self.assertIsNone(mod.infer_extension_from_result({"extension": bad_ext}, "", ""))
            self.assertIsNone(mod.infer_extension_from_result({"container": bad_ext}, "", ""))
        self.assertEqual(mod.infer_extension_from_result({"extension": "mp4"}, "", ""), "mp4")

        # Blocks loopback/private/metadata/file/non-standard port media URLs in production mode
        for bad_url in (
            "http://127.0.0.1:8080/secret",
            "http://169.254.169.254/latest/meta-data/",
            "https://10.0.0.1/video.mp4",
            "file:///etc/passwd",
            "https://cdn.example.com:8443/video.mp4",
        ):
            with self.assertRaises(ValueError, msg=bad_url):
                mod.validate_remote_url_and_pin(bad_url)

        # Rejects remote HTTP or userinfo in --api-base
        with self.assertRaises(ValueError):
            mod.validate_api_base("http://snap.dokitool.com")
        with self.assertRaises(ValueError):
            mod.validate_api_base("https://user:pass@snap.dokitool.com")

        # Redacts query strings and tokens in error records
        scrubbed = mod.redact_sensitive("failed https://cdn.example.com/a.mp4?sig=SECRET123 Bearer AbCdEf123456")
        self.assertNotIn("SECRET123", scrubbed)
        self.assertNotIn("AbCdEf123456", scrubbed)

    def test_opt_in_proxy_skips_local_dns_while_preserving_protocol_ssrf_and_rejecting_socks(self) -> None:
        import io

        class _RecordingProxyOpener:
            def __init__(self, proxy_map):
                self.proxy_map = proxy_map
                self.calls = []

            def open(self, req, timeout=None):
                self.calls.append((req.get_method(), req.full_url, req.data, dict(req.header_items())))
                resp = io.BytesIO(b'{"ok":true}')
                resp.status = 200
                resp.headers = {"Content-Type": "application/json", "Content-Length": "11"}
                return resp

        # 1) Opt-in HTTP proxy (including HTTP-form ALL_PROXY) succeeds in no-direct-DNS / Fake-IP
        # environments without calling local socket.getaddrinfo.
        for env_case, expected_proxy in (
            ({"HTTPS_PROXY": "http://127.0.0.1:8080"}, "http://127.0.0.1:8080"),
            ({"ALL_PROXY": "http://127.0.0.1:8080"}, "http://127.0.0.1:8080"),
            ({"HTTPS_PROXY": "http://127.0.0.1:8080", "ALL_PROXY": "socks5://127.0.0.1:1080"}, "http://127.0.0.1:8080"),
        ):
            recorded: list[_RecordingProxyOpener] = []

            def _fake_build_opener(*, bypass_proxy, pinned_ips=(), ssl_context=None, proxy_map=None):
                self.assertFalse(bypass_proxy)
                self.assertEqual(pinned_ips, ())
                self.assertEqual(proxy_map, {"https": expected_proxy})
                op = _RecordingProxyOpener(proxy_map)
                recorded.append(op)
                return op

            with mock.patch.dict("os.environ", _clean_proxy_env(env_case), clear=True), \
                 mock.patch("socket.getaddrinfo", side_effect=OSError("no direct DNS in sandbox")), \
                 mock.patch.object(http_transport, "build_safe_opener", side_effect=_fake_build_opener):
                fetcher = http_transport.SafeHTTPFetcher(timeout=5.0)
                resp = fetcher.fetch_bytes("https://www.youtube.com/sw.js_data", max_bytes=4096, media_mode=False, enforce_standard_ports=True)
            self.assertEqual(resp.status, 200)
            self.assertEqual(len(recorded), 1)
            self.assertEqual(recorded[0].calls[0][1], "https://www.youtube.com/sw.js_data")

        # 2) Even when opt-in HTTP proxy is active, ALL protocol-level anti-SSRF / anti-open-proxy
        # checks still fail closed BEFORE touching the proxy.
        with mock.patch.dict("os.environ", _clean_proxy_env({"HTTP_PROXY": "http://127.0.0.1:8080", "HTTPS_PROXY": "http://127.0.0.1:8080"}), clear=True), \
             mock.patch.object(http_transport, "build_safe_opener", side_effect=AssertionError("blocked SSRF must not reach proxy")):
            fetcher = http_transport.SafeHTTPFetcher(timeout=5.0)
            for forbidden in (
                "http://127.0.0.1/admin",
                "http://169.254.169.254/latest/meta-data/",
                "https://10.0.0.1/secret",
                "https://198.18.0.1/fake-ip-literal",
                "https://db.internal/secret",
                "https://redis/secret",
                "https://cdn.example.com:6379/",
                "file:///etc/passwd",
            ):
                with self.assertRaises(security.SecurityError, msg=forbidden):
                    fetcher.fetch_bytes(forbidden, max_bytes=1024, media_mode=True)

        # 3) Unsupported proxy schemes (socks5://, socks5h://, https://) fail closed with actionable
        # credential-free SecurityError when active; explicit --no-proxy or NO_PROXY bypasses them.
        with mock.patch.dict("os.environ", _clean_proxy_env({"HTTPS_PROXY": "socks5://alice:SuperSecret99@127.0.0.1:1080"}), clear=True):
            fetcher = http_transport.SafeHTTPFetcher(timeout=5.0)
            with self.assertRaises(security.SecurityError) as ctx:
                fetcher.fetch_bytes("https://www.youtube.com/sw.js_data", max_bytes=1024, media_mode=False)
            msg = str(ctx.exception)
            self.assertIn("socks5://", msg)
            self.assertIn("HTTPS_PROXY", msg)
            self.assertNotIn("SuperSecret99", msg)
            self.assertNotIn("alice", msg)

        with mock.patch.dict("os.environ", _clean_proxy_env({"ALL_PROXY": "socks5h://127.0.0.1:1080", "http_proxy": ""}), clear=True):
            # Lowercase http_proxy="" explicitly disables HTTP proxy (does not fall back to ALL_PROXY)
            self.assertIsNone(http_transport.resolve_env_proxy_for("http", "cdn.example.com", 80))
            with self.assertRaises(security.SecurityError) as ctx_all:
                http_transport.resolve_env_proxy_for("https", "www.youtube.com", 443)
            self.assertIn("ALL_PROXY", str(ctx_all.exception))

        # NO_PROXY bypasses unsupported scheme for matched host cleanly
        with mock.patch.dict("os.environ", _clean_proxy_env({"HTTPS_PROXY": "socks5://127.0.0.1:1080", "NO_PROXY": "www.youtube.com"}), clear=True):
            self.assertIsNone(http_transport.resolve_env_proxy_for("https", "www.youtube.com", 443))

    def test_post_hop_validator_and_return_redirect_on_direct_and_opener_paths(self) -> None:
        import io
        from http.server import BaseHTTPRequestHandler

        seen_posts: list[tuple[str, bytes, str]] = []

        class _PostAnd302Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0") or "0")
                raw = self.rfile.read(length) if length > 0 else b""
                seen_posts.append((self.path, raw, self.headers.get("Cookie", "")))
                payload = b'{"posted":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self) -> None:
                if self.path == "/play302":
                    self.send_response(302)
                    self.send_header("Location", "https://v19-webapp.tiktokcdn.com/video.mp4")
                    self.send_header("Content-Length", "999999")
                    self.end_headers()
                    return
                if self.path == "/bad-hop":
                    self.send_response(302)
                    self.send_header("Location", "https://evil.example.org/steal")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

        server = ThreadingHTTPServer(("127.0.0.1", 0), _PostAnd302Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            with mock.patch.dict("os.environ", _clean_proxy_env(), clear=True):
                fetcher = http_transport.SafeHTTPFetcher(
                    timeout=5.0,
                    resolver=_make_private_resolver("127.0.0.1"),
                )
                # 1) POST with direct IP-pinned connection strips Cookie and rejects allow_redirects=True
                with self.assertRaises(security.SecurityError):
                    fetcher.fetch_bytes(
                        f"http://127.0.0.1:{port}/echo",
                        max_bytes=1024,
                        method="POST",
                        body=b"{}",
                        allow_loopback=True,
                        allow_redirects=True,
                        media_mode=False,
                    )
                post_resp = fetcher.fetch_bytes(
                    f"http://127.0.0.1:{port}/echo",
                    max_bytes=1024,
                    method="POST",
                    body=b'{"videoId":"abc"}',
                    headers={"Content-Type": "application/json", "Cookie": "SID=should_strip"},
                    allow_loopback=True,
                    allow_redirects=False,
                    media_mode=False,
                )
                self.assertEqual(post_resp.status, 200)
                self.assertEqual(post_resp.body, b'{"posted":true}')
                self.assertEqual(seen_posts, [("/echo", b'{"videoId":"abc"}', "")])

                # 2) return_redirect=True returns 302 Location immediately without reading declared 999999-byte body
                redir = fetcher.fetch_bytes(
                    f"http://127.0.0.1:{port}/play302",
                    max_bytes=64,
                    allow_loopback=True,
                    allow_redirects=False,
                    media_mode=False,
                    return_redirect=True,
                )
                self.assertEqual(redir.status, 302)
                self.assertEqual(redir.body, b"")
                self.assertEqual(redir.headers.get("location"), "https://v19-webapp.tiktokcdn.com/video.mp4")

                # 3) hop_validator blocks disallowed redirect targets BEFORE dialing the next hop
                def _allow_only_local(u: str, hop_idx: int) -> None:
                    if hop_idx > 0 and "evil.example.org" in u:
                        raise security.SecurityError("disallowed redirect host")

                with self.assertRaises(security.SecurityError) as hop_ctx:
                    fetcher.fetch_bytes(
                        f"http://127.0.0.1:{port}/bad-hop",
                        max_bytes=1024,
                        allow_loopback=True,
                        allow_redirects=True,
                        media_mode=False,
                        hop_validator=_allow_only_local,
                    )
                self.assertIn("disallowed redirect host", str(hop_ctx.exception))

                # 4) return_redirect=True also works via urllib opener path (proxied / custom opener)
                def _fake_302_opener(_bypass: bool):
                    class _Op:
                        def open(self, req, timeout=None):
                            raise http_transport.urllib.error.HTTPError(
                                req.full_url, 302, "Found", {"Location": "https://v16.tiktokcdn.com/x.mp4"}, io.BytesIO(b"ignored")
                            )
                    return _Op()

                op_fetcher = http_transport.SafeHTTPFetcher(
                    timeout=5.0, resolver=_fake_public_resolver, opener_factory=_fake_302_opener
                )
                op_redir = op_fetcher.fetch_bytes(
                    "https://www.tiktok.com/aweme/v1/play/?video_id=abc",
                    max_bytes=64,
                    allow_redirects=False,
                    media_mode=False,
                    return_redirect=True,
                )
                self.assertEqual(op_redir.status, 302)
                self.assertEqual(op_redir.body, b"")
                self.assertEqual(op_redir.headers.get("location"), "https://v16.tiktokcdn.com/x.mp4")

                # 5) P2-205-3: open_url(..., return_redirect=True) _EmptyResponse supports context manager protocol
                empty_resp, _ = op_fetcher.open_url(
                    "https://www.tiktok.com/aweme/v1/play/?video_id=abc",
                    allow_redirects=False,
                    media_mode=False,
                    return_redirect=True,
                )
                with empty_resp as cm_resp:
                    self.assertEqual(cm_resp.status, 302)
                    self.assertEqual(cm_resp.read(), b"")
                    self.assertEqual(cm_resp.read1(), b"")
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_p0_real_proxy_handler_never_bypasses_ssrf_and_p1_malformed_proxy_redaction(self) -> None:
        import traceback
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        recorded_proxy_reqs: list[tuple[str, str, str, str]] = []

        class _LoopbackProxyHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                recorded_proxy_reqs.append((
                    "GET",
                    self.path,
                    self.headers.get("Host", ""),
                    self.headers.get("Proxy-Authorization", ""),
                ))
                payload = b"via-real-loopback-proxy"
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_CONNECT(self) -> None:
                recorded_proxy_reqs.append((
                    "CONNECT",
                    self.path,
                    self.headers.get("Host", ""),
                    self.headers.get("Proxy-Authorization", ""),
                ))
                self.send_response(502, "Recorded Connect Tunnel")
                self.send_header("Content-Length", "0")
                self.end_headers()

        proxy_srv = ThreadingHTTPServer(("127.0.0.1", 0), _LoopbackProxyHandler)
        proxy_port = proxy_srv.server_address[1]
        proxy_thread = threading.Thread(target=proxy_srv.serve_forever, daemon=True)
        proxy_thread.start()
        try:
            # 1) P0-205-1 Scenario A: REQUEST_METHOD set + HTTP_PROXY (NOT mocking build_safe_opener!):
            #    Real opener MUST connect to our loopback proxy and NEVER consult stdlib proxy_bypass / OS sysconf.
            with mock.patch.dict(
                "os.environ",
                _clean_proxy_env({
                    "HTTP_PROXY": f"http://127.0.0.1:{proxy_port}",
                    "REQUEST_METHOD": "GET",
                }),
                clear=True,
            ), mock.patch("urllib.request.proxy_bypass", return_value=True):
                fetcher = http_transport.SafeHTTPFetcher(timeout=5.0)
                resp = fetcher.fetch_bytes("http://example.com/proxy-check", max_bytes=1024, media_mode=False)
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.body, b"via-real-loopback-proxy")
            self.assertEqual(len(recorded_proxy_reqs), 1)
            self.assertEqual(recorded_proxy_reqs[0][0], "GET")
            self.assertEqual(recorded_proxy_reqs[0][1], "http://example.com/proxy-check")

            # 2) P0-205-1 Scenario B: Authenticated HTTPS_PROXY + REQUEST_METHOD=GET sends CONNECT with
            #    Basic Proxy-Authorization to real loopback proxy, never falling back to direct dial.
            recorded_proxy_reqs.clear()
            with mock.patch.dict(
                "os.environ",
                _clean_proxy_env({
                    "HTTPS_PROXY": f"http://alice:SecretPass@127.0.0.1:{proxy_port}",
                    "REQUEST_METHOD": "GET",
                }),
                clear=True,
            ), mock.patch("urllib.request.proxy_bypass", return_value=True):
                fetcher = http_transport.SafeHTTPFetcher(timeout=5.0)
                with self.assertRaises(http_transport.urllib.error.URLError):
                    fetcher.fetch_bytes("https://example.com/tunnel-check", max_bytes=1024, media_mode=False)
            self.assertEqual(len(recorded_proxy_reqs), 1)
            self.assertEqual(recorded_proxy_reqs[0][0], "CONNECT")
            self.assertEqual(recorded_proxy_reqs[0][1], "example.com:443")
            self.assertEqual(recorded_proxy_reqs[0][3], "Basic YWxpY2U6U2VjcmV0UGFzcw==")

            # 3) P0-205-1 Scenario C: NO_PROXY trailing dot ("ssrf.example.com.") and leading-zero port
            #    ("ssrf.example.com:0443") MUST be treated identically as bypassed -> run local DNS anti-SSRF
            #    and fail closed on private/metadata IPs instead of unpinned direct connections.
            for no_proxy_val, target_url in (
                ("ssrf.example.com.", "https://ssrf.example.com./latest/meta-data/"),
                ("ssrf.example.com:0443", "https://ssrf.example.com/latest/meta-data/"),
            ):
                recorded_proxy_reqs.clear()
                with mock.patch.dict(
                    "os.environ",
                    _clean_proxy_env({
                        "HTTPS_PROXY": f"http://127.0.0.1:{proxy_port}",
                        "NO_PROXY": no_proxy_val,
                    }),
                    clear=True,
                ):
                    fetcher = http_transport.SafeHTTPFetcher(
                        timeout=5.0,
                        resolver=_make_private_resolver("169.254.169.254"),
                    )
                    with self.assertRaises(security.SecurityError, msg=no_proxy_val):
                        fetcher.fetch_bytes(target_url, max_bytes=1024, media_mode=False)
                self.assertEqual(recorded_proxy_reqs, [])

            # 4) P0-205-1 Layer 2 fail-closed defense: explicit proxy_map missing target scheme MUST refuse
            #    unpinned direct connection with SecurityError.
            opener = http_transport.build_safe_opener(
                bypass_proxy=False,
                proxy_map={"http": f"http://127.0.0.1:{proxy_port}"},
            )
            with self.assertRaises(security.SecurityError):
                opener.open(http_transport.urllib.request.Request("https://example.com/must-refuse"), timeout=2.0)
        finally:
            proxy_srv.shutdown()
            proxy_srv.server_close()
            proxy_thread.join(timeout=2.0)

        # 5) P1-205-1: Malformed proxy URLs (missing @host credentials & malformed IPv6 brackets)
        #    MUST raise credential-free SecurityError with __cause__ suppressed (never raw ValueError).
        for bad_cred_proxy in ("http://alice:SuperSecret99", "alice:SuperSecret99"):
            with self.assertRaises(security.SecurityError) as ctx:
                http_transport._validate_proxy_url(bad_cred_proxy, env_var="HTTPS_PROXY")
            self.assertIsNone(ctx.exception.__cause__)
            tb_text = "".join(traceback.format_exception(type(ctx.exception), ctx.exception, ctx.exception.__traceback__))
            self.assertNotIn("SuperSecret99", str(ctx.exception))
            self.assertNotIn("SuperSecret99", tb_text)

        for bad_ipv6_proxy in ("http://[invalid", "[bad", "socks5://[invalid"):
            with self.assertRaises(security.SecurityError) as ctx_v6:
                http_transport._validate_proxy_url(bad_ipv6_proxy, env_var="HTTPS_PROXY")
            self.assertIsNone(ctx_v6.exception.__cause__)
            with mock.patch.dict("os.environ", _clean_proxy_env({"HTTPS_PROXY": bad_ipv6_proxy}), clear=True):
                self.assertEqual(http_transport._get_env_proxies(), {})

        # 6) P2-205-2: Deterministic env-only NO_PROXY matching (wildcards, CIDR, whitespace, *, default port, IPv6, env=)
        custom_env = {
            "HTTPS_PROXY": "http://127.0.0.1:7890",
            "HTTP_PROXY": "http://127.0.0.1:7890",
            "NO_PROXY": " *.sub.example.com , 10.0.0.0/8 , 2001:db8::/32 , portonly.test:443 , ::1 ",
        }
        self.assertTrue(http_transport._is_proxy_bypassed("a.sub.example.com", 443, env=custom_env))
        self.assertFalse(http_transport._is_proxy_bypassed("sub.example.com", 443, env=custom_env))
        self.assertTrue(http_transport._is_proxy_bypassed("10.2.3.4", 80, env=custom_env))
        self.assertTrue(http_transport._is_proxy_bypassed("2001:db8::42", 443, env=custom_env))
        self.assertTrue(http_transport._is_proxy_bypassed("[::1]", 8080, env=custom_env))
        self.assertIsNone(http_transport._resolve_raw_env_proxy_for_scheme("https", "portonly.test", None, env=custom_env))
        self.assertIsNotNone(http_transport._resolve_raw_env_proxy_for_scheme("http", "portonly.test", None, env=custom_env))
        star_env = {"HTTPS_PROXY": "http://127.0.0.1:7890", "NO_PROXY": "foo.test, *"}
        self.assertIsNone(http_transport._resolve_raw_env_proxy_for_scheme("https", "anywhere.example.org", None, env=star_env))


if __name__ == "__main__":
    unittest.main()
