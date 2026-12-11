package api

import (
	"container/list"
	"context"
	"crypto/subtle"
	"fmt"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/shresolver"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

type route uint8

const (
	unknown route = iota
	parser
	catalogRoute
	legacy
	telemetry
	youtubeHelper
	tiktokHelper
	statsRoute
	patrolRoute
	feedbackSubmitRoute
	feedbackMonitorRoute
	healthRoute
	routeCount
)

// Match the same exact escaped paths for admission and dispatch.
func classify(path string) route {
	switch path {
	case "/healthz":
		return healthRoute
	case "/api/parse", "/api/resolve":
		return parser
	case "/api/youtube/context", "/api/youtube/finalize":
		return youtubeHelper
	case "/api/tiktok/finalize":
		return tiktokHelper
	case "/api/platforms":
		return catalogRoute
	case "/api/stats":
		return statsRoute
	case "/api/monitor/patrol":
		return patrolRoute
	case feedbackSubmitPath:
		return feedbackSubmitRoute
	case feedbackMonitorPath, feedbackMonitorScreenshotPath:
		return feedbackMonitorRoute
	case "/api/short_videos", "/api/douyin", "/api/ksjx", "/api/bilibili", "/api/xhsjx", "/api/toutiao":
		return legacy
	case tbvideoOutcomePath:
		return telemetry
	default:
		return unknown
	}
}

const clientHeader = "X-DokiTool-Client-IP"
const edgeHeader = "X-DokiTool-Edge-Key"
const serverWriteWindow = 50 * time.Second

type ownerContextKey struct{}
type authMetaContextKey struct{}

type authContextMeta struct {
	id           string
	role         string
	key          *apiKeyEntry
	viaAdmission bool
}

// WithOwnerRequest marks a request context as authenticated with the owner role
// and propagates the "owner" channel identity to shared downstream subsystems.
func WithOwnerRequest(ctx context.Context) context.Context {
	ctx = context.WithValue(ctx, ownerContextKey{}, true)
	if _, ok := ctx.Value(authMetaContextKey{}).(authContextMeta); !ok {
		ctx = context.WithValue(ctx, authMetaContextKey{}, authContextMeta{
			id:   "owner",
			role: RoleOwner,
		})
	}
	ctx = ytengine.WithChannel(ctx, ytengine.ChannelOwner)
	ctx = shresolver.WithChannel(ctx, shresolver.ChannelOwner)
	return ctx
}

func withAuthenticatedKey(ctx context.Context, key *apiKeyEntry, viaAdmission bool) context.Context {
	if key == nil {
		return WithOwnerRequest(ctx)
	}
	ctx = context.WithValue(ctx, ownerContextKey{}, true)
	ctx = context.WithValue(ctx, authMetaContextKey{}, authContextMeta{
		id:           key.id,
		role:         key.role,
		key:          key,
		viaAdmission: viaAdmission,
	})
	ctx = ytengine.WithChannel(ctx, ytengine.ChannelOwner)
	ctx = shresolver.WithChannel(ctx, shresolver.ChannelOwner)
	return ctx
}

// IsOwnerRequest reports whether ctx belongs to an authenticated API key request
// (owner, agent, or friend), enabling direct Weibo CDN URLs without media relay.
func IsOwnerRequest(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	ok, _ := ctx.Value(ownerContextKey{}).(bool)
	return ok
}

// AuthKeyIDFromContext returns the authenticated API key id on ctx, or "" if anonymous.
func AuthKeyIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	meta, _ := ctx.Value(authMetaContextKey{}).(authContextMeta)
	return meta.id
}

// AuthRoleFromContext returns the authenticated API key role on ctx, or "" if anonymous.
func AuthRoleFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	meta, _ := ctx.Value(authMetaContextKey{}).(authContextMeta)
	return meta.role
}

func authKeyFromContext(ctx context.Context) (*apiKeyEntry, bool) {
	if ctx == nil {
		return nil, false
	}
	meta, _ := ctx.Value(authMetaContextKey{}).(authContextMeta)
	return meta.key, meta.viaAdmission
}

func authAllowsPlatform(ctx context.Context, platform string) bool {
	key, _ := authKeyFromContext(ctx)
	return key.AllowsPlatform(platform)
}

// WithAdmission wraps the production HTTP entry point. All limits are local
// to one serving instance; the pools share neither clients nor leases.
func WithAdmission(next, pullControl http.Handler, mode, edgeKey string) (http.Handler, error) {
	return WithAdmissionConfig(next, pullControl, mode, edgeKey, DefaultAdmissionConfig())
}

// WithAdmissionConfig preserves trusted client identity while giving each route
// its own independently tunable visitor and service budgets.
func WithAdmissionConfig(next, pullControl http.Handler, mode, edgeKey string, config AdmissionConfig) (http.Handler, error) {
	return WithAdmissionWithOwner(next, pullControl, mode, edgeKey, config, OwnerAuth{})
}

// WithAdmissionWithOwner configures admission control with an optional owner
// bearer channel backed by its own dedicated concurrency pool and wait queue.
func WithAdmissionWithOwner(next, pullControl http.Handler, mode, edgeKey string, config AdmissionConfig, owner OwnerAuth) (http.Handler, error) {
	if err := config.Validate(); err != nil {
		return nil, err
	}
	return WithAdmissionWithRegistry(next, pullControl, mode, edgeKey, config, NewAPIKeyRegistryFromOwnerAuth(config, owner))
}

// WithAdmissionWithRegistry configures admission control with a multi-key SHA-256
// bearer registry and isolated per-key execution pools.
func WithAdmissionWithRegistry(next, pullControl http.Handler, mode, edgeKey string, config AdmissionConfig, registry *APIKeyRegistry) (http.Handler, error) {
	if err := config.Validate(); err != nil {
		return nil, err
	}
	switch mode {
	case "direct":
		if edgeKey != "" {
			return nil, fmt.Errorf("SNAP_INGRESS_KEY requires -client-identity caddy")
		}
	case "caddy":
		if len(edgeKey) < 32 || len(edgeKey) > 512 || strings.IndexFunc(edgeKey, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
			return nil, fmt.Errorf("caddy identity requires a 32–512 byte printable SNAP_INGRESS_KEY without spaces")
		}
	default:
		return nil, fmt.Errorf("client-identity must be direct or caddy")
	}
	if registry == nil {
		registry = buildAPIKeyRegistry(nil)
	}
	var st *Stats
	if sp, ok := next.(interface{ Stats() *Stats }); ok && sp.Stats() != nil {
		st = sp.Stats()
	} else {
		st = NewStats(nil)
	}
	ownerFallback := newOwnerPool(config.OwnerConcurrency, config.OwnerQueueWait, config.OwnerQueueSize)
	if ownerKey, ok := registry.byID["owner"]; ok && ownerKey != nil && ownerKey.pool != nil {
		ownerFallback = ownerKey.pool
	}
	fastBudget := newFastPlatformBudget(config.FastPerPlatformMaxConcurrency)
	publicPool := newConfiguredPoolWithBudget(config.Parse, config.MaxClients, fastBudget, newPoolFairRate(config.Parse, config))
	resolvePool := newConfiguredPoolWithBudget(config.Resolve, config.MaxClients, fastBudget, newPoolFairRate(config.Resolve, config))
	fastBudget.registerPeer(publicPool)
	fastBudget.registerPeer(resolvePool)

	slowPool := newConfiguredPool(config.SlowParse, config.MaxClients)
	slowPool.fairRate = newSlowPoolFairRate(config.SlowParse, config)
	slowPool.queueOnPlatformLimit = true
	slowPool.platformActive = make(map[string]int)
	slowPool.platformQueued = make(map[string]int)
	slowPool.perPlatformQueueLimit = slowPerPlatformQueueLimit(config.SlowParse.QueueSize)
	slowPool.updatePerPlatformLimit(slowPerPlatformLimit(config.SlowParse.GlobalConcurrency))

	// Pure-CPU POST /api/tiktok/finalize gets its own concurrency/global bucket
	// derived from Parse's per-IP rate limits so it neither contends with
	// outbound TikTok /api/parse I/O bulkheads nor burns global Parse tokens.
	tiktokFinalizeCfg := PoolConfig{
		ClientBurst:       config.Parse.ClientBurst,
		ClientRPS:         config.Parse.ClientRPS,
		ClientConcurrency: max(1, config.Parse.ClientConcurrency),
		GlobalBurst:       max(config.Parse.GlobalBurst, 100),
		GlobalRPS:         max(config.Parse.GlobalRPS, 60),
		GlobalConcurrency: max(config.Parse.ClientConcurrency, 32),
	}

	// Isolated anti-spam pool for public POST /api/feedback so user submissions
	// or floods never contend with parse, finalize, catalog, or owner pools.
	feedbackCfg := PoolConfig{
		ClientBurst:       3,
		ClientRPS:         1.0 / 300.0, // 3 immediate, then 1 every 5 minutes per IP
		ClientConcurrency: 1,
		GlobalBurst:       20,
		GlobalRPS:         0.5, // up to 30/min globally
		GlobalConcurrency: 4,
	}

	adm := &admission{
		next:               next,
		pullControl:        pullControl,
		edgeKey:            edgeKey,
		now:                time.Now,
		stats:              st,
		public:             publicPool,
		resolve:            resolvePool,
		tiktokFinalize:     newConfiguredPool(tiktokFinalizeCfg, config.MaxClients),
		bodyGate:           newFinalizeBodyGate(32, 2),
		authBodyGate:       newFinalizeBodyGate(32, 2),
		coalesce:           newCoalescePool(config.Coalesce),
		fastBudget:         fastBudget,
		coalesceMaxWaiters: config.CoalesceMaxWaitersPerKey,
		disableCoalesce:    config.DisableCoalescePool,
		youtubeSlow:        newConfiguredPool(config.YouTubeSlowParse, config.MaxClients),
		slow:               slowPool,
		genericSlow:        newConfiguredPool(config.GenericSlowParse, config.MaxClients),
		youtubeEJS:         newConfiguredPool(config.YouTubeEJS, config.MaxClients),
		catalog:            newConfiguredPool(config.Catalog, config.MaxClients),
		reports:            newConfiguredPool(config.Reports, config.MaxClients),
		feedback:           newConfiguredPool(feedbackCfg, config.MaxClients),
		relay:              newConfiguredPool(config.Relay, config.MaxClients),
		owner:              ownerFallback,
	}
	adm.keys.Store(registry)
	st.setAdmissionSource(adm)
	st.syncRuntimePolicyFromAdmissionConfig(config)
	return adm, nil
}

