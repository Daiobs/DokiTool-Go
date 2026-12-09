package urlpolicy

import (
	"net/url"
	"regexp"
	"strings"
)

var doubaoThreadPathPattern = regexp.MustCompile(`^/thread/([A-Za-z0-9_-]{8,64})/?$`)

// IsDoubaoHost reports whether host is a canonical Doubao web host.
func IsDoubaoHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	return h == "doubao.com" || h == "www.doubao.com"
}

// ExtractDoubaoTarget validates a Doubao public /thread/<token> share URL
// syntactically (without network I/O) and returns the share token, canonical
// HTTPS URL (tracking query/fragment/trailing-slash stripped), and validity.
func ExtractDoubaoTarget(raw string) (shareID string, canonicalURL string, ok bool) {
	if raw == "" || len(raw) > 2048 {
		return "", "", false
	}
	for _, r := range raw {
		if r <= 0x20 || r >= 0x7f || r == '\\' {
			return "", "", false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" || strings.HasSuffix(u.Host, ":") {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if port := u.Port(); port != "" {
		if !((scheme == "https" && port == "443") || (scheme == "http" && port == "80")) {
			return "", "", false
		}
	}
	if !IsDoubaoHost(u.Hostname()) {
		return "", "", false
	}
	m := doubaoThreadPathPattern.FindStringSubmatch(u.EscapedPath())
	if m == nil {
		return "", "", false
	}
	token := m[1]
	return token, "https://www.doubao.com/thread/" + token, true
}
