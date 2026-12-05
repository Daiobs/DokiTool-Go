package fetch

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"testing"
	"time"
)

func TestStrictMediaHeadersReusesTLSSessionTicketsWithoutKeepAlive(t *testing.T) {
	cases := []struct {
		name       string
		tlsVersion uint16
	}{
		{name: "tls12", tlsVersion: tls.VersionTLS12},
		{name: "tls13", tlsVersion: tls.VersionTLS13},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var (
				mu          sync.Mutex
				didResumes  []bool
				tlsVersions []uint16
				connsSeen   = map[string]struct{}{}
			)
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				connsSeen[r.RemoteAddr] = struct{}{}
				if r.TLS != nil {
					didResumes = append(didResumes, r.TLS.DidResume)
					tlsVersions = append(tlsVersions, r.TLS.Version)
				}
				mu.Unlock()
				w.Header().Set("Content-Type", "video/mp4")
				w.Header().Set("Content-Range", "bytes 0-3/16")
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write([]byte("ftyp"))
			}))
			srv.TLS = &tls.Config{
				MinVersion: tc.tlsVersion,
				MaxVersion: tc.tlsVersion,
			}
			srv.StartTLS()
			defer srv.Close()

			roots := x509.NewCertPool()
			roots.AddCert(srv.Certificate())

			_, port, err := net.SplitHostPort(srv.Listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}

			c := NewWithResolver(resolverFunc(func(context.Context, string, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			}))
			c.tlsRootCAs = roots
			c.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, network, net.JoinHostPort("127.0.0.1", port))
			}

			req := Request{
				URL:    "https://example.com/video.mp4",
				Method: http.MethodGet,
				Header: http.Header{"Range": {"bytes=0-3"}},
				Policy: Policy{
					Purpose:            "strict-tls-resumption-test-" + tc.name,
					AllowedURL:         AllowHosts("example.com"),
					Timeout:            5 * time.Second,
					MaxBytes:           1024,
					MaxHeaderBytes:     8192,
					StrictMediaHeaders: true,
					PartialMediaOnly:   true,
				},
			}

			for i := 0; i < 3; i++ {
				resp, doErr := c.Do(context.Background(), req)
				if doErr != nil {
					t.Fatalf("request %d failed: %v", i+1, doErr)
				}
				if resp.StatusCode != http.StatusPartialContent || string(resp.Body) != "ftyp" {
					t.Fatalf("request %d unexpected response: status=%d body=%q", i+1, resp.StatusCode, string(resp.Body))
				}
			}

			mu.Lock()
			defer mu.Unlock()
			if len(connsSeen) != 3 {
				t.Fatalf("StrictMediaHeaders must still disable keep-alive (expected 3 distinct TCP connections, got %d)", len(connsSeen))
			}
			if len(didResumes) != 3 || len(tlsVersions) != 3 {
				t.Fatalf("expected 3 TLS handshakes, got resumes=%d versions=%d", len(didResumes), len(tlsVersions))
			}
			for i, v := range tlsVersions {
				if v != tc.tlsVersion {
					t.Fatalf("handshake %d negotiated TLS version 0x%x, want 0x%x", i+1, v, tc.tlsVersion)
				}
			}
			if didResumes[0] {
				t.Fatal("first TLS handshake unexpectedly marked DidResume=true")
			}
			if !didResumes[1] || !didResumes[2] {
				t.Fatalf("expected subsequent StrictMediaHeaders %s handshakes to resume TLS session, got %v", tc.name, didResumes)
			}
		})
	}
}
