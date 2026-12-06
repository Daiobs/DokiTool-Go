"""Unit tests for scripts/check-download-headers.py and ops/examples/snap.caddy 304 protection."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import threading
import unittest


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts/check-download-headers.py"
CADDY_PATH = REPO_ROOT / "ops/examples/snap.caddy"

_SPEC = importlib.util.spec_from_file_location("check_download_headers", SCRIPT_PATH)
assert _SPEC and _SPEC.loader
check_download_headers = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(check_download_headers)


def _start_mock_server(*, return_304_on: set[str] | None = None, expose_etag: bool = False):
    bad_paths = return_304_on or set()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            return

        def do_GET(self):  # noqa: N802
            path = self.path
            base_path = path.split("?", 1)[0]
            has_cond = bool(self.headers.get("If-None-Match") or self.headers.get("If-Modified-Since"))

            if base_path in bad_paths and has_cond:
                self.send_response(304)
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("Cache-Control", "no-store")
                if expose_etag:
                    self.send_header("ETag", '"fixed-mtime-etag"')
                    self.send_header("Last-Modified", check_download_headers.FIXED_BUILD_MTIME_HTTP)
                self.end_headers()
                return

            if base_path == "/":
                body = b"<!doctype html><html><body>DokiTool</body></html>"
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("Cache-Control", "no-store")
                if expose_etag:
                    self.send_header("ETag", '"fixed-mtime-etag"')
                    self.send_header("Last-Modified", check_download_headers.FIXED_BUILD_MTIME_HTTP)
                self.end_headers()
                self.wfile.write(body)
                return

            if base_path == "/helper/extension-version.json":
                body = json.dumps({
                    "version": "4.5.2",
                    "download_url": "/helper/dokitool-chrome-extension.zip",
                    "sha256": "0" * 64,
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("Cache-Control", "no-store")
                if expose_etag:
                    self.send_header("ETag", '"fixed-mtime-ext-etag"')
                    self.send_header("Last-Modified", check_download_headers.FIXED_BUILD_MTIME_HTTP)
                self.end_headers()
                self.wfile.write(body)
                return

            if base_path == "/helper/dokitool-chrome-extension.zip":
                body = b"PK\x03\x04dummy-extension-zip-bytes"
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("Cache-Control", "no-cache")
                if expose_etag:
                    self.send_header("ETag", '"fixed-mtime-zip-etag"')
                    self.send_header("Last-Modified", check_download_headers.FIXED_BUILD_MTIME_HTTP)
                self.end_headers()
                self.wfile.write(body)
                return

            if base_path == "/downloads/bridge.html":
                body = b'<!doctype html><html><body><div id="dokitool-download-bridge"></div></body></html>'
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("X-Frame-Options", "SAMEORIGIN")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return

            if base_path in (
                "/downloads/worker.js",
                "/downloads/task-store.js",
                "/downloads/decoded-length.js",
                "/downloads/media-format.js",
                "/downloads/tbvideo.js",
            ):
                body = b"// worker module\n"
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript; charset=utf-8")
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                self.wfile.write(body)
                return

            self.send_response(404)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("X-Frame-Options", "DENY")
            self.end_headers()
            self.wfile.write(b"not found")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


class CheckDownloadHeadersTest(unittest.TestCase):
    def test_compliant_server_passes_all_20_checks_including_conditional_200(self) -> None:
        server, base_url = _start_mock_server()
        try:
            report = check_download_headers.run_checks(base_url, timeout=5, proxies={})
            self.assertTrue(report["passed"], json.dumps(report, indent=2))
            self.assertEqual(len(report["checks"]), 20)
            cond_home = [c for c in report["checks"] if c["path"] == "/" and c.get("conditions")]
            cond_ext = [
                c
                for c in report["checks"]
                if c["path"] == "/helper/extension-version.json" and c.get("conditions")
            ]
            cond_zip = [
                c
                for c in report["checks"]
                if c["path"] == "/helper/dokitool-chrome-extension.zip" and c.get("conditions")
            ]
            self.assertEqual(len(cond_home), 2)
            self.assertEqual(len(cond_ext), 2)
            self.assertEqual(len(cond_zip), 1)
            for item in cond_home + cond_ext + cond_zip:
                self.assertEqual(item["status"], 200)
                self.assertEqual(
                    item["conditions"]["If-Modified-Since"],
                    "Thu, 01 Jan 2026 00:00:00 GMT",
                )
        finally:
            server.shutdown()
            server.server_close()

    def test_fixed_mtime_304_on_extension_zip_fails_closed(self) -> None:
        server, base_url = _start_mock_server(
            return_304_on={"/helper/dokitool-chrome-extension.zip"}, expose_etag=True
        )
        try:
            report = check_download_headers.run_checks(base_url, timeout=5, proxies={})
            self.assertFalse(report["passed"])
            failed_zip = [
                c
                for c in report["checks"]
                if c["path"] == "/helper/dokitool-chrome-extension.zip"
                and c.get("conditions")
                and not c["passed"]
            ]
            self.assertEqual(len(failed_zip), 1)
            self.assertEqual(failed_zip[0]["status"], 304)
        finally:
            server.shutdown()
            server.server_close()

    def test_fixed_mtime_304_on_home_fails_closed(self) -> None:
        server, base_url = _start_mock_server(return_304_on={"/"}, expose_etag=True)
        try:
            report = check_download_headers.run_checks(base_url, timeout=5, proxies={})
            self.assertFalse(report["passed"])
            failed_home = [
                c
                for c in report["checks"]
                if c["path"] == "/" and c.get("conditions") and not c["passed"]
            ]
            self.assertEqual(len(failed_home), 2)
            self.assertTrue(all(c["status"] == 304 for c in failed_home))
        finally:
            server.shutdown()
            server.server_close()

    def test_fixed_mtime_304_on_extension_version_json_fails_closed(self) -> None:
        server, base_url = _start_mock_server(
            return_304_on={"/helper/extension-version.json"}, expose_etag=True
        )
        try:
            report = check_download_headers.run_checks(base_url, timeout=5, proxies={})
            self.assertFalse(report["passed"])
            failed_ext = [
                c
                for c in report["checks"]
                if c["path"] == "/helper/extension-version.json"
                and c.get("conditions")
                and not c["passed"]
            ]
            self.assertEqual(len(failed_ext), 2)
            self.assertTrue(all(c["status"] == 304 for c in failed_ext))
            self.assertTrue(
                any(
                    c["conditions"].get("If-None-Match") == '"fixed-mtime-ext-etag"'
                    for c in failed_ext
                )
            )
        finally:
            server.shutdown()
            server.server_close()

    def test_snap_caddy_strips_conditional_headers_for_non_hashed_static_and_preserves_immutable_assets(
        self,
    ) -> None:
        caddy = CADDY_PATH.read_text(encoding="utf-8")
        self.assertIn("@non_hashed_static {", caddy)
        self.assertIn("request_header @non_hashed_static -If-None-Match", caddy)
        self.assertIn("request_header @non_hashed_static -If-Modified-Since", caddy)
        self.assertIn("@no_store_static path / /index.html /helper/extension-version.json", caddy)
        self.assertIn("/*/ /*/index.html /en/*/ /en/*/index.html", caddy)
        self.assertIn("header @no_store_static -ETag", caddy)
        self.assertIn("header @no_store_static -Last-Modified", caddy)
        self.assertIn(
            "@no_store_entry path / /index.html /helper/extension-version.json /*/ /*/index.html /en/*/ /en/*/index.html",
            caddy,
        )
        self.assertIn('header @no_store_entry Cache-Control "no-store"', caddy)
        self.assertIn('header @versioned Cache-Control "public, max-age=31536000, immutable"', caddy)

    def test_snap_caddy_defers_proxied_api_security_headers_to_avoid_duplicates(self) -> None:
        caddy = CADDY_PATH.read_text(encoding="utf-8")
        self.assertIn("header >X-Content-Type-Options nosniff", caddy)
        self.assertNotIn("\n    header X-Content-Type-Options nosniff\n", caddy)
        idx_api = caddy.find("handle @api {")
        idx_next = caddy.find("handle @shanghai {", idx_api)
        self.assertGreater(idx_api, 0)
        self.assertGreater(idx_next, idx_api)
        api_block = caddy[idx_api:idx_next]
        self.assertIn('header >Cache-Control "no-store"', api_block)

    def test_snap_caddy_proxies_exact_healthz_after_access_policy_without_edge_key(self) -> None:
        caddy = CADDY_PATH.read_text(encoding="utf-8")
        self.assertNotIn("/healthz*", caddy)
        self.assertNotIn("/healthz/*", caddy)
        self.assertIn("not path /api/* /internal/* /healthz", caddy)
        idx_access = caddy.find("import /etc/caddy/snap-access.caddy")
        idx_healthz = caddy.find("handle /healthz {")
        idx_api = caddy.find("handle @api {")
        self.assertGreater(idx_access, 0)
        self.assertGreater(idx_healthz, idx_access)
        self.assertGreater(idx_api, idx_healthz)
        healthz_block = caddy[idx_healthz:idx_api]
        self.assertIn('header >Cache-Control "no-store"', healthz_block)
        self.assertIn("reverse_proxy 127.0.0.1:9080", healthz_block)
        self.assertNotIn("X-DokiTool-Edge-Key", healthz_block)
        self.assertNotIn("SNAP_INGRESS_KEY", healthz_block)


if __name__ == "__main__":
    unittest.main()
