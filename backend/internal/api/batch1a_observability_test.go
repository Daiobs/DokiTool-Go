package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/bilibili"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/weibo"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/xiaohongshu"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/ytgeneric"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

func TestBatch1A_RSI01_AuthenticatedRolesAttributedAccurately(t *testing.T) {
	now := time.Date(2026, 12, 7, 5, 0, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	if err := cat.Register(catalog.YouTubePlatform()); err != nil {
		t.Fatalf("Register youtube: %v", err)
	}
	fbRow, ok := catalog.ExtraPlatform("facebook")
	if !ok {
		t.Fatalf("ExtraPlatform(facebook) missing")
	}
	if err := cat.Register(fbRow); err != nil {
		t.Fatalf("Register facebook: %v", err)
	}
	h, err := New(cat, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			if strings.Contains(src, "7000000000000000002") {
				return unified.ContractError("UPSTREAM_TIMEOUT", "上游超时", true), nil
			}
			return makeGenericOKPayload("douyin", src, ts, ""), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatalf("New handler: %v", err)
	}
	h.Stats().clock = func() time.Time { return now }

	agentTok := strings.Repeat("b", 40)
	friendTok := strings.Repeat("c", 40)
	ownerTok := strings.Repeat("a", 40)
	cfg := DefaultAdmissionConfig()
	reg := newTestPatrolRegistry(t, ownerTok, agentTok, friendTok)
	adm, err := WithAdmissionWithRegistry(h, nil, "direct", "", cfg, reg)
	if err != nil {
		t.Fatalf("WithAdmissionWithRegistry: %v", err)
	}

	doParse := func(tok, rawURL string) int {
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(rawURL), nil)
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		rec := httptest.NewRecorder()
		adm.ServeHTTP(rec, req)
		return rec.Code
	}

	// 1. Agent cold OK + Agent cold failure + Agent cached hit
	if code := doParse(agentTok, "https://www.douyin.com/video/7000000000000000001"); code != http.StatusOK {
		t.Fatalf("agent cold ok = %d", code)
	}
	if code := doParse(agentTok, "https://www.douyin.com/video/7000000000000000002"); code != http.StatusGatewayTimeout {
		t.Fatalf("agent cold timeout = %d", code)
	}
	if code := doParse(agentTok, "https://www.douyin.com/video/7000000000000000001"); code != http.StatusOK {
		t.Fatalf("agent cached ok = %d", code)
	}
	// 2. Friend cold OK (different URL)
	if code := doParse(friendTok, "https://www.douyin.com/video/7000000000000000003"); code != http.StatusOK {
		t.Fatalf("friend cold ok = %d", code)
	}
	// 3. Owner cold OK (different URL)
	if code := doParse(ownerTok, "https://www.douyin.com/video/7000000000000000004"); code != http.StatusOK {
		t.Fatalf("owner cold ok = %d", code)
	}

	snap := h.Stats().Snapshot()
	if snap.Requests.ByRole.Agent != 3 || snap.Requests.ByRole.Friend != 1 || snap.Requests.ByRole.Owner != 1 {
		t.Fatalf("RSI-01 role misattribution: got %+v, want agent=3 friend=1 owner=1", snap.Requests.ByRole)
	}
}

