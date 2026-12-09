package instagram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

type stubExtractor struct {
	enabled bool
	extract func(context.Context, string) (*ytengine.Info, error)
}

func (s *stubExtractor) Enabled() bool { return s != nil && s.enabled }

func (s *stubExtractor) Extract(ctx context.Context, rawURL string) (*ytengine.Info, error) {
	if s.extract == nil {
		return nil, &ytengine.Error{Code: ytengine.CodeServiceNotConfigured, Message: "disabled"}
	}
	return s.extract(ctx, rawURL)
}

func int64Ptr(v int64) *int64 { return &v }

func TestExtractPostTargetValidation(t *testing.T) {
	valid := []struct {
		raw       string
		wantID    string
		wantCanon string
	}{
		{
			raw:       "https://www.instagram.com/reel/CTApqC8BGWd/?igsh=abc",
			wantID:    "CTApqC8BGWd",
			wantCanon: "https://www.instagram.com/reel/CTApqC8BGWd/",
		},
		{
			raw:       "https://www.instagram.com/p/aye83DjauH/",
			wantID:    "aye83DjauH",
			wantCanon: "https://www.instagram.com/p/aye83DjauH/",
		},
		{
			raw:       "https://www.instagram.com/someuser/reels/CTApqC8BGWd",
			wantID:    "CTApqC8BGWd",
			wantCanon: "https://www.instagram.com/reel/CTApqC8BGWd/",
		},
	}
	for _, tc := range valid {
		id, canon, ok := ExtractPostTarget(tc.raw)
		if !ok || id != tc.wantID || canon != tc.wantCanon {
			t.Fatalf("ExtractPostTarget(%q) = (%q, %q, %v), want (%q, %q, true)",
				tc.raw, id, canon, ok, tc.wantID, tc.wantCanon)
		}
		if !AllowedTargetURL(canon) {
			t.Fatalf("AllowedTargetURL(%q) = false, want true", canon)
		}
	}
}

func TestParseInstagramReelCodecLessProgressiveMP4(t *testing.T) {
	const now int64 = 1762300800
	sourceURL := "https://www.instagram.com/reel/CTApqC8BGWd/"

	// Real yt-dlp 2026.10.26 Instagram Reel shape: formats "1", "2", "3" have nil vcodec/acodec/width/height
	// while top-level Info has Width=720, Height=1280 and dash-* formats have explicit codecs.
	info := &ytengine.Info{
		ID:        "CTApqC8BGWd",
		Title:     "Video by instagram",
		Uploader:  "Instagram",
		Width:     int64Ptr(720),
		Height:    int64Ptr(1280),
		Thumbnail: "https://scontent-nrt1-2.cdninstagram.com/v/t51.2885-15/thumb.jpg",
		Formats: []ytengine.Format{
			{
				FormatID: "dash-600443267638332a",
				URL:      "https://scontent-nrt1-2.cdninstagram.com/v/t50.2886-16/audio.m4a",
				Ext:      "m4a",
				Protocol: "https",
				VCodec:   "none",
				ACodec:   "mp4a.40.5",
			},
			{
				FormatID: "1",
				URL:      "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/progressive720.mp4",
				Ext:      "mp4",
				Protocol: "https",
			},
			{
				FormatID: "2",
				URL:      "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/progressive720.mp4",
				Ext:      "mp4",
				Protocol: "https",
			},
			{
				FormatID: "3",
				URL:      "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/progressive720.mp4",
				Ext:      "mp4",
				Protocol: "https",
			},
			{
				FormatID: "dash-1450327211989271v",
				URL:      "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/dash720.mp4",
				Ext:      "mp4",
				Protocol: "https",
				Width:    int64Ptr(720),
				Height:   int64Ptr(1280),
				VCodec:   "avc1.64001F",
				ACodec:   "none",
			},
		},
	}

	parser := NewWithSizeProber(&stubExtractor{
		enabled: true,
		extract: func(ctx context.Context, rawURL string) (*ytengine.Info, error) {
			return info, nil
		},
	}, func(ctx context.Context, rawURL string) (int64, bool) {
		if strings.Contains(rawURL, "progressive720.mp4") {
			return 3362175, true
		}
		return 0, false
	})

	payload, err := parser.Parse(context.Background(), sourceURL, now)
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if err := unified.ValidateEnvelopeAt(payload, now); err != nil {
		t.Fatalf("ValidateEnvelopeAt failed: %v", err)
	}
	pub := unified.PublicView(payload, false, now)
	if err := unified.ValidateEnvelopeAt(pub, now); err != nil {
		t.Fatalf("ValidateEnvelopeAt(PublicView) failed: %v", err)
	}

	item := unified.Map(unified.Slice(unified.Map(pub["data"])["items"])[0])
	def := unified.Map(item["default"])
	if def == nil || !strings.Contains(unified.Str(def["url"]), "progressive720.mp4") {
		t.Fatalf("expected progressive720.mp4 as default, got %+v", def)
	}
	variants := unified.Slice(item["variants"])
	firstVariant := unified.Map(variants[0])
	if unified.Str(firstVariant["label"]) != "720p" {
		t.Fatalf("expected inherited 720p label on progressive Reel MP4, got %v", firstVariant["label"])
	}
	firstMeta := unified.Map(firstVariant["metadata"])
	if _, exists := firstMeta["has_audio"]; exists {
		t.Fatalf("expected codec-less progressive MP4 with empty ACodec to omit has_audio (unknown), got %v", firstMeta["has_audio"])
	}
	src := unified.Map(unified.Slice(unified.Map(firstVariant["delivery"])["sources"])[0])
	if src["size_bytes"] != int64(3362175) {
		t.Fatalf("expected probed size_bytes=3362175, got %v", src["size_bytes"])
	}
}

func TestInstagramSourceIdentityPreservedAcrossCDNTokenRenewal(t *testing.T) {
	const now int64 = 1762300800
	sourceURL := "https://www.instagram.com/reel/C8abc123XYZ/"

	url1 := "https://scontent-lax3-1.cdninstagram.com/o1/v/t16/f2/m69/AQM123/progressive720.mp4?efg=eyJ0ZXN0IjoxfQ&_nc_ht=scontent-lax3-1.cdninstagram.com&_nc_cat=104&oh=00_AYB111&oe=690D9EC0"
	url2 := "https://scontent-sjc3-1.cdninstagram.com/o1/v/t16/f2/m69/AQM123/progressive720.mp4?efg=eyJ0ZXN0IjoyfQ&_nc_ht=scontent-sjc3-1.cdninstagram.com&_nc_cat=108&oh=00_AYB222&oe=690EEFA0"
	urlDiffAsset := "https://scontent-sjc3-1.cdninstagram.com/o1/v/t16/f2/m69/AQM999_OTHER/progressive720.mp4?oh=00_AYB222&oe=690EEFA0"

	runParse := func(mediaURL string, ts int64) unified.Object {
		p := New(&stubExtractor{
			enabled: true,
			extract: func(ctx context.Context, rawURL string) (*ytengine.Info, error) {
				return &ytengine.Info{
					ID:    "C8abc123XYZ",
					Title: "Instagram Reel",
					Formats: []ytengine.Format{
						{
							FormatID: "0",
							URL:      mediaURL,
							Ext:      "mp4",
							Protocol: "https",
							Width:    int64Ptr(720),
							Height:   int64Ptr(1280),
							Filesize: int64Ptr(3362175),
						},
					},
				}, nil
			},
		})
		out, err := p.Parse(context.Background(), sourceURL, ts)
		if err != nil {
			t.Fatalf("Parse failed: %v", err)
		}
		return unified.PublicView(out, false, ts)
	}

	pub1 := runParse(url1, now)
	pub2 := runParse(url2, now+60)
	pubDiff := runParse(urlDiffAsset, now+60)

	def1 := unified.Map(unified.Map(unified.Slice(unified.Map(pub1["data"])["items"])[0])["default"])
	def2 := unified.Map(unified.Map(unified.Slice(unified.Map(pub2["data"])["items"])[0])["default"])
	defDiff := unified.Map(unified.Map(unified.Slice(unified.Map(pubDiff["data"])["items"])[0])["default"])

	if unified.Str(def1["variant_id"]) != unified.Str(def2["variant_id"]) || unified.Str(def1["source_id"]) != unified.Str(def2["source_id"]) {
		t.Fatalf("expected Instagram variant_id and source_id to stay stable across CDN token renewal: %+v vs %+v", def1, def2)
	}
	if unified.Str(def2["url"]) != url2 {
		t.Fatalf("expected renewed Instagram URL bytes to be preserved, got %q", unified.Str(def2["url"]))
	}
	if unified.Str(def1["source_id"]) == unified.Str(defDiff["source_id"]) {
		t.Fatalf("expected Instagram source_id to change when asset path changes")
	}
}

func TestParseInstagramReelDimensionlessUnknownMP4PreferredOverSilentDASH(t *testing.T) {
	const now int64 = 1762300800
	sourceURL := "https://www.instagram.com/reel/CTApqC8BGWd/"

	// Matches real live CTApqC8BGWd response where top-level Width/Height are nil,
	// progressive format "1" has no width/height/vcodec/acodec, and 5 DASH video-only
	// formats have explicit dimensions and ACodec="none".
	info := &ytengine.Info{
		ID:        "CTApqC8BGWd",
		Title:     "Video by mrcigar",
		Uploader:  "RON GOH",
		Thumbnail: "https://scontent-nrt1-1.cdninstagram.com/v/t51.71878-15/thumb.jpg",
		Formats: []ytengine.Format{
			{
				FormatID: "dash-high-1",
				URL:      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t2/f2/m86/dash720.mp4",
				Ext:      "mp4",
				Protocol: "https",
				Width:    int64Ptr(720),
				Height:   int64Ptr(1280),
				VCodec:   "avc1.64001F",
				ACodec:   "none",
			},
			{
				FormatID: "dash-high-2",
				URL:      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t2/f2/m86/dash480.mp4",
				Ext:      "mp4",
				Protocol: "https",
				Width:    int64Ptr(480),
				Height:   int64Ptr(854),
				VCodec:   "avc1.64001F",
				ACodec:   "none",
			},
			{
				FormatID: "1",
				URL:      "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/progressive_default.mp4",
				Ext:      "mp4",
				Protocol: "https",
			},
			{
				FormatID: "dash-audio-1",
				URL:      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/audio.mp4",
				Ext:      "m4a",
				Protocol: "https",
				VCodec:   "none",
				ACodec:   "mp4a.40.5",
			},
		},
	}

	parser := NewWithSizeProber(&stubExtractor{
		enabled: true,
		extract: func(ctx context.Context, rawURL string) (*ytengine.Info, error) {
			return info, nil
		},
	}, func(ctx context.Context, rawURL string) (int64, bool) {
		if strings.Contains(rawURL, "progressive_default.mp4") {
			return 3362175, true
		}
		return 0, false
	})

	payload, err := parser.Parse(context.Background(), sourceURL, now)
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	for _, debug := range []bool{false, true} {
		view := unified.PublicView(payload, debug, now)
		if err := unified.ValidateEnvelopeAt(view, now); err != nil {
			t.Fatalf("ValidateEnvelopeAt(debug=%v) failed: %v", debug, err)
		}
		item := unified.Map(unified.Slice(unified.Map(view["data"])["items"])[0])
		def := unified.Map(item["default"])
		if def == nil || !strings.Contains(unified.Str(def["url"]), "progressive_default.mp4") {
			t.Fatalf("debug=%v: expected progressive_default.mp4 as default over 720p silent DASH, got %+v", debug, def)
		}
		variants := unified.Slice(item["variants"])
		if len(variants) != 4 {
			t.Fatalf("debug=%v: expected 4 variants (2 silent DASH + 1 unknown MP4 + 1 M4A), got %d", debug, len(variants))
		}
		progVariant := unified.Map(variants[2])
		if _, exists := unified.Map(progVariant["metadata"])["has_audio"]; exists {
			t.Fatalf("debug=%v: expected unknown-audio progressive MP4 to omit has_audio", debug)
		}
		dash720 := unified.Map(variants[0])
		if unified.Map(dash720["metadata"])["width"] != int64(720) || unified.Map(dash720["metadata"])["height"] != int64(1280) {
			t.Fatalf("debug=%v: expected 720p silent DASH variant to retain true width/height", debug)
		}
	}
}

type fakeFetcher struct {
	fn func(context.Context, fetch.Request) (fetch.Response, error)
}

func (f fakeFetcher) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	return f.fn(ctx, req)
}

