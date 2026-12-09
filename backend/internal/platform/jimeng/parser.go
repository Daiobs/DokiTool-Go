// Package jimeng implements zero-cookie native Go parsing for Jimeng (Dreamina CN)
// public works (effect_type 8011/210/53/9/109 + /s/ shortlinks) and compatible
// overseas Dreamina share links.
package jimeng

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/urlpolicy"
)

const (
	jimengUA            = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
	jimengMwebMgetURL   = "https://jimeng.jianying.com/mweb/v1/mget_item_info"
	jimengCommMgetURL   = "https://jimeng.jianying.com/community/v1/mget_item_info"
	jimengCommAppID     = "581595"
	apiTimeout          = 12 * time.Second
	apiMaxBytes         = 4 << 20
	dreaminaPageMaxByte = 4 << 20
	shortLinkHopTimeout = 6 * time.Second
	shortLinkMaxBytes   = 64 << 10
	shortLinkMaxHops    = 3
)

var (
	modernRouterDataRE = regexp.MustCompile(`(?is)<script[^>]*\bid=["']__MODERN_ROUTER_DATA__["'][^>]*>(.*?)</script>`)
)

type Parser struct {
	executor fetch.Executor
	clock    func() time.Time
}

func New(executor fetch.Executor) *Parser {
	return NewWithClock(executor, time.Now)
}

func NewWithClock(executor fetch.Executor, clock func() time.Time) *Parser {
	if clock == nil {
		clock = time.Now
	}
	return &Parser{executor: executor, clock: clock}
}

func (p *Parser) Parse(ctx context.Context, input string, now int64) (unified.Object, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p == nil || p.executor == nil {
		return nil, fmt.Errorf("jimeng request executor is not configured")
	}

	itemID, canonicalURL, isShortLink, isDreamina, ok := urlpolicy.ExtractJimengTarget(input)
	if !ok {
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("INVALID_INPUT", "请输入有效的即梦（Jimeng / Dreamina）作品链接或 /s/ 短链", false), nil
	}

	if isShortLink {
		resolvedID, resolvedCanon, resolvedDreamina, problem, err := p.resolveShortLink(ctx, canonicalURL, isDreamina)
		if err != nil {
			return nil, err
		}
		if problem != nil {
			return problem, nil
		}
		itemID, canonicalURL, isDreamina = resolvedID, resolvedCanon, resolvedDreamina
	}

	if isDreamina {
		return p.parseDreamina(ctx, itemID, canonicalURL, now)
	}
	return p.parseJimengCN(ctx, itemID, canonicalURL, now)
}

