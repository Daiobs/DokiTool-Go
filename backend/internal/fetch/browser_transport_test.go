package fetch

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
)

func compressBrotli(t testing.TB, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := brotli.NewWriter(&buf)
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestBrotliBoundedDecodeAndBombProtection(t *testing.T) {
	payload := []byte(strings.Repeat("hello brotli ", 40))
	compressed := compressBrotli(t, payload)

	// Valid Brotli decoding (including uppercase Content-Encoding).
	got, err := readBody(bytes.NewReader(compressed), "BR", int64(len(payload)))
	if err != nil {
		t.Fatalf("valid brotli decode failed: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("decoded brotli mismatch: got %d bytes, want %d", len(got), len(payload))
	}

	// Decompression bomb: tiny compressed payload expanding past MaxBytes must return ErrLimit.
	bomb := compressBrotli(t, bytes.Repeat([]byte("A"), 16<<10))
	if len(bomb) >= 128 {
		t.Fatalf("expected compact brotli bomb, got %d wire bytes", len(bomb))
	}
	if _, err := readBody(bytes.NewReader(bomb), "br", 128); !errors.Is(err, ErrLimit) {
		t.Fatalf("expected ErrLimit for brotli decompression bomb, got %v", err)
	}

	// Wire-size cap still triggers before decompression.
	if _, err := readBody(bytes.NewReader(compressed), "br", int64(len(compressed)-1)); !errors.Is(err, ErrLimit) {
		t.Fatalf("expected ErrLimit for wire-oversized brotli body, got %v", err)
	}

	// Corrupt Brotli stream must fail cleanly.
	if _, err := readBody(bytes.NewReader([]byte{0xff, 0x00, 0xfe, 0x01}), "br", 1024); err == nil {
		t.Fatal("expected error for malformed brotli stream")
	}
}

func TestBrowserProfileRegistryAndValidation(t *testing.T) {
	for _, raw := range []string{"standard", "chrome131", "chrome146", "chrome150"} {
		p, err := ParseBrowserProfile(raw)
		if err != nil {
			t.Fatalf("ParseBrowserProfile(%q) failed: %v", raw, err)
		}
		if p == ProfileStandard {
			if IsBrowserProfile(p) {
				t.Fatalf("standard must not be a browser profile")
			}
			continue
		}
		if !IsBrowserProfile(p) {
			t.Fatalf("expected %s to be a browser profile", p)
		}
		spec, ok := LookupBrowserIdentity(p)
		if !ok || spec.UserAgent == "" || spec.SecChUA == "" || spec.AcceptEncoding != chromeAcceptEncoding {
			t.Fatalf("incomplete identity spec for %s: %+v", p, spec)
		}
		// Mutating returned slice must not affect registry.
		spec.DocHeaderOrder[0] = "mutated"
		again, _ := LookupBrowserIdentity(p)
		if again.DocHeaderOrder[0] == "mutated" {
			t.Fatalf("registry slice mutated for %s", p)
		}
	}

	for _, bad := range []string{"", "auto", "Chrome131", "STANDARD", "firefox148", "chrome999", "raw"} {
		if _, err := ParseBrowserProfile(bad); err == nil {
			t.Fatalf("expected ParseBrowserProfile(%q) to fail", bad)
		}
	}
}

func TestPooledBrowserTransportReuseZeroCookiesAndHeaders(t *testing.T) {
	for _, profile := range []BrowserProfile{ProfileChrome131, ProfileChrome146, ProfileChrome150} {
		t.Run(string(profile), func(t *testing.T) {
			spec, _ := LookupBrowserIdentity(profile)
			var serverCalls atomic.Int32
			var dialCalls atomic.Int32

			server, roots := xhsTestServer(t, true, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				serverCalls.Add(1)
				if r.Header.Get("Cookie") != "" {
					t.Errorf("cookie leaked across pooled reuse: %q", r.Header.Get("Cookie"))
				}
				if r.Header.Get("User-Agent") != spec.UserAgent {
					t.Errorf("UA mismatch: got %q, want %q", r.Header.Get("User-Agent"), spec.UserAgent)
				}
				if r.Header.Get("Sec-Ch-Ua") != spec.SecChUA {
					t.Errorf("Sec-Ch-Ua mismatch: got %q, want %q", r.Header.Get("Sec-Ch-Ua"), spec.SecChUA)
				}
				if r.Header.Get("Accept-Encoding") != chromeAcceptEncoding {
					t.Errorf("Accept-Encoding mismatch: got %q", r.Header.Get("Accept-Encoding"))
				}
				if r.URL.Path == "/api" {
					if r.Header.Get("Sec-Fetch-Mode") != "cors" || r.Header.Get("Sec-Fetch-Dest") != "empty" || r.Header.Get("Sec-Fetch-Site") != "same-origin" {
						t.Errorf("unexpected API Sec-Fetch headers: mode=%q dest=%q site=%q", r.Header.Get("Sec-Fetch-Mode"), r.Header.Get("Sec-Fetch-Dest"), r.Header.Get("Sec-Fetch-Site"))
					}
					if r.Header.Get("X-Requested-With") != "XMLHttpRequest" {
						t.Errorf("missing preserved API header X-Requested-With")
					}
				} else {
					if r.Header.Get("Sec-Fetch-Mode") != "navigate" || r.Header.Get("Sec-Fetch-Dest") != "document" {
						t.Errorf("unexpected doc Sec-Fetch headers: mode=%q dest=%q", r.Header.Get("Sec-Fetch-Mode"), r.Header.Get("Sec-Fetch-Dest"))
					}
				}
				w.Header().Set("Set-Cookie", "session=should-never-stick; Path=/; Secure")
				w.Header().Set("Content-Encoding", "br")
				_, _ = w.Write(compressBrotli(t, []byte("ok-"+string(profile))))
			}), "www.tiktok.com", "www.pinterest.com")

			client := NewWithResolver(resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			}))
			client.tlsRootCAs = roots
			client.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
				if address != "93.184.216.34:443" {
					return nil, fmt.Errorf("unexpected dial target %s", address)
				}
				dialCalls.Add(1)
				return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
			}
			client.WithPurposeRules(TikTokPageRule(profile), PinterestResourceRule(profile))
			defer client.CloseIdleConnections()

			// 4 document requests to www.tiktok.com with conflicting caller UA -> should override UA and reuse 1 TLS/H2 conn.
			for i := 0; i < 4; i++ {
				resp, err := client.Do(context.Background(), Request{
					URL: "https://www.tiktok.com/@i/video/7123456789012345678",
					Header: http.Header{
						"User-Agent":      {"ConflictingBot/1.0"},
						"Accept":          {"text/html"},
						"Accept-Language": {"en-US,en;q=0.9"},
					},
					Policy: Policy{
						Purpose:    "tiktok-page",
						AllowedURL: AllowHosts("www.tiktok.com"),
						Timeout:    3 * time.Second,
						MaxBytes:   1 << 20,
					},
				})
				if err != nil || resp.StatusCode != 200 || string(resp.Body) != "ok-"+string(profile) {
					t.Fatalf("doc req %d failed: status=%d body=%q err=%v", i, resp.StatusCode, string(resp.Body), err)
				}
			}
			if gotDials := dialCalls.Load(); gotDials != 1 {
				t.Fatalf("expected 1 pooled TLS/H2 dial across 4 requests, got %d", gotDials)
			}
			stats := client.BrowserPoolStats()
			if stats.Misses != 1 || stats.Hits != 3 || stats.Entries != 1 {
				t.Fatalf("unexpected pool stats after 4 doc calls: %+v", stats)
			}

			// 1 API request to www.pinterest.com using HeaderModeFetchAPI.
			respAPI, err := client.Do(context.Background(), Request{
				URL: "https://www.pinterest.com/api",
				Header: http.Header{
					"User-Agent":              {"ConflictingBot/1.0"},
					"Accept":                  {"application/json"},
					"X-Requested-With":        {"XMLHttpRequest"},
					"X-Pinterest-PWS-Handler": {"www/pin/[id].js"},
					"Referer":                 {"https://www.pinterest.com/pin/1/"},
				},
				Policy: Policy{
					Purpose:    "pinterest-pin-resource",
					AllowedURL: AllowHosts("www.pinterest.com"),
					Timeout:    3 * time.Second,
					MaxBytes:   1 << 20,
				},
			})
			if err != nil || respAPI.StatusCode != 200 || string(respAPI.Body) != "ok-"+string(profile) {
				t.Fatalf("API req failed: status=%d body=%q err=%v", respAPI.StatusCode, string(respAPI.Body), err)
			}
			if serverCalls.Load() != 5 {
				t.Fatalf("expected 5 total server calls, got %d", serverCalls.Load())
			}
		})
	}
}

