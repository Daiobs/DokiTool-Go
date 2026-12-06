#!/usr/bin/env python3
"""Offline cryptographic contract tests for scripts/verify-release-signature.py.

Uses real ephemeral OpenSSH Ed25519 keys generated in temporary directories
(never touching ~/.ssh or repository files) to verify Manifest-first OpenSSH
signing/verification, SHA-256/byte-size closure, key rotation, dual `both` mode,
and fail-closed rejection of tampering, wrong namespaces/keys, downgrade, and
unsafe allowed_signers file trust.
"""
from __future__ import annotations

from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
VERIFIER_SCRIPT = ROOT / "scripts/verify-release-signature.py"
HAS_SSH_KEYGEN = shutil.which("ssh-keygen") is not None


def _load_verifier():
    spec = importlib.util.spec_from_file_location("verify_release_signature_testmod", VERIFIER_SCRIPT)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


VERIFIER = _load_verifier()


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _gen_ed25519_keypair(tmp: Path, name: str = "release_key") -> tuple[Path, str]:
    key_path = tmp / name
    proc = subprocess.run(
        ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "test@dokitool.com", "-f", str(key_path)],
        capture_output=True,
        text=True,
        check=True,
    )
    _ = proc
    pub_parts = (tmp / f"{name}.pub").read_text(encoding="utf-8").strip().split()
    return key_path, f"{pub_parts[0]} {pub_parts[1]}"


