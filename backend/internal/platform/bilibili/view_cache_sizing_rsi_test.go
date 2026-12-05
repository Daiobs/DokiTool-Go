package bilibili

import "testing"

func TestParseViewCacheMaxEntries(t *testing.T) {
	t.Parallel()
	env := func(v string) func(string) string {
		return func(k string) string {
			if k == "DOKITOOL_BILIBILI_VIEW_CACHE_MAX_ENTRIES" {
				return v
			}
			return ""
		}
	}

	if got, err := ParseViewCacheMaxEntries(env("")); err != nil || got != DefaultViewCacheMaxEntries {
		t.Fatalf("default = (%d, %v), want %d", got, err, DefaultViewCacheMaxEntries)
	}
	if got, err := ParseViewCacheMaxEntries(env("2048")); err != nil || got != 2048 {
		t.Fatalf("custom = (%d, %v), want 2048", got, err)
	}
	for _, bad := range []string{"0", "32", "8192", "abc"} {
		if _, err := ParseViewCacheMaxEntries(env(bad)); err == nil {
			t.Fatalf("expected error for invalid %q", bad)
		}
	}
}
