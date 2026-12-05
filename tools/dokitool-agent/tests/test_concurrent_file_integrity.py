#!/usr/bin/env python3
"""Multi-process and multi-thread concurrency integrity tests for POSIX file locking (C2 / C3).

Verifies:
1. Cross-process fcntl.flock + fstat/lstat inode verification prevents lost updates,
   leaves zero stray .lock files in output_dir, fails closed on symlinked lock paths,
   supports re-entrant nested locks, and degrades cleanly when fcntl is unavailable.
2. C2: Concurrent OS processes sharing deterministic --resume (.part / .record.json)
   paths serialize cleanly with byte-for-byte SHA-256 integrity.
3. C3 (media_bundle): Concurrent OS processes committing --overwrite into the same
   bundle directory never race os.rename, leave an intact manifest + media, and leave
   zero leftover .lock or backup directories.
4. C3 (write_subtitle_files): Concurrent OS processes writing identical subtitle stems
   with overwrite=False allocate unique deduplicated filenames with zero TOCTOU loss.
"""
from __future__ import annotations

import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import file_lock  # noqa: E402
from file_lock import _LOCK_TABLE, _lock_filename_for_key, acquire_path_lock, acquire_path_locks  # noqa: E402
from security import SecurityError  # noqa: E402


class _RangeTestHandler(BaseHTTPRequestHandler):
    payload: bytes = b""
    etag: str = '"concurrent-c2-etag-v1"'

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def do_GET(self) -> None:  # noqa: N802
        data = self.payload
        total = len(data)
        rng = self.headers.get("Range", "")
        if rng.startswith("bytes="):
            spec = rng[len("bytes=") :].strip()
            s_raw, e_raw = spec.split("-", 1)
            start = int(s_raw) if s_raw else 0
            end = int(e_raw) if e_raw else total - 1
            end = min(end, total - 1)
            if start < 0 or start > end or start >= total:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{total}")
                self.end_headers()
                return
            chunk = data[start : end + 1]
            self.send_response(206)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(len(chunk)))
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("ETag", self.etag)
            self.end_headers()
            self.wfile.write(chunk)
            return
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(total))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("ETag", self.etag)
        self.end_headers()
        self.wfile.write(data)


