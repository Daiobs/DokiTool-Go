package weibo

import "testing"

func TestParseTargetExtendedWeiboURLForms(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw  string
		kind string
		id   string
	}{
		{"https://weibo.com/detail/5012345678901234", "status", "5012345678901234"},
		{"https://www.weibo.com/detail/O1a2B3c4D", "status", "O1a2B3c4D"},
		{"https://weibo.cn/status/5012345678901234", "status", "5012345678901234"},
		{"https://weibo.cn/detail/O1a2B3c4D", "status", "O1a2B3c4D"},
		{"https://h5.video.weibo.com/show/1034:5012345678901234", "video", "1034:5012345678901234"},
		{"https://h5.video.weibo.com/show?fid=1034:5012345678901234", "video", "1034:5012345678901234"},
	}
	for _, tc := range cases {
		got := ParseTarget(tc.raw)
		if got == nil || got.Kind != tc.kind || got.ID != tc.id {
			t.Fatalf("ParseTarget(%q) = %+v, want {Kind:%q ID:%q}", tc.raw, got, tc.kind, tc.id)
		}
	}
}
