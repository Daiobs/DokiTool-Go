#!/usr/bin/env python3
"""Standalone external on-demand L3 benchmark CLI for DokiTool-Go.

Measures `/api/parse` latency, `X-DokiTool-Cache` cold/warm behavior, sanitized
CDN host inventory, and optional bounded Range probe metrics across independent
19-scenario corpus profiles (`direct`, `proxy`, or `dual`), using single-concurrency
backend-aligned 4-pool pacing and fail-closed output sanitization.

Zero third-party dependencies (Python 3.9+ stdlib only).
"""
from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import time
from typing import Any, Callable, Sequence
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_CORPUS_PATH = Path(__file__).resolve().with_name("corpus.json")
DEFAULT_BASE_URL = "https://snap.dokitool.com"
DEFAULT_TIMEOUT_SEC = 25.0
DEFAULT_PROBE_BYTES = 512 * 1024

# Backend-aligned steady-state intervals matching internal/api/admission_config.go:
# parse/slow_parse/youtube_slow: rps=0.2 (5.0s); generic_slow: rps=0.1 (10.0s).
POOL_INTERVAL_SECONDS: dict[str, float] = {
    "parse": 5.0,
    "slow_parse": 5.0,
    "youtube_slow": 5.0,
    "generic_slow": 10.0,
}

ALLOWED_PROXY_SCHEMES = frozenset({"http", "https"})

# Fail-closed sanitization rules rejecting local paths, credentials, IPs, and signed query strings.
FORBIDDEN_OUTPUT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("local-unix-path", re.compile(r"(?:/Users/|/home/|\.gemini/|/brain/)")),
    ("local-windows-path", re.compile(r"\b[A-Za-z]:\\+Users\\+")),
    ("file-uri", re.compile(r"file://", re.IGNORECASE)),
    ("loopback-or-proxy-port", re.compile(r"\b(?:127\.0\.0\.1|localhost):\d{2,5}\b", re.IGNORECASE)),
    ("ipv4-literal", re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")),
    ("bearer-header", re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE)),
    ("signed-query-param", re.compile(r"[?&](?:token|sig|signature|ticket|auth_key|x-expires|expires|policy|key)=", re.IGNORECASE)),
    ("private-key", re.compile(r"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----")),
)

UNSAFE_CDN_HOST_SUFFIXES = (
    ".local",
    ".localhost",
    ".localdomain",
    ".internal",
    ".lan",
    ".corp",
    ".home.arpa",
)


class BenchmarkError(RuntimeError):
    """Raised on invalid CLI inputs, corpus errors, or sanitization violations."""


@dataclass(frozen=True)
class CorpusScenario:
    scenario_id: str
    platform: str
    tier: str
    pool: str
    access_region: str
    url: str
    notes: str = ""


@dataclass
class CdnProbeMetrics:
    host: str
    http_status: int
    ok: bool
    bytes_read: int
    elapsed_ms: int
    bytes_per_second: int
    content_range_exposed: bool
    error: str = ""


@dataclass
class ScenarioRoundResult:
    scenario_id: str
    platform: str
    tier: str
    pool: str
    access_region: str
    exit_mode: str
    round_index: int
    http_status: int
    api_code: str
    cache_header: str
    parse_latency_ms: int
    source_count: int
    browser_fetch_allowed: int
    cdn_hosts: list[str] = field(default_factory=list)
    cdn_probe: CdnProbeMetrics | None = None
    error: str = ""


def validate_base_url(raw: str) -> str:
    value = raw.strip()
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise BenchmarkError(f"Invalid --base-url: {raw!r}")
    if parsed.username or parsed.password:
        raise BenchmarkError("--base-url must not embed credentials")
    if parsed.scheme == "http" and parsed.hostname not in {"127.0.0.1", "localhost"}:
        raise BenchmarkError("Remote --base-url must use https://")
    if parsed.query or parsed.fragment:
        raise BenchmarkError("--base-url must not contain query or fragment")
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path.rstrip('/')}"


