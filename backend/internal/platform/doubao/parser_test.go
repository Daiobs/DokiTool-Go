package doubao

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type stubExecutor struct {
	handler    func(req fetch.Request) (fetch.Response, error)
	ctxHandler func(ctx context.Context, req fetch.Request) (fetch.Response, error)
	calls      []fetch.Request
}

func (s *stubExecutor) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	if req.Policy.AllowedURL != nil && !req.Policy.AllowedURL(req.URL) {
		return fetch.Response{}, fetch.ErrPolicy
	}
	s.calls = append(s.calls, req)
	if s.ctxHandler != nil {
		return s.ctxHandler(ctx, req)
	}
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

func TestDoubaoOver30ItemsTopLevelWarningPassesContractValidation(t *testing.T) {
	const now = int64(1800000000)
	creations := make([]any, 0, 35)
	for i := 1; i <= 35; i++ {
		creations = append(creations, map[string]any{
			"type": 1,
			"image": map[string]any{
				"status": 2,
				"key":    fmt.Sprintf("img-%02d", i),
				"image_ori_raw": map[string]any{
					"url":    fmt.Sprintf("https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/i-%02d.png?x-expires=1896800000", i),
					"width":  1024,
					"height": 1024,
				},
			},
		})
	}
	bodyBytes, _ := json.Marshal(map[string]any{
		"code": 0,
		"data": map[string]any{
			"share_info": map[string]any{"share_id": "x00000000000000000000000000000035", "share_name": "35图分享", "share_status": 2, "share_biz_type": 1},
			"message_snapshot": map[string]any{
				"message_list": []any{
					map[string]any{
						"user_type": 2,
						"content_block": []any{
							map[string]any{"block_type": 2074, "content": map[string]any{"creations": creations}},
						},
					},
				},
			},
		},
	})
	exec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: 200, Body: bodyBytes}, nil
		},
	}
	env, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000035", now)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelopeAt(env, now); err != nil {
		t.Fatalf("ValidateEnvelopeAt failed on >30 items envelope: %v", err)
	}
	pub := unified.PublicView(env, false, now)
	if err := unified.ValidateEnvelopeAt(pub, now); err != nil {
		t.Fatalf("PublicView ValidateEnvelopeAt failed on >30 items envelope: %v", err)
	}
	data := unified.Map(pub["data"])
	if _, leaked := data["warnings"]; leaked {
		t.Fatalf("warnings must not be inside data object")
	}
	if len(unified.Slice(data["items"])) != 30 {
		t.Fatalf("expected 30 capped items, got %d", len(unified.Slice(data["items"])))
	}
	grp := unified.Map(unified.Slice(data["groups"])[0])
	if grp["complete"] != false || grp["total_count"] != int64(35) {
		t.Fatalf("expected group complete=false total_count=35, got %#v", grp)
	}
	warnings := unified.Slice(pub["warnings"])
	if len(warnings) != 1 || unified.Str(unified.Map(warnings[0])["code"]) != "ITEMS_TRUNCATED" {
		t.Fatalf("expected top-level ITEMS_TRUNCATED warning, got %#v", pub["warnings"])
	}
}

