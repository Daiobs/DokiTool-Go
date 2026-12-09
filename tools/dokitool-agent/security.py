"""Security primitives for dokitool-agent: anti-SSRF, zero-Cookie HTTP, path jail, and redaction.

Zero third-party dependencies (Python 3.9+ standard library only).
"""
from __future__ import annotations

from dataclasses import dataclass
import ipaddress
import os
from pathlib import Path
import re
import socket
import threading
from typing import Any, Callable, Mapping, Sequence
import urllib.parse

AGENT_VERSION = "0.1.17"
DEFAULT_API_BASE = "https://snap.dokitool.com"
HOSTED_PUBLIC_API_HOSTS = frozenset({"snap.dokitool.com", "www.snap.dokitool.com"})
DEFAULT_USER_AGENT = f"Mozilla/5.0 (compatible; DokiToolAgent/{AGENT_VERSION})"
MAX_URL_LENGTH, MAX_REDIRECTS = 8192, 5
MAX_JSON_BYTES, MAX_SUBTITLE_BYTES = 8 * 1024 * 1024, 5 * 1024 * 1024
MAX_MEDIA_BYTES, MAX_ERROR_BODY_BYTES, STREAM_CHUNK_BYTES = 2 * 1024 * 1024 * 1024, 64 * 1024, 64 * 1024
STANDARD_HTTP_PORTS = frozenset({80, 443})

BLOCKED_HOST_SUFFIXES = (
    "localhost", "local", "internal", "localdomain", "home.arpa",
    "invalid", "lan", "corp", "intranet", "private",
)
_FORBIDDEN_IPV4_NETS = tuple(ipaddress.ip_network(c) for c in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
    "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
    "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
))
_FORBIDDEN_IPV6_NETS = tuple(ipaddress.ip_network(c) for c in (
    "::/128", "::1/128", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64",
    "2001::/32", "2001:2::/48", "2001:db8::/32", "2002::/16", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8",
))
_WINDOWS_RESERVED = frozenset({
    "CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10)),
})
_BEARER_RE = re.compile(r"(?i)\bBearer\s+[\x21-\x7e]{4,}")
_URL_USERINFO_RE = re.compile(r"(?<![A-Za-z0-9+.-])(https?://)[^\s/@#\"'<>]+@")
_URL_QUERY_RE = re.compile(r"(?<![A-Za-z0-9+.-])(https?://[^\s?#\"'<>]+)\?[^\s#\"'<>]+")
_DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_PUBLIC_TLD_RE = re.compile(r"^(?:[a-z]{2,}|xn--[a-z0-9-]{2,})$")


class SecurityError(ValueError):
    """Raised on SSRF, redirect, credential, or path-jail violation."""


class SizeLimitExceededError(SecurityError):
    """Raised when an HTTP response exceeds its configured hard byte cap."""


class BudgetYieldError(RuntimeError):
    """Internal cooperative preemption signal for lower-priority concurrent downloads."""


class _ItemBudgetLease:
    """Per-item byte-reservation lease bound to a SharedByteBudget."""

    def __init__(self, parent: SharedByteBudget, priority: int) -> None:
        self._parent = parent
        self.priority = priority
        self.reserved = 0
        self.yield_requested = False
        self.committing = False
        self.closed = False

    def reserve(self, delta: int) -> None:
        self._parent._reserve_for_lease(self, delta)

    def release(self, delta: int) -> None:
        self._parent._release_for_lease(self, delta)

    def release_all(self) -> None:
        self._parent._release_all_for_lease(self)

    def release_all_and_wait(self) -> int:
        return self._parent._release_all_and_wait(self)

    def check_preempted(self) -> None:
        self._parent._check_preempted(self)

    def prepare_commit(self, final_bytes: int) -> None:
        self._parent._prepare_commit(self, final_bytes)

    def mark_committed(self, final_bytes: int) -> None:
        self._parent._mark_committed(self, final_bytes)

    def close(self) -> None:
        self._parent._close_lease(self)


