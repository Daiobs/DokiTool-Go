package xiaohongshu

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type requestFunc func(context.Context, fetch.Request) (fetch.Response, error)

func (f requestFunc) Do(ctx context.Context, request fetch.Request) (fetch.Response, error) {
	return f(ctx, request)
}

const controlledNote = `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"abc123":{"note":{"noteId":"abc123","type":"video","title":"Synthetic note","video":{"media":{"stream":{"h264":[{"masterUrl":"https://sns-video-qn.xhscdn.com/synthetic/720.mp4","width":1280,"height":720}]}},"consumer":{"originVideoKey":"synthetic/original"}}}}}}};</script>`

func TestXiaohongshuCancellationStopsPageAndProbeFallbacks(t *testing.T) {
	for _, phase := range []string{"before", "page", "probe"} {
		t.Run(phase, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			calls := 0
			executor := requestFunc(func(ctx context.Context, request fetch.Request) (fetch.Response, error) {
				calls++
				if phase == "page" || request.Policy.Purpose == "media-probe" {
					cancel()
					return fetch.Response{}, ctx.Err()
				}
				return fetch.Response{StatusCode: 200, URL: request.URL, Body: []byte(controlledNote)}, nil
			})
			if phase == "before" {
				cancel()
			}
			_, err := New(executor).Parse(ctx, "https://www.xiaohongshu.com/explore/abc123", 1793361600)
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("caller cancellation was masked: %v", err)
			}
			if want := map[string]int{"before": 0, "page": 1, "probe": 2}[phase]; calls != want {
				t.Fatalf("fallback continued after cancellation: %d requests, want %d", calls, want)
			}
		})
	}
}

func TestXiaohongshuOptionalProbeFailurePreservesVerifiedStreams(t *testing.T) {
	pages, probes := 0, 0
	executor := requestFunc(func(_ context.Context, request fetch.Request) (fetch.Response, error) {
		if request.Policy.Purpose == "media-probe" {
			probes++
			return fetch.Response{}, context.DeadlineExceeded
		}
		pages++
		return fetch.Response{StatusCode: http.StatusOK, URL: request.URL, Body: []byte(controlledNote)}, nil
	})
	legacy, err := NewWithClock(executor, func() time.Time { return time.Unix(100, 0) }).parseLegacy(context.Background(), "https://www.xiaohongshu.com/explore/abc123")
	if err != nil || legacy["code"] != 200 || pages != 1 || probes != 4 {
		t.Fatalf("optional enhancement replaced a usable page: pages=%d probes=%d legacy=%v err=%v", pages, probes, legacy, err)
	}
	candidates := unified.Slice(unified.Map(legacy["data"])["video_candidates"])
	if len(candidates) != 2 || unified.Map(candidates[0])["width"] != int64(1280) || unified.Map(candidates[0])["height"] != int64(720) {
		t.Fatal("upstream representation was lost after optional probe failure")
	}
	original := unified.Map(candidates[1])
	if original["width"] != nil || original["height"] != nil || len(unified.Slice(original["sources"])) != 4 {
		t.Fatal("unmeasured original inferred dimensions or lost its source candidates")
	}
}

func TestXiaohongshuPageRejectsUnapprovedRedirectWithoutFetchingIt(t *testing.T) {
	calls := 0
	executor := requestFunc(func(_ context.Context, request fetch.Request) (fetch.Response, error) {
		calls++
		if !strings.Contains(request.URL, "xiaohongshu.com") && !strings.Contains(request.URL, "rednote.com") {
			t.Fatal("foreign redirect reached transport")
		}
		return fetch.Response{StatusCode: 302, URL: request.URL, Header: http.Header{"Location": {"https://unapproved.example/private"}}}, nil
	})
	payload, err := New(executor).Parse(context.Background(), "https://www.xiaohongshu.com/explore/abc123", 1793361600)
	if err != nil || payload["code"] != "UPSTREAM_INVALID_RESPONSE" || calls != 2 {
		t.Fatalf("unexpected redirect result: %v %v calls=%d", payload, err, calls)
	}
}

func TestXiaohongshuMalformedConcatenatedImageCannotRecurse(t *testing.T) {
	if got := processImageURL("3https://sns-img-hw.xhscdn.com/example.jpg"); got != "" {
		t.Fatalf("malformed concatenated URL was retained: %q", got)
	}
}

