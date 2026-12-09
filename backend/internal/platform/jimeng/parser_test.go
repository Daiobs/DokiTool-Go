package jimeng

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type mockExecutor func(ctx context.Context, req fetch.Request) (fetch.Response, error)

func (m mockExecutor) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	if req.Policy.AllowedURL != nil && !req.Policy.AllowedURL(req.URL) {
		return fetch.Response{}, fetch.ErrPolicy
	}
	return m(ctx, req)
}

func TestJimeng8011ShortlinkAndDualRouteOrigin(t *testing.T) {
	const itemID = "7000000000000008011"
	var seenCookies int
	exec := mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		if req.Header.Get("Cookie") != "" {
			seenCookies++
		}
		switch {
		case strings.HasPrefix(req.URL, "https://jimeng.jianying.com/s/"):
			return fetch.Response{
				StatusCode: http.StatusFound,
				Header:     http.Header{"Location": {"/activities/reflux/mproject?id=" + itemID + "&scene=cast_template"}},
			}, nil
		case req.URL == jimengMwebMgetURL:
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body: []byte(`{
					"ret":"0","errmsg":"success",
					"data":{"effect_item_list":[{
						"common_attr":{"id":"` + itemID + `","effect_type":8011,"title":"测试模板视频","cover_url":"https://p26-dreamina-sign.byteimg.com/tos-cn/cover.jpg?x-expires=1893456000","create_time":1790000000},
						"author":{"uid":"1001","name":"创作者A"},
						"video":{
							"duration_ms":12042,"has_audio":true,
							"origin_video":{"video_url":"https://v9-artist.vlabvod.com/sig/6b19770e/origin24.mp4","width":720,"height":1280,"fps":24,"size":5728244,"definition":"720p","logo_type":""},
							"transcoded_video":{
								"origin":{"video_url":"https://v9-artist.vlabvod.com/sig/6b19770e/origin60.mp4","width":720,"height":1280,"fps":60,"size":9757869,"definition":"origin","logo_type":""},
								"720p":{"video_url":"https://v3-dreamnia.jimeng.com/sig/6b19770e/wm720.mp4","width":720,"height":1280,"fps":24,"size":1896483,"definition":"720p","logo_type":"display_watermark_dm_creation"}
							}
						}
					}]}
				}`),
			}, nil
		case req.URL == jimengCommMgetURL:
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body: []byte(`{
					"ret":"0","errmsg":"success",
					"data":{"creative_list":[{
						"media_type":1,
						"creation":{
							"metadata":{
								"video_id":"` + itemID + `",
								"video_info":{"video_metas":{
									"origin":{"url":"https://v26-dreamina-de.jianying.com/sig/6b19770e/origin60.mp4","width":720,"height":1280,"fps":60,"size":9757869}
								}}
							}
						}
					}]}
				}`),
			}, nil
		default:
			t.Fatalf("unexpected request: %s", req.URL)
			return fetch.Response{}, nil
		}
	})

	p := New(exec)
	env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/s/TestCode8011/?t=8011", 1796800000)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if seenCookies != 0 {
		t.Fatalf("expected 0 cookies sent, got %d", seenCookies)
	}
	if err := unified.ValidateEnvelope(env); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	if unified.Str(env["code"]) != "OK" {
		t.Fatalf("expected code OK, got %#v", env)
	}
	data := unified.Map(env["data"])
	if unified.Str(data["platform"]) != "jimeng" || unified.Str(data["content_id"]) != itemID {
		t.Fatalf("unexpected platform/content_id: %#v", data)
	}
	items := unified.Slice(data["items"])
	if len(items) != 1 {
		t.Fatalf("expected 1 video item, got %d", len(items))
	}
	item0 := unified.Map(items[0])
	variants := unified.Slice(item0["variants"])
	// Watermarked 720p must be dropped when clean origin exists.
	for _, rawV := range variants {
		v := unified.Map(rawV)
		srcs := unified.Slice(unified.Map(v["delivery"])["sources"])
		for _, rawS := range srcs {
			if strings.Contains(unified.Str(unified.Map(rawS)["url"]), "wm720") {
				t.Fatalf("watermarked variant leaked when clean origin exists")
			}
		}
	}
	firstV := unified.Map(variants[0])
	firstSources := unified.Slice(unified.Map(firstV["delivery"])["sources"])
	if len(firstSources) != 2 {
		t.Fatalf("expected dual origin routes (mweb + comm backup), got %d", len(firstSources))
	}
	if !strings.Contains(unified.Str(unified.Map(firstSources[0])["url"]), "origin60.mp4") {
		t.Fatalf("expected 60fps transcoded origin as primary source, got %v", firstSources[0])
	}
	// P1-203-2: item["default"] must deterministically select 60fps dual-route origin60.mp4 over 24fps origin24.mp4.
	def := unified.Map(item0["default"])
	if def == nil {
		t.Fatalf("expected non-nil item default")
	}
	if unified.Str(def["variant_id"]) != unified.Str(firstV["id"]) {
		t.Fatalf("expected default variant_id %q (origin60.mp4), got %q", unified.Str(firstV["id"]), unified.Str(def["variant_id"]))
	}
	if !strings.Contains(unified.Str(def["url"]), "origin60.mp4") {
		t.Fatalf("expected default url to point to origin60.mp4, got %q", unified.Str(def["url"]))
	}
}

