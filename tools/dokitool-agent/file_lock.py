"""POSIX cross-process + in-process re-entrant advisory path locking for dokitool-agent.

Zero third-party dependencies (Python 3.9+ standard library only).

Design & security invariants:
- Lock files live strictly inside the caller's already-validated ``output_dir``
  jail via ``resolve_jailed_path`` (never writing outside ``--output-dir``).
- Opened with ``O_CREAT | O_RDWR | O_NOFOLLOW`` (mode ``0o600``) and verified
  via ``stat.S_ISREG`` so pre-planted symlinks or FIFOs fail closed with
  ``SecurityError``.
- On POSIX (Linux / macOS), mutual exclusion across processes uses
  non-blocking ``fcntl.flock(fd, LOCK_EX | LOCK_NB)`` with bounded deadline
  polling combined with the canonical ``fstat(fd) == lstat(lock_path)`` inode
  verification loop and unlink-under-lock cleanup so zero stray ``.lock`` files
  remain in ``output_dir`` on normal exit while never allowing two processes to
  enter the critical section simultaneously or hang indefinitely.
- Lock acquisition timeout defaults to ``DEFAULT_FILE_LOCK_TIMEOUT_SECONDS``
  (30 s) and can be configured via ``DOKITOOL_AGENT_LOCK_TIMEOUT`` (seconds) or
  explicit ``timeout=...`` parameter; exceeding the deadline raises
  ``FileLockTimeoutError`` (subclass of ``TimeoutError``) after rolling back
  any acquired thread lock / refcount / multi-lock guards without unlinking
  another holder's active lock file.
- Abnormal termination (``SIGKILL`` / ``os._exit`` / power loss): the POSIX
  kernel automatically releases ``flock`` when the process's file descriptors
  close. An orphaned 0-byte ``.dokitool.<hash>.lock`` file may remain on disk
  until the next process acquires the same lock key, which reuses and unlinks
  it cleanly on normal exit (no deadlock). Advisory locks guarantee mutual
  exclusion of active writers and lock recovery, not transactional atomicity
  across multi-step filesystem renames interrupted by ``SIGKILL`` (e.g., an
  interrupted ``media_bundle --overwrite`` backup swap may leave a backup
  directory for manual inspection/cleanup).
- In-process concurrency uses a reference-counted per-key ``threading.RLock``
  plus per-thread depth tracking so nested acquisitions of the same lock key in
  one thread are re-entrant without self-deadlock and long-lived MCP processes
  never leak lock-table entries.
- Non-POSIX / Windows platforms (where ``fcntl`` is absent) import cleanly and
  retain **in-process thread serialization only** — they do **not** provide
  cross-process mutual exclusion across separate OS processes on Windows.
"""
from __future__ import annotations

import errno
import hashlib
import math
import os
from pathlib import Path
import stat
import threading
import time
from typing import Any, Sequence

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

if __package__:
    from .security import SecurityError, resolve_jailed_path
else:
    from security import SecurityError, resolve_jailed_path

_TABLE_GUARD = threading.Lock()
_LOCK_TABLE: dict[tuple[str, str], tuple[threading.RLock, int]] = {}
_THREAD_STATE = threading.local()

DEFAULT_FILE_LOCK_TIMEOUT_SECONDS = 30.0
MAX_FILE_LOCK_TIMEOUT_SECONDS = 3600.0
ENV_FILE_LOCK_TIMEOUT = "DOKITOOL_AGENT_LOCK_TIMEOUT"
_INITIAL_POLL_INTERVAL_SECONDS = 0.01
_MAX_POLL_INTERVAL_SECONDS = 0.1
_LOCK_CONTENTION_ERRNOS = frozenset({errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES})


