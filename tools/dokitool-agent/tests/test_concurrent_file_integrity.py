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
import signal
import socket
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
from file_lock import (  # noqa: E402
    DEFAULT_FILE_LOCK_TIMEOUT_SECONDS,
    ENV_FILE_LOCK_TIMEOUT,
    FileLockTimeoutError,
    _LOCK_TABLE,
    _lock_filename_for_key,
    acquire_path_lock,
    acquire_path_locks,
    resolve_lock_timeout,
)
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


# The two processes use the real CLI, HTTP client, on-disk resume journal,
# flock, byte budget and atomic publisher. Only pause at observable boundaries.
_RESUME_CLI = r"""
import fcntl, functools, os, socket, sys
sys.path.insert(0, sys.argv[1])
import cli, downloader
from http_transport import SafeHTTPFetcher

port, out, fd, role, kind = sys.argv[2:]
channel = socket.socket(fileno=int(fd))
channel.settimeout(12)
fetcher = SafeHTTPFetcher(no_proxy=True, allowed_loopback_origin=("http", "127.0.0.1", int(port)))
cli.DokiToolClient = functools.partial(cli.DokiToolClient, fetcher=fetcher)
def barrier(signal):
    channel.sendall(signal)
    if channel.recv(1) != b"+":
        raise RuntimeError("parent closed test channel")

if role == "publisher":
    publish = downloader._commit_atomic_file
    def paused_publish(*args, **kwargs):
        downloader._commit_atomic_file = publish
        barrier(b"P")
        return publish(*args, **kwargs)
    downloader._commit_atomic_file = paused_publish
elif role == "linked":
    link = os.link
    def pause_after_link(*args, **kwargs):
        link(*args, **kwargs)
        barrier(b"H")
    os.link = pause_after_link
elif role == "contender":
    flock, open_fd = fcntl.flock, os.open
    def observe_lock(*args):
        try:
            return flock(*args)
        except BlockingIOError:
            fcntl.flock = flock
            barrier(b"L")
            raise
    def observe_truncate(path, flags, *args, **kwargs):
        result = open_fd(path, flags, *args, **kwargs)
        if flags & os.O_TRUNC and str(path).endswith(".part"):
            os.open = open_fd
            assert os.fstat(result).st_size == 0
            barrier(b"T")
        return result
    fcntl.flock, os.open = observe_lock, observe_truncate

args = ["download", "https://example.test/clip", "--api-base", "http://127.0.0.1:" + port,
        "--client-parse", "off", "--no-proxy", "--allow-write", "--output-dir", out,
        "--resume", "--connections", "1"]
if role not in ("linked", "no-clobber"):
    args.append("--overwrite")
if kind != "single":
    args.append("--all-items")
raise SystemExit(cli.main(args))
"""


