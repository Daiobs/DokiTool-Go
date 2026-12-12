#!/usr/bin/env bash
# Verified Production Release Deployment Script (OpenSSH Ed25519 / SLSA v1)
# Usage:
#   ops/release/deploy.sh --release <tag> [--sha <40-char-commit-sha>] [--verify-mode <auto|openssh|slsa|both>]
#   ops/release/deploy.sh <vX.Y.Z | vX.Y.Z-rc.N | build-<7hex> | 40-char-commit-sha>
#
# Security & Operational Invariants:
# - Accepts ONLY an explicit SemVer/candidate release tag or exact 40-character lowercase hex SHA
#   (never branch names or floating 'latest').
# - Reads explicit paths, arguments, and URLs from /etc/dokitool/release.conf (0644, root-owned, no secrets)
#   with strict key allowlisting and zero credential handling.
# - Acquires an exclusive flock shared with ops/release/rollback.sh to prevent concurrent release operations.
# - Fail-closed drop-in precedence guard: refuses to deploy if any *.conf drop-in sorting lexicographically
#   after DROPIN_FILE defines ExecStart= (prevents silent shadowing by higher-numbered experimental drop-ins).
# - Production config inheritance: either strictly enforces EXEC_ARGS == active systemd ExecStart args,
#   or (when EXEC_ARGS=inherit) validates and inherits the active runtime flags & SIGHUP ExecReload verbatim.
# - Manifest-first cryptographic verification (OpenSSH Ed25519 offline / SLSA v1 online):
#   * In `auto` mode: once ALLOWED_SIGNERS_FILE contains >=1 active ssh-ed25519 key pinned to
#     namespaces="dokitool-release", enforces offline `ssh-keygen -Y verify` on release-manifest.json.sig
#     (fail-closed, never silently downgrades to SLSA); before key enrollment, verifies SLSA v1 via
#     `gh attestation verify` (--signer-workflow and --source-ref refs/heads/main).
#   * Supports explicit --verify-mode=openssh|slsa|both for transition dual-verification and GitHub Free
#     private repositories where Artifact Attestations are unavailable.
#   * Verifies release-manifest.json BEFORE trusting source_sha or artifact digests, enforces SHA-256 +
#     byte-size closure on all deployed artifacts, and audits all tar archive members (rejecting
#     symlinks/hardlinks/devices, absolute paths, and '..') BEFORE extraction.
# - Refuses to overwrite the currently active release SHA or any already-existing ${RELEASES_ROOT}/${TARGET_SHA}.
# - Preserves previous hashed frontend assets (/assets/*) across releases and never unregisters Service Workers.
# - Verifies post-switch ExecStart (binary path + inherited args), binary version/SHA-256, systemd active state,
#   local listener, public /api/platforms, public homepage + referenced assets/*, preserved previous chunk, and
#   /helper/extension-version.json + /helper/dokitool-chrome-extension.zip live delivery bytes (when declared in
#   manifest frontend_dist_files); automatically rolls back DROPIN_FILE and FRONTEND_SYMLINK on any failure.
# - Only prunes directories containing .method-b-release that are not referenced by any drop-in or FRONTEND_SYMLINK.

set -euo pipefail
umask 022

usage() {
  echo "Usage: $0 [--release <tag>] [--sha <40-char-commit-sha>] [--verify-mode <auto|openssh|slsa|both>] | <release-tag | 40-char-commit-sha>" >&2
  exit 2
}

is_valid_sha() {
  [[ "$1" =~ ^[0-9a-f]{40}$ ]]
}

is_valid_release_tag() {
  [[ "$1" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(rc|beta|alpha)\.[1-9][0-9]*)?$ ]] || \
  [[ "$1" =~ ^build-[0-9a-f]{7}$ ]]
}

CLI_RELEASE_TAG=""
CLI_SHA=""
CLI_VERIFY_MODE=""
POSITIONAL=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release)
      [ "$#" -ge 2 ] || usage
      CLI_RELEASE_TAG="$2"
      shift 2
      ;;
    --release=*)
      CLI_RELEASE_TAG="${1#--release=}"
      shift
      ;;
    --sha)
      [ "$#" -ge 2 ] || usage
      CLI_SHA="$2"
      shift 2
      ;;
    --sha=*)
      CLI_SHA="${1#--sha=}"
      shift
      ;;
    --verify-mode)
      [ "$#" -ge 2 ] || usage
      CLI_VERIFY_MODE="$2"
      shift 2
      ;;
    --verify-mode=*)
      CLI_VERIFY_MODE="${1#--verify-mode=}"
      shift
      ;;
    -h|--help)
      usage
      ;;
    -*)
      echo "Error: unknown option '$1'" >&2
      usage
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

if [ "${#POSITIONAL[@]}" -gt 1 ]; then
  usage
fi

if [ "${#POSITIONAL[@]}" -eq 1 ]; then
  ARG="${POSITIONAL[0]}"
  if is_valid_sha "$ARG"; then
    if [ -n "$CLI_SHA" ] && [ "$CLI_SHA" != "$ARG" ]; then
      echo "Error: conflicting SHA arguments ('$CLI_SHA' vs '$ARG')" >&2
      exit 2
    fi
    CLI_SHA="$ARG"
  elif is_valid_release_tag "$ARG"; then
    if [ -n "$CLI_RELEASE_TAG" ] && [ "$CLI_RELEASE_TAG" != "$ARG" ]; then
      echo "Error: conflicting release tag arguments ('$CLI_RELEASE_TAG' vs '$ARG')" >&2
      exit 2
    fi
    CLI_RELEASE_TAG="$ARG"
  else
    echo "Error: target argument must be an exact 40-char lowercase hex SHA or valid release tag vX.Y.Z[-rc.N] / build-<7hex> (got: '$ARG')" >&2
    exit 2
  fi
fi

if [ -z "$CLI_RELEASE_TAG" ] && [ -z "$CLI_SHA" ]; then
  usage
fi

if [ -n "$CLI_SHA" ] && ! is_valid_sha "$CLI_SHA"; then
  echo "Error: --sha must be an exact 40-character lowercase hexadecimal commit SHA (got: '$CLI_SHA')" >&2
  exit 2
fi

if [ -n "$CLI_RELEASE_TAG" ] && ! is_valid_release_tag "$CLI_RELEASE_TAG"; then
  echo "Error: --release must match vX.Y.Z, vX.Y.Z-(rc|beta|alpha).N, or build-<7hex> (got: '$CLI_RELEASE_TAG')" >&2
  exit 2
fi

REPO="${DOKITOOL_GITHUB_REPO:-Daiobs/DokiTool-Go}"
SIGNER_WORKFLOW="${DOKITOOL_SIGNER_WORKFLOW:-${REPO}/.github/workflows/release-build.yml}"
SOURCE_REF="${DOKITOOL_SOURCE_REF:-refs/heads/main}"

if [ -n "$CLI_RELEASE_TAG" ]; then
  RELEASE_TAG="$CLI_RELEASE_TAG"
elif [ -n "${DOKITOOL_RELEASE_TAG:-}" ]; then
  RELEASE_TAG="$DOKITOOL_RELEASE_TAG"
  if ! is_valid_release_tag "$RELEASE_TAG"; then
    echo "Error: DOKITOOL_RELEASE_TAG '${RELEASE_TAG}' is not a valid release tag" >&2
    exit 2
  fi
else
  RELEASE_TAG="build-${CLI_SHA:0:7}"
fi

RELEASE_CONF="${DOKITOOL_RELEASE_CONF:-/etc/dokitool/release.conf}"
SERVICE_NAME="${DOKITOOL_SERVICE_NAME:-dokitool-go.service}"
SYSTEMD_DROPIN_DIR="${DOKITOOL_SYSTEMD_DROPIN_DIR:-/etc/systemd/system/${SERVICE_NAME}.d}"

KEEP_RELEASES="${DOKITOOL_KEEP_RELEASES:-5}"
STOP_TIMEOUT_SEC="${DOKITOOL_STOP_TIMEOUT_SEC:-315}"
SMOKE_POLL_SLEEP="${DOKITOOL_SMOKE_POLL_SLEEP:-0.2}"
if ! [[ "$SMOKE_POLL_SLEEP" =~ ^(0\.[0-9]*[1-9][0-9]*|[1-4](\.[0-9]+)?|5(\.0+)?)$ ]]; then
  SMOKE_POLL_SLEEP="0.2"
fi

GH_BIN="${DOKITOOL_GH_BIN:-gh}"
SSH_KEYGEN_BIN="${DOKITOOL_SSH_KEYGEN_BIN:-ssh-keygen}"
SYSTEMCTL_BIN="${DOKITOOL_SYSTEMCTL_BIN:-systemctl}"
CURL_BIN="${DOKITOOL_CURL_BIN:-curl}"
PYTHON_BIN="${DOKITOOL_PYTHON_BIN:-python3}"

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/dokitool-deploy-stage.XXXXXXXX")"
# Keep the release lock through recovery. No signal may re-enter recovery.
SWITCH_ARMED=0
SWITCH_TMP=""
INSTALL_DIR=""
cleanup_stage() {
  local status=$? keep=0 recovery_output
  trap - EXIT
  trap '' INT TERM HUP PIPE
  set +e
  if [ "$SWITCH_ARMED" = 1 ]; then
    [ "$status" -ne 0 ] || status=1
    # Give recovery and its child commands a live reader even if the caller
    # disconnected. Deliver diagnostics only after the state checks finish.
    if recovery_output="$(restore_previous_release 2>&1)"; then
      printf '%s\n' "$recovery_output"
    else
      keep=1
      switch_error "$recovery_output"
      report_recovery_state
      switch_error "Error: recovery had partial failures; manual inspection required. Recovery material: $STAGE_DIR. Retaining $RELEASE_TARGET_DIR."
    fi
  fi
  if [ -n "${SWITCH_TMP:-}" ]; then
    rm -f "$SWITCH_TMP" "${DROPIN_FILE}.tmp.$$" "${DROPIN_FILE}.restore.$$"
  fi
  if [ -n "$INSTALL_DIR" ] && [ -d "$INSTALL_DIR" ]; then
    rm -rf "$INSTALL_DIR"
  fi
  if [ "$keep" = 0 ]; then
    rm -rf "$STAGE_DIR"
  fi
  flock -u 9 2>/dev/null || true
  exit "$status"
}
trap cleanup_stage EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Keep failed writes out of the parent's stdio buffers. Older Bash can
# otherwise flush them into the next command substitution (e.g. MainPID).
switch_error() {
  (printf '%s\n' "$*" >&2) || :
}

