#!/usr/bin/env python3
"""Offline unit tests for scripts/prod-smoke/patrol.py (zero external network)."""
from __future__ import annotations

import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

SMOKE_DIR = Path(__file__).resolve().parent
if str(SMOKE_DIR) not in sys.path:
    sys.path.insert(0, str(SMOKE_DIR))

import patrol  # noqa: E402
import smoke  # noqa: E402
import test_smoke  # noqa: E402


class PlatformPatrolTests(unittest.TestCase):
    def _run_cli(self, argv: list[str], clock: smoke.Clock | None = None) -> tuple[int, str, str]:
        out_buf, err_buf = io.StringIO(), io.StringIO()
        with patch("sys.stdout", out_buf), patch("sys.stderr", err_buf):
            rc = patrol.main(argv, clock=clock)
        return rc, out_buf.getvalue(), err_buf.getvalue()

    def test_patrol_runs_one_shot_and_merges_rolling_snapshot_preserving_last_ok(self) -> None:
        clock = test_smoke.FakeClock()
        calls: dict[str, int] = {}

        def handler(sample_url: str, _rec: dict):
            plat = "instagram" if "instagram.com" in sample_url else "bilibili"
            calls[plat] = calls.get(plat, 0) + 1
            if plat == "instagram":
                return 429, {
                    "schema_version": "1.0",
                    "code": "RATE_LIMITED",
                    "error": {"code": "RATE_LIMITED", "message": "upstream cooldown", "retryable": True},
                }
            return 200, test_smoke.make_envelope("bilibili")

        with tempfile.TemporaryDirectory() as td:
            snap_path = Path(td) / "patrol-snapshot.json"
            md_path = Path(td) / "patrol-summary.md"
            # Seed prior snapshot with douyin PASS and instagram previously PASS
            seed = {
                "schema_version": "1.0",
                "patrol_version": 1,
                "generated_at_utc": "2026-11-14T05:00:00Z",
                "target_host": "snap.dokitool.com",
                "source": "patrol",
                "summary": {"total": 2, "pass": 2, "warn": 0, "sample_stale": 0, "fail": 0, "skip": 0},
                "platforms": [
                    {
                        "id": "douyin",
                        "tier": "tier_a",
                        "status": "PASS",
                        "http_status": 200,
                        "code": "OK",
                        "latency_ms": 620,
                        "last_verified_at": "2026-11-14T05:00:00Z",
                        "last_ok_at": "2026-11-14T05:00:00Z",
                        "consecutive_failures": 0,
                        "source": "patrol",
                        "note": "items=1",
                    },
                    {
                        "id": "instagram",
                        "tier": "tier_a",
                        "status": "PASS",
                        "http_status": 200,
                        "code": "OK",
                        "latency_ms": 910,
                        "last_verified_at": "2026-11-14T05:00:00Z",
                        "last_ok_at": "2026-11-14T05:00:00Z",
                        "consecutive_failures": 0,
                        "source": "patrol",
                        "note": "items=1",
                    },
                ],
            }
            snap_path.write_text(json.dumps(seed), encoding="utf-8")

            with test_smoke.FakeDokiServer(clock) as srv:
                srv.custom_parse_handler = handler
                rc, out, err = self._run_cli(
                    [
                        "--base-url", srv.base_url,
                        "--platforms", "bilibili,instagram",
                        "--snapshot", str(snap_path),
                        "--out", str(snap_path),
                        "--md-out", str(md_path),
                    ],
                    clock=clock,
                )
            self.assertEqual(rc, 0, msg=err or out)
            # Strictly 1-shot per platform (zero retries on 429!)
            self.assertEqual(calls, {"bilibili": 1, "instagram": 1})

            merged = json.loads(snap_path.read_text(encoding="utf-8"))
            self.assertEqual(merged["patrol_version"], 1)
            self.assertEqual(merged["summary"]["total"], 3)
            self.assertEqual(merged["summary"]["pass"], 2)
            self.assertEqual(merged["summary"]["fail"], 1)

            by_id = {p["id"]: p for p in merged["platforms"]}
            # Untouched douyin preserved from prior snapshot
            self.assertEqual(by_id["douyin"]["last_ok_at"], "2026-11-14T05:00:00Z")
            # Newly patrolled bilibili PASS
            self.assertEqual(by_id["bilibili"]["status"], "PASS")
            self.assertEqual(by_id["bilibili"]["consecutive_failures"], 0)
            # Failed instagram preserves last_ok_at and increments consecutive_failures
            self.assertEqual(by_id["instagram"]["status"], "FAIL")
            self.assertEqual(by_id["instagram"]["last_ok_at"], "2026-11-14T05:00:00Z")
            self.assertEqual(by_id["instagram"]["consecutive_failures"], 1)
            self.assertTrue(md_path.exists())
            smoke.verify_redacted_output(md_path.read_text(encoding="utf-8"))

    def test_import_smoke_report_and_fail_on_error(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            smoke_json = Path(td) / "smoke.json"
            out_json = Path(td) / "patrol.json"
            smoke_json.write_text(
                json.dumps(
                    {
                        "schema_version": "1.0",
                        "generated_at_utc": "2026-11-29T08:00:00Z",
                        "target_host": "snap.dokitool.com",
                        "passed": False,
                        "summary": {"total": 2, "pass": 1, "warn": 0, "sample_stale": 0, "fail": 1, "skip": 0},
                        "checks": [
                            {
                                "id": "platform:douyin",
                                "group": "all_platforms",
                                "status": "PASS",
                                "http_status": 200,
                                "code": "OK",
                                "elapsed_ms": 512,
                                "retry_count": 0,
                                "media_hostnames": ["v26-cold.douyinvod.com"],
                                "note": "items=1",
                            },
                            {
                                "id": "platform:weibo",
                                "group": "all_platforms",
                                "status": "FAIL",
                                "http_status": 502,
                                "code": "UPSTREAM_UNAVAILABLE",
                                "elapsed_ms": 1400,
                                "retry_count": 0,
                                "media_hostnames": [],
                                "note": "temporary error",
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            rc, out, err = self._run_cli(
                [
                    "--import-smoke", str(smoke_json),
                    "--source", "smoke",
                    "--out", str(out_json),
                    "--fail-on-error",
                ]
            )
            self.assertEqual(rc, 1)
            self.assertEqual(err, "")
            saved = json.loads(out_json.read_text(encoding="utf-8"))
            self.assertEqual(saved["source"], "smoke")
            self.assertEqual(saved["summary"]["pass"], 1)
            self.assertEqual(saved["summary"]["fail"], 1)

    def test_cross_language_constraints_cjk_utf8_loopback_host_and_bounds(self) -> None:
        # 1. CJK note > 240 UTF-8 bytes must truncate cleanly to <= 220 UTF-8 bytes without splitting codepoints
        long_cjk = "上游公开样本返回内容不可用提示需要人工检查并更新样例链接" * 8
        self.assertGreater(len(long_cjk.encode("utf-8")), 240)
        truncated = patrol._sanitize_note(long_cjk)
        self.assertLessEqual(len(truncated.encode("utf-8")), 220)
        self.assertEqual(truncated.encode("utf-8").decode("utf-8"), truncated)

        # 2. Loopback/IP/redacted target_host normalizes to empty string for Go patrolHostRe parity
        self.assertEqual(patrol._sanitize_target_host("<ip-redacted>"), "")
        self.assertEqual(patrol._sanitize_target_host("203.0.113.42"), "")
        self.assertEqual(patrol._sanitize_target_host("127.0.0.1"), "")
        self.assertEqual(patrol._sanitize_target_host("snap.dokitool.com"), "snap.dokitool.com")

        # 3. Latency clamped to 300000 and >64 merged platforms rejected fail-closed
        too_many = {
            f"plat_{i}": {
                "id": f"plat_{i}", "tier": "tier_b", "status": "PASS",
                "http_status": 200, "code": "OK", "latency_ms": 100,
                "last_verified_at": "2026-11-29T08:00:00Z", "last_ok_at": "2026-11-29T08:00:00Z",
                "consecutive_failures": 0, "source": "patrol", "note": "",
            }
            for i in range(64)
        }
        with self.assertRaises(patrol.PatrolError):
            patrol.merge_patrol_snapshot(
                too_many,
                [{
                    "id": "plat_65", "tier": "tier_b", "status": "PASS",
                    "http_status": 200, "code": "OK", "latency_ms": 999999,
                    "observed_at": "2026-11-29T08:00:00Z", "source": "patrol", "note": "",
                }],
                generated_at_utc="2026-11-29T08:00:00Z",
                target_host="snap.dokitool.com",
                source="patrol",
            )

        # 4. Oversized --snapshot and symlink --import-smoke rejected fail-closed
        with tempfile.TemporaryDirectory() as td:
            big = Path(td) / "big.json"
            big.write_bytes(b" " * (patrol.MAX_PATROL_SNAPSHOT_BYTES + 16))
            with self.assertRaises(patrol.PatrolError):
                patrol.load_existing_snapshot(big)

            real_smoke = Path(td) / "real.json"
            real_smoke.write_text("{}", encoding="utf-8")
            sym_smoke = Path(td) / "sym.json"
            sym_smoke.symlink_to(real_smoke)
            rc, _out, err = self._run_cli(["--import-smoke", str(sym_smoke)])
            self.assertEqual(rc, 1)
            self.assertIn("patrol error", err)


if __name__ == "__main__":
    unittest.main()
