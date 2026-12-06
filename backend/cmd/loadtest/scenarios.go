package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/api"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/youtube"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

// sampleProcessTreeRSSMiB measures the current process plus all live child/descendant
// subprocesses (e.g. Deno EJS workers) in MiB via standard POSIX `ps`, so subprocess
// memory footprints invisible to runtime.MemStats are captured accurately.
func sampleProcessTreeRSSMiB() float64 {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ps", "-axo", "pid=,ppid=,rss=").Output()
	if err != nil {
		return 0
	}
	rootPID := os.Getpid()
	children := make(map[int][]int)
	rssKB := make(map[int]int64)
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			continue
		}
		pid, err1 := strconv.Atoi(fields[0])
		ppid, err2 := strconv.Atoi(fields[1])
		kb, err3 := strconv.ParseInt(fields[2], 10, 64)
		if err1 != nil || err2 != nil || err3 != nil {
			continue
		}
		children[ppid] = append(children[ppid], pid)
		rssKB[pid] = kb
	}
	var totalKB int64
	visited := make(map[int]bool)
	queue := []int{rootPID}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		if visited[cur] {
			continue
		}
		visited[cur] = true
		totalKB += rssKB[cur]
		queue = append(queue, children[cur]...)
	}
	return float64(totalKB) / 1024.0
}

type loadtestFetchFunc func(context.Context, fetch.Request) (fetch.Response, error)

func (f loadtestFetchFunc) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	return f(ctx, req)
}

func runScenario(cfg config, out io.Writer) error {
	var results []tierResult
	var err error
	switch cfg.scenario {
	case "hot-stampede":
		results, err = runHotStampedeScenario(cfg)
	case "fault-isolation":
		results, err = runFaultIsolationScenario(cfg)
	case "cache-penetration":
		results, err = runCachePenetrationScenario(cfg)
	case "finalize-ejs":
		results, err = runFinalizeEJSScenario(cfg)
	default:
		return fmt.Errorf("unknown scenario %q", cfg.scenario)
	}
	if err != nil {
		return err
	}
	if cfg.jsonOutput {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(results)
	}
	printScenarioMarkdown(out, cfg, results)
	return nil
}

func printScenarioMarkdown(out io.Writer, cfg config, results []tierResult) {
	fmt.Fprintf(out, "### Scenario: `%s` (profile=%s, duration=%s)\n\n", cfg.scenario, cfg.profile, cfg.duration)
	fmt.Fprintln(out, "| Target RPS | Total Reqs | 200 OK % | 429 % | Other % | OK p50 / p95 (ms) | Upstreams (Fast/Slow) | Cache Hit / Stale / Miss / SF | Peak Heap / Tree RSS (MiB) | Notes |")
	fmt.Fprintln(out, "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |")
	for _, r := range results {
		fmt.Fprintf(out, "| %.0f | %d | %.2f%% | %.2f%% | %.2f%% | %.1f / %.1f | %d / %d | %d / %d / %d / %d | %.1f / %.1f | %s |\n",
			r.TargetRPS,
			r.Overall.Requests,
			r.Overall.OKPct,
			r.Overall.R429Pct,
			r.Overall.OtherPct,
			r.Overall.OKP50MS, r.Overall.OKP95MS,
			r.FastUpstreams, r.SlowUpstreams,
			r.CacheHits, r.CacheStaleHits, r.CacheMisses, r.SingleflightShared,
			r.PeakHeapAllocMiB, r.PeakTreeRSSMiB,
			r.ScenarioNotes,
		)
	}
}

func startLocalScenarioServer(handler *api.Handler, limits api.AdmissionConfig) (baseURL, edgeKey string, cleanup func(), err error) {
	edgeKey, err = randomHex(16)
	if err != nil {
		return "", "", nil, err
	}
	entry, err := api.WithAdmissionConfig(handler, nil, "caddy", edgeKey, limits)
	if err != nil {
		return "", "", nil, err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", "", nil, err
	}
	srv := &http.Server{
		Handler:           entry,
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      50 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	go func() { _ = srv.Serve(ln) }()
	return "http://" + ln.Addr().String(), edgeKey, func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}, nil
}