class SharedByteBudget:
    """Thread-safe cooperative cumulative byte budget bounding concurrent disk writes.

    Guarantees two invariants across concurrent multi-item download workers:
    1. Peak live disk occupancy across committed outputs + in-flight temp files
       never exceeds `limit_bytes`.
    2. Priority-ordered preemption (lower `priority` index wins) prevents
       interleaved partial-chunk starvation deadlocks when multiple workers race
       on a tight budget.
    """

    def __init__(self, limit_bytes: int) -> None:
        self.limit_bytes = max(0, int(limit_bytes))
        self._cond = threading.Condition()
        self._committed = 0
        self._leases: dict[int, _ItemBudgetLease] = {}
        self._aborted = False
        self._generation = 0
        self._settlement_generation = 0

    @property
    def committed_bytes(self) -> int:
        with self._cond:
            return self._committed

    def remaining_committed(self) -> int:
        with self._cond:
            return max(0, self.limit_bytes - self._committed)

    def remaining_live(self) -> int:
        with self._cond:
            live = self._committed + sum(l.reserved for l in self._leases.values())
            return max(0, self.limit_bytes - live)

    def abort_all(self) -> None:
        with self._cond:
            self._aborted = True
            self._generation += 1
            self._settlement_generation += 1
            for lease in self._leases.values():
                lease.yield_requested = True
            self._cond.notify_all()

    def open_lease(self, priority: int) -> _ItemBudgetLease:
        with self._cond:
            lease = _ItemBudgetLease(self, priority)
            self._leases[priority] = lease
            return lease

    def wait_for_progress(self, priority: int, after_generation: int) -> int:
        """Wait after a cooperative yield until a higher-priority item settles."""
        with self._cond:
            while (
                not self._aborted
                and self._settlement_generation == after_generation
                and any(
                    other.priority < priority and not other.closed
                    for other in self._leases.values()
                )
            ):
                self._cond.wait(timeout=0.05)
            return self._settlement_generation

    def _release_all_and_wait(self, lease: _ItemBudgetLease) -> int:
        """Atomically release all temp reservations for `lease` and wait until a
        competing higher-priority or currently-committing lease settles.

        Releasing and snapshotting active blockers under one Condition acquisition
        eliminates both:
        1. Self-release generation bumps that would otherwise cause 0ms busy-spins;
        2. Cross-yield ping-pong wakeups between multiple lower-priority workers
           while a slow higher-priority item is still transferring.
        """
        with self._cond:
            changed = lease.reserved > 0 or lease.yield_requested or lease.committing
            lease.reserved = 0
            lease.yield_requested = False
            lease.committing = False
            if changed:
                self._generation += 1
                self._cond.notify_all()
            if self._aborted:
                return self._settlement_generation
            blockers = {
                p
                for p, other in self._leases.items()
                if other is not lease
                and not other.closed
                and (p < lease.priority or other.committing)
            }
            while (
                not self._aborted
                and blockers
                and all(
                    (
                        p in self._leases
                        and not self._leases[p].closed
                        and (p < lease.priority or self._leases[p].committing)
                    )
                    for p in blockers
                )
            ):
                self._cond.wait(timeout=0.05)
            return self._settlement_generation

    @property
    def generation(self) -> int:
        with self._cond:
            return self._settlement_generation

    def _check_preempted(self, lease: _ItemBudgetLease) -> None:
        with self._cond:
            if self._aborted:
                raise BudgetYieldError("Multi-item download aborted")
            if lease.yield_requested:
                raise BudgetYieldError("Yielding temporary budget to higher-priority item")

    def _reserve_for_lease(self, lease: _ItemBudgetLease, delta: int) -> None:
        if delta <= 0:
            return
        with self._cond:
            while True:
                if self._aborted:
                    raise BudgetYieldError("Multi-item download aborted")
                if lease.yield_requested:
                    raise BudgetYieldError("Yielding temporary budget to higher-priority item")
                if self._committed + lease.reserved + delta > self.limit_bytes:
                    raise SizeLimitExceededError(
                        f"Cumulative download budget ({self.limit_bytes} bytes) exceeded"
                    )
                live = self._committed + sum(l.reserved for l in self._leases.values())
                if live + delta <= self.limit_bytes:
                    lease.reserved += delta
                    return
                # Preempt lower-priority (higher index) leases currently holding temp bytes.
                preempted_any = False
                for other in self._leases.values():
                    if (
                        other is not lease
                        and not other.committing
                        and other.priority > lease.priority
                        and other.reserved > 0
                    ):
                        other.yield_requested = True
                        preempted_any = True
                if preempted_any:
                    self._cond.notify_all()
                    self._cond.wait(timeout=0.05)
                    continue
                # All competing reserved bytes belong to committing or higher-priority items.
                if lease.reserved > 0:
                    raise BudgetYieldError("Yielding temporary budget to higher-priority item")
                # We hold 0 temp bytes: wait cleanly for active items to settle.
                self._cond.wait(timeout=0.05)

    def _release_for_lease(self, lease: _ItemBudgetLease, delta: int) -> None:
        if delta <= 0:
            return
        with self._cond:
            lease.reserved = max(0, lease.reserved - delta)
            self._generation += 1
            self._cond.notify_all()

    def _release_all_for_lease(self, lease: _ItemBudgetLease) -> None:
        with self._cond:
            changed = lease.reserved > 0 or lease.yield_requested or lease.committing
            lease.reserved = 0
            lease.yield_requested = False
            lease.committing = False
            if changed:
                self._generation += 1
                self._cond.notify_all()

    def _prepare_commit(self, lease: _ItemBudgetLease, final_bytes: int) -> None:
        """Reserve exact `final_bytes` and lock lease against preemption before disk commit."""
        need = max(0, int(final_bytes))
        with self._cond:
            while True:
                if self._aborted:
                    raise BudgetYieldError("Multi-item download aborted")
                if lease.yield_requested:
                    raise BudgetYieldError("Yielding temporary budget to higher-priority item")
                if self._committed + need > self.limit_bytes:
                    raise SizeLimitExceededError(
                        f"Cumulative download budget ({self.limit_bytes} bytes) exceeded"
                    )
                extra = max(0, need - lease.reserved)
                live = self._committed + sum(l.reserved for l in self._leases.values())
                if live + extra <= self.limit_bytes:
                    lease.reserved = need
                    lease.committing = True
                    return
                preempted_any = False
                for other in self._leases.values():
                    if (
                        other is not lease
                        and not other.committing
                        and other.priority > lease.priority
                        and other.reserved > 0
                    ):
                        other.yield_requested = True
                        preempted_any = True
                if preempted_any:
                    self._cond.notify_all()
                    self._cond.wait(timeout=0.05)
                    continue
                if lease.reserved > 0 and extra > 0:
                    raise BudgetYieldError("Yielding temporary budget to higher-priority item")
                self._cond.wait(timeout=0.05)

    def _mark_committed(self, lease: _ItemBudgetLease, final_bytes: int) -> None:
        """Finalize committed bytes AFTER durable destination commit succeeds."""
        need = max(0, int(final_bytes))
        with self._cond:
            lease.reserved = 0
            lease.yield_requested = False
            lease.committing = False
            lease.closed = True
            self._leases.pop(lease.priority, None)
            self._committed += need
            self._generation += 1
            self._settlement_generation += 1
            self._cond.notify_all()

    def _close_lease(self, lease: _ItemBudgetLease) -> None:
        with self._cond:
            lease.reserved = 0
            lease.yield_requested = False
            lease.committing = False
            lease.closed = True
            self._leases.pop(lease.priority, None)
            self._generation += 1
            self._settlement_generation += 1
            self._cond.notify_all()


