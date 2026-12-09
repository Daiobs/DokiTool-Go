package api

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/shresolver"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

const (
	// DefaultStatsLogInterval is the periodic single-line aggregate telemetry log interval in dokitool serve.
	DefaultStatsLogInterval = 5 * time.Minute

	// ChannelAnonymous identifies public visitor requests without DOKITOOL_OWNER_TOKEN.
	ChannelAnonymous = "anonymous"
	// ChannelOwner identifies requests authenticated via DOKITOOL_OWNER_TOKEN.
	ChannelOwner = "owner"

	// TrafficSourceOrganic classifies normal visitor / API client traffic (default).
	TrafficSourceOrganic = "organic"
	// TrafficSourcePatrol classifies automated capability patrol probes (User-Agent: DokiTool-Patrol/...).
	TrafficSourcePatrol = "patrol"
	// TrafficSourceSmoke classifies automated prod-smoke / browser-smoke probes.
	TrafficSourceSmoke = "smoke"

	// PlatformUnknown is the bounded fallback platform label for missing, malformed, or unsupported URLs.
	PlatformUnknown = "unknown"

	// PlatformYTDLPOther is the bounded spill bucket for valid dynamic platform keys beyond MaxDynamicPlatforms.
	PlatformYTDLPOther = "ytdlp_other"

	// PlatformYTDLPUnmatched is the dedicated bounded telemetry bucket for Tier-2 generic parse
	// failures where no named yt-dlp extractor matched (decoupled from pre-routing "unknown").
	PlatformYTDLPUnmatched = "ytdlp_unmatched"

	// MaxDynamicPlatforms caps the number of distinct non-core dynamic platform keys retained in telemetry.
	MaxDynamicPlatforms = 64

	// DailyStatsWindowDays is the fixed number of Asia/Shanghai calendar days retained in daily stats.
	DailyStatsWindowDays = 30

	// HourlyStatsWindowHours is the fixed number of Asia/Shanghai clock hours retained in hourly stats.
	HourlyStatsWindowHours = 24

	// OutcomeUnauthorized records HTTP 401 bearer authentication rejections in telemetry.
	OutcomeUnauthorized = "UNAUTHORIZED"

	// OutcomeForbidden records HTTP 403 authorization/scope rejections in telemetry.
	OutcomeForbidden = "FORBIDDEN"

	maxSummaryLogOutcomes = 16
)

const (
	chAnonIdx  = 0
	chOwnerIdx = 1
	numCh      = 2

	roleAnonIdx   = 0
	roleOwnerIdx  = 1
	roleAgentIdx  = 2
	roleFriendIdx = 3
	numRoles      = 4

	srcOrganicIdx = 0
	srcPatrolIdx  = 1
	srcSmokeIdx   = 2
	numTrafficSrc = 3

	numCorePlatforms   = 18
	platformUnknownIdx = 18
	numPlatforms       = 19

	outcomeOKIdx                  = 0
	outcomeContentUnavailableIdx  = 4
	outcomeUpstreamUnavailableIdx = 6
	outcomeUpstreamBlockedIdx     = 8
	outcomeRateLimitedIdx         = 9
	outcomeInternalErrIdx         = 11
	numOutcomeCodes               = 16

	shanghaiOffsetSeconds int64 = 8 * 3600
)

type failureAttributionKind uint8

const (
	failureAttrAuto failureAttributionKind = iota
	failureAttrAdmission429
	failureAttrCircuitOpen
	failureAttrPlatformDisabled
	failureAttrNegativeCacheHit
	failureAttrContentBoundary
	failureAttrSecurityRejected
)

type trafficSourceOutcomeAtomics struct {
	total       atomic.Uint64
	ok          atomic.Uint64
	failed      atomic.Uint64
	rateLimited atomic.Uint64
}

func (a *trafficSourceOutcomeAtomics) snapshot() TrafficSourceOutcomeCounts {
	return TrafficSourceOutcomeCounts{
		Total:       a.total.Load(),
		OK:          a.ok.Load(),
		Failed:      a.failed.Load(),
		RateLimited: a.rateLimited.Load(),
	}
}

type failureAttributionAtomics struct {
	admission429        atomic.Uint64
	upstream429         atomic.Uint64
	circuitOpen         atomic.Uint64
	platformDisabled    atomic.Uint64
	serviceUnconfigured atomic.Uint64
	contentBoundary     atomic.Uint64
	negativeCacheHit    atomic.Uint64
	securityRejected    atomic.Uint64
	client4xx           atomic.Uint64
	upstreamFailure     atomic.Uint64
}

func (a *failureAttributionAtomics) snapshot() RequestFailureAttribution {
	return RequestFailureAttribution{
		Admission429:        a.admission429.Load(),
		Upstream429:         a.upstream429.Load(),
		CircuitOpen:         a.circuitOpen.Load(),
		PlatformDisabled:    a.platformDisabled.Load(),
		ServiceUnconfigured: a.serviceUnconfigured.Load(),
		ContentBoundary:     a.contentBoundary.Load(),
		NegativeCacheHit:    a.negativeCacheHit.Load(),
		SecurityRejected:    a.securityRejected.Load(),
		Client4xx:           a.client4xx.Load(),
		UpstreamFailure:     a.upstreamFailure.Load(),
	}
}

