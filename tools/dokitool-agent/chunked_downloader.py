"""Ghost-inspired pure-stdlib concurrent chunked HTTP downloader with resume.

Zero third-party dependencies (Python 3.9+ standard library only).
Preserves 100% of dokitool-agent's security invariants:
- Every probe and Range request flows through SafeHTTPFetcher (zero Cookie,
  anti-SSRF, per-hop DNS IP pinning, no HTTPS->HTTP downgrade, standard ports,
  narrow Bilibili/TikTok Referer).
- Pre-allocated offset writes use os.pwrite (with lock-serialized lseek+write
  fallback on non-POSIX platforms) on a jailed O_NOFOLLOW 0600 file.
- Dynamic work-stealing splits only the unreserved tail of the largest active
  range; committed progress advances ONLY AFTER pwrite succeeds so .record.json
  never marks unwritten bytes as completed.
- Optional .record.json resume sidecar stores ONLY non-secret integrity metadata
  (total_size, etag, last_modified, completed_ranges) — never signed URLs,
  query strings, or Bearer tokens.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import threading
import time
from typing import Any, Callable, Mapping
import urllib.parse

if __package__:
    from .file_lock import acquire_path_lock
    from .http_transport import (
        SafeHTTPFetcher,
        _lower_headers,
        _set_response_socket_timeout,
        _stream_bounded,
    )
    from .security import (
        BudgetYieldError,
        HTTPStatusError,
        MAX_MEDIA_BYTES,
        STREAM_CHUNK_BYTES,
        SecurityError,
        SizeLimitExceededError,
        resolve_jailed_path,
        sanitize_filename_stem,
    )
else:
    from file_lock import acquire_path_lock
    from http_transport import (
        SafeHTTPFetcher,
        _lower_headers,
        _set_response_socket_timeout,
        _stream_bounded,
    )
    from security import (
        BudgetYieldError,
        HTTPStatusError,
        MAX_MEDIA_BYTES,
        STREAM_CHUNK_BYTES,
        SecurityError,
        SizeLimitExceededError,
        resolve_jailed_path,
        sanitize_filename_stem,
    )

DEFAULT_CONNECTIONS = 4
MAX_CONNECTIONS = 16
DEFAULT_MIN_CHUNKED_BYTES = 4 * 1024 * 1024
DEFAULT_MIN_SPLIT_BYTES = 512 * 1024
RECORD_VERSION = 1
MAX_RECORD_BYTES = 256 * 1024
MAX_RANGE_ATTEMPTS = 2
MAX_SUBREQUESTS_PER_TASK = 2048

_CONTENT_RANGE_RE = re.compile(r"^bytes\s+(\d+)-(\d+)/(\d+|\*)$", re.IGNORECASE)
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_GOOGLEVIDEO_MET_LEAD_SECONDS = 4.5
_GOOGLEVIDEO_MET_MAX_WAIT_SECONDS = 15.0


def extract_googlevideo_met_seconds(raw_url: str) -> float:
    """Extract the leading `met` epoch timestamp from an https://*.googlevideo.com/videoplayback URL."""
    if not isinstance(raw_url, str) or not raw_url:
        return 0.0
    try:
        parsed = urllib.parse.urlsplit(raw_url)
    except ValueError:
        return 0.0
    if parsed.scheme.lower() != "https":
        return 0.0
    host = (parsed.hostname or "").lower().rstrip(".")
    if not (host.endswith(".googlevideo.com") and len(host) > len(".googlevideo.com")):
        return 0.0
    if parsed.path != "/videoplayback":
        return 0.0
    params = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
    met_vals = params.get("met")
    if not met_vals:
        return 0.0
    first_token = met_vals[0].split(",", 1)[0].strip()
    if not first_token:
        return 0.0
    try:
        met_sec = float(first_token)
    except ValueError:
        return 0.0
    if not math.isfinite(met_sec) or met_sec <= 0:
        return 0.0
    return met_sec