log() {
  (printf '[deploy %s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*") || :
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

atomic_symlink() {
  ln -sfn "$1" "$SWITCH_TMP" || return $?
  "$PYTHON_BIN" -c 'import os, sys; os.replace(sys.argv[1], sys.argv[2])' "$SWITCH_TMP" "$FRONTEND_SYMLINK"
}

# Static chunks only. Publish a complete copy without replacing an existing
# file or following a symlink, even when copying back into the live release.
merge_missing_files() {
  "$PYTHON_BIN" - "$1" "$2" <<'PY'
import filecmp
import os
from pathlib import Path
import shutil
import sys
import tempfile

src, dst = map(Path, sys.argv[1:])

def check_dir(path):
    if path.is_symlink() or not path.is_dir():
        raise SystemExit("Unsafe frontend asset directory")

def fail(error):
    raise error

try:
    src.lstat()
except FileNotFoundError:
    sys.exit(0)
check_dir(src.parent)
check_dir(src)
check_dir(dst.parent)
for folder, dirs, files in os.walk(src, onerror=fail):
    base = Path(folder)
    for name in dirs:
        check_dir(base / name)
    target_dir = dst / base.relative_to(src)
    target_dir.mkdir(exist_ok=True)
    check_dir(target_dir)
    for name in files:
        item = base / name
        target = target_dir / name
        if item.is_symlink() or not item.is_file() or target.is_symlink():
            raise SystemExit("Unsafe frontend asset file")
        if target.is_file():
            continue
        if name.endswith((".gz", ".br")):
            plain = target.with_suffix("")
            original = item.with_suffix("")
            if plain.is_symlink() or original.is_symlink():
                raise SystemExit("Unsafe frontend asset sidecar")
            if plain.exists() and (not original.is_file() or not filecmp.cmp(plain, original, shallow=False)):
                continue
        with tempfile.NamedTemporaryFile(dir=target_dir) as tmp:
            with item.open("rb") as handle:
                shutil.copyfileobj(handle, tmp)
            tmp.flush()
            os.fchmod(tmp.fileno(), 0o644)
            os.link(tmp.name, target)
PY
}


# ---------------------------------------------------------------------------
# Phase 0: Load & Validate /etc/dokitool/release.conf, Drop-in Order, and Active Service State
# ---------------------------------------------------------------------------
RELEASE_CONF_ENV="$RELEASE_CONF" "$PYTHON_BIN" - <<'PY'
import os
import re
import stat
import sys
from pathlib import Path

conf_path = Path(os.environ["RELEASE_CONF_ENV"])
if not conf_path.exists() or conf_path.is_symlink() or not conf_path.is_file():
    print(f"Error: release configuration file {conf_path} is missing or not a regular file", file=sys.stderr)
    sys.exit(1)

st = conf_path.stat()
mode = stat.S_IMODE(st.st_mode)
if mode != 0o644:
    print(f"Error: {conf_path} must have mode 0644 (got {oct(mode)})", file=sys.stderr)
    sys.exit(1)

euid = os.geteuid()
if st.st_uid not in (0, euid):
    print(f"Error: {conf_path} must be owned by root (uid 0), got uid {st.st_uid}", file=sys.stderr)
    sys.exit(1)

required_keys = {
    "RELEASES_ROOT",
    "FRONTEND_SYMLINK",
    "EXEC_ARGS",
    "LOCAL_API_URL",
    "PUBLIC_SITE_URL",
}
optional_keys = {
    "DROPIN_FILENAME",
    "BINARY_NAME",
    "EXPECTED_PLATFORMS",
    "MIN_PLATFORMS",
    "EXPECT_YOUTUBE_HELPER",
    "VERIFY_MODE",
    "ALLOWED_SIGNERS_FILE",
    "SIGNER_IDENTITY",
    "SIGNING_NAMESPACE",
}
allowed_keys = required_keys | optional_keys

found = {}
for lineno, raw_line in enumerate(conf_path.read_text(encoding="utf-8").splitlines(), start=1):
    line = raw_line.strip()
    if not line or line.startswith("#"):
        continue
    if "=" not in line:
        print(f"Error: invalid line {lineno} in {conf_path}", file=sys.stderr)
        sys.exit(1)
    k, v = line.split("=", 1)
    k = k.strip()
    v = v.strip()
    if k not in allowed_keys:
        print(f"Error: unsupported or disallowed key '{k}' in {conf_path}", file=sys.stderr)
        sys.exit(1)
    found[k] = v

missing = sorted(k for k in required_keys if not found.get(k))
if missing:
    print(f"Error: missing required keys in {conf_path}: {', '.join(missing)}", file=sys.stderr)
    sys.exit(1)

if "DROPIN_FILENAME" in found:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*\.conf", found["DROPIN_FILENAME"]):
        print(f"Error: invalid DROPIN_FILENAME '{found['DROPIN_FILENAME']}' in {conf_path}", file=sys.stderr)
        sys.exit(1)

if "BINARY_NAME" in found:
    if found["BINARY_NAME"] not in ("dokitool", "dokitool-go"):
        print(f"Error: invalid BINARY_NAME '{found['BINARY_NAME']}' in {conf_path} (allowed: dokitool, dokitool-go)", file=sys.stderr)
        sys.exit(1)

for int_key in ("EXPECTED_PLATFORMS", "MIN_PLATFORMS"):
    if int_key in found and found[int_key]:
        if not re.fullmatch(r"[1-9][0-9]*", found[int_key]):
            print(f"Error: {int_key} must be a positive integer in {conf_path}", file=sys.stderr)
            sys.exit(1)

if "EXPECT_YOUTUBE_HELPER" in found and found["EXPECT_YOUTUBE_HELPER"]:
    if found["EXPECT_YOUTUBE_HELPER"].lower() not in ("auto", "0", "1", "false", "true"):
        print(f"Error: EXPECT_YOUTUBE_HELPER must be auto, 0, 1, false, or true in {conf_path}", file=sys.stderr)
        sys.exit(1)

if "VERIFY_MODE" in found and found["VERIFY_MODE"]:
    if found["VERIFY_MODE"] not in ("auto", "openssh", "slsa", "both"):
        print(f"Error: invalid VERIFY_MODE '{found['VERIFY_MODE']}' in {conf_path} (allowed: auto, openssh, slsa, both)", file=sys.stderr)
        sys.exit(1)

if "ALLOWED_SIGNERS_FILE" in found and found["ALLOWED_SIGNERS_FILE"]:
    asf = found["ALLOWED_SIGNERS_FILE"]
    if not re.fullmatch(r"/[A-Za-z0-9._/@+-]+", asf) or ".." in asf.split("/"):
        print(f"Error: invalid ALLOWED_SIGNERS_FILE '{asf}' in {conf_path}", file=sys.stderr)
        sys.exit(1)

if "SIGNER_IDENTITY" in found and found["SIGNER_IDENTITY"]:
    if not re.fullmatch(r"[A-Za-z0-9._@+-]{1,128}", found["SIGNER_IDENTITY"]):
        print(f"Error: invalid SIGNER_IDENTITY '{found['SIGNER_IDENTITY']}' in {conf_path}", file=sys.stderr)
        sys.exit(1)

if "SIGNING_NAMESPACE" in found and found["SIGNING_NAMESPACE"]:
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", found["SIGNING_NAMESPACE"]):
        print(f"Error: invalid SIGNING_NAMESPACE '{found['SIGNING_NAMESPACE']}' in {conf_path}", file=sys.stderr)
        sys.exit(1)
PY

RELEASES_ROOT=""
FRONTEND_SYMLINK=""
EXEC_ARGS=""
LOCAL_API_URL=""
PUBLIC_SITE_URL=""
CONF_DROPIN_FILENAME=""
CONF_BINARY_NAME=""
CONF_EXPECTED_PLATFORMS=""
CONF_MIN_PLATFORMS=""
CONF_EXPECT_YOUTUBE_HELPER=""
CONF_VERIFY_MODE=""
CONF_ALLOWED_SIGNERS_FILE=""
CONF_SIGNER_IDENTITY=""
CONF_SIGNING_NAMESPACE=""
while IFS= read -r line || [ -n "$line" ]; do
  line="${line#"${line%%[![:space:]]*}"}"
  case "$line" in
    ""|\#*) continue ;;
  esac
  key="${line%%=*}"
  val="${line#*=}"
  key="${key%"${key##*[![:space:]]}"}"
  val="${val#"${val%%[![:space:]]*}"}"
  val="${val%"${val##*[![:space:]]}"}"
  case "$key" in
    RELEASES_ROOT) RELEASES_ROOT="$val" ;;
    FRONTEND_SYMLINK) FRONTEND_SYMLINK="$val" ;;
    EXEC_ARGS) EXEC_ARGS="$val" ;;
    LOCAL_API_URL) LOCAL_API_URL="$val" ;;
    PUBLIC_SITE_URL) PUBLIC_SITE_URL="$val" ;;
    DROPIN_FILENAME) CONF_DROPIN_FILENAME="$val" ;;
    BINARY_NAME) CONF_BINARY_NAME="$val" ;;
    EXPECTED_PLATFORMS) CONF_EXPECTED_PLATFORMS="$val" ;;
    MIN_PLATFORMS) CONF_MIN_PLATFORMS="$val" ;;
    EXPECT_YOUTUBE_HELPER) CONF_EXPECT_YOUTUBE_HELPER="$val" ;;
    VERIFY_MODE) CONF_VERIFY_MODE="$val" ;;
    ALLOWED_SIGNERS_FILE) CONF_ALLOWED_SIGNERS_FILE="$val" ;;
    SIGNER_IDENTITY) CONF_SIGNER_IDENTITY="$val" ;;
    SIGNING_NAMESPACE) CONF_SIGNING_NAMESPACE="$val" ;;
  esac
done < "$RELEASE_CONF"

VERIFY_MODE="${CLI_VERIFY_MODE:-${DOKITOOL_VERIFY_MODE:-${CONF_VERIFY_MODE:-auto}}}"
case "$VERIFY_MODE" in
  auto|openssh|slsa|both) ;;
  *)
    echo "Error: invalid VERIFY_MODE '${VERIFY_MODE}' (allowed: auto, openssh, slsa, both)" >&2
    exit 2
    ;;
esac

ALLOWED_SIGNERS_FILE="${DOKITOOL_ALLOWED_SIGNERS_FILE:-${CONF_ALLOWED_SIGNERS_FILE:-/etc/dokitool/allowed_signers}}"
SIGNER_IDENTITY="${DOKITOOL_SIGNER_IDENTITY:-${CONF_SIGNER_IDENTITY:-release@dokitool.com}}"
SIGNING_NAMESPACE="${DOKITOOL_SIGNING_NAMESPACE:-${CONF_SIGNING_NAMESPACE:-dokitool-release}}"
if [[ ! "$SIGNER_IDENTITY" =~ ^[A-Za-z0-9._@+-]{1,128}$ ]]; then
  echo "Error: invalid SIGNER_IDENTITY '${SIGNER_IDENTITY}'" >&2
  exit 2
fi
if [[ ! "$SIGNING_NAMESPACE" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
  echo "Error: invalid SIGNING_NAMESPACE '${SIGNING_NAMESPACE}'" >&2
  exit 2
fi

DROPIN_FILENAME="${DOKITOOL_DROPIN_FILENAME:-${CONF_DROPIN_FILENAME:-90-release-exec.conf}}"
if [[ ! "$DROPIN_FILENAME" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\.conf$ ]]; then
  echo "Error: invalid drop-in filename '${DROPIN_FILENAME}'" >&2
  exit 2
fi
DROPIN_FILE="${SYSTEMD_DROPIN_DIR}/${DROPIN_FILENAME}"

BINARY_NAME="${DOKITOOL_BINARY_NAME:-${CONF_BINARY_NAME:-dokitool-go}}"
if [ "$BINARY_NAME" != "dokitool" ] && [ "$BINARY_NAME" != "dokitool-go" ]; then
  echo "Error: invalid BINARY_NAME '${BINARY_NAME}' (allowed: dokitool, dokitool-go)" >&2
  exit 2
fi

# Compatibility minimum smoke floor (9 legacy core platforms); production runs 18 core platforms
# and should configure EXPECTED_PLATFORMS=18 (or DOKITOOL_EXPECTED_PLATFORMS=18) in release.conf.
MIN_PLATFORMS="${DOKITOOL_MIN_PLATFORMS:-${CONF_MIN_PLATFORMS:-9}}"
EXPECTED_PLATFORMS="${DOKITOOL_EXPECTED_PLATFORMS:-${CONF_EXPECTED_PLATFORMS:-}}"
EXPECT_YOUTUBE_HELPER_RAW="${DOKITOOL_EXPECT_YOUTUBE_HELPER:-${CONF_EXPECT_YOUTUBE_HELPER:-auto}}"
case "$EXPECT_YOUTUBE_HELPER_RAW" in
  1|true|TRUE|True)
    EXPECT_YOUTUBE_HELPER_MODE="1"
    EXPECT_YOUTUBE_HELPER="1"
    ;;
  0|false|FALSE|False)
    EXPECT_YOUTUBE_HELPER_MODE="0"
    EXPECT_YOUTUBE_HELPER="0"
    ;;
  auto|AUTO|Auto|"")
    EXPECT_YOUTUBE_HELPER_MODE="auto"
    EXPECT_YOUTUBE_HELPER="0"
    ;;
  *)
    echo "Error: invalid EXPECT_YOUTUBE_HELPER '${EXPECT_YOUTUBE_HELPER_RAW}' (allowed: auto, 0, 1, false, true)" >&2
    exit 2
    ;;
esac

LOCK_FILE="${DOKITOOL_LOCK_FILE:-${RELEASES_ROOT}/.release.lock}"
mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "Error: another deploy or rollback operation is already holding lock ${LOCK_FILE}" >&2
  exit 1
