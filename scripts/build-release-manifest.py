#!/usr/bin/env python3
"""Deterministic release-manifest.json builder and extension content-hash guard.

Zero third-party dependencies (Python 3.9+ stdlib only).

Responsibilities:
1. Computes OS- and zlib-independent SHA-256 content digests (`extension_content_sha256`
   and `extension_logic_sha256`) over `dokitool-chrome-extension.zip`, matching the
   exact canonical framing of `frontend/scripts/build-extension.mjs::computeExtensionContentHashes`.
2. Builds `release-manifest.json` (`schema_version: "1.0"`) preserving all 4 raw
   signed artifact entries & `frontend_dist_files` while appending additive,
   signature-bound `extension_version`, `extension_content_sha256`, and
   `extension_logic_sha256` fields after cross-checking `extensionReleaseMeta.json`,
   the packaged ZIP `manifest.json`, and `frontend/dist/helper/extension-version.json`.
3. Verifies a candidate manifest against a previous published stable release manifest
   (`--verify-against-prev`) as a live anti-stale-baseline safeguard in `release-build.yml`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
from typing import Any, Dict, Mapping, Optional, Sequence, Tuple
import zipfile

SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")
STABLE_TAG_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
INSTALL_GUIDE_VERSION_LINE_RE = re.compile(
    r"^(DokiTool Chrome MV3 Extension v)\d+\.\d+\.\d+(\b)"
)
CORE_ARTIFACTS = (
    "dokitool",
    "shanghai-resolver",
    "frontend-dist.tar.gz",
    "dokitool-chrome-extension.zip",
)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _normalize_zip_entry_path(raw: str) -> str:
    norm = raw.replace("\\", "/").lstrip("/")
    if not norm or norm.endswith("/"):
        raise ValueError(f"invalid zip entry path: {raw!r}")
    parts = PurePosixPath(norm).parts
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError(f"unsafe zip entry path: {raw!r}")
    return "/".join(parts)


def _normalize_extension_logic_entry_bytes(rel_posix: str, raw: bytes) -> bytes:
    if rel_posix == "manifest.json":
        parsed = json.loads(raw.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError("extension manifest.json must be a JSON object")
        normalized = dict(parsed)
        normalized["version"] = "<VERSION>"
        return (json.dumps(normalized, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if rel_posix == "INSTALL-UPGRADE.txt":
        text = raw.decode("utf-8")
        normalized = INSTALL_GUIDE_VERSION_LINE_RE.sub(r"\g<1><VERSION>\g<2>", text, count=1)
        return normalized.encode("utf-8")
    return raw


def compute_extension_zip_content_hashes(zip_path: Path) -> Dict[str, Any]:
    """Computes OS/zlib-independent content & logic digests matching build-extension.mjs."""
    entry_map: Dict[str, bytes] = {}
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            rel = _normalize_zip_entry_path(info.filename)
            if rel in entry_map:
                raise ValueError(f"duplicate zip entry: {rel}")
            entry_map[rel] = zf.read(info.filename)

    if not entry_map:
        raise ValueError("extension zip contains no files")
    if "manifest.json" not in entry_map:
        raise ValueError("extension zip missing manifest.json")

    manifest_obj = json.loads(entry_map["manifest.json"].decode("utf-8"))
    zip_ext_version = str(manifest_obj.get("version") or "").strip() if isinstance(manifest_obj, dict) else ""
    if not SEMVER_RE.fullmatch(zip_ext_version):
        raise ValueError(f"invalid manifest.json version inside extension zip: {zip_ext_version!r}")

    sorted_paths = sorted(entry_map.keys(), key=lambda p: p.encode("utf-8"))
    content_hash = hashlib.sha256()
    logic_hash = hashlib.sha256()
    entries: Dict[str, str] = {}

    for rel in sorted_paths:
        raw = entry_map[rel]
        logic_bytes = _normalize_extension_logic_entry_bytes(rel, raw)
        entries[rel] = hashlib.sha256(raw).hexdigest()

        content_hash.update(f"{rel}\0{len(raw)}\0".encode("utf-8"))
        content_hash.update(raw)
        content_hash.update(b"\n")

        logic_hash.update(f"{rel}\0{len(logic_bytes)}\0".encode("utf-8"))
        logic_hash.update(logic_bytes)
        logic_hash.update(b"\n")

    return {
        "file_count": len(sorted_paths),
        "version": zip_ext_version,
        "content_sha256": content_hash.hexdigest(),
        "logic_sha256": logic_hash.hexdigest(),
        "entries": entries,
    }


def build_release_manifest(
    *,
    out_dir: Path,
    dist_dir: Path,
    product_version: str,
    extension_version: str,
    release_channel: str,
    source_sha: str,
    source_tree: str,
    release_tag: str,
    go_version: str,
    node_version: str,
    source_ref: str = "refs/heads/main",
) -> Dict[str, Any]:
    prod_ver = product_version.strip()
    ext_ver = extension_version.strip()
    if not SEMVER_RE.fullmatch(prod_ver):
        raise ValueError(f"invalid product_version: {prod_ver!r}")
    if not SEMVER_RE.fullmatch(ext_ver):
        raise ValueError(f"invalid extension_version: {ext_ver!r}")

    artifacts: Dict[str, Dict[str, Any]] = {}
    for name in CORE_ARTIFACTS:
        fpath = out_dir / name
        if not fpath.is_file():
            raise FileNotFoundError(f"missing release artifact: {fpath}")
        artifacts[name] = {
            "sha256": sha256_file(fpath),
            "size_bytes": fpath.stat().st_size,
        }

    dist_files: Dict[str, str] = {}
    for fpath in sorted(p for p in dist_dir.rglob("*") if p.is_file()):
        rel = fpath.relative_to(dist_dir).as_posix()
        dist_files[rel] = sha256_file(fpath)

    if not dist_files:
        raise ValueError(f"frontend dist directory is empty: {dist_dir}")

    ext_zip_path = out_dir / "dokitool-chrome-extension.zip"
    ext_hashes = compute_extension_zip_content_hashes(ext_zip_path)
    if ext_hashes["version"] != ext_ver:
        raise ValueError(
            f"extension ZIP manifest.json version ({ext_hashes['version']}) != extension_version ({ext_ver})"
        )

    dist_zip_sha = dist_files.get("helper/dokitool-chrome-extension.zip")
    if dist_zip_sha is not None and dist_zip_sha != artifacts["dokitool-chrome-extension.zip"]["sha256"]:
        raise ValueError(
            "frontend/dist/helper/dokitool-chrome-extension.zip SHA-256 differs from release out_dir ZIP"
        )

    ext_ver_json_path = dist_dir / "helper" / "extension-version.json"
    if ext_ver_json_path.is_file():
        ext_ver_payload = json.loads(ext_ver_json_path.read_text(encoding="utf-8"))
        if not isinstance(ext_ver_payload, dict):
            raise ValueError("helper/extension-version.json must be a JSON object")
        if str(ext_ver_payload.get("version") or "").strip() != ext_ver:
            raise ValueError(
                f"helper/extension-version.json version ({ext_ver_payload.get('version')!r}) != extension_version ({ext_ver!r})"
            )
        json_sha = str(ext_ver_payload.get("sha256") or "").strip().lower()
        if json_sha != artifacts["dokitool-chrome-extension.zip"]["sha256"]:
            raise ValueError(
                f"helper/extension-version.json sha256 ({json_sha}) != ZIP sha256 ({artifacts['dokitool-chrome-extension.zip']['sha256']})"
            )
        json_size = ext_ver_payload.get("size_bytes")
        if json_size is not None and json_size != artifacts["dokitool-chrome-extension.zip"]["size_bytes"]:
            raise ValueError(
                f"helper/extension-version.json size_bytes ({json_size}) != ZIP size_bytes ({artifacts['dokitool-chrome-extension.zip']['size_bytes']})"
            )

    return {
        "schema_version": "1.0",
        "product_version": prod_ver,
        "extension_version": ext_ver,
        "extension_content_sha256": ext_hashes["content_sha256"],
        "extension_logic_sha256": ext_hashes["logic_sha256"],
        "release_channel": release_channel,
        "source_ref": source_ref,
        "source_sha": source_sha,
        "source_tree": source_tree,
        "release_tag": release_tag,
        "go_version": go_version,
        "node_version": node_version,
        "artifacts": artifacts,
        "frontend_dist_files": dist_files,
    }


def _compare_semver(a: str, b: str) -> int:
    pa = tuple(int(part) for part in a.split("."))
    pb = tuple(int(part) for part in b.split("."))
    if pa < pb:
        return -1
    if pa > pb:
        return 1
    return 0


def read_repo_versions(repo_root: Path) -> Tuple[str, str]:
    """Reads and validates independent product (VERSION) and extension SemVer SSOT files."""
    ver_file = repo_root / "VERSION"
    if not ver_file.is_file():
        raise ValueError(f"missing required product VERSION SSOT file: {ver_file}")
    product_ver = ver_file.read_text(encoding="utf-8").strip()
    if not SEMVER_RE.fullmatch(product_ver):
        raise ValueError(f"invalid SemVer in VERSION: {product_ver!r}")

    meta_file = repo_root / "frontend" / "src" / "core" / "extensionReleaseMeta.json"
    if not meta_file.is_file():
        raise ValueError(f"missing required extensionReleaseMeta.json: {meta_file}")
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    if not isinstance(meta, dict):
        raise ValueError("extensionReleaseMeta.json must be a JSON object")
    ext_ver = str(meta.get("version") or "").strip()
    if not SEMVER_RE.fullmatch(ext_ver):
        raise ValueError(f"invalid SemVer in extensionReleaseMeta.json: {ext_ver!r}")
    return product_ver, ext_ver


def select_previous_stable_tag(
    releases: Sequence[Mapping[str, Any]],
    *,
    current_tag: str = "",
) -> str:
    """Selects the highest SemVer stable `vX.Y.Z` tag excluding `current_tag`."""
    cur = current_tag.strip()
    candidates: list[Tuple[Tuple[int, int, int], str]] = []
    for item in releases:
        if not isinstance(item, Mapping):
            continue
        if item.get("isDraft") is True or item.get("isPrerelease") is True:
            continue
        tag = str(item.get("tagName") or "").strip()
        if not tag or tag == cur:
            continue
        m = STABLE_TAG_RE.fullmatch(tag)
        if m:
            candidates.append(((int(m.group(1)), int(m.group(2)), int(m.group(3))), tag))
    if not candidates:
        return ""
    candidates.sort(key=lambda pair: pair[0], reverse=True)
    return candidates[0][1]


def validate_baseline_anchor(baseline: Any) -> bool:
    if not isinstance(baseline, Mapping):
        return False
    if baseline.get("schema_version") != 1:
        return False
    if not STABLE_TAG_RE.fullmatch(str(baseline.get("released_tag") or "").strip()):
        return False
    if not SEMVER_RE.fullmatch(str(baseline.get("released_extension_version") or "").strip()):
        return False
    if not SHA40_RE.fullmatch(str(baseline.get("released_source_sha") or "").strip().lower()):
        return False
    for key in ("released_zip_sha256", "content_sha256", "logic_sha256"):
        if not SHA256_RE.fullmatch(str(baseline.get(key) or "").strip().lower()):
            return False
    return True


def classify_prev_release_ancestry(
    prev_manifest: Mapping[str, Any],
    *,
    target_sha: str,
    repo_dir: Path,
) -> Tuple[bool, str, Optional[str]]:
    """Fail-closed git ancestry classification between previous stable release and target commit.

    Strictly distinguishes:
    - `(True, "descendant_or_same", None)`: `prev_sha` is an ancestor of (or equal to) `target_sha`
      -> Layer 2 bump verification MUST execute.
    - `(True, "historical_ancestor_of_prev", None)`: BOTH commits exist in `repo_dir` AND
      `target_sha` is a verified historical ancestor of `prev_sha` -> safe explicit skip.
    - `(False, <error_status>, <reason>)`: missing/invalid `source_sha`, missing git object
      (e.g. shallow clone), divergent non-linear history, or unexpected git exit code -> FAIL CLOSED.
    """
    prev_tag = str(prev_manifest.get("release_tag") or "").strip() or "unknown"
    prev_sha = str(prev_manifest.get("source_sha") or "").strip().lower()
    if not SHA40_RE.fullmatch(prev_sha):
        return (
            False,
            "invalid_prev_source_sha",
            f"previous stable release manifest ({prev_tag}) missing valid 40-hex source_sha: {prev_sha!r}",
        )
    targ_sha = target_sha.strip().lower()
    if not SHA40_RE.fullmatch(targ_sha):
        return (
            False,
            "invalid_target_sha",
            f"invalid target_sha (expected 40-hex): {target_sha!r}",
        )

    def _run_git(*git_args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", "-C", str(repo_dir), *git_args],
            capture_output=True,
            text=True,
            check=False,
        )

    for label, sha in (("previous stable release", prev_sha), ("target", targ_sha)):
        exists = _run_git("cat-file", "-e", f"{sha}^{{commit}}")
        if exists.returncode != 0:
            detail = (exists.stderr or exists.stdout).strip()
            return (
                False,
                "git_commit_missing",
                f"{label} commit {sha} is not present in git repository {repo_dir} (shallow clone or corrupt history): {detail}",
            )

    prev_is_anc = _run_git("merge-base", "--is-ancestor", prev_sha, targ_sha)
    if prev_is_anc.returncode == 0:
        return True, "descendant_or_same", None
    if prev_is_anc.returncode != 1:
        detail = (prev_is_anc.stderr or prev_is_anc.stdout).strip()
        return (
            False,
            "git_ancestry_error",
            f"git merge-base --is-ancestor {prev_sha} {targ_sha} failed with exit {prev_is_anc.returncode}: {detail}",
        )

    targ_is_anc = _run_git("merge-base", "--is-ancestor", targ_sha, prev_sha)
    if targ_is_anc.returncode == 0:
        return True, "historical_ancestor_of_prev", None
    if targ_is_anc.returncode == 1:
        return (
            False,
            "divergent_history",
            f"target commit {targ_sha} is neither a descendant nor an ancestor of previous stable release {prev_tag} ({prev_sha})",
        )
    detail = (targ_is_anc.stderr or targ_is_anc.stdout).strip()
    return (
        False,
        "git_ancestry_error",
        f"git merge-base --is-ancestor {targ_sha} {prev_sha} failed with exit {targ_is_anc.returncode}: {detail}",
    )


def verify_extension_bump_against_previous_manifest(
    prev_manifest: Mapping[str, Any],
    target_manifest: Mapping[str, Any],
    *,
    baseline: Optional[Mapping[str, Any]] = None,
    allow_unbumped_candidate: bool = False,
) -> Tuple[bool, str, Optional[str]]:
    """Live anti-stale-baseline guard comparing target manifest vs previous published stable release.

    Returns `(passed, status, error_message)`.
    """
    targ_ver = str(target_manifest.get("extension_version") or "").strip()
    targ_content = str(target_manifest.get("extension_content_sha256") or "").strip().lower()
    targ_logic = str(target_manifest.get("extension_logic_sha256") or "").strip().lower()
    if not SEMVER_RE.fullmatch(targ_ver) or not SHA256_RE.fullmatch(targ_content) or not SHA256_RE.fullmatch(targ_logic):
        return False, "invalid_target_manifest", "target manifest missing valid extension_version/content/logic hashes"

    prev_tag = str(prev_manifest.get("release_tag") or "").strip()
    prev_ver = str(prev_manifest.get("extension_version") or "").strip()
    prev_content = str(prev_manifest.get("extension_content_sha256") or "").strip().lower()
    prev_logic = str(prev_manifest.get("extension_logic_sha256") or "").strip().lower()

    # Legacy pre-D2 manifest (e.g. v0.1.13): resolve extension version from product_version
    # and anchor logic/content hashes from verified baseline ONLY when tag, version, and
    # BOTH non-empty 64-hex ZIP SHA-256 values strictly match.
    if not prev_ver and not prev_content and not prev_logic:
        raw_prod = str(prev_manifest.get("product_version") or "").strip()
        if SEMVER_RE.fullmatch(raw_prod):
            prev_ver = raw_prod
        prev_art_zip_sha = str(
            (prev_manifest.get("artifacts") or {}).get("dokitool-chrome-extension.zip", {}).get("sha256") or ""
        ).strip().lower()
        base_zip_sha = str(baseline.get("released_zip_sha256") or "").strip().lower() if isinstance(baseline, Mapping) else ""
        zip_anchor_matches = (
            bool(SHA256_RE.fullmatch(prev_art_zip_sha))
            and bool(SHA256_RE.fullmatch(base_zip_sha))
            and prev_art_zip_sha == base_zip_sha
        )
        if (
            validate_baseline_anchor(baseline)
            and zip_anchor_matches
            and str(baseline.get("released_tag") or "").strip() == prev_tag
            and str(baseline.get("released_extension_version") or "").strip() == prev_ver
        ):
            prev_content = str(baseline.get("content_sha256") or "").strip().lower()
            prev_logic = str(baseline.get("logic_sha256") or "").strip().lower()

    if not prev_ver:
        return False, "invalid_prev_manifest", f"previous release manifest ({prev_tag or 'unknown'}) lacks valid extension/product version"

    ver_cmp = _compare_semver(targ_ver, prev_ver)
    if ver_cmp < 0:
        return (
            False,
            "version_regressed",
            f"target extension_version ({targ_ver}) regressed below previous stable release {prev_tag} ({prev_ver})",
        )

    if prev_logic and prev_content:
        logic_changed = targ_logic != prev_logic
        if ver_cmp == 0:
            if logic_changed and not allow_unbumped_candidate:
                return (
                    False,
                    "unbumped_extension_change",
                    f"extension logic changed since published stable release {prev_tag} ({prev_logic[:12]} -> {targ_logic[:12]}) while extension_version remained {targ_ver}",
                )
            if not logic_changed and targ_content != prev_content:
                return (
                    False,
                    "content_logic_inconsistent",
                    f"extension content_sha256 drifted from {prev_tag} while logic_sha256 and extension_version ({targ_ver}) stayed equal",
                )
            return True, ("unbumped_candidate_allowed" if logic_changed else "unchanged"), None

        # ver_cmp > 0
        if not logic_changed:
            return (
                False,
                "empty_bump",
                f"extension_version bumped ({prev_ver} -> {targ_ver}) since {prev_tag} without any extension logic_sha256 change",
            )
        return True, "upgraded", None

    # Fallback when previous legacy release had no content/logic hashes and no matching baseline anchor
    prev_zip_sha = str(
        (prev_manifest.get("artifacts") or {}).get("dokitool-chrome-extension.zip", {}).get("sha256") or ""
    ).strip().lower()
    targ_zip_sha = str(
        (target_manifest.get("artifacts") or {}).get("dokitool-chrome-extension.zip", {}).get("sha256") or ""
    ).strip().lower()
    if ver_cmp == 0 and prev_zip_sha and targ_zip_sha and prev_zip_sha != targ_zip_sha and not allow_unbumped_candidate:
        return (
            False,
            "unbumped_legacy_zip_change",
            f"extension ZIP sha256 changed since legacy release {prev_tag} while extension_version remained {targ_ver}",
        )
    return True, ("upgraded" if ver_cmp > 0 else "unchanged"), None


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--read-version",
        choices=("product", "extension"),
        help="Read validated SemVer from VERSION (product) or extensionReleaseMeta.json (extension).",
    )
    parser.add_argument(
        "--select-prev-stable-tag",
        action="store_true",
        help="Read `gh release list --json tagName` JSON from stdin and print highest SemVer vX.Y.Z != --current-tag.",
    )
    parser.add_argument("--current-tag", default="", help="Current release tag to exclude when selecting previous stable tag.")
    parser.add_argument("--verify-against-prev", type=Path, help="Verify --manifest against a previous stable release-manifest.json.")
    parser.add_argument("--manifest", type=Path, help="Target release-manifest.json path (output path when building, input when verifying).")
    parser.add_argument("--baseline", type=Path, help="Optional extensionReleaseBaseline.json anchor for legacy prev manifests.")
    parser.add_argument("--target-sha", help="Target 40-hex commit SHA for fail-closed git ancestry classification during --verify-against-prev.")
    parser.add_argument("--repo-dir", type=Path, default=Path("."), help="Git repository root for --read-version / ancestry checks.")
    parser.add_argument("--allow-unbumped-candidate", action="store_true")
    parser.add_argument("--out-dir", type=Path)
    parser.add_argument("--dist-dir", type=Path)
    parser.add_argument("--product-version")
    parser.add_argument("--extension-version")
    parser.add_argument("--release-channel")
    parser.add_argument("--source-sha")
    parser.add_argument("--source-tree")
    parser.add_argument("--release-tag")
    parser.add_argument("--go-version")
    parser.add_argument("--node-version")
    args = parser.parse_args(argv)

    if args.read_version is not None:
        product_ver, ext_ver = read_repo_versions(args.repo_dir)
        print(product_ver if args.read_version == "product" else ext_ver)
        return 0

    if args.select_prev_stable_tag:
        raw_stdin = sys.stdin.read()
        items = json.loads(raw_stdin)
        if not isinstance(items, list):
            print("Error: --select-prev-stable-tag expects a JSON array on stdin", file=sys.stderr)
            return 1
        tag = select_previous_stable_tag(items, current_tag=args.current_tag)
        if tag:
            print(tag)
        return 0

    if args.verify_against_prev is not None:
        if args.manifest is None:
            parser.error("--verify-against-prev requires --manifest")
        prev_m = json.loads(args.verify_against_prev.read_text(encoding="utf-8"))
        targ_m = json.loads(args.manifest.read_text(encoding="utf-8"))
        base_m = (
            json.loads(args.baseline.read_text(encoding="utf-8"))
            if args.baseline is not None and args.baseline.is_file()
            else None
        )
        if args.target_sha is not None:
            anc_ok, anc_status, anc_err = classify_prev_release_ancestry(
                prev_m,
                target_sha=args.target_sha,
                repo_dir=args.repo_dir,
            )
            if not anc_ok:
                print(json.dumps({"passed": False, "status": anc_status, "error": anc_err}, ensure_ascii=False, indent=2))
                print(f"Error: {anc_err}", file=sys.stderr)
                return 1
            if anc_status == "historical_ancestor_of_prev":
                print(
                    json.dumps(
                        {
                            "passed": True,
                            "status": anc_status,
                            "error": None,
                            "note": (
                                f"Target {args.target_sha} is a verified historical ancestor of previous stable release "
                                f"{prev_m.get('release_tag') or 'unknown'} ({prev_m.get('source_sha')}); skipping live bump comparison."
                            ),
                        },
                        ensure_ascii=False,
                        indent=2,
                    )
                )
                return 0
        passed, status, err = verify_extension_bump_against_previous_manifest(
            prev_m,
            targ_m,
            baseline=base_m,
            allow_unbumped_candidate=args.allow_unbumped_candidate,
        )
        print(json.dumps({"passed": passed, "status": status, "error": err}, ensure_ascii=False, indent=2))
        if not passed:
            print(f"Error: {err}", file=sys.stderr)
            return 1
        return 0

    required_build_args = (
        args.out_dir,
        args.dist_dir,
        args.product_version,
        args.extension_version,
        args.release_channel,
        args.source_sha,
        args.source_tree,
        args.release_tag,
        args.go_version,
        args.node_version,
    )
    if any(v is None for v in required_build_args):
        parser.error("building manifest requires --out-dir, --dist-dir, and all release metadata flags")

    manifest = build_release_manifest(
        out_dir=args.out_dir,
        dist_dir=args.dist_dir,
        product_version=args.product_version,
        extension_version=args.extension_version,
        release_channel=args.release_channel,
        source_sha=args.source_sha,
        source_tree=args.source_tree,
        release_tag=args.release_tag,
        go_version=args.go_version,
        node_version=args.node_version,
    )
    out_path = args.manifest or (args.out_dir / "release-manifest.json")
    out_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "manifest": str(out_path),
                "product_version": manifest["product_version"],
                "extension_version": manifest["extension_version"],
                "extension_content_sha256": manifest["extension_content_sha256"],
                "extension_logic_sha256": manifest["extension_logic_sha256"],
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