// runHotStampedeScenario fires 120 distinct IPs simultaneously at a single hot
// slow YouTube URL alongside 20 concurrent unrelated YouTube URLs, proving:
// - 1 upstream call for the hot URL,
// - up to 64 coalesced waiters + fail-fast 429 on overflow,
// - 0 upstream slots stolen from unrelated YouTube requests.
func runHotStampedeScenario(cfg config) ([]tierResult, error) {
	cat, err := loadFullCatalog()
	if err != nil {
		return nil, err
	}
	var hotCalls, otherCalls atomic.Int64
	hotLatency := min(cfg.slowLatency, 250*time.Millisecond)
	if hotLatency < 20*time.Millisecond {
		hotLatency = 20 * time.Millisecond
	}
	h, err := api.NewWithCacheConfig(cat, map[string]api.Adapter{
		"youtube": api.AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
			if strings.Contains(src, "HOTSTAMP001") {
				hotCalls.Add(1)
				select {
				case <-time.After(hotLatency):
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			} else {
				otherCalls.Add(1)
				select {
				case <-time.After(15 * time.Millisecond):
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return syntheticEnvelope("youtube", src, now), nil
		}),
	}, time.Now, nil, api.DefaultCacheConfig())
	if err != nil {
		return nil, err
	}
	limits := api.DefaultAdmissionConfig()
	baseURL, edgeKey, cleanup, err := startLocalScenarioServer(h, limits)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	client := newLoopbackClient(256, 15*time.Second)
	defer client.CloseIdleConnections()

	const hotWave = 120
	const otherWave = 12
	var wg sync.WaitGroup
	var mu sync.Mutex
	var hotOK, hot429, hotOther, otherOK, otherErr int64
	var okLats []float64
	start := time.Now()
	hotTarget := baseURL + "/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.youtube.com/watch?v=HOTSTAMP001")

	// Fire 1 leader first so it enters inflight cleanly, then burst 119 hot IPs + 12 unrelated IPs.
	wg.Add(1)
	go func() {
		defer wg.Done()
		t0 := time.Now()
		req, _ := http.NewRequest(http.MethodGet, hotTarget, nil)
		req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		req.Header.Set("X-DokiTool-Client-IP", "198.51.100.1")
		resp, err := client.Do(req)
		st := 0
		if err == nil && resp != nil {
			st = resp.StatusCode
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
		mu.Lock()
		if st == http.StatusOK {
			hotOK++
			okLats = append(okLats, float64(time.Since(t0).Microseconds())/1000.0)
		} else if st == http.StatusTooManyRequests {
			hot429++
		} else {
			hotOther++
		}
		mu.Unlock()
	}()
	time.Sleep(20 * time.Millisecond)

	for i := 1; i < hotWave; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			t0 := time.Now()
			req, _ := http.NewRequest(http.MethodGet, hotTarget, nil)
			req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
			req.Header.Set("X-DokiTool-Client-IP", clientIPForIndex(uint64(idx+1), 8192))
			resp, err := client.Do(req)
			st := 0
			if err == nil && resp != nil {
				st = resp.StatusCode
				_, _ = io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
			}
			mu.Lock()
			if st == http.StatusOK {
				hotOK++
				okLats = append(okLats, float64(time.Since(t0).Microseconds())/1000.0)
			} else if st == http.StatusTooManyRequests {
				hot429++
			} else {
				hotOther++
			}
			mu.Unlock()
		}(i)
	}
	for i := 0; i < otherWave; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			t0 := time.Now()
			u := baseURL + "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://www.youtube.com/watch?v=OTHERVID%03d", idx+1))
			req, _ := http.NewRequest(http.MethodGet, u, nil)
			req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
			req.Header.Set("X-DokiTool-Client-IP", fmt.Sprintf("198.51.120.%d", idx+1))
			resp, err := client.Do(req)
			st := 0
			if err == nil && resp != nil {
				st = resp.StatusCode
				_, _ = io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
			}
			mu.Lock()
			if st == http.StatusOK {
				otherOK++
				okLats = append(okLats, float64(time.Since(t0).Microseconds())/1000.0)
			} else {
				otherErr++
			}
			mu.Unlock()
		}(i)
	}
	wg.Wait()
	elapsed := time.Since(start).Seconds()
	slices.Sort(okLats)
	snap := h.Stats().Snapshot()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	total := hotOK + hot429 + hotOther + otherOK + otherErr
	okTotal := hotOK + otherOK
	return []tierResult{{
		Profile:     cfg.profile,
		TargetRPS:   float64(hotWave + otherWave),
		AchievedRPS: float64(total) / elapsed,
		DurationSec: elapsed,
		Overall: classSummary{
			Requests:  total,
			OK:        okTotal,
			RateLimit: hot429,
			OtherErr:  hotOther + otherErr,
			OKPct:     float64(okTotal) * 100 / float64(total),
			R429Pct:   float64(hot429) * 100 / float64(total),
			OtherPct:  float64(hotOther+otherErr) * 100 / float64(total),
			OKP50MS:   percentileSorted(okLats, 0.50),
			OKP95MS:   percentileSorted(okLats, 0.95),
		},
		SlowUpstreams:      hotCalls.Load() + otherCalls.Load(),
		CacheHits:          snap.Cache.Total.Hits,
		CacheMisses:        snap.Cache.Total.Misses,
		SingleflightShared: snap.Cache.Total.SingleflightShared,
		CacheEntries:       snap.Cache.Entries,
		CacheBytes:         snap.Cache.Bytes,
		PeakHeapAllocMiB:   float64(ms.HeapAlloc) / (1024 * 1024),
		PeakTreeRSSMiB:     sampleProcessTreeRSSMiB(),
		ScenarioNotes:      fmt.Sprintf("hot_upstreams=%d hot_ok=%d hot_429=%d unrelated_ok=%d/%d", hotCalls.Load(), hotOK, hot429, otherOK, otherWave),
	}}, nil
}

