package shresolver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/bilibili"
)

// TestMid7FastReceiptValidationBudgetHardCapped verifies that a fast Shanghai
// receipt is strictly capped by the bounded post-receipt validation window
// instead of burning up to WorkTimeout (9s) on multi-wave hanging DNS hosts.
func TestMid7FastReceiptValidationBudgetHardCapped(t *testing.T) {
	c, err := NewClient(testEndpoint, wireToken, fetch.New())
	if err != nil {
		t.Fatal(err)
	}
	// Scaled timings with generous -race headroom:
	// 24 hanging hosts = 3 full waves x 180ms = 540ms if uncapped (vs 1000ms wire).
	// Validation cap = 240ms must abort well before 3 full waves complete.
	c.hostLookupLimit = 180 * time.Millisecond
	c.postReceiptBudgetLimit = 240 * time.Millisecond
	c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	})

	hosts24 := make([]string, 24)
	for i := range hosts24 {
		hosts24[i] = fmt.Sprintf("v%d-hang.douyinvod.com", i)
	}
	parent := context.Background()
	valCtx, valCancel := c.validationContext(parent)
	defer valCancel()

	start := time.Now()
	_, meta, err := c.checkPublicHostsWithTelemetry(valCtx, hosts24)
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) || !meta.timedOut {
		t.Fatalf("expected bounded DeadlineExceeded on 24 hanging hosts, got err=%v meta=%+v", err, meta)
	}
	if elapsed < 200*time.Millisecond || elapsed > 480*time.Millisecond {
		t.Fatalf("fast-receipt 24-host DNS stall elapsed=%v, want bounded near 240ms (< 3-wave 540ms)", elapsed)
	}
}

