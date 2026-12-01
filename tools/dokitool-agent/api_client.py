"""Unified-v1 API client and normalized summary builders for dokitool-agent.

Zero third-party dependencies (Python 3.9+ standard library only).
"""
from __future__ import annotations

from collections import OrderedDict
import copy
import json
import random
import re
import sys
import threading
import time
from typing import Any, Callable, Sequence
import urllib.error
import urllib.parse

from security import (
    DEFAULT_API_BASE,
    DEFAULT_USER_AGENT,
    HTTPStatusError,
    MAX_JSON_BYTES,
    SafeHTTPFetcher,
    SecurityError,
    load_api_token,
    load_api_token_with_source,
    redact_sensitive,
    validate_api_base,
    validate_token,
)

SCHEMA_VERSION = "1.0"
_VALID_API_PATHS = frozenset({"/api/platforms", "/api/parse", "/api/resolve"})
_VALID_PROBE_PATHS = frozenset({"/api/platforms", "/api/parse", "/api/resolve", "/api/stats", "/api/monitor/patrol"})

_TIMEOUT_OR_NET_RE = re.compile(r"(超时|timeout|timed out|网络|network|fetch failed|failed to fetch|load failed)", re.IGNORECASE)
_EGRESS_EXTENSION_HINT_RE = re.compile(r"(tiktok|youtube|访问验证|风控|chrome|扩展|extension|egress|waf)", re.IGNORECASE)
_DUBBED_AUDIO_RE = re.compile(r"(配音|\bdub(?:bed)?\b|auto[\s_-]*dub|descriptive|description|translated)", re.IGNORECASE)
_ORIGINAL_AUDIO_RE = re.compile(r"(原声|原音|\boriginal\b)", re.IGNORECASE)


