package shresolver

import (
	"encoding/json"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestValidProbeMetadataHighResThreshold(t *testing.T) {
	t.Parallel()
	mkMeta := func(w, h string, audio bool) unified.Object {
		return unified.Object{
			"metadata_source": "mp4",
			"has_audio":       audio,
			"codec":           "hevc",
			"width":           json.Number(w),
			"height":          json.Number(h),
			"size":            json.Number("20000000"),
			"bit_rate":        json.Number("8000000"),
			"duration":        json.Number("10.0"),
		}
	}
	cases := []struct {
		name  string
		w, h  string
		audio bool
		want  bool
	}{
		{"standard_4k", "3840", "2160", true, true},
		{"rotated_4k_portrait", "2160", "3840", true, true},
		{"ultrawide_4k", "3840", "1600", true, true},
		{"super_ultrawide_4k_3840x1080", "3840", "1080", true, true},
		{"square_4k", "2160", "2160", true, true},
		{"2k_landscape", "2560", "1440", true, true},
		{"2k_portrait", "1440", "2560", true, true},
		{"ultrawide_2k_2560x1080", "2560", "1080", true, true},
		{"four_by_three_1440", "1920", "1440", true, true},
		{"square_1440", "1440", "1440", true, true},
		{"1080p_rejected", "1920", "1080", true, false},
		{"extreme_banner_2560x480_rejected", "2560", "480", true, false},
		{"extreme_rotated_480x2560_rejected", "480", "2560", true, false},
		{"extreme_strip_2560x720_rejected", "2560", "720", true, false},
		{"extreme_strip_3840x480_rejected", "3840", "480", true, false},
		{"extreme_strip_3840x720_rejected", "3840", "720", true, false},
		{"missing_width_rejected", "0", "2160", true, false},
		{"oversized_rejected", "20000", "2160", true, false},
		{"silent_4k_rejected", "3840", "2160", false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := validProbeMetadata(mkMeta(tc.w, tc.h, tc.audio)); got != tc.want {
				t.Fatalf("validProbeMetadata(%sx%s, audio=%v) = %v, want %v", tc.w, tc.h, tc.audio, got, tc.want)
			}
		})
	}
}