func TestBatch1A_RSI02_NegativeCacheShieldPreservedAndStatsIsolated(t *testing.T) {
	now := time.Date(2026, 12, 7, 5, 10, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	if err := cat.Register(catalog.YouTubePlatform()); err != nil {
		t.Fatalf("Register youtube: %v", err)
	}
	fbRow, ok := catalog.ExtraPlatform("facebook")
	if !ok {
		t.Fatalf("ExtraPlatform(facebook) missing")
	}
	if err := cat.Register(fbRow); err != nil {
		t.Fatalf("Register facebook: %v", err)
	}
	var blockedCalls atomic.Int32
	var unavailableCalls atomic.Int32
	h, err := New(cat, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, _ int64) (unified.Object, error) {
			if strings.Contains(src, "7000000000000000010") {
				blockedCalls.Add(1)
				return unified.ContractError("UPSTREAM_BLOCKED", "上游拦截", false), nil
			}
			unavailableCalls.Add(1)
			return unified.ContractError("CONTENT_UNAVAILABLE", "作品已删除", false), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatalf("New handler: %v", err)
	}
	h.Stats().clock = func() time.Time { return now }

	ownerTok := strings.Repeat("d", 40)
	cfg := DefaultAdmissionConfig()
	ownerAuth, err := NewOwnerAuth(ownerTok)
	if err != nil {
		t.Fatalf("NewOwnerAuth: %v", err)
	}
	reg := NewAPIKeyRegistryFromOwnerAuth(cfg, ownerAuth)
	adm, err := WithAdmissionWithRegistry(h, nil, "direct", "", cfg, reg)
	if err != nil {
		t.Fatalf("WithAdmissionWithRegistry: %v", err)
	}

	reqOnce := func(rawURL string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(rawURL), nil)
		req.Header.Set("Authorization", "Bearer "+ownerTok)
		rec := httptest.NewRecorder()
		adm.ServeHTTP(rec, req)
		return rec
	}

	// 1. UPSTREAM_BLOCKED: 1 cold miss + 3 negative cache replays within 5s
	blockedURL := "https://www.douyin.com/video/7000000000000000010"
	for i := 0; i < 4; i++ {
		rec := reqOnce(blockedURL)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("blocked req %d status = %d, want 403", i, rec.Code)
		}
		if i > 0 && rec.Header().Get("X-DokiTool-Cache") != "hit" {
			t.Fatalf("blocked req %d expected X-DokiTool-Cache=hit, got %q", i, rec.Header().Get("X-DokiTool-Cache"))
		}
	}
	if blockedCalls.Load() != 1 {
		t.Fatalf("negative cache shield broken for UPSTREAM_BLOCKED: upstream calls=%d, want 1", blockedCalls.Load())
	}

	// 2. CONTENT_UNAVAILABLE: 1 cold miss + 2 negative cache replays within 10s
	unavailURL := "https://www.douyin.com/video/7000000000000000011"
	for i := 0; i < 3; i++ {
		rec := reqOnce(unavailURL)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("unavailable req %d status = %d, want 404", i, rec.Code)
		}
		if i > 0 && rec.Header().Get("X-DokiTool-Cache") != "hit" {
			t.Fatalf("unavailable req %d expected X-DokiTool-Cache=hit, got %q", i, rec.Header().Get("X-DokiTool-Cache"))
		}
	}
	if unavailableCalls.Load() != 1 {
		t.Fatalf("negative cache shield broken for CONTENT_UNAVAILABLE: upstream calls=%d, want 1", unavailableCalls.Load())
	}

	snap := h.Stats().Snapshot()
	// Positive cache hits MUST remain 0; negative_hits MUST be 5 (3 + 2).
	if snap.Cache.Total.Hits != 0 {
		t.Fatalf("negative cache hits inflated positive cache.total.hits: got %d, want 0", snap.Cache.Total.Hits)
	}
	if snap.Cache.Total.NegativeHits != 5 {
		t.Fatalf("cache.total.negative_hits = %d, want 5", snap.Cache.Total.NegativeHits)
	}
	today := snap.Daily[len(snap.Daily)-1]
	if today.CacheHits != 0 {
		t.Fatalf("negative cache hits inflated daily.cache_hits: got %d, want 0", today.CacheHits)
	}
	dyDay := today.ByPlatform["douyin"]
	if dyDay.CacheHits != 0 {
		t.Fatalf("negative cache hits inflated daily.by_platform[douyin].cache_hits: got %d, want 0", dyDay.CacheHits)
	}
	if dyDay.NegativeCacheBlocked != 3 {
		t.Fatalf("daily.by_platform[douyin].negative_cache_blocked = %d, want 3", dyDay.NegativeCacheBlocked)
	}
	if dyDay.ByCode["UPSTREAM_BLOCKED"] != 4 || dyDay.ByCode["CONTENT_UNAVAILABLE"] != 3 {
		t.Fatalf("raw audit ledger mismatch: %+v", dyDay.ByCode)
	}
	if len(snap.APIKeys) != 1 || snap.APIKeys[0].CacheHits != 0 {
		t.Fatalf("negative cache inflated api_keys[].cache_hits: %+v", snap.APIKeys)
	}
	// Mutually exclusive failure attribution: 1 real upstream_failure + 1 content_boundary + 5 negative_cache_hit = 7 failed
	fa := snap.Requests.FailureAttribution
	if fa.UpstreamFailure != 1 || fa.ContentBoundary != 1 || fa.NegativeCacheHit != 5 {
		t.Fatalf("unexpected failure_attribution: %+v (want upstream_failure=1 content_boundary=1 negative_cache_hit=5)", fa)
	}
}

