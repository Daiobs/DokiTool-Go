#!/usr/bin/env python3
"""Unit tests for scripts/release-change-surface.py."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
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
        self.assertTrue(empty_with_manifests.tokyo_backend)
        self.assertTrue(empty_with_manifests.frontend_static)
        self.assertEqual(empty_with_manifests.stage2_browser_profile, "full")

    def test_fail_closed_on_empty_or_invalid_paths_and_cli_stdin(self) -> None:
        empty = MOD.classify_release_surface([])
        self.assertTrue(empty.tokyo_backend)
        self.assertTrue(empty.frontend_static)
        self.assertEqual(empty.stage2_browser_profile, "full")

        bad = MOD.classify_release_surface(["../etc/passwd"])
        self.assertTrue(bad.tokyo_backend)
        self.assertEqual(bad.stage2_browser_profile, "full")

        # P1-1A: Empty --files-stdin with no SHAs MUST fail closed (never fail open)
        proc_empty = subprocess.run(
            [sys.executable, "-B", str(SCRIPT_PATH), "--files-stdin"],
            input="",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_empty.returncode, 0, msg=proc_empty.stderr)
        payload_empty = json.loads(proc_empty.stdout)
        self.assertTrue(payload_empty["tokyo_backend"])
        self.assertTrue(payload_empty["frontend_static"])
        self.assertEqual(payload_empty["stage2_browser_profile"], "full")

        # Malformed/missing --manifest emits fail-closed JSON and exits 1 (no traceback)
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
        self.assertTrue(payload_bad["tokyo_backend"])
        self.assertEqual(payload_bad["stage2_browser_profile"], "full")

        proc = subprocess.run(
            [sys.executable, "-B", str(SCRIPT_PATH), "--files-stdin"],
            input="scripts/prod-smoke/samples.json\nops/examples/dokitool-patrol.service.example\n",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["patrol_scripts"])
        self.assertTrue(payload["patrol_systemd_units"])
        self.assertFalse(payload["tokyo_backend"])
        self.assertEqual(payload["stage2_browser_profile"], "skip")


if __name__ == "__main__":
    unittest.main()
