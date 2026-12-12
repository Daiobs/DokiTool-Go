"""Explicit opt-in local downloader and optional ffmpeg muxer strictly jailed to --output-dir.

Zero third-party dependencies (Python 3.9+ standard library only).
"""
from __future__ import annotations

from concurrent.futures import CancelledError, ThreadPoolExecutor, as_completed
import errno
import hashlib
import http.client
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import stat
import subprocess
import threading
from typing import Any, Callable, Sequence
import urllib.error
import urllib.parse

if __package__:
    from .api_client import (
        DokiToolAPIError,
        DokiToolAuthError,
        DokiToolClient,
        find_best_companion_audio,
        is_audio_only_variant,
    )
    from .chunked_downloader import (
        ChunkedDownloadExpiredError,
        DEFAULT_CONNECTIONS,
        DEFAULT_MIN_CHUNKED_BYTES,
        DEFAULT_MIN_SPLIT_BYTES,
        build_resume_paths,
        download_url_chunked_or_stream,
        resume_lock_key,
    )
    from .file_lock import FileLockTimeoutError, acquire_path_lock, acquire_path_locks
    from .hls_downloader import (
        HLSDownloadError,
        MAX_HLS_CONCURRENCY,
        VALID_HLS_ENGINES,
        download_hls_to_staged_part,
        sanitized_subprocess_env,
    )
    from .http_transport import has_env_proxy_for
    from .security import (
        BudgetYieldError, HTTPStatusError, MAX_MEDIA_BYTES, MAX_SUBTITLE_BYTES, STREAM_CHUNK_BYTES,
        SecurityError, SharedByteBudget, SizeLimitExceededError,
        is_loopback_host, redact_sensitive, resolve_jailed_path, sanitize_filename_stem, validate_output_dir,
    )
    from .subtitles import extract_subtitles_from_data, extract_subtitles_with_refresh
else:
    from api_client import (
        DokiToolAPIError,
        DokiToolAuthError,
        DokiToolClient,
        find_best_companion_audio,
        is_audio_only_variant,
    )
    from chunked_downloader import (
        ChunkedDownloadExpiredError,
        DEFAULT_CONNECTIONS,
        DEFAULT_MIN_CHUNKED_BYTES,
        DEFAULT_MIN_SPLIT_BYTES,
        build_resume_paths,
        download_url_chunked_or_stream,
        resume_lock_key,
    )
    from file_lock import FileLockTimeoutError, acquire_path_lock, acquire_path_locks
    from hls_downloader import (
        HLSDownloadError,
        MAX_HLS_CONCURRENCY,
        VALID_HLS_ENGINES,
        download_hls_to_staged_part,
        sanitized_subprocess_env,
    )
    from http_transport import has_env_proxy_for
    from security import (
        BudgetYieldError, HTTPStatusError, MAX_MEDIA_BYTES, MAX_SUBTITLE_BYTES, STREAM_CHUNK_BYTES,
        SecurityError, SharedByteBudget, SizeLimitExceededError,
        is_loopback_host, redact_sensitive, resolve_jailed_path, sanitize_filename_stem, validate_output_dir,
    )
    from subtitles import extract_subtitles_from_data, extract_subtitles_with_refresh

_MIME_EXTS = {
    "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv",
    "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/aac": "aac", "audio/webm": "webm", "audio/ogg": "ogg",
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
}
_ALLOWED_MEDIA_EXTS = frozenset({
    *_MIME_EXTS.values(), "jpeg", "flac", "wav", "opus", "m4v", "ts", "avif", "heic", "heif", "vtt", "srt", "ttml",
})
_ALLOWED_SUBTITLE_EXTS = frozenset({"txt", "vtt", "srt", "ttml", "srv3", "json3", "xml"})
_SAFE_MUX_FORMATS = {"mp4": "mp4", "mkv": "matroska", "matroska": "matroska", "webm": "webm", "mov": "mov"}
MAX_MULTI_ITEM_DOWNLOAD = 20
DEFAULT_MULTI_ITEM_CONCURRENCY = 6
MAX_MULTI_ITEM_CONCURRENCY = 8
_MAX_RAW_ITEM_IDS_INPUT = MAX_MULTI_ITEM_DOWNLOAD * 4
_TLS_CERT_VERIFY_MARKERS = (
    "certificate verify failed",
    "certificate_verify_failed",
    "hostname mismatch",
    "ip address mismatch",
    "doesn't match",
    "does not match",
    "bad certificate",
    "certificate revoked",
    "certificate expired",
    "not yet valid",
    "self signed certificate",
    "self-signed certificate",
    "unable to get local issuer",
    "certificate has expired",
    "unknown ca",
    "unknown_ca",
    "cert_untrusted",
)
_NETWORK_ERRNOS = frozenset(
    code
    for name in (
        "ETIMEDOUT",
        "ECONNRESET",
        "ECONNREFUSED",
        "ECONNABORTED",
        "EPIPE",
        "ENETUNREACH",
        "ENETDOWN",
        "EHOSTUNREACH",
        "EHOSTDOWN",
        "ENETRESET",
        "WSAETIMEDOUT",
        "WSAECONNRESET",
        "WSAECONNREFUSED",
        "WSAECONNABORTED",
        "WSAENETUNREACH",
        "WSAENETDOWN",
        "WSAEHOSTUNREACH",
        "WSAEHOSTDOWN",
        "WSAENETRESET",
    )
    if (code := getattr(errno, name, None)) is not None
)
_URLERROR_NET_MARKERS = (
    "eof occurred in violation of protocol",
    "unexpected_eof_while_reading",
    "unexpected eof",
    "connection reset",
    "connection refused",
    "connection aborted",
    "remote end closed connection",
    "network is unreachable",
    "no route to host",
    "timed out",
    "temporary failure in name resolution",
    "nodename nor servname provided",
)


def _client_no_proxy(client: Any) -> bool:
    if bool(getattr(client, "no_proxy", False)):
        return True
    fetcher = getattr(client, "fetcher", None)
    return bool(getattr(fetcher, "no_proxy", False))


def _unwrap_transport_error(exc: BaseException | None) -> BaseException | None:
    cur: BaseException | None = exc
    seen: set[int] = set()
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, urllib.error.URLError) and isinstance(cur.reason, BaseException):
            cur = cur.reason
            continue
        if isinstance(cur, HLSDownloadError) and cur.__cause__ is not None:
            cur = cur.__cause__
            continue
        break
    return cur


def _iter_error_chain(exc: BaseException | None) -> list[BaseException]:
    chain: list[BaseException] = []
    cur: BaseException | None = exc
    seen: set[int] = set()
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        chain.append(cur)
        if isinstance(cur, urllib.error.URLError) and isinstance(cur.reason, BaseException):
            cur = cur.reason
            continue
        if isinstance(cur, HLSDownloadError) and cur.__cause__ is not None:
            cur = cur.__cause__
            continue
        break
    return chain


def _is_tls_cert_verification_error(err: BaseException | None) -> bool:
    if err is None:
        return False
    if isinstance(err, (ssl.SSLCertVerificationError, ssl.CertificateError)):
        return True
    if isinstance(err, ssl.SSLError):
        low = str(err).lower()
        return any(marker in low for marker in _TLS_CERT_VERIFY_MARKERS)
    if isinstance(err, urllib.error.URLError) and isinstance(err.reason, str):
        low = err.reason.lower()
        return any(marker in low for marker in _TLS_CERT_VERIFY_MARKERS)
    return False


def _is_cdn_connectivity_or_tls_disconnect(chain: Sequence[BaseException], inner: BaseException | None) -> bool:
    if inner is None:
        return False
    if any(_is_tls_cert_verification_error(e) for e in chain):
        return False
    if isinstance(inner, (TimeoutError, socket.timeout)):
        return True
    if isinstance(inner, (ssl.SSLEOFError, ssl.SSLZeroReturnError, ssl.SSLWantReadError, ssl.SSLWantWriteError, ssl.SSLError)):
        return True
    if isinstance(inner, (ConnectionError, http.client.RemoteDisconnected, socket.gaierror)):
        return True
    if isinstance(inner, OSError) and getattr(inner, "errno", None) in _NETWORK_ERRNOS:
        return True
    for err in chain:
        if isinstance(err, urllib.error.URLError) and isinstance(err.reason, str):
            low = err.reason.lower()
            if any(marker in low for marker in _URLERROR_NET_MARKERS):
                return True
    return False


def _extract_external_https_targets(urls: Sequence[str]) -> list[tuple[str, int | None]]:
    targets: list[tuple[str, int | None]] = []
    seen: set[tuple[str, int | None]] = set()
    for raw in urls:
        if not isinstance(raw, str) or not raw:
            continue
        try:
            parsed = urllib.parse.urlsplit(raw)
        except ValueError:
            continue
        if parsed.scheme.lower() != "https":
            continue
        host = (parsed.hostname or "").lower().rstrip(".")
        if not host or is_loopback_host(host):
            continue
        try:
            port = parsed.port
        except ValueError:
            port = None
        key = (host, port)
        if key not in seen:
            seen.add(key)
            targets.append(key)
    return targets


def classify_cdn_transport_error(
    last_err: BaseException | None,
    urls: Sequence[str],
    *,
    no_proxy: bool = False,
) -> tuple[str | None, bool | None, str | None]:
    """Classify CDN download failures with conditional, platform-agnostic proxy guidance.

    Only suggests setting HTTPS_PROXY/HTTP_PROXY when an external HTTPS CDN fails with
    a network/TLS disconnect, timeout, or unreachable error AND no environment proxy
    applies (and --no-proxy was not explicitly requested). Never misattributes TLS
    certificate verification errors, HTTP status errors, or SSRF/security rejections.
    """
    if last_err is None:
        return None, None, None
    chain = _iter_error_chain(last_err)
    inner = _unwrap_transport_error(last_err)
    if any(isinstance(e, SecurityError) for e in chain):
        return None, None, None
    http_err = next((e for e in chain if isinstance(e, HTTPStatusError)), None)
    if http_err is not None:
        if http_err.status == 429:
            return "rate_limited", True, "Wait briefly and retry."
        if http_err.status >= 500:
            return "service_unavailable", True, "Wait briefly and retry once upstream CDN recovers."
        if http_err.status in (401, 403):
            return "upstream_blocked", True, "Retry or download via Web / official Chrome MV3 extension."
        if http_err.status == 404:
            return "content_unavailable", False, "Re-parse the share URL to refresh links or confirm the post is still available."
        return None, None, None

    if any(_is_tls_cert_verification_error(e) for e in chain):
        return (
            "timeout_or_network",
            False,
            "TLS certificate verification failed for this CDN; verify system CA certificates and clock (do not disable TLS verification).",
        )

    if _is_cdn_connectivity_or_tls_disconnect(chain, inner):
        ext_https = _extract_external_https_targets(urls)
        if ext_https:
            if no_proxy:
                hint = (
                    "Retry shortly or increase --timeout "
                    "(note: --no-proxy is enabled, so HTTPS_PROXY/HTTP_PROXY environment variables are bypassed)."
                )
            elif not any(has_env_proxy_for("https", host, port) for host, port in ext_https):
                hint = (
                    "If accessing this CDN from your network requires a proxy, explicitly set "
                    "HTTPS_PROXY/HTTP_PROXY in the terminal before running dokitool-agent "
                    "(the agent does not automatically inherit OS/system proxy settings); "
                    "otherwise retry shortly or increase --timeout."
                )
            else:
                hint = "Retry shortly, increase --timeout, or verify that your configured HTTPS_PROXY/HTTP_PROXY can reach this CDN."
        else:
            hint = "Retry shortly or increase --timeout."
        return "timeout_or_network", True, hint

    return None, None, None


