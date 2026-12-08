package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/ytgeneric"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

func testHandler(t *testing.T, adapter Adapter) *Handler {
	t.Helper()
	c, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	adapters := map[string]Adapter{}
	if adapter != nil {
		adapters["douyin"] = adapter
	}
	h, err := New(c, adapters, func() time.Time { return time.Unix(1793448000, 0) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func TestRouteContract(t *testing.T) {
	h := testHandler(t, nil)
	for _, test := range []struct {
		method, path string
		status       int
	}{
		{"GET", "/api/platforms?schema_version=1.0", 200}, {"GET", "/api/platforms", 409}, {"GET", "/api/platforms?schema_version=2.0", 409}, {"POST", "/api/platforms?schema_version=1.0", 405},
		{"GET", "/api/douyin", 410}, {"GET", "/api/short_videos", 410}, {"GET", "/api/ksjx", 410}, {"GET", "/api/bilibili", 410}, {"GET", "/api/xhsjx", 410}, {"GET", "/api/toutiao", 410},
		{"GET", "/backend/api/douyin/douyin.php", 404}, {"GET", "/api/%70arse?schema_version=1.0", 404}, {"GET", "/api/parse?schema_version=1.0", 400},
		{"GET", "/api/parse?schema_version=1.0&url=https://www.douyin.com/video/123", 503}, {"GET", "/api/parse?schema_version=1.0&url=https://www.douyin.com/video/123&platform=bilibili", 400},
		{"GET", "/api/parse?schema_version=1.0&url=https://www.douyin.com/video/123&url[]=bad", 400}, {"GET", "/api/parse?schema_version=1.0&url=https://www.douyin.com/video/123&platform[]=douyin", 400},
		{"GET", "/api/resolve?schema_version=1.0&url=https://www.douyin.com/video/123", 400}, {"GET", "/api/resolve?schema_version=1.0&url=https://www.douyin.com/video/123&item_id=target", 503},
	} {
		t.Run(test.method+test.path, func(t *testing.T) {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest(test.method, test.path, nil))
			if w.Code != test.status {
				t.Fatalf("status %d want %d: %s", w.Code, test.status, w.Body.String())
			}
			if w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Access-Control-Allow-Origin") != "" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatal("JSON headers differ")
			}
			if test.status == 405 && w.Header().Get("Allow") != "GET" {
				t.Fatal("method Allow missing")
			}
			if _, err := unified.Decode(w.Body.Bytes()); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestParseResolveKeepWholeWorkAndOpaqueIdentity(t *testing.T) {
	bytes, err := os.ReadFile("../../../docs/schema/unified-v1/examples/01-douyin-quality-and-cdn.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := unified.Decode(bytes)
	if err != nil {
		t.Fatal(err)
	}
	data := unified.Map(fixture["data"])
	items := unified.Slice(data["items"])
	second := unified.Clone(unified.Map(items[0]))
	second["id"] = "opaque-part/2"
	data["items"] = append(items, second)
	data["default_item_id"] = "dy-one"
	calls := 0
	h := testHandler(t, AdapterFunc(func(ctx context.Context, source string, now int64) (unified.Object, error) {
		calls++
		if source != "https://www.douyin.com/video/123?a=1%2F2&a=3+4" || now != 1793448000 {
			t.Fatal("source bytes or clock changed")
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("missing request deadline")
		}
		return unified.Clone(fixture), nil
	}))
	base := "schema_version=1.0&url=" + url.QueryEscape("分享 https://www.douyin.com/video/123?a=1%2F2&a=3+4，")
	for _, itemID := range []string{"", "opaque-part/2", "gone"} {
		path := "/api/parse?" + base
		if itemID != "" {
			path = "/api/resolve?" + base + "&item_id=" + url.QueryEscape(itemID)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if itemID == "gone" {
			if w.Code != 404 {
				t.Fatalf("missing identity guessed: %s", w.Body.String())
			}
			continue
		}
		if w.Code != 200 {
			t.Fatalf("valid response rejected: %s", w.Body.String())
		}
		out, _ := unified.Decode(w.Body.Bytes())
		work := unified.Map(out["data"])
		if len(unified.Slice(work["items"])) != 2 {
			t.Fatal("resolve dropped other items")
		}
		if itemID != "" && work["default_item_id"] != itemID {
			t.Fatal("resolve did not select requested item")
		}
	}
	if calls != 1 {
		t.Fatalf("expected 1 upstream call (non-bilibili /api/resolve reuses warm /api/parse cache), got %d", calls)
	}
}

func TestInvalidAdapterInventoryRejectedBeforeFiltering(t *testing.T) {
	h := testHandler(t, AdapterFunc(func(context.Context, string, int64) (unified.Object, error) {
		return unified.Object{"schema_version": "1.0", "code": "OK", "data": unified.Object{"platform": "douyin", "items": unified.Array{}}}, nil
	}))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/parse?schema_version=1.0&url=https://www.douyin.com/video/123", nil))
	if w.Code != 502 {
		t.Fatalf("unchecked payload published: %s", w.Body.String())
	}
}

func TestPublicMediaFailureKeepsStatus(t *testing.T) {
	raw, err := os.ReadFile("../../../docs/schema/unified-v1/examples/01-douyin-quality-and-cdn.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := unified.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	h := testHandler(t, AdapterFunc(func(context.Context, string, int64) (unified.Object, error) { return unified.Clone(fixture), nil }))
	h.publicMedia = func(context.Context, string, unified.Object, int64) (unified.Object, error) {
		return unified.ContractError("SERVICE_NOT_CONFIGURED", "Media config missing", false), nil
	}
	for _, path := range []string{"/api/parse?schema_version=1.0&url=https://www.douyin.com/video/123", "/api/resolve?schema_version=1.0&url=https://www.douyin.com/video/123&item_id=dy-one"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 503 {
			t.Errorf("media error status=%d body=%s", w.Code, w.Body.String())
		}
		payload, err := unified.Decode(w.Body.Bytes())
		if err != nil || payload["code"] != "SERVICE_NOT_CONFIGURED" {
			t.Fatal("media failure code lost")
		}
	}
}

func TestRemovedWeiboRelayRouteReturns404(t *testing.T) {
	h := testHandler(t, nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/media/weibo?ticket=opaque", nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("removed /api/media/weibo status=%d, want 404 (body=%s)", w.Code, w.Body.String())
	}
	payload, err := unified.Decode(w.Body.Bytes())
	if err != nil || payload["code"] != "NOT_FOUND" {
		t.Fatalf("unexpected 404 payload: %s", w.Body.String())
	}
}

func TestInputURLTruncatesAdjacentHanziAndFullwidthPunctuation(t *testing.T) {
	cases := []struct {
		input string
		want  string
	}{
		{
			input: "79 小红书发布了一篇笔记 http://xhslink.com/o/abc123XYZ，复制本条信息，打开【小红书】App查看精彩内容！",
			want:  "http://xhslink.com/o/abc123XYZ",
		},
		{
			input: "https://www.bilibili.com/video/BV1xx411c7mD【标题】",
			want:  "https://www.bilibili.com/video/BV1xx411c7mD",
		},
		{
			input: "https://www.bilibili.com/video/BV1xx411c7mD?p=2&vd_source=abc_123【标题】",
			want:  "https://www.bilibili.com/video/BV1xx411c7mD?p=2&vd_source=abc_123",
		},
		{
			input: "https://www.xiaohongshu.com/explore/66a1b2c3d4e5f6a7b8c9d0e1?xsec_token=ABc+123%2B_=-x&xsec_source=pc_feed，复制本条信息",
			want:  "https://www.xiaohongshu.com/explore/66a1b2c3d4e5f6a7b8c9d0e1?xsec_token=ABc+123%2B_=-x&xsec_source=pc_feed",
		},
		{
			input: "看这个视频https://v.douyin.com/iYabc123/复制此链接打开抖音",
			want:  "https://v.douyin.com/iYabc123/",
		},
		{
			input: "小红书好物分享 https://xhslink.com/a/abc123🔥快来围观",
			want:  "https://xhslink.com/a/abc123",
		},
		{
			input: "52 【笔记】 😆 https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7k=&xsec_source=pc_share😆",
			want:  "https://www.xiaohongshu.com/discovery/item/6a0d9ad20000000006037a46?source=webshare&xsec_token=AB0e8Y7k=&xsec_source=pc_share",
		},
		{
			input: "8.43 复制打开抖音\u200B https://v.douyin.com/iRNBho6u/\uFEFF\u2060 看看视频",
			want:  "https://v.douyin.com/iRNBho6u/",
		},
		{
			input: "https://x.com/user/status/1234567890すごい！",
			want:  "https://x.com/user/status/1234567890",
		},
		{
			input: "https://www.tiktok.com/@creator/video/7123456789012345678대박",
			want:  "https://www.tiktok.com/@creator/video/7123456789012345678",
		},
		{
			input: "Check (https://youtu.be/dQw4w9WgXcQ?t=10).",
			want:  "https://youtu.be/dQw4w9WgXcQ?t=10",
		},
		{
			input: "https://example.com/wiki/Video_(format)!!",
			want:  "https://example.com/wiki/Video_(format)",
		},
		{
			input: "https://www.xiaohongshu.com/discovery/item/69fc73730000000001a0367a1?",
			want:  "https://www.xiaohongshu.com/discovery/item/69fc73730000000001a0367a1",
		},
		{
			input: "https://vimeo.com/123456#t=10",
			want:  "https://vimeo.com/123456#t=10",
		},
	}
	for _, tc := range cases {
		if got := InputURL(tc.input); got != tc.want {
			t.Errorf("InputURL(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestPlatformErrorCodesDistinguishUnsupportedVsMismatch(t *testing.T) {
	h := testHandler(t, nil)
	cases := []struct {
		name     string
		query    url.Values
		wantCode string
	}{
		{
			name:     "unsupported-url-host",
			query:    url.Values{"schema_version": {"1.0"}, "url": {"https://example.com/video/123"}},
			wantCode: "UNSUPPORTED_PLATFORM",
		},
		{
			name:     "unknown-requested-platform",
			query:    url.Values{"schema_version": {"1.0"}, "url": {"https://www.douyin.com/video/123"}, "platform": {"vimeo"}},
			wantCode: "UNSUPPORTED_PLATFORM",
		},
		{
			name:     "platform-mismatch",
			query:    url.Values{"schema_version": {"1.0"}, "url": {"https://www.douyin.com/video/123"}, "platform": {"bilibili"}},
			wantCode: "INVALID_INPUT",
		},
		{
			name:     "malformed-not-a-url",
			query:    url.Values{"schema_version": {"1.0"}, "url": {"not a URL"}},
			wantCode: "INVALID_INPUT",
		},
		{
			name:     "userinfo-url-rejected-as-invalid-input",
			query:    url.Values{"schema_version": {"1.0"}, "url": {"https://user:pass@www.douyin.com/video/123"}},
			wantCode: "INVALID_INPUT",
		},
		{
			name:     "nonstandard-port-rejected-as-invalid-input",
			query:    url.Values{"schema_version": {"1.0"}, "url": {"https://www.douyin.com:8443/video/123"}},
			wantCode: "INVALID_INPUT",
		},
	}
	var unsupportedMsg, mismatchMsg string
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/parse?"+tc.query.Encode(), nil))
			if w.Code != http.StatusBadRequest {
				t.Fatalf("status=%d, want 400: %s", w.Code, w.Body.String())
			}
			payload, err := unified.Decode(w.Body.Bytes())
			if err != nil {
				t.Fatal(err)
			}
			if err := unified.ValidateEnvelopeAt(payload, 1793448000); err != nil {
				t.Fatalf("ValidateEnvelopeAt failed: %v", err)
			}
			if got := unified.Str(payload["code"]); got != tc.wantCode {
				t.Fatalf("code=%q, want %q (body=%s)", got, tc.wantCode, w.Body.String())
			}
			msg := unified.Str(unified.Map(payload["error"])["message"])
			if tc.name == "unsupported-url-host" {
				unsupportedMsg = msg
			}
			if tc.name == "platform-mismatch" {
				mismatchMsg = msg
			}
		})
	}
	if unsupportedMsg == "" || mismatchMsg == "" || unsupportedMsg == mismatchMsg {
		t.Fatalf("expected distinct error messages for unsupported platform (%q) vs mismatch (%q)", unsupportedMsg, mismatchMsg)
	}
}

type countingHTTPExecutor struct {
	calls int
}

func (e *countingHTTPExecutor) Do(_ context.Context, _ fetch.Request) (fetch.Response, error) {
	e.calls++
	return fetch.Response{}, nil
}

type countingDNSResolver struct {
	calls int
}

func (r *countingDNSResolver) LookupNetIP(_ context.Context, _, _ string) ([]netip.Addr, error) {
	r.calls++
	return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
}

func TestFBWatchLocalHintZeroOutboundAndNotFound404(t *testing.T) {
	t.Parallel()
	const now int64 = 1793448000

	dir := t.TempDir()
	invDir := filepath.Join(dir, "invocations")
	if err := os.MkdirAll(invDir, 0o755); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(dir, "yt-dlp")
	scriptBody := "#!/bin/sh\nset -eu\nmktemp \"" + invDir + "/inv.XXXXXX\" >/dev/null\necho 'ERROR: [Tumblr] 999999999: HTTP Error 404: Not Found' >&2\nexit 1\n"
	if err := os.WriteFile(scriptPath, []byte(scriptBody), 0o755); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(scriptBody))
	digest := hex.EncodeToString(sum[:])

	resolver := &countingDNSResolver{}
	httpExec := &countingHTTPExecutor{}
	baseEng, err := ytengine.New(ytengine.Config{
		BinaryPath:    scriptPath,
		AllowedHashes: map[string]string{digest: "yt-dlp"},
		Resolver:      resolver,
	})
	if err != nil || !baseEng.Enabled() {
		t.Fatalf("ytengine.New failed: %v", err)
	}

	c, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	fbSpec, _ := ytgeneric.LookupSite("facebook")
	tbSpec, _ := ytgeneric.LookupSite("tumblr")
	for _, entry := range []unified.Object{fbSpec.CatalogEntry(), tbSpec.CatalogEntry()} {
		if err := c.Register(entry); err != nil {
			t.Fatal(err)
		}
	}

	fbPolicy := ytgeneric.New(fbSpec, nil, nil)
	fbEng := baseEng.WithTargetPolicy(fbPolicy.AllowedTargetURL, fbPolicy.AllowedOutboundHost).WithExtractors(fbSpec.Extractors...)
	tbPolicy := ytgeneric.New(tbSpec, nil, nil)
	tbEng := baseEng.WithTargetPolicy(tbPolicy.AllowedTargetURL, tbPolicy.AllowedOutboundHost).WithExtractors(tbSpec.Extractors...)

	adapters := map[string]Adapter{
		"facebook": ytgeneric.NewWithResolver(fbSpec, fbEng, ytengine.NewSizeProber(httpExec, fbPolicy.MatchMediaURL), resolver),
		"tumblr":   ytgeneric.NewWithResolver(tbSpec, tbEng, nil, resolver),
	}
	h, err := New(c, adapters, func() time.Time { return time.Unix(now, 0) }, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1. fb.watch short links (and share text) return 400 INVALID_INPUT locally with actionable copy and 0 outbound calls.
	for _, rawInput := range []string{
		"https://fb.watch/vtkorrRM0p/",
		"看看这个视频 https://fb.watch/vv4KcJ16Ft/ 太好看了",
	} {
		q := url.Values{"schema_version": {"1.0"}, "url": {rawInput}}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/parse?"+q.Encode(), nil))
		if w.Code != http.StatusBadRequest {
			t.Fatalf("fb.watch(%q) status=%d, want 400: %s", rawInput, w.Code, w.Body.String())
		}
		payload, err := unified.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		if err := unified.ValidateEnvelopeAt(payload, now); err != nil {
			t.Fatalf("ValidateEnvelopeAt failed: %v", err)
		}
		errObj := unified.Map(payload["error"])
		msg := unified.Str(errObj["message"])
		if unified.Str(payload["code"]) != "INVALID_INPUT" || errObj["retryable"] == true || !strings.Contains(msg, "facebook.com 的完整视频链接") {
			t.Fatalf("unexpected fb.watch payload: %v", payload)
		}
		if httpExec.calls != 0 || resolver.calls != 0 || countInvocationMarkers(t, invDir) != 0 {
			t.Fatalf("fb.watch made outbound calls: http=%d dns=%d ytdlp=%d, want 0/0/0", httpExec.calls, resolver.calls, countInvocationMarkers(t, invDir))
		}
	}

	// 2. fb.watch is still recognized as facebook in catalog (mismatch when platform=douyin, NOT UNSUPPORTED_PLATFORM).
	mismatchQ := url.Values{"schema_version": {"1.0"}, "url": {"https://fb.watch/vtkorrRM0p/"}, "platform": {"douyin"}}
	wMismatch := httptest.NewRecorder()
	h.ServeHTTP(wMismatch, httptest.NewRequest(http.MethodGet, "/api/parse?"+mismatchQ.Encode(), nil))
	mismatchPayload, err := unified.Decode(wMismatch.Body.Bytes())
	if err != nil || wMismatch.Code != http.StatusBadRequest || unified.Str(mismatchPayload["code"]) != "INVALID_INPUT" {
		t.Fatalf("expected 400 INVALID_INPUT platform mismatch for fb.watch + platform=douyin, got status=%d body=%s", wMismatch.Code, wMismatch.Body.String())
	}

	// 3. Lookalike domains, subdomains, retired dailymotion/dai.ly domains, userinfo, and non-default ports are rejected with 0 outbound calls.
	for _, bad := range []struct {
		url      string
		wantCode string
	}{
		{"https://evilfb.watch/vtkorrRM0p/", "UNSUPPORTED_PLATFORM"},
		{"https://fb.watch.evil.com/vtkorrRM0p/", "UNSUPPORTED_PLATFORM"},
		{"https://www.fb.watch/vtkorrRM0p/", "UNSUPPORTED_PLATFORM"},
		{"https://sub.fb.watch/vtkorrRM0p/", "UNSUPPORTED_PLATFORM"},
		{"https://www.dailymotion.com/video/xbs7xfa", "UNSUPPORTED_PLATFORM"},
		{"https://dai.ly/xbs7xfa", "UNSUPPORTED_PLATFORM"},
		{"https://user:pass@fb.watch/vtkorrRM0p/", "INVALID_INPUT"},
		{"https://fb.watch:8080/vtkorrRM0p/", "INVALID_INPUT"},
		{"https://fb.watch:8443/vtkorrRM0p/", "INVALID_INPUT"},
	} {
		q := url.Values{"schema_version": {"1.0"}, "url": {bad.url}}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/parse?"+q.Encode(), nil))
		payload, err := unified.Decode(w.Body.Bytes())
		if err != nil || w.Code != http.StatusBadRequest || unified.Str(payload["code"]) != bad.wantCode {
			t.Fatalf("bad URL %q => status=%d code=%v, want 400 %s", bad.url, w.Code, payload["code"], bad.wantCode)
		}
		if httpExec.calls != 0 || resolver.calls != 0 || countInvocationMarkers(t, invDir) != 0 {
			t.Fatalf("bad URL %q made outbound calls: http=%d dns=%d ytdlp=%d", bad.url, httpExec.calls, resolver.calls, countInvocationMarkers(t, invDir))
		}
	}

	// 4. Non-existent ytgeneric post ("HTTP Error 404: Not Found") returns 404 CONTENT_UNAVAILABLE.
	tbQ := url.Values{"schema_version": {"1.0"}, "url": {"https://www.tumblr.com/blog/999999999"}}
	wTB := httptest.NewRecorder()
	h.ServeHTTP(wTB, httptest.NewRequest(http.MethodGet, "/api/parse?"+tbQ.Encode(), nil))
	if wTB.Code != http.StatusNotFound {
		t.Fatalf("tumblr non-existent post status=%d, want 404: %s", wTB.Code, wTB.Body.String())
	}
	tbPayload, err := unified.Decode(wTB.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if err := unified.ValidateEnvelopeAt(tbPayload, now); err != nil {
		t.Fatalf("tumblr 404 ValidateEnvelopeAt failed: %v", err)
	}
	tbErr := unified.Map(tbPayload["error"])
	if unified.Str(tbPayload["code"]) != "CONTENT_UNAVAILABLE" || tbErr["retryable"] == true {
		t.Fatalf("unexpected tumblr 404 payload: %v", tbPayload)
	}
}

func TestHandlerDefenseInDepthPlatformScopeAndStatsOwnerOnly(t *testing.T) {
	c := loadCacheTestCatalog(t)
	h, err := New(c, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			return makeSyntheticEnvelope("douyin", src, now, ""), nil
		}),
		"bilibili": AdapterFunc(func(_ context.Context, src string, now int64) (unified.Object, error) {
			return makeSyntheticEnvelope("bilibili", src, now, ""), nil
		}),
	}, func() time.Time { return time.Unix(1793448000, 0) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.SetYouTubeHelper(&countingYouTubeHelper{})

	tok := randomPrintableToken(t, 48)
	manifest := `{
		"keys": [{
			"id": "direct-friend",
			"role": "friend",
			"token_sha256": "` + sha256HexOf(tok) + `",
			"platforms": ["douyin"]
		}]
	}`
	reg, err := ParseAPIKeyRegistry([]byte(manifest), true, OwnerAuth{}, DefaultAdmissionConfig(), nil)
	if err != nil {
		t.Fatal(err)
	}
	friendKey := reg.byID["direct-friend"]
	ctx := withAuthenticatedKey(context.Background(), friendKey, false)

	// 1. Direct Handler.ServeHTTP(/api/stats) with non-owner role rejects with 403 FORBIDDEN and explicit retryable:false.
	wStats := httptest.NewRecorder()
	h.ServeHTTP(wStats, httptest.NewRequest(http.MethodGet, "/api/stats", nil).WithContext(ctx))
	if wStats.Code != http.StatusForbidden || !strings.Contains(wStats.Body.String(), `"FORBIDDEN"`) || !strings.Contains(wStats.Body.String(), "当前凭据无权访问统计接口") || !strings.Contains(wStats.Body.String(), `"retryable":false`) {
		t.Fatalf("direct /api/stats with friend role got %d %s", wStats.Code, wStats.Body.String())
	}

	// 2. Direct Handler.ServeHTTP(/api/parse) rejects disallowed bilibili with 403 FORBIDDEN and explicit retryable:false, and allows douyin with 200.
	wDisallowed := httptest.NewRecorder()
	h.ServeHTTP(wDisallowed, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.bilibili.com/video/BV1xx411c7mD"), nil).WithContext(ctx))
	if wDisallowed.Code != http.StatusForbidden || !strings.Contains(wDisallowed.Body.String(), `"FORBIDDEN"`) || !strings.Contains(wDisallowed.Body.String(), "当前凭据无权访问该平台") || !strings.Contains(wDisallowed.Body.String(), `"retryable":false`) {
		t.Fatalf("direct /api/parse disallowed bilibili got %d %s", wDisallowed.Code, wDisallowed.Body.String())
	}

	wYT := httptest.NewRecorder()
	h.ServeHTTP(wYT, httptest.NewRequest(http.MethodGet, "/api/youtube/context?schema_version=1.0", nil).WithContext(ctx))
	if wYT.Code != http.StatusForbidden || !strings.Contains(wYT.Body.String(), `"FORBIDDEN"`) || !strings.Contains(wYT.Body.String(), "当前凭据无权访问该平台") || !strings.Contains(wYT.Body.String(), `"retryable":false`) {
		t.Fatalf("direct /api/youtube/context disallowed got %d %s", wYT.Code, wYT.Body.String())
	}

	wAllowed := httptest.NewRecorder()
	h.ServeHTTP(wAllowed, httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.douyin.com/video/7100000000000000001"), nil).WithContext(ctx))
	if wAllowed.Code != http.StatusOK {
		t.Fatalf("direct /api/parse allowed douyin got %d %s", wAllowed.Code, wAllowed.Body.String())
	}
}

func TestSchemaVersion409MessageAnonymousVsAuthenticated(t *testing.T) {
	c := loadCacheTestCatalog(t)
	h, err := New(c, nil, func() time.Time { return time.Unix(1793448000, 0) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.SetYouTubeHelper(&countingYouTubeHelper{})

	const wantAnonMsg = "接口版本已更新，请等待当前下载结束后刷新页面"
	const wantAuthMsg = "请传入必需查询参数 schema_version=1.0（详见 docs/AGENT-API.md）"

	cases := []struct {
		method string
		target string
	}{
		{http.MethodGet, "/api/parse?url=https://www.douyin.com/video/123"},
		{http.MethodGet, "/api/parse?schema_version=2.0&url=https://www.douyin.com/video/123"},
		{http.MethodGet, "/api/resolve?url=https://www.douyin.com/video/123&item_id=v1"},
		{http.MethodGet, "/api/platforms"},
		{http.MethodGet, "/api/platforms?schema_version=9.9"},
		{http.MethodGet, "/api/youtube/context"},
		{http.MethodPost, "/api/youtube/finalize"},
	}

	for _, tc := range cases {
		// 1. Anonymous request MUST keep the exact legacy PHP-parity 409 message byte-for-byte.
		anonRec := httptest.NewRecorder()
		h.ServeHTTP(anonRec, httptest.NewRequest(tc.method, tc.target, strings.NewReader(`{}`)))
		if anonRec.Code != http.StatusConflict {
			t.Fatalf("anon %s %s status=%d, want 409", tc.method, tc.target, anonRec.Code)
		}
		anonEnv, err := unified.Decode(anonRec.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		if got := unified.Str(unified.Map(anonEnv["error"])["message"]); got != wantAnonMsg {
			t.Fatalf("anon %s %s 409 message = %q, want %q", tc.method, tc.target, got, wantAnonMsg)
		}

		// 2. Authenticated Bearer request receives the friendly AGENT-API guidance message.
		authReq := httptest.NewRequest(tc.method, tc.target, strings.NewReader(`{}`)).WithContext(WithOwnerRequest(context.Background()))
		authRec := httptest.NewRecorder()
		h.ServeHTTP(authRec, authReq)
		if authRec.Code != http.StatusConflict {
			t.Fatalf("auth %s %s status=%d, want 409", tc.method, tc.target, authRec.Code)
		}
		authEnv, err := unified.Decode(authRec.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		if got := unified.Str(unified.Map(authEnv["error"])["message"]); got != wantAuthMsg {
			t.Fatalf("auth %s %s 409 message = %q, want %q", tc.method, tc.target, got, wantAuthMsg)
		}
	}
}