func TestDoubaoSameResolutionDefaultDeterminismAndHonestAudio(t *testing.T) {
	const now = int64(1800000000)
	// Choose URLs whose raw hashes would sort HEVC before H.264 if unranked.
	hevcURL := "https://v3-show.douyinvod.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/70000000/hevc_same_res.mp4"
	h264URL := "https://v9-show.douyinvod.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/70000000/h264_same_res.mp4"
	exec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			switch {
			case strings.Contains(req.URL, "/samantha/thread/share/snapshot/get"):
				return fetch.Response{
					StatusCode: 200,
					Body:       []byte(`{"code":0,"data":{"share_info":{"share_id":"w0000000000000099","share_name":"同分辨率双编码","share_status":2,"share_biz_type":1},"message_snapshot":{"message_list":[{"user_type":2,"content_block":[{"block_type":2074,"content":{"creations":[{"type":2,"video":{"status":3,"vid":"v-same-res","duration":5,"video_model":"{\"url_expire\":1799000000}"}}]}}]}]}}}`),
				}, nil
			case req.Method == http.MethodGet && strings.Contains(req.URL, "/thread/w0000000000000099"):
				return fetch.Response{StatusCode: 200, Header: http.Header{"Set-Cookie": {"ttwid=1%7Csynthetic_token%7C1800000000%7Cabcdef; Path=/"}}, Body: []byte("<html></html>")}, nil
			case strings.Contains(req.URL, "/samantha/video/get_play_info"):
				return fetch.Response{
					StatusCode: 200,
					Body: []byte(`{"code":0,"data":{"play_infos":[
						{"main":"` + hevcURL + `","definition":"720p","codec_type":"bytevc1","width":720,"height":1280,"bitrate":1500000,"size":900000},
						{"main":"` + h264URL + `","definition":"720p","codec_type":"h264","width":720,"height":1280,"bitrate":1200000,"size":800000}
					]}}`),
				}, nil
			default:
				t.Fatalf("unexpected request: %s", req.URL)
				return fetch.Response{}, nil
			}
		},
	}
	env, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/w0000000000000099", now)
	if err != nil {
		t.Fatalf("Parse error: %v", err)
	}
	if err := unified.ValidateEnvelopeAt(env, now); err != nil {
		t.Fatalf("ValidateEnvelopeAt failed: %v", err)
	}
	item0 := unified.Map(unified.Slice(unified.Map(env["data"])["items"])[0])
	def := unified.Map(item0["default"])
	if unified.Str(def["url"]) != h264URL {
		t.Fatalf("expected H.264 variant deterministically selected as default, got %q", unified.Str(def["url"]))
	}
	for _, rawV := range unified.Slice(item0["variants"]) {
		meta := unified.Map(unified.Map(rawV)["metadata"])
		if _, exists := meta["has_audio"]; exists {
			t.Fatalf("doubao must not fabricate has_audio, got %#v", meta["has_audio"])
		}
	}
}

func TestDoubaoStreamingSSRNullPlaceholdersAndEnterprisePermission(t *testing.T) {
	const now = int64(1800000000)

	t.Run("leading_null_placeholders_and_gt_inside_quoted_attr_still_extract_payload", func(t *testing.T) {
		chunk1 := `{"loaderData":{"a_placeholder":{"message_snapshot":null,"share_info":null,"shareErrorCode":0}}}`
		chunk2 := `{"loaderData":{"z_real":{"share_info":{"share_id":"x00000000000000000000000000000081","share_name":"A > B 流式块","share_status":2,"share_biz_type":1},"message_snapshot":{"message_list":[{"user_type":2,"content_block":[{"block_type":2074,"content":{"creations":[{"type":1,"image":{"status":2,"key":"k1","image_ori_raw":{"url":"https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/ok.png?x-expires=1896800000","width":1024,"height":1024}}}]}}]}]}}}}`
		html := `<script DATA-FN-ARGS='` + chunk1 + `'></script><script DATA-FN-ARGS='` + chunk2 + `'></script>`
		snap, info, errCode := parseDoubaoSSRHTML(html)
		if snap == nil || info == nil || info.ShareID != "x00000000000000000000000000000081" || errCode != 0 {
			t.Fatalf("expected valid second-chunk snapshot & share_info, got snap=%v info=%+v errCode=%d", snap != nil, info, errCode)
		}
	})

	t.Run("leading_null_share_info_cannot_bypass_enterprise_share_biz_type_2", func(t *testing.T) {
		chunk1 := `{"loaderData":{"a_placeholder":{"share_info":null,"shareErrorCode":0}}}`
		chunk2 := `{"loaderData":{"z_real":{"share_info":{"share_id":"x00000000000000000000000000000082","share_status":2,"share_biz_type":2},"message_snapshot":{"message_list":[{"user_type":2,"content_block":[{"block_type":2074,"content":{"creations":[{"type":1,"image":{"status":2,"key":"k1","image_ori_raw":{"url":"https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-synthetic/secret.png?x-expires=1896800000","width":1024,"height":1024}}}]}}]}]}}}}`
		html := `<script data-fn-args='` + chunk1 + `'></script><script data-fn-args='` + chunk2 + `'></script>`
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				if strings.Contains(req.URL, "/im/message/share/get") {
					return fetch.Response{StatusCode: 503, Body: []byte("temp")}, nil
				}
				return fetch.Response{StatusCode: 200, Body: []byte(html)}, nil
			},
		}
		ctx, getReason := unified.WithFailureReasonTracker(context.Background())
		out, err := New(exec).Parse(ctx, "https://www.doubao.com/thread/x00000000000000000000000000000082", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(unified.Map(out["error"])["code"]) != "UPSTREAM_BLOCKED" || getReason() != unified.FailureReasonContentBoundary {
			t.Fatalf("expected UPSTREAM_BLOCKED + ContentBoundary, got out=%#v reason=%v", out, getReason())
		}
	})

	t.Run("leading_zero_shareErrorCode_propagates_later_621000008_over_l0_503", func(t *testing.T) {
		chunk1 := `{"loaderData":{"a_placeholder":{"shareErrorCode":0}}}`
		chunk2 := `{"loaderData":{"z_real":{"shareErrorCode":621000008}}}`
		html := `<script data-fn-args='` + chunk1 + `'></script><script data-fn-args='` + chunk2 + `'></script>`
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				if strings.Contains(req.URL, "/im/message/share/get") {
					return fetch.Response{StatusCode: 503, Body: []byte("temp")}, nil
				}
				return fetch.Response{StatusCode: 200, Body: []byte(html)}, nil
			},
		}
		out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000083", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(unified.Map(out["error"])["code"]) != "CONTENT_UNAVAILABLE" {
			t.Fatalf("expected SSR terminal CONTENT_UNAVAILABLE propagated over L0 503, got %#v", out)
		}
	})

	t.Run("l0_429_does_not_amplify_to_ssr_and_propagates_retry_after", func(t *testing.T) {
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: 429, Header: http.Header{"Retry-After": {"19"}}}, nil
			},
		}
		out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000084", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if len(exec.calls) != 1 {
			t.Fatalf("HTTP 429 on L0 must not amplify to SSR fallback, got %d calls", len(exec.calls))
		}
		if unified.Str(unified.Map(out["error"])["code"]) != "RATE_LIMITED" || unified.Map(out["error"])["retry_after_seconds"] != 19 {
			t.Fatalf("expected RATE_LIMITED retry_after_seconds=19, got %#v", out)
		}
	})

	t.Run("ssr_429_propagated_over_l0_503", func(t *testing.T) {
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				if strings.Contains(req.URL, "/im/message/share/get") {
					return fetch.Response{StatusCode: 503, Body: []byte("temp")}, nil
				}
				return fetch.Response{StatusCode: 429, Header: http.Header{"Retry-After": {"33"}}}, nil
			},
		}
		out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000085", now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if unified.Str(unified.Map(out["error"])["code"]) != "RATE_LIMITED" || unified.Map(out["error"])["retry_after_seconds"] != 33 {
			t.Fatalf("expected SSR RATE_LIMITED retry_after_seconds=33, got %#v", out)
		}
	})
}

