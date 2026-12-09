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
from mcp_server import DokiToolMCPServer  # noqa: E402
from security import DEFAULT_USER_AGENT, FetchResponse, HTTPStatusError, SecurityError  # noqa: E402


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
        #    and propagate egress_scope="client_egress" on CLIENT_EGRESS_BLOCKED.
        fetcher_on = _FakeCoopFetcher(_handler)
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

        # 4) CLI parser accepts --client-parse auto|off on parse and mcp subcommands
        parser = cli.build_parser()
        ns_parse = parser.parse_args(["parse", "--client-parse", "off", "https://youtu.be/I9JvDaciaFk"])
        self.assertEqual(ns_parse.client_parse, "off")
        ns_mcp = parser.parse_args(["mcp", "--client-parse", "off"])
        self.assertEqual(ns_mcp.client_parse, "off")


if __name__ == "__main__":
    unittest.main()
