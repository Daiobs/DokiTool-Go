#!/usr/bin/env python3
"""Fail-closed repository-wide SSOT consistency and public-docs desensitization gate.

Zero third-party dependencies (Python 3.9+ stdlib only). Runs on every PR inside
the always-on ``repo-contracts`` job so version metadata, dependency alignment,
runtime pins, and public documentation never drift silently out of sync.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple
import unicodedata
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]

SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")
EXT_ID_RE = re.compile(r"^[a-p]{32}$")
GO_TOOLCHAIN_RE = re.compile(r"^[ \t]*toolchain[ \t]+go(\d+\.\d+\.\d+)[ \t]*$", re.MULTILINE)
AGENT_VER_RE = re.compile(r"^AGENT_VERSION(?:\s*:\s*str)?\s*=\s*['\"](\d+\.\d+\.\d+)['\"]", re.MULTILINE)
MAX_AGENTS_MD_BYTES = 4096
INLINE_AT_EXPANSION_RE = re.compile(r"@\[[^\]]*\]\([^)]*\)")
SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
SAFE_MD_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\.md$")
REQUIRED_GOVERNANCE_SKILLS = ("dokitool-dev-delivery", "dokitool-independent-review")
SHARED_HIGH_RISK_REF = ".agents/references/high-risk-boundaries.md"
FORBIDDEN_TOP_LEVEL_AGENT_DIRS = frozenset(
    {
        ".agent",
        "_agents",
        "_agent",
        "plugins",
        "sidecars",
        ".antigravity-plugin",
        ".gemini-plugin",
        ".claude-plugin",
    }
)
FORBIDDEN_NESTED_PLUGIN_DIRS = frozenset(
    {
        ".antigravity-plugin",
        ".gemini-plugin",
        ".claude-plugin",
    }
)
FORBIDDEN_AUTO_EXEC_BASENAMES = frozenset(
    {
        ".mcp.json",
        "hooks.json",
        "mcp_config.json",
        "sidecar.json",
        "workflows.json",
        "workflow.json",
        "gemini-extension.json",
    }
)
FORBIDDEN_REGISTRY_BASENAMES = frozenset({"plugins.json", "skills.json", "rules.json"})

DESENSITIZATION_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("macos-home-path", re.compile(r"(?<![A-Za-z0-9._/-])/Users/[A-Za-z0-9._-]+(?:/|(?![A-Za-z0-9._-]))")),
    ("linux-home-path", re.compile(r"(?<![A-Za-z0-9._/-])/home/[A-Za-z0-9._-]+(?:/|(?![A-Za-z0-9._-]))")),
    (
        "windows-user-path",
        re.compile(
            r"(?i)(?:[A-Z]:(?:\\{1,2}|/)Users(?:\\{1,2}|/)[A-Za-z0-9._-]+(?:\\{1,2}|/|(?![A-Za-z0-9._-]))"
            r"|\\{2,4}[A-Za-z0-9._-]+\\{1,2}Users\\{1,2}[A-Za-z0-9._-]+(?:\\{1,2}|(?![A-Za-z0-9._-])))"
        ),
    ),
    (
        "file-uri",
        re.compile(
            r"(?i)\bfile://(?:/|\\|localhost(?![A-Za-z0-9._-])|~[/\\]|%2f"
            r"|[A-Za-z]:[/\\][^\s`'\"<>)\]]+"
            r"|[A-Za-z0-9._-]+[/\\][^\s`'\"<>)\]]+)"
        ),
    ),
    ("gemini-dir", re.compile(r"(?i)(?:^|[\s`'\"(/\\~])\.gemini[/\\]")),
    (
        "agent-session-path",
        re.compile(
            r"(?i)(?:\bbrain[/\\][0-9a-f]{8}-[0-9a-f]{4}-"
            r"|[/\\]\.system_generated[/\\]logs[/\\]"
            r"|[/\\]antigravity[/\\]brain[/\\])"
        ),
    ),
    (
        "local-private-dir",
        re.compile(r"(?i)(?<![A-Za-z0-9_-])(?:ops-private|dev-loopback-extension)(?:[/\\]|(?![A-Za-z0-9_-]))"),
    ),
    ("local-proxy-port", re.compile(r"127\.0\.0\.1:7897")),
    (
        "raw-bearer-token",
        re.compile(
            r"(?i)(?:Authorization:\s*Bearer\s+"
            r"(?!<|\$|EXAMPLE|YOUR|TOKEN|REDACTED|PLACEHOLDER|DUMMY|FAKE|TEST[_-])[A-Za-z0-9._~+/=-]{24,}"
            r"|\bBearer\s+(?!<|\$|EXAMPLE|YOUR|TOKEN|REDACTED|PLACEHOLDER|DUMMY|FAKE|TEST[_-])"
            r"(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}"
            r"|(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{24,}))"
        ),
    ),
)


def _git_tracked_files(root: Path, pathspecs: Sequence[str] = ()) -> Tuple[Optional[List[str]], Optional[str]]:
    """Return sorted Git-tracked POSIX paths iff ``root`` itself is that Git repo's toplevel.

    Supports both standard checkouts and Git worktrees while preventing temporary test
    directories nested inside a parent repository from inheriting the parent's index.
    Returns ``(None, None)`` when ``root`` is not a Git repository root, and ``(None, err)``
    if ``root`` IS a Git root but ``git ls-files`` fails (fail-closed).
    """
    resolved_root = root.resolve()
    try:
        top = subprocess.run(
            ["git", "-c", f"safe.directory={resolved_root.as_posix()}", "rev-parse", "--show-toplevel"],
            cwd=resolved_root,
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        return None, None
    if top.returncode != 0 or not top.stdout.strip():
        return None, None
    if Path(top.stdout.strip()).resolve() != resolved_root:
        return None, None

    cmd = [
        "git",
        "-c",
        f"safe.directory={resolved_root.as_posix()}",
        "-c",
        "core.quotepath=false",
        "ls-files",
        "-z",
    ]
    if pathspecs:
        cmd.append("--")
        cmd.extend(pathspecs)
    try:
        proc = subprocess.run(cmd, cwd=resolved_root, capture_output=True, check=False)
    except OSError as exc:
        return None, f"git ls-files failed: {exc}"
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        return None, f"git ls-files failed: {stderr or proc.returncode}"

    entries: List[str] = []
    for raw in proc.stdout.split(b"\x00"):
        if not raw:
            continue
        entries.append(raw.decode("utf-8", errors="surrogateescape"))
    return sorted(set(entries)), None


def _has_symlink_in_rel_path(root: Path, rel_posix: str) -> bool:
    cur = root
    for part in PurePosixPath(rel_posix).parts:
        cur = cur / part
        if cur.is_symlink() or (hasattr(cur, "is_junction") and cur.is_junction()):
            return True
    return False


def _read_strict_utf8_regular_file(
    root: Path, rel_posix: str
) -> Tuple[Optional[bytes], Optional[str], Optional[str]]:
    """Fail-closed reader rejecting symlinks, missing files, directories, NUL bytes, and non-UTF-8."""
    if not rel_posix or "\\" in rel_posix or rel_posix.startswith("/"):
        return None, None, f"invalid path {rel_posix!r}"
    rel = PurePosixPath(rel_posix)
    if any(part in ("", ".", "..") for part in rel.parts):
        return None, None, f"invalid path {rel_posix!r}"
    if _has_symlink_in_rel_path(root, rel_posix):
        return None, None, f"{rel_posix}: symlink or symlink ancestor is forbidden"
    path = root / rel
    if not path.exists():
        return None, None, f"{rel_posix}: missing from working tree"
    if not path.is_file():
        return None, None, f"{rel_posix}: not a regular file"
    resolved_root = root.resolve()
    try:
        path.resolve().relative_to(resolved_root)
    except ValueError:
        return None, None, f"{rel_posix}: resolves outside repository root"
    try:
        raw = path.read_bytes()
    except OSError as exc:
        return None, None, f"{rel_posix}: unreadable ({exc})"
    if b"\x00" in raw:
        return None, None, f"{rel_posix}: contains NUL byte (binary/non-text file forbidden)"
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        return None, None, f"{rel_posix}: invalid UTF-8 ({exc})"
    return raw, text, None


def _collect_synthetic_tree_rel_paths(root: Path, sub_rel: str) -> Tuple[List[str], List[str]]:
    """Collect repo-relative POSIX paths under ``root / sub_rel`` without following symlinks."""
    base = root / sub_rel
    if base.is_symlink() or (hasattr(base, "is_junction") and base.is_junction()):
        return [], [f"{sub_rel}: symlink directory is forbidden"]
    if not base.exists():
        return [], []
    if not base.is_dir():
        return [sub_rel], []
    found: List[str] = []
    errors: List[str] = []
    stack: List[Path] = [base]
    while stack:
        current = stack.pop()
        try:
            children = sorted(current.iterdir(), key=lambda p: p.name)
        except OSError as exc:
            errors.append(f"{current.relative_to(root).as_posix()}: unreadable directory ({exc})")
            continue
        for child in children:
            rel_str = child.relative_to(root).as_posix()
            if child.is_symlink() or (hasattr(child, "is_junction") and child.is_junction()):
                found.append(rel_str)
                continue
            if child.is_dir():
                stack.append(child)
            else:
                found.append(rel_str)
    return sorted(set(found)), errors


def _read_text(path: Path) -> Optional[str]:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return None


def _read_json(path: Path) -> Tuple[Optional[Any], Optional[str]]:
    raw = _read_text(path)
    if raw is None:
        return None, f"Unable to read {path}"
    try:
        return json.loads(raw), None
    except json.JSONDecodeError as exc:
        return None, f"Invalid JSON in {path}: {exc}"


def _load_upstream_watch(root: Path):
    watch_path = root / "scripts/check-upstream-updates.py"
    if not watch_path.is_file():
        watch_path = Path(__file__).resolve().with_name("check-upstream-updates.py")
    spec = importlib.util.spec_from_file_location("dokitool_ssot_upstream_watch", watch_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {watch_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _read_product_version(root: Path) -> Tuple[Optional[str], Optional[str]]:
    ver_rel = Path("VERSION")
    raw = _read_text(root / ver_rel)
    if raw is None:
        return None, f"missing or unreadable root {ver_rel.as_posix()} product version SSOT"
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    if len(lines) != 1 or not SEMVER_RE.fullmatch(lines[0]):
        return None, f"{ver_rel.as_posix()}: invalid semver product version {raw.strip()!r}"
    return lines[0], None


def check_extension_and_web_ssot(root: Path) -> Tuple[Dict[str, str], List[str]]:
    violations: List[str] = []
    product_ver, prod_err = _read_product_version(root)
    if prod_err or product_ver is None:
        violations.append(f"[product-ssot] {prod_err}")

    meta_rel = Path("frontend/src/core/extensionReleaseMeta.json")
    meta, err = _read_json(root / meta_rel)
    if err or not isinstance(meta, dict):
        violations.append(f"[ext-ssot] {err or 'extensionReleaseMeta.json must be a JSON object'}")
        return {}, violations

    ext_ver = meta.get("version")
    ext_id = meta.get("extensionId")
    if not isinstance(ext_ver, str) or not SEMVER_RE.fullmatch(ext_ver):
        violations.append(f"[ext-ssot] {meta_rel.as_posix()}: invalid semver version {ext_ver!r}")
    if not isinstance(ext_id, str) or not EXT_ID_RE.fullmatch(ext_id):
        violations.append(f"[ext-ssot] {meta_rel.as_posix()}: invalid extensionId {ext_id!r}")
    if violations:
        return {}, violations

    assert product_ver is not None
    pkg_rel = Path("frontend/package.json")
    pkg, pkg_err = _read_json(root / pkg_rel)
    if pkg_err or not isinstance(pkg, dict):
        violations.append(f"[ext-ssot] {pkg_err or 'frontend/package.json must be a JSON object'}")
    else:
        if pkg.get("name") != "dokitool-web":
            violations.append(f"[ext-ssot] {pkg_rel.as_posix()}: name must be 'dokitool-web', got {pkg.get('name')!r}")
        if pkg.get("version") != product_ver:
            violations.append(
                f"[ext-ssot] {pkg_rel.as_posix()}: version {pkg.get('version')!r} != VERSION product_version {product_ver!r}"
            )
        deps = pkg.get("dependencies") if isinstance(pkg.get("dependencies"), dict) else {}
        dev_deps = pkg.get("devDependencies") if isinstance(pkg.get("devDependencies"), dict) else {}
        for req_dep in ("mediabunny", "@fortawesome/fontawesome-free"):
            if req_dep not in deps:
                violations.append(f"[ext-ssot] {pkg_rel.as_posix()}: runtime bundle dep {req_dep!r} must be in dependencies")
            if req_dep in dev_deps:
                violations.append(f"[ext-ssot] {pkg_rel.as_posix()}: {req_dep!r} must not remain in devDependencies")

    lock_rel = Path("frontend/package-lock.json")
    lock, lock_err = _read_json(root / lock_rel)
    if lock_err or not isinstance(lock, dict):
        violations.append(f"[ext-ssot] {lock_err or 'frontend/package-lock.json must be a JSON object'}")
    else:
        if lock.get("name") != "dokitool-web" or lock.get("version") != product_ver:
            violations.append(
                f"[ext-ssot] {lock_rel.as_posix()}: top-level name/version ({lock.get('name')!r}, {lock.get('version')!r}) "
                f"!= ('dokitool-web', {product_ver!r})"
            )
        root_pkg = (lock.get("packages") or {}).get("") if isinstance(lock.get("packages"), dict) else None
        if not isinstance(root_pkg, dict) or root_pkg.get("name") != "dokitool-web" or root_pkg.get("version") != product_ver:
            violations.append(
                f"[ext-ssot] {lock_rel.as_posix()}: packages[''] name/version mismatch against ('dokitool-web', {product_ver!r})"
            )

    readme_rel = Path("README.md")
    readme_text = _read_text(root / readme_rel)
    if readme_text is not None:
        badge_match = re.search(r"Chrome_MV3-v(\d+\.\d+\.\d+)-", readme_text)
        if badge_match and badge_match.group(1) != ext_ver:
            violations.append(
                f"[ext-ssot] {readme_rel.as_posix()}: Chrome_MV3 badge v{badge_match.group(1)} != extension version v{ext_ver}"
            )

    ext_doc_rel = Path("docs/EXTENSION.md")
    ext_doc_text = _read_text(root / ext_doc_rel)
    if ext_doc_text is not None:
        for label, pat in (
            ("title", r"^#\s+[^\n]*?Chrome MV3[^\n]*?`v(\d+\.\d+\.\d+)`"),
            ("current-version", r"当前版本\s*\*\*`v(\d+\.\d+\.\d+)`\*\*"),
        ):
            m = re.search(pat, ext_doc_text, re.MULTILINE)
            if m and m.group(1) != ext_ver:
                violations.append(
                    f"[ext-ssot] {ext_doc_rel.as_posix()} ({label}): v{m.group(1)} != extension version v{ext_ver}"
                )

    baseline_rel = Path("frontend/src/core/extensionReleaseBaseline.json")
    baseline, base_err = _read_json(root / baseline_rel)
    baseline_ver = ""
    if base_err or not isinstance(baseline, dict):
        violations.append(
            f"[ext-baseline-ssot] {base_err or 'extensionReleaseBaseline.json must be a JSON object'}"
        )
    else:
        if baseline.get("schema_version") != 1:
            violations.append(
                f"[ext-baseline-ssot] {baseline_rel.as_posix()}: schema_version must be 1, got {baseline.get('schema_version')!r}"
            )
        raw_base_ver = baseline.get("released_extension_version")
        if not isinstance(raw_base_ver, str) or not SEMVER_RE.fullmatch(raw_base_ver):
            violations.append(
                f"[ext-baseline-ssot] {baseline_rel.as_posix()}: invalid released_extension_version {raw_base_ver!r}"
            )
        else:
            baseline_ver = raw_base_ver
            ext_tuple = tuple(int(p) for p in ext_ver.split("."))
            base_tuple = tuple(int(p) for p in baseline_ver.split("."))
            if ext_tuple < base_tuple:
                violations.append(
                    f"[ext-baseline-ssot] extension version {ext_ver} regressed below released baseline {baseline_ver}"
                )
        raw_base_tag = baseline.get("released_tag")
        if not isinstance(raw_base_tag, str) or not re.fullmatch(r"v\d+\.\d+\.\d+", raw_base_tag):
            violations.append(
                f"[ext-baseline-ssot] {baseline_rel.as_posix()}: invalid released_tag {raw_base_tag!r}"
            )
        raw_base_sha = baseline.get("released_source_sha")
        if not isinstance(raw_base_sha, str) or not re.fullmatch(r"[0-9a-f]{40}", raw_base_sha):
            violations.append(
                f"[ext-baseline-ssot] {baseline_rel.as_posix()}: invalid released_source_sha {raw_base_sha!r}"
            )
        for hash_key in ("released_zip_sha256", "content_sha256", "logic_sha256"):
            hv = baseline.get(hash_key)
            if not isinstance(hv, str) or not re.fullmatch(r"[0-9a-f]{64}", hv):
                violations.append(
                    f"[ext-baseline-ssot] {baseline_rel.as_posix()}: invalid {hash_key} {hv!r}"
                )

    summary_out = {
        "product_version": product_ver,
        "extension_version": ext_ver,
        "extension_id": ext_id,
    }
    if baseline_ver:
        summary_out["extension_baseline_version"] = baseline_ver
    return summary_out, violations


def check_mediabunny_parity(root: Path) -> Tuple[Dict[str, str], List[str]]:
    violations: List[str] = []
    pkg, err = _read_json(root / "frontend/package.json")
    if err or not isinstance(pkg, dict):
        return {}, [f"[mediabunny-ssot] {err or 'invalid frontend/package.json'}"]
    deps = pkg.get("dependencies") if isinstance(pkg.get("dependencies"), dict) else {}
    raw_ver = deps.get("mediabunny")
    if not isinstance(raw_ver, str):
        return {}, ["[mediabunny-ssot] frontend/package.json dependencies.mediabunny is missing"]
    mb_ver = raw_ver.lstrip("^~").strip()
    if not SEMVER_RE.fullmatch(mb_ver):
        return {}, [f"[mediabunny-ssot] invalid mediabunny semver {raw_ver!r}"]

    notice_text = _read_text(root / "NOTICE")
    if notice_text is None:
        violations.append("[mediabunny-ssot] unable to read NOTICE")
    elif f"Mediabunny {mb_ver}" not in notice_text or f"mediabunny/tree/v{mb_ver}" not in notice_text:
        violations.append(f"[mediabunny-ssot] NOTICE does not match Mediabunny {mb_ver}")

    mpl_rel = Path("frontend/public/licenses/mediabunny-MPL-2.0.txt")
    if not (root / mpl_rel).is_file():
        violations.append(f"[mediabunny-ssot] missing {mpl_rel.as_posix()} license text")

    return {"mediabunny_version": mb_ver}, violations


def check_go_toolchain_parity(root: Path) -> Tuple[Dict[str, str], List[str]]:
    violations: List[str] = []
    gomod_text = _read_text(root / "backend/go.mod")
    if gomod_text is None:
        return {}, ["[go-ssot] unable to read backend/go.mod"]
    matches = GO_TOOLCHAIN_RE.findall(gomod_text)
    if len(matches) != 1:
        return {}, ["[go-ssot] backend/go.mod must declare a single exact 'toolchain goX.Y.Z' directive"]
    go_ver = matches[0]

    wf_rel = Path(".github/workflows/release-build.yml")
    wf_text = _read_text(root / wf_rel)
    if wf_text is None:
        violations.append(f"[go-ssot] unable to read {wf_rel.as_posix()}")
    else:
        if "go-version-file: backend/go.mod" not in wf_text:
            violations.append(f"[go-ssot] {wf_rel.as_posix()} must use 'go-version-file: backend/go.mod'")
        if re.search(r"^\s*go-version\s*:", wf_text, re.MULTILINE):
            violations.append(f"[go-ssot] {wf_rel.as_posix()} must not hardcode 'go-version:'")
        if re.search(r"grep\s+-F\s+['\"]go\d+\.\d+", wf_text):
            violations.append(f"[go-ssot] {wf_rel.as_posix()} must not hardcode a Go version in grep check")
        if not re.search(r"CGO_ENABLED:\s*['\"]?0['\"]?", wf_text):
            violations.append(f"[go-ssot] {wf_rel.as_posix()} build step must set CGO_ENABLED: '0'")
        if "github.ref == 'refs/heads/main'" not in wf_text:
            violations.append(f"[go-ssot] {wf_rel.as_posix()} must restrict execution to refs/heads/main")
        if re.search(r"^\s*push\s*:", wf_text, re.MULTILINE):
            violations.append(
                f"[go-ssot] {wf_rel.as_posix()} must not auto-publish on push (use explicit workflow_dispatch)"
            )
        if "git merge-base --is-ancestor" not in wf_text:
            violations.append(
                f"[go-ssot] {wf_rel.as_posix()} must verify target SHA is an ancestor of refs/remotes/origin/main"
            )

    return {"go_toolchain": go_ver}, violations


def check_upstream_runtime_pins(root: Path) -> Tuple[Dict[str, Any], List[str]]:
    try:
        watch = _load_upstream_watch(root)
        pinned = watch.verify_local_pin_consistency(root)
        return {"runtime_pins": pinned, "runtime_lock_files": len(watch.LOCK_FILES)}, []
    except Exception as exc:
        return {}, [f"[runtime-pins] {exc}"]


def check_agent_version_ssot(root: Path) -> Tuple[Dict[str, str], List[str]]:
    violations: List[str] = []
    sec_rel = Path("tools/dokitool-agent/security.py")
    cli_rel = Path("tools/dokitool-agent/dokitool_agent.py")
    mcp_rel = Path("tools/dokitool-agent/mcp_server.py")

    sec_text = _read_text(root / sec_rel)
    if sec_text is None:
        return {}, [f"[agent-ssot] unable to read {sec_rel.as_posix()}"]
    ver_matches = AGENT_VER_RE.findall(sec_text)
    if len(ver_matches) != 1:
        return {}, [f"[agent-ssot] {sec_rel.as_posix()} must define a single AGENT_VERSION constant"]
    agent_ver = ver_matches[0]

    cli_text = _read_text(root / cli_rel)
    if cli_text is None or "AGENT_VERSION" not in cli_text:
        violations.append(f"[agent-ssot] {cli_rel.as_posix()} must import and reuse AGENT_VERSION")

    mcp_text = _read_text(root / mcp_rel)
    if mcp_text is None or "AGENT_VERSION" not in mcp_text:
        violations.append(f"[agent-ssot] {mcp_rel.as_posix()} must import and reuse AGENT_VERSION")
    elif re.search(r'"version"\s*:\s*"\d+\.\d+\.\d+"', mcp_text):
        violations.append(f"[agent-ssot] {mcp_rel.as_posix()} must not hardcode a literal serverInfo version string")

    product_ver, prod_err = _read_product_version(root)
    if not prod_err and product_ver is not None and agent_ver != product_ver:
        violations.append(
            f"[agent-ssot] {sec_rel.as_posix()} AGENT_VERSION {agent_ver!r} != VERSION product_version {product_ver!r}"
        )

    pyproj_rel = Path("tools/dokitool-agent/pyproject.toml")
    pyproj_text = _read_text(root / pyproj_rel)
    if pyproj_text is None:
        violations.append(f"[agent-ssot] missing {pyproj_rel.as_posix()}")
    else:
        if re.search(r'^\s*version\s*=\s*["\']\d+\.\d+\.\d+["\']', pyproj_text, re.MULTILINE):
            violations.append(
                f"[agent-ssot] {pyproj_rel.as_posix()} must use dynamic AGENT_VERSION instead of a literal version string"
            )
        if not re.search(r'^\s*dependencies\s*=\s*\[\s*\]\s*$', pyproj_text, re.MULTILINE):
            violations.append(
                f"[agent-ssot] {pyproj_rel.as_posix()} must keep zero third-party runtime dependencies (dependencies = [])"
            )
        if 'dokitool_agent.security.AGENT_VERSION' not in pyproj_text:
            violations.append(
                f"[agent-ssot] {pyproj_rel.as_posix()} must dynamically read version from dokitool_agent.security.AGENT_VERSION"
            )
        if 'dokitool-agent = "dokitool_agent.cli:main"' not in pyproj_text:
            violations.append(
                f"[agent-ssot] {pyproj_rel.as_posix()} must declare console script dokitool-agent = \"dokitool_agent.cli:main\""
            )

    return {"agent_version": agent_ver}, violations


def check_public_docs_desensitization(root: Path) -> Tuple[Dict[str, int], List[str]]:
    violations: List[str] = []
    targets: List[Path] = []
    tracked_all, git_err = _git_tracked_files(root)
    if git_err is not None:
        violations.append(f"[docs-desensitize] {git_err}")

    for rel in (
        Path("README.md"),
        Path("NOTICE"),
        Path("SECURITY.md"),
        Path("CHANGELOG.md"),
        Path("frontend/public/llms.txt"),
        Path("frontend/public/llms-full.txt"),
        Path(".github/PULL_REQUEST_TEMPLATE.md"),
    ):
        candidate = root / rel
        if candidate.is_file():
            targets.append(candidate)
    issue_tpl_dir = root / ".github/ISSUE_TEMPLATE"
    if issue_tpl_dir.is_dir():
        targets.extend(sorted(p for p in issue_tpl_dir.rglob("*") if p.is_file()))

    if tracked_all is not None:
        doc_prefixes = ("docs/", "tools/dokitool-agent/", "scripts/", "backend/docs/")
        for rel_str in tracked_all:
            if rel_str.startswith(doc_prefixes) and rel_str.endswith(".md"):
                targets.append(root / rel_str)
    else:
        for folder in (root / "docs", root / "tools/dokitool-agent", root / "scripts", root / "backend/docs"):
            if folder.is_dir():
                targets.extend(sorted(p for p in folder.rglob("*.md") if p.is_file()))

    seen_non_gov: Set[Path] = set()
    scanned_count = 0
    for path in targets:
        if path in seen_non_gov:
            continue
        seen_non_gov.add(path)
        scanned_count += 1
        text = _read_text(path)
        rel_str = path.relative_to(root).as_posix()
        if text is None:
            violations.append(f"[docs-desensitize] unable to read {rel_str}")
            continue
        for label, pattern in DESENSITIZATION_PATTERNS:
            if pattern.search(text):
                violations.append(f"[docs-desensitize] {rel_str} matched prohibited pattern '{label}'")

    # Governed AI files (AGENTS.md + all files under .agents/): strictly fail-closed on
    # symlinks, missing working-tree files, NUL bytes, and non-UTF-8 (never silently skip).
    gov_rel_paths: List[str] = []
    if tracked_all is not None:
        for rel_str in tracked_all:
            if rel_str == "AGENTS.md" or rel_str.startswith(".agents/"):
                gov_rel_paths.append(rel_str)
    else:
        agents_md = root / "AGENTS.md"
        if agents_md.exists() or agents_md.is_symlink():
            gov_rel_paths.append("AGENTS.md")
        syn_agents, syn_errs = _collect_synthetic_tree_rel_paths(root, ".agents")
        for err in syn_errs:
            violations.append(f"[docs-desensitize] {err}")
        gov_rel_paths.extend(syn_agents)

    gov_scanned = 0
    for rel_str in sorted(set(gov_rel_paths)):
        gov_scanned += 1
        scanned_count += 1
        _, text, read_err = _read_strict_utf8_regular_file(root, rel_str)
        if read_err is not None or text is None:
            violations.append(f"[docs-desensitize] {read_err or f'unable to read {rel_str}'}")
            continue
        for label, pattern in DESENSITIZATION_PATTERNS:
            if pattern.search(text):
                violations.append(f"[docs-desensitize] {rel_str} matched prohibited pattern '{label}'")

    return {"docs_scanned": scanned_count, "governance_docs_scanned": gov_scanned}, violations


def check_platform_catalog_ssot(root: Path) -> Tuple[Dict[str, Any], List[str]]:
    violations: List[str] = []
    catalog_rel = Path("backend/config/platforms.json")
    catalog, cat_err = _read_json(root / catalog_rel)
    if cat_err or not isinstance(catalog, list) or not catalog:
        return {}, [f"[platform-ssot] {cat_err or 'backend/config/platforms.json must be a non-empty JSON array'}"]

    catalog_ids: List[str] = []
    catalog_names: List[Tuple[str, str]] = []
    for entry in catalog:
        pid = entry.get("id") if isinstance(entry, dict) else None
        if not isinstance(pid, str) or not pid.strip():
            violations.append(f"[platform-ssot] {catalog_rel.as_posix()} contains an entry without valid 'id'")
            continue
        norm_id = pid.strip().lower()
        catalog_ids.append(norm_id)
        pname = entry.get("name") if isinstance(entry, dict) else None
        if isinstance(pname, str) and pname.strip():
            catalog_names.append((norm_id, pname.strip()))
    catalog_set = set(catalog_ids)

    samples_rel = Path("scripts/prod-smoke/samples.json")
    samples, samples_err = _read_json(root / samples_rel)
    if samples_err or not isinstance(samples, dict):
        violations.append(f"[platform-ssot] {samples_err or 'scripts/prod-smoke/samples.json must be a JSON object'}")
    else:
        raw_expected = samples.get("expected_platforms")
        if not isinstance(raw_expected, list):
            violations.append(f"[platform-ssot] {samples_rel.as_posix()}: expected_platforms must be a JSON array")
        else:
            expected_ids = [str(p).strip().lower() for p in raw_expected]
            if len(expected_ids) != len(set(expected_ids)):
                violations.append(f"[platform-ssot] {samples_rel.as_posix()}: expected_platforms contains duplicates")
            expected_set = set(expected_ids)
            missing_in_samples = sorted(catalog_set - expected_set)
            extra_in_samples = sorted(expected_set - catalog_set)
            if missing_in_samples or extra_in_samples:
                violations.append(
                    f"[platform-ssot] {samples_rel.as_posix()} expected_platforms drift vs {catalog_rel.as_posix()}: "
                    f"missing={missing_in_samples} extra={extra_in_samples}"
                )
        sample_entries = samples.get("platforms")
        if not isinstance(sample_entries, dict):
            violations.append(f"[platform-ssot] {samples_rel.as_posix()}: platforms must be a JSON object")
        else:
            for pid in sorted(catalog_set):
                entry = sample_entries.get(pid)
                url = entry.get("url") if isinstance(entry, dict) else None
                if not isinstance(url, str) or not url.startswith(("http://", "https://")):
                    violations.append(
                        f"[platform-ssot] {samples_rel.as_posix()}: missing valid sample url for core platform {pid!r}"
                    )

    generic_rel = Path("backend/internal/platform/ytgeneric/generic_named.go")
    generic_text = _read_text(root / generic_rel)
    if generic_text is None:
        violations.append(f"[platform-ssot] unable to read {generic_rel.as_posix()}")
    else:
        for pid in sorted(catalog_set):
            yt_family = "twitter" if pid == "x" else pid
            if f'"-{yt_family}.*"' not in generic_text:
                violations.append(
                    f"[platform-ssot] {generic_rel.as_posix()}: GenericExtractorArgs missing exclusion \"-{yt_family}.*\" for {pid!r}"
                )
            if f'"{pid}":' not in generic_text:
                violations.append(
                    f"[platform-ssot] {generic_rel.as_posix()}: blockedNormalizedPlatforms missing {pid!r}"
                )
            if pid != "x" and f'"{yt_family}",' not in generic_text:
                violations.append(
                    f"[platform-ssot] {generic_rel.as_posix()}: blockedCoreExtractorFamilies missing {yt_family!r}"
                )

    def _contains_platform_name(text: str, pname: str) -> bool:
        prefix = r"(?<![A-Za-z0-9])" if pname[0].isascii() and pname[0].isalnum() else ""
        suffix = r"(?![A-Za-z0-9])" if pname[-1].isascii() and pname[-1].isalnum() else ""
        return bool(re.search(f"{prefix}{re.escape(pname)}{suffix}", text))

    index_rel = Path("frontend/index.html")
    if (root / index_rel).is_file() and catalog_names:
        index_text = _read_text(root / index_rel)
        if index_text is None:
            violations.append(f"[platform-ssot] unable to read {index_rel.as_posix()}")
        else:
            desc_match = re.search(r'<meta\s+name="description"\s+content="([^"]*)"', index_text)
            kw_match = re.search(r'<meta\s+name="keywords"\s+content="([^"]*)"', index_text)
            ld_match = re.search(r'<script\s+type="application/ld\+json">([\s\S]*?)</script>', index_text)
            meta_desc = desc_match.group(1) if desc_match else ""
            meta_kw = kw_match.group(1) if kw_match else ""
            app_desc = ""
            ld_invalid = False
            if ld_match:
                try:
                    ld_obj = json.loads(ld_match.group(1))
                    graph = ld_obj.get("@graph") if isinstance(ld_obj, dict) else []
                    for node in graph if isinstance(graph, list) else []:
                        if isinstance(node, dict) and node.get("@type") == "WebApplication":
                            app_desc = str(node.get("description") or "")
                            break
                except json.JSONDecodeError as exc:
                    ld_invalid = True
                    violations.append(f"[platform-ssot] {index_rel.as_posix()}: invalid JSON-LD ({exc})")
            if not ld_invalid and not app_desc:
                violations.append(f"[platform-ssot] {index_rel.as_posix()} missing JSON-LD WebApplication.description")
            for pid, pname in catalog_names:
                if not _contains_platform_name(meta_desc, pname):
                    violations.append(f"[platform-ssot] {index_rel.as_posix()} meta description missing core platform {pid!r} ({pname})")
                if not _contains_platform_name(meta_kw, pname):
                    violations.append(f"[platform-ssot] {index_rel.as_posix()} meta keywords missing core platform {pid!r} ({pname})")
                if app_desc and not _contains_platform_name(app_desc, pname):
                    violations.append(f"[platform-ssot] {index_rel.as_posix()} JSON-LD WebApplication.description missing core platform {pid!r} ({pname})")

    return {"core_platforms": len(catalog_set)}, violations


def _github_heading_slug(heading: str) -> str:
    s = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", heading)
    s = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", s)
    s = s.replace("`", "")
    s = s.strip().lower()
    out: List[str] = []
    for ch in s:
        if ch == " ":
            out.append("-")
        elif ch in ("-", "_"):
            out.append(ch)
        else:
            cat = unicodedata.category(ch)
            if cat and cat[0] in ("L", "N", "M"):
                out.append(ch)
    return "".join(out)


def _extract_markdown_anchors(text: str) -> Set[str]:
    cleaned = re.sub(r"```[\s\S]*?```", "", text)
    anchors: Set[str] = set()
    counts: Dict[str, int] = {}
    for m in re.finditer(r"^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$", cleaned, re.MULTILINE):
        base = _github_heading_slug(m.group(1))
        if not base:
            continue
        idx = counts.get(base, 0)
        counts[base] = idx + 1
        anchors.add(base if idx == 0 else f"{base}-{idx}")
    for m in re.finditer(r"<a\b[^>]*\b(?:id|name)=[\"']([^\"']+)[\"']", cleaned, re.IGNORECASE):
        anchors.add(m.group(1).strip().lower())
    return anchors


def check_docs_internal_links(root: Path) -> Tuple[Dict[str, int], List[str]]:
    """Verify relative local Markdown links and #fragment heading anchors resolve cleanly."""
    violations: List[str] = []
    targets: List[Path] = []
    tracked_all, git_err = _git_tracked_files(root)
    if git_err is not None:
        violations.append(f"[docs-links] {git_err}")

    for rel in (Path("README.md"), Path("CHANGELOG.md"), Path("SECURITY.md"), Path("AGENTS.md")):
        candidate = root / rel
        if candidate.is_file():
            targets.append(candidate)
    if tracked_all is not None:
        link_prefixes = ("docs/", "tools/dokitool-agent/", "scripts/", ".agents/")
        for rel_str in tracked_all:
            if rel_str.startswith(link_prefixes) and rel_str.endswith(".md"):
                candidate = root / rel_str
                if candidate.is_file():
                    targets.append(candidate)
    else:
        for folder in (root / "docs", root / "tools/dokitool-agent", root / "scripts", root / ".agents"):
            if folder.is_dir():
                targets.extend(sorted(p for p in folder.rglob("*.md") if p.is_file()))

    resolved_root = root.resolve()
    links_checked = 0
    anchors_checked = 0
    anchor_cache: Dict[Path, Set[str]] = {}
    md_link_re = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")

    def _get_anchors(md_path: Path) -> Optional[Set[str]]:
        if md_path in anchor_cache:
            return anchor_cache[md_path]
        content = _read_text(md_path)
        if content is None:
            return None
        parsed = _extract_markdown_anchors(content)
        anchor_cache[md_path] = parsed
        return parsed

    for path in targets:
        text = _read_text(path)
        rel_str = path.relative_to(root).as_posix()
        if text is None:
            violations.append(f"[docs-links] unable to read {rel_str}")
            continue
        cleaned = re.sub(r"```[\s\S]*?```", "", text)
        cleaned = re.sub(r"`[^`\n]+`", "", cleaned)
        for m in md_link_re.finditer(cleaned):
            raw_target = m.group(1).strip()
            if not raw_target:
                continue
            if raw_target.startswith("<") and ">" in raw_target:
                raw_target = raw_target[1:raw_target.index(">")].strip()
            else:
                raw_target = raw_target.split()[0]
            if not raw_target or raw_target.startswith(("http://", "https://", "mailto:", "data:")):
                continue

            if "#" in raw_target:
                before_hash, frag_raw = raw_target.split("#", 1)
                frag = unquote(frag_raw).strip().lower()
            else:
                before_hash, frag = raw_target, ""
            path_part = before_hash.split("?", 1)[0].strip()

            if path_part:
                links_checked += 1
                resolved = (path.parent / path_part).resolve()
                try:
                    resolved.relative_to(resolved_root)
                except ValueError:
                    violations.append(f"[docs-links] {rel_str}: relative link {raw_target!r} escapes repository root")
                    continue
                if not resolved.exists():
                    violations.append(f"[docs-links] {rel_str}: broken relative link {raw_target!r}")
                    continue
            else:
                resolved = path.resolve()

            if frag and resolved.is_file() and resolved.suffix.lower() == ".md":
                anchors_checked += 1
                anchors = _get_anchors(resolved)
                if anchors is None:
                    violations.append(f"[docs-links] {rel_str}: unable to read anchor target for {raw_target!r}")
                elif frag not in anchors:
                    violations.append(f"[docs-links] {rel_str}: broken heading anchor {raw_target!r}")

    return {"docs_links_checked": links_checked, "docs_anchors_checked": anchors_checked}, violations


