package fetch

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newProxyBenchTargetServer(tb testing.TB, names []string, handler http.Handler) (*httptest.Server, *x509.CertPool, *atomic.Int64) {
	tb.Helper()
	var accepts atomic.Int64
	server := httptest.NewUnstartedServer(handler)
	server.Config.ErrorLog = log.New(io.Discard, "", 0)
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			accepts.Add(1)
		}
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		tb.Fatal(err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		tb.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "DokiTool proxy pool test"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		DNSNames:              names,
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		tb.Fatal(err)
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		tb.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(parsed)
	server.TLS = &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}},
		MinVersion:   tls.VersionTLS12,
	}
	server.EnableHTTP2 = true
	server.StartTLS()
	tb.Cleanup(server.Close)
	return server, roots, &accepts
}

// newLocalConnectProxy starts a loopback HTTP CONNECT tunneling proxy that
// forwards CONNECT requests strictly to fixedTargetAddr while counting every
// CONNECT tunnel setup.
func newLocalConnectProxy(tb testing.TB, fixedTargetAddr string) (proxyAddr string, connects *atomic.Int64) {
	tb.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		tb.Fatal(err)
	}
	var count atomic.Int64
	var wg sync.WaitGroup
	var mu sync.Mutex
	openConns := make(map[net.Conn]struct{})
	closed := false

	track := func(c net.Conn) bool {
		mu.Lock()
		defer mu.Unlock()
		if closed {
			return false
		}
		openConns[c] = struct{}{}
		return true
	}
	untrack := func(c net.Conn) {
		mu.Lock()
		delete(openConns, c)
		mu.Unlock()
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			clientConn, err := ln.Accept()
			if err != nil {
				return
			}
			if !track(clientConn) {
				_ = clientConn.Close()
				return
			}
			wg.Add(1)
			go func(cc net.Conn) {
				defer wg.Done()
				defer func() {
					untrack(cc)
					_ = cc.Close()
				}()
				br := bufio.NewReader(cc)
				req, err := http.ReadRequest(br)
				if err != nil || req.Method != http.MethodConnect {
					_, _ = io.WriteString(cc, "HTTP/1.1 405 Method Not Allowed\r\n\r\n")
					return
				}
				count.Add(1)
				upConn, err := net.DialTimeout("tcp", fixedTargetAddr, 3*time.Second)
				if err != nil {
					_, _ = io.WriteString(cc, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
					return
				}
				if !track(upConn) {
					_ = upConn.Close()
					return
				}
				defer func() {
					untrack(upConn)
					_ = upConn.Close()
				}()
				if _, err := io.WriteString(cc, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
					return
				}
				done := make(chan struct{})
				go func() {
					_, _ = io.Copy(upConn, br)
					if tc, ok := upConn.(*net.TCPConn); ok {
						_ = tc.CloseWrite()
					}
					close(done)
				}()
				_, _ = io.Copy(cc, upConn)
				if tc, ok := cc.(*net.TCPConn); ok {
					_ = tc.CloseWrite()
				}
				<-done
			}(clientConn)
		}
	}()

	tb.Cleanup(func() {
		mu.Lock()
		closed = true
		conns := make([]net.Conn, 0, len(openConns))
		for c := range openConns {
			conns = append(conns, c)
		}
		mu.Unlock()
		_ = ln.Close()
		for _, c := range conns {
			_ = c.Close()
		}
		wg.Wait()
	})
	return ln.Addr().String(), &count
}

func TestParseProxyPoolEnv(t *testing.T) {
	cases := []struct {
		raw     string
		want    bool
		wantErr bool
	}{
		{"", true, false},
		{"  ", true, false},
		{"on", true, false},
		{"ON", true, false},
		{"true", true, false},
		{"1", true, false},
		{"off", false, false},
		{"OFF", false, false},
		{"false", false, false},
		{"0", false, false},
		{"maybe", false, true},
	}
	for _, tc := range cases {
		got, err := ParseProxyPoolEnv(func(k string) string {
			if k == EnvProxyPool {
				return tc.raw
			}
			return ""
		})
		if (err != nil) != tc.wantErr {
			t.Fatalf("raw=%q: err=%v, wantErr=%v", tc.raw, err, tc.wantErr)
		}
		if err == nil && got != tc.want {
			t.Fatalf("raw=%q: got=%v, want=%v", tc.raw, got, tc.want)
		}
	}
}

