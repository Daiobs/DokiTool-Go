package api

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type stubHelperFinalizer struct {
	status int
}

func (s stubHelperFinalizer) Context(context.Context) (unified.Object, int) {
	return unified.Object{"schema_version": unified.SchemaVersion, "code": "OK", "data": unified.Object{}}, http.StatusOK
}

func (s stubHelperFinalizer) Finalize(context.Context, []byte, bool) (unified.Object, int) {
	if s.status == http.StatusOK {
		return unified.Object{"schema_version": unified.SchemaVersion, "code": "OK", "data": unified.Object{}}, http.StatusOK
	}
	return unified.ContractError("INVALID_INPUT", "bad payload", false), s.status
}

func TestClassifyTrafficSourceAndAdmissionObservabilityOnly(t *testing.T) {
	if got := ClassifyTrafficSource("DokiTool-Patrol/1.0"); got != TrafficSourcePatrol {
		t.Fatalf("ClassifyTrafficSource(patrol) = %q, want %q", got, TrafficSourcePatrol)
	}
	if got := ClassifyTrafficSource("DokiTool-ProdSmoke/1.0"); got != TrafficSourceSmoke {
		t.Fatalf("ClassifyTrafficSource(prod-smoke) = %q, want %q", got, TrafficSourceSmoke)
	}
	if got := ClassifyTrafficSource("DokiTool-Stage2BrowserSmoke/1.0"); got != TrafficSourceSmoke {
		t.Fatalf("ClassifyTrafficSource(stage2) = %q, want %q", got, TrafficSourceSmoke)
	}
	if got := ClassifyTrafficSource("Mozilla/5.0 Chrome/131.0"); got != TrafficSourceOrganic {
		t.Fatalf("ClassifyTrafficSource(browser) = %q, want %q", got, TrafficSourceOrganic)
	}

	h, err := New(makeStatsTestCatalog(t), map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, source string, now int64) (unified.Object, error) {
			return makeStatsOKPayload("douyin", source, now), nil
		}),
	}, nil, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	limits := DefaultAdmissionConfig()
	limits.Parse.ClientBurst = 1
	limits.Parse.ClientRPS = 0.01
	limits.Parse.QueueWait = 0
	edgeKey := "0123456789abcdef0123456789abcdef"
	router, err := WithAdmissionWithOwner(h, nil, "caddy", edgeKey, limits, OwnerAuth{})
	if err != nil {
		t.Fatalf("WithAdmission: %v", err)
	}

	sendReq := func(ua, clientIP, rawURL string) int {
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(rawURL), nil)
		req.RemoteAddr = "127.0.0.1:41000"
		req.Header.Set("User-Agent", ua)
		req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		req.Header.Set("X-DokiTool-Client-IP", clientIP)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec.Code
	}

	// Patrol UA must NOT bypass per-IP rate limiting (2nd uncached request from same IP -> 429).
	if code := sendReq("DokiTool-Patrol/1.0", "198.51.100.10", "https://www.douyin.com/video/7400000000000000011"); code != http.StatusOK {
		t.Fatalf("1st patrol req status = %d, want 200", code)
	}
	if code := sendReq("DokiTool-Patrol/1.0", "198.51.100.10", "https://www.douyin.com/video/7400000000000000012"); code != http.StatusTooManyRequests {
		t.Fatalf("2nd patrol req from same IP must hit 429 (no admission bypass), got %d", code)
	}
	if code := sendReq("DokiTool-ProdSmoke/1.0", "198.51.100.11", "https://www.douyin.com/video/7400000000000000013"); code != http.StatusOK {
		t.Fatalf("smoke req status = %d, want 200", code)
	}
	if code := sendReq("Mozilla/5.0", "198.51.100.12", "https://www.douyin.com/video/7400000000000000014"); code != http.StatusOK {
		t.Fatalf("organic req status = %d, want 200", code)
	}

	snap := h.Stats().Snapshot()
	src := snap.Requests.ByTrafficSource
	if src.Organic != 1 || src.Patrol != 2 || src.Smoke != 1 {
		t.Fatalf("by_traffic_source = %+v, want {Organic:1 Patrol:2 Smoke:1}", src)
	}
	if src.Organic+src.Patrol+src.Smoke != snap.Requests.Total {
		t.Fatalf("traffic source sum (%d) != total (%d)", src.Organic+src.Patrol+src.Smoke, snap.Requests.Total)
	}
	today := snap.Daily[len(snap.Daily)-1]
	if today.SyntheticProbeTotal != 3 {
		t.Fatalf("daily synthetic_probe_total = %d, want 3", today.SyntheticProbeTotal)
	}
}