// Rednote can explicitly return url:"" alongside usable rendition URLs.
// Keep those endpoints and their query bytes in image-list order, including
// the still half of a Live Photo; do not infer motion from image count.
func TestEmptyImageURLRetainsDeclaredRenditions(t *testing.T) {
	const first = "https://cdn.example/notes_pre_post/one!original?sig=a%2Bb&k=x+y"
	const second = "https://cdn.example/notes_pre_post/two!preview?sig=z"
	const motion = "https://media.example/motion.mp4"
	for _, live := range []bool{false, true} {
		stream := ""
		if live {
			stream = `,"stream":{"h264":[{"masterUrl":"` + motion + `"}]}`
		}
		html := `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"sample":{"note":{"noteId":"sample","type":"normal","imageList":[` +
			`{"url":"","urlDefault":"http://cdn.example/notes_pre_post/one!original?sig=a%2Bb&k=x+y","urlPre":"` + second + `"` + stream + `},` +
			`{"url":"","urlDefault":"","urlPre":"` + second + `"}]}}}}};</script>`
		executor := requestFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
			return fetch.Response{StatusCode: 200, URL: req.URL, Body: []byte(html)}, nil
		})
		work, err := New(executor).Parse(context.Background(), "https://www.xiaohongshu.com/explore/sample", 1793361600)
		if err != nil || work["code"] != "OK" {
			t.Fatalf("live=%t: expected media, got %v (%v)", live, work["code"], err)
		}
		data := unified.Map(work["data"])
		items := unified.Slice(data["items"])
		if len(items) != 2 || unified.Map(data["cover"])["url"] != first {
			t.Fatalf("live=%t: wrong cover or number of images", live)
		}
		for n, want := range []string{first, second} {
			item := unified.Map(items[n])
			variant := unified.Map(unified.Slice(item["variants"])[0])
			delivery := unified.Map(variant["delivery"])
			if live && n == 0 {
				if item["type"] != "live_photo" || delivery["kind"] != "pair" {
					t.Fatal("missing Live Photo pair")
				}
				resources := unified.Slice(delivery["resources"])
				if len(resources) != 2 {
					t.Fatal("missing still or motion")
				}
				motionFile := unified.Map(unified.Map(resources[1])["delivery"])
				if src := unified.Map(unified.Slice(motionFile["sources"])[0]); src["url"] != motion {
					t.Fatal("motion no longer belongs to the original still")
				}
				delivery = unified.Map(unified.Map(resources[0])["delivery"])
			} else if item["type"] != "image" {
				t.Fatalf("unexpected item type %v", item["type"])
			}
			if source := unified.Map(unified.Slice(delivery["sources"])[0]); source["url"] != want {
				t.Fatalf("live=%t: image %d lost its declared source", live, n)
			}
		}
	}
}

func TestMissingXsecTokenPromptsAppShareLink(t *testing.T) {
	p := New(requestFunc(func(_ context.Context, r fetch.Request) (fetch.Response, error) {
		return fetch.Response{
			StatusCode: 200,
			Body:       []byte(`<!doctype html><html><body><script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{}}}</script></body></html>`),
			URL:        r.URL,
		}, nil
	}))
	res, err := p.Parse(context.Background(), "https://www.xiaohongshu.com/explore/66a1b2c3d4e5f6a7b8c9d0e1", 1793361600)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := unified.Str(res["code"]); got != "INVALID_INPUT" {
		t.Fatalf("code = %q, want INVALID_INPUT (res=%+v)", got, res)
	}
	msg := unified.Str(unified.Map(res["error"])["message"])
	if !strings.Contains(msg, "App") || !strings.Contains(msg, "分享链接") {
		t.Fatalf("expected prompt to copy share link from App, got %q", msg)
	}
}

