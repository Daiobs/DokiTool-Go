package toutiao

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestTTWIDCacheWarmReuseStaleRefreshAndExpiry(t *testing.T) {
	var nowMu sync.Mutex
	nowTime := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return nowTime
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		nowTime = nowTime.Add(d)
		nowMu.Unlock()
	}

	var mu sync.Mutex
	validToken := "anon_ttwid_gen1"
	staleMode := "403"
	var regCalls, pageCalls atomic.Int32
	var nextGen atomic.Int32

	exec := executorFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
		if req.URL == registrationURL {
			regCalls.Add(1)
			gen := nextGen.Add(1)
			tok := fmt.Sprintf("anon_ttwid_gen%d", gen)
			return fetch.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Set-Cookie": {"ttwid=" + tok + "; Path=/; HttpOnly"}},
				URL:        req.URL,
			}, nil
		}
		pageCalls.Add(1)
		mu.Lock()
		want, mode := validToken, staleMode
		mu.Unlock()
		if req.Header.Get("Cookie") == "ttwid="+want {
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte(testPage("7501991960077500979", "cached-ttwid")),
				URL:        req.URL,
			}, nil
		}
		switch mode {
		case "403":
			return fetch.Response{StatusCode: http.StatusForbidden, Body: []byte("forbidden"), URL: req.URL}, nil
		default:
			return fetch.Response{StatusCode: http.StatusOK, Body: []byte("<html>empty shell</html>"), URL: req.URL}, nil
		}
	})

	p := New(exec)
	p.ttwid = newTTWIDCache(10*time.Minute, clock)
	const input = "https://www.toutiao.com/video/7501991960077500979/"

	// 1. Cold parse: 1 POST registration + 1 GET page.
	res1, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || res1["code"] != "OK" {
		t.Fatalf("cold parse failed: err=%v out=%+v", err, res1)
	}
	if regCalls.Load() != 1 || pageCalls.Load() != 1 {
		t.Fatalf("cold parse expected reg=1 page=1, got reg=%d page=%d", regCalls.Load(), pageCalls.Load())
	}
	// Redaction check: cache string formatting never exposes raw ttwid.
	if formatted := fmt.Sprintf("%v %#v", p.ttwid, p.ttwid); strings.Contains(formatted, "anon_ttwid_gen1") {
		t.Fatalf("ttwidCache leaked value in string format: %q", formatted)
	}

	// 2. Warm parse within 10m TTL: 0 POST registrations, strictly 1 GET page!
	advance(5 * time.Minute)
	res2, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || res2["code"] != "OK" {
		t.Fatalf("warm parse failed: err=%v out=%+v", err, res2)
	}
	if regCalls.Load() != 1 || pageCalls.Load() != 2 {
		t.Fatalf("warm parse should skip registration: got reg=%d page=%d", regCalls.Load(), pageCalls.Load())
	}

	// 3. Cached ttwid rejected with 403 -> evicts staleGen, refreshes once to gen2, retries GET -> succeeds!
	mu.Lock()
	validToken = "anon_ttwid_gen2"
	staleMode = "403"
	mu.Unlock()
	res3, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || res3["code"] != "OK" {
		t.Fatalf("stale 403 auto-refresh failed: err=%v out=%+v", err, res3)
	}
	if regCalls.Load() != 2 || pageCalls.Load() != 4 {
		t.Fatalf("stale 403 recovery expected reg=2 page=4, got reg=%d page=%d", regCalls.Load(), pageCalls.Load())
	}

	// 4. Cached ttwid returns 200 empty interstitial -> refreshes once to gen3, retries GET -> succeeds!
	mu.Lock()
	validToken = "anon_ttwid_gen3"
	staleMode = "interstitial"
	mu.Unlock()
	res4, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || res4["code"] != "OK" {
		t.Fatalf("stale 200 interstitial auto-refresh failed: err=%v out=%+v", err, res4)
	}
	if regCalls.Load() != 3 || pageCalls.Load() != 6 {
		t.Fatalf("stale interstitial recovery expected reg=3 page=6, got reg=%d page=%d", regCalls.Load(), pageCalls.Load())
	}

	// 5. Advance past 10m TTL -> synchronous re-registration to gen4.
	advance(11 * time.Minute)
	mu.Lock()
	validToken = "anon_ttwid_gen4"
	mu.Unlock()
	res5, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || res5["code"] != "OK" {
		t.Fatalf("post-TTL parse failed: err=%v out=%+v", err, res5)
	}
	if regCalls.Load() != 4 || pageCalls.Load() != 7 {
		t.Fatalf("post-TTL parse expected reg=4 page=7, got reg=%d page=%d", regCalls.Load(), pageCalls.Load())
	}
}

