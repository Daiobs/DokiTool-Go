"""Ghost-inspired pure-stdlib concurrent chunked HTTP downloader with resume.

Zero third-party dependencies (Python 3.9+ standard library only).
Preserves 100% of dokitool-agent's security invariants:
- Every probe and Range request flows through SafeHTTPFetcher (zero Cookie,
  anti-SSRF, per-hop DNS IP pinning, no HTTPS->HTTP downgrade, standard ports,
  narrow Bilibili/TikTok Referer).
- Pre-allocated offset writes use os.pwrite on a jailed O_NOFOLLOW 0600 file.
- Dynamic work-stealing splits the largest remaining active range when a worker
  finishes early, minimizing straggler tail latency.
- Optional .record.json resume sidecar stores ONLY non-secret integrity metadata
  (total_size, etag, last_modified, ext, completed_ranges) — never signed URLs,
  query strings, or Bearer tokens.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import threading
import time
from typing import Any, Mapping

from http_transport import SafeHTTPFetcher, _lower_headers, _stream_bounded
from security import (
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

_CONTENT_RANGE_RE = re.compile(r"^bytes\s+(\d+)-(\d+)/(\d+|\*)$", re.IGNORECASE)


class ChunkedDownloadExpiredError(RuntimeError):
    """Raised when a CDN returns 403/410 mid-transfer so the caller can refresh once."""


class ChunkedDownloadFallback(RuntimeError):
    """Internal signal to fall back seamlessly to single-stream download."""


@dataclass
class _RangeTask:
    start: int
    end: int
    cursor: int
    active: bool = False
    done: bool = False

    @property
    def remaining(self) -> int:
        return max(0, self.end - self.cursor + 1)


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


def _pwrite_all(fd: int, data: bytes, offset: int) -> None:
    view = memoryview(data)
    written = 0
    total = len(view)
    while written < total:
        n = os.pwrite(fd, view[written:], offset + written)
        if n <= 0:
            raise IOError("Short pwrite returned 0 bytes")
        written += n


def _is_strong_etag(etag: str) -> bool:
    val = (etag or "").strip()
    return bool(val) and not val.startswith("W/")


def _validators_compatible(
    saved_etag: str, saved_lm: str, current_etag: str, current_lm: str
) -> bool:
    """Require ETag match when available, or Last-Modified match if no ETag exists."""
    s_etag = (saved_etag or "").strip()
    c_etag = (current_etag or "").strip()
    s_lm = (saved_lm or "").strip()
    c_lm = (current_lm or "").strip()
    if s_etag or c_etag:
        return bool(s_etag and c_etag and s_etag == c_etag)
    if s_lm or c_lm:
        return bool(s_lm and c_lm and s_lm == c_lm)
    return False


def build_resume_paths(output_dir: Path, stem: str, resume_key: str) -> tuple[Path, Path]:
    """Return jailed deterministic (.part, .record.json) paths for opt-in resume."""
    safe_stem = sanitize_filename_stem(stem, 40)
    digest = hashlib.sha256(resume_key.encode("utf-8")).hexdigest()[:12]
    part_path = resolve_jailed_path(output_dir, f".{safe_stem}.{digest}.part", allow_subdirs=False)
    rec_path = resolve_jailed_path(output_dir, f".{safe_stem}.{digest}.record.json", allow_subdirs=False)
    return part_path, rec_path


def _load_resume_record(rec_path: Path, part_path: Path) -> dict[str, Any] | None:
    if not rec_path.exists() or rec_path.is_symlink() or not rec_path.is_file():
        return None
    if not part_path.exists() or part_path.is_symlink() or not part_path.is_file():
        return None
    try:
        raw = rec_path.read_bytes()
        if len(raw) > MAX_RECORD_BYTES:
            return None
        doc = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(doc, dict) or doc.get("version") != RECORD_VERSION:
        return None
    total_size = doc.get("total_size")
    if type(total_size) is not int or total_size <= 0 or total_size > MAX_MEDIA_BYTES:
        return None
    try:
        st = os.lstat(part_path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size != total_size:
        return None
    completed = _normalize_intervals(doc.get("completed_ranges") or [], total_size)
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
) -> None:
    payload = {
        "version": RECORD_VERSION,
        "total_size": total_size,
        "etag": etag,
        "last_modified": last_modified,
        "completed_ranges": _normalize_intervals(completed, total_size),
    }
    raw = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
    if len(raw) > MAX_RECORD_BYTES:
        return
    tmp_name = f".{rec_path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    tmp_path = resolve_jailed_path(output_dir, tmp_name, allow_subdirs=False)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(tmp_path, flags, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw)
            handle.flush()
        os.replace(tmp_path, rec_path)
    except OSError:
        if tmp_path.exists() and not tmp_path.is_symlink():
            try:
                tmp_path.unlink()
            except OSError:
                pass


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
            tasks.append(_RangeTask(start=s, end=e, cursor=s))
        return tasks
    chunk_size = max(min_split_bytes, (total_missing + target_chunks - 1) // target_chunks)
    for s, e in missing:
        pos = s
        while pos <= e:
            seg_end = min(e, pos + chunk_size - 1)
            tasks.append(_RangeTask(start=pos, end=seg_end, cursor=pos))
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
    headers: Mapping[str, str] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
) -> tuple[int, dict[str, str], str, dict[str, Any]]:
    """Download URL to jailed part_path using concurrent Range pwrite when supported.

    Falls back seamlessly to single-stream download when:
    - connections <= 1;
    - the server ignores Range and returns 200 OK (streams that already-open 200 response
      directly with zero extra round-trip!);
    - total size < min_chunked_bytes or unknown;
    - server returns 416 Range Not Satisfiable.

    Returns (bytes_written, response_headers, final_url, transfer_stats).
    """
    safe_part = resolve_jailed_path(output_dir, part_path.name, allow_subdirs=False)
    safe_rec = (
        resolve_jailed_path(output_dir, record_path.name, allow_subdirs=False)
        if (resume and record_path is not None)
        else None
    )
    clamped_conns = max(1, min(MAX_CONNECTIONS, int(connections)))
    req_timeout = fetcher.timeout if timeout is None else timeout

    if clamped_conns <= 1 and not resume:
        written, hdrs, final_url = fetcher.download_to_file(
            url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
            timeout=req_timeout, deadline=deadline,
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
            written, hdrs, final_url = fetcher.download_to_file(
                url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
                timeout=req_timeout, deadline=deadline,
            )
            return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}
        raise

    probe_status = int(getattr(resp, "status", 200))
    probe_hdrs = _lower_headers(getattr(resp, "headers", None))

    # Server ignored Range and started sending the full 200 body: consume directly (zero waste!).
    if probe_status == 200:
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(safe_part, flags, 0o600)
            with os.fdopen(fd, "wb") as handle:
                written, hdrs = _stream_bounded(
                    resp, max_bytes, handle.write, check_complete=True,
                    deadline=deadline, req_timeout=req_timeout,
                )
                handle.flush()
            return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}
        except Exception:
            if not resume and safe_part.exists() and not safe_part.is_symlink():
                safe_part.unlink()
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
        written, hdrs, final_url = fetcher.download_to_file(
            url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
            timeout=req_timeout, deadline=deadline,
        )
        return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}

    total_size = cr[2]
    if total_size > max_bytes:
        raise SizeLimitExceededError(f"Response Content-Range total exceeds {max_bytes} byte limit")

    if total_size < min_chunked_bytes and not resume:
        written, hdrs, final_url = fetcher.download_to_file(
            url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
            timeout=req_timeout, deadline=deadline,
        )
        return written, hdrs, final_url, {"mode": "stream", "connections": 1, "resumed_bytes": 0}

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

    open_flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    if not reusing_part:
        open_flags |= os.O_TRUNC
    fd = os.open(safe_part, open_flags, 0o600)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SecurityError("Refusing to write chunked download into non-regular file")
        if not reusing_part:
            os.ftruncate(fd, total_size)
            if len(first_byte) == 1 and cr[1] == 0:
                _pwrite_all(fd, first_byte, 0)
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
        cancel_event = threading.Event()
        fatal_error: list[BaseException] = []
        splits_done = 0
        last_record_flush = time.monotonic()

        def _snapshot_completed_locked() -> list[list[int]]:
            intervals = [list(iv) for iv in completed_intervals]
            for t in tasks:
                if t.cursor > t.start:
                    intervals.append([t.start, t.cursor - 1])
            return _normalize_intervals(intervals, total_size)

        def _maybe_flush_record(force: bool = False) -> None:
            nonlocal last_record_flush
            if safe_rec is None:
                return
            now = time.monotonic()
            if not force and (now - last_record_flush) < 0.5:
                return
            with lock:
                snap = _snapshot_completed_locked()
                last_record_flush = now
            _save_resume_record(
                safe_rec, output_dir,
                total_size=total_size, etag=etag, last_modified=last_modified,
                completed=snap,
            )

        def _claim_or_steal_task() -> _RangeTask | None:
            nonlocal splits_done
            with lock:
                if cancel_event.is_set():
                    return None
                for t in tasks:
                    if not t.done and not t.active:
                        t.active = True
                        return t
                # Ghost-style dynamic work stealing: split largest active remaining tail
                best: _RangeTask | None = None
                best_rem = 0
                for t in tasks:
                    if t.active and not t.done:
                        rem = t.remaining
                        if rem >= 2 * eff_min_split and rem > best_rem:
                            best = t
                            best_rem = rem
                if best is not None:
                    mid = best.cursor + (best.end - best.cursor) // 2
                    stolen = _RangeTask(start=mid + 1, end=best.end, cursor=mid + 1, active=True)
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
                            cur = task.cursor
                            end = task.end
                        if cur > end:
                            with lock:
                                task.done = True
                                task.active = False
                            break
                        range_requests += 1
                        if range_requests > 2048:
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
                            r_etag = r_hdrs.get("etag", "").strip()
                            if _is_strong_etag(etag) and _is_strong_etag(r_etag) and r_etag != etag:
                                raise IOError("Remote ETag changed during chunked transfer")

                            while not cancel_event.is_set():
                                if deadline is not None and time.monotonic() >= deadline:
                                    raise TimeoutError("Chunked download exceeded total time budget")
                                with lock:
                                    write_off = task.cursor
                                    cur_end = task.end
                                if write_off > cur_end:
                                    break
                                want = min(STREAM_CHUNK_BYTES, cur_end - write_off + 1)
                                data = r.read(want)
                                if not data:
                                    break
                                with lock:
                                    # Re-check task.end after socket read in case another worker stole tail!
                                    cur_end = task.end
                                    if write_off > cur_end:
                                        break
                                    allowed = min(len(data), cur_end - write_off + 1)
                                    task.cursor = write_off + allowed
                                _pwrite_all(fd, data[:allowed], write_off)
                                _maybe_flush_record(False)
                        finally:
                            r.close()

                        with lock:
                            made_progress = task.cursor > cur
                            finished = task.cursor > task.end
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
        # Use up to clamped_conns workers so idle workers can work-steal active ranges!
        pool_size = clamped_conns if total_size >= 2 * eff_min_split else worker_count
        with ThreadPoolExecutor(max_workers=pool_size) as pool:
            futs = [pool.submit(_worker) for _ in range(pool_size)]
            for fut in futs:
                fut.result()

        _maybe_flush_record(True)

        if fatal_error:
            err = fatal_error[0]
            if isinstance(err, ChunkedDownloadFallback):
                os.close(fd)
                fd = -1
                if not resume and safe_part.exists() and not safe_part.is_symlink():
                    safe_part.unlink()
                written, hdrs, s_final = fetcher.download_to_file(
                    url, safe_part, output_dir, max_bytes=max_bytes, headers=headers,
                    timeout=req_timeout, deadline=deadline,
                )
                return written, hdrs, s_final, {"mode": "stream", "connections": 1, "resumed_bytes": 0}
            raise err

        with lock:
            final_completed = _snapshot_completed_locked()
        if _compute_missing_intervals(final_completed, total_size):
            raise IOError("Chunked transfer ended with incomplete byte ranges")

        os.fsync(fd)
        return total_size, probe_hdrs, final_url, {
            "mode": "chunked",
            "connections": pool_size,
            "resumed_bytes": resumed_bytes,
            "splits": splits_done,
        }
    except Exception:
        if not resume and safe_part.exists() and not safe_part.is_symlink():
            try:
                safe_part.unlink()
            except OSError:
                pass
        raise
    finally:
        if fd >= 0:
            os.close(fd)
