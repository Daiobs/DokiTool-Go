package shresolver

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/douyin"
)

const (
	// ChannelAnonymous identifies public visitor requests without DOKITOOL_OWNER_TOKEN.
	ChannelAnonymous = "anonymous"
	// ChannelOwner identifies requests authenticated with DOKITOOL_OWNER_TOKEN.
	ChannelOwner = "owner"
)

type channelContextKey struct{}

// NormalizeChannel maps any caller string onto the closed two-value channel set.
func NormalizeChannel(channel string) string {
	if channel == ChannelOwner {
		return ChannelOwner
	}
	return ChannelAnonymous
}

// WithChannel annotates ctx with the normalized request channel ("anonymous" or "owner")
// so Shanghai resolution outcomes can be attributed per channel without import cycles.
func WithChannel(ctx context.Context, channel string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, channelContextKey{}, NormalizeChannel(channel))
}

// ChannelFromContext extracts the normalized request channel ("anonymous" or "owner") from ctx.
func ChannelFromContext(ctx context.Context) string {
	if ctx == nil {
		return ChannelAnonymous
	}
	raw, _ := ctx.Value(channelContextKey{}).(string)
	return NormalizeChannel(raw)
}

const (
	chAnonIdx  = 0
	chOwnerIdx = 1
	numCh      = 2

	platDouyinIdx   = 0
	platBilibiliIdx = 1
	numPlat         = 2
)

func channelIndex(channel string) int {
	if channel == ChannelOwner {
		return chOwnerIdx
	}
	return chAnonIdx
}

type queueOutcome uint8

const (
	queueOutcomeOther queueOutcome = iota
	queueOutcomeGranted
	queueOutcomeTimeout
	queueOutcomeCanceled
)

type fallbackReason uint8

const (
	fallbackReasonNone fallbackReason = iota
	fallbackReasonOffline
	fallbackReasonQueueTimeout
	fallbackReasonWorkerTimeout
	fallbackReasonUpstreamEmpty
	fallbackReasonDNSTimeout
	fallbackReasonValidationFailed
	fallbackReasonQualityMismatch
)

type stageKind uint8

const (
	stageRemoteWait stageKind = iota
	stageValidate
	stageDNSLookup
	stageTotal
)

// FallbackReasonsSnapshot breaks down cumulative Shanghai fallbacks across a
// closed low-cardinality set of 7 failure causes (sum == Fallbacks).
type FallbackReasonsSnapshot struct {
	Offline          uint64 `json:"offline"`
	QueueTimeout     uint64 `json:"queue_timeout"`
	WorkerTimeout    uint64 `json:"worker_timeout"`
	UpstreamEmpty    uint64 `json:"upstream_empty"`
	DNSTimeout       uint64 `json:"dns_timeout"`
	ValidationFailed uint64 `json:"validation_failed"`
	QualityMismatch  uint64 `json:"quality_mismatch"`
}

// StageTimingSnapshot reports count, cumulative milliseconds, and max milliseconds
// for one Shanghai resolution pipeline stage.
type StageTimingSnapshot struct {
	Count uint64 `json:"count"`
	SumMS uint64 `json:"sum_ms"`
	MaxMS uint64 `json:"max_ms"`
}

// StageLatencySnapshot separates Shanghai resolution latency into remote wait
// (cross-border dispatch + Shanghai upstream + callback), Tokyo validation,
// Tokyo DNS cache-miss lookups, and end-to-end total resolve duration.
type StageLatencySnapshot struct {
	RemoteWait StageTimingSnapshot `json:"remote_wait"`
	Validate   StageTimingSnapshot `json:"validate"`
	DNSLookup  StageTimingSnapshot `json:"dns_lookup"`
	Total      StageTimingSnapshot `json:"total"`
}