func roleIdx(role, channel string) int {
	switch role {
	case RoleOwner:
		return roleOwnerIdx
	case RoleAgent:
		return roleAgentIdx
	case RoleFriend:
		return roleFriendIdx
	default:
		if channel == ChannelOwner {
			return roleOwnerIdx
		}
		return roleAnonIdx
	}
}

var knownPlatforms = [numPlatforms]string{
	"douyin",
	"bilibili",
	"weibo",
	"toutiao",
	"kuaishou",
	"pipixia",
	"pipigx",
	"zuiyou",
	"xiaohongshu",
	"pinterest",
	"tiktok",
	"jimeng",
	"doubao",
	"x",
	"youtube",
	"instagram",
	"facebook",
	"tumblr",
	PlatformUnknown,
}

var knownOutcomeCodes = [numOutcomeCodes]string{
	"OK",
	"INVALID_INPUT",
	"UNSUPPORTED_PLATFORM",
	"NO_MEDIA",
	"CONTENT_UNAVAILABLE",
	"UPSTREAM_INVALID_RESPONSE",
	"UPSTREAM_UNAVAILABLE",
	"UPSTREAM_TIMEOUT",
	"UPSTREAM_BLOCKED",
	"RATE_LIMITED",
	"SERVICE_NOT_CONFIGURED",
	"INTERNAL_ERROR",
	OutcomeUnauthorized,
	OutcomeForbidden,
	"METHOD_NOT_ALLOWED",
	"SCHEMA_VERSION_MISMATCH",
}

// KnownPlatforms returns a copy of the closed 19-element platform vocabulary (18 core platforms + "unknown").
func KnownPlatforms() []string {
	out := make([]string, len(knownPlatforms))
	copy(out, knownPlatforms[:])
	return out
}

// KnownOutcomeCodes returns a copy of the closed outcome code vocabulary.
func KnownOutcomeCodes() []string {
	out := make([]string, len(knownOutcomeCodes))
	copy(out, knownOutcomeCodes[:])
	return out
}

func corePlatformIndex(raw string) int {
	switch raw {
	case "douyin":
		return 0
	case "bilibili":
		return 1
	case "weibo":
		return 2
	case "toutiao":
		return 3
	case "kuaishou":
		return 4
	case "pipixia":
		return 5
	case "pipigx":
		return 6
	case "zuiyou":
		return 7
	case "xiaohongshu":
		return 8
	case "pinterest":
		return 9
	case "tiktok":
		return 10
	case "jimeng":
		return 11
	case "doubao":
		return 12
	case "x":
		return 13
	case "youtube":
		return 14
	case "instagram":
		return 15
	case "facebook":
		return 16
	case "tumblr":
		return 17
	default:
		return -1
	}
}

func platformIndex(raw string) int {
	if idx := corePlatformIndex(raw); idx >= 0 {
		return idx
	}
	return platformUnknownIdx
}

// IsValidDynamicPlatformKey reports whether raw is a valid bounded dynamic platform identifier
// matching ^[a-z0-9][a-z0-9_:-]{0,31}$ and excluding reserved meta tokens ("", "all", "unknown").
func IsValidDynamicPlatformKey(raw string) bool {
	if len(raw) == 0 || len(raw) > 32 {
		return false
	}
	if raw == "all" || raw == PlatformUnknown {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		isLower := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		if i == 0 {
			if !isLower && !isDigit {
				return false
			}
			continue
		}
		if !isLower && !isDigit && c != '_' && c != ':' && c != '-' {
			return false
		}
	}
	return true
}

// NormalizePlatform maps any platform string onto the closed 15-element set.
func NormalizePlatform(raw string) string {
	return knownPlatforms[platformIndex(raw)]
}

func outcomeCodeIndex(raw string) int {
	switch raw {
	case "OK":
		return 0
	case "INVALID_INPUT":
		return 1
	case "UNSUPPORTED_PLATFORM":
		return 2
	case "NO_MEDIA":
		return 3
	case "CONTENT_UNAVAILABLE":
		return 4
	case "UPSTREAM_INVALID_RESPONSE":
		return 5
	case "UPSTREAM_UNAVAILABLE":
		return 6
	case "UPSTREAM_TIMEOUT":
		return 7
	case "UPSTREAM_BLOCKED":
		return 8
	case "RATE_LIMITED":
		return 9
	case "SERVICE_NOT_CONFIGURED":
		return 10
	case "INTERNAL_ERROR":
		return 11
	case OutcomeUnauthorized:
		return 12
	case OutcomeForbidden:
		return 13
	case "METHOD_NOT_ALLOWED":
		return 14
	case "SCHEMA_VERSION_MISMATCH":
		return 15
	default:
		return 11 // INTERNAL_ERROR
	}
}

// NormalizeOutcomeCode maps any outcome code string onto the closed outcome code vocabulary.
func NormalizeOutcomeCode(raw string) string {
	return knownOutcomeCodes[outcomeCodeIndex(raw)]
}

func channelIdx(raw string) int {
	if raw == ChannelOwner {
		return chOwnerIdx
	}
	return chAnonIdx
}