class FileLockTimeoutError(TimeoutError):
    """Raised when acquiring an in-process or cross-process output path lock times out."""

    code = "FILE_LOCK_TIMEOUT"
    category = "local_lock_timeout"
    retryable = True

    def __init__(self, lock_name: str, *, timeout_seconds: float, scope: str = "lock") -> None:
        self.lock_name = lock_name
        self.timeout_seconds = float(timeout_seconds)
        self.scope = scope
        self.next_step = (
            "Another concurrent dokitool-agent task is writing the same target path in --output-dir. "
            "Wait for it to finish, choose a distinct --filename/--output-dir, or increase "
            f"{ENV_FILE_LOCK_TIMEOUT} (default {int(DEFAULT_FILE_LOCK_TIMEOUT_SECONDS)}s)."
        )
        super().__init__(
            f"Timed out after {self.timeout_seconds:.2f}s waiting for local {scope} file lock "
            f"({lock_name}); another concurrent writer may still hold it."
        )


def resolve_lock_timeout(timeout: float | None = None) -> float:
    """Resolve and validate the positive finite file lock acquisition timeout (seconds)."""
    if timeout is not None:
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
            raise ValueError("lock timeout must be a positive finite number of seconds")
        val = float(timeout)
        if not math.isfinite(val) or val <= 0 or val > MAX_FILE_LOCK_TIMEOUT_SECONDS:
            raise ValueError(
                f"lock timeout must be a finite number in (0, {int(MAX_FILE_LOCK_TIMEOUT_SECONDS)}]"
            )
        return val
    raw = os.environ.get(ENV_FILE_LOCK_TIMEOUT, "").strip()
    if not raw:
        return DEFAULT_FILE_LOCK_TIMEOUT_SECONDS
    try:
        val = float(raw)
    except ValueError as exc:
        raise ValueError(
            f"{ENV_FILE_LOCK_TIMEOUT} must be a finite number in (0, {int(MAX_FILE_LOCK_TIMEOUT_SECONDS)}]"
        ) from exc
    if not math.isfinite(val) or val <= 0 or val > MAX_FILE_LOCK_TIMEOUT_SECONDS:
        raise ValueError(
            f"{ENV_FILE_LOCK_TIMEOUT} must be a finite number in (0, {int(MAX_FILE_LOCK_TIMEOUT_SECONDS)}]"
        )
    return val


def _lock_filename_for_key(resource_key: str) -> str:
    digest = hashlib.sha256(resource_key.encode("utf-8")).hexdigest()[:16]
    return f".dokitool.{digest}.lock"


def _thread_depths() -> dict[tuple[str, str], int]:
    depths = getattr(_THREAD_STATE, "depths", None)
    if depths is None:
        depths = {}
        _THREAD_STATE.depths = depths
    return depths


def _decrement_thread_lock_refcount(table_key: tuple[str, str], rlock: threading.RLock) -> None:
    with _TABLE_GUARD:
        entry = _LOCK_TABLE.get(table_key)
        if entry is not None:
            cur_lock, refcount = entry
            if cur_lock is rlock:
                if refcount <= 1:
                    del _LOCK_TABLE[table_key]
                else:
                    _LOCK_TABLE[table_key] = (cur_lock, refcount - 1)


def _acquire_thread_lock(
    table_key: tuple[str, str],
    *,
    deadline: float | None = None,
    timeout_seconds: float | None = None,
) -> threading.RLock:
    resolved_timeout = resolve_lock_timeout(timeout_seconds) if deadline is None else (
        float(timeout_seconds) if timeout_seconds is not None else max(0.0, deadline - time.monotonic())
    )
    target_deadline = (time.monotonic() + resolved_timeout) if deadline is None else deadline
    with _TABLE_GUARD:
        entry = _LOCK_TABLE.get(table_key)
        if entry is None:
            rlock = threading.RLock()
            _LOCK_TABLE[table_key] = (rlock, 1)
        else:
            rlock, refcount = entry
            _LOCK_TABLE[table_key] = (rlock, refcount + 1)
    try:
        remaining = target_deadline - time.monotonic()
        if remaining <= 0:
            acquired = rlock.acquire(blocking=False)
        else:
            acquired = rlock.acquire(timeout=remaining)
        if not acquired:
            raise FileLockTimeoutError(
                table_key[1],
                timeout_seconds=resolved_timeout,
                scope="thread",
            )
    except BaseException:
        _decrement_thread_lock_refcount(table_key, rlock)
        raise
    return rlock


