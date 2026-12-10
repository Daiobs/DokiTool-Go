"""Zero-Cookie, DNS-rebinding-resistant HTTP transport for dokitool-agent.

Zero third-party dependencies (Python 3.9+ standard library only).
"""
from __future__ import annotations

from collections import deque
import http.client
import ipaddress
import os
from pathlib import Path
import socket
import ssl
import threading
import time
from typing import Any, Callable, Mapping, Sequence
import urllib.error
import urllib.parse
import urllib.request

if __package__:
    from .security import (
        FetchResponse, HTTPStatusError, MAX_ERROR_BODY_BYTES, MAX_MEDIA_BYTES, MAX_REDIRECTS,
        STANDARD_HTTP_PORTS, STREAM_CHUNK_BYTES, SecurityError, SizeLimitExceededError,
        build_media_headers, is_loopback_host, is_public_ip, resolve_jailed_path,
        validate_and_resolve_remote_url,
    )
else:
    from security import (
        FetchResponse, HTTPStatusError, MAX_ERROR_BODY_BYTES, MAX_MEDIA_BYTES, MAX_REDIRECTS,
        STANDARD_HTTP_PORTS, STREAM_CHUNK_BYTES, SecurityError, SizeLimitExceededError,
        build_media_headers, is_loopback_host, is_public_ip, resolve_jailed_path,
        validate_and_resolve_remote_url,
    )

_POOL_MAX_IDLE_TOTAL = 32
_POOL_MAX_IDLE_PER_KEY = 8
_POOL_IDLE_TTL_SECONDS = 30.0
_DNS_CACHE_TTL_SECONDS = 20.0
_DNS_CACHE_MAX_ENTRIES = 128
_STALE_KEEPALIVE_ERRORS = (
    http.client.RemoteDisconnected,
    http.client.BadStatusLine,
    http.client.CannotSendRequest,
    http.client.ResponseNotReady,
    ConnectionResetError,
    BrokenPipeError,
)


def _connect_pinned_ip(
    ip_str: str, port: int, timeout: Any, source_address: tuple[str, int] | None = None
) -> socket.socket:
    """Connect directly to an already-validated numeric IP without re-querying DNS."""
    addr = ipaddress.ip_address(ip_str)
    family = socket.AF_INET6 if isinstance(addr, ipaddress.IPv6Address) else socket.AF_INET
    sockaddr: tuple[Any, ...] = (ip_str, port, 0, 0) if family == socket.AF_INET6 else (ip_str, port)
    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        if isinstance(timeout, (int, float)):
            sock.settimeout(timeout)
        if source_address:
            sock.bind(source_address)
        sock.connect(sockaddr)
        return sock
    except OSError:
        sock.close()
        raise


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection dialing pre-validated IP(s) while preserving original Host header."""

    def __init__(self, host: str, *args: Any, pinned_ips: Sequence[str] = (), **kwargs: Any) -> None:
        self._pinned_ips = tuple(pinned_ips)
        self.connected_ip: str | None = None
        super().__init__(host, *args, **kwargs)

    def connect(self) -> None:
        if not self._pinned_ips:
            super().connect()
            return
        last_err: OSError | None = None
        for ip in self._pinned_ips:
            try:
                self.sock = _connect_pinned_ip(ip, self.port, self.timeout, self.source_address)
                self.connected_ip = ip
                if self._tunnel_host:
                    self._tunnel()
                return
            except OSError as exc:
                last_err = exc
        raise last_err or OSError(f"Failed to connect to pinned IP for {self.host}")


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection dialing pre-validated IP(s) while preserving SNI and cert host."""

    def __init__(self, host: str, *args: Any, pinned_ips: Sequence[str] = (), **kwargs: Any) -> None:
        self._pinned_ips = tuple(pinned_ips)
        self.connected_ip: str | None = None
        super().__init__(host, *args, **kwargs)

    def connect(self) -> None:
        if not self._pinned_ips:
            super().connect()
            return
        last_err: OSError | None = None
        for ip in self._pinned_ips:
            sock: socket.socket | None = None
            try:
                sock = _connect_pinned_ip(ip, self.port, self.timeout, self.source_address)
                if self._tunnel_host:
                    self.sock = sock
                    self._tunnel()
                server_hostname = self._tunnel_host or self.host
                self.sock = self._context.wrap_socket(sock, server_hostname=server_hostname)
                self.connected_ip = ip
                return
            except OSError as exc:
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                self.sock, last_err = None, exc
        raise last_err or OSError(f"Failed to establish TLS to pinned IP for {self.host}")


class PinnedHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, pinned_ips: Sequence[str] = ()) -> None:
        super().__init__()
        self._pinned_ips = tuple(pinned_ips)

    def http_open(self, req: urllib.request.Request) -> Any:
        return self.do_open(_PinnedHTTPConnection, req, pinned_ips=self._pinned_ips)


class PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, context: ssl.SSLContext | None = None, pinned_ips: Sequence[str] = ()) -> None:
        super().__init__(context=context)
        self._pinned_ips = tuple(pinned_ips)

    def https_open(self, req: urllib.request.Request) -> Any:
        return self.do_open(_PinnedHTTPSConnection, req, context=self._context, pinned_ips=self._pinned_ips)


_SUPPORTED_PROXY_SCHEMES = frozenset({"http"})
_B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"


def _b64encode_ascii(data: bytes) -> str:
    """Pure-Python RFC 4648 Base64 encoder (keeps http_transport within narrow AST stdlib allowlist)."""
    if not data:
        return ""
    out: list[str] = []
    n = len(data)
    for i in range(0, n, 3):
        b0 = data[i]
        b1 = data[i + 1] if i + 1 < n else 0
        b2 = data[i + 2] if i + 2 < n else 0
        triple = (b0 << 16) | (b1 << 8) | b2
        out.append(_B64_ALPHABET[(triple >> 18) & 0x3F])
        out.append(_B64_ALPHABET[(triple >> 12) & 0x3F])
        out.append(_B64_ALPHABET[(triple >> 6) & 0x3F] if i + 1 < n else "=")
        out.append(_B64_ALPHABET[triple & 0x3F] if i + 2 < n else "=")
    return "".join(out)


def _lookup_env_proxy_var(
    lower_name: str, upper_name: str, env: Mapping[str, str] | None = None
) -> tuple[bool, str, str]:
    """Return (explicitly_defined, stripped_value, env_var_name) honoring lowercase empty overrides."""
    source = os.environ if env is None else env
    if lower_name in source:
        return True, str(source[lower_name]).strip(), lower_name
    if upper_name in source:
        return True, str(source[upper_name]).strip(), upper_name
    return False, "", upper_name


