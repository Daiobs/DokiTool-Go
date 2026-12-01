package instagram

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func TestNativeCarouselFallbackSizeProbeLatencyAndBatch(t *testing.T) {
	items := make([]nativeMediaItem, 0, 10)
	for i := 1; i <= 10; i++ {
		items = append(items, nativeMediaItem{
			ID:       fmt.Sprintf("vid-%d", i),
			Kind:     "video",
			VideoURL: fmt.Sprintf("https://scontent.cdninstagram.com/v/t50.2886-16/carousel_%d.mp4", i),
			Width:    1080,
			Height:   1920,
		})
	}
	post := &nativePost{
		Shortcode: "Cperf12345",
		Title:     "Carousel Perf Test",
		Items:     items,
	}
	p := New(nil)
	p.sizeProber = func(ctx context.Context, rawURL string) (int64, bool) {
		select {
		case <-time.After(80 * time.Millisecond):
			return 4_194_304, true
		case <-ctx.Done():
			return 0, false
		}
	}

	t0 := time.Now()
	env := p.buildNativeEnvelopeWithYTVideos(context.Background(), post, nil, "Cperf12345", "https://www.instagram.com/p/Cperf12345/", 1796000000)
	elapsed := time.Since(t0)
	t.Logf("instagram_10_video_carousel_80ms_probe_elapsed=%dms", elapsed.Milliseconds())
	if env["code"] != "OK" {
		t.Fatalf("expected OK envelope, got %+v", env)
	}
}