// runFaultIsolationScenario injects upstream HTTP 429 on X while serving Douyin,
// verifying X circuit breaker trips cleanly without affecting Douyin 200 OK rate.
func runFaultIsolationScenario(cfg config) ([]tierResult, error) {
	cat, err := loadFullCatalog()
	if err != nil {
		return nil, err
	}
	var xCalls, dyCalls atomic.Int64
	h, err := api.NewWithCacheConfig(cat, map[string]api.Adapter{
		"x": api.AdapterFunc(func(_ context.Context, _ string, _ int64) (unified.Object, error) {
			xCalls.Add(1)
			return unified.ContractError("RATE_LIMITED", "上游频率受限", true), nil
		}),
		"douyin": api.AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			dyCalls.Add(1)
			time.Sleep(10 * time.Millisecond)
			return syntheticEnvelope("douyin", src, now), nil
		}),
	}, time.Now, nil, api.DefaultCacheConfig())
	if err != nil {
		return nil, err
	}
	baseURL, edgeKey, cleanup, err := startLocalScenarioServer(h, api.DefaultAdmissionConfig())
	if err != nil {
		return nil, err
	}
	defer cleanup()

	client := newLoopbackClient(128, 10*time.Second)
	defer client.CloseIdleConnections()

	var dyOK, dyErr, x429, x503 int64
	var okLats []float64
	start := time.Now()
	// 30 X requests (first 5 trip CB -> remaining 25 fast-fail 503 with 0 upstream calls) + 30 Douyin requests.
	for i := 0; i < 30; i++ {
		u := baseURL + "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://x.com/u/status/500000000000000%02d", i))
		req, _ := http.NewRequest(http.MethodGet, u, nil)
		req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		req.Header.Set("X-DokiTool-Client-IP", fmt.Sprintf("198.51.130.%d", i+1))
		resp, err := client.Do(req)
		if err == nil && resp != nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if resp.StatusCode == http.StatusTooManyRequests {
				x429++
			} else if resp.StatusCode == http.StatusServiceUnavailable {
				x503++
			}
		}
		t0 := time.Now()
		du := baseURL + "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://www.douyin.com/video/7400000000000088%03d", i))
		dreq, _ := http.NewRequest(http.MethodGet, du, nil)
		dreq.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		dreq.Header.Set("X-DokiTool-Client-IP", fmt.Sprintf("198.51.131.%d", i+1))
		dresp, derr := client.Do(dreq)
		if derr == nil && dresp != nil {
			_, _ = io.Copy(io.Discard, dresp.Body)
			dresp.Body.Close()
			if dresp.StatusCode == http.StatusOK {
				dyOK++
				okLats = append(okLats, float64(time.Since(t0).Microseconds())/1000.0)
			} else {
				dyErr++
			}
		} else {
			dyErr++
		}
	}
	elapsed := time.Since(start).Seconds()
	slices.Sort(okLats)
	snap := h.Stats().Snapshot()
	var openCBs []string
	for _, cb := range snap.CircuitBreakers {
		if cb.State == api.CircuitStateOpen {
			openCBs = append(openCBs, cb.Platform)
		}
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	total := int64(60)
	return []tierResult{{
		Profile:             cfg.profile,
		TargetRPS:           60,
		AchievedRPS:         float64(total) / elapsed,
		DurationSec:         elapsed,
		Overall:             classSummary{Requests: total, OK: dyOK, RateLimit: x429, OtherErr: x503 + dyErr, OKPct: float64(dyOK) * 100 / float64(total), R429Pct: float64(x429) * 100 / float64(total), OtherPct: float64(x503+dyErr) * 100 / float64(total), OKP50MS: percentileSorted(okLats, 0.50), OKP95MS: percentileSorted(okLats, 0.95)},
		FastUpstreams:       dyCalls.Load(),
		SlowUpstreams:       xCalls.Load(),
		CacheHits:           snap.Cache.Total.Hits,
		CacheMisses:         snap.Cache.Total.Misses,
		OpenCircuitBreakers: openCBs,
		PeakHeapAllocMiB:    float64(ms.HeapAlloc) / (1024 * 1024),
		PeakTreeRSSMiB:      sampleProcessTreeRSSMiB(),
		ScenarioNotes:       fmt.Sprintf("x_upstreams=%d/30 x_503_fastfail=%d douyin_ok=%d/30 open_cb=%v", xCalls.Load(), x503, dyOK, openCBs),
	}}, nil
}

