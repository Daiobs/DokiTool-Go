package doubao

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type stubExecutor struct {
	handler func(req fetch.Request) (fetch.Response, error)
	calls   []fetch.Request
}

func (s *stubExecutor) Do(_ context.Context, req fetch.Request) (fetch.Response, error) {
	if req.Policy.AllowedURL != nil && !req.Policy.AllowedURL(req.URL) {
		return fetch.Response{}, fetch.ErrPolicy
	}
	s.calls = append(s.calls, req)
	return s.handler(req)
}

func TestDoubaoXPrefixVerticalPosterIsolatesUserReferenceAttachment(t *testing.T) {
	const now = int64(1800000000)
	exec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			if !strings.Contains(req.URL, "/im/message/share/get") || !strings.Contains(req.URL, "samantha_web=1") {
				t.Fatalf("unexpected L0 URL: %s", req.URL)
			}
			if !strings.Contains(string(req.Body), `"need_lazy_load_big_message":false`) {
				t.Fatalf("expected need_lazy_load_big_message=false, got: %s", string(req.Body))
			}
			// Verify pure L0: zero Cookie on primary share API.
			if req.Header.Get("Cookie") != "" {
				t.Fatalf("primary L0 API must not send Cookie")
			}
			body := `{
				"code": 0,
				"msg": "",
				"data": {
					"share_info": {
						"share_id": "x00000000000000000000000000000001",
						"share_name": "",
						"share_status": 2,
						"share_biz_type": 1,
						"share_time": "1781695600000"
					},
					"message_snapshot": {
						"message_list": [
							{
								"user_type": 1,
								"content_block": [
									{
										"block_type": 10052,
										"content": "{\"attachment_block\":{\"attachments\":[{\"image\":{\"image_ori_raw\":{\"url\":\"https://p6-flow-imagex-sign.byteimg.com/user-upload-secret.png?x-expires=4102444800\",\"width\":1000,\"height\":1000}}}]}}"
									}
								]
							},
							{
								"user_type": 2,
								"content_block": [
									{
										"block_type": 10010,
										"content": "{\"creations\":[{\"type\":1,\"image\":{\"status\":2,\"key\":\"dup-thumb\",\"image_ori_raw\":{\"url\":\"https://p6-flow-imagex-sign.byteimg.com/thumb-mirror.png?x-expires=4102444800\",\"width\":300,\"height\":300}}}]}"
									},
									{
										"block_type": 2074,
										"content": "{\"creation_block\":{\"creations\":[{\"type\":3,\"image\":{\"status\":2,\"key\":\"local-img\",\"image_ori_raw\":{\"url\":\"https://p6-flow-imagex-sign.byteimg.com/local-ref.png?x-expires=4102444800\",\"width\":800,\"height\":800}}},{\"type\":1,\"image\":{\"status\":2,\"key\":\"ai-poster-1\",\"image_ori_raw\":{\"url\":\"https://p6-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/poster.jpeg~tplv-a9rns2rl98-image_raw_b.png?x-expires=4102444800\",\"width\":1600,\"height\":2848},\"image_ori\":{\"url\":\"https://p6-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/poster_wm.jpeg?x-expires=4102444800\",\"width\":1600,\"height\":2848}}}]}}"
									}
								]
							}
						]
					}
				}
			}`
			return fetch.Response{StatusCode: 200, Body: []byte(body)}, nil
		},
	}

	p := New(exec)
	out, err := p.Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000001?from=copy", now)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelope(out); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	if len(exec.calls) != 1 {
		t.Fatalf("expected strictly 1 L0 call (no ttwid needed for non-p11 images), got %d", len(exec.calls))
	}
	data := unified.Map(out["data"])
	if got := unified.Str(data["title"]); got != "豆包分享" {
		t.Fatalf("expected fallback title for empty share_name, got %q", got)
	}
	items := unified.Slice(data["items"])
	if len(items) != 1 {
		t.Fatalf("expected exactly 1 AI image (user_type=1, 10010, type=3 excluded), got %d", len(items))
	}
	item := unified.Map(items[0])
	variant := unified.Map(unified.Slice(item["variants"])[0])
	meta := unified.Map(variant["metadata"])
	if meta["width"] != int64(1600) || meta["height"] != int64(2848) {
		t.Fatalf("expected 1600x2848 vertical dimensions, got %v x %v", meta["width"], meta["height"])
	}
	if unified.Str(meta["extension"]) != "png" {
		t.Fatalf("expected lossless png extension, got %q", unified.Str(meta["extension"]))
	}
	src := unified.Map(unified.Slice(unified.Map(variant["delivery"])["sources"])[0])
	if !strings.Contains(unified.Str(src["url"]), "image_raw_b.png") {
		t.Fatalf("expected watermark-free image_ori_raw URL, got %q", unified.Str(src["url"]))
	}
}