func TestBatch1A_RSI03_UncacheableClientCancelDoesNotRecordUpstreamFailure(t *testing.T) {
	now := time.Date(2026, 12, 7, 5, 20, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	if err := cat.Register(catalog.YouTubePlatform()); err != nil {
		t.Fatalf("Register youtube: %v", err)
	}
	fbRow, ok := catalog.ExtraPlatform("facebook")
	if !ok {
		t.Fatalf("ExtraPlatform(facebook) missing")
	}
	if err := cat.Register(fbRow); err != nil {
		t.Fatalf("Register facebook: %v", err)
	}
	started := make(chan struct{})
	h, err := New(cat, map[string]Adapter{
		"weibo": AdapterFunc(func(ctx context.Context, _ string, _ int64) (unified.Object, error) {
			close(started)
			<-ctx.Done()
			return nil, ctx.Err()
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatalf("New handler: %v", err)
	}
	h.Stats().clock = func() time.Time { return now }

	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://weibo.com/123456789/AbCdEfGhI"), nil).WithContext(ctx)
	rec := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		defer close(done)
		h.ServeHTTP(rec, req)
	}()
	<-started
	cancel()
	<-done

	snap := h.Stats().Snapshot()
	if snap.Requests.Total != 0 {
		t.Fatalf("canceled uncacheable request recorded telemetry: total=%d cells=%+v", snap.Requests.Total, snap.Requests.ByPlatformCodeChannel)
	}
	if snap.Requests.FailureAttribution.UpstreamFailure != 0 {
		t.Fatalf("canceled uncacheable request inflated upstream_failure: %+v", snap.Requests.FailureAttribution)
	}
}

type staticFetchExecutor struct {
	fn func(ctx context.Context, req fetch.Request) (fetch.Response, error)
}

func (s staticFetchExecutor) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	return s.fn(ctx, req)
}

type stubWAFExtractor struct {
	err *ytengine.Error
}

func (s stubWAFExtractor) Enabled() bool { return true }
func (s stubWAFExtractor) Extract(context.Context, string) (*ytengine.Info, error) {
	return nil, s.err
}

func TestBatch1A_RSI04_CircuitBreakerAndStaleFallbackPreciseWAFvsContentBoundary(t *testing.T) {
	baseNow := time.Date(2026, 12, 7, 5, 30, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	if err := cat.Register(catalog.YouTubePlatform()); err != nil {
		t.Fatalf("Register youtube: %v", err)
	}
	fbRow, ok := catalog.ExtraPlatform("facebook")
	if !ok {
		t.Fatalf("ExtraPlatform(facebook) missing")
	}
	if err := cat.Register(fbRow); err != nil {
		t.Fatalf("Register facebook: %v", err)
	}

	// 1. Bilibili -101 / -403 (single-video login/permission) MUST keep frozen 503 wire output,
	//    MUST NOT trip global circuit breaker, MUST attribute to content_boundary & content_boundary_unavailable.
	t.Run("bilibili-single-video-permission-never-trips-breaker", func(t *testing.T) {
		biliParser := bilibili.New(staticFetchExecutor{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{
					StatusCode: http.StatusOK,
					URL:        req.URL,
					Body:       []byte(`{"code":-101,"message":"账号未登录"}`),
				}, nil
			},
		})
		ytCat, err := catalog.Load()
		if err != nil {
			t.Fatalf("catalog.Load: %v", err)
		}
		if err := ytCat.Register(catalog.YouTubePlatform()); err != nil {
			t.Fatalf("Register youtube: %v", err)
		}
		h, err := New(ytCat, map[string]Adapter{"bilibili": biliParser}, func() time.Time { return baseNow }, nil)
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		h.Stats().clock = func() time.Time { return baseNow }
		cfg := DefaultRuntimeConfig()
		cfg.CircuitBreaker.ConsecutiveFailures = 2
		cfg.CircuitBreaker.WindowSize = 4
		ApplyRuntimeConfig(nil, h, cfg, false, false)

		for i := 0; i < 4; i++ {
			u := "https://www.bilibili.com/video/BV123456789" + string(rune('a'+i))
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u), nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadGateway {
				t.Fatalf("req %d status = %d, want frozen 502 (UPSTREAM_UNAVAILABLE)", i, rec.Code)
			}
		}
		if h.cb.IsOpen("bilibili", baseNow) {
			t.Fatalf("bilibili -101 single-video login restriction falsely tripped global circuit breaker!")
		}
		snap := h.Stats().Snapshot()
		if snap.Requests.FailureAttribution.ContentBoundary != 4 || snap.Requests.FailureAttribution.UpstreamFailure != 0 {
			t.Fatalf("unexpected attribution for bilibili -101: %+v", snap.Requests.FailureAttribution)
		}
		biliDay := snap.Daily[len(snap.Daily)-1].ByPlatform["bilibili"]
		if biliDay.ContentBoundaryUnavailable != 4 {
			t.Fatalf("expected content_boundary_unavailable=4, got %+v", biliDay)
		}
	})

	// 2. Bilibili -412 WAF MUST trip circuit breaker cleanly.
	t.Run("bilibili-412-waf-trips-breaker", func(t *testing.T) {
		biliParser := bilibili.New(staticFetchExecutor{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{
					StatusCode: http.StatusPreconditionFailed,
					URL:        req.URL,
					Body:       []byte(`{"code":-412,"message":"风控拦截"}`),
				}, nil
			},
		})
		ytCat, err := catalog.Load()
		if err != nil {
			t.Fatalf("catalog.Load: %v", err)
		}
		if err := ytCat.Register(catalog.YouTubePlatform()); err != nil {
			t.Fatalf("Register youtube: %v", err)
		}
		h, err := New(ytCat, map[string]Adapter{"bilibili": biliParser}, func() time.Time { return baseNow }, nil)
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		cfg := DefaultRuntimeConfig()
		cfg.CircuitBreaker.ConsecutiveFailures = 2
		cfg.CircuitBreaker.WindowSize = 4
		ApplyRuntimeConfig(nil, h, cfg, false, false)

		for i := 0; i < 2; i++ {
			u := "https://www.bilibili.com/video/BV123456788" + string(rune('a'+i))
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u), nil)
			h.ServeHTTP(httptest.NewRecorder(), req)
		}
		if !h.cb.IsOpen("bilibili", baseNow) {
			t.Fatalf("bilibili -412 WAF failed to trip circuit breaker")
		}
	})

	// 3. Xiaohongshu missing xsec_token 403 MUST NOT trip circuit breaker and attributes to content_boundary.
	t.Run("xiaohongshu-missing-xsec-token-403-never-trips-breaker", func(t *testing.T) {
		xhsParser := xiaohongshu.New(staticFetchExecutor{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{StatusCode: http.StatusForbidden, URL: req.URL, Body: []byte("forbidden")}, nil
			},
		})
		ytCat, err := catalog.Load()
		if err != nil {
			t.Fatalf("catalog.Load: %v", err)
		}
		if err := ytCat.Register(catalog.YouTubePlatform()); err != nil {
			t.Fatalf("Register youtube: %v", err)
		}
		h, err := New(ytCat, map[string]Adapter{"xiaohongshu": xhsParser}, func() time.Time { return baseNow }, nil)
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		h.Stats().clock = func() time.Time { return baseNow }
		cfg := DefaultRuntimeConfig()
		cfg.CircuitBreaker.ConsecutiveFailures = 2
		ApplyRuntimeConfig(nil, h, cfg, false, false)

		for i := 0; i < 3; i++ {
			u := "https://www.xiaohongshu.com/explore/65a1b2c3d4e5f60718293a0" + string(rune('1'+i))
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u), nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("xhs missing token req %d status=%d, want 403", i, rec.Code)
			}
		}
		if h.cb.IsOpen("xiaohongshu", baseNow) {
			t.Fatalf("xiaohongshu missing xsec_token 403 falsely tripped global circuit breaker!")
		}
		snap := h.Stats().Snapshot()
		if snap.Requests.FailureAttribution.ContentBoundary != 3 || snap.Requests.FailureAttribution.UpstreamFailure != 0 {
			t.Fatalf("unexpected xhs missing-token attribution: %+v", snap.Requests.FailureAttribution)
		}
		xhsDay := snap.Daily[len(snap.Daily)-1].ByPlatform["xiaohongshu"]
		if xhsDay.ContentBoundaryBlocked != 3 {
			t.Fatalf("expected xhs content_boundary_blocked=3, got %+v", xhsDay)
		}
	})

	// 4. Weibo ok == -100 login wall MUST NOT trip circuit breaker and attributes to content_boundary.
	t.Run("weibo-login-wall-never-trips-breaker", func(t *testing.T) {
		wbParser := weibo.New(staticFetchExecutor{
			fn: func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				return fetch.Response{
					StatusCode: http.StatusOK,
					URL:        req.URL,
					Body:       []byte(`{"ok":-100,"url":"https://weibo.com/login.php?url=test"}`),
				}, nil
			},
		})
		ytCat, err := catalog.Load()
		if err != nil {
			t.Fatalf("catalog.Load: %v", err)
		}
		if err := ytCat.Register(catalog.YouTubePlatform()); err != nil {
			t.Fatalf("Register youtube: %v", err)
		}
		h, err := New(ytCat, map[string]Adapter{"weibo": wbParser}, func() time.Time { return baseNow }, nil)
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		h.Stats().clock = func() time.Time { return baseNow }
		cfg := DefaultRuntimeConfig()
		cfg.CircuitBreaker.ConsecutiveFailures = 2
		ApplyRuntimeConfig(nil, h, cfg, false, false)

		for i := 0; i < 3; i++ {
			u := "https://weibo.com/123456789/AbCdEfGh" + string(rune('1'+i))
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u), nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("weibo login wall req %d status=%d, want 403", i, rec.Code)
			}
		}
		if h.cb.IsOpen("weibo", baseNow) {
			t.Fatalf("weibo login wall falsely tripped circuit breaker!")
		}
		snap := h.Stats().Snapshot()
		if snap.Requests.FailureAttribution.ContentBoundary != 3 || snap.Requests.FailureAttribution.UpstreamFailure != 0 {
			t.Fatalf("unexpected weibo login attribution: %+v", snap.Requests.FailureAttribution)
		}
		wbDay := snap.Daily[len(snap.Daily)-1].ByPlatform["weibo"]
		if wbDay.ContentBoundaryBlocked != 3 {
			t.Fatalf("expected weibo content_boundary_blocked=3, got %+v", wbDay)
		}
	})

	// 5. Unambiguous PlatformWAF (Cloudflare / captcha, wire non-retryable UPSTREAM_BLOCKED)
	//    MUST trigger stale-if-error AND trip global circuit breaker!
	t.Run("platform-waf-non-retryable-trips-breaker-and-serves-stale", func(t *testing.T) {
		curNow := baseNow
		var returnWAF atomic.Bool
		ytCat, err := catalog.Load()
		if err != nil {
			t.Fatalf("catalog.Load: %v", err)
		}
		if err := ytCat.Register(catalog.YouTubePlatform()); err != nil {
			t.Fatalf("Register youtube: %v", err)
		}
		h, err := New(ytCat, map[string]Adapter{
			"youtube": AdapterFunc(func(ctx context.Context, src string, ts int64) (unified.Object, error) {
				if returnWAF.Load() {
					unified.MarkPlatformWAFFailure(ctx)
					return unified.ContractError("UPSTREAM_BLOCKED", "上游触发人机验证或风控拦截，暂无法无凭据解析", false), nil
				}
				return makeGenericOKPayload("youtube", src, ts, ""), nil
			}),
		}, func() time.Time { return curNow }, nil)
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		h.Stats().clock = func() time.Time { return curNow }
		cfg := DefaultRuntimeConfig()
		cfg.CircuitBreaker.ConsecutiveFailures = 2
		cfg.Cache.YouTubeParseTTL = 60 * time.Second
		cfg.Cache.StaleIfErrorTTL = 600 * time.Second
		ApplyRuntimeConfig(nil, h, cfg, false, false)

		// Warm cache for URL 1
		u1 := "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
		recWarm := httptest.NewRecorder()
		h.ServeHTTP(recWarm, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u1), nil))
		if recWarm.Code != http.StatusOK {
			t.Fatalf("warm youtube status=%d", recWarm.Code)
		}

		// Advance past fresh TTL (60s) into stale-if-error window (120s) and flip upstream to Cloudflare WAF
		curNow = baseNow.Add(120 * time.Second)
		returnWAF.Store(true)

		// 1st WAF hit on u1 -> MUST serve stale fallback!
		recStale := httptest.NewRecorder()
		h.ServeHTTP(recStale, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u1), nil))
		if recStale.Code != http.StatusOK || recStale.Header().Get("X-DokiTool-Cache") != "stale" {
			t.Fatalf("expected stale-if-error on PlatformWAF, got status=%d cache=%q", recStale.Code, recStale.Header().Get("X-DokiTool-Cache"))
		}

		// 2nd WAF hit on uncached u2 -> MUST trip youtube circuit breaker!
		u2 := "https://www.youtube.com/watch?v=9bZkp7q19f0"
		recWAF2 := httptest.NewRecorder()
		h.ServeHTTP(recWAF2, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u2), nil))
		if recWAF2.Code != http.StatusForbidden {
			t.Fatalf("expected 403 on 2nd WAF hit, got %d", recWAF2.Code)
		}
		if !h.cb.IsOpen("youtube", curNow) {
			t.Fatalf("expected PlatformWAF to trip youtube circuit breaker after 2 consecutive hits")
		}
	})

	// 6. Anti-SSRF SecurityRejected (ytgeneric / ytengine) MUST NOT trip breaker & attributes to security_rejected.
	t.Run("ssrf-security-rejected-never-trips-breaker-and-decoupled-from-upstream-failure", func(t *testing.T) {
		gen := ytgeneric.NewGenericNamed(stubWAFExtractor{
			err: &ytengine.Error{
				Code:          ytengine.CodeUpstreamBlocked,
				Message:       "目标地址解析到受限网络，已拒绝访问",
				Retryable:     false,
				FailureReason: unified.FailureReasonSecurityRejected,
				Extractor:     "Dailymotion",
			},
		}, nil, nil)
		ytCat, err := catalog.Load()
		if err != nil {
			t.Fatalf("catalog.Load: %v", err)
		}
		if err := ytCat.Register(catalog.YouTubePlatform()); err != nil {
			t.Fatalf("Register youtube: %v", err)
		}
		h, err := New(ytCat, map[string]Adapter{}, func() time.Time { return baseNow }, nil)
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		h.Stats().clock = func() time.Time { return baseNow }
		h.SetGenericAdapter(gen)
		cfg := DefaultRuntimeConfig()
		cfg.CircuitBreaker.ConsecutiveFailures = 2
		ApplyRuntimeConfig(nil, h, cfg, false, false)

		for i := 0; i < 3; i++ {
			u := "https://www.dailymotion.com/video/x8abc0" + string(rune('1'+i))
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u), nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("ssrf req %d status=%d, want 403", i, rec.Code)
			}
		}
		if h.cb.IsOpen(PlatformGeneric, baseNow) {
			t.Fatalf("anti-SSRF rejection falsely tripped generic circuit breaker!")
		}
		snap := h.Stats().Snapshot()
		if snap.Requests.FailureAttribution.SecurityRejected != 3 || snap.Requests.FailureAttribution.UpstreamFailure != 0 {
			t.Fatalf("unexpected SSRF attribution: %+v", snap.Requests.FailureAttribution)
		}
		dmDay := snap.Daily[len(snap.Daily)-1].ByPlatform["dailymotion"]
		if dmDay.SecurityRejectedBlocked != 3 {
			t.Fatalf("expected security_rejected_blocked=3, got %+v", dmDay)
		}
	})
}

