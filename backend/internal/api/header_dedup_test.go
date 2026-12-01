package api

import (
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"testing"
)

func TestAPIResponsesEmitSingleCacheControlAndNoSniffHeadersDirectAndBehindReverseProxy(t *testing.T) {
	handler := testHandler(t, nil)
	cfg := DefaultAdmissionConfig()
	cfg.Parse.ClientBurst = 1
	cfg.Parse.ClientRPS = 1.0 / 60
	entry, err := WithAdmissionConfig(handler, nil, "caddy", testEdgeKey, cfg)
	if err != nil {
		t.Fatalf("WithAdmissionConfig: %v", err)
	}

	directSrv := httptest.NewServer(entry)
	defer directSrv.Close()

	checkSingleSecurityHeaders := func(t *testing.T, label string, resp *http.Response) {
		t.Helper()
		cc := resp.Header.Values("Cache-Control")
		if len(cc) != 1 || cc[0] != "no-store" {
			t.Fatalf("%s: Cache-Control values = %q (len=%d), want single [\"no-store\"]", label, cc, len(cc))
		}
		xcto := resp.Header.Values("X-Content-Type-Options")
		if len(xcto) != 1 || xcto[0] != "nosniff" {
			t.Fatalf("%s: X-Content-Type-Options values = %q (len=%d), want single [\"nosniff\"]", label, xcto, len(xcto))
		}
	}

	doReq := func(t *testing.T, baseURL, method, path, ip string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, baseURL+path, nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set(edgeHeader, testEdgeKey)
		req.Header.Set(clientHeader, ip)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do %s %s: %v", method, path, err)
		}
		return resp
	}

	cases := []struct {
		name       string
		method     string
		path       string
		ip         string
		wantStatus int
	}{
		{"platforms_200", http.MethodGet, "/api/platforms?schema_version=1.0", "198.51.100.1", http.StatusOK},
		{"parse_invalid_400", http.MethodGet, "/api/parse?schema_version=1.0&url=not-a-valid-url", "198.51.100.2", http.StatusBadRequest},
		{"parse_ratelimit_429", http.MethodGet, "/api/parse?schema_version=1.0&url=not-a-valid-url", "198.51.100.2", http.StatusTooManyRequests},
		{"stats_unauth_401", http.MethodGet, "/api/stats?schema_version=1.0", "198.51.100.3", http.StatusUnauthorized},
		{"stats_head_unauth_401", http.MethodHead, "/api/stats?schema_version=1.0", "198.51.100.4", http.StatusUnauthorized},
		{"unknown_route_404", http.MethodGet, "/api/does-not-exist", "198.51.100.5", http.StatusNotFound},
	}

	// 1. Direct Go backend must emit strictly 1 Cache-Control: no-store and 1 X-Content-Type-Options: nosniff.
	for _, tc := range cases {
		t.Run("direct/"+tc.name, func(t *testing.T) {
			resp := doReq(t, directSrv.URL, tc.method, tc.path, tc.ip)
			defer resp.Body.Close()
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.wantStatus)
			}
			checkSingleSecurityHeaders(t, "direct/"+tc.name, resp)
		})
	}

	// 2. Controlled reverse-proxy fixture reproducing pre-proxy header duplication vs deferred replacement
	//    (equivalent to Caddy `header >X-Content-Type-Options nosniff` + `header >Cache-Control "no-store"`).
	upstreamURL, err := url.Parse(directSrv.URL)
	if err != nil {
		t.Fatalf("url.Parse: %v", err)
	}

	// 2a. Proof of root cause: non-deferred pre-proxy header + Go backend response duplicates headers.
	nonDeferredProxy := httputil.NewSingleHostReverseProxy(upstreamURL)
	preProxyDupSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		nonDeferredProxy.ServeHTTP(w, r)
	}))
	defer preProxyDupSrv.Close()
	{
		resp := doReq(t, preProxyDupSrv.URL, http.MethodGet, "/api/platforms?schema_version=1.0", "198.51.100.10")
		defer resp.Body.Close()
		if got := len(resp.Header.Values("Cache-Control")); got != 2 {
			t.Fatalf("pre-proxy non-deferred reproduction expected 2 Cache-Control headers, got %d (%q)", got, resp.Header.Values("Cache-Control"))
		}
		if got := len(resp.Header.Values("X-Content-Type-Options")); got != 2 {
			t.Fatalf("pre-proxy non-deferred reproduction expected 2 X-Content-Type-Options headers, got %d (%q)", got, resp.Header.Values("X-Content-Type-Options"))
		}
	}

	// 2b. Deferred header replacement (matching Caddy `>`): collapses duplicates to strictly 1 header
	//     across proxied Go responses (200, 400, 401, 404, 429, and 503). Note: Caddy-generated
	//     reverse_proxy transport errors (502) unwind to handle_errors rather than deferred route headers.
	deferredProxy := httputil.NewSingleHostReverseProxy(upstreamURL)
	deferredSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Simulate an outer ingress/access snippet pre-setting headers before reverse_proxy:
		// deferred overwrite must still produce a single canonical value per header.
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		dw := &deferredHeaderWriter{
			ResponseWriter: w,
			deferred: map[string]string{
				"Cache-Control":          "no-store",
				"X-Content-Type-Options": "nosniff",
			},
		}
		deferredProxy.ServeHTTP(dw, r)
	}))
	defer deferredSrv.Close()

	proxyCases := []struct {
		name       string
		method     string
		path       string
		ip         string
		omitEdge   bool
		wantStatus int
	}{
		{"platforms_200", http.MethodGet, "/api/platforms?schema_version=1.0", "198.51.100.21", false, http.StatusOK},
		{"parse_invalid_400", http.MethodGet, "/api/parse?schema_version=1.0&url=not-a-valid-url", "198.51.100.22", false, http.StatusBadRequest},
		{"parse_ratelimit_429", http.MethodGet, "/api/parse?schema_version=1.0&url=not-a-valid-url", "198.51.100.22", false, http.StatusTooManyRequests},
		{"stats_unauth_401", http.MethodGet, "/api/stats?schema_version=1.0", "198.51.100.23", false, http.StatusUnauthorized},
		{"unknown_route_404", http.MethodGet, "/api/does-not-exist", "198.51.100.24", false, http.StatusNotFound},
		{"missing_edge_key_503", http.MethodGet, "/api/parse?schema_version=1.0&url=https://example.com", "198.51.100.25", true, http.StatusServiceUnavailable},
	}
	for _, tc := range proxyCases {
		t.Run("reverse_proxy_deferred/"+tc.name, func(t *testing.T) {
			req, err := http.NewRequest(tc.method, deferredSrv.URL+tc.path, nil)
			if err != nil {
				t.Fatalf("NewRequest: %v", err)
			}
			if !tc.omitEdge {
				req.Header.Set(edgeHeader, testEdgeKey)
				req.Header.Set(clientHeader, tc.ip)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("Do %s %s: %v", tc.method, tc.path, err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.wantStatus)
			}
			checkSingleSecurityHeaders(t, "reverse_proxy_deferred/"+tc.name, resp)
		})
	}
}

type deferredHeaderWriter struct {
	http.ResponseWriter
	deferred map[string]string
	wrote    bool
}

func (d *deferredHeaderWriter) WriteHeader(code int) {
	if !d.wrote {
		for k, v := range d.deferred {
			d.ResponseWriter.Header().Set(k, v)
		}
		d.wrote = true
	}
	d.ResponseWriter.WriteHeader(code)
}

func (d *deferredHeaderWriter) Write(p []byte) (int, error) {
	if !d.wrote {
		d.WriteHeader(http.StatusOK)
	}
	return d.ResponseWriter.Write(p)
}
