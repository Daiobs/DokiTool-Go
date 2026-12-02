"""Offline & local-ffmpeg regression tests for optional client-side media_bundle (SE-2)."""
from __future__ import annotations

import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import api_client  # type: ignore
import cli  # type: ignore
import media_bundle  # type: ignore
import security  # type: ignore
import subtitles as sub_mod  # type: ignore


class _FakeStreamResp:
    def __init__(self, status: int, headers: dict[str, str], body: bytes) -> None:
        self.status = status
        self.headers = dict(headers)
        self._buf = io.BytesIO(body)

    def read(self, amt: int = -1) -> bytes:
        return self._buf.read(amt)

    def close(self) -> None:
        self._buf.close()


class _FakeFetcher:
    """In-memory SafeHTTPFetcher double exercising real DokiToolClient + download_media + subtitles."""

    def __init__(self, responses: dict[str, tuple[int, dict[str, str], bytes]]) -> None:
        self._responses = responses
        self.calls: list[tuple[str, str]] = []
        self.no_proxy = False
        self.timeout = 30.0

    def _lookup(self, url: str) -> tuple[int, dict[str, str], bytes]:
        for key, val in self._responses.items():
            if url == key or url.startswith(key):
                return val
        raise security.HTTPStatusError(404, url, {}, b"not found")

    def open_url(self, url: str, *, headers=None, **kwargs):
        self.calls.append(("OPEN", url))
        status, hdrs, body = self._lookup(url)
        return _FakeStreamResp(status, hdrs, body), url

    def fetch_bytes(self, url: str, *, max_bytes: int, headers=None, **kwargs):
        self.calls.append(("FETCH", url))
        status, hdrs, body = self._lookup(url)
        return security.FetchResponse(status=status, url=url, headers=hdrs, body=body)

    def download_to_file(self, url: str, dest_part_path: Path, output_dir: Path, *, max_bytes=None, headers=None, **kwargs):
        self.calls.append(("DOWNLOAD", url))
        status, hdrs, body = self._lookup(url)
        if status >= 400:
            raise security.HTTPStatusError(status, url, hdrs, body)
        dest_part_path.write_bytes(body)
        return len(body), hdrs, url

    def close(self) -> None:
        return None


def _ffmpeg_available() -> bool:
    return bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