func TestShortLinkRedirectReusesLandingBodyOrFallsBack(t *testing.T) {
	const (
		now          int64 = 1793361600
		shortURL           = "https://xhslink.com/a/short01"
		aliasURL           = "https://xhs.com/a/short01"
		canonicalURL       = "https://www.xiaohongshu.com/explore/abc123?xsec_token=tok_valid&xsec_source=pc_feed"
		rednoteURL         = "https://www.rednote.com/explore/abc123?xsec_token=tok_valid&xsec_source=pc_feed"
		noteHTML           = `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"abc123":{"note":{"noteId":"abc123","type":"video","title":"Short-link note","video":{"media":{"stream":{"h264":[{"masterUrl":"https://sns-video-qn.xhscdn.com/synthetic/720.mp4","width":1280,"height":720}]}}}}}}}};</script>`
	)

	t.Run("200-landing-with-valid-initial-state-avoids-second-canonical-get", func(t *testing.T) {
		for _, input := range []string{shortURL, aliasURL} {
			var pageURLs []string
			p := New(requestFunc(func(_ context.Context, r fetch.Request) (fetch.Response, error) {
				if r.Policy.Purpose != "xiaohongshu-page" {
					t.Fatalf("unexpected purpose %q", r.Policy.Purpose)
				}
				pageURLs = append(pageURLs, r.URL)
				switch r.URL {
				case shortURL:
					return fetch.Response{
						StatusCode: http.StatusFound,
						Header:     http.Header{"Location": {canonicalURL}},
						URL:        r.URL,
					}, nil
				case canonicalURL:
					return fetch.Response{
						StatusCode: http.StatusOK,
						Body:       []byte(noteHTML),
						URL:        r.URL,
					}, nil
				default:
					t.Fatalf("unexpected redundant canonical page GET: %s", r.URL)
					return fetch.Response{}, nil
				}
			}))
			got, err := p.Parse(context.Background(), input, now)
			if err != nil {
				t.Fatalf("input=%s unexpected error: %v", input, err)
			}
			if unified.Str(got["code"]) != "OK" {
				t.Fatalf("input=%s expected code OK, got %v", input, got["code"])
			}
			if len(pageURLs) != 2 || pageURLs[0] != shortURL || pageURLs[1] != canonicalURL {
				t.Fatalf("input=%s expected exactly 1 canonical page fetch after 302 ([%s, %s]), got %v", input, shortURL, canonicalURL, pageURLs)
			}
		}
	})

	t.Run("200-landing-without-initial-state-falls-back-to-canonical-fetch", func(t *testing.T) {
		for _, landingBody := range []string{
			`<!doctype html><html><body><script>location.replace("/explore/abc123")</script></body></html>`,
			``,
			`<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{}}};</script>`,
		} {
			var pageURLs []string
			p := New(requestFunc(func(_ context.Context, r fetch.Request) (fetch.Response, error) {
				pageURLs = append(pageURLs, r.URL)
				switch r.URL {
				case shortURL:
					return fetch.Response{
						StatusCode: http.StatusFound,
						Header:     http.Header{"Location": {canonicalURL}},
						URL:        r.URL,
					}, nil
				case canonicalURL:
					return fetch.Response{
						StatusCode: http.StatusOK,
						Body:       []byte(landingBody),
						URL:        r.URL,
					}, nil
				case rednoteURL:
					return fetch.Response{
						StatusCode: http.StatusOK,
						Body:       []byte(noteHTML),
						URL:        r.URL,
					}, nil
				default:
					t.Fatalf("unexpected URL %s", r.URL)
					return fetch.Response{}, nil
				}
			}))
			got, err := p.Parse(context.Background(), shortURL, now)
			if err != nil || unified.Str(got["code"]) != "OK" {
				t.Fatalf("landingBody=%q expected fallback OK, got code=%v err=%v", landingBody, got["code"], err)
			}
			if len(pageURLs) != 3 || pageURLs[2] != rednoteURL {
				t.Fatalf("landingBody=%q expected fallback to %s, got %v", landingBody, rednoteURL, pageURLs)
			}
		}
	})

	t.Run("non-200-redirect-stop-falls-back-to-canonical-fetch", func(t *testing.T) {
		var pageURLs []string
		p := New(requestFunc(func(_ context.Context, r fetch.Request) (fetch.Response, error) {
			pageURLs = append(pageURLs, r.URL)
			switch r.URL {
			case shortURL:
				return fetch.Response{
					StatusCode: http.StatusFound,
					Header:     http.Header{"Location": {canonicalURL}},
					URL:        r.URL,
				}, nil
			case canonicalURL:
				// Simulate redirect chain stopping on a 302 without Location header.
				return fetch.Response{
					StatusCode: http.StatusFound,
					Body:       []byte(noteHTML),
					URL:        r.URL,
				}, nil
			case rednoteURL:
				return fetch.Response{
					StatusCode: http.StatusOK,
					Body:       []byte(noteHTML),
					URL:        r.URL,
				}, nil
			default:
				t.Fatalf("unexpected URL %s", r.URL)
				return fetch.Response{}, nil
			}
		}))
		got, err := p.Parse(context.Background(), shortURL, now)
		if err != nil || unified.Str(got["code"]) != "OK" {
			t.Fatalf("expected fallback OK after 302 stop, got code=%v err=%v", got["code"], err)
		}
		if len(pageURLs) != 3 || pageURLs[2] != rednoteURL {
			t.Fatalf("expected fallback to %s, got %v", rednoteURL, pageURLs)
		}
	})
}