// ChannelStatsSnapshot reports Shanghai resolution outcomes, 300ms broker queue
// wait metrics, low-cardinality fallback reasons, and per-stage latency telemetry
// for one channel or platform slice (or the sum across channels).
type ChannelStatsSnapshot struct {
	Hits                 uint64                  `json:"hits"`
	Fallbacks            uint64                  `json:"fallbacks"`
	Canceled             uint64                  `json:"canceled"`
	QueueWaits           uint64                  `json:"queue_waits"`
	QueueGranted         uint64                  `json:"queue_granted"`
	QueueTimeouts        uint64                  `json:"queue_timeouts"`
	QueueWaitMSTotal     uint64                  `json:"queue_wait_ms_total"`
	QueueWaitMSMax       uint64                  `json:"queue_wait_ms_max"`
	FallbackReasons      FallbackReasonsSnapshot `json:"fallback_reasons"`
	StageLatencyMS       StageLatencySnapshot    `json:"stage_latency_ms"`
	DNSCacheHits         uint64                  `json:"dns_cache_hits"`
	DNSCacheMisses       uint64                  `json:"dns_cache_misses"`
	DNSHostTimeouts      uint64                  `json:"dns_host_timeouts"`
	DNSHostErrors        uint64                  `json:"dns_host_errors"`
	DNSNonPublicRejected uint64                  `json:"dns_non_public_rejected"`
}

// ChannelBreakdown separates Shanghai resolution metrics between anonymous visitors and owner callers.
type ChannelBreakdown struct {
	Anonymous ChannelStatsSnapshot `json:"anonymous"`
	Owner     ChannelStatsSnapshot `json:"owner"`
}

// PlatformBreakdown separates Shanghai resolution metrics by platform (Douyin vs Bilibili).
type PlatformBreakdown struct {
	Douyin   ChannelStatsSnapshot `json:"douyin"`
	Bilibili ChannelStatsSnapshot `json:"bilibili"`
}

// WorkerVersionSnapshot reports live Shanghai pull worker occupancy grouped
// strictly by sanitized build version/SHA without exposing per-node identifiers.
type WorkerVersionSnapshot struct {
	Version        string `json:"version"`
	ConnectedNodes int    `json:"connected_nodes"`
	WaitingWorkers int    `json:"waiting_workers"`
	PendingTasks   int    `json:"pending_tasks"`
}

// StatsSnapshot reports live gauges and cumulative counters for the Shanghai domestic exit channel.
type StatsSnapshot struct {
	Enabled        bool                    `json:"enabled"`
	Mode           string                  `json:"mode"`
	WaitingWorkers int                     `json:"waiting_workers"`
	ConnectedNodes int                     `json:"connected_nodes"`
	QueuedTasks    int                     `json:"queued_tasks"`
	PendingTasks   int                     `json:"pending_tasks"`
	WorkerVersions []WorkerVersionSnapshot `json:"worker_versions,omitempty"`
	Total          ChannelStatsSnapshot    `json:"total"`
	ByChannel      ChannelBreakdown        `json:"by_channel"`
	ByPlatform     PlatformBreakdown       `json:"by_platform"`
}

// StatsProvider is implemented by Shanghai resolvers (*PullBroker and *Client)
// that expose aggregate telemetry snapshots.
type StatsProvider interface {
	ShanghaiStatsSnapshot() StatsSnapshot
}

type stageTimingCounters struct {
	count atomic.Uint64
	nsSum atomic.Uint64
	nsMax atomic.Uint64
}

func (t *stageTimingCounters) observe(d time.Duration) {
	if d < 0 {
		d = 0
	}
	ns := uint64(d.Nanoseconds())
	t.count.Add(1)
	t.nsSum.Add(ns)
	for {
		cur := t.nsMax.Load()
		if ns <= cur || t.nsMax.CompareAndSwap(cur, ns) {
			break
		}
	}
}

func (t *stageTimingCounters) snapshot() StageTimingSnapshot {
	return StageTimingSnapshot{
		Count: t.count.Load(),
		SumMS: t.nsSum.Load() / 1_000_000,
		MaxMS: t.nsMax.Load() / 1_000_000,
	}
}

