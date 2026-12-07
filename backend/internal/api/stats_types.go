package api

import (
	"slices"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

// PlatformOutcomeCount reports one non-zero cell in the bounded platform × code × channel cube.
type PlatformOutcomeCount struct {
	Platform string `json:"platform"`
	Code     string `json:"code"`
	Channel  string `json:"channel"`
	Count    uint64 `json:"count"`
}

// PlatformChannelCount reports one non-zero cell in a bounded platform × channel counter.
type PlatformChannelCount struct {
	Platform string `json:"platform"`
	Channel  string `json:"channel"`
	Count    uint64 `json:"count"`
}

// RequestChannelBreakdown separates total parse/resolve request counts by channel.
type RequestChannelBreakdown struct {
	Anonymous uint64 `json:"anonymous"`
	Owner     uint64 `json:"owner"`
}

// RequestRoleBreakdown separates parse/resolve request counts across the closed
// four-role authentication vocabulary (anonymous, owner, agent, friend).
type RequestRoleBreakdown struct {
	Anonymous uint64 `json:"anonymous"`
	Owner     uint64 `json:"owner"`
	Agent     uint64 `json:"agent"`
	Friend    uint64 `json:"friend"`
}

// TrafficSourceOutcomeCounts reports aggregate parse/resolve outcome counts for
// one traffic source slice (organic, patrol, or smoke).
type TrafficSourceOutcomeCounts struct {
	Total       uint64 `json:"total"`
	OK          uint64 `json:"ok"`
	Failed      uint64 `json:"failed"`
	RateLimited uint64 `json:"rate_limited"`
}

// RequestTrafficSourceOutcomeBreakdown stratifies parse/resolve outcomes between
// organic external/interactive traffic and synthetic patrol/smoke probes.
type RequestTrafficSourceOutcomeBreakdown struct {
	Organic TrafficSourceOutcomeCounts `json:"organic"`
	Patrol  TrafficSourceOutcomeCounts `json:"patrol"`
	Smoke   TrafficSourceOutcomeCounts `json:"smoke"`
}

// RequestFailureAttribution partitions non-OK parse/resolve outcomes into ten
// mutually exclusive actionable causes (zero PII).
type RequestFailureAttribution struct {
	Admission429        uint64 `json:"admission_429"`
	Upstream429         uint64 `json:"upstream_429"`
	CircuitOpen         uint64 `json:"circuit_open"`
	PlatformDisabled    uint64 `json:"platform_disabled"`
	ServiceUnconfigured uint64 `json:"service_unconfigured"`
	ContentBoundary     uint64 `json:"content_boundary"`
	NegativeCacheHit    uint64 `json:"negative_cache_hit"`
	SecurityRejected    uint64 `json:"security_rejected"`
	Client4xx           uint64 `json:"client_4xx"`
	UpstreamFailure     uint64 `json:"upstream_failure"`
}

// RequestTrafficSourceBreakdown separates parse/resolve requests into organic
// traffic vs automated DokiTool patrol/smoke probes inferred heuristically from
// the unauthenticated User-Agent header (observability only; not a trusted
// identity and never grants rate-limit or admission exemptions).
type RequestTrafficSourceBreakdown struct {
	Organic uint64 `json:"organic"`
	Patrol  uint64 `json:"patrol"`
	Smoke   uint64 `json:"smoke"`
}

// RequestEndpointSignals exposes low-cardinality route and query/response-shape
// signals for capacity planning without recording any URLs, IDs, or query values.
type RequestEndpointSignals struct {
	ParseRequests                uint64 `json:"parse_requests"`
	ResolveRequests              uint64 `json:"resolve_requests"`
	BilibiliExplicitPartRequests uint64 `json:"bilibili_explicit_part_requests"`
	BilibiliMultiPartParses      uint64 `json:"bilibili_multi_part_parses"`
}

// RequestStatsSnapshot summarizes parse/resolve request outcomes across closed dimensions.
// Because Snapshot reads independent lock-free atomic groups without a stop-the-world
// barrier, sums across Total, ByTrafficSource, and EndpointSignals may differ transiently
// by in-flight requests under active load and converge to exact equality at quiescence.
type RequestStatsSnapshot struct {
	Total                  uint64                               `json:"total"`
	ByChannel              RequestChannelBreakdown              `json:"by_channel"`
	ByRole                 RequestRoleBreakdown                 `json:"by_role"`
	ByTrafficSource        RequestTrafficSourceBreakdown        `json:"by_traffic_source"`
	ByTrafficSourceOutcome RequestTrafficSourceOutcomeBreakdown `json:"by_traffic_source_outcome"`
	FailureAttribution     RequestFailureAttribution            `json:"failure_attribution"`
	EndpointSignals        RequestEndpointSignals               `json:"endpoint_signals"`
	ByPlatformCodeChannel  []PlatformOutcomeCount               `json:"by_platform_code_channel"`
	Admission429ByPlatform []PlatformChannelCount               `json:"admission_429_by_platform,omitempty"`
}

// CacheChannelCounts reports parseCache and singleflight outcomes for one channel (or total).
type CacheChannelCounts struct {
	Hits               uint64 `json:"hits"`
	NegativeHits       uint64 `json:"negative_hits,omitempty"`
	StaleHits          uint64 `json:"stale_hits"`
	Misses             uint64 `json:"misses"`
	SingleflightShared uint64 `json:"singleflight_shared"`
	Uncacheable        uint64 `json:"uncacheable"`
}

// CacheChannelBreakdown separates parseCache outcomes between anonymous visitors and owner callers.
type CacheChannelBreakdown struct {
	Anonymous CacheChannelCounts `json:"anonymous"`
	Owner     CacheChannelCounts `json:"owner"`
}

// CacheStatsSnapshot reports live LRU occupancy and cumulative cache/singleflight outcomes.
type CacheStatsSnapshot struct {
	Enabled    bool                  `json:"enabled"`
	Entries    int                   `json:"entries"`
	Bytes      int64                 `json:"bytes"`
	MaxEntries int                   `json:"max_entries"`
	MaxBytes   int64                 `json:"max_bytes"`
	Total      CacheChannelCounts    `json:"total"`
	ByChannel  CacheChannelBreakdown `json:"by_channel"`
}

// AdmissionPoolSnapshot reports live concurrency/queue gauges and cumulative queue outcomes for one pool.
type AdmissionPoolSnapshot struct {
	Active           int    `json:"active"`
	Queued           int    `json:"queued"`
	ConcurrencyLimit int    `json:"concurrency_limit"`
	QueueLimit       int    `json:"queue_limit"`
	Waited           uint64 `json:"waited"`
	Granted          uint64 `json:"granted"`
	Timeout          uint64 `json:"timeout"`
	Full             uint64 `json:"full"`
	Canceled         uint64 `json:"canceled"`
	WaitMSTotal      uint64 `json:"wait_ms_total"`
	WaitMSMax        uint64 `json:"wait_ms_max"`
}

// AdmissionRejectionsSnapshot breaks down cumulative HTTP 429 admission
// rejections across a closed 13-reason vocabulary (zero IPs or URLs).
type AdmissionRejectionsSnapshot struct {
	ClientRateLimit     uint64 `json:"client_rate_limit"`
	ClientConcurrency   uint64 `json:"client_concurrency"`
	GlobalRateLimit     uint64 `json:"global_rate_limit"`
	PlatformRateLimit   uint64 `json:"platform_rate_limit"`
	PlatformConcurrency uint64 `json:"platform_concurrency"`
	QueueFull           uint64 `json:"queue_full"`
	QueueTimeout        uint64 `json:"queue_timeout"`
	ClientTableFull     uint64 `json:"client_table_full"`
	CoalesceGlobalLimit uint64 `json:"coalesce_global_limit"`
	CoalesceWaitersFull uint64 `json:"coalesce_waiters_full"`
	FinalizeBodyGate    uint64 `json:"finalize_body_gate"`
	AuthKeyLimit        uint64 `json:"auth_key_limit"`
	AuthFailureThrottle uint64 `json:"auth_failure_throttle"`
}

// AdmissionStatsSnapshot summarizes queued admission pools and cumulative 429 reasons.
type AdmissionStatsSnapshot struct {
	Fast        AdmissionPoolSnapshot       `json:"fast"`
	Resolve     AdmissionPoolSnapshot       `json:"resolve"`
	Coalesce    AdmissionPoolSnapshot       `json:"coalesce"`
	Slow        AdmissionPoolSnapshot       `json:"slow"`
	GenericSlow AdmissionPoolSnapshot       `json:"generic_slow"`
	Owner       AdmissionPoolSnapshot       `json:"owner"`
	Rejections  AdmissionRejectionsSnapshot `json:"rejections"`
}

// LatencyChannelBreakdown separates parse/resolve latency distributions by channel.
type LatencyChannelBreakdown struct {
	Anonymous HistogramSnapshot `json:"anonymous"`
	Owner     HistogramSnapshot `json:"owner"`
}

// LatencyStatsSnapshot summarizes end-to-end parse/resolve latency distributions.
type LatencyStatsSnapshot struct {
	Total     HistogramSnapshot       `json:"total"`
	ByChannel LatencyChannelBreakdown `json:"by_channel"`
}

// DailyLatencySummary reports daily millisecond latency percentiles and maximum.
type DailyLatencySummary struct {
	P50MS uint64 `json:"p50_ms"`
	P95MS uint64 `json:"p95_ms"`
	MaxMS uint64 `json:"max_ms"`
}

// DailyPlatformStats reports per-platform daily aggregate counts, outcome code breakdown,
// cache hit count, optional synthetic probe (unauthenticated UA heuristic) sub-counts,
// point-in-time rate-limit and egress attribution counters (strictly subsets of by_code),
// and both overall and cold-only OK latency summaries.
type DailyPlatformStats struct {
	Total                      uint64            `json:"total"`
	OK                         uint64            `json:"ok"`
	Failed                     uint64            `json:"failed"`
	CacheHits                  uint64            `json:"cache_hits"`
	ByCode                     map[string]uint64 `json:"by_code"`
	AdmissionRateLimited       uint64            `json:"admission_rate_limited,omitempty"`
	UpstreamRateLimited        uint64            `json:"upstream_rate_limited,omitempty"`
	EgressRestricted           uint64            `json:"egress_restricted,omitempty"`
	EgressProxiedBlocked       uint64            `json:"egress_proxied_blocked,omitempty"`
	ContentBoundaryBlocked     uint64            `json:"content_boundary_blocked,omitempty"`
	SecurityRejectedBlocked    uint64            `json:"security_rejected_blocked,omitempty"`
	NegativeCacheBlocked       uint64            `json:"negative_cache_blocked,omitempty"`
	NegativeCacheUnavailable   uint64            `json:"negative_cache_unavailable,omitempty"`
	PlatformDisabled           uint64            `json:"platform_disabled,omitempty"`
	ContentBoundaryUnavailable uint64            `json:"content_boundary_unavailable,omitempty"`
	SyntheticTotal             uint64            `json:"synthetic_total,omitempty"`
	SyntheticOK                uint64            `json:"synthetic_ok,omitempty"`
	SyntheticFailed            uint64            `json:"synthetic_failed,omitempty"`
	SyntheticByCode            map[string]uint64 `json:"synthetic_by_code,omitempty"`
	P50MS                      uint64            `json:"p50_ms"`
	P95MS                      uint64            `json:"p95_ms"`
	MaxMS                      uint64            `json:"max_ms"`
	ColdOK                     uint64            `json:"cold_ok"`
	ColdP50MS                  uint64            `json:"cold_p50_ms"`
	ColdP95MS                  uint64            `json:"cold_p95_ms"`
	ColdMaxMS                  uint64            `json:"cold_max_ms"`
}

// DailyStatsBucket reports one Asia/Shanghai (UTC+8) natural day aggregate bucket.
type DailyStatsBucket struct {
	Date                  string                        `json:"date"`
	Total                 uint64                        `json:"total"`
	OK                    uint64                        `json:"ok"`
	Failed                uint64                        `json:"failed"`
	CacheHits             uint64                        `json:"cache_hits"`
	ShanghaiHits          uint64                        `json:"shanghai_hits"`
	SyntheticProbeTotal   uint64                        `json:"synthetic_probe_total"`
	SyntheticProbeOK      uint64                        `json:"synthetic_probe_ok"`
	SyntheticProbeFailed  uint64                        `json:"synthetic_probe_failed"`
	YouTubeFinalizeOK     uint64                        `json:"youtube_finalize_ok"`
	YouTubeFinalizeFailed uint64                        `json:"youtube_finalize_failed"`
	TikTokFinalizeOK      uint64                        `json:"tiktok_finalize_ok"`
	TikTokFinalizeFailed  uint64                        `json:"tiktok_finalize_failed"`
	LatencyMS             DailyLatencySummary           `json:"latency_ms"`
	ByPlatform            map[string]DailyPlatformStats `json:"by_platform"`
}

// HourlyStatsBucket reports one Asia/Shanghai (UTC+8) clock hour aggregate bucket.
type HourlyStatsBucket struct {
	HourStart string `json:"hour_start"`
	Total     uint64 `json:"total"`
	OK        uint64 `json:"ok"`
	Failed    uint64 `json:"failed"`
	CacheHits uint64 `json:"cache_hits"`
}

// RuntimeConfigSnapshot exposes strictly redacted, read-only deployment feature switches.
// It never includes URLs, IPs, tokens, secrets, or local file paths.
type RuntimeConfigSnapshot struct {
	Version                 string `json:"version"`
	ShanghaiMode            string `json:"shanghai_mode"`
	ShanghaiBilibili        bool   `json:"shanghai_bilibili"`
	BilibiliDASH            bool   `json:"bilibili_dash"`
	YouTubeHelper           bool   `json:"youtube_helper"`
	EJSMode                 string `json:"ejs_mode"`
	XHSTransport            string `json:"xhs_transport"`
	YTDLPEnabled            bool   `json:"ytdlp_enabled"`
	YTDLPGenericEnabled     bool   `json:"ytdlp_generic_enabled"`
	TBVideoPipigx           bool   `json:"tbvideo_pipigx"`
	TBVideoZuiyou           bool   `json:"tbvideo_zuiyou"`
	StatsPersistenceEnabled bool   `json:"stats_persistence_enabled"`
}

// YTDLPStatsSource provides a point-in-time yt-dlp concurrency slot snapshot.
type YTDLPStatsSource interface {
	StatsSnapshot() ytengine.SlotStatsSnapshot
}

// YTDLPCompartmentPoolSnapshot reports live occupancy, limits, and cumulative queue
// outcomes for one isolated yt-dlp or YouTube EJS compartment pool.
type YTDLPCompartmentPoolSnapshot struct {
	Enabled          bool   `json:"enabled"`
	Active           int    `json:"active"`
	Queued           int    `json:"queued"`
	ConcurrencyLimit int    `json:"concurrency_limit"`
	QueueLimit       int    `json:"queue_limit"`
	Waited           uint64 `json:"waited"`
	Granted          uint64 `json:"granted"`
	Timeout          uint64 `json:"timeout"`
	Full             uint64 `json:"full"`
	Canceled         uint64 `json:"canceled"`
	WaitMSTotal      uint64 `json:"wait_ms_total"`
	WaitMSMax        uint64 `json:"wait_ms_max"`
}

// YTDLPPoolsSnapshot summarizes the four decoupled yt-dlp / YouTube EJS compartment pools.
type YTDLPPoolsSnapshot struct {
	YouTube    YTDLPCompartmentPoolSnapshot `json:"youtube"`
	Social     YTDLPCompartmentPoolSnapshot `json:"social"`
	Generic    YTDLPCompartmentPoolSnapshot `json:"generic"`
	YouTubeEJS YTDLPCompartmentPoolSnapshot `json:"youtube_ejs"`
}

// CircuitBreakerPlatformSnapshot reports the current circuit breaker state for one core platform.
type CircuitBreakerPlatformSnapshot struct {
	Platform            string `json:"platform"`
	State               string `json:"state"`
	ConsecutiveFailures int    `json:"consecutive_failures"`
	WindowFailures      int    `json:"window_failures"`
	WindowTotal         int    `json:"window_total"`
	OpenUntil           string `json:"open_until"`
	DisabledByConfig    bool   `json:"disabled_by_config"`
	OpenTrips           uint64 `json:"open_trips"`
	FastFailRejects     uint64 `json:"fast_fail_rejects"`
}

// RuntimePolicySummary exposes the strictly redacted active runtime hot-config policy
// (zero file paths or secrets).
type RuntimePolicySummary struct {
	ConfigFileActive              bool     `json:"config_file_active"`
	ReloadCount                   uint64   `json:"reload_count"`
	LastReloadedAt                string   `json:"last_reloaded_at"`
	YouTubeSlots                  int      `json:"youtube_slots"`
	SocialSlots                   int      `json:"social_slots"`
	GenericSlots                  int      `json:"generic_slots"`
	YouTubeEJSConcurrency         int      `json:"youtube_ejs_concurrency"`
	FastPerPlatformMaxConcurrency int      `json:"fast_per_platform_max_concurrency"`
	CircuitBreakerEnabled         bool     `json:"circuit_breaker_enabled"`
	DisabledPlatforms             []string `json:"disabled_platforms"`
	YouTubeParseTTLSeconds        int      `json:"youtube_parse_ttl_seconds"`
	StaleIfErrorTTLSeconds        int      `json:"stale_if_error_ttl_seconds"`
	UpstreamBlockedNegTTLSeconds  int      `json:"upstream_blocked_neg_ttl_seconds"`
}

func defaultRuntimePolicySummary() RuntimePolicySummary {
	def := DefaultRuntimeConfig()
	return runtimePolicySummaryFromConfig(def, false, 0, "")
}

func runtimePolicySummaryFromConfig(cfg RuntimeConfig, fromFile bool, reloadCount uint64, lastReloadedAt string) RuntimePolicySummary {
	disabled := make([]string, len(cfg.CircuitBreaker.DisabledPlatforms))
	copy(disabled, cfg.CircuitBreaker.DisabledPlatforms)
	return RuntimePolicySummary{
		ConfigFileActive:              fromFile,
		ReloadCount:                   reloadCount,
		LastReloadedAt:                lastReloadedAt,
		YouTubeSlots:                  cfg.YTDLP.YouTubeSlots,
		SocialSlots:                   cfg.YTDLP.SocialSlots,
		GenericSlots:                  cfg.YTDLP.GenericSlots,
		YouTubeEJSConcurrency:         cfg.YTDLP.YouTubeEJSConcurrency,
		FastPerPlatformMaxConcurrency: cfg.FastPool.PerPlatformMaxConcurrency,
		CircuitBreakerEnabled:         cfg.CircuitBreaker.Enabled,
		DisabledPlatforms:             disabled,
		YouTubeParseTTLSeconds:        int(cfg.Cache.YouTubeParseTTL / time.Second),
		StaleIfErrorTTLSeconds:        int(cfg.Cache.StaleIfErrorTTL / time.Second),
		UpstreamBlockedNegTTLSeconds:  int(cfg.Cache.UpstreamBlockedNegTTL / time.Second),
	}
}

func cloneRuntimePolicySummary(in RuntimePolicySummary) RuntimePolicySummary {
	out := in
	if in.DisabledPlatforms == nil {
		out.DisabledPlatforms = make([]string, 0)
	} else {
		out.DisabledPlatforms = slices.Clone(in.DisabledPlatforms)
	}
	return out
}

// StatsSnapshot is the read-only data payload returned by GET /api/stats.
type StatsSnapshot struct {
	StartedAt             string                           `json:"started_at"`
	GeneratedAt           string                           `json:"generated_at"`
	UptimeSeconds         int64                            `json:"uptime_seconds"`
	Requests              RequestStatsSnapshot             `json:"requests"`
	Cache                 CacheStatsSnapshot               `json:"cache"`
	Admission             AdmissionStatsSnapshot           `json:"admission"`
	APIKeys               []APIKeyStatsSnapshot            `json:"api_keys"`
	YTDLP                 YTDLPSlotStatsSnapshot           `json:"ytdlp"`
	YTDLPGeneric          YTDLPSlotStatsSnapshot           `json:"ytdlp_generic"`
	YTDLPPools            YTDLPPoolsSnapshot               `json:"ytdlp_pools"`
	YouTubeHelper         YouTubeHelperStatsSnapshot       `json:"youtube_helper"`
	TikTok                TikTokRiskStatsSnapshot          `json:"tiktok"`
	CircuitBreakers       []CircuitBreakerPlatformSnapshot `json:"circuit_breakers"`
	GenericCircuitBreaker CircuitBreakerPlatformSnapshot   `json:"generic_circuit_breaker"`
	RuntimePolicy         RuntimePolicySummary             `json:"runtime_policy"`
	Shanghai              ShanghaiStatsSnapshot            `json:"shanghai"`
	ParseLatencyMS        LatencyStatsSnapshot             `json:"parse_latency_ms"`
	ParseLatencyColdMS    LatencyStatsSnapshot             `json:"parse_latency_cold_ms"`
	Runtime               RuntimeConfigSnapshot            `json:"runtime"`
	Daily                 []DailyStatsBucket               `json:"daily"`
	Hourly                []HourlyStatsBucket              `json:"hourly"`
}
