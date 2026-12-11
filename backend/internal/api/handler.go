// Package api preserves the public unified-v1 HTTP boundary.
// Adapters execute in process; no PHP loopback or compatibility response is used.
package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/ytgeneric"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

type Adapter interface {
	Parse(context.Context, string, int64) (unified.Object, error)
}
type AdapterFunc func(context.Context, string, int64) (unified.Object, error)

func (f AdapterFunc) Parse(ctx context.Context, source string, now int64) (unified.Object, error) {
	return f(ctx, source, now)
}

type attributedAdapter interface {
	ParseWithPlatform(context.Context, string, int64) (unified.Object, string, error)
}

// PublicMedia applies provider-specific source eligibility/signing before public
// filtering. A future Weibo registration must provide this boundary as well.
type PublicMedia func(context.Context, string, unified.Object, int64) (unified.Object, error)

type Handler struct {
	catalog                  *catalog.Catalog
	adapters                 map[string]Adapter
	genericAdapter           Adapter
	now                      func() time.Time
	publicMedia              PublicMedia
	publicMediaPlatforms     map[string]bool
	youtubeHelper            YouTubeHelper
	tiktokFinalizer          TikTokFinalizer
	finalizeReadTimeout      time.Duration
	feedbackReadTimeout      time.Duration
	cache                    *parseCache
	cb                       *circuitBreakerManager
	reloadMu                 sync.Mutex
	policy                   atomic.Pointer[RuntimePolicySnapshot]
	observersMu              sync.RWMutex
	observers                []RuntimeConfigObserver
	stats                    *Stats
	patrolPath               atomic.Pointer[string]
	feedbackStore            atomic.Pointer[FeedbackStore]
	strictContractValidation atomic.Bool
	panicLogf                func(string, ...any)
}

func New(c *catalog.Catalog, adapters map[string]Adapter, now func() time.Time, media PublicMedia) (*Handler, error) {
	return NewWithCacheConfig(c, adapters, now, media, DefaultCacheConfig())
}

func NewWithCacheConfig(c *catalog.Catalog, adapters map[string]Adapter, now func() time.Time, media PublicMedia, cacheCfg CacheConfig) (*Handler, error) {
	if c == nil {
		return nil, fmt.Errorf("missing catalog")
	}
	cache, err := newParseCache(cacheCfg)
	if err != nil {
		return nil, err
	}
	registered := make(map[string]Adapter, len(adapters))
	for id, adapter := range adapters {
		if !c.Has(id) || adapter == nil {
			return nil, fmt.Errorf("invalid adapter registration %q", id)
		}
		registered[id] = adapter
	}
	if now == nil {
		now = time.Now
	}
	defaultRT := DefaultRuntimeConfig()
	cb := newCircuitBreakerManager(defaultRT.CircuitBreaker)
	stats := NewStats(nil)
	stats.setCacheSource(cache)
	stats.setCircuitBreakerSource(cb)
	h := &Handler{
		catalog:             c,
		adapters:            registered,
		now:                 now,
		publicMedia:         media,
		finalizeReadTimeout: defaultYouTubeFinalizeReadTimeout,
		feedbackReadTimeout: defaultFeedbackReadTimeout,
		cache:               cache,
		cb:                  cb,
		stats:               stats,
		panicLogf:           log.Printf,
	}
	if tf, ok := registered["tiktok"].(TikTokFinalizer); ok {
		h.tiktokFinalizer = tf
	}
	h.policy.Store(newRuntimePolicySnapshot(defaultRT, 0))
	return h, nil
}

func (h *Handler) currentPolicySnapshot() *RuntimePolicySnapshot {
	if h != nil {
		if snap := h.policy.Load(); snap != nil {
			return snap
		}
	}
	return defaultRuntimePolicySnapshot
}

// RuntimePolicySnapshot returns the current immutable lock-free hot-path policy snapshot.
func (h *Handler) RuntimePolicySnapshot() *RuntimePolicySnapshot {
	return h.currentPolicySnapshot()
}

// RuntimeConfigGeneration returns the monotonic generation of the active runtime policy.
func (h *Handler) RuntimeConfigGeneration() uint64 {
	return h.currentPolicySnapshot().Generation
}

func (h *Handler) getCachePolicy() RuntimeCachePolicy {
	return h.currentPolicySnapshot().Cache
}

func isCacheableRequestWithPolicy(platform, source string, policy RuntimeCachePolicy) bool {
	if !cacheableRequest(platform, source) {
		return false
	}
	if platform == "youtube" && policy.YouTubeParseTTL <= 0 {
		return false
	}
	return true
}

func (h *Handler) isCacheableRequest(platform, source string) bool {
	return isCacheableRequestWithPolicy(platform, source, h.getCachePolicy())
}

// Stats returns the handler's bounded-cardinality in-process telemetry collector.
func (h *Handler) Stats() *Stats {
	if h == nil {
		return nil
	}
	return h.stats
}

// RegisterRuntimeConfigObserver registers an observer notified on every
// ApplyRuntimeConfig startup and SIGHUP hot-reload update.
func (h *Handler) RegisterRuntimeConfigObserver(obs RuntimeConfigObserver) {
	if h == nil || obs == nil {
		return
	}
	h.observersMu.Lock()
	h.observers = append(h.observers, obs)
	h.observersMu.Unlock()
}

func (h *Handler) notifyRuntimeConfigObservers(cfg RuntimeConfig) {
	if h == nil {
		return
	}
	h.observersMu.RLock()
	list := slices.Clone(h.observers)
	h.observersMu.RUnlock()
	for _, obs := range list {
		obs.OnRuntimeConfig(cfg)
	}
}

// EnvStrictContractValidation toggles strict multi-pass contract validation
// (validating after adapter.Parse, after publicMedia, and after PublicView).
// When unset or false, executeParse validates error envelopes immediately and
// runs an O(1) top-level header check before PublicView plus a single
// authoritative ValidateEnvelopeAt at the HTTP exit boundary.
const EnvStrictContractValidation = "DOKITOOL_STRICT_CONTRACT_VALIDATION"

// LoadStrictContractValidation parses DOKITOOL_STRICT_CONTRACT_VALIDATION.
// Empty/unset defaults to false (single-pass exit validation).
func LoadStrictContractValidation(getenv func(string) string) (bool, error) {
	if getenv == nil {
		return false, nil
	}
	raw := strings.TrimSpace(getenv(EnvStrictContractValidation))
	if raw == "" {
		return false, nil
	}
	switch strings.ToLower(raw) {
	case "on":
		return true, nil
	case "off":
		return false, nil
	}
	enabled, err := strconv.ParseBool(raw)
	if err != nil {
		return false, fmt.Errorf("%s must be a boolean (true/false/1/0/on/off)", EnvStrictContractValidation)
	}
	return enabled, nil
}

// SetStrictContractValidation enables or disables multi-pass intermediate
// contract validation in executeParse (exit validation is always enforced).
func (h *Handler) SetStrictContractValidation(strict bool) {
	if h == nil {
		return
	}
	h.strictContractValidation.Store(strict)
	if setter, ok := h.tiktokFinalizer.(interface{ SetStrictContractValidation(bool) }); ok {
		setter.SetStrictContractValidation(strict)
	}
}

