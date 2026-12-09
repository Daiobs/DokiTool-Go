package urlpolicy

import "testing"

func TestExtractDoubaoTarget(t *testing.T) {
	tests := []struct {
		name      string
		raw       string
		wantID    string
		wantCanon string
		wantOK    bool
	}{
		{
			name:      "www_x_prefix_with_query_and_slash",
			raw:       "https://www.doubao.com/thread/x00000000000000000000000000000001/?from=share#top",
			wantID:    "x00000000000000000000000000000001",
			wantCanon: "https://www.doubao.com/thread/x00000000000000000000000000000001",
			wantOK:    true,
		},
		{
			name:      "apex_http_a_prefix",
			raw:       "http://doubao.com/thread/a000000000001",
			wantID:    "a000000000001",
			wantCanon: "https://www.doubao.com/thread/a000000000001",
			wantOK:    true,
		},
		{
			name:      "w_prefix_valid",
			raw:       "https://www.doubao.com/thread/w0000000000000001",
			wantID:    "w0000000000000001",
			wantCanon: "https://www.doubao.com/thread/w0000000000000001",
			wantOK:    true,
		},
		{
			name:   "reject_non_thread_share_doc",
			raw:    "https://www.doubao.com/share/doc/1234567890",
			wantOK: false,
		},
		{
			name:   "reject_drive_share",
			raw:    "https://www.doubao.com/drive/s/1234567890",
			wantOK: false,
		},
		{
			name:   "reject_podcast",
			raw:    "https://www.doubao.com/podcast/1234567890",
			wantOK: false,
		},
		{
			name:   "reject_video_sharing",
			raw:    "https://www.doubao.com/video-sharing/1234567890",
			wantOK: false,
		},
		{
			name:   "reject_music_sharing",
			raw:    "https://www.doubao.com/music-sharing/1234567890",
			wantOK: false,
		},
		{
			name:   "reject_short_token",
			raw:    "https://www.doubao.com/thread/short12",
			wantOK: false,
		},
		{
			name:   "reject_empty_thread",
			raw:    "https://www.doubao.com/thread/",
			wantOK: false,
		},
		{
			name:   "reject_lookalike_host",
			raw:    "https://evil-doubao.com/thread/x00000000000000000000000000000001",
			wantOK: false,
		},
		{
			name:   "reject_other_subdomain",
			raw:    "https://api.doubao.com/thread/x00000000000000000000000000000001",
			wantOK: false,
		},
		{
			name:   "reject_userinfo_and_port",
			raw:    "https://user:pass@www.doubao.com:8443/thread/x00000000000000000000000000000001",
			wantOK: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotID, gotCanon, gotOK := ExtractDoubaoTarget(tc.raw)
			if gotOK != tc.wantOK || gotID != tc.wantID || gotCanon != tc.wantCanon {
				t.Fatalf("ExtractDoubaoTarget(%q) = (%q, %q, %v), want (%q, %q, %v)",
					tc.raw, gotID, gotCanon, gotOK, tc.wantID, tc.wantCanon, tc.wantOK)
			}
		})
	}
}
