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
		case "interstitial":
			return fetch.Response{StatusCode: http.StatusOK, Body: []byte("<html>challenge</html>"), URL: req.URL}, nil
		default:
			return fetch.Response{StatusCode: http.StatusTooManyRequests, Body: []byte("rate limited"), URL: req.URL}, nil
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
