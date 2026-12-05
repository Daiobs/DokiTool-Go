package probe

import (
	"strings"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestConfirmedSub4KOriginalAccepts2KAndUltrawide4K(t *testing.T) {
	t.Parallel()
	const dispatchURL = "https://aweme.snssdk.com/aweme/v1/play/?video_id=test"
	const cdnURL = "https://v26-cold.douyinvod.com/test/video.mp4"
	const prefixDigest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	_ = strings.Clone(prefixDigest)
	cases := []struct {
		name string
		w, h int
		want bool // true = <=1080p (short-circuit), false = >1080p (keep probing)
	}{
		{"1080p_landscape", 1920, 1080, true},
		{"1080p_portrait", 1080, 1920, true},
		{"720p", 1280, 720, true},
		{"2k_landscape", 2560, 1440, false},
		{"2k_portrait", 1440, 2560, false},
		{"ultrawide_4k", 3840, 1600, false},
		{"square_4k", 2160, 2160, false},
		{"standard_4k", 3840, 2160, false},
		{"square_1440", 1440, 1440, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			val := unified.Object{
				"url":           cdnURL,
				"prefix_sha256": prefixDigest,
				"metadata": unified.Object{
					"metadata_source": "mp4",
					"width":           tc.w,
					"height":          tc.h,
					"has_audio":       true,
				},
			}
			if got := confirmedSub4KOriginal(val, dispatchURL); got != tc.want {
				t.Fatalf("confirmedSub4KOriginal(%dx%d) = %v, want %v", tc.w, tc.h, got, tc.want)
			}
		})
	}
}