fi

# Fail-closed guard against higher-precedence ExecStart drop-ins silently shadowing or clearing DROPIN_FILE.
DROPIN_DIR_ENV="$SYSTEMD_DROPIN_DIR" TARGET_DROPIN_ENV="$DROPIN_FILENAME" "$PYTHON_BIN" - <<'PY'
import os
import re
import sys
from pathlib import Path

dropin_dir = Path(os.environ["DROPIN_DIR_ENV"])
target_name = os.environ["TARGET_DROPIN_ENV"]
if not dropin_dir.is_dir():
    sys.exit(0)

shadowing = []
for conf in sorted(dropin_dir.glob("*.conf"), key=lambda p: p.name.encode("utf-8")):
    if conf.name.encode("utf-8") <= target_name.encode("utf-8"):
        continue
    try:
        lines = conf.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError as exc:
        print(
            f"Error: unable to inspect higher-precedence systemd drop-in '{conf.name}': {exc}",
            file=sys.stderr,
        )
        sys.exit(1)
    in_service = False
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue
        if line.startswith("[") and line.endswith("]"):
            in_service = line.lower() == "[service]"
            continue
        if in_service and re.match(r"^ExecStart\s*=", line):
            shadowing.append(conf.name)
            break

if shadowing:
    joined = ", ".join(shadowing)
    print(
        f"Error: higher-precedence systemd drop-in(s) define or clear ExecStart= and would silently shadow "
        f"'{target_name}': {joined}. Update DROPIN_FILENAME (e.g. zz-release-exec.conf) or retire "
        f"the conflicting ExecStart drop-in(s) before deploying.",
        file=sys.stderr,
    )
    sys.exit(1)
PY

RAW_EXEC_START="$("$SYSTEMCTL_BIN" show -p ExecStart "$SERVICE_NAME" 2>/dev/null || true)"
if [ -z "$RAW_EXEC_START" ]; then
  echo "Error: unable to read ExecStart from systemctl show -p ExecStart ${SERVICE_NAME}" >&2
  exit 1
fi
RAW_EXEC_RELOAD="$("$SYSTEMCTL_BIN" show -p ExecReload "$SERVICE_NAME" 2>/dev/null || true)"

ACTIVE_INFO="$(
  RAW_EXEC_ENV="$RAW_EXEC_START" \
  RAW_RELOAD_ENV="$RAW_EXEC_RELOAD" \
  EXPECTED_ARGS_ENV="$EXEC_ARGS" \
  CONF_PATH_ENV="$RELEASE_CONF" \
  "$PYTHON_BIN" - <<'PY'
import os
import re
import sys

raw = os.environ["RAW_EXEC_ENV"].strip()
raw_reload = os.environ["RAW_RELOAD_ENV"].strip()
expected_args = os.environ["EXPECTED_ARGS_ENV"].strip()
conf_path = os.environ["CONF_PATH_ENV"]

m = re.search(r"argv\[\]=([^\s;]+)(?:\s+([^;]*?))?\s*;", raw)
if m:
    exec_path = m.group(1).strip()
    exec_args = (m.group(2) or "").strip()
else:
    val = raw
    if val.startswith("ExecStart="):
        val = val[len("ExecStart="):].strip()
    parts = val.split(None, 1)
    exec_path = parts[0] if parts else ""
    exec_args = parts[1].strip() if len(parts) > 1 else ""

if not exec_path:
    print(f"Error: could not parse active binary path from systemctl ExecStart: {raw}", file=sys.stderr)
    sys.exit(1)

if expected_args == "inherit":
    if not (exec_args == "serve" or exec_args.startswith("serve ")):
        print(
            f"Error: EXEC_ARGS=inherit requires active ExecStart arguments to start with 'serve' (got: '{exec_args}')",
            file=sys.stderr,
        )
        sys.exit(1)
    if not re.fullmatch(r"[A-Za-z0-9_.:/=,@+\[\] -]+", exec_args):
        print(f"Error: refusing to inherit disallowed characters in active ExecStart arguments: {exec_args!r}", file=sys.stderr)
        sys.exit(1)
    effective_args = exec_args
else:
    if exec_args != expected_args:
        print(f"Error: active systemd ExecStart arguments do not match EXEC_ARGS in {conf_path}:", file=sys.stderr)
        print(f"  - active (systemctl): {exec_args}", file=sys.stderr)
        print(f"  + release.conf:       {expected_args}", file=sys.stderr)
        print("Hint: update EXEC_ARGS in release.conf (or set EXEC_ARGS=inherit) so active flags are preserved.", file=sys.stderr)
        sys.exit(1)
    effective_args = expected_args

preserve_sighup = "1" if ("-HUP" in raw_reload or "SIGHUP" in raw_reload) else "0"
print(exec_path)
print(effective_args)
print(preserve_sighup)
PY
)"
ACTIVE_EXEC_PATH="$(printf '%s\n' "$ACTIVE_INFO" | sed -n '1p')"
EFFECTIVE_EXEC_ARGS="$(printf '%s\n' "$ACTIVE_INFO" | sed -n '2p')"
PRESERVE_SIGHUP_RELOAD="$(printf '%s\n' "$ACTIVE_INFO" | sed -n '3p')"

if [ "$EXEC_ARGS" = "inherit" ]; then
  log "Inherited active ExecStart flags from ${SERVICE_NAME}: ${EFFECTIVE_EXEC_ARGS}"
fi

# ---------------------------------------------------------------------------
# Phase 1: Resolve Verification Trust Anchor, Download & Verify Manifest First
# ---------------------------------------------------------------------------
EFFECTIVE_VERIFY_MODE="$(
  VERIFY_MODE_ENV="$VERIFY_MODE" \
  ALLOWED_SIGNERS_ENV="$ALLOWED_SIGNERS_FILE" \
  SIGNER_IDENTITY_ENV="$SIGNER_IDENTITY" \
  SIGNING_NAMESPACE_ENV="$SIGNING_NAMESPACE" \
  "$PYTHON_BIN" - <<'PY'
import os
import re
import stat
import sys
from pathlib import Path

mode = os.environ["VERIFY_MODE_ENV"]
signers_path = Path(os.environ["ALLOWED_SIGNERS_ENV"])
principal = os.environ["SIGNER_IDENTITY_ENV"]
namespace = os.environ["SIGNING_NAMESPACE_ENV"]

if mode == "slsa":
    print("slsa")
    sys.exit(0)

if signers_path.is_symlink():
    print(f"Error: allowed_signers path {signers_path} must not be a symlink", file=sys.stderr)
    sys.exit(1)

active_keys = []
if signers_path.exists():
    if not signers_path.is_file():
        print(f"Error: allowed_signers path {signers_path} must be a regular file", file=sys.stderr)
        sys.exit(1)
    st = signers_path.stat()
    fmode = stat.S_IMODE(st.st_mode)
    if (fmode & (stat.S_IWGRP | stat.S_IWOTH)) != 0:
        print(
            f"Error: allowed_signers file {signers_path} must not be group/world-writable (mode={oct(fmode)})",
            file=sys.stderr,
        )
        sys.exit(1)
    if st.st_uid not in (0, os.geteuid()):
        print(
            f"Error: allowed_signers file {signers_path} must be owned by root or current user (uid={st.st_uid})",
            file=sys.stderr,
        )
        sys.exit(1)
    try:
        raw_text = signers_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        print(f"Error: unable to read allowed_signers file {signers_path}: {exc}", file=sys.stderr)
        sys.exit(1)
    if re.search(r"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----", raw_text):
        print(f"Error: private key material detected inside {signers_path}", file=sys.stderr)
        sys.exit(1)
    for lineno, raw_line in enumerate(raw_text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        tokens = line.split()
        if len(tokens) < 4:
            print(f"Error: {signers_path}:{lineno}: invalid allowed_signers entry", file=sys.stderr)
            sys.exit(1)
        entry_principal = tokens[0]
        if not re.fullmatch(r"[A-Za-z0-9._@+-]{1,128}", entry_principal):
            print(f"Error: {signers_path}:{lineno}: invalid principal {entry_principal!r}", file=sys.stderr)
            sys.exit(1)
        key_idx = None
        for idx in range(1, len(tokens)):
            if tokens[idx].startswith(("ssh-", "sk-ssh-", "ecdsa-")):
                key_idx = idx
                break
        if key_idx is None or key_idx + 1 >= len(tokens):
            print(f"Error: {signers_path}:{lineno}: missing SSH public key", file=sys.stderr)
            sys.exit(1)
        if tokens[key_idx] != "ssh-ed25519":
            print(
                f"Error: {signers_path}:{lineno}: only ssh-ed25519 keys are permitted (got {tokens[key_idx]!r})",
                file=sys.stderr,
            )
            sys.exit(1)
        options_str = " ".join(tokens[1:key_idx])
        ns_match = re.search(r'(?:^|[,\s])namespaces="([^"]+)"', options_str)
        if not ns_match:
            print(f"Error: {signers_path}:{lineno}: key entry must pin namespaces=\"{namespace}\"", file=sys.stderr)
            sys.exit(1)
        pinned = [item.strip() for item in ns_match.group(1).split(",") if item.strip()]
        if namespace not in pinned:
            print(
                f"Error: {signers_path}:{lineno}: pinned namespaces {pinned!r} do not include {namespace!r}",
                file=sys.stderr,
            )
            sys.exit(1)
        if not re.fullmatch(r"[A-Za-z0-9+/=]{40,256}", tokens[key_idx + 1]):
            print(f"Error: {signers_path}:{lineno}: malformed Ed25519 public key body", file=sys.stderr)
            sys.exit(1)
        active_keys.append(entry_principal)

if mode == "auto":
    if active_keys:
        if principal not in active_keys:
            print(f"Error: signer principal '{principal}' not found in {signers_path}", file=sys.stderr)
            sys.exit(1)
        print("openssh")
    else:
        print("slsa")
    sys.exit(0)

# mode in ("openssh", "both")
if not active_keys:
    print(
        f"Error: VERIFY_MODE={mode} requires at least one active ssh-ed25519 key in {signers_path}",
        file=sys.stderr,
    )
    sys.exit(1)
if principal not in active_keys:
    print(f"Error: signer principal '{principal}' not found in {signers_path}", file=sys.stderr)
    sys.exit(1)
print(mode)
PY
)"

log "Downloading release-manifest.json for release '${RELEASE_TAG}' from ${REPO} (verify_mode=${EFFECTIVE_VERIFY_MODE})..."
if [ -n "${DOKITOOL_LOCAL_ARTIFACT_DIR:-}" ]; then
  cp "${DOKITOOL_LOCAL_ARTIFACT_DIR}/release-manifest.json" "${STAGE_DIR}/release-manifest.json"
  if [ "$EFFECTIVE_VERIFY_MODE" = "openssh" ] || [ "$EFFECTIVE_VERIFY_MODE" = "both" ]; then
    if [ ! -s "${DOKITOOL_LOCAL_ARTIFACT_DIR}/release-manifest.json.sig" ]; then
      echo "Error: missing or empty local release signature '${DOKITOOL_LOCAL_ARTIFACT_DIR}/release-manifest.json.sig' required for verify_mode=${EFFECTIVE_VERIFY_MODE}" >&2
      exit 1
    fi
    cp "${DOKITOOL_LOCAL_ARTIFACT_DIR}/release-manifest.json.sig" "${STAGE_DIR}/release-manifest.json.sig"
  fi
else
  if [ "$EFFECTIVE_VERIFY_MODE" = "openssh" ] || [ "$EFFECTIVE_VERIFY_MODE" = "both" ]; then
    "$GH_BIN" release download "$RELEASE_TAG" \
      --repo "$REPO" \
      --dir "$STAGE_DIR" \
      --pattern "release-manifest.json" \
      --pattern "release-manifest.json.sig"
  else
    "$GH_BIN" release download "$RELEASE_TAG" \
      --repo "$REPO" \
      --dir "$STAGE_DIR" \
      --pattern "release-manifest.json"
  fi
fi

if [ ! -s "${STAGE_DIR}/release-manifest.json" ]; then
  echo "Error: missing or empty release asset 'release-manifest.json'" >&2
  exit 1
