#!/usr/bin/env python3
"""Continuous low-frequency platform capability patrol runner & snapshot merger.

Zero third-party dependencies (Python 3.9+ standard library only).
Executes gentle 1-shot read-only probes (max_attempts=1, zero intra-run retries)
against --base-url via smoke.py's origin-locked, Cookie-free client, merges
results into a bounded rolling patrol-snapshot.json preserving last_ok_at and
consecutive_failures per platform, and enforces fail-closed redaction on every
JSON and Markdown output.

Also supports importing an existing sanitized prod-smoke JSON report via
--import-smoke so release acceptance runs immediately refresh the Monitor
capability patrol view without sending duplicate upstream requests.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import copy
from datetime import datetime
try:
    import fcntl
except ImportError:  # pragma: no cover - Windows fallback
    fcntl = None  # type: ignore[assignment]
try:
    import grp
except ImportError:  # pragma: no cover - Windows fallback
    grp = None  # type: ignore[assignment]
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys
from typing import Any, Iterable, Iterator, Sequence

_SMOKE_DIR = Path(__file__).resolve().parent
if str(_SMOKE_DIR) not in sys.path:
    sys.path.insert(0, str(_SMOKE_DIR))

import smoke  # noqa: E402

PATROL_VERSION = 1
PATROL_USER_AGENT = "DokiTool-Patrol/1.0"
MAX_PATROL_SNAPSHOT_BYTES = 256 * 1024
MAX_IMPORT_SMOKE_BYTES = 2 * 1024 * 1024
MAX_PATROL_PLATFORMS = 64
VALID_SOURCES: tuple[str, ...] = ("patrol", "smoke", "canary", "manual")
VALID_STATUSES: frozenset[str] = frozenset({"PASS", "WARN", "SAMPLE_STALE", "FAIL", "SKIP"})
VALID_TIERS: frozenset[str] = frozenset({"tier_a", "tier_b"})
VALID_OUT_MODES: dict[str, int] = {"0600": 0o600, "0640": 0o640}
_PLATFORM_ID_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
_GROUP_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_CODE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_HOST_RE = re.compile(r"^[A-Za-z0-9.-]{1,128}$")
_SENSITIVE_NOTE_RE = re.compile(
    r"(?i)(?:https?://|file://|\bBearer\s|/Users/|/home/|[A-Za-z]:\\|\?[A-Za-z0-9_.-]+=|\b(?:token|xsec_token|owner_token|access_token|cookie|authorization|ticket|sign|signature|sig|hdnts|auth_key)\s*[=:]|\b(?:\d{1,3}\.){3}\d{1,3}\b)"
)
MAX_NOTE_UTF8_BYTES = 220


class PatrolError(RuntimeError):
    """Raised on invalid patrol arguments, snapshot format, or redaction failures."""


def _parse_platform_filter(raw_values: Sequence[str], valid_ids: set[str]) -> list[str]:
    if not raw_values:
        return []
    selected: list[str] = []
    for item in raw_values:
        tokens = item.split(",")
        if not tokens or any(not tok.strip() for tok in tokens):
            raise PatrolError("invalid --platforms value: empty platform token")
        for tok in tokens:
            pid = tok.strip().lower()
            if pid not in valid_ids:
                raise PatrolError(f"unknown platform '{smoke.sanitize_text(pid)}' in --platforms")
            if pid not in selected:
                selected.append(pid)
    return selected


def _sanitize_code(raw: Any) -> str:
    val = smoke.sanitize_text(str(raw or "-")).strip() or "-"
    if not _CODE_RE.fullmatch(val):
        return "UNKNOWN"
    return val


def _sanitize_note(raw: Any) -> str:
    cleaned = smoke.sanitize_text(str(raw or "")).replace("\r", " ").replace("\n", " ").strip()
    if _SENSITIVE_NOTE_RE.search(cleaned):
        return "[redacted]"
    encoded = cleaned.encode("utf-8")
    if len(encoded) > MAX_NOTE_UTF8_BYTES:
        return encoded[:MAX_NOTE_UTF8_BYTES].decode("utf-8", errors="ignore").rstrip()
    return cleaned


def _sanitize_target_host(raw: Any) -> str:
    candidate = smoke.sanitize_hostname(str(raw or "")).strip() if raw else ""
    if not candidate or not _HOST_RE.fullmatch(candidate):
        return ""
    try:
        ipaddress.ip_address(candidate)
        return ""
    except ValueError:
        return candidate


def _validate_rfc3339(raw: Any, *, required: bool = False) -> str:
    val = str(raw or "").strip()
    if not val:
        if required:
            raise PatrolError("missing required RFC3339 timestamp")
        return ""
    if len(val) > 40:
        if required:
            raise PatrolError("RFC3339 timestamp exceeds 40 characters")
        return ""
    try:
        dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
    except ValueError as exc:
        if required:
            raise PatrolError(f"invalid RFC3339 timestamp: {exc}") from exc
        return ""
    if dt.tzinfo is None:
        if required:
            raise PatrolError("RFC3339 timestamp must include timezone offset")
        return ""
    return val


def _safe_nonneg_int(raw: Any, *, maximum: int) -> int:
    if type(raw) is int and raw >= 0:
        return min(maximum, raw)
    return 0


def _read_bounded_regular_json(path: Path, *, max_bytes: int, label: str) -> Any:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        raise PatrolError(f"{label} must be an accessible regular file (symlinks forbidden): {exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise PatrolError(f"{label} must be a regular file (symlinks forbidden)")
        if st.st_size > max_bytes:
            raise PatrolError(f"{label} exceeds {max_bytes} byte limit")
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            raw = handle.read(max_bytes + 1)
    finally:
        if fd >= 0:
            os.close(fd)
    if len(raw) > max_bytes:
        raise PatrolError(f"{label} exceeds {max_bytes} byte limit")
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise PatrolError(f"{label} is not valid JSON: {exc}") from exc


def load_existing_snapshot(path: Path | None) -> dict[str, dict[str, Any]]:
    """Load an existing patrol-snapshot.json as a map of platform_id -> entry (fail-soft if missing)."""
    if path is None or (not path.exists() and not path.is_symlink()):
        return {}
    doc = _read_bounded_regular_json(path, max_bytes=MAX_PATROL_SNAPSHOT_BYTES, label="existing --snapshot")
    if not isinstance(doc, dict) or doc.get("patrol_version") != PATROL_VERSION:
        raise PatrolError("existing --snapshot has unsupported patrol_version")
    entries: dict[str, dict[str, Any]] = {}
    for item in doc.get("platforms") or []:
        if not isinstance(item, dict):
            continue
        pid = str(item.get("id") or "").strip().lower()
        tier = str(item.get("tier") or "")
        status = str(item.get("status") or "")
        if not _PLATFORM_ID_RE.fullmatch(pid) or tier not in VALID_TIERS or status not in VALID_STATUSES:
            continue
        raw_http = item.get("http_status")
        http_status = raw_http if (type(raw_http) is int and 100 <= raw_http <= 599) else None
        entries[pid] = {
            "id": pid,
            "tier": tier,
            "status": status,
            "http_status": http_status,
            "code": _sanitize_code(item.get("code")),
            "latency_ms": _safe_nonneg_int(item.get("latency_ms"), maximum=300000),
            "last_verified_at": _validate_rfc3339(item.get("last_verified_at")),
            "last_ok_at": _validate_rfc3339(item.get("last_ok_at")),
            "consecutive_failures": _safe_nonneg_int(item.get("consecutive_failures"), maximum=100000),
            "source": str(item.get("source") or "patrol") if str(item.get("source") or "") in VALID_SOURCES else "patrol",
            "note": _sanitize_note(item.get("note")),
        }
    if len(entries) > MAX_PATROL_PLATFORMS:
        raise PatrolError(f"existing --snapshot exceeds {MAX_PATROL_PLATFORMS} platform cap")
    return entries


def extract_platform_observations_from_smoke_report(
    smoke_report: dict[str, Any],
    *,
    source: str,
) -> tuple[str, str, list[dict[str, Any]]]:
    """Convert a sanitized prod-smoke JSON report into normalized patrol platform observations."""
    if not isinstance(smoke_report, dict) or smoke_report.get("schema_version") != smoke.SCHEMA_VERSION:
        raise PatrolError("smoke report has invalid schema_version")
    observed_at = _validate_rfc3339(smoke_report.get("generated_at_utc"))
    target_host = _sanitize_target_host(smoke_report.get("target_host"))
    checks = smoke_report.get("checks")
    if not isinstance(checks, list):
        raise PatrolError("smoke report missing checks list")

    observations: list[dict[str, Any]] = []
    for chk in checks:
        if not isinstance(chk, dict):
            continue
        cid = str(chk.get("id") or "")
        group = str(chk.get("group") or "")
        tier: str | None = None
        pid = ""
        if group == "all_platforms" and cid.startswith("platform:"):
            tier = "tier_a"
            pid = cid.split(":", 1)[1].strip().lower()
        elif group == "tier_b_platforms" and cid.startswith("tier_b:"):
            tier = "tier_b"
            pid = cid.split(":", 1)[1].strip().lower()
        if tier is None or not _PLATFORM_ID_RE.fullmatch(pid):
            continue
        status = str(chk.get("status") or "FAIL")
        if status not in VALID_STATUSES:
            status = "FAIL"
        http_status = chk.get("http_status")
        if type(http_status) is not int or not (100 <= http_status <= 599):
            http_status = None
        observations.append(
            {
                "id": pid,
                "tier": tier,
                "status": status,
                "http_status": http_status,
                "code": _sanitize_code(chk.get("code")),
                "latency_ms": _safe_nonneg_int(chk.get("elapsed_ms"), maximum=300000),
                "observed_at": observed_at,
                "source": source,
                "note": _sanitize_note(chk.get("note")),
            }
        )
    return observed_at, target_host, observations


def merge_patrol_snapshot(
    existing_by_id: dict[str, dict[str, Any]],
    observations: Iterable[dict[str, Any]],
    *,
    generated_at_utc: str,
    target_host: str,
    source: str,
    platform_order: Sequence[str] = (),
    allowed_platform_ids: Iterable[str] | None = None,
) -> dict[str, Any]:
    """Merge new observations into existing state while preserving last_ok_at and consecutive_failures."""
    if source not in VALID_SOURCES:
        raise PatrolError(f"unsupported patrol source: {source!r}")
    gen_ts = _validate_rfc3339(generated_at_utc, required=True)
    allowed_set: set[str] | None = None
    if allowed_platform_ids is not None:
        allowed_set = {str(pid).strip().lower() for pid in allowed_platform_ids if str(pid).strip()}
        merged = {
            pid: copy.deepcopy(row)
            for pid, row in existing_by_id.items()
            if pid in allowed_set
        }
    else:
        merged = copy.deepcopy(existing_by_id)
    for obs in observations:
        pid = obs["id"]
        if allowed_set is not None and pid not in allowed_set:
            continue
        prev = merged.get(pid) or {}
        status = obs["status"]
        verified_at = _validate_rfc3339(obs.get("observed_at")) or gen_ts
        prev_ok = _validate_rfc3339(prev.get("last_ok_at"))
        prev_fails = _safe_nonneg_int(prev.get("consecutive_failures"), maximum=100000)
        if status == "PASS":
            last_ok_at = verified_at
            consec_fails = 0
        elif status == "FAIL":
            last_ok_at = prev_ok
            consec_fails = min(100000, prev_fails + 1)
        else:
            # WARN (known egress restriction), SKIP (opt-out helper), SAMPLE_STALE keep history honest
            last_ok_at = prev_ok
            consec_fails = prev_fails
        merged[pid] = {
            "id": pid,
            "tier": obs["tier"],
            "status": status,
            "http_status": obs["http_status"],
            "code": _sanitize_code(obs.get("code")),
            "latency_ms": _safe_nonneg_int(obs.get("latency_ms"), maximum=300000),
            "last_verified_at": verified_at,
            "last_ok_at": last_ok_at,
            "consecutive_failures": consec_fails,
            "source": obs.get("source") or source,
            "note": _sanitize_note(obs.get("note")),
        }

    if len(merged) > MAX_PATROL_PLATFORMS:
        raise PatrolError(f"merged patrol snapshot exceeds {MAX_PATROL_PLATFORMS} platform cap")
    order_index = {pid: idx for idx, pid in enumerate(platform_order)}
    ordered_platforms = sorted(
        merged.values(),
        key=lambda row: (
            0 if row["tier"] == "tier_a" else 1,
            order_index.get(row["id"], 9999),
            row["id"],
        ),
    )
    summary = {
        "total": len(ordered_platforms),
        "pass": sum(1 for r in ordered_platforms if r["status"] == "PASS"),
        "warn": sum(1 for r in ordered_platforms if r["status"] == "WARN"),
        "sample_stale": sum(1 for r in ordered_platforms if r["status"] == "SAMPLE_STALE"),
        "fail": sum(1 for r in ordered_platforms if r["status"] == "FAIL"),
        "skip": sum(1 for r in ordered_platforms if r["status"] == "SKIP"),
    }
    return {
        "schema_version": smoke.SCHEMA_VERSION,
        "patrol_version": PATROL_VERSION,
        "generated_at_utc": gen_ts,
        "target_host": _sanitize_target_host(target_host),
        "source": source,
        "summary": summary,
        "platforms": ordered_platforms,
    }


def render_patrol_json(snapshot: dict[str, Any]) -> str:
    text = json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n"
    smoke.verify_redacted_output(text)
    if len(text.encode("utf-8")) > MAX_PATROL_SNAPSHOT_BYTES:
        raise PatrolError(f"patrol snapshot exceeds {MAX_PATROL_SNAPSHOT_BYTES} byte cap")
    return text


def render_patrol_markdown(snapshot: dict[str, Any]) -> str:
    s = snapshot["summary"]
    lines = [
        f"## 平台能力巡检矩阵（source: `{snapshot['source']}`）",
        "",
        (
            f"- 目标站点: `{snapshot['target_host'] or '-'}` | "
            f"更新时间 (UTC): `{snapshot['generated_at_utc']}` | "
            f"汇总: `PASS={s['pass']}, WARN={s['warn']}, SAMPLE_STALE={s['sample_stale']}, "
            f"FAIL={s['fail']}, SKIP={s['skip']}`"
        ),
        "",
        "| 平台 (`id`) | 分层 | 状态 | HTTP | `code` | 耗时 (ms) | 最近通过 (UTC) | 连续失败 | 来源 | 说明 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for row in snapshot["platforms"]:
        http_cell = str(row["http_status"]) if row["http_status"] is not None else "-"
        ok_cell = row["last_ok_at"] or "-"
        note = row["note"].replace("|", "\\|")
        lines.append(
            f"| `{row['id']}` | `{row['tier']}` | **{row['status']}** | `{http_cell}` | "
            f"`{row['code']}` | {row['latency_ms']} | `{ok_cell}` | {row['consecutive_failures']} | "
            f"`{row['source']}` | {note} |"
        )
    rendered = "\n".join(lines) + "\n"
    smoke.verify_redacted_output(rendered)
    return rendered


def _parse_out_mode(raw: str) -> int:
    key = str(raw or "").strip()
    if key not in VALID_OUT_MODES:
        raise PatrolError(f"unsupported --out-mode {key!r} (allowed: {', '.join(sorted(VALID_OUT_MODES))})")
    return VALID_OUT_MODES[key]


def write_atomic_utf8(path: Path, content: str, *, file_mode: int = 0o600) -> None:
    if file_mode not in VALID_OUT_MODES.values():
        raise PatrolError(f"unsupported output file mode: {oct(file_mode)}")
    if path.is_symlink():
        raise PatrolError("output target must not be a symlink")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(tmp, flags, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
            handle.flush()
            if file_mode != 0o600 and hasattr(os, "fchmod"):
                os.fchmod(handle.fileno(), file_mode)
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except Exception:
        if tmp.exists() and not tmp.is_symlink():
            tmp.unlink()
        raise


@contextmanager
def _patrol_write_lock(out_path: Path | None) -> Iterator[None]:
    """Serialize read-modify-write merges on out_path via an exclusive Unix flock.

    Prevents a concurrent scheduled patrol and manual --import-smoke seeding from
    clobbering each other's rolling history (last_ok_at / consecutive_failures).
    """
    if out_path is None or fcntl is None:
        yield
        return
    if out_path.is_symlink():
        raise PatrolError("output target must not be a symlink")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = out_path.parent / f".{out_path.name}.lock"
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(lock_path, flags, 0o600)
    except OSError as exc:
        raise PatrolError(f"patrol write lock must be a regular file (symlinks forbidden): {exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise PatrolError("patrol write lock must be a regular file (symlinks forbidden)")
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def _build_filtered_samples(
    base_samples: dict[str, Any],
    *,
    selected_platforms: Sequence[str],
    tier: str,
) -> tuple[dict[str, Any], list[str]]:
    """Build an in-memory filtered samples dict for SmokeRunner without mutating samples.json."""
    filtered = copy.deepcopy(base_samples)
    expected_tier_a = [str(p) for p in base_samples.get("expected_platforms", [])]
    tier_b_map = base_samples.get("tier_b_platforms") if isinstance(base_samples.get("tier_b_platforms"), dict) else {}

    if selected_platforms:
        sel_set = set(selected_platforms)
        filtered["expected_platforms"] = [p for p in expected_tier_a if p in sel_set]
        filtered["tier_b_platforms"] = {k: v for k, v in tier_b_map.items() if k in sel_set}
        groups: list[str] = []
        if filtered["expected_platforms"]:
            groups.append("all_platforms")
        if filtered["tier_b_platforms"]:
            groups.append("tier_b_platforms")
        return filtered, groups

    if tier == "tier-a":
        return filtered, ["all_platforms"]
    if tier == "tier-b":
        return filtered, ["tier_b_platforms"]
    return filtered, ["all_platforms", "tier_b_platforms"]


def _sanitize_preflight_error(exc: BaseException, redact_paths: Sequence[Path | None]) -> str:
    raw = f"{type(exc).__name__}: {exc}"
    candidates: list[str] = []
    for p in redact_paths:
        if p is None:
            continue
        for variant in (str(p), str(p.parent)):
            if variant and len(variant) > 1 and variant not in candidates:
                candidates.append(variant)
        try:
            resolved = str(p.resolve())
            if resolved and len(resolved) > 1 and resolved not in candidates:
                candidates.append(resolved)
        except OSError:
            pass
    for token in sorted(candidates, key=len, reverse=True):
        raw = raw.replace(token, "<path>")
    return _sanitize_note(raw)


def run_preflight(
    *,
    base_url: str,
    samples: dict[str, Any],
    snapshot_path: Path | None,
    out_path: Path | None,
    out_mode: int,
    expect_group: str | None,
    timeout: float,
    clock: smoke.Clock | None = None,
) -> tuple[bool, dict[str, Any]]:
    """Zero-upstream-parse preflight checking live origin reachability, snapshot readability,
    lock writability, atomic output mode, and expected reader group without mutating --out.
    """
    if expect_group is not None:
        if out_path is None:
            raise PatrolError("--expect-group requires --out during --preflight")
        if not _GROUP_NAME_RE.fullmatch(expect_group):
            raise PatrolError("invalid --expect-group name")

    now_iso = (clock or smoke.Clock()).utc_iso()
    redact_paths = (snapshot_path, out_path)

    # 1. Live origin reachability check via GET /api/platforms (zero /api/parse upstream load).
    with smoke.OriginLockedClient(
        base_url,
        clock=clock,
        timeout_seconds=timeout,
        min_parse_interval=smoke.DEFAULT_MIN_PARSE_INTERVAL,
        user_agent=PATROL_USER_AGENT,
    ) as client:
        runner = smoke.SmokeRunner(
            client,
            samples,
            only_groups=["platforms"],
            max_attempts=1,
        )
        plat_res = runner.check_platforms()
        target_host = _sanitize_target_host(client.target_host)

    network_ok = plat_res.status == "PASS"
    network_check: dict[str, Any] = {
        "ok": network_ok,
        "status": plat_res.status,
        "http_status": plat_res.http_status,
        "code": _sanitize_code(plat_res.code),
        "latency_ms": _safe_nonneg_int(plat_res.elapsed_ms, maximum=300000),
        "note": _sanitize_note(plat_res.note),
    }

    # 2. Existing snapshot readability & schema verification (read-only).
    snapshot_check: dict[str, Any] = {"configured": snapshot_path is not None, "ok": True}
    if snapshot_path is not None:
        if not snapshot_path.exists() and not snapshot_path.is_symlink():
            snapshot_check.update(
                {
                    "exists": False,
                    "readable": True,
                    "platform_count": 0,
                    "mode": None,
                    "note": "cold start (no existing snapshot)",
                }
            )
        else:
            try:
                existing = load_existing_snapshot(snapshot_path)
                snap_st = os.lstat(snapshot_path)
                snap_mode = f"{stat.S_IMODE(snap_st.st_mode):04o}" if os.name == "posix" else None
                snapshot_check.update(
                    {
                        "exists": True,
                        "readable": True,
                        "platform_count": len(existing),
                        "mode": snap_mode,
                        "note": f"loaded {len(existing)} platforms",
                    }
                )
            except (PatrolError, OSError) as exc:
                snapshot_check.update(
                    {
                        "exists": True,
                        "readable": False,
                        "ok": False,
                        "platform_count": 0,
                        "mode": None,
                        "note": _sanitize_preflight_error(exc, redact_paths),
                    }
                )

    # 3. Output directory, write-lock, atomic probe mode, and expected reader group verification.
    out_check: dict[str, Any] = {
        "configured": out_path is not None,
        "ok": True,
        "requested_mode": f"{out_mode:04o}",
    }
    if out_path is not None:
        probe_path: Path | None = None
        try:
            if out_path.is_symlink():
                raise PatrolError("output target must not be a symlink")
            out_path.parent.mkdir(parents=True, exist_ok=True)
            is_posix = os.name == "posix" and hasattr(os, "fchmod")
            parent_st = os.stat(out_path.parent)
            dir_mode = stat.S_IMODE(parent_st.st_mode)
            if is_posix:
                out_check["dir_mode"] = f"{dir_mode:04o}"
                if (dir_mode & 0o002) and not (dir_mode & 0o1000):
                    raise PatrolError("output parent directory is world-writable without sticky bit")
                if out_mode == 0o640 and not ((dir_mode & 0o010) or (dir_mode & 0o001)):
                    raise PatrolError("output parent directory lacks group traverse permission for 0640 snapshot")

            with _patrol_write_lock(out_path):
                out_check["lock_ok"] = True
                if is_posix and fcntl is not None:
                    lock_path = out_path.parent / f".{out_path.name}.lock"
                    lock_mode = stat.S_IMODE(os.lstat(lock_path).st_mode)
                    out_check["lock_mode"] = f"{lock_mode:04o}"
                    if lock_mode & 0o022:
                        raise PatrolError("patrol write lock must not be group- or world-writable")

                probe_path = out_path.parent / f".{out_path.name}.preflight.{os.getpid()}.{secrets.token_hex(4)}.probe"
                write_atomic_utf8(probe_path, '{"preflight":true}\n', file_mode=out_mode)
                probe_st = os.lstat(probe_path)
                if is_posix:
                    actual_mode = stat.S_IMODE(probe_st.st_mode)
                    out_check["probe_mode"] = f"{actual_mode:04o}"
                    out_check["group_readable"] = bool(actual_mode & 0o040)
                    if actual_mode != out_mode:
                        raise PatrolError(
                            f"atomic probe mode mismatch (got {actual_mode:04o}, expected {out_mode:04o})"
                        )
                    if expect_group is not None:
                        if grp is None:
                            raise PatrolError("--expect-group requires POSIX grp module")
                        try:
                            expected_gid = grp.getgrnam(expect_group).gr_gid
                        except KeyError as exc:
                            raise PatrolError(f"expected group '{expect_group}' does not exist") from exc
                        group_match = probe_st.st_gid == expected_gid
                        dir_traversable = (
                            (parent_st.st_gid == expected_gid and bool(dir_mode & 0o010))
                            or bool(dir_mode & 0o001)
                        )
                        out_check["expect_group"] = expect_group
                        out_check["group_match"] = group_match
                        out_check["dir_group_traversable"] = dir_traversable
                        if not group_match:
                            raise PatrolError(
                                f"probe file group does not match expected reader group '{expect_group}'"
                            )
                        if not dir_traversable:
                            raise PatrolError(
                                f"output parent directory is not traversable by expected reader group '{expect_group}'"
                            )
            out_check["note"] = "atomic probe write, lock, and permissions verified"
        except (PatrolError, OSError) as exc:
            out_check["ok"] = False
            out_check["note"] = _sanitize_preflight_error(exc, redact_paths)
        finally:
            if probe_path is not None and probe_path.exists() and not probe_path.is_symlink():
                try:
                    probe_path.unlink()
                except OSError:
                    pass

    passed = bool(network_check["ok"] and snapshot_check["ok"] and out_check["ok"])
    report: dict[str, Any] = {
        "schema_version": smoke.SCHEMA_VERSION,
        "patrol_version": PATROL_VERSION,
        "preflight": True,
        "passed": passed,
        "generated_at_utc": now_iso,
        "target_host": target_host,
        "checks": {
            "network": network_check,
            "snapshot": snapshot_check,
            "output": out_check,
        },
    }
    return passed, report


def render_preflight_json(report: dict[str, Any]) -> str:
    text = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    smoke.verify_redacted_output(text)
    return text


def render_preflight_markdown(report: dict[str, Any]) -> str:
    c = report["checks"]
    lines = [
        f"## 巡检前置自检（Patrol Preflight：`{'PASS' if report['passed'] else 'FAIL'}`）",
        "",
        f"- 目标站点: `{report['target_host'] or '-'}` | 时间 (UTC): `{report['generated_at_utc']}`",
        "",
        "| 检查项 | 结果 | 摘要 |",
        "| --- | --- | --- |",
        f"| `network` (`GET /api/platforms`) | **{'PASS' if c['network']['ok'] else 'FAIL'}** | `{c['network']['code']}` ({c['network']['latency_ms']}ms) {c['network']['note']} |",
        f"| `snapshot` (只读继承校验) | **{'PASS' if c['snapshot']['ok'] else 'FAIL'}** | {c['snapshot'].get('note', 'not configured')} |",
        f"| `output` (锁与原子写权限) | **{'PASS' if c['output']['ok'] else 'FAIL'}** | mode=`{c['output'].get('probe_mode', c['output']['requested_mode'])}` {c['output'].get('note', 'not configured')} |",
    ]
    rendered = "\n".join(lines) + "\n"
    smoke.verify_redacted_output(rendered)
    return rendered


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Low-frequency platform capability patrol runner and Monitor snapshot merger."
    )
    parser.add_argument("--base-url", default=smoke.DEFAULT_BASE_URL, help=f"Target origin (default: {smoke.DEFAULT_BASE_URL})")
    parser.add_argument("--samples", type=Path, default=smoke.DEFAULT_SAMPLES_PATH, help="Path to samples.json")
    parser.add_argument("--tier", choices=smoke.VALID_TIERS, default="all", help="Tier selection: tier-a, tier-b, or all (default: all)")
    parser.add_argument("--platforms", action="append", default=[], help="Optional comma-separated platform IDs for staggered patrol")
    parser.add_argument("--tier-b-limit", type=int, default=None, help="Optional daily rotating cap on Tier-B sites")
    parser.add_argument("--source", choices=VALID_SOURCES, default="patrol", help="Provenance tag recorded in snapshot (default: patrol)")
    parser.add_argument("--snapshot", type=Path, default=None, help="Optional existing patrol-snapshot.json to merge into")
    parser.add_argument("--import-smoke", type=Path, default=None, help="Import an existing sanitized prod-smoke JSON report instead of probing live")
    parser.add_argument("--out", type=Path, default=None, help="Atomically write merged patrol-snapshot.json")
    parser.add_argument(
        "--out-mode",
        choices=tuple(sorted(VALID_OUT_MODES.keys())),
        default="0600",
        help="File permission mode for --out snapshot on POSIX (default: 0600; use 0640 for dedicated-user group read-only sharing)",
    )
    parser.add_argument("--md-out", type=Path, default=None, help="Write sanitized Markdown capability table")
    parser.add_argument(
        "--preflight",
        action="store_true",
        help="Zero-upstream-parse preflight: verify live GET /api/platforms, --snapshot readability, --out lock/mode, and --expect-group without mutating --out",
    )
    parser.add_argument(
        "--expect-group",
        default=None,
        help="Optional POSIX reader group name verified during --preflight when --out is set",
    )
    parser.add_argument("--timeout", type=float, default=smoke.DEFAULT_TIMEOUT_SECONDS, help="Per-request HTTP timeout (seconds)")
    parser.add_argument("--format", choices=("json", "md", "both", "none"), default="json", help="Stdout output format (default: json)")
    parser.add_argument("--fail-on-error", action="store_true", help="Exit 1 if any Tier-A platform reports FAIL in this run")
    return parser


def main(argv: Sequence[str] | None = None, *, clock: smoke.Clock | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    try:
        out_mode = _parse_out_mode(args.out_mode)
        samples = smoke.load_samples(args.samples)
        if args.preflight:
            if args.import_smoke is not None:
                raise PatrolError("--preflight cannot be combined with --import-smoke")
            passed, report = run_preflight(
                base_url=args.base_url,
                samples=samples,
                snapshot_path=args.snapshot,
                out_path=args.out,
                out_mode=out_mode,
                expect_group=args.expect_group,
                timeout=args.timeout,
                clock=clock,
            )
            json_text = render_preflight_json(report)
            md_text = render_preflight_markdown(report)
            if args.md_out is not None:
                write_atomic_utf8(args.md_out, md_text)
            if args.format == "json":
                sys.stdout.write(json_text)
            elif args.format == "md":
                sys.stdout.write(md_text)
            elif args.format == "both":
                sys.stdout.write(md_text + "\n```json\n" + json_text + "```\n")
            return 0 if passed else 1

        if not args.preflight and args.expect_group is not None:
            raise PatrolError("--expect-group is only supported with --preflight")
        expected_order = [str(p) for p in samples.get("expected_platforms", [])]
        tier_b_map = samples.get("tier_b_platforms") if isinstance(samples.get("tier_b_platforms"), dict) else {}
        valid_ids = set(expected_order) | set(str(k) for k in tier_b_map.keys())
        selected = _parse_platform_filter(args.platforms, valid_ids)
        # Validate --snapshot upfront before any network requests (fail-fast on corrupt/symlink input).
        existing = load_existing_snapshot(args.snapshot)

        if args.import_smoke is not None:
            raw_smoke = _read_bounded_regular_json(
                args.import_smoke, max_bytes=MAX_IMPORT_SMOKE_BYTES, label="--import-smoke"
            )
            observed_at, target_host, observations = extract_platform_observations_from_smoke_report(
                raw_smoke, source=args.source
            )
            if selected:
                sel_set = set(selected)
                observations = [o for o in observations if o["id"] in sel_set]
        else:
            filtered_samples, only_groups = _build_filtered_samples(
                samples, selected_platforms=selected, tier=args.tier
            )
            with smoke.OriginLockedClient(
                args.base_url,
                clock=clock,
                timeout_seconds=args.timeout,
                min_parse_interval=smoke.DEFAULT_MIN_PARSE_INTERVAL,
                user_agent=PATROL_USER_AGENT,
            ) as client:
                runner = smoke.SmokeRunner(
                    client,
                    filtered_samples,
                    only_groups=only_groups,
                    tier="all" if "tier_b_platforms" in only_groups else "tier-a",
                    tier_b_limit=None if selected else args.tier_b_limit,
                    # Patrol strictly runs 1-shot per platform to avoid amplifying IP rate limits.
                    max_attempts=1,
                )
                smoke_report = runner.run()
            observed_at, target_host, observations = extract_platform_observations_from_smoke_report(
                smoke_report, source=args.source
            )

        generated_at = observed_at or (clock or smoke.Clock()).utc_iso()
        platform_order = expected_order + sorted(str(k) for k in tier_b_map.keys())
        with _patrol_write_lock(args.out):
            # Re-read --snapshot inside the exclusive write lock so a concurrent
            # release --import-smoke run that landed mid-probe is preserved rather than clobbered.
            if args.out is not None and args.snapshot is not None:
                existing = load_existing_snapshot(args.snapshot)
            snapshot = merge_patrol_snapshot(
                existing,
                observations,
                generated_at_utc=generated_at,
                target_host=target_host,
                source=args.source,
                platform_order=platform_order,
                allowed_platform_ids=valid_ids,
            )
            json_text = render_patrol_json(snapshot)
            md_text = render_patrol_markdown(snapshot)

            if args.out is not None:
                write_atomic_utf8(args.out, json_text, file_mode=out_mode)
        if args.md_out is not None:
            write_atomic_utf8(args.md_out, md_text)

        if args.format == "json":
            sys.stdout.write(json_text)
        elif args.format == "md":
            sys.stdout.write(md_text)
        elif args.format == "both":
            sys.stdout.write(md_text + "\n```json\n" + json_text + "```\n")

        if args.fail_on_error:
            tier_a_failed = any(
                obs["tier"] == "tier_a" and obs["status"] == "FAIL" for obs in observations
            )
            if tier_a_failed:
                return 1
        return 0
    except (PatrolError, smoke.SmokeError, OSError, ValueError) as exc:
        sys.stderr.write(f"platform-patrol error: {smoke.sanitize_text(str(exc))}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
