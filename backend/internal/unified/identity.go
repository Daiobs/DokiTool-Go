package unified

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const phpTrimCharacters = " \n\r\t\v\x00"

// Text preserves the PHP private-boundary string/int distinction. In particular
// a floating-point JSON value is not an integer ID even when its value is 30.
func Text(value any) (string, bool) {
	if text, ok := value.(string); ok {
		return text, strings.Trim(text, phpTrimCharacters) != ""
	}
	var text string
	switch value := value.(type) {
	case int:
		text = strconv.Itoa(value)
	case int64:
		text = strconv.FormatInt(value, 10)
	case int32:
		text = strconv.FormatInt(int64(value), 10)
	case uint:
		if uint64(value) > math.MaxInt64 {
			return "", false
		}
		text = strconv.FormatUint(uint64(value), 10)
	case uint64:
		if value > math.MaxInt64 {
			return "", false
		}
		text = strconv.FormatUint(value, 10)
	case json.Number:
		n, err := strconv.ParseInt(string(value), 10, 64)
		if err != nil {
			return "", false
		}
		text = strconv.FormatInt(n, 10)
	default:
		return "", false
	}
	return text, true
}

type rawURLParts struct {
	scheme, host, path string
	hasPort            bool
	port               int
	hasQuery           bool
	query              string
	hasFragment        bool
	fragment           string
	userInfo           bool
}

var douyinSignedPath = regexp.MustCompile(`^/[a-f0-9]{32}/[a-f0-9]{8}(/video/tos/cn/tos-cn-[a-z0-9-]+/[A-Za-z0-9_-]+(?:/media-video-(?:hvc1|avc1))?/?)$`)

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func isASCIIDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

func isASCIIAlnum(b byte) bool {
	return isASCIIAlpha(b) || isASCIIDigit(b)
}

func isSchemeChar(b byte) bool {
	return isASCIIAlnum(b) || b == '+' || b == '.' || b == '-'
}

// isValidDomainHost validates dot-separated DNS labels matching
// `^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$` per label with zero
// heap allocations (no regexp backtracking or strings.Split slice).
func isValidDomainHost(host string) bool {
	n := len(host)
	if n == 0 || n > 253 {
		return false
	}
	start := 0
	for i := 0; i <= n; i++ {
		if i < n && host[i] != '.' {
			continue
		}
		labelLen := i - start
		if labelLen < 1 || labelLen > 63 {
			return false
		}
		if !isASCIIAlnum(host[start]) || !isASCIIAlnum(host[i-1]) {
			return false
		}
		for j := start + 1; j < i-1; j++ {
			b := host[j]
			if !isASCIIAlnum(b) && b != '-' {
				return false
			}
		}
		start = i + 1
	}
	return true
}

// DouyinStoragePath identifies a signed CDN storage object across host/credential
// changes. Only the observed video object shape is understood; unfamiliar
// forms can continue through the established original probe without merging.
func DouyinStoragePath(raw string) string {
	if len(raw) > 8192 || MediaURL(raw) != raw || strings.Contains(raw, "\\") {
		return ""
	}
	p, ok := splitRawURL(raw)
	if !ok || p.scheme != "https" || p.userInfo || p.hasFragment || (p.hasPort && p.port != 443) {
		return ""
	}
	host := strings.ToLower(p.host)
	if !strings.HasSuffix(host, ".douyinvod.com") && !strings.HasSuffix(host, ".zjcdn.com") {
		return ""
	}
	match := douyinSignedPath.FindStringSubmatch(p.path)
	if match == nil {
		return ""
	}
	return strings.TrimSuffix(match[1], "/")
}