func (p *Parser) resolveShortLink(ctx context.Context, startURL string, isDreamina bool) (string, string, bool, unified.Object, error) {
	allowedHost := "jimeng.jianying.com"
	if isDreamina {
		allowedHost = "dreamina.capcut.com"
	}
	current := startURL
	for hop := 0; hop < shortLinkMaxHops; hop++ {
		if err := ctx.Err(); err != nil {
			return "", "", false, nil, err
		}
		target := current
		resp, err := p.executor.Do(ctx, fetch.Request{
			URL:    target,
			Method: http.MethodGet,
			Header: http.Header{
				"Accept":     {"text/html,application/xhtml+xml,*/*;q=0.8"},
				"User-Agent": {jimengUA},
			},
			Policy: fetch.Policy{
				Purpose: "jimeng-shortlink",
				AllowedURL: func(raw string) bool {
					return raw == target && fetch.AllowHosts(allowedHost)(raw)
				},
				Timeout:         shortLinkHopTimeout,
				MaxBytes:        shortLinkMaxBytes,
				FollowRedirects: false,
			},
		})
		if err != nil {
			if ctx.Err() != nil {
				return "", "", false, nil, ctx.Err()
			}
			if errors.Is(err, fetch.ErrLimit) {
				// Invalid /s/ shortlinks can land on large non-redirecting HTML SPA pages;
				// treat oversized non-redirect responses as caller-scoped unavailable links.
				unified.MarkCallerScopedFailure(ctx)
				return "", "", false, unified.ContractError("CONTENT_UNAVAILABLE", "该即梦短链已失效或未指向公开作品", false), nil
			}
			if isTimeoutErr(err) {
				return "", "", false, unified.ContractError("UPSTREAM_TIMEOUT", "即梦短链解析超时，请稍后重试", true), nil
			}
			return "", "", false, unified.ContractError("UPSTREAM_UNAVAILABLE", "即梦短链暂时无法解析，请稍后重试", true), nil
		}

		switch {
		case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
			unified.MarkCallerScopedFailure(ctx)
			return "", "", false, unified.ContractError("CONTENT_UNAVAILABLE", "该即梦短链已失效或作品不存在", false), nil
		case resp.StatusCode == http.StatusTooManyRequests:
			return "", "", false, p.rateLimitedError("即梦请求过于频繁，请稍后重试", resp.Header.Get("Retry-After")), nil
		case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
			return "", "", false, unified.ContractError("UPSTREAM_BLOCKED", "即梦暂时拒绝访问，请稍后重试", true), nil
		case isHTTPRedirectStatus(resp.StatusCode):
			locs := resp.Header.Values("Location")
			if len(locs) != 1 || strings.TrimSpace(locs[0]) == "" {
				unified.MarkCallerScopedFailure(ctx)
				return "", "", false, unified.ContractError("UPSTREAM_INVALID_RESPONSE", "即梦短链跳转目标无效或缺失", false), nil
			}
			nextURL, ok := resolveSameHostRedirect(target, strings.TrimSpace(locs[0]), allowedHost)
			if !ok {
				unified.MarkCallerScopedFailure(ctx)
				return "", "", false, unified.ContractError("UPSTREAM_INVALID_RESPONSE", "即梦短链跳转目标异常", false), nil
			}
			// Check for valid target BEFORE auth/challenge path detection so benign query
			// parameters on legitimate work URLs are never misclassified as verification gates.
			if nextID, nextCanon, nextShort, nextDream, valid := urlpolicy.ExtractJimengTarget(nextURL); valid {
				if !nextShort && nextID != "" {
					return nextID, nextCanon, nextDream, nil, nil
				}
				current = nextCanon
				continue
			}
			if isChallengeRedirectPath(nextURL) {
				return "", "", false, unified.ContractError("UPSTREAM_BLOCKED", "即梦触发访问验证，请稍后重试", true), nil
			}
			unified.MarkCallerScopedFailure(ctx)
			return "", "", false, unified.ContractError("CONTENT_UNAVAILABLE", "无法从即梦短链识别有效作品 ID，可能已失效", false), nil
		case resp.StatusCode >= http.StatusInternalServerError:
			return "", "", false, unified.ContractError("UPSTREAM_UNAVAILABLE", "即梦短链服务暂时不可用，请稍后重试", true), nil
		case resp.StatusCode == http.StatusOK && len(resp.Body) == 0:
			// Explicit bdms silent empty-body block guard (HTTP 200 0 B).
			return "", "", false, unified.ContractError("UPSTREAM_BLOCKED", "即梦短链返回空响应（可能触发风控限制），请稍后重试", true), nil
		case resp.StatusCode == http.StatusOK || (resp.StatusCode >= 400 && resp.StatusCode < 500):
			unified.MarkCallerScopedFailure(ctx)
			return "", "", false, unified.ContractError("CONTENT_UNAVAILABLE", "该即梦短链已失效或未指向公开作品", false), nil
		default:
			return "", "", false, unified.ContractError("UPSTREAM_UNAVAILABLE", "即梦短链返回异常状态，请稍后重试", true), nil
		}
	}
	unified.MarkCallerScopedFailure(ctx)
	return "", "", false, unified.ContractError("UPSTREAM_INVALID_RESPONSE", "即梦短链跳转次数超过限制", false), nil
}

func isHTTPRedirectStatus(code int) bool {
	switch code {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return true
	default:
		return false
	}
}

func isChallengeRedirectPath(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	lowerPath := strings.ToLower(u.Path)
	return strings.Contains(lowerPath, "captcha") ||
		strings.Contains(lowerPath, "verify") ||
		strings.Contains(lowerPath, "login") ||
		strings.Contains(lowerPath, "passport")
}