func TestBrowserPoolLRUEvictionAndStandardBoundaries(t *testing.T) {
	server, roots := xhsTestServer(t, true, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}), "www.tiktok.com", "www.pinterest.com", "cdn.syndication.twimg.com")

	client := NewWithResolver(resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}))
	client.tlsRootCAs = roots
	client.maxBrowserPoolEntries = 2
	client.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
	}
	client.WithPurposeRules(
		TikTokPageRule(ProfileChrome150),
		PinterestResourceRule(ProfileChrome150),
		XSyndicationRule(ProfileChrome150),
	)
	defer client.CloseIdleConnections()

	targets := []struct {
		purpose string
		url     string
		host    string
	}{
		{"tiktok-page", "https://www.tiktok.com/@i/video/1", "www.tiktok.com"},
		{"pinterest-pin-resource", "https://www.pinterest.com/resource/PinResource/get/", "www.pinterest.com"},
		{"x_syndication_tweet", "https://cdn.syndication.twimg.com/tweet-result?id=1", "cdn.syndication.twimg.com"},
	}
	for _, tc := range targets {
		if _, err := client.Do(context.Background(), Request{
			URL:    tc.url,
			Header: http.Header{"Accept": {"*/*"}},
			Policy: Policy{Purpose: tc.purpose, AllowedURL: AllowHosts(tc.host), Timeout: 3 * time.Second, MaxBytes: 1 << 20},
		}); err != nil {
			t.Fatalf("request %s failed: %v", tc.purpose, err)
		}
	}
	st := client.BrowserPoolStats()
	if st.Entries != 2 || st.Misses != 3 || st.Evictions != 1 {
		t.Fatalf("expected LRU eviction to cap at 2 entries: %+v", st)
	}

	// Non-enrolled purpose (instagram_embed_captioned) must stay on standard Go transport.
	shared := New()
	shared.WithPurposeRules(SharedDefaultBrowserRules(ProfileChrome150)...)
	for _, badHeader := range []struct {
		k, v string
	}{
		{"Cookie", "a=1"},
		{"Authorization", "Bearer secret"},
		{"Range", "bytes=0-1"},
		{"Header-Order:", "cookie"},
		{"X-Arbitrary-Evil", "1"},
	} {
		req, _ := http.NewRequest(http.MethodGet, "https://www.pinterest.com/resource/PinResource/get/", nil)
		req.Header.Set(badHeader.k, badHeader.v)
		p := Policy{Purpose: "pinterest-pin-resource", AllowedURL: pinterestAPIHosts, Timeout: 5 * time.Second, MaxBytes: 1 << 20, MaxHeaderBytes: maxPolicyHeaderBytes}
		if validatePurposeRuleRequest(req, p, PinterestResourceRule(ProfileChrome150), false) {
			t.Fatalf("header %s must be rejected by fail-closed rule allowlist", badHeader.k)
		}
	}
}