// Parse only URL components, retaining raw query/path bytes. net/url.Path is
// decoded and would wrongly equate e.g. /aweme%2fv1/play with /aweme/v1/play.
// Matches `^([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$`
// using zero-allocation ASCII scanning.
func splitRawURL(raw string) (rawURLParts, bool) {
	n := len(raw)
	if n < 4 || !isASCIIAlpha(raw[0]) {
		return rawURLParts{}, false
	}
	schemeEnd := 1
	for schemeEnd < n && isSchemeChar(raw[schemeEnd]) {
		schemeEnd++
	}
	if schemeEnd+3 > n || raw[schemeEnd] != ':' || raw[schemeEnd+1] != '/' || raw[schemeEnd+2] != '/' {
		return rawURLParts{}, false
	}
	p := rawURLParts{scheme: raw[:schemeEnd]}
	pos := schemeEnd + 3

	authStart := pos
	for pos < n && raw[pos] != '/' && raw[pos] != '?' && raw[pos] != '#' {
		pos++
	}
	authority := raw[authStart:pos]

	pathStart := pos
	for pos < n && raw[pos] != '?' && raw[pos] != '#' {
		pos++
	}
	p.path = raw[pathStart:pos]

	if pos < n && raw[pos] == '?' {
		pos++
		qStart := pos
		for pos < n && raw[pos] != '#' {
			pos++
		}
		p.hasQuery = true
		p.query = raw[qStart:pos]
	}
	if pos < n && raw[pos] == '#' {
		frag := raw[pos+1:]
		// Preserve exact Go RE2 `(?:#(.*))?` semantics where `.` does not match '\n'.
		if strings.IndexByte(frag, '\n') >= 0 {
			return rawURLParts{}, false
		}
		p.hasFragment = true
		p.fragment = frag
	}

	if at := strings.LastIndexByte(authority, '@'); at >= 0 {
		p.userInfo = true
		authority = authority[at+1:]
	}
	host, port := authority, ""
	if strings.HasPrefix(authority, "[") {
		end := strings.IndexByte(authority, ']')
		if end < 0 {
			return rawURLParts{}, false
		}
		host = authority[:end+1]
		if rest := authority[end+1:]; rest != "" {
			if rest[0] != ':' {
				return rawURLParts{}, false
			}
			port = rest[1:]
		}
	} else if colon := strings.LastIndexByte(authority, ':'); colon >= 0 {
		host, port = authority[:colon], authority[colon+1:]
		if strings.IndexByte(host, ':') >= 0 {
			return rawURLParts{}, false
		}
	}
	if host == "" {
		return rawURLParts{}, false
	}
	if port != "" {
		portNum := 0
		for i := 0; i < len(port); i++ {
			c := port[i]
			if c < '0' || c > '9' {
				return rawURLParts{}, false
			}
			portNum = portNum*10 + int(c-'0')
			if portNum > 65535 {
				return rawURLParts{}, false
			}
		}
		p.hasPort = true
		p.port = portNum
	}
	p.host = host
	return p, true
}

// MediaURL mirrors the existing private media URL boundary. This is format
// validation, not permission for a server-side request; fetch policies own that.
func MediaURL(value any) string {
	raw, ok := value.(string)
	if !ok {
		return ""
	}
	raw = strings.Trim(raw, phpTrimCharacters)
	if strings.HasPrefix(raw, "//") {
		raw = "https:" + raw
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] <= 0x20 || raw[i] >= 0x7f {
			return ""
		}
	}
	p, ok := splitRawURL(raw)
	if !ok || p.userInfo || (!strings.EqualFold(p.scheme, "http") && !strings.EqualFold(p.scheme, "https")) {
		return ""
	}
	if strings.HasPrefix(p.host, "[") {
		if net.ParseIP(strings.TrimSuffix(strings.TrimPrefix(p.host, "["), "]")) == nil {
			return ""
		}
	} else {
		host := strings.TrimSuffix(p.host, ".")
		if !isValidDomainHost(host) {
			return ""
		}
	}
	return raw
}

func rawPercentDecode(value string) string {
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] == '%' && i+2 < len(value) {
			if n, err := strconv.ParseUint(value[i+1:i+3], 16, 8); err == nil {
				out.WriteByte(byte(n))
				i += 2
				continue
			}
		}
		out.WriteByte(value[i])
	}
	return out.String()
}

func queryHasNonEmptyParam(hasQuery bool, query, wanted string) bool {
	if !hasQuery || query == "" {
		return false
	}
	rest := query
	for {
		entry, next, hasMore := strings.Cut(rest, "&")
		key, val, ok := strings.Cut(entry, "=")
		if ok && rawPercentDecode(key) == wanted && strings.TrimSpace(val) != "" {
			return true
		}
		if !hasMore {
			break
		}
		rest = next
	}
	return false
}