func TestJimeng210ShowcaseKeeps2KOriginEvenWhenDownloadableFalse(t *testing.T) {
	const itemID = "7000000000000000210"
	commCalls := 0
	exec := mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		if req.URL == jimengCommMgetURL {
			commCalls++
		}
		return fetch.Response{
			StatusCode: http.StatusOK,
			Body: []byte(`{
				"ret":"0","errmsg":"success",
				"data":{"effect_item_list":[{
					"common_attr":{"id":"` + itemID + `","effect_type":210,"title":"2K展示短片","cover_url":"https://p9-dreamina-sign.byteimg.com/tos-cn/c210.jpg?x-expires=1893456000"},
					"short_video_data":{"downloadable":false},
					"video":{
						"duration_ms":35000,"has_audio":true,
						"origin_video":{"video_url":"https://v3-artist.vlabvod.com/sig/6b19770e/orig2k.mp4","width":2560,"height":1440,"fps":60,"size":151340000,"definition":"origin","logo_type":""},
						"transcoded_video":{
							"1080p":{"video_url":"https://v3-artist.vlabvod.com/sig/6b19770e/1080p.mp4","width":1920,"height":1080,"fps":30,"size":38400000,"definition":"1080p","logo_type":""}
						}
					}
				}]}
			}`),
		}, nil
	})

	p := New(exec)
	env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, 1796800000)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if commCalls != 0 {
		t.Fatalf("expected healthy 210 to skip redundant comm call, got %d", commCalls)
	}
	if err := unified.ValidateEnvelope(env); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	items := unified.Slice(unified.Map(env["data"])["items"])
	variants := unified.Slice(unified.Map(items[0])["variants"])
	if len(variants) != 2 {
		t.Fatalf("expected 2 variants (2K origin + 1080p), got %d", len(variants))
	}
	v0Meta := unified.Map(unified.Map(variants[0])["metadata"])
	if v0Meta["width"] != int64(2560) || v0Meta["height"] != int64(1440) {
		t.Fatalf("expected 2560x1440 origin as first variant, got %#v", v0Meta)
	}
}

func TestJimeng53CommOnlyFallback(t *testing.T) {
	const itemID = "7000000000000000053"
	exec := mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		if req.URL == jimengMwebMgetURL {
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte(`{"ret":"0","errmsg":"success","data":{"effect_item_list":[]}}`),
			}, nil
		}
		if req.URL == jimengCommMgetURL {
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body: []byte(`{
					"ret":"0","errmsg":"success",
					"data":{"creative_list":[{
						"media_type":1,
						"creation":{
							"description":{"prompt":[{"item_type":1,"text":"AI 短视频样本"}]},
							"creator_info":{"creator":{"user_id":"1002","user_name":"创作者B"}},
							"published_facts":{"is_private":false,"raw_item_type":53},
							"metadata":{
								"video_id":"` + itemID + `",
								"sharing_info":{"share_title":"AI 分享标题"},
								"cover_url":"https://p3-heycan-hgt-sign.byteimg.com/tos/cov.png",
								"video_info":{
									"video_duration_ms":6000,
									"video_metas":{"origin":{"url":"https://v6-artist.vlabvod.com/sig/6b19770e/aivid.mp4","width":1080,"height":1920,"size":4330000}}
								}
							}
						}
					}]}
				}`),
			}, nil
		}
		t.Fatalf("unexpected url: %s", req.URL)
		return fetch.Response{}, nil
	})
	p := New(exec)
	env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, 1796800000)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelope(env); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	if unified.Str(env["code"]) != "OK" {
		t.Fatalf("expected OK via comm fallback, got %#v", env)
	}
}