func TestNewXiaohongshuPagesPreservesPooledStandardFallback(t *testing.T) {
	// Verifies fix for legacy bug where NewXiaohongshuPages fell back to unpooled standardRoundTrip
	// for non-page purposes / cleartext HTTP shortlinks.
	var dialCount atomic.Int32
	srv := http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(200)
			_, _ = io.WriteString(w, "plain")
		}),
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	client := NewXiaohongshuPages()
	client.resolver = resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	})
	client.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		dialCount.Add(1)
		return (&net.Dialer{}).DialContext(ctx, "tcp", ln.Addr().String())
	}
	defer client.CloseIdleConnections()

	for i := 0; i < 3; i++ {
		resp, err := client.Do(context.Background(), Request{
			URL: "http://xhslink.com/o/test",
			Policy: Policy{
				Purpose:    "xiaohongshu-page",
				AllowedURL: xhsPageHosts,
				Timeout:    2 * time.Second,
				MaxBytes:   1 << 20,
			},
		})
		if err != nil || resp.StatusCode != 200 {
			t.Fatalf("http fallback %d failed: status=%d err=%v", i, resp.StatusCode, err)
		}
	}
	if got := dialCount.Load(); got != 1 {
		t.Fatalf("expected pooled Keep-Alive reuse (1 dial) on HTTP fallback, got %d", got)
	}
}

