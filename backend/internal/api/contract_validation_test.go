package api

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestLoadStrictContractValidationEnv(t *testing.T) {
	cases := []struct {
		raw     string
		want    bool
		wantErr bool
	}{
		{"", false, false},
		{"   ", false, false},
		{"false", false, false},
		{"0", false, false},
		{"off", false, false},
		{"OFF", false, false},
		{"true", true, false},
		{"1", true, false},
		{"on", true, false},
		{"ON", true, false},
		{"invalid", false, true},
	}
	for _, tc := range cases {
		got, err := LoadStrictContractValidation(func(k string) string {
			if k == EnvStrictContractValidation {
				return tc.raw
			}
			return ""
		})
		if (err != nil) != tc.wantErr {
			t.Fatalf("raw=%q: err=%v, wantErr=%v", tc.raw, err, tc.wantErr)
		}
		if err == nil && got != tc.want {
			t.Fatalf("raw=%q: got=%v, want=%v", tc.raw, got, tc.want)
		}
	}
}

func makeValidMultiItemEnvelope(platform, sourceURL string, nowUnix int64, count int) unified.Object {
	items := make(unified.Array, 0, count)
	for i := 1; i <= count; i++ {
		itemID := fmt.Sprintf("item-%03d", i)
		variantID := fmt.Sprintf("v-%03d", i)
		items = append(items, unified.Object{
			"id":    itemID,
			"type":  "video",
			"index": i,
			"title": fmt.Sprintf("Episode %d", i),
			"variants": unified.Array{
				unified.Object{
					"id":         variantID,
					"label":      "1080p",
					"provenance": "original_endpoint",
					"metadata": unified.Object{
						"width":     1920,
						"height":    1080,
						"fps":       30,
						"has_audio": true,
						"mime_type": "video/mp4",
						"container": "mp4",
						"extension": "mp4",
						"evidence":  "probe",
					},
					"delivery": unified.Object{
						"kind": "file",
						"sources": unified.Array{
							unified.Object{
								"url":        fmt.Sprintf("https://cdn.example.com/media/%s.mp4?token=abc%d", itemID, i),
								"access":     "direct",
								"size_bytes": 12345678,
								"expires_at": time.Unix(nowUnix+3600, 0).UTC().Format(time.RFC3339),
							},
						},
					},
				},
			},
		})
	}
	return unified.FinalizeData(unified.Object{
		"platform":        platform,
		"source_url":      sourceURL,
		"title":           "Multi Item Benchmark",
		"default_item_id": "item-001",
		"items":           items,
	}, nowUnix)
}

