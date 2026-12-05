package api

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestPhaseCFastPoolSteadyStateFairness8sBeforeVsAfter(t *testing.T) {
	runSim := func(disableFairRate bool) (floodOK, floodTotal, innocentOK, innocentTotal int) {
		cfg := DefaultAdmissionConfig()
		cfg.Parse.GlobalRPS = 50
		cfg.Parse.GlobalBurst = 50
		cfg.Parse.GlobalConcurrency = 64
		cfg.Parse.ClientRPS = 100
		cfg.Parse.ClientBurst = 100
		cfg.Parse.ClientConcurrency = 1
		cfg.Parse.QueueSize = 0
		cfg.Parse.QueueWait = 0
		cfg.FastPerPlatformMaxConcurrency = 24
		cfg.DisableFastPerPlatformRate = disableFairRate

		rateEnabled, perPlatRate, perPlatBurst := effectiveFastPerPlatformRate(cfg)
		budget := newFastPlatformBudget(cfg.FastPerPlatformMaxConcurrency, rateEnabled, false, false, perPlatRate, perPlatBurst)
		p := newConfiguredPoolWithBudget(cfg.Parse, cfg.MaxClients, budget)
		budget.registerPeer(p)

		type reqEvent struct {
			at       time.Duration
			platform string
			hold     time.Duration
			innocent bool
			ipIdx    int
		}
		// 8-second schedule matching S4-Steady:
		//   douyin: 80 RPS (every 12.5ms, hold 400ms)
		//   xiaohongshu: 10 RPS (every 100ms, hold 80ms)
		//   pinterest: 10 RPS (every 100ms offset 50ms, hold 80ms)
		var events []reqEvent
		for ms := 0; ms < 80000; ms += 125 { // 0.1ms units -> 12.5ms step = 80 RPS
			events = append(events, reqEvent{
				at:       time.Duration(ms) * 100 * time.Microsecond,
				platform: "douyin",
				hold:     400 * time.Millisecond,
				ipIdx:    (ms / 125) % 200,
			})
		}
		for ms := 0; ms < 8000; ms += 100 {
			events = append(events, reqEvent{
				at:       time.Duration(ms) * time.Millisecond,
				platform: "xiaohongshu",
				hold:     80 * time.Millisecond,
				innocent: true,
				ipIdx:    300 + (ms/100)%100,
			})
			events = append(events, reqEvent{
				at:       time.Duration(ms+50) * time.Millisecond,
				platform: "pinterest",
				hold:     80 * time.Millisecond,
				innocent: true,
				ipIdx:    500 + (ms/100)%100,
			})
		}
		slices.SortFunc(events, func(a, b reqEvent) int {
			if a.at < b.at {
				return -1
			}
			if a.at > b.at {
				return 1
			}
			// Flood arrives slightly ahead on ties (worst-case for innocent).
			if !a.innocent && b.innocent {
				return -1
			}
			if a.innocent && !b.innocent {
				return 1
			}
			return 0
		})

		type releaseEv struct {
			at  time.Duration
			rel func()
		}
		var pending []releaseEv
		base := time.Unix(1_796_000_000, 0).UTC()

		for _, ev := range events {
			// Drain releases due at or before ev.at.
			kept := pending[:0]
			for _, r := range pending {
				if r.at <= ev.at {
					r.rel()
				} else {
					kept = append(kept, r)
				}
			}
			pending = kept

			ip := netip.AddrFrom4([4]byte{198, 51, byte(ev.ipIdx / 250), byte(1 + ev.ipIdx%250)})
			rel, retry, canceled := p.acquireContextForPlatform(context.Background(), ip, base.Add(ev.at), ev.platform)
			if canceled {
				t.Fatalf("unexpected cancel")
			}
			if retry == 0 && rel != nil {
				pending = append(pending, releaseEv{at: ev.at + ev.hold, rel: rel})
			}
			// Measure steady-state window [2s, 8s) after initial burst drains.
			if ev.at >= 2*time.Second {
				if ev.innocent {
					innocentTotal++
					if retry == 0 {
						innocentOK++
					}
				} else {
					floodTotal++
					if retry == 0 {
						floodOK++
					}
				}
			}
		}
		for _, r := range pending {
			r.rel()
		}
		return floodOK, floodTotal, innocentOK, innocentTotal
	}

	bFloodOK, bFloodTot, bInnOK, bInnTot := runSim(true)
	aFloodOK, aFloodTot, aInnOK, aInnTot := runSim(false)

	beforePct := 100 * float64(bInnOK) / float64(bInnTot)
	afterPct := 100 * float64(aInnOK) / float64(aInnTot)
	t.Logf("METRIC fairness_8s_steady_before innocent=%d/%d (%.1f%%) flood=%d/%d", bInnOK, bInnTot, beforePct, bFloodOK, bFloodTot)
	t.Logf("METRIC fairness_8s_steady_after  innocent=%d/%d (%.1f%%) flood=%d/%d", aInnOK, aInnTot, afterPct, aFloodOK, aFloodTot)

	if beforePct >= 50.0 {
		t.Fatalf("expected legacy shared GlobalRPS=50 to starve innocent platforms (<50%%), got %.1f%%", beforePct)
	}
	if aInnOK != aInnTot {
		t.Fatalf("expected B2-Lite fair rate cap to recover innocent platforms to 100%%, got %d/%d (%.1f%%)", aInnOK, aInnTot, afterPct)
	}
	if aFloodOK < 140 || aFloodOK > 160 {
		t.Fatalf("expected flood douyin steady-state to hold ~25 RPS (~150/6s), got %d/%d", aFloodOK, aFloodTot)
	}
}

