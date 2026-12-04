package douyin

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type stubDegradedWorkResolver struct {
	work *ShanghaiWork
}

func (s stubDegradedWorkResolver) ResolveOriginal(context.Context, string) ([]unified.Object, error) {
	return nil, nil
}

func (s stubDegradedWorkResolver) ResolveWork(context.Context, string) (*ShanghaiWork, error) {
	return s.work, nil
}

type stubBlockingProber struct {
	onProbe func(ctx context.Context, rawURL string) (unified.Object, error)
}

func (s stubBlockingProber) Probe(ctx context.Context, rawURL string) (unified.Object, error) {
	return s.onProbe(ctx, rawURL)
}

type degradedExecFunc func(context.Context, fetch.Request) (fetch.Response, error)

func (f degradedExecFunc) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	return f(ctx, req)
}

func TestShanghaiDegradedRenditionsCapsStalledJapanFallbackProbe(t *testing.T) {
	const (
		awemeID = "7704056737233449999"
		vid     = "v0200fg10000d9umdsfog65tds1f8o0g"
		objKey  = "/video/tos/cn/tos-cn-v-0015c001-alinc2/oDegraded01"
	)
	shURL := "https://v26-luna.douyinvod.com/" + strings.Repeat("1", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
	jpURL := "https://v3-dy-ov.zjcdn.com/" + strings.Repeat("2", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
	detailBody := []byte(`{"status_code":0,"aweme_detail":{"aweme_id":"` + awemeID + `","desc":"degraded cap test","video":{"duration":12000,"play_addr":{"uri":"` + vid + `"},"bit_rate":[{"gear_name":"normal_1080_0","format":"mp4","bit_rate":2100000,"play_addr":{"uri":"` + vid + `","file_hash":"h1","width":1920,"height":1080,"data_size":3500000,"url_list":["` + jpURL + `"]}}]}}}`)

	exec := degradedExecFunc(func(_ context.Context, _ fetch.Request) (fetch.Response, error) {
		return fetch.Response{StatusCode: 200, Body: detailBody}, nil
	})
	// Simulate Shanghai returning verified domestic Renditions after hitting its own
	// original-probe timeout (VideoID == "", Candidates empty).
	shResolver := stubDegradedWorkResolver{
		work: &ShanghaiWork{
			VideoID: "",
			Renditions: map[string]unified.Array{
				objKey: {unified.Object{"url": shURL}},
			},
		},
	}

	var gotDeadline time.Duration
	stalledJP := stubBlockingProber{
		onProbe: func(ctx context.Context, _ string) (unified.Object, error) {
			if dl, ok := ctx.Deadline(); ok {
				gotDeadline = time.Until(dl)
			}
			<-ctx.Done()
			return nil, ctx.Err()
		},
	}

	parser := NewWithOriginalResolver(exec, stalledJP, shResolver)
	now := time.Now().Unix()
	start := time.Now()
	data, err := parser.Parse(context.Background(), "https://www.douyin.com/video/"+awemeID, now)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("Parse failed when Japan fallback probe hit degraded cap: %v", err)
	}
	if gotDeadline <= 0 || gotDeadline > shanghaiDegradedJapanProbeTimeout+100*time.Millisecond {
		t.Fatalf("Japan fallback probe deadline=%v, want <= %v", gotDeadline, shanghaiDegradedJapanProbeTimeout)
	}
	if elapsed < shanghaiDegradedJapanProbeTimeout-100*time.Millisecond || elapsed > 3500*time.Millisecond {
		t.Fatalf("expected Parse to cap stalled fallback probe near %v (not 6s), elapsed=%v", shanghaiDegradedJapanProbeTimeout, elapsed)
	}

	view := unified.PublicView(data, false, now)
	if err := unified.ValidateEnvelopeAt(view, now); err != nil {
		t.Fatalf("ValidateEnvelopeAt failed: %v", err)
	}
	encoded, _ := json.Marshal(view)
	if !strings.Contains(string(encoded), "v26-luna.douyinvod.com") {
		t.Fatalf("expected Shanghai domestic rendition preserved after fallback probe timeout, got %s", encoded)
	}
}

func TestShanghaiDegradedCapAllowsNormal4KRecoveryAndLeavesOfflineUncapped(t *testing.T) {
	const (
		awemeID = "7704056737233449998"
		vid     = "v0200fg10000d9umdsfog65tds1f8o0h"
		objKey  = "/video/tos/cn/tos-cn-v-0015c001-alinc2/oDegraded02"
		origKey = "/video/tos/cn/tos-cn-v-0015c001-alinc2/oOrig4k02"
	)
	shURL := "https://v26-luna.douyinvod.com/" + strings.Repeat("1", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
	jpURL := "https://v3-dy-ov.zjcdn.com/" + strings.Repeat("2", 32) + "/6a000001" + objKey + "/?a=6383&mime_type=video_mp4"
	jp4K := "https://v3-dy-ov.zjcdn.com/" + strings.Repeat("3", 32) + "/6a000001" + origKey + "/?a=6383&mime_type=video_mp4"
	detailBody := []byte(`{"status_code":0,"aweme_detail":{"aweme_id":"` + awemeID + `","desc":"degraded 4k check","video":{"duration":12000,"play_addr":{"uri":"` + vid + `"},"bit_rate":[{"gear_name":"normal_1080_0","format":"mp4","bit_rate":2100000,"play_addr":{"uri":"` + vid + `","file_hash":"h1","width":1920,"height":1080,"data_size":3500000,"url_list":["` + jpURL + `"]}}]}}}`)
	exec := degradedExecFunc(func(_ context.Context, _ fetch.Request) (fetch.Response, error) {
		return fetch.Response{StatusCode: 200, Body: detailBody}, nil
	})
	now := time.Now().Unix()

	t.Run("degraded_shanghai_still_recovers_4k_within_cap", func(t *testing.T) {
		shResolver := stubDegradedWorkResolver{
			work: &ShanghaiWork{
				VideoID:    "",
				Renditions: map[string]unified.Array{objKey: {unified.Object{"url": shURL}}},
			},
		}
		prober4K := stubBlockingProber{
			onProbe: func(ctx context.Context, _ string) (unified.Object, error) {
				return unified.Object{
					"url":           jp4K,
					"prefix_sha256": strings.Repeat("a", 64),
					"metadata": unified.Object{
						"width": 3840, "height": 2160, "bitrate": 12000000,
						"duration": 12.0, "size": 18000000, "has_audio": true, "metadata_source": "mp4",
					},
				}, nil
			},
		}
		data, err := NewWithOriginalResolver(exec, prober4K, shResolver).Parse(context.Background(), "https://www.douyin.com/video/"+awemeID, now)
		if err != nil {
			t.Fatalf("Parse failed: %v", err)
		}
		encoded, _ := json.Marshal(unified.PublicView(data, false, now))
		if !strings.Contains(string(encoded), "oOrig4k02") {
			t.Fatalf("expected 4K Japan fallback to succeed within degraded cap, got %s", encoded)
		}
	})

	t.Run("offline_shanghai_keeps_uncapped_parent_context", func(t *testing.T) {
		var hasDeadline bool
		prober := stubBlockingProber{
			onProbe: func(ctx context.Context, _ string) (unified.Object, error) {
				_, hasDeadline = ctx.Deadline()
				return nil, nil
			},
		}
		_, err := NewWithOriginalResolver(exec, prober, stubDegradedWorkResolver{work: nil}).Parse(context.Background(), "https://www.douyin.com/video/"+awemeID, now)
		if err != nil {
			t.Fatalf("Parse failed: %v", err)
		}
		if hasDeadline {
			t.Fatal("offline Shanghai fallback must not apply the 2.5s degraded cap to Japan probe")
		}
	})
}