func TestShortLinkSecondHopSecurityRedirectRetainsNoteURLAndMapsUpstreamBlocked(t *testing.T) {
	const (
		now          int64 = 1793361600
		shortURL           = "http://xhslink.com/o/6JXkFnl35ex"
		canonicalURL       = "https://www.xiaohongshu.com/discovery/item/abc123?xsec_token=tok%2Bvalid+1%3D&xsec_source=pc_share"
		rednoteURL         = "https://www.rednote.com/discovery/item/abc123?xsec_token=tok%2Bvalid+1%3D&xsec_source=pc_share"
		secRelPath         = "/404/sec_verify_token?redirectPath=https%3A%2F%2Fwww.xiaohongshu.com%2Fdiscovery%2Fitem%2Fabc123&error_code=300031&error_msg=sec"
		secXHSURL          = "https://www.xiaohongshu.com" + secRelPath
		secRednote         = "https://www.rednote.com" + secRelPath
		noteHTML           = `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"abc123":{"note":{"noteId":"abc123","type":"video","title":"Recovered via rednote","video":{"media":{"stream":{"h264":[{"masterUrl":"https://sns-video-qn.xhscdn.com/synthetic/720.mp4","width":1280,"height":720}]}}}}}}}};</script>`
	)

	t.Run("rednote-succeeds-after-xhs-second-hop-sec-redirect", func(t *testing.T) {
		var pageURLs []string
		p := New(requestFunc(func(_ context.Context, r fetch.Request) (fetch.Response, error) {
			pageURLs = append(pageURLs, r.URL)
			switch r.URL {
			case shortURL:
				return fetch.Response{
					StatusCode: http.StatusFound,
					Header:     http.Header{"Location": {canonicalURL}},
					URL:        r.URL,
				}, nil
			case canonicalURL:
				return fetch.Response{
					StatusCode: http.StatusFound,
					Header:     http.Header{"Location": {secRelPath}},
					URL:        r.URL,
				}, nil
			case secXHSURL:
				return fetch.Response{
					StatusCode: http.StatusNotFound,
					Body:       []byte(`<html><body>security block</body></html>`),
					URL:        r.URL,
				}, nil
			case rednoteURL:
				return fetch.Response{
					StatusCode: http.StatusOK,
					Body:       []byte(noteHTML),
					URL:        r.URL,
				}, nil
			default:
				t.Fatalf("unexpected request URL: %s", r.URL)
				return fetch.Response{}, nil
			}
		}))
		got, err := p.Parse(context.Background(), shortURL, now)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if unified.Str(got["code"]) != "OK" {
			t.Fatalf("expected OK when rednote succeeds, got %#v", got)
		}
		if title := unified.Str(unified.Map(got["data"])["title"]); title != "Recovered via rednote" {
			t.Fatalf("title = %q, want Recovered via rednote", title)
		}
		wantOrder := []string{shortURL, canonicalURL, secXHSURL, rednoteURL}
		if len(pageURLs) != len(wantOrder) {
			t.Fatalf("pageURLs = %v, want %v", pageURLs, wantOrder)
		}
		for i, want := range wantOrder {
			if pageURLs[i] != want {
				t.Fatalf("pageURLs[%d] = %q, want %q", i, pageURLs[i], want)
			}
		}
	})

	t.Run("both-hosts-blocked-returns-upstream-blocked-not-invalid-input", func(t *testing.T) {
		for _, rednoteMode := range []string{"sec-302-to-200", "sec-302-to-404", "direct-403"} {
			t.Run(rednoteMode, func(t *testing.T) {
				var pageURLs []string
				p := New(requestFunc(func(_ context.Context, r fetch.Request) (fetch.Response, error) {
					pageURLs = append(pageURLs, r.URL)
					switch r.URL {
					case shortURL:
						return fetch.Response{
							StatusCode: http.StatusFound,
							Header:     http.Header{"Location": {canonicalURL}},
							URL:        r.URL,
						}, nil
					case canonicalURL:
						return fetch.Response{
							StatusCode: http.StatusFound,
							Header:     http.Header{"Location": {secRelPath}},
							URL:        r.URL,
						}, nil
					case secXHSURL:
						return fetch.Response{
							StatusCode: http.StatusOK,
							Body:       []byte(`<html><body>sec page</body></html>`),
							URL:        r.URL,
						}, nil
					case rednoteURL:
						if rednoteMode == "direct-403" {
							return fetch.Response{StatusCode: http.StatusForbidden, URL: r.URL}, nil
						}
						return fetch.Response{
							StatusCode: http.StatusFound,
							Header:     http.Header{"Location": {secRelPath}},
							URL:        r.URL,
						}, nil
					case secRednote:
						st := http.StatusOK
						if rednoteMode == "sec-302-to-404" {
							st = http.StatusNotFound
						}
						return fetch.Response{
							StatusCode: st,
							Body:       []byte(`<html><body>rednote sec page</body></html>`),
							URL:        r.URL,
						}, nil
					default:
						t.Fatalf("unexpected request URL (already-blocked xhs must not be retried): %s", r.URL)
						return fetch.Response{}, nil
					}
				}))
				got, err := p.Parse(context.Background(), shortURL, now)
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				if err := unified.ValidateEnvelopeAt(got, now); err != nil {
					t.Fatalf("ValidateEnvelopeAt failed: %v", err)
				}
				if code := unified.Str(got["code"]); code != "UPSTREAM_BLOCKED" {
					t.Fatalf("code = %q, want UPSTREAM_BLOCKED (payload=%#v)", code, got)
				}
			})
		}
	})

	t.Run("direct-403-on-canonical-landing-skips-xhs-retry-and-falls-back-straight-to-rednote", func(t *testing.T) {
		for _, rednoteSucceeds := range []bool{true, false} {
			name := "rednote-200"
			if !rednoteSucceeds {
				name = "rednote-404-still-skips-xhs-retry"
			}
			t.Run(name, func(t *testing.T) {
				var pageURLs []string
				p := New(requestFunc(func(_ context.Context, r fetch.Request) (fetch.Response, error) {
					pageURLs = append(pageURLs, r.URL)
					switch r.URL {
					case shortURL:
						return fetch.Response{
							StatusCode: http.StatusFound,
							Header:     http.Header{"Location": {canonicalURL}},
							URL:        r.URL,
						}, nil
					case canonicalURL:
						return fetch.Response{
							StatusCode: http.StatusForbidden,
							Body:       []byte(`<html><body>403 forbidden</body></html>`),
							URL:        r.URL,
						}, nil
					case rednoteURL:
						if rednoteSucceeds {
							return fetch.Response{
								StatusCode: http.StatusOK,
								Body:       []byte(noteHTML),
								URL:        r.URL,
							}, nil
						}
						return fetch.Response{
							StatusCode: http.StatusNotFound,
							Body:       []byte(`<html><body>not found</body></html>`),
							URL:        r.URL,
						}, nil
					default:
						t.Fatalf("unexpected request URL: %s", r.URL)
						return fetch.Response{}, nil
					}
				}))
				got, err := p.Parse(context.Background(), shortURL, now)
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				// Exactly 1 request to shortURL + 1 request to xiaohongshu + 1 fallback request to rednote (no second xiaohongshu fetch!)
				wantOrder := []string{shortURL, canonicalURL, rednoteURL}
				if len(pageURLs) != len(wantOrder) {
					t.Fatalf("pageURLs = %v, want %v", pageURLs, wantOrder)
				}
				for i, want := range wantOrder {
					if pageURLs[i] != want {
						t.Fatalf("pageURLs[%d] = %q, want %q", i, pageURLs[i], want)
					}
				}
				if rednoteSucceeds {
					if unified.Str(got["code"]) != "OK" {
						t.Fatalf("expected OK when rednote succeeds, got %#v", got)
					}
				} else {
					if unified.Str(got["code"]) != "UPSTREAM_BLOCKED" {
						t.Fatalf("expected UPSTREAM_BLOCKED when xhs returned 403 and rednote failed, got %#v", got)
					}
				}
			})
		}
	})
}