func TestPhaseCFastPoolRealHTTP8sSteadyStateFairness(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping 8s real wall-clock HTTP fairness run in -short mode")
	}
	t.Parallel()

	runHTTPFairness := func(t *testing.T, disableFairRate bool) (innocentOK, innocentTotal, floodOK, floodTotal int64, p95MS float64) {
		t.Helper()
		c := loadCacheTestCatalog(t)
		adapters := map[string]Adapter{}
		for _, spec := range []struct {
			plat string
			hold time.Duration
		}{
			{"douyin", 160 * time.Millisecond},
			{"xiaohongshu", 30 * time.Millisecond},
			{"pinterest", 30 * time.Millisecond},
		} {
			plat := spec.plat
			hold := spec.hold
			adapters[plat] = AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
				timer := time.NewTimer(hold)
				defer timer.Stop()
				select {
				case <-timer.C:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
				return makeSyntheticEnvelope(plat, src, now, ""), nil
			})
		}
		h, err := NewWithCacheConfig(c, adapters, time.Now, nil, CacheConfig{Disabled: true})
		if err != nil {
			t.Fatal(err)
		}
		cfg := DefaultAdmissionConfig()
		cfg.Parse.GlobalRPS = 50
		cfg.Parse.GlobalBurst = 50
		cfg.Parse.GlobalConcurrency = 64
		cfg.Parse.ClientRPS = 100
		cfg.Parse.ClientBurst = 100
		cfg.Parse.ClientConcurrency = 2
		cfg.Parse.QueueSize = 0
		cfg.Parse.QueueWait = 0
		cfg.FastPerPlatformMaxConcurrency = 24
		cfg.DisableFastPerPlatformRate = disableFairRate

		entry, err := WithAdmissionConfig(h, nil, "caddy", testEdgeKey, cfg)
		if err != nil {
			t.Fatal(err)
		}
		srv := httptest.NewServer(entry)
		defer srv.Close()

		httpClient := &http.Client{
			Transport: &http.Transport{
				MaxIdleConns:        256,
				MaxIdleConnsPerHost: 256,
				IdleConnTimeout:     30 * time.Second,
			},
			Timeout: 5 * time.Second,
		}
		defer httpClient.CloseIdleConnections()

		start := time.Now()
		steadyStart := start.Add(2 * time.Second)
		endAt := start.Add(8 * time.Second)

		var latMu sync.Mutex
		var innocentLatMS []float64
		var innOK, innTot, flOK, flTot atomic.Int64
		var wg sync.WaitGroup

		fire := func(plat, rawURL, clientIP string, innocent bool) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				t0 := time.Now()
				inSteady := !t0.Before(steadyStart)
				req, reqErr := http.NewRequest(http.MethodGet, srv.URL+"/api/parse?schema_version=1.0&url="+url.QueryEscape(rawURL), nil)
				if reqErr != nil {
					return
				}
				req.Header.Set(edgeHeader, testEdgeKey)
				req.Header.Set(clientHeader, clientIP)
				resp, doErr := httpClient.Do(req)
				elapsedMS := float64(time.Since(t0).Microseconds()) / 1000.0
				code := 0
				if doErr == nil {
					code = resp.StatusCode
					_ = resp.Body.Close()
				}
				if !inSteady {
					return
				}
				if innocent {
					innTot.Add(1)
					if code == http.StatusOK {
						innOK.Add(1)
						latMu.Lock()
						innocentLatMS = append(innocentLatMS, elapsedMS)
						latMu.Unlock()
					}
				} else {
					flTot.Add(1)
					if code == http.StatusOK {
						flOK.Add(1)
					}
				}
			}()
		}

		// Launch 3 paced traffic generators in parallel for 8s.
		var genWG sync.WaitGroup
		genWG.Add(3)
		go func() {
			defer genWG.Done()
			ticker := time.NewTicker(12500 * time.Microsecond) // 80 RPS
			defer ticker.Stop()
			for seq := 0; time.Now().Before(endAt); seq++ {
				<-ticker.C
				if time.Now().After(endAt) {
					break
				}
				ip := fmt.Sprintf("198.51.%d.%d", (seq/200)%200, 1+seq%200)
				fire("douyin", fmt.Sprintf("https://www.douyin.com/video/%d", 7400000000000000000+seq), ip, false)
			}
		}()
		go func() {
			defer genWG.Done()
			ticker := time.NewTicker(100 * time.Millisecond) // 10 RPS
			defer ticker.Stop()
			for seq := 0; time.Now().Before(endAt); seq++ {
				<-ticker.C
				if time.Now().After(endAt) {
					break
				}
				ip := fmt.Sprintf("203.0.113.%d", 1+seq%120)
				fire("xiaohongshu", fmt.Sprintf("https://www.xiaohongshu.com/explore/66a1b2c3d4e5f6a7b8c9%04d", seq), ip, true)
			}
		}()
		go func() {
			defer genWG.Done()
			time.Sleep(50 * time.Millisecond)
			ticker := time.NewTicker(100 * time.Millisecond) // 10 RPS
			defer ticker.Stop()
			for seq := 0; time.Now().Before(endAt); seq++ {
				<-ticker.C
				if time.Now().After(endAt) {
					break
				}
				ip := fmt.Sprintf("192.0.2.%d", 1+seq%120)
				fire("pinterest", fmt.Sprintf("https://www.pinterest.com/pin/%d/", 1890000000000000000+seq), ip, true)
			}
		}()
		genWG.Wait()
		wg.Wait()

		slices.Sort(innocentLatMS)
		var p95 float64
		if len(innocentLatMS) > 0 {
			idx := int(float64(len(innocentLatMS)-1) * 0.95)
			p95 = innocentLatMS[idx]
		}
		return innOK.Load(), innTot.Load(), flOK.Load(), flTot.Load(), p95
	}

	var bInnOK, bInnTot, bFlOK, bFlTot int64
	var aInnOK, aInnTot, aFlOK, aFlTot int64
	var bP95, aP95 float64
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		bInnOK, bInnTot, bFlOK, bFlTot, bP95 = runHTTPFairness(t, true)
	}()
	go func() {
		defer wg.Done()
		aInnOK, aInnTot, aFlOK, aFlTot, aP95 = runHTTPFairness(t, false)
	}()
	wg.Wait()

	bPct := 100 * float64(bInnOK) / float64(max(1, bInnTot))
	aPct := 100 * float64(aInnOK) / float64(max(1, aInnTot))
	t.Logf("METRIC real_http_8s_before innocent=%d/%d (%.1f%%) p95=%.1fms flood=%d/%d", bInnOK, bInnTot, bPct, bP95, bFlOK, bFlTot)
	t.Logf("METRIC real_http_8s_after  innocent=%d/%d (%.1f%%) p95=%.1fms flood=%d/%d", aInnOK, aInnTot, aPct, aP95, aFlOK, aFlTot)

	if bPct >= 60.0 {
		t.Fatalf("expected legacy HTTP steady-state to suffer starvation (<60%%), got %.1f%%", bPct)
	}
	if aPct < 98.0 {
		t.Fatalf("expected B2-Lite HTTP steady-state innocent availability >= 98%%, got %.1f%% (%d/%d)", aPct, aInnOK, aInnTot)
	}
}