func resolveSameHostRedirect(baseRaw, loc, allowedHost string) (string, bool) {
	base, err := url.Parse(baseRaw)
	if err != nil {
		return "", false
	}
	ref, err := url.Parse(loc)
	if err != nil {
		return "", false
	}
	resolved := base.ResolveReference(ref)
	if resolved == nil || resolved.User != nil || resolved.Opaque != "" || strings.HasSuffix(resolved.Host, ":") {
		return "", false
	}
	scheme := strings.ToLower(resolved.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", false
	}
	if port := resolved.Port(); port != "" && !((scheme == "https" && port == "443") || (scheme == "http" && port == "80")) {
		return "", false
	}
	rawHost := strings.ToLower(resolved.Hostname())
	if strings.HasSuffix(rawHost, "..") {
		return "", false
	}
	host := strings.TrimSuffix(rawHost, ".")
	if host != allowedHost {
		return "", false
	}
	resolved.Scheme = "https"
	resolved.Host = host
	return resolved.String(), true
}

func (p *Parser) postJimengJSON(ctx context.Context, endpoint, purpose string, payload any, extraHeaders map[string]string) (fetch.Response, unified.Object, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return fetch.Response{}, nil, err
	}
	headers := http.Header{
		"User-Agent":   {jimengUA},
		"Content-Type": {"application/json"},
		"Accept":       {"application/json, text/plain, */*"},
	}
	for k, v := range extraHeaders {
		headers.Set(k, v)
	}
	resp, err := p.executor.Do(ctx, fetch.Request{
		URL:    endpoint,
		Method: http.MethodPost,
		Header: headers,
		Body:   body,
		Policy: fetch.Policy{
			Purpose:         purpose,
			AllowedURL:      fetch.AllowHosts("jimeng.jianying.com"),
			Timeout:         apiTimeout,
			MaxBytes:        apiMaxBytes,
			FollowRedirects: false,
		},
	})
	if err != nil {
		if ctx.Err() != nil {
			return fetch.Response{}, nil, ctx.Err()
		}
		if isTimeoutErr(err) {
			return fetch.Response{}, unified.ContractError("UPSTREAM_TIMEOUT", "即梦上游请求超时，请稍后重试", true), nil
		}
		return fetch.Response{}, unified.ContractError("UPSTREAM_UNAVAILABLE", "即梦上游暂时不可用，请稍后重试", true), nil
	}
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		return resp, p.rateLimitedError("即梦请求过于频繁，请稍后重试", resp.Header.Get("Retry-After")), nil
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return resp, unified.ContractError("UPSTREAM_BLOCKED", "即梦暂时拒绝访问，请稍后重试", true), nil
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
		return resp, unified.ContractError("CONTENT_UNAVAILABLE", "该即梦作品不存在或已下架", false), nil
	case resp.StatusCode != http.StatusOK:
		return resp, unified.ContractError("UPSTREAM_UNAVAILABLE", "即梦上游服务暂时不可用，请稍后重试", true), nil
	}
	if len(resp.Body) == 0 {
		// Explicit bdms silent empty-body block guard (HTTP 200 0 B).
		return resp, unified.ContractError("UPSTREAM_BLOCKED", "即梦上游返回空响应（可能触发风控限制），请稍后重试", true), nil
	}
	return resp, nil, nil
}

