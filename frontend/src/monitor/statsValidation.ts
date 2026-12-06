// ============================================================================
// Runtime Validation Guards for `/api/stats?schema_version=1.0`
// Self-contained module (zero extension, DOM, or Chrome API dependencies)
// ============================================================================

import type {
  AdmissionPoolSnapshot,
  AdmissionRejectionsSnapshot,
  CircuitBreakerPlatformSnapshot,
  DailyStatsBucket,
  HourlyStatsBucket,
  RequestFailureAttribution,
  RequestRoleBreakdown,
  RequestTrafficSourceOutcomeBreakdown,
  RuntimeConfigSnapshot,
  RuntimePolicySummary,
  ShanghaiChannelStats,
  ShanghaiFallbackReasons,
  ShanghaiStageLatency,
  ShanghaiStageTiming,
  ShanghaiWorkerVersionSnapshot,
  StatsSnapshot,
  TikTokRiskStatsSnapshot,
  TrafficSourceOutcomeCounts,
  YouTubeHelperStatsSnapshot,
  YTDLPCompartmentPoolSnapshot,
  YTDLPPoolsSnapshot,
  YTDLPStatsSnapshot,
} from "./statsTypes.generated";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegFiniteNum(value: unknown): value is number {
  return isFiniteNum(value) && value >= 0;
}

function isValidAdmissionPool(raw: unknown): raw is AdmissionPoolSnapshot {
  if (!isRecord(raw)) return false;
  return (
    isFiniteNum(raw.active) &&
    isFiniteNum(raw.queued) &&
    isFiniteNum(raw.concurrency_limit) &&
    isFiniteNum(raw.queue_limit)
  );
}

function isValidAdmissionRejections(
  raw: unknown,
): raw is AdmissionRejectionsSnapshot {
  if (!isRecord(raw)) return false;
  return (
    isNonNegFiniteNum(raw.client_rate_limit) &&
    isNonNegFiniteNum(raw.client_concurrency) &&
    isNonNegFiniteNum(raw.global_rate_limit) &&
    isNonNegFiniteNum(raw.platform_rate_limit) &&
    isNonNegFiniteNum(raw.platform_concurrency) &&
    isNonNegFiniteNum(raw.queue_full) &&
    isNonNegFiniteNum(raw.queue_timeout) &&
    isNonNegFiniteNum(raw.client_table_full) &&
    isNonNegFiniteNum(raw.coalesce_global_limit) &&
    isNonNegFiniteNum(raw.coalesce_waiters_full) &&
    isNonNegFiniteNum(raw.finalize_body_gate) &&
    isNonNegFiniteNum(raw.auth_key_limit) &&
    isNonNegFiniteNum(raw.auth_failure_throttle)
  );
}

function isValidRequestRoleBreakdown(raw: unknown): raw is RequestRoleBreakdown {
  if (!isRecord(raw)) return false;
  return (
    isNonNegFiniteNum(raw.anonymous) &&
    isNonNegFiniteNum(raw.owner) &&
    isNonNegFiniteNum(raw.agent) &&
    isNonNegFiniteNum(raw.friend)
  );
}

function isValidTrafficSourceOutcomeCounts(
  raw: unknown,
): raw is TrafficSourceOutcomeCounts {
  if (!isRecord(raw)) return false;
  return (
    isNonNegFiniteNum(raw.total) &&
    isNonNegFiniteNum(raw.ok) &&
    isNonNegFiniteNum(raw.failed) &&
    isNonNegFiniteNum(raw.rate_limited)
  );
}

function isValidTrafficSourceOutcomeBreakdown(
  raw: unknown,
): raw is RequestTrafficSourceOutcomeBreakdown {
  if (!isRecord(raw)) return false;
  return (
    isValidTrafficSourceOutcomeCounts(raw.organic) &&
    isValidTrafficSourceOutcomeCounts(raw.patrol) &&
    isValidTrafficSourceOutcomeCounts(raw.smoke)
  );
}

function isValidFailureAttribution(
  raw: unknown,
): raw is RequestFailureAttribution {
  if (!isRecord(raw)) return false;
  return (
    isNonNegFiniteNum(raw.admission_429) &&
    isNonNegFiniteNum(raw.upstream_429) &&
    isNonNegFiniteNum(raw.circuit_open) &&
    isNonNegFiniteNum(raw.platform_disabled) &&
    isNonNegFiniteNum(raw.client_4xx) &&
    isNonNegFiniteNum(raw.upstream_failure)
  );
}