class DownloadError(RuntimeError):
    """Raised when media download or opt-in muxing fails."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "TOOL_ERROR",
        category: str | None = None,
        retryable: bool | None = None,
        next_step: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.category = category
        self.retryable = retryable
        self.next_step = next_step


def _raise_no_clobber(filename: str) -> None:
    raise DownloadError(
        f"Target file already exists (no-clobber default): {filename}; pass --overwrite to replace",
        code="TOOL_ERROR",
        category="invalid_input",
        retryable=False,
        next_step="Pass --overwrite (or overwrite=true in MCP) or choose a different --filename.",
    )


def _unlink_if_regular(path: Path | None) -> None:
    if path is not None and path.exists() and not path.is_symlink():
        path.unlink()


def _unlink_if_same_file(path: Path, expected_id: tuple[int, int]) -> None:
    try:
        st = os.lstat(path)
    except OSError:
        return
    if stat.S_ISREG(st.st_mode) and (st.st_dev, st.st_ino) == expected_id:
        try:
            path.unlink()
        except OSError:
            pass


def _commit_exclusive_copy(tmp_path: Path, final_path: Path) -> tuple[int, int]:
    """Fail-closed atomic no-clobber fallback using kernel O_CREAT|O_EXCL when os.link is unavailable."""
    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_BINARY", 0)
    )
    try:
        dst_fd = os.open(final_path, flags, 0o600)
    except FileExistsError as exc:
        try:
            _raise_no_clobber(final_path.name)
        except DownloadError as dl_err:
            raise dl_err from exc
    except OSError as exc:
        raise DownloadError(
            f"Cannot atomically commit {final_path.name} without clobbering (hard-link and O_EXCL fallback unavailable)",
            code="COMMIT_FAILED",
            category="io_error",
            retryable=False,
        ) from exc

    dst_id: tuple[int, int] | None = None
    src_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        dst_st = os.fstat(dst_fd)
        dst_id = (dst_st.st_dev, dst_st.st_ino)
        dst_handle = os.fdopen(dst_fd, "wb")
        dst_fd = -1
        with dst_handle:
            src_fd = os.open(tmp_path, src_flags)
            try:
                src_handle = os.fdopen(src_fd, "rb")
                src_fd = -1
            except Exception:
                os.close(src_fd)
                raise
            with src_handle:
                while True:
                    chunk = src_handle.read(STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    dst_handle.write(chunk)
            dst_handle.flush()
            try:
                os.fsync(dst_handle.fileno())
            except OSError as fsync_exc:
                if fsync_exc.errno not in (errno.EINVAL, errno.ENOTSUP, getattr(errno, "EOPNOTSUPP", errno.ENOTSUP)):
                    raise
    except Exception:
        if dst_fd >= 0:
            try:
                os.close(dst_fd)
            except OSError:
                pass
        if dst_id is not None:
            _unlink_if_same_file(final_path, dst_id)
        else:
            _unlink_if_regular(final_path)
        raise
    _unlink_if_regular(tmp_path)
    return dst_id


def _commit_atomic_file(tmp_path: Path, final_path: Path, *, overwrite: bool) -> tuple[int, int]:
    """Atomically publish tmp_path to final_path; refuse clobber unless overwrite=True."""
    st = os.lstat(tmp_path)
    file_id = (st.st_dev, st.st_ino)
    if overwrite:
        os.replace(tmp_path, final_path)
        return file_id
    try:
        os.link(tmp_path, final_path)
    except FileExistsError as exc:
        try:
            _raise_no_clobber(final_path.name)
        except DownloadError as dl_err:
            raise dl_err from exc
    except OSError as exc:
        if exc.errno in (
            errno.EPERM,
            errno.EXDEV,
            errno.ENOTSUP,
            getattr(errno, "EOPNOTSUPP", errno.ENOTSUP),
            getattr(errno, "ENOSYS", errno.ENOTSUP),
        ):
            return _commit_exclusive_copy(tmp_path, final_path)
        raise
    else:
        tmp_path.unlink()
        return file_id


def _sniff_magic_ext(path: Path) -> str | None:
    try:
        with open(path, "rb") as handle:
            head = handle.read(32)
    except OSError:
        return None
    if len(head) >= 8 and head[4:8] == b"ftyp":
        brand = head[8:12] if len(head) >= 12 else b""
        return "m4a" if brand in (b"M4A ", b"M4B ") else ("mov" if brand == b"qt  " else "mp4")
    if head.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    return "webm" if head.startswith(b"\x1a\x45\xdf\xa3") else None


def _validate_explicit_filename(output_dir: Path, filename: str) -> Path:
    """Validate an explicit --filename target inside output_dir against a strict passive extension allowlist."""
    target = resolve_jailed_path(output_dir, filename, allow_subdirs=False)
    name = target.name
    if name.startswith(".") or name.startswith("-"):
        raise SecurityError("Refusing hidden dotfile or hyphen-prefixed target filename")
    ext = target.suffix.lower().lstrip(".")
    if not ext or ext not in _ALLOWED_MEDIA_EXTS:
        raise SecurityError(
            f"Refusing unsupported target filename extension: .{ext or '<none>'} (allowed passive media/subtitle formats only)"
        )
    return target


def _infer_ext(meta: dict[str, Any] | None, headers: dict[str, str], url: str, part_path: Path) -> str:
    meta = meta or {}
    for key in ("extension", "container"):
        val = str(meta.get(key) or "").strip().lower().lstrip(".")
        if val == "jpeg":
            val = "jpg"
        if val in _ALLOWED_MEDIA_EXTS:
            return val
    mime = (str(meta.get("mime_type") or "") or headers.get("content-type", "")).split(";")[0].strip().lower()
    if mime in _MIME_EXTS:
        return _MIME_EXTS[mime]
    path_ext = Path(urllib.parse.urlsplit(url).path).suffix.lower().lstrip(".")
    if path_ext == "jpeg":
        path_ext = "jpg"
    if path_ext in _ALLOWED_MEDIA_EXTS:
        return path_ext
    return _sniff_magic_ext(part_path) or "bin"


def _collect_direct_urls(sources: list[Any], preferred_source_id: str | None = None) -> list[str]:
    ordered = [s for s in sources if isinstance(s, dict)]
    if preferred_source_id:
        ordered.sort(key=lambda s: 0 if s.get("id") == preferred_source_id else 1)
    urls: list[str] = []
    seen: set[str] = set()
    for src in ordered:
        if src.get("availability") == "unavailable" or src.get("access", "direct") == "relay":
            continue
        for raw in [src.get("url"), *(src.get("fallback_urls") or [])]:
            if isinstance(raw, str) and raw and raw not in seen:
                seen.add(raw)
                urls.append(raw)
    return urls


def _select_item(data: dict[str, Any], item_id: str | None) -> dict[str, Any]:
    items = [it for it in (data.get("items") or []) if isinstance(it, dict)]
    if not items:
        raise DownloadError(
            "Parse result contains no media items",
            category="content_unavailable",
            retryable=False,
            next_step="Verify the original share URL contains downloadable media.",
        )
    if item_id:
        match = next((it for it in items if it.get("id") == item_id), None)
        if match is None:
            raise DownloadError(
                f"Item not found: {item_id}",
                category="content_unavailable",
                retryable=False,
                next_step="Run parse first to inspect available item_id values.",
            )
        return match
    default_id = data.get("default_item_id")
    return next((it for it in items if default_id and it.get("id") == default_id), items[0])


def _variant_has_direct_urls(variant: dict[str, Any]) -> bool:
    delivery = variant.get("delivery") or {}
    kind = delivery.get("kind")
    if kind in ("file", "hls"):
        return bool(_collect_direct_urls(delivery.get("sources") or []))
    if kind == "pair":
        file_resources = [
            r for r in (delivery.get("resources") or [])
            if isinstance(r, dict) and (r.get("delivery") or {}).get("kind") == "file"
        ]
        return bool(file_resources) and all(
            bool(_collect_direct_urls((r.get("delivery") or {}).get("sources") or []))
            for r in file_resources
        )
    if kind == "mux":
        resources = delivery.get("resources") or []
        v_res = next((r for r in resources if isinstance(r, dict) and r.get("role") == "video"), None)
        a_res = next((r for r in resources if isinstance(r, dict) and r.get("role") == "audio"), None)
        return bool(
            v_res and a_res
            and _collect_direct_urls((v_res.get("delivery") or {}).get("sources") or [])
            and _collect_direct_urls((a_res.get("delivery") or {}).get("sources") or [])
        )
    return False


def _select_variant(item: dict[str, Any], variant_id: str | None) -> tuple[dict[str, Any], str | None]:
    variants = [v for v in (item.get("variants") or []) if isinstance(v, dict) and v.get("state") != "deferred"]
    if not variants:
        raise DownloadError(
            "Selected item has no ready variants",
            category="content_unavailable",
            retryable=False,
            next_step="Resolve deferred items first or inspect parse output for available variants.",
        )
    if variant_id:
        match = next((v for v in variants if v.get("id") == variant_id), None)
        if match is None:
            raise DownloadError(
                f"Variant not found: {variant_id}",
                category="content_unavailable",
                retryable=False,
                next_step="Run parse first to inspect available variant_id values.",
            )
        return match, None
    default_sel = item.get("default")
    if isinstance(default_sel, dict) and default_sel.get("variant_id"):
        match = next((v for v in variants if v.get("id") == default_sel["variant_id"]), None)
        if match is not None:
            return match, default_sel.get("source_id")
    # Prefer audible, directly downloadable progressive files before pair/HLS/mux/silent fallback
    audible_direct = next(
        (
            v for v in variants
            if (v.get("delivery") or {}).get("kind") == "file"
            and _variant_has_direct_urls(v)
            and not is_audio_only_variant(v)
            and (v.get("metadata") or {}).get("has_audio") is not False
        ),
        None,
    )
    if audible_direct is not None:
        return audible_direct, None
    # Direct-URL-first fallback order aligned strictly with api_client._recommend_item_selection
    for direct_only in (True, False):
        for kind in ("pair", "hls", "mux", "file"):
            match = next(
                (
                    v for v in variants
                    if (v.get("delivery") or {}).get("kind") == kind
                    and (not direct_only or _variant_has_direct_urls(v))
                ),
                None,
            )
            if match is not None:
                return match, None
    return variants[0], None


def _default_stem(data: dict[str, Any], item: dict[str, Any]) -> str:
    platform = sanitize_filename_stem(str(data.get("platform") or "media"), 20)
    raw_cid = str(data.get("content_id") or "") or hashlib.sha256(str(data.get("source_url") or "").encode()).hexdigest()[:12]
    return f"{platform}_{sanitize_filename_stem(raw_cid, 28)}_{sanitize_filename_stem(str(item.get('id') or 'item1'), 24)}"


def _indexed_item_stem(data: dict[str, Any], item: dict[str, Any], index_1based: int) -> str:
    platform = sanitize_filename_stem(str(data.get("platform") or "media"), 16)
    raw_cid = str(data.get("content_id") or "") or hashlib.sha256(str(data.get("source_url") or "").encode()).hexdigest()[:12]
    cid_part = sanitize_filename_stem(raw_cid, 24)
    item_part = sanitize_filename_stem(str(item.get("id") or f"item{index_1based}"), 20)
    return f"{platform}_{cid_part}_{index_1based:03d}_{item_part}"


def _attachment_stem(data: dict[str, Any], attachment: dict[str, Any]) -> str:
    platform = sanitize_filename_stem(str(data.get("platform") or "media"), 16)
    raw_cid = str(data.get("content_id") or "") or hashlib.sha256(str(data.get("source_url") or "").encode()).hexdigest()[:12]
    cid_part = sanitize_filename_stem(raw_cid, 24)
    role_part = sanitize_filename_stem(str(attachment.get("role") or "attachment"), 18)
    att_part = sanitize_filename_stem(str(attachment.get("id") or "att"), 20)
    return f"{platform}_{cid_part}_{role_part}_{att_part}"


def _select_attachment(data: dict[str, Any], attachment_id: str) -> dict[str, Any]:
    attachments = [att for att in (data.get("attachments") or []) if isinstance(att, dict)]
    match = next((att for att in attachments if str(att.get("id") or "") == attachment_id), None)
    if match is None:
        raise DownloadError(
            f"Attachment not found: {attachment_id}",
            code="CONTENT_UNAVAILABLE",
            category="content_unavailable",
            retryable=False,
            next_step="Run inspect or parse first to view available audio_attachments IDs (pass item_id for deferred multi-part episodes).",
        )
    role = str(match.get("role") or "").strip().lower()
    if role == "subtitle":
        raise DownloadError(
            f"Attachment '{attachment_id}' is a subtitle track; use subtitles extraction instead of download_media",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
            next_step="Use dokitool-agent subtitles (or dokitool_extract_subtitles) to inspect or save subtitle tracks.",
        )
    res = match.get("resource") if isinstance(match.get("resource"), dict) else {}
    delivery = res.get("delivery") if isinstance(res.get("delivery"), dict) else {}
    if delivery.get("kind") != "file":
        raise DownloadError(
            f"Attachment '{attachment_id}' has unsupported delivery kind: {delivery.get('kind')!r}",
            code="UNSUPPORTED_ATTACHMENT",
            category="content_unavailable",
            retryable=False,
            next_step="Select a direct file attachment or download a standard media variant.",
        )
    return match


def _normalize_requested_item_ids(raw_item_ids: Sequence[str]) -> list[str]:
    if isinstance(raw_item_ids, (str, bytes, bytearray)):
        raise DownloadError(
            "item_ids must be a list of item ID strings, not a single string",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
            next_step="Pass item_ids as a non-empty list of item IDs (or use item_id for a single item).",
        )
    raw_list = list(raw_item_ids)
    if not raw_list:
        raise DownloadError(
            "item_ids must contain at least one item ID",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
            next_step="Provide 1..20 item IDs from inspect/parse output, or omit item_ids.",
        )
    if len(raw_list) > _MAX_RAW_ITEM_IDS_INPUT:
        raise DownloadError(
            f"Too many entries in item_ids ({len(raw_list)} > {_MAX_RAW_ITEM_IDS_INPUT})",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
            next_step=f"Pass at most {MAX_MULTI_ITEM_DOWNLOAD} distinct item IDs per download call.",
        )
    deduped: list[str] = []
    seen: set[str] = set()
    for entry in raw_list:
        if not isinstance(entry, str) or not entry.strip():
            raise DownloadError(
                "item_ids entries must be non-empty strings",
                code="INVALID_INPUT",
                category="invalid_input",
                retryable=False,
                next_step="Pass valid item ID strings from inspect/parse output.",
            )
        norm = entry.strip()
        if norm not in seen:
            seen.add(norm)
            deduped.append(norm)
    if len(deduped) > MAX_MULTI_ITEM_DOWNLOAD:
        raise DownloadError(
            f"Requested {len(deduped)} unique items, exceeding maximum {MAX_MULTI_ITEM_DOWNLOAD} per download call",
            code="MULTI_ITEM_LIMIT_EXCEEDED",
            category="invalid_input",
            retryable=False,
            next_step=f"Split item_ids into batches of at most {MAX_MULTI_ITEM_DOWNLOAD} items per call.",
        )
    return deduped


def _attachment_download_meta(attachment: dict[str, Any]) -> dict[str, Any]:
    res = attachment.get("resource") if isinstance(attachment.get("resource"), dict) else {}
    meta = dict(res.get("metadata") or {}) if isinstance(res.get("metadata"), dict) else {}
    if not meta.get("extension") and not meta.get("container") and not meta.get("mime_type"):
        acodec = str(meta.get("audio_codec") or "").strip().lower()
        if acodec.startswith(("mp4a", "aac")):
            meta["extension"] = "m4a"
        elif acodec.startswith("mp3"):
            meta["extension"] = "mp3"
        elif acodec.startswith("opus"):
            meta["extension"] = "webm"
        elif acodec.startswith("flac"):
            meta["extension"] = "flac"
    return meta


def _first_direct_source_size(sources: list[Any], preferred_source_id: str | None = None) -> int | None:
    ordered = [s for s in sources if isinstance(s, dict)]
    if preferred_source_id:
        ordered.sort(key=lambda s: 0 if s.get("id") == preferred_source_id else 1)
    for src in ordered:
        if src.get("availability") == "unavailable" or src.get("access", "direct") == "relay":
            continue
        raw_size = src.get("size_bytes")
        if type(raw_size) is int and raw_size > 0:
            return raw_size
        return None
    return None


def _download_routes_to_staged_part(
    client: DokiToolClient, urls: list[str], output_dir: Path, stem: str,
    meta: dict[str, Any] | None, *, explicit_filename: str | None, max_bytes: int,
    connections: int = DEFAULT_CONNECTIONS, resume: bool = False, resume_key: str | None = None,
    resume_stem: str | None = None,
    keep_completed_record: bool = False,
    known_size_bytes: int | None = None,
    min_chunked_bytes: int = DEFAULT_MIN_CHUNKED_BYTES, min_split_bytes: int = DEFAULT_MIN_SPLIT_BYTES,
    byte_budget: Any | None = None,
    _resume_lock_held: bool = False,
) -> tuple[Path, Path, int, bool, Path | None, dict[str, Any]]:
    """Download first succeeding route into a jailed hidden temp file without committing yet."""
    record_path: Path | None = None
    if resume and resume_key:
        part_path, record_path = build_resume_paths(output_dir, resume_stem or stem, resume_key)
    else:
        part_path = resolve_jailed_path(
            output_dir, f".{sanitize_filename_stem(stem, 52)}.{os.getpid()}.{secrets.token_hex(4)}.part", allow_subdirs=False
        )
    saw_expired = False
    last_err: Exception | None = None
    for idx, url in enumerate(urls):
        try:
            written, hdrs, final_url, transfer_stats = download_url_chunked_or_stream(
                client.fetcher, url, part_path, output_dir,
                connections=connections, max_bytes=max_bytes,
                min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                resume=bool(resume and record_path is not None), record_path=record_path,
                keep_completed_record=keep_completed_record,
                known_size_bytes=(known_size_bytes if idx == 0 else None),
                byte_budget=byte_budget,
                _resume_lock_held=_resume_lock_held,
            )
            if written <= 0:
                raise DownloadError("Downloaded file is empty")
            if explicit_filename is not None:
                final_path = _validate_explicit_filename(output_dir, explicit_filename)
            else:
                final_path = resolve_jailed_path(
                    output_dir, f"{stem}.{_infer_ext(meta, hdrs, final_url, part_path)}", allow_subdirs=False
                )
            return part_path, final_path, written, False, record_path, transfer_stats
        except (SecurityError, DownloadError, BudgetYieldError, FileLockTimeoutError):
            if not (resume and record_path is not None):
                _unlink_if_regular(part_path)
            raise
        except ChunkedDownloadExpiredError as exc:
            if not (resume and record_path is not None):
                _unlink_if_regular(part_path)
            last_err = exc
            saw_expired = True
        except HTTPStatusError as exc:
            if not (resume and record_path is not None):
                _unlink_if_regular(part_path)
            last_err = exc
            if exc.status in (403, 410):
                saw_expired = True
        except Exception as exc:
            if not (resume and record_path is not None):
                _unlink_if_regular(part_path)
            last_err = exc
    if saw_expired:
        return part_path, part_path, 0, True, record_path, {}
    err_cat, err_retry, err_next = classify_cdn_transport_error(
        last_err, urls, no_proxy=_client_no_proxy(client)
    )
    raise DownloadError(
        f"All {len(urls)} CDN routes failed: {redact_sensitive(str(last_err))}",
        category=err_cat,
        retryable=err_retry,
        next_step=err_next,
    )


def _download_routes_atomic(
    client: DokiToolClient, urls: list[str], output_dir: Path, stem: str,
    meta: dict[str, Any] | None, *, explicit_filename: str | None, max_bytes: int,
    overwrite: bool = False, connections: int = DEFAULT_CONNECTIONS,
    resume: bool = False, resume_key: str | None = None, resume_stem: str | None = None,
    known_size_bytes: int | None = None,
    min_chunked_bytes: int = DEFAULT_MIN_CHUNKED_BYTES, min_split_bytes: int = DEFAULT_MIN_SPLIT_BYTES,
) -> tuple[Path, int, bool, dict[str, Any]]:
    """Download first succeeding route to a jailed temp file, then atomically commit."""
    lock_keys: list[str] = []
    if resume and resume_key:
        det_part, _ = build_resume_paths(output_dir, resume_stem or stem, resume_key)
        lock_keys.append(resume_lock_key(det_part))
    with acquire_path_locks(output_dir, lock_keys):
        part_path, final_path, written, expired, record_path, transfer_stats = _download_routes_to_staged_part(
            client, urls, output_dir, stem, meta, explicit_filename=explicit_filename, max_bytes=max_bytes,
            connections=connections, resume=resume, resume_key=resume_key, resume_stem=resume_stem,
            known_size_bytes=known_size_bytes,
            min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
        )
        if expired:
            return part_path, 0, True, transfer_stats
        try:
            _commit_atomic_file(part_path, final_path, overwrite=overwrite)
            _unlink_if_regular(record_path)
            return final_path, written, False, transfer_stats
        except Exception:
            if not (resume and record_path is not None):
                _unlink_if_regular(part_path)
            raise


def _mux_with_ffmpeg(
    video_path: Path, audio_path: Path, final_path: Path,
    output_dir: Path, container: str, subprocess_runner: Callable[..., Any],
    *, overwrite: bool = False, defer_commit: bool = False,
) -> int | tuple[Path, int]:
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise DownloadError(
            "ffmpeg binary was not found on PATH",
            code="FFMPEG_NOT_FOUND",
            category="service_unavailable",
            retryable=False,
            next_step="Install ffmpeg on PATH or choose a progressive / builtin-HLS variant that does not require ffmpeg.",
        )
    mux_fmt = _SAFE_MUX_FORMATS.get((container or "").strip().lower(), "mp4")
    v_safe = resolve_jailed_path(output_dir, video_path.name, allow_subdirs=False)
    a_safe = resolve_jailed_path(output_dir, audio_path.name, allow_subdirs=False)
    f_safe = resolve_jailed_path(output_dir, final_path.name, allow_subdirs=False)
    tmp_out = resolve_jailed_path(output_dir, f".mux.{os.getpid()}.{secrets.token_hex(4)}.{f_safe.name}", allow_subdirs=False)
    for p in (v_safe, a_safe, f_safe, tmp_out):
        if str(p).startswith("-") or p.name.startswith("-") or ":" in p.name:
            raise SecurityError("Unsafe path rejected before ffmpeg invocation")
    if not overwrite and (f_safe.exists() or f_safe.is_symlink()):
        _raise_no_clobber(f_safe.name)
    cmd = [
        ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-protocol_whitelist", "file", "-i", str(v_safe),
        "-protocol_whitelist", "file", "-i", str(a_safe),
        "-c", "copy", "-f", mux_fmt, str(tmp_out),
    ]
    keep_tmp = False
    try:
        proc = subprocess_runner(
            cmd, shell=False, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=300, env=sanitized_subprocess_env(),
        )
        if getattr(proc, "returncode", 1) != 0:
            raw_err = getattr(proc, "stderr", b"")
            err_text = raw_err.decode("utf-8", errors="replace") if isinstance(raw_err, bytes) else str(raw_err)
            raise DownloadError(f"ffmpeg mux failed (exit {proc.returncode}): {redact_sensitive(err_text.strip())}")
        if defer_commit:
            staged_size = tmp_out.stat().st_size
            keep_tmp = True
            return tmp_out, staged_size
        _commit_atomic_file(tmp_out, f_safe, overwrite=overwrite)
        return f_safe.stat().st_size
    finally:
        if not keep_tmp:
            _unlink_if_regular(tmp_out)


def write_subtitle_files(
    extracted_tracks: Sequence[dict[str, Any]], output_dir: Path, *,
    allow_write: bool, stem_prefix: str = "subtitle", overwrite: bool = False,
) -> list[dict[str, Any]]:
    """Atomically save extracted subtitle payloads inside jailed output_dir."""
    if not allow_write:
        raise SecurityError("Local file write is disabled; pass --allow-write --output-dir <dir>")
    root = validate_output_dir(output_dir, create=True)
    saved: list[dict[str, Any]] = []
    used_names: set[str] = set()
    safe_prefix = sanitize_filename_stem(stem_prefix, 48)
    for idx, track in enumerate(extracted_tracks, start=1):
        lang = sanitize_filename_stem(str(track.get("language") or f"track{idx}"), 20)
        kind = sanitize_filename_stem(str(track.get("track_kind") or "sub"), 12)
        out_fmt = str(track.get("output_format") or "txt").lower()
        raw_ext = "txt" if out_fmt in ("text", "timestamped") else (track.get("source_format") or "vtt" if out_fmt == "raw" else out_fmt)
        clean_ext = str(raw_ext or "").strip().lower().lstrip(".")
        ext = clean_ext if clean_ext in _ALLOWED_SUBTITLE_EXTS else "txt"
        content_bytes = str(track.get("content") or "").encode("utf-8")
        if len(content_bytes) > MAX_SUBTITLE_BYTES:
            raise SecurityError(f"Subtitle file exceeds {MAX_SUBTITLE_BYTES} byte limit")
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        lock_key = f"subtitle:{safe_prefix}.{lang}.{kind}.{ext}"
        with acquire_path_lock(root, lock_key):
            filename = f"{safe_prefix}.{lang}.{kind}.{ext}"
            dup_n = 2
            committed_target: Path | None = None
            for _attempt in range(1000):
                while filename in used_names or (
                    not overwrite and ((root / filename).exists() or (root / filename).is_symlink())
                ):
                    filename = f"{safe_prefix}.{lang}.{kind}.{dup_n}.{ext}"
                    dup_n += 1
                target = resolve_jailed_path(root, filename, allow_subdirs=False)
                tmp = resolve_jailed_path(root, f".{filename}.{os.getpid()}.{secrets.token_hex(4)}.part", allow_subdirs=False)
                try:
                    fd = os.open(tmp, flags, 0o600)
                    with os.fdopen(fd, "wb") as handle:
                        handle.write(content_bytes)
                        handle.flush()
                    _commit_atomic_file(tmp, target, overwrite=overwrite)
                    committed_target = target
                    used_names.add(filename)
                    break
                except DownloadError as exc:
                    if not overwrite and (exc.code == "FILE_EXISTS" or isinstance(exc.__cause__, FileExistsError)):
                        filename = f"{safe_prefix}.{lang}.{kind}.{dup_n}.{ext}"
                        dup_n += 1
                        continue
                    raise
                finally:
                    _unlink_if_regular(tmp)
            if committed_target is None:
                raise DownloadError(f"Unable to allocate unique subtitle filename for {safe_prefix}.{lang}.{kind}.{ext}")
        saved.append({"file": committed_target.name, "bytes": len(content_bytes), "language": track.get("language"), "track_kind": track.get("track_kind")})
    return saved


def _raise_no_direct_url(context: str) -> None:
    raise DownloadError(
        f"Selected {context} has no direct downloadable CDN URL (relay-only or unavailable)",
        code="NO_DIRECT_URL",
        category="content_unavailable",
        retryable=False,
        next_step="Choose another variant with direct URLs or download via Web / official Chrome MV3 extension.",
    )


def _cleanup_staged_entries(entries: Sequence[dict[str, Any]], *, keep_resume: bool = False) -> None:
    """Remove only temporary staged files (never final target paths)."""
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        staged_path = entry.get("_staged_path")
        rec_path = entry.get("_rec_path")
        if keep_resume and isinstance(rec_path, Path):
            continue
        if isinstance(staged_path, Path):
            _unlink_if_regular(staged_path)
        if isinstance(rec_path, Path):
            _unlink_if_regular(rec_path)


def _commit_staged_entries(
    entries: Sequence[dict[str, Any]], *, overwrite: bool, resume: bool
) -> list[dict[str, Any]]:
    """Atomically commit staged temp files to their final paths; rollback on partial failure."""
    seen_targets: set[str] = set()
    for entry in entries:
        final_path = entry.get("_final_path")
        if not isinstance(final_path, Path):
            continue
        if final_path.name in seen_targets:
            raise DownloadError(f"Duplicate output filename: {final_path.name}")
        seen_targets.add(final_path.name)
        if not overwrite and (final_path.exists() or final_path.is_symlink()):
            _raise_no_clobber(final_path.name)

    committed: list[tuple[Path, tuple[int, int]]] = []
    published: list[dict[str, Any]] = []
    try:
        for entry in entries:
            staged_path = entry.get("_staged_path")
            final_path = entry.get("_final_path")
            rec_path = entry.get("_rec_path")
            if isinstance(staged_path, Path) and isinstance(final_path, Path):
                file_id = _commit_atomic_file(staged_path, final_path, overwrite=overwrite)
                if isinstance(rec_path, Path):
                    _unlink_if_regular(rec_path)
                committed.append((final_path, file_id))
            clean = {
                k: v for k, v in entry.items()
                if k not in ("_staged_path", "_final_path", "_rec_path")
            }
            published.append(clean)
        return published
    except Exception:
        if not overwrite:
            for path, file_id in committed:
                _unlink_if_same_file(path, file_id)
        _cleanup_staged_entries(entries, keep_resume=resume)
        raise


class _BatchStaging:
    """Keep one item's deterministic parts locked until publication or cleanup."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self._locks = None

    def hold(self, keys: list[str]) -> None:
        if not keys:
            return
        if self._locks is not None:
            raise RuntimeError("Release the previous batch staging locks before retrying")
        self._locks = acquire_path_locks(self.root, keys)
        self._locks.__enter__()

    def release(self) -> None:
        if self._locks is not None:
            self._locks.__exit__(None, None, None)
            self._locks = None


