package unified

import (
	"regexp"
	"strings"
	"testing"
)

func TestZeroAllocPatternMatchersParityWithRegexp(t *testing.T) {
	patterns := []string{
		`^(?i:https?)://[^\s/?#]+(?:[^\s]*)$`,
		`^/api/[^\s]*$`,
		`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$`,
		`^[a-z0-9]+$`,
		`^[a-z0-9.+-]+/[a-z0-9.+-]+$`,
		`^[a-z][a-z0-9_]*$`,
		`^https://[^\s/?#]+/[^\s#]*$`,
	}

	// Verify every "pattern" in the embedded canonical schema is covered by
	// compiledPatternMatcher (zero silent fallback to regexp).
	var auditPatterns func(Object, string)
	auditPatterns = func(node Object, path string) {
		if p := Str(node["pattern"]); p != "" {
			if compiledPatternMatcher(p) == nil {
				t.Errorf("schema pattern at %s (%q) missing zero-alloc compiledPatternMatcher", path, p)
			}
		}
		for _, k := range []string{"$defs", "properties"} {
			for name, child := range Map(node[k]) {
				auditPatterns(Map(child), path+"."+k+"."+name)
			}
		}
		for _, k := range []string{"items", "propertyNames"} {
			if child := Map(node[k]); child != nil {
				auditPatterns(child, path+"."+k)
			}
		}
		if child := Map(node["additionalProperties"]); child != nil {
			auditPatterns(child, path+".additionalProperties")
		}
		for _, k := range []string{"anyOf", "oneOf"} {
			for _, child := range Slice(node[k]) {
				auditPatterns(Map(child), path+"."+k)
			}
		}
	}
	auditPatterns(schemaDocument, "$")

	corpus := []string{
		"",
		"a",
		"0",
		"abc123",
		"abc_123",
		"1abc",
		"Abc",
		"a-b",
		"video/mp4",
		"application/vnd.apple.mpegurl",
		"audio/mp4+test-1.0",
		"video/",
		"/mp4",
		"video/mp4/extra",
		"VIDEO/mp4",
		"video/mp4 ",
		"/api/",
		"/api/parse?url=https%3A%2F%2Fexample.com&debug=1",
		"/api/parse with space",
		"/api/parse\tbad",
		"/api/parse\nbad",
		"/api/parse\fbad",
		"/api/parse\rbad",
		"/api/parse\vok_in_re2",
		"/api/parse\u00a0ok_in_re2",
		"/ap",
		"http://",
		"https://",
		"http://a",
		"https://a",
		"HTTP://EXAMPLE.COM/path?a=1#frag",
		"HtTpS://cdn.example.com:443/a/b?x=1&y=2",
		"https://cdn.example.com/",
		"https://cdn.example.com/a#frag",
		"https://cdn.example.com/a?b=1",
		"https://cdn.example.com?b=1",
		"https://cdn.example.com#frag",
		"https://cdn.example.com/a b",
		"https://cdn.example.com/a\tb",
		"https://cdn.example.com/a\nb",
		"https://cdn.example.com/a\fb",
		"https://cdn.example.com/a\rb",
		"https://cdn.example.com/a\vb",
		"https://cdn.example.com/\u00a0",
		"https:///emptyhost",
		"http://?query",
		"http://#frag",
		"ftp://example.com/a",
		"2026-12-04T10:00:00Z",
		"2026-12-04T10:00:00.123456789Z",
		"2026-12-04T10:00:00+08:00",
		"2026-12-04T10:00:00-05:30",
		"2026-12-04T10:00:00.Z",
		"2026-12-04T10:00:00+0800",
		"2026-12-04 10:00:00Z",
		"2026-12-04T10:00:00z",
		"2026-12-04T10:00:00Z ",
		"2026-12-04T10:00:00.123+00:00extra",
		"2026-12-4T10:00:00Z",
	}

	for _, pat := range patterns {
		re := regexp.MustCompile(pat)
		fast := compiledPatternMatcher(pat)
		if fast == nil {
			t.Fatalf("compiledPatternMatcher(%q) = nil", pat)
		}
		for _, sample := range corpus {
			want := re.MatchString(sample)
			got := fast(sample)
			if got != want {
				t.Errorf("pattern %q on %q: fast=%v, regexp=%v", pat, sample, got, want)
			}
		}
	}
}

