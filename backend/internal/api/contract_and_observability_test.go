package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	yttelemetry "github.com/Brilliant666/DokiTool-Go/backend/internal/telemetry"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

type stubYTDLPSlotSrc struct {
	snap ytengine.SlotStatsSnapshot
}

func (s stubYTDLPSlotSrc) StatsSnapshot() ytengine.SlotStatsSnapshot { return s.snap }

type stubYTHelperStatsSrc struct {
	snap yttelemetry.YouTubeHelperStats
}

func (s stubYTHelperStatsSrc) HelperStatsSnapshot() yttelemetry.YouTubeHelperStats { return s.snap }

func TestHealthzAndRequestIDCorrelationIsolation(t *testing.T) {
	t.Parallel()
	c, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int64
	h, err := New(c, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			calls.Add(1)
			return makeSyntheticEnvelope("douyin", src, now, "", "item-1"), nil
		}),
	}, func() time.Time { return time.Unix(1793448000, 0) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	entry, err := WithAdmissionConfig(h, nil, "caddy", testEdgeKey, DefaultAdmissionConfig())
	if err != nil {
		t.Fatal(err)
	}

	// 1. /healthz works without edge-key headers on GET & HEAD; rejects POST with 405 METHOD_NOT_ALLOWED.
	reqGet := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	reqGet.RemoteAddr = "127.0.0.1:44444"
	recGet := httptest.NewRecorder()
	entry.ServeHTTP(recGet, reqGet)
	if recGet.Code != http.StatusOK || !strings.Contains(recGet.Body.String(), `"status":"ok"`) {
		t.Fatalf("GET /healthz = %d body=%s", recGet.Code, recGet.Body.String())
	}
	if recGet.Header().Get("X-Request-Id") == "" {
		t.Fatal("GET /healthz missing generated X-Request-Id")
	}

	reqHead := httptest.NewRequest(http.MethodHead, "/healthz", nil)
	reqHead.Header.Set("X-Request-Id", "probe-id_1.2")
	recHead := httptest.NewRecorder()
	entry.ServeHTTP(recHead, reqHead)
	if recHead.Code != http.StatusOK || recHead.Body.Len() != 0 || recHead.Header().Get("X-Request-Id") != "probe-id_1.2" {
		t.Fatalf("HEAD /healthz = %d len=%d reqid=%q", recHead.Code, recHead.Body.Len(), recHead.Header().Get("X-Request-Id"))
	}

	reqPost := httptest.NewRequest(http.MethodPost, "/healthz", nil)
	recPost := httptest.NewRecorder()
	entry.ServeHTTP(recPost, reqPost)
	if recPost.Code != http.StatusMethodNotAllowed || recPost.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("POST /healthz = %d Allow=%q", recPost.Code, recPost.Header().Get("Allow"))
	}
	if env, err := unified.Decode(recPost.Body.Bytes()); err != nil || unified.Str(env["code"]) != "METHOD_NOT_ALLOWED" {
		t.Fatalf("POST /healthz envelope = %s", recPost.Body.String())
	}

	// Negative /healthz path & security header checks:
	// - Subpaths and encoded slashes must never match /healthz -> 404 NOT_FOUND.
	// - Spoofed Origin never produces CORS allow header; bogus edge key does not break liveness.
	for _, badPath := range []string{"/healthz/extra", "/healthz%2fextra", "/healthz2"} {
		badReq := httptest.NewRequest(http.MethodGet, badPath, nil)
		badRec := httptest.NewRecorder()
		entry.ServeHTTP(badRec, badReq)
		if badRec.Code != http.StatusNotFound {
			t.Fatalf("GET %s = %d, want 404", badPath, badRec.Code)
		}
		if env, err := unified.Decode(badRec.Body.Bytes()); err != nil || unified.Str(env["code"]) != "NOT_FOUND" {
			t.Fatalf("GET %s envelope = %s", badPath, badRec.Body.String())
		}
	}
	reqCross := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	reqCross.Header.Set("Origin", "https://evil.example")
	reqCross.Header.Set(edgeHeader, "wrong-edge-key")
	recCross := httptest.NewRecorder()
	entry.ServeHTTP(recCross, reqCross)
	if recCross.Code != http.StatusOK || recCross.Header().Get("Access-Control-Allow-Origin") != "" ||
		recCross.Header().Get("Cache-Control") != "no-store" || recCross.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("GET /healthz cross-origin/header check = %d headers=%v", recCross.Code, recCross.Header())
	}

	// 2. Invalid X-Request-Id is never echoed; cached parse responses keep distinct per-request IDs.
	target := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000001")
	r1 := edgeRequest(target, "203.0.113.10")
	r1.Header.Set("X-Request-Id", "bad id with spaces / ;")
	w1 := call(entry, r1)
	if w1.Code != http.StatusOK {
		t.Fatalf("first parse status = %d", w1.Code)
	}
	id1 := w1.Header().Get("X-Request-Id")
	if id1 == "" || strings.ContainsAny(id1, " /;") {
		t.Fatalf("invalid X-Request-Id was not replaced: %q", id1)
	}

	r2 := edgeRequest(target, "203.0.113.11")
	r2.Header.Set("X-Request-Id", "client-trace-2")
	w2 := call(entry, r2)
	if w2.Code != http.StatusOK || calls.Load() != 1 {
		t.Fatalf("second cached parse status=%d calls=%d", w2.Code, calls.Load())
	}
	if got := w2.Header().Get("X-Request-Id"); got != "client-trace-2" || got == id1 {
		t.Fatalf("cached parse X-Request-Id leaked or dropped: got=%q id1=%q", got, id1)
	}
	if strings.Contains(w2.Body.String(), "client-trace-2") || strings.Contains(w2.Body.String(), id1) {
		t.Fatal("X-Request-Id must stay header-only and never pollute JSON body")
	}

	// 3. Short valid X-Request-Id (1..7 chars) and 64-char max match OpenAPI {1,64}; 65-char is regenerated.
	for _, validShort := range []string{"a", "req-1", strings.Repeat("z", 64)} {
		req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
		req.Header.Set("X-Request-Id", validShort)
		rec := httptest.NewRecorder()
		entry.ServeHTTP(rec, req)
		if got := rec.Header().Get("X-Request-Id"); got != validShort {
			t.Fatalf("valid X-Request-Id %q echoed as %q, want exact match", validShort, got)
		}
	}
	tooLong := strings.Repeat("z", 65)
	reqLong := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	reqLong.Header.Set("X-Request-Id", tooLong)
	recLong := httptest.NewRecorder()
	entry.ServeHTTP(recLong, reqLong)
	if got := recLong.Header().Get("X-Request-Id"); got == "" || got == tooLong || len(got) > 64 {
		t.Fatalf("oversized 65-char X-Request-Id not replaced cleanly: %q", got)
	}
}