def _spawn_agent_workers(script: str, args_list: list[list[str]]) -> list[subprocess.CompletedProcess[str]]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(AGENT_DIR) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    procs = [
        subprocess.Popen(
            [sys.executable, "-c", script, *worker_args],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for worker_args in args_list
    ]
    results: list[subprocess.CompletedProcess[str]] = []
    for proc, worker_args in zip(procs, args_list):
        stdout, stderr = proc.communicate(timeout=30)
        results.append(subprocess.CompletedProcess(worker_args, proc.returncode, stdout, stderr))
    return results


@unittest.skipIf(file_lock.fcntl is None, "POSIX fcntl cross-process locking requires a POSIX OS")
class ConcurrentFileIntegrityTests(unittest.TestCase):
    def test_cross_process_lock_mutual_exclusion_cleanup_and_symlink_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            out_dir = Path(raw_tmp) / "out"
            out_dir.mkdir()
            counter_file = out_dir / "counter.txt"
            counter_file.write_text("0", encoding="utf-8")

            worker_code = """
import sys, time
from pathlib import Path
from file_lock import acquire_path_lock

out_dir = Path(sys.argv[1])
rounds = int(sys.argv[2])
counter = out_dir / "counter.txt"
for _ in range(rounds):
    with acquire_path_lock(out_dir, "shared-counter"):
        val = int(counter.read_text(encoding="utf-8"))
        time.sleep(0.002)
        counter.write_text(str(val + 1), encoding="utf-8")
"""
            results = _spawn_agent_workers(worker_code, [[str(out_dir), "10"] for _ in range(6)])
            for res in results:
                self.assertEqual(res.returncode, 0, msg=f"stderr:\n{res.stderr}")

            self.assertEqual(int(counter_file.read_text(encoding="utf-8")), 60)
            self.assertEqual([p.name for p in out_dir.iterdir()], ["counter.txt"])

            # Symlink planted at lock filename MUST fail closed with SecurityError
            outside = Path(raw_tmp) / "outside.txt"
            outside.write_text("secret", encoding="utf-8")
            sym_lock = out_dir / _lock_filename_for_key("symlink-target-key")
            sym_lock.symlink_to(outside)
            with self.assertRaises(SecurityError):
                with acquire_path_lock(out_dir, "symlink-target-key"):
                    pass
            sym_lock.unlink()

            # Re-entrant nested acquire + sorted multi-lock acquire must not deadlock and must leave zero leaks
            with acquire_path_lock(out_dir, "reentrant-key"):
                with acquire_path_lock(out_dir, "reentrant-key"):
                    with acquire_path_locks(out_dir, ["b-key", "a-key", "b-key"]):
                        pass
            self.assertEqual([p.name for p in out_dir.iterdir()], ["counter.txt"])
            self.assertEqual(len(_LOCK_TABLE), 0)

    def test_non_posix_fallback_imports_and_serializes_in_process_threads(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            out_dir = Path(raw_tmp) / "out"
            out_dir.mkdir()
            state = {"n": 0}
            errors: list[BaseException] = []

            def _worker() -> None:
                try:
                    for _ in range(25):
                        with acquire_path_lock(out_dir, "non-posix-key"):
                            cur = state["n"]
                            state["n"] = cur + 1
                except BaseException as exc:  # pragma: no cover
                    errors.append(exc)

            with mock.patch.object(file_lock, "fcntl", None):
                threads = [threading.Thread(target=_worker) for _ in range(4)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=10)

            self.assertEqual(errors, [])
            self.assertEqual(state["n"], 100)
            self.assertEqual(list(out_dir.iterdir()), [])
            self.assertEqual(len(_LOCK_TABLE), 0)

    def test_c2_multiprocess_concurrent_resume_downloads_preserve_integrity(self) -> None:
        # 128 KiB deterministic MP4-prefixed payload
        payload = (b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41" + bytes(range(256)) * 512)[: 128 * 1024]
        want_sha = hashlib.sha256(payload).hexdigest()

        class _Handler(_RangeTestHandler):
            pass

        _Handler.payload = payload
        srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as raw_tmp:
                out_dir = Path(raw_tmp) / "out"
                out_dir.mkdir()
                worker_code = """
import hashlib, json, sys
from pathlib import Path
from unittest import mock
import http_transport
from chunked_downloader import build_resume_paths, download_url_chunked_or_stream
from downloader import _download_routes_atomic
from api_client import DokiToolClient

out_dir = Path(sys.argv[1])
url = sys.argv[2]
mode = sys.argv[3]

class LoopbackFetcher(http_transport.SafeHTTPFetcher):
    def open_url(self, u, *, headers=None, allow_loopback=False, allow_redirects=True, media_mode=False, timeout=None, deadline=None):
        return super().open_url(
            u, headers=headers, allow_loopback=True, allow_redirects=allow_redirects,
            media_mode=media_mode, timeout=timeout, deadline=deadline,
        )

fetcher = LoopbackFetcher(timeout=10.0)
if mode == "chunked_only":
    part_path, rec_path = build_resume_paths(out_dir, "clip", "same-resume-key")
    written, _hdrs, _final_url, stats = download_url_chunked_or_stream(
        fetcher, url, part_path, out_dir,
        connections=3, max_bytes=10 * 1024 * 1024,
        min_chunked_bytes=16 * 1024, min_split_bytes=16 * 1024,
        resume=True, record_path=rec_path, keep_completed_record=True,
    )
    digest = hashlib.sha256(part_path.read_bytes()).hexdigest()
    print(json.dumps({"written": written, "sha256": digest, "mode": stats.get("mode")}))
else:
    client = mock.MagicMock(spec=DokiToolClient)
    client.fetcher = fetcher
    final_path, written, expired, stats = _download_routes_atomic(
        client, [url], out_dir, "clip", {"extension": "mp4"},
        explicit_filename="clip.mp4", max_bytes=10 * 1024 * 1024,
        overwrite=True, connections=3, resume=True, resume_key="same-atomic-key",
        min_chunked_bytes=16 * 1024, min_split_bytes=16 * 1024,
    )
    digest = hashlib.sha256(final_path.read_bytes()).hexdigest()
    print(json.dumps({"written": written, "expired": expired, "sha256": digest, "file": final_path.name}))
"""
                media_url = f"http://127.0.0.1:{port}/video.mp4"

                # Case A: 4 concurrent OS processes sharing deterministic .part + .record.json
                res_a = _spawn_agent_workers(worker_code, [[str(out_dir), media_url, "chunked_only"] for _ in range(4)])
                for r in res_a:
                    self.assertEqual(r.returncode, 0, msg=f"chunked_only failed:\n{r.stderr}")
                    doc = json.loads(r.stdout.strip())
                    self.assertEqual(doc["written"], len(payload))
                    self.assertEqual(doc["sha256"], want_sha)
                # Zero stray .lock files left behind (only .part and .record.json remain because keep_completed_record=True)
                self.assertEqual([p.name for p in out_dir.iterdir() if p.name.endswith(".lock")], [])

                # Case B: 4 concurrent OS processes executing full atomic download+commit+cleanup with overwrite=True
                out_dir_b = Path(raw_tmp) / "out_b"
                out_dir_b.mkdir()
                res_b = _spawn_agent_workers(worker_code, [[str(out_dir_b), media_url, "atomic"] for _ in range(4)])
                for r in res_b:
                    self.assertEqual(r.returncode, 0, msg=f"atomic failed:\n{r.stderr}")
                    doc = json.loads(r.stdout.strip())
                    self.assertFalse(doc["expired"])
                    self.assertEqual(doc["written"], len(payload))
                    self.assertEqual(doc["sha256"], want_sha)
                self.assertEqual([p.name for p in out_dir_b.iterdir()], ["clip.mp4"])
                self.assertEqual(hashlib.sha256((out_dir_b / "clip.mp4").read_bytes()).hexdigest(), want_sha)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_c3_multiprocess_media_bundle_overwrite_atomic_swap(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            out_dir = Path(raw_tmp) / "bundles"
            out_dir.mkdir()

            worker_code = """
import json, sys
from pathlib import Path
from unittest import mock
import media_bundle

out_dir = Path(sys.argv[1])
worker_id = sys.argv[2]
rounds = int(sys.argv[3])

for idx in range(rounds):
    tag = f"worker-{worker_id}-round-{idx}"
    envelope = {
        "schema_version": "1.0",
        "code": "OK",
        "data": {
            "platform": "douyin",
            "content_id": "same_work_001",
            "title": tag,
            "source_url": "https://www.douyin.com/video/7000000000000000001",
            "default_item_id": "item-1",
            "items": [{
                "id": "item-1",
                "type": "video",
                "state": "ready",
                "default": {"variant_id": "v1", "url": "https://cdn.example.com/v1.mp4"},
                "variants": [{
                    "id": "v1",
                    "state": "ready",
                    "metadata": {"width": 720, "height": 1280, "extension": "mp4"},
                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example.com/v1.mp4"}]},
                }],
            }],
        },
    }
    fake_client = mock.MagicMock()
    fake_client.parse.return_value = envelope

    def _fake_download_media(client, url, *, output_dir, **kwargs):
        media_file = Path(output_dir) / "video.mp4"
        data = f"MP4-BODY-{tag}".encode("utf-8")
        media_file.write_bytes(data)
        return {
            "ok": True,
            "platform": "douyin",
            "title": tag,
            "item_id": "item-1",
            "variant_id": "v1",
            "files": [{"role": "main", "file": "video.mp4", "bytes": len(data)}],
        }

    with mock.patch.object(media_bundle, "download_media", side_effect=_fake_download_media):
        res = media_bundle.build_multimodal_bundle(
            fake_client,
            "https://www.douyin.com/video/7000000000000000001",
            output_dir=out_dir,
            allow_write=True,
            overwrite=True,
            include_subtitles=False,
            extract_keyframes=False,
            prepare_asr_audio=False,
        )
    assert Path(res["bundle_dir"]).name == "douyin_same_work_001_bundle"
print("OK")
"""
            results = _spawn_agent_workers(worker_code, [[str(out_dir), str(i), "4"] for i in range(4)])
            for r in results:
                self.assertEqual(r.returncode, 0, msg=f"media_bundle overwrite race failed:\n{r.stderr}")
                self.assertEqual(r.stdout.strip(), "OK")

            # Exactly one clean bundle dir, zero .lock or .*_old_* or .*_stage_* leftovers
            entries = sorted(p.name for p in out_dir.iterdir())
            self.assertEqual(entries, ["douyin_same_work_001_bundle"])
            bundle_dir = out_dir / "douyin_same_work_001_bundle"
            manifest = json.loads((bundle_dir / "manifest.json").read_text(encoding="utf-8"))
            title = manifest["provenance"]["title"]
            self.assertTrue(title.startswith("worker-"))
            media_path = bundle_dir / manifest["media"]["relative_path"]
            self.assertTrue(media_path.is_file())
            self.assertEqual(media_path.read_bytes(), f"MP4-BODY-{title}".encode("utf-8"))
            self.assertEqual(
                hashlib.sha256(media_path.read_bytes()).hexdigest(),
                manifest["media"]["sha256"],
            )

    def test_c3_multiprocess_write_subtitle_files_no_toctou_overwrite(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            out_dir = Path(raw_tmp) / "subs"
            out_dir.mkdir()

            worker_code = """
import json, sys
from pathlib import Path
from downloader import write_subtitle_files

out_dir = Path(sys.argv[1])
worker_id = sys.argv[2]
saved = write_subtitle_files(
    [{
        "language": "en",
        "track_kind": "auto",
        "output_format": "txt",
        "content": f"subtitle-payload-worker-{worker_id}\\n",
    }],
    out_dir,
    allow_write=True,
    stem_prefix="clip",
    overwrite=False,
)
print(json.dumps(saved))
"""
            results = _spawn_agent_workers(worker_code, [[str(out_dir), str(i)] for i in range(6)])
            reported_files: list[str] = []
            for r in results:
                self.assertEqual(r.returncode, 0, msg=f"write_subtitle_files failed:\n{r.stderr}")
                rows = json.loads(r.stdout.strip())
                self.assertEqual(len(rows), 1)
                reported_files.append(rows[0]["file"])

            # All 6 processes must have received 6 distinct filenames with zero collisions or .lock leftovers
            self.assertEqual(len(set(reported_files)), 6)
            disk_files = sorted(p.name for p in out_dir.iterdir())
            self.assertEqual(
                disk_files,
                [
                    "clip.en.auto.2.txt",
                    "clip.en.auto.3.txt",
                    "clip.en.auto.4.txt",
                    "clip.en.auto.5.txt",
                    "clip.en.auto.6.txt",
                    "clip.en.auto.txt",
                ],
            )
            payloads = {(out_dir / name).read_text(encoding="utf-8").strip() for name in disk_files}
            self.assertEqual(payloads, {f"subtitle-payload-worker-{i}" for i in range(6)})

    @unittest.skipUnless(os.name == "posix", "SIGKILL flock recovery requires POSIX")
    def test_sigkill_orphan_lock_recovers_without_deadlock_and_cleans_up(self) -> None:
        """Killing a lock holder with SIGKILL leaves an orphaned .lock file that the
        next process must acquire cleanly without deadlock and unlink on normal exit."""
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            holder_code = """
import sys, time
from pathlib import Path
from file_lock import acquire_path_lock

out_dir = Path(sys.argv[1])
with acquire_path_lock(out_dir, "sigkill-recovery-key") as lock_path:
    print(lock_path.name, flush=True)
    time.sleep(60)
"""
            env = dict(os.environ)
            env["PYTHONPATH"] = str(AGENT_DIR)
            proc = subprocess.Popen(
                [sys.executable, "-c", holder_code, str(out_dir)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
            try:
                assert proc.stdout is not None
                lock_name = proc.stdout.readline().strip()
                self.assertTrue(lock_name.startswith(".dokitool.") and lock_name.endswith(".lock"))
                lock_file = out_dir / lock_name
                self.assertTrue(lock_file.exists())

                # Hard-kill the lock holder (no __exit__ runs; OS releases flock).
                proc.kill()
                proc.wait(timeout=5)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

            # Orphaned 0-byte .lock file remains after SIGKILL.
            self.assertTrue(lock_file.exists())

            # Next process must immediately acquire the same key (no deadlock) and clean up.
            recovery_code = """
import sys
from pathlib import Path
from file_lock import acquire_path_lock

out_dir = Path(sys.argv[1])
with acquire_path_lock(out_dir, "sigkill-recovery-key"):
    (out_dir / "recovered.txt").write_text("ok", encoding="utf-8")
"""
            res = _spawn_agent_workers(recovery_code, [[str(out_dir)]])[0]
            self.assertEqual(res.returncode, 0, msg=f"recovery worker failed:\n{res.stderr}")
            self.assertEqual((out_dir / "recovered.txt").read_text(encoding="utf-8"), "ok")
            self.assertFalse(lock_file.exists(), "orphaned .lock file should be unlinked after recovery")

    def test_keyboard_interrupt_during_thread_lock_acquire_rolls_back_refcount(self) -> None:
        import file_lock

        class _InterruptingLock:
            def acquire(self) -> None:
                raise KeyboardInterrupt("simulated interrupt while blocked")

        key = ("/tmp/test-refcount", ".dokitool.interrupt.lock")
        self.assertNotIn(key, file_lock._LOCK_TABLE)
        with mock.patch.object(file_lock.threading, "RLock", return_value=_InterruptingLock()):
            with self.assertRaises(KeyboardInterrupt):
                file_lock._acquire_thread_lock(key)
        self.assertNotIn(key, file_lock._LOCK_TABLE)


if __name__ == "__main__":
    unittest.main()