@unittest.skipIf(file_lock.fcntl is None, "requires POSIX flock and pass_fds")
class BatchResumePublicationTests(unittest.TestCase):
    payload = b"\x00\x00\x00\x18ftypisom" + bytes(range(256)) * 512

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.output = Path(tmp.name)
        self.kind = "file"
        self.short = False
        self.expire_once = False
        self.parse_count = 0
        self.ranges = []
        case = self

        class Handler(_RangeTestHandler):
            payload = case.payload

            def do_GET(self):
                if self.path.startswith("/api/parse?"):
                    case.parse_count += 1
                    def source(name):
                        return {"kind": "file", "sources": [{"id": name, "url": case.origin + "/" + name + ".mp4"}]}
                    delivery = source("main")
                    if case.kind == "pair":
                        delivery = {"kind": "pair", "resources": [
                            {"role": role, "metadata": {"extension": "mp4"}, "delivery": source(role)}
                            for role in ("video", "audio")
                        ]}
                    variant = {"id": "v1", "metadata": {"extension": "mp4"}, "delivery": delivery}
                    item = {"id": "item", "type": "video", "state": "ready", "variants": [variant]}
                    data = {"platform": "demo", "content_id": "clip", "items": [item]}
                    body = json.dumps({"code": "OK", "schema_version": "1.0", "data": data}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                case.ranges.append(self.headers.get("Range"))
                if case.expire_once:
                    case.expire_once = False
                    self.send_response(403)
                    self.end_headers()
                    return
                if not case.short:
                    return super().do_GET()
                # Ignore the range probe and interrupt a declared full response.
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", str(len(self.payload)))
                self.end_headers()
                self.wfile.write(self.payload[:128])
                self.close_connection = True

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = str(server.server_port)
        self.origin = f"http://127.0.0.1:{self.port}"
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)

    def start_worker(self, role):
        parent, child = socket.socketpair()
        parent.settimeout(10)
        self.addCleanup(parent.close)
        with child:
            proc = subprocess.Popen(
                [sys.executable, "-I", "-B", "-c", _RESUME_CLI, str(AGENT_DIR),
                 self.port, str(self.output), str(child.fileno()), role, self.kind],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, pass_fds=(child.fileno(),),
                env={"PATH": os.defpath},
            )

        def cleanup():
            if proc.poll() is None:
                proc.kill()
            proc.communicate(timeout=5)
        self.addCleanup(cleanup)
        return proc, parent

    def successful(self, proc):
        stdout, stderr = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0, stderr)
        result = json.loads(stdout)
        if self.kind != "single":
            self.assertEqual(result["ok_count"], 1)
            self.assertEqual(result["total_bytes"], sum(f["bytes"] for f in result["files"]))
        return result["files"]

    def verify_files(self, files):
        self.assertEqual(len(files), 2 if self.kind == "pair" else 1)
        for entry in files:
            body = (self.output / entry["file"]).read_bytes()
            self.assertEqual(entry["bytes"], len(self.payload))
            self.assertEqual(len(body), len(self.payload))
            self.assertEqual(hashlib.sha256(body).digest(), hashlib.sha256(self.payload).digest())

    def race(self, kind, *, kill=False):
        self.kind = kind
        publisher, first = self.start_worker("publisher")
        self.assertEqual(first.recv(1), b"P")
        self.assertEqual(len(list(self.output.glob("*.record.json"))), {"single": 0, "file": 1, "pair": 2}[kind])
        self.short = True
        contender, second = self.start_worker("contender")
        boundary = second.recv(1)
        # L means the kernel refused the second lock. On the old implementation
        # T comes first, with the shared part already truncated to zero bytes.
        self.assertIn(boundary, (b"L", b"T"))
        first.sendall(b"+")
        files = self.successful(publisher)
        if boundary == b"L":
            second.sendall(b"+")
            self.assertEqual(second.recv(1), b"T")
        self.assertEqual(self.ranges[-1], "bytes=0-0")
        if kill:
            contender.kill()
        else:
            second.sendall(b"+")
        out, err = contender.communicate(timeout=10)
        self.assertEqual(contender.returncode, -signal.SIGKILL if kill else 1, out or err)
        if not kill:
            self.assertIn("Truncated download", err)
            self.assertFalse(list(self.output.glob("*.lock")))
        self.verify_files(files)
        self.assertEqual(boundary, b"L", "real flock must contend before publication")

    def test_batch_ignored_range_short_body(self):
        self.race("file")

    def test_pair_ignored_range_short_body(self):
        self.race("pair")

    def test_single_ignored_range_short_body(self):
        self.race("single")

    def test_batch_killed_after_truncate(self):
        self.race("file", kill=True)

    def test_killed_between_link_and_unlink_preserves_published_file_on_retry(self):
        publisher, first = self.start_worker("linked")
        self.assertEqual(first.recv(1), b"H")
        target = self.output / "demo_clip_001_item.mp4"
        part, = self.output.glob("*.part")
        self.assertTrue(target.samefile(part))
        self.assertEqual(target.read_bytes(), self.payload)
        publisher.kill()
        publisher.communicate(timeout=10)
        self.assertEqual(publisher.returncode, -signal.SIGKILL)
        self.short = True
        retry, _ = self.start_worker("no-clobber")
        out, err = retry.communicate(timeout=10)
        self.assertEqual(retry.returncode, 1, out or err)
        self.assertIn("Truncated download", err)
        self.assertEqual(self.ranges[-1], "bytes=0-0")
        self.verify_files([{"file": target.name, "bytes": len(self.payload)}])
        self.assertEqual(list(self.output.iterdir()), [target])

    def test_fresh_batch_and_no_clobber_failure_preserve_the_original(self):
        first, _ = self.start_worker("normal")
        files = self.successful(first)
        self.verify_files(files)
        target = self.output / files[0]["file"]
        target.write_bytes(b"already present")
        blocked, _ = self.start_worker("no-clobber")
        out, err = blocked.communicate(timeout=10)
        self.assertEqual(blocked.returncode, 1, out or err)
        self.assertEqual(target.read_bytes(), b"already present")
        self.assertFalse(list(self.output.glob("*.lock")))
        retry, _ = self.start_worker("normal")
        self.verify_files(self.successful(retry))
        self.assertEqual(list(self.output.iterdir()), [target])

    def test_refresh_releases_old_attempt_before_acquiring_the_same_resume_key(self):
        self.expire_once = True
        proc, _ = self.start_worker("normal")
        files = self.successful(proc)
        self.verify_files(files)
        self.assertEqual(self.parse_count, 2)
        self.assertEqual([p.name for p in self.output.iterdir()], [files[0]["file"]])

    def test_resume_after_interrupted_publication(self):
        publisher, first = self.start_worker("publisher")
        self.assertEqual(first.recv(1), b"P")
        publisher.kill()
        publisher.communicate(timeout=10)
        self.assertEqual(publisher.returncode, -signal.SIGKILL)
        self.assertEqual(len(list(self.output.glob("*.record.json"))), 1)
        self.ranges.clear()
        resumed, _ = self.start_worker("resume")
        files = self.successful(resumed)
        self.verify_files(files)
        self.assertEqual(self.ranges, ["bytes=0-0"])
        self.assertEqual(files[0]["transfer"]["resumed_bytes"], len(self.payload))
        self.assertEqual([p.name for p in self.output.iterdir()], [files[0]["file"]])