func TestDoubaoEnrichmentBudgetAndContextCancellation(t *testing.T) {
	const now = int64(1800000000)

	t.Run("shared_enrichment_budget_caps_get_play_info_and_refresh_at_12", func(t *testing.T) {
		creations := make([]any, 0, 15)
		for i := 1; i <= 15; i++ {
			creations = append(creations, map[string]any{
				"type": 2,
				"video": map[string]any{
					"status":      3,
					"vid":         fmt.Sprintf("v-%02d", i),
					"duration":    5,
					"video_model": fmt.Sprintf(`{"url_expire":1896800000,"poster_url":"https://p11-flow-imagex-sign.byteimg.com/tos-cn-i/p-%02d.png?x-expires=1896800000","video_list":{"video_1":{"definition":"720p","codec_type":"h264","vwidth":720,"vheight":1280,"main_url":"https://v9-show.douyinvod.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/70000000/v-%02d.mp4"}}}`, i, i),
				},
			})
		}
		l0Body, _ := json.Marshal(map[string]any{
			"code": 0,
			"data": map[string]any{
				"share_info":       map[string]any{"share_id": "x00000000000000000000000000000090", "share_status": 2, "share_biz_type": 1},
				"message_snapshot": map[string]any{"message_list": []any{map[string]any{"user_type": 2, "content_block": []any{map[string]any{"block_type": 2074, "content": map[string]any{"creations": creations}}}}}},
			},
		})
		enrichmentCalls := 0
		exec := &stubExecutor{
			handler: func(req fetch.Request) (fetch.Response, error) {
				switch {
				case strings.Contains(req.URL, "/im/message/share/get"):
					return fetch.Response{StatusCode: 200, Body: l0Body}, nil
				case req.Method == http.MethodGet && strings.Contains(req.URL, "/thread/"):
					return fetch.Response{StatusCode: 200, Header: http.Header{"Set-Cookie": {"ttwid=valid_tok_budget; Path=/"}}, Body: []byte("<html></html>")}, nil
				case strings.Contains(req.URL, "/samantha/video/get_play_info"), strings.Contains(req.URL, "/alice/upload/refresh_file_url"):
					enrichmentCalls++
					return fetch.Response{StatusCode: 200, Body: []byte(`{"code":0,"data":{"play_infos":[]}}`)}, nil
				default:
					t.Fatalf("unexpected request: %s", req.URL)
					return fetch.Response{}, nil
				}
			},
		}
		env, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/x00000000000000000000000000000090", now)
		if err != nil {
			t.Fatalf("Parse error: %v", err)
		}
		if unified.Str(env["code"]) != "OK" {
			t.Fatalf("expected OK, got %#v", env)
		}
		if enrichmentCalls != maxRefreshCalls {
			t.Fatalf("expected enrichment calls strictly capped at %d, got %d", maxRefreshCalls, enrichmentCalls)
		}
	})

	t.Run("enrichment_context_timeout_propagates_instead_of_no_media", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		exec := &stubExecutor{
			ctxHandler: func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
				switch {
				case strings.Contains(req.URL, "/im/message/share/get"):
					// Video with expired SSR stream so formatDoubaoResult would return NO_MEDIA if ctx.Err() were swallowed.
					return fetch.Response{
						StatusCode: 200,
						Body:       []byte(`{"code":0,"data":{"share_info":{"share_id":"x00000000000000000000000000000091","share_status":2,"share_biz_type":1},"message_snapshot":{"message_list":[{"user_type":2,"content_block":[{"block_type":2074,"content":{"creations":[{"type":2,"video":{"status":3,"vid":"v-expired","duration":5,"video_model":"{\"url_expire\":1700000001}"}}]}}]}]}}}`),
					}, nil
				case req.Method == http.MethodGet && strings.Contains(req.URL, "/thread/"):
					return fetch.Response{StatusCode: 200, Header: http.Header{"Set-Cookie": {"ttwid=valid_tok_cancel; Path=/"}}, Body: []byte("<html></html>")}, nil
				case strings.Contains(req.URL, "/samantha/video/get_play_info"):
					cancel()
					return fetch.Response{}, context.Canceled
				default:
					t.Fatalf("unexpected request: %s", req.URL)
					return fetch.Response{}, nil
				}
			},
		}
		_, err := New(exec).Parse(ctx, "https://www.doubao.com/thread/x00000000000000000000000000000091", now)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled propagated (not NO_MEDIA), got %v", err)
		}
	})
}

