package shresolver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/bilibili"
)

func sumFallbackReasons(r FallbackReasonsSnapshot) uint64 {
	return r.Offline +
		r.QueueTimeout +
		r.WorkerTimeout +
		r.UpstreamEmpty +
		r.DNSTimeout +
		r.ValidationFailed +
		r.QualityMismatch
}

func assertChannelReasonInvariant(t *testing.T, label string, s ChannelStatsSnapshot) {
	t.Helper()
	got := sumFallbackReasons(s.FallbackReasons)
	if got != s.Fallbacks {
		t.Fatalf("%s: sum(fallback_reasons)=%d != fallbacks=%d (reasons=%+v)", label, got, s.Fallbacks, s.FallbackReasons)
	}
}

func TestPullBrokerTelemetryFallbackReasonsAndStageLatencies(t *testing.T) {
	const token = "shanghai-telemetry-test-token-0123456789abcdef"
	broker, err := NewPullBroker(token)
	if err != nil {
		t.Fatalf("NewPullBroker: %v", err)
	}
	broker.WithBilibili(true)
	broker.queueWait = 40 * time.Millisecond

	publicIP := []netip.Addr{netip.MustParseAddr("1.1.1.1")}
	dnsMode := "ok"
	broker.WithLookupNetIP(func(ctx context.Context, _ string, host string) ([]netip.Addr, error) {
		switch dnsMode {
		case "timeout":
			return nil, context.DeadlineExceeded
		case "private":
			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		default:
			return publicIP, nil
		}
	})

	srv := httptest.NewServer(broker)
	defer srv.Close()

	claim := func(ctx context.Context) (PullJob, int, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+ClaimPath, nil)
		if err != nil {
			return PullJob{}, 0, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set(ProtocolHeader, "2")
		req.Header.Set(TasksHeader, TaskDouyin+","+TaskBilibili)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return PullJob{}, 0, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return PullJob{}, resp.StatusCode, nil
		}
		var job PullJob
		if err := json.NewDecoder(resp.Body).Decode(&job); err != nil {
			return PullJob{}, resp.StatusCode, err
		}
		return job, resp.StatusCode, nil
	}

	submit := func(job PullJob, raw json.RawMessage) {
		body, err := json.Marshal(PullResult{PullJob: job, Result: raw})
		if err != nil {
			t.Errorf("marshal PullResult: %v", err)
			return
		}
		req, err := http.NewRequest(http.MethodPost, srv.URL+ResultPath, bytes.NewReader(body))
		if err != nil {
			t.Errorf("new result req: %v", err)
			return
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Errorf("post result: %v", err)
			return
		}
		resp.Body.Close()
	}

	anonCtx := WithChannel(context.Background(), ChannelAnonymous)
	ownerCtx := WithChannel(context.Background(), ChannelOwner)

	// 1. Offline fast-fail (no recent claim yet) -> fallback_reasons.offline == 1
	if _, err := broker.ResolveWork(anonCtx, "7399999999999999991"); err == nil {
		t.Fatalf("expected offline fallback")
	}

	// 2. Hit + DNS cache miss -> then 2nd Hit with DNS cache hit
	futureExp := time.Now().Add(10 * time.Minute).Unix()
	makeBiliPlay := func(bvid string, cid int64, host string) json.RawMessage {
		play := bilibili.ShanghaiPlay{
			BVID:        bvid,
			CID:         cid,
			DURLQuality: 80,
			DURLPieces: []bilibili.ShanghaiDURLPiece{
				{URLs: []string{"https://" + host + "/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=" + formatInt64(futureExp)}},
			},
		}
		b, err := json.Marshal(play)
		if err != nil {
			t.Fatalf("marshal bili play: %v", err)
		}
		return b
	}

	runWithWorker := func(handler func(PullJob)) {
		ready := make(chan struct{})
		done := make(chan struct{})
		go func() {
			defer close(done)
			close(ready)
			job, status, err := claim(context.Background())
			if err != nil || status != http.StatusOK {
				return
			}
			handler(job)
		}()
		<-ready
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) && broker.ShanghaiStatsSnapshot().WaitingWorkers == 0 {
			time.Sleep(2 * time.Millisecond)
		}
		t.Cleanup(func() { <-done })
	}

	// 2a. First Bilibili hit -> DNS cache miss
	runWithWorker(func(job PullJob) {
		time.Sleep(5 * time.Millisecond)
		submit(job, makeBiliPlay(job.BVID, job.CID, "upos-sz-mirrorcoso1.bilivideo.com"))
	})
	if _, err := broker.ResolveBilibili(ownerCtx, "BV1uv411q7Mv", 1001); err != nil {
		t.Fatalf("expected first bilibili hit, got %v", err)
	}

	// 2b. Second Bilibili hit on same host -> DNS cache hit
	runWithWorker(func(job PullJob) {
		submit(job, makeBiliPlay(job.BVID, job.CID, "upos-sz-mirrorcoso1.bilivideo.com"))
	})
	if _, err := broker.ResolveBilibili(ownerCtx, "BV1uv411q7Mv", 1001); err != nil {
		t.Fatalf("expected second bilibili hit, got %v", err)
	}

	// 3. Quality mismatch via ResolveBilibiliPending finish(false) -> fallback_reasons.quality_mismatch
	runWithWorker(func(job PullJob) {
		submit(job, makeBiliPlay(job.BVID, job.CID, "upos-sz-mirrorcoso1.bilivideo.com"))
	})
	_, finish, err := broker.ResolveBilibiliPending(anonCtx, "BV1uv411q7Mv", 1001)
	if err != nil {
		t.Fatalf("ResolveBilibiliPending: %v", err)
	}
	finish(false)

	// 4. Upstream empty (`null` result from Shanghai worker) -> fallback_reasons.upstream_empty
	runWithWorker(func(job PullJob) {
		submit(job, json.RawMessage("null"))
	})
	if _, err := broker.ResolveBilibili(anonCtx, "BV1uv411q7Mv", 1001); err == nil {
		t.Fatalf("expected upstream_empty fallback")
	}

	// 5. DNS timeout on new uncached host -> fallback_reasons.dns_timeout
	dnsMode = "timeout"
	runWithWorker(func(job PullJob) {
		submit(job, makeBiliPlay(job.BVID, job.CID, "upos-sz-mirrorhwo1.bilivideo.com"))
	})
	if _, err := broker.ResolveBilibili(anonCtx, "BV1uv411q7Mv", 1001); err == nil {
		t.Fatalf("expected dns_timeout fallback")
	}

	// 6. Validation failed (private IP) on new uncached host -> fallback_reasons.validation_failed
	dnsMode = "private"
	runWithWorker(func(job PullJob) {
		submit(job, makeBiliPlay(job.BVID, job.CID, "upos-sz-mirrorbad.bilivideo.com"))
	})
	if _, err := broker.ResolveBilibili(anonCtx, "BV1uv411q7Mv", 1001); err == nil {
		t.Fatalf("expected validation_failed fallback")
	}
	dnsMode = "ok"

	// 7. Queue timeout (recent claim exists from step 6, but 0 waiting workers) -> fallback_reasons.queue_timeout
	if _, err := broker.ResolveWork(anonCtx, "7399999999999999992"); err == nil {
		t.Fatalf("expected queue_timeout fallback")
	}

	// 8. Caller canceled context -> increments canceled, NOT fallbacks or fallback_reasons
	canceledCtx, cancel := context.WithCancel(anonCtx)
	cancel()
	if _, err := broker.ResolveWork(canceledCtx, "7399999999999999993"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	snap := broker.ShanghaiStatsSnapshot()
	assertChannelReasonInvariant(t, "total", snap.Total)
	assertChannelReasonInvariant(t, "anonymous", snap.ByChannel.Anonymous)
	assertChannelReasonInvariant(t, "owner", snap.ByChannel.Owner)
	assertChannelReasonInvariant(t, "douyin", snap.ByPlatform.Douyin)
	assertChannelReasonInvariant(t, "bilibili", snap.ByPlatform.Bilibili)

	if snap.Total.Hits != 2 {
		t.Fatalf("total hits=%d, want 2", snap.Total.Hits)
	}
	if snap.Total.Canceled != 1 {
		t.Fatalf("total canceled=%d, want 1", snap.Total.Canceled)
	}
	if snap.Total.Fallbacks != 6 {
		t.Fatalf("total fallbacks=%d, want 6 (%+v)", snap.Total.Fallbacks, snap.Total.FallbackReasons)
	}
	fr := snap.Total.FallbackReasons
	if fr.Offline != 1 || fr.QueueTimeout != 1 || fr.UpstreamEmpty != 1 ||
		fr.DNSTimeout != 1 || fr.ValidationFailed != 1 || fr.QualityMismatch != 1 || fr.WorkerTimeout != 0 {
		t.Fatalf("unexpected fallback_reasons: %+v", fr)
	}
	if snap.Total.DNSCacheHits != 2 || snap.Total.DNSCacheMisses != 3 {
		t.Fatalf("unexpected dns cache stats: hits=%d misses=%d (want 2, 3)", snap.Total.DNSCacheHits, snap.Total.DNSCacheMisses)
	}
	if snap.Total.StageLatencyMS.RemoteWait.Count < 5 || snap.Total.StageLatencyMS.Validate.Count < 5 || snap.Total.StageLatencyMS.DNSLookup.Count != 3 {
		t.Fatalf("unexpected stage latency counts: %+v", snap.Total.StageLatencyMS)
	}
	if snap.ByPlatform.Douyin.Fallbacks != 2 || snap.ByPlatform.Bilibili.Fallbacks != 4 {
		t.Fatalf("platform fallback split mismatch: douyin=%d bilibili=%d", snap.ByPlatform.Douyin.Fallbacks, snap.ByPlatform.Bilibili.Fallbacks)
	}
}