func mergeStageTiming(a, b StageTimingSnapshot) StageTimingSnapshot {
	return StageTimingSnapshot{
		Count: a.Count + b.Count,
		SumMS: a.SumMS + b.SumMS,
		MaxMS: max(a.MaxMS, b.MaxMS),
	}
}

type fallbackReasonCounters struct {
	offline          atomic.Uint64
	queueTimeout     atomic.Uint64
	workerTimeout    atomic.Uint64
	upstreamEmpty    atomic.Uint64
	dnsTimeout       atomic.Uint64
	validationFailed atomic.Uint64
	qualityMismatch  atomic.Uint64
}

func (f *fallbackReasonCounters) add(reason fallbackReason) {
	switch reason {
	case fallbackReasonOffline:
		f.offline.Add(1)
	case fallbackReasonQueueTimeout:
		f.queueTimeout.Add(1)
	case fallbackReasonWorkerTimeout:
		f.workerTimeout.Add(1)
	case fallbackReasonUpstreamEmpty:
		f.upstreamEmpty.Add(1)
	case fallbackReasonDNSTimeout:
		f.dnsTimeout.Add(1)
	case fallbackReasonQualityMismatch:
		f.qualityMismatch.Add(1)
	default:
		f.validationFailed.Add(1)
	}
}

func (f *fallbackReasonCounters) snapshot() FallbackReasonsSnapshot {
	return FallbackReasonsSnapshot{
		Offline:          f.offline.Load(),
		QueueTimeout:     f.queueTimeout.Load(),
		WorkerTimeout:    f.workerTimeout.Load(),
		UpstreamEmpty:    f.upstreamEmpty.Load(),
		DNSTimeout:       f.dnsTimeout.Load(),
		ValidationFailed: f.validationFailed.Load(),
		QualityMismatch:  f.qualityMismatch.Load(),
	}
}

func mergeFallbackReasons(a, b FallbackReasonsSnapshot) FallbackReasonsSnapshot {
	return FallbackReasonsSnapshot{
		Offline:          a.Offline + b.Offline,
		QueueTimeout:     a.QueueTimeout + b.QueueTimeout,
		WorkerTimeout:    a.WorkerTimeout + b.WorkerTimeout,
		UpstreamEmpty:    a.UpstreamEmpty + b.UpstreamEmpty,
		DNSTimeout:       a.DNSTimeout + b.DNSTimeout,
		ValidationFailed: a.ValidationFailed + b.ValidationFailed,
		QualityMismatch:  a.QualityMismatch + b.QualityMismatch,
	}
}

type channelCounters struct {
	hits                 atomic.Uint64
	fallbacks            atomic.Uint64
	canceled             atomic.Uint64
	queueWaits           atomic.Uint64
	queueGranted         atomic.Uint64
	queueTimeouts        atomic.Uint64
	queueWaitNsSum       atomic.Uint64
	queueWaitNsMax       atomic.Uint64
	fallbackReasons      fallbackReasonCounters
	remoteWait           stageTimingCounters
	validate             stageTimingCounters
	dnsLookup            stageTimingCounters
	totalResolve         stageTimingCounters
	dnsCacheHits         atomic.Uint64
	dnsCacheMisses       atomic.Uint64
	dnsHostTimeouts      atomic.Uint64
	dnsHostErrors        atomic.Uint64
	dnsNonPublicRejected atomic.Uint64
}