fi

if [ "$EFFECTIVE_VERIFY_MODE" = "openssh" ] || [ "$EFFECTIVE_VERIFY_MODE" = "both" ]; then
  if [ ! -s "${STAGE_DIR}/release-manifest.json.sig" ]; then
    echo "Error: missing or empty release asset 'release-manifest.json.sig' required for verify_mode=${EFFECTIVE_VERIFY_MODE}" >&2
    exit 1
  fi
  log "Verifying release-manifest.json OpenSSH Ed25519 signature (principal=${SIGNER_IDENTITY}, namespace=${SIGNING_NAMESPACE})..."
  "$SSH_KEYGEN_BIN" -Y verify \
    -f "$ALLOWED_SIGNERS_FILE" \
    -I "$SIGNER_IDENTITY" \
    -n "$SIGNING_NAMESPACE" \
    -s "${STAGE_DIR}/release-manifest.json.sig" \
    < "${STAGE_DIR}/release-manifest.json" >/dev/null
fi

if [ "$EFFECTIVE_VERIFY_MODE" = "slsa" ] || [ "$EFFECTIVE_VERIFY_MODE" = "both" ]; then
  log "Verifying release-manifest.json SLSA v1 provenance (--signer-workflow ${SIGNER_WORKFLOW} --source-ref ${SOURCE_REF})..."
  "$GH_BIN" attestation verify "${STAGE_DIR}/release-manifest.json" \
    --repo "$REPO" \
    --signer-workflow "$SIGNER_WORKFLOW" \
    --source-ref "$SOURCE_REF" >/dev/null
fi

TARGET_SHA="$(
  STAGE_DIR_ENV="$STAGE_DIR" \
  RELEASE_TAG_ENV="$RELEASE_TAG" \
  CLI_SHA_ENV="$CLI_SHA" \
  "$PYTHON_BIN" - <<'PY'
import json
import os
import re
import sys
from pathlib import Path

manifest = json.loads((Path(os.environ["STAGE_DIR_ENV"]) / "release-manifest.json").read_text(encoding="utf-8"))
source_sha = str(manifest.get("source_sha") or "").strip()
manifest_tag = str(manifest.get("release_tag") or "").strip()
expected_tag = os.environ["RELEASE_TAG_ENV"]
cli_sha = os.environ["CLI_SHA_ENV"].strip()

if not re.fullmatch(r"[0-9a-f]{40}", source_sha):
    print(f"Error: manifest source_sha is invalid: {source_sha!r}", file=sys.stderr)
    sys.exit(1)
if manifest_tag != expected_tag:
    print(f"Error: manifest release_tag ({manifest_tag!r}) != expected release_tag ({expected_tag!r})", file=sys.stderr)
    sys.exit(1)
if cli_sha and source_sha != cli_sha:
    print(f"Error: manifest source_sha ({source_sha}) != requested SHA ({cli_sha})", file=sys.stderr)
    sys.exit(1)
print(source_sha)
PY
)"

RELEASE_TARGET_DIR="${RELEASES_ROOT}/${TARGET_SHA}"
BACKEND_BIN_DIR="${RELEASE_TARGET_DIR}/bin"
BACKEND_BIN_PATH="${BACKEND_BIN_DIR}/${BINARY_NAME}"
FRONTEND_TARGET_DIR="${RELEASE_TARGET_DIR}/frontend/dist"

PREV_FRONTEND_LINK=""
PREV_FRONTEND_TARGET=""
if [ -L "$FRONTEND_SYMLINK" ]; then
  PREV_FRONTEND_LINK="$(readlink "$FRONTEND_SYMLINK")"
  PREV_FRONTEND_TARGET="$(cd -P -- "$FRONTEND_SYMLINK" && pwd -P)"
elif [ -e "$FRONTEND_SYMLINK" ]; then
  echo "Error: refusing to replace a non-symlink frontend entry." >&2
  exit 1
fi

if [ "$ACTIVE_EXEC_PATH" = "$BACKEND_BIN_PATH" ] || \
   [[ "$ACTIVE_EXEC_PATH" == "${RELEASE_TARGET_DIR}/"* ]] || \
   [ "$PREV_FRONTEND_TARGET" = "$FRONTEND_TARGET_DIR" ]; then
  echo "Error: target SHA ${TARGET_SHA} (${RELEASE_TAG}) is already the currently active release; refusing to overwrite active release directory" >&2
  exit 1
fi

if [ -e "$RELEASE_TARGET_DIR" ] || [ -L "$RELEASE_TARGET_DIR" ]; then
  echo "Error: target release directory ${RELEASE_TARGET_DIR} already exists; refusing to overwrite existing release directory (use ops/release/rollback.sh ${TARGET_SHA} instead)" >&2
  exit 1
fi

log "Downloading release binaries and frontend archive for '${RELEASE_TAG}' (${TARGET_SHA})..."
if [ -n "${DOKITOOL_LOCAL_ARTIFACT_DIR:-}" ]; then
  for asset in dokitool shanghai-resolver frontend-dist.tar.gz; do
    cp "${DOKITOOL_LOCAL_ARTIFACT_DIR}/${asset}" "${STAGE_DIR}/${asset}"
  done
else
  "$GH_BIN" release download "$RELEASE_TAG" \
    --repo "$REPO" \
    --dir "$STAGE_DIR" \
    --pattern "dokitool" \
    --pattern "shanghai-resolver" \
    --pattern "frontend-dist.tar.gz"
fi

for asset in dokitool shanghai-resolver frontend-dist.tar.gz; do
  if [ ! -s "${STAGE_DIR}/${asset}" ]; then
    echo "Error: missing or empty release asset '${asset}'" >&2
    exit 1
  fi
done

# ---------------------------------------------------------------------------
# Phase 2: Gate 1 — Verify Remaining Artifacts (SLSA v1 when enabled; OpenSSH relies on Manifest-first SHA-256 closure)
# ---------------------------------------------------------------------------
if [ "$EFFECTIVE_VERIFY_MODE" = "slsa" ] || [ "$EFFECTIVE_VERIFY_MODE" = "both" ]; then
  log "Verifying GitHub build provenance attestations for release artifacts..."
  for asset in dokitool shanghai-resolver frontend-dist.tar.gz; do
    "$GH_BIN" attestation verify "${STAGE_DIR}/${asset}" \
      --repo "$REPO" \
      --signer-workflow "$SIGNER_WORKFLOW" \
      --source-ref "$SOURCE_REF" >/dev/null
  done
  log "All 4 deployed release artifacts passed gh attestation verify."
else
  log "OpenSSH Ed25519 Manifest-first signature verified; enforcing Phase 3 SHA-256 and byte-size closure on all artifacts."
fi

# ---------------------------------------------------------------------------
# Phase 3: Gate 2 — Verify Manifest & Artifact SHA-256, Inspect Archive Members, Then Extract
# ---------------------------------------------------------------------------
log "Verifying release-manifest.json, artifact SHA-256 digests, and archive member safety before extraction..."
STAGE_DIR_ENV="$STAGE_DIR" TARGET_SHA_ENV="$TARGET_SHA" RELEASE_TAG_ENV="$RELEASE_TAG" "$PYTHON_BIN" - <<'PY'
import hashlib
import json
import os
import sys
import tarfile
from pathlib import Path

stage = Path(os.environ["STAGE_DIR_ENV"])
target_sha = os.environ["TARGET_SHA_ENV"]
release_tag = os.environ["RELEASE_TAG_ENV"]
manifest = json.loads((stage / "release-manifest.json").read_text(encoding="utf-8"))

if manifest.get("source_sha") != target_sha:
    print(f"Error: manifest source_sha ({manifest.get('source_sha')}) != target SHA ({target_sha})", file=sys.stderr)
    sys.exit(1)

if manifest.get("release_tag") != release_tag:
    print(f"Error: manifest release_tag ({manifest.get('release_tag')}) != expected release_tag ({release_tag})", file=sys.stderr)
    sys.exit(1)