func TestJimeng9SingleAnd109MultiImageLosslessPNG(t *testing.T) {
	const colID = "7000000000000000109"
	exec := mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		return fetch.Response{
			StatusCode: http.StatusOK,
			Body: []byte(`{
				"ret":"0","errmsg":"success",
				"data":{"effect_item_list":[{
					"common_attr":{"id":"` + colID + `","effect_type":109,"title":"四图合集"},
					"collection":{"item_list":[
						{"common_attr":{"id":"7000000000000001101"},"image":{"large_images":[
							{"image_url":"https://p26-dreamina-sign.byteimg.com/tos/1_small.png","width":720,"height":1280,"format":"png"},
							{"image_url":"https://p26-dreamina-sign.byteimg.com/tos/1_orig.png","width":1440,"height":2560,"format":"png"}
						]}},
						{"common_attr":{"id":"7000000000000001102"},"image":{"large_images":[
							{"image_url":"https://p9-dreamina-sign.byteimg.com/tos/2_orig.png","width":2560,"height":1440,"format":"png"}
						]}}
					]}
				}]}
			}`),
		}, nil
	})
	p := New(exec)
	env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+colID, 1796800000)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelope(env); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	data := unified.Map(env["data"])
	items := unified.Slice(data["items"])
	if len(items) != 2 {
		t.Fatalf("expected 2 collection PNG items, got %d", len(items))
	}
	v0 := unified.Map(unified.Slice(unified.Map(items[0])["variants"])[0])
	u0 := unified.Str(unified.Map(unified.Slice(unified.Map(v0["delivery"])["sources"])[0])["url"])
	if !strings.HasSuffix(u0, "1_orig.png") {
		t.Fatalf("expected highest resolution PNG 1_orig.png, got %s", u0)
	}
	if len(unified.Slice(data["groups"])) != 1 {
		t.Fatalf("expected album group for multi-image collection")
	}
}

func TestDreaminaOverseasSSRCompatibility(t *testing.T) {
	const itemID = "7000000000000009999"
	payload := map[string]any{
		"loaderData": map[string]any{
			"dreamina-share-mproject_layout": nil,
			"dreamina-share-mproject_page": map[string]any{
				"pageData": map[string]any{
					"shareLandingPage": map[string]any{
						"err_no":   0,
						"err_tips": "success",
						"data": map[string]any{
							"page_type": 1,
							"page_info": map[string]any{
								"og_card": map[string]any{"title": "Dreamina AI · Demo"},
								"creation": map[string]any{
									"description": map[string]any{
										"prompt": []any{
											map[string]any{"item_type": 2, "id": "123"},
											map[string]any{"item_type": 1, "text": "Cast video demo"},
										},
									},
									"creator_info": map[string]any{
										"creator": map[string]any{
											"user_id":     "u-demo",
											"user_name":   "DemoCreator",
											"user_avatar": "https://p16-dreamina-sign-sg.ibyteimg.com/tos/avatar.jpg",
										},
									},
									"metadata": map[string]any{
										"video_id":    itemID,
										"video_url":   "https://v16m-default.tiktokcdn.com/abc/6b19770e/clean.mp4",
										"cover_url":   "https://p16-dreamina-sign-sg.ibyteimg.com/tos/cover.jpg?x-expires=1893456000",
										"width":       496,
										"height":      864,
										"duration_ms": 15000,
										"download_info": map[string]any{
											"url":                  "https://v16m-default.tiktokcdn.com/abc/6b19770e/clean.mp4",
											"watermark_ending_url": "https://v16m-default.tiktokcdn.com/abc/6b19770e/wm.mp4",
										},
									},
								},
							},
						},
					},
				},
			},
		},
	}
	rawJSON, _ := json.Marshal(payload)
	html := `<!doctype html><html><body><script type="application/json" id="__MODERN_ROUTER_DATA__">` + string(rawJSON) + `</script></body></html>`

	exec := mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		return fetch.Response{StatusCode: http.StatusOK, Body: []byte(html)}, nil
	})
	p := New(exec)
	env, err := p.Parse(context.Background(), "https://dreamina.capcut.com/activities/share/mproject?id="+itemID+"&scene=cast_template_draft", 1796800000)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelope(env); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	if unified.Str(env["code"]) != "OK" {
		t.Fatalf("expected OK, got %#v", env)
	}
	items := unified.Slice(unified.Map(env["data"])["items"])
	src0 := unified.Map(unified.Slice(unified.Map(unified.Map(unified.Slice(unified.Map(items[0])["variants"])[0])["delivery"])["sources"])[0])
	if !strings.HasSuffix(unified.Str(src0["url"]), "clean.mp4") {
		t.Fatalf("expected clean.mp4, got %v", src0["url"])
	}
}

