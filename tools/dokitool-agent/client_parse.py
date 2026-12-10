"""Client-egress cooperative parsing for YouTube and TikTok in dokitool-agent.

Zero third-party dependencies (Python 3.9+ standard library only).

Security boundaries:
- Zero user-login cookies: upstream requests NEVER collect, read, or attach user
  cookies or DokiTool Bearer tokens (Bearer auth is sent strictly to --api-base).
- Narrow outbound host/path allowlists enforced pre-request and pre-hop before
  any socket or opt-in HTTP proxy is contacted; HTTPS-to-HTTP downgrades and
  cross-allowlist redirects fail closed.
- Bounded response reads (<= 4 MiB hydration/player, <= 256 KiB sw.js_data,
  <= 128 KiB oEmbed), Accept-Encoding: identity (no gzip/zlib dep), and strict
  projection before POST /api/youtube/finalize or POST /api/tiktok/finalize.
- Honest client-egress attribution: upstream bot-checks / Slardar WAF / sandbox
  egress failures raise structured CLIENT_EGRESS_BLOCKED or
  CLIENT_EGRESS_UNREACHABLE with egress_scope="client_egress" so they are never
  confused with DokiTool server outages.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import math
import os
import re
import threading
import time
from typing import Any, Callable, Mapping
import urllib.error
import urllib.parse

if __package__:
    from .security import (
        DEFAULT_USER_AGENT,
        HTTPStatusError,
        SecurityError,
        SizeLimitExceededError,
        is_hosted_public_api_base,
        is_tiktok_media_host,
        redact_sensitive,
    )
else:
    from security import (
        DEFAULT_USER_AGENT,
        HTTPStatusError,
        SecurityError,
        SizeLimitExceededError,
        is_hosted_public_api_base,
        is_tiktok_media_host,
        redact_sensitive,
    )

CLIENT_PARSE_MODES = ("auto", "only", "off")
CLIENT_PARSE_ENV_VAR = "DOKITOOL_AGENT_CLIENT_PARSE"
CLIENT_EGRESS_SKIP_COOLDOWN_SECONDS = 60.0
SERVER_FALLBACK_COOLDOWN_SECONDS = 60.0

YOUTUBE_SW_DATA_URL = "https://www.youtube.com/sw.js_data"
YOUTUBE_OEMBED_BASE_URL = "https://www.youtube.com/oembed"
YOUTUBE_PLAYER_API_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"
YOUTUBE_TVHTML5_USER_AGENT = (
    "Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 "
    "(KHTML, like Gecko) Version/2.4.0 TV Safari/538.1"
)
YOUTUBE_VISITOR_DATA_TTL_SECONDS = 30.0 * 60.0
YOUTUBE_CONTEXT_SAFETY_MARGIN_SECONDS = 5.0 * 60.0
YOUTUBE_CONTEXT_MAX_CACHE_SECONDS = 5.5 * 3600.0
YOUTUBE_CONTEXT_DEFAULT_CACHE_SECONDS = 10.0 * 60.0
YOUTUBE_MAX_SW_BYTES = 256 * 1024
YOUTUBE_MAX_OEMBED_BYTES = 128 * 1024
YOUTUBE_MAX_PLAYER_BYTES = 4 * 1024 * 1024
YOUTUBE_MAX_FINALIZE_BYTES = 500 * 1024
YOUTUBE_MAX_FORMAT_ENTRIES = 256
YOUTUBE_MAX_CAPTION_TRACKS = 64
YOUTUBE_MAX_TITLE_CHARS = 200
YOUTUBE_MAX_AUDIO_TRACK_NAME_CHARS = 80

TIKTOK_HYDRATION_MAX_BYTES = 4 * 1024 * 1024
TIKTOK_MAX_FINALIZE_BYTES = 500 * 1024
TIKTOK_MAX_SHORTLINK_HOPS = 3
TIKTOK_MAX_HYDRATION_HOPS = 2
TIKTOK_MAX_VIDEO_TIERS = 4
TIKTOK_PLAY302_WORKERS = 3
TIKTOK_WAF_INSPECT_CHARS = 16 * 1024
TIKTOK_MAX_DIMENSION = 16384
TIKTOK_MAX_BITRATE = 500_000_000

_TIKTOK_HYDRATION_MARKER = '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"'
_TIKTOK_HYDRATION_CLOSE = "</script>"
_TIKTOK_WAF_MARKERS = (
    "slardar_us_waf",
    "_wafchallengeid",
    "waf-jschallenge",
    "byted_acrawler",
)
_TIKTOK_UNAVAILABLE_CODES = frozenset({10204, 10216, 10221, 10222})
_TIKTOK_PARSE_HOSTS = frozenset({
    "www.tiktok.com",
    "vm.tiktok.com",
    "vt.tiktok.com",
    "m.tiktok.com",
    "tiktok.com",
})
_YOUTUBE_PARSE_PATHS = frozenset({"/sw.js_data", "/oembed", "/youtubei/v1/player"})
_YOUTUBE_ALLOWED_FORMAT_KEYS = (
    "itag",
    "url",
    "signatureCipher",
    "mimeType",
    "width",
    "height",
    "fps",
    "bitrate",
    "contentLength",
    "audioQuality",
    "audioSampleRate",
    "audioChannels",
)

_FIRST_URL_RE = re.compile(r"https?://[^\s<>\"'\\]+", re.IGNORECASE)
_TRAILING_URL_PUNCT = ".,;:!?】》」』\"'’)，。！？；："

_YT_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_YT_PLAYER_ID_RE = re.compile(r"^[0-9a-fA-F]{8}$")
_YT_TVHTML5_VERSION_RE = re.compile(r"^(?:7\.[0-9]{8}\.[0-9]{2}\.[0-9]{2}|5\.[0-9]{8})$")
_YT_VISITOR_EXACT_RE = re.compile(r"^Cg[A-Za-z0-9_-]{8,1024}(?:%3D|=)*$")
_YT_VISITOR_SEARCH_RE = re.compile(r"Cg[A-Za-z0-9_-]{8,1024}(?:%3D|=)*")
_YT_AUDIO_TRACK_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_YT_THUMB_HOST_RE = re.compile(r"^(?:i|img|[a-z0-9-]+)\.ytimg\.com$")
_YT_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")

_YT_AGE_RESTRICTED_RE = re.compile(r"confirm your age|age[\s-]*restricted|inappropriate for some users", re.IGNORECASE)
_YT_MEMBERS_ONLY_RE = re.compile(r"members[\s-]*only|join this channel|channel(?:'s)? members", re.IGNORECASE)
_YT_PRIVATE_RE = re.compile(r"private video|this video is private", re.IGNORECASE)
_YT_DESC_AUDIO_RE = re.compile(r"descriptive|description", re.IGNORECASE)
_YT_DUB_AUDIO_RE = re.compile(r"dubbed|auto-dubbed|配音", re.IGNORECASE)
_YT_ORIG_AUDIO_RE = re.compile(r"original|原声|原音", re.IGNORECASE)

_TT_USER_ITEM_RE = re.compile(r"^/@[^/?#]+/(?:video|photo)/([0-9]{5,25})$")
_TT_SHARE_ITEM_RE = re.compile(r"^/share/(?:video|photo)/([0-9]{5,25})$")
_TT_EMBED_ITEM_RE = re.compile(r"^/(?:embed/v2|player/v1)/([0-9]{5,25})$")
_TT_MOBILE_V_RE = re.compile(r"^/v/([0-9]{5,25})(?:\.html)?$")
_TT_SHORT_CODE_RE = re.compile(r"^[A-Za-z0-9_-]{4,64}$")


class CooperativeFallback(Exception):
    """Internal signal to fall back cleanly to GET /api/parse (e.g. legacy backend 404)."""


@dataclass(frozen=True)
class TikTokTarget:
    kind: str  # "item" | "shortlink"
    item_id: str
    canonical_url: str


@dataclass(frozen=True)
class YouTubeTarget:
    video_id: str
    canonical_url: str


def load_client_parse_mode(
    cli_value: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> str:
    """Resolve process-level client cooperative parse policy ('auto', 'only', or 'off')."""
    source = os.environ if env is None else env
    raw = cli_value if (cli_value is not None and str(cli_value).strip()) else source.get(CLIENT_PARSE_ENV_VAR, "auto")
    mode = str(raw or "auto").strip().lower()
    if mode not in CLIENT_PARSE_MODES:
        raise SecurityError(
            f"Invalid --client-parse / {CLIENT_PARSE_ENV_VAR} value '{mode}': expected one of {', '.join(CLIENT_PARSE_MODES)}"
        )
    return mode


def extract_first_http_url(raw_text: str) -> str:
    """Extract the first http(s) URL from a raw URL or share-text snippet."""
    if not isinstance(raw_text, str):
        return ""
    trimmed = raw_text.strip()
    if not trimmed:
        return ""
    m = _FIRST_URL_RE.search(trimmed)
    if not m:
        return ""
    candidate = m.group(0).rstrip(_TRAILING_URL_PUNCT)
    if not candidate or len(candidate) > 4096:
        return ""
    return candidate


def _has_unsafe_url_chars(raw: str) -> bool:
    return any(ord(ch) <= 0x20 or ord(ch) >= 0x7F or ch == "\\" for ch in raw)


def _validate_standard_url_parts(raw: str) -> urllib.parse.SplitResult | None:
    if not raw or len(raw) > 4096 or _has_unsafe_url_chars(raw):
        return None
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return None
    if not parsed.netloc or parsed.netloc.endswith(":"):
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    if port is not None:
        if (scheme == "https" and port != 443) or (scheme == "http" and port != 80):
            return None
    if not parsed.hostname:
        return None
    return parsed


def extract_youtube_video_target(raw_input: str) -> YouTubeTarget | None:
    """Extract and canonicalize a YouTube video target (mirrors urlpolicy.ExtractYouTubeVideoTarget)."""
    raw_url = extract_first_http_url(raw_input)
    if not raw_url or len(raw_url) > 2048:
        return None
    parsed = _validate_standard_url_parts(raw_url)
    if parsed is None:
        return None
    host = (parsed.hostname or "").lower().rstrip(".")
    trimmed_path = parsed.path.strip("/")
    segments: list[str] = []
    if trimmed_path:
        parts = trimmed_path.split("/")
        if any(not p for p in parts):
            return None
        segments = parts

    video_id = ""
    if host in ("youtu.be", "www.youtu.be"):
        if len(segments) == 1:
            video_id = segments[0]
    elif host in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"):
        if len(segments) == 1 and segments[0].lower() == "watch":
            qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
            vals = qs.get("v")
            if vals:
                video_id = vals[0]
        elif len(segments) == 2 and segments[0].lower() in ("shorts", "embed", "live", "v"):
            video_id = segments[1]
    else:
        return None

    if not _YT_VIDEO_ID_RE.match(video_id):
        return None
    return YouTubeTarget(video_id=video_id, canonical_url=f"https://www.youtube.com/watch?v={video_id}")


def extract_tiktok_target(raw_input: str) -> TikTokTarget | None:
    """Extract and canonicalize a TikTok item/shortlink target (mirrors urlpolicy.ExtractTikTokItemTarget)."""
    raw_url = extract_first_http_url(raw_input)
    if not raw_url:
        return None
    parsed = _validate_standard_url_parts(raw_url)
    if parsed is None:
        return None
    host = (parsed.hostname or "").lower().rstrip(".")
    if host != "tiktok.com" and not host.endswith(".tiktok.com"):
        return None
    clean_path = parsed.path.rstrip("/")
    if not clean_path:
        return None

    if host in ("vm.tiktok.com", "vt.tiktok.com"):
        seg = clean_path[1:] if clean_path.startswith("/") else clean_path
        if seg and "/" not in seg and _TT_SHORT_CODE_RE.match(seg):
            return TikTokTarget(kind="shortlink", item_id="", canonical_url=f"https://{host}/{seg}/")
        return None

    if clean_path.startswith("/t/"):
        seg = clean_path[3:]
        if seg and "/" not in seg and _TT_SHORT_CODE_RE.match(seg):
            return TikTokTarget(kind="shortlink", item_id="", canonical_url=f"https://www.tiktok.com/t/{seg}/")
        return None

    for pattern in (_TT_USER_ITEM_RE, _TT_SHARE_ITEM_RE, _TT_EMBED_ITEM_RE, _TT_MOBILE_V_RE):
        m = pattern.match(clean_path)
        if m:
            item_id = m.group(1)
            return TikTokTarget(
                kind="item",
                item_id=item_id,
                canonical_url=f"https://www.tiktok.com/@i/video/{item_id}",
            )
    return None


def detect_cooperative_platform(raw_input: str) -> tuple[str, YouTubeTarget | TikTokTarget] | None:
    """Return ('youtube', YouTubeTarget) or ('tiktok', TikTokTarget) when eligible, else None."""
    yt = extract_youtube_video_target(raw_input)
    if yt is not None:
        return "youtube", yt
    tt = extract_tiktok_target(raw_input)
    if tt is not None:
        return "tiktok", tt
    return None


def should_enable_cooperative_parse(
    *,
    client_parse_mode: str,
    api_base: str,
    has_token: bool,
    requested_platform: str | None,
    detected_platform: str,
) -> bool:
    """Decide whether client-egress cooperative parsing should run for this parse call.

    - Respects explicit --client-parse off / DOKITOOL_AGENT_CLIENT_PARSE=off.
    - Respects explicit contradicting --platform (lets server return 409 PLATFORM_MISMATCH).
    - Keeps anonymous callers against hosted snap.dokitool.com on the server path so
      cooperative parsing is scoped to Bearer-authenticated callers or self-hosted/loopback instances.
    """
    if client_parse_mode not in ("auto", "only"):
        return False
    req_plat = (requested_platform or "").strip().lower()
    if req_plat and req_plat != "all" and req_plat != detected_platform:
        return False
    if is_hosted_public_api_base(api_base) and not has_token:
        return False
    return True


def validate_youtube_parse_hop(url: str, hop_idx: int) -> None:
    """Enforce minimal outbound allowlist for YouTube cooperative metadata fetches."""
    if hop_idx > 0:
        raise SecurityError("Redirects are forbidden for YouTube cooperative parse endpoints")
    parsed = _validate_standard_url_parts(url)
    if parsed is None or parsed.scheme.lower() != "https" or parsed.fragment:
        raise SecurityError("Disallowed YouTube cooperative parse URL")
    host = (parsed.hostname or "").lower().rstrip(".")
    if host != "www.youtube.com" or parsed.path not in _YOUTUBE_PARSE_PATHS:
        raise SecurityError(f"YouTube cooperative parse target outside allowlist: {host}{parsed.path}")


def validate_tiktok_parse_hop(url: str, hop_idx: int) -> None:
    """Enforce minimal outbound allowlist for TikTok shortlink/hydration page fetches."""
    if hop_idx > TIKTOK_MAX_SHORTLINK_HOPS:
        raise SecurityError("TikTok cooperative parse exceeded maximum redirect hops")
    parsed = _validate_standard_url_parts(url)
    if parsed is None or parsed.scheme.lower() != "https" or parsed.fragment:
        raise SecurityError("Disallowed TikTok cooperative parse URL")
    host = (parsed.hostname or "").lower().rstrip(".")
    if host not in _TIKTOK_PARSE_HOSTS:
        raise SecurityError(f"TikTok cooperative parse host outside allowlist: {host}")


def is_tiktok_play_redirect_source_url(raw_url: str) -> bool:
    """Return True strictly for https://www.tiktok.com/aweme/v1/play/... without userinfo/custom ports."""
    if not isinstance(raw_url, str):
        return False
    trimmed = raw_url.strip()
    parsed = _validate_standard_url_parts(trimmed)
    if parsed is None or parsed.scheme.lower() != "https" or parsed.fragment:
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    return host == "www.tiktok.com" and parsed.path.startswith("/aweme/v1/play/")


