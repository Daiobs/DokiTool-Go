"""Offline checks for HLS publication with real HTTP, files and optional local decoders."""
from __future__ import annotations

import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

from api_client import DokiToolClient  # noqa: E402
from downloader import DownloadError, download_media  # noqa: E402
from hls_downloader import (  # noqa: E402
    HLSDownloadError, MAX_HLS_SEGMENTS, download_hls_to_staged_part, parse_vod_media_playlist,
)
from http_transport import SafeHTTPFetcher  # noqa: E402
from security import SecurityError, SharedByteBudget  # noqa: E402


class HLSCompletenessTests(unittest.TestCase):
    header = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n'
    end = '#EXT-X-ENDLIST\n'

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.output = self.root / "out"
        self.output.mkdir()
        self.hits = []
        self.lengths = {}
        self.routes = ["/main.m3u8"]
        self.bodies = {
            "/main.m3u8": (self.header + "#EXTINF:1,\na\n#EXTINF:1,\nb\n" + self.end).encode(),
            "/init.mp4": b"init", "/a": b"first", "/b": b"last",
        }
        case = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                case.hits.append(self.path)
                if self.path.startswith("/api/parse?"):
                    sources = [{"id": str(i), "url": case.origin + route} for i, route in enumerate(case.routes)]
                    variant = {"id": "v", "delivery": {"kind": "hls", "sources": sources}}
                    item = {"id": "i", "type": "video", "state": "ready", "variants": [variant]}
                    data = {"platform": "demo", "content_id": "clip", "items": [item]}
                    body = json.dumps({"code": "OK", "schema_version": "1.0", "data": data}).encode()
                elif self.path in case.bodies:
                    body = case.bodies[self.path]
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                length = case.lengths.get(self.path, len(body))
                if length is not None:
                    self.send_header("Content-Length", str(length))
                self.end_headers()
                self.wfile.write(body)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_port
        self.origin = f"http://127.0.0.1:{port}"
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)
        fetcher = SafeHTTPFetcher(no_proxy=True, allowed_loopback_origin=("http", "127.0.0.1", port))
        with mock.patch.dict(os.environ, {}, clear=True):
            self.client = DokiToolClient(self.origin, client_parse_mode="off", fetcher=fetcher)

    def download(self, engine="builtin", output=None):
        output = output or self.output
        result = download_media(
            self.client, "https://example.test/clip", output, allow_write=True,
            connections=3, hls_engine=engine, allow_ffmpeg=(engine == "ffmpeg"),
        )
        entry, = result["files"]
        path = output / entry["file"]
        self.assertEqual(list(output.iterdir()), [path])
        self.assertEqual(path.stat().st_size, entry["bytes"])
        return path

    def assert_rejected(self, engine="builtin"):
        self.hits.clear()
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            with self.assertRaises(DownloadError):
                self.download(engine, Path(tmp))
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_required_body_empty_or_truncated_never_publishes(self):
        original = self.bodies.copy()
        for name, body, length in (("/init.mp4", b"", 0), ("/a", b"", None), ("/b", b"", 0),
                                   ("/b", b"x", 32)):
            with self.subTest(name=name, length=length):
                self.bodies = {**original, name: body}
                self.lengths = {name: length}
                self.assert_rejected()
                self.assertIn(name, self.hits)

    def test_init_only_and_all_gaps_have_no_media(self):
        for segment in ("", "#EXTINF:1,\n#EXT-X-GAP\na\n", "#EXTINF:1,\na\n#EXTINF:1,\n"):
            with self.subTest(segment=segment):
                self.bodies["/main.m3u8"] = (self.header + segment + self.end).encode()
                self.assert_rejected()
                self.assertNotIn("/a", self.hits)

    def test_gap_skips_only_its_uri_and_still_counts_ranges_and_limits(self):
        self.bodies["/main.m3u8"] = (
            self.header + "#EXTINF:1,\na\n#EXTINF:1,\n#EXT-X-GAP\nmissing\n#EXTINF:1,\nb\n" + self.end
        ).encode()
        self.assertEqual(self.download().read_bytes(), b"initfirstlast")
        self.assertNotIn("/missing", self.hits)
        before_duration = self.header + "#EXT-X-GAP\n#EXTINF:1,\nmissing\n#EXTINF:1,\nb\n" + self.end
        parsed = parse_vod_media_playlist(before_duration, self.origin)
        self.assertEqual([s.url for s in parsed.segments], [self.origin + "/b"])
        gap = "#EXTINF:1,\n#EXT-X-GAP\n#EXT-X-BYTERANGE:4@2\na\n"
        tail = "#EXTINF:1,\n#EXT-X-BYTERANGE:2\na\n" + self.end
        parsed = parse_vod_media_playlist(self.header + gap + tail, self.origin)
        self.assertEqual([s.byte_range for s in parsed.segments], [(6, 7)])
        with self.assertRaisesRegex(HLSDownloadError, "safety limit"):
            parse_vod_media_playlist(self.header + gap * MAX_HLS_SEGMENTS + tail, self.origin)
        with self.assertRaises(SecurityError):
            parse_vod_media_playlist(self.header + gap.replace("\na\n", "\nhttp://example.test/a\n") + tail,
                                     "https://example.test/main.m3u8")

    def test_missing_duration_cannot_shift_gap_onto_required_segment(self):
        self.bodies["/main.m3u8"] = (
            self.header + "#EXTINF:1,\na\n#EXT-X-GAP\nmissing\n#EXTINF:1,\nb\n" + self.end
        ).encode()
        self.assert_rejected()
        self.assertNotIn("/a", self.hits)

    def test_close_delimited_fmp4_requires_complete_fragments(self):
        init = b"\x00\x00\x00\x0cftypisom\x00\x00\x00\x09moovx"
        moof = b"\x00\x00\x00\x09moofx"
        mdat = b"\x00\x00\x00\x01mdat" + (17).to_bytes(8, "big") + b"x"
        self.bodies["/init.mp4"] = init
        self.bodies["/a"] = (moof + mdat) * 2
        self.lengths = {"/a": None, "/b": None}
        for data in (init, moof, moof + mdat[:-1], moof + mdat + moof, moof + mdat[:12],
                     moof + b"\x00\x00\x00\x00mdat", moof + mdat + b"x"):
            with self.subTest(data=data):
                self.bodies["/b"] = data
                self.assert_rejected()
                self.assertIn("/b", self.hits)
        self.bodies["/b"] = moof + b"\x00\x00\x00\x00mdaty"
        self.assertEqual(self.download().read_bytes(), init + self.bodies["/a"] + self.bodies["/b"])

    def test_nonfinal_zero_size_box_stops_at_original_resource_end(self):
        init = b"\x00\x00\x00\x0cftypisom\x00\x00\x00\x09moovx"
        moof = b"\x00\x00\x00\x09moofx"
        last = moof + b"\x00\x00\x00\x00mdaty"
        self.bodies.update({"/init.mp4": init[:4], "/a": last, "/b": last})
        self.assert_rejected()
        self.bodies["/init.mp4"] = init
        self.assertEqual(self.download().read_bytes(), init + moof + b"\x00\x00\x00\x09mdaty" + last)

    def test_index_extents_are_relative_to_each_track_and_its_first_offset(self):
        def index(version, first, sizes):
            width = 8 if version else 4
            payload = bytes([version]) + bytes(11 + width) + first.to_bytes(width, "big")
            payload += len(sizes).to_bytes(4, "big")
            payload += b"".join(size.to_bytes(4, "big") + bytes(8) for size in sizes)
            return (8 + len(payload)).to_bytes(4, "big") + b"sidx" + payload

        init = b"\x00\x00\x00\x0cftypisom\x00\x00\x00\x09moovx"
        media = b"\x00\x00\x00\x09moofx\x00\x00\x00\x00mdaty"
        other = index(1, 0, [len(media)])
        self.bodies.update({"/init.mp4": init, "/a": media})
        self.lengths["/b"] = None
        for refs in ([9, 10], [19]):
            self.bodies["/b"] = index(0, len(other), refs) + other + media
            self.assert_rejected()
        self.bodies["/b"] = index(0, len(other), [len(media)]) + other + media
        self.assertTrue(self.download().read_bytes().endswith(self.bodies["/b"]))

    def test_media_identifies_bad_map_but_transport_stream_map_still_works(self):
        segment = b"\x00\x00\x00\x09moofx\x00\x00\x00\x09mdaty"
        for prefix in (b"", b"\x00\x00\x00\x08free", b"\x00\x00\x00\x08skip"):
            self.bodies.update({"/a": prefix + segment, "/b": prefix + segment})
            for invalid in (b"not found", segment):
                with self.subTest(prefix=prefix, map_size=len(invalid)):
                    self.bodies["/init.mp4"] = invalid
                    self.assert_rejected()
                    self.assertIn("/init.mp4", self.hits)
        packet = b"\x47" + bytes(187)
        self.bodies.update({"/init.mp4": packet, "/a": packet, "/b": packet})
        self.assertEqual(self.download().read_bytes(), packet * 3)

    def test_empty_route_falls_back_without_mixing_segments(self):
        self.routes.append("/alt.m3u8")
        self.bodies["/b"] = b""
        self.bodies["/alt.m3u8"] = (self.header + "#EXTINF:1,\nc\n" + self.end).encode()
        self.bodies["/c"] = b"replacement"
        self.assertEqual(self.download().read_bytes(), b"initreplacement")
        self.assertLess(self.hits.index("/b"), self.hits.index("/alt.m3u8"))

    def test_unmapped_fragments_need_initialization_before_first_movie_fragment(self):
        init = b"\x00\x00\x00\x0cftypisom\x00\x00\x00\x09moovx"
        media = b"\x00\x00\x00\x09moofx\x00\x00\x00\x09mdaty"
        playlist = b"#EXTM3U\n#EXTINF:1,\n#EXT-X-GAP\nskip\n#EXTINF:1,\na\n#EXTINF:1,\nb\n#EXT-X-ENDLIST\n"
        self.bodies.update({"/main.m3u8": playlist, "/b": media})
        for first in (media, init[:12] + media, media + init, init, b"bad",
                      b"\x00\x00\x00\x0cfreemoov" + media, b"\x00\x00\x00\x08moov" + media):
            with self.subTest(first=first):
                self.bodies["/a"] = first
                self.assert_rejected()
                self.assertNotIn("/skip", self.hits)
        self.bodies["/a"] = init + media
        path = self.download()
        self.assertEqual(path.read_bytes(), init + media * 2)
        path.unlink()
        # A standalone non-fragmented MP4 may keep its movie box at the end.
        self.bodies["/main.m3u8"] = playlist.replace(b"#EXTINF:1,\nb\n", b"")
        self.bodies["/a"] = init[:12] + media[9:] + init[12:]
        self.assertEqual(self.download().read_bytes(), self.bodies["/a"])

    def test_interruption_after_staging_releases_budget_without_trying_another_route(self):
        budget = SharedByteBudget(100)
        lease = budget.open_lease(0)
        self.addCleanup(lease.close)

        def interrupt(fd):
            self.assertEqual(os.fstat(fd).st_size, len(b"initfirstlast"))
            self.assertGreater(lease.reserved, 0)
            raise KeyboardInterrupt

        with mock.patch("hls_downloader.os.fsync", side_effect=interrupt):
            with self.assertRaises(KeyboardInterrupt):
                download_hls_to_staged_part(
                    self.client.fetcher, [self.origin + route for route in ("/main.m3u8", "/alt.m3u8")],
                    self.output, "test", None, byte_budget=lease,
                )
        self.assertEqual(list(self.output.iterdir()), [])
        self.assertEqual(budget.remaining_live(), 100)
        self.assertNotIn("/alt.m3u8", self.hits)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg/ffprobe required")
    def test_real_fmp4_frames_short_clip_and_missing_middle(self):
        complete = {}
        for frames in (1, 30):
            subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i",
                f"testsrc2=s=64x48:r=10:d={frames / 10}", "-c:v", "libx264", "-bf", "0",
                "-g", "10", "-sc_threshold", "0", "-an", "-f", "hls", "-hls_time", "1",
                "-hls_segment_type", "fmp4", "-hls_segment_filename", "av%d.m4s", "main.m3u8",
            ], cwd=self.root, check=True, timeout=30)
            self.bodies = {"/" + p.name: p.read_bytes() for p in self.root.iterdir() if p.is_file()}
            self.bodies["/main.m3u8"] = self.bodies["/main.m3u8"].replace(b"TARGETDURATION:0", b"TARGETDURATION:1")
            for engine in ("builtin", "ffmpeg"):
                with self.subTest(engine=engine, frames=frames):
                    path = self.download(engine)
                    actual = subprocess.check_output([
                        "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-count_frames",
                        "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames",
                        "-of", "csv=p=0", str(path),
                    ], timeout=20)
                    self.assertEqual(int(actual), frames)
                    complete[engine] = path.read_bytes()
                    path.unlink()
        middle = self.bodies["/av1.m4s"]
        self.assertGreater(len(middle), 127)
        original = self.bodies.copy()
        self.lengths["/av1.m4s"] = None
        for data in (b"", middle[:127], middle[:-1], self.bodies["/init.mp4"]):
            self.bodies["/av1.m4s"] = data
            for engine in ("builtin", "ffmpeg"):
                with self.subTest(engine=engine, middle_size=len(data)):
                    self.assert_rejected(engine)
                    self.assertIn("/av1.m4s", self.hits)

        offset = middle.index(b"mdat") - 4
        self.assertIn(b"sidx", middle[:offset])
        open_mdat = middle[:offset] + bytes(4) + middle[offset + 4:]
        self.bodies["/av1.m4s"] = open_mdat
        for engine in ("builtin", "ffmpeg"):
            path = self.download(engine)
            self.assertEqual(path.read_bytes(), complete[engine])
            path.unlink()

        no_map = b"\n".join(line for line in original["/main.m3u8"].split(b"\n")
                            if not line.startswith(b"#EXT-X-MAP:"))
        self.assertNotEqual(no_map, original["/main.m3u8"])
        self.bodies = {**original, "/main.m3u8": no_map, "/av0.m4s": original["/init.mp4"] + original["/av0.m4s"]}
        for engine in ("builtin", "ffmpeg"):
            path = self.download(engine)
            self.assertEqual(path.read_bytes(), complete[engine])
            path.unlink()

        for name, data in (("/main.m3u8", no_map), ("/av1.m4s", open_mdat[:offset + 9]),
                           ("/init.mp4", b"not found"), ("/init.mp4", original["/av0.m4s"])):
            self.bodies = {**original, name: data}
            self.bodies.update({"/good" + k: v for k, v in original.items()})
            self.lengths = {name: None}
            for engine in ("builtin", "ffmpeg"):
                with self.subTest(engine=engine, path=name, size=len(data)):
                    self.routes = ["/main.m3u8"]
                    self.assert_rejected(engine)
                    self.assertIn(name, self.hits)
                    self.routes.append("/good/main.m3u8")
                    path = self.download(engine)
                    self.assertIn("/good/main.m3u8", self.hits)
                    self.assertEqual(path.read_bytes(), complete[engine])
                    path.unlink()