// StrictContractValidation reports whether multi-pass intermediate contract
// validation is enabled.
func (h *Handler) StrictContractValidation() bool {
	if h == nil {
		return false
	}
	return h.strictContractValidation.Load()
}

// SetGenericAdapter registers the optional Tier-2 named-extractor yt-dlp fallback
// adapter before server startup. When unset, non-catalog URLs return UNSUPPORTED_PLATFORM.
func (h *Handler) SetGenericAdapter(adapter Adapter) {
	if h == nil {
		return
	}
	h.genericAdapter = adapter
}

// GenericEnabled reports whether the optional Tier-2 generic named-extractor fallback is active.
func (h *Handler) GenericEnabled() bool {
	return h != nil && h.genericAdapter != nil
}

func (h *Handler) adapterForPlatform(platform string) Adapter {
	if h == nil {
		return nil
	}
	if platform == PlatformGeneric {
		return h.genericAdapter
	}
	return h.adapters[platform]
}

func (h *Handler) recordParseTelemetry(routePlatform, dynamicPlatform, code, channel string, meta parseRequestMeta, elapsed time.Duration) {
	if routePlatform == PlatformGeneric {
		if dynamicPlatform != "" && IsValidDynamicPlatformKey(dynamicPlatform) {
			h.stats.recordDynamicParseWithMeta(dynamicPlatform, code, channel, meta, elapsed)
		} else {
			h.stats.recordParseWithMeta(PlatformUnknown, code, channel, meta, elapsed)
		}
		return
	}
	h.stats.recordParseWithMeta(routePlatform, code, channel, meta, elapsed)
}

func (h *Handler) deriveCacheableParseKey(path, rawQuery string) (cacheKey, string, bool) {
	return h.deriveCacheableParseKeyWithPolicy(path, rawQuery, h.currentPolicySnapshot())
}

func (h *Handler) deriveCacheableParseKeyWithPolicy(path, rawQuery string, snap *RuntimePolicySnapshot) (cacheKey, string, bool) {
	if h == nil || h.catalog == nil || h.cache == nil || h.cache.cfg.Disabled {
		return cacheKey{}, "", false
	}
	if snap == nil {
		snap = h.currentPolicySnapshot()
	}
	if path != "/api/parse" && path != "/api/resolve" {
		return cacheKey{}, "", false
	}
	if version, ok := queryValue(rawQuery, "schema_version"); !ok || version != unified.SchemaVersion {
		return cacheKey{}, "", false
	}
	input, scalar := queryValue(rawQuery, "url")
	source := InputURL(input)
	if !scalar || source == "" || !h.catalog.ValidInputURL(source) {
		return cacheKey{}, "", false
	}
	requested, requestedScalar := queryValue(rawQuery, "platform")
	if !queryPresent(rawQuery, "platform") {
		requested, requestedScalar = "all", true
	}
	if !requestedScalar {
		return cacheKey{}, "", false
	}
	platform := h.catalog.PlatformForURL(source)
	if platform == "" {
		if h.genericAdapter == nil || path != "/api/parse" || requested != "all" || !ytgeneric.AllowedGenericInputURL(source) {
			return cacheKey{}, "", false
		}
		platform = PlatformGeneric
	} else {
		if h.adapters[platform] == nil {
			return cacheKey{}, "", false
		}
		if requested != "all" && (requested != platform || !h.catalog.Has(requested)) {
			return cacheKey{}, "", false
		}
	}
	if !isCacheableRequestWithPolicy(platform, source, snap.Cache) {
		return cacheKey{}, "", false
	}
	if snap.IsPlatformDisabled(platform) {
		return cacheKey{}, "", false
	}
	itemID := ""
	if path == "/api/resolve" {
		id, ok := queryValue(rawQuery, "item_id")
		if !ok || id == "" || len(id) > 256 {
			return cacheKey{}, "", false
		}
		itemID = id
	}
	debug, _ := queryValue(rawQuery, "debug")
	return cacheKey{
		route:    path,
		platform: platform,
		url:      normalizeCacheURL(platform, source),
		itemID:   itemID,
		debug:    debug == "1",
	}, platform, true
}

// SetPublicMediaPlatforms narrows publicMedia + post-publicMedia contract
// revalidation to the exact platforms that mutate envelopes in PreparePublic.
// Callers that omit this keep running publicMedia on every platform.
func (h *Handler) SetPublicMediaPlatforms(platforms ...string) {
	if h == nil {
		return
	}
	set := make(map[string]bool, len(platforms))
	for _, p := range platforms {
		if p != "" {
			set[p] = true
		}
	}
	h.publicMediaPlatforms = set
}

// HasFreshCachedParse reports whether a GET /api/parse or /api/resolve request
// would be answered from a fresh cache entry. Admission then charges the cheap
// catalog budget instead of a parse token, so revisiting or re-downloading an
// already parsed link does not hit the per-IP parse limit. It mirrors all
// pre-cache validation guards and cache key derivation in ServeHTTP so invalid
// requests never masquerade as cache hits, and it never mutates the cache.
func (h *Handler) HasFreshCachedParse(path, rawQuery string) bool {
	_, ok := h.peekFreshCachedParse(path, rawQuery)
	return ok
}

type cachedParseProbe struct {
	key           cacheKey
	platform      string
	resolveItemID string
}

func (h *Handler) peekFreshCachedParse(path, rawQuery string) (cachedParseProbe, bool) {
	snap := h.currentPolicySnapshot()
	ck, platform, ok := h.deriveCacheableParseKeyWithPolicy(path, rawQuery, snap)
	if !ok {
		return cachedParseProbe{}, false
	}
	now := h.now()
	if h.cache.fresh(ck, now) {
		return cachedParseProbe{key: ck, platform: platform}, true
	}
	if ck.route == "/api/resolve" && platform != "bilibili" && ck.itemID != "" {
		parseKey := cacheKey{
			route:    "/api/parse",
			platform: ck.platform,
			url:      ck.url,
			itemID:   "",
			debug:    ck.debug,
		}
		if res, fresh := h.cache.getFresh(parseKey, now); fresh && res.status == http.StatusOK && res.code == "OK" {
			return cachedParseProbe{key: parseKey, platform: platform, resolveItemID: ck.itemID}, true
		}
	}
	return cachedParseProbe{}, false
}

// tryServeFreshCachedParse serves a GET /api/parse or /api/resolve directly
// from parseCache under RLock without acquiring a real parse concurrency slot.
// When key is nil, telemetry is attributed to ChannelAnonymous; otherwise to
// ChannelOwner. If the entry expired at the exact nanosecond boundary, it
// returns false without writing to w so admission falls through into uncached
// parse pool acquisition.
func (h *Handler) tryServeFreshCachedParse(w http.ResponseWriter, r *http.Request, key *apiKeyEntry, wallStart time.Time) bool {
	if r.Method != http.MethodGet {
		return false
	}
	probe, ok := h.peekFreshCachedParse(r.URL.EscapedPath(), r.URL.RawQuery)
	if !ok {
		return false
	}
	return h.tryServeFreshCachedParseProbe(w, r, key, wallStart, probe)
}