// NormalizeChannel maps any channel string onto "anonymous" or "owner".
func NormalizeChannel(raw string) string {
	if raw == ChannelOwner {
		return ChannelOwner
	}
	return ChannelAnonymous
}

// ChannelFromContext returns "owner" when ctx was authenticated via DOKITOOL_OWNER_TOKEN, else "anonymous".
func ChannelFromContext(ctx context.Context) string {
	if IsOwnerRequest(ctx) {
		return ChannelOwner
	}
	return ChannelAnonymous
}

type parseWallStartKey struct{}

func withParseWallStart(ctx context.Context, start time.Time) context.Context {
	return context.WithValue(ctx, parseWallStartKey{}, start)
}

func parseWallStartFromContext(ctx context.Context, fallback func() time.Time) time.Time {
	if ctx != nil {
		if t, ok := ctx.Value(parseWallStartKey{}).(time.Time); ok && !t.IsZero() {
			return t
		}
	}
	if fallback != nil {
		return fallback()
	}
	return time.Now()
}

type cacheAtomicCounters struct {
	hits               atomic.Uint64
	negativeHits       atomic.Uint64
	staleHits          atomic.Uint64
	misses             atomic.Uint64
	singleflightShared atomic.Uint64
	uncacheable        atomic.Uint64
}

func (c *cacheAtomicCounters) snapshot() CacheChannelCounts {
	return CacheChannelCounts{
		Hits:               c.hits.Load(),
		NegativeHits:       c.negativeHits.Load(),
		StaleHits:          c.staleHits.Load(),
		Misses:             c.misses.Load(),
		SingleflightShared: c.singleflightShared.Load(),
		Uncacheable:        c.uncacheable.Load(),
	}
}

type dynamicPlatformCounters struct {
	outcomes     [numOutcomeCodes][numCh]uint64
	admission429 [numCh]uint64
}

// Stats collects bounded-cardinality in-process aggregate telemetry across admission,
// caching/singleflight, yt-dlp concurrency slots, Shanghai resolution, and Asia/Shanghai time windows.
type Stats struct {
	startedAt time.Time
	clock     func() time.Time

	outcomes                     [numPlatforms][numOutcomeCodes][numCh]atomic.Uint64
	admission429ByPlatform       [numPlatforms][numCh]atomic.Uint64
	roles                        [numRoles]atomic.Uint64
	trafficSources               [numTrafficSrc]atomic.Uint64
	trafficSourceOutcomes        [numTrafficSrc]trafficSourceOutcomeAtomics
	failureAttr                  failureAttributionAtomics
	parseRequests                atomic.Uint64
	resolveRequests              atomic.Uint64
	bilibiliExplicitPartRequests atomic.Uint64
	bilibiliMultiPartParses      atomic.Uint64
	cacheCh                      [numCh]cacheAtomicCounters
	latency                      [numCh]apiAtomicHistogram
	coldLatency                  [numCh]apiAtomicHistogram
	hasShSrc                     atomic.Bool

	saveMu sync.Mutex

	mu                     sync.RWMutex
	cacheSrc               *parseCache
	admSrc                 *admission
	cbSrc                  *circuitBreakerManager
	ytdlpSrc               *ytengine.Engine
	ytdlpGenericSrc        YTDLPStatsSource
	ytdlpCompartmentsWired bool
	ytdlpYoutubeSrc        YTDLPStatsSource
	ytdlpSocialSrc         YTDLPStatsSource
	ytdlpGenericCompSrc    YTDLPStatsSource
	ytdlpEJSSrc            YTDLPStatsSource
	ytHelperSrc            YouTubeHelperStatsSource
	tiktokRiskSrc          TikTokRiskStatsSource
	shSrc                  shresolver.StatsProvider
	shSrcGen               uint64
	lastSyncedShanghaiHits uint64
	runtimeCfg             RuntimeConfigSnapshot
	runtimePolicy          RuntimePolicySummary

	dynamicPlatforms map[string]*dynamicPlatformCounters
	dynamicOther     dynamicPlatformCounters
	dynamicUnmatched dynamicPlatformCounters
	daily            [DailyStatsWindowDays]dailyBucket
	hourly           [HourlyStatsWindowHours]hourlyBucket
}

// NewStats constructs an in-process aggregate telemetry collector.
// When clock is nil, time.Now is used.
func NewStats(clock func() time.Time) *Stats {
	if clock == nil {
		clock = time.Now
	}
	return &Stats{
		startedAt:        clock().UTC(),
		clock:            clock,
		runtimePolicy:    defaultRuntimePolicySummary(),
		dynamicPlatforms: make(map[string]*dynamicPlatformCounters),
	}
}

func (s *Stats) now() time.Time {
	if s == nil || s.clock == nil {
		return time.Now()
	}
	return s.clock()
}

func (s *Stats) setCacheSource(c *parseCache) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.cacheSrc = c
	s.mu.Unlock()
}

func (s *Stats) setAdmissionSource(a *admission) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.admSrc = a
	s.mu.Unlock()
}

func (s *Stats) setCircuitBreakerSource(cb *circuitBreakerManager) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.cbSrc = cb
	s.mu.Unlock()
}

