package bilibili

import (
	"context"
	"strings"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestBilibiliExtendedVideoURLFormsAndMalformedSafety(t *testing.T) {
	t.Parallel()
	const sampleBVID = "BV1uv411q7Mv"
	for _, raw := range []string{
		"https://www.bilibili.com/s/video/" + sampleBVID,
		"https://www.bilibili.com/list/watchlater?bvid=" + sampleBVID,
		"https://www.bilibili.com/festival/2026bnj?bvid=" + sampleBVID,
	} {
		t.Run(raw, func(t *testing.T) {
			var seenViewURL string
			p := New(executorFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
				seenViewURL = req.URL
				return fetch.Response{StatusCode: 500}, nil
			}))
			_, err := p.Parse(context.Background(), raw, 1762300800)
			if err != nil {
				t.Fatalf("Parse(%q) returned err: %v", raw, err)
			}
			if !strings.Contains(seenViewURL, "bvid="+sampleBVID) {
				t.Fatalf("Parse(%q) did not reach view API with %s, got %q", raw, sampleBVID, seenViewURL)
			}
		})
	}

	// Malformed URL must fail cleanly without panicking on nil *url.URL.
	p := New(executorFunc(func(_ context.Context, _ fetch.Request) (fetch.Response, error) {
		return fetch.Response{}, nil
	}))
	res, err := p.Parse(context.Background(), "http://[::1]:badport/video/BV1uv411q7Mv", 1762300800)
	if err != nil {
		t.Fatalf("Parse malformed URL returned error: %v", err)
	}
	if unified.Str(res["code"]) == "OK" {
		t.Fatalf("expected failure for malformed URL, got %+v", res)
	}
}
