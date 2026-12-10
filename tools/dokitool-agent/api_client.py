"""Unified-v1 API client and normalized summary builders for dokitool-agent.

Zero third-party dependencies (Python 3.9+ standard library only).
"""
from __future__ import annotations

from collections import OrderedDict
from concurrent.futures import CancelledError, ThreadPoolExecutor, as_completed
import copy
import json
import os
import random
import re
import sys
import threading
import time
from typing import Any, Callable, Sequence
import urllib.error
import urllib.parse

if __package__:
    from .client_parse import (
        CLIENT_PARSE_ENV_VAR,
        CLIENT_PARSE_MODES,
        CooperativeFallback,
        CooperativeParseState,
        TikTokTarget,
        YouTubeTarget,
        detect_cooperative_platform,
        is_client_egress_fallback_error,
        is_server_fallback_suppressed_error,
        load_client_parse_mode,
        parse_tiktok_cooperative,
        parse_youtube_cooperative,
        should_enable_cooperative_parse,
    )
    from .security import (
        DEFAULT_API_BASE,
        DEFAULT_USER_AGENT,
        HTTPStatusError,
        MAX_JSON_BYTES,
        MAX_URL_LENGTH,
        SafeHTTPFetcher,
        SecurityError,
        is_hosted_public_api_base,
        load_api_token,
        load_api_token_with_source,
        redact_sensitive,
        validate_api_base,
        validate_token,
    )
else:
    from client_parse import (
        CLIENT_PARSE_ENV_VAR,
        CLIENT_PARSE_MODES,
        CooperativeFallback,
        CooperativeParseState,
        TikTokTarget,
        YouTubeTarget,
        detect_cooperative_platform,
        is_client_egress_fallback_error,
        is_server_fallback_suppressed_error,
        load_client_parse_mode,
        parse_tiktok_cooperative,
        parse_youtube_cooperative,
        should_enable_cooperative_parse,
    )
    from security import (
        DEFAULT_API_BASE,
        DEFAULT_USER_AGENT,
        HTTPStatusError,
        MAX_JSON_BYTES,
        MAX_URL_LENGTH,
        SafeHTTPFetcher,
        SecurityError,
        is_hosted_public_api_base,
        load_api_token,
        load_api_token_with_source,
        redact_sensitive,
        validate_api_base,
        validate_token,
    )

SCHEMA_VERSION = "1.0"
_VALID_API_PATHS = frozenset({"/api/platforms", "/api/parse", "/api/resolve", "/api/youtube/context"})
_VALID_POST_API_PATHS = frozenset({"/api/youtube/finalize", "/api/tiktok/finalize"})
_VALID_PROBE_PATHS = frozenset({"/api/platforms", "/api/parse", "/api/resolve", "/api/stats", "/api/monitor/patrol"})

_TIMEOUT_OR_NET_RE = re.compile(r"(超时|timeout|timed out|网络|network|fetch failed|failed to fetch|load failed)", re.IGNORECASE)
_EGRESS_EXTENSION_HINT_RE = re.compile(r"(tiktok|youtube|访问验证|风控|chrome|扩展|extension|egress|waf)", re.IGNORECASE)
_DUBBED_AUDIO_RE = re.compile(r"(配音|\bdub(?:bed)?\b|auto[\s_-]*dub|descriptive|description|translated)", re.IGNORECASE)
_ORIGINAL_AUDIO_RE = re.compile(r"(原声|原音|\boriginal\b)", re.IGNORECASE)
_TOKEN_BEARER_RE = re.compile(r"(?i)\bBearer\s+[\x21-\x7e]{4,}")
DEFAULT_DIGEST_ITEM_LIMIT = 20
MAX_DIGEST_ITEM_LIMIT = 50
DEFAULT_DIGEST_DESC_CHARS = 2000
MAX_DIGEST_DESC_CHARS = 16000
MAX_TRIAGE_URLS_CLI = 20
MAX_TRIAGE_URLS_MCP = 10
MAX_TRIAGE_WORKERS_ANONYMOUS = 3
MAX_TRIAGE_WORKERS_AUTH = 8
MAX_TRIAGE_WORKERS = MAX_TRIAGE_WORKERS_ANONYMOUS
DEFAULT_AUTH_CIRCUIT_COOLDOWN_S = 30.0


def max_triage_workers_for_client(client: Any) -> int:
    """Return bounded batch triage concurrency ceiling based on auth tier and target origin.

    Anonymous callers against the shared public hosted origin stay capped at 3 to protect
    the anonymous human pool; Bearer-authenticated or self-hosted/loopback callers scale to 8.
    """
    api_base = str(getattr(client, "api_base", "") or "")
    has_token = bool(getattr(client, "has_token", False))
    if is_hosted_public_api_base(api_base) and not has_token:
        return MAX_TRIAGE_WORKERS_ANONYMOUS
    return MAX_TRIAGE_WORKERS_AUTH


class _InflightParse:
    """Singleflight slot coalescing concurrent identical /api/parse requests."""

    __slots__ = ("done", "generation", "payload", "error")

    def __init__(self, generation: int) -> None:
        self.done = threading.Event()
        self.generation = generation
        self.payload: dict[str, Any] | None = None
        self.error: BaseException | None = None


def classify_error_category(
    *,
    code: str | None = None,
    status: int | None = None,
    message: str | None = None,
) -> str:
    """Classify Unified-v1 / HTTP failures into the shared 8-category taxonomy."""
    norm_code = str(code or "").strip().upper()
    msg = str(message or "")
    if norm_code in ("UNAUTHORIZED", "FORBIDDEN") or status == 401:
        return "auth_error"
    if norm_code == "CLIENT_EGRESS_BLOCKED":
        return "upstream_blocked"
    if norm_code == "RATE_LIMITED" or status == 429:
        return "rate_limited"
    if norm_code in ("UPSTREAM_BLOCKED", "LOGIN_REQUIRED") or status == 403:
        return "upstream_blocked"
    if norm_code in ("UPSTREAM_TIMEOUT", "BRIDGE_TIMEOUT", "NETWORK_ERROR", "IPC_ERROR", "CLIENT_EGRESS_UNREACHABLE") or status in (504, 0):
        return "timeout_or_network"
    if (
        norm_code in (
            "INVALID_INPUT",
            "PLATFORM_MISMATCH",
            "UNSUPPORTED_PLATFORM",
            "NOT_FOUND",
            "METHOD_NOT_ALLOWED",
            "SCHEMA_VERSION_MISMATCH",
            "ENDPOINT_GONE",
            "PAYLOAD_TOO_LARGE",
            "UNSUPPORTED_MEDIA_TYPE",
        )
        or status in (400, 405, 409, 410, 413, 415)
    ):
        return "invalid_input"
    if norm_code in ("CONTENT_UNAVAILABLE", "NO_MEDIA") or status == 404:
        return "content_unavailable"
    if (
        norm_code in ("SERVICE_NOT_CONFIGURED", "UPSTREAM_UNAVAILABLE", "UPSTREAM_INVALID_RESPONSE")
        or status in (503, 502)
    ):
        return "service_unavailable"
    if _TIMEOUT_OR_NET_RE.search(msg):
        return "timeout_or_network"
    return "unknown"


def build_error_guidance(
    code: str | None,
    *,
    status: int | None = None,
    message: str | None = None,
    retryable: bool = False,
    retry_after: int | None = None,
    egress_scope: str | None = None,
) -> dict[str, Any]:
    """Return structured, honest next-step guidance aligned with Web & Chrome MV3 Extension."""
    norm_code = str(code or "").strip().upper()
    category = classify_error_category(code=norm_code, status=status, message=message)
    retry_after_val = retry_after if isinstance(retry_after, int) and retry_after >= 1 else None

    if norm_code == "CLIENT_EGRESS_BLOCKED":
        summary = (
            "Agent client egress IP was restricted by the upstream platform (bot check, sign-in challenge, "
            "or Slardar WAF) — this is an outbound client network limitation, not a DokiTool server outage."
        )
        steps = [
            "Run dokitool-agent from a local/residential IP, configure an opt-in HTTP proxy via HTTPS_PROXY/HTTP_PROXY (http://host:port), or bridge your cloud agent to a local MCP instance.",
            f"Pass --client-parse off (or {CLIENT_PARSE_ENV_VAR}=off) to disable direct client-egress upstream fetches in restricted sandboxes.",
            "Confirm the original share link is publicly accessible without logging in.",
        ]
        retry_rec = bool(retryable)
    elif norm_code == "CLIENT_EGRESS_UNREACHABLE":
        summary = (
            "Agent client egress could not reach the upstream platform directly (sandbox network isolation, "
            "DNS restriction, TLS reset, or timeout) — not a DokiTool server outage."
        )
        steps = [
            "In cloud sandboxes without direct external access, configure an opt-in HTTP proxy via HTTPS_PROXY/HTTP_PROXY (http://host:port) or bridge to a local MCP instance.",
            f"Pass --client-parse off (or {CLIENT_PARSE_ENV_VAR}=off) if outbound upstream fetches are intentionally disabled.",
        ]
        retry_rec = True
    elif category == "auth_error":
        summary = "Authentication or platform scope rejected."
        steps = [
            "Verify DOKITOOL_API_TOKEN (or DOKITOOL_OWNER_TOKEN) in the environment.",
            "Run `dokitool-agent verify-auth` to confirm key role and allowed platforms.",
        ]
        retry_rec = False
    elif category == "rate_limited":
        summary = (
            f"Rate limited; wait at least {retry_after_val}s before retrying."
            if retry_after_val
            else "Rate limited; pause before retrying."
        )
        steps = [
            f"Wait {retry_after_val}s and retry." if retry_after_val else "Back off briefly and retry.",
            "Avoid bursty concurrent requests against the same endpoint.",
        ]
        retry_rec = True
    elif category == "upstream_blocked":
        summary = "Upstream platform restricted this anonymous server request (risk control or login wall)."
        ext_step = "For browser-egress restricted platforms (e.g. YouTube/TikTok), use the official Chrome MV3 extension on a desktop browser."
        retry_step = "Retry later or inspect the original post directly to confirm it is publicly accessible."
        steps = [ext_step, retry_step] if _EGRESS_EXTENSION_HINT_RE.search(str(message or "")) else [retry_step, ext_step]
        retry_rec = bool(retryable)
    elif category == "timeout_or_network":
        summary = "Upstream or network request timed out."
        steps = [
            "Retry shortly; transient network/DNS or upstream timeouts usually recover.",
            "If timeouts persist, increase --timeout or check connectivity to --api-base.",
        ]
        retry_rec = True
    elif category == "content_unavailable":
        summary = "Target content is deleted, private, login-only, or contains no downloadable media."
        steps = [
            "Verify the original URL is publicly accessible in a browser; repeated retries will not recover unavailable posts.",
        ]
        retry_rec = False
    elif category == "service_unavailable":
        if norm_code == "SERVICE_NOT_CONFIGURED":
            summary = "Server-side parsing capability is not enabled on this instance."
            steps = [
                "Use the official Chrome MV3 extension if supported, or contact the instance operator.",
            ]
            retry_rec = False
        else:
            summary = "Upstream or parsing service is temporarily unavailable."
            steps = [
                "Wait briefly and retry once upstream recovers.",
            ]
            retry_rec = True
    elif category == "invalid_input":
        summary = "Input URL, share text, or --platform filter is invalid or unsupported."
        steps = [
            "Check that the URL is complete and publicly shareable, or omit --platform to use auto-routing.",
            "Run `dokitool-agent platforms` to inspect enabled platforms.",
        ]
        retry_rec = False
    else:
        summary = "Parse or download request failed."
        steps = [
            "Inspect the error code and retry if transient, or verify the original share link.",
        ]
        retry_rec = bool(retryable)

    out: dict[str, Any] = {
        "category": category,
        "retryable": retry_rec,
        "summary": summary,
        "next_steps": steps,
    }
    if egress_scope:
        out["egress_scope"] = egress_scope
    if retry_after_val is not None:
        out["retry_after_seconds"] = retry_after_val
    return out


