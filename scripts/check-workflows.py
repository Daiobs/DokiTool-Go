#!/usr/bin/env python3
"""Deterministic GitHub Actions workflow executability gate.

Validates every `.github/workflows/*.yml|*.yaml` file against:
1. Strict YAML syntax (via PyYAML SafeLoader with duplicate-key rejection) and
   basic GitHub Actions schema (`jobs` -> `steps`).
2. `bash -n` (or `sh -n`) syntax verification on every shell `run:` block
   (including failing closed on unterminated heredoc EOF warnings).
3. Strict heredoc delimiter & indentation auditing (rejecting leading spaces on
   `<<` and `<<-` closing markers).
4. Python `ast.parse()` syntax & indentation verification for every embedded
   Python heredoc (`python3 ... <<'PY'`) and single-quoted inline `python3 ... -c '...'`
   snippet inside workflow `run:` blocks.
"""
from __future__ import annotations

import argparse
import ast
import json
from pathlib import Path
import re
import subprocess
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

try:
    import yaml  # type: ignore[import-untyped]
except ImportError:  # pragma: no cover - tested explicitly via --require-pyyaml
    yaml = None

GH_EXPR_RE = re.compile(r"\$\{\{.*?\}\}", re.DOTALL)
HEREDOC_OPENER_RE = re.compile(
    r"(?P<prefix>[^\n]*?)<<(?P<strip>-?)\s*(?P<quote>['\"]?)(?P<tag>[A-Za-z_][A-Za-z0-9_]*)(?P=quote)(?:\s|$|\)|;)"
)
PYTHON_INVOCATION_RE = re.compile(r"(?:^|[\s|&(;=])(?:[^\s'\"`]*?/)?python3?(?:\s|$)")
INLINE_PYTHON_SINGLE_QUOTE_RE = re.compile(
    r"(?:^|[\s|&(;=])(?:[^\s'\"`]*?/)?python3?(?:\s+-[A-Za-z]+|\s+-X\s+\S+)*\s+-c\s+'([^']*)'",
    re.MULTILINE,
)


def _load_yaml_strict(text: str) -> Any:
    if yaml is None:
        raise RuntimeError(
            "PyYAML is required to parse GitHub Actions workflows (install via `pip install 'PyYAML>=6.0.1,<7'`)"
        )

    class UniqueKeySafeLoader(yaml.SafeLoader):
        pass

    def _construct_mapping(loader: Any, node: Any, deep: bool = False) -> Dict[Any, Any]:
        mapping: Dict[Any, Any] = {}
        for key_node, value_node in node.value:
            key = loader.construct_object(key_node, deep=deep)
            if key in mapping:
                raise yaml.constructor.ConstructorError(
                    "while constructing a mapping",
                    node.start_mark,
                    f"found duplicate key {key!r}",
                    key_node.start_mark,
                )
            mapping[key] = loader.construct_object(value_node, deep=deep)
        return mapping

    UniqueKeySafeLoader.add_constructor(
        yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
        _construct_mapping,
    )
    return yaml.load(text, Loader=UniqueKeySafeLoader)


def _sanitize_gh_expressions(script: str) -> str:
    """Replaces GitHub `${{ ... }}` expressions with shell-safe tokens preserving newlines."""

    def _repl(match: re.Match[str]) -> str:
        newlines = match.group(0).count("\n")
        return "GH_EXPR" + ("\n" * newlines)

    return GH_EXPR_RE.sub(_repl, script)


