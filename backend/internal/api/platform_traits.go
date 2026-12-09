package api

import (
	"net/url"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/urlpolicy"
)

// platformTrait centralizes per-platform admission, parse-cache, TTL, and URL
// canonicalization traits in one declarative table so adding or adjusting a
// platform never drifts across admission.go and cache.go.
//
// Note: unified.requiresAudibleDefault (in internal/unified/select.go) is an
// independent unified-v1 contract rule (#38) governing default file selection
// and intentionally is NOT coupled to this HTTP admission/cache table.
type platformTrait struct {
	// slowEngine routes /api/parse cache misses to the PARSE_SLOW admission pool
	// sized to ytengine subprocess concurrency.
	slowEngine bool
	// strictInput2048 marks cacheable platforms whose parsers reject inputs
	// exceeding maxYTDLPInputBytes (2048 bytes), preventing parseCache from
	// normalizing or serving overlong inputs from a warm entry.
	strictInput2048 bool
	// disableParseCache excludes platforms whose responses carry requester-bound
	// or channel-dependent artifacts.
	// Note: weibo now emits channel-invariant direct URLs (browser_fetch=blocked)
	// and enters parseCache + singleflight; youtube uses cache.youtube_parse_ttl.
	disableParseCache bool
	// shanghaiFallbackShortTTL caps OK parseCache TTL at shanghaiFallbackCacheTTL
	// (15s) when a Shanghai-enabled platform degraded to overseas fallback so the
	// cache self-heals promptly on recovery.
	shanghaiFallbackShortTTL bool
	// maxOKCacheTTL overrides the upper bound for OK responses when > 0 (e.g.
	// genericCacheTTL = 60s for Tier-2 generic fallback).
	maxOKCacheTTL time.Duration
	// canonicalHTTPSHosts maps lowercase HTTP/HTTPS host aliases to their
	// canonical HTTPS host when building parseCache keys.
	canonicalHTTPSHosts map[string]string
	// normalizeCacheURL optionally canonicalizes equivalent post/reel/video path
	// shapes (e.g. Instagram shortlinks, Pinterest regional Pin links, Bilibili
	// BV links, Douyin direct aweme links, YouTube watch/Shorts/youtu.be links);
	// when dropQuery is true, original query parameters are replaced with
	// canonicalQuery (empty string strips all tracking query parameters).
	normalizeCacheURL func(source string) (scheme, host, escapedPath, canonicalQuery string, dropQuery, handled bool)
}

// PlatformGeneric is the internal Tier-2 routing and API-key scope sentinel
// for named yt-dlp generic fallback requests when DOKITOOL_YTDLP_GENERIC_ENABLED
// is enabled. It is never published in catalog.Envelope() and never returned as
// data.platform in unified-v1 responses.
const PlatformGeneric = "ytdlp_generic"

func normalizeInstagramCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, ok := urlpolicy.ExtractInstagramPostTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "www.instagram.com", cu.EscapedPath(), "", true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeXCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, ok := urlpolicy.ExtractXStatusTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "x.com", cu.EscapedPath(), "", true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeWeiboCacheURL(source string) (string, string, string, string, bool, bool) {
	if canonical, ok := urlpolicy.ExtractWeiboCacheTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", cu.Hostname(), cu.EscapedPath(), cu.RawQuery, true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeKuaishouCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, ok := urlpolicy.ExtractKuaishouPhotoTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "c.kuaishou.com", cu.EscapedPath(), "", true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeToutiaoCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, ok := urlpolicy.ExtractToutiaoVideoTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "www.toutiao.com", cu.EscapedPath(), "", true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizePinterestCacheURL(source string) (string, string, string, string, bool, bool) {
	if pinID, canonical, isShortLink, ok := urlpolicy.ExtractPinterestPinTarget(source); ok && !isShortLink && pinID != "" {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "www.pinterest.com", cu.EscapedPath(), "", true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeTikTokCacheURL(source string) (string, string, string, string, bool, bool) {
	if itemID, canonical, isShortLink, ok := urlpolicy.ExtractTikTokItemTarget(source); ok && !isShortLink && itemID != "" {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "www.tiktok.com", cu.EscapedPath(), "", true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeBilibiliCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, ok := urlpolicy.ExtractBilibiliVideoTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "www.bilibili.com", cu.EscapedPath(), cu.RawQuery, true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeDouyinCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, ok := urlpolicy.ExtractDouyinAwemeTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "www.douyin.com", cu.EscapedPath(), "", true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeYouTubeCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, ok := urlpolicy.ExtractYouTubeVideoTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "www.youtube.com", cu.EscapedPath(), cu.RawQuery, true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeJimengCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, _, _, ok := urlpolicy.ExtractJimengTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", cu.Hostname(), cu.EscapedPath(), cu.RawQuery, true, true
		}
	}
	return "", "", "", "", false, false
}

func normalizeDoubaoCacheURL(source string) (string, string, string, string, bool, bool) {
	if _, canonical, ok := urlpolicy.ExtractDoubaoTarget(source); ok {
		if cu, parseErr := url.Parse(canonical); parseErr == nil {
			return "https", "www.doubao.com", cu.EscapedPath(), "", true, true
		}
	}
	return "", "", "", "", false, false
}

var platformTraits = map[string]platformTrait{
	"douyin": {
		shanghaiFallbackShortTTL: true,
		normalizeCacheURL:        normalizeDouyinCacheURL,
	},
	"bilibili": {
		shanghaiFallbackShortTTL: true,
		normalizeCacheURL:        normalizeBilibiliCacheURL,
	},
	"pinterest": {
		normalizeCacheURL: normalizePinterestCacheURL,
	},
	"tiktok": {
		normalizeCacheURL: normalizeTikTokCacheURL,
	},
	"jimeng": {
		normalizeCacheURL: normalizeJimengCacheURL,
	},
	"doubao": {
		normalizeCacheURL: normalizeDoubaoCacheURL,
	},
	"weibo": {
		normalizeCacheURL: normalizeWeiboCacheURL,
	},
	"kuaishou": {
		normalizeCacheURL: normalizeKuaishouCacheURL,
	},
	"toutiao": {
		normalizeCacheURL: normalizeToutiaoCacheURL,
	},
	"x": {
		slowEngine:      true,
		strictInput2048: true,
		canonicalHTTPSHosts: map[string]string{
			"x.com":              "x.com",
			"www.x.com":          "x.com",
			"mobile.x.com":       "x.com",
			"m.x.com":            "x.com",
			"twitter.com":        "x.com",
			"www.twitter.com":    "x.com",
			"mobile.twitter.com": "x.com",
			"m.twitter.com":      "x.com",
			"t.co":               "t.co",
		},
		normalizeCacheURL: normalizeXCacheURL,
	},
	"youtube": {
		slowEngine:        true,
		strictInput2048:   true,
		disableParseCache: false,
		canonicalHTTPSHosts: map[string]string{
			"www.youtube.com": "www.youtube.com",
			"youtube.com":     "www.youtube.com",
			"m.youtube.com":   "www.youtube.com",
		},
		normalizeCacheURL: normalizeYouTubeCacheURL,
	},
	"instagram": {
		slowEngine:      true,
		strictInput2048: true,
		canonicalHTTPSHosts: map[string]string{
			"www.instagram.com": "www.instagram.com",
			"instagram.com":     "www.instagram.com",
			"m.instagram.com":   "www.instagram.com",
		},
		normalizeCacheURL: normalizeInstagramCacheURL,
	},
	"facebook": {
		slowEngine:      true,
		strictInput2048: true,
		canonicalHTTPSHosts: map[string]string{
			"facebook.com":   "www.facebook.com",
			"m.facebook.com": "www.facebook.com",
		},
	},
	"tumblr": {
		slowEngine:      true,
		strictInput2048: true,
		canonicalHTTPSHosts: map[string]string{
			"tumblr.com": "www.tumblr.com",
		},
	},
	PlatformGeneric: {
		slowEngine:      true,
		strictInput2048: true,
		maxOKCacheTTL:   genericCacheTTL,
	},
}

func traitsForPlatform(platform string) platformTrait {
	return platformTraits[platform]
}

func normalizePlatformCacheURL(platform, source, scheme, host, escapedPath string) (string, string, string, string, bool) {
	traits := traitsForPlatform(platform)
	if traits.normalizeCacheURL != nil {
		if s, h, p, q, dropQuery, ok := traits.normalizeCacheURL(source); ok {
			return s, h, p, q, dropQuery
		}
	}
	if canonicalHost, ok := traits.canonicalHTTPSHosts[host]; ok {
		return "https", canonicalHost, escapedPath, "", false
	}
	return scheme, host, escapedPath, "", false
}