func TestPullBrokerWorkerTimeoutReason(t *testing.T) {
	const token = "shanghai-worker-timeout-token-0123456789abcdef"
	broker, err := NewPullBroker(token)
	if err != nil {
		t.Fatalf("NewPullBroker: %v", err)
	}
	broker.WithBilibili(true)
	if got := broker.biliTimeout(); got != BilibiliTimeout {
		t.Fatalf("default biliTimeout = %v, want %v", got, BilibiliTimeout)
	}
	broker.bilibiliTimeout = 150 * time.Millisecond

	// Attach a waiting worker that claims the job and never posts a result.
	srv := httptest.NewServer(broker)
	defer srv.Close()

	claimCtx, claimCancel := context.WithCancel(context.Background())
	defer claimCancel()
	claimed := make(chan struct{})
	go func() {
		req, _ := http.NewRequestWithContext(claimCtx, http.MethodPost, srv.URL+ClaimPath, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set(ProtocolHeader, "2")
		req.Header.Set(TasksHeader, TaskDouyin+","+TaskBilibili)
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			resp.Body.Close()
		}
		close(claimed)
	}()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && broker.ShanghaiStatsSnapshot().WaitingWorkers == 0 {
		time.Sleep(2 * time.Millisecond)
	}

	// Verify worker_timeout classification using scaled broker.bilibiliTimeout with background parentCtx
	// so parent.Err() == nil while asserting production BilibiliTimeout=3s constant below.
	start := time.Now()
	_, err = broker.ResolveBilibili(WithChannel(context.Background(), ChannelOwner), "BV1uv411q7Mv", 1001)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded on worker timeout, got %v", err)
	}
	<-claimed
	if elapsed := time.Since(start); elapsed < broker.bilibiliTimeout-40*time.Millisecond {
		t.Fatalf("expected worker timeout near %v, elapsed=%v", broker.bilibiliTimeout, elapsed)
	}

	snap := broker.ShanghaiStatsSnapshot()
	assertChannelReasonInvariant(t, "worker_timeout", snap.Total)
	if snap.Total.Fallbacks != 1 || snap.Total.FallbackReasons.WorkerTimeout != 1 {
		t.Fatalf("expected fallbacks=1 worker_timeout=1, got %+v", snap.Total)
	}
	if snap.Total.StageLatencyMS.RemoteWait.Count != 1 || snap.Total.StageLatencyMS.RemoteWait.MaxMS < 100 {
		t.Fatalf("expected remote_wait >= 100ms, got %+v", snap.Total.StageLatencyMS.RemoteWait)
	}
	// Verify Shanghai official-CDN positive DNS cache (10m fresh + 20m SWR = 30m hard cap)
	// & bounded two-phase validation constants while preserving upstream wire timeouts
	// (BilibiliTimeout=3s, WorkTimeout=9s) and strict 30s server-side dialer DNS cache unchanged.
	if defaultValidatorDNSCacheTTL != 10*time.Minute ||
		defaultValidatorDNSStaleTTL != 20*time.Minute ||
		maxValidatorDNSCacheEntries != 512 ||
		defaultValidatorHostLookupLimit != 1500*time.Millisecond ||
		bilibiliValidatorHostLookupLimit != 1000*time.Millisecond ||
		validatorPostReceiptBudget != 2000*time.Millisecond ||
		validatorPostReceiptBudget <= defaultValidatorHostLookupLimit ||
		bilibiliValidatorPostReceiptBudget != 1300*time.Millisecond ||
		bilibiliValidatorPostReceiptBudget <= bilibiliValidatorHostLookupLimit ||
		ResolveOriginalTotalBudget != clientTimeout+validatorPostReceiptBudget ||
		ResolveWorkTotalBudget != WorkTimeout+validatorPostReceiptBudget ||
		ResolveBilibiliTotalBudget != BilibiliTimeout+bilibiliValidatorPostReceiptBudget ||
		BilibiliTimeout != 3*time.Second ||
		WorkTimeout != 9*time.Second {
		t.Fatalf("Shanghai DNS/timeout boundary violated: TTL=%v cap=%d host=%v/%v postVal=%v/%v bili=%v work=%v",
			defaultValidatorDNSCacheTTL, maxValidatorDNSCacheEntries,
			defaultValidatorHostLookupLimit, bilibiliValidatorHostLookupLimit,
			validatorPostReceiptBudget, bilibiliValidatorPostReceiptBudget,
			BilibiliTimeout, WorkTimeout)
	}
}