def _extract_ts_string_array(text: str, const_name: str) -> Optional[List[str]]:
    m = re.search(
        rf"const\s+{re.escape(const_name)}\b[^=]*=\s*(?:new\s+Set(?:<[^>]+>)?\(\s*)?\[([\s\S]*?)\]",
        text,
    )
    if not m:
        return None
    return re.findall(r'"([^"]+)"', m.group(1))


def _extract_platform_cdn_hosts(text: str) -> Tuple[Optional[List[str]], Optional[List[str]]]:
    m = re.search(r"const\s+PLATFORM_CDN_GROUPS\b[^=]*=\s*\[([\s\S]*?)\]\s*as\s+const;", text)
    if not m:
        return None, None
    body = m.group(1)
    wildcards: List[str] = []
    exacts: List[str] = []
    for arr_match in re.finditer(r"(?:httpsHosts|httpHosts)\s*:\s*\[([\s\S]*?)\]", body):
        for host in re.findall(r'"([^"]+)"', arr_match.group(1)):
            h = host.strip().lower()
            if h.startswith("*."):
                wildcards.append(h[2:])
            elif h:
                exacts.append(h)
    return sorted(set(wildcards)), sorted(set(exacts))


def check_cross_surface_cdn_host_parity(root: Path) -> Tuple[Dict[str, Any], List[str]]:
    """Verify cross-language CDN/Referer/G6 host-policy parity across Go, TS, MV3 DNR, and Agent."""
    violations: List[str] = []
    policy_rel = Path("scripts/cdn-host-policy.json")
    policy, err = _read_json(root / policy_rel)
    if err or not isinstance(policy, dict):
        return {}, [f"[cdn-ssot] {err or 'scripts/cdn-host-policy.json must be a JSON object'}"]

    g6 = policy.get("g6_host_classification")
    ref_policies = policy.get("referer_policies")
    vectors = policy.get("parity_vectors")
    if not isinstance(g6, dict) or not isinstance(ref_policies, dict) or not isinstance(vectors, dict):
        return {}, [f"[cdn-ssot] {policy_rel.as_posix()} missing g6_host_classification/referer_policies/parity_vectors"]

    pure_suffixes = sorted(set(str(x).strip().lower() for x in (g6.get("pure_media_cdn_suffixes") or []) if str(x).strip()))
    pure_exact = sorted(set(str(x).strip().lower() for x in (g6.get("pure_media_cdn_exact_hosts") or []) if str(x).strip()))
    page_capable = sorted(set(str(x).strip().lower() for x in (g6.get("page_capable_redirect_hosts") or []) if str(x).strip()))
    pure_suffix_set = set(pure_suffixes)
    pure_exact_set = set(pure_exact)
    page_capable_set = set(page_capable)

    overlap_suffix = sorted(pure_suffix_set & page_capable_set)
    overlap_exact = sorted(pure_exact_set & page_capable_set)
    if overlap_suffix or overlap_exact:
        violations.append(
            f"[cdn-ssot] {policy_rel.as_posix()}: pure media CDN set overlaps page_capable_redirect_hosts: "
            f"suffix={overlap_suffix} exact={overlap_exact}"
        )

    # 1. Extension hostWhitelist.ts classification completeness
    wl_rel = Path("frontend/src/extension/hostWhitelist.ts")
    wl_text = _read_text(root / wl_rel)
    if wl_text is None:
        violations.append(f"[cdn-ssot] unable to read {wl_rel.as_posix()}")
    else:
        wl_wildcards, wl_exacts = _extract_platform_cdn_hosts(wl_text)
        if wl_wildcards is None or wl_exacts is None:
            violations.append(f"[cdn-ssot] {wl_rel.as_posix()}: unable to parse PLATFORM_CDN_GROUPS")
        else:
            unclassified_wildcards = sorted(set(wl_wildcards) - pure_suffix_set - page_capable_set)
            unclassified_exacts = sorted(set(wl_exacts) - pure_exact_set - pure_suffix_set - page_capable_set)
            if unclassified_wildcards:
                violations.append(
                    f"[cdn-ssot] {wl_rel.as_posix()}: unclassified wildcard CDN hosts (classify in {policy_rel.as_posix()}): "
                    f"{unclassified_wildcards}"
                )
            if unclassified_exacts:
                violations.append(
                    f"[cdn-ssot] {wl_rel.as_posix()}: unclassified exact CDN hosts (classify in {policy_rel.as_posix()}): "
                    f"{unclassified_exacts}"
                )
            stale_page_hosts = sorted(page_capable_set - set(wl_wildcards) - set(wl_exacts))
            if stale_page_hosts:
                violations.append(
                    f"[cdn-ssot] {policy_rel.as_posix()}: page_capable_redirect_hosts not present in {wl_rel.as_posix()}: "
                    f"{stale_page_hosts}"
                )

    # 2. Extension Guardrail G6 taskHistoryStore.ts parity + anti-overblocking guard
    g6_rel = Path("frontend/src/extension/bg/taskHistoryStore.ts")
    g6_text = _read_text(root / g6_rel)
    if g6_text is None:
        violations.append(f"[cdn-ssot] unable to read {g6_rel.as_posix()}")
    else:
        g6_suffixes = _extract_ts_string_array(g6_text, "BLOCKED_CDN_HOST_SUFFIXES")
        g6_exact = _extract_ts_string_array(g6_text, "BLOCKED_CDN_EXACT_HOSTS")
        if g6_suffixes is None or g6_exact is None:
            violations.append(f"[cdn-ssot] {g6_rel.as_posix()}: unable to parse BLOCKED_CDN_HOST_SUFFIXES/EXACT_HOSTS")
        else:
            g6_suffix_set = set(s.lower() for s in g6_suffixes)
            g6_exact_set = set(s.lower() for s in g6_exact)
            missing_g6 = sorted(pure_suffix_set - g6_suffix_set)
            extra_g6 = sorted(g6_suffix_set - pure_suffix_set)
            overblocked_g6 = sorted((g6_suffix_set | g6_exact_set) & page_capable_set)
            if missing_g6:
                violations.append(f"[cdn-ssot] {g6_rel.as_posix()}: BLOCKED_CDN_HOST_SUFFIXES missing pure CDN suffixes: {missing_g6}")
            if extra_g6:
                violations.append(f"[cdn-ssot] {g6_rel.as_posix()}: BLOCKED_CDN_HOST_SUFFIXES has unclassified entries: {extra_g6}")
            if overblocked_g6:
                violations.append(f"[cdn-ssot] {g6_rel.as_posix()}: G6 MUST NOT block page_capable_redirect_hosts: {overblocked_g6}")
            missing_exact = sorted(pure_exact_set - g6_exact_set)
            extra_exact = sorted(g6_exact_set - pure_exact_set)
            if missing_exact or extra_exact:
                violations.append(
                    f"[cdn-ssot] {g6_rel.as_posix()}: BLOCKED_CDN_EXACT_HOSTS drift: missing={missing_exact} extra={extra_exact}"
                )

    # 3. Extension DNR rule parity (dnrRules.ts)
    dnr_rel = Path("frontend/src/extension/dnrRules.ts")
    dnr_text = _read_text(root / dnr_rel)
    if dnr_text is None:
        violations.append(f"[cdn-ssot] unable to read {dnr_rel.as_posix()}")
    else:
        for const_name, pol_key in (
            ("RULE_1003_WEIBO_DOMAINS", "weibo"),
            ("RULE_1004_BILIBILI_DOMAINS", "bilibili"),
            ("RULE_1009_TIKTOK_DOMAINS", "tiktok"),
        ):
            actual = _extract_ts_string_array(dnr_text, const_name)
            expected = list((ref_policies.get(pol_key) or {}).get("dnr_domains") or [])
            if actual is None or sorted(actual) != sorted(expected):
                violations.append(
                    f"[cdn-ssot] {dnr_rel.as_posix()}: {const_name} {actual!r} != SSOT {expected!r}"
                )
        for ak_filter in (ref_policies.get("bilibili") or {}).get("akamai_dnr_filters") or []:
            if f'urlFilter: "{ak_filter}"' not in dnr_text:
                violations.append(f"[cdn-ssot] {dnr_rel.as_posix()}: missing Bilibili Akamai DNR urlFilter {ak_filter!r}")

    # 4. Shared TS cdnTransportHints.ts parity
    hints_rel = Path("frontend/src/core/media/cdnTransportHints.ts")
    hints_text = _read_text(root / hints_rel)
    if hints_text is None:
        violations.append(f"[cdn-ssot] unable to read {hints_rel.as_posix()}")
    else:
        bili_ts = _extract_ts_string_array(hints_text, "REFERER_PROTECTED_AUDIO_HOST_SUFFIXES")
        expected_bili_ts = list((ref_policies.get("bilibili") or {}).get("ts_protected_suffixes") or [])
        if bili_ts is None or sorted(bili_ts) != sorted(expected_bili_ts):
            violations.append(f"[cdn-ssot] {hints_rel.as_posix()}: REFERER_PROTECTED_AUDIO_HOST_SUFFIXES {bili_ts!r} != {expected_bili_ts!r}")
        weibo_ts = _extract_ts_string_array(hints_text, "REFERER_BLOCKED_WEB_IMAGE_HOST_SUFFIXES")
        expected_weibo_ts = list((ref_policies.get("weibo") or {}).get("ts_image_blocked_suffixes") or [])
        if weibo_ts is None or sorted(weibo_ts) != sorted(expected_weibo_ts):
            violations.append(f"[cdn-ssot] {hints_rel.as_posix()}: REFERER_BLOCKED_WEB_IMAGE_HOST_SUFFIXES {weibo_ts!r} != {expected_weibo_ts!r}")
        for required_expr in ('host.startsWith("upos-")', 'host.includes("bili")', 'lowerPath.includes("/upgcxcode/")'):
            if required_expr not in hints_text:
                violations.append(f"[cdn-ssot] {hints_rel.as_posix()}: Bilibili Akamai matcher missing {required_expr!r}")

    # 5. Go backend suffix parity (read-only verification of canonical backend rules)
    go_checks = (
        (Path("backend/internal/platform/bilibili/adapter.go"), (ref_policies.get("bilibili") or {}).get("go_dash_suffixes") or []),
        (Path("backend/internal/platform/weibo/public_media.go"), (ref_policies.get("weibo") or {}).get("go_video_suffixes") or []),
        (Path("backend/internal/platform/tiktok/play302.go"), (ref_policies.get("tiktok") or {}).get("go_media_suffixes") or []),
    )
    for go_rel, expected_suffixes in go_checks:
        go_text = _read_text(root / go_rel)
        if go_text is None:
            violations.append(f"[cdn-ssot] unable to read {go_rel.as_posix()}")
            continue
        for suffix in expected_suffixes:
            if f'"{suffix}"' not in go_text:
                violations.append(f"[cdn-ssot] {go_rel.as_posix()}: missing canonical suffix {suffix!r}")

    # 6. Python dokitool-agent/security.py executable parity vector check
    sec_rel = Path("tools/dokitool-agent/security.py")
    sec_path = root / sec_rel
    vectors_checked = 0
    if not sec_path.is_file():
        violations.append(f"[cdn-ssot] unable to read {sec_rel.as_posix()}")
    else:
        try:
            mod_name = f"dokitool_ssot_agent_security_{abs(hash(sec_path.resolve()))}"
            spec = importlib.util.spec_from_file_location(mod_name, sec_path)
            if spec is None or spec.loader is None:
                raise RuntimeError(f"cannot load spec for {sec_path}")
            sec_mod = importlib.util.module_from_spec(spec)
            sys.modules[mod_name] = sec_mod
            try:
                spec.loader.exec_module(sec_mod)
            finally:
                sys.modules.pop(mod_name, None)
        except Exception as exc:
            violations.append(f"[cdn-ssot] failed importing {sec_rel.as_posix()}: {exc}")
            sec_mod = None
        if sec_mod is not None:
            checks = (
                ("is_bilibili_media_host", "bilibili", "bilibili_positive", "bilibili_negative"),
                ("is_weibo_media_host", "weibo", "weibo_positive", "weibo_negative"),
                ("is_tiktok_media_host", "tiktok", "tiktok_positive", "tiktok_negative"),
            )
            build_headers = getattr(sec_mod, "build_media_headers", None)
            for fn_name, pol_key, pos_key, neg_key in checks:
                fn = getattr(sec_mod, fn_name, None)
                if not callable(fn):
                    violations.append(f"[cdn-ssot] {sec_rel.as_posix()} missing callable {fn_name}")
                    continue
                expected_ref = (ref_policies.get(pol_key) or {}).get("referer")
                for url in vectors.get(pos_key) or []:
                    vectors_checked += 1
                    if not fn(url):
                        violations.append(f"[cdn-ssot] {sec_rel.as_posix()}:{fn_name} rejected positive vector {url!r}")
                    elif callable(build_headers) and expected_ref and build_headers(url).get("Referer") != expected_ref:
                        violations.append(
                            f"[cdn-ssot] {sec_rel.as_posix()}:build_media_headers({url!r}) Referer != {expected_ref!r}"
                        )
                for url in vectors.get(neg_key) or []:
                    vectors_checked += 1
                    if fn(url):
                        violations.append(f"[cdn-ssot] {sec_rel.as_posix()}:{fn_name} accepted negative vector {url!r}")

    return {
        "cdn_pure_suffixes": len(pure_suffixes),
        "cdn_pure_exact_hosts": len(pure_exact),
        "cdn_page_capable_hosts": len(page_capable),
        "cdn_parity_vectors_checked": vectors_checked,
    }, violations