func TestParseInstagramNativeEmbedAndGraphQLThreeTierPipeline(t *testing.T) {
	const now int64 = 1762300800

	// 1. Photo + Video Carousel (/p/aye83DjauH/) where yt-dlp fails with CONTENT_UNAVAILABLE ("no video")
	// and Tier 1 Embed Captioned returns a GraphSidecar with 2 photos + 1 video.
	sidecarContextObj := map[string]any{
		"gql_data": map[string]any{
			"shortcode_media": map[string]any{
				"__typename":         "GraphSidecar",
				"id":                 "3000000000000000001",
				"shortcode":          "aye83DjauH",
				"display_url":        "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/slide1.jpg",
				"taken_at_timestamp": 1762000000,
				"owner": map[string]any{
					"id":              "12345",
					"username":        "doki_creator",
					"full_name":       "Doki Creator",
					"profile_pic_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-19/avatar.jpg",
				},
				"edge_media_to_caption": map[string]any{
					"edges": []any{
						map[string]any{
							"node": map[string]any{"text": "Carousel Post Title\nSecond line"},
						},
					},
				},
				"edge_media_preview_like": map[string]any{"count": 1024},
				"edge_media_to_comment":   map[string]any{"count": 42},
				"edge_sidecar_to_children": map[string]any{
					"edges": []any{
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "child-img-1",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/slide1.jpg",
								"dimensions":  map[string]any{"width": 1080, "height": 1350},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "child-img-2",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/slide2.webp",
								"dimensions":  map[string]any{"width": 1080, "height": 1350},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":     "GraphVideo",
								"id":             "child-vid-3",
								"is_video":       true,
								"display_url":    "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/slide3_cover.jpg",
								"video_url":      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/slide3_video.mp4",
								"video_duration": 14.2,
								"dimensions":     map[string]any{"width": 1080, "height": 1920},
							},
						},
					},
				},
			},
		},
	}
	rawCtxBytes, _ := json.Marshal(sidecarContextObj)
	escapedCtxBytes, _ := json.Marshal(string(rawCtxBytes))
	embedSidecarHTML := `<script>window.__data = {"contextJSON":` + string(escapedCtxBytes) + `};</script>`

	carouselParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{Code: ytengine.CodeContentUnavailable, Message: "There is no video in this post"}
			},
		},
		func(_ context.Context, rawURL string) (int64, bool) {
			if strings.Contains(rawURL, "slide3_video.mp4") {
				return 5120000, true
			}
			return 0, false
		},
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					return fetch.Response{
						StatusCode: http.StatusOK,
						Body:       []byte(embedSidecarHTML),
						URL:        req.URL,
					}, nil
				}
				t.Fatalf("unexpected request URL in Tier 1 success case: %s", req.URL)
				return fetch.Response{}, nil
			},
		},
	)

	carouselEnv, err := carouselParser.Parse(context.Background(), "https://www.instagram.com/p/aye83DjauH/", now)
	if err != nil {
		t.Fatalf("carousel Parse failed: %v", err)
	}
	for _, debug := range []bool{false, true} {
		view := unified.PublicView(carouselEnv, debug, now)
		if err := unified.ValidateEnvelopeAt(view, now); err != nil {
			t.Fatalf("carousel ValidateEnvelopeAt(debug=%v) failed: %v", debug, err)
		}
		data := unified.Map(view["data"])
		items := unified.Slice(data["items"])
		if len(items) != 3 {
			t.Fatalf("expected 3 items in carousel, got %d", len(items))
		}
		if unified.Str(unified.Map(items[0])["type"]) != "image" ||
			unified.Str(unified.Map(items[1])["type"]) != "image" ||
			unified.Str(unified.Map(items[2])["type"]) != "video" {
			t.Fatalf("unexpected item types in carousel: %+v", items)
		}
		groups := unified.Slice(data["groups"])
		if len(groups) != 1 || len(unified.Slice(unified.Map(groups[0])["item_ids"])) != 2 {
			t.Fatalf("expected album group with 2 image item_ids, got %+v", groups)
		}
	}

	// 2. Reel URL (/reel/CTApqC8BGWd/) where yt-dlp is login-blocked, Tier 1 Embed only has a poster image
	// (no video_url), and Tier 2 Anonymous GraphQL recovers the video with audio.
	embedPosterOnlyHTML := `<img class="EmbeddedMediaImage" src="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/poster_only.jpg" />`
	graphqlVideoResp, _ := json.Marshal(map[string]any{
		"data": map[string]any{
			"xdt_shortcode_media": map[string]any{
				"__typename":      "XDTGraphVideo",
				"id":              "2662500000000000000",
				"shortcode":       "CTApqC8BGWd",
				"is_video":        true,
				"display_url":     "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/poster_only.jpg",
				"video_url":       "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/graphql_reel_720.mp4",
				"video_duration":  9.8,
				" dimensions":     map[string]any{"width": 720, "height": 1280},
				"original_width":  720,
				"original_height": 1280,
				"owner": map[string]any{
					"id":       "999",
					"username": "mrcigar",
				},
			},
		},
	})

	var hitEmbed, hitGraphQL bool
	reelFallbackParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{Code: ytengine.CodeUpstreamBlocked, Message: "login required"}
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					hitEmbed = true
					return fetch.Response{
						StatusCode: http.StatusOK,
						Body:       []byte(embedPosterOnlyHTML),
						URL:        req.URL,
					}, nil
				}
				if req.URL == "https://www.instagram.com/api/graphql" && req.Method == http.MethodPost {
					hitGraphQL = true
					if req.Header.Get("X-IG-App-ID") != instagramAppID {
						t.Fatalf("missing X-IG-App-ID header on GraphQL request")
					}
					bodyStr := string(req.Body)
					if strings.Contains(bodyStr, "fetch_comment_count") || strings.Contains(bodyStr, "has_threaded_comments") {
						t.Fatalf("expected GraphQL variables to omit comment fields, got body=%q", bodyStr)
					}
					return fetch.Response{
						StatusCode: http.StatusOK,
						Body:       graphqlVideoResp,
						URL:        req.URL,
					}, nil
				}
				t.Fatalf("unexpected request: %s %s", req.Method, req.URL)
				return fetch.Response{}, nil
			},
		},
	)

	reelEnv, err := reelFallbackParser.Parse(context.Background(), "https://www.instagram.com/reel/CTApqC8BGWd/", now)
	if err != nil {
		t.Fatalf("reel fallback Parse failed: %v", err)
	}
	if !hitEmbed || !hitGraphQL {
		t.Fatalf("expected Reel poster-only Embed to fall through to GraphQL: hitEmbed=%v hitGraphQL=%v", hitEmbed, hitGraphQL)
	}
	if err := unified.ValidateEnvelopeAt(unified.PublicView(reelEnv, false, now), now); err != nil {
		t.Fatalf("reel GraphQL fallback failed ValidateEnvelopeAt: %v", err)
	}
	reelItem := unified.Map(unified.Slice(unified.Map(reelEnv["data"])["items"])[0])
	if unified.Str(reelItem["type"]) != "video" || !strings.Contains(unified.Str(unified.Map(reelItem["default"])["url"]), "graphql_reel_720.mp4") {
		t.Fatalf("expected graphql_reel_720.mp4 video default, got %+v", reelItem)
	}

	// 3. LocalBusy on yt-dlp must return RATE_LIMITED immediately without invoking native fetcher
	busyParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{
					Code:       ytengine.CodeRateLimited,
					Message:    "本地解析引擎繁忙，请稍后重试",
					Retryable:  true,
					RetryAfter: 1,
					LocalBusy:  true,
				}
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				t.Fatalf("native fetcher must not be called when yt-dlp returns LocalBusy: %s", req.URL)
				return fetch.Response{}, nil
			},
		},
	)
	busyEnv, err := busyParser.Parse(context.Background(), "https://www.instagram.com/reel/CTApqC8BGWd/", now)
	if err != nil || unified.Str(busyEnv["code"]) != "RATE_LIMITED" {
		t.Fatalf("expected RATE_LIMITED on LocalBusy, got env=%v err=%v", busyEnv, err)
	}
}

func TestInstagramNativeEnvelopeDefaultSelectionEligibilityWithPR38Rules(t *testing.T) {
	const now int64 = 1762300800

	// Case 1: Native video omitting has_audio -> eligible under #38 Instagram default rules
	videoGraphQL, _ := json.Marshal(map[string]any{
		"data": map[string]any{
			"xdt_shortcode_media": map[string]any{
				"__typename":     "XDTGraphVideo",
				"id":             "3100001",
				"shortcode":      "CTApqC8BGWd",
				"is_video":       true,
				"display_url":    "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/cover.jpg",
				"video_url":      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/native_video_unknown_audio.mp4",
				"video_duration": 10.8,
				"dimensions":     map[string]any{"width": 720, "height": 1280},
			},
		},
	})
	videoParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{Code: ytengine.CodeUpstreamBlocked, Message: "login required"}
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					return fetch.Response{StatusCode: http.StatusNotFound}, nil
				}
				return fetch.Response{StatusCode: http.StatusOK, Body: videoGraphQL, URL: req.URL}, nil
			},
		},
	)
	videoEnv, err := videoParser.Parse(context.Background(), "https://www.instagram.com/reel/CTApqC8BGWd/", now)
	if err != nil {
		t.Fatalf("native video Parse failed: %v", err)
	}
	for _, debug := range []bool{false, true} {
		view := unified.PublicView(videoEnv, debug, now)
		if err := unified.ValidateEnvelopeAt(view, now); err != nil {
			t.Fatalf("native video ValidateEnvelopeAt(debug=%v) failed: %v", debug, err)
		}
		item := unified.Map(unified.Slice(unified.Map(view["data"])["items"])[0])
		def := unified.Map(item["default"])
		if def == nil || !strings.Contains(unified.Str(def["url"]), "native_video_unknown_audio.mp4") {
			t.Fatalf("debug=%v: expected native_video_unknown_audio.mp4 as default, got %+v", debug, def)
		}
		variant := unified.Map(unified.Slice(item["variants"])[0])
		if _, hasAudioSet := unified.Map(variant["metadata"])["has_audio"]; hasAudioSet {
			t.Fatalf("debug=%v: native video must omit has_audio, got %+v", debug, variant["metadata"])
		}
	}

	// Case 2: Single photo post via Tier 1 Embed HTML
	singleImageHTML := `<img class="EmbeddedMediaImage" src="https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/single_photo_1080.jpg" />`
	imageParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{Code: ytengine.CodeContentUnavailable, Message: "There is no video in this post"}
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(singleImageHTML), URL: req.URL}, nil
			},
		},
	)
	imageEnv, err := imageParser.Parse(context.Background(), "https://www.instagram.com/p/CsinglePhoto1/", now)
	if err != nil {
		t.Fatalf("single image Parse failed: %v", err)
	}
	for _, debug := range []bool{false, true} {
		view := unified.PublicView(imageEnv, debug, now)
		if err := unified.ValidateEnvelopeAt(view, now); err != nil {
			t.Fatalf("single image ValidateEnvelopeAt(debug=%v) failed: %v", debug, err)
		}
		data := unified.Map(view["data"])
		item := unified.Map(unified.Slice(data["items"])[0])
		if unified.Str(item["type"]) != "image" {
			t.Fatalf("debug=%v: expected item.type=image, got %+v", debug, item["type"])
		}
		def := unified.Map(item["default"])
		if def == nil || !strings.Contains(unified.Str(def["url"]), "single_photo_1080.jpg") {
			t.Fatalf("debug=%v: expected single_photo_1080.jpg default, got %+v", debug, def)
		}
	}

	// Case 3: Mixed image + video carousel album via Tier 2 GraphQL
	mixedCarouselGraphQL, _ := json.Marshal(map[string]any{
		"data": map[string]any{
			"xdt_shortcode_media": map[string]any{
				"__typename":  "XDTGraphSidecar",
				"id":          "3100003",
				"shortcode":   "aye83DjauH",
				"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/album_slide1.jpg",
				"edge_sidecar_to_children": map[string]any{
					"edges": []any{
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "album-img-1",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/album_slide1.jpg",
								"dimensions":  map[string]any{"width": 1080, "height": 1080},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":     "GraphVideo",
								"id":             "album-vid-2",
								"is_video":       true,
								"display_url":    "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/album_slide2_poster.jpg",
								"video_url":      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/album_slide2_video.mp4",
								"video_duration": 8.0,
								"dimensions":     map[string]any{"width": 720, "height": 1280},
							},
						},
					},
				},
			},
		},
	})
	albumParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{Code: ytengine.CodeContentUnavailable, Message: "There is no video in this post"}
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					return fetch.Response{StatusCode: http.StatusNotFound}, nil
				}
				return fetch.Response{StatusCode: http.StatusOK, Body: mixedCarouselGraphQL, URL: req.URL}, nil
			},
		},
	)
	albumEnv, err := albumParser.Parse(context.Background(), "https://www.instagram.com/p/aye83DjauH/", now)
	if err != nil {
		t.Fatalf("mixed carousel Parse failed: %v", err)
	}
	for _, debug := range []bool{false, true} {
		view := unified.PublicView(albumEnv, debug, now)
		if err := unified.ValidateEnvelopeAt(view, now); err != nil {
			t.Fatalf("mixed carousel ValidateEnvelopeAt(debug=%v) failed: %v", debug, err)
		}
		data := unified.Map(view["data"])
		items := unified.Slice(data["items"])
		if len(items) != 2 {
			t.Fatalf("debug=%v: expected 2 items in mixed carousel, got %d", debug, len(items))
		}
		item0 := unified.Map(items[0])
		item1 := unified.Map(items[1])
		if unified.Str(data["default_item_id"]) != unified.Str(item0["id"]) {
			t.Fatalf("debug=%v: expected default_item_id=%s, got %s", debug, unified.Str(item0["id"]), unified.Str(data["default_item_id"]))
		}
		groups := unified.Slice(data["groups"])
		if len(groups) != 1 || unified.Str(unified.Map(groups[0])["kind"]) != "album" {
			t.Fatalf("debug=%v: expected album group, got %+v", debug, groups)
		}
		if !strings.Contains(unified.Str(unified.Map(item0["default"])["url"]), "album_slide1.jpg") {
			t.Fatalf("debug=%v: expected item-1 default to point to album_slide1.jpg, got %+v", debug, item0["default"])
		}
		if !strings.Contains(unified.Str(unified.Map(item1["default"])["url"]), "album_slide2_video.mp4") {
			t.Fatalf("debug=%v: expected item-2 default to point to album_slide2_video.mp4, got %+v", debug, item1["default"])
		}
		vidVar := unified.Map(unified.Slice(item1["variants"])[0])
		if _, hasAudioSet := unified.Map(vidVar["metadata"])["has_audio"]; hasAudioSet {
			t.Fatalf("debug=%v: expected carousel video variant to omit has_audio, got %+v", debug, vidVar["metadata"])
		}
	}
}

func TestParseInstagramGraphQLFailurePathsFallbackToYtDlpError(t *testing.T) {
	const now int64 = 1762300800

	failureCases := []struct {
		name          string
		graphqlStatus int
		graphqlBody   []byte
		ytDlpErr      *ytengine.Error
		wantCode      string
		wantMessage   string
	}{
		{
			name:          "200-with-error-json-falls-back-to-ytdlp-error",
			graphqlStatus: http.StatusOK,
			graphqlBody:   []byte(`{"errors":[{"message":"Unsupported get request. Object with ID does not exist"}],"status":"fail"}`),
			ytDlpErr: &ytengine.Error{
				Code:      ytengine.CodeUpstreamBlocked,
				Message:   "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析",
				Retryable: false,
			},
			wantCode:    "UPSTREAM_BLOCKED",
			wantMessage: "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析",
		},
		{
			name:          "200-with-html-falls-back-to-ytdlp-error",
			graphqlStatus: http.StatusOK,
			graphqlBody:   []byte(`<!DOCTYPE html><html><head><title>Login • Instagram</title></head><body>Please log in</body></html>`),
			ytDlpErr: &ytengine.Error{
				Code:      ytengine.CodeContentUnavailable,
				Message:   "未找到可用的视频或该推文已不可访问",
				Retryable: false,
			},
			wantCode:    "CONTENT_UNAVAILABLE",
			wantMessage: "未找到可用的视频或该推文已不可访问",
		},
		{
			name:          "4xx-status-falls-back-to-ytdlp-error",
			graphqlStatus: http.StatusForbidden,
			graphqlBody:   []byte(`{"message":"CSRF token missing or incorrect","status":"fail"}`),
			ytDlpErr: &ytengine.Error{
				Code:      ytengine.CodeUpstreamBlocked,
				Message:   "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析",
				Retryable: false,
			},
			wantCode:    "UPSTREAM_BLOCKED",
			wantMessage: "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析",
		},
	}

	for _, tc := range failureCases {
		t.Run(tc.name, func(t *testing.T) {
			var hitGraphQL bool
			p := NewWithFetcher(
				&stubExtractor{
					enabled: true,
					extract: func(context.Context, string) (*ytengine.Info, error) {
						return nil, tc.ytDlpErr
					},
				},
				nil,
				fakeFetcher{
					fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
						if strings.HasSuffix(req.URL, "/embed/captioned/") {
							return fetch.Response{
								StatusCode: http.StatusOK,
								Body:       []byte(`<html><body>No media in embed</body></html>`),
								URL:        req.URL,
							}, nil
						}
						if req.URL == "https://www.instagram.com/api/graphql" {
							hitGraphQL = true
							return fetch.Response{
								StatusCode: tc.graphqlStatus,
								Body:       tc.graphqlBody,
								URL:        req.URL,
							}, nil
						}
						return fetch.Response{StatusCode: http.StatusNotFound}, nil
					},
				},
			)

			env, err := p.Parse(context.Background(), "https://www.instagram.com/reel/CTApqC8BGWd/", now)
			if err != nil {
				t.Fatalf("expected Parse not to return raw error, got %v", err)
			}
			if !hitGraphQL {
				t.Fatalf("expected GraphQL tier to be attempted in %s", tc.name)
			}
			if gotCode := unified.Str(env["code"]); gotCode != tc.wantCode {
				t.Fatalf("expected code=%q, got %q (env=%+v)", tc.wantCode, gotCode, env)
			}
			errObj := unified.Map(env["error"])
			if gotMsg := unified.Str(errObj["message"]); gotMsg != tc.wantMessage {
				t.Fatalf("expected error.message=%q, got %q", tc.wantMessage, gotMsg)
			}
		})
	}
}