// TestMid7BilibiliShorterValidationBudgetAndSlowMirrorIsolation tests Bilibili's
// dedicated tighter post-receipt validation budget (1300ms cap / 1000ms per-host
// limit, <= 4.3s total ceiling) on both PullBroker and direct Client, preserving
// DASH + DURL + CID matching on late receipts and isolating slow UPOS mirrors.
func TestMid7BilibiliShorterValidationBudgetAndSlowMirrorIsolation(t *testing.T) {
	baseTime := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	expUnix := baseTime.Add(2 * time.Hour).Unix()

	// 1. Default Bilibili budget constants strictly tighter than Douyin while preserving
	//    slow-mirror isolation headroom (bilibiliPostReceiptBudget > bilibiliPerHostLookupLimit).
	cDefault, err := NewClient(testEndpoint, wireToken, fetch.New())
	if err != nil {
		t.Fatal(err)
	}
	if got := cDefault.bilibiliPerHostLookupLimit(); got != bilibiliValidatorHostLookupLimit {
		t.Fatalf("bilibiliPerHostLookupLimit = %v, want %v", got, bilibiliValidatorHostLookupLimit)
	}
	if got := cDefault.bilibiliPostReceiptBudget(); got != bilibiliValidatorPostReceiptBudget {
		t.Fatalf("bilibiliPostReceiptBudget = %v, want %v", got, bilibiliValidatorPostReceiptBudget)
	}
	if cDefault.bilibiliPostReceiptBudget() <= cDefault.bilibiliPerHostLookupLimit() {
		t.Fatalf("Bilibili post-receipt budget (%v) must strictly exceed per-host limit (%v)",
			cDefault.bilibiliPostReceiptBudget(), cDefault.bilibiliPerHostLookupLimit())
	}
	if cDefault.bilibiliPostReceiptBudget() >= cDefault.postReceiptBudget() {
		t.Fatalf("Bilibili post-receipt budget (%v) should be strictly tighter than Douyin (%v)",
			cDefault.bilibiliPostReceiptBudget(), cDefault.postReceiptBudget())
	}

	// Verify bilibiliValidationContext caps fast receipts at 1300ms and honors tighter parent.
	biliVal, biliValCancel := cDefault.bilibiliValidationContext(context.Background())
	defer biliValCancel()
	dl, ok := biliVal.Deadline()
	if !ok {
		t.Fatal("expected deadline on bilibiliValidationContext")
	}
	if rem := time.Until(dl); rem < bilibiliValidatorPostReceiptBudget-100*time.Millisecond || rem > bilibiliValidatorPostReceiptBudget+100*time.Millisecond {
		t.Fatalf("bilibiliValidationContext budget = %v, want near %v", rem, bilibiliValidatorPostReceiptBudget)
	}
	shortParent, shortCancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer shortCancel()
	biliShort, biliShortCancel := cDefault.bilibiliValidationContext(shortParent)
	defer biliShortCancel()
	if dlShort, ok := biliShort.Deadline(); !ok || time.Until(dlShort) > 220*time.Millisecond {
		t.Fatalf("bilibiliValidationContext did not honor tighter parent deadline: rem=%v", time.Until(dlShort))
	}

	// 2. End-to-end PullBroker ResolveBilibiliPending late-receipt slow-mirror isolation:
	//    worker delivers DURL + DASH payload with ~120ms left on 260ms wire timeout
	//    (< 180ms bilibiliHostLookupLimit, so a shared wireCtx would abort all mirrors!).
	//    Decoupled bilibiliPostReceiptBudgetLimit (320ms) isolates the slow mirror at 180ms,
	//    preserves fast UPOS mirrors & DASH byte-for-byte, and rejects wrong-CID URLs.
	const cid int64 = 1001
	const bvid = "BV1uv411q7Mv"
	goodDURL1 := fmt.Sprintf("https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=%d&e=sigA", expUnix)
	goodDURL2 := fmt.Sprintf("https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=%d&e=sigB", expUnix)
	slowDURL := fmt.Sprintf("https://upos-sz-slowmirror.bilivideo.com/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=%d&e=sigSlow", expUnix)
	wrongCIDURL := fmt.Sprintf("https://upos-sz-mirrorali.bilivideo.com/upgcxcode/12/34/9999/9999-1-80.mp4?deadline=%d&e=sigBadCID", expUnix)
	goodDashV := fmt.Sprintf("https://upos-sz-mirrorcoso1.bilivideo.com/upgcxcode/12/34/1001/1001-1-30080.m4s?deadline=%d&e=sigV", expUnix)
	goodDashA := fmt.Sprintf("https://upos-sz-mirrorhwo1.bilivideo.com/upgcxcode/12/34/1001/1001-1-30280.m4s?deadline=%d&e=sigA2", expUnix)

	playPayload, err := json.Marshal(bilibili.ShanghaiPlay{
		BVID:        bvid,
		CID:         cid,
		DURLQuality: 80,
		DURLPieces: []bilibili.ShanghaiDURLPiece{
			{URLs: []string{goodDURL1, goodDURL2, slowDURL, wrongCIDURL}},
		},
		DashVideo: []bilibili.ShanghaiDashTrack{
			{ID: 80, CodecID: 7, Codecs: "avc1.640028", URLs: []string{goodDashV, slowDURL}},
		},
		DashAudio: []bilibili.ShanghaiDashTrack{
			{ID: 30280, CodecID: 0, Codecs: "mp4a.40.2", URLs: []string{goodDashA}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	broker, err := NewPullBroker(wireToken)
	if err != nil {
		t.Fatal(err)
	}
	broker.WithBilibili(true)
	broker.WithClock(func() time.Time { return baseTime })
	broker.bilibiliTimeout = 260 * time.Millisecond
	broker.bilibiliHostLookupLimit = 180 * time.Millisecond
	broker.bilibiliPostReceiptBudgetLimit = 320 * time.Millisecond
	broker.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		if host == "upos-sz-slowmirror.bilivideo.com" {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		select {
		case <-time.After(10 * time.Millisecond):
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})

	srv := httptest.NewServer(broker)
	defer srv.Close()

	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+ClaimPath, nil)
		req.Header.Set("Authorization", "Bearer "+wireToken)
		req.Header.Set(ProtocolHeader, "2")
		req.Header.Set(TasksHeader, TaskDouyin+","+TaskBilibili)
		resp, err := srv.Client().Do(req)
		if err != nil || resp.StatusCode != http.StatusOK {
			return
		}
		var job PullJob
		_ = json.NewDecoder(resp.Body).Decode(&job)
		resp.Body.Close()

		// Deliver late receipt with ~120ms left on 260ms wire timeout (< 180ms per-host limit).
		time.Sleep(140 * time.Millisecond)
		body, _ := json.Marshal(PullResult{PullJob: job, Result: playPayload})
		resReq, _ := http.NewRequest(http.MethodPost, srv.URL+ResultPath, bytes.NewReader(body))
		resReq.Header.Set("Authorization", "Bearer "+wireToken)
		resResp, err := srv.Client().Do(resReq)
		if err == nil {
			resResp.Body.Close()
		}
	}()

	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) && broker.ShanghaiStatsSnapshot().WaitingWorkers == 0 {
		time.Sleep(2 * time.Millisecond)
	}

	start := time.Now()
	got, finish, err := broker.ResolveBilibiliPending(WithChannel(context.Background(), ChannelOwner), bvid, cid)
	elapsed := time.Since(start)
	<-workerDone
	if err != nil || got == nil {
		t.Fatalf("late Bilibili receipt failed slow-mirror isolation: err=%v got=%+v", err, got)
	}
	finish(true)

	// ~140ms wire + ~180ms slow-mirror isolation = ~320ms (strictly beyond 260ms wire, <= 580ms total cap).
	if elapsed < 260*time.Millisecond || elapsed > 620*time.Millisecond {
		t.Fatalf("unexpected late Bilibili resolve elapsed=%v", elapsed)
	}
	if len(got.DURLPieces) != 1 || len(got.DURLPieces[0].URLs) != 2 ||
		got.DURLPieces[0].URLs[0] != goodDURL1 || got.DURLPieces[0].URLs[1] != goodDURL2 {
		t.Fatalf("unexpected DURL URLs: %+v", got.DURLPieces)
	}
	if len(got.DashVideo) != 1 || len(got.DashVideo[0].URLs) != 1 || got.DashVideo[0].URLs[0] != goodDashV {
		t.Fatalf("unexpected DASH video: %+v", got.DashVideo)
	}
	if len(got.DashAudio) != 1 || len(got.DashAudio[0].URLs) != 1 || got.DashAudio[0].URLs[0] != goodDashA {
		t.Fatalf("unexpected DASH audio: %+v", got.DashAudio)
	}

	snap := broker.ShanghaiStatsSnapshot()
	if snap.ByPlatform.Bilibili.Hits != 1 || snap.ByPlatform.Bilibili.Fallbacks != 0 || snap.ByPlatform.Bilibili.Canceled != 0 {
		t.Fatalf("unexpected Bilibili stats: %+v", snap.ByPlatform.Bilibili)
	}

	// 3. Direct Client.ResolveBilibiliPending also applies bilibiliValidationContext +
	//    bilibiliPerHostLookupLimit cleanly, isolating a slow UPOS mirror while keeping fast routes.
	directClient, err := NewClient(testEndpoint, wireToken, resolveExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		return fetch.Response{StatusCode: http.StatusOK, Body: playPayload}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	directClient.WithBilibili(true)
	directClient.WithClock(func() time.Time { return baseTime })
	directClient.bilibiliHostLookupLimit = 100 * time.Millisecond
	directClient.bilibiliPostReceiptBudgetLimit = 220 * time.Millisecond
	directClient.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		if host == "upos-sz-slowmirror.bilivideo.com" {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	})
	directPlay, directFinish, err := directClient.ResolveBilibiliPending(context.Background(), bvid, cid)
	if err != nil || directPlay == nil {
		t.Fatalf("direct Client.ResolveBilibiliPending failed: err=%v play=%+v", err, directPlay)
	}
	directFinish(true)
	if len(directPlay.DURLPieces) != 1 || len(directPlay.DURLPieces[0].URLs) != 2 {
		t.Fatalf("direct Client unexpected DURL mirrors: %+v", directPlay.DURLPieces)
	}
}

// TestMid7ConcurrentCancellationAndMixedCandidates exercises concurrent ResolveWork
// (Douyin 4K + fast/slow domestic renditions) and ResolveBilibili (fast/slow UPOS
// mirrors) alongside concurrent parent cancellations, verifying slow-mirror
// isolation, fast-candidate survival, and platform fallback-reason invariants.
func TestMid7ConcurrentCancellationAndMixedCandidates(t *testing.T) {
	baseTime := time.Unix(wireNow, 0)
	expUnix := baseTime.Add(2 * time.Hour).Unix()
	key1080 := "/video/tos/cn/tos-cn-v-0015/object1080"

	var reqSeq atomic.Int64
	c, err := NewClient(testEndpoint, wireToken, resolveExecutor(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		seq := reqSeq.Add(1)
		var wire struct {
			TaskType string `json:"task_type"`
			AwemeID  string `json:"aweme_id"`
			BVID     string `json:"bvid"`
			CID      int64  `json:"cid"`
		}
		_ = json.Unmarshal(req.Body, &wire)
		if wire.TaskType == TaskBilibili {
			fastHost := fmt.Sprintf("upos-sz-fast%d.bilivideo.com", seq)
			slowHost := fmt.Sprintf("upos-sz-slow%d.bilivideo.com", seq)
			play := bilibili.ShanghaiPlay{
				BVID:        wire.BVID,
				CID:         wire.CID,
				DURLQuality: 80,
				DURLPieces: []bilibili.ShanghaiDURLPiece{{URLs: []string{
					fmt.Sprintf("https://%s/upgcxcode/12/34/%d/%d-1-80.mp4?deadline=%d", fastHost, wire.CID, wire.CID, expUnix),
					fmt.Sprintf("https://%s/upgcxcode/12/34/%d/%d-1-80.mp4?deadline=%d", slowHost, wire.CID, wire.CID, expUnix),
				}}},
			}
			raw, _ := json.Marshal(play)
			return fetch.Response{StatusCode: http.StatusOK, Body: raw}, nil
		}
		cand4K := goodResponse().Candidates[0]
		cand4K.URL = fmt.Sprintf("https://v%d-cold.douyinvod.com%s", seq, mediaPath)
		work := WorkResponse{
			Protocol:   ProtocolV2,
			AwemeID:    wire.AwemeID,
			VideoID:    wireVideo,
			Candidates: []Candidate{cand4K},
			Renditions: map[string][]string{
				key1080: {
					fmt.Sprintf("https://v%d-fast.douyinvod.com/%s/6ae980c3%s/?a=6383", seq, strings.Repeat("b", 32), key1080),
					fmt.Sprintf("https://v%d-slow.douyinvod.com/%s/6ae980c3%s/?a=6383", seq, strings.Repeat("c", 32), key1080),
				},
			},
		}
		raw, _ := json.Marshal(work)
		return fetch.Response{StatusCode: http.StatusOK, Body: raw}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	c.WithBilibili(true)
	c.WithClock(func() time.Time { return baseTime })
	c.hostLookupLimit = 90 * time.Millisecond
	c.postReceiptBudgetLimit = 220 * time.Millisecond
	c.bilibiliHostLookupLimit = 70 * time.Millisecond
	c.bilibiliPostReceiptBudgetLimit = 180 * time.Millisecond

	var slowTimeouts atomic.Int32
	c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		if strings.Contains(host, "slow") {
			<-ctx.Done()
			slowTimeouts.Add(1)
			return nil, ctx.Err()
		}
		select {
		case <-time.After(10 * time.Millisecond):
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})

	var wg sync.WaitGroup
	errs := make(chan error, 24)
	for i := 0; i < 4; i++ {
		wg.Add(4)
		// 1. Healthy Douyin ResolveWork with 4K + fast/slow rendition mirrors.
		go func() {
			defer wg.Done()
			work, err := c.ResolveWork(context.Background(), interopAwemeID)
			if err != nil || work == nil || len(work.Candidates) != 1 || len(work.Renditions[key1080]) != 1 {
				errs <- fmt.Errorf("Douyin ResolveWork mixed-mirror isolation failed: err=%v work=%+v", err, work)
			}
		}()
		// 2. Healthy Bilibili ResolveBilibili with fast/slow UPOS mirrors.
		go func() {
			defer wg.Done()
			play, err := c.ResolveBilibili(context.Background(), "BV1uv411q7Mv", 1001)
			if err != nil || play == nil || len(play.DURLPieces) != 1 || len(play.DURLPieces[0].URLs) != 1 {
				errs <- fmt.Errorf("Bilibili ResolveBilibili mixed-mirror isolation failed: err=%v play=%+v", err, play)
			}
		}()
		// 3. Concurrently canceled Douyin ResolveWork.
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
			defer cancel()
			_, _ = c.ResolveWork(ctx, interopAwemeID)
		}()
		// 4. Concurrently canceled Bilibili ResolveBilibili.
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
			defer cancel()
			_, _ = c.ResolveBilibili(ctx, "BV1uv411q7Mv", 1001)
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	if slowTimeouts.Load() < 8 {
		t.Fatalf("expected slow-mirror isolation to exercise >= 8 slow lookups, got %d", slowTimeouts.Load())
	}
	snap := c.ShanghaiStatsSnapshot()
	assertChannelReasonInvariant(t, "concurrent_total", snap.Total)
	assertChannelReasonInvariant(t, "concurrent_douyin", snap.ByPlatform.Douyin)
	assertChannelReasonInvariant(t, "concurrent_bilibili", snap.ByPlatform.Bilibili)
	if snap.ByPlatform.Douyin.Hits < 4 || snap.ByPlatform.Bilibili.Hits < 4 {
		t.Fatalf("expected >=4 Douyin hits and >=4 Bilibili hits, got douyin=%+v bilibili=%+v",
			snap.ByPlatform.Douyin, snap.ByPlatform.Bilibili)
	}
}

// TestMid8DNSCacheSecurityBoundariesAndRaces tests all Mid-8 invariants:
// 1. Defensive allPublicIPs guard inside publicHostDNSCache.put (never caches private/mixed/empty).
// 2. Active DNS error & empty-IP eviction; stale canceled error does NOT evict newer valid cache.
// 3. Non-singleflight fallback (sf == nil) rejects & never caches stale timed-out public IPs.
// 4. Abnormal lookupFn exit (runtime.Goexit) cleans up sf.flights via defer (no permanent wedge).
// 5. WithDNSCacheTTL clears pre-existing entries, disables on 0, and detaches inflight flights safely.
// 6. Lookup-start timestamp prevents slow DNS lookup from extending TTL past lookupStartedAt+ttl.
// 7. Defensive slice copy prevents returned IP slice mutation from corrupting cache or peer waiters.
// 8. Signed HTTPS URL bytes are never rewritten to literal IP addresses.
func TestMid8DNSCacheSecurityBoundariesAndRaces(t *testing.T) {
	t.Run("cache_put_rejects_non_public_and_mixed_ips", func(t *testing.T) {
		cache := newPublicHostDNSCache(defaultValidatorDNSCacheTTL, 8)
		now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)

		unsafeSets := [][]netip.Addr{
			nil,
			{},
			{netip.MustParseAddr("127.0.0.1")},
			{netip.MustParseAddr("10.0.0.1")},
			{netip.MustParseAddr("169.254.169.254")},
			{netip.MustParseAddr("100.64.0.1")},
			{netip.MustParseAddr("::1")},
			{netip.MustParseAddr("fe80::1")},
			{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("192.168.1.1")},
		}
		for i, ips := range unsafeSets {
			host := fmt.Sprintf("unsafe-%d.douyinvod.com", i)
			cache.put(host, ips, now)
			if got, ok := cache.get(host, now); ok || len(got) != 0 {
				t.Fatalf("publicHostDNSCache.put cached unsafe IPs %v for %s: got=%v", ips, host, got)
			}
		}

		// Valid public IPs are accepted and normalized across case/trailing dots/whitespace.
		cache.put("  V26-Cold.DouyinVOD.com.. ", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, now)
		if got, ok := cache.get("v26-cold.douyinvod.com", now.Add(29*time.Second)); !ok || len(got) != 1 || got[0] != netip.MustParseAddr("1.1.1.1") {
			t.Fatalf("normalized public host cache hit failed: ok=%v got=%v", ok, got)
		}
		// Exact TTL boundary (30s) expires immediately.
		if got, ok := cache.get("v26-cold.douyinvod.com", now.Add(defaultValidatorDNSCacheTTL)); ok || len(got) != 0 {
			t.Fatalf("expected cache expiry at exact 30s TTL boundary, got ok=%v ips=%v", ok, got)
		}
	})

	t.Run("stale_canceled_error_does_not_evict_newer_flight_and_active_error_or_empty_evicts", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
		c.WithClock(func() time.Time { return base })

		f1Started := make(chan struct{}, 1)
		f1Release := make(chan struct{})
		var callCount atomic.Int32
		c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			n := callCount.Add(1)
			if n == 1 {
				f1Started <- struct{}{}
				<-f1Release
				// Stale flight finishes late with a non-cancel DNS error after Flight 2 cached valid IP.
				return nil, errors.New("stale servfail")
			}
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})

		ctx1, cancel1 := context.WithCancel(context.Background())
		err1Ch := make(chan error, 1)
		go func() {
			_, _, e := c.checkPublicHostsWithTelemetry(ctx1, []string{"race-host.bilivideo.com"})
			err1Ch <- e
		}()
		<-f1Started
		f1Done := c.dnsCache.inflightDone("race-host.bilivideo.com")
		if f1Done == nil {
			t.Fatal("expected active flight 1")
		}
		cancel1()
		if err1 := <-err1Ch; !errors.Is(err1, context.Canceled) {
			t.Fatalf("expected context.Canceled for flight 1 waiter, got %v", err1)
		}

		// Flight 2 populates valid public cache entry.
		res2, meta2, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{"race-host.bilivideo.com"})
		if err != nil || !res2["race-host.bilivideo.com"] || meta2.cacheMisses != 1 {
			t.Fatalf("flight 2 failed: err=%v res=%+v meta=%+v", err, res2, meta2)
		}

		// Release stale Flight 1 and wait deterministically on f1Done.
		close(f1Release)
		<-f1Done

		res3, meta3, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{"race-host.bilivideo.com"})
		if err != nil || !res3["race-host.bilivideo.com"] || meta3.cacheHits != 1 || meta3.cacheMisses != 0 {
			t.Fatalf("stale canceled flight error evicted Flight 2 valid cache: err=%v res=%+v meta=%+v", err, res3, meta3)
		}

		// Active lookup error evicts stale cache entry.
		c2, _ := NewClient(testEndpoint, wireToken, fetch.New())
		c2.WithClock(func() time.Time { return base })
		c2.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			c2.dnsCache.put("active-err.bilivideo.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, base)
			return nil, errors.New("nxdomain")
		})
		resErr, _, err := c2.checkPublicHostsWithTelemetry(context.Background(), []string{"active-err.bilivideo.com"})
		if err != nil || resErr["active-err.bilivideo.com"] {
			t.Fatalf("expected active error host to be rejected: err=%v res=%+v", err, resErr)
		}
		if _, ok := c2.dnsCache.get("active-err.bilivideo.com", base); ok {
			t.Fatal("active DNS lookup error failed to evict stale cache entry")
		}

		// Active empty-IP result also fails closed and evicts stale cache entry.
		c3, _ := NewClient(testEndpoint, wireToken, fetch.New())
		c3.WithClock(func() time.Time { return base })
		c3.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			c3.dnsCache.put("active-empty.bilivideo.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, base)
			return []netip.Addr{}, nil
		})
		resEmpty, _, err := c3.checkPublicHostsWithTelemetry(context.Background(), []string{"active-empty.bilivideo.com"})
		if err != nil || resEmpty["active-empty.bilivideo.com"] {
			t.Fatalf("expected empty-IP host to be rejected: err=%v res=%+v", err, resEmpty)
		}
		if _, ok := c3.dnsCache.get("active-empty.bilivideo.com", base); ok {
			t.Fatal("active empty-IP result failed to evict stale cache entry")
		}
	})

	t.Run("stale_canceled_non_public_does_not_evict_newer_flight_and_active_non_public_evicts", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
		c.WithClock(func() time.Time { return base })

		f1Started := make(chan struct{}, 1)
		f1Release := make(chan struct{})
		var callCount atomic.Int32
		c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			n := callCount.Add(1)
			if n == 1 {
				f1Started <- struct{}{}
				<-f1Release
				// Superseded canceled Flight 1 wakes up late and returns a non-public IP.
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			}
			// Newer authoritative Flight 2 observes a valid public IP.
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})

		ctx1, cancel1 := context.WithCancel(context.Background())
		err1Ch := make(chan error, 1)
		go func() {
			_, _, e := c.checkPublicHostsWithTelemetry(ctx1, []string{"rebind-order.bilivideo.com"})
			err1Ch <- e
		}()
		<-f1Started
		f1Done := c.dnsCache.inflightDone("rebind-order.bilivideo.com")
		if f1Done == nil {
			t.Fatal("expected active flight 1")
		}
		cancel1()
		if err1 := <-err1Ch; !errors.Is(err1, context.Canceled) {
			t.Fatalf("expected context.Canceled for flight 1 waiter, got %v", err1)
		}

		// Flight 2 populates valid public cache entry.
		res2, meta2, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{"rebind-order.bilivideo.com"})
		if err != nil || !res2["rebind-order.bilivideo.com"] || meta2.cacheMisses != 1 {
			t.Fatalf("flight 2 failed: err=%v res=%+v meta=%+v", err, res2, meta2)
		}

		// Release superseded Flight 1 returning non-public IP; wait deterministically on f1Done.
		close(f1Release)
		<-f1Done

		// Detached Flight 1 must NOT clobber Flight 2's newer authoritative cache entry.
		res3, meta3, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{"rebind-order.bilivideo.com"})
		if err != nil || !res3["rebind-order.bilivideo.com"] || meta3.cacheHits != 1 || meta3.cacheMisses != 0 {
			t.Fatalf("superseded canceled non-public flight clobbered newer valid cache: err=%v res=%+v meta=%+v", err, res3, meta3)
		}

		// Active (stillActive == true) flight returning a non-public/mixed IP MUST fail closed
		// and immediately evict any prior cached entry.
		cActive, _ := NewClient(testEndpoint, wireToken, fetch.New())
		cActive.WithClock(func() time.Time { return base })
		cActive.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			cActive.dnsCache.put("active-priv.bilivideo.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, base)
			return []netip.Addr{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("10.0.0.1")}, nil
		})
		resPriv, _, err := cActive.checkPublicHostsWithTelemetry(context.Background(), []string{"active-priv.bilivideo.com"})
		if err != nil || resPriv["active-priv.bilivideo.com"] {
			t.Fatalf("expected active mixed/private IP host to be rejected: err=%v res=%+v", err, resPriv)
		}
		if _, ok := cActive.dnsCache.get("active-priv.bilivideo.com", base); ok {
			t.Fatal("active non-public IP lookup failed to evict stale cache entry")
		}
	})

	t.Run("non_singleflight_fallback_rejects_and_never_caches_stale_timeout_ip", func(t *testing.T) {
		v := newResponseValidator()
		v.dnsInflight = nil // Exercise sf == nil fallback explicitly.
		base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
		v.setClock(func() time.Time { return base })
		v.hostLookupLimit = 40 * time.Millisecond
		v.setLookup(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			<-ctx.Done()
			// Deliberately return a stale public IP with nil error after per-host timeout.
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})

		res, meta, err := v.checkPublicHostsWithTelemetry(context.Background(), []string{"  Timeout-Fallback.DouyinVOD.com. "})
		if err != nil {
			t.Fatalf("unexpected outer error (outer ctx is alive): %v", err)
		}
		if res["timeout-fallback.douyinvod.com"] || !meta.timedOut || !meta.timedOutHosts["timeout-fallback.douyinvod.com"] {
			t.Fatalf("sf==nil accepted stale timed-out public IP: res=%+v meta=%+v", res, meta)
		}
		if _, ok := v.dnsCache.get("timeout-fallback.douyinvod.com", base); ok {
			t.Fatal("sf==nil cached stale timed-out public IP")
		}
	})

	t.Run("abnormal_lookup_exit_does_not_wedge_singleflight", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		var calls atomic.Int32
		c.WithLookupNetIP(func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			if calls.Add(1) == 1 {
				runtime.Goexit()
			}
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})

		res1, _, err1 := c.checkPublicHostsWithTelemetry(context.Background(), []string{"goexit.douyinvod.com"})
		if err1 != nil || res1["goexit.douyinvod.com"] {
			t.Fatalf("expected abnormal lookup exit to fail closed without deadlock, got err=%v res=%+v", err1, res1)
		}
		ctx2, cancel2 := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel2()
		res2, _, err2 := c.checkPublicHostsWithTelemetry(ctx2, []string{"goexit.douyinvod.com"})
		if err2 != nil || !res2["goexit.douyinvod.com"] {
			t.Fatalf("subsequent lookup after abnormal exit failed or wedged: err=%v res=%+v", err2, res2)
		}
	})

	t.Run("with_dns_cache_ttl_clears_entries_disables_on_zero_and_detaches_inflight", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
		c.WithClock(func() time.Time { return base })

		// Pre-populate a cached entry under default 30s TTL.
		c.dnsCache.put("preexisting.douyinvod.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, base)
		if _, ok := c.dnsCache.get("preexisting.douyinvod.com", base); !ok {
			t.Fatal("expected pre-populated cache entry")
		}

		started := make(chan struct{}, 1)
		release := make(chan struct{})
		var lookupCalls atomic.Int32
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			lookupCalls.Add(1)
			if host == "ttl-switch.douyinvod.com" {
				select {
				case started <- struct{}{}:
				default:
				}
				<-release
			}
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})
		// Re-populate preexisting after WithLookupNetIP cleared cache.
		c.dnsCache.put("preexisting.douyinvod.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, base)

		done := make(chan struct{})
		go func() {
			defer close(done)
			_, _, _ = c.checkPublicHostsWithTelemetry(context.Background(), []string{"ttl-switch.douyinvod.com"})
		}()
		<-started
		inflightDone := c.dnsCache.inflightDone("ttl-switch.douyinvod.com")
		if inflightDone == nil {
			t.Fatal("expected inflight lookup before TTL switch")
		}
		// Switch TTL mid-flight -> clears pre-existing entries AND detaches/cancels active flights.
		c.WithDNSCacheTTL(10 * time.Second)
		if _, ok := c.dnsCache.get("preexisting.douyinvod.com", base); ok {
			t.Fatal("WithDNSCacheTTL did not clear pre-existing cached entry")
		}
		close(release)
		<-inflightDone
		<-done

		if _, ok := c.dnsCache.get("ttl-switch.douyinvod.com", base); ok {
			t.Fatal("detached pre-WithDNSCacheTTL flight populated cache after TTL change")
		}

		// WithDNSCacheTTL(0) disables caching cleanly so every lookup calls lookupFn.
		c.WithDNSCacheTTL(0)
		lookupCalls.Store(0)
		for i := 0; i < 2; i++ {
			res, meta, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{"uncached.douyinvod.com"})
			if err != nil || !res["uncached.douyinvod.com"] || meta.cacheHits != 0 || meta.cacheMisses != 1 {
				t.Fatalf("disabled cache call %d failed: err=%v res=%+v meta=%+v", i, err, res, meta)
			}
		}
		if lookupCalls.Load() != 2 {
			t.Fatalf("expected 2 lookups with TTL=0, got %d", lookupCalls.Load())
		}
	})

	t.Run("lookup_start_timestamp_and_defensive_slice_copy", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithDNSCacheTTL(30 * time.Second)
		base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
		var nowNano atomic.Int64
		nowNano.Store(base.UnixNano())
		c.WithClock(func() time.Time { return time.Unix(0, nowNano.Load()).UTC() })

		c.WithLookupNetIP(func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			// Advance clock by 5s during lookup -> expiry must remain base+30s, not base+35s.
			nowNano.Store(base.Add(5 * time.Second).UnixNano())
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})

		ips, err, _ := c.lookupHostShared(context.Background(), c.getLookup(), "  Start-TS.DouyinVOD.com. ", 500*time.Millisecond)
		if err != nil || len(ips) != 1 {
			t.Fatalf("lookupHostShared failed: ips=%v err=%v", ips, err)
		}
		// Mutating returned slice must NOT corrupt cached IP.
		ips[0] = netip.MustParseAddr("127.0.0.1")

		// At base+29s: still cached AND still 1.1.1.1 (unaffected by caller slice mutation).
		cached, ok := c.dnsCache.get("start-ts.douyinvod.com", base.Add(29*time.Second))
		if !ok || len(cached) != 1 || cached[0] != netip.MustParseAddr("1.1.1.1") {
			t.Fatalf("cache corrupted or expired early: ok=%v cached=%v", ok, cached)
		}
		// At base+30s: must be expired (proves lookupStartedAt was used instead of completion time base+5s).
		if _, ok := c.dnsCache.get("start-ts.douyinvod.com", base.Add(30*time.Second)); ok {
			t.Fatal("slow lookup extended cache expiry past lookupStartedAt + ttl")
		}
	})

	t.Run("signed_https_urls_preserved_verbatim_never_rewritten_to_ip", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithClock(func() time.Time { return time.Unix(wireNow, 0) })
		c.WithLookupNetIP(func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("140.207.66.180")}, nil
		})
		cand := goodResponse().Candidates[0]
		exactURL := "https://v26-cold.douyinvod.com" + mediaPath + "?expires=1800001234&x-sig=KeepExactBytes%2B1"
		cand.URL = exactURL
		cand.ExpiresAt = 1800001234
		raw, _ := json.Marshal(Response{VideoID: wireVideo, Candidates: []Candidate{cand}})
		rows, err := c.validateResponse(context.Background(), wireVideo, raw)
		if err != nil || len(rows) != 1 {
			t.Fatalf("validateResponse failed: err=%v rows=%+v", err, rows)
		}
		if gotURL, _ := rows[0]["url"].(string); gotURL != exactURL {
			t.Fatalf("signed URL mutated: got %q, want %q", gotURL, exactURL)
		}
		if strings.Contains(rows[0]["url"].(string), "140.207.66.180") {
			t.Fatal("validated URL must never be rewritten to a literal IP address")
		}
	})
}