def classify_error_category(
    *,
    code: str | None = None,
    status: int | None = None,
    message: str | None = None,
) -> str:
    """Classify Unified-v1 / HTTP failures into the shared 8-category taxonomy."""
    norm_code = str(code or "").strip().upper()
    msg = str(message or "")
    if norm_code == "UNAUTHORIZED" or status == 401:
        return "auth_error"
    if norm_code == "RATE_LIMITED" or status == 429:
        return "rate_limited"
    if norm_code in ("UPSTREAM_BLOCKED", "LOGIN_REQUIRED") or status == 403:
        return "upstream_blocked"
    if norm_code in ("UPSTREAM_TIMEOUT", "BRIDGE_TIMEOUT", "NETWORK_ERROR", "IPC_ERROR") or status in (504, 0):
        return "timeout_or_network"
    if norm_code in ("CONTENT_UNAVAILABLE", "NO_MEDIA") or status == 404:
        return "content_unavailable"
    if (
        norm_code in ("SERVICE_NOT_CONFIGURED", "UPSTREAM_UNAVAILABLE", "UPSTREAM_INVALID_RESPONSE")
        or status in (503, 502)
    ):
        return "service_unavailable"
    if norm_code in ("INVALID_INPUT", "PLATFORM_MISMATCH", "UNSUPPORTED_PLATFORM") or status == 400:
        return "invalid_input"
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
) -> dict[str, Any]:
    """Return structured, honest next-step guidance aligned with Web & Chrome MV3 Extension."""
    norm_code = str(code or "").strip().upper()
    category = classify_error_category(code=norm_code, status=status, message=message)
    retry_after_val = retry_after if isinstance(retry_after, int) and retry_after >= 1 else None

    if category == "auth_error":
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
        self.guidance = build_error_guidance(
            code,
            status=status,
            message=clean_msg,
            retryable=retryable,
            retry_after=retry_after,
        )

    def to_error_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "message": self.api_message,
            "category": self.guidance["category"],
            "retryable": self.guidance["retryable"],
            "next_steps": list(self.guidance["next_steps"]),
        }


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
        sleep_fn: Callable[[float], None] = time.sleep,
        fetcher: SafeHTTPFetcher | None = None,
        parse_cache_ttl: float = 0.0,
        parse_cache_max_entries: int = 32,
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
        self._sleep = sleep_fn
        self.fetcher = fetcher or SafeHTTPFetcher(timeout=timeout, no_proxy=self.no_proxy)
        self._parse_cache_ttl = max(0.0, float(parse_cache_ttl))
        self._parse_cache_max = max(1, int(parse_cache_max_entries))
        self._parse_cache_lock = threading.Lock()
        self._parse_cache: OrderedDict[tuple[str, str], tuple[float, dict[str, Any]]] = OrderedDict()

    def _extra_secrets(self) -> tuple[str, ...]:
        return (self._token,) if self._token else ()

    def close(self) -> None:
        close_fn = getattr(self.fetcher, "close", None)
        if callable(close_fn):
            close_fn()

    def invalidate_parse_cache(self, url: str | None = None) -> None:
        with self._parse_cache_lock:
            if url is None:
                self._parse_cache.clear()
                return
            cleaned = url.strip()
            for k in [k for k in self._parse_cache if k[0] == cleaned]:
                del self._parse_cache[k]

    @property
    def has_token(self) -> bool:
        return bool(self._token)

    def _auth_headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json", "User-Agent": DEFAULT_USER_AGENT}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        return headers

    def api_get(self, path_and_query: str) -> dict[str, Any]:
        rel = _validate_api_relative_path(path_and_query)
        url = f"{self.api_base}{rel}"
        rate_attempts = 0
        transient_attempts = 0

        while True:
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
            except HTTPStatusError as exc:
                secrets_tuple = self._extra_secrets()
                code, message, retryable, retry_after = _parse_error_payload(
                    exc.body, exc.status, extra_secrets=secrets_tuple
                )
                if exc.status == 401:
                    raise DokiToolAuthError(
                        401,
                        code,
                        f"{message} (verify DOKITOOL_API_TOKEN / DOKITOOL_OWNER_TOKEN)",
                        retryable=False,
                        extra_secrets=secrets_tuple,
                    ) from exc
                if exc.status == 429:
                    rate_attempts += 1
                    if rate_attempts <= self.max_retries:
                        self._sleep(
                            _compute_backoff(rate_attempts, retry_after=retry_after, headers=exc.headers)
                        )
                        continue
                    raise DokiToolAPIError(
                        429, code, f"{message} (rate limit retries exhausted)",
                        retryable=True, retry_after=retry_after, extra_secrets=secrets_tuple,
                    ) from exc
                if exc.status == 503 and retryable and code != "SERVICE_NOT_CONFIGURED":
                    transient_attempts += 1
                    if transient_attempts <= self.max_retries:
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
                    if transient_attempts <= min(2, self.max_retries):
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
                if transient_attempts <= min(2, self.max_retries):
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

    def list_platforms(self) -> dict[str, Any]:
        qs = urllib.parse.urlencode({"schema_version": SCHEMA_VERSION})
        return self.api_get(f"/api/platforms?{qs}")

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
        cache_key = (cleaned, norm_platform)
        if use_cache:
            now = time.monotonic()
            with self._parse_cache_lock:
                entry = self._parse_cache.get(cache_key)
                if entry is not None:
                    exp, cached_payload = entry
                    if now < exp:
                        self._parse_cache.move_to_end(cache_key)
                        return copy.deepcopy(cached_payload)
                    del self._parse_cache[cache_key]
        qs = urllib.parse.urlencode(params)
        payload = self.api_get(f"/api/parse?{qs}")
        if use_cache:
            with self._parse_cache_lock:
                self._parse_cache[cache_key] = (
                    time.monotonic() + self._parse_cache_ttl,
                    copy.deepcopy(payload),
                )
                self._parse_cache.move_to_end(cache_key)
                while len(self._parse_cache) > self._parse_cache_max:
                    self._parse_cache.popitem(last=False)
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
        refresh_url = data.get("refresh_url")
        if isinstance(refresh_url, str) and refresh_url.strip():
            rel = _validate_api_relative_path(refresh_url, required_path="/api/parse", require_query=True)
            return self.api_get(rel)
        target_url = fallback_url or source_url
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
        sources = delivery.get("sources") if isinstance(delivery.get("sources"), list) else []
        entry: dict[str, Any] = {
            "id": att.get("id"),
            "role": att.get("role"),
            "language": att.get("language") or meta.get("audio_language") or "",
            "title": att.get("title") or att.get("language") or "",
            "format": meta.get("extension") or meta.get("container") or "",
            "has_direct_url": _has_direct_source_url(sources),
        }
        if meta.get("audio_language_role"):
            entry["audio_language_role"] = meta["audio_language_role"]
        if meta.get("bitrate_bps") or meta.get("audio_bitrate_bps"):
            entry["bitrate_bps"] = meta.get("audio_bitrate_bps") or meta.get("bitrate_bps")
        tracks.append(entry)
    return tracks


def _recommend_item_selection(
    item: dict[str, Any],
    summarized_variants: list[dict[str, Any]],
) -> dict[str, Any]:
    if item.get("state") == "deferred":
        return {
            "default_variant_id": None,
            "selection_reason": "deferred",
            "best_with_ffmpeg_variant_id": None,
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
    }


def summarize_parse_result(
    envelope: dict[str, Any], *, include_raw: bool = False, extra_secrets: Sequence[str] = ()
) -> dict[str, Any]:
    """Produce a compact, agent-friendly view of a unified-v1 parse/resolve envelope."""
    data = envelope.get("data") if isinstance(envelope.get("data"), dict) else {}
    raw_items = data.get("items") if isinstance(data.get("items"), list) else []
    attachments = data.get("attachments") if isinstance(data.get("attachments"), list) else []
    items_summary: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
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
            "duration_ms": item.get("duration_ms"),
            "default": item.get("default"),
            "recommended_selection": _recommend_item_selection(item, summarized_variants),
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
        "audio_attachments": _summarize_audio_attachments(attachments),
    }
    raw_warnings = envelope.get("warnings")
    if isinstance(raw_warnings, list):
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
        if cleaned_warnings:
            summary["warnings"] = cleaned_warnings
    if include_raw:
        summary["raw"] = envelope
    return summary