func TestSinglePassAndStrictContractValidationParity(t *testing.T) {
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	now := time.Unix(1793448000, 0).UTC()
	const sampleURL = "https://www.douyin.com/video/7400000000000000001"

	cases := []struct {
		name           string
		path           string
		parseFn        func(context.Context, string, int64) (unified.Object, error)
		publicMediaFn  PublicMedia
		wantHTTPStatus int
		wantCode       string
	}{
		{
			name: "valid_ok_with_public_media",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				return makeValidMultiItemEnvelope("douyin", src, nowUnix, 3), nil
			},
			publicMediaFn: func(_ context.Context, _ string, payload unified.Object, _ int64) (unified.Object, error) {
				return payload, nil
			},
			wantHTTPStatus: http.StatusOK,
			wantCode:       "OK",
		},
		{
			name: "valid_resolve_item",
			path: "/api/resolve?schema_version=1.0&platform=douyin&item_id=item-002&url=" + sampleURL,
			parseFn: func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				return makeValidMultiItemEnvelope("douyin", src, nowUnix, 3), nil
			},
			publicMediaFn: func(_ context.Context, _ string, payload unified.Object, _ int64) (unified.Object, error) {
				return payload, nil
			},
			wantHTTPStatus: http.StatusOK,
			wantCode:       "OK",
		},
		{
			name: "valid_error_envelope_from_adapter",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, _ string, _ int64) (unified.Object, error) {
				return unified.ContractError("CONTENT_UNAVAILABLE", "作品已删除", false), nil
			},
			wantHTTPStatus: http.StatusNotFound,
			wantCode:       "CONTENT_UNAVAILABLE",
		},
		{
			name: "malformed_error_envelope_from_adapter",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, _ string, _ int64) (unified.Object, error) {
				return unified.Object{"schema_version": "1.0", "code": "CONTENT_UNAVAILABLE", "error": unified.Object{"code": "WRONG"}}, nil
			},
			wantHTTPStatus: http.StatusBadGateway,
			wantCode:       "UPSTREAM_INVALID_RESPONSE",
		},
		{
			name: "valid_error_envelope_from_public_media",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				return makeValidMultiItemEnvelope("douyin", src, nowUnix, 1), nil
			},
			publicMediaFn: func(_ context.Context, _ string, _ unified.Object, _ int64) (unified.Object, error) {
				return unified.ContractError("UPSTREAM_BLOCKED", "受限", true), nil
			},
			wantHTTPStatus: http.StatusForbidden,
			wantCode:       "UPSTREAM_BLOCKED",
		},
		{
			name: "malformed_error_envelope_from_public_media",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				return makeValidMultiItemEnvelope("douyin", src, nowUnix, 1), nil
			},
			publicMediaFn: func(_ context.Context, _ string, _ unified.Object, _ int64) (unified.Object, error) {
				return unified.Object{"schema_version": "1.0", "code": "UPSTREAM_BLOCKED"}, nil
			},
			wantHTTPStatus: http.StatusBadGateway,
			wantCode:       "UPSTREAM_INVALID_RESPONSE",
		},
		{
			name: "malformed_ok_extra_top_level_key",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				env := makeValidMultiItemEnvelope("douyin", src, nowUnix, 1)
				env["leaked_key"] = "bad"
				return env, nil
			},
			wantHTTPStatus: http.StatusBadGateway,
			wantCode:       "UPSTREAM_INVALID_RESPONSE",
		},
		{
			name: "malformed_ok_empty_warnings",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				env := makeValidMultiItemEnvelope("douyin", src, nowUnix, 1)
				env["warnings"] = unified.Array{}
				return env, nil
			},
			wantHTTPStatus: http.StatusBadGateway,
			wantCode:       "UPSTREAM_INVALID_RESPONSE",
		},
		{
			name: "malformed_ok_invalid_source_url",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				env := makeValidMultiItemEnvelope("douyin", src, nowUnix, 1)
				items := unified.Slice(unified.Map(env["data"])["items"])
				variants := unified.Slice(unified.Map(items[0])["variants"])
				sources := unified.Slice(unified.Map(unified.Map(variants[0])["delivery"])["sources"])
				unified.Map(sources[0])["url"] = "javascript:alert(1)"
				return env, nil
			},
			wantHTTPStatus: http.StatusBadGateway,
			wantCode:       "UPSTREAM_INVALID_RESPONSE",
		},
		{
			name: "malformed_ok_public_media_corrupts_header",
			path: "/api/parse?schema_version=1.0&platform=douyin&url=" + sampleURL,
			parseFn: func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				return makeValidMultiItemEnvelope("douyin", src, nowUnix, 1), nil
			},
			publicMediaFn: func(_ context.Context, _ string, payload unified.Object, _ int64) (unified.Object, error) {
				out := unified.Clone(payload)
				out["schema_version"] = "9.9"
				return out, nil
			},
			wantHTTPStatus: http.StatusBadGateway,
			wantCode:       "UPSTREAM_INVALID_RESPONSE",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			runMode := func(strict bool) (int, string, string) {
				cfg := DefaultCacheConfig()
				cfg.Disabled = true
				h, err := NewWithCacheConfig(cat, map[string]Adapter{
					"douyin": AdapterFunc(tc.parseFn),
				}, func() time.Time { return now }, tc.publicMediaFn, cfg)
				if err != nil {
					t.Fatalf("NewWithCacheConfig: %v", err)
				}
				h.SetStrictContractValidation(strict)
				if h.StrictContractValidation() != strict {
					t.Fatalf("StrictContractValidation() = %v, want %v", h.StrictContractValidation(), strict)
				}
				rec := httptest.NewRecorder()
				req := httptest.NewRequest(http.MethodGet, tc.path, nil)
				h.ServeHTTP(rec, req)
				env, err := unified.Decode(rec.Body.Bytes())
				if err != nil {
					t.Fatalf("strict=%v decode response: %v", strict, err)
				}
				if err := unified.ValidateEnvelopeAt(env, now.Unix()); err != nil {
					t.Fatalf("strict=%v emitted envelope failed validation: %v", strict, err)
				}
				return rec.Code, unified.Str(env["code"]), rec.Body.String()
			}

			strictStatus, strictCode, strictBody := runMode(true)
			singleStatus, singleCode, singleBody := runMode(false)

			if strictStatus != tc.wantHTTPStatus || strictCode != tc.wantCode {
				t.Fatalf("strict mode got (%d, %s), want (%d, %s)", strictStatus, strictCode, tc.wantHTTPStatus, tc.wantCode)
			}
			if singleStatus != strictStatus || singleCode != strictCode || singleBody != strictBody {
				t.Fatalf("single-pass mismatch vs strict:\nsingle=(%d %s) %s\nstrict=(%d %s) %s",
					singleStatus, singleCode, singleBody, strictStatus, strictCode, strictBody)
			}
		})
	}
}