func (h *Handler) tryServeFreshCachedParseProbe(w http.ResponseWriter, r *http.Request, key *apiKeyEntry, wallStart time.Time, probe cachedParseProbe) bool {
	if r.Method != http.MethodGet {
		return false
	}
	channel := ChannelAnonymous
	if key != nil {
		channel = ChannelOwner
	}
	reqMeta := parseRequestMetaForRequest(r, probe.platform)
	if key != nil && reqMeta.role == "" {
		reqMeta.role = key.role
	}
	if key != nil && !key.AllowsPlatform(probe.platform) {
		key.recordUnauthorized()
		h.recordParseTelemetry(probe.platform, "", OutcomeForbidden, ChannelOwner, reqMeta, time.Since(wallStart))
		rejectForbiddenWithMessage(w, r, parser, "当前凭据无权访问该平台")
		return true
	}
	// Re-read the current policy snapshot after any queue wait so SIGHUP hot-reloads
	// that disable a platform or turn off YouTube cache take effect immediately.
	snap := h.currentPolicySnapshot()
	if snap.IsPlatformDisabled(probe.platform) {
		res := circuitBreakerOpenResponse(probe.platform, disabledPlatformRetryAfterSeconds)
		reqMeta.failureAttr = failureAttrPlatformDisabled
		h.recordParseTelemetry(probe.platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
		if key != nil {
			key.recordCachedParseStatus(res.status)
		}
		writeResponse(w, res)
		return true
	}
	if probe.platform == "youtube" && snap.Cache.YouTubeParseTTL <= 0 {
		return false
	}
	if probe.resolveItemID != "" {
		res, ok := h.projectResolveFromParseCacheEntry(probe.key, probe.resolveItemID)
		if !ok {
			return false
		}
		h.stats.recordCachedParseWithMeta(probe.platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
		if key != nil {
			key.recordCachedParseStatus(res.status)
		}
		w.Header().Set("X-DokiTool-Cache", "hit")
		writeResponse(w, res)
		return true
	}
	res, fresh := h.cache.getFresh(probe.key, h.now())
	if !fresh {
		return false
	}
	reqMeta.bilibiliMultiPart = probe.platform == "bilibili" && res.multiItem
	h.stats.recordCachedParseWithMeta(probe.platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
	if key != nil {
		key.recordCachedParseStatus(res.status)
	}
	w.Header().Set("X-DokiTool-Cache", "hit")
	writeResponse(w, res)
	return true
}

// ClassifyParseRoute classifies a parse/resolve request into Tier-1 catalog
// platform or Tier-2 generic named-extractor fallback.
func (h *Handler) ClassifyParseRoute(path, rawQuery string) (platform string, isGeneric bool) {
	if h == nil || h.catalog == nil {
		return "", false
	}
	input, scalar := queryValue(rawQuery, "url")
	if !scalar || input == "" {
		return "", false
	}
	source := InputURL(input)
	if source == "" {
		return "", false
	}
	if p := h.catalog.PlatformForURL(source); p != "" {
		return p, false
	}
	requested, requestedScalar := queryValue(rawQuery, "platform")
	if !queryPresent(rawQuery, "platform") {
		requested, requestedScalar = "all", true
	}
	if h.genericAdapter != nil && path == "/api/parse" && requestedScalar && requested == "all" && h.catalog.ValidInputURL(source) && ytgeneric.AllowedGenericInputURL(source) {
		return PlatformGeneric, true
	}
	return "", false
}

// ParsePlatform reports the registered catalog platform matched by a scalar url
// query parameter, or "" when the URL is missing, malformed, or unsupported.
// IsPlatformDisabled reports whether platform is currently disabled by runtime policy.
func (h *Handler) IsPlatformDisabled(platform string) bool {
	if h == nil || platform == "" {
		return false
	}
	return h.currentPolicySnapshot().IsPlatformDisabled(platform)
}

// IsFastRejectParse reports whether an anonymous /api/parse or /api/resolve
// request will terminate immediately in-memory without touching any upstream
// network or subprocess (invalid method/schema/url/platform, unconfigured
// adapter, disabled platform, or currently open circuit breaker).
// Admission uses this to enforce per-IP throttling without burning shared
// global pool tokens or upstream concurrency slots.
func (h *Handler) IsFastRejectParse(path, method, rawQuery string) (fastReject bool, platform string, isGeneric bool) {
	if h == nil {
		return false, "", false
	}
	if method != http.MethodGet {
		p := h.ParsePlatform(rawQuery)
		return true, p, false
	}
	version, scalar := queryValue(rawQuery, "schema_version")
	if !scalar || version != unified.SchemaVersion {
		p := h.ParsePlatform(rawQuery)
		return true, p, false
	}
	input, scalar := queryValue(rawQuery, "url")
	source := InputURL(input)
	platform = h.catalog.PlatformForURL(source)
	requested, requestedScalar := queryValue(rawQuery, "platform")
	if !queryPresent(rawQuery, "platform") {
		requested, requestedScalar = "all", true
	}
	if !scalar || source == "" || !requestedScalar || !h.catalog.ValidInputURL(source) {
		return true, platform, false
	}
	if platform == "" {
		if h.genericAdapter != nil && path == "/api/parse" && requested == "all" {
			if !ytgeneric.AllowedGenericInputURL(source) {
				return true, PlatformUnknown, false
			}
			platform = PlatformGeneric
			isGeneric = true
		} else {
			return true, "", false
		}
	} else {
		if requested != "all" && (!h.catalog.Has(requested) || requested != platform) {
			return true, platform, false
		}
	}
	if path == "/api/resolve" {
		itemID, scalarID := queryValue(rawQuery, "item_id")
		if !scalarID || itemID == "" || len(itemID) > 256 {
			return true, platform, isGeneric
		}
	}
	if h.adapterForPlatform(platform) == nil {
		return true, platform, isGeneric
	}
	if h.currentPolicySnapshot().IsPlatformDisabled(platform) {
		return true, platform, isGeneric
	}
	if h.cb != nil && h.cb.IsOpen(platform, h.now()) {
		return true, platform, isGeneric
	}
	return false, platform, isGeneric
}

func (h *Handler) ParsePlatform(rawQuery string) string {
	if h == nil || h.catalog == nil {
		return ""
	}
	input, scalar := queryValue(rawQuery, "url")
	if !scalar || input == "" {
		return ""
	}
	return h.catalog.PlatformForURL(InputURL(input))
}

var shareURL = regexp.MustCompile(`(?i)https?://[^\s"'<>\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}\p{So}\x{2014}\x{2018}-\x{201D}\x{2026}\x{203B}\x{2600}-\x{27BF}\x{3000}-\x{303F}\x{FE00}-\x{FE1F}\x{FE30}-\x{FE6F}\x{FF00}-\x{FFEF}\x{1F000}-\x{1FAFF}]+`)

func stripZeroWidthChars(input string) string {
	return strings.Map(func(r rune) rune {
		if (r >= 0x200B && r <= 0x200F) || r == 0x2060 || r == 0xFEFF {
			return -1
		}
		return r
	}, input)
}

func trimTrailingURLPunctuation(raw string) string {
	s := strings.TrimSpace(raw)
	for len(s) > 0 {
		trimmed := strings.TrimRight(s, "'\"`，。；,.;!?！？）")
		if trimmed != s {
			s = trimmed
			continue
		}
		last := s[len(s)-1]
		if last == ')' && strings.Count(s, ")") > strings.Count(s, "(") {
			s = s[:len(s)-1]
			continue
		}
		if last == ']' && strings.Count(s, "]") > strings.Count(s, "[") {
			s = s[:len(s)-1]
			continue
		}
		if last == '}' && strings.Count(s, "}") > strings.Count(s, "{") {
			s = s[:len(s)-1]
			continue
		}
		break
	}
	return s
}

func InputURL(input string) string {
	if len(input) > 8192 {
		return ""
	}
	cleaned := stripZeroWidthChars(strings.TrimSpace(input))
	if cleaned == "" {
		return ""
	}
	return trimTrailingURLPunctuation(shareURL.FindString(cleaned))
}

// PHP query variables use the last assignment and reject arrays where scalars
// are required. Keep that behavior for url[]=, repeated keys and debug=1.
func queryValue(raw, name string) (string, bool) {
	value, scalar := "", false
	rest := raw
	for {
		pair, next, hasMore := strings.Cut(rest, "&")
		rawKey, rawVal, hasEq := strings.Cut(pair, "=")
		key := formDecode(rawKey)
		if key == name {
			value, scalar = "", true
			if hasEq {
				value = formDecode(rawVal)
			}
		} else if len(key) > len(name) && key[len(name)] == '[' && strings.HasPrefix(key, name) {
			value, scalar = "", false
		}
		if !hasMore {
			break
		}
		rest = next
	}
	return value, scalar
}

func formDecode(value string) string {
	if !strings.ContainsAny(value, "%+") {
		return value
	}
	if decoded, err := url.QueryUnescape(value); err == nil {
		return decoded
	}
	// urldecode keeps malformed percent sequences but still decodes valid ones.
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] == '+' {
			out.WriteByte(' ')
			continue
		}
		if value[i] == '%' && i+2 < len(value) {
			if decoded, err := url.QueryUnescape(value[i : i+3]); err == nil {
				out.WriteString(decoded)
				i += 2
				continue
			}
		}
		out.WriteByte(value[i])
	}
	return out.String()
}

func Status(payload unified.Object) int {
	switch unified.Str(payload["code"]) {
	case "OK":
		return 200
	case "INVALID_INPUT", "UNSUPPORTED_PLATFORM":
		return 400
	case "UNAUTHORIZED":
		return 401
	case "FORBIDDEN", "UPSTREAM_BLOCKED":
		return 403
	case "NOT_FOUND", "NO_MEDIA", "CONTENT_UNAVAILABLE":
		return 404
	case "METHOD_NOT_ALLOWED":
		return 405
	case "SCHEMA_VERSION_MISMATCH":
		return 409
	case "ENDPOINT_GONE":
		return 410
	case "PAYLOAD_TOO_LARGE":
		return 413
	case "UNSUPPORTED_MEDIA_TYPE":
		return 415
	case "RATE_LIMITED":
		return 429
	case "UPSTREAM_TIMEOUT":
		return 504
	case "SERVICE_NOT_CONFIGURED":
		return 503
	case "INTERNAL_ERROR":
		return 500
	default:
		return 502
	}
}

var internalEncodeErrorBody = []byte(`{"schema_version":"1.0","code":"INTERNAL_ERROR","error":{"code":"INTERNAL_ERROR","message":"响应编码失败","retryable":false}}`)

var validRequestIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

func ensureRequestID(w http.ResponseWriter, r *http.Request) string {
	if existing := w.Header().Get("X-Request-Id"); existing != "" {
		return existing
	}
	var reqID string
	if r != nil {
		if incoming := strings.TrimSpace(r.Header.Get("X-Request-Id")); validRequestIDPattern.MatchString(incoming) {
			reqID = incoming
		}
	}
	if reqID == "" {
		var buf [8]byte
		if _, err := rand.Read(buf[:]); err == nil {
			reqID = hex.EncodeToString(buf[:])
		} else {
			reqID = strconv.FormatInt(time.Now().UnixNano(), 16)
		}
	}
	w.Header().Set("X-Request-Id", reqID)
	return reqID
}

func isJSONContentType(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(trimmed)
	return err == nil && strings.EqualFold(mediaType, "application/json")
}

func isCrossSiteFetch(r *http.Request) bool {
	if r == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site")
}

func encodeResponse(status int, payload unified.Object) (cachedResponse, bool) {
	body, err := unified.Encode(payload)
	if err != nil {
		return cachedResponse{status: 500, code: "INTERNAL_ERROR", body: internalEncodeErrorBody}, false
	}
	code := NormalizeOutcomeCode(unified.Str(payload["code"]))
	retryAfter := ""
	retryable := false
	if unified.Str(payload["code"]) != "OK" {
		errObj := unified.Map(payload["error"])
		if seconds, ok := unified.Numeric(errObj["retry_after_seconds"]); ok && seconds >= 1 {
			retryAfter = strconv.FormatInt(int64(seconds), 10)
		}
		if flag, ok := errObj["retryable"].(bool); ok {
			retryable = flag
		}
	}
	return cachedResponse{status: status, code: code, body: body, retryAfter: retryAfter, retryable: retryable}, true
}

func isStaleFallbackTrigger(res cachedResponse) bool {
	return isCircuitBreakerOutcomeFailureWithReason(res.code, res.retryable, res.failureReason)
}

func applyFailureReasonToMeta(meta *parseRequestMeta, code string, reason unified.FailureReason) {
	if meta == nil || code == "" || code == "OK" || meta.failureAttr != failureAttrAuto {
		return
	}
	switch reason {
	case unified.FailureReasonContentBoundary:
		if code == "UPSTREAM_BLOCKED" || code == "UPSTREAM_UNAVAILABLE" {
			meta.failureAttr = failureAttrContentBoundary
		}
	case unified.FailureReasonSecurityRejected:
		if code == "UPSTREAM_BLOCKED" {
			meta.failureAttr = failureAttrSecurityRejected
		}
	}
}

func schemaVersionConflictMessage(ctx context.Context) string {
	if IsOwnerRequest(ctx) {
		return "请传入必需查询参数 schema_version=1.0（详见 docs/AGENT-API.md）"
	}
	return "接口版本已更新，请等待当前下载结束后刷新页面"
}

func writeResponse(w http.ResponseWriter, res cachedResponse) {
	if res.retryAfter != "" && w.Header().Get("Retry-After") == "" {
		w.Header().Set("Retry-After", res.retryAfter)
	}
	w.Header().Del("Access-Control-Allow-Origin")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(res.status)
	_, _ = w.Write(res.body)
}

func send(w http.ResponseWriter, status int, payload unified.Object) {
	res, _ := encodeResponse(status, payload)
	writeResponse(w, res)
}

func contractErrorWithCode(code, message string, retryable bool) unified.Object {
	out := unified.ContractError(code, message, retryable)
	unified.Map(out["error"])["retryable"] = retryable
	return out
}

func contractErrorForStatus(status int, message string) unified.Object {
	code := "UPSTREAM_INVALID_RESPONSE"
	switch status {
	case 400:
		code = "INVALID_INPUT"
	case 401:
		code = "UNAUTHORIZED"
	case 403:
		code = "UPSTREAM_BLOCKED"
	case 404:
		code = "NOT_FOUND"
	case 405:
		code = "METHOD_NOT_ALLOWED"
	case 408:
		code = "UPSTREAM_TIMEOUT"
	case 409:
		code = "SCHEMA_VERSION_MISMATCH"
	case 410:
		code = "ENDPOINT_GONE"
	case 413:
		code = "PAYLOAD_TOO_LARGE"
	case 415:
		code = "UNSUPPORTED_MEDIA_TYPE"
	case 429:
		code = "RATE_LIMITED"
	case 500:
		code = "INTERNAL_ERROR"
	case 503:
		code = "SERVICE_NOT_CONFIGURED"
	case 504:
		code = "UPSTREAM_TIMEOUT"
	}
	retryable := code == "RATE_LIMITED" || code == "UPSTREAM_TIMEOUT" || code == "UPSTREAM_UNAVAILABLE"
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		out := unified.ContractError(code, message, false)
		unified.Map(out["error"])["retryable"] = false
		return out
	}
	return unified.ContractError(code, message, retryable)
}