class MediaBundleUnitTests(unittest.TestCase):
    def test_select_compact_analysis_variant_prefers_576p_or_720p_over_4k(self) -> None:
        item = {
            "id": "dy-1",
            "type": "video",
            "variants": [
                {
                    "id": "v-4k",
                    "state": "ready",
                    "metadata": {"width": 3840, "height": 2160, "has_audio": True},
                    "delivery": {"kind": "file", "sources": [{"url": "https://cdn.example/4k.mp4", "size_bytes": 394_000_000}]},
                },
                {
                    "id": "v-720p-silent",
                    "state": "ready",
                    "metadata": {"width": 1280, "height": 720, "has_audio": False},
                    "delivery": {"kind": "file", "sources": [{"url": "https://cdn.example/720s.mp4", "size_bytes": 4_000_000}]},
                },
                {
                    "id": "v-576p",
                    "state": "ready",
                    "metadata": {"width": 1024, "height": 576, "has_audio": True},
                    "delivery": {"kind": "file", "sources": [{"url": "https://cdn.example/576.mp4", "size_bytes": 6_500_000}]},
                },
                {
                    "id": "v-720p",
                    "state": "ready",
                    "metadata": {"width": 1280, "height": 720, "has_audio": True},
                    "delivery": {"kind": "file", "sources": [{"url": "https://cdn.example/720.mp4", "size_bytes": 15_000_000}]},
                },
            ],
        }
        self.assertEqual(media_bundle.select_compact_analysis_variant(item), "v-576p")

    def test_stratify_scene_timestamps_covers_full_timeline_not_only_prefix(self) -> None:
        # 40 rapid cuts across an 80s video (25 of them in the first 30s!)
        raw = [i * 1.1 for i in range(25)] + [34.0, 41.5, 48.0, 55.2, 62.5, 71.8, 76.2]
        chosen = media_bundle.stratify_scene_timestamps(
            raw, duration_sec=80.0, max_frames=12, min_gap_sec=1.5
        )
        self.assertLessEqual(len(chosen), 12)
        self.assertEqual(chosen[0], 0.0)
        self.assertGreaterEqual(chosen[-1], 70.0, f"Expected full-timeline coverage, got {chosen}")
        for a, b in zip(chosen, chosen[1:]):
            self.assertGreaterEqual(b - a, 1.5 - 1e-9)

    def test_cli_forbids_argv_token_and_requires_allow_write(self) -> None:
        self.assertEqual(media_bundle.main(["https://example.com/v/1", "--token", "secret", "--output-dir", "/tmp"]), 2)
        with tempfile.TemporaryDirectory() as td:
            rc = media_bundle.main(["https://example.com/v/1", "--output-dir", td])
            self.assertEqual(rc, 1)

    def test_degradation_when_ffmpeg_disabled_or_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "dummy.mp4"
            p.write_bytes(b"0000ftypisom")
            disabled = media_bundle.extract_stratified_scene_keyframes(
                p, Path(td) / "kf1", allow_ffmpeg=False, ffmpeg_bin="/usr/bin/ffmpeg"
            )
            self.assertEqual(disabled["status"], "skipped_disabled")
            missing = media_bundle.extract_stratified_scene_keyframes(
                p, Path(td) / "kf2", allow_ffmpeg=True, ffmpeg_bin=None
            )
            self.assertEqual(missing["status"], "skipped_missing_ffmpeg")
            desc_missing = media_bundle.probe_media_descriptor(p, allow_ffmpeg=True, ffprobe_bin=None)
            self.assertEqual(desc_missing["status"], "unavailable_missing_ffprobe")
            asr_missing = media_bundle.export_asr_ready_audio(
                p, Path(td) / "asr.wav", allow_ffmpeg=True, ffmpeg_bin=None, ffprobe_bin=None
            )
            self.assertEqual(asr_missing["status"], "skipped_missing_ffmpeg")
            self.assertFalse(asr_missing["asr_executed"])

    def test_manifest_sanitization_rejects_signed_cdn_urls(self) -> None:
        with self.assertRaises(security.SecurityError):
            media_bundle._assert_manifest_sanitized(
                {"leak": "https://cdn.example/v.mp4?auth_key=12345&sign=abcdef"}
            )

    @unittest.skipUnless(_ffmpeg_available(), "ffmpeg/ffprobe not installed")
    def test_end_to_end_multiscene_subtitled_bundle_single_parse_and_redacted(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            synth_mp4 = root / "source_tutorial.mp4"
            subprocess.run(
                [
                    "ffmpeg", "-hide_banner", "-nostdin", "-y",
                    "-f", "lavfi", "-i", "color=c=0x1e3a8a:s=640x360:d=3:r=24",
                    "-f", "lavfi", "-i", "testsrc2=s=640x360:d=3:r=24",
                    "-f", "lavfi", "-i", "color=c=0xf59e0b:s=640x360:d=3:r=24",
                    "-f", "lavfi", "-i", "smptebars=s=640x360:d=3:r=24",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=12",
                    "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]",
                    "-map", "[v]", "-map", "4:a",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    str(synth_mp4),
                ],
                check=True,
                capture_output=True,
                timeout=30.0,
            )
            vtt = "\n".join([
                "WEBVTT", "",
                "00:00:00.000 --> 00:00:02.800", "Slide 1: Unified contract.", "",
                "00:00:03.000 --> 00:00:05.800", "Slide 2: Extension bridge.", "",
                "00:00:06.000 --> 00:00:08.800", "Slide 3: OPFS muxing.", "",
                "00:00:09.000 --> 00:00:11.800", "Slide 4: Multimodal bundle.", "",
            ])
            fake_env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "douyin",
                    "content_id": "se2_demo_001",
                    "title": "SE2 Multi-Scene Tutorial",
                    "description": "Tutorial caption preserved in bundle manifest.",
                    "source_url": "https://www.douyin.com/video/se2_demo_001?xsec_token=SECRET_SHOULD_REDACT",
                    "published_at": "2026-12-01T00:00:00Z",
                    "default_item_id": "item-1",
                    "items": [
                        {
                            "id": "item-1",
                            "index": 1,
                            "type": "video",
                            "state": "ready",
                            "duration_ms": 12000,
                            "default": {
                                "variant_id": "v-4k",
                                "source_id": "s-4k",
                                "url": "https://cdn.example/4k.mp4?sign=SECRET_SIG",
                            },
                            "variants": [
                                {
                                    "id": "v-4k",
                                    "label": "2160p",
                                    "state": "ready",
                                    "metadata": {"width": 3840, "height": 2160, "extension": "mp4", "has_audio": True, "evidence": "upstream"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s-4k", "url": "https://cdn.example/4k.mp4?sign=SECRET_SIG", "size_bytes": 300_000_000}]},
                                },
                                {
                                    "id": "v-540p",
                                    "label": "540p",
                                    "state": "ready",
                                    "metadata": {"width": 960, "height": 540, "extension": "mp4", "has_audio": True, "evidence": "upstream"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s-540", "url": "https://cdn.example/540p.mp4?sign=SECRET_SIG", "size_bytes": 4_000_000}]},
                                },
                            ],
                        }
                    ],
                    "attachments": [
                        {
                            "id": "sub-en",
                            "role": "subtitle",
                            "language": "en",
                            "title": "English",
                            "track_kind": "manual",
                            "resource": {
                                "metadata": {"mime_type": "text/vtt", "extension": "vtt"},
                                "delivery": {
                                    "kind": "file",
                                    "sources": [{"id": "sub-s1", "url": "https://cdn.example/en.vtt?sign=SECRET_SUB"}],
                                },
                            },
                        }
                    ],
                },
            }

            mp4_bytes = synth_mp4.read_bytes()
            fetcher = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (
                    200,
                    {"content-type": "application/json"},
                    json.dumps(fake_env).encode("utf-8"),
                ),
                "https://cdn.example/540p.mp4": (
                    200,
                    {"content-type": "video/mp4", "content-length": str(len(mp4_bytes))},
                    mp4_bytes,
                ),
                "https://cdn.example/en.vtt": (
                    200,
                    {"content-type": "text/vtt"},
                    vtt.encode("utf-8"),
                ),
            })
            client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher)

            out_root = root / "out"
            res = media_bundle.build_multimodal_bundle(
                client,
                "https://www.douyin.com/video/se2_demo_001",
                out_root,
                allow_write=True,
                allow_ffmpeg=True,
                prepare_asr_audio=True,
            )

            parse_calls = [c for c in fetcher.calls if "/api/parse" in c[1]]
            self.assertEqual(len(parse_calls), 1, f"Bundle must reuse a single /api/parse call, got {parse_calls}")
            dl_calls = [c for c in fetcher.calls if "540p.mp4" in c[1]]
            self.assertGreaterEqual(len(dl_calls), 1, f"Compact <=720p variant must be downloaded instead of 4K: {fetcher.calls}")
            self.assertFalse(any("4k.mp4" in c[1] for c in fetcher.calls), "4K variant should not be downloaded")

            manifest_path = Path(res["manifest_path"])
            self.assertTrue(manifest_path.is_file())
            manifest_raw = manifest_path.read_text("utf-8")
            self.assertNotIn("SECRET_SIG", manifest_raw)
            self.assertNotIn("SECRET_SUB", manifest_raw)
            self.assertNotIn("SECRET_SHOULD_REDACT", manifest_raw)

            m = res["manifest"]
            self.assertFalse(m["honesty"]["semantic_video_understanding_executed"])
            self.assertFalse(m["honesty"]["asr_transcription_executed"])
            self.assertEqual(m["media"]["selected_variant_id"], "v-540p")
            self.assertEqual(m["subtitles"]["count"], 1)
            self.assertEqual(m["keyframes"]["status"], "extracted")
            self.assertEqual(m["keyframes"]["kept_frames"], 4)
            self.assertEqual([f["timestamp_ms"] for f in m["keyframes"]["frames"]], [0, 3000, 6000, 9000])
            self.assertEqual(sum(1 for f in m["keyframes"]["frames"] if f.get("subtitle_excerpt")), 4)
            self.assertEqual(m["asr_audio"]["status"], "ready_for_downstream_asr_not_executed")
            self.assertEqual(m["asr_audio"]["descriptor"]["audio"]["sample_rate"], 16000)
            self.assertEqual(m["asr_audio"]["descriptor"]["audio"]["channels"], 1)

            # No-clobber check when overwrite=False
            with self.assertRaises(media_bundle.DownloadError):
                media_bundle.build_multimodal_bundle(
                    client,
                    "https://www.douyin.com/video/se2_demo_001",
                    out_root,
                    allow_write=True,
                    allow_ffmpeg=False,
                    overwrite=False,
                )

            # Overwrite check: plant a stale keyframe file and verify overwrite cleans it
            stale_kf = Path(res["bundle_dir"]) / "keyframes" / "kf_999_999000ms.jpg"
            stale_kf.write_bytes(b"stale")
            res2 = media_bundle.build_multimodal_bundle(
                client,
                "https://www.douyin.com/video/se2_demo_001",
                out_root,
                allow_write=True,
                allow_ffmpeg=True,
                overwrite=True,
                max_keyframes=2,
            )
            self.assertFalse(stale_kf.exists(), "Stale keyframes must be removed on overwrite")
            self.assertEqual(res2["manifest"]["keyframes"]["kept_frames"], 2)

    @unittest.skipUnless(_ffmpeg_available(), "ffmpeg/ffprobe not installed")
    def test_static_single_scene_video_keeps_opening_frame(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            static_mp4 = root / "static.mp4"
            subprocess.run(
                [
                    "ffmpeg", "-hide_banner", "-nostdin", "-y",
                    "-f", "lavfi", "-i", "color=c=0x111827:s=320x240:d=4:r=12",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p",
                    str(static_mp4),
                ],
                check=True,
                capture_output=True,
                timeout=20.0,
            )
            kf = media_bundle.extract_stratified_scene_keyframes(
                static_mp4,
                root / "kf",
                allow_ffmpeg=True,
                ffmpeg_bin=shutil.which("ffmpeg"),
                duration_sec=4.0,
            )
            self.assertEqual(kf["status"], "extracted")
            self.assertEqual(kf["kept_frames"], 1)
            self.assertEqual(kf["frames"][0]["timestamp_ms"], 0)

    def test_non_video_image_item_skips_keyframes_and_asr_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            fake_jpg = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"
            fake_env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "img_note_001",
                    "title": "Image Note",
                    "source_url": "https://www.xiaohongshu.com/explore/img_note_001",
                    "default_item_id": "img-1",
                    "items": [
                        {
                            "id": "img-1",
                            "index": 1,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s1", "url": "https://cdn.example/p1.jpg?sign=SECRET_IMG"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "label": "原图",
                                    "state": "ready",
                                    "metadata": {"width": 1080, "height": 1440, "extension": "jpg", "mime_type": "image/jpeg", "evidence": "upstream"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example/p1.jpg?sign=SECRET_IMG"}]},
                                }
                            ],
                        }
                    ],
                },
            }
            fetcher = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(fake_env).encode("utf-8")),
                "https://cdn.example/p1.jpg": (200, {"content-type": "image/jpeg"}, fake_jpg),
            })
            client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher)
            res = media_bundle.build_multimodal_bundle(
                client,
                "https://www.xiaohongshu.com/explore/img_note_001",
                root / "out",
                allow_write=True,
                allow_ffmpeg=False,
                prepare_asr_audio=True,
            )
            m = res["manifest"]
            self.assertEqual(m["keyframes"]["status"], "skipped_non_video")
            self.assertEqual(m["asr_audio"]["status"], "skipped_no_audio")
            self.assertNotIn("SECRET_IMG", Path(res["manifest_path"]).read_text("utf-8"))

    @unittest.skipUnless(_ffmpeg_available(), "ffmpeg/ffprobe not installed")
    def test_live_photo_pair_indexes_motion_companion_and_extracts_keyframes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            motion_mp4 = root / "lp_motion.mp4"
            subprocess.run(
                [
                    "ffmpeg", "-hide_banner", "-nostdin", "-y",
                    "-f", "lavfi", "-i", "color=c=0x10b981:s=320x240:d=2:r=24",
                    "-f", "lavfi", "-i", "smptebars=s=320x240:d=2:r=24",
                    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=44100:duration=4",
                    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
                    "-map", "[v]", "-map", "2:a",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    str(motion_mp4),
                ],
                check=True,
                capture_output=True,
                timeout=30.0,
            )
            fake_jpg = b"\xff\xd8\xff\xe0" + b"\x00" * 48 + b"\xff\xd9"
            motion_bytes = motion_mp4.read_bytes()
            lp_env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "lp_pair_001",
                    "title": "LivePhoto Motion Test",
                    "source_url": "https://www.xiaohongshu.com/explore/lp_pair_001?xsec_token=SECRET_LP",
                    "default_item_id": "lp-1",
                    "items": [
                        {
                            "id": "lp-1",
                            "index": 1,
                            "type": "live_photo",
                            "state": "ready",
                            "variants": [
                                {
                                    "id": "pair-orig",
                                    "label": "LivePhoto",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "evidence": "upstream"},
                                    "delivery": {
                                        "kind": "pair",
                                        "resources": [
                                            {
                                                "role": "image",
                                                "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                                "delivery": {
                                                    "kind": "file",
                                                    "sources": [{"id": "s-img", "url": "https://cdn.example/lp.jpg?sign=SECRET_IMG"}],
                                                },
                                            },
                                            {
                                                "role": "motion",
                                                "metadata": {"extension": "mp4", "mime_type": "video/mp4"},
                                                "delivery": {
                                                    "kind": "file",
                                                    "sources": [{"id": "s-mov", "url": "https://cdn.example/lp.mp4?sign=SECRET_MOV"}],
                                                },
                                            },
                                        ],
                                    },
                                }
                            ],
                        }
                    ],
                },
            }
            fetcher = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(lp_env).encode("utf-8")),
                "https://cdn.example/lp.jpg": (200, {"content-type": "image/jpeg"}, fake_jpg),
                "https://cdn.example/lp.mp4": (200, {"content-type": "video/mp4", "content-length": str(len(motion_bytes))}, motion_bytes),
            })
            client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher)
            res = media_bundle.build_multimodal_bundle(
                client,
                "https://www.xiaohongshu.com/explore/lp_pair_001",
                root / "out",
                allow_write=True,
                allow_ffmpeg=True,
                prepare_asr_audio=True,
            )
            m = res["manifest"]
            self.assertEqual(m["media"]["item_type"], "live_photo")
            self.assertTrue(m["media"]["relative_path"].endswith(".jpg"))
            companions = m["media"].get("companion_files") or []
            self.assertEqual(len(companions), 1)
            self.assertEqual(companions[0]["role"], "motion")
            self.assertTrue(companions[0]["relative_path"].endswith(".mp4"))
            self.assertEqual(companions[0]["bytes"], len(motion_bytes))
            self.assertEqual(len(companions[0]["sha256"]), 64)
            self.assertEqual(companions[0]["descriptor"]["status"], "probed")
            self.assertEqual(m["keyframes"]["status"], "extracted")
            self.assertGreaterEqual(m["keyframes"]["kept_frames"], 1)
            self.assertEqual(m["asr_audio"]["status"], "ready_for_downstream_asr_not_executed")
            manifest_raw = Path(res["manifest_path"]).read_text("utf-8")
            self.assertNotIn("SECRET_LP", manifest_raw)
            self.assertNotIn("SECRET_IMG", manifest_raw)
            self.assertNotIn("SECRET_MOV", manifest_raw)

    def test_deferred_item_resolves_once_selects_compact_variant_and_extracts_resolved_subtitles(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            def_parse_env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "bilibili",
                    "content_id": "BV_DEF_001",
                    "title": "Deferred Course",
                    "source_url": "https://www.bilibili.com/video/BV_DEF_001",
                    "items": [
                        {
                            "id": "p1",
                            "index": 1,
                            "type": "image",
                            "state": "ready",
                            "variants": [
                                {
                                    "id": "img-1",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s-img", "url": "https://cdn.example/p1.jpg"}]},
                                }
                            ],
                        },
                        {
                            "id": "p2",
                            "index": 2,
                            "type": "video",
                            "state": "deferred",
                            "resolve_url": "/api/resolve?token=def_p2",
                        },
                    ],
                },
            }
            def_resolve_env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "bilibili",
                    "content_id": "BV_DEF_001",
                    "title": "Deferred Course P2",
                    "source_url": "https://www.bilibili.com/video/BV_DEF_001?p=2",
                    "items": [
                        {
                            "id": "p2",
                            "index": 2,
                            "type": "video",
                            "state": "ready",
                            "duration_ms": 15000,
                            "default": {"variant_id": "v-4k", "source_id": "s-4k", "url": "https://cdn.example/p2_4k.mp4?sign=SECRET_4K"},
                            "variants": [
                                {
                                    "id": "v-4k",
                                    "label": "4K",
                                    "state": "ready",
                                    "metadata": {"width": 3840, "height": 2160, "extension": "mp4", "has_audio": True},
                                    "delivery": {"kind": "file", "sources": [{"id": "s-4k", "url": "https://cdn.example/p2_4k.mp4?sign=SECRET_4K", "size_bytes": 500_000_000}]},
                                },
                                {
                                    "id": "v-540p",
                                    "label": "540p",
                                    "state": "ready",
                                    "metadata": {"width": 960, "height": 540, "extension": "mp4", "has_audio": True},
                                    "delivery": {"kind": "file", "sources": [{"id": "s-540", "url": "https://cdn.example/p2_540p.mp4?sign=SECRET_540", "size_bytes": 5_000_000}]},
                                },
                            ],
                        }
                    ],
                    "attachments": [
                        {
                            "id": "sub-p2",
                            "role": "subtitle",
                            "language": "en",
                            "track_kind": "manual",
                            "resource": {
                                "metadata": {"extension": "vtt", "mime_type": "text/vtt"},
                                "delivery": {"kind": "file", "sources": [{"id": "ss1", "url": "https://cdn.example/p2.vtt?sign=SECRET_SUB"}]},
                            },
                        }
                    ],
                },
            }
            fake_mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64
            fake_jpg = b"\xff\xd8\xff\xe0" + b"\x00" * 32 + b"\xff\xd9"
            fetcher = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(def_parse_env).encode("utf-8")),
                "https://snap.dokitool.com/api/resolve": (200, {"content-type": "application/json"}, json.dumps(def_resolve_env).encode("utf-8")),
                "https://cdn.example/p2_540p.mp4": (200, {"content-type": "video/mp4"}, fake_mp4),
                "https://cdn.example/p1.jpg": (200, {"content-type": "image/jpeg"}, fake_jpg),
                "https://cdn.example/p2.vtt": (200, {"content-type": "text/vtt"}, b"WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nResolved part 2.\n"),
            })
            client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher)
            out_dir = root / "out"
            res_p2 = media_bundle.build_multimodal_bundle(
                client,
                "https://www.bilibili.com/video/BV_DEF_001",
                out_dir,
                allow_write=True,
                allow_ffmpeg=False,
                item_id="p2",
            )
            # Extracting a second distinct item_id (p1) into the same output_dir must not collide with p2's bundle dir
            res_p1 = media_bundle.build_multimodal_bundle(
                client,
                "https://www.bilibili.com/video/BV_DEF_001",
                out_dir,
                allow_write=True,
                allow_ffmpeg=False,
                item_id="p1",
            )
            self.assertNotEqual(res_p2["bundle_dir"], res_p1["bundle_dir"])
            m = res_p2["manifest"]
            self.assertEqual(m["provenance"]["parse_api_calls"], 1)
            self.assertEqual(m["provenance"]["resolve_api_calls"], 1)
            self.assertEqual(m["media"]["selected_variant_id"], "v-540p")
            self.assertTrue(m["media"]["compact_analysis_selection"])
            self.assertEqual(m["subtitles"]["count"], 1)
            resolve_calls = [c for c in fetcher.calls if "/api/resolve" in c[1]]
            self.assertEqual(len(resolve_calls), 1, f"Deferred item must resolve exactly once, got {resolve_calls}")
            self.assertFalse(any("p2_4k.mp4" in c[1] for c in fetcher.calls), "4K variant must not be fetched")
            manifest_raw = Path(res_p2["manifest_path"]).read_text("utf-8")
            self.assertNotIn("SECRET_4K", manifest_raw)
            self.assertNotIn("SECRET_540", manifest_raw)
            self.assertNotIn("SECRET_SUB", manifest_raw)

    def test_cli_main_constructs_client_with_no_proxy_and_fails_cleanly_on_allow_write(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            rc = media_bundle.main(["https://www.douyin.com/video/1", "--output-dir", td, "--no-proxy"])
            self.assertEqual(rc, 1)

    def test_keyframe_and_asr_reject_preplanted_symlinks_without_writing_outside_jail(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            outside_target = root / "outside_secret.txt"
            outside_target.write_bytes(b"ORIGINAL_OUTSIDE_CONTENT")
            dummy_vid = root / "dummy.mp4"
            dummy_vid.write_bytes(b"\x00\x00\x00\x18ftypmp42")

            kf_dir = root / "keyframes"
            kf_dir.mkdir()
            (kf_dir / "kf_001_0ms.jpg").symlink_to(outside_target)

            with self.assertRaises(security.SecurityError):
                media_bundle.extract_stratified_scene_keyframes(
                    dummy_vid,
                    kf_dir,
                    allow_ffmpeg=True,
                    ffmpeg_bin="/usr/bin/ffmpeg",
                    subprocess_runner=lambda *a, **kw: (_ for _ in ()).throw(AssertionError("ffmpeg must not run")),
                )
            self.assertEqual(outside_target.read_bytes(), b"ORIGINAL_OUTSIDE_CONTENT")

            # Direct ASR symlink attack check
            asr_symlink = root / "audio_asr_16k.wav"
            asr_symlink.symlink_to(outside_target)
            with self.assertRaises(security.SecurityError):
                media_bundle.export_asr_ready_audio(
                    dummy_vid,
                    asr_symlink,
                    allow_ffmpeg=True,
                    ffmpeg_bin="/usr/bin/ffmpeg",
                    ffprobe_bin=None,
                    subprocess_runner=lambda *a, **kw: (_ for _ in ()).throw(AssertionError("ffmpeg must not run")),
                )
            self.assertEqual(outside_target.read_bytes(), b"ORIGINAL_OUTSIDE_CONTENT")

    def test_overwrite_replaces_atomically_cleans_stale_artifacts_and_preserves_existing_on_failure(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            fake_jpg_v1 = b"\xff\xd8\xff\xe0" + b"\x11" * 64 + b"\xff\xd9"
            fake_jpg_v2 = b"\xff\xd8\xff\xe0" + b"\x22" * 64 + b"\xff\xd9"
            sub_vtt = b"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nOld subtitle.\n"
            env_v1 = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "atomic_001",
                    "title": "Atomic Bundle V1",
                    "source_url": "https://www.xiaohongshu.com/explore/atomic_001",
                    "default_item_id": "it-1",
                    "items": [
                        {
                            "id": "it-1",
                            "index": 1,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s1", "url": "https://cdn.example/v1.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example/v1.jpg"}]},
                                }
                            ],
                        }
                    ],
                    "attachments": [
                        {
                            "id": "sub-1",
                            "role": "subtitle",
                            "language": "en",
                            "track_kind": "manual",
                            "resource": {
                                "metadata": {"extension": "vtt", "mime_type": "text/vtt"},
                                "delivery": {"kind": "file", "sources": [{"id": "ss1", "url": "https://cdn.example/old.vtt"}]},
                            },
                        }
                    ],
                },
            }
            out_dir = root / "out"
            fetcher_v1 = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env_v1).encode("utf-8")),
                "https://cdn.example/v1.jpg": (200, {"content-type": "image/jpeg"}, fake_jpg_v1),
                "https://cdn.example/old.vtt": (200, {"content-type": "text/vtt"}, sub_vtt),
            })
            c1 = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher_v1)
            r1 = media_bundle.build_multimodal_bundle(
                c1,
                "https://www.xiaohongshu.com/explore/atomic_001",
                out_dir,
                allow_write=True,
                allow_ffmpeg=False,
                include_subtitles=True,
            )
            bundle_dir = Path(r1["bundle_dir"])
            stale_sub = bundle_dir / "subtitles" / "sub_01_en.vtt"
            stale_wav = bundle_dir / "audio_asr_16k.wav"
            stale_wav.write_bytes(b"STALE_WAV")
            self.assertTrue(stale_sub.is_file())
            self.assertEqual(r1["manifest"]["provenance"]["refresh_api_calls"], 0)
            v1_manifest_bytes = Path(r1["manifest_path"]).read_bytes()

            # Failed --overwrite MUST leave existing valid bundle untouched & leave 0 staging dirs
            fetcher_fail = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env_v1).encode("utf-8")),
                # v1.jpg intentionally missing -> 404 download error
            })
            c_fail = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher_fail)
            with self.assertRaises(media_bundle.DownloadError):
                media_bundle.build_multimodal_bundle(
                    c_fail,
                    "https://www.xiaohongshu.com/explore/atomic_001",
                    out_dir,
                    allow_write=True,
                    allow_ffmpeg=False,
                    overwrite=True,
                )
            self.assertEqual(Path(r1["manifest_path"]).read_bytes(), v1_manifest_bytes)
            self.assertEqual([p.name for p in out_dir.iterdir()], [bundle_dir.name])

            # Successful --overwrite with include_subtitles=False replaces cleanly with 0 stale files
            fetcher_v2 = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env_v1).encode("utf-8")),
                "https://cdn.example/v1.jpg": (200, {"content-type": "image/jpeg"}, fake_jpg_v2),
            })
            c2 = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher_v2)
            r2 = media_bundle.build_multimodal_bundle(
                c2,
                "https://www.xiaohongshu.com/explore/atomic_001",
                out_dir,
                allow_write=True,
                allow_ffmpeg=False,
                overwrite=True,
                include_subtitles=False,
            )
            self.assertFalse(stale_sub.exists(), "stale subtitle must be removed on --overwrite")
            self.assertFalse(stale_wav.exists(), "stale WAV must be removed on --overwrite")
            self.assertFalse((bundle_dir / "subtitles").exists())
            self.assertEqual([p.name for p in out_dir.iterdir()], [bundle_dir.name])
            self.assertEqual(r2["manifest"]["media"]["bytes"], len(fake_jpg_v2))

    def test_provenance_records_refresh_api_calls_when_expired_url_refreshes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            fake_jpg = b"\xff\xd8\xff\xe0" + b"\x33" * 48 + b"\xff\xd9"
            expired_env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "refresh_001",
                    "title": "Refresh Accounting Test",
                    "source_url": "https://www.xiaohongshu.com/explore/refresh_001",
                    "refresh_url": "/api/parse?url=https%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2Frefresh_001&fresh=1",
                    "default_item_id": "it-1",
                    "items": [
                        {
                            "id": "it-1",
                            "index": 1,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s1", "url": "https://cdn.example/expired.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example/expired.jpg"}]},
                                }
                            ],
                        }
                    ],
                },
            }
            fresh_env = json.loads(json.dumps(expired_env))
            fresh_env["data"]["items"][0]["default"]["url"] = "https://cdn.example/fresh.jpg"
            fresh_env["data"]["items"][0]["variants"][0]["delivery"]["sources"][0]["url"] = "https://cdn.example/fresh.jpg"

            fetcher = _FakeFetcher({
                "https://snap.dokitool.com/api/parse?url=https%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2Frefresh_001&fresh=1": (
                    200,
                    {"content-type": "application/json"},
                    json.dumps(fresh_env).encode("utf-8"),
                ),
                "https://snap.dokitool.com/api/parse": (
                    200,
                    {"content-type": "application/json"},
                    json.dumps(expired_env).encode("utf-8"),
                ),
                "https://cdn.example/expired.jpg": (403, {}, b"expired"),
                "https://cdn.example/fresh.jpg": (200, {"content-type": "image/jpeg"}, fake_jpg),
            })
            client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher)
            res = media_bundle.build_multimodal_bundle(
                client,
                "https://www.xiaohongshu.com/explore/refresh_001",
                root / "out",
                allow_write=True,
                allow_ffmpeg=False,
            )
            prov = res["manifest"]["provenance"]
            self.assertEqual(prov["parse_api_calls"], 1)
            self.assertEqual(prov["resolve_api_calls"], 0)
            self.assertEqual(prov["refresh_api_calls"], 1)

    def test_all_items_multi_item_bundle_and_fail_closed_limits(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            img1 = b"\xff\xd8\xff\xe0" + b"\x11" * 64 + b"\xff\xd9"
            img2 = b"\xff\xd8\xff\xe0" + b"\x22" * 80 + b"\xff\xd9"
            img3 = b"\xff\xd8\xff\xe0" + b"\x33" * 96 + b"\xff\xd9"
            gallery_env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "album_all_001",
                    "title": "All Items Gallery",
                    "source_url": "https://www.xiaohongshu.com/explore/album_all_001",
                    "default_item_id": "img-1",
                    "items": [
                        {
                            "id": f"img-{i}",
                            "index": i,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": f"s{i}", "url": f"https://cdn.example/img{i}.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": f"s{i}", "url": f"https://cdn.example/img{i}.jpg"}]},
                                }
                            ],
                        }
                        for i in (1, 2, 3)
                    ],
                },
            }
            fetcher = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(gallery_env).encode("utf-8")),
                "https://cdn.example/img1.jpg": (200, {"content-type": "image/jpeg"}, img1),
                "https://cdn.example/img2.jpg": (200, {"content-type": "image/jpeg"}, img2),
                "https://cdn.example/img3.jpg": (200, {"content-type": "image/jpeg"}, img3),
            })
            client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher)

            # 1) Mutually exclusive flags fail closed
            with self.assertRaises(media_bundle.DownloadError):
                media_bundle.build_multimodal_bundle(
                    client, "https://www.xiaohongshu.com/explore/album_all_001", root / "out_err",
                    allow_write=True, all_items=True, item_id="img-1",
                )

            # 2) Valid 3-item gallery bundles in ONE /api/parse call
            res = media_bundle.build_multimodal_bundle(
                client,
                "https://www.xiaohongshu.com/explore/album_all_001",
                root / "out_ok",
                allow_write=True,
                allow_ffmpeg=False,
                all_items=True,
            )
            manifest = res["manifest"]
            self.assertEqual(manifest["provenance"]["parse_api_calls"], 1)
            self.assertTrue(manifest["all_items"])
            self.assertEqual(manifest["item_count"], 3)
            self.assertEqual(len(manifest["items"]), 3)
            rel_paths = [entry["media"]["relative_path"] for entry in manifest["items"]]
            self.assertEqual(len(set(rel_paths)), 3)
            for entry in manifest["items"]:
                self.assertEqual(entry["status"], "ok")
                self.assertTrue((Path(res["bundle_dir"]) / entry["media"]["relative_path"]).is_file())

            # 3) >20 items fails closed (never truncates)
            huge_env = json.loads(json.dumps(gallery_env))
            huge_env["data"]["content_id"] = "album_too_many"
            huge_env["data"]["items"] = [
                {
                    "id": f"img-{i}",
                    "index": i,
                    "type": "image",
                    "state": "ready",
                    "default": {"variant_id": "orig", "source_id": f"s{i}", "url": f"https://cdn.example/img1.jpg"},
                    "variants": [
                        {
                            "id": "orig",
                            "state": "ready",
                            "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                            "delivery": {"kind": "file", "sources": [{"id": f"s{i}", "url": "https://cdn.example/img1.jpg"}]},
                        }
                    ],
                }
                for i in range(1, media_bundle.MAX_MULTI_ITEM_DOWNLOAD + 2)
            ]
            fetcher_huge = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(huge_env).encode("utf-8")),
            })
            c_huge = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fetcher_huge)
            with self.assertRaises(media_bundle.DownloadError) as ctx:
                media_bundle.build_multimodal_bundle(
                    c_huge, "https://www.xiaohongshu.com/explore/album_too_many", root / "out_huge",
                    allow_write=True, all_items=True,
                )
            self.assertEqual(ctx.exception.code, "MULTI_ITEM_LIMIT_EXCEEDED")

    def test_wav_size_cap_and_total_bundle_size_cap(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src_media = root / "sample.mp4"
            src_media.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)

            # 1) Pre-check skips spawning ffmpeg when duration * 32KB/s exceeds max_asr_wav_bytes
            spawn_calls = []
            def _never_run(*args, **kwargs):
                spawn_calls.append(args)
                raise AssertionError("ffmpeg must not be spawned when duration pre-check exceeds max_asr_wav_bytes")

            pre_res = media_bundle.export_asr_ready_audio(
                src_media,
                root / "pre_cap.wav",
                allow_ffmpeg=True,
                ffmpeg_bin="/usr/bin/ffmpeg",
                ffprobe_bin="/usr/bin/ffprobe",
                duration_sec=120.0,
                max_wav_bytes=64 * 1024,
                subprocess_runner=_never_run,
            )
            self.assertEqual(pre_res["status"], "skipped_exceeds_max_bytes")
            self.assertEqual(spawn_calls, [])
            self.assertFalse((root / "pre_cap.wav").exists())

            # 2) Post-check discards oversized WAV when duration was unknown
            def _fake_big_wav(cmd, **_kwargs):
                out_path = Path(cmd[-1])
                out_path.write_bytes(b"RIFF" + b"\x00" * 2048)
                return subprocess.CompletedProcess(cmd, 0, "", "")

            post_res = media_bundle.export_asr_ready_audio(
                src_media,
                root / "post_cap.wav",
                allow_ffmpeg=True,
                ffmpeg_bin="/usr/bin/ffmpeg",
                ffprobe_bin=None,
                duration_sec=None,
                max_wav_bytes=512,
                subprocess_runner=_fake_big_wav,
            )
            self.assertEqual(post_res["status"], "skipped_exceeds_max_bytes")
            self.assertFalse((root / "post_cap.wav").exists())

            # 3) Total bundle cap fails closed with 0 residue and never clobbers an existing bundle
            out_dir = root / "bundles"
            small_img = b"\xff\xd8\xff\xe0" + b"\xaa" * 64 + b"\xff\xd9"
            big_img = b"\xff\xd8\xff\xe0" + b"\xbb" * 4096 + b"\xff\xd9"
            env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "cap_001",
                    "title": "Cap Test",
                    "source_url": "https://www.xiaohongshu.com/explore/cap_001",
                    "default_item_id": "it-1",
                    "items": [
                        {
                            "id": "it-1",
                            "index": 1,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s1", "url": "https://cdn.example/cap.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example/cap.jpg"}]},
                                }
                            ],
                        }
                    ],
                },
            }
            c_ok = api_client.DokiToolClient(
                api_base="https://snap.dokitool.com",
                fetcher=_FakeFetcher({
                    "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env).encode("utf-8")),
                    "https://cdn.example/cap.jpg": (200, {"content-type": "image/jpeg"}, small_img),
                }),
            )
            r_ok = media_bundle.build_multimodal_bundle(
                c_ok, "https://www.xiaohongshu.com/explore/cap_001", out_dir,
                allow_write=True, allow_ffmpeg=False, max_bundle_bytes=64 * 1024,
            )
            orig_manifest_bytes = Path(r_ok["manifest_path"]).read_bytes()
            self.assertEqual(r_ok["manifest"]["limits"]["max_bundle_bytes"], 64 * 1024)

            c_big = api_client.DokiToolClient(
                api_base="https://snap.dokitool.com",
                fetcher=_FakeFetcher({
                    "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env).encode("utf-8")),
                    "https://cdn.example/cap.jpg": (200, {"content-type": "image/jpeg"}, big_img),
                }),
            )
            with self.assertRaises((media_bundle.DownloadError, security.SecurityError)):
                media_bundle.build_multimodal_bundle(
                    c_big, "https://www.xiaohongshu.com/explore/cap_001", out_dir,
                    allow_write=True, allow_ffmpeg=False, overwrite=True, max_bundle_bytes=2048,
                )
            self.assertEqual(Path(r_ok["manifest_path"]).read_bytes(), orig_manifest_bytes)
            self.assertEqual([p.name for p in out_dir.iterdir()], [Path(r_ok["bundle_dir"]).name])

    def test_cli_bundle_first_class_subcommand_guards_and_execution(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out_dir = root / "cli_out"

            # 1) Missing --allow-write / --output-dir fails closed with rc=2 and zero writes
            stderr = io.StringIO()
            with mock.patch("sys.stderr", stderr):
                rc = cli.main(["bundle", "https://www.xiaohongshu.com/explore/cli_001", "--output-dir", str(out_dir)])
            self.assertEqual(rc, 2)
            self.assertFalse(out_dir.exists())

            # 2) Passing --token fails closed with rc=2
            stderr2 = io.StringIO()
            with mock.patch("sys.stderr", stderr2):
                rc2 = cli.main(["bundle", "https://www.xiaohongshu.com/explore/cli_001", "--token", "secret"])
            self.assertEqual(rc2, 2)

            # 3) Executing dokitool-agent bundle --all-items --format json & text wires through cli.py cleanly
            img_bytes = b"\xff\xd8\xff\xe0" + b"\x55" * 48 + b"\xff\xd9"
            env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "cli_bundle_001",
                    "title": "CLI Bundle Test",
                    "source_url": "https://www.xiaohongshu.com/explore/cli_bundle_001",
                    "default_item_id": "img-1",
                    "items": [
                        {
                            "id": "img-1",
                            "index": 1,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s1", "url": "https://cdn.example/cli1.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example/cli1.jpg"}]},
                                }
                            ],
                        }
                    ],
                },
            }
            fake_fetcher = _FakeFetcher({
                "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env).encode("utf-8")),
                "https://cdn.example/cli1.jpg": (200, {"content-type": "image/jpeg"}, img_bytes),
            })
            fake_client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", fetcher=fake_fetcher)

            stdout_json = io.StringIO()
            with mock.patch.object(cli, "DokiToolClient", return_value=fake_client), mock.patch("sys.stdout", stdout_json):
                rc_json = cli.main([
                    "bundle",
                    "https://www.xiaohongshu.com/explore/cli_bundle_001",
                    "--allow-write",
                    "--output-dir",
                    str(out_dir),
                    "--all-items",
                    "--max-asr-wav-bytes",
                    "1048576",
                    "--max-bundle-bytes",
                    "10485760",
                    "--format",
                    "json",
                ])
            self.assertEqual(rc_json, 0)
            payload = json.loads(stdout_json.getvalue())
            self.assertTrue(payload["manifest"]["all_items"])
            self.assertEqual(payload["manifest"]["limits"]["max_asr_wav_bytes"], 1048576)
            self.assertEqual(payload["manifest"]["limits"]["max_bundle_bytes"], 10485760)
            self.assertTrue(Path(payload["manifest_path"]).is_file())

            fake_client2 = api_client.DokiToolClient(
                api_base="https://snap.dokitool.com",
                fetcher=_FakeFetcher({
                    "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env).encode("utf-8")),
                    "https://cdn.example/cli1.jpg": (200, {"content-type": "image/jpeg"}, img_bytes),
                }),
            )
            stdout_text = io.StringIO()
            with mock.patch.object(cli, "DokiToolClient", return_value=fake_client2), mock.patch("sys.stdout", stdout_text):
                rc_text = cli.main([
                    "bundle",
                    "https://www.xiaohongshu.com/explore/cli_bundle_001",
                    "--allow-write",
                    "--output-dir",
                    str(out_dir),
                    "--overwrite",
                    "--format",
                    "text",
                ])
            self.assertEqual(rc_text, 0)
            self.assertIn("bundle_dir:", stdout_text.getvalue())
            self.assertIn("status: ok", stdout_text.getvalue())
            self.assertIn("xiaohongshu", stdout_text.getvalue())

    def test_same_root_symlink_bundle_dir_rejected_before_overwrite_and_preserves_target(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out_dir = root / "bundles"
            out_dir.mkdir()
            victim_dir = out_dir / "precious_existing_dir"
            victim_dir.mkdir()
            sentinel = victim_dir / "keep.txt"
            sentinel.write_text("do-not-delete", encoding="utf-8")

            # Symlink pointing to a sibling directory INSIDE the same output_dir root.
            # Previously calling .resolve() before .is_symlink() caused the symlink check
            # to pass and --overwrite to rename + rmtree victim_dir!
            bundle_link = out_dir / "xiaohongshu_sym_001_bundle"
            bundle_link.symlink_to(victim_dir)

            img_bytes = b"\xff\xd8\xff\xe0" + b"\x11" * 48 + b"\xff\xd9"
            env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "sym_001",
                    "title": "Symlink Bypass Guard",
                    "source_url": "https://www.xiaohongshu.com/explore/sym_001",
                    "default_item_id": "img-1",
                    "items": [
                        {
                            "id": "img-1",
                            "index": 1,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s1", "url": "https://cdn.example/sym1.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example/sym1.jpg"}]},
                                }
                            ],
                        }
                    ],
                },
            }
            client = api_client.DokiToolClient(
                api_base="https://snap.dokitool.com",
                fetcher=_FakeFetcher({
                    "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env).encode("utf-8")),
                    "https://cdn.example/sym1.jpg": (200, {"content-type": "image/jpeg"}, img_bytes),
                }),
            )

            with self.assertRaises(security.SecurityError) as ctx:
                media_bundle.build_multimodal_bundle(
                    client,
                    "https://www.xiaohongshu.com/explore/sym_001",
                    out_dir,
                    allow_write=True,
                    allow_ffmpeg=False,
                    overwrite=True,
                )
            self.assertIn("symlinked bundle directory", str(ctx.exception))
            self.assertTrue(bundle_link.is_symlink())
            self.assertTrue(victim_dir.is_dir())
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "do-not-delete")
            self.assertEqual(sorted(p.name for p in out_dir.iterdir()), ["precious_existing_dir", "xiaohongshu_sym_001_bundle"])

    def test_all_items_partial_failure_manifest_cli_text_and_exit_code_4(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out_dir = root / "partial_bundles"
            img_bytes = b"\xff\xd8\xff\xe0" + b"\x42" * 64 + b"\xff\xd9"
            env = {
                "schema_version": "1.0",
                "code": "OK",
                "data": {
                    "platform": "xiaohongshu",
                    "content_id": "partial_001",
                    "title": "Partial Gallery",
                    "source_url": "https://www.xiaohongshu.com/explore/partial_001",
                    "default_item_id": "img-1",
                    "items": [
                        {
                            "id": "img-1",
                            "index": 1,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s1", "url": "https://cdn.example/ok1.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s1", "url": "https://cdn.example/ok1.jpg"}]},
                                }
                            ],
                        },
                        {
                            "id": "img-2",
                            "index": 2,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s2", "url": "https://cdn.example/broken2.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s2", "url": "https://cdn.example/broken2.jpg"}]},
                                }
                            ],
                        },
                        {
                            "id": "img-3",
                            "index": 3,
                            "type": "image",
                            "state": "ready",
                            "default": {"variant_id": "orig", "source_id": "s3", "url": "https://cdn.example/ok3.jpg"},
                            "variants": [
                                {
                                    "id": "orig",
                                    "state": "ready",
                                    "metadata": {"extension": "jpg", "mime_type": "image/jpeg"},
                                    "delivery": {"kind": "file", "sources": [{"id": "s3", "url": "https://cdn.example/ok3.jpg"}]},
                                }
                            ],
                        },
                    ],
                },
            }

            def make_client() -> api_client.DokiToolClient:
                return api_client.DokiToolClient(
                    api_base="https://snap.dokitool.com",
                    fetcher=_FakeFetcher({
                        "https://snap.dokitool.com/api/parse": (200, {"content-type": "application/json"}, json.dumps(env).encode("utf-8")),
                        "https://cdn.example/ok1.jpg": (200, {"content-type": "image/jpeg"}, img_bytes),
                        "https://cdn.example/broken2.jpg": (500, {"content-type": "text/plain"}, b"upstream failed"),
                        "https://cdn.example/ok3.jpg": (200, {"content-type": "image/jpeg"}, img_bytes),
                    }),
                )

            # 1) CLI JSON mode returns exit code 4 and explicit partial manifest fields
            stdout_json = io.StringIO()
            with mock.patch.object(cli, "DokiToolClient", return_value=make_client()), mock.patch("sys.stdout", stdout_json):
                rc_json = cli.main([
                    "bundle",
                    "https://www.xiaohongshu.com/explore/partial_001",
                    "--allow-write",
                    "--output-dir",
                    str(out_dir),
                    "--all-items",
                    "--format",
                    "json",
                ])
            self.assertEqual(rc_json, 4)
            payload = json.loads(stdout_json.getvalue())
            manifest = payload["manifest"]
            self.assertEqual(manifest["status"], "partial")
            self.assertEqual(manifest["item_count"], 3)
            self.assertEqual(manifest["ok_item_count"], 2)
            self.assertEqual(manifest["failed_item_count"], 1)
            self.assertEqual([row["status"] for row in manifest["items"]], ["ok", "error", "ok"])
            self.assertTrue(any("1 of 3" in w for w in (manifest.get("warnings") or [])))
            on_disk = json.loads(Path(payload["manifest_path"]).read_text(encoding="utf-8"))
            self.assertEqual(on_disk["status"], "partial")
            self.assertEqual(on_disk["failed_item_count"], 1)

            # 2) CLI text mode returns exit code 4 and prominently surfaces partial status + failed item details
            stdout_text = io.StringIO()
            with mock.patch.object(cli, "DokiToolClient", return_value=make_client()), mock.patch("sys.stdout", stdout_text):
                rc_text = cli.main([
                    "bundle",
                    "https://www.xiaohongshu.com/explore/partial_001",
                    "--allow-write",
                    "--output-dir",
                    str(out_dir),
                    "--all-items",
                    "--overwrite",
                    "--format",
                    "text",
                ])
            self.assertEqual(rc_text, 4)
            text_out = stdout_text.getvalue()
            self.assertIn("status: partial", text_out)
            self.assertIn("ok=2/3 failed=1", text_out)
            self.assertIn("failed_item: index=2 item=img-2", text_out)

            # 3) Standalone media_bundle.main also exits 4 on partial bundle
            stdout_standalone = io.StringIO()
            with mock.patch.object(media_bundle, "DokiToolClient", return_value=make_client()), mock.patch("sys.stdout", stdout_standalone):
                rc_standalone = media_bundle.main([
                    "https://www.xiaohongshu.com/explore/partial_001",
                    "--allow-write",
                    "--output-dir",
                    str(out_dir),
                    "--all-items",
                    "--overwrite",
                ])
            self.assertEqual(rc_standalone, 4)
            standalone_manifest = json.loads(stdout_standalone.getvalue())
            self.assertEqual(standalone_manifest["status"], "partial")
            self.assertEqual(standalone_manifest["failed_item_count"], 1)


if __name__ == "__main__":
    unittest.main()