// TestSinglePassVsStrictProjectionNormalizationBoundary explicitly documents and
// verifies the intentional C-R1 contract boundary between default single-pass
// egress validation and strict 3-pass validation:
//   - When an adapter emits valid media sources inside a top-level-valid OK
//     envelope but with stale/corrupted derived projection fields (default,
//     default_unavailable_reason, higher_quality_variants, generated_at),
//     strict mode rejects at Pass 1 (HTTP 502) whereas default single-pass lets
//     PublicView recompute canonical projections and validates the final HTTP
//     egress payload unconditionally via ValidateEnvelopeAt (HTTP 200, 100%
//     schema-valid on the wire).
//   - Genuine wire-level contract violations (invalid source URLs, broken
//     metadata, unknown top-level keys) remain rejected identically in both modes.
func TestSinglePassVsStrictProjectionNormalizationBoundary(t *testing.T) {
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	now := time.Unix(1793448000, 0).UTC()
	const sampleURL = "https://www.douyin.com/video/7400000000000000001"

	makeCorruptedProjectionEnvelope := func(src string, nowUnix int64) unified.Object {
		env := makeValidMultiItemEnvelope("douyin", src, nowUnix, 1)
		data := unified.Map(env["data"])
		// Corrupt derived fields that PublicView recomputes deterministically,
		// while keeping all underlying media sources 100% valid.
		data["generated_at"] = "not-a-timestamp"
		item := unified.Map(unified.Slice(data["items"])[0])
		item["default"] = nil
		item["default_unavailable_reason"] = "BOGUS_REASON"
		item["higher_quality_variants"] = unified.Array{
			unified.Object{"variant_id": "nonexistent-variant", "requires": unified.Array{"browser_fetch"}},
		}
		return env
	}

	run := func(strict bool) (int, unified.Object) {
		cfg := DefaultCacheConfig()
		cfg.Disabled = true
		h, err := NewWithCacheConfig(cat, map[string]Adapter{
			"douyin": AdapterFunc(func(_ context.Context, src string, nowUnix int64) (unified.Object, error) {
				return makeCorruptedProjectionEnvelope(src, nowUnix), nil
			}),
		}, func() time.Time { return now }, func(_ context.Context, _ string, payload unified.Object, _ int64) (unified.Object, error) {
			return payload, nil
		}, cfg)
		if err != nil {
			t.Fatalf("NewWithCacheConfig: %v", err)
		}
		h.SetStrictContractValidation(strict)
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&platform=douyin&url="+sampleURL, nil)
		h.ServeHTTP(rec, req)
		env, err := unified.Decode(rec.Body.Bytes())
		if err != nil {
			t.Fatalf("strict=%v decode response: %v", strict, err)
		}
		if err := unified.ValidateEnvelopeAt(env, now.Unix()); err != nil {
			t.Fatalf("strict=%v emitted envelope failed wire validation: %v", strict, err)
		}
		return rec.Code, env
	}

	// 1. Strict 3-pass catches pre-PublicView derived projection drift (502).
	strictStatus, strictEnv := run(true)
	if strictStatus != http.StatusBadGateway || unified.Str(strictEnv["code"]) != "UPSTREAM_INVALID_RESPONSE" {
		t.Fatalf("strict mode got (%d, %s), want (502, UPSTREAM_INVALID_RESPONSE)", strictStatus, unified.Str(strictEnv["code"]))
	}

	// 2. Default single-pass normalizes derived projections via PublicView and emits
	// a strictly valid 200 OK wire envelope with canonical default & generated_at.
	singleStatus, singleEnv := run(false)
	if singleStatus != http.StatusOK || unified.Str(singleEnv["code"]) != "OK" {
		t.Fatalf("single-pass mode got (%d, %s), want (200, OK)", singleStatus, unified.Str(singleEnv["code"]))
	}
	data := unified.Map(singleEnv["data"])
	if gotGen := unified.Str(data["generated_at"]); gotGen != now.Format(time.RFC3339) {
		t.Fatalf("normalized generated_at = %q, want %q", gotGen, now.Format(time.RFC3339))
	}
	item := unified.Map(unified.Slice(data["items"])[0])
	if def := unified.Map(item["default"]); def == nil || unified.Str(def["variant_id"]) != "v-001" {
		t.Fatalf("expected PublicView to restore canonical default variant v-001, got %v", item["default"])
	}
	if item["default_unavailable_reason"] != nil {
		t.Fatalf("expected bogus default_unavailable_reason to be cleared, got %v", item["default_unavailable_reason"])
	}
	if hq := unified.Slice(item["higher_quality_variants"]); len(hq) != 0 {
		t.Fatalf("expected bogus higher_quality_variants to be cleared, got %v", hq)
	}
}

