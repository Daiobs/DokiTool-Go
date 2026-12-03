"""Tests for Agent subtitle 403/410 single-refresh, structured errors, CLI bundle --subtitle-kind, and ASR-only bundle selection."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import types
import unittest

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

from api_client import DokiToolClient  # noqa: E402
from cli import build_parser  # noqa: E402
from mcp_server import DokiToolMCPServer  # noqa: E402
from media_bundle import build_multimodal_bundle, select_asr_audio_variant  # noqa: E402
from security import FetchResponse, HTTPStatusError  # noqa: E402
from subtitles import (  # noqa: E402
    SubtitleDownloadError,
    extract_subtitles_from_data,
    extract_subtitles_with_refresh,
)

SAMPLE_VTT = b"WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello refreshed world\n"
MANUAL_VTT = b"WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nManual track line\n"
AUTO_VTT = b"WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nAuto track line\n"


def _make_sub_envelope(
    sub_url: str,
    *,
    platform: str = "youtube",
    content_id: str = "vid123",
    include_sub: bool = True,
    extra_subs: list[dict] | None = None,
) -> dict:
    attachments = []
    if include_sub:
        attachments.append(
            {
                "id": "sub-en-manual",
                "role": "subtitle",
                "language": "en",
                "track_kind": "manual",
                "title": "English",
                "resource": {
                    "id": "res-sub-en",
                    "role": "subtitle",
                    "metadata": {"extension": "vtt", "mime_type": "text/vtt"},
                    "delivery": {
                        "kind": "file",
                        "sources": [{"id": "s1", "url": sub_url, "access": "direct"}],
                    },
                },
            }
        )
    if extra_subs:
        attachments.extend(extra_subs)
    return {
        "schema_version": "1.0",
        "code": "OK",
        "data": {
            "platform": platform,
            "content_id": content_id,
            "source_url": f"https://www.youtube.com/watch?v={content_id}",
            "title": "Demo Video",
            "default_item_id": "v1",
            "items": [
                {
                    "id": "v1",
                    "type": "video",
                    "state": "ready",
                    "default": {
                        "variant_id": "mp4-720",
                        "source_id": "s-v720",
                        "url": "https://cdn.example.com/video-720.mp4",
                    },
                    "variants": [
                        {
                            "id": "mp4-720",
                            "state": "ready",
                            "label": "720p",
                            "metadata": {
                                "width": 1280,
                                "height": 720,
                                "extension": "mp4",
                                "mime_type": "video/mp4",
                                "has_audio": True,
                            },
                            "delivery": {
                                "kind": "file",
                                "sources": [
                                    {
                                        "id": "s-v720",
                                        "url": "https://cdn.example.com/video-720.mp4",
                                        "size_bytes": 50_000_000,
                                    }
                                ],
                            },
                        },
                        {
                            "id": "m4a-128",
                            "state": "ready",
                            "label": "Original Audio",
                            "metadata": {
                                "audio_codec": "mp4a.40.2",
                                "audio_language_role": "main",
                                "audio_bitrate_bps": 128_000,
                                "extension": "m4a",
                                "mime_type": "audio/mp4",
                                "has_audio": True,
                            },
                            "delivery": {
                                "kind": "file",
                                "sources": [
                                    {
                                        "id": "s-a128",
                                        "url": "https://cdn.example.com/audio-128.m4a",
                                        "size_bytes": 1_500_000,
                                    }
                                ],
                            },
                        },
                    ],
                }
            ],
            "attachments": attachments,
        },
    }


class _StubFetcher:
    def __init__(self, handler) -> None:
        self._handler = handler
        self.calls: list[str] = []
        self.timeout = 30.0
        self.no_proxy = False

    def fetch_bytes(self, url: str, **kwargs) -> FetchResponse:
        self.calls.append(url)
        return self._handler(url, kwargs)

    def download_to_file(self, url: str, dest_part_path: Path, output_dir: Path, **kwargs):
        self.calls.append(url)
        resp = self._handler(url, kwargs)
        dest_part_path.write_bytes(resp.body)
        return len(resp.body), dict(resp.headers), url

    def close(self) -> None:
        return None


class _StubClient:
    def __init__(self, fetcher: _StubFetcher, refresh_envs: list[dict]) -> None:
        self.fetcher = fetcher
        self._refresh_envs = list(refresh_envs)
        self.refresh_calls = 0

    def refresh(self, data: dict, *, fallback_url: str | None = None, item_resolve_url: str | None = None) -> dict:
        self.refresh_calls += 1
        return self._refresh_envs.pop(0)


class SubtitleRefreshAndBundleParityTests(unittest.TestCase):
    def test_403_triggers_single_refresh_and_recovers(self) -> None:
        stale_url = "https://cdn.example.com/sub-stale.vtt?sig=old"
        fresh_url = "https://cdn.example.com/sub-fresh.vtt?sig=new"

        def handler(url: str, _kwargs: dict) -> FetchResponse:
            if url == stale_url:
                raise HTTPStatusError(403, url, {}, b"Forbidden")
            return FetchResponse(status=200, url=url, headers={"content-type": "text/vtt"}, body=SAMPLE_VTT)

        fetcher = _StubFetcher(handler)
        client = _StubClient(fetcher, [_make_sub_envelope(fresh_url)])
        initial = _make_sub_envelope(stale_url)["data"]

        res = extract_subtitles_with_refresh(
            client,
            "https://www.youtube.com/watch?v=vid123",
            initial,
            output_format="text",
        )
        self.assertEqual(client.refresh_calls, 1)
        self.assertTrue(res.get("refreshed"))
        self.assertEqual(len(res["tracks"]), 1)
        self.assertIn("Hello refreshed world", res["tracks"][0]["content"])
        self.assertEqual(fetcher.calls, [stale_url, fresh_url])

    def test_persistent_410_after_refresh_fails_closed_without_looping(self) -> None:
        stale_url = "https://cdn.example.com/sub-stale.vtt"
        still_stale = "https://cdn.example.com/sub-stale2.vtt"

        def handler(url: str, _kwargs: dict) -> FetchResponse:
            raise HTTPStatusError(410, url, {}, b"Gone")

        fetcher = _StubFetcher(handler)
        client = _StubClient(fetcher, [_make_sub_envelope(still_stale), _make_sub_envelope(still_stale)])
        initial = _make_sub_envelope(stale_url)["data"]

        with self.assertRaises(SubtitleDownloadError) as ctx:
            extract_subtitles_with_refresh(client, "https://www.youtube.com/watch?v=vid123", initial)
        self.assertEqual(client.refresh_calls, 1)
        self.assertEqual(ctx.exception.code, "MEDIA_URL_EXPIRED")
        self.assertEqual(ctx.exception.category, "upstream_blocked")
        self.assertTrue(ctx.exception.expired)
        self.assertTrue(ctx.exception.retryable)

    def test_refresh_identity_mismatch_and_missing_track_fail_closed(self) -> None:
        stale_url = "https://cdn.example.com/sub-stale.vtt"
        fresh_url = "https://cdn.example.com/sub-fresh.vtt"

        def handler(url: str, _kwargs: dict) -> FetchResponse:
            if url == stale_url:
                raise HTTPStatusError(403, url, {}, b"Forbidden")
            return FetchResponse(status=200, url=url, headers={}, body=SAMPLE_VTT)

        # 1) Mismatched content_id -> fail closed
        fetcher1 = _StubFetcher(handler)
        client1 = _StubClient(fetcher1, [_make_sub_envelope(fresh_url, content_id="other999")])
        with self.assertRaises(SubtitleDownloadError) as ctx1:
            extract_subtitles_with_refresh(
                client1, "https://www.youtube.com/watch?v=vid123", _make_sub_envelope(stale_url)["data"]
            )
        self.assertEqual(ctx1.exception.code, "REFRESH_IDENTITY_MISMATCH")

        # 2) Missing content_id -> fail closed
        fetcher2 = _StubFetcher(handler)
        client2 = _StubClient(fetcher2, [_make_sub_envelope(fresh_url, content_id="")])
        with self.assertRaises(SubtitleDownloadError) as ctx2:
            extract_subtitles_with_refresh(
                client2, "https://www.youtube.com/watch?v=vid123", _make_sub_envelope(stale_url)["data"]
            )
        self.assertEqual(ctx2.exception.code, "REFRESH_IDENTITY_MISMATCH")

        # 3) Missing matching subtitle track after refresh -> fail closed
        fetcher3 = _StubFetcher(handler)
        client3 = _StubClient(fetcher3, [_make_sub_envelope(fresh_url, include_sub=False)])
        with self.assertRaises(SubtitleDownloadError) as ctx3:
            extract_subtitles_with_refresh(
                client3, "https://www.youtube.com/watch?v=vid123", _make_sub_envelope(stale_url)["data"]
            )
        self.assertEqual(ctx3.exception.code, "SUBTITLE_TRACK_MISSING_AFTER_REFRESH")

    def test_transient_503_retries_once_while_401_does_not(self) -> None:
        attempts = {"n": 0}
        sub_url = "https://cdn.example.com/flaky.vtt"

        def handler_503(url: str, _kwargs: dict) -> FetchResponse:
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise HTTPStatusError(503, url, {}, b"Service Unavailable")
            return FetchResponse(status=200, url=url, headers={}, body=SAMPLE_VTT)

        res = extract_subtitles_from_data(
            _make_sub_envelope(sub_url)["data"],
            _StubFetcher(handler_503),
            output_format="text",
        )
        self.assertEqual(attempts["n"], 2)
        self.assertIn("Hello refreshed world", res["tracks"][0]["content"])

        attempts_401 = {"n": 0}

        def handler_401(url: str, _kwargs: dict) -> FetchResponse:
            attempts_401["n"] += 1
            raise HTTPStatusError(401, url, {}, b"Unauthorized")

        with self.assertRaises(SubtitleDownloadError) as ctx:
            extract_subtitles_from_data(_make_sub_envelope(sub_url)["data"], _StubFetcher(handler_401))
        self.assertEqual(attempts_401["n"], 1)
        self.assertEqual(ctx.exception.code, "SUBTITLE_FETCH_FAILED")
        self.assertFalse(ctx.exception.expired)

    def test_mcp_extract_subtitles_invalidates_parse_cache_on_403_and_returns_structured_error(self) -> None:
        stale_url = "https://cdn.example.com/mcp-stale.vtt"
        fresh_url = "https://cdn.example.com/mcp-fresh.vtt"
        parse_responses = [_make_sub_envelope(stale_url), _make_sub_envelope(fresh_url)]
        parse_calls = {"n": 0}

        def api_handler(url: str, _kwargs: dict) -> FetchResponse:
            if "/api/parse" in url:
                parse_calls["n"] += 1
                payload = json.dumps(parse_responses.pop(0)).encode("utf-8")
                return FetchResponse(status=200, url=url, headers={"content-type": "application/json"}, body=payload)
            if url == stale_url:
                raise HTTPStatusError(403, url, {}, b"Forbidden")
            if url == fresh_url:
                return FetchResponse(status=200, url=url, headers={"content-type": "text/vtt"}, body=SAMPLE_VTT)
            raise AssertionError(f"Unexpected URL: {url}")

        fetcher = _StubFetcher(api_handler)
        client = DokiToolClient(
            api_base="https://snap.dokitool.com",
            token="t" * 40,
            fetcher=fetcher,  # type: ignore[arg-type]
            parse_cache_ttl=60.0,
        )
        server = DokiToolMCPServer(client, allow_write=False)

        # Warm the 60s parse cache via dokitool_inspect_media first
        inspect_resp = server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "dokitool_inspect_media", "arguments": {"url": "https://www.youtube.com/watch?v=vid123"}},
            }
        )
        assert inspect_resp is not None
        self.assertFalse(inspect_resp["result"]["isError"])
        self.assertEqual(parse_calls["n"], 1)

        # Subtitle extraction hits cached stale_url -> 403 -> invalidates cache -> refreshes -> succeeds!
        sub_resp = server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "dokitool_extract_subtitles", "arguments": {"url": "https://www.youtube.com/watch?v=vid123"}},
            }
        )
        assert sub_resp is not None
        self.assertFalse(sub_resp["result"]["isError"])
        self.assertEqual(parse_calls["n"], 2)
        payload = json.loads(sub_resp["result"]["content"][0]["text"])
        self.assertTrue(payload.get("refreshed"))
        self.assertIn("Hello refreshed world", payload["tracks"][0]["content"])

        # Persistent 403 -> structured MEDIA_URL_EXPIRED MCP error payload
        always_403_fetcher = _StubFetcher(
            lambda u, _k: (
                FetchResponse(status=200, url=u, headers={}, body=json.dumps(_make_sub_envelope(stale_url)).encode("utf-8"))
                if "/api/parse" in u
                else (_ for _ in ()).throw(HTTPStatusError(403, u, {}, b"Forbidden"))
            )
        )
        err_client = DokiToolClient(
            api_base="https://snap.dokitool.com",
            token="t" * 40,
            fetcher=always_403_fetcher,  # type: ignore[arg-type]
            parse_cache_ttl=60.0,
        )
        err_server = DokiToolMCPServer(err_client, allow_write=False)
        err_resp = err_server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "dokitool_extract_subtitles", "arguments": {"url": "https://www.youtube.com/watch?v=vid123"}},
            }
        )
        assert err_resp is not None
        self.assertTrue(err_resp["result"]["isError"])
        err_body = json.loads(err_resp["result"]["content"][0]["text"])["error"]
        self.assertEqual(err_body["code"], "MEDIA_URL_EXPIRED")
        self.assertEqual(err_body["category"], "upstream_blocked")
        self.assertTrue(err_body["retryable"])
        self.assertTrue(err_body.get("next_steps"))

    def test_cli_bundle_supports_subtitle_kind_and_asr_only_bundle_prefers_audio_variant(self) -> None:
        parser = build_parser()
        args = parser.parse_args(
            [
                "bundle",
                "https://www.youtube.com/watch?v=vid123",
                "--allow-write",
                "--output-dir",
                "/tmp/out",
                "--subtitle-kind",
                "manual",
                "--no-keyframes",
                "--prepare-asr-audio",
            ]
        )
        self.assertEqual(args.subtitle_kind, "manual")

        env = _make_sub_envelope(
            "https://cdn.example.com/manual.vtt",
            extra_subs=[
                {
                    "id": "sub-en-auto",
                    "role": "subtitle",
                    "language": "en",
                    "track_kind": "auto",
                    "title": "English (auto)",
                    "resource": {
                        "id": "res-sub-auto",
                        "role": "subtitle",
                        "metadata": {"extension": "vtt", "mime_type": "text/vtt"},
                        "delivery": {
                            "kind": "file",
                            "sources": [{"id": "s-auto", "url": "https://cdn.example.com/auto.vtt"}],
                        },
                    },
                }
            ],
        )
        item = env["data"]["items"][0]
        self.assertEqual(select_asr_audio_variant(item), "m4a-128")

        downloaded_urls: list[str] = []

        def bundle_fetch(url: str, _kwargs: dict) -> FetchResponse:
            if "/api/parse" in url:
                return FetchResponse(
                    status=200,
                    url=url,
                    headers={"content-type": "application/json"},
                    body=json.dumps(env).encode("utf-8"),
                )
            if url.endswith("manual.vtt"):
                return FetchResponse(status=200, url=url, headers={"content-type": "text/vtt"}, body=MANUAL_VTT)
            if url.endswith("auto.vtt"):
                return FetchResponse(status=200, url=url, headers={"content-type": "text/vtt"}, body=AUTO_VTT)
            if url.endswith("audio-128.m4a"):
                downloaded_urls.append(url)
                return FetchResponse(
                    status=200,
                    url=url,
                    headers={"content-type": "audio/mp4"},
                    body=b"\x00\x00\x00\x18ftypM4A " + b"A" * 1024,
                )
            raise AssertionError(f"Unexpected bundle fetch: {url}")

        bundle_client = DokiToolClient(
            api_base="https://snap.dokitool.com",
            token="t" * 40,
            fetcher=_StubFetcher(bundle_fetch),  # type: ignore[arg-type]
        )

        def fake_subprocess(cmd, **_kwargs):
            bin_name = Path(cmd[0]).name
            if bin_name == "ffprobe":
                return types.SimpleNamespace(
                    returncode=0,
                    stdout=json.dumps(
                        {
                            "format": {"duration": "3.0"},
                            "streams": [{"codec_type": "audio", "codec_name": "aac", "sample_rate": "44100", "channels": 2}],
                        }
                    ),
                    stderr="",
                )
            out_path = Path(cmd[-1])
            out_path.write_bytes(b"RIFF" + b"\x00" * 64)
            return types.SimpleNamespace(returncode=0, stdout=b"", stderr=b"")

        with tempfile.TemporaryDirectory() as td:
            res = build_multimodal_bundle(
                bundle_client,
                "https://www.youtube.com/watch?v=vid123",
                Path(td),
                allow_write=True,
                allow_ffmpeg=True,
                extract_keyframes=False,
                prepare_asr_audio=True,
                subtitle_kind="manual",
                which_fn=lambda name: f"/usr/bin/{name}",
                subprocess_runner=fake_subprocess,
            )
            manifest = res["manifest"]
            self.assertEqual(manifest["media"]["selected_variant_id"], "m4a-128")
            self.assertTrue(manifest["media"]["compact_analysis_selection"])
            self.assertTrue(manifest["media"]["asr_audio_only_selection"])
            self.assertEqual(downloaded_urls, ["https://cdn.example.com/audio-128.m4a"])
            self.assertEqual(manifest["asr_audio"]["status"], "ready_for_downstream_asr_not_executed")
            self.assertEqual(manifest["subtitles"]["count"], 1)
            self.assertEqual(manifest["subtitles"]["tracks"][0]["track_kind"], "manual")

    def test_refresh_conserves_semantic_track_identity_without_requiring_immutable_ids(self) -> None:
        def _att(att_id: str, lang: str, kind: str, title: str, url: str) -> dict:
            return {
                "id": att_id,
                "role": "subtitle",
                "language": lang,
                "track_kind": kind,
                "title": title,
                "resource": {
                    "id": f"res-{att_id}",
                    "role": "subtitle",
                    "metadata": {"extension": "vtt", "mime_type": "text/vtt"},
                    "delivery": {
                        "kind": "file",
                        "sources": [{"id": f"src-{att_id}", "url": url, "access": "direct"}],
                    },
                },
            }

        stale_en = "https://cdn.example.com/en-manual-stale.vtt"
        fresh_en = "https://cdn.example.com/en-manual-fresh.vtt"
        fresh_ja = "https://cdn.example.com/ja-auto-fresh.vtt"
        fresh_en_auto = "https://cdn.example.com/en-auto-fresh.vtt"
        fresh_fr = "https://cdn.example.com/fr-auto-fresh.vtt"
        stale_zh = "https://cdn.example.com/zh-manual-stale.vtt"
        fresh_zh = "https://cdn.example.com/zh-manual-fresh.vtt"

        def handler(url: str, _kwargs: dict) -> FetchResponse:
            if url in (stale_en, stale_zh):
                raise HTTPStatusError(403, url, {}, b"Forbidden")
            if url == fresh_en:
                return FetchResponse(status=200, url=url, headers={"content-type": "text/vtt"}, body=MANUAL_VTT)
            if url == fresh_zh:
                return FetchResponse(status=200, url=url, headers={"content-type": "text/vtt"}, body=SAMPLE_VTT)
            return FetchResponse(status=200, url=url, headers={"content-type": "text/vtt"}, body=AUTO_VTT)

        # 1) Language drift guard (lang=None, track_kind="all"): en/manual vanishes leaving only ja/auto -> MUST fail closed
        init1 = _make_sub_envelope(
            stale_en,
            include_sub=False,
            extra_subs=[
                _att("sub-en", "en", "manual", "English", stale_en),
                _att("sub-ja", "ja", "auto", "Japanese (auto)", fresh_ja),
            ],
        )["data"]
        fresh1 = _make_sub_envelope(
            fresh_ja,
            include_sub=False,
            extra_subs=[_att("sub-ja", "ja", "auto", "Japanese (auto)", fresh_ja)],
        )
        f1 = _StubFetcher(handler)
        with self.assertRaises(SubtitleDownloadError) as ctx1:
            extract_subtitles_with_refresh(_StubClient(f1, [fresh1]), "https://www.youtube.com/watch?v=vid123", init1)
        self.assertEqual(ctx1.exception.code, "SUBTITLE_TRACK_MISSING_AFTER_REFRESH")
        self.assertEqual(f1.calls, [stale_en])

        # 2) Track-kind downgrade guard (lang="en", track_kind="all"): en/manual vanishes leaving en/auto -> MUST fail closed
        init2 = _make_sub_envelope(
            stale_en,
            include_sub=False,
            extra_subs=[
                _att("sub-en-m", "en", "manual", "English", stale_en),
                _att("sub-en-a", "en", "auto", "English (auto)", fresh_en_auto),
            ],
        )["data"]
        fresh2 = _make_sub_envelope(
            fresh_en_auto,
            include_sub=False,
            extra_subs=[_att("sub-en-a", "en", "auto", "English (auto)", fresh_en_auto)],
        )
        f2 = _StubFetcher(handler)
        with self.assertRaises(SubtitleDownloadError) as ctx2:
            extract_subtitles_with_refresh(
                _StubClient(f2, [fresh2]), "https://www.youtube.com/watch?v=vid123", init2, lang="en", track_kind="all"
            )
        self.assertEqual(ctx2.exception.code, "SUBTITLE_TRACK_MISSING_AFTER_REFRESH")
        self.assertEqual(f2.calls, [stale_en])

        # 3) ID reuse across semantic change (sub-0 switches from en/manual -> fr/auto) -> MUST fail closed
        init3 = _make_sub_envelope(
            stale_en,
            include_sub=False,
            extra_subs=[_att("sub-0", "en", "manual", "English", stale_en)],
        )["data"]
        fresh3 = _make_sub_envelope(
            fresh_fr,
            include_sub=False,
            extra_subs=[_att("sub-0", "fr", "auto", "French (auto)", fresh_fr)],
        )
        f3 = _StubFetcher(handler)
        with self.assertRaises(SubtitleDownloadError) as ctx3:
            extract_subtitles_with_refresh(_StubClient(f3, [fresh3]), "https://www.youtube.com/watch?v=vid123", init3)
        self.assertEqual(ctx3.exception.code, "SUBTITLE_TRACK_MISSING_AFTER_REFRESH")

        # 4) Ephemeral upstream attachment ID regeneration (sub-old-1 -> sub-ephemeral-99) with same (en, manual) -> SUCCEEDS
        init4 = _make_sub_envelope(
            stale_en,
            include_sub=False,
            extra_subs=[
                _att("sub-old-1", "en", "manual", "English", stale_en),
                _att("sub-ja-1", "ja", "auto", "Japanese (auto)", fresh_ja),
            ],
        )["data"]
        fresh4 = _make_sub_envelope(
            fresh_en,
            include_sub=False,
            extra_subs=[
                _att("sub-ja-new", "ja", "auto", "Japanese (auto)", fresh_ja),
                _att("sub-ephemeral-99", "en", "manual", "English", fresh_en),
            ],
        )
        f4 = _StubFetcher(handler)
        res4 = extract_subtitles_with_refresh(_StubClient(f4, [fresh4]), "https://www.youtube.com/watch?v=vid123", init4)
        self.assertTrue(res4.get("refreshed"))
        self.assertEqual(len(res4["tracks"]), 1)
        self.assertEqual(res4["tracks"][0]["id"], "sub-ephemeral-99")
        self.assertEqual(res4["tracks"][0]["language"], "en")
        self.assertEqual(res4["tracks"][0]["track_kind"], "manual")
        self.assertIn("Manual track line", res4["tracks"][0]["content"])

        # 5) select_all=True: succeeds when both tracks keep semantics under new IDs, fails closed if one vanishes
        init5 = _make_sub_envelope(
            stale_en,
            include_sub=False,
            extra_subs=[
                _att("sub-old-en", "en", "manual", "English", stale_en),
                _att("sub-old-zh", "zh-Hans", "manual", "Chinese", stale_zh),
            ],
        )["data"]
        fresh5_ok = _make_sub_envelope(
            fresh_en,
            include_sub=False,
            extra_subs=[
                _att("sub-new-en", "en", "manual", "English", fresh_en),
                _att("sub-new-zh", "zh-Hans", "manual", "Chinese", fresh_zh),
            ],
        )
        res5 = extract_subtitles_with_refresh(
            _StubClient(_StubFetcher(handler), [fresh5_ok]),
            "https://www.youtube.com/watch?v=vid123",
            init5,
            select_all=True,
        )
        self.assertTrue(res5.get("refreshed"))
        self.assertEqual([t["language"] for t in res5["tracks"]], ["en", "zh-Hans"])

        fresh5_partial = _make_sub_envelope(
            fresh_en,
            include_sub=False,
            extra_subs=[
                _att("sub-new-en", "en", "manual", "English", fresh_en),
                _att("sub-new-fr", "fr", "auto", "French", fresh_fr),
            ],
        )
        with self.assertRaises(SubtitleDownloadError) as ctx5:
            extract_subtitles_with_refresh(
                _StubClient(_StubFetcher(handler), [fresh5_partial]),
                "https://www.youtube.com/watch?v=vid123",
                init5,
                select_all=True,
            )
        self.assertEqual(ctx5.exception.code, "SUBTITLE_TRACK_MISSING_AFTER_REFRESH")


if __name__ == "__main__":
    unittest.main()
