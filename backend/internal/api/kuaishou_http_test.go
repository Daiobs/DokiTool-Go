package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/kuaishou"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

// Substitute only upstream IO. Every request
// still uses the real catalog, Kuaishou parser, adapter and public HTTP handler.
type kuaishouHTTPFixtureTape struct {
	t                   *testing.T
	responses, requests unified.Array
	next                int
}

func (f *kuaishouHTTPFixtureTape) Do(ctx context.Context, request fetch.Request) (fetch.Response, error) {
	f.t.Helper()
	if err := ctx.Err(); err != nil {
		return fetch.Response{}, err
	}
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) <= 0 || time.Until(deadline) > 20*time.Second {
		f.t.Fatal("Kuaishou HTTP request lost its shared 20-second deadline")
	}
	if f.next >= len(f.responses) || f.next >= len(f.requests) {
		f.t.Fatalf("unexpected Kuaishou request: %s %s", request.Method, request.URL)
	}
	if request.Method != http.MethodGet {
		f.t.Fatalf("expected single-GET optimization, got %s %s", request.Method, request.URL)
	}
	firstResponse := unified.Map(f.responses[f.next])
	firstRequest := unified.Clone(unified.Map(f.requests[f.next]))
	wantResponse := firstResponse
	wantRequest := firstRequest
	// Collapse frozen PHP HEAD + GET pair into the single redirecting GET while
	// verifying identical GET browser headers, URL rewrites, and bounded policy.
	if unified.Str(firstResponse["method"]) == http.MethodHead {
		if f.next+1 < len(f.responses) && f.next+1 < len(f.requests) {
			wantResponse = unified.Map(f.responses[f.next+1])
			wantRequest = unified.Clone(unified.Map(f.requests[f.next+1]))
			wantRequest["url"] = rewriteFrozenKuaishouShortVideo(unified.Str(firstRequest["url"]))
			f.next += 2
		} else {
			// Historical HEAD-only transport failure case (1 tape entry).
			wantRequest = unified.Object{
				"method": http.MethodGet,
				"url":    rewriteFrozenKuaishouShortVideo(unified.Str(firstRequest["url"])),
			}
			f.next++
		}
	} else {
		wantRequest["url"] = rewriteFrozenKuaishouShortVideo(unified.Str(wantRequest["url"]))
		f.next++
	}
	if wantHeaders := unified.Map(wantRequest["headers"]); wantHeaders != nil {
		headers := unified.Object{}
		for key, values := range request.Header {
			headers[strings.ToLower(key)] = strings.Join(values, ", ")
		}
		kuaishouHTTPSameJSON(f.t, unified.Object{
			"method": request.Method, "url": request.URL, "headers": headers,
			"body": string(request.Body), "follow_redirects": request.Policy.FollowRedirects,
			"auto_referer": request.Policy.AutoReferer, "max_redirects": request.Policy.MaxRedirects,
			"timeout_seconds": int64(request.Policy.Timeout / time.Second),
		}, wantRequest)
	} else if request.URL != unified.Str(wantRequest["url"]) {
		f.t.Fatalf("single-GET URL = %q, want %q", request.URL, unified.Str(wantRequest["url"]))
	}
	if request.Policy.Timeout < time.Second || request.Policy.Timeout > 20*time.Second || request.Policy.Timeout%time.Second != 0 {
		f.t.Fatal("Kuaishou request timeout is not a bounded whole-second PHP budget")
	}
	wantResponseURL := rewriteFrozenKuaishouShortVideo(unified.Str(firstResponse["url"]))
	if request.URL != wantResponseURL || request.Policy.FollowRedirects != firstResponse["follow_redirects"] {
		f.t.Fatal("PHP request observation and upstream response tape disagree")
	}
	// Metadata authorization is independent from URLs returned to the browser.
	policy := request.Policy
	if policy.Purpose != "kuaishou-page" || policy.MaxBytes != 8<<20 || !policy.FollowRedirects || policy.MaxRedirects != 5 || !policy.AutoReferer || policy.AllowedURL == nil || !policy.AllowedURL(request.URL) {
		f.t.Fatalf("missing or violated kuaishou-page request policy")
	}
	for _, rejected := range []string{"https://example.invalid/private", "https://127.0.0.1/", "https://www.kuaishou.com:8080/", "https://user@www.kuaishou.com/"} {
		if policy.AllowedURL(rejected) {
			f.t.Fatalf("kuaishou-page authorizes an unrelated or invalid target: %s", rejected)
		}
	}
	if message := unified.Str(firstResponse["error"]); message != "" {
		return fetch.Response{}, errors.New(message)
	}
	if message := unified.Str(wantResponse["error"]); message != "" {
		return fetch.Response{}, errors.New(message)
	}
	status, ok := unified.Numeric(wantResponse["status"])
	if !ok {
		f.t.Fatal("upstream response status is missing")
	}
	finalURL := unified.Str(wantResponse["final_url"])
	if finalURL != unified.Str(wantResponse["url"]) && policy.RewriteRedirect != nil {
		finalURL = policy.RewriteRedirect(finalURL)
	} else {
		finalURL = rewriteFrozenKuaishouShortVideo(finalURL)
	}
	response := fetch.Response{StatusCode: int(status), Header: http.Header{}, Body: []byte(unified.Str(wantResponse["body"])), URL: finalURL}
	for key, raw := range unified.Map(wantResponse["headers"]) {
		if values := unified.Slice(raw); values != nil {
			for _, value := range values {
				response.Header.Add(key, unified.Str(value))
			}
		} else {
			response.Header.Set(key, unified.Str(raw))
		}
	}
	return response, nil
}

