#!/usr/bin/env python3
"""Offline contract tests for ops/release/deploy.sh and ops/release/rollback.sh.

Verifies manifest-first SLSA v1 verification, SemVer tag (--release v0.1.0) &
SHA resolution, fail-closed drop-in shadowing protection, EXEC_ARGS=inherit &
SIGHUP ExecReload preservation, automatic rollback on smoke failure, and
tag-based rollback without touching any host system or external network.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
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

        # Reusable pure-bash + POSIX awk systemctl shim (zero Python cold starts per invocation)
        _write_exec(
            bin_dir / "systemctl",
            """#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$MOCK_SYSTEMCTL_LOG"
cmd="${1:-}"
case "$cmd" in
  ""|daemon-reload|reset-failed)
    exit 0
    ;;
  is-active)
    [ -s "$MOCK_RUNNING_PATH" ] || exit 3
    exit 0
    ;;
  stop)
    rm -f "$MOCK_RUNNING_PATH"
    exit 0
    ;;
esac

resolve_dropin_prop() {
  local want="$1"
  local files=()
  LC_ALL=C
  shopt -s nullglob
  files=("$MOCK_DROPIN_DIR"/*.conf)
  shopt -u nullglob
  if [ "${#files[@]}" -eq 0 ]; then
    return 0
  fi
  awk -v want="$want" '
    FNR == 1 { in_service = 0 }
    {
      line = $0
      sub(/^[ \t\r]+/, "", line)
      sub(/[ \t\r]+$/, "", line)
      if (line == "" || substr(line, 1, 1) == "#") next
      if (substr(line, 1, 1) == "[" && substr(line, length(line), 1) == "]") {
        in_service = (tolower(line) == "[service]")
        next
      }
      if (!in_service) next
      if (substr(line, 1, 10) == "ExecStart=") {
        val = substr(line, 11)
        sub(/^[ \t]+/, "", val)
        sub(/[ \t]+$/, "", val)
        if (val != "") exec_start = val
      } else if (substr(line, 1, 11) == "ExecReload=") {
        val = substr(line, 12)
        sub(/^[ \t]+/, "", val)
        sub(/[ \t]+$/, "", val)
        if (val != "") exec_reload = val
      }
    }
    END {
      if (want == "ExecStart") printf "%s", exec_start
      else if (want == "ExecReload") printf "%s", exec_reload
    }
  ' "${files[@]}"
}

if [ "$cmd" = "start" ]; then
  exec_start="$(resolve_dropin_prop ExecStart)"
  if [ -n "${MOCK_SYSTEMCTL_START_LOG:-}" ]; then
    printf '%s\\n' "$exec_start" >> "$MOCK_SYSTEMCTL_START_LOG"
  fi
  if [ -n "${MOCK_SYSTEMCTL_FAIL_START_SUBSTR:-}" ] && [[ "$exec_start" == *"$MOCK_SYSTEMCTL_FAIL_START_SUBSTR"* ]]; then
    exit 1
  fi
  if [ ! -s "$MOCK_RUNNING_PATH" ]; then
    printf '%s\\n' "${exec_start%% *}" > "$MOCK_RUNNING_PATH"
  fi
  exit 0
fi

if [ "$cmd" = "show" ]; then
  prop=""
  shift
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-p" ] && [ "$#" -ge 2 ]; then
      prop="$2"
      shift 2
    else
      shift
    fi
  done
  if [ "$prop" = "MainPID" ]; then
    if [ -s "$MOCK_RUNNING_PATH" ]; then echo 2000000001; else echo 0; fi
    exit 0
  fi
  if [ "$prop" = "ActiveState" ]; then
    if [ -s "$MOCK_RUNNING_PATH" ]; then echo active; else echo inactive; fi
    exit 0
  fi
  if [ "$prop" = "ExecStart" ]; then
    exec_start="$(resolve_dropin_prop ExecStart)"
    printf 'ExecStart={ path=/bin/dokitool ; argv[]=%s ; }\\n' "$exec_start"
  elif [ "$prop" = "ExecReload" ]; then
    exec_reload="$(resolve_dropin_prop ExecReload)"
    if [ -n "$exec_reload" ]; then
      printf 'ExecReload={ path=/bin/kill ; argv[]=%s ; }\\n' "$exec_reload"
    else
      printf '\\n'
    fi
  fi
  exit 0
fi
exit 0
""",
        )

        # Keep the running executable independent of the drop-in on disk. No
        # real process is addressed by the simulated system manager.
        _write_exec(
            bin_dir / "readlink",
            """#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  /proc/2000000001/exe) cat "$MOCK_RUNNING_PATH"; exit;;
  /proc/*) exit 1;;
esac
exec "$MOCK_READLINK" "$@"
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
      if [ -n "${MOCK_SMOKE_HIT:-}" ]; then : > "$MOCK_SMOKE_HIT"; fi
      exit 22
    fi
    printf '{"code":"OK","data":{"platforms":[{"id":"p0"},{"id":"p1"},{"id":"p2"},{"id":"p3"},{"id":"p4"},{"id":"p5"},{"id":"p6"},{"id":"p7"},{"id":"p8"},{"id":"p9"},{"id":"p10"},{"id":"p11"},{"id":"p12"},{"id":"p13"},{"id":"p14"},{"id":"p15"}]}}\\n'
    exit 0
    ;;
  *"/api/youtube/finalize"*)
    yt_code="${MOCK_YT_FINALIZE_CODE:-METHOD_NOT_ALLOWED}"
    printf '{"schema_version":"1.0","code":"%s","error":{"code":"%s","message":"probe"}}\\n' "$yt_code" "$yt_code"
    exit 0
    ;;
  *"/en/batch/")
    if [ "${MOCK_FAIL_STATIC_ROUTE:-}" = "/en/batch/" ]; then exit 22; fi
    if [ "${MOCK_CORRUPT_STATIC_ROUTE:-}" = "/en/batch/" ]; then printf 'corrupted'; exit 0; fi
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/en/batch/index.html" ]; then exit 22; fi
    cat "$MOCK_FRONTEND_SYMLINK/en/batch/index.html"
    exit 0
    ;;
  *"/batch/")
    if [ "${MOCK_FAIL_STATIC_ROUTE:-}" = "/batch/" ]; then exit 22; fi
    if [ "${MOCK_CORRUPT_STATIC_ROUTE:-}" = "/batch/" ]; then printf 'corrupted'; exit 0; fi
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/batch/index.html" ]; then exit 22; fi
    cat "$MOCK_FRONTEND_SYMLINK/batch/index.html"
    exit 0
    ;;
  *"/en/extension/")
    if [ "${MOCK_FAIL_STATIC_ROUTE:-}" = "/en/extension/" ]; then exit 22; fi
    if [ "${MOCK_CORRUPT_STATIC_ROUTE:-}" = "/en/extension/" ]; then printf 'corrupted'; exit 0; fi
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/en/extension/index.html" ]; then exit 22; fi
    cat "$MOCK_FRONTEND_SYMLINK/en/extension/index.html"
    exit 0
    ;;
  *"/extension/")
    if [ "${MOCK_FAIL_STATIC_ROUTE:-}" = "/extension/" ]; then exit 22; fi
    if [ "${MOCK_CORRUPT_STATIC_ROUTE:-}" = "/extension/" ]; then printf 'corrupted'; exit 0; fi
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/extension/index.html" ]; then exit 22; fi
    cat "$MOCK_FRONTEND_SYMLINK/extension/index.html"
    exit 0
    ;;
  *"/monitor")
    if [ "${MOCK_FAIL_STATIC_ROUTE:-}" = "/monitor" ]; then exit 22; fi
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/monitor.html" ]; then exit 22; fi
    cat "$MOCK_FRONTEND_SYMLINK/monitor.html"
    exit 0
    ;;
  *"/downloads/"*)
    rel="downloads/${url#*/downloads/}"
    rel="${rel%%\\?*}"
    if [ "${MOCK_FAIL_STATIC_ROUTE:-}" = "/${rel}" ]; then exit 22; fi
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/$rel" ]; then exit 22; fi
    cat "$MOCK_FRONTEND_SYMLINK/$rel"
    exit 0
    ;;
  */)
    cat "$MOCK_FRONTEND_SYMLINK/index.html"
    exit 0
    ;;
  *"/assets/"*)
    rel="assets/${url#*/assets/}"
    rel="${rel%%\\?*}"
    if [ "${MOCK_FAIL_ASSET:-}" = "$rel" ]; then
      exit 22
    fi
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/$rel" ]; then
      exit 22
    fi
    exit 0
    ;;
  *"/helper/"*)
    rel="helper/${url#*/helper/}"
    rel="${rel%%\\?*}"
    if [ "$rel" = "helper/extension-version.json" ]; then
      if [ "${MOCK_FAIL_EXT_VERSION_HTTP:-0}" = "1" ]; then
        exit 22
      fi
      if [ "${MOCK_CORRUPT_EXT_VERSION_JSON:-0}" = "1" ]; then
        printf '{"version":"0.0.1","download_url":"/helper/dokitool-chrome-extension.zip","sha256":"%s"}\\n' "0000000000000000000000000000000000000000000000000000000000000000"
        exit 0
      fi
    elif [ "$rel" = "helper/dokitool-chrome-extension.zip" ]; then
      if [ "${MOCK_FAIL_EXT_ZIP_HTTP:-0}" = "1" ]; then
        exit 22
      fi
      if [ "${MOCK_NON_ZIP_EXT_ZIP:-0}" = "1" ]; then
        printf '<html>302 Found</html>'
        exit 0
      fi
      if [ "${MOCK_CORRUPT_EXT_ZIP:-0}" = "1" ]; then
        printf 'PK\\003\\004stale-cached-zip'
        exit 0
      fi
    fi
    if [ ! -f "$MOCK_FRONTEND_SYMLINK/$rel" ]; then
      exit 22
    fi
    cat "$MOCK_FRONTEND_SYMLINK/$rel"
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
        extra_assets: dict[str, bytes] | None = None,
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
                **(extra_assets or {}),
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

        env = {k: v for k, v in os.environ.items() if not k.startswith(("DOKITOOL_", "MOCK_"))}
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
        running_path = state_dir / "running"
        running_path.write_text(str(old_bin) + "\n", encoding="utf-8")
        env["MOCK_RUNNING_PATH"] = str(running_path)
        env["MOCK_READLINK"] = shutil.which("readlink") or "false"
        env["TMPDIR"] = str(tmp)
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
            # Expose the previous release only through a relative frontend
            # link after the switch. Pruning must still protect it.
            old_dir = sb["releases_root"] / OLD_SHA
            (old_dir / ".method-b-release").write_text(OLD_SHA, encoding="utf-8")
            (sb["dropin_dir"] / "a33-transport-exp.conf").rename(sb["dropin_dir"] / "zz-release-exec.conf")
            sb["frontend_symlink"].unlink()
            sb["frontend_symlink"].symlink_to(Path("releases") / OLD_SHA / "frontend/dist")
            sb["env"]["DOKITOOL_KEEP_RELEASES"] = "1"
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
        def _run_case(
            *,
            dropin_filename: str,
            extra_dropins: dict[str, str] | None = None,
            corrupt_a33: str | None = None,
        ) -> tuple[int, str, bool]:
            with tempfile.TemporaryDirectory() as raw_tmp:
                sb = self._setup_sandbox(
                    Path(raw_tmp),
                    exec_args_conf="inherit",
                    dropin_filename=dropin_filename,
                    extra_dropins=extra_dropins,
                )
                if corrupt_a33 is not None:
                    (sb["dropin_dir"] / "a33-transport-exp.conf").write_text(corrupt_a33, encoding="utf-8")  # type: ignore[operator]
                proc = subprocess.run(
                    ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                    env=sb["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                return proc.returncode, proc.stderr, (sb["releases_root"] / NEW_SHA).exists()  # type: ignore[operator]

        # Run independent shadowing sandboxes concurrently while asserting deterministically on main thread.
        with ThreadPoolExecutor(max_workers=4) as pool:
            f_case1 = pool.submit(_run_case, dropin_filename="90-release-exec.conf")
            f_case2_empty = pool.submit(
                _run_case,
                dropin_filename="zm-release-exec.conf",
                extra_dropins={"zz-conflict.conf": "[Service]\nExecStart=\n"},
            )
            f_case2_spaced = pool.submit(
                _run_case,
                dropin_filename="zm-release-exec.conf",
                extra_dropins={"zz-conflict.conf": "[Service]\nExecStart = /usr/bin/true\n"},
            )
            f_case3 = pool.submit(
                _run_case,
                dropin_filename="zm-release-exec.conf",
                extra_dropins={
                    "zz-env-only.conf": "[Unit]\nDescription=harmless\n[Service]\n# ExecStart=/ignored\nEnvironment=FOO=bar\n"
                },
            )
            f_case4 = pool.submit(_run_case, dropin_filename=".zz-release.conf")
            f_case5 = pool.submit(
                _run_case,
                dropin_filename="zz-release-exec.conf",
                corrupt_a33="[Service]\nExecStart=\nExecStart=/bin/dokitool serve -listen 127.0.0.1:19963 $BAD \\\n",
            )

        # Case 1: 90-release-exec.conf sorts BEFORE a33-transport-exp.conf ('9' < 'a') -> MUST fail closed
        rc1, err1, exists1 = f_case1.result()
        self.assertNotEqual(rc1, 0)
        self.assertIn("a33-transport-exp.conf", err1)
        self.assertFalse(exists1)

        # Case 2: Empty ExecStart= or spaced 'ExecStart = ...' in a higher-precedence drop-in MUST fail closed
        for label, fut in (("empty-clear", f_case2_empty), ("spaced-override", f_case2_spaced)):
            with self.subTest(case=label):
                rc2, err2, _ = fut.result()
                self.assertNotEqual(rc2, 0)
                self.assertIn("zz-conflict.conf", err2)

        # Case 3: Commented '# ExecStart=' or [Unit] section in a higher drop-in does NOT false-positive
        rc3, err3, _ = f_case3.result()
        self.assertEqual(rc3, 0, msg=err3)

        # Case 4: Leading-dot DROPIN_FILENAME (.zz-release.conf) is rejected fail-closed
        rc4, err4, _ = f_case4.result()
        self.assertNotEqual(rc4, 0)
        self.assertIn("invalid DROPIN_FILENAME", err4)

        # Case 5: Systemd metacharacters (backslash / $) in inherited active ExecStart are rejected
        rc5, err5, _ = f_case5.result()
        self.assertNotEqual(rc5, 0)
        self.assertIn("disallowed characters", err5)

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
                extra_assets={
                    "assets/lazy/download-12345678.js": b"export const loaded = true",
                    "assets/lazy/download-12345678.js.br": b"compressed chunk",
                    "assets/old-chunk.js": b"different",
                    "assets/old-chunk.js.gz": b"for the different version",
                },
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
            self.assertEqual((sb["old_fe"] / "assets/new-chunk.js").read_bytes(), b"console.log('new');")
            old_assets = sb["old_fe"] / "assets"
            self.assertEqual((old_assets / "lazy/download-12345678.js").read_bytes(), b"export const loaded = true")
            self.assertEqual((old_assets / "lazy/download-12345678.js.br").read_bytes(), b"compressed chunk")
            self.assertEqual((old_assets / "old-chunk.js").read_bytes(), b"console.log('old');")
            self.assertFalse((old_assets / "old-chunk.js.gz").exists())

    def test_incomplete_asset_staging_can_retry_same_sha_without_following_links(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            sb = self._setup_sandbox(tmp)
            old_assets = sb["old_fe"] / "assets"
            dest = sb["releases_root"] / NEW_SHA
            unsafe = old_assets / "unexpected.js"
            unsafe.symlink_to(sb["old_fe"] / "index.html")
            cmd = ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"]
            env = sb["env"]
            attempt = subprocess.run(cmd, env=env, capture_output=True, timeout=30)
            self.assertNotEqual(attempt.returncode, 0)
            self.assertIn(b"Unsafe frontend asset", attempt.stderr)
            self.assertFalse(dest.exists())
            self.assertFalse(list(sb["releases_root"].glob(".install.*")))
            self.assertEqual(sb["frontend_symlink"].resolve(), sb["old_fe"].resolve())
            self.assertNotIn("stop ", Path(env["MOCK_SYSTEMCTL_LOG"]).read_text())
            unsafe.unlink()
            retry = subprocess.run(cmd, env=env, capture_output=True, timeout=30)
            self.assertEqual(retry.returncode, 0, retry.stderr)
            self.assertTrue((dest / "frontend/dist/index.html").is_file())
            self.assertFalse((dest / "frontend/dist/assets/unexpected.js").exists())

    def test_switch_failures_restore_runtime_dropin_and_relative_link(self) -> None:
        for operation in ("deploy", "rollback"):
            for fault, expected_rc, disconnect in (
                ("stop", 4, ""), ("link", 7, ""), ("interrupt", 143, ""), ("hup", 129, ""),
                ("link", 7, "stdout"), ("hup", 129, "stdout"), ("link", 7, "stderr"),
                ("link", 7, "both"), ("smoke", 1, "both"), ("restore-start", 7, "both"),
            ):
                case = self.subTest(operation=operation, fault=fault, disconnect=disconnect)
                with case, tempfile.TemporaryDirectory() as raw:
                    tmp = Path(raw)
                    sb = self._setup_sandbox(tmp)
                    env = sb["env"]
                    deploy = ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"]
                    if operation == "rollback":
                        subprocess.run(deploy, env=env, capture_output=True, check=True, timeout=30)
                    cmd = deploy if operation == "deploy" else ["bash", str(ROLLBACK_SCRIPT), OLD_SHA]
                    dropin = sb["dropin_dir"] / "zz-release-exec.conf"
                    if not dropin.exists():
                        shutil.copyfile(sb["dropin_dir"] / "a33-transport-exp.conf", dropin)
                    before = dropin.read_bytes()
                    runtime = Path(env["MOCK_RUNNING_PATH"])
                    previous = runtime.read_bytes()
                    link = sb["frontend_symlink"]
                    target = link.resolve(strict=True)
                    relative = os.path.relpath(target, link.parent.resolve())
                    link.unlink()
                    link.symlink_to(relative)
                    self.assertEqual(link.resolve(strict=True), target)
                    hit = tmp / "hit"
                    env.update(FAULT=fault, HIT=str(hit), REAL_SYSTEMCTL=env["DOKITOOL_SYSTEMCTL_BIN"])
                    if fault == "restore-start":
                        env["MOCK_SYSTEMCTL_FAIL_START_SUBSTR"] = OLD_SHA if operation == "deploy" else NEW_SHA
                    if fault == "smoke":
                        env["MOCK_FAIL_SMOKE"] = "1"
                        env["MOCK_SMOKE_HIT"] = str(tmp / "smoke.hit")
                    shim = tmp / "mockbin" / "systemctl"
                    _write_exec(shim, """#!/usr/bin/env bash
if [ "$FAULT" = stop ] && [ "$1" = stop ] && [ ! -f "$HIT" ]; then
  : > "$HIT"
  exit 4
fi
if [ "$1" = daemon-reload ] && [ -f "$HIT" ]; then
  echo "reloading original unit" || exit 9
  echo "recovery diagnostic" >&2 || exit 9
fi
exec "$REAL_SYSTEMCTL" "$@"
""")
                    env["DOKITOOL_SYSTEMCTL_BIN"] = str(shim)
                    _write_exec(tmp / "mockbin" / "ln", """#!/usr/bin/env bash
if [ ! -f "$HIT" ]; then
  : > "$HIT"
  for ((i=0;i<500;i++)); do
    [ ! -f "$HIT.resume" ] || break
    sleep 0.02
  done
  [ -f "$HIT.resume" ] || exit 8
  if [ "$FAULT" = link ] || [ "$FAULT" = restore-start ]; then exit 7; fi
fi
exec /bin/ln "$@"
""")
                    with subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                        if fault != "stop":
                            deadline = time.monotonic() + 20
                            while not hit.exists() and proc.poll() is None and time.monotonic() < deadline:
                                time.sleep(0.01)
                            try:
                                # Disconnect real pipe readers only after the new process is
                                # running and before the original frontend link is replaced.
                                self.assertTrue(hit.exists())
                                self.assertNotEqual(runtime.read_bytes(), previous)
                                self.assertNotEqual(dropin.read_bytes(), before)
                                self.assertEqual(os.readlink(link), relative)
                                if disconnect in ("stdout", "both"):
                                    proc.stdout.close()
                                if disconnect in ("stderr", "both"):
                                    proc.stderr.close()
                                if fault in ("interrupt", "hup"):
                                    proc.send_signal(signal.SIGHUP if fault == "hup" else signal.SIGTERM)
                            finally:
                                (tmp / "hit.resume").touch()
                        _, err = proc.communicate(timeout=30)
                    self.assertTrue(hit.exists(), err)
                    self.assertEqual(proc.returncode, expected_rc, err)
                    self.assertEqual((tmp / "smoke.hit").exists(), fault == "smoke")
                    self.assertEqual(dropin.read_bytes(), before)
                    self.assertEqual(os.readlink(link), relative)
                    self.assertFalse(list(tmp.glob("current-frontend.tmp.*")))
                    if fault == "restore-start":
                        self.assertFalse(runtime.exists())
                        stage, = tmp.glob("dokitool-*-stage.*")
                        self.assertEqual((stage / "prev-dropin.conf").read_bytes(), before)
                        self.assertIn(previous.strip(), (stage / "previous-state").read_bytes())
                        target_sha = NEW_SHA if operation == "deploy" else OLD_SHA
                        self.assertTrue((sb["releases_root"] / target_sha / "bin/dokitool").is_file())
                        continue
                    self.assertEqual(runtime.read_bytes(), previous, err)
                    self.assertFalse(list(tmp.glob("dokitool-*-stage.*")))
                    self.assertEqual((sb["releases_root"] / NEW_SHA).exists(), operation == "rollback")

    def test_deploy_recovery_distinguishes_absent_link_and_inactive_service(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            sb = self._setup_sandbox(Path(raw), fail_smoke=True)
            env = sb["env"]
            runtime = Path(env["MOCK_RUNNING_PATH"])
            runtime.unlink()
            link = sb["frontend_symlink"]
            link.unlink()
            failed = subprocess.run(["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                                    env=env, capture_output=True, timeout=30)
            self.assertIn(b"post-switch smoke checks failed", failed.stderr)
            self.assertNotEqual(failed.returncode, 0)
            self.assertFalse(os.path.lexists(link))
            self.assertFalse(runtime.exists())
            self.assertFalse((sb["dropin_dir"] / "zz-release-exec.conf").exists())
            self.assertFalse((sb["releases_root"] / NEW_SHA).exists())

    def test_recovery_preserves_evidence_on_failed_start_or_wrong_live_executable(self) -> None:
        for fault in ("start", "wrong-exe"):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as raw:
                tmp = Path(raw)
                sb = self._setup_sandbox(tmp, fail_smoke=True)
                env = sb["env"]
                dropin = sb["dropin_dir"] / "zz-release-exec.conf"
                shutil.copyfile(sb["dropin_dir"] / "a33-transport-exp.conf", dropin)
                before = dropin.read_bytes()
                if fault == "start":
                    env["MOCK_SYSTEMCTL_FAIL_START_SUBSTR"] = OLD_SHA
                else:
                    env.update(REAL_SYSTEMCTL=env["DOKITOOL_SYSTEMCTL_BIN"], OLD=OLD_SHA, NEW=NEW_SHA)
                    shim = tmp / "mockbin" / "systemctl"
                    _write_exec(shim, """#!/usr/bin/env bash
set -eu
"$REAL_SYSTEMCTL" "$@"
if [ "$1" = start ]; then
  path="$(cat "$MOCK_RUNNING_PATH")"
  printf '%s\\n' "${path/$OLD/$NEW}" > "$MOCK_RUNNING_PATH"
fi
""")
                    env["DOKITOOL_SYSTEMCTL_BIN"] = str(shim)
                failed = subprocess.run(["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                                        env=env, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(failed.returncode, 0)
                self.assertIn("post-switch smoke checks failed", failed.stderr)
                self.assertNotIn("Rollback to previous release completed", failed.stdout)
                self.assertIn("manual inspection required", failed.stderr)
                stage, = tmp.glob("dokitool-deploy-stage.*")
                self.assertEqual(stat.S_IMODE(stage.stat().st_mode), 0o700)
                self.assertIn(str(stage), failed.stderr)
                self.assertEqual((stage / "prev-dropin.conf").read_bytes(), before)
                self.assertTrue((sb["releases_root"] / NEW_SHA / "bin/dokitool").is_file())
                self.assertFalse(Path(env["MOCK_RUNNING_PATH"]).exists())

    def test_rollback_auto_recovers_on_start_and_smoke_failure_preserving_target_dir(self) -> None:
        def _run_case1() -> dict[str, object]:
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
                new_fe = (sb["releases_root"] / NEW_SHA / "frontend" / "dist").resolve()  # type: ignore[operator]
                pre_dropin = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]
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
                return {
                    "deploy_rc": deploy.returncode,
                    "deploy_stderr": deploy.stderr,
                    "pre_dropin": pre_dropin,
                    "post_dropin": (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8"),  # type: ignore[operator]
                    "rb_rc": rb.returncode,
                    "rb_stderr": rb.stderr,
                    "fe_matches": sb["frontend_symlink"].resolve() == new_fe,  # type: ignore[union-attr]
                    "old_bin_exists": (sb["releases_root"] / OLD_SHA / "bin" / "dokitool").is_file(),  # type: ignore[operator]
                    "starts": start_log.read_text(encoding="utf-8").splitlines() if start_log.exists() else [],
                }

        def _run_case2() -> dict[str, object]:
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
                new_fe = (sb["releases_root"] / NEW_SHA / "frontend" / "dist").resolve()  # type: ignore[operator]
                pre_dropin = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]
                sb["env"]["MOCK_FAIL_SMOKE"] = "1"  # type: ignore[index]
                rb = subprocess.run(
                    ["bash", str(ROLLBACK_SCRIPT), "--release=build-1111111"],
                    env=sb["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                return {
                    "deploy_rc": deploy.returncode,
                    "deploy_stderr": deploy.stderr,
                    "pre_dropin": pre_dropin,
                    "post_dropin": (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8"),  # type: ignore[operator]
                    "rb_rc": rb.returncode,
                    "rb_stderr": rb.stderr,
                    "fe_matches": sb["frontend_symlink"].resolve() == new_fe,  # type: ignore[union-attr]
                    "old_bin_exists": (sb["releases_root"] / OLD_SHA / "bin" / "dokitool").is_file(),  # type: ignore[operator]
                }

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(_run_case1)
            f2 = pool.submit(_run_case2)
        c1 = f1.result()
        c2 = f2.result()

        # Case 1: systemctl start fails when switching to OLD_SHA -> restores NEW_SHA drop-in & restarts service
        self.assertEqual(c1["deploy_rc"], 0, msg=str(c1["deploy_stderr"]))
        self.assertIn(f"/{NEW_SHA}/bin/dokitool", str(c1["pre_dropin"]))
        self.assertNotEqual(c1["rb_rc"], 0)
        self.assertIn("automatic recovery", str(c1["rb_stderr"]))
        self.assertEqual(c1["post_dropin"], c1["pre_dropin"])
        self.assertTrue(c1["fe_matches"])
        self.assertTrue(c1["old_bin_exists"])
        starts = c1["starts"]
        assert isinstance(starts, list)
        self.assertEqual(len(starts), 2)
        self.assertIn(OLD_SHA, starts[0])
        self.assertIn(NEW_SHA, starts[1])

        # Case 2: Post-switch smoke check fails -> restores pre-rollback drop-in & frontend symlink
        self.assertEqual(c2["deploy_rc"], 0, msg=str(c2["deploy_stderr"]))
        self.assertNotEqual(c2["rb_rc"], 0)
        self.assertIn("post-rollback smoke checks failed", str(c2["rb_stderr"]))
        self.assertEqual(c2["post_dropin"], c2["pre_dropin"])
        self.assertTrue(c2["fe_matches"])
        self.assertTrue(c2["old_bin_exists"])

    def test_rollback_pre_switch_integrity_checks_frontend_manifest_symlink_and_legacy_dropin(self) -> None:
        def _run_case1_and_2() -> dict[str, object]:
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
                pre_dropin = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]
                new_fe = (sb["releases_root"] / NEW_SHA / "frontend" / "dist").resolve()  # type: ignore[operator]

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
                tamper_dropin = (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8")  # type: ignore[operator]
                tamper_fe_matches = sb["frontend_symlink"].resolve() == new_fe  # type: ignore[union-attr]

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
                return {
                    "deploy_rc": deploy.returncode,
                    "deploy_stderr": deploy.stderr,
                    "pre_dropin": pre_dropin,
                    "tamper_dropin": tamper_dropin,
                    "tamper_fe_matches": tamper_fe_matches,
                    "rb_tamper_rc": rb_tamper.returncode,
                    "rb_tamper_stderr": rb_tamper.stderr,
                    "rb_sym_rc": rb_sym.returncode,
                    "rb_sym_stderr": rb_sym.stderr,
                }

        def _run_case3() -> dict[str, object]:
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
                old_dir = sb["releases_root"] / OLD_SHA  # type: ignore[operator]
                old_bin = old_dir / "bin" / "dokitool"
                (old_dir / "release-manifest.json").unlink()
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
                dropin_a33.write_text(
                    f"[Service]\nExecStart=\nExecStart={old_bin} {ACTIVE_FLAGS}\n"
                    "ExecReload=\nExecReload=/bin/kill -HUP $MAINPID\n",
                    encoding="utf-8",
                )
                _write_exec(tmp / "mockbin" / "touch", "#!/usr/bin/env bash\nexit 1\n")
                rb_legacy = subprocess.run(
                    ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                    env=sb["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                return {
                    "deploy_rc": deploy.returncode,
                    "deploy_stderr": deploy.stderr,
                    "rb_commented_rc": rb_commented.returncode,
                    "rb_commented_stderr": rb_commented.stderr,
                    "rb_legacy_rc": rb_legacy.returncode,
                    "rb_legacy_stdout": rb_legacy.stdout,
                    "rb_legacy_stderr": rb_legacy.stderr,
                }

        with ThreadPoolExecutor(max_workers=2) as pool:
            f12 = pool.submit(_run_case1_and_2)
            f3 = pool.submit(_run_case3)
        c12 = f12.result()
        c3 = f3.result()

        # Case 1 & 2: Corrupted frontend dist file and symlinked manifest fail closed before switch
        self.assertEqual(c12["deploy_rc"], 0, msg=str(c12["deploy_stderr"]))
        self.assertNotEqual(c12["rb_tamper_rc"], 0)
        self.assertIn("frontend dist SHA-256 mismatch", str(c12["rb_tamper_stderr"]))
        self.assertEqual(c12["tamper_dropin"], c12["pre_dropin"])
        self.assertTrue(c12["tamper_fe_matches"])
        self.assertNotEqual(c12["rb_sym_rc"], 0)
        self.assertIn("must not be a symlink", str(c12["rb_sym_stderr"]))

        # Case 3: Legacy pre-manifest release rejects commented '# ExecStart=' and accepts real '[Service] ExecStart='
        self.assertEqual(c3["deploy_rc"], 0, msg=str(c3["deploy_stderr"]))
        self.assertNotEqual(c3["rb_commented_rc"], 0)
        self.assertIn("active [Service] ExecStart=", str(c3["rb_commented_stderr"]))
        self.assertEqual(
            c3["rb_legacy_rc"],
            0,
            msg=f"stdout:\n{c3['rb_legacy_stdout']}\nstderr:\n{c3['rb_legacy_stderr']}",
        )
        self.assertIn("Warning: failed to refresh mtime", str(c3["rb_legacy_stdout"]))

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

    def test_rollback_recovery_does_not_restart_behind_wrong_frontend(self) -> None:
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

            # Force a smoke failure and fail the second ln during recovery.
            # Do not start the previous service with the wrong entrypoint.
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
            self.assertFalse(Path(sb["env"]["MOCK_RUNNING_PATH"]).exists())
            self.assertTrue((sb["releases_root"] / NEW_SHA / "bin/dokitool").exists())
            self.assertEqual(sb["frontend_symlink"].resolve(), sb["old_fe"].resolve())

    @unittest.skipUnless(shutil.which("ssh-keygen") is not None, "ssh-keygen binary required")
    def test_deploy_openssh_ed25519_auto_both_tamper_and_rollback_conf_parity(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            artifacts_dir = tmp / "artifacts"
            manifest_path = artifacts_dir / "release-manifest.json"

            # Generate ephemeral Ed25519 release signing keypair & sign release-manifest.json
            key_path = tmp / "ephemeral_ed25519"
            subprocess.run(
                ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key_path)],
                check=True,
                capture_output=True,
            )
            pub_tokens = (tmp / "ephemeral_ed25519.pub").read_text(encoding="utf-8").strip().split()
            allowed_signers = tmp / "allowed_signers"
            allowed_signers.write_text(
                f'release@dokitool.com namespaces="dokitool-release" {pub_tokens[0]} {pub_tokens[1]}\n',
                encoding="utf-8",
            )
            allowed_signers.chmod(0o644)
            subprocess.run(
                ["ssh-keygen", "-Y", "sign", "-f", str(key_path), "-n", "dokitool-release", str(manifest_path)],
                stdin=subprocess.DEVNULL,
                check=True,
                capture_output=True,
            )

            # Configure all 4 verification keys inside release.conf (must be accepted by BOTH deploy.sh & rollback.sh)
            conf_path = Path(sb["env"]["DOKITOOL_RELEASE_CONF"])  # type: ignore[index]
            conf_path.write_text(
                conf_path.read_text(encoding="utf-8")
                + "VERIFY_MODE=auto\n"
                + f"ALLOWED_SIGNERS_FILE={allowed_signers}\n"
                + "SIGNER_IDENTITY=release@dokitool.com\n"
                + "SIGNING_NAMESPACE=dokitool-release\n",
                encoding="utf-8",
            )
            conf_path.chmod(0o644)

            # 1. Tampered .sig must fail closed BEFORE switching or touching releases_root
            sig_path = artifacts_dir / "release-manifest.json.sig"
            orig_sig = sig_path.read_text(encoding="utf-8")
            sig_path.write_text(orig_sig.replace("A", "B", 1), encoding="utf-8")
            bad = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(bad.returncode, 0, "tampered OpenSSH signature must fail deploy closed")
            self.assertFalse((sb["releases_root"] / NEW_SHA).exists())  # type: ignore[operator]
            sig_path.write_text(orig_sig, encoding="utf-8")

            # 2. World-writable allowed_signers must fail closed
            allowed_signers.chmod(0o666)
            bad_perm = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(bad_perm.returncode, 0)
            self.assertIn("group/world-writable", bad_perm.stderr)
            allowed_signers.chmod(0o644)

            # 3. Missing .sig in auto mode once allowed_signers has a key MUST fail closed (no silent SLSA downgrade)
            sig_path.unlink()
            missing_sig = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(missing_sig.returncode, 0)
            self.assertFalse((sb["releases_root"] / NEW_SHA).exists())  # type: ignore[operator]
            sig_path.write_text(orig_sig, encoding="utf-8")

            # 4. Valid OpenSSH signature in auto mode deploys with ZERO gh attestation verify calls
            sb["gh_log"].write_text("", encoding="utf-8")  # type: ignore[union-attr]
            ok = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok.returncode, 0, msg=f"stdout:\n{ok.stdout}\nstderr:\n{ok.stderr}")
            gh_lines = sb["gh_log"].read_text(encoding="utf-8").splitlines()  # type: ignore[union-attr]
            self.assertEqual(
                [ln for ln in gh_lines if ln.startswith("attestation verify ")],
                [],
                "auto mode with enrolled OpenSSH key must verify offline without gh attestation verify",
            )
            self.assertTrue(any("release-manifest.json.sig" in ln for ln in gh_lines))
            self.assertTrue((sb["releases_root"] / NEW_SHA / "release-manifest.json.sig").is_file())  # type: ignore[operator]

            # 5. rollback.sh must accept the exact same release.conf with OpenSSH optional keys
            rb = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release", "build-1111111"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(rb.returncode, 0, msg=f"stdout:\n{rb.stdout}\nstderr:\n{rb.stderr}")

            # 6. Dual `both` mode runs BOTH OpenSSH verification AND all 4 SLSA attestation verifications
            shutil.rmtree(sb["releases_root"] / NEW_SHA)  # type: ignore[operator]
            sb["gh_log"].write_text("", encoding="utf-8")  # type: ignore[union-attr]
            ok_both = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0", "--verify-mode=both"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok_both.returncode, 0, msg=f"stdout:\n{ok_both.stdout}\nstderr:\n{ok_both.stderr}")
            both_gh_lines = sb["gh_log"].read_text(encoding="utf-8").splitlines()  # type: ignore[union-attr]
            self.assertEqual(len([ln for ln in both_gh_lines if ln.startswith("attestation verify ")]), 4)
            self.assertTrue(any("release-manifest.json.sig" in ln for ln in both_gh_lines))

            # 7. Secrets like GH_TOKEN inside release.conf must be rejected by BOTH deploy.sh and rollback.sh
            conf_path.write_text(conf_path.read_text(encoding="utf-8") + "GH_TOKEN=forbidden\n", encoding="utf-8")
            conf_path.chmod(0o644)
            for script in (DEPLOY_SCRIPT, ROLLBACK_SCRIPT):
                rej = subprocess.run(
                    ["bash", str(script), "--release", "v0.1.0"],
                    env=sb["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(rej.returncode, 0)
                self.assertIn("disallowed key 'GH_TOKEN'", rej.stderr)

    @unittest.skipUnless(shutil.which("ssh-keygen") is not None, "ssh-keygen binary required")
    def test_rollback_offline_signature_verification_legacy_rotation_and_revocation(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            artifacts_dir = tmp / "artifacts"
            manifest_path = artifacts_dir / "release-manifest.json"

            # Generate Key 1 (signs v0.1.0 -> NEW_SHA) and Key 2 (future rotation key)
            key1 = tmp / "key1_ed25519"
            key2 = tmp / "key2_ed25519"
            for kp in (key1, key2):
                subprocess.run(
                    ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(kp)],
                    check=True,
                    capture_output=True,
                )
            pub1 = " ".join((tmp / "key1_ed25519.pub").read_text(encoding="utf-8").strip().split()[:2])
            pub2 = " ".join((tmp / "key2_ed25519.pub").read_text(encoding="utf-8").strip().split()[:2])

            allowed_signers = tmp / "allowed_signers"
            allowed_signers.write_text(
                f'release@dokitool.com namespaces="dokitool-release" {pub1}\n'
                f'release@dokitool.com namespaces="dokitool-release" {pub2}\n',
                encoding="utf-8",
            )
            allowed_signers.chmod(0o644)

            subprocess.run(
                ["ssh-keygen", "-Y", "sign", "-f", str(key1), "-n", "dokitool-release", str(manifest_path)],
                stdin=subprocess.DEVNULL,
                check=True,
                capture_output=True,
            )

            conf_path = Path(sb["env"]["DOKITOOL_RELEASE_CONF"])  # type: ignore[index]
            conf_path.write_text(
                conf_path.read_text(encoding="utf-8")
                + "VERIFY_MODE=auto\n"
                + f"ALLOWED_SIGNERS_FILE={allowed_signers}\n"
                + "SIGNER_IDENTITY=release@dokitool.com\n"
                + "SIGNING_NAMESPACE=dokitool-release\n",
                encoding="utf-8",
            )
            conf_path.chmod(0o644)

            # Deploy signed v0.1.0 (NEW_SHA) over legacy unsigned OLD_SHA (v0.1.9-like, no .sig on disk)
            dep = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dep.returncode, 0, msg=f"stdout:\n{dep.stdout}\nstderr:\n{dep.stderr}")

            # 1. With --require-signature, rolling back to unsigned legacy OLD_SHA fails closed
            rb_strict_legacy = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release", "build-1111111", "--require-signature"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb_strict_legacy.returncode, 0)
            self.assertIn("--require-signature", rb_strict_legacy.stderr)

            # 2. Default rollback to unsigned legacy OLD_SHA SUCCEEDS (emergency rollback never blocked)
            rb_legacy = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release", "build-1111111"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(rb_legacy.returncode, 0, msg=f"stdout:\n{rb_legacy.stdout}\nstderr:\n{rb_legacy.stderr}")
            self.assertIn("legacy unsigned/SLSA-era release", rb_legacy.stdout)

            # 3. Tampered .sig on installed signed NEW_SHA fails closed before switching back
            installed_sig = sb["releases_root"] / NEW_SHA / "release-manifest.json.sig"  # type: ignore[operator]
            orig_sig = installed_sig.read_text(encoding="utf-8")
            installed_sig.write_text(orig_sig.replace("A", "B", 1), encoding="utf-8")
            rb_tampered = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb_tampered.returncode, 0, "rollback must reject tampered .sig on disk")
            installed_sig.write_text(orig_sig, encoding="utf-8")

            # 4. Revoking Key 1 from allowed_signers (keeping only Key 2) blocks rollback to Key-1-signed release
            allowed_signers.write_text(
                f'release@dokitool.com namespaces="dokitool-release" {pub2}\n',
                encoding="utf-8",
            )
            allowed_signers.chmod(0o644)
            rb_revoked = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb_revoked.returncode, 0, "rollback must reject release signed by revoked key")

            # 5. Restoring Key 1 alongside Key 2 (graceful rotation window) allows offline-verified rollback (even with --require-signature)
            allowed_signers.write_text(
                f'release@dokitool.com namespaces="dokitool-release" {pub1}\n'
                f'release@dokitool.com namespaces="dokitool-release" {pub2}\n',
                encoding="utf-8",
            )
            allowed_signers.chmod(0o644)
            rb_rotated_ok = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), "--release", "v0.1.0", "--require-signature"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(
                rb_rotated_ok.returncode,
                0,
                msg=f"stdout:\n{rb_rotated_ok.stdout}\nstderr:\n{rb_rotated_ok.stderr}",
            )
            self.assertIn("Verifying installed release-manifest.json.sig offline", rb_rotated_ok.stdout)

            # 6. OpenSSH wildcard / multi-principal bypass regression:
            #    Switch active release back to OLD_SHA first so rollback.sh --release v0.1.0 actually executes signature checks.
            rb_reset = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(rb_reset.returncode, 0, msg=f"reset to OLD_SHA failed: {rb_reset.stderr}")
            #    Line 1 has valid principal with pub2 (does NOT match key1 sig),
            #    Line 2 has wildcard/comma principal with pub1 (WOULD match key1 sig in ssh-keygen).
            #    Both deploy.sh and rollback.sh MUST fail closed on invalid principal before invoking ssh-keygen!
            for bad_principal in ("*", "*@dokitool.com", "release@dokitool.com,other@dokitool.com"):
                allowed_signers.write_text(
                    f'release@dokitool.com namespaces="dokitool-release" {pub2}\n'
                    f'{bad_principal} namespaces="dokitool-release" {pub1}\n',
                    encoding="utf-8",
                )
                allowed_signers.chmod(0o644)
                dep_bypass = subprocess.run(
                    ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                    env=sb["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(
                    dep_bypass.returncode,
                    0,
                    f"deploy.sh must fail closed on wildcard/multi principal {bad_principal!r}",
                )
                self.assertIn("invalid principal", dep_bypass.stderr)

                rb_bypass = subprocess.run(
                    ["bash", str(ROLLBACK_SCRIPT), "--release", "v0.1.0"],
                    env=sb["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(
                    rb_bypass.returncode,
                    0,
                    f"rollback.sh must fail closed on wildcard/multi principal {bad_principal!r}",
                )
                self.assertIn("invalid principal", rb_bypass.stderr)

    def test_expect_youtube_helper_smoke_gate_and_auto_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit")

            conf_path = Path(sb["env"]["DOKITOOL_RELEASE_CONF"])  # type: ignore[index]
            base_conf = conf_path.read_text(encoding="utf-8")

            # 1. Invalid EXPECT_YOUTUBE_HELPER in release.conf is rejected fail-closed
            conf_path.write_text(base_conf + "EXPECT_YOUTUBE_HELPER=maybe\n", encoding="utf-8")
            conf_path.chmod(0o644)
            bad = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("EXPECT_YOUTUBE_HELPER", bad.stderr)

            # 2. Enable EXPECTED_PLATFORMS=16 + EXPECT_YOUTUBE_HELPER=1; when /api/youtube/finalize
            #    returns NOT_FOUND (e.g. partial upgrade: new yt-dlp + old ejs), deploy.sh MUST
            #    fail closed and automatically roll back to OLD_SHA!
            conf_path.write_text(
                base_conf + "EXPECT_YOUTUBE_HELPER=1\n",
                encoding="utf-8",
            )
            conf_path.chmod(0o644)
            env_missing_helper = dict(sb["env"])  # type: ignore[arg-type]
            env_missing_helper["MOCK_YT_FINALIZE_CODE"] = "NOT_FOUND"
            dep_fail = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_missing_helper,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(
                dep_fail.returncode,
                0,
                "deploy.sh must fail closed when EXPECT_YOUTUBE_HELPER=1 and /api/youtube/finalize returns NOT_FOUND",
            )
            self.assertIn("EXPECT_YOUTUBE_HELPER=1", dep_fail.stderr)
            self.assertIn("automatic rollback", dep_fail.stderr)
            self.assertFalse(
                (sb["releases_root"] / NEW_SHA).exists(),  # type: ignore[operator]
                "failed release directory must be cleaned up after automatic rollback",
            )

            # 3. When /api/youtube/finalize returns METHOD_NOT_ALLOWED (helper active), deploy.sh SUCCEEDS
            env_helper_ok = dict(sb["env"])  # type: ignore[arg-type]
            env_helper_ok["MOCK_YT_FINALIZE_CODE"] = "METHOD_NOT_ALLOWED"
            dep_ok = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_helper_ok,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dep_ok.returncode, 0, msg=f"stdout:\n{dep_ok.stdout}\nstderr:\n{dep_ok.stderr}")

            # 4. Rollback with EXPECT_YOUTUBE_HELPER=1 fails closed & restores NEW_SHA when
            #    target rollback runtime lacks matching EJS (NOT_FOUND), and succeeds once restored.
            rb_fail = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=env_missing_helper,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(
                rb_fail.returncode,
                0,
                "rollback.sh must fail closed when EXPECT_YOUTUBE_HELPER=1 and /api/youtube/finalize returns NOT_FOUND",
            )
            self.assertIn("EXPECT_YOUTUBE_HELPER=1", rb_fail.stderr)
            self.assertIn(NEW_SHA, (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8"))  # type: ignore[operator]

            rb_ok = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=env_helper_ok,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(rb_ok.returncode, 0, msg=f"stdout:\n{rb_ok.stdout}\nstderr:\n{rb_ok.stderr}")
            self.assertIn(OLD_SHA, (sb["dropin_dir"] / "zz-release-exec.conf").read_text(encoding="utf-8"))  # type: ignore[operator]

    def test_allowlist_runtime_pins_preflight_blocks_secrets_and_fails_closed_before_cutover(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")

            # Write BOTH allowlisted runtime-pin keys and production-like secrets into a drop-in
            # and an EnvironmentFile. deploy.sh/rollback.sh MUST ONLY forward allowlisted keys
            # and MUST NEVER echo secret values or leak secrets into subprocess env.
            secret_owner = "dokitool-owner-secret-token-xyz-999"
            secret_proxy = "http://proxyuser:supersecretpass@10.0.0.5:8080"
            secret_api = "agent:secret-agent-key-abc-777"
            env_file = tmp / "runtime.env"
            env_file.write_text(
                f"DOKITOOL_OWNER_TOKEN={secret_owner}\n"
                f"DOKITOOL_PROXY_URL={secret_proxy}\n"
                "DOKITOOL_YTDLP_BINARY=/opt/dokitool/yt-dlp/2026.12.06/yt-dlp\n"
                "DOKITOOL_DENO_BINARY=/opt/dokitool/deno/2.9.8/deno\n",
                encoding="utf-8",
            )
            env_file.chmod(0o600)
            dropin_dir = Path(sb["dropin_dir"])  # type: ignore[arg-type]
            (dropin_dir / "a21-runtime.conf").write_text(
                "[Service]\n"
                f"Environment=DOKITOOL_YTDLP_X_ENABLED=true DOKITOOL_API_KEYS={secret_api}\n"
                "Environment=DOKITOOL_YOUTUBE_HELPER=true DOKITOOL_EJS_DIR=/opt/dokitool/ejs/0.9.0\n"
                f"EnvironmentFile={env_file}\n",
                encoding="utf-8",
            )

            # Build custom mock dokitool binaries that record received env keys on `runtime-pins --verify-env`
            env_dump = tmp / "state" / "preflight-env.log"
            fail_marker = tmp / "state" / "fail-preflight"

            def _make_preflight_binary(sha: str) -> bytes:
                return (
                    "#!/usr/bin/env bash\n"
                    f"if [ \"${{1:-}}\" = \"version\" ]; then echo '{sha}'; exit 0; fi\n"
                    "if [ \"${1:-}\" = \"runtime-pins\" ] && [ \"${2:-}\" = \"--verify-env\" ]; then\n"
                    f"  env | cut -d= -f1 | sort > '{env_dump}'\n"
                    f"  if [ -f '{fail_marker}' ]; then\n"
                    "    printf '{\"verify_env\":{\"ok\":false,\"status\":\"failed\",\"checked_count\":2,\"ytdlp\":{\"status\":\"failed\"},\"youtube_helper\":{\"status\":\"verified\"}}}\\n'\n"
                    "    exit 1\n"
                    "  fi\n"
                    "  printf '{\"verify_env\":{\"ok\":true,\"status\":\"verified\",\"checked_count\":2,\"ytdlp\":{\"status\":\"verified\"},\"youtube_helper\":{\"status\":\"verified\"}}}\\n'\n"
                    "  exit 0\n"
                    "fi\n"
                    "exit 0\n"
                ).encode("utf-8")

            # Update NEW_SHA artifact & manifest SHA/size + OLD_SHA installed binary
            new_bin = _make_preflight_binary(NEW_SHA)
            artifacts_dir = tmp / "artifacts"
            (artifacts_dir / "dokitool").write_bytes(new_bin)
            manifest_path = artifacts_dir / "release-manifest.json"
            manifest_doc = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest_doc["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(new_bin)
            manifest_doc["artifacts"]["dokitool"]["size_bytes"] = len(new_bin)
            manifest_path.write_text(json.dumps(manifest_doc, indent=2), encoding="utf-8")

            old_bin = _make_preflight_binary(OLD_SHA)
            old_dir = Path(sb["releases_root"]) / OLD_SHA  # type: ignore[operator]
            (old_dir / "bin" / "dokitool").write_bytes(old_bin)
            (old_dir / "bin" / "dokitool").chmod(0o755)
            old_mf = json.loads((old_dir / "release-manifest.json").read_text(encoding="utf-8"))
            old_mf["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(old_bin)
            old_mf["artifacts"]["dokitool"]["size_bytes"] = len(old_bin)
            (old_dir / "release-manifest.json").write_text(json.dumps(old_mf, indent=2), encoding="utf-8")

            # Also inject a secret into caller environment to verify clean child env isolation
            run_env = dict(sb["env"])  # type: ignore[arg-type]
            run_env["DOKITOOL_OWNER_TOKEN"] = secret_owner
            run_env["GH_TOKEN"] = "ghp_caller_secret_should_not_leak"

            # 1. Fail-closed preflight failure aborts deploy BEFORE touching systemctl stop/start or releases_root
            fail_marker.write_text("1", encoding="utf-8")
            (tmp / "state" / "systemctl.log").write_text("", encoding="utf-8")
            dep_fail = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=run_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(dep_fail.returncode, 0)
            self.assertIn("runtime-pins --verify-env preflight failed", dep_fail.stderr)
            self.assertFalse((Path(sb["releases_root"]) / NEW_SHA).exists())  # type: ignore[operator]
            systemctl_log = (tmp / "state" / "systemctl.log").read_text(encoding="utf-8")
            self.assertNotIn("stop dokitool-go.service", systemctl_log)
            self.assertNotIn("start dokitool-go.service", systemctl_log)
            # Zero secret leakage in stdout/stderr OR child subprocess environment
            combined = dep_fail.stdout + "\n" + dep_fail.stderr
            for forbidden in (secret_owner, secret_proxy, secret_api, "ghp_caller_secret_should_not_leak", "/opt/dokitool/yt-dlp/2026.12.06/yt-dlp"):
                self.assertNotIn(forbidden, combined)
            seen_keys = set(env_dump.read_text(encoding="utf-8").splitlines())
            self.assertIn("DOKITOOL_YTDLP_BINARY", seen_keys)
            self.assertIn("DOKITOOL_YTDLP_X_ENABLED", seen_keys)
            self.assertIn("DOKITOOL_YOUTUBE_HELPER", seen_keys)
            self.assertIn("DOKITOOL_DENO_BINARY", seen_keys)
            self.assertIn("DOKITOOL_EJS_DIR", seen_keys)
            for forbidden_key in ("DOKITOOL_OWNER_TOKEN", "DOKITOOL_PROXY_URL", "DOKITOOL_API_KEYS", "GH_TOKEN"):
                self.assertNotIn(forbidden_key, seen_keys)

            # 2. Passing preflight completes deploy cleanly with zero secret echoes
            fail_marker.unlink()
            dep_ok = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=run_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dep_ok.returncode, 0, msg=f"stdout:\n{dep_ok.stdout}\nstderr:\n{dep_ok.stderr}")
            self.assertIn("Offline runtime-pins preflight passed", dep_ok.stderr)
            for forbidden in (secret_owner, secret_proxy, secret_api):
                self.assertNotIn(forbidden, dep_ok.stdout + dep_ok.stderr)

            # 3. Failing preflight on rollback.sh ALSO aborts BEFORE stopping service
            fail_marker.write_text("1", encoding="utf-8")
            (tmp / "state" / "systemctl.log").write_text("", encoding="utf-8")
            rb_fail = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=run_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(rb_fail.returncode, 0)
            self.assertIn("runtime-pins --verify-env preflight failed", rb_fail.stderr)
            self.assertNotIn("stop dokitool-go.service", (tmp / "state" / "systemctl.log").read_text(encoding="utf-8"))

            fail_marker.unlink()
            rb_ok = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=run_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(rb_ok.returncode, 0, msg=f"stdout:\n{rb_ok.stdout}\nstderr:\n{rb_ok.stderr}")

    def test_expect_youtube_helper_auto_dual_signal_and_explicit_override(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            conf_path = Path(sb["env"]["DOKITOOL_RELEASE_CONF"])  # type: ignore[index]
            base_conf = conf_path.read_text(encoding="utf-8")
            dropin_dir = Path(sb["dropin_dir"])  # type: ignore[arg-type]

            # 1. Light/Shanghai node (no helper drop-in + /api/youtube/finalize returns SERVICE_NOT_CONFIGURED):
            #    default EXPECT_YOUTUBE_HELPER=auto resolves to 0 and deploys cleanly.
            env_light = dict(sb["env"])  # type: ignore[arg-type]
            env_light["MOCK_YT_FINALIZE_CODE"] = "SERVICE_NOT_CONFIGURED"
            dep_light = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_light,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dep_light.returncode, 0, msg=f"stdout:\n{dep_light.stdout}\nstderr:\n{dep_light.stderr}")
            self.assertIn("EXPECT_YOUTUBE_HELPER=auto resolved to 0", dep_light.stdout)

        # 2. Tokyo primary node with static drop-in DOKITOOL_YOUTUBE_HELPER=true (Signal 1):
        #    EVEN WHEN pre-cutover service is already degraded (NOT_FOUND), auto resolves to 1
        #    and fails closed + auto-rolls back!
        with tempfile.TemporaryDirectory() as td2:
            tmp2 = Path(td2)
            sb2 = self._setup_sandbox(tmp2, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            conf_path2 = Path(sb2["env"]["DOKITOOL_RELEASE_CONF"])  # type: ignore[index]
            base_conf2 = conf_path2.read_text(encoding="utf-8")
            dropin_dir2 = Path(sb2["dropin_dir"])  # type: ignore[arg-type]
            (dropin_dir2 / "a22-helper.conf").write_text(
                "[Service]\nEnvironment=DOKITOOL_YOUTUBE_HELPER=true\n",
                encoding="utf-8",
            )
            env_degraded = dict(sb2["env"])  # type: ignore[arg-type]
            env_degraded["MOCK_YT_FINALIZE_CODE"] = "NOT_FOUND"
            dep_auto_fail = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_degraded,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(dep_auto_fail.returncode, 0)
            self.assertIn("EXPECT_YOUTUBE_HELPER=auto resolved to 1", dep_auto_fail.stdout)
            self.assertIn("EXPECT_YOUTUBE_HELPER=1 (mode=auto)", dep_auto_fail.stderr)
            self.assertIn("automatic rollback", dep_auto_fail.stderr)

            # 3. Explicit EXPECT_YOUTUBE_HELPER=0 in release.conf ALWAYS overrides Signal 1 drop-in.
            conf_path2.write_text(base_conf2 + "EXPECT_YOUTUBE_HELPER=0\n", encoding="utf-8")
            conf_path2.chmod(0o644)
            dep_override = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_degraded,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dep_override.returncode, 0, msg=f"stdout:\n{dep_override.stdout}\nstderr:\n{dep_override.stderr}")

        # 4. P1-185-1 & P2-185-1 regressions:
        #    (a) Explicit `EXPECT_YOUTUBE_HELPER=auto` in release.conf is accepted by BOTH deploy.sh & rollback.sh,
        #        while invalid values still fail closed.
        #    (b) Main systemd unit file (<dropin_parent>/<service_name>) is scanned as base layer before drop-in
        #        overrides with identical 9-key allowlist & zero secret leakage.
        with tempfile.TemporaryDirectory() as td3:
            tmp3 = Path(td3)
            sb3 = self._setup_sandbox(tmp3, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            conf_path3 = Path(sb3["env"]["DOKITOOL_RELEASE_CONF"])  # type: ignore[index]
            base_conf3 = conf_path3.read_text(encoding="utf-8")
            dropin_dir3 = Path(sb3["dropin_dir"])  # type: ignore[arg-type]

            # Write invalid value -> both deploy.sh and rollback.sh reject it cleanly
            conf_path3.write_text(base_conf3 + "EXPECT_YOUTUBE_HELPER=bogus\n", encoding="utf-8")
            conf_path3.chmod(0o644)
            for script_path, args in (
                (DEPLOY_SCRIPT, ["--release", "v0.1.0"]),
                (ROLLBACK_SCRIPT, [OLD_SHA]),
            ):
                bad = subprocess.run(
                    ["bash", str(script_path), *args],
                    env=sb3["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(bad.returncode, 0)
                self.assertIn("EXPECT_YOUTUBE_HELPER must be auto, 0, 1, false, or true", bad.stderr)

            # Write explicit EXPECT_YOUTUBE_HELPER=auto in release.conf + main unit file base layer
            conf_path3.write_text(base_conf3 + "EXPECT_YOUTUBE_HELPER=auto\n", encoding="utf-8")
            conf_path3.chmod(0o644)

            secret_unit = "dokitool-main-unit-secret-token-888"
            main_unit_file = dropin_dir3.parent / "dokitool-go.service"
            main_unit_file.write_text(
                "[Service]\n"
                f"Environment=DOKITOOL_OWNER_TOKEN={secret_unit} DOKITOOL_YTDLP_X_ENABLED=true DOKITOOL_YOUTUBE_HELPER=true\n",
                encoding="utf-8",
            )
            # Drop-in overrides DOKITOOL_YOUTUBE_HELPER back to false while keeping DOKITOOL_YTDLP_X_ENABLED from main unit
            (dropin_dir3 / "a10-override.conf").write_text(
                "[Service]\nEnvironment=DOKITOOL_YOUTUBE_HELPER=false\n",
                encoding="utf-8",
            )

            env_dump3 = tmp3 / "state" / "main-unit-preflight-env.log"

            def _make_dump_bin(sha: str) -> bytes:
                return (
                    "#!/usr/bin/env bash\n"
                    f"if [ \"${{1:-}}\" = \"version\" ]; then echo '{sha}'; exit 0; fi\n"
                    "if [ \"${1:-}\" = \"runtime-pins\" ] && [ \"${2:-}\" = \"--verify-env\" ]; then\n"
                    f"  env | sort > '{env_dump3}'\n"
                    "  printf '{\"verify_env\":{\"ok\":true,\"status\":\"verified\",\"checked_count\":1}}\\n'\n"
                    "  exit 0\n"
                    "fi\n"
                    "exit 0\n"
                ).encode("utf-8")

            new_bin3 = _make_dump_bin(NEW_SHA)
            (tmp3 / "artifacts" / "dokitool").write_bytes(new_bin3)
            mf3_path = tmp3 / "artifacts" / "release-manifest.json"
            mf3 = json.loads(mf3_path.read_text(encoding="utf-8"))
            mf3["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(new_bin3)
            mf3["artifacts"]["dokitool"]["size_bytes"] = len(new_bin3)
            mf3_path.write_text(json.dumps(mf3, indent=2), encoding="utf-8")

            old_bin3 = _make_dump_bin(OLD_SHA)
            old_dir3 = Path(sb3["releases_root"]) / OLD_SHA  # type: ignore[operator]
            (old_dir3 / "bin" / "dokitool").write_bytes(old_bin3)
            (old_dir3 / "bin" / "dokitool").chmod(0o755)
            old_mf3 = json.loads((old_dir3 / "release-manifest.json").read_text(encoding="utf-8"))
            old_mf3["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(old_bin3)
            old_mf3["artifacts"]["dokitool"]["size_bytes"] = len(old_bin3)
            (old_dir3 / "release-manifest.json").write_text(json.dumps(old_mf3, indent=2), encoding="utf-8")

            env_auto3 = dict(sb3["env"])  # type: ignore[arg-type]
            env_auto3["MOCK_YT_FINALIZE_CODE"] = "SERVICE_NOT_CONFIGURED"

            dep_auto_conf = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_auto3,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dep_auto_conf.returncode, 0, msg=f"stdout:\n{dep_auto_conf.stdout}\nstderr:\n{dep_auto_conf.stderr}")
            self.assertIn("EXPECT_YOUTUBE_HELPER=auto resolved to 0", dep_auto_conf.stdout)
            self.assertNotIn(secret_unit, dep_auto_conf.stdout + dep_auto_conf.stderr)
            dumped = env_dump3.read_text(encoding="utf-8")
            self.assertIn("DOKITOOL_YTDLP_X_ENABLED=true", dumped)
            self.assertIn("DOKITOOL_YOUTUBE_HELPER=false", dumped)
            self.assertNotIn("DOKITOOL_OWNER_TOKEN", dumped)
            self.assertNotIn(secret_unit, dumped)

            env_dump3.unlink()
            rb_auto_conf = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=env_auto3,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(rb_auto_conf.returncode, 0, msg=f"stdout:\n{rb_auto_conf.stdout}\nstderr:\n{rb_auto_conf.stderr}")
            self.assertIn("EXPECT_YOUTUBE_HELPER=auto resolved to 0", rb_auto_conf.stdout)
            self.assertNotIn(secret_unit, rb_auto_conf.stdout + rb_auto_conf.stderr)
            rb_dumped = env_dump3.read_text(encoding="utf-8")
            self.assertIn("DOKITOOL_YTDLP_X_ENABLED=true", rb_dumped)
            self.assertIn("DOKITOOL_YOUTUBE_HELPER=false", rb_dumped)
            self.assertNotIn("DOKITOOL_OWNER_TOKEN", rb_dumped)
            self.assertNotIn(secret_unit, rb_dumped)

    def test_phase35_python_allowlist_systemd_syntax_signal2_public_url_and_checked0_fail_closed(self) -> None:
        # 1. Verify DOKITOOL_YTDLP_PYTHON allowlisting, backslash line continuations,
        #    UnsetEnvironment=, quoted `"-/path"` EnvironmentFile, and that setting
        #    DOKITOOL_DENO_BINARY alone without DOKITOOL_YOUTUBE_HELPER does NOT flip signal1 to 1.
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            dropin_dir = Path(sb["dropin_dir"])  # type: ignore[arg-type]
            env_file = tmp / "py-runtime.env"
            env_file.write_text(
                "DOKITOOL_YTDLP_PYTHON=/opt/dokitool/ytdlp-venv/bin/python3\n"
                "DOKITOOL_DENO_BINARY=/opt/dokitool/deno/2.9.8/deno\n",
                encoding="utf-8",
            )
            env_file.chmod(0o600)
            (dropin_dir / "a21-multiline.conf").write_text(
                "[Service]\n"
                "Environment=DOKITOOL_YTDLP_X_ENABLED=true \\\n"
                "  DOKITOOL_YOUTUBE_HELPER=true\n"
                f'EnvironmentFile="-{env_file}"\n'
                "UnsetEnvironment=DOKITOOL_YOUTUBE_HELPER\n",
                encoding="utf-8",
            )

            env_dump = tmp / "state" / "py-allowlist-env.log"
            bin_bytes = (
                "#!/usr/bin/env bash\n"
                f"if [ \"${{1:-}}\" = \"version\" ]; then echo '{NEW_SHA}'; exit 0; fi\n"
                "if [ \"${1:-}\" = \"runtime-pins\" ] && [ \"${2:-}\" = \"--verify-env\" ]; then\n"
                f"  env | sort > '{env_dump}'\n"
                "  printf '{\"verify_env\":{\"ok\":true,\"status\":\"verified\",\"checked_count\":1,\"ytdlp\":{\"checked\":true,\"ok\":true,\"status\":\"verified\"},\"youtube_helper\":{\"checked\":false,\"ok\":true,\"status\":\"disabled\"}}}\\n'\n"
                "  exit 0\n"
                "fi\n"
                "exit 0\n"
            ).encode("utf-8")
            (tmp / "artifacts" / "dokitool").write_bytes(bin_bytes)
            mf_path = tmp / "artifacts" / "release-manifest.json"
            mf = json.loads(mf_path.read_text(encoding="utf-8"))
            mf["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(bin_bytes)
            mf["artifacts"]["dokitool"]["size_bytes"] = len(bin_bytes)
            mf_path.write_text(json.dumps(mf, indent=2), encoding="utf-8")

            env_run = dict(sb["env"])  # type: ignore[arg-type]
            env_run["MOCK_YT_FINALIZE_CODE"] = "NOT_FOUND"
            dep = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_run,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dep.returncode, 0, msg=f"stdout:\n{dep.stdout}\nstderr:\n{dep.stderr}")
            self.assertIn("EXPECT_YOUTUBE_HELPER=auto resolved to 0", dep.stdout)
            dumped = env_dump.read_text(encoding="utf-8")
            self.assertIn("DOKITOOL_YTDLP_PYTHON=/opt/dokitool/ytdlp-venv/bin/python3", dumped)
            self.assertIn("DOKITOOL_YTDLP_X_ENABLED=true", dumped)
            self.assertNotIn("DOKITOOL_YOUTUBE_HELPER=", dumped)

        # 2. Verify checked_count=0 (skipped_all_disabled) FAILS CLOSED before cutover on BOTH
        #    deploy.sh and rollback.sh when EXPECT_YOUTUBE_HELPER=1 or EXPECTED_PLATFORMS=16!
        with tempfile.TemporaryDirectory() as td2:
            tmp2 = Path(td2)
            sb2 = self._setup_sandbox(tmp2, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            conf_path2 = Path(sb2["env"]["DOKITOOL_RELEASE_CONF"])  # type: ignore[index]
            base_conf2 = conf_path2.read_text(encoding="utf-8")
            dropin_dir2 = Path(sb2["dropin_dir"])  # type: ignore[arg-type]
            (dropin_dir2 / "a21-disabled.conf").write_text(
                "[Service]\nEnvironment=DOKITOOL_YOUTUBE_HELPER=false\n",
                encoding="utf-8",
            )

            def _make_skipped0_bin(sha: str) -> bytes:
                return (
                    "#!/usr/bin/env bash\n"
                    f"if [ \"${{1:-}}\" = \"version\" ]; then echo '{sha}'; exit 0; fi\n"
                    "if [ \"${1:-}\" = \"runtime-pins\" ] && [ \"${2:-}\" = \"--verify-env\" ]; then\n"
                    "  printf '{\"verify_env\":{\"ok\":true,\"status\":\"skipped_all_disabled\",\"checked_count\":0,\"ytdlp\":{\"checked\":false,\"ok\":true,\"status\":\"disabled\"},\"youtube_helper\":{\"checked\":false,\"ok\":true,\"status\":\"disabled\"}}}\\n'\n"
                    "  exit 0\n"
                    "fi\n"
                    "exit 0\n"
                ).encode("utf-8")

            nb = _make_skipped0_bin(NEW_SHA)
            (tmp2 / "artifacts" / "dokitool").write_bytes(nb)
            mf2_path = tmp2 / "artifacts" / "release-manifest.json"
            mf2 = json.loads(mf2_path.read_text(encoding="utf-8"))
            mf2["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(nb)
            mf2["artifacts"]["dokitool"]["size_bytes"] = len(nb)
            mf2_path.write_text(json.dumps(mf2, indent=2), encoding="utf-8")

            ob = _make_skipped0_bin(OLD_SHA)
            old_dir2 = Path(sb2["releases_root"]) / OLD_SHA  # type: ignore[operator]
            (old_dir2 / "bin" / "dokitool").write_bytes(ob)
            (old_dir2 / "bin" / "dokitool").chmod(0o755)
            old_mf2 = json.loads((old_dir2 / "release-manifest.json").read_text(encoding="utf-8"))
            old_mf2["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(ob)
            old_mf2["artifacts"]["dokitool"]["size_bytes"] = len(ob)
            (old_dir2 / "release-manifest.json").write_text(json.dumps(old_mf2, indent=2), encoding="utf-8")

            # Mark another SHA as currently active so rollback.sh OLD_SHA actually enters Phase 3.5 preflight
            cur_dropin2 = dropin_dir2 / "a33-transport-exp.conf"
            orig_dropin2_text = cur_dropin2.read_text(encoding="utf-8")
            cur_dropin2_rollback_text = orig_dropin2_text.replace(OLD_SHA, NEW_SHA)

            # 2a. EXPECT_YOUTUBE_HELPER=1 with skipped_all_disabled -> fail closed before stopping service
            conf_path2.write_text(base_conf2 + "EXPECT_YOUTUBE_HELPER=1\n", encoding="utf-8")
            conf_path2.chmod(0o644)
            for script_path, args, dropin_text in (
                (DEPLOY_SCRIPT, ["--release", "v0.1.0"], orig_dropin2_text),
                (ROLLBACK_SCRIPT, [OLD_SHA], cur_dropin2_rollback_text),
            ):
                cur_dropin2.write_text(dropin_text, encoding="utf-8")
                (tmp2 / "state" / "systemctl.log").write_text("", encoding="utf-8")
                res = subprocess.run(
                    ["bash", str(script_path), *args],
                    env=sb2["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertIn("EXPECT_YOUTUBE_HELPER=1 requires verified YouTube Helper runtime pins", res.stderr)
                self.assertNotIn("stop dokitool-go.service", (tmp2 / "state" / "systemctl.log").read_text(encoding="utf-8"))

            # 2b. EXPECTED_PLATFORMS=16 with skipped_all_disabled -> fail closed before stopping service
            conf_path2.write_text(base_conf2 + "EXPECT_YOUTUBE_HELPER=0\nEXPECTED_PLATFORMS=16\n", encoding="utf-8")
            conf_path2.chmod(0o644)
            for script_path, args, dropin_text in (
                (DEPLOY_SCRIPT, ["--release", "v0.1.0"], orig_dropin2_text),
                (ROLLBACK_SCRIPT, [OLD_SHA], cur_dropin2_rollback_text),
            ):
                cur_dropin2.write_text(dropin_text, encoding="utf-8")
                (tmp2 / "state" / "systemctl.log").write_text("", encoding="utf-8")
                res = subprocess.run(
                    ["bash", str(script_path), *args],
                    env=sb2["env"],  # type: ignore[arg-type]
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertIn("EXPECTED_PLATFORMS=16 expects yt-dlp platforms", res.stderr)
                self.assertNotIn("stop dokitool-go.service", (tmp2 / "state" / "systemctl.log").read_text(encoding="utf-8"))

        # 3. Verify Signal 2 probes PUBLIC_SITE_URL (NOT LOCAL_API_URL which returns 503 under -client-identity caddy),
        #    and deploy.sh automatic rollback invokes `systemctl reset-failed`.
        with tempfile.TemporaryDirectory() as td3:
            tmp3 = Path(td3)
            sb3 = self._setup_sandbox(tmp3, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            custom_bin = tmp3 / "custom-bin"
            custom_bin.mkdir()
            curl_log = tmp3 / "state" / "curl-urls.log"
            _write_exec(
                custom_bin / "curl",
                f"""#!/usr/bin/env bash
set -euo pipefail
url="${{!#}}"
echo "$url" >> '{curl_log}'
case "$url" in
  *"/api/youtube/finalize"*)
    if [[ "$url" == *"127.0.0.1"* ]]; then
      printf '{{"schema_version":"1.0","code":"SERVICE_NOT_CONFIGURED","error":{{"code":"SERVICE_NOT_CONFIGURED","message":"caddy ingress required"}}}}\\n'
      exit 0
    fi
    if [ "${{MOCK_POST_CUTOVER_FAIL:-0}}" = "1" ] && grep -q 'start dokitool-go.service' '{tmp3}/state/systemctl.log'; then
      printf '{{"schema_version":"1.0","code":"NOT_FOUND","error":{{"code":"NOT_FOUND","message":"not found"}}}}\\n'
      exit 0
    fi
    printf '{{"schema_version":"1.0","code":"METHOD_NOT_ALLOWED","error":{{"code":"METHOD_NOT_ALLOWED","message":"probe"}}}}\\n'
    exit 0
    ;;
esac
exec "{sb3["env"]["DOKITOOL_CURL_BIN"]}" "$@"
""",
            )
            env3 = dict(sb3["env"])  # type: ignore[arg-type]
            env3["DOKITOOL_CURL_BIN"] = str(custom_bin / "curl")
            env3["MOCK_POST_CUTOVER_FAIL"] = "1"
            (tmp3 / "state" / "systemctl.log").write_text("", encoding="utf-8")
            res3 = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env3,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res3.returncode, 0)
            self.assertIn("EXPECT_YOUTUBE_HELPER=auto resolved to 1 (signal: pre-cutover /api/youtube/finalize active)", res3.stdout)
            self.assertIn("reset-failed dokitool-go.service", (tmp3 / "state" / "systemctl.log").read_text(encoding="utf-8"))
            probed_urls = curl_log.read_text(encoding="utf-8")
            self.assertIn("https://snap.example.com/api/youtube/finalize?schema_version=1.0", probed_urls)
            self.assertNotIn("http://127.0.0.1:8080/api/youtube/finalize", probed_urls)

        # 4. Verify deploy.sh gracefully skips preflight on pre-v0.1.12 binaries lacking `runtime-pins`.
        with tempfile.TemporaryDirectory() as td4:
            tmp4 = Path(td4)
            sb4 = self._setup_sandbox(tmp4, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")
            (Path(sb4["dropin_dir"]) / "a21-x.conf").write_text(  # type: ignore[arg-type]
                "[Service]\nEnvironment=DOKITOOL_YTDLP_X_ENABLED=true\n",
                encoding="utf-8",
            )
            legacy_bin = (
                "#!/usr/bin/env bash\n"
                f"if [ \"${{1:-}}\" = \"version\" ]; then echo '{NEW_SHA}'; exit 0; fi\n"
                "if [ \"${1:-}\" = \"runtime-pins\" ]; then\n"
                "  echo 'unknown command \"runtime-pins\" (serve, catalog, validate, hash-token, version)' >&2\n"
                "  exit 1\n"
                "fi\n"
                "exit 0\n"
            ).encode("utf-8")
            (tmp4 / "artifacts" / "dokitool").write_bytes(legacy_bin)
            mf4_path = tmp4 / "artifacts" / "release-manifest.json"
            mf4 = json.loads(mf4_path.read_text(encoding="utf-8"))
            mf4["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(legacy_bin)
            mf4["artifacts"]["dokitool"]["size_bytes"] = len(legacy_bin)
            mf4_path.write_text(json.dumps(mf4, indent=2), encoding="utf-8")
            dep_legacy = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb4["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dep_legacy.returncode, 0, msg=f"stdout:\n{dep_legacy.stdout}\nstderr:\n{dep_legacy.stderr}")
            self.assertIn("predates 'runtime-pins' subcommand", dep_legacy.stderr)

    def test_deploy_and_rollback_smoke_verify_extension_version_json_and_auto_recover(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            sb = self._setup_sandbox(tmp, exec_args_conf="inherit", dropin_filename="zz-release-exec.conf")

            # Add helper/extension-version.json + helper/dokitool-chrome-extension.zip to OLD_SHA release
            old_dir = Path(sb["releases_root"]) / OLD_SHA  # type: ignore[arg-type]
            old_fe = old_dir / "frontend" / "dist"
            (old_fe / "helper").mkdir(parents=True, exist_ok=True)
            old_zip_bytes = b"PK\x03\x04old-ext-zip"
            old_zip_sha = _sha256_bytes(old_zip_bytes)
            old_ver_bytes = (
                json.dumps(
                    {
                        "version": "0.1.12",
                        "download_url": "/helper/dokitool-chrome-extension.zip",
                        "sha256": old_zip_sha,
                    }
                )
                + "\n"
            ).encode("utf-8")
            (old_fe / "helper" / "dokitool-chrome-extension.zip").write_bytes(old_zip_bytes)
            (old_fe / "helper" / "extension-version.json").write_bytes(old_ver_bytes)
            old_mf_path = old_dir / "release-manifest.json"
            old_mf = json.loads(old_mf_path.read_text(encoding="utf-8"))
            old_mf["frontend_dist_files"] = {
                "index.html": _sha256_bytes((old_fe / "index.html").read_bytes()),
                "assets/old-chunk.js": _sha256_bytes((old_fe / "assets" / "old-chunk.js").read_bytes()),
                "helper/dokitool-chrome-extension.zip": old_zip_sha,
                "helper/extension-version.json": _sha256_bytes(old_ver_bytes),
            }
            old_mf_path.write_text(json.dumps(old_mf, indent=2), encoding="utf-8")

            # Rebuild NEW_SHA frontend tarball & manifest WITH helper/extension-version.json
            new_zip_bytes = b"PK\x03\x04new-ext-zip"
            new_zip_sha = _sha256_bytes(new_zip_bytes)
            new_ver_bytes = (
                json.dumps(
                    {
                        "version": "0.1.13",
                        "download_url": "/helper/dokitool-chrome-extension.zip",
                        "sha256": new_zip_sha,
                    }
                )
                + "\n"
            ).encode("utf-8")
            tar_bytes, dist_hashes = _make_frontend_tar(
                {
                    "index.html": b'<script src="/assets/new-chunk.js"></script>',
                    "assets/new-chunk.js": b"console.log('new');",
                    "helper/dokitool-chrome-extension.zip": new_zip_bytes,
                    "helper/extension-version.json": new_ver_bytes,
                }
            )
            artifacts_dir = tmp / "artifacts"
            (artifacts_dir / "frontend-dist.tar.gz").write_bytes(tar_bytes)
            new_mf_path = artifacts_dir / "release-manifest.json"
            new_mf = json.loads(new_mf_path.read_text(encoding="utf-8"))
            new_mf["artifacts"]["frontend-dist.tar.gz"] = {
                "sha256": _sha256_bytes(tar_bytes),
                "size_bytes": len(tar_bytes),
            }
            new_mf["frontend_dist_files"] = dist_hashes
            new_mf_path.write_text(json.dumps(new_mf, indent=2), encoding="utf-8")

            # 1. Negative deploy test: corrupted/stale /helper/extension-version.json triggers automatic rollback
            env_corrupt = dict(sb["env"])  # type: ignore[arg-type]
            env_corrupt["MOCK_CORRUPT_EXT_VERSION_JSON"] = "1"
            res_corrupt = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_corrupt,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_corrupt.returncode, 0)
            self.assertIn("/helper/extension-version.json SHA-256 mismatch", res_corrupt.stderr)
            self.assertIn("triggering automatic rollback", res_corrupt.stderr)
            fe_link: Path = sb["frontend_symlink"]  # type: ignore[assignment]
            self.assertEqual(fe_link.resolve(), old_fe.resolve())
            self.assertFalse((Path(sb["releases_root"]) / NEW_SHA).exists())  # type: ignore[arg-type]

            # 2. Negative deploy test: HTTP failure on /helper/extension-version.json triggers automatic rollback
            env_http_fail = dict(sb["env"])  # type: ignore[arg-type]
            env_http_fail["MOCK_FAIL_EXT_VERSION_HTTP"] = "1"
            res_http_fail = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_http_fail,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_http_fail.returncode, 0)
            self.assertIn("/helper/extension-version.json", res_http_fail.stderr)
            self.assertIn("triggering automatic rollback", res_http_fail.stderr)
            self.assertEqual(fe_link.resolve(), old_fe.resolve())

            # 2b. Negative deploy test (R190-01 JSON/ZIP tear): valid JSON + stale/corrupt public ZIP triggers rollback
            env_zip_tear = dict(sb["env"])  # type: ignore[arg-type]
            env_zip_tear["MOCK_CORRUPT_EXT_ZIP"] = "1"
            res_zip_tear = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_zip_tear,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_zip_tear.returncode, 0)
            self.assertIn("/helper/dokitool-chrome-extension.zip SHA-256 mismatch", res_zip_tear.stderr)
            self.assertIn("triggering automatic rollback", res_zip_tear.stderr)
            self.assertEqual(fe_link.resolve(), old_fe.resolve())

            # 2c. Negative deploy test (R190-01 non-ZIP redirect/HTML body): triggers rollback
            env_zip_html = dict(sb["env"])  # type: ignore[arg-type]
            env_zip_html["MOCK_NON_ZIP_EXT_ZIP"] = "1"
            res_zip_html = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_zip_html,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_zip_html.returncode, 0)
            self.assertIn("ZIP magic header", res_zip_html.stderr)
            self.assertIn("triggering automatic rollback", res_zip_html.stderr)
            self.assertEqual(fe_link.resolve(), old_fe.resolve())

            # 2d. Negative deploy test (R190-01 ZIP HTTP 404/error): triggers rollback
            env_zip_http = dict(sb["env"])  # type: ignore[arg-type]
            env_zip_http["MOCK_FAIL_EXT_ZIP_HTTP"] = "1"
            res_zip_http = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_zip_http,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_zip_http.returncode, 0)
            self.assertIn("/helper/dokitool-chrome-extension.zip", res_zip_http.stderr)
            self.assertIn("triggering automatic rollback", res_zip_http.stderr)
            self.assertEqual(fe_link.resolve(), old_fe.resolve())

            # 3. Positive deploy test: exact /helper/extension-version.json + live ZIP bytes match succeeds
            res_ok = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_ok.returncode, 0, msg=f"stdout:\n{res_ok.stdout}\nstderr:\n{res_ok.stderr}")
            new_fe = Path(sb["releases_root"]) / NEW_SHA / "frontend" / "dist"  # type: ignore[arg-type]
            self.assertEqual(fe_link.resolve(), new_fe.resolve())

            # 4. Negative rollback test: stale/corrupted /helper/extension-version.json triggers automatic recovery back to NEW_SHA
            env_rb_corrupt = dict(sb["env"])  # type: ignore[arg-type]
            env_rb_corrupt["MOCK_CORRUPT_EXT_VERSION_JSON"] = "1"
            res_rb_fail = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=env_rb_corrupt,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_rb_fail.returncode, 0)
            self.assertIn("/helper/extension-version.json SHA-256 mismatch", res_rb_fail.stderr)
            self.assertIn("triggering automatic recovery", res_rb_fail.stderr)
            self.assertEqual(fe_link.resolve(), new_fe.resolve())

            # 4b. Negative rollback test (R190-01 JSON/ZIP tear): valid JSON + stale public ZIP triggers automatic recovery
            env_rb_zip_tear = dict(sb["env"])  # type: ignore[arg-type]
            env_rb_zip_tear["MOCK_CORRUPT_EXT_ZIP"] = "1"
            res_rb_zip_fail = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=env_rb_zip_tear,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_rb_zip_fail.returncode, 0)
            self.assertIn("/helper/dokitool-chrome-extension.zip SHA-256 mismatch", res_rb_zip_fail.stderr)
            self.assertIn("triggering automatic recovery", res_rb_zip_fail.stderr)
            self.assertEqual(fe_link.resolve(), new_fe.resolve())

            # 5. Positive rollback test: valid /helper/extension-version.json + live ZIP matching OLD_SHA manifest succeeds
            res_rb_ok = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_rb_ok.returncode, 0, msg=f"stdout:\n{res_rb_ok.stdout}\nstderr:\n{res_rb_ok.stderr}")
            self.assertEqual(fe_link.resolve(), old_fe.resolve())

    def test_cross_catalog_18_to_16_rollback_and_threshold_boundary(self) -> None:
        """P1-203-10: verify >13 yt-dlp threshold boundary and 18->16 cross-catalog rollback safety."""
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            pins_skipped_flag = tmp / "pins-skipped.flag"

            def make_catalog_binary(sha: str, default_count: int) -> bytes:
                items = ",".join(f'{{"id":"p{i}"}}' for i in range(default_count))
                body = (
                    "#!/usr/bin/env bash\n"
                    'if [ "${1:-}" = "version" ]; then\n'
                    f'  echo "{sha}"\n'
                    "  exit 0\n"
                    "fi\n"
                    'if [ "${1:-}" = "catalog" ]; then\n'
                    f"  printf '{{\"code\":\"OK\",\"data\":{{\"platforms\":[{items}]}}}}\\n'\n"
                    "  exit 0\n"
                    "fi\n"
                    'if [ "${1:-}" = "runtime-pins" ]; then\n'
                    f'  if [ -f "{pins_skipped_flag}" ]; then\n'
                    '    printf \'{"verify_env":{"ok":true,"status":"skipped_all_disabled","checked_count":0,"ytdlp":{"status":"disabled","checked":false},"youtube_helper":{"status":"disabled","checked":false}}}\\n\'\n'
                    "  else\n"
                    '    printf \'{"verify_env":{"ok":true,"status":"verified","checked_count":2,"ytdlp":{"status":"verified","checked":true},"youtube_helper":{"status":"verified","checked":true}}}\\n\'\n'
                    "  fi\n"
                    "  exit 0\n"
                    "fi\n"
                    "exit 0\n"
                )
                return body.encode("utf-8")

            sb = self._setup_sandbox(
                tmp,
                extra_dropins={
                    "50-runtime.conf": "[Service]\nEnvironment=DOKITOOL_YTDLP_BINARY=/usr/local/bin/yt-dlp\n"
                },
            )
            releases_root = Path(sb["releases_root"])  # type: ignore[arg-type]
            old_bin = releases_root / OLD_SHA / "bin" / "dokitool"
            old_bytes = make_catalog_binary(OLD_SHA, 11)
            old_bin.write_bytes(old_bytes)
            old_bin.chmod(0o755)
            old_manifest_path = releases_root / OLD_SHA / "release-manifest.json"
            old_manifest = json.loads(old_manifest_path.read_text(encoding="utf-8"))
            old_manifest["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(old_bytes)
            old_manifest_path.write_text(json.dumps(old_manifest), encoding="utf-8")

            # Stage an active 18-platform release (NEW_SHA, 13 default + 5 optional)
            new_dir = releases_root / NEW_SHA
            new_bin = new_dir / "bin" / "dokitool"
            new_bin.parent.mkdir(parents=True, exist_ok=True)
            new_bytes = make_catalog_binary(NEW_SHA, 13)
            new_bin.write_bytes(new_bytes)
            new_bin.chmod(0o755)
            new_fe = new_dir / "frontend" / "dist"
            (new_fe / "assets").mkdir(parents=True, exist_ok=True)
            (new_fe / "index.html").write_text('<script src="/assets/new-chunk.js"></script>', encoding="utf-8")
            (new_fe / "assets" / "new-chunk.js").write_text("console.log('new');", encoding="utf-8")

            dropin_dir = Path(sb["dropin_dir"])  # type: ignore[arg-type]
            (dropin_dir / "a33-transport-exp.conf").write_text(
                f"[Service]\nExecStart=\nExecStart={new_bin} {ACTIVE_FLAGS}\n"
                "ExecReload=\nExecReload=/bin/kill -HUP $MAINPID\n",
                encoding="utf-8",
            )
            fe_link = Path(sb["frontend_symlink"])  # type: ignore[arg-type]
            fe_link.unlink()
            fe_link.symlink_to(new_fe)
            Path(sb["env"]["MOCK_RUNNING_PATH"]).write_text(str(new_bin) + "\n", encoding="utf-8")

            # Configure host release.conf with EXPECTED_PLATFORMS=18 (post-v0.1.17 production config)
            conf_path = Path(sb["env"]["DOKITOOL_RELEASE_CONF"])  # type: ignore[index]
            base_conf = re.sub(r"^EXPECTED_PLATFORMS=.*\n", "", conf_path.read_text(encoding="utf-8"), flags=re.M)
            conf_path.write_text(base_conf + "EXPECTED_PLATFORMS=18\nEXPECT_YOUTUBE_HELPER=0\n", encoding="utf-8")
            conf_path.chmod(0o644)

            # Use a test-local curl wrapper (never mutate class-level shared_bin/curl) with configurable MOCK_PLATFORM_COUNT
            orig_curl = Path(sb["env"]["DOKITOOL_CURL_BIN"]).read_text(encoding="utf-8")  # type: ignore[index]
            custom_curl = tmp / "custom-curl"
            dynamic_platforms = (
                '    cnt="${MOCK_PLATFORM_COUNT:-16}"\n'
                '    CNT="$cnt" python3 -c \'import json,os; n=int(os.environ["CNT"]); print(json.dumps({"code":"OK","data":{"platforms":[{"id":f"p{i}"} for i in range(n)]}}))\'\n'
            )
            custom_curl.write_text(
                re.sub(r"    printf '\{\"code\":\"OK\",\"data\":\{\"platforms\":.*?\n", dynamic_platforms, orig_curl),
                encoding="utf-8",
            )
            custom_curl.chmod(0o755)

            base_env = dict(sb["env"])  # type: ignore[arg-type]
            base_env["DOKITOOL_CURL_BIN"] = str(custom_curl)

            # 1a) Threshold boundary: EXPECTED_PLATFORMS=14 with 0 checked pins fails closed before stopping service
            pins_skipped_flag.write_text("1", encoding="utf-8")
            env_pins_14 = dict(base_env)
            env_pins_14["DOKITOOL_EXPECTED_PLATFORMS"] = "14"
            res_pins_14 = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=env_pins_14,
                capture_output=True,
                text=True,
                check=False,
            )
            pins_skipped_flag.unlink()
            self.assertNotEqual(res_pins_14.returncode, 0)
            self.assertIn("EXPECTED_PLATFORMS=14 expects yt-dlp platforms", res_pins_14.stderr)

            # 1b) Stage NEW_SHA catalog binary in artifacts for deploy.sh >13 check below
            artifacts_dir = Path(base_env["MOCK_ARTIFACTS_DIR"])
            art_bin_bytes = make_catalog_binary(NEW_SHA, 13)
            (artifacts_dir / "dokitool").write_bytes(art_bin_bytes)
            art_manifest_path = artifacts_dir / "release-manifest.json"
            art_manifest = json.loads(art_manifest_path.read_text(encoding="utf-8"))
            art_manifest["artifacts"]["dokitool"]["sha256"] = _sha256_bytes(art_bin_bytes)
            art_manifest["artifacts"]["dokitool"]["size_bytes"] = len(art_bin_bytes)
            art_manifest_path.write_text(json.dumps(art_manifest, indent=2), encoding="utf-8")

            # 2) Degraded 18->16 rollback (yt-dlp down: target only returns 11 platforms instead of 16) MUST fail closed with explicit stderr
            env_degraded = dict(base_env)
            env_degraded["MOCK_PLATFORM_COUNT"] = "11"
            res_degraded = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=env_degraded,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_degraded.returncode, 0)
            self.assertIn("Adjusted EXPECTED_PLATFORMS 18 -> 16", res_degraded.stderr)
            self.assertIn("public /api/platforms count 11 != expected 16", res_degraded.stderr)
            self.assertIn("triggering automatic recovery", res_degraded.stderr)
            self.assertEqual(fe_link.resolve(), new_fe.resolve())

            # 3) Healthy 18->16 rollback (target returns 16 platforms) MUST succeed without self-locking!
            env_ok = dict(base_env)
            env_ok["MOCK_PLATFORM_COUNT"] = "16"
            res_ok = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=env_ok,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_ok.returncode, 0, msg=f"stdout:\n{res_ok.stdout}\nstderr:\n{res_ok.stderr}")
            self.assertIn("Adjusted EXPECTED_PLATFORMS 18 -> 16", res_ok.stderr)
            self.assertEqual(fe_link.resolve(), (releases_root / OLD_SHA / "frontend" / "dist").resolve())

            # 4) Verify deploy.sh threshold >13: EXPECTED_PLATFORMS=13 with skipped_all_disabled deploys cleanly when /api/platforms returns 13
            pins_skipped_flag.write_text("1", encoding="utf-8")
            env_deploy_13 = dict(base_env)
            env_deploy_13["DOKITOOL_EXPECTED_PLATFORMS"] = "13"
            env_deploy_13["MOCK_PLATFORM_COUNT"] = "13"
            shutil.rmtree(new_dir)
            res_deploy_13 = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_deploy_13,
                capture_output=True,
                text=True,
                check=False,
            )
            pins_skipped_flag.unlink()
            self.assertEqual(res_deploy_13.returncode, 0, msg=f"stdout:\n{res_deploy_13.stdout}\nstderr:\n{res_deploy_13.stderr}")
            self.assertIn("offline runtime-pins preflight checked 0 components", res_deploy_13.stderr)

    def test_deploy_and_rollback_manifest_gated_static_entry_route_liveness(self) -> None:
        """Area D: deploy.sh and rollback.sh verify manifest-listed /batch/, /extension/, /monitor, /downloads/* routes and auto-rollback on broken route/chunk while staying compatible with legacy manifests."""
        with tempfile.TemporaryDirectory(prefix="dokitool-static-routes-") as td:
            tmp = Path(td)
            sb = self._setup_sandbox(tmp)
            artifacts_dir = Path(sb["env"]["MOCK_ARTIFACTS_DIR"])  # type: ignore[index]
            releases_root = Path(sb["releases_root"])  # type: ignore[arg-type]
            fe_link = Path(sb["frontend_symlink"])  # type: ignore[arg-type]

            # Build NEW_SHA frontend bundle containing /batch/, /en/batch/, /extension/, /en/extension/, /monitor (+ unique assets), /downloads/* + lazy chunks
            rich_files = {
                "index.html": b'<html><script src="/assets/main-new.js"></script></html>',
                "assets/main-new.js": b"console.log('main-new');\n",
                "assets/batch-chunk-new.js": b"console.log('batch-new');\n",
                "assets/ext-chunk-new.js": b"console.log('ext-new');\n",
                "assets/monitor-new.js": b"console.log('monitor-new');\n",
                "assets/monitor-new.css": b"body{margin:0}\n",
                "batch/index.html": b'<html><script src="/assets/main-new.js"></script><div data-batch-page-chunk="/assets/batch-chunk-new.js">batch-zh</div></html>\n',
                "en/batch/index.html": b'<html><div data-batch-page-chunk="/assets/batch-chunk-new.js">batch-en</div></html>\n',
                "extension/index.html": b'<html><script src="/assets/main-new.js"></script><div data-extension-guide-chunk="/assets/ext-chunk-new.js">ext-zh</div></html>\n',
                "en/extension/index.html": b'<html><div data-extension-guide-chunk="/assets/ext-chunk-new.js">ext-en</div></html>\n',
                "monitor.html": b'<html><link rel="stylesheet" href="/assets/monitor-new.css"><script type="module" src="/assets/monitor-new.js"></script></html>\n',
                "downloads/worker.js": b'const BUILD = "test-worker";\n',
                "downloads/bridge.html": b'<html><body id="dokitool-download-bridge"></body></html>\n',
            }
            tar_bytes, dist_hashes = _make_frontend_tar(rich_files)
            (artifacts_dir / "frontend-dist.tar.gz").write_bytes(tar_bytes)
            art_manifest_path = artifacts_dir / "release-manifest.json"
            art_manifest = json.loads(art_manifest_path.read_text(encoding="utf-8"))
            art_manifest["artifacts"]["frontend-dist.tar.gz"]["sha256"] = _sha256_bytes(tar_bytes)
            art_manifest["artifacts"]["frontend-dist.tar.gz"]["size_bytes"] = len(tar_bytes)
            art_manifest["frontend_dist_files"] = dist_hashes
            art_manifest_path.write_text(json.dumps(art_manifest, indent=2), encoding="utf-8")

            # 1) Fault injection: /batch/ returns 404 -> deploy.sh fails smoke and auto-rolls back to OLD_SHA!
            env_fail_batch = dict(sb["env"])  # type: ignore[arg-type]
            env_fail_batch["MOCK_FAIL_STATIC_ROUTE"] = "/batch/"
            res_fail = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_fail_batch,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_fail.returncode, 0)
            self.assertIn("/batch/", res_fail.stderr)
            self.assertEqual(fe_link.resolve(), (releases_root / OLD_SHA / "frontend" / "dist").resolve())

            # 2) Fault injection: /extension/ SHA-256 mismatch -> deploy.sh fails smoke and auto-rolls back!
            env_corrupt_ext = dict(sb["env"])  # type: ignore[arg-type]
            env_corrupt_ext["MOCK_CORRUPT_STATIC_ROUTE"] = "/extension/"
            res_corrupt = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_corrupt_ext,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_corrupt.returncode, 0)
            self.assertIn("/extension/ SHA-256 mismatch", res_corrupt.stderr)
            self.assertEqual(fe_link.resolve(), (releases_root / OLD_SHA / "frontend" / "dist").resolve())

            # 3) Fault injection: broken /batch/ lazy chunk 404 -> deploy.sh fails smoke and auto-rolls back!
            env_fail_chunk = dict(sb["env"])  # type: ignore[arg-type]
            env_fail_chunk["MOCK_FAIL_ASSET"] = "assets/batch-chunk-new.js"
            res_fail_chunk = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_fail_chunk,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_fail_chunk.returncode, 0)
            self.assertIn("assets/batch-chunk-new.js", res_fail_chunk.stderr)
            self.assertEqual(fe_link.resolve(), (releases_root / OLD_SHA / "frontend" / "dist").resolve())

            # 4) Fault injection: broken /monitor unique chunk 404 -> deploy.sh fails smoke and auto-rolls back!
            env_fail_mon_chunk = dict(sb["env"])  # type: ignore[arg-type]
            env_fail_mon_chunk["MOCK_FAIL_ASSET"] = "assets/monitor-new.js"
            res_fail_mon = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=env_fail_mon_chunk,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_fail_mon.returncode, 0)
            self.assertIn("assets/monitor-new.js", res_fail_mon.stderr)
            self.assertEqual(fe_link.resolve(), (releases_root / OLD_SHA / "frontend" / "dist").resolve())

            # 5) Healthy deploy with all static routes + lazy chunks + monitor assets -> succeeds!
            res_ok = subprocess.run(
                ["bash", str(DEPLOY_SCRIPT), "--release", "v0.1.0"],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_ok.returncode, 0, msg=f"stdout:\n{res_ok.stdout}\nstderr:\n{res_ok.stderr}")
            self.assertEqual(fe_link.resolve(), (releases_root / NEW_SHA / "frontend" / "dist").resolve())

            # 6) Non-legacy rollback target WITH frontend_dist_files (exercises rollback.sh static-route + monitor-asset liveness 100%)
            rich_prev_sha = "3" * 40
            prev_dir = releases_root / rich_prev_sha
            prev_bin = prev_dir / "bin" / "dokitool"
            prev_bin.parent.mkdir(parents=True, exist_ok=True)
            prev_bin_bytes = _make_fake_binary(rich_prev_sha)
            prev_bin.write_bytes(prev_bin_bytes)
            prev_bin.chmod(0o755)
            prev_fe = prev_dir / "frontend" / "dist"
            prev_files = {
                "index.html": b'<html><script src="/assets/main-prev.js"></script></html>',
                "assets/main-prev.js": b"console.log('main-prev');\n",
                "assets/batch-chunk-prev.js": b"console.log('batch-prev');\n",
                "assets/monitor-prev.js": b"console.log('monitor-prev');\n",
                "batch/index.html": b'<html><div data-batch-page-chunk="/assets/batch-chunk-prev.js">batch-prev</div></html>\n',
                "en/batch/index.html": b'<html><div>batch-prev-en</div></html>\n',
                "extension/index.html": b'<html><div>ext-prev</div></html>\n',
                "en/extension/index.html": b'<html><div>ext-prev-en</div></html>\n',
                "monitor.html": b'<html><script type="module" src="/assets/monitor-prev.js"></script></html>\n',
                "downloads/worker.js": b'const BUILD = "prev-worker";\n',
                "downloads/bridge.html": b'<html><body id="dokitool-download-bridge"></body></html>\n',
            }
            for rel, content in prev_files.items():
                dst = prev_fe / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(content)
            (prev_dir / "release-manifest.json").write_text(
                json.dumps(
                    {
                        "schema_version": "1.0",
                        "release_tag": "build-3333333",
                        "source_sha": rich_prev_sha,
                        "artifacts": {"dokitool": {"sha256": _sha256_bytes(prev_bin_bytes)}},
                        "frontend_dist_files": {k: _sha256_bytes(v) for k, v in prev_files.items()},
                    }
                ),
                encoding="utf-8",
            )

            # 6a) Rollback fault injection: /monitor unique asset 404 -> rollback.sh fails smoke & restores NEW_SHA!
            env_rb_fail_mon = dict(sb["env"])  # type: ignore[arg-type]
            env_rb_fail_mon["MOCK_FAIL_ASSET"] = "assets/monitor-prev.js"
            res_rb_fail = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), rich_prev_sha],
                env=env_rb_fail_mon,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_rb_fail.returncode, 0)
            self.assertIn("assets/monitor-prev.js", res_rb_fail.stderr)
            self.assertEqual(fe_link.resolve(), (releases_root / NEW_SHA / "frontend" / "dist").resolve())

            # 6b) Healthy non-legacy rollback -> verifies all static routes & monitor assets and switches cleanly!
            res_rb_rich = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), rich_prev_sha],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_rb_rich.returncode, 0, msg=f"stdout:\n{res_rb_rich.stdout}\nstderr:\n{res_rb_rich.stderr}")
            self.assertEqual(fe_link.resolve(), (releases_root / rich_prev_sha / "frontend" / "dist").resolve())

            # 7) Rollback to legacy OLD_SHA (whose manifest omits /batch/ and /extension/) stays 100% backward-compatible!
            res_rb = subprocess.run(
                ["bash", str(ROLLBACK_SCRIPT), OLD_SHA],
                env=sb["env"],  # type: ignore[arg-type]
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_rb.returncode, 0, msg=f"stdout:\n{res_rb.stdout}\nstderr:\n{res_rb.stderr}")
            self.assertEqual(fe_link.resolve(), (releases_root / OLD_SHA / "frontend" / "dist").resolve())


if __name__ == "__main__":
    unittest.main()