class DokiToolAPIError(RuntimeError):
    """Unified-v1 API failure with sanitized error message and structured guidance."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        retryable: bool = False,
        retry_after: int | None = None,
        egress_scope: str | None = None,
        extra_secrets: Sequence[str] = (),
    ) -> None:
        clean_code = redact_sensitive(code, extra_secrets=extra_secrets)
        clean_msg = redact_sensitive(message, extra_secrets=extra_secrets)
        super().__init__(f"HTTP {status} {clean_code}: {clean_msg}")
        self.status = status
        self.code = clean_code
        self.api_message = clean_msg
        self.retryable = retryable
        self.retry_after = retry_after
        self.egress_scope = str(egress_scope).strip() if isinstance(egress_scope, str) and egress_scope.strip() else None
        self.guidance = build_error_guidance(
            code,
            status=status,
            message=clean_msg,
            retryable=retryable,
            retry_after=retry_after,
            egress_scope=self.egress_scope,
        )

    def to_error_dict(self) -> dict[str, Any]:
        err: dict[str, Any] = {
            "code": self.code,
            "message": self.api_message,
            "category": self.guidance["category"],
            "retryable": self.guidance["retryable"],
            "next_steps": list(self.guidance["next_steps"]),
        }
        if self.egress_scope:
            err["egress_scope"] = self.egress_scope
        return err


class DokiToolAuthError(DokiToolAPIError):
    """Raised immediately on HTTP 401 so callers stop without exhausting IP burst limits."""


def _validate_api_relative_path(
    path_and_query: str,
    *,
    required_path: str | None = None,
    require_query: bool = False,
    allowed_paths: frozenset[str] = _VALID_API_PATHS,
) -> str:
    cleaned = (path_and_query or "").strip()
    if not cleaned or any(ord(ch) <= 0x20 or ord(ch) >= 0x7F or ch in ("\\", "#") for ch in cleaned):
        raise SecurityError("Invalid API relative path")
    if cleaned.startswith("//"):
        raise SecurityError("API path must be a clean same-origin relative /api/ path")
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.scheme or parsed.netloc or parsed.fragment:
        raise SecurityError("API path must not contain scheme, host, or fragment")
    decoded_path = urllib.parse.unquote(parsed.path)
    if ".." in parsed.path.split("/") or ".." in decoded_path.split("/") or "//" in parsed.path:
        raise SecurityError("Path traversal segments are forbidden in API path")
    if required_path is not None:
        if parsed.path != required_path:
            raise SecurityError(f"Expected exact API path {required_path}")
    elif parsed.path not in allowed_paths:
        raise SecurityError(f"Unsupported API path: {parsed.path}")
    if require_query and not parsed.query:
        raise SecurityError(f"API path {parsed.path} requires query parameters")
    return cleaned


def _parse_error_payload(
    body: bytes, status: int, *, extra_secrets: Sequence[str] = ()
) -> tuple[str, str, bool, int | None]:
    raw_text = body.decode("utf-8", errors="replace")
    try:
        payload = json.loads(raw_text) if raw_text else {}
    except ValueError:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    err = payload.get("error") if isinstance(payload.get("error"), dict) else {}
    code = str(err.get("code") or payload.get("code") or f"HTTP_{status}")
    message = str(err.get("message") or f"HTTP {status} error")
    retryable = bool(err.get("retryable"))
    retry_after = err.get("retry_after_seconds")
    if not isinstance(retry_after, int) or retry_after < 1:
        retry_after = None
    return (
        redact_sensitive(code, extra_secrets=extra_secrets),
        redact_sensitive(message, extra_secrets=extra_secrets),
        retryable,
        retry_after,
    )


def _compute_backoff(
    attempt: int,
    *,
    retry_after: int | None,
    headers: dict[str, str],
    base_delay: float = 1.0,
) -> float:
    if retry_after is not None and retry_after >= 1:
        wait = float(min(60, retry_after))
    else:
        hdr = headers.get("retry-after", "").strip()
        if hdr.isdigit() and int(hdr) >= 1:
            wait = float(min(60, int(hdr)))
        else:
            wait = min(60.0, base_delay * (2 ** max(0, attempt - 1)))
    return wait + random.uniform(0.05, 0.25)


class DokiToolClient:
    """Client for DokiTool Unified Media v1 endpoints with env-only Bearer auth and backoff."""

    def __init__(
        self,
        api_base: str = DEFAULT_API_BASE,
        *,
        token: str | None = None,
        timeout: float = 60.0,
        max_retries: int = 3,
        no_proxy: bool = False,
        client_parse_mode: str | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
        fetcher: SafeHTTPFetcher | None = None,
        parse_cache_ttl: float = 0.0,
        parse_cache_max_entries: int = 32,
        auth_circuit_cooldown: float = DEFAULT_AUTH_CIRCUIT_COOLDOWN_S,
    ) -> None:
        self.api_base = validate_api_base(api_base)
        if token is not None:
            self._token: str | None = validate_token(token)
            self._token_source: str | None = "explicit"
        else:
            self._token, self._token_source = load_api_token_with_source(required=False)
            if self._token_source == "DOKITOOL_OWNER_TOKEN":
                sys.stderr.write(
                    "[dokitool-agent] notice: DOKITOOL_API_TOKEN is unset; falling back to privileged "
                    "DOKITOOL_OWNER_TOKEN (set DOKITOOL_API_TOKEN for least-privilege parse/download)\n"
                )
        self.timeout = timeout
        self.max_retries = max(0, int(max_retries))
        self.no_proxy = bool(no_proxy)
        self.client_parse_mode = load_client_parse_mode(client_parse_mode)
        self._sleep = sleep_fn
        self.fetcher = fetcher or SafeHTTPFetcher(timeout=timeout, no_proxy=self.no_proxy)
        self._coop_state = CooperativeParseState()
        self._parse_cache_ttl = max(0.0, float(parse_cache_ttl))
        self._parse_cache_max = max(1, int(parse_cache_max_entries))
        self._parse_cache_lock = threading.Lock()
        self._parse_cache: OrderedDict[tuple[str, str], tuple[float, dict[str, Any]]] = OrderedDict()
        self._parse_cache_gen = 0
        self._parse_inflight: dict[tuple[str, str], _InflightParse] = {}
        self._auth_circuit_cooldown = max(0.0, float(auth_circuit_cooldown))
        self._auth_lock = threading.Lock()
        self._auth_tripped_until = 0.0
        self._auth_tripped_code = "UNAUTHORIZED"
        self._auth_tripped_message = ""
        self._rate_lock = threading.Lock()
        self._rate_limit_until = 0.0
        self._rate_limit_epoch = 0

    def reset_auth_circuit(self) -> None:
        """Reset the instance-level 401 circuit breaker (e.g. after token rotation or tests)."""
        with self._auth_lock:
            self._auth_tripped_until = 0.0
            self._auth_tripped_message = ""

    def _check_auth_circuit(self) -> None:
        if self._auth_circuit_cooldown <= 0.0:
            return
        with self._auth_lock:
            if self._auth_tripped_until > 0.0 and time.monotonic() < self._auth_tripped_until:
                code = self._auth_tripped_code
                msg = self._auth_tripped_message
            else:
                return
        raise DokiToolAuthError(
            401,
            code,
            f"{msg} (client auth circuit open; verify DOKITOOL_API_TOKEN / DOKITOOL_OWNER_TOKEN)",
            retryable=False,
            extra_secrets=self._extra_secrets(),
        )

    def _trip_auth_circuit(self, code: str, message: str) -> None:
        if self._auth_circuit_cooldown <= 0.0:
            return
        with self._auth_lock:
            self._auth_tripped_code = code
            self._auth_tripped_message = message
            self._auth_tripped_until = time.monotonic() + self._auth_circuit_cooldown

    def _pace_shared_rate_limit(self, seen_epoch: int) -> int:
        """Wait once per shared 429 cooldown epoch set by sibling concurrent callers."""
        with self._rate_lock:
            epoch = self._rate_limit_epoch
            until = self._rate_limit_until
        if epoch <= seen_epoch or until <= 0.0:
            return seen_epoch
        remaining = until - time.monotonic()
        if remaining > 0.0:
            self._sleep(remaining)
        return epoch

    def _record_shared_rate_limit(self, wait_seconds: float) -> int:
        until = time.monotonic() + max(0.0, float(wait_seconds))
        with self._rate_lock:
            if until > self._rate_limit_until:
                self._rate_limit_until = until
                self._rate_limit_epoch += 1
            return self._rate_limit_epoch

    def _extra_secrets(self) -> tuple[str, ...]:
        return (self._token,) if self._token else ()

    def close(self) -> None:
        close_fn = getattr(self.fetcher, "close", None)
        if callable(close_fn):
            close_fn()

    def invalidate_parse_cache(self, url: str | None = None) -> None:
        with self._parse_cache_lock:
            self._parse_cache_gen += 1
            if url is None:
                self._parse_cache.clear()
                return
            cleaned = url.strip()
            for k in [k for k in self._parse_cache if k[0] == cleaned]:
                del self._parse_cache[k]

    def invalidate_cooperative_caches(self) -> None:
        """Clear cached YouTube helper context and anonymous visitorData."""
        self._coop_state.invalidate_all()

    @property
    def has_token(self) -> bool:
        return bool(self._token)

    def _auth_headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json", "User-Agent": DEFAULT_USER_AGENT}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        return headers

    def _api_request(
        self,
        method: str,
        path_and_query: str,
        *,
        allowed_paths: frozenset[str],
        body: bytes | None = None,
        content_type: str | None = None,
        max_retries_override: int | None = None,
        record_shared_rate_limit: bool = True,
    ) -> dict[str, Any]:
        rel = _validate_api_relative_path(path_and_query, allowed_paths=allowed_paths)
        url = f"{self.api_base}{rel}"
        eff_max_retries = self.max_retries if max_retries_override is None else max(0, int(max_retries_override))
        rate_attempts = 0
        transient_attempts = 0
        seen_rate_epoch = 0

        while True:
            self._check_auth_circuit()
            seen_rate_epoch = self._pace_shared_rate_limit(seen_rate_epoch)
            req_headers = self._auth_headers()
            if content_type:
                req_headers["Content-Type"] = content_type
            try:
                resp = self.fetcher.fetch_bytes(
                    url,
                    max_bytes=MAX_JSON_BYTES,
                    headers=req_headers,
                    allow_loopback=True,
                    allow_redirects=False,
                    media_mode=False,
                    timeout=self.timeout,
                    method=method,
                    body=body,
                )
            except HTTPStatusError as exc:
                secrets_tuple = self._extra_secrets()
                code, message, retryable, retry_after = _parse_error_payload(
                    exc.body, exc.status, extra_secrets=secrets_tuple
                )
                if exc.status == 401:
                    self._coop_state.invalidate_youtube_context(self.api_base)
                    self._trip_auth_circuit(code, message)
                    raise DokiToolAuthError(
                        401,
                        code,
                        f"{message} (verify DOKITOOL_API_TOKEN / DOKITOOL_OWNER_TOKEN)",
                        retryable=False,
                        extra_secrets=secrets_tuple,
                    ) from exc
                if exc.status == 403 and code == "FORBIDDEN":
                    # Valid credential lacking role/platform scope: never trip global auth circuit.
                    raise DokiToolAPIError(
                        403,
                        code,
                        message,
                        retryable=False,
                        extra_secrets=secrets_tuple,
                    ) from exc
                if exc.status == 429:
                    rate_attempts += 1
                    if rate_attempts <= eff_max_retries:
                        wait_s = _compute_backoff(rate_attempts, retry_after=retry_after, headers=exc.headers)
                        if record_shared_rate_limit:
                            seen_rate_epoch = self._record_shared_rate_limit(wait_s)
                        self._sleep(wait_s)
                        continue
                    err_msg = f"{message} (rate limit retries exhausted)" if eff_max_retries > 0 else message
                    raise DokiToolAPIError(
                        429, code, err_msg,
                        retryable=True, retry_after=retry_after, extra_secrets=secrets_tuple,
                    ) from exc
                if exc.status == 503 and retryable and code != "SERVICE_NOT_CONFIGURED":
                    transient_attempts += 1
                    if transient_attempts <= eff_max_retries:
                        self._sleep(
                            _compute_backoff(
                                transient_attempts,
                                retry_after=retry_after,
                                headers=exc.headers,
                                base_delay=1.5,
                            )
                        )
                        continue
                if exc.status in (502, 504) and retryable:
                    transient_attempts += 1
                    if transient_attempts <= min(2, eff_max_retries):
                        self._sleep(
                            _compute_backoff(
                                transient_attempts,
                                retry_after=retry_after,
                                headers=exc.headers,
                                base_delay=1.5,
                            )
                        )
                        continue
                raise DokiToolAPIError(
                    exc.status, code, message, retryable=retryable, retry_after=retry_after,
                    extra_secrets=secrets_tuple,
                ) from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                transient_attempts += 1
                if transient_attempts <= min(2, eff_max_retries):
                    self._sleep(min(10.0, 1.0 * (2 ** (transient_attempts - 1))))
                    continue
                secrets_tuple = self._extra_secrets()
                raise DokiToolAPIError(
                    0, "NETWORK_ERROR", redact_sensitive(str(exc), extra_secrets=secrets_tuple),
                    retryable=True, extra_secrets=secrets_tuple,
                ) from exc

            try:
                payload = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, ValueError) as exc:
                raise DokiToolAPIError(resp.status, "INVALID_JSON", "Server returned malformed JSON") from exc
            if not isinstance(payload, dict):
                raise DokiToolAPIError(resp.status, "INVALID_JSON", "Server returned non-object JSON")
            if payload.get("code") != "OK":
                err = payload.get("error") if isinstance(payload.get("error"), dict) else {}
                raise DokiToolAPIError(
                    resp.status,
                    str(err.get("code") or payload.get("code") or "UNKNOWN"),
                    str(err.get("message") or "API returned non-OK code"),
                    retryable=bool(err.get("retryable")),
                    extra_secrets=self._extra_secrets(),
                )
            if not isinstance(payload.get("data"), dict):
                raise DokiToolAPIError(
                    resp.status,
                    "INVALID_RESPONSE",
                    "Server returned OK envelope without a valid data object",
                )
            return payload

    def api_get(self, path_and_query: str) -> dict[str, Any]:
        return self._api_request("GET", path_and_query, allowed_paths=_VALID_API_PATHS)

    def _api_get_probe(self, path_and_query: str) -> dict[str, Any]:
        """Single-shot zero-retry GET used for bounded fallback probes without poisoning shared 429 pacing."""
        return self._api_request(
            "GET",
            path_and_query,
            allowed_paths=_VALID_API_PATHS,
            max_retries_override=0,
            record_shared_rate_limit=False,
        )

    def api_post(self, path_and_query: str, json_body: dict[str, Any]) -> dict[str, Any]:
        raw_body = json.dumps(json_body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return self._api_request(
            "POST",
            path_and_query,
            allowed_paths=_VALID_POST_API_PATHS,
            body=raw_body,
            content_type="application/json",
        )

    def list_platforms(self) -> dict[str, Any]:
        qs = urllib.parse.urlencode({"schema_version": SCHEMA_VERSION})
        return self.api_get(f"/api/platforms?{qs}")

    def _wrap_fallback_suppressed_error(self, coop_exc: DokiToolAPIError, server_code: str) -> DokiToolAPIError:
        return DokiToolAPIError(
            coop_exc.status,
            coop_exc.code,
            f"{coop_exc.api_message} (server /api/parse fallback also returned {server_code})",
            retryable=coop_exc.retryable,
            retry_after=coop_exc.retry_after,
            egress_scope=coop_exc.egress_scope,
            extra_secrets=self._extra_secrets(),
        )

    def _clone_terminal_error(self, exc: DokiToolAPIError) -> DokiToolAPIError:
        cls = DokiToolAuthError if isinstance(exc, DokiToolAuthError) else DokiToolAPIError
        return cls(
            exc.status,
            exc.code,
            exc.api_message,
            retryable=exc.retryable,
            retry_after=exc.retry_after,
            egress_scope=exc.egress_scope,
            extra_secrets=self._extra_secrets(),
        )

    def _try_cooperative_parse(
        self,
        det_plat: str,
        det_target: YouTubeTarget | TikTokTarget,
        *,
        debug: bool,
        server_fallback_fn: Callable[[], dict[str, Any]],
        server_probe_fn: Callable[[], dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        """Run client-egress cooperative parse with bounded server fallback in `auto` mode.

        In `auto` mode:
        - When client egress recently failed while server fallback succeeded (60s cooldown),
          route straight to the healthy server to avoid per-URL connect-timeout hangs.
        - On CLIENT_EGRESS_BLOCKED / CLIENT_EGRESS_UNREACHABLE, atomically elect a single in-flight
          leader to perform at most one zero-retry `/api/parse` probe per platform per 60s window
          (never amplifying 429/503 retries or poisoning other healthy platforms' shared rate-limit
          pacing). If the server probe also fails with an upstream/capacity error, open the 60s
          server-fallback cooldown and preserve the original client_egress attribution for both
          leader and waiting concurrent workers.
        - SecurityError, LOGIN_REQUIRED, CONTENT_UNAVAILABLE, NO_MEDIA, and `--client-parse only`
          NEVER fall back to server `/api/parse`.
        """
        probe_fn = server_probe_fn or server_fallback_fn
        if (
            self.client_parse_mode == "auto"
            and self._coop_state.is_client_egress_in_cooldown(self.api_base, det_plat)
        ):
            try:
                return server_fallback_fn()
            except DokiToolAPIError as srv_exc:
                if is_server_fallback_suppressed_error(srv_exc):
                    self._coop_state.clear_client_egress_cooldown(self.api_base, det_plat)
                raise

        try:
            if det_plat == "youtube" and isinstance(det_target, YouTubeTarget):
                res = parse_youtube_cooperative(self, det_target, self._coop_state, debug=debug)
            elif det_plat == "tiktok" and isinstance(det_target, TikTokTarget):
                res = parse_tiktok_cooperative(self, det_target, debug=debug)
            else:
                return None
            self._coop_state.clear_client_egress_cooldown(self.api_base, det_plat)
            self._coop_state.clear_server_fallback_cooldown(self.api_base, det_plat)
            return res
        except CooperativeFallback as fb_exc:
            if self.client_parse_mode == "only":
                cause = fb_exc.__cause__
                if isinstance(cause, DokiToolAPIError):
                    raise cause from None
                raise DokiToolAPIError(
                    503,
                    "SERVICE_NOT_CONFIGURED",
                    f"Client-egress cooperative parse for {det_plat} is unavailable on this server "
                    "(--client-parse only forbids fallback to /api/parse).",
                    retryable=False,
                    extra_secrets=self._extra_secrets(),
                ) from None
            return None
        except DokiToolAPIError as coop_exc:
            if (
                self.client_parse_mode != "auto"
                or not is_client_egress_fallback_error(coop_exc)
            ):
                raise
            while True:
                action, probe = self._coop_state.acquire_server_fallback_probe(self.api_base, det_plat)
                if action == "cooldown":
                    raise coop_exc
                if action == "use_server":
                    try:
                        return server_fallback_fn()
                    except DokiToolAPIError as srv_exc:
                        if is_server_fallback_suppressed_error(srv_exc):
                            self._coop_state.clear_client_egress_cooldown(self.api_base, det_plat)
                            self._coop_state.mark_server_fallback_cooldown(self.api_base, det_plat)
                            raise self._wrap_fallback_suppressed_error(coop_exc, srv_exc.code) from coop_exc
                        raise
                if action == "wait":
                    assert probe is not None
                    probe.done.wait()
                    if probe.outcome == "suppressed":
                        if probe.suppressed_code:
                            raise self._wrap_fallback_suppressed_error(coop_exc, probe.suppressed_code) from coop_exc
                        raise coop_exc
                    if probe.outcome == "terminal_error" and isinstance(probe.terminal_error, DokiToolAPIError):
                        raise self._clone_terminal_error(probe.terminal_error)
                    if probe.outcome == "healthy":
                        try:
                            return server_fallback_fn()
                        except DokiToolAPIError as srv_exc:
                            if is_server_fallback_suppressed_error(srv_exc):
                                self._coop_state.clear_client_egress_cooldown(self.api_base, det_plat)
                                self._coop_state.mark_server_fallback_cooldown(self.api_base, det_plat)
                                raise self._wrap_fallback_suppressed_error(coop_exc, srv_exc.code) from coop_exc
                            raise
                    # Leader probe was inconclusive (e.g. 400 INVALID_INPUT or cancellation); re-acquire.
                    continue

                assert probe is not None
                finished = False
                try:
                    srv_payload = probe_fn()
                    self._coop_state.finish_server_fallback_probe(
                        self.api_base, det_plat, probe, outcome="healthy"
                    )
                    finished = True
                    return srv_payload
                except DokiToolAPIError as srv_exc:
                    if is_server_fallback_suppressed_error(srv_exc):
                        self._coop_state.finish_server_fallback_probe(
                            self.api_base, det_plat, probe, outcome="suppressed", suppressed_code=srv_exc.code
                        )
                        finished = True
                        raise self._wrap_fallback_suppressed_error(coop_exc, srv_exc.code) from coop_exc
                    if srv_exc.status == 401 or (srv_exc.status == 403 and srv_exc.code == "FORBIDDEN"):
                        self._coop_state.finish_server_fallback_probe(
                            self.api_base, det_plat, probe, outcome="terminal_error", terminal_error=srv_exc
                        )
                        finished = True
                        raise
                    if srv_exc.status in (403, 404) and srv_exc.code in (
                        "CONTENT_UNAVAILABLE",
                        "NO_MEDIA",
                        "LOGIN_REQUIRED",
                    ):
                        # Server successfully queried upstream and gave an authoritative item-level verdict.
                        self._coop_state.finish_server_fallback_probe(
                            self.api_base, det_plat, probe, outcome="healthy"
                        )
                        finished = True
                        raise
                    self._coop_state.finish_server_fallback_probe(
                        self.api_base, det_plat, probe, outcome="inconclusive"
                    )
                    finished = True
                    raise
                finally:
                    if not finished:
                        self._coop_state.finish_server_fallback_probe(
                            self.api_base, det_plat, probe, outcome="inconclusive"
                        )

    def parse(
        self,
        url: str,
        *,
        platform: str | None = None,
        debug: bool = False,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        cleaned = (url or "").strip()
        if not cleaned:
            raise DokiToolAPIError(400, "INVALID_INPUT", "URL or share text must not be empty")
        norm_platform = ""
        params: dict[str, str] = {"schema_version": SCHEMA_VERSION, "url": cleaned}
        if platform and platform.strip().lower() != "all":
            norm_platform = platform.strip()
            params["platform"] = norm_platform
        if debug:
            params["debug"] = "1"
        use_cache = self._parse_cache_ttl > 0.0 and not debug and not bypass_cache
        use_singleflight = not debug and not bypass_cache
        cache_key = (cleaned, norm_platform)
        flight: _InflightParse | None = None
        is_leader = True
        start_gen = 0
        if use_singleflight:
            now = time.monotonic()
            with self._parse_cache_lock:
                if use_cache:
                    entry = self._parse_cache.get(cache_key)
                    if entry is not None:
                        exp, cached_payload = entry
                        if now < exp:
                            self._parse_cache.move_to_end(cache_key)
                            return copy.deepcopy(cached_payload)
                        del self._parse_cache[cache_key]
                existing = self._parse_inflight.get(cache_key)
                if existing is not None and existing.generation == self._parse_cache_gen:
                    flight = existing
                    is_leader = False
                else:
                    start_gen = self._parse_cache_gen
                    flight = _InflightParse(start_gen)
                    self._parse_inflight[cache_key] = flight
                    is_leader = True
            if not is_leader and flight is not None:
                flight.done.wait()
                if flight.error is not None:
                    raise flight.error
                assert flight.payload is not None
                return copy.deepcopy(flight.payload)
        qs = urllib.parse.urlencode(params)
        try:
            payload: dict[str, Any] | None = None
            detected = detect_cooperative_platform(cleaned)
            if detected is not None:
                det_plat, det_target = detected
                if should_enable_cooperative_parse(
                    client_parse_mode=self.client_parse_mode,
                    api_base=self.api_base,
                    has_token=self.has_token,
                    requested_platform=norm_platform,
                    detected_platform=det_plat,
                ):
                    payload = self._try_cooperative_parse(
                        det_plat,
                        det_target,
                        debug=debug,
                        server_fallback_fn=lambda: self.api_get(f"/api/parse?{qs}"),
                        server_probe_fn=lambda: self._api_get_probe(f"/api/parse?{qs}"),
                    )
            if payload is None:
                payload = self.api_get(f"/api/parse?{qs}")
        except BaseException as exc:
            if flight is not None:
                flight.error = exc
                with self._parse_cache_lock:
                    if self._parse_inflight.get(cache_key) is flight:
                        del self._parse_inflight[cache_key]
                flight.done.set()
            raise
        if flight is not None:
            flight.payload = payload
            with self._parse_cache_lock:
                if use_cache and self._parse_cache_gen == start_gen:
                    self._parse_cache[cache_key] = (
                        time.monotonic() + self._parse_cache_ttl,
                        copy.deepcopy(payload),
                    )
                    self._parse_cache.move_to_end(cache_key)
                    while len(self._parse_cache) > self._parse_cache_max:
                        self._parse_cache.popitem(last=False)
                if self._parse_inflight.get(cache_key) is flight:
                    del self._parse_inflight[cache_key]
            flight.done.set()
            return copy.deepcopy(payload)
        return payload

    def resolve(self, resolve_url: str) -> dict[str, Any]:
        rel = _validate_api_relative_path(resolve_url, required_path="/api/resolve", require_query=True)
        return self.api_get(rel)

    def probe_endpoint(self, path_and_query: str) -> dict[str, Any]:
        """Single-shot zero-retry probe for auth verification (returns redacted status/code/latency)."""
        rel = _validate_api_relative_path(path_and_query, allowed_paths=_VALID_PROBE_PATHS)
        url = f"{self.api_base}{rel}"
        t0 = time.monotonic()
        try:
            resp = self.fetcher.fetch_bytes(
                url,
                max_bytes=MAX_JSON_BYTES,
                headers=self._auth_headers(),
                allow_loopback=True,
                allow_redirects=False,
                media_mode=False,
                timeout=self.timeout,
            )
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            try:
                payload = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                payload = {}
            code = str(payload.get("code") or "INVALID_JSON") if isinstance(payload, dict) else "INVALID_JSON"
            return {
                "http_status": resp.status,
                "code": code,
                "retryable": False,
                "latency_ms": elapsed_ms,
            }
        except HTTPStatusError as exc:
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            code, _msg, retryable, _retry_after = _parse_error_payload(
                exc.body, exc.status, extra_secrets=self._extra_secrets()
            )
            return {
                "http_status": exc.status,
                "code": code,
                "retryable": retryable,
                "latency_ms": elapsed_ms,
            }
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            return {
                "http_status": 0,
                "code": "NETWORK_ERROR",
                "retryable": True,
                "latency_ms": elapsed_ms,
                "note": redact_sensitive(str(exc), extra_secrets=self._extra_secrets()),
            }

    def refresh(
        self,
        data: dict[str, Any],
        *,
        fallback_url: str | None = None,
        item_resolve_url: str | None = None,
    ) -> dict[str, Any]:
        """Refresh expired URLs via resolve_url -> data.refresh_url -> re-parse fallback."""
        source_url = data.get("source_url") if isinstance(data.get("source_url"), str) else None
        if fallback_url:
            self.invalidate_parse_cache(fallback_url)
        if source_url:
            self.invalidate_parse_cache(source_url)
        if isinstance(item_resolve_url, str) and item_resolve_url.strip():
            return self.resolve(item_resolve_url)
        canonical_source = source_url.strip() if isinstance(source_url, str) and source_url.strip() else None
        target_url = canonical_source or fallback_url
        data_platform = str(data.get("platform") or "").strip().lower()
        refresh_url = data.get("refresh_url")
        validated_refresh_rel: str | None = None
        if isinstance(refresh_url, str) and refresh_url.strip():
            validated_refresh_rel = _validate_api_relative_path(refresh_url, required_path="/api/parse", require_query=True)

        def _server_refresh_request(*, probe: bool) -> dict[str, Any]:
            getter = self._api_get_probe if probe else self.api_get
            if validated_refresh_rel is not None:
                return getter(validated_refresh_rel)
            if target_url:
                params: dict[str, str] = {"schema_version": SCHEMA_VERSION, "url": target_url}
                if data_platform and data_platform != "all":
                    params["platform"] = data_platform
                return getter(f"/api/parse?{urllib.parse.urlencode(params)}")
            raise DokiToolAPIError(400, "REFRESH_UNAVAILABLE", "No resolve_url, refresh_url, or source_url available")

        if target_url:
            detected = detect_cooperative_platform(target_url)
            if detected is not None:
                det_plat, det_target = detected
                if (not data_platform or data_platform == det_plat) and should_enable_cooperative_parse(
                    client_parse_mode=self.client_parse_mode,
                    api_base=self.api_base,
                    has_token=self.has_token,
                    requested_platform=data_platform or None,
                    detected_platform=det_plat,
                ):
                    coop_res = self._try_cooperative_parse(
                        det_plat,
                        det_target,
                        debug=False,
                        server_fallback_fn=lambda: _server_refresh_request(probe=False),
                        server_probe_fn=lambda: _server_refresh_request(probe=True),
                    )
                    if coop_res is not None:
                        return coop_res
        if validated_refresh_rel is not None:
            return self.api_get(validated_refresh_rel)
        if target_url:
            return self.parse(target_url, bypass_cache=True)
        raise DokiToolAPIError(400, "REFRESH_UNAVAILABLE", "No resolve_url, refresh_url, or source_url available")


def summarize_platforms(envelope: dict[str, Any]) -> dict[str, Any]:
    data = envelope.get("data") if isinstance(envelope.get("data"), dict) else {}
    raw_list = data.get("platforms") if isinstance(data.get("platforms"), list) else []
    platforms = [
        {
            "id": p.get("id"),
            "name": p.get("name"),
            "site_url": p.get("site_url"),
            "capabilities": list(p["capabilities"]) if isinstance(p.get("capabilities"), list) else [],
        }
        for p in raw_list
        if isinstance(p, dict)
    ]
    return {"count": len(platforms), "platforms": platforms}


def classify_audio_track_role(variant_or_meta: dict[str, Any]) -> str:
    """3-tier audio track role classification matching TS `classifyAudioTrackRole`: main > neutral > alternate."""
    if not isinstance(variant_or_meta, dict) or variant_or_meta.get("state") == "deferred":
        return "neutral"
    meta = variant_or_meta.get("metadata") if isinstance(variant_or_meta.get("metadata"), dict) else variant_or_meta
    role = str(meta.get("audio_language_role") or "").strip().lower()
    if role == "main":
        return "main"
    if role == "alternate":
        return "alternate"
    hint = f"{variant_or_meta.get('label') or ''} {variant_or_meta.get('id') or ''} {variant_or_meta.get('title') or ''}"
    if _DUBBED_AUDIO_RE.search(hint):
        return "alternate"
    if _ORIGINAL_AUDIO_RE.search(hint):
        return "main"
    return "neutral"


def audio_track_role_rank(variant_or_meta: dict[str, Any]) -> int:
    """Numeric audio preference rank: main(2) > neutral(1) > alternate(0)."""
    role = classify_audio_track_role(variant_or_meta)
    if role == "main":
        return 2
    if role == "alternate":
        return 0
    return 1


_NON_AUDIO_EXTS = frozenset({
    "mp4", "mov", "mkv", "m4v", "ts", "m3u8",
    "jpg", "jpeg", "png", "webp", "gif", "avif", "heic", "heif",
})


def is_audio_only_variant(variant: dict[str, Any]) -> bool:
    if not isinstance(variant, dict):
        return False
    delivery = variant.get("delivery") if isinstance(variant.get("delivery"), dict) else {}
    if delivery.get("kind") in ("mux", "pair", "hls"):
        return False
    meta = variant.get("metadata") if isinstance(variant.get("metadata"), dict) else {}
    mime = str(meta.get("mime_type") or "").split(";")[0].strip().lower()
    if mime.startswith("audio/"):
        return True
    if mime.startswith(("video/", "image/")):
        return False
    ext = str(meta.get("extension") or meta.get("container") or "").strip().lower().lstrip(".")
    if ext in ("m4a", "mp3", "aac", "ogg", "opus", "flac", "wav"):
        return True
    if ext in _NON_AUDIO_EXTS:
        return False
    has_video_dims = (isinstance(meta.get("width"), (int, float)) and meta["width"] > 0) or (
        isinstance(meta.get("height"), (int, float)) and meta["height"] > 0
    )
    if not has_video_dims and not meta.get("video_codec") and (meta.get("audio_codec") or meta.get("has_audio") is True):
        return True
    return False


def _has_direct_source_url(sources: list[Any]) -> bool:
    for src in sources:
        if not isinstance(src, dict):
            continue
        if src.get("availability") == "unavailable" or src.get("access", "direct") == "relay":
            continue
        if isinstance(src.get("url"), str) and src["url"].strip():
            return True
        for fb in src.get("fallback_urls") or []:
            if isinstance(fb, str) and fb.strip():
                return True
    return False


def _extract_source_size_bytes(sources: list[Any]) -> int | None:
    for src in sources:
        if not isinstance(src, dict):
            continue
        if src.get("availability") == "unavailable":
            continue
        sb = src.get("size_bytes")
        if isinstance(sb, int) and sb > 0:
            return sb
    return None


def _extract_browser_fetch(sources: list[Any]) -> str | None:
    for src in sources:
        if not isinstance(src, dict):
            continue
        if src.get("availability") == "unavailable":
            continue
        bf = src.get("browser_fetch")
        if isinstance(bf, str) and bf.strip():
            return bf.strip()
    return None


def _variant_container(variant: dict[str, Any]) -> str:
    meta = variant.get("metadata") if isinstance(variant.get("metadata"), dict) else {}
    for key in ("extension", "container"):
        val = str(meta.get(key) or "").strip().lower().lstrip(".")
        if val:
            return val
    mime = str(meta.get("mime_type") or "").split(";")[0].strip().lower()
    if "webm" in mime:
        return "webm"
    if "mp4" in mime or "m4a" in mime:
        return "m4a" if mime.startswith("audio/") else "mp4"
    if "matroska" in mime or "mkv" in mime:
        return "mkv"
    return ""


def _is_container_compatible_audio(video_container: str, audio_container: str, audio_codec: str) -> bool:
    vc = (video_container or "").strip().lower()
    ac = (audio_container or "").strip().lower()
    codec = (audio_codec or "").strip().lower()
    if vc in ("", "mkv", "matroska"):
        return True
    if vc in ("mp4", "m4v", "mov"):
        if ac in ("m4a", "mp4", "aac", "mp3"):
            return True
        if not ac and ("mp4a" in codec or "aac" in codec):
            return True
        return False
    if vc == "webm":
        if ac in ("webm", "opus", "ogg"):
            return True
        if not ac and ("opus" in codec or "vorbis" in codec):
            return True
        return False
    return ac in ("m4a", "mp4", "aac", "")


def find_best_companion_audio(
    item: dict[str, Any] | None,
    video_variant: dict[str, Any],
    attachments: list[Any] | None = None,
) -> dict[str, Any] | None:
    """Find best container-compatible companion audio track (main > neutral > alternate, then container & bitrate)."""
    video_container = _variant_container(video_variant)
    candidates: list[tuple[tuple[int, int, int], dict[str, Any]]] = []

    def _consider(candidate: dict[str, Any], sources: list[Any]) -> None:
        if not _has_direct_source_url(sources):
            return
        meta = candidate.get("metadata") if isinstance(candidate.get("metadata"), dict) else {}
        ac = _variant_container(candidate)
        codec = str(meta.get("audio_codec") or "").lower()
        if not _is_container_compatible_audio(video_container, ac, codec):
            return
        role_rank = audio_track_role_rank(candidate)
        # Prefer M4A/MP4 for MP4/unknown containers, WebM/Opus for WebM containers
        if video_container == "webm":
            container_pref = 2 if ac in ("webm", "opus") else 1
        else:
            container_pref = 2 if ac in ("m4a", "mp4", "aac") else 1
        bitrate = int(meta.get("audio_bitrate_bps") or meta.get("bitrate_bps") or 0)
        candidates.append(((role_rank, container_pref, bitrate), candidate))

    if isinstance(item, dict):
        for var in item.get("variants") or []:
            if not isinstance(var, dict) or var.get("state") == "deferred":
                continue
            if var.get("id") == video_variant.get("id"):
                continue
            if not is_audio_only_variant(var):
                continue
            delivery = var.get("delivery") if isinstance(var.get("delivery"), dict) else {}
            if delivery.get("kind") != "file":
                continue
            _consider(var, delivery.get("sources") or [])

    item_id_str = str(item.get("id") or "").strip() if isinstance(item, dict) else ""
    for att in attachments or []:
        if not isinstance(att, dict):
            continue
        res = att.get("resource") if isinstance(att.get("resource"), dict) else {}
        if att.get("role") not in ("background_audio", "audio") and res.get("role") != "audio":
            continue
        att_id_str = str(att.get("id") or "")
        # Guard Bilibili multi-P scoped audio attachments (e.g. bilibili-audio-p2 vs item p1)
        if att_id_str.startswith("bilibili-audio-") and item_id_str:
            scoped_suffix = att_id_str[len("bilibili-audio-"):]
            if scoped_suffix and scoped_suffix != item_id_str and not item_id_str.endswith(f"-{scoped_suffix}"):
                continue
        delivery = res.get("delivery") if isinstance(res.get("delivery"), dict) else {}
        if delivery.get("kind") != "file":
            continue
        meta = dict(res.get("metadata") or {}) if isinstance(res.get("metadata"), dict) else {}
        if att.get("language") and not meta.get("audio_language"):
            meta["audio_language"] = att["language"]
        synth = {
            "id": att.get("id") or res.get("id") or "audio-attachment",
            "label": att.get("title") or att.get("language") or "Audio",
            "metadata": meta,
            "delivery": delivery,
            "_from_attachment": True,
        }
        _consider(synth, delivery.get("sources") or [])

    if not candidates:
        return None
    candidates.sort(key=lambda pair: pair[0], reverse=True)
    return candidates[0][1]


def _describe_agent_download_capability(
    variant: dict[str, Any],
    *,
    item: dict[str, Any] | None = None,
    attachments: list[Any] | None = None,
) -> dict[str, Any]:
    state = str(variant.get("state") or "ready")
    if state == "deferred":
        return {
            "mode": "deferred_resolve",
            "can_download_without_ffmpeg": False,
            "can_download_with_ffmpeg": False,
            "next_step": "Resolve deferred item first via --resolve-item / resolve_item_id.",
        }
    delivery = variant.get("delivery") if isinstance(variant.get("delivery"), dict) else {}
    kind = delivery.get("kind")
    meta = variant.get("metadata") if isinstance(variant.get("metadata"), dict) else {}
    audio_only = is_audio_only_variant(variant)

    if kind == "file":
        if not _has_direct_source_url(delivery.get("sources") or []):
            return {
                "mode": "not_direct_downloadable",
                "can_download_without_ffmpeg": False,
                "can_download_with_ffmpeg": False,
                "next_step": "No direct CDN URL available (relay-only or unavailable); use Web or Chrome MV3 extension.",
            }
        if not audio_only and meta.get("has_audio") is False:
            comp = find_best_companion_audio(item, variant, attachments)
            cap: dict[str, Any] = {
                "mode": "split_video_only",
                "can_download_without_ffmpeg": True,
                "can_download_with_ffmpeg": True,
                "has_playable_audio_without_ffmpeg": False,
                "has_playable_audio_with_ffmpeg": comp is not None,
            }
            if comp is not None:
                comp_meta = comp.get("metadata") if isinstance(comp.get("metadata"), dict) else {}
                cap["companion_audio_variant_id"] = comp.get("id")
                if comp_meta.get("audio_language"):
                    cap["companion_audio_language"] = comp_meta["audio_language"]
                cap["companion_audio_role"] = classify_audio_track_role(comp)
                cap["next_step"] = (
                    "Pass --allow-ffmpeg (or mux_with_ffmpeg=true in MCP) to auto-mux with companion audio; "
                    "without ffmpeg, only the silent video stream will be downloaded."
                )
            else:
                cap["next_step"] = "Video-only stream without a compatible companion audio track."
            return cap
        return {
            "mode": "direct_file",
            "can_download_without_ffmpeg": True,
            "can_download_with_ffmpeg": True,
            "has_playable_audio_without_ffmpeg": (True if audio_only or meta.get("has_audio") is True else None),
        }

    if kind == "mux":
        resources = delivery.get("resources") or []
        v_res = next((r for r in resources if isinstance(r, dict) and r.get("role") == "video"), None)
        a_res = next((r for r in resources if isinstance(r, dict) and r.get("role") == "audio"), None)
        v_ok = bool(v_res and _has_direct_source_url((v_res.get("delivery") or {}).get("sources") or []))
        a_ok = bool(a_res and _has_direct_source_url((a_res.get("delivery") or {}).get("sources") or []))
        if not (v_ok and a_ok):
            return {
                "mode": "not_direct_downloadable",
                "can_download_without_ffmpeg": False,
                "can_download_with_ffmpeg": False,
                "next_step": "Mux variant is missing direct video or audio CDN URLs.",
            }
        return {
            "mode": "mux_requires_ffmpeg",
            "can_download_without_ffmpeg": False,
            "can_download_with_ffmpeg": True,
            "has_playable_audio_with_ffmpeg": True,
            "next_step": "Pass --allow-ffmpeg (or mux_with_ffmpeg=true in MCP) to merge video and audio locally.",
        }

    if kind == "hls":
        if not _has_direct_source_url(delivery.get("sources") or []):
            return {
                "mode": "not_direct_downloadable",
                "can_download_without_ffmpeg": False,
                "can_download_with_ffmpeg": False,
                "next_step": "HLS variant has no direct playlist URL.",
            }
        return {
            "mode": "hls_builtin_or_ffmpeg",
            "can_download_without_ffmpeg": True,
            "can_download_with_ffmpeg": True,
            "next_step": "Download directly via builtin HLS engine, or pass --hls-engine ffmpeg --allow-ffmpeg to remux cleanly to MP4.",
        }

    if kind == "pair":
        resources = [r for r in (delivery.get("resources") or []) if isinstance(r, dict) and (r.get("delivery") or {}).get("kind") == "file"]
        if not resources or not all(_has_direct_source_url((r.get("delivery") or {}).get("sources") or []) for r in resources):
            return {
                "mode": "not_direct_downloadable",
                "can_download_without_ffmpeg": False,
                "can_download_with_ffmpeg": False,
                "next_step": "Pair variant is missing direct CDN URLs.",
            }
        return {
            "mode": "pair_direct",
            "can_download_without_ffmpeg": True,
            "can_download_with_ffmpeg": True,
        }

    return {
        "mode": "unsupported_delivery",
        "can_download_without_ffmpeg": False,
        "can_download_with_ffmpeg": False,
        "next_step": f"Delivery kind '{kind}' is not supported for local Agent download.",
    }


def _summarize_variant(
    variant: dict[str, Any],
    *,
    item: dict[str, Any] | None = None,
    attachments: list[Any] | None = None,
) -> dict[str, Any]:
    meta = variant.get("metadata") if isinstance(variant.get("metadata"), dict) else {}
    delivery = variant.get("delivery") if isinstance(variant.get("delivery"), dict) else {}
    sources = delivery.get("sources") if isinstance(delivery.get("sources"), list) else []
    resources = delivery.get("resources") if isinstance(delivery.get("resources"), list) else []
    out: dict[str, Any] = {
        "id": variant.get("id"),
        "label": variant.get("label"),
        "state": variant.get("state", "ready"),
        "delivery_kind": delivery.get("kind"),
        "source_count": len(sources) if sources else len(resources),
        "is_audio_only": is_audio_only_variant(variant),
    }
    for key in (
        "width", "height", "fps", "has_audio", "video_codec", "audio_codec",
        "extension", "mime_type", "audio_language", "audio_language_role",
        "bitrate_bps", "video_bitrate_bps", "audio_bitrate_bps",
        "hdr_type", "audio_channels",
    ):
        if key in meta:
            out[key] = meta[key]
    if variant.get("provenance"):
        out["provenance"] = variant["provenance"]

    size_bytes = meta.get("size_bytes") if isinstance(meta.get("size_bytes"), int) and meta["size_bytes"] > 0 else None
    if size_bytes is None and sources:
        size_bytes = _extract_source_size_bytes(sources)
    elif size_bytes is None and resources:
        part_sizes = [
            _extract_source_size_bytes((r.get("delivery") or {}).get("sources") or [])
            for r in resources
            if isinstance(r, dict)
        ]
        if part_sizes and all(isinstance(s, int) and s > 0 for s in part_sizes):
            size_bytes = sum(s for s in part_sizes if s is not None)
    if size_bytes is not None:
        out["size_bytes"] = size_bytes

    browser_fetch = _extract_browser_fetch(sources)
    if browser_fetch is None and resources:
        for res in resources:
            if isinstance(res, dict):
                bf = _extract_browser_fetch((res.get("delivery") or {}).get("sources") or [])
                if bf == "blocked":
                    browser_fetch = "blocked"
                    break
                if bf and browser_fetch is None:
                    browser_fetch = bf
    if browser_fetch is not None:
        out["browser_fetch"] = browser_fetch

    out["agent_download"] = _describe_agent_download_capability(variant, item=item, attachments=attachments)
    return out


def _summarize_subtitles(attachments: list[Any]) -> list[dict[str, Any]]:
    tracks: list[dict[str, Any]] = []
    for att in attachments:
        if not isinstance(att, dict) or att.get("role") != "subtitle":
            continue
        res = att.get("resource") if isinstance(att.get("resource"), dict) else {}
        meta = res.get("metadata") if isinstance(res.get("metadata"), dict) else {}
        delivery = res.get("delivery") if isinstance(res.get("delivery"), dict) else {}
        sources = delivery.get("sources") if isinstance(delivery.get("sources"), list) else []
        primary_url = sources[0].get("url") if sources and isinstance(sources[0], dict) else None
        tracks.append({
            "id": att.get("id"),
            "language": att.get("language") or "",
            "title": att.get("title") or att.get("language") or "",
            "track_kind": att.get("track_kind") or "unknown",
            "format": meta.get("extension") or meta.get("container") or "",
            "mime_type": meta.get("mime_type") or "",
            "url": primary_url,
        })
    return tracks


def _summarize_audio_attachments(attachments: list[Any]) -> list[dict[str, Any]]:
    tracks: list[dict[str, Any]] = []
    for att in attachments:
        if not isinstance(att, dict) or att.get("role") not in ("audio", "background_audio"):
            continue
        res = att.get("resource") if isinstance(att.get("resource"), dict) else {}
        meta = res.get("metadata") if isinstance(res.get("metadata"), dict) else {}
        delivery = res.get("delivery") if isinstance(res.get("delivery"), dict) else {}
        delivery_kind = str(delivery.get("kind") or "").strip().lower()
        sources = delivery.get("sources") if isinstance(delivery.get("sources"), list) else []
        entry: dict[str, Any] = {
            "id": att.get("id"),
            "role": att.get("role"),
            "language": att.get("language") or meta.get("audio_language") or "",
            "title": att.get("title") or att.get("language") or "",
            "format": meta.get("extension") or meta.get("container") or "",
            "has_direct_url": _has_direct_source_url(sources),
        }
        if delivery_kind:
            entry["delivery_kind"] = delivery_kind
        if meta.get("audio_language_role"):
            entry["audio_language_role"] = meta["audio_language_role"]
        if meta.get("bitrate_bps") or meta.get("audio_bitrate_bps"):
            entry["bitrate_bps"] = meta.get("audio_bitrate_bps") or meta.get("bitrate_bps")
        tracks.append(entry)
    return tracks


def _redact_secrets_only(text: str, extra_secrets: Sequence[str] = ()) -> str:
    """Strip env/extra Bearer secrets without mangling benign public URLs inside post captions."""
    out = str(text or "")
    env_vals = [(os.environ.get(k) or "").strip() for k in ("DOKITOOL_API_TOKEN", "DOKITOOL_OWNER_TOKEN")]
    for secret in sorted(
        {s.strip() for s in (*extra_secrets, *env_vals) if isinstance(s, str) and len(s.strip()) >= 8},
        key=len,
        reverse=True,
    ):
        out = out.replace(secret, "[REDACTED_TOKEN]")
    return _TOKEN_BEARER_RE.sub("Bearer [REDACTED]", out)


def _extract_statistics(data: dict[str, Any]) -> dict[str, int] | None:
    """Extract known integer engagement counts from Unified-v1 data.statistics."""
    raw = data.get("statistics")
    if not isinstance(raw, dict):
        return None
    out: dict[str, int] = {}
    for key in ("plays", "views", "likes", "comments", "shares", "saves"):
        entry = raw.get(key)
        if isinstance(entry, dict):
            state = str(entry.get("state") or "known").strip().lower()
            val = entry.get("value")
            if state != "unverified" and type(val) is int and val >= 0:
                out[key] = val
        elif type(entry) is int and entry >= 0:
            out[key] = entry
    return out or None


def _clip_text(value: Any, max_chars: int) -> str:
    text = str(value or "").strip()
    if not text or max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    if max_chars <= 3:
        return text[:max_chars]
    return text[: max_chars - 3].rstrip() + "..."


MAX_DIGEST_TITLE_CHARS = 300
MAX_DIGEST_AUTHOR_CHARS = 120
MAX_DIGEST_SOURCE_URL_CHARS = 512
MAX_DIGEST_TAG_CHARS = 80
MAX_DIGEST_ITEM_TITLE_CHARS = 240
MAX_DIGEST_ERROR_MSG_CHARS = 400
MAX_DIGEST_WARNING_MSG_CHARS = 300
MAX_DIGEST_ATTACH_TITLE_CHARS = 120


def _extract_tags(
    data: dict[str, Any],
    *,
    max_tags: int = 20,
    max_tag_chars: int = MAX_DIGEST_TAG_CHARS,
    extra_secrets: Sequence[str] = (),
) -> list[str] | None:
    raw = data.get("tags")
    if not isinstance(raw, list):
        return None
    tags: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        cleaned = _clip_text(_redact_secrets_only(item.strip(), extra_secrets=extra_secrets), max_tag_chars)
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        tags.append(cleaned)
        if len(tags) >= max_tags:
            break
    return tags or None


def _summarize_groups(data: dict[str, Any]) -> list[dict[str, Any]] | None:
    """Summarize Unified-v1 groups without repeating massive item_ids arrays."""
    raw = data.get("groups")
    if not isinstance(raw, list):
        return None
    groups: list[dict[str, Any]] = []
    for grp in raw:
        if not isinstance(grp, dict):
            continue
        item_ids = grp.get("item_ids") if isinstance(grp.get("item_ids"), list) else []
        total_count = grp.get("total_count")
        if type(total_count) is not int or total_count < 0:
            total_count = len(item_ids)
        entry: dict[str, Any] = {
            "id": grp.get("id"),
            "kind": grp.get("kind"),
            "total_count": total_count,
        }
        if isinstance(grp.get("complete"), bool):
            entry["complete"] = grp["complete"]
        groups.append(entry)
    return groups or None


def _infer_item_duration_ms(item: dict[str, Any], variants: list[Any]) -> int | None:
    raw_dur = item.get("duration_ms")
    if type(raw_dur) is int and raw_dur > 0:
        return raw_dur
    for var in variants:
        if not isinstance(var, dict):
            continue
        meta = var.get("metadata") if isinstance(var.get("metadata"), dict) else {}
        dur = meta.get("duration_ms")
        if type(dur) is int and dur > 0:
            return dur
    return None


def _attachment_matches_item(att_id: str, item_id: str) -> bool:
    if att_id.startswith("bilibili-audio-") and item_id:
        scoped_suffix = att_id[len("bilibili-audio-"):]
        if scoped_suffix and scoped_suffix != item_id and not item_id.endswith(f"-{scoped_suffix}"):
            return False
    return True


def _is_downloadable_audio_attachment(att: dict[str, Any] | None) -> bool:
    """True iff `downloader.py` can directly download this attachment via `attachment_id`.

    `_select_attachment` strictly requires `resource.delivery.kind == "file"`, a
    non-empty `id`, and a direct source URL (non-`file` delivery kinds such as
    schema-valid `hls` or `segments` must remain `discovery_only`).
    """
    if not isinstance(att, dict):
        return False
    return (
        bool(str(att.get("id") or "").strip())
        and att.get("has_direct_url") is True
        and att.get("delivery_kind") == "file"
    )


def _best_direct_audio_attachment(
    item_id: str,
    audio_attachments: list[dict[str, Any]] | None,
) -> dict[str, Any] | None:
    direct_atts = [
        att for att in (audio_attachments or [])
        if isinstance(att, dict)
        and att.get("has_direct_url") is True
        and _attachment_matches_item(str(att.get("id") or ""), item_id)
    ]
    if not direct_atts:
        return None

    def _att_key(att: dict[str, Any]) -> tuple[int, int, int]:
        dl_pen = 0 if _is_downloadable_audio_attachment(att) else 1
        role_pen = 0 if att.get("role") == "audio" else 1
        br = int(att.get("bitrate_bps") or 10**9)
        return (dl_pen, role_pen, br)

    return min(direct_atts, key=_att_key)


def _download_args_for_variant(item_id: str, variant_id: Any) -> dict[str, str]:
    args: dict[str, str] = {"variant_id": str(variant_id)}
    if item_id:
        args["item_id"] = item_id
    return args


def select_asr_audio_candidate(
    item: dict[str, Any],
    summarized_variants: list[dict[str, Any]],
    audio_attachments: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Select an honest audio candidate for downstream local ASR/Whisper transcription.

    Prioritizes streams that are directly downloadable via `dokitool_download_media` /
    `dokitool-agent download`:
      1. `audio_variant` (`consumption_mode="download_variant"`)
      2. `smallest_progressive_video` (`consumption_mode="download_variant"`)
      3. `audio_attachment`: marked `consumption_mode="download_attachment"` /
         `actionable_via_download_tool=True` strictly when `delivery_kind == "file"`,
         `has_direct_url == True`, and `id` is present; otherwise surfaced honestly as
         `discovery_only` (`actionable_via_download_tool=False`) without `download_args`.
    """
    if item.get("state") == "deferred":
        return {
            "source": "none",
            "consumption_mode": "none",
            "actionable_via_download_tool": False,
            "requires_ffmpeg": False,
            "note": "Item is deferred; resolve item_id first to inspect audio streams.",
        }
    ready = [v for v in summarized_variants if v.get("state", "ready") != "deferred"]
    item_id = str(item.get("id") or "").strip()
    best_att = _best_direct_audio_attachment(item_id, audio_attachments)

    # 1. Prefer smallest direct-downloadable audio-only variant (prefer main/neutral over dubbed alternate).
    audio_variants = [
        v for v in ready
        if v.get("is_audio_only")
        and (v.get("agent_download") or {}).get("can_download_without_ffmpeg")
    ]
    if audio_variants:
        def _audio_var_key(v: dict[str, Any]) -> tuple[int, int, int, int]:
            role = classify_audio_track_role(v)
            role_penalty = 0 if role == "main" else (1 if role == "neutral" else 2)
            size = v.get("size_bytes")
            has_size = 0 if isinstance(size, int) and size > 0 else 1
            size_val = size if isinstance(size, int) and size > 0 else 10**12
            bitrate = int(v.get("audio_bitrate_bps") or v.get("bitrate_bps") or 10**9)
            return (role_penalty, has_size, size_val, bitrate)

        best_av = min(audio_variants, key=_audio_var_key)
        out: dict[str, Any] = {
            "source": "audio_variant",
            "consumption_mode": "download_variant",
            "actionable_via_download_tool": True,
            "variant_id": best_av.get("id"),
            "download_args": _download_args_for_variant(item_id, best_av.get("id")),
            "label": best_av.get("label"),
            "extension": best_av.get("extension") or "",
            "requires_ffmpeg": False,
            "note": "Direct audio-only variant selected for minimal-bandwidth ASR/Whisper download via dokitool_download_media.",
        }
        if best_av.get("audio_language"):
            out["language"] = best_av["audio_language"]
        role_val = classify_audio_track_role(best_av)
        if role_val != "neutral":
            out["role"] = role_val
        if isinstance(best_av.get("size_bytes"), int) and best_av["size_bytes"] > 0:
            out["size_bytes"] = best_av["size_bytes"]
        br = best_av.get("audio_bitrate_bps") or best_av.get("bitrate_bps")
        if isinstance(br, int) and br > 0:
            out["bitrate_bps"] = br
        return out

    # 2. Next prefer smallest direct-downloadable audible progressive/HLS video variant so the
    #    returned candidate is directly executable via `dokitool_download_media(variant_id=...)`.
    audible_videos = [
        v for v in ready
        if not v.get("is_audio_only")
        and v.get("delivery_kind") in ("file", "hls")
        and (v.get("agent_download") or {}).get("can_download_without_ffmpeg")
        and v.get("has_audio") is not False
        and item.get("type") in ("video", "audio", None)
    ]
    if audible_videos:
        def _vid_key(v: dict[str, Any]) -> tuple[int, int, int, int]:
            size = v.get("size_bytes")
            has_size = 0 if isinstance(size, int) and size > 0 else 1
            size_val = size if isinstance(size, int) and size > 0 else 10**12
            height = int(v.get("height") or 10**6)
            bitrate = int(v.get("bitrate_bps") or v.get("video_bitrate_bps") or 10**9)
            return (has_size, size_val, height, bitrate)

        best_v = min(audible_videos, key=_vid_key)
        out = {
            "source": "smallest_progressive_video",
            "consumption_mode": "download_variant",
            "actionable_via_download_tool": True,
            "variant_id": best_v.get("id"),
            "download_args": _download_args_for_variant(item_id, best_v.get("id")),
            "label": best_v.get("label"),
            "extension": best_v.get("extension") or "",
            "requires_ffmpeg": False,
            "note": "No directly downloadable audio-only variant; smallest audible video variant selected for local audio extraction/ASR via dokitool_download_media.",
        }
        if isinstance(best_v.get("height"), int) and best_v["height"] > 0:
            out["height"] = best_v["height"]
        if isinstance(best_v.get("size_bytes"), int) and best_v["size_bytes"] > 0:
            out["size_bytes"] = best_v["size_bytes"]
        if best_att is not None:
            att_id = best_att.get("id")
            att_downloadable = _is_downloadable_audio_attachment(best_att)
            att_dl_args: dict[str, str] = {}
            if att_downloadable:
                if item_id:
                    att_dl_args["item_id"] = str(item_id)
                att_dl_args["attachment_id"] = str(att_id)
            out["related_audio_attachment"] = {
                "attachment_id": att_id,
                "role": str(best_att.get("role") or "audio"),
                "format": best_att.get("format") or "",
                **({"delivery_kind": best_att["delivery_kind"]} if best_att.get("delivery_kind") else {}),
                "consumption_mode": "download_attachment" if att_downloadable else "discovery_only",
                "actionable_via_download_tool": att_downloadable,
                **({"download_args": att_dl_args} if att_downloadable else {}),
            }
        return out

    # 3. Surface item-scoped direct audio / background_audio attachments as directly downloadable
    #    via `dokitool_download_media(attachment_id=...)` strictly when `delivery_kind == "file"`
    #    and an addressable `id` is present; non-`file` delivery kinds (e.g. `hls`, `segments`)
    #    remain honest `discovery_only` candidates without `download_args`.
    if best_att is not None:
        role_name = str(best_att.get("role") or "audio")
        att_id = best_att.get("id")
        att_delivery_kind = str(best_att.get("delivery_kind") or "")
        att_downloadable = _is_downloadable_audio_attachment(best_att)
        bgm_hint = (
            " (may be music/BGM or full soundtrack depending on platform)"
            if role_name != "audio"
            else ""
        )
        if att_downloadable:
            att_dl_args = {"attachment_id": str(att_id)}
            if item_id:
                att_dl_args["item_id"] = str(item_id)
            out = {
                "source": "audio_attachment",
                "consumption_mode": "download_attachment",
                "actionable_via_download_tool": True,
                "attachment_id": att_id,
                "download_args": att_dl_args,
                "attachment_role": role_name,
                "delivery_kind": "file",
                "format": best_att.get("format") or "",
                "requires_ffmpeg": False,
                "note": (
                    f"Direct {role_name} attachment selected for lightweight ASR/audio download "
                    f"via dokitool_download_media(attachment_id=...){bgm_hint}."
                ),
            }
        else:
            non_file_reason = (
                f"with unsupported delivery kind '{att_delivery_kind}'"
                if att_delivery_kind and att_delivery_kind != "file"
                else "without a stable attachment id"
            )
            out = {
                "source": "audio_attachment",
                "consumption_mode": "discovery_only",
                "actionable_via_download_tool": False,
                "attachment_id": att_id if att_id else None,
                "attachment_role": role_name,
                **({"delivery_kind": att_delivery_kind} if att_delivery_kind else {}),
                "format": best_att.get("format") or "",
                "requires_ffmpeg": False,
                "note": (
                    f"Direct {role_name} attachment discovered {non_file_reason}{bgm_hint} "
                    "(discovery_only; dokitool_download_media(attachment_id=...) supports direct 'file' attachments only)."
                ),
            }
        if best_att.get("language"):
            out["language"] = best_att["language"]
        if isinstance(best_att.get("bitrate_bps"), int) and best_att["bitrate_bps"] > 0:
            out["bitrate_bps"] = best_att["bitrate_bps"]
        return out

    return {
        "source": "none",
        "consumption_mode": "none",
        "actionable_via_download_tool": False,
        "requires_ffmpeg": False,
        "note": "No direct-downloadable audio-bearing stream available for this item.",
    }