func TestBackupMirrorShortDNSTimeoutAndPrimaryIsolation(t *testing.T) {
	baseTime := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	expUnix := baseTime.Add(2 * time.Hour).Unix()

	// 1. Default constants use 10m positive DNS cache + 20m SWR for allowlisted client-direct
	//    CDN hosts while keeping server-side netguard.DefaultDNSCacheTTL strictly at 30s and
	//    tightening secondary backup mirror timeout strictly below both Douyin and Bilibili limits.
	if defaultValidatorDNSCacheTTL != 10*time.Minute || defaultValidatorDNSStaleTTL != 20*time.Minute {
		t.Fatalf("validator DNS TTL = (%v fresh, %v stale), want (10m, 20m)", defaultValidatorDNSCacheTTL, defaultValidatorDNSStaleTTL)
	}
	if defaultValidatorBackupHostLookupLimit >= bilibiliValidatorHostLookupLimit ||
		defaultValidatorBackupHostLookupLimit >= defaultValidatorHostLookupLimit {
		t.Fatalf("backup limit (%v) must be strictly tighter than Bilibili (%v) and Douyin (%v)",
			defaultValidatorBackupHostLookupLimit, bilibiliValidatorHostLookupLimit, defaultValidatorHostLookupLimit)
	}

	// 2. Douyin WorkResponse: stalled secondary backup mirror drops at backupLimit (~80ms)
	//    while slow-but-valid primary host (150ms < 400ms primaryLimit) still succeeds and
	//    private-IP backup mirror fails closed without caching.
	t.Run("douyin_secondary_backup_drops_fast_while_primary_kept_and_private_blocked", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithClock(func() time.Time { return baseTime })
		c.hostLookupLimit = 400 * time.Millisecond
		c.backupHostLookupLimit = 80 * time.Millisecond
		c.postReceiptBudgetLimit = 600 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "v26-primary.douyinvod.com":
				select {
				case <-time.After(140 * time.Millisecond):
					return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			case "v11-slowbackup.douyinvod.com":
				<-ctx.Done()
				return nil, ctx.Err()
			case "v9-privatebackup.douyinvod.com":
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			default:
				return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
			}
		})

		objKey := "/video/tos/cn/tos-cn-v-0015c001-alinc2/oBackupTest"
		primaryURL := "https://v26-primary.douyinvod.com/" + strings.Repeat("1", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
		slowBackupURL := "https://v11-slowbackup.douyinvod.com/" + strings.Repeat("2", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
		privateBackupURL := "https://v9-privatebackup.douyinvod.com/" + strings.Repeat("3", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"

		payload, _ := json.Marshal(WorkResponse{
			Protocol: ProtocolV2,
			AwemeID:  interopAwemeID,
			Renditions: map[string][]string{
				objKey: {primaryURL, slowBackupURL, privateBackupURL},
			},
			Candidates: []Candidate{},
		})

		start := time.Now()
		work, reason, _, err := c.validateWorkResponseWithTelemetry(context.Background(), interopAwemeID, payload)
		elapsed := time.Since(start)
		if err != nil || reason != fallbackReasonNone || work == nil {
			t.Fatalf("validateWorkResponse failed: err=%v reason=%v work=%+v", err, reason, work)
		}
		// Must finish near primary's 140ms (well below primaryLimit 400ms), proving slow backup dropped at ~80ms!
		if elapsed > 320*time.Millisecond {
			t.Fatalf("slow backup mirror stalled validation to %v (expected < 320ms)", elapsed)
		}
		kept := work.Renditions[objKey]
		if len(kept) != 1 || kept[0].(map[string]any)["url"] != primaryURL {
			t.Fatalf("expected only primaryURL kept (slow & private backups dropped), got %+v", kept)
		}
		if _, cached := c.dnsCache.get("v9-privatebackup.douyinvod.com", baseTime); cached {
			t.Fatal("private IP backup mirror must never be cached")
		}
	})

	// 3. Bilibili: fast primary DURL mirror (10ms) + hanging backup mirror -> finishes near
	//    backupLimit (70ms), NOT bilibiliHostLookupLimit (350ms).
	t.Run("bilibili_secondary_backup_drops_at_backup_limit", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithBilibili(true)
		c.WithClock(func() time.Time { return baseTime })
		c.bilibiliHostLookupLimit = 350 * time.Millisecond
		c.backupHostLookupLimit = 70 * time.Millisecond
		c.bilibiliPostReceiptBudgetLimit = 500 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			if host == "upos-sz-hangbackup.bilivideo.com" {
				<-ctx.Done()
				return nil, ctx.Err()
			}
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})

		const bvid = "BV1uv411q7Mv"
		const cid int64 = 1001
		primaryURL := fmt.Sprintf("https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=%d&e=sigA", expUnix)
		backupURL := fmt.Sprintf("https://upos-sz-hangbackup.bilivideo.com/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=%d&e=sigB", expUnix)
		payload, _ := json.Marshal(bilibili.ShanghaiPlay{
			BVID:        bvid,
			CID:         cid,
			DURLQuality: 80,
			DURLPieces:  []bilibili.ShanghaiDURLPiece{{URLs: []string{primaryURL, backupURL}}},
		})

		start := time.Now()
		play, _, _, err := c.validateBilibiliResponseWithTelemetry(context.Background(), bvid, cid, payload)
		elapsed := time.Since(start)
		if err != nil || play == nil {
			t.Fatalf("validateBilibiliResponse failed: err=%v play=%+v", err, play)
		}
		if elapsed > 220*time.Millisecond {
			t.Fatalf("hanging backup mirror stalled Bilibili validation to %v (want ~70ms, << 350ms primary limit)", elapsed)
		}
		if len(play.DURLPieces) != 1 || len(play.DURLPieces[0].URLs) != 1 || play.DURLPieces[0].URLs[0] != primaryURL {
			t.Fatalf("unexpected DURL pieces after backup timeout drop: %+v", play.DURLPieces)
		}
	})

	// 4. Shared singleflight isolation: backup caller dropping at 60ms must NOT cancel a
	//    concurrent primary caller waiting up to 300ms on the same host (resolves at 120ms).
	t.Run("backup_caller_timeout_does_not_abort_concurrent_primary_singleflight", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithClock(func() time.Time { return baseTime })
		c.hostLookupLimit = 300 * time.Millisecond
		var lookups atomic.Int32
		started := make(chan struct{})
		c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			if lookups.Add(1) == 1 {
				close(started)
			}
			select {
			case <-time.After(120 * time.Millisecond):
				return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		})

		var wg sync.WaitGroup
		var backupTimedOut bool
		var primaryIPs []netip.Addr
		var primaryErr error

		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, backupTimedOut = c.lookupHostShared(context.Background(), c.getLookup(), "shared-host.douyinvod.com", 50*time.Millisecond)
		}()
		<-started
		wg.Add(1)
		go func() {
			defer wg.Done()
			primaryIPs, primaryErr, _ = c.lookupHostShared(context.Background(), c.getLookup(), "shared-host.douyinvod.com", 300*time.Millisecond)
		}()
		wg.Wait()

		if !backupTimedOut {
			t.Fatal("expected backup caller to time out at 50ms")
		}
		if primaryErr != nil || len(primaryIPs) != 1 || primaryIPs[0] != netip.MustParseAddr("1.1.1.1") {
			t.Fatalf("backup caller timeout aborted concurrent primary caller: ips=%v err=%v", primaryIPs, primaryErr)
		}
		if lookups.Load() != 1 {
			t.Fatalf("expected 1 coalesced lookup, got %d", lookups.Load())
		}
	})
}

