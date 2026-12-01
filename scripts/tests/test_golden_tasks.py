"""SE-1 Permanent CI Gate: Hygiene, Structure, Media Probe & Offline Agent Invariants for Golden Fixtures/Tasks.

Full Draft 2020-12 JSON Schema + semantic validation is enforced unconditionally in
`scripts/test-unified-schema.py` (which runs in CI under the `jsonschema` validation venv)
and ALSO runs here whenever `jsonschema` is importable in the active interpreter.
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import re
import subprocess
import sys
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
GOLDEN_FIXTURES_DIR = REPO_ROOT / "tests" / "golden-fixtures"
GOLDEN_TASKS_CONTRACT = REPO_ROOT / "tests" / "golden-tasks" / "contract.json"
MEDIA_PROBE_SCRIPT = REPO_ROOT / "scripts" / "media-probe.mjs"
DOWNLOAD_FIXTURES_DIR = REPO_ROOT / "frontend" / "tests" / "fixtures" / "download"
AGENT_DIR = REPO_ROOT / "tools" / "dokitool-agent"

FORBIDDEN_PATTERNS = (
    re.compile(r"xsec_token\s*=", re.IGNORECASE),
    re.compile(r"owner_token\s*=", re.IGNORECASE),
    re.compile(r"bearer\s+[a-z0-9._-]{16,}", re.IGNORECASE),
    re.compile(r"/Users/"),
    re.compile(r"/home/"),
    re.compile(r"[A-Za-z]:\\Users\\"),
    re.compile(r"file://", re.IGNORECASE),
    re.compile(r"(?<![0-9A-Za-z.])(?:127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(?![0-9A-Za-z.])"),
)


def _try_load_full_validator():
    try:
        import jsonschema  # noqa: F401
    except ImportError:
        return None
    spec = importlib.util.spec_from_file_location(
        "validate_unified_schema",
        REPO_ROOT / "scripts" / "validate-unified-schema.py",
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _load_agent_api_client():
    agent_str = str(AGENT_DIR)
    if agent_str not in sys.path:
        sys.path.insert(0, agent_str)
    import api_client  # type: ignore

    return api_client


class GoldenContractAndProbeTests(unittest.TestCase):
    def test_all_golden_fixtures_hygiene_and_schema(self) -> None:
        vus = _try_load_full_validator()
        checked = 0
        for path in sorted(GOLDEN_FIXTURES_DIR.rglob("*.json")):
            raw_text = path.read_text("utf-8")
            rel = path.relative_to(REPO_ROOT)
            for pattern in FORBIDDEN_PATTERNS:
                self.assertIsNone(
                    pattern.search(raw_text),
                    f"Golden fixture {rel} matched forbidden pattern {pattern.pattern}",
                )
            doc = json.loads(raw_text)
            for key in ("media", "video_media", "album_media"):
                if key in doc:
                    media = doc[key]
                    self.assertNotIn("schema_version", media, f"{rel}[{key}] must not carry wire envelope schema_version")
                    self.assertNotIn("platform_name", media, f"{rel}[{key}] must not carry illegal platform_name")
                    for item in media.get("items") or []:
                        if "index" in item:
                            self.assertGreaterEqual(item["index"], 1, f"{rel}[{key}] index must be 1-based")
                    if vus is not None:
                        vus.validate({"schema_version": "1.0", "code": "OK", "data": media})
                    checked += 1
        self.assertGreaterEqual(checked, 8, "Expected >= 8 Unified-v1 media payloads in tests/golden-fixtures")

    def test_golden_tasks_contract_hygiene_structure_and_schema(self) -> None:
        vus = _try_load_full_validator()
        raw_text = GOLDEN_TASKS_CONTRACT.read_text("utf-8")
        for pattern in FORBIDDEN_PATTERNS:
            self.assertIsNone(
                pattern.search(raw_text),
                f"Golden tasks contract matched forbidden pattern {pattern.pattern}",
            )
        contract = json.loads(raw_text)
        self.assertEqual(contract.get("contract_version"), "1.0")
        tasks = contract.get("tasks") or []
        self.assertGreaterEqual(len(tasks), 6)

        seen_ids: set[str] = set()
        for task in tasks:
            tid = task["task_id"]
            self.assertNotIn(tid, seen_ids)
            seen_ids.add(tid)
            self.assertTrue(task.get("problem_ids"), f"{tid} must link to Problem Register IDs")
            surfaces = task.get("expected_surfaces") or {}
            for surface in ("web_only", "web_plus_mv3", "agent_cli_mcp"):
                self.assertIn(surface, surfaces, f"{tid} missing {surface} surface contract")
            env = task["envelope"]
            self.assertEqual(env.get("schema_version"), "1.0")
            self.assertEqual(env.get("code"), "OK")
            if vus is not None:
                vus.validate(env)

    def test_media_probe_distinguishes_silent_video_vs_audio_track(self) -> None:
        avc_proc = subprocess.run(
            ["node", str(MEDIA_PROBE_SCRIPT), str(DOWNLOAD_FIXTURES_DIR / "one-frame-avc.mp4")],
            check=True,
            capture_output=True,
            text=True,
        )
        avc = json.loads(avc_proc.stdout)
        self.assertTrue(avc["validFtyp"])
        self.assertTrue(avc["hasVideo"])
        self.assertFalse(avc["hasAudio"], "Silent H.264 MP4 MUST be flagged hasAudio=False (prevents false PASS)")

        m4a_proc = subprocess.run(
            ["node", str(MEDIA_PROBE_SCRIPT), str(DOWNLOAD_FIXTURES_DIR / "one-frame-audio.m4a")],
            check=True,
            capture_output=True,
            text=True,
        )
        m4a = json.loads(m4a_proc.stdout)
        self.assertTrue(m4a["validFtyp"])
        self.assertFalse(m4a["hasVideo"])
        self.assertTrue(m4a["hasAudio"])

    def test_agent_digest_offline_golden_invariants(self) -> None:
        api_client = _load_agent_api_client()
        contract = json.loads(GOLDEN_TASKS_CONTRACT.read_text("utf-8"))
        by_id = {t["task_id"]: t for t in contract["tasks"]}

        # 1. XHS 9-photo album retains description and strips raw CDN URLs
        xhs_digest = api_client.build_media_digest(by_id["xhs-album-9-photos"]["envelope"])
        self.assertIn("京都红叶季", xhs_digest.get("description", ""))
        self.assertNotIn("xhscdn.com/golden/", json.dumps(xhs_digest))
        self.assertEqual(xhs_digest.get("media_overview", {}).get("items_total"), 9)

        # 2. Douyin preserves description + published_at + zero raw CDN URLs
        dy_digest = api_client.build_media_digest(by_id["douyin-4k-and-bgm-audio"]["envelope"])
        self.assertIn("抖音原声", dy_digest.get("description", ""))
        self.assertEqual(dy_digest.get("published_at"), "2026-11-22T12:00:00Z")
        self.assertNotIn("douyinvod.com/golden/", json.dumps(dy_digest))

        # 3. Bilibili multi-P scope parity in Python api_client
        bili_data = by_id["bilibili-multip-scope-and-403-expiry"]["envelope"]["data"]
        self.assertTrue(api_client._attachment_matches_item("bilibili-audio-p300", "BV14J4114768-p300"))
        self.assertFalse(api_client._attachment_matches_item("bilibili-audio-p999", "BV14J4114768-p300"))
        self.assertFalse(api_client._attachment_matches_item("bilibili-audio-p1", "BV14J4114768-p10"))
        bili_digest = api_client.build_media_digest(by_id["bilibili-multip-scope-and-403-expiry"]["envelope"])
        self.assertEqual(bili_digest.get("platform"), "bilibili")
        self.assertEqual(len(bili_data["items"]), 1)


if __name__ == "__main__":
    unittest.main()
