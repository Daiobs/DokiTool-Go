#!/usr/bin/env python3
"""Unit tests for scripts/release-change-surface.py."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts" / "release-change-surface.py"


def _load_mod():
    spec = importlib.util.spec_from_file_location("dokitool_release_change_surface", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


MOD = _load_mod()


class ReleaseChangeSurfaceTests(unittest.TestCase):
    def test_docs_and_governance_only_produce_all_skip(self) -> None:
        res = MOD.classify_release_surface(
            [
                "README.md",
                "CHANGELOG.md",
                "SECURITY.md",
                ".github/ISSUE_TEMPLATE/bug_report.yml",
                ".github/PULL_REQUEST_TEMPLATE.md",
                "docs/DEPLOYMENT.md",
            ]
        )
        self.assertFalse(res.tokyo_backend)
        self.assertEqual(res.shanghai_node_upgrade, "skip")
        self.assertFalse(res.frontend_static)
        self.assertFalse(res.extension_zip)
        self.assertFalse(res.caddy_config)
        self.assertFalse(res.patrol_scripts)
        self.assertFalse(res.patrol_systemd_units)
        self.assertFalse(res.runtime_pins)
        self.assertEqual(res.stage2_browser_profile, "skip")

    def test_shanghai_required_vs_advisory_distinction(self) -> None:
        # Tokyo-side validator/client change inside internal/shresolver is advisory only
        res_adv = MOD.classify_release_surface(["backend/internal/shresolver/validator.go"])
        self.assertTrue(res_adv.tokyo_backend)
        self.assertEqual(res_adv.shanghai_node_upgrade, "advisory")
        self.assertEqual(res_adv.stage2_browser_profile, "skip")

        # Direct cmd/shanghai-resolver or pull_worker change is required
        res_req = MOD.classify_release_surface(["backend/cmd/shanghai-resolver/main.go"])
        self.assertFalse(res_req.tokyo_backend)
        self.assertEqual(res_req.shanghai_node_upgrade, "required")

        res_worker = MOD.classify_release_surface(["backend/internal/shresolver/pull_worker.go"])
        self.assertTrue(res_worker.tokyo_backend)
        self.assertEqual(res_worker.shanghai_node_upgrade, "required")

        # go.mod change flags advisory (not forced) for Shanghai
        res_mod = MOD.classify_release_surface(["backend/go.mod", "backend/go.sum"])
        self.assertTrue(res_mod.tokyo_backend)
        self.assertEqual(res_mod.shanghai_node_upgrade, "advisory")

    def test_patrol_and_caddy_and_runtime_pins_detection(self) -> None:
        res = MOD.classify_release_surface(
            [
                "scripts/prod-smoke/samples.json",
                "ops/examples/dokitool-patrol.timer.example",
                "ops/examples/snap.caddy",
                "backend/internal/ytengine/engine.go",
            ]
        )
        self.assertTrue(res.tokyo_backend)
        self.assertTrue(res.caddy_config)
        self.assertTrue(res.patrol_scripts)
        self.assertTrue(res.patrol_systemd_units)
        self.assertTrue(res.runtime_pins)
        self.assertEqual(res.stage2_browser_profile, "full")

    def test_frontend_lite_vs_full_and_manifest_zero_diff_override(self) -> None:
        res_lite = MOD.classify_release_surface(["frontend/src/components/FaqSection.vue"])
        self.assertTrue(res_lite.frontend_static)
        self.assertFalse(res_lite.extension_zip)
        self.assertEqual(res_lite.stage2_browser_profile, "lite")

        res_ext = MOD.classify_release_surface(["frontend/src/core/extensionReleaseMeta.json"])
        self.assertTrue(res_ext.frontend_static)
        self.assertTrue(res_ext.extension_zip)
        self.assertEqual(res_ext.stage2_browser_profile, "full")

        # Byte-identical frontend + extension manifests downgrade Stage 2 to skip even if a comment/test changed
        prev_m = {
            "artifacts": {
                "dokitool": {"sha256": "a" * 64},
                "frontend-dist.tar.gz": {"sha256": "b" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "c" * 64},
            }
        }
        target_m = {
            "artifacts": {
                "dokitool": {"sha256": "d" * 64},  # differs due to -X main.version=SHA
                "frontend-dist.tar.gz": {"sha256": "b" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "c" * 64},
            }
        }
        res_zero = MOD.classify_release_surface(
            ["frontend/tests/parser-contract.test.mjs"],
            prev_manifest=prev_m,
            target_manifest=target_m,
        )
        self.assertFalse(res_zero.tokyo_backend)
        self.assertFalse(res_zero.frontend_static)
        self.assertFalse(res_zero.extension_zip)
        self.assertEqual(res_zero.stage2_browser_profile, "skip")
        self.assertNotIn("frontend-static", res_zero.reasons)
        self.assertNotIn("extension-zip", res_zero.reasons)
        self.assertNotIn("stage2-full-core", res_zero.reasons)

        # Shared core/downloads/brand inputs mark extension_zip=True in path-only mode
        for shared_ext_path in (
            "frontend/src/core/capabilityHub.ts",
            "frontend/src/downloads/session.ts",
            "frontend/brand-originals/dokitool-favicon.png",
        ):
            res_shared = MOD.classify_release_surface([shared_ext_path])
            self.assertTrue(res_shared.extension_zip, f"{shared_ext_path} should set extension_zip=True")
            self.assertEqual(res_shared.stage2_browser_profile, "full")

        # P1-1B: Empty path list with two differing manifests MUST still fail closed (never fail open)
        empty_with_manifests = MOD.classify_release_surface(
            [],
            prev_manifest=prev_m,
            target_manifest=target_m,
        )
        self.assertTrue(empty_with_manifests.fail_closed)
        self.assertIsNotNone(empty_with_manifests.error)
        self.assertTrue(empty_with_manifests.tokyo_backend)
        self.assertTrue(empty_with_manifests.frontend_static)
        self.assertEqual(empty_with_manifests.stage2_browser_profile, "full")

    def test_fail_closed_exit_code_and_structured_json_contract_parity(self) -> None:
        empty = MOD.classify_release_surface([])
        self.assertTrue(empty.fail_closed)
        self.assertEqual(empty.error, "empty changed file list")
        self.assertTrue(empty.tokyo_backend)
        self.assertTrue(empty.frontend_static)
        self.assertEqual(empty.stage2_browser_profile, "full")

        bad = MOD.classify_release_surface(["../etc/passwd"])
        self.assertTrue(bad.fail_closed)
        self.assertIn("invalid path", bad.error or "")
        self.assertTrue(bad.tokyo_backend)
        self.assertEqual(bad.stage2_browser_profile, "full")

        # Abnormal Case 1: Empty --files-stdin with no SHAs MUST fail closed AND exit 1
        proc_empty = subprocess.run(
            [sys.executable, "-B", str(SCRIPT_PATH), "--files-stdin"],
            input="",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_empty.returncode, 1)
        self.assertEqual(proc_empty.stderr, "")
        payload_empty = json.loads(proc_empty.stdout)
        self.assertTrue(payload_empty["fail_closed"])
        self.assertEqual(payload_empty["error"], "empty changed file list")
        self.assertTrue(payload_empty["tokyo_backend"])
        self.assertTrue(payload_empty["frontend_static"])
        self.assertEqual(payload_empty["stage2_browser_profile"], "full")

        # Abnormal Case 2: Invalid path via --files-stdin MUST fail closed AND exit 1
        proc_bad_path = subprocess.run(
            [sys.executable, "-B", str(SCRIPT_PATH), "--files-stdin"],
            input="../etc/passwd\n",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_bad_path.returncode, 1)
        self.assertEqual(proc_bad_path.stderr, "")
        payload_bad_path = json.loads(proc_bad_path.stdout)
        self.assertTrue(payload_bad_path["fail_closed"])
        self.assertIn("invalid path", payload_bad_path["error"])

        # Abnormal Case 3: Equal non-SHA strings in --files-stdin MUST NOT fail open
        proc_bogus_sha = subprocess.run(
            [
                sys.executable,
                "-B",
                str(SCRIPT_PATH),
                "--files-stdin",
                "--from-sha",
                "bogus",
                "--to-sha",
                "bogus",
            ],
            input="",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_bogus_sha.returncode, 1)
        self.assertEqual(proc_bogus_sha.stderr, "")
        payload_bogus = json.loads(proc_bogus_sha.stdout)
        self.assertTrue(payload_bogus["fail_closed"])
        self.assertIn("invalid commit SHA format", payload_bogus["error"])

        # Abnormal Case 4: Missing --from-sha / --to-sha emits structured fail-closed JSON and exits 1
        proc_missing_shas = subprocess.run(
            [sys.executable, "-B", str(SCRIPT_PATH), "--from-sha", ""],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_missing_shas.returncode, 1)
        self.assertEqual(proc_missing_shas.stderr, "")
        payload_missing = json.loads(proc_missing_shas.stdout)
        self.assertTrue(payload_missing["fail_closed"])
        self.assertIn("missing required", payload_missing["error"])

        # Abnormal Case 5: Missing or malformed --manifest emits structured fail-closed JSON and exits 1
        proc_bad_manifest = subprocess.run(
            [sys.executable, "-B", str(SCRIPT_PATH), "--manifest", "/nonexistent/release-manifest.json", "--files-stdin"],
            input="README.md\n",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_bad_manifest.returncode, 1)
        self.assertEqual(proc_bad_manifest.stderr, "")
        payload_bad = json.loads(proc_bad_manifest.stdout)
        self.assertTrue(payload_bad["fail_closed"])
        self.assertIn("invalid manifest", payload_bad["error"])
        self.assertTrue(payload_bad["tokyo_backend"])
        self.assertEqual(payload_bad["stage2_browser_profile"], "full")

        with tempfile.TemporaryDirectory() as tmpdir:
            corrupt_manifest = Path(tmpdir) / "corrupt-manifest.json"
            corrupt_manifest.write_text(
                json.dumps({"artifacts": {"frontend-dist.tar.gz": {"sha256": "not-a-64-hex"}}}),
                encoding="utf-8",
            )
            proc_corrupt = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--manifest", str(corrupt_manifest), "--files-stdin"],
                input="README.md\n",
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_corrupt.returncode, 1)
            self.assertEqual(proc_corrupt.stderr, "")
            payload_corrupt = json.loads(proc_corrupt.stdout)
            self.assertTrue(payload_corrupt["fail_closed"])
            self.assertIn("invalid sha256", payload_corrupt["error"])

        # Abnormal Case 6: Unavailable git commit emits structured fail-closed JSON and exits 1
        proc_bad_commit = subprocess.run(
            [
                sys.executable,
                "-B",
                str(SCRIPT_PATH),
                "--from-sha",
                "0000000",
                "--to-sha",
                "1111111",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_bad_commit.returncode, 1)
        self.assertEqual(proc_bad_commit.stderr, "")
        payload_bad_commit = json.loads(proc_bad_commit.stdout)
        self.assertTrue(payload_bad_commit["fail_closed"])
        self.assertIn("unavailable", payload_bad_commit["error"])

        # Valid Case A: Empty --files-stdin with matching valid commit SHAs exits 0 and fail_closed=False
        proc_same_sha = subprocess.run(
            [
                sys.executable,
                "-B",
                str(SCRIPT_PATH),
                "--files-stdin",
                "--from-sha",
                "b178100",
                "--to-sha",
                "b178100",
            ],
            input="",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_same_sha.returncode, 0, msg=proc_same_sha.stderr)
        payload_same = json.loads(proc_same_sha.stdout)
        self.assertFalse(payload_same["fail_closed"])
        self.assertIsNone(payload_same["error"])
        self.assertFalse(payload_same["tokyo_backend"])
        self.assertEqual(payload_same["stage2_browser_profile"], "skip")

        # Valid Case B: Normal --files-stdin exits 0 and fail_closed=False
        proc = subprocess.run(
            [sys.executable, "-B", str(SCRIPT_PATH), "--files-stdin"],
            input="scripts/prod-smoke/samples.json\nops/examples/dokitool-patrol.service.example\n",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertFalse(payload["fail_closed"])
        self.assertIsNone(payload["error"])
        self.assertTrue(payload["patrol_scripts"])
        self.assertTrue(payload["patrol_systemd_units"])
        self.assertFalse(payload["tokyo_backend"])
        self.assertEqual(payload["stage2_browser_profile"], "skip")
        self.assertEqual(payload["manifest_digest_mode"], "none")

    def test_external_extension_transitive_paths_classify_extension_zip(self) -> None:
        external_ext_paths = (
            "frontend/package.json",
            "frontend/package-lock.json",
            "frontend/public/downloads/decoded-length.js",
            "frontend/public/downloads/media-format.js",
            "frontend/src/services/tbvideo.ts",
            "frontend/src/utils/av1Mp4Patch.js",
            "frontend/src/utils/mediaContract.ts",
            "frontend/src/utils/mediaDelivery.ts",
            "frontend/src/utils/mediaSources.ts",
            "frontend/src/utils/segmentDownload.ts",
            "frontend/src/utils/youtube/helperValidation.js",
            "frontend/src/utils/youtube/muxSelector.js",
            "frontend/src/utils/youtube/playerPayload.js",
            "frontend/src/utils/youtubeHelperCore.js",
        )
        for ext_path in external_ext_paths:
            res = MOD.classify_release_surface([ext_path])
            self.assertFalse(res.fail_closed, f"{ext_path} should not fail closed")
            self.assertTrue(res.extension_zip, f"{ext_path} should set extension_zip=True")
            self.assertEqual(res.stage2_browser_profile, "full", f"{ext_path} should require full stage2")

        # Decoupled monitor/* and release-baseline metadata never force extension_zip or full stage2
        for non_ext_fe_path in (
            "frontend/src/monitor/slaMetrics.ts",
            "frontend/src/core/extensionReleaseBaseline.json",
        ):
            res_non_ext = MOD.classify_release_surface([non_ext_fe_path])
            self.assertFalse(res_non_ext.fail_closed)
            self.assertTrue(res_non_ext.frontend_static)
            self.assertFalse(res_non_ext.extension_zip, f"{non_ext_fe_path} should not set extension_zip")
            self.assertEqual(res_non_ext.stage2_browser_profile, "lite")

    def test_single_manifest_mode_and_missing_required_artifacts_fail_closed(self) -> None:
        valid_manifest = {
            "source_sha": "7ba6df897d42cd4b3fc4507333b37bdd3fdbda5f",
            "artifacts": {
                "dokitool": {"sha256": "a" * 64},
                "frontend-dist.tar.gz": {"sha256": "b" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "c" * 64},
            },
        }

        res_single_target = MOD.classify_release_surface(
            ["frontend/src/extension/protocol.ts"],
            target_manifest=valid_manifest,
        )
        self.assertFalse(res_single_target.fail_closed)
        self.assertEqual(res_single_target.manifest_digest_mode, "single_manifest_skipped")
        self.assertIn("manifest:single-manifest-digest-skipped", res_single_target.reasons)
        self.assertTrue(res_single_target.extension_zip)

        res_single_prev = MOD.classify_release_surface(
            ["README.md"],
            prev_manifest=valid_manifest,
        )
        self.assertFalse(res_single_prev.fail_closed)
        self.assertEqual(res_single_prev.manifest_digest_mode, "single_manifest_skipped")
        self.assertIn("manifest:single-manifest-digest-skipped", res_single_prev.reasons)

        # Missing required core artifacts MUST fail closed
        for omitted in ("dokitool", "frontend-dist.tar.gz", "dokitool-chrome-extension.zip"):
            incomplete = {
                "artifacts": {k: v for k, v in valid_manifest["artifacts"].items() if k != omitted}
            }
            res_missing = MOD.classify_release_surface(["README.md"], target_manifest=incomplete)
            self.assertTrue(res_missing.fail_closed, f"missing {omitted} must fail closed")
            self.assertIn("missing required artifact", res_missing.error or "")
            self.assertIn(omitted, res_missing.error or "")

        # CLI exit code 1 when manifest omits dokitool-chrome-extension.zip
        with tempfile.TemporaryDirectory() as tmpdir:
            missing_ext_file = Path(tmpdir) / "missing-ext-manifest.json"
            missing_ext_file.write_text(
                json.dumps(
                    {
                        "artifacts": {
                            "dokitool": {"sha256": "a" * 64},
                            "frontend-dist.tar.gz": {"sha256": "b" * 64},
                        }
                    }
                ),
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--manifest", str(missing_ext_file), "--files-stdin"],
                input="README.md\n",
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 1)
            payload = json.loads(proc.stdout)
            self.assertTrue(payload["fail_closed"])
            self.assertIn("dokitool-chrome-extension.zip", payload["error"])

        # Malformed optional extension metadata & top-level/artifact mismatch fail closed
        bad_ver = {**valid_manifest, "extension_version": "v0.1.13"}
        self.assertTrue(MOD.classify_release_surface(["README.md"], target_manifest=bad_ver).fail_closed)

        bad_content_hash = {**valid_manifest, "extension_content_sha256": "not-hex"}
        self.assertTrue(MOD.classify_release_surface(["README.md"], target_manifest=bad_content_hash).fail_closed)

        mismatched_content_hash = {
            "extension_content_sha256": "1" * 64,
            "artifacts": {
                "dokitool": {"sha256": "a" * 64},
                "frontend-dist.tar.gz": {"sha256": "b" * 64},
                "dokitool-chrome-extension.zip": {
                    "sha256": "c" * 64,
                    "content_sha256": "2" * 64,
                },
            },
        }
        res_mismatch = MOD.classify_release_surface(["README.md"], target_manifest=mismatched_content_hash)
        self.assertTrue(res_mismatch.fail_closed)
        self.assertIn("mismatched extension_content_sha256", res_mismatch.error or "")

    def test_dual_manifest_content_hash_transitions_and_bump_invariants(self) -> None:
        base_prev = {
            "extension_version": "0.1.13",
            "extension_content_sha256": "1" * 64,
            "extension_logic_sha256": "2" * 64,
            "artifacts": {
                "dokitool": {"sha256": "a" * 64},
                "frontend-dist.tar.gz": {"sha256": "b" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "c" * 64},
            },
        }

        # 1. Cross-OS/zlib outer ZIP digest drift is absorbed when extension_content_sha256 is identical
        target_zlib_drift = {
            "extension_version": "0.1.13",
            "extension_content_sha256": "1" * 64,
            "extension_logic_sha256": "2" * 64,
            "artifacts": {
                "dokitool": {"sha256": "d" * 64},
                "frontend-dist.tar.gz": {"sha256": "e" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "f" * 64},  # different DEFLATE bytes
            },
        }
        res_zlib = MOD.classify_release_surface(
            ["frontend/src/components/FaqSection.vue"],
            prev_manifest=base_prev,
            target_manifest=target_zlib_drift,
        )
        self.assertFalse(res_zlib.fail_closed)
        self.assertEqual(res_zlib.manifest_digest_mode, "both")
        self.assertTrue(res_zlib.frontend_static)
        self.assertFalse(res_zlib.extension_zip)
        self.assertEqual(res_zlib.stage2_browser_profile, "lite")
        self.assertIn("manifest:extension-content-zero-diff", res_zlib.reasons)
        self.assertIn("manifest:extension-zero-diff", res_zlib.reasons)

        # 2. Content/logic changed WITHOUT extension_version bump -> fail-closed
        target_missed_bump = {
            "extension_version": "0.1.13",
            "extension_content_sha256": "9" * 64,
            "extension_logic_sha256": "8" * 64,
            "artifacts": {
                "dokitool": {"sha256": "a" * 64},
                "frontend-dist.tar.gz": {"sha256": "e" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "f" * 64},
            },
        }
        res_missed = MOD.classify_release_surface(
            ["frontend/src/extension/protocol.ts"],
            prev_manifest=base_prev,
            target_manifest=target_missed_bump,
        )
        self.assertTrue(res_missed.fail_closed)
        self.assertEqual(res_missed.manifest_digest_mode, "both")
        self.assertIn("extension-version-bump-missing", res_missed.error or "")

        # 3. Version regression -> fail-closed
        target_regressed = {
            "extension_version": "0.1.12",
            "extension_content_sha256": "9" * 64,
            "extension_logic_sha256": "8" * 64,
            "artifacts": target_missed_bump["artifacts"],
        }
        res_regressed = MOD.classify_release_surface(
            ["frontend/src/extension/protocol.ts"],
            prev_manifest=base_prev,
            target_manifest=target_regressed,
        )
        self.assertTrue(res_regressed.fail_closed)
        self.assertIn("extension-version-regressed", res_regressed.error or "")

        # 4. Version bumped without content hash changing -> fail-closed (inconsistent manifest)
        target_stale_content = {
            "extension_version": "0.2.0",
            "extension_content_sha256": "1" * 64,
            "extension_logic_sha256": "2" * 64,
            "artifacts": target_missed_bump["artifacts"],
        }
        res_stale = MOD.classify_release_surface(
            ["frontend/src/core/extensionReleaseMeta.json"],
            prev_manifest=base_prev,
            target_manifest=target_stale_content,
        )
        self.assertTrue(res_stale.fail_closed)
        self.assertIn("extension-digest-inconsistent", res_stale.error or "")

        # 5. Empty bump (version bumped, content hash changed via manifest.json, logic hash unchanged)
        target_empty_bump = {
            "extension_version": "0.2.0",
            "extension_content_sha256": "7" * 64,
            "extension_logic_sha256": "2" * 64,
            "artifacts": target_missed_bump["artifacts"],
        }
        res_empty_bump = MOD.classify_release_surface(
            ["frontend/src/core/extensionReleaseMeta.json"],
            prev_manifest=base_prev,
            target_manifest=target_empty_bump,
        )
        self.assertFalse(res_empty_bump.fail_closed)
        self.assertTrue(res_empty_bump.extension_zip)
        self.assertEqual(res_empty_bump.stage2_browser_profile, "full")
        self.assertIn("manifest:extension-empty-bump", res_empty_bump.reasons)
        self.assertIn("manifest:extension-content-changed", res_empty_bump.reasons)

        # 6. Legitimate extension upgrade (version bumped + logic & content changed)
        target_real_bump = {
            "extension_version": "0.2.0",
            "extension_content_sha256": "7" * 64,
            "extension_logic_sha256": "6" * 64,
            "artifacts": target_missed_bump["artifacts"],
        }
        res_real_bump = MOD.classify_release_surface(
            ["frontend/src/extension/protocol.ts", "frontend/src/core/extensionReleaseMeta.json"],
            prev_manifest=base_prev,
            target_manifest=target_real_bump,
        )
        self.assertFalse(res_real_bump.fail_closed)
        self.assertTrue(res_real_bump.extension_zip)
        self.assertIn("manifest:extension-content-changed", res_real_bump.reasons)
        self.assertNotIn("manifest:extension-empty-bump", res_real_bump.reasons)

        # 7. Legacy -> new transition (prev lacks content_sha256, target has it)
        legacy_prev = {
            "product_version": "0.1.13",
            "artifacts": {
                "dokitool": {"sha256": "a" * 64},
                "frontend-dist.tar.gz": {"sha256": "b" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "c" * 64},
            },
        }
        # 7a. Same raw ZIP bytes + same version 0.1.13 -> clean zero-diff transition
        res_transition_same = MOD.classify_release_surface(
            ["README.md"],
            prev_manifest=legacy_prev,
            target_manifest=base_prev,
        )
        self.assertFalse(res_transition_same.fail_closed)
        self.assertFalse(res_transition_same.extension_zip)
        self.assertIn("manifest:extension-legacy-zip-digest-fallback", res_transition_same.reasons)
        self.assertIn("manifest:extension-zero-diff", res_transition_same.reasons)

        # 7b. Changed raw ZIP bytes + bumped version 0.2.0 -> clean upgraded transition
        res_transition_diff = MOD.classify_release_surface(
            ["frontend/src/extension/protocol.ts"],
            prev_manifest=legacy_prev,
            target_manifest=target_real_bump,
        )
        self.assertFalse(res_transition_diff.fail_closed)
        self.assertTrue(res_transition_diff.extension_zip)
        self.assertIn("manifest:extension-legacy-zip-digest-fallback", res_transition_diff.reasons)
        self.assertIn("manifest:extension-zip-changed", res_transition_diff.reasons)

        # 7c. R190-02: Changed raw ZIP bytes across legacy(product_version=0.1.13) -> new(extension_version=0.1.13) MUST fail closed
        res_transition_missed_bump = MOD.classify_release_surface(
            ["frontend/src/extension/protocol.ts"],
            prev_manifest=legacy_prev,
            target_manifest=target_missed_bump,
        )
        self.assertTrue(res_transition_missed_bump.fail_closed)
        self.assertIn("extension-version-bump-missing-on-legacy-transition", res_transition_missed_bump.error or "")

        # 7d. R190-02: Legacy(0.1.13) -> new(0.1.12) version regression MUST fail closed
        res_transition_regressed = MOD.classify_release_surface(
            ["frontend/src/extension/protocol.ts"],
            prev_manifest=legacy_prev,
            target_manifest=target_regressed,
        )
        self.assertTrue(res_transition_regressed.fail_closed)
        self.assertIn("extension-version-regressed", res_transition_regressed.error or "")

        # 7e. R190-02: Legacy(0.1.13) -> new(0.2.0) with IDENTICAL raw ZIP sha256 MUST fail closed (inconsistent)
        target_bumped_same_zip = {
            "extension_version": "0.2.0",
            "extension_content_sha256": "7" * 64,
            "extension_logic_sha256": "6" * 64,
            "artifacts": {
                "dokitool": {"sha256": "a" * 64},
                "frontend-dist.tar.gz": {"sha256": "e" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "c" * 64},
            },
        }
        res_transition_inconsistent = MOD.classify_release_surface(
            ["frontend/src/core/extensionReleaseMeta.json"],
            prev_manifest=legacy_prev,
            target_manifest=target_bumped_same_zip,
        )
        self.assertTrue(res_transition_inconsistent.fail_closed)
        self.assertIn("extension-digest-inconsistent", res_transition_inconsistent.error or "")

        # 7f. Legacy-to-legacy comparison (e.g. RC builds with same product_version=0.1.13) stays backward-compatible
        legacy_next_rc = {
            "product_version": "0.1.13",
            "artifacts": {
                "dokitool": {"sha256": "d" * 64},
                "frontend-dist.tar.gz": {"sha256": "e" * 64},
                "dokitool-chrome-extension.zip": {"sha256": "f" * 64},
            },
        }
        res_legacy_pair = MOD.classify_release_surface(
            ["frontend/src/extension/protocol.ts"],
            prev_manifest=legacy_prev,
            target_manifest=legacy_next_rc,
        )
        self.assertFalse(res_legacy_pair.fail_closed)
        self.assertTrue(res_legacy_pair.extension_zip)

        # 8. Artifact-nested content_sha256/logic_sha256 supported identically to top-level keys
        nested_prev = {
            "extension_version": "0.1.13",
            "artifacts": {
                "dokitool": {"sha256": "a" * 64},
                "frontend-dist.tar.gz": {"sha256": "b" * 64},
                "dokitool-chrome-extension.zip": {
                    "sha256": "c" * 64,
                    "content_sha256": "1" * 64,
                    "logic_sha256": "2" * 64,
                },
            },
        }
        nested_target = {
            "extension_version": "0.1.13",
            "artifacts": {
                "dokitool": {"sha256": "d" * 64},
                "frontend-dist.tar.gz": {"sha256": "b" * 64},
                "dokitool-chrome-extension.zip": {
                    "sha256": "f" * 64,
                    "content_sha256": "1" * 64,
                    "logic_sha256": "2" * 64,
                },
            },
        }
        res_nested = MOD.classify_release_surface(
            ["frontend/tests/parser-contract.test.mjs"],
            prev_manifest=nested_prev,
            target_manifest=nested_target,
        )
        self.assertFalse(res_nested.fail_closed)
        self.assertFalse(res_nested.extension_zip)
        self.assertEqual(res_nested.stage2_browser_profile, "skip")
        self.assertIn("manifest:extension-content-zero-diff", res_nested.reasons)


if __name__ == "__main__":
    unittest.main()
