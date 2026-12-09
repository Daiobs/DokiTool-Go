package urlpolicy

import "testing"

func TestExtractJimengTarget(t *testing.T) {
	tests := []struct {
		name      string
		raw       string
		wantID    string
		wantCanon string
		wantShort bool
		wantDream bool
		wantOK    bool
	}{
		{
			name:      "cn_shortlink_with_t",
			raw:       "https://jimeng.jianying.com/s/AbCdEf12345/?t=8011&utm_source=copy",
			wantID:    "",
			wantCanon: "https://jimeng.jianying.com/s/AbCdEf12345/?t=8011",
			wantShort: true,
			wantDream: false,
			wantOK:    true,
		},
		{
			name:      "cn_shortlink_no_trailing_slash",
			raw:       "http://jimeng.jianying.com/s/AbCd_12-34",
			wantID:    "",
			wantCanon: "https://jimeng.jianying.com/s/AbCd_12-34/",
			wantShort: true,
			wantDream: false,
			wantOK:    true,
		},
		{
			name:      "cn_work_detail",
			raw:       "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001?workDetailType=Image&itemType=9&isShared=1",
			wantID:    "7000000000000000001",
			wantCanon: "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001",
			wantShort: false,
			wantDream: false,
			wantOK:    true,
		},
		{
			name:      "cn_reflux_mproject",
			raw:       "https://jimeng.jianying.com/activities/reflux/mproject?id=7000000000000000002&scene=cast_template",
			wantID:    "7000000000000000002",
			wantCanon: "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000002",
			wantShort: false,
			wantDream: false,
			wantOK:    true,
		},
		{
			name:      "dreamina_mproject",
			raw:       "https://dreamina.capcut.com/activities/share/mproject?id=7000000000000000003&scene=cast_template_draft&utm=1",
			wantID:    "7000000000000000003",
			wantCanon: "https://dreamina.capcut.com/activities/share/mproject?id=7000000000000000003&scene=cast_template_draft",
			wantShort: false,
			wantDream: true,
			wantOK:    true,
		},
		{
			name:   "reject_int64_overflow",
			raw:    "https://jimeng.jianying.com/ai-tool/work-detail/9999999999999999999",
			wantOK: false,
		},
		{
			name:   "reject_lookalike_host",
			raw:    "https://eviljimeng.jianying.com/s/AbCdEf12345/",
			wantOK: false,
		},
		{
			name:   "reject_apex_jianying",
			raw:    "https://jianying.com/ai-tool/work-detail/7000000000000000001",
			wantOK: false,
		},
		{
			name:   "reject_homepage_without_id",
			raw:    "https://jimeng.jianying.com/ai-tool/home",
			wantOK: false,
		},
		{
			name:   "reject_userinfo_and_port",
			raw:    "https://user:pass@jimeng.jianying.com:8443/s/AbCdEf12345/",
			wantOK: false,
		},
		{
			name:   "reject_double_trailing_dot_host",
			raw:    "https://jimeng.jianying.com../ai-tool/work-detail/7000000000000000001",
			wantOK: false,
		},
		{
			name:   "reject_dreamina_double_trailing_dot_host",
			raw:    "https://dreamina.capcut.com../activities/share/mproject?id=7000000000000000003",
			wantOK: false,
		},
		{
			name:      "accept_single_fqdn_trailing_dot",
			raw:       "https://jimeng.jianying.com./ai-tool/work-detail/7000000000000000001",
			wantID:    "7000000000000000001",
			wantCanon: "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001",
			wantOK:    true,
		},
		{
			name:   "reject_leading_zero_work_id",
			raw:    "https://jimeng.jianying.com/ai-tool/work-detail/0000700000000000000001",
			wantOK: false,
		},
		{
			name:   "reject_leading_zero_query_id",
			raw:    "https://jimeng.jianying.com/activities/reflux/mproject?id=0000700000000000000001",
			wantOK: false,
		},
		{
			name:   "reject_dangling_colon_host",
			raw:    "https://jimeng.jianying.com:/ai-tool/work-detail/7000000000000000001",
			wantOK: false,
		},
		{
			name:   "reject_backslash_in_url",
			raw:    "https://jimeng.jianying.com/ai-tool/work-detail/7000000000000000001?a=\\b",
			wantOK: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotID, gotCanon, gotShort, gotDream, gotOK := ExtractJimengTarget(tc.raw)
			if gotOK != tc.wantOK || gotID != tc.wantID || gotCanon != tc.wantCanon || gotShort != tc.wantShort || gotDream != tc.wantDream {
				t.Fatalf("ExtractJimengTarget(%q) = (%q, %q, short=%v, dream=%v, ok=%v), want (%q, %q, short=%v, dream=%v, ok=%v)",
					tc.raw, gotID, gotCanon, gotShort, gotDream, gotOK,
					tc.wantID, tc.wantCanon, tc.wantShort, tc.wantDream, tc.wantOK)
			}
		})
	}
}
