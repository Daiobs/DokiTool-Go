// Package doubao implements anonymous native Go parsing for Doubao public
// /thread/<token> share pages via prefix-matched L0 JSON APIs, dual-shape SSR
// fallback, and lazy per-request anonymous ttwid video/URL refresh.
package doubao

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/urlpolicy"
)

const (
	doubaoUA             = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
	doubaoBaseQuery      = "aid=497858&device_platform=web&version_code=20800&pc_version=3.49.0"
	doubaoIMShareURL     = "https://www.doubao.com/im/message/share/get?" + doubaoBaseQuery + "&samantha_web=1"
	doubaoSnapshotURL    = "https://www.doubao.com/samantha/thread/share/snapshot/get?" + doubaoBaseQuery + "&samantha_web=1"
	doubaoCollectionURL  = "https://www.doubao.com/samantha/collection/thread/share?" + doubaoBaseQuery + "&samantha_web=1"
	doubaoBookmarkURL    = "https://www.doubao.com/samantha/bookmark/dir/share/conversation/get?" + doubaoBaseQuery + "&samantha_web=1"
	doubaoAliceShareURL  = "https://www.doubao.com/alice/message/share/get?samantha_web=0&" + doubaoBaseQuery
	doubaoGetPlayInfoURL = "https://www.doubao.com/samantha/video/get_play_info?aid=497858&device_platform=web&version_code=20800"
	doubaoRefreshURL     = "https://www.doubao.com/alice/upload/refresh_file_url?aid=497858&device_platform=web&version_code=20800"

	apiTimeout      = 12 * time.Second
	ssrTimeout      = 12 * time.Second
	refreshTimeout  = 8 * time.Second
	apiMaxBytes     = 6 << 20
	ssrMaxBytes     = 6 << 20
	refreshMaxBytes = 1 << 20
	maxRefreshCalls = 12
	expiryMarginSec = 60
)

