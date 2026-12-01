#!/usr/bin/env python3
"""Offline contract tests for ops/release/deploy.sh and ops/release/rollback.sh.

Verifies manifest-first SLSA v1 verification, SemVer tag (--release v0.1.0) &
SHA resolution, fail-closed drop-in shadowing protection, EXEC_ARGS=inherit &
SIGHUP ExecReload preservation, automatic rollback on smoke failure, and
tag-based rollback without touching any host system or external network.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
DEPLOY_SCRIPT = ROOT / "ops" / "release" / "deploy.sh"
ROLLBACK_SCRIPT = ROOT / "ops" / "release" / "rollback.sh"

OLD_SHA = "1" * 40
NEW_SHA = "2" * 40
ACTIVE_FLAGS = (
    "serve -listen 127.0.0.1:19963 -xhs-page-transport chrome131 "
    "-client-identity caddy -x-tombstone-fallback=fxtwitter "
    "-shared-browser-profile chrome131"
)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _write_exec(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)


def _make_fake_binary(sha: str) -> bytes:
    return f"#!/usr/bin/env bash\nif [ \"${{1:-}}\" = \"version\" ]; then echo '{sha}'; exit 0; fi\nexit 0\n".encode("utf-8")


def _make_frontend_tar(files: dict[str, bytes]) -> tuple[bytes, dict[str, str]]:
    buf = io.BytesIO()
    dist_hashes: dict[str, str] = {}
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for rel in sorted(files):
            raw = files[rel]
            dist_hashes[rel] = _sha256_bytes(raw)
            info = tarfile.TarInfo(name=rel)
            info.size = len(raw)
            info.mode = 0o644
            tf.addfile(info, io.BytesIO(raw))
    return buf.getvalue(), dist_hashes


class ReleaseScriptsContractTests(unittest.TestCase):
    _shared_bin_tmp: tempfile.TemporaryDirectory[str] | None = None
    _shared_bin_dir: Path

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls._shared_bin_tmp = tempfile.TemporaryDirectory(prefix="dokitool-release-mockbin-")
        bin_dir = Path(cls._shared_bin_tmp.name)
        cls._shared_bin_dir = bin_dir

        # Reusable stateless mock executables (parameterized per-sandbox via MOCK_* env vars)
        # avoid repeated OS first-exec scanning across sandboxes while keeping sandboxes 100% isolated.
        _write_exec(
            bin_dir / "gh",
            """#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$MOCK_GH_LOG"
if [ "${1:-}" = "release" ] && [ "${2:-}" = "download" ]; then
  out_dir=""
  patterns=()
  shift 3
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dir) out_dir="$2"; shift 2 ;;
      --pattern) patterns+=("$2"); shift 2 ;;
      --repo) shift 2 ;;
      *) shift ;;
    esac
  done
  for p in "${patterns[@]}"; do
    cp "$MOCK_ARTIFACTS_DIR/$p" "$out_dir/$p"
  done
  exit 0
fi
if [ "${1:-}" = "attestation" ] && [ "${2:-}" = "verify" ]; then
  test -s "$3"
  exit 0
fi
exit 1
""",
        )

        # Reusable systemctl shim: bash fast-path for simple verbs, Python drop-in resolver for show/fail-start
        _write_exec(
            bin_dir / "systemctl",
            """#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$MOCK_SYSTEMCTL_LOG"
cmd="${1:-}"
case "$cmd" in
  ""|daemon-reload|stop|reset-failed|is-active)
    exit 0
    ;;
  start)
    if [ -z "${MOCK_SYSTEMCTL_FAIL_START_SUBSTR:-}" ] && [ -z "${MOCK_SYSTEMCTL_START_LOG:-}" ]; then
      exit 0
    fi
    ;;
  show)
    if [ "${2:-}" = "-p" ] && [ "${3:-}" = "MainPID" ]; then
      echo "0"
      exit 0
    fi
    ;;
esac
exec "${DOKITOOL_PYTHON_BIN:-python3}" - "$@" <<'PY'
import os, sys
from pathlib import Path

dropin_dir = Path(os.environ["MOCK_DROPIN_DIR"])
args = sys.argv[1:]
cmd = args[0] if args else ""