func (p *Parser) parseJimengCN(ctx context.Context, itemID, canonicalURL string, now int64) (unified.Object, error) {
	if !urlpolicy.ValidJimengItemID(itemID) {
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("INVALID_INPUT", "即梦作品 ID 无效", false), nil
	}

	reqPayload := map[string][]string{"item_id_list": {itemID}}
	mwebResp, problem, err := p.postJimengJSON(ctx, jimengMwebMgetURL, "jimeng-mweb-mget", reqPayload, nil)
	if err != nil {
		return nil, err
	}
	if problem != nil {
		if unified.Str(unified.Map(problem["error"])["code"]) == "CONTENT_UNAVAILABLE" {
			unified.MarkCallerScopedFailure(ctx)
		}
		return problem, nil
	}

	var mwebEnv mwebMgetEnvelope
	if err := json.Unmarshal(mwebResp.Body, &mwebEnv); err != nil {
		return unified.ContractError("UPSTREAM_INVALID_RESPONSE", "即梦作品元数据解析失败，请稍后重试", true), nil
	}
	if retErr := classifyJimengRet(ctx, mwebEnv.Ret.String(), mwebEnv.ErrMsg); retErr != nil {
		return retErr, nil
	}

	var mwebItem *mwebEffectItem
	if mwebEnv.Data != nil {
		for i := range mwebEnv.Data.EffectItemList {
			candidate := &mwebEnv.Data.EffectItemList[i]
			if candidate.CommonAttr != nil && strings.TrimSpace(candidate.CommonAttr.ID) == itemID {
				mwebItem = candidate
				break
			}
		}
		if mwebItem == nil && len(mwebEnv.Data.EffectItemList) > 0 {
			mwebItem = &mwebEnv.Data.EffectItemList[0]
		}
	}

	mwebUsable := mwebItemHasUsableMedia(mwebItem)
	needComm := mwebItem == nil ||
		(mwebItem.CommonAttr != nil && mwebItem.CommonAttr.EffectType == 8011) ||
		!mwebUsable

	var commEntry *commCreativeEntry
	var commProblem unified.Object
	if needComm {
		commResp, cProb, cErr := p.postJimengJSON(
			ctx,
			jimengCommMgetURL,
			"jimeng-comm-mget",
			reqPayload,
			map[string]string{"appid": jimengCommAppID},
		)
		if cErr != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if !mwebUsable {
				return nil, cErr
			}
		} else if cProb != nil {
			commProblem = cProb
		} else {
			var commEnv commMgetEnvelope
			if jsonErr := json.Unmarshal(commResp.Body, &commEnv); jsonErr != nil {
				commProblem = unified.ContractError("UPSTREAM_INVALID_RESPONSE", "即梦社区作品元数据解析失败，请稍后重试", true)
			} else if cRetErr := classifyJimengRet(ctx, commEnv.Ret.String(), commEnv.ErrMsg); cRetErr != nil {
				commProblem = cRetErr
			} else if commEnv.Data != nil {
				commEntry = findCommEntry(commEnv.Data.CreativeList, itemID)
			}
		}
	}

	if !mwebUsable && commEntry == nil {
		if commProblem != nil {
			if unified.Str(unified.Map(commProblem["error"])["code"]) == "CONTENT_UNAVAILABLE" {
				unified.MarkCallerScopedFailure(ctx)
			}
			return commProblem, nil
		}
		unified.MarkCallerScopedFailure(ctx)
		if mwebItem == nil {
			return unified.ContractError("CONTENT_UNAVAILABLE", "该即梦作品不存在、已删除或不可公开访问", false), nil
		}
		return unified.ContractError("NO_MEDIA", "该即梦作品未提供可下载的视频或图片", false), nil
	}

	if isPrivateJimengItem(mwebItem, commEntry) {
		unified.MarkContentBoundaryFailure(ctx)
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("CONTENT_UNAVAILABLE", "该即梦作品为私密内容，无法公开解析", false), nil
	}

	return formatJimengCN(mwebItem, commEntry, itemID, canonicalURL, now), nil
}