func TestStandardProxyPoolingReusesTunnelAndSupportsRollback(t *testing.T) {
	target, roots, targetAccepts := newProxyBenchTargetServer(t, []string{"www.tiktok.com"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "ok-std")
	}))
	proxyAddr, connects := newLocalConnectProxy(t, target.Listener.Addr().String())

	prov, err := NewEnvPlatformProxyProvider("http://user:pass@" + proxyAddr)
	if err != nil {
		t.Fatal(err)
	}
	client := New().WithProxyProvider(prov)
	client.tlsRootCAs = roots
	defer client.CloseIdleConnections()

	policy := Policy{
		Platform:        "tiktok",
		Purpose:         "tiktok-page",
		AllowedURL:      AllowHosts("www.tiktok.com"),
		Timeout:         5 * time.Second,
		MaxBytes:        64 << 10,
		FollowRedirects: false,
	}

	// 1. Pooled mode (default): 5 sequential requests reuse 1 CONNECT tunnel & 1 TLS session.
	for i := 0; i < 5; i++ {
		resp, err := client.Do(context.Background(), Request{
			Method: http.MethodGet,
			URL:    "https://www.tiktok.com/@user/video/7123456789012345678",
			Policy: policy,
		})
		if err != nil || resp.StatusCode != http.StatusOK || string(resp.Body) != "ok-std" {
			t.Fatalf("pooled req %d failed: status=%d body=%q err=%v", i, resp.StatusCode, string(resp.Body), err)
		}
	}
	if got := connects.Load(); got != 1 {
		t.Fatalf("pooled standard proxy connects = %d, want 1", got)
	}
	if got := targetAccepts.Load(); got != 1 {
		t.Fatalf("pooled standard proxy target TLS accepts = %d, want 1", got)
	}
	st := client.StandardProxyPoolStats()
	if st.Misses != 1 || st.Hits != 4 || st.Entries != 1 {
		t.Fatalf("unexpected StandardProxyPoolStats: %+v", st)
	}

	// 2. CloseIdleConnections tears down idle pooled proxy connections.
	client.CloseIdleConnections()
	if _, err := client.Do(context.Background(), Request{
		Method: http.MethodGet,
		URL:    "https://www.tiktok.com/@user/video/7123456789012345678",
		Policy: policy,
	}); err != nil {
		t.Fatalf("post-CloseIdleConnections request failed: %v", err)
	}
	if got := connects.Load(); got != 2 {
		t.Fatalf("connects after CloseIdleConnections = %d, want 2", got)
	}

	// 3. Rollback via WithProxyKeepAlive(false) reverts to 1 CONNECT per request.
	client.WithProxyKeepAlive(false)
	if client.ProxyKeepAliveEnabled() {
		t.Fatal("expected ProxyKeepAliveEnabled() == false after rollback")
	}
	before := connects.Load()
	for i := 0; i < 3; i++ {
		if _, err := client.Do(context.Background(), Request{
			Method: http.MethodGet,
			URL:    "https://www.tiktok.com/@user/video/7123456789012345678",
			Policy: policy,
		}); err != nil {
			t.Fatalf("unpooled rollback req %d failed: %v", i, err)
		}
	}
	if delta := connects.Load() - before; delta != 3 {
		t.Fatalf("unpooled rollback connects delta = %d, want 3", delta)
	}
}