class HTTPStatusError(RuntimeError):
    """Raised on HTTP >= 400 with bounded response body and sanitized message."""

    def __init__(self, status: int, url: str, headers: Mapping[str, str], body: bytes) -> None:
        self.status, self.url, self.body = status, url, body
        self.headers = {k.lower(): v for k, v in headers.items()}
        super().__init__(f"HTTP {status} for {redact_sensitive(url)}")


@dataclass(frozen=True)
class FetchResponse:
    status: int
    url: str
    headers: dict[str, str]
    body: bytes


def redact_sensitive(text: str, extra_secrets: Sequence[str] = ()) -> str:
    """Strip env/extra tokens, Bearer headers, URL userinfo, and URL query strings from logs/errors."""
    out = str(text or "")
    env_vals = [(os.environ.get(k) or "").strip() for k in ("DOKITOOL_API_TOKEN", "DOKITOOL_OWNER_TOKEN")]
    for secret in sorted({s.strip() for s in (*extra_secrets, *env_vals) if isinstance(s, str) and len(s.strip()) >= 8}, key=len, reverse=True):
        out = out.replace(secret, "[REDACTED_TOKEN]")
    out = _BEARER_RE.sub("Bearer [REDACTED]", out)
    return _URL_QUERY_RE.sub(r"\1?[REDACTED]", _URL_USERINFO_RE.sub(r"\1[REDACTED]@", out))