// SourceIdentity removes only the credential fields with existing provider
// evidence. The actual source URL remains untouched by this identity operation.
func SourceIdentity(raw string) string {
	p, ok := splitRawURL(raw)
	if !ok {
		return raw
	}
	host := strings.ToLower(p.host)
	if p.scheme == "https" && !p.userInfo && hasString([]string{"v3-web.douyinvod.com", "v26-web.douyinvod.com", "v26-luna.douyinvod.com", "v11-weba.douyinvod.com"}, host) {
		if path := douyinSignedPath.FindStringSubmatch(p.path); path != nil {
			var port, query, fragment any
			if p.hasPort {
				port = p.port
			}
			if p.hasQuery {
				query = p.query
			}
			if p.hasFragment {
				fragment = p.fragment
			}
			return phpJSON(Array{"douyin-cdn", host, port, path[1], query, fragment}, false, true)
		}
	}
	credentials := []string(nil)
	if hasString([]string{"www.douyin.com", "aweme.snssdk.com", "api.amemv.com"}, host) && hasString([]string{"/aweme/v1/play", "/aweme/v1/play/dash"}, strings.TrimRight(p.path, "/")) {
		credentials = []string{"sign", "biz_sign"}
	} else if host == "f.video.weibocdn.com" {
		credentials = []string{"Expires", "ssig", "KID"}
	} else if host == "bilivideo.com" || strings.HasSuffix(host, ".bilivideo.com") {
		credentials = []string{"deadline", "upsig"}
	} else if (host == "googlevideo.com" || strings.HasSuffix(host, ".googlevideo.com")) && strings.TrimRight(p.path, "/") == "/videoplayback" && queryHasNonEmptyParam(p.hasQuery, p.query, "itag") {
		credentials = []string{"expire", "sig", "lsig", "signature", "s", "ei", "ip", "ipbits", "mt", "n", "pot", "initcwndbps", "cps", "met", "mh", "mm", "mn", "ms", "mv", "mvi", "pl", "rms", "bui", "spc", "vprv", "sparams", "lsparams", "title"}
	} else if (strings.HasSuffix(host, ".cdninstagram.com") || strings.HasSuffix(host, ".fbcdn.net")) && strings.Trim(p.path, "/") != "" {
		credentials = []string{"oe", "oh", "_nc_sid", "_nc_ohc", "_nc_gid", "_nc_zt", "_nc_ht", "_nc_cat", "ccb", "efg", "edm"}
	} else if (host == "video.twimg.com" || host == "pbs.twimg.com") && strings.Trim(p.path, "/") != "" {
		credentials = []string{"expires", "signature", "token"}
	}
	if len(credentials) == 0 || !p.hasQuery {
		return raw
	}
	query := make([]string, 0)
	rest := p.query
	for {
		entry, next, hasMore := strings.Cut(rest, "&")
		key, _, _ := strings.Cut(entry, "=")
		if !hasString(credentials, rawPercentDecode(key)) {
			query = append(query, entry)
		}
		if !hasMore {
			break
		}
		rest = next
	}
	base, _, _ := strings.Cut(raw, "?")
	if len(query) > 0 {
		base += "?" + strings.Join(query, "&")
	}
	if p.hasFragment {
		base += "#" + p.fragment
	}
	return base
}

func identityDigest(value string) string {
	digest := sha256.Sum256([]byte(value))
	return hex.EncodeToString(digest[:])[:24]
}

// PHPObject preserves the insertion order of a PHP associative array. It is
// used only for existing signed/hashed bytes, not for ordinary wire encoding.
type PHPField struct {
	Key   string
	Value any
}
type PHPObject []PHPField

// PHPJSON emits PHP json_encode default Unicode/number spelling, with the one
// requested slash flag. Unordered Go maps are rejected at this byte boundary.
func PHPJSON(value any, unescapedSlashes bool) ([]byte, error) {
	var ordered func(any) bool
	ordered = func(value any) bool {
		switch v := value.(type) {
		case Object:
			return false
		case PHPObject:
			for _, field := range v {
				if !ordered(field.Value) {
					return false
				}
			}
		default:
			if array := Slice(value); array != nil {
				for _, child := range array {
					if !ordered(child) {
						return false
					}
				}
			}
		}
		return true
	}
	if !ordered(value) {
		return nil, fmt.Errorf("PHP identity object requires explicit field order")
	}
	text := phpJSON(value, false, unescapedSlashes)
	if text == "" {
		return nil, fmt.Errorf("value cannot be encoded as PHP identity JSON")
	}
	return []byte(text), nil
}

// PHPIdentityJSON is for the ordered array identities used by unified-v1.
// PHP's default JSON escapes Unicode and slashes, unlike ordinary Go Marshal.
// Object-valued IDs must provide their insertion order explicitly before use;
// the identities in this package contain arrays and scalar values only.
func PHPIdentityJSON(value any, unescapedSlashes bool) string {
	data, _ := PHPJSON(value, unescapedSlashes)
	return string(data)
}

