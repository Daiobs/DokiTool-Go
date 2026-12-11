package probe

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"net/http"
	"strings"
	"testing"
	"time"
)

const shCDN = "https://v26-cold.douyinvod.com/00000000000000000000000000000000/abcdef01/video/tos/cn/tos-cn-v/test-object/"

func originalMovie(audio bool) sparseMedia {
	m := makeMovie(3840, 2160, "hvc1", 500000, 0, false)
	if audio {
		handler := makeBox("hdlr", append(make([]byte, 8), []byte("soun")...))
		minf := makeBox("minf", makeBox("stbl", makeBox("stsz", words(0, 5, 10))))
		track := makeBox("trak", makeBox("mdia", append(handler, minf...)))
		m = makeBox("moov", append(m[8:], track...))
	}
	return tailMedia(m)
}

func TestOriginalsDispatchBudgetAndIdentity(t *testing.T) {
	for _, mode := range []string{"paired", "silent", "changed-object", "redispatch", "cancel", "oversized"} {
		t.Run(mode, func(t *testing.T) {
			media := originalMovie(mode != "silent")
			calls, starts, read := 0, 0, 0
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var prefix []byte
			var deadline time.Time
			ex := executorFunc(func(c context.Context, q fetch.Request) (fetch.Response, error) {
				calls++
				dl, _ := c.Deadline()
				if deadline.IsZero() {
					deadline = dl
				} else if !dl.Equal(deadline) {
					t.Fatal("per-route deadline reset")
				}
				if !q.Policy.PartialMediaOnly {
					t.Fatal("complete upstream body permitted")
				}
				if q.URL == testOriginal {
					starts++
					if mode == "cancel" {
						cancel()
						return fetch.Response{}, context.Canceled
					}
					loc := shCDN
					if mode == "redispatch" {
						loc = testOriginal
					}
					return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {loc}}}, nil
				}
				if q.Header.Get("Range") != "bytes=0-65535" && mode == "changed-object" && q.URL == shCDN {
					return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {strings.Replace(shCDN, "test-object", "different", 1)}}}, nil
				}
				out := media.response(t, q)
				if mode == "oversized" {
					copy(out.Body, append(testFTYP(), makeHeader("moov", MaxBytes)...))
				}
				if q.Header.Get("Range") == "bytes=0-65535" {
					prefix = out.Body
				}
				read += len(out.Body)
				return out, nil
			})
			got, err := New(ex, testAllowedURL).Originals(ctx, testOriginal)
			if mode == "cancel" {
				if !errors.Is(err, context.Canceled) || calls != 1 {
					t.Fatalf("cancellation %v calls=%d", err, calls)
				}
				return
			}
			if err != nil || starts != 2 || calls > MaxRequests || int64(read) > MaxBytes {
				t.Fatalf("starts=%d calls=%d bytes=%d err=%v", starts, calls, read, err)
			}
			if mode != "paired" {
				if len(got) > 0 {
					t.Fatal("unproved original accepted")
				}
				return
			}
			digest := sha256.Sum256(prefix)
			if len(got) != 2 {
				t.Fatalf("observations %d", len(got))
			}
			for _, v := range got {
				if unified.Map(v["metadata"])["has_audio"] != true || v["prefix_sha256"] != hex.EncodeToString(digest[:]) {
					t.Fatal("missing bounded evidence")
				}
			}
			if read >= 2*int(media.size) || bytes.Equal(prefix, nil) {
				t.Fatal("unexpected full media read")
			}
		})
	}
}