func sanitizeYTDLPStatsSource(src YTDLPStatsSource) YTDLPStatsSource {
	if eng, ok := src.(*ytengine.Engine); ok && eng == nil {
		return nil
	}
	return src
}

// SetYTDLPCompartmentSources binds optional per-compartment yt-dlp slot stats
// sources (youtube, social, generic) so GET /api/stats reflects both admission
// and ytengine compartment slot watermarks.
func (s *Stats) SetYTDLPCompartmentSources(youtube, social, generic YTDLPStatsSource) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.ytdlpCompartmentsWired = true
	s.ytdlpYoutubeSrc = sanitizeYTDLPStatsSource(youtube)
	s.ytdlpSocialSrc = sanitizeYTDLPStatsSource(social)
	s.ytdlpGenericCompSrc = sanitizeYTDLPStatsSource(generic)
	s.mu.Unlock()
}

func (s *Stats) syncRuntimePolicyFromAdmissionConfig(cfg AdmissionConfig) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if !s.runtimePolicy.ConfigFileActive {
		if cfg.YouTubeSlowParse.GlobalConcurrency >= 1 {
			s.runtimePolicy.YouTubeSlots = cfg.YouTubeSlowParse.GlobalConcurrency
		}
		if cfg.SlowParse.GlobalConcurrency >= 1 {
			s.runtimePolicy.SocialSlots = cfg.SlowParse.GlobalConcurrency
		}
		if cfg.GenericSlowParse.GlobalConcurrency >= 1 {
			s.runtimePolicy.GenericSlots = cfg.GenericSlowParse.GlobalConcurrency
		}
		if cfg.YouTubeEJS.GlobalConcurrency >= 1 {
			s.runtimePolicy.YouTubeEJSConcurrency = cfg.YouTubeEJS.GlobalConcurrency
		}
		if cfg.FastPerPlatformMaxConcurrency >= MinFastPerPlatformMaxConcurrency {
			s.runtimePolicy.FastPerPlatformMaxConcurrency = cfg.FastPerPlatformMaxConcurrency
		}
	}
	s.mu.Unlock()
}

func (s *Stats) applyRuntimePolicy(cfg RuntimeConfig, fromFile bool, isReload bool) {
	if s == nil {
		return
	}
	nowStr := s.now().UTC().Format(time.RFC3339)
	s.mu.Lock()
	reloadCount := s.runtimePolicy.ReloadCount
	lastReloadedAt := s.runtimePolicy.LastReloadedAt
	if isReload {
		reloadCount++
		lastReloadedAt = nowStr
	}
	s.runtimePolicy = runtimePolicySummaryFromConfig(cfg, fromFile, reloadCount, lastReloadedAt)
	s.mu.Unlock()
}

// SetYTDLPEngine binds the shared yt-dlp Engine so Snapshot and periodic summaries
// include per-channel yt-dlp slot contention counters and live gauges.
func (s *Stats) SetYTDLPEngine(engine *ytengine.Engine) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.ytdlpSrc = engine
	s.mu.Unlock()
}

// SetGenericYTDLPEngine binds the isolated Tier-2 generic yt-dlp slot stats source
// so Snapshot includes per-channel generic slot gauges and wait counters.
func (s *Stats) SetGenericYTDLPEngine(src YTDLPStatsSource) {
	if s == nil {
		return
	}
	if eng, ok := src.(*ytengine.Engine); ok && eng == nil {
		src = nil
	}
	s.mu.Lock()
	s.ytdlpGenericSrc = src
	s.mu.Unlock()
}

// SetYouTubeHelperSource binds the YouTube helper stats source so GET /api/stats
// exposes proactive refresh counts, cooldown skips, active variant, and challenge LRU telemetry.
func (s *Stats) SetYouTubeHelperSource(src YouTubeHelperStatsSource) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.ytHelperSrc = src
	s.mu.Unlock()
}

// SetYouTubeEJSSlotSource binds the EJSSandbox dynamic slot pool source so
// ytdlp_pools.youtube_ejs observes both anonymous and owner EJS occupancy.
func (s *Stats) SetYouTubeEJSSlotSource(src YTDLPStatsSource) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.ytdlpEJSSrc = src
	s.mu.Unlock()
}

// SetTikTokRiskSource binds the TikTok risk stats source so GET /api/stats and
// periodic summary logs expose redacted WAF/302 counters and transport state.
func (s *Stats) SetTikTokRiskSource(src TikTokRiskStatsSource) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.tiktokRiskSrc = src
	s.mu.Unlock()
}

// SetShanghaiSource binds the Shanghai resolver (*shresolver.PullBroker or *shresolver.Client)
// so Snapshot and periodic summaries include Shanghai hits, queue waits, and fallbacks.
func (s *Stats) SetShanghaiSource(provider shresolver.StatsProvider) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.shSrc = provider
	s.shSrcGen++
	s.lastSyncedShanghaiHits = 0
	s.mu.Unlock()
	s.hasShSrc.Store(provider != nil)
}