func TestPhaseCFastPoolIdleBorrowingAndSuddenInnocentArrival(t *testing.T) {
	cfg := DefaultAdmissionConfig()
	cfg.Parse.GlobalRPS = 50
	cfg.Parse.GlobalBurst = 50
	cfg.Parse.ClientRPS = 100
	cfg.Parse.ClientBurst = 100
	cfg.Parse.QueueSize = 0
	cfg.Parse.QueueWait = 0

	rateEnabled, perPlatRate, perPlatBurst := effectiveFastPerPlatformRate(cfg)
	budget := newFastPlatformBudget(cfg.FastPerPlatformMaxConcurrency, rateEnabled, false, false, perPlatRate, perPlatBurst)
	p := newConfiguredPoolWithBudget(cfg.Parse, cfg.MaxClients, budget)
	budget.registerPeer(p)

	base := time.Unix(1_796_100_000, 0).UTC()
	ip := netip.MustParseAddr("198.51.100.1")

	// Phase 1: Solo douyin at 40 RPS (< GlobalRPS=50, > perPlatRPS=25) for 4s (160 requests).
	// Must borrow idle global capacity and achieve 100% OK!
	soloOK := 0
	for i := 0; i < 160; i++ {
		now := base.Add(time.Duration(i*25) * time.Millisecond)
		rel, retry, _ := p.acquireContextForPlatform(context.Background(), ip, now, "douyin")
		if retry == 0 && rel != nil {
			soloOK++
			rel()
		}
	}
	if soloOK != 160 {
		t.Fatalf("expected solo idle borrowing to allow 160/160 at 40 RPS, got %d/160", soloOK)
	}

	// Phase 2: Solo douyin floods at 80 RPS for 2s (draining down to borrowReserve=10).
	floodBase := base.Add(4 * time.Second)
	for i := 0; i < 160; i++ {
		now := floodBase.Add(time.Duration(i*12500) * time.Microsecond)
		rel, retry, _ := p.acquireContextForPlatform(context.Background(), ip, now, "douyin")
		if retry == 0 && rel != nil {
			rel()
		}
	}

	// Sudden arrival of an innocent xiaohongshu visitor MUST succeed immediately on req #1
	// using the preserved global cushion, and immediately terminate douyin's idle borrowing.
	arrivalAt := floodBase.Add(2 * time.Second)
	innIP := netip.MustParseAddr("203.0.113.9")
	rel, retry, _ := p.acquireContextForPlatform(context.Background(), innIP, arrivalAt, "xiaohongshu")
	if retry != 0 || rel == nil {
		t.Fatalf("sudden innocent arrival was starved (retry=%d) despite borrow reserve", retry)
	}
	rel()

	// Immediately after xiaohongshu arrives, douyin's idle borrowing shuts off so over
	// the next 400ms at 80 RPS (32 attempts), douyin can only pass its fair share (~25 RPS = 10-11),
	// NOT the 50 RPS (~20) it would get if idle borrowing were still active.
	postArrivalOK := 0
	for i := 0; i < 32; i++ {
		now := arrivalAt.Add(time.Duration(i*12500+1000) * time.Microsecond)
		relFlood, retryFlood, _ := p.acquireContextForPlatform(context.Background(), ip, now, "douyin")
		if retryFlood == 0 && relFlood != nil {
			postArrivalOK++
			relFlood()
		}
	}
	if postArrivalOK > 12 {
		t.Fatalf("douyin kept borrowing after innocent platform arrived: %d/32 passed in 400ms (want <= 12 at 25 RPS)", postArrivalOK)
	}
	if postArrivalOK < 9 {
		t.Fatalf("douyin lost its own fair 25 RPS share after innocent arrival: %d/32 passed in 400ms (want ~10)", postArrivalOK)
	}
}

