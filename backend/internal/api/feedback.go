package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	feedbackSubmitPath            = "/api/feedback"
	feedbackMonitorPath           = "/api/monitor/feedback"
	feedbackMonitorScreenshotPath = "/api/monitor/feedback/screenshot"

	minFeedbackDescriptionRunes = 5
	maxFeedbackDescriptionRunes = 2000
	maxFeedbackContactRunes     = 160

	// Per-route bounded read window for multipart screenshot uploads (<= 6 MiB)
	// after passing the isolated anti-spam admission pool; keeps global
	// http.Server.ReadTimeout (15s) intact for all other routes and aligns with
	// ops/examples/snap.caddy's 30s @feedback_submit response_header_timeout.
	defaultFeedbackReadTimeout = 30 * time.Second
)

var feedbackSafePageRe = regexp.MustCompile(`^(?:home|batch|extension|platform|/[a-z0-9/_-]{0,63})$`)

// SetFeedbackStore attaches an optional local-disk FeedbackStore to the API handler.
func (h *Handler) SetFeedbackStore(store *FeedbackStore) {
	if h == nil {
		return
	}
	h.feedbackStore.Store(store)
}

// FeedbackStore returns the configured FeedbackStore, or nil when disabled.
func (h *Handler) FeedbackStore() *FeedbackStore {
	if h == nil {
		return nil
	}
	return h.feedbackStore.Load()
}

func (h *Handler) feedbackSubmitReadTimeout() time.Duration {
	if h != nil && h.feedbackReadTimeout > 0 {
		return h.feedbackReadTimeout
	}
	return defaultFeedbackReadTimeout
}

func isRequestBodyTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func isMultipartFormContentType(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(trimmed)
	return err == nil && strings.EqualFold(mediaType, "multipart/form-data")
}

func sanitizeFeedbackMultilineText(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	var b strings.Builder
	b.Grow(len(normalized))
	for _, r := range normalized {
		if r == '\n' || r == '\t' || (r >= 0x20 && r != 0x7f) {
			b.WriteRune(r)
		}
	}
	return strings.TrimSpace(b.String())
}

func sanitizeFeedbackSingleLineText(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if r >= 0x20 && r != 0x7f {
			b.WriteRune(r)
		} else if r == '\n' || r == '\r' || r == '\t' {
			b.WriteByte(' ')
		}
	}
	return strings.TrimSpace(b.String())
}

func normalizeFeedbackLocale(raw string) string {
	switch strings.TrimSpace(raw) {
	case "zh-CN", "en":
		return strings.TrimSpace(raw)
	default:
		return ""
	}
}

func normalizeFeedbackPage(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 64 {
		return ""
	}
	if strings.Contains(trimmed, "..") || strings.Contains(trimmed, "://") || strings.ContainsAny(trimmed, "?#") {
		return ""
	}
	if !feedbackSafePageRe.MatchString(trimmed) {
		return ""
	}
	return trimmed
}