func TestAllowedPageURLHTTPSOnly(t *testing.T) {
	allowed := []string{
		"https://www.instagram.com/p/CTApqC8BGWd/embed/captioned/",
		"https://www.instagram.com:443/api/graphql",
		"https://instagram.com/p/CTApqC8BGWd/embed/captioned/",
		"https://i.instagram.com/api/v1/media/123/info/",
	}
	for _, raw := range allowed {
		if !AllowedPageURL(raw) {
			t.Fatalf("expected AllowedPageURL(%q) == true", raw)
		}
	}

	rejected := []string{
		"http://www.instagram.com/p/CTApqC8BGWd/embed/captioned/",
		"http://www.instagram.com:80/p/CTApqC8BGWd/embed/captioned/",
		"http://instagram.com/api/graphql",
		"https://www.instagram.com:8443/p/CTApqC8BGWd/embed/captioned/",
		"https://user:pass@www.instagram.com/p/CTApqC8BGWd/embed/captioned/",
		"https://evil.example.com/p/CTApqC8BGWd/embed/captioned/",
	}
	for _, raw := range rejected {
		if AllowedPageURL(raw) {
			t.Fatalf("expected AllowedPageURL(%q) == false", raw)
		}
	}
}

func TestInstagramSingleImageMultiImageMixedCompletionAndLoginBlocked(t *testing.T) {
	const now int64 = 1762300800

	// 1. Single-image post: Embed lacks contextJSON (has srcset), GraphQL supplies full metadata + max-area 1080x1350 over trailing 1080x1080 crop.
	singleEmbedHTML := `<img class="EmbeddedMediaImage" src="https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/s640.jpg" srcset="https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/s640.jpg 640w, https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/s1080.jpg 1080w" />`
	singleGraphQL, _ := json.Marshal(map[string]any{
		"data": map[string]any{
			"xdt_shortcode_media": map[string]any{
				"__typename": "XDTGraphImage",
				"id":         "4100001",
				"shortcode":  "BqvsDleB3lV",
				"dimensions": map[string]any{"width": 1080, "height": 1350},
				"display_resources": []any{
					map[string]any{"src": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/single_640x800.jpg", "config_width": 640, "config_height": 800},
					map[string]any{"src": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/single_1080x1350_orig.jpg", "config_width": 1080, "config_height": 1350},
					map[string]any{"src": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/single_1080x1080_crop.jpg", "config_width": 1080, "config_height": 1080},
				},
				"edge_media_to_caption": map[string]any{
					"edges": []any{
						map[string]any{"node": map[string]any{"text": "Single Photo Portrait"}},
					},
				},
			},
		},
	})
	singleParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{Code: ytengine.CodeContentUnavailable, Message: "There is no video in this post"}
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					return fetch.Response{StatusCode: http.StatusOK, Body: []byte(singleEmbedHTML), URL: req.URL}, nil
				}
				return fetch.Response{StatusCode: http.StatusOK, Body: singleGraphQL, URL: req.URL}, nil
			},
		},
	)
	singleEnv, err := singleParser.Parse(context.Background(), "https://www.instagram.com/p/BqvsDleB3lV/", now)
	if err != nil {
		t.Fatalf("single image Parse failed: %v", err)
	}
	singleView := unified.PublicView(singleEnv, false, now)
	if err := unified.ValidateEnvelopeAt(singleView, now); err != nil {
		t.Fatalf("single image ValidateEnvelopeAt failed: %v", err)
	}
	singleItem := unified.Map(unified.Slice(unified.Map(singleView["data"])["items"])[0])
	if !strings.Contains(unified.Str(unified.Map(singleItem["default"])["url"]), "single_1080x1350_orig.jpg") {
		t.Fatalf("expected uncropped 1080x1350 candidate over trailing 1080x1080 square crop, got %+v", singleItem["default"])
	}
	singleMeta := unified.Map(unified.Map(unified.Slice(singleItem["variants"])[0])["metadata"])
	if singleMeta["width"] != int64(1080) || singleMeta["height"] != int64(1350) {
		t.Fatalf("expected 1080x1350 metadata on single image, got %+v", singleMeta)
	}

	// 2. Pure multi-image carousel fixture (3 photos via image_versions2.candidates max-area selection).
	multiImageGraphQL, _ := json.Marshal(map[string]any{
		"data": map[string]any{
			"xdt_shortcode_media": map[string]any{
				"__typename": "XDTGraphSidecar",
				"id":         "4100002",
				"shortcode":  "DaBUYYOjNgA",
				"edge_sidecar_to_children": map[string]any{
					"edges": []any{
						map[string]any{
							"node": map[string]any{
								"__typename": "GraphImage",
								"id":         "c1",
								"image_versions2": map[string]any{
									"candidates": []any{
										map[string]any{"url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/c1_720.webp", "width": 720, "height": 900},
										map[string]any{"url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/c1_1440x1800.webp", "width": 1440, "height": 1800},
									},
								},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "c2",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/c2_1440x1800.jpg",
								"dimensions":  map[string]any{"width": 1440, "height": 1800},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "c3",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/c3_1440x1800.png",
								"dimensions":  map[string]any{"width": 1440, "height": 1800},
							},
						},
					},
				},
			},
		},
	})
	multiImageParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{Code: ytengine.CodeContentUnavailable, Message: "There is no video in this post"}
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					return fetch.Response{StatusCode: http.StatusNotFound}, nil
				}
				return fetch.Response{StatusCode: http.StatusOK, Body: multiImageGraphQL, URL: req.URL}, nil
			},
		},
	)
	multiEnv, err := multiImageParser.Parse(context.Background(), "https://www.instagram.com/p/DaBUYYOjNgA/", now)
	if err != nil {
		t.Fatalf("multi-image carousel Parse failed: %v", err)
	}
	multiView := unified.PublicView(multiEnv, false, now)
	if err := unified.ValidateEnvelopeAt(multiView, now); err != nil {
		t.Fatalf("multi-image carousel ValidateEnvelopeAt failed: %v", err)
	}
	multiItems := unified.Slice(unified.Map(multiView["data"])["items"])
	if len(multiItems) != 3 || !strings.Contains(unified.Str(unified.Map(unified.Map(multiItems[0])["default"])["url"]), "c1_1440x1800.webp") {
		t.Fatalf("expected 3 full-res carousel images starting with c1_1440x1800.webp, got %+v", multiItems)
	}

	// 3. Mixed carousel where yt-dlp only returns the 1 video item (omitting the 2 image slides):
	// native pipeline completes all 3 slides while preserving yt-dlp's richer video variants on slide 1.
	mixedSidecarCtx := map[string]any{
		"gql_data": map[string]any{
			"shortcode_media": map[string]any{
				"__typename": "GraphSidecar",
				"id":         "4100003",
				"shortcode":  "DIqghhpok2K",
				"edge_sidecar_to_children": map[string]any{
					"edges": []any{
						map[string]any{
							"node": map[string]any{
								"__typename":     "GraphVideo",
								"id":             "vid-slide-1",
								"is_video":       true,
								"display_url":    "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/vid1_poster.jpg",
								"video_url":      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/vid1_native.mp4",
								"video_duration": 12.0,
								"dimensions":     map[string]any{"width": 720, "height": 1280},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "img-slide-2",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/img2_1440.jpg",
								"dimensions":  map[string]any{"width": 1440, "height": 1800},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "img-slide-3",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/img3_1440.jpg",
								"dimensions":  map[string]any{"width": 1440, "height": 1800},
							},
						},
					},
				},
			},
		},
	}
	rawMixedCtx, _ := json.Marshal(mixedSidecarCtx)
	escapedMixedCtx, _ := json.Marshal(string(rawMixedCtx))
	mixedEmbedHTML := `<script>window.__data = {"contextJSON":` + string(escapedMixedCtx) + `};</script>`

	mixedCompletionParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return &ytengine.Info{
					ID:    "DIqghhpok2K",
					Title: "Mixed Post Video Only From YTDLP",
					Formats: []ytengine.Format{
						{
							FormatID: "0",
							URL:      "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/vid1_ytdlp_probed.mp4",
							Ext:      "mp4",
							Protocol: "https",
							Width:    int64Ptr(720),
							Height:   int64Ptr(1280),
							Filesize: int64Ptr(4096000),
						},
					},
				}, nil
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(mixedEmbedHTML), URL: req.URL}, nil
			},
		},
	)
	completedEnv, err := mixedCompletionParser.Parse(context.Background(), "https://www.instagram.com/p/DIqghhpok2K/", now)
	if err != nil {
		t.Fatalf("mixed completion Parse failed: %v", err)
	}
	completedView := unified.PublicView(completedEnv, false, now)
	if err := unified.ValidateEnvelopeAt(completedView, now); err != nil {
		t.Fatalf("mixed completion ValidateEnvelopeAt failed: %v", err)
	}
	completedData := unified.Map(completedView["data"])
	completedItems := unified.Slice(completedData["items"])
	if len(completedItems) != 3 {
		t.Fatalf("expected 3 completed carousel items (1 video + 2 images), got %d", len(completedItems))
	}
	if !strings.Contains(unified.Str(unified.Map(unified.Map(completedItems[0])["default"])["url"]), "vid1_ytdlp_probed.mp4") {
		t.Fatalf("expected slide 1 video to preserve yt-dlp variant URL, got %+v", unified.Map(completedItems[0])["default"])
	}
	if unified.Str(unified.Map(completedItems[1])["type"]) != "image" || unified.Str(unified.Map(completedItems[2])["type"]) != "image" {
		t.Fatalf("expected slides 2 and 3 to be completed image items, got %+v", completedItems)
	}

	// 4. Stories, private long-token posts, and login-gated posts explicitly return "需要登录，暂不支持".
	loginBlockedParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{
					Code:      ytengine.CodeUpstreamUnavailable,
					Message:   "当前平台解析服务暂不可用，请稍后重试",
					Retryable: true,
					Cause:     errors.New("ERROR: [Instagram] CVm3L6qjykFPSee: Instagram sent an empty media response. Check if this post is accessible in your browser without being logged-in."),
				}
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`<html><body>BrokenMedia</body></html>`), URL: req.URL}, nil
				}
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{"data":{"xdt_shortcode_media":null},"status":"ok"}`), URL: req.URL}, nil
			},
		},
	)
	for _, loginURL := range []string{
		"https://www.instagram.com/stories/instagram/1234567890123456789/",
		"https://www.instagram.com/stories/highlights/17900000000000000/",
		"https://www.instagram.com/p/C1234567890abcdef1234567890abcdef1234567/",
		"https://www.instagram.com/p/CVm3L6qjykFPSee/",
	} {
		blockedEnv, err := loginBlockedParser.Parse(context.Background(), loginURL, now)
		if err != nil {
			t.Fatalf("loginBlocked Parse(%q) returned Go error: %v", loginURL, err)
		}
		if err := unified.ValidateEnvelopeAt(blockedEnv, now); err != nil {
			t.Fatalf("loginBlocked ValidateEnvelopeAt(%q) failed: %v", loginURL, err)
		}
		errObj := unified.Map(blockedEnv["error"])
		if unified.Str(blockedEnv["code"]) != "UPSTREAM_BLOCKED" ||
			unified.Str(errObj["message"]) != "需要登录，暂不支持" ||
			errObj["retryable"] == true {
			t.Fatalf("Parse(%q) = %+v, want UPSTREAM_BLOCKED '需要登录，暂不支持' (non-retryable)", loginURL, blockedEnv)
		}
	}
}

func TestParseInstagramPostVideoParallelNativeSupplementTimeoutAndErrorFallback(t *testing.T) {
	const now int64 = 1762300800
	const shortcode = "DIqghhpok2K"
	const postURL = "https://www.instagram.com/p/" + shortcode + "/"

	sampleYTVideo := func() *ytengine.Info {
		return &ytengine.Info{
			ID:        shortcode,
			Title:     "Instagram /p/ Video Post",
			Thumbnail: "https://scontent-nrt1-2.cdninstagram.com/v/t51.2885-15/post_thumb.jpg",
			Formats: []ytengine.Format{
				{
					FormatID: "0",
					URL:      "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/post_video_720.mp4",
					Ext:      "mp4",
					Protocol: "https",
					Width:    int64Ptr(720),
					Height:   int64Ptr(1280),
					Filesize: int64Ptr(4096000),
				},
			},
		}
	}

	// 1. Default native supplement timeout is bounded to 3 seconds (~3s per PR #65 follow-up).
	defaultParser := NewWithFetcher(&stubExtractor{enabled: true}, nil, fakeFetcher{})
	if got := defaultParser.effectiveSupplementTimeout(); got != 3*time.Second {
		t.Fatalf("effectiveSupplementTimeout() = %v, want 3s", got)
	}

	// 2. Embed-First orchestration on /p/: embed runs first, identifies mixed video+image
	// carousel, then upgrades video variants via yt-dlp while keeping native image slides.
	var callOrder []string
	var orderMu sync.Mutex
	recordStep := func(step string) {
		orderMu.Lock()
		callOrder = append(callOrder, step)
		orderMu.Unlock()
	}

	mixedSidecarCtx := map[string]any{
		"gql_data": map[string]any{
			"shortcode_media": map[string]any{
				"__typename": "GraphSidecar",
				"id":         "5100001",
				"shortcode":  shortcode,
				"edge_sidecar_to_children": map[string]any{
					"edges": []any{
						map[string]any{
							"node": map[string]any{
								"__typename":     "GraphVideo",
								"id":             "vid-slide-1",
								"is_video":       true,
								"display_url":    "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/vid1_poster.jpg",
								"video_url":      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/vid1_native.mp4",
								"video_duration": 12.0,
								"dimensions":     map[string]any{"width": 720, "height": 1280},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "img-slide-2",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/img2_1440.jpg",
								"dimensions":  map[string]any{"width": 1440, "height": 1800},
							},
						},
					},
				},
			},
		},
	}
	rawMixedCtx, _ := json.Marshal(mixedSidecarCtx)
	escapedMixedCtx, _ := json.Marshal(string(rawMixedCtx))
	mixedEmbedHTML := `<script>window.__data = {"contextJSON":` + string(escapedMixedCtx) + `};</script>`

	embedFirstParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(ctx context.Context, _ string) (*ytengine.Info, error) {
				recordStep("ytdlp")
				return sampleYTVideo(), nil
			},
		},
		nil,
		fakeFetcher{
			fn: func(reqCtx context.Context, req fetch.Request) (fetch.Response, error) {
				recordStep("embed")
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(mixedEmbedHTML), URL: req.URL}, nil
			},
		},
	)
	embedFirstParser.supplementTimeout = 200 * time.Millisecond

	embedFirstCtx, cancelEmbedFirst := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelEmbedFirst()
	embedFirstEnv, err := embedFirstParser.Parse(embedFirstCtx, postURL, now)
	if err != nil {
		t.Fatalf("embed-first mixed /p/ Parse failed: %v", err)
	}
	if len(callOrder) != 2 || callOrder[0] != "embed" || callOrder[1] != "ytdlp" {
		t.Fatalf("expected Embed-First call order [embed ytdlp], got %v", callOrder)
	}
	embedFirstItems := unified.Slice(unified.Map(unified.PublicView(embedFirstEnv, false, now)["data"])["items"])
	if len(embedFirstItems) != 2 || unified.Str(unified.Map(embedFirstItems[0])["type"]) != "video" || unified.Str(unified.Map(embedFirstItems[1])["type"]) != "image" {
		t.Fatalf("expected [video, image] from Embed-First mixed /p/ carousel, got %+v", embedFirstItems)
	}
	if !strings.Contains(unified.Str(unified.Map(unified.Map(embedFirstItems[0])["default"])["url"]), "post_video_720.mp4") {
		t.Fatalf("expected slide 1 video to keep yt-dlp variant URL, got %+v", embedFirstItems[0])
	}

	// 3. Hung native supplement on a /p/ video post is cancelled at supplementTimeout without
	// entering Tier 2 GraphQL, and returns the yt-dlp video result directly.
	embedCanceled := make(chan struct{})
	var graphqlCalled atomic.Bool
	timeoutParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return sampleYTVideo(), nil
			},
		},
		nil,
		fakeFetcher{
			fn: func(reqCtx context.Context, req fetch.Request) (fetch.Response, error) {
				if req.URL == "https://www.instagram.com/api/graphql" {
					graphqlCalled.Store(true)
					return fetch.Response{StatusCode: http.StatusInternalServerError}, nil
				}
				<-reqCtx.Done()
				close(embedCanceled)
				return fetch.Response{}, reqCtx.Err()
			},
		},
	)
	timeoutParser.supplementTimeout = 80 * time.Millisecond

	start := time.Now()
	videoEnv, err := timeoutParser.Parse(context.Background(), postURL, now)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("timeout fallback Parse returned Go error: %v", err)
	}
	if elapsed >= time.Second {
		t.Fatalf("expected native supplement timeout to cut off promptly (<1s), took %v", elapsed)
	}
	select {
	case <-embedCanceled:
	case <-time.After(time.Second):
		t.Fatal("expected hung native embed request context to be cancelled on supplement timeout")
	}
	if graphqlCalled.Load() {
		t.Fatal("expected Tier 2 GraphQL not to start after native supplement context cancellation")
	}
	videoView := unified.PublicView(videoEnv, false, now)
	if err := unified.ValidateEnvelopeAt(videoView, now); err != nil {
		t.Fatalf("ValidateEnvelopeAt failed on /p/ video fallback envelope: %v", err)
	}
	if unified.Str(videoView["code"]) != "OK" {
		t.Fatalf("expected code=OK video result on native supplement timeout, got %+v", videoView)
	}
	videoItems := unified.Slice(unified.Map(videoView["data"])["items"])
	if len(videoItems) != 1 || !strings.Contains(unified.Str(unified.Map(unified.Map(videoItems[0])["default"])["url"]), "post_video_720.mp4") {
		t.Fatalf("expected yt-dlp post_video_720.mp4 result on supplement timeout, got %+v", videoItems)
	}

	// 4. Native failures (HTTP 500, login-wall HTML/JSON, malformed body) on a /p/
	// video post proceed to yt-dlp and return the video result without failing.
	// (HTTP 429 on embed trips embedCooldown and symmetrically falls through to a
	// healthy yt-dlp bucket while blocking GraphQL fan-out; covered separately in
	// TestInstagramRateLimitRecoveryAndDualBucketCooldown.)
	nativeFailureCases := []struct {
		name    string
		fetchFn func(context.Context, fetch.Request) (fetch.Response, error)
	}{
		{
			name: "http-500-both-tiers",
			fetchFn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusInternalServerError, URL: req.URL}, nil
			},
		},
		{
			name: "login-wall-on-native-when-ytdlp-succeeded",
			fetchFn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`<html>Log in to watch</html>`), URL: req.URL}, nil
				}
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{"data":{"xdt_shortcode_media":null},"status":"ok"}`), URL: req.URL}, nil
			},
		},
		{
			name: "malformed-body",
			fetchFn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{not valid`), URL: req.URL}, nil
			},
		},
	}
	for _, tc := range nativeFailureCases {
		t.Run("post-video-ignores-native-"+tc.name, func(t *testing.T) {
			p := NewWithFetcher(
				&stubExtractor{
					enabled: true,
					extract: func(context.Context, string) (*ytengine.Info, error) {
						return sampleYTVideo(), nil
					},
				},
				nil,
				fakeFetcher{fn: tc.fetchFn},
			)
			env, err := p.Parse(context.Background(), postURL, now)
			if err != nil {
				t.Fatalf("unexpected Go error: %v", err)
			}
			if unified.Str(env["code"]) != "OK" {
				t.Fatalf("expected code=OK video result despite native %s, got %+v", tc.name, env)
			}
		})
	}

	// 5. Slow pure-image /p/ post whose initial bounded embed probe exceeds supplementTimeout
	// still succeeds after yt-dlp returns CONTENT_UNAVAILABLE by retrying embed with full ctx.
	var embedHits atomic.Int32
	pureImageSidecar := map[string]any{
		"gql_data": map[string]any{
			"shortcode_media": map[string]any{
				"__typename": "GraphSidecar",
				"id":         "5100009",
				"shortcode":  "BoHk1haB5tM",
				"edge_sidecar_to_children": map[string]any{
					"edges": []any{
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "slow-img-1",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/slow_img1.jpg",
								"dimensions":  map[string]any{"width": 1080, "height": 1350},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "slow-img-2",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/slow_img2.jpg",
								"dimensions":  map[string]any{"width": 1080, "height": 1350},
							},
						},
					},
				},
			},
		},
	}
	rawPureCtx, _ := json.Marshal(pureImageSidecar)
	escapedPureCtx, _ := json.Marshal(string(rawPureCtx))
	pureEmbedHTML := `<script>window.__data = {"contextJSON":` + string(escapedPureCtx) + `};</script>`

	slowPureImageParser := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				return nil, &ytengine.Error{Code: ytengine.CodeContentUnavailable, Message: "There is no video in this post"}
			},
		},
		nil,
		fakeFetcher{
			fn: func(reqCtx context.Context, req fetch.Request) (fetch.Response, error) {
				attempt := embedHits.Add(1)
				wait := 90 * time.Millisecond
				if attempt > 1 {
					wait = 10 * time.Millisecond
				}
				select {
				case <-time.After(wait):
					return fetch.Response{StatusCode: http.StatusOK, Body: []byte(pureEmbedHTML), URL: req.URL}, nil
				case <-reqCtx.Done():
					return fetch.Response{}, reqCtx.Err()
				}
			},
		},
	)
	slowPureImageParser.supplementTimeout = 30 * time.Millisecond

	slowPureEnv, err := slowPureImageParser.Parse(context.Background(), "https://www.instagram.com/p/BoHk1haB5tM/", now)
	if err != nil || unified.Str(slowPureEnv["code"]) != "OK" {
		t.Fatalf("expected pure-image /p/ post slower than supplementTimeout to succeed, got env=%+v err=%v", slowPureEnv, err)
	}
	if gotHits := embedHits.Load(); gotHits != 2 {
		t.Fatalf("expected initial bounded probe + full-timeout embed retry (2 hits), got %d", gotHits)
	}
	if gotItems := len(unified.Slice(unified.Map(slowPureEnv["data"])["items"])); gotItems != 2 {
		t.Fatalf("expected 2 image items, got %d", gotItems)
	}
}

func TestInstagramEmbedHTMLSingleImageDimensionsFallback(t *testing.T) {
	const now int64 = 1762300800
	sourceURL := "https://www.instagram.com/p/BqvsDleB3lV/"

	cases := []struct {
		name       string
		embedHTML  string
		wantURL    string
		wantWidth  *int64
		wantHeight *int64
	}{
		{
			name: "srcset-1080w-only-populates-width-without-guessing-height",
			embedHTML: `<html><body><img class="EmbeddedMediaImage" alt="Photo by creator" ` +
				`src="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/s640x640/photo_640.jpg" ` +
				`srcset="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/s640x640/photo_640.jpg 640w,https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/s750x750/photo_750.jpg 750w,https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_1080.jpg 1080w" /></body></html>`,
			wantURL:    "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_1080.jpg",
			wantWidth:  int64Ptr(1080),
			wantHeight: nil,
		},
		{
			name: "srcset-1080w-with-mismatched-thumbnail-img-attrs-does-not-copy-thumbnail-height",
			embedHTML: `<html><body><img class="EmbeddedMediaImage" width="640" height="800" ` +
				`src="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/s640x640/photo_640.jpg" ` +
				`srcset="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/s640x640/photo_640.jpg 640w,https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_1080.jpg 1080w" /></body></html>`,
			wantURL:    "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_1080.jpg",
			wantWidth:  int64Ptr(1080),
			wantHeight: nil,
		},
		{
			name: "img-width-and-height-attributes-with-matching-srcset",
			embedHTML: `<html><body><img class="EmbeddedMediaImage" style="max-width:640px;max-height:800px" data-width="320" width="1080" height="1350" ` +
				`src="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_1080.jpg" ` +
				`srcset="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/s640x640/photo_640.jpg 640w,https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_1080.jpg 1080w" /></body></html>`,
			wantURL:    "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_1080.jpg",
			wantWidth:  int64Ptr(1080),
			wantHeight: int64Ptr(1350),
		},
		{
			name: "img-width-and-height-attributes-without-srcset",
			embedHTML: `<html><body><img class='EmbeddedMediaImage' width='1080' height='720' ` +
				`src='https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_landscape.jpg' /></body></html>`,
			wantURL:    "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_landscape.jpg",
			wantWidth:  int64Ptr(1080),
			wantHeight: int64Ptr(720),
		},
		{
			name: "img-width-attribute-only-without-height-or-srcset",
			embedHTML: `<html><body><img class="EmbeddedMediaImage" width="1080" ` +
				`src="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_w_only.jpg" /></body></html>`,
			wantURL:    "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_w_only.jpg",
			wantWidth:  int64Ptr(1080),
			wantHeight: nil,
		},
		{
			name: "neither-srcset-descriptor-nor-width-height-attributes-keeps-dimensions-unset",
			embedHTML: `<html><body><img class="EmbeddedMediaImage" alt="Plain embed" ` +
				`src="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_plain.jpg" /></body></html>`,
			wantURL:    "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/e35/photo_plain.jpg",
			wantWidth:  nil,
			wantHeight: nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := NewWithFetcher(
				&stubExtractor{
					enabled: true,
					extract: func(context.Context, string) (*ytengine.Info, error) {
						return nil, &ytengine.Error{
							Code:    ytengine.CodeContentUnavailable,
							Message: "There is no video in this post",
						}
					},
				},
				nil,
				fakeFetcher{
					fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
						if strings.HasSuffix(req.URL, "/embed/captioned/") {
							return fetch.Response{
								StatusCode: http.StatusOK,
								Body:       []byte(tc.embedHTML),
								URL:        req.URL,
							}, nil
						}
						// Simulate production IP where anonymous GraphQL returns no shortcode_media node (with errors).
						return fetch.Response{
							StatusCode: http.StatusOK,
							Body:       []byte(`{"errors":[{"message":"execution error"}],"status":"ok"}`),
							URL:        req.URL,
						}, nil
					},
				},
			)

			payload, err := p.Parse(context.Background(), sourceURL, now)
			if err != nil {
				t.Fatalf("Parse failed: %v", err)
			}
			for _, debug := range []bool{false, true} {
				view := unified.PublicView(payload, debug, now)
				if err := unified.ValidateEnvelopeAt(view, now); err != nil {
					t.Fatalf("ValidateEnvelopeAt(debug=%v) failed: %v", debug, err)
				}
				items := unified.Slice(unified.Map(view["data"])["items"])
				if len(items) != 1 {
					t.Fatalf("debug=%v: expected 1 image item, got %d", debug, len(items))
				}
				item := unified.Map(items[0])
				if unified.Str(item["type"]) != "image" {
					t.Fatalf("debug=%v: expected item.type=image, got %q", debug, unified.Str(item["type"]))
				}
				def := unified.Map(item["default"])
				if unified.Str(def["url"]) != tc.wantURL {
					t.Fatalf("debug=%v: expected default.url=%q, got %q", debug, tc.wantURL, unified.Str(def["url"]))
				}
				meta := unified.Map(unified.Map(unified.Slice(item["variants"])[0])["metadata"])
				if tc.wantWidth == nil {
					if val, exists := meta["width"]; exists {
						t.Fatalf("debug=%v: expected width to be absent, got %v", debug, val)
					}
				} else if meta["width"] != *tc.wantWidth {
					t.Fatalf("debug=%v: expected width=%d, got %v", debug, *tc.wantWidth, meta["width"])
				}
				if tc.wantHeight == nil {
					if val, exists := meta["height"]; exists {
						t.Fatalf("debug=%v: expected height to be absent, got %v", debug, val)
					}
				} else if meta["height"] != *tc.wantHeight {
					t.Fatalf("debug=%v: expected height=%d, got %v", debug, *tc.wantHeight, meta["height"])
				}
			}
		})
	}
}

type igLockedLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *igLockedLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *igLockedLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestInstagramNativeFetchGoroutinePanicRecoversWithoutHanging(t *testing.T) {
	const (
		now       int64 = 1762300800
		sourceURL       = "https://www.instagram.com/p/aye83DjauH/"
	)

	var logBuf igLockedLogBuffer
	origOut := log.Writer()
	log.SetOutput(&logBuf)
	t.Cleanup(func() { log.SetOutput(origOut) })

	t.Run("YTDLPSucceedsWhileNativeFetchPanics", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					return &ytengine.Info{
						ID:        "aye83DjauH",
						Title:     "Post video",
						Uploader:  "instagram",
						Width:     int64Ptr(720),
						Height:    int64Ptr(1280),
						Thumbnail: "https://scontent-nrt1-2.cdninstagram.com/v/t51.2885-15/thumb.jpg",
						Formats: []ytengine.Format{
							{
								FormatID: "1",
								URL:      "https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/prog720.mp4",
								Ext:      "mp4",
								Protocol: "https",
								Filesize: int64Ptr(1112223),
							},
						},
					}, nil
				},
			},
			nil,
			fakeFetcher{
				fn: func(context.Context, fetch.Request) (fetch.Response, error) {
					panic("ig-native-secret-https://instagram.example/leak?sessionid=igsecret1")
				},
			},
		)

		start := time.Now()
		env, err := p.Parse(ctx, sourceURL, now)
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("Parse returned unexpected error: %v", err)
		}
		if elapsed >= 500*time.Millisecond {
			t.Fatalf("Parse blocked for %v after native fetch panic; expected immediate return", elapsed)
		}
		if unified.Str(env["code"]) != "OK" {
			t.Fatalf("expected OK from yt-dlp when native supplement panics, got %+v", env)
		}
	})

	t.Run("YTDLPFailsAndNativeFetchPanics", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					return nil, &ytengine.Error{
						Code:      ytengine.CodeContentUnavailable,
						Message:   "未找到可用的媒体或该帖子已不可访问",
						Retryable: false,
					}
				},
			},
			nil,
			fakeFetcher{
				fn: func(context.Context, fetch.Request) (fetch.Response, error) {
					panic(errors.New("ig-native-secret-2-token=igsecret2"))
				},
			},
		)

		start := time.Now()
		env, err := p.Parse(ctx, sourceURL, now)
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("Parse returned unexpected error: %v", err)
		}
		if elapsed >= 500*time.Millisecond {
			t.Fatalf("Parse blocked for %v after yt-dlp error + native fetch panic; expected immediate wakeup", elapsed)
		}
		if unified.Str(env["code"]) != "CONTENT_UNAVAILABLE" {
			t.Fatalf("expected CONTENT_UNAVAILABLE fallback error, got %+v", env)
		}
	})

	logged := logBuf.String()
	if strings.Count(logged, "instagram: native fetch panic recovered: panic_type=") != 2 {
		t.Fatalf("expected 2 sanitized native fetch panic logs, got %q", logged)
	}
	for _, forbidden := range []string{"ig-native-secret", "igsecret1", "igsecret2", "instagram.example"} {
		if strings.Contains(logged, forbidden) {
			t.Fatalf("panic recovery log leaked sensitive value %q: %q", forbidden, logged)
		}
	}
}

func TestInstagrAmShortlinkRewriteAndRejectionBoundaries(t *testing.T) {
	const now int64 = 1762300800

	validShortlinks := []struct {
		raw       string
		wantID    string
		wantCanon string
	}{
		{
			raw:       "https://instagr.am/p/aye83DjauH/",
			wantID:    "aye83DjauH",
			wantCanon: "https://www.instagram.com/p/aye83DjauH/",
		},
		{
			raw:       "http://instagr.am:80/p/aye83DjauH",
			wantID:    "aye83DjauH",
			wantCanon: "https://www.instagram.com/p/aye83DjauH/",
		},
		{
			raw:       "https://www.instagr.am:443/reel/CTApqC8BGWd/?igsh=abc#1",
			wantID:    "CTApqC8BGWd",
			wantCanon: "https://www.instagram.com/reel/CTApqC8BGWd/",
		},
		{
			raw:       "https://INSTAGR.AM/reels/CTApqC8BGWd",
			wantID:    "CTApqC8BGWd",
			wantCanon: "https://www.instagram.com/reel/CTApqC8BGWd/",
		},
		{
			raw:       "https://www.instagr.am/tv/aye83DjauH/",
			wantID:    "aye83DjauH",
			wantCanon: "https://www.instagram.com/tv/aye83DjauH/",
		},
	}

	for _, tc := range validShortlinks {
		id, canon, ok := ExtractPostTarget(tc.raw)
		if !ok || id != tc.wantID || canon != tc.wantCanon {
			t.Fatalf("ExtractPostTarget(%q) = (%q, %q, %v), want (%q, %q, true)",
				tc.raw, id, canon, ok, tc.wantID, tc.wantCanon)
		}
		if AllowedTargetURL(tc.raw) {
			t.Fatalf("AllowedTargetURL(%q) = true, want false (must allow www.instagram.com only)", tc.raw)
		}
		if !AllowedTargetURL(canon) {
			t.Fatalf("AllowedTargetURL(%q) = false, want true", canon)
		}
	}

	if AllowedOutboundHost("instagr.am") || AllowedOutboundHost("www.instagr.am") {
		t.Fatal("AllowedOutboundHost must not allow instagr.am")
	}
	if AllowedPageURL("https://instagr.am/p/aye83DjauH/embed/captioned/") ||
		AllowedPageURL("https://www.instagr.am/p/aye83DjauH/embed/captioned/") {
		t.Fatal("AllowedPageURL must not allow instagr.am")
	}

	// Verify Parse locally rewrites instagr.am to canonical www.instagram.com with zero extra network hops.
	var extractCalls, fetchCalls atomic.Int32
	var gotCanonURL string
	p := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(_ context.Context, rawURL string) (*ytengine.Info, error) {
				extractCalls.Add(1)
				gotCanonURL = rawURL
				return &ytengine.Info{
					ID:        "CTApqC8BGWd",
					Title:     "Reel via instagr.am",
					Uploader:  "instagram",
					Thumbnail: "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/thumb.jpg",
					Formats: []ytengine.Format{
						{
							FormatID: "0",
							URL:      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/reel720.mp4",
							Ext:      "mp4",
							Protocol: "https",
							Width:    int64Ptr(720),
							Height:   int64Ptr(1280),
							Filesize: int64Ptr(2048000),
						},
					},
				}, nil
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				fetchCalls.Add(1)
				t.Fatalf("unexpected outbound HTTP fetch on Reel shortlink: %s", req.URL)
				return fetch.Response{}, nil
			},
		},
	)

	env, err := p.Parse(context.Background(), "https://www.instagr.am/reels/CTApqC8BGWd?igsh=xyz", now)
	if err != nil {
		t.Fatalf("Parse(instagr.am) returned Go error: %v", err)
	}
	if extractCalls.Load() != 1 || fetchCalls.Load() != 0 {
		t.Fatalf("expected 1 ytengine call and 0 HTTP fetches, got extract=%d fetch=%d", extractCalls.Load(), fetchCalls.Load())
	}
	if gotCanonURL != "https://www.instagram.com/reel/CTApqC8BGWd/" {
		t.Fatalf("ytengine received %q, want canonical www.instagram.com URL", gotCanonURL)
	}
	pub := unified.PublicView(env, false, now)
	if err := unified.ValidateEnvelopeAt(pub, now); err != nil {
		t.Fatalf("ValidateEnvelopeAt failed: %v", err)
	}
	if unified.Str(pub["code"]) != "OK" {
		t.Fatalf("expected OK envelope, got %+v", pub)
	}

	// Rejected instagr.am inputs: subdomains, /<username>/p/<id>, /stories/, extra segments,
	// non-standard ports, userinfo, unsafe chars, and >2048B inputs must all fail with 0 calls.
	extractCalls.Store(0)
	rejectedShortlinks := []string{
		"https://foo.instagr.am/p/aye83DjauH/",
		"https://m.instagr.am/p/aye83DjauH/",
		"https://sub.www.instagr.am/p/aye83DjauH/",
		"https://instagr.am./p/aye83DjauH/",
		"https://instagr.am/someuser/p/aye83DjauH/",
		"https://www.instagr.am/someuser/reel/CTApqC8BGWd/",
		"https://instagr.am/p/aye83DjauH/extra",
		"https://instagr.am/aye83DjauH",
		"https://instagr.am/",
		"https://instagr.am/stories/instagram/1234567890123456789/",
		"https://www.instagr.am/stories/highlights/17900000000000000/",
		"https://instagr.am:8443/p/aye83DjauH/",
		"https://instagr.am:80/p/aye83DjauH/",
		"http://instagr.am:443/p/aye83DjauH/",
		"https://user:pass@instagr.am/p/aye83DjauH/",
		"https://instagr.am/p/aye83\\DjauH/",
		"https://instagr.am/p/aye83DjauH/?" + strings.Repeat("a", 2030),
	}
	for _, bad := range rejectedShortlinks {
		if _, _, ok := ExtractPostTarget(bad); ok {
			t.Fatalf("ExtractPostTarget(%q) unexpectedly succeeded", bad)
		}
		badEnv, err := p.Parse(context.Background(), bad, now)
		if err != nil {
			t.Fatalf("Parse(%q) returned Go error: %v", bad, err)
		}
		if unified.Str(badEnv["code"]) != "INVALID_INPUT" {
			t.Fatalf("Parse(%q) code = %q, want INVALID_INPUT (%+v)", bad, unified.Str(badEnv["code"]), badEnv)
		}
	}
	if extractCalls.Load() != 0 || fetchCalls.Load() != 0 {
		t.Fatalf("rejected instagr.am inputs triggered outbound work: extract=%d fetch=%d", extractCalls.Load(), fetchCalls.Load())
	}
}

func TestParseInstagramLocalBusyFallsBackToAlreadyLaunchedNative(t *testing.T) {
	const now int64 = 1762300800

	busyErr := &ytengine.Error{
		Code:       ytengine.CodeRateLimited,
		Message:    "解析队列繁忙，请稍后重试",
		Retryable:  true,
		LocalBusy:  true,
		RetryAfter: 5,
	}

	embedPhotoHTML := `<!doctype html><html><body><img class="EmbeddedMediaImage" src="https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/native_busy_fallback.jpg" width="1080" height="1350" /><a class="UsernameText">doki_creator</a></body></html>`

	t.Run("post_local_busy_rescued_by_parallel_native_fetch", func(t *testing.T) {
		var nativeCalls atomic.Int32
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(ctx context.Context, rawURL string) (*ytengine.Info, error) {
					return nil, busyErr
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					nativeCalls.Add(1)
					if strings.Contains(req.URL, "/embed/captioned/") {
						return fetch.Response{StatusCode: 200, URL: req.URL, Body: []byte(embedPhotoHTML)}, nil
					}
					return fetch.Response{StatusCode: 404, URL: req.URL}, nil
				},
			},
		)
		env, err := p.Parse(context.Background(), "https://www.instagram.com/p/BusyRescue1/", now)
		if err != nil {
			t.Fatalf("Parse returned Go error: %v", err)
		}
		pub := unified.PublicView(env, false, now)
		if unified.Str(pub["code"]) != "OK" {
			t.Fatalf("expected /p/ LocalBusy to succeed via already-launched nativeCh, got %+v", pub)
		}
		if err := unified.ValidateEnvelopeAt(pub, now); err != nil {
			t.Fatalf("ValidateEnvelopeAt failed: %v", err)
		}
		if nativeCalls.Load() < 1 {
			t.Fatalf("expected nativeCh to complete, got %d calls", nativeCalls.Load())
		}
	})

	t.Run("post_local_busy_with_native_login_required_preserves_retryable_busy", func(t *testing.T) {
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(ctx context.Context, rawURL string) (*ytengine.Info, error) {
					return nil, busyErr
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					// Simulate anonymous login wall across native tiers
					return fetch.Response{
						StatusCode: 200,
						URL:        "https://www.instagram.com/accounts/login/",
						Body:       []byte(`{"require_login":true}`),
					}, nil
				},
			},
		)
		env, err := p.Parse(context.Background(), "https://www.instagram.com/p/BusyLogin2/", now)
		if err != nil {
			t.Fatalf("Parse returned Go error: %v", err)
		}
		errObj := unified.Map(env["error"])
		if unified.Str(env["code"]) != "RATE_LIMITED" || errObj["retryable"] != true {
			t.Fatalf("LocalBusy + native login wall must preserve retryable RATE_LIMITED (not non-retryable UPSTREAM_BLOCKED), got %+v", env)
		}
		if ra, ok := unified.PHPInt(errObj["retry_after_seconds"]); !ok || ra != 5 {
			t.Fatalf("expected retry_after_seconds=5, got %+v", errObj)
		}
	})

	t.Run("reel_local_busy_returns_immediately_without_native_fetch", func(t *testing.T) {
		var nativeCalls atomic.Int32
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(ctx context.Context, rawURL string) (*ytengine.Info, error) {
					return nil, busyErr
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					nativeCalls.Add(1)
					return fetch.Response{StatusCode: 200, URL: req.URL, Body: []byte(embedPhotoHTML)}, nil
				},
			},
		)
		env, err := p.Parse(context.Background(), "https://www.instagram.com/reel/BusyReel3/", now)
		if err != nil {
			t.Fatalf("Parse returned Go error: %v", err)
		}
		errObj := unified.Map(env["error"])
		if unified.Str(env["code"]) != "RATE_LIMITED" || errObj["retryable"] != true {
			t.Fatalf("expected Reel LocalBusy to return retryable RATE_LIMITED, got %+v", env)
		}
		if nativeCalls.Load() != 0 {
			t.Fatalf("expected 0 native fetches on Reel LocalBusy, got %d", nativeCalls.Load())
		}
	})
}

func TestParseInstagramStage1SidebandIsolationAndDRMFallback(t *testing.T) {
	const now int64 = 1762300800
	drmInfo := &ytengine.Info{
		ID:    "DRMPost1",
		Title: "DRM Protected Reel",
		Formats: []ytengine.Format{
			{
				FormatID: "drm-1",
				URL:      "https://scontent.cdninstagram.com/v/drm-only.mp4",
				Ext:      "mp4",
				VCodec:   "avc1.64001f",
				ACodec:   "mp4a.40.2",
				HasDRM:   ytengine.DRMConfirmed,
			},
		},
	}
	noMediaInfo := &ytengine.Info{
		ID:      "NoMediaPost2",
		Title:   "Carousel without yt-dlp formats",
		Formats: nil,
	}
	failNativeFetcher := fakeFetcher{
		fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{
				StatusCode: http.StatusInternalServerError,
				URL:        req.URL,
				Body:       []byte("upstream 500"),
			}, nil
		},
	}

	t.Run("confirmed_drm_adapt_with_native_failure_preserves_drm_and_content_boundary", func(t *testing.T) {
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					return drmInfo, nil
				},
			},
			nil,
			failNativeFetcher,
		)
		ctx, reason := unified.WithFailureReasonTracker(context.Background())
		env, err := p.Parse(ctx, "https://www.instagram.com/reel/DRMPost1/", now)
		if err != nil {
			t.Fatalf("Parse error: %v", err)
		}
		if got := unified.Str(env["code"]); got != "UPSTREAM_BLOCKED" {
			t.Fatalf("expected confirmed DRM UPSTREAM_BLOCKED (not dropped to UPSTREAM_UNAVAILABLE), got %q (%+v)", got, env)
		}
		if got := reason(); got != unified.FailureReasonContentBoundary {
			t.Fatalf("expected FailureReasonContentBoundary for DRM response, got %v", got)
		}
	})

	t.Run("confirmed_drm_adapt_with_native_success_keeps_parent_sideband_clean", func(t *testing.T) {
		embedHTML := `<!DOCTYPE html><html><body><img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/v/t51.2885-15/drm-fallback-photo.jpg" alt="photo"/></body></html>`
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					return drmInfo, nil
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					return fetch.Response{StatusCode: http.StatusOK, URL: req.URL, Body: []byte(embedHTML)}, nil
				},
			},
		)
		ctx, reason := unified.WithFailureReasonTracker(context.Background())
		env, err := p.Parse(ctx, "https://www.instagram.com/p/DRMPost1/", now)
		if err != nil {
			t.Fatalf("Parse error: %v", err)
		}
		if got := unified.Str(env["code"]); got != "OK" {
			t.Fatalf("expected native fallback OK, got %q (%+v)", got, env)
		}
		if got := reason(); got != unified.FailureReasonNone {
			t.Fatalf("Stage 1 DRM sideband leaked onto parent ctx after native success: got %v", got)
		}
	})

	t.Run("no_media_adapt_with_native_failure_returns_upstream_unavailable_without_sideband_pollution", func(t *testing.T) {
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					return noMediaInfo, nil
				},
			},
			nil,
			failNativeFetcher,
		)
		ctx, reason := unified.WithFailureReasonTracker(context.Background())
		env, err := p.Parse(ctx, "https://www.instagram.com/reel/NoMediaPost2/", now)
		if err != nil {
			t.Fatalf("Parse error: %v", err)
		}
		if got := unified.Str(env["code"]); got != "UPSTREAM_UNAVAILABLE" {
			t.Fatalf("expected UPSTREAM_UNAVAILABLE when native fallback fails on NO_MEDIA, got %q (%+v)", got, env)
		}
		if got := reason(); got != unified.FailureReasonNone {
			t.Fatalf("expected FailureReasonNone on UPSTREAM_UNAVAILABLE fallback, got %v", got)
		}
	})
}