func TestDoubaoAPrefixP11ColdNodeRefreshesDualRoute(t *testing.T) {
	const now = int64(1800000000)
	exec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			switch {
			case strings.Contains(req.URL, "/alice/message/share/get"):
				body := `{
					"code": 0,
					"data": {
						"share_info": {"share_id": "a000000000001", "share_name": "测试图集", "share_status": 2, "share_biz_type": 1},
						"message_snapshot": {
							"message_list": [{
								"user_type": 2,
								"content_block": [{
									"block_type": 2074,
									"content": {
										"creations": [{
											"type": 1,
											"image": {
												"status": 2,
												"key": "img-cold-1",
												"image_ori_raw": {
													"url": "https://p11-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/cold.jpeg~tplv-a9rns2rl98-image_raw_b.png?x-expires=4102444800",
													"width": 2048,
													"height": 2048
												}
											}
										}]
									}
								}]
							}]
						}
					}
				}`
				return fetch.Response{StatusCode: 200, Body: []byte(body)}, nil
			case req.Method == http.MethodGet && strings.Contains(req.URL, "/thread/a000000000001"):
				return fetch.Response{
					StatusCode: 200,
					Header:     http.Header{"Set-Cookie": {"ttwid=synthetic_anon_ttwid_123; Path=/; HttpOnly"}},
					Body:       []byte("<html><body>CSR shell</body></html>"),
				}, nil
			case strings.Contains(req.URL, "/alice/upload/refresh_file_url"):
				if req.Header.Get("Cookie") != "ttwid=synthetic_anon_ttwid_123" {
					t.Fatalf("expected anonymous ttwid cookie, got %q", req.Header.Get("Cookie"))
				}
				body := `{
					"code": 0,
					"data": {
						"file_urls": [{
							"main_url": "https://p11-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/cold_new.png?x-expires=4102444800",
							"back_url": "https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/warm_back.png?x-expires=4102444800"
						}]
					}
				}`
				return fetch.Response{StatusCode: 200, Body: []byte(body)}, nil
			default:
				t.Fatalf("unexpected request: %s %s", req.Method, req.URL)
				return fetch.Response{}, nil
			}
		},
	}

	p := New(exec)
	out, err := p.Parse(context.Background(), "https://www.doubao.com/thread/a000000000001", now)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelope(out); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	data := unified.Map(out["data"])
	item := unified.Map(unified.Slice(data["items"])[0])
	variant := unified.Map(unified.Slice(item["variants"])[0])
	sources := unified.Slice(unified.Map(variant["delivery"])["sources"])
	if len(sources) < 2 {
		t.Fatalf("expected dual routes (non-p11 primary + backup), got %d", len(sources))
	}
	firstURL := unified.Str(unified.Map(sources[0])["url"])
	if !strings.Contains(firstURL, "p3-flow-imagex-sign.byteimg.com") {
		t.Fatalf("expected non-p11 back_url promoted to sources[0], got %q", firstURL)
	}
}