func (p *Parser) parseDreamina(ctx context.Context, itemID, canonicalURL string, now int64) (unified.Object, error) {
	resp, err := p.executor.Do(ctx, fetch.Request{
		URL:    canonicalURL,
		Method: http.MethodGet,
		Header: http.Header{
			"Accept":          {"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"},
			"Accept-Language": {"en-US,en;q=0.9"},
			"User-Agent":      {jimengUA},
		},
		Policy: fetch.Policy{
			Purpose:         "dreamina-share-page",
			AllowedURL:      fetch.AllowHosts("dreamina.capcut.com"),
			Timeout:         apiTimeout,
			MaxBytes:        dreaminaPageMaxByte,
			FollowRedirects: false,
		},
	})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if isTimeoutErr(err) {
			return unified.ContractError("UPSTREAM_TIMEOUT", "Dreamina 上游请求超时，请稍后重试", true), nil
		}
		return unified.ContractError("UPSTREAM_UNAVAILABLE", "Dreamina 上游暂时不可用，请稍后重试", true), nil
	}
	switch {
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("CONTENT_UNAVAILABLE", "该 Dreamina 作品不存在或已下架", false), nil
	case resp.StatusCode == http.StatusTooManyRequests:
		return p.rateLimitedError("Dreamina 请求过于频繁，请稍后重试", resp.Header.Get("Retry-After")), nil
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return unified.ContractError("UPSTREAM_BLOCKED", "Dreamina 暂时拒绝访问，请稍后重试", true), nil
	case resp.StatusCode != http.StatusOK:
		return unified.ContractError("UPSTREAM_UNAVAILABLE", "Dreamina 上游服务暂时不可用，请稍后重试", true), nil
	}
	if len(resp.Body) == 0 {
		return unified.ContractError("UPSTREAM_BLOCKED", "Dreamina 上游返回空响应（可能触发风控限制），请稍后重试", true), nil
	}

	m := modernRouterDataRE.FindSubmatch(resp.Body)
	if len(m) < 2 {
		return unified.ContractError("UPSTREAM_INVALID_RESPONSE", "Dreamina 分享页未包含有效作品数据", true), nil
	}
	var routerData dreaminaRouterData
	if err := json.Unmarshal(m[1], &routerData); err != nil {
		return unified.ContractError("UPSTREAM_INVALID_RESPONSE", "Dreamina 分享页数据解析失败", true), nil
	}
	landing := extractDreaminaLanding(&routerData)
	if landing == nil {
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("CONTENT_UNAVAILABLE", "该 Dreamina 作品不存在或暂不支持此分享页形态", false), nil
	}
	if landing.ErrNo != 0 {
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("CONTENT_UNAVAILABLE", "该 Dreamina 作品已失效或不可公开访问", false), nil
	}
	return formatDreaminaLanding(landing, itemID, canonicalURL, now), nil
}

func (p *Parser) rateLimitedError(message, rawRetryAfter string) unified.Object {
	payload := unified.ContractError("RATE_LIMITED", message, true)
	if secs := parseRetryAfterSeconds(rawRetryAfter, p.clock()); secs > 0 {
		unified.Map(payload["error"])["retry_after_seconds"] = secs
	}
	return payload
}

func parseRetryAfterSeconds(raw string, now time.Time) int {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0
	}
	if secs, err := strconv.Atoi(trimmed); err == nil {
		if secs > 0 {
			return secs
		}
		return 0
	}
	if t, err := http.ParseTime(trimmed); err == nil {
		delta := int(math.Ceil(t.Sub(now).Seconds()))
		if delta > 0 {
			return delta
		}
	}
	return 0
}

func classifyJimengRet(ctx context.Context, ret, errmsg string) unified.Object {
	r := strings.TrimSpace(ret)
	if r == "0" {
		return nil
	}
	if r == "" {
		return unified.ContractError("UPSTREAM_INVALID_RESPONSE", "即梦业务接口返回异常格式，请稍后重试", true)
	}
	switch r {
	case "1000":
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("INVALID_INPUT", "即梦作品参数无效", false)
	case "2032":
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("CONTENT_UNAVAILABLE", "该即梦作品不存在或已下架", false)
	case "1015":
		unified.MarkContentBoundaryFailure(ctx)
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("UPSTREAM_BLOCKED", "该即梦作品需要登录权限或受限访问", false)
	default:
		low := strings.ToLower(errmsg)
		if strings.Contains(low, "not exist") || strings.Contains(low, "deleted") {
			unified.MarkCallerScopedFailure(ctx)
			return unified.ContractError("CONTENT_UNAVAILABLE", "该即梦作品不存在或已下架", false)
		}
		return unified.ContractError("UPSTREAM_UNAVAILABLE", "即梦业务接口返回异常，请稍后重试", true)
	}
}

func isPrivateJimengItem(mwebItem *mwebEffectItem, commEntry *commCreativeEntry) bool {
	if commEntry != nil {
		if commEntry.Creation != nil && commEntry.Creation.PublishedFacts != nil && commEntry.Creation.PublishedFacts.IsPrivate {
			return true
		}
		if commEntry.Image != nil && commEntry.Image.PublishedFacts != nil && commEntry.Image.PublishedFacts.IsPrivate {
			return true
		}
	}
	_ = mwebItem
	return false
}

func isTimeoutErr(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}
