#!/usr/bin/env python3
"""Offline unit tests for scripts/prod-smoke/patrol.py (zero external network)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
try:
    import grp
except ImportError:
    grp = None  # type: ignore[assignment]
import io
import json
import os
from pathlib import Path
import socket
import stat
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

    def test_multi_cycle_inplace_history_inheritance_and_lock_guards(self) -> None:
        clock = test_smoke.FakeClock()
        base_utc = datetime(2026, 11, 15, 5, 0, 0, tzinfo=timezone.utc)
        clock.utc_now_fn = lambda: base_utc + timedelta(seconds=int(clock.current - 1000.0))
        outcome = {"instagram": "PASS"}

        def handler(sample_url: str, _rec: dict):
            if "instagram.com" in sample_url:
                if outcome["instagram"] == "PASS":
                    return 200, test_smoke.make_envelope("instagram")
                return 429, {
                    "schema_version": "1.0",
                    "code": "RATE_LIMITED",
                    "error": {"code": "RATE_LIMITED", "message": "cooldown", "retryable": True},
                }
            return 200, test_smoke.make_envelope("bilibili")

        with tempfile.TemporaryDirectory() as td:
            snap = Path(td) / "patrol-snapshot.json"
            with test_smoke.FakeDokiServer(clock) as srv:
                srv.custom_parse_handler = handler
                # Cycle 1: bilibili + instagram PASS
                rc1, _, err1 = self._run_cli(
                    ["--base-url", srv.base_url, "--platforms", "bilibili,instagram", "--snapshot", str(snap), "--out", str(snap), "--format", "none"],
                    clock=clock,
                )
                self.assertEqual(rc1, 0, msg=err1)
                snap1 = json.loads(snap.read_text(encoding="utf-8"))
                ig1 = {p["id"]: p for p in snap1["platforms"]}["instagram"]
                self.assertEqual(ig1["status"], "PASS")
                self.assertEqual(ig1["consecutive_failures"], 0)
                first_ok_at = ig1["last_ok_at"]
                self.assertTrue(first_ok_at)

                # Cycle 2: instagram FAIL -> preserves first_ok_at, consecutive_failures == 1, preserves bilibili
                clock.advance(60.0)
                outcome["instagram"] = "FAIL"
                rc2, _, err2 = self._run_cli(
                    ["--base-url", srv.base_url, "--platforms", "instagram", "--snapshot", str(snap), "--out", str(snap), "--format", "none"],
                    clock=clock,
                )
                self.assertEqual(rc2, 0, msg=err2)
                snap2 = json.loads(snap.read_text(encoding="utf-8"))
                by2 = {p["id"]: p for p in snap2["platforms"]}
                self.assertIn("bilibili", by2)
                self.assertEqual(by2["instagram"]["last_ok_at"], first_ok_at)
                self.assertEqual(by2["instagram"]["consecutive_failures"], 1)

                # Cycle 3: instagram FAIL again -> consecutive_failures == 2, still preserves first_ok_at
                clock.advance(60.0)
                rc3, _, err3 = self._run_cli(
                    ["--base-url", srv.base_url, "--platforms", "instagram", "--snapshot", str(snap), "--out", str(snap), "--format", "none"],
                    clock=clock,
                )
                self.assertEqual(rc3, 0, msg=err3)
                by3 = {p["id"]: p for p in json.loads(snap.read_text(encoding="utf-8"))["platforms"]}
                self.assertEqual(by3["instagram"]["last_ok_at"], first_ok_at)
                self.assertEqual(by3["instagram"]["consecutive_failures"], 2)

                # Cycle 4: instagram recovers -> consecutive_failures resets to 0 and last_ok_at updates
                clock.advance(60.0)
                outcome["instagram"] = "PASS"
                rc4, _, err4 = self._run_cli(
                    ["--base-url", srv.base_url, "--platforms", "instagram", "--snapshot", str(snap), "--out", str(snap), "--format", "none"],
                    clock=clock,
                )
                self.assertEqual(rc4, 0, msg=err4)
                by4 = {p["id"]: p for p in json.loads(snap.read_text(encoding="utf-8"))["platforms"]}
                self.assertEqual(by4["instagram"]["status"], "PASS")
                self.assertEqual(by4["instagram"]["consecutive_failures"], 0)
                self.assertNotEqual(by4["instagram"]["last_ok_at"], first_ok_at)

            # Reject symlink at --out and symlink at sibling .lock file
            sym_out = Path(td) / "sym-out.json"
            sym_out.symlink_to(snap)
            with self.assertRaises(patrol.PatrolError):
                patrol.write_atomic_utf8(sym_out, "{}\n")

            if patrol.fcntl is not None:
                locked_out = Path(td) / "locked-target.json"
                real_dummy = Path(td) / "dummy"
                real_dummy.write_text("", encoding="utf-8")
                sym_lock = Path(td) / f".{locked_out.name}.lock"
                sym_lock.symlink_to(real_dummy)
                with self.assertRaises(patrol.PatrolError):
                    with patrol._patrol_write_lock(locked_out):
                        pass

    def test_concurrent_midprobe_snapshot_update_is_preserved_under_lock(self) -> None:
        clock = test_smoke.FakeClock()
        with tempfile.TemporaryDirectory() as td:
            snap = Path(td) / "patrol-snapshot.json"
            injected = False

            def handler(_sample_url: str, _rec: dict):
                nonlocal injected
                if not injected:
                    injected = True
                    # Simulate a concurrent release --import-smoke committing douyin mid-probe
                    seed_doc = {
                        "schema_version": "1.0",
                        "patrol_version": 1,
                        "generated_at_utc": "2026-11-29T08:05:00Z",
                        "target_host": "snap.dokitool.com",
                        "source": "smoke",
                        "summary": {"total": 1, "pass": 1, "warn": 0, "sample_stale": 0, "fail": 0, "skip": 0},
                        "platforms": [{
                            "id": "douyin",
                            "tier": "tier_a",
                            "status": "PASS",
                            "http_status": 200,
                            "code": "OK",
                            "latency_ms": 420,
                            "last_verified_at": "2026-11-29T08:05:00Z",
                            "last_ok_at": "2026-11-29T08:05:00Z",
                            "consecutive_failures": 0,
                            "source": "smoke",
                            "note": "items=1",
                        }],
                    }
                    patrol.write_atomic_utf8(snap, json.dumps(seed_doc) + "\n")
                return 200, test_smoke.make_envelope("bilibili")

            with test_smoke.FakeDokiServer(clock) as srv:
                srv.custom_parse_handler = handler
                rc, _, err = self._run_cli(
                    ["--base-url", srv.base_url, "--platforms", "bilibili", "--snapshot", str(snap), "--out", str(snap), "--format", "none"],
                    clock=clock,
                )
            self.assertEqual(rc, 0, msg=err)
            by_id = {p["id"]: p for p in json.loads(snap.read_text(encoding="utf-8"))["platforms"]}
            self.assertIn("douyin", by_id)
            self.assertIn("bilibili", by_id)
            self.assertEqual(by_id["douyin"]["source"], "smoke")

    def test_ops_systemd_closed_loop_and_actions_no_duplicate_schedule(self) -> None:
        repo_root = SMOKE_DIR.parent.parent
        wf_text = (repo_root / ".github" / "workflows" / "platform-patrol.yml").read_text(encoding="utf-8")
        self.assertIn("workflow_dispatch:", wf_text)
        self.assertNotIn("\n  schedule:", wf_text)
        self.assertNotIn("cron:", wf_text)

        svc_text = (repo_root / "ops" / "examples" / "dokitool-patrol.service.example").read_text(encoding="utf-8")
        svc_body = svc_text.split("[Unit]", 1)[1]
        self.assertIn("User=dokitool-patrol", svc_body)
        self.assertIn("Group=dokitool-patrol", svc_body)
        self.assertIn("UMask=0027", svc_body)
        self.assertIn("StateDirectory=dokitool-patrol", svc_body)
        self.assertIn("StateDirectoryMode=0750", svc_body)
        self.assertIn("--out-mode 0640", svc_body)
        self.assertIn("--snapshot /var/lib/dokitool-patrol/patrol-snapshot.json", svc_body)
        self.assertIn("--out /var/lib/dokitool-patrol/patrol-snapshot.json", svc_body)
        self.assertIn("ProtectSystem=strict", svc_body)
        self.assertIn("ReadWritePaths=/var/lib/dokitool-patrol", svc_body)
        self.assertIn("InaccessiblePaths=-/etc/dokitool -/etc/dokitool-go -/var/lib/dokitool", svc_body)
        self.assertIn("CapabilityBoundingSet=", svc_body)
        self.assertNotIn("EnvironmentFile", svc_text)
        self.assertNotIn("owner.env", svc_body)

        tmr_text = (repo_root / "ops" / "examples" / "dokitool-patrol.timer.example").read_text(encoding="utf-8")
        self.assertIn("OnCalendar=", tmr_text)
        self.assertIn("Persistent=true", tmr_text)
        self.assertIn("Unit=dokitool-patrol.service", tmr_text)

    @unittest.skipIf(os.name != "posix", "POSIX file mode tests require POSIX")
    def test_out_mode_0640_overrides_restrictive_umask_while_lock_stays_0600(self) -> None:
        clock = test_smoke.FakeClock()
        with tempfile.TemporaryDirectory() as td:
            patrol_dir = Path(td) / "patrol"
            patrol_dir.mkdir(mode=0o750)
            snap_default = patrol_dir / "default.json"
            snap_shared = patrol_dir / "shared.json"
            prev_umask = os.umask(0o077)
            try:
                with test_smoke.FakeDokiServer(clock) as srv:
                    rc_def, _, err_def = self._run_cli(
                        [
                            "--base-url", srv.base_url,
                            "--platforms", "bilibili",
                            "--out", str(snap_default),
                            "--format", "none",
                        ],
                        clock=clock,
                    )
                    self.assertEqual(rc_def, 0, msg=err_def)
                    self.assertEqual(stat.S_IMODE(snap_default.stat().st_mode), 0o600)

                    rc_grp, _, err_grp = self._run_cli(
                        [
                            "--base-url", srv.base_url,
                            "--platforms", "bilibili",
                            "--out", str(snap_shared),
                            "--out-mode", "0640",
                            "--format", "none",
                        ],
                        clock=clock,
                    )
                    self.assertEqual(rc_grp, 0, msg=err_grp)
                    self.assertEqual(stat.S_IMODE(snap_shared.stat().st_mode), 0o640)
                    lock_path = patrol_dir / f".{snap_shared.name}.lock"
                    self.assertTrue(lock_path.exists())
                    self.assertEqual(stat.S_IMODE(lock_path.stat().st_mode), 0o600)
            finally:
                os.umask(prev_umask)

        # Reject disallowed modes fail-closed (both function-level and CLI argparse).
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(patrol.PatrolError):
                patrol.write_atomic_utf8(Path(td) / "bad.json", "{}\n", file_mode=0o644)
            with self.assertRaises(SystemExit) as ctx:
                self._run_cli(["--out-mode", "0666"])
            self.assertEqual(ctx.exception.code, 2)

    def test_preflight_verifies_network_snapshot_and_permissions_without_mutating_snapshot(self) -> None:
        clock = test_smoke.FakeClock()
        with tempfile.TemporaryDirectory() as td:
            patrol_dir = Path(td) / "patrol"
            patrol_dir.mkdir(mode=0o750)
            if os.name == "posix":
                os.chmod(patrol_dir, 0o750)
            snap = patrol_dir / "patrol-snapshot.json"
            original_payload = json.dumps(
                {
                    "schema_version": "1.0",
                    "patrol_version": 1,
                    "generated_at_utc": "2026-11-29T10:00:00Z",
                    "target_host": "snap.dokitool.com",
                    "source": "smoke",
                    "summary": {"total": 1, "pass": 1, "warn": 0, "sample_stale": 0, "fail": 0, "skip": 0},
                    "platforms": [
                        {
                            "id": "douyin",
                            "tier": "tier_a",
                            "status": "PASS",
                            "http_status": 200,
                            "code": "OK",
                            "latency_ms": 500,
                            "last_verified_at": "2026-11-29T10:00:00Z",
                            "last_ok_at": "2026-11-29T10:00:00Z",
                            "consecutive_failures": 0,
                            "source": "smoke",
                            "note": "items=1",
                        }
                    ],
                },
                indent=2,
            ) + "\n"
            snap.write_text(original_payload, encoding="utf-8")

            parse_calls = 0

            def fail_if_parse_called(_sample_url: str, _rec: dict):
                nonlocal parse_calls
                parse_calls += 1
                raise AssertionError("preflight must never call /api/parse")

            argv = [
                "--preflight",
                "--out-mode", "0640",
                "--snapshot", str(snap),
                "--out", str(snap),
            ]
            if os.name == "posix" and grp is not None:
                cur_group = grp.getgrgid(os.stat(patrol_dir).st_gid).gr_name
                argv.extend(["--expect-group", cur_group])

            with test_smoke.FakeDokiServer(clock) as srv:
                srv.custom_parse_handler = fail_if_parse_called
                rc, out, err = self._run_cli(["--base-url", srv.base_url, *argv], clock=clock)

            self.assertEqual(rc, 0, msg=err or out)
            self.assertEqual(parse_calls, 0, "preflight must send zero /api/parse upstream requests")
            report = json.loads(out)
            self.assertTrue(report["preflight"])
            self.assertTrue(report["passed"])
            self.assertTrue(report["checks"]["network"]["ok"])
            self.assertTrue(report["checks"]["snapshot"]["ok"])
            self.assertEqual(report["checks"]["snapshot"]["platform_count"], 1)
            self.assertTrue(report["checks"]["output"]["ok"])
            if os.name == "posix":
                self.assertEqual(report["checks"]["output"]["probe_mode"], "0640")
                self.assertTrue(report["checks"]["output"]["group_readable"])
            # Real snapshot content must remain byte-for-byte untouched and no temp probe files left behind.
            self.assertEqual(snap.read_text(encoding="utf-8"), original_payload)
            leftovers = [p.name for p in patrol_dir.iterdir() if ".preflight." in p.name]
            self.assertEqual(leftovers, [])
            smoke.verify_redacted_output(out)
            self.assertNotIn(str(patrol_dir), out)

    def test_preflight_catches_connection_refused_dir_perms_and_flag_conflicts(self) -> None:
        clock = test_smoke.FakeClock()
        # 1. Closed local port simulates nftables reject / Connection refused.
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        closed_port = sock.getsockname()[1]
        sock.close()

        rc_refused, out_refused, _ = self._run_cli(
            ["--preflight", "--base-url", f"http://127.0.0.1:{closed_port}", "--timeout", "1.0"],
            clock=clock,
        )
        self.assertEqual(rc_refused, 1)
        rep_refused = json.loads(out_refused)
        self.assertFalse(rep_refused["passed"])
        self.assertFalse(rep_refused["checks"]["network"]["ok"])
        self.assertEqual(rep_refused["checks"]["network"]["code"], "NETWORK_ERROR")
        smoke.verify_redacted_output(out_refused)

        # 2. --preflight + --import-smoke rejected fail-closed.
        with tempfile.TemporaryDirectory() as td:
            dummy = Path(td) / "smoke.json"
            dummy.write_text("{}", encoding="utf-8")
            rc_conflict, _, err_conflict = self._run_cli(["--preflight", "--import-smoke", str(dummy)])
            self.assertEqual(rc_conflict, 1)
            self.assertIn("cannot be combined", err_conflict)

            # 3. 0700 parent dir with --out-mode 0640 must fail closed on POSIX (reader group cannot traverse).
            if os.name == "posix":
                strict_dir = Path(td) / "strict700"
                strict_dir.mkdir(mode=0o700)
                os.chmod(strict_dir, 0o700)
                with test_smoke.FakeDokiServer(clock) as srv:
                    rc_dir, out_dir, _ = self._run_cli(
                        [
                            "--preflight",
                            "--base-url", srv.base_url,
                            "--out-mode", "0640",
                            "--out", str(strict_dir / "patrol-snapshot.json"),
                        ],
                        clock=clock,
                    )
                self.assertEqual(rc_dir, 1)
                rep_dir = json.loads(out_dir)
                self.assertFalse(rep_dir["passed"])
                self.assertFalse(rep_dir["checks"]["output"]["ok"])
                self.assertIn("traverse", rep_dir["checks"]["output"]["note"])
                self.assertNotIn(str(strict_dir), out_dir)

                # 4. Nonexistent --expect-group fails closed without leaking local path.
                good_dir = Path(td) / "good750"
                good_dir.mkdir(mode=0o750)
                os.chmod(good_dir, 0o750)
                with test_smoke.FakeDokiServer(clock) as srv:
                    rc_grp, out_grp, _ = self._run_cli(
                        [
                            "--preflight",
                            "--base-url", srv.base_url,
                            "--out-mode", "0640",
                            "--expect-group", "nonexistent_dokitool_group_xyz",
                            "--out", str(good_dir / "patrol-snapshot.json"),
                        ],
                        clock=clock,
                    )
                self.assertEqual(rc_grp, 1)
                rep_grp = json.loads(out_grp)
                self.assertFalse(rep_grp["checks"]["output"]["ok"])
                self.assertIn("does not exist", rep_grp["checks"]["output"]["note"])
                self.assertNotIn(str(good_dir), out_grp)

    def test_patrol_prunes_retired_platforms_not_in_samples_while_preserving_active_history(self) -> None:
        clock = test_smoke.FakeClock()

        def handler(sample_url: str, _rec: dict):
            return 200, test_smoke.make_envelope("bilibili")

        with tempfile.TemporaryDirectory() as td:
            snap_path = Path(td) / "patrol-snapshot.json"
            seed = {
                "schema_version": "1.0",
                "patrol_version": 1,
                "generated_at_utc": "2026-11-29T08:00:00Z",
                "target_host": "snap.dokitool.com",
                "source": "patrol",
                "summary": {"total": 3, "pass": 2, "warn": 0, "sample_stale": 0, "fail": 1, "skip": 0},
                "platforms": [
                    {
                        "id": "douyin",
                        "tier": "tier_a",
                        "status": "PASS",
                        "http_status": 200,
                        "code": "OK",
                        "latency_ms": 500,
                        "last_verified_at": "2026-11-29T08:00:00Z",
                        "last_ok_at": "2026-11-29T08:00:00Z",
                        "consecutive_failures": 0,
                        "source": "patrol",
                        "note": "items=1",
                    },
                    {
                        "id": "soundcloud",
                        "tier": "tier_b",
                        "status": "PASS",
                        "http_status": 200,
                        "code": "OK",
                        "latency_ms": 800,
                        "last_verified_at": "2026-11-29T08:00:00Z",
                        "last_ok_at": "2026-11-29T08:00:00Z",
                        "consecutive_failures": 0,
                        "source": "patrol",
                        "note": "items=1",
                    },
                    {
                        "id": "reddit",
                        "tier": "tier_b",
                        "status": "FAIL",
                        "http_status": 403,
                        "code": "UPSTREAM_BLOCKED",
                        "latency_ms": 1100,
                        "last_verified_at": "2026-11-29T08:00:00Z",
                        "last_ok_at": None,
                        "consecutive_failures": 4,
                        "source": "patrol",
                        "note": "legacy strong-cookie sample",
                    },
                ],
            }
            snap_path.write_text(json.dumps(seed), encoding="utf-8")

            with test_smoke.FakeDokiServer(clock) as srv:
                srv.custom_parse_handler = handler
                rc, out, err = self._run_cli(
                    [
                        "--base-url", srv.base_url,
                        "--platforms", "bilibili",
                        "--snapshot", str(snap_path),
                        "--out", str(snap_path),
                    ],
                    clock=clock,
                )
            self.assertEqual(rc, 0, msg=err or out)
            merged = json.loads(snap_path.read_text(encoding="utf-8"))
            by_id = {p["id"]: p for p in merged["platforms"]}
            self.assertNotIn("reddit", by_id)
            self.assertIn("douyin", by_id)
            self.assertIn("soundcloud", by_id)
            self.assertIn("bilibili", by_id)
            self.assertEqual(merged["summary"]["fail"], 0)
            self.assertEqual(merged["summary"]["pass"], 3)

            # Also verify --import-smoke skips retired platforms from historical smoke reports
            old_smoke = Path(td) / "old-smoke.json"
            old_smoke.write_text(
                json.dumps(
                    {
                        "schema_version": "1.0",
                        "generated_at_utc": "2026-11-29T09:00:00Z",
                        "target_host": "snap.dokitool.com",
                        "passed": False,
                        "summary": {"total": 2, "pass": 1, "warn": 0, "sample_stale": 0, "fail": 1, "skip": 0},
                        "checks": [
                            {
                                "id": "tier_b:dailymotion",
                                "group": "tier_b_platforms",
                                "status": "PASS",
                                "http_status": 200,
                                "code": "OK",
                                "elapsed_ms": 420,
                                "note": "items=1",
                            },
                            {
                                "id": "tier_b:reddit",
                                "group": "tier_b_platforms",
                                "status": "FAIL",
                                "http_status": 403,
                                "code": "UPSTREAM_BLOCKED",
                                "elapsed_ms": 950,
                                "note": "legacy sample",
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            rc_imp, out_imp, err_imp = self._run_cli(
                [
                    "--import-smoke", str(old_smoke),
                    "--source", "smoke",
                    "--snapshot", str(snap_path),
                    "--out", str(snap_path),
                ],
                clock=clock,
            )
            self.assertEqual(rc_imp, 0, msg=err_imp or out_imp)
            imported = json.loads(snap_path.read_text(encoding="utf-8"))
            imp_ids = {p["id"] for p in imported["platforms"]}
            self.assertNotIn("reddit", imp_ids)
            self.assertIn("dailymotion", imp_ids)
            self.assertEqual(imported["summary"]["fail"], 0)

    def test_patrol_sends_dedicated_patrol_user_agent(self) -> None:
        import http.server
        import threading

        seen_uas: list[str] = []

        class _UAHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:  # noqa: N802
                seen_uas.append(self.headers.get("User-Agent", ""))
                body = json.dumps(
                    {
                        "schema_version": "1.0",
                        "code": "OK",
                        "data": {
                            "platforms": [
                                {"id": "douyin", "name": "抖音", "site_url": "https://www.douyin.com/", "icon": "/platforms/douyin.png", "capabilities": ["video"]}
                            ]
                        },
                    }
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _UAHandler)
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{srv.server_address[1]}"
            samples = {
                "expected_platforms": ["douyin"],
                "platforms": {},
                "tier_b_platforms": {},
            }
            passed, _report = patrol.run_preflight(
                base_url=base,
                samples=samples,
                snapshot_path=None,
                out_path=None,
                out_mode=0o600,
                expect_group=None,
                timeout=5.0,
            )
            self.assertTrue(passed)
            self.assertTrue(seen_uas, "expected at least one preflight request")
            self.assertTrue(all(ua == patrol.PATROL_USER_AGENT for ua in seen_uas), msg=f"seen UAs: {seen_uas}")
        finally:
            srv.shutdown()
            srv.server_close()
            t.join(timeout=2)

    def test_optional_with_helper_warn_preserves_degradation_and_last_ok_at(self) -> None:
        """Importing a YouTube optional_with_helper 403 WARN into patrol must preserve
        status=WARN, 403/UPSTREAM_BLOCKED, prior last_ok_at, and untruncated degradation +
        'finalize unverified' scope inside patrol's 220-byte note budget."""
        prior_ok = "2026-12-01T00:00:00Z"
        existing = {
            "youtube": {
                "id": "youtube",
                "tier": "tier_a",
                "status": "PASS",
                "http_status": 200,
                "code": "OK",
                "latency_ms": 950,
                "last_verified_at": prior_ok,
                "last_ok_at": prior_ok,
                "consecutive_failures": 0,
                "source": "patrol",
                "note": "items=1",
            }
        }
        warn_note = (
            "standalone /api/parse blocked (403 UPSTREAM_BLOCKED; "
            "non-extension Web & Agent degraded); "
            "youtube_context=PASS (context only; full extension finalize unverified): "
            "Sign in to confirm you're not a bot"
        )
        obs = [
            {
                "id": "youtube",
                "tier": "tier_a",
                "status": "WARN",
                "http_status": 403,
                "code": "UPSTREAM_BLOCKED",
                "latency_ms": 420,
                "observed_at": "2026-12-05T08:00:00Z",
                "source": "smoke",
                "note": warn_note,
            }
        ]
        snap = patrol.merge_patrol_snapshot(
            existing,
            obs,
            generated_at_utc="2026-12-05T08:00:00Z",
            target_host="snap.example.com",
            source="smoke",
            platform_order=["youtube"],
        )
        self.assertEqual(snap["summary"]["warn"], 1)
        self.assertEqual(snap["summary"]["pass"], 0)
        row = snap["platforms"][0]
        self.assertEqual(row["status"], "WARN")
        self.assertEqual(row["http_status"], 403)
        self.assertEqual(row["code"], "UPSTREAM_BLOCKED")
        self.assertEqual(row["last_ok_at"], prior_ok)
        self.assertEqual(row["consecutive_failures"], 0)
        self.assertLessEqual(len(row["note"].encode("utf-8")), patrol.MAX_NOTE_UTF8_BYTES)
        self.assertIn("non-extension Web & Agent degraded", row["note"])
        self.assertIn("youtube_context=PASS (context only; full extension finalize unverified)", row["note"])

        md = patrol.render_patrol_markdown(snap)
        self.assertIn("**WARN**", md)
        self.assertIn("`403`", md)
        self.assertIn("`UPSTREAM_BLOCKED`", md)
        self.assertIn("non-extension Web & Agent degraded", md)
        self.assertIn("full extension finalize unverified", md)


if __name__ == "__main__":
    unittest.main()