func syntheticMP4WithDimensions(w, h uint16) []byte {
	box := func(kind string, body []byte) []byte {
		out := make([]byte, 8+len(body))
		binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
		copy(out[4:8], kind)
		copy(out[8:], body)
		return out
	}
	words := func(vals ...uint32) []byte {
		out := make([]byte, len(vals)*4)
		for i, v := range vals {
			binary.BigEndian.PutUint32(out[i*4:], v)
		}
		return out
	}
	ftyp := box("ftyp", append([]byte("isom"), append(words(0), []byte("isom")...)...))
	entry := make([]byte, 78)
	binary.BigEndian.PutUint16(entry[24:], w)
	binary.BigEndian.PutUint16(entry[26:], h)
	stsd := box("stsd", append(words(0, 1), box("avc1", entry)...))
	stsz := box("stsz", words(0, 10, 10))
	mdhd := box("mdhd", words(0, 0, 0, 1000, 10000))
	hdlr := box("hdlr", append(make([]byte, 8), []byte("vide")...))
	minf := box("minf", box("stbl", append(stsd, stsz...)))
	mdia := box("mdia", append(append(mdhd, hdlr...), minf...))
	moov := box("moov", box("trak", mdia))
	return append(ftyp, moov...)
}

func TestXiaohongshuConcurrentCDNProbeHedgeAndCancellation(t *testing.T) {
	mp4 := syntheticMP4WithDimensions(1920, 1080)
	mp4RangeHeader := fmt.Sprintf("bytes 0-%d/%d", len(mp4)-1, len(mp4))

	t.Run("fast_primary_qn_issues_only_one_probe_request", func(t *testing.T) {
		var probeCalls atomic.Int32
		exec := requestFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
			if req.Policy.Purpose == "media-probe" {
				probeCalls.Add(1)
				return fetch.Response{
					StatusCode: http.StatusPartialContent,
					URL:        req.URL,
					Header:     http.Header{"Content-Type": {"video/mp4"}, "Content-Range": {mp4RangeHeader}},
					Body:       mp4,
				}, nil
			}
			return fetch.Response{StatusCode: http.StatusOK, URL: req.URL, Body: []byte(controlledNote)}, nil
		})
		p := New(exec).WithConcurrentCDNProbe(true)
		p.cdnHedgeDelay = 200 * time.Millisecond
		legacy, err := p.parseLegacy(context.Background(), "https://www.xiaohongshu.com/explore/abc123")
		if err != nil || legacy["code"] != 200 {
			t.Fatalf("parseLegacy failed: err=%v legacy=%+v", err, legacy)
		}
		if probeCalls.Load() != 1 {
			t.Fatalf("healthy fast qn must issue only 1 CDN probe (no wasted fan-out), got %d", probeCalls.Load())
		}
		orig := unified.Map(unified.Slice(unified.Map(legacy["data"])["video_candidates"])[1])
		if unified.Str(orig["url"]) != "https://sns-video-qn.xhscdn.com/synthetic/original" {
			t.Fatalf("expected qn winner, got %q", unified.Str(orig["url"]))
		}
		if w, _ := unified.PHPInt(orig["width"]); w != 1920 {
			t.Fatalf("expected measured width=1920, got %+v", orig["width"])
		}
	})

	t.Run("stalled_qn_hedges_with_bounded_concurrency_2_picks_qc_and_never_touches_bd", func(t *testing.T) {
		var qnCanceled atomic.Bool
		var bdCalls atomic.Int32
		var inFlight atomic.Int32
		var peakInFlight atomic.Int32
		exec := requestFunc(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.Policy.Purpose != "media-probe" {
				return fetch.Response{StatusCode: http.StatusOK, URL: req.URL, Body: []byte(controlledNote)}, nil
			}
			cur := inFlight.Add(1)
			for {
				prev := peakInFlight.Load()
				if cur <= prev || peakInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inFlight.Add(-1)
			switch {
			case strings.Contains(req.URL, "sns-video-qn."):
				<-ctx.Done()
				qnCanceled.Store(true)
				return fetch.Response{}, ctx.Err()
			case strings.Contains(req.URL, "sns-video-al."):
				return fetch.Response{StatusCode: http.StatusForbidden, URL: req.URL}, nil
			case strings.Contains(req.URL, "sns-video-qc."):
				select {
				case <-time.After(15 * time.Millisecond):
					return fetch.Response{
						StatusCode: http.StatusPartialContent,
						URL:        req.URL,
						Header:     http.Header{"Content-Type": {"video/mp4"}, "Content-Range": {mp4RangeHeader}},
						Body:       mp4,
					}, nil
				case <-ctx.Done():
					return fetch.Response{}, ctx.Err()
				}
			case strings.Contains(req.URL, "sns-video-bd."):
				bdCalls.Add(1)
				return fetch.Response{StatusCode: http.StatusForbidden, URL: req.URL}, nil
			}
			return fetch.Response{StatusCode: http.StatusNotFound, URL: req.URL}, nil
		})
		p := New(exec).WithConcurrentCDNProbe(true)
		p.cdnHedgeDelay = 30 * time.Millisecond

		start := time.Now()
		legacy, err := p.parseLegacy(context.Background(), "https://www.xiaohongshu.com/explore/abc123")
		elapsed := time.Since(start)
		if err != nil || legacy["code"] != 200 {
			t.Fatalf("parseLegacy failed: err=%v legacy=%+v", err, legacy)
		}
		if elapsed > 400*time.Millisecond {
			t.Fatalf("hedged concurrent probe took too long: %v", elapsed)
		}
		if !qnCanceled.Load() {
			t.Fatal("expected stalled qn probe to be canceled on qc win")
		}
		if peakInFlight.Load() > maxConcurrentCDNProbes {
			t.Fatalf("peak concurrent CDN probes = %d, want <= %d", peakInFlight.Load(), maxConcurrentCDNProbes)
		}
		if bdCalls.Load() != 0 {
			t.Fatalf("bd mirror must not be probed when qc wins under bounded concurrency, got %d calls", bdCalls.Load())
		}
		orig := unified.Map(unified.Slice(unified.Map(legacy["data"])["video_candidates"])[1])
		if unified.Str(orig["url"]) != "https://sns-video-qc.xhscdn.com/synthetic/original" {
			t.Fatalf("expected qc winner, got %q", unified.Str(orig["url"]))
		}
		sources := unified.Slice(orig["sources"])
		if len(sources) != 4 {
			t.Fatalf("expected 4 sources in canonical order, got %d", len(sources))
		}
		if unified.Str(unified.Map(sources[1])["availability"]) != "unavailable" ||
			unified.Str(unified.Map(sources[2])["availability"]) != "available" {
			t.Fatalf("unexpected source availability statuses: %+v", sources)
		}
	})

	t.Run("http_429_rate_limit_drops_hedging_to_sequential_concurrency_1", func(t *testing.T) {
		var inFlight atomic.Int32
		var peakInFlight atomic.Int32
		exec := requestFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
			if req.Policy.Purpose != "media-probe" {
				return fetch.Response{StatusCode: http.StatusOK, URL: req.URL, Body: []byte(controlledNote)}, nil
			}
			cur := inFlight.Add(1)
			for {
				prev := peakInFlight.Load()
				if cur <= prev || peakInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inFlight.Add(-1)
			if strings.Contains(req.URL, "sns-video-qn.") {
				return fetch.Response{StatusCode: http.StatusTooManyRequests, URL: req.URL}, nil
			}
			time.Sleep(25 * time.Millisecond)
			if strings.Contains(req.URL, "sns-video-qc.") {
				return fetch.Response{
					StatusCode: http.StatusPartialContent,
					URL:        req.URL,
					Header:     http.Header{"Content-Type": {"video/mp4"}, "Content-Range": {mp4RangeHeader}},
					Body:       mp4,
				}, nil
			}
			return fetch.Response{StatusCode: http.StatusForbidden, URL: req.URL}, nil
		})
		p := New(exec).WithConcurrentCDNProbe(true)
		p.cdnHedgeDelay = 5 * time.Millisecond

		legacy, err := p.parseLegacy(context.Background(), "https://www.xiaohongshu.com/explore/abc123")
		if err != nil || legacy["code"] != 200 {
			t.Fatalf("parseLegacy failed after 429 fallback: err=%v legacy=%+v", err, legacy)
		}
		if peakInFlight.Load() != 1 {
			t.Fatalf("HTTP 429 must disable concurrent hedging (peakInFlight=%d, want 1)", peakInFlight.Load())
		}
	})

	t.Run("immediate_403_on_qn_fans_out_without_waiting_for_hedge_delay", func(t *testing.T) {
		exec := requestFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
			if req.Policy.Purpose != "media-probe" {
				return fetch.Response{StatusCode: http.StatusOK, URL: req.URL, Body: []byte(controlledNote)}, nil
			}
			if strings.Contains(req.URL, "sns-video-bd.") {
				return fetch.Response{
					StatusCode: http.StatusPartialContent,
					URL:        req.URL,
					Header:     http.Header{"Content-Type": {"video/mp4"}, "Content-Range": {mp4RangeHeader}},
					Body:       mp4,
				}, nil
			}
			return fetch.Response{StatusCode: http.StatusForbidden, URL: req.URL}, nil
		})
		p := New(exec).WithConcurrentCDNProbe(true)
		p.cdnHedgeDelay = 2 * time.Second // must NOT wait 2s when qn immediately returns 403!

		start := time.Now()
		legacy, err := p.parseLegacy(context.Background(), "https://www.xiaohongshu.com/explore/abc123")
		elapsed := time.Since(start)
		if err != nil || legacy["code"] != 200 {
			t.Fatalf("parseLegacy failed: err=%v legacy=%+v", err, legacy)
		}
		if elapsed > 500*time.Millisecond {
			t.Fatalf("immediate 403 on qn waited on hedge delay: elapsed=%v", elapsed)
		}
		orig := unified.Map(unified.Slice(unified.Map(legacy["data"])["video_candidates"])[1])
		if unified.Str(orig["url"]) != "https://sns-video-bd.xhscdn.com/synthetic/original" {
			t.Fatalf("expected bd winner, got %q", unified.Str(orig["url"]))
		}
	})

	t.Run("probe_timeout_before_parent_returns_degraded_without_deadlock", func(t *testing.T) {
		for _, tc := range []struct {
			name         string
			withDeadline bool
			hedgeDelay   time.Duration
			wantMaxCalls int32
		}{
			{
				// Single in-flight probe (qn) hits probeCtx timeout while al/qc/bd remain unprobed
				// and parent has no deadline: previously deadlocked once inFlight dropped to 0.
				name:         "no_parent_deadline_single_inflight_drains_to_zero",
				withDeadline: false,
				hedgeDelay:   5 * time.Second,
				wantMaxCalls: 1,
			},
			{
				// Two in-flight probes (qn + al) hit probeCtx timeout while qc/bd remain unprobed
				// and parent has a 5s deadline: must return degraded original (err==nil) promptly,
				// never hanging until parent expires with context.DeadlineExceeded.
				name:         "long_parent_deadline_two_inflight_leaves_unprobed_cdns",
				withDeadline: true,
				hedgeDelay:   10 * time.Millisecond,
				wantMaxCalls: 2,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var probeCalls atomic.Int32
				var unprobedTailCalls atomic.Int32
				exec := requestFunc(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
					if req.Policy.Purpose != "media-probe" {
						return fetch.Response{StatusCode: http.StatusOK, URL: req.URL, Body: []byte(controlledNote)}, nil
					}
					probeCalls.Add(1)
					if strings.Contains(req.URL, "sns-video-qc.") || strings.Contains(req.URL, "sns-video-bd.") {
						unprobedTailCalls.Add(1)
					}
					<-ctx.Done()
					return fetch.Response{}, ctx.Err()
				})
				p := New(exec).WithConcurrentCDNProbe(true)
				p.cdnHedgeDelay = tc.hedgeDelay
				p.cdnProbeTimeout = 50 * time.Millisecond

				parent := context.Background()
				if tc.withDeadline {
					var cancel context.CancelFunc
					parent, cancel = context.WithTimeout(parent, 5*time.Second)
					defer cancel()
				}

				type parseRes struct {
					legacy unified.Object
					err    error
				}
				done := make(chan parseRes, 1)
				start := time.Now()
				go func() {
					legacy, err := p.parseLegacy(parent, "https://www.xiaohongshu.com/explore/abc123")
					done <- parseRes{legacy: legacy, err: err}
				}()

				var got parseRes
				select {
				case got = <-done:
				case <-time.After(1 * time.Second):
					t.Fatal("probeOriginalCDNsConcurrent deadlocked/hung after probeCtx expired before parent")
				}
				elapsed := time.Since(start)
				if got.err != nil {
					t.Fatalf("expected graceful degraded result (err == nil), got err=%v", got.err)
				}
				if got.legacy["code"] != 200 {
					t.Fatalf("expected legacy code 200, got %+v", got.legacy)
				}
				if elapsed > 500*time.Millisecond {
					t.Fatalf("probeCtx expiry took too long (blocked toward parent deadline): elapsed=%v", elapsed)
				}
				if unprobedTailCalls.Load() != 0 {
					t.Fatalf("expected qc/bd not to be probed after probeCtx timeout, got %d calls", unprobedTailCalls.Load())
				}
				if probeCalls.Load() > tc.wantMaxCalls {
					t.Fatalf("probeCalls = %d, want <= %d", probeCalls.Load(), tc.wantMaxCalls)
				}
				orig := unified.Map(unified.Slice(unified.Map(got.legacy["data"])["video_candidates"])[1])
				if unified.Str(orig["url"]) != "https://sns-video-qn.xhscdn.com/synthetic/original" {
					t.Fatalf("expected degraded fallback url to qn, got %q", unified.Str(orig["url"]))
				}
				if orig["width"] != nil {
					t.Fatalf("expected unmeasured degraded original (width==nil), got %+v", orig["width"])
				}
				if sources := unified.Slice(orig["sources"]); len(sources) != 4 {
					t.Fatalf("expected 4 canonical sources preserved on degraded fallback, got %d", len(sources))
				}
			})
		}
	})
}