func TestInstagramEmbedCaptionedFetchMetadataHeaders(t *testing.T) {
	const now int64 = 1762300800
	photoCtx := map[string]any{
		"gql_data": map[string]any{
			"shortcode_media": map[string]any{
				"__typename":  "GraphImage",
				"id":          "7100001",
				"shortcode":   "HeaderCheck1",
				"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/header_ok.jpg",
				"dimensions":  map[string]any{"width": 1080, "height": 1350},
			},
		},
	}
	rawCtx, _ := json.Marshal(photoCtx)
	escapedCtx, _ := json.Marshal(string(rawCtx))
	embedHTML := `<script>window.__data = {"contextJSON":` + string(escapedCtx) + `};</script>`

	var gotHeader http.Header
	p := NewWithFetcher(nil, nil, fakeFetcher{
		fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
			if strings.HasSuffix(req.URL, "/embed/captioned/") {
				gotHeader = req.Header.Clone()
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(embedHTML), URL: req.URL}, nil
			}
			return fetch.Response{StatusCode: http.StatusNotFound, URL: req.URL}, nil
		},
	})
	env, err := p.Parse(context.Background(), "https://www.instagram.com/p/HeaderCheck1/", now)
	if err != nil || unified.Str(env["code"]) != "OK" {
		t.Fatalf("Parse failed: env=%+v err=%v", env, err)
	}
	if gotHeader.Get("User-Agent") != instagramEmbedUA {
		t.Fatalf("User-Agent = %q, want %q", gotHeader.Get("User-Agent"), instagramEmbedUA)
	}
	if gotHeader.Get("Sec-Fetch-Dest") != "iframe" {
		t.Fatalf("Sec-Fetch-Dest = %q, want iframe", gotHeader.Get("Sec-Fetch-Dest"))
	}
	if gotHeader.Get("Sec-Fetch-Mode") != "navigate" {
		t.Fatalf("Sec-Fetch-Mode = %q, want navigate", gotHeader.Get("Sec-Fetch-Mode"))
	}
	if gotHeader.Get("Sec-Fetch-Site") != "cross-site" {
		t.Fatalf("Sec-Fetch-Site = %q, want cross-site", gotHeader.Get("Sec-Fetch-Site"))
	}
	if gotHeader.Get("Referer") != "" {
		t.Fatalf("Referer = %q, want empty (avoid contradicting Sec-Fetch-Site: cross-site)", gotHeader.Get("Referer"))
	}
}