func TestDoubaoTTWIDValidationSanitizerAndRoutes(t *testing.T) {
	// P1-203-7: strict RFC 6265 cookie-octet + max length validation.
	invalidHeaders := []http.Header{
		{"Set-Cookie": {"ttwid=   ; Path=/"}},
		{"Set-Cookie": {"ttwid=abc\x01def; Path=/"}},
		{"Set-Cookie": {"ttwid=abc def; Path=/"}},
		{"Set-Cookie": {"ttwid=中文token; Path=/"}},
		{"Set-Cookie": {"ttwid=bad\"quote; Path=/"}},
		{"Set-Cookie": {"ttwid=bad,comma; Path=/"}},
		{"Set-Cookie": {"ttwid=bad\\slash; Path=/"}},
		{"Set-Cookie": {"ttwid=" + strings.Repeat("a", maxTTWIDLen+1) + "; Path=/"}},
	}
	for i, h := range invalidHeaders {
		if got := extractTTWIDFromHeaders(h); got != "" {
			t.Fatalf("case %d: expected malformed ttwid rejected, got %q", i, got)
		}
	}
	multiHeader := http.Header{
		"Set-Cookie": {
			"other=1; Path=/",
			"ttwid=bad value; Path=/",
			"ttwid=1%7Cvalid_token_ok%7C1800000000%7Cdeadbeef; Path=/; HttpOnly",
		},
	}
	if got := extractTTWIDFromHeaders(multiHeader); got != "1%7Cvalid_token_ok%7C1800000000%7Cdeadbeef" {
		t.Fatalf("expected valid second ttwid selected, got %q", got)
	}

	// P1-203-3: media sanitizer rejects \, dangling :, .., non-443 port, suffix bypass.
	for _, raw := range []string{
		`https://p3-flow-imagex-sign.byteimg.com/tos-cn-i/a\b.png`,
		"https://p3-flow-imagex-sign.byteimg.com:/a.png",
		"https://p3-flow-imagex-sign.byteimg.com../a.png",
		"https://p3-flow-imagex-sign.byteimg.com:8443/a.png",
		"https://evilbyteimg.com/a.png",
		"https://byteimg.com/a.png",
	} {
		if got := sanitizeDoubaoMediaURL(raw); got != "" {
			t.Fatalf("sanitizeDoubaoMediaURL(%q) = %q, want empty", raw, got)
		}
	}

	// P2 #3: image extension precedence (.webp~...jpeg -> jpg, .jpeg~...png -> png).
	if ext, mime := inferDoubaoImageExtAndMime("https://p3-flow-imagex-sign.byteimg.com/a.webp~tplv-raw.jpeg"); ext != "jpg" || mime != "image/jpeg" {
		t.Fatalf("expected .webp~...jpeg -> jpg, got %s %s", ext, mime)
	}
	if ext, mime := inferDoubaoImageExtAndMime("https://p3-flow-imagex-sign.byteimg.com/a.jpeg~tplv-raw.png"); ext != "png" || mime != "image/png" {
		t.Fatalf("expected .jpeg~...png -> png, got %s %s", ext, mime)
	}

	// d* bookmark prefix route + HTTP 403/404 status mapping.
	exec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			if req.Method != http.MethodPost || !strings.Contains(req.URL, "/samantha/bookmark/dir/share/conversation/get") {
				t.Fatalf("unexpected d* route: %s %s", req.Method, req.URL)
			}
			return fetch.Response{StatusCode: http.StatusNotFound, Body: []byte("not found")}, nil
		},
	}
	out, err := New(exec).Parse(context.Background(), "https://www.doubao.com/thread/d000000000001", 1800000000)
	if err != nil || unified.Str(unified.Map(out["error"])["code"]) != "CONTENT_UNAVAILABLE" {
		t.Fatalf("expected CONTENT_UNAVAILABLE on d* 404, got out=%#v err=%v", out, err)
	}
}