func TestValidatorDNSSingleflightAndCancellationIsolation(t *testing.T) {
	c, err := NewClient("https://127.0.0.1:19443"+Path, strings.Repeat("d", 32), fetch.New())
	if err != nil {
		t.Fatal(err)
	}
	baseTime := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	c.WithClock(func() time.Time { return baseTime })

	var lookupCalls atomic.Int32
	gate := make(chan struct{})
	started := make(chan struct{}, 8)
	c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		lookupCalls.Add(1)
		started <- struct{}{}
		select {
		case <-gate:
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})

	waitForDNSFlightWaiters := func(host string, want int) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if c.dnsCache.cache.InflightWaiters(host) == want {
				return
			}
			time.Sleep(2 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %d DNS singleflight waiters on %s", want, host)
	}

	// 1. Five concurrent callers requesting the same uncached host coalesce into 1 DNS lookup.
	const n = 5
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, _, lookupErr := c.checkPublicHostsWithTelemetry(context.Background(), []string{"upos-sz-mirrorcosov.bilivideo.com"})
			if lookupErr != nil || !res["upos-sz-mirrorcosov.bilivideo.com"] {
				errs <- errors.New("expected coalesced public host result")
			}
		}()
	}
	<-started
	waitForDNSFlightWaiters("upos-sz-mirrorcosov.bilivideo.com", n)
	close(gate)
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	if got := lookupCalls.Load(); got != 1 {
		t.Fatalf("singleflight lookupCalls = %d, want 1", got)
	}

	// 2. Canceling 1 of 2 concurrent waiters does NOT abort the shared flight for the other waiter.
	lookupCalls.Store(0)
	gate2 := make(chan struct{})
	started2 := make(chan struct{}, 2)
	c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		lookupCalls.Add(1)
		started2 <- struct{}{}
		select {
		case <-gate2:
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})

	ctx1, cancel1 := context.WithCancel(context.Background())
	done1 := make(chan error, 1)
	done2 := make(chan bool, 1)
	go func() {
		_, _, err := c.checkPublicHostsWithTelemetry(ctx1, []string{"v26-cold.douyinvod.com"})
		done1 <- err
	}()
	<-started2
	go func() {
		res, _, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{"v26-cold.douyinvod.com"})
		done2 <- (err == nil && res["v26-cold.douyinvod.com"])
	}()
	waitForDNSFlightWaiters("v26-cold.douyinvod.com", 2)
	cancel1()
	if err1 := <-done1; !errors.Is(err1, context.Canceled) {
		t.Fatalf("canceled waiter got %v, want context.Canceled", err1)
	}
	close(gate2)
	if ok2 := <-done2; !ok2 {
		t.Fatalf("surviving waiter failed after peer cancellation")
	}
	if got := lookupCalls.Load(); got != 1 {
		t.Fatalf("shared lookupCalls = %d, want 1", got)
	}

	// 3. Cache retains >256 up to 512 entries over the 30-second TTL window.
	lookupCalls.Store(0)
	c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		lookupCalls.Add(1)
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	})
	hosts300 := make([]string, 300)
	for i := range hosts300 {
		hosts300[i] = "v" + formatInt64(int64(i)) + ".douyinvod.com"
	}
	if _, _, err := c.checkPublicHostsWithTelemetry(context.Background(), hosts300); err != nil {
		t.Fatalf("300-host lookup failed: %v", err)
	}
	if got := lookupCalls.Load(); got != 300 {
		t.Fatalf("initial 300-host calls = %d, want 300", got)
	}
	// Advance 25 seconds (< 30s TTL): all 300 hosts must still hit cache (0 new lookups).
	c.WithClock(func() time.Time { return baseTime.Add(25 * time.Second) })
	lookupCalls.Store(0)
	res300, meta300, err := c.checkPublicHostsWithTelemetry(context.Background(), hosts300)
	if err != nil || len(res300) != 300 || meta300.cacheHits != 300 || meta300.cacheMisses != 0 {
		t.Fatalf("25s warm cache check failed: err=%v len=%d meta=%+v", err, len(res300), meta300)
	}
	if got := lookupCalls.Load(); got != 0 {
		t.Fatalf("expected 0 lookups within 30s TTL for 300 hosts, got %d", got)
	}

	// Advance past hard TTL (fresh 10m + SWR 20m = 30m): entries must hard-expire and re-query synchronously.
	c.WithClock(func() time.Time {
		return baseTime.Add(defaultValidatorDNSCacheTTL + defaultValidatorDNSStaleTTL + time.Second)
	})
	resExpired, metaExpired, err := c.checkPublicHostsWithTelemetry(context.Background(), hosts300[:2])
	if err != nil || len(resExpired) != 2 || metaExpired.cacheHits != 0 || metaExpired.cacheMisses != 2 {
		t.Fatalf("post-hard-TTL expiry failed: err=%v len=%d meta=%+v", err, len(resExpired), metaExpired)
	}

	// 4. All waiters canceling must abort the underlying singleflight lookup promptly.
	c.WithClock(func() time.Time { return baseTime })
	aborted := make(chan struct{}, 1)
	startedAbort := make(chan struct{}, 1)
	c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		startedAbort <- struct{}{}
		<-ctx.Done()
		aborted <- struct{}{}
		return nil, ctx.Err()
	})
	abortCtx, abortCancel := context.WithCancel(context.Background())
	abortDone := make(chan error, 1)
	go func() {
		_, _, lookupErr := c.checkPublicHostsWithTelemetry(abortCtx, []string{"abort-host.bilivideo.com"})
		abortDone <- lookupErr
	}()
	<-startedAbort
	abortCancel()
	select {
	case <-aborted:
	case <-time.After(300 * time.Millisecond):
		t.Fatal("singleflight lookup did not abort promptly after last waiter canceled")
	}
	if err := <-abortDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("aborted waiter err=%v, want context.Canceled", err)
	}

	// 5. Stale canceled flight returning a public IP must NEVER resurrect cache after a
	//    newer flight observes a private IP (DNS rebinding cache-resurrection protection).
	f1Started := make(chan struct{}, 1)
	f1Release := make(chan struct{})
	f1Finished := make(chan struct{}, 1)
	var phase atomic.Int32
	c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		if phase.Add(1) == 1 {
			f1Started <- struct{}{}
			<-f1Release
			defer func() { f1Finished <- struct{}{} }()
			// Deliberately ignore ctx.Done() and return a stale public IP after cancel!
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		}
		// Flight 2 observes a private IP (must NOT be cached, and must evict any stale entry).
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	})

	staleCtx, staleCancel := context.WithCancel(context.Background())
	staleDone := make(chan error, 1)
	go func() {
		_, _, lookupErr := c.checkPublicHostsWithTelemetry(staleCtx, []string{"rebind.bilivideo.com"})
		staleDone <- lookupErr
	}()
	<-f1Started
	staleCancel()
	if err := <-staleDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("stale waiter err=%v, want context.Canceled", err)
	}

	// Flight 2 sees private IP -> rejected and not cached.
	resPriv, _, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{"rebind.bilivideo.com"})
	if err != nil || resPriv["rebind.bilivideo.com"] {
		t.Fatalf("private IP host should be rejected: err=%v res=%+v", err, resPriv)
	}

	// Release stale Flight 1 -> must NOT write [1.1.1.1] into dnsCache.
	close(f1Release)
	<-f1Finished
	time.Sleep(15 * time.Millisecond)

	// Flight 3 must miss cache (calling lookup again) and still reject private IP.
	resPriv2, metaPriv2, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{"rebind.bilivideo.com"})
	if err != nil || resPriv2["rebind.bilivideo.com"] || metaPriv2.cacheHits != 0 || metaPriv2.cacheMisses != 1 {
		t.Fatalf("stale flight resurrected public IP in cache! err=%v res=%+v meta=%+v", err, resPriv2, metaPriv2)
	}

	// 6. LRU capacity enforces maxValidatorDNSCacheEntries (512).
	c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	})
	hosts520 := make([]string, 520)
	for i := range hosts520 {
		hosts520[i] = "lru-" + formatInt64(int64(i)) + ".douyinvod.com"
	}
	if _, _, err := c.checkPublicHostsWithTelemetry(context.Background(), hosts520); err != nil {
		t.Fatalf("520-host LRU population failed: %v", err)
	}
	cachedLen := c.dnsCache.len()
	if cachedLen != maxValidatorDNSCacheEntries {
		t.Fatalf("LRU cache size = %d, want %d", cachedLen, maxValidatorDNSCacheEntries)
	}
	// Scheduling-independent LRU check: across all 520 unique hosts, Phase 1 must
	// observe exactly 512 cache hits and 8 evicted cache misses regardless of worker order.
	_, metaEvict, err := c.checkPublicHostsWithTelemetry(context.Background(), hosts520)
	if err != nil || metaEvict.cacheHits != maxValidatorDNSCacheEntries || metaEvict.cacheMisses != uint64(len(hosts520)-maxValidatorDNSCacheEntries) {
		t.Fatalf("LRU 512 cap check failed: err=%v meta=%+v", err, metaEvict)
	}
}