func TestDoubaoMixedThreadVideoFirstGetPlayInfoAndHigherPixelHEVC(t *testing.T) {
	const now = int64(1800000000)
	hevcURL := "https://v6-show.douyinvod.com/tos-cn-v-synthetic/hi1080_hevc.mp4?x-expires=4102444800"
	hevcB64 := base64.StdEncoding.EncodeToString([]byte(hevcURL))

	exec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			switch {
			case strings.Contains(req.URL, "/samantha/thread/share/snapshot/get"):
				snap := map[string]any{
					"code": 0,
					"data": map[string]any{
						"share_info": map[string]any{
							"share_id":       "w0000000000000001",
							"share_name":     "图文混排测试",
							"share_status":   2,
							"share_biz_type": 1,
							"share_time":     1779422058000,
						},
						"message_snapshot": map[string]any{
							"message_list": []any{
								map[string]any{
									"user_type": 2,
									"content_block": []any{
										map[string]any{
											"block_type": 10084,
											"content": map[string]any{
												"rich_media_layout_block": map[string]any{
													"media": []any{
														map[string]any{
															"creation": map[string]any{
																"type": 1,
																"image": map[string]any{
																	"status": 2,
																	"key":    "img-1",
																	"image_ori_raw": map[string]any{
																		"url":    "https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/m1.png?x-expires=4102444800",
																		"width":  2048,
																		"height": 2048,
																	},
																},
															},
														},
														map[string]any{
															"creation": map[string]any{
																"type": 2,
																"video": map[string]any{
																	"status":   3,
																	"vid":      "v_synthetic_001",
																	"duration": 10.08,
																	"video_model": map[string]any{
																		"url_expire": 4102444800,
																		"poster_url": "https://p26-sign.douyinpic.com/expired-poster.jpeg?x-expires=1700000000",
																		"video_list": map[string]any{
																			"video_2": map[string]any{
																				"definition": "1080p",
																				"codec_type": "bytevc1",
																				"vwidth":     1080,
																				"vheight":    1920,
																				"bitrate":    3200000,
																				"size":       4000000,
																				"main_url":   hevcB64,
																			},
																		},
																	},
																},
															},
														},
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
				b, _ := json.Marshal(snap)
				return fetch.Response{StatusCode: 200, Body: b}, nil
			case req.Method == http.MethodGet && strings.Contains(req.URL, "/thread/w0000000000000001"):
				return fetch.Response{
					StatusCode: 200,
					Header:     http.Header{"Set-Cookie": {"ttwid=synthetic_vid_ttwid; Path=/"}},
					Body:       []byte("<html></html>"),
				}, nil
			case strings.Contains(req.URL, "/samantha/video/get_play_info"):
				body := `{
					"code": 0,
					"data": {
						"play_infos": [{
							"main": "https://v6-show.douyinvod.com/tos-cn-v-synthetic/720p_h264.mp4?x-expires=4102444800",
							"backup": "https://v9-show.douyinvod.com/tos-cn-v-synthetic/720p_h264_bak.mp4?x-expires=4102444800",
							"definition": "720p",
							"codec_type": "h264",
							"width": 720,
							"height": 1280,
							"size": 2100000,
							"bitrate": 1600000
						}]
					}
				}`
				return fetch.Response{StatusCode: 200, Body: []byte(body)}, nil
			case strings.Contains(req.URL, "/alice/upload/refresh_file_url"):
				body := `{
					"code": 0,
					"data": {
						"file_urls": [{
							"main_url": "https://p26-sign.douyinpic.com/refreshed-poster.jpeg?x-expires=4102444800",
							"back_url": "https://p3-sign.douyinpic.com/refreshed-poster-bak.jpeg?x-expires=4102444800"
						}]
					}
				}`
				return fetch.Response{StatusCode: 200, Body: []byte(body)}, nil
			default:
				t.Fatalf("unexpected request: %s %s", req.Method, req.URL)
				return fetch.Response{}, nil
			}
		},
	}

	p := New(exec)
	out, err := p.Parse(context.Background(), "https://www.doubao.com/thread/w0000000000000001", now)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelope(out); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	data := unified.Map(out["data"])
	items := unified.Slice(data["items"])
	if len(items) != 2 {
		t.Fatalf("expected 2 items (1 video + 1 image), got %d", len(items))
	}
	if unified.Str(unified.Map(items[0])["type"]) != "video" || unified.Str(unified.Map(items[1])["type"]) != "image" {
		t.Fatalf("expected video ordered before image in mixed thread")
	}
	vidVariants := unified.Slice(unified.Map(items[0])["variants"])
	if len(vidVariants) != 2 {
		t.Fatalf("expected 2 video variants (higher-pixel 1080p HEVC + 720p H.264), got %d", len(vidVariants))
	}
	coverURL := unified.Str(unified.Map(unified.Map(items[0])["cover"])["url"])
	if !strings.Contains(coverURL, "refreshed-poster") {
		t.Fatalf("expected expired video poster refreshed, got %q", coverURL)
	}
	groups := unified.Slice(data["groups"])
	if len(groups) != 1 || unified.Str(unified.Map(groups[0])["kind"]) != "album" {
		t.Fatalf("expected album group for mixed thread")
	}
}

func TestDoubaoFailClosedCases(t *testing.T) {
	const now = int64(1800000000)

	t.Run("expired_621000008", func(t *testing.T) {
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{
					StatusCode: 200,
					Body:       []byte(`{"code":621000008,"msg":"分享已失效","data":null}`),
				}, nil
			},
		}
		out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000009", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(unified.Map(out["error"])["code"]) != "CONTENT_UNAVAILABLE" {
			t.Fatalf("expected CONTENT_UNAVAILABLE, got %+v", out)
		}
		if len(exec.calls) != 1 {
			t.Fatalf("business error must not trigger extra SSR retry, got %d calls", len(exec.calls))
		}
	})

	t.Run("pure_text_thread_no_media", func(t *testing.T) {
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{
					StatusCode: 200,
					Body:       []byte(`{"code":0,"data":{"share_info":{"share_id":"x00000000000000000000000000000002","share_name":"纯文字对话","share_status":2,"share_biz_type":1},"message_snapshot":{"message_list":[{"user_type":2,"content_block":[{"block_type":10000,"content":"{\"text\":\"你好\"}"}]}]}}}`),
				}, nil
			},
		}
		out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000002", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(unified.Map(out["error"])["code"]) != "NO_MEDIA" {
			t.Fatalf("expected NO_MEDIA, got %+v", out)
		}
	})

	t.Run("c_prefix_degraded_fail_closed", func(t *testing.T) {
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				if req.Method != http.MethodGet || !strings.Contains(req.URL, "/samantha/collection/thread/share") {
					t.Fatalf("unexpected c* request: %s %s", req.Method, req.URL)
				}
				return fetch.Response{
					StatusCode: 200,
					Body:       []byte(`{"code":671010000,"message":"params invalid","data":null}`),
				}, nil
			},
		}
		out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/c0000000000000001", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(unified.Map(out["error"])["code"]) != "CONTENT_UNAVAILABLE" {
			t.Fatalf("expected CONTENT_UNAVAILABLE, got %+v", out)
		}
	})

	t.Run("enterprise_share_blocked", func(t *testing.T) {
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{
					StatusCode: 200,
					Body:       []byte(`{"code":0,"data":{"share_info":{"share_id":"x00000000000000000000000000000003","share_status":2,"share_biz_type":2},"message_snapshot":{"message_list":[]}}}`),
				}, nil
			},
		}
		out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000003", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(unified.Map(out["error"])["code"]) != "UPSTREAM_BLOCKED" {
			t.Fatalf("expected UPSTREAM_BLOCKED, got %+v", out)
		}
	})

	t.Run("reject_non_allowlisted_cdn_host", func(t *testing.T) {
		if got := sanitizeDoubaoMediaURL("https://evil.example.com/img.png"); got != "" {
			t.Fatalf("expected non-allowlisted host rejected, got %q", got)
		}
	})
}