func TestPooledBrowserMultiIPFailoverIPv4First(t *testing.T) {
	server, roots := xhsTestServer(t, true, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "recovered")
	}), "www.tiktok.com")

	var mu sync.Mutex
	var dialed []string
	client := NewWithResolver(resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		// IPv6 listed first, then bad IPv4, then working IPv4.
		return []netip.Addr{
			netip.MustParseAddr("2606:2800:220:1:248:1893:25c8:1946"),
			netip.MustParseAddr("93.184.216.34"),
			netip.MustParseAddr("93.184.216.35"),
		}, nil
	}))
	client.tlsRootCAs = roots
	client.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		mu.Lock()
		dialed = append(dialed, address)
		mu.Unlock()
		if address == "93.184.216.35:443" {
			return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
		}
		return nil, errors.New("connection refused")
	}
	client.WithPurposeRules(TikTokPageRule(ProfileChrome150))
	defer client.CloseIdleConnections()

	resp, err := client.Do(context.Background(), Request{
		URL:    "https://www.tiktok.com/@i/video/7123456789012345678",
		Header: http.Header{"Accept": {"text/html"}},
		Policy: Policy{Purpose: "tiktok-page", AllowedURL: tiktokPageHosts, Timeout: 4 * time.Second, MaxBytes: 1 << 20},
	})
	if err != nil || string(resp.Body) != "recovered" {
		t.Fatalf("expected failover to succeed: body=%q err=%v", string(resp.Body), err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(dialed) != 2 || dialed[0] != "93.184.216.34:443" || dialed[1] != "93.184.216.35:443" {
		t.Fatalf("expected IPv4-first failover order [34, 35], got %v", dialed)
	}

	// Second request must reuse working .35 directly without re-dialing dead .34.
	dialed = nil
	resp2, err := client.Do(context.Background(), Request{
		URL:    "https://WWW.TIKTOK.COM/@i/video/7123456789012345678",
		Header: http.Header{"Accept": {"text/html"}},
		Policy: Policy{Purpose: "tiktok-page", AllowedURL: tiktokPageHosts, Timeout: 4 * time.Second, MaxBytes: 1 << 20},
	})
	if err != nil || string(resp2.Body) != "recovered" {
		t.Fatalf("mixed-case second request failed: body=%q err=%v", string(resp2.Body), err)
	}
	if len(dialed) != 0 {
		t.Fatalf("expected mixed-case authority to reuse pooled .35 with 0 new dials, got %v", dialed)
	}
}

func TestPooledBrowserCancelDuringColdAndReconnectTLSStall(t *testing.T) {
	for _, phase := range []string{"cold_tls_stall", "h2_reconnect_tls_stall"} {
		t.Run(phase, func(t *testing.T) {
			server, roots := xhsTestServer(t, true, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, "healthy")
			}), "www.tiktok.com")

			var stallNext atomic.Bool
			started := make(chan struct{})
			closed := make(chan struct{})
			var startedOnce sync.Once

			client := NewWithResolver(resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			}))
			client.tlsRootCAs = roots
			client.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
				if stallNext.Load() {
					local, remote := net.Pipe()
					go func() {
						defer close(closed)
						defer remote.Close()
						_, _ = io.Copy(io.Discard, remote)
					}()
					startedOnce.Do(func() { close(started) })
					return local, nil
				}
				return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
			}
			client.WithPurposeRules(TikTokPageRule(ProfileChrome150))
			defer client.CloseIdleConnections()

			req := Request{
				URL:    "https://www.tiktok.com/@i/video/7123456789012345678",
				Header: http.Header{"Accept": {"text/html"}},
				Policy: Policy{Purpose: "tiktok-page", AllowedURL: tiktokPageHosts, Timeout: 2 * time.Second, MaxBytes: 1 << 20},
			}

			if phase == "h2_reconnect_tls_stall" {
				// Establish H2 transport in tls-client's cachedTransports, then drop idle sockets
				// so the next call triggers fhttp/http2's detached dialTLSHTTP2 path.
				if resp, err := client.Do(context.Background(), req); err != nil || string(resp.Body) != "healthy" {
					t.Fatalf("warmup request failed: err=%v", err)
				}
				client.CloseIdleConnections()
			}

			stallNext.Store(true)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan error, 1)
			go func() {
				_, err := client.Do(ctx, req)
				done <- err
			}()

			select {
			case <-started:
			case <-time.After(2 * time.Second):
				t.Fatal("stalled TLS dial did not start")
			}

			cancelAt := time.Now()
			cancel()
			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("expected context.Canceled, got %v", err)
				}
				if time.Since(cancelAt) > time.Second {
					t.Fatalf("pooled cancel stalled for %v (must abort promptly, never 30s)", time.Since(cancelAt))
				}
			case <-time.After(2 * time.Second):
				t.Fatal("pooled request hung after cancellation (likely 30s H2 redial block)")
			}

			select {
			case <-closed:
			case <-time.After(2 * time.Second):
				t.Fatal("stalled TLS socket was not closed after cancellation")
			}

			// Subsequent healthy request recovers cleanly on a fresh pooled client.
			stallNext.Store(false)
			if resp, err := client.Do(context.Background(), req); err != nil || string(resp.Body) != "healthy" {
				t.Fatalf("recovery request after cancel failed: err=%v", err)
			}
		})
	}
}