func TestJimengFailClosedCases(t *testing.T) {
	t.Run("bdms_silent_empty_body", func(t *testing.T) {
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusOK, Body: nil}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001", 1796800000)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "UPSTREAM_BLOCKED" {
			t.Fatalf("expected UPSTREAM_BLOCKED for bdms empty body, got %#v", env)
		}
	})

	t.Run("nonexistent_2032", func(t *testing.T) {
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.URL == jimengMwebMgetURL {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{"ret":"0","data":{"effect_item_list":[]}}`)}, nil
			}
			return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{"ret":"2032","errmsg":"itemId not exist"}`)}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/1000000000000000001", 1796800000)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "CONTENT_UNAVAILABLE" {
			t.Fatalf("expected CONTENT_UNAVAILABLE, got %#v", env)
		}
	})

	t.Run("reject_non_whitelisted_media_host", func(t *testing.T) {
		if got := sanitizeJimengMediaURL("https://evil.example.com/a.mp4"); got != "" {
			t.Fatalf("expected evil host rejected, got %q", got)
		}
		if got := sanitizeJimengMediaURL("https://jimeng.jianying.com/a.mp4"); got != "" {
			t.Fatalf("expected page host rejected as media URL, got %q", got)
		}
	})
}

func TestJimengHasAudioHonestyAndDefaultSelection(t *testing.T) {
	const now = int64(1796800000)

	t.Run("silent_mweb_video_preserves_has_audio_false", func(t *testing.T) {
		const itemID = "7000000000000000053"
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body: []byte(`{
					"ret":"0","errmsg":"success",
					"data":{"effect_item_list":[{
						"common_attr":{"id":"` + itemID + `","effect_type":53,"title":"Silent Landscape"},
						"video":{
							"duration_ms":5000,"has_audio":false,
							"transcoded_video":{
								"origin":{"video_url":"https://v3-artist.vlabvod.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/6b19770e/silent.mp4","width":960,"height":1280,"fps":24,"definition":"origin","logo_type":""}
							}
						}
					}]}
				}`),
			}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, now)
		if err != nil {
			t.Fatalf("Parse error: %v", err)
		}
		if err := unified.ValidateEnvelopeAt(env, now); err != nil {
			t.Fatalf("ValidateEnvelopeAt failed: %v", err)
		}
		item0 := unified.Map(unified.Slice(unified.Map(env["data"])["items"])[0])
		if item0["default"] == nil {
			t.Fatalf("silent video must still receive default selection")
		}
		v0 := unified.Map(unified.Slice(item0["variants"])[0])
		meta := unified.Map(v0["metadata"])
		hasAudio, ok := meta["has_audio"].(bool)
		if !ok || hasAudio {
			t.Fatalf("expected explicit has_audio=false, got %#v", meta["has_audio"])
		}
	})

	t.Run("comm_only_omits_unknown_has_audio_and_never_fabricates_true", func(t *testing.T) {
		const itemID = "7000000000000000054"
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.URL == jimengMwebMgetURL {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{"ret":"0","data":{"effect_item_list":[]}}`)}, nil
			}
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body: []byte(`{
					"ret":"0","errmsg":"success",
					"data":{"creative_list":[{
						"media_type":1,
						"creation":{"metadata":{
							"video_id":"` + itemID + `",
							"video_info":{"play_url":"https://v6-artist.vlabvod.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/6b19770e/play.mp4","video_duration_ms":4000}
						}}
					}]}
				}`),
			}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, now)
		if err != nil {
			t.Fatalf("Parse error: %v", err)
		}
		if err := unified.ValidateEnvelopeAt(env, now); err != nil {
			t.Fatalf("ValidateEnvelopeAt failed: %v", err)
		}
		item0 := unified.Map(unified.Slice(unified.Map(env["data"])["items"])[0])
		if item0["default"] == nil {
			t.Fatalf("unknown-audio progressive MP4 must still receive default selection")
		}
		v0 := unified.Map(unified.Slice(item0["variants"])[0])
		meta := unified.Map(v0["metadata"])
		if _, exists := meta["has_audio"]; exists {
			t.Fatalf("must not fabricate has_audio when upstream omits it, got %#v", meta["has_audio"])
		}
	})
}

func TestJimengSanitizerAndRegexEdgeCases(t *testing.T) {
	badURLs := []string{
		`https://p26-dreamina-sign.byteimg.com/tos-cn-i/a\b.png`,
		"https://p26-dreamina-sign.byteimg.com:/a.png",
		"https://p26-dreamina-sign.byteimg.com../a.png",
		"https://p26-dreamina-sign.byteimg.com:8443/a.png",
		"https://evilbyteimg.com/a.png",
		"https://byteimg.com/a.png",
		"http://p26-dreamina-sign.byteimg.com/a.png",
		"https://user:pass@p26-dreamina-sign.byteimg.com/a.png",
		"https://127.0.0.1/a.png",
	}
	for _, raw := range badURLs {
		if got := sanitizeJimengMediaURL(raw); got != "" {
			t.Fatalf("sanitizeJimengMediaURL(%q) = %q, want empty", raw, got)
		}
		if got := sanitizeDreaminaMediaURL(raw); got != "" {
			t.Fatalf("sanitizeDreaminaMediaURL(%q) = %q, want empty", raw, got)
		}
	}
	if got := sanitizeJimengMediaURL("https://v3-dreamina.jimeng.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/6b19770e/v.mp4"); got == "" {
		t.Fatalf("expected v3-dreamina.jimeng.com accepted by fixed regex")
	}
	if got := sanitizeDreaminaMediaURL("https://v16-web-newkey.tiktokcdn.com/video/a.mp4"); got == "" {
		t.Fatalf("expected tiktokcdn.com accepted by sanitizeDreaminaMediaURL")
	}
	if got := sanitizeDreaminaMediaURL("https://v16-web-newkey.tiktokcdn.com/video/a\\b.mp4"); got != "" {
		t.Fatalf("expected backslash rejected by sanitizeDreaminaMediaURL, got %q", got)
	}
	// Hex8 path expiry requires 32-hex signature segment + post-2023 timestamp.
	if exp := extractByteDanceExpiryRFC3339("https://v6-artist.vlabvod.com/not-a-32hex-sig/6b19770e/v.mp4"); exp != "" {
		t.Fatalf("expected non-sig path to not fabricate expiry, got %q", exp)
	}
	if exp := extractByteDanceExpiryRFC3339("https://v6-artist.vlabvod.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/3b9aca00/v.mp4"); exp != "" {
		t.Fatalf("expected 2001 hex timestamp below lower bound ignored, got %q", exp)
	}
	if exp := extractByteDanceExpiryRFC3339("https://v6-artist.vlabvod.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/6b19770e/v.mp4"); exp == "" {
		t.Fatalf("expected valid 32-hex/8-hex path expiry extracted")
	}
}

func TestJimengShortLinkCircuitBreakerAndRedirects(t *testing.T) {
	const now = int64(1796800000)

	callerScopedCases := []struct {
		name     string
		wantCode string
		handler  func(req fetch.Request) (fetch.Response, error)
	}{
		{
			name:     "cross_host_redirect",
			wantCode: "UPSTREAM_INVALID_RESPONSE",
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusFound, Header: http.Header{"Location": {"https://evil.example.com/ai-tool/work-detail/7000000000000000001"}}}, nil
			},
		},
		{
			name:     "missing_location_header",
			wantCode: "UPSTREAM_INVALID_RESPONSE",
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusFound, Header: http.Header{}}, nil
			},
		},
		{
			name:     "duplicate_location_header",
			wantCode: "UPSTREAM_INVALID_RESPONSE",
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusFound, Header: http.Header{"Location": {"https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001", "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000002"}}}, nil
			},
		},
		{
			name:     "too_many_hops",
			wantCode: "UPSTREAM_INVALID_RESPONSE",
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusFound, Header: http.Header{"Location": {"https://jimeng.jianying.com/s/HopLoop1234/"}}}, nil
			},
		},
		{
			name:     "oversized_html_err_limit",
			wantCode: "CONTENT_UNAVAILABLE",
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{}, fetch.ErrLimit
			},
		},
		{
			name:     "html_200_non_redirect",
			wantCode: "CONTENT_UNAVAILABLE",
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte("<html>not found</html>")}, nil
			},
		},
	}

	for _, tc := range callerScopedCases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, isCallerScoped := unified.WithCallerScopedFailureTracker(context.Background())
			p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
				return tc.handler(req)
			}))
			env, err := p.Parse(ctx, "https://jimeng.jianying.com/s/BadShort123/", now)
			if err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if unified.Str(env["code"]) != tc.wantCode {
				t.Fatalf("code = %q, want %q", unified.Str(env["code"]), tc.wantCode)
			}
			if !isCallerScoped() {
				t.Fatalf("expected CallerScopedFailure=true so bad shortlinks cannot trip global circuit breaker")
			}
		})
	}

	// Non-caller-scoped upstream failures must NOT be masked as 404 CONTENT_UNAVAILABLE.
	t.Run("http_502_is_retryable_upstream_unavailable", func(t *testing.T) {
		ctx, isCallerScoped := unified.WithCallerScopedFailureTracker(context.Background())
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusBadGateway, Body: []byte("bad gateway")}, nil
		}))
		env, err := p.Parse(ctx, "https://jimeng.jianying.com/s/GoodShort12/", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "UPSTREAM_UNAVAILABLE" || isCallerScoped() {
			t.Fatalf("expected non-caller-scoped UPSTREAM_UNAVAILABLE, got code=%q callerScoped=%v", unified.Str(env["code"]), isCallerScoped())
		}
	})

	t.Run("http_200_empty_body_is_bdms_upstream_blocked", func(t *testing.T) {
		ctx, isCallerScoped := unified.WithCallerScopedFailureTracker(context.Background())
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusOK, Body: nil}, nil
		}))
		env, err := p.Parse(ctx, "https://jimeng.jianying.com/s/GoodShort13/", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "UPSTREAM_BLOCKED" || isCallerScoped() {
			t.Fatalf("expected non-caller-scoped UPSTREAM_BLOCKED, got code=%q callerScoped=%v", unified.Str(env["code"]), isCallerScoped())
		}
	})

	t.Run("http_304_not_treated_as_redirect", func(t *testing.T) {
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusNotModified}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/s/GoodShort304/", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "UPSTREAM_UNAVAILABLE" {
			t.Fatalf("expected UPSTREAM_UNAVAILABLE for 304, got %q", unified.Str(env["code"]))
		}
	})

	t.Run("http_429_propagates_retry_after", func(t *testing.T) {
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusTooManyRequests, Header: http.Header{"Retry-After": {"27"}}}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/s/GoodShort429/", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "RATE_LIMITED" || unified.Map(env["error"])["retry_after_seconds"] != 27 {
			t.Fatalf("expected RATE_LIMITED with retry_after_seconds=27, got %#v", env)
		}
	})

	t.Run("http_port_80_stripped_and_verify_query_allowed", func(t *testing.T) {
		const itemID = "7000000000000000080"
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if strings.Contains(req.URL, "/s/") {
				return fetch.Response{
					StatusCode: http.StatusFound,
					Header:     http.Header{"Location": {"http://jimeng.jianying.com:80/ai-tool/work-detail/" + itemID + "?verify=1&login_hint=0"}},
				}, nil
			}
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte(`{"ret":"0","data":{"effect_item_list":[{"common_attr":{"id":"` + itemID + `","effect_type":9,"title":"Single Image"},"image":{"large_images":[{"image_url":"https://p9-dreamina-sign.byteimg.com/tos-cn-i/single.png?x-expires=1896800000","width":1024,"height":1024,"format":"png"}]}}]}}`),
			}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/s/Port80Verify/", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "OK" {
			t.Fatalf("expected OK for http:80 redirect with verify query param, got %#v", env)
		}
	})

	t.Run("challenge_redirect_path_is_upstream_blocked", func(t *testing.T) {
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{
				StatusCode: http.StatusFound,
				Header:     http.Header{"Location": {"https://jimeng.jianying.com/passport/login?next=/ai-tool/home"}},
			}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/s/LoginWall12/", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "UPSTREAM_BLOCKED" {
			t.Fatalf("expected UPSTREAM_BLOCKED for /passport/login redirect, got %#v", env)
		}
	})
}

