#!/usr/bin/env python3
"""Fail-closed Manifest-first release verifier supporting OpenSSH Ed25519 and SLSA v1.

Zero third-party dependencies (Python 3.9+ stdlib only). Supports smooth transition:
  - Public pre-enrollment (`mode=auto` with no active key in allowed_signers): SLSA v1
  - Public dual transition (`mode=both`): requires BOTH OpenSSH Ed25519 and SLSA v1
  - Enrolled / GitHub Free Private (`mode=openssh` or `mode=auto` with active key):
    pure offline OpenSSH Ed25519 verification (`ssh-keygen -Y verify`) of
    `release-manifest.json.sig` + SHA-256 & byte-size closure of all release artifacts.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

DEFAULT_REPO = "Daiobs/DokiTool-Go"
DEFAULT_SOURCE_REF = "refs/heads/main"
DEFAULT_PRINCIPAL = "release@dokitool.com"
DEFAULT_NAMESPACE = "dokitool-release"
DEFAULT_ALLOWED_SIGNERS = Path(__file__).resolve().parents[1] / "ops/release/allowed_signers"

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
PRIVATE_KEY_MARKER_RE = re.compile(r"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----")
PRINCIPAL_RE = re.compile(r"^[A-Za-z0-9._@+-]{1,128}$")
NAMESPACE_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


class VerificationError(RuntimeError):
    """Raised when any fail-closed trust or cryptographic verification step fails."""


def parse_allowed_signers(
    allowed_signers_path: Path,
    *,
    expected_namespace: str = DEFAULT_NAMESPACE,
    strict_file_trust: bool = False,
) -> List[Dict[str, str]]:
    """Parse and validate an OpenSSH allowed_signers file.

    Returns a list of active key records (`principal`, `key_type`, `key_body`).
    Raises VerificationError on malformed syntax, non-Ed25519 keys, missing namespace
    pinning, private key leaks, or unsafe filesystem permissions when strict_file_trust=True.
    """
    if strict_file_trust and allowed_signers_path.is_symlink():
        raise VerificationError(
            f"allowed_signers path must be a regular non-symlink file: {allowed_signers_path}"
        )
    if not allowed_signers_path.exists():
        return []
    if strict_file_trust:
        if not allowed_signers_path.is_file():
            raise VerificationError(
                f"allowed_signers path must be a regular non-symlink file: {allowed_signers_path}"
            )
        st = allowed_signers_path.stat()
        mode = stat.S_IMODE(st.st_mode)
        if mode & (stat.S_IWGRP | stat.S_IWOTH):
            raise VerificationError(
                f"allowed_signers file must not be group/world-writable (mode={oct(mode)}): {allowed_signers_path}"
            )
        if st.st_uid not in (0, os.geteuid()):
            raise VerificationError(
                f"allowed_signers file must be owned by root or current user (uid={st.st_uid}): {allowed_signers_path}"
            )
    elif not allowed_signers_path.is_file():
        raise VerificationError(f"allowed_signers path is not a file: {allowed_signers_path}")

    raw_text = allowed_signers_path.read_text(encoding="utf-8")
    if PRIVATE_KEY_MARKER_RE.search(raw_text):
        raise VerificationError(
            f"private key material detected inside allowed_signers file: {allowed_signers_path}"
        )

    active_keys: List[Dict[str, str]] = []
    for lineno, raw_line in enumerate(raw_text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        tokens = line.split()
        if len(tokens) < 4:
            raise VerificationError(
                f"{allowed_signers_path}:{lineno}: expected '<principal> namespaces=\"{expected_namespace}\" ssh-ed25519 <pubkey>'"
            )
        principal = tokens[0]
        if not PRINCIPAL_RE.fullmatch(principal):
            raise VerificationError(
                f"{allowed_signers_path}:{lineno}: invalid principal {principal!r}"
            )
        # Find ssh-ed25519 key token and inspect options between principal and key_type.
        key_idx = None
        for idx in range(1, len(tokens)):
            if tokens[idx].startswith("ssh-") or tokens[idx].startswith("sk-ssh-") or tokens[idx].startswith("ecdsa-"):
                key_idx = idx
                break
        if key_idx is None or key_idx + 1 >= len(tokens):
            raise VerificationError(
                f"{allowed_signers_path}:{lineno}: missing SSH public key type/body"
            )
        key_type = tokens[key_idx]
        if key_type != "ssh-ed25519":
            raise VerificationError(
                f"{allowed_signers_path}:{lineno}: only ssh-ed25519 keys are permitted (got {key_type!r})"
            )
        options_str = " ".join(tokens[1:key_idx])
        ns_match = re.search(r'(?:^|[,\s])namespaces="([^"]+)"', options_str)
        if not ns_match:
            raise VerificationError(
                f"{allowed_signers_path}:{lineno}: key entry must pin namespaces=\"{expected_namespace}\""
            )
        pinned_namespaces = [item.strip() for item in ns_match.group(1).split(",") if item.strip()]
        if expected_namespace not in pinned_namespaces:
            raise VerificationError(
                f"{allowed_signers_path}:{lineno}: pinned namespaces {pinned_namespaces!r} do not include {expected_namespace!r}"
            )
        key_body = tokens[key_idx + 1]
        if not re.fullmatch(r"[A-Za-z0-9+/=]{40,256}", key_body):
            raise VerificationError(
                f"{allowed_signers_path}:{lineno}: malformed Ed25519 public key base64 body"
            )
        active_keys.append(
            {
                "principal": principal,
                "key_type": key_type,
                "key_body": key_body,
                "namespaces": ",".join(pinned_namespaces),
            }
        )

    return active_keys


def resolve_effective_mode(
    requested_mode: str,
    allowed_signers_path: Path,
    *,
    expected_namespace: str = DEFAULT_NAMESPACE,
    strict_file_trust: bool = False,
) -> Tuple[str, List[Dict[str, str]]]:
    """Resolve `auto` fail-closed without allowing silent downgrade once a key is enrolled."""
    if requested_mode not in ("auto", "openssh", "slsa", "both"):
        raise VerificationError(f"unsupported verify mode: {requested_mode!r}")

    keys = parse_allowed_signers(
        allowed_signers_path,
        expected_namespace=expected_namespace,
        strict_file_trust=strict_file_trust,
    )
    if requested_mode == "auto":
        # Once any active Ed25519 key is enrolled in allowed_signers, auto strictly
        # enforces OpenSSH verification and NEVER downgrades to SLSA if .sig is stripped.
        return ("openssh" if keys else "slsa"), keys
    if requested_mode in ("openssh", "both") and not keys:
        raise VerificationError(
            f"mode={requested_mode} requires at least one active ssh-ed25519 key in {allowed_signers_path}"
        )
    return requested_mode, keys


def verify_openssh_signature(
    manifest_path: Path,
    sig_path: Path,
    allowed_signers_path: Path,
    *,
    principal: str = DEFAULT_PRINCIPAL,
    namespace: str = DEFAULT_NAMESPACE,
    ssh_keygen_bin: str = "ssh-keygen",
    strict_file_trust: bool = False,
) -> Dict[str, Any]:
    if not PRINCIPAL_RE.fullmatch(principal):
        raise VerificationError(f"invalid signer principal: {principal!r}")
    if not NAMESPACE_RE.fullmatch(namespace):
        raise VerificationError(f"invalid signing namespace: {namespace!r}")
    if not manifest_path.is_file() or manifest_path.stat().st_size == 0:
        raise VerificationError(f"missing or empty manifest: {manifest_path}")
    if not sig_path.is_file() or sig_path.stat().st_size == 0:
        raise VerificationError(f"missing or empty OpenSSH signature file: {sig_path}")

    keys = parse_allowed_signers(
        allowed_signers_path,
        expected_namespace=namespace,
        strict_file_trust=strict_file_trust,
    )
    if not keys:
        raise VerificationError(
            f"no active ssh-ed25519 keys enrolled in {allowed_signers_path}"
        )
    if not any(k["principal"] == principal for k in keys):
        raise VerificationError(
            f"principal {principal!r} not found in {allowed_signers_path}"
        )

    payload = manifest_path.read_bytes()
    cmd = [
        ssh_keygen_bin,
        "-Y",
        "verify",
        "-f",
        str(allowed_signers_path),
        "-I",
        principal,
        "-n",
        namespace,
        "-s",
        str(sig_path),
    ]
    proc = subprocess.run(
        cmd,
        input=payload,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        stderr_msg = proc.stderr.decode("utf-8", errors="replace").strip()
        stdout_msg = proc.stdout.decode("utf-8", errors="replace").strip()
        detail = stderr_msg or stdout_msg or f"exit status {proc.returncode}"
        raise VerificationError(f"OpenSSH signature verification failed: {detail}")

    return {
        "method": "openssh-ed25519",
        "principal": principal,
        "namespace": namespace,
        "allowed_signers": str(allowed_signers_path),
        "signature": str(sig_path),
        "passed": True,
    }


def verify_slsa_attestation(
    target_path: Path,
    *,
    repo: str = DEFAULT_REPO,
    signer_workflow: Optional[str] = None,
    source_ref: str = DEFAULT_SOURCE_REF,
    gh_bin: str = "gh",
) -> Dict[str, Any]:
    wf = signer_workflow or f"{repo}/.github/workflows/release-build.yml"
    cmd = [
        gh_bin,
        "attestation",
        "verify",
        str(target_path),
        "--repo",
        repo,
        "--signer-workflow",
        wf,
        "--source-ref",
        source_ref,
    ]
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        stderr_msg = proc.stderr.decode("utf-8", errors="replace").strip()
        stdout_msg = proc.stdout.decode("utf-8", errors="replace").strip()
        detail = stderr_msg or stdout_msg or f"exit status {proc.returncode}"
        raise VerificationError(f"SLSA attestation verification failed for {target_path.name}: {detail}")
    return {
        "method": "slsa-v1",
        "repo": repo,
        "signer_workflow": wf,
        "source_ref": source_ref,
        "passed": True,
    }


def verify_manifest_artifacts_closure(
    manifest_path: Path,
    artifacts_dir: Path,
    required_artifacts: Sequence[str],
) -> Dict[str, Dict[str, Any]]:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, dict):
        raise VerificationError("release-manifest.json missing valid 'artifacts' object")

    verified: Dict[str, Dict[str, Any]] = {}
    targets = list(required_artifacts) if required_artifacts else sorted(artifacts.keys())
    for name in targets:
        meta = artifacts.get(name)
        if not isinstance(meta, dict):
            raise VerificationError(f"release-manifest.json missing artifact metadata for {name!r}")
        expected_sha = str(meta.get("sha256") or "").strip().lower()
        expected_size = meta.get("size_bytes")
        if not SHA256_RE.fullmatch(expected_sha):
            raise VerificationError(f"invalid sha256 in manifest for {name!r}")
        if not isinstance(expected_size, int) or expected_size <= 0:
            raise VerificationError(f"invalid size_bytes in manifest for {name!r}")
        artifact_file = artifacts_dir / name
        if not artifact_file.is_file():
            raise VerificationError(f"missing artifact file for verification: {artifact_file}")
        raw = artifact_file.read_bytes()
        actual_size = len(raw)
        actual_sha = hashlib.sha256(raw).hexdigest()
        if actual_size != expected_size:
            raise VerificationError(
                f"artifact {name} size mismatch (expected={expected_size}, actual={actual_size})"
            )
        if actual_sha != expected_sha:
            raise VerificationError(
                f"artifact {name} SHA-256 mismatch (expected={expected_sha}, actual={actual_sha})"
            )
        verified[name] = {"sha256": actual_sha, "size_bytes": actual_size, "passed": True}
    return verified


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Fail-closed Manifest-first verifier for DokiTool releases (OpenSSH Ed25519 / SLSA v1).",
    )
    parser.add_argument("--manifest", required=True, help="Path to release-manifest.json")
    parser.add_argument("--sig", default="", help="Path to OpenSSH .sig file (default: <manifest>.sig)")
    parser.add_argument(
        "--allowed-signers",
        default=str(DEFAULT_ALLOWED_SIGNERS),
        help="Path to OpenSSH allowed_signers file",
    )
    parser.add_argument("--principal", default=DEFAULT_PRINCIPAL, help="Expected signer identity")
    parser.add_argument("--namespace", default=DEFAULT_NAMESPACE, help="Expected OpenSSH signing namespace")
    parser.add_argument(
        "--mode",
        choices=("auto", "openssh", "slsa", "both"),
        default="auto",
        help="Verification mode (auto enforces openssh once allowed_signers has an active key; otherwise slsa)",
    )
    parser.add_argument("--repo", default=DEFAULT_REPO, help="GitHub repository for SLSA verification")
    parser.add_argument("--signer-workflow", default="", help="Expected SLSA signer workflow")
    parser.add_argument("--source-ref", default=DEFAULT_SOURCE_REF, help="Expected SLSA source ref")
    parser.add_argument(
        "--artifacts-dir",
        default="",
        help="Optional directory containing release artifacts to verify SHA-256/size closure against the signed manifest",
    )
    parser.add_argument(
        "--require-artifacts",
        default="",
        help="Comma-separated artifact names to require when --artifacts-dir is given (default: all manifest artifacts)",
    )
    parser.add_argument(
        "--strict-file-trust",
        action="store_true",
        help="Require allowed_signers to be a non-symlink regular file not writable by group/others",
    )
    parser.add_argument("--ssh-keygen-bin", default=os.environ.get("DOKITOOL_SSH_KEYGEN_BIN", "ssh-keygen"))
    parser.add_argument("--gh-bin", default=os.environ.get("DOKITOOL_GH_BIN", "gh"))
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON summary")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_arg_parser().parse_args(argv)
    manifest_path = Path(args.manifest)
    sig_path = Path(args.sig) if args.sig else Path(f"{manifest_path}.sig")
    allowed_signers_path = Path(args.allowed_signers)

    try:
        effective_mode, _ = resolve_effective_mode(
            args.mode,
            allowed_signers_path,
            expected_namespace=args.namespace,
            strict_file_trust=args.strict_file_trust,
        )
        checks: List[Dict[str, Any]] = []
        if effective_mode in ("openssh", "both"):
            checks.append(
                verify_openssh_signature(
                    manifest_path,
                    sig_path,
                    allowed_signers_path,
                    principal=args.principal,
                    namespace=args.namespace,
                    ssh_keygen_bin=args.ssh_keygen_bin,
                    strict_file_trust=args.strict_file_trust,
                )
            )
        if effective_mode in ("slsa", "both"):
            checks.append(
                verify_slsa_attestation(
                    manifest_path,
                    repo=args.repo,
                    signer_workflow=args.signer_workflow or None,
                    source_ref=args.source_ref,
                    gh_bin=args.gh_bin,
                )
            )

        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest_sha = hashlib.sha256(manifest_path.read_bytes()).hexdigest()

        opt_ext_ver = manifest_data.get("extension_version")
        if opt_ext_ver is not None:
            if not isinstance(opt_ext_ver, str) or not re.fullmatch(r"\d+\.\d+\.\d+", opt_ext_ver.strip()):
                raise VerificationError(f"invalid extension_version in release-manifest.json: {opt_ext_ver!r}")
        for opt_hash_key in ("extension_content_sha256", "extension_logic_sha256"):
            opt_hash_val = manifest_data.get(opt_hash_key)
            if opt_hash_val is not None:
                if not isinstance(opt_hash_val, str) or not SHA256_RE.fullmatch(opt_hash_val.strip().lower()):
                    raise VerificationError(f"invalid {opt_hash_key} in release-manifest.json: {opt_hash_val!r}")

        verified_artifacts: Dict[str, Dict[str, Any]] = {}
        if args.artifacts_dir:
            req_list = [x.strip() for x in args.require_artifacts.split(",") if x.strip()]
            verified_artifacts = verify_manifest_artifacts_closure(
                manifest_path,
                Path(args.artifacts_dir),
                req_list,
            )

        report = {
            "passed": True,
            "requested_mode": args.mode,
            "effective_mode": effective_mode,
            "release_tag": manifest_data.get("release_tag"),
            "source_sha": manifest_data.get("source_sha"),
            "manifest_sha256": manifest_sha,
            "checks": checks,
            "verified_artifacts": verified_artifacts,
        }
        if isinstance(opt_ext_ver, str):
            report["extension_version"] = opt_ext_ver.strip()
        for opt_hash_key in ("extension_content_sha256", "extension_logic_sha256"):
            opt_hash_val = manifest_data.get(opt_hash_key)
            if isinstance(opt_hash_val, str):
                report[opt_hash_key] = opt_hash_val.strip().lower()
        if args.json:
            print(json.dumps(report, indent=2, sort_keys=True))
        else:
            art_note = (
                f", artifacts={len(verified_artifacts)}" if verified_artifacts else ""
            )
            print(
                f"OK: verified {manifest_path.name} (tag={report['release_tag']}, "
                f"mode={effective_mode}{art_note})"
            )
        return 0
    except (VerificationError, OSError, UnicodeError, json.JSONDecodeError) as exc:
        if args.json:
            print(json.dumps({"passed": False, "error": str(exc)}, indent=2))
        else:
            print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