def wait_for_googlevideo_readiness(
    raw_url: str,
    *,
    now_fn: Callable[[], float] | None = None,
    sleep_fn: Callable[[float], Any] | None = None,
    deadline: float | None = None,
) -> float:
    """Wait briefly until a freshly minted googlevideo.com/videoplayback URL clears edge propagation.

    Mirrors the official MV3 extension's readiness window (met + 4.5s, bounded to <= 15s to
    ignore clock skew) and always honors the caller's monotonic deadline.
    Returns the actual seconds slept (0.0 when no wait was needed).
    """
    met_sec = extract_googlevideo_met_seconds(raw_url)
    if met_sec <= 0:
        return 0.0
    wall_now = (now_fn or time.time)()
    wait_s = (met_sec + _GOOGLEVIDEO_MET_LEAD_SECONDS) - wall_now
    if not (0.0 < wait_s <= _GOOGLEVIDEO_MET_MAX_WAIT_SECONDS):
        return 0.0
    if deadline is not None:
        rem = deadline - time.monotonic()
        if rem <= 0:
            raise TimeoutError("Download exceeded total time budget before media edge readiness")
        wait_s = min(wait_s, rem)
    if wait_s > 0:
        (sleep_fn or time.sleep)(wait_s)
        return wait_s
    return 0.0


class ChunkedDownloadExpiredError(RuntimeError):
    """Raised when a CDN returns 403/410 mid-transfer so the caller can refresh once."""


class ChunkedDownloadFallback(RuntimeError):
    """Internal signal to fall back seamlessly to single-stream download."""


@dataclass
class _RangeTask:
    start: int
    end: int
    reserved: int   # next byte offset not yet claimed for an in-flight write
    committed: int  # next byte offset durably written via pwrite
    active: bool = False
    done: bool = False

    @property
    def unreserved_remaining(self) -> int:
        return max(0, self.end - self.reserved + 1)


def parse_content_range(header_val: str) -> tuple[int, int, int | None] | None:
    """Parse HTTP Content-Range header into (start, end_inclusive, total_or_none)."""
    m = _CONTENT_RANGE_RE.match((header_val or "").strip())
    if not m:
        return None
    start = int(m.group(1))
    end = int(m.group(2))
    total = None if m.group(3) == "*" else int(m.group(3))
    if end < start:
        return None
    if total is not None and (total <= 0 or end >= total):
        return None
    return start, end, total


def _normalize_intervals(intervals: list[list[int]], total_size: int) -> list[list[int]]:
    cleaned: list[tuple[int, int]] = []
    for item in intervals:
        if (
            isinstance(item, (list, tuple))
            and len(item) == 2
            and type(item[0]) is int
            and type(item[1]) is int
        ):
            s, e = item[0], item[1]
            if 0 <= s <= e < total_size:
                cleaned.append((s, e))
    if not cleaned:
        return []
    cleaned.sort()
    merged: list[list[int]] = [[cleaned[0][0], cleaned[0][1]]]
    for s, e in cleaned[1:]:
        if s <= merged[-1][1] + 1:
            if e > merged[-1][1]:
                merged[-1][1] = e
        else:
            merged.append([s, e])
    return merged


def _compute_missing_intervals(completed: list[list[int]], total_size: int) -> list[tuple[int, int]]:
    if total_size <= 0:
        return []
    merged = _normalize_intervals(completed, total_size)
    missing: list[tuple[int, int]] = []
    pos = 0
    for s, e in merged:
        if pos < s:
            missing.append((pos, s - 1))
        pos = e + 1
    if pos < total_size:
        missing.append((pos, total_size - 1))
    return missing


def _pwrite_all(fd: int, data: bytes, offset: int, seek_lock: threading.Lock | None = None) -> None:
    """Write all bytes at offset without perturbing shared file offset (POSIX pwrite or locked fallback)."""
    view = memoryview(data)
    written = 0
    total = len(view)
    if hasattr(os, "pwrite"):
        while written < total:
            n = os.pwrite(fd, view[written:], offset + written)
            if n <= 0:
                raise IOError("Short pwrite returned 0 bytes")
            written += n
        return
    if seek_lock is None:
        raise RuntimeError("seek_lock required when os.pwrite is unavailable")
    with seek_lock:
        os.lseek(fd, offset, os.SEEK_SET)
        while written < total:
            n = os.write(fd, view[written:])
            if n <= 0:
                raise IOError("Short write returned 0 bytes")
            written += n


