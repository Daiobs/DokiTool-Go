package douyin

import (
	"context"
	"strings"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type rsiDouyinExecutor func(context.Context, fetch.Request) (fetch.Response, error)

func (f rsiDouyinExecutor) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	return f(ctx, req)
}

func TestInvalidNonMixIDReturnsHonestMessageWithoutUpstreamRequests(t *testing.T) {
	t.Parallel()
	calls := 0
	p := New(rsiDouyinExecutor(func(_ context.Context, _ fetch.Request) (fetch.Response, error) {
		calls++
		return fetch.Response{}, nil
	}), nil)

	res, err := p.Parse(context.Background(), "https://www.douyin.com/video/not-a-valid-id", 1762300800)
	if err != nil {
		t.Fatalf("Parse returned error: %v", err)
	}
	if calls != 0 {
		t.Fatalf("expected 0 upstream requests, got %d", calls)
	}
	msg := unified.Str(unified.Map(res["error"])["message"])
	if strings.Contains(msg, "mix_id") || !strings.Contains(msg, "作品 ID") {
		t.Fatalf("expected honest non-mix invalid ID message, got %q (res=%+v)", msg, res)
	}

	mixRes, err := p.Parse(context.Background(), "https://www.douyin.com/collection/999?modal_id=mix_12345", 1762300800)
	if err != nil {
		t.Fatalf("Parse mix returned error: %v", err)
	}
	mixMsg := unified.Str(unified.Map(mixRes["error"])["message"])
	if !strings.Contains(mixMsg, "mix_id") {
		t.Fatalf("expected mix_id guidance for collection URL, got %q", mixMsg)
	}
}

func TestVideoMetadataCodecRecognition(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw  string
		want string
	}{
		{"avc1.64002a", "h264"},
		{"hvc1.1.6.L120.90", "hevc"},
		{"hev1.1.6.L150.B0", "hevc"},
		{"bytevc1", "hevc"},
		{"av1", "av1"},
		{"av01.0.08M.08", "av1"},
	}
	for _, tc := range cases {
		meta := videoMetadata(object{"codec": tc.raw})
		if got := unified.Str(meta.values["codec"]); got != tc.want {
			t.Fatalf("videoMetadata(codec=%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}