func TestDoubaoNoSnapshotEnterpriseShareClassification(t *testing.T) {
	// P3-203-1 (L0 API path): share_biz_type=2 with message_snapshot=null must return
	// 403 UPSTREAM_BLOCKED enterprise message rather than generic missing-snapshot 404.
	l0Exec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte(`{"code":0,"data":{"message_snapshot":null,"share_info":{"share_biz_type":2,"share_status":2}}}`),
			}, nil
		},
	}
	l0Out, l0Err := New(l0Exec).Parse(context.Background(), "https://www.doubao.com/thread/x1234567890abcdef", 1800000000)
	if l0Err != nil {
		t.Fatalf("L0 no-snapshot enterprise Parse err = %v", l0Err)
	}
	l0ErrObj := unified.Map(l0Out["error"])
	if unified.Str(l0ErrObj["code"]) != "UPSTREAM_BLOCKED" || !strings.Contains(unified.Str(l0ErrObj["message"]), "企业内部内容") {
		t.Fatalf("expected L0 enterprise UPSTREAM_BLOCKED, got %#v", l0Out)
	}

	// P3-203-1 (SSR fallback path): L0 returns 500, SSR contains share_info.share_biz_type=2
	// with no message_snapshot -> must preserve ssrInfo and return enterprise UPSTREAM_BLOCKED.
	ssrExec := &stubExecutor{
		handler: func(req fetch.Request) (fetch.Response, error) {
			if req.Method == http.MethodPost {
				return fetch.Response{StatusCode: http.StatusInternalServerError, Body: []byte("err")}, nil
			}
			html := `<html><script data-fn-args='{"share_info":{"share_biz_type":2,"share_status":2}}'></script></html>`
			return fetch.Response{StatusCode: http.StatusOK, Body: []byte(html)}, nil
		},
	}
	ssrOut, ssrErr := New(ssrExec).Parse(context.Background(), "https://www.doubao.com/thread/x1234567890abcdef", 1800000000)
	if ssrErr != nil {
		t.Fatalf("SSR no-snapshot enterprise Parse err = %v", ssrErr)
	}
	ssrErrObj := unified.Map(ssrOut["error"])
	if unified.Str(ssrErrObj["code"]) != "UPSTREAM_BLOCKED" || !strings.Contains(unified.Str(ssrErrObj["message"]), "企业内部内容") {
		t.Fatalf("expected SSR enterprise UPSTREAM_BLOCKED, got %#v", ssrOut)
	}
}
