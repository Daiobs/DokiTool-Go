#!/usr/bin/env python3
"""Deterministic, fail-closed deployment change-surface planner for DokiTool-Go releases.

Zero third-party dependencies (Python 3.9+ stdlib only). Replaces fragile Markdown
release-issue table parsing with machine-readable diff + SLSA-verified manifest
classification for Stage 1 (Tokyo/Shanghai) and Stage 2 (headless Chrome) orchestration.

Exit-code & structured-output contract:
- Always emits a complete JSON object to stdout (never raw tracebacks on abnormal inputs).
- Exit 0: valid classification succeeded (`fail_closed: false`, `error: null`).
- Exit 1: abnormal input or diff/manifest failure triggered fail-closed fallback
  (`fail_closed: true`, `error: "<detail>"`, all conservative deploy/verification gates enabled).
- Exit 2: invalid CLI syntax (argparse).
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
from pathlib import Path
import re
import subprocess
import sys
from typing import Any, Iterable, Mapping, Sequence

ROOT = Path(__file__).resolve().parent.parent
COMMIT_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,40}$")
SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")
REQUIRED_MANIFEST_ARTIFACTS = (
    "dokitool",
    "frontend-dist.tar.gz",
    "dokitool-chrome-extension.zip",
)

# Paths that directly execute on the Shanghai pull-worker node.
SHANGHAI_REQUIRED_PREFIXES = ("backend/cmd/shanghai-resolver/",)
SHANGHAI_REQUIRED_EXACT = frozenset(
    {
        "backend/internal/shresolver/pull_worker.go",
        "backend/internal/shresolver/pull_worker_test.go",
        "backend/internal/shresolver/server.go",
        "backend/internal/shresolver/server_test.go",
        "backend/internal/shresolver/protocol.go",
        "backend/internal/shresolver/handler.go",
    }
)
# Shared Go packages imported by backend/cmd/shanghai-resolver (advisory only;
# preserves the policy of never restarting/upgrading Shanghai without clear reason).
SHANGHAI_ADVISORY_PREFIXES = (
    "backend/internal/platform/douyin/",
    "backend/internal/platform/bilibili/",
    "backend/internal/bearer/",
    "backend/internal/fetch/",
    "backend/internal/probe/",
    "backend/internal/shresolver/",
    "backend/internal/unified/",
    "backend/internal/urlpolicy/",
)
SHANGHAI_ADVISORY_EXACT = frozenset({"backend/go.mod", "backend/go.sum"})

EXTENSION_PREFIXES = (
    "frontend/src/extension/",
    "frontend/src/core/",
    "frontend/src/downloads/",
    "frontend/src/utils/youtube/",
)
EXTENSION_EXACT = frozenset(
    {
        "frontend/package.json",
        "frontend/package-lock.json",
        "frontend/public/downloads/decoded-length.js",
        "frontend/public/downloads/media-format.js",
        "frontend/public/licenses/mediabunny-MPL-2.0.txt",
        "frontend/brand-originals/dokitool-favicon.png",
        "frontend/scripts/build-extension.mjs",
        "frontend/src/core/extensionReleaseMeta.json",
        "frontend/src/services/tbvideo.ts",
        "frontend/src/utils/av1Mp4Patch.js",
        "frontend/src/utils/mediaContract.ts",
        "frontend/src/utils/mediaDelivery.ts",
        "frontend/src/utils/mediaSources.ts",
        "frontend/src/utils/segmentDownload.ts",
        "frontend/src/utils/youtubeHelperCore.js",
    }
)

EXTENSION_EXCLUDED_EXACT = frozenset(
    {
        # Release-baseline metadata is never bundled into the Web SPA or Chrome MV3 extension.
        "frontend/src/core/extensionReleaseBaseline.json",
    }
)

STAGE2_FULL_PREFIXES = (
    "frontend/src/core/",
    "frontend/src/downloads/",
    "frontend/public/downloads/",
    "frontend/src/extension/",
    "frontend/src/utils/youtube/",
)
STAGE2_FULL_EXACT = frozenset(
    {
        "frontend/package.json",
        "frontend/package-lock.json",
        "frontend/src/utils/youtubeHelperCore.js",
        "frontend/src/utils/parseHelpers.ts",
        "frontend/src/composables/useMediaDownload.ts",
        "frontend/src/services/extensionBridge.ts",
        "frontend/scripts/build-extension.mjs",
        "ops/examples/snap.caddy",
    }
)

PATROL_SCRIPT_EXACT = frozenset(
    {
        "scripts/prod-smoke/patrol.py",
        "scripts/prod-smoke/smoke.py",
        "scripts/prod-smoke/samples.json",
    }
)
PATROL_UNIT_EXACT = frozenset(
    {
        "ops/examples/dokitool-patrol.service.example",
        "ops/examples/dokitool-patrol.timer.example",
    }
)
RUNTIME_PIN_EXACT = frozenset(
    {
        "backend/internal/ytengine/engine.go",
        "backend/internal/platform/youtube/ejs_sandbox.go",
    }
)


@dataclass(frozen=True)
class ChangeSurface:
    tokyo_backend: bool
    shanghai_node_upgrade: str  # "required" | "advisory" | "skip"
    frontend_static: bool
    extension_zip: bool
    caddy_config: bool
    patrol_scripts: bool
    patrol_systemd_units: bool
    runtime_pins: bool
    stage2_browser_profile: str  # "skip" | "lite" | "full"
    changed_count: int
    reasons: tuple[str, ...]
    manifest_digest_mode: str = "none"  # "none" | "single_manifest_skipped" | "both"
    fail_closed: bool = False
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "fail_closed": self.fail_closed,
            "error": self.error,
            "manifest_digest_mode": self.manifest_digest_mode,
            "tokyo_backend": self.tokyo_backend,
            "shanghai_node_upgrade": self.shanghai_node_upgrade,
            "frontend_static": self.frontend_static,
            "extension_zip": self.extension_zip,
            "caddy_config": self.caddy_config,
            "patrol_scripts": self.patrol_scripts,
            "patrol_systemd_units": self.patrol_systemd_units,
            "runtime_pins": self.runtime_pins,
            "stage2_browser_profile": self.stage2_browser_profile,
            "changed_count": self.changed_count,
            "reasons": list(self.reasons),
        }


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


def _fail_closed_surface(
    error: str,
    changed_count: int = 0,
    *,
    manifest_digest_mode: str = "none",
) -> ChangeSurface:
    clean_error = error.removeprefix("fail-closed:").strip() or "unknown error"
    return ChangeSurface(
        tokyo_backend=True,
        shanghai_node_upgrade="advisory",
        frontend_static=True,
        extension_zip=True,
        caddy_config=True,
        patrol_scripts=True,
        patrol_systemd_units=True,
        runtime_pins=True,
        stage2_browser_profile="full",
        changed_count=changed_count,
        reasons=(f"fail-closed: {clean_error}",),
        manifest_digest_mode=manifest_digest_mode,
        fail_closed=True,
        error=clean_error,
    )


def _validate_manifest_object(manifest: Any, label: str) -> str | None:
    if not isinstance(manifest, Mapping):
        return f"{label} manifest must be a JSON object"
    source_sha = manifest.get("source_sha")
    if source_sha is not None:
        if not isinstance(source_sha, str) or not COMMIT_SHA_RE.fullmatch(source_sha.strip()):
            return f"{label} manifest has invalid source_sha: {source_sha!r}"
    ext_version = manifest.get("extension_version")
    if ext_version is not None:
        if not isinstance(ext_version, str) or not SEMVER_RE.fullmatch(ext_version.strip()):
            return f"{label} manifest has invalid extension_version: {ext_version!r}"
    for top_hash_key in ("extension_content_sha256", "extension_logic_sha256"):
        top_hash = manifest.get(top_hash_key)
        if top_hash is not None:
            if not isinstance(top_hash, str) or not SHA256_RE.fullmatch(top_hash.strip()):
                return f"{label} manifest has invalid {top_hash_key}: {top_hash!r}"
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, Mapping):
        return f"{label} manifest must contain an 'artifacts' object"
    for name, entry in artifacts.items():
        if not isinstance(name, str) or not name or not isinstance(entry, Mapping):
            return f"{label} manifest has invalid artifact entry: {name!r}"
        digest = entry.get("sha256")
        if not isinstance(digest, str) or not SHA256_RE.fullmatch(digest.strip()):
            return f"{label} manifest has invalid sha256 for {name!r}"
        for opt_hash_key in ("content_sha256", "logic_sha256"):
            opt_hash = entry.get(opt_hash_key)
            if opt_hash is not None:
                if not isinstance(opt_hash, str) or not SHA256_RE.fullmatch(opt_hash.strip()):
                    return f"{label} manifest has invalid {opt_hash_key} for {name!r}"
    missing_artifacts = [name for name in REQUIRED_MANIFEST_ARTIFACTS if name not in artifacts]
    if missing_artifacts:
        return f"{label} manifest is missing required artifact(s): {', '.join(missing_artifacts)}"
    ext_entry = artifacts["dokitool-chrome-extension.zip"]
    top_content = manifest.get("extension_content_sha256")
    art_content = ext_entry.get("content_sha256")
    if (
        isinstance(top_content, str)
        and isinstance(art_content, str)
        and top_content.strip().lower() != art_content.strip().lower()
    ):
        return f"{label} manifest has mismatched extension_content_sha256 and artifact content_sha256"
    top_logic = manifest.get("extension_logic_sha256")
    art_logic = ext_entry.get("logic_sha256")
    if (
        isinstance(top_logic, str)
        and isinstance(art_logic, str)
        and top_logic.strip().lower() != art_logic.strip().lower()
    ):
        return f"{label} manifest has mismatched extension_logic_sha256 and artifact logic_sha256"
    return None


def _artifact_sha(manifest: Mapping[str, Any] | None, name: str) -> str:
    if not isinstance(manifest, Mapping):
        return ""
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, Mapping):
        return ""
    entry = artifacts.get(name)
    if not isinstance(entry, Mapping):
        return ""
    return str(entry.get("sha256") or "").strip().lower()


def _manifest_ext_digest(
    manifest: Mapping[str, Any] | None,
    top_key: str,
    artifact_key: str,
) -> str:
    if not isinstance(manifest, Mapping):
        return ""
    top_val = manifest.get(top_key)
    if isinstance(top_val, str) and top_val.strip():
        return top_val.strip().lower()
    artifacts = manifest.get("artifacts")
    if isinstance(artifacts, Mapping):
        entry = artifacts.get("dokitool-chrome-extension.zip")
        if isinstance(entry, Mapping):
            art_val = entry.get(artifact_key)
            if isinstance(art_val, str) and art_val.strip():
                return art_val.strip().lower()
    return ""


def _manifest_effective_ext_version(manifest: Mapping[str, Any] | None) -> tuple[str, bool]:
    """Returns `(version, inferred_from_legacy_product_version)`.

    Pre-D1 manifests (v0.1.0–v0.1.13) coupled extension and product versions in
    `product_version` without explicit `extension_*` fields. Inferring the legacy
    extension version only when all explicit `extension_*` fields are absent
    closes the legacy->new migration missed-bump blind spot while keeping pure
    legacy-vs-legacy comparisons backward-compatible.
    """
    if not isinstance(manifest, Mapping):
        return "", False
    raw = manifest.get("extension_version")
    if isinstance(raw, str) and raw.strip():
        return raw.strip(), False
    has_new_ext_hashes = bool(
        _manifest_ext_digest(manifest, "extension_content_sha256", "content_sha256")
        or _manifest_ext_digest(manifest, "extension_logic_sha256", "logic_sha256")
    )
    if not has_new_ext_hashes:
        raw_prod = manifest.get("product_version")
        if isinstance(raw_prod, str) and SEMVER_RE.fullmatch(raw_prod.strip()):
            return raw_prod.strip(), True
    return "", False


def _compare_semver(a: str, b: str) -> int:
    pa = tuple(int(part) for part in a.split("."))
    pb = tuple(int(part) for part in b.split("."))
    if pa < pb:
        return -1
    if pa > pb:
        return 1
    return 0


def classify_release_surface(
    paths: Iterable[str],
    *,
    prev_manifest: Mapping[str, Any] | None = None,
    target_manifest: Mapping[str, Any] | None = None,
    allow_empty_paths: bool = False,
) -> ChangeSurface:
    if prev_manifest is not None:
        manifest_err = _validate_manifest_object(prev_manifest, "prev")
        if manifest_err is not None:
            return _fail_closed_surface(f"invalid manifest ({manifest_err})")
    if target_manifest is not None:
        manifest_err = _validate_manifest_object(target_manifest, "target")
        if manifest_err is not None:
            return _fail_closed_surface(f"invalid manifest ({manifest_err})")

    if prev_manifest is not None and target_manifest is not None:
        manifest_digest_mode = "both"
    elif prev_manifest is not None or target_manifest is not None:
        manifest_digest_mode = "single_manifest_skipped"
    else:
        manifest_digest_mode = "none"

    raw_list = list(paths)
    if not raw_list and not allow_empty_paths:
        return _fail_closed_surface(
            "empty changed file list",
            manifest_digest_mode=manifest_digest_mode,
        )

    tokyo_backend = False
    shanghai_required = False
    shanghai_advisory = False
    frontend_static = False
    extension_zip = False
    caddy_config = False
    patrol_scripts = False
    patrol_systemd_units = False
    runtime_pins = False
    stage2_full = False
    reasons: list[str] = []

    def add_reason(label: str) -> None:
        if label not in reasons:
            reasons.append(label)

    def remove_reason(label: str) -> None:
        while label in reasons:
            reasons.remove(label)

    for raw in raw_list:
        path = _normalize_path(raw)
        if path is None:
            return _fail_closed_surface(f"fail-closed: invalid path {raw!r}", len(raw_list))

        if path.startswith("backend/"):
            if not path.startswith("backend/cmd/shanghai-resolver/") and not path.startswith("backend/docs/"):
                tokyo_backend = True
                add_reason("tokyo-backend")
            if path.startswith(SHANGHAI_REQUIRED_PREFIXES) or path in SHANGHAI_REQUIRED_EXACT:
                shanghai_required = True
                add_reason("shanghai-required")
            elif path.startswith(SHANGHAI_ADVISORY_PREFIXES) or path in SHANGHAI_ADVISORY_EXACT:
                shanghai_advisory = True
                add_reason("shanghai-shared-dep")
            if path in RUNTIME_PIN_EXACT:
                runtime_pins = True
                add_reason("runtime-pins")
            continue

        if path.startswith("frontend/"):
            frontend_static = True
            add_reason("frontend-static")
            if path not in EXTENSION_EXCLUDED_EXACT and (
                path.startswith(EXTENSION_PREFIXES) or path in EXTENSION_EXACT
            ):
                extension_zip = True
                add_reason("extension-zip")
            if path not in EXTENSION_EXCLUDED_EXACT and (
                path.startswith(STAGE2_FULL_PREFIXES) or path in STAGE2_FULL_EXACT
            ):
                stage2_full = True
                add_reason("stage2-full-core")
            continue

        if path == "ops/examples/snap.caddy":
            caddy_config = True
            stage2_full = True
            add_reason("caddy-config")
            continue

        if path in PATROL_SCRIPT_EXACT:
            patrol_scripts = True
            add_reason("patrol-scripts")
            continue

        if path in PATROL_UNIT_EXACT:
            patrol_systemd_units = True
            add_reason("patrol-systemd-units")
            continue

    # Cross-check deterministic frontend & extension artifact digests when both manifests
    # are supplied (note: Go binaries embed TARGET_SHA via -ldflags, so backend changes are
    # determined strictly from backend/ source paths rather than binary digest equality).
    if manifest_digest_mode == "single_manifest_skipped":
        add_reason("manifest:single-manifest-digest-skipped")
    elif prev_manifest is not None and target_manifest is not None:
        prev_fe = _artifact_sha(prev_manifest, "frontend-dist.tar.gz")
        targ_fe = _artifact_sha(target_manifest, "frontend-dist.tar.gz")
        prev_ext_zip = _artifact_sha(prev_manifest, "dokitool-chrome-extension.zip")
        targ_ext_zip = _artifact_sha(target_manifest, "dokitool-chrome-extension.zip")
        prev_ext_content = _manifest_ext_digest(prev_manifest, "extension_content_sha256", "content_sha256")
        targ_ext_content = _manifest_ext_digest(target_manifest, "extension_content_sha256", "content_sha256")
        prev_ext_logic = _manifest_ext_digest(prev_manifest, "extension_logic_sha256", "logic_sha256")
        targ_ext_logic = _manifest_ext_digest(target_manifest, "extension_logic_sha256", "logic_sha256")
        prev_ext_ver, prev_ver_inferred = _manifest_effective_ext_version(prev_manifest)
        targ_ext_ver, targ_ver_inferred = _manifest_effective_ext_version(target_manifest)
        has_explicit_ext_ver = bool(
            (prev_ext_ver and not prev_ver_inferred) or (targ_ext_ver and not targ_ver_inferred)
        )

        if prev_ext_ver and targ_ext_ver and _compare_semver(targ_ext_ver, prev_ext_ver) < 0:
            return _fail_closed_surface(
                f"manifest:extension-version-regressed ({prev_ext_ver} -> {targ_ext_ver})",
                len(raw_list),
                manifest_digest_mode="both",
            )

        fe_identical = bool(prev_fe and targ_fe and prev_fe == targ_fe)
        if not fe_identical:
            frontend_static = True
            add_reason("manifest:frontend-dist-changed")
        else:
            frontend_static = False
            remove_reason("frontend-static")
            add_reason("manifest:frontend-zero-diff")

        if prev_ext_content and targ_ext_content:
            if prev_ext_logic and targ_ext_logic:
                if prev_ext_content == targ_ext_content and prev_ext_logic != targ_ext_logic:
                    return _fail_closed_surface(
                        "manifest:extension-digest-inconsistent (identical extension_content_sha256 with differing extension_logic_sha256)",
                        len(raw_list),
                        manifest_digest_mode="both",
                    )

            if prev_ext_ver and targ_ext_ver:
                ver_cmp = _compare_semver(targ_ext_ver, prev_ext_ver)
                if ver_cmp == 0:
                    if prev_ext_content != targ_ext_content or (
                        prev_ext_logic and targ_ext_logic and prev_ext_logic != targ_ext_logic
                    ):
                        return _fail_closed_surface(
                            f"manifest:extension-version-bump-missing (extension content changed while extension_version remained {targ_ext_ver})",
                            len(raw_list),
                            manifest_digest_mode="both",
                        )
                elif ver_cmp > 0:
                    if prev_ext_content == targ_ext_content:
                        return _fail_closed_surface(
                            f"manifest:extension-digest-inconsistent (extension_version bumped {prev_ext_ver} -> {targ_ext_ver} without extension_content_sha256 change)",
                            len(raw_list),
                            manifest_digest_mode="both",
                        )
                    if prev_ext_logic and targ_ext_logic and prev_ext_logic == targ_ext_logic:
                        add_reason("manifest:extension-empty-bump")

            ext_identical = prev_ext_content == targ_ext_content
            if ext_identical:
                extension_zip = False
                remove_reason("extension-zip")
                add_reason("manifest:extension-content-zero-diff")
                add_reason("manifest:extension-zero-diff")
            else:
                extension_zip = True
                stage2_full = True
                add_reason("manifest:extension-content-changed")
                add_reason("manifest:extension-zip-changed")
        else:
            if bool(prev_ext_content) != bool(targ_ext_content):
                add_reason("manifest:extension-legacy-zip-digest-fallback")
            ext_identical = bool(prev_ext_zip and targ_ext_zip and prev_ext_zip == targ_ext_zip)
            if has_explicit_ext_ver and prev_ext_ver and targ_ext_ver:
                ver_cmp = _compare_semver(targ_ext_ver, prev_ext_ver)
                if not ext_identical and ver_cmp == 0:
                    return _fail_closed_surface(
                        f"manifest:extension-version-bump-missing-on-legacy-transition (extension ZIP digest changed across legacy->new transition while extension_version remained {targ_ext_ver})",
                        len(raw_list),
                        manifest_digest_mode="both",
                    )
                if ext_identical and ver_cmp > 0:
                    return _fail_closed_surface(
                        f"manifest:extension-digest-inconsistent (extension_version bumped {prev_ext_ver} -> {targ_ext_ver} across legacy->new transition with identical ZIP sha256)",
                        len(raw_list),
                        manifest_digest_mode="both",
                    )
            if not ext_identical:
                extension_zip = True
                stage2_full = True
                add_reason("manifest:extension-zip-changed")
            else:
                extension_zip = False
                remove_reason("extension-zip")
                add_reason("manifest:extension-zero-diff")

        if fe_identical and ext_identical and not caddy_config:
            stage2_full = False
            remove_reason("stage2-full-core")

    if shanghai_required:
        shanghai_mode = "required"
    elif shanghai_advisory:
        shanghai_mode = "advisory"
    else:
        shanghai_mode = "skip"

    if stage2_full or extension_zip:
        stage2_profile = "full"
    elif frontend_static or caddy_config:
        stage2_profile = "lite"
    else:
        stage2_profile = "skip"

    return ChangeSurface(
        tokyo_backend=tokyo_backend,
        shanghai_node_upgrade=shanghai_mode,
        frontend_static=frontend_static,
        extension_zip=extension_zip,
        caddy_config=caddy_config,
        patrol_scripts=patrol_scripts,
        patrol_systemd_units=patrol_systemd_units,
        runtime_pins=runtime_pins,
        stage2_browser_profile=stage2_profile,
        changed_count=len(raw_list),
        reasons=tuple(reasons) if reasons else ("no-runtime-change",),
        manifest_digest_mode=manifest_digest_mode,
    )


def changed_files_between_commits(
    repo_root: Path,
    from_sha: str,
    to_sha: str,
) -> tuple[list[str] | None, bool, str | None]:
    if not COMMIT_SHA_RE.fullmatch(from_sha) or not COMMIT_SHA_RE.fullmatch(to_sha):
        return None, False, f"invalid commit SHA format (from={from_sha!r}, to={to_sha!r})"

    resolved: dict[str, str] = {}
    trees: dict[str, str] = {}
    for label, sha in (("from", from_sha), ("to", to_sha)):
        check = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"{sha}^{{commit}}"],
            cwd=repo_root,
            capture_output=True,
            text=True,
        )
        canonical = check.stdout.strip().lower()
        if check.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40}", canonical):
            return None, False, f"{label} commit {sha} is unavailable in local git history"
        resolved[label] = canonical

        tree_check = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"{canonical}^{{tree}}"],
            cwd=repo_root,
            capture_output=True,
            text=True,
        )
        tree_sha = tree_check.stdout.strip().lower()
        if tree_check.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40}", tree_sha):
            return None, False, f"{label} tree for {sha} is unavailable in local git history"
        trees[label] = tree_sha

    same_tree = resolved["from"] == resolved["to"] or trees["from"] == trees["to"]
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
            f"{resolved['from']}..{resolved['to']}",
            "--",
        ],
        cwd=repo_root,
        capture_output=True,
    )
    if diff.returncode != 0:
        stderr = diff.stderr.decode("utf-8", errors="replace").strip()
        return None, False, f"git diff failed: {stderr or diff.returncode}"

    raw_items = [item for item in diff.stdout.split(b"\x00") if item]
    paths = [item.decode("utf-8", errors="surrogateescape") for item in raw_items]
    return paths, same_tree, None


def _load_manifest(path: Path | None, label: str) -> dict[str, Any] | None:
    if path is None:
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    err = _validate_manifest_object(data, label)
    if err is not None:
        raise ValueError(err)
    return data


def _emit_surface(surface: ChangeSurface) -> int:
    print(json.dumps(surface.to_dict(), ensure_ascii=False, indent=2))
    return 1 if surface.fail_closed else 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from-sha", help="Currently running production commit SHA.")
    parser.add_argument("--to-sha", help="Target release commit SHA (optional if --manifest supplies source_sha).")
    parser.add_argument("--prev-manifest", type=Path, help="Optional running release-manifest.json for artifact digest diff.")
    parser.add_argument("--manifest", type=Path, help="Optional target release-manifest.json (supplies source_sha & digests).")
    parser.add_argument("--repo", type=Path, default=ROOT, help="Git repository root.")
    parser.add_argument("--files-stdin", action="store_true", help="Read changed file paths from stdin instead of git.")
    args = parser.parse_args(argv)

    try:
        prev_manifest = _load_manifest(args.prev_manifest, "prev")
        target_manifest = _load_manifest(args.manifest, "target")
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        return _emit_surface(_fail_closed_surface(f"invalid manifest ({exc})"))

    from_sha = (args.from_sha or (str(prev_manifest.get("source_sha") or "") if prev_manifest else "")).strip()
    to_sha = (args.to_sha or (str(target_manifest.get("source_sha") or "") if target_manifest else "")).strip()

    if args.files_stdin:
        if (from_sha and not COMMIT_SHA_RE.fullmatch(from_sha)) or (to_sha and not COMMIT_SHA_RE.fullmatch(to_sha)):
            return _emit_surface(
                _fail_closed_surface(f"invalid commit SHA format (from={from_sha!r}, to={to_sha!r})")
            )
        paths = [line.rstrip("\r\n") for line in sys.stdin if line.rstrip("\r\n")]
        surface = classify_release_surface(
            paths,
            prev_manifest=prev_manifest,
            target_manifest=target_manifest,
            allow_empty_paths=(bool(from_sha) and bool(to_sha) and from_sha.lower() == to_sha.lower()),
        )
        return _emit_surface(surface)

    if not from_sha or not to_sha:
        return _emit_surface(
            _fail_closed_surface(
                "missing required --from-sha or --to-sha (or manifest source_sha); pass both or use --files-stdin"
            )
        )

    paths, same_tree, err = changed_files_between_commits(args.repo, from_sha, to_sha)
    if err is not None or paths is None:
        return _emit_surface(_fail_closed_surface(err or "git diff returned no paths"))

    surface = classify_release_surface(
        paths,
        prev_manifest=prev_manifest,
        target_manifest=target_manifest,
        allow_empty_paths=same_tree,
    )
    return _emit_surface(surface)


if __name__ == "__main__":
    raise SystemExit(main())
