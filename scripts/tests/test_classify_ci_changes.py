#!/usr/bin/env python3
"""Unit tests for scripts/classify-ci-changes.py."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts" / "classify-ci-changes.py"


def load_module():
    spec = importlib.util.spec_from_file_location("classify_ci_changes", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


MOD = load_module()


class ClassifyPathsTests(unittest.TestCase):
    def test_scripts_and_docs_only_skip_go_and_frontend(self) -> None:
        cases = [
            ["scripts/prod-smoke/smoke.py", "scripts/prod-smoke/test_smoke.py"],
            ["scripts/check-public-files.py", "scripts/tests/test_public_files.py"],
            ["scripts/check-ytdlp-extractors.py", "scripts/tests/test_check_ytdlp_extractors.py"],
            ["docs/openapi.json", "docs/API.md", "docs/CONFIGURATION.md"],
            [
                "tools/dokitool-agent/README.md",
                "tools/dokitool-agent/SKILL.md",
                "tools/dokitool-agent/http_transport.py",
                "tools/dokitool-agent/tests/test_security.py",
            ],
            [
                "Makefile",
                "AGENTS.md",
                "README.md",
                "LICENSE",
                "NOTICE",
                "SECURITY.md",
                "CHANGELOG.md",
                "UPSTREAM.json",
                ".gitattributes",
                ".github/upstream-watch-baseline.json",
                ".github/PULL_REQUEST_TEMPLATE.md",
                ".github/ISSUE_TEMPLATE/bug_report.yml",
                "ops/examples/api-keys.example.json",
                "examples/agent_batch_download.py",
            ],
            [
                "AGENTS.md",
                ".agents/references/high-risk-boundaries.md",
                ".agents/skills/dokitool-dev-delivery/SKILL.md",
                ".agents/skills/dokitool-dev-delivery/references/task-contracts.md",
                ".agents/skills/dokitool-independent-review/SKILL.md",
                ".agents/skills/dokitool-independent-review/references/review-rubric.md",
                ".github/PULL_REQUEST_TEMPLATE.md",
            ],
        ]
        for paths in cases:
            with self.subTest(paths=paths):
                res = MOD.classify_paths(paths)
                self.assertFalse(res.run_go)
                self.assertFalse(res.run_frontend)
                self.assertFalse(res.run_l2_e2e)
                self.assertEqual(res.changed_count, len(paths))

    def test_frontend_non_core_runs_frontend_without_l2_or_go(self) -> None:
        cases = [
            ["frontend/src/App.vue", "frontend/src/styles/main.css"],
            ["frontend/tests/ui-download-contract.test.mjs"],
            ["frontend/src/components/FaqSection.vue", "docs/API.md"],
            ["scripts/prod-smoke/stage2_browser.mjs"],
            ["scripts/prod-smoke/test_stage2_browser.mjs"],
            ["scripts/browser-helper.js"],
        ]
        for paths in cases:
            with self.subTest(paths=paths):
                res = MOD.classify_paths(paths)
                self.assertFalse(res.run_go)
                self.assertTrue(res.run_frontend)
                self.assertFalse(res.run_l2_e2e)

    def test_frontend_core_and_browser_harness_trigger_l2_e2e(self) -> None:
        cases = [
            ["frontend/package.json"],
            ["frontend/package-lock.json"],
            ["frontend/src/core/capabilityHub.ts"],
            ["frontend/src/core/media/variantSort.ts"],
            ["frontend/src/downloads/session.ts"],
            ["frontend/public/downloads/worker.js"],
            ["frontend/src/extension/bg/downloadCoordinator.ts"],
            ["frontend/src/utils/youtubeHelperCore.js"],
            ["frontend/src/utils/youtube/helperValidation.js"],
            ["frontend/src/utils/youtube/playerPayload.js"],
            ["frontend/src/utils/youtube/muxSelector.js"],
            ["frontend/src/composables/useMediaDownload.ts"],
            ["frontend/src/services/extensionBridge.ts"],
            ["frontend/scripts/build-extension.mjs"],
            ["frontend/tests/fixtures/download/one-frame-avc.mp4"],
            ["ops/examples/snap.caddy"],
            ["scripts/test-download-browser.mjs"],
            ["scripts/test-extension-e2e.mjs"],
            ["scripts/download-browser-session.mjs"],
            ["scripts/test-download-claim.mjs"],
            ["scripts/media-probe.mjs"],
            ["scripts/verify-golden-tasks.mjs"],
        ]
        for paths in cases:
            with self.subTest(paths=paths):
                res = MOD.classify_paths(paths)
                self.assertFalse(res.run_go)
                self.assertTrue(res.run_frontend)
                self.assertTrue(res.run_l2_e2e)

    def test_backend_single_platform_and_non_ytengine_skip_frontend_and_l2(self) -> None:
        cases = [
            ["backend/internal/platform/bilibili/parser.go"],
            ["backend/internal/platform/youtube/helper.go"],
            ["backend/internal/api/stats_snapshot.go", "backend/internal/api/cache_test.go"],
            ["backend/docs/Unified-Video-Parsing-JSON-Format-3.0.md"],
            ["ops/examples/runtime.example.json"],
            ["scripts/requirements-validation.txt"],
            ["scripts/validate-unified-schema.py"],
        ]
        for paths in cases:
            with self.subTest(paths=paths):
                res = MOD.classify_paths(paths)
                self.assertTrue(res.run_go)
                self.assertFalse(res.run_frontend)
                self.assertFalse(res.run_l2_e2e)

    def test_cross_layer_contracts_ytengine_golden_fixtures_and_workflows_run_full_suite_with_l2(self) -> None:
        full_triggers = [
            ".github/workflows/ci.yml",
            ".github/workflows/gateway-isolation.yml",
            ".gitignore",
            "VERSION",
            "docs/schema/unified-v1/unified-v1.schema.json",
            "docs/schema/unified-v1/examples/01-douyin-quality-and-cdn.json",
            "tests/golden-fixtures/bilibili/ugc-season-single-p.json",
            "tests/golden-fixtures/youtube/ytengine-8k-input.json",
            "tests/golden-tasks/contract.json",
            "backend/internal/ytengine/engine.go",
            "backend/internal/ytengine/variants.go",
            "backend/config/platforms.json",
            "frontend/src/monitor/statsTypes.generated.ts",
            "frontend/scripts/test-pipixia-representation.mjs",
            "frontend/scripts/test-shanghai-original.mjs",
            "scripts/classify-ci-changes.py",
            "scripts/check-supply-chain.py",
            "scripts/supply-chain-exceptions.json",
            "scripts/cdn-host-policy.json",
            "scripts/check-ssot-consistency.py",
        ]
        for path in full_triggers:
            with self.subTest(path=path):
                res = MOD.classify_paths([path])
                self.assertTrue(res.run_go, f"{path} must trigger run_go")
                self.assertTrue(res.run_frontend, f"{path} must trigger run_frontend")
                self.assertTrue(res.run_l2_e2e, f"{path} must trigger run_l2_e2e")

    def test_mixed_backend_and_frontend_runs_both(self) -> None:
        res = MOD.classify_paths([
            "backend/internal/api/handler.go",
            "frontend/src/components/VideoCard.vue",
        ])
        self.assertTrue(res.run_go)
        self.assertTrue(res.run_frontend)
        self.assertFalse(res.run_l2_e2e)

    def test_fail_closed_on_empty_unknown_or_malformed_paths(self) -> None:
        bad_cases = [
            [],
            ["ops/release/deploy.sh"],
            ["tools/other/unknown.py"],
            ["unknown-root-file.txt"],
            ["../escape.py"],
            ["/abs/path.go"],
            ["scripts\\prod-smoke\\smoke.py"],
            [""],
        ]
        for paths in bad_cases:
            with self.subTest(paths=paths):
                res = MOD.classify_paths(paths)
                self.assertTrue(res.run_go)
                self.assertTrue(res.run_frontend)
                self.assertTrue(res.run_l2_e2e)
                self.assertTrue(res.reason.startswith("fail-closed:"))

    def test_agents_non_markdown_scripts_configs_empty_stems_and_aliases_fail_closed(self) -> None:
        fail_closed_cases = [
            [".agents/hooks.json"],
            [".agents/mcp_config.json"],
            [".agents/workflows.json"],
            [".agents/workflow.json"],
            [".agents/plugins.json"],
            [".agents/skills/dokitool-dev-delivery/scripts/run.py"],
            [".agents/skills/dokitool-dev-delivery/scripts/helper.mjs"],
            [".agents/skills/dokitool-dev-delivery/scripts/check.sh"],
            [".agents/skills/dokitool-dev-delivery/scripts/notes.md"],
            [".agents/skills/dokitool-dev-delivery/helper.py"],
            [".agents/skills/dokitool-dev-delivery/helper.mjs"],
            [".agents/skills/dokitool-dev-delivery/helper.sh"],
            [".agents/skills/dokitool-dev-delivery/config.json"],
            [".agents/skills/dokitool-dev-delivery/meta.yaml"],
            [".agents/skills/dokitool-dev-delivery/README"],
            [".agents/skills/dokitool-dev-delivery/NOTE.MD"],
            [".agents/.md"],
            [".agents/skills/dokitool-dev-delivery/.md"],
            [".agents/skills/dokitool-dev-delivery/.hidden.md"],
            [".agents/skills/dokitool-dev-delivery/bad..md"],
            [".agents/ .md"],
            [".agents/rules/high-risk-boundaries.md"],
            [".agents/agents/custom.md"],
            [".agents/sidecars/demo/sidecar.json"],
            [".agents/plugins/demo/plugin.json"],
            [".agent/SKILL.md"],
            ["_agents/SKILL.md"],
            ["_agent/SKILL.md"],
            [".mcp.json"],
            ["AGENTS.md", ".agents/hooks.json"],
        ]
        for paths in fail_closed_cases:
            with self.subTest(paths=paths):
                res = MOD.classify_paths(paths)
                self.assertTrue(res.run_go)
                self.assertTrue(res.run_frontend)
                self.assertTrue(res.run_l2_e2e)
                self.assertTrue(res.reason.startswith("fail-closed:"), msg=res.reason)

    def test_governance_markdown_mixed_with_code_or_workflows_preserves_required_gates(self) -> None:
        mixed_backend = MOD.classify_paths([
            "AGENTS.md",
            ".agents/skills/dokitool-dev-delivery/SKILL.md",
            "backend/internal/api/handler.go",
        ])
        self.assertTrue(mixed_backend.run_go)
        self.assertFalse(mixed_backend.run_frontend)
        self.assertFalse(mixed_backend.run_l2_e2e)

        mixed_frontend = MOD.classify_paths([
            "AGENTS.md",
            ".agents/references/high-risk-boundaries.md",
            "frontend/src/App.vue",
        ])
        self.assertFalse(mixed_frontend.run_go)
        self.assertTrue(mixed_frontend.run_frontend)
        self.assertFalse(mixed_frontend.run_l2_e2e)

        mixed_frontend_core = MOD.classify_paths([
            ".agents/skills/dokitool-independent-review/SKILL.md",
            "frontend/src/core/capabilityHub.ts",
        ])
        self.assertFalse(mixed_frontend_core.run_go)
        self.assertTrue(mixed_frontend_core.run_frontend)
        self.assertTrue(mixed_frontend_core.run_l2_e2e)

        mixed_workflow = MOD.classify_paths([
            "AGENTS.md",
            ".github/workflows/ci.yml",
        ])
        self.assertTrue(mixed_workflow.run_go)
        self.assertTrue(mixed_workflow.run_frontend)
        self.assertTrue(mixed_workflow.run_l2_e2e)

    def test_ci_workflow_runs_repo_contracts_unconditionally_in_repo_only_mode(self) -> None:
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        # Locate the repo-contracts block and confirm its steps have no run_go/run_frontend skip condition.
        start = ci_text.index("- name: Verify reviewed source inventory")
        end = ci_text.index("- name: Install locked frontend dependencies")
        repo_contracts_block = ci_text[start:end]
        for required_cmd in (
            "scripts/check-public-files.py --staged",
            "scripts/prod-smoke/test_smoke.py",
            "scripts/prod-smoke/test_patrol.py",
            "unittest discover -s scripts/tests",
            "scripts/check-upstream-updates.py --check-local-pins",
            "scripts/check-ssot-consistency.py",
            "scripts/check-workflows.py --require-pyyaml",
            "scripts/test-unified-schema.py",
            "scripts/check-openapi.py --require-jsonschema",
            "scripts/check-supply-chain.py --offline",
        ):
            self.assertIn(required_cmd, repo_contracts_block)
        self.assertNotIn("if:", repo_contracts_block)


class GitIntegrationTests(unittest.TestCase):
    def _git(self, repo: Path, *args: str) -> str:
        proc = subprocess.run(
            ["git", *args],
            cwd=repo,
            check=True,
            capture_output=True,
            text=True,
        )
        return proc.stdout.strip()

    def test_three_dot_diff_ignores_concurrent_main_commits_and_handles_utf8_and_renames(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            self._git(repo, "init", "-b", "main")
            self._git(repo, "config", "user.name", "Test")
            self._git(repo, "config", "user.email", "test@example.invalid")

            (repo / "backend/docs").mkdir(parents=True)
            (repo / "frontend/src").mkdir(parents=True)
            (repo / "scripts").mkdir(parents=True)
            (repo / "backend/docs/示例文档.md").write_text("v1\n", encoding="utf-8")
            (repo / "frontend/src/App.vue").write_text("<template/>\n", encoding="utf-8")
            (repo / "scripts/tool.py").write_text("print(1)\n", encoding="utf-8")
            self._git(repo, "add", ".")
            self._git(repo, "commit", "-m", "init")

            # Create PR branch changing only frontend/src/App.vue.
            self._git(repo, "checkout", "-b", "pr-frontend")
            (repo / "frontend/src/App.vue").write_text("<template>ok</template>\n", encoding="utf-8")
            self._git(repo, "commit", "-am", "frontend tweak")
            pr_head = self._git(repo, "rev-parse", "HEAD")

            # Advance main independently with a backend change.
            self._git(repo, "checkout", "main")
            (repo / "backend/docs/示例文档.md").write_text("v2\n", encoding="utf-8")
            self._git(repo, "commit", "-am", "main backend doc change")
            main_head = self._git(repo, "rev-parse", "HEAD")

            # Three-dot diff base...head should only see frontend/src/App.vue.
            gh_out = repo / "github_output.txt"
            proc = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(SCRIPT_PATH),
                    "--repo",
                    str(repo),
                    "--base",
                    main_head,
                    "--head",
                    pr_head,
                    "--github-output",
                    str(gh_out),
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["run_go"], False)
            self.assertEqual(payload["run_frontend"], True)
            self.assertEqual(payload["run_l2_e2e"], False)
            self.assertEqual(payload["changed_count"], 1)
            output_text = gh_out.read_text(encoding="utf-8")
            self.assertIn("run_go=false\n", output_text)
            self.assertIn("run_frontend=true\n", output_text)
            self.assertIn("run_l2_e2e=false\n", output_text)

            # Moving a backend file into docs/ must still trigger run_go via --no-renames.
            self._git(repo, "checkout", "-b", "pr-move-backend")
            (repo / "docs").mkdir(exist_ok=True)
            self._git(repo, "mv", "backend/docs/示例文档.md", "docs/moved.md")
            self._git(repo, "commit", "-m", "move backend doc")
            move_head = self._git(repo, "rev-parse", "HEAD")
            paths, err = MOD.changed_files_from_git(repo, main_head, move_head)
            self.assertIsNone(err)
            assert paths is not None
            self.assertIn("backend/docs/示例文档.md", paths)
            self.assertIn("docs/moved.md", paths)
            res = MOD.classify_paths(paths)
            self.assertTrue(res.run_go)
            self.assertFalse(res.run_frontend)

    def test_missing_commit_or_invalid_sha_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            self._git(repo, "init", "-b", "main")
            for base_arg, head_arg in (
                ("--not-a-sha", "deadbeef"),
                ("0" * 40, "1" * 40),
            ):
                with self.subTest(base=base_arg, head=head_arg):
                    gh_out = repo / f"github_output_{head_arg}.txt"
                    proc = subprocess.run(
                        [
                            sys.executable,
                            "-B",
                            str(SCRIPT_PATH),
                            "--repo",
                            str(repo),
                            f"--base={base_arg}",
                            f"--head={head_arg}",
                            f"--github-output={gh_out}",
                        ],
                        check=True,
                        capture_output=True,
                        text=True,
                    )
                    payload = json.loads(proc.stdout)
                    self.assertTrue(payload["run_go"])
                    self.assertTrue(payload["run_frontend"])
                    self.assertTrue(payload["run_l2_e2e"])
                    self.assertIn("fail-closed:", payload["reason"])
                    self.assertIn("run_go=true\n", gh_out.read_text(encoding="utf-8"))
                    self.assertIn("run_frontend=true\n", gh_out.read_text(encoding="utf-8"))
                    self.assertIn("run_l2_e2e=true\n", gh_out.read_text(encoding="utf-8"))

    def test_git_add_delete_and_rename_for_agent_governance_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            self._git(repo, "init", "-b", "main")
            self._git(repo, "config", "user.name", "Test")
            self._git(repo, "config", "user.email", "test@example.invalid")

            (repo / ".agents/skills/demo/references").mkdir(parents=True)
            (repo / ".agents/skills/demo/scripts").mkdir(parents=True)
            (repo / "AGENTS.md").write_text("# Agents\n", encoding="utf-8")
            (repo / ".agents/skills/demo/SKILL.md").write_text("---\nname: demo\ndescription: x\n---\n", encoding="utf-8")
            (repo / ".agents/skills/demo/references/a.md").write_text("# A\n", encoding="utf-8")
            (repo / ".agents/skills/demo/scripts/tool.py").write_text("print(1)\n", encoding="utf-8")
            self._git(repo, "add", ".")
            self._git(repo, "commit", "-m", "init")
            base_sha = self._git(repo, "rev-parse", "HEAD")

            # 1) Add + rename + delete pure governance markdown -> repo-only
            self._git(repo, "checkout", "-b", "pr-gov-md-ops", base_sha)
            (repo / ".agents/skills/demo/references/b.md").write_text("# B\n", encoding="utf-8")
            self._git(repo, "mv", ".agents/skills/demo/references/a.md", ".agents/skills/demo/references/a-renamed.md")
            self._git(repo, "add", ".")
            self._git(repo, "commit", "-m", "add and rename gov md")
            self._git(repo, "rm", ".agents/skills/demo/references/b.md")
            self._git(repo, "commit", "-m", "delete added gov md")
            gov_head = self._git(repo, "rev-parse", "HEAD")
            paths, err = MOD.changed_files_from_git(repo, base_sha, gov_head)
            self.assertIsNone(err)
            assert paths is not None
            res = MOD.classify_paths(paths)
            self.assertFalse(res.run_go)
            self.assertFalse(res.run_frontend)
            self.assertFalse(res.run_l2_e2e)
            self.assertEqual(res.reason, "repo-only")

            # 2) Adding .agents/hooks.json -> fail closed
            self._git(repo, "checkout", "-b", "pr-gov-hooks", base_sha)
            (repo / ".agents/hooks.json").write_text("{}\n", encoding="utf-8")
            self._git(repo, "add", ".agents/hooks.json")
            self._git(repo, "commit", "-m", "add hooks")
            hooks_head = self._git(repo, "rev-parse", "HEAD")
            paths, err = MOD.changed_files_from_git(repo, base_sha, hooks_head)
            self.assertIsNone(err)
            assert paths is not None
            res = MOD.classify_paths(paths)
            self.assertTrue(res.run_go and res.run_frontend and res.run_l2_e2e)
            self.assertTrue(res.reason.startswith("fail-closed:"))

            # 3) Renaming an executable script under .agents/.../scripts/ to .md still fails closed via --no-renames
            self._git(repo, "checkout", "-b", "pr-gov-rename-script", base_sha)
            self._git(repo, "mv", ".agents/skills/demo/scripts/tool.py", ".agents/skills/demo/references/tool.md")
            self._git(repo, "commit", "-m", "rename script to md")
            mv_head = self._git(repo, "rev-parse", "HEAD")
            paths, err = MOD.changed_files_from_git(repo, base_sha, mv_head)
            self.assertIsNone(err)
            assert paths is not None
            self.assertIn(".agents/skills/demo/scripts/tool.py", paths)
            res = MOD.classify_paths(paths)
            self.assertTrue(res.run_go and res.run_frontend and res.run_l2_e2e)
            self.assertTrue(res.reason.startswith("fail-closed:"))


if __name__ == "__main__":
    unittest.main()
