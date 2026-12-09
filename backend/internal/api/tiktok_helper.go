package api

import (
	"context"
	"net/http"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

// TikTokFinalizer serves POST /api/tiktok/finalize?schema_version=1.0 using
// pure CPU validation and unified-v1 formatting with zero outbound calls.
type TikTokFinalizer interface {
	Finalize(ctx context.Context, body []byte, debug bool) (unified.Object, int)
}

// SetTikTokFinalizer registers or clears the client-assisted TikTok finalize
// handler. When unset, POST /api/tiktok/finalize returns 404.
func (h *Handler) SetTikTokFinalizer(finalizer TikTokFinalizer) {
	if h == nil {
		return
	}
	h.tiktokFinalizer = finalizer
	if setter, ok := finalizer.(interface{ SetStrictContractValidation(bool) }); ok {
		setter.SetStrictContractValidation(h.strictContractValidation.Load())
	}
}

const (
	maxTikTokFinalizeBodyBytes       = 512 << 10
	defaultTikTokFinalizeReadTimeout = 5 * time.Second
)

func (h *Handler) tiktokFinalizeReadTimeout() time.Duration {
	if h != nil && h.finalizeReadTimeout > 0 {
		return h.finalizeReadTimeout
	}
	return defaultTikTokFinalizeReadTimeout
}

func (h *Handler) serveTikTokHelper(w http.ResponseWriter, r *http.Request) {
	if h.tiktokFinalizer == nil {
		sendError(w, 404, "接口不存在")
		return
	}
	if allowed, _ := h.enforcePlatformPolicy(w, r, tiktokHelper, "tiktok"); !allowed {
		return
	}
	if r.URL.EscapedPath() != "/api/tiktok/finalize" {
		sendError(w, 404, "接口不存在")
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		sendError(w, 405, "仅支持 POST 请求")
		return
	}
	version, scalar := queryValue(r.URL.RawQuery, "schema_version")
	if !scalar || version != unified.SchemaVersion {
		sendError(w, 409, schemaVersionConflictMessage(r.Context()))
		return
	}
	if isCrossSiteFetch(r) {
		sendForbidden(w, "禁止跨站调用该接口")
		return
	}
	if !isJSONContentType(r.Header.Get("Content-Type")) {
		sendError(w, http.StatusUnsupportedMediaType, "仅支持 application/json 请求体")
		return
	}
	body, preRead := preReadFinalizeBodyFromContext(r.Context())
	if !preRead {
		var ok bool
		body, ok = readBoundedFinalizeBody(w, r, maxTikTokFinalizeBodyBytes, h.tiktokFinalizeReadTimeout())
		if !ok {
			return
		}
	}
	debug, _ := queryValue(r.URL.RawQuery, "debug")
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	payload, status := h.tiktokFinalizer.Finalize(ctx, body, debug == "1")
	if status == http.StatusOK && unified.Str(payload["code"]) == "OK" {
		h.stats.RecordTikTokFinalize(true)
	} else if status == http.StatusInternalServerError || status == http.StatusServiceUnavailable || status == http.StatusGatewayTimeout {
		h.stats.RecordTikTokFinalize(false)
	}
	send(w, status, payload)
}