def validate_proxy_url(raw: str | None) -> str | None:
    if raw is None or not raw.strip():
        return None
    value = raw.strip()
    parsed = urllib.parse.urlsplit(value)
    try:
        port = parsed.port
    except ValueError as exc:
        raise BenchmarkError("Proxy URL has invalid port") from exc
    if parsed.scheme not in ALLOWED_PROXY_SCHEMES or not parsed.hostname or port is None:
        raise BenchmarkError("Proxy URL must use http:// or https:// with explicit host and port")
    if parsed.username or parsed.password:
        raise BenchmarkError("Proxy URL must not embed credentials")
    if port < 1 or port > 65535:
        raise BenchmarkError("Proxy URL port out of range")
    host = parsed.hostname
    formatted_host = f"[{host}]" if ":" in host else host
    return f"{parsed.scheme}://{formatted_host}:{port}"


def load_corpus(corpus_path: Path) -> list[CorpusScenario]:
    if not corpus_path.is_file():
        raise BenchmarkError(f"Corpus file not found: {corpus_path.name}")
    raw = json.loads(corpus_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or not isinstance(raw.get("scenarios"), list):
        raise BenchmarkError("Corpus must be a JSON object with a 'scenarios' list")
    scenarios: list[CorpusScenario] = []
    seen_ids: set[str] = set()
    for idx, item in enumerate(raw["scenarios"]):
        if not isinstance(item, dict):
            raise BenchmarkError(f"Scenario #{idx} must be a JSON object")
        scenario_id = str(item.get("scenario_id") or "").strip()
        platform = str(item.get("platform") or "").strip().lower()
        tier = str(item.get("tier") or "core").strip().lower()
        pool = str(item.get("pool") or "parse").strip()
        region = str(item.get("access_region") or "domestic").strip().lower()
        url = str(item.get("url") or "").strip()
        notes = str(item.get("notes") or "").strip()
        if not scenario_id or not platform or not url:
            raise BenchmarkError(f"Scenario #{idx} missing required fields")
        if scenario_id in seen_ids:
            raise BenchmarkError(f"Duplicate scenario_id: {scenario_id}")
        if pool not in POOL_INTERVAL_SECONDS:
            raise BenchmarkError(f"Unsupported pool '{pool}' for {scenario_id}")
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise BenchmarkError(f"Invalid URL for {scenario_id}")
        seen_ids.add(scenario_id)
        scenarios.append(
            CorpusScenario(
                scenario_id=scenario_id,
                platform=platform,
                tier=tier,
                pool=pool,
                access_region=region,
                url=url,
                notes=notes,
            )
        )
    if not scenarios:
        raise BenchmarkError("Corpus contains zero scenarios")
    return scenarios


def sanitize_cdn_host(raw_url: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(raw_url.strip())
    except ValueError:
        return ""
    if parsed.scheme not in {"http", "https"}:
        return ""
    if parsed.username or parsed.password:
        return ""
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host or "." not in host:
        return ""
    if re.fullmatch(r"(?:\d{1,3}\.){3}\d{1,3}", host) or ":" in host:
        return ""
    if host == "localhost" or any(host.endswith(suffix) for suffix in UNSAFE_CDN_HOST_SUFFIXES):
        return ""
    return host


def _collect_delivery_sources(
    delivery: dict[str, Any],
    sources: list[dict[str, Any]],
    hosts: list[str],
    seen_hosts: set[str],
) -> None:
    raw_sources = delivery.get("sources")
    if isinstance(raw_sources, list):
        for src in raw_sources:
            if not isinstance(src, dict) or not isinstance(src.get("url"), str):
                continue
            sources.append(src)
            host = sanitize_cdn_host(src["url"])
            if host and host not in seen_hosts:
                seen_hosts.add(host)
                hosts.append(host)
    raw_resources = delivery.get("resources")
    if isinstance(raw_resources, list):
        for res in raw_resources:
            if not isinstance(res, dict):
                continue
            sub_delivery = res.get("delivery")
            if isinstance(sub_delivery, dict):
                _collect_delivery_sources(sub_delivery, sources, hosts, seen_hosts)


def extract_candidate_sources(payload: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    data = payload.get("data")
    if not isinstance(data, dict):
        return [], []
    items = data.get("items")
    if not isinstance(items, list):
        return [], []
    sources: list[dict[str, Any]] = []
    hosts: list[str] = []
    seen_hosts: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        variants = item.get("variants")
        if not isinstance(variants, list):
            continue
        for variant in variants:
            if not isinstance(variant, dict):
                continue
            delivery = variant.get("delivery")
            if isinstance(delivery, dict):
                _collect_delivery_sources(delivery, sources, hosts, seen_hosts)
    return sources, hosts


def assert_sanitized_text(text: str, *, extra_forbidden: Sequence[str] = ()) -> None:
    for label, pattern in FORBIDDEN_OUTPUT_PATTERNS:
        if pattern.search(text):
            raise BenchmarkError(f"Fail-closed sanitization triggered ({label})")
    for raw_secret in extra_forbidden:
        secret = raw_secret.strip()
        if secret and secret in text:
            raise BenchmarkError("Fail-closed sanitization triggered (runtime-secret-or-proxy)")


class PoolPacer:
    """Per-pool steady-state pacer with earliest-ready cross-pool interleaving."""

    def __init__(
        self,
        *,
        now_fn: Callable[[], float] = time.monotonic,
        sleep_fn: Callable[[float], None] = time.sleep,
        intervals: dict[str, float] | None = None,
    ) -> None:
        self._now = now_fn
        self._sleep = sleep_fn
        self._intervals = dict(intervals or POOL_INTERVAL_SECONDS)
        self._last_ts: dict[str, float] = {}

    def interval_for(self, pool: str) -> float:
        return self._intervals.get(pool, 5.0)

    def remaining_wait(self, pool: str) -> float:
        last = self._last_ts.get(pool)
        if last is None:
            return 0.0
        elapsed = max(0.0, self._now() - last)
        return max(0.0, self.interval_for(pool) - elapsed)

    def wait_and_mark(self, pool: str) -> float:
        wait_sec = self.remaining_wait(pool)
        if wait_sec > 0.0:
            self._sleep(wait_sec)
        self._last_ts[pool] = self._now()
        return wait_sec

    def pick_next_index(self, pending: Sequence[CorpusScenario]) -> int:
        best_idx = 0
        best_wait = self.remaining_wait(pending[0].pool)
        for idx in range(1, len(pending)):
            w = self.remaining_wait(pending[idx].pool)
            if w < best_wait - 1e-9:
                best_wait = w
                best_idx = idx
                if best_wait <= 0.0:
                    break
        return best_idx


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """HTTP(S)-only redirect handler stripping cross-origin Authorization and validating CDN hosts."""

    def __init__(self, *, require_public_cdn_host: bool = False) -> None:
        super().__init__()
        self._require_public_cdn_host = require_public_cdn_host

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        parsed_new = urllib.parse.urlsplit(resolved)
        if parsed_new.scheme not in {"http", "https"} or parsed_new.username or parsed_new.password:
            raise urllib.error.HTTPError(
                resolved,
                code,
                "Blocked unsafe redirect scheme or credentials",
                headers,
                fp,
            )
        if self._require_public_cdn_host and not sanitize_cdn_host(resolved):
            raise urllib.error.HTTPError(
                resolved,
                code,
                "Blocked redirect to unsafe CDN host",
                headers,
                fp,
            )
        redirected = super().redirect_request(req, fp, code, msg, headers, resolved)
        if redirected is None:
            return None
        parsed_old = urllib.parse.urlsplit(req.full_url)
        old_origin = (parsed_old.scheme.lower(), parsed_old.netloc.lower())
        new_origin = (parsed_new.scheme.lower(), parsed_new.netloc.lower())
        if old_origin != new_origin:
            for hdr_name in list(redirected.headers.keys()):
                if hdr_name.lower() == "authorization":
                    redirected.headers.pop(hdr_name, None)
            for hdr_name in list(redirected.unredirected_hdrs.keys()):
                if hdr_name.lower() == "authorization":
                    redirected.unredirected_hdrs.pop(hdr_name, None)
        return redirected


def _build_http_only_opener(
    *,
    proxy_url: str | None,
    require_public_cdn_host: bool = False,
) -> urllib.request.OpenerDirector:
    """Builds an OpenerDirector limited strictly to HTTP(S) (no FileHandler/FTPHandler/DataHandler)."""
    opener = urllib.request.OpenerDirector()
    opener.add_handler(urllib.request.UnknownHandler())
    if proxy_url:
        opener.add_handler(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))
    else:
        opener.add_handler(urllib.request.ProxyHandler({}))
    opener.add_handler(urllib.request.HTTPHandler())
    opener.add_handler(urllib.request.HTTPSHandler())
    opener.add_handler(_SafeRedirectHandler(require_public_cdn_host=require_public_cdn_host))
    opener.add_handler(urllib.request.HTTPDefaultErrorHandler())
    opener.add_handler(urllib.request.HTTPErrorProcessor())
    return opener


class HttpSession:
    """Stdlib HTTP(S)-only client supporting clean direct vs. explicit proxy isolation."""

    def __init__(self, *, proxy_url: str | None, timeout_sec: float) -> None:
        self.proxy_url = proxy_url
        self.timeout_sec = timeout_sec
        self._api_opener = _build_http_only_opener(proxy_url=proxy_url, require_public_cdn_host=False)
        self._cdn_opener = _build_http_only_opener(proxy_url=proxy_url, require_public_cdn_host=True)

    def request_parse(
        self,
        *,
        base_url: str,
        target_url: str,
        bearer_token: str | None,
    ) -> tuple[int, dict[str, str], dict[str, Any] | None, int, str]:
        qs = urllib.parse.urlencode({"url": target_url, "schema_version": "1.0"})
        req = urllib.request.Request(
            f"{base_url}/api/parse?{qs}",
            method="GET",
            headers={
                "Accept": "application/json",
                "User-Agent": "DokiTool-L3-Benchmark/1.0",
                **({"Authorization": f"Bearer {bearer_token}"} if bearer_token else {}),
            },
        )
        t0 = time.monotonic()
        try:
            with self._api_opener.open(req, timeout=self.timeout_sec) as resp:
                raw = resp.read()
                elapsed_ms = int(round((time.monotonic() - t0) * 1000))
                headers = {k.lower(): v for k, v in resp.headers.items()}
                body = json.loads(raw.decode("utf-8")) if raw else None
                return int(resp.status), headers, body, elapsed_ms, ""
        except urllib.error.HTTPError as exc:
            elapsed_ms = int(round((time.monotonic() - t0) * 1000))
            raw = exc.read() if exc.fp else b""
            headers = {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
            body = None
            try:
                body = json.loads(raw.decode("utf-8")) if raw else None
            except Exception:
                body = None
            return int(exc.code), headers, body, elapsed_ms, f"HTTP {exc.code}"
        except Exception as exc:
            elapsed_ms = int(round((time.monotonic() - t0) * 1000))
            return 0, {}, None, elapsed_ms, type(exc).__name__

    def probe_cdn_range(
        self,
        raw_url: str,
        *,
        probe_bytes: int = DEFAULT_PROBE_BYTES,
        origin: str = DEFAULT_BASE_URL,
    ) -> CdnProbeMetrics:
        host = sanitize_cdn_host(raw_url)
        if not host:
            return CdnProbeMetrics(
                host="",
                http_status=0,
                ok=False,
                bytes_read=0,
                elapsed_ms=0,
                bytes_per_second=0,
                content_range_exposed=False,
                error="unsafe_or_missing_host",
            )
        req = urllib.request.Request(
            raw_url,
            method="GET",
            headers={
                "Range": f"bytes=0-{probe_bytes - 1}",
                "Origin": origin,
                "User-Agent": "DokiTool-L3-Benchmark/1.0",
            },
        )
        t0 = time.monotonic()
        try:
            with self._cdn_opener.open(req, timeout=self.timeout_sec) as resp:
                final_host = sanitize_cdn_host(resp.geturl()) or host
                headers = {k.lower(): v for k, v in resp.headers.items()}
                expose = headers.get("access-control-expose-headers", "").lower()
                exposed_tokens = {tok.strip() for tok in expose.split(",") if tok.strip()}
                content_range_exposed = int(resp.status) == 206 and (
                    "content-range" in exposed_tokens or "*" in exposed_tokens
                )
                read_t0 = time.monotonic()
                data = resp.read(probe_bytes)
                elapsed_ms = max(1, int(round((time.monotonic() - read_t0) * 1000)))
                bytes_read = len(data)
                ok = int(resp.status) in {200, 206} and bytes_read > 0
                bps = int(round((bytes_read * 1000.0) / elapsed_ms)) if ok else 0
                return CdnProbeMetrics(
                    host=final_host,
                    http_status=int(resp.status),
                    ok=ok,
                    bytes_read=bytes_read,
                    elapsed_ms=elapsed_ms,
                    bytes_per_second=bps,
                    content_range_exposed=content_range_exposed,
                )
        except urllib.error.HTTPError as exc:
            elapsed_ms = max(1, int(round((time.monotonic() - t0) * 1000)))
            return CdnProbeMetrics(
                host=host,
                http_status=int(exc.code),
                ok=False,
                bytes_read=0,
                elapsed_ms=elapsed_ms,
                bytes_per_second=0,
                content_range_exposed=False,
                error=f"HTTP {exc.code}",
            )
        except Exception as exc:
            elapsed_ms = max(1, int(round((time.monotonic() - t0) * 1000)))
            return CdnProbeMetrics(
                host=host,
                http_status=0,
                ok=False,
                bytes_read=0,
                elapsed_ms=elapsed_ms,
                bytes_per_second=0,
                content_range_exposed=False,
                error=type(exc).__name__,
            )


def run_benchmark(
    *,
    base_url: str,
    scenarios: Sequence[CorpusScenario],
    profile: str,
    proxy_url: str | None,
    bearer_token: str | None,
    rounds: int,
    probe_cdn: bool,
    timeout_sec: float = DEFAULT_TIMEOUT_SEC,
    pacer: PoolPacer | None = None,
    session_factory: Callable[[str | None, float], HttpSession] | None = None,
) -> dict[str, Any]:
    exit_modes: list[tuple[str, str | None]]
    if profile == "direct":
        exit_modes = [("direct", None)]
    elif profile == "proxy":
        if not proxy_url:
            raise BenchmarkError("--profile proxy requires --proxy-url")
        exit_modes = [("proxy", proxy_url)]
    elif profile == "dual":
        if not proxy_url:
            raise BenchmarkError("--profile dual requires --proxy-url")
        exit_modes = [("direct", None), ("proxy", proxy_url)]
    else:
        raise BenchmarkError(f"Unsupported --profile: {profile}")

    effective_pacer = pacer or PoolPacer()
    make_session = session_factory or (lambda p, t: HttpSession(proxy_url=p, timeout_sec=t))

    parsed_base = urllib.parse.urlsplit(base_url)
    origin_header = (
        f"{parsed_base.scheme}://{parsed_base.netloc}"
        if parsed_base.scheme and parsed_base.netloc
        else base_url
    )
    started_at = datetime.now(timezone.utc).isoformat()
    results: list[ScenarioRoundResult] = []
    canonical_order = {sc.scenario_id: idx for idx, sc in enumerate(scenarios)}

    for exit_mode, mode_proxy in exit_modes:
        session = make_session(mode_proxy, timeout_sec)
        for round_index in range(1, rounds + 1):
            pending = list(scenarios)
            round_results: list[ScenarioRoundResult] = []
            while pending:
                pick_idx = effective_pacer.pick_next_index(pending)
                sc = pending.pop(pick_idx)
                effective_pacer.wait_and_mark(sc.pool)
                status, headers, body, elapsed_ms, err = session.request_parse(
                    base_url=base_url,
                    target_url=sc.url,
                    bearer_token=bearer_token,
                )
                api_code = str((body or {}).get("code") or ("NETWORK_ERROR" if status == 0 else f"HTTP_{status}"))
                cache_header = str(headers.get("x-dokitool-cache") or "").strip().lower()
                sources, hosts = extract_candidate_sources(body or {})
                allowed_direct = sum(
                    1
                    for src in sources
                    if src.get("browser_fetch") == "allowed" and src.get("access", "direct") == "direct"
                )

                cdn_probe: CdnProbeMetrics | None = None
                if probe_cdn and status == 200 and sources:
                    probe_candidate = next(
                        (
                            src
                            for src in sources
                            if src.get("browser_fetch") == "allowed"
                            and src.get("access", "direct") == "direct"
                        ),
                        sources[0],
                    )
                    cdn_probe = session.probe_cdn_range(
                        str(probe_candidate["url"]),
                        origin=origin_header,
                    )

                round_results.append(
                    ScenarioRoundResult(
                        scenario_id=sc.scenario_id,
                        platform=sc.platform,
                        tier=sc.tier,
                        pool=sc.pool,
                        access_region=sc.access_region,
                        exit_mode=exit_mode,
                        round_index=round_index,
                        http_status=status,
                        api_code=api_code,
                        cache_header=cache_header or "none",
                        parse_latency_ms=elapsed_ms,
                        source_count=len(sources),
                        browser_fetch_allowed=allowed_direct,
                        cdn_hosts=hosts,
                        cdn_probe=cdn_probe,
                        error=err if status != 200 else "",
                    )
                )

            round_results.sort(key=lambda item: canonical_order.get(item.scenario_id, 999))
            results.extend(round_results)

    finished_at = datetime.now(timezone.utc).isoformat()
    ok_count = sum(1 for r in results if r.http_status == 200 and r.api_code == "OK")
    cache_hits = sum(1 for r in results if r.cache_header in {"hit", "stale"})
    return {
        "schema_version": "1.0",
        "tool": "scripts/l3-benchmark/benchmark.py",
        "started_at": started_at,
        "finished_at": finished_at,
        "profile": profile,
        "rounds": rounds,
        "probe_cdn": probe_cdn,
        "scenario_count": len(scenarios),
        "summary": {
            "total_runs": len(results),
            "ok_runs": ok_count,
            "failed_runs": len(results) - ok_count,
            "cache_hit_runs": cache_hits,
        },
        "results": [asdict(r) for r in results],
    }


def render_markdown_report(report: dict[str, Any]) -> str:
    summary = report["summary"]
    lines = [
        "# DokiTool L3 Benchmark Report (Sanitized)",
        "",
        f"- **Profile**: `{report['profile']}` | **Rounds**: `{report['rounds']}` | **Scenarios**: `{report['scenario_count']}`",
        f"- **Runs**: `{summary['total_runs']}` total (`{summary['ok_runs']}` OK / `{summary['failed_runs']}` non-OK / `{summary['cache_hit_runs']}` cache hits)",
        f"- **Started / Finished (UTC)**: `{report['started_at']}` -> `{report['finished_at']}`",
        "",
        "| Exit | R | Scenario | Platform | Pool | HTTP | Code | Cache | Parse ms | Sources (CORS) | CDN Hosts |",
        "|---|---:|---|---|---|---:|---|---|---:|---|---|",
    ]
    for row in report["results"]:
        hosts_str = ", ".join(row["cdn_hosts"][:3]) if row["cdn_hosts"] else "—"
        if len(row["cdn_hosts"]) > 3:
            hosts_str += f" (+{len(row['cdn_hosts']) - 3})"
        lines.append(
            f"| {row['exit_mode']} | {row['round_index']} | `{row['scenario_id']}` | `{row['platform']}` | "
            f"`{row['pool']}` | {row['http_status']} | `{row['api_code']}` | `{row['cache_header']}` | "
            f"{row['parse_latency_ms']} | {row['source_count']} ({row['browser_fetch_allowed']}) | {hosts_str} |"
        )
    lines.append("")
    return "\n".join(lines)


def write_sanitized_outputs(
    report: dict[str, Any],
    *,
    output_json: Path | None,
    output_md: Path | None,
    extra_forbidden: Sequence[str] = (),
) -> tuple[str, str]:
    json_text = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    md_text = render_markdown_report(report)
    assert_sanitized_text(json_text, extra_forbidden=extra_forbidden)
    assert_sanitized_text(md_text, extra_forbidden=extra_forbidden)
    if output_json is not None:
        output_json.parent.mkdir(parents=True, exist_ok=True)
        output_json.write_text(json_text, encoding="utf-8")
    if output_md is not None:
        output_md.parent.mkdir(parents=True, exist_ok=True)
        output_md.write_text(md_text, encoding="utf-8")
    return json_text, md_text


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="On-demand L3 benchmark suite for DokiTool-Go (sanitized JSON/MD output).",
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="Target DokiTool API base origin")
    parser.add_argument("--corpus", type=Path, default=DEFAULT_CORPUS_PATH, help="Independent corpus JSON path")
    parser.add_argument("--profile", choices=("direct", "proxy", "dual"), default="direct")
    parser.add_argument("--proxy-url", default=None, help="Explicit HTTP/HTTPS proxy URL for proxy/dual mode (never written to reports)")
    parser.add_argument("--token-env", default=None, help="Env var holding optional Bearer token")
    parser.add_argument("--rounds", type=int, default=2, choices=(1, 2), help="Rounds per exit (2 measures cold + warm cache)")
    parser.add_argument("--platforms", default="", help="Comma-separated platform subset filter")
    parser.add_argument("--probe-cdn", action="store_true", help="Run bounded 512 KiB Range probe on first candidate CDN")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SEC)
    parser.add_argument("--output-json", type=Path, default=None)
    parser.add_argument("--output-md", type=Path, default=None)
    parser.add_argument("--dry-run", action="store_true", help="Validate corpus and print planned execution summary without network I/O")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    base_url = validate_base_url(args.base_url)
    proxy_url = validate_proxy_url(args.proxy_url)
    if args.profile in {"proxy", "dual"} and not proxy_url:
        raise BenchmarkError(f"--profile {args.profile} requires --proxy-url")
    scenarios = load_corpus(args.corpus)
    if args.platforms.strip():
        wanted = {p.strip().lower() for p in args.platforms.split(",") if p.strip()}
        scenarios = [sc for sc in scenarios if sc.platform in wanted]
        if not scenarios:
            raise BenchmarkError("No corpus scenarios matched --platforms filter")

    bearer_token: str | None = None
    if args.token_env:
        bearer_token = os.environ.get(args.token_env, "").strip() or None

    if args.dry_run:
        pools: dict[str, int] = {}
        for sc in scenarios:
            pools[sc.pool] = pools.get(sc.pool, 0) + 1
        print(
            json.dumps(
                {
                    "dry_run": True,
                    "profile": args.profile,
                    "rounds": args.rounds,
                    "scenario_count": len(scenarios),
                    "pools": pools,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    report = run_benchmark(
        base_url=base_url,
        scenarios=scenarios,
        profile=args.profile,
        proxy_url=proxy_url,
        bearer_token=bearer_token,
        rounds=args.rounds,
        probe_cdn=args.probe_cdn,
        timeout_sec=args.timeout,
    )
    extra_forbidden = [s for s in (proxy_url, bearer_token) if s]
    _, md_text = write_sanitized_outputs(
        report,
        output_json=args.output_json,
        output_md=args.output_md,
        extra_forbidden=extra_forbidden,
    )
    print(md_text)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BenchmarkError as err:
        print(f"ERROR: {err}", file=sys.stderr)
        raise SystemExit(2)