var (
	scriptTagRE  = regexp.MustCompile(`(?is)<script([^>]*)>(.*?)</script>`)
	fnArgsSingle = regexp.MustCompile(`(?i)data-fn-args='([^']*)'`)
	fnArgsDouble = regexp.MustCompile(`(?i)data-fn-args="([^"]*)"`)
	ttwidPairRE  = regexp.MustCompile(`(?i)^ttwid=([^;\r\n]+)`)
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
		return nil, fmt.Errorf("doubao request executor is not configured")
	}

	shareID, canonicalURL, ok := urlpolicy.ExtractDoubaoTarget(input)
	if !ok {
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("INVALID_INPUT", "请输入有效的豆包（Doubao）公开分享链接（https://www.doubao.com/thread/...）", false), nil
	}

	var anonTTWID string
	ssrFetched := false

	// Primary path: direct pure-L0 prefix-matched JSON API (immune to datacenter CSR empty shells).
	snap, shareInfo, apiProblem, apiErr := p.fetchShareViaL0API(ctx, shareID)
	if apiErr != nil {
		return nil, apiErr
	}

	// Only fall back to SSR HTML on non-business transport/parse failures (never override confirmed
	// business errors like expired/deleted/enterprise share).
	if snap == nil && (apiProblem == nil || isRetryableAPIProblem(apiProblem)) {
		ssrSnap, ssrInfo, ssrTTWID, ssrProblem, ssrErr := p.fetchShareViaSSR(ctx, canonicalURL)
		ssrFetched = true
		if ssrTTWID != "" {
			anonTTWID = ssrTTWID
		}
		if ssrErr != nil {
			return nil, ssrErr
		}
		if ssrSnap != nil {
			snap = ssrSnap
			if shareInfo == nil {
				shareInfo = ssrInfo
			}
			apiProblem = nil
		} else if apiProblem == nil && ssrProblem != nil {
			apiProblem = ssrProblem
		}
	}

	if snap == nil {
		if apiProblem != nil {
			if unified.Str(unified.Map(apiProblem["error"])["code"]) == "CONTENT_UNAVAILABLE" {
				unified.MarkCallerScopedFailure(ctx)
			}
			return apiProblem, nil
		}
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享不存在、已失效或暂不支持公开解析", false), nil
	}

	if shareInfo != nil {
		if bizErr := classifyShareInfoAccess(shareInfo); bizErr != nil {
			unified.MarkCallerScopedFailure(ctx)
			return bizErr, nil
		}
	}

	extracted := extractCreationsFromSnapshot(snap, now)
	if len(extracted.images) == 0 && len(extracted.videos) == 0 {
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("NO_MEDIA", "该豆包分享中未包含可下载的 AI 生成图片或视频", false), nil
	}

	// Lazy per-request anonymous ttwid acquisition ONLY when video playback info or p11/expired refresh is needed.
	needsTTWID := len(extracted.videos) > 0
	if !needsTTWID {
		for _, img := range extracted.images {
			if needsImageRefresh(img.primaryURL, now) {
				needsTTWID = true
				break
			}
		}
	}
	if needsTTWID && anonTTWID == "" && !ssrFetched {
		if tok, err := p.acquireAnonymousTTWID(ctx, canonicalURL); err == nil {
			anonTTWID = tok
		}
	}

	// Enrich videos via get_play_info (7-day H.264 primary + keep higher-pixel unexpired SSR stream)
	// and refresh expired/p11 covers and p11/expired images via refresh_file_url.
	refreshBudget := maxRefreshCalls
	if anonTTWID != "" {
		for i := range extracted.videos {
			v := &extracted.videos[i]
			if v.vid != "" {
				if playInfos, err := p.fetchVideoPlayInfo(ctx, v.vid, anonTTWID); err == nil && len(playInfos) > 0 {
					v.playInfos = playInfos
				}
			}
			if refreshBudget > 0 && v.posterURL != "" && needsImageRefresh(v.posterURL, now) {
				refreshBudget--
				if mainU, backU, ok := p.refreshFileURL(ctx, v.posterURL, anonTTWID); ok {
					v.refreshedPosterURL = pickNonColdURL(mainU, backU)
				}
			}
		}
		for i := range extracted.images {
			img := &extracted.images[i]
			if refreshBudget <= 0 || !needsImageRefresh(img.primaryURL, now) {
				continue
			}
			refreshBudget--
			if mainU, backU, ok := p.refreshFileURL(ctx, img.primaryURL, anonTTWID); ok {
				img.refreshedMainURL = mainU
				img.refreshedBackURL = backU
			}
		}
	}

	return formatDoubaoResult(extracted, shareInfo, shareID, canonicalURL, now), nil
}