function isValidShanghaiWorkerVersion(
  raw: unknown,
): raw is ShanghaiWorkerVersionSnapshot {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.version === "string" &&
    raw.version.length > 0 &&
    isNonNegFiniteNum(raw.connected_nodes) &&
    isNonNegFiniteNum(raw.waiting_workers) &&
    isNonNegFiniteNum(raw.pending_tasks)
  );
}

function isValidYtdlpSnapshot(raw: unknown): raw is YTDLPStatsSnapshot {
  if (!isRecord(raw)) return false;
  return isFiniteNum(raw.active) && isFiniteNum(raw.concurrency_limit);
}

function isValidYtdlpCompartmentPool(
  raw: unknown,
): raw is YTDLPCompartmentPoolSnapshot {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.enabled === "boolean" &&
    isFiniteNum(raw.active) &&
    isFiniteNum(raw.queued) &&
    isFiniteNum(raw.concurrency_limit) &&
    isFiniteNum(raw.queue_limit) &&
    isFiniteNum(raw.waited) &&
    isFiniteNum(raw.granted) &&
    isFiniteNum(raw.timeout) &&
    isFiniteNum(raw.full) &&
    isFiniteNum(raw.canceled) &&
    isFiniteNum(raw.wait_ms_total) &&
    isFiniteNum(raw.wait_ms_max)
  );
}

function isValidYtdlpPools(raw: unknown): raw is YTDLPPoolsSnapshot {
  if (!isRecord(raw)) return false;
  return (
    isValidYtdlpCompartmentPool(raw.youtube) &&
    isValidYtdlpCompartmentPool(raw.social) &&
    isValidYtdlpCompartmentPool(raw.generic) &&
    isValidYtdlpCompartmentPool(raw.youtube_ejs)
  );
}

function isValidEJSPoolStats(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  const recycles = raw.recycles_by_reason;
  if (
    !isRecord(recycles) ||
    !isNonNegFiniteNum(recycles.max_requests) ||
    !isNonNegFiniteNum(recycles.unhealthy) ||
    !isNonNegFiniteNum(recycles.stale_eof) ||
    !isNonNegFiniteNum(recycles.burst_idle_evict) ||
    !isNonNegFiniteNum(recycles.rollover_evict) ||
    !isNonNegFiniteNum(recycles.timeout_kill)
  ) {
    return false;
  }
  return (
    typeof raw.mode === "string" &&
    isNonNegFiniteNum(raw.max_workers) &&
    isNonNegFiniteNum(raw.active_workers) &&
    isNonNegFiniteNum(raw.idle_workers) &&
    isNonNegFiniteNum(raw.spawning_workers) &&
    isNonNegFiniteNum(raw.pool_warm_hits) &&
    isNonNegFiniteNum(raw.pool_compiles) &&
    isNonNegFiniteNum(raw.cold_spawns) &&
    isNonNegFiniteNum(raw.stale_eof_retries) &&
    isNonNegFiniteNum(raw.oneshot_solves) &&
    isNonNegFiniteNum(raw.solve_latency_sum_ms) &&
    isNonNegFiniteNum(raw.solve_latency_max_ms)
  );
}

export function isValidYouTubeHelperStats(
  raw: unknown,
): raw is YouTubeHelperStatsSnapshot {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.enabled === "boolean" &&
    typeof raw.disabled_by_config === "boolean" &&
    typeof raw.active_player_cached === "boolean" &&
    (raw.active_variant === "" ||
      raw.active_variant === "tv" ||
      raw.active_variant === "main") &&
    isNonNegFiniteNum(raw.refresh_attempts) &&
    isNonNegFiniteNum(raw.refresh_successes) &&
    isNonNegFiniteNum(raw.refresh_failures) &&
    isNonNegFiniteNum(raw.cooldown_skips) &&
    isNonNegFiniteNum(raw.consecutive_failures) &&
    typeof raw.in_cooldown === "boolean" &&
    isNonNegFiniteNum(raw.challenge_lru_entries) &&
    isNonNegFiniteNum(raw.challenge_lru_hits) &&
    isNonNegFiniteNum(raw.challenge_lru_misses) &&
    (raw.finalize_requests === undefined || isNonNegFiniteNum(raw.finalize_requests)) &&
    (raw.finalize_ok === undefined || isNonNegFiniteNum(raw.finalize_ok)) &&
    (raw.finalize_errors === undefined || isNonNegFiniteNum(raw.finalize_errors)) &&
    (raw.finalize_latency_sum_ms === undefined ||
      isNonNegFiniteNum(raw.finalize_latency_sum_ms)) &&
    (raw.finalize_latency_max_ms === undefined ||
      isNonNegFiniteNum(raw.finalize_latency_max_ms)) &&
    (raw.ejs_pool === undefined || isValidEJSPoolStats(raw.ejs_pool))
  );
}

