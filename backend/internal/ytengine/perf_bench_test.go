package ytengine

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"
)

type slowCountingResolver struct {
	delay time.Duration
	calls atomic.Int64
}

type gateFuncResolver func(ctx context.Context, network, host string) ([]netip.Addr, error)

func (f gateFuncResolver) LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error) {
	return f(ctx, network, host)
}

func (r *slowCountingResolver) LookupNetIP(ctx context.Context, _ string, _ string) ([]netip.Addr, error) {
	r.calls.Add(1)
	if r.delay > 0 {
		select {
		case <-time.After(r.delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
}

func TestSizeProbeCandidateEfficiencyAndGateDNSCache(t *testing.T) {
	// 1. 24 progressive MP4 formats across 4 resolutions (lowest res first, 6 bitrate dupes each)
	formats := make([]Format, 0, 24)
	heights := []int64{360, 480, 720, 1080}
	for _, h := range heights {
		for br := int64(1); br <= 6; br++ {
			w := h * 16 / 9
			hv := h
			tbr := float64(h*br) / 2
			formats = append(formats, Format{
				FormatID: fmt.Sprintf("mp4-%dp-%d", h, br),
				Protocol: "https",
				Ext:      "mp4",
				VCodec:   "avc1.640028",
				ACodec:   "mp4a.40.2",
				Width:    &w,
				Height:   &hv,
				TBR:      &tbr,
				URL:      fmt.Sprintf("https://cdn.example.com/vid_%dp_%d.mp4", h, br),
			})
		}
	}
	info := &Info{ID: "perf-1", Formats: formats}
	var probed atomic.Int64
	prober := func(_ context.Context, _ string) (int64, bool) {
		probed.Add(1)
		return 10_000_000, true
	}
	PopulateMissingMP4Sizes(context.Background(), info, prober, AdaptOptions{
		PlatformID:      "vimeo",
		ContentID:       "perf-1",
		AllowedMediaURL: func(string) bool { return true },
	})
	top1080HasSize := false
	for _, f := range info.Formats {
		if f.FormatID == "mp4-1080p-6" && f.Filesize != nil && *f.Filesize == 10_000_000 {
			top1080HasSize = true
		}
	}
	t.Logf("sizeprobe_24_formats_4_resolutions: probed=%d top1080HasSize=%v", probed.Load(), top1080HasSize)
	if probed.Load() != 4 {
		t.Fatalf("expected post-dedup size probe count=4, got %d", probed.Load())
	}
	if !top1080HasSize {
		t.Fatal("expected highest-resolution 1080p format to receive probed size_bytes")
	}

	// 2. Gate DNS repeated lookups for same host across verifyPublicTargetHost + session hops
	pool, err := newGatePortPool([]int{19881})
	if err != nil {
		t.Fatalf("newGatePortPool: %v", err)
	}
	defer func() { _ = pool.Close() }()
	res := &slowCountingResolver{delay: 15 * time.Millisecond}
	eng := &Engine{
		gatePorts:           pool,
		resolver:            res,
		allowedOutboundHost: func(string) bool { return true },
	}
	t0 := time.Now()
	for i := 0; i < 10; i++ {
		if errObj := eng.verifyPublicTargetHost(context.Background(), "https://vimeo.com/123456"); errObj != nil {
			t.Fatalf("verifyPublicTargetHost failed: %+v", errObj)
		}
	}
	elapsed := time.Since(t0)
	t.Logf("gate_10_repeated_dns_lookups: calls=%d elapsed=%dms", res.calls.Load(), elapsed.Milliseconds())
	if res.calls.Load() != 1 {
		t.Fatalf("expected gate DNS cache to collapse 10 lookups to 1, got %d", res.calls.Load())
	}
	// Verify allowlist still enforced before cache hit (fail-closed across compartments!)
	restrictedEng := &Engine{
		gatePorts:           pool,
		resolver:            res,
		allowedOutboundHost: func(host string) bool { return host == "only-other.example" },
	}
	if errObj := restrictedEng.verifyPublicTargetHost(context.Background(), "https://vimeo.com/123456"); errObj == nil || errObj.Code != CodeUpstreamBlocked {
		t.Fatalf("expected restricted compartment to block cached host, got %+v", errObj)
	}
	// Verify cache invalidation forces fresh lookup
	pool.sharedDNSCache().invalidate("vimeo.com")
	if errObj := eng.verifyPublicTargetHost(context.Background(), "https://vimeo.com/123456"); errObj != nil {
		t.Fatalf("verifyPublicTargetHost after invalidate failed: %+v", errObj)
	}
	if res.calls.Load() != 2 {
		t.Fatalf("expected invalidated host to re-resolve (calls=2), got %d", res.calls.Load())
	}

	// Verify singleflight leader cancellation does NOT fail an innocent concurrent waiter
	started := make(chan struct{})
	unblock := make(chan struct{})
	var sfCalls atomic.Int64
	gateCache := newGateDNSCache()
	sfResolver := gateFuncResolver(func(ctx context.Context, _ string, _ string) ([]netip.Addr, error) {
		if sfCalls.Add(1) == 1 {
			close(started)
			<-unblock
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return []netip.Addr{netip.MustParseAddr("142.250.190.78")}, nil
	})
	ctxA, cancelA := context.WithCancel(context.Background())
	errA := make(chan error, 1)
	go func() {
		_, err := gateCache.lookupPublicIPs(ctxA, "sf-leader-cancel.example", sfResolver)
		errA <- err
	}()
	<-started
	resB := make(chan error, 1)
	go func() {
		ips, err := gateCache.lookupPublicIPs(context.Background(), "sf-leader-cancel.example", sfResolver)
		if err == nil && len(ips) != 1 {
			err = context.DeadlineExceeded
		}
		resB <- err
	}()
	// Wait briefly until waiter B joins inflight
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if gateCache.cache.InflightWaiters("sf-leader-cancel.example") >= 2 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancelA()
	if err := <-errA; err != context.Canceled {
		t.Fatalf("leader A expected context.Canceled, got %v", err)
	}
	close(unblock)
	if err := <-resB; err != nil {
		t.Fatalf("waiter B must succeed despite leader A cancellation, got %v", err)
	}
}

func TestGateDNSCacheCanceledStaleLookupDoesNotClobberFreshCache(t *testing.T) {
	stalePublic := netip.MustParseAddr("1.1.1.1")
	freshPublic := netip.MustParseAddr("8.8.8.8")
	for _, tc := range []struct {
		name   string
		aIPs   []netip.Addr
		aErr   error
		target string
	}{
		{
			name:   "stale_public_ip",
			aIPs:   []netip.Addr{stalePublic},
			target: "gate-stale-public.example",
		},
		{
			name:   "stale_error",
			aErr:   errors.New("late resolver failure"),
			target: "gate-stale-error.example",
		},
		{
			name:   "stale_nonpublic_ip",
			aIPs:   []netip.Addr{netip.MustParseAddr("127.0.0.1")},
			target: "gate-stale-nonpublic.example",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			aEntered := make(chan struct{})
			releaseA := make(chan struct{})
			aDone := make(chan struct{})
			var calls atomic.Int64
			gateCache := newGateDNSCache()
			res := gateFuncResolver(func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				n := calls.Add(1)
				if n == 1 {
					close(aEntered)
					// Ignore ctx.Done() to emulate an uninterruptible OS lookup finishing late.
					<-releaseA
					defer close(aDone)
					return tc.aIPs, tc.aErr
				}
				return []netip.Addr{freshPublic}, nil
			})

			ctxA, cancelA := context.WithCancel(context.Background())
			errA := make(chan error, 1)
			go func() {
				_, err := gateCache.lookupPublicIPs(ctxA, tc.target, res)
				errA <- err
			}()
			<-aEntered
			callADone := gateCache.cache.InflightDone(tc.target)
			if callADone == nil {
				t.Fatal("expected active inflight call for caller A")
			}
			cancelA()
			if err := <-errA; err != context.Canceled {
				t.Fatalf("caller A expected context.Canceled, got %v", err)
			}

			// Waiter B starts fresh lookup and populates cache with freshPublic.
			ipsB, err := gateCache.lookupPublicIPs(context.Background(), tc.target, res)
			if err != nil || len(ipsB) != 1 || ipsB[0] != freshPublic {
				t.Fatalf("caller B expected %s, got ips=%v err=%v", freshPublic, ipsB, err)
			}

			// Release slow A and deterministically wait for A's defer to close callA.done.
			close(releaseA)
			<-aDone
			<-callADone

			ipsC, err := gateCache.lookupPublicIPs(context.Background(), tc.target, res)
			if err != nil || len(ipsC) != 1 || ipsC[0] != freshPublic {
				t.Fatalf("gate cache was corrupted/evicted by stale lookup A: ips=%v err=%v", ipsC, err)
			}
			if calls.Load() != 2 {
				t.Fatalf("expected cache hit (calls=2) without re-resolution, got %d", calls.Load())
			}
		})
	}
}

func TestSizeProbeTailWaitTightlyCappedAndSingleWaveParallel(t *testing.T) {
	if sizeProbeTotalTimeout != 350*time.Millisecond {
		t.Fatalf("sizeProbeTotalTimeout = %v, want 350ms", sizeProbeTotalTimeout)
	}
	if sizeProbeConcurrency != 6 || maxProbedURLs != 8 {
		t.Fatalf("unexpected sizeProbe bounds: concurrency=%d maxProbedURLs=%d", sizeProbeConcurrency, maxProbedURLs)
	}
	// 5 hanging CDNs + 1 fast CDN all run in the same first wave (concurrency=6):
	// fast CDN populates exact size while hanging CDNs abort promptly at 350ms
	// (instead of stalling cold parse tail by 1500ms).
	urls := []string{
		"https://cdn.example.com/slow1.mp4",
		"https://cdn.example.com/slow2.mp4",
		"https://cdn.example.com/slow3.mp4",
		"https://cdn.example.com/slow4.mp4",
		"https://cdn.example.com/slow5.mp4",
		"https://cdn.example.com/fast6.mp4",
	}
	start := time.Now()
	got := ProbeURLSizes(context.Background(), urls, func(ctx context.Context, rawURL string) (int64, bool) {
		if rawURL == "https://cdn.example.com/fast6.mp4" {
			return 42_000_000, true
		}
		<-ctx.Done()
		return 0, false
	})
	elapsed := time.Since(start)
	if got["https://cdn.example.com/fast6.mp4"] != 42_000_000 || len(got) != 1 {
		t.Fatalf("expected fast 6th URL in first wave to populate size, got %+v", got)
	}
	if elapsed < 300*time.Millisecond || elapsed > 700*time.Millisecond {
		t.Fatalf("size probe tail wait elapsed=%v, want bounded near 350ms (well below legacy 1500ms)", elapsed)
	}
}