func BenchmarkHandlerExecuteParse100Items(b *testing.B) {
	cat, err := catalog.Load()
	if err != nil {
		b.Fatalf("catalog.Load: %v", err)
	}
	now := time.Unix(1793448000, 0).UTC()
	const sampleURL = "https://www.douyin.com/video/7400000000000000001"
	fixture := makeValidMultiItemEnvelope("douyin", sampleURL, now.Unix(), 100)

	for _, mode := range []struct {
		name   string
		strict bool
	}{
		{"Strict3Pass", true},
		{"SinglePass", false},
	} {
		b.Run(mode.name, func(b *testing.B) {
			cfg := DefaultCacheConfig()
			cfg.Disabled = true
			h, err := NewWithCacheConfig(cat, map[string]Adapter{
				"douyin": AdapterFunc(func(_ context.Context, _ string, _ int64) (unified.Object, error) {
					return fixture, nil
				}),
			}, func() time.Time { return now }, func(_ context.Context, _ string, payload unified.Object, _ int64) (unified.Object, error) {
				return payload, nil
			}, cfg)
			if err != nil {
				b.Fatalf("NewWithCacheConfig: %v", err)
			}
			h.SetStrictContractValidation(mode.strict)
			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				res, _, ok := h.executeParse(ctx, "/api/parse", "douyin", sampleURL, "", false, now)
				if !ok || res.status != http.StatusOK {
					b.Fatalf("unexpected executeParse result: ok=%v status=%d", ok, res.status)
				}
			}
		})
	}
}
