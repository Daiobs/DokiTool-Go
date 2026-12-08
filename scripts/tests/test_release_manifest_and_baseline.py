#!/usr/bin/env python3
"""Unit & real OpenSSH Ed25519 contract tests for D2-M1+B1 manifest builder & guards."""
from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
BUILDER_PATH = ROOT / "scripts" / "build-release-manifest.py"
VERIFIER_PATH = ROOT / "scripts" / "verify-release-signature.py"
BASELINE_PATH = ROOT / "frontend" / "src" / "core" / "extensionReleaseBaseline.json"


def _load_mod(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


BUILDER = _load_mod("dokitool_test_build_release_manifest", BUILDER_PATH)


def _make_fake_ext_zip(zip_path: Path, version: str, js_body: bytes, *, compression: int = zipfile.ZIP_DEFLATED) -> None:
    manifest_obj = {
        "manifest_version": 3,
        "name": "DokiTool Test",
        "version": version,
    }
    guide_text = f"DokiTool Chrome MV3 Extension v{version}\nInstall guide body.\n"
    with zipfile.ZipFile(zip_path, "w", compression=compression) as zf:
        zf.writestr("manifest.json", json.dumps(manifest_obj, indent=2) + "\n")
        zf.writestr("INSTALL-UPGRADE.txt", guide_text)
        zf.writestr("background.js", js_body)


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


HISTORICAL_V0113_BASELINE = {
    "schema_version": 1,
    "released_extension_version": "0.1.13",
    "released_tag": "v0.1.13",
    "released_source_sha": "7ba6df897d42cd4b3fc4507333b37bdd3fdbda5f",
    "released_zip_sha256": "175c74bcff4ad1cc6adda7577310eab0942104b3e085f39ff9e1c4cddb179f45",
    "content_sha256": "fddd7a68a485acd892887bc8846ddd4fbbac2ad5e6082ad6eff930be6a7ba9f4",
    "logic_sha256": "a59967107946003f8da6b8c5a7ec5780f2a12318dcf44a51c606cf0789699d34",
}


class ReleaseManifestAndBaselineTests(unittest.TestCase):
    def test_repo_baseline_is_valid_and_aligned_with_extension_ssot(self) -> None:
        baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
        ext_meta = json.loads((ROOT / "frontend/src/core/extensionReleaseMeta.json").read_text(encoding="utf-8"))
        self.assertEqual(baseline["schema_version"], 1)
        self.assertRegex(baseline["released_extension_version"], r"^\d+\.\d+\.\d+$")
        self.assertRegex(baseline["released_tag"], r"^v\d+\.\d+\.\d+$")
        self.assertRegex(baseline["released_source_sha"], r"^[0-9a-f]{40}$")
        for key in ("released_zip_sha256", "content_sha256", "logic_sha256"):
            self.assertRegex(baseline[key], r"^[0-9a-f]{64}$")
        base_tuple = tuple(int(p) for p in baseline["released_extension_version"].split("."))
        meta_tuple = tuple(int(p) for p in ext_meta["version"].split("."))
        self.assertGreaterEqual(base_tuple, (0, 1, 14))
        self.assertGreaterEqual(meta_tuple, base_tuple)

    def test_content_and_logic_hashes_are_compression_independent_and_normalize_version_only(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            zip_deflate = tmp / "v1-deflate.zip"
            zip_store = tmp / "v1-store.zip"
            zip_bumped_same_logic = tmp / "v2-same-logic.zip"
            zip_changed_logic = tmp / "v1-changed-logic.zip"

            _make_fake_ext_zip(zip_deflate, "0.1.13", b"console.log('logic-a');", compression=zipfile.ZIP_DEFLATED)
            _make_fake_ext_zip(zip_store, "0.1.13", b"console.log('logic-a');", compression=zipfile.ZIP_STORED)
            _make_fake_ext_zip(zip_bumped_same_logic, "0.1.14", b"console.log('logic-a');")
            _make_fake_ext_zip(zip_changed_logic, "0.1.13", b"console.log('logic-b');")

            # Outer ZIP bytes differ between STORED and DEFLATED, while content/logic hashes are 100% identical
            self.assertNotEqual(_sha256_file(zip_deflate), _sha256_file(zip_store))
            h_deflate = BUILDER.compute_extension_zip_content_hashes(zip_deflate)
            h_store = BUILDER.compute_extension_zip_content_hashes(zip_store)
            self.assertEqual(h_deflate["content_sha256"], h_store["content_sha256"])
            self.assertEqual(h_deflate["logic_sha256"], h_store["logic_sha256"])

            # Empty version bump changes content_sha256 (manifest.json) while keeping logic_sha256 identical
            h_bumped = BUILDER.compute_extension_zip_content_hashes(zip_bumped_same_logic)
            self.assertNotEqual(h_deflate["content_sha256"], h_bumped["content_sha256"])
            self.assertEqual(h_deflate["logic_sha256"], h_bumped["logic_sha256"])

            # Real JS logic change alters BOTH content_sha256 and logic_sha256
            h_changed = BUILDER.compute_extension_zip_content_hashes(zip_changed_logic)
            self.assertNotEqual(h_deflate["content_sha256"], h_changed["content_sha256"])
            self.assertNotEqual(h_deflate["logic_sha256"], h_changed["logic_sha256"])

    def test_build_release_manifest_cross_checks_and_openssh_ed25519_verification(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            out_dir = tmp / "out"
            dist_dir = tmp / "dist"
            out_dir.mkdir()
            (dist_dir / "helper").mkdir(parents=True)

            (out_dir / "dokitool").write_bytes(b"fake-dokitool-bin")
            (out_dir / "shanghai-resolver").write_bytes(b"fake-shanghai-bin")
            (out_dir / "frontend-dist.tar.gz").write_bytes(b"fake-frontend-tar-gz")
            ext_zip = out_dir / "dokitool-chrome-extension.zip"
            _make_fake_ext_zip(ext_zip, "0.1.14", b"console.log('v14');")
            shutil.copy2(ext_zip, dist_dir / "helper" / "dokitool-chrome-extension.zip")
            (dist_dir / "index.html").write_text("<html></html>", encoding="utf-8")
            (dist_dir / "helper" / "extension-version.json").write_text(
                json.dumps(
                    {
                        "version": "0.1.14",
                        "download_url": "/helper/dokitool-chrome-extension.zip",
                        "sha256": _sha256_file(ext_zip),
                        "size_bytes": ext_zip.stat().st_size,
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            # Independent product_version (0.1.15) != extension_version (0.1.14) builds cleanly
            manifest = BUILDER.build_release_manifest(
                out_dir=out_dir,
                dist_dir=dist_dir,
                product_version="0.1.15",
                extension_version="0.1.14",
                release_channel="stable",
                source_sha="a" * 40,
                source_tree="b" * 40,
                release_tag="v0.1.15",
                go_version="go version go1.27.4 linux/amd64",
                node_version="v24.0.0",
            )
            self.assertEqual(manifest["schema_version"], "1.0")
            self.assertEqual(manifest["product_version"], "0.1.15")
            self.assertEqual(manifest["extension_version"], "0.1.14")
            self.assertEqual(len(manifest["extension_content_sha256"]), 64)
            self.assertEqual(len(manifest["extension_logic_sha256"]), 64)
            self.assertEqual(
                set(manifest["artifacts"].keys()),
                {"dokitool", "shanghai-resolver", "frontend-dist.tar.gz", "dokitool-chrome-extension.zip"},
            )

            # Cross-check mismatch fails closed
            with self.assertRaisesRegex(ValueError, "manifest.json version"):
                BUILDER.build_release_manifest(
                    out_dir=out_dir,
                    dist_dir=dist_dir,
                    product_version="0.1.15",
                    extension_version="0.1.13",
                    release_channel="stable",
                    source_sha="a" * 40,
                    source_tree="b" * 40,
                    release_tag="v0.1.15",
                    go_version="go1.27.4",
                    node_version="v24",
                )

            # Real OpenSSH Ed25519 signing + verify-release-signature.py verification (if ssh-keygen available)
            ssh_keygen = shutil.which("ssh-keygen")
            if ssh_keygen:
                key_path = tmp / "release_ed25519"
                subprocess.run(
                    [ssh_keygen, "-q", "-t", "ed25519", "-N", "", "-f", str(key_path)],
                    check=True,
                )
                pub_parts = (tmp / "release_ed25519.pub").read_text(encoding="utf-8").strip().split()
                allowed = tmp / "allowed_signers"
                allowed.write_text(
                    f'release@dokitool.com namespaces="dokitool-release" {pub_parts[0]} {pub_parts[1]}\n',
                    encoding="utf-8",
                )
                mf_path = out_dir / "release-manifest.json"
                mf_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                subprocess.run(
                    [ssh_keygen, "-Y", "sign", "-f", str(key_path), "-n", "dokitool-release", str(mf_path)],
                    check=True,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                )
                verify_ok = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        str(VERIFIER_PATH),
                        "--mode",
                        "openssh",
                        "--manifest",
                        str(mf_path),
                        "--sig",
                        str(out_dir / "release-manifest.json.sig"),
                        "--allowed-signers",
                        str(allowed),
                        "--artifacts-dir",
                        str(out_dir),
                        "--require-artifacts",
                        "dokitool,shanghai-resolver,frontend-dist.tar.gz,dokitool-chrome-extension.zip",
                        "--json",
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(verify_ok.returncode, 0, msg=verify_ok.stderr)
                report = json.loads(verify_ok.stdout)
                self.assertTrue(report["passed"])
                self.assertEqual(report["extension_version"], "0.1.14")
                self.assertEqual(report["extension_logic_sha256"], manifest["extension_logic_sha256"])

                # Tampering extension_logic_sha256 invalidates the Ed25519 signature fail-closed
                tampered = dict(manifest)
                tampered["extension_logic_sha256"] = "0" * 64
                mf_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                verify_tampered = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        str(VERIFIER_PATH),
                        "--mode",
                        "openssh",
                        "--manifest",
                        str(mf_path),
                        "--sig",
                        str(out_dir / "release-manifest.json.sig"),
                        "--allowed-signers",
                        str(allowed),
                        "--json",
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(verify_tampered.returncode, 1)

                # Legacy v0.1.13 manifest without extension_* fields continues to verify cleanly
                legacy_mf = {
                    k: v
                    for k, v in manifest.items()
                    if k not in ("extension_version", "extension_content_sha256", "extension_logic_sha256")
                }
                legacy_path = tmp / "legacy-manifest.json"
                legacy_path.write_text(json.dumps(legacy_mf, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                subprocess.run(
                    [ssh_keygen, "-Y", "sign", "-f", str(key_path), "-n", "dokitool-release", str(legacy_path)],
                    check=True,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                )
                verify_legacy = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        str(VERIFIER_PATH),
                        "--mode",
                        "openssh",
                        "--manifest",
                        str(legacy_path),
                        "--sig",
                        str(tmp / "legacy-manifest.json.sig"),
                        "--allowed-signers",
                        str(allowed),
                        "--json",
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(verify_legacy.returncode, 0, msg=verify_legacy.stderr)
                self.assertTrue(json.loads(verify_legacy.stdout)["passed"])

    def test_live_previous_stable_guard_matrix(self) -> None:
        v13_baseline = dict(HISTORICAL_V0113_BASELINE)
        legacy_v13_manifest = {
            "schema_version": "1.0",
            "release_tag": "v0.1.13",
            "product_version": "0.1.13",
            "artifacts": {
                "dokitool-chrome-extension.zip": {"sha256": v13_baseline["released_zip_sha256"]},
            },
        }
        # 1) Initial migration: post-PR-#190 unbumped 0.1.13 with changed logic MUST be blocked!
        post_pr190_unbumped = {
            "release_tag": "v0.1.14",
            "product_version": "0.1.14",
            "extension_version": "0.1.13",
            "extension_content_sha256": "8" * 64,
            "extension_logic_sha256": "9" * 64,
            "artifacts": {"dokitool-chrome-extension.zip": {"sha256": "f" * 64}},
        }
        passed, status, err = BUILDER.verify_extension_bump_against_previous_manifest(
            legacy_v13_manifest, post_pr190_unbumped, baseline=v13_baseline
        )
        self.assertFalse(passed)
        self.assertEqual(status, "unbumped_extension_change")
        self.assertIn("v0.1.13", err or "")

        # 2) Initial migration: bumping extension_version to 0.1.14 PASSES cleanly!
        v14_upgraded = {
            **post_pr190_unbumped,
            "extension_version": "0.1.14",
        }
        passed2, status2, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            legacy_v13_manifest, v14_upgraded, baseline=v13_baseline
        )
        self.assertTrue(passed2)
        self.assertEqual(status2, "upgraded")

        # 3) Pure product release v0.1.15 (extension_version stays 0.1.14, logic unchanged even if outer ZIP differs!)
        v15_pure_product = {
            "release_tag": "v0.1.15",
            "product_version": "0.1.15",
            "extension_version": "0.1.14",
            "extension_content_sha256": v14_upgraded["extension_content_sha256"],
            "extension_logic_sha256": v14_upgraded["extension_logic_sha256"],
            "artifacts": {"dokitool-chrome-extension.zip": {"sha256": "e" * 64}},  # different zlib stream
        }
        passed3, status3, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            v14_upgraded, v15_pure_product
        )
        self.assertTrue(passed3)
        self.assertEqual(status3, "unchanged")

        # 4) Anti-stale-baseline safeguard: v0.1.14 published, baseline not updated yet, extension changed without bump -> BLOCKED!
        v15_unbumped_after_v14 = {
            **v15_pure_product,
            "extension_content_sha256": "7" * 64,
            "extension_logic_sha256": "6" * 64,
        }
        passed4, status4, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            v14_upgraded, v15_unbumped_after_v14
        )
        self.assertFalse(passed4)
        self.assertEqual(status4, "unbumped_extension_change")

        # 5) Empty bump (0.1.14 -> 0.1.15 with identical logic_sha256) -> BLOCKED!
        v15_empty_bump = {
            **v15_pure_product,
            "extension_version": "0.1.15",
            "extension_content_sha256": "5" * 64,
            "extension_logic_sha256": v14_upgraded["extension_logic_sha256"],
        }
        passed5, status5, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            v14_upgraded, v15_empty_bump
        )
        self.assertFalse(passed5)
        self.assertEqual(status5, "empty_bump")

        # 6) Version regression (0.1.14 -> 0.1.13) -> BLOCKED!
        v15_regressed = {**v15_unbumped_after_v14, "extension_version": "0.1.13"}
        passed6, status6, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            v14_upgraded, v15_regressed
        )
        self.assertFalse(passed6)
        self.assertEqual(status6, "version_regressed")

        # 7) Candidate build-<7hex> allows unbumped change when explicitly permitted
        passed7, status7, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            v14_upgraded, v15_unbumped_after_v14, allow_unbumped_candidate=True
        )
        self.assertTrue(passed7)
        self.assertEqual(status7, "unbumped_candidate_allowed")

    def test_r192_02_strict_zip_anchor_and_fail_closed_git_ancestry_classification(self) -> None:
        v13_baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
        # (a) zip_anchor_matches MUST reject missing/empty/mismatched SHA-256 on EITHER side!
        # Construct an unbumped target whose logic differs from baseline, but whose legacy prev
        # manifest has missing/empty/mismatched ZIP SHA — baseline anchor MUST NOT be trusted.
        target_same_ver_diff_logic = {
            "release_tag": "v0.1.14",
            "product_version": "0.1.14",
            "extension_version": "0.1.13",
            "extension_content_sha256": "8" * 64,
            "extension_logic_sha256": "9" * 64,
            "artifacts": {"dokitool-chrome-extension.zip": {"sha256": "f" * 64}},
        }
        # Missing prev ZIP SHA: cannot trust baseline anchor (would only trust if both 64-hex match)
        legacy_no_zip_sha = {
            "schema_version": "1.0",
            "release_tag": "v0.1.13",
            "product_version": "0.1.13",
            "artifacts": {"dokitool-chrome-extension.zip": {}},
        }
        # Missing baseline ZIP SHA: MUST NOT anchor baseline
        baseline_no_zip_sha = {**v13_baseline, "released_zip_sha256": ""}
        legacy_with_zip_sha = {
            "schema_version": "1.0",
            "release_tag": "v0.1.13",
            "product_version": "0.1.13",
            "artifacts": {"dokitool-chrome-extension.zip": {"sha256": v13_baseline["released_zip_sha256"]}},
        }
        # When baseline is invalid/missing zip_sha, anchor is NOT used -> falls back to raw legacy zip check
        p_no_base_sha, st_no_base_sha, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            legacy_with_zip_sha, target_same_ver_diff_logic, baseline=baseline_no_zip_sha
        )
        self.assertFalse(p_no_base_sha)
        self.assertEqual(st_no_base_sha, "unbumped_legacy_zip_change")

        # When prev_manifest has DIFFERENT zip_sha than baseline, anchor is NOT used even if target
        # copied baseline's logic_sha256 (prevents forged anchor match!)
        legacy_diff_zip = {
            "schema_version": "1.0",
            "release_tag": "v0.1.13",
            "product_version": "0.1.13",
            "artifacts": {"dokitool-chrome-extension.zip": {"sha256": "1" * 64}},
        }
        target_claiming_baseline_logic = {
            "release_tag": "v0.1.14",
            "product_version": "0.1.14",
            "extension_version": "0.1.13",
            "extension_content_sha256": v13_baseline["content_sha256"],
            "extension_logic_sha256": v13_baseline["logic_sha256"],
            "artifacts": {"dokitool-chrome-extension.zip": {"sha256": "2" * 64}},
        }
        p_diff_zip, st_diff_zip, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            legacy_diff_zip, target_claiming_baseline_logic, baseline=v13_baseline
        )
        self.assertFalse(p_diff_zip)
        self.assertEqual(st_diff_zip, "unbumped_legacy_zip_change")

        # Missing prev zip_sha also refuses to bind baseline anchor (does NOT trigger unbumped_extension_change
        # via false baseline binding when baseline doesn't match prev_manifest)
        self.assertFalse(BUILDER.validate_baseline_anchor(baseline_no_zip_sha))
        self.assertTrue(BUILDER.validate_baseline_anchor(v13_baseline))
        p_missing_prev_zip, st_missing_prev_zip, _ = BUILDER.verify_extension_bump_against_previous_manifest(
            legacy_no_zip_sha, target_same_ver_diff_logic, baseline=v13_baseline
        )
        self.assertNotEqual(st_missing_prev_zip, "unbumped_extension_change")
        self.assertTrue(p_missing_prev_zip or st_missing_prev_zip != "unbumped_extension_change")

        # (b) Fail-closed git ancestry classification in a real temporary git repo
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td) / "repo"
            repo.mkdir()

            def _git(*args: str) -> str:
                return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=True).stdout.strip()

            _git("init", "-b", "main")
            _git("config", "user.email", "test@example.test")
            _git("config", "user.name", "Test")
            (repo / "f.txt").write_text("c1\n", encoding="utf-8")
            _git("add", "f.txt")
            _git("commit", "-m", "c1")
            sha_c1 = _git("rev-parse", "HEAD")

            (repo / "f.txt").write_text("c2\n", encoding="utf-8")
            _git("add", "f.txt")
            _git("commit", "-m", "c2")
            sha_c2 = _git("rev-parse", "HEAD")

            (repo / "f.txt").write_text("c3\n", encoding="utf-8")
            _git("add", "f.txt")
            _git("commit", "-m", "c3")
            sha_c3 = _git("rev-parse", "HEAD")

            # Divergent side branch from c1
            _git("checkout", "-b", "side", sha_c1)
            (repo / "side.txt").write_text("side\n", encoding="utf-8")
            _git("add", "side.txt")
            _git("commit", "-m", "side-commit")
            sha_side = _git("rev-parse", "HEAD")
            _git("checkout", "main")

            prev_at_c2 = {"release_tag": "v0.1.14", "source_sha": sha_c2}

            # 1) Normal descendant (c2 -> c3): MUST run bump verification
            ok1, st1, err1 = BUILDER.classify_prev_release_ancestry(prev_at_c2, target_sha=sha_c3, repo_dir=repo)
            self.assertTrue(ok1, msg=err1)
            self.assertEqual(st1, "descendant_or_same")

            # 2) Same commit (c2 == c2): MUST run bump verification
            ok2, st2, err2 = BUILDER.classify_prev_release_ancestry(prev_at_c2, target_sha=sha_c2, repo_dir=repo)
            self.assertTrue(ok2, msg=err2)
            self.assertEqual(st2, "descendant_or_same")

            # 3) Verified historical ancestor (c1 -> c2): explicit safe skip
            ok3, st3, err3 = BUILDER.classify_prev_release_ancestry(prev_at_c2, target_sha=sha_c1, repo_dir=repo)
            self.assertTrue(ok3, msg=err3)
            self.assertEqual(st3, "historical_ancestor_of_prev")

            # 4) Missing source_sha in prev manifest -> FAIL CLOSED (never silently skipped!)
            ok4, st4, _ = BUILDER.classify_prev_release_ancestry({"release_tag": "v0.1.14"}, target_sha=sha_c3, repo_dir=repo)
            self.assertFalse(ok4)
            self.assertEqual(st4, "invalid_prev_source_sha")

            # 5) Unknown / shallow-missing git object -> FAIL CLOSED!
            ok5, st5, _ = BUILDER.classify_prev_release_ancestry({"release_tag": "v0.1.14", "source_sha": "f" * 40}, target_sha=sha_c3, repo_dir=repo)
            self.assertFalse(ok5)
            self.assertEqual(st5, "git_commit_missing")

            # 6) Divergent non-linear history (side vs c2) -> FAIL CLOSED!
            ok6, st6, _ = BUILDER.classify_prev_release_ancestry(prev_at_c2, target_sha=sha_side, repo_dir=repo)
            self.assertFalse(ok6)
            self.assertEqual(st6, "divergent_history")

            # 7) Non-git directory -> FAIL CLOSED!
            not_git = Path(td) / "not-a-repo"
            not_git.mkdir()
            ok7, st7, _ = BUILDER.classify_prev_release_ancestry(prev_at_c2, target_sha=sha_c3, repo_dir=not_git)
            self.assertFalse(ok7)
            self.assertEqual(st7, "git_commit_missing")

            # 8) R192-03: read_repo_versions fails closed when VERSION is missing
            with self.assertRaises(ValueError):
                BUILDER.read_repo_versions(not_git)

        # (c) select_previous_stable_tag SemVer ordering & filtering
        self.assertEqual(
            BUILDER.select_previous_stable_tag(
                [
                    {"tagName": "v0.1.9", "isDraft": False, "isPrerelease": False},
                    {"tagName": "v0.1.15", "isDraft": True, "isPrerelease": False},
                    {"tagName": "v0.1.15-rc.1", "isDraft": False, "isPrerelease": True},
                    {"tagName": "v0.1.14", "isDraft": False, "isPrerelease": False},
                    {"tagName": "v0.1.13", "isDraft": False, "isPrerelease": False},
                    {"tagName": "build-abcdef0", "isDraft": False, "isPrerelease": True},
                ],
                current_tag="v0.1.14",
            ),
            "v0.1.13",
        )
        self.assertEqual(BUILDER.select_previous_stable_tag([], current_tag="v0.1.14"), "")


if __name__ == "__main__":
    unittest.main()