// runCachePenetrationScenario mixes invalid 400/405 floods + randomized ?igsh= /
// ?s=20&t= query variants on hot Instagram/X URLs to prove URL canonicalization
// and zero global-bucket starvation.
func runCachePenetrationScenario(cfg config) ([]tierResult, error) {
	cat, err := loadFullCatalog()
	if err != nil {
		return nil, err
	}
	var igCalls, xCalls atomic.Int64
	h, err := api.NewWithCacheConfig(cat, map[string]api.Adapter{
		"instagram": api.AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			igCalls.Add(1)
			return syntheticEnvelope("instagram", src, now), nil
		}),
		"x": api.AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			xCalls.Add(1)
			return syntheticEnvelope("x", src, now), nil
		}),
	}, time.Now, nil, api.DefaultCacheConfig())
	if err != nil {
		return nil, err
	}
	limits := api.DefaultAdmissionConfig()
	baseURL, edgeKey, cleanup, err := startLocalScenarioServer(h, limits)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	client := newLoopbackClient(128, 10*time.Second)
	defer client.CloseIdleConnections()

	var okCnt, badCnt, errCnt int64
	var okLats []float64
	start := time.Now()
	// 120 invalid requests from distinct IPs + 40 Instagram ?igsh= variants + 40 X ?s=20&t= variants.
	for i := 0; i < 120; i++ {
		req, _ := http.NewRequest(http.MethodGet, baseURL+"/api/parse?schema_version=1.0", nil)
		req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		req.Header.Set("X-DokiTool-Client-IP", clientIPForIndex(uint64(i+1), 8192))
		resp, err := client.Do(req)
		if err == nil && resp != nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if resp.StatusCode == http.StatusBadRequest {
				badCnt++
			} else {
				errCnt++
			}
		}
	}
	for i := 0; i < 40; i++ {
		t0 := time.Now()
		u1 := baseURL + "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://www.instagram.com/reel/CTApqC8BGWd/?igsh=rand_%d", i))
		req1, _ := http.NewRequest(http.MethodGet, u1, nil)
		req1.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		req1.Header.Set("X-DokiTool-Client-IP", fmt.Sprintf("198.51.140.%d", i+1))
		resp1, err1 := client.Do(req1)
		if err1 == nil && resp1 != nil {
			_, _ = io.Copy(io.Discard, resp1.Body)
			resp1.Body.Close()
			if resp1.StatusCode == http.StatusOK {
				okCnt++
				okLats = append(okLats, float64(time.Since(t0).Microseconds())/1000.0)
			} else {
				errCnt++
			}
		}
		t1 := time.Now()
		u2 := baseURL + "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://x.com/user_%d/status/1800000000000000001?s=20&t=rand_%d", i, i))
		req2, _ := http.NewRequest(http.MethodGet, u2, nil)
		req2.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		req2.Header.Set("X-DokiTool-Client-IP", fmt.Sprintf("198.51.141.%d", i+1))
		resp2, err2 := client.Do(req2)
		if err2 == nil && resp2 != nil {
			_, _ = io.Copy(io.Discard, resp2.Body)
			resp2.Body.Close()
			if resp2.StatusCode == http.StatusOK {
				okCnt++
				okLats = append(okLats, float64(time.Since(t1).Microseconds())/1000.0)
			} else {
				errCnt++
			}
		}
	}
	elapsed := time.Since(start).Seconds()
	slices.Sort(okLats)
	snap := h.Stats().Snapshot()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	total := okCnt + badCnt + errCnt
	return []tierResult{{
		Profile:          cfg.profile,
		TargetRPS:        200,
		AchievedRPS:      float64(total) / elapsed,
		DurationSec:      elapsed,
		Overall:          classSummary{Requests: total, OK: okCnt, OtherErr: badCnt + errCnt, OKPct: float64(okCnt) * 100 / float64(total), OtherPct: float64(badCnt+errCnt) * 100 / float64(total), OKP50MS: percentileSorted(okLats, 0.50), OKP95MS: percentileSorted(okLats, 0.95)},
		SlowUpstreams:    igCalls.Load() + xCalls.Load(),
		CacheHits:        snap.Cache.Total.Hits,
		CacheMisses:      snap.Cache.Total.Misses,
		CacheEntries:     snap.Cache.Entries,
		CacheBytes:       snap.Cache.Bytes,
		PeakHeapAllocMiB: float64(ms.HeapAlloc) / (1024 * 1024),
		PeakTreeRSSMiB:   sampleProcessTreeRSSMiB(),
		ScenarioNotes:    fmt.Sprintf("invalid_400=%d/120 ig_upstreams=%d/40 x_upstreams=%d/40 valid_ok=%d/80", badCnt, igCalls.Load(), xCalls.Load(), okCnt),
	}}, nil
}