def sha256_path(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()

artifacts = manifest.get("artifacts", {})
for name in ("dokitool", "shanghai-resolver", "frontend-dist.tar.gz"):
    info = artifacts.get(name)
    if not isinstance(info, dict):
        print(f"Error: manifest missing artifact entry for '{name}'", file=sys.stderr)
        sys.exit(1)
    fpath = stage / name
    actual_sha = sha256_path(fpath)
    expected_sha = info.get("sha256", "")
    if actual_sha != expected_sha:
        print(f"Error: SHA-256 mismatch for {name}: got {actual_sha}, want {expected_sha}", file=sys.stderr)
        sys.exit(1)
    expected_size = info.get("size_bytes")
    if not isinstance(expected_size, int) or expected_size <= 0:
        print(f"Error: manifest missing valid positive size_bytes for '{name}'", file=sys.stderr)
        sys.exit(1)
    if fpath.stat().st_size != expected_size:
        print(f"Error: size mismatch for {name}: got {fpath.stat().st_size}, want {expected_size}", file=sys.stderr)
        sys.exit(1)

tar_path = stage / "frontend-dist.tar.gz"
with tarfile.open(tar_path, "r:gz") as tf:
    members = tf.getmembers()
    if not members:
        print("Error: frontend-dist.tar.gz is empty", file=sys.stderr)
        sys.exit(1)
    for m in members:
        name = m.name
        if not name:
            print("Error: archive contains member with empty name", file=sys.stderr)
            sys.exit(1)
        if name.startswith("/") or name.startswith("\\"):
            print(f"Error: archive member '{name}' uses an absolute path", file=sys.stderr)
            sys.exit(1)
        parts = name.replace("\\", "/").split("/")
        if ".." in parts:
            print(f"Error: archive member '{name}' contains '..' path traversal", file=sys.stderr)
            sys.exit(1)
        if m.issym() or m.islnk() or m.ischr() or m.isblk() or m.isfifo() or not (m.isreg() or m.isdir()):
            print(f"Error: archive member '{name}' is not a regular file or directory (symlink/hardlink/device rejected)", file=sys.stderr)
            sys.exit(1)
PY

mkdir -p "${STAGE_DIR}/frontend-extracted"
tar -xzf "${STAGE_DIR}/frontend-dist.tar.gz" \
  --no-same-owner \
  --no-same-permissions \
  -C "${STAGE_DIR}/frontend-extracted"

STAGE_DIR_ENV="$STAGE_DIR" "$PYTHON_BIN" - <<'PY'
import hashlib
import json
import os
import sys
from pathlib import Path

stage = Path(os.environ["STAGE_DIR_ENV"])
manifest = json.loads((stage / "release-manifest.json").read_text(encoding="utf-8"))

def sha256_path(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()

dist_root = stage / "frontend-extracted"
manifest_dist = manifest.get("frontend_dist_files", {})
if not isinstance(manifest_dist, dict) or not manifest_dist:
    print("Error: manifest frontend_dist_files is empty or invalid", file=sys.stderr)
    sys.exit(1)

actual_dist = {}
for fpath in sorted(dist_root.rglob("*")):
    if fpath.is_symlink():
        print(f"Error: extracted frontend/dist contains unexpected symlink {fpath}", file=sys.stderr)
        sys.exit(1)
    if fpath.is_file():
        rel = fpath.relative_to(dist_root).as_posix()
        actual_dist[rel] = sha256_path(fpath)

if actual_dist != manifest_dist:
    print("Error: extracted frontend/dist files do not match release-manifest.json", file=sys.stderr)
    sys.exit(1)
PY

EXPECTED_DOKITOOL_SHA256="$(sha256_file "${STAGE_DIR}/dokitool")"
log "Manifest, archive member safety, and per-file SHA-256 verification passed (dokitool=${EXPECTED_DOKITOOL_SHA256})."

# ---------------------------------------------------------------------------
# Phase 3.5: Allowlist-Only Offline Runtime-Pins Preflight & Helper Auto-Detect
# ---------------------------------------------------------------------------
# Security boundary: NEVER `source` or read arbitrary Environment/EnvironmentFile
# entries (which may contain DOKITOOL_OWNER_TOKEN, API keys, or authenticated
# proxy URLs). Only inspect the 10 explicit non-sensitive runtime-pin keys from
# the main systemd unit (base layer) and static drop-ins, and pass ONLY those
# keys to `dokitool runtime-pins --verify-env` without echoing any values.
chmod 0755 "${STAGE_DIR}/dokitool"
YT_HELPER_SIGNAL1="$(
  DROPIN_DIR_ENV="$SYSTEMD_DROPIN_DIR" \
  SERVICE_NAME_ENV="$SERVICE_NAME" \
  BIN_PATH_ENV="${STAGE_DIR}/dokitool" \
  EXPECT_YOUTUBE_HELPER_MODE_ENV="$EXPECT_YOUTUBE_HELPER_MODE" \
  EXPECTED_PLATFORMS_ENV="$EXPECTED_PLATFORMS" \
  "$PYTHON_BIN" - <<'PY'
import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

ALLOWED_KEYS = frozenset({
    "DOKITOOL_YTDLP_BINARY",
    "DOKITOOL_YTDLP_PYTHON",
    "DOKITOOL_YTDLP_X_ENABLED",
    "DOKITOOL_YTDLP_YOUTUBE_ENABLED",
    "DOKITOOL_YTDLP_INSTAGRAM_ENABLED",
    "DOKITOOL_YTDLP_GENERIC_ENABLED",
    "DOKITOOL_YTDLP_SITES",
    "DOKITOOL_YOUTUBE_HELPER",
    "DOKITOOL_DENO_BINARY",
    "DOKITOOL_EJS_DIR",
})

def strip_outer_quotes(val: str) -> str:
    if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
        return val[1:-1]
    return val

def join_systemd_continuations(raw_lines: list[str]) -> list[str]:
    joined: list[str] = []
    buf = ""
    for raw in raw_lines:
        stripped = raw.strip()
        if not buf and (not stripped or stripped.startswith("#") or stripped.startswith(";")):
            continue
        if buf and (stripped.startswith("#") or stripped.startswith(";")):
            continue
        if raw.rstrip("\r").endswith("\\"):
            chunk = raw.rstrip("\r")[:-1]
            buf = f"{buf}{chunk}" if buf else chunk
        else:
            joined.append(f"{buf}{raw}" if buf else raw)
            buf = ""
    if buf:
        joined.append(buf)
    return joined

def accept_pair(filtered: dict[str, str], key: str, val: str) -> None:
    if key not in ALLOWED_KEYS:
        return
    if "\x00" in val or "\r" in val or "\n" in val:
        return
    filtered[key] = val

def read_env_file_allowlisted(raw_path: str, filtered: dict[str, str]) -> None:
    spec = strip_outer_quotes(raw_path.strip())
    if not spec:
        return
    optional = spec.startswith("-")
    if optional:
        spec = strip_outer_quotes(spec[1:].strip())
    if not spec:
        return
    p = Path(spec)
    if p.is_symlink() or not p.is_file():
        if not optional:
            print(
                "[deploy] Warning: mandatory EnvironmentFile entry could not be read during allowlisted preflight (missing, unreadable, or symlink).",
                file=sys.stderr,
            )
        return
    try:
        raw_lines = p.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        if not optional:
            print(
                "[deploy] Warning: mandatory EnvironmentFile entry failed to open during allowlisted preflight.",
                file=sys.stderr,
            )
        return
    for raw in join_systemd_continuations(raw_lines):
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue
        if line.startswith("export "):
            line = line[len("export "):].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        if k not in ALLOWED_KEYS:
            continue
        accept_pair(filtered, k, strip_outer_quotes(v.strip()))

dropin_dir = Path(os.environ["DROPIN_DIR_ENV"])
service_name = os.environ.get("SERVICE_NAME_ENV", "").strip()
unit_files: list[Path] = []
if service_name and "/" not in service_name and "\\" not in service_name and service_name not in (".", ".."):
    if dropin_dir.name == f"{service_name}.d":
        base_unit = dropin_dir.parent / service_name
        if not base_unit.is_symlink() and base_unit.is_file():
            unit_files.append(base_unit)
        elif str(dropin_dir.parent) == "/etc/systemd/system":
            for vendor_dir in (Path("/lib/systemd/system"), Path("/usr/lib/systemd/system")):
                vendor_unit = vendor_dir / service_name
                if not vendor_unit.is_symlink() and vendor_unit.is_file():
                    unit_files.append(vendor_unit)
                    break
if dropin_dir.is_dir():
    for conf in sorted(dropin_dir.glob("*.conf"), key=lambda p: p.name.encode("utf-8")):
        if not conf.is_symlink() and conf.is_file():
            unit_files.append(conf)

inline_filtered: dict[str, str] = {}
file_filtered: dict[str, str] = {}
unset_keys: set[str] = set()
for conf in unit_files:
    try:
        raw_lines = conf.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        continue
    in_service = False
    for raw in join_systemd_continuations(raw_lines):
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue
        if line.startswith("[") and line.endswith("]"):
            in_service = line.lower() == "[service]"
            continue
        if not in_service:
            continue
        m_env = re.match(r"^Environment\s*=\s*(.*)$", line)
        if m_env:
            rhs = m_env.group(1).strip()
            if not rhs:
                inline_filtered.clear()
                continue
            try:
                tokens = shlex.split(rhs, comments=False, posix=True)
            except ValueError:
                tokens = [rhs]
            for tok in tokens:
                if "=" not in tok:
                    continue
                k, v = tok.split("=", 1)
                accept_pair(inline_filtered, k.strip(), v)
            continue
        m_ef = re.match(r"^EnvironmentFile\s*=\s*(.*)$", line)
        if m_ef:
            rhs = m_ef.group(1).strip()
            if not rhs:
                file_filtered.clear()
                continue
            read_env_file_allowlisted(rhs, file_filtered)
            continue
        m_unset = re.match(r"^UnsetEnvironment\s*=\s*(.*)$", line)
        if m_unset:
            rhs = m_unset.group(1).strip()
            if not rhs:
                unset_keys.clear()
                continue
            try:
                tokens = shlex.split(rhs, comments=False, posix=True)
            except ValueError:
                tokens = rhs.split()
            for tok in tokens:
                k = tok.split("=", 1)[0].strip()
                if k in ALLOWED_KEYS:
                    unset_keys.add(k)

# Systemd evaluates Environment= before EnvironmentFile=, then applies UnsetEnvironment=.
filtered: dict[str, str] = {**inline_filtered, **file_filtered}
for uk in unset_keys:
    filtered.pop(uk, None)

# Align strictly with `configureYouTubeHelperWithState` in `backend/cmd/dokitool/main.go`:
# only explicit DOKITOOL_YOUTUBE_HELPER activates the helper; setting DOKITOOL_DENO_BINARY
# or DOKITOOL_EJS_DIR alone does NOT enable /api/youtube/finalize.
helper_raw = filtered.get("DOKITOOL_YOUTUBE_HELPER", "").strip().lower()
if helper_raw in ("1", "t", "true"):
    signal1 = "1"
elif helper_raw in ("0", "f", "false"):
    signal1 = "0"
else:
    signal1 = "unset"

expect_helper_mode = os.environ.get("EXPECT_YOUTUBE_HELPER_MODE_ENV", "auto").strip().lower()
expected_platforms_raw = os.environ.get("EXPECTED_PLATFORMS_ENV", "").strip()
expected_platforms = int(expected_platforms_raw) if expected_platforms_raw.isdigit() else 0

if not filtered:
    if expect_helper_mode == "1":
        print(
            "[deploy] Warning: EXPECT_YOUTUBE_HELPER=1 but no allowlisted runtime-pin env keys were found in unit/drop-ins; offline pin preflight skipped (Phase 7 live smoke gate remains enforced).",
            file=sys.stderr,
        )
else:
    bin_path = os.environ["BIN_PATH_ENV"]
    clean_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
    clean_env.update(filtered)
    try:
        proc = subprocess.run(
            [bin_path, "runtime-pins", "--verify-env"],
            env=clean_env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"Error: offline runtime-pins preflight failed to execute: {exc}", file=sys.stderr)
        sys.exit(1)

    stderr_text = (proc.stderr or "").strip()
    if proc.returncode != 0 and 'unknown command "runtime-pins"' in stderr_text:
        print(
            "[deploy] Warning: staged binary predates 'runtime-pins' subcommand; skipping offline pin preflight.",
            file=sys.stderr,
        )
    else:
        parsed_ok = True
        summary = ""
        ve = None
        checked_cnt = None
        status = ""
        yt_checked = None
        yh_checked = None
        raw_out = (proc.stdout or "").strip()
        if raw_out.startswith("{"):
            try:
                doc = json.loads(raw_out)
                ve = doc.get("verify_env") or {}
                parsed_ok = bool(ve.get("ok"))
                status = str(ve.get("status") or ("verified" if parsed_ok else "failed"))
                yt_obj = ve.get("ytdlp") if isinstance(ve.get("ytdlp"), dict) else None
                yh_obj = ve.get("youtube_helper") if isinstance(ve.get("youtube_helper"), dict) else None
                if yt_obj is not None:
                    yt_checked = bool(yt_obj.get("checked")) if "checked" in yt_obj else (yt_obj.get("status") not in (None, "disabled", "unknown"))
                if yh_obj is not None:
                    yh_checked = bool(yh_obj.get("checked")) if "checked" in yh_obj else (yh_obj.get("status") not in (None, "disabled", "unknown"))
                if "checked_count" in ve and isinstance(ve.get("checked_count"), int):
                    checked_cnt = int(ve["checked_count"])
                elif yt_checked is not None or yh_checked is not None:
                    checked_cnt = (1 if yt_checked else 0) + (1 if yh_checked else 0)
                yt_st = (yt_obj or {}).get("status", "unknown")
                yh_st = (yh_obj or {}).get("status", "unknown")
                summary = f"status={status} checked={checked_cnt if checked_cnt is not None else 'unknown'} ytdlp={yt_st} youtube_helper={yh_st}"
            except json.JSONDecodeError:
                parsed_ok = False
        if proc.returncode != 0 or not parsed_ok:
            detail = summary or f"exit={proc.returncode}"
            print(
                f"Error: staged binary offline runtime-pins --verify-env preflight failed ({detail}); aborting before service cutover.",
                file=sys.stderr,
            )
            sys.exit(1)
        if expect_helper_mode == "1" and (checked_cnt == 0 or yh_checked is False):
            print(
                f"Error: EXPECT_YOUTUBE_HELPER=1 requires verified YouTube Helper runtime pins, but offline preflight reported ({summary}); aborting before service cutover.",
                file=sys.stderr,
            )
            sys.exit(1)
        if checked_cnt == 0 or status == "skipped_all_disabled":
            if expected_platforms > 13:
                print(
                    f"Error: EXPECTED_PLATFORMS={expected_platforms} expects yt-dlp platforms, but offline runtime-pins preflight checked 0 components ({summary}); aborting before service cutover.",
                    file=sys.stderr,
                )
                sys.exit(1)
            print(
                f"[deploy] Warning: offline runtime-pins preflight checked 0 components ({summary}; keys={len(filtered)}).",
                file=sys.stderr,
            )
        elif summary:
            print(f"[deploy] Offline runtime-pins preflight passed ({summary}; keys={len(filtered)}).", file=sys.stderr)

print(signal1)
PY
)"

if [ "$EXPECT_YOUTUBE_HELPER_MODE" = "auto" ]; then
  if [ "$YT_HELPER_SIGNAL1" = "1" ]; then
    EXPECT_YOUTUBE_HELPER="1"
    log "EXPECT_YOUTUBE_HELPER=auto resolved to 1 (signal: allowlisted service drop-in config)."
  elif [ "$YT_HELPER_SIGNAL1" = "0" ]; then
    EXPECT_YOUTUBE_HELPER="0"
    log "EXPECT_YOUTUBE_HELPER=auto resolved to 0 (signal: DOKITOOL_YOUTUBE_HELPER disabled in service drop-in)."
  else
    EXPECT_YOUTUBE_HELPER="0"
    if "$SYSTEMCTL_BIN" is-active --quiet "$SERVICE_NAME"; then
      # Probe via PUBLIC_SITE_URL (same Caddy ingress path as Phase 7 smoke) so
      # nodes using `-client-identity caddy` do not reject the direct local probe
      # with HTTP 503 SERVICE_NOT_CONFIGURED before reaching /api/youtube/finalize.
      PRE_YT_PROBE_BASE="${PUBLIC_SITE_URL:-$LOCAL_API_URL}"
      PRE_YT_PROBE="$("$CURL_BIN" -sS --max-time 3 "${PRE_YT_PROBE_BASE%/}/api/youtube/finalize?schema_version=1.0" 2>/dev/null || true)"
      if [ -n "$PRE_YT_PROBE" ] && PRE_YT_ENV="$PRE_YT_PROBE" "$PYTHON_BIN" - <<'PY'; then
import json, os, sys
try:
    sys.exit(0 if json.loads(os.environ["PRE_YT_ENV"]).get("code") == "METHOD_NOT_ALLOWED" else 1)
except Exception:
    sys.exit(1)
PY
        EXPECT_YOUTUBE_HELPER="1"
        log "EXPECT_YOUTUBE_HELPER=auto resolved to 1 (signal: pre-cutover /api/youtube/finalize active)."
      else
        log "EXPECT_YOUTUBE_HELPER=auto resolved to 0 (no helper drop-in and pre-cutover probe inactive)."
      fi
    else
      log "EXPECT_YOUTUBE_HELPER=auto resolved to 0 (no helper drop-in and service inactive/first-install)."
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Phase 4: Record Pre-Deploy State for Atomic Rollback
# ---------------------------------------------------------------------------
mkdir -p "$RELEASES_ROOT" "$SYSTEMD_DROPIN_DIR" "$(dirname "$FRONTEND_SYMLINK")"

PREV_ASSET_SAMPLE=""
if [ -n "$PREV_FRONTEND_TARGET" ] && [ -d "${PREV_FRONTEND_TARGET}/assets" ]; then
  PREV_ASSET_SAMPLE="$(
    PREV_ASSETS_ENV="${PREV_FRONTEND_TARGET}/assets" NEW_ASSETS_ENV="${STAGE_DIR}/frontend-extracted/assets" "$PYTHON_BIN" - <<'PY'
import os
from pathlib import Path

prev_root = Path(os.environ["PREV_ASSETS_ENV"])
new_root = Path(os.environ["NEW_ASSETS_ENV"])
prev_files = sorted(p.relative_to(prev_root).as_posix() for p in prev_root.rglob("*") if p.is_file())
new_files = {p.relative_to(new_root).as_posix() for p in new_root.rglob("*") if p.is_file()} if new_root.is_dir() else set()

only_prev = [f for f in prev_files if f not in new_files]
if only_prev:
    print(only_prev[0])
elif prev_files:
    print(prev_files[0])
PY
  )"
