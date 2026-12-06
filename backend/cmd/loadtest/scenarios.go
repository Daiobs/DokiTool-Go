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

// processTreeRSSSampler continuously samples the OS process-tree RSS (current
// process + all live descendants such as Deno workers) on a fixed polling
// interval during active load and drain. Polling resolution is bounded by the
// interval (100ms by default); transient sub-100ms child spikes should still be
// cross-checked against kernel wait4(RUSAGE_CHILDREN) or cgroup memory.peak.
type processTreeRSSSampler struct {
	stopCh  chan struct{}
	doneCh  chan struct{}
	mu      sync.Mutex
	peakMiB float64
	lastMiB float64
	samples int
}

func startProcessTreeRSSSampler(interval time.Duration) *processTreeRSSSampler {
	if interval < 25*time.Millisecond {
		interval = 25 * time.Millisecond
	}
	s := &processTreeRSSSampler{
		stopCh: make(chan struct{}),
		doneCh: make(chan struct{}),
	}
	// Take an immediate synchronous baseline sample so short scenarios always
	// record >= 2 samples (start + active/end).
	s.record(sampleProcessTreeRSSMiB())
	go func() {
		defer close(s.doneCh)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-s.stopCh:
				return
			case <-ticker.C:
				s.record(sampleProcessTreeRSSMiB())
			}
		}
	}()
	return s
}

func (s *processTreeRSSSampler) record(mib float64) {
	if mib <= 0 {
		return
	}
	s.mu.Lock()
	if mib > s.peakMiB {
		s.peakMiB = mib
	}
	s.lastMiB = mib
	s.samples++
	s.mu.Unlock()
}

