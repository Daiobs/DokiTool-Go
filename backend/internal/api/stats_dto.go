package api

import (
	"github.com/Brilliant666/DokiTool-Go/backend/internal/shresolver"
	apitelemetry "github.com/Brilliant666/DokiTool-Go/backend/internal/telemetry"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

// EJSPoolRecycleReasonsSnapshot is the stable HTTP /api/stats DTO for EJS worker
// retirement counts across a closed set of reasons.
type EJSPoolRecycleReasonsSnapshot struct {
	MaxRequests    uint64 `json:"max_requests"`
	Unhealthy      uint64 `json:"unhealthy"`
	StaleEOF       uint64 `json:"stale_eof"`
	BurstIdleEvict uint64 `json:"burst_idle_evict"`
	RolloverEvict  uint64 `json:"rollover_evict"`
	TimeoutKill    uint64 `json:"timeout_kill"`
}

// EJSPoolStatsSnapshot is the stable HTTP /api/stats DTO for persistent Deno EJS
// worker pool occupancy, warm-hit vs compile counts, and solve timings.
type EJSPoolStatsSnapshot struct {
	Mode              string                        `json:"mode"`
	MaxWorkers        int                           `json:"max_workers"`
	ActiveWorkers     int                           `json:"active_workers"`
	IdleWorkers       int                           `json:"idle_workers"`
	SpawningWorkers   int                           `json:"spawning_workers"`
	PoolWarmHits      uint64                        `json:"pool_warm_hits"`
	PoolCompiles      uint64                        `json:"pool_compiles"`
	ColdSpawns        uint64                        `json:"cold_spawns"`
	StaleEOFRetries   uint64                        `json:"stale_eof_retries"`
	OneshotSolves     uint64                        `json:"oneshot_solves"`
	SolveLatencySumMS uint64                        `json:"solve_latency_sum_ms"`
	SolveLatencyMaxMS uint64                        `json:"solve_latency_max_ms"`
	RecyclesByReason  EJSPoolRecycleReasonsSnapshot `json:"recycles_by_reason"`
}

// YouTubeHelperStatsSnapshot is the stable HTTP /api/stats DTO for YouTube helper
// refresh/cooldown/LRU telemetry, decoupled from internal/platform/youtube.
type YouTubeHelperStatsSnapshot struct {
	Enabled              bool                 `json:"enabled"`
	DisabledByConfig     bool                 `json:"disabled_by_config"`
	ActivePlayerCached   bool                 `json:"active_player_cached"`
	ActiveVariant        string               `json:"active_variant"`
	RefreshAttempts      uint64               `json:"refresh_attempts"`
	RefreshSuccesses     uint64               `json:"refresh_successes"`
	RefreshFailures      uint64               `json:"refresh_failures"`
	CooldownSkips        uint64               `json:"cooldown_skips"`
	ConsecutiveFailures  int                  `json:"consecutive_failures"`
	InCooldown           bool                 `json:"in_cooldown"`
	ChallengeLRUEntries  int                  `json:"challenge_lru_entries"`
	ChallengeLRUHits     uint64               `json:"challenge_lru_hits"`
	ChallengeLRUMisses   uint64               `json:"challenge_lru_misses"`
	FinalizeRequests     uint64               `json:"finalize_requests"`
	FinalizeOK           uint64               `json:"finalize_ok"`
	FinalizeErrors       uint64               `json:"finalize_errors"`
	FinalizeLatencySumMS uint64               `json:"finalize_latency_sum_ms"`
	FinalizeLatencyMaxMS uint64               `json:"finalize_latency_max_ms"`
	EJSPool              EJSPoolStatsSnapshot `json:"ejs_pool"`
}

// YouTubeHelperStatsSource provides a point-in-time redacted YouTube helper telemetry snapshot.
type YouTubeHelperStatsSource interface {
	HelperStatsSnapshot() apitelemetry.YouTubeHelperStats
}

// TikTokRiskStatsSnapshot is the stable HTTP /api/stats DTO for TikTok
// anti-bot / WAF and play-302 telemetry, decoupled from internal/platform/tiktok.
type TikTokRiskStatsSnapshot struct {
	ProxyConfigured bool   `json:"proxy_configured"`
	TransportMode   string `json:"transport_mode"`
	HydrationOK     uint64 `json:"hydration_ok"`
	WAFBlocked      uint64 `json:"waf_blocked"`
	ContentNotFound uint64 `json:"content_not_found"`
	Play302OK       uint64 `json:"play_302_ok"`
	Play302Failed   uint64 `json:"play_302_failed"`
	FinalizeOK      uint64 `json:"finalize_ok"`
	FinalizeFailed  uint64 `json:"finalize_failed"`
}

// TikTokRiskStatsSource provides a point-in-time redacted TikTok risk telemetry snapshot.
type TikTokRiskStatsSource interface {
	TikTokRiskStatsSnapshot() apitelemetry.TikTokRiskStats
}

// HistogramBuckets is the stable HTTP /api/stats cumulative millisecond histogram DTO.
type HistogramBuckets struct {
	LE10    uint64 `json:"<=10"`
	LE50    uint64 `json:"<=50"`
	LE100   uint64 `json:"<=100"`
	LE250   uint64 `json:"<=250"`
	LE500   uint64 `json:"<=500"`
	LE1000  uint64 `json:"<=1000"`
	LE2500  uint64 `json:"<=2500"`
	LE5000  uint64 `json:"<=5000"`
	LE10000 uint64 `json:"<=10000"`
	LE30000 uint64 `json:"<=30000"`
	Inf     uint64 `json:"+Inf"`
}

// HistogramSnapshot is the stable HTTP /api/stats duration distribution DTO.
type HistogramSnapshot struct {
	Count   uint64           `json:"count"`
	SumMS   uint64           `json:"sum_ms"`
	MaxMS   uint64           `json:"max_ms"`
	Buckets HistogramBuckets `json:"buckets"`
}

// ChannelSlotStatsSnapshot is the stable HTTP /api/stats DTO for per-channel
// yt-dlp slot acquisitions and contended wait statistics.
type ChannelSlotStatsSnapshot struct {
	AcquiredCount uint64            `json:"acquired_count"`
	WaitCount     uint64            `json:"wait_count"`
	CanceledCount uint64            `json:"canceled_count"`
	WaitMSTotal   uint64            `json:"wait_ms_total"`
	WaitMSMax     uint64            `json:"wait_ms_max"`
	WaitMS        HistogramSnapshot `json:"wait_ms"`
}

// YTDLPChannelBreakdown separates yt-dlp slot contention by caller channel.
type YTDLPChannelBreakdown struct {
	Anonymous ChannelSlotStatsSnapshot `json:"anonymous"`
	Owner     ChannelSlotStatsSnapshot `json:"owner"`
}

// YTDLPSlotStatsSnapshot is the stable HTTP /api/stats DTO for yt-dlp semaphore telemetry.
type YTDLPSlotStatsSnapshot struct {
	Enabled          bool                     `json:"enabled"`
	Active           int                      `json:"active"`
	Waiting          int                      `json:"waiting"`
	ConcurrencyLimit int                      `json:"concurrency_limit"`
	Total            ChannelSlotStatsSnapshot `json:"total"`
	ByChannel        YTDLPChannelBreakdown    `json:"by_channel"`
}

// ShanghaiFallbackReasons breaks down Shanghai fallbacks across a closed
// low-cardinality set of 7 failure causes (sum == fallbacks).
type ShanghaiFallbackReasons struct {
	Offline          uint64 `json:"offline"`
	QueueTimeout     uint64 `json:"queue_timeout"`
	WorkerTimeout    uint64 `json:"worker_timeout"`
	UpstreamEmpty    uint64 `json:"upstream_empty"`
	DNSTimeout       uint64 `json:"dns_timeout"`
	ValidationFailed uint64 `json:"validation_failed"`
	QualityMismatch  uint64 `json:"quality_mismatch"`
}

// ShanghaiStageTiming reports count, cumulative ms, and max ms for one stage.
type ShanghaiStageTiming struct {
	Count uint64 `json:"count"`
	SumMS uint64 `json:"sum_ms"`
	MaxMS uint64 `json:"max_ms"`
}

// ShanghaiStageLatency reports per-stage Shanghai resolution timings in milliseconds.
type ShanghaiStageLatency struct {
	RemoteWait ShanghaiStageTiming `json:"remote_wait"`
	Validate   ShanghaiStageTiming `json:"validate"`
	DNSLookup  ShanghaiStageTiming `json:"dns_lookup"`
	Total      ShanghaiStageTiming `json:"total"`
}

// ShanghaiChannelStats is the stable HTTP /api/stats DTO for one Shanghai exit channel slice.
type ShanghaiChannelStats struct {
	Hits                 uint64                  `json:"hits"`
	Fallbacks            uint64                  `json:"fallbacks"`
	Canceled             uint64                  `json:"canceled"`
	QueueWaits           uint64                  `json:"queue_waits"`
	QueueGranted         uint64                  `json:"queue_granted"`
	QueueTimeouts        uint64                  `json:"queue_timeouts"`
	QueueWaitMSTotal     uint64                  `json:"queue_wait_ms_total"`
	QueueWaitMSMax       uint64                  `json:"queue_wait_ms_max"`
	FallbackReasons      ShanghaiFallbackReasons `json:"fallback_reasons"`
	StageLatencyMS       ShanghaiStageLatency    `json:"stage_latency_ms"`
	DNSCacheHits         uint64                  `json:"dns_cache_hits"`
	DNSCacheMisses       uint64                  `json:"dns_cache_misses"`
	DNSHostTimeouts      uint64                  `json:"dns_host_timeouts"`
	DNSHostErrors        uint64                  `json:"dns_host_errors"`
	DNSNonPublicRejected uint64                  `json:"dns_non_public_rejected"`
}

// ShanghaiChannelBreakdown separates Shanghai metrics between anonymous and owner callers.
type ShanghaiChannelBreakdown struct {
	Anonymous ShanghaiChannelStats `json:"anonymous"`
	Owner     ShanghaiChannelStats `json:"owner"`
}

// ShanghaiPlatformBreakdown separates Shanghai metrics by platform.
type ShanghaiPlatformBreakdown struct {
	Douyin   ShanghaiChannelStats `json:"douyin"`
	Bilibili ShanghaiChannelStats `json:"bilibili"`
}

// ShanghaiWorkerVersionSnapshot is the stable HTTP /api/stats DTO for live
// Shanghai pull workers grouped strictly by sanitized build version/SHA.
type ShanghaiWorkerVersionSnapshot struct {
	Version        string `json:"version"`
	ConnectedNodes int    `json:"connected_nodes"`
	WaitingWorkers int    `json:"waiting_workers"`
	PendingTasks   int    `json:"pending_tasks"`
}

// ShanghaiStatsSnapshot is the stable HTTP /api/stats DTO for Shanghai exit telemetry.
type ShanghaiStatsSnapshot struct {
	Enabled        bool                            `json:"enabled"`
	Mode           string                          `json:"mode"`
	WaitingWorkers int                             `json:"waiting_workers"`
	ConnectedNodes int                             `json:"connected_nodes"`
	QueuedTasks    int                             `json:"queued_tasks"`
	PendingTasks   int                             `json:"pending_tasks"`
	WorkerVersions []ShanghaiWorkerVersionSnapshot `json:"worker_versions,omitempty"`
	Total          ShanghaiChannelStats            `json:"total"`
	ByChannel      ShanghaiChannelBreakdown        `json:"by_channel"`
	ByPlatform     ShanghaiPlatformBreakdown       `json:"by_platform"`
}

func normalizeEJSMode(raw string) string {
	switch raw {
	case "pool", "oneshot":
		return raw
	default:
		return "off"
	}
}

func toAPIYouTubeHelperStats(in apitelemetry.YouTubeHelperStats) YouTubeHelperStatsSnapshot {
	return YouTubeHelperStatsSnapshot{
		Enabled:              in.Enabled,
		DisabledByConfig:     in.DisabledByConfig,
		ActivePlayerCached:   in.ActivePlayerCached,
		ActiveVariant:        in.ActiveVariant,
		RefreshAttempts:      in.RefreshAttempts,
		RefreshSuccesses:     in.RefreshSuccesses,
		RefreshFailures:      in.RefreshFailures,
		CooldownSkips:        in.CooldownSkips,
		ConsecutiveFailures:  in.ConsecutiveFailures,
		InCooldown:           in.InCooldown,
		ChallengeLRUEntries:  in.ChallengeLRUEntries,
		ChallengeLRUHits:     in.ChallengeLRUHits,
		ChallengeLRUMisses:   in.ChallengeLRUMisses,
		FinalizeRequests:     in.FinalizeRequests,
		FinalizeOK:           in.FinalizeOK,
		FinalizeErrors:       in.FinalizeErrors,
		FinalizeLatencySumMS: in.FinalizeLatencySumMS,
		FinalizeLatencyMaxMS: in.FinalizeLatencyMaxMS,
		EJSPool: EJSPoolStatsSnapshot{
			Mode:              normalizeEJSMode(in.EJSPool.Mode),
			MaxWorkers:        in.EJSPool.MaxWorkers,
			ActiveWorkers:     in.EJSPool.ActiveWorkers,
			IdleWorkers:       in.EJSPool.IdleWorkers,
			SpawningWorkers:   in.EJSPool.SpawningWorkers,
			PoolWarmHits:      in.EJSPool.PoolWarmHits,
			PoolCompiles:      in.EJSPool.PoolCompiles,
			ColdSpawns:        in.EJSPool.ColdSpawns,
			StaleEOFRetries:   in.EJSPool.StaleEOFRetries,
			OneshotSolves:     in.EJSPool.OneshotSolves,
			SolveLatencySumMS: in.EJSPool.SolveLatencySumMS,
			SolveLatencyMaxMS: in.EJSPool.SolveLatencyMaxMS,
			RecyclesByReason: EJSPoolRecycleReasonsSnapshot{
				MaxRequests:    in.EJSPool.RecyclesByReason.MaxRequests,
				Unhealthy:      in.EJSPool.RecyclesByReason.Unhealthy,
				StaleEOF:       in.EJSPool.RecyclesByReason.StaleEOF,
				BurstIdleEvict: in.EJSPool.RecyclesByReason.BurstIdleEvict,
				RolloverEvict:  in.EJSPool.RecyclesByReason.RolloverEvict,
				TimeoutKill:    in.EJSPool.RecyclesByReason.TimeoutKill,
			},
		},
	}
}

func toAPITikTokRiskStats(in apitelemetry.TikTokRiskStats) TikTokRiskStatsSnapshot {
	mode := "standard"
	switch in.TransportMode {
	case "chrome131", "chrome146", "chrome150":
		mode = in.TransportMode
	}
	return TikTokRiskStatsSnapshot{
		ProxyConfigured: in.ProxyConfigured,
		TransportMode:   mode,
		HydrationOK:     in.HydrationOK,
		WAFBlocked:      in.WAFBlocked,
		ContentNotFound: in.ContentNotFound,
		Play302OK:       in.Play302OK,
		Play302Failed:   in.Play302Failed,
		FinalizeOK:      in.FinalizeOK,
		FinalizeFailed:  in.FinalizeFailed,
	}
}

func toAPIHistogramSnapshot(in ytengine.HistogramSnapshot) HistogramSnapshot {
	return HistogramSnapshot{
		Count: in.Count,
		SumMS: in.SumMS,
		MaxMS: in.MaxMS,
		Buckets: HistogramBuckets{
			LE10:    in.Buckets.LE10,
			LE50:    in.Buckets.LE50,
			LE100:   in.Buckets.LE100,
			LE250:   in.Buckets.LE250,
			LE500:   in.Buckets.LE500,
			LE1000:  in.Buckets.LE1000,
			LE2500:  in.Buckets.LE2500,
			LE5000:  in.Buckets.LE5000,
			LE10000: in.Buckets.LE10000,
			LE30000: in.Buckets.LE30000,
			Inf:     in.Buckets.Inf,
		},
	}
}

func toAPIChannelSlotStats(in ytengine.ChannelSlotStatsSnapshot) ChannelSlotStatsSnapshot {
	return ChannelSlotStatsSnapshot{
		AcquiredCount: in.AcquiredCount,
		WaitCount:     in.WaitCount,
		CanceledCount: in.CanceledCount,
		WaitMSTotal:   in.WaitMSTotal,
		WaitMSMax:     in.WaitMSMax,
		WaitMS:        toAPIHistogramSnapshot(in.WaitMS),
	}
}

func toAPIYTDLPSlotStats(in ytengine.SlotStatsSnapshot) YTDLPSlotStatsSnapshot {
	return YTDLPSlotStatsSnapshot{
		Enabled:          in.Enabled,
		Active:           in.Active,
		Waiting:          in.Waiting,
		ConcurrencyLimit: in.ConcurrencyLimit,
		Total:            toAPIChannelSlotStats(in.Total),
		ByChannel: YTDLPChannelBreakdown{
			Anonymous: toAPIChannelSlotStats(in.ByChannel.Anonymous),
			Owner:     toAPIChannelSlotStats(in.ByChannel.Owner),
		},
	}
}

func toAPIShanghaiStageTiming(in shresolver.StageTimingSnapshot) ShanghaiStageTiming {
	return ShanghaiStageTiming{
		Count: in.Count,
		SumMS: in.SumMS,
		MaxMS: in.MaxMS,
	}
}

func toAPIShanghaiChannelStats(in shresolver.ChannelStatsSnapshot) ShanghaiChannelStats {
	return ShanghaiChannelStats{
		Hits:             in.Hits,
		Fallbacks:        in.Fallbacks,
		Canceled:         in.Canceled,
		QueueWaits:       in.QueueWaits,
		QueueGranted:     in.QueueGranted,
		QueueTimeouts:    in.QueueTimeouts,
		QueueWaitMSTotal: in.QueueWaitMSTotal,
		QueueWaitMSMax:   in.QueueWaitMSMax,
		FallbackReasons: ShanghaiFallbackReasons{
			Offline:          in.FallbackReasons.Offline,
			QueueTimeout:     in.FallbackReasons.QueueTimeout,
			WorkerTimeout:    in.FallbackReasons.WorkerTimeout,
			UpstreamEmpty:    in.FallbackReasons.UpstreamEmpty,
			DNSTimeout:       in.FallbackReasons.DNSTimeout,
			ValidationFailed: in.FallbackReasons.ValidationFailed,
			QualityMismatch:  in.FallbackReasons.QualityMismatch,
		},
		StageLatencyMS: ShanghaiStageLatency{
			RemoteWait: toAPIShanghaiStageTiming(in.StageLatencyMS.RemoteWait),
			Validate:   toAPIShanghaiStageTiming(in.StageLatencyMS.Validate),
			DNSLookup:  toAPIShanghaiStageTiming(in.StageLatencyMS.DNSLookup),
			Total:      toAPIShanghaiStageTiming(in.StageLatencyMS.Total),
		},
		DNSCacheHits:         in.DNSCacheHits,
		DNSCacheMisses:       in.DNSCacheMisses,
		DNSHostTimeouts:      in.DNSHostTimeouts,
		DNSHostErrors:        in.DNSHostErrors,
		DNSNonPublicRejected: in.DNSNonPublicRejected,
	}
}

func toAPIShanghaiStats(in shresolver.StatsSnapshot) ShanghaiStatsSnapshot {
	var versions []ShanghaiWorkerVersionSnapshot
	if len(in.WorkerVersions) > 0 {
		versions = make([]ShanghaiWorkerVersionSnapshot, len(in.WorkerVersions))
		for i, v := range in.WorkerVersions {
			versions[i] = ShanghaiWorkerVersionSnapshot{
				Version:        v.Version,
				ConnectedNodes: v.ConnectedNodes,
				WaitingWorkers: v.WaitingWorkers,
				PendingTasks:   v.PendingTasks,
			}
		}
	}
	return ShanghaiStatsSnapshot{
		Enabled:        in.Enabled,
		Mode:           in.Mode,
		WaitingWorkers: in.WaitingWorkers,
		ConnectedNodes: in.ConnectedNodes,
		QueuedTasks:    in.QueuedTasks,
		PendingTasks:   in.PendingTasks,
		WorkerVersions: versions,
		Total:          toAPIShanghaiChannelStats(in.Total),
		ByChannel: ShanghaiChannelBreakdown{
			Anonymous: toAPIShanghaiChannelStats(in.ByChannel.Anonymous),
			Owner:     toAPIShanghaiChannelStats(in.ByChannel.Owner),
		},
		ByPlatform: ShanghaiPlatformBreakdown{
			Douyin:   toAPIShanghaiChannelStats(in.ByPlatform.Douyin),
			Bilibili: toAPIShanghaiChannelStats(in.ByPlatform.Bilibili),
		},
	}
}