// ReloadAPIKeys atomically replaces the active APIKeyRegistry on an admission
// handler while preserving cumulative counters and active per-key execution pools
// (in-flight leases, waiters, and rate buckets) for matching key IDs.
func ReloadAPIKeys(handler http.Handler, next *APIKeyRegistry) bool {
	adm, ok := handler.(*admission)
	if !ok || adm == nil || next == nil {
		return false
	}
	adm.reloadAPIKeys(next)
	return true
}

type admission struct {
	next, pullControl                                                                                              http.Handler
	edgeKey                                                                                                        string
	now                                                                                                            func() time.Time
	stats                                                                                                          *Stats
	public, resolve, tiktokFinalize, youtubeSlow, slow, genericSlow, youtubeEJS, catalog, relay, reports, feedback *pool
	bodyGate                                                                                                       *finalizeBodyGate
	authBodyGate                                                                                                   *finalizeBodyGate
	coalesce                                                                                                       *coalescePool
	fastBudget                                                                                                     *fastPlatformBudget
	coalesceMaxWaiters                                                                                             int
	disableCoalesce                                                                                                bool
	owner                                                                                                          *keyPool
	rejections                                                                                                     admRejectCounters
	reloadMu                                                                                                       sync.Mutex
	runtimeReloadMu                                                                                                sync.Mutex
	keys                                                                                                           atomic.Pointer[APIKeyRegistry]
}

// slowPerPlatformLimit caps any single social slow platform (x, instagram,
// facebook, tumblr) to at most GlobalConcurrency-1 slots whenever >=3 slots
// exist (e.g., 3 of 4 in production), guaranteeing healthy slow platforms
// always retain >=1 slot even if one slow platform hangs or backs off.
func slowPerPlatformLimit(globalConcurrency int) int {
	if globalConcurrency >= 3 {
		return globalConcurrency - 1
	}
	return 0
}

// slowPerPlatformQueueLimit caps how many SlowParse queue spots any single
// social slow platform may hold at once (10 of 32 at default QueueSize=32),
// guaranteeing sibling platforms retain queue headroom even when 1-2 platforms
// flood simultaneously.
func slowPerPlatformQueueLimit(queueSize int) int {
	if queueSize >= 6 {
		return queueSize / 3
	}
	if queueSize >= 2 {
		return queueSize / 2
	}
	return 0
}

// finalizeBodyGate bounds concurrent pre-admission POST body reads for
// /api/youtube/finalize and /api/tiktok/finalize so slow drip-feeding clients
// never hold precious execution slots (e.g., 4-slot YouTubeEJS Deno pool)
// while still bounding total in-flight body-reading goroutines.
type finalizeBodyGate struct {
	mu           sync.Mutex
	globalLimit  int
	perIPLimit   int
	activeGlobal int
	activeByIP   map[netip.Addr]int
	activeByKey  map[string]int
}

func newFinalizeBodyGate(globalLimit, perIPLimit int) *finalizeBodyGate {
	return &finalizeBodyGate{
		globalLimit: globalLimit,
		perIPLimit:  perIPLimit,
		activeByIP:  make(map[netip.Addr]int),
		activeByKey: make(map[string]int),
	}
}

func (g *finalizeBodyGate) tryAcquire(ip netip.Addr) (func(), bool) {
	if g == nil {
		return func() {}, true
	}
	g.mu.Lock()
	if g.activeGlobal >= g.globalLimit || g.activeByIP[ip] >= g.perIPLimit {
		g.mu.Unlock()
		return nil, false
	}
	g.activeGlobal++
	g.activeByIP[ip]++
	g.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			g.mu.Lock()
			if g.activeGlobal > 0 {
				g.activeGlobal--
			}
			if cur := g.activeByIP[ip]; cur > 1 {
				g.activeByIP[ip] = cur - 1
			} else {
				delete(g.activeByIP, ip)
			}
			g.mu.Unlock()
		})
	}, true
}

func (g *finalizeBodyGate) tryAcquireKey(keyID string, keyLimit int) (func(), bool) {
	if g == nil {
		return func() {}, true
	}
	if keyLimit < 1 {
		keyLimit = g.perIPLimit
	}
	if keyLimit < 1 {
		keyLimit = 1
	}
	g.mu.Lock()
	if g.activeGlobal >= g.globalLimit || g.activeByKey[keyID] >= keyLimit {
		g.mu.Unlock()
		return nil, false
	}
	g.activeGlobal++
	g.activeByKey[keyID]++
	g.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			g.mu.Lock()
			if g.activeGlobal > 0 {
				g.activeGlobal--
			}
			if cur := g.activeByKey[keyID]; cur > 1 {
				g.activeByKey[keyID] = cur - 1
			} else {
				delete(g.activeByKey, keyID)
			}
			g.mu.Unlock()
		})
	}, true
}

func (a *admission) reloadAPIKeys(next *APIKeyRegistry) {
	if a == nil || next == nil {
		return
	}
	a.reloadMu.Lock()
	defer a.reloadMu.Unlock()
	prev := a.keys.Load()
	next.carryOverStateFrom(prev)
	a.keys.Store(next)
}

type parseStatusWriter struct {
	http.ResponseWriter
	status int
	wrote  bool
}