func TestBrowserProxyConnectHeadersAndRedaction(t *testing.T) {
	// Capture the raw HTTP CONNECT request sent to a local dummy proxy and immediately reject with 502.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	connectUACh := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		req, err := http.ReadRequest(bufio.NewReader(conn))
		if err == nil {
			connectUACh <- req.Header.Get("User-Agent")
		}
		_, _ = io.WriteString(conn, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
	}()

	proxyURL, _ := url.Parse("http://secretuser:secretpass@" + ln.Addr().String())
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://www.tiktok.com/@i/video/7123456789012345678", nil)
	req.Header.Set("Accept", "text/html")
	p := Policy{Purpose: "tiktok-page", AllowedURL: tiktokPageHosts, Timeout: 3 * time.Second, MaxBytes: 1 << 20, MaxHeaderBytes: maxPolicyHeaderBytes}
	_, err = browserProxyRoundTripWithRoots(req, proxyURL, p, TikTokPageRule(ProfileChrome150), nil)
	if err == nil {
		t.Fatal("expected 502 proxy error")
	}
	if strings.Contains(err.Error(), "secretuser") || strings.Contains(err.Error(), "secretpass") {
		t.Fatalf("proxy credentials leaked in error: %v", err)
	}
	select {
	case gotUA := <-connectUACh:
		spec, _ := LookupBrowserIdentity(ProfileChrome150)
		if gotUA != spec.UserAgent {
			t.Fatalf("CONNECT User-Agent = %q, want %q", gotUA, spec.UserAgent)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("did not observe CONNECT request")
	}
}

func TestPooledBrowserCancelDuringConcurrentBodyReadPreservesHealthyCaller(t *testing.T) {
	headersFlushed := make(chan struct{})
	releaseBody := make(chan struct{})
	reqBEntered := make(chan struct{})
	serverDone := make(chan struct{})
	defer close(serverDone)

	server, roots := xhsTestServer(t, true, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/slow-body":
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("chunk-1:"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-headersFlushed:
			default:
				close(headersFlushed)
			}
			select {
			case <-releaseBody:
			case <-serverDone:
				return
			}
			_, _ = w.Write([]byte("chunk-2"))
		case "/stall-headers":
			select {
			case <-reqBEntered:
			default:
				close(reqBEntered)
			}
			select {
			case <-r.Context().Done():
			case <-serverDone:
			}
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
		}
	}), "www.tiktok.com")

	var dials atomic.Int32
	client := NewWithResolver(resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}))
	client.tlsRootCAs = roots
	client.dial = func(ctx context.Context, _, _ string) (net.Conn, error) {
		dials.Add(1)
		return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
	}
	client.WithPurposeRules(TikTokPageRule(ProfileChrome150))
	defer client.CloseIdleConnections()

	type doRes struct {
		resp Response
		err  error
	}
	resACh := make(chan doRes, 1)
	go func() {
		resp, err := client.Do(context.Background(), Request{
			URL: "https://www.tiktok.com/slow-body",
			Policy: Policy{
				Purpose:    "tiktok-page",
				AllowedURL: tiktokPageHosts,
				Timeout:    5 * time.Second,
				MaxBytes:   1 << 20,
			},
		})
		resACh <- doRes{resp: resp, err: err}
	}()

	select {
	case <-headersFlushed:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Request A headers flush")
	}
	// Give Request A a moment to exit pooledBrowserRoundTrip and enter readBody.
	time.Sleep(40 * time.Millisecond)

	ctxB, cancelB := context.WithCancel(context.Background())
	resBCh := make(chan error, 1)
	go func() {
		_, err := client.Do(ctxB, Request{
			URL: "https://www.tiktok.com/stall-headers",
			Policy: Policy{
				Purpose:    "tiktok-page",
				AllowedURL: tiktokPageHosts,
				Timeout:    5 * time.Second,
				MaxBytes:   1 << 20,
			},
		})
		resBCh <- err
	}()

	select {
	case <-reqBEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Request B to reach server")
	}

	cancelStart := time.Now()
	cancelB()
	select {
	case errB := <-resBCh:
		if !errors.Is(errB, context.Canceled) {
			t.Fatalf("Request B err = %v, want context.Canceled", errB)
		}
		if elapsed := time.Since(cancelStart); elapsed > time.Second {
			t.Fatalf("Request B cancel took %v, want < 1s", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Request B did not return promptly on cancellation")
	}

	close(releaseBody)
	select {
	case resA := <-resACh:
		if resA.err != nil {
			t.Fatalf("Request A failed after sibling cancel: %v", resA.err)
		}
		if string(resA.resp.Body) != "chunk-1:chunk-2" {
			t.Fatalf("Request A body = %q, want %q", string(resA.resp.Body), "chunk-1:chunk-2")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Request A timed out")
	}

	// Verify the pooled H2 connection stayed alive and reusable after Request A finished.
	respC, err := client.Do(context.Background(), Request{
		URL: "https://www.tiktok.com/ok",
		Policy: Policy{
			Purpose:    "tiktok-page",
			AllowedURL: tiktokPageHosts,
			Timeout:    3 * time.Second,
			MaxBytes:   1 << 20,
		},
	})
	if err != nil || string(respC.Body) != "ok" {
		t.Fatalf("Request C failed: resp=%q err=%v", string(respC.Body), err)
	}
	if got := dials.Load(); got != 1 {
		t.Fatalf("expected pooled H2 connection reuse (1 dial), got %d dials", got)
	}
}

func BenchmarkBrowserTransportUnpooledVsPooled(b *testing.B) {
	compressedBody := compressBrotli(b, []byte("synthetic benchmark html payload"))
	server, roots := xhsTestServer(b, true, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "br")
		_, _ = w.Write(compressedBody)
	}), "www.tiktok.com")

	reqTemplate := func() Request {
		return Request{
			URL:    "https://www.tiktok.com/@i/video/7123456789012345678",
			Header: http.Header{"Accept": {"text/html"}, "Accept-Language": {"en-US,en;q=0.9"}},
			Policy: Policy{Purpose: "tiktok-page", AllowedURL: tiktokPageHosts, Timeout: 5 * time.Second, MaxBytes: 1 << 20},
		}
	}

	b.Run("unpooled_legacy", func(b *testing.B) {
		var dials atomic.Int64
		client := NewWithResolver(resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}))
		client.transport = func(req *http.Request, ips []netip.Addr, policy Policy) (*http.Response, error) {
			return browserRoundTripWithDial(req, ips, policy, TikTokPageRule(ProfileChrome150), func(ctx context.Context, _, _ string) (net.Conn, error) {
				dials.Add(1)
				return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
			}, roots)
		}
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := client.Do(context.Background(), reqTemplate()); err != nil {
				b.Fatal(err)
			}
		}
		b.StopTimer()
		b.ReportMetric(float64(dials.Load())/float64(b.N), "dials/op")
	})

	b.Run("pooled_shared", func(b *testing.B) {
		var dials atomic.Int64
		client := NewWithResolver(resolverFunc(func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}))
		client.tlsRootCAs = roots
		client.dial = func(ctx context.Context, _, _ string) (net.Conn, error) {
			dials.Add(1)
			return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
		}
		client.WithPurposeRules(TikTokPageRule(ProfileChrome150))
		defer client.CloseIdleConnections()
		// Warm 1 connection so steady-state Keep-Alive reuse is measured cleanly.
		if _, err := client.Do(context.Background(), reqTemplate()); err != nil {
			b.Fatal(err)
		}
		dials.Store(0)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := client.Do(context.Background(), reqTemplate()); err != nil {
				b.Fatal(err)
			}
		}
		b.StopTimer()
		b.ReportMetric(float64(dials.Load())/float64(b.N), "dials/op")
	})
}