func TestBatch1A_RSI05_PlatformDisabledAndServiceNotConfiguredDecoupled(t *testing.T) {
	now := time.Date(2026, 12, 7, 5, 40, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	if err := cat.Register(catalog.YouTubePlatform()); err != nil {
		t.Fatalf("Register youtube: %v", err)
	}
	fbRow, ok := catalog.ExtraPlatform("facebook")
	if !ok {
		t.Fatalf("ExtraPlatform(facebook) missing")
	}
	if err := cat.Register(fbRow); err != nil {
		t.Fatalf("Register facebook: %v", err)
	}
	h, err := New(cat, map[string]Adapter{
		"facebook": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			return makeGenericOKPayload("facebook", src, ts, ""), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	h.Stats().clock = func() time.Time { return now }

	cfg := DefaultRuntimeConfig()
	cfg.CircuitBreaker.DisabledPlatforms = []string{"facebook"}
	ApplyRuntimeConfig(nil, h, cfg, false, false)

	// 1. Disabled platform -> platform_disabled (NOT upstream_failure)
	reqDis := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.facebook.com/watch/?v=1234567890"), nil)
	recDis := httptest.NewRecorder()
	h.ServeHTTP(recDis, reqDis)
	if recDis.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled facebook status=%d, want 503", recDis.Code)
	}

	// 2. Unconfigured platform (youtube adapter omitted) -> service_unconfigured (NOT upstream_failure)
	reqUnconf := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), nil)
	recUnconf := httptest.NewRecorder()
	h.ServeHTTP(recUnconf, reqUnconf)
	if recUnconf.Code != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured youtube status=%d, want 503", recUnconf.Code)
	}

	snap := h.Stats().Snapshot()
	fa := snap.Requests.FailureAttribution
	if fa.PlatformDisabled != 1 || fa.ServiceUnconfigured != 1 || fa.UpstreamFailure != 0 {
		t.Fatalf("unexpected RSI-05 attribution: %+v", fa)
	}
	today := snap.Daily[len(snap.Daily)-1]
	if today.ByPlatform["facebook"].PlatformDisabled != 1 {
		t.Fatalf("expected facebook daily platform_disabled=1, got %+v", today.ByPlatform["facebook"])
	}
	if today.ByPlatform["youtube"].ByCode["SERVICE_NOT_CONFIGURED"] != 1 {
		t.Fatalf("expected youtube SERVICE_NOT_CONFIGURED=1, got %+v", today.ByPlatform["youtube"])
	}
}