def resolve_dropins():
    exec_start = ""
    exec_reload = ""
    for conf in sorted(dropin_dir.glob("*.conf"), key=lambda p: p.name.encode("utf-8")):
        in_service = False
        for raw in conf.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("[") and line.endswith("]"):
                in_service = line.lower() == "[service]"
                continue
            if not in_service:
                continue
            if line.startswith("ExecStart="):
                val = line[len("ExecStart="):].strip()
                if val:
                    exec_start = val
            elif line.startswith("ExecReload="):
                val = line[len("ExecReload="):].strip()
                if val:
                    exec_reload = val
    return exec_start, exec_reload

if cmd == "start":
    exec_start, _ = resolve_dropins()
    start_log = os.environ.get("MOCK_SYSTEMCTL_START_LOG", "")
    if start_log:
        with open(start_log, "a", encoding="utf-8") as fh:
            fh.write(exec_start + "\\n")
    fail_sub = os.environ.get("MOCK_SYSTEMCTL_FAIL_START_SUBSTR", "")
    if fail_sub and fail_sub in exec_start:
        sys.exit(1)
    sys.exit(0)

if cmd == "show":
    prop = ""
    for i, tok in enumerate(args):
        if tok == "-p" and i + 1 < len(args):
            prop = args[i + 1]
    if prop == "MainPID":
        print("0")
        sys.exit(0)
    exec_start, exec_reload = resolve_dropins()
    if prop == "ExecStart":
        print("ExecStart={ path=/bin/dokitool ; argv[]=" + exec_start + " ; }")
    elif prop == "ExecReload":
        print("ExecReload={ path=/bin/kill ; argv[]=" + exec_reload + " ; }" if exec_reload else "")
    sys.exit(0)
sys.exit(0)
PY
""",
        )

        # Pure-bash mock curl serving /api/platforms, /, and symlinked frontend files
        _write_exec(
            bin_dir / "curl",
            """#!/usr/bin/env bash
set -euo pipefail
url="${!#}"
case "$url" in
  *"/api/platforms"*)
    if [ "${MOCK_FAIL_SMOKE:-0}" = "1" ] && [[ "$url" == *"snap.example.com"* ]]; then
      exit 22
    fi
    printf '{"code":"OK","data":{"platforms":[{"id":"p0"},{"id":"p1"},{"id":"p2"},{"id":"p3"},{"id":"p4"},{"id":"p5"},{"id":"p6"},{"id":"p7"},{"id":"p8"},{"id":"p9"},{"id":"p10"},{"id":"p11"},{"id":"p12"},{"id":"p13"},{"id":"p14"},{"id":"p15"}]}}\\n'
    exit 0
    ;;
  */)
    cat "$MOCK_FRONTEND_SYMLINK/index.html"
    exit 0
    ;;
  *"/assets/"*)
    rel="assets/${url#*/assets/}"
    rel="${rel%%\?*}"
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/$rel" ]; then
      exit 22
    fi
    exit 0
    ;;