func TestEndpointSignalsParseResolveAndBilibiliExplicitPart(t *testing.T) {
	biliAdapter := AdapterFunc(func(_ context.Context, source string, now int64) (unified.Object, error) {
		if strings.Contains(source, "BV1single1111") {
			return makeSyntheticEnvelope("bilibili", source, now, "", "part-1"), nil
		}
		return makeSyntheticEnvelope("bilibili", source, now, "", "part-1", "part-2"), nil
	})
	h, err := New(makeStatsTestCatalog(t), map[string]Adapter{
		"bilibili": biliAdapter,
		"douyin": AdapterFunc(func(_ context.Context, source string, now int64) (unified.Object, error) {
			return makeStatsOKPayload("douyin", source, now), nil
		}),
	}, nil, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	call := func(target string) {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", target, rec.Code)
		}
	}

	// 1. Bilibili multi-P with explicit ?p=2 (miss) + repeat (cache hit) -> 2 parse_requests, 2 explicit_part, 2 multi_part
	biliPart2 := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.bilibili.com/video/BV1xx411c7mD?p=2")
	call(biliPart2)
	call(biliPart2)

	// 2. Bilibili bare multi-P URL (no ?p=) -> miss + cache hit -> 2 parse_requests, 0 explicit_part, 2 multi_part
	biliBareMulti := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.bilibili.com/video/BV1xx411c7mD")
	call(biliBareMulti)
	call(biliBareMulti)

	// 3. Bilibili single-P bare URL -> 1 parse_request, 0 explicit_part, 0 multi_part
	call("/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.bilibili.com/video/BV1single1111"))

	// 4. Bilibili /api/resolve with ?p=3 -> 1 resolve_request, 1 explicit_part, 1 multi_part
	call("/api/resolve?schema_version=1.0&item_id=part-2&url=" + url.QueryEscape("https://www.bilibili.com/video/BV1xx411c7mD?p=3"))

	// 5. Non-Bilibili URL carrying ?p=2 must NOT count as bilibili_explicit_part_requests or bilibili_multi_part_parses
	call("/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000099?p=2"))

	snap := h.Stats().Snapshot()
	sig := snap.Requests.EndpointSignals
	if sig.ParseRequests != 6 || sig.ResolveRequests != 1 || sig.BilibiliExplicitPartRequests != 3 || sig.BilibiliMultiPartParses != 5 {
		t.Fatalf("endpoint_signals = %+v, want {Parse:6 Resolve:1 BilibiliExplicitPart:3 BilibiliMultiPart:5}", sig)
	}
	if sig.ParseRequests+sig.ResolveRequests != snap.Requests.Total {
		t.Fatalf("parse+resolve (%d) != total (%d)", sig.ParseRequests+sig.ResolveRequests, snap.Requests.Total)
	}
}