func TestInstagramEmbedFirstPurePhotoZeroFanout(t *testing.T) {
	const now int64 = 1762300800
	photoSidecar := map[string]any{
		"gql_data": map[string]any{
			"shortcode_media": map[string]any{
				"__typename": "GraphSidecar",
				"id":         "7200001",
				"shortcode":  "DaBUYYOjNgA",
				"edge_sidecar_to_children": map[string]any{
					"edges": []any{
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "p1",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/p1.jpg",
								"dimensions":  map[string]any{"width": 1440, "height": 1800},
							},
						},
						map[string]any{
							"node": map[string]any{
								"__typename":  "GraphImage",
								"id":          "p2",
								"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/p2.jpg",
								"dimensions":  map[string]any{"width": 1440, "height": 1800},
							},
						},
					},
				},
			},
		},
	}
	rawCtx, _ := json.Marshal(photoSidecar)
	escapedCtx, _ := json.Marshal(string(rawCtx))
	embedHTML := `<script>window.__data = {"contextJSON":` + string(escapedCtx) + `};</script>`

	var embedHits, ytHits, gqlHits atomic.Int32
	p := NewWithFetcher(
		&stubExtractor{
			enabled: true,
			extract: func(context.Context, string) (*ytengine.Info, error) {
				ytHits.Add(1)
				return nil, errors.New("yt-dlp should not be invoked for pure photo /p/ post")
			},
		},
		nil,
		fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					embedHits.Add(1)
					return fetch.Response{StatusCode: http.StatusOK, Body: []byte(embedHTML), URL: req.URL}, nil
				}
				gqlHits.Add(1)
				return fetch.Response{StatusCode: http.StatusTooManyRequests, URL: req.URL}, nil
			},
		},
	)

	env, err := p.Parse(context.Background(), "https://www.instagram.com/p/DaBUYYOjNgA/", now)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	pub := unified.PublicView(env, false, now)
	if err := unified.ValidateEnvelopeAt(pub, now); err != nil {
		t.Fatalf("ValidateEnvelopeAt failed: %v", err)
	}
	if unified.Str(pub["code"]) != "OK" {
		t.Fatalf("expected OK, got %+v", pub)
	}
	if embedHits.Load() != 1 || ytHits.Load() != 0 || gqlHits.Load() != 0 {
		t.Fatalf("expected 1 embed / 0 yt-dlp / 0 graphql, got embed=%d yt=%d gql=%d",
			embedHits.Load(), ytHits.Load(), gqlHits.Load())
	}
}