def validate_token(raw: str) -> str:
    """Validate DokiTool Bearer token format without echoing the secret on error."""
    token = raw.strip()
    if not (32 <= len(token) <= 512) or any(ord(ch) < 33 or ord(ch) > 126 for ch in token):
        raise SecurityError("API Bearer token must be 32-512 printable non-whitespace ASCII characters")
    return token


def load_api_token_with_source(
    *, required: bool = False, env: Mapping[str, str] | None = None
) -> tuple[str | None, str | None]:
    """Read token from DOKITOOL_API_TOKEN (fallback DOKITOOL_OWNER_TOKEN) and return (token, env_var)."""
    source = os.environ if env is None else env
    api_raw = (source.get("DOKITOOL_API_TOKEN") or "").strip()
    if api_raw:
        return validate_token(api_raw), "DOKITOOL_API_TOKEN"
    owner_raw = (source.get("DOKITOOL_OWNER_TOKEN") or "").strip()
    if owner_raw:
        return validate_token(owner_raw), "DOKITOOL_OWNER_TOKEN"
    if required:
        raise SecurityError("Set DOKITOOL_API_TOKEN (or DOKITOOL_OWNER_TOKEN) in the environment")
    return None, None


def load_api_token(*, required: bool = False, env: Mapping[str, str] | None = None) -> str | None:
    """Read token strictly from DOKITOOL_API_TOKEN (fallback DOKITOOL_OWNER_TOKEN)."""
    token, _ = load_api_token_with_source(required=required, env=env)
    return token