def _release_thread_lock(table_key: tuple[str, str], rlock: threading.RLock) -> None:
    try:
        rlock.release()
    finally:
        _decrement_thread_lock_refcount(table_key, rlock)


def _open_and_flock_verified(
    lock_path: Path,
    *,
    deadline: float,
    timeout_seconds: float,
) -> tuple[int, os.stat_result]:
    """Open lock_path with O_NOFOLLOW and acquire LOCK_EX on its live inode before deadline."""
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    symlink_errnos = {errno.ELOOP}
    if hasattr(errno, "EMLINK"):
        symlink_errnos.add(errno.EMLINK)

    poll_interval = _INITIAL_POLL_INTERVAL_SECONDS
    while True:
        try:
            fd = os.open(lock_path, flags, 0o600)
        except OSError as exc:
            if exc.errno in symlink_errnos:
                raise SecurityError(f"Refusing to acquire lock on symlinked path: {lock_path.name}") from exc
            raise

        try:
            fd_st = os.fstat(fd)
            if not stat.S_ISREG(fd_st.st_mode):
                raise SecurityError(f"Refusing to acquire lock on non-regular path: {lock_path.name}")
            if fcntl is not None:
                while True:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except InterruptedError:
                        if time.monotonic() >= deadline:
                            raise FileLockTimeoutError(
                                lock_path.name,
                                timeout_seconds=timeout_seconds,
                                scope="process",
                            )
                        continue
                    except OSError as exc:
                        if exc.errno not in _LOCK_CONTENTION_ERRNOS:
                            raise
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise FileLockTimeoutError(
                                lock_path.name,
                                timeout_seconds=timeout_seconds,
                                scope="process",
                            ) from exc
                        time.sleep(min(poll_interval, remaining))
                        poll_interval = min(poll_interval * 2.0, _MAX_POLL_INTERVAL_SECONDS)
            try:
                path_st = os.lstat(lock_path)
            except FileNotFoundError:
                os.close(fd)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise FileLockTimeoutError(
                        lock_path.name,
                        timeout_seconds=timeout_seconds,
                        scope="process",
                    )
                time.sleep(min(poll_interval, remaining))
                poll_interval = min(poll_interval * 2.0, _MAX_POLL_INTERVAL_SECONDS)
                continue
            if not stat.S_ISREG(path_st.st_mode):
                raise SecurityError(f"Refusing to acquire lock on non-regular path: {lock_path.name}")
            if fd_st.st_dev == path_st.st_dev and fd_st.st_ino == path_st.st_ino:
                return fd, fd_st
        except BaseException:
            os.close(fd)
            raise
        os.close(fd)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise FileLockTimeoutError(
                lock_path.name,
                timeout_seconds=timeout_seconds,
                scope="process",
            )
        time.sleep(min(poll_interval, remaining))
        poll_interval = min(poll_interval * 2.0, _MAX_POLL_INTERVAL_SECONDS)


def _unlink_and_close_lock(lock_path: Path, fd: int, fd_st: os.stat_result) -> None:
    """Unlink lock_path while still holding LOCK_EX on fd, then close fd."""
    try:
        try:
            path_st = os.lstat(lock_path)
            if (
                stat.S_ISREG(path_st.st_mode)
                and fd_st.st_dev == path_st.st_dev
                and fd_st.st_ino == path_st.st_ino
            ):
                os.unlink(lock_path)
        except OSError:
            pass
    finally:
        os.close(fd)


