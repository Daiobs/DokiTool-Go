#!/usr/bin/env python3
"""Regression & executability tests for scripts/check-workflows.py and release-build.yml."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

REPO_ROOT = Path(__file__).resolve().parents[2]
CHECK_WORKFLOWS_PATH = REPO_ROOT / "scripts" / "check-workflows.py"
BUILD_MANIFEST_PATH = REPO_ROOT / "scripts" / "build-release-manifest.py"
VERIFY_SIG_PATH = REPO_ROOT / "scripts" / "verify-release-signature.py"
BASELINE_CHECKER_PATH = REPO_ROOT / "frontend" / "scripts" / "check-extension-release-baseline.mjs"


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


CHECK_WF = _load_module("check_workflows", CHECK_WORKFLOWS_PATH)


class CheckWorkflowsTests(unittest.TestCase):
    def test_all_repository_workflows_pass_strict_executability_gate(self) -> None:
        report = CHECK_WF.validate_workflows_dir(REPO_ROOT / ".github" / "workflows")
        self.assertTrue(report["passed"], msg=f"workflow violations: {report['violations']}")
        self.assertGreaterEqual(report["workflow_files"], 6)
        self.assertGreaterEqual(report["run_steps_checked"], 40)
        self.assertGreaterEqual(report["python_blocks_checked"], 4)

        cli = subprocess.run(
            [sys.executable, "-B", str(CHECK_WORKFLOWS_PATH), "--require-pyyaml"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(cli.returncode, 0, msg=cli.stderr or cli.stdout)
        parsed = json.loads(cli.stdout)
        self.assertTrue(parsed["passed"])

    def test_r192_01_reproduces_column0_inline_python_yaml_breakage(self) -> None:
        broken_yaml = """name: Broken Inline Python
on: workflow_dispatch
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - name: Bad inline python indentation
        run: |
          set -euo pipefail
          TAG="$(echo '[]' | python3 -B -c '
import json, sys
print(json.load(sys.stdin))
')"
"""
        res = CHECK_WF.validate_workflow_text(broken_yaml, filename="broken-inline.yml")
        self.assertFalse(res["passed"])
        self.assertTrue(any("[yaml-parse]" in v for v in res["violations"]), msg=res["violations"])

    def test_r192_01_reproduces_overindented_heredoc_and_python_indentation_error(self) -> None:
        broken_heredoc = """name: Broken Heredoc
on: workflow_dispatch
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - name: Overindented heredoc inside if/else
        run: |
          set -euo pipefail
          if true; then
            echo ok
          else
            python3 -B - <<'PY'
            import json
            print(json.dumps({"ok": True}))
            PY
          fi
"""
        res = CHECK_WF.validate_workflow_text(broken_heredoc, filename="broken-heredoc.yml")
        self.assertFalse(res["passed"])
        self.assertTrue(
            any("[shell-syntax]" in v for v in res["violations"])
            and any("[heredoc-indent]" in v for v in res["violations"]),
            msg=res["violations"],
        )

    def test_rejects_broken_bash_syntax_duplicate_yaml_keys_and_invalid_python_ast(self) -> None:
        bad_bash = """name: Bad Bash
on: workflow_dispatch
jobs:
  j:
    runs-on: ubuntu-24.04
    steps:
      - run: |
          if [ 1 = 1 ]; then
            echo missing fi
"""
        res_bash = CHECK_WF.validate_workflow_text(bad_bash, filename="bad-bash.yml")
        self.assertFalse(res_bash["passed"])
        self.assertTrue(any("[shell-syntax]" in v for v in res_bash["violations"]), msg=res_bash["violations"])

        dup_yaml = """name: Dup Keys
on: workflow_dispatch
jobs:
  j:
    runs-on: ubuntu-24.04
    steps:
      - run: echo first
  j:
    runs-on: ubuntu-24.04
    steps:
      - run: echo second
"""
        res_dup = CHECK_WF.validate_workflow_text(dup_yaml, filename="dup.yml")
        self.assertFalse(res_dup["passed"])
        self.assertTrue(any("[yaml-parse]" in v and "duplicate key" in v for v in res_dup["violations"]))

        bad_py_heredoc = """name: Bad Py Heredoc
