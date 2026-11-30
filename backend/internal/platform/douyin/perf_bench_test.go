package douyin

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
)

func TestDouyinShortlinkAndLivePhotoPerf(t *testing.T) {
	t.Run("shortlink_stop_on_aweme_id", func(t *testing.T) {
		var sawStopRedirect bool
		parser := New(executorFunc(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if req.Policy.StopRedirect == nil {
				t.Fatal("expected StopRedirect to be configured on douyin-share policy")
			}
			if !req.Policy.FollowRedirects {
				t.Fatal("FollowRedirects must stay true")
			}
			target := "https://www.douyin.com/video/7628438784602389247"
			if req.Policy.StopRedirect(target) && !req.Policy.StopRedirect("https://www.douyin.com/share/landing") {
				sawStopRedirect = true
			}
			return fetch.Response{StatusCode: http.StatusFound, URL: req.URL, History: []string{target}}, nil
		}), nil)
		got, err := parser.resolveRedirect(context.Background(), "https://v.douyin.com/iTestShort/")
		if err != nil {
			t.Fatalf("resolveRedirect failed: %v", err)
		}
		if !sawStopRedirect || got != "https://www.douyin.com/video/7628438784602389247" {
			t.Fatalf("unexpected shortlink result: got=%q sawStop=%v", got, sawStopRedirect)
		}
	})

	t.Run("live_photo_resolve_vid_batch_12", func(t *testing.T) {
		vids := make([]string, 12)
		for i := range vids {
			vids[i] = fmt.Sprintf("vid-%02d", i)
		}
		var calls atomic.Int64
		var maxInFlight atomic.Int64
		var inFlight atomic.Int64
		parser := New(executorFunc(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
			if strings.Contains(req.URL, "douyinvod.com") {
				return fetch.Response{StatusCode: http.StatusOK, URL: req.URL}, nil
			}
			cur := inFlight.Add(1)
			for {
				prev := maxInFlight.Load()
				if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inFlight.Add(-1)
			calls.Add(1)
			select {
			case <-time.After(25 * time.Millisecond):
			case <-ctx.Done():
				return fetch.Response{}, ctx.Err()
			}
			vid := strings.TrimPrefix(req.URL, originalEndpoint+"?video_id=")
			if idx := strings.IndexByte(vid, '&'); idx >= 0 {
				vid = vid[:idx]
			}
			return fetch.Response{
				StatusCode: http.StatusFound,
				Header:     http.Header{"Location": {"https://v5-test.douyinvod.com/resolved/" + vid + ".mp4"}},
				URL:        req.URL,
			}, nil
		}), nil)

		t0 := time.Now()
		res, err := parser.resolveVidBatch(context.Background(), vids)
		elapsed := time.Since(t0)
		if err != nil {
			t.Fatalf("resolveVidBatch failed: %v", err)
		}
		if len(res) != 12 {
			t.Fatalf("got %d resolved vids, want 12", len(res))
		}
		for _, vid := range vids {
			want := "https://v5-test.douyinvod.com/resolved/" + vid + ".mp4"
			if res[vid] != want {
				t.Fatalf("vid %s = %q, want %q", vid, res[vid], want)
			}
		}
		t.Logf("METRIC douyin_live_photo_12_vids elapsed_ms=%d calls=%d max_in_flight=%d", elapsed.Milliseconds(), calls.Load(), maxInFlight.Load())
	})
}