func (w *parseStatusWriter) WriteHeader(code int) {
	if !w.wrote {
		w.status = code
		w.wrote = true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *parseStatusWriter) Write(p []byte) (int, error) {
	if !w.wrote {
		w.status = http.StatusOK
		w.wrote = true
	}
	return w.ResponseWriter.Write(p)
}

func (w *parseStatusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *parseStatusWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (a *admission) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ensureRequestID(w, r)
	wallStart := time.Now()
	path := r.URL.EscapedPath()
	kind := classify(path)
	if kind == healthRoute {
		serveHealthz(w, r)
		return
	}
	client := a.client(r)
	// These headers authenticate only this hop and never belong to an upstream.
	r.Header.Del(edgeHeader)
	r.Header.Del(clientHeader)
	// Long polls and result submissions authenticate the ingress hop as usual.
	// The control handler enforces its own bearer, byte, time and concurrency limits.
	if a.pullControl != nil && (path == shresolver.ClaimPath || path == shresolver.ResultPath) {
		if !client.IsValid() {
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		a.pullControl.ServeHTTP(w, r)
		return
	}
	if kind == unknown {
		a.next.ServeHTTP(w, r)
		return
	}
	if !client.IsValid() {
		if kind == parser {
			p, isGeneric := a.classifyParseRoute(path, r.URL.RawQuery)
			plat := admissionStatsPlatform(p, isGeneric)
			a.stats.recordParseWithMeta(plat, "SERVICE_NOT_CONFIGURED", ChannelAnonymous, parseRequestMetaForRequest(r, plat), time.Since(wallStart))
		}
		rejectAdmission(w, r, kind, http.StatusServiceUnavailable, 30)
		return
	}
	authValues := r.Header.Values("Authorization")
	r.Header.Del("Authorization")
	reg := a.keys.Load()
	if kind == statsRoute || kind == patrolRoute || kind == feedbackMonitorRoute {
		if len(authValues) == 0 {
			if retry := a.public.chargeClient(client, a.now()); retry > 0 {
				a.rejections.record(admRejectAuthFailureThrottle)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			rejectUnauthorized(w, r, kind)
			return
		}
		key, ok := reg.authenticate(authValues)
		if !ok {
			if retry := a.public.chargeClient(client, a.now()); retry > 0 {
				a.rejections.record(admRejectAuthFailureThrottle)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			rejectUnauthorized(w, r, kind)
			return
		}
		if key.role != RoleOwner {
			if retry := key.pool.chargeFastRead(a.now()); retry > 0 {
				key.recordRateLimited()
				a.rejections.record(admRejectAuthKeyLimit)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			key.recordUnauthorized()
			msg := "当前凭据无权访问统计接口"
			if kind == patrolRoute {
				msg = "当前凭据无权访问巡检接口"
			} else if kind == feedbackMonitorRoute {
				msg = "当前凭据无权访问问题反馈接口"
			}
			rejectForbiddenWithMessage(w, r, kind, msg)
			return
		}
		r = r.WithContext(withAuthenticatedKey(r.Context(), key, true))
		a.next.ServeHTTP(w, r)
		return
	}
	if len(authValues) > 0 {
		key, ok := reg.authenticate(authValues)
		if !ok {
			retry := a.public.chargeClient(client, a.now())
			if retry > 0 {
				a.rejections.record(admRejectAuthFailureThrottle)
				if kind == parser {
					p, isGeneric := a.classifyParseRoute(path, r.URL.RawQuery)
					plat := admissionStatsPlatform(p, isGeneric)
					a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				}
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			if kind == parser {
				p, isGeneric := a.classifyParseRoute(path, r.URL.RawQuery)
				plat := admissionStatsPlatform(p, isGeneric)
				a.stats.recordParseWithMeta(plat, OutcomeUnauthorized, ChannelAnonymous, parseRequestMetaForRequest(r, plat), time.Since(wallStart))
			}
			rejectUnauthorized(w, r, kind)
			return
		}
		r = r.WithContext(withAuthenticatedKey(r.Context(), key, true))
		if kind != telemetry && kind != feedbackSubmitRoute {
			a.serveAuthenticated(w, r, key, kind, path, wallStart)
			return
		}
	}
	// Zero-TOCTOU anonymous cache fast-path for fresh GET /api/parse and /api/resolve hits.
	// Charge the cheap catalog pool only when a fresh entry can actually be served; if it
	// expires or is evicted at the nanosecond boundary, release catalog immediately and
	// fall through into the real uncached parse pool.
	if kind == parser && r.Method == http.MethodGet {
		if probe, hasProbe := a.peekFreshCachedParse(path, r.URL.RawQuery); hasProbe {
			catWait := a.catalog.currentQueueWait()
			if catWait > 0 {
				_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(catWait + serverWriteWindow))
			}
			catRelease, catRetry, catCanceled, catReason := a.catalog.acquireContextForPlatformDetailed(r.Context(), client, a.now(), "")
			if catCanceled {
				return
			}
			if catRetry > 0 {
				a.rejections.record(catReason)
				plat := admissionStatsPlatform(probe.platform, probe.platform == PlatformGeneric)
				a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, catRetry)
				return
			}
			if catWait > 0 {
				_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(serverWriteWindow))
			}
			served := a.tryServeFreshCachedParseProbe(w, r, nil, wallStart, probe)
			catRelease()
			if served {
				return
			}
		} else if a.hasCustomFreshCachedParse(path, r.URL.RawQuery) {
			catWait := a.catalog.currentQueueWait()
			if catWait > 0 {
				_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(catWait + serverWriteWindow))
			}
			catRelease, catRetry, catCanceled, catReason := a.catalog.acquireContextForPlatformDetailed(r.Context(), client, a.now(), "")
			if catCanceled {
				return
			}
			if catRetry > 0 {
				a.rejections.record(catReason)
				p, isGeneric := a.classifyParseRoute(path, r.URL.RawQuery)
				plat := admissionStatsPlatform(p, isGeneric)
				a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, catRetry)
				return
			}
			if catWait > 0 {
				_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(serverWriteWindow))
			}
			served := a.tryServeFreshCachedParse(w, r, nil, wallStart)
			catRelease()
			if served {
				return
			}
		}
	}

	// Fast-reject invalid, disabled, or open-circuit /api/parse and /api/resolve
	// requests after fresh-cache lookup using ONLY per-IP rate limits so garbage
	// traffic or one tripped/disabled platform never drains shared global buckets
	// or upstream concurrency slots.
	if kind == parser {
		if fastReject, p, isGeneric := a.isFastRejectParse(path, r.Method, r.URL.RawQuery); fastReject {
			ratePool := a.public
			if r.Method == http.MethodGet && p != "" {
				ratePool, _ = a.selectUncachedParsePool(path, r.URL.RawQuery)
			}
			if retry, reason := ratePool.chargeClientDetailed(client, a.now()); retry > 0 {
				a.rejections.record(reason)
				plat := admissionStatsPlatform(p, isGeneric)
				a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			r = r.WithContext(withParseWallStart(r.Context(), wallStart))
			a.next.ServeHTTP(w, r)
			return
		}
	}

	// Pre-admission validation and bounded body pre-read for POST finalize
	// endpoints (/api/youtube/finalize, /api/tiktok/finalize) so slow trickling
	// POSTs and invalid headers NEVER hold YouTubeEJS or execution slots.
	if (kind == youtubeHelper && path == "/api/youtube/finalize") || (kind == tiktokHelper && path == "/api/tiktok/finalize") {
		targetPool := a.youtubeEJS
		maxBytes := int64(maxYouTubeFinalizeBodyBytes)
		endpointReady := a.hasYouTubeHelper()
		disabled := a.isPlatformDisabled("youtube")
		if kind == tiktokHelper {
			targetPool = a.tiktokFinalize
			maxBytes = int64(maxTikTokFinalizeBodyBytes)
			endpointReady = a.hasTikTokFinalizer()
			disabled = a.isPlatformDisabled("tiktok")
		}
		version, scalarVer := queryValue(r.URL.RawQuery, "schema_version")
		headerInvalid := !endpointReady || disabled ||
			r.Method != http.MethodPost ||
			!scalarVer || version != unified.SchemaVersion ||
			isCrossSiteFetch(r) ||
			!isJSONContentType(r.Header.Get("Content-Type"))
		if headerInvalid {
			if retry, reason := targetPool.chargeClientDetailed(client, a.now()); retry > 0 {
				a.rejections.record(reason)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			a.next.ServeHTTP(w, r)
			return
		}
		if retry, reason := targetPool.peekClientRetryDetailed(client, a.now()); retry > 0 {
			a.rejections.record(reason)
			rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
			return
		}
		releaseBody, ok := a.bodyGate.tryAcquire(client)
		if !ok {
			a.rejections.record(admRejectFinalizeBodyGate)
			rejectAdmission(w, r, kind, http.StatusTooManyRequests, 1)
			return
		}
		body, readOK := func() ([]byte, bool) {
			defer releaseBody()
			return readBoundedFinalizeBody(w, r, maxBytes, a.finalizeReadTimeout())
		}()
		if !readOK {
			_ = targetPool.chargeClient(client, a.now())
			return
		}
		r = r.WithContext(withPreReadFinalizeBody(r.Context(), body))
	}

	// Independent bounded singleflight coalescing waiting pool: distinct IPs joining
	// an already in-flight parse bypass upstream parse slots and do not compete with
	// /api/platforms catalog traffic, while deferring per-IP concurrency and rate
	// budgets solely to targetPool and binding strictly to RuntimePolicySnapshot.Generation.
	if !a.disableCoalesce && a.coalesce != nil && kind == parser && r.Method == http.MethodGet {
		probe, inflightState := a.peekInflightParseState(path, r.URL.RawQuery, a.coalesceMaxWaiters)
		if inflightState == inflightPeekFull {
			if r.Context().Err() != nil {
				return
			}
			// Deduct only the caller's per-IP rate token against targetPool so an
			// abusive IP hammering a full hot URL cannot bypass per-IP rate budgets,
			// while consuming zero global tokens, zero upstream slots, and zero
			// singleflight waiter slots.
			targetPool, _ := a.selectUncachedParsePool(path, r.URL.RawQuery)
			retry := max(1, targetPool.chargeClient(client, a.now()))
			a.rejections.record(admRejectCoalesceWaitersFull)
			plat := admissionStatsPlatform(probe.platform, probe.platform == PlatformGeneric)
			a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
			rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
			return
		}
		if inflightState == inflightPeekJoinable {
			if r.Context().Err() != nil {
				return
			}
			targetPool, _ := a.selectUncachedParsePool(path, r.URL.RawQuery)
			targetClientSlots := targetPool.currentClientSlots()
			if targetClientSlots > 0 && targetPool.clientActive(client)+a.coalesce.clientActiveFor(targetPool, client) >= targetClientSlots {
				a.rejections.record(admRejectClientConcurrency)
				plat := admissionStatsPlatform(probe.platform, probe.platform == PlatformGeneric)
				a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, 1)
				return
			}
			// Charge the visitor's unified per-IP long-term rate budget against
			// targetPool BEFORE touching coalesce's global bucket so an abusive
			// single IP cannot drain global coalesce tokens via 429 rejections.
			now := a.now()
			if targetRetry, targetReason := targetPool.chargeClientDetailed(client, now); targetRetry > 0 {
				a.rejections.record(targetReason)
				plat := admissionStatsPlatform(probe.platform, probe.platform == PlatformGeneric)
				a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, targetRetry)
				return
			}
			coalRelease, coalRetry, coalReason := a.coalesce.acquireDetailed(targetPool, client, now, targetClientSlots)
			if coalRetry > 0 {
				targetPool.refundClient(client, a.now())
				a.rejections.record(coalReason)
				plat := admissionStatsPlatform(probe.platform, probe.platform == PlatformGeneric)
				a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, coalRetry)
				return
			}
			if targetClientSlots > 0 && targetPool.clientActive(client)+a.coalesce.clientActiveFor(targetPool, client) > targetClientSlots {
				coalRelease()
				a.coalesce.refundGlobal(a.now())
				targetPool.refundClient(client, a.now())
				a.rejections.record(admRejectClientConcurrency)
				plat := admissionStatsPlatform(probe.platform, probe.platform == PlatformGeneric)
				a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, 1)
				return
			}
			joinRes := a.tryServeCoalescedParseResult(w, r, wallStart, probe, a.coalesceMaxWaiters)
			coalRelease()
			if joinRes == coalesceJoinServed {
				return
			}
			a.coalesce.refundGlobal(a.now())
			if joinRes == coalesceJoinOverflow {
				a.rejections.record(admRejectCoalesceWaitersFull)
				plat := admissionStatsPlatform(probe.platform, probe.platform == PlatformGeneric)
				a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, 1)
				return
			}
			targetPool.refundClient(client, a.now())
		}
	}

	budget, fastPlatform := a.selectPool(r, kind, path)
	var budgetClientSlots int
	if !a.disableCoalesce && a.coalesce != nil && kind == parser {
		budgetClientSlots = budget.currentClientSlots()
		if budgetClientSlots > 0 && budget.clientActive(client)+a.coalesce.clientActiveFor(budget, client) >= budgetClientSlots {
			a.rejections.record(admRejectClientConcurrency)
			p, isGeneric := a.classifyParseRoute(path, r.URL.RawQuery)
			plat := admissionStatsPlatform(p, isGeneric)
			a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
			rejectAdmission(w, r, kind, http.StatusTooManyRequests, 1)
			return
		}
	}
	qWait := budget.currentQueueWait()
	if qWait > 0 {
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(qWait + serverWriteWindow))
	}
	release, retry, canceled, rejectReason := budget.acquireContextForPlatformDetailed(r.Context(), client, a.now(), fastPlatform)
	if canceled {
		return
	}
	if retry > 0 {
		a.rejections.record(rejectReason)
		if kind == parser {
			p, isGeneric := a.classifyParseRoute(path, r.URL.RawQuery)
			plat := admissionStatsPlatform(p, isGeneric)
			a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
		}
		rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
		return
	}
	if budgetClientSlots > 0 && budget.clientActive(client)+a.coalesce.clientActiveFor(budget, client) > budgetClientSlots {
		release()
		budget.refundClient(client, a.now())
		a.rejections.record(admRejectClientConcurrency)
		p, isGeneric := a.classifyParseRoute(path, r.URL.RawQuery)
		plat := admissionStatsPlatform(p, isGeneric)
		a.recordAdmission429Parse(r, plat, ChannelAnonymous, wallStart)
		rejectAdmission(w, r, kind, http.StatusTooManyRequests, 1)
		return
	}
	defer release()
	if qWait > 0 {
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(serverWriteWindow))
	}
	if kind == parser {
		r = r.WithContext(withParseWallStart(r.Context(), wallStart))
	}
	a.next.ServeHTTP(w, r)
}