def _parse_ip(raw_host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(raw_host.strip("[]").split("%", 1)[0])
    except ValueError:
        return None


def _is_loopback_ip(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return addr.ipv4_mapped.is_loopback if (isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped) else addr.is_loopback


def is_loopback_host(host: str) -> bool:
    norm = (host or "").strip().lower().rstrip(".")
    if norm == "localhost" or (norm.endswith(".localhost") and all(_DNS_LABEL_RE.match(lbl) for lbl in norm.split("."))):
        return True
    ip = _parse_ip(norm)
    return _is_loopback_ip(ip) if ip is not None else False


def is_public_ip(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True strictly for globally routable public unicast IPv4/IPv6 addresses."""
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return is_public_ip(addr.ipv4_mapped)
    if (addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_multicast
            or addr.is_reserved or addr.is_unspecified or getattr(addr, "is_site_local", False) or not addr.is_global):
        return False
    nets = _FORBIDDEN_IPV4_NETS if isinstance(addr, ipaddress.IPv4Address) else _FORBIDDEN_IPV6_NETS
    return not any(addr in net for net in nets)


def _check_blocked_suffix(host: str) -> None:
    if any(host == s or host.endswith("." + s) for s in BLOCKED_HOST_SUFFIXES):
        raise SecurityError(f"Blocked internal/local hostname suffix: {host}")


def _validate_url_syntax(raw_url: str) -> urllib.parse.SplitResult:
    if not isinstance(raw_url, str) or not raw_url or len(raw_url) > MAX_URL_LENGTH:
        raise SecurityError("URL must be a non-empty string within length limits")
    if any(ord(ch) <= 0x20 or ord(ch) >= 0x7F or ch in ("\\", "#") for ch in raw_url):
        raise SecurityError("URL contains forbidden control, whitespace, backslash, or fragment characters")
    parsed = urllib.parse.urlsplit(raw_url)
    if parsed.scheme.lower() not in ("http", "https"):
        raise SecurityError(f"Unsupported URL scheme: {parsed.scheme or '<empty>'}")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc or not parsed.hostname:
        raise SecurityError("URL userinfo is forbidden and hostname is required")
    try:
        port = parsed.port
    except ValueError as exc:
        raise SecurityError("URL contains an invalid port") from exc
    if port is not None and not (1 <= port <= 65535):
        raise SecurityError("URL port out of range")
    return parsed


def is_hosted_public_api_base(api_base: Any) -> bool:
    """Return True when api_base points to the official public hosted DokiTool origin."""
    if not isinstance(api_base, str):
        return False
    try:
        parsed = urllib.parse.urlsplit(api_base.strip())
    except ValueError:
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    return host in HOSTED_PUBLIC_API_HOSTS


def validate_api_base(api_base: str) -> str:
    """Validate --api-base: public https:// host OR loopback http(s)://127.0.0.1|localhost|::1."""
    cleaned = (api_base or "").strip().rstrip("/")
    parsed = _validate_url_syntax(cleaned)
    if parsed.query or parsed.fragment:
        raise SecurityError("--api-base must not contain query parameters or fragments")
    host = (parsed.hostname or "").lower().rstrip(".")
    if is_loopback_host(host):
        return cleaned
    if parsed.scheme.lower() != "https":
        raise SecurityError("Refusing plaintext http:// --api-base for non-loopback host")
    _check_blocked_suffix(host)
    ip = _parse_ip(host)
    if ip is not None and not is_public_ip(ip):
        raise SecurityError("Refusing non-public IP literal for --api-base")
    return cleaned


def _resolve_and_pin(
    host: str, parsed: urllib.parse.SplitResult,
    resolver: Callable[..., list[Any]] | None,
    predicate: Callable[[ipaddress.IPv4Address | ipaddress.IPv6Address], bool],
    reject_label: str,
) -> tuple[str, ...]:
    port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    try:
        infos = (resolver or socket.getaddrinfo)(host, port, 0, socket.SOCK_STREAM)
    except OSError as exc:
        raise SecurityError(f"DNS resolution failed for host {host}") from exc
    if not infos:
        raise SecurityError(f"DNS resolution returned no addresses for host {host}")
    pinned: list[str] = []
    for entry in infos:
        resolved_ip = _parse_ip(str(entry[4][0]))
        if resolved_ip is None or not predicate(resolved_ip):
            raise SecurityError(f"Host {host} resolved to {reject_label} IP address")
        ip_text = str(resolved_ip)
        if ip_text not in pinned:
            pinned.append(ip_text)
    return tuple(pinned)


def validate_and_resolve_remote_url(
    url: str, *, allow_loopback: bool = False, resolve_dns: bool = True,
    resolver: Callable[..., list[Any]] | None = None,
    allowed_ports: frozenset[int] | None = None,
    allowed_loopback_origin: tuple[str, str, int] | None = None,
) -> tuple[urllib.parse.SplitResult, tuple[str, ...]]:
    """Enforce secondary anti-SSRF validation and return (parsed_url, validated_pinned_ips)."""
    parsed = _validate_url_syntax(url)
    host = (parsed.hostname or "").lower().rstrip(".")
    if "%" in host:
        raise SecurityError("Scoped IPv6 addresses are forbidden")
    effective_port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    if is_loopback_host(host):
        if allowed_loopback_origin is not None:
            if (parsed.scheme.lower(), host, effective_port) != allowed_loopback_origin:
                raise SecurityError("Loopback address does not match allowed origin")
        elif not allow_loopback:
            raise SecurityError("Loopback address is forbidden for media/subtitle fetch")
        ip = _parse_ip(host)
        if ip is not None:
            return parsed, (str(ip),)
        if not resolve_dns:
            return parsed, ("127.0.0.1", "::1")
        return parsed, _resolve_and_pin(host, parsed, resolver, _is_loopback_ip, "non-loopback")
    if allowed_ports is not None and effective_port not in allowed_ports:
        raise SecurityError(f"Non-standard remote port {effective_port} is forbidden")
    _check_blocked_suffix(host)
    ip = _parse_ip(host)
    if ip is not None:
        if not is_public_ip(ip):
            raise SecurityError("Non-public IP literal is forbidden")
        return parsed, (str(ip),)
    labels = host.split(".")
    if len(labels) < 2 or not _PUBLIC_TLD_RE.match(labels[-1]) or not all(_DNS_LABEL_RE.match(lbl) for lbl in labels):
        raise SecurityError(f"Invalid public DNS hostname: {host}")
    pinned = _resolve_and_pin(host, parsed, resolver, is_public_ip, "non-public") if resolve_dns else ()
    return parsed, pinned


def validate_remote_url(
    url: str, *, allow_loopback: bool = False, resolve_dns: bool = True,
    resolver: Callable[..., list[Any]] | None = None,
    allowed_ports: frozenset[int] | None = None,
    allowed_loopback_origin: tuple[str, str, int] | None = None,
) -> urllib.parse.SplitResult:
    """Enforce secondary anti-SSRF validation (scheme, userinfo, suffix, IP literal, DNS)."""
    parsed, _ = validate_and_resolve_remote_url(
        url, allow_loopback=allow_loopback, resolve_dns=resolve_dns,
        resolver=resolver, allowed_ports=allowed_ports,
        allowed_loopback_origin=allowed_loopback_origin,
    )
    return parsed


def is_bilibili_media_host(url: str) -> bool:
    """Narrow Bilibili CDN matcher (bilivideo.com/.cn, hdslb.com, and Bilibili Akamai UPOS/upgcxcode only)."""
    if not isinstance(url, str):
        return False
    trimmed = url.strip()
    if not trimmed or len(trimmed) > 4096:
        return False
    if any(ord(ch) <= 0x20 or ord(ch) >= 0x7F or ch in ("\\", "#") for ch in trimmed):
        return False
    try:
        parsed = urllib.parse.urlsplit(trimmed)
    except ValueError:
        return False
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        return False
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return False
    netloc = parsed.netloc
    if not netloc or netloc.endswith(":") or "[" in netloc or "]" in netloc:
        return False
    if ":" in netloc:
        host_part, port_part = netloc.rsplit(":", 1)
        expected_port = "443" if scheme == "https" else "80"
        if port_part != expected_port or ":" in host_part:
            return False
    else:
        host_part = netloc
    host_raw = host_part.lower()
    host = host_raw[:-1] if host_raw.endswith(".") else host_raw
    if not host or len(host) > 253 or _parse_ip(host) is not None:
        return False
    labels = host.split(".")
    if len(labels) < 2 or not all(_DNS_LABEL_RE.match(lbl) for lbl in labels):
        return False
    if len(labels) >= 3 and host.endswith((".bilivideo.com", ".bilivideo.cn", ".hdslb.com")):
        return True
    if len(labels) >= 3 and host.endswith(".akamaized.net"):
        sub_prefix = ".".join(labels[:-2])
        return host.startswith("upos-") or "bili" in sub_prefix or "/upgcxcode/" in parsed.path.lower()
    return False


_TIKTOK_MEDIA_SUFFIXES = (
    ".tiktokcdn.com",
    ".tiktokcdn-us.com",
    ".tiktokcdn-eu.com",
    ".tiktokv.com",
)

_WEIBO_MEDIA_SUFFIXES = (
    ".weibocdn.com",
    ".sinaimg.cn",
)


def _has_tiktok_chain_token(raw_query: str) -> bool:
    """Detect cookie-bound tk=tt_chain_token query params across '&'/';' and percent-escapes."""
    if not raw_query:
        return False
    for pair in re.split(r"[&;]", raw_query):
        if "=" not in pair:
            continue
        raw_key, raw_val = pair.split("=", 1)
        key = urllib.parse.unquote_plus(raw_key).strip().lower()
        if key != "tk":
            continue
        val = urllib.parse.unquote_plus(raw_val).strip().lower()
        if val == "tt_chain_token":
            return True
    return False


def is_tiktok_media_host(url: str) -> bool:
    """Narrow zero-Cookie TikTok CDN matcher aligned with backend AllowedMediaURL & Extension DNR Rule 1009.

    Matches strict HTTPS subdomains on standard port 443 under .tiktokcdn.com,
    .tiktokcdn-us.com, .tiktokcdn-eu.com, and .tiktokv.com; explicitly rejects
    *-webapp-prime.tiktok.com, *.tiktok.com, IP literals, invalid DNS labels,
    control/non-ASCII/backslash/fragment characters, malformed ports, and
    cookie-bound tk=tt_chain_token URLs.
    """
    if not isinstance(url, str):
        return False
    trimmed = url.strip()
    if not trimmed or len(trimmed) > 4096:
        return False
    if any(ord(ch) <= 0x20 or ord(ch) >= 0x7F or ch in ("\\", "#") for ch in trimmed):
        return False
    try:
        parsed = urllib.parse.urlsplit(trimmed)
    except ValueError:
        return False
    if parsed.scheme.lower() != "https" or parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return False
    netloc = parsed.netloc
    if not netloc or netloc.endswith(":") or "[" in netloc or "]" in netloc:
        return False
    if ":" in netloc:
        host_part, port_part = netloc.rsplit(":", 1)
        if port_part != "443" or ":" in host_part:
            return False
    else:
        host_part = netloc
    host_raw = host_part.lower()
    host = host_raw[:-1] if host_raw.endswith(".") else host_raw
    if not host or len(host) > 253 or _parse_ip(host) is not None:
        return False
    labels = host.split(".")
    if len(labels) < 3 or not all(_DNS_LABEL_RE.match(lbl) for lbl in labels):
        return False
    if host == "tiktok.com" or host.endswith(".tiktok.com"):
        return False
    if not any(host.endswith(suffix) and len(host) > len(suffix) for suffix in _TIKTOK_MEDIA_SUFFIXES):
        return False
    if _has_tiktok_chain_token(parsed.query):
        return False
    return True


def is_weibo_media_host(url: str) -> bool:
    """Narrow zero-Cookie Weibo CDN matcher aligned with backend AllowedMediaURL & Extension DNR Rule 1003.

    Matches strict HTTPS subdomains on standard port 443 under .weibocdn.com
    and .sinaimg.cn; explicitly rejects cleartext http://, bare weibo.com /
    *.weibo.com page hosts, apex domains, IP literals, invalid DNS labels,
    control/non-ASCII/backslash/fragment characters, userinfo, and non-443 ports.
    """
    if not isinstance(url, str):
        return False
    trimmed = url.strip()
    if not trimmed or len(trimmed) > 4096:
        return False
    if any(ord(ch) <= 0x20 or ord(ch) >= 0x7F or ch in ("\\", "#") for ch in trimmed):
        return False
    try:
        parsed = urllib.parse.urlsplit(trimmed)
    except ValueError:
        return False
    if parsed.scheme.lower() != "https" or parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return False
    netloc = parsed.netloc
    if not netloc or netloc.endswith(":") or "[" in netloc or "]" in netloc:
        return False
    if ":" in netloc:
        host_part, port_part = netloc.rsplit(":", 1)
        if port_part != "443" or ":" in host_part:
            return False
    else:
        host_part = netloc
    host_raw = host_part.lower()
    host = host_raw[:-1] if host_raw.endswith(".") else host_raw
    if not host or len(host) > 253 or _parse_ip(host) is not None:
        return False
    labels = host.split(".")
    if len(labels) < 3 or not all(_DNS_LABEL_RE.match(lbl) for lbl in labels):
        return False
    return any(host.endswith(suffix) and len(host) > len(suffix) for suffix in _WEIBO_MEDIA_SUFFIXES)


def build_media_headers(url: str, *, extra_headers: Mapping[str, str] | None = None) -> dict[str, str]:
    """Build zero-Cookie CDN headers with narrow Bilibili / TikTok / Weibo Referer only."""
    headers = {"User-Agent": DEFAULT_USER_AGENT, "Accept": "*/*"}
    if is_bilibili_media_host(url):
        headers["Referer"] = "https://www.bilibili.com/"
    elif is_tiktok_media_host(url):
        headers["Referer"] = "https://www.tiktok.com/"
    elif is_weibo_media_host(url):
        headers["Referer"] = "https://weibo.com/"
    for key, value in (extra_headers or {}).items():
        if key.lower().strip() not in ("cookie", "authorization", "proxy-authorization", "referer"):
            headers[key] = value
    return headers


def sanitize_filename_stem(text: str, max_chars: int = 64) -> str:
    cleaned = re.sub(r"_+", "_", re.sub(r"[^A-Za-z0-9._-]+", "_", text or "")).strip("._-")[:max_chars].strip("._-")
    return "media" if (not cleaned or cleaned.upper() in _WINDOWS_RESERVED) else cleaned


def validate_output_dir(output_dir: str | Path, *, create: bool = False) -> Path:
    raw = str(output_dir)
    if not raw.strip() or "\x00" in raw:
        raise SecurityError("Output directory must be a non-empty valid path")
    path = Path(raw)
    if path.is_symlink():
        raise SecurityError("Output directory itself cannot be a symlink")
    root = path.resolve()
    if create:
        root.mkdir(parents=True, exist_ok=True)
    if not root.exists() or not root.is_dir():
        raise SecurityError(f"Output directory does not exist or is not a directory: {root}")
    return root


def resolve_jailed_path(output_dir: Path, relative_target: str | Path, *, allow_subdirs: bool = False) -> Path:
    """Canonicalize and strictly jail a relative filename inside output_dir (reject .. and symlinks)."""
    root = validate_output_dir(output_dir, create=False)
    raw = str(relative_target or "")
    if not raw or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw) or "\\" in raw or ":" in raw or raw.startswith(("~", "/")):
        raise SecurityError("Invalid target filename: control char, colon, absolute, empty, or backslash path rejected")
    rel = Path(raw)
    if rel.is_absolute() or not rel.parts or any(p in ("", ".", "..") for p in rel.parts):
        raise SecurityError("Path traversal segments are forbidden")
    if not allow_subdirs and len(rel.parts) != 1:
        raise SecurityError("Subdirectory paths are not permitted for target filename")
    for part in rel.parts:
        if part.endswith((".", " ")):
            raise SecurityError("Target filename must not end with a trailing dot or space")
        stem = part.split(".", 1)[0].upper()
        if stem in _WINDOWS_RESERVED:
            raise SecurityError(f"Target filename uses Windows reserved device name: {part}")
    cursor = root
    for part in rel.parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise SecurityError("Symlink component inside output directory is forbidden")
    candidate = cursor.resolve()
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise SecurityError("Resolved path escapes output directory") from exc
    if candidate == root:
        raise SecurityError("Target path cannot equal output directory root")
    return candidate


def __getattr__(name: str) -> Any:
    if name in ("SafeHTTPFetcher", "build_safe_opener", "has_env_proxy_for", "SafeRedirectHandler"):
        if __package__:
            from . import http_transport
        else:
            import http_transport
        return getattr(http_transport, name)
    if name == "_build_safe_opener":
        if __package__:
            from . import http_transport
        else:
            import http_transport
        return http_transport.build_safe_opener
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