func TestBrowserProxyPoolingReusesTunnelCancelEvictsAndRollback(t *testing.T) {
	var holdSlow atomic.Bool
	slowEntered := make(chan struct{}, 1)
	releaseSlow := make(chan struct{})

	target, roots, targetAccepts := newProxyBenchTargetServer(t, []string{"www.tiktok.com"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if holdSlow.Load() {
			select {
			case slowEntered <- struct{}{}:
			default:
			}
			select {
			case <-releaseSlow:
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<html>ok-browser</html>")
	}))
	proxyAddr, connects := newLocalConnectProxy(t, target.Listener.Addr().String())

	prov, err := NewEnvPlatformProxyProvider("http://secretuser:secretpass@" + proxyAddr)
	if err != nil {
		t.Fatal(err)
	}
	client := NewTikTokPagesWithProfile(ProfileChrome150).WithProxyProvider(prov)
	client.tlsRootCAs = roots
	defer client.CloseIdleConnections()

	policy := Policy{
		Platform:        "tiktok",
		Purpose:         "tiktok-page",
		AllowedURL:      AllowHosts("www.tiktok.com"),
		Timeout:         5 * time.Second,
		MaxBytes:        64 << 10,
		FollowRedirects: false,
	}

	// 1. Pooled mode (default): 5 sequential browser-profiled proxy requests share 1 CONNECT tunnel.
	for i := 0; i < 5; i++ {
		resp, err := client.Do(context.Background(), Request{
			Method: http.MethodGet,
			URL:    "https://www.tiktok.com/@user/video/7123456789012345678",
			Policy: policy,
		})
		if err != nil || resp.StatusCode != http.StatusOK || string(resp.Body) != "<html>ok-browser</html>" {
			t.Fatalf("pooled browser proxy req %d failed: status=%d body=%q err=%v", i, resp.StatusCode, string(resp.Body), err)
		}
	}
	if got := connects.Load(); got != 1 {
		t.Fatalf("pooled browser proxy connects = %d, want 1", got)
	}
	if got := targetAccepts.Load(); got != 1 {
		t.Fatalf("pooled browser proxy target TLS accepts = %d, want 1", got)
	}
	st := client.BrowserProxyPoolStats()
	if st.Misses != 1 || st.Hits != 4 || st.Entries != 1 {
		t.Fatalf("unexpected BrowserProxyPoolStats: %+v", st)
	}

	// 2. Context cancellation on lone waiter evicts pooled entry cleanly and subsequent call recovers.
	holdSlow.Store(true)
	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		_, err := client.Do(ctx, Request{
			Method: http.MethodGet,
			URL:    "https://www.tiktok.com/@user/video/7123456789012345678",
			Policy: policy,
		})
		errCh <- err
	}()
	<-slowEntered
	cancel()
	if err := <-errCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled browser proxy req returned %v, want context.Canceled", err)
	}
	holdSlow.Store(false)
	close(releaseSlow)
	if st2 := client.BrowserProxyPoolStats(); st2.Entries != 0 {
		t.Fatalf("canceled lone waiter should evict browser proxy entry, got entries=%d", st2.Entries)
	}
	if resp, err := client.Do(context.Background(), Request{
		Method: http.MethodGet,
		URL:    "https://www.tiktok.com/@user/video/7123456789012345678",
		Policy: policy,
	}); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("post-cancel recovery failed: status=%d err=%v", resp.StatusCode, err)
	}

	// 3. Rollback via WithProxyKeepAlive(false) reverts to 1 CONNECT per request.
	client.WithProxyKeepAlive(false)
	before := connects.Load()
	for i := 0; i < 3; i++ {
		if _, err := client.Do(context.Background(), Request{
			Method: http.MethodGet,
			URL:    "https://www.tiktok.com/@user/video/7123456789012345678",
			Policy: policy,
		}); err != nil {
			t.Fatalf("unpooled browser proxy rollback req %d failed: %v", i, err)
		}
	}
	if delta := connects.Load() - before; delta != 3 {
		t.Fatalf("unpooled browser proxy rollback connects delta = %d, want 3", delta)
	}
}

func TestSeparateFetchClientsIsolateDNSCaches(t *testing.T) {
	ipA := netip.MustParseAddr("1.1.1.1")
	ipB := netip.MustParseAddr("8.8.8.8")
	cA := NewWithResolver(staticResolver{ips: []netip.Addr{ipA}}).WithDNSCache(30 * time.Second)
	cB := NewWithResolver(staticResolver{ips: []netip.Addr{ipB}}).WithDNSCache(30 * time.Second)

	gotA, err := cA.lookupPublicIPs(context.Background(), "shared.example.test")
	if err != nil || len(gotA) != 1 || gotA[0] != ipA {
		t.Fatalf("client A lookup failed: ips=%v err=%v", gotA, err)
	}
	gotB, err := cB.lookupPublicIPs(context.Background(), "shared.example.test")
	if err != nil || len(gotB) != 1 || gotB[0] != ipB {
		t.Fatalf("client B contaminated by client A DNS cache: ips=%v err=%v", gotB, err)
	}
}

