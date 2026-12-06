package urlpolicy

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var (
	bilibiliVideoPathPattern   = regexp.MustCompile(`^/video/(BV[A-Za-z0-9]{10})/?$`)
	bilibiliPartNumPattern     = regexp.MustCompile(`^[1-9][0-9]{0,5}$`)
	douyinAwemeIDPattern       = regexp.MustCompile(`^[1-9][0-9]{15,19}$`)
	youtubeVideoIDPattern      = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)
	xTweetIDPattern            = regexp.MustCompile(`^[0-9]{1,20}$`)
	xScreenNamePattern         = regexp.MustCompile(`^[A-Za-z0-9_]{1,32}$`)
	weiboTVPathPattern         = regexp.MustCompile(`^/tv/(?:show|v)/([^/]+)/?$`)
	weiboTVQueryPathPattern    = regexp.MustCompile(`^/tv/(?:show|v)/?$`)
	weiboH5ShowPathPattern     = regexp.MustCompile(`^/show/([^/]+)/?$`)
	weiboStatusPathPattern     = regexp.MustCompile(`^/[0-9]+/([A-Za-z0-9]{1,32})/?$`)
	weiboMobilePathPattern     = regexp.MustCompile(`^/(?:status|detail)/([A-Za-z0-9]{1,32})/?$`)
	weiboFIDSyntaxPattern      = regexp.MustCompile(`^[0-9]{1,8}:(?:[0-9]{16,24}|[a-fA-F0-9]{32})$`)
	kuaishouDesktopPathPattern = regexp.MustCompile(`^/short-video/([A-Za-z0-9_-]+)/?$`)
	kuaishouMobilePathPattern  = regexp.MustCompile(`^/fw/photo/([A-Za-z0-9_-]+)/?$`)
	toutiaoIDPathPattern       = regexp.MustCompile(`^/(?:video/|group/|i)([0-9]{6,22})/?$`)
	toutiaoDecimalIDPattern    = regexp.MustCompile(`^[0-9]{6,22}$`)
)

var xReservedHandles = map[string]bool{
	"home": true, "explore": true, "notifications": true, "messages": true,
	"search": true, "settings": true, "login": true, "logout": true,
	"signup": true, "intent": true, "share": true, "hashtag": true, "i": true,
}