func TestPostPrimaryBackupGraceCutoffAndBilibiliBudgetAlignment(t *testing.T) {
	// 1. Cross-package budget invariant: bilibili.ShanghaiAwaitBudget must strictly
	//    exceed ResolveBilibiliTotalBudget so late receipts are never killed mid-DNS.
	if bilibili.ShanghaiAwaitBudget <= ResolveBilibiliTotalBudget {
		t.Fatalf("bilibili.ShanghaiAwaitBudget (%v) must exceed ResolveBilibiliTotalBudget (%v)",
			bilibili.ShanghaiAwaitBudget, ResolveBilibiliTotalBudget)
	}

	baseTime := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	expUnix := baseTime.Add(2 * time.Hour).Unix()

	// 2. Fast primary (15ms) + healthy backup (40ms) + hanging backup:
	//    with backupLimit=450ms and grace=100ms, finishes near ~115ms (<< 450ms),
	//    retains primary & healthy backup, drops hanging backup fail-closed, and records DNSHostTimeouts=1.
	t.Run("fast_primary_cuts_off_hanging_backup_after_grace_while_keeping_healthy_backup", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithClock(func() time.Time { return baseTime })
		c.hostLookupLimit = 1000 * time.Millisecond
		c.backupHostLookupLimit = 450 * time.Millisecond
		c.backupPostPrimaryGrace = 100 * time.Millisecond
		c.postReceiptBudgetLimit = 1500 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "v26-primary.douyinvod.com":
				select {
				case <-time.After(15 * time.Millisecond):
					return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			case "v26-goodbackup.douyinvod.com":
				select {
				case <-time.After(40 * time.Millisecond):
					return []netip.Addr{netip.MustParseAddr("1.1.1.2")}, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			case "v26-hangbackup.douyinvod.com":
				<-ctx.Done()
				return nil, ctx.Err()
			default:
				return []netip.Addr{netip.MustParseAddr("1.1.1.3")}, nil
			}
		})

		objKey := "/video/tos/cn/tos-cn-v-0015c001-alinc2/oGraceTest"
		primaryURL := "https://v26-primary.douyinvod.com/" + strings.Repeat("1", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
		goodBackupURL := "https://v26-goodbackup.douyinvod.com/" + strings.Repeat("2", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
		hangBackupURL := "https://v26-hangbackup.douyinvod.com/" + strings.Repeat("3", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"

		payload, _ := json.Marshal(WorkResponse{
			Protocol: ProtocolV2,
			AwemeID:  interopAwemeID,
			Renditions: map[string][]string{
				objKey: {primaryURL, goodBackupURL, hangBackupURL},
			},
			Candidates: []Candidate{},
		})

		start := time.Now()
		work, reason, meta, err := c.validateWorkResponseWithTelemetry(context.Background(), interopAwemeID, payload)
		elapsed := time.Since(start)
		if err != nil || reason != fallbackReasonNone || work == nil {
			t.Fatalf("validateWorkResponse failed: err=%v reason=%v work=%+v", err, reason, work)
		}
		if elapsed > 300*time.Millisecond {
			t.Fatalf("post-primary grace did not cut off hanging backup promptly: elapsed=%v (want ~115ms << 450ms)", elapsed)
		}
		kept := work.Renditions[objKey]
		if len(kept) != 2 || kept[0].(map[string]any)["url"] != primaryURL || kept[1].(map[string]any)["url"] != goodBackupURL {
			t.Fatalf("expected primary + healthy backup kept (hanging backup dropped), got %+v", kept)
		}
		if !meta.graceTrimmedHosts["v26-hangbackup.douyinvod.com"] {
			t.Fatalf("expected surplus hanging backup recorded in graceTrimmedHosts, got %+v", meta.graceTrimmedHosts)
		}
		if meta.timedOut || meta.timedOutHosts["v26-hangbackup.douyinvod.com"] {
			t.Fatalf("proactive redundancy grace trim must NOT pollute timedOutHosts: timedOut=%v timedOutHosts=%+v", meta.timedOut, meta.timedOutHosts)
		}
		c.stats.recordDNSCacheStats(context.Background(), platDouyinIdx, meta)
		if snap := c.ShanghaiStatsSnapshot(); snap.Total.DNSHostTimeouts != 0 {
			t.Fatalf("proactive redundancy grace trim polluted /api/stats dns_host_timeouts: got %d, want 0", snap.Total.DNSHostTimeouts)
		}
	})

	// 3. When primary fails (NXDOMAIN), backup mirror must NOT be cut off early by grace
	//    and still gets its full backupLimit so the response can recover via backup!
	t.Run("failed_primary_preserves_full_backup_limit_for_recovery", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithBilibili(true)
		c.WithClock(func() time.Time { return baseTime })
		c.bilibiliHostLookupLimit = 800 * time.Millisecond
		c.backupHostLookupLimit = 300 * time.Millisecond
		c.backupPostPrimaryGrace = 40 * time.Millisecond
		c.bilibiliPostReceiptBudgetLimit = 1000 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			if host == "upos-sz-badprimary.bilivideo.com" {
				return nil, errors.New("nxdomain")
			}
			select {
			case <-time.After(110 * time.Millisecond):
				return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		})

		const bvid = "BV1uv411q7Mv"
		const cid int64 = 1001
		badPrimary := fmt.Sprintf("https://upos-sz-badprimary.bilivideo.com/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=%d", expUnix)
		recoverBackup := fmt.Sprintf("https://upos-sz-recoverbackup.bilivideo.com/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=%d", expUnix)
		payload, _ := json.Marshal(bilibili.ShanghaiPlay{
			BVID:        bvid,
			CID:         cid,
			DURLQuality: 80,
			DURLPieces:  []bilibili.ShanghaiDURLPiece{{URLs: []string{badPrimary, recoverBackup}}},
		})

		play, _, _, err := c.validateBilibiliResponseWithTelemetry(context.Background(), bvid, cid, payload)
		if err != nil || play == nil || len(play.DURLPieces) != 1 || len(play.DURLPieces[0].URLs) != 1 || play.DURLPieces[0].URLs[0] != recoverBackup {
			t.Fatalf("backup recovery failed when primary errored: err=%v play=%+v", err, play)
		}
	})

	// 4. Warm dual-host DNS cache hit (primary + healthy backup) + hanging surplus backup
	//    drops the surplus mirror at grace (~80ms), not backupLimit (450ms).
	t.Run("cached_dual_redundancy_cuts_off_hanging_surplus_backup_at_grace", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithClock(func() time.Time { return baseTime })
		c.hostLookupLimit = 1000 * time.Millisecond
		c.backupHostLookupLimit = 450 * time.Millisecond
		c.backupPostPrimaryGrace = 80 * time.Millisecond
		c.postReceiptBudgetLimit = 1500 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		})
		// Populate after WithLookupNetIP (which intentionally clears dnsCache).
		c.dnsCache.put("v26-cachedprimary.douyinvod.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, baseTime)
		c.dnsCache.put("v26-cachedbackup.douyinvod.com", []netip.Addr{netip.MustParseAddr("1.1.1.2")}, baseTime)

		limits := map[string]time.Duration{
			"v26-cachedprimary.douyinvod.com": 1000 * time.Millisecond,
			"v26-cachedbackup.douyinvod.com":  450 * time.Millisecond,
			"v26-hangbackup.douyinvod.com":    450 * time.Millisecond,
		}
		start := time.Now()
		res, meta, err := c.checkPublicHostsWithHostLimitsAndTelemetry(context.Background(),
			[]string{"v26-cachedprimary.douyinvod.com", "v26-cachedbackup.douyinvod.com", "v26-hangbackup.douyinvod.com"}, limits, 1000*time.Millisecond)
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if elapsed > 250*time.Millisecond {
			t.Fatalf("cached dual-host redundancy did not bound hanging surplus backup at grace (~80ms): elapsed=%v", elapsed)
		}
		if !res["v26-cachedprimary.douyinvod.com"] || !res["v26-cachedbackup.douyinvod.com"] || res["v26-hangbackup.douyinvod.com"] || !meta.graceTrimmedHosts["v26-hangbackup.douyinvod.com"] || meta.timedOutHosts["v26-hangbackup.douyinvod.com"] {
			t.Fatalf("unexpected result/meta: res=%+v meta=%+v", res, meta)
		}
	})

	// 5. Once post-redundancy grace expires while sem is saturated, subsequent queued
	//    surplus backup hosts MUST fail closed deterministically without spawning lookups,
	//    even after wave-1 backups release sem slots.
	t.Run("expired_grace_skips_remaining_backups_deterministically", func(t *testing.T) {
		for iter := 0; iter < 5; iter++ {
			c, err := NewClient(testEndpoint, wireToken, fetch.New())
			if err != nil {
				t.Fatal(err)
			}
			c.WithClock(func() time.Time { return baseTime })
			c.hostLookupLimit = 1000 * time.Millisecond
			c.backupHostLookupLimit = 600 * time.Millisecond
			c.backupPostPrimaryGrace = 25 * time.Millisecond
			c.postReceiptBudgetLimit = 1500 * time.Millisecond

			var wave2Started atomic.Int32
			c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
				if strings.HasPrefix(host, "v26-wave2-") {
					wave2Started.Add(1)
				}
				<-ctx.Done()
				return nil, ctx.Err()
			})
			c.dnsCache.put("v26-cachedprimary.douyinvod.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, baseTime)
			c.dnsCache.put("v26-cachedbackup.douyinvod.com", []netip.Addr{netip.MustParseAddr("1.1.1.2")}, baseTime)

			hosts := []string{"v26-cachedprimary.douyinvod.com", "v26-cachedbackup.douyinvod.com"}
			limits := map[string]time.Duration{
				"v26-cachedprimary.douyinvod.com": 1000 * time.Millisecond,
				"v26-cachedbackup.douyinvod.com":  600 * time.Millisecond,
			}
			for i := 0; i < maxValidatorDNSConcurrency; i++ {
				h := fmt.Sprintf("v26-wave1-%02d.douyinvod.com", i)
				hosts = append(hosts, h)
				limits[h] = 600 * time.Millisecond
			}
			for i := 0; i < 10; i++ {
				h := fmt.Sprintf("v26-wave2-%02d.douyinvod.com", i)
				hosts = append(hosts, h)
				limits[h] = 600 * time.Millisecond
			}

			res, meta, err := c.checkPublicHostsWithHostLimitsAndTelemetry(context.Background(), hosts, limits, 1000*time.Millisecond)
			if err != nil {
				t.Fatalf("iter=%d unexpected error: %v", iter, err)
			}
			if !res["v26-cachedprimary.douyinvod.com"] || !res["v26-cachedbackup.douyinvod.com"] {
				t.Fatalf("iter=%d cached primary/backup missing from result", iter)
			}
			if got := wave2Started.Load(); got != 0 {
				t.Fatalf("iter=%d expected 0 wave-2 backup lookups after post-redundancy grace expiry, got %d", iter, got)
			}
			for i := 0; i < 10; i++ {
				h := fmt.Sprintf("v26-wave2-%02d.douyinvod.com", i)
				if res[h] || !meta.graceTrimmedHosts[h] || meta.timedOutHosts[h] {
					t.Fatalf("iter=%d wave-2 backup %s did not fail closed in graceTrimmedHosts without polluting timedOutHosts: res=%v graceTrimmed=%v timedOut=%v", iter, h, res[h], meta.graceTrimmedHosts[h], meta.timedOutHosts[h])
				}
			}
		}
	})

	// 6. Contrast check: a genuine per-host backup timeout (sole hanging backup
	//    hitting full backupLimit without grace trim) MUST still increment dns_host_timeouts.
	t.Run("genuine_sole_backup_timeout_still_increments_dns_host_timeouts", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithClock(func() time.Time { return baseTime })
		c.hostLookupLimit = 800 * time.Millisecond
		c.backupHostLookupLimit = 120 * time.Millisecond
		c.backupPostPrimaryGrace = 40 * time.Millisecond
		c.postReceiptBudgetLimit = 1000 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			if host == "v26-primary.douyinvod.com" {
				return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
			}
			<-ctx.Done()
			return nil, ctx.Err()
		})

		objKey := "/video/tos/cn/tos-cn-v-0015c001-alinc2/oTrueTimeout"
		primaryURL := "https://v26-primary.douyinvod.com/" + strings.Repeat("1", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
		deadBackupURL := "https://v26-deadbackup.douyinvod.com/" + strings.Repeat("2", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
		payload, _ := json.Marshal(WorkResponse{
			Protocol:   ProtocolV2,
			AwemeID:    interopAwemeID,
			Renditions: map[string][]string{objKey: {primaryURL, deadBackupURL}},
			Candidates: []Candidate{},
		})

		work, reason, meta, err := c.validateWorkResponseWithTelemetry(context.Background(), interopAwemeID, payload)
		if err != nil || reason != fallbackReasonNone || work == nil {
			t.Fatalf("validateWorkResponse failed: err=%v reason=%v", err, reason)
		}
		if len(work.Renditions[objKey]) != 1 || !meta.timedOut || !meta.timedOutHosts["v26-deadbackup.douyinvod.com"] {
			t.Fatalf("expected genuine per-host backup timeout recorded in timedOutHosts: renditions=%+v meta=%+v", work.Renditions[objKey], meta)
		}
		if meta.graceTrimmedHosts["v26-deadbackup.douyinvod.com"] {
			t.Fatalf("genuine timeout must not be classified as graceTrimmedHosts: %+v", meta.graceTrimmedHosts)
		}
		c.stats.recordDNSCacheStats(context.Background(), platDouyinIdx, meta)
		if snap := c.ShanghaiStatsSnapshot(); snap.Total.DNSHostTimeouts != 1 {
			t.Fatalf("expected genuine per-host timeout to increment dns_host_timeouts to 1, got %d", snap.Total.DNSHostTimeouts)
		}
	})
}

