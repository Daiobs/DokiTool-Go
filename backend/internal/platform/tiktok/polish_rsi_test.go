package tiktok

import (
	"bytes"
	"context"
	"net/http"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestTikTokLoginRedirectAndLargeWAFMapToUpstreamBlocked(t *testing.T) {
	t.Parallel()
	const sampleURL = "https://www.tiktok.com/@creator/video/7123456789012345678"

	t.Run("302_login_redirect_is_upstream_blocked", func(t *testing.T) {
		p := New(&stubExecutor{fn: func(_ context.Context, _ fetch.Request, _ fetch.Policy) (fetch.Response, error) {
			return fetch.Response{
				StatusCode: http.StatusFound,
				Header:     http.Header{"Location": {"https://www.tiktok.com/login?redirect_url=abc"}},
			}, nil
		}})
		out, err := p.Parse(context.Background(), sampleURL, 1762300800)
		if err != nil {
			t.Fatalf("Parse returned error: %v", err)
		}
		if got := unified.Str(out["code"]); got != "UPSTREAM_BLOCKED" {
			t.Fatalf("code = %q, want UPSTREAM_BLOCKED (payload=%+v)", got, out)
		}
	})

	t.Run("large_slardar_waf_body_detected", func(t *testing.T) {
		largeWAF := append([]byte("<html><head><script>window._wafchallengeid='abc'</script></head><body>"), bytes.Repeat([]byte("x"), maxWAFBodyInspectSize+4096)...)
		if !isSlardarWAF(http.StatusOK, largeWAF) {
			t.Fatal("expected isSlardarWAF to detect >16KiB challenge shell")
		}
	})

	t.Run("direct_cdn_url_accepted_without_302_hop", func(t *testing.T) {
		calls := 0
		p := New(&stubExecutor{fn: func(_ context.Context, _ fetch.Request, _ fetch.Policy) (fetch.Response, error) {
			calls++
			return fetch.Response{}, nil
		}})
		directCDN := "https://v16-webapp-prime.tiktokcdn.com/video/tos/useast2a/tos-useast2a-ve-0068/direct.mp4"
		if got := findPlayRedirectURL([]string{directCDN}); got != directCDN {
			t.Fatalf("findPlayRedirectURL = %q, want %q", got, directCDN)
		}
		resolved, ok := p.resolveSinglePlay302(context.Background(), directCDN)
		if !ok || resolved != directCDN || calls != 0 {
			t.Fatalf("resolveSinglePlay302 = (%q, %v, calls=%d), want (%q, true, 0)", resolved, ok, calls, directCDN)
		}
	})
}
