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
	maxTTWIDLen     = 512
	expiryMarginSec = 60
)

var (
	fnArgsSingle = regexp.MustCompile(`(?i)data-fn-args='([^']*)'`)
	fnArgsDouble = regexp.MustCompile(`(?i)data-fn-args="([^"]*)"`)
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

	// Only fall back to SSR HTML on non-business, non-rate-limit transport/parse failures
	// (never override confirmed business errors or amplify traffic during upstream HTTP 429).
	if snap == nil && shouldFallbackToSSR(apiProblem) {
		ssrSnap, ssrInfo, ssrTTWID, ssrProblem, ssrErr := p.fetchShareViaSSR(ctx, canonicalURL)
		ssrFetched = true
		if ssrTTWID != "" {
			anonTTWID = ssrTTWID
		}
		if ssrErr != nil {
			return nil, ssrErr
		}
		if ssrInfo != nil && (shareInfo == nil || classifyShareInfoAccess(ssrInfo) != nil) {
			shareInfo = ssrInfo
		}
		if ssrSnap != nil {
			snap = ssrSnap
			apiProblem = nil
		} else if ssrProblem != nil {
			// Propagate authoritative terminal SSR errors (e.g. shareErrorCode 621000008,
			// HTTP 404/410) or explicit upstream rate-limits instead of retaining a stale L0 failure.
			if apiProblem == nil || !isRetryableAPIProblem(ssrProblem) || errorCodeOf(ssrProblem) == "RATE_LIMITED" {
				apiProblem = ssrProblem
			}
		}
	}

	// Check explicit share_info access restrictions (e.g. enterprise-only share_biz_type=2
	// or revoked/expired share_status) BEFORE treating missing message_snapshot as generic
	// CONTENT_UNAVAILABLE so no-snapshot enterprise shares return accurate wording.
	if shareInfo != nil {
		if bizErr := classifyShareInfoAccess(shareInfo); bizErr != nil {
			if errorCodeOf(bizErr) == "UPSTREAM_BLOCKED" {
				unified.MarkContentBoundaryFailure(ctx)
			}
			unified.MarkCallerScopedFailure(ctx)
			return bizErr, nil
		}
	}

	if snap == nil {
		if apiProblem != nil {
			if errorCodeOf(apiProblem) == "CONTENT_UNAVAILABLE" {
				unified.MarkCallerScopedFailure(ctx)
			}
			return apiProblem, nil
		}
		unified.MarkCallerScopedFailure(ctx)
		return unified.ContractError("CONTENT_UNAVAILABLE", "该豆包分享不存在、已失效或暂不支持公开解析", false), nil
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
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		tok, err := p.acquireAnonymousTTWID(ctx, canonicalURL)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
		} else {
			anonTTWID = tok
		}
	}

	// Enrich videos via get_play_info (7-day H.264 primary + keep higher-pixel unexpired SSR stream)
	// and refresh expired/p11 covers and p11/expired images via refresh_file_url under one shared
	// call budget so high-item threads cannot trigger unbounded serial upstream fan-out.
	enrichmentBudget := maxRefreshCalls
	if anonTTWID != "" {
		// Pass 1: video play_info first so video playback streams get budget priority over posters.
		for i := range extracted.videos {
			if enrichmentBudget <= 0 {
				break
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			v := &extracted.videos[i]
			if v.vid == "" {
				continue
			}
			enrichmentBudget--
			playInfos, err := p.fetchVideoPlayInfo(ctx, v.vid, anonTTWID)
			if err != nil && ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if err == nil && len(playInfos) > 0 {
				v.playInfos = playInfos
			}
		}
		// Pass 2: expired or cold-p11 video posters.
		for i := range extracted.videos {
			if enrichmentBudget <= 0 {
				break
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			v := &extracted.videos[i]
			if v.posterURL == "" || !needsImageRefresh(v.posterURL, now) {
				continue
			}
			enrichmentBudget--
			mainU, backU, ok, err := p.refreshFileURL(ctx, v.posterURL, anonTTWID)
			if err != nil && ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if ok {
				v.refreshedPosterURL = pickNonColdURL(mainU, backU)
			}
		}
		// Pass 3: expired or cold-p11 images.
		for i := range extracted.images {
			if enrichmentBudget <= 0 {
				break
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			img := &extracted.images[i]
			if !needsImageRefresh(img.primaryURL, now) {
				continue
			}
			enrichmentBudget--
			mainU, backU, ok, err := p.refreshFileURL(ctx, img.primaryURL, anonTTWID)
			if err != nil && ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if ok {
				img.refreshedMainURL = mainU
				img.refreshedBackURL = backU
			}
		}
	}

	if err := ctx.Err(); err != nil {
		return nil, err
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
		return nil, nil, p.rateLimitedError("豆包请求过于频繁，请稍后重试", resp.Header.Get("Retry-After")), nil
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
		return nil, nil, ttwid, p.rateLimitedError("豆包请求过于频繁，请稍后重试", resp.Header.Get("Retry-After")), nil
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
	if !isValidTTWIDValue(ttwid) {
		return nil, nil
	}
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

func (p *Parser) refreshFileURL(ctx context.Context, rawURL, ttwid string) (mainURL string, backURL string, ok bool, err error) {
	if !isValidTTWIDValue(ttwid) {
		return "", "", false, nil
	}
	body, err := json.Marshal(map[string]string{"url": rawURL})
	if err != nil {
		return "", "", false, err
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
	if err != nil {
		return "", "", false, err
	}
	if resp.StatusCode != http.StatusOK || len(resp.Body) == 0 {
		return "", "", false, nil
	}
	var env doubaoRefreshEnvelope
	if jsonErr := json.Unmarshal(resp.Body, &env); jsonErr != nil || env.Code != 0 || env.Data == nil || len(env.Data.FileURLs) == 0 {
		return "", "", false, nil
	}
	first := env.Data.FileURLs[0]
	mainU := sanitizeDoubaoMediaURL(first.MainURL)
	backU := sanitizeDoubaoMediaURL(first.BackURL)
	if mainU == "" && backU == "" {
		return "", "", false, nil
	}
	return mainU, backU, true, nil
}

// isValidTTWIDValue validates RFC 6265 cookie-octet syntax and a tight length cap
// so blank, control-character, non-ASCII, or oversized Set-Cookie values are never
// forwarded into outbound Cookie headers.
func isValidTTWIDValue(val string) bool {
	if len(val) == 0 || len(val) > maxTTWIDLen {
		return false
	}
	for i := 0; i < len(val); i++ {
		b := val[i]
		if b <= 0x20 || b >= 0x7f || b == '"' || b == ',' || b == ';' || b == '\\' {
			return false
		}
	}
	return true
}

func extractTTWIDFromHeaders(h http.Header) string {
	for _, sc := range h.Values("Set-Cookie") {
		pair := sc
		if idx := strings.IndexByte(pair, ';'); idx >= 0 {
			pair = pair[:idx]
		}
		eq := strings.IndexByte(pair, '=')
		if eq <= 0 {
			continue
		}
		name := strings.TrimSpace(pair[:eq])
		if !strings.EqualFold(name, "ttwid") {
			continue
		}
		val := pair[eq+1:]
		if isValidTTWIDValue(val) {
			return val
		}
	}
	return ""
}

// extractScriptOpenAttrs scans <script ...> opening tag attribute slices while respecting
// quoted attribute values so unescaped '>' inside data-fn-args never truncates the tag.
func extractScriptOpenAttrs(htmlText string) []string {
	var out []string
	lower := strings.ToLower(htmlText)
	n := len(htmlText)
	i := 0
	for i < n {
		rel := strings.Index(lower[i:], "<script")
		if rel < 0 {
			break
		}
		start := i + rel + len("<script")
		if start < n {
			next := lower[start]
			if next != '>' && next != ' ' && next != '\t' && next != '\n' && next != '\r' && next != '/' {
				i = start
				continue
			}
		}
		var quote byte
		end := -1
		for j := start; j < n; j++ {
			ch := htmlText[j]
			if quote != 0 {
				if ch == quote {
					quote = 0
				}
				continue
			}
			if ch == '\'' || ch == '"' {
				quote = ch
				continue
			}
			if ch == '>' {
				end = j
				break
			}
		}
		if end < 0 {
			break
		}
		out = append(out, htmlText[start:end])
		i = end + 1
	}
	return out
}

func parseDoubaoSSRHTML(htmlText string) (map[string]any, *doubaoShareInfo, int) {
	var parsedChunks []any
	for _, attrs := range extractScriptOpenAttrs(htmlText) {
		if !strings.Contains(strings.ToLower(attrs), "data-fn-args") {
			continue
		}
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
	var fallbackSnap map[string]any
	for _, node := range findNodesByKey(expanded, "message_snapshot") {
		m, ok := node.(map[string]any)
		if !ok || len(m) == 0 {
			continue
		}
		if _, hasList := m["message_list"]; hasList {
			snap = m
			break
		}
		if fallbackSnap == nil {
			fallbackSnap = m
		}
	}
	if snap == nil {
		snap = fallbackSnap
	}

	var shareInfo *doubaoShareInfo
	for _, node := range findNodesByKey(expanded, "share_info") {
		m, ok := node.(map[string]any)
		if !ok || len(m) == 0 {
			continue
		}
		rawBytes, err := json.Marshal(m)
		if err != nil {
			continue
		}
		var si doubaoShareInfo
		if json.Unmarshal(rawBytes, &si) != nil {
			continue
		}
		// Fail closed: never allow an earlier zero-value/placeholder share_info node
		// to shadow a later restricted/enterprise or unavailable share_info node.
		if classifyShareInfoAccess(&si) != nil {
			shareInfo = &si
			break
		}
		if shareInfo == nil || (shareInfo.ShareID == "" && si.ShareID != "") {
			siCopy := si
			shareInfo = &siCopy
		}
	}

	errCode := 0
	for _, node := range findNodesByKey(expanded, "shareErrorCode") {
		if c := int(anyToInt64(node)); c != 0 {
			errCode = c
			break
		}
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

func errorCodeOf(prob unified.Object) string {
	if prob == nil {
		return ""
	}
	return unified.Str(unified.Map(prob["error"])["code"])
}

func shouldFallbackToSSR(apiProblem unified.Object) bool {
	if apiProblem == nil {
		return true
	}
	if errorCodeOf(apiProblem) == "RATE_LIMITED" {
		return false
	}
	return isRetryableAPIProblem(apiProblem)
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
