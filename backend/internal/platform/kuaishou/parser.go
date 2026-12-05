// Package kuaishou migrates the frozen PHP INIT_STATE/APOLLO parser. The
// existing public catalog remains video/image; no new platform capability is
// inferred from page fields.
package kuaishou

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type Parser struct{ executor fetch.Executor }

func New(executor fetch.Executor) *Parser { return &Parser{executor: executor} }

const userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1 Edg/122.0.0.0"

var allowedInput = fetch.AllowHosts(".kuaishou.com")
var mobilePageHost = fetch.AllowHosts(".m.chenzhongtech.com")
var gifshowRedirectHost = fetch.AllowHosts("m.gifshow.com")
var desktopShortVideoHost = fetch.AllowHosts("www.kuaishou.com")
var mobilePhotoPath = regexp.MustCompile(`^/fw/photo/([A-Za-z0-9_-]+)/?$`)
var desktopShortVideoPath = regexp.MustCompile(`^/short-video/([A-Za-z0-9_-]+/?)$`)
var desktopSharePath = regexp.MustCompile(`^/f/([A-Za-z0-9_-]+)/?$`)

// A kuaishou.com short share can lead to this mobile work page. Only the
// redirect/GET path may use it; it is not another public parser entry.
func allowedPageURL(raw string) bool {
	if allowedInput(raw) {
		return true
	}
	if !mobilePageHost(raw) || strings.Contains(raw, "#") {
		return false
	}
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && mobilePhotoPath.MatchString(u.EscapedPath())
}