func TestJimengNeedCommErrorAndCancelPropagation(t *testing.T) {
	const itemID = "7000000000000000530"
	const now = int64(1796800000)
	emptyMwebItem := `{"ret":"0","data":{"effect_item_list":[{"common_attr":{"id":"` + itemID + `","effect_type":53,"title":"Shell"}}]}}`

	t.Run("needComm_propagates_context_canceled_even_with_mwebItem", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.URL == jimengMwebMgetURL {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(emptyMwebItem)}, nil
			}
			cancel()
			return fetch.Response{}, context.Canceled
		}))
		_, err := p.Parse(ctx, "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, now)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled propagated, got %v", err)
		}
	})

	t.Run("needComm_429_propagated_instead_of_no_media", func(t *testing.T) {
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.URL == jimengMwebMgetURL {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(emptyMwebItem)}, nil
			}
			return fetch.Response{StatusCode: http.StatusTooManyRequests, Header: http.Header{"Retry-After": {"15"}}}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "RATE_LIMITED" || unified.Map(env["error"])["retry_after_seconds"] != 15 {
			t.Fatalf("expected RATE_LIMITED (not NO_MEDIA) with retry_after_seconds=15, got %#v", env)
		}
	})

	t.Run("needComm_invalid_json_propagated_instead_of_no_media", func(t *testing.T) {
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.URL == jimengMwebMgetURL {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(emptyMwebItem)}, nil
			}
			return fetch.Response{StatusCode: http.StatusOK, Body: []byte("<html>waf block</html>")}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "UPSTREAM_INVALID_RESPONSE" {
			t.Fatalf("expected UPSTREAM_INVALID_RESPONSE for non-JSON comm body, got %#v", env)
		}
	})
}