// SetRuntimeConfig records the strictly redacted read-only runtime switches exposed by GET /api/stats.
func (s *Stats) SetRuntimeConfig(cfg RuntimeConfigSnapshot) {
	if s == nil {
		return
	}
	cfg.Version = sanitizeVersionString(cfg.Version)
	cfg.ShanghaiMode = normalizeShanghaiMode(cfg.ShanghaiMode)
	cfg.XHSTransport = normalizeXHSTransport(cfg.XHSTransport)
	s.mu.Lock()
	s.runtimeCfg = cfg
	s.mu.Unlock()
}

type parseRequestMeta struct {
	trafficSource        string
	role                 string
	failureAttr          failureAttributionKind
	isResolve            bool
	bilibiliExplicitPart bool
	bilibiliMultiPart    bool
}

// ClassifyTrafficSource heuristically maps an unauthenticated request User-Agent
// into the closed three-value observability vocabulary ("organic", "patrol",
// "smoke"). It is NOT a trusted identity and never affects admission, caching,
// or rate limits.
func ClassifyTrafficSource(userAgent string) string {
	ua := strings.TrimSpace(userAgent)
	switch {
	case strings.HasPrefix(ua, "DokiTool-Patrol/"):
		return TrafficSourcePatrol
	case strings.HasPrefix(ua, "DokiTool-ProdSmoke/"), strings.HasPrefix(ua, "DokiTool-Stage2BrowserSmoke/"):
		return TrafficSourceSmoke
	default:
		return TrafficSourceOrganic
	}
}

func trafficSourceIdx(source string) int {
	switch source {
	case TrafficSourcePatrol:
		return srcPatrolIdx
	case TrafficSourceSmoke:
		return srcSmokeIdx
	default:
		return srcOrganicIdx
	}
}

func hasBilibiliExplicitPart(rawURL string) bool {
	if !strings.Contains(rawURL, "?") {
		return false
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.RawQuery == "" {
		return false
	}
	rawP := strings.TrimSpace(u.Query().Get("p"))
	if rawP == "" {
		return false
	}
	n, err := strconv.Atoi(rawP)
	return err == nil && n >= 1
}

func parseRequestMetaForRequest(r *http.Request, platform string) parseRequestMeta {
	if r == nil {
		return parseRequestMeta{trafficSource: TrafficSourceOrganic}
	}
	meta := parseRequestMeta{
		trafficSource: ClassifyTrafficSource(r.UserAgent()),
		role:          AuthRoleFromContext(r.Context()),
		isResolve:     r.URL != nil && r.URL.EscapedPath() == "/api/resolve",
	}
	if platform == "bilibili" && r.URL != nil && r.URL.RawQuery != "" {
		if input, scalar := queryValue(r.URL.RawQuery, "url"); scalar && input != "" {
			meta.bilibiliExplicitPart = hasBilibiliExplicitPart(InputURL(input))
		}
	}
	return meta
}

func (s *Stats) recordFailureAttribution(cIdx int, kind failureAttributionKind) {
	if cIdx == outcomeOKIdx {
		return
	}
	switch kind {
	case failureAttrAdmission429:
		s.failureAttr.admission429.Add(1)
		return
	case failureAttrPlatformDisabled:
		s.failureAttr.platformDisabled.Add(1)
		return
	case failureAttrCircuitOpen:
		s.failureAttr.circuitOpen.Add(1)
		return
	case failureAttrNegativeCacheHit:
		s.failureAttr.negativeCacheHit.Add(1)
		return
	case failureAttrContentBoundary:
		s.failureAttr.contentBoundary.Add(1)
		return
	case failureAttrSecurityRejected:
		s.failureAttr.securityRejected.Add(1)
		return
	}
	switch knownOutcomeCodes[cIdx] {
	case "RATE_LIMITED":
		s.failureAttr.upstream429.Add(1)
	case "NO_MEDIA", "CONTENT_UNAVAILABLE":
		s.failureAttr.contentBoundary.Add(1)
	case "SERVICE_NOT_CONFIGURED":
		s.failureAttr.serviceUnconfigured.Add(1)
	case "INVALID_INPUT", "UNSUPPORTED_PLATFORM", OutcomeUnauthorized, OutcomeForbidden, "METHOD_NOT_ALLOWED", "SCHEMA_VERSION_MISMATCH":
		s.failureAttr.client4xx.Add(1)
	default:
		s.failureAttr.upstreamFailure.Add(1)
	}
}

func (s *Stats) recordRequestMeta(meta parseRequestMeta, channel string, cIdx int) bool {
	s.roles[roleIdx(meta.role, channel)].Add(1)
	srcIdx := trafficSourceIdx(meta.trafficSource)
	s.trafficSources[srcIdx].Add(1)
	s.trafficSourceOutcomes[srcIdx].total.Add(1)
	if cIdx == outcomeOKIdx {
		s.trafficSourceOutcomes[srcIdx].ok.Add(1)
	} else {
		s.trafficSourceOutcomes[srcIdx].failed.Add(1)
		if cIdx == outcomeRateLimitedIdx {
			s.trafficSourceOutcomes[srcIdx].rateLimited.Add(1)
		}
		s.recordFailureAttribution(cIdx, meta.failureAttr)
	}
	if meta.isResolve {
		s.resolveRequests.Add(1)
	} else {
		s.parseRequests.Add(1)
	}
	if meta.bilibiliExplicitPart {
		s.bilibiliExplicitPartRequests.Add(1)
	}
	if meta.bilibiliMultiPart {
		s.bilibiliMultiPartParses.Add(1)
	}
	return srcIdx != srcOrganicIdx
}

// RecordParse records one completed /api/parse or /api/resolve outcome and its latency
// using strictly closed platform, code, and channel indices.
func (s *Stats) RecordParse(platform, code, channel string, elapsed time.Duration) {
	s.recordParseWithMeta(platform, code, channel, parseRequestMeta{trafficSource: TrafficSourceOrganic}, elapsed)
}

func (s *Stats) readTikTokProxyConfigured() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	src := s.tiktokRiskSrc
	s.mu.RUnlock()
	if src == nil {
		return false
	}
	return src.TikTokRiskStatsSnapshot().ProxyConfigured
}