fi

# ExecStart describes systemd's loaded configuration. Only MainPID's live
# executable tells us which release is actually serving requests.
service_property() {
  "$SYSTEMCTL_BIN" show -p "$1" "$SERVICE_NAME" --value
}

running_binary_is() {
  local pid exe
  "$SYSTEMCTL_BIN" is-active --quiet "$SERVICE_NAME" || return 1
  pid="$(service_property MainPID)" || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  exe="$(readlink "/proc/$pid/exe")" || return 1
  [ "$exe" -ef "$1" ] && [ "$(service_property MainPID)" = "$pid" ]
}

wait_for_binary() {
  local attempt
  for attempt in {1..10}; do
    running_binary_is "$1" && return 0
    sleep "$SMOKE_POLL_SLEEP"
  done
  return 1
}

service_stopped() {
  local state
  state="$(service_property ActiveState)" || return 1
  case "$state" in
    inactive|failed) [ "$(service_property MainPID)" = 0 ] ;;
    *) return 1 ;;
  esac
}

stop_and_drain_service() {
  local old_pid waited=0
  service_stopped && return 0
  old_pid="$(service_property MainPID)" || return 1
  [[ "$old_pid" =~ ^[0-9]+$ ]] || return 1
  # This function runs in conditions, where Bash disables errexit.
  if command -v timeout >/dev/null 2>&1; then
    timeout "$STOP_TIMEOUT_SEC" "$SYSTEMCTL_BIN" stop "$SERVICE_NAME" || return $?
  else
    "$SYSTEMCTL_BIN" stop "$SERVICE_NAME" || return $?
  fi
  while [ "$old_pid" -gt 0 ] && kill -0 "$old_pid" 2>/dev/null; do
    if [ "$waited" -ge "$STOP_TIMEOUT_SEC" ]; then
      switch_error "Error: old process did not exit within ${STOP_TIMEOUT_SEC}s"
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  service_stopped
}

configured_start_is() {
  local post_exec
  post_exec="$("$SYSTEMCTL_BIN" show -p ExecStart "$SERVICE_NAME")" || return 1
  POST_EXEC_ENV="$post_exec" WANT_BIN_ENV="$1" WANT_ARGS_ENV="$EFFECTIVE_EXEC_ARGS" "$PYTHON_BIN" - <<'PY'
import os
import re
import sys

raw = os.environ["POST_EXEC_ENV"].strip()
match = re.search(r"argv\[\]=([^\s;]+)(?:\s+([^;]*?))?\s*;", raw)
if match:
    binary, args = match.group(1), (match.group(2) or "").strip()
else:
    parts = (raw[len("ExecStart="):] if raw.startswith("ExecStart=") else raw).split(None, 1)
    binary, args = (parts + ["", ""])[:2]
if binary != os.environ["WANT_BIN_ENV"] or args.strip() != os.environ["WANT_ARGS_ENV"]:
    sys.exit("ExecStart mismatch: binary or inherited arguments differ")
PY
}

check_local_listener() {
  local body attempt
  for attempt in $(seq 1 25); do
    if body="$("$CURL_BIN" -sS --max-time 3 "${LOCAL_API_URL%/}/api/platforms?schema_version=1.0" 2>/dev/null)" && [ -n "$body" ]; then
      LOCAL_RESP_ENV="$body" "$PYTHON_BIN" - <<'PY'
import json, os, sys
if json.loads(os.environ["LOCAL_RESP_ENV"]).get("code") not in ("OK", "SERVICE_NOT_CONFIGURED"):
    sys.exit("Unexpected local API listener response")
PY
      return $?
    fi
    sleep "$SMOKE_POLL_SLEEP"
  done
  switch_error "Error: local API listener did not respond"
  return 1
}

previous_link_matches() {
  if [ -z "$PREV_FRONTEND_LINK" ]; then
    [ ! -L "$FRONTEND_SYMLINK" ] && [ ! -e "$FRONTEND_SYMLINK" ]
  else
    [ "$(readlink "$FRONTEND_SYMLINK")" = "$PREV_FRONTEND_LINK" ] && [ "$FRONTEND_SYMLINK" -ef "$PREV_FRONTEND_TARGET" ]
  fi
}

capture_previous_release() {
  PREV_DROPIN_BACKUP="${STAGE_DIR}/prev-dropin.conf"
  if [ -L "$DROPIN_FILE" ] || { [ -e "$DROPIN_FILE" ] && [ ! -f "$DROPIN_FILE" ]; }; then
    echo "Error: expected a regular release drop-in or no file." >&2
    exit 1
  fi
  HAD_PREV_DROPIN=0
  if [ -f "$DROPIN_FILE" ]; then
    cp -p "$DROPIN_FILE" "$PREV_DROPIN_BACKUP"
    HAD_PREV_DROPIN=1
  fi
  if running_binary_is "$ACTIVE_EXEC_PATH"; then
    WAS_ACTIVE=1
  elif service_stopped; then
    WAS_ACTIVE=0
  else
    echo "Error: cannot verify pre-switch service state and executable." >&2
    exit 1
  fi
  previous_link_matches || { echo "Error: frontend changed before switch." >&2; exit 1; }
  printf 'active=%s\ndropin=%s\nbinary=%s\nfrontend=%s\n' "$WAS_ACTIVE" "$HAD_PREV_DROPIN" \
    "$ACTIVE_EXEC_PATH" "$PREV_FRONTEND_LINK" > "$STAGE_DIR/previous-state"
  # A managed pair must agree. Legacy installations and first installs
  # need not have a release directory or even a frontend link yet.
  local path release="${ACTIVE_EXEC_PATH%/bin/*}"
  if [ -n "$PREV_FRONTEND_LINK" ] && is_valid_sha "${release##*/}" &&
     [ "${release%/*}" -ef "$RELEASES_ROOT" ] && ! [ "$PREV_FRONTEND_TARGET" -ef "$release/frontend/dist" ]; then
    echo "Error: pre-switch backend and frontend releases disagree." >&2
    exit 1
  fi
  for path in "${FRONTEND_SYMLINK}.tmp.$$" "${DROPIN_FILE}.tmp.$$" "${DROPIN_FILE}.restore.$$"; do
    if [ -L "$path" ] || [ -e "$path" ]; then
      echo "Error: switch scratch path already exists." >&2
      exit 1
    fi
  done
  SWITCH_TMP="${FRONTEND_SYMLINK}.tmp.$$"
}

previous_dropin_matches() {
  [ ! -L "$DROPIN_FILE" ] || return 1
  if [ "$HAD_PREV_DROPIN" = 1 ]; then
    cmp -s "$PREV_DROPIN_BACKUP" "$DROPIN_FILE"
  else
    [ ! -e "$DROPIN_FILE" ]
  fi
}

restore_dropin() {
  if [ "$HAD_PREV_DROPIN" = 1 ]; then
    cp -p "$PREV_DROPIN_BACKUP" "${DROPIN_FILE}.restore.$$" || return 1
    mv -f "${DROPIN_FILE}.restore.$$" "$DROPIN_FILE" || return 1
  else
    rm -f "$DROPIN_FILE" || return 1
  fi
  previous_dropin_matches
}

restore_frontend() {
  local merge_failed=0
  previous_link_matches && return 0
  # Also check the real link if os.replace succeeded but the process was
  # interrupted before reporting success. Never unlink an unrelated entry.
  [ "$(readlink "$FRONTEND_SYMLINK")" = "$FRONTEND_TARGET_DIR" ] || return 1
  if [ -n "$PREV_FRONTEND_LINK" ]; then
    # A failed backfill must not prevent a safe link restoration. Report
    # degraded lazy loading and retain both releases for repair.
    if ! merge_missing_files "$FRONTEND_TARGET_DIR/assets" "$PREV_FRONTEND_TARGET/assets"; then
      echo "Error: failed to preserve frontend assets." >&2
      merge_failed=1
    fi
    atomic_symlink "$PREV_FRONTEND_LINK" || return 1
  else
    rm -f "$FRONTEND_SYMLINK" || return 1
  fi
  previous_link_matches || return 1
  return "$merge_failed"
}

report_recovery_state() {
  local service=unverified frontend=unverified
  if running_binary_is "$ACTIVE_EXEC_PATH"; then service=previous
  elif running_binary_is "$BACKEND_BIN_PATH"; then service=target
  elif service_stopped; then service="$(service_property ActiveState)" || service=unverified
  fi
  if previous_link_matches; then frontend=previous
  elif [ "$(readlink "$FRONTEND_SYMLINK")" = "$FRONTEND_TARGET_DIR" ]; then frontend=target
  fi
  switch_error "Recovery observation: service=$service frontend=$frontend"
}