func TestJimengBoundariesPrivateRetAndTruncation(t *testing.T) {
	const now = int64(1796800000)

	t.Run("ret_1015_marks_content_boundary_failure", func(t *testing.T) {
		ctx, getReason := unified.WithFailureReasonTracker(context.Background())
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{"ret":"1015","errmsg":"login required"}`)}, nil
		}))
		env, err := p.Parse(ctx, "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000001015", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "UPSTREAM_BLOCKED" || getReason() != unified.FailureReasonContentBoundary {
			t.Fatalf("expected UPSTREAM_BLOCKED + ContentBoundary, got code=%q reason=%v", unified.Str(env["code"]), getReason())
		}
	})

	t.Run("missing_ret_is_upstream_invalid_response", func(t *testing.T) {
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{"error":"unexpected gateway"}`)}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000001016", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "UPSTREAM_INVALID_RESPONSE" {
			t.Fatalf("expected UPSTREAM_INVALID_RESPONSE when ret missing, got %#v", env)
		}
	})

	t.Run("is_private_true_rejected_with_content_boundary", func(t *testing.T) {
		const itemID = "7000000000000001017"
		ctx, getReason := unified.WithFailureReasonTracker(context.Background())
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.URL == jimengMwebMgetURL {
				return fetch.Response{StatusCode: http.StatusOK, Body: []byte(`{"ret":"0","data":{"effect_item_list":[]}}`)}, nil
			}
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte(`{"ret":"0","data":{"creative_list":[{"media_type":1,"creation":{"published_facts":{"is_private":true},"metadata":{"video_id":"` + itemID + `","video_url":"https://v6-artist.vlabvod.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/6b19770e/priv.mp4"}}}]}}`),
			}, nil
		}))
		env, err := p.Parse(ctx, "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(env["code"]) != "CONTENT_UNAVAILABLE" || getReason() != unified.FailureReasonContentBoundary {
			t.Fatalf("expected CONTENT_UNAVAILABLE + ContentBoundary for is_private=true, got code=%q reason=%v", unified.Str(env["code"]), getReason())
		}
	})

	t.Run("collection_over_50_sets_complete_false_total_count_and_top_level_warning", func(t *testing.T) {
		const itemID = "7000000000000001099"
		var subItems []map[string]any
		for i := 1; i <= 55; i++ {
			subItems = append(subItems, map[string]any{
				"image": map[string]any{
					"large_images": []any{
						map[string]any{
							"image_url": fmt.Sprintf("https://p9-dreamina-sign.byteimg.com/tos-cn-i/col-%02d.png?x-expires=1896800000", i),
							"width":     1024,
							"height":    1024,
							"format":    "png",
						},
					},
				},
			})
		}
		bodyBytes, _ := json.Marshal(map[string]any{
			"ret": "0",
			"data": map[string]any{
				"effect_item_list": []any{
					map[string]any{
						"common_attr": map[string]any{"id": itemID, "effect_type": 109, "title": "55-image collection"},
						"collection":  map[string]any{"item_list": subItems},
					},
				},
			},
		})
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusOK, Body: bodyBytes}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if err := unified.ValidateEnvelopeAt(env, now); err != nil {
			t.Fatalf("ValidateEnvelopeAt failed: %v", err)
		}
		pub := unified.PublicView(env, false, now)
		if err := unified.ValidateEnvelopeAt(pub, now); err != nil {
			t.Fatalf("PublicView ValidateEnvelopeAt failed: %v", err)
		}
		data := unified.Map(pub["data"])
		if len(unified.Slice(data["items"])) != 50 {
			t.Fatalf("expected 50 items, got %d", len(unified.Slice(data["items"])))
		}
		grp := unified.Map(unified.Slice(data["groups"])[0])
		if grp["complete"] != false || grp["total_count"] != int64(55) {
			t.Fatalf("expected complete=false total_count=55, got %#v", grp)
		}
		warnings := unified.Slice(pub["warnings"])
		if len(warnings) != 1 || unified.Str(unified.Map(warnings[0])["code"]) != "ITEMS_TRUNCATED" {
			t.Fatalf("expected top-level ITEMS_TRUNCATED warning, got %#v", pub["warnings"])
		}
	})

	t.Run("8011_comm_only_preserves_comm_dimensions_and_comm_image_sanitizes_before_fallback", func(t *testing.T) {
		const itemID = "7000000000000008012"
		p := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.URL == jimengMwebMgetURL {
				return fetch.Response{
					StatusCode: http.StatusOK,
					Body:       []byte(`{"ret":"0","data":{"effect_item_list":[{"common_attr":{"id":"` + itemID + `","effect_type":8011,"title":"Stub8011"},"video":{"transcoded_video":{"origin":{"video_url":"","width":0,"height":0}}}}]}}`),
				}, nil
			}
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte(`{"ret":"0","data":{"creative_list":[{"media_type":1,"creation":{"metadata":{"video_id":"` + itemID + `","video_info":{"video_metas":{"origin":{"url":"https://v26-dreamina-de.jianying.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/6b19770e/real.mp4","width":1080,"height":1920,"fps":60,"size":1234567}}}}}}]}}`),
			}, nil
		}))
		env, err := p.Parse(context.Background(), "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID, now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		v0 := unified.Map(unified.Slice(unified.Map(unified.Slice(unified.Map(env["data"])["items"])[0])["variants"])[0])
		meta := unified.Map(v0["metadata"])
		if meta["width"] != int64(1080) || meta["height"] != int64(1920) {
			t.Fatalf("expected comm real dimensions 1080x1920 preserved, got %#v", meta)
		}

		// Also verify comm image sanitizer picks valid backup when origin_url is unsafe.
		items, _, _ := buildJimengImageItems(nil, &commCreativeEntry{
			Image: &commImageEntry{
				Items: []struct {
					Resource *struct {
						URL       string `json:"url"`
						ImageURL  string `json:"image_url"`
						OriginURL string `json:"origin_url"`
						Width     int64  `json:"width"`
						Height    int64  `json:"height"`
						Format    string `json:"format"`
					} `json:"resource"`
				}{
					{
						Resource: &struct {
							URL       string `json:"url"`
							ImageURL  string `json:"image_url"`
							OriginURL string `json:"origin_url"`
							Width     int64  `json:"width"`
							Height    int64  `json:"height"`
							Format    string `json:"format"`
						}{
							OriginURL: "https://evil.example.com/bad.png",
							ImageURL:  "https://p9-dreamina-sign.byteimg.com/tos-cn-i/fallback.png?x-expires=1896800000",
							Width:     1024,
							Height:    1024,
							Format:    "png",
						},
					},
				},
			},
		}, "https://jimeng.jianying.com/ai-tool/work-detail/"+itemID)
		if len(items) != 1 {
			t.Fatalf("expected valid backup comm image URL selected when origin_url invalid, got %d items", len(items))
		}
	})

	t.Run("dreamina_empty_body_bdms_and_long_description_preserved", func(t *testing.T) {
		pEmpty := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusOK, Body: nil}, nil
		}))
		envEmpty, err := pEmpty.Parse(context.Background(), "https://dreamina.capcut.com/activities/share/mproject?id=7000000000000009001", now)
		if err != nil || unified.Str(envEmpty["code"]) != "UPSTREAM_BLOCKED" {
			t.Fatalf("expected UPSTREAM_BLOCKED for Dreamina 200 empty body, got env=%#v err=%v", envEmpty, err)
		}

		longDesc := strings.Repeat("A", 160)
		payload := map[string]any{
			"loaderData": map[string]any{
				"page": map[string]any{
					"pageData": map[string]any{
						"shareLandingPage": map[string]any{
							"err_no": 0,
							"data": map[string]any{
								"page_info": map[string]any{
									"creation": map[string]any{
										"description": longDesc,
										"metadata": map[string]any{
											"video_id":  "7000000000000009002",
											"video_url": "https://v16-web-newkey.tiktokcdn.com/video/longdesc.mp4",
											"width":     720,
											"height":    1280,
										},
									},
								},
							},
						},
					},
				},
			},
		}
		rawJSON, _ := json.Marshal(payload)
		html := `<script id="__MODERN_ROUTER_DATA__">` + string(rawJSON) + `</script>`
		pLong := New(mockExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: http.StatusOK, Body: []byte(html)}, nil
		}))
		envLong, err := pLong.Parse(context.Background(), "https://dreamina.capcut.com/activities/share/mproject?id=7000000000000009002", now)
		if err != nil {
			t.Fatalf("Parse error: %v", err)
		}
		if err := unified.ValidateEnvelopeAt(envLong, now); err != nil {
			t.Fatalf("ValidateEnvelopeAt failed: %v", err)
		}
		data := unified.Map(envLong["data"])
		if unified.Str(data["description"]) != longDesc {
			t.Fatalf("expected full 160-char description preserved when title truncated, got %q", unified.Str(data["description"]))
		}
	})
}