export function isValidTikTokRiskStats(
  raw: unknown,
): raw is TikTokRiskStatsSnapshot {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.proxy_configured === "boolean" &&
    typeof raw.transport_mode === "string" &&
    isNonNegFiniteNum(raw.hydration_ok) &&
    isNonNegFiniteNum(raw.waf_blocked) &&
    isNonNegFiniteNum(raw.content_not_found) &&
    isNonNegFiniteNum(raw.play_302_ok) &&
    isNonNegFiniteNum(raw.play_302_failed) &&
    (raw.finalize_ok === undefined || isNonNegFiniteNum(raw.finalize_ok)) &&
    (raw.finalize_failed === undefined || isNonNegFiniteNum(raw.finalize_failed))
  );
}

function isValidShanghaiStageTiming(raw: unknown): raw is ShanghaiStageTiming {
  if (!isRecord(raw)) return false;
  return (
    isNonNegFiniteNum(raw.count) &&
    isNonNegFiniteNum(raw.sum_ms) &&
    isNonNegFiniteNum(raw.max_ms)
  );
}

export function isValidShanghaiFallbackReasons(
  raw: unknown,
): raw is ShanghaiFallbackReasons {
  if (!isRecord(raw)) return false;
  return (
    isNonNegFiniteNum(raw.offline) &&
    isNonNegFiniteNum(raw.queue_timeout) &&
    isNonNegFiniteNum(raw.worker_timeout) &&
    isNonNegFiniteNum(raw.upstream_empty) &&
    isNonNegFiniteNum(raw.dns_timeout) &&
    isNonNegFiniteNum(raw.validation_failed) &&
    isNonNegFiniteNum(raw.quality_mismatch)
  );
}

export function isValidShanghaiStageLatency(
  raw: unknown,
): raw is ShanghaiStageLatency {
  if (!isRecord(raw)) return false;
  return (
    isValidShanghaiStageTiming(raw.remote_wait) &&
    isValidShanghaiStageTiming(raw.validate) &&
    isValidShanghaiStageTiming(raw.dns_lookup) &&
    isValidShanghaiStageTiming(raw.total)
  );
}

function isValidOptionalShanghaiTelemetry(
  raw: unknown,
): raw is ShanghaiChannelStats {
  if (!isRecord(raw)) return true;
  if (
    raw.fallback_reasons !== undefined &&
    !isValidShanghaiFallbackReasons(raw.fallback_reasons)
  ) {
    return false;
  }
  if (
    raw.stage_latency_ms !== undefined &&
    !isValidShanghaiStageLatency(raw.stage_latency_ms)
  ) {
    return false;
  }
  if (raw.dns_cache_hits !== undefined && !isNonNegFiniteNum(raw.dns_cache_hits)) {
    return false;
  }
  if (
    raw.dns_cache_misses !== undefined &&
    !isNonNegFiniteNum(raw.dns_cache_misses)
  ) {
    return false;
  }
  if (
    raw.dns_host_timeouts !== undefined &&
    !isNonNegFiniteNum(raw.dns_host_timeouts)
  ) {
    return false;
  }
  if (
    raw.dns_host_errors !== undefined &&
    !isNonNegFiniteNum(raw.dns_host_errors)
  ) {
    return false;
  }
  if (
    raw.dns_non_public_rejected !== undefined &&
    !isNonNegFiniteNum(raw.dns_non_public_rejected)
  ) {
    return false;
  }
  return true;
}

export function isValidCircuitBreakerPlatform(
  raw: unknown,
): raw is CircuitBreakerPlatformSnapshot {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.platform === "string" &&
    (raw.state === "closed" ||
      raw.state === "open" ||
      raw.state === "half_open") &&
    isNonNegFiniteNum(raw.consecutive_failures) &&
    isNonNegFiniteNum(raw.window_failures) &&
    isNonNegFiniteNum(raw.window_total) &&
    typeof raw.open_until === "string" &&
    typeof raw.disabled_by_config === "boolean" &&
    (raw.open_trips === undefined || isNonNegFiniteNum(raw.open_trips)) &&
    (raw.fast_fail_rejects === undefined ||
      isNonNegFiniteNum(raw.fast_fail_rejects))
  );
}