func (h *Handler) serveFeedbackSubmit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		sendError(w, http.StatusMethodNotAllowed, "仅支持 POST 请求")
		return
	}
	if rawQuery := r.URL.RawQuery; rawQuery != "" {
		for _, pair := range strings.Split(rawQuery, "&") {
			if pair == "" {
				sendError(w, http.StatusBadRequest, "不支持的查询参数")
				return
			}
			key := formDecode(strings.SplitN(pair, "=", 2)[0])
			if key != "schema_version" {
				sendError(w, http.StatusBadRequest, "不支持的查询参数")
				return
			}
		}
	} else if r.URL.ForceQuery {
		sendError(w, http.StatusBadRequest, "不支持的查询参数")
		return
	}
	version, scalar := queryValue(r.URL.RawQuery, "schema_version")
	if !scalar || version != unified.SchemaVersion {
		sendError(w, http.StatusConflict, schemaVersionConflictMessage(r.Context()))
		return
	}
	if isCrossSiteFetch(r) {
		sendForbidden(w, "禁止跨站提交问题反馈")
		return
	}
	if !isMultipartFormContentType(r.Header.Get("Content-Type")) {
		sendError(w, http.StatusUnsupportedMediaType, "请使用 multipart/form-data 格式提交反馈")
		return
	}

	store := h.FeedbackStore()
	if store == nil || !store.Enabled() {
		sendError(w, http.StatusServiceUnavailable, "当前站点暂未启用问题反馈存储")
		return
	}
	if r.Body == nil {
		if r.ProtoMajor == 1 {
			r.Close = true
			w.Header().Set("Connection", "close")
		}
		sendError(w, http.StatusBadRequest, "反馈表单格式无效，请检查后重试")
		return
	}

	controller := http.NewResponseController(w)
	_ = controller.SetReadDeadline(time.Now().Add(h.feedbackSubmitReadTimeout()))

	r.Body = http.MaxBytesReader(w, r.Body, MaxFeedbackRequestBytes)
	if err := r.ParseMultipartForm(MaxFeedbackRequestBytes); err != nil {
		// Never leave an HTTP/1.1 connection open to drain an incomplete/timed-out
		// multipart upload; avoid closing shared HTTP/2 connections.
		if r.ProtoMajor == 1 {
			r.Close = true
			w.Header().Set("Connection", "close")
		}
		var maxErr *http.MaxBytesError
		switch {
		case errors.As(err, &maxErr):
			sendError(w, http.StatusRequestEntityTooLarge, "请求体超出 6 MiB 限制")
		case isRequestBodyTimeoutError(err):
			sendError(w, http.StatusRequestTimeout, "反馈内容或截图上传超时，请检查网络后重试")
		default:
			sendError(w, http.StatusBadRequest, "反馈表单格式无效，请检查后重试")
		}
		if r.ProtoMajor == 1 {
			_ = controller.SetReadDeadline(time.Now())
		}
		return
	}
	_ = controller.SetReadDeadline(time.Time{})
	defer func() {
		if r.MultipartForm != nil {
			_ = r.MultipartForm.RemoveAll()
		}
	}()

	// Lightweight hidden honeypot field to filter blind form bots without CAPTCHA.
	if strings.TrimSpace(r.FormValue("website")) != "" {
		sendError(w, http.StatusBadRequest, "反馈提交校验失败")
		return
	}

	description := sanitizeFeedbackMultilineText(r.FormValue("description"))
	descRunes := utf8.RuneCountInString(description)
	if descRunes < minFeedbackDescriptionRunes {
		sendError(w, http.StatusBadRequest, fmt.Sprintf("问题描述至少需要 %d 个字符", minFeedbackDescriptionRunes))
		return
	}
	if descRunes > maxFeedbackDescriptionRunes {
		sendError(w, http.StatusBadRequest, fmt.Sprintf("问题描述不能超过 %d 个字符", maxFeedbackDescriptionRunes))
		return
	}

	contact := sanitizeFeedbackSingleLineText(r.FormValue("contact"))
	if utf8.RuneCountInString(contact) > maxFeedbackContactRunes {
		sendError(w, http.StatusBadRequest, fmt.Sprintf("联系方式不能超过 %d 个字符", maxFeedbackContactRunes))
		return
	}

	var sanitizedImg *sanitizedFeedbackImage
	if r.MultipartForm != nil && len(r.MultipartForm.File["screenshot"]) > 0 {
		files := r.MultipartForm.File["screenshot"]
		if len(files) > 1 {
			sendError(w, http.StatusBadRequest, "单次反馈仅支持上传 1 张截图")
			return
		}
		fh := files[0]
		if fh.Size > MaxFeedbackScreenshotBytes {
			sendError(w, http.StatusRequestEntityTooLarge, "截图大小不能超过 5 MB")
			return
		}
		f, err := fh.Open()
		if err != nil {
			sendError(w, http.StatusBadRequest, "无法读取上传的截图文件")
			return
		}
		rawImg, readErr := io.ReadAll(io.LimitReader(f, MaxFeedbackScreenshotBytes+1))
		_ = f.Close()
		if readErr != nil {
			sendError(w, http.StatusBadRequest, "无法读取上传的截图文件")
			return
		}
		if len(rawImg) > MaxFeedbackScreenshotBytes {
			sendError(w, http.StatusRequestEntityTooLarge, "截图大小不能超过 5 MB")
			return
		}
		img, imgErr := SanitizeFeedbackScreenshot(rawImg)
		if imgErr != nil {
			switch {
			case errors.Is(imgErr, errFeedbackImageTooLarge):
				sendError(w, http.StatusRequestEntityTooLarge, "截图大小不能超过 5 MB")
			case errors.Is(imgErr, errFeedbackImageDimensions):
				sendError(w, http.StatusBadRequest, "截图分辨率超出安全限制（最大 8192×8192 / 2500 万像素）")
			default:
				sendError(w, http.StatusBadRequest, "仅支持上传有效的 JPG、PNG 或 WebP 图片")
			}
			return
		}
		sanitizedImg = &img
	}

	rec, err := store.Save(FeedbackSubmission{
		Description: description,
		Contact:     contact,
		Locale:      normalizeFeedbackLocale(r.FormValue("locale")),
		Page:        normalizeFeedbackPage(r.FormValue("page")),
		Screenshot:  sanitizedImg,
	})
	if err != nil {
		if errors.Is(err, errFeedbackCapacityFull) {
			send(w, http.StatusServiceUnavailable, contractErrorWithCode("UPSTREAM_UNAVAILABLE", "反馈存储已达容量上限，请稍后再试", true))
			return
		}
		if errors.Is(err, errFeedbackDisabled) {
			sendError(w, http.StatusServiceUnavailable, "当前站点暂未启用问题反馈存储")
			return
		}
		sendError(w, http.StatusInternalServerError, "反馈保存失败，请稍后重试")
		return
	}

	send(w, http.StatusCreated, unified.Object{
		"schema_version": unified.SchemaVersion,
		"code":           "OK",
		"data": unified.Object{
			"id":             rec.ID,
			"created_at":     rec.CreatedAt,
			"expires_at":     rec.ExpiresAt,
			"retention_days": store.retentionDays,
			"has_screenshot": rec.HasScreenshot,
		},
	})
}