func (a *admission) recordAdmission429Parse(r *http.Request, plat, channel string, wallStart time.Time) {
	if a == nil || a.stats == nil {
		return
	}
	meta := parseRequestMetaForRequest(r, plat)
	meta.failureAttr = failureAttrAdmission429
	a.stats.recordParseWithMeta(plat, "RATE_LIMITED", channel, meta, time.Since(wallStart))
}

func (a *admission) serveAuthenticated(
	w http.ResponseWriter,
	r *http.Request,
	key *apiKeyEntry,
	kind route,
	path string,
	wallStart time.Time,
) {
	// 1. Enforce optional per-key platform allowlist before fast-path or pool slot acquisition.
	if pol := policyForRoute(kind); pol.enforcePlatformAuth && pol.staticPlatform != "" && !key.AllowsPlatform(pol.staticPlatform) {
		if retry := key.pool.chargeFastRead(a.now()); retry > 0 {
			key.recordRateLimited()
			a.rejections.record(admRejectAuthKeyLimit)
			rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
			return
		}
		key.recordUnauthorized()
		rejectForbiddenWithMessage(w, r, kind, "当前凭据无权访问该平台")
		return
	}
	var parsedPlatform string
	var isGeneric bool
	var cachedProbe cachedParseProbe
	var hasCachedProbe bool
	if kind == parser {
		if r.Method == http.MethodGet {
			if probe, ok := a.peekFreshCachedParse(path, r.URL.RawQuery); ok {
				cachedProbe = probe
				hasCachedProbe = true
				parsedPlatform = probe.platform
				isGeneric = probe.platform == PlatformGeneric
			}
		}
		if !hasCachedProbe {
			parsedPlatform, isGeneric = a.classifyParseRoute(path, r.URL.RawQuery)
		}
		if parsedPlatform != "" && !key.AllowsPlatform(parsedPlatform) {
			statsPlat := admissionStatsPlatform(parsedPlatform, isGeneric)
			reqMeta := parseRequestMetaForRequest(r, statsPlat)
			if retry := key.pool.chargeFastRead(a.now()); retry > 0 {
				key.recordRateLimited()
				a.rejections.record(admRejectAuthKeyLimit)
				reqMeta.failureAttr = failureAttrAdmission429
				a.stats.recordParseWithMeta(statsPlat, "RATE_LIMITED", ChannelOwner, reqMeta, time.Since(wallStart))
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			key.recordUnauthorized()
			a.stats.recordParseWithMeta(statsPlat, OutcomeForbidden, ChannelOwner, reqMeta, time.Since(wallStart))
			rejectForbiddenWithMessage(w, r, kind, "当前凭据无权访问该平台")
			return
		}
	}

	// 2. Zero-slot fast-path for /api/platforms and cached or invalid/disabled /api/youtube/context.
	if kind == catalogRoute {
		if retry := key.pool.chargeFastRead(a.now()); retry > 0 {
			key.recordRateLimited()
			a.rejections.record(admRejectAuthKeyLimit)
			rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
			return
		}
		a.next.ServeHTTP(w, r)
		return
	}
	if kind == youtubeHelper && path == "/api/youtube/context" {
		version, scalarVer := queryValue(r.URL.RawQuery, "schema_version")
		contextInvalid := !a.hasYouTubeHelper() ||
			a.isPlatformDisabled("youtube") ||
			r.Method != http.MethodGet ||
			!scalarVer || version != unified.SchemaVersion
		if contextInvalid || a.hasCachedYouTubeContext() {
			if retry := key.pool.chargeFastRead(a.now()); retry > 0 {
				key.recordRateLimited()
				a.rejections.record(admRejectAuthKeyLimit)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			recW := &parseStatusWriter{ResponseWriter: w}
			a.next.ServeHTTP(recW, r)
			if recW.wrote {
				if contextInvalid {
					key.recordParseStatus(recW.status)
				} else {
					key.recordCachedParseStatus(recW.status)
				}
			}
			return
		}
	}

	// 2.5. Pre-admission header validation and bounded body pre-read for
	// authenticated POST finalize endpoints (/api/youtube/finalize, /api/tiktok/finalize)
	// so slow uploads or invalid headers never occupy per-key execution/slow slots.
	if (kind == youtubeHelper && path == "/api/youtube/finalize") || (kind == tiktokHelper && path == "/api/tiktok/finalize") {
		maxBytes := int64(maxYouTubeFinalizeBodyBytes)
		endpointReady := a.hasYouTubeHelper()
		disabled := a.isPlatformDisabled("youtube")
		if kind == tiktokHelper {
			maxBytes = int64(maxTikTokFinalizeBodyBytes)
			endpointReady = a.hasTikTokFinalizer()
			disabled = a.isPlatformDisabled("tiktok")
		}
		version, scalarVer := queryValue(r.URL.RawQuery, "schema_version")
		headerInvalid := !endpointReady || disabled ||
			r.Method != http.MethodPost ||
			!scalarVer || version != unified.SchemaVersion ||
			isCrossSiteFetch(r) ||
			!isJSONContentType(r.Header.Get("Content-Type"))
		if headerInvalid {
			if retry := key.pool.chargeFastRead(a.now()); retry > 0 {
				key.recordRateLimited()
				a.rejections.record(admRejectAuthKeyLimit)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			recW := &parseStatusWriter{ResponseWriter: w}
			a.next.ServeHTTP(recW, r)
			if recW.wrote {
				key.recordParseStatus(recW.status)
			}
			return
		}
		if retry := key.pool.peekParseRetry(a.now()); retry > 0 {
			key.recordRateLimited()
			a.rejections.record(admRejectAuthKeyLimit)
			rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
			return
		}
		keyBodyLimit := max(2, key.pool.currentConcurrency())
		if keyBodyLimit > 8 {
			keyBodyLimit = 8
		}
		releaseBody, ok := a.authBodyGate.tryAcquireKey(key.id, keyBodyLimit)
		if !ok {
			key.recordRateLimited()
			a.rejections.record(admRejectFinalizeBodyGate)
			rejectAdmission(w, r, kind, http.StatusTooManyRequests, 1)
			return
		}
		recW := &parseStatusWriter{ResponseWriter: w}
		body, readOK := func() ([]byte, bool) {
			defer releaseBody()
			return readBoundedFinalizeBody(recW, r, maxBytes, a.finalizeReadTimeout())
		}()
		if !readOK {
			_ = key.pool.chargeParseRate(a.now())
			if recW.wrote {
				key.recordParseStatus(recW.status)
			}
			return
		}
		r = r.WithContext(withPreReadFinalizeBody(r.Context(), body))
	}

	// 3. Zero-TOCTOU post-auth cache fast-path for fresh GET /api/parse and /api/resolve hits.
	if kind == parser && r.Method == http.MethodGet {
		if hasCachedProbe {
			if retry := key.pool.chargeFastRead(a.now()); retry > 0 {
				key.recordRateLimited()
				a.rejections.record(admRejectAuthKeyLimit)
				plat := admissionStatsPlatform(parsedPlatform, isGeneric)
				a.recordAdmission429Parse(r, plat, ChannelOwner, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			if a.tryServeFreshCachedParseProbe(w, r, key, wallStart, cachedProbe) {
				return
			}
		} else if a.hasCustomFreshCachedParse(path, r.URL.RawQuery) {
			if retry := key.pool.chargeFastRead(a.now()); retry > 0 {
				key.recordRateLimited()
				a.rejections.record(admRejectAuthKeyLimit)
				plat := admissionStatsPlatform(parsedPlatform, isGeneric)
				a.recordAdmission429Parse(r, plat, ChannelOwner, wallStart)
				rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
				return
			}
			if a.tryServeFreshCachedParse(w, r, key, wallStart) {
				return
			}
		}
		// Entry expired at the exact nanosecond boundary: fall through into key.pool acquire.
	}

	// 4. Uncached parse / helper / legacy path via isolated per-key execution pool.
	isSlow := kind == youtubeHelper || (kind == parser && (isGeneric || traitsForPlatform(parsedPlatform).slowEngine))
	qWait := key.pool.currentQueueWait()
	if qWait > 0 {
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(qWait + serverWriteWindow))
	}
	release, retry, canceled := key.pool.acquireAt(r.Context(), a.now(), isSlow)
	if canceled {
		return
	}
	if retry > 0 {
		key.recordRateLimited()
		a.rejections.record(admRejectAuthKeyLimit)
		if kind == parser {
			plat := admissionStatsPlatform(parsedPlatform, isGeneric)
			a.recordAdmission429Parse(r, plat, ChannelOwner, wallStart)
		}
		rejectAdmission(w, r, kind, http.StatusTooManyRequests, retry)
		return
	}
	defer release()
	if qWait > 0 {
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(serverWriteWindow))
	}
	if kind == parser || kind == youtubeHelper || kind == tiktokHelper {
		if kind == parser {
			r = r.WithContext(withParseWallStart(r.Context(), wallStart))
		}
		recW := &parseStatusWriter{ResponseWriter: w}
		a.next.ServeHTTP(recW, r)
		if recW.wrote {
			key.recordParseStatus(recW.status)
		}
		return
	}
	a.next.ServeHTTP(w, r)
}

func (a *admission) selectUncachedParsePool(path, rawQuery string) (*pool, string) {
	p, isGeneric := a.classifyParseRoute(path, rawQuery)
	if isGeneric {
		return a.genericSlow, ""
	}
	if p == "youtube" {
		return a.youtubeSlow, ""
	}
	if traitsForPlatform(p).slowEngine {
		return a.slow, p
	}
	if path == "/api/resolve" && p == "bilibili" {
		return a.resolve, p
	}
	return a.public, p
}

func (a *admission) selectPool(r *http.Request, kind route, path string) (*pool, string) {
	switch kind {
	case telemetry:
		return a.reports, ""
	case feedbackSubmitRoute:
		return a.feedback, ""
	case catalogRoute:
		return a.catalog, ""
	case youtubeHelper:
		if r.Method == http.MethodGet && path == "/api/youtube/context" && a.hasCachedYouTubeContext() {
			return a.catalog, ""
		}
		return a.youtubeEJS, ""
	case tiktokHelper:
		return a.tiktokFinalize, ""
	case parser:
		if r.Method != http.MethodGet {
			return a.public, ""
		}
		return a.selectUncachedParsePool(path, r.URL.RawQuery)
	default:
		return a.public, ""
	}
}

func (a *admission) peekFreshCachedParse(path, rawQuery string) (cachedParseProbe, bool) {
	peeker, ok := a.next.(interface {
		peekFreshCachedParse(string, string) (cachedParseProbe, bool)
	})
	if !ok {
		return cachedParseProbe{}, false
	}
	return peeker.peekFreshCachedParse(path, rawQuery)
}

func (a *admission) hasCustomFreshCachedParse(path, rawQuery string) bool {
	if _, ok := a.next.(interface {
		peekFreshCachedParse(string, string) (cachedParseProbe, bool)
	}); ok {
		return false
	}
	checker, ok := a.next.(interface{ HasFreshCachedParse(string, string) bool })
	return ok && checker.HasFreshCachedParse(path, rawQuery)
}

func (a *admission) tryServeFreshCachedParseProbe(w http.ResponseWriter, r *http.Request, key *apiKeyEntry, wallStart time.Time, probe cachedParseProbe) bool {
	fastServer, ok := a.next.(interface {
		tryServeFreshCachedParseProbe(http.ResponseWriter, *http.Request, *apiKeyEntry, time.Time, cachedParseProbe) bool
	})
	return ok && fastServer.tryServeFreshCachedParseProbe(w, r, key, wallStart, probe)
}

func (a *admission) tryServeFreshCachedParse(w http.ResponseWriter, r *http.Request, key *apiKeyEntry, wallStart time.Time) bool {
	fastServer, ok := a.next.(interface {
		tryServeFreshCachedParse(http.ResponseWriter, *http.Request, *apiKeyEntry, time.Time) bool
	})
	return ok && fastServer.tryServeFreshCachedParse(w, r, key, wallStart)
}

func (a *admission) peekInflightParseState(path, rawQuery string, maxWaitersPerKey int) (inflightParseProbe, inflightPeekState) {
	if peeker, ok := a.next.(interface {
		peekInflightParseState(string, string, int) (inflightParseProbe, inflightPeekState)
	}); ok {
		return peeker.peekInflightParseState(path, rawQuery, maxWaitersPerKey)
	}
	probe, joinable := a.peekInflightParse(path, rawQuery, maxWaitersPerKey)
	if joinable {
		return probe, inflightPeekJoinable
	}
	return inflightParseProbe{}, inflightPeekNone
}

func (a *admission) tryServeCoalescedParseResult(w http.ResponseWriter, r *http.Request, wallStart time.Time, probe inflightParseProbe, maxWaitersPerKey int) coalesceJoinResult {
	if joiner, ok := a.next.(interface {
		tryServeCoalescedParseResult(http.ResponseWriter, *http.Request, time.Time, inflightParseProbe, int) coalesceJoinResult
	}); ok {
		return joiner.tryServeCoalescedParseResult(w, r, wallStart, probe, maxWaitersPerKey)
	}
	if a.tryServeCoalescedParse(w, r, wallStart, probe, maxWaitersPerKey) {
		return coalesceJoinServed
	}
	return coalesceJoinFallback
}

func (a *admission) isFastRejectParse(path, method, rawQuery string) (bool, string, bool) {
	checker, ok := a.next.(interface {
		IsFastRejectParse(string, string, string) (bool, string, bool)
	})
	if !ok {
		return false, "", false
	}
	return checker.IsFastRejectParse(path, method, rawQuery)
}

func (a *admission) isPlatformDisabled(platform string) bool {
	checker, ok := a.next.(interface{ IsPlatformDisabled(string) bool })
	return ok && checker.IsPlatformDisabled(platform)
}

func (a *admission) hasYouTubeHelper() bool {
	checker, ok := a.next.(interface{ HasYouTubeHelper() bool })
	return !ok || checker.HasYouTubeHelper()
}

func (a *admission) hasTikTokFinalizer() bool {
	checker, ok := a.next.(interface{ HasTikTokFinalizer() bool })
	return !ok || checker.HasTikTokFinalizer()
}

func (a *admission) finalizeReadTimeout() time.Duration {
	if getter, ok := a.next.(interface{ FinalizeReadTimeout() time.Duration }); ok {
		if d := getter.FinalizeReadTimeout(); d > 0 {
			return d
		}
	}
	return defaultYouTubeFinalizeReadTimeout
}

func (a *admission) peekInflightParse(path, rawQuery string, maxWaitersPerKey int) (inflightParseProbe, bool) {
	peeker, ok := a.next.(interface {
		peekInflightParse(string, string, int) (inflightParseProbe, bool)
	})
	if !ok {
		return inflightParseProbe{}, false
	}
	return peeker.peekInflightParse(path, rawQuery, maxWaitersPerKey)
}

func (a *admission) tryServeCoalescedParse(w http.ResponseWriter, r *http.Request, wallStart time.Time, probe inflightParseProbe, maxWaitersPerKey int) bool {
	joiner, ok := a.next.(interface {
		tryServeCoalescedParse(http.ResponseWriter, *http.Request, time.Time, inflightParseProbe, int) bool
	})
	return ok && joiner.tryServeCoalescedParse(w, r, wallStart, probe, maxWaitersPerKey)
}

func (a *admission) updateFastPerPlatformLimit(limit int) {
	if a == nil {
		return
	}
	if a.fastBudget != nil {
		a.fastBudget.updateConcurrencyLimit(limit)
		return
	}
	a.public.updatePerPlatformLimit(limit)
}

func (a *admission) hasCachedYouTubeContext() bool {
	checker, ok := a.next.(interface{ HasCachedYouTubeContext() bool })
	return ok && checker.HasCachedYouTubeContext()
}

func (a *admission) classifyParseRoute(path, rawQuery string) (string, bool) {
	if classifier, ok := a.next.(interface {
		ClassifyParseRoute(string, string) (string, bool)
	}); ok {
		return classifier.ClassifyParseRoute(path, rawQuery)
	}
	return a.parsePlatform(rawQuery), false
}

func admissionStatsPlatform(platform string, isGeneric bool) string {
	if isGeneric || platform == PlatformGeneric {
		return PlatformUnknown
	}
	return platform
}

func (a *admission) parsePlatform(rawQuery string) string {
	classifier, ok := a.next.(interface{ ParsePlatform(string) string })
	if !ok {
		return ""
	}
	return classifier.ParsePlatform(rawQuery)
}

func (a *admission) client(r *http.Request) netip.Addr {
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return netip.Addr{}
	}
	ip := peer.Addr().Unmap()
	if a.edgeKey != "" {
		keys, clients := r.Header.Values(edgeHeader), r.Header.Values(clientHeader)
		if !ip.IsLoopback() || len(keys) != 1 || len(clients) != 1 ||
			subtle.ConstantTimeCompare([]byte(keys[0]), []byte(a.edgeKey)) != 1 {
			return netip.Addr{}
		}
		ip, err = netip.ParseAddr(clients[0])
		if err != nil {
			return netip.Addr{}
		}
		ip = ip.Unmap()
	} else if len(r.Header.Values(edgeHeader)) != 0 || len(r.Header.Values(clientHeader)) != 0 {
		// A proxy accidentally paired with direct mode must not collapse
		// all users into one loopback identity.
		return netip.Addr{}
	}
	if ip.Zone() != "" {
		return netip.Addr{}
	}
	if ip.Is6() {
		return netip.PrefixFrom(ip, 64).Masked().Addr()
	}
	return ip
}

type bucket struct {
	tokens float64
	at     time.Time
}

func (b bucket) available(now time.Time, burst, rate float64) float64 {
	if b.at.IsZero() {
		return burst
	}
	return min(burst, b.tokens+max(0, now.Sub(b.at).Seconds())*rate)
}

type clientState struct {
	bucket
	ip       netip.Addr
	active   int
	idleElem *list.Element
}

type poolWaiter struct {
	elem     *list.Element
	platform string
	granted  chan struct{}
}

type admQueueOutcome uint8

const (
	admQueueGranted admQueueOutcome = iota
	admQueueTimeout
	admQueueCanceled
)

type admRejectReason uint8

const (
	admRejectNone admRejectReason = iota
	admRejectClientRateLimit
	admRejectClientConcurrency
	admRejectGlobalRateLimit
	admRejectPlatformRateLimit
	admRejectPlatformConcurrency
	admRejectQueueFull
	admRejectQueueTimeout
	admRejectClientTableFull
	admRejectCoalesceGlobalLimit
	admRejectCoalesceWaitersFull
	admRejectFinalizeBodyGate
	admRejectAuthKeyLimit
	admRejectAuthFailureThrottle
)

type admRejectCounters struct {
	clientRateLimit     atomic.Uint64
	clientConcurrency   atomic.Uint64
	globalRateLimit     atomic.Uint64
	platformRateLimit   atomic.Uint64
	platformConcurrency atomic.Uint64
	queueFull           atomic.Uint64
	queueTimeout        atomic.Uint64
	clientTableFull     atomic.Uint64
	coalesceGlobalLimit atomic.Uint64
	coalesceWaitersFull atomic.Uint64
	finalizeBodyGate    atomic.Uint64
	authKeyLimit        atomic.Uint64
	authFailureThrottle atomic.Uint64
}

func (c *admRejectCounters) record(reason admRejectReason) {
	if c == nil {
		return
	}
	switch reason {
	case admRejectClientRateLimit:
		c.clientRateLimit.Add(1)
	case admRejectClientConcurrency:
		c.clientConcurrency.Add(1)
	case admRejectGlobalRateLimit:
		c.globalRateLimit.Add(1)
	case admRejectPlatformRateLimit:
		c.platformRateLimit.Add(1)
	case admRejectPlatformConcurrency:
		c.platformConcurrency.Add(1)
	case admRejectQueueFull:
		c.queueFull.Add(1)
	case admRejectQueueTimeout:
		c.queueTimeout.Add(1)
	case admRejectClientTableFull:
		c.clientTableFull.Add(1)
	case admRejectCoalesceGlobalLimit:
		c.coalesceGlobalLimit.Add(1)
	case admRejectCoalesceWaitersFull:
		c.coalesceWaitersFull.Add(1)
	case admRejectFinalizeBodyGate:
		c.finalizeBodyGate.Add(1)
	case admRejectAuthKeyLimit:
		c.authKeyLimit.Add(1)
	case admRejectAuthFailureThrottle:
		c.authFailureThrottle.Add(1)
	}
}

func (c *admRejectCounters) snapshot() AdmissionRejectionsSnapshot {
	if c == nil {
		return AdmissionRejectionsSnapshot{}
	}
	return AdmissionRejectionsSnapshot{
		ClientRateLimit:     c.clientRateLimit.Load(),
		ClientConcurrency:   c.clientConcurrency.Load(),
		GlobalRateLimit:     c.globalRateLimit.Load(),
		PlatformRateLimit:   c.platformRateLimit.Load(),
		PlatformConcurrency: c.platformConcurrency.Load(),
		QueueFull:           c.queueFull.Load(),
		QueueTimeout:        c.queueTimeout.Load(),
		ClientTableFull:     c.clientTableFull.Load(),
		CoalesceGlobalLimit: c.coalesceGlobalLimit.Load(),
		CoalesceWaitersFull: c.coalesceWaitersFull.Load(),
		FinalizeBodyGate:    c.finalizeBodyGate.Load(),
		AuthKeyLimit:        c.authKeyLimit.Load(),
		AuthFailureThrottle: c.authFailureThrottle.Load(),
	}
}

type poolQueueCounters struct {
	granted   atomic.Uint64
	timeout   atomic.Uint64
	full      atomic.Uint64
	canceled  atomic.Uint64
	waitNsSum atomic.Uint64
	waitNsMax atomic.Uint64
}

func (q *poolQueueCounters) recordWait(d time.Duration, out admQueueOutcome) {
	if d < 0 {
		d = 0
	}
	switch out {
	case admQueueGranted:
		q.granted.Add(1)
	case admQueueTimeout:
		q.timeout.Add(1)
	case admQueueCanceled:
		q.canceled.Add(1)
	}
	ns := uint64(d.Nanoseconds())
	q.waitNsSum.Add(ns)
	for {
		cur := q.waitNsMax.Load()
		if ns <= cur || q.waitNsMax.CompareAndSwap(cur, ns) {
			break
		}
	}
}

func (q *poolQueueCounters) snapshot(active, queued, concLimit, queueLimit int) AdmissionPoolSnapshot {
	granted := q.granted.Load()
	timeout := q.timeout.Load()
	canceled := q.canceled.Load()
	return AdmissionPoolSnapshot{
		Active:           active,
		Queued:           queued,
		ConcurrencyLimit: concLimit,
		QueueLimit:       queueLimit,
		Waited:           granted + timeout + canceled,
		Granted:          granted,
		Timeout:          timeout,
		Full:             q.full.Load(),
		Canceled:         canceled,
		WaitMSTotal:      q.waitNsSum.Load() / 1_000_000,
		WaitMSMax:        q.waitNsMax.Load() / 1_000_000,
	}
}

// Only the short accounting transaction is serialized. No lock is held
// during parsing, upstream reads, queue waits, or writes to the client.
type pool struct {
	mu                                               sync.Mutex
	clientBurst, clientRate, globalBurst, globalRate float64
	baseClientSlots, clientSlots, globalSlots        int
	maxClients, active                               int
	queueWait                                        time.Duration
	queueSize                                        int
	perPlatformLimit                                 int
	perPlatformQueueLimit                            int
	queueOnPlatformLimit                             bool
	platformActive                                   map[string]int
	platformQueued                                   map[string]int
	platformBudget                                   *fastPlatformBudget
	fairRate                                         *poolFairRate
	global                                           bucket
	clients                                          map[netip.Addr]*clientState
	idle                                             list.List
	waiters                                          list.List
	queueStats                                       poolQueueCounters
}

func newConfiguredPool(c PoolConfig, maxClients int) *pool {
	p := newPool(c.ClientBurst, c.ClientRPS, c.GlobalBurst, c.GlobalRPS,
		c.ClientConcurrency, c.GlobalConcurrency, maxClients)
	p.queueWait = c.QueueWait
	p.queueSize = c.QueueSize
	return p
}

func newConfiguredPoolWithPerPlatform(c PoolConfig, maxClients, perPlatformLimit int) *pool {
	b := newFastPlatformBudget(perPlatformLimit)
	p := newConfiguredPoolWithBudget(c, maxClients, b, nil)
	b.registerPeer(p)
	return p
}

func newConfiguredPoolWithBudget(c PoolConfig, maxClients int, budget *fastPlatformBudget, fairRate *poolFairRate) *pool {
	p := newConfiguredPool(c, maxClients)
	if budget != nil {
		p.perPlatformLimit = budget.currentConcurrencyLimit()
		p.platformActive = make(map[string]int)
		p.platformBudget = budget
	}
	p.fairRate = fairRate
	return p
}

func newPool(clientBurst, clientRate, globalBurst, globalRate float64, clientSlots, globalSlots, maxClients int) *pool {
	return &pool{
		clientBurst:     clientBurst,
		clientRate:      clientRate,
		globalBurst:     globalBurst,
		globalRate:      globalRate,
		baseClientSlots: clientSlots,
		clientSlots:     clientSlots,
		globalSlots:     globalSlots,
		maxClients:      maxClients,
		clients:         make(map[netip.Addr]*clientState),
	}
}

func (p *pool) currentQueueWait() time.Duration {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	d := p.queueWait
	p.mu.Unlock()
	return d
}

func (p *pool) currentPerPlatformLimit() int {
	if p == nil {
		return 0
	}
	if p.platformBudget != nil {
		return p.platformBudget.currentConcurrencyLimit()
	}
	p.mu.Lock()
	limit := p.perPlatformLimit
	p.mu.Unlock()
	return limit
}

func (p *pool) currentClientSlots() int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	slots := p.clientSlots
	p.mu.Unlock()
	return slots
}

func (p *pool) clientActive(ip netip.Addr) int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	var active int
	if c := p.clients[ip]; c != nil {
		active = c.active
	}
	p.mu.Unlock()
	return active
}

