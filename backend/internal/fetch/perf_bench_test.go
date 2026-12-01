package fetch

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestFetchRedirectKeepAliveAndDNSSingleflightPerf(t *testing.T) {
	t.Run("http1_redirect_keepalive_reuse", func(t *testing.T) {
		redirectPayload := make([]byte, 2048)
		for i := range redirectPayload {
			redirectPayload[i] = 'a'
		}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/start" {
				w.Header().Set("Location", "http://api.example.test/final")
				w.Header().Set("Content-Length", "2048")
				w.WriteHeader(http.StatusFound)
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				_, _ = w.Write(redirectPayload)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
		}))
		defer server.Close()

		var dials atomic.Int64
		c := NewWithResolver(resolverFunc(func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		})).WithDNSCache(30 * time.Second)
		c.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
			dials.Add(1)
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, network, server.Listener.Addr().String())
		}
		defer c.CloseIdleConnections()

		policy := Policy{
			Purpose:         "perf-redirect-keepalive",
			AllowedURL:      AllowHosts("api.example.test"),
			Timeout:         5 * time.Second,
			MaxBytes:        1024,
			FollowRedirects: true,
			MaxRedirects:    3,
		}
		for i := 0; i < 20; i++ {
			resp, err := c.Do(context.Background(), Request{URL: "http://api.example.test/start", Policy: policy})
			if err != nil || string(resp.Body) != "ok" {
				t.Fatalf("iter %d failed: resp=%+v err=%v", i, resp, err)
			}
		}
		t.Logf("METRIC fetch_redirect_keepalive_dials=%d (20x 302->200 requests)", dials.Load())
	})

	t.Run("dns_cold_miss_singleflight", func(t *testing.T) {
		var lookups atomic.Int64
		c := NewWithResolver(resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			lookups.Add(1)
			select {
			case <-time.After(20 * time.Millisecond):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		})).WithDNSCache(30 * time.Second)
		c.transport = func(_ *http.Request, ips []netip.Addr, _ Policy) (*http.Response, error) {
			return reply(http.StatusOK, nil, ips[0].String()), nil
		}

		policy := Policy{
			Purpose:    "perf-dns-sf",
			AllowedURL: AllowHosts("api.example.test"),
			Timeout:    2 * time.Second,
			MaxBytes:   128,
		}
		const concurrency = 24
		start := make(chan struct{})
		var wg sync.WaitGroup
		var errs atomic.Int64
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				resp, err := c.Do(context.Background(), Request{URL: "https://api.example.test/x", Policy: policy})
				if err != nil || string(resp.Body) != "93.184.216.34" {
					errs.Add(1)
				}
			}()
		}
		t0 := time.Now()
		close(start)
		wg.Wait()
		elapsed := time.Since(t0)
		if errs.Load() != 0 {
			t.Fatalf("concurrent DNS lookups had %d errors", errs.Load())
		}
		t.Logf("METRIC fetch_dns_cold_concurrency=%d lookups=%d elapsed_ms=%d", concurrency, lookups.Load(), elapsed.Milliseconds())
	})

	t.Run("stop_redirect_early_and_fail_closed", func(t *testing.T) {
		var shortHits, landingHits atomic.Int64
		landingBody := make([]byte, 512*1024)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/short":
				shortHits.Add(1)
				w.Header().Set("Location", "http://api.example.test/video/7628438784602389247")
				w.WriteHeader(http.StatusFound)
			case "/evil-short":
				w.Header().Set("Location", "http://127.0.0.1/private")
				w.WriteHeader(http.StatusFound)
			default:
				landingHits.Add(1)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(landingBody)
			}
		}))
		defer server.Close()

		c := NewWithResolver(resolverFunc(func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		})).WithDNSCache(30 * time.Second)
		c.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, network, server.Listener.Addr().String())
		}
		defer c.CloseIdleConnections()

		stopCalled := false
		policy := Policy{
			Purpose:         "test-stop-redirect",
			AllowedURL:      AllowHosts("api.example.test"),
			FollowRedirects: true,
			MaxRedirects:    5,
			Timeout:         5 * time.Second,
			MaxBytes:        2 << 20,
			StopRedirect: func(nextURL string) bool {
				stopCalled = true
				return nextURL == "http://api.example.test/video/7628438784602389247"
			},
		}
		resp, err := c.Do(context.Background(), Request{URL: "http://api.example.test/short", Policy: policy})
		if err != nil {
			t.Fatalf("expected early stop success, got %v", err)
		}
		if !stopCalled || shortHits.Load() != 1 || landingHits.Load() != 0 {
			t.Fatalf("unexpected hits: stopCalled=%v short=%d landing=%d", stopCalled, shortHits.Load(), landingHits.Load())
		}
		if len(resp.History) != 1 || resp.History[0] != "http://api.example.test/video/7628438784602389247" {
			t.Fatalf("unexpected history: %#v", resp.History)
		}

		evilStopCalled := false
		evilPolicy := policy
		evilPolicy.StopRedirect = func(string) bool {
			evilStopCalled = true
			return true
		}
		if _, err := c.Do(context.Background(), Request{URL: "http://api.example.test/evil-short", Policy: evilPolicy}); err != ErrPolicy {
			t.Fatalf("expected ErrPolicy for disallowed redirect before StopRedirect, got %v", err)
		}
		if evilStopCalled {
			t.Fatal("StopRedirect must never be called for disallowed redirect targets")
		}
	})

	t.Run("cold_dns_singleflight_cancel_removes_inflight_for_live_caller", func(t *testing.T) {
		firstEntered := make(chan struct{})
		releaseFirst := make(chan struct{})
		var calls atomic.Int64
		c := NewWithResolver(resolverFunc(func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			n := calls.Add(1)
			if n == 1 {
				close(firstEntered)
				<-ctx.Done()
				<-releaseFirst
				return nil, ctx.Err()
			}
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}))
		c.dnsCacheTTL = 10 * time.Second
		defer c.CloseIdleConnections()

		ctxA, cancelA := context.WithCancel(context.Background())
		errCh := make(chan error, 1)
		go func() {
			_, err := c.lookupPublicIPs(ctxA, "slow-cancel.example.test")
			errCh <- err
		}()
		<-firstEntered
		cancelA()
		if err := <-errCh; err != context.Canceled {
			t.Fatalf("caller A expected context.Canceled, got %v", err)
		}
		// While first lookup goroutine is still unwinding (releaseFirst blocked),
		// caller B with a live context MUST start a fresh lookup and succeed cleanly.
		ips, err := c.lookupPublicIPs(context.Background(), "slow-cancel.example.test")
		close(releaseFirst)
		if err != nil {
			t.Fatalf("caller B must not inherit canceled inflight lookup, got %v", err)
		}
		if len(ips) != 1 || ips[0].String() != "93.184.216.34" {
			t.Fatalf("unexpected caller B ips: %v", ips)
		}
		if calls.Load() != 2 {
			t.Fatalf("expected 2 distinct DNS lookups after caller A canceled, got %d", calls.Load())
		}
	})

	t.Run("cold_dns_singleflight_stale_canceled_completion_never_clobbers_fresh_cache", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			aIPs   []netip.Addr
			aErr   error
			target string
		}{
			{
				name:   "stale_public_ip",
				aIPs:   []netip.Addr{netip.MustParseAddr("198.51.100.10")}, // note: use public IP below
				target: "stale-public.example.test",
			},
			{
				name:   "stale_error",
				aErr:   errors.New("late resolver timeout"),
				target: "stale-error.example.test",
			},
			{
				name:   "stale_nonpublic_ip",
				aIPs:   []netip.Addr{netip.MustParseAddr("10.0.0.1")},
				target: "stale-nonpublic.example.test",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				stalePublic := netip.MustParseAddr("1.1.1.1")
				freshPublic := netip.MustParseAddr("8.8.8.8")
				aIPs := tc.aIPs
				if tc.name == "stale_public_ip" {
					aIPs = []netip.Addr{stalePublic}
				}
				aEntered := make(chan struct{})
				releaseA := make(chan struct{})
				aFinished := make(chan struct{})
				var calls atomic.Int64
				c := NewWithResolver(resolverFunc(func(_ context.Context, _, _ string) ([]netip.Addr, error) {
					n := calls.Add(1)
					if n == 1 {
						close(aEntered)
						// Deliberately ignore ctx.Done() to simulate an uninterruptible OS/CGO lookup
						// returning late after caller A already canceled.
						<-releaseA
						defer close(aFinished)
						return aIPs, tc.aErr
					}
					return []netip.Addr{freshPublic}, nil
				}))
				c.dnsCacheTTL = 30 * time.Second
				defer c.CloseIdleConnections()

				ctxA, cancelA := context.WithCancel(context.Background())
				errA := make(chan error, 1)
				go func() {
					_, err := c.lookupPublicIPs(ctxA, tc.target)
					errA <- err
				}()
				<-aEntered
				c.dnsMu.Lock()
				callA := c.dnsInflight[tc.target]
				c.dnsMu.Unlock()
				if callA == nil {
					t.Fatal("expected active inflight call for caller A")
				}
				cancelA()
				if err := <-errA; err != context.Canceled {
					t.Fatalf("caller A expected context.Canceled, got %v", err)
				}

				// Caller B resolves freshPublic and populates cache while A is still blocked.
				ipsB, err := c.lookupPublicIPs(context.Background(), tc.target)
				if err != nil || len(ipsB) != 1 || ipsB[0] != freshPublic {
					t.Fatalf("caller B expected %s, got ips=%v err=%v", freshPublic, ipsB, err)
				}

				// Release slow lookup A and deterministically wait for A's defer to finish.
				close(releaseA)
				<-aFinished
				<-callA.done

				// Caller C MUST hit cache with freshPublic (total resolver calls still == 2).
				ipsC, err := c.lookupPublicIPs(context.Background(), tc.target)
				if err != nil || len(ipsC) != 1 || ipsC[0] != freshPublic {
					t.Fatalf("cache was corrupted/evicted by stale lookup A: got ips=%v err=%v", ipsC, err)
				}
				if calls.Load() != 2 {
					t.Fatalf("expected cache hit (calls=2) without re-resolution, got calls=%d", calls.Load())
				}
			})
		}
	})

	t.Run("pooled_transport_enforces_tightened_max_header_bytes_and_wire_accounting", func(t *testing.T) {
		var hdrPayload atomic.Int64
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if n := hdrPayload.Load(); n > 0 {
				w.Header().Set("X-Pad", strings.Repeat("a", int(n)))
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
		}))
		defer server.Close()

		c := NewWithResolver(resolverFunc(func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}))
		defer c.CloseIdleConnections()
		c.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
		}

		// 1) Default 64 KiB policy accepts a 2 KiB header and pools under 64 KiB key.
		hdrPayload.Store(2048)
		largePol := Policy{
			Purpose:        "header-limit-large",
			AllowedURL:     AllowHosts("api.example.test"),
			Timeout:        5 * time.Second,
			MaxBytes:       1024,
			MaxHeaderBytes: 64 << 10,
		}
		if _, err := c.Do(context.Background(), Request{URL: "http://api.example.test/h", Policy: largePol}); err != nil {
			t.Fatalf("expected 64KiB policy to accept 2KiB header, got %v", err)
		}

		// 2) Tightened 1 KiB policy creates an isolated pooled transport with MaxResponseHeaderBytes=1024
		//    and rejects the 2 KiB header at the wire level.
		tightPol := largePol
		tightPol.MaxHeaderBytes = 1024
		if _, err := c.Do(context.Background(), Request{URL: "http://api.example.test/h", Policy: tightPol}); err == nil {
			t.Fatal("expected tightened 1KiB policy to reject 2KiB response headers")
		}

		c.poolMu.Lock()
		trLargeElem, okLarge := c.pool[transportKey{host: "api.example.test", port: "80", ip: "93.184.216.34", maxHeaderBytes: 64 << 10}]
		trTightElem, okTight := c.pool[transportKey{host: "api.example.test", port: "80", ip: "93.184.216.34", maxHeaderBytes: 1024}]
		var largeLimit, tightLimit int64
		if okLarge {
			largeLimit = trLargeElem.Value.(*pooledTransportEntry).transport.MaxResponseHeaderBytes
		}
		if okTight {
			tightLimit = trTightElem.Value.(*pooledTransportEntry).transport.MaxResponseHeaderBytes
		}
		c.poolMu.Unlock()
		if !okLarge || !okTight || largeLimit != 64<<10 || tightLimit != 1024 {
			t.Fatalf("expected distinct pooled transports matching policy MaxHeaderBytes, got okLarge=%v(%d) okTight=%v(%d)",
				okLarge, largeLimit, okTight, tightLimit)
		}

		// 3) Exact wire-accounting boundary check on minHeaderWireBytes (`len(k)+len(v)+4` per header):
		//    verify custom transport fallback accepts exact-at-limit and rejects +1 byte.
		customClient := NewWithResolver(resolverFunc(func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}))
		defer customClient.CloseIdleConnections()
		hdr := http.Header{"X-Boundary": []string{strings.Repeat("x", 100)}}
		exactBytes := minHeaderWireBytes(hdr)
		if want := int64(len("X-Boundary") + 100 + 4); exactBytes != want {
			t.Fatalf("minHeaderWireBytes expected %d (len(k)+len(v)+4), got %d", want, exactBytes)
		}
		customClient.transport = func(_ *http.Request, _ []netip.Addr, _ Policy) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     hdr.Clone(),
				Body:       io.NopCloser(strings.NewReader("ok")),
			}, nil
		}
		atLimitPol := largePol
		atLimitPol.MaxHeaderBytes = exactBytes
		if _, err := customClient.Do(context.Background(), Request{URL: "http://api.example.test/exact", Policy: atLimitPol}); err != nil {
			t.Fatalf("expected header bytes exactly equal to MaxHeaderBytes (%d) to pass, got %v", exactBytes, err)
		}
		overLimitPol := largePol
		overLimitPol.MaxHeaderBytes = exactBytes - 1
		if _, err := customClient.Do(context.Background(), Request{URL: "http://api.example.test/over", Policy: overLimitPol}); err == nil {
			t.Fatalf("expected header bytes (%d) > MaxHeaderBytes (%d) to fail", exactBytes, exactBytes-1)
		}
	})
}