export function isValidGenericCircuitBreaker(
  raw: unknown,
): raw is CircuitBreakerPlatformSnapshot {
  return (
    isValidCircuitBreakerPlatform(raw) && raw.platform === "ytdlp_generic"
  );
}

function isValidRuntimePolicySummary(
  raw: unknown,
): raw is RuntimePolicySummary {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.config_file_active === "boolean" &&
    isFiniteNum(raw.reload_count) &&
    typeof raw.last_reloaded_at === "string" &&
    isFiniteNum(raw.youtube_slots) &&
    isFiniteNum(raw.social_slots) &&
    isFiniteNum(raw.generic_slots) &&
    isFiniteNum(raw.youtube_ejs_concurrency) &&
    isFiniteNum(raw.fast_per_platform_max_concurrency) &&
    typeof raw.circuit_breaker_enabled === "boolean" &&
    Array.isArray(raw.disabled_platforms) &&
    raw.disabled_platforms.every((item) => typeof item === "string") &&
    isFiniteNum(raw.youtube_parse_ttl_seconds) &&
    isFiniteNum(raw.stale_if_error_ttl_seconds) &&
    isFiniteNum(raw.upstream_blocked_neg_ttl_seconds)
  );
}

function isValidRuntimeConfig(raw: unknown): raw is RuntimeConfigSnapshot {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.version === "string" &&
    typeof raw.shanghai_mode === "string" &&
    typeof raw.shanghai_bilibili === "boolean" &&
    typeof raw.bilibili_dash === "boolean" &&
    typeof raw.youtube_helper === "boolean" &&
    (raw.ejs_mode === undefined || typeof raw.ejs_mode === "string") &&
    typeof raw.xhs_transport === "string" &&
    typeof raw.ytdlp_enabled === "boolean" &&
    typeof raw.ytdlp_generic_enabled === "boolean" &&
    typeof raw.tbvideo_pipigx === "boolean" &&
    typeof raw.tbvideo_zuiyou === "boolean" &&
    typeof raw.stats_persistence_enabled === "boolean"
  );
}

function isValidDailyBucket(raw: unknown): raw is DailyStatsBucket {
  if (!isRecord(raw)) return false;
  if (
    typeof raw.date !== "string" ||
    !isFiniteNum(raw.total) ||
    !isFiniteNum(raw.ok) ||
    !isFiniteNum(raw.failed) ||
    !isFiniteNum(raw.cache_hits) ||
    !isFiniteNum(raw.shanghai_hits)
  ) {
    return false;
  }
  if (
    (raw.synthetic_probe_total !== undefined &&
      !isNonNegFiniteNum(raw.synthetic_probe_total)) ||
    (raw.synthetic_probe_ok !== undefined &&
      !isNonNegFiniteNum(raw.synthetic_probe_ok)) ||
    (raw.synthetic_probe_failed !== undefined &&
      !isNonNegFiniteNum(raw.synthetic_probe_failed)) ||
    (raw.youtube_finalize_ok !== undefined &&
      !isNonNegFiniteNum(raw.youtube_finalize_ok)) ||
    (raw.youtube_finalize_failed !== undefined &&
      !isNonNegFiniteNum(raw.youtube_finalize_failed)) ||
    (raw.tiktok_finalize_ok !== undefined &&
      !isNonNegFiniteNum(raw.tiktok_finalize_ok)) ||
    (raw.tiktok_finalize_failed !== undefined &&
      !isNonNegFiniteNum(raw.tiktok_finalize_failed))
  ) {
    return false;
  }
  if (!isRecord(raw.latency_ms)) return false;
  if (
    !isFiniteNum(raw.latency_ms.p50_ms) ||
    !isFiniteNum(raw.latency_ms.p95_ms) ||
    !isFiniteNum(raw.latency_ms.max_ms)
  ) {
    return false;
  }
  if (!isRecord(raw.by_platform)) return false;
  for (const platStats of Object.values(raw.by_platform)) {
    if (!isRecord(platStats)) return false;
    if (
      (platStats.admission_rate_limited !== undefined &&
        !isNonNegFiniteNum(platStats.admission_rate_limited)) ||
      (platStats.upstream_rate_limited !== undefined &&
        !isNonNegFiniteNum(platStats.upstream_rate_limited)) ||
      (platStats.egress_restricted !== undefined &&
        !isNonNegFiniteNum(platStats.egress_restricted)) ||
      (platStats.egress_proxied_blocked !== undefined &&
        !isNonNegFiniteNum(platStats.egress_proxied_blocked)) ||
      (platStats.synthetic_total !== undefined &&
        !isNonNegFiniteNum(platStats.synthetic_total)) ||
      (platStats.synthetic_ok !== undefined &&
        !isNonNegFiniteNum(platStats.synthetic_ok)) ||
      (platStats.synthetic_failed !== undefined &&
        !isNonNegFiniteNum(platStats.synthetic_failed))
    ) {
      return false;
    }
    if (platStats.synthetic_by_code !== undefined) {
      if (!isRecord(platStats.synthetic_by_code)) return false;
      for (const cnt of Object.values(platStats.synthetic_by_code)) {
        if (!isNonNegFiniteNum(cnt)) return false;
      }
    }
  }
  return true;
}

