"""Offline regression tests for client-egress cooperative parsing (YouTube + TikTok).

Covers target extraction, outbound allowlists, Bearer/Cookie isolation, context and
visitorData cache hygiene, 400 player_id retry, LOGIN_REQUIRED vs bot-check vs Slardar
WAF client-egress attribution, TikTok selectVideoTierCandidates parity, Photo Mode,
403/410 refresh routing, --client-parse off / env policy, and CLI/MCP/triage integration.
"""
from __future__ import annotations

import io
import json
import os
from pathlib import Path
import sys
import unittest
from unittest import mock
import urllib.error
import urllib.parse

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

import api_client  # noqa: E402
import cli  # noqa: E402
import client_parse  # noqa: E402
import downloader  # noqa: E402
from mcp_server import DokiToolMCPServer  # noqa: E402
import media_bundle  # noqa: E402
from security import DEFAULT_USER_AGENT, FetchResponse, HTTPStatusError, SecurityError, SizeLimitExceededError  # noqa: E402


class _FakeCoopFetcher:
    """Deterministic programmable fetcher recording every outbound request & headers."""

    def __init__(self, handler) -> None:
        self._handler = handler
        self.calls: list[dict] = []

    def close(self) -> None:
        return None

    def fetch_bytes(
        self,
        url: str,
        *,
        max_bytes: int,
        headers=None,
        allow_loopback: bool = False,
        allow_redirects: bool = True,
        media_mode: bool = True,
        enforce_standard_ports=None,
        timeout=None,
        deadline=None,
        method: str = "GET",
        body=None,
        hop_validator=None,
        return_redirect: bool = False,
    ) -> FetchResponse:
        if hop_validator is not None:
            hop_validator(url, 0)
        rec = {
            "method": method,
            "url": url,
            "headers": dict(headers or {}),
            "body": body,
            "allow_redirects": allow_redirects,
            "return_redirect": return_redirect,
        }
        self.calls.append(rec)
        return self._handler(rec)


def _ok_envelope(platform: str, content_id: str, title: str, source_url: str, media_url: str) -> bytes:
    payload = {
        "schema_version": "1.0",
        "code": "OK",
        "data": {
            "platform": platform,
            "content_id": content_id,
            "title": title,
            "source_url": source_url,
            "refresh_url": f"/api/parse?schema_version=1.0&url={source_url}",
            "items": [
                {
                    "id": f"item-{content_id}",
                    "type": "video",
                    "state": "ready",
                    "title": title,
                    "default": {
                        "variant_id": "v-1080p",
                        "source_id": "s1",
                        "url": media_url,
                        "access": "direct",
                    },
                    "variants": [
                        {
                            "id": "v-1080p",
                            "label": "1080p",
                            "kind": "video",
                            "state": "ready",
                            "delivery": {
                                "kind": "file",
                                "sources": [{"id": "s1", "url": media_url, "access": "direct"}],
                            },
                        }
                    ],
                }
            ],
        },
    }
    return json.dumps(payload).encode("utf-8")


def _yt_context_body(player_id: str = "65ba00d2", sts: int = 20793) -> bytes:
    return json.dumps({
        "schema_version": "1.0",
        "code": "OK",
        "data": {
            "player_id": player_id,
            "signature_timestamp": sts,
            "client": {"name": "TVHTML5", "version": "5.20260707"},
            "expires_at": "2099-01-01T00:00:00Z",
            "supports_captions": True,
        },
    }).encode("utf-8")


def _yt_player_body(
    video_id: str = "I9JvDaciaFk",
    *,
    title: str | None = "Sample YouTube Title",
    playability_status: str = "OK",
    playability_reason: str = "",
) -> bytes:
    vd = {"author": "Demo Channel", "lengthSeconds": "42"}
    if title is not None:
        vd["title"] = title
    payload = {
        "playabilityStatus": {
            "status": playability_status,
            **({"reason": playability_reason} if playability_reason else {}),
        },
        "videoDetails": vd,
        "streamingData": {
            "formats": [
                {
                    "itag": 18,
                    "url": f"https://rr1---sn-demo.googlevideo.com/videoplayback?id={video_id}&itag=18&n=ABC",
                    "mimeType": 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                    "width": 640,
                    "height": 360,
                    "extraUnusedBlob": "must_be_stripped",
                }
            ],
            "adaptiveFormats": [
                {
                    "itag": 137,
                    "url": f"https://rr1---sn-demo.googlevideo.com/videoplayback?id={video_id}&itag=137&n=ABC",
                    "mimeType": 'video/mp4; codecs="avc1.640028"',
                    "width": 1920,
                    "height": 1080,
                },
                {
                    "itag": 140,
                    "url": f"https://rr1---sn-demo.googlevideo.com/videoplayback?id={video_id}&itag=140&xtags=acont%3Ddubbed-auto%3Alang%3Des&n=DUB",
                    "mimeType": 'audio/mp4; codecs="mp4a.40.2"',
                    "audioTrack": {"id": "es.1", "displayName": "Spanish (auto-dubbed)", "audioIsDefault": False},
                },
                {
                    "itag": 140,
                    "url": f"https://rr1---sn-demo.googlevideo.com/videoplayback?id={video_id}&itag=140&xtags=acont%3Doriginal%3Alang%3Den&n=ORIG",
                    "mimeType": 'audio/mp4; codecs="mp4a.40.2"',
                    "audioTrack": {"id": "en.0", "displayName": "English original", "audioIsDefault": True},
                },
            ],
        },
        "captions": {
            "playerCaptionsTracklistRenderer": {
                "captionTracks": [
                    {
                        "baseUrl": f"https://www.youtube.com/api/timedtext?v={video_id}&lang=en",
                        "name": {"simpleText": "English"},
                        "languageCode": "en",
                        "vssId": ".en",
                    }
                ],
                "translationLanguages": [{"languageCode": "fr", "languageName": {"simpleText": "French"}}],
            }
        },
    }
    return json.dumps(payload).encode("utf-8")


def _tiktok_hydration_html(item_struct: dict, *, status_code: int = 0) -> bytes:
    doc = {
        "__DEFAULT_SCOPE__": {
            "webapp.video-detail": {
                "statusCode": status_code,
                "statusMsg": "",
                "itemInfo": {"itemStruct": item_struct},
                "extraTelemetryBlob": "x" * 2048,
            }
        }
    }
    return (
        '<!doctype html><html><head>'
        '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">'
        + json.dumps(doc)
        + "</script></head><body>ok</body></html>"
    ).encode("utf-8")