// Kuaishou desktop short-video/share pages and m.gifshow.com share the same edge
// pool whose TLS handshakes intermittently reset from the production network.
// Rewrite canonical https://www.kuaishou.com/short-video/<id> and
// https://www.kuaishou.com/f/<shortcode> inputs and redirects directly to
// c.kuaishou.com before dialing.
func rewriteDesktopShortVideo(raw string) string {
	if !desktopShortVideoHost(raw) || strings.Contains(raw, "#") {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Port() != "" || u.User != nil {
		return raw
	}
	match := desktopShortVideoPath.FindStringSubmatch(u.EscapedPath())
	if match == nil {
		return raw
	}
	return "https://c.kuaishou.com/fw/photo/" + match[1]
}

func rewriteDesktopShare(raw string) string {
	if !desktopShortVideoHost(raw) || strings.Contains(raw, "#") {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Port() != "" || u.User != nil {
		return raw
	}
	match := desktopSharePath.FindStringSubmatch(u.EscapedPath())
	if match == nil {
		return raw
	}
	return "https://c.kuaishou.com/f/" + match[1]
}

func rewriteKuaishouDirectInput(raw string) string {
	if rewritten := rewriteDesktopShortVideo(raw); rewritten != raw {
		return rewritten
	}
	return rewriteDesktopShare(raw)
}

func rewriteGifshowRedirect(raw string) string {
	if !gifshowRedirectHost(raw) || strings.Contains(raw, "#") {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" {
		return raw
	}
	match := mobilePhotoPath.FindStringSubmatch(u.EscapedPath())
	if match == nil {
		return raw
	}
	return "https://c.kuaishou.com/fw/photo/" + match[1]
}

func rewriteKuaishouRedirect(raw string) string {
	if rewritten := rewriteKuaishouDirectInput(raw); rewritten != raw {
		return rewritten
	}
	return rewriteGifshowRedirect(raw)
}

var contentPaths = []struct {
	kind    string
	pattern *regexp.Regexp
}{
	{"short-video", regexp.MustCompile(`short-video/([^?#]+)`)},
	{"long-video", regexp.MustCompile(`long-video/([^?#]+)`)},
	{"fw-photo", regexp.MustCompile(`fw/photo/([^?#]+)`)},
	{"photo", regexp.MustCompile(`photo/([^?#]+)`)},
}

func (p *Parser) Parse(ctx context.Context, input string, now int64) (unified.Object, error) {
	legacy, err := p.parseLegacy(ctx, input)
	if err != nil {
		return nil, err
	}
	wire, err := legacyWire(legacy)
	if err != nil {
		return nil, err
	}
	return adaptLegacy(wire, input, now), nil
}

func (p *Parser) parseLegacy(parent context.Context, input string) (unified.Object, error) {
	if err := parent.Err(); err != nil {
		return nil, err
	}
	if !allowedInput(input) {
		return failure(400, "请输入对应平台的有效分享链接"), nil
	}
	if p == nil || p.executor == nil {
		return nil, fmt.Errorf("kuaishou request executor is not configured")
	}
	// Original HEAD and GET each have a 20-second budget including redirects.
	// The combined real deadline cannot outlive both bounded requests.
	ctx, cancel := context.WithTimeout(parent, 40*time.Second)
	defer cancel()
	head, err := p.request(ctx, rewriteKuaishouDirectInput(input), http.MethodHead)
	if cancelled := parent.Err(); cancelled != nil {
		return nil, cancelled
	}
	if err != nil || head.URL == "" {
		return failure(400, "无法获取有效链接"), nil
	}
	page, err := p.request(ctx, head.URL, http.MethodGet)
	if cancelled := parent.Err(); cancelled != nil {
		return nil, cancelled
	}
	if err != nil {
		return failure(500, "页面内容获取失败"), nil
	}
	// PHP extracts from the HEAD effective URL after retrieving the page. It
	// does not silently normalize a trailing slash or select another work from
	// the GET redirect's URL.
	kind, id := contentID(head.URL)
	if id == "" || id == "0" {
		return failure(400, "无法识别的链接类型"), nil
	}
	if result, err := fromInitState(string(page.Body)); result != nil || err != nil {
		return result, err
	}
	if result, err := fromApolloState(string(page.Body), id, kind); result != nil || err != nil {
		return result, err
	}
	return failure(404, "未找到有效媒体信息"), nil
}

func (p *Parser) request(ctx context.Context, target, method string) (fetch.Response, error) {
	if !allowedPageURL(target) {
		return fetch.Response{}, fetch.ErrPolicy
	}
	headers := http.Header{"User-Agent": {userAgent}, "Accept": {"*/*"}}
	if method == http.MethodGet {
		headers = http.Header{
			"User-Agent":                {userAgent},
			"Accept":                    {"text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7"},
			"Accept-Language":           {"zh-CN,zh;q=0.9"},
			"Cache-Control":             {"no-cache"},
			"Connection":                {"keep-alive"},
			"Pragma":                    {"no-cache"},
			"Sec-Fetch-Dest":            {"document"},
			"Sec-Fetch-Mode":            {"navigate"},
			"Sec-Fetch-Site":            {"none"},
			"Sec-Fetch-User":            {"?1"},
			"Upgrade-Insecure-Requests": {"1"},
			"Sec-Ch-Ua":                 {`"Google Chrome";v="143", "Chromium";v="143", "Not A(Brand";v="24"`},
			"Sec-Ch-Ua-Mobile":          {"?0"},
			"Sec-Ch-Ua-Platform":        {`"Windows"`},
			"Cookie":                    {""},
		}
	}
	request := fetch.Request{URL: target, Method: method, Header: headers,
		Policy: fetch.Policy{Purpose: "kuaishou-page", AllowedURL: allowedPageURL, RewriteRedirect: rewriteKuaishouRedirect, Timeout: 20 * time.Second,
			MaxBytes: 8 << 20, FollowRedirects: true, AutoReferer: method == http.MethodGet, MaxRedirects: 5}}
	if method == http.MethodHead {
		request.Policy.Purpose = "kuaishou-share"
	}
	result, err := p.executor.Do(ctx, request)
	if err != nil {
		return fetch.Response{}, err
	}
	if !allowedPageURL(result.URL) || int64(len(result.Body)) > request.Policy.MaxBytes {
		return fetch.Response{}, fetch.ErrPolicy
	}
	for _, hop := range result.History {
		if !allowedPageURL(hop) {
			return fetch.Response{}, fetch.ErrPolicy
		}
	}
	return result, nil
}

func contentID(raw string) (kind, id string) {
	for _, candidate := range contentPaths {
		if match := candidate.pattern.FindStringSubmatch(raw); match != nil {
			return candidate.kind, match[1]
		}
	}
	return "", ""
}

func failure(code int, message string) unified.Object {
	return unified.Object{"code": code, "msg": message}
}

func adaptLegacy(legacy unified.Object, source string, now int64) unified.Object {
	code, ok := unified.PHPInt(legacy["code"])
	if !ok {
		return unified.ContractError("UPSTREAM_INVALID_RESPONSE", "解析器返回格式异常", false)
	}
	raw := unified.Map(legacy["data"])
	if code != 200 || raw == nil {
		kind := "UPSTREAM_UNAVAILABLE"
		switch code {
		case -1, 0, 201, 400:
			kind = "INVALID_INPUT"
		case 401, 403, 412:
			kind = "UPSTREAM_BLOCKED"
		case 404:
			kind = "CONTENT_UNAVAILABLE"
		case 429:
			kind = "RATE_LIMITED"
		case 408, 504:
			kind = "UPSTREAM_TIMEOUT"
		case 502:
			kind = "UPSTREAM_INVALID_RESPONSE"
		}
		message, valid := legacy["msg"].(string)
		if !valid {
			message = "上游解析暂时不可用"
		}
		return unified.ContractError(kind, message, kind == "RATE_LIMITED" || kind == "UPSTREAM_TIMEOUT" || kind == "UPSTREAM_UNAVAILABLE")
	}
	data := unified.SimpleData("kuaishou", raw, source, now)
	if len(unified.Slice(data["items"])) == 0 {
		return unified.ContractError("NO_MEDIA", "作品未提供可用媒体", false)
	}
	return unified.FinalizeData(data, now)
}

// AllowedBrowserFetchURL reports whether raw is a direct HTTPS Kuaishou CDN
// media URL (*.kwaicdn.com, *.kwimgs.com, or *.yximgs.com) verified to support
// credential-free, Referer-free browser CORS Range reads.
func AllowedBrowserFetchURL(raw string) bool {
	if len(raw) < 8 || len(raw) > 8192 || strings.Contains(raw, "#") || unified.MediaURL(raw) != raw {
		return false
	}
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f || r == '\\' {
			return false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" || u.Scheme != "https" || strings.HasSuffix(u.Host, ":") || (u.Port() != "" && u.Port() != "443") {
		return false
	}
	for _, b := range []byte(u.Host) {
		if b > 127 {
			return false
		}
	}
	host := strings.ToLower(u.Hostname())
	return hasCDNSubdomain(host, ".kwaicdn.com") || hasCDNSubdomain(host, ".kwimgs.com") || hasCDNSubdomain(host, ".yximgs.com")
}

func hasCDNSubdomain(host, suffix string) bool {
	if !strings.HasSuffix(host, suffix) || len(host) <= len(suffix) {
		return false
	}
	prefix := host[:len(host)-len(suffix)]
	for _, label := range strings.Split(prefix, ".") {
		if label == "" || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	return true
}

// PreparePublic annotates direct HTTPS Kuaishou CDN sources with
// browser_fetch="allowed" at the public API boundary while preserving frozen
// PHP baseline parser outputs.
func PreparePublic(ctx context.Context, platform string, payload unified.Object, now int64) (unified.Object, error) {
	if platform != "kuaishou" || payload["code"] != "OK" {
		return payload, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	result := unified.Clone(payload)
	data := unified.Map(result["data"])
	for _, rawItem := range unified.Slice(data["items"]) {
		item := unified.Map(rawItem)
		if def := unified.Map(item["default"]); def != nil {
			markDeliveryBrowserFetch(unified.Map(def["delivery"]))
		}
		for _, rawVariant := range unified.Slice(item["variants"]) {
			markDeliveryBrowserFetch(unified.Map(unified.Map(rawVariant)["delivery"]))
		}
	}
	for _, rawAttachment := range unified.Slice(data["attachments"]) {
		resource := unified.Map(unified.Map(rawAttachment)["resource"])
		markDeliveryBrowserFetch(unified.Map(resource["delivery"]))
	}
	return result, nil
}

func markDeliveryBrowserFetch(delivery unified.Object) {
	if delivery == nil {
		return
	}
	switch unified.Str(delivery["kind"]) {
	case "file":
		for _, rawSource := range unified.Slice(delivery["sources"]) {
			source := unified.Map(rawSource)
			if source == nil {
				continue
			}
			if source["access"] != nil && source["access"] != "direct" {
				continue
			}
			if source["browser_fetch"] != nil && source["browser_fetch"] != "unknown" {
				continue
			}
			rawURL := unified.Str(source["url"])
			if strings.HasPrefix(rawURL, "http://tx2.a.yximgs.com/") {
				upgraded := "https://" + strings.TrimPrefix(rawURL, "http://")
				if AllowedBrowserFetchURL(upgraded) {
					source["url"] = upgraded
					rawURL = upgraded
				}
			}
			if AllowedBrowserFetchURL(rawURL) {
				source["browser_fetch"] = "allowed"
			}
		}
	case "pair", "mux":
		for _, rawResource := range unified.Slice(delivery["resources"]) {
			markDeliveryBrowserFetch(unified.Map(unified.Map(rawResource)["delivery"]))
		}
	}
}