func TestPullBrokerPostReceiptValidationBudgetDecoupledFromWireTimeout(t *testing.T) {
	// Verify that when a Shanghai worker replies near the end of its wire timeout,
	// post-receipt Tokyo DNS validation receives a bounded validatorPostReceiptBudget
	// (2000ms > 1500ms per-host limit) and succeeds instead of falsely timing out,
	// while fast wire receipts are strictly capped at validatorPostReceiptBudget
	// rather than expanding to 8.5s.
	now := time.Now()
	parent := context.Background()
	valCtx, valCancel := validationContext(parent)
	defer valCancel()
	dl, ok := valCtx.Deadline()
	if !ok {
		t.Fatal("expected deadline on decoupled validation context")
	}
	rem := time.Until(dl)
	if rem <= defaultValidatorHostLookupLimit {
		t.Fatalf("validation budget = %v, must strictly exceed per-host limit %v for slow-mirror isolation", rem, defaultValidatorHostLookupLimit)
	}
	if rem < validatorPostReceiptBudget-100*time.Millisecond || rem > validatorPostReceiptBudget+100*time.Millisecond {
		t.Fatalf("validation budget = %v, want bounded near %v", rem, validatorPostReceiptBudget)
	}

	// Verify outer parent deadline is strictly honored (never extended beyond parent).
	shortParent, shortCancel := context.WithTimeout(parent, 200*time.Millisecond)
	defer shortCancel()
	valShort, valShortCancel := validationContext(shortParent)
	defer valShortCancel()
	dlShort, ok := valShort.Deadline()
	if !ok || dlShort.After(now.Add(300*time.Millisecond)) {
		t.Fatalf("validation context must never outlive parent deadline: dl=%v now=%v", dlShort, now)
	}

	// End-to-end late-receipt slow-mirror isolation: even after wire timeout is near exhaustion,
	// 5 fast mirrors + 1 hanging mirror must isolate the 1 slow host at hostLookupLimit (120ms)
	// BEFORE decoupled valCtx (260ms) expires, preserving all 5 fast mirrors.
	c, err := NewClient("https://127.0.0.1:19443"+Path, strings.Repeat("e", 32), fetch.New())
	if err != nil {
		t.Fatal(err)
	}
	c.hostLookupLimit = 120 * time.Millisecond
	c.postReceiptBudgetLimit = 260 * time.Millisecond
	c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		if host == "slow-mirror.bilivideo.com" {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	})
	lateValCtx, lateValCancel := c.validationContext(context.Background())
	defer lateValCancel()

	hosts := []string{
		"fast-1.bilivideo.com",
		"fast-2.bilivideo.com",
		"fast-3.bilivideo.com",
		"fast-4.bilivideo.com",
		"fast-5.bilivideo.com",
		"slow-mirror.bilivideo.com",
	}
	dnsOK, meta, err := c.checkPublicHostsWithTelemetry(lateValCtx, hosts)
	if err != nil {
		t.Fatalf("late-receipt validation aborted instead of isolating 1 slow mirror: err=%v meta=%+v", err, meta)
	}
	for _, h := range hosts[:5] {
		if !dnsOK[h] {
			t.Fatalf("expected fast mirror %s to survive slow-mirror isolation", h)
		}
	}
	if dnsOK["slow-mirror.bilivideo.com"] {
		t.Fatal("hanging slow mirror must not be marked OK")
	}
}

