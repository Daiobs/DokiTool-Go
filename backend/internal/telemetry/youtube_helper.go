// Package telemetry defines dependency-free read-only telemetry value types
// shared across backend subsystem boundaries without reverse package imports.
package telemetry

// YouTubeHelperMaxChallengeCacheEntries is the single source of truth for the
// deterministic YouTube helper solver LRU entry capacity, shared by
// internal/platform/youtube and cmd/genstatstypes.
const YouTubeHelperMaxChallengeCacheEntries = 4096

// EJSPoolRecycleReasons counts persistent Deno EJS worker retirements across a
// closed low-cardinality set of reasons.
type EJSPoolRecycleReasons struct {
	MaxRequests    uint64 `json:"max_requests"`
	Unhealthy      uint64 `json:"unhealthy"`
	StaleEOF       uint64 `json:"stale_eof"`
	BurstIdleEvict uint64 `json:"burst_idle_evict"`
	RolloverEvict  uint64 `json:"rollover_evict"`
	TimeoutKill    uint64 `json:"timeout_kill"`
}

// EJSPoolStats exposes redacted, closed-vocabulary telemetry for the zero-permission
// Deno EJS worker pool (or oneshot fallback mode) in GET /api/stats.
type EJSPoolStats struct {
	Mode              string                `json:"mode"`
	MaxWorkers        int                   `json:"max_workers"`
	ActiveWorkers     int                   `json:"active_workers"`
	IdleWorkers       int                   `json:"idle_workers"`
	SpawningWorkers   int                   `json:"spawning_workers"`
	PoolWarmHits      uint64                `json:"pool_warm_hits"`
	PoolCompiles      uint64                `json:"pool_compiles"`
	ColdSpawns        uint64                `json:"cold_spawns"`
	StaleEOFRetries   uint64                `json:"stale_eof_retries"`
	OneshotSolves     uint64                `json:"oneshot_solves"`
	SolveLatencySumMS uint64                `json:"solve_latency_sum_ms"`
	SolveLatencyMaxMS uint64                `json:"solve_latency_max_ms"`
	RecyclesByReason  EJSPoolRecycleReasons `json:"recycles_by_reason"`
}

// YouTubeHelperStats exposes strictly redacted, closed-vocabulary telemetry for
// GET /api/stats (zero URLs, IPs, error messages, tokens, or local paths).
type YouTubeHelperStats struct {
	Enabled              bool         `json:"enabled"`
	DisabledByConfig     bool         `json:"disabled_by_config"`
	ActivePlayerCached   bool         `json:"active_player_cached"`
	ActiveVariant        string       `json:"active_variant"`
	RefreshAttempts      uint64       `json:"refresh_attempts"`
	RefreshSuccesses     uint64       `json:"refresh_successes"`
	RefreshFailures      uint64       `json:"refresh_failures"`
	CooldownSkips        uint64       `json:"cooldown_skips"`
	ConsecutiveFailures  int          `json:"consecutive_failures"`
	InCooldown           bool         `json:"in_cooldown"`
	ChallengeLRUEntries  int          `json:"challenge_lru_entries"`
	ChallengeLRUHits     uint64       `json:"challenge_lru_hits"`
	ChallengeLRUMisses   uint64       `json:"challenge_lru_misses"`
	FinalizeRequests     uint64       `json:"finalize_requests"`
	FinalizeOK           uint64       `json:"finalize_ok"`
	FinalizeErrors       uint64       `json:"finalize_errors"`
	FinalizeLatencySumMS uint64       `json:"finalize_latency_sum_ms"`
	FinalizeLatencyMaxMS uint64       `json:"finalize_latency_max_ms"`
	EJSPool              EJSPoolStats `json:"ejs_pool"`
}