def _recommend_item_selection(
    item: dict[str, Any],
    summarized_variants: list[dict[str, Any]],
    audio_attachments: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if item.get("state") == "deferred":
        return {
            "default_variant_id": None,
            "selection_reason": "deferred",
            "best_with_ffmpeg_variant_id": None,
            "asr_audio_candidate": select_asr_audio_candidate(item, summarized_variants, audio_attachments),
        }
    ready = [v for v in summarized_variants if v.get("state", "ready") != "deferred"]
    default_sel = item.get("default")
    default_vid = default_sel.get("variant_id") if isinstance(default_sel, dict) else None
    default_id: str | None = None
    reason = "none"

    if default_vid and any(v.get("id") == default_vid for v in ready):
        default_id = str(default_vid)
        reason = "server_default"
    else:
        audible_file = next(
            (
                v for v in ready
                if v.get("delivery_kind") == "file"
                and (v.get("agent_download") or {}).get("can_download_without_ffmpeg")
                and not v.get("is_audio_only")
                and v.get("has_audio") is not False
            ),
            None,
        )
        if audible_file:
            default_id = str(audible_file.get("id"))
            reason = "audible_direct_fallback"
        else:
            # Direct-URL-first fallback aligned strictly with downloader._select_variant
            for direct_only in (True, False):
                for kind, r_name in (("pair", "pair_fallback"), ("hls", "hls_fallback"), ("mux", "mux_requires_ffmpeg"), ("file", "file_fallback")):
                    match = next(
                        (
                            v for v in ready
                            if v.get("delivery_kind") == kind
                            and (
                                not direct_only
                                or bool((v.get("agent_download") or {}).get("can_download_with_ffmpeg"))
                            )
                        ),
                        None,
                    )
                    if match:
                        default_id = str(match.get("id"))
                        reason = r_name
                        break
                if default_id is not None:
                    break

    # Best quality variant achievable with --allow-ffmpeg (includes mux & split_video_only+audio)
    def _quality_score(v: dict[str, Any]) -> tuple[int, int, int, int, int]:
        cap = v.get("agent_download") or {}
        if not cap.get("can_download_with_ffmpeg"):
            return (-1, 0, 0, 0, 0)
        if v.get("is_audio_only"):
            return (0, audio_track_role_rank(v), 0, 0, int(v.get("audio_bitrate_bps") or v.get("bitrate_bps") or 0))
        has_sound = 1 if (
            cap.get("has_playable_audio_with_ffmpeg") is True
            or cap.get("has_playable_audio_without_ffmpeg") is True
            or v.get("delivery_kind") == "mux"
            or v.get("has_audio") is not False
        ) else 0
        height = int(v.get("height") or 0)
        fps = int(v.get("fps") or 0)
        bitrate = int(v.get("bitrate_bps") or v.get("video_bitrate_bps") or 0)
        return (1, has_sound, height, fps, bitrate)

    best_ffmpeg = max(ready, key=_quality_score, default=None)
    best_ffmpeg_id = (
        str(best_ffmpeg.get("id"))
        if best_ffmpeg and _quality_score(best_ffmpeg)[0] >= 0
        else default_id
    )
    return {
        "default_variant_id": default_id,
        "selection_reason": reason,
        "best_with_ffmpeg_variant_id": best_ffmpeg_id,
        "asr_audio_candidate": select_asr_audio_candidate(item, summarized_variants, audio_attachments),
    }


def _clean_warnings(envelope: dict[str, Any], extra_secrets: Sequence[str] = ()) -> list[dict[str, Any]]:
    raw_warnings = envelope.get("warnings")
    if not isinstance(raw_warnings, list):
        return []
    cleaned_warnings: list[dict[str, Any]] = []
    seen_warnings: set[tuple[str, str, str]] = set()
    for warn in raw_warnings:
        if not isinstance(warn, dict):
            continue
        w_code = str(warn.get("code") or "").strip()
        w_msg = redact_sensitive(str(warn.get("message") or "").strip(), extra_secrets=extra_secrets)
        if not w_code or not w_msg:
            continue
        w_item = str(warn.get("item_id") or "").strip()
        dedupe_key = (w_code, w_item, w_msg)
        if dedupe_key in seen_warnings:
            continue
        seen_warnings.add(dedupe_key)
        w_entry: dict[str, Any] = {"code": w_code, "message": w_msg}
        if w_item:
            w_entry["item_id"] = w_item
        cleaned_warnings.append(w_entry)
        if len(cleaned_warnings) >= 12:
            break
    return cleaned_warnings


def summarize_parse_result(
    envelope: dict[str, Any],
    *,
    include_raw: bool = False,
    extra_secrets: Sequence[str] = (),
    item_offset: int = 0,
    item_limit: int | None = None,
) -> dict[str, Any]:
    """Produce a normalized, agent-friendly view of a unified-v1 parse/resolve envelope."""
    if type(item_offset) is not int or item_offset < 0:
        raise ValueError("item_offset must be a non-negative integer")
    if item_limit is not None and (type(item_limit) is not int or item_limit < 1):
        raise ValueError("item_limit must be a positive integer")

    data = envelope.get("data") if isinstance(envelope.get("data"), dict) else {}
    raw_items = [it for it in (data.get("items") or []) if isinstance(it, dict)]
    attachments = data.get("attachments") if isinstance(data.get("attachments"), list) else []
    audio_attachments = _summarize_audio_attachments(attachments)

    sliced_items = raw_items[item_offset:] if item_offset else raw_items
    if item_limit is not None:
        sliced_items = sliced_items[:item_limit]

    items_summary: list[dict[str, Any]] = []
    for item in sliced_items:
        variants = item.get("variants") if isinstance(item.get("variants"), list) else []
        summarized_variants = [
            _summarize_variant(v, item=item, attachments=attachments)
            for v in variants
            if isinstance(v, dict)
        ]
        entry: dict[str, Any] = {
            "id": item.get("id"),
            "type": item.get("type"),
            "state": item.get("state", "ready"),
            "title": item.get("title"),
            "duration_ms": _infer_item_duration_ms(item, variants),
            "default": item.get("default"),
            "recommended_selection": _recommend_item_selection(item, summarized_variants, audio_attachments),
            "variants": summarized_variants,
        }
        if item.get("resolve_url"):
            entry["resolve_url"] = item["resolve_url"]
        if item.get("default_unavailable_reason"):
            entry["default_unavailable_reason"] = item["default_unavailable_reason"]
        if isinstance(item.get("error"), dict):
            entry["error"] = item["error"]
        items_summary.append(entry)

    author = data.get("author") if isinstance(data.get("author"), dict) else None
    summary: dict[str, Any] = {
        "platform": data.get("platform"),
        "content_id": data.get("content_id"),
        "title": data.get("title"),
        "author": {"id": author.get("id"), "name": author.get("name")} if author else None,
        "source_url": data.get("source_url"),
        "generated_at": data.get("generated_at"),
        "refresh_url": data.get("refresh_url"),
        "default_item_id": data.get("default_item_id"),
        "items": items_summary,
        "subtitles": _summarize_subtitles(attachments),
        "audio_attachments": audio_attachments,
    }
    raw_desc = data.get("description")
    if isinstance(raw_desc, str) and raw_desc.strip():
        summary["description"] = _redact_secrets_only(raw_desc.strip(), extra_secrets=extra_secrets)
    pub = data.get("published_at")
    if isinstance(pub, str) and pub.strip():
        summary["published_at"] = pub.strip()
    tags = _extract_tags(data, extra_secrets=extra_secrets)
    if tags:
        summary["tags"] = tags
    stats = _extract_statistics(data)
    if stats:
        summary["statistics"] = stats
    groups = _summarize_groups(data)
    if groups:
        summary["groups"] = groups
    if isinstance(data.get("cover"), dict) and data["cover"].get("url"):
        summary["cover_present"] = True
    if item_offset > 0 or item_limit is not None:
        returned = len(items_summary)
        has_more = (item_offset + returned) < len(raw_items)
        summary["item_pagination"] = {
            "offset": item_offset,
            "limit": item_limit,
            "returned": returned,
            "total": len(raw_items),
            "has_more": has_more,
            "next_offset": (item_offset + returned) if has_more else None,
        }
    cleaned_warnings = _clean_warnings(envelope, extra_secrets=extra_secrets)
    if cleaned_warnings:
        summary["warnings"] = cleaned_warnings
    if include_raw:
        summary["raw"] = envelope
    return summary


def _compact_digest_item(
    item: dict[str, Any],
    *,
    attachments: list[Any],
    audio_attachments: list[dict[str, Any]],
    extra_secrets: Sequence[str] = (),
) -> dict[str, Any]:
    state = str(item.get("state") or "ready")
    variants = item.get("variants") if isinstance(item.get("variants"), list) else []
    dur_ms = _infer_item_duration_ms(item, variants)
    clean_item_title = _clip_text(
        _redact_secrets_only(str(item.get("title") or ""), extra_secrets=extra_secrets),
        MAX_DIGEST_ITEM_TITLE_CHARS,
    )

    if state == "deferred":
        entry: dict[str, Any] = {
            "id": item.get("id"),
            "type": item.get("type"),
            "state": "deferred",
        }
        if clean_item_title:
            entry["title"] = clean_item_title
        if dur_ms is not None:
            entry["duration_ms"] = dur_ms
        return entry

    summarized_variants = [
        _summarize_variant(v, item=item, attachments=attachments)
        for v in variants
        if isinstance(v, dict)
    ]
    rec = _recommend_item_selection(item, summarized_variants, audio_attachments)
    by_id = {str(v.get("id")): v for v in summarized_variants if v.get("id")}

    def _brief_variant(vid: str | None) -> dict[str, Any] | None:
        if not vid or vid not in by_id:
            return None
        v = by_id[vid]
        cap = v.get("agent_download") if isinstance(v.get("agent_download"), dict) else {}
        brief: dict[str, Any] = {
            "variant_id": v.get("id"),
            "label": _clip_text(v.get("label"), 80) or None,
            "delivery_kind": v.get("delivery_kind"),
            "agent_mode": cap.get("mode"),
        }
        for k in ("width", "height", "fps", "has_audio", "extension", "size_bytes", "browser_fetch", "audio_language", "audio_language_role"):
            if k in v and v[k] is not None:
                brief[k] = v[k]
        if cap.get("companion_audio_variant_id"):
            brief["companion_audio_variant_id"] = cap["companion_audio_variant_id"]
        return brief

    heights = sorted(
        {int(v["height"]) for v in summarized_variants if isinstance(v.get("height"), int) and v["height"] > 0},
        reverse=True,
    )
    has_direct = any(
        bool((v.get("agent_download") or {}).get("can_download_without_ffmpeg"))
        or bool((v.get("agent_download") or {}).get("can_download_with_ffmpeg"))
        for v in summarized_variants
    )

    entry = {
        "id": item.get("id"),
        "type": item.get("type"),
        "state": state,
        "variant_count": len(summarized_variants),
        "has_direct_url": has_direct,
    }
    if clean_item_title:
        entry["title"] = clean_item_title
    if dur_ms is not None:
        entry["duration_ms"] = dur_ms
    if heights:
        entry["resolutions"] = heights[:8]
    best_direct = _brief_variant(rec.get("default_variant_id"))
    if best_direct is not None:
        entry["default_variant"] = best_direct
    best_ff_id = rec.get("best_with_ffmpeg_variant_id")
    if best_ff_id and best_ff_id != rec.get("default_variant_id"):
        best_ff = _brief_variant(best_ff_id)
        if best_ff is not None:
            entry["best_with_ffmpeg"] = best_ff
    asr = rec.get("asr_audio_candidate")
    if isinstance(asr, dict) and asr.get("source") != "none":
        entry["asr_audio_candidate"] = asr
    if isinstance(item.get("error"), dict):
        raw_err = item["error"]
        clean_err: dict[str, Any] = {}
        if raw_err.get("code"):
            clean_err["code"] = _clip_text(raw_err.get("code"), 64)
        if raw_err.get("message"):
            clean_err["message"] = _clip_text(
                redact_sensitive(str(raw_err.get("message")), extra_secrets=extra_secrets),
                MAX_DIGEST_ERROR_MSG_CHARS,
            )
        if isinstance(raw_err.get("retryable"), bool):
            clean_err["retryable"] = raw_err["retryable"]
        if clean_err:
            entry["error"] = clean_err
    return entry


def build_media_digest(
    envelope: dict[str, Any],
    *,
    item_offset: int = 0,
    item_limit: int = DEFAULT_DIGEST_ITEM_LIMIT,
    max_description_chars: int = DEFAULT_DIGEST_DESC_CHARS,
    extra_secrets: Sequence[str] = (),
) -> dict[str, Any]:
    """Build a high-density, context-bounded, signed-URL-free media digest for LLM ingestion."""
    if type(item_offset) is not int or item_offset < 0:
        raise ValueError("item_offset must be a non-negative integer")
    if type(item_limit) is not int or not (1 <= item_limit <= MAX_DIGEST_ITEM_LIMIT):
        raise ValueError(f"item_limit must be an integer between 1 and {MAX_DIGEST_ITEM_LIMIT}")
    if type(max_description_chars) is not int or not (0 <= max_description_chars <= MAX_DIGEST_DESC_CHARS):
        raise ValueError(f"max_description_chars must be an integer between 0 and {MAX_DIGEST_DESC_CHARS}")

    data = envelope.get("data") if isinstance(envelope.get("data"), dict) else {}
    raw_items = [it for it in (data.get("items") or []) if isinstance(it, dict)]
    attachments = data.get("attachments") if isinstance(data.get("attachments"), list) else []
    audio_attachments = _summarize_audio_attachments(attachments)
    raw_subs = _summarize_subtitles(attachments)

    # Compact subtitle catalog with zero raw signed CDN URLs.
    compact_subs = [
        {
            "id": s.get("id"),
            "language": _clip_text(s.get("language"), 32),
            "title": _clip_text(s.get("title"), MAX_DIGEST_ATTACH_TITLE_CHARS),
            "track_kind": s.get("track_kind") or "unknown",
            "format": _clip_text(s.get("format"), 24),
        }
        for s in raw_subs
    ]
    sub_langs: list[str] = []
    for s in compact_subs:
        lang = str(s.get("language") or "").strip()
        if lang and lang not in sub_langs:
            sub_langs.append(lang)

    type_counts: dict[str, int] = {}
    ready_count = 0
    deferred_count = 0
    for it in raw_items:
        t = str(it.get("type") or "unknown")
        type_counts[t] = type_counts.get(t, 0) + 1
        if it.get("state", "ready") == "deferred":
            deferred_count += 1
        else:
            ready_count += 1

    # Paginate items and ensure default/active ready item is never hidden on large multi-P sets.
    window_items = raw_items[item_offset : item_offset + item_limit]
    compact_items = [
        _compact_digest_item(
            it,
            attachments=attachments,
            audio_attachments=audio_attachments,
            extra_secrets=extra_secrets,
        )
        for it in window_items
    ]
    window_ids = {str(it.get("id") or "") for it in window_items}
    default_item_id = data.get("default_item_id")
    focused_item_raw = (
        next((it for it in raw_items if it.get("id") == default_item_id), None)
        if default_item_id
        else next((it for it in raw_items if it.get("state", "ready") != "deferred"), None)
    )
    focused_compact: dict[str, Any] | None = None
    if focused_item_raw is not None:
        fid = str(focused_item_raw.get("id") or "")
        if fid and fid not in window_ids:
            focused_compact = _compact_digest_item(
                focused_item_raw,
                attachments=attachments,
                audio_attachments=audio_attachments,
                extra_secrets=extra_secrets,
            )

    primary_duration_ms: int | None = None
    if focused_item_raw is not None:
        primary_duration_ms = _infer_item_duration_ms(
            focused_item_raw,
            focused_item_raw.get("variants") if isinstance(focused_item_raw.get("variants"), list) else [],
        )
    elif compact_items:
        primary_duration_ms = compact_items[0].get("duration_ms")

    author = data.get("author") if isinstance(data.get("author"), dict) else None
    raw_src_url = data.get("source_url")
    safe_src_url = (
        _clip_text(_redact_secrets_only(raw_src_url, extra_secrets=extra_secrets), MAX_DIGEST_SOURCE_URL_CHARS)
        if isinstance(raw_src_url, str) and raw_src_url.strip()
        else None
    )
    safe_author: dict[str, Any] | None = None
    if author:
        safe_author = {
            "id": _clip_text(author.get("id"), MAX_DIGEST_AUTHOR_CHARS) or None,
            "name": _clip_text(
                _redact_secrets_only(str(author.get("name") or ""), extra_secrets=extra_secrets),
                MAX_DIGEST_AUTHOR_CHARS,
            ) or None,
        }
    digest: dict[str, Any] = {
        "platform": data.get("platform"),
        "content_id": _clip_text(data.get("content_id"), 128) or None,
        "title": _clip_text(
            _redact_secrets_only(str(data.get("title") or ""), extra_secrets=extra_secrets),
            MAX_DIGEST_TITLE_CHARS,
        ) or None,
        "author": safe_author,
        "source_url": safe_src_url,
        "default_item_id": default_item_id,
    }
    pub = data.get("published_at")
    if isinstance(pub, str) and pub.strip():
        digest["published_at"] = _clip_text(pub, 64)
    if primary_duration_ms is not None:
        digest["duration_ms"] = primary_duration_ms

    raw_desc = data.get("description")
    if isinstance(raw_desc, str) and raw_desc.strip() and max_description_chars > 0:
        clean_desc = _redact_secrets_only(raw_desc.strip(), extra_secrets=extra_secrets)
        if len(clean_desc) > max_description_chars:
            digest["description"] = clean_desc[:max_description_chars].rstrip() + "..."
            digest["description_truncated"] = True
            digest["description_total_chars"] = len(clean_desc)
        else:
            digest["description"] = clean_desc

    tags = _extract_tags(data, extra_secrets=extra_secrets)
    if tags:
        digest["tags"] = tags
    stats = _extract_statistics(data)
    if stats:
        digest["statistics"] = stats
    groups = _summarize_groups(data)
    if groups:
        digest["groups"] = groups

    digest["media_overview"] = {
        "items_total": len(raw_items),
        "ready_count": ready_count,
        "deferred_count": deferred_count,
        "types": type_counts,
        "has_subtitles": bool(compact_subs),
        "subtitle_count": len(compact_subs),
        "subtitle_languages": sub_langs[:16],
        "has_manual_subtitles": any(s.get("track_kind") == "manual" for s in compact_subs),
        "has_audio_attachments": bool(audio_attachments),
        "cover_present": bool(isinstance(data.get("cover"), dict) and data["cover"].get("url")),
    }
    if focused_compact is not None:
        digest["focused_item"] = focused_compact
    digest["items"] = compact_items
    returned = len(compact_items)
    has_more = (item_offset + returned) < len(raw_items)
    digest["item_pagination"] = {
        "offset": item_offset,
        "limit": item_limit,
        "returned": returned,
        "total": len(raw_items),
        "has_more": has_more,
        "next_offset": (item_offset + returned) if has_more else None,
    }
    if compact_subs:
        digest["subtitles"] = compact_subs[:16]
        if len(compact_subs) > 16:
            digest["subtitles_truncated"] = True
    if audio_attachments:
        digest["audio_attachments"] = [
            {
                **att,
                "title": _clip_text(att.get("title"), MAX_DIGEST_ATTACH_TITLE_CHARS),
            }
            for att in audio_attachments[:8]
        ]

    cleaned_warnings = [
        {
            **w,
            "code": _clip_text(w.get("code"), 64),
            "message": _clip_text(w.get("message"), MAX_DIGEST_WARNING_MSG_CHARS),
        }
        for w in _clean_warnings(envelope, extra_secrets=extra_secrets)
    ]
    if cleaned_warnings:
        digest["warnings"] = cleaned_warnings

    # Concise, honest next-action hints strictly aligned with real tool capabilities.
    next_actions: list[str] = []
    if compact_subs:
        next_actions.append(
            "Call dokitool_extract_subtitles (prefer format='timestamped' with start_sec/end_sec or max_chars) to read spoken transcript."
        )
    else:
        primary_item = focused_compact or next(
            (it for it in compact_items if it.get("state") != "deferred"),
            (compact_items[0] if compact_items else None),
        )
        asr_cand = primary_item.get("asr_audio_candidate") if isinstance(primary_item, dict) else None
        if isinstance(asr_cand, dict) and asr_cand.get("source") and asr_cand.get("source") != "none":
            if asr_cand.get("actionable_via_download_tool") is True and asr_cand.get("variant_id"):
                dl_args = asr_cand.get("download_args") if isinstance(asr_cand.get("download_args"), dict) else {}
                vid = dl_args.get("variant_id") or asr_cand.get("variant_id")
                iid = dl_args.get("item_id")
                arg_hint = f"variant_id='{vid}'" + (f", item_id='{iid}'" if iid else "")
                next_actions.append(
                    f"No public subtitle tracks; if write mode is enabled, call dokitool_download_media({arg_hint}) "
                    f"(asr_audio_candidate source={asr_cand['source']}) for lightweight local ASR/Whisper input."
                )
            elif asr_cand.get("actionable_via_download_tool") is True and asr_cand.get("attachment_id"):
                dl_args = asr_cand.get("download_args") if isinstance(asr_cand.get("download_args"), dict) else {}
                aid = dl_args.get("attachment_id") or asr_cand.get("attachment_id")
                iid = dl_args.get("item_id")
                arg_hint = f"attachment_id='{aid}'" + (f", item_id='{iid}'" if iid else "")
                next_actions.append(
                    f"No public subtitle tracks; if write mode is enabled, call dokitool_download_media({arg_hint}) "
                    "(asr_audio_candidate source=audio_attachment, no ffmpeg required) for lightweight local ASR/Whisper input."
                )
            elif asr_cand.get("source") == "audio_attachment":
                ff_hint = ""
                if isinstance(primary_item, dict) and isinstance(primary_item.get("best_with_ffmpeg"), dict):
                    ff_vid = primary_item["best_with_ffmpeg"].get("variant_id")
                    if ff_vid:
                        ff_hint = f" or mux variant_id='{ff_vid}' with --allow-ffmpeg,"
                disc_reason = (
                    f"unsupported delivery kind '{asr_cand.get('delivery_kind')}'"
                    if asr_cand.get("delivery_kind") and asr_cand.get("delivery_kind") != "file"
                    else "missing addressable attachment_id"
                )
                next_actions.append(
                    "No public subtitle tracks; asr_audio_candidate is a discovery_only audio_attachment "
                    f"({disc_reason};"
                    f"{ff_hint} use Web / official Chrome MV3 extension for standalone audio)."
                )
    if len(raw_items) > 1:
        if len(raw_items) <= 20:
            next_actions.append(
                f"Work contains {len(raw_items)} items; if write mode is enabled, pass all_items=true (or explicit item_ids) to dokitool_download_media to download the whole set in one parse."
            )
        else:
            next_actions.append(
                f"Work contains {len(raw_items)} items; pass explicit item_ids (up to 20 per call) to dokitool_download_media instead of all_items."
            )
    if deferred_count > 0:
        next_actions.append(
            "Use resolve_item_id with dokitool_inspect_media or dokitool_parse_media to inspect a specific deferred episode."
        )
    if next_actions:
        digest["next_actions"] = next_actions
    return digest


def triage_media_urls(
    client: DokiToolClient,
    urls: Sequence[str],
    *,
    platform: str | None = None,
    max_workers: int = 2,
    max_urls: int = MAX_TRIAGE_URLS_CLI,
    extra_secrets: Sequence[str] = (),
) -> dict[str, Any]:
    """Clean, deduplicate, and triage multiple share URLs/texts with bounded concurrency.

    On HTTP 401 (`DokiToolAuthError`), stops dispatching remaining queued tasks and cancels
    pending futures where possible; already in-flight requests (up to `max_workers`) may finish
    before the batch fails closed by re-raising `DokiToolAuthError`.
    """
    if not isinstance(urls, Sequence) or isinstance(urls, (str, bytes, bytearray)):
        raise ValueError("urls must be a non-empty list of URL or share-text strings")
    allowed_max_workers = max_triage_workers_for_client(client)
    if type(max_workers) is not int or not (1 <= max_workers <= allowed_max_workers):
        if allowed_max_workers < MAX_TRIAGE_WORKERS_AUTH:
            raise ValueError(
                f"max_workers must be an integer between 1 and {allowed_max_workers} "
                f"(anonymous hosted cap; set DOKITOOL_API_TOKEN to unlock up to {MAX_TRIAGE_WORKERS_AUTH})"
            )
        raise ValueError(f"max_workers must be an integer between 1 and {allowed_max_workers}")
    if type(max_urls) is not int or max_urls < 1:
        raise ValueError("max_urls must be a positive integer")

    max_raw_inputs = max(max_urls * 2, 40)
    if len(urls) > max_raw_inputs:
        raise ValueError(f"Too many submitted URLs ({len(urls)}); maximum raw entries allowed is {max_raw_inputs}")

    cleaned_inputs: list[str] = []
    seen: set[str] = set()
    duplicate_count = 0
    for raw in urls:
        if not isinstance(raw, str):
            raise ValueError("Every entry in urls must be a string")
        text = raw.strip()
        if not text:
            continue
        if len(text) > MAX_URL_LENGTH:
            raise ValueError(f"URL/share text entry exceeds maximum length ({MAX_URL_LENGTH} chars)")
        if text in seen:
            duplicate_count += 1
            continue
        seen.add(text)
        cleaned_inputs.append(text)

    if not cleaned_inputs:
        raise ValueError("Provide at least one non-empty URL or share text")
    if len(cleaned_inputs) > max_urls:
        raise ValueError(f"Too many unique URLs ({len(cleaned_inputs)}); maximum allowed is {max_urls}")

    secrets_tuple = tuple(extra_secrets) or (client._extra_secrets() if hasattr(client, "_extra_secrets") else ())
    auth_abort = threading.Event()
    auth_error_holder: list[DokiToolAuthError] = []
    auth_lock = threading.Lock()
    results_by_idx: dict[int, dict[str, Any]] = {}

    def _preview_input(raw_text: str) -> str:
        safe = redact_sensitive(raw_text, extra_secrets=secrets_tuple)
        return safe if len(safe) <= 120 else safe[:117].rstrip() + "..."

    def _run_one(idx: int, target: str) -> tuple[int, dict[str, Any] | None]:
        if auth_abort.is_set():
            return idx, None
        try:
            env = client.parse(target, platform=platform)
            data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else None
            if data is None:
                raise DokiToolAPIError(200, "INVALID_RESPONSE", "Server returned OK envelope without a valid data object")
            digest = build_media_digest(
                env,
                item_offset=0,
                item_limit=3,
                max_description_chars=280,
                extra_secrets=secrets_tuple,
            )
            overview = digest.get("media_overview") or {}
            first_ready = digest.get("focused_item") or next(
                (it for it in (digest.get("items") or []) if it.get("state") != "deferred"),
                None,
            )
            asr = (first_ready or {}).get("asr_audio_candidate") if isinstance(first_ready, dict) else None
            row: dict[str, Any] = {
                "index": idx,
                "input_preview": _preview_input(target),
                "status": "ok",
                "platform": digest.get("platform"),
                "content_id": digest.get("content_id"),
                "title": digest.get("title"),
                "author": (digest.get("author") or {}).get("name") if isinstance(digest.get("author"), dict) else None,
                "published_at": digest.get("published_at"),
                "duration_ms": digest.get("duration_ms"),
                "description_preview": digest.get("description"),
                "media_types": overview.get("types") or {},
                "items_total": overview.get("items_total", 0),
                "subtitle_count": overview.get("subtitle_count", 0),
                "subtitle_languages": overview.get("subtitle_languages") or [],
                "asr_audio_source": (asr.get("source") if isinstance(asr, dict) else "none"),
                "asr_audio_actionable": bool(asr.get("actionable_via_download_tool")) if isinstance(asr, dict) else False,
            }
            if digest.get("statistics"):
                row["statistics"] = digest["statistics"]
            if digest.get("warnings"):
                row["warning_count"] = len(digest["warnings"])
            return idx, row
        except DokiToolAuthError as exc:
            with auth_lock:
                if not auth_error_holder:
                    auth_error_holder.append(exc)
            auth_abort.set()
            return idx, None
        except DokiToolAPIError as exc:
            return idx, {
                "index": idx,
                "input_preview": _preview_input(target),
                "status": "error",
                "error": exc.to_error_dict(),
            }
        except (SecurityError, ValueError, OSError, RuntimeError) as exc:
            code = "SECURITY_ERROR" if isinstance(exc, SecurityError) else "INVALID_INPUT"
            return idx, {
                "index": idx,
                "input_preview": _preview_input(target),
                "status": "error",
                "error": {
                    "code": code,
                    "message": redact_sensitive(str(exc), extra_secrets=secrets_tuple),
                    "retryable": False,
                },
            }

    worker_count = min(max_workers, len(cleaned_inputs))
    if worker_count <= 1:
        for i, item_url in enumerate(cleaned_inputs):
            if auth_abort.is_set():
                break
            _, row = _run_one(i, item_url)
            if row is not None:
                results_by_idx[i] = row
    else:
        cancelled_by_abort: set[Any] = set()
        with ThreadPoolExecutor(max_workers=worker_count) as pool:
            futures = [pool.submit(_run_one, i, u) for i, u in enumerate(cleaned_inputs)]
            for fut in as_completed(futures):
                if fut in cancelled_by_abort and fut.cancelled():
                    continue
                try:
                    idx, row = fut.result()
                except CancelledError:
                    if auth_abort.is_set() and fut in cancelled_by_abort:
                        continue
                    raise
                if row is not None:
                    results_by_idx[idx] = row
                if auth_abort.is_set():
                    for pending in futures:
                        if pending not in cancelled_by_abort and pending.cancel():
                            cancelled_by_abort.add(pending)

    if auth_error_holder:
        raise auth_error_holder[0]

    ordered = [results_by_idx[i] for i in range(len(cleaned_inputs)) if i in results_by_idx]
    ok_count = sum(1 for r in ordered if r.get("status") == "ok")
    err_count = sum(1 for r in ordered if r.get("status") == "error")
    batch_status = "ok" if (ok_count > 0 and err_count == 0) else ("partial" if ok_count > 0 else "error")
    return {
        "status": batch_status,
        "submitted_count": len(urls),
        "unique_count": len(cleaned_inputs),
        "duplicate_count": duplicate_count,
        "ok_count": ok_count,
        "error_count": err_count,
        "results": ordered,
    }
