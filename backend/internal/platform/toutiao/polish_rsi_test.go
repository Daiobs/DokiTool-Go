package toutiao

import "testing"

func TestAllowedURLSupportsToutiaoImgDomain(t *testing.T) {
	t.Parallel()
	for _, okURL := range []string{
		"https://m.toutiaoimg.com/i7351234567890123456/",
		"https://toutiaoimg.com/video/7351234567890123456/",
		"https://www.toutiao.com/video/7351234567890123456/",
	} {
		if !AllowedURL(okURL) {
			t.Fatalf("AllowedURL(%q) = false, want true", okURL)
		}
	}
	for _, badURL := range []string{
		"https://eviltoutiaoimg.com/video/7351234567890123456/",
		"https://toutiaoimg.com.evil.com/video/7351234567890123456/",
	} {
		if AllowedURL(badURL) {
			t.Fatalf("AllowedURL(%q) = true, want false", badURL)
		}
	}
}