func phpJSON(value any, unescapedUnicode, unescapedSlashes bool) string {
	var out strings.Builder
	var appendValue func(any) bool
	appendString := func(text string) bool {
		if !utf8.ValidString(text) {
			return false
		}
		out.WriteByte('"')
		for _, r := range text {
			switch r {
			case '"', '\\':
				out.WriteByte('\\')
				out.WriteRune(r)
			case '/':
				if !unescapedSlashes {
					out.WriteByte('\\')
				}
				out.WriteRune(r)
			case '\b':
				out.WriteString(`\b`)
			case '\f':
				out.WriteString(`\f`)
			case '\n':
				out.WriteString(`\n`)
			case '\r':
				out.WriteString(`\r`)
			case '\t':
				out.WriteString(`\t`)
			default:
				if r < 0x20 || r == 0x2028 || r == 0x2029 || (!unescapedUnicode && r > 0x7f) {
					for _, unit := range utf16.Encode([]rune{r}) {
						out.WriteString(`\u`)
						digits := strconv.FormatUint(uint64(unit), 16)
						out.WriteString(strings.Repeat("0", 4-len(digits)))
						out.WriteString(digits)
					}
				} else {
					out.WriteRune(r)
				}
			}
		}
		out.WriteByte('"')
		return true
	}
	appendValue = func(value any) bool {
		if value == nil {
			out.WriteString("null")
			return true
		}
		switch v := value.(type) {
		case string:
			return appendString(v)
		case bool:
			out.WriteString(strconv.FormatBool(v))
			return true
		case float64:
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return false
			}
			out.WriteString(phpFloatJSON(v))
			return true
		case float32:
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				return false
			}
			out.WriteString(phpFloatJSON(float64(v)))
			return true
		case PHPObject:
			out.WriteByte('{')
			for i, field := range v {
				if i > 0 {
					out.WriteByte(',')
				}
				if !appendString(field.Key) {
					return false
				}
				out.WriteByte(':')
				if !appendValue(field.Value) {
					return false
				}
			}
			out.WriteByte('}')
			return true
		case []any:
			out.WriteByte('[')
			for i, child := range v {
				if i > 0 {
					out.WriteByte(',')
				}
				if !appendValue(child) {
					return false
				}
			}
			out.WriteByte(']')
			return true
		case Object:
			keys := make([]string, 0, len(v))
			for key := range v {
				keys = append(keys, key)
			}
			sort.Strings(keys)
			out.WriteByte('{')
			for i, key := range keys {
				if i > 0 {
					out.WriteByte(',')
				}
				if !appendString(key) {
					return false
				}
				out.WriteByte(':')
				if !appendValue(v[key]) {
					return false
				}
			}
			out.WriteByte('}')
			return true
		}
		if array := Slice(value); array != nil {
			out.WriteByte('[')
			for i, child := range array {
				if i > 0 {
					out.WriteByte(',')
				}
				if !appendValue(child) {
					return false
				}
			}
			out.WriteByte(']')
			return true
		}
		if text, ok := numberText(value); ok {
			if integer, err := strconv.ParseInt(text, 10, 64); err == nil {
				out.WriteString(strconv.FormatInt(integer, 10))
				return true
			}
			n, err := strconv.ParseFloat(text, 64)
			if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
				return false
			}
			out.WriteString(phpFloatJSON(n))
			return true
		}
		return false
	}
	if !appendValue(value) {
		return ""
	} // json_encode errors return false, which casts to an empty string in PHP.
	return out.String()
}

func phpFloatJSON(value float64) string {
	if value == 0 {
		if math.Signbit(value) {
			return "-0"
		}
		return "0"
	}
	if absolute := math.Abs(value); absolute >= 0.0001 && absolute < 1e17 {
		return strconv.FormatFloat(value, 'f', -1, 64)
	}
	parts := strings.Split(strconv.FormatFloat(value, 'e', -1, 64), "e")
	if !strings.ContainsRune(parts[0], '.') {
		parts[0] += ".0"
	}
	exponent, _ := strconv.Atoi(parts[1])
	sign := "+"
	if exponent < 0 {
		sign = "-"
		exponent = -exponent
	}
	return parts[0] + "e" + sign + strconv.Itoa(exponent)
}