func TestPhaseCResolveAndParseShareUnifiedPlatformBudget(t *testing.T) {
	c := loadCacheTestCatalog(t)
	started := make(chan string, 16)
	release := make(chan struct{})
	adapters := map[string]Adapter{}
	for _, plat := range []string{"bilibili", "xiaohongshu", "pinterest"} {
		p := plat
		adapters[p] = AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
			if p == "bilibili" {
				started <- src
				select {
				case <-release:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return makeSyntheticEnvelope(p, src, now, "", "item-1"), nil
		})
	}
	h, err := NewWithCacheConfig(c, adapters, func() time.Time { return time.Unix(1793448000, 0) }, nil, CacheConfig{Disabled: true})
	if err != nil {
		t.Fatal(err)
	}

	cfg := DefaultAdmissionConfig()
	cfg.Parse.GlobalConcurrency = 16
	cfg.Parse.QueueSize = 0
	cfg.Parse.QueueWait = 0
	cfg.Resolve.GlobalConcurrency = 16
	cfg.Resolve.QueueSize = 0
	cfg.Resolve.QueueWait = 0
	cfg.FastPerPlatformMaxConcurrency = 4
	entry, err := WithAdmissionConfig(h, nil, "caddy", testEdgeKey, cfg)
	if err != nil {
		t.Fatal(err)
	}
	adm := entry.(*admission)

	// Occupy 2 /api/parse + 2 /api/resolve slots for bilibili => combined 4/4 shared bulkhead!
	var wg sync.WaitGroup
	for i := 1; i <= 2; i++ {
		wg.Add(2)
		go func(idx int) {
			defer wg.Done()
			u := fmt.Sprintf("https://www.bilibili.com/video/BV1xx411c7m%d", idx)
			w := call(entry, edgeRequest("/api/parse?schema_version=1.0&url="+url.QueryEscape(u), fmt.Sprintf("198.51.100.%d", idx)))
			if w.Code != http.StatusOK {
				t.Errorf("parse bilibili #%d failed: %d %s", idx, w.Code, w.Body.String())
			}
		}(i)
		go func(idx int) {
			defer wg.Done()
			u := fmt.Sprintf("https://www.bilibili.com/video/BV1xx411c7r%d", idx)
			w := call(entry, edgeRequest("/api/resolve?schema_version=1.0&item_id=item-1&url="+url.QueryEscape(u), fmt.Sprintf("198.51.100.%d", 10+idx)))
			if w.Code != http.StatusOK {
				t.Errorf("resolve bilibili #%d failed: %d %s", idx, w.Code, w.Body.String())
			}
		}(i)
	}
	for i := 0; i < 4; i++ {
		<-started
	}

	// 5th concurrent bilibili request on EITHER /api/parse OR /api/resolve MUST hit 429!
	if w := call(entry, edgeRequest("/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.bilibili.com/video/BV1xx411c799"), "198.51.100.30")); w.Code != http.StatusTooManyRequests {
		t.Fatalf("5th combined bilibili /api/parse expected 429, got %d", w.Code)
	}
	if w := call(entry, edgeRequest("/api/resolve?schema_version=1.0&item_id=item-1&url="+url.QueryEscape("https://www.bilibili.com/video/BV1xx411c798"), "198.51.100.31")); w.Code != http.StatusTooManyRequests {
		t.Fatalf("5th combined bilibili /api/resolve expected 429, got %d", w.Code)
	}

	// Innocent platforms remain 100% unaffected on BOTH /api/parse and /api/resolve.
	if w := call(entry, edgeRequest("/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.xiaohongshu.com/explore/66a1b2c3d4e5f6a7b8c9d0e1"), "203.0.113.1")); w.Code != http.StatusOK {
		t.Fatalf("xiaohongshu /api/parse blocked by bilibili budget: %d", w.Code)
	}
	if w := call(entry, edgeRequest("/api/resolve?schema_version=1.0&item_id=item-1&url="+url.QueryEscape("https://www.pinterest.com/pin/1890000000000000001/"), "203.0.113.2")); w.Code != http.StatusOK {
		t.Fatalf("pinterest /api/resolve blocked by bilibili budget: %d", w.Code)
	}

	// Hot-reload PerPlatformMaxConcurrency 4 -> 5 via ApplyRuntimeConfig updates shared budget for BOTH pools!
	rt := DefaultRuntimeConfig()
	rt.FastPool.PerPlatformMaxConcurrency = 5
	if !ApplyRuntimeConfig(entry, h, rt, true, true) {
		t.Fatal("ApplyRuntimeConfig failed")
	}
	if adm.public.currentPerPlatformLimit() != 5 || adm.resolve.currentPerPlatformLimit() != 5 {
		t.Fatalf("shared fastBudget hot-reload mismatch: public=%d resolve=%d", adm.public.currentPerPlatformLimit(), adm.resolve.currentPerPlatformLimit())
	}

	close(release)
	wg.Wait()

	// Conservation check: shared budget active map must be completely empty after drain.
	adm.fastBudget.mu.Lock()
	leaked := len(adm.fastBudget.active)
	adm.fastBudget.mu.Unlock()
	if leaked != 0 {
		t.Fatalf("fastBudget leaked active entries: %d", leaked)
	}
}