class ConcurrentFileIntegrityTests(unittest.TestCase):
    @unittest.skipIf(file_lock.fcntl is None, "POSIX fcntl cross-process locking requires a POSIX OS")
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

    @unittest.skipIf(file_lock.fcntl is None, "POSIX fcntl cross-process locking requires a POSIX OS")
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

    @unittest.skipIf(file_lock.fcntl is None, "POSIX fcntl cross-process locking requires a POSIX OS")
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

    @unittest.skipIf(file_lock.fcntl is None, "POSIX fcntl cross-process locking requires a POSIX OS")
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
            def acquire(self, *args: object, **kwargs: object) -> bool:
                raise KeyboardInterrupt("simulated interrupt while blocked")

        key = ("/tmp/test-refcount", ".dokitool.interrupt.lock")
        self.assertNotIn(key, file_lock._LOCK_TABLE)
        with mock.patch.object(file_lock.threading, "RLock", return_value=_InterruptingLock()):
            with self.assertRaises(KeyboardInterrupt):
                file_lock._acquire_thread_lock(key)
        self.assertNotIn(key, file_lock._LOCK_TABLE)

    def test_resolve_lock_timeout_env_override_and_validation(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(ENV_FILE_LOCK_TIMEOUT, None)
            self.assertEqual(resolve_lock_timeout(), DEFAULT_FILE_LOCK_TIMEOUT_SECONDS)
            self.assertEqual(resolve_lock_timeout(2.5), 2.5)
        with mock.patch.dict(os.environ, {ENV_FILE_LOCK_TIMEOUT: "12.5"}, clear=False):
            self.assertEqual(resolve_lock_timeout(), 12.5)
        for bad_env in ("0", "-5", "nan", "inf", "-inf", "not-a-number", "9999"):
            with mock.patch.dict(os.environ, {ENV_FILE_LOCK_TIMEOUT: bad_env}, clear=False):
                with self.assertRaises(ValueError, msg=f"expected ValueError for {bad_env!r}"):
                    resolve_lock_timeout()
        for bad_arg in (0, -1, float("nan"), float("inf"), True, False, 3601.0):
            with self.assertRaises(ValueError, msg=f"expected ValueError for {bad_arg!r}"):
                resolve_lock_timeout(bad_arg)  # type: ignore[arg-type]

    def test_in_process_thread_lock_timeout_rolls_back_refcount(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            out_dir = Path(raw_tmp) / "out"
            out_dir.mkdir()
            entered = threading.Event()
            release = threading.Event()
            holder_errors: list[BaseException] = []

            def _holder() -> None:
                try:
                    with acquire_path_lock(out_dir, "thread-contention-key", timeout=2.0):
                        entered.set()
                        release.wait(timeout=5.0)
                except BaseException as exc:  # pragma: no cover
                    holder_errors.append(exc)

            t = threading.Thread(target=_holder)
            t.start()
            try:
                self.assertTrue(entered.wait(timeout=5.0))
                with self.assertRaises(FileLockTimeoutError) as ctx:
                    with acquire_path_lock(out_dir, "thread-contention-key", timeout=0.08):
                        pass
                exc = ctx.exception
                self.assertEqual(exc.code, "FILE_LOCK_TIMEOUT")
                self.assertEqual(exc.category, "local_lock_timeout")
                self.assertTrue(exc.retryable)
                self.assertEqual(exc.scope, "thread")
                self.assertNotIn(str(out_dir), str(exc))
            finally:
                release.set()
                t.join(timeout=5.0)

            self.assertEqual(holder_errors, [])
            self.assertEqual(len(_LOCK_TABLE), 0)
            self.assertEqual(list(out_dir.iterdir()), [])

    @unittest.skipIf(file_lock.fcntl is None, "POSIX fcntl cross-process locking requires a POSIX OS")
    def test_cross_process_lock_timeout_preserves_holder_and_multi_lock_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            out_dir = Path(raw_tmp) / "out"
            out_dir.mkdir()
            holder_code = """
import sys, time
from pathlib import Path
from file_lock import acquire_path_lock

out_dir = Path(sys.argv[1])
with acquire_path_lock(out_dir, "lock-b", timeout=5.0) as lock_path:
    print(lock_path.name, flush=True)
    time.sleep(30)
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
                lock_b_name = proc.stdout.readline().strip()
                lock_b_path = out_dir / lock_b_name
                self.assertTrue(lock_b_path.exists())

                # Single-lock acquire must time out cleanly without unlinking holder's lock file.
                with self.assertRaises(FileLockTimeoutError) as ctx:
                    with acquire_path_lock(out_dir, "lock-b", timeout=0.08):
                        pass
                self.assertEqual(ctx.exception.code, "FILE_LOCK_TIMEOUT")
                self.assertEqual(ctx.exception.category, "local_lock_timeout")
                self.assertTrue(ctx.exception.retryable)
                self.assertEqual(ctx.exception.scope, "process")
                self.assertNotIn(str(out_dir), str(ctx.exception))
                self.assertTrue(lock_b_path.exists(), "timed-out waiter must not unlink holder's lock file")
                self.assertEqual(len(_LOCK_TABLE), 0)

                # Multi-lock acquire (lock-a then lock-b) must roll back lock-a on lock-b timeout.
                with self.assertRaises(FileLockTimeoutError):
                    with acquire_path_locks(out_dir, ["lock-b", "lock-a"], timeout=0.08):
                        pass
                self.assertEqual([p.name for p in out_dir.iterdir()], [lock_b_name])
                self.assertEqual(len(_LOCK_TABLE), 0)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

            # Once holder exits, next acquire succeeds immediately and leaves zero stray lock files.
            with acquire_path_lock(out_dir, "lock-b", timeout=1.0):
                pass
            self.assertEqual(list(out_dir.iterdir()), [])
            self.assertEqual(len(_LOCK_TABLE), 0)

    def test_downloader_and_mcp_preserve_structured_file_lock_timeout(self) -> None:
        import downloader
        from api_client import DokiToolClient
        from mcp_server import DokiToolMCPServer

        with tempfile.TemporaryDirectory() as raw_tmp:
            out_dir = Path(raw_tmp) / "out"
            out_dir.mkdir()
            lock_err = FileLockTimeoutError(".dokitool.deadbeef.lock", timeout_seconds=1.5, scope="process")

            # 1) _download_routes_to_staged_part must re-raise FileLockTimeoutError directly,
            #    never swallowing it into a CDN DownloadError("timeout_or_network").
            fake_client = mock.MagicMock(spec=DokiToolClient)
            fake_client.fetcher = mock.MagicMock()
            with mock.patch.object(downloader, "download_url_chunked_or_stream", side_effect=lock_err):
                with self.assertRaises(FileLockTimeoutError):
                    downloader._download_routes_to_staged_part(
                        fake_client,
                        ["https://cdn.example.com/v.mp4"],
                        out_dir,
                        "clip",
                        {"extension": "mp4"},
                        explicit_filename=None,
                        max_bytes=1024 * 1024,
                    )

            # 2) _structured_item_error must emit FILE_LOCK_TIMEOUT / local_lock_timeout / retryable=True.
            item_err = downloader._structured_item_error(lock_err)
            self.assertEqual(item_err["code"], "FILE_LOCK_TIMEOUT")
            self.assertEqual(item_err["category"], "local_lock_timeout")
            self.assertTrue(item_err["retryable"])
            self.assertIn("DOKITOOL_AGENT_LOCK_TIMEOUT", item_err["next_step"])

            # 3) MCP server must surface FILE_LOCK_TIMEOUT instead of generic OSError TOOL_ERROR.
            srv = DokiToolMCPServer(fake_client, allow_write=True, output_dir=out_dir)
            with mock.patch.object(srv, "_call_tool", side_effect=lock_err):
                resp = srv.handle_request(
                    {
                        "jsonrpc": "2.0",
                        "id": 77,
                        "method": "tools/call",
                        "params": {
                            "name": "dokitool_download_media",
                            "arguments": {"url": "https://example.com/video/1"},
                        },
                    }
                )
            self.assertTrue(resp["result"]["isError"])
            payload = json.loads(resp["result"]["content"][0]["text"])
            err_obj = payload["error"]
            self.assertEqual(err_obj["code"], "FILE_LOCK_TIMEOUT")
            self.assertEqual(err_obj["category"], "local_lock_timeout")
            self.assertTrue(err_obj["retryable"])
            self.assertTrue(err_obj.get("next_steps"))


if __name__ == "__main__":
    unittest.main()
