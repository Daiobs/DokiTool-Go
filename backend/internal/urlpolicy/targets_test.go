package urlpolicy

import (
	"strings"
	"testing"
)

func TestExtractBilibiliVideoTarget(t *testing.T) {
	validCases := []struct {
		in       string
		wantBVID string
		wantURL  string
	}{
		{"https://www.bilibili.com/video/BV1xx411c7mD/", "BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD"},
		{"https://www.bilibili.com/video/BV1xx411c7mD", "BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD"},
		{"https://m.bilibili.com/video/BV1xx411c7mD?spm_id_from=333.337&vd_source=abc&t=42", "BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD"},
		{"http://bilibili.com:80/video/BV1xx411c7mD/?p=1&share_source=copy_web", "BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD"},
		{"https://www.bilibili.com/video/BV1xx411c7mD/?p=2&p=1&spm_id_from=1", "BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD"},
		{"https://www.bilibili.com/video/BV1xx411c7mD/?p=2&vd_source=xyz", "BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD?p=2"},
		{"https://www.bilibili.com/video/BV1xx411c7mD/?p=1&p=2", "BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD?p=2"},
		{"https://www.bilibili.com/video/BV1xx411c7mD/?p=12#reply", "BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD?p=12"},
	}
	for _, tc := range validCases {
		bvid, got, ok := ExtractBilibiliVideoTarget(tc.in)
		if !ok || bvid != tc.wantBVID || got != tc.wantURL {
			t.Fatalf("ExtractBilibiliVideoTarget(%q) = (%q, %q, %v), want (%q, %q, true)", tc.in, bvid, got, ok, tc.wantBVID, tc.wantURL)
		}
	}

	invalidCases := []string{
		"https://b23.tv/abc123",
		"https://www.bilibili.com/video/av170001/",
		"https://www.bilibili.com/video/BV1xx411c7mD/?p[]=1",
		"https://www.bilibili.com/video/BV1xx411c7mD/?p=0",
		"https://www.bilibili.com/video/BV1xx411c7mD/?p=abc",
		"https://www.bilibili.com/video/BV1xx411c7mD/?p=1&p[]=2",
		"https://www.bilibili.com/video/BV1xx411c7mD/extra",
		"https://www.bilibili.com:8443/video/BV1xx411c7mD/",
		"https://evil.bilibili.com/video/BV1xx411c7mD/",
		"https://user@www.bilibili.com/video/BV1xx411c7mD/",
		"https://www.bilibili.com./video/BV1xx411c7mD/",
		"https://www.bilibili.com/video/BV1xx411c7mD/?tag=中文",
		" https://www.bilibili.com/video/BV1xx411c7mD/ ",
	}
	for _, in := range invalidCases {
		if bvid, got, ok := ExtractBilibiliVideoTarget(in); ok {
			t.Fatalf("ExtractBilibiliVideoTarget(%q) = (%q, %q, true), want false", in, bvid, got)
		}
	}
}

func TestExtractDouyinAwemeTarget(t *testing.T) {
	const id = "7400000000000000001"
	validCases := []string{
		"https://www.douyin.com/video/" + id,
		"https://www.douyin.com/video/" + id + "/?previous_page=app_code_link&extra_params=foo",
		"https://www.douyin.com/note/" + id + "?enter_from=recommend",
		"https://m.iesdouyin.com/share/video/" + id + "/?region=CN&mid=123",
		"https://www.iesdouyin.com/share/slides/" + id + ".html?u_code=xyz",
		"https://www.douyin.com/discover?modal_id=" + id + "&track=1",
		"https://www.douyin.com/user/self?modal_id=" + id + "&mix_id=9999999999999999999",
		"https://www.douyin.com/collection/999?modal_id=" + id,
		"https://www.douyin.com/video/" + id + "?modal_id=" + id + "&mix_id=123",
		"http://douyin.com:80/video/" + id + "#frag",
	}
	for _, in := range validCases {
		gotID, gotURL, ok := ExtractDouyinAwemeTarget(in)
		if !ok || gotID != id || gotURL != "https://www.douyin.com/video/"+id {
			t.Fatalf("ExtractDouyinAwemeTarget(%q) = (%q, %q, %v), want (%q, canonical, true)", in, gotID, gotURL, ok, id)
		}
	}

	invalidCases := []string{
		"https://v.douyin.com/iR123456/",
		"https://v.douyin.com/" + id + "/",
		"https://www.douyin.com/video/1001",
		"https://www.douyin.com/collection/" + id,
		"https://www.douyin.com/mix/detail/" + id,
		"https://www.iesdouyin.com/share/mix/detail/" + id,
		"https://www.douyin.com/video/" + id + "?mix_id=7400000000000000002",
		"https://www.douyin.com/video/" + id + "?modal_id=0&mix_id=123",
		"https://www.douyin.com/collection/999?modal_id=not-numeric",
		"https://www.douyin.com/discover?modal_id=not-numeric",
		"https://www.douyin.com:8443/video/" + id,
		"https://evil-douyin.com/video/" + id,
		"https://.douyin.com/video/" + id,
		"https://www.douyin.com./video/" + id,
		"https://www.douyin.com/video/" + id + `?x=">&vid=7400000000000000002`,
		"https://www.douyin.com/video/" + id + `?x='&modal_id=7400000000000000002`,
		"https://www.douyin.com/video/" + id + `?x=<&vid=7400000000000000002`,
		" https://www.douyin.com/video/" + id + " ",
	}
	for _, in := range invalidCases {
		if gotID, gotURL, ok := ExtractDouyinAwemeTarget(in); ok {
			t.Fatalf("ExtractDouyinAwemeTarget(%q) = (%q, %q, true), want false", in, gotID, gotURL)
		}
	}
}

func TestExtractYouTubeVideoTarget(t *testing.T) {
	const id = "dQw4w9WgXcQ"
	validCases := []string{
		"https://www.youtube.com/watch?v=" + id,
		"https://www.youtube.com/watch?v=" + id + "&si=track123&t=42s&list=RD123",
		"https://m.youtube.com/watch?v=" + id + "&feature=share",
		"https://music.youtube.com/watch?v=" + id,
		"https://youtu.be/" + id + "?si=abc123&t=10",
		"http://youtu.be:80/" + id,
		"https://www.youtube.com/shorts/" + id + "?feature=share",
		"https://m.youtube.com/embed/" + id + "?rel=0",
		"https://www.youtube.com/live/" + id + "?si=xyz",
		"https://www.youtube.com/v/" + id,
	}
	for _, in := range validCases {
		gotID, gotURL, ok := ExtractYouTubeVideoTarget(in)
		if !ok || gotID != id || gotURL != "https://www.youtube.com/watch?v="+id {
			t.Fatalf("ExtractYouTubeVideoTarget(%q) = (%q, %q, %v), want (%q, canonical, true)", in, gotID, gotURL, ok, id)
		}
	}

	invalidCases := []string{
		"https://www.youtube.com/watch?v=short",
		"https://www.youtube.com/watch",
		"https://www.youtube.com/channel/UC1234567890",
		"https://youtu.be/" + id + "/extra",
		"https://www.youtube.com:8443/watch?v=" + id,
		"https://www.youtube.com/watch?v=" + id + "&pad=" + strings.Repeat("a", 2048),
		"https://evil.youtube.com/watch?v=" + id,
	}
	for _, in := range invalidCases {
		if gotID, gotURL, ok := ExtractYouTubeVideoTarget(in); ok {
			t.Fatalf("ExtractYouTubeVideoTarget(%q) = (%q, %q, true), want false", in, gotID, gotURL)
		}
	}
}