func TestInstagramRateLimitRecoveryAndDualBucketCooldown(t *testing.T) {
	const now int64 = 1762300800

	makeVideoEmbedHTML := func(shortcode, videoFile string) string {
		ctxObj := map[string]any{
			"gql_data": map[string]any{
				"shortcode_media": map[string]any{
					"__typename":     "GraphVideo",
					"id":             "vid-" + shortcode,
					"shortcode":      shortcode,
					"is_video":       true,
					"display_url":    "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/cover.jpg",
					"video_url":      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/" + videoFile,
					"video_duration": 10.7,
					"dimensions":     map[string]any{"width": 720, "height": 1280},
				},
			},
		}
		raw, _ := json.Marshal(ctxObj)
		escaped, _ := json.Marshal(string(raw))
		return `<script>window.__data = {"contextJSON":` + string(escaped) + `};</script>`
	}

	t.Run("post_video_ytdlp_429_rescued_by_embed_and_trips_api_cooldown", func(t *testing.T) {
		clock := time.Unix(now, 0)
		var ytHits, embedHits, gqlHits atomic.Int32
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					ytHits.Add(1)
					return nil, &ytengine.Error{
						Code:       ytengine.CodeRateLimited,
						Message:    "upstream 429",
						Retryable:  true,
						RetryAfter: 45,
					}
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					if strings.HasSuffix(req.URL, "/embed/captioned/") {
						embedHits.Add(1)
						return fetch.Response{StatusCode: http.StatusOK, Body: []byte(makeVideoEmbedHTML("PostVid1", "embed_post1.mp4")), URL: req.URL}, nil
					}
					gqlHits.Add(1)
					return fetch.Response{StatusCode: http.StatusTooManyRequests, URL: req.URL}, nil
				},
			},
		)
		p.nowFn = func() time.Time { return clock }

		// Call 1: Embed succeeds, yt-dlp returns upstream 429 -> rescues 200 OK via embed, trips 45s apiCooldown, 0 GraphQL.
		env1, err := p.Parse(context.Background(), "https://www.instagram.com/p/PostVid1/", now)
		if err != nil || unified.Str(env1["code"]) != "OK" {
			t.Fatalf("call 1 expected OK rescue via embed, got env=%+v err=%v", env1, err)
		}
		if ytHits.Load() != 1 || embedHits.Load() != 1 || gqlHits.Load() != 0 {
			t.Fatalf("call 1 counts yt=%d embed=%d gql=%d, want 1/1/0", ytHits.Load(), embedHits.Load(), gqlHits.Load())
		}

		// Call 2 (10s later, inside 45s apiCooldown): skips yt-dlp completely, serves directly from embed!
		clock = clock.Add(10 * time.Second)
		env2, err := p.Parse(context.Background(), "https://www.instagram.com/p/PostVid2/", now+10)
		if err != nil || unified.Str(env2["code"]) != "OK" {
			t.Fatalf("call 2 expected OK from embed during apiCooldown, got env=%+v err=%v", env2, err)
		}
		if ytHits.Load() != 1 || embedHits.Load() != 2 || gqlHits.Load() != 0 {
			t.Fatalf("call 2 should skip yt-dlp during apiCooldown: yt=%d embed=%d gql=%d", ytHits.Load(), embedHits.Load(), gqlHits.Load())
		}

		// Call 3 (after 45s cooldown expires): resumes yt-dlp attempt.
		clock = clock.Add(36 * time.Second)
		env3, err := p.Parse(context.Background(), "https://www.instagram.com/p/PostVid3/", now+46)
		if err != nil || unified.Str(env3["code"]) != "OK" {
			t.Fatalf("call 3 expected OK rescue after cooldown expiry, got env=%+v err=%v", env3, err)
		}
		if ytHits.Load() != 2 || gqlHits.Load() != 0 {
			t.Fatalf("call 3 expected yt-dlp to resume (yt=2, gql=0), got yt=%d gql=%d", ytHits.Load(), gqlHits.Load())
		}
	})

	t.Run("reel_ytdlp_429_recovers_via_embed_without_graphql_fanout", func(t *testing.T) {
		clock := time.Unix(now, 0)
		var ytHits, embedHits, gqlHits atomic.Int32
		returnPosterOnly := false
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					ytHits.Add(1)
					return nil, &ytengine.Error{
						Code:      ytengine.CodeRateLimited,
						Message:   "upstream 429",
						Retryable: true,
					}
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					if strings.HasSuffix(req.URL, "/embed/captioned/") {
						embedHits.Add(1)
						if returnPosterOnly {
							return fetch.Response{
								StatusCode: http.StatusOK,
								Body:       []byte(`<img class="EmbeddedMediaImage" src="https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/poster.jpg" />`),
								URL:        req.URL,
							}, nil
						}
						return fetch.Response{StatusCode: http.StatusOK, Body: []byte(makeVideoEmbedHTML("CTApqC8BGWd", "reel_embed_720.mp4")), URL: req.URL}, nil
					}
					gqlHits.Add(1)
					return fetch.Response{StatusCode: http.StatusTooManyRequests, URL: req.URL}, nil
				},
			},
		)
		p.nowFn = func() time.Time { return clock }

		// Call 1: Reel yt-dlp hits 429 -> trips 60s apiCooldown -> skips GraphQL -> recovers via embed!
		env1, err := p.Parse(context.Background(), "https://www.instagram.com/reel/CTApqC8BGWd/", now)
		if err != nil {
			t.Fatalf("call 1 error: %v", err)
		}
		pub1 := unified.PublicView(env1, false, now)
		if err := unified.ValidateEnvelopeAt(pub1, now); err != nil {
			t.Fatalf("call 1 ValidateEnvelopeAt failed: %v", err)
		}
		if unified.Str(pub1["code"]) != "OK" {
			t.Fatalf("call 1 expected Reel recovery via embed, got %+v", pub1)
		}
		if ytHits.Load() != 1 || embedHits.Load() != 1 || gqlHits.Load() != 0 {
			t.Fatalf("call 1 counts yt=%d embed=%d gql=%d, want 1/1/0", ytHits.Load(), embedHits.Load(), gqlHits.Load())
		}

		// Call 2 (5s later): skips yt-dlp and GraphQL, serves directly via embed!
		clock = clock.Add(5 * time.Second)
		env2, err := p.Parse(context.Background(), "https://www.instagram.com/reel/CTApqC8BGWd/", now+5)
		if err != nil || unified.Str(env2["code"]) != "OK" {
			t.Fatalf("call 2 expected OK via embed during apiCooldown, got env=%+v err=%v", env2, err)
		}
		if ytHits.Load() != 1 || embedHits.Load() != 2 || gqlHits.Load() != 0 {
			t.Fatalf("call 2 counts yt=%d embed=%d gql=%d, want 1/2/0", ytHits.Load(), embedHits.Load(), gqlHits.Load())
		}

		// Call 3 (poster-only embed during apiCooldown): skips GraphQL and returns honest retryable RATE_LIMITED!
		returnPosterOnly = true
		clock = clock.Add(5 * time.Second)
		env3, err := p.Parse(context.Background(), "https://www.instagram.com/reel/PosterOnlyReel/", now+10)
		if err != nil {
			t.Fatalf("call 3 error: %v", err)
		}
		if unified.Str(env3["code"]) != "RATE_LIMITED" {
			t.Fatalf("call 3 expected RATE_LIMITED when embed lacks video during apiCooldown, got %+v", env3)
		}
		errObj3 := unified.Map(env3["error"])
		if ra, ok := unified.PHPInt(errObj3["retry_after_seconds"]); !ok || ra != 50 {
			t.Fatalf("call 3 expected retry_after_seconds=50, got %+v", errObj3)
		}
		if gqlHits.Load() != 0 {
			t.Fatalf("call 3 must not hit GraphQL during apiCooldown, got gql=%d", gqlHits.Load())
		}
	})

	t.Run("embed_http_429_short_circuits_and_dual_cooldown_avoids_all_outbound_calls", func(t *testing.T) {
		clock := time.Unix(now, 0)
		var ytHits, embedHits, gqlHits atomic.Int32
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					ytHits.Add(1)
					return nil, &ytengine.Error{Code: ytengine.CodeRateLimited, Message: "429", Retryable: true, RetryAfter: 60}
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					if strings.HasSuffix(req.URL, "/embed/captioned/") {
						embedHits.Add(1)
						hdr := make(http.Header)
						hdr.Set("Retry-After", "25")
						return fetch.Response{StatusCode: http.StatusTooManyRequests, Header: hdr, URL: req.URL}, nil
					}
					gqlHits.Add(1)
					return fetch.Response{StatusCode: http.StatusOK, URL: req.URL}, nil
				},
			},
		)
		p.nowFn = func() time.Time { return clock }

		// Call 1 (/p/): embed HTTP 429 (25s) falls through to healthy yt-dlp, which also hits 429 (60s) ->
		// trips BOTH embedCooldown (25s) and apiCooldown (60s), 0 GraphQL, returns earliest recovery (25s)!
		env1, err := p.Parse(context.Background(), "https://www.instagram.com/p/Embed429Post/", now)
		if err != nil {
			t.Fatalf("call 1 error: %v", err)
		}
		if unified.Str(env1["code"]) != "RATE_LIMITED" {
			t.Fatalf("expected RATE_LIMITED on dual embed+yt-dlp 429, got %+v", env1)
		}
		if ra, ok := unified.PHPInt(unified.Map(env1["error"])["retry_after_seconds"]); !ok || ra != 25 {
			t.Fatalf("expected retry_after_seconds=25 (min of 25s embed and 60s api cooldown), got %+v", env1["error"])
		}
		if embedHits.Load() != 1 || ytHits.Load() != 1 || gqlHits.Load() != 0 {
			t.Fatalf("dual 429 must probe each bucket once with 0 GraphQL: embed=%d yt=%d gql=%d", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}

		// Call 2 (/reel/, 5s later): BOTH embedCooldown (20s left) and apiCooldown (55s left) active -> ZERO outbound calls!
		clock = clock.Add(5 * time.Second)
		env2, err := p.Parse(context.Background(), "https://www.instagram.com/reel/Both429Reel/", now+5)
		if err != nil || unified.Str(env2["code"]) != "RATE_LIMITED" {
			t.Fatalf("call 2 expected RATE_LIMITED, got env=%+v err=%v", env2, err)
		}
		if ra, ok := unified.PHPInt(unified.Map(env2["error"])["retry_after_seconds"]); !ok || ra != 20 {
			t.Fatalf("call 2 expected min remaining cooldown 20s, got %+v", env2["error"])
		}
		if embedHits.Load() != 1 || ytHits.Load() != 1 || gqlHits.Load() != 0 {
			t.Fatalf("call 2 must make 0 outbound calls during dual cooldown: embed=%d yt=%d gql=%d", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}

		// Call 3 (/p/, still inside dual cooldown): ALSO makes ZERO outbound calls!
		env3, err := p.Parse(context.Background(), "https://www.instagram.com/p/ZeroHitPost/", now+5)
		if err != nil || unified.Str(env3["code"]) != "RATE_LIMITED" {
			t.Fatalf("call 3 expected RATE_LIMITED, got env=%+v err=%v", env3, err)
		}
		if ra, ok := unified.PHPInt(unified.Map(env3["error"])["retry_after_seconds"]); !ok || ra != 20 {
			t.Fatalf("call 3 expected min remaining cooldown 20s, got %+v", env3["error"])
		}
		if embedHits.Load() != 1 || ytHits.Load() != 1 || gqlHits.Load() != 0 {
			t.Fatalf("call 3 must make 0 outbound calls during dual cooldown: embed=%d yt=%d gql=%d", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}
	})

	t.Run("p_embed_429_symmetrically_recovers_video_via_healthy_ytdlp_on_first_call_with_zero_graphql", func(t *testing.T) {
		clock := time.Unix(now, 0)
		var embedHits, ytHits, gqlHits atomic.Int32
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					ytHits.Add(1)
					return &ytengine.Info{
						ID:        "FirstCallVid1",
						Title:     "First-Call /p/ Video Rescued",
						Thumbnail: "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/first_vid_thumb.jpg",
						Formats: []ytengine.Format{{
							FormatID: "0",
							URL:      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/first_vid.mp4",
							Ext:      "mp4",
							Protocol: "https",
							Width:    int64Ptr(720),
							Height:   int64Ptr(1280),
						}},
					}, nil
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					if strings.HasSuffix(req.URL, "/embed/captioned/") {
						embedHits.Add(1)
						hdr := make(http.Header)
						hdr.Set("Retry-After", "25")
						return fetch.Response{StatusCode: http.StatusTooManyRequests, Header: hdr, URL: req.URL}, nil
					}
					gqlHits.Add(1)
					return fetch.Response{StatusCode: http.StatusOK, URL: req.URL}, nil
				},
			},
		)
		p.nowFn = func() time.Time { return clock }

		// Call 1 (/p/ video): embed hits 429 -> trips 25s embedCooldown, skips GraphQL, and immediately recovers 200 OK via healthy yt-dlp!
		env1, err := p.Parse(context.Background(), "https://www.instagram.com/p/FirstCallVid1/", now)
		if err != nil || unified.Str(env1["code"]) != "OK" {
			t.Fatalf("call 1 expected 200 OK rescue via healthy yt-dlp on embed 429, got env=%+v err=%v", env1, err)
		}
		if embedHits.Load() != 1 || ytHits.Load() != 1 || gqlHits.Load() != 0 {
			t.Fatalf("call 1 counts embed=%d yt=%d gql=%d, want 1/1/0", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}

		// Call 2 (5s later, still inside embedCooldown): skips embed completely and still succeeds via yt-dlp!
		clock = clock.Add(5 * time.Second)
		env2, err := p.Parse(context.Background(), "https://www.instagram.com/p/FirstCallVid2/", now+5)
		if err != nil || unified.Str(env2["code"]) != "OK" {
			t.Fatalf("call 2 expected 200 OK via yt-dlp while embed cools down, got env=%+v err=%v", env2, err)
		}
		if embedHits.Load() != 1 || ytHits.Load() != 2 || gqlHits.Load() != 0 {
			t.Fatalf("call 2 counts embed=%d yt=%d gql=%d, want 1/2/0", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}

		// Fetcher-only parser (no yt-dlp): embed 429 still short-circuits immediately with 0 GraphQL!
		var fetcherOnlyEmbed, fetcherOnlyGql atomic.Int32
		pOnly := NewWithFetcher(nil, nil, fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				if strings.HasSuffix(req.URL, "/embed/captioned/") {
					fetcherOnlyEmbed.Add(1)
					hdr := make(http.Header)
					hdr.Set("Retry-After", "22")
					return fetch.Response{StatusCode: http.StatusTooManyRequests, Header: hdr, URL: req.URL}, nil
				}
				fetcherOnlyGql.Add(1)
				return fetch.Response{StatusCode: http.StatusOK, URL: req.URL}, nil
			},
		})
		pOnly.nowFn = func() time.Time { return clock }
		envOnly, err := pOnly.Parse(context.Background(), "https://www.instagram.com/p/FetcherOnly429/", now+5)
		if err != nil || unified.Str(envOnly["code"]) != "RATE_LIMITED" {
			t.Fatalf("fetcher-only expected RATE_LIMITED, got env=%+v err=%v", envOnly, err)
		}
		if ra, ok := unified.PHPInt(unified.Map(envOnly["error"])["retry_after_seconds"]); !ok || ra != 22 {
			t.Fatalf("fetcher-only expected retry_after_seconds=22, got %+v", envOnly["error"])
		}
		if fetcherOnlyEmbed.Load() != 1 || fetcherOnlyGql.Load() != 0 {
			t.Fatalf("fetcher-only embed 429 must skip GraphQL: embed=%d gql=%d", fetcherOnlyEmbed.Load(), fetcherOnlyGql.Load())
		}
	})

	t.Run("ytdlp_hyphenated_rate_limit_with_cookies_hint_trips_api_cooldown_and_never_misclassifies_as_login_wall", func(t *testing.T) {
		clock := time.Unix(now, 0)
		var ytHits, embedHits, gqlHits atomic.Int32
		rateLimitCause := errors.New("ERROR: [Instagram] ReelRL1: The webpage request was redirected to the login page. You have exceeded the rate-limit for accessing posts anonymously. Use --cookies-from-browser or --cookies for the authentication.")

		// Subcase A: /reel/ yt-dlp hits hyphenated rate-limit -> classified as CodeRateLimited (even with "Use --cookies" in Cause),
		// trips apiCooldown, skips GraphQL completely, and surfaces retryable RATE_LIMITED when embed has no media (NOT UPSTREAM_BLOCKED/ContentBoundary).
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					ytHits.Add(1)
					return nil, &ytengine.Error{
						Code:      ytengine.CodeRateLimited,
						Message:   "上游访问频率受限，请稍后重试",
						Retryable: true,
						Cause:     rateLimitCause,
					}
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					if strings.HasSuffix(req.URL, "/embed/captioned/") {
						embedHits.Add(1)
						return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`<html>no media</html>`), URL: req.URL}, nil
					}
					gqlHits.Add(1)
					return fetch.Response{StatusCode: http.StatusOK, URL: req.URL}, nil
				},
			},
		)
		p.nowFn = func() time.Time { return clock }

		ctx1, reason1 := unified.WithFailureReasonTracker(context.Background())
		env1, err := p.Parse(ctx1, "https://www.instagram.com/reel/ReelRL1/", now)
		if err != nil {
			t.Fatalf("subcase A error: %v", err)
		}
		if unified.Str(env1["code"]) != "RATE_LIMITED" {
			t.Fatalf("subcase A expected RATE_LIMITED (not UPSTREAM_BLOCKED login wall), got %+v", env1)
		}
		if reason1() == unified.FailureReasonContentBoundary {
			t.Fatalf("subcase A must NOT mark FailureReasonContentBoundary on rate-limit")
		}
		if ytHits.Load() != 1 || embedHits.Load() != 1 || gqlHits.Load() != 0 {
			t.Fatalf("subcase A counts yt=%d embed=%d gql=%d, want 1/1/0", ytHits.Load(), embedHits.Load(), gqlHits.Load())
		}
		if rem := p.cooldown.apiRemaining(clock); rem <= 0 {
			t.Fatalf("subcase A expected active apiCooldown, got %ds", rem)
		}

		// Subcase B: genuine private / login-required post (no rate-limit phrase) still returns UPSTREAM_BLOCKED + ContentBoundary!
		pLogin := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					return nil, &ytengine.Error{
						Code:          ytengine.CodeUpstreamBlocked,
						Message:       "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析",
						Retryable:     false,
						FailureReason: unified.FailureReasonContentBoundary,
						Cause:         errors.New("ERROR: [Instagram] Priv1: This content is only available for registered users who follow this account. Use --cookies-from-browser or --cookies for the authentication."),
					}
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`<html>This account is private</html>`), URL: req.URL}, nil
				},
			},
		)
		ctx2, reason2 := unified.WithFailureReasonTracker(context.Background())
		env2, err := pLogin.Parse(ctx2, "https://www.instagram.com/reel/Priv1/", now)
		if err != nil {
			t.Fatalf("subcase B error: %v", err)
		}
		if unified.Str(env2["code"]) != "UPSTREAM_BLOCKED" || unified.Map(env2["error"])["retryable"] == true {
			t.Fatalf("subcase B expected non-retryable UPSTREAM_BLOCKED, got %+v", env2)
		}
		if reason2() != unified.FailureReasonContentBoundary {
			t.Fatalf("subcase B expected FailureReasonContentBoundary, got %v", reason2())
		}
	})

	t.Run("graphql_200_rate_limit_exceeded_detected_and_trips_api_cooldown", func(t *testing.T) {
		clock := time.Unix(now, 0)
		var ytHits, gqlHits atomic.Int32
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					ytHits.Add(1)
					return nil, &ytengine.Error{Code: ytengine.CodeUpstreamUnavailable, Message: "unavailable", Retryable: true}
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					if strings.HasSuffix(req.URL, "/embed/captioned/") {
						return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`<html>no media</html>`), URL: req.URL}, nil
					}
					gqlHits.Add(1)
					return fetch.Response{
						StatusCode: http.StatusOK,
						Body:       []byte(`{"errors":[{"message":"Rate limit exceeded","severity":"CRITICAL"}],"status":"ok"}`),
						URL:        req.URL,
					}, nil
				},
			},
		)
		p.nowFn = func() time.Time { return clock }

		env1, err := p.Parse(context.Background(), "https://www.instagram.com/reel/GqlRL1/", now)
		if err != nil || unified.Str(env1["code"]) != "RATE_LIMITED" {
			t.Fatalf("expected RATE_LIMITED on GraphQL 'Rate limit exceeded', got env=%+v err=%v", env1, err)
		}
		if ra, ok := unified.PHPInt(unified.Map(env1["error"])["retry_after_seconds"]); !ok || ra != 60 {
			t.Fatalf("expected default 60s retry_after_seconds, got %+v", env1["error"])
		}

		// Subsequent call within 60s skips both yt-dlp and GraphQL!
		clock = clock.Add(10 * time.Second)
		env2, err := p.Parse(context.Background(), "https://www.instagram.com/reel/GqlRL2/", now+10)
		if err != nil || unified.Str(env2["code"]) != "RATE_LIMITED" {
			t.Fatalf("call 2 expected RATE_LIMITED, got env=%+v err=%v", env2, err)
		}
		if ytHits.Load() != 1 || gqlHits.Load() != 1 {
			t.Fatalf("call 2 must not re-hit yt-dlp or GraphQL during apiCooldown: yt=%d gql=%d", ytHits.Load(), gqlHits.Load())
		}
	})

	t.Run("local_busy_never_trips_upstream_api_cooldown", func(t *testing.T) {
		var ytHits atomic.Int32
		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					if ytHits.Add(1) == 1 {
						return nil, &ytengine.Error{
							Code:       ytengine.CodeRateLimited,
							Message:    "解析队列繁忙，请稍后重试",
							Retryable:  true,
							LocalBusy:  true,
							RetryAfter: 1,
						}
					}
					return &ytengine.Info{
						ID:        "ReelOK2",
						Title:     "Recovered Reel",
						Thumbnail: "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/t.jpg",
						Formats: []ytengine.Format{{
							FormatID: "0",
							URL:      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/ok.mp4",
							Ext:      "mp4",
							Protocol: "https",
							Width:    int64Ptr(720),
							Height:   int64Ptr(1280),
						}},
					}, nil
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					return fetch.Response{StatusCode: http.StatusNotFound, URL: req.URL}, nil
				},
			},
		)

		env1, err := p.Parse(context.Background(), "https://www.instagram.com/reel/ReelBusy1/", now)
		if err != nil || unified.Str(env1["code"]) != "RATE_LIMITED" {
			t.Fatalf("call 1 expected RATE_LIMITED, got env=%+v err=%v", env1, err)
		}
		env2, err := p.Parse(context.Background(), "https://www.instagram.com/reel/ReelOK2/", now)
		if err != nil || unified.Str(env2["code"]) != "OK" {
			t.Fatalf("call 2 expected OK (LocalBusy must not trip apiCooldown), got env=%+v err=%v", env2, err)
		}
		if ytHits.Load() != 2 {
			t.Fatalf("expected 2 yt-dlp calls, got %d", ytHits.Load())
		}
	})

	t.Run("with_fetcher_pointer_cooldown_concurrent_race_safe", func(t *testing.T) {
		var counter atomic.Int32
		p := NewWithSizeProber(
			&stubExtractor{
				enabled: true,
				extract: func(context.Context, string) (*ytengine.Info, error) {
					if counter.Add(1)%2 == 1 {
						return nil, &ytengine.Error{Code: ytengine.CodeRateLimited, Message: "429", Retryable: true, RetryAfter: 15}
					}
					return nil, &ytengine.Error{Code: ytengine.CodeUpstreamUnavailable, Message: "503", Retryable: true}
				},
			},
			nil,
		).WithFetcher(fakeFetcher{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(makeVideoEmbedHTML("RacePost", "race.mp4")), URL: req.URL}, nil
			},
		})

		var wg sync.WaitGroup
		for i := 0; i < 16; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				target := "https://www.instagram.com/reel/RacePost/"
				if idx%2 == 0 {
					target = "https://www.instagram.com/p/RacePost/"
				}
				env, err := p.Parse(context.Background(), target, now)
				if err != nil || unified.Str(env["code"]) != "OK" {
					t.Errorf("goroutine %d failed: env=%+v err=%v", idx, env, err)
				}
			}(i)
		}
		wg.Wait()
	})

	t.Run("embed_cooldown_pure_photo_post_returns_retryable_rate_limited_not_content_unavailable", func(t *testing.T) {
		clock := time.Unix(now, 0)
		var embedHits, ytHits, gqlHits atomic.Int32
		photoCtx := map[string]any{
			"gql_data": map[string]any{
				"shortcode_media": map[string]any{
					"__typename":  "GraphImage",
					"id":          "photo-cool-1",
					"shortcode":   "PhotoCool1",
					"display_url": "https://scontent-nrt1-1.cdninstagram.com/v/t51.29350-15/photo_cool.jpg",
					"dimensions":  map[string]any{"width": 1080, "height": 1350},
				},
			},
		}
		rawPhotoCtx, _ := json.Marshal(photoCtx)
		escapedPhotoCtx, _ := json.Marshal(string(rawPhotoCtx))
		photoEmbedHTML := `<script>window.__data = {"contextJSON":` + string(escapedPhotoCtx) + `};</script>`

		p := NewWithFetcher(
			&stubExtractor{
				enabled: true,
				extract: func(_ context.Context, rawURL string) (*ytengine.Info, error) {
					ytHits.Add(1)
					if strings.Contains(rawURL, "VideoCoolOK") {
						return &ytengine.Info{
							ID:        "VideoCoolOK",
							Title:     "Video Post During Embed Cooldown",
							Thumbnail: "https://scontent-nrt1-1.cdninstagram.com/v/t51.2885-15/v_thumb.jpg",
							Formats: []ytengine.Format{{
								FormatID: "0",
								URL:      "https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/v_ok.mp4",
								Ext:      "mp4",
								Protocol: "https",
								Width:    int64Ptr(720),
								Height:   int64Ptr(1280),
							}},
						}, nil
					}
					return nil, &ytengine.Error{
						Code:      ytengine.CodeContentUnavailable,
						Message:   "There is no video in this post",
						Retryable: false,
					}
				},
			},
			nil,
			fakeFetcher{
				fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
					if strings.HasSuffix(req.URL, "/embed/captioned/") {
						if embedHits.Add(1) == 1 {
							hdr := make(http.Header)
							hdr.Set("Retry-After", "25")
							return fetch.Response{StatusCode: http.StatusTooManyRequests, Header: hdr, URL: req.URL}, nil
						}
						return fetch.Response{StatusCode: http.StatusOK, Body: []byte(photoEmbedHTML), URL: req.URL}, nil
					}
					gqlHits.Add(1)
					return fetch.Response{StatusCode: http.StatusInternalServerError, URL: req.URL}, nil
				},
			},
		)
		p.nowFn = func() time.Time { return clock }

		// Call 1: Embed hits HTTP 429 -> trips 25s embedCooldown (apiCooldown stays inactive),
		// tries healthy yt-dlp (which returns CONTENT_UNAVAILABLE on pure photo), skips GraphQL,
		// and still surfaces retryable RATE_LIMITED (25s) rather than 404 CONTENT_UNAVAILABLE.
		env1, err := p.Parse(context.Background(), "https://www.instagram.com/p/TripEmbed1/", now)
		if err != nil || unified.Str(env1["code"]) != "RATE_LIMITED" {
			t.Fatalf("call 1 expected RATE_LIMITED, got env=%+v err=%v", env1, err)
		}
		if ra, ok := unified.PHPInt(unified.Map(env1["error"])["retry_after_seconds"]); !ok || ra != 25 {
			t.Fatalf("call 1 expected retry_after_seconds=25, got %+v", env1["error"])
		}
		if embedHits.Load() != 1 || ytHits.Load() != 1 || gqlHits.Load() != 0 {
			t.Fatalf("call 1 counts embed=%d yt=%d gql=%d, want 1/1/0", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}

		// Call 2 (5s later, embedCoolActive=true, apiCoolActive=false): pure photo /p/ post where yt-dlp
		// returns CONTENT_UNAVAILABLE must surface retryable RATE_LIMITED (20s), NOT non-retryable 404 CONTENT_UNAVAILABLE!
		clock = clock.Add(5 * time.Second)
		env2, err := p.Parse(context.Background(), "https://www.instagram.com/p/PhotoCool1/", now+5)
		if err != nil {
			t.Fatalf("call 2 error: %v", err)
		}
		if unified.Str(env2["code"]) != "RATE_LIMITED" {
			t.Fatalf("call 2 expected RATE_LIMITED during embedCooldown (not CONTENT_UNAVAILABLE), got %+v", env2)
		}
		errObj2 := unified.Map(env2["error"])
		if errObj2["retryable"] != true {
			t.Fatalf("call 2 expected retryable=true, got %+v", errObj2)
		}
		if ra, ok := unified.PHPInt(errObj2["retry_after_seconds"]); !ok || ra != 20 {
			t.Fatalf("call 2 expected retry_after_seconds=20, got %+v", errObj2)
		}
		if embedHits.Load() != 1 || ytHits.Load() != 2 || gqlHits.Load() != 0 {
			t.Fatalf("call 2 counts embed=%d yt=%d gql=%d, want 1/2/0", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}

		// Call 3 (still inside embedCooldown): /p/ video post still succeeds via yt-dlp!
		env3, err := p.Parse(context.Background(), "https://www.instagram.com/p/VideoCoolOK/", now+5)
		if err != nil || unified.Str(env3["code"]) != "OK" {
			t.Fatalf("call 3 expected /p/ video post to succeed via yt-dlp during embedCooldown, got env=%+v err=%v", env3, err)
		}
		if embedHits.Load() != 1 || ytHits.Load() != 3 || gqlHits.Load() != 0 {
			t.Fatalf("call 3 counts embed=%d yt=%d gql=%d, want 1/3/0", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}

		// Call 4 (after 25s embedCooldown expires): pure photo /p/ post succeeds cleanly via embed (0 extra yt-dlp).
		clock = clock.Add(21 * time.Second)
		env4, err := p.Parse(context.Background(), "https://www.instagram.com/p/PhotoCool1/", now+26)
		if err != nil || unified.Str(env4["code"]) != "OK" {
			t.Fatalf("call 4 expected OK after embedCooldown expiry, got env=%+v err=%v", env4, err)
		}
		if embedHits.Load() != 2 || ytHits.Load() != 3 || gqlHits.Load() != 0 {
			t.Fatalf("call 4 counts embed=%d yt=%d gql=%d, want 2/3/0", embedHits.Load(), ytHits.Load(), gqlHits.Load())
		}
	})

	t.Run("in_flight_concurrent_requests_recheck_cooldown_live_after_slow_io", func(t *testing.T) {
		// Scenario 1: /reel/ slow yt-dlp starts when embedCooldown is inactive; another goroutine trips
		// embedCooldown mid-flight; when slow yt-dlp finishes with UPSTREAM_UNAVAILABLE, the in-flight
		// /reel/ request must NOT fan out to embed or GraphQL and must return retryable RATE_LIMITED.
		t.Run("reel_skips_embed_and_graphql_after_midflight_embed_cooldown", func(t *testing.T) {
			clock := time.Unix(now, 0)
			ytEntered := make(chan struct{})
			releaseYT := make(chan struct{})
			var slowReelEmbedHits, slowReelGqlHits atomic.Int32

			p := NewWithFetcher(
				&stubExtractor{
					enabled: true,
					extract: func(_ context.Context, rawURL string) (*ytengine.Info, error) {
						if strings.Contains(rawURL, "SlowReelA") {
							close(ytEntered)
							<-releaseYT
						}
						return nil, &ytengine.Error{Code: ytengine.CodeUpstreamUnavailable, Message: "upstream 503", Retryable: true}
					},
				},
				nil,
				fakeFetcher{
					fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
						if strings.Contains(req.URL, "TripEmbedB") {
							hdr := make(http.Header)
							hdr.Set("Retry-After", "25")
							return fetch.Response{StatusCode: http.StatusTooManyRequests, Header: hdr, URL: req.URL}, nil
						}
						if strings.Contains(req.URL, "/embed/captioned/") {
							slowReelEmbedHits.Add(1)
						} else {
							slowReelGqlHits.Add(1)
						}
						return fetch.Response{StatusCode: http.StatusOK, Body: []byte(makeVideoEmbedHTML("SlowReelA", "late.mp4")), URL: req.URL}, nil
					},
				},
			)
			p.nowFn = func() time.Time { return clock }

			resCh := make(chan unified.Object, 1)
			go func() {
				env, _ := p.Parse(context.Background(), "https://www.instagram.com/reel/SlowReelA/", now)
				resCh <- env
			}()

			<-ytEntered
			// Concurrent request B trips embedCooldown while A is in slow yt-dlp.
			envB, err := p.Parse(context.Background(), "https://www.instagram.com/p/TripEmbedB/", now)
			if err != nil || unified.Str(envB["code"]) != "RATE_LIMITED" {
				t.Fatalf("request B expected RATE_LIMITED, got env=%+v err=%v", envB, err)
			}
			close(releaseYT)

			envA := <-resCh
			if unified.Str(envA["code"]) != "RATE_LIMITED" {
				t.Fatalf("in-flight request A expected RATE_LIMITED after mid-flight embedCooldown, got %+v", envA)
			}
			if ra, ok := unified.PHPInt(unified.Map(envA["error"])["retry_after_seconds"]); !ok || ra != 25 {
				t.Fatalf("request A expected retry_after_seconds=25, got %+v", envA["error"])
			}
			if slowReelEmbedHits.Load() != 0 || slowReelGqlHits.Load() != 0 {
				t.Fatalf("in-flight request A must skip both embed and GraphQL after mid-flight embedCooldown: embed=%d gql=%d",
					slowReelEmbedHits.Load(), slowReelGqlHits.Load())
			}
		})

		// Scenario 2: /p/ video embed starts when apiCooldown is inactive; another goroutine trips
		// apiCooldown mid-flight; when embed finishes with GraphVideo contextJSON, /p/ must skip yt-dlp
		// live and return 200 OK directly from embedPost.
		t.Run("post_video_skips_ytdlp_after_midflight_api_cooldown", func(t *testing.T) {
			clock := time.Unix(now, 0)
			embedEntered := make(chan struct{})
			releaseEmbed := make(chan struct{})
			var slowPostYTHits atomic.Int32

			p := NewWithFetcher(
				&stubExtractor{
					enabled: true,
					extract: func(_ context.Context, rawURL string) (*ytengine.Info, error) {
						if strings.Contains(rawURL, "TripAPID") {
							return nil, &ytengine.Error{Code: ytengine.CodeRateLimited, Message: "429", Retryable: true, RetryAfter: 45}
						}
						slowPostYTHits.Add(1)
						return nil, &ytengine.Error{Code: ytengine.CodeUpstreamUnavailable, Message: "should not be called", Retryable: true}
					},
				},
				nil,
				fakeFetcher{
					fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
						if strings.Contains(req.URL, "SlowPostC") {
							close(embedEntered)
							<-releaseEmbed
							return fetch.Response{StatusCode: http.StatusOK, Body: []byte(makeVideoEmbedHTML("SlowPostC", "post_c.mp4")), URL: req.URL}, nil
						}
						return fetch.Response{StatusCode: http.StatusNotFound, URL: req.URL}, nil
					},
				},
			)
			p.nowFn = func() time.Time { return clock }

			resCh := make(chan unified.Object, 1)
			go func() {
				env, _ := p.Parse(context.Background(), "https://www.instagram.com/p/SlowPostC/", now)
				resCh <- env
			}()

			<-embedEntered
			// Concurrent request D trips apiCooldown while C is in embed/captioned.
			envD, err := p.Parse(context.Background(), "https://www.instagram.com/reel/TripAPID/", now)
			if err != nil || unified.Str(envD["code"]) != "RATE_LIMITED" {
				t.Fatalf("request D expected RATE_LIMITED, got env=%+v err=%v", envD, err)
			}
			close(releaseEmbed)

			envC := <-resCh
			if unified.Str(envC["code"]) != "OK" {
				t.Fatalf("in-flight request C expected OK directly from embedPost after mid-flight apiCooldown, got %+v", envC)
			}
			if slowPostYTHits.Load() != 0 {
				t.Fatalf("in-flight request C must not invoke yt-dlp after mid-flight apiCooldown, got %d hits", slowPostYTHits.Load())
			}
		})
	})
}