func (p *Parser) fetchShareViaL0API(ctx context.Context, shareID string) (map[string]any, *doubaoShareInfo, unified.Object, error) {
	var endpoint, method, purpose string
	var body []byte
	var err error

	switch {
	case strings.HasPrefix(shareID, "x"):
		endpoint = doubaoIMShareURL
		method = http.MethodPost
		purpose = "doubao-im-share"
		body, err = json.Marshal(map[string]any{
			"share_id":                   shareID,
			"need_bot_info":              true,
			"need_lazy_load_big_message": false,
			"need_lazy_load_thread_msg":  false,
		})
	case strings.HasPrefix(shareID, "w"):
		endpoint = doubaoSnapshotURL + "&share_id=" + url.QueryEscape(shareID) + "&need_bot=false"
		method = http.MethodPost
		purpose = "doubao-thread-snapshot"
		body, err = json.Marshal(map[string]any{
			"share_id": shareID,
			"need_bot": false,
		})
	case strings.HasPrefix(shareID, "c"):
		endpoint = doubaoCollectionURL + "&share_id=" + url.QueryEscape(shareID) + "&need_bot=false"
		method = http.MethodGet
		purpose = "doubao-collection-share"
	case strings.HasPrefix(shareID, "d"):
		endpoint = doubaoBookmarkURL + "&share_id=" + url.QueryEscape(shareID) + "&need_bot=false"
		method = http.MethodPost
		purpose = "doubao-bookmark-share"
		body, err = json.Marshal(map[string]any{
			"share_id": shareID,
			"need_bot": false,
		})
	default:
		endpoint = doubaoAliceShareURL
		method = http.MethodPost
		purpose = "doubao-alice-share"
		body, err = json.Marshal(map[string]any{
			"share_id": shareID,
		})
	}
	if err != nil {
		return nil, nil, nil, err
	}

	headers := http.Header{
		"User-Agent": {doubaoUA},
		"Accept":     {"application/json, text/plain, */*"},
	}
	if method == http.MethodPost {
		headers.Set("Content-Type", "application/json")
	}

	resp, doErr := p.executor.Do(ctx, fetch.Request{
		URL:    endpoint,
		Method: method,
		Header: headers,
		Body:   body,
		Policy: fetch.Policy{
			Purpose:         purpose,
			AllowedURL:      fetch.AllowHosts("www.doubao.com"),
			Timeout:         apiTimeout,
			MaxBytes:        apiMaxBytes,
			FollowRedirects: false,
		},
	})
	if doErr != nil {
		if ctx.Err() != nil {
			return nil, nil, nil, ctx.Err()
		}
		if isTimeoutErr(doErr) {
			return nil, nil, unified.ContractError("UPSTREAM_TIMEOUT", "豆包上游请求超时，请稍后重试", true), nil
		}
		return nil, nil, unified.ContractError("UPSTREAM_UNAVAILABLE", "豆包上游暂时不可用，请稍后重试", true), nil
	}

	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		return nil, nil, unified.ContractError("RATE_LIMITED", "豆包请求过于频繁，请稍后重试", true), nil
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return nil, nil, unified.ContractError("UPSTREAM_BLOCKED", "豆包暂时拒绝访问，请稍后重试", true), nil
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
		return nil, nil, unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享不存在或已失效", false), nil
	case resp.StatusCode != http.StatusOK || len(resp.Body) == 0:
		return nil, nil, unified.ContractError("UPSTREAM_UNAVAILABLE", "豆包上游返回异常状态，请稍后重试", true), nil
	}

	var env doubaoAPIEnvelope
	if jsonErr := json.Unmarshal(resp.Body, &env); jsonErr != nil {
		return nil, nil, unified.ContractError("UPSTREAM_INVALID_RESPONSE", "豆包分享数据解析失败，请稍后重试", true), nil
	}
	if env.Code != 0 {
		return nil, nil, classifyDoubaoBusinessCode(env.Code, firstNonEmpty(env.Msg, env.Message)), nil
	}

	if env.Data == nil {
		return nil, nil, unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享不存在或未返回公开内容", false), nil
	}
	var snap map[string]any
	if len(env.Data.MessageSnapshot) > 0 && string(env.Data.MessageSnapshot) != "null" {
		_ = json.Unmarshal(env.Data.MessageSnapshot, &snap)
	}
	if snap == nil {
		return nil, env.Data.ShareInfo, unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享未包含公开对话内容或类型暂不支持", false), nil
	}
	return snap, env.Data.ShareInfo, nil, nil
}

func (p *Parser) fetchShareViaSSR(ctx context.Context, canonicalURL string) (map[string]any, *doubaoShareInfo, string, unified.Object, error) {
	resp, err := p.executor.Do(ctx, fetch.Request{
		URL:    canonicalURL,
		Method: http.MethodGet,
		Header: http.Header{
			"User-Agent":      {doubaoUA},
			"Accept":          {"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"},
			"Accept-Language": {"zh-CN,zh;q=0.9,en;q=0.8"},
		},
		Policy: fetch.Policy{
			Purpose:         "doubao-ssr-page",
			AllowedURL:      fetch.AllowHosts("www.doubao.com"),
			Timeout:         ssrTimeout,
			MaxBytes:        ssrMaxBytes,
			FollowRedirects: false,
		},
	})
	if err != nil {
		if ctx.Err() != nil {
			return nil, nil, "", nil, ctx.Err()
		}
		if isTimeoutErr(err) {
			return nil, nil, "", unified.ContractError("UPSTREAM_TIMEOUT", "豆包页面请求超时，请稍后重试", true), nil
		}
		return nil, nil, "", unified.ContractError("UPSTREAM_UNAVAILABLE", "豆包页面暂时无法访问，请稍后重试", true), nil
	}

	ttwid := extractTTWIDFromHeaders(resp.Header)
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone {
		return nil, nil, ttwid, unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享不存在或已失效", false), nil
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		return nil, nil, ttwid, unified.ContractError("RATE_LIMITED", "豆包请求过于频繁，请稍后重试", true), nil
	}
	if resp.StatusCode != http.StatusOK || len(resp.Body) == 0 {
		return nil, nil, ttwid, unified.ContractError("UPSTREAM_UNAVAILABLE", "豆包页面返回异常，请稍后重试", true), nil
	}

	snap, info, errCode := parseDoubaoSSRHTML(string(resp.Body))
	if errCode != 0 {
		return nil, info, ttwid, classifyDoubaoBusinessCode(errCode, ""), nil
	}
	return snap, info, ttwid, nil, nil
}