func TestPhaseCCoalescePoolMultiIPHotspotSingleIPAntiAbuseAndGenerationSafety(t *testing.T) {
	t.Run("multi_ip_hotspot_zero_false_429_and_catalog_isolation", func(t *testing.T) {
		c := loadCacheTestCatalog(t)
		var upstreamCalls atomic.Int64
		leaderEntered := make(chan struct{})
		releaseLeader := make(chan struct{})
		h, err := NewWithCacheConfig(c, map[string]Adapter{
			"douyin": AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
				if src == "https://www.douyin.com/video/7400000000000000001" {
					if upstreamCalls.Add(1) == 1 {
						close(leaderEntered)
						<-releaseLeader
					}
				}
				return makeSyntheticEnvelope("douyin", src, now, ""), nil
			}),
		}, func() time.Time { return time.Unix(1793448000, 0) }, nil, DefaultCacheConfig())
		if err != nil {
			t.Fatal(err)
		}

		cfg := DefaultAdmissionConfig()
		cfg.FastPerPlatformMaxConcurrency = 4 // Far smaller than 65 distinct IPs!
		cfg.Parse.QueueSize = 0
		cfg.Parse.QueueWait = 0
		cfg.CoalesceMaxWaitersPerKey = 64
		entry, err := WithAdmissionConfig(h, nil, "caddy", testEdgeKey, cfg)
		if err != nil {
			t.Fatal(err)
		}
		adm := entry.(*admission)
		hotPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000001")

		var wg sync.WaitGroup
		var okCount, r429Count atomic.Int64

		// 1. Start leader from IP #1.
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := call(entry, edgeRequest(hotPath, "198.51.100.1"))
			if w.Code == http.StatusOK {
				okCount.Add(1)
			} else if w.Code == http.StatusTooManyRequests {
				r429Count.Add(1)
			}
		}()
		<-leaderEntered

		// 2. Launch 64 distinct waiter IPs (total 65 = 1 leader + 64 maxWaitersPerKey).
		for i := 2; i <= 65; i++ {
			wg.Add(1)
			ip := fmt.Sprintf("198.51.100.%d", i)
			go func(clientIP string) {
				defer wg.Done()
				w := call(entry, edgeRequest(hotPath, clientIP))
				if w.Code == http.StatusOK {
					okCount.Add(1)
				} else if w.Code == http.StatusTooManyRequests {
					r429Count.Add(1)
				}
			}(ip)
		}
		// Wait for all 64 waiters to attach to the coalesce pool.
		deadline := time.Now().Add(2 * time.Second)
		for adm.coalesce.statsSnapshot().Active < 64 && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if got := adm.coalesce.statsSnapshot().Active; got != 64 {
			t.Fatalf("expected 64 active coalesce waiters, got %d", got)
		}
		// Public parse pool MUST still hold only 1 slot (the leader!), NOT 65!
		if got := adm.public.statsSnapshot().Active; got != 1 {
			t.Fatalf("coalesce leaked into public parse pool: public.active=%d, want 1", got)
		}
		// Catalog pool MUST be 100% idle and serve /api/platforms with 0 interference!
		if got := adm.catalog.statsSnapshot().Active; got != 0 {
			t.Fatalf("coalesce touched catalog pool: catalog.active=%d, want 0", got)
		}
		if w := call(entry, edgeRequest("/api/platforms?schema_version=1.0", "203.0.113.1")); w.Code != http.StatusOK {
			t.Fatalf("/api/platforms failed during coalesce burst: %d", w.Code)
		}
		// A distinct cold douyin URL still succeeds using the remaining 3/4 per-platform parse slots!
		otherPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000999")
		if w := call(entry, edgeRequest(otherPath, "203.0.113.2")); w.Code != http.StatusOK {
			t.Fatalf("distinct cold douyin URL starved by coalesced hotspot: %d", w.Code)
		}
		// 66th distinct IP exceeds CoalesceMaxWaitersPerKey=64 and does NOT bypass the per-key cap!
		if _, canCoalesce66 := h.peekInflightParse("/api/parse", "schema_version=1.0&url="+url.QueryEscape("https://www.douyin.com/video/7400000000000000001"), 64); canCoalesce66 {
			t.Fatal("peekInflightParse allowed > CoalesceMaxWaitersPerKey waiters")
		}

		close(releaseLeader)
		wg.Wait()

		if okCount.Load() != 65 || r429Count.Load() != 0 || upstreamCalls.Load() != 1 {
			t.Fatalf("S2 multi-IP hotspot failed: ok=%d r429=%d upstream=%d (want 65/0/1)", okCount.Load(), r429Count.Load(), upstreamCalls.Load())
		}
		if adm.coalesce.statsSnapshot().Active != 0 {
			t.Fatalf("coalesce pool leaked leases: %+v", adm.coalesce.statsSnapshot())
		}
	})

	t.Run("single_ip_100_concurrent_still_enforces_1_ok_99_429", func(t *testing.T) {
		c := loadCacheTestCatalog(t)
		leaderEntered := make(chan struct{})
		releaseLeader := make(chan struct{})
		h, err := NewWithCacheConfig(c, map[string]Adapter{
			"douyin": AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
				close(leaderEntered)
				<-releaseLeader
				return makeSyntheticEnvelope("douyin", src, now, ""), nil
			}),
		}, func() time.Time { return time.Unix(1793448000, 0) }, nil, DefaultCacheConfig())
		if err != nil {
			t.Fatal(err)
		}
		cfg := DefaultAdmissionConfig()
		cfg.Parse.QueueSize = 0
		cfg.Parse.QueueWait = 0
		entry, err := WithAdmissionConfig(h, nil, "caddy", testEdgeKey, cfg)
		if err != nil {
			t.Fatal(err)
		}
		hotPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000002")

		var okCount, r429Count atomic.Int64
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := call(entry, edgeRequest(hotPath, "198.51.100.77"))
			if w.Code == http.StatusOK {
				okCount.Add(1)
			} else if w.Code == http.StatusTooManyRequests {
				r429Count.Add(1)
			}
		}()
		<-leaderEntered

		for i := 0; i < 99; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				w := call(entry, edgeRequest(hotPath, "198.51.100.77"))
				if w.Code == http.StatusOK {
					okCount.Add(1)
				} else if w.Code == http.StatusTooManyRequests {
					r429Count.Add(1)
				}
			}()
		}
		// Give abusive burst time to be rejected before releasing leader.
		deadline := time.Now().Add(2 * time.Second)
		for r429Count.Load() < 99 && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		close(releaseLeader)
		wg.Wait()

		if okCount.Load() != 1 || r429Count.Load() != 99 {
			t.Fatalf("single-IP anti-abuse relaxed! got ok=%d r429=%d, want 1/99", okCount.Load(), r429Count.Load())
		}
	})

	t.Run("generation_mismatch_prevents_stale_coalesce_and_enforces_disabled_platform", func(t *testing.T) {
		c := loadCacheTestCatalog(t)
		leaderEntered := make(chan struct{})
		releaseLeader := make(chan struct{})
		h, err := NewWithCacheConfig(c, map[string]Adapter{
			"douyin": AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
				close(leaderEntered)
				<-releaseLeader
				return makeSyntheticEnvelope("douyin", src, now, ""), nil
			}),
		}, func() time.Time { return time.Unix(1793448000, 0) }, nil, DefaultCacheConfig())
		if err != nil {
			t.Fatal(err)
		}
		entry, err := WithAdmissionConfig(h, nil, "caddy", testEdgeKey, DefaultAdmissionConfig())
		if err != nil {
			t.Fatal(err)
		}
		hotPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000003")

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = call(entry, edgeRequest(hotPath, "198.51.100.1"))
		}()
		<-leaderEntered

		// Capture a gen=0 probe before SIGHUP, then advance Generation by disabling douyin.
		probe, ok := h.peekInflightParse("/api/parse", "schema_version=1.0&url="+url.QueryEscape("https://www.douyin.com/video/7400000000000000003"), 64)
		if !ok {
			t.Fatal("expected active inflight probe before reload")
		}
		rt := DefaultRuntimeConfig()
		rt.CircuitBreaker.DisabledPlatforms = []string{"douyin"}
		if !ApplyRuntimeConfig(entry, h, rt, true, true) {
			t.Fatal("ApplyRuntimeConfig disable douyin failed")
		}
		// Stale probe MUST NOT coalesce under new generation!
		rec := httptest.NewRecorder()
		if h.tryServeCoalescedParse(rec, edgeRequest(hotPath, "198.51.100.2"), time.Now(), probe, 64) {
			t.Fatal("tryServeCoalescedParse must reject generation-mismatched probe")
		}
		// And a live HTTP request from another IP MUST receive 503 immediately without waiting on gen=0 leader!
		w := call(entry, edgeRequest(hotPath, "198.51.100.3"))
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 for disabled platform after SIGHUP, got %d %s", w.Code, w.Body.String())
		}

		close(releaseLeader)
		wg.Wait()
	})

	t.Run("zero_toctou_abandoned_leader_never_runs_upstream_under_coalesce", func(t *testing.T) {
		c := loadCacheTestCatalog(t)
		leaderEntered := make(chan struct{})
		h, err := NewWithCacheConfig(c, map[string]Adapter{
			"douyin": AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
				select {
				case <-leaderEntered:
				default:
					close(leaderEntered)
				}
				<-ctx.Done()
				return nil, ctx.Err()
			}),
		}, func() time.Time { return time.Unix(1793448000, 0) }, nil, DefaultCacheConfig())
		if err != nil {
			t.Fatal(err)
		}
		q := "schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000000004")
		ctx, cancel := context.WithCancel(context.Background())
		req := httptest.NewRequest(http.MethodGet, "/api/parse?"+q, nil).WithContext(ctx)
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			h.ServeHTTP(httptest.NewRecorder(), req)
		}()
		<-leaderEntered

		probe, ok := h.peekInflightParse("/api/parse", q, 64)
		if !ok {
			t.Fatal("expected active inflight probe")
		}
		// Cancel leader before waiter calls tryServeCoalescedParse.
		cancel()
		wg.Wait()

		rec := httptest.NewRecorder()
		if h.tryServeCoalescedParse(rec, httptest.NewRequest(http.MethodGet, "/api/parse?"+q, nil), time.Now(), probe, 64) {
			t.Fatal("tryServeCoalescedParse must return false on abandoned leader instead of starting upstream parse")
		}
		if rec.Body.Len() != 0 {
			t.Fatalf("tryServeCoalescedParse wrote body on false return: %s", rec.Body.String())
		}
	})

	t.Run("rollback_switches_and_env_validation", func(t *testing.T) {
		cfg, err := LoadAdmissionConfig(func(k string) string {
			switch k {
			case "DOKITOOL_FAST_FAIR_RATE":
				return "off"
			case "DOKITOOL_COALESCE_POOL":
				return "off"
			case "DOKITOOL_COALESCE_MAX_WAITERS_PER_KEY":
				return "32"
			case "DOKITOOL_EJS_CONCURRENCY":
				return "8"
			case "DOKITOOL_PARSE_PER_PLATFORM_RPS":
				return "20"
			case "DOKITOOL_PARSE_PER_PLATFORM_BURST":
				return "40"
			default:
				return ""
			}
		})
		if err != nil {
			t.Fatalf("valid Phase C env config rejected: %v", err)
		}
		if !cfg.DisableFastPerPlatformRate || !cfg.DisableCoalescePool ||
			cfg.CoalesceMaxWaitersPerKey != 32 || cfg.YouTubeEJS.GlobalConcurrency != 8 ||
			cfg.FastPerPlatformRPS != 20 || cfg.FastPerPlatformBurst != 40 {
			t.Fatalf("Phase C env overrides not applied: %+v", cfg)
		}

		// DOKITOOL_EJS_CONCURRENCY=1 clamps ClientConcurrency to 1 cleanly.
		oneEJS, err := LoadAdmissionConfig(func(k string) string {
			if k == "DOKITOOL_EJS_CONCURRENCY" {
				return "1"
			}
			return ""
		})
		if err != nil || oneEJS.YouTubeEJS.GlobalConcurrency != 1 || oneEJS.YouTubeEJS.ClientConcurrency != 1 {
			t.Fatalf("EJS=1 clamp failed: cfg=%+v err=%v", oneEJS.YouTubeEJS, err)
		}

		for _, tc := range []struct{ k, v string }{
			{"DOKITOOL_FAST_FAIR_RATE", "maybe"},
			{"DOKITOOL_COALESCE_POOL", "invalid"},
			{"DOKITOOL_COALESCE_MAX_WAITERS_PER_KEY", "0"},
			{"DOKITOOL_COALESCE_MAX_WAITERS_PER_KEY", "257"},
			{"DOKITOOL_EJS_CONCURRENCY", "0"},
			{"DOKITOOL_EJS_CONCURRENCY", "17"},
			{"DOKITOOL_PARSE_PER_PLATFORM_RPS", "-1"},
			{"DOKITOOL_PARSE_PER_PLATFORM_BURST", "0.5"},
		} {
			if _, err := LoadAdmissionConfig(func(k string) string {
				if k == tc.k {
					return tc.v
				}
				return ""
			}); err == nil {
				t.Fatalf("expected invalid %s=%q to be rejected", tc.k, tc.v)
			}
		}
	})
}