// A large, valid moov may consume almost the whole budget on the first route.
// Keep that result without refreshing the ledger for a second dispatch.
func TestOriginalsPreserveFirstWhenRemainingBudgetCannotReadAnotherPrefix(t *testing.T) {
	movie := originalMovie(true).parts[2].data
	wantSize := MaxBytes - prefixBytes - 17
	pad := makeBox("free", make([]byte, int(wantSize)-len(movie)-8))
	media := tailMedia(makeBox("moov", append(movie[8:], pad...)))
	var read int64
	var starts int
	ex := executorFunc(func(_ context.Context, q fetch.Request) (fetch.Response, error) {
		if q.URL == testOriginal {
			starts++
			return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {shCDN}}}, nil
		}
		out := media.response(t, q)
		read += int64(len(out.Body))
		return out, nil
	})
	got, err := New(ex, testAllowedURL).Originals(context.Background(), testOriginal)
	if err != nil || starts != 1 || read != MaxBytes-1 || len(got) != 1 {
		t.Fatalf("got %d candidates / %d dispatches / %d bytes / %v", len(got), starts, read, err)
	}
}

func TestOriginalsShortCircuitsSub4KValidMoov(t *testing.T) {
	makeSub4K := func(w, h int, audio bool) sparseMedia {
		m := makeMovie(uint16(w), uint16(h), "avc1", 500000, 0, false)
		if audio {
			handler := makeBox("hdlr", append(make([]byte, 8), []byte("soun")...))
			minf := makeBox("minf", makeBox("stbl", makeBox("stsz", words(0, 5, 10))))
			track := makeBox("trak", makeBox("mdia", append(handler, minf...)))
			m = makeBox("moov", append(m[8:], track...))
		}
		return tailMedia(m)
	}

	cases := []struct {
		name         string
		w, h         int
		audio        bool
		wantStarts   int
		wantObserved int
	}{
		{"1080p-landscape-audible", 1920, 1080, true, 1, 1},
		{"1080p-portrait-audible", 1080, 1920, true, 1, 1},
		{"720p-portrait-silent-keeps-two-dispatches", 720, 1280, false, 2, 0},
		{"4k-landscape-audible-keeps-two-dispatches", 3840, 2160, true, 2, 2},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			media := makeSub4K(tc.w, tc.h, tc.audio)
			starts := 0
			ex := executorFunc(func(_ context.Context, q fetch.Request) (fetch.Response, error) {
				if q.URL == testOriginal {
					starts++
					return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {shCDN}}}, nil
				}
				return media.response(t, q), nil
			})
			got, err := New(ex, testAllowedURL).Originals(context.Background(), testOriginal)
			if err != nil {
				t.Fatalf("Originals failed: %v", err)
			}
			if starts != tc.wantStarts || len(got) != tc.wantObserved {
				t.Fatalf("starts=%d (want %d) observed=%d (want %d)", starts, tc.wantStarts, len(got), tc.wantObserved)
			}
		})
	}
}

// Negative regression: if attempt 1 returns a valid but silent sub-4K stream
// (no has_audio, no prefix_sha256), Originals must NOT short-circuit attempt 2
// because attempt 2 may still return a valid audible 4K original candidate.
func TestOriginalsDoesNotShortCircuitSilentSub4KWhenAttempt2ReturnsAudible4K(t *testing.T) {
	silent720 := tailMedia(makeMovie(720, 1280, "avc1", 500000, 0, false))
	audible4K := originalMovie(true)

	starts := 0
	cdn1 := shCDN
	cdn2 := strings.Replace(shCDN, "v26-cold", "v3-cold", 1)
	ex := executorFunc(func(_ context.Context, q fetch.Request) (fetch.Response, error) {
		if q.URL == testOriginal {
			starts++
			if starts == 1 {
				return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {cdn1}}}, nil
			}
			return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {cdn2}}}, nil
		}
		if q.URL == cdn1 {
			return silent720.response(t, q), nil
		}
		return audible4K.response(t, q), nil
	})

	got, err := New(ex, testAllowedURL).Originals(context.Background(), testOriginal)
	if err != nil {
		t.Fatalf("Originals failed: %v", err)
	}
	if starts != 2 {
		t.Fatalf("expected 2 dispatches so silent attempt 1 can recover audible 4K on attempt 2, got starts=%d", starts)
	}
	if len(got) != 1 {
		t.Fatalf("expected 1 recovered audible 4K candidate, got %d (%+v)", len(got), got)
	}
	meta := unified.Map(got[0]["metadata"])
	w, _ := unified.PHPInt(meta["width"])
	h, _ := unified.PHPInt(meta["height"])
	if w != 2160 && h != 2160 || meta["has_audio"] != true || len(unified.Str(got[0]["prefix_sha256"])) != 64 {
		t.Fatalf("recovered candidate lost 4K audible metadata: %+v", got[0])
	}
}

