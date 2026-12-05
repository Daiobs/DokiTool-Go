package xiaohongshu

import (
	"net/url"
	"testing"
)

func TestNotePathMatchesUserProfileNoteURL(t *testing.T) {
	t.Parallel()
	u, err := url.Parse("https://www.xiaohongshu.com/user/profile/5a1b2c3d4e5f6a7b8c9d0e1f/66112233445566778899aabb?xsec_token=abc")
	if err != nil {
		t.Fatal(err)
	}
	m := notePath.FindStringSubmatch(u.Path)
	if m == nil || m[1] != "66112233445566778899aabb" {
		t.Fatalf("notePath.FindStringSubmatch(%q) = %v, want note ID 66112233445566778899aabb", u.Path, m)
	}
}