func TestPhaseC3Platform25RPSLockstepContentionFairness(t *testing.T) {
	runLockstep := func(platforms []string, perPlatformExplicitRPS float64) (window2to8, steady4to8 map[string]int) {
		cfg := DefaultAdmissionConfig()
		cfg.Parse.GlobalRPS = 50
		cfg.Parse.GlobalBurst = 50
		cfg.Parse.GlobalConcurrency = 64
		cfg.Parse.ClientBurst = 1000
		cfg.Parse.ClientRPS = 1000
		cfg.Parse.ClientConcurrency = 64
		cfg.Parse.QueueSize = 0
		cfg.Parse.QueueWait = 0
		cfg.FastPerPlatformRPS = perPlatformExplicitRPS
		cfg.FastPerPlatformBurst = 0
		if perPlatformExplicitRPS > 0 {
			cfg.FastPerPlatformBurst = 25
		}
		rateEnabled, perRate, perBurst := effectiveFastPerPlatformRate(cfg)
		fb := newFastPlatformBudget(
			cfg.FastPerPlatformMaxConcurrency,
			rateEnabled,
			cfg.FastPerPlatformRPS > 0,
			cfg.FastPerPlatformBurst > 0,
			perRate,
			perBurst,
		)
		p := newConfiguredPoolWithBudget(cfg.Parse, cfg.MaxClients, fb)
		fb.registerPeer(p)

		base := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
		window2to8 = make(map[string]int, len(platforms))
		steady4to8 = make(map[string]int, len(platforms))
		// 8 seconds at 25 RPS per platform = 200 ticks @ 40ms intervals:
		// [2s, 8s) = 150 ticks (includes tail of burst drain), [4s, 8s) = 100 ticks (pure post-burst steady state).
		for tick := 0; tick < 200; tick++ {
			now := base.Add(time.Duration(tick) * 40 * time.Millisecond)
			for idx, plat := range platforms {
				ip := netip.AddrFrom4([4]byte{198, 51, byte(idx + 1), byte((tick % 200) + 1)})
				rel, retry, _ := p.acquireContextForPlatform(context.Background(), ip, now, plat)
				if retry == 0 && rel != nil {
					rel()
					if tick >= 50 {
						window2to8[plat]++
					}
					if tick >= 100 {
						steady4to8[plat]++
					}
				}
			}
		}
		return window2to8, steady4to8
	}

	// 1. Control: explicit static 25 RPS cap (0.5 * GlobalRPS) under 3x25=75 > 50 lockstep starves 3rd platform to 0%.
	staticW, staticS := runLockstep([]string{"douyin", "xiaohongshu", "pinterest"}, 25)
	t.Logf("C-R2 static 25 RPS cap (3x25 lockstep): [2s,8s)/150=%+v [4s,8s)/100=%+v", staticW, staticS)
	if staticW["pinterest"] != 0 || staticS["pinterest"] != 0 {
		t.Fatalf("expected static 25 RPS control to expose 3rd-platform lockstep starvation, got w=%+v s=%+v", staticW, staticS)
	}

	// 2. Default auto mode (FastPerPlatformRPS=0): congestion-aware proportional share eliminates starvation
	// and converges to exact ~1/3 symmetric share (16.67 RPS = 66..67 / 100) in steady state.
	auto3W, auto3S := runLockstep([]string{"douyin", "xiaohongshu", "pinterest"}, 0)
	t.Logf("C-R2 auto proportional cap (3x25 lockstep): [2s,8s)/150=%+v [4s,8s)/100=%+v", auto3W, auto3S)
	for _, plat := range []string{"douyin", "xiaohongshu", "pinterest"} {
		if auto3W[plat] < 80 {
			t.Fatalf("3-platform lockstep [2s,8s) starved %s: got %d/150 (all=%+v)", plat, auto3W[plat], auto3W)
		}
		if auto3S[plat] < 64 || auto3S[plat] > 70 {
			t.Fatalf("3-platform lockstep steady [4s,8s) out of range for %s: got %d/100 (all=%+v)", plat, auto3S[plat], auto3S)
		}
	}

	// 3. 4-platform lockstep (4x25=100 > 50): each receives exact ~1/4 share (12.5 RPS = 50 / 100) in steady state.
	auto4W, auto4S := runLockstep([]string{"douyin", "xiaohongshu", "pinterest", "bilibili"}, 0)
	t.Logf("C-R2 auto proportional cap (4x25 lockstep): [2s,8s)/150=%+v [4s,8s)/100=%+v", auto4W, auto4S)
	for _, plat := range []string{"douyin", "xiaohongshu", "pinterest", "bilibili"} {
		if auto4S[plat] < 48 || auto4S[plat] > 52 {
			t.Fatalf("4-platform lockstep steady [4s,8s) out of range for %s: got %d/100 (all=%+v)", plat, auto4S[plat], auto4S)
		}
	}

	// 4. Uncongested workload (1 busy 20 RPS + 4 quiet 0.5 RPS = 22 < 50): busy platform gets 100%, zero false throttling.
	cfg := DefaultAdmissionConfig()
	cfg.Parse.GlobalRPS = 50
	cfg.Parse.GlobalBurst = 50
	cfg.Parse.ClientBurst = 1000
	cfg.Parse.ClientRPS = 1000
	cfg.Parse.ClientConcurrency = 64
	rateEnabled, perRate, perBurst := effectiveFastPerPlatformRate(cfg)
	fb := newFastPlatformBudget(cfg.FastPerPlatformMaxConcurrency, rateEnabled, false, false, perRate, perBurst)
	p := newConfiguredPoolWithBudget(cfg.Parse, cfg.MaxClients, fb)
	base := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	busyOK := 0
	for tick := 0; tick < 120; tick++ { // 6s @ 20 RPS = 120 reqs
		now := base.Add(time.Duration(tick) * 50 * time.Millisecond)
		if tick%40 == 0 {
			for qIdx, qp := range []string{"xiaohongshu", "pinterest", "bilibili", "kuaishou"} {
				rel, retry, _ := p.acquireContextForPlatform(context.Background(), netip.AddrFrom4([4]byte{198, 51, 20, byte(qIdx + 1)}), now, qp)
				if retry == 0 && rel != nil {
					rel()
				}
			}
		}
		rel, retry, _ := p.acquireContextForPlatform(context.Background(), netip.AddrFrom4([4]byte{198, 51, 21, byte((tick % 200) + 1)}), now, "douyin")
		if retry == 0 && rel != nil {
			rel()
			busyOK++
		}
	}
	if busyOK != 120 {
		t.Fatalf("uncongested busy platform was falsely throttled by quiet platforms: %d/120", busyOK)
	}
}

