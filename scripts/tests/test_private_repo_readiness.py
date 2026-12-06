#!/usr/bin/env python3
"""Regression guardrails for GitHub Free private-repo readiness & public surface decoupling."""
from __future__ import annotations

import ast
from pathlib import Path
import re
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]


def _extract_optional_keys(shell_script_path: Path) -> set[str]:
    text = shell_script_path.read_text(encoding="utf-8")
    m = re.search(r"optional_keys\s*=\s*(\{[^}]+\})", text, re.DOTALL)
    assert m is not None, f"optional_keys set not found in {shell_script_path}"
    parsed = ast.literal_eval(m.group(1))
    assert isinstance(parsed, set)
    return parsed


PUBLIC_WEB_TEXT_SUFFIXES = {".vue", ".ts", ".js", ".mjs", ".html", ".txt", ".xml", ".json", ".css"}


def _iter_public_web_files() -> list[Path]:
    files: list[Path] = []
    index_html = REPO_ROOT / "frontend/index.html"
    if index_html.is_file():
        files.append(index_html)
    for base in (REPO_ROOT / "frontend/public", REPO_ROOT / "frontend/src"):
        if not base.is_dir():
            continue
        for p in sorted(base.rglob("*")):
            if not p.is_file():
                continue
            if p.suffix.lower() not in PUBLIC_WEB_TEXT_SUFFIXES:
                continue
            files.append(p)
    return files


class PrivateRepoReadinessTests(unittest.TestCase):
    def test_public_facing_surfaces_contain_no_github_repo_links(self) -> None:
        targets = list(_iter_public_web_files()) + [
            REPO_ROOT / "tools/dokitool-agent/pyproject.toml",
            REPO_ROOT / "docs/openapi.json",
        ]
        self.assertGreater(len(targets), 10, "expected dynamic scan to cover public frontend tree")
        for path in targets:
            rel = path.relative_to(REPO_ROOT).as_posix()
            text = path.read_text(encoding="utf-8")
            self.assertNotIn(
                "github.com/Daiobs/DokiTool-Go",
                text,
                f"Public-facing file {rel} must not hardcode a GitHub repo URL that breaks when repo turns private",
            )

    def test_public_web_surfaces_omit_private_incompatible_release_promises(self) -> None:
        forbidden_patterns = (
            (re.compile(r"GitHub\s+Releases?", re.IGNORECASE), "GitHub Releases public verification link/promise"),
            (re.compile(r"SLSA\s+v1", re.IGNORECASE), "SLSA v1 public verification promise (skipped on GitHub Free Private)"),
            (re.compile(r"release-manifest\.json", re.IGNORECASE), "private release-manifest.json verification promise"),
        )
        for path in _iter_public_web_files():
            rel = path.relative_to(REPO_ROOT).as_posix()
            if rel.startswith("frontend/public/licenses/"):
                continue
            text = path.read_text(encoding="utf-8")
            for pattern, desc in forbidden_patterns:
                self.assertIsNone(
                    pattern.search(text),
                    f"Public web file {rel} must not contain {desc}",
                )

    def test_release_workflow_supports_private_repo_openssh_and_blocks_unsigned_publish(self) -> None:
        wf = (REPO_ROOT / ".github/workflows/release-build.yml").read_text(encoding="utf-8")
        # SLSA attestation must skip automatically on private repos
        self.assertIn("github.event.repository.private != true", wf)
        # OpenSSH signing & self-verify must be wired
        self.assertIn("secrets.DOKITOOL_RELEASE_SIGNING_KEY", wf)
        self.assertIn("ssh-keygen -Y sign", wf)
        self.assertIn("scripts/verify-release-signature.py", wf)
        self.assertIn("release-manifest.json.sig", wf)
        # Must fail closed if neither OpenSSH nor SLSA authenticated the release
        self.assertIn('"$OPENSSH_SIGNED" != "true" ] && [ "$SLSA_ATTESTED" != "true"', wf)

    def test_deploy_and_rollback_share_identical_release_conf_optional_keys(self) -> None:
        deploy_keys = _extract_optional_keys(REPO_ROOT / "ops/release/deploy.sh")
        rollback_keys = _extract_optional_keys(REPO_ROOT / "ops/release/rollback.sh")
        self.assertEqual(
            deploy_keys,
            rollback_keys,
            "deploy.sh and rollback.sh must keep identical release.conf optional_keys allowlists",
        )
        for required_verify_key in (
            "VERIFY_MODE",
            "ALLOWED_SIGNERS_FILE",
            "SIGNER_IDENTITY",
            "SIGNING_NAMESPACE",
        ):
            self.assertIn(required_verify_key, deploy_keys)

    def test_allowed_signers_template_clean_and_safe(self) -> None:
        signers_path = REPO_ROOT / "ops/release/allowed_signers"
        self.assertFalse(signers_path.is_symlink(), "ops/release/allowed_signers must not be a symlink")
        signers = signers_path.read_text(encoding="utf-8")
        self.assertIn('namespaces="dokitool-release"', signers)
        self.assertNotIn("PRIVATE KEY", signers)

    def test_deploy_and_rollback_enforce_principal_regex_parity(self) -> None:
        expected_snippet = 're.fullmatch(r"[A-Za-z0-9._@+-]{1,128}", entry_principal)'
        for rel in ("ops/release/deploy.sh", "ops/release/rollback.sh"):
            text = (REPO_ROOT / rel).read_text(encoding="utf-8")
            self.assertIn(
                expected_snippet,
                text,
                f"{rel} must enforce PRINCIPAL_RE parity on every allowed_signers entry",
            )


if __name__ == "__main__":
    unittest.main()