func TestZeroAllocURLDomainEscapeHelpersParity(t *testing.T) {
	legacyRawURL := regexp.MustCompile(`^([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$`)
	legacyDomainLabel := regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
	legacyEscape := regexp.MustCompile(`(?i)%[0-9a-f]{2}`)

	urlSamples := []string{
		"",
		"http://",
		"https://example.com/path?a=1&b=2#frag",
		"https://user:pass@example.com:8443/a/b?q=1#f",
		"https://[::1]:443/v.mp4",
		"https://[2001:db8::1]/v.mp4",
		"https://[::1]:bad/v.mp4",
		"https://example.com:/v.mp4",
		"https://example.com:0/v.mp4",
		"https://example.com:65535/v.mp4",
		"https://example.com:65536/v.mp4",
		"https://example.com:99999999999999999999/v.mp4",
		"https://example.com/path#frag\nline2",
		"1http://example.com/a",
		"a+b.c-d://host/p?q#",
		"https://user@host@real.example.com/x",
	}
	// Reference implementation matching original regexp-based splitRawURL verbatim.
	legacySplitRawURL := func(raw string) (rawURLParts, bool) {
		m := legacyRawURL.FindStringSubmatchIndex(raw)
		if m == nil {
			return rawURLParts{}, false
		}
		part := func(i int) string {
			if m[2*i] < 0 {
				return ""
			}
			return raw[m[2*i]:m[2*i+1]]
		}
		p := rawURLParts{scheme: part(1), path: part(3)}
		if m[8] >= 0 {
			p.hasQuery = true
			p.query = part(4)
		}
		if m[10] >= 0 {
			p.hasFragment = true
			p.fragment = part(5)
		}
		auth := part(2)
		if at := strings.LastIndex(auth, "@"); at >= 0 {
			p.userInfo = true
			auth = auth[at+1:]
		}
		host, port := auth, ""
		if strings.HasPrefix(auth, "[") {
			end := strings.Index(auth, "]")
			if end < 0 {
				return rawURLParts{}, false
			}
			host = auth[:end+1]
			if rest := auth[end+1:]; rest != "" {
				if !strings.HasPrefix(rest, ":") {
					return rawURLParts{}, false
				}
				port = rest[1:]
			}
		} else if colon := strings.LastIndex(auth, ":"); colon >= 0 {
			host, port = auth[:colon], auth[colon+1:]
			if strings.ContainsRune(host, ':') {
				return rawURLParts{}, false
			}
		}
		if host == "" {
			return rawURLParts{}, false
		}
		if port != "" {
			num := 0
			for _, c := range port {
				if c < '0' || c > '9' {
					return rawURLParts{}, false
				}
				num = num*10 + int(c-'0')
				if num > 65535 {
					return rawURLParts{}, false
				}
			}
			p.hasPort = true
			p.port = num
		}
		p.host = host
		return p, true
	}

	for _, raw := range urlSamples {
		got, gotOK := splitRawURL(raw)
		want, wantOK := legacySplitRawURL(raw)
		if gotOK != wantOK || got != want {
			t.Errorf("splitRawURL(%q) = (%+v, %v), want (%+v, %v)", raw, got, gotOK, want, wantOK)
		}
	}

	domainSamples := []string{
		"",
		"a",
		"example.com",
		"a-b.c-d.example.com",
		"-bad.com",
		"bad-.com",
		"a..b",
		".leading.com",
		"trailing.com.",
		strings.Repeat("a", 63) + ".com",
		strings.Repeat("a", 64) + ".com",
		strings.Repeat("a.", 126) + "a",  // 253 bytes
		strings.Repeat("a.", 126) + "aa", // 254 bytes
		"uni\u00e9.com",
		"bad_under.com",
	}
	for _, host := range domainSamples {
		want := len(host) > 0 && len(host) <= 253
		if want {
			for _, label := range strings.Split(host, ".") {
				if !legacyDomainLabel.MatchString(label) {
					want = false
					break
				}
			}
		}
		if got := isValidDomainHost(host); got != want {
			t.Errorf("isValidDomainHost(%q) = %v, want %v", host, got, want)
		}
	}

	escapeSamples := []string{
		"", "%", "%2", "%2f", "%2F", "%ZZ", "abc%09def", "100%clean", "path/%aB", "path/%g0",
	}
	for _, s := range escapeSamples {
		if got, want := hasPercentHexEscape(s), legacyEscape.MatchString(s); got != want {
			t.Errorf("hasPercentHexEscape(%q) = %v, want %v", s, got, want)
		}
	}
}