func (p *pool) wakeWaiters() {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.wakeEligibleWaitersLocked()
	p.mu.Unlock()
}

// updateLimits modifies concurrency and queue bounds in-place under p.mu so all
// active leases and queued FIFO waiters remain intact across SIGHUP reloads.
// When globalSlots increases, eligible queued waiters are woken immediately.
func (p *pool) updateLimits(globalSlots, queueSize int, queueWait time.Duration) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if globalSlots >= 1 {
		p.globalSlots = globalSlots
		effClient := p.baseClientSlots
		if effClient < 1 {
			effClient = 1
		}
		if effClient > globalSlots {
			effClient = globalSlots
		}
		p.clientSlots = effClient
	}
	if queueSize >= 0 {
		p.queueSize = queueSize
		if p.queueOnPlatformLimit {
			p.perPlatformQueueLimit = slowPerPlatformQueueLimit(queueSize)
		}
	}
	if queueWait >= 0 {
		p.queueWait = queueWait
	}
	p.wakeEligibleWaitersLocked()
}

// updatePerPlatformLimit updates the fast-pool per-platform bulkhead cap in-place
// and immediately wakes any eligible queued waiters if capacity opened up.
func (p *pool) updatePerPlatformLimit(limit int) {
	if p == nil {
		return
	}
	if p.platformBudget != nil {
		p.platformBudget.updateConcurrencyLimit(limit)
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if limit >= 0 {
		p.perPlatformLimit = limit
		if limit > 0 && p.platformActive == nil {
			p.platformActive = make(map[string]int)
		}
	}
	p.wakeEligibleWaitersLocked()
}

func (p *pool) platformAtConcurrencyLimitLocked(platform string) bool {
	if platform == "" {
		return false
	}
	if p.platformBudget != nil {
		return p.platformBudget.isAtConcurrencyLimit(platform)
	}
	return p.perPlatformLimit > 0 && p.platformActive[platform] >= p.perPlatformLimit
}

func (p *pool) tryAcquirePlatformLocked(platform string) bool {
	if platform == "" {
		return true
	}
	if p.platformBudget != nil {
		if !p.platformBudget.tryAcquireConcurrency(platform) {
			return false
		}
		if p.platformActive != nil {
			p.platformActive[platform]++
		}
		return true
	}
	if p.perPlatformLimit > 0 && p.platformActive[platform] >= p.perPlatformLimit {
		return false
	}
	if p.platformActive != nil {
		p.platformActive[platform]++
	}
	return true
}

func (p *pool) hasEligibleWaiterLocked(platform string) bool {
	for e := p.waiters.Front(); e != nil; e = e.Next() {
		w := e.Value.(*poolWaiter)
		if p.platformAtConcurrencyLimitLocked(w.platform) {
			continue
		}
		if w.platform == platform {
			return true
		}
	}
	return false
}

func (p *pool) decPlatformQueuedLocked(platform string) {
	if platform == "" || p.platformQueued == nil {
		return
	}
	if cur := p.platformQueued[platform]; cur > 1 {
		p.platformQueued[platform] = cur - 1
	} else {
		delete(p.platformQueued, platform)
	}
}

func (p *pool) wakeEligibleWaitersLocked() {
	if p.queueOnPlatformLimit && p.platformActive != nil {
		// Max-min concurrency-fair wakeup: among eligible queued waiters, wake
		// the earliest waiter whose platform currently holds the fewest active
		// slots (FIFO tie-break). Prevents 2+ flooding platforms from starving
		// a healthy sibling sitting behind them in the queue.
		for p.active < p.globalSlots && p.waiters.Len() > 0 {
			var bestElem *list.Element
			var bestWaiter *poolWaiter
			bestActive := math.MaxInt
			for e := p.waiters.Front(); e != nil; e = e.Next() {
				w := e.Value.(*poolWaiter)
				if p.platformAtConcurrencyLimitLocked(w.platform) {
					continue
				}
				act := p.platformActive[w.platform]
				if bestElem == nil || act < bestActive {
					bestElem = e
					bestWaiter = w
					bestActive = act
					if act == 0 {
						break
					}
				}
			}
			if bestElem == nil || !p.tryAcquirePlatformLocked(bestWaiter.platform) {
				break
			}
			p.waiters.Remove(bestElem)
			bestWaiter.elem = nil
			p.decPlatformQueuedLocked(bestWaiter.platform)
			p.active++
			bestWaiter.granted <- struct{}{}
		}
		return
	}
	for e := p.waiters.Front(); e != nil && p.active < p.globalSlots; {
		next := e.Next()
		w := e.Value.(*poolWaiter)
		if !p.tryAcquirePlatformLocked(w.platform) {
			e = next
			continue
		}
		p.waiters.Remove(e)
		w.elem = nil
		p.decPlatformQueuedLocked(w.platform)
		p.active++
		w.granted <- struct{}{}
		e = next
	}
}

func (p *pool) acquire(ip netip.Addr, now time.Time) (release func(), retrySeconds int) {
	release, retry, _ := p.acquireContext(context.Background(), ip, now)
	return release, retry
}

func (p *pool) acquireContext(ctx context.Context, ip netip.Addr, now time.Time) (release func(), retrySeconds int, canceled bool) {
	return p.acquireContextForPlatform(ctx, ip, now, "")
}

func (p *pool) acquireContextForPlatform(ctx context.Context, ip netip.Addr, now time.Time, platform string) (release func(), retrySeconds int, canceled bool) {
	release, retrySeconds, canceled, _ = p.acquireContextForPlatformDetailed(ctx, ip, now, platform)
	return release, retrySeconds, canceled
}

func (p *pool) acquireContextForPlatformDetailed(ctx context.Context, ip netip.Addr, now time.Time, platform string) (release func(), retrySeconds int, canceled bool, reason admRejectReason) {
	if ctx.Err() != nil {
		return nil, 0, true, admRejectNone
	}
	p.mu.Lock()
	// Concurrent arrivals can obtain the lock in a different order than
	// their timestamps; never credit the same interval twice.
	if now.Before(p.global.at) {
		now = p.global.at
	}
	c := p.clients[ip]
	if c == nil && len(p.clients) >= p.maxClients {
		needEvict := len(p.clients) - p.maxClients + 1
		if p.idle.Len() < needEvict {
			p.mu.Unlock()
			return nil, 60, false, admRejectClientTableFull
		}
	}
	plat := ""
	if (p.platformActive != nil || p.platformBudget != nil || p.fairRate != nil) && platform != "" {
		plat = platform
	}

	local := p.clientBurst
	if c != nil {
		local = c.available(now, p.clientBurst, p.clientRate)
	}
	global := p.global.available(now, p.globalBurst, p.globalRate)
	if local < 1 || global < 1 {
		if local >= 1 && plat != "" && p.fairRate != nil {
			p.fairRate.observeLocked(plat, now)
		}
		if c != nil && c.idleElem != nil {
			p.idle.MoveToBack(c.idleElem)
		}
		rejReason := admRejectGlobalRateLimit
		if local < 1 {
			rejReason = admRejectClientRateLimit
		}
		p.mu.Unlock()
		return nil, int(math.Ceil(max(1, (1-local)/p.clientRate, (1-global)/p.globalRate))), false, rejReason
	}
	if c != nil && c.active >= p.clientSlots {
		p.mu.Unlock()
		return nil, 1, false, admRejectClientConcurrency
	}

	atPlatformLimit := p.platformAtConcurrencyLimitLocked(plat)
	if atPlatformLimit && !p.queueOnPlatformLimit {
		if c != nil && c.idleElem != nil {
			p.idle.MoveToBack(c.idleElem)
		}
		p.mu.Unlock()
		return nil, 1, false, admRejectPlatformConcurrency
	}

	immediate := !atPlatformLimit && p.active < p.globalSlots && !p.hasEligibleWaiterLocked(plat)
	atPlatformQueueLimit := plat != "" && p.perPlatformQueueLimit > 0 && p.platformQueued != nil && p.platformQueued[plat] >= p.perPlatformQueueLimit
	canQueue := p.queueWait > 0 && p.queueSize > 0 && p.waiters.Len() < p.queueSize && !atPlatformQueueLimit
	if !immediate && !canQueue {
		if c != nil && c.idleElem != nil {
			p.idle.MoveToBack(c.idleElem)
		}
		p.queueStats.full.Add(1)
		p.mu.Unlock()
		return nil, 1, false, admRejectQueueFull
	}

	var rateCommit fairRateCommit
	if plat != "" && p.fairRate != nil {
		var platRetry int
		var ok bool
		rateCommit, platRetry, ok = p.fairRate.prepareConsumeLocked(plat, now, global, p.globalBurst, p.globalRate)
		if !ok {
			if c != nil && c.idleElem != nil {
				p.idle.MoveToBack(c.idleElem)
			}
			p.mu.Unlock()
			return nil, platRetry, false, admRejectPlatformRateLimit
		}
	}

	// Atomically claim the cross-pool shared platform bulkhead slot BEFORE
	// committing any rate token deductions or client table mutations so two
	// pools (publicPool and resolvePool) can never race past maxConcurrency.
	if immediate {
		if !p.tryAcquirePlatformLocked(plat) {
			if c != nil && c.idleElem != nil {
				p.idle.MoveToBack(c.idleElem)
			}
			p.mu.Unlock()
			return nil, 1, false, admRejectPlatformConcurrency
		}
	}

	if plat != "" && p.fairRate != nil {
		p.fairRate.commitConsumeLocked(rateCommit)
	}

	if c == nil {
		for len(p.clients) >= p.maxClients {
			front := p.idle.Front()
			victim := p.idle.Remove(front).(*clientState)
			victim.idleElem = nil
			delete(p.clients, victim.ip)
		}
		c = &clientState{ip: ip}
		p.clients[ip] = c
	}
	if c.idleElem != nil {
		p.idle.Remove(c.idleElem)
		c.idleElem = nil
	}
	c.bucket = bucket{tokens: local - 1, at: now}
	p.global = bucket{tokens: global - 1, at: now}
	c.active++

	if immediate {
		p.active++
		p.mu.Unlock()
		return p.makeRelease(c, plat), 0, false, admRejectNone
	}

	w := &poolWaiter{platform: plat, granted: make(chan struct{}, 1)}
	w.elem = p.waiters.PushBack(w)
	if plat != "" && p.platformQueued != nil {
		p.platformQueued[plat]++
	}
	waitDur := p.queueWait
	p.mu.Unlock()

	waitStart := time.Now()
	timer := time.NewTimer(waitDur)
	defer timer.Stop()

	select {
	case <-w.granted:
		elapsed := time.Since(waitStart)
		if ctx.Err() != nil {
			p.releaseSlot(c, plat)
			p.queueStats.recordWait(elapsed, admQueueCanceled)
			return nil, 0, true, admRejectNone
		}
		p.queueStats.recordWait(elapsed, admQueueGranted)
		return p.makeRelease(c, plat), 0, false, admRejectNone

	case <-ctx.Done():
		elapsed := time.Since(waitStart)
		p.mu.Lock()
		if w.elem != nil {
			p.waiters.Remove(w.elem)
			w.elem = nil
			p.decPlatformQueuedLocked(plat)
			c.active--
			if c.active == 0 && p.clients[c.ip] == c {
				c.idleElem = p.idle.PushBack(c)
			}
			p.mu.Unlock()
			p.queueStats.recordWait(elapsed, admQueueCanceled)
			return nil, 0, true, admRejectNone
		}
		p.mu.Unlock()
		<-w.granted
		p.releaseSlot(c, plat)
		p.queueStats.recordWait(time.Since(waitStart), admQueueCanceled)
		return nil, 0, true, admRejectNone

	case <-timer.C:
		elapsed := time.Since(waitStart)
		p.mu.Lock()
		if w.elem != nil {
			p.waiters.Remove(w.elem)
			w.elem = nil
			p.decPlatformQueuedLocked(plat)
			c.active--
			if c.active == 0 && p.clients[c.ip] == c {
				c.idleElem = p.idle.PushBack(c)
			}
			p.mu.Unlock()
			p.queueStats.recordWait(elapsed, admQueueTimeout)
			return nil, 1, false, admRejectQueueTimeout
		}
		p.mu.Unlock()
		<-w.granted
		elapsed = time.Since(waitStart)
		if ctx.Err() != nil {
			p.releaseSlot(c, plat)
			p.queueStats.recordWait(elapsed, admQueueCanceled)
			return nil, 0, true, admRejectNone
		}
		p.queueStats.recordWait(elapsed, admQueueGranted)
		return p.makeRelease(c, plat), 0, false, admRejectNone
	}
}

func (p *pool) makeRelease(c *clientState, platform string) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			p.releaseSlot(c, platform)
		})
	}
}

