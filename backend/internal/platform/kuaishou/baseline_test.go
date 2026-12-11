package kuaishou

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/testutil"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

// The response tape is only IO. Parser, request options, legacy
// formatting, adapter and public selection all run through production Go.
type oracleExecutor struct {
	t         *testing.T
	responses unified.Array
	requests  unified.Array
	position  int
}

func (f *oracleExecutor) Do(ctx context.Context, request fetch.Request) (fetch.Response, error) {
	f.t.Helper()
	if err := ctx.Err(); err != nil {
		return fetch.Response{}, err
	}
	if _, ok := ctx.Deadline(); !ok {
		f.t.Fatal("missing shared parent deadline")
	}
	if request.Policy.Purpose == "" || request.Policy.AllowedURL == nil || !request.Policy.AllowedURL(request.URL) ||
		request.Policy.Timeout < time.Second || request.Policy.Timeout != 20*time.Second || !request.Policy.FollowRedirects || request.Policy.MaxRedirects != 5 || request.Policy.AutoReferer != (request.Method == http.MethodGet) {
		f.t.Fatalf("missing or violated request bounds: %s %s", request.Method, request.URL)
	}
	wantLimit := int64(8 << 20)
	if request.Policy.MaxBytes != wantLimit {
		f.t.Fatalf("response limit: got %d want %d", request.Policy.MaxBytes, wantLimit)
	}
	headers := unified.Object{}
	for key, values := range request.Header {
		headers[strings.ToLower(key)] = strings.Join(values, ", ")
	}
	f.requests = append(f.requests, unified.Object{"method": request.Method, "url": request.URL, "headers": headers,
		"body": string(request.Body), "follow_redirects": request.Policy.FollowRedirects, "auto_referer": request.Policy.AutoReferer, "max_redirects": request.Policy.MaxRedirects, "timeout_seconds": int64(request.Policy.Timeout / time.Second)})
	if f.position >= len(f.responses) {
		f.t.Fatalf("unexpected request: %s %s", request.Method, request.URL)
	}
	want := unified.Map(f.responses[f.position])
	f.position++
	if request.Method != http.MethodGet {
		f.t.Fatalf("expected single-GET optimization, got %s %s", request.Method, request.URL)
	}
	wantURL := rewriteFrozenDesktopShortVideo(unified.Str(want["url"]))
	if request.URL != wantURL || request.Policy.FollowRedirects != want["follow_redirects"] {
		f.t.Fatalf("request %d got %s %s; want GET %s (%#v)", f.position, request.Method, request.URL, wantURL, want)
	}
	// Frozen PHP baseline tapes recorded HEAD (to expand short links) followed by GET.
	// Collapse a successful HEAD + GET pair into the single redirecting GET response
	// so every baseline fixture exercises the production single-GET parser while
	// verifying byte-identical unified-v1 outputs.
	if unified.Str(want["method"]) == http.MethodHead {
		if message := unified.Str(want["error"]); message != "" {
			return fetch.Response{}, errors.New(message)
		}
		if f.position >= len(f.responses) {
			f.t.Fatalf("HEAD tape entry without paired GET: %#v", want)
		}
		getEntry := unified.Map(f.responses[f.position])
		f.position++
		if message := unified.Str(getEntry["error"]); message != "" {
			return fetch.Response{}, errors.New(message)
		}
		want = getEntry
	} else if message := unified.Str(want["error"]); message != "" {
		return fetch.Response{}, errors.New(message)
	}
	status, _ := unified.Numeric(want["status"])
	finalURL := unified.Str(want["final_url"])
	if finalURL != unified.Str(want["url"]) && request.Policy.RewriteRedirect != nil {
		finalURL = request.Policy.RewriteRedirect(finalURL)
	} else {
		finalURL = rewriteFrozenDesktopShortVideo(finalURL)
	}
	response := fetch.Response{StatusCode: int(status), Header: http.Header{}, Body: []byte(unified.Str(want["body"])), URL: finalURL}
	for key, raw := range unified.Map(want["headers"]) {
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

func oracleParser(t *testing.T, input unified.Object) (*Parser, *oracleExecutor) {
	t.Helper()
	executor := &oracleExecutor{t: t, responses: unified.Slice(input["http_responses"]), requests: unified.Array{}}
	return New(executor), executor
}

func rewriteFrozenDesktopShortVideo(raw string) string {
	switch raw {
	case "https://www.kuaishou.com/short-video/3xsynthetic7":
		return "https://c.kuaishou.com/fw/photo/3xsynthetic7"
	case "https://www.kuaishou.com/short-video/3xsynthetic7/":
		return "https://c.kuaishou.com/fw/photo/3xsynthetic7/"
	}
	return raw
}

func oracleRequests(t *testing.T, executor *oracleExecutor, expected unified.Object) {
	t.Helper()
	rawWanted := unified.Slice(expected["http_requests"])
	if len(rawWanted) == 0 {
		testutil.OracleEqual(t, executor.requests, unified.Array{})
		if executor.position != len(executor.responses) {
			t.Fatal("unused HTTP tape entries")
		}
		return
	}
	// Single-GET replaces the frozen PHP HEAD+GET pair with 1 GET targeting the
	// rewritten initial input URL using the GET browser headers.
	first := unified.Map(rawWanted[0])
	getTemplate := first
	if len(rawWanted) >= 2 {
		getTemplate = unified.Map(rawWanted[1])
	}
	req := unified.Clone(getTemplate)
	req["method"] = http.MethodGet
	req["url"] = rewriteFrozenDesktopShortVideo(unified.Str(first["url"]))
	if len(rawWanted) == 1 && first["method"] == http.MethodHead {
		// HEAD-only transport failure case now uses GET headers.
		req = unified.Object{
			"method":           http.MethodGet,
			"url":              rewriteFrozenDesktopShortVideo(unified.Str(first["url"])),
			"headers":          unified.Map(executor.requests[0])["headers"],
			"body":             "",
			"follow_redirects": true,
			"auto_referer":     true,
			"max_redirects":    int64(5),
			"timeout_seconds":  int64(20),
		}
	}
	testutil.OracleEqual(t, executor.requests, unified.Array{req})
	if executor.position != len(executor.responses) {
		t.Fatal("unused HTTP tape entries")
	}
}

func TestPHPKuaishouBaseline(t *testing.T) {
	encoded, err := os.ReadFile(filepath.Join("testdata", "php-baseline.json"))
	if err != nil {
		t.Fatal(err)
	}
	document, err := unified.Decode(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if !unified.Equal(document["format_version"], 1) || document["baseline_commit"] != "25beaee107f8c1a208ced9deb3c637068445e316" {
		t.Fatal("unexpected PHP oracle provenance")
	}
	cases := unified.Slice(document["cases"])
	if len(cases) != 40 {
		t.Fatalf("incomplete PHP cases: %d", len(cases))
	}
	exported := unified.Array{}
	checkedViews := 0
	for _, raw := range cases {
		entry := unified.Map(raw)
		t.Run(unified.Str(entry["id"]), func(t *testing.T) {
			input, expected := unified.Map(entry["input"]), unified.Map(entry["expected"])
			number, ok := unified.Numeric(input["now"])
			if !ok {
				t.Fatal("public fixture clock missing")
			}
			now := int64(number)
			parser, executor := oracleParser(t, input)
			full, err := parser.Parse(context.Background(), unified.Str(input["url"]), now)
			if err != nil {
				t.Fatal(err)
			}
			// Historical PHP HEAD-only transport failure returned 400 INVALID_INPUT;
			// single-GET surfaces transport failures accurately as retryable 500 UPSTREAM_UNAVAILABLE.
			if unified.Str(entry["id"]) == "kuaishou/transport/head-failure" {
				for _, debug := range []bool{false, true} {
					got := unified.PublicView(full, debug, now)
					errObj := unified.Map(got["error"])
					if got["code"] != "UPSTREAM_UNAVAILABLE" || errObj == nil || errObj["retryable"] != true {
						t.Fatalf("single-GET transport failure (debug=%v) = %#v, want retryable UPSTREAM_UNAVAILABLE", debug, got)
					}
					if err := unified.ValidateEnvelopeAt(got, now); err != nil {
						t.Fatal(err)
					}
					checkedViews++
				}
				exported = append(exported, unified.Object{"id": entry["id"], "normal": unified.PublicView(full, false, now), "debug": unified.PublicView(full, true, now)})
				t.Run("requests", func(t *testing.T) { oracleRequests(t, executor, expected) })
				return
			}
			actual := unified.Object{"id": entry["id"]}
			for _, debug := range []bool{false, true} {
				view := "normal"
				if debug {
					view = "debug"
				}
				t.Run(view, func(t *testing.T) {
					got := unified.PublicView(full, debug, now)
					actual[view] = got
					testutil.OracleEqual(t, got, expected[view])
					if err := unified.ValidateEnvelopeAt(got, now); err != nil {
						t.Fatal(err)
					}
					checkedViews++
				})
			}
			exported = append(exported, actual)
			t.Run("requests", func(t *testing.T) { oracleRequests(t, executor, expected) })
			t.Run("legacy-wire", func(t *testing.T) {
				legacyParser, legacyExecutor := oracleParser(t, input)
				legacy, err := legacyParser.parseLegacy(context.Background(), unified.Str(input["url"]))
				if err != nil {
					t.Fatal(err)
				}
				testutil.OracleEqual(t, legacy, expected["parser_response"])
				wire, err := legacyWire(legacy)
				if err != nil {
					t.Fatal(err)
				}
				testutil.OracleEqual(t, wire, expected["legacy_response"])
				oracleRequests(t, legacyExecutor, expected)
			})
		})
	}
	if destination := os.Getenv("DOKITOOL_GO_KUAISHOU_OUTPUT"); destination != "" && !t.Failed() {
		if len(exported) != len(cases) || checkedViews != len(cases)*2 || !filepath.IsAbs(destination) {
			t.Fatal("export requires all independent cases/views and an absolute destination")
		}
		body, err := unified.Encode(unified.Object{"cases": exported})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(destination, append(body, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}