on: workflow_dispatch
jobs:
  j:
    runs-on: ubuntu-24.04
    steps:
      - run: |
          python3 -B - <<'PY'
          def broken(
              print("oops")
          PY
"""
        res_py_hd = CHECK_WF.validate_workflow_text(bad_py_heredoc, filename="bad-py-hd.yml")
        self.assertFalse(res_py_hd["passed"])
        self.assertTrue(
            any("[embedded-python-syntax]" in v for v in res_py_hd["violations"]),
            msg=res_py_hd["violations"],
        )

        bad_py_inline = """name: Bad Py Inline
on: workflow_dispatch
jobs:
  j:
    runs-on: ubuntu-24.04
    steps:
      - run: |
          python3 -B -c 'if True print("no colon")'
"""
        res_py_in = CHECK_WF.validate_workflow_text(bad_py_inline, filename="bad-py-in.yml")
        self.assertFalse(res_py_in["passed"])
        self.assertTrue(
            any("[inline-python-syntax]" in v for v in res_py_in["violations"]),
            msg=res_py_in["violations"],
        )

    def test_release_build_command_sequence_executes_end_to_end(self) -> None:
        """Executes the exact CLI sequence and env contract used by release-build.yml."""
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            repo = tmp / "repo"
            repo.mkdir()

            def _git(*args: str) -> str:
                r = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=True)
                return r.stdout.strip()

            _git("init", "-b", "main")
            _git("config", "user.email", "ci@example.test")
            _git("config", "user.name", "CI Test")

            def _make_ext_zip(dest: Path, ver: str, bg_js: str) -> None:
                dest.parent.mkdir(parents=True, exist_ok=True)
                with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                    zf.writestr(
                        "manifest.json",
                        json.dumps({"manifest_version": 3, "name": "DokiTool", "version": ver}, indent=2) + "\n",
                    )
                    zf.writestr("background.js", bg_js)
                    zf.writestr("INSTALL-UPGRADE.txt", f"DokiTool Chrome MV3 Extension v{ver}\n")

            # Commit 1: v0.1.13 baseline
            (repo / "VERSION").write_text("0.1.13\n", encoding="utf-8")
            meta_path = repo / "frontend" / "src" / "core" / "extensionReleaseMeta.json"
            meta_path.parent.mkdir(parents=True, exist_ok=True)
            meta_path.write_text(json.dumps({"version": "0.1.13", "extensionId": "ihamkldlkdibleacagiejklpfofapkpo"}) + "\n", encoding="utf-8")
            _git("add", ".")
            _git("commit", "-m", "v0.1.13")
            sha_v13 = _git("rev-parse", "HEAD")
            tree_v13 = _git("rev-parse", "HEAD^{tree}")

            out_v13 = tmp / "out-v13"
            dist_v13 = tmp / "dist-v13"
            out_v13.mkdir()
            (dist_v13 / "helper").mkdir(parents=True)
            for b in ("dokitool", "shanghai-resolver", "frontend-dist.tar.gz"):
                (out_v13 / b).write_bytes(f"v13-{b}".encode("utf-8"))
            zip_v13 = out_v13 / "dokitool-chrome-extension.zip"
            _make_ext_zip(zip_v13, "0.1.13", "console.log('v13');\n")
            shutil.copy2(zip_v13, dist_v13 / "helper" / "dokitool-chrome-extension.zip")
            import hashlib
            z13_sha = hashlib.sha256(zip_v13.read_bytes()).hexdigest()
            (dist_v13 / "helper" / "extension-version.json").write_text(
                json.dumps({"version": "0.1.13", "download_url": "/helper/dokitool-chrome-extension.zip", "sha256": z13_sha, "size_bytes": zip_v13.stat().st_size}) + "\n",
                encoding="utf-8",
            )
            mf_v13_path = out_v13 / "release-manifest.json"
            subprocess.run(
                [
                    sys.executable, "-B", str(BUILD_MANIFEST_PATH),
                    "--out-dir", str(out_v13), "--dist-dir", str(dist_v13), "--manifest", str(mf_v13_path),
                    "--product-version", "0.1.13", "--extension-version", "0.1.13",
                    "--release-channel", "stable", "--source-sha", sha_v13, "--source-tree", tree_v13,
                    "--release-tag", "v0.1.13", "--go-version", "go1.27.4", "--node-version", "v24",
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            mf_v13 = json.loads(mf_v13_path.read_text(encoding="utf-8"))

            # Commit 2: v0.1.14 with upgraded extension logic + v0.1.13 baseline
            (repo / "VERSION").write_text("0.1.14\n", encoding="utf-8")
            meta_path.write_text(json.dumps({"version": "0.1.14", "extensionId": "ihamkldlkdibleacagiejklpfofapkpo"}) + "\n", encoding="utf-8")
            baseline_path = repo / "frontend" / "src" / "core" / "extensionReleaseBaseline.json"
            baseline_path.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "released_extension_version": "0.1.13",
                        "released_tag": "v0.1.13",
                        "released_source_sha": sha_v13,
                        "released_zip_sha256": z13_sha,
                        "content_sha256": mf_v13["extension_content_sha256"],
                        "logic_sha256": mf_v13["extension_logic_sha256"],
                    },
                    indent=2,
                ) + "\n",
                encoding="utf-8",
            )
            _git("add", ".")
            _git("commit", "-m", "v0.1.14")
            sha_v14 = _git("rev-parse", "HEAD")
            tree_v14 = _git("rev-parse", "HEAD^{tree}")

            # 1) --read-version product / extension exact CLI calls from release-build.yml
            prod_v = subprocess.run(
                [sys.executable, "-B", str(BUILD_MANIFEST_PATH), "--read-version", "product", "--repo-dir", str(repo)],
                capture_output=True, text=True, check=True,
            ).stdout.strip()
            ext_v = subprocess.run(
                [sys.executable, "-B", str(BUILD_MANIFEST_PATH), "--read-version", "extension", "--repo-dir", str(repo)],
                capture_output=True, text=True, check=True,
            ).stdout.strip()
            self.assertEqual(prod_v, "0.1.14")
            self.assertEqual(ext_v, "0.1.14")

            # 2) Build v0.1.14 manifest
            out_v14 = tmp / "out-v14"
            dist_v14 = tmp / "dist-v14"
            out_v14.mkdir()
            (dist_v14 / "helper").mkdir(parents=True)
            for b in ("dokitool", "shanghai-resolver", "frontend-dist.tar.gz"):
                (out_v14 / b).write_bytes(f"v14-{b}".encode("utf-8"))
            zip_v14 = out_v14 / "dokitool-chrome-extension.zip"
            _make_ext_zip(zip_v14, "0.1.14", "console.log('v14-changed');\n")
            shutil.copy2(zip_v14, dist_v14 / "helper" / "dokitool-chrome-extension.zip")
            z14_sha = hashlib.sha256(zip_v14.read_bytes()).hexdigest()
            (dist_v14 / "helper" / "extension-version.json").write_text(
                json.dumps({"version": "0.1.14", "download_url": "/helper/dokitool-chrome-extension.zip", "sha256": z14_sha, "size_bytes": zip_v14.stat().st_size}) + "\n",
                encoding="utf-8",
            )
            mf_v14_path = out_v14 / "release-manifest.json"
            subprocess.run(
                [
                    sys.executable, "-B", str(BUILD_MANIFEST_PATH),
                    "--out-dir", str(out_v14), "--dist-dir", str(dist_v14), "--manifest", str(mf_v14_path),
                    "--product-version", prod_v, "--extension-version", ext_v,
                    "--release-channel", "stable", "--source-sha", sha_v14, "--source-tree", tree_v14,
                    "--release-tag", "v0.1.14", "--go-version", "go1.27.4", "--node-version", "v24",
                ],
                check=True,
                capture_output=True,
                text=True,
            )

            # 3) --select-prev-stable-tag exact pipe from release-build.yml
            prev_tag = subprocess.run(
                [sys.executable, "-B", str(BUILD_MANIFEST_PATH), "--select-prev-stable-tag", "--current-tag", "v0.1.14"],
                input=json.dumps([
                    {"tagName": "v0.1.14-rc.1", "isDraft": False, "isPrerelease": True},
                    {"tagName": "v0.1.12", "isDraft": False, "isPrerelease": False},
                    {"tagName": "v0.1.13", "isDraft": False, "isPrerelease": False},
                    {"tagName": "v0.1.14", "isDraft": False, "isPrerelease": False},
                ]),
                capture_output=True, text=True, check=True,
            ).stdout.strip()
            self.assertEqual(prev_tag, "v0.1.13")

            # 4) Layer 2 --verify-against-prev with real git ancestry check
            verify_l2 = subprocess.run(
                [
                    sys.executable, "-B", str(BUILD_MANIFEST_PATH),
                    "--verify-against-prev", str(mf_v13_path),
                    "--manifest", str(mf_v14_path),
                    "--baseline", str(baseline_path),
                    "--target-sha", sha_v14,
                    "--repo-dir", str(repo),
                ],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(verify_l2.returncode, 0, msg=verify_l2.stderr or verify_l2.stdout)
            self.assertEqual(json.loads(verify_l2.stdout)["status"], "upgraded")

            # 5) Real OpenSSH Ed25519 sign + verify (and --advance-from-manifest when frontend deps are installed;
            #    in CI the Python unittest step runs before `npm ci --prefix frontend`, while frontend tests run
            #    the full `--advance-from-manifest` CLI test right after `npm ci`).
            ssh_keygen = shutil.which("ssh-keygen")
            node_bin = shutil.which("node")
            if ssh_keygen:
                key_path = tmp / "release_ed25519"
                subprocess.run([ssh_keygen, "-q", "-t", "ed25519", "-N", "", "-f", str(key_path)], check=True)
                pub_parts = (tmp / "release_ed25519.pub").read_text(encoding="utf-8").strip().split()
                allowed = tmp / "allowed_signers"
                allowed.write_text(f'release@dokitool.com namespaces="dokitool-release" {pub_parts[0]} {pub_parts[1]}\n', encoding="utf-8")
                subprocess.run(
                    [ssh_keygen, "-Y", "sign", "-f", str(key_path), "-n", "dokitool-release", str(mf_v14_path)],
                    check=True, stdin=subprocess.DEVNULL, capture_output=True,
                )
                sig_v14 = out_v14 / "release-manifest.json.sig"
                subprocess.run(
                    [
                        sys.executable, "-B", str(VERIFY_SIG_PATH),
                        "--mode", "openssh", "--manifest", str(mf_v14_path), "--sig", str(sig_v14),
                        "--allowed-signers", str(allowed), "--artifacts-dir", str(out_v14),
                        "--require-artifacts", "dokitool,shanghai-resolver,frontend-dist.tar.gz,dokitool-chrome-extension.zip",
                    ],
                    check=True, capture_output=True, text=True,
                )
                if node_bin and (REPO_ROOT / "frontend" / "node_modules" / "esbuild").exists():
                    adv = subprocess.run(
                        [
                            node_bin, str(BASELINE_CHECKER_PATH),
                            "--advance-from-manifest", str(mf_v14_path),
                            "--zip", str(zip_v14),
                            "--sig", str(sig_v14),
                            "--allowed-signers", str(allowed),
                            "--baseline", str(baseline_path),
                            "--write",
                        ],
                        capture_output=True, text=True, check=False,
                    )
                    self.assertEqual(adv.returncode, 0, msg=adv.stderr or adv.stdout)
                    updated_baseline = json.loads(baseline_path.read_text(encoding="utf-8"))
                    self.assertEqual(updated_baseline["released_tag"], "v0.1.14")
                    self.assertEqual(updated_baseline["released_extension_version"], "0.1.14")


if __name__ == "__main__":
    unittest.main()