func (p *pool) releaseSlot(c *clientState, platform string) {
	var peers []*pool
	p.mu.Lock()
	c.active--
	if c.active == 0 && p.clients[c.ip] == c {
		c.idleElem = p.idle.PushBack(c)
	}
	if platform != "" && p.platformActive != nil {
		if cur := p.platformActive[platform]; cur > 1 {
			p.platformActive[platform] = cur - 1
		} else {
			delete(p.platformActive, platform)
		}
	}
	if platform != "" && p.platformBudget != nil {
		peers = p.platformBudget.releaseConcurrency(platform)
	}
	p.active--
	p.wakeEligibleWaitersLocked()
	p.mu.Unlock()
	for _, peer := range peers {
		if peer != nil && peer != p {
			peer.wakeWaiters()
		}
	}
}

// peekClientRetry checks whether ip is already out of per-IP tokens or
// concurrent slots without deducting tokens, letting pre-admission gates
// fast-reject throttled clients before allocating body-read leases.
func (p *pool) peekClientRetry(ip netip.Addr, now time.Time) int {
	retry, _ := p.peekClientRetryDetailed(ip, now)
	return retry
}

func (p *pool) peekClientRetryDetailed(ip netip.Addr, now time.Time) (int, admRejectReason) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if now.Before(p.global.at) {
		now = p.global.at
	}
	c := p.clients[ip]
	if c == nil {
		if len(p.clients) >= p.maxClients && p.idle.Front() == nil {
			return 60, admRejectClientTableFull
		}
		return 0, admRejectNone
	}
	if now.Before(c.bucket.at) {
		now = c.bucket.at
	}
	if local := c.available(now, p.clientBurst, p.clientRate); local < 1 {
		return int(math.Ceil(max(1, (1-local)/p.clientRate))), admRejectClientRateLimit
	}
	if c.active >= p.clientSlots {
		return 1, admRejectClientConcurrency
	}
	return 0, admRejectNone
}