func TestDouyinTailReceiptValidationPreserves4KAndHonorsParentBudget(t *testing.T) {
	// 1. Douyin v2 ResolveWork tail-end receipt: Shanghai delivers a 2160p 4K Candidate plus
	//    domestic *.douyinvod.com Renditions near wire deadline. One hanging rendition mirror
	//    must be isolated at defaultValidatorHostLookupLimit (1500ms) within
	//    validatorPostReceiptBudget (2000ms) while preserving the 4K Candidate and fast mirrors.
	c, err := NewClient(testEndpoint, wireToken, fetch.New())
	if err != nil {
		t.Fatal(err)
	}
	c.hostLookupLimit = 120 * time.Millisecond
	c.postReceiptBudgetLimit = 260 * time.Millisecond
	c.WithClock(func() time.Time { return time.Unix(wireNow, 0) })
	c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		if host == "v99-hang.douyinvod.com" {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	})

	cand4K := goodResponse().Candidates[0]
	cand4K.URL = "https://v26-cold.douyinvod.com" + mediaPath
	key1080 := "/video/tos/cn/tos-cn-v-0015/object1080"
	workPayload, err := json.Marshal(WorkResponse{
		Protocol:   ProtocolV2,
		AwemeID:    interopAwemeID,
		VideoID:    wireVideo,
		Candidates: []Candidate{cand4K},
		Renditions: map[string][]string{
			key1080: {
				"https://v26-web.douyinvod.com/" + strings.Repeat("b", 32) + "/6ae980c3" + key1080 + "/?a=6383",
				"https://v11-weba.douyinvod.com/" + strings.Repeat("c", 32) + "/6ae980c3" + key1080 + "/?a=6383",
				"https://v99-hang.douyinvod.com/" + strings.Repeat("d", 32) + "/6ae980c3" + key1080 + "/?a=6383",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	parent := context.Background()
	valCtx, valCancel := c.validationContext(parent)
	defer valCancel()

	work, reason, dnsMeta, err := c.validateWorkResponseWithTelemetry(valCtx, interopAwemeID, workPayload)
	if err != nil || reason != fallbackReasonNone || work == nil {
		t.Fatalf("tail-end Douyin 4K WorkResponse failed validation: err=%v reason=%v meta=%+v", err, reason, dnsMeta)
	}
	if len(work.Candidates) != 1 || work.VideoID != wireVideo {
		t.Fatalf("expected 4K Candidate to survive slow rendition mirror isolation, got %+v", work)
	}
	if got := len(work.Renditions[key1080]); got != 2 {
		t.Fatalf("expected 2 fast domestic mirrors kept and 1 hanging mirror isolated, got %d (%+v)", got, work.Renditions[key1080])
	}

	// 2. Outer parent cancellation (e.g., Douyin album/live cancelSh() or tight outer deadline)
	//    must immediately abort post-receipt validation rather than waiting validatorPostReceiptBudget,
	//    and record canceled (not fallback) on PullBroker.
	broker, err := NewPullBroker(wireToken)
	if err != nil {
		t.Fatal(err)
	}
	broker.WithClock(func() time.Time { return time.Unix(wireNow, 0) })
	lookupStarted := make(chan struct{}, 1)
	broker.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		select {
		case lookupStarted <- struct{}{}:
		default:
		}
		<-ctx.Done()
		return nil, ctx.Err()
	})

	parentCancelCtx, parentCancel := context.WithCancel(context.Background())
	defer parentCancel()
	valCancelCtx, valCancelFn := validationContext(parentCancelCtx)
	defer valCancelFn()

	cancelDone := make(chan error, 1)
	startCancel := time.Now()
	go func() {
		_, _, _, vErr := broker.validateWorkResponseWithTelemetry(valCancelCtx, interopAwemeID, workPayload)
		cancelDone <- vErr
	}()
	<-lookupStarted
	parentCancel()
	if cErr := <-cancelDone; !errors.Is(cErr, context.Canceled) {
		t.Fatalf("expected immediate context.Canceled when parent canceled, got %v", cErr)
	}
	if elapsed := time.Since(startCancel); elapsed > 500*time.Millisecond {
		t.Fatalf("parent cancellation took %v (must abort immediately without waiting %v)", elapsed, validatorPostReceiptBudget)
	}

	// 3. Candidate 4K host DNS hang while parent stays alive: falls back cleanly with
	//    fallbackReasonDNSTimeout (never canceling parent) so Douyin can fall back to Japan.
	cHangCand, err := NewClient(testEndpoint, wireToken, fetch.New())
	if err != nil {
		t.Fatal(err)
	}
	cHangCand.hostLookupLimit = 120 * time.Millisecond
	cHangCand.postReceiptBudgetLimit = 260 * time.Millisecond
	cHangCand.WithClock(func() time.Time { return time.Unix(wireNow, 0) })
	cHangCand.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		if host == "v26-cold.douyinvod.com" {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	})
	v1Raw, err := json.Marshal(Response{VideoID: wireVideo, Candidates: []Candidate{cand4K}})
	if err != nil {
		t.Fatal(err)
	}
	lateV1Val, lateV1ValCancel := cHangCand.validationContext(parent)
	defer lateV1ValCancel()
	_, v1Reason, _, v1Err := cHangCand.validateResponseWithTelemetry(lateV1Val, wireVideo, v1Raw)
	if v1Err == nil || v1Reason != fallbackReasonDNSTimeout || parent.Err() != nil {
		t.Fatalf("expected clean dns_timeout fallback with live parent, got err=%v reason=%v parentErr=%v", v1Err, v1Reason, parent.Err())
	}
}

func formatInt64(v int64) string {
	var b strings.Builder
	if v == 0 {
		return "0"
	}
	var digits [20]byte
	i := len(digits)
	for v > 0 {
		i--
		digits[i] = byte('0' + v%10)
		v /= 10
	}
	b.Write(digits[i:])
	return b.String()
}
