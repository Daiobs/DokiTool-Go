package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/shresolver"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type benchStaticAdapter struct {
	payload unified.Object
}

func (a benchStaticAdapter) Parse(_ context.Context, _ string, _ int64) (unified.Object, error) {
	return unified.Clone(a.payload), nil
}

func makeBenchPinterestEnvelope(now int64) unified.Object {
	return unified.FinalizeData(unified.Object{
		"platform":     "pinterest",
		"content_id":   "1890000000000000001",
		"source_url":   "https://www.pinterest.com/pin/1890000000000000001/",
		"title":        "Benchmark Pinterest Video",
		"generated_at": time.Unix(now, 0).UTC().Format("2006-01-02T15:04:05Z"),
		"items": unified.Array{
			unified.Object{
				"id":   "video-1",
				"type": "video",
				"variants": unified.Array{
					unified.Object{
						"id":    "mp4-1080p",
						"label": "1080p MP4",
						"metadata": unified.Object{
							"width":     int64(1920),
							"height":    int64(1080),
							"has_audio": true,
							"container": "mp4",
							"extension": "mp4",
							"mime_type": "video/mp4",
							"evidence":  "upstream",
						},
						"delivery": unified.Object{
							"kind": "file",
							"sources": unified.Array{
								unified.Object{
									"id":     "s1",
									"url":    "https://v1.pinimg.com/videos/mc/720p/bench.mp4",
									"access": "direct",
								},
							},
						},
					},
				},
			},
		},
	}, now)
}

const benchOwnerToken = "dokitool-bench-owner-token-0123456789abcdef"

func newBenchAdmissionServer(b *testing.B, cacheDisabled bool) (http.Handler, *Handler, *shresolver.PullBroker) {
	b.Helper()
	cat, err := catalog.Load()
	if err != nil {
		b.Fatalf("catalog.Load: %v", err)
	}
	now := int64(1796000000)
	env := makeBenchPinterestEnvelope(now)
	noopPublicMedia := func(_ context.Context, _ string, payload unified.Object, _ int64) (unified.Object, error) {
		return payload, nil
	}
	cfg := DefaultCacheConfig()
	cfg.Disabled = cacheDisabled
	h, err := NewWithCacheConfig(cat, map[string]Adapter{
		"pinterest": benchStaticAdapter{payload: env},
	}, func() time.Time { return time.Unix(now, 0) }, noopPublicMedia, cfg)
	if err != nil {
		b.Fatalf("NewWithCacheConfig: %v", err)
	}
	h.SetPublicMediaPlatforms("douyin", "bilibili", "xiaohongshu", "kuaishou", "pipixia", "zuiyou", "weibo")
	broker, err := shresolver.NewPullBroker("bench-secret-token-0123456789abcdef")
	if err != nil {
		b.Fatalf("NewPullBroker: %v", err)
	}
	h.Stats().SetShanghaiSource(broker)
	owner, err := NewOwnerAuth(benchOwnerToken)
	if err != nil {
		b.Fatalf("NewOwnerAuth: %v", err)
	}
	admCfg := DefaultAdmissionConfig()
	admCfg.OwnerConcurrency = 32
	admCfg.Parse.ClientBurst = 5000
	admCfg.Parse.ClientRPS = 10000
	admCfg.Parse.GlobalBurst = 10000
	admCfg.Parse.GlobalRPS = 10000
	admCfg.Parse.ClientConcurrency = 64
	admCfg.Parse.GlobalConcurrency = 64
	admCfg.FastPerPlatformMaxConcurrency = 64
	adm, err := WithAdmissionWithOwner(h, nil, "direct", "", admCfg, owner)
	if err != nil {
		b.Fatalf("WithAdmissionWithOwner: %v", err)
	}
	return adm, h, broker
}

func BenchmarkWarmCacheHitWithPullBroker(b *testing.B) {
	srv, _, _ := newBenchAdmissionServer(b, false)
	target := "/api/parse?schema_version=1.0&platform=all&url=https%3A%2F%2Fwww.pinterest.com%2Fpin%2F1890000000000000001%2F"
	// Warm the cache once.
	warmReq := httptest.NewRequest(http.MethodGet, target, nil)
	warmReq.RemoteAddr = "198.51.100.10:12345"
	warmReq.Header.Set("Authorization", "Bearer "+benchOwnerToken)
	warmRec := httptest.NewRecorder()
	srv.ServeHTTP(warmRec, warmReq)
	if warmRec.Code != http.StatusOK {
		b.Fatalf("warm request failed: %d %s", warmRec.Code, warmRec.Body.String())
	}

	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			req := httptest.NewRequest(http.MethodGet, target, nil)
			req.RemoteAddr = "198.51.100.10:12345"
			req.Header.Set("Authorization", "Bearer "+benchOwnerToken)
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || rec.Header().Get("X-DokiTool-Cache") != "hit" {
				b.Fatalf("expected 200 cache hit, got %d cache=%q", rec.Code, rec.Header().Get("X-DokiTool-Cache"))
			}
		}
	})
}

func BenchmarkUncachedFastParseWithPullBroker(b *testing.B) {
	srv, _, _ := newBenchAdmissionServer(b, true)
	target := "/api/parse?schema_version=1.0&platform=all&url=https%3A%2F%2Fwww.pinterest.com%2Fpin%2F1890000000000000001%2F"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		req.RemoteAddr = "198.51.100.11:12345"
		req.Header.Set("Authorization", "Bearer "+benchOwnerToken)
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("expected 200, got %d %s", rec.Code, rec.Body.String())
		}
	}
}