// chargeClient deducts one token from the visitor's per-IP abuse budget without
// consuming global service tokens or concurrency leases. Failed authentication
// attempts therefore throttle the caller IP without starving other visitors.
func (p *pool) chargeClient(ip netip.Addr, now time.Time) (retrySeconds int) {
	retry, _ := p.chargeClientDetailed(ip, now)
	return retry
}

func (p *pool) chargeClientDetailed(ip netip.Addr, now time.Time) (retrySeconds int, reason admRejectReason) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if now.Before(p.global.at) {
		now = p.global.at
	}
	c := p.clients[ip]
	if c != nil && now.Before(c.bucket.at) {
		now = c.bucket.at
	}
	if c == nil && len(p.clients) >= p.maxClients && p.idle.Front() == nil {
		return 60, admRejectClientTableFull
	}
	local := p.clientBurst
	if c != nil {
		local = c.available(now, p.clientBurst, p.clientRate)
	}
	if local < 1 {
		if c != nil && c.idleElem != nil {
			p.idle.MoveToBack(c.idleElem)
		}
		return int(math.Ceil(max(1, (1-local)/p.clientRate))), admRejectClientRateLimit
	}
	if c == nil {
		for len(p.clients) >= p.maxClients {
			front := p.idle.Front()
			if front == nil {
				return 60, admRejectClientTableFull
			}
			victim := p.idle.Remove(front).(*clientState)
			victim.idleElem = nil
			delete(p.clients, victim.ip)
		}
		c = &clientState{ip: ip}
		p.clients[ip] = c
		c.idleElem = p.idle.PushBack(c)
	} else if c.idleElem != nil {
		p.idle.MoveToBack(c.idleElem)
	}
	c.bucket = bucket{tokens: local - 1, at: now}
	return 0, admRejectNone
}