def _audit_heredocs_and_python(
    script: str,
    location: str,
) -> Tuple[int, List[str]]:
    """Audits heredoc closures and embedded Python blocks via `ast.parse`."""
    violations: List[str] = []
    python_blocks = 0
    lines = script.splitlines()
    idx = 0
    while idx < len(lines):
        line = lines[idx]
        # Ignore pure shell comments
        if line.lstrip().startswith("#"):
            idx += 1
            continue
        match = HEREDOC_OPENER_RE.search(line)
        if not match:
            idx += 1
            continue

        strip_tabs = match.group("strip") == "-"
        tag = match.group("tag")
        is_python_heredoc = bool(PYTHON_INVOCATION_RE.search(match.group("prefix")))
        open_lineno = idx + 1
        idx += 1
        body_lines: List[str] = []
        closed = False
        while idx < len(lines):
            candidate = lines[idx]
            if strip_tabs:
                if candidate.lstrip("\t") == tag:
                    closed = True
                    idx += 1
                    break
            else:
                if candidate == tag:
                    closed = True
                    idx += 1
                    break
            if candidate.strip() == tag and candidate != tag:
                violations.append(
                    f"[heredoc-indent] {location} line {idx + 1}: closing marker {tag!r} has invalid leading whitespace "
                    f"(opened at line {open_lineno} with {'<<-' if strip_tabs else '<<'})"
                )
                closed = True
                idx += 1
                break
            body_lines.append(candidate.lstrip("\t") if strip_tabs else candidate)
            idx += 1

        if not closed:
            violations.append(
                f"[heredoc-unterminated] {location} line {open_lineno}: heredoc {tag!r} reached EOF without closing marker"
            )
            continue

        if is_python_heredoc:
            python_blocks += 1
            py_src = "\n".join(body_lines) + "\n"
            try:
                ast.parse(py_src, filename=f"{location}:heredoc:{tag}")
            except SyntaxError as exc:
                violations.append(
                    f"[embedded-python-syntax] {location} (heredoc {tag!r} opened line {open_lineno}): "
                    f"{exc.__class__.__name__}: {exc.msg} (body line {exc.lineno})"
                )

    for m in INLINE_PYTHON_SINGLE_QUOTE_RE.finditer(script):
        snippet = m.group(1)
        python_blocks += 1
        try:
            ast.parse(snippet, filename=f"{location}:inline-python")
        except SyntaxError as exc:
            lineno = script[: m.start()].count("\n") + 1
            violations.append(
                f"[inline-python-syntax] {location} line {lineno}: {exc.__class__.__name__}: {exc.msg}"
            )

    return python_blocks, violations


