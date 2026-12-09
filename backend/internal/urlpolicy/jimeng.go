package urlpolicy

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var (
	jimengShortPathPattern  = regexp.MustCompile(`^/s/([A-Za-z0-9_-]{4,64})/?$`)
	jimengWorkDetailPattern = regexp.MustCompile(`^/ai-tool/work-detail/([0-9]{15,22})(?:/|$)`)
	jimengNumericIDPattern  = regexp.MustCompile(`^[0-9]{15,22}$`)
	jimengShortTypePattern  = regexp.MustCompile(`^[0-9]{1,8}$`)
	dreaminaScenePattern    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// IsJimengHost reports whether host is the canonical Dreamina CN (Jimeng) host.
func IsJimengHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	return h == "jimeng.jianying.com"
}

// IsDreaminaHost reports whether host is the canonical overseas Dreamina host.
func IsDreaminaHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	return h == "dreamina.capcut.com"
}

// ValidJimengItemID reports whether id is a valid 15..22-digit positive signed int64 Jimeng work ID.
func ValidJimengItemID(id string) bool {
	if !jimengNumericIDPattern.MatchString(id) {
		return false
	}
	v, err := strconv.ParseInt(id, 10, 64)
	return err == nil && v > 0
}

func firstValidJimengQueryID(q url.Values) string {
	for _, key := range []string{"id", "item_id", "work_id", "published_item_id"} {
		vals := q[key]
		if len(vals) == 0 {
			continue
		}
		v := strings.TrimSpace(vals[0])
		if ValidJimengItemID(v) {
			return v
		}
	}
	return ""
}

// ExtractJimengTarget validates a Jimeng (Dreamina CN) or overseas Dreamina share URL
// syntactically (without network I/O) and returns:
//   - itemID: 15..22-digit work ID for direct/share URLs (empty for /s/ shortlinks)
//   - canonicalURL: normalized HTTPS URL suitable for caching and upstream fetching
//   - isShortLink: true when raw is a /s/<code>/ shortlink requiring 302 expansion
//   - isDreamina: true when raw targets overseas dreamina.capcut.com
//   - ok: whether raw is a syntactically valid Jimeng or Dreamina share URL
func ExtractJimengTarget(raw string) (itemID string, canonicalURL string, isShortLink bool, isDreamina bool, ok bool) {
	if raw == "" || len(raw) > 2048 {
		return "", "", false, false, false
	}
	for _, r := range raw {
		if r <= 0x20 || r >= 0x7f || r == '\\' {
			return "", "", false, false, false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" || strings.HasSuffix(u.Host, ":") {
		return "", "", false, false, false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false, false, false
	}
	if port := u.Port(); port != "" {
		if !((scheme == "https" && port == "443") || (scheme == "http" && port == "80")) {
			return "", "", false, false, false
		}
	}

	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	p := u.EscapedPath()
	q := u.Query()

	if IsJimengHost(host) {
		if m := jimengShortPathPattern.FindStringSubmatch(p); m != nil {
			canon := "https://jimeng.jianying.com/s/" + m[1] + "/"
			if t := strings.TrimSpace(q.Get("t")); t != "" && jimengShortTypePattern.MatchString(t) {
				canon += "?t=" + t
			}
			return "", canon, true, false, true
		}
		if m := jimengWorkDetailPattern.FindStringSubmatch(p); m != nil && ValidJimengItemID(m[1]) {
			return m[1], "https://jimeng.jianying.com/ai-tool/work-detail/" + m[1], false, false, true
		}
		if id := firstValidJimengQueryID(q); id != "" {
			if strings.HasPrefix(p, "/activities/") || strings.HasPrefix(p, "/ai-tool/") || strings.HasPrefix(p, "/share") {
				return id, "https://jimeng.jianying.com/ai-tool/work-detail/" + id, false, false, true
			}
		}
		return "", "", false, false, false
	}

	if IsDreaminaHost(host) {
		if m := jimengShortPathPattern.FindStringSubmatch(p); m != nil {
			canon := "https://dreamina.capcut.com/s/" + m[1] + "/"
			if t := strings.TrimSpace(q.Get("t")); t != "" && jimengShortTypePattern.MatchString(t) {
				canon += "?t=" + t
			}
			return "", canon, true, true, true
		}
		if m := jimengWorkDetailPattern.FindStringSubmatch(p); m != nil && ValidJimengItemID(m[1]) {
			return m[1], "https://dreamina.capcut.com/activities/share/mproject?id=" + m[1], false, true, true
		}
		if id := firstValidJimengQueryID(q); id != "" {
			if strings.HasPrefix(p, "/activities/") || strings.HasPrefix(p, "/ai-tool/") || strings.HasPrefix(p, "/share") {
				canon := "https://dreamina.capcut.com/activities/share/mproject?id=" + id
				if scene := strings.TrimSpace(q.Get("scene")); scene != "" && dreaminaScenePattern.MatchString(scene) {
					canon += "&scene=" + scene
				}
				return id, canon, false, true, true
			}
		}
		return "", "", false, false, false
	}

	return "", "", false, false, false
}