// Regression + latency proof: when attempt 1 confirms an audible tail-moov 4K
// original, attempt 2 verifies the failover mirror strictly via a single 0..64 KiB
// prefix read (zero second cold-storage tail moov seeks) while rejecting any mirror
// whose object path, total size, or prefix SHA-256 diverges.
func TestOriginals4KSkipsSecondTailMoovAndRejectsMismatchedMirror(t *testing.T) {
	audible4K := originalMovie(true)
	cdn1 := shCDN
	cdn2 := strings.Replace(shCDN, "v26-cold", "v3-cold", 1)

	t.Run("matching_mirror_zero_second_tail_reads", func(t *testing.T) {
		starts := 0
		tailReads := 0
		prefixReads := 0
		ex := executorFunc(func(_ context.Context, q fetch.Request) (fetch.Response, error) {
			if q.URL == testOriginal {
				starts++
				if starts == 1 {
					return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {cdn1}}}, nil
				}
				return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {cdn2}}}, nil
			}
			if q.Header.Get("Range") == "bytes=0-65535" {
				prefixReads++
			} else {
				tailReads++
			}
			return audible4K.response(t, q), nil
		})
		got, err := New(ex, testAllowedURL).Originals(context.Background(), testOriginal)
		if err != nil {
			t.Fatalf("Originals failed: %v", err)
		}
		if starts != 2 || len(got) != 2 {
			t.Fatalf("starts=%d len(got)=%d want (2, 2)", starts, len(got))
		}
		if prefixReads != 2 {
			t.Fatalf("prefixReads=%d want 2", prefixReads)
		}
		// Tail moov (16B header + moov body = 2 requests) must execute ONLY on attempt 1!
		if tailReads != 2 {
			t.Fatalf("tailReads=%d want 2 (attempt 1 only; attempt 2 must perform 0 tail seeks)", tailReads)
		}
		if unified.Str(got[0]["url"]) != cdn1 || unified.Str(got[1]["url"]) != cdn2 {
			t.Fatalf("unexpected mirror URLs: %+v", got)
		}
		if unified.Str(got[0]["prefix_sha256"]) != unified.Str(got[1]["prefix_sha256"]) ||
			!unified.Equal(got[0]["metadata"], got[1]["metadata"]) {
			t.Fatalf("mirror metadata/prefix mismatch: %+v", got)
		}
	})

	t.Run("divergent_mirror_prefix_or_object_rejected_fail_closed", func(t *testing.T) {
		for _, mismatch := range []string{"prefix", "object"} {
			t.Run(mismatch, func(t *testing.T) {
				starts := 0
				ex := executorFunc(func(_ context.Context, q fetch.Request) (fetch.Response, error) {
					if q.URL == testOriginal {
						starts++
						if starts == 1 {
							return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {cdn1}}}, nil
						}
						target := cdn2
						if mismatch == "object" {
							target = strings.Replace(cdn2, "test-object", "other-object", 1)
						}
						return fetch.Response{StatusCode: 302, Header: http.Header{"Location": {target}}}, nil
					}
					resp := audible4K.response(t, q)
					if mismatch == "prefix" && q.URL == cdn2 && len(resp.Body) > 20 {
						cp := append([]byte(nil), resp.Body...)
						cp[len(cp)-1] ^= 0xff
						resp.Body = cp
					}
					return resp, nil
				})
				got, err := New(ex, testAllowedURL).Originals(context.Background(), testOriginal)
				if err != nil {
					t.Fatalf("Originals failed: %v", err)
				}
				if len(got) != 1 || unified.Str(got[0]["url"]) != cdn1 {
					t.Fatalf("mismatch=%s expected only verified cdn1 candidate, got %+v", mismatch, got)
				}
			})
		}
	})
}
