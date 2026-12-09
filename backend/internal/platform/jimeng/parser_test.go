package jimeng

import (
	"context"
	"encoding/json"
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