def _validate_proxy_url(raw_proxy: str, *, env_var: str) -> str:
    """Validate an opt-in environment proxy URL for Python stdlib HTTP transport.

    Supports http://[user:pass@]host[:port] and bare host:port (normalized to http://).
    Fails closed with a clear, credential-free SecurityError (with __cause__ suppressed)
    on unsupported schemes (such as socks5://, socks5h://, socks4://, or https://) or
    malformed proxy values (including malformed IPv6 brackets or missing @host).
    """
    val = (raw_proxy or "").strip()
    if not val:
        raise SecurityError(f"Empty proxy URL in {env_var}")
    if len(val) > 2048 or any(ord(ch) <= 0x20 or ord(ch) >= 0x7F or ch in ("\\", "#") for ch in val):
        raise SecurityError(f"Invalid proxy URL in {env_var}: contains forbidden control, whitespace, or fragment characters")
    if "://" in val:
        try:
            parsed = urllib.parse.urlsplit(val)
        except ValueError:
            raise SecurityError(f"Invalid HTTP proxy URL in {env_var}: expected http://host:port") from None
        scheme = parsed.scheme.lower()
        if scheme not in _SUPPORTED_PROXY_SCHEMES:
            raise SecurityError(
                f"Unsupported proxy scheme '{scheme}://' in {env_var}: Python stdlib transport "
                "supports HTTP proxies (http://host:port) only; SOCKS/HTTPS proxies require a local "
                "HTTP proxy adapter (or pass --no-proxy)."
            )
        normalized = val
    else:
        try:
            parsed = urllib.parse.urlsplit(f"http://{val}")
        except ValueError:
            raise SecurityError(f"Invalid HTTP proxy URL in {env_var}: expected http://host:port") from None
        normalized = f"http://{val}"
    if not parsed.hostname:
        raise SecurityError(f"Invalid HTTP proxy URL in {env_var}: expected http://host:port")
    try:
        port = parsed.port
    except ValueError:
        raise SecurityError(f"Invalid HTTP proxy port in {env_var}: expected http://host:port") from None
    if port is not None and not (1 <= port <= 65535):
        raise SecurityError(f"Invalid HTTP proxy port in {env_var}: port out of range")
    if parsed.query or parsed.path not in ("", "/"):
        raise SecurityError(f"Invalid HTTP proxy URL in {env_var}: unexpected path or query")
    return normalized


def _parse_no_proxy_entry(raw_entry: str) -> tuple[str, int | None, bool] | None:
    """Parse one NO_PROXY token into (pattern_host, optional_port, is_wildcard_subdomain)."""
    entry = raw_entry.strip().lower()
    if not entry:
        return None
    if entry == "*":
        return "*", None, False
    entry_port: int | None = None
    host_part = entry
    if entry.startswith("["):
        close_idx = entry.find("]")
        if close_idx <= 1:
            return None
        host_part = entry[1:close_idx]
        rest = entry[close_idx + 1 :]
        if rest:
            if not rest.startswith(":"):
                return None
            port_str = rest[1:]
            if not port_str.isascii() or not port_str.isdigit():
                return None
            p = int(port_str)
            if not (1 <= p <= 65535):
                return None
            entry_port = p
    elif "/" not in entry and entry.count(":") == 1:
        h, port_str = entry.rsplit(":", 1)
        if not port_str.isascii() or not port_str.isdigit():
            return None
        p = int(port_str)
        if not (1 <= p <= 65535):
            return None
        host_part = h
        entry_port = p
    is_glob_sub = False
    if host_part.startswith("*."):
        host_part = host_part[2:]
        is_glob_sub = True
    host_part = host_part.rstrip(".")
    if not host_part:
        return None
    return host_part, entry_port, is_glob_sub


