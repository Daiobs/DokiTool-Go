#!/usr/bin/env python3
"""Fail-closed release diff classifier for Smoke C3 profile selection.

Maps changed repository paths (either from ``--files`` or ``git diff --no-renames
--name-only -z <base>...<head>``) to a production smoke profile:

- ``lite``: allowed ONLY for pure docs, pure frontend/extension/monitor, pure
  agent-tool changes, or strictly isolated changes inside 1-3 single-platform
  Go adapters under ``backend/internal/platform/<id>/`` (excluding ``ytgeneric``).
- ``full``: mandatory fail-closed default for any shared backend package
  (``api``, ``fetch``, ``shresolver``, ``ytengine``, ``probe``, ``catalog``,
  ``unified``, ``urlpolicy``, ``media``, ``telemetry``), ``backend/cmd/``,
  ``backend/config/``, ``backend/go.mod``, ``ops/``, ``.github/workflows/``,
  ``>= 4`` platform adapters, empty diff, invalid path, or git failure.

Zero third-party dependencies (Python 3.9+ standard library only).
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
from pathlib import Path
import re
import subprocess
import sys
from typing import Iterable, Sequence

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SAMPLES_PATH = Path(__file__).resolve().parent / "samples.json"
COMMIT_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,40}$")
MAX_ISOLATED_PLATFORMS_FOR_LITE = 3

# Exact paths or prefixes whose changes are safe for a lite smoke run (zero shared backend risk).
LITE_SAFE_EXACT_PATHS = frozenset(
    {
        "README.md",
        "LICENSE",
        "NOTICE",
        "Makefile",
        "UPSTREAM.json",
        ".gitattributes",
        ".github/upstream-watch-baseline.json",
        "examples/agent_batch_download.py",
    }
)
LITE_SAFE_PREFIXES = (
    "docs/",
    "frontend/",
    "tools/dokitool-agent/",
    "scripts/",
)

# Paths inside LITE_SAFE_PREFIXES that still require full smoke verification.
FORCE_FULL_EXACT_PATHS = frozenset(
    {
        "docs/openapi.json",
        "backend/config/platforms.json",
        "scripts/prod-smoke/samples.json",
        "scripts/prod-smoke/smoke.py",
        "scripts/prod-smoke/select_smoke_profile.py",
    }
)
FORCE_FULL_PREFIXES = (
    "docs/schema/",
    "tests/golden-fixtures/",
    ".github/workflows/",
    "ops/",
    "backend/cmd/",
    "backend/config/",
    "backend/internal/api/",
    "backend/internal/fetch/",
    "backend/internal/shresolver/",
    "backend/internal/ytengine/",
    "backend/internal/probe/",
    "backend/internal/catalog/",
    "backend/internal/unified/",
    "backend/internal/urlpolicy/",
    "backend/internal/media/",
    "backend/internal/telemetry/",
    "backend/internal/bearer/",
    "backend/internal/platform/ytgeneric/",
)


@dataclass(frozen=True)
class SmokeProfileDecision:
    profile: str  # "full" | "lite"
    platforms: tuple[str, ...]
    changed_count: int
    reason: str

    def to_dict(self) -> dict[str, object]:
        return {
            "profile": self.profile,
            "platforms": list(self.platforms),
            "changed_count": self.changed_count,
            "reason": self.reason,
            "recommended_args": self.recommended_args(),
        }

    def recommended_args(self) -> list[str]:
        args = ["--profile", self.profile]
        if self.platforms:
            args.extend(["--platforms", ",".join(self.platforms)])
        return args


def _load_known_core_platforms(samples_path: Path = DEFAULT_SAMPLES_PATH) -> frozenset[str]:
    try:
        raw = json.loads(samples_path.read_text(encoding="utf-8"))
        expected = raw.get("expected_platforms")
        if isinstance(expected, list) and all(isinstance(p, str) and p for p in expected):
            return frozenset(expected)
    except (OSError, json.JSONDecodeError):
        pass
    return frozenset()


def _normalize_path(raw: str) -> str | None:
    if not raw or "\x00" in raw or "\\" in raw:
        return None
    normalized = raw
    while normalized.startswith("./"):
        normalized = normalized[2:]
    if not normalized or normalized.startswith("/") or normalized.endswith("/"):
        return None
    parts = normalized.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return None
    return normalized


def classify_smoke_profile(
    paths: Iterable[str],
    *,
    known_platforms: Iterable[str] | None = None,
) -> SmokeProfileDecision:
    """Fail-closed classifier mapping changed repo paths to a full or lite smoke profile."""
    raw_list = list(paths)
    if not raw_list:
        return SmokeProfileDecision(
            profile="full",
            platforms=(),
            changed_count=0,
            reason="fail-closed: empty changed file list",
        )

    valid_platforms = (
        frozenset(known_platforms)
        if known_platforms is not None
        else _load_known_core_platforms()
    )
    if not valid_platforms:
        return SmokeProfileDecision(
            profile="full",
            platforms=(),
            changed_count=len(raw_list),
            reason="fail-closed: known platform inventory unavailable",
        )

    touched_platforms: list[str] = []
    reasons: list[str] = []

    def add_reason(label: str) -> None:
        if label not in reasons:
            reasons.append(label)

    for raw in raw_list:
        path = _normalize_path(raw)
        if path is None:
            return SmokeProfileDecision(
                profile="full",
                platforms=(),
                changed_count=len(raw_list),
                reason=f"fail-closed: invalid path {raw!r}",
            )

        if path in FORCE_FULL_EXACT_PATHS or path.startswith(FORCE_FULL_PREFIXES):
            return SmokeProfileDecision(
                profile="full",
                platforms=(),
                changed_count=len(raw_list),
                reason=f"full-required: shared or contract path {path}",
            )

        if path.startswith("backend/internal/platform/"):
            rest = path[len("backend/internal/platform/") :]
            plat = rest.split("/", 1)[0]
            if plat not in valid_platforms:
                return SmokeProfileDecision(
                    profile="full",
                    platforms=(),
                    changed_count=len(raw_list),
                    reason=f"fail-closed: unrecognized platform adapter {plat}",
                )
            if plat not in touched_platforms:
                touched_platforms.append(plat)
            add_reason(f"platform:{plat}")
            continue

        if path.startswith("backend/"):
            return SmokeProfileDecision(
                profile="full",
                platforms=(),
                changed_count=len(raw_list),
                reason=f"full-required: backend core path {path}",
            )

        if path in LITE_SAFE_EXACT_PATHS or path.startswith(LITE_SAFE_PREFIXES):
            top = path.split("/", 1)[0]
            add_reason(f"lite-safe:{top}")
            continue

        return SmokeProfileDecision(
            profile="full",
            platforms=(),
            changed_count=len(raw_list),
            reason=f"fail-closed: unclassified path {path}",
        )

    if len(touched_platforms) > MAX_ISOLATED_PLATFORMS_FOR_LITE:
        return SmokeProfileDecision(
            profile="full",
            platforms=(),
            changed_count=len(raw_list),
            reason=f"full-required: {len(touched_platforms)} platforms modified (> {MAX_ISOLATED_PLATFORMS_FOR_LITE})",
        )

    return SmokeProfileDecision(
        profile="lite",
        platforms=tuple(sorted(touched_platforms)),
        changed_count=len(raw_list),
        reason=",".join(reasons) if reasons else "lite",
    )


def changed_files_from_git(repo_root: Path, base_ref: str, head_ref: str) -> tuple[list[str] | None, str | None]:
    if not base_ref or not head_ref:
        return None, "base and head refs are required"
    for label, ref in (("base", base_ref), ("head", head_ref)):
        if ref.startswith("-") or not (COMMIT_SHA_RE.fullmatch(ref) or re.fullmatch(r"[A-Za-z0-9._/@^~-]+", ref)):
            return None, f"invalid {label} git ref {ref!r}"
        chk = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
            cwd=repo_root,
            capture_output=True,
            text=True,
        )
        if chk.returncode != 0:
            return None, f"{label} ref {ref!r} unavailable in local git history"

    diff = subprocess.run(
        [
            "git",
            "-c",
            "core.quotepath=false",
            "diff",
            "--no-renames",
            "--name-only",
            "--diff-filter=ACDMRTUXB",
            "-z",
            f"{base_ref}...{head_ref}",
            "--",
        ],
        cwd=repo_root,
        capture_output=True,
    )
    if diff.returncode != 0:
        return None, f"git diff failed (exit {diff.returncode})"
    raw_items = [item for item in diff.stdout.split(b"\x00") if item]
    return [item.decode("utf-8", errors="surrogateescape") for item in raw_items], None


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Select a fail-closed production smoke profile (full or lite) from changed repository paths."
    )
    parser.add_argument("--base", default=None, help="Git base commit/ref for three-dot diff")
    parser.add_argument("--head", default="HEAD", help="Git head commit/ref (default: HEAD)")
    parser.add_argument(
        "--files",
        nargs="*",
        default=None,
        help="Explicit list of changed repository-relative paths (bypasses git diff)",
    )
    parser.add_argument(
        "--samples",
        type=Path,
        default=DEFAULT_SAMPLES_PATH,
        help="Path to samples.json for known core platform inventory",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    known = _load_known_core_platforms(args.samples)
    if args.files is not None:
        decision = classify_smoke_profile(args.files, known_platforms=known)
    elif args.base:
        paths, err = changed_files_from_git(ROOT, args.base, args.head)
        if err is not None or paths is None:
            decision = SmokeProfileDecision(
                profile="full",
                platforms=(),
                changed_count=0,
                reason=f"fail-closed: {err or 'git diff unavailable'}",
            )
        else:
            decision = classify_smoke_profile(paths, known_platforms=known)
    else:
        decision = SmokeProfileDecision(
            profile="full",
            platforms=(),
            changed_count=0,
            reason="fail-closed: neither --files nor --base provided",
        )
    sys.stdout.write(json.dumps(decision.to_dict(), ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