ACTIVE_DOCS_ARCHIVE_EXCLUSIONS: Tuple[str, ...] = (
    "CHANGELOG.md",
    "docs/HISTORY.md",
    "docs/UNIFIED-MEDIA-ACCEPTANCE.md",
    "docs/incidents/",
    "docs/research/",
    "backend/docs/",
)

RETIRED_ACTIVE_DOC_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("retired-php-gateway", re.compile(r"backend/lib/gateway\.php")),
    ("retired-php-media-policy", re.compile(r"media-policy\.php")),
    ("retired-php-unified-export", re.compile(r"unified-export\.php")),
    ("retired-php-validate-script", re.compile(r"backend/tests/validate\.py")),
    ("retired-userscript-mux-protocol", re.compile(r"\bmux_download\b")),
    ("retired-userscript-delegation", re.compile(r"委托用户脚本")),
    ("stale-repo-owner-url", re.compile(r"github\.com/Brilliant666/")),
    ("retired-release-issue-workflow", re.compile(r"(?:通过(?:正式)?发布\s*Issue|发布\s*Issue\s*驱动|正式发布\s*Issue)")),
    ("phantom-mcp-tool-name", re.compile(r"\bprepare_media_bundle\b")),
    ("false-agent-bilingual-subtitles", re.compile(r"双语字幕提取")),
)