def _is_strong_etag(etag: str) -> bool:
    val = (etag or "").strip()
    return bool(val) and not val.startswith("W/") and not val.startswith("w/")


def _validators_compatible(
    saved_etag: str, saved_lm: str, current_etag: str, current_lm: str
) -> bool:
    """Require strong ETag match (RFC 9110 §8.8.3/§13.1.5), or Last-Modified when no ETag exists."""
    s_etag = (saved_etag or "").strip()
    c_etag = (current_etag or "").strip()
    s_lm = (saved_lm or "").strip()
    c_lm = (current_lm or "").strip()
    if s_etag or c_etag:
        return bool(_is_strong_etag(s_etag) and _is_strong_etag(c_etag) and s_etag == c_etag)
    if s_lm or c_lm:
        return bool(s_lm and c_lm and s_lm == c_lm)
    return False


def _unlink_regular_quiet(path: Path | None) -> None:
    if path is None:
        return
    try:
        if path.exists() and not path.is_symlink():
            path.unlink()
    except OSError:
        pass


def build_resume_paths(output_dir: Path, stem: str, resume_key: str) -> tuple[Path, Path]:
    """Return jailed deterministic (.part, .record.json) paths for opt-in resume."""
    safe_stem = sanitize_filename_stem(stem, 40)
    digest = hashlib.sha256(resume_key.encode("utf-8")).hexdigest()[:12]
    part_path = resolve_jailed_path(output_dir, f".{safe_stem}.{digest}.part", allow_subdirs=False)
    rec_path = resolve_jailed_path(output_dir, f".{safe_stem}.{digest}.record.json", allow_subdirs=False)
    return part_path, rec_path


def resume_lock_key(part_path: Path) -> str:
    """Return the canonical lock key guarding a deterministic .part/.record.json pair."""
    return f"resume-part:{part_path.name}"


def _hash_completed_ranges(
    fd: int, completed: list[list[int]], seek_lock: threading.Lock | None = None
) -> str:
    """Compute SHA-256 over the committed byte intervals of an open .part descriptor."""
    hasher = hashlib.sha256()
    for start, end in completed:
        pos = start
        remaining = end - start + 1
        while remaining > 0:
            want = min(STREAM_CHUNK_BYTES, remaining)
            pread_fn = getattr(os, "pread", None)
            if callable(pread_fn):
                chunk = pread_fn(fd, want, pos)
            else:
                if seek_lock is None:
                    raise RuntimeError("seek_lock required when os.pread is unavailable")
                with seek_lock:
                    os.lseek(fd, pos, os.SEEK_SET)
                    chunk = os.read(fd, want)
            if not chunk:
                raise IOError("Unexpected EOF while hashing completed resume ranges")
            hasher.update(chunk)
            pos += len(chunk)
            remaining -= len(chunk)
    return hasher.hexdigest()