func TestForEachDeliverySourcesMatchesDeliverySources(t *testing.T) {
	deliveries := []Object{
		{"kind": "file", "sources": Array{Object{"url": "https://cdn.example.com/1.mp4"}}},
		{"kind": "mux", "resources": Array{
			Object{"role": "video", "delivery": Object{"kind": "file", "sources": Array{Object{"url": "https://cdn.example.com/v.mp4"}}}},
			Object{"role": "audio", "delivery": Object{"kind": "file", "sources": Array{Object{"url": "https://cdn.example.com/a.m4a"}}}},
		}},
		{"kind": "pair", "resources": Array{
			Object{"role": "image", "delivery": Object{"kind": "file", "sources": Array{Object{"url": "https://cdn.example.com/img.jpg"}}}},
			Object{"role": "video", "delivery": Object{"kind": "file", "sources": Array{Object{"url": "https://cdn.example.com/mov.mp4"}}}},
		}},
		{"kind": "segments", "init": Object{"sources": Array{Object{"url": "https://cdn.example.com/init.mp4"}}}, "pieces": Array{
			Object{"sources": Array{Object{"url": "https://cdn.example.com/s1.m4s"}}},
			Object{"sources": Array{Object{"url": "https://cdn.example.com/s2.m4s"}}},
		}},
		{"kind": "hls", "sources": Array{Object{"url": "https://cdn.example.com/m.m3u8"}}},
		{"kind": "dash", "sources": Array{Object{"url": "https://cdn.example.com/m.mpd"}}},
		{"kind": "unknown"},
	}

	for _, d := range deliveries {
		want := DeliverySources(d)
		var got []Array
		ForEachDeliverySources(d, func(sources Array) bool {
			got = append(got, sources)
			return true
		})
		if len(got) != len(want) {
			t.Fatalf("kind=%v: ForEachDeliverySources len=%d, want %d", d["kind"], len(got), len(want))
		}
		for i := range want {
			if !Equal(got[i], want[i]) {
				t.Fatalf("kind=%v idx=%d mismatch", d["kind"], i)
			}
		}
	}

	// Early stop terminates iteration immediately.
	visits := 0
	ForEachDeliverySources(deliveries[1], func(Array) bool {
		visits++
		return false
	})
	if visits != 1 {
		t.Fatalf("early stop visits = %d, want 1", visits)
	}
}

func TestValidateOKEnvelopeHeader(t *testing.T) {
	valid := Object{
		"schema_version": SchemaVersion,
		"code":           "OK",
		"data":           Object{"platform": "douyin"},
		"request_id":     "req-1",
		"warnings":       Array{Object{"code": "W1", "message": "warn"}},
	}
	if err := ValidateOKEnvelopeHeader(valid); err != nil {
		t.Fatalf("valid header rejected: %v", err)
	}

	cases := []struct {
		name string
		obj  Object
	}{
		{"nil", nil},
		{"wrong_schema_version", Object{"schema_version": "2.0", "code": "OK", "data": Object{}}},
		{"wrong_code", Object{"schema_version": SchemaVersion, "code": "INTERNAL_ERROR", "data": Object{}}},
		{"missing_data", Object{"schema_version": SchemaVersion, "code": "OK"}},
		{"null_data", Object{"schema_version": SchemaVersion, "code": "OK", "data": nil}},
		{"unexpected_key", Object{"schema_version": SchemaVersion, "code": "OK", "data": Object{}, "extra": 1}},
		{"error_key_on_ok", Object{"schema_version": SchemaVersion, "code": "OK", "data": Object{}, "error": Object{}}},
		{"empty_request_id", Object{"schema_version": SchemaVersion, "code": "OK", "data": Object{}, "request_id": ""}},
		{"non_string_request_id", Object{"schema_version": SchemaVersion, "code": "OK", "data": Object{}, "request_id": 42}},
		{"empty_warnings", Object{"schema_version": SchemaVersion, "code": "OK", "data": Object{}, "warnings": Array{}}},
		{"non_array_warnings", Object{"schema_version": SchemaVersion, "code": "OK", "data": Object{}, "warnings": "bad"}},
	}
	for _, tc := range cases {
		if err := ValidateOKEnvelopeHeader(tc.obj); err == nil {
			t.Errorf("%s: expected error, got nil", tc.name)
		}
	}
}

func TestZeroAllocHotPathGuarantees(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping alloc count check in short mode")
	}
	env := buildBenchEnvelope(1, 2)
	if err := ValidateStructure(env); err != nil {
		t.Fatalf("ValidateStructure: %v", err)
	}
	if allocs := testing.AllocsPerRun(100, func() {
		if err := ValidateStructure(env); err != nil {
			t.Fatalf("ValidateStructure: %v", err)
		}
	}); allocs != 0 {
		t.Fatalf("ValidateStructure allocs/run = %.1f, want 0", allocs)
	}
	if allocs := testing.AllocsPerRun(100, func() {
		if err := ValidateOKEnvelopeHeader(env); err != nil {
			t.Fatalf("ValidateOKEnvelopeHeader: %v", err)
		}
	}); allocs != 0 {
		t.Fatalf("ValidateOKEnvelopeHeader allocs/run = %.1f, want 0", allocs)
	}
}
