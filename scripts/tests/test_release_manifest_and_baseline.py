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


class ReleaseManifestAndBaselineTests(unittest.TestCase):
    def test_repo_baseline_is_anchored_to_authentic_v0113_release(self) -> None:
        baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
        self.assertEqual(baseline["schema_version"], 1)
        self.assertEqual(baseline["released_extension_version"], "0.1.13")
        self.assertEqual(baseline["released_tag"], "v0.1.13")
        self.assertEqual(baseline["released_source_sha"], "7ba6df897d42cd4b3fc4507333b37bdd3fdbda5f")
        self.assertEqual(
            baseline["released_zip_sha256"],
            "175c74bcff4ad1cc6adda7577310eab0942104b3e085f39ff9e1c4cddb179f45",
        )
        self.assertEqual(
            baseline["content_sha256"],
            "fddd7a68a485acd892887bc8846ddd4fbbac2ad5e6082ad6eff930be6a7ba9f4",
        )
        self.assertEqual(
            baseline["logic_sha256"],
            "a59967107946003f8da6b8c5a7ec5780f2a12318dcf44a51c606cf0789699d34",
        )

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
        v13_baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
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


if __name__ == "__main__":
    unittest.main()
