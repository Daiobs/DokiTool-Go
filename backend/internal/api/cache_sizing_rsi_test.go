package api

import "testing"

func TestLoadCacheConfigSizingOverrides(t *testing.T) {
	t.Parallel()
	env := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}

	def, err := LoadCacheConfig(env(map[string]string{}))
	if err != nil || def.Disabled || def.MaxEntries != 4096 || def.MaxBytes != 64<<20 {
		t.Fatalf("default config = (%+v, %v), want 4096 / 64MiB", def, err)
	}

	custom, err := LoadCacheConfig(env(map[string]string{
		"DOKITOOL_PARSE_CACHE_MAX_ENTRIES": "16384",
		"DOKITOOL_PARSE_CACHE_MAX_BYTES":   "268435456",
	}))
	if err != nil || custom.Disabled || custom.MaxEntries != 16384 || custom.MaxBytes != 256<<20 {
		t.Fatalf("custom config = (%+v, %v)", custom, err)
	}

	off, err := LoadCacheConfig(env(map[string]string{"DOKITOOL_PARSE_CACHE": "off"}))
	if err != nil || !off.Disabled {
		t.Fatalf("off config = (%+v, %v)", off, err)
	}

	for _, bad := range []map[string]string{
		{"DOKITOOL_PARSE_CACHE_MAX_ENTRIES": "100"},
		{"DOKITOOL_PARSE_CACHE_MAX_ENTRIES": "999999"},
		{"DOKITOOL_PARSE_CACHE_MAX_ENTRIES": "abc"},
		{"DOKITOOL_PARSE_CACHE_MAX_BYTES": "1024"},
		{"DOKITOOL_PARSE_CACHE_MAX_BYTES": "1073741824"},
		{"DOKITOOL_PARSE_CACHE_MAX_BYTES": "64MiB"},
	} {
		if _, err := LoadCacheConfig(env(bad)); err == nil {
			t.Fatalf("expected error for invalid env %v", bad)
		}
	}
}