def validate_tiktok_play_hop(url: str, hop_idx: int) -> None:
    """Enforce strict allowlist for TikTok /aweme/v1/play/ 302 resolution."""
    if hop_idx > 0 or not is_tiktok_play_redirect_source_url(url):
        raise SecurityError("TikTok play redirect URL outside allowlist")


def is_client_egress_fallback_error(exc: Any) -> bool:
    """Return True strictly for client-egress block/unreachability errors eligible for bounded server fallback."""
    return (
        getattr(exc, "code", None) in ("CLIENT_EGRESS_BLOCKED", "CLIENT_EGRESS_UNREACHABLE")
        and getattr(exc, "egress_scope", None) == "client_egress"
    )


def is_server_fallback_suppressed_error(exc: Any) -> bool:
    """Return True when server /api/parse fallback also failed due to upstream/capacity/network issues.

    Used to preserve the original client_egress attribution and open a bounded 60s server-fallback
    cooldown (preventing request amplification), while still surfacing authoritative server errors
    such as 401 UNAUTHORIZED, 403 FORBIDDEN, 400 INVALID_INPUT, or 404 CONTENT_UNAVAILABLE.
    """
    code = str(getattr(exc, "code", "") or "").strip().upper()
    status = getattr(exc, "status", None)
    return code in (
        "UPSTREAM_BLOCKED",
        "RATE_LIMITED",
        "SERVICE_NOT_CONFIGURED",
        "UPSTREAM_UNAVAILABLE",
        "UPSTREAM_TIMEOUT",
        "UPSTREAM_INVALID_RESPONSE",
        "NETWORK_ERROR",
    ) or status in (0, 429, 502, 503, 504)


class _InflightCoopSlot:
    """Singleflight slot coalescing concurrent cold-start context or visitorData fetches."""

    __slots__ = ("done", "generation", "value", "error")

    def __init__(self, generation: int) -> None:
        self.done = threading.Event()
        self.generation = generation
        self.value: Any = None
        self.error: BaseException | None = None


class _ServerFallbackProbe:
    """Single-leader coordinator for bounded per-platform server fallback probes."""

    __slots__ = ("done", "outcome", "suppressed_code", "terminal_error")

    def __init__(self) -> None:
        self.done = threading.Event()
        # "pending" | "healthy" | "suppressed" | "terminal_error" | "inconclusive"
        self.outcome: str = "pending"
        self.suppressed_code: str = ""
        self.terminal_error: BaseException | None = None