func TestFinalizePrecheckRejectionsDoNotIncrementFinalizeCounters(t *testing.T) {
	fixedNow := time.Date(2026, 12, 4, 10, 30, 0, 0, shanghaiZone)
	h, err := New(makeStatsTestCatalog(t), map[string]Adapter{}, func() time.Time { return fixedNow }, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	h.stats.clock = func() time.Time { return fixedNow }

	// 1. Unconfigured endpoints (404) must not increment daily finalize counters.
	for _, path := range []string{"/api/youtube/finalize?schema_version=1.0", "/api/tiktok/finalize?schema_version=1.0"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, bytes.NewReader([]byte(`{}`))))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("unconfigured %s status = %d, want 404", path, rec.Code)
		}
	}

	// 2. Configured endpoints rejecting HTTP pre-checks (405 method, 409 schema_version, 400 oversized body)
	// must NOT increment daily finalize counters.
	h.SetYouTubeHelper(stubHelperFinalizer{status: http.StatusOK})
	h.SetTikTokFinalizer(stubHelperFinalizer{status: http.StatusOK})
	oversized := bytes.Repeat([]byte("a"), 513<<10)
	for _, base := range []string{"/api/youtube/finalize", "/api/tiktok/finalize"} {
		rec405 := httptest.NewRecorder()
		h.ServeHTTP(rec405, httptest.NewRequest(http.MethodGet, base+"?schema_version=1.0", nil))
		if rec405.Code != http.StatusMethodNotAllowed {
			t.Fatalf("GET %s status = %d, want 405", base, rec405.Code)
		}
		rec409 := httptest.NewRecorder()
		h.ServeHTTP(rec409, httptest.NewRequest(http.MethodPost, base, bytes.NewReader([]byte(`{}`))))
		if rec409.Code != http.StatusConflict {
			t.Fatalf("missing schema_version %s status = %d, want 409", base, rec409.Code)
		}
		rec413 := httptest.NewRecorder()
		req413 := httptest.NewRequest(http.MethodPost, base+"?schema_version=1.0", bytes.NewReader(oversized))
		req413.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec413, req413)
		if rec413.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("oversized body %s status = %d, want 413", base, rec413.Code)
		}
	}

	today := h.Stats().Snapshot().Daily[DailyStatsWindowDays-1]
	if today.YouTubeFinalizeOK != 0 || today.YouTubeFinalizeFailed != 0 ||
		today.TikTokFinalizeOK != 0 || today.TikTokFinalizeFailed != 0 {
		t.Fatalf("HTTP/unconfigured pre-check rejections must not increment finalize counters: %+v", today)
	}
}