func TestR501RedundancyAwareBackupMirrorIntegrityAndCrossGroupIsolation(t *testing.T) {
	baseTime := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	expUnix := baseTime.Add(2 * time.Hour).Unix()

	// 1. R5-01 core counterexample (Douyin rendition):
	//    Primary resolves in 15ms (imagine HTTP later fails), sole backup resolves
	//    in 250ms (> 180ms grace, < 450ms backupLimit). Redundancy-aware grace MUST
	//    NOT cut off the sole backup so the failover mirror survives intact.
	t.Run("douyin_sole_slow_backup_250ms_preserved_for_failover", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithClock(func() time.Time { return baseTime })
		c.hostLookupLimit = 1000 * time.Millisecond
		c.backupHostLookupLimit = 450 * time.Millisecond
		c.backupPostPrimaryGrace = 180 * time.Millisecond
		c.postReceiptBudgetLimit = 1500 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			delay := 250 * time.Millisecond
			ip := netip.MustParseAddr("1.1.1.2")
			if host == "v26-primary.douyinvod.com" {
				delay = 15 * time.Millisecond
				ip = netip.MustParseAddr("1.1.1.1")
			}
			select {
			case <-time.After(delay):
				return []netip.Addr{ip}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		})

		objKey := "/video/tos/cn/tos-cn-v-0015c001-alinc2/oR501SoleBackup"
		primaryURL := "https://v26-primary.douyinvod.com/" + strings.Repeat("1", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
		backupURL := "https://v26-solebackup.douyinvod.com/" + strings.Repeat("2", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
		payload, _ := json.Marshal(WorkResponse{
			Protocol:   ProtocolV2,
			AwemeID:    interopAwemeID,
			Renditions: map[string][]string{objKey: {primaryURL, backupURL}},
			Candidates: []Candidate{},
		})

		work, reason, meta, err := c.validateWorkResponseWithTelemetry(context.Background(), interopAwemeID, payload)
		if err != nil || reason != fallbackReasonNone || work == nil {
			t.Fatalf("validateWorkResponse failed: err=%v reason=%v", err, reason)
		}
		kept := work.Renditions[objKey]
		if len(kept) != 2 || kept[0].(map[string]any)["url"] != primaryURL || kept[1].(map[string]any)["url"] != backupURL {
			t.Fatalf("R5-01 regression: sole 250ms backup mirror was lost! got=%+v timedOut=%+v", kept, meta.timedOutHosts)
		}
		if meta.timedOut {
			t.Fatalf("expected zero DNS timeouts when sole backup finished at 250ms < 450ms, got %+v", meta.timedOutHosts)
		}
	})

	// 2. R5-01 core counterexample (Bilibili DASH + segmented DURL):
	//    Each piece / track with [primary(15ms), soleBackup(250ms)] MUST retain
	//    both domestic mirrors so clients never drop to overseas CDN on primary HTTP failure.
	t.Run("bilibili_durl_and_dash_sole_slow_backup_250ms_preserved", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithBilibili(true)
		c.WithClock(func() time.Time { return baseTime })
		c.bilibiliHostLookupLimit = 1000 * time.Millisecond
		c.backupHostLookupLimit = 450 * time.Millisecond
		c.backupPostPrimaryGrace = 180 * time.Millisecond
		c.bilibiliPostReceiptBudgetLimit = 1300 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			delay := 250 * time.Millisecond
			ip := netip.MustParseAddr("1.1.1.2")
			if strings.Contains(host, "primary") {
				delay = 15 * time.Millisecond
				ip = netip.MustParseAddr("1.1.1.1")
			}
			select {
			case <-time.After(delay):
				return []netip.Addr{ip}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		})

		const bvid = "BV1uv411q7Mv"
		const cid int64 = 1002
		pDurl1 := fmt.Sprintf("https://upos-sz-primary1.bilivideo.com/upgcxcode/12/34/1002/1002-1-80.mp4?deadline=%d", expUnix)
		bDurl1 := fmt.Sprintf("https://upos-sz-backup1.bilivideo.com/upgcxcode/12/34/1002/1002-1-80.mp4?deadline=%d", expUnix)
		pDurl2 := fmt.Sprintf("https://upos-sz-primary2.bilivideo.com/upgcxcode/12/34/1002/1002-2-80.mp4?deadline=%d", expUnix)
		bDurl2 := fmt.Sprintf("https://upos-sz-backup2.bilivideo.com/upgcxcode/12/34/1002/1002-2-80.mp4?deadline=%d", expUnix)
		pVid := fmt.Sprintf("https://upos-sz-primaryv.bilivideo.com/upgcxcode/12/34/1002/1002-1-30080.m4s?deadline=%d", expUnix)
		bVid := fmt.Sprintf("https://upos-sz-backupv.bilivideo.com/upgcxcode/12/34/1002/1002-1-30080.m4s?deadline=%d", expUnix)
		pAud := fmt.Sprintf("https://upos-sz-primarya.bilivideo.com/upgcxcode/12/34/1002/1002-1-30280.m4s?deadline=%d", expUnix)
		bAud := fmt.Sprintf("https://upos-sz-backupa.bilivideo.com/upgcxcode/12/34/1002/1002-1-30280.m4s?deadline=%d", expUnix)

		payload, _ := json.Marshal(bilibili.ShanghaiPlay{
			BVID:        bvid,
			CID:         cid,
			DURLQuality: 80,
			DURLPieces: []bilibili.ShanghaiDURLPiece{
				{URLs: []string{pDurl1, bDurl1}},
				{URLs: []string{pDurl2, bDurl2}},
			},
			DashVideo: []bilibili.ShanghaiDashTrack{{ID: 80, CodecID: 7, Codecs: "avc1.640028", URLs: []string{pVid, bVid}}},
			DashAudio: []bilibili.ShanghaiDashTrack{{ID: 30280, URLs: []string{pAud, bAud}}},
		})

		play, reason, meta, err := c.validateBilibiliResponseWithTelemetry(context.Background(), bvid, cid, payload)
		if err != nil || reason != fallbackReasonNone || play == nil {
			t.Fatalf("validateBilibiliResponse failed: err=%v reason=%v", err, reason)
		}
		if len(play.DURLPieces) != 2 || len(play.DURLPieces[0].URLs) != 2 || len(play.DURLPieces[1].URLs) != 2 {
			t.Fatalf("expected all segmented DURL pieces to preserve 2 domestic mirrors, got %+v (timedOut=%+v)", play.DURLPieces, meta.timedOutHosts)
		}
		if len(play.DashVideo) != 1 || len(play.DashVideo[0].URLs) != 2 || len(play.DashAudio) != 1 || len(play.DashAudio[0].URLs) != 2 {
			t.Fatalf("expected DASH video/audio tracks to preserve 2 domestic mirrors, got vid=%+v aud=%+v", play.DashVideo, play.DashAudio)
		}
	})

	// 3. Cross-group isolation:
	//    Piece 1 succeeds quickly (primary 15ms + backup 25ms), while Piece 2's
	//    primary fails DNS (20ms NXDOMAIN) and its sole surviving backup takes 250ms.
	//    Piece 1's completion MUST NOT trigger early grace that kills Piece 2's recovery
	//    mirror (which would otherwise drop the entire segmented DURL list!).
	t.Run("cross_group_failed_primary_not_killed_by_sibling_group_success", func(t *testing.T) {
		c, err := NewClient(testEndpoint, wireToken, fetch.New())
		if err != nil {
			t.Fatal(err)
		}
		c.WithBilibili(true)
		c.WithClock(func() time.Time { return baseTime })
		c.bilibiliHostLookupLimit = 1000 * time.Millisecond
		c.backupHostLookupLimit = 450 * time.Millisecond
		c.backupPostPrimaryGrace = 60 * time.Millisecond
		c.bilibiliPostReceiptBudgetLimit = 1300 * time.Millisecond
		c.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "upos-sz-p1ok.bilivideo.com":
				time.Sleep(15 * time.Millisecond)
				return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
			case "upos-sz-b1ok.bilivideo.com":
				time.Sleep(25 * time.Millisecond)
				return []netip.Addr{netip.MustParseAddr("1.1.1.2")}, nil
			case "upos-sz-p2dead.bilivideo.com":
				time.Sleep(20 * time.Millisecond)
				return nil, errors.New("nxdomain")
			case "upos-sz-b2rescue.bilivideo.com":
				select {
				case <-time.After(220 * time.Millisecond):
					return []netip.Addr{netip.MustParseAddr("1.1.1.3")}, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			default:
				return nil, errors.New("unexpected host")
			}
		})

		const bvid = "BV1uv411q7Mv"
		const cid int64 = 1003
		p1 := fmt.Sprintf("https://upos-sz-p1ok.bilivideo.com/upgcxcode/12/34/1003/1003-1-80.mp4?deadline=%d", expUnix)
		b1 := fmt.Sprintf("https://upos-sz-b1ok.bilivideo.com/upgcxcode/12/34/1003/1003-1-80.mp4?deadline=%d", expUnix)
		p2 := fmt.Sprintf("https://upos-sz-p2dead.bilivideo.com/upgcxcode/12/34/1003/1003-2-80.mp4?deadline=%d", expUnix)
		b2 := fmt.Sprintf("https://upos-sz-b2rescue.bilivideo.com/upgcxcode/12/34/1003/1003-2-80.mp4?deadline=%d", expUnix)

		payload, _ := json.Marshal(bilibili.ShanghaiPlay{
			BVID:        bvid,
			CID:         cid,
			DURLQuality: 80,
			DURLPieces: []bilibili.ShanghaiDURLPiece{
				{URLs: []string{p1, b1}},
				{URLs: []string{p2, b2}},
			},
		})

		play, reason, _, err := c.validateBilibiliResponseWithTelemetry(context.Background(), bvid, cid, payload)
		if err != nil || reason != fallbackReasonNone || play == nil {
			t.Fatalf("validateBilibiliResponse failed: err=%v reason=%v", err, reason)
		}
		if len(play.DURLPieces) != 2 {
			t.Fatalf("sibling success prematurely killed piece 2 rescue backup, collapsing entire DURL: %+v", play.DURLPieces)
		}
		if len(play.DURLPieces[1].URLs) != 1 || play.DURLPieces[1].URLs[0] != b2 {
			t.Fatalf("expected piece 2 to recover via %s, got %+v", b2, play.DURLPieces[1].URLs)
		}
	})
}