class CooperativeParseState:
    """Thread-safe per-client singleflight cache and bounded fallback cooldown state."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._yt_context: dict[str, tuple[float, dict[str, Any], int]] = {}
        self._yt_ctx_inflight: dict[str, _InflightCoopSlot] = {}
        self._yt_ctx_gen: dict[str, int] = {}
        self._yt_visitor_data: tuple[float, str] | None = None
        self._yt_vd_inflight: _InflightCoopSlot | None = None
        self._yt_vd_gen = 0
        self._client_egress_cooldown: dict[tuple[str, str], float] = {}
        self._server_fallback_cooldown: dict[tuple[str, str], float] = {}
        self._server_fallback_inflight: dict[tuple[str, str], _ServerFallbackProbe] = {}

    def get_youtube_context(self, api_base: str) -> dict[str, Any] | None:
        now = time.monotonic()
        with self._lock:
            entry = self._yt_context.get(api_base)
            if entry is None:
                return None
            exp, data, _gen = entry
            if now < exp:
                return dict(data)
            del self._yt_context[api_base]
            return None

    def set_youtube_context(self, api_base: str, data: dict[str, Any]) -> None:
        ttl = _compute_context_ttl_seconds(data.get("expires_at"))
        if ttl <= 0.0:
            return
        with self._lock:
            cur_gen = self._yt_ctx_gen.get(api_base, 0)
            self._yt_context[api_base] = (time.monotonic() + ttl, dict(data), cur_gen)

    def get_or_fetch_youtube_context(
        self,
        api_base: str,
        fetch_fn: Callable[[], dict[str, Any]],
        *,
        allow_cached: bool = True,
        min_generation: int | None = None,
    ) -> tuple[dict[str, Any], bool, int]:
        """Return (context_dict, from_cache, generation), coalescing concurrent cold/refresh fetches."""
        now = time.monotonic()
        flight: _InflightCoopSlot | None = None
        is_leader = False
        start_gen = 0
        with self._lock:
            cur_gen = self._yt_ctx_gen.get(api_base, 0)
            entry = self._yt_context.get(api_base)
            if entry is not None:
                exp, data, entry_gen = entry
                if now >= exp:
                    del self._yt_context[api_base]
                elif allow_cached and (min_generation is None or entry_gen >= min_generation):
                    return dict(data), True, entry_gen
                elif min_generation is not None and entry_gen >= min_generation:
                    # A concurrent worker already refreshed and cached a newer context generation.
                    return dict(data), False, entry_gen
            existing = self._yt_ctx_inflight.get(api_base)
            if (
                existing is not None
                and existing.generation == cur_gen
                and (min_generation is None or existing.generation >= min_generation)
            ):
                flight = existing
                is_leader = False
            else:
                if min_generation is not None and cur_gen < min_generation:
                    cur_gen = min_generation
                    self._yt_ctx_gen[api_base] = cur_gen
                start_gen = cur_gen
                flight = _InflightCoopSlot(start_gen)
                self._yt_ctx_inflight[api_base] = flight
                is_leader = True

        if not is_leader:
            assert flight is not None
            flight.done.wait()
            if flight.error is not None:
                raise flight.error
            return dict(flight.value), False, flight.generation

        try:
            data = fetch_fn()
            ttl = _compute_context_ttl_seconds(data.get("expires_at"))
            flight.value = dict(data)
            with self._lock:
                if ttl > 0.0 and self._yt_ctx_gen.get(api_base, 0) == start_gen:
                    self._yt_context[api_base] = (time.monotonic() + ttl, dict(data), start_gen)
                if self._yt_ctx_inflight.get(api_base) is flight:
                    del self._yt_ctx_inflight[api_base]
            flight.done.set()
            return dict(data), False, start_gen
        except BaseException as exc:
            flight.error = exc
            with self._lock:
                if self._yt_ctx_inflight.get(api_base) is flight:
                    del self._yt_ctx_inflight[api_base]
            flight.done.set()
            raise

    def invalidate_youtube_context(
        self,
        api_base: str | None = None,
        *,
        expected_gen: int | None = None,
    ) -> int:
        with self._lock:
            if api_base is None:
                keys = set(self._yt_ctx_gen) | set(self._yt_context) | set(self._yt_ctx_inflight)
                for k in keys:
                    self._yt_ctx_gen[k] = self._yt_ctx_gen.get(k, 0) + 1
                self._yt_context.clear()
                return max(self._yt_ctx_gen.values(), default=0)
            cur = self._yt_ctx_gen.get(api_base, 0)
            if expected_gen is not None and cur != expected_gen:
                return cur
            cur += 1
            self._yt_ctx_gen[api_base] = cur
            self._yt_context.pop(api_base, None)
            return cur

    def get_youtube_visitor_data(self) -> str:
        now = time.monotonic()
        with self._lock:
            if self._yt_visitor_data is None:
                return ""
            exp, token = self._yt_visitor_data
            if now < exp:
                return token
            self._yt_visitor_data = None
            return ""

    def set_youtube_visitor_data(self, token: str) -> None:
        cleaned = (token or "").strip()
        if not cleaned or not _YT_VISITOR_EXACT_RE.match(cleaned):
            return
        with self._lock:
            self._yt_visitor_data = (time.monotonic() + YOUTUBE_VISITOR_DATA_TTL_SECONDS, cleaned)

    def get_or_fetch_youtube_visitor_data(self, fetch_fn: Callable[[], str]) -> str:
        """Return cached/shared anonymous visitorData, coalescing concurrent cold sw.js_data fetches."""
        now = time.monotonic()
        flight: _InflightCoopSlot | None = None
        is_leader = False
        start_gen = 0
        with self._lock:
            if self._yt_visitor_data is not None:
                exp, token = self._yt_visitor_data
                if now < exp:
                    return token
                self._yt_visitor_data = None
            existing = self._yt_vd_inflight
            if existing is not None and existing.generation == self._yt_vd_gen:
                flight = existing
                is_leader = False
            else:
                start_gen = self._yt_vd_gen
                flight = _InflightCoopSlot(start_gen)
                self._yt_vd_inflight = flight
                is_leader = True

        if not is_leader:
            flight.done.wait()
            if flight.error is not None:
                raise flight.error
            return str(flight.value or "")

        try:
            token = (fetch_fn() or "").strip()
            valid_token = token if (token and _YT_VISITOR_EXACT_RE.match(token)) else ""
            flight.value = valid_token
            with self._lock:
                if valid_token and self._yt_vd_gen == start_gen:
                    self._yt_visitor_data = (time.monotonic() + YOUTUBE_VISITOR_DATA_TTL_SECONDS, valid_token)
                if self._yt_vd_inflight is flight:
                    self._yt_vd_inflight = None
            flight.done.set()
            return valid_token
        except BaseException as exc:
            flight.error = exc
            with self._lock:
                if self._yt_vd_inflight is flight:
                    self._yt_vd_inflight = None
            flight.done.set()
            raise

    def invalidate_youtube_visitor_data(self) -> None:
        with self._lock:
            self._yt_vd_gen += 1
            self._yt_visitor_data = None

    def is_client_egress_in_cooldown(self, api_base: str, platform: str) -> bool:
        key = (api_base, platform)
        now = time.monotonic()
        with self._lock:
            exp = self._client_egress_cooldown.get(key)
            if exp is None:
                return False
            if now < exp:
                return True
            del self._client_egress_cooldown[key]
            return False

    def mark_client_egress_cooldown(
        self, api_base: str, platform: str, ttl_seconds: float = CLIENT_EGRESS_SKIP_COOLDOWN_SECONDS
    ) -> None:
        if ttl_seconds <= 0.0:
            return
        with self._lock:
            self._client_egress_cooldown[(api_base, platform)] = time.monotonic() + ttl_seconds

    def clear_client_egress_cooldown(self, api_base: str, platform: str) -> None:
        with self._lock:
            self._client_egress_cooldown.pop((api_base, platform), None)

    def is_server_fallback_in_cooldown(self, api_base: str, platform: str) -> bool:
        key = (api_base, platform)
        now = time.monotonic()
        with self._lock:
            exp = self._server_fallback_cooldown.get(key)
            if exp is None:
                return False
            if now < exp:
                return True
            del self._server_fallback_cooldown[key]
            return False

    def mark_server_fallback_cooldown(
        self, api_base: str, platform: str, ttl_seconds: float = SERVER_FALLBACK_COOLDOWN_SECONDS
    ) -> None:
        if ttl_seconds <= 0.0:
            return
        with self._lock:
            self._server_fallback_cooldown[(api_base, platform)] = time.monotonic() + ttl_seconds

    def clear_server_fallback_cooldown(self, api_base: str, platform: str) -> None:
        with self._lock:
            self._server_fallback_cooldown.pop((api_base, platform), None)

    def acquire_server_fallback_probe(
        self, api_base: str, platform: str
    ) -> tuple[str, _ServerFallbackProbe | None]:
        """Atomically coordinate bounded per-platform server fallback probes across concurrent workers.

        Returns one of:
        - ("use_server", None): server was recently proven healthy while client egress is in cooldown
        - ("cooldown", None):   server fallback recently failed and is in its 60s suppression window
        - ("wait", probe):      another worker currently owns the single allowed probe
        - ("leader", probe):    caller owns the single allowed probe and MUST finish it in finally
        """
        key = (api_base, platform)
        now = time.monotonic()
        with self._lock:
            egress_exp = self._client_egress_cooldown.get(key)
            if egress_exp is not None:
                if now < egress_exp:
                    return "use_server", None
                del self._client_egress_cooldown[key]
            fb_exp = self._server_fallback_cooldown.get(key)
            if fb_exp is not None:
                if now < fb_exp:
                    return "cooldown", None
                del self._server_fallback_cooldown[key]
            existing = self._server_fallback_inflight.get(key)
            if existing is not None:
                return "wait", existing
            probe = _ServerFallbackProbe()
            self._server_fallback_inflight[key] = probe
            return "leader", probe

    def finish_server_fallback_probe(
        self,
        api_base: str,
        platform: str,
        probe: _ServerFallbackProbe,
        *,
        outcome: str,
        suppressed_code: str = "",
        terminal_error: BaseException | None = None,
    ) -> None:
        key = (api_base, platform)
        now = time.monotonic()
        with self._lock:
            probe.outcome = outcome
            probe.suppressed_code = suppressed_code
            probe.terminal_error = terminal_error
            if outcome == "healthy":
                self._client_egress_cooldown[key] = now + CLIENT_EGRESS_SKIP_COOLDOWN_SECONDS
                self._server_fallback_cooldown.pop(key, None)
            elif outcome == "suppressed":
                self._server_fallback_cooldown[key] = now + SERVER_FALLBACK_COOLDOWN_SECONDS
                self._client_egress_cooldown.pop(key, None)
            if self._server_fallback_inflight.get(key) is probe:
                del self._server_fallback_inflight[key]
        probe.done.set()

    def invalidate_all(self) -> None:
        with self._lock:
            keys = set(self._yt_ctx_gen) | set(self._yt_context) | set(self._yt_ctx_inflight)
            for k in keys:
                self._yt_ctx_gen[k] = self._yt_ctx_gen.get(k, 0) + 1
            self._yt_vd_gen += 1
            self._yt_context.clear()
            self._yt_visitor_data = None
            self._client_egress_cooldown.clear()
            self._server_fallback_cooldown.clear()


def _compute_context_ttl_seconds(expires_at_raw: Any) -> float:
    if isinstance(expires_at_raw, str) and expires_at_raw.strip():
        text = expires_at_raw.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(text)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            rem = dt.timestamp() - time.time() - YOUTUBE_CONTEXT_SAFETY_MARGIN_SECONDS
            if rem <= 0.0:
                return 0.0
            return min(YOUTUBE_CONTEXT_MAX_CACHE_SECONDS, rem)
        except ValueError:
            pass
    return YOUTUBE_CONTEXT_DEFAULT_CACHE_SECONDS


# ---------------------------------------------------------------------------
# YouTube TVHTML5 cooperative sanitization & parsing
# ---------------------------------------------------------------------------

def _sanitize_yt_text(raw: Any, max_chars: int = YOUTUBE_MAX_TITLE_CHARS) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = _YT_CTRL_RE.sub("", raw).strip()
    if not cleaned or max_chars <= 0:
        return cleaned
    if len(cleaned) > max_chars:
        return cleaned[:max_chars].strip()
    return cleaned


def _is_valid_yt_thumbnail_url(raw_url: Any) -> bool:
    if not isinstance(raw_url, str):
        return False
    trimmed = raw_url.strip()
    if not trimmed or len(trimmed) > 2048 or "#" in trimmed:
        return False
    parsed = _validate_standard_url_parts(trimmed)
    if parsed is None or parsed.scheme.lower() != "https":
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    return bool(_YT_THUMB_HOST_RE.match(host) or host == "img.youtube.com")


def extract_visitor_data_from_sw_response(raw_text: str) -> str:
    """Extract anonymous YouTube visitorData token from /sw.js_data response."""
    if not isinstance(raw_text, str) or not raw_text:
        return ""
    stripped = re.sub(r"^\)\]\}'\s*", "", raw_text)
    try:
        parsed = json.loads(stripped)
        cand = ""
        if isinstance(parsed, list) and parsed and isinstance(parsed[0], list) and len(parsed[0]) > 2:
            slot = parsed[0][2]
            if isinstance(slot, list):
                if len(slot) > 6 and isinstance(slot[6], str):
                    cand = slot[6]
                elif (
                    slot
                    and isinstance(slot[0], list)
                    and slot[0]
                    and isinstance(slot[0][0], list)
                    and len(slot[0][0]) > 13
                    and isinstance(slot[0][0][13], str)
                ):
                    cand = slot[0][0][13]
        if cand and _YT_VISITOR_EXACT_RE.match(cand.strip()):
            return cand.strip()
    except ValueError:
        pass
    m = _YT_VISITOR_SEARCH_RE.search(raw_text)
    if m and _YT_VISITOR_EXACT_RE.match(m.group(0)):
        return m.group(0)
    return ""


def build_tvhtml5_player_payload(
    *,
    video_id: str,
    signature_timestamp: int,
    client_version: str,
    visitor_data: str = "",
) -> dict[str, Any]:
    """Build stateless TVHTML5 Innertube player request body."""
    if not _YT_VIDEO_ID_RE.match(video_id):
        raise ValueError("Invalid YouTube video_id")
    if type(signature_timestamp) is not int or not (10000 <= signature_timestamp <= 999999):
        raise ValueError("Invalid YouTube signature_timestamp")
    if not isinstance(client_version, str) or not _YT_TVHTML5_VERSION_RE.match(client_version):
        raise ValueError("Invalid TVHTML5 client version")
    client_obj: dict[str, Any] = {
        "clientName": "TVHTML5",
        "clientVersion": client_version,
        "deviceMake": "Samsung",
        "deviceModel": "UKS9800",
        "userAgent": YOUTUBE_TVHTML5_USER_AGENT,
        "osName": "Tizen",
        "osVersion": "2.4.0",
        "hl": "en",
        "gl": "US",
        "timeZone": "UTC",
        "utcOffsetMinutes": 0,
    }
    vd = (visitor_data or "").strip()
    if vd and _YT_VISITOR_EXACT_RE.match(vd):
        client_obj["visitorData"] = vd
    return {
        "videoId": video_id,
        "context": {"client": client_obj},
        "playbackContext": {
            "contentPlaybackContext": {
                "html5Preference": "HTML5_PREF_WANTS",
                "signatureTimestamp": signature_timestamp,
            }
        },
        "contentCheckOk": True,
        "racyCheckOk": True,
    }


def _extract_xtags_acont(entry: Mapping[str, Any]) -> str:
    raw_url = ""
    if isinstance(entry.get("url"), str) and entry["url"].strip():
        raw_url = entry["url"].strip()
    elif isinstance(entry.get("signatureCipher"), str) and entry["signatureCipher"].strip():
        params = urllib.parse.parse_qs(entry["signatureCipher"], keep_blank_values=False)
        urls = params.get("url")
        if urls:
            raw_url = urls[0].strip()
    if not raw_url:
        return ""
    try:
        parsed = urllib.parse.urlsplit(raw_url)
    except ValueError:
        return ""
    xtags_vals = urllib.parse.parse_qs(parsed.query, keep_blank_values=False).get("xtags")
    if not xtags_vals:
        return ""
    acont = ""
    for part in xtags_vals[0].split(":"):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        if k.strip().lower() == "acont":
            acont = v.strip().lower()
    return acont


def _sanitize_audio_track(raw_track: Any) -> dict[str, Any] | None:
    if not isinstance(raw_track, dict):
        return None
    out: dict[str, Any] = {}
    raw_id = raw_track.get("id")
    if isinstance(raw_id, str):
        tid = raw_id.strip()
        if _YT_AUDIO_TRACK_ID_RE.match(tid):
            out["id"] = tid
    name = _sanitize_yt_text(raw_track.get("displayName"), YOUTUBE_MAX_AUDIO_TRACK_NAME_CHARS)
    if name:
        out["displayName"] = name
    if isinstance(raw_track.get("audioIsDefault"), bool):
        out["audioIsDefault"] = raw_track["audioIsDefault"]
    return out or None


def _is_youtube_audio_format(entry: Mapping[str, Any]) -> bool:
    mt = entry.get("mimeType")
    return isinstance(mt, str) and mt.strip().lower().startswith("audio/")


def sanitize_youtube_formats(raw_list: Any) -> list[dict[str, Any]]:
    """Whitelist-project YouTube formats/adaptiveFormats and prefer original/default audio."""
    if not isinstance(raw_list, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        itag = item.get("itag")
        if type(itag) is not int or itag <= 0:
            continue
        raw_mime = item.get("mimeType")
        mime_str = raw_mime.strip() if isinstance(raw_mime, str) else ""
        if not mime_str:
            continue
        raw_url = item.get("url")
        raw_cipher = item.get("signatureCipher")
        url_str = raw_url.strip() if isinstance(raw_url, str) else ""
        cipher_str = raw_cipher.strip() if isinstance(raw_cipher, str) else ""
        # Match backend finalize.go: strictly XOR (exactly one non-empty url or signatureCipher).
        if bool(url_str) == bool(cipher_str):
            continue

        clean: dict[str, Any] = {
            "itag": itag,
            "mimeType": mime_str,
        }
        if url_str:
            clean["url"] = url_str
        else:
            clean["signatureCipher"] = cipher_str

        for int_key in ("width", "height", "bitrate", "audioChannels"):
            val = item.get(int_key)
            if type(val) is int:
                clean[int_key] = val
        fps_val = item.get("fps")
        if not isinstance(fps_val, bool) and isinstance(fps_val, (int, float)) and math.isfinite(fps_val):
            clean["fps"] = fps_val
        for digit_key in ("contentLength", "audioSampleRate"):
            val = item.get(digit_key)
            if type(val) is int and val >= 0:
                clean[digit_key] = str(val)
            elif isinstance(val, str):
                stripped = val.strip()
                if stripped and stripped.isascii() and stripped.isdigit():
                    clean[digit_key] = stripped
        aq_val = item.get("audioQuality")
        if isinstance(aq_val, str) and aq_val.strip():
            clean["audioQuality"] = aq_val.strip()
        at = _sanitize_audio_track(item.get("audioTrack"))
        if at is not None:
            clean["audioTrack"] = at
        out.append(clean)

    non_audio = [e for e in out if not _is_youtube_audio_format(e)]
    audio = [e for e in out if _is_youtube_audio_format(e)]

    classified: list[dict[str, Any]] = []
    has_any_hint = False
    for entry in audio:
        at = entry.get("audioTrack") if isinstance(entry.get("audioTrack"), dict) else None
        at_text = f"{at.get('id', '')} {at.get('displayName', '')}" if at else ""
        acont = _extract_xtags_acont(entry)
        is_desc = acont == "descriptive" or bool(at and _YT_DESC_AUDIO_RE.search(at_text))
        is_dub = acont in ("dubbed", "dubbed-auto", "secondary") or bool(at and _YT_DUB_AUDIO_RE.search(at_text))
        is_orig = acont == "original" or bool(at and _YT_ORIG_AUDIO_RE.search(at_text))
        is_def = bool(at and at.get("audioIsDefault") is True)
        has_hint = bool(at) or is_desc or is_dub or is_orig
        if has_hint:
            has_any_hint = True
        classified.append({
            "entry": entry,
            "is_orig": is_orig,
            "is_desc": is_desc,
            "is_dub": is_dub,
            "is_def": is_def,
        })

    if has_any_hint:
        tiers = (
            lambda c: c["is_orig"] and not c["is_desc"] and not c["is_dub"],
            lambda c: c["is_def"] and not c["is_desc"] and not c["is_dub"],
            lambda c: c["is_def"] and not c["is_desc"],
            lambda c: c["is_def"],
        )
        kept_audio = audio
        for pred in tiers:
            matched = [c["entry"] for c in classified if pred(c)]
            if matched:
                kept_audio = matched
                break
        return non_audio + kept_audio

    return out


def _json_byte_len(obj: Any) -> int:
    return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _cap_youtube_format_entries(
    formats: list[dict[str, Any]],
    adaptive: list[dict[str, Any]],
    *,
    max_entries: int = YOUTUBE_MAX_FORMAT_ENTRIES,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Cap total formats + adaptiveFormats <= max_entries while protecting adaptive audio tracks."""
    if len(formats) + len(adaptive) <= max_entries:
        return formats, adaptive
    ad_video = [e for e in adaptive if not _is_youtube_audio_format(e)]
    ad_audio = [e for e in adaptive if _is_youtube_audio_format(e)]

    audio_reserve = min(len(ad_audio), max(8, max_entries // 16))
    video_min_reserve = min(len(ad_video), max(16, max_entries // 8))
    formats_cap = min(len(formats), max(1, max_entries - audio_reserve - video_min_reserve)) if formats else 0
    kept_formats = formats[:formats_cap]
    remaining = max_entries - len(kept_formats)

    if len(ad_video) + len(ad_audio) <= remaining:
        kept_ad_video = ad_video
        kept_ad_audio = ad_audio
    else:
        kept_audio_count = min(len(ad_audio), max(audio_reserve, remaining - len(ad_video)))
        kept_audio_count = min(kept_audio_count, remaining)
        kept_video_count = max(0, remaining - kept_audio_count)
        if kept_audio_count < len(ad_audio):
            sorted_audio = sorted(
                ad_audio,
                key=lambda e: -(e.get("bitrate") if type(e.get("bitrate")) is int else 0),
            )
            kept_ad_audio = sorted_audio[:kept_audio_count]
        else:
            kept_ad_audio = ad_audio
        kept_ad_video = ad_video[:kept_video_count]

    return kept_formats, kept_ad_video + kept_ad_audio


def _trim_youtube_finalize_to_budget(
    finalize_body: dict[str, Any],
    *,
    max_bytes: int = YOUTUBE_MAX_FINALIZE_BYTES,
) -> bool:
    """Trim finalize_body in-place below max_bytes while preserving adaptive audio/video pairing."""
    encoded_size = _json_byte_len(finalize_body)
    if encoded_size <= max_bytes:
        return bool(finalize_body.get("formats") or finalize_body.get("adaptiveFormats"))

    if "captions" in finalize_body:
        del finalize_body["captions"]
        encoded_size = _json_byte_len(finalize_body)
        if encoded_size <= max_bytes:
            return bool(finalize_body.get("formats") or finalize_body.get("adaptiveFormats"))

    formats = list(finalize_body.get("formats") or [])
    adaptive = list(finalize_body.get("adaptiveFormats") or [])
    ad_video = [e for e in adaptive if not _is_youtube_audio_format(e)]
    ad_audio = [e for e in adaptive if _is_youtube_audio_format(e)]
    if len(ad_audio) > 1:
        ad_audio.sort(key=lambda e: -(e.get("bitrate") if type(e.get("bitrate")) is int else 0))

    fmt_sizes = [_json_byte_len(e) + 1 for e in formats]
    vid_sizes = [_json_byte_len(e) + 1 for e in ad_video]
    aud_sizes = [_json_byte_len(e) + 1 for e in ad_audio]
    est_size = encoded_size

    def _pop_from(items: list[dict[str, Any]], sizes: list[int]) -> None:
        nonlocal est_size
        items.pop()
        est_size -= sizes.pop()

    while est_size > max_bytes:
        if len(ad_audio) > 4 and len(ad_audio) >= len(ad_video):
            _pop_from(ad_audio, aud_sizes)
        elif len(ad_video) > 1:
            _pop_from(ad_video, vid_sizes)
        elif len(formats) > 1:
            _pop_from(formats, fmt_sizes)
        elif len(ad_audio) > 1:
            _pop_from(ad_audio, aud_sizes)
        elif len(formats) == 1 and (len(ad_video) + len(ad_audio) >= 1):
            _pop_from(formats, fmt_sizes)
        else:
            break

    finalize_body["formats"] = formats
    finalize_body["adaptiveFormats"] = ad_video + ad_audio

    encoded_size = _json_byte_len(finalize_body)
    while encoded_size > max_bytes:
        if len(ad_audio) > 4 and len(ad_audio) >= len(ad_video):
            ad_audio.pop()
        elif len(ad_video) > 1:
            ad_video.pop()
        elif len(formats) > 1:
            formats.pop()
        elif len(ad_audio) > 1:
            ad_audio.pop()
        elif len(formats) == 1 and (len(ad_video) + len(ad_audio) >= 1):
            formats.pop()
        elif "thumbnail" in finalize_body:
            del finalize_body["thumbnail"]
        elif "author" in finalize_body:
            del finalize_body["author"]
        else:
            break
        finalize_body["formats"] = formats
        finalize_body["adaptiveFormats"] = ad_video + ad_audio
        encoded_size = _json_byte_len(finalize_body)

    return encoded_size <= max_bytes and bool(formats or ad_video or ad_audio)


def sanitize_youtube_video_details(raw_details: Any) -> dict[str, Any]:
    if not isinstance(raw_details, dict):
        return {}
    out: dict[str, Any] = {}
    title = _sanitize_yt_text(raw_details.get("title"), YOUTUBE_MAX_TITLE_CHARS)
    if title:
        out["title"] = title
    author = _sanitize_yt_text(raw_details.get("author"), YOUTUBE_MAX_TITLE_CHARS)
    if author:
        out["author"] = author
    raw_len = raw_details.get("lengthSeconds")
    if isinstance(raw_len, (int, str)) and not isinstance(raw_len, bool):
        try:
            parsed_len = int(str(raw_len).strip())
            if 0 < parsed_len <= 86400 * 365:
                out["duration_seconds"] = parsed_len
        except ValueError:
            pass
    thumbs = (raw_details.get("thumbnail") or {}).get("thumbnails") if isinstance(raw_details.get("thumbnail"), dict) else None
    if isinstance(thumbs, list):
        best_url = ""
        best_score = -1
        for item in thumbs:
            if not isinstance(item, dict):
                continue
            cand = item.get("url").strip() if isinstance(item.get("url"), str) else ""
            if not _is_valid_yt_thumbnail_url(cand):
                continue
            w = item.get("width") if isinstance(item.get("width"), (int, float)) and item.get("width") > 0 else 0
            h = item.get("height") if isinstance(item.get("height"), (int, float)) and item.get("height") > 0 else 0
            score = w * h
            if score >= best_score:
                best_score = score
                best_url = cand
        if best_url:
            out["thumbnail"] = best_url
    return out


def project_youtube_captions(raw_captions: Any) -> dict[str, Any] | None:
    """Project captions strictly to {playerCaptionsTracklistRenderer: {captionTracks}}."""
    if not isinstance(raw_captions, dict):
        return None
    renderer = raw_captions.get("playerCaptionsTracklistRenderer")
    if isinstance(renderer, dict) and isinstance(renderer.get("captionTracks"), list):
        raw_tracks = renderer["captionTracks"]
    elif isinstance(raw_captions.get("captionTracks"), list):
        raw_tracks = raw_captions["captionTracks"]
    else:
        return None
    tracks: list[dict[str, Any]] = []
    for raw_track in raw_tracks:
        if len(tracks) >= YOUTUBE_MAX_CAPTION_TRACKS:
            break
        if not isinstance(raw_track, dict):
            continue
        base_url = raw_track.get("baseUrl").strip() if isinstance(raw_track.get("baseUrl"), str) else ""
        if not base_url:
            continue
        clean: dict[str, Any] = {"baseUrl": base_url}
        raw_name = raw_track.get("name")
        if isinstance(raw_name, str) and raw_name.strip():
            clean["name"] = raw_name.strip()
        elif isinstance(raw_name, dict):
            name_obj: dict[str, Any] = {}
            if isinstance(raw_name.get("simpleText"), str) and raw_name["simpleText"].strip():
                name_obj["simpleText"] = raw_name["simpleText"].strip()
            if isinstance(raw_name.get("runs"), list):
                runs = [
                    {"text": r["text"]}
                    for r in raw_name["runs"]
                    if isinstance(r, dict) and isinstance(r.get("text"), str)
                ]
                if runs:
                    name_obj["runs"] = runs
            if name_obj:
                clean["name"] = name_obj
        for key in ("vssId", "languageCode", "kind"):
            val = raw_track.get(key)
            if isinstance(val, str) and val.strip():
                clean[key] = val.strip()
        if isinstance(raw_track.get("isTranslatable"), bool):
            clean["isTranslatable"] = raw_track["isTranslatable"]
        tracks.append(clean)
    return {"playerCaptionsTracklistRenderer": {"captionTracks": tracks}} if tracks else None


def _is_youtube_player_id_error(exc: Any) -> bool:
    if getattr(exc, "status", None) != 400:
        return False
    code = str(getattr(exc, "code", "") or "").upper()
    msg = str(getattr(exc, "api_message", "") or str(exc)).lower()
    return code == "INVALID_INPUT" and ("player_id" in msg or "上下文" in msg)


def _fetch_youtube_visitor_data(client: Any, state: CooperativeParseState) -> str:
    def _do_fetch() -> str:
        try:
            resp = client.fetcher.fetch_bytes(
                YOUTUBE_SW_DATA_URL,
                max_bytes=YOUTUBE_MAX_SW_BYTES,
                headers={
                    "User-Agent": YOUTUBE_TVHTML5_USER_AGENT,
                    "Accept": "*/*",
                    "Accept-Encoding": "identity",
                    "Accept-Language": "en-US,en;q=0.9",
                },
                allow_loopback=False,
                allow_redirects=False,
                media_mode=False,
                enforce_standard_ports=True,
                timeout=min(float(client.timeout), 8.0),
                hop_validator=validate_youtube_parse_hop,
            )
            return extract_visitor_data_from_sw_response(resp.body.decode("utf-8", errors="replace"))
        except SizeLimitExceededError:
            return ""
        except SecurityError:
            raise
        except Exception:
            return ""

    return state.get_or_fetch_youtube_visitor_data(_do_fetch)


def _fetch_youtube_oembed(client: Any, video_id: str) -> dict[str, Any] | None:
    oembed_url = f"{YOUTUBE_OEMBED_BASE_URL}?{urllib.parse.urlencode({'url': f'https://www.youtube.com/watch?v={video_id}', 'format': 'json'})}"
    try:
        resp = client.fetcher.fetch_bytes(
            oembed_url,
            max_bytes=YOUTUBE_MAX_OEMBED_BYTES,
            headers={
                "User-Agent": DEFAULT_USER_AGENT,
                "Accept": "application/json",
                "Accept-Encoding": "identity",
            },
            allow_loopback=False,
            allow_redirects=False,
            media_mode=False,
            enforce_standard_ports=True,
            timeout=min(float(client.timeout), 8.0),
            hop_validator=validate_youtube_parse_hop,
        )
        parsed = json.loads(resp.body.decode("utf-8", errors="replace"))
        return parsed if isinstance(parsed, dict) else None
    except SizeLimitExceededError:
        return None
    except SecurityError:
        raise
    except Exception:
        return None


def parse_youtube_cooperative(
    client: Any,
    target: YouTubeTarget,
    state: CooperativeParseState,
    *,
    debug: bool = False,
) -> dict[str, Any]:
    """Execute client-egress YouTube cooperative parse (/context -> TVHTML5 -> /finalize)."""
    if __package__:
        from .api_client import DokiToolAPIError, SCHEMA_VERSION
    else:
        from api_client import DokiToolAPIError, SCHEMA_VERSION

    def _fetch_ctx() -> dict[str, Any]:
        try:
            ctx_env = client.api_get(f"/api/youtube/context?schema_version={SCHEMA_VERSION}")
        except DokiToolAPIError as exc:
            if exc.status == 404 or (exc.status == 503 and exc.code == "SERVICE_NOT_CONFIGURED"):
                raise CooperativeFallback() from exc
            raise
        raw_data = ctx_env.get("data")
        if not isinstance(raw_data, dict):
            raise DokiToolAPIError(502, "INVALID_RESPONSE", "YouTube helper context response missing data object")
        return raw_data

    # Bounded loop: at most 1 stale-context refresh retry (<= 2 total attempts), preventing any
    # concurrent Singleflight follower recursion on persistent 400 player_id mismatch.
    min_context_gen: int | None = None
    for attempt in range(2):
        allow_cached_context = attempt == 0
        ctx_data, used_cached, ctx_gen = state.get_or_fetch_youtube_context(
            client.api_base,
            _fetch_ctx,
            allow_cached=allow_cached_context,
            min_generation=min_context_gen,
        )

        player_id = str(ctx_data.get("player_id") or "").strip()
        sig_ts = ctx_data.get("signature_timestamp")
        client_info = ctx_data.get("client") if isinstance(ctx_data.get("client"), dict) else {}
        client_name = str(client_info.get("name") or "").strip()
        client_version = str(client_info.get("version") or "").strip()
        if (
            not _YT_PLAYER_ID_RE.match(player_id)
            or type(sig_ts) is not int
            or not (10000 <= sig_ts <= 999999)
            or client_name != "TVHTML5"
            or not _YT_TVHTML5_VERSION_RE.match(client_version)
        ):
            state.invalidate_youtube_context(client.api_base, expected_gen=ctx_gen)
            raise DokiToolAPIError(502, "INVALID_RESPONSE", "Server returned invalid YouTube TVHTML5 helper context")

        visitor_data = _fetch_youtube_visitor_data(client, state)
        req_payload = build_tvhtml5_player_payload(
            video_id=target.video_id,
            signature_timestamp=sig_ts,
            client_version=client_version,
            visitor_data=visitor_data,
        )
        req_bytes = json.dumps(req_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        yt_headers: dict[str, str] = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Accept-Encoding": "identity",
            "Accept-Language": "en-US,en;q=0.9",
            "User-Agent": YOUTUBE_TVHTML5_USER_AGENT,
            "X-YouTube-Client-Name": "7",
            "X-YouTube-Client-Version": client_version,
            "Origin": "https://www.youtube.com",
            "Referer": "https://www.youtube.com/tv",
        }
        if visitor_data:
            yt_headers["X-Goog-Visitor-Id"] = visitor_data

        secrets_tuple = client._extra_secrets() if hasattr(client, "_extra_secrets") else ()
        try:
            resp = client.fetcher.fetch_bytes(
                YOUTUBE_PLAYER_API_URL,
                max_bytes=YOUTUBE_MAX_PLAYER_BYTES,
                method="POST",
                body=req_bytes,
                headers=yt_headers,
                allow_loopback=False,
                allow_redirects=False,
                media_mode=False,
                enforce_standard_ports=True,
                timeout=min(float(client.timeout), 20.0),
                hop_validator=validate_youtube_parse_hop,
            )
        except SizeLimitExceededError as exc:
            raise DokiToolAPIError(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "YouTube player response exceeded the 4 MiB safety limit.",
                retryable=False,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc
        except SecurityError:
            raise
        except HTTPStatusError as exc:
            if exc.status in (403, 429):
                state.invalidate_youtube_visitor_data()
                raise DokiToolAPIError(
                    exc.status,
                    "CLIENT_EGRESS_BLOCKED",
                    f"YouTube rejected this agent's client-egress player request (HTTP {exc.status}); "
                    "this reflects outbound IP risk control rather than a DokiTool server outage.",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                ) from exc
            raise DokiToolAPIError(
                502,
                "CLIENT_EGRESS_UNREACHABLE",
                f"YouTube player API returned HTTP {exc.status} from this agent's outbound network.",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise DokiToolAPIError(
                0,
                "CLIENT_EGRESS_UNREACHABLE",
                f"Agent client egress could not reach YouTube: {redact_sensitive(str(exc), extra_secrets=secrets_tuple)}",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc

        try:
            player_json = json.loads(resp.body.decode("utf-8", errors="replace"))
        except ValueError as exc:
            raise DokiToolAPIError(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "YouTube player endpoint returned non-JSON response on client egress.",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc
        if not isinstance(player_json, dict):
            raise DokiToolAPIError(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "YouTube player endpoint returned invalid JSON structure.",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            )

        ps = player_json.get("playabilityStatus") if isinstance(player_json.get("playabilityStatus"), dict) else {}
        play_status = str(ps.get("status") or "ERROR").strip().upper()
        play_reason = _sanitize_yt_text(ps.get("reason"), 300)

        if play_status == "LOGIN_REQUIRED":
            if _YT_AGE_RESTRICTED_RE.search(play_reason):
                raise DokiToolAPIError(
                    403,
                    "LOGIN_REQUIRED",
                    "This YouTube video is age-restricted and requires sign-in; zero-cookie anonymous mode does not support login-gated videos.",
                    retryable=False,
                    extra_secrets=secrets_tuple,
                )
            if _YT_MEMBERS_ONLY_RE.search(play_reason):
                raise DokiToolAPIError(
                    403,
                    "LOGIN_REQUIRED",
                    "This YouTube video is members-only and cannot be accessed in zero-cookie mode.",
                    retryable=False,
                    extra_secrets=secrets_tuple,
                )
            if _YT_PRIVATE_RE.search(play_reason):
                raise DokiToolAPIError(
                    404,
                    "CONTENT_UNAVAILABLE",
                    "This YouTube video is private and cannot be accessed publicly.",
                    retryable=False,
                    extra_secrets=secrets_tuple,
                )
            state.invalidate_youtube_visitor_data()
            raise DokiToolAPIError(
                403,
                "CLIENT_EGRESS_BLOCKED",
                "YouTube required bot/sign-in verification on this agent's outbound IP "
                "(client-egress risk control, not a DokiTool server outage).",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            )

        if play_status != "OK":
            raise DokiToolAPIError(
                404,
                "CONTENT_UNAVAILABLE",
                play_reason or f"YouTube video is not playable ({play_status}).",
                retryable=False,
                extra_secrets=secrets_tuple,
            )

        sd = player_json.get("streamingData") if isinstance(player_json.get("streamingData"), dict) else {}
        formats = sanitize_youtube_formats(sd.get("formats"))
        adaptive = sanitize_youtube_formats(sd.get("adaptiveFormats"))
        if not formats and not adaptive:
            raise DokiToolAPIError(
                404,
                "NO_MEDIA",
                "YouTube returned no downloadable media streams for this video.",
                retryable=False,
                extra_secrets=secrets_tuple,
            )
        formats, adaptive = _cap_youtube_format_entries(formats, adaptive, max_entries=YOUTUBE_MAX_FORMAT_ENTRIES)

        vd = sanitize_youtube_video_details(player_json.get("videoDetails"))
        if not vd.get("title"):
            oembed = _fetch_youtube_oembed(client, target.video_id)
            if isinstance(oembed, dict):
                if not vd.get("title"):
                    oe_title = _sanitize_yt_text(oembed.get("title"), YOUTUBE_MAX_TITLE_CHARS)
                    if oe_title:
                        vd["title"] = oe_title
                if not vd.get("author"):
                    oe_author = _sanitize_yt_text(
                        oembed.get("author_name") or oembed.get("author"), YOUTUBE_MAX_TITLE_CHARS
                    )
                    if oe_author:
                        vd["author"] = oe_author
                if not vd.get("thumbnail"):
                    oe_thumb = str(oembed.get("thumbnail_url") or oembed.get("thumbnail") or "").strip()
                    if _is_valid_yt_thumbnail_url(oe_thumb):
                        vd["thumbnail"] = oe_thumb

        finalize_body: dict[str, Any] = {
            "video_id": target.video_id,
            "player_id": player_id,
            "formats": formats,
            "adaptiveFormats": adaptive,
        }
        for k in ("title", "author", "duration_seconds", "thumbnail"):
            if k in vd:
                finalize_body[k] = vd[k]
        if ctx_data.get("supports_captions", True) is not False:
            projected_caps = project_youtube_captions(player_json.get("captions"))
            if projected_caps is not None:
                finalize_body["captions"] = projected_caps

        # Keep body strictly below the backend 512 KiB finalize cap without dropping all adaptive audio.
        if not _trim_youtube_finalize_to_budget(finalize_body, max_bytes=YOUTUBE_MAX_FINALIZE_BYTES):
            raise DokiToolAPIError(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "Projected YouTube finalize payload exceeded the 512 KiB safety budget.",
                retryable=False,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            )

        finalize_qs = f"schema_version={SCHEMA_VERSION}" + ("&debug=1" if debug else "")
        try:
            return client.api_post(f"/api/youtube/finalize?{finalize_qs}", finalize_body)
        except DokiToolAPIError as exc:
            if attempt == 0 and used_cached and _is_youtube_player_id_error(exc):
                state.invalidate_youtube_context(client.api_base, expected_gen=ctx_gen)
                min_context_gen = ctx_gen + 1
                continue
            if exc.status in (401, 403, 503) or _is_youtube_player_id_error(exc):
                state.invalidate_youtube_context(client.api_base, expected_gen=ctx_gen)
            raise

    raise DokiToolAPIError(502, "UPSTREAM_INVALID_RESPONSE", "YouTube cooperative parse exhausted attempts")


# ---------------------------------------------------------------------------
# TikTok client-egress hydration & /aweme/v1/play/ 302 cooperative parsing
# ---------------------------------------------------------------------------

def _parse_flex_int(raw: Any) -> int:
    if isinstance(raw, bool):
        return 0
    if isinstance(raw, int):
        return raw
    if isinstance(raw, float):
        if not math.isfinite(raw):
            return 0
        return int(raw)
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return 0
        try:
            f = float(text)
        except ValueError:
            return 0
        if not math.isfinite(f):
            return 0
        try:
            return int(f)
        except (ValueError, OverflowError):
            return 0
    return 0


def _clamp_tiktok_int(v: int, max_val: int) -> int:
    if v < 0 or v > max_val:
        return 0
    return v


def _sanitize_tiktok_codec_text(raw: Any, max_chars: int = 64) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = _YT_CTRL_RE.sub(lambda m: " " if m.group(0) in ("\n", "\r", "\t") else "", raw).strip()
    if len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars].strip()
    return cleaned


def _is_unsupported_tiktok_codec(raw: Any) -> bool:
    lower = raw.strip().lower() if isinstance(raw, str) else ""
    return "bytevc2" in lower or "vvc" in lower


def _normalize_tiktok_codec(raw: Any) -> str:
    lower = raw.strip().lower() if isinstance(raw, str) else ""
    if any(tok in lower for tok in ("h265", "hevc", "bytevc1", "hvc1")):
        return "h265"
    if "h264" in lower or "avc" in lower:
        return "h264"
    if "av1" in lower or "av01" in lower:
        return "av1"
    return ""


def _find_play_or_media_url(url_list: Any) -> str:
    """Mirror Go play302.go findPlayRedirectURL: prefer /aweme/v1/play/, fallback to AllowedMediaURL."""
    if not isinstance(url_list, list):
        return ""
    for raw in url_list:
        if isinstance(raw, str) and is_tiktok_play_redirect_source_url(raw):
            return raw.strip()
    for raw in url_list:
        if isinstance(raw, str) and is_tiktok_media_host(raw):
            return raw.strip()
    return ""


def select_tiktok_video_play_urls(raw_video: Any) -> list[str]:
    """Select representative /aweme/v1/play/ URLs mirroring backend finalize.go + play302.go.

    Mirrors Go's sanitizeFinalizeItemStruct numeric clamps + AllowedMediaURL top-4 competition
    before filtering to /aweme/v1/play/ entries so every submitted resolved_tier.play_url is
    guaranteed to belong to Go's candidateSet.
    """
    if not isinstance(raw_video, dict):
        return []
    bitrate_info = raw_video.get("bitrateInfo")
    if not isinstance(bitrate_info, list):
        bitrate_info = []
    base_w = _clamp_tiktok_int(_parse_flex_int(raw_video.get("width")), TIKTOK_MAX_DIMENSION)
    base_h = _clamp_tiktok_int(_parse_flex_int(raw_video.get("height")), TIKTOK_MAX_DIMENSION)

    all_cands: list[dict[str, Any]] = []
    seen_play: set[str] = set()
    for info in bitrate_info:
        if not isinstance(info, dict):
            continue
        codec_raw = _sanitize_tiktok_codec_text(info.get("CodecType"), 64)
        if _is_unsupported_tiktok_codec(codec_raw):
            continue
        play_addr = info.get("PlayAddr")
        if not isinstance(play_addr, dict):
            continue
        play_url = _find_play_or_media_url(play_addr.get("UrlList"))
        if not play_url or play_url in seen_play:
            continue
        seen_play.add(play_url)
        w = _clamp_tiktok_int(_parse_flex_int(play_addr.get("Width")), TIKTOK_MAX_DIMENSION)
        if w <= 0:
            w = base_w
        h = _clamp_tiktok_int(_parse_flex_int(play_addr.get("Height")), TIKTOK_MAX_DIMENSION)
        if h <= 0:
            h = base_h
        bitrate = _clamp_tiktok_int(_parse_flex_int(info.get("Bitrate")), TIKTOK_MAX_BITRATE)
        all_cands.append({
            "play_url": play_url,
            "width": w,
            "height": h,
            "area": (w * h) if (w > 0 and h > 0) else 0,
            "bitrate": bitrate,
            "codec": _normalize_tiktok_codec(codec_raw),
        })

    if not all_cands:
        top_play = raw_video.get("playAddr")
        if isinstance(top_play, str) and (
            is_tiktok_play_redirect_source_url(top_play) or is_tiktok_media_host(top_play)
        ):
            all_cands.append({
                "play_url": top_play.strip(),
                "width": base_w,
                "height": base_h,
                "area": (base_w * base_h) if (base_w > 0 and base_h > 0) else 0,
                "bitrate": _clamp_tiktok_int(_parse_flex_int(raw_video.get("bitrate")), TIKTOK_MAX_BITRATE),
                "codec": _normalize_tiktok_codec(_sanitize_tiktok_codec_text(raw_video.get("codecType"), 64)),
            })

    if not all_cands:
        return []

    # Python's list.sort is Timsort (stable), matching Go's slices.SortStableFunc.
    all_cands.sort(key=lambda c: (-c["area"], -c["bitrate"], 0 if c["codec"] == "h264" else 1))
    if len(all_cands) <= TIKTOK_MAX_VIDEO_TIERS:
        selected = all_cands
    else:
        picked_idx: list[int] = []
        used: set[int] = set()

        def _add_idx(idx: int) -> None:
            if 0 <= idx < len(all_cands) and idx not in used and len(picked_idx) < TIKTOK_MAX_VIDEO_TIERS:
                used.add(idx)
                picked_idx.append(idx)

        # 1. Highest resolution tier
        _add_idx(0)
        # 2. Second highest distinct resolution tier (fallback to index 1)
        top_area = all_cands[0]["area"]
        second_idx = next((i for i in range(1, len(all_cands)) if all_cands[i]["area"] != top_area), -1)
        _add_idx(second_idx if second_idx >= 0 else 1)
        # 3. Highest resolution H.264 tier
        for i, c in enumerate(all_cands):
            if i not in used and c["codec"] == "h264":
                _add_idx(i)
                break
        # 4. Lowest bitrate / smallest resolution tier
        lowest_idx = -1
        for i in range(len(all_cands) - 1, -1, -1):
            if i in used:
                continue
            if lowest_idx < 0:
                lowest_idx = i
                continue
            cur = all_cands[i]
            best = all_cands[lowest_idx]
            if (cur["bitrate"] > 0 and (best["bitrate"] <= 0 or cur["bitrate"] < best["bitrate"])) or (
                cur["bitrate"] == best["bitrate"] and cur["area"] < best["area"]
            ):
                lowest_idx = i
        _add_idx(lowest_idx)

        for i in range(len(all_cands)):
            if len(picked_idx) >= TIKTOK_MAX_VIDEO_TIERS:
                break
            _add_idx(i)

        picked_idx.sort()
        selected = [all_cands[i] for i in picked_idx]

    return [c["play_url"] for c in selected if is_tiktok_play_redirect_source_url(c["play_url"])]


def is_slardar_waf_page(status: int, body_text: str) -> bool:
    """Detect TikTok Slardar WAF / JS challenge responses (inspecting leading 16 KiB)."""
    if status in (403, 429):
        return True
    if not body_text:
        return False
    lower = body_text[:TIKTOK_WAF_INSPECT_CHARS].lower()
    return any(marker in lower for marker in _TIKTOK_WAF_MARKERS)


def _is_tiktok_challenge_redirect(url_str: str) -> bool:
    loc_lower = (url_str or "").strip().lower()
    return any(tok in loc_lower for tok in ("/login", "verify", "captcha", "challenge", "not-available"))


def extract_tiktok_video_detail_from_html(html_text: str) -> tuple[bool, dict[str, Any] | None]:
    """Non-backtracking extraction of __DEFAULT_SCOPE__['webapp.video-detail']."""
    idx = html_text.find(_TIKTOK_HYDRATION_MARKER)
    if idx < 0:
        return False, None
    after = idx + len(_TIKTOK_HYDRATION_MARKER)
    gt_idx = html_text.find(">", after)
    if gt_idx < 0 or (gt_idx - after) > 4096:
        return False, None
    close_idx = html_text.find(_TIKTOK_HYDRATION_CLOSE, gt_idx + 1)
    if close_idx < 0:
        return False, None
    raw_json = html_text[gt_idx + 1 : close_idx].strip()
    if not raw_json:
        return False, None
    try:
        parsed = json.loads(raw_json)
    except ValueError:
        return True, None
    if not isinstance(parsed, dict):
        return True, None
    scope = parsed.get("__DEFAULT_SCOPE__")
    if not isinstance(scope, dict):
        return True, None
    detail = scope.get("webapp.video-detail")
    if not isinstance(detail, dict):
        return True, None
    return True, detail


def project_tiktok_video_detail(detail: Mapping[str, Any]) -> dict[str, Any]:
    """Project only fields consumed by POST /api/tiktok/finalize so payloads stay compact."""
    status_code = _parse_flex_int(detail.get("statusCode"))
    status_msg = detail.get("statusMsg") if isinstance(detail.get("statusMsg"), str) else ""
    item_info = detail.get("itemInfo")
    raw_item = item_info.get("itemStruct") if isinstance(item_info, dict) else None
    if not isinstance(raw_item, dict):
        return {"statusCode": status_code, "statusMsg": status_msg}
    projected_item: dict[str, Any] = {}
    for key in (
        "id",
        "desc",
        "createTime",
        "author",
        "stats",
        "video",
        "imagePost",
        "music",
        "challenges",
        "textExtra",
    ):
        if raw_item.get(key) is not None:
            projected_item[key] = raw_item[key]
    return {
        "statusCode": status_code,
        "statusMsg": status_msg,
        "itemInfo": {"itemStruct": projected_item},
    }


def _tiktok_page_headers() -> dict[str, str]:
    # Empirically verified: Python stdlib TLS MUST send honest DokiToolAgent UA (never spoof Chrome UA,
    # which triggers deterministic TLS/UA JA3 mismatch Slardar WAF challenges).
    return {
        "User-Agent": DEFAULT_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "identity",
    }


def _resolve_tiktok_shortlink(client: Any, short_url: str) -> tuple[TikTokTarget, str | None]:
    """Expand vm/vt/www.tiktok.com/t/ shortlink hop-by-hop with strict allowlist enforcement."""
    if __package__:
        from .api_client import DokiToolAPIError
    else:
        from api_client import DokiToolAPIError

    secrets_tuple = client._extra_secrets() if hasattr(client, "_extra_secrets") else ()
    current = short_url
    for hop in range(TIKTOK_MAX_SHORTLINK_HOPS + 1):
        validate_tiktok_parse_hop(current, hop)
        try:
            resp = client.fetcher.fetch_bytes(
                current,
                max_bytes=TIKTOK_HYDRATION_MAX_BYTES,
                headers=_tiktok_page_headers(),
                allow_loopback=False,
                allow_redirects=False,
                media_mode=False,
                enforce_standard_ports=True,
                timeout=min(float(client.timeout), 15.0),
                hop_validator=validate_tiktok_parse_hop,
                return_redirect=True,
            )
        except SizeLimitExceededError as exc:
            raise DokiToolAPIError(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "TikTok shortlink response exceeded the 4 MiB safety limit.",
                retryable=False,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc
        except SecurityError:
            raise
        except HTTPStatusError as exc:
            if exc.status in (403, 429):
                raise DokiToolAPIError(
                    exc.status,
                    "CLIENT_EGRESS_BLOCKED",
                    f"TikTok shortlink resolution hit HTTP {exc.status} WAF/risk control on this agent's outbound IP.",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                ) from exc
            if exc.status in (404, 410):
                raise DokiToolAPIError(
                    404,
                    "CONTENT_UNAVAILABLE",
                    "TikTok shortlink target was not found or has expired.",
                    retryable=False,
                    extra_secrets=secrets_tuple,
                ) from exc
            raise DokiToolAPIError(
                502,
                "CLIENT_EGRESS_UNREACHABLE",
                f"TikTok shortlink resolution returned HTTP {exc.status}.",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise DokiToolAPIError(
                0,
                "CLIENT_EGRESS_UNREACHABLE",
                f"Agent client egress could not reach TikTok shortlink host: {redact_sensitive(str(exc), extra_secrets=secrets_tuple)}",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc

        if resp.status in (301, 302, 303, 307, 308):
            loc = resp.headers.get("location", "").strip()
            if not loc:
                break
            next_url = urllib.parse.urljoin(current, loc)
            validate_tiktok_parse_hop(next_url, hop + 1)
            extracted = extract_tiktok_target(next_url)
            if extracted is not None and extracted.kind == "item":
                return extracted, None
            if extracted is not None and extracted.kind == "shortlink":
                current = next_url
                continue
            if _is_tiktok_challenge_redirect(next_url):
                raise DokiToolAPIError(
                    403,
                    "CLIENT_EGRESS_BLOCKED",
                    "TikTok shortlink redirected to a login or verification challenge on this agent's outbound IP "
                    "(client-egress risk control, not a DokiTool server outage).",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                )
            break

        body_text = resp.body.decode("utf-8", errors="replace")
        extracted = extract_tiktok_target(resp.url)
        if extracted is not None and extracted.kind == "item":
            found_pre, detail_pre = extract_tiktok_video_detail_from_html(body_text)
            if found_pre and detail_pre is not None:
                return extracted, body_text
            if is_slardar_waf_page(resp.status, body_text):
                raise DokiToolAPIError(
                    403,
                    "CLIENT_EGRESS_BLOCKED",
                    "TikTok returned a Slardar WAF challenge on this agent's outbound IP "
                    "(client-egress risk control, not a DokiTool server outage).",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                )
            return extracted, body_text
        if is_slardar_waf_page(resp.status, body_text):
            raise DokiToolAPIError(
                403,
                "CLIENT_EGRESS_BLOCKED",
                "TikTok returned a Slardar WAF challenge on this agent's outbound IP "
                "(client-egress risk control, not a DokiTool server outage).",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            )
        break

    raise DokiToolAPIError(
        404,
        "CONTENT_UNAVAILABLE",
        "TikTok shortlink did not resolve to a public video or photo post.",
        retryable=False,
        extra_secrets=secrets_tuple,
    )


def _fetch_tiktok_hydration_html(client: Any, canonical_url: str) -> tuple[int, str]:
    if __package__:
        from .api_client import DokiToolAPIError
    else:
        from api_client import DokiToolAPIError

    secrets_tuple = client._extra_secrets() if hasattr(client, "_extra_secrets") else ()
    current = canonical_url
    for hop in range(TIKTOK_MAX_HYDRATION_HOPS + 1):
        validate_tiktok_parse_hop(current, hop)
        try:
            resp = client.fetcher.fetch_bytes(
                current,
                max_bytes=TIKTOK_HYDRATION_MAX_BYTES,
                headers=_tiktok_page_headers(),
                allow_loopback=False,
                allow_redirects=False,
                media_mode=False,
                enforce_standard_ports=True,
                timeout=min(float(client.timeout), 20.0),
                hop_validator=validate_tiktok_parse_hop,
                return_redirect=True,
            )
        except SizeLimitExceededError as exc:
            raise DokiToolAPIError(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "TikTok page response exceeded the 4 MiB safety limit.",
                retryable=False,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc
        except SecurityError:
            raise
        except HTTPStatusError as exc:
            if exc.status in (403, 429):
                raise DokiToolAPIError(
                    exc.status,
                    "CLIENT_EGRESS_BLOCKED",
                    f"TikTok blocked this agent's outbound IP (HTTP {exc.status} WAF/risk control, not a DokiTool server outage).",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                ) from exc
            if exc.status in (404, 410):
                raise DokiToolAPIError(
                    404,
                    "CONTENT_UNAVAILABLE",
                    "This TikTok post was not found or has been removed.",
                    retryable=False,
                    extra_secrets=secrets_tuple,
                ) from exc
            raise DokiToolAPIError(
                502,
                "CLIENT_EGRESS_UNREACHABLE",
                f"TikTok hydration page returned HTTP {exc.status} from this agent's outbound network.",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise DokiToolAPIError(
                0,
                "CLIENT_EGRESS_UNREACHABLE",
                f"Agent client egress could not reach TikTok: {redact_sensitive(str(exc), extra_secrets=secrets_tuple)}",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            ) from exc

        if resp.status in (301, 302, 303, 307, 308):
            loc = resp.headers.get("location", "").strip()
            if not loc:
                raise DokiToolAPIError(
                    502,
                    "UPSTREAM_INVALID_RESPONSE",
                    "TikTok hydration page redirected unexpectedly.",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                )
            next_url = urllib.parse.urljoin(current, loc)
            validate_tiktok_parse_hop(next_url, hop + 1)
            extracted = extract_tiktok_target(next_url)
            if extracted is not None and extracted.kind == "item":
                if hop >= TIKTOK_MAX_HYDRATION_HOPS:
                    raise DokiToolAPIError(
                        502,
                        "UPSTREAM_INVALID_RESPONSE",
                        "TikTok hydration page exceeded maximum redirect hops.",
                        retryable=True,
                        egress_scope="client_egress",
                        extra_secrets=secrets_tuple,
                    )
                current = next_url
                continue
            if _is_tiktok_challenge_redirect(next_url):
                raise DokiToolAPIError(
                    403,
                    "CLIENT_EGRESS_BLOCKED",
                    "TikTok redirected to a login or verification challenge on this agent's outbound IP "
                    "(client-egress risk control, not a DokiTool server outage).",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                )
            raise DokiToolAPIError(
                404,
                "CONTENT_UNAVAILABLE",
                "This TikTok post was not found or has been removed.",
                retryable=False,
                extra_secrets=secrets_tuple,
            )

        body_text = resp.body.decode("utf-8", errors="replace")
        return resp.status, body_text

    raise DokiToolAPIError(
        502,
        "UPSTREAM_INVALID_RESPONSE",
        "TikTok hydration page exceeded maximum redirect hops.",
        retryable=True,
        egress_scope="client_egress",
        extra_secrets=secrets_tuple,
    )


def _resolve_single_tiktok_play302(client: Any, play_url: str) -> tuple[str | None, str | None]:
    """Resolve one /aweme/v1/play/ candidate to an allowlisted zero-cookie CDN direct URL.

    Returns (direct_url_or_none, failure_kind_or_none) where failure_kind is
    'blocked', 'network', or 'invalid'. Non-size-limit SecurityError propagates immediately.
    """
    try:
        resp = client.fetcher.fetch_bytes(
            play_url,
            max_bytes=16 * 1024,
            headers={
                "User-Agent": DEFAULT_USER_AGENT,
                "Accept": "*/*",
                "Accept-Encoding": "identity",
                "Referer": "https://www.tiktok.com/",
            },
            allow_loopback=False,
            allow_redirects=False,
            media_mode=False,
            enforce_standard_ports=True,
            timeout=min(float(client.timeout), 8.0),
            hop_validator=validate_tiktok_play_hop,
            return_redirect=True,
        )
    except SizeLimitExceededError:
        return None, "invalid"
    except SecurityError:
        raise
    except HTTPStatusError as exc:
        return None, ("blocked" if exc.status in (403, 429) else "invalid")
    except (urllib.error.URLError, TimeoutError, OSError):
        return None, "network"

    if resp.status not in (301, 302, 303, 307, 308):
        return None, "invalid"
    loc = resp.headers.get("location", "").strip()
    if not loc:
        return None, "invalid"
    direct_url = urllib.parse.urljoin(play_url, loc)
    if not is_tiktok_media_host(direct_url):
        return None, "invalid"
    return direct_url, None


def parse_tiktok_cooperative(
    client: Any,
    target: TikTokTarget,
    *,
    debug: bool = False,
) -> dict[str, Any]:
    """Execute client-egress TikTok cooperative parse (hydration + play302 -> /api/tiktok/finalize)."""
    if __package__:
        from .api_client import DokiToolAPIError, SCHEMA_VERSION
    else:
        from api_client import DokiToolAPIError, SCHEMA_VERSION

    # Fail fast before making upstream requests if local 401 circuit is already open.
    if hasattr(client, "_check_auth_circuit"):
        client._check_auth_circuit()

    secrets_tuple = client._extra_secrets() if hasattr(client, "_extra_secrets") else ()
    resolved_target = target
    prefetched_html: str | None = None
    if resolved_target.kind == "shortlink":
        resolved_target, prefetched_html = _resolve_tiktok_shortlink(client, resolved_target.canonical_url)

    html_status = 200
    html_text = prefetched_html or ""
    found, detail = extract_tiktok_video_detail_from_html(html_text) if html_text else (False, None)
    if not found or detail is None:
        html_status, html_text = _fetch_tiktok_hydration_html(client, resolved_target.canonical_url)
        found, detail = extract_tiktok_video_detail_from_html(html_text)

    if not found:
        if is_slardar_waf_page(html_status, html_text):
            raise DokiToolAPIError(
                403,
                "CLIENT_EGRESS_BLOCKED",
                "TikTok returned a Slardar WAF challenge on this agent's outbound IP "
                "(client-egress risk control, not a DokiTool server outage).",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            )
        raise DokiToolAPIError(
            502,
            "UPSTREAM_INVALID_RESPONSE",
            "TikTok page did not include __UNIVERSAL_DATA_FOR_REHYDRATION__ on this agent's outbound IP.",
            retryable=True,
            egress_scope="client_egress",
            extra_secrets=secrets_tuple,
        )
    if detail is None:
        raise DokiToolAPIError(
            502,
            "UPSTREAM_INVALID_RESPONSE",
            "TikTok hydration payload was invalid or missing webapp.video-detail.",
            retryable=True,
            egress_scope="client_egress",
            extra_secrets=secrets_tuple,
        )

    status_code = _parse_flex_int(detail.get("statusCode"))
    if status_code in _TIKTOK_UNAVAILABLE_CODES:
        raise DokiToolAPIError(
            404,
            "CONTENT_UNAVAILABLE",
            "This TikTok post is deleted, private, or unavailable in the current region.",
            retryable=False,
            extra_secrets=secrets_tuple,
        )
    if status_code != 0:
        raise DokiToolAPIError(
            502,
            "UPSTREAM_UNAVAILABLE",
            f"TikTok returned non-zero statusCode ({status_code}) on client egress.",
            retryable=True,
            egress_scope="client_egress",
            extra_secrets=secrets_tuple,
        )

    item_info = detail.get("itemInfo") if isinstance(detail.get("itemInfo"), dict) else None
    item_struct = item_info.get("itemStruct") if isinstance(item_info, dict) and isinstance(item_info.get("itemStruct"), dict) else None
    if item_struct is None:
        raise DokiToolAPIError(
            502,
            "UPSTREAM_INVALID_RESPONSE",
            "TikTok hydration payload is missing itemInfo.itemStruct.",
            retryable=True,
            egress_scope="client_egress",
            extra_secrets=secrets_tuple,
        )

    image_post = item_struct.get("imagePost")
    is_photo_mode = isinstance(image_post, dict) and isinstance(image_post.get("images"), list) and len(image_post["images"]) > 0

    resolved_tiers: list[dict[str, str]] = []
    if not is_photo_mode:
        play_urls = select_tiktok_video_play_urls(item_struct.get("video"))
        if not play_urls:
            raise DokiToolAPIError(
                404,
                "NO_MEDIA",
                "This TikTok post provides no resolvable zero-cookie video stream candidates.",
                retryable=False,
                extra_secrets=secrets_tuple,
            )

        tier_results: dict[int, tuple[str | None, str | None]] = {}
        worker_count = min(TIKTOK_PLAY302_WORKERS, len(play_urls))
        if worker_count <= 1:
            tier_results[0] = _resolve_single_tiktok_play302(client, play_urls[0])
        else:
            with ThreadPoolExecutor(max_workers=worker_count) as pool:
                futs = {pool.submit(_resolve_single_tiktok_play302, client, pu): i for i, pu in enumerate(play_urls)}
                for fut, idx in futs.items():
                    tier_results[idx] = fut.result()

        saw_blocked = False
        saw_network = False
        seen_play: set[str] = set()
        for idx, play_url in enumerate(play_urls):
            direct_url, fail_kind = tier_results.get(idx, (None, "invalid"))
            if direct_url and play_url not in seen_play:
                seen_play.add(play_url)
                resolved_tiers.append({"play_url": play_url, "direct_url": direct_url})
            elif fail_kind == "blocked":
                saw_blocked = True
            elif fail_kind == "network":
                saw_network = True

        if not resolved_tiers:
            if saw_blocked:
                raise DokiToolAPIError(
                    403,
                    "CLIENT_EGRESS_BLOCKED",
                    "TikTok /aweme/v1/play/ blocked this agent's outbound IP (WAF/rate limit, not a DokiTool server outage).",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                )
            if saw_network:
                raise DokiToolAPIError(
                    0,
                    "CLIENT_EGRESS_UNREACHABLE",
                    "Agent client egress could not reach TikTok /aweme/v1/play/.",
                    retryable=True,
                    egress_scope="client_egress",
                    extra_secrets=secrets_tuple,
                )
            raise DokiToolAPIError(
                502,
                "UPSTREAM_UNAVAILABLE",
                "TikTok /aweme/v1/play/ did not redirect to an allowlisted zero-cookie CDN URL.",
                retryable=True,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            )

    projected = project_tiktok_video_detail(detail)
    finalize_body: dict[str, Any] = {
        "source_url": resolved_target.canonical_url,
        "video_detail": projected,
        "resolved_tiers": resolved_tiers,
    }
    encoded_size = len(json.dumps(finalize_body, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    if encoded_size > TIKTOK_MAX_FINALIZE_BYTES:
        # Trim optional tag metadata first before rejecting oversized payloads.
        item_proj = projected.get("itemInfo", {}).get("itemStruct") if isinstance(projected.get("itemInfo"), dict) else None
        if isinstance(item_proj, dict):
            item_proj.pop("textExtra", None)
            item_proj.pop("challenges", None)
        encoded_size = len(json.dumps(finalize_body, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if encoded_size > TIKTOK_MAX_FINALIZE_BYTES:
            raise DokiToolAPIError(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "Projected TikTok video_detail exceeded 512 KiB finalize payload budget.",
                retryable=False,
                egress_scope="client_egress",
                extra_secrets=secrets_tuple,
            )

    finalize_qs = f"schema_version={SCHEMA_VERSION}" + ("&debug=1" if debug else "")
    try:
        return client.api_post(f"/api/tiktok/finalize?{finalize_qs}", finalize_body)
    except DokiToolAPIError as exc:
        if exc.status == 404 and exc.code in ("NOT_FOUND", "HTTP_404"):
            raise CooperativeFallback() from exc
        raise