def _is_proxy_bypassed(
    host: str,
    port: int | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> bool:
    """Evaluate process env no_proxy / NO_PROXY deterministically without OS sysconf/registry fallback."""
    defined, raw_no_proxy, _ = _lookup_env_proxy_var("no_proxy", "NO_PROXY", env=env)
    if not defined or not raw_no_proxy:
        return False
    norm_host = (host or "").strip().lower()
    if norm_host.startswith("[") and norm_host.endswith("]"):
        norm_host = norm_host[1:-1]
    norm_host = norm_host.rstrip(".")
    if not norm_host:
        return False
    target_ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None
    try:
        target_ip = ipaddress.ip_address(norm_host)
    except ValueError:
        target_ip = None

    for raw_token in raw_no_proxy.split(","):
        parsed = _parse_no_proxy_entry(raw_token)
        if parsed is None:
            continue
        pat_host, pat_port, is_glob_sub = parsed
        if pat_host == "*":
            return True
        if pat_port is not None:
            if port is None or int(port) != pat_port:
                continue
        if "/" in pat_host:
            if target_ip is not None:
                try:
                    net = ipaddress.ip_network(pat_host, strict=False)
                except ValueError:
                    continue
                if target_ip in net:
                    return True
            continue
        try:
            pat_ip = ipaddress.ip_address(pat_host)
        except ValueError:
            pat_ip = None
        if pat_ip is not None:
            if target_ip is not None and target_ip == pat_ip:
                return True
            continue
        if is_glob_sub:
            base = pat_host.lstrip(".")
            if base and norm_host.endswith("." + base):
                return True
        else:
            base = pat_host.lstrip(".")
            if base and (norm_host == base or norm_host.endswith("." + base)):
                return True
    return False


def _resolve_raw_env_proxy_for_scheme(
    scheme: str, host: str, port: int | None = None, *, env: Mapping[str, str] | None = None
) -> tuple[str, str] | None:
    """Return (raw_proxy_value, env_var_name) for scheme/host, or None when unset or NO_PROXY-bypassed."""
    norm_scheme = (scheme or "").strip().lower()
    if norm_scheme not in ("http", "https"):
        return None
    eff_port = port if port is not None else (443 if norm_scheme == "https" else 80)
    if _is_proxy_bypassed(host, eff_port, env=env):
        return None
    defined, val, var_name = _lookup_env_proxy_var(f"{norm_scheme}_proxy", f"{norm_scheme.upper()}_PROXY", env=env)
    if defined:
        # Lowercase empty override (e.g., http_proxy="") explicitly disables proxying for this scheme.
        if not val:
            if var_name == f"{norm_scheme}_proxy":
                return None
        else:
            return val, var_name
    all_defined, all_val, all_var = _lookup_env_proxy_var("all_proxy", "ALL_PROXY", env=env)
    if all_defined and all_val:
        return all_val, all_var
    return None


def resolve_env_proxy_for(scheme: str, host: str, port: int | None = None) -> str | None:
    """Resolve and validate the opt-in environment HTTP proxy for (scheme, host, port).

    Precedence: <scheme>_proxy > <SCHEME>_PROXY > all_proxy > ALL_PROXY, honoring NO_PROXY/no_proxy
    and explicit lowercase empty overrides. Raises SecurityError on unsupported schemes (e.g. socks5://).
    """
    resolved = _resolve_raw_env_proxy_for_scheme(scheme, host, port)
    if resolved is None:
        return None
    raw_proxy, env_var = resolved
    return _validate_proxy_url(raw_proxy, env_var=env_var)


def _get_env_proxies() -> dict[str, str]:
    """Read validated HTTP(S) proxies strictly from process env vars (incl. HTTP-form ALL_PROXY)."""
    proxies: dict[str, str] = {}
    for scheme in ("http", "https"):
        defined, val, var_name = _lookup_env_proxy_var(f"{scheme}_proxy", f"{scheme.upper()}_PROXY")
        raw_val = ""
        src_var = var_name
        if defined:
            if not val and var_name == f"{scheme}_proxy":
                continue
            raw_val = val
        if not raw_val:
            all_defined, all_val, all_var = _lookup_env_proxy_var("all_proxy", "ALL_PROXY")
            if all_defined and all_val:
                raw_val = all_val
                src_var = all_var
        if raw_val:
            try:
                proxies[scheme] = _validate_proxy_url(raw_val, env_var=src_var)
            except SecurityError:
                continue
    return proxies


def has_env_proxy_for(scheme: str, host: str, port: int | None = None) -> bool:
    """Return True if an environment proxy applies to the target host (respecting NO_PROXY)."""
    return _resolve_raw_env_proxy_for_scheme(scheme, host, port) is not None


def _extract_request_host_port(req: urllib.request.Request) -> tuple[str, int | None]:
    try:
        parsed = urllib.parse.urlsplit(req.full_url)
        host = (parsed.hostname or "").lower().rstrip(".")
        port = parsed.port
        if port is None:
            scheme = parsed.scheme.lower()
            if scheme == "https":
                port = 443
            elif scheme == "http":
                port = 80
        return host, port
    except ValueError:
        return (req.host or "").lower().rstrip("."), None


class _ExplicitProxyHandler(urllib.request.ProxyHandler):
    """ProxyHandler using explicit validated proxies and env-only NO_PROXY (never stdlib proxy_bypass / OS sysconf)."""

    def __init__(self, proxies: Mapping[str, str], *, honor_env_bypass: bool = False) -> None:
        self._honor_env_bypass = bool(honor_env_bypass)
        super().__init__(dict(proxies))

    def proxy_open(self, req: urllib.request.Request, proxy: str, type: str) -> Any:
        if self._honor_env_bypass:
            req_host, req_port = _extract_request_host_port(req)
            if _is_proxy_bypassed(req_host, req_port):
                return None
        normalized = _validate_proxy_url(proxy, env_var="proxy_map")
        parsed = urllib.parse.urlsplit(normalized)
        proxy_scheme = parsed.scheme.lower()
        p_host = parsed.hostname or ""
        p_port = parsed.port
        if ":" in p_host:
            hostport = f"[{p_host}]:{p_port}" if p_port is not None else f"[{p_host}]"
        else:
            hostport = f"{p_host}:{p_port}" if p_port is not None else p_host
        if parsed.username is not None:
            raw_user = urllib.parse.unquote(parsed.username)
            raw_pass = urllib.parse.unquote(parsed.password or "")
            creds = _b64encode_ascii(f"{raw_user}:{raw_pass}".encode("utf-8"))
            req.add_unredirected_header("Proxy-authorization", "Basic " + creds)
        req.set_proxy(hostport, proxy_scheme)
        setattr(req, "_dokitool_proxy_applied", True)
        return None


class _ProxyRequiredHTTPHandler(urllib.request.HTTPHandler):
    """Fail-closed HTTPHandler when explicit proxy routing is mandatory (refuses unpinned direct fallback)."""

    def http_open(self, req: urllib.request.Request) -> Any:
        if not getattr(req, "_dokitool_proxy_applied", False) or not req.has_proxy():
            raise SecurityError("Refusing unpinned direct HTTP connection when explicit proxy is required")
        return super().http_open(req)


class _ProxyRequiredHTTPSHandler(urllib.request.HTTPSHandler):
    """Fail-closed HTTPSHandler when explicit proxy routing is mandatory (refuses unpinned direct fallback)."""

    def https_open(self, req: urllib.request.Request) -> Any:
        if not getattr(req, "_dokitool_proxy_applied", False) or not getattr(req, "_tunnel_host", None):
            raise SecurityError("Refusing unpinned direct HTTPS connection when explicit proxy is required")
        return super().https_open(req)


def build_safe_opener(
    *,
    bypass_proxy: bool,
    pinned_ips: Sequence[str] = (),
    ssl_context: ssl.SSLContext | None = None,
    proxy_map: Mapping[str, str] | None = None,
) -> urllib.request.OpenerDirector:
    """Build OpenerDirector with NO cookies, NO auto-redirects, NO file/ftp handlers, NO OS proxies."""
    opener = urllib.request.OpenerDirector()
    ctx = ssl_context if ssl_context is not None else ssl.create_default_context()
    explicit_proxy_mode = (not bypass_proxy) and (proxy_map is not None)
    effective_proxies = {} if bypass_proxy else (dict(proxy_map) if proxy_map is not None else _get_env_proxies())
    require_proxy = explicit_proxy_mode and bool(effective_proxies)
    use_pin = bool(pinned_ips) and (bypass_proxy or not effective_proxies)
    if require_proxy:
        http_handler: urllib.request.BaseHandler = _ProxyRequiredHTTPHandler()
        https_handler: urllib.request.BaseHandler = _ProxyRequiredHTTPSHandler(context=ctx)
    elif use_pin:
        http_handler = PinnedHTTPHandler(pinned_ips)
        https_handler = PinnedHTTPSHandler(context=ctx, pinned_ips=pinned_ips)
    else:
        http_handler = urllib.request.HTTPHandler()
        https_handler = urllib.request.HTTPSHandler(context=ctx)
    handlers = (
        _ExplicitProxyHandler(effective_proxies, honor_env_bypass=not explicit_proxy_mode),
        http_handler,
        https_handler,
        urllib.request.HTTPDefaultErrorHandler(),
        urllib.request.HTTPErrorProcessor(),
    )
    for handler in handlers:
        opener.add_handler(handler)
    return opener


class _InflightDNS:
    """Singleflight slot coalescing concurrent cold DNS lookups for one (host, port)."""

    __slots__ = ("done", "generation", "ips", "error")

    def __init__(self, generation: int) -> None:
        self.done = threading.Event()
        self.generation = generation
        self.ips: tuple[str, ...] = ()
        self.error: BaseException | None = None


class _PinnedConnectionPool:
    """Bounded thread-safe HTTP/1.1 Keep-Alive pool keyed by (scheme, host, port, pinned_ip)."""

    def __init__(
        self,
        *,
        max_idle_total: int = _POOL_MAX_IDLE_TOTAL,
        max_idle_per_key: int = _POOL_MAX_IDLE_PER_KEY,
        idle_ttl: float = _POOL_IDLE_TTL_SECONDS,
    ) -> None:
        self._lock = threading.Lock()
        self._max_idle_total = max(1, int(max_idle_total))
        self._max_idle_per_key = max(1, int(max_idle_per_key))
        self._idle_ttl = max(1.0, float(idle_ttl))
        self._sweep_interval = min(5.0, self._idle_ttl / 2.0)
        self._last_sweep_ts = 0.0
        self._idle: dict[tuple[str, str, int, str], deque[tuple[http.client.HTTPConnection, float]]] = {}
        # Global insertion order for O(1)-amortized oldest eviction; stale entries are discarded lazily.
        self._fifo: deque[tuple[tuple[str, str, int, str], http.client.HTTPConnection]] = deque()
        self._total_idle = 0
        self._closed = False

    def _evict_key_expired_locked(
        self, key: tuple[str, str, int, str], dq: deque[tuple[http.client.HTTPConnection, float]], now: float
    ) -> list[http.client.HTTPConnection]:
        to_close: list[http.client.HTTPConnection] = []
        while dq and (now - dq[0][1]) >= self._idle_ttl:
            conn, _ = dq.popleft()
            self._total_idle -= 1
            to_close.append(conn)
        if not dq:
            self._idle.pop(key, None)
        return to_close

    def _evict_expired_locked(self, now: float, *, force: bool = False) -> list[http.client.HTTPConnection]:
        if not force and (now - self._last_sweep_ts) < self._sweep_interval:
            return []
        self._last_sweep_ts = now
        to_close: list[http.client.HTTPConnection] = []
        empty_keys: list[tuple[str, str, int, str]] = []
        for key, dq in self._idle.items():
            while dq and (now - dq[0][1]) >= self._idle_ttl:
                conn, _ = dq.popleft()
                self._total_idle -= 1
                to_close.append(conn)
            if not dq:
                empty_keys.append(key)
        for key in empty_keys:
            del self._idle[key]
        if self._total_idle == 0:
            self._fifo.clear()
        return to_close

    def _evict_global_oldest_locked(self) -> list[http.client.HTTPConnection]:
        to_close: list[http.client.HTTPConnection] = []
        while self._total_idle >= self._max_idle_total and self._idle:
            evicted = False
            while self._fifo:
                cand_key, cand_conn = self._fifo.popleft()
                dq = self._idle.get(cand_key)
                if dq and dq[0][0] is cand_conn:
                    dq.popleft()
                    self._total_idle -= 1
                    if not dq:
                        del self._idle[cand_key]
                    to_close.append(cand_conn)
                    evicted = True
                    break
            if not evicted:
                # Defensive fallback if _fifo drifted behind LIFO pops.
                oldest_key: tuple[str, str, int, str] | None = None
                oldest_ts = float("inf")
                for k, q in self._idle.items():
                    if q and q[0][1] < oldest_ts:
                        oldest_ts = q[0][1]
                        oldest_key = k
                if oldest_key is None:
                    break
                old_conn, _ = self._idle[oldest_key].popleft()
                self._total_idle -= 1
                if not self._idle[oldest_key]:
                    del self._idle[oldest_key]
                to_close.append(old_conn)
        return to_close

    def borrow(
        self, scheme: str, host: str, port: int, pinned_ips: Sequence[str]
    ) -> tuple[http.client.HTTPConnection, str] | None:
        now = time.monotonic()
        stale: list[http.client.HTTPConnection] = []
        chosen: tuple[http.client.HTTPConnection, str] | None = None
        with self._lock:
            if self._closed:
                return None
            stale.extend(self._evict_expired_locked(now))
            for ip in pinned_ips:
                key = (scheme, host, port, ip)
                dq = self._idle.get(key)
                if not dq:
                    continue
                stale.extend(self._evict_key_expired_locked(key, dq, now))
                dq = self._idle.get(key)
                while dq:
                    conn, ts = dq.pop()  # LIFO keeps hottest keep-alive socket warm (O(1))
                    self._total_idle -= 1
                    if not dq:
                        del self._idle[key]
                    if (now - ts) < self._idle_ttl and conn.sock is not None:
                        chosen = (conn, ip)
                        break
                    stale.append(conn)
                if chosen is not None:
                    break
        for conn in stale:
            try:
                conn.close()
            except OSError:
                pass
        return chosen

    def release(self, key: tuple[str, str, int, str], conn: http.client.HTTPConnection) -> None:
        now = time.monotonic()
        to_close: list[http.client.HTTPConnection] = []
        with self._lock:
            if self._closed or conn.sock is None:
                to_close.append(conn)
            else:
                force_sweep = self._total_idle >= self._max_idle_total
                to_close.extend(self._evict_expired_locked(now, force=force_sweep))
                dq = self._idle.get(key)
                if dq is None:
                    dq = deque()
                    self._idle[key] = dq
                if len(dq) >= self._max_idle_per_key:
                    old_conn, _ = dq.popleft()
                    self._total_idle -= 1
                    to_close.append(old_conn)
                if self._total_idle >= self._max_idle_total:
                    to_close.extend(self._evict_global_oldest_locked())
                dq.append((conn, now))
                self._fifo.append((key, conn))
                self._total_idle += 1
                # Prevent unbounded growth of lazy-discarded _fifo entries under heavy LIFO churn.
                if len(self._fifo) > self._max_idle_total * 4:
                    self._fifo = deque(
                        (k, c)
                        for k, q in self._idle.items()
                        for c, _ts in q
                    )
        for c in to_close:
            try:
                c.close()
            except OSError:
                pass

    def close_all(self) -> None:
        to_close: list[http.client.HTTPConnection] = []
        with self._lock:
            self._closed = True
            for dq in self._idle.values():
                for conn, _ in dq:
                    to_close.append(conn)
            self._idle.clear()
            self._fifo.clear()
            self._total_idle = 0
        for conn in to_close:
            try:
                conn.close()
            except OSError:
                pass


class _PooledHTTPResponse:
    """Thin HTTPResponse adapter returning cleanly finished keep-alive sockets to _PinnedConnectionPool."""

    def __init__(
        self,
        raw_resp: http.client.HTTPResponse,
        conn: http.client.HTTPConnection,
        pool: _PinnedConnectionPool,
        pool_key: tuple[str, str, int, str],
    ) -> None:
        self._resp = raw_resp
        self._conn = conn
        self._pool = pool
        self._pool_key = pool_key
        self._closed = False
        self._errored = False
        self.status = raw_resp.status
        self.reason = getattr(raw_resp, "reason", "")
        self.headers = raw_resp.headers
        self.fp = getattr(raw_resp, "fp", None)
        self.sock = getattr(conn, "sock", None)

    def __enter__(self) -> _PooledHTTPResponse:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if exc_type is not None:
            self._errored = True
        self.close()

    def getcode(self) -> int:
        return self.status

    def info(self) -> Any:
        return self.headers

    def getheader(self, name: str, default: Any = None) -> Any:
        return self._resp.getheader(name, default)

    def isclosed(self) -> bool:
        return self._closed or self._resp.isclosed()

    def read(self, amt: int | None = None) -> bytes:
        try:
            return self._resp.read(amt)
        except Exception:
            self._errored = True
            raise

    def read1(self, n: int = -1) -> bytes:
        try:
            return self._resp.read1(n)
        except Exception:
            self._errored = True
            raise

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        reusable = (
            not self._errored
            and not getattr(self._resp, "will_close", True)
            and self._resp.isclosed()
            and self._conn.sock is not None
        )
        try:
            self._resp.close()
        except Exception:
            reusable = False
        if reusable:
            self._pool.release(self._pool_key, self._conn)
        else:
            try:
                self._conn.close()
            except OSError:
                pass


class SafeRedirectHandler:
    """Validates redirect hops; each hop is re-validated and IP-pinned by SafeHTTPFetcher."""

    def __init__(self, max_redirects: int = MAX_REDIRECTS) -> None:
        self.max_redirects = max_redirects

    def resolve_next_url(
        self, current_url: str, status: int, headers: Mapping[str, str], *, hops: int, allow_redirects: bool
    ) -> str:
        if not allow_redirects:
            raise SecurityError(f"Redirects are forbidden for this request (HTTP {status})")
        location = headers.get("location", "").strip()
        if not location or hops >= self.max_redirects:
            raise SecurityError(f"Redirect rejected or exceeded limit ({self.max_redirects})")
        return urllib.parse.urljoin(current_url, location)


def _lower_headers(raw_headers: Any) -> dict[str, str]:
    return {k.lower(): v for k, v in (raw_headers.items() if raw_headers else [])}


def _remaining_timeout(req_timeout: float, deadline: float | None) -> float:
    if deadline is None:
        return req_timeout
    rem = deadline - time.monotonic()
    if rem <= 0:
        raise TimeoutError("HTTP request exceeded total time budget")
    return min(req_timeout, rem)


def _set_response_socket_timeout(resp: Any, timeout_s: float) -> None:
    """Dynamically tighten the underlying socket timeout on an open HTTPResponse."""
    clamped = max(0.001, float(timeout_s))
    candidates: list[Any] = []
    fp = getattr(resp, "fp", None)
    if fp is not None:
        raw = getattr(fp, "raw", None)
        if raw is not None:
            candidates.append(getattr(raw, "_sock", None))
            candidates.append(raw)
        candidates.append(fp)
    candidates.append(getattr(resp, "_sock", None))
    candidates.append(getattr(resp, "sock", None))
    for obj in candidates:
        setter = getattr(obj, "settimeout", None)
        if callable(setter):
            try:
                setter(clamped)
                return
            except OSError:
                return


def _stream_bounded(
    resp: Any, max_bytes: int, sink: Callable[[bytes], Any], *,
    check_complete: bool = False,
    deadline: float | None = None,
    req_timeout: float | None = None,
    byte_budget: Any | None = None,
    release_budget_on_error: bool = True,
    reserved_out: list[int] | None = None,
) -> tuple[int, dict[str, str]]:
    hdrs = _lower_headers(getattr(resp, "headers", None))
    cl_raw = hdrs.get("content-length", "").strip()
    if cl_raw.isdigit() and int(cl_raw) > max_bytes:
        raise SizeLimitExceededError(f"Response Content-Length exceeds {max_bytes} byte limit")
    budget_reserved = 0
    if byte_budget is not None and cl_raw.isdigit():
        cl_val = int(cl_raw)
        if cl_val > 0:
            byte_budget.reserve(cl_val)
            budget_reserved = cl_val
            if reserved_out is not None:
                reserved_out[0] = budget_reserved
    read_fn = getattr(resp, "read1", None) if deadline is not None else None
    if not callable(read_fn):
        read_fn = resp.read
    total = 0
    try:
        while True:
            if byte_budget is not None:
                byte_budget.check_preempted()
            if deadline is not None:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError("HTTP response exceeded total time budget")
                effective_timeout = min(req_timeout, rem) if req_timeout is not None else rem
                _set_response_socket_timeout(resp, effective_timeout)
            try:
                chunk = read_fn(min(STREAM_CHUNK_BYTES, max_bytes - total + 1))
            except (socket.timeout, TimeoutError) as exc:
                raise TimeoutError("HTTP response read exceeded total time budget") from exc
            if deadline is not None and time.monotonic() > deadline:
                raise TimeoutError("HTTP response exceeded total time budget")
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise SizeLimitExceededError(f"Response body exceeded {max_bytes} byte limit")
            if byte_budget is not None:
                if total > budget_reserved:
                    extra = total - budget_reserved
                    byte_budget.reserve(extra)
                    budget_reserved = total
                    if reserved_out is not None:
                        reserved_out[0] = budget_reserved
                else:
                    byte_budget.check_preempted()
            sink(chunk)
        if (
            check_complete
            and cl_raw.isdigit()
            and "chunked" not in hdrs.get("transfer-encoding", "").lower()
            and total != int(cl_raw)
        ):
            raise IOError(f"Truncated download ({total} bytes vs Content-Length {cl_raw})")
        if byte_budget is not None and budget_reserved > total:
            byte_budget.release(budget_reserved - total)
            budget_reserved = total
            if reserved_out is not None:
                reserved_out[0] = budget_reserved
        return total, hdrs
    except BaseException:
        if release_budget_on_error and byte_budget is not None and budget_reserved > 0:
            byte_budget.release(budget_reserved)
            budget_reserved = 0
            if reserved_out is not None:
                reserved_out[0] = 0
        raise


class _EmptyResponse:
    """Closed zero-body response stub returned when return_redirect=True."""

    def __init__(self, status: int, headers: Mapping[str, str]) -> None:
        self.status = int(status)
        self.headers = dict(headers)

    def read(self, amt: int | None = None) -> bytes:
        return b""

    def read1(self, n: int = -1) -> bytes:
        return b""

    def close(self) -> None:
        pass

    def __enter__(self) -> _EmptyResponse:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()


class SafeHTTPFetcher:
    """Zero-Cookie, anti-SSRF, IP-pinning, redirect-validating, size-bounded HTTP fetcher."""

    def __init__(
        self, *, timeout: float = 30.0, max_redirects: int = MAX_REDIRECTS, no_proxy: bool = False,
        resolver: Callable[..., list[Any]] | None = None, url_validator: Callable[..., Any] | None = None,
        opener_factory: Callable[[bool], urllib.request.OpenerDirector] | None = None,
        allowed_media_ports: frozenset[int] | None = STANDARD_HTTP_PORTS,
        allowed_loopback_origin: tuple[str, str, int] | None = None,
    ) -> None:
        self.timeout, self.max_redirects, self.no_proxy = timeout, max_redirects, bool(no_proxy)
        self._resolver, self._url_validator, self._opener_factory = resolver, url_validator, opener_factory
        self._allowed_media_ports = allowed_media_ports
        self._allowed_loopback_origin = allowed_loopback_origin
        self._redirects = SafeRedirectHandler(max_redirects=max_redirects)
        self._ssl_lock = threading.Lock()
        self._ssl_context: ssl.SSLContext | None = None
        self._pool = _PinnedConnectionPool()
        self._dns_lock = threading.Lock()
        self._dns_cache: dict[tuple[str, int], tuple[tuple[str, ...], float]] = {}
        self._dns_inflight: dict[tuple[str, int], _InflightDNS] = {}
        self._dns_generation = 0

    def close(self) -> None:
        """Close all idle keep-alive sockets held by this fetcher."""
        self._pool.close_all()

    def _get_ssl_context(self) -> ssl.SSLContext:
        ctx = self._ssl_context
        if ctx is not None:
            return ctx
        with self._ssl_lock:
            if self._ssl_context is None:
                self._ssl_context = ssl.create_default_context()
            return self._ssl_context

    def _invalidate_dns_host(self, host: str) -> None:
        norm = (host or "").lower().rstrip(".")
        if not norm:
            return
        with self._dns_lock:
            self._dns_generation += 1
            for k in [k for k in self._dns_cache if k[0] == norm]:
                del self._dns_cache[k]

    def _resolve_hop_dns(
        self,
        url: str,
        parsed_no_dns: urllib.parse.SplitResult,
        literal_ips: tuple[str, ...],
        *,
        allow_loopback: bool,
        ports: frozenset[int] | None,
        deadline: float | None = None,
    ) -> tuple[urllib.parse.SplitResult, tuple[str, ...]]:
        """Resolve and validate public/loopback IPs for direct (non-proxied) connections."""
        if self._resolver is None:
            host = (parsed_no_dns.hostname or "").lower().rstrip(".")
            eff_port = parsed_no_dns.port or (443 if parsed_no_dns.scheme.lower() == "https" else 80)
            if literal_ips and not is_loopback_host(host):
                return parsed_no_dns, literal_ips
            if not is_loopback_host(host):
                cache_key = (host, eff_port)
                now = time.monotonic()
                flight: _InflightDNS | None = None
                is_leader = False
                start_gen = 0
                with self._dns_lock:
                    cached = self._dns_cache.get(cache_key)
                    if cached is not None:
                        ips, exp = cached
                        del self._dns_cache[cache_key]
                        if now < exp:
                            valid_ips = tuple(
                                ip for ip in ips if is_public_ip(ipaddress.ip_address(ip))
                            )
                            if valid_ips and len(valid_ips) == len(ips):
                                self._dns_cache[cache_key] = (valid_ips, exp)
                                return parsed_no_dns, valid_ips
                    existing = self._dns_inflight.get(cache_key)
                    if existing is not None and existing.generation == self._dns_generation:
                        flight = existing
                    else:
                        start_gen = self._dns_generation
                        flight = _InflightDNS(start_gen)
                        self._dns_inflight[cache_key] = flight
                        is_leader = True
                if not is_leader:
                    wait_timeout: float | None = None
                    if deadline is not None:
                        wait_timeout = max(0.0, deadline - time.monotonic())
                    if not flight.done.wait(timeout=wait_timeout):
                        raise TimeoutError("DNS resolution exceeded total time budget")
                    if flight.error is not None:
                        raise flight.error
                    valid_shared = tuple(
                        ip for ip in flight.ips if is_public_ip(ipaddress.ip_address(ip))
                    )
                    if valid_shared and len(valid_shared) == len(flight.ips):
                        return parsed_no_dns, valid_shared
                    raise SecurityError(f"Host {host} resolved to non-public IP address")
                try:
                    parsed, resolved_ips = validate_and_resolve_remote_url(
                        url, allow_loopback=allow_loopback, resolve_dns=True,
                        resolver=None, allowed_ports=ports,
                        allowed_loopback_origin=self._allowed_loopback_origin,
                    )
                    if resolved_ips and all(is_public_ip(ipaddress.ip_address(ip)) for ip in resolved_ips):
                        flight.ips = resolved_ips
                        with self._dns_lock:
                            if self._dns_generation == start_gen:
                                self._dns_cache.pop(cache_key, None)
                                self._dns_cache[cache_key] = (resolved_ips, time.monotonic() + _DNS_CACHE_TTL_SECONDS)
                                while len(self._dns_cache) > _DNS_CACHE_MAX_ENTRIES:
                                    del self._dns_cache[next(iter(self._dns_cache))]
                    else:
                        flight.ips = ()
                    return parsed, resolved_ips
                except BaseException as exc:
                    flight.error = exc
                    raise
                finally:
                    with self._dns_lock:
                        if self._dns_inflight.get(cache_key) is flight:
                            del self._dns_inflight[cache_key]
                    flight.done.set()
        return validate_and_resolve_remote_url(
            url, allow_loopback=allow_loopback, resolve_dns=True,
            resolver=self._resolver, allowed_ports=ports,
            allowed_loopback_origin=self._allowed_loopback_origin,
        )

    def _validate_hop(
        self, url: str, *, allow_loopback: bool, media_mode: bool,
        enforce_standard_ports: bool | None = None,
        deadline: float | None = None,
        resolve_dns: bool = True,
    ) -> tuple[urllib.parse.SplitResult, tuple[str, ...]]:
        if self._url_validator is None:
            use_std_ports = media_mode if enforce_standard_ports is None else enforce_standard_ports
            ports = self._allowed_media_ports if use_std_ports else None
            parsed_no_dns, literal_ips = validate_and_resolve_remote_url(
                url, allow_loopback=allow_loopback, resolve_dns=False,
                resolver=None, allowed_ports=ports,
                allowed_loopback_origin=self._allowed_loopback_origin,
            )
            if not resolve_dns:
                return parsed_no_dns, literal_ips
            return self._resolve_hop_dns(
                url, parsed_no_dns, literal_ips,
                allow_loopback=allow_loopback, ports=ports, deadline=deadline,
            )
        res = self._url_validator(url, allow_loopback=allow_loopback, resolve_dns=resolve_dns, resolver=self._resolver)
        return (res[0], tuple(res[1])) if (isinstance(res, tuple) and len(res) == 2) else (res, ())

    def _open_direct_pooled(
        self,
        parsed: urllib.parse.SplitResult,
        pinned_ips: tuple[str, ...],
        req_headers: Mapping[str, str],
        hop_timeout: float,
        *,
        method: str = "GET",
        body: bytes | None = None,
    ) -> _PooledHTTPResponse:
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or "").lower().rstrip(".")
        port = parsed.port or (443 if scheme == "https" else 80)
        target = parsed.path or "/"
        if parsed.query:
            target = f"{target}?{parsed.query}"

        is_post = method == "POST"
        send_headers = {k: v for k, v in req_headers.items() if k.lower() != "connection"}
        send_headers["Connection"] = "close" if is_post else "keep-alive"
        if is_post and body is not None and not any(k.lower() == "content-length" for k in send_headers):
            send_headers["Content-Length"] = str(len(body))

        max_attempts = 1 if is_post else 2
        for attempt in range(max_attempts):
            borrowed = (
                self._pool.borrow(scheme, host, port, pinned_ips)
                if (not is_post and attempt == 0)
                else None
            )
            reused = borrowed is not None
            if borrowed is not None:
                conn, connected_ip = borrowed
                conn.timeout = hop_timeout
                if conn.sock is not None:
                    try:
                        conn.sock.settimeout(hop_timeout)
                    except OSError:
                        pass
            else:
                if scheme == "https":
                    conn = _PinnedHTTPSConnection(
                        host, port, timeout=hop_timeout,
                        context=self._get_ssl_context(), pinned_ips=pinned_ips,
                    )
                else:
                    conn = _PinnedHTTPConnection(
                        host, port, timeout=hop_timeout, pinned_ips=pinned_ips,
                    )
                connected_ip = ""

            try:
                conn.request(method, target, body=body if is_post else None, headers=send_headers)
                raw_resp = conn.getresponse()
                effective_ip = connected_ip or getattr(conn, "connected_ip", None) or (pinned_ips[0] if pinned_ips else "")
                pool_key = (scheme, host, port, effective_ip)
                return _PooledHTTPResponse(raw_resp, conn, self._pool, pool_key)
            except _STALE_KEEPALIVE_ERRORS as exc:
                try:
                    conn.close()
                except OSError:
                    pass
                if reused and attempt == 0:
                    continue
                raise urllib.error.URLError(exc) from exc
            except http.client.HTTPException as exc:
                try:
                    conn.close()
                except OSError:
                    pass
                raise urllib.error.URLError(exc) from exc
            except (socket.timeout, TimeoutError):
                try:
                    conn.close()
                except OSError:
                    pass
                raise
            except OSError as exc:
                try:
                    conn.close()
                except OSError:
                    pass
                if reused and attempt == 0:
                    continue
                self._invalidate_dns_host(host)
                raise urllib.error.URLError(exc) from exc
        raise urllib.error.URLError(f"Failed to complete pooled HTTP request to {host}")

    def _open_with_redirects(
        self, url: str, *, headers: Mapping[str, str] | None = None,
        headers_fn: Callable[[str, int], Mapping[str, str]] | None = None,
        allow_loopback: bool = False, allow_redirects: bool = True,
        media_mode: bool = True, enforce_standard_ports: bool | None = None,
        timeout: float | None = None,
        deadline: float | None = None,
        method: str = "GET",
        body: bytes | None = None,
        hop_validator: Callable[[str, int], None] | None = None,
        return_redirect: bool = False,
    ) -> tuple[Any, str]:
        req_method = (method or "GET").strip().upper()
        if req_method not in ("GET", "POST"):
            raise SecurityError(f"Unsupported HTTP method: {req_method}")
        if req_method == "POST" and allow_redirects and not return_redirect:
            raise SecurityError("Redirects are forbidden for POST requests")
        current, hops, req_timeout = url, 0, (self.timeout if timeout is None else timeout)
        prev_scheme: str | None = None
        while True:
            hop_timeout = _remaining_timeout(req_timeout, deadline)
            hop_allow_loopback = (
                (allow_loopback if hops == 0 else False)
                if self._allowed_loopback_origin is None
                else True
            )
            if self._url_validator is None:
                # 1) Unconditional protocol-level anti-SSRF validation BEFORE any proxy or DNS step.
                use_std_ports = media_mode if enforce_standard_ports is None else enforce_standard_ports
                ports = self._allowed_media_ports if use_std_ports else None
                parsed_no_dns, literal_ips = validate_and_resolve_remote_url(
                    current, allow_loopback=hop_allow_loopback, resolve_dns=False,
                    resolver=None, allowed_ports=ports,
                    allowed_loopback_origin=self._allowed_loopback_origin,
                )
                curr_scheme = parsed_no_dns.scheme.lower()
                if hops > 0 and prev_scheme == "https" and curr_scheme != "https":
                    raise SecurityError("Refusing HTTPS-to-HTTP redirect downgrade")
                prev_scheme = curr_scheme
                if hop_validator is not None:
                    hop_validator(current, hops)
                host = (parsed_no_dns.hostname or "").lower().rstrip(".")
                effective_proxy: str | None = None
                if (not self.no_proxy) and (not is_loopback_host(host)):
                    effective_proxy = resolve_env_proxy_for(curr_scheme, host, parsed_no_dns.port)
                use_proxy = effective_proxy is not None
                if use_proxy:
                    # Trust boundary: opt-in HTTP proxy owns remote DNS resolution (works in no-direct-DNS
                    # cloud sandboxes & Fake-IP environments), while all protocol-level anti-SSRF checks above ran.
                    parsed, pinned_ips = parsed_no_dns, ()
                else:
                    parsed, pinned_ips = self._resolve_hop_dns(
                        current, parsed_no_dns, literal_ips,
                        allow_loopback=hop_allow_loopback, ports=ports, deadline=deadline,
                    )
            else:
                parsed, pinned_ips = self._validate_hop(
                    current, allow_loopback=hop_allow_loopback, media_mode=media_mode,
                    enforce_standard_ports=enforce_standard_ports,
                    deadline=deadline, resolve_dns=True,
                )
                curr_scheme = parsed.scheme.lower()
                if hops > 0 and prev_scheme == "https" and curr_scheme != "https":
                    raise SecurityError("Refusing HTTPS-to-HTTP redirect downgrade")
                prev_scheme = curr_scheme
                if hop_validator is not None:
                    hop_validator(current, hops)
                host = (parsed.hostname or "").lower().rstrip(".")
                effective_proxy = None
                if (not self.no_proxy) and (not is_loopback_host(host)):
                    effective_proxy = resolve_env_proxy_for(curr_scheme, host, parsed.port)
                use_proxy = effective_proxy is not None
                if use_proxy:
                    pinned_ips = ()

            stripped = ("cookie", "authorization", "proxy-authorization") if hops > 0 else ("cookie",)
            raw_headers = headers_fn(current, hops) if headers_fn is not None else headers
            req_headers = build_media_headers(current, extra_headers=raw_headers) if media_mode else {
                k: v for k, v in (raw_headers or {}).items() if k.lower().strip() not in stripped
            }
            bypass = not use_proxy
            hop_timeout = _remaining_timeout(req_timeout, deadline)
            if self._opener_factory is None and bypass and pinned_ips:
                try:
                    resp = self._open_direct_pooled(
                        parsed, pinned_ips, req_headers, hop_timeout,
                        method=req_method, body=body if req_method == "POST" else None,
                    )
                except (socket.timeout, TimeoutError) as exc:
                    raise TimeoutError("HTTP request exceeded total time budget") from exc
                except urllib.error.URLError as exc:
                    if isinstance(exc.reason, (socket.timeout, TimeoutError)) or (
                        deadline is not None and time.monotonic() >= deadline
                    ):
                        raise TimeoutError("HTTP request exceeded total time budget") from exc
                    raise
                if deadline is not None and time.monotonic() >= deadline:
                    resp.close()
                    raise TimeoutError("HTTP request exceeded total time budget")
                status = int(getattr(resp, "status", 200))
                hdrs = _lower_headers(getattr(resp, "headers", None))
                if status in (301, 302, 303, 307, 308):
                    if return_redirect:
                        resp.close()
                        return _EmptyResponse(status, hdrs), current
                    if allow_redirects:
                        cl_raw = hdrs.get("content-length", "").strip()
                        if cl_raw.isdigit() and int(cl_raw) <= 4096:
                            try:
                                resp.read(int(cl_raw) + 1)
                            except Exception:
                                pass
                    resp.close()
                    current = self._redirects.resolve_next_url(
                        current, status, hdrs, hops=hops, allow_redirects=allow_redirects
                    )
                    hops += 1
                    continue
                if status < 200 or status >= 300:
                    err_chunks: list[bytes] = []
                    try:
                        _stream_bounded(
                            resp, MAX_ERROR_BODY_BYTES, err_chunks.append,
                            deadline=deadline, req_timeout=req_timeout,
                        )
                    except SizeLimitExceededError:
                        pass
                    except (TimeoutError, socket.timeout) as to_exc:
                        raise TimeoutError("HTTP request exceeded total time budget") from to_exc
                    except Exception:
                        if deadline is not None and time.monotonic() >= deadline:
                            raise TimeoutError("HTTP request exceeded total time budget") from None
                        err_chunks.clear()
                    finally:
                        resp.close()
                    if deadline is not None and time.monotonic() >= deadline:
                        raise TimeoutError("HTTP request exceeded total time budget")
                    err_body = b"".join(err_chunks)[:MAX_ERROR_BODY_BYTES]
                    raise HTTPStatusError(status, current, hdrs, err_body)
                return resp, current

            opener = (
                self._opener_factory(bypass)
                if self._opener_factory is not None
                else build_safe_opener(
                    bypass_proxy=bypass,
                    pinned_ips=pinned_ips if bypass else (),
                    ssl_context=self._get_ssl_context() if curr_scheme == "https" else None,
                    proxy_map={curr_scheme: effective_proxy} if effective_proxy is not None else None,
                )
            )
            try:
                req_obj = urllib.request.Request(
                    current,
                    data=body if req_method == "POST" else None,
                    headers=req_headers,
                    method=req_method,
                )
                resp = opener.open(req_obj, timeout=hop_timeout)
                if deadline is not None and time.monotonic() >= deadline:
                    resp.close()
                    raise TimeoutError("HTTP request exceeded total time budget")
                return resp, current
            except urllib.error.HTTPError as exc:
                hdrs = _lower_headers(exc.headers)
                if exc.code in (301, 302, 303, 307, 308):
                    exc.close()
                    if return_redirect:
                        return _EmptyResponse(exc.code, hdrs), current
                    current = self._redirects.resolve_next_url(current, exc.code, hdrs, hops=hops, allow_redirects=allow_redirects)
                    hops += 1
                    continue
                err_chunks: list[bytes] = []
                err_stream = exc.fp if getattr(exc, "fp", None) is not None else exc
                try:
                    _stream_bounded(
                        err_stream, MAX_ERROR_BODY_BYTES, err_chunks.append,
                        deadline=deadline, req_timeout=req_timeout,
                    )
                except SizeLimitExceededError:
                    pass
                except (TimeoutError, socket.timeout) as to_exc:
                    raise TimeoutError("HTTP request exceeded total time budget") from to_exc
                except Exception:
                    if deadline is not None and time.monotonic() >= deadline:
                        raise TimeoutError("HTTP request exceeded total time budget") from None
                    err_chunks.clear()
                finally:
                    exc.close()
                if deadline is not None and time.monotonic() >= deadline:
                    raise TimeoutError("HTTP request exceeded total time budget")
                err_body = b"".join(err_chunks)[:MAX_ERROR_BODY_BYTES]
                raise HTTPStatusError(exc.code, current, hdrs, err_body) from exc
            except urllib.error.URLError as exc:
                if isinstance(exc.reason, (socket.timeout, TimeoutError)) or (
                    deadline is not None and time.monotonic() >= deadline
                ):
                    raise TimeoutError("HTTP request exceeded total time budget") from exc
                raise
            except (socket.timeout, TimeoutError) as exc:
                raise TimeoutError("HTTP request exceeded total time budget") from exc

    def open_url(
        self, url: str, *, headers: Mapping[str, str] | None = None,
        headers_fn: Callable[[str, int], Mapping[str, str]] | None = None,
        allow_loopback: bool = False, allow_redirects: bool = True,
        media_mode: bool = True, enforce_standard_ports: bool | None = None,
        timeout: float | None = None,
        deadline: float | None = None,
        method: str = "GET",
        body: bytes | None = None,
        hop_validator: Callable[[str, int], None] | None = None,
        return_redirect: bool = False,
    ) -> tuple[Any, str]:
        """Open a validated, IP-pinned HTTP(S) response stream with redirect enforcement."""
        return self._open_with_redirects(
            url, headers=headers, headers_fn=headers_fn, allow_loopback=allow_loopback,
            allow_redirects=allow_redirects, media_mode=media_mode,
            enforce_standard_ports=enforce_standard_ports, timeout=timeout, deadline=deadline,
            method=method, body=body, hop_validator=hop_validator, return_redirect=return_redirect,
        )

    def fetch_bytes(
        self, url: str, *, max_bytes: int, headers: Mapping[str, str] | None = None,
        allow_loopback: bool = False, allow_redirects: bool = True, media_mode: bool = True,
        enforce_standard_ports: bool | None = None,
        timeout: float | None = None, deadline: float | None = None,
        method: str = "GET",
        body: bytes | None = None,
        hop_validator: Callable[[str, int], None] | None = None,
        return_redirect: bool = False,
    ) -> FetchResponse:
        req_timeout = self.timeout if timeout is None else timeout
        resp, final_url = self._open_with_redirects(
            url, headers=headers, allow_loopback=allow_loopback, allow_redirects=allow_redirects,
            media_mode=media_mode, enforce_standard_ports=enforce_standard_ports,
            timeout=req_timeout, deadline=deadline,
            method=method, body=body, hop_validator=hop_validator, return_redirect=return_redirect,
        )
        try:
            status_code = int(getattr(resp, "status", 200))
            if return_redirect and status_code in (301, 302, 303, 307, 308):
                return FetchResponse(status_code, final_url, _lower_headers(getattr(resp, "headers", None)), b"")
            chunks: list[bytes] = []
            _, hdrs = _stream_bounded(
                resp,
                max_bytes,
                chunks.append,
                check_complete=(status_code not in (204, 304)),
                deadline=deadline,
                req_timeout=req_timeout,
            )
            return FetchResponse(status_code, final_url, hdrs, b"".join(chunks))
        finally:
            resp.close()

    def download_to_file(
        self, url: str, dest_part_path: Path, output_dir: Path, *,
        max_bytes: int = MAX_MEDIA_BYTES, headers: Mapping[str, str] | None = None,
        timeout: float | None = None, deadline: float | None = None,
        byte_budget: Any | None = None,
    ) -> tuple[int, dict[str, str], str]:
        safe_part = resolve_jailed_path(output_dir, dest_part_path.name, allow_subdirs=False)
        req_timeout = self.timeout if timeout is None else timeout
        resp, final_url = self._open_with_redirects(
            url, headers=headers, allow_loopback=False, allow_redirects=True,
            media_mode=True, timeout=req_timeout, deadline=deadline,
        )
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        reserved_box = [0]
        try:
            fd = os.open(safe_part, flags, 0o600)
            with os.fdopen(fd, "wb") as handle:
                written, hdrs = _stream_bounded(
                    resp, max_bytes, handle.write, check_complete=True,
                    deadline=deadline, req_timeout=req_timeout,
                    byte_budget=byte_budget,
                    release_budget_on_error=False,
                    reserved_out=reserved_box,
                )
                handle.flush()
            return written, hdrs, final_url
        except BaseException:
            # Always unlink partial temp file BEFORE releasing shared byte budget
            # so peak live disk occupancy across concurrent workers never exceeds cap.
            if safe_part.exists() and not safe_part.is_symlink():
                safe_part.unlink()
            if byte_budget is not None and reserved_box[0] > 0:
                byte_budget.release(reserved_box[0])
                reserved_box[0] = 0
            raise
        finally:
            resp.close()