func TestTTWIDCacheHTTP429AndVerificationDoNotRotateOrRetry(t *testing.T) {
	nowTime := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return nowTime }

	var mu sync.Mutex
	pageMode := "ok"
	var regCalls, pageCalls atomic.Int32

	exec := executorFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
		if req.URL == registrationURL {
			n := regCalls.Add(1)
			tok := fmt.Sprintf("anon_ttwid_gen%d", n)
			return fetch.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Set-Cookie": {"ttwid=" + tok + "; Path=/; HttpOnly"}},
				URL:        req.URL,
			}, nil
		}
		pageCalls.Add(1)
		mu.Lock()
		mode := pageMode
		mu.Unlock()
		switch mode {
		case "ok":
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte(testPage("7501991960077500979", "warm-ok")),
				URL:        req.URL,
			}, nil
		case "429":
			return fetch.Response{
				StatusCode: http.StatusTooManyRequests,
				Body:       []byte("too many requests"),
				URL:        req.URL,
			}, nil
		case "ac_signature":
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte("<html><script>window.__ac_signature='x'</script></html>"),
				URL:        req.URL,
			}, nil
		case "captcha":
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte("<html>请完成验证码</html>"),
				URL:        req.URL,
			}, nil
		case "deleted_with_render_data":
			return fetch.Response{
				StatusCode: http.StatusOK,
				Body:       []byte(`<script id="RENDER_DATA">{"data":{"itemId":"7501991960077500979","initialVideo":{"itemId":"7501991960077500979","videoPlayInfo":{"video_list":{}}}}}</script>`),
				URL:        req.URL,
			}, nil
		default:
			t.Fatalf("unexpected pageMode %q", mode)
			return fetch.Response{}, nil
		}
	})

	p := New(exec)
	p.ttwid = newTTWIDCache(10*time.Minute, clock)
	const input = "https://www.toutiao.com/video/7501991960077500979/"

	// 1. Warm up cached ttwid (1 POST registration + 1 GET page).
	warm, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || warm["code"] != "OK" {
		t.Fatalf("warmup parse failed: err=%v out=%+v", err, warm)
	}
	if regCalls.Load() != 1 || pageCalls.Load() != 1 {
		t.Fatalf("warmup expected reg=1 page=1, got reg=%d page=%d", regCalls.Load(), pageCalls.Load())
	}

	// 2. Upstream HTTP 429 on warm cache -> MUST return RATE_LIMITED with ZERO
	//    ttwid re-registration, ZERO GET retry, and ZERO cache eviction.
	mu.Lock()
	pageMode = "429"
	mu.Unlock()
	res429, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || res429["code"] != "RATE_LIMITED" {
		t.Fatalf("HTTP 429 expected RATE_LIMITED, got err=%v out=%+v", err, res429)
	}
	if errObj := unified.Map(res429["error"]); errObj == nil || errObj["retryable"] != true {
		t.Fatalf("HTTP 429 expected retryable=true, got %+v", res429["error"])
	}
	if regCalls.Load() != 1 || pageCalls.Load() != 2 {
		t.Fatalf("HTTP 429 MUST NOT rotate ttwid or retry GET: got reg=%d page=%d, want reg=1 page=2", regCalls.Load(), pageCalls.Load())
	}
	if cachedVal, _, ok := p.ttwid.get(); !ok || cachedVal != "anon_ttwid_gen1" {
		t.Fatalf("HTTP 429 MUST NOT evict cached ttwid: ok=%v val=%q", ok, cachedVal)
	}

	// 3. Subsequent parse after 429 window clears still reuses gen1 (no delayed rotation).
	mu.Lock()
	pageMode = "ok"
	mu.Unlock()
	resAfter, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || resAfter["code"] != "OK" {
		t.Fatalf("post-429 recovery parse failed: err=%v out=%+v", err, resAfter)
	}
	if regCalls.Load() != 1 || pageCalls.Load() != 3 {
		t.Fatalf("post-429 parse should reuse existing ttwid: got reg=%d page=%d, want reg=1 page=3", regCalls.Load(), pageCalls.Load())
	}

	// 4. 200 verification pages (__ac_signature / CAPTCHA) also MUST NOT rotate or retry.
	for i, mode := range []string{"ac_signature", "captcha"} {
		mu.Lock()
		pageMode = mode
		mu.Unlock()
		resVer, err := p.Parse(context.Background(), input, nowTime.Unix())
		if err != nil || resVer["code"] != "RATE_LIMITED" {
			t.Fatalf("%s expected RATE_LIMITED, got err=%v out=%+v", mode, err, resVer)
		}
		wantPage := int32(4 + i)
		if regCalls.Load() != 1 || pageCalls.Load() != wantPage {
			t.Fatalf("%s MUST NOT rotate ttwid or retry GET: got reg=%d page=%d, want reg=1 page=%d", mode, regCalls.Load(), pageCalls.Load(), wantPage)
		}
	}

	// 5. 200 page with valid RENDER_DATA but empty video_list -> CONTENT_UNAVAILABLE with zero wasted refresh/retry.
	mu.Lock()
	pageMode = "deleted_with_render_data"
	mu.Unlock()
	resDeleted, err := p.Parse(context.Background(), input, nowTime.Unix())
	if err != nil || resDeleted["code"] != "CONTENT_UNAVAILABLE" {
		t.Fatalf("deleted video with RENDER_DATA expected CONTENT_UNAVAILABLE, got err=%v out=%+v", err, resDeleted)
	}
	if regCalls.Load() != 1 || pageCalls.Load() != 6 {
		t.Fatalf("valid RENDER_DATA 404 MUST NOT rotate ttwid or retry GET: got reg=%d page=%d, want reg=1 page=6", regCalls.Load(), pageCalls.Load())
	}
}