class _PathLockGuard:
    """Exclusive, re-entrant POSIX + in-process path lock context manager."""

    def __init__(
        self,
        output_dir: Path,
        resource_key: str,
        *,
        timeout: float | None = None,
        _deadline: float | None = None,
    ) -> None:
        if not isinstance(resource_key, str) or not resource_key.strip():
            raise ValueError("resource_key must be a non-empty string")
        self._timeout = resolve_lock_timeout(timeout)
        self._deadline = _deadline
        lock_name = _lock_filename_for_key(resource_key)
        self._lock_path = resolve_jailed_path(output_dir, lock_name, allow_subdirs=False)
        self._table_key = (str(self._lock_path.parent), self._lock_path.name)
        self._rlock: threading.RLock | None = None
        self._fd: int | None = None
        self._fd_st: os.stat_result | None = None
        self._nested = False

    def __enter__(self) -> Path:
        deadline = self._deadline if self._deadline is not None else (time.monotonic() + self._timeout)
        rlock = _acquire_thread_lock(
            self._table_key,
            deadline=deadline,
            timeout_seconds=self._timeout,
        )
        self._rlock = rlock
        depths = _thread_depths()
        cur_depth = depths.get(self._table_key, 0)
        if cur_depth > 0:
            self._nested = True
            depths[self._table_key] = cur_depth + 1
            return self._lock_path
        try:
            if fcntl is not None:
                self._fd, self._fd_st = _open_and_flock_verified(
                    self._lock_path,
                    deadline=deadline,
                    timeout_seconds=self._timeout,
                )
            depths[self._table_key] = 1
            return self._lock_path
        except BaseException:
            if self._fd is not None and self._fd_st is not None:
                _unlink_and_close_lock(self._lock_path, self._fd, self._fd_st)
                self._fd = None
                self._fd_st = None
            _release_thread_lock(self._table_key, rlock)
            self._rlock = None
            raise

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        rlock = self._rlock
        self._rlock = None
        if rlock is None:
            return
        depths = _thread_depths()
        try:
            if self._nested:
                remaining = depths.get(self._table_key, 1) - 1
                if remaining <= 0:
                    depths.pop(self._table_key, None)
                else:
                    depths[self._table_key] = remaining
            else:
                depths.pop(self._table_key, None)
                if self._fd is not None and self._fd_st is not None:
                    _unlink_and_close_lock(self._lock_path, self._fd, self._fd_st)
                    self._fd = None
                    self._fd_st = None
        finally:
            _release_thread_lock(self._table_key, rlock)


class _MultiPathLockGuard:
    """Acquires multiple path locks in canonical sorted order to prevent AB-BA deadlocks."""

    def __init__(
        self,
        output_dir: Path,
        resource_keys: Sequence[str],
        *,
        timeout: float | None = None,
    ) -> None:
        self._output_dir = output_dir
        self._timeout = resolve_lock_timeout(timeout)
        self._ordered = sorted({k for k in resource_keys if isinstance(k, str) and k.strip()})
        self._entered: list[_PathLockGuard] = []

    def __enter__(self) -> None:
        deadline = time.monotonic() + self._timeout
        try:
            for key in self._ordered:
                guard = _PathLockGuard(
                    self._output_dir,
                    key,
                    timeout=self._timeout,
                    _deadline=deadline,
                )
                guard.__enter__()
                self._entered.append(guard)
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        while self._entered:
            guard = self._entered.pop()
            guard.__exit__(exc_type, exc, tb)


def acquire_path_lock(
    output_dir: Path,
    resource_key: str,
    *,
    timeout: float | None = None,
) -> _PathLockGuard:
    """Acquire an exclusive, re-entrant POSIX + in-process lock scoped to output_dir.

    ``resource_key`` is hashed into a short hidden ``.dokitool.<hash>.lock``
    filename jailed inside ``output_dir`` so filenames never leak metadata or
    exceed filesystem ``NAME_MAX``. The lock file is unlinked under the active
    ``LOCK_EX`` before closing so zero stray dotfiles remain on normal exit.
    Raises ``FileLockTimeoutError`` if acquisition exceeds ``timeout`` (default
    ``DOKITOOL_AGENT_LOCK_TIMEOUT`` or 30 s).
    """
    return _PathLockGuard(output_dir, resource_key, timeout=timeout)


def acquire_path_locks(
    output_dir: Path,
    resource_keys: Sequence[str],
    *,
    timeout: float | None = None,
) -> _MultiPathLockGuard:
    """Acquire multiple path locks in canonical sorted order with a shared total timeout."""
    return _MultiPathLockGuard(output_dir, resource_keys, timeout=timeout)