func TestBatch1A_StatsPersistenceRoundTripClampingAndLegacyV1Compat(t *testing.T) {
	now := time.Date(2026, 12, 7, 5, 50, 0, 0, time.UTC)
	st := NewStats(func() time.Time { return now })

	st.recordParseWithMeta("weibo", "UPSTREAM_BLOCKED", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		failureAttr:   failureAttrContentBoundary,
	}, 20*time.Millisecond)
	st.recordParseWithMeta("dailymotion", "UPSTREAM_BLOCKED", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		failureAttr:   failureAttrSecurityRejected,
	}, 15*time.Millisecond)
	st.recordCachedParseWithMeta("douyin", "", "UPSTREAM_BLOCKED", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
	}, 1*time.Millisecond)
	st.recordParseWithMeta("facebook", "UPSTREAM_UNAVAILABLE", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		failureAttr:   failureAttrPlatformDisabled,
	}, 2*time.Millisecond)
	st.recordParseWithMeta("bilibili", "UPSTREAM_UNAVAILABLE", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		failureAttr:   failureAttrContentBoundary,
	}, 30*time.Millisecond)

	snapPath := filepath.Join(t.TempDir(), "batch1a-stats.json")
	if err := st.SaveSnapshot(snapPath); err != nil {
		t.Fatalf("SaveSnapshot: %v", err)
	}
	reloaded := NewStats(func() time.Time { return now })
	if err := reloaded.LoadSnapshot(snapPath, nil); err != nil {
		t.Fatalf("LoadSnapshot: %v", err)
	}
	reToday := reloaded.Snapshot().Daily[len(reloaded.Snapshot().Daily)-1]
	if reToday.ByPlatform["weibo"].ContentBoundaryBlocked != 1 {
		t.Fatalf("reloaded weibo content_boundary_blocked mismatch: %+v", reToday.ByPlatform["weibo"])
	}
	if reToday.ByPlatform["douyin"].NegativeCacheBlocked != 1 || reToday.ByPlatform["douyin"].CacheHits != 0 {
		t.Fatalf("reloaded douyin negative_cache_blocked mismatch: %+v", reToday.ByPlatform["douyin"])
	}
	if reToday.ByPlatform["facebook"].PlatformDisabled != 1 {
		t.Fatalf("reloaded facebook platform_disabled mismatch: %+v", reToday.ByPlatform["facebook"])
	}
	if reToday.ByPlatform["bilibili"].ContentBoundaryUnavailable != 1 {
		t.Fatalf("reloaded bilibili content_boundary_unavailable mismatch: %+v", reToday.ByPlatform["bilibili"])
	}

	// Verify strict clamping on tampered snapshot JSON where attribution subsets exceed by_code counts
	tamperedDoc := map[string]any{
		"schema_version": 1,
		"timezone":       "Asia/Shanghai",
		"saved_at":       now.Format(time.RFC3339),
		"daily": []map[string]any{{
			"date":          reToday.Date,
			"total":         3,
			"ok":            0,
			"failed":        3,
			"cache_hits":    0,
			"shanghai_hits": 0,
			"latency_bins":  [11]uint64{3},
			"max_ms":        10,
			"by_platform": map[string]any{
				"douyin": map[string]any{
					"total":                        3,
					"ok":                           0,
					"failed":                       3,
					"by_code":                      map[string]uint64{"UPSTREAM_BLOCKED": 2, "UPSTREAM_UNAVAILABLE": 1},
					"egress_restricted":            1,
					"content_boundary_blocked":     5,
					"security_rejected_blocked":    5,
					"negative_cache_blocked":       5,
					"platform_disabled":            4,
					"content_boundary_unavailable": 4,
					"latency_bins":                 [11]uint64{3},
					"max_ms":                       10,
				},
			},
		}},
		"hourly":            []any{},
		"dynamic_platforms": []string{},
	}
	rawTampered, _ := json.Marshal(tamperedDoc)
	tamperedPath := filepath.Join(t.TempDir(), "tampered-v1.json")
	if err := os.WriteFile(tamperedPath, rawTampered, 0o600); err != nil {
		t.Fatalf("write tampered: %v", err)
	}
	clamped := NewStats(func() time.Time { return now })
	if err := clamped.LoadSnapshot(tamperedPath, nil); err != nil {
		t.Fatalf("LoadSnapshot tampered: %v", err)
	}
	cDy := clamped.Snapshot().Daily[len(clamped.Snapshot().Daily)-1].ByPlatform["douyin"]
	blockedSum := cDy.EgressRestricted + cDy.EgressProxiedBlocked + cDy.ContentBoundaryBlocked + cDy.SecurityRejectedBlocked + cDy.NegativeCacheBlocked
	if blockedSum > cDy.ByCode["UPSTREAM_BLOCKED"] {
		t.Fatalf("UPSTREAM_BLOCKED attribution subsets exceeded cap: sum=%d cap=%d (%+v)", blockedSum, cDy.ByCode["UPSTREAM_BLOCKED"], cDy)
	}
	unavailSum := cDy.PlatformDisabled + cDy.ContentBoundaryUnavailable
	if unavailSum > cDy.ByCode["UPSTREAM_UNAVAILABLE"] {
		t.Fatalf("UPSTREAM_UNAVAILABLE attribution subsets exceeded cap: sum=%d cap=%d (%+v)", unavailSum, cDy.ByCode["UPSTREAM_UNAVAILABLE"], cDy)
	}
}