func sendError(w http.ResponseWriter, status int, message string) {
	if status == http.StatusUnauthorized && w.Header().Get("WWW-Authenticate") == "" {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dokitool"`)
	}
	send(w, status, contractErrorForStatus(status, message))
}

func sendForbidden(w http.ResponseWriter, message string) {
	send(w, http.StatusForbidden, contractErrorWithCode(OutcomeForbidden, message, false))
}

var healthzOKBody = []byte(`{"status":"ok"}`)

func serveHealthz(w http.ResponseWriter, r *http.Request) {
	ensureRequestID(w, r)
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		sendError(w, http.StatusMethodNotAllowed, "仅支持 GET 或 HEAD 请求")
		return
	}
	w.Header().Del("Access-Control-Allow-Origin")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(healthzOKBody)
	}
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ensureRequestID(w, r)
	path := r.URL.EscapedPath()
	kind := classify(path)
	switch kind {
	case healthRoute:
		serveHealthz(w, r)
		return
	case statsRoute:
		h.serveStats(w, r)
		return
	case patrolRoute:
		h.servePatrol(w, r)
		return
	case feedbackSubmitRoute:
		h.serveFeedbackSubmit(w, r)
		return
	case feedbackMonitorRoute:
		if path == feedbackMonitorScreenshotPath {
			h.serveMonitorFeedbackScreenshot(w, r)
			return
		}
		h.serveMonitorFeedback(w, r)
		return
	case telemetry:
		receiveTBVideoOutcome(w, r, tbvideoLogger)
		return
	case legacy:
		sendError(w, 410, "接口已更新，请等待当前下载结束后刷新页面")
		return
	case youtubeHelper:
		h.serveYouTubeHelper(w, r)
		return
	case tiktokHelper:
		h.serveTikTokHelper(w, r)
		return
	case parser, catalogRoute:
	default:
		sendError(w, 404, "接口不存在")
		return
	}
	isParse := kind == parser
	var wallStart time.Time
	var channel string
	if isParse {
		wallStart = parseWallStartFromContext(r.Context(), nil)
		channel = ChannelFromContext(r.Context())
	}
	if r.Method != http.MethodGet {
		if isParse {
			p := h.ParsePlatform(r.URL.RawQuery)
			h.stats.recordParseWithMeta(p, "METHOD_NOT_ALLOWED", channel, parseRequestMetaForRequest(r, p), time.Since(wallStart))
		}
		w.Header().Set("Allow", "GET")
		sendError(w, 405, "仅支持 GET 请求")
		return
	}
	version, scalar := queryValue(r.URL.RawQuery, "schema_version")
	if !scalar || version != unified.SchemaVersion {
		if isParse {
			p := h.ParsePlatform(r.URL.RawQuery)
			h.stats.recordParseWithMeta(p, "SCHEMA_VERSION_MISMATCH", channel, parseRequestMetaForRequest(r, p), time.Since(wallStart))
		}
		sendError(w, 409, schemaVersionConflictMessage(r.Context()))
		return
	}
	if path == "/api/platforms" {
		send(w, 200, h.catalog.Envelope())
		return
	}
	input, scalar := queryValue(r.URL.RawQuery, "url")
	source := InputURL(input)
	platform := h.catalog.PlatformForURL(source)
	reqMeta := parseRequestMeta{
		trafficSource:        ClassifyTrafficSource(r.UserAgent()),
		role:                 AuthRoleFromContext(r.Context()),
		isResolve:            path == "/api/resolve",
		bilibiliExplicitPart: platform == "bilibili" && hasBilibiliExplicitPart(source),
	}
	requested, requestedScalar := queryValue(r.URL.RawQuery, "platform")
	// Absence is different from an explicit array assignment.
	if !queryPresent(r.URL.RawQuery, "platform") {
		requested, requestedScalar = "all", true
	}
	if !scalar || source == "" || !requestedScalar || !h.catalog.ValidInputURL(source) {
		h.stats.recordParseWithMeta(platform, "INVALID_INPUT", channel, reqMeta, time.Since(wallStart))
		sendError(w, 400, "请输入对应平台的有效分享链接")
		return
	}
	if platform == "" {
		if h.genericAdapter != nil && path == "/api/parse" && requested == "all" {
			if !ytgeneric.AllowedGenericInputURL(source) {
				h.stats.recordParseWithMeta(PlatformUnknown, "INVALID_INPUT", channel, reqMeta, time.Since(wallStart))
				sendError(w, 400, "请输入有效的公网分享链接")
				return
			}
			platform = PlatformGeneric
		} else {
			h.stats.recordParseWithMeta(platform, "UNSUPPORTED_PLATFORM", channel, reqMeta, time.Since(wallStart))
			send(w, 400, unified.ContractError("UNSUPPORTED_PLATFORM", "暂不支持该平台链接解析", false))
			return
		}
	} else {
		if requested != "all" && !h.catalog.Has(requested) {
			h.stats.recordParseWithMeta(platform, "UNSUPPORTED_PLATFORM", channel, reqMeta, time.Since(wallStart))
			send(w, 400, unified.ContractError("UNSUPPORTED_PLATFORM", "暂不支持该平台链接解析", false))
			return
		}
		if requested != "all" && requested != platform {
			h.stats.recordParseWithMeta(platform, "INVALID_INPUT", channel, reqMeta, time.Since(wallStart))
			sendError(w, 400, "链接与所选平台不匹配，请切换对应平台或选择自动识别")
			return
		}
	}
	if !authAllowsPlatform(r.Context(), platform) {
		if authKey, viaAdm := authKeyFromContext(r.Context()); authKey != nil && !viaAdm {
			authKey.recordUnauthorized()
		}
		h.recordParseTelemetry(platform, "", OutcomeForbidden, channel, reqMeta, time.Since(wallStart))
		sendForbidden(w, "当前凭据无权访问该平台")
		return
	}
	itemID, scalarID := queryValue(r.URL.RawQuery, "item_id")
	if path == "/api/resolve" && (!scalarID || itemID == "" || len(itemID) > 256) {
		h.stats.recordParseWithMeta(platform, "INVALID_INPUT", channel, reqMeta, time.Since(wallStart))
		sendError(w, 400, "缺少有效的媒体条目标识")
		return
	}
	adapter := h.adapterForPlatform(platform)
	if adapter == nil {
		h.recordParseTelemetry(platform, "", "SERVICE_NOT_CONFIGURED", channel, reqMeta, time.Since(wallStart))
		sendError(w, 503, "解析服务未配置完成")
		return
	}
	debug, _ := queryValue(r.URL.RawQuery, "debug")
	debugView := debug == "1"
	resolveItemID := ""
	if path == "/api/resolve" {
		resolveItemID = itemID
	}
	policySnap := h.currentPolicySnapshot()
	if policySnap.IsPlatformDisabled(platform) {
		res := circuitBreakerOpenResponse(platform, disabledPlatformRetryAfterSeconds)
		reqMeta.failureAttr = failureAttrPlatformDisabled
		h.recordParseTelemetry(platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
		writeResponse(w, res)
		return
	}
	parseSource := canonicalizeParseInput(platform, source)
	if h.cache == nil || h.cache.cfg.Disabled || !isCacheableRequestWithPolicy(platform, parseSource, policySnap.Cache) {
		h.stats.recordCacheUncacheable(channel)
		allowed, retryAfterSec, halfOpenGen := h.cb.Allow(platform, h.now())
		if !allowed {
			res := circuitBreakerOpenResponse(platform, retryAfterSec)
			if h.cb.IsDisabled(platform) {
				reqMeta.failureAttr = failureAttrPlatformDisabled
			} else {
				reqMeta.failureAttr = failureAttrCircuitOpen
			}
			h.recordParseTelemetry(platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
			writeResponse(w, res)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), parseTimeout)
		defer cancel()
		parseCtx, callerScopedFailure := unified.WithCallerScopedFailureTracker(ctx)
		parseCtx, failureReason := unified.WithFailureReasonTracker(parseCtx)
		res := h.runUncachedParse(parseCtx, path, platform, parseSource, resolveItemID, debugView)
		if res.code != "OK" {
			res.failureReason = failureReason()
		}
		cbCode := res.code
		if r.Context().Err() != nil || callerScopedFailure() {
			cbCode = ""
		}
		h.cb.FinishOutcomeWithReason(platform, cbCode, res.retryable, res.failureReason, halfOpenGen, h.now())
		if r.Context().Err() != nil {
			return
		}
		reqMeta.bilibiliMultiPart = platform == "bilibili" && res.multiItem
		applyFailureReasonToMeta(&reqMeta, res.code, res.failureReason)
		h.recordParseTelemetry(platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
		writeResponse(w, res)
		return
	}
	normURL := normalizeCacheURL(platform, parseSource)
	if path == "/api/resolve" && platform != "bilibili" && h.tryServeNonBilibiliResolveFromParseCache(w, r, platform, normURL, resolveItemID, debugView, channel, reqMeta, wallStart) {
		return
	}
	key := cacheKey{
		route:    path,
		platform: platform,
		url:      normURL,
		itemID:   resolveItemID,
		debug:    debugView,
	}
	h.serveCachedParse(w, r, key, path, platform, parseSource, resolveItemID, debugView, channel, reqMeta, wallStart)
}

// projectResolveFromParseCacheEntry projects a fresh cached /api/parse OK response
// into a validated /api/resolve response for the requested item_id without invoking upstream.
func (h *Handler) projectResolveFromParseCacheEntry(parseKey cacheKey, itemID string) (cachedResponse, bool) {
	if h == nil || h.cache == nil || h.cache.cfg.Disabled {
		return cachedResponse{}, false
	}
	cachedParse, ok := h.cache.getFresh(parseKey, h.now())
	if !ok || cachedParse.status != http.StatusOK || cachedParse.code != "OK" {
		return cachedResponse{}, false
	}
	dec := json.NewDecoder(strings.NewReader(string(cachedParse.body)))
	dec.UseNumber()
	var payload unified.Object
	if err := dec.Decode(&payload); err != nil {
		return cachedResponse{}, false
	}
	data := unified.Map(payload["data"])
	if data == nil {
		return cachedResponse{}, false
	}
	found := false
	for _, value := range unified.Slice(data["items"]) {
		item := unified.Map(value)
		if unified.Str(item["id"]) == itemID && (item["state"] == nil || item["state"] == "ready") {
			found = true
			break
		}
	}
	if !found {
		notFound := unified.ContractError("CONTENT_UNAVAILABLE", "请求的媒体条目暂时不可用", false)
		res, _ := encodeResponse(http.StatusNotFound, notFound)
		return res, true
	}
	data["default_item_id"] = itemID
	if err := unified.ValidateEnvelopeAt(payload, h.now().Unix()); err != nil {
		return cachedResponse{}, false
	}
	res, ok := encodeResponse(http.StatusOK, payload)
	if !ok {
		return cachedResponse{}, false
	}
	res.platform = cachedParse.platform
	res.multiItem = cachedParse.multiItem
	return res, true
}

// tryServeNonBilibiliResolveFromParseCache prevents anonymous /api/resolve requests for
// non-deferred platforms (e.g. douyin/xhs/kuaishou) from bypassing the warm /api/parse cache
// to re-trigger upstream fetches or Shanghai leases.
func (h *Handler) tryServeNonBilibiliResolveFromParseCache(
	w http.ResponseWriter,
	r *http.Request,
	platform, normURL, itemID string,
	debug bool,
	channel string,
	reqMeta parseRequestMeta,
	wallStart time.Time,
) bool {
	parseKey := cacheKey{
		route:    "/api/parse",
		platform: platform,
		url:      normURL,
		itemID:   "",
		debug:    debug,
	}
	res, ok := h.projectResolveFromParseCacheEntry(parseKey, itemID)
	if !ok {
		return false
	}
	if res.code == "OK" {
		if authKey, _ := authKeyFromContext(r.Context()); authKey != nil {
			authKey.counters.cacheHits.Add(1)
		}
	}
	h.stats.recordCachedParseWithMeta(platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
	w.Header().Set("X-DokiTool-Cache", "hit")
	writeResponse(w, res)
	return true
}

func (h *Handler) serveCachedParse(
	w http.ResponseWriter,
	r *http.Request,
	key cacheKey,
	path, platform, source, itemID string,
	debug bool,
	channel string,
	reqMeta parseRequestMeta,
	wallStart time.Time,
) {
	if res, ok := h.cache.getFresh(key, h.now()); ok {
		if res.code == "OK" {
			if authKey, _ := authKeyFromContext(r.Context()); authKey != nil {
				authKey.counters.cacheHits.Add(1)
			}
		}
		reqMeta.bilibiliMultiPart = platform == "bilibili" && res.multiItem
		h.stats.recordCachedParseWithMeta(platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
		w.Header().Set("X-DokiTool-Cache", "hit")
		writeResponse(w, res)
		return
	}
	h.cache.mu.Lock()
	now := h.now()
	if res, ok := h.cache.getLocked(key, now); ok {
		h.cache.mu.Unlock()
		if res.code == "OK" {
			if authKey, _ := authKeyFromContext(r.Context()); authKey != nil {
				authKey.counters.cacheHits.Add(1)
			}
		}
		reqMeta.bilibiliMultiPart = platform == "bilibili" && res.multiItem
		h.stats.recordCachedParseWithMeta(platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
		w.Header().Set("X-DokiTool-Cache", "hit")
		writeResponse(w, res)
		return
	}
	if r.Context().Err() != nil {
		h.cache.mu.Unlock()
		return
	}
	call, joining := h.cache.inflight[key]
	if !joining {
		allowed, retryAfterSec, halfOpenGen := h.cb.Allow(platform, now)
		if !allowed {
			curSnap := h.currentPolicySnapshot()
			if !curSnap.IsPlatformDisabled(platform) {
				if staleRes, ok := h.cache.getStaleLocked(key, now, curSnap.Cache.StaleIfErrorTTL); ok {
					h.cache.mu.Unlock()
					reqMeta.bilibiliMultiPart = platform == "bilibili" && staleRes.multiItem
					h.stats.recordStaleParseWithMeta(platform, staleRes.platform, staleRes.code, channel, reqMeta, time.Since(wallStart))
					w.Header().Set("X-DokiTool-Cache", "stale")
					writeResponse(w, staleRes)
					return
				}
			}
			h.cache.mu.Unlock()
			res := circuitBreakerOpenResponse(platform, retryAfterSec)
			if curSnap.IsPlatformDisabled(platform) {
				reqMeta.failureAttr = failureAttrPlatformDisabled
			} else {
				reqMeta.failureAttr = failureAttrCircuitOpen
			}
			h.recordParseTelemetry(platform, res.platform, res.code, channel, reqMeta, time.Since(wallStart))
			writeResponse(w, res)
			return
		}
		execCtx, execCancel := context.WithTimeout(context.WithoutCancel(r.Context()), parseTimeout)
		call = &inflightCall{
			done:      make(chan struct{}),
			cancel:    execCancel,
			waiters:   1,
			policyGen: h.currentPolicySnapshot().Generation,
		}
		h.cache.inflight[key] = call
		h.cache.mu.Unlock()
		h.stats.recordCacheMiss(channel)
		go h.runSingleflight(execCtx, execCancel, key, call, path, platform, source, itemID, debug, halfOpenGen)
	} else {
		call.waiters++
		h.cache.mu.Unlock()
		h.stats.recordSingleflightShared(channel)
	}

	select {
	case <-call.done:
		reqMeta.bilibiliMultiPart = platform == "bilibili" && call.res.multiItem
		if call.servedStale {
			h.stats.recordStaleParseWithMeta(platform, call.res.platform, call.res.code, channel, reqMeta, time.Since(wallStart))
			w.Header().Set("X-DokiTool-Cache", "stale")
		} else {
			if call.disabledByConfig {
				reqMeta.failureAttr = failureAttrPlatformDisabled
			} else {
				applyFailureReasonToMeta(&reqMeta, call.res.code, call.res.failureReason)
			}
			h.recordParseTelemetry(platform, call.res.platform, call.res.code, channel, reqMeta, time.Since(wallStart))
		}
		writeResponse(w, call.res)
	case <-r.Context().Done():
		h.cache.onWaiterCanceled(key, call)
	}
}

func (h *Handler) internalErrorResponse() cachedResponse {
	res, _ := encodeResponse(http.StatusInternalServerError, contractErrorForStatus(http.StatusInternalServerError, "解析服务内部错误"))
	return res
}

func (h *Handler) logRecoveredParsePanic(platform string, p any) {
	logf := log.Printf
	if h != nil && h.panicLogf != nil {
		logf = h.panicLogf
	}
	logf("dokitool: parse panic recovered: platform=%s panic_type=%T", platform, p)
}

func (h *Handler) runUncachedParse(
	ctx context.Context,
	path, platform, source, itemID string,
	debug bool,
) (res cachedResponse) {
	var completed bool
	defer func() {
		if p := recover(); p != nil {
			h.logRecoveredParsePanic(platform, p)
			res = h.internalErrorResponse()
		} else if !completed {
			res = h.internalErrorResponse()
		}
	}()
	res, _, _ = h.executeParse(ctx, path, platform, source, itemID, debug, h.now())
	completed = true
	return res
}

func (h *Handler) runSingleflight(
	ctx context.Context,
	cancel context.CancelFunc,
	key cacheKey,
	call *inflightCall,
	path, platform, source, itemID string,
	debug bool,
	halfOpenGen uint64,
) {
	var (
		res           cachedResponse
		finishNow     time.Time
		freshUntil    time.Time
		hardExpiresAt time.Time
		cacheable     bool
		completed     bool
		callerScoped  bool
	)
	defer func() {
		if p := recover(); p != nil {
			res = h.internalErrorResponse()
			cacheable = false
			h.logRecoveredParsePanic(platform, p)
		} else if !completed {
			res = h.internalErrorResponse()
			cacheable = false
		}
		if finishNow.IsZero() {
			finishNow = h.now()
		}

		// Maintain strict lock order h.cache.mu -> h.cb.mu and complete circuit breaker
		// accounting BEFORE closing call.done so waking waiters observe updated state.
		h.cache.mu.Lock()
		if h.cache.inflight[key] == call {
			delete(h.cache.inflight, key)
		}
		abandoned := call.abandoned
		cbCode := res.code
		if abandoned || callerScoped {
			cbCode = ""
		}
		h.cb.FinishOutcomeWithReason(platform, cbCode, res.retryable, res.failureReason, halfOpenGen, finishNow)

		// Load one lock-free policy snapshot under h.cache.mu so disabled-platform
		// checks and stale-if-error TTL come from the exact same generation and
		// synchronize with ApplyRuntimeConfig's policy.Store -> purgePlatforms edge.
		commitSnap := h.currentPolicySnapshot()
		servedStale := false
		disabledByConfig := false
		if !abandoned && ctx.Err() == nil {
			if commitSnap.IsPlatformDisabled(platform) {
				res = circuitBreakerOpenResponse(platform, disabledPlatformRetryAfterSeconds)
				disabledByConfig = true
			} else if isStaleFallbackTrigger(res) {
				if staleRes, ok := h.cache.getStaleLocked(key, finishNow, commitSnap.Cache.StaleIfErrorTTL); ok {
					res = staleRes
					servedStale = true
				} else if cacheable {
					h.cache.putWithStaleAtLocked(key, res, freshUntil, hardExpiresAt, res.code == "OK", finishNow)
				}
			} else if cacheable {
				h.cache.putWithStaleAtLocked(key, res, freshUntil, hardExpiresAt, res.code == "OK", finishNow)
			} else if res.code == "NO_MEDIA" || res.code == "INVALID_INPUT" || res.code == "UNSUPPORTED_PLATFORM" {
				h.cache.deleteIfNotFreshLocked(key, finishNow)
			}
		}
		call.res = res
		call.servedStale = servedStale
		call.disabledByConfig = disabledByConfig
		close(call.done)
		h.cache.mu.Unlock()
		cancel()
	}()

	var (
		payload unified.Object
		encOK   bool
	)
	parseCtx, shanghaiFallbackMode := unified.WithShanghaiFallbackModeTracker(ctx)
	parseCtx, isCallerScoped := unified.WithCallerScopedFailureTracker(parseCtx)
	parseCtx, failureReason := unified.WithFailureReasonTracker(parseCtx)
	res, payload, encOK = h.executeParse(parseCtx, path, platform, source, itemID, debug, h.now())
	if res.code != "OK" {
		res.failureReason = failureReason()
	}
	callerScoped = isCallerScoped()
	finishNow = h.now()
	if encOK && payload != nil {
		shFellBack, shOverload := shanghaiFallbackMode()
		freshUntil, hardExpiresAt, cacheable = computeCacheDeadlinesWithFallback(platform, payload, finishNow, shFellBack, shOverload, h.currentPolicySnapshot().Cache)
	}
	completed = true
}

func (h *Handler) resolveGenericFailurePlatform(attributed string) string {
	if attributed != "" &&
		attributed != PlatformGeneric &&
		attributed != PlatformYTDLPOther &&
		attributed != PlatformYTDLPUnmatched &&
		attributed != "generic" &&
		IsValidDynamicPlatformKey(attributed) &&
		corePlatformIndex(attributed) < 0 &&
		(h == nil || h.catalog == nil || !h.catalog.Has(attributed)) {
		return attributed
	}
	return PlatformYTDLPUnmatched
}

func (h *Handler) executeParse(
	ctx context.Context,
	path, platform, source, itemID string,
	debug bool,
	nowTime time.Time,
) (res cachedResponse, retPayload unified.Object, retOK bool) {
	defer func() {
		if p := recover(); p != nil {
			h.logRecoveredParsePanic(platform, p)
			res = h.internalErrorResponse()
			if platform == PlatformGeneric {
				res.platform = PlatformYTDLPUnmatched
			}
			retPayload = nil
			retOK = false
		}
	}()
	errorResult := func(status int, message, failurePlatform string) (cachedResponse, unified.Object, bool) {
		res, _ := encodeResponse(status, contractErrorForStatus(status, message))
		if platform == PlatformGeneric {
			res.platform = h.resolveGenericFailurePlatform(failurePlatform)
		}
		return res, nil, false
	}
	adapter := h.adapterForPlatform(platform)
	if adapter == nil {
		return errorResult(503, "解析服务未配置完成", "")
	}
	now := nowTime.Unix()

	var (
		payload            unified.Object
		attributedPlatform string
		err                error
	)
	if platform == PlatformGeneric {
		if aa, ok := adapter.(attributedAdapter); ok {
			payload, attributedPlatform, err = aa.ParseWithPlatform(ctx, source, now)
		} else {
			payload, err = adapter.Parse(ctx, source, now)
		}
	} else {
		payload, err = adapter.Parse(ctx, source, now)
	}
	if err != nil {
		return errorResult(502, "上游返回不完整或不符合媒体合同的数据", attributedPlatform)
	}
	strict := h.strictContractValidation.Load()
	status := Status(payload)
	if strict || status != 200 {
		if err := unified.ValidateEnvelopeAt(payload, now); err != nil {
			return errorResult(502, "解析接口合同校验失败", attributedPlatform)
		}
	} else if err := unified.ValidateOKEnvelopeHeader(payload); err != nil {
		return errorResult(502, "解析接口合同校验失败", attributedPlatform)
	}
	if status != 200 {
		res, ok := encodeResponse(status, payload)
		if platform == PlatformGeneric {
			res.platform = h.resolveGenericFailurePlatform(attributedPlatform)
		}
		return res, payload, ok
	}
	data := unified.Map(payload["data"])
	actualPlatform := unified.Str(data["platform"])
	if platform == PlatformGeneric {
		if !IsValidDynamicPlatformKey(actualPlatform) ||
			corePlatformIndex(actualPlatform) >= 0 ||
			h.catalog.Has(actualPlatform) ||
			actualPlatform == "generic" ||
			actualPlatform == PlatformGeneric ||
			actualPlatform == PlatformYTDLPOther ||
			actualPlatform == PlatformYTDLPUnmatched {
			return errorResult(502, "内部解析接口平台不一致", "")
		}
	} else if actualPlatform != platform {
		return errorResult(502, "内部解析接口平台不一致", "")
	}
	if h.publicMedia != nil {
		targetPlatform := platform
		if platform == PlatformGeneric {
			targetPlatform = actualPlatform
		}
		if h.publicMediaPlatforms == nil || h.publicMediaPlatforms[targetPlatform] {
			if ctx.Err() != nil {
				return errorResult(504, "上游解析超时，请稍后重试", actualPlatform)
			}
			payload, err = h.publicMedia(ctx, targetPlatform, payload, now)
			if err != nil {
				return errorResult(503, "媒体服务尚未配置，请联系站点维护者", actualPlatform)
			}
			pmStatus := Status(payload)
			if strict || pmStatus != 200 {
				if err := unified.ValidateEnvelopeAt(payload, now); err != nil {
					return errorResult(502, "解析接口合同校验失败", actualPlatform)
				}
			} else if err := unified.ValidateOKEnvelopeHeader(payload); err != nil {
				return errorResult(502, "解析接口合同校验失败", actualPlatform)
			}
			if pmStatus != 200 {
				res, ok := encodeResponse(pmStatus, payload)
				if platform == PlatformGeneric {
					res.platform = actualPlatform
				}
				return res, payload, ok
			}
			if unified.Str(unified.Map(payload["data"])["platform"]) != targetPlatform {
				return errorResult(502, "内部解析接口平台不一致", actualPlatform)
			}
		}
	}
	if ctx.Err() != nil {
		return errorResult(504, "上游解析超时，请稍后重试", actualPlatform)
	}
	payload = unified.PublicView(payload, debug, now)
	if path == "/api/resolve" {
		found := false
		data = unified.Map(payload["data"])
		for _, value := range unified.Slice(data["items"]) {
			item := unified.Map(value)
			if unified.Str(item["id"]) == itemID && (item["state"] == nil || item["state"] == "ready") {
				found = true
				break
			}
		}
		if !found {
			notFound := unified.ContractError("CONTENT_UNAVAILABLE", "请求的媒体条目暂时不可用", false)
			res, ok := encodeResponse(404, notFound)
			return res, notFound, ok
		}
		data["default_item_id"] = itemID
	}
	if err := unified.ValidateEnvelopeAt(payload, now); err != nil {
		return errorResult(502, "解析接口合同校验失败", actualPlatform)
	}
	res, ok := encodeResponse(200, payload)
	if ok {
		if platform == PlatformGeneric {
			res.platform = actualPlatform
		} else if platform == "bilibili" {
			res.multiItem = len(unified.Slice(unified.Map(payload["data"])["items"])) > 1
		}
	}
	return res, payload, ok
}

func queryPresent(raw, name string) bool {
	rest := raw
	for {
		pair, next, hasMore := strings.Cut(rest, "&")
		rawKey, _, _ := strings.Cut(pair, "=")
		key := formDecode(rawKey)
		if key == name || (len(key) > len(name) && key[len(name)] == '[' && strings.HasPrefix(key, name)) {
			return true
		}
		if !hasMore {
			break
		}
		rest = next
	}
	return false
}