func rewriteFrozenKuaishouShortVideo(raw string) string {
	switch raw {
	case "https://www.kuaishou.com/short-video/3xsynthetic7":
		return "https://c.kuaishou.com/fw/photo/3xsynthetic7"
	case "https://www.kuaishou.com/short-video/3xsynthetic7/":
		return "https://c.kuaishou.com/fw/photo/3xsynthetic7/"
	}
	return raw
}

func kuaishouHTTPFixtures(t *testing.T) []unified.Object {
	t.Helper()
	directory := filepath.Join("..", "platform", "kuaishou", "testdata")
	read := func(name string) unified.Object {
		body, err := os.ReadFile(filepath.Join(directory, name))
		if err != nil {
			t.Fatal(err)
		}
		value, err := unified.Decode(body)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	document, inputs := read("php-baseline.json"), read("inputs.json")
	if !unified.Equal(document["format_version"], 1) || document["baseline_commit"] != "25beaee107f8c1a208ced9deb3c637068445e316" || document["baseline_tree"] != "e4b9d40f5e6c12a86fff629c105553886b434dcd" {
		t.Fatal("unexpected fixed PHP Kuaishou oracle provenance")
	}
	cases, inputCases := unified.Slice(document["cases"]), unified.Slice(inputs["cases"])
	if len(cases) != 40 || len(inputCases) != len(cases) {
		t.Fatalf("incomplete Kuaishou HTTP fixtures: baseline=%d inputs=%d", len(cases), len(inputCases))
	}
	seen := map[string]bool{}
	fixtures := make([]unified.Object, 0, len(cases))
	for index, value := range cases {
		fixture, source := unified.Map(value), unified.Map(inputCases[index])
		id := unified.Str(fixture["id"])
		if id == "" || seen[id] || id != source["id"] {
			t.Fatal("missing, duplicate or reordered Kuaishou fixture identity")
		}
		seen[id] = true
		kuaishouHTTPSameJSON(t, fixture["input"], source["input"])
		fixtures = append(fixtures, fixture)
	}
	return fixtures
}

func kuaishouHTTPSameJSON(t *testing.T, got, want any) {
	t.Helper()
	if !unified.Equal(got, want) {
		actual, _ := unified.Encode(got)
		expected, _ := unified.Encode(want)
		t.Fatalf("Kuaishou HTTP JSON differs:\ngot:  %s\nwant: %s", actual, expected)
	}
}

func kuaishouHTTPRequestPath(fixture unified.Object, route, view, itemID string) string {
	query := url.Values{"schema_version": {"1.0"}, "url": {unified.Str(unified.Map(fixture["input"])["url"])}}
	if view == "debug" {
		query.Set("debug", "1")
	}
	if route == "resolve" {
		query.Set("item_id", itemID)
	}
	return "/api/" + route + "?" + query.Encode()
}

func kuaishouFixtureHTTP(t *testing.T, fixture unified.Object, path string) unified.Object {
	t.Helper()
	input, expected := unified.Map(fixture["input"]), unified.Map(fixture["expected"])
	tape := &kuaishouHTTPFixtureTape{t: t, responses: unified.Slice(input["http_responses"]), requests: unified.Slice(expected["http_requests"])}
	now, ok := unified.Numeric(input["now"])
	if !ok || now != 1793361600 {
		t.Fatal("unexpected fixed public clock")
	}
	registry, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	// Kuaishou direct sources do not need a production media-signing secret.
	handler, err := New(registry, map[string]Adapter{"kuaishou": kuaishou.New(tape)}, func() time.Time { return time.Unix(int64(now), 0) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
	if tape.next != len(tape.responses) || tape.next != len(tape.requests) {
		t.Fatalf("unused Kuaishou upstream fixture: consumed %d, responses %d, PHP requests %d", tape.next, len(tape.responses), len(tape.requests))
	}
	for header, want := range map[string]string{"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": ""} {
		if got := w.Header().Get(header); got != want {
			t.Fatalf("%s: got %q, want %q", header, got, want)
		}
	}
	payload, err := unified.Decode(w.Body.Bytes())
	if err != nil {
		t.Fatalf("Kuaishou HTTP response is not exactly one JSON object: %v", err)
	}
	return unified.Object{"status": w.Code, "payload": payload}
}

func kuaishouHTTPExpected(fixture unified.Object, view string) unified.Object {
	return unified.Clone(unified.Map(unified.Map(fixture["expected"])[view]))
}

func kuaishouHTTPExpectedStatus(t *testing.T, payload unified.Object) int {
	t.Helper()
	// Fixed PHP snapEnvelopeStatus mapping, independent of the Go handler's
	// Status function and of the individual upstream HTTP response status.
	statuses := map[string]int{
		"OK": 200, "INVALID_INPUT": 400, "UNSUPPORTED_PLATFORM": 400,
		"NO_MEDIA": 404, "CONTENT_UNAVAILABLE": 404, "UPSTREAM_BLOCKED": 403,
		"RATE_LIMITED": 429, "UPSTREAM_TIMEOUT": 504, "SERVICE_NOT_CONFIGURED": 503,
		"INTERNAL_ERROR": 500, "UPSTREAM_INVALID_RESPONSE": 502, "UPSTREAM_UNAVAILABLE": 502,
	}
	status, ok := statuses[unified.Str(payload["code"])]
	if !ok {
		t.Fatal("unknown frozen PHP envelope status")
	}
	return status
}

func TestKuaishouHTTPParsePHPFixtures(t *testing.T) {
	for _, fixture := range kuaishouHTTPFixtures(t) {
		for _, view := range []string{"normal", "debug"} {
			t.Run(unified.Str(fixture["id"])+"/"+view, func(t *testing.T) {
				want := kuaishouHTTPExpected(fixture, view)
				got := kuaishouFixtureHTTP(t, fixture, kuaishouHTTPRequestPath(fixture, "parse", view, ""))
				// Single-GET reports transport connection failures as retryable HTTP 502 UPSTREAM_UNAVAILABLE
				// rather than PHP's historical HEAD-only 400 INVALID_INPUT.
				if unified.Str(fixture["id"]) == "kuaishou/transport/head-failure" {
					payload := unified.Map(got["payload"])
					errObj := unified.Map(payload["error"])
					if got["status"] != http.StatusBadGateway || payload["code"] != "UPSTREAM_UNAVAILABLE" || errObj == nil || errObj["retryable"] != true {
						t.Fatalf("single-GET transport failure = %#v, want 502 retryable UPSTREAM_UNAVAILABLE", got)
					}
					return
				}
				kuaishouHTTPSameJSON(t, got, unified.Object{"status": kuaishouHTTPExpectedStatus(t, want), "payload": want})
			})
		}
	}
}

func TestKuaishouHTTPResolvePHPFixtures(t *testing.T) {
	for _, fixture := range kuaishouHTTPFixtures(t) {
		for _, view := range []string{"normal", "debug"} {
			frozen := kuaishouHTTPExpected(fixture, view)
			if frozen["code"] != "OK" {
				continue
			}
			items := unified.Slice(unified.Map(frozen["data"])["items"])
			if len(items) == 0 {
				t.Fatal("successful frozen Kuaishou response has no media item")
			}
			for _, value := range items {
				item := unified.Map(value)
				itemID := unified.Str(item["id"])
				if itemID == "" || (item["state"] != nil && item["state"] != "ready") {
					t.Fatal("frozen Kuaishou item is not resolvable")
				}
				t.Run(unified.Str(fixture["id"])+"/"+view+"/"+itemID, func(t *testing.T) {
					got := kuaishouFixtureHTTP(t, fixture, kuaishouHTTPRequestPath(fixture, "resolve", view, itemID))
					want := unified.Clone(frozen)
					// PHP resolve changes only this pointer; complete item and
					// variant inventories, metadata and stable IDs remain exact.
					unified.Map(want["data"])["default_item_id"] = itemID
					kuaishouHTTPSameJSON(t, got, unified.Object{"status": http.StatusOK, "payload": want})
				})
			}
		}
	}
}

func TestKuaishouHTTPResolveMissingItem(t *testing.T) {
	const missing = "__missing_kuaishou_item__"
	for _, fixture := range kuaishouHTTPFixtures(t) {
		for _, view := range []string{"normal", "debug"} {
			frozen := kuaishouHTTPExpected(fixture, view)
			if frozen["code"] != "OK" {
				continue
			}
			for _, value := range unified.Slice(unified.Map(frozen["data"])["items"]) {
				if unified.Map(value)["id"] == missing {
					t.Fatal("missing-item sentinel occurs in the frozen response")
				}
			}
			t.Run(unified.Str(fixture["id"])+"/"+view, func(t *testing.T) {
				got := kuaishouFixtureHTTP(t, fixture, kuaishouHTTPRequestPath(fixture, "resolve", view, missing))
				want := unified.Object{"schema_version": "1.0", "code": "CONTENT_UNAVAILABLE", "error": unified.Object{"code": "CONTENT_UNAVAILABLE", "message": "请求的媒体条目暂时不可用"}}
				kuaishouHTTPSameJSON(t, got, unified.Object{"status": http.StatusNotFound, "payload": want})
			})
		}
	}
}

type nv05ExecFunc func(context.Context, fetch.Request) (fetch.Response, error)

func (f nv05ExecFunc) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	return f(ctx, req)
}

func TestKuaishouFragmentAndDefaultPortDoNotPoisonSharedParseCache(t *testing.T) {
	cat := loadCacheTestCatalog(t)
	const validInitHTML = `<html><script>window.INIT_STATE={"tusjoh1":{"photo":{"caption":"synthetic ok","coverUrls":[{"url":"https://tx2.a.kwimgs.com/cover.jpg"}],"mainMvUrls":[{"url":"https://txmov2.a.kwimgs.com/video.mp4"}],"width":720,"height":1280}}};</script></html>`
	const desktopApolloHTML = `<html><script>window.__APOLLO_STATE__={"defaultClient":{"VisionVideoDetailPhoto:3xsynthetic7":{"caption":"apollo","photoUrl":"https://txmov2.a.kwimgs.com/video.mp4","coverUrl":"https://tx2.a.kwimgs.com/cover.jpg"}}};</script></html>`

	var requestedURLs []string
	exec := nv05ExecFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
		requestedURLs = append(requestedURLs, req.URL)
		if strings.HasPrefix(req.URL, "https://c.kuaishou.com/fw/photo/3xsynthetic7") {
			return fetch.Response{StatusCode: http.StatusOK, URL: req.URL, Body: []byte(validInitHTML)}, nil
		}
		return fetch.Response{StatusCode: http.StatusOK, URL: req.URL, Body: []byte(desktopApolloHTML)}, nil
	})

	now := time.Unix(1793361600, 0).UTC()
	h, err := New(cat, map[string]Adapter{"kuaishou": kuaishou.New(exec)}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Request with #fragment must canonicalize before Kuaishou rewrite & never poison parseCache (NV-05).
	reqFrag := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.kuaishou.com/short-video/3xsynthetic7#testfrag"), nil)
	wFrag := httptest.NewRecorder()
	h.ServeHTTP(wFrag, reqFrag)
	if wFrag.Code != http.StatusOK {
		t.Fatalf("fragment request failed: HTTP %d body=%s", wFrag.Code, wFrag.Body.String())
	}
	if strings.Contains(wFrag.Body.String(), "#testfrag") {
		t.Fatalf("cached payload leaked unkeyed #fragment into response: %s", wFrag.Body.String())
	}
	if len(requestedURLs) == 0 || !strings.HasPrefix(requestedURLs[0], "https://c.kuaishou.com/fw/photo/3xsynthetic7") {
		t.Fatalf("expected canonical rewrite to c.kuaishou.com, got requestedURLs=%v", requestedURLs)
	}

	// 2. Canonical request and explicit :443 variant must both hit warm 200 OK cache (zero 404 poisoning).
	for _, raw := range []string{
		"https://www.kuaishou.com/short-video/3xsynthetic7",
		"https://www.kuaishou.com:443/short-video/3xsynthetic7",
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape(raw), nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK || w.Header().Get("X-DokiTool-Cache") != "hit" {
			t.Fatalf("expected warm 200 cache hit for %q, got HTTP %d cache=%q", raw, w.Code, w.Header().Get("X-DokiTool-Cache"))
		}
	}
}