def _load_resume_record(rec_path: Path, part_path: Path) -> dict[str, Any] | None:
    """Safely load .record.json via O_NOFOLLOW + fstat bounded read (zero symlink TOCTOU or OOM)."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        rfd = os.open(rec_path, flags)
    except OSError:
        return None
    try:
        rst = os.fstat(rfd)
        if not stat.S_ISREG(rst.st_mode) or rst.st_size <= 0 or rst.st_size > MAX_RECORD_BYTES:
            return None
        with os.fdopen(rfd, "rb") as handle:
            rfd = -1
            raw = handle.read(MAX_RECORD_BYTES + 1)
    except OSError:
        return None
    finally:
        if rfd >= 0:
            os.close(rfd)

    if len(raw) > MAX_RECORD_BYTES:
        return None
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(doc, dict) or doc.get("version") != RECORD_VERSION:
        return None
    total_size = doc.get("total_size")
    if type(total_size) is not int or total_size <= 0 or total_size > MAX_MEDIA_BYTES:
        return None
    completed = _normalize_intervals(doc.get("completed_ranges") or [], total_size)

    raw_digest = doc.get("ranges_sha256")
    if not isinstance(raw_digest, str) or not _SHA256_HEX_RE.match(raw_digest):
        return None

    try:
        pfd = os.open(part_path, flags)
    except OSError:
        return None
    try:
        pst = os.fstat(pfd)
        if not stat.S_ISREG(pst.st_mode) or pst.st_size != total_size:
            return None
        try:
            actual_digest = _hash_completed_ranges(pfd, completed, threading.Lock())
        except OSError:
            return None
        if not hmac.compare_digest(actual_digest, raw_digest):
            return None
    except OSError:
        return None
    finally:
        os.close(pfd)

    return {
        "version": RECORD_VERSION,
        "total_size": total_size,
        "etag": str(doc.get("etag") or ""),
        "last_modified": str(doc.get("last_modified") or ""),
        "completed_ranges": completed,
    }


def _save_resume_record(
    rec_path: Path, output_dir: Path, *,
    total_size: int, etag: str, last_modified: str, completed: list[list[int]],
    ranges_sha256: str,
) -> None:
    if not _SHA256_HEX_RE.match(ranges_sha256):
        return
    payload: dict[str, Any] = {
        "version": RECORD_VERSION,
        "total_size": total_size,
        "etag": etag,
        "last_modified": last_modified,
        "completed_ranges": _normalize_intervals(completed, total_size),
        "ranges_sha256": ranges_sha256,
    }
    raw = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
    if len(raw) > MAX_RECORD_BYTES:
        return
    tmp_name = f".{rec_path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    tmp_path = resolve_jailed_path(output_dir, tmp_name, allow_subdirs=False)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(tmp_path, flags, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, rec_path)
    except OSError:
        _unlink_regular_quiet(tmp_path)


def _build_initial_tasks(
    missing: list[tuple[int, int]], connections: int, min_split_bytes: int
) -> list[_RangeTask]:
    tasks: list[_RangeTask] = []
    if not missing:
        return tasks
    total_missing = sum(e - s + 1 for s, e in missing)
    target_chunks = max(1, min(connections, total_missing // max(1, min_split_bytes)))
    if target_chunks <= len(missing):
        for s, e in missing:
            tasks.append(_RangeTask(start=s, end=e, reserved=s, committed=s))
        return tasks
    chunk_size = max(min_split_bytes, (total_missing + target_chunks - 1) // target_chunks)
    for s, e in missing:
        pos = s
        while pos <= e:
            seg_end = min(e, pos + chunk_size - 1)
            tasks.append(_RangeTask(start=pos, end=seg_end, reserved=pos, committed=pos))
            pos = seg_end + 1
    return tasks


def download_url_chunked_or_stream(
    fetcher: SafeHTTPFetcher,
    url: str,
    part_path: Path,
    output_dir: Path,
    *,
    connections: int = DEFAULT_CONNECTIONS,
    max_bytes: int = MAX_MEDIA_BYTES,
    min_chunked_bytes: int = DEFAULT_MIN_CHUNKED_BYTES,
    min_split_bytes: int = DEFAULT_MIN_SPLIT_BYTES,
    resume: bool = False,
    record_path: Path | None = None,
    keep_completed_record: bool = False,
    known_size_bytes: int | None = None,
    headers: Mapping[str, str] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
    byte_budget: Any | None = None,
    _resume_lock_held: bool = False,
) -> tuple[int, dict[str, str], str, dict[str, Any]]:
    """Download URL to jailed part_path using concurrent Range pwrite when supported."""
    safe_part = resolve_jailed_path(output_dir, part_path.name, allow_subdirs=False)
    safe_rec = (
        resolve_jailed_path(output_dir, record_path.name, allow_subdirs=False)
        if (resume and record_path is not None)
        else None
    )
    if safe_rec is not None and not _resume_lock_held:
        with acquire_path_lock(output_dir, resume_lock_key(safe_part)):
            return _download_url_chunked_or_stream_locked(
                fetcher, url, safe_part, safe_rec, output_dir,
                connections=connections, max_bytes=max_bytes,
                min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
                resume=resume, keep_completed_record=keep_completed_record,
                known_size_bytes=known_size_bytes, headers=headers,
                timeout=timeout, deadline=deadline, byte_budget=byte_budget,
            )
    return _download_url_chunked_or_stream_locked(
        fetcher, url, safe_part, safe_rec, output_dir,
        connections=connections, max_bytes=max_bytes,
        min_chunked_bytes=min_chunked_bytes, min_split_bytes=min_split_bytes,
        resume=resume, keep_completed_record=keep_completed_record,
        known_size_bytes=known_size_bytes, headers=headers,
        timeout=timeout, deadline=deadline, byte_budget=byte_budget,
    )


def _download_url_chunked_or_stream_locked(
    fetcher: SafeHTTPFetcher,
    url: str,
    safe_part: Path,
    safe_rec: Path | None,
    output_dir: Path,
    *,
    connections: int = DEFAULT_CONNECTIONS,
    max_bytes: int = MAX_MEDIA_BYTES,
    min_chunked_bytes: int = DEFAULT_MIN_CHUNKED_BYTES,
    min_split_bytes: int = DEFAULT_MIN_SPLIT_BYTES,
    resume: bool = False,
    keep_completed_record: bool = False,
    known_size_bytes: int | None = None,
    headers: Mapping[str, str] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
    byte_budget: Any | None = None,
) -> tuple[int, dict[str, str], str, dict[str, Any]]:
    clamped_conns = max(1, min(MAX_CONNECTIONS, int(connections)))
    req_timeout = fetcher.timeout if timeout is None else timeout
    wait_for_googlevideo_readiness(url, deadline=deadline)

    if safe_rec is not None:
        # No-clobber publication links the final name before unlinking the
        # part. A killed publisher can leave both names on the same inode.
        # Detach under the resume lock before *any* stream or range write.
        try:
            part_stat = safe_part.lstat()
        except FileNotFoundError:
            pass
        else:
            if stat.S_ISREG(part_stat.st_mode) and part_stat.st_nlink > 1:
                safe_part.unlink()  # Fail closed if the alias cannot be removed.
                _unlink_regular_quiet(safe_rec)

    if not resume and (
        clamped_conns <= 1
        or (
            type(known_size_bytes) is int
            and 0 < known_size_bytes < min_chunked_bytes
        )
    ):
        written, hdrs, final_url = fetcher.download_to_file(
            url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
            timeout=req_timeout, deadline=deadline, byte_budget=byte_budget,
        )
        return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}

    # Probe via 1-byte GET Range: bytes=0-0 (works even on CDNs blocking HEAD).
    probe_headers = dict(headers or {})
    probe_headers["Range"] = "bytes=0-0"
    try:
        resp, final_url = fetcher.open_url(
            url, headers=probe_headers, allow_loopback=False, allow_redirects=True,
            media_mode=True, timeout=req_timeout, deadline=deadline,
        )
    except HTTPStatusError as exc:
        if exc.status == 416:
            _unlink_regular_quiet(safe_rec)
            written, hdrs, final_url = fetcher.download_to_file(
                url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
                timeout=req_timeout, deadline=deadline, byte_budget=byte_budget,
            )
            return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}
        raise

    probe_status = int(getattr(resp, "status", 200))
    probe_hdrs = _lower_headers(getattr(resp, "headers", None))

    # Server ignored Range and started sending the full 200 body: consume directly (zero waste!).
    if probe_status == 200:
        _unlink_regular_quiet(safe_rec)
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
            return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}
        except BaseException:
            # Non-Range 200 streams cannot be resumed; always remove partial file BEFORE releasing budget.
            _unlink_regular_quiet(safe_part)
            if byte_budget is not None and reserved_box[0] > 0:
                byte_budget.release(reserved_box[0])
                reserved_box[0] = 0
            raise
        finally:
            resp.close()

    # Handle 206 Partial Content probe
    try:
        first_byte = resp.read(2) if probe_status == 206 else b""
    finally:
        resp.close()

    cr = parse_content_range(probe_hdrs.get("content-range", "")) if probe_status == 206 else None
    if cr is None or cr[0] != 0 or cr[2] is None:
        _unlink_regular_quiet(safe_rec)
        written, hdrs, final_url = fetcher.download_to_file(
            url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
            timeout=req_timeout, deadline=deadline, byte_budget=byte_budget,
        )
        return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}

    total_size = cr[2]
    if total_size > max_bytes:
        raise SizeLimitExceededError(f"Response Content-Range total exceeds {max_bytes} byte limit")

    if total_size < min_chunked_bytes and not resume:
        written, hdrs, final_url = fetcher.download_to_file(
            final_url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
            timeout=req_timeout, deadline=deadline, byte_budget=byte_budget,
        )
        return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}

    chunked_reserved = 0
    if byte_budget is not None:
        byte_budget.reserve(total_size)
        chunked_reserved = total_size

    etag = probe_hdrs.get("etag", "").strip()
    last_modified = probe_hdrs.get("last-modified", "").strip()

    # Check whether we can resume an existing .part + .record.json
    completed_intervals: list[list[int]] = []
    resumed_bytes = 0
    reusing_part = False
    if safe_rec is not None:
        rec = _load_resume_record(safe_rec, safe_part)
        if (
            rec is not None
            and rec["total_size"] == total_size
            and _validators_compatible(rec["etag"], rec["last_modified"], etag, last_modified)
        ):
            completed_intervals = rec["completed_ranges"]
            resumed_bytes = sum(e - s + 1 for s, e in completed_intervals)
            reusing_part = True

    if not reusing_part:
        # Remove any stale/incompatible .record.json BEFORE truncating safe_part.
        _unlink_regular_quiet(safe_rec)

    open_flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    if not reusing_part:
        open_flags |= os.O_TRUNC
    fd = os.open(safe_part, open_flags, 0o600)
    seek_lock = threading.Lock()
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SecurityError("Refusing to write chunked download into non-regular file")
        if not reusing_part:
            os.ftruncate(fd, total_size)
            if len(first_byte) == 1 and cr[1] == 0:
                _pwrite_all(fd, first_byte, 0, seek_lock)
                completed_intervals = [[0, 0]]

        missing = _compute_missing_intervals(completed_intervals, total_size)
        if not missing:
            os.fsync(fd)
            return total_size, probe_hdrs, final_url, {
                "mode": "chunked",
                "connections": clamped_conns,
                "resumed_bytes": resumed_bytes,
                "splits": 0,
            }

        eff_min_split = max(1, min(min_split_bytes, max(1, total_size // 4)))
        tasks = _build_initial_tasks(missing, clamped_conns, eff_min_split)
        lock = threading.Lock()
        record_lock = threading.Lock()
        cancel_event = threading.Event()
        fatal_error: list[BaseException] = []
        splits_done = 0
        last_record_flush = time.monotonic()

        def _snapshot_completed_locked() -> list[list[int]]:
            intervals = [list(iv) for iv in completed_intervals]
            for t in tasks:
                if t.committed > t.start:
                    intervals.append([t.start, t.committed - 1])
            return _normalize_intervals(intervals, total_size)

        def _maybe_flush_record(force: bool = False) -> None:
            nonlocal last_record_flush
            if safe_rec is None:
                return
            if not force and (time.monotonic() - last_record_flush) < 2.0:
                return
            acquired = record_lock.acquire(blocking=force)
            if not acquired:
                return
            try:
                with lock:
                    now = time.monotonic()
                    snap = _snapshot_completed_locked()
                    if not force:
                        committed_bytes = sum(e - s + 1 for s, e in snap)
                        min_interval = max(2.0, committed_bytes / (64 * 1024 * 1024))
                        if (now - last_record_flush) < min_interval:
                            return
                    last_record_flush = now
                try:
                    os.fsync(fd)
                    digest = _hash_completed_ranges(fd, snap, seek_lock)
                except OSError:
                    return
                _save_resume_record(
                    safe_rec, output_dir,
                    total_size=total_size, etag=etag, last_modified=last_modified,
                    completed=snap, ranges_sha256=digest,
                )
            finally:
                record_lock.release()

        def _claim_or_steal_task() -> _RangeTask | None:
            nonlocal splits_done
            with lock:
                if cancel_event.is_set():
                    return None
                for t in tasks:
                    if not t.done and not t.active:
                        t.active = True
                        return t
                # Ghost-style dynamic work stealing: split ONLY unreserved tail of largest active task
                best: _RangeTask | None = None
                best_rem = 0
                for t in tasks:
                    if t.active and not t.done:
                        rem = t.unreserved_remaining
                        if rem >= 2 * eff_min_split and rem > best_rem:
                            best = t
                            best_rem = rem
                if best is not None:
                    mid = best.reserved + (best.end - best.reserved) // 2
                    stolen = _RangeTask(
                        start=mid + 1, end=best.end, reserved=mid + 1, committed=mid + 1, active=True
                    )
                    best.end = mid
                    tasks.append(stolen)
                    splits_done += 1
                    return stolen
                return None

        def _record_fatal(exc: BaseException) -> None:
            with lock:
                if not fatal_error:
                    fatal_error.append(exc)
                cancel_event.set()

        def _worker() -> None:
            while not cancel_event.is_set():
                task = _claim_or_steal_task()
                if task is None:
                    return
                try:
                    stalled_attempts = 0
                    range_requests = 0
                    while not cancel_event.is_set():
                        if deadline is not None and time.monotonic() >= deadline:
                            raise TimeoutError("Chunked download exceeded total time budget")
                        with lock:
                            cur = task.committed
                            end = task.end
                            task.reserved = cur
                        if cur > end:
                            with lock:
                                task.done = True
                                task.active = False
                            break
                        range_requests += 1
                        if range_requests > MAX_SUBREQUESTS_PER_TASK:
                            raise IOError("Exceeded maximum Range sub-requests for chunk task")
                        rng_hdrs = dict(headers or {})
                        rng_hdrs["Range"] = f"bytes={cur}-{end}"
                        try:
                            r, _ = fetcher.open_url(
                                final_url, headers=rng_hdrs, allow_loopback=False,
                                allow_redirects=True, media_mode=True,
                                timeout=req_timeout, deadline=deadline,
                            )
                        except HTTPStatusError as exc:
                            if exc.status in (403, 410):
                                raise ChunkedDownloadExpiredError(str(exc)) from exc
                            stalled_attempts += 1
                            if stalled_attempts < MAX_RANGE_ATTEMPTS and exc.status in (500, 502, 503, 504):
                                continue
                            raise
                        try:
                            r_status = int(getattr(r, "status", 200))
                            r_hdrs = _lower_headers(getattr(r, "headers", None))
                            if r_status != 206:
                                raise ChunkedDownloadFallback(f"Expected HTTP 206 for Range, got {r_status}")
                            rcr = parse_content_range(r_hdrs.get("content-range", ""))
                            if rcr is None or rcr[0] != cur or rcr[2] != total_size:
                                raise ChunkedDownloadFallback("Mismatched Content-Range on 206 response")
                            resp_end = rcr[1]
                            r_etag = r_hdrs.get("etag", "").strip()
                            if _is_strong_etag(etag) and r_etag and (not _is_strong_etag(r_etag) or r_etag != etag):
                                raise IOError("Remote ETag changed or weakened during chunked transfer")
                            r_lm = r_hdrs.get("last-modified", "").strip()
                            if last_modified and r_lm and r_lm != last_modified:
                                raise IOError("Remote Last-Modified changed during chunked transfer")

                            while not cancel_event.is_set():
                                if byte_budget is not None:
                                    byte_budget.check_preempted()
                                if deadline is not None:
                                    rem = deadline - time.monotonic()
                                    if rem <= 0:
                                        raise TimeoutError("Chunked download exceeded total time budget")
                                    _set_response_socket_timeout(r, min(req_timeout, rem))
                                with lock:
                                    write_off = task.committed
                                    cur_end = min(task.end, resp_end)
                                if write_off > cur_end:
                                    break
                                want = min(STREAM_CHUNK_BYTES, cur_end - write_off + 1)
                                try:
                                    data = r.read(want)
                                except (socket.timeout, TimeoutError) as exc:
                                    raise TimeoutError("Chunked download read timed out") from exc
                                if not data:
                                    break
                                with lock:
                                    # Reserve byte window BEFORE pwrite so work-stealing never overlaps;
                                    # committed advances ONLY AFTER _pwrite_all succeeds.
                                    cur_end = min(task.end, resp_end)
                                    if write_off > cur_end:
                                        break
                                    allowed = min(len(data), cur_end - write_off + 1)
                                    task.reserved = write_off + allowed
                                try:
                                    _pwrite_all(fd, data[:allowed], write_off, seek_lock)
                                except Exception:
                                    with lock:
                                        task.reserved = write_off
                                    raise
                                with lock:
                                    task.committed = write_off + allowed
                                _maybe_flush_record(False)
                        finally:
                            r.close()

                        with lock:
                            made_progress = task.committed > cur
                            finished = task.committed > task.end
                            if finished:
                                task.done = True
                                task.active = False
                        if finished:
                            _maybe_flush_record(False)
                            break
                        if made_progress:
                            stalled_attempts = 0
                            continue
                        stalled_attempts += 1
                        if stalled_attempts >= MAX_RANGE_ATTEMPTS:
                            raise IOError(f"Range bytes={cur}-{end} stalled after {stalled_attempts} attempts")
                except BaseException as exc:
                    with lock:
                        task.active = False
                    _record_fatal(exc)
                    return

        worker_count = max(1, min(clamped_conns, len(tasks) if tasks else 1))
        pool_size = clamped_conns if total_size >= 2 * eff_min_split else worker_count
        with ThreadPoolExecutor(max_workers=pool_size) as pool:
            futs = [pool.submit(_worker) for _ in range(pool_size)]
            for fut in futs:
                fut.result()

        if fatal_error:
            err = fatal_error[0]
            if isinstance(err, ChunkedDownloadFallback):
                os.close(fd)
                fd = -1
                _unlink_regular_quiet(safe_rec)
                _unlink_regular_quiet(safe_part)
                if byte_budget is not None and chunked_reserved > 0:
                    byte_budget.release(chunked_reserved)
                    chunked_reserved = 0
                written, hdrs, s_final = fetcher.download_to_file(
                    url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
                    timeout=req_timeout, deadline=deadline, byte_budget=byte_budget,
                )
                return written, hdrs, s_final, {"mode": "stream", "connections": 1, "resumed_bytes": 0}
            _maybe_flush_record(True)
            raise err

        with lock:
            final_completed = _snapshot_completed_locked()
        if _compute_missing_intervals(final_completed, total_size):
            _maybe_flush_record(True)
            raise IOError("Chunked transfer ended with incomplete byte ranges")

        os.fsync(fd)
        if keep_completed_record:
            _maybe_flush_record(True)
        return total_size, probe_hdrs, final_url, {
            "mode": "chunked",
            "connections": pool_size,
            "resumed_bytes": resumed_bytes,
            "splits": splits_done,
        }
    except BaseException as exc:
        if fd >= 0:
            os.close(fd)
            fd = -1
        if not resume or (isinstance(exc, (SizeLimitExceededError, BudgetYieldError)) and not reusing_part):
            _unlink_regular_quiet(safe_part)
            if isinstance(exc, (SizeLimitExceededError, BudgetYieldError)) and not reusing_part:
                _unlink_regular_quiet(safe_rec)
        if byte_budget is not None and chunked_reserved > 0:
            byte_budget.release(chunked_reserved)
            chunked_reserved = 0
        raise
    finally:
        if fd >= 0:
            os.close(fd)