func isTikTokEgressCheckNeeded(cIdx int, platforms ...string) bool {
	if cIdx != outcomeUpstreamBlockedIdx {
		return false
	}
	for _, p := range platforms {
		if p == "tiktok" {
			return true
		}
	}
	return false
}

func (s *Stats) recordParseWithMeta(platform, code, channel string, meta parseRequestMeta, elapsed time.Duration) {
	if s == nil {
		return
	}
	pIdx := platformIndex(platform)
	cIdx := outcomeCodeIndex(code)
	ch := channelIdx(channel)
	isAdmission429 := cIdx == outcomeRateLimitedIdx && meta.failureAttr == failureAttrAdmission429
	s.outcomes[pIdx][cIdx][ch].Add(1)
	if isAdmission429 {
		s.admission429ByPlatform[pIdx][ch].Add(1)
	}
	isSynthetic := s.recordRequestMeta(meta, channel, cIdx)
	s.latency[ch].observe(elapsed)
	if cIdx == outcomeOKIdx {
		s.coldLatency[ch].observe(elapsed)
	}

	now := s.now()
	shHits, shGen, hasSh := s.readShanghaiTotalHits()
	tiktokProxy := false
	if isTikTokEgressCheckNeeded(cIdx, knownPlatforms[pIdx]) {
		tiktokProxy = s.readTikTokProxyConfigured()
	}
	s.mu.Lock()
	s.recordWindowOutcomeLocked(now, knownPlatforms[pIdx], cIdx, meta.failureAttr, tiktokProxy, isSynthetic, false, true, elapsed)
	s.applyShanghaiHitsDeltaLocked(now, shHits, shGen, hasSh)
	s.mu.Unlock()
}

// recordStaleParseWithMeta records a degraded stale-if-error response (circuit-breaker
// open or upstream-failure fallback). It counts toward overall outcomes, overall latency,
// and cache.stale_hits, but deliberately excludes stale fallbacks from fresh cache_hits
// and from cold-parse latency / daily cold_ok so degraded responses never dilute true
// cold upstream parse timing.
func (s *Stats) recordStaleParseWithMeta(routePlatform, dynamicPlatform, code, channel string, meta parseRequestMeta, elapsed time.Duration) {
	if s == nil {
		return
	}
	cIdx := outcomeCodeIndex(code)
	ch := channelIdx(channel)
	isAdmission429 := cIdx == outcomeRateLimitedIdx && meta.failureAttr == failureAttrAdmission429
	s.cacheCh[ch].staleHits.Add(1)
	isSynthetic := s.recordRequestMeta(meta, channel, cIdx)
	s.latency[ch].observe(elapsed)

	now := s.now()
	tiktokProxy := false
	if isTikTokEgressCheckNeeded(cIdx, routePlatform, dynamicPlatform) {
		tiktokProxy = s.readTikTokProxyConfigured()
	}
	if routePlatform == PlatformGeneric {
		if dynamicPlatform != "" && IsValidDynamicPlatformKey(dynamicPlatform) {
			if pIdx := corePlatformIndex(dynamicPlatform); pIdx >= 0 {
				s.outcomes[pIdx][cIdx][ch].Add(1)
				if isAdmission429 {
					s.admission429ByPlatform[pIdx][ch].Add(1)
				}
				s.mu.Lock()
				s.recordWindowOutcomeLocked(now, knownPlatforms[pIdx], cIdx, meta.failureAttr, tiktokProxy, isSynthetic, false, false, elapsed)
				s.mu.Unlock()
				return
			}
			s.mu.Lock()
			recordedPlat := s.recordDynamicOutcomeLocked(dynamicPlatform, cIdx, ch, isAdmission429)
			s.recordWindowOutcomeLocked(now, recordedPlat, cIdx, meta.failureAttr, tiktokProxy, isSynthetic, false, false, elapsed)
			s.mu.Unlock()
			return
		}
		routePlatform = PlatformUnknown
	}
	pIdx := platformIndex(routePlatform)
	s.outcomes[pIdx][cIdx][ch].Add(1)
	if isAdmission429 {
		s.admission429ByPlatform[pIdx][ch].Add(1)
	}
	s.mu.Lock()
	s.recordWindowOutcomeLocked(now, knownPlatforms[pIdx], cIdx, meta.failureAttr, tiktokProxy, isSynthetic, false, false, elapsed)
	s.mu.Unlock()
}