func (s *processTreeRSSSampler) stop() (peakMiB, endMiB float64, samples int) {
	if s == nil {
		return 0, 0, 0
	}
	close(s.stopCh)
	<-s.doneCh
	final := sampleProcessTreeRSSMiB()
	s.record(final)
	s.mu.Lock()
	peakMiB = s.peakMiB
	endMiB = final
	if endMiB <= 0 {
		endMiB = s.lastMiB
	}
	samples = s.samples
	s.mu.Unlock()
	return peakMiB, endMiB, samples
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
	case "shared-nat":
		results, err = runSharedNATScenario(cfg)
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
	rssSampler := startProcessTreeRSSSampler(100 * time.Millisecond)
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
	peakTreeRSS, endTreeRSS, rssSamples := rssSampler.stop()
	slices.Sort(okLats)
	snap := h.Stats().Snapshot()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	total := hotOK + hot429 + hotOther + otherOK + otherErr
	okTotal := hotOK + otherOK
	return []tierResult{{
		Profile:                cfg.profile,
		TargetRPS:              float64(hotWave + otherWave),
		AchievedRPS:            float64(total) / elapsed,
		EffectiveThroughputRPS: float64(okTotal) / elapsed,
		DurationSec:            elapsed,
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
		PeakTreeRSSMiB:     peakTreeRSS,
		EndTreeRSSMiB:      endTreeRSS,
		RSSSamples:         rssSamples,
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

	rssSampler := startProcessTreeRSSSampler(100 * time.Millisecond)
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
	peakTreeRSS, endTreeRSS, rssSamples := rssSampler.stop()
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
		Profile:                cfg.profile,
		TargetRPS:              60,
		AchievedRPS:            float64(total) / elapsed,
		EffectiveThroughputRPS: float64(dyOK) / elapsed,
		DurationSec:            elapsed,
		Overall:                classSummary{Requests: total, OK: dyOK, RateLimit: x429, OtherErr: x503 + dyErr, OKPct: float64(dyOK) * 100 / float64(total), R429Pct: float64(x429) * 100 / float64(total), OtherPct: float64(x503+dyErr) * 100 / float64(total), OKP50MS: percentileSorted(okLats, 0.50), OKP95MS: percentileSorted(okLats, 0.95)},
		FastUpstreams:          dyCalls.Load(),
		SlowUpstreams:          xCalls.Load(),
		CacheHits:              snap.Cache.Total.Hits,
		CacheMisses:            snap.Cache.Total.Misses,
		OpenCircuitBreakers:    openCBs,
		PeakHeapAllocMiB:       float64(ms.HeapAlloc) / (1024 * 1024),
		PeakTreeRSSMiB:         peakTreeRSS,
		EndTreeRSSMiB:          endTreeRSS,
		RSSSamples:             rssSamples,
		ScenarioNotes:          fmt.Sprintf("x_upstreams=%d/30 x_503_fastfail=%d douyin_ok=%d/30 open_cb=%v", xCalls.Load(), x503, dyOK, openCBs),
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

	rssSampler := startProcessTreeRSSSampler(100 * time.Millisecond)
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
	peakTreeRSS, endTreeRSS, rssSamples := rssSampler.stop()
	slices.Sort(okLats)
	snap := h.Stats().Snapshot()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	total := okCnt + badCnt + errCnt
	return []tierResult{{
		Profile:                cfg.profile,
		TargetRPS:              200,
		AchievedRPS:            float64(total) / elapsed,
		EffectiveThroughputRPS: float64(okCnt) / elapsed,
		DurationSec:            elapsed,
		Overall:                classSummary{Requests: total, OK: okCnt, OtherErr: badCnt + errCnt, OKPct: float64(okCnt) * 100 / float64(total), OtherPct: float64(badCnt+errCnt) * 100 / float64(total), OKP50MS: percentileSorted(okLats, 0.50), OKP95MS: percentileSorted(okLats, 0.95)},
		SlowUpstreams:          igCalls.Load() + xCalls.Load(),
		CacheHits:              snap.Cache.Total.Hits,
		CacheMisses:            snap.Cache.Total.Misses,
		CacheEntries:           snap.Cache.Entries,
		CacheBytes:             snap.Cache.Bytes,
		PeakHeapAllocMiB:       float64(ms.HeapAlloc) / (1024 * 1024),
		PeakTreeRSSMiB:         peakTreeRSS,
		EndTreeRSSMiB:          endTreeRSS,
		RSSSamples:             rssSamples,
		ScenarioNotes:          fmt.Sprintf("invalid_400=%d/120 ig_upstreams=%d/40 x_upstreams=%d/40 valid_ok=%d/80", badCnt, igCalls.Load(), xCalls.Load(), okCnt),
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
		var okLats, firstHalfOK, secondHalfOK []float64
		rssSampler := startProcessTreeRSSSampler(100 * time.Millisecond)
		var wg sync.WaitGroup
		start := time.Now()
		midTime := start.Add(cfg.duration / 2)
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
				now = time.Now()
				if !now.Before(endTime) {
					break
				}
			}
			nextSend = nextSend.Add(interval)
			seq++
			inSecondHalf := !now.Before(midTime)
			useCached := float64(seq%100)/100.0 < cfg.hotRatio
			body := baseBody
			if !useCached {
				// Mutate n challenge tokens cleanly (valid printable ASCII) to force real Deno EJS solves.
				mut := strings.ReplaceAll(string(baseBody), "CHALLENGE_N_", fmt.Sprintf("CH%d_%d_", tierIdx, seq))
				body = []byte(mut)
			}
			wg.Add(1)
			go func(idx uint64, payload []byte, secondHalf bool) {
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
					if secondHalf {
						secondHalfOK = append(secondHalfOK, lat)
					} else {
						firstHalfOK = append(firstHalfOK, lat)
					}
				case http.StatusTooManyRequests:
					r429Cnt++
				default:
					errCnt++
				}
				mu.Unlock()
			}(seq, body, inSecondHalf)
		}
		sendEnd := time.Now()
		wg.Wait()
		drainEnd := time.Now()
		peakTreeRSS, endTreeRSS, rssSamples := rssSampler.stop()
		sendElapsed := sendEnd.Sub(start).Seconds()
		drainElapsed := drainEnd.Sub(sendEnd).Seconds()
		elapsed := drainEnd.Sub(start).Seconds()
		slices.Sort(okLats)
		slices.Sort(firstHalfOK)
		slices.Sort(secondHalfOK)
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
			Profile:                cfg.profile,
			TargetRPS:              targetRPS,
			AchievedRPS:            float64(total) / sendElapsed,
			EffectiveThroughputRPS: float64(okCnt) / elapsed,
			SendDurationSec:        sendElapsed,
			DrainSec:               drainElapsed,
			DurationSec:            elapsed,
			SteadyState:            errCnt == 0 && r429Pct <= 1.0 && drainElapsed <= 1.0,
			Overall: classSummary{
				Requests:          total,
				OK:                okCnt,
				RateLimit:         r429Cnt,
				OtherErr:          errCnt,
				OKPct:             okPct,
				R429Pct:           r429Pct,
				OtherPct:          errPct,
				OKP50MS:           percentileSorted(okLats, 0.50),
				OKP95MS:           percentileSorted(okLats, 0.95),
				FirstHalfOKP95MS:  percentileSorted(firstHalfOK, 0.95),
				SecondHalfOKP95MS: percentileSorted(secondHalfOK, 0.95),
			},
			PeakHeapAllocMiB:  float64(ms.HeapAlloc) / (1024 * 1024),
			PeakTreeRSSMiB:    peakTreeRSS,
			EndTreeRSSMiB:     endTreeRSS,
			RSSSamples:        rssSamples,
			EJSPoolWarmHits:   snap.YouTubeHelper.EJSPool.PoolWarmHits,
			EJSPoolCompiles:   snap.YouTubeHelper.EJSPool.PoolCompiles,
			EJSPoolColdSpawns: snap.YouTubeHelper.EJSPool.ColdSpawns,
			ScenarioNotes: fmt.Sprintf("ejs_warm=%d compiles=%d cold_spawns=%d hot_ratio=%.0f%% rss_samples=%d",
				snap.YouTubeHelper.EJSPool.PoolWarmHits,
				snap.YouTubeHelper.EJSPool.PoolCompiles,
				snap.YouTubeHelper.EJSPool.ColdSpawns,
				cfg.hotRatio*100,
				rssSamples),
		})
	}
	return results, nil
}