NON_MCP_DOKITOOL_IDENTIFIERS = frozenset({"dokitool_agent"})


def check_docs_fact_and_capability_parity(root: Path) -> Tuple[Dict[str, int], List[str]]:
    """Fail-closed verification that public docs align with OpenAPI routes, Agent CLI/MCP tools, core platforms, watch state marker & retired-fact bans."""
    violations: List[str] = []
    facts_checked = 0

    # A. OpenAPI paths <-> docs/API.md coverage (fail-closed on missing files or empty paths)
    oa_path = root / "docs/openapi.json"
    api_doc_path = root / "docs/API.md"
    oa_data, oa_err = _read_json(oa_path)
    if oa_err or not isinstance(oa_data, dict):
        violations.append(f"[docs-facts] {oa_err or 'invalid docs/openapi.json'}")
    else:
        raw_paths = oa_data.get("paths")
        if not isinstance(raw_paths, dict) or not raw_paths:
            violations.append("[docs-facts] docs/openapi.json extracted 0 OpenAPI paths")
        else:
            api_text = _read_text(api_doc_path)
            if api_text is None:
                violations.append("[docs-facts] missing or unreadable required doc docs/API.md")
            else:
                for route in sorted(raw_paths.keys()):
                    facts_checked += 1
                    if route not in api_text:
                        violations.append(f"[docs-facts] docs/API.md missing OpenAPI path {route!r}")

    # B. Agent CLI subcommands & MCP tools <-> tools/dokitool-agent/{README,SKILL}.md & frontend/public/llms{,-full}.txt
    cli_py = root / "tools/dokitool-agent/cli.py"
    mcp_py = root / "tools/dokitool-agent/mcp_server.py"
    agent_readme = root / "tools/dokitool-agent/README.md"
    agent_skill = root / "tools/dokitool-agent/SKILL.md"
    llms_path = root / "frontend/public/llms.txt"
    llms_full_path = root / "frontend/public/llms-full.txt"

    cli_src = _read_text(cli_py)
    if cli_src is None:
        violations.append("[docs-facts] missing or unreadable required source tools/dokitool-agent/cli.py")
    else:
        cli_cmds = sorted(set(re.findall(r'add_parser\(\s*["\']([a-z0-9-]+)["\']', cli_src)))
        if not cli_cmds:
            violations.append("[docs-facts] tools/dokitool-agent/cli.py extracted 0 CLI subcommands")
        else:
            readme_txt = _read_text(agent_readme)
            if readme_txt is None:
                violations.append("[docs-facts] missing or unreadable required doc tools/dokitool-agent/README.md")
            else:
                for cmd in cli_cmds:
                    facts_checked += 1
                    if not re.search(rf"(?<![A-Za-z0-9_-]){re.escape(cmd)}(?![A-Za-z0-9_-])", readme_txt):
                        violations.append(f"[docs-facts] tools/dokitool-agent/README.md missing CLI subcommand {cmd!r}")

            for llms_rel, target_path, skip_mcp in (
                ("frontend/public/llms.txt", llms_path, True),
                ("frontend/public/llms-full.txt", llms_full_path, False),
            ):
                llms_txt = _read_text(target_path)
                if llms_txt is None:
                    violations.append(f"[docs-facts] missing or unreadable required doc {llms_rel}")
                else:
                    for cmd in cli_cmds:
                        if skip_mcp and cmd == "mcp":
                            continue
                        facts_checked += 1
                        if not re.search(rf"(?<![A-Za-z0-9_-]){re.escape(cmd)}(?![A-Za-z0-9_-])", llms_txt):
                            violations.append(f"[docs-facts] {llms_rel} missing Agent CLI subcommand {cmd!r}")

    mcp_src = _read_text(mcp_py)
    if mcp_src is None:
        violations.append("[docs-facts] missing or unreadable required source tools/dokitool-agent/mcp_server.py")
    else:
        mcp_tools = sorted(set(re.findall(r'"name"\s*:\s*"(dokitool_[a-z0-9_]+)"', mcp_src)))
        if not mcp_tools:
            violations.append("[docs-facts] tools/dokitool-agent/mcp_server.py extracted 0 MCP tools")
        else:
            mcp_tool_set = set(mcp_tools)
            for doc_rel, doc_path in (
                ("tools/dokitool-agent/README.md", agent_readme),
                ("tools/dokitool-agent/SKILL.md", agent_skill),
                ("frontend/public/llms-full.txt", llms_full_path),
            ):
                doc_txt = _read_text(doc_path)
                if doc_txt is None:
                    violations.append(f"[docs-facts] missing or unreadable required doc {doc_rel}")
                    continue
                for tool in mcp_tools:
                    facts_checked += 1
                    if tool not in doc_txt:
                        violations.append(f"[docs-facts] {doc_rel} missing MCP tool {tool!r}")
                # Bidirectional guard: reject phantom/renamed `dokitool_*` tool identifiers in Agent docs.
                for mentioned in sorted(set(re.findall(r"\b(dokitool_[a-z0-9_]+)\b", doc_txt))):
                    if mentioned in NON_MCP_DOKITOOL_IDENTIFIERS:
                        continue
                    facts_checked += 1
                    if mentioned not in mcp_tool_set:
                        violations.append(f"[docs-facts] {doc_rel} references unknown MCP tool {mentioned!r}")

    # C. Core platforms catalog <-> README.md, frontend/public/llms{,-full}.txt, docs/PLATFORM-ARCHITECTURE.md
    catalog, cat_err = _read_json(root / "backend/config/platforms.json")
    if cat_err or not isinstance(catalog, list) or not catalog:
        violations.append(f"[docs-facts] {cat_err or 'backend/config/platforms.json must be a non-empty JSON array'}")
    else:
        platforms: List[Tuple[str, str]] = []
        for entry in catalog:
            if isinstance(entry, dict) and isinstance(entry.get("id"), str) and entry["id"].strip():
                pid = entry["id"].strip().lower()
                pname = str(entry.get("name") or pid).strip()
                platforms.append((pid, pname))
        if not platforms:
            violations.append("[docs-facts] backend/config/platforms.json extracted 0 valid core platforms")
        else:
            for doc_rel in (
                "README.md",
                "frontend/public/llms.txt",
                "frontend/public/llms-full.txt",
                "docs/PLATFORM-ARCHITECTURE.md",
            ):
                doc_txt = _read_text(root / doc_rel)
                if doc_txt is None:
                    violations.append(f"[docs-facts] missing or unreadable required doc {doc_rel}")
                    continue
                doc_lower = doc_txt.lower()
                for pid, pname in platforms:
                    facts_checked += 1
                    id_hit = bool(re.search(rf"(?<![a-z0-9]){re.escape(pid)}(?![a-z0-9])", doc_lower))
                    name_hit = pname in doc_txt
                    if not id_hit and not name_hit:
                        violations.append(f"[docs-facts] {doc_rel} missing core platform {pid!r} ({pname})")

    # D. Upstream watch state marker parity (v3:)
    watch_py = root / "scripts/check-upstream-updates.py"
    watch_src = _read_text(watch_py)
    if watch_src is None:
        violations.append("[docs-facts] missing or unreadable required source scripts/check-upstream-updates.py")
    else:
        m_prefix = re.search(r'^\s*MARKER\s*=\s*["\']([^"\']+)["\']', watch_src, re.MULTILINE)
        if not m_prefix or not m_prefix.group(1).strip():
            violations.append("[docs-facts] scripts/check-upstream-updates.py missing MARKER definition")
        else:
            active_marker = m_prefix.group(1).strip()
            normalized_marker = active_marker.removeprefix("<!--").strip()
            for doc_rel, expected_token in (
                ("docs/UPSTREAM-WATCH.md", active_marker),
                ("docs/UPSTREAM-CANARY.md", normalized_marker),
            ):
                doc_txt = _read_text(root / doc_rel)
                if doc_txt is None:
                    violations.append(f"[docs-facts] missing or unreadable required doc {doc_rel}")
                    continue
                facts_checked += 1
                if expected_token not in doc_txt:
                    violations.append(f"[docs-facts] {doc_rel} missing active watch state marker {expected_token!r}")

    # E. Active-docs retired-fact fail-closed ban list
    active_targets: List[Path] = []
    for rel in (Path("README.md"), Path("frontend/public/llms.txt"), Path("frontend/public/llms-full.txt")):
        candidate = root / rel
        if not candidate.is_file():
            violations.append(f"[docs-facts] missing required active doc {rel.as_posix()}")
        else:
            active_targets.append(candidate)
    for folder_rel in (Path("docs"), Path("tools/dokitool-agent"), Path("scripts/prod-smoke")):
        folder = root / folder_rel
        if not folder.is_dir():
            violations.append(f"[docs-facts] missing required active doc directory {folder_rel.as_posix()}")
        else:
            active_targets.extend(sorted(p for p in folder.rglob("*.md") if p.is_file()))

    active_docs_scanned = 0
    for path in active_targets:
        rel_str = path.relative_to(root).as_posix()
        if any(rel_str == excl or rel_str.startswith(excl) for excl in ACTIVE_DOCS_ARCHIVE_EXCLUSIONS):
            continue
        text = _read_text(path)
        if text is None:
            violations.append(f"[docs-facts] unable to read {rel_str}")
            continue
        active_docs_scanned += 1
        for label, pattern in RETIRED_ACTIVE_DOC_PATTERNS:
            if pattern.search(text):
                violations.append(f"[docs-facts] {rel_str} matched retired-fact pattern '{label}'")

    if active_docs_scanned == 0:
        violations.append("[docs-facts] active-doc retired-fact ban scanned 0 files")

    return {
        "docs_facts_checked": facts_checked,
        "active_docs_fact_scanned": active_docs_scanned,
    }, violations