restore_previous_release() {
  local issues="" stopped=0
  log "Restoring pre-deploy release..."
  # A failed initial stop can leave the original process running. Conversely,
  # never rewrite the selected release underneath an unstoppable new process.
  if [ "$WAS_ACTIVE" != 1 ] || ! running_binary_is "$ACTIVE_EXEC_PATH"; then
    if ! stop_and_drain_service; then
      echo "Error: recovery stop-and-drain failed; service state unverified." >&2
      return 1
    fi
    stopped=1
  fi
  if ! restore_dropin; then
    echo "Error: dropin-restore failed; refusing to start an unverified unit." >&2
    return 1
  fi
  if ! "$SYSTEMCTL_BIN" daemon-reload || ! configured_start_is "$ACTIVE_EXEC_PATH"; then
    echo "Error: daemon-reload or restored ExecStart verification failed." >&2
    return 1
  fi
  if ! restore_frontend; then
    if ! previous_link_matches; then
      echo "Error: frontend-symlink-restore failed; refusing to start a mismatched service." >&2
      return 1
    fi
    issues="frontend-restore"
  fi
  if [ "$WAS_ACTIVE" = 1 ]; then
    if [ "$stopped" = 1 ]; then
      "$SYSTEMCTL_BIN" reset-failed "$SERVICE_NAME" || issues="$issues reset-failed"
      "$SYSTEMCTL_BIN" start "$SERVICE_NAME" || issues="$issues service-start"
    fi
    if ! wait_for_binary "$ACTIVE_EXEC_PATH" || ! check_local_listener || ! running_binary_is "$ACTIVE_EXEC_PATH"; then
      issues="$issues service-health"
      if [ "$stopped" = 1 ] && ! running_binary_is "$ACTIVE_EXEC_PATH"; then
        stop_and_drain_service || issues="$issues stop-and-drain"
      fi
    fi
  elif ! service_stopped; then
    issues="$issues expected-inactive"
  fi
  # Recheck the final pair after restarting. A successful start alone does
  # not establish that the previous config and frontend are still selected.
  if ! previous_dropin_matches || ! configured_start_is "$ACTIVE_EXEC_PATH" || ! previous_link_matches; then
    issues="$issues release-pair"
  fi
  if [ -n "$issues" ]; then
    echo "Error: could not verify previous release ($issues)." >&2
    return 1
  fi
  # Only this invocation's successfully installed directory is disposable.
  if [ ! -d "$INSTALL_DIR" ]; then
    rm -rf "$RELEASE_TARGET_DIR" || return 1
  fi
  log "Rollback to previous release completed."
}

switch_release() {
  "$SYSTEMCTL_BIN" daemon-reload || return $?
  configured_start_is "$BACKEND_BIN_PATH" || return 1
  stop_and_drain_service || return $?
  "$SYSTEMCTL_BIN" start "$SERVICE_NAME" || return $?
  wait_for_binary "$BACKEND_BIN_PATH" || return 1
  atomic_symlink "$FRONTEND_TARGET_DIR"
}

verify_switched_release() {
  [ "$(readlink "$FRONTEND_SYMLINK")" = "$FRONTEND_TARGET_DIR" ] &&
    configured_start_is "$BACKEND_BIN_PATH" && running_binary_is "$BACKEND_BIN_PATH"
}

capture_previous_release

# ---------------------------------------------------------------------------
# Phase 5: Stage Release Under ${RELEASES_ROOT}/${TARGET_SHA}
# ---------------------------------------------------------------------------
# Assemble privately on the destination filesystem. Failure before the
# rename must leave the target SHA available to a subsequent attempt.
INSTALL_DIR="$(mktemp -d "$RELEASES_ROOT/.install.XXXXXXXX")"
mkdir -p "$INSTALL_DIR/bin" "$INSTALL_DIR/frontend/dist"
install -m 0755 "$STAGE_DIR/dokitool" "$INSTALL_DIR/bin/$BINARY_NAME"
install -m 0755 "$STAGE_DIR/shanghai-resolver" "$INSTALL_DIR/bin/shanghai-resolver"
install -m 0644 "$STAGE_DIR/release-manifest.json" "$INSTALL_DIR/release-manifest.json"
if [ -f "$STAGE_DIR/release-manifest.json.sig" ]; then
  install -m 0644 "$STAGE_DIR/release-manifest.json.sig" "$INSTALL_DIR/release-manifest.json.sig"
fi
printf '%s\n' "$TARGET_SHA" > "$INSTALL_DIR/.method-b-release"
cp -a "$STAGE_DIR/frontend-extracted/." "$INSTALL_DIR/frontend/dist/"
if [ -n "$PREV_FRONTEND_TARGET" ]; then
  merge_missing_files "$PREV_FRONTEND_TARGET/assets" "$INSTALL_DIR/frontend/dist/assets"
fi
chmod 0755 "$INSTALL_DIR"
touch "$INSTALL_DIR" "$INSTALL_DIR/frontend/dist"

# ---------------------------------------------------------------------------
# Phase 6: Write ExecStart Drop-in (Preserving Inherited Flags & SIGHUP), Drain/Restart, Switch Symlink
# ---------------------------------------------------------------------------
{
  printf '[Service]\n'
  printf 'ExecStart=\n'
  printf 'ExecStart=%s %s\n' "$BACKEND_BIN_PATH" "$EFFECTIVE_EXEC_ARGS"
  if [ "$PRESERVE_SIGHUP_RELOAD" = "1" ]; then
    printf 'ExecReload=\n'
    printf 'ExecReload=/bin/kill -HUP $MAINPID\n'
  fi
} > "${DROPIN_FILE}.tmp.$$"
chmod 0644 "${DROPIN_FILE}.tmp.$$"
# A broken diagnostic pipe must not terminate Bash before the EXIT handler.
trap ':' PIPE
SWITCH_ARMED=1
"$PYTHON_BIN" - "$INSTALL_DIR" "$RELEASE_TARGET_DIR" <<'PY'
import os, sys
src, dest = sys.argv[1:]
if os.path.lexists(dest):
    sys.exit("Refusing to replace an existing release directory")
os.rename(src, dest)
PY
mv -f "${DROPIN_FILE}.tmp.$$" "$DROPIN_FILE"

log "Reloading systemd, draining existing requests, and starting ${SERVICE_NAME}..."
switch_release || {
  status=$?
  switch_error "Error: failed to switch service or frontend; triggering automatic rollback."
  exit "$status"
}

