"""Unit tests for external monitoring VPS offload (--trusted-actor and --local-state)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_module(name: str, rel_path: str):
    spec = importlib.util.spec_from_file_location(name, REPO_ROOT / rel_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


canary = _load_module("check_upstream_canary_vps", "scripts/check-upstream-canary.py")
watch = _load_module("check_upstream_updates_vps", "scripts/check-upstream-updates.py")


class _StubCanaryAPI:
    def __init__(self, issues=None, comments=None):
        self._issues = list(issues or [])
        self._comments = list(comments or [])
        self.calls = []
        self.created = []

    def items(self, path: str):
        self.calls.append(("GET", path))
        if "/comments" in path:
            return list(self._comments)
        return list(self._issues)

    def get(self, path: str):
        self.calls.append(("GET", path))
        raise AssertionError(f"unexpected GitHub Actions runs query when --local-state is used: {path}")

    def request(self, method: str, path: str, payload=None):
        self.calls.append((method, path))
        if method == "POST" and path.endswith("/issues"):
            self.created.append(payload)
            return {"number": 999}, {}
        return {}, {}


class UpstreamVpsOffloadTest(unittest.TestCase):
    def _sample_deno(self, ok: bool):
        return {
            "ok": ok,
            "status": "ok" if ok else "outage",
            "tv_ok": ok,
            "main_ok": ok,
            "tv_error_code": "" if ok else "TV_ERR",
            "main_error_code": "" if ok else "MAIN_ERR",
            "discovery_error_code": "",
            "report_error": "",
            "player_id": "deadbeef",
            "deno_version": "2.9.8",
            "elapsed_ms": 120,
        }

    def _sample_smoke(self, ok: bool):
        return {
            "ok": ok,
            "checks": [
                {
                    "id": "platforms",
                    "group": "platforms",
                    "status": "PASS" if ok else "FAIL",
                    "http_status": 200 if ok else 503,
                    "code": "OK" if ok else "UPSTREAM_UNAVAILABLE",
                    "elapsed_ms": 50,
                }
            ],
            "failed_checks": [] if ok else [
                {
                    "id": "platforms",
                    "group": "platforms",
                    "status": "FAIL",
                    "http_status": 503,
                    "code": "UPSTREAM_UNAVAILABLE",
                    "elapsed_ms": 50,
                }
            ],
        }

    def test_trusted_actor_validation_and_default_bot_boundary(self) -> None:
        self.assertEqual(canary.resolve_trusted_actor(None), "github-actions[bot]")
        self.assertEqual(canary.resolve_trusted_actor("dokitool-ops"), "dokitool-ops")
        self.assertEqual(watch.resolve_trusted_actor(None), "github-actions[bot]")
        self.assertEqual(watch.resolve_trusted_actor("dokitool-ops"), "dokitool-ops")

        # Default github-actions[bot] strictly requires type == "Bot"
        self.assertTrue(canary.is_bot({"user": {"login": "github-actions[bot]", "type": "Bot"}}))
        self.assertFalse(canary.is_bot({"user": {"login": "github-actions[bot]", "type": "User"}}))
        # Explicit operator/machine login matches User or Bot
        self.assertTrue(
            canary.is_bot({"user": {"login": "dokitool-ops", "type": "User"}}, trusted_actor="dokitool-ops")
        )
        self.assertFalse(
            canary.is_bot({"user": {"login": "attacker", "type": "User"}}, trusted_actor="dokitool-ops")
        )
        self.assertTrue(
            watch.is_bot({"user": {"login": "dokitool-ops", "type": "User"}}, trusted_actor="dokitool-ops")
        )
        for bad in ("-bad", "has space", "foo/bar", "a" * 60):
            with self.assertRaises(canary.CanaryError):
                canary.resolve_trusted_actor(bad)
            with self.assertRaises(watch.WatchError):
                watch.resolve_trusted_actor(bad)

    def test_canary_local_state_debounce_and_recovery_without_actions_api(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "canary-state.json"
            api = _StubCanaryAPI()

            # 1st failure -> suppressed by debounce (threshold=2), writes streak=1 locally, zero Actions API calls
            r1 = canary.evaluate_and_apply(
                deno=self._sample_deno(False),
                smoke=self._sample_smoke(True),
                api=api,
                debounce_threshold=2,
                trusted_actor="dokitool-ops",
                local_state_path=state_path,
            )
            self.assertEqual(r1["action"], "suppressed_debounce")
            self.assertEqual(r1["consecutive_failures"], 1)
            self.assertEqual(len(api.created), 0)
            persisted1 = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertEqual(persisted1["status"], "failing")
            self.assertEqual(persisted1["consecutive_failures"], 1)

            # 2nd consecutive failure -> streak=2 hits threshold and creates Issue cleanly
            r2 = canary.evaluate_and_apply(
                deno=self._sample_deno(False),
                smoke=self._sample_smoke(True),
                api=api,
                debounce_threshold=2,
                trusted_actor="dokitool-ops",
                local_state_path=state_path,
            )
            self.assertEqual(r2["action"], "issue_created")
            self.assertEqual(r2["consecutive_failures"], 2)
            self.assertEqual(len(api.created), 1)
            self.assertTrue(any("creator=dokitool-ops" in p for _, p in api.calls))

            # Recovery -> resets local streak to 0
            r3 = canary.evaluate_and_apply(
                deno=self._sample_deno(True),
                smoke=self._sample_smoke(True),
                api=api,
                debounce_threshold=2,
                trusted_actor="dokitool-ops",
                local_state_path=state_path,
            )
            self.assertEqual(r3["action"], "healthy_noop")
            persisted3 = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertEqual(persisted3["status"], "ok")
            self.assertEqual(persisted3["consecutive_failures"], 0)

    def test_ops_example_templates_exist_and_contain_zero_secrets(self) -> None:
        templates = [
            "ops/examples/shanghai-resolver.service.example",
            "ops/examples/shanghai-resolver.env.example",
            "ops/examples/dokitool-upstream-monitor.service.example",
            "ops/examples/dokitool-upstream-monitor.timer.example",
            "ops/examples/dokitool-sandbox.conf.example",
        ]
        for rel in templates:
            text = (REPO_ROOT / rel).read_text(encoding="utf-8")
            self.assertTrue(len(text.strip()) > 0, rel)
            self.assertNotIn("/" + "Users/", text, rel)
            self.assertNotIn("gh" + "p_", text, rel)
            self.assertNotIn("github_" + "pat_", text, rel)


if __name__ == "__main__":
    unittest.main()