func TestDoubaoSSRFallbackOnL0UpstreamUnavailable(t *testing.T) {
	const now = int64(1800000000)
	chunk := map[string]any{
		"loaderData": map[string]any{
			"share_info": map[string]any{
				"share_id":       "x00000000000000000000000000000008",
				"share_name":     "SSR 回退验证",
				"share_status":   2,
				"share_biz_type": 1,
			},
			"message_snapshot": map[string]any{
				"message_list": []any{
					map[string]any{
						"user_type": 2,
						"content_block": []any{
							map[string]any{
								"block_type": 2074,
								"content": map[string]any{
									"creations": []any{
										map[string]any{
											"type": 1,
											"image": map[string]any{
												"status": 2,
												"key":    "ssr-img-1",
												"image_ori_raw": map[string]any{
													"url":    "https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/ssr.png?x-expires=4102444800",
													"width":  1024,
													"height": 1536,
												},
											},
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
	chunkBytes, _ := json.Marshal(chunk)
	ssrHTML := `<!doctype html><html><body><script data-fn-name="r" data-fn-args='` + string(chunkBytes) + `'></script></body></html>`

	exec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			if strings.Contains(req.URL, "/im/message/share/get") {
				return fetch.Response{StatusCode: 503, Body: []byte("unavailable")}, nil
			}
			if req.Method == http.MethodGet && strings.Contains(req.URL, "/thread/x00000000000000000000000000000008") {
				return fetch.Response{StatusCode: 200, Body: []byte(ssrHTML)}, nil
			}
			t.Fatalf("unexpected request: %s %s", req.Method, req.URL)
			return fetch.Response{}, nil
		},
	}

	out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000008", now)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelope(out); err != nil {
		t.Fatalf("ValidateEnvelope failed: %v", err)
	}
	data := unified.Map(out["data"])
	if unified.Str(data["title"]) != "SSR 回退验证" || len(unified.Slice(data["items"])) != 1 {
		t.Fatalf("unexpected SSR fallback output: %#v", data)
	}
}