# ---------------------------------------------------------------------------
# Phase 7: Post-Switch Smoke Checks (Auto-Rollback on Any Failure)
# ---------------------------------------------------------------------------
run_smoke_checks() {
  local ver_out
  ver_out="$("$BACKEND_BIN_PATH" version 2>/dev/null || true)"
  if [ "$ver_out" != "$TARGET_SHA" ]; then
    switch_error "Smoke check failed: ${BINARY_NAME} version returned '${ver_out}', want '${TARGET_SHA}'"
    return 1
  fi

  local installed_sha
  installed_sha="$(sha256_file "$BACKEND_BIN_PATH")"
  if [ "$installed_sha" != "$EXPECTED_DOKITOOL_SHA256" ]; then
    switch_error "Smoke check failed: installed ${BINARY_NAME} SHA-256 (${installed_sha}) != manifest (${EXPECTED_DOKITOOL_SHA256})"
    return 1
  fi

  verify_switched_release || return 1
  check_local_listener || return 1

  local public_platforms_json=""
  for attempt in $(seq 1 10); do
    if public_platforms_json="$("$CURL_BIN" -fsS --max-time 5 "${PUBLIC_SITE_URL%/}/api/platforms?schema_version=1.0" 2>/dev/null)"; then
      break
    fi
    sleep "$SMOKE_POLL_SLEEP"
  done
  if [ -z "$public_platforms_json" ]; then
    switch_error "Smoke check failed: GET ${PUBLIC_SITE_URL%/}/api/platforms?schema_version=1.0 did not respond with HTTP 200"
    return 1
  fi

  if ! PLATFORMS_JSON_ENV="$public_platforms_json" MIN_PLATFORMS_ENV="$MIN_PLATFORMS" EXPECTED_PLATFORMS_ENV="$EXPECTED_PLATFORMS" "$PYTHON_BIN" - <<'PY'; then
import json
import os
import sys

payload = json.loads(os.environ["PLATFORMS_JSON_ENV"])
if payload.get("code") != "OK":
    print(f"Smoke check failed: public /api/platforms code={payload.get('code')}", file=sys.stderr)
    sys.exit(1)
platforms = payload.get("data", {}).get("platforms", [])
count = len(platforms)
min_p = int(os.environ["MIN_PLATFORMS_ENV"])
exp_p = os.environ["EXPECTED_PLATFORMS_ENV"].strip()
if exp_p:
    if count != int(exp_p):
        print(f"Smoke check failed: public platform count {count} != expected {exp_p}", file=sys.stderr)
        sys.exit(1)
elif count < min_p:
    print(f"Smoke check failed: public platform count {count} < minimum {min_p}", file=sys.stderr)
    sys.exit(1)
PY
    return 1
  fi

  if [ "$EXPECT_YOUTUBE_HELPER" = "1" ]; then
    local yt_helper_resp=""
    yt_helper_resp="$("$CURL_BIN" -sS --max-time 5 "${PUBLIC_SITE_URL%/}/api/youtube/finalize?schema_version=1.0" 2>/dev/null || true)"
    if [ -z "$yt_helper_resp" ]; then
      switch_error "Smoke check failed: GET ${PUBLIC_SITE_URL%/}/api/youtube/finalize?schema_version=1.0 returned empty response"
      return 1
    fi
    if ! YT_HELPER_RESP_ENV="$yt_helper_resp" YT_HELPER_MODE_ENV="$EXPECT_YOUTUBE_HELPER_MODE" "$PYTHON_BIN" - <<'PY'; then
import json
import os
import sys

try:
    payload = json.loads(os.environ["YT_HELPER_RESP_ENV"])
except json.JSONDecodeError as exc:
    print(f"Smoke check failed: /api/youtube/finalize returned non-JSON: {exc}", file=sys.stderr)
    sys.exit(1)

code = str(payload.get("code") or "")
mode = os.environ.get("YT_HELPER_MODE_ENV", "1")
if code != "METHOD_NOT_ALLOWED":
    print(
        f"Smoke check failed: EXPECT_YOUTUBE_HELPER=1 (mode={mode}) requires GET /api/youtube/finalize to return code=METHOD_NOT_ALLOWED (got {code!r}; helper disabled or Deno/EJS runtime pin mismatch)",
        file=sys.stderr,
    )
    sys.exit(1)
PY
      return 1
    fi
  fi

  local homepage_html=""
  if ! homepage_html="$("$CURL_BIN" -fsS --max-time 5 "${PUBLIC_SITE_URL%/}/" 2>/dev/null)" || [ -z "$homepage_html" ]; then
    switch_error "Smoke check failed: GET ${PUBLIC_SITE_URL%/}/ did not return HTTP 200"
    return 1
  fi

  local asset_refs=""
  if ! asset_refs=$(HOMEPAGE_HTML_ENV="$homepage_html" "$PYTHON_BIN" - <<'PY'
import os
import re
import sys

html = os.environ["HOMEPAGE_HTML_ENV"]
refs = sorted(set(re.findall(r"(?:^|/|[(\s\x22\x27])(assets/[A-Za-z0-9._/-]+)", html)))
if not refs:
    print("Smoke check failed: homepage HTML contains no assets/* references", file=sys.stderr)
    sys.exit(1)
for r in refs:
    print(r)
PY
  ); then
    return 1
  fi

  local asset_rel
  while IFS= read -r asset_rel; do
    [ -n "$asset_rel" ] || continue
    if ! "$CURL_BIN" -fsS --max-time 5 -o /dev/null "${PUBLIC_SITE_URL%/}/${asset_rel}" 2>/dev/null; then
      switch_error "Smoke check failed: homepage asset GET ${PUBLIC_SITE_URL%/}/${asset_rel} did not return HTTP 200"
      return 1
    fi
  done <<< "$asset_refs"

  if [ -n "$PREV_ASSET_SAMPLE" ]; then
    if ! "$CURL_BIN" -fsS --max-time 5 -o /dev/null "${PUBLIC_SITE_URL%/}/assets/${PREV_ASSET_SAMPLE}" 2>/dev/null; then
      switch_error "Smoke check failed: previous release hashed chunk GET ${PUBLIC_SITE_URL%/}/assets/${PREV_ASSET_SAMPLE} did not return HTTP 200"
      return 1
    fi
  fi

  local manifest_file="${RELEASE_TARGET_DIR}/release-manifest.json"
  if [ -f "$manifest_file" ]; then
    local ext_meta_check=""
    if ! ext_meta_check=$(MANIFEST_PATH_ENV="$manifest_file" "$PYTHON_BIN" - <<'PY'
import json
import os
import re
import sys

with open(os.environ["MANIFEST_PATH_ENV"], "r", encoding="utf-8") as fh:
    manifest = json.load(fh)
dist_files = manifest.get("frontend_dist_files")
if isinstance(dist_files, dict):
    ver_sha = ""
    zip_sha = ""
    if "helper/extension-version.json" in dist_files:
        ver_sha = str(dist_files.get("helper/extension-version.json") or "").strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", ver_sha):
            print("Smoke check failed: invalid manifest sha256 for helper/extension-version.json", file=sys.stderr)
            sys.exit(1)
    if "helper/dokitool-chrome-extension.zip" in dist_files:
        zip_sha = str(dist_files.get("helper/dokitool-chrome-extension.zip") or "").strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", zip_sha):
            print("Smoke check failed: invalid manifest sha256 for helper/dokitool-chrome-extension.zip", file=sys.stderr)
            sys.exit(1)
    if ver_sha or zip_sha:
        print(f"{ver_sha}|{zip_sha}")
PY
    ); then
      return 1
    fi
    if [ -n "$ext_meta_check" ]; then
      local expected_ext_version_sha="${ext_meta_check%%|*}"
      local expected_ext_zip_sha="${ext_meta_check#*|}"
      if [ -n "$expected_ext_version_sha" ]; then
        if ! "$CURL_BIN" -fsS --max-time 5 "${PUBLIC_SITE_URL%/}/helper/extension-version.json" 2>/dev/null \
          | EXPECTED_SHA_ENV="$expected_ext_version_sha" EXPECTED_ZIP_SHA_ENV="$expected_ext_zip_sha" "$PYTHON_BIN" -c '
import hashlib
import json
import os
import re
import sys

raw = sys.stdin.buffer.read()
if not raw:
    print("Smoke check failed: GET /helper/extension-version.json returned empty body", file=sys.stderr)
    sys.exit(1)
expected_sha = os.environ["EXPECTED_SHA_ENV"]
actual_sha = hashlib.sha256(raw).hexdigest()
if actual_sha != expected_sha:
    print(
        f"Smoke check failed: /helper/extension-version.json SHA-256 mismatch (expected {expected_sha}, got {actual_sha})",
        file=sys.stderr,
    )
    sys.exit(1)
try:
    payload = json.loads(raw.decode("utf-8"))
except (UnicodeDecodeError, json.JSONDecodeError) as exc:
    print(f"Smoke check failed: /helper/extension-version.json is not valid JSON: {exc}", file=sys.stderr)
    sys.exit(1)
version = str(payload.get("version") or "").strip() if isinstance(payload, dict) else ""
if not re.fullmatch(r"\d+\.\d+\.\d+", version):
    print(f"Smoke check failed: /helper/extension-version.json has invalid SemVer version {version!r}", file=sys.stderr)
    sys.exit(1)
expected_zip_sha = os.environ.get("EXPECTED_ZIP_SHA_ENV", "").strip().lower()
if expected_zip_sha:
    actual_zip_sha = str(payload.get("sha256") or "").strip().lower()
    if actual_zip_sha != expected_zip_sha:
        print(
            f"Smoke check failed: /helper/extension-version.json sha256 mismatch against deployed ZIP (expected {expected_zip_sha}, got {actual_zip_sha})",
            file=sys.stderr,
        )
        sys.exit(1)
'
        then
          switch_error "Smoke check failed: GET ${PUBLIC_SITE_URL%/}/helper/extension-version.json verification failed"
          return 1
        fi
      fi
      if [ -n "$expected_ext_zip_sha" ]; then
        if ! "$CURL_BIN" -fsS --max-time 15 "${PUBLIC_SITE_URL%/}/helper/dokitool-chrome-extension.zip" 2>/dev/null \
          | EXPECTED_ZIP_SHA_ENV="$expected_ext_zip_sha" "$PYTHON_BIN" -c '
import hashlib
import os
import sys

hasher = hashlib.sha256()
header = b""
total_bytes = 0
while True:
    chunk = sys.stdin.buffer.read(65536)
    if not chunk:
        break
    if len(header) < 4:
        header += chunk[: 4 - len(header)]
    total_bytes += len(chunk)
    hasher.update(chunk)
if total_bytes == 0:
    print("Smoke check failed: GET /helper/dokitool-chrome-extension.zip returned empty body", file=sys.stderr)
    sys.exit(1)
if not header.startswith(b"PK\x03\x04"):
    print("Smoke check failed: /helper/dokitool-chrome-extension.zip did not start with ZIP magic header (possible HTML/redirect/error body)", file=sys.stderr)
    sys.exit(1)
expected_zip_sha = os.environ["EXPECTED_ZIP_SHA_ENV"]
actual_zip_sha = hasher.hexdigest()
if actual_zip_sha != expected_zip_sha:
    print(
        f"Smoke check failed: /helper/dokitool-chrome-extension.zip SHA-256 mismatch (expected {expected_zip_sha}, got {actual_zip_sha})",
        file=sys.stderr,
    )
    sys.exit(1)
'
        then
          switch_error "Smoke check failed: GET ${PUBLIC_SITE_URL%/}/helper/dokitool-chrome-extension.zip verification failed"
          return 1
        fi
      fi
    fi

    # Manifest-gated static entry-route liveness checks (catches missing /batch/,
    # /extension/, /monitor, or /downloads/* routes/chunks while remaining safe for
    # legacy releases whose manifest omits newer routes).
    local static_route_specs=""
    if ! static_route_specs=$(MANIFEST_PATH_ENV="$manifest_file" "$PYTHON_BIN" - <<'PY'
import json
import os
import re
import sys

with open(os.environ["MANIFEST_PATH_ENV"], "r", encoding="utf-8") as fh:
    manifest = json.load(fh)
dist_files = manifest.get("frontend_dist_files")
if isinstance(dist_files, dict):
    routes = (
        ("batch/index.html", "/batch/", "1"),
        ("en/batch/index.html", "/en/batch/", "0"),
        ("extension/index.html", "/extension/", "1"),
        ("en/extension/index.html", "/en/extension/", "0"),
        ("monitor.html", "/monitor", "1"),
        ("downloads/worker.js", "/downloads/worker.js", "0"),
        ("downloads/bridge.html", "/downloads/bridge.html", "0"),
    )
    for key, route, check_assets in routes:
        if key in dist_files:
            sha = str(dist_files.get(key) or "").strip().lower()
            if not re.fullmatch(r"[0-9a-f]{64}", sha):
                print(f"Smoke check failed: invalid manifest sha256 for {key}", file=sys.stderr)
                sys.exit(1)
            print(f"{route}|{sha}|{check_assets}")
PY
    ); then
      return 1
    fi
    if [ -n "$static_route_specs" ]; then
      local checked_static_assets=$'\n'"${asset_refs}"$'\n'
      local route_path route_sha route_check_assets route_assets route_asset
      while IFS='|' read -r route_path route_sha route_check_assets; do
        [ -n "$route_path" ] || continue
        if ! route_assets=$("$CURL_BIN" -fsS --max-time 5 "${PUBLIC_SITE_URL%/}${route_path}" 2>/dev/null \
          | ROUTE_PATH_ENV="$route_path" EXPECTED_SHA_ENV="$route_sha" CHECK_ASSETS_ENV="$route_check_assets" "$PYTHON_BIN" -c '
import hashlib
import os
import re
import sys

raw = sys.stdin.buffer.read()
route_path = os.environ["ROUTE_PATH_ENV"]
if not raw:
    print(f"Smoke check failed: GET {route_path} returned empty body", file=sys.stderr)
    sys.exit(1)
actual = hashlib.sha256(raw).hexdigest()
expected = os.environ["EXPECTED_SHA_ENV"]
if actual != expected:
    print(
        f"Smoke check failed: {route_path} SHA-256 mismatch (expected {expected}, got {actual})",
        file=sys.stderr,
    )
    sys.exit(1)
if os.environ.get("CHECK_ASSETS_ENV") == "1":
    html = raw.decode("utf-8", errors="replace")
    for ref in sorted(set(re.findall(r"(?:^|/|[(\s\x22\x27=])(assets/[A-Za-z0-9._/-]+)", html))):
        print(ref)
'
        ); then
          switch_error "Smoke check failed: GET ${PUBLIC_SITE_URL%/}${route_path} verification failed"
          return 1
        fi
        if [ -n "$route_assets" ]; then
          while IFS= read -r route_asset; do
            [ -n "$route_asset" ] || continue
            case "$checked_static_assets" in
              *$'\n'"${route_asset}"$'\n'*) continue ;;
            esac
            if ! "$CURL_BIN" -fsS --max-time 5 -o /dev/null "${PUBLIC_SITE_URL%/}/${route_asset}" 2>/dev/null; then
              switch_error "Smoke check failed: ${route_path} asset GET ${PUBLIC_SITE_URL%/}/${route_asset} did not return HTTP 200"
              return 1
            fi
            checked_static_assets+="${route_asset}"$'\n'
          done <<< "$route_assets"
        fi
      done <<< "$static_route_specs"
    fi
  fi

  return 0
}

log "Running post-switch smoke checks..."
if ! run_smoke_checks || ! verify_switched_release; then
  switch_error "Error: post-switch smoke checks failed; triggering automatic rollback"
  exit 1
fi
SWITCH_ARMED=0
log "All post-switch smoke checks passed."

# ---------------------------------------------------------------------------
# Phase 8: Prune Only Unreferenced .method-b-release Directories Beyond Keep Limit
# ---------------------------------------------------------------------------
prune_old_releases() {
  [ -d "$RELEASES_ROOT" ] || return 0
  RELEASES_ROOT_ENV="$RELEASES_ROOT" \
  DROPIN_DIR_ENV="$SYSTEMD_DROPIN_DIR" \
  FRONTEND_SYMLINK_ENV="$FRONTEND_SYMLINK" \
  PREV_FRONTEND_ENV="$PREV_FRONTEND_TARGET" \
  TARGET_SHA_ENV="$TARGET_SHA" \
  KEEP_RELEASES_ENV="$KEEP_RELEASES" \
  "$PYTHON_BIN" - <<'PY'
import os
import shutil
from pathlib import Path

releases_root = Path(os.environ["RELEASES_ROOT_ENV"])
dropin_dir = Path(os.environ["DROPIN_DIR_ENV"])
frontend_symlink = os.environ["FRONTEND_SYMLINK_ENV"]
prev_frontend = os.environ["PREV_FRONTEND_ENV"]
target_sha = os.environ["TARGET_SHA_ENV"]
keep_n = int(os.environ["KEEP_RELEASES_ENV"])

protected_names = {target_sha}

def add_path_protection(raw_path: str) -> None:
    if not raw_path:
        return
    p = Path(raw_path)
    for candidate, root in ((p, releases_root), (p.resolve(), releases_root.resolve())):
        try:
            rel = candidate.relative_to(root)
            if rel.parts:
                protected_names.add(rel.parts[0])
        except ValueError:
            pass

add_path_protection(frontend_symlink)
add_path_protection(prev_frontend)
if os.path.islink(frontend_symlink):
    link_target = os.readlink(frontend_symlink)
    if not os.path.isabs(link_target):
        link_target = os.path.normpath(os.path.join(os.path.dirname(frontend_symlink), link_target))
    add_path_protection(link_target)
if os.path.exists(frontend_symlink):
    add_path_protection(os.path.realpath(frontend_symlink))

dropin_texts = []
if dropin_dir.is_dir():
    for conf in sorted(dropin_dir.glob("*.conf")):
        try:
            dropin_texts.append(conf.read_text(encoding="utf-8", errors="ignore"))
        except OSError:
            pass
combined_dropins = "\n".join(dropin_texts)

method_b_dirs = []
for entry in releases_root.iterdir():
    if not entry.is_dir() or entry.is_symlink():
        continue
    if entry.name in combined_dropins:
        protected_names.add(entry.name)
    marker = entry / ".method-b-release"
    if not marker.is_file():
        continue
    method_b_dirs.append(entry)

method_b_dirs.sort(key=lambda p: p.stat().st_mtime, reverse=True)

for idx, d in enumerate(method_b_dirs):
    if idx < keep_n or d.name in protected_names:
        continue
    shutil.rmtree(d, ignore_errors=True)
PY
}

prune_old_releases
log "Deployment of ${RELEASE_TAG} (${TARGET_SHA}) succeeded."