func TestStaleIfErrorHitsDoNotPolluteColdLatencyOrColdOK(t *testing.T) {
	t.Parallel()
	now := time.Unix(1793448000, 0)
	var nowMu sync.Mutex
	clock := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		now = now.Add(d)
		nowMu.Unlock()
	}

	c, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	var failUpstream atomic.Bool
	h, err := New(c, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			if failUpstream.Load() {
				return unified.ContractError("UPSTREAM_UNAVAILABLE", "上游暂时不可用", true), nil
			}
			return makeSyntheticEnvelope("douyin", src, now, "", "item-stale-1"), nil
		}),
	}, clock, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Configure fast circuit breaker opening (1 failure opens CB for 30s) + 600s stale-if-error window.
	rt := DefaultRuntimeConfig()
	rt.CircuitBreaker.ConsecutiveFailures = 1
	rt.CircuitBreaker.WindowSize = 1
	rt.CircuitBreaker.OpenDuration = 30 * time.Second
	rt.Cache.StaleIfErrorTTL = 600 * time.Second
	if !ApplyRuntimeConfig(nil, h, rt, true, false) {
		t.Fatal("ApplyRuntimeConfig failed")
	}

	target := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000099")
	// 1. Cold OK parse seeds cache (cold_ok = 1, parse_latency_cold_ms count = 1).
	wCold := call(h, httptest.NewRequest(http.MethodGet, target, nil))
	if wCold.Code != http.StatusOK || wCold.Header().Get("X-DokiTool-Cache") != "" {
		t.Fatalf("cold parse = %d cache=%q", wCold.Code, wCold.Header().Get("X-DokiTool-Cache"))
	}

	// 2. Expire fresh cache TTL (> 300s), flip upstream to fail -> singleflight fails & serves stale AND opens CB.
	advance(310 * time.Second)
	failUpstream.Store(true)
	wStale1 := call(h, httptest.NewRequest(http.MethodGet, target, nil))
	if wStale1.Code != http.StatusOK || wStale1.Header().Get("X-DokiTool-Cache") != "stale" {
		t.Fatalf("singleflight stale fallback = %d cache=%q", wStale1.Code, wStale1.Header().Get("X-DokiTool-Cache"))
	}

	// 3. Subsequent request hits open circuit breaker fast stale-if-error path (0 upstream calls, <1ms).
	wStale2 := call(h, httptest.NewRequest(http.MethodGet, target, nil))
	if wStale2.Code != http.StatusOK || wStale2.Header().Get("X-DokiTool-Cache") != "stale" {
		t.Fatalf("circuit-breaker stale fallback = %d cache=%q", wStale2.Code, wStale2.Header().Get("X-DokiTool-Cache"))
	}

	snap := h.Stats().Snapshot()
	if snap.Cache.Total.StaleHits != 2 {
		t.Fatalf("cache.stale_hits = %d, want 2", snap.Cache.Total.StaleHits)
	}
	if snap.Cache.Total.Hits != 0 {
		t.Fatalf("stale fallbacks must not inflate fresh cache.hits: got %d", snap.Cache.Total.Hits)
	}
	if snap.ParseLatencyMS.Total.Count != 3 {
		t.Fatalf("overall parse_latency_ms.total.count = %d, want 3 (1 cold + 2 stale)", snap.ParseLatencyMS.Total.Count)
	}
	if snap.ParseLatencyColdMS.Total.Count != 1 {
		t.Fatalf("parse_latency_cold_ms.total.count = %d, want 1 (stale hits must not dilute cold latency)", snap.ParseLatencyColdMS.Total.Count)
	}
	today := snap.Daily[len(snap.Daily)-1]
	dy := today.ByPlatform["douyin"]
	if dy.OK != 3 || dy.ColdOK != 1 || dy.CacheHits != 0 {
		t.Fatalf("daily douyin stats = %+v, want OK=3 ColdOK=1 CacheHits=0", dy)
	}
}