func (c *channelCounters) snapshot() ChannelStatsSnapshot {
	return ChannelStatsSnapshot{
		Hits:             c.hits.Load(),
		Fallbacks:        c.fallbacks.Load(),
		Canceled:         c.canceled.Load(),
		QueueWaits:       c.queueWaits.Load(),
		QueueGranted:     c.queueGranted.Load(),
		QueueTimeouts:    c.queueTimeouts.Load(),
		QueueWaitMSTotal: c.queueWaitNsSum.Load() / 1_000_000,
		QueueWaitMSMax:   c.queueWaitNsMax.Load() / 1_000_000,
		FallbackReasons:  c.fallbackReasons.snapshot(),
		StageLatencyMS: StageLatencySnapshot{
			RemoteWait: c.remoteWait.snapshot(),
			Validate:   c.validate.snapshot(),
			DNSLookup:  c.dnsLookup.snapshot(),
			Total:      c.totalResolve.snapshot(),
		},
		DNSCacheHits:         c.dnsCacheHits.Load(),
		DNSCacheMisses:       c.dnsCacheMisses.Load(),
		DNSHostTimeouts:      c.dnsHostTimeouts.Load(),
		DNSHostErrors:        c.dnsHostErrors.Load(),
		DNSNonPublicRejected: c.dnsNonPublicRejected.Load(),
	}
}

type shanghaiCounters struct {
	channels  [numCh]channelCounters
	platforms [numPlat]channelCounters
}

func recordCounterQueueWait(c *channelCounters, d time.Duration, outcome queueOutcome) {
	c.queueWaits.Add(1)
	switch outcome {
	case queueOutcomeGranted:
		c.queueGranted.Add(1)
	case queueOutcomeTimeout:
		c.queueTimeouts.Add(1)
	}
	ns := uint64(d.Nanoseconds())
	c.queueWaitNsSum.Add(ns)
	for {
		cur := c.queueWaitNsMax.Load()
		if ns <= cur || c.queueWaitNsMax.CompareAndSwap(cur, ns) {
			break
		}
	}
}

func (s *shanghaiCounters) recordQueueWait(chIdx, platIdx int, d time.Duration, outcome queueOutcome) {
	if d < 0 {
		d = 0
	}
	recordCounterQueueWait(&s.channels[chIdx], d, outcome)
	recordCounterQueueWait(&s.platforms[platIdx], d, outcome)
}

func observeCounterStage(c *channelCounters, stage stageKind, d time.Duration) {
	switch stage {
	case stageRemoteWait:
		c.remoteWait.observe(d)
	case stageValidate:
		c.validate.observe(d)
	case stageDNSLookup:
		c.dnsLookup.observe(d)
	case stageTotal:
		c.totalResolve.observe(d)
	}
}

func (s *shanghaiCounters) recordStageDuration(parent context.Context, platIdx int, stage stageKind, d time.Duration) {
	chIdx := channelIndex(ChannelFromContext(parent))
	observeCounterStage(&s.channels[chIdx], stage, d)
	observeCounterStage(&s.platforms[platIdx], stage, d)
}

func (s *shanghaiCounters) recordDNSCacheStats(parent context.Context, platIdx int, meta dnsCheckTelemetry) {
	chIdx := channelIndex(ChannelFromContext(parent))
	if meta.cacheHits > 0 {
		s.channels[chIdx].dnsCacheHits.Add(meta.cacheHits)
		s.platforms[platIdx].dnsCacheHits.Add(meta.cacheHits)
	}
	if meta.cacheMisses > 0 {
		s.channels[chIdx].dnsCacheMisses.Add(meta.cacheMisses)
		s.platforms[platIdx].dnsCacheMisses.Add(meta.cacheMisses)
		observeCounterStage(&s.channels[chIdx], stageDNSLookup, meta.lookupDur)
		observeCounterStage(&s.platforms[platIdx], stageDNSLookup, meta.lookupDur)
	}
	if n := uint64(len(meta.timedOutHosts)); n > 0 {
		s.channels[chIdx].dnsHostTimeouts.Add(n)
		s.platforms[platIdx].dnsHostTimeouts.Add(n)
	}
	if meta.hostErrors > 0 {
		s.channels[chIdx].dnsHostErrors.Add(meta.hostErrors)
		s.platforms[platIdx].dnsHostErrors.Add(meta.hostErrors)
	}
	if meta.nonPublicRejects > 0 {
		s.channels[chIdx].dnsNonPublicRejected.Add(meta.nonPublicRejects)
		s.platforms[platIdx].dnsNonPublicRejected.Add(meta.nonPublicRejects)
	}
}