// refundClient restores one previously deducted per-IP rate token (capped at
// clientBurst) when a coalesce join falls through to the target parse pool or
// races on a cross-pool concurrency guard.
func (p *pool) refundClient(ip netip.Addr, now time.Time) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	c := p.clients[ip]
	if c == nil {
		return
	}
	if now.Before(c.bucket.at) {
		now = c.bucket.at
	}
	local := c.available(now, p.clientBurst, p.clientRate)
	c.bucket = bucket{tokens: min(p.clientBurst, local+1), at: now}
}

func (p *pool) statsSnapshot() AdmissionPoolSnapshot {
	if p == nil {
		return AdmissionPoolSnapshot{}
	}
	p.mu.Lock()
	active := p.active
	queued := p.waiters.Len()
	concLimit := p.globalSlots
	queueLimit := p.queueSize
	p.mu.Unlock()
	return p.queueStats.snapshot(active, queued, concLimit, queueLimit)
}

func (a *admission) statsSnapshot() AdmissionStatsSnapshot {
	if a == nil {
		return AdmissionStatsSnapshot{}
	}
	return AdmissionStatsSnapshot{
		Fast:        a.public.statsSnapshot(),
		Resolve:     a.resolve.statsSnapshot(),
		Coalesce:    a.coalesce.statsSnapshot(),
		Slow:        a.slow.statsSnapshot(),
		GenericSlow: a.genericSlow.statsSnapshot(),
		Owner:       a.keys.Load().ownerStatsSnapshot(a.owner),
		Rejections:  a.rejections.snapshot(),
	}
}

func (a *admission) compartmentAdmissionSnapshots() (youtube, social, generic, youtubeEJS AdmissionPoolSnapshot) {
	if a == nil {
		return AdmissionPoolSnapshot{}, AdmissionPoolSnapshot{}, AdmissionPoolSnapshot{}, AdmissionPoolSnapshot{}
	}
	return a.youtubeSlow.statsSnapshot(), a.slow.statsSnapshot(), a.genericSlow.statsSnapshot(), a.youtubeEJS.statsSnapshot()
}

func (a *admission) apiKeysStatsSnapshot() []APIKeyStatsSnapshot {
	if a == nil {
		return make([]APIKeyStatsSnapshot, 0)
	}
	return a.keys.Load().snapshots()
}

func rejectUnauthorized(w http.ResponseWriter, r *http.Request, kind route) {
	rejectUnauthorizedWithMessage(w, r, kind, "认证凭据无效")
}

func rejectUnauthorizedWithMessage(w http.ResponseWriter, r *http.Request, kind route, message string) {
	w.Header().Set("WWW-Authenticate", `Bearer realm="dokitool"`)
	payload := unified.Object{"code": http.StatusUnauthorized, "msg": message, "data": nil}
	if kind == parser || kind == catalogRoute || kind == youtubeHelper || kind == tiktokHelper || kind == statsRoute || kind == patrolRoute || kind == feedbackSubmitRoute || kind == feedbackMonitorRoute {
		payload = contractErrorForStatus(http.StatusUnauthorized, message)
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	send(w, http.StatusUnauthorized, payload)
}

func rejectForbiddenWithMessage(w http.ResponseWriter, r *http.Request, kind route, message string) {
	payload := unified.Object{"code": http.StatusForbidden, "msg": message, "data": nil}
	if kind == parser || kind == catalogRoute || kind == youtubeHelper || kind == tiktokHelper || kind == statsRoute || kind == patrolRoute || kind == feedbackSubmitRoute || kind == feedbackMonitorRoute {
		payload = contractErrorWithCode(OutcomeForbidden, message, false)
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusForbidden)
		return
	}
	send(w, http.StatusForbidden, payload)
}

func rejectAdmission(w http.ResponseWriter, r *http.Request, kind route, status, retry int) {
	label := "解析"
	if kind == feedbackSubmitRoute {
		label = "反馈"
	}
	code, message := "RATE_LIMITED", label+"请求过于频繁，请稍后重试"
	if status == http.StatusServiceUnavailable {
		code, message = "SERVICE_NOT_CONFIGURED", label+"服务暂时不可用，请稍后重试"
	}
	if status == http.StatusTooManyRequests && retry > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(retry))
	}
	payload := unified.Object{"code": status, "msg": message, "data": nil}
	if kind == parser || kind == catalogRoute || kind == youtubeHelper || kind == tiktokHelper || kind == statsRoute || kind == patrolRoute || kind == feedbackSubmitRoute || kind == feedbackMonitorRoute {
		payload = contractErrorWithCode(code, message, status == http.StatusTooManyRequests)
		if status == http.StatusTooManyRequests {
			unified.Map(payload["error"])["retry_after_seconds"] = retry
		}
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(status)
		return
	}
	send(w, status, payload)
}