func (h *Handler) serveMonitorFeedback(w http.ResponseWriter, r *http.Request) {
	if !IsOwnerRequest(r.Context()) {
		rejectUnauthorized(w, r, feedbackMonitorRoute)
		return
	}
	if AuthRoleFromContext(r.Context()) != RoleOwner {
		rejectForbiddenWithMessage(w, r, feedbackMonitorRoute, "当前凭据无权访问问题反馈接口")
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		sendError(w, http.StatusMethodNotAllowed, "仅支持 GET 请求")
		return
	}

	limit := 50
	if rawQuery := r.URL.RawQuery; rawQuery != "" {
		for _, pair := range strings.Split(rawQuery, "&") {
			if pair == "" {
				sendError(w, http.StatusBadRequest, "不支持的查询参数")
				return
			}
			key := formDecode(strings.SplitN(pair, "=", 2)[0])
			if key != "schema_version" && key != "limit" {
				sendError(w, http.StatusBadRequest, "不支持的查询参数")
				return
			}
		}
		if queryPresent(rawQuery, "schema_version") {
			version, scalar := queryValue(rawQuery, "schema_version")
			if !scalar || version != unified.SchemaVersion {
				sendError(w, http.StatusConflict, schemaVersionConflictMessage(r.Context()))
				return
			}
		}
		if queryPresent(rawQuery, "limit") {
			rawLimit, scalar := queryValue(rawQuery, "limit")
			parsed, err := strconv.Atoi(rawLimit)
			if !scalar || err != nil || parsed < 1 || parsed > 200 {
				sendError(w, http.StatusBadRequest, "limit 参数必须为 1–200 之间的整数")
				return
			}
			limit = parsed
		}
	} else if r.URL.ForceQuery {
		sendError(w, http.StatusBadRequest, "不支持的查询参数")
		return
	}

	store := h.FeedbackStore()
	if store == nil || !store.Enabled() {
		send(w, http.StatusOK, unified.Object{
			"schema_version": unified.SchemaVersion,
			"code":           "OK",
			"data":           store.disabledInboxResponse(),
		})
		return
	}

	inbox, err := store.List(limit)
	if err != nil {
		sendError(w, http.StatusInternalServerError, "读取问题反馈列表失败")
		return
	}
	send(w, http.StatusOK, unified.Object{
		"schema_version": unified.SchemaVersion,
		"code":           "OK",
		"data":           inbox,
	})
}

func (h *Handler) serveMonitorFeedbackScreenshot(w http.ResponseWriter, r *http.Request) {
	if !IsOwnerRequest(r.Context()) {
		rejectUnauthorized(w, r, feedbackMonitorRoute)
		return
	}
	if AuthRoleFromContext(r.Context()) != RoleOwner {
		rejectForbiddenWithMessage(w, r, feedbackMonitorRoute, "当前凭据无权访问问题反馈截图")
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		sendError(w, http.StatusMethodNotAllowed, "仅支持 GET 请求")
		return
	}

	rawQuery := r.URL.RawQuery
	if rawQuery == "" {
		sendError(w, http.StatusBadRequest, "缺少有效的反馈 ID")
		return
	}
	for _, pair := range strings.Split(rawQuery, "&") {
		if pair == "" {
			sendError(w, http.StatusBadRequest, "不支持的查询参数")
			return
		}
		key := formDecode(strings.SplitN(pair, "=", 2)[0])
		if key != "schema_version" && key != "id" {
			sendError(w, http.StatusBadRequest, "不支持的查询参数")
			return
		}
	}
	if queryPresent(rawQuery, "schema_version") {
		version, scalar := queryValue(rawQuery, "schema_version")
		if !scalar || version != unified.SchemaVersion {
			sendError(w, http.StatusConflict, schemaVersionConflictMessage(r.Context()))
			return
		}
	}
	id, scalar := queryValue(rawQuery, "id")
	if !scalar || !isValidFeedbackID(id) {
		sendError(w, http.StatusBadRequest, "反馈 ID 格式无效")
		return
	}

	store := h.FeedbackStore()
	if store == nil || !store.Enabled() {
		sendError(w, http.StatusNotFound, "截图不存在或反馈存储未启用")
		return
	}

	imgBytes, mimeType, ext, err := store.ReadScreenshot(id)
	if err != nil {
		if errors.Is(err, errFeedbackNotFound) || errors.Is(err, errFeedbackDisabled) {
			sendError(w, http.StatusNotFound, "反馈截图不存在或已过期清理")
			return
		}
		sendError(w, http.StatusInternalServerError, "读取反馈截图失败")
		return
	}

	w.Header().Del("Access-Control-Allow-Origin")
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Length", strconv.Itoa(len(imgBytes)))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`inline; filename="%s.%s"`, id, ext))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(imgBytes)
}