def validate_workflow_text(
    yaml_text: str,
    *,
    filename: str = "<workflow>",
) -> Dict[str, Any]:
    """Validates a single GitHub Actions workflow YAML string."""
    violations: List[str] = []
    jobs_checked = 0
    run_steps_checked = 0
    python_blocks_checked = 0

    try:
        doc = _load_yaml_strict(yaml_text)
    except Exception as exc:
        return {
            "file": filename,
            "jobs_checked": 0,
            "run_steps_checked": 0,
            "python_blocks_checked": 0,
            "violations": [f"[yaml-parse] {filename}: {exc}"],
            "passed": False,
        }

    if not isinstance(doc, dict):
        return {
            "file": filename,
            "jobs_checked": 0,
            "run_steps_checked": 0,
            "python_blocks_checked": 0,
            "violations": [f"[yaml-schema] {filename}: workflow root must be a YAML mapping"],
            "passed": False,
        }

    jobs = doc.get("jobs")
    if not isinstance(jobs, dict) or not jobs:
        violations.append(f"[yaml-schema] {filename}: workflow missing non-empty 'jobs' mapping")
        return {
            "file": filename,
            "jobs_checked": 0,
            "run_steps_checked": 0,
            "python_blocks_checked": 0,
            "violations": violations,
            "passed": False,
        }

    default_shell = str(((doc.get("defaults") or {}).get("run") or {}).get("shell") or "bash").strip().lower()

    for job_name, job_cfg in jobs.items():
        if not isinstance(job_cfg, dict):
            violations.append(f"[yaml-schema] {filename}::{job_name}: job entry must be a mapping")
            continue
        jobs_checked += 1
        job_shell = str(((job_cfg.get("defaults") or {}).get("run") or {}).get("shell") or default_shell).strip().lower()
        steps = job_cfg.get("steps")
        if steps is None:
            continue
        if not isinstance(steps, list):
            violations.append(f"[yaml-schema] {filename}::{job_name}: 'steps' must be a sequence")
            continue

        for idx, step in enumerate(steps):
            if not isinstance(step, dict):
                violations.append(f"[yaml-schema] {filename}::{job_name}::step[{idx}]: step must be a mapping")
                continue
            run_script = step.get("run")
            if run_script is None:
                continue
            if not isinstance(run_script, str):
                violations.append(f"[yaml-schema] {filename}::{job_name}::step[{idx}]: 'run' must be a string")
                continue

            step_label = f"{filename}::{job_name}::{step.get('name') or f'step[{idx}]'}"
            shell = str(step.get("shell") or job_shell or "bash").strip().lower()
            shell_cmd = shell.split()[0] if shell else "bash"
            if shell_cmd not in ("bash", "sh"):
                continue

            run_steps_checked += 1
            sanitized = _sanitize_gh_expressions(run_script)
            proc = subprocess.run(
                [shell_cmd, "-n"],
                input=sanitized,
                text=True,
                capture_output=True,
                check=False,
            )
            stderr_clean = proc.stderr.strip()
            if proc.returncode != 0 or "delimited by end-of-file" in stderr_clean:
                violations.append(
                    f"[shell-syntax] {step_label} ({shell_cmd} -n rc={proc.returncode}): {stderr_clean or 'syntax error'}"
                )

            py_count, hd_violations = _audit_heredocs_and_python(sanitized, step_label)
            python_blocks_checked += py_count
            violations.extend(hd_violations)

    return {
        "file": filename,
        "jobs_checked": jobs_checked,
        "run_steps_checked": run_steps_checked,
        "python_blocks_checked": python_blocks_checked,
        "violations": violations,
        "passed": len(violations) == 0,
    }


def validate_workflows_dir(workflows_dir: Path) -> Dict[str, Any]:
    files = sorted(
        p for p in workflows_dir.iterdir()
        if p.is_file() and p.suffix.lower() in (".yml", ".yaml")
    ) if workflows_dir.is_dir() else []
    if not files:
        return {
            "passed": False,
            "workflow_files": 0,
            "jobs_checked": 0,
            "run_steps_checked": 0,
            "python_blocks_checked": 0,
            "violations": [f"[workflows-missing] no *.yml/*.yaml files under {workflows_dir}"],
        }

    total_jobs = 0
    total_runs = 0
    total_py = 0
    all_violations: List[str] = []
    for path in files:
        res = validate_workflow_text(path.read_text(encoding="utf-8"), filename=path.name)
        total_jobs += res["jobs_checked"]
        total_runs += res["run_steps_checked"]
        total_py += res["python_blocks_checked"]
        all_violations.extend(res["violations"])

    return {
        "passed": len(all_violations) == 0,
        "workflow_files": len(files),
        "jobs_checked": total_jobs,
        "run_steps_checked": total_runs,
        "python_blocks_checked": total_py,
        "violations": all_violations,
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--workflows-dir",
        type=Path,
        default=Path(__file__).resolve().parent.parent / ".github" / "workflows",
        help="Path to .github/workflows directory.",
    )
    parser.add_argument(
        "--require-pyyaml",
        action="store_true",
        help="Fail closed if PyYAML is not importable (mandatory in CI).",
    )
    args = parser.parse_args(argv)

    if yaml is None:
        msg = "PyYAML is not installed; install via `pip install 'PyYAML>=6.0.1,<7'`"
        if args.require_pyyaml:
            print(json.dumps({"passed": False, "violations": [f"[pyyaml-missing] {msg}"]}, indent=2))
            print(f"Error: {msg}", file=sys.stderr)
            return 1
        print(f"Error: {msg}", file=sys.stderr)
        return 1

    report = validate_workflows_dir(args.workflows_dir)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if not report["passed"]:
        for v in report["violations"]:
            print(f"FAIL: {v}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