func TestDailyFinalizeAndSyntheticProbePersistence(t *testing.T) {
	fixedNow := time.Date(2026, 12, 4, 10, 30, 0, 0, shanghaiZone)
	h, err := New(makeStatsTestCatalog(t), map[string]Adapter{}, func() time.Time { return fixedNow }, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	h.stats.clock = func() time.Time { return fixedNow }

	// Record YouTube finalize (1 OK + 1 client 400 ignored + 1 server 502 counted)
	// and TikTok finalize (1 OK + 1 client 400 ignored + 1 forged client 502 ignored + 1 server 504 counted)
	// with ZERO /api/parse requests!
	h.SetYouTubeHelper(stubHelperFinalizer{status: http.StatusOK})
	reqYT1 := httptest.NewRequest(http.MethodPost, "/api/youtube/finalize?schema_version=1.0", bytes.NewReader([]byte(`{}`)))
	reqYT1.Header.Set("Content-Type", "application/json")
	recYT1 := httptest.NewRecorder()
	h.ServeHTTP(recYT1, reqYT1)
	if recYT1.Code != http.StatusOK {
		t.Fatalf("youtube finalize OK status = %d", recYT1.Code)
	}
	h.SetYouTubeHelper(stubHelperFinalizer{status: http.StatusBadRequest})
	reqYT400 := httptest.NewRequest(http.MethodPost, "/api/youtube/finalize?schema_version=1.0", bytes.NewReader([]byte(`{}`)))
	reqYT400.Header.Set("Content-Type", "application/json")
	recYT400 := httptest.NewRecorder()
	h.ServeHTTP(recYT400, reqYT400)
	if recYT400.Code != http.StatusBadRequest {
		t.Fatalf("youtube finalize 400 status = %d", recYT400.Code)
	}
	h.SetYouTubeHelper(stubHelperFinalizer{status: http.StatusBadGateway})
	reqYT2 := httptest.NewRequest(http.MethodPost, "/api/youtube/finalize?schema_version=1.0", bytes.NewReader([]byte(`{}`)))
	reqYT2.Header.Set("Content-Type", "application/json")
	recYT2 := httptest.NewRecorder()
	h.ServeHTTP(recYT2, reqYT2)
	if recYT2.Code != http.StatusBadGateway {
		t.Fatalf("youtube finalize 502 status = %d", recYT2.Code)
	}

	h.SetTikTokFinalizer(stubHelperFinalizer{status: http.StatusOK})
	reqTT1 := httptest.NewRequest(http.MethodPost, "/api/tiktok/finalize?schema_version=1.0", bytes.NewReader([]byte(`{}`)))
	reqTT1.Header.Set("Content-Type", "application/json")
	recTT1 := httptest.NewRecorder()
	h.ServeHTTP(recTT1, reqTT1)
	if recTT1.Code != http.StatusOK {
		t.Fatalf("tiktok finalize OK status = %d", recTT1.Code)
	}
	h.SetTikTokFinalizer(stubHelperFinalizer{status: http.StatusBadRequest})
	reqTT400 := httptest.NewRequest(http.MethodPost, "/api/tiktok/finalize?schema_version=1.0", bytes.NewReader([]byte(`{}`)))
	reqTT400.Header.Set("Content-Type", "application/json")
	recTT400 := httptest.NewRecorder()
	h.ServeHTTP(recTT400, reqTT400)
	if recTT400.Code != http.StatusBadRequest {
		t.Fatalf("tiktok finalize 400 status = %d", recTT400.Code)
	}
	h.SetTikTokFinalizer(stubHelperFinalizer{status: http.StatusBadGateway})
	reqTT502 := httptest.NewRequest(http.MethodPost, "/api/tiktok/finalize?schema_version=1.0", bytes.NewReader([]byte(`{}`)))
	reqTT502.Header.Set("Content-Type", "application/json")
	recTT502 := httptest.NewRecorder()
	h.ServeHTTP(recTT502, reqTT502)
	if recTT502.Code != http.StatusBadGateway {
		t.Fatalf("tiktok finalize 502 status = %d", recTT502.Code)
	}
	h.SetTikTokFinalizer(stubHelperFinalizer{status: http.StatusGatewayTimeout})
	reqTT2 := httptest.NewRequest(http.MethodPost, "/api/tiktok/finalize?schema_version=1.0", bytes.NewReader([]byte(`{}`)))
	reqTT2.Header.Set("Content-Type", "application/json")
	recTT2 := httptest.NewRecorder()
	h.ServeHTTP(recTT2, reqTT2)
	if recTT2.Code != http.StatusGatewayTimeout {
		t.Fatalf("tiktok finalize 504 status = %d", recTT2.Code)
	}

	snapPath := filepath.Join(t.TempDir(), "stats-snapshot.json")
	if err := h.Stats().SaveSnapshot(snapPath); err != nil {
		t.Fatalf("SaveSnapshot: %v", err)
	}

	reloaded := NewStats(func() time.Time { return fixedNow })
	if err := reloaded.LoadSnapshot(snapPath, nil); err != nil {
		t.Fatalf("LoadSnapshot: %v", err)
	}
	snap := reloaded.Snapshot()
	today := snap.Daily[len(snap.Daily)-1]
	if today.YouTubeFinalizeOK != 1 || today.YouTubeFinalizeFailed != 1 {
		t.Fatalf("reloaded daily youtube finalize = (%d, %d), want (1, 1)", today.YouTubeFinalizeOK, today.YouTubeFinalizeFailed)
	}
	if today.TikTokFinalizeOK != 1 || today.TikTokFinalizeFailed != 1 {
		t.Fatalf("reloaded daily tiktok finalize = (%d, %d), want (1, 1)", today.TikTokFinalizeOK, today.TikTokFinalizeFailed)
	}

	// Verify legacy v1 snapshot JSON without new optional fields loads cleanly.
	legacyPath := filepath.Join(t.TempDir(), "legacy-snapshot.json")
	legacyJSON := `{"schema_version":1,"timezone":"Asia/Shanghai","saved_at":"2026-12-04T10:30:00+08:00","daily":[{"date":"2026-12-04","total":5,"ok":4,"failed":1,"cache_hits":2,"shanghai_hits":1,"latency_bins":[0,0,0,0,0,0,0,0,0,0,0],"max_ms":120,"by_platform":{}}],"hourly":[],"dynamic_platforms":[]}`
	if err := os.WriteFile(legacyPath, []byte(legacyJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	legacyStats := NewStats(func() time.Time { return fixedNow })
	if err := legacyStats.LoadSnapshot(legacyPath, nil); err != nil {
		t.Fatalf("LoadSnapshot legacy failed: %v", err)
	}
	legacyToday := legacyStats.Snapshot().Daily[len(legacyStats.Snapshot().Daily)-1]
	if legacyToday.Total != 5 || legacyToday.TikTokFinalizeOK != 0 || legacyToday.SyntheticProbeTotal != 0 {
		t.Fatalf("legacy daily mismatch: %+v", legacyToday)
	}
}
