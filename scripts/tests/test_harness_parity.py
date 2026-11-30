"""Meta-tests guarding local/CI harness parity, test-suite wiring, and OpenAPI diagnostics.

Ensures lessons distilled from real CI/review regressions remain permanently enforced:
1. No standalone Python test suite under scripts/ or tools/dokitool-agent/ can be left
   unwired from .github/workflows/ci.yml or root Makefile;
2. Core static gates stay aligned between local `make check` and GitHub Actions CI;
3. scripts/check-openapi.py fails closed when jsonschema is absent (unless explicit
   --allow-partial-schema is passed) and reports sanitized JSON-path diagnostics without
   echoing raw instance values.
"""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
CI_PATH = REPO_ROOT / ".github/workflows/ci.yml"
MAKEFILE_PATH = REPO_ROOT / "Makefile"
CHECK_OPENAPI_PATH = REPO_ROOT / "scripts/check-openapi.py"


def _strip_hash_comments(text: str) -> str:
    return "\n".join(
        line for line in text.splitlines() if not line.lstrip().startswith("#")
    )


def _load_check_openapi_module():
    spec = importlib.util.spec_from_file_location("dokitool_check_openapi", CHECK_OPENAPI_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class HarnessParityMetaTests(unittest.TestCase):
    def test_no_orphaned_python_test_suites_in_ci_or_makefile(self) -> None:
        ci_active = _strip_hash_comments(CI_PATH.read_text(encoding="utf-8"))
        mk_active = _strip_hash_comments(MAKEFILE_PATH.read_text(encoding="utf-8"))

        # Suites discovered dynamically via unittest discover in scripts/tests or tools/dokitool-agent/tests.
        discovered_roots = (
            REPO_ROOT / "scripts/tests",
            REPO_ROOT / "tools/dokitool-agent/tests",
        )
        # Check that unittest discover itself is wired in both CI and Makefile (for scripts/tests)
        # and tools/dokitool-agent/tests is bridged via scripts/tests/test_dokitool_agent_bridge.py.
        self.assertIn("unittest discover -s scripts/tests", ci_active)
        self.assertIn("unittest discover -s scripts/tests", mk_active)
        self.assertTrue((REPO_ROOT / "scripts/tests/test_dokitool_agent_bridge.py").is_file())

        standalone_tests: list[str] = []
        for base in (REPO_ROOT / "scripts", REPO_ROOT / "tools/dokitool-agent"):
            for path in sorted(base.rglob("test_*.py")):
                if any(parent in path.parents for parent in discovered_roots):
                    continue
                standalone_tests.append(path.relative_to(REPO_ROOT).as_posix())

        # Also include dash-named contract unittest runner scripts/test-unified-schema.py.
        self.assertTrue((REPO_ROOT / "scripts/test-unified-schema.py").is_file())
        standalone_tests.append("scripts/test-unified-schema.py")

        self.assertIn("scripts/prod-smoke/test_smoke.py", standalone_tests)
        self.assertIn("scripts/prod-smoke/test_patrol.py", standalone_tests)

        for rel in standalone_tests:
            with self.subTest(test_suite=rel):
                self.assertIn(
                    rel,
                    ci_active,
                    f"Standalone Python test suite '{rel}' is not wired in .github/workflows/ci.yml",
                )
                self.assertIn(
                    rel,
                    mk_active,
                    f"Standalone Python test suite '{rel}' is not wired in root Makefile",
                )

    def test_makefile_and_ci_static_gates_stay_in_parity(self) -> None:
        ci_active = _strip_hash_comments(CI_PATH.read_text(encoding="utf-8"))
        mk_active = _strip_hash_comments(MAKEFILE_PATH.read_text(encoding="utf-8"))

        required_shared_gates = (
            "scripts/check-public-files.py",
            "scripts/check-ssot-consistency.py",
            "scripts/check-upstream-updates.py --check-local-pins",
            "scripts/check-supply-chain.py --offline",
            "scripts/test-unified-schema.py",
            "scripts/check-openapi.py --require-jsonschema",
            "scripts/prod-smoke/test_smoke.py",
            "scripts/prod-smoke/test_patrol.py",
            "scripts/prod-smoke/test_stage2_browser.mjs",
            "gofmt -l backend/internal backend/cmd",
            "go vet ./...",
            "go run ./cmd/genstatstypes -check -out ../frontend/src/monitor/statsTypes.generated.ts",
            "npm run typecheck",
        )
        for gate in required_shared_gates:
            with self.subTest(gate=gate):
                self.assertIn(gate, ci_active, f"Gate missing from .github/workflows/ci.yml: {gate}")
                self.assertIn(gate, mk_active, f"Gate missing from Makefile: {gate}")

    def test_check_openapi_fails_closed_without_jsonschema_and_supports_explicit_partial_flag(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dokitool-openapi-nojs-") as td:
            site_dir = Path(td)
            (site_dir / "jsonschema.py").write_text(
                "raise ModuleNotFoundError('No module named jsonschema (blocked by test)')\n",
                encoding="utf-8",
            )
            env = os.environ.copy()
            prev_pp = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = f"{site_dir}{os.pathsep}{prev_pp}" if prev_pp else str(site_dir)
            # 1. Default invocation without jsonschema MUST fail closed (non-zero) with actionable hint.
            proc_default = subprocess.run(
                [sys.executable, "-B", str(CHECK_OPENAPI_PATH)],
                cwd=REPO_ROOT,
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            self.assertNotEqual(
                proc_default.returncode,
                0,
                "check-openapi.py must fail closed by default when jsonschema is unavailable",
            )
            self.assertIn("jsonschema", proc_default.stderr)
            self.assertIn("setup-validation", proc_default.stderr)

            # 2. Explicit --allow-partial-schema runs structural checks with warning & partial_schema_only=true.
            proc_partial = subprocess.run(
                [sys.executable, "-B", str(CHECK_OPENAPI_PATH), "--allow-partial-schema"],
                cwd=REPO_ROOT,
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            self.assertEqual(
                proc_partial.returncode,
                0,
                f"--allow-partial-schema failed unexpectedly: {proc_partial.stderr}",
            )
            self.assertIn("--allow-partial-schema", proc_partial.stderr)
            self.assertIn('"partial_schema_only": true', proc_partial.stdout)

            # 3. Conflicting --require-jsonschema + --allow-partial-schema must fail closed.
            proc_conflict = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(CHECK_OPENAPI_PATH),
                    "--require-jsonschema",
                    "--allow-partial-schema",
                ],
                cwd=REPO_ROOT,
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            self.assertNotEqual(proc_conflict.returncode, 0)
            self.assertIn("mutually exclusive", proc_conflict.stderr)

    def test_format_validation_error_reports_json_path_without_echoing_instance_values(self) -> None:
        mod = _load_check_openapi_module()

        err_req = SimpleNamespace(
            absolute_path=["data", "shanghai", "total"],
            validator="required",
            validator_value=["fallback_reasons"],
            message="'fallback_reasons' is a required property",
            instance={"hits": 0},
        )
        self.assertEqual(
            mod._format_validation_error(err_req),
            "$.data.shanghai.total: 'fallback_reasons' is a required property",
        )

        # Sensitive URL value in instance/message MUST NOT be echoed for pattern/type/enum errors.
        secret_url = "https://cdn.example.test/v.mp4?token=secret_value_never_echo"
        err_pattern = SimpleNamespace(
            absolute_path=["data", "items", 0, "default", "url"],
            validator="pattern",
            validator_value="^https://",
            message=f"{secret_url!r} does not match '^https://'",
            instance=secret_url,
        )
        formatted = mod._format_validation_error(err_pattern)
        self.assertIn("$.data.items[0].default.url", formatted)
        self.assertIn("pattern mismatch", formatted)
        self.assertNotIn("secret_value_never_echo", formatted)

        # Exercise real jsonschema.Draft202012Validator when installed (always true in CI & .venv).
        try:
            from jsonschema import Draft202012Validator
        except ImportError:
            return

        validator = Draft202012Validator(
            {
                "type": "object",
                "required": ["data"],
                "properties": {
                    "data": {
                        "type": "object",
                        "required": ["fallback_reasons"],
                        "additionalProperties": False,
                        "properties": {
                            "fallback_reasons": {"type": "object"},
                            "url": {"type": "string", "pattern": "^https://"},
                        },
                    }
                },
            }
        )
        errs = list(validator.iter_errors({"data": {"url": "http://bad.example/?sig=leakme"}}))
        self.assertGreaterEqual(len(errs), 2)
        rendered = [mod._format_validation_error(e) for e in errs]
        self.assertTrue(any("$.data: 'fallback_reasons' is a required property" in r for r in rendered), rendered)
        self.assertTrue(any("$.data.url: pattern mismatch" in r for r in rendered), rendered)
        self.assertTrue(all("leakme" not in r for r in rendered), rendered)


if __name__ == "__main__":
    unittest.main()
