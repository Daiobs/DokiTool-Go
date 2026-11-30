package fetch

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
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
}