def _load_release_verifier(root: Path):
    verifier_path = root / "scripts/verify-release-signature.py"
    if not verifier_path.is_file():
        verifier_path = Path(__file__).resolve().with_name("verify-release-signature.py")
    spec = importlib.util.spec_from_file_location("dokitool_ssot_release_verifier", verifier_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {verifier_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def check_release_signing_ssot(root: Path) -> Tuple[Dict[str, Any], List[str]]:
    """Verify OpenSSH Ed25519 allowed_signers trust anchor hygiene and release-build.yml signing guards."""
    violations: List[str] = []
    signers_rel = Path("ops/release/allowed_signers")
    signers_path = root / signers_rel
    active_keys = 0

    if signers_path.is_symlink():
        violations.append(f"[release-signing] trust anchor {signers_rel.as_posix()} must not be a symlink")
    elif not signers_path.is_file():
        violations.append(f"[release-signing] missing trust anchor file {signers_rel.as_posix()}")
    else:
        try:
            verifier = _load_release_verifier(root)
            parsed_entries = verifier.parse_allowed_signers(
                signers_path,
                expected_namespace="dokitool-release",
                strict_file_trust=False,
            )
            active_keys = len(parsed_entries)
        except Exception as exc:  # noqa: BLE001 — fail closed on VerificationError, OSError, UnicodeError
            violations.append(f"[release-signing] {exc}")

    wf_rel = Path(".github/workflows/release-build.yml")
    wf_text = _read_text(root / wf_rel)
    if wf_text is None:
        violations.append(f"[release-signing] unable to read {wf_rel.as_posix()}")
    else:
        for required_snippet in (
            "ssh-keygen -Y sign",
            "scripts/verify-release-signature.py",
            "github.event.repository.private",
        ):
            if required_snippet not in wf_text:
                violations.append(
                    f"[release-signing] {wf_rel.as_posix()} missing required OpenSSH release signing guard {required_snippet!r}"
                )

    return {"release_signing_active_keys": active_keys}, violations


def _parse_single_quoted_yaml_scalar(raw: str) -> Tuple[Optional[str], Optional[str]]:
    out: List[str] = []
    i = 1
    n = len(raw)
    closed = False
    while i < n:
        ch = raw[i]
        if ch == "'":
            if i + 1 < n and raw[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            closed = True
            i += 1
            break
        out.append(ch)
        i += 1
    if not closed:
        return None, "unclosed single-quoted scalar"
    trailing = raw[i:].strip()
    if trailing and not trailing.startswith("#"):
        return None, f"unexpected trailing text after single-quoted scalar: {trailing!r}"
    return "".join(out), None


def _parse_double_quoted_yaml_scalar(raw: str) -> Tuple[Optional[str], Optional[str]]:
    decoder = json.JSONDecoder()
    try:
        val, end_idx = decoder.raw_decode(raw)
    except json.JSONDecodeError as exc:
        return None, f"invalid double-quoted scalar: {exc}"
    if not isinstance(val, str):
        return None, "double-quoted scalar did not decode to string"
    trailing = raw[end_idx:].strip()
    if trailing and not trailing.startswith("#"):
        return None, f"unexpected trailing text after double-quoted scalar: {trailing!r}"
    return val, None


def _fold_yaml_block_lines(lines: Sequence[str], style: str, chomp: str) -> str:
    body = list(lines)
    trailing_blanks = 0
    while body and body[-1] == "":
        body.pop()
        trailing_blanks += 1

    if style == "|":
        rendered = "\n".join(body)
    else:
        chunks: List[str] = []
        idx = 0
        while idx < len(body):
            line = body[idx]
            if line == "":
                blank_run = 0
                while idx < len(body) and body[idx] == "":
                    blank_run += 1
                    idx += 1
                if chunks:
                    chunks.append("\n" * blank_run)
                continue
            if chunks and not chunks[-1].endswith("\n"):
                chunks.append(" ")
            chunks.append(line)
            idx += 1
        rendered = "".join(chunks)

    if chomp == "-":
        return rendered
    if chomp == "+":
        return rendered + ("\n" * (1 + trailing_blanks))
    return rendered + "\n"


def _parse_skill_frontmatter(text: str, rel_path: str) -> Tuple[Optional[Dict[str, str]], List[str]]:
    """Fail-closed Python 3.9+ stdlib YAML frontmatter parser for SKILL.md files."""
    if text.startswith("\ufeff"):
        return None, [f"[agent-governance] {rel_path}: UTF-8 BOM before frontmatter is forbidden"]
    norm = text.replace("\r\n", "\n")
    if "\r" in norm:
        return None, [f"[agent-governance] {rel_path}: bare CR line ending is forbidden"]
    lines = norm.split("\n")
    if not lines or lines[0].rstrip(" ") != "---":
        return None, [f"[agent-governance] {rel_path}: missing opening '---' YAML frontmatter delimiter"]

    close_idx: Optional[int] = None
    for idx in range(1, len(lines)):
        if lines[idx].rstrip(" ") == "---":
            close_idx = idx
            break
    if close_idx is None:
        return None, [f"[agent-governance] {rel_path}: missing closing '---' YAML frontmatter delimiter"]

    fm_lines = lines[1:close_idx]
    data: Dict[str, str] = {}
    i = 0
    while i < len(fm_lines):
        line = fm_lines[i]
        if re.match(r"^[ ]*\t", line):
            return None, [f"[agent-governance] {rel_path}: tab indentation in YAML frontmatter (line {i + 2})"]
        if not line.strip():
            i += 1
            continue
        if line.startswith("#"):
            i += 1
            continue
        if line[0] == " ":
            return None, [f"[agent-governance] {rel_path}: unexpected indented line {i + 2} outside block scalar"]

        m_key = re.match(r"^([A-Za-z0-9_-]+):(?:[ ](.*)|())$", line)
        if not m_key:
            return None, [f"[agent-governance] {rel_path}: malformed YAML frontmatter line {i + 2}: {line!r}"]
        key = m_key.group(1)
        rest = m_key.group(2) if m_key.group(2) is not None else ""
        if key in data:
            return None, [f"[agent-governance] {rel_path}: duplicate YAML frontmatter key {key!r}"]

        rest_stripped = rest.strip()
        if not rest_stripped or rest_stripped.startswith("#"):
            return None, [f"[agent-governance] {rel_path}: empty or comment-only value for frontmatter key {key!r}"]

        m_block = re.fullmatch(r"([>|])([1-9])?([+-])?(?:[ \t]+#.*)?", rest_stripped)
        if m_block:
            style = m_block.group(1)
            explicit_indent = int(m_block.group(2)) if m_block.group(2) else None
            chomp = m_block.group(3) or ""
            j = i + 1
            collected: List[Tuple[Optional[int], str]] = []
            while j < len(fm_lines):
                cand = fm_lines[j]
                if re.match(r"^[ ]*\t", cand):
                    return None, [
                        f"[agent-governance] {rel_path}: tab indentation in block scalar for {key!r} (line {j + 2})"
                    ]
                if not cand.strip():
                    collected.append((None, ""))
                    j += 1
                    continue
                indent = len(cand) - len(cand.lstrip(" "))
                if indent == 0:
                    break
                collected.append((indent, cand))
                j += 1

            non_blank_indents = [ind for ind, _ in collected if ind is not None]
            if not non_blank_indents:
                return None, [f"[agent-governance] {rel_path}: empty block scalar for key {key!r}"]
            base_indent = explicit_indent if explicit_indent is not None else non_blank_indents[0]
            if any(ind < base_indent for ind in non_blank_indents):
                return None, [
                    f"[agent-governance] {rel_path}: inconsistent block scalar indentation for key {key!r}"
                ]
            stripped_lines = [
                "" if ind is None else raw_line[base_indent:] for ind, raw_line in collected
            ]
            data[key] = _fold_yaml_block_lines(stripped_lines, style, chomp)
            i = j
            continue

        if rest_stripped.startswith('"'):
            val, err = _parse_double_quoted_yaml_scalar(rest_stripped)
            if err is not None or val is None:
                return None, [f"[agent-governance] {rel_path}: key {key!r} {err}"]
            data[key] = val
            i += 1
            continue

        if rest_stripped.startswith("'"):
            val, err = _parse_single_quoted_yaml_scalar(rest_stripped)
            if err is not None or val is None:
                return None, [f"[agent-governance] {rel_path}: key {key!r} {err}"]
            data[key] = val
            i += 1
            continue

        plain_val = re.sub(r"[ \t]+#.*$", "", rest_stripped).strip()
        if not plain_val:
            return None, [f"[agent-governance] {rel_path}: empty or comment-only value for frontmatter key {key!r}"]
        if plain_val == "~" or plain_val.lower() in ("null", "true", "false"):
            return None, [
                f"[agent-governance] {rel_path}: unquoted YAML non-string literal {plain_val!r} forbidden for key {key!r}"
            ]
        if (
            plain_val[0] in ">|[{]},#&*!%@`'\""
            or plain_val in ("-", "?", ":")
            or plain_val.startswith(("- ", "? ", ": "))
            or ": " in plain_val
            or plain_val.endswith(":")
        ):
            return None, [
                f"[agent-governance] {rel_path}: unsupported or malformed YAML value for key {key!r}: {rest_stripped!r}"
            ]

        data[key] = plain_val
        i += 1

    if not data:
        return None, [f"[agent-governance] {rel_path}: empty YAML frontmatter"]
    return data, []


def _is_allowed_agents_rel_path(rel_posix: str) -> bool:
    """Strict fail-closed allowlist for files tracked under .agents/."""
    parts = PurePosixPath(rel_posix).parts
    if not parts or parts[0] != ".agents":
        return False
    if len(parts) == 3 and parts[1] == "references":
        fname = parts[2]
        return bool(SAFE_MD_NAME_RE.fullmatch(fname)) and not fname[:-3].endswith(".")
    if len(parts) == 4 and parts[1] == "skills":
        return bool(SKILL_NAME_RE.fullmatch(parts[2])) and parts[3] == "SKILL.md"
    if len(parts) == 5 and parts[1] == "skills" and parts[3] == "references":
        fname = parts[4]
        return (
            bool(SKILL_NAME_RE.fullmatch(parts[2]))
            and bool(SAFE_MD_NAME_RE.fullmatch(fname))
            and not fname[:-3].endswith(".")
        )
    return False


def _validate_gov_reference_target(
    root: Path,
    source_rel: str,
    raw_target: str,
    *,
    is_backtick_ref: bool = False,
) -> Tuple[Optional[str], Optional[str]]:
    """Validate a governance document link/reference target fail-closed."""
    if "\\" in raw_target:
        return None, f"[agent-governance] {source_rel}: backslash path separator forbidden in reference {raw_target!r}"
    if raw_target.startswith("/") or re.match(r"^[A-Za-z]:", raw_target):
        return None, f"[agent-governance] {source_rel}: absolute path forbidden in reference {raw_target!r}"

    path_part = raw_target.split("#", 1)[0].split("?", 1)[0].strip()
    if not path_part:
        return None, None
    if "\\" in path_part or path_part.startswith("/") or re.match(r"^[A-Za-z]:", path_part):
        return None, f"[agent-governance] {source_rel}: invalid reference path {raw_target!r}"

    resolved_root = root.resolve()
    # Walk the unresolved path step-by-step so symlink ancestors (including symlinked
    # parent dirs crossed before `..`) are rejected fail-closed before resolution.
    if is_backtick_ref and path_part.startswith(".agents/"):
        cur = root
        base_parts: Tuple[str, ...] = ()
    else:
        src_parent_parts = PurePosixPath(source_rel).parent.parts
        cur = root
        for part in src_parent_parts:
            cur = cur / part
            if cur.is_symlink() or (hasattr(cur, "is_junction") and cur.is_junction()):
                return None, f"[agent-governance] {source_rel}: symlink ancestor forbidden in reference {raw_target!r}"
        base_parts = src_parent_parts

    rel_stack: List[str] = list(base_parts)
    for part in PurePosixPath(path_part).parts:
        if part == ".":
            continue
        if part == "..":
            if cur.is_symlink() or (hasattr(cur, "is_junction") and cur.is_junction()):
                return None, f"[agent-governance] {source_rel}: reference {raw_target!r} traverses a symlink"
            if not rel_stack:
                return None, f"[agent-governance] {source_rel}: reference {raw_target!r} escapes repository root"
            rel_stack.pop()
            cur = root.joinpath(*rel_stack) if rel_stack else root
            continue
        rel_stack.append(part)
        cur = cur / part
        if cur.is_symlink() or (hasattr(cur, "is_junction") and cur.is_junction()):
            return None, f"[agent-governance] {source_rel}: reference {raw_target!r} resolves through a symlink"

    candidate = cur
    try:
        resolved = candidate.resolve()
        rel_resolved = resolved.relative_to(resolved_root).as_posix()
    except (OSError, ValueError):
        return None, f"[agent-governance] {source_rel}: reference {raw_target!r} escapes repository root"

    if _has_symlink_in_rel_path(root, rel_resolved):
        return None, f"[agent-governance] {source_rel}: reference {raw_target!r} resolves through a symlink"
    if not candidate.exists():
        return None, f"[agent-governance] {source_rel}: broken reference {raw_target!r}"
    if candidate.is_symlink() or not candidate.is_file():
        return None, f"[agent-governance] {source_rel}: reference {raw_target!r} must point to a regular file (not directory/symlink)"

    src_parts = PurePosixPath(source_rel).parts
    is_skill_doc = len(src_parts) >= 4 and src_parts[0] == ".agents" and src_parts[1] == "skills"
    target_under_agents = rel_resolved.startswith(".agents/") or "references/" in path_part
    if target_under_agents:
        allowed_prefixes = [".agents/references/"]
        if is_skill_doc:
            allowed_prefixes.append(f".agents/skills/{src_parts[2]}/references/")
        if not any(rel_resolved.startswith(pref) for pref in allowed_prefixes) or not _is_allowed_agents_rel_path(rel_resolved):
            return (
                None,
                f"[agent-governance] {source_rel}: reference {raw_target!r} ({rel_resolved}) is outside allowed reference scope",
            )
    return rel_resolved, None


def check_agent_governance_ssot(root: Path) -> Tuple[Dict[str, Any], List[str]]:
    """Deterministic fail-closed verification of AGENTS.md, .agents/ allowlist, skills, and shared references."""
    violations: List[str] = []

    # 1. Root AGENTS.md existence, regular file, UTF-8, <= 4096 bytes, no @[...](...) expansion
    agents_bytes, agents_text, agents_err = _read_strict_utf8_regular_file(root, "AGENTS.md")
    agents_size = 0
    if agents_err is not None or agents_bytes is None or agents_text is None:
        violations.append(f"[agent-governance] {agents_err or 'missing AGENTS.md'}")
    else:
        agents_size = len(agents_bytes)
        if agents_size == 0 or agents_size > MAX_AGENTS_MD_BYTES:
            violations.append(
                f"[agent-governance] AGENTS.md size {agents_size} bytes outside allowed range (1..{MAX_AGENTS_MD_BYTES})"
            )
        if INLINE_AT_EXPANSION_RE.search(agents_text):
            violations.append("[agent-governance] AGENTS.md must not use inline '@[...](...)' file expansion syntax")

    # 2. Discover tracked (Git mode) or synthetic (non-Git fixture) governance & auto-exec files
    tracked_all, git_err = _git_tracked_files(root)
    if git_err is not None:
        violations.append(f"[agent-governance] {git_err}")
        return {}, violations

    discovered_paths: List[str] = []
    if tracked_all is not None:
        discovered_paths = tracked_all
    else:
        for folder in (
            ".agents",
            ".agent",
            "_agents",
            "_agent",
            "plugins",
            "sidecars",
            ".antigravity-plugin",
            ".gemini-plugin",
            ".claude-plugin",
        ):
            entries, walk_errs = _collect_synthetic_tree_rel_paths(root, folder)
            for err in walk_errs:
                violations.append(f"[agent-governance] {err}")
            discovered_paths.extend(entries)
            # Also catch an empty forbidden directory in synthetic fixtures (e.g., empty .agents/rules/)
            if folder != ".agents":
                cand_dir = root / folder
                if cand_dir.is_dir() and not entries:
                    violations.append(f"[agent-governance] forbidden directory present: {folder}/")
        if (root / ".agents/rules").exists() or (root / ".agents/rules").is_symlink():
            violations.append("[agent-governance] .agents/rules/ is forbidden (3B zero-glob-rule architecture)")
        for fname in sorted(FORBIDDEN_AUTO_EXEC_BASENAMES | FORBIDDEN_REGISTRY_BASENAMES):
            cand = root / fname
            if cand.exists() or cand.is_symlink():
                discovered_paths.append(fname)
        if (root / "AGENTS.md").exists() or (root / "AGENTS.md").is_symlink():
            discovered_paths.append("AGENTS.md")
        if (root / "tools/dokitool-agent/SKILL.md").exists() or (root / "tools/dokitool-agent/SKILL.md").is_symlink():
            discovered_paths.append("tools/dokitool-agent/SKILL.md")
        discovered_paths = sorted(set(discovered_paths))

    # 3. Repo-wide unauthorized auto-execution / alias ban + strict .agents/ fail-closed allowlist
    agents_files: List[str] = []
    for rel_str in discovered_paths:
        parts = PurePosixPath(rel_str).parts
        if not parts:
            continue
        top = parts[0]
        base = parts[-1]
        if top in FORBIDDEN_TOP_LEVEL_AGENT_DIRS:
            violations.append(f"[agent-governance] unauthorized auto-execution or alias path forbidden: {rel_str}")
            continue
        if any(part in FORBIDDEN_NESTED_PLUGIN_DIRS for part in parts):
            violations.append(f"[agent-governance] unauthorized plugin manifest path forbidden: {rel_str}")
            continue
        if base in FORBIDDEN_AUTO_EXEC_BASENAMES:
            violations.append(f"[agent-governance] unauthorized auto-execution config forbidden: {rel_str}")
            continue
        if len(parts) == 1 and base in FORBIDDEN_REGISTRY_BASENAMES:
            violations.append(f"[agent-governance] unauthorized registry config forbidden: {rel_str}")
            continue
        if top == ".agents":
            if not _is_allowed_agents_rel_path(rel_str):
                violations.append(
                    f"[agent-governance] unauthorized path under .agents/ rejected by fail-closed allowlist: {rel_str}"
                )
                continue
            agents_files.append(rel_str)

    # 4. Validate all allowed .agents/ files (strict UTF-8, non-symlink, frontmatter, references)
    skill_md_files = sorted(
        p for p in agents_files if len(PurePosixPath(p).parts) == 4 and PurePosixPath(p).parts[3] == "SKILL.md"
    )
    ref_md_files = sorted(p for p in agents_files if p not in skill_md_files)
    seen_skill_names: Dict[str, str] = {}
    skill_shared_refs: Dict[str, Set[str]] = {}
    gov_refs_checked = 0
    md_link_re = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")
    backtick_re = re.compile(r"`([^`\n]+)`")

    def _check_doc_references(source_rel: str, text: str, check_backticks: bool) -> Set[str]:
        nonlocal gov_refs_checked
        resolved_shared: Set[str] = set()
        no_fences = re.sub(r"```[\s\S]*?```", "", text)
        for m in md_link_re.finditer(no_fences):
            raw_target = m.group(1).strip()
            if not raw_target:
                continue
            if raw_target.startswith("<") and ">" in raw_target:
                raw_target = raw_target[1 : raw_target.index(">")].strip()
            else:
                raw_target = raw_target.split()[0]
            if not raw_target or raw_target.startswith(("http://", "https://", "mailto:", "data:", "#")):
                continue
            gov_refs_checked += 1
            resolved, ref_err = _validate_gov_reference_target(root, source_rel, raw_target, is_backtick_ref=False)
            if ref_err is not None:
                violations.append(ref_err)
            elif resolved is not None and resolved.startswith(".agents/references/"):
                resolved_shared.add(resolved)

        if check_backticks:
            for m in backtick_re.finditer(no_fences):
                tok = m.group(1).strip()
                if not tok or " " in tok or "*" in tok or "<" in tok or ">" in tok or "..." in tok:
                    continue
                if tok.startswith(("http://", "https://", "mailto:", "data:")):
                    continue
                if (
                    "references/" in tok
                    or "references\\" in tok
                    or tok == "references"
                    or tok.endswith(("/references", "\\references"))
                ):
                    gov_refs_checked += 1
                    resolved, ref_err = _validate_gov_reference_target(root, source_rel, tok, is_backtick_ref=True)
                    if ref_err is not None:
                        violations.append(ref_err)
                    elif resolved is not None and resolved.startswith(".agents/references/"):
                        resolved_shared.add(resolved)
        return resolved_shared

    if agents_text is not None:
        _check_doc_references("AGENTS.md", agents_text, check_backticks=False)

    for rel_str in ref_md_files:
        _, ref_text, ref_err = _read_strict_utf8_regular_file(root, rel_str)
        if ref_err is not None or ref_text is None:
            violations.append(f"[agent-governance] {ref_err or f'unreadable {rel_str}'}")
            continue
        _check_doc_references(rel_str, ref_text, check_backticks=False)

    for skill_rel in skill_md_files:
        _, skill_text, skill_err = _read_strict_utf8_regular_file(root, skill_rel)
        if skill_err is not None or skill_text is None:
            violations.append(f"[agent-governance] {skill_err or f'unreadable {skill_rel}'}")
            continue
        fm, fm_errs = _parse_skill_frontmatter(skill_text, skill_rel)
        if fm_errs or fm is None:
            violations.extend(fm_errs)
            continue
        expected_dir = PurePosixPath(skill_rel).parts[2]
        name = fm.get("name", "").strip()
        desc = fm.get("description", "").strip()
        if not name or not SKILL_NAME_RE.fullmatch(name):
            violations.append(f"[agent-governance] {skill_rel}: invalid or missing frontmatter 'name': {name!r}")
        elif name != expected_dir:
            violations.append(
                f"[agent-governance] {skill_rel}: frontmatter name {name!r} != directory name {expected_dir!r}"
            )
        else:
            if name in seen_skill_names:
                violations.append(
                    f"[agent-governance] duplicate skill name {name!r} in {skill_rel} and {seen_skill_names[name]}"
                )
            else:
                seen_skill_names[name] = skill_rel
        if not desc:
            violations.append(f"[agent-governance] {skill_rel}: frontmatter 'description' must be non-empty")

        skill_shared_refs[expected_dir] = _check_doc_references(skill_rel, skill_text, check_backticks=True)

    # 5. Cross-repo skill uniqueness against tools/dokitool-agent/SKILL.md ONLY (never rglob SKILL.md)
    agent_skill_rel = "tools/dokitool-agent/SKILL.md"
    _, agent_skill_text, agent_skill_err = _read_strict_utf8_regular_file(root, agent_skill_rel)
    if agent_skill_err is not None or agent_skill_text is None:
        violations.append(f"[agent-governance] {agent_skill_err or f'missing {agent_skill_rel}'}")
    else:
        afm, afm_errs = _parse_skill_frontmatter(agent_skill_text, agent_skill_rel)
        if afm_errs or afm is None:
            violations.extend(afm_errs)
        else:
            aname = afm.get("name", "").strip()
            adesc = afm.get("description", "").strip()
            if not aname or not SKILL_NAME_RE.fullmatch(aname):
                violations.append(f"[agent-governance] {agent_skill_rel}: invalid or missing frontmatter 'name': {aname!r}")
            elif aname in seen_skill_names:
                violations.append(
                    f"[agent-governance] duplicate skill name {aname!r} in {agent_skill_rel} and {seen_skill_names[aname]}"
                )
            else:
                seen_skill_names[aname] = agent_skill_rel
            if not adesc:
                violations.append(f"[agent-governance] {agent_skill_rel}: frontmatter 'description' must be non-empty")

    # 6. Verify required governance skills + shared single source of truth for high-risk boundaries
    for req_skill in REQUIRED_GOVERNANCE_SKILLS:
        if req_skill not in seen_skill_names:
            violations.append(f"[agent-governance] missing required governance skill {req_skill!r}")

    shared_bytes, _, shared_err = _read_strict_utf8_regular_file(root, SHARED_HIGH_RISK_REF)
    if shared_err is not None or shared_bytes is None:
        violations.append(f"[agent-governance] missing shared high-risk reference {SHARED_HIGH_RISK_REF}: {shared_err}")
    else:
        for req_skill in REQUIRED_GOVERNANCE_SKILLS:
            refs = skill_shared_refs.get(req_skill, set())
            if SHARED_HIGH_RISK_REF not in refs:
                violations.append(
                    f"[agent-governance] skill {req_skill!r} must reference shared high-risk truth source {SHARED_HIGH_RISK_REF}"
                )
        # Reject duplicated high-risk-boundaries.md inside per-skill references/
        for rel_str in ref_md_files:
            parts = PurePosixPath(rel_str).parts
            if len(parts) == 5 and parts[1] == "skills" and parts[3] == "references":
                if parts[4] == "high-risk-boundaries.md":
                    violations.append(
                        f"[agent-governance] duplicated high-risk reference forbidden inside skill directory: {rel_str}"
                    )
                else:
                    cand_bytes, _, _ = _read_strict_utf8_regular_file(root, rel_str)
                    if cand_bytes is not None and cand_bytes == shared_bytes:
                        violations.append(
                            f"[agent-governance] {rel_str} duplicates shared truth source {SHARED_HIGH_RISK_REF}"
                        )

    return {
        "agents_md_bytes": agents_size,
        "governance_skills": len(skill_md_files),
        "repo_unique_skills": len(seen_skill_names),
        "governance_refs_checked": gov_refs_checked,
        "shared_high_risk_ref": SHARED_HIGH_RISK_REF,
    }, violations


def run_all_checks(root: Path = ROOT) -> Dict[str, Any]:
    root = Path(root)
    summary: Dict[str, Any] = {}
    violations: List[str] = []
    check_fns = (
        check_extension_and_web_ssot,
        check_mediabunny_parity,
        check_go_toolchain_parity,
        check_upstream_runtime_pins,
        check_agent_version_ssot,
        check_platform_catalog_ssot,
        check_public_docs_desensitization,
        check_docs_internal_links,
        check_cross_surface_cdn_host_parity,
        check_docs_fact_and_capability_parity,
        check_release_signing_ssot,
        check_agent_governance_ssot,
    )
    for fn in check_fns:
        part, errs = fn(root)
        summary.update(part)
        violations.extend(errs)
    return {
        "passed": len(violations) == 0,
        "checks": len(check_fns),
        "summary": summary,
        "violations": violations,
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        type=Path,
        default=ROOT,
        help="Repository root directory (defaults to checkout root)",
    )
    args = parser.parse_args(argv)
    report = run_all_checks(args.root)
    if report["passed"]:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    for item in report["violations"]:
        print(f"SSOT violation: {item}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