function isValidHourlyBucket(raw: unknown): raw is HourlyStatsBucket {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.hour_start === "string" &&
    isFiniteNum(raw.total) &&
    isFiniteNum(raw.ok) &&
    isFiniteNum(raw.failed) &&
    isFiniteNum(raw.cache_hits)
  );
}

export function isValidStatsSnapshot(raw: unknown): raw is StatsSnapshot {
  if (!isRecord(raw)) return false;
  if (
    typeof raw.started_at !== "string" ||
    typeof raw.generated_at !== "string" ||
    !isFiniteNum(raw.uptime_seconds)
  ) {
    return false;
  }

  if (
    !isRecord(raw.requests) ||
    !isFiniteNum(raw.requests.total) ||
    !isRecord(raw.requests.by_channel) ||
    !Array.isArray(raw.requests.by_platform_code_channel)
  ) {
    return false;
  }

  if (
    raw.requests.by_role !== undefined &&
    !isValidRequestRoleBreakdown(raw.requests.by_role)
  ) {
    return false;
  }

  if (
    raw.requests.by_traffic_source !== undefined &&
    (!isRecord(raw.requests.by_traffic_source) ||
      !isNonNegFiniteNum(raw.requests.by_traffic_source.organic) ||
      !isNonNegFiniteNum(raw.requests.by_traffic_source.patrol) ||
      !isNonNegFiniteNum(raw.requests.by_traffic_source.smoke))
  ) {
    return false;
  }

  if (
    raw.requests.by_traffic_source_outcome !== undefined &&
    !isValidTrafficSourceOutcomeBreakdown(raw.requests.by_traffic_source_outcome)
  ) {
    return false;
  }

  if (
    raw.requests.failure_attribution !== undefined &&
    !isValidFailureAttribution(raw.requests.failure_attribution)
  ) {
    return false;
  }

  if (
    raw.requests.endpoint_signals !== undefined &&
    (!isRecord(raw.requests.endpoint_signals) ||
      !isNonNegFiniteNum(raw.requests.endpoint_signals.parse_requests) ||
      !isNonNegFiniteNum(raw.requests.endpoint_signals.resolve_requests) ||
      !isNonNegFiniteNum(
        raw.requests.endpoint_signals.bilibili_explicit_part_requests,
      ) ||
      (raw.requests.endpoint_signals.bilibili_multi_part_parses !== undefined &&
        !isNonNegFiniteNum(
          raw.requests.endpoint_signals.bilibili_multi_part_parses,
        )))
  ) {
    return false;
  }

  if (
    raw.requests.admission_429_by_platform !== undefined &&
    (!Array.isArray(raw.requests.admission_429_by_platform) ||
      !raw.requests.admission_429_by_platform.every(
        (item) =>
          isRecord(item) &&
          typeof item.platform === "string" &&
          typeof item.channel === "string" &&
          isNonNegFiniteNum(item.count),
      ))
  ) {
    return false;
  }

  if (
    !isRecord(raw.cache) ||
    typeof raw.cache.enabled !== "boolean" ||
    !isFiniteNum(raw.cache.entries) ||
    !isFiniteNum(raw.cache.bytes) ||
    !isRecord(raw.cache.total)
  ) {
    return false;
  }

  if (
    raw.cache.total.stale_hits !== undefined &&
    !isFiniteNum(raw.cache.total.stale_hits)
  ) {
    return false;
  }

  if (
    !isRecord(raw.admission) ||
    !isRecord(raw.admission.fast) ||
    !isRecord(raw.admission.slow) ||
    !isRecord(raw.admission.owner)
  ) {
    return false;
  }

  if (
    raw.admission.resolve !== undefined &&
    !isValidAdmissionPool(raw.admission.resolve)
  ) {
    return false;
  }

  if (
    raw.admission.coalesce !== undefined &&
    !isValidAdmissionPool(raw.admission.coalesce)
  ) {
    return false;
  }

  if (
    raw.admission.generic_slow !== undefined &&
    !isValidAdmissionPool(raw.admission.generic_slow)
  ) {
    return false;
  }

  if (
    raw.admission.rejections !== undefined &&
    !isValidAdmissionRejections(raw.admission.rejections)
  ) {
    return false;
  }

  if (!Array.isArray(raw.api_keys)) {
    return false;
  }

  if (!isValidYtdlpSnapshot(raw.ytdlp)) {
    return false;
  }

  if (
    raw.ytdlp_generic !== undefined &&
    !isValidYtdlpSnapshot(raw.ytdlp_generic)
  ) {
    return false;
  }

  if (raw.ytdlp_pools !== undefined && !isValidYtdlpPools(raw.ytdlp_pools)) {
    return false;
  }

  if (
    raw.youtube_helper !== undefined &&
    !isValidYouTubeHelperStats(raw.youtube_helper)
  ) {
    return false;
  }

  if (raw.tiktok !== undefined && !isValidTikTokRiskStats(raw.tiktok)) {
    return false;
  }

  if (
    raw.circuit_breakers !== undefined &&
    (!Array.isArray(raw.circuit_breakers) ||
      !raw.circuit_breakers.every(isValidCircuitBreakerPlatform))
  ) {
    return false;
  }

  if (
    raw.generic_circuit_breaker !== undefined &&
    !isValidGenericCircuitBreaker(raw.generic_circuit_breaker)
  ) {
    return false;
  }

  if (
    raw.runtime_policy !== undefined &&
    !isValidRuntimePolicySummary(raw.runtime_policy)
  ) {
    return false;
  }

  if (
    !isRecord(raw.shanghai) ||
    typeof raw.shanghai.enabled !== "boolean" ||
    typeof raw.shanghai.mode !== "string" ||
    !isFiniteNum(raw.shanghai.waiting_workers) ||
    (raw.shanghai.connected_nodes !== undefined &&
      !isNonNegFiniteNum(raw.shanghai.connected_nodes)) ||
    (raw.shanghai.worker_versions !== undefined &&
      (!Array.isArray(raw.shanghai.worker_versions) ||
        !raw.shanghai.worker_versions.every(isValidShanghaiWorkerVersion)))
  ) {
    return false;
  }

  if (
    (raw.shanghai.total !== undefined &&
      (!isRecord(raw.shanghai.total) ||
        !isValidOptionalShanghaiTelemetry(raw.shanghai.total))) ||
    (isRecord(raw.shanghai.by_channel) &&
      (!isValidOptionalShanghaiTelemetry(raw.shanghai.by_channel.anonymous) ||
        !isValidOptionalShanghaiTelemetry(raw.shanghai.by_channel.owner))) ||
    (isRecord(raw.shanghai.by_platform) &&
      (!isValidOptionalShanghaiTelemetry(raw.shanghai.by_platform.douyin) ||
        !isValidOptionalShanghaiTelemetry(raw.shanghai.by_platform.bilibili)))
  ) {
    return false;
  }

  if (
    !isRecord(raw.parse_latency_ms) ||
    !isRecord(raw.parse_latency_ms.total)
  ) {
    return false;
  }
  if (
    raw.parse_latency_cold_ms !== undefined &&
    (!isRecord(raw.parse_latency_cold_ms) ||
      !isRecord(raw.parse_latency_cold_ms.total))
  ) {
    return false;
  }

  if (!isValidRuntimeConfig(raw.runtime)) {
    return false;
  }

  if (!Array.isArray(raw.daily) || !raw.daily.every(isValidDailyBucket)) {
    return false;
  }

  if (!Array.isArray(raw.hourly) || !raw.hourly.every(isValidHourlyBucket)) {
    return false;
  }

  return true;
}