// ExtractBilibiliVideoTarget canonicalizes direct Bilibili BV video links
// (bilibili.com, www.bilibili.com, m.bilibili.com) for cache/singleflight key
// equivalence while strictly preserving PHP last-assignment semantics for ?p=N.
//
// Shortlinks (b23.tv), non-BV paths, invalid/array ?p parameters (e.g. ?p[]=1,
// ?p=0, ?p=abc), and non-standard ports return ok=false so error behavior and
// shortlink redirects are never altered or collapsed.
func ExtractBilibiliVideoTarget(raw string) (bvid, canonicalURL string, ok bool) {
	if raw == "" || len(raw) > 8192 || HasUnsafeChars(raw) {
		return "", "", false
	}
	base, _, _ := strings.Cut(raw, "#")
	for i := 0; i < len(base); i++ {
		if base[i] <= 0x20 || base[i] >= 0x7f {
			return "", "", false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.Opaque != "" || u.User != nil || strings.HasSuffix(u.Host, ":") {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if port := u.Port(); port != "" {
		if (scheme == "https" && port != "443") || (scheme == "http" && port != "80") {
			return "", "", false
		}
	}
	// Match fetch.AllowHosts exact hostname matching (do not strip trailing dot).
	host := strings.ToLower(u.Hostname())
	switch host {
	case "bilibili.com", "www.bilibili.com", "m.bilibili.com":
	default:
		return "", "", false
	}
	m := bilibiliVideoPathPattern.FindStringSubmatch(u.EscapedPath())
	if len(m) != 2 {
		return "", "", false
	}
	bvid = m[1]

	part, present, scalar := phpQueryPart(u.RawQuery)
	if present {
		if !scalar || !bilibiliPartNumPattern.MatchString(part) {
			return "", "", false
		}
		if part != "1" {
			return bvid, "https://www.bilibili.com/video/" + bvid + "?p=" + part, true
		}
	}
	return bvid, "https://www.bilibili.com/video/" + bvid, true
}

// phpQueryPart mirrors bilibili/request.go queryPart's PHP last-assignment rules
// so cache canonicalization never diverges from parser part selection.
func phpQueryPart(query string) (value string, present, scalar bool) {
	query, _, _ = strings.Cut(query, "\x00")
	for _, pair := range strings.Split(query, "&") {
		key, raw, _ := strings.Cut(pair, "=")
		name, isArray := phpQueryName(key)
		if name == "p" {
			value, present, scalar = phpFormDecode(raw), true, !isArray
		}
	}
	return
}

func phpQueryName(encoded string) (string, bool) {
	key := phpFormDecode(encoded)
	key, _, _ = strings.Cut(key, "\x00")
	key = strings.TrimLeft(key, " ")
	if bracket := strings.IndexByte(key, '['); bracket >= 0 {
		if strings.Contains(key[bracket+1:], "]") {
			return strings.NewReplacer(" ", "_", ".", "_").Replace(key[:bracket]), true
		}
		key = strings.ReplaceAll(key, "[", "_")
	}
	return strings.NewReplacer(" ", "_", ".", "_").Replace(key), false
}

func phpFormDecode(raw string) string {
	var out strings.Builder
	for i := 0; i < len(raw); i++ {
		switch {
		case raw[i] == '+':
			out.WriteByte(' ')
		case raw[i] == '%' && i+2 < len(raw):
			if value, err := strconv.ParseUint(raw[i+1:i+3], 16, 8); err == nil {
				out.WriteByte(byte(value))
				i += 2
			} else {
				out.WriteByte(raw[i])
			}
		default:
			out.WriteByte(raw[i])
		}
	}
	return out.String()
}

type phpQueryEntry struct {
	value  string
	scalar bool
}

func phpQueryEntries(query string) map[string]phpQueryEntry {
	out := map[string]phpQueryEntry{}
	for _, pair := range strings.Split(query, "&") {
		name, rawValue, _ := strings.Cut(pair, "=")
		name = strings.TrimLeft(phpFormDecode(name), " ")
		name, _, _ = strings.Cut(name, "\x00")
		name = strings.NewReplacer(" ", "_", ".", "_").Replace(name)
		value := phpFormDecode(rawValue)
		if bracket := strings.IndexByte(name, '['); bracket >= 0 {
			out[name[:bracket]] = phpQueryEntry{}
		} else {
			out[name] = phpQueryEntry{value: value, scalar: true}
		}
	}
	return out
}

func phpTruthy(s string) bool {
	return s != "" && s != "0"
}

// ExtractDouyinAwemeTarget canonicalizes direct Douyin / IESDouyin links that
// carry an explicit 16-20 digit numeric aweme_id (either via query selector
// vid/id/modal_id/v/s/pid or final path segment) to
// "https://www.douyin.com/video/<awemeID>", stripping pure tracking queries.
//
// Precedence strictly mirrors douyin.isCollectionMixURL + douyin.extractAwemeID:
// scalar truthy video query selectors (vid/id/modal_id/v/s/pid) take precedence
// over collection/mix paths and mix_id (e.g. a video modal opened inside a
// collection page such as /collection/<mix>?modal_id=<awemeID> or
// ?modal_id=<awemeID>&mix_id=<mix>). Pure collection/mix URLs without a video
// query selector, shortlinks (v.douyin.com), non-numeric IDs, and non-standard
// ports return ok=false so their distinct parser semantics remain untouched.
func ExtractDouyinAwemeTarget(raw string) (awemeID, canonicalURL string, ok bool) {
	// Reject quotes/angle brackets where douyin.extractShareURL truncates input,
	// so cache key extraction can never disagree with the parser's aweme_id.
	if raw == "" || len(raw) > 8192 || HasUnsafeChars(raw) || strings.ContainsAny(raw, "'\"<>") {
		return "", "", false
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.Opaque != "" || u.User != nil || strings.HasSuffix(u.Host, ":") {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if port := u.Port(); port != "" {
		if (scheme == "https" && port != "443") || (scheme == "http" && port != "80") {
			return "", "", false
		}
	}
	// Match fetch.AllowHosts exact/suffix hostname matching (do not strip trailing dot)
	// while rejecting malformed empty leading-label hosts such as ".douyin.com".
	host := strings.ToLower(u.Hostname())
	if host == "v.douyin.com" || strings.HasPrefix(host, ".") {
		return "", "", false
	}
	isDouyin := host == "douyin.com" || strings.HasSuffix(host, ".douyin.com") ||
		host == "iesdouyin.com" || strings.HasSuffix(host, ".iesdouyin.com")
	if !isDouyin {
		return "", "", false
	}

	entries := phpQueryEntries(u.RawQuery)
	// Mirrors douyin.isCollectionMixURL: any scalar truthy video selector
	// overrides collection/mix markers and determines the target aweme_id.
	for _, key := range []string{"vid", "id", "modal_id", "v", "s", "pid"} {
		if entry := entries[key]; entry.scalar && phpTruthy(entry.value) {
			if douyinAwemeIDPattern.MatchString(entry.value) {
				return entry.value, "https://www.douyin.com/video/" + entry.value, true
			}
			return "", "", false
		}
	}

	// Mirror douyin.isCollectionMixURL so collection links never collapse onto a video key.
	if entry := entries["mix_id"]; entry.scalar && phpTruthy(entry.value) {
		return "", "", false
	}
	lowerPath := strings.ToLower(strings.Trim(u.EscapedPath(), "/"))
	if strings.HasPrefix(lowerPath, "collection/") {
		rest := strings.Trim(strings.TrimPrefix(lowerPath, "collection/"), "/")
		if rest != "" && !strings.Contains(rest, "/") {
			return "", "", false
		}
	}
	if strings.HasPrefix(lowerPath, "mix/detail/") || strings.HasPrefix(lowerPath, "share/mix/detail/") {
		return "", "", false
	}

	segments := strings.Split(u.EscapedPath(), "/")
	for i := len(segments) - 1; i >= 0; i-- {
		if phpTruthy(segments[i]) {
			candidate := strings.TrimSuffix(segments[i], ".html")
			if douyinAwemeIDPattern.MatchString(candidate) {
				return candidate, "https://www.douyin.com/video/" + candidate, true
			}
			return "", "", false
		}
	}
	return "", "", false
}

// ExtractYouTubeVideoTarget canonicalizes valid YouTube watch, Shorts, embed,
// live, /v/, and youtu.be URLs (<= 2048 bytes, standard HTTP/HTTPS) to
// "https://www.youtube.com/watch?v=<videoID>", dropping tracking parameters
// (?si=, ?feature=, ?t=, ?list=, etc.) for cache/singleflight coalescing.
func ExtractYouTubeVideoTarget(raw string) (videoID, canonicalURL string, ok bool) {
	if raw == "" || len(raw) > 2048 {
		return "", "", false
	}
	for _, r := range raw {
		if r <= 0x20 || r >= 0x7f || r == '\\' {
			return "", "", false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.User != nil || u.Opaque != "" || strings.HasSuffix(u.Host, ":") {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || (scheme == "https" && n != 443) || (scheme == "http" && n != 80) {
			return "", "", false
		}
	}
	host := strings.ToLower(u.Hostname())
	trimmedPath := strings.Trim(u.EscapedPath(), "/")
	var segments []string
	if trimmedPath != "" {
		parts := strings.Split(trimmedPath, "/")
		segments = make([]string, 0, len(parts))
		for _, p := range parts {
			if p == "" {
				return "", "", false
			}
			segments = append(segments, p)
		}
	}
	switch host {
	case "youtu.be", "www.youtu.be":
		if len(segments) == 1 {
			videoID = segments[0]
		}
	case "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com":
		switch {
		case len(segments) == 1 && strings.EqualFold(segments[0], "watch"):
			videoID = u.Query().Get("v")
		case len(segments) == 2 && (strings.EqualFold(segments[0], "shorts") ||
			strings.EqualFold(segments[0], "embed") ||
			strings.EqualFold(segments[0], "live") ||
			strings.EqualFold(segments[0], "v")):
			videoID = segments[1]
		}
	default:
		return "", "", false
	}
	if !youtubeVideoIDPattern.MatchString(videoID) {
		return "", "", false
	}
	return videoID, "https://www.youtube.com/watch?v=" + videoID, true
}

// ExtractXStatusTarget canonicalizes direct X / Twitter status URLs (<= 2048 bytes,
// standard HTTP/HTTPS) to "https://x.com/i/status/<tweetID>" (or with optional
// "/video/<N>" / "/photo/<N>" selection preserved), stripping tracking queries
// such as ?s=20&t=... and unifying handles pointing to the same numeric tweet ID.
func ExtractXStatusTarget(raw string) (tweetID, canonicalURL string, ok bool) {
	if raw == "" || len(raw) > 2048 {
		return "", "", false
	}
	for _, r := range raw {
		if r <= 0x20 || r >= 0x7f || r == '\\' {
			return "", "", false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.User != nil || u.Opaque != "" || strings.HasSuffix(u.Host, ":") {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || (scheme == "https" && n != 443) || (scheme == "http" && n != 80) {
			return "", "", false
		}
	}
	host := strings.ToLower(u.Hostname())
	switch host {
	case "x.com", "www.x.com", "mobile.x.com", "m.x.com",
		"twitter.com", "www.twitter.com", "mobile.twitter.com", "m.twitter.com":
	default:
		return "", "", false
	}

	rawSegments := strings.Split(u.EscapedPath(), "/")
	segments := make([]string, 0, len(rawSegments))
	for _, seg := range rawSegments {
		if seg != "" {
			segments = append(segments, seg)
		}
	}

	var tail []string
	switch {
	case len(segments) >= 3 && strings.EqualFold(segments[0], "i") &&
		(strings.EqualFold(segments[1], "status") || strings.EqualFold(segments[1], "statuses")):
		tweetID = segments[2]
		tail = segments[3:]
	case len(segments) >= 4 && strings.EqualFold(segments[0], "i") &&
		strings.EqualFold(segments[1], "web") &&
		(strings.EqualFold(segments[2], "status") || strings.EqualFold(segments[2], "statuses")):
		tweetID = segments[3]
		tail = segments[4:]
	case len(segments) >= 3 &&
		(strings.EqualFold(segments[1], "status") || strings.EqualFold(segments[1], "statuses")):
		handle := segments[0]
		if !xScreenNamePattern.MatchString(handle) || xReservedHandles[strings.ToLower(handle)] {
			return "", "", false
		}
		tweetID = segments[2]
		tail = segments[3:]
	default:
		return "", "", false
	}
	if !xTweetIDPattern.MatchString(tweetID) {
		return "", "", false
	}
	canonicalURL = "https://x.com/i/status/" + tweetID
	if len(tail) > 0 {
		if len(tail) != 2 {
			return "", "", false
		}
		kind := strings.ToLower(tail[0])
		if kind != "video" && kind != "photo" {
			return "", "", false
		}
		idx, err := strconv.Atoi(tail[1])
		if err != nil || idx < 1 || idx > 4 {
			return "", "", false
		}
		canonicalURL += "/" + kind + "/" + strconv.Itoa(idx)
	}
	return tweetID, canonicalURL, true
}

func weiboQueryFID(raw string) (string, bool) {
	value, scalar := "", false
	for _, pair := range strings.Split(raw, "&") {
		key, encoded, _ := strings.Cut(pair, "=")
		key, _ = url.QueryUnescape(strings.ReplaceAll(key, "+", " "))
		key, _, _ = strings.Cut(key, "\x00")
		key = strings.TrimLeft(key, " ")
		key = strings.NewReplacer(" ", "_", ".", "_").Replace(key)
		switch {
		case key == "fid":
			if decoded, err := url.QueryUnescape(encoded); err == nil {
				value, scalar = decoded, true
			} else {
				value, scalar = encoded, true
			}
		case strings.HasPrefix(key, "fid[") && strings.Contains(key, "]"):
			value, scalar = "", false
		}
	}
	return value, scalar
}

// ExtractWeiboCacheTarget mirrors weibo.ParseTarget for cache/singleflight key
// equivalence across m.weibo.cn, weibo.com, and video.weibo.com while stripping
// pure tracking query parameters (preserving fid for video targets).
func ExtractWeiboCacheTarget(raw string) (canonicalURL string, ok bool) {
	if raw == "" || len(raw) > 8192 {
		return "", false
	}
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f || r == '\\' {
			return "", false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.User != nil || u.Opaque != "" || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	if port := u.Port(); port != "" && port != "80" && port != "443" {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	path := u.Path
	fid := ""
	switch host {
	case "video.weibo.com", "h5.video.weibo.com":
		if strings.TrimRight(path, "/") == "/show" {
			if value, scalar := weiboQueryFID(u.RawQuery); scalar {
				fid = value
			}
		} else if match := weiboH5ShowPathPattern.FindStringSubmatch(path); match != nil {
			fid = match[1]
		}
	case "weibo.com", "www.weibo.com":
		if match := weiboTVPathPattern.FindStringSubmatch(path); match != nil {
			fid = match[1]
		} else if weiboTVQueryPathPattern.MatchString(path) {
			if value, scalar := weiboQueryFID(u.RawQuery); scalar {
				fid = value
			}
		} else if match := weiboStatusPathPattern.FindStringSubmatch(path); match != nil {
			return "https://m.weibo.cn/status/" + match[1], true
		} else if match := weiboMobilePathPattern.FindStringSubmatch(path); match != nil && strings.HasPrefix(path, "/detail/") {
			return "https://m.weibo.cn/status/" + match[1], true
		}
	case "m.weibo.cn", "weibo.cn":
		if match := weiboMobilePathPattern.FindStringSubmatch(path); match != nil {
			return "https://m.weibo.cn/status/" + match[1], true
		}
	}
	if weiboFIDSyntaxPattern.MatchString(fid) {
		return "https://video.weibo.com/show?fid=" + url.QueryEscape(fid), true
	}
	return "", false
}

// ExtractKuaishouPhotoTarget canonicalizes direct Kuaishou short-video and
// photo URLs (www.kuaishou.com/short-video/<id>, c.kuaishou.com/fw/photo/<id>,
// m.gifshow.com/fw/photo/<id>) to "https://c.kuaishou.com/fw/photo/<id>",
// stripping tracking query parameters while leaving shortlinks untouched.
func ExtractKuaishouPhotoTarget(raw string) (photoID, canonicalURL string, ok bool) {
	if raw == "" || len(raw) > 8192 || HasUnsafeChars(raw) || strings.Contains(raw, "#") {
		return "", "", false
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.User != nil || u.Opaque != "" || strings.HasSuffix(u.Host, ":") {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if port := u.Port(); port != "" {
		if (scheme == "https" && port != "443") || (scheme == "http" && port != "80") {
			return "", "", false
		}
	}
	host := strings.ToLower(u.Hostname())
	switch host {
	case "kuaishou.com", "www.kuaishou.com":
		if m := kuaishouDesktopPathPattern.FindStringSubmatch(u.EscapedPath()); len(m) == 2 {
			return m[1], "https://c.kuaishou.com/fw/photo/" + m[1], true
		}
	case "c.kuaishou.com", "m.gifshow.com":
		if m := kuaishouMobilePathPattern.FindStringSubmatch(u.EscapedPath()); len(m) == 2 {
			return m[1], "https://c.kuaishou.com/fw/photo/" + m[1], true
		}
	}
	return "", "", false
}

// ExtractToutiaoVideoTarget mirrors toutiao.VideoID for direct Toutiao video
// URLs (/video/<id>, /group/<id>, /i<id>, or scalar group_id/item_id query),
// collapsing tracking queries onto "https://www.toutiao.com/video/<id>/".
func ExtractToutiaoVideoTarget(raw string) (videoID, canonicalURL string, ok bool) {
	if raw == "" || len(raw) > 8192 || HasUnsafeChars(raw) {
		return "", "", false
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.User != nil || u.Opaque != "" || strings.HasSuffix(u.Host, ":") {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if port := u.Port(); port != "" {
		if (scheme == "https" && port != "443") || (scheme == "http" && port != "80") {
			return "", "", false
		}
	}
	host := strings.ToLower(u.Hostname())
	if host != "toutiao.com" && !strings.HasSuffix(host, ".toutiao.com") &&
		host != "toutiaoimg.com" && !strings.HasSuffix(host, ".toutiaoimg.com") {
		return "", "", false
	}
	if m := toutiaoIDPathPattern.FindStringSubmatch(u.EscapedPath()); len(m) == 2 {
		return m[1], "https://www.toutiao.com/video/" + m[1] + "/", true
	}
	entries := phpQueryEntries(u.RawQuery)
	for _, key := range []string{"group_id", "item_id"} {
		if entry := entries[key]; entry.scalar && toutiaoDecimalIDPattern.MatchString(entry.value) {
			return entry.value, "https://www.toutiao.com/video/" + entry.value + "/", true
		}
	}
	return "", "", false
}