def _download_variant_files(
    client: DokiToolClient, variant: dict[str, Any], preferred_source_id: str | None,
    root: Path, stem: str, *, explicit_filename: str | None, allow_ffmpeg: bool,
    max_media_bytes: int, subprocess_runner: Callable[..., Any], overwrite: bool = False,
    connections: int = DEFAULT_CONNECTIONS, resume: bool = False, resume_key_prefix: str = "",
    hls_engine: str = "builtin",
    min_chunked_bytes: int = DEFAULT_MIN_CHUNKED_BYTES, min_split_bytes: int = DEFAULT_MIN_SPLIT_BYTES,
    item: dict[str, Any] | None = None,
    attachments: list[Any] | None = None,
    batch: _BatchStaging | None = None,
    byte_budget: Any | None = None,
) -> tuple[list[dict[str, Any]], bool, list[str]]:
    defer_commit = batch is not None
    delivery = variant.get("delivery") or {}
    kind = delivery.get("kind")
    warnings: list[str] = []
    if kind == "file":
        sources_list = delivery.get("sources") or []
        urls = _collect_direct_urls(sources_list, preferred_source_id)
        known_size = _first_direct_source_size(sources_list, preferred_source_id)
        if not urls:
            _raise_no_direct_url("file variant")
        meta = variant.get("metadata") if isinstance(variant.get("metadata"), dict) else {}
        is_split_video_only = not is_audio_only_variant(variant) and meta.get("has_audio") is False

        if is_split_video_only and allow_ffmpeg:
            companion_audio = find_best_companion_audio(item, variant, attachments)
            if companion_audio is not None:
                a_sources = (companion_audio.get("delivery") or {}).get("sources") or []
                a_urls = _collect_direct_urls(a_sources)
                a_known_size = _first_direct_source_size(a_sources)
                if a_urls:
                    v_part: Path | None = None
                    a_part: Path | None = None
                    v_rec: Path | None = None
                    a_rec: Path | None = None
                    mux_succeeded = False
                    force_unlink_parts = False
                    mux_nonce = secrets.token_hex(4)
                    split_v_key = f"{resume_key_prefix}:splitmux:video" if (resume and resume_key_prefix) else None
                    split_a_key = f"{resume_key_prefix}:splitmux:audio" if (resume and resume_key_prefix) else None
                    split_lock_keys: list[str] = []
                    if split_v_key:
                        split_lock_keys.append(resume_lock_key(build_resume_paths(root, f"{stem}_video", split_v_key)[0]))
                    if split_a_key:
                        split_lock_keys.append(resume_lock_key(build_resume_paths(root, f"{stem}_audio", split_a_key)[0]))
                    with acquire_path_locks(root, split_lock_keys):
                        try:
                            if connections > 1:
                                v_conns = max(1, connections - 1)
                                a_conns = max(1, min(2, connections - v_conns))
                                with ThreadPoolExecutor(max_workers=2) as stream_pool:
                                    v_fut = stream_pool.submit(
                                        _download_routes_to_staged_part,
                                        client, urls, root, f"{stem}_video_tmp_{mux_nonce}", meta,
                                        explicit_filename=None, max_bytes=max_media_bytes,
                                        connections=v_conns, resume=resume,
                                        resume_key=split_v_key,
                                        resume_stem=f"{stem}_video",
                                        keep_completed_record=bool(resume),
                                        known_size_bytes=known_size,
                                        min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                                        byte_budget=byte_budget,
                                        _resume_lock_held=bool(split_v_key),
                                    )
                                    a_fut = stream_pool.submit(
                                        _download_routes_to_staged_part,
                                        client, a_urls, root, f"{stem}_audio_tmp_{mux_nonce}", companion_audio.get("metadata"),
                                        explicit_filename=None, max_bytes=max_media_bytes,
                                        connections=a_conns, resume=resume,
                                        resume_key=split_a_key,
                                        resume_stem=f"{stem}_audio",
                                        keep_completed_record=bool(resume),
                                        known_size_bytes=a_known_size,
                                        min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                                        byte_budget=byte_budget,
                                        _resume_lock_held=bool(split_a_key),
                                    )
                                    v_exc: BaseException | None = None
                                    a_exc: BaseException | None = None
                                    v_exp = False
                                    a_exp = False
                                    try:
                                        v_part, _, _, v_exp, v_rec, _ = v_fut.result()
                                    except BaseException as exc:
                                        v_exc = exc
                                    try:
                                        a_part, _, _, a_exp, a_rec, _ = a_fut.result()
                                    except BaseException as exc:
                                        a_exc = exc
                                    if v_exc is not None or a_exc is not None:
                                        if isinstance(v_exc, (BudgetYieldError, SizeLimitExceededError)) or isinstance(
                                            a_exc, (BudgetYieldError, SizeLimitExceededError)
                                        ):
                                            force_unlink_parts = True
                                        if isinstance(v_exc, DokiToolAuthError):
                                            raise v_exc
                                        if isinstance(a_exc, DokiToolAuthError):
                                            raise a_exc
                                        if isinstance(v_exc, SizeLimitExceededError):
                                            raise v_exc
                                        if isinstance(a_exc, SizeLimitExceededError):
                                            raise a_exc
                                        if v_exc is not None and not isinstance(v_exc, BudgetYieldError):
                                            raise v_exc
                                        if a_exc is not None and not isinstance(a_exc, BudgetYieldError):
                                            raise a_exc
                                        raise (v_exc if v_exc is not None else a_exc)  # type: ignore[misc]
                            else:
                                v_part, _, _, v_exp, v_rec, _ = _download_routes_to_staged_part(
                                    client, urls, root, f"{stem}_video_tmp_{mux_nonce}", meta,
                                    explicit_filename=None, max_bytes=max_media_bytes,
                                    connections=connections, resume=resume,
                                    resume_key=split_v_key,
                                    resume_stem=f"{stem}_video",
                                    keep_completed_record=bool(resume),
                                    known_size_bytes=known_size,
                                    min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                                    byte_budget=byte_budget,
                                    _resume_lock_held=bool(split_v_key),
                                )
                                if v_exp:
                                    return [], True, []
                                a_part, _, _, a_exp, a_rec, _ = _download_routes_to_staged_part(
                                    client, a_urls, root, f"{stem}_audio_tmp_{mux_nonce}", companion_audio.get("metadata"),
                                    explicit_filename=None, max_bytes=max_media_bytes,
                                    connections=connections, resume=resume,
                                    resume_key=split_a_key,
                                    resume_stem=f"{stem}_audio",
                                    keep_completed_record=bool(resume),
                                    known_size_bytes=a_known_size,
                                    min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                                    byte_budget=byte_budget,
                                    _resume_lock_held=bool(split_a_key),
                                )
                            if v_exp or a_exp:
                                return [], True, []
                            raw_out_ext = str(meta.get("extension") or meta.get("container") or "mp4").strip().lower().lstrip(".")
                            out_ext = raw_out_ext if raw_out_ext in _SAFE_MUX_FORMATS else "mp4"
                            final_path = (
                                _validate_explicit_filename(root, explicit_filename)
                                if explicit_filename is not None
                                else resolve_jailed_path(root, f"{stem}.{out_ext}", allow_subdirs=False)
                            )
                            mux_container = (
                                final_path.suffix.lower().lstrip(".")
                                if final_path.suffix.lower().lstrip(".") in _SAFE_MUX_FORMATS
                                else out_ext
                            )
                            mux_res = _mux_with_ffmpeg(
                                v_part, a_part, final_path, root, mux_container,
                                subprocess_runner, overwrite=overwrite, defer_commit=defer_commit,
                            )
                            mux_succeeded = True
                            if defer_commit:
                                assert isinstance(mux_res, tuple)
                                staged_mux_path, nbytes = mux_res
                                entry: dict[str, Any] = {
                                    "role": "muxed",
                                    "file": final_path.name,
                                    "bytes": nbytes,
                                    "companion_audio_id": companion_audio.get("id"),
                                    "audio_included": True,
                                    "_staged_path": staged_mux_path,
                                    "_final_path": final_path,
                                }
                                return [entry], False, warnings
                            assert isinstance(mux_res, int)
                            nbytes = mux_res
                            entry = {
                                "role": "muxed",
                                "file": final_path.name,
                                "bytes": nbytes,
                                "companion_audio_id": companion_audio.get("id"),
                                "audio_included": True,
                            }
                            return [entry], False, warnings
                        except (BudgetYieldError, SizeLimitExceededError):
                            force_unlink_parts = True
                            raise
                        finally:
                            must_unlink = mux_succeeded or force_unlink_parts or (byte_budget is not None)
                            if must_unlink or not (resume and (v_rec is not None or bool(resume_key_prefix))):
                                _unlink_if_regular(v_part)
                                _unlink_if_regular(v_rec)
                            if must_unlink or not (resume and (a_rec is not None or bool(resume_key_prefix))):
                                _unlink_if_regular(a_part)
                                _unlink_if_regular(a_rec)
            warnings.append(
                "Selected variant is video-only (has_audio=false) and no compatible companion audio track was available; saved silent video."
            )
        elif is_split_video_only:
            comp = find_best_companion_audio(item, variant, attachments)
            if comp is not None:
                warnings.append(
                    f"Selected variant is video-only (has_audio=false) and was saved without audio; "
                    f"pass --allow-ffmpeg to auto-mux with companion audio ({comp.get('id')})."
                )
            else:
                warnings.append("Selected variant is video-only (has_audio=false) and was saved without audio.")

        if batch is not None:
            file_resume_key = f"{resume_key_prefix}:file" if resume_key_prefix else None
            lock_keys: list[str] = []
            if resume and file_resume_key:
                det_part, _ = build_resume_paths(root, stem, file_resume_key)
                lock_keys.append(resume_lock_key(det_part))
            batch.hold(lock_keys)
            part_path, final_path, nbytes, expired, rec_path, transfer_stats = _download_routes_to_staged_part(
                client, urls, root, stem, variant.get("metadata"),
                explicit_filename=explicit_filename, max_bytes=max_media_bytes,
                connections=connections, resume=resume, resume_key=file_resume_key,
                keep_completed_record=bool(resume),
                known_size_bytes=known_size,
                min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                byte_budget=byte_budget,
                _resume_lock_held=bool(lock_keys),
            )
            if expired:
                return [], True, []
            entry = {
                "role": "main",
                "file": final_path.name,
                "bytes": nbytes,
                "_staged_path": part_path,
                "_final_path": final_path,
                "_rec_path": rec_path,
            }
            if is_split_video_only:
                entry["audio_included"] = False
            if transfer_stats:
                entry["transfer"] = transfer_stats
            return [entry], False, warnings

        path, nbytes, expired, transfer_stats = _download_routes_atomic(
            client, urls, root, stem, variant.get("metadata"),
            explicit_filename=explicit_filename, max_bytes=max_media_bytes, overwrite=overwrite,
            connections=connections, resume=resume,
            resume_key=(f"{resume_key_prefix}:file" if resume_key_prefix else None),
            known_size_bytes=known_size,
            min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
        )
        if expired:
            return [], True, []
        entry = {"role": "main", "file": path.name, "bytes": nbytes}
        if is_split_video_only:
            entry["audio_included"] = False
        if transfer_stats:
            entry["transfer"] = transfer_stats
        return [entry], False, warnings
    if kind == "pair":
        pair_stem = sanitize_filename_stem(Path(explicit_filename).stem, 48) if explicit_filename is not None else stem
        pair_resources: list[tuple[str, list[str], dict[str, Any] | None]] = []
        for res in delivery.get("resources") or []:
            res_del = res.get("delivery") or {}
            if res_del.get("kind") != "file":
                continue
            role = sanitize_filename_stem(str(res.get("role") or "part"), 16)
            urls = _collect_direct_urls(res_del.get("sources") or [])
            if not urls:
                _raise_no_direct_url(f"pair resource ({role})")
            pair_resources.append((role, urls, res.get("metadata")))

        # Two-phase commit: download all pair resources into hidden temp files first,
        # precheck all destination paths for no-clobber safety, then publish together.
        staged: list[tuple[str, Path, Path, int, Path | None]] = []
        pair_lock_keys: list[str] = []
        if resume and resume_key_prefix:
            for role, _urls, _res_meta in pair_resources:
                det_part, _ = build_resume_paths(root, f"{pair_stem}_{role}", f"{resume_key_prefix}:pair:{role}")
                pair_lock_keys.append(resume_lock_key(det_part))
        # Single-item publication happens in this scope. A batch publishes
        # later, after the shared byte budget has accepted the entire pair.
        if batch is not None:
            batch.hold(pair_lock_keys)
        with acquire_path_locks(root, pair_lock_keys if batch is None else ()):
            deferred_returned = False
            force_unlink_pair = False
            try:
                if connections > 1 and len(pair_resources) >= 2:
                    pair_workers = min(len(pair_resources), 4)
                    per_res_conns = max(1, connections // pair_workers)
                    lock_held = bool(resume and resume_key_prefix)
                    with ThreadPoolExecutor(max_workers=pair_workers) as pair_pool:
                        futs = [
                            (
                                role,
                                pair_pool.submit(
                                    _download_routes_to_staged_part,
                                    client, urls, root, f"{pair_stem}_{role}", res_meta,
                                    explicit_filename=None, max_bytes=max_media_bytes,
                                    connections=per_res_conns, resume=resume,
                                    resume_key=(f"{resume_key_prefix}:pair:{role}" if resume_key_prefix else None),
                                    keep_completed_record=bool(resume),
                                    min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                                    byte_budget=byte_budget,
                                    _resume_lock_held=lock_held,
                                ),
                            )
                            for role, urls, res_meta in pair_resources
                        ]
                        any_expired = False
                        first_pair_exc: BaseException | None = None
                        for role, fut in futs:
                            try:
                                part_path, final_path, nbytes, expired, rec_path, _tstats = fut.result()
                                if expired:
                                    any_expired = True
                                else:
                                    staged.append((role, part_path, final_path, nbytes, rec_path))
                            except BaseException as exc:
                                if first_pair_exc is None:
                                    first_pair_exc = exc
                        if first_pair_exc is not None:
                            raise first_pair_exc
                        if any_expired:
                            return [], True, []
                else:
                    for role, urls, res_meta in pair_resources:
                        part_path, final_path, nbytes, expired, rec_path, _tstats = _download_routes_to_staged_part(
                            client, urls, root, f"{pair_stem}_{role}", res_meta,
                            explicit_filename=None, max_bytes=max_media_bytes,
                            connections=connections, resume=resume,
                            resume_key=(f"{resume_key_prefix}:pair:{role}" if resume_key_prefix else None),
                            keep_completed_record=bool(resume),
                            min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                            byte_budget=byte_budget,
                            _resume_lock_held=bool(resume and resume_key_prefix),
                        )
                        if expired:
                            return [], True, []
                        staged.append((role, part_path, final_path, nbytes, rec_path))

                seen_targets: set[str] = set()
                for _role, _part_path, final_path, _nbytes, _rec_path in staged:
                    if final_path.name in seen_targets:
                        raise DownloadError(f"Duplicate pair output filename: {final_path.name}")
                    seen_targets.add(final_path.name)
                    if not overwrite and (final_path.exists() or final_path.is_symlink()):
                        _raise_no_clobber(final_path.name)

                if defer_commit:
                    deferred_saved = [
                        {
                            "role": role,
                            "file": final_path.name,
                            "bytes": nbytes,
                            "_staged_path": part_path,
                            "_final_path": final_path,
                            "_rec_path": rec_path,
                        }
                        for role, part_path, final_path, nbytes, rec_path in staged
                    ]
                    deferred_returned = True
                    return deferred_saved, False, warnings

                saved: list[dict[str, Any]] = []
                committed: list[tuple[Path, tuple[int, int]]] = []
                try:
                    for role, part_path, final_path, nbytes, rec_path in staged:
                        file_id = _commit_atomic_file(part_path, final_path, overwrite=overwrite)
                        _unlink_if_regular(rec_path)
                        committed.append((final_path, file_id))
                        saved.append({"role": role, "file": final_path.name, "bytes": nbytes})
                except Exception:
                    if not overwrite:
                        for path, file_id in committed:
                            _unlink_if_same_file(path, file_id)
                    raise
                return saved, False, warnings
            except (BudgetYieldError, SizeLimitExceededError):
                force_unlink_pair = True
                raise
            finally:
                if not deferred_returned and (force_unlink_pair or byte_budget is not None or not resume):
                    for _role, part_path, _final_path, _nbytes, rec_path in staged:
                        _unlink_if_regular(part_path)
                        if force_unlink_pair or byte_budget is not None:
                            _unlink_if_regular(rec_path)
    if kind == "mux":
        if not allow_ffmpeg:
            raise DownloadError(
                "Selected variant requires muxing; restart or invoke with --allow-ffmpeg",
                code="FFMPEG_DISABLED",
                category="service_unavailable",
                retryable=False,
                next_step="Re-run with --allow-ffmpeg (or mux_with_ffmpeg=true in MCP), or select a direct progressive variant.",
            )
        resources = delivery.get("resources") or []
        v_res = next((r for r in resources if r.get("role") == "video"), None)
        a_res = next((r for r in resources if r.get("role") == "audio"), None)
        if not v_res or not a_res:
            raise DownloadError("Mux variant is missing video or audio resource")
        v_sources = (v_res.get("delivery") or {}).get("sources") or []
        a_sources = (a_res.get("delivery") or {}).get("sources") or []
        v_urls = _collect_direct_urls(v_sources)
        a_urls = _collect_direct_urls(a_sources)
        v_known_size = _first_direct_source_size(v_sources)
        a_known_size = _first_direct_source_size(a_sources)
        if not v_urls or not a_urls:
            _raise_no_direct_url("mux variant")
        v_part_mux: Path | None = None
        a_part_mux: Path | None = None
        v_rec_mux: Path | None = None
        a_rec_mux: Path | None = None
        mux_done = False
        force_unlink_mux = False
        mux_nonce = secrets.token_hex(4)
        mux_v_key = f"{resume_key_prefix}:mux:video" if (resume and resume_key_prefix) else None
        mux_a_key = f"{resume_key_prefix}:mux:audio" if (resume and resume_key_prefix) else None
        mux_lock_keys: list[str] = []
        if mux_v_key:
            mux_lock_keys.append(resume_lock_key(build_resume_paths(root, f"{stem}_video", mux_v_key)[0]))
        if mux_a_key:
            mux_lock_keys.append(resume_lock_key(build_resume_paths(root, f"{stem}_audio", mux_a_key)[0]))
        with acquire_path_locks(root, mux_lock_keys):
            try:
                if connections > 1:
                    v_conns = max(1, connections - 1)
                    a_conns = max(1, min(2, connections - v_conns))
                    with ThreadPoolExecutor(max_workers=2) as mux_pool:
                        v_fut = mux_pool.submit(
                            _download_routes_to_staged_part,
                            client, v_urls, root, f"{stem}_video_tmp_{mux_nonce}", v_res.get("metadata"),
                            explicit_filename=None, max_bytes=max_media_bytes,
                            connections=v_conns, resume=resume,
                            resume_key=mux_v_key,
                            resume_stem=f"{stem}_video",
                            keep_completed_record=bool(resume),
                            known_size_bytes=v_known_size,
                            min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                            byte_budget=byte_budget,
                            _resume_lock_held=bool(mux_v_key),
                        )
                        a_fut = mux_pool.submit(
                            _download_routes_to_staged_part,
                            client, a_urls, root, f"{stem}_audio_tmp_{mux_nonce}", a_res.get("metadata"),
                            explicit_filename=None, max_bytes=max_media_bytes,
                            connections=a_conns, resume=resume,
                            resume_key=mux_a_key,
                            resume_stem=f"{stem}_audio",
                            keep_completed_record=bool(resume),
                            known_size_bytes=a_known_size,
                            min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                            byte_budget=byte_budget,
                            _resume_lock_held=bool(mux_a_key),
                        )
                        v_exc_mux: BaseException | None = None
                        a_exc_mux: BaseException | None = None
                        v_exp = False
                        a_exp = False
                        try:
                            v_part_mux, _, _, v_exp, v_rec_mux, _ = v_fut.result()
                        except BaseException as exc:
                            v_exc_mux = exc
                        try:
                            a_part_mux, _, _, a_exp, a_rec_mux, _ = a_fut.result()
                        except BaseException as exc:
                            a_exc_mux = exc
                        if v_exc_mux is not None or a_exc_mux is not None:
                            if isinstance(v_exc_mux, (BudgetYieldError, SizeLimitExceededError)) or isinstance(
                                a_exc_mux, (BudgetYieldError, SizeLimitExceededError)
                            ):
                                force_unlink_mux = True
                            if isinstance(v_exc_mux, DokiToolAuthError):
                                raise v_exc_mux
                            if isinstance(a_exc_mux, DokiToolAuthError):
                                raise a_exc_mux
                            if isinstance(v_exc_mux, SizeLimitExceededError):
                                raise v_exc_mux
                            if isinstance(a_exc_mux, SizeLimitExceededError):
                                raise a_exc_mux
                            if v_exc_mux is not None and not isinstance(v_exc_mux, BudgetYieldError):
                                raise v_exc_mux
                            if a_exc_mux is not None and not isinstance(a_exc_mux, BudgetYieldError):
                                raise a_exc_mux
                            raise (v_exc_mux if v_exc_mux is not None else a_exc_mux)  # type: ignore[misc]
                else:
                    v_part_mux, _, _, v_exp, v_rec_mux, _ = _download_routes_to_staged_part(
                        client, v_urls, root, f"{stem}_video_tmp_{mux_nonce}", v_res.get("metadata"),
                        explicit_filename=None, max_bytes=max_media_bytes,
                        connections=connections, resume=resume,
                        resume_key=mux_v_key,
                        resume_stem=f"{stem}_video",
                        keep_completed_record=bool(resume),
                        known_size_bytes=v_known_size,
                        min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                        byte_budget=byte_budget,
                        _resume_lock_held=bool(mux_v_key),
                    )
                    if v_exp:
                        return [], True, []
                    a_part_mux, _, _, a_exp, a_rec_mux, _ = _download_routes_to_staged_part(
                        client, a_urls, root, f"{stem}_audio_tmp_{mux_nonce}", a_res.get("metadata"),
                        explicit_filename=None, max_bytes=max_media_bytes,
                        connections=connections, resume=resume,
                        resume_key=mux_a_key,
                        resume_stem=f"{stem}_audio",
                        keep_completed_record=bool(resume),
                        known_size_bytes=a_known_size,
                        min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                        byte_budget=byte_budget,
                        _resume_lock_held=bool(mux_a_key),
                    )
                if v_exp or a_exp:
                    return [], True, []
                out_meta = delivery.get("output") if isinstance(delivery.get("output"), dict) else {}
                raw_out_ext = str(out_meta.get("extension") or "mp4").strip().lower().lstrip(".")
                out_ext = raw_out_ext if raw_out_ext in _SAFE_MUX_FORMATS else "mp4"
                final_path = (
                    _validate_explicit_filename(root, explicit_filename)
                    if explicit_filename is not None
                    else resolve_jailed_path(root, f"{stem}.{out_ext}", allow_subdirs=False)
                )
                explicit_mux_ext = final_path.suffix.lower().lstrip(".")
                mux_container = (
                    explicit_mux_ext
                    if explicit_mux_ext in _SAFE_MUX_FORMATS
                    else str(out_meta.get("container") or out_ext).lower()
                )
                mux_res = _mux_with_ffmpeg(
                    v_part_mux, a_part_mux, final_path, root, mux_container,
                    subprocess_runner, overwrite=overwrite, defer_commit=defer_commit,
                )
                mux_done = True
                if defer_commit:
                    assert isinstance(mux_res, tuple)
                    staged_mux_path, nbytes = mux_res
                    return [{
                        "role": "muxed",
                        "file": final_path.name,
                        "bytes": nbytes,
                        "_staged_path": staged_mux_path,
                        "_final_path": final_path,
                    }], False, warnings
                assert isinstance(mux_res, int)
                return [{"role": "muxed", "file": final_path.name, "bytes": mux_res}], False, warnings
            except (BudgetYieldError, SizeLimitExceededError):
                force_unlink_mux = True
                raise
            finally:
                must_unlink_mux = mux_done or force_unlink_mux or (byte_budget is not None)
                if must_unlink_mux or not (resume and (v_rec_mux is not None or bool(resume_key_prefix))):
                    _unlink_if_regular(v_part_mux)
                    _unlink_if_regular(v_rec_mux)
                if must_unlink_mux or not (resume and (a_rec_mux is not None or bool(resume_key_prefix))):
                    _unlink_if_regular(a_part_mux)
                    _unlink_if_regular(a_rec_mux)
    if kind == "hls":
        urls = _collect_direct_urls(delivery.get("sources") or [], preferred_source_id)
        if not urls:
            _raise_no_direct_url("HLS variant")
        explicit_ext = (
            _validate_explicit_filename(root, explicit_filename).suffix.lower().lstrip(".")
            if explicit_filename is not None
            else None
        )
        try:
            part_path, nbytes, detected_ext, expired = download_hls_to_staged_part(
                client.fetcher, urls, root, stem, variant.get("metadata"),
                hls_engine=hls_engine, connections=connections,
                allow_ffmpeg=allow_ffmpeg,
                target_container=(explicit_ext if hls_engine == "ffmpeg" else None),
                max_bytes=max_media_bytes, subprocess_runner=subprocess_runner,
                byte_budget=byte_budget,
            )
        except HLSDownloadError as exc:
            msg_lower = str(exc).lower()
            if "ffmpeg binary was not found" in msg_lower:
                raise DownloadError(
                    str(exc),
                    code="FFMPEG_NOT_FOUND",
                    category="service_unavailable",
                    retryable=False,
                    next_step="Install ffmpeg on PATH or use --hls-engine builtin.",
                ) from exc
            if "allow-ffmpeg" in msg_lower or "allow_ffmpeg" in msg_lower:
                raise DownloadError(
                    str(exc),
                    code="FFMPEG_DISABLED",
                    category="service_unavailable",
                    retryable=False,
                    next_step="Re-run with --allow-ffmpeg or use --hls-engine builtin.",
                ) from exc
            if any(
                needle in msg_lower
                for needle in ("encrypted", "live playlist", "ext-x-endlist", "external #ext-x-media", "unsupported", "not supported")
            ):
                raise DownloadError(
                    str(exc),
                    code="HLS_UNSUPPORTED",
                    category="content_unavailable",
                    retryable=False,
                    next_step="Select a progressive file variant or download via Web / official Chrome MV3 extension.",
                ) from exc
            err_cat, err_retry, err_next = classify_cdn_transport_error(
                exc.__cause__, urls, no_proxy=_client_no_proxy(client)
            )
            raise DownloadError(
                str(exc),
                category=err_cat,
                retryable=err_retry,
                next_step=err_next,
            ) from exc
        if expired:
            return [], True, []
        hls_deferred_returned = False
        try:
            if explicit_filename is not None:
                final_path = _validate_explicit_filename(root, explicit_filename)
                if (
                    hls_engine == "builtin"
                    and detected_ext == "ts"
                    and final_path.suffix.lower().lstrip(".") != "ts"
                ):
                    raise DownloadError(
                        f"Refusing to label raw MPEG-TS HLS stream as {final_path.suffix} without remux; "
                        "use .ts filename or pass --hls-engine ffmpeg --allow-ffmpeg",
                        code="HLS_REMUX_REQUIRED",
                        category="invalid_input",
                        retryable=False,
                        next_step="Use a .ts filename or pass --hls-engine ffmpeg --allow-ffmpeg (or hls_engine='ffmpeg' with mux_with_ffmpeg=true in MCP).",
                    )
            else:
                ext = detected_ext if detected_ext in _ALLOWED_MEDIA_EXTS else "ts"
                final_path = resolve_jailed_path(root, f"{stem}.{ext}", allow_subdirs=False)
            hls_entry: dict[str, Any] = {
                "role": "hls",
                "file": final_path.name,
                "bytes": nbytes,
                "transfer": {
                    "mode": f"hls:{hls_engine}",
                    "connections": max(1, min(MAX_HLS_CONCURRENCY, int(connections))),
                },
            }
            if defer_commit:
                hls_entry["_staged_path"] = part_path
                hls_entry["_final_path"] = final_path
                hls_deferred_returned = True
                return [hls_entry], False, warnings
            _commit_atomic_file(part_path, final_path, overwrite=overwrite)
            return [hls_entry], False, warnings
        finally:
            if not hls_deferred_returned:
                _unlink_if_regular(part_path)
    raise DownloadError(f"Unsupported delivery kind for local download: {kind}")


def _extract_envelope_warnings_for_item(
    envelope: dict[str, Any] | None,
    item_id: str | None,
    *,
    extra_secrets: Sequence[str] = (),
) -> list[str]:
    if not isinstance(envelope, dict):
        return []
    raw_warnings = envelope.get("warnings")
    if not isinstance(raw_warnings, list):
        return []
    out: list[str] = []
    for warn in raw_warnings:
        if not isinstance(warn, dict):
            continue
        w_code = str(warn.get("code") or "").strip()
        w_msg = redact_sensitive(str(warn.get("message") or "").strip(), extra_secrets=extra_secrets)
        if not w_code or not w_msg:
            continue
        w_item = str(warn.get("item_id") or "").strip()
        if w_item and item_id and w_item != item_id:
            continue
        formatted = f"[{w_code}] {w_msg}"
        if formatted not in out:
            out.append(formatted)
    return out


def _download_attachment_once(
    client: DokiToolClient,
    data: dict[str, Any],
    attachment: dict[str, Any],
    root: Path,
    *,
    explicit_filename: str | None,
    max_media_bytes: int,
    overwrite: bool,
    connections: int,
    resume: bool,
    min_chunked_bytes: int,
    min_split_bytes: int,
) -> tuple[list[dict[str, Any]], bool]:
    res = attachment.get("resource") if isinstance(attachment.get("resource"), dict) else {}
    delivery = res.get("delivery") if isinstance(res.get("delivery"), dict) else {}
    sources_list = delivery.get("sources") or []
    urls = _collect_direct_urls(sources_list)
    if not urls:
        _raise_no_direct_url(f"attachment ({attachment.get('id') or attachment.get('role') or 'media'})")
    known_size = _first_direct_source_size(sources_list)
    stem = _attachment_stem(data, attachment)
    meta = _attachment_download_meta(attachment)
    att_id = str(attachment.get("id") or "attachment")
    att_role = str(attachment.get("role") or "attachment")
    resume_key = "|".join([
        str(data.get("platform") or ""),
        str(data.get("content_id") or ""),
        "attachment",
        att_id,
        str(explicit_filename or ""),
    ])
    path, nbytes, expired, transfer_stats = _download_routes_atomic(
        client, urls, root, stem, meta,
        explicit_filename=explicit_filename, max_bytes=max_media_bytes, overwrite=overwrite,
        connections=connections, resume=resume, resume_key=resume_key,
        known_size_bytes=known_size,
        min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
    )
    if expired:
        return [], True
    entry: dict[str, Any] = {
        "role": att_role,
        "attachment_id": att_id,
        "file": path.name,
        "bytes": nbytes,
    }
    if transfer_stats:
        entry["transfer"] = transfer_stats
    return [entry], False


def _structured_item_error(exc: Exception, *, extra_secrets: Sequence[str] = ()) -> dict[str, Any]:
    if isinstance(exc, DownloadError):
        err: dict[str, Any] = {
            "code": exc.code,
            "category": exc.category,
            "message": redact_sensitive(str(exc), extra_secrets=extra_secrets),
            "retryable": exc.retryable,
        }
        if exc.next_step:
            err["next_step"] = redact_sensitive(exc.next_step, extra_secrets=extra_secrets)
        return err
    if isinstance(exc, DokiToolAPIError):
        raw = exc.to_error_dict()
        err_dict: dict[str, Any] = {
            "code": redact_sensitive(str(raw.get("code") or exc.code), extra_secrets=extra_secrets),
            "category": str(raw.get("category") or "api_error"),
            "message": redact_sensitive(str(raw.get("message") or exc.api_message), extra_secrets=extra_secrets),
            "retryable": bool(raw.get("retryable")),
        }
        if isinstance(exc.retry_after, int) and exc.retry_after >= 1:
            err_dict["retry_after_seconds"] = exc.retry_after
        if raw.get("egress_scope"):
            err_dict["egress_scope"] = str(raw["egress_scope"])
        raw_steps = [
            redact_sensitive(str(step), extra_secrets=extra_secrets)
            for step in (raw.get("next_steps") or [])
            if isinstance(step, str) and step.strip()
        ]
        if raw_steps:
            err_dict["next_step"] = raw_steps[0]
            err_dict["next_steps"] = raw_steps
        return err_dict
    if isinstance(exc, FileLockTimeoutError):
        return {
            "code": exc.code,
            "category": exc.category,
            "message": redact_sensitive(str(exc), extra_secrets=extra_secrets),
            "retryable": exc.retryable,
            "next_step": redact_sensitive(exc.next_step, extra_secrets=extra_secrets),
        }
    if isinstance(exc, SecurityError):
        return {
            "code": "SECURITY_ERROR",
            "category": "security_blocked",
            "message": redact_sensitive(str(exc), extra_secrets=extra_secrets),
            "retryable": False,
        }
    return {
        "code": "DOWNLOAD_ERROR",
        "category": "internal_error",
        "message": redact_sensitive(str(exc), extra_secrets=extra_secrets),
        "retryable": False,
    }


def download_media(
    client: DokiToolClient, share_url: str, output_dir: Path, *,
    allow_write: bool, allow_ffmpeg: bool = False, overwrite: bool = False, platform: str | None = None,
    item_id: str | None = None, variant_id: str | None = None, filename: str | None = None,
    attachment_id: str | None = None,
    all_items: bool = False,
    item_ids: Sequence[str] | None = None,
    include_subtitles: bool = False, subtitle_lang: str | None = None,
    subtitle_kind: str = "all", subtitle_format: str = "vtt",
    connections: int = DEFAULT_CONNECTIONS, resume: bool = False,
    hls_engine: str = "builtin",
    min_chunked_bytes: int = DEFAULT_MIN_CHUNKED_BYTES, min_split_bytes: int = DEFAULT_MIN_SPLIT_BYTES,
    max_media_bytes: int = MAX_MEDIA_BYTES, subprocess_runner: Callable[..., Any] = subprocess.run,
    item_concurrency: int = DEFAULT_MULTI_ITEM_CONCURRENCY,
) -> dict[str, Any]:
    """Parse, optionally resolve/refresh once, and atomically save media inside jailed output_dir."""
    if not allow_write:
        raise SecurityError("Local file write is disabled; explicit --allow-write --output-dir is required")
    if hls_engine not in VALID_HLS_ENGINES:
        raise DownloadError(f"Unsupported --hls-engine value: {hls_engine!r}")

    norm_attachment_id = attachment_id.strip() if isinstance(attachment_id, str) and attachment_id.strip() else None
    if attachment_id is not None and norm_attachment_id is None:
        raise DownloadError(
            "attachment_id must be a non-empty string when specified",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
        )
    norm_item_ids: list[str] | None = _normalize_requested_item_ids(item_ids) if item_ids is not None else None
    is_multi_item = bool(all_items or norm_item_ids is not None)

    if norm_attachment_id is not None and (variant_id or is_multi_item):
        raise DownloadError(
            "attachment_id cannot be combined with variant_id, all_items, or item_ids",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
            next_step="Specify attachment_id alone (optionally with item_id for deferred episodes).",
        )
    if all_items and norm_item_ids is not None:
        raise DownloadError(
            "all_items and item_ids are mutually exclusive",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
            next_step="Pass either all_items=true (for <=20 items) or an explicit item_ids list.",
        )
    if is_multi_item and (item_id or variant_id or filename is not None):
        raise DownloadError(
            "all_items/item_ids cannot be combined with item_id, variant_id, or filename",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
            next_step="Multi-item downloads generate deterministic indexed filenames automatically; omit item_id, variant_id, and filename.",
        )

    root = validate_output_dir(output_dir, create=True)
    if filename is not None:
        explicit_target = _validate_explicit_filename(root, filename)
        if not overwrite and (explicit_target.exists() or explicit_target.is_symlink()):
            _raise_no_clobber(explicit_target.name)

    env = client.parse(share_url, platform=platform)
    data = env["data"]
    extra_secrets = getattr(client, "_extra_secrets", lambda: ())()

    # 1. Standalone attachment download mode (e.g. background_audio / ASR audio_attachment)
    if norm_attachment_id is not None:
        resolved_item_id: str | None = None
        resolve_url: str | None = None
        if item_id:
            target_item = _select_item(data, item_id)
            resolved_item_id = str(target_item.get("id") or "") or None
            raw_rurl = target_item.get("resolve_url")
            if isinstance(raw_rurl, str) and raw_rurl:
                resolve_url = raw_rurl
            if target_item.get("state") == "deferred":
                if not resolve_url:
                    raise DownloadError("Deferred item cannot be resolved without resolve_url")
                env = client.resolve(resolve_url)
                data = env["data"]
        att = _select_attachment(data, norm_attachment_id)
        files, expired = _download_attachment_once(
            client, data, att, root,
            explicit_filename=filename, max_media_bytes=max_media_bytes,
            overwrite=overwrite, connections=connections, resume=resume,
            min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
        )
        if expired:
            env = client.refresh(data, fallback_url=share_url, item_resolve_url=resolve_url)
            data = env["data"]
            att = _select_attachment(data, norm_attachment_id)
            files, still_expired = _download_attachment_once(
                client, data, att, root,
                explicit_filename=filename, max_media_bytes=max_media_bytes,
                overwrite=overwrite, connections=connections, resume=resume,
                min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
            )
            if still_expired or not files:
                raise DownloadError(
                    "Attachment CDN links remained expired (403/410) after refresh",
                    code="MEDIA_URL_EXPIRED",
                    category="upstream_blocked",
                    retryable=True,
                    next_step="Re-run download shortly; if CDN keeps returning 403/410, try the official Chrome MV3 extension.",
                )
        sub_files: list[dict[str, Any]] = []
        if include_subtitles:
            sub_res = extract_subtitles_from_data(
                data, client.fetcher, lang=subtitle_lang, track_kind=subtitle_kind,
                output_format=subtitle_format, max_bytes=MAX_SUBTITLE_BYTES,
            )
            if sub_res["tracks"]:
                sub_files = write_subtitle_files(
                    sub_res["tracks"], root, allow_write=True,
                    stem_prefix=_attachment_stem(data, att), overwrite=overwrite,
                )
        result: dict[str, Any] = {
            "status": "ok",
            "platform": data.get("platform"),
            "content_id": data.get("content_id"),
            "item_id": resolved_item_id,
            "variant_id": None,
            "attachment_id": att.get("id"),
            "attachment_role": att.get("role"),
            "output_dir": str(root),
            "files": files,
            "subtitle_files": sub_files,
        }
        env_warnings = _extract_envelope_warnings_for_item(env, resolved_item_id or "", extra_secrets=extra_secrets)
        if env_warnings:
            result["warnings"] = env_warnings
        return result

    # 2. Single-parse bounded multi-item download mode (albums, carousels, selected multi-P)
    raw_items = [it for it in (data.get("items") or []) if isinstance(it, dict)]
    if is_multi_item:
        if not raw_items:
            raise DownloadError(
                "Parse result contains no media items",
                category="content_unavailable",
                retryable=False,
                next_step="Verify the original share URL contains downloadable media.",
            )
        if all_items:
            if len(raw_items) > MAX_MULTI_ITEM_DOWNLOAD:
                raise DownloadError(
                    f"Post contains {len(raw_items)} items, exceeding all_items limit ({MAX_MULTI_ITEM_DOWNLOAD})",
                    code="MULTI_ITEM_LIMIT_EXCEEDED",
                    category="invalid_input",
                    retryable=False,
                    next_step=f"Pass explicit item_ids (up to {MAX_MULTI_ITEM_DOWNLOAD} per call) instead of all_items for large multi-part collections.",
                )
            selected_items = list(raw_items)
        else:
            assert norm_item_ids is not None
            items_by_id = {str(it.get("id") or ""): it for it in raw_items if it.get("id")}
            missing = [iid for iid in norm_item_ids if iid not in items_by_id]
            if missing:
                raise DownloadError(
                    f"Item not found: {missing[0]}",
                    code="CONTENT_UNAVAILABLE",
                    category="content_unavailable",
                    retryable=False,
                    next_step="Run inspect or parse first to view available item_id values.",
                )
            selected_items = [items_by_id[iid] for iid in norm_item_ids]

        all_files: list[dict[str, Any]] = []
        item_results: list[dict[str, Any]] = []
        merged_warnings: list[str] = list(_extract_envelope_warnings_for_item(env, "", extra_secrets=extra_secrets))
        cumulative_bytes = 0
        ok_count = 0
        error_count = 0

        # Resolve deferred episodes sequentially first so /api/resolve order stays deterministic
        # and does not burst the backend /api/resolve rate limiter; HTTP 401 still aborts immediately.
        prepared_items: list[tuple[int, str, dict[str, Any] | None, dict[str, Any] | None, str | None, list[str], dict[str, Any] | None]] = []
        for idx, base_item in enumerate(selected_items, start=1):
            cur_id = str(base_item.get("id") or f"item-{idx}")
            item_env = env
            item_data = data
            cur_item = base_item
            cur_resolve_url = cur_item.get("resolve_url") if isinstance(cur_item.get("resolve_url"), str) else None
            item_env_warnings: list[str] = []
            try:
                if cur_item.get("state") == "deferred":
                    if not cur_resolve_url:
                        raise DownloadError("Deferred item cannot be downloaded without resolve_url")
                    item_env = client.resolve(cur_resolve_url)
                    item_data = item_env["data"]
                    cur_item = _select_item(item_data, cur_item.get("id"))
                    for wm in _extract_envelope_warnings_for_item(
                        item_env,
                        str(cur_item.get("id") or cur_id),
                        extra_secrets=extra_secrets,
                    ):
                        if wm and wm not in item_env_warnings:
                            item_env_warnings.append(wm)
                if cur_item.get("state", "ready") != "ready":
                    raise DownloadError(f"Item is not ready (state={cur_item.get('state')})")
                prepared_items.append((idx, cur_id, item_data, cur_item, cur_resolve_url, item_env_warnings, None))
            except DokiToolAuthError:
                raise
            except Exception as exc:
                prepared_items.append(
                    (
                        idx,
                        cur_id,
                        None,
                        None,
                        cur_resolve_url,
                        item_env_warnings,
                        {
                            "index": idx,
                            "item_id": cur_id,
                            "status": "error",
                            "error": _structured_item_error(exc, extra_secrets=extra_secrets),
                        },
                    )
                )

        eff_item_workers = max(1, min(int(item_concurrency), MAX_MULTI_ITEM_CONCURRENCY, len(selected_items)))
        per_item_conns = (
            connections
            if eff_item_workers <= 1
            else max(1, min(connections, max(1, (connections * 2) // eff_item_workers)))
        )

        shared_budget = SharedByteBudget(max_media_bytes)
        auth_abort = threading.Event()

        def _budget_error_row(idx: int, cur_id: str) -> dict[str, Any]:
            return {
                "index": idx,
                "item_id": cur_id,
                "status": "error",
                "error": {
                    "code": "MEDIA_SIZE_LIMIT_EXCEEDED",
                    "category": "resource_limit",
                    "message": f"Cumulative multi-item download budget ({max_media_bytes} bytes) exhausted before item {idx}.",
                    "retryable": False,
                    "next_step": "Download remaining items in a separate call or select smaller variants.",
                },
            }

        def _download_one_prepared(
            entry: tuple[int, str, dict[str, Any] | None, dict[str, Any] | None, str | None, list[str], dict[str, Any] | None]
        ) -> tuple[int, dict[str, Any], list[dict[str, Any]], int, list[str]]:
            idx, cur_id, item_data, cur_item, cur_resolve_url, item_env_warnings, pre_err_row = entry
            if auth_abort.is_set():
                return idx, _budget_error_row(idx, cur_id), [], 0, []
            if pre_err_row is not None:
                return idx, pre_err_row, [], 0, []
            assert item_data is not None and cur_item is not None
            lease = shared_budget.open_lease(idx)
            try:
                while True:
                    if auth_abort.is_set():
                        return idx, _budget_error_row(idx, cur_id), [], 0, []
                    remaining_bytes = shared_budget.remaining_committed()
                    if remaining_bytes <= 0:
                        return idx, _budget_error_row(idx, cur_id), [], 0, []
                    staged_entries: list[dict[str, Any]] = []
                    batch = _BatchStaging(root)
                    try:
                        variant, preferred_source_id = _select_variant(cur_item, None)
                        stem = _indexed_item_stem(item_data, cur_item, idx)
                        resume_key_prefix = "|".join([
                            str(item_data.get("platform") or ""),
                            str(item_data.get("content_id") or ""),
                            str(cur_item.get("id") or ""),
                            str(variant.get("id") or ""),
                            f"multi:{idx:03d}",
                        ])
                        # Upfront fail-fast when declared size alone already exceeds remaining committed budget.
                        deliv = variant.get("delivery") or {}
                        if deliv.get("kind") == "file":
                            decl_size = _first_direct_source_size(deliv.get("sources") or [], preferred_source_id)
                            if decl_size is not None and decl_size > remaining_bytes:
                                return idx, _budget_error_row(idx, cur_id), [], 0, []
                        staged_entries, expired, dl_warnings = _download_variant_files(
                            client, variant, preferred_source_id, root, stem,
                            explicit_filename=None, allow_ffmpeg=allow_ffmpeg,
                            max_media_bytes=remaining_bytes, subprocess_runner=subprocess_runner, overwrite=overwrite,
                            connections=per_item_conns, resume=resume, resume_key_prefix=resume_key_prefix,
                            hls_engine=hls_engine,
                            min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                            item=cur_item, attachments=item_data.get("attachments") or [],
                            batch=batch, byte_budget=lease,
                        )
                        if expired:
                            _cleanup_staged_entries(staged_entries)
                            staged_entries = []
                            batch.release()
                            lease.release_all()
                            refreshed_env = client.refresh(item_data, fallback_url=share_url, item_resolve_url=cur_resolve_url)
                            item_data = refreshed_env["data"]
                            cur_item = _select_item(item_data, cur_item.get("id"))
                            for wm in _extract_envelope_warnings_for_item(
                                refreshed_env,
                                str(cur_item.get("id") or cur_id),
                                extra_secrets=extra_secrets,
                            ):
                                if wm and wm not in item_env_warnings:
                                    item_env_warnings.append(wm)
                            variant, preferred_source_id = _select_variant(cur_item, None)
                            remaining_after_refresh = shared_budget.remaining_committed()
                            if remaining_after_refresh <= 0:
                                return idx, _budget_error_row(idx, cur_id), [], 0, []
                            staged_entries, still_expired, dl_warnings = _download_variant_files(
                                client, variant, preferred_source_id, root, stem,
                                explicit_filename=None, allow_ffmpeg=allow_ffmpeg,
                                max_media_bytes=remaining_after_refresh, subprocess_runner=subprocess_runner, overwrite=overwrite,
                                connections=per_item_conns, resume=resume, resume_key_prefix=resume_key_prefix,
                                hls_engine=hls_engine,
                                min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                                item=cur_item, attachments=item_data.get("attachments") or [],
                                batch=batch, byte_budget=lease,
                            )
                            if still_expired or not staged_entries:
                                raise DownloadError(
                                    "CDN links remained expired (403/410) after refresh",
                                    code="MEDIA_URL_EXPIRED",
                                    category="upstream_blocked",
                                    retryable=True,
                                    next_step="Re-run download shortly; if CDN keeps returning 403/410, try the official Chrome MV3 extension.",
                                )
                        item_bytes = sum(int(f.get("bytes") or 0) for f in staged_entries if isinstance(f, dict))
                        # Two-phase transaction boundary: lock exact budget reservation BEFORE
                        # touching any destination path, then publish files atomically, and only
                        # advance committed budget AFTER disk commit succeeds (so commit failures
                        # such as no-clobber release their reservation cleanly for sibling items).
                        lease.prepare_commit(item_bytes)
                        files = _commit_staged_entries(staged_entries, overwrite=overwrite, resume=resume)
                        staged_entries = []
                        lease.mark_committed(item_bytes)

                        tagged_files = [{**f, "item_id": cur_item.get("id")} for f in files]
                        item_row: dict[str, Any] = {
                            "index": idx,
                            "item_id": cur_item.get("id"),
                            "variant_id": variant.get("id"),
                            "status": "ok",
                            "bytes": item_bytes,
                            "files": tagged_files,
                        }
                        combined_warnings: list[str] = []
                        for wm in (*item_env_warnings, *dl_warnings):
                            if wm and wm not in combined_warnings:
                                combined_warnings.append(wm)
                        if combined_warnings:
                            item_row["warnings"] = combined_warnings
                        return idx, item_row, tagged_files, item_bytes, combined_warnings
                    except BudgetYieldError:
                        _cleanup_staged_entries(staged_entries)
                        staged_entries = []
                        if auth_abort.is_set():
                            lease.release_all()
                            return idx, _budget_error_row(idx, cur_id), [], 0, []
                        batch.release()
                        lease.release_all_and_wait()
                        if auth_abort.is_set():
                            return idx, _budget_error_row(idx, cur_id), [], 0, []
                        continue
                    except SizeLimitExceededError:
                        _cleanup_staged_entries(staged_entries)
                        staged_entries = []
                        lease.release_all()
                        return idx, _budget_error_row(idx, cur_id), [], 0, []
                    except DokiToolAuthError:
                        _cleanup_staged_entries(staged_entries)
                        staged_entries = []
                        auth_abort.set()
                        shared_budget.abort_all()
                        raise
                    except Exception as exc:
                        _cleanup_staged_entries(staged_entries, keep_resume=resume)
                        staged_entries = []
                        lease.release_all()
                        return (
                            idx,
                            {
                                "index": idx,
                                "item_id": cur_id,
                                "status": "error",
                                "error": _structured_item_error(exc, extra_secrets=extra_secrets),
                            },
                            [],
                            0,
                            [],
                        )
                    finally:
                        batch.release()
            finally:
                lease.close()

        outcomes_by_idx: dict[int, tuple[dict[str, Any], list[dict[str, Any]], int, list[str]]] = {}
        auth_exc: DokiToolAuthError | None = None
        if eff_item_workers <= 1:
            for prep in prepared_items:
                idx, row, tagged_files, item_bytes, combined_warnings = _download_one_prepared(prep)
                outcomes_by_idx[idx] = (row, tagged_files, item_bytes, combined_warnings)
        else:
            with ThreadPoolExecutor(max_workers=eff_item_workers) as item_pool:
                futs = [item_pool.submit(_download_one_prepared, prep) for prep in prepared_items]
                cancelled_futs: set[Any] = set()
                for fut in as_completed(futs):
                    if fut in cancelled_futs and fut.cancelled():
                        continue
                    try:
                        idx, row, tagged_files, item_bytes, combined_warnings = fut.result()
                        outcomes_by_idx[idx] = (row, tagged_files, item_bytes, combined_warnings)
                    except CancelledError:
                        if auth_abort.is_set() and fut in cancelled_futs:
                            continue
                        raise
                    except DokiToolAuthError as exc:
                        if auth_exc is None:
                            auth_exc = exc
                        auth_abort.set()
                        shared_budget.abort_all()
                        for pending in futs:
                            if pending not in cancelled_futs and pending.cancel():
                                cancelled_futs.add(pending)
        if auth_exc is not None:
            raise auth_exc

        for idx in range(1, len(selected_items) + 1):
            row, tagged_files, item_bytes, combined_warnings = outcomes_by_idx[idx]
            item_results.append(row)
            if row.get("status") == "ok":
                ok_count += 1
                cumulative_bytes += item_bytes
                all_files.extend(tagged_files)
                for wm in combined_warnings:
                    if wm and wm not in merged_warnings:
                        merged_warnings.append(wm)
            else:
                error_count += 1

        if ok_count == 0:
            first_err = next((r.get("error") for r in item_results if isinstance(r.get("error"), dict)), {})
            raise DownloadError(
                f"All {len(selected_items)} requested items failed to download (first error: {first_err.get('message') or 'unknown'})",
                code=str(first_err.get("code") or "DOWNLOAD_ERROR"),
                category=str(first_err.get("category") or "upstream_error"),
                retryable=bool(first_err.get("retryable")),
                next_step=first_err.get("next_step") or "Inspect per-item errors or retry individual item_id values.",
            )

        sub_files = []
        if include_subtitles:
            sub_res = extract_subtitles_with_refresh(
                client, share_url, data, lang=subtitle_lang, track_kind=subtitle_kind,
                output_format=subtitle_format, max_bytes=MAX_SUBTITLE_BYTES,
            )
            if sub_res["tracks"]:
                sub_stem = f"{sanitize_filename_stem(str(data.get('platform') or 'media'), 20)}_{sanitize_filename_stem(str(data.get('content_id') or 'batch'), 28)}"
                sub_files = write_subtitle_files(
                    sub_res["tracks"], root, allow_write=True, stem_prefix=sub_stem, overwrite=overwrite,
                )

        batch_status = "ok" if error_count == 0 else "partial"
        batch_result: dict[str, Any] = {
            "status": batch_status,
            "mode": "multi_item",
            "platform": data.get("platform"),
            "content_id": data.get("content_id"),
            "item_id": selected_items[0].get("id") if len(selected_items) == 1 else None,
            "variant_id": item_results[0].get("variant_id") if len(selected_items) == 1 and item_results[0].get("status") == "ok" else None,
            "output_dir": str(root),
            "requested_count": len(selected_items),
            "ok_count": ok_count,
            "error_count": error_count,
            "total_bytes": cumulative_bytes,
            "files": all_files,
            "item_results": item_results,
            "subtitle_files": sub_files,
        }
        if merged_warnings:
            batch_result["warnings"] = merged_warnings
        return batch_result

    # 3. Single-item download mode (existing default behavior + explicit multi-item omission warning)
    item = _select_item(data, item_id)
    resolve_url = item.get("resolve_url")
    if item.get("state") == "deferred":
        if not isinstance(resolve_url, str) or not resolve_url:
            raise DownloadError("Deferred item cannot be downloaded without resolve_url")
        env = client.resolve(resolve_url)
        data = env["data"]
        item = _select_item(data, item.get("id"))
    if item.get("state", "ready") != "ready":
        raise DownloadError(f"Item is not ready (state={item.get('state')})")

    variant, preferred_source_id = _select_variant(item, variant_id)
    stem = _default_stem(data, item)
    resume_key_prefix = "|".join([
        str(data.get("platform") or ""),
        str(data.get("content_id") or ""),
        str(item.get("id") or ""),
        str(variant.get("id") or ""),
        str(filename or ""),
    ])
    files, expired, dl_warnings = _download_variant_files(
        client, variant, preferred_source_id, root, stem,
        explicit_filename=filename, allow_ffmpeg=allow_ffmpeg,
        max_media_bytes=max_media_bytes, subprocess_runner=subprocess_runner, overwrite=overwrite,
        connections=connections, resume=resume, resume_key_prefix=resume_key_prefix,
        hls_engine=hls_engine,
        min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
        item=item, attachments=data.get("attachments") or [],
    )
    if expired:
        env = client.refresh(data, fallback_url=share_url, item_resolve_url=resolve_url)
        data = env["data"]
        item = _select_item(data, item.get("id"))
        variant, preferred_source_id = _select_variant(item, variant_id)
        files, still_expired, dl_warnings = _download_variant_files(
            client, variant, preferred_source_id, root, stem,
            explicit_filename=filename, allow_ffmpeg=allow_ffmpeg,
            max_media_bytes=max_media_bytes, subprocess_runner=subprocess_runner, overwrite=overwrite,
            connections=connections, resume=resume, resume_key_prefix=resume_key_prefix,
            hls_engine=hls_engine,
            min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
            item=item, attachments=data.get("attachments") or [],
        )
        if still_expired or not files:
            raise DownloadError(
                "CDN links remained expired (403/410) after refresh",
                code="MEDIA_URL_EXPIRED",
                category="upstream_blocked",
                retryable=True,
                next_step="Re-run download shortly; if CDN keeps returning 403/410, try the official Chrome MV3 extension.",
            )

    sub_files = []
    if include_subtitles:
        sub_res = extract_subtitles_with_refresh(
            client, share_url, data, item_resolve_url=resolve_url, lang=subtitle_lang,
            track_kind=subtitle_kind, output_format=subtitle_format, max_bytes=MAX_SUBTITLE_BYTES,
        )
        if sub_res["tracks"]:
            sub_files = write_subtitle_files(
                sub_res["tracks"], root, allow_write=True, stem_prefix=stem, overwrite=overwrite,
            )
    result = {
        "platform": data.get("platform"), "content_id": data.get("content_id"),
        "item_id": item.get("id"), "variant_id": variant.get("id"),
        "output_dir": str(root), "files": files, "subtitle_files": sub_files,
    }
    env_warnings = _extract_envelope_warnings_for_item(env, str(item.get("id") or ""), extra_secrets=extra_secrets)
    merged_warnings = []
    for warn_msg in [*env_warnings, *dl_warnings]:
        if warn_msg and warn_msg not in merged_warnings:
            merged_warnings.append(warn_msg)
    if item_id is None and len(raw_items) > 1:
        omitted = len(raw_items) - 1
        result["omitted_item_count"] = omitted
        how_hint = (
            "--all-items (or all_items=true)"
            if len(raw_items) <= MAX_MULTI_ITEM_DOWNLOAD
            else f"--item-ids (up to {MAX_MULTI_ITEM_DOWNLOAD} per call)"
        )
        merged_warnings.append(
            f"Post contains {len(raw_items)} items; downloaded default item '{item.get('id')}' only "
            f"({omitted} more item(s) omitted). Re-run with {how_hint} to save multiple items in one parse."
        )
    if merged_warnings:
        result["warnings"] = merged_warnings
    return result
