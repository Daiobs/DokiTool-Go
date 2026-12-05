#!/usr/bin/env python3
"""Check public download framing responses; this is not browser acceptance."""

import argparse
import datetime
import hashlib
import ipaddress
import json
from pathlib import Path
import re
import urllib.error
import urllib.parse
import urllib.request

FIXED_BUILD_MTIME_HTTP = "Thu, 01 Jan 2026 00:00:00 GMT"
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, url):
        return None


def _env_proxies_without_credentials():
    raw = urllib.request.getproxies_environment()
    clean = {}
    for scheme, proxy_url in raw.items():
        lk = scheme.lower()
        if lk not in ("http", "https") or not isinstance(proxy_url, str) or not proxy_url.strip():
            continue
        candidate = proxy_url.strip()
        if "://" not in candidate:
            candidate = "http://" + candidate
        parsed = urllib.parse.urlsplit(candidate)
        if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
            raise ValueError("Environment proxy credentials are forbidden")
        clean[lk] = proxy_url.strip()
    return clean


def origin(value):
    parsed = urllib.parse.urlsplit(value)
    loopback = parsed.hostname == "localhost"
    try:
        loopback = loopback or ipaddress.ip_address(parsed.hostname or "").is_loopback
    except ValueError:
        pass
    if (not parsed.hostname or parsed.username is not None or parsed.password is not None
            or parsed.path not in ("", "/") or parsed.query or parsed.fragment
            or not (parsed.scheme == "https" or parsed.scheme == "http" and loopback)):
        raise argparse.ArgumentTypeError("Use an HTTPS origin, or HTTP loopback, without credentials, path or query")
    return value.rstrip("/")


def framing_csp(headers):
    """Keep only embedding directives, never unrelated nonce/script values."""
    relevant = {"frame-ancestors", "frame-src", "child-src", "default-src"}
    return {
        name: [{"embedding_directives": [part.strip() for part in policy.split(";")
                 if part.strip() and part.strip().split()[0].lower() in relevant]}
               for policy in headers.get_all(name, [])]
        for name in ("Content-Security-Policy", "Content-Security-Policy-Report-Only")
    }