esac
exit 22
""",
        )

        if shutil.which("flock") is None:
            _write_exec(bin_dir / "flock", "#!/usr/bin/env bash\nexit 0\n")

    @classmethod
    def tearDownClass(cls) -> None:
        if cls._shared_bin_tmp is not None:
            cls._shared_bin_tmp.cleanup()
            cls._shared_bin_tmp = None
        super().tearDownClass()

    def _setup_sandbox(
        self,
        tmp: Path,
        *,
        exec_args_conf: str = "inherit",
        dropin_filename: str = "zz-release-exec.conf",
        binary_name: str = "dokitool",
        fail_smoke: bool = False,
        extra_dropins: dict[str, str] | None = None,
    ) -> dict[str, Path | dict[str, str]]:
        releases_root = tmp / "releases"
        dropin_dir = tmp / "systemd" / "dokitool-go.service.d"
        bin_dir = tmp / "mockbin"
        artifacts_dir = tmp / "artifacts"
        state_dir = tmp / "state"
        for d in (releases_root, dropin_dir, bin_dir, artifacts_dir, state_dir):
            d.mkdir(parents=True, exist_ok=True)

        # Install existing active release (OLD_SHA)
        old_dir = releases_root / OLD_SHA
        old_bin = old_dir / "bin" / binary_name
        old_bin_bytes = _make_fake_binary(OLD_SHA)
        old_bin.parent.mkdir(parents=True, exist_ok=True)
        old_bin.write_bytes(old_bin_bytes)
        old_bin.chmod(0o755)
        old_fe = old_dir / "frontend" / "dist"
        (old_fe / "assets").mkdir(parents=True, exist_ok=True)
        (old_fe / "index.html").write_text('<script src="/assets/old-chunk.js"></script>', encoding="utf-8")
        (old_fe / "assets" / "old-chunk.js").write_text("console.log('old');", encoding="utf-8")
        (old_dir / "release-manifest.json").write_text(
            json.dumps(
                {
                    "schema_version": "1.0",
                    "release_tag": "build-1111111",
                    "source_sha": OLD_SHA,
                    "artifacts": {"dokitool": {"sha256": _sha256_bytes(old_bin_bytes)}},
                }
            ),
            encoding="utf-8",
        )

        frontend_symlink = tmp / "current-frontend"
        frontend_symlink.symlink_to(old_fe)

        # Active drop-in pointing to OLD_SHA
        active_dropin = dropin_dir / "a33-transport-exp.conf"
        active_dropin.write_text(
            f"[Service]\nExecStart=\nExecStart={old_bin} {ACTIVE_FLAGS}\n"
            "ExecReload=\nExecReload=/bin/kill -HUP $MAINPID\n",
            encoding="utf-8",
        )
        for name, body in (extra_dropins or {}).items():
            (dropin_dir / name).write_text(body, encoding="utf-8")

        # Build target release artifacts (v0.1.0 -> NEW_SHA)
        new_bin_bytes = _make_fake_binary(NEW_SHA)
        sh_bin_bytes = _make_fake_binary(NEW_SHA)
        tar_bytes, dist_hashes = _make_frontend_tar(
            {
                "index.html": b'<script src="/assets/new-chunk.js"></script>',
                "assets/new-chunk.js": b"console.log('new');",
            }
        )
        (artifacts_dir / "dokitool").write_bytes(new_bin_bytes)
        (artifacts_dir / "shanghai-resolver").write_bytes(sh_bin_bytes)
        (artifacts_dir / "frontend-dist.tar.gz").write_bytes(tar_bytes)
        manifest = {
            "schema_version": "1.0",
            "product_version": "0.1.0",
            "release_channel": "stable",
            "source_ref": "refs/heads/main",
            "source_sha": NEW_SHA,
            "source_tree": "3" * 40,
            "release_tag": "v0.1.0",
            "artifacts": {
                "dokitool": {"sha256": _sha256_bytes(new_bin_bytes), "size_bytes": len(new_bin_bytes)},
                "shanghai-resolver": {"sha256": _sha256_bytes(sh_bin_bytes), "size_bytes": len(sh_bin_bytes)},
                "frontend-dist.tar.gz": {"sha256": _sha256_bytes(tar_bytes), "size_bytes": len(tar_bytes)},
            },
            "frontend_dist_files": dist_hashes,
        }
        (artifacts_dir / "release-manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")

        # Write /etc/dokitool/release.conf (0644)
        conf_path = tmp / "release.conf"
        conf_path.write_text(
            f"RELEASES_ROOT={releases_root}\n"
            f"FRONTEND_SYMLINK={frontend_symlink}\n"
            f"EXEC_ARGS={exec_args_conf}\n"
            f"LOCAL_API_URL=http://127.0.0.1:19963\n"
            f"PUBLIC_SITE_URL=https://snap.example.com\n"
            f"DROPIN_FILENAME={dropin_filename}\n"
            f"BINARY_NAME={binary_name}\n"
            f"EXPECTED_PLATFORMS=16\n",
            encoding="utf-8",
        )
        conf_path.chmod(0o644)

        gh_log = state_dir / "gh.log"
        systemctl_log = state_dir / "systemctl.log"
        shared_bin = self._shared_bin_dir

        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{shared_bin}:{env.get('PATH', '')}"
        env["DOKITOOL_RELEASE_CONF"] = str(conf_path)
        env["DOKITOOL_SYSTEMD_DROPIN_DIR"] = str(dropin_dir)
        env["DOKITOOL_GH_BIN"] = str(shared_bin / "gh")
        env["DOKITOOL_SYSTEMCTL_BIN"] = str(shared_bin / "systemctl")
        env["DOKITOOL_CURL_BIN"] = str(shared_bin / "curl")
        env["DOKITOOL_PYTHON_BIN"] = sys.executable
        env["DOKITOOL_SMOKE_POLL_SLEEP"] = "0.01"
        env["MOCK_GH_LOG"] = str(gh_log)
        env["MOCK_ARTIFACTS_DIR"] = str(artifacts_dir)
        env["MOCK_DROPIN_DIR"] = str(dropin_dir)
        env["MOCK_SYSTEMCTL_LOG"] = str(systemctl_log)
        env["MOCK_FRONTEND_SYMLINK"] = str(frontend_symlink)
        env["MOCK_FAIL_SMOKE"] = "1" if fail_smoke else "0"
        env.pop("MOCK_SYSTEMCTL_FAIL_START_SUBSTR", None)
        env.pop("MOCK_SYSTEMCTL_START_LOG", None)

        return {
            "env": env,
            "releases_root": releases_root,
            "dropin_dir": dropin_dir,
            "frontend_symlink": frontend_symlink,
            "gh_log": gh_log,
            "old_fe": old_fe,
        }

    def test_deploy_semver_release_inherits_flags_and_rollback_by_tag(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            sb = self._setup_sandbox(Path(raw_tmp), exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            proc = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")

            # Verify manifest-first SLSA attestation verified all 4 artifacts with refs/heads/main
            gh_lines = sb["gh_log"].read_text(encoding="utf-8").splitlines()  # type: ignore[union-attr]
            verify_lines = [ln for ln in gh_lines if ln.startswith("attestation verify ")]
            self.assertEqual(len(verify_lines), 4)
            self.assertIn("release-manifest.json", verify_lines[0])
            for ln in verify_lines:
                self.assertIn("--source-ref refs/heads/main", ln)

            # Verify generated drop-in preserved ALL active flags (including -shared-browser-profile chrome131) & SIGHUP
            dropin_text = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]
            self.assertIn(f"/{NEW_SHA}/bin/dokitool {ACTIVE_FLAGS}", dropin_text)
            self.assertIn("ExecReload=/bin/kill -HUP $MAINPID", dropin_text)

            # Verify previous hashed frontend chunk was preserved alongside new chunk
            fe_link: Path = sb["frontend_symlink"]  # type: ignore[assignment]
            self.assertEqual(fe_link.resolve(), (sb["releases_root"] / NEW_SHA / "frontend" / "dist").resolve())  # type: ignore[operator]
            self.assertTrue((fe_link / "assets" / "old-chunk.js").is_file())
            self.assertTrue((fe_link / "assets" / "new-chunk.js").is_file())

            # Roll back to previous release using --release=build-1111111 (= form)
            rb = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release=build-1111111"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(rb.returncode, 0, msg=f"stdout:\n{rb.stdout}\nstderr:\n{rb.stderr}")
            self.assertEqual(fe_link.resolve(), sb["old_fe"].resolve())  # type: ignore[union-attr]
            # Rollback also retains new-chunk.js in previous release so open tabs never 404
            self.assertTrue((fe_link / "assets" / "new-chunk.js").is_file())
            rb_dropin = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]
            self.assertIn(f"/{OLD_SHA}/bin/dokitool {ACTIVE_FLAGS}", rb_dropin)
            self.assertIn("ExecReload=/bin/kill -HUP $MAINPID", rb_dropin)

    def test_deploy_refuses_higher_precedence_shadowing_dropin(self) -> None:
        # Case 1: 90-release-exec.conf sorts BEFORE a33-transport-exp.conf ('9' < 'a') -> MUST fail closed
        with tempfile.TemporaryDirectory() as raw_tmp:
            sb = self._setup_sandbox(Path(raw_tmp), exec_args_conf="inherit", dropin_filename="90-release-exec.conf")
            proc = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("a33-transport-exp.conf", proc.stderr)
            self.assertFalse((sb["releases_root"] / NEW_SHA).exists())  # type: ignore[operator]

        # Case 2: Empty ExecStart= or spaced 'ExecStart = ...' in a higher-precedence drop-in MUST fail closed
        for label, extra_body in (
            ("empty-clear", "[Service]\nExecStart=\n"),
            ("spaced-override", "[Service]\nExecStart = /usr/bin/true\n"),
        ):
            with self.subTest(case=label), tempfile.TemporaryDirectory() as raw_tmp:
                sb = self._setup_sandbox(
                    Path(raw_tmp),
                    exec_args_conf="inherit",
                    dropin_filename="zm-release-exec.conf",
                    extra_dropins={"zz-conflict.conf": extra_body},
                )
                proc = subprocess.run(
                    ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                    env=sb["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("zz-conflict.conf", proc.stderr)

        # Case 3: Commented '# ExecStart=' or [Unit] section in a higher drop-in does NOT false-positive
        with tempfile.TemporaryDirectory() as raw_tmp:
            sb = self._setup_sandbox(
                Path(raw_tmp),
                exec_args_conf="inherit",
                dropin_filename="zm-release-exec.conf",
                extra_dropins={
                    "zz-env-only.conf": "[Unit]\nDescription=harmless\n[Service]\n# ExecStart=/ignored\nEnvironment=FOO=bar\n"
                },
            )
            proc = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)

        # Case 4: Leading-dot DROPIN_FILENAME (.zz-release.conf) is rejected fail-closed
        with tempfile.TemporaryDirectory() as raw_tmp:
            sb = self._setup_sandbox(Path(raw_tmp), exec_args_conf="inherit", dropin_filename=".zz-release.conf")
            proc = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("invalid DROPIN_FILENAME", proc.stderr)

        # Case 5: Systemd metacharacters (backslash / $) in inherited active ExecStart are rejected
        with tempfile.TemporaryDirectory() as raw_tmp:
            sb = self._setup_sandbox(Path(raw_tmp), exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            bad_conf = sb["dropin_dir"] / "a33-transport-exp.conf"  # type: ignore[operator]
            bad_conf.write_text(
                "[Service]\nExecStart=\nExecStart=/bin/dokitool serve -listen 127.0.0.1:19963 $BAD \\\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("disallowed characters", proc.stderr)

    def test_deploy_refuses_explicit_exec_args_drift(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            stale_args = "serve -listen 127.0.0.1:19963 -xhs-page-transport chrome131 -client-identity caddy"
            sb = self._setup_sandbox(Path(raw_tmp), exec_args_conf=stale_args, dropin_filename="zz-release-exec.conf")
            proc = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("do not match EXEC_ARGS", proc.stderr)

    def test_deploy_auto_rolls_back_on_smoke_failure(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            sb = self._setup_sandbox(
                Path(raw_tmp),
                exec_args_conf="inherit",
                dropin_filename="zz-release-exec.conf",
                fail_smoke=True,
            )
            proc = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("automatic rollback", proc.stderr)
            # Symlink restored to old release, failed drop-in & release dir removed
            self.assertEqual(sb["frontend_symlink"].resolve(), sb["old_fe"].resolve())  # type: ignore[union-attr]
            self.assertFalse((sb["dropin_dir"] / "zz-release-exec.conf").exists())  # type: ignore[operator]
            self.assertFalse((sb["releases_root"] / NEW_SHA).exists())  # type: ignore[operator]

    def test_rollback_auto_recovers_on_start_and_smoke_failure_preserving_target_dir(self) -> None:
        # Case 1: systemctl start fails when switching to OLD_SHA -> restores NEW_SHA drop-in & restarts service
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            deploy = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(deploy.returncode, 0, msg=deploy.stderr)
            new_fe = (sb["releases_root"] / NEW_SHA / "frontend" / "dist").resolve()  # type: ignore[operator]
            pre_dropin = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]
            self.assertIn(f"/{NEW_SHA}/bin/dokitool", pre_dropin)

            # Configure mock systemctl so `start` fails whenever resolved ExecStart targets OLD_SHA
            start_log = tmp / "state" / "systemctl-starts.log"
            sb["env"]["MOCK_SYSTEMCTL_FAIL_START_SUBSTR"] = OLD_SHA  # type: ignore[index]
            sb["env"]["MOCK_SYSTEMCTL_START_LOG"] = str(start_log)  # type: ignore[index]

            rb = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release=build-1111111"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb.returncode, 0)
            self.assertIn("automatic recovery", rb.stderr)
            self.assertEqual((sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8"), pre_dropin)  # type: ignore[operator]
            self.assertEqual(sb["frontend_symlink"].resolve(), new_fe)  # type: ignore[union-attr]
            # Target release dir on disk MUST NOT be deleted by rollback recovery
            self.assertTrue((sb["releases_root"] / OLD_SHA / "bin" / "dokitool").is_file())  # type: ignore[operator]
            starts = start_log.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(starts), 2)
            self.assertIn(OLD_SHA, starts[0])
            self.assertIn(NEW_SHA, starts[1])

        # Case 2: Post-switch smoke check fails -> restores pre-rollback drop-in & frontend symlink
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            deploy = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(deploy.returncode, 0, msg=deploy.stderr)
            new_fe = (sb["releases_root"] / NEW_SHA / "frontend" / "dist").resolve()  # type: ignore[operator]
            pre_dropin = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]

            # Break public /api/platforms smoke check during rollback
            sb["env"]["MOCK_FAIL_SMOKE"] = "1"  # type: ignore[index]

            rb = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release=build-1111111"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb.returncode, 0)
            self.assertIn("post-rollback smoke checks failed", rb.stderr)
            self.assertEqual((sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8"), pre_dropin)  # type: ignore[operator]
            self.assertEqual(sb["frontend_symlink"].resolve(), new_fe)  # type: ignore[union-attr]
            self.assertTrue((sb["releases_root"] / OLD_SHA / "bin" / "dokitool").is_file())  # type: ignore[operator]

    def test_rollback_pre_switch_integrity_checks_frontend_manifest_symlink_and_legacy_dropin(self) -> None:
        # Case 1: Corrupted frontend dist file listed in release-manifest.json fails closed before switch
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            deploy = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(deploy.returncode, 0, msg=deploy.stderr)
            pre_dropin = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]
            new_fe = (sb["releases_root"] / NEW_SHA / "frontend" / "dist").resolve()  # type: ignore[operator]

            # Add frontend_dist_files to OLD_SHA manifest, then tamper with index.html
            old_dir = sb["releases_root"] / OLD_SHA  # type: ignore[operator]
            old_mf = old_dir / "release-manifest.json"
            mf_doc = json.loads(old_mf.read_text(encoding="utf-8"))
            mf_doc["frontend_dist_files"] = {
                "index.html": _sha256_bytes((old_dir / "frontend" / "dist" / "index.html").read_bytes()),
                "assets/old-chunk.js": _sha256_bytes((old_dir / "frontend" / "dist" / "assets" / "old-chunk.js").read_bytes()),
            }
            old_mf.write_text(json.dumps(mf_doc), encoding="utf-8")
            (old_dir / "frontend" / "dist" / "index.html").write_text("<script>TAMPERED</script>", encoding="utf-8")

            rb_tamper = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb_tamper.returncode, 0)
            self.assertIn("frontend dist SHA-256 mismatch", rb_tamper.stderr)
            self.assertEqual((sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8"), pre_dropin)  # type: ignore[operator]
            self.assertEqual(sb["frontend_symlink"].resolve(), new_fe)  # type: ignore[union-attr]

            # Case 2: Symlinked release-manifest.json fails closed before switch
            decoy_mf = tmp / "decoy-manifest.json"
            decoy_mf.write_text(old_mf.read_text(encoding="utf-8"), encoding="utf-8")
            old_mf.unlink()
            old_mf.symlink_to(decoy_mf)
            rb_sym = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb_sym.returncode, 0)
            self.assertIn("must not be a symlink", rb_sym.stderr)

        # Case 3: Legacy pre-manifest release rejects commented '# ExecStart=' and accepts real '[Service] ExecStart='
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            deploy = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(deploy.returncode, 0, msg=deploy.stderr)

            old_dir = sb["releases_root"] / OLD_SHA  # type: ignore[operator]
            old_bin = old_dir / "bin" / "dokitool"
            (old_dir / "release-manifest.json").unlink()
            # Comment out the reference in a33-transport-exp.conf -> MUST fail closed
            dropin_a33 = sb["dropin_dir"] / "a33-transport-exp.conf"  # type: ignore[operator]
            dropin_a33.write_text(
                f"[Service]\n# ExecStart={old_bin} {ACTIVE_FLAGS}\n",
                encoding="utf-8",
            )
            rb_commented = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb_commented.returncode, 0)
            self.assertIn("active [Service] ExecStart=", rb_commented.stderr)

            # Restore real uncommented [Service] ExecStart= reference -> legacy rollback succeeds
            dropin_a33.write_text(
                f"[Service]\nExecStart=\nExecStart={old_bin} {ACTIVE_FLAGS}\n"
                "ExecReload=\nExecReload=/bin/kill -HUP $MAINPID\n",
                encoding="utf-8",
            )
            # Even if non-critical mtime `touch` fails after smoke checks, rollback completes cleanly with warning
            _write_exec(tmp / "mockbin" / "touch", "#!/usr/bin/env bash\nexit 1\n")
            rb_legacy = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(rb_legacy.returncode, 0, msg=f"stdout:\n{rb_legacy.stdout}\nstderr:\n{rb_legacy.stderr}")
            self.assertIn("Warning: failed to refresh mtime", rb_legacy.stdout)

    def test_rollback_recovery_handles_empty_pre_symlink_and_reset_failed(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            deploy = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(deploy.returncode, 0, msg=deploy.stderr)

            # Remove pre-existing frontend symlink to simulate CUR_FRONTEND_TARGET="" before rollback,
            # and force post-rollback smoke failure so restore_previous_release must clean up the new symlink.
            sb["frontend_symlink"].unlink()  # type: ignore[union-attr]
            sb["env"]["MOCK_FAIL_SMOKE"] = "1"  # type: ignore[index]

            rb = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb.returncode, 0)
            self.assertIn("post-rollback smoke checks failed", rb.stderr)
            self.assertFalse(
                sb["frontend_symlink"].is_symlink() or sb["frontend_symlink"].exists(),  # type: ignore[union-attr]
                "restore_previous_release must remove newly-created frontend symlink when CUR_FRONTEND_TARGET was empty",
            )
            systemctl_log = (tmp / "state" / "systemctl.log").read_text(encoding="utf-8")
            self.assertIn("reset-failed dokitool-go.service", systemctl_log)

    def test_rollback_recovery_reports_partial_failure_even_when_service_remains_active(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            deploy = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(deploy.returncode, 0, msg=deploy.stderr)

            # Force post-rollback smoke check failure AND fail the second `ln` call (inside restore_previous_release)
            # while mock `systemctl is-active` still returns 0. Recovery MUST NOT claim full restoration.
            sb["env"]["MOCK_FAIL_SMOKE"] = "1"  # type: ignore[index]
            ln_counter = tmp / "state" / "ln.count"
            _write_exec(
                tmp / "mockbin" / "ln",
                f"""#!/usr/bin/env bash
set -euo pipefail
n=0
if [ -f "{ln_counter}" ]; then n="$(cat "{ln_counter}")"; fi
n=$((n + 1))
printf '%s' "$n" > "{ln_counter}"
if [ "$n" -ge 2 ]; then
  echo "mock ln failure during recovery" >&2
  exit 1
fi
exec /bin/ln "$@"
""",
            )

            rb = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb.returncode, 0)
            self.assertNotIn("Pre-rollback release restored", rb.stdout)
            self.assertNotIn("Pre-rollback release restored", rb.stderr)
            self.assertIn("partial failures", rb.stderr)
            self.assertIn("frontend-symlink-restore", rb.stderr)
            self.assertIn("manual inspection required", rb.stderr)


if __name__ == "__main__":
    unittest.main()