class ClientCooperativeParseTests(unittest.TestCase):
    def test_target_extraction_policy_and_allowlists(self) -> None:
        # YouTube extraction (bare URL + share text)
        yt1 = client_parse.extract_youtube_video_target("Check this out: https://youtu.be/I9JvDaciaFk?si=track123!")
        self.assertEqual(yt1, client_parse.YouTubeTarget("I9JvDaciaFk", "https://www.youtube.com/watch?v=I9JvDaciaFk"))
        yt2 = client_parse.extract_youtube_video_target("https://www.youtube.com/shorts/jNQXAC9IVRw")
        self.assertEqual(yt2, client_parse.YouTubeTarget("jNQXAC9IVRw", "https://www.youtube.com/watch?v=jNQXAC9IVRw"))
        self.assertIsNone(client_parse.extract_youtube_video_target("https://www.youtube.com/playlist?list=PL123"))
        self.assertIsNone(client_parse.extract_youtube_video_target("https://www.youtube.com:8443/watch?v=I9JvDaciaFk"))

        # TikTok extraction (long link, photo, share text, shortlinks)
        tt1 = client_parse.extract_tiktok_target("Watch https://www.tiktok.com/@demo/video/7400000000000000001?is_from_webapp=1")
        self.assertEqual(tt1, client_parse.TikTokTarget("item", "7400000000000000001", "https://www.tiktok.com/@i/video/7400000000000000001"))
        tt2 = client_parse.extract_tiktok_target("https://vm.tiktok.com/ZM8abc123/")
        self.assertEqual(tt2, client_parse.TikTokTarget("shortlink", "", "https://vm.tiktok.com/ZM8abc123/"))
        tt3 = client_parse.extract_tiktok_target("https://www.tiktok.com/t/ZT8def456")
        self.assertEqual(tt3, client_parse.TikTokTarget("shortlink", "", "https://www.tiktok.com/t/ZT8def456/"))
        self.assertIsNone(client_parse.extract_tiktok_target("https://www.tiktok.com/@demo"))

        # Mode resolution (CLI overrides env; invalid fails closed)
        self.assertEqual(client_parse.load_client_parse_mode(None, env={}), "auto")
        self.assertEqual(client_parse.load_client_parse_mode(None, env={"DOKITOOL_AGENT_CLIENT_PARSE": "off"}), "off")
        self.assertEqual(client_parse.load_client_parse_mode("auto", env={"DOKITOOL_AGENT_CLIENT_PARSE": "off"}), "auto")
        with self.assertRaises(SecurityError):
            client_parse.load_client_parse_mode("always", env={})

        # Enablement policy: anonymous hosted stays server-only; Bearer hosted and self-hosted enable auto
        self.assertFalse(client_parse.should_enable_cooperative_parse(
            client_parse_mode="auto", api_base="https://snap.dokitool.com", has_token=False,
            requested_platform=None, detected_platform="youtube",
        ))
        self.assertTrue(client_parse.should_enable_cooperative_parse(
            client_parse_mode="auto", api_base="https://snap.dokitool.com", has_token=True,
            requested_platform=None, detected_platform="youtube",
        ))
        self.assertFalse(client_parse.should_enable_cooperative_parse(
            client_parse_mode="auto", api_base="https://snap.dokitool.com", has_token=True,
            requested_platform="bilibili", detected_platform="youtube",
        ))
        self.assertFalse(client_parse.should_enable_cooperative_parse(
            client_parse_mode="off", api_base="http://127.0.0.1:8080", has_token=True,
            requested_platform=None, detected_platform="tiktok",
        ))

        # Outbound hop allowlists reject off-origin, non-HTTPS, custom ports, and disallowed redirects
        client_parse.validate_youtube_parse_hop("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", 0)
        for bad_yt in (
            "http://www.youtube.com/sw.js_data",
            "https://www.youtube.com/watch?v=I9JvDaciaFk",
            "https://evil.example.com/youtubei/v1/player",
            "https://www.youtube.com:8443/sw.js_data",
        ):
            with self.assertRaises(SecurityError, msg=bad_yt):
                client_parse.validate_youtube_parse_hop(bad_yt, 0)
        with self.assertRaises(SecurityError):
            client_parse.validate_youtube_parse_hop("https://www.youtube.com/sw.js_data", 1)

        client_parse.validate_tiktok_parse_hop("https://vm.tiktok.com/ZM8abc123/", 0)
        with self.assertRaises(SecurityError):
            client_parse.validate_tiktok_parse_hop("https://evil.example.com/video/123", 1)
        with self.assertRaises(SecurityError):
            client_parse.validate_tiktok_play_hop("https://v16-webapp-prime.tiktok.com/video.mp4", 0)

    def test_youtube_cooperative_full_flow_caching_oembed_token_isolation_and_stale_player_retry(self) -> None:
        token = "SecretAgentToken_YT_1234567890_ABCDEFGHIJ"
        state = {"ctx_calls": 0, "sw_calls": 0, "finalize_calls": 0, "fail_first_finalize": False}

        def _handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            hdrs_lower = {k.lower(): v for k, v in rec["headers"].items()}
            # Strict credential isolation: Bearer token ONLY to snap.dokitool.com, NEVER to youtube.com!
            if host == "www.youtube.com":
                self.assertNotIn("authorization", hdrs_lower)
                self.assertNotIn("cookie", hdrs_lower)
                self.assertEqual(hdrs_lower.get("accept-encoding"), "identity")
            elif host == "snap.dokitool.com":
                self.assertEqual(hdrs_lower.get("authorization"), f"Bearer {token}")

            if u.startswith("https://snap.dokitool.com/api/youtube/context"):
                state["ctx_calls"] += 1
                pid = "65ba00d2" if state["ctx_calls"] == 1 else "77cc11ee"
                return FetchResponse(200, u, {"content-type": "application/json"}, _yt_context_body(player_id=pid))
            if u == client_parse.YOUTUBE_SW_DATA_URL:
                state["sw_calls"] += 1
                return FetchResponse(200, u, {}, b')]}\'\n[[0,0,[0,0,0,0,0,0,"Cgtsb2NhbHZpc2l0b3IxMjM%3D"]]]')
            if u == client_parse.YOUTUBE_PLAYER_API_URL:
                req_json = json.loads(rec["body"].decode("utf-8"))
                self.assertEqual(req_json["context"]["client"]["clientName"], "TVHTML5")
                self.assertEqual(req_json["context"]["client"]["visitorData"], "Cgtsb2NhbHZpc2l0b3IxMjM%3D")
                # Simulate TVHTML5 returning null title on first video to exercise lazy oembed fallback
                omit_title = req_json["videoId"] == "I9JvDaciaFk"
                return FetchResponse(200, u, {}, _yt_player_body(req_json["videoId"], title=(None if omit_title else "Second Video")))
            if u.startswith(client_parse.YOUTUBE_OEMBED_BASE_URL):
                return FetchResponse(200, u, {}, json.dumps({
                    "title": "Enriched oEmbed Title",
                    "author_name": "oEmbed Author",
                    "thumbnail_url": "https://i.ytimg.com/vi/I9JvDaciaFk/hqdefault.jpg",
                }).encode("utf-8"))
            if u.startswith("https://snap.dokitool.com/api/youtube/finalize"):
                state["finalize_calls"] += 1
                fin_req = json.loads(rec["body"].decode("utf-8"))
                # Verify original audio preference stripped dubbed track and translationLanguages dropped
                adaptive = fin_req["adaptiveFormats"]
                audio_urls = [f["url"] for f in adaptive if str(f.get("mimeType", "")).startswith("audio/")]
                self.assertEqual(len(audio_urls), 1)
                self.assertIn("original", audio_urls[0])
                self.assertNotIn("translationLanguages", json.dumps(fin_req.get("captions", {})))
                self.assertNotIn("extraUnusedBlob", json.dumps(fin_req))
                if state["fail_first_finalize"] and fin_req["player_id"] == "65ba00d2":
                    raise HTTPStatusError(
                        400, u, {},
                        json.dumps({"code": "INVALID_INPUT", "error": {"code": "INVALID_INPUT", "message": "player_id 已过期"}}).encode(),
                    )
                return FetchResponse(
                    200, u, {"content-type": "application/json"},
                    _ok_envelope(
                        "youtube", fin_req["video_id"], fin_req.get("title", "Fallback"),
                        f"https://www.youtube.com/watch?v={fin_req['video_id']}",
                        "https://rr1---sn-demo.googlevideo.com/videoplayback?itag=18",
                    ),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        fetcher = _FakeCoopFetcher(_handler)
        client = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com",
            token=token,
            fetcher=fetcher,
            sleep_fn=lambda _: None,
        )

        # 1) Cold parse -> fetches context + sw.js_data + player + lazy oembed + finalize
        env1 = client.parse("https://youtu.be/I9JvDaciaFk")
        self.assertEqual(env1["data"]["title"], "Enriched oEmbed Title")
        self.assertEqual(state["ctx_calls"], 1)
        self.assertEqual(state["sw_calls"], 1)
        self.assertEqual(state["finalize_calls"], 1)

        # 2) Warm parse on second video -> reuses cached context & visitorData, skips oembed (title present)
        env2 = client.parse("https://www.youtube.com/watch?v=jNQXAC9IVRw")
        self.assertEqual(env2["data"]["title"], "Second Video")
        self.assertEqual(state["ctx_calls"], 1)
        self.assertEqual(state["sw_calls"], 1)
        self.assertEqual(state["finalize_calls"], 2)

        # 3) Stale player_id 400 -> invalidates cached context, refetches context once, retries finalize -> OK
        state["fail_first_finalize"] = True
        env3 = client.parse("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        self.assertEqual(env3["data"]["content_id"], "dQw4w9WgXcQ")
        self.assertEqual(state["ctx_calls"], 2)
        self.assertEqual(state["finalize_calls"], 4)

        # 4) refresh() on YouTube envelope routes through cooperative parse (never hits /api/parse)
        refreshed = client.refresh(env1["data"], fallback_url="https://youtu.be/I9JvDaciaFk")
        self.assertEqual(refreshed["data"]["content_id"], "I9JvDaciaFk")
        self.assertFalse(any("/api/parse" in c["url"] for c in fetcher.calls))

    def test_youtube_egress_blocked_vs_age_restricted_vs_403_scope_vs_404_fallback(self) -> None:
        token = "SecretAgentToken_YT_Edge_987654_ABCDEFGHIJ"
        mode = {"case": "bot_check"}

        def _handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            if u.startswith("https://snap.dokitool.com/api/youtube/context"):
                if mode["case"] == "forbidden_scope":
                    raise HTTPStatusError(403, u, {}, json.dumps({"code": "FORBIDDEN", "error": {"code": "FORBIDDEN", "message": "platform youtube not allowed"}}).encode())
                if mode["case"] == "legacy_404":
                    raise HTTPStatusError(404, u, {}, json.dumps({"code": "NOT_FOUND", "error": {"code": "NOT_FOUND", "message": "not found"}}).encode())
                return FetchResponse(200, u, {}, _yt_context_body())
            if u == client_parse.YOUTUBE_SW_DATA_URL:
                return FetchResponse(200, u, {}, b'Cgtsb2NhbHZpc2l0b3I5OTk=')
            if u == client_parse.YOUTUBE_PLAYER_API_URL:
                if mode["case"] == "bot_check":
                    return FetchResponse(200, u, {}, _yt_player_body(playability_status="LOGIN_REQUIRED", playability_reason="Sign in to confirm you're not a bot"))
                if mode["case"] == "age_restricted":
                    return FetchResponse(200, u, {}, _yt_player_body(playability_status="LOGIN_REQUIRED", playability_reason="Sign in to confirm your age"))
                if mode["case"] == "net_err":
                    raise urllib.error.URLError("sandbox egress blocked")
                if mode["case"] == "socks_err":
                    raise SecurityError("Unsupported proxy scheme 'socks5://' in HTTPS_PROXY")
            if u.startswith("https://snap.dokitool.com/api/parse"):
                if mode["case"] in ("bot_check", "net_err"):
                    raise HTTPStatusError(403, u, {}, json.dumps({"code": "UPSTREAM_BLOCKED", "error": {"code": "UPSTREAM_BLOCKED", "message": "server blocked", "retryable": True}}).encode())
                return FetchResponse(200, u, {}, _ok_envelope("youtube", "I9JvDaciaFk", "Legacy Fallback", "https://www.youtube.com/watch?v=I9JvDaciaFk", "https://rr1---sn-demo.googlevideo.com/videoplayback?itag=18"))
            raise AssertionError(f"Unexpected URL: {u}")

        fetcher = _FakeCoopFetcher(_handler)
        client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", token=token, fetcher=fetcher, sleep_fn=lambda _: None)

        # 1) Bot check -> CLIENT_EGRESS_BLOCKED + egress_scope="client_egress" + invalidates visitorData
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_bot:
            client.parse("https://youtu.be/I9JvDaciaFk")
        self.assertEqual(ctx_bot.exception.code, "CLIENT_EGRESS_BLOCKED")
        self.assertEqual(ctx_bot.exception.egress_scope, "client_egress")
        self.assertEqual(ctx_bot.exception.to_error_dict()["egress_scope"], "client_egress")
        self.assertTrue(ctx_bot.exception.guidance["retryable"])
        self.assertEqual(client._coop_state.get_youtube_visitor_data(), "")

        # 2) Age-restricted -> LOGIN_REQUIRED, retryable=False, NOT client_egress
        mode["case"] = "age_restricted"
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_age:
            client.parse("https://youtu.be/I9JvDaciaFk")
        self.assertEqual(ctx_age.exception.code, "LOGIN_REQUIRED")
        self.assertIsNone(ctx_age.exception.egress_scope)
        self.assertFalse(ctx_age.exception.guidance["retryable"])

        # 3) Network unreachable -> CLIENT_EGRESS_UNREACHABLE + egress_scope="client_egress"
        mode["case"] = "net_err"
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_net:
            client.parse("https://youtu.be/I9JvDaciaFk")
        self.assertEqual(ctx_net.exception.code, "CLIENT_EGRESS_UNREACHABLE")
        self.assertEqual(ctx_net.exception.egress_scope, "client_egress")

        # 4) Unsupported socks5 proxy SecurityError propagates directly (never swallowed!)
        mode["case"] = "socks_err"
        with self.assertRaises(SecurityError):
            client.parse("https://youtu.be/I9JvDaciaFk")

        # 5) 403 FORBIDDEN on /api/youtube/context fails fast BEFORE touching www.youtube.com
        client.invalidate_cooperative_caches()
        fetcher.calls.clear()
        mode["case"] = "forbidden_scope"
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_403:
            client.parse("https://youtu.be/I9JvDaciaFk")
        self.assertEqual(ctx_403.exception.code, "FORBIDDEN")
        self.assertFalse(any("www.youtube.com" in c["url"] for c in fetcher.calls))

        # 6) 404 on /api/youtube/context cleanly falls back to /api/parse
        client.invalidate_cooperative_caches()
        mode["case"] = "legacy_404"
        env_fb = client.parse("https://youtu.be/I9JvDaciaFk")
        self.assertEqual(env_fb["data"]["title"], "Legacy Fallback")

    def test_tiktok_tier_selection_parity_shortlink_video_photo_waf_and_chain_token_rejection(self) -> None:
        # 1) Tier selection parity with play302.go: exclude bytevc2/vvc, cap at 4 representative tiers
        video_obj = {
            "width": 1080,
            "height": 1920,
            "bitrateInfo": [
                {"CodecType": "bytevc2", "Bitrate": 9000000, "PlayAddr": {"Width": 1080, "Height": 1920, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=vvc"]}},
                {"CodecType": "h265_hvc1", "Bitrate": 3000000, "PlayAddr": {"Width": 1080, "Height": 1920, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=1080hevc"]}},
                {"CodecType": "h264", "Bitrate": 2500000, "PlayAddr": {"Width": 1080, "Height": 1920, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=1080h264"]}},
                {"CodecType": "h265", "Bitrate": 1500000, "PlayAddr": {"Width": 720, "Height": 1280, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=720hevc"]}},
                {"CodecType": "h264", "Bitrate": 1000000, "PlayAddr": {"Width": 540, "Height": 960, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=540h264"]}},
                {"CodecType": "h264", "Bitrate": 400000, "PlayAddr": {"Width": 360, "Height": 640, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=360low"]}},
            ],
        }
        picked = client_parse.select_tiktok_video_play_urls(video_obj)
        self.assertEqual(picked, [
            "https://www.tiktok.com/aweme/v1/play/?video_id=1080hevc",
            "https://www.tiktok.com/aweme/v1/play/?video_id=1080h264",
            "https://www.tiktok.com/aweme/v1/play/?video_id=720hevc",
            "https://www.tiktok.com/aweme/v1/play/?video_id=360low",
        ])

        token = "SecretAgentToken_TT_1234567890_ABCDEFGHIJ"
        scenario = {"kind": "video_shortlink"}
        submitted_bodies: list[dict] = []

        def _handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            hdrs_lower = {k.lower(): v for k, v in rec["headers"].items()}
            if host == "tiktok.com" or host.endswith(".tiktok.com"):
                # Never leak Bearer token or Cookie, never spoof Chrome UA!
                self.assertNotIn("authorization", hdrs_lower)
                self.assertNotIn("cookie", hdrs_lower)
                self.assertEqual(hdrs_lower.get("user-agent"), DEFAULT_USER_AGENT)
                self.assertNotIn("chrome/", hdrs_lower.get("user-agent", "").lower())
                self.assertEqual(hdrs_lower.get("accept-encoding"), "identity")

            if u == "https://vm.tiktok.com/ZM8demo123/":
                return FetchResponse(302, u, {"location": "https://www.tiktok.com/@creator/video/7400000000000000099?t=1"}, b"")
            if u == "https://www.tiktok.com/@i/video/7400000000000000099":
                if scenario["kind"] == "waf":
                    return FetchResponse(200, u, {}, b"<html><script>window._wafchallengeid='abc';slardar_us_waf</script></html>")
                if scenario["kind"] == "deleted":
                    return FetchResponse(200, u, {}, _tiktok_hydration_html({"id": "7400000000000000099"}, status_code=10204))
                if scenario["kind"] == "photo":
                    return FetchResponse(200, u, {}, _tiktok_hydration_html({
                        "id": "7400000000000000099",
                        "desc": "Photo carousel",
                        "imagePost": {"images": [{"imageURL": {"urlList": ["https://p16-sign.tiktokcdn-us.com/img1.jpeg"]}}]},
                    }))
                return FetchResponse(200, u, {}, _tiktok_hydration_html({
                    "id": "7400000000000000099",
                    "desc": "Video demo",
                    "video": {
                        "width": 1080,
                        "height": 1920,
                        "bitrateInfo": [
                            {"CodecType": "h264", "Bitrate": 2000000, "PlayAddr": {"Width": 1080, "Height": 1920, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=tier1"]}},
                            {"CodecType": "h264", "Bitrate": 800000, "PlayAddr": {"Width": 540, "Height": 960, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=tier2"]}},
                        ],
                    },
                }))
            if u.startswith("https://www.tiktok.com/aweme/v1/play/"):
                self.assertEqual(hdrs_lower.get("referer"), "https://www.tiktok.com/")
                if scenario["kind"] == "chain_token_only":
                    return FetchResponse(302, u, {"location": "https://v19-web.tiktokcdn.com/v.mp4?tk=tt_chain_token"}, b"")
                if "tier1" in u:
                    return FetchResponse(302, u, {"location": "https://v19-web-newkey.tiktokcdn.com/tier1.mp4?expire=1999999999"}, b"")
                # tier2 returns cookie-bound tk=tt_chain_token -> must be rejected while tier1 succeeds!
                return FetchResponse(302, u, {"location": "https://v16-web.tiktokcdn.com/tier2.mp4?tk=tt_chain_token"}, b"")
            if u.startswith("https://snap.dokitool.com/api/tiktok/finalize"):
                self.assertEqual(hdrs_lower.get("authorization"), f"Bearer {token}")
                body_obj = json.loads(rec["body"].decode("utf-8"))
                submitted_bodies.append(body_obj)
                if scenario["kind"] == "legacy_404":
                    raise HTTPStatusError(404, u, {}, json.dumps({"code": "NOT_FOUND", "error": {"code": "NOT_FOUND", "message": "not found"}}).encode())
                return FetchResponse(
                    200, u, {},
                    _ok_envelope(
                        "tiktok", "7400000000000000099", "TikTok OK",
                        "https://www.tiktok.com/@i/video/7400000000000000099",
                        "https://v19-web-newkey.tiktokcdn.com/tier1.mp4",
                    ),
                )
            if u.startswith("https://snap.dokitool.com/api/parse"):
                if scenario["kind"] == "waf":
                    raise HTTPStatusError(403, u, {}, json.dumps({"code": "UPSTREAM_BLOCKED", "error": {"code": "UPSTREAM_BLOCKED", "message": "server waf", "retryable": True}}).encode())
                return FetchResponse(200, u, {}, _ok_envelope("tiktok", "7400000000000000099", "TikTok Legacy", "https://www.tiktok.com/@i/video/7400000000000000099", "https://v19.tiktokcdn.com/a.mp4"))
            raise AssertionError(f"Unexpected URL: {u}")

        fetcher = _FakeCoopFetcher(_handler)
        client = api_client.DokiToolClient(api_base="https://snap.dokitool.com", token=token, fetcher=fetcher, sleep_fn=lambda _: None)

        # 2) Video Mode via shortlink: tier1 accepted, cookie-bound tier2 rejected, extraTelemetryBlob stripped
        env = client.parse("Check this https://vm.tiktok.com/ZM8demo123/")
        self.assertEqual(env["data"]["title"], "TikTok OK")
        self.assertEqual(len(submitted_bodies), 1)
        self.assertEqual(submitted_bodies[0]["source_url"], "https://www.tiktok.com/@i/video/7400000000000000099")
        self.assertEqual(len(submitted_bodies[0]["resolved_tiers"]), 1)
        self.assertEqual(submitted_bodies[0]["resolved_tiers"][0]["play_url"], "https://www.tiktok.com/aweme/v1/play/?video_id=tier1")
        self.assertNotIn("extraTelemetryBlob", json.dumps(submitted_bodies[0]["video_detail"]))

        # 3) Photo Mode: zero /aweme/v1/play/ calls, resolved_tiers=[]
        scenario["kind"] = "photo"
        env_photo = client.parse("https://www.tiktok.com/@i/video/7400000000000000099")
        self.assertEqual(env_photo["data"]["title"], "TikTok OK")
        self.assertEqual(submitted_bodies[-1]["resolved_tiers"], [])

        # 4) Slardar WAF -> CLIENT_EGRESS_BLOCKED + egress_scope="client_egress"
        scenario["kind"] = "waf"
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_waf:
            client.parse("https://www.tiktok.com/@i/video/7400000000000000099")
        self.assertEqual(ctx_waf.exception.code, "CLIENT_EGRESS_BLOCKED")
        self.assertEqual(ctx_waf.exception.egress_scope, "client_egress")

        # 5) Deleted item statusCode 10204 -> CONTENT_UNAVAILABLE without calling /api/tiktok/finalize
        before_fin = len(submitted_bodies)
        scenario["kind"] = "deleted"
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_del:
            client.parse("https://www.tiktok.com/@i/video/7400000000000000099")
        self.assertEqual(ctx_del.exception.code, "CONTENT_UNAVAILABLE")
        self.assertEqual(len(submitted_bodies), before_fin)

        # 6) All tiers returning tk=tt_chain_token -> rejected before calling /api/tiktok/finalize
        scenario["kind"] = "chain_token_only"
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_ct:
            client.parse("https://www.tiktok.com/@i/video/7400000000000000099")
        self.assertEqual(ctx_ct.exception.egress_scope, "client_egress")
        self.assertEqual(len(submitted_bodies), before_fin)

        # 7) Legacy backend 404 on /api/tiktok/finalize -> clean fallback to /api/parse
        scenario["kind"] = "legacy_404"
        env_leg = client.parse("https://www.tiktok.com/@i/video/7400000000000000099")
        self.assertEqual(env_leg["data"]["title"], "TikTok Legacy")

        # 8) TikTok refresh() routes through cooperative parse
        scenario["kind"] = "video_shortlink"
        fetcher.calls.clear()
        ref = client.refresh(env["data"], fallback_url="https://www.tiktok.com/@i/video/7400000000000000099")
        self.assertEqual(ref["data"]["title"], "TikTok OK")
        self.assertFalse(any("/api/parse" in c["url"] for c in fetcher.calls))

    def test_client_parse_off_and_mcp_triage_egress_attribution(self) -> None:
        token = "SecretAgentToken_MCP_123456789_ABCDEFGHIJ"
        seen_urls: list[str] = []

        def _handler(rec: dict) -> FetchResponse:
            seen_urls.append(rec["url"])
            u = rec["url"]
            if "/api/parse" in u:
                return FetchResponse(200, u, {}, _ok_envelope("youtube", "I9JvDaciaFk", "Server Path", "https://www.youtube.com/watch?v=I9JvDaciaFk", "https://rr1---sn-demo.googlevideo.com/videoplayback?itag=18"))
            if "/api/youtube/context" in u:
                return FetchResponse(200, u, {}, _yt_context_body())
            if u == client_parse.YOUTUBE_SW_DATA_URL:
                return FetchResponse(200, u, {}, b"")
            if u == client_parse.YOUTUBE_PLAYER_API_URL:
                return FetchResponse(200, u, {}, _yt_player_body(playability_status="LOGIN_REQUIRED", playability_reason="Sign in to confirm you're not a bot"))
            raise AssertionError(f"Unexpected URL: {u}")

        # 1) --client-parse off / env=off makes ZERO upstream calls to youtube.com or tiktok.com
        fetcher_off = _FakeCoopFetcher(_handler)
        with mock.patch.dict(os.environ, {"DOKITOOL_AGENT_CLIENT_PARSE": "off"}, clear=False):
            client_off = api_client.DokiToolClient(
                api_base="https://snap.dokitool.com", token=token, fetcher=fetcher_off, sleep_fn=lambda _: None
            )
        self.assertEqual(client_off.client_parse_mode, "off")
        env = client_off.parse("https://youtu.be/I9JvDaciaFk")
        self.assertEqual(env["data"]["title"], "Server Path")
        self.assertTrue(all("snap.dokitool.com/api/parse" in u for u in seen_urls))

        # 2) MCP tools do NOT expose client_parse argument (prompts cannot override process policy)
        #    and propagate egress_scope="client_egress" on CLIENT_EGRESS_BLOCKED when server also blocks.
        def _handler_blocked(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "/api/parse" in u:
                raise HTTPStatusError(403, u, {}, json.dumps({"code": "UPSTREAM_BLOCKED", "error": {"code": "UPSTREAM_BLOCKED", "message": "server blocked", "retryable": True}}).encode())
            return _handler(rec)

        fetcher_on = _FakeCoopFetcher(_handler_blocked)
        client_on = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto", fetcher=fetcher_on, sleep_fn=lambda _: None
        )
        mcp = DokiToolMCPServer(client_on)
        for tool in mcp.tool_definitions():
            self.assertNotIn("client_parse", tool["inputSchema"]["properties"])

        resp = mcp.handle_request({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {"name": "dokitool_parse_media", "arguments": {"url": "https://youtu.be/I9JvDaciaFk"}},
        })
        self.assertTrue(resp["result"]["isError"])
        err_obj = resp["result"]["structuredContent"]["error"]
        self.assertEqual(err_obj["code"], "CLIENT_EGRESS_BLOCKED")
        self.assertEqual(err_obj["egress_scope"], "client_egress")
        self.assertEqual(err_obj["category"], "upstream_blocked")
        self.assertTrue(any("HTTPS_PROXY" in step for step in err_obj["next_steps"]))

        # 3) Triage propagates egress_scope="client_egress" per item cleanly
        triage_out = api_client.triage_media_urls(client_on, ["https://youtu.be/I9JvDaciaFk"], max_workers=1)
        self.assertEqual(triage_out["error_count"], 1)
        self.assertEqual(triage_out["results"][0]["error"]["code"], "CLIENT_EGRESS_BLOCKED")
        self.assertEqual(triage_out["results"][0]["error"]["egress_scope"], "client_egress")

        # 4) CLI parser accepts --client-parse auto|only|off on parse and mcp subcommands
        parser = cli.build_parser()
        ns_parse = parser.parse_args(["parse", "--client-parse", "off", "https://youtu.be/I9JvDaciaFk"])
        self.assertEqual(ns_parse.client_parse, "off")
        ns_only = parser.parse_args(["parse", "--client-parse", "only", "https://youtu.be/I9JvDaciaFk"])
        self.assertEqual(ns_only.client_parse, "only")
        ns_mcp = parser.parse_args(["mcp", "--client-parse", "off"])
        self.assertEqual(ns_mcp.client_parse, "off")

    def test_round2_size_limits_tiktok_parity_waf_redirects_youtube_truncation_and_p2s(self) -> None:
        token = "agent_tok_round2_" + ("r" * 32)

        # 1) P1-205-4: SizeLimitExceededError must NOT be swallowed as SecurityError:
        #    - oversized hydration/player/shortlink -> 502 UPSTREAM_INVALID_RESPONSE
        #    - oversized sw.js_data / oembed -> graceful degrade (YouTube still succeeds)
        #    - single TikTok /aweme/v1/play/ tier >16 KiB -> skip bad tier, keep surviving tier!
        tt_item_id = "7400000000000000777"
        tt_detail = {
            "statusCode": 0,
            "itemInfo": {
                "itemStruct": {
                    "id": tt_item_id,
                    "desc": "Size limit test",
                    "video": {
                        "width": 1080,
                        "height": 1920,
                        "bitrateInfo": [
                            {
                                "CodecType": "h264",
                                "Bitrate": 2500000,
                                "PlayAddr": {
                                    "Width": 1080,
                                    "Height": 1920,
                                    "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=oversized_tier"],
                                },
                            },
                            {
                                "CodecType": "h264",
                                "Bitrate": 1000000,
                                "PlayAddr": {
                                    "Width": 720,
                                    "Height": 1280,
                                    "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=good_tier"],
                                },
                            },
                        ],
                    },
                }
            },
        }
        tt_html = (
            '<html><head><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">'
            + json.dumps({"__DEFAULT_SCOPE__": {"webapp.video-detail": tt_detail}})
            + "</script></head></html>"
        ).encode("utf-8")

        def _tt_size_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            b = rec["body"]
            if "oversized_tier" in u:
                raise SizeLimitExceededError("Response body exceeded 16384 byte limit")
            if "good_tier" in u:
                return FetchResponse(302, u, {"location": "https://v19-web-newkey.tiktokcdn.com/good.mp4"}, b"")
            if "vm.tiktok.com/SIZEOVER" in u:
                raise SizeLimitExceededError("Response body exceeded 4194304 byte limit")
            if "/@i/video/7400000000000000888" in u:
                raise SizeLimitExceededError("Response body exceeded 4194304 byte limit")
            if f"/@i/video/{tt_item_id}" in u:
                return FetchResponse(200, u, {}, tt_html)
            if "/api/tiktok/finalize" in u:
                payload = json.loads((b or b"{}").decode("utf-8"))
                self.assertEqual(len(payload["resolved_tiers"]), 1)
                self.assertIn("good_tier", payload["resolved_tiers"][0]["play_url"])
                return FetchResponse(200, u, {}, json.dumps({"schema_version": "1.0", "code": "OK", "data": {"platform": "tiktok"}}).encode("utf-8"))
            raise AssertionError(f"Unexpected URL: {u}")

        tt_client = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_tt_size_handler), sleep_fn=lambda _: None,
        )
        # Single oversized play302 tier skipped cleanly, surviving tier succeeds!
        ok_tt = tt_client.parse(f"https://www.tiktok.com/@i/video/{tt_item_id}")
        self.assertEqual(ok_tt["code"], "OK")
        # Oversized hydration -> 502 UPSTREAM_INVALID_RESPONSE (not SecurityError)
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_hyd_sz:
            tt_client.parse("https://www.tiktok.com/@i/video/7400000000000000888")
        self.assertEqual(ctx_hyd_sz.exception.code, "UPSTREAM_INVALID_RESPONSE")
        self.assertEqual(ctx_hyd_sz.exception.status, 502)
        # Oversized shortlink -> 502 UPSTREAM_INVALID_RESPONSE (not SecurityError)
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_sl_sz:
            tt_client.parse("https://vm.tiktok.com/SIZEOVER/")
        self.assertEqual(ctx_sl_sz.exception.code, "UPSTREAM_INVALID_RESPONSE")

        # YouTube oversized sw.js_data & oembed degrade gracefully; oversized player -> 502 UPSTREAM_INVALID_RESPONSE
        yt_mode = {"player_oversize": False}
        def _yt_size_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "/api/youtube/context" in u:
                return FetchResponse(200, u, {}, json.dumps({
                    "schema_version": "1.0", "code": "OK",
                    "data": {"player_id": "a1b2c3d4", "signature_timestamp": 20793, "client": {"name": "TVHTML5", "version": "7.20260211.15.00"}},
                }).encode("utf-8"))
            if "/sw.js_data" in u or "/oembed" in u:
                raise SizeLimitExceededError("optional response exceeded byte cap")
            if "/youtubei/v1/player" in u:
                if yt_mode["player_oversize"]:
                    raise SizeLimitExceededError("player exceeded 4 MiB")
                return FetchResponse(200, u, {}, json.dumps({
                    "playabilityStatus": {"status": "OK"},
                    "videoDetails": {"title": ""},
                    "streamingData": {"formats": [{"itag": 18, "mimeType": "video/mp4", "url": "https://rr1---sn-a.googlevideo.com/videoplayback?itag=18"}]},
                }).encode("utf-8"))
            if "/api/youtube/finalize" in u:
                return FetchResponse(200, u, {}, json.dumps({"schema_version": "1.0", "code": "OK", "data": {"platform": "youtube"}}).encode("utf-8"))
            raise AssertionError(f"Unexpected URL: {u}")

        yt_client = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_yt_size_handler), sleep_fn=lambda _: None,
        )
        self.assertEqual(yt_client.parse("https://youtu.be/I9JvDaciaFk")["code"], "OK")
        yt_mode["player_oversize"] = True
        with self.assertRaises(api_client.DokiToolAPIError) as ctx_yt_sz:
            yt_client.parse("https://youtu.be/dQw4w9WgXcQ")
        self.assertEqual(ctx_yt_sz.exception.code, "UPSTREAM_INVALID_RESPONSE")
        self.assertEqual(ctx_yt_sz.exception.status, 502)

        # 2) P1-205-5 & P2-205-6: TikTok AllowedMediaURL competition + numeric clamps + NaN/Inf safety
        mixed_video = {
            "width": 1080,
            "height": 1920,
            "bitrateInfo": [
                # Tier A: highest resolution, AllowedMediaURL only (wins slot 1 in Go play302.go!)
                {
                    "CodecType": "h265",
                    "Bitrate": 5000000,
                    "PlayAddr": {"Width": 2160, "Height": 3840, "UrlList": ["https://v19-web-newkey.tiktokcdn.com/4k-direct.mp4"]},
                },
                # Tier B: 1080p h264 play302 (wins slot 2: second distinct resolution + h264)
                {
                    "CodecType": "h264",
                    "Bitrate": 3000000,
                    "PlayAddr": {"Width": 1080, "Height": 1920, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=t1080_h264"]},
                },
                # Tier C: 720p h265 play302 (wins slot 4 fill after lowest)
                {
                    "CodecType": "h265",
                    "Bitrate": 1500000,
                    "PlayAddr": {"Width": 720, "Height": 1280, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=t720_h265"]},
                },
                # Tier D: 720p h264 play302 (wins slot 3: highest unused h264)
                {
                    "CodecType": "h264",
                    "Bitrate": 1400000,
                    "PlayAddr": {"Width": 720, "Height": 1280, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=t720_h264"]},
                },
                # Tier E: 540p h265 play302 (wins slot 4: lowest bitrate)
                {
                    "CodecType": "h265",
                    "Bitrate": 400000,
                    "PlayAddr": {"Width": 540, "Height": 960, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=t540_low"]},
                },
            ],
        }
        # Go selects [Tier A (direct), Tier B (1080 h264), Tier D (720 h264), Tier E (540 low)] -> drops Tier C!
        # Python must return ONLY the surviving /aweme/v1/play/ URLs [B, D, E] and NOT Tier C!
        selected_mixed = client_parse.select_tiktok_video_play_urls(mixed_video)
        self.assertEqual(
            selected_mixed,
            [
                "https://www.tiktok.com/aweme/v1/play/?video_id=t1080_h264",
                "https://www.tiktok.com/aweme/v1/play/?video_id=t720_h264",
                "https://www.tiktok.com/aweme/v1/play/?video_id=t540_low",
            ],
        )
        # Negative/out-of-range dimensions fall back to base_w/base_h; out-of-range bitrate clamps to 0; NaN/Inf safe
        self.assertEqual(client_parse._parse_flex_int(float("nan")), 0)
        self.assertEqual(client_parse._parse_flex_int(float("inf")), 0)
        self.assertEqual(client_parse._parse_flex_int("NaN"), 0)
        self.assertEqual(client_parse._parse_flex_int("-inf"), 0)
        clamped_video = {
            "width": 720,
            "height": 1280,
            "bitrateInfo": [
                {
                    "CodecType": "h264",
                    "Bitrate": 999_999_999,  # >500M -> clamped to 0
                    "PlayAddr": {"Width": -100, "Height": 99999, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=clamped"]},
                },
                {
                    "CodecType": "h264",
                    "Bitrate": 1_000_000,
                    "PlayAddr": {"Width": 720, "Height": 1280, "UrlList": ["https://www.tiktok.com/aweme/v1/play/?video_id=valid_higher_br"]},
                },
            ],
        }
        # Both resolve to 720x1280, but valid_higher_br has bitrate 1M vs clamped 0 -> valid_higher_br sorts first!
        self.assertEqual(
            client_parse.select_tiktok_video_play_urls(clamped_video),
            [
                "https://www.tiktok.com/aweme/v1/play/?video_id=valid_higher_br",
                "https://www.tiktok.com/aweme/v1/play/?video_id=clamped",
            ],
        )

        # 3) P1-205-6 & P2-205-6: >=16 KiB WAF shell, extract-before-WAF, homepage/login redirects, and HTTP 410
        big_waf_body = ("<html><head><script>var x='slardar_us_waf';</script></head><body>" + ("A" * 24000) + "</body></html>").encode("utf-8")
        self.assertTrue(client_parse.is_slardar_waf_page(200, big_waf_body.decode("utf-8")))
        valid_html_with_waf_word = (
            '<html><head><script>/* byted_acrawler telemetry */</script>'
            '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">'
            + json.dumps({"__DEFAULT_SCOPE__": {"webapp.video-detail": tt_detail}})
            + "</script></head></html>"
        ).encode("utf-8")

        def _tt_edge_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "vm.tiktok.com/BIGWAF" in u:
                return FetchResponse(200, u, {}, big_waf_body)
            if "vm.tiktok.com/EXPIREDHOME" in u:
                return FetchResponse(302, u, {"location": "https://www.tiktok.com/?_r=1"}, b"")
            if "vm.tiktok.com/LOGINCHAL" in u:
                return FetchResponse(302, u, {"location": "https://www.tiktok.com/login?redirect_url=x"}, b"")
            if "vm.tiktok.com/GONE410" in u:
                raise HTTPStatusError(410, u, {}, b"gone")
            if "/@i/video/7400000000000000901" in u:
                return FetchResponse(302, u, {"location": "https://www.tiktok.com/?_r=1"}, b"")
            if "/@i/video/7400000000000000902" in u:
                return FetchResponse(302, u, {"location": "https://www.tiktok.com/login"}, b"")
            if "/@i/video/7400000000000000903" in u:
                raise HTTPStatusError(410, u, {}, b"gone")
            if "/@i/video/7400000000000000904" in u:
                return FetchResponse(200, u, {}, big_waf_body)
            if "/@i/video/7400000000000000905" in u:
                return FetchResponse(200, u, {}, valid_html_with_waf_word)
            if "good_tier" in u or "oversized_tier" in u:
                return FetchResponse(302, u, {"location": "https://v19-web-newkey.tiktokcdn.com/ok.mp4"}, b"")
            if "/api/tiktok/finalize" in u:
                return FetchResponse(200, u, {}, json.dumps({"schema_version": "1.0", "code": "OK", "data": {"platform": "tiktok"}}).encode("utf-8"))
            raise AssertionError(f"Unexpected URL: {u}")

        tt_edge_client = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="only",
            fetcher=_FakeCoopFetcher(_tt_edge_handler), sleep_fn=lambda _: None,
        )
        # >=16 KiB WAF on shortlink & hydration -> 403 CLIENT_EGRESS_BLOCKED
        for waf_url in ("https://vm.tiktok.com/BIGWAF/", "https://www.tiktok.com/@i/video/7400000000000000904"):
            with self.assertRaises(api_client.DokiToolAPIError) as c_waf:
                tt_edge_client.parse(waf_url)
            self.assertEqual(c_waf.exception.code, "CLIENT_EGRESS_BLOCKED")
            self.assertEqual(c_waf.exception.egress_scope, "client_egress")
        # Homepage redirects (deleted post / expired shortlink) & HTTP 410 -> 404 CONTENT_UNAVAILABLE (not blocked!)
        for gone_url in (
            "https://vm.tiktok.com/EXPIREDHOME/",
            "https://vm.tiktok.com/GONE410/",
            "https://www.tiktok.com/@i/video/7400000000000000901",
            "https://www.tiktok.com/@i/video/7400000000000000903",
        ):
            with self.assertRaises(api_client.DokiToolAPIError) as c_gone:
                tt_edge_client.parse(gone_url)
            self.assertEqual(c_gone.exception.code, "CONTENT_UNAVAILABLE")
            self.assertEqual(c_gone.exception.status, 404)
            self.assertFalse(c_gone.exception.retryable)
            self.assertIsNone(c_gone.exception.egress_scope)
        # Login challenge redirects -> 403 CLIENT_EGRESS_BLOCKED
        for login_url in ("https://vm.tiktok.com/LOGINCHAL/", "https://www.tiktok.com/@i/video/7400000000000000902"):
            with self.assertRaises(api_client.DokiToolAPIError) as c_login:
                tt_edge_client.parse(login_url)
            self.assertEqual(c_login.exception.code, "CLIENT_EGRESS_BLOCKED")
            self.assertEqual(c_login.exception.egress_scope, "client_egress")
        # Extract-before-WAF: valid hydration page mentioning byted_acrawler still succeeds!
        self.assertEqual(tt_edge_client.parse("https://www.tiktok.com/@i/video/7400000000000000905")["code"], "OK")

        # 4) P1-205-7 & P2-205-5: YouTube sanitize_youtube_formats strict validation + audio-preserving truncation
        sanitized_yt = client_parse.sanitize_youtube_formats([
            {"itag": 18, "url": "", "mimeType": "video/mp4"},  # empty url -> drop
            {"itag": 18, "url": "https://a", "signatureCipher": "url=https://a&s=x", "mimeType": "video/mp4"},  # both -> drop
            {"itag": 18, "url": "https://a", "mimeType": ""},  # empty mimeType -> drop
            {"itag": 137, "url": "https://rr1---sn-a.googlevideo.com/videoplayback?itag=137", "mimeType": 'video/mp4; codecs="avc1"'},
            {"itag": 140, "url": "https://rr1---sn-a.googlevideo.com/videoplayback?itag=140", "mimeType": 'audio/mp4; codecs="mp4a"', "bitrate": 128000},
        ])
        self.assertEqual([e["itag"] for e in sanitized_yt], [137, 140])

        # >256 entries: adaptive audio tracks at tail must NOT be dropped!
        many_video = [
            {"itag": 1000 + i, "mimeType": "video/mp4", "url": f"https://rr1---sn-a.googlevideo.com/videoplayback?itag={1000+i}"}
            for i in range(260)
        ]
        many_audio = [
            {"itag": 200 + i, "mimeType": "audio/mp4", "bitrate": 64000 + i * 16000, "url": f"https://rr1---sn-a.googlevideo.com/videoplayback?itag={200+i}"}
            for i in range(6)
        ]
        capped_fmts, capped_ad = client_parse._cap_youtube_format_entries(
            [{"itag": 18, "mimeType": "video/mp4", "url": "https://rr1---sn-a.googlevideo.com/videoplayback?itag=18"}],
            many_video + many_audio,
        )
        self.assertLessEqual(len(capped_fmts) + len(capped_ad), client_parse.YOUTUBE_MAX_FORMAT_ENTRIES)
        kept_audio_in_cap = [e for e in capped_ad if e["mimeType"].startswith("audio/")]
        self.assertEqual(len(kept_audio_in_cap), 6)

        # >500 KiB adaptive payload trims video while preserving adaptive audio!
        huge_pad = "x" * 5000
        big_ad_body: dict[str, object] = {
            "video_id": "I9JvDaciaFk",
            "player_id": "a1b2c3d4",
            "formats": [],
            "adaptiveFormats": (
                [{"itag": 1000 + i, "mimeType": "video/mp4", "url": f"https://rr1---sn-a.googlevideo.com/videoplayback?itag={1000+i}&p={huge_pad}"} for i in range(120)]
                + [{"itag": 140, "mimeType": "audio/mp4", "bitrate": 128000, "url": "https://rr1---sn-a.googlevideo.com/videoplayback?itag=140"}]
            ),
        }
        self.assertTrue(client_parse._trim_youtube_finalize_to_budget(big_ad_body))
        self.assertLessEqual(client_parse._json_byte_len(big_ad_body), client_parse.YOUTUBE_MAX_FINALIZE_BYTES)
        self.assertTrue(any(e["itag"] == 140 for e in big_ad_body["adaptiveFormats"]))

        # >500 KiB progressive formats trims formats while preserving adaptive video+audio!
        big_fmt_body: dict[str, object] = {
            "video_id": "I9JvDaciaFk",
            "player_id": "a1b2c3d4",
            "formats": [{"itag": 18 + i, "mimeType": "video/mp4", "url": f"https://rr1---sn-a.googlevideo.com/videoplayback?itag={18+i}&p={huge_pad}"} for i in range(120)],
            "adaptiveFormats": [
                {"itag": 137, "mimeType": "video/mp4", "url": "https://rr1---sn-a.googlevideo.com/videoplayback?itag=137"},
                {"itag": 140, "mimeType": "audio/mp4", "url": "https://rr1---sn-a.googlevideo.com/videoplayback?itag=140"},
            ],
        }
        self.assertTrue(client_parse._trim_youtube_finalize_to_budget(big_fmt_body))
        self.assertLessEqual(client_parse._json_byte_len(big_fmt_body), client_parse.YOUTUBE_MAX_FINALIZE_BYTES)
        self.assertEqual([e["itag"] for e in big_fmt_body["adaptiveFormats"]], [137, 140])

        # Pathological single >500 KiB entry returns False (prevents blind 413 POST)
        impossible_body: dict[str, object] = {
            "video_id": "I9JvDaciaFk",
            "player_id": "a1b2c3d4",
            "formats": [{"itag": 18, "mimeType": "video/mp4", "url": "https://rr1---sn-a.googlevideo.com/videoplayback?p=" + ("z" * 550000)}],
            "adaptiveFormats": [],
        }
        self.assertFalse(client_parse._trim_youtube_finalize_to_budget(impossible_body))

        # 5) P2-205-4, P2-205-7, P2-205-8: error taxonomy, refresh source_url preference, downloader egress_scope, media_bundle --client-parse
        self.assertEqual(
            api_client.classify_error_category(code="CLIENT_EGRESS_BLOCKED", status=429),
            "upstream_blocked",
        )
        self.assertEqual(
            api_client.classify_error_category(code="RATE_LIMITED", status=429),
            "rate_limited",
        )

        # DokiToolClient.refresh prefers canonical data["source_url"] over shortlink fallback_url
        refresh_seen: list[str] = []
        def _refresh_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            refresh_seen.append(u)
            if f"/@i/video/{tt_item_id}" in u:
                return FetchResponse(200, u, {}, tt_html)
            if "good_tier" in u or "oversized_tier" in u:
                return FetchResponse(302, u, {"location": "https://v19-web-newkey.tiktokcdn.com/ref.mp4"}, b"")
            if "/api/tiktok/finalize" in u:
                return FetchResponse(200, u, {}, json.dumps({"schema_version": "1.0", "code": "OK", "data": {"platform": "tiktok"}}).encode("utf-8"))
            raise AssertionError(f"Shortlink must not be re-requested when source_url is canonical: {u}")

        ref_client = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_refresh_handler), sleep_fn=lambda _: None,
        )
        ref_client.refresh(
            {"platform": "tiktok", "source_url": f"https://www.tiktok.com/@i/video/{tt_item_id}"},
            fallback_url="https://vm.tiktok.com/EXPIRED_SHORT/",
        )
        self.assertFalse(any("vm.tiktok.com" in u for u in refresh_seen))

        # downloader._structured_item_error preserves egress_scope="client_egress"
        egress_err = api_client.DokiToolAPIError(
            429, "CLIENT_EGRESS_BLOCKED", "blocked", retryable=True, egress_scope="client_egress"
        )
        formatted = downloader._structured_item_error(egress_err)
        self.assertEqual(formatted["egress_scope"], "client_egress")
        self.assertEqual(formatted["category"], "upstream_blocked")

        # media_bundle standalone CLI exposes --client-parse
        mb_ns = media_bundle._build_parser().parse_args(
            ["https://youtu.be/I9JvDaciaFk", "--output-dir", "/tmp/out", "--client-parse", "off"]
        )
        self.assertEqual(mb_ns.client_parse, "off")

    def test_r205_01_bounded_server_fallback_cooldowns_and_r205_02_cold_singleflight(self) -> None:
        from concurrent.futures import ThreadPoolExecutor
        import threading
        import time

        token = "agent_tok_r205_final_" + ("f" * 32)

        # 1) R205-01a: Client egress unreachable + healthy server -> auto mode recovers via /api/parse
        #    and opens 60s client_egress_cooldown so subsequent batch URLs skip dead client egress!
        counts_a = {"client_tt": 0, "server_parse": 0}
        def _handler_a(rec: dict) -> FetchResponse:
            u = rec["url"]
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            if host.endswith("tiktok.com"):
                counts_a["client_tt"] += 1
                raise urllib.error.URLError("client firewall blocks tiktok.com")
            if "/api/parse" in u:
                counts_a["server_parse"] += 1
                return FetchResponse(
                    200, u, {},
                    _ok_envelope("tiktok", "7400000000000000101", "Server Proxy OK", "https://www.tiktok.com/@i/video/7400000000000000101", "https://v19.tiktokcdn.com/ok.mp4"),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        c_a = api_client.DokiToolClient(
            api_base="https://selfhosted.example.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_handler_a), sleep_fn=lambda _: None,
        )
        res1 = c_a.parse("https://www.tiktok.com/@i/video/7400000000000000101")
        self.assertEqual(res1["data"]["title"], "Server Proxy OK")
        self.assertEqual(counts_a["client_tt"], 1)
        self.assertEqual(counts_a["server_parse"], 1)
        # Second distinct TikTok URL during 60s cooldown goes straight to server (zero client hang!)
        res2 = c_a.parse("https://www.tiktok.com/@i/video/7400000000000000102")
        self.assertEqual(res2["data"]["title"], "Server Proxy OK")
        self.assertEqual(counts_a["client_tt"], 1)
        self.assertEqual(counts_a["server_parse"], 2)

        # 2) R205-01b: Client egress blocked + server ALSO blocked -> preserves CLIENT_EGRESS_BLOCKED
        #    with egress_scope="client_egress" AND opens 60s server_fallback_cooldown (0 amplification!).
        counts_b = {"client_tt": 0, "server_parse": 0}
        def _handler_b(rec: dict) -> FetchResponse:
            u = rec["url"]
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            if host.endswith("tiktok.com"):
                counts_b["client_tt"] += 1
                return FetchResponse(200, u, {}, b"<html>slardar_us_waf _wafchallengeid</html>")
            if "/api/parse" in u:
                counts_b["server_parse"] += 1
                raise HTTPStatusError(
                    403, u, {},
                    json.dumps({"code": "UPSTREAM_BLOCKED", "error": {"code": "UPSTREAM_BLOCKED", "message": "server waf", "retryable": True}}).encode(),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        c_b = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_handler_b), sleep_fn=lambda _: None,
        )
        with self.assertRaises(api_client.DokiToolAPIError) as err_b1:
            c_b.parse("https://www.tiktok.com/@i/video/7400000000000000201")
        self.assertEqual(err_b1.exception.code, "CLIENT_EGRESS_BLOCKED")
        self.assertEqual(err_b1.exception.egress_scope, "client_egress")
        self.assertIn("UPSTREAM_BLOCKED", err_b1.exception.api_message)
        self.assertEqual(counts_b["server_parse"], 1)
        # Second distinct URL within 60s MUST NOT hit server /api/parse again!
        with self.assertRaises(api_client.DokiToolAPIError) as err_b2:
            c_b.parse("https://www.tiktok.com/@i/video/7400000000000000202")
        self.assertEqual(err_b2.exception.code, "CLIENT_EGRESS_BLOCKED")
        self.assertEqual(err_b2.exception.egress_scope, "client_egress")
        self.assertEqual(counts_b["server_parse"], 1)

        # 3) R205-01c: `--client-parse only` NEVER falls back to /api/parse even when server would return 200 OK
        counts_only = {"server_parse": 0}
        def _handler_only(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "/api/parse" in u:
                counts_only["server_parse"] += 1
                return FetchResponse(200, u, {}, _ok_envelope("tiktok", "7400000000000000301", "Server", u, "https://v19.tiktokcdn.com/a.mp4"))
            raise urllib.error.URLError("blocked")

        c_only = api_client.DokiToolClient(
            api_base="https://selfhosted.example.com", token=token, client_parse_mode="only",
            fetcher=_FakeCoopFetcher(_handler_only), sleep_fn=lambda _: None,
        )
        with self.assertRaises(api_client.DokiToolAPIError) as err_only:
            c_only.parse("https://www.tiktok.com/@i/video/7400000000000000301")
        self.assertEqual(err_only.exception.code, "CLIENT_EGRESS_UNREACHABLE")
        self.assertEqual(counts_only["server_parse"], 0)

        # 4) R205-01d: refresh() in auto mode falls back cleanly to data["refresh_url"] on CLIENT_EGRESS_UNREACHABLE
        refresh_urls: list[str] = []
        def _handler_ref(rec: dict) -> FetchResponse:
            u = rec["url"]
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            if host.endswith("tiktok.com"):
                raise urllib.error.URLError("egress down")
            refresh_urls.append(u)
            return FetchResponse(200, u, {}, _ok_envelope("tiktok", "7400000000000000401", "Refreshed Server", "https://www.tiktok.com/@i/video/7400000000000000401", "https://v19.tiktokcdn.com/r.mp4"))

        c_ref = api_client.DokiToolClient(
            api_base="https://selfhosted.example.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_handler_ref), sleep_fn=lambda _: None,
        )
        ref_out = c_ref.refresh({
            "platform": "tiktok",
            "source_url": "https://www.tiktok.com/@i/video/7400000000000000401",
            "refresh_url": "/api/parse?schema_version=1.0&url=https%3A%2F%2Fwww.tiktok.com%2F%40i%2Fvideo%2F7400000000000000401&refresh=1",
        })
        self.assertEqual(ref_out["data"]["title"], "Refreshed Server")
        self.assertEqual(len(refresh_urls), 1)
        self.assertIn("refresh=1", refresh_urls[0])

        # 5) R205-02: 8 concurrent cold-start YouTube parses coalesce to 1 /api/youtube/context & 1 /sw.js_data!
        sf_counts = {"context": 0, "sw_data": 0, "player": 0, "finalize": 0}
        sf_lock = threading.Lock()

        def _handler_sf(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "/api/youtube/context" in u:
                with sf_lock:
                    sf_counts["context"] += 1
                time.sleep(0.05)
                return FetchResponse(200, u, {}, _yt_context_body())
            if u == client_parse.YOUTUBE_SW_DATA_URL:
                with sf_lock:
                    sf_counts["sw_data"] += 1
                time.sleep(0.05)
                return FetchResponse(200, u, {}, b')]}\'\n[[null,null,[null,null,null,null,null,null,"Cgt1234567890abcd"]]]')
            if u == client_parse.YOUTUBE_PLAYER_API_URL:
                with sf_lock:
                    sf_counts["player"] += 1
                vid = json.loads(rec["body"].decode("utf-8"))["videoId"]
                return FetchResponse(200, u, {}, _yt_player_body(video_id=vid, title=f"Vid {vid}"))
            if "/api/youtube/finalize" in u:
                with sf_lock:
                    sf_counts["finalize"] += 1
                vid = json.loads(rec["body"].decode("utf-8"))["video_id"]
                return FetchResponse(200, u, {}, _ok_envelope("youtube", vid, f"Vid {vid}", f"https://www.youtube.com/watch?v={vid}", "https://rr1---sn-a.googlevideo.com/videoplayback?itag=18"))
            raise AssertionError(f"Unexpected URL: {u}")

        c_sf = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_handler_sf), sleep_fn=lambda _: None,
        )
        urls_8 = [f"https://www.youtube.com/watch?v=SfVid00000{i}" for i in range(8)]
        with ThreadPoolExecutor(max_workers=8) as pool:
            futs = [pool.submit(c_sf.parse, u) for u in urls_8]
            outs = [f.result() for f in futs]
        self.assertEqual(len(outs), 8)
        self.assertEqual(sf_counts["context"], 1)
        self.assertEqual(sf_counts["sw_data"], 1)
        self.assertEqual(sf_counts["player"], 8)
        self.assertEqual(sf_counts["finalize"], 8)

    def test_round3_concurrency_bounds_generation_invalidation_and_only_mode_strictness(self) -> None:
        from concurrent.futures import ThreadPoolExecutor
        import threading
        import time

        token = "agent_tok_r3_conc_" + ("e" * 32)

        # 1) P1-205-8 (cold start): 6 concurrent YouTube parses hit persistent 400 player_id mismatch.
        #    Followers MUST NOT treat a fresh singleflight context as stale cache -> 1 attempt each, 0 recursion!
        cold_lock = threading.Lock()
        cold_counts = {"context": 0, "player": 0, "finalize": 0}
        cold_per_vid: dict[str, int] = {}

        def _cold_400_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "/api/youtube/context" in u:
                with cold_lock:
                    cold_counts["context"] += 1
                time.sleep(0.05)
                return FetchResponse(200, u, {}, _yt_context_body(player_id="1111aaaa"))
            if u == client_parse.YOUTUBE_SW_DATA_URL:
                return FetchResponse(200, u, {}, b')]}\'\n[[null,null,[null,null,null,null,null,null,"Cgt1234567890abcd"]]]')
            if u == client_parse.YOUTUBE_PLAYER_API_URL:
                vid = json.loads(rec["body"].decode("utf-8"))["videoId"]
                with cold_lock:
                    cold_counts["player"] += 1
                    cold_per_vid[vid] = cold_per_vid.get(vid, 0) + 1
                return FetchResponse(200, u, {}, _yt_player_body(video_id=vid, title=f"Vid {vid}"))
            if "/api/youtube/finalize" in u:
                with cold_lock:
                    cold_counts["finalize"] += 1
                raise HTTPStatusError(
                    400, u, {},
                    json.dumps({"code": "INVALID_INPUT", "error": {"code": "INVALID_INPUT", "message": "player_id mismatch"}}).encode(),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        c_cold = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="only",
            fetcher=_FakeCoopFetcher(_cold_400_handler), sleep_fn=lambda _: None,
        )
        vids_6 = [f"RecVid0000{i}" for i in range(6)]
        cold_errs: list[api_client.DokiToolAPIError] = []

        def _call_expect_400(client_obj: api_client.DokiToolClient, vid: str) -> api_client.DokiToolAPIError:
            try:
                client_obj.parse(f"https://www.youtube.com/watch?v={vid}")
            except api_client.DokiToolAPIError as exc:
                return exc
            raise AssertionError(f"Expected 400 for {vid}")

        with ThreadPoolExecutor(max_workers=6) as pool:
            cold_errs = list(pool.map(lambda v: _call_expect_400(c_cold, v), vids_6))
        self.assertEqual(len(cold_errs), 6)
        self.assertTrue(all(e.status == 400 and e.code == "INVALID_INPUT" for e in cold_errs))
        self.assertEqual(cold_counts["context"], 1)
        self.assertEqual(cold_counts["player"], 6)
        self.assertEqual(cold_counts["finalize"], 6)
        self.assertEqual(max(cold_per_vid.values()), 1)

        # 2) P2-205-9 + P1-205-8 (warm cache rotation): 6 concurrent workers all read stale cached player_id="aaaaaaaa",
        #    all hit 400 -> generation-aware invalidation refreshes /api/youtube/context EXACTLY ONCE (not 6x!),
        #    all 6 retry once with "bbbbbbbb" and succeed!
        rot_lock = threading.Lock()
        rot_counts = {"context": 0, "finalize_old": 0, "finalize_new": 0}
        rot_barrier = threading.Barrier(6)

        def _rot_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "/api/youtube/context" in u:
                with rot_lock:
                    rot_counts["context"] += 1
                time.sleep(0.04)
                return FetchResponse(200, u, {}, _yt_context_body(player_id="bbbbbbbb"))
            if u == client_parse.YOUTUBE_SW_DATA_URL:
                return FetchResponse(200, u, {}, b')]}\'\n[[null,null,[null,null,null,null,null,null,"Cgt1234567890abcd"]]]')
            if u == client_parse.YOUTUBE_PLAYER_API_URL:
                vid = json.loads(rec["body"].decode("utf-8"))["videoId"]
                return FetchResponse(200, u, {}, _yt_player_body(video_id=vid, title=f"Rot {vid}"))
            if "/api/youtube/finalize" in u:
                body = json.loads(rec["body"].decode("utf-8"))
                pid = body["player_id"]
                if pid == "aaaaaaaa":
                    # Synchronize so all 6 workers hit 400 with stale cached gen=0 concurrently
                    rot_barrier.wait(timeout=5.0)
                    with rot_lock:
                        rot_counts["finalize_old"] += 1
                    raise HTTPStatusError(
                        400, u, {},
                        json.dumps({"code": "INVALID_INPUT", "error": {"code": "INVALID_INPUT", "message": "player_id expired"}}).encode(),
                    )
                with rot_lock:
                    rot_counts["finalize_new"] += 1
                vid = body["video_id"]
                return FetchResponse(200, u, {}, _ok_envelope("youtube", vid, f"Rot {vid}", f"https://www.youtube.com/watch?v={vid}", "https://rr1---sn-a.googlevideo.com/videoplayback?itag=18"))
            raise AssertionError(f"Unexpected URL: {u}")

        c_rot = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="only",
            fetcher=_FakeCoopFetcher(_rot_handler), sleep_fn=lambda _: None,
        )
        c_rot._coop_state.set_youtube_context(
            "https://snap.dokitool.com",
            json.loads(_yt_context_body(player_id="aaaaaaaa").decode("utf-8"))["data"],
        )
        with ThreadPoolExecutor(max_workers=6) as pool:
            rot_outs = list(pool.map(lambda v: c_rot.parse(f"https://www.youtube.com/watch?v={v}"), vids_6))
        self.assertEqual(len(rot_outs), 6)
        self.assertEqual(rot_counts["context"], 1)
        self.assertEqual(rot_counts["finalize_old"], 6)
        self.assertEqual(rot_counts["finalize_new"], 6)

        # 3) P1-205-8 (warm cache persistent 400): even if refreshed context STILL returns 400 player_id,
        #    every worker is strictly bounded to <= 2 total attempts (1 stale + 1 fresh), never recursive!
        warm_lock = threading.Lock()
        warm_counts = {"context": 0, "finalize": 0}
        warm_per_vid: dict[str, int] = {}
        warm_barrier = threading.Barrier(6)

        def _warm_400_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "/api/youtube/context" in u:
                with warm_lock:
                    warm_counts["context"] += 1
                time.sleep(0.04)
                return FetchResponse(200, u, {}, _yt_context_body(player_id="cccccccc"))
            if u == client_parse.YOUTUBE_SW_DATA_URL:
                return FetchResponse(200, u, {}, b')]}\'\n[[null,null,[null,null,null,null,null,null,"Cgt1234567890abcd"]]]')
            if u == client_parse.YOUTUBE_PLAYER_API_URL:
                vid = json.loads(rec["body"].decode("utf-8"))["videoId"]
                return FetchResponse(200, u, {}, _yt_player_body(video_id=vid, title=f"Warm {vid}"))
            if "/api/youtube/finalize" in u:
                body = json.loads(rec["body"].decode("utf-8"))
                vid = body["video_id"]
                if body["player_id"] == "aaaaaaaa":
                    warm_barrier.wait(timeout=5.0)
                with warm_lock:
                    warm_counts["finalize"] += 1
                    warm_per_vid[vid] = warm_per_vid.get(vid, 0) + 1
                raise HTTPStatusError(
                    400, u, {},
                    json.dumps({"code": "INVALID_INPUT", "error": {"code": "INVALID_INPUT", "message": "player_id mismatch"}}).encode(),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        c_warm = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="only",
            fetcher=_FakeCoopFetcher(_warm_400_handler), sleep_fn=lambda _: None,
        )
        c_warm._coop_state.set_youtube_context(
            "https://snap.dokitool.com",
            json.loads(_yt_context_body(player_id="aaaaaaaa").decode("utf-8"))["data"],
        )
        with ThreadPoolExecutor(max_workers=6) as pool:
            warm_errs = list(pool.map(lambda v: _call_expect_400(c_warm, v), vids_6))
        self.assertEqual(len(warm_errs), 6)
        self.assertEqual(warm_counts["context"], 1)
        self.assertEqual(max(warm_per_vid.values()), 2)
        self.assertEqual(warm_counts["finalize"], 12)

        # 4) P1-205-9 (concurrent triage_media_urls, 10 TikTok URLs, max_workers=6):
        #    (a) server 403 UPSTREAM_BLOCKED -> EXACTLY 1 /api/parse hit (not 6!)
        #    (b) server retryable 503 UPSTREAM_UNAVAILABLE -> EXACTLY 1 /api/parse hit (not 24!) & 0 sleeps
        tt_10 = [f"https://www.tiktok.com/@i/video/74000000000000005{i:02d}" for i in range(10)]
        for srv_status, srv_code, srv_retryable in (
            (403, "UPSTREAM_BLOCKED", True),
            (503, "UPSTREAM_UNAVAILABLE", True),
        ):
            t5_lock = threading.Lock()
            t5_counts = {"server_parse": 0, "sleeps": 0}

            def _make_t5_handler(st: int, cd: str, ret: bool):
                def _h(rec: dict) -> FetchResponse:
                    u = rec["url"]
                    host = (urllib.parse.urlsplit(u).hostname or "").lower()
                    if host.endswith("tiktok.com"):
                        return FetchResponse(200, u, {}, b"<html>slardar_us_waf _wafchallengeid</html>")
                    if "/api/parse" in u:
                        with t5_lock:
                            t5_counts["server_parse"] += 1
                        time.sleep(0.04)
                        raise HTTPStatusError(
                            st, u, {},
                            json.dumps({"code": cd, "error": {"code": cd, "message": "server failed", "retryable": ret}}).encode(),
                        )
                    raise AssertionError(f"Unexpected URL: {u}")
                return _h

            def _count_sleep(_sec: float) -> None:
                with t5_lock:
                    t5_counts["sleeps"] += 1

            c_t5 = api_client.DokiToolClient(
                api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto",
                fetcher=_FakeCoopFetcher(_make_t5_handler(srv_status, srv_code, srv_retryable)),
                sleep_fn=_count_sleep,
            )
            triage_res = api_client.triage_media_urls(c_t5, tt_10, max_workers=6)
            self.assertEqual(t5_counts["server_parse"], 1)
            self.assertEqual(t5_counts["sleeps"], 0)
            self.assertEqual(triage_res["error_count"], 10)
            for item in triage_res["results"]:
                self.assertEqual(item["error"]["code"], "CLIENT_EGRESS_BLOCKED")
                self.assertEqual(item["error"]["egress_scope"], "client_egress")

        # 5) P1-205-9 (mixed batch: 8 TikTok blocked + server 429 Retry-After: 30, plus 4 healthy Douyin URLs):
        #    TikTok fallback probe hits /api/parse ONCE (zero retries, zero _record_shared_rate_limit poisoning!),
        #    and all 4 Douyin URLs succeed with ZERO sleep!
        mix_lock = threading.Lock()
        mix_counts = {"tt_server": 0, "dy_server": 0, "sleeps": 0}

        def _mix_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            if host.endswith("tiktok.com"):
                return FetchResponse(200, u, {}, b"<html>slardar_us_waf _wafchallengeid</html>")
            if "/api/parse" in u:
                qs_url = urllib.parse.parse_qs(urllib.parse.urlsplit(u).query).get("url", [""])[0]
                if "tiktok.com" in qs_url:
                    with mix_lock:
                        mix_counts["tt_server"] += 1
                    time.sleep(0.03)
                    raise HTTPStatusError(
                        429, u, {"Retry-After": "30"},
                        json.dumps({"code": "RATE_LIMITED", "error": {"code": "RATE_LIMITED", "message": "busy", "retryable": True, "retry_after": 30}}).encode(),
                    )
                with mix_lock:
                    mix_counts["dy_server"] += 1
                return FetchResponse(
                    200, u, {},
                    _ok_envelope("douyin", "7400001", "Douyin OK", qs_url, "https://v26-web.douyinvod.com/ok.mp4"),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        def _mix_sleep(_sec: float) -> None:
            with mix_lock:
                mix_counts["sleeps"] += 1

        c_mix = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_mix_handler), sleep_fn=_mix_sleep,
        )
        mixed_urls = tt_10[:8] + [f"https://www.douyin.com/video/74000000000000009{i:02d}" for i in range(4)]
        mix_res = api_client.triage_media_urls(c_mix, mixed_urls, max_workers=6)
        self.assertEqual(mix_counts["tt_server"], 1)
        self.assertEqual(mix_counts["dy_server"], 4)
        self.assertEqual(mix_counts["sleeps"], 0)
        self.assertEqual(mix_res["ok_count"], 4)
        self.assertEqual(mix_res["error_count"], 8)

        # 6) P1-205-9 (concurrent healthy server recovery + concurrent 401 fail-closed):
        rec_lock = threading.Lock()
        rec_counts = {"client_tt": 0, "server_parse": 0}

        def _healthy_srv_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            if host.endswith("tiktok.com"):
                with rec_lock:
                    rec_counts["client_tt"] += 1
                raise urllib.error.URLError("client firewall")
            if "/api/parse" in u:
                with rec_lock:
                    rec_counts["server_parse"] += 1
                time.sleep(0.02)
                qs_url = urllib.parse.parse_qs(urllib.parse.urlsplit(u).query).get("url", [""])[0]
                return FetchResponse(
                    200, u, {},
                    _ok_envelope("tiktok", "7400002", "Server Recovered", qs_url, "https://v19.tiktokcdn.com/ok.mp4"),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        c_rec = api_client.DokiToolClient(
            api_base="https://selfhosted.example.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_healthy_srv_handler), sleep_fn=lambda _: None,
        )
        rec_res = api_client.triage_media_urls(c_rec, tt_10, max_workers=6)
        self.assertEqual(rec_res["ok_count"], 10)
        self.assertEqual(rec_counts["server_parse"], 10)
        self.assertLess(rec_counts["client_tt"], 10)

        # Concurrent 401 UNAUTHORIZED during fallback probe: 1 /api/parse hit + immediate DokiToolAuthError abort
        auth_lock = threading.Lock()
        auth_counts = {"server_parse": 0}

        def _auth_401_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            if host.endswith("tiktok.com"):
                raise urllib.error.URLError("client firewall")
            if "/api/parse" in u:
                with auth_lock:
                    auth_counts["server_parse"] += 1
                time.sleep(0.03)
                raise HTTPStatusError(
                    401, u, {},
                    json.dumps({"code": "UNAUTHORIZED", "error": {"code": "UNAUTHORIZED", "message": "bad token"}}).encode(),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        c_auth = api_client.DokiToolClient(
            api_base="https://snap.dokitool.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_auth_401_handler), sleep_fn=lambda _: None,
        )
        with self.assertRaises(api_client.DokiToolAuthError):
            api_client.triage_media_urls(c_auth, tt_10[:6], max_workers=6)
        self.assertEqual(auth_counts["server_parse"], 1)

        # 7) P2-205-10: `--client-parse only` NEVER falls back to GET /api/parse on CooperativeFallback
        #    (both YouTube /api/youtube/context 503/404 and TikTok /api/tiktok/finalize 404, in parse() & refresh()).
        only_fb_counts = {"server_parse": 0}

        def _only_fb_handler(rec: dict) -> FetchResponse:
            u = rec["url"]
            if "/api/parse" in u:
                only_fb_counts["server_parse"] += 1
                return FetchResponse(200, u, {}, _ok_envelope("youtube", "I9JvDaciaFk", "Should Not Fallback", "https://www.youtube.com/watch?v=I9JvDaciaFk", "https://rr1---sn-a.googlevideo.com/v"))
            if "/api/youtube/context" in u:
                raise HTTPStatusError(
                    503, u, {},
                    json.dumps({"code": "SERVICE_NOT_CONFIGURED", "error": {"code": "SERVICE_NOT_CONFIGURED", "message": "helper disabled", "retryable": False}}).encode(),
                )
            if "/@i/video/7400000000000000888" in u:
                detail = {
                    "itemInfo": {
                        "itemStruct": {
                            "id": "7400000000000000888",
                            "desc": "Legacy backend test",
                            "author": {"uniqueId": "u", "nickname": "U"},
                            "imagePost": {"images": [{"imageURL": {"urlList": ["https://p16-sign-sg.tiktokcdn.com/img.jpeg"]}}]},
                        }
                    }
                }
                html = ('<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">'
                        + json.dumps({"__DEFAULT_SCOPE__": {"webapp.video-detail": detail}})
                        + "</script>").encode("utf-8")
                return FetchResponse(200, u, {}, html)
            if "/api/tiktok/finalize" in u:
                raise HTTPStatusError(
                    404, u, {},
                    json.dumps({"code": "NOT_FOUND", "error": {"code": "NOT_FOUND", "message": "legacy backend"}}).encode(),
                )
            raise AssertionError(f"Unexpected URL: {u}")

        c_only_strict = api_client.DokiToolClient(
            api_base="https://selfhosted.example.com", token=token, client_parse_mode="only",
            fetcher=_FakeCoopFetcher(_only_fb_handler), sleep_fn=lambda _: None,
        )
        with self.assertRaises(api_client.DokiToolAPIError) as exc_yt_only:
            c_only_strict.parse("https://www.youtube.com/watch?v=I9JvDaciaFk")
        self.assertEqual(exc_yt_only.exception.status, 503)
        self.assertEqual(exc_yt_only.exception.code, "SERVICE_NOT_CONFIGURED")
        with self.assertRaises(api_client.DokiToolAPIError) as exc_yt_ref:
            c_only_strict.refresh({
                "platform": "youtube",
                "source_url": "https://www.youtube.com/watch?v=I9JvDaciaFk",
                "refresh_url": "/api/parse?schema_version=1.0&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DI9JvDaciaFk",
            })
        self.assertEqual(exc_yt_ref.exception.status, 503)
        self.assertEqual(exc_yt_ref.exception.code, "SERVICE_NOT_CONFIGURED")
        with self.assertRaises(api_client.DokiToolAPIError) as exc_tt_only:
            c_only_strict.parse("https://www.tiktok.com/@i/video/7400000000000000888")
        self.assertEqual(exc_tt_only.exception.status, 404)
        self.assertEqual(exc_tt_only.exception.code, "NOT_FOUND")
        self.assertEqual(only_fb_counts["server_parse"], 0)

        # Confirm `auto` mode still falls back cleanly on 503 SERVICE_NOT_CONFIGURED
        c_auto_fb = api_client.DokiToolClient(
            api_base="https://selfhosted.example.com", token=token, client_parse_mode="auto",
            fetcher=_FakeCoopFetcher(_only_fb_handler), sleep_fn=lambda _: None,
        )
        auto_fb_out = c_auto_fb.parse("https://www.youtube.com/watch?v=I9JvDaciaFk")
        self.assertEqual(auto_fb_out["code"], "OK")
        self.assertEqual(only_fb_counts["server_parse"], 1)


if __name__ == "__main__":
    unittest.main()