def check(opener, base, path, expected_status, frame_policy, timeout, *,
          expected_cache=None, conditions=None, expected_sha256=None, max_bytes=1024 * 1024):
    expected_statuses = (expected_status,) if isinstance(expected_status, int) else expected_status
    result = {"path": path, "expected_status": expected_status,
              "expected_x_frame_options": frame_policy, "failures": []}
    if conditions:
        result["conditions"] = conditions
    request = urllib.request.Request(base + path, headers={
        "Accept-Encoding": "identity", "Cache-Control": "no-cache",
        "User-Agent": "DokiTool-download-framing-check",
        **(conditions or {}),
    })
    try:
        try:
            response = opener.open(request, timeout=timeout)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            body = response.read(max_bytes + 1)
            headers = response.headers
            status = response.status
            final_url = response.geturl()
        result.update(status=status, x_frame_options=headers.get_all("X-Frame-Options", []),
                      content_type=headers.get("Content-Type", ""),
                      cache_control=headers.get_all("Cache-Control", []),
                      etag=headers.get("ETag"), last_modified=headers.get("Last-Modified"),
                      bytes=len(body), sha256=hashlib.sha256(body).hexdigest(),
                      csp=framing_csp(headers))
        if status not in expected_statuses:
            result["failures"].append("Unexpected HTTP status")
        if final_url != base + path or status in (301, 302, 303, 307, 308):
            result["failures"].append("Redirects are not allowed")
        if [value.strip().upper() for value in result["x_frame_options"]] != [frame_policy]:
            result["failures"].append("Expected exactly one matching X-Frame-Options value")
        if expected_cache and [value.strip().lower() for value in result["cache_control"]] != [expected_cache]:
            result["failures"].append("Expected exactly one Cache-Control: " + expected_cache)
        if expected_sha256 and result["sha256"] != expected_sha256:
            result["failures"].append("Conditional request did not return the same complete document")
        if len(body) > max_bytes:
            result["failures"].append(f"Response exceeds the {max_bytes // (1024 * 1024)} MiB inspection limit")
        if path.startswith("/downloads/bridge.html?") or path == "/downloads/bridge.html":
            if headers.get_content_type() != "text/html" or b'id="dokitool-download-bridge"' not in body:
                result["failures"].append("Missing real HTML bridge document")
        if path == "/helper/dokitool-chrome-extension.zip":
            if headers.get_content_type() not in ("application/zip", "application/x-zip-compressed"):
                result["failures"].append("Expected application/zip Content-Type for dokitool-chrome-extension.zip")
            if not body.startswith(b"PK\x03\x04"):
                result["failures"].append("Missing PKZIP magic header for dokitool-chrome-extension.zip")
        if path == "/helper/extension-version.json":
            if headers.get_content_type() != "application/json":
                result["failures"].append("Expected application/json Content-Type for extension-version.json")
            else:
                try:
                    parsed = json.loads(body.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    result["failures"].append("Invalid JSON body for extension-version.json")
                else:
                    ver = parsed.get("version") if isinstance(parsed, dict) else None
                    if not isinstance(ver, str) or not SEMVER_RE.fullmatch(ver.strip()):
                        result["failures"].append("Missing or invalid semver version in extension-version.json")
        if all(code >= 400 for code in expected_statuses) and b"<html" in body.lower():
            result["failures"].append("Missing download path returned an HTML document")
    except (OSError, urllib.error.URLError) as error:
        # Do not echo exception URLs, proxy details or response bodies.
        result["failures"].append("Request failed: " + type(error).__name__)
    result["passed"] = not result["failures"]
    return result


def run_checks(base_url, *, timeout=20, previous_etag=None, previous_last_modified=None, proxies=None):
    paths = [
        ("/", 200, "DENY", "no-store", 1024 * 1024),
        ("/helper/extension-version.json", 200, "DENY", "no-store", 1024 * 1024),
        ("/downloads/bridge.html", 200, "SAMEORIGIN", "no-store", 1024 * 1024),
        ("/downloads/bridge.html?frame-policy-check=1", 200, "SAMEORIGIN", "no-store", 1024 * 1024),
        ("/downloads/worker.js", 200, "DENY", "no-cache", 1024 * 1024),
        ("/downloads/task-store.js", 200, "DENY", "no-cache", 1024 * 1024),
        ("/downloads/decoded-length.js", 200, "DENY", "no-cache", 1024 * 1024),
        ("/downloads/media-format.js", 200, "DENY", "no-cache", 1024 * 1024),
        ("/downloads/tbvideo.js", 200, "DENY", "no-cache", 1024 * 1024),
        ("/helper/dokitool-chrome-extension.zip", 200, "DENY", "no-cache", 4 * 1024 * 1024),
        ("/downloads/bridge-check-missing.html", 404, "DENY", None, 1024 * 1024),
        # Caddy may reject a child path beneath a regular file as malformed.
        ("/downloads/bridge.html/missing", (400, 404), "DENY", None, 1024 * 1024),
    ]
    proxy_map = _env_proxies_without_credentials() if proxies is None else proxies
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(proxy_map), NoRedirect())
    checks = [check(opener, base_url, path, status, policy, timeout, expected_cache=cache, max_bytes=limit)
              for path, status, policy, cache, limit in paths]
    home, ext_ver, bridge, ext_zip = checks[0], checks[1], checks[2], checks[9]
    # Conditional requests against fixed deterministic tar mtime (2026-01-01) and current ETag
    # MUST return full 200 responses (never 304 Not Modified) for /, /helper/extension-version.json,
    # and /helper/dokitool-chrome-extension.zip.
    for entry_path, baseline, entry_cache, entry_limit in (
        ("/", home, "no-store", 1024 * 1024),
        ("/helper/extension-version.json", ext_ver, "no-store", 1024 * 1024),
        ("/helper/dokitool-chrome-extension.zip", ext_zip, "no-cache", 4 * 1024 * 1024),
    ):
        entry_etag = baseline.get("etag") or "*"
        cond_list = (
            [{"If-Modified-Since": FIXED_BUILD_MTIME_HTTP}]
            if entry_path.endswith(".zip")
            else [
                {"If-Modified-Since": FIXED_BUILD_MTIME_HTTP},
                {"If-None-Match": entry_etag, "If-Modified-Since": FIXED_BUILD_MTIME_HTTP},
            ]
        )
        for conditions in cond_list:
            checks.append(check(
                opener, base_url, entry_path, 200, "DENY", timeout,
                expected_cache=entry_cache, conditions=conditions,
                expected_sha256=baseline.get("sha256"), max_bytes=entry_limit,
            ))
    # The fallback validators also match an existing document on an unfixed server.
    etag = previous_etag or bridge.get("etag") or "*"
    modified = previous_last_modified or bridge.get("last_modified") or "Fri, 31 Dec 9999 23:59:59 GMT"
    for conditions in ({"If-None-Match": etag}, {"If-Modified-Since": modified},
                       {"If-None-Match": etag, "If-Modified-Since": modified}):
        checks.append(check(opener, base_url, "/downloads/bridge.html", 200, "SAMEORIGIN", timeout,
                            expected_cache="no-store", conditions=conditions, expected_sha256=bridge.get("sha256")))
    return {
        "checked_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "base_url": base_url, "checks": checks,
        "passed": all(item["passed"] for item in checks),
        "csp_review_required": any(any(item.get("csp", {}).values()) for item in checks),
        "scope": "Public GET response framing and non-hashed static 304-collision checks; CSP needs review when present. No browser control, Worker handshake or file-save verification.",
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True, type=origin)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--timeout", type=float, default=20)
    parser.add_argument("--previous-etag", help="ETag from the original cached bridge response")
    parser.add_argument("--previous-last-modified", help="Last-Modified from the original cached bridge response")
    args = parser.parse_args(argv)
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    report = run_checks(
        args.base_url,
        timeout=args.timeout,
        previous_etag=args.previous_etag,
        previous_last_modified=args.previous_last_modified,
    )
    rendered = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.write_text(rendered, encoding="utf-8")
    print(rendered, end="")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