func TestFinalizeCSRFAndContentTypeAndErrorSemantics(t *testing.T) {
	t.Parallel()
	c, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	h, err := New(c, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, _ string, _ int64) (unified.Object, error) {
			return unified.ContractError("UPSTREAM_INVALID_RESPONSE", "upstream malformed", false), nil
		}),
	}, func() time.Time { return time.Unix(1793448000, 0) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.SetYouTubeHelper(stubHelperFinalizer{status: http.StatusOK})
	h.SetTikTokFinalizer(stubHelperFinalizer{status: http.StatusOK})

	// 1. Cross-site POST to finalize is rejected with 403 FORBIDDEN; non-JSON Content-Type gets 415 UNSUPPORTED_MEDIA_TYPE.
	for _, path := range []string{"/api/youtube/finalize?schema_version=1.0", "/api/tiktok/finalize?schema_version=1.0"} {
		reqCross := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		reqCross.Header.Set("Content-Type", "application/json")
		reqCross.Header.Set("Sec-Fetch-Site", "cross-site")
		recCross := httptest.NewRecorder()
		h.ServeHTTP(recCross, reqCross)
		if recCross.Code != http.StatusForbidden {
			t.Fatalf("%s cross-site status=%d, want 403", path, recCross.Code)
		}
		if env, err := unified.Decode(recCross.Body.Bytes()); err != nil || unified.Str(env["code"]) != "FORBIDDEN" {
			t.Fatalf("%s cross-site body=%s", path, recCross.Body.String())
		}

		reqPlain := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		reqPlain.Header.Set("Content-Type", "text/plain")
		recPlain := httptest.NewRecorder()
		h.ServeHTTP(recPlain, reqPlain)
		if recPlain.Code != http.StatusUnsupportedMediaType {
			t.Fatalf("%s text/plain status=%d, want 415", path, recPlain.Code)
		}
		if env, err := unified.Decode(recPlain.Body.Bytes()); err != nil || unified.Str(env["code"]) != "UNSUPPORTED_MEDIA_TYPE" {
			t.Fatalf("%s text/plain body=%s", path, recPlain.Body.String())
		}

		reqSameOrigin := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		reqSameOrigin.Header.Set("Content-Type", "application/json; charset=utf-8")
		reqSameOrigin.Header.Set("Sec-Fetch-Site", "same-origin")
		recOK := httptest.NewRecorder()
		h.ServeHTTP(recOK, reqSameOrigin)
		if recOK.Code != http.StatusOK {
			t.Fatalf("%s same-origin application/json status=%d, want 200", path, recOK.Code)
		}
	}

	// 2. 502 UPSTREAM_INVALID_RESPONSE must preserve retryable: false; 503 SERVICE_NOT_CONFIGURED omits Retry-After.
	rec502 := httptest.NewRecorder()
	h.ServeHTTP(rec502, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.douyin.com/video/7400000000000000009"), nil))
	if rec502.Code != http.StatusBadGateway {
		t.Fatalf("UPSTREAM_INVALID_RESPONSE status=%d, want 502", rec502.Code)
	}
	env502, err := unified.Decode(rec502.Body.Bytes())
	if err != nil || unified.Map(env502["error"])["retryable"] == true {
		t.Fatalf("502 UPSTREAM_INVALID_RESPONSE unexpectedly marked retryable=true: %s", rec502.Body.String())
	}

	rec503 := httptest.NewRecorder()
	h.ServeHTTP(rec503, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.bilibili.com/video/BV1xx411c7mD"), nil))
	if rec503.Code != http.StatusServiceUnavailable || rec503.Header().Get("Retry-After") != "" {
		t.Fatalf("503 SERVICE_NOT_CONFIGURED status=%d Retry-After=%q, want 503 empty Retry-After", rec503.Code, rec503.Header().Get("Retry-After"))
	}

	// 3. Dedicated error codes for 404 NOT_FOUND and 410 ENDPOINT_GONE.
	rec404 := httptest.NewRecorder()
	h.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/api/does-not-exist", nil))
	if rec404.Code != http.StatusNotFound {
		t.Fatalf("unknown route status=%d, want 404", rec404.Code)
	}
	if env, err := unified.Decode(rec404.Body.Bytes()); err != nil || unified.Str(env["code"]) != "NOT_FOUND" {
		t.Fatalf("404 envelope=%s", rec404.Body.String())
	}

	rec410 := httptest.NewRecorder()
	h.ServeHTTP(rec410, httptest.NewRequest(http.MethodGet, "/api/douyin", nil))
	if rec410.Code != http.StatusGone {
		t.Fatalf("/api/douyin status=%d, want 410", rec410.Code)
	}
	if env, err := unified.Decode(rec410.Body.Bytes()); err != nil || unified.Str(env["code"]) != "ENDPOINT_GONE" {
		t.Fatalf("410 envelope=%s", rec410.Body.String())
	}
}

func TestResolveNonBilibiliAntiAmplificationAndParseCacheReuse(t *testing.T) {
	t.Parallel()
	c, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	var douyinCalls, biliCalls atomic.Int64
	h, err := New(c, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			douyinCalls.Add(1)
			return makeSyntheticEnvelope("douyin", src, now, "", "item-1"), nil
		}),
		"bilibili": AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			biliCalls.Add(1)
			return makeSyntheticEnvelope("bilibili", src, now, "", "p1"), nil
		}),
	}, func() time.Time { return time.Unix(1793448000, 0) }, nil)
	if err != nil {
		t.Fatal(err)
	}

	cfg := DefaultAdmissionConfig()
	cfg.Parse.ClientBurst = 1
	cfg.Parse.ClientRPS = 0.01
	cfg.Parse.QueueSize = 0
	cfg.Resolve.ClientBurst = 5
	cfg.Resolve.ClientRPS = 5
	entry, err := WithAdmissionConfig(h, nil, "caddy", testEdgeKey, cfg)
	if err != nil {
		t.Fatal(err)
	}

	const clientIP = "203.0.113.55"
	dy1 := "https://www.douyin.com/video/7400000000000000101"
	dy2 := "https://www.douyin.com/video/7400000000000000102"

	// 1. Parse dy1 consumes the single publicPool token (calls=1).
	if w := call(entry, edgeRequest("/api/parse?schema_version=1.0&url="+url.QueryEscape(dy1), clientIP)); w.Code != http.StatusOK {
		t.Fatalf("parse dy1 = %d, want 200", w.Code)
	}

	// 2. /api/resolve for dy1 reuses fresh /api/parse cache on zero-slot catalog fast-path (0 upstream calls!).
	wReuse := call(entry, edgeRequest("/api/resolve?schema_version=1.0&item_id=item-1&url="+url.QueryEscape(dy1), clientIP))
	if wReuse.Code != http.StatusOK || douyinCalls.Load() != 1 {
		t.Fatalf("resolve dy1 cache reuse: status=%d calls=%d body=%s", wReuse.Code, douyinCalls.Load(), wReuse.Body.String())
	}

	// 3. Uncached /api/resolve for DIFFERENT douyin video dy2 MUST share publicPool (rate-limited 429, no resolvePool bypass!).
	wBypass := call(entry, edgeRequest("/api/resolve?schema_version=1.0&item_id=item-1&url="+url.QueryEscape(dy2), clientIP))
	if wBypass.Code != http.StatusTooManyRequests {
		t.Fatalf("uncached non-bilibili /api/resolve must share publicPool and hit 429, got %d", wBypass.Code)
	}

	// 4. Bilibili /api/resolve still uses its dedicated resolvePool (succeeds despite publicPool burst exhausted).
	wBili := call(entry, edgeRequest("/api/resolve?schema_version=1.0&item_id=p1&url="+url.QueryEscape("https://www.bilibili.com/video/BV1xx411c7mD"), clientIP))
	if wBili.Code != http.StatusOK || biliCalls.Load() != 1 {
		t.Fatalf("bilibili /api/resolve must still route to resolvePool: status=%d calls=%d", wBili.Code, biliCalls.Load())
	}
}