func (p *Parser) acquireAnonymousTTWID(ctx context.Context, canonicalURL string) (string, error) {
	resp, err := p.executor.Do(ctx, fetch.Request{
		URL:    canonicalURL,
		Method: http.MethodGet,
		Header: http.Header{
			"User-Agent":      {doubaoUA},
			"Accept":          {"text/html,application/xhtml+xml,*/*;q=0.8"},
			"Accept-Language": {"zh-CN,zh;q=0.9"},
		},
		Policy: fetch.Policy{
			Purpose:         "doubao-anon-session",
			AllowedURL:      fetch.AllowHosts("www.doubao.com"),
			Timeout:         refreshTimeout,
			MaxBytes:        ssrMaxBytes,
			FollowRedirects: false,
		},
	})
	if err != nil {
		return "", err
	}
	return extractTTWIDFromHeaders(resp.Header), nil
}

func (p *Parser) fetchVideoPlayInfo(ctx context.Context, vid, ttwid string) ([]doubaoPlayInfo, error) {
	body, err := json.Marshal(map[string]string{"vid": vid})
	if err != nil {
		return nil, err
	}
	resp, err := p.executor.Do(ctx, fetch.Request{
		URL:    doubaoGetPlayInfoURL,
		Method: http.MethodPost,
		Header: http.Header{
			"User-Agent":   {doubaoUA},
			"Content-Type": {"application/json"},
			"Accept":       {"application/json"},
			"Cookie":       {"ttwid=" + ttwid},
		},
		Body: body,
		Policy: fetch.Policy{
			Purpose:         "doubao-play-info",
			AllowedURL:      func(raw string) bool { return raw == doubaoGetPlayInfoURL && fetch.AllowHosts("www.doubao.com")(raw) },
			Timeout:         refreshTimeout,
			MaxBytes:        refreshMaxBytes,
			FollowRedirects: false,
		},
	})
	if err != nil || resp.StatusCode != http.StatusOK || len(resp.Body) == 0 {
		return nil, err
	}
	var env doubaoPlayInfoEnvelope
	if jsonErr := json.Unmarshal(resp.Body, &env); jsonErr != nil || env.Code != 0 || env.Data == nil {
		return nil, jsonErr
	}
	return env.Data.PlayInfos, nil
}

func (p *Parser) refreshFileURL(ctx context.Context, rawURL, ttwid string) (mainURL string, backURL string, ok bool) {
	body, err := json.Marshal(map[string]string{"url": rawURL})
	if err != nil {
		return "", "", false
	}
	resp, err := p.executor.Do(ctx, fetch.Request{
		URL:    doubaoRefreshURL,
		Method: http.MethodPost,
		Header: http.Header{
			"User-Agent":   {doubaoUA},
			"Content-Type": {"application/json"},
			"Accept":       {"application/json"},
			"Cookie":       {"ttwid=" + ttwid},
		},
		Body: body,
		Policy: fetch.Policy{
			Purpose:         "doubao-refresh-url",
			AllowedURL:      func(raw string) bool { return raw == doubaoRefreshURL && fetch.AllowHosts("www.doubao.com")(raw) },
			Timeout:         refreshTimeout,
			MaxBytes:        refreshMaxBytes,
			FollowRedirects: false,
		},
	})
	if err != nil || resp.StatusCode != http.StatusOK || len(resp.Body) == 0 {
		return "", "", false
	}
	var env doubaoRefreshEnvelope
	if jsonErr := json.Unmarshal(resp.Body, &env); jsonErr != nil || env.Code != 0 || env.Data == nil || len(env.Data.FileURLs) == 0 {
		return "", "", false
	}
	first := env.Data.FileURLs[0]
	mainU := sanitizeDoubaoMediaURL(first.MainURL)
	backU := sanitizeDoubaoMediaURL(first.BackURL)
	if mainU == "" && backU == "" {
		return "", "", false
	}
	return mainU, backU, true
}

