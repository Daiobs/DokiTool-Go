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
		{"ultrawide_4k", "3840", "1600", true, true},
		{"square_4k", "2160", "2160", true, true},
		{"2k_landscape", "2560", "1440", true, true},
		{"2k_portrait", "1440", "2560", true, true},
		{"1080p_rejected", "1920", "1080", true, false},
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