// recordCachedParse records a fresh cache hit and its parse outcome under a single
// Stats.mu critical section without polling Shanghai counters (cache hits never hit Shanghai).
func (s *Stats) recordCachedParse(routePlatform, dynamicPlatform, code, channel string, elapsed time.Duration) {
	s.recordCachedParseWithMeta(routePlatform, dynamicPlatform, code, channel, parseRequestMeta{trafficSource: TrafficSourceOrganic}, elapsed)
}

func (s *Stats) recordCachedParseWithMeta(routePlatform, dynamicPlatform, code, channel string, meta parseRequestMeta, elapsed time.Duration) {
	if s == nil {
		return
	}
	cIdx := outcomeCodeIndex(code)
	ch := channelIdx(channel)
	isPositiveHit := cIdx == outcomeOKIdx
	if isPositiveHit {
		s.cacheCh[ch].hits.Add(1)
	} else {
		// Negative cache replays (5s UPSTREAM_BLOCKED / 10s CONTENT_UNAVAILABLE) protect
		// upstreams from rapid retries without inflating positive cache_hits or amplifying
		// real upstream failures in failure_attribution / effective SLA.
		s.cacheCh[ch].negativeHits.Add(1)
		meta.failureAttr = failureAttrNegativeCacheHit
	}
	isAdmission429 := cIdx == outcomeRateLimitedIdx && meta.failureAttr == failureAttrAdmission429
	isSynthetic := s.recordRequestMeta(meta, channel, cIdx)
	s.latency[ch].observe(elapsed)

	now := s.now()
	tiktokProxy := false
	if isPositiveHit && isTikTokEgressCheckNeeded(cIdx, routePlatform, dynamicPlatform) {
		tiktokProxy = s.readTikTokProxyConfigured()
	}
	if routePlatform == PlatformGeneric {
		if dynamicPlatform != "" && IsValidDynamicPlatformKey(dynamicPlatform) {
			if pIdx := corePlatformIndex(dynamicPlatform); pIdx >= 0 {
				s.outcomes[pIdx][cIdx][ch].Add(1)
				if isAdmission429 {
					s.admission429ByPlatform[pIdx][ch].Add(1)
				}
				s.mu.Lock()
				if isPositiveHit {
					s.getDailyBucketLocked(now).cacheHits++
					s.getHourlyBucketLocked(now).cacheHits++
				}
				s.recordWindowOutcomeLocked(now, knownPlatforms[pIdx], cIdx, meta.failureAttr, tiktokProxy, isSynthetic, isPositiveHit, false, elapsed)
				s.mu.Unlock()
				return
			}
			s.mu.Lock()
			if isPositiveHit {
				s.getDailyBucketLocked(now).cacheHits++
				s.getHourlyBucketLocked(now).cacheHits++
			}
			recordedPlat := s.recordDynamicOutcomeLocked(dynamicPlatform, cIdx, ch, isAdmission429)
			s.recordWindowOutcomeLocked(now, recordedPlat, cIdx, meta.failureAttr, tiktokProxy, isSynthetic, isPositiveHit, false, elapsed)
			s.mu.Unlock()
			return
		}
		routePlatform = PlatformUnknown
	}
	pIdx := platformIndex(routePlatform)
	s.outcomes[pIdx][cIdx][ch].Add(1)
	if isAdmission429 {
		s.admission429ByPlatform[pIdx][ch].Add(1)
	}
	s.mu.Lock()
	if isPositiveHit {
		s.getDailyBucketLocked(now).cacheHits++
		s.getHourlyBucketLocked(now).cacheHits++
	}
	s.recordWindowOutcomeLocked(now, knownPlatforms[pIdx], cIdx, meta.failureAttr, tiktokProxy, isSynthetic, isPositiveHit, false, elapsed)
	s.mu.Unlock()
}

func (s *Stats) recordDynamicOutcomeLocked(platform string, cIdx, ch int, isAdmission429 bool) string {
	recordedPlat := platform
	if platform == PlatformYTDLPOther {
		s.dynamicOther.outcomes[cIdx][ch]++
		if isAdmission429 {
			s.dynamicOther.admission429[ch]++
		}
	} else if platform == PlatformYTDLPUnmatched {
		s.dynamicUnmatched.outcomes[cIdx][ch]++
		if isAdmission429 {
			s.dynamicUnmatched.admission429[ch]++
		}
	} else {
		if s.dynamicPlatforms == nil {
			s.dynamicPlatforms = make(map[string]*dynamicPlatformCounters)
		}
		rec, exists := s.dynamicPlatforms[platform]
		if !exists {
			if len(s.dynamicPlatforms) < MaxDynamicPlatforms {
				rec = &dynamicPlatformCounters{}
				s.dynamicPlatforms[platform] = rec
			} else {
				recordedPlat = PlatformYTDLPOther
			}
		}
		if rec != nil {
			rec.outcomes[cIdx][ch]++
			if isAdmission429 {
				rec.admission429[ch]++
			}
		} else {
			s.dynamicOther.outcomes[cIdx][ch]++
			if isAdmission429 {
				s.dynamicOther.admission429[ch]++
			}
		}
	}
	return recordedPlat
}