// runFinalizeEJSScenario benchmarks the REAL zero-permission Deno EJS worker pool
// completely offline using testdata/ejs + player_base_fixture.js + finalize_sample_46.json
// across each configured RPS tier, measuring warm/cold solves and real OS process-tree RSS.
func runFinalizeEJSScenario(cfg config) ([]tierResult, error) {
	denoBin := strings.TrimSpace(os.Getenv("DOKITOOL_DENO_BINARY"))
	if denoBin == "" {
		if p, err := exec.LookPath("deno"); err == nil {
			denoBin = p
		}
	}
	if denoBin == "" {
		return nil, fmt.Errorf("finalize-ejs scenario requires pinned deno %s in PATH or DOKITOOL_DENO_BINARY", youtube.PinnedDenoVersion)
	}
	ytTestdata := filepath.Join("internal", "platform", "youtube", "testdata")
	if _, err := os.Stat(ytTestdata); err != nil {
		ytTestdata = filepath.Join("backend", "internal", "platform", "youtube", "testdata")
	}
	ejsDir := filepath.Join(ytTestdata, "ejs")
	playerRaw, err := os.ReadFile(filepath.Join(ytTestdata, "player_base_fixture.js"))
	if err != nil {
		return nil, fmt.Errorf("read player fixture: %w", err)
	}
	sampleRaw, err := os.ReadFile(filepath.Join(ytTestdata, "finalize_sample_46.json"))
	if err != nil {
		return nil, fmt.Errorf("read finalize sample: %w", err)
	}
	var sampleMap map[string]any
	if err := json.Unmarshal(sampleRaw, &sampleMap); err != nil {
		return nil, err
	}

	sb, err := youtube.NewEJSSandbox(youtube.SandboxConfig{
		DenoBinary:     denoBin,
		EJSDir:         ejsDir,
		MaxConcurrency: 4,
		Mode:           youtube.EJSModePool,
	})
	if err != nil {
		return nil, fmt.Errorf("NewEJSSandbox: %w", err)
	}
	defer sb.Close()

	// Offline stub executor serves the local player_base_fixture.js once to prime player cache.
	const playerID = "a5c2aafe"
	stubExec := loadtestFetchFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
		if strings.Contains(req.URL, "iframe_api") {
			return fetch.Response{
				StatusCode: http.StatusOK,
				URL:        req.URL,
				Body:       []byte(`var x = "https://www.youtube.com/s/player/` + playerID + `/player_ias.vflset/en_US/base.js";`),
			}, nil
		}
		return fetch.Response{
			StatusCode: http.StatusOK,
			URL:        req.URL,
			Body:       playerRaw,
		}, nil
	})
	helper, err := youtube.NewHelper(stubExec, sb, time.Now)
	if err != nil {
		return nil, err
	}
	if _, st := helper.Context(context.Background()); st != http.StatusOK {
		return nil, fmt.Errorf("failed to prime offline YouTube helper context: status=%d", st)
	}
	sampleMap["player_id"] = playerID
	baseBody, err := json.Marshal(sampleMap)
	if err != nil {
		return nil, err
	}

	cat, err := loadFullCatalog()
	if err != nil {
		return nil, err
	}
	h, err := api.NewWithCacheConfig(cat, nil, time.Now, nil, api.DefaultCacheConfig())
	if err != nil {
		return nil, err
	}
	h.SetYouTubeHelper(helper)

	limits := api.DefaultAdmissionConfig()
	baseURL, edgeKey, cleanup, err := startLocalScenarioServer(h, limits)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	client := newLoopbackClient(128, 15*time.Second)
	defer client.CloseIdleConnections()

	results := make([]tierResult, 0, len(cfg.rpsList))
	for tierIdx, targetRPS := range cfg.rpsList {
		// Alternate between warm-cached challenges (hotRatio) and unique uncached n challenges
		// (1 - hotRatio) to profile both challengeLRU fast-path and live Deno worker pool saturation!
		var okCnt, r429Cnt, errCnt int64
		var mu sync.Mutex
		var okLats []float64
		var peakTreeRSS float64
		var wg sync.WaitGroup
		start := time.Now()
		endTime := start.Add(cfg.duration)
		interval := time.Duration(float64(time.Second) / targetRPS)
		if interval < time.Millisecond {
			interval = time.Millisecond
		}
		nextSend := start
		var seq uint64
		for {
			now := time.Now()
			if !now.Before(endTime) {
				break
			}
			if wait := nextSend.Sub(now); wait > 0 {
				time.Sleep(wait)
				if !time.Now().Before(endTime) {
					break
				}
			}
			nextSend = nextSend.Add(interval)
			seq++
			useCached := float64(seq%100)/100.0 < cfg.hotRatio
			body := baseBody
			if !useCached {
				// Mutate n challenge tokens cleanly (valid printable ASCII) to force real Deno EJS solves.
				mut := strings.ReplaceAll(string(baseBody), "CHALLENGE_N_", fmt.Sprintf("CH%d_%d_", tierIdx, seq))
				body = []byte(mut)
			}
			wg.Add(1)
			go func(idx uint64, payload []byte) {
				defer wg.Done()
				t0 := time.Now()
				req, _ := http.NewRequest(http.MethodPost, baseURL+"/api/youtube/finalize?schema_version=1.0", bytes.NewReader(payload))
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
				req.Header.Set("X-DokiTool-Client-IP", clientIPForIndex(idx, cfg.clients))
				resp, err := client.Do(req)
				st := 0
				if err == nil && resp != nil {
					st = resp.StatusCode
					_, _ = io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
				lat := float64(time.Since(t0).Microseconds()) / 1000.0
				mu.Lock()
				switch st {
				case http.StatusOK:
					okCnt++
					okLats = append(okLats, lat)
				case http.StatusTooManyRequests:
					r429Cnt++
				default:
					errCnt++
				}
				mu.Unlock()
			}(seq, body)
			if seq%10 == 0 {
				if rss := sampleProcessTreeRSSMiB(); rss > peakTreeRSS {
					peakTreeRSS = rss
				}
			}
		}
		wg.Wait()
		if rss := sampleProcessTreeRSSMiB(); rss > peakTreeRSS {
			peakTreeRSS = rss
		}
		elapsed := time.Since(start).Seconds()
		slices.Sort(okLats)
		snap := h.Stats().Snapshot()
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		total := okCnt + r429Cnt + errCnt
		var okPct, r429Pct, errPct float64
		if total > 0 {
			okPct = float64(okCnt) * 100 / float64(total)
			r429Pct = float64(r429Cnt) * 100 / float64(total)
			errPct = float64(errCnt) * 100 / float64(total)
		}
		results = append(results, tierResult{
			Profile:     cfg.profile,
			TargetRPS:   targetRPS,
			AchievedRPS: float64(total) / elapsed,
			DurationSec: elapsed,
			Overall: classSummary{
				Requests:  total,
				OK:        okCnt,
				RateLimit: r429Cnt,
				OtherErr:  errCnt,
				OKPct:     okPct,
				R429Pct:   r429Pct,
				OtherPct:  errPct,
				OKP50MS:   percentileSorted(okLats, 0.50),
				OKP95MS:   percentileSorted(okLats, 0.95),
			},
			PeakHeapAllocMiB:  float64(ms.HeapAlloc) / (1024 * 1024),
			PeakTreeRSSMiB:    peakTreeRSS,
			EJSPoolWarmHits:   snap.YouTubeHelper.EJSPool.PoolWarmHits,
			EJSPoolCompiles:   snap.YouTubeHelper.EJSPool.PoolCompiles,
			EJSPoolColdSpawns: snap.YouTubeHelper.EJSPool.ColdSpawns,
			ScenarioNotes: fmt.Sprintf("ejs_warm=%d compiles=%d cold_spawns=%d hot_ratio=%.0f%%",
				snap.YouTubeHelper.EJSPool.PoolWarmHits,
				snap.YouTubeHelper.EJSPool.PoolCompiles,
				snap.YouTubeHelper.EJSPool.ColdSpawns,
				cfg.hotRatio*100),
		})
	}
	return results, nil
}