func BenchmarkStandardProxyTransportUnpooledVsPooled(b *testing.B) {
	target, roots, _ := newProxyBenchTargetServer(b, []string{"www.tiktok.com"}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<html>ok</html>")
	}))
	proxyAddr, connects := newLocalConnectProxy(b, target.Listener.Addr().String())
	prov, err := NewEnvPlatformProxyProvider("http://user:pass@" + proxyAddr)
	if err != nil {
		b.Fatal(err)
	}
	policy := Policy{
		Platform:        "tiktok",
		Purpose:         "tiktok-page",
		AllowedURL:      AllowHosts("www.tiktok.com"),
		Timeout:         5 * time.Second,
		MaxBytes:        64 << 10,
		FollowRedirects: false,
	}

	for _, mode := range []struct {
		name   string
		pooled bool
	}{
		{"Unpooled", false},
		{"Pooled", true},
	} {
		b.Run(mode.name, func(b *testing.B) {
			client := New().WithProxyProvider(prov).WithProxyKeepAlive(mode.pooled)
			client.tlsRootCAs = roots
			defer client.CloseIdleConnections()

			// Warm up 1 request in pooled mode to measure steady-state reuse.
			if mode.pooled {
				if _, err := client.Do(context.Background(), Request{
					Method: http.MethodGet,
					URL:    "https://www.tiktok.com/@u/video/1",
					Policy: policy,
				}); err != nil {
					b.Fatal(err)
				}
			}
			beforeConnects := connects.Load()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				resp, err := client.Do(context.Background(), Request{
					Method: http.MethodGet,
					URL:    "https://www.tiktok.com/@u/video/1",
					Policy: policy,
				})
				if err != nil || resp.StatusCode != http.StatusOK {
					b.Fatalf("req failed: status=%d err=%v", resp.StatusCode, err)
				}
			}
			b.StopTimer()
			deltaConnects := connects.Load() - beforeConnects
			b.ReportMetric(float64(deltaConnects)/float64(b.N), "connects/op")
		})
	}
}

func BenchmarkBrowserProxyTransportUnpooledVsPooled(b *testing.B) {
	target, roots, _ := newProxyBenchTargetServer(b, []string{"www.tiktok.com"}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<html>ok</html>")
	}))
	proxyAddr, connects := newLocalConnectProxy(b, target.Listener.Addr().String())
	prov, err := NewEnvPlatformProxyProvider("http://user:pass@" + proxyAddr)
	if err != nil {
		b.Fatal(err)
	}
	policy := Policy{
		Platform:        "tiktok",
		Purpose:         "tiktok-page",
		AllowedURL:      AllowHosts("www.tiktok.com"),
		Timeout:         5 * time.Second,
		MaxBytes:        64 << 10,
		FollowRedirects: false,
	}

	for _, mode := range []struct {
		name   string
		pooled bool
	}{
		{"Unpooled", false},
		{"Pooled", true},
	} {
		b.Run(mode.name, func(b *testing.B) {
			client := NewTikTokPagesWithProfile(ProfileChrome150).WithProxyProvider(prov).WithProxyKeepAlive(mode.pooled)
			client.tlsRootCAs = roots
			defer client.CloseIdleConnections()

			if mode.pooled {
				if _, err := client.Do(context.Background(), Request{
					Method: http.MethodGet,
					URL:    "https://www.tiktok.com/@u/video/1",
					Policy: policy,
				}); err != nil {
					b.Fatal(err)
				}
			}
			beforeConnects := connects.Load()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				resp, err := client.Do(context.Background(), Request{
					Method: http.MethodGet,
					URL:    "https://www.tiktok.com/@u/video/1",
					Policy: policy,
				})
				if err != nil || resp.StatusCode != http.StatusOK {
					b.Fatalf("req failed: status=%d err=%v", resp.StatusCode, err)
				}
			}
			b.StopTimer()
			deltaConnects := connects.Load() - beforeConnects
			b.ReportMetric(float64(deltaConnects)/float64(b.N), "connects/op")
		})
	}
}

func TestProxyURLDigestNeverLeaksPlaintext(t *testing.T) {
	u, err := url.Parse("http://alice_secret:P@ssw0rd!@gw.example:8080")
	if err != nil {
		t.Fatal(err)
	}
	d := proxyURLDigest(u)
	raw := string(d[:])
	for _, tok := range []string{"alice_secret", "P@ssw0rd!", "gw.example"} {
		if strings.Contains(raw, tok) {
			t.Fatalf("digest unexpectedly contained %q", tok)
		}
	}
}