func (s *shanghaiCounters) recordResolveOutcome(parent context.Context, platIdx int, err error) {
	s.recordResolveOutcomeWithReason(parent, platIdx, err, fallbackReasonNone)
}

func (s *shanghaiCounters) recordResolveOutcomeWithReason(parent context.Context, platIdx int, err error, reason fallbackReason) {
	chIdx := channelIndex(ChannelFromContext(parent))
	if err == nil {
		s.channels[chIdx].hits.Add(1)
		s.platforms[platIdx].hits.Add(1)
		return
	}
	if errors.Is(err, douyin.ErrProtocolV1) {
		return
	}
	if parent != nil && parent.Err() != nil {
		s.channels[chIdx].canceled.Add(1)
		s.platforms[platIdx].canceled.Add(1)
		return
	}
	s.channels[chIdx].fallbacks.Add(1)
	s.platforms[platIdx].fallbacks.Add(1)
	s.channels[chIdx].fallbackReasons.add(reason)
	s.platforms[platIdx].fallbackReasons.add(reason)
}

func (s *shanghaiCounters) platformBreakdown() PlatformBreakdown {
	return PlatformBreakdown{
		Douyin:   s.platforms[platDouyinIdx].snapshot(),
		Bilibili: s.platforms[platBilibiliIdx].snapshot(),
	}
}

func (s *shanghaiCounters) snapshot(mode string, waitingWorkers, queuedTasks, pendingTasks int) StatsSnapshot {
	anon := s.channels[chAnonIdx].snapshot()
	owner := s.channels[chOwnerIdx].snapshot()
	return StatsSnapshot{
		Enabled:        true,
		Mode:           mode,
		WaitingWorkers: waitingWorkers,
		QueuedTasks:    queuedTasks,
		PendingTasks:   pendingTasks,
		ByChannel: ChannelBreakdown{
			Anonymous: anon,
			Owner:     owner,
		},
		ByPlatform: s.platformBreakdown(),
		Total: ChannelStatsSnapshot{
			Hits:             anon.Hits + owner.Hits,
			Fallbacks:        anon.Fallbacks + owner.Fallbacks,
			Canceled:         anon.Canceled + owner.Canceled,
			QueueWaits:       anon.QueueWaits + owner.QueueWaits,
			QueueGranted:     anon.QueueGranted + owner.QueueGranted,
			QueueTimeouts:    anon.QueueTimeouts + owner.QueueTimeouts,
			QueueWaitMSTotal: anon.QueueWaitMSTotal + owner.QueueWaitMSTotal,
			QueueWaitMSMax:   max(anon.QueueWaitMSMax, owner.QueueWaitMSMax),
			FallbackReasons:  mergeFallbackReasons(anon.FallbackReasons, owner.FallbackReasons),
			StageLatencyMS: StageLatencySnapshot{
				RemoteWait: mergeStageTiming(anon.StageLatencyMS.RemoteWait, owner.StageLatencyMS.RemoteWait),
				Validate:   mergeStageTiming(anon.StageLatencyMS.Validate, owner.StageLatencyMS.Validate),
				DNSLookup:  mergeStageTiming(anon.StageLatencyMS.DNSLookup, owner.StageLatencyMS.DNSLookup),
				Total:      mergeStageTiming(anon.StageLatencyMS.Total, owner.StageLatencyMS.Total),
			},
			DNSCacheHits:         anon.DNSCacheHits + owner.DNSCacheHits,
			DNSCacheMisses:       anon.DNSCacheMisses + owner.DNSCacheMisses,
			DNSHostTimeouts:      anon.DNSHostTimeouts + owner.DNSHostTimeouts,
			DNSHostErrors:        anon.DNSHostErrors + owner.DNSHostErrors,
			DNSNonPublicRejected: anon.DNSNonPublicRejected + owner.DNSNonPublicRejected,
		},
	}
}