func TestObservabilityColdLatencyPlatformDailyAndEJSPoolTelemetry(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 5, 14, 0, 0, 0, shanghaiZone)
	c, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	h, err := New(c, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			time.Sleep(15 * time.Millisecond)
			return makeSyntheticEnvelope("douyin", src, now, "", "item-1"), nil
		}),
	}, func() time.Time { return fixedNow }, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.stats.clock = func() time.Time { return fixedNow }
	h.stats.SetRuntimeConfig(RuntimeConfigSnapshot{Version: "test", EJSMode: "pool"})
	h.stats.SetYouTubeEJSSlotSource(stubYTDLPSlotSrc{
		snap: ytengine.SlotStatsSnapshot{Enabled: true, Active: 2, Waiting: 1, ConcurrencyLimit: 4},
	})
	h.stats.SetYouTubeHelperSource(stubYTHelperStatsSrc{
		snap: yttelemetry.YouTubeHelperStats{
			Enabled: true,
			EJSPool: yttelemetry.EJSPoolStats{
				Mode:          "pool",
				MaxWorkers:    4,
				ActiveWorkers: 1,
				IdleWorkers:   2,
				PoolWarmHits:  9,
				PoolCompiles:  3,
			},
		},
	})

	target := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000201")
	// 1 cold miss (~15ms) + 2 fast cache hits (~0ms).
	for i := 0; i < 3; i++ {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("req #%d status=%d", i+1, rec.Code)
		}
	}

	snap := h.Stats().Snapshot()
	if snap.Runtime.EJSMode != "pool" {
		t.Fatalf("runtime.ejs_mode = %q, want pool", snap.Runtime.EJSMode)
	}
	if !snap.YTDLPPools.YouTubeEJS.Enabled || snap.YTDLPPools.YouTubeEJS.Active != 2 || snap.YTDLPPools.YouTubeEJS.ConcurrencyLimit != 4 {
		t.Fatalf("ytdlp_pools.youtube_ejs not wired: %+v", snap.YTDLPPools)
	}
	if !snap.YouTubeHelper.Enabled || snap.YouTubeHelper.EJSPool.PoolWarmHits != 9 {
		t.Fatalf("youtube_helper.ejs_pool missing: %+v", snap.YouTubeHelper)
	}
	if snap.ParseLatencyColdMS.Total.Count != 1 || snap.ParseLatencyColdMS.Total.MaxMS < 10 {
		t.Fatalf("parse_latency_cold_ms should only record the 1 cold miss: %+v", snap.ParseLatencyColdMS)
	}
	today := snap.Daily[len(snap.Daily)-1]
	dy, ok := today.ByPlatform["douyin"]
	if !ok || dy.Total != 3 || dy.OK != 3 || dy.CacheHits != 2 || dy.ColdOK != 1 || dy.ColdP50MS < 10 {
		t.Fatalf("daily per-platform cold/cache breakdown mismatch: ok=%v %+v", ok, dy)
	}

	// Verify atomic save/reload preserves new daily platform cold/cache metrics.
	snapPath := filepath.Join(t.TempDir(), "stats-v2.json")
	if err := h.Stats().SaveSnapshot(snapPath); err != nil {
		t.Fatal(err)
	}
	reloaded := NewStats(func() time.Time { return fixedNow })
	if err := reloaded.LoadSnapshot(snapPath, nil); err != nil {
		t.Fatal(err)
	}
	reloadedToday := reloaded.Snapshot().Daily[DailyStatsWindowDays-1]
	reloadedDY, ok := reloadedToday.ByPlatform["douyin"]
	if !ok || reloadedDY.CacheHits != 2 || reloadedDY.ColdOK != 1 || reloadedDY.ColdP95MS < 10 {
		t.Fatalf("reloaded daily per-platform cold/cache mismatch: ok=%v %+v", ok, reloadedDY)
	}
	raw, err := json.Marshal(snap)
	if err != nil || !strings.Contains(string(raw), `"parse_latency_cold_ms"`) || !strings.Contains(string(raw), `"ejs_pool"`) {
		t.Fatalf("serialized snapshot missing expected observability fields")
	}
}