def _sign_file(key_path: Path, target_file: Path, namespace: str = "dokitool-release") -> Path:
    sig_path = Path(f"{target_file}.sig")
    sig_path.unlink(missing_ok=True)
    subprocess.run(
        ["ssh-keygen", "-Y", "sign", "-f", str(key_path), "-n", namespace, str(target_file)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=True,
    )
    return sig_path


def _write_sample_release(out_dir: Path) -> Path:
    artifacts_payloads = {
        "dokitool": b"fake-dokitool-linux-amd64-binary",
        "shanghai-resolver": b"fake-shanghai-resolver-binary",
        "frontend-dist.tar.gz": b"fake-frontend-tarball-bytes",
        "dokitool-chrome-extension.zip": b"fake-extension-zip-bytes",
    }
    artifacts_meta = {}
    for name, raw in artifacts_payloads.items():
        (out_dir / name).write_bytes(raw)
        artifacts_meta[name] = {"sha256": _sha256_bytes(raw), "size_bytes": len(raw)}
    manifest = {
        "schema_version": "1.0",
        "product_version": "0.1.9",
        "release_channel": "stable",
        "source_ref": "refs/heads/main",
        "source_sha": "a" * 40,
        "source_tree": "b" * 40,
        "release_tag": "v0.1.9",
        "artifacts": artifacts_meta,
    }
    manifest_path = out_dir / "release-manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return manifest_path


@unittest.skipUnless(HAS_SSH_KEYGEN, "ssh-keygen binary not available in test environment")
class VerifyReleaseSignatureTests(unittest.TestCase):
    def _write_stub_gh(self, path: Path, *, exit_code: int = 0) -> Path:
        path.write_text(
            f"#!/usr/bin/env bash\nexit {exit_code}\n",
            encoding="utf-8",
        )
        path.chmod(0o755)
        return path

    def test_valid_openssh_signature_and_artifact_closure_cli(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            key_path, pub = _gen_ed25519_keypair(tmp, "k1")
            signers = tmp / "allowed_signers"
            signers.write_text(f'release@dokitool.com namespaces="dokitool-release" {pub}\n', encoding="utf-8")
            signers.chmod(0o644)

            rel_dir = tmp / "release"
            rel_dir.mkdir()
            manifest_path = _write_sample_release(rel_dir)
            sig_path = _sign_file(key_path, manifest_path)

            proc = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(VERIFIER_SCRIPT),
                    "--mode",
                    "auto",
                    "--strict-file-trust",
                    "--manifest",
                    str(manifest_path),
                    "--sig",
                    str(sig_path),
                    "--allowed-signers",
                    str(signers),
                    "--artifacts-dir",
                    str(rel_dir),
                    "--require-artifacts",
                    "dokitool,shanghai-resolver,frontend-dist.tar.gz,dokitool-chrome-extension.zip",
                    "--json",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stdout={proc.stdout}\nstderr={proc.stderr}")
            data = json.loads(proc.stdout)
            self.assertTrue(data["passed"])
            self.assertEqual(data["effective_mode"], "openssh")
            self.assertEqual(data["release_tag"], "v0.1.9")
            self.assertEqual(len(data["verified_artifacts"]), 4)

    def test_rejects_tampered_manifest_wrong_key_wrong_namespace_and_tampered_artifact(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            key1, pub1 = _gen_ed25519_keypair(tmp, "k1")
            key2, _pub2 = _gen_ed25519_keypair(tmp, "k2")
            signers = tmp / "allowed_signers"
            signers.write_text(f'release@dokitool.com namespaces="dokitool-release" {pub1}\n', encoding="utf-8")
            signers.chmod(0o644)

            rel_dir = tmp / "release"
            rel_dir.mkdir()
            manifest_path = _write_sample_release(rel_dir)
            sig_path = _sign_file(key1, manifest_path)

            # 1. Tampered manifest bytes
            orig_bytes = manifest_path.read_bytes()
            manifest_path.write_bytes(orig_bytes + b" ")
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.verify_openssh_signature(manifest_path, sig_path, signers, strict_file_trust=True)
            manifest_path.write_bytes(orig_bytes)

            # 2. Signed with untrusted key2
            bad_sig = _sign_file(key2, manifest_path)
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.verify_openssh_signature(manifest_path, bad_sig, signers, strict_file_trust=True)

            # 3. Signed under wrong namespace
            wrong_ns_sig = _sign_file(key1, manifest_path, namespace="other-namespace")
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.verify_openssh_signature(manifest_path, wrong_ns_sig, signers, strict_file_trust=True)

            # 4. Wrong principal
            good_sig = _sign_file(key1, manifest_path)
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.verify_openssh_signature(
                    manifest_path, good_sig, signers, principal="other@dokitool.com", strict_file_trust=True
                )

            # 5. Tampered binary fails artifact closure
            (rel_dir / "dokitool").write_bytes(b"tampered-binary-bytes-same-or-diff-len")
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.verify_manifest_artifacts_closure(manifest_path, rel_dir, ["dokitool"])

    def test_auto_mode_never_downgrades_to_slsa_once_key_enrolled(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            _key, pub = _gen_ed25519_keypair(tmp, "k1")
            signers = tmp / "allowed_signers"
            signers.write_text(f'release@dokitool.com namespaces="dokitool-release" {pub}\n', encoding="utf-8")
            signers.chmod(0o644)

            rel_dir = tmp / "release"
            rel_dir.mkdir()
            manifest_path = _write_sample_release(rel_dir)
            # Intentionally DO NOT create release-manifest.json.sig; stub gh always succeeds
            gh_stub = self._write_stub_gh(tmp / "gh", exit_code=0)

            rc = VERIFIER.main(
                [
                    "--mode",
                    "auto",
                    "--manifest",
                    str(manifest_path),
                    "--allowed-signers",
                    str(signers),
                    "--gh-bin",
                    str(gh_stub),
                    "--json",
                ]
            )
            self.assertNotEqual(rc, 0, "auto mode must fail closed when allowed_signers has a key and .sig is missing")

    def test_auto_mode_falls_back_to_slsa_only_before_key_enrollment_and_both_mode_requires_both(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            empty_signers = tmp / "empty_signers"
            empty_signers.write_text("# No active keys enrolled yet\n", encoding="utf-8")
            empty_signers.chmod(0o644)

            rel_dir = tmp / "release"
            rel_dir.mkdir()
            manifest_path = _write_sample_release(rel_dir)
            gh_ok = self._write_stub_gh(tmp / "gh_ok", exit_code=0)
            gh_fail = self._write_stub_gh(tmp / "gh_fail", exit_code=1)

            mode, keys = VERIFIER.resolve_effective_mode("auto", empty_signers)
            self.assertEqual(mode, "slsa")
            self.assertEqual(keys, [])
            self.assertEqual(
                VERIFIER.main(
                    [
                        "--mode",
                        "auto",
                        "--manifest",
                        str(manifest_path),
                        "--allowed-signers",
                        str(empty_signers),
                        "--gh-bin",
                        str(gh_ok),
                    ]
                ),
                0,
            )

            # Dual `both` mode: succeeds only when BOTH OpenSSH and SLSA succeed
            key1, pub1 = _gen_ed25519_keypair(tmp, "k1")
            signers = tmp / "allowed_signers"
            signers.write_text(f'release@dokitool.com namespaces="dokitool-release" {pub1}\n', encoding="utf-8")
            signers.chmod(0o644)
            _sign_file(key1, manifest_path)

            self.assertEqual(
                VERIFIER.main(
                    [
                        "--mode",
                        "both",
                        "--manifest",
                        str(manifest_path),
                        "--allowed-signers",
                        str(signers),
                        "--gh-bin",
                        str(gh_ok),
                    ]
                ),
                0,
            )
            self.assertNotEqual(
                VERIFIER.main(
                    [
                        "--mode",
                        "both",
                        "--manifest",
                        str(manifest_path),
                        "--allowed-signers",
                        str(signers),
                        "--gh-bin",
                        str(gh_fail),
                    ]
                ),
                0,
            )

    def test_key_rotation_and_strict_file_trust_rejections(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            key1, pub1 = _gen_ed25519_keypair(tmp, "k1")
            key2, pub2 = _gen_ed25519_keypair(tmp, "k2")

            # Two active keys in allowed_signers support zero-downtime key rotation
            rotated = tmp / "rotated_signers"
            rotated.write_text(
                f'release@dokitool.com namespaces="dokitool-release" {pub1}\n'
                f'release@dokitool.com namespaces="dokitool-release" {pub2}\n',
                encoding="utf-8",
            )
            rotated.chmod(0o644)
            rel_dir = tmp / "release"
            rel_dir.mkdir()
            manifest_path = _write_sample_release(rel_dir)

            for k in (key1, key2):
                sig = _sign_file(k, manifest_path)
                res = VERIFIER.verify_openssh_signature(manifest_path, sig, rotated, strict_file_trust=True)
                self.assertTrue(res["passed"])

            # World-writable allowed_signers rejected under strict_file_trust
            writable = tmp / "writable_signers"
            writable.write_text(f'release@dokitool.com namespaces="dokitool-release" {pub1}\n', encoding="utf-8")
            writable.chmod(0o666)
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.parse_allowed_signers(writable, strict_file_trust=True)

            # Live and dangling symlinks rejected under strict_file_trust
            live_link = tmp / "live_link"
            live_link.symlink_to(rotated)
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.parse_allowed_signers(live_link, strict_file_trust=True)

            dangling_link = tmp / "dangling_link"
            dangling_link.symlink_to(tmp / "nonexistent")
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.parse_allowed_signers(dangling_link, strict_file_trust=True)

            # Private key leak inside allowed_signers rejected
            leaked = tmp / "leaked_signers"
            leaked_marker = "-----BEGIN OPENSSH " + "PRIVATE KEY-----"
            leaked.write_text(f"{leaked_marker}\nabc\n-----END OPENSSH " + "PRIVATE KEY-----\n", encoding="utf-8")
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.parse_allowed_signers(leaked)

            # Non-Ed25519 key type and missing namespaces pin rejected
            rsa_file = tmp / "rsa_signers"
            rsa_file.write_text('release@dokitool.com namespaces="dokitool-release" ssh-rsa ' + ("A" * 68) + "\n", encoding="utf-8")
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.parse_allowed_signers(rsa_file)

            no_ns = tmp / "no_ns_signers"
            no_ns.write_text(f"release@dokitool.com {pub1}\n", encoding="utf-8")
            with self.assertRaises(VERIFIER.VerificationError):
                VERIFIER.parse_allowed_signers(no_ns)

            # Invalid principal patterns (OpenSSH pattern-list wildcards, negation, comma lists, overlong) rejected
            for bad_principal in (
                "*",
                "*@dokitool.com",
                "release@dokitool.com,other@dokitool.com",
                "!release@dokitool.com",
                "release?@dokitool.com",
                "release@dokitool.com;id",
                "a" * 129,
            ):
                bad_p_file = tmp / "bad_principal_signers"
                bad_p_file.write_text(
                    f'release@dokitool.com namespaces="dokitool-release" {pub2}\n'
                    f'{bad_principal} namespaces="dokitool-release" {pub1}\n',
                    encoding="utf-8",
                )
                with self.assertRaises(VERIFIER.VerificationError, msg=f"must reject principal {bad_principal!r}"):
                    VERIFIER.parse_allowed_signers(bad_p_file)

            # Non-UTF-8 binary allowed_signers returns clean CLI JSON error (no unhandled traceback)
            bad_utf8 = tmp / "bad_utf8_signers"
            bad_utf8.write_bytes(b"\xff\xfe\x00\x80")
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = VERIFIER.main([
                    "--mode", "openssh",
                    "--manifest", str(manifest_path),
                    "--allowed-signers", str(bad_utf8),
                    "--json",
                ])
            self.assertNotEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertFalse(payload["passed"])


if __name__ == "__main__":
    unittest.main()