func TestBatch1A_Round2_MultiStageSidebandIsolationAndCodeGatedBreaker(t *testing.T) {
	// 1. Code-gated circuit breaker & failure attribution invariants:
	//    ContentBoundary / SecurityRejected must NEVER neutralize unrelated error codes
	//    like UPSTREAM_TIMEOUT, UPSTREAM_INVALID_RESPONSE, or INTERNAL_ERROR.
	if !isCircuitBreakerOutcomeFailureWithReason("UPSTREAM_TIMEOUT", true, unified.FailureReasonContentBoundary) {
		t.Fatalf("UPSTREAM_TIMEOUT must still count as breaker failure even if stale ContentBoundary reason is present")
	}
	if !isCircuitBreakerOutcomeFailureWithReason("UPSTREAM_INVALID_RESPONSE", false, unified.FailureReasonContentBoundary) {
		t.Fatalf("UPSTREAM_INVALID_RESPONSE must still count as breaker failure even if stale ContentBoundary reason is present")
	}
	if !isCircuitBreakerOutcomeFailureWithReason("INTERNAL_ERROR", false, unified.FailureReasonContentBoundary) {
		t.Fatalf("INTERNAL_ERROR must still count as breaker failure even if stale ContentBoundary reason is present")
	}
	if !isCircuitBreakerOutcomeFailureWithReason("UPSTREAM_UNAVAILABLE", true, unified.FailureReasonSecurityRejected) {
		t.Fatalf("SecurityRejected must only neutralize UPSTREAM_BLOCKED, not UPSTREAM_UNAVAILABLE")
	}
	if isCircuitBreakerOutcomeFailureWithReason("UPSTREAM_BLOCKED", false, unified.FailureReasonContentBoundary) {
		t.Fatalf("UPSTREAM_BLOCKED + ContentBoundary must remain neutral")
	}
	if isCircuitBreakerOutcomeFailureWithReason("UPSTREAM_UNAVAILABLE", true, unified.FailureReasonContentBoundary) {
		t.Fatalf("legacy UPSTREAM_UNAVAILABLE + ContentBoundary (e.g. Bilibili -101/-403) must remain neutral")
	}

	var timeoutMeta parseRequestMeta
	applyFailureReasonToMeta(&timeoutMeta, "UPSTREAM_TIMEOUT", unified.FailureReasonContentBoundary)
	if timeoutMeta.failureAttr != failureAttrAuto {
		t.Fatalf("applyFailureReasonToMeta must not tag UPSTREAM_TIMEOUT as content_boundary, got %v", timeoutMeta.failureAttr)
	}
	var secUnavailMeta parseRequestMeta
	applyFailureReasonToMeta(&secUnavailMeta, "UPSTREAM_UNAVAILABLE", unified.FailureReasonSecurityRejected)
	if secUnavailMeta.failureAttr != failureAttrAuto {
		t.Fatalf("applyFailureReasonToMeta must not tag UPSTREAM_UNAVAILABLE as security_rejected, got %v", secUnavailMeta.failureAttr)
	}

	// 2. End-to-end multi-stage adapter isolation: Stage 1 writes ContentBoundary into a child
	//    WithFailureReasonTracker, then falls back to Stage 2 returning retryable UPSTREAM_UNAVAILABLE.
	//    Parent tracker must remain FailureReasonNone so circuit breaker trips and upstream_failure increments.
	now := time.Date(2026, 12, 7, 6, 10, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	igRow, ok := catalog.ExtraPlatform("instagram")
	if !ok {
		t.Fatalf("ExtraPlatform(instagram) missing")
	}
	if err := cat.Register(igRow); err != nil {
		t.Fatalf("Register instagram: %v", err)
	}
	h, err := New(cat, map[string]Adapter{
		"instagram": AdapterFunc(func(ctx context.Context, _ string, _ int64) (unified.Object, error) {
			stage1Ctx, _ := unified.WithFailureReasonTracker(ctx)
			unified.MarkContentBoundaryFailure(stage1Ctx)
			// Stage 2 fallback fails with genuine UPSTREAM_UNAVAILABLE
			return unified.ContractError("UPSTREAM_UNAVAILABLE", "当前平台解析服务暂不可用，请稍后重试", true), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	h.Stats().clock = func() time.Time { return now }
	cfg := DefaultRuntimeConfig()
	cfg.CircuitBreaker.ConsecutiveFailures = 2
	ApplyRuntimeConfig(nil, h, cfg, false, false)

	for i := 0; i < 2; i++ {
		u := "https://www.instagram.com/reel/StageIso" + string(rune('1'+i)) + "/"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u), nil))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("req %d status=%d, want 502", i, rec.Code)
		}
	}
	if !h.cb.IsOpen("instagram", now) {
		t.Fatalf("expected Stage 2 UPSTREAM_UNAVAILABLE to trip instagram circuit breaker without Stage 1 sideband pollution")
	}
	snap := h.Stats().Snapshot()
	if snap.Requests.FailureAttribution.UpstreamFailure != 2 || snap.Requests.FailureAttribution.ContentBoundary != 0 {
		t.Fatalf("unexpected attribution after isolated multi-stage fallback: %+v", snap.Requests.FailureAttribution)
	}
	igDay := snap.Daily[len(snap.Daily)-1].ByPlatform["instagram"]
	if igDay.ContentBoundaryUnavailable != 0 {
		t.Fatalf("expected content_boundary_unavailable=0, got %+v", igDay)
	}
}

func TestBatch1A_Round2_ContentUnavailable10sNegativeCacheDailyBucketAndPersistence(t *testing.T) {
	now := time.Date(2026, 12, 7, 6, 20, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	var upstreamCalls atomic.Int32
	h, err := New(cat, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, _ string, _ int64) (unified.Object, error) {
			upstreamCalls.Add(1)
			return unified.ContractError("CONTENT_UNAVAILABLE", "作品已删除或不可访问", false), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	h.Stats().clock = func() time.Time { return now }

	target := "https://www.douyin.com/video/7400000000000000999"
	for i := 0; i < 5; i++ {
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(target), nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("call %d status=%d, want 404", i, rec.Code)
		}
		if i > 0 && rec.Header().Get("X-DokiTool-Cache") != "hit" {
			t.Fatalf("call %d expected 10s negative cache hit, got %q", i, rec.Header().Get("X-DokiTool-Cache"))
		}
	}
	if upstreamCalls.Load() != 1 {
		t.Fatalf("expected 1 cold upstream call + 4 negative-cache hits, got %d upstream calls", upstreamCalls.Load())
	}

	snap := h.Stats().Snapshot()
	if snap.Cache.Total.Hits != 0 || snap.Cache.Total.NegativeHits != 4 {
		t.Fatalf("unexpected cache counts: %+v", snap.Cache.Total)
	}
	if snap.Requests.FailureAttribution.ContentBoundary != 1 || snap.Requests.FailureAttribution.NegativeCacheHit != 4 {
		t.Fatalf("expected 1 cold content_boundary + 4 negative_cache_hit, got %+v", snap.Requests.FailureAttribution)
	}
	dyDay := snap.Daily[len(snap.Daily)-1].ByPlatform["douyin"]
	if dyDay.ByCode["CONTENT_UNAVAILABLE"] != 5 || dyDay.NegativeCacheUnavailable != 4 {
		t.Fatalf("expected by_code.CONTENT_UNAVAILABLE=5 and negative_cache_unavailable=4, got %+v", dyDay)
	}

	// Verify persistence round-trip & strict subset clamping <= by_code.CONTENT_UNAVAILABLE
	snapPath := filepath.Join(t.TempDir(), "neg-unavail-v1.json")
	if err := h.Stats().SaveSnapshot(snapPath); err != nil {
		t.Fatalf("SaveSnapshot: %v", err)
	}
	reloaded := NewStats(func() time.Time { return now })
	if err := reloaded.LoadSnapshot(snapPath, nil); err != nil {
		t.Fatalf("LoadSnapshot: %v", err)
	}
	reDy := reloaded.Snapshot().Daily[len(reloaded.Snapshot().Daily)-1].ByPlatform["douyin"]
	if reDy.NegativeCacheUnavailable != 4 || reDy.ByCode["CONTENT_UNAVAILABLE"] != 5 {
		t.Fatalf("reloaded negative_cache_unavailable mismatch: %+v", reDy)
	}

	tamperedDoc := map[string]any{
		"schema_version": 1,
		"timezone":       "Asia/Shanghai",
		"saved_at":       now.Format(time.RFC3339),
		"daily": []map[string]any{{
			"date":          snap.Daily[len(snap.Daily)-1].Date,
			"total":         2,
			"ok":            0,
			"failed":        2,
			"cache_hits":    0,
			"shanghai_hits": 0,
			"latency_bins":  [11]uint64{2},
			"max_ms":        5,
			"by_platform": map[string]any{
				"douyin": map[string]any{
					"total":                      2,
					"ok":                         0,
					"failed":                     2,
					"by_code":                    map[string]uint64{"CONTENT_UNAVAILABLE": 2},
					"negative_cache_unavailable": 99,
					"latency_bins":               [11]uint64{2},
					"max_ms":                     5,
				},
			},
		}},
		"hourly":            []any{},
		"dynamic_platforms": []string{},
	}
	rawTampered, _ := json.Marshal(tamperedDoc)
	tamperedPath := filepath.Join(t.TempDir(), "tampered-neg-unavail.json")
	if err := os.WriteFile(tamperedPath, rawTampered, 0o600); err != nil {
		t.Fatalf("write tampered: %v", err)
	}
	clamped := NewStats(func() time.Time { return now })
	if err := clamped.LoadSnapshot(tamperedPath, nil); err != nil {
		t.Fatalf("LoadSnapshot tampered: %v", err)
	}
	cDy := clamped.Snapshot().Daily[len(clamped.Snapshot().Daily)-1].ByPlatform["douyin"]
	if cDy.NegativeCacheUnavailable != 2 {
		t.Fatalf("expected negative_cache_unavailable clamped to 2, got %+v", cDy)
	}
}

func TestBatch1A_CoalescedWaitersPreserveFailureReasonAttribution(t *testing.T) {
	now := time.Date(2026, 12, 7, 7, 0, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	var upstreamCalls atomic.Int32
	leaderEntered := make(chan struct{})
	releaseLeader := make(chan struct{})
	h, err := NewWithCacheConfig(cat, map[string]Adapter{
		"douyin": AdapterFunc(func(ctx context.Context, _ string, _ int64) (unified.Object, error) {
			if upstreamCalls.Add(1) == 1 {
				close(leaderEntered)
				<-releaseLeader
			}
			unified.MarkContentBoundaryFailure(ctx)
			return unified.ContractError("UPSTREAM_BLOCKED", "作品需要登录后查看", false), nil
		}),
	}, func() time.Time { return now }, nil, DefaultCacheConfig())
	if err != nil {
		t.Fatalf("NewWithCacheConfig: %v", err)
	}
	h.Stats().clock = func() time.Time { return now }

	admCfg := DefaultAdmissionConfig()
	admCfg.CoalesceMaxWaitersPerKey = 16
	entry, err := WithAdmissionConfig(h, nil, "caddy", testEdgeKey, admCfg)
	if err != nil {
		t.Fatalf("WithAdmissionConfig: %v", err)
	}

	targetPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000888")
	var wg sync.WaitGroup
	// 1 leader
	wg.Add(1)
	go func() {
		defer wg.Done()
		rec := call(entry, edgeRequest(targetPath, "198.51.100.10"))
		if rec.Code != http.StatusForbidden {
			t.Errorf("leader status=%d, want 403", rec.Code)
		}
	}()
	<-leaderEntered

	// 3 distinct waiter IPs joining the same in-flight singleflight call
	for i := 0; i < 3; i++ {
		wg.Add(1)
		ip := "198.51.100." + string(rune('2'+i)) + "0"
		go func(clientIP string) {
			defer wg.Done()
			rec := call(entry, edgeRequest(targetPath, clientIP))
			if rec.Code != http.StatusForbidden {
				t.Errorf("waiter %s status=%d, want 403", clientIP, rec.Code)
			}
		}(ip)
	}

	// Wait until all 3 waiters have entered the singleflight queue
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if h.Stats().Snapshot().Cache.Total.SingleflightShared >= 3 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(releaseLeader)
	wg.Wait()

	if upstreamCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 upstream call, got %d", upstreamCalls.Load())
	}
	snap := h.Stats().Snapshot()
	if snap.Cache.Total.SingleflightShared != 3 {
		t.Fatalf("expected SingleflightShared=3, got %d", snap.Cache.Total.SingleflightShared)
	}
	if snap.Requests.FailureAttribution.ContentBoundary != 4 || snap.Requests.FailureAttribution.UpstreamFailure != 0 {
		t.Fatalf("coalesced waiters must preserve content_boundary attribution without leaking to upstream_failure: %+v", snap.Requests.FailureAttribution)
	}
	dy := snap.Daily[len(snap.Daily)-1].ByPlatform["douyin"]
	if dy.ContentBoundaryBlocked != 4 {
		t.Fatalf("expected daily douyin content_boundary_blocked=4, got %+v", dy)
	}
}