// runSharedNATScenario evaluates default per-IP admission budgets against five
// realistic single-IP and shared-NAT public user personas (completely offline):
//  1. solo-multi-platform: 1 IP mixing fast parse, slow parse, resolve, and cached hits
//  2. solo-2tab-fast: 1 IP firing 2 simultaneous uncached fast parses (Douyin + Bilibili)
//  3. home-wifi-nat-4u: 4 active users behind 1 IPv4 (~8 req/min, 25% hot cache)
//  4. cgnat-15u-mixed: 15 active users behind 1 carrier IPv4 CGNAT (~20 req/min, 30% hot cache)
//  5. campus-nat-40u-viral: 40 active users behind 1 campus/office IPv4 (~40 req/min, 50% hot cache)
func runSharedNATScenario(cfg config) ([]tierResult, error) {
	cat, err := loadFullCatalog()
	if err != nil {
		return nil, err
	}
	fastLat := cfg.fastLatency
	if fastLat <= 0 {
		fastLat = 200 * time.Millisecond
	}
	slowLat := cfg.slowLatency
	if slowLat <= 0 {
		slowLat = 400 * time.Millisecond
	}
	h, err := api.NewWithCacheConfig(cat, map[string]api.Adapter{
		"douyin": api.AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
			_ = sleepContext(ctx, fastLat)
			return syntheticEnvelope("douyin", src, now), nil
		}),
		"bilibili": api.AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
			_ = sleepContext(ctx, fastLat)
			return syntheticEnvelope("bilibili", src, now, "part-1", "part-2"), nil
		}),
		"xiaohongshu": api.AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
			_ = sleepContext(ctx, fastLat)
			return syntheticEnvelope("xiaohongshu", src, now), nil
		}),
		"x": api.AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
			_ = sleepContext(ctx, slowLat)
			return syntheticEnvelope("x", src, now), nil
		}),
		"youtube": api.AdapterFunc(func(ctx context.Context, src string, now int64) (unified.Object, error) {
			_ = sleepContext(ctx, slowLat)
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

	client := newLoopbackClient(128, 30*time.Second)
	defer client.CloseIdleConnections()

	// Pre-warm 3 hot URLs from a separate primer IP so viral/cached paths hit Catalog pool.
	hotURLs := []string{
		"https://www.douyin.com/video/7400000000000099001",
		"https://www.bilibili.com/video/BV1xx411c901",
		"https://www.xiaohongshu.com/explore/66a0000000099001",
	}
	for _, hu := range hotURLs {
		req, _ := http.NewRequest(http.MethodGet, baseURL+"/api/parse?schema_version=1.0&url="+url.QueryEscape(hu), nil)
		req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		req.Header.Set("X-DokiTool-Client-IP", "198.51.200.1")
		resp, err := client.Do(req)
		if err == nil && resp != nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}

	doReq := func(ip, target string) (int, float64) {
		t0 := time.Now()
		req, _ := http.NewRequest(http.MethodGet, baseURL+target, nil)
		req.Header.Set("X-DokiTool-Edge-Key", edgeKey)
		req.Header.Set("X-DokiTool-Client-IP", ip)
		resp, err := client.Do(req)
		st := 0
		if err == nil && resp != nil {
			st = resp.StatusCode
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
		return st, float64(time.Since(t0).Microseconds()) / 1000.0
	}

	var results []tierResult
	rssSampler := startProcessTreeRSSSampler(100 * time.Millisecond)

	// Persona 1: Solo user mixing 4 separate pools concurrently (Douyin + X + YouTube + Bilibili resolve + cached hit).
	{
		const ip = "198.51.201.1"
		targets := []string{
			"/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000010001"),
			"/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://x.com/nat/status/1800000000000010001"),
			"/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.youtube.com/watch?v=NATVID00001"),
			"/api/resolve?schema_version=1.0&url=" + url.QueryEscape("https://www.bilibili.com/video/BV1xx411c901") + "&item_id=part-2",
			"/api/parse?schema_version=1.0&url=" + url.QueryEscape(hotURLs[0]),
		}
		var wg sync.WaitGroup
		var okCnt, r429Cnt, errCnt int64
		var mu sync.Mutex
		var okLats []float64
		tStart := time.Now()
		for _, tgt := range targets {
			wg.Add(1)
			go func(u string) {
				defer wg.Done()
				st, lat := doReq(ip, u)
				mu.Lock()
				if st == http.StatusOK {
					okCnt++
					okLats = append(okLats, lat)
				} else if st == http.StatusTooManyRequests {
					r429Cnt++
				} else {
					errCnt++
				}
				mu.Unlock()
			}(tgt)
		}
		wg.Wait()
		el := time.Since(tStart).Seconds()
		slices.Sort(okLats)
		tot := okCnt + r429Cnt + errCnt
		results = append(results, tierResult{
			Profile:       "solo-multi-platform",
			TargetRPS:     float64(tot),
			AchievedRPS:   float64(tot) / el,
			DurationSec:   el,
			Overall:       classSummary{Requests: tot, OK: okCnt, RateLimit: r429Cnt, OtherErr: errCnt, OKPct: float64(okCnt) * 100 / float64(tot), R429Pct: float64(r429Cnt) * 100 / float64(tot), OKP50MS: percentileSorted(okLats, 0.50), OKP95MS: percentileSorted(okLats, 0.95)},
			ScenarioNotes: fmt.Sprintf("1 IP concurrent across 5 distinct pools (Parse+Slow+YTSlow+Resolve+Catalog): ok=%d/%d 429=%d", okCnt, tot, r429Cnt),
		})
	}

	// Persona 2: Solo user or 2 home users firing 2 simultaneous uncached fast parses from 1 IP.
	{
		const ip = "198.51.201.2"
		targets := []string{
			"/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.douyin.com/video/7400000000000020001"),
			"/api/parse?schema_version=1.0&url=" + url.QueryEscape("https://www.xiaohongshu.com/explore/66a0000000020001"),
		}
		var wg sync.WaitGroup
		var okCnt, r429Cnt, errCnt int64
		var mu sync.Mutex
		var okLats []float64
		tStart := time.Now()
		for _, tgt := range targets {
			wg.Add(1)
			go func(u string) {
				defer wg.Done()
				st, lat := doReq(ip, u)
				mu.Lock()
				if st == http.StatusOK {
					okCnt++
					okLats = append(okLats, lat)
				} else if st == http.StatusTooManyRequests {
					r429Cnt++
				} else {
					errCnt++
				}
				mu.Unlock()
			}(tgt)
		}
		wg.Wait()
		el := time.Since(tStart).Seconds()
		slices.Sort(okLats)
		tot := okCnt + r429Cnt + errCnt
		results = append(results, tierResult{
			Profile:       "solo-2tab-fast",
			TargetRPS:     float64(tot),
			AchievedRPS:   float64(tot) / el,
			DurationSec:   el,
			Overall:       classSummary{Requests: tot, OK: okCnt, RateLimit: r429Cnt, OtherErr: errCnt, OKPct: float64(okCnt) * 100 / float64(tot), R429Pct: float64(r429Cnt) * 100 / float64(tot), OKP50MS: percentileSorted(okLats, 0.50), OKP95MS: percentileSorted(okLats, 0.95)},
			ScenarioNotes: fmt.Sprintf("2 simultaneous uncached fast parses from 1 IP (Parse.ClientConcurrency=%d): ok=%d/%d 429=%d", limits.Parse.ClientConcurrency, okCnt, tot, r429Cnt),
		})
	}

	// Personas 3-5: Paced shared-NAT traffic behind a single IPv4 over cfg.duration.
	type natSpec struct {
		name      string
		ip        string
		rpm       float64
		hotRatio  float64
		notesHint string
	}
	natSpecs := []natSpec{
		{name: "home-wifi-nat-4u", ip: "198.51.201.10", rpm: 8, hotRatio: 0.25, notesHint: "4 active users behind 1 home IPv4 (8 req/min, 25% hot)"},
		{name: "cgnat-15u-mixed", ip: "198.51.201.20", rpm: 20, hotRatio: 0.30, notesHint: "15 active users behind 1 mobile CGNAT IPv4 (20 req/min, 30% hot)"},
		{name: "campus-nat-40u-viral", ip: "198.51.201.30", rpm: 40, hotRatio: 0.50, notesHint: "40 active users behind 1 campus/office IPv4 (40 req/min, 50% viral hot)"},
	}
	dur := cfg.duration
	if dur > 30*time.Second {
		dur = 30 * time.Second
	}
	for specIdx, ns := range natSpecs {
		rps := ns.rpm / 60.0
		interval := time.Duration(float64(time.Second) / rps)
		if dur < interval*2 {
			// In ultra-short unit tests (<2 intervals), emit 6 compressed requests to stay fast.
			interval = dur / 6
			if interval < 10*time.Millisecond {
				interval = 10 * time.Millisecond
			}
		}
		var wg sync.WaitGroup
		var okCnt, r429Cnt, errCnt int64
		var mu sync.Mutex
		var okLats []float64
		tStart := time.Now()
		endTime := tStart.Add(dur)
		nextSend := tStart
		var seq int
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
			var target string
			if float64(seq%10)/10.0 < ns.hotRatio {
				target = "/api/parse?schema_version=1.0&url=" + url.QueryEscape(hotURLs[seq%len(hotURLs)])
			} else {
				switch seq % 4 {
				case 0:
					target = "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://www.douyin.com/video/74000000000%02d%06d", specIdx, seq))
				case 1:
					target = "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://www.xiaohongshu.com/explore/66a%02d%010d", specIdx, seq))
				case 2:
					target = "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://www.bilibili.com/video/BV1xx411c%03d?p=%d", (specIdx*100+seq)%800+100, seq))
				default:
					target = "/api/parse?schema_version=1.0&url=" + url.QueryEscape(fmt.Sprintf("https://x.com/nat%d/status/1800000000000%06d", specIdx, seq))
				}
			}
			wg.Add(1)
			go func(ip, u string) {
				defer wg.Done()
				st, lat := doReq(ip, u)
				mu.Lock()
				if st == http.StatusOK {
					okCnt++
					okLats = append(okLats, lat)
				} else if st == http.StatusTooManyRequests {
					r429Cnt++
				} else {
					errCnt++
				}
				mu.Unlock()
			}(ns.ip, target)
		}
		wg.Wait()
		el := time.Since(tStart).Seconds()
		slices.Sort(okLats)
		tot := okCnt + r429Cnt + errCnt
		var okPct, r429Pct float64
		if tot > 0 {
			okPct = float64(okCnt) * 100 / float64(tot)
			r429Pct = float64(r429Cnt) * 100 / float64(tot)
		}
		results = append(results, tierResult{
			Profile:       ns.name,
			TargetRPS:     rps,
			AchievedRPS:   float64(tot) / el,
			DurationSec:   el,
			Overall:       classSummary{Requests: tot, OK: okCnt, RateLimit: r429Cnt, OtherErr: errCnt, OKPct: okPct, R429Pct: r429Pct, OKP50MS: percentileSorted(okLats, 0.50), OKP95MS: percentileSorted(okLats, 0.95)},
			ScenarioNotes: fmt.Sprintf("%s: ok=%d/%d 429=%d", ns.notesHint, okCnt, tot, r429Cnt),
		})
	}
	peakTreeRSS, endTreeRSS, rssSamples := rssSampler.stop()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	for i := range results {
		results[i].PeakHeapAllocMiB = float64(ms.HeapAlloc) / (1024 * 1024)
		results[i].PeakTreeRSSMiB = peakTreeRSS
		results[i].EndTreeRSSMiB = endTreeRSS
		results[i].RSSSamples = rssSamples
	}
	return results, nil
}
