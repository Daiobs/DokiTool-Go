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
	"testing"
	"time"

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
	// Verify DNS TTL/capacity constants remain untouched (A2-1 scope boundary).
	if defaultValidatorDNSCacheTTL != 60*time.Second || maxValidatorDNSCacheEntries != 256 || BilibiliTimeout != 3*time.Second || WorkTimeout != 9*time.Second {
		t.Fatalf("A2-1 scope boundary violated: TTL=%v cap=%d bili=%v work=%v", defaultValidatorDNSCacheTTL, maxValidatorDNSCacheEntries, BilibiliTimeout, WorkTimeout)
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