// TestValidatorDNSCacheSWRAndFailClosedEviction proves Wave 1A:
//  1. Within 10m fresh window, receipt validation returns in 0 DNS lookups.
//  2. Within 10m..30m stale window, receipt validation returns immediately without
//     blocking on slow overseas DNS while refreshing asynchronously in background.
//  3. If the background refresh returns a private IP, the cache evicts fail-closed
//     so the next receipt rejects the poisoned host synchronously.
//  4. Past 30m hard expiry, validation requires synchronous DNS lookup.
func TestValidatorDNSCacheSWRAndFailClosedEviction(t *testing.T) {
	var nowMu sync.Mutex
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		now = now.Add(d)
		nowMu.Unlock()
	}

	c, err := NewClient(testEndpoint, wireToken, fetch.New())
	if err != nil {
		t.Fatal(err)
	}
	c.WithClock(clock)

	var lookups atomic.Int32
	var returnPrivate atomic.Bool
	var slowDelay atomic.Int64 // nanoseconds
	refreshDone := make(chan struct{}, 8)
	c.WithLookupNetIP(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		lookups.Add(1)
		if d := time.Duration(slowDelay.Load()); d > 0 {
			select {
			case <-time.After(d):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		defer func() {
			select {
			case refreshDone <- struct{}{}:
			default:
			}
		}()
		if returnPrivate.Load() {
			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		}
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	})

	host := "v3-cold-swr.douyinvod.com"

	// 1. Cold lookup populates cache.
	if res, _, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{host}); err != nil || !res[host] {
		t.Fatalf("cold check failed: res=%v err=%v", res, err)
	}
	if lookups.Load() != 1 {
		t.Fatalf("lookups after cold = %d, want 1", lookups.Load())
	}
	<-refreshDone

	// 2. Fresh hit at +9m: zero DNS calls.
	advance(9 * time.Minute)
	if res, _, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{host}); err != nil || !res[host] {
		t.Fatalf("fresh check failed: res=%v err=%v", res, err)
	}
	if lookups.Load() != 1 {
		t.Fatalf("lookups after +9m fresh = %d, want 1", lookups.Load())
	}

	// 3. Stale hit at +15m with slow 220ms DNS returning private IP:
	//    Current request returns immediately (< 120ms), background SWR evicts poisoned host.
	advance(6 * time.Minute) // total +15m
	slowDelay.Store(int64(220 * time.Millisecond))
	returnPrivate.Store(true)
	start := time.Now()
	if res, _, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{host}); err != nil || !res[host] {
		t.Fatalf("stale SWR check failed: res=%v err=%v", res, err)
	}
	if elapsed := time.Since(start); elapsed > 120*time.Millisecond {
		t.Fatalf("stale SWR check blocked on overseas DNS: elapsed=%v, want < 120ms", elapsed)
	}
	// Wait for background SWR refresh to finish and evict.
	select {
	case <-refreshDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async SWR refresh")
	}
	for c.dnsCache.inflightDone(host) != nil {
		time.Sleep(2 * time.Millisecond)
	}

	// 4. Subsequent receipt MUST fail closed: dnsOK[host]==false and nonPublicRejects==1.
	slowDelay.Store(0)
	res, meta, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{host})
	if err != nil || res[host] || meta.nonPublicRejects != 1 {
		t.Fatalf("expected fail-closed non-public rejection after SWR eviction: res=%v meta=%+v err=%v", res, meta, err)
	}
	<-refreshDone

	// 5. Re-populate with public IP, then advance +31m past hard cap -> synchronous lookup required.
	returnPrivate.Store(false)
	if res, _, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{host}); err != nil || !res[host] {
		t.Fatalf("re-populate failed: res=%v err=%v", res, err)
	}
	<-refreshDone
	beforeHardExp := lookups.Load()
	advance(31 * time.Minute)
	if res, _, err := c.checkPublicHostsWithTelemetry(context.Background(), []string{host}); err != nil || !res[host] {
		t.Fatalf("post-hard-expiry check failed: res=%v err=%v", res, err)
	}
	if lookups.Load() != beforeHardExp+1 {
		t.Fatalf("expected synchronous lookup past 30m hard cap: before=%d after=%d", beforeHardExp, lookups.Load())
	}
}