func TestPhaseCSameIPAlternatingParseAndCoalesceRespectsInflightAndRateBudget(t *testing.T) {
	cat, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	baseTime := time.Date(2026, 12, 4, 13, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	curTime := baseTime
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}

	var (
		hotMu      sync.Mutex
		hotEntered chan struct{}
		hotRelease chan struct{}
	)
	resetHot := func() {
		hotMu.Lock()
		hotEntered = make(chan struct{})
		hotRelease = make(chan struct{})
		hotMu.Unlock()
	}

	h, err := NewWithCacheConfig(cat, map[string]Adapter{
		"douyin": AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
			if strings.Contains(src, "74000000000000099") {
				hotMu.Lock()
				ent, rel := hotEntered, hotRelease
				hotMu.Unlock()
				select {
				case <-ent:
				default:
					close(ent)
				}
				select {
				case <-rel:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return makeSyntheticEnvelope("douyin", src, now, "", "item-1"), nil
		}),
	}, nowFn, nil, DefaultCacheConfig())
	if err != nil {
		t.Fatal(err)
	}

	cfg := DefaultAdmissionConfig()
	cfg.Parse.ClientConcurrency = 1
	cfg.Parse.ClientBurst = 4
	cfg.Parse.ClientRPS = 12.0 / 60 // 0.2 RPS (2 tokens per 10s)
	cfg.Parse.QueueSize = 0
	cfg.Parse.QueueWait = 0
	// Deliberately open Coalesce client bucket wide to prove targetPool.chargeClient
	// enforces the unified single-IP long-term rate limit across both paths.
	cfg.Coalesce.ClientBurst = 100
	cfg.Coalesce.ClientRPS = 100
	cfg.Coalesce.ClientConcurrency = 1

	entry, err := WithAdmissionConfig(h, nil, "direct", "", cfg)
	if err != nil {
		t.Fatal(err)
	}
	adm := entry.(*admission)
	adm.now = nowFn

	const (
		leaderIP = "198.51.100.10:12345"
		clientIP = "198.51.100.99:54321"
	)

	// Subtest A: reverse in-flight order (coalesce FIRST -> normal uncached /api/parse SECOND)
	// MUST reject the 2nd concurrent request with 429 so 1 IP never exceeds ClientConcurrency=1.
	t.Run("reverse_inflight_coalesce_then_normal_parse_rejected", func(t *testing.T) {
		resetHot()
		hotURL := "https://www.douyin.com/video/7400000000000009901"
		hotReqPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape(hotURL)
		otherReqPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000001101")

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := httptest.NewRequest(http.MethodGet, hotReqPath, nil)
			r.RemoteAddr = leaderIP
			entry.ServeHTTP(httptest.NewRecorder(), r)
		}()
		hotMu.Lock()
		ent, rel := hotEntered, hotRelease
		hotMu.Unlock()
		<-ent

		coalRec := httptest.NewRecorder()
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := httptest.NewRequest(http.MethodGet, hotReqPath, nil)
			r.RemoteAddr = clientIP
			entry.ServeHTTP(coalRec, r)
		}()

		// Wait until clientIP is genuinely active in coalesce pool.
		deadline := time.Now().Add(2 * time.Second)
		clientAddr := netip.MustParseAddr("198.51.100.99")
		for adm.coalesce.clientActive(clientAddr) < 1 {
			if time.Now().After(deadline) {
				close(rel)
				wg.Wait()
				t.Fatal("timed out waiting for clientIP to enter coalesce pool")
			}
			time.Sleep(2 * time.Millisecond)
		}

		// Now send normal uncached /api/parse from the SAME IP while still waiting in coalesce.
		normalRec := httptest.NewRecorder()
		normalReq := httptest.NewRequest(http.MethodGet, otherReqPath, nil)
		normalReq.RemoteAddr = clientIP
		entry.ServeHTTP(normalRec, normalReq)

		close(rel)
		wg.Wait()

		if coalRec.Code != http.StatusOK {
			t.Fatalf("coalesced request expected 200, got %d (%s)", coalRec.Code, coalRec.Body.String())
		}
		if normalRec.Code != http.StatusTooManyRequests {
			t.Fatalf("normal parse while same IP active in coalesce expected 429, got %d (%s)", normalRec.Code, normalRec.Body.String())
		}
	})

	// Subtest B: alternating sequential normal /api/parse and coalesce requests from the SAME IP
	// strictly share Parse.ClientBurst (4) and Parse.ClientRPS (0.2 RPS) with zero 2x amplification.
	t.Run("alternating_normal_and_coalesce_share_single_ip_rate_budget", func(t *testing.T) {
		altIP := "198.51.100.77:40000"
		runCoalescedOnce := func(idx int) int {
			resetHot()
			hotURL := fmt.Sprintf("https://www.douyin.com/video/740000000000000995%02d", idx)
			hotReqPath := "/api/parse?schema_version=1.0&url=" + url.QueryEscape(hotURL)
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				r := httptest.NewRequest(http.MethodGet, hotReqPath, nil)
				r.RemoteAddr = fmt.Sprintf("198.51.101.%d:12345", idx+1)
				entry.ServeHTTP(httptest.NewRecorder(), r)
			}()
			hotMu.Lock()
			ent, rel := hotEntered, hotRelease
			hotMu.Unlock()
			<-ent

			rec := httptest.NewRecorder()
			wg.Add(1)
			go func() {
				defer wg.Done()
				r := httptest.NewRequest(http.MethodGet, hotReqPath, nil)
				r.RemoteAddr = altIP
				entry.ServeHTTP(rec, r)
			}()
			// Give waiter a moment to join or get 429, then release leader.
			time.Sleep(10 * time.Millisecond)
			close(rel)
			wg.Wait()
			return rec.Code
		}
		runNormalOnce := func(idx int) int {
			rec := httptest.NewRecorder()
			u := fmt.Sprintf("https://www.douyin.com/video/74000000000000022%02d", idx)
			r := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(u), nil)
			r.RemoteAddr = altIP
			entry.ServeHTTP(rec, r)
			return rec.Code
		}

		// At t=0: alternate normal & coalesce 10 times -> strictly 4 OK / 6 429 (Parse.ClientBurst = 4).
		okBurst, rlBurst := 0, 0
		for i := 0; i < 10; i++ {
			var code int
			if i%2 == 0 {
				code = runNormalOnce(i)
			} else {
				code = runCoalescedOnce(i)
			}
			switch code {
			case http.StatusOK:
				okBurst++
			case http.StatusTooManyRequests:
				rlBurst++
			default:
				t.Fatalf("burst iter %d unexpected status %d", i, code)
			}
		}
		if okBurst != 4 || rlBurst != 6 {
			t.Fatalf("alternating burst at t=0: got %d OK / %d 429, want 4 OK / 6 429", okBurst, rlBurst)
		}

		// Advance +10s (+2.0 tokens at 0.2 RPS): alternate 6 more times -> strictly 2 OK / 4 429.
		clockMu.Lock()
		curTime = curTime.Add(10 * time.Second)
		clockMu.Unlock()
		okRefill, rlRefill := 0, 0
		for i := 10; i < 16; i++ {
			var code int
			if i%2 == 0 {
				code = runCoalescedOnce(i)
			} else {
				code = runNormalOnce(i)
			}
			switch code {
			case http.StatusOK:
				okRefill++
			case http.StatusTooManyRequests:
				rlRefill++
			default:
				t.Fatalf("refill iter %d unexpected status %d", i, code)
			}
		}
		if okRefill != 2 || rlRefill != 4 {
			t.Fatalf("alternating +10s sustained rate: got %d OK / %d 429, want 2 OK / 4 429", okRefill, rlRefill)
		}
	})
}