// RecordDynamicParse records one completed parse outcome supporting both core platforms and
// bounded dynamic platform keys (up to MaxDynamicPlatforms distinct keys; excess keys spill to ytdlp_other).
func (s *Stats) RecordDynamicParse(platform, code, channel string, elapsed time.Duration) {
	s.recordDynamicParseWithMeta(platform, code, channel, parseRequestMeta{trafficSource: TrafficSourceOrganic}, elapsed)
}

func (s *Stats) recordDynamicParseWithMeta(platform, code, channel string, meta parseRequestMeta, elapsed time.Duration) {
	if s == nil {
		return
	}
	cIdx := outcomeCodeIndex(code)
	ch := channelIdx(channel)
	isAdmission429 := cIdx == outcomeRateLimitedIdx && meta.failureAttr == failureAttrAdmission429
	isSynthetic := s.recordRequestMeta(meta, channel, cIdx)
	s.latency[ch].observe(elapsed)
	if cIdx == outcomeOKIdx {
		s.coldLatency[ch].observe(elapsed)
	}

	now := s.now()
	shHits, shGen, hasSh := s.readShanghaiTotalHits()
	tiktokProxy := false
	if isTikTokEgressCheckNeeded(cIdx, platform) {
		tiktokProxy = s.readTikTokProxyConfigured()
	}

	if pIdx := corePlatformIndex(platform); pIdx >= 0 {
		s.outcomes[pIdx][cIdx][ch].Add(1)
		if isAdmission429 {
			s.admission429ByPlatform[pIdx][ch].Add(1)
		}
		s.mu.Lock()
		s.recordWindowOutcomeLocked(now, knownPlatforms[pIdx], cIdx, meta.failureAttr, tiktokProxy, isSynthetic, false, true, elapsed)
		s.applyShanghaiHitsDeltaLocked(now, shHits, shGen, hasSh)
		s.mu.Unlock()
		return
	}
	if !IsValidDynamicPlatformKey(platform) {
		s.outcomes[platformUnknownIdx][cIdx][ch].Add(1)
		if isAdmission429 {
			s.admission429ByPlatform[platformUnknownIdx][ch].Add(1)
		}
		s.mu.Lock()
		s.recordWindowOutcomeLocked(now, PlatformUnknown, cIdx, meta.failureAttr, tiktokProxy, isSynthetic, false, true, elapsed)
		s.applyShanghaiHitsDeltaLocked(now, shHits, shGen, hasSh)
		s.mu.Unlock()
		return
	}

	s.mu.Lock()
	recordedPlat := s.recordDynamicOutcomeLocked(platform, cIdx, ch, isAdmission429)
	s.recordWindowOutcomeLocked(now, recordedPlat, cIdx, meta.failureAttr, tiktokProxy, isSynthetic, false, true, elapsed)
	s.applyShanghaiHitsDeltaLocked(now, shHits, shGen, hasSh)
	s.mu.Unlock()
}

// RecordYouTubeFinalize increments the current Asia/Shanghai daily persisted counter
// for POST /api/youtube/finalize outcomes so finalize usage survives restarts.
func (s *Stats) RecordYouTubeFinalize(ok bool) {
	if s == nil {
		return
	}
	now := s.now()
	s.mu.Lock()
	db := s.getDailyBucketLocked(now)
	if ok {
		db.youtubeFinalizeOK++
	} else {
		db.youtubeFinalizeFailed++
	}
	s.mu.Unlock()
}

// RecordTikTokFinalize increments the current Asia/Shanghai daily persisted counter
// for POST /api/tiktok/finalize outcomes so finalize usage survives restarts.
func (s *Stats) RecordTikTokFinalize(ok bool) {
	if s == nil {
		return
	}
	now := s.now()
	s.mu.Lock()
	db := s.getDailyBucketLocked(now)
	if ok {
		db.tiktokFinalizeOK++
	} else {
		db.tiktokFinalizeFailed++
	}
	s.mu.Unlock()
}

func (s *Stats) recordCacheHit(channel string) {
	if s == nil {
		return
	}
	s.cacheCh[channelIdx(channel)].hits.Add(1)
	now := s.now()
	s.mu.Lock()
	s.getDailyBucketLocked(now).cacheHits++
	s.getHourlyBucketLocked(now).cacheHits++
	s.mu.Unlock()
}

func (s *Stats) recordCacheStaleHit(channel string) {
	if s == nil {
		return
	}
	s.cacheCh[channelIdx(channel)].staleHits.Add(1)
}

func (s *Stats) recordCacheMiss(channel string) {
	if s == nil {
		return
	}
	s.cacheCh[channelIdx(channel)].misses.Add(1)
}

func (s *Stats) recordSingleflightShared(channel string) {
	if s == nil {
		return
	}
	s.cacheCh[channelIdx(channel)].singleflightShared.Add(1)
}

func (s *Stats) recordCacheUncacheable(channel string) {
	if s == nil {
		return
	}
	s.cacheCh[channelIdx(channel)].uncacheable.Add(1)
}