func extractTTWIDFromHeaders(h http.Header) string {
	for _, sc := range h.Values("Set-Cookie") {
		trimmed := strings.TrimSpace(sc)
		if m := ttwidPairRE.FindStringSubmatch(trimmed); m != nil && m[1] != "" {
			return m[1]
		}
	}
	return ""
}

func parseDoubaoSSRHTML(htmlText string) (map[string]any, *doubaoShareInfo, int) {
	var parsedChunks []any
	matches := scriptTagRE.FindAllStringSubmatch(htmlText, -1)
	for _, m := range matches {
		if len(m) < 2 || !strings.Contains(m[1], "data-fn-args") {
			continue
		}
		attrs := m[1]
		var argMatch []string
		if sm := fnArgsSingle.FindStringSubmatch(attrs); sm != nil {
			argMatch = sm
		} else if dm := fnArgsDouble.FindStringSubmatch(attrs); dm != nil {
			argMatch = dm
		}
		if len(argMatch) < 2 {
			continue
		}
		decoded := html.UnescapeString(argMatch[1])
		var chunk any
		if err := json.Unmarshal([]byte(decoded), &chunk); err == nil {
			parsedChunks = append(parsedChunks, chunk)
		}
	}
	if len(parsedChunks) == 0 {
		return nil, nil, 0
	}
	expanded := deepExpandJSON(parsedChunks, 0)

	var snap map[string]any
	if snaps := findNodesByKey(expanded, "message_snapshot"); len(snaps) > 0 {
		if m, ok := snaps[0].(map[string]any); ok {
			snap = m
		}
	}
	var shareInfo *doubaoShareInfo
	if infos := findNodesByKey(expanded, "share_info"); len(infos) > 0 {
		if rawBytes, err := json.Marshal(infos[0]); err == nil {
			var si doubaoShareInfo
			if json.Unmarshal(rawBytes, &si) == nil {
				shareInfo = &si
			}
		}
	}
	errCode := 0
	if codes := findNodesByKey(expanded, "shareErrorCode"); len(codes) > 0 {
		errCode = int(anyToInt64(codes[0]))
	}
	return snap, shareInfo, errCode
}

func classifyDoubaoBusinessCode(code int, msg string) unified.Object {
	switch code {
	case 621000004, 621000008, 710018003, 710022001, 710010702, 710020202, 671010000:
		if strings.Contains(msg, "失效") {
			return unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享已失效", false)
		}
		return unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享不存在、已撤回或暂不支持公开访问", false)
	case 710012001, 710012002:
		return unified.ContractError("UPSTREAM_BLOCKED", "豆包上游访问受限，请稍后重试", true)
	default:
		low := strings.ToLower(msg)
		if strings.Contains(msg, "失效") || strings.Contains(msg, "不存在") || strings.Contains(low, "not found") {
			return unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享不存在或已失效", false)
		}
		return unified.ContractError("UPSTREAM_UNAVAILABLE", "豆包业务接口返回异常，请稍后重试", true)
	}
}

func classifyShareInfoAccess(info *doubaoShareInfo) unified.Object {
	if info == nil {
		return nil
	}
	if info.ShareBizType == 2 {
		return unified.ContractError("UPSTREAM_BLOCKED", "该豆包分享属于企业内部内容，无法公开解析", false)
	}
	if info.ShareStatus != 0 && info.ShareStatus != 2 {
		return unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享当前不可公开访问或已失效", false)
	}
	return nil
}

func isRetryableAPIProblem(prob unified.Object) bool {
	if prob == nil {
		return true
	}
	errObj := unified.Map(prob["error"])
	if errObj == nil {
		return true
	}
	if retryable, ok := errObj["retryable"].(bool); ok {
		return retryable
	}
	return false
}

func isTimeoutErr(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}
