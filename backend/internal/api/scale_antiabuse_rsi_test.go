package api

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

// TestSlowPostFinalizeDoesNotLockYouTubeEJSSlots verifies that slow trickling
// POST /api/youtube/finalize clients are bounded in pre-admission bodyGate and
// NEVER occupy YouTubeEJS execution slots (eliminating the 2-IP slot-lock DoS).
func TestSlowPostFinalizeDoesNotLockYouTubeEJSSlots(t *testing.T) {
	now := time.Date(2026, 12, 6, 6, 0, 0, 0, time.UTC)
	c := loadCacheTestCatalog(t)
	h, err := New(c, nil, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.finalizeReadTimeout = 250 * time.Millisecond
	h.SetYouTubeHelper(&stubYouTubeHelper{
		finPayload: unified.Object{
			"schema_version": "1.0",
			"code":           "OK",
			"data":           unified.Object{"platform": "youtube"},
		},
		finStatus: http.StatusOK,
	})

	cfg := DefaultAdmissionConfig()
	cfg.YouTubeEJS.GlobalConcurrency = 2
	cfg.YouTubeEJS.ClientConcurrency = 1
	cfg.YouTubeEJS.QueueWait = 0
	cfg.YouTubeEJS.QueueSize = 0
	const edgeKey = testEdgeKey
	entry, err := WithAdmissionConfig(h, nil, "caddy", edgeKey, cfg)
	if err != nil {
		t.Fatal(err)
	}
	adm := entry.(*admission)

	srv := httptest.NewServer(entry)
	defer srv.Close()
	addr := strings.TrimPrefix(srv.URL, "http://")

	// Open 2 concurrent slow trickling POSTs from 2 distinct IPs (equal to GlobalConcurrency=2).
	var slowWG sync.WaitGroup
	slowStarted := make(chan struct{}, 2)
	for i := 0; i < 2; i++ {
		slowWG.Add(1)
		go func(idx int) {
			defer slowWG.Done()
			conn, dialErr := net.DialTimeout("tcp", addr, time.Second)
			if dialErr != nil {
				t.Errorf("slow dial %d: %v", idx, dialErr)
				return
			}
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
			fmt.Fprintf(conn, "POST /api/youtube/finalize?schema_version=1.0 HTTP/1.1\r\nHost: test\r\n%s: %s\r\n%s: 198.51.100.%d\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{",
				edgeHeader, edgeKey, clientHeader, 10+idx)
			slowStarted <- struct{}{}
			resp, readErr := http.ReadResponse(bufio.NewReader(conn), nil)
			if readErr != nil {
				t.Errorf("slow resp %d: %v", idx, readErr)
				return
			}
			_, _ = io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Errorf("slow post %d status=%d, want 400", idx, resp.StatusCode)
			}
		}(i)
	}
	<-slowStarted
	<-slowStarted
	time.Sleep(40 * time.Millisecond)

	// While both slow POSTs are actively trickling, YouTubeEJS execution slots MUST stay 0!
	if snap := adm.youtubeEJS.statsSnapshot(); snap.Active != 0 {
		t.Fatalf("slow trickling POSTs occupied YouTubeEJS slots: active=%d, want 0", snap.Active)
	}

	// Legitimate 3rd IP completes immediately without queueing or 429.
	req, err := http.NewRequest(http.MethodPost, srv.URL+"/api/youtube/finalize?schema_version=1.0", strings.NewReader(`{"ok":true}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set(edgeHeader, edgeKey)
	req.Header.Set(clientHeader, "198.51.100.99")
	req.Header.Set("Content-Type", "application/json")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("healthy finalize failed while slow POSTs active: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("healthy finalize status=%d, want 200", resp.StatusCode)
	}

	slowWG.Wait()
}

// TestInvalidAndDisabledParseRequestsDoNotDrainGlobalBuckets verifies that
// distributed invalid /api/parse floods and disabled/open-circuit platforms
// consume only per-IP rate budgets, never starving healthy Tier-1 platforms.
func TestInvalidAndDisabledParseRequestsDoNotDrainGlobalBuckets(t *testing.T) {
	now := time.Date(2026, 12, 6, 6, 10, 0, 0, time.UTC)
	c := loadCacheTestCatalog(t)
	h, err := New(c, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			return makeSyntheticEnvelope("douyin", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
		}),
		"x": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			return makeSyntheticEnvelope("x", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
		}),
		"instagram": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			return makeSyntheticEnvelope("instagram", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatal(err)
	}
	rt := DefaultRuntimeConfig()
	rt.CircuitBreaker.DisabledPlatforms = []string{"instagram"}
	ApplyRuntimeConfig(nil, h, rt, true, false)

	cfg := DefaultAdmissionConfig()
	cfg.Parse.GlobalBurst = 3
	cfg.Parse.GlobalRPS = 0.001
	cfg.DisableFastPerPlatformRate = true
	cfg.SlowParse.GlobalBurst = 2
	cfg.SlowParse.GlobalRPS = 0.001
	entry, err := WithAdmissionConfig(h, nil, "direct", "", cfg)
	if err != nil {
		t.Fatal(err)
	}
	entry.(*admission).now = func() time.Time { return now }

	// 1. 40 distinct IPs spam invalid /api/parse requests (empty url, wrong method, wrong schema, unsupported URL).
	// Total > 10x Parse.GlobalBurst (3).
	badPaths := []struct {
		method string
		path   string
		want   int
	}{
		{http.MethodGet, "/api/parse?schema_version=1.0", http.StatusBadRequest},
		{http.MethodPost, "/api/parse?schema_version=1.0&url=https://www.douyin.com/video/7400000000000000001", http.StatusMethodNotAllowed},
		{http.MethodGet, "/api/parse?schema_version=9.9&url=https://www.douyin.com/video/7400000000000000001", http.StatusConflict},
		{http.MethodGet, "/api/parse?schema_version=1.0&url=https://example.org/not-supported", http.StatusBadRequest},
	}
	for i := 0; i < 40; i++ {
		tc := badPaths[i%len(badPaths)]
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.RemoteAddr = fmt.Sprintf("198.51.101.%d:12345", i+1)
		rec := httptest.NewRecorder()
		entry.ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Fatalf("bad req %d (%s %s): status=%d, want %d", i, tc.method, tc.path, rec.Code, tc.want)
		}
	}

	// 2. Legitimate Douyin requests MUST still have full Parse.GlobalBurst=3 intact!
	for i := 0; i < 3; i++ {
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://www.douyin.com/video/740000000000000100%d", i)), nil)
		req.RemoteAddr = fmt.Sprintf("198.51.102.%d:12345", i+1)
		rec := httptest.NewRecorder()
		entry.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("healthy douyin #%d starved by invalid flood: status=%d body=%s", i, rec.Code, rec.Body.String())
		}
	}

	// 3. 20 distinct IPs spam disabled Instagram: MUST return 503 without draining SlowParse.GlobalBurst=2.
	for i := 0; i < 20; i++ {
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://www.instagram.com/reel/DISABLED%02d/", i)), nil)
		req.RemoteAddr = fmt.Sprintf("198.51.103.%d:12345", i+1)
		rec := httptest.NewRecorder()
		entry.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("disabled instagram #%d status=%d, want 503", i, rec.Code)
		}
	}

	// 4. Legitimate X requests MUST still have full SlowParse.GlobalBurst=2 intact!
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://x.com/user/status/900000000000000%d", i)), nil)
		req.RemoteAddr = fmt.Sprintf("198.51.104.%d:12345", i+1)
		rec := httptest.NewRecorder()
		entry.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("healthy X #%d starved by disabled instagram: status=%d body=%s", i, rec.Code, rec.Body.String())
		}
	}
}

// TestUpstream429AndRetryableWAFTripBreakerAndPreserveStaleOK verifies:
//  1. Retryable upstream 429 RATE_LIMITED and retryable UPSTREAM_BLOCKED trip
//     only the affected platform's circuit breaker (leaving Douyin healthy).
//  2. When a valid stale OK entry exists, retryable UPSTREAM_BLOCKED (egress WAF)
//     serves 200 stale instead of overwriting the cache with a 403 negative entry.
//  3. Non-retryable UPSTREAM_BLOCKED (content restriction/DRM) NEVER trips the
//     breaker and NEVER serves stale OK.
func TestUpstream429AndRetryableWAFTripBreakerAndPreserveStaleOK(t *testing.T) {
	const startUnix int64 = 1796500000
	var nowSec atomic.Int64
	nowSec.Store(startUnix)
	clock := func() time.Time { return time.Unix(nowSec.Load(), 0).UTC() }

	c := loadCacheTestCatalog(t)
	var xMode atomic.Int32 // 0=OK, 1=retryable RATE_LIMITED, 2=retryable UPSTREAM_BLOCKED, 3=non-retryable UPSTREAM_BLOCKED
	var xCalls atomic.Int32
	h, err := New(c, map[string]Adapter{
		"x": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			xCalls.Add(1)
			switch xMode.Load() {
			case 1:
				return unified.ContractError("RATE_LIMITED", "上游频率受限", true), nil
			case 2:
				return unified.ContractError("UPSTREAM_BLOCKED", "临时 WAF 验证", true), nil
			case 3:
				return unified.ContractError("UPSTREAM_BLOCKED", "该内容受 DRM 或登录限制", false), nil
			default:
				return makeSyntheticEnvelope("x", src, ts, time.Unix(startUnix+500, 0).UTC().Format(time.RFC3339)), nil
			}
		}),
		"douyin": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			return makeSyntheticEnvelope("douyin", src, ts, time.Unix(startUnix+500, 0).UTC().Format(time.RFC3339)), nil
		}),
	}, clock, nil)
	if err != nil {
		t.Fatal(err)
	}
	rt := DefaultRuntimeConfig()
	rt.CircuitBreaker.ConsecutiveFailures = 3
	rt.CircuitBreaker.OpenDuration = 30 * time.Second
	rt.Cache.StaleIfErrorTTL = 600 * time.Second
	ApplyRuntimeConfig(nil, h, rt, true, false)

	// 1. Prime hot X URL, then advance into stale window (+450s; freshUntil=+440s, hardExpiresAt=+485s).
	hotURL := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://x.com/hot/status/10001")
	wPrime := httptest.NewRecorder()
	h.ServeHTTP(wPrime, httptest.NewRequest(http.MethodGet, hotURL, nil))
	if wPrime.Code != http.StatusOK {
		t.Fatalf("prime X failed: %d", wPrime.Code)
	}
	nowSec.Store(startUnix + 450)

	// 2. Retryable UPSTREAM_BLOCKED (egress WAF) serves 200 stale and does NOT overwrite with 403!
	xMode.Store(2)
	for i := 0; i < 2; i++ {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, hotURL, nil))
		if w.Code != http.StatusOK || w.Header().Get("X-DokiTool-Cache") != "stale" {
			t.Fatalf("WAF attempt %d expected 200 stale, got code=%d hdr=%q body=%s", i+1, w.Code, w.Header().Get("X-DokiTool-Cache"), w.Body.String())
		}
	}

	// 3. 3rd consecutive retryable failure (RATE_LIMITED) trips X breaker to OPEN.
	xMode.Store(1)
	w3 := httptest.NewRecorder()
	h.ServeHTTP(w3, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://x.com/cold/status/10002"), nil))
	if w3.Code != http.StatusTooManyRequests {
		t.Fatalf("3rd failure expected 429, got %d", w3.Code)
	}
	if !h.cb.IsOpen("x", clock()) {
		t.Fatal("expected X circuit breaker to be OPEN after 3 consecutive retryable WAF/429 failures")
	}

	// 4. While X breaker is OPEN: cold X URL fast-fails 503 with 0 upstream calls, Douyin remains 200 OK.
	callsBefore := xCalls.Load()
	wOpen := httptest.NewRecorder()
	h.ServeHTTP(wOpen, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://x.com/cold/status/10003"), nil))
	if wOpen.Code != http.StatusServiceUnavailable || xCalls.Load() != callsBefore {
		t.Fatalf("open X breaker expected fast-fail 503 with 0 calls, got code=%d delta=%d", wOpen.Code, xCalls.Load()-callsBefore)
	}
	wDouyin := httptest.NewRecorder()
	h.ServeHTTP(wDouyin, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.douyin.com/video/7400000000000009999"), nil))
	if wDouyin.Code != http.StatusOK {
		t.Fatalf("douyin must remain isolated & 200 while X breaker is open, got %d", wDouyin.Code)
	}

	// 5. Non-retryable UPSTREAM_BLOCKED (content block) MUST NOT serve stale OK and MUST NOT trip breaker.
	nowSec.Store(startUnix + 485) // past 30s open cooldown -> half-open probe recovers on OK
	xMode.Store(0)
	hot2 := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://x.com/hot/status/10004")
	// Use a fresh expiry relative to +485s:
	h.adapters["x"] = AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
		if xMode.Load() == 3 {
			return unified.ContractError("UPSTREAM_BLOCKED", "受 DRM 限制", false), nil
		}
		return makeSyntheticEnvelope("x", src, ts, time.Unix(ts+500, 0).UTC().Format(time.RFC3339)), nil
	})
	wRec := httptest.NewRecorder()
	h.ServeHTTP(wRec, httptest.NewRequest(http.MethodGet, hot2, nil))
	if wRec.Code != http.StatusOK {
		t.Fatalf("recovery prime failed: %d", wRec.Code)
	}
	nowSec.Store(startUnix + 485 + 450)
	xMode.Store(3)
	for i := 0; i < 4; i++ {
		wNonRet := httptest.NewRecorder()
		h.ServeHTTP(wNonRet, httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/parse?schema_version=1.0&url=%s", url.QueryEscape(fmt.Sprintf("https://x.com/hot/status/1000%d", 4+i))), nil))
		if wNonRet.Code != http.StatusForbidden {
			t.Fatalf("non-retryable UPSTREAM_BLOCKED #%d expected 403 (never stale), got %d hdr=%q", i, wNonRet.Code, wNonRet.Header().Get("X-DokiTool-Cache"))
		}
	}
	if h.cb.IsOpen("x", clock()) {
		t.Fatal("non-retryable UPSTREAM_BLOCKED must never trip circuit breaker")
	}
}

// TestHotItemCoalesceOverflowFailsFastWithoutStealingUpstreamSlots verifies that
// once an in-flight hot URL reaches CoalesceMaxWaitersPerKey, excess waiters
// fail fast with 429 instead of falling through and stealing upstream slots.
func TestHotItemCoalesceOverflowFailsFastWithoutStealingUpstreamSlots(t *testing.T) {
	now := time.Date(2026, 12, 6, 6, 20, 0, 0, time.UTC)
	c := loadCacheTestCatalog(t)
	leaderEntered := make(chan struct{})
	releaseLeader := make(chan struct{})
	h, err := New(c, map[string]Adapter{
		"youtube": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			if strings.Contains(src, "HOTVID00001") {
				close(leaderEntered)
				<-releaseLeader
			}
			return makeSyntheticEnvelope("youtube", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatal(err)
	}

	cfg := DefaultAdmissionConfig()
	cfg.YouTubeSlowParse.GlobalConcurrency = 2
	cfg.YouTubeSlowParse.QueueSize = 0
	cfg.YouTubeSlowParse.QueueWait = 0
	cfg.CoalesceMaxWaitersPerKey = 2
	entry, err := WithAdmissionConfig(h, nil, "direct", "", cfg)
	if err != nil {
		t.Fatal(err)
	}
	adm := entry.(*admission)
	adm.now = func() time.Time { return now }

	hotPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.youtube.com/watch?v=HOTVID00001")
	var wg sync.WaitGroup
	// 1 leader + 2 coalesce waiters (filling CoalesceMaxWaitersPerKey=2).
	wg.Add(1)
	go func() {
		defer wg.Done()
		req := httptest.NewRequest(http.MethodGet, hotPath, nil)
		req.RemoteAddr = "198.51.105.1:12345"
		entry.ServeHTTP(httptest.NewRecorder(), req)
	}()
	<-leaderEntered

	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, hotPath, nil)
			req.RemoteAddr = fmt.Sprintf("198.51.105.%d:12345", 2+idx)
			entry.ServeHTTP(httptest.NewRecorder(), req)
		}(i)
	}
	deadline := time.Now().Add(2 * time.Second)
	for adm.coalesce.statsSnapshot().Active < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := adm.coalesce.statsSnapshot().Active; got != 2 {
		close(releaseLeader)
		wg.Wait()
		t.Fatalf("expected 2 active coalesce waiters, got %d", got)
	}

	// Overflow 4th & 5th IPs hitting the exact same hot URL MUST fail fast 429
	// without consuming the 2nd YouTubeSlowParse slot!
	for i := 0; i < 3; i++ {
		req := httptest.NewRequest(http.MethodGet, hotPath, nil)
		req.RemoteAddr = fmt.Sprintf("198.51.105.%d:12345", 10+i)
		rec := httptest.NewRecorder()
		entry.ServeHTTP(rec, req)
		if rec.Code != http.StatusTooManyRequests {
			close(releaseLeader)
			wg.Wait()
			t.Fatalf("overflow waiter #%d expected 429 fail-fast, got %d", i, rec.Code)
		}
	}
	if snap := adm.youtubeSlow.statsSnapshot(); snap.Active != 1 {
		close(releaseLeader)
		wg.Wait()
		t.Fatalf("overflow waiters stole YouTubeSlowParse slot: active=%d, want 1", snap.Active)
	}

	// An unrelated YouTube video MUST succeed immediately using the free 2nd YouTubeSlowParse slot!
	otherReq := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.youtube.com/watch?v=OTHERVID002"), nil)
	otherReq.RemoteAddr = "198.51.105.99:12345"
	otherRec := httptest.NewRecorder()
	entry.ServeHTTP(otherRec, otherReq)
	if otherRec.Code != http.StatusOK {
		close(releaseLeader)
		wg.Wait()
		t.Fatalf("unrelated YouTube parse blocked by hot-item overflow: status=%d", otherRec.Code)
	}

	close(releaseLeader)
	wg.Wait()
}

// TestSlowParsePerPlatformBulkheadReservesSiblingSlot verifies that at production
// default SlowParse.GlobalConcurrency=4, a hanging Instagram flood can use at
// most 3 slots so healthy X parses always succeed immediately on the 4th slot.
func TestSlowParsePerPlatformBulkheadReservesSiblingSlot(t *testing.T) {
	now := time.Date(2026, 12, 6, 6, 30, 0, 0, time.UTC)
	c := loadCacheTestCatalog(t)
	var igEntered atomic.Int32
	releaseIG := make(chan struct{})
	h, err := New(c, map[string]Adapter{
		"instagram": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			igEntered.Add(1)
			<-releaseIG
			return makeSyntheticEnvelope("instagram", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
		}),
		"x": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			return makeSyntheticEnvelope("x", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatal(err)
	}

	cfg := DefaultAdmissionConfig() // SlowParse.GlobalConcurrency == 4 -> per-platform cap == 3
	cfg.SlowParse.QueueSize = 0
	cfg.SlowParse.QueueWait = 0
	entry, err := WithAdmissionConfig(h, nil, "direct", "", cfg)
	if err != nil {
		t.Fatal(err)
	}
	entry.(*admission).now = func() time.Time { return now }

	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://www.instagram.com/reel/HANG000%d/", idx)), nil)
			req.RemoteAddr = fmt.Sprintf("198.51.106.%d:12345", idx+1)
			entry.ServeHTTP(httptest.NewRecorder(), req)
		}(i)
	}
	deadline := time.Now().Add(2 * time.Second)
	for igEntered.Load() < 3 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if igEntered.Load() != 3 {
		close(releaseIG)
		wg.Wait()
		t.Fatalf("expected 3 active instagram parses, got %d", igEntered.Load())
	}

	// 4th Instagram request MUST be rejected 429 by per-platform bulkhead (3/4 cap).
	ig4 := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.instagram.com/reel/HANG0004/"), nil)
	ig4.RemoteAddr = "198.51.106.4:12345"
	recIG4 := httptest.NewRecorder()
	entry.ServeHTTP(recIG4, ig4)
	if recIG4.Code != http.StatusTooManyRequests {
		close(releaseIG)
		wg.Wait()
		t.Fatalf("4th Instagram request expected 429 bulkhead rejection, got %d", recIG4.Code)
	}

	// Healthy X request MUST succeed immediately on the reserved 4th slot!
	xReq := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://x.com/healthy/status/2222222222"), nil)
	xReq.RemoteAddr = "198.51.106.99:12345"
	recX := httptest.NewRecorder()
	entry.ServeHTTP(recX, xReq)
	if recX.Code != http.StatusOK {
		close(releaseIG)
		wg.Wait()
		t.Fatalf("healthy X request starved by hanging Instagram: status=%d", recX.Code)
	}

	close(releaseIG)
	wg.Wait()
}

// TestNegativeCacheScanCannotEvictFreshOKEntries verifies that scanning many
// CONTENT_UNAVAILABLE URLs stays capped at <=25% of MaxEntries and NEVER evicts
// valid fresh OK cache entries.
func TestNegativeCacheScanCannotEvictFreshOKEntries(t *testing.T) {
	now := time.Date(2026, 12, 6, 6, 40, 0, 0, time.UTC)
	cache, err := newParseCache(CacheConfig{MaxEntries: 8, MaxBytes: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	okRes := cachedResponse{status: http.StatusOK, code: "OK", body: []byte(`{"code":"OK"}`)}
	negRes := cachedResponse{status: http.StatusNotFound, code: "CONTENT_UNAVAILABLE", body: []byte(`{"code":"CONTENT_UNAVAILABLE"}`)}

	cache.mu.Lock()
	for i := 0; i < 8; i++ {
		k := cacheKey{route: "/api/parse", platform: "douyin", url: fmt.Sprintf("https://www.douyin.com/video/74000000000000000%02d", i)}
		cache.putWithStaleAtLocked(k, okRes, now.Add(300*time.Second), now.Add(600*time.Second), true, now)
	}
	// Flood 20 distinct negative entries into a full fresh-OK cache.
	for i := 0; i < 20; i++ {
		k := cacheKey{route: "/api/parse", platform: "douyin", url: fmt.Sprintf("https://www.douyin.com/video/74000000000000999%02d", i)}
		cache.putWithStaleAtLocked(k, negRes, now.Add(10*time.Second), now.Add(10*time.Second), false, now)
	}
	if cache.negEntries > 2 {
		t.Fatalf("negative entries exceeded 25%% cap: got %d, want <= 2", cache.negEntries)
	}
	for i := 0; i < 8; i++ {
		k := cacheKey{route: "/api/parse", platform: "douyin", url: fmt.Sprintf("https://www.douyin.com/video/74000000000000000%02d", i)}
		if _, ok := cache.getLocked(k, now); !ok {
			t.Fatalf("fresh OK entry %d was evicted by negative cache flood", i)
		}
	}
	cache.mu.Unlock()
}

// TestShanghaiOverloadFallbackUses60sTTLWhileOfflineKeeps15s verifies that
// transient Shanghai queue saturation avoids 15s metastable expiry collapse
// while offline/error fallbacks retain fast 15s self-healing.
func TestShanghaiOverloadFallbackUses60sTTLWhileOfflineKeeps15s(t *testing.T) {
	now := time.Date(2026, 12, 6, 6, 50, 0, 0, time.UTC)
	payload := makeSyntheticEnvelope("douyin", "https://www.douyin.com/video/7400000000000000111", now.Unix(), now.Add(500*time.Second).Format(time.RFC3339))
	policy := DefaultRuntimeConfig().Cache

	freshOffline, _, okOff := computeCacheDeadlinesWithFallback("douyin", payload, now, true, false, policy)
	if !okOff || freshOffline.Sub(now) != shanghaiFallbackCacheTTL {
		t.Fatalf("offline fallback TTL = %v (ok=%v), want %v", freshOffline.Sub(now), okOff, shanghaiFallbackCacheTTL)
	}
	freshOverload, _, okOver := computeCacheDeadlinesWithFallback("douyin", payload, now, true, true, policy)
	if !okOver || freshOverload.Sub(now) != shanghaiOverloadFallbackCacheTTL {
		t.Fatalf("overload fallback TTL = %v (ok=%v), want %v", freshOverload.Sub(now), okOver, shanghaiOverloadFallbackCacheTTL)
	}
}

// TestNewPlatformCacheURLCanonicalization verifies tracking-query stripping and
// canonical equivalence across X, Instagram, Weibo, Kuaishou, and Toutiao.
func TestNewPlatformCacheURLCanonicalization(t *testing.T) {
	groups := []struct {
		platform string
		inputs   []string
		want     string
	}{
		{
			platform: "instagram",
			inputs: []string{
				"https://www.instagram.com/reel/CTApqC8BGWd/?igsh=MzRlODBiNWFlZA==",
				"https://instagram.com/some_creator/reel/CTApqC8BGWd?utm_source=ig_web_copy_link",
				"https://instagr.am/reel/CTApqC8BGWd/?foo=1",
			},
			want: "https://www.instagram.com/reel/CTApqC8BGWd/",
		},
		{
			platform: "x",
			inputs: []string{
				"https://x.com/alice/status/1800000000000000001?s=20&t=abc",
				"https://twitter.com/bob/status/1800000000000000001?s=46",
				"https://mobile.x.com/i/web/status/1800000000000000001",
			},
			want: "https://x.com/i/status/1800000000000000001",
		},
		{
			platform: "weibo",
			inputs: []string{
				"https://weibo.com/123456789/AbCdEf123?from=feed&rand=1",
				"https://m.weibo.cn/status/AbCdEf123?jumpfrom=weibocom",
				"https://www.weibo.com/detail/AbCdEf123",
			},
			want: "https://m.weibo.cn/status/AbCdEf123",
		},
		{
			platform: "kuaishou",
			inputs: []string{
				"https://www.kuaishou.com/short-video/3xabc123def?authorId=1&utm_source=share",
				"https://c.kuaishou.com/fw/photo/3xabc123def?fid=99",
				"https://m.gifshow.com/fw/photo/3xabc123def/?shareToken=xyz",
			},
			want: "https://c.kuaishou.com/fw/photo/3xabc123def",
		},
		{
			platform: "toutiao",
			inputs: []string{
				"https://www.toutiao.com/video/7400000000000000123/?channel=share&rand=2",
				"https://m.toutiao.com/group/7400000000000000123?app=news",
				"https://www.toutiao.com/i7400000000000000123/?wxshare_count=1",
			},
			want: "https://www.toutiao.com/video/7400000000000000123/",
		},
	}
	for _, g := range groups {
		for _, in := range g.inputs {
			if got := normalizeCacheURL(g.platform, in); got != g.want {
				t.Fatalf("normalizeCacheURL(%q, %q) = %q, want %q", g.platform, in, got, g.want)
			}
		}
	}
}

// TestTikTokFinalizePoolIsolatedFromPublicParsePool verifies that POST /api/tiktok/finalize
// uses its dedicated pure-CPU pool and does not compete with a.public global tokens or
// TikTok outbound /api/parse I/O concurrency.
func TestTikTokFinalizePoolIsolatedFromPublicParsePool(t *testing.T) {
	now := time.Date(2026, 12, 6, 7, 0, 0, 0, time.UTC)
	c := loadCacheTestCatalog(t)
	h, err := New(c, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			return makeSyntheticEnvelope("douyin", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.SetTikTokFinalizer(&stubTikTokFinalizer{
		payload: unified.Object{"schema_version": "1.0", "code": "OK", "data": unified.Object{"platform": "tiktok"}},
		status:  http.StatusOK,
	})

	cfg := DefaultAdmissionConfig()
	cfg.Parse.GlobalBurst = 1
	cfg.Parse.GlobalRPS = 0.001
	entry, err := WithAdmissionConfig(h, nil, "direct", "", cfg)
	if err != nil {
		t.Fatal(err)
	}
	entry.(*admission).now = func() time.Time { return now }

	// 10 distinct IPs call POST /api/tiktok/finalize -> MUST NOT drain Parse.GlobalBurst=1!
	for i := 0; i < 10; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/tiktok/finalize?schema_version=1.0", strings.NewReader(`{}`))
		req.RemoteAddr = fmt.Sprintf("198.51.107.%d:12345", i+1)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		entry.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("tiktok finalize #%d status=%d, want 200", i, rec.Code)
		}
	}

	// Parse.GlobalBurst=1 MUST remain completely untouched for Douyin!
	dyReq := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.douyin.com/video/7400000000000008888"), nil)
	dyReq.RemoteAddr = "198.51.107.99:12345"
	dyRec := httptest.NewRecorder()
	entry.ServeHTTP(dyRec, dyReq)
	if dyRec.Code != http.StatusOK {
		t.Fatalf("douyin parse starved by tiktok finalize: status=%d body=%s", dyRec.Code, dyRec.Body.String())
	}
	var env map[string]any
	if err := json.Unmarshal(dyRec.Body.Bytes(), &env); err != nil || env["code"] != "OK" {
		t.Fatalf("unexpected douyin body: %s", dyRec.Body.String())
	}
}

// TestCoalesceOverflowChargesPerIPRateBudgetWithoutConsumingGlobalOrUpstreamSlots
// verifies R20-03: an abusive IP repeatedly hammering an inflightPeekFull hot URL
// depletes its targetPool per-IP rate bucket (escalating Retry-After and blocking
// immediate pivot to cold URLs) without touching global tokens, upstream slots,
// or healthy sibling IPs.
func TestCoalesceOverflowChargesPerIPRateBudgetWithoutConsumingGlobalOrUpstreamSlots(t *testing.T) {
	now := time.Date(2026, 12, 6, 7, 10, 0, 0, time.UTC)
	c := loadCacheTestCatalog(t)
	leaderEntered := make(chan struct{})
	releaseLeader := make(chan struct{})
	h, err := New(c, map[string]Adapter{
		"youtube": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			if strings.Contains(src, "HOTOVER0001") {
				close(leaderEntered)
				<-releaseLeader
			}
			return makeSyntheticEnvelope("youtube", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatal(err)
	}

	cfg := DefaultAdmissionConfig()
	cfg.YouTubeSlowParse.GlobalConcurrency = 2
	cfg.YouTubeSlowParse.GlobalBurst = 2 // 1 for leader + 1 left for healthy sibling!
	cfg.YouTubeSlowParse.GlobalRPS = 0.001
	cfg.YouTubeSlowParse.ClientBurst = 2
	cfg.YouTubeSlowParse.ClientRPS = 12.0 / 60 // 0.2 RPS -> 5s Retry-After once burst exhausted
	cfg.YouTubeSlowParse.QueueSize = 0
	cfg.YouTubeSlowParse.QueueWait = 0
	cfg.CoalesceMaxWaitersPerKey = 1
	entry, err := WithAdmissionConfig(h, nil, "direct", "", cfg)
	if err != nil {
		t.Fatal(err)
	}
	adm := entry.(*admission)
	adm.now = func() time.Time { return now }

	hotPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.youtube.com/watch?v=HOTOVER0001")
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		req := httptest.NewRequest(http.MethodGet, hotPath, nil)
		req.RemoteAddr = "198.51.110.1:12345"
		entry.ServeHTTP(httptest.NewRecorder(), req)
	}()
	<-leaderEntered
	go func() {
		defer wg.Done()
		req := httptest.NewRequest(http.MethodGet, hotPath, nil)
		req.RemoteAddr = "198.51.110.2:12345"
		entry.ServeHTTP(httptest.NewRecorder(), req)
	}()
	deadline := time.Now().Add(2 * time.Second)
	for adm.coalesce.statsSnapshot().Active < 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := adm.coalesce.statsSnapshot().Active; got != 1 {
		close(releaseLeader)
		wg.Wait()
		t.Fatalf("expected 1 active coalesce waiter, got %d", got)
	}

	// Single abusive IP hammers the full hot URL 4 times (> ClientBurst=2).
	const abusiveAddr = "198.51.110.66:12345"
	for i := 0; i < 4; i++ {
		req := httptest.NewRequest(http.MethodGet, hotPath, nil)
		req.RemoteAddr = abusiveAddr
		rec := httptest.NewRecorder()
		entry.ServeHTTP(rec, req)
		if rec.Code != http.StatusTooManyRequests {
			close(releaseLeader)
			wg.Wait()
			t.Fatalf("abusive overflow req #%d status=%d, want 429", i, rec.Code)
		}
		if i >= 2 && rec.Header().Get("Retry-After") != "5" {
			close(releaseLeader)
			wg.Wait()
			t.Fatalf("abusive overflow req #%d Retry-After=%q, want 5 after exhausting ClientBurst=2", i, rec.Header().Get("Retry-After"))
		}
	}

	// Abusive IP immediately pivoting to a cold YouTube URL MUST be rejected 429
	// because its per-IP budget was depleted during inflightPeekFull hammering.
	pivotReq := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.youtube.com/watch?v=COLDPIVOT01"), nil)
	pivotReq.RemoteAddr = abusiveAddr
	pivotRec := httptest.NewRecorder()
	entry.ServeHTTP(pivotRec, pivotReq)
	if pivotRec.Code != http.StatusTooManyRequests {
		close(releaseLeader)
		wg.Wait()
		t.Fatalf("abusive IP bypassed per-IP budget on cold pivot: status=%d, want 429", pivotRec.Code)
	}

	// Meanwhile, YouTubeSlowParse GlobalBurst had 1 token left and slot #2 is free:
	// an innocent sibling IP MUST succeed immediately (zero global drain, zero slot theft).
	if snap := adm.youtubeSlow.statsSnapshot(); snap.Active != 1 {
		close(releaseLeader)
		wg.Wait()
		t.Fatalf("overflow hammering stole upstream slot: active=%d, want 1", snap.Active)
	}
	healthyReq := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.youtube.com/watch?v=HEALTHY0002"), nil)
	healthyReq.RemoteAddr = "198.51.110.99:12345"
	healthyRec := httptest.NewRecorder()
	entry.ServeHTTP(healthyRec, healthyReq)
	if healthyRec.Code != http.StatusOK {
		close(releaseLeader)
		wg.Wait()
		t.Fatalf("healthy sibling starved by abusive overflow hammering: status=%d body=%s", healthyRec.Code, healthyRec.Body.String())
	}

	close(releaseLeader)
	wg.Wait()
}

// TestSlowParseMultiPlatformFairnessRateQueueAndThreeWayContention verifies R20-04:
//  1. Shared-rate fairness: one fast-returning slow platform cannot drain SlowParse
//     GlobalRPS/GlobalBurst and starve a sibling platform.
//  2. Per-platform queue cap: one slow flooding platform cannot fill 100% of
//     SlowParse's queue and reject a sibling platform's concurrent burst.
//  3. 3-way sustained contention: when X and Facebook hold all 4 active slots plus
//     queued waiters, an arriving Instagram waiter wakes on the VERY FIRST freed
//     slot via min-active wakeup instead of starving behind X/Facebook's queue.
func TestSlowParseMultiPlatformFairnessRateQueueAndThreeWayContention(t *testing.T) {
	t.Run("fast_returning_flood_cannot_drain_shared_global_rate", func(t *testing.T) {
		now := time.Date(2026, 12, 6, 7, 20, 0, 0, time.UTC)
		c := loadCacheTestCatalog(t)
		h, err := New(c, map[string]Adapter{
			"x": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
				return makeSyntheticEnvelope("x", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
			}),
			"instagram": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
				return makeSyntheticEnvelope("instagram", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
			}),
		}, func() time.Time { return now }, nil)
		if err != nil {
			t.Fatal(err)
		}
		cfg := DefaultAdmissionConfig()
		cfg.SlowParse.GlobalBurst = 10
		cfg.SlowParse.GlobalRPS = 4
		cfg.SlowParse.QueueSize = 0
		cfg.SlowParse.QueueWait = 0
		entry, err := WithAdmissionConfig(h, nil, "direct", "", cfg)
		if err != nil {
			t.Fatal(err)
		}
		entry.(*admission).now = func() time.Time { return now }

		// First establish both platforms as active, then flood 20 X requests from distinct IPs.
		igWarm := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.instagram.com/reel/FAIRRATE00/"), nil)
		igWarm.RemoteAddr = "198.51.111.1:12345"
		wWarm := httptest.NewRecorder()
		entry.ServeHTTP(wWarm, igWarm)
		if wWarm.Code != http.StatusOK {
			t.Fatalf("initial instagram status=%d, want 200", wWarm.Code)
		}
		for i := 0; i < 20; i++ {
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://x.com/flood/status/700000000000000%02d", i)), nil)
			req.RemoteAddr = fmt.Sprintf("198.51.112.%d:12345", i+1)
			entry.ServeHTTP(httptest.NewRecorder(), req)
		}

		// Instagram MUST still get its fair share of burst tokens (at least 3 more immediate 200 OKs)!
		for i := 1; i <= 3; i++ {
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://www.instagram.com/reel/FAIRRATE0%d/", i)), nil)
			req.RemoteAddr = fmt.Sprintf("198.51.111.%d:12345", i+1)
			rec := httptest.NewRecorder()
			entry.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("instagram #%d starved by X rate flood: status=%d body=%s", i, rec.Code, rec.Body.String())
			}
		}
	})

	t.Run("queue_cap_and_three_way_min_active_wakeup", func(t *testing.T) {
		now := time.Date(2026, 12, 6, 7, 25, 0, 0, time.UTC)
		c := loadCacheTestCatalog(t)
		xGate := make(chan struct{})
		fbGate := make(chan struct{})
		igStarted := make(chan struct{}, 2)
		var xEntered, fbEntered atomic.Int32
		h, err := New(c, map[string]Adapter{
			"x": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
				xEntered.Add(1)
				<-xGate
				return makeSyntheticEnvelope("x", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
			}),
			"facebook": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
				fbEntered.Add(1)
				<-fbGate
				return makeSyntheticEnvelope("facebook", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
			}),
			"instagram": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
				igStarted <- struct{}{}
				return makeSyntheticEnvelope("instagram", src, ts, now.Add(500*time.Second).Format(time.RFC3339)), nil
			}),
		}, func() time.Time { return now }, nil)
		if err != nil {
			t.Fatal(err)
		}

		cfg := DefaultAdmissionConfig()
		cfg.SlowParse.GlobalConcurrency = 4
		cfg.SlowParse.QueueSize = 12 // per-platform queue cap = 4 -> X(4) + FB(4) leaves 4 spots free!
		cfg.SlowParse.QueueWait = 2 * time.Second
		cfg.SlowParse.GlobalBurst = 64
		cfg.SlowParse.GlobalRPS = 64
		entry, err := WithAdmissionConfig(h, nil, "direct", "", cfg)
		if err != nil {
			t.Fatal(err)
		}
		adm := entry.(*admission)
		adm.now = func() time.Time { return now }

		var wg sync.WaitGroup
		// 1. Occupy all 4 active SlowParse slots: 2 X + 2 Facebook.
		for i := 0; i < 2; i++ {
			wg.Add(2)
			go func(idx int) {
				defer wg.Done()
				req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://x.com/act/status/800000000000000%d", idx)), nil)
				req.RemoteAddr = fmt.Sprintf("198.51.113.%d:12345", idx+1)
				entry.ServeHTTP(httptest.NewRecorder(), req)
			}(i)
			go func(idx int) {
				defer wg.Done()
				req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://www.facebook.com/watch/?v=80000000000000%d", idx)), nil)
				req.RemoteAddr = fmt.Sprintf("198.51.114.%d:12345", idx+1)
				entry.ServeHTTP(httptest.NewRecorder(), req)
			}(i)
		}
		deadline := time.Now().Add(2 * time.Second)
		for (xEntered.Load() < 2 || fbEntered.Load() < 2) && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if xEntered.Load() != 2 || fbEntered.Load() != 2 {
			close(xGate)
			close(fbGate)
			wg.Wait()
			t.Fatalf("expected 2 X + 2 FB active, got x=%d fb=%d", xEntered.Load(), fbEntered.Load())
		}

		// 2. Flood 6 more X + 6 more Facebook requests: each platform MUST be capped at 4 queued waiters
		//    (total 8 queued out of QueueSize=12), leaving 4 queue spots free for Instagram!
		var xFlood429, fbFlood429 atomic.Int32
		for i := 0; i < 6; i++ {
			wg.Add(2)
			go func(idx int) {
				defer wg.Done()
				req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://x.com/q/status/810000000000000%d", idx)), nil)
				req.RemoteAddr = fmt.Sprintf("198.51.115.%d:12345", idx+1)
				rec := httptest.NewRecorder()
				entry.ServeHTTP(rec, req)
				if rec.Code == http.StatusTooManyRequests {
					xFlood429.Add(1)
				}
			}(i)
			go func(idx int) {
				defer wg.Done()
				req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(fmt.Sprintf("https://www.facebook.com/watch/?v=81000000000000%d", idx)), nil)
				req.RemoteAddr = fmt.Sprintf("198.51.116.%d:12345", idx+1)
				rec := httptest.NewRecorder()
				entry.ServeHTTP(rec, req)
				if rec.Code == http.StatusTooManyRequests {
					fbFlood429.Add(1)
				}
			}(i)
		}
		deadline = time.Now().Add(2 * time.Second)
		for (adm.slow.statsSnapshot().Queued < 8 || xFlood429.Load() < 2 || fbFlood429.Load() < 2) && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if q := adm.slow.statsSnapshot().Queued; q != 8 {
			close(xGate)
			close(fbGate)
			wg.Wait()
			t.Fatalf("expected X(4)+FB(4)=8 queued waiters, got %d (x429=%d fb429=%d)", q, xFlood429.Load(), fbFlood429.Load())
		}

		// 3. Arriving Instagram waiter MUST enter the reserved queue headroom (not 429 queue full)
		//    and wake on the VERY FIRST X slot release (before any of the 8 earlier X/FB waiters)!
		igStatus := make(chan int, 1)
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.instagram.com/reel/FAIR3WAY01/"), nil)
			req.RemoteAddr = "198.51.117.1:12345"
			rec := httptest.NewRecorder()
			entry.ServeHTTP(rec, req)
			igStatus <- rec.Code
		}()
		deadline = time.Now().Add(2 * time.Second)
		for adm.slow.statsSnapshot().Queued < 9 && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if q := adm.slow.statsSnapshot().Queued; q != 9 {
			close(xGate)
			close(fbGate)
			wg.Wait()
			t.Fatalf("expected Instagram to enter queue (queued=9), got %d", q)
		}

		// Release exactly ONE X slot! Instagram (active=0) MUST wake ahead of X (active=1) & FB (active=2).
		xGate <- struct{}{}
		select {
		case <-igStarted:
		case <-time.After(1 * time.Second):
			close(xGate)
			close(fbGate)
			wg.Wait()
			t.Fatal("Instagram waiter starved instead of waking on the first freed SlowParse slot")
		}
		if st := <-igStatus; st != http.StatusOK {
			close(xGate)
			close(fbGate)
			wg.Wait()
			t.Fatalf("Instagram 3-way contention status=%d, want 200", st)
		}

		close(xGate)
		close(fbGate)
		wg.Wait()
	})
}
