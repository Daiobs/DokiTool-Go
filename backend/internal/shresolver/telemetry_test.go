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

	// Simulate worker timeout by acquiring the task via broker.ResolveBilibili with a short deadline?
	// Wait: parent ctx deadline counts as caller canceled; internal BilibiliTimeout (3s) triggers worker_timeout!
	// Let's verify using BilibiliTimeout (3s) with background parentCtx so parent.Err() == nil.
	start := time.Now()
	_, err = broker.ResolveBilibili(WithChannel(context.Background(), ChannelOwner), "BV1uv411q7Mv", 1001)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded on worker timeout, got %v", err)
	}
	<-claimed
	if elapsed := time.Since(start); elapsed < BilibiliTimeout-100*time.Millisecond {
		t.Fatalf("expected BilibiliTimeout (~%v) to be preserved unchanged, elapsed=%v", BilibiliTimeout, elapsed)
	}

	snap := broker.ShanghaiStatsSnapshot()
	assertChannelReasonInvariant(t, "worker_timeout", snap.Total)
	if snap.Total.Fallbacks != 1 || snap.Total.FallbackReasons.WorkerTimeout != 1 {
		t.Fatalf("expected fallbacks=1 worker_timeout=1, got %+v", snap.Total)
	}
	if snap.Total.StageLatencyMS.RemoteWait.Count != 1 || snap.Total.StageLatencyMS.RemoteWait.MaxMS < 2500 {
		t.Fatalf("expected remote_wait >= 2500ms, got %+v", snap.Total.StageLatencyMS.RemoteWait)
	}
	// Verify Wave 1 DNS cache & post-receipt validation decoupling constants while
	// preserving upstream wire timeouts (BilibiliTimeout=3s, WorkTimeout=9s) unchanged.
	if defaultValidatorDNSCacheTTL != 10*time.Minute ||
		maxValidatorDNSCacheEntries != 512 ||
		validatorPostReceiptMinBudget != 1500*time.Millisecond ||
		BilibiliTimeout != 3*time.Second ||
		WorkTimeout != 9*time.Second {
		t.Fatalf("Wave 1 Shanghai DNS/timeout boundary violated: TTL=%v cap=%d postVal=%v bili=%v work=%v",
			defaultValidatorDNSCacheTTL, maxValidatorDNSCacheEntries, validatorPostReceiptMinBudget, BilibiliTimeout, WorkTimeout)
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
	time.Sleep(30 * time.Millisecond)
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
	time.Sleep(30 * time.Millisecond)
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

	// 3. Cache retains >256 up to 512 entries over the 10-minute TTL window.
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
	// Advance 9 minutes (< 10m TTL): all 300 hosts must still hit cache (0 new lookups).
	c.WithClock(func() time.Time { return baseTime.Add(9 * time.Minute) })
	lookupCalls.Store(0)
	res300, meta300, err := c.checkPublicHostsWithTelemetry(context.Background(), hosts300)
	if err != nil || len(res300) != 300 || meta300.cacheHits != 300 || meta300.cacheMisses != 0 {
		t.Fatalf("9m warm cache check failed: err=%v len=%d meta=%+v", err, len(res300), meta300)
	}
	if got := lookupCalls.Load(); got != 0 {
		t.Fatalf("expected 0 lookups within 10m TTL for 300 hosts, got %d", got)
	}
}

func TestPullBrokerPostReceiptValidationBudgetDecoupledFromWireTimeout(t *testing.T) {
	// Verify that when a Shanghai worker replies near the end of BilibiliTimeout (leaving
	// only ~350ms on the wire context), post-receipt Tokyo DNS validation receives at least
	// validatorPostReceiptMinBudget (1500ms) and succeeds instead of falsely timing out.
	now := time.Now()
	parent := context.Background()
	wireCtx, wireCancel := context.WithTimeout(parent, 350*time.Millisecond)
	defer wireCancel()
	valCtx, valCancel := validationContext(parent, wireCtx)
	defer valCancel()
	dl, ok := valCtx.Deadline()
	if !ok {
		t.Fatal("expected deadline on decoupled validation context")
	}
	rem := time.Until(dl)
	if rem < validatorPostReceiptMinBudget-100*time.Millisecond {
		t.Fatalf("validation budget = %v, want >= %v even when wireCtx only had 350ms left", rem, validatorPostReceiptMinBudget)
	}

	// Verify outer parent deadline is strictly honored (never extended beyond parent).
	shortParent, shortCancel := context.WithTimeout(parent, 200*time.Millisecond)
	defer shortCancel()
	valShort, valShortCancel := validationContext(shortParent, wireCtx)
	defer valShortCancel()
	dlShort, ok := valShort.Deadline()
	if !ok || dlShort.After(now.Add(300*time.Millisecond)) {
		t.Fatalf("validation context must never outlive parent deadline: dl=%v now=%v", dlShort, now)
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
