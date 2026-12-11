package netguard

import (
	"context"
	"errors"
	"net/netip"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPublicIPAndProxyTargetHostBoundaries(t *testing.T) {
	publicCases := []string{
		"1.1.1.1",
		"8.8.8.8",
		"93.184.216.34",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
	}
	for _, s := range publicCases {
		ip := netip.MustParseAddr(s)
		if !PublicIP(ip) {
			t.Errorf("PublicIP(%s) = false, want true", s)
		}
	}

	blockedCases := []string{
		"0.0.0.0",
		"10.0.0.1",
		"100.64.0.1",
		"127.0.0.1",
		"169.254.169.254",
		"172.16.0.1",
		"192.0.0.1",
		"192.0.2.1",
		"192.168.1.1",
		"192.88.99.1",
		"198.18.0.1",
		"198.51.100.1",
		"203.0.113.1",
		"224.0.0.1",
		"255.255.255.255",
		"::1",
		"::",
		"fe80::1",
		"fc00::1",
		"2001:db8::1",
		"2002::1",
		"3fff::1",
		"::ffff:93.184.216.34", // 4-in-6 must be rejected
		"fe80::1%en0",          // zoned IPv6 must be rejected
	}
	for _, s := range blockedCases {
		ip := netip.MustParseAddr(s)
		if PublicIP(ip) {
			t.Errorf("PublicIP(%s) = true, want false", s)
		}
	}
	if PublicIP(netip.Addr{}) {
		t.Error("PublicIP(zero) = true, want false")
	}

	ordered := OrderIPv4First([]netip.Addr{
		netip.MustParseAddr("2606:4700:4700::1111"),
		netip.MustParseAddr("8.8.8.8"),
		netip.MustParseAddr("2001:4860:4860::8888"),
		netip.MustParseAddr("1.1.1.1"),
	})
	if len(ordered) != 4 || ordered[0].String() != "8.8.8.8" || ordered[1].String() != "1.1.1.1" ||
		ordered[2].String() != "2606:4700:4700::1111" || ordered[3].String() != "2001:4860:4860::8888" {
		t.Fatalf("OrderIPv4First unexpected order: %v", ordered)
	}

	if !IsAllowedProxyTargetHost("www.tiktok.com") || !IsAllowedProxyTargetHost("WWW.TIKTOK.COM.") {
		t.Error("expected public FQDN to be allowed")
	}
	for _, bad := range []string{
		"", "localhost", "a.localhost", "service.local", "meta.internal",
		"printer.lan", "router.home", "x.arpa", "a.localdomain", "intranet.corp",
		"singlelabel", "127.0.0.1", "93.184.216.34", "2606:4700:4700::1111",
	} {
		if IsAllowedProxyTargetHost(bad) {
			t.Errorf("IsAllowedProxyTargetHost(%q) = true, want false", bad)
		}
	}
}

func TestPublicDNSCacheIsolationAcrossTrustDomains(t *testing.T) {
	base := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	domainA := NewPublicDNSCache(30*time.Second, 2).WithClock(func() time.Time { return base })
	domainB := NewPublicDNSCache(30*time.Second, 2).WithClock(func() time.Time { return base })

	ipA := netip.MustParseAddr("1.1.1.1")
	ipB := netip.MustParseAddr("8.8.8.8")
	domainA.Put("shared.example.com", []netip.Addr{ipA}, base)
	domainB.Put("shared.example.com", []netip.Addr{ipB}, base)

	// Evicting / clearing / filling domainA must have zero effect on domainB.
	domainA.Put("evict1.example.com", []netip.Addr{ipA}, base)
	domainA.Put("evict2.example.com", []netip.Addr{ipA}, base)
	if domainA.Has("shared.example.com") {
		t.Fatal("domainA should have evicted shared.example.com at capacity 2")
	}
	gotB, okB := domainB.Get("shared.example.com", base)
	if !okB || len(gotB) != 1 || gotB[0] != ipB {
		t.Fatalf("domainB affected by domainA eviction: ok=%v got=%v", okB, gotB)
	}
	domainA.Clear()
	domainA.SetTTL(0)
	gotB2, okB2 := domainB.Get("shared.example.com", base)
	if !okB2 || len(gotB2) != 1 || gotB2[0] != ipB {
		t.Fatalf("domainB affected by domainA clear/disable: ok=%v got=%v", okB2, gotB2)
	}
}

func TestPublicDNSCacheTamperedEntryFailClosedAndAntiClobber(t *testing.T) {
	base := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	c := NewPublicDNSCache(30*time.Second, 16).WithClock(func() time.Time { return base })

	// 1. Tampered in-memory non-public IP is rejected fail-closed and evicted.
	c.Put("tamper.example.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, base)
	c.mu.Lock()
	c.entries["tamper.example.com"].Value.(*dnsCacheEntry).ips = []netip.Addr{netip.MustParseAddr("127.0.0.1")}
	c.mu.Unlock()
	if _, err := c.LookupPublicIPs(context.Background(), "tamper.example.com", func(context.Context, string, string) ([]netip.Addr, error) {
		t.Fatal("tampered cache entry should fail closed before calling lookup")
		return nil, nil
	}); !errors.Is(err, ErrNonPublicIP) {
		t.Fatalf("tampered entry returned %v, want ErrNonPublicIP", err)
	}
	if c.Has("tamper.example.com") {
		t.Fatal("tampered entry was not evicted")
	}

	// 2. Stale canceled flight never clobbers a newer authoritative flight.
	f1Entered := make(chan struct{})
	releaseF1 := make(chan struct{})
	var calls atomic.Int32
	lookup := func(_ context.Context, _, _ string) ([]netip.Addr, error) {
		if calls.Add(1) == 1 {
			close(f1Entered)
			<-releaseF1
			return []netip.Addr{netip.MustParseAddr("10.0.0.1")}, nil
		}
		return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
	}
	ctx1, cancel1 := context.WithCancel(context.Background())
	err1 := make(chan error, 1)
	go func() {
		_, e := c.LookupPublicIPs(ctx1, "race.example.com", lookup)
		err1 <- e
	}()
	<-f1Entered
	done1 := c.InflightDone("race.example.com")
	if done1 == nil {
		t.Fatal("expected active inflight done channel")
	}
	cancel1()
	if e := <-err1; !errors.Is(e, context.Canceled) {
		t.Fatalf("caller 1 err = %v, want context.Canceled", e)
	}
	ips2, err2 := c.LookupPublicIPs(context.Background(), "race.example.com", lookup)
	if err2 != nil || len(ips2) != 1 || ips2[0] != netip.MustParseAddr("8.8.8.8") {
		t.Fatalf("caller 2 failed: ips=%v err=%v", ips2, err2)
	}
	close(releaseF1)
	<-done1

	// Cache still holds 8.8.8.8 (no re-lookup).
	ips3, err3 := c.LookupPublicIPs(context.Background(), "race.example.com", lookup)
	if err3 != nil || len(ips3) != 1 || ips3[0] != netip.MustParseAddr("8.8.8.8") || calls.Load() != 2 {
		t.Fatalf("stale flight clobbered cache: ips=%v err=%v calls=%d", ips3, err3, calls.Load())
	}

	// 3. Abnormal goroutine exit (runtime.Goexit) does not wedge singleflight.
	var goexitCalls atomic.Int32
	goexitLookup := func(_ context.Context, _, _ string) ([]netip.Addr, error) {
		if goexitCalls.Add(1) == 1 {
			runtime.Goexit()
		}
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	}
	if _, err := c.LookupPublicIPs(context.Background(), "goexit.example.com", goexitLookup); !errors.Is(err, ErrLookupAborted) {
		t.Fatalf("goexit lookup err = %v, want ErrLookupAborted", err)
	}
	if ips, err := c.LookupPublicIPs(context.Background(), "goexit.example.com", goexitLookup); err != nil || len(ips) != 1 {
		t.Fatalf("post-goexit lookup wedged: ips=%v err=%v", ips, err)
	}
}

func TestPublicDNSCacheLookupWithTimeoutIsolation(t *testing.T) {
	c := NewPublicDNSCache(30*time.Second, 16)
	release := make(chan struct{})
	var calls atomic.Int32
	lookup := func(_ context.Context, _, _ string) ([]netip.Addr, error) {
		calls.Add(1)
		<-release
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	}

	var wg sync.WaitGroup
	wg.Add(1)
	var primaryIPs []netip.Addr
	var primaryErr error
	go func() {
		defer wg.Done()
		primaryIPs, primaryErr, _ = c.LookupWithTimeout(context.Background(), "slow.example.com", lookup, 500*time.Millisecond, 500*time.Millisecond, true)
	}()

	// Wait briefly until flight starts, then launch a tighter backup caller (30ms).
	for c.InflightDone("slow.example.com") == nil {
		time.Sleep(2 * time.Millisecond)
	}
	_, backupErr, backupTimedOut := c.LookupWithTimeout(context.Background(), "slow.example.com", lookup, 30*time.Millisecond, 500*time.Millisecond, true)
	if !errors.Is(backupErr, context.DeadlineExceeded) || !backupTimedOut {
		t.Fatalf("backup caller expected timeout, got err=%v timedOut=%v", backupErr, backupTimedOut)
	}
	// Release after backup timed out — primary caller MUST still succeed on the shared flight.
	close(release)
	wg.Wait()
	if primaryErr != nil || len(primaryIPs) != 1 || calls.Load() != 1 {
		t.Fatalf("primary caller failed after backup timeout: ips=%v err=%v calls=%d", primaryIPs, primaryErr, calls.Load())
	}
}

func TestPublicDNSCacheStaleWhileRevalidateAndFailClosedEviction(t *testing.T) {
	var nowMu sync.Mutex
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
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

	// Default cache (server-side dialer trust domain) keeps staleTTL = 0 (strict hard expiry).
	strictCache := NewPublicDNSCache(DefaultDNSCacheTTL, 8).WithClock(clock)
	strictCache.Put("dialer.example.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, clock())
	advance(DefaultDNSCacheTTL + time.Second)
	if ips, fresh, stale := strictCache.GetWithStale("dialer.example.com", clock()); fresh || stale || len(ips) != 0 {
		t.Fatalf("default cache must not serve stale entries: ips=%v fresh=%v stale=%v", ips, fresh, stale)
	}

	// Opt-in SWR cache: 10m fresh + 20m stale (30m hard cap).
	swr := NewPublicDNSCache(10*time.Minute, 16).
		WithStaleWhileRevalidate(20 * time.Minute).
		WithClock(clock)
	swr.Put("cdn.example.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, clock())

	// 1. Fresh hit at +5m.
	advance(5 * time.Minute)
	if ips, ok, stale := swr.GetWithStale("cdn.example.com", clock()); !ok || stale || len(ips) != 1 || ips[0] != netip.MustParseAddr("1.1.1.1") {
		t.Fatalf("expected fresh hit at +5m: ips=%v ok=%v stale=%v", ips, ok, stale)
	}

	// 2. Stale hit at +12m -> async refresh updates entry with new public IP & fresh TTL.
	advance(7 * time.Minute)
	if ips, ok, stale := swr.GetWithStale("cdn.example.com", clock()); !ok || !stale || len(ips) != 1 {
		t.Fatalf("expected stale hit at +12m: ips=%v ok=%v stale=%v", ips, ok, stale)
	}
	refreshed := make(chan struct{})
	swr.RefreshAsync("cdn.example.com", func(_ context.Context, _, _ string) ([]netip.Addr, error) {
		defer close(refreshed)
		return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
	}, 2*time.Second)
	<-refreshed
	// Wait for flight cleanup so entry write is visible.
	for swr.InflightDone("cdn.example.com") != nil {
		time.Sleep(1 * time.Millisecond)
	}
	if ips, ok, stale := swr.GetWithStale("cdn.example.com", clock()); !ok || stale || len(ips) != 1 || ips[0] != netip.MustParseAddr("8.8.8.8") {
		t.Fatalf("expected refreshed fresh hit after SWR: ips=%v ok=%v stale=%v", ips, ok, stale)
	}

	// 3. Stale hit at +15m from refresh -> async refresh sees private IP -> immediate fail-closed eviction!
	advance(15 * time.Minute)
	if _, ok, stale := swr.GetWithStale("cdn.example.com", clock()); !ok || !stale {
		t.Fatalf("expected stale hit before poison test: ok=%v stale=%v", ok, stale)
	}
	poisonDone := make(chan struct{})
	swr.RefreshAsync("cdn.example.com", func(_ context.Context, _, _ string) ([]netip.Addr, error) {
		defer close(poisonDone)
		return []netip.Addr{netip.MustParseAddr("10.0.0.1")}, nil
	}, 2*time.Second)
	<-poisonDone
	for swr.InflightDone("cdn.example.com") != nil {
		time.Sleep(1 * time.Millisecond)
	}
	if swr.Has("cdn.example.com") {
		t.Fatal("stale entry was NOT evicted after async refresh returned non-public IP")
	}

	// 4. Hard expiry beyond ttl + staleTTL (30m) returns miss and evicts.
	swr.Put("hard-exp.example.com", []netip.Addr{netip.MustParseAddr("1.1.1.1")}, clock())
	advance(31 * time.Minute)
	if ips, fresh, stale := swr.GetWithStale("hard-exp.example.com", clock()); fresh || stale || len(ips) != 0 {
		t.Fatalf("expected hard expiry at +31m: ips=%v fresh=%v stale=%v", ips, fresh, stale)
	}
	if swr.Has("hard-exp.example.com") {
		t.Fatal("hard-expired entry was not evicted")
	}
}
