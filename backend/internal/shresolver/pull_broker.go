package shresolver

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/bilibili"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/douyin"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	ClaimPath            = "/internal/shanghai/claim"
	ResultPath           = "/internal/shanghai/result"
	PullWait             = 15 * time.Second
	PullStaleClaimGrace  = 5 * time.Second
	DefaultPullQueueWait = 300 * time.Millisecond
	MaxPullQueueWait     = 1500 * time.Millisecond
	MinPullCapacity      = 1
	DefaultPullCapacity  = MaxPullWorkers * 2
	MaxPullCapacity      = 64
	pullCapacity         = DefaultPullCapacity
	pullQueueCapacity    = MaxPullWorkers * 4

	nodeCooldownThreshold     = 3
	nodeCooldownBase          = 5 * time.Second
	nodeCooldownMax           = 30 * time.Second
	maxReportedWorkerVersions = 16
	workerVersionOther        = "other"
)

// NormalizeNodeSlug validates an optional pull node identifier or region label
// (ASCII alphanumeric start, up to 64 chars of [A-Za-z0-9._-]). Invalid or empty
// inputs return "" so untrusted headers never create arbitrary high-cardinality keys.
func NormalizeNodeSlug(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) == 0 || len(s) > 64 {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return ""
		}
		if !isAlphaNum && c != '.' && c != '_' && c != '-' {
			return ""
		}
	}
	return s
}

// PullBrokerConfig configures multi-node PullBroker capacity and queue soaking.
// Zero values preserve existing single-node defaults (capacity=16, queueWait=300ms).
type PullBrokerConfig struct {
	MaxCapacity      int
	MaxClaimsPerNode int
	QueueWait        time.Duration
	QueueWaitSet     bool
}

// PullJob is a single-use lease. DeadlineMS is absolute; another poll cannot
// extend it. There is no replay or redelivery on worker disconnect.
// Legacy v1 jobs omit Protocol and AwemeID, and Douyin v2 jobs omit TaskType,
// BVID and CID so older workers/brokers with DisallowUnknownFields accept them
// byte-for-byte unchanged.
type PullJob struct {
	Protocol   int    `json:"protocol,omitempty"`
	TaskType   string `json:"task_type,omitempty"`
	TaskID     string `json:"task_id"`
	AttemptID  string `json:"attempt_id"`
	VideoID    string `json:"video_id,omitempty"`
	AwemeID    string `json:"aweme_id,omitempty"`
	BVID       string `json:"bvid,omitempty"`
	CID        int64  `json:"cid,omitempty"`
	Part       int64  `json:"part,omitempty"`
	DeadlineMS int64  `json:"deadline_ms"`
}

type PullResult struct {
	PullJob
	Result json.RawMessage `json:"result"` // Response (v1), WorkResponse (v2), bilibili.ShanghaiPlay, or null on failure
}

type pullDispatch struct {
	job        PullJob
	deadlineMS int64
}

type pullWaiter struct {
	ctx          context.Context
	protocol     int
	douyin       bool
	bilibili     bool
	bilibiliBVID bool
	nodeID       string
	region       string
	version      string
	job          chan pullDispatch
}

type nodeHealthKey struct {
	nodeID   string
	taskType string
}

type nodeHealthState struct {
	streak        int
	cooldownUntil time.Time
	lastFailure   time.Time
}

type pullTask struct {
	job        PullJob
	nodeID     string
	version    string
	deadlineMS int64
	ctx        context.Context
	result     chan json.RawMessage
	received   bool
}

type pullQueueOutcome struct {
	task *pullTask
	err  error
}

type pullQueueEntry struct {
	ctx      context.Context
	protocol int
	taskType string
	videoID  string
	awemeID  string
	bvid     string
	cid      int64
	part     int64
	ready    chan pullQueueOutcome
	done     bool
}

func supportsTask(headerVal, want string) bool {
	if headerVal == "" || want == "" {
		return false
	}
	for _, token := range strings.Split(headerVal, ",") {
		if strings.TrimSpace(token) == want {
			return true
		}
	}
	return false
}

func waiterMatchesTask(proto int, douyinCap, bilibiliCap, bilibiliBVIDCap bool, taskProto int, taskType string) bool {
	if taskType == TaskBilibiliBVID {
		return proto >= ProtocolV2 && bilibiliBVIDCap
	}
	if taskType == TaskBilibili {
		return proto >= ProtocolV2 && bilibiliCap
	}
	if !douyinCap {
		return false
	}
	if taskProto == ProtocolV2 {
		return proto >= ProtocolV2
	}
	return true
}

func normalizeHealthTaskType(taskType string) string {
	if taskType == TaskBilibili || taskType == TaskBilibiliBVID {
		return TaskBilibili
	}
	return TaskDouyin
}

// PullBroker matches requests immediately to waiting Shanghai workers, or holds
// requests in a bounded FIFO queue for up to DefaultPullQueueWait when a worker
// has claimed within PullWait+PullStaleClaimGrace so brief worker saturation or
// long-poll reconnects do not lose domestic routes while an offline Shanghai node
// still falls back immediately.
type PullBroker struct {
	responseValidator
	auth                    bearerAuth
	bilibiliEnabled         atomic.Bool
	maxCapacity             int
	maxClaimsPerNode        int
	queueWait               time.Duration
	queueCap                int
	pullWait                time.Duration
	resultReadTimeout       time.Duration
	bilibiliTimeout         time.Duration
	claimSlots, resultSlots chan struct{}
	mu                      sync.Mutex
	lastClaimAt             time.Time
	lastBilibiliClaimAt     time.Time
	lastBilibiliBVIDClaimAt time.Time
	dispatchSeq             uint64
	nodeLastDispatch        map[string]uint64
	activeClaims            map[string]int
	nodeLastClaim           map[nodeHealthKey]time.Time
	nodeHealth              map[nodeHealthKey]nodeHealthState
	waiting                 []*pullWaiter
	queue                   []*pullQueueEntry
	pending                 map[string]*pullTask
	stats                   shanghaiCounters
}

func NewPullBroker(token string) (*PullBroker, error) {
	return NewPullBrokerWithConfig(token, PullBrokerConfig{})
}

// NewPullBrokerWithConfig constructs a PullBroker with validated multi-node
// worker capacity (1..64, default 16) and bounded queue wait (0..1500ms, default 300ms).
func NewPullBrokerWithConfig(token string, cfg PullBrokerConfig) (*PullBroker, error) {
	auth, err := newBearerAuth(token)
	if err != nil {
		return nil, errUnavailable
	}
	maxCap := cfg.MaxCapacity
	if maxCap == 0 {
		maxCap = DefaultPullCapacity
	}
	if maxCap < MinPullCapacity || maxCap > MaxPullCapacity {
		return nil, errors.New("invalid Shanghai pull broker max capacity")
	}
	queueWait := DefaultPullQueueWait
	if cfg.QueueWaitSet {
		if cfg.QueueWait < 0 || cfg.QueueWait > MaxPullQueueWait {
			return nil, errors.New("invalid Shanghai pull broker queue wait")
		}
		queueWait = cfg.QueueWait
	} else if cfg.QueueWait != 0 {
		if cfg.QueueWait < 0 || cfg.QueueWait > MaxPullQueueWait {
			return nil, errors.New("invalid Shanghai pull broker queue wait")
		}
		queueWait = cfg.QueueWait
	}
	maxPerNode := cfg.MaxClaimsPerNode
	if maxPerNode == 0 {
		// Preserve 8+8 rolling-restart headroom for a single node (16 slots),
		// while bounding any single node to 16 slots on 32/64-slot multi-node brokers.
		maxPerNode = min(maxCap, MaxPullWorkers*2)
	}
	if maxPerNode < 1 || maxPerNode > maxCap {
		return nil, errors.New("invalid Shanghai pull broker max claims per node")
	}
	qCap := max(pullQueueCapacity, maxCap*2)
	return &PullBroker{
		responseValidator: newResponseValidator(),
		auth:              auth,
		maxCapacity:       maxCap,
		maxClaimsPerNode:  maxPerNode,
		queueWait:         queueWait,
		queueCap:          qCap,
		claimSlots:        make(chan struct{}, maxCap),
		resultSlots:       make(chan struct{}, maxCap),
		nodeLastDispatch:  make(map[string]uint64),
		activeClaims:      make(map[string]int),
		nodeLastClaim:     make(map[nodeHealthKey]time.Time),
		nodeHealth:        make(map[nodeHealthKey]nodeHealthState),
		pending:           make(map[string]*pullTask),
	}, nil
}

// MaxCapacity returns the broker's configured concurrent claim/pending worker ceiling.
func (b *PullBroker) MaxCapacity() int {
	if b == nil || b.maxCapacity <= 0 {
		return DefaultPullCapacity
	}
	return b.maxCapacity
}

// QueueWait returns the broker's configured bounded queue wait duration.
func (b *PullBroker) QueueWait() time.Duration {
	if b == nil {
		return 0
	}
	return b.queueWait
}

// WithLookupNetIP overrides host DNS validation for isolated tests and loopback harnesses.
func (b *PullBroker) WithLookupNetIP(fn func(context.Context, string, string) ([]netip.Addr, error)) *PullBroker {
	if b != nil && fn != nil {
		b.setLookup(fn)
	}
	return b
}

// WithDNSCacheTTL overrides the validator public-host DNS cache TTL (<=0 disables caching).
func (b *PullBroker) WithDNSCacheTTL(ttl time.Duration) *PullBroker {
	if b != nil {
		b.setDNSCacheTTL(ttl)
	}
	return b
}

// WithClock overrides wall-clock evaluation for deterministic expiry and queue-idle tests.
func (b *PullBroker) WithClock(now func() time.Time) *PullBroker {
	if b != nil && now != nil {
		b.setClock(now)
	}
	return b
}

// WithBilibili configures whether Japan dispatches and accepts Bilibili tasks
// over the Shanghai pull channel (disabled by default).
func (b *PullBroker) WithBilibili(enabled bool) *PullBroker {
	if b != nil {
		b.bilibiliEnabled.Store(enabled)
	}
	return b
}

// BilibiliEnabled reports whether Bilibili Shanghai task dispatch is enabled on b.
func (b *PullBroker) BilibiliEnabled() bool {
	return b != nil && b.bilibiliEnabled.Load()
}

func (b *PullBroker) currentTime() time.Time {
	return b.responseValidator.currentTime()
}

func (b *PullBroker) claimWait() time.Duration {
	if b != nil && b.pullWait > 0 {
		return b.pullWait
	}
	return PullWait
}

func (b *PullBroker) resultReadLimit() time.Duration {
	if b != nil && b.resultReadTimeout > 0 {
		return b.resultReadTimeout
	}
	return 3 * time.Second
}

func (b *PullBroker) biliTimeout() time.Duration {
	if b != nil && b.bilibiliTimeout > 0 {
		return b.bilibiliTimeout
	}
	return BilibiliTimeout
}

func (b *PullBroker) hasRecentClaimLocked() bool {
	if b.lastClaimAt.IsZero() {
		return false
	}
	return b.currentTime().Sub(b.lastClaimAt) <= PullWait+PullStaleClaimGrace
}

func (b *PullBroker) hasRecentBilibiliClaimLocked() bool {
	if b.lastBilibiliClaimAt.IsZero() {
		return false
	}
	return b.currentTime().Sub(b.lastBilibiliClaimAt) <= PullWait+PullStaleClaimGrace
}

func (b *PullBroker) hasRecentBilibiliBVIDClaimLocked() bool {
	if b.lastBilibiliBVIDClaimAt.IsZero() {
		return false
	}
	return b.currentTime().Sub(b.lastBilibiliBVIDClaimAt) <= PullWait+PullStaleClaimGrace
}

// SupportsBilibiliByBVID reports whether at least one connected or recently active
// Shanghai worker advertises TaskBilibiliBVID ("bilibili_bvid"), enabling parallel
// early Bilibili dispatch alongside Tokyo's /x/web-interface/view while remaining
// 100% rolling-upgrade compatible with older workers.
func (b *PullBroker) SupportsBilibiliByBVID() bool {
	if !b.BilibiliEnabled() {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, w := range b.waiting {
		if w.ctx.Err() == nil && w.bilibiliBVID {
			return true
		}
	}
	return b.hasRecentBilibiliBVIDClaimLocked()
}

func (b *PullBroker) newPullTaskLocked(ctx context.Context, protocol int, taskType, videoID, awemeID, bvid string, cid, part int64, nodeID string) *pullTask {
	return b.newPullTaskWithVersionLocked(ctx, protocol, taskType, videoID, awemeID, bvid, cid, part, nodeID, UnknownWorkerVersion)
}

func (b *PullBroker) newPullTaskWithVersionLocked(ctx context.Context, protocol int, taskType, videoID, awemeID, bvid string, cid, part int64, nodeID, version string) *pullTask {
	var ids [32]byte
	rand.Read(ids[:])
	deadline, _ := ctx.Deadline()
	deadlineMS := b.currentTime().Add(time.Until(deadline)).UnixMilli()
	job := PullJob{
		TaskID:     hex.EncodeToString(ids[:16]),
		AttemptID:  hex.EncodeToString(ids[16:]),
		DeadlineMS: deadline.UnixMilli(),
	}
	switch {
	case taskType == TaskBilibiliBVID:
		job.Protocol = ProtocolV2
		job.TaskType = TaskBilibiliBVID
		job.BVID = bvid
		job.Part = part
	case taskType == TaskBilibili:
		job.Protocol = ProtocolV2
		job.TaskType = TaskBilibili
		job.BVID = bvid
		job.CID = cid
	case protocol == ProtocolV2:
		job.Protocol = ProtocolV2
		job.AwemeID = awemeID
	default:
		job.VideoID = videoID
	}
	if nodeID == "" {
		nodeID = DefaultPullNodeID
	}
	b.dispatchSeq++
	if b.nodeLastDispatch == nil {
		b.nodeLastDispatch = make(map[string]uint64)
	}
	b.nodeLastDispatch[nodeID] = b.dispatchSeq
	if len(b.nodeLastDispatch) > b.MaxCapacity()*2 {
		b.pruneNodeDispatchLocked()
	}
	if version == "" {
		version = UnknownWorkerVersion
	}
	t := &pullTask{job: job, nodeID: nodeID, version: version, deadlineMS: deadlineMS, ctx: ctx, result: make(chan json.RawMessage, 1)}
	b.pending[job.TaskID] = t
	return t
}

func (b *PullBroker) pruneNodeDispatchLocked() {
	active := make(map[string]struct{}, len(b.waiting)+len(b.pending))
	for _, w := range b.waiting {
		if w.ctx.Err() == nil {
			active[w.nodeID] = struct{}{}
		}
	}
	for _, t := range b.pending {
		active[t.nodeID] = struct{}{}
	}
	for nodeID := range b.nodeLastDispatch {
		if _, ok := active[nodeID]; !ok {
			delete(b.nodeLastDispatch, nodeID)
		}
	}
}

func (b *PullBroker) maxNodeHistoryEntries() int {
	return max(b.MaxCapacity()*4, 32)
}

func (b *PullBroker) activeNodeSetLocked() map[string]struct{} {
	active := make(map[string]struct{}, len(b.waiting)+len(b.pending))
	for _, w := range b.waiting {
		if w.ctx.Err() == nil {
			active[w.nodeID] = struct{}{}
		}
	}
	for _, t := range b.pending {
		active[t.nodeID] = struct{}{}
	}
	return active
}

func (b *PullBroker) recordNodeClaimLocked(nodeID, taskType string, now time.Time) {
	if b.nodeLastClaim == nil {
		b.nodeLastClaim = make(map[nodeHealthKey]time.Time)
	}
	key := nodeHealthKey{nodeID: nodeID, taskType: normalizeHealthTaskType(taskType)}
	b.nodeLastClaim[key] = now
	limit := b.maxNodeHistoryEntries()
	if len(b.nodeLastClaim) <= limit {
		return
	}
	cutoff := now.Add(-(PullWait + PullStaleClaimGrace))
	for k, seenAt := range b.nodeLastClaim {
		if k != key && seenAt.Before(cutoff) {
			delete(b.nodeLastClaim, k)
		}
	}
	if len(b.nodeLastClaim) <= limit {
		return
	}
	active := b.activeNodeSetLocked()
	type claimEntry struct {
		key    nodeHealthKey
		seenAt time.Time
		active bool
	}
	entries := make([]claimEntry, 0, len(b.nodeLastClaim))
	for k, seenAt := range b.nodeLastClaim {
		if k == key {
			continue
		}
		_, isActive := active[k.nodeID]
		entries = append(entries, claimEntry{key: k, seenAt: seenAt, active: isActive})
	}
	// Evict inactive oldest entries first, keeping connected/pending nodes intact.
	slices.SortFunc(entries, func(a, b claimEntry) int {
		if a.active != b.active {
			if !a.active {
				return -1
			}
			return 1
		}
		if a.seenAt.Before(b.seenAt) {
			return -1
		}
		if a.seenAt.After(b.seenAt) {
			return 1
		}
		return 0
	})
	target := max(1, (limit*3)/4)
	for _, e := range entries {
		if len(b.nodeLastClaim) <= target {
			break
		}
		delete(b.nodeLastClaim, e.key)
	}
}

func (b *PullBroker) pruneNodeHealthLocked(keep nodeHealthKey, now time.Time) {
	limit := b.maxNodeHistoryEntries()
	if len(b.nodeHealth) <= limit {
		return
	}
	for k, v := range b.nodeHealth {
		if k != keep && !v.cooldownUntil.After(now) {
			delete(b.nodeHealth, k)
		}
	}
	if len(b.nodeHealth) <= limit {
		return
	}
	active := b.activeNodeSetLocked()
	type healthEntry struct {
		key    nodeHealthKey
		state  nodeHealthState
		active bool
	}
	entries := make([]healthEntry, 0, len(b.nodeHealth))
	for k, st := range b.nodeHealth {
		if k == keep {
			continue
		}
		_, isActive := active[k.nodeID]
		entries = append(entries, healthEntry{key: k, state: st, active: isActive})
	}
	slices.SortFunc(entries, func(a, b healthEntry) int {
		if a.active != b.active {
			if !a.active {
				return -1
			}
			return 1
		}
		if a.state.cooldownUntil.Before(b.state.cooldownUntil) {
			return -1
		}
		if a.state.cooldownUntil.After(b.state.cooldownUntil) {
			return 1
		}
		if a.state.lastFailure.Before(b.state.lastFailure) {
			return -1
		}
		if a.state.lastFailure.After(b.state.lastFailure) {
			return 1
		}
		return 0
	})
	target := max(1, (limit*3)/4)
	for _, e := range entries {
		if len(b.nodeHealth) <= target {
			break
		}
		delete(b.nodeHealth, e.key)
	}
}

// isValidEmptyV1OriginalResponse reports whether payload is a schema-valid v1
// Response for videoID that legitimately found zero >1080p original candidates
// (e.g., an ordinary <=1080p Douyin video resolved by a healthy legacy v1 worker).
func isValidEmptyV1OriginalResponse(videoID string, payload []byte) bool {
	if len(payload) == 0 || len(payload) > maxV1ResponseBytes || bytes.Equal(bytes.TrimSpace(payload), []byte("null")) {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(payload))
	d.UseNumber()
	d.DisallowUnknownFields()
	var res Response
	if d.Decode(&res) != nil || d.Decode(&struct{}{}) != io.EOF {
		return false
	}
	return res.VideoID == videoID && len(res.Candidates) == 0
}

// shouldRecordNodeValidationFailure classifies post-receipt validation failures
// between worker-node defects vs Tokyo-side DNS / benign upstream outcomes:
//   - Penalized (node fault): empty/null receipt, non-public/SSRF IP rejection,
//     or pre-DNS schema/URL/expiry/metadata/codec rejection (excluding valid v1
//     empty-candidate responses for normal <=1080p videos).
//   - Not penalized (non-node fault): caller cancellation, Tokyo-side DNS
//     timeouts, or Tokyo DNS lookup errors (NXDOMAIN/SERVFAIL) on syntactically
//     valid public hosts with zero non-public IP rejections.
func shouldRecordNodeValidationFailure(parent context.Context, isV1Original bool, videoID string, data []byte, reason fallbackReason, dnsMeta dnsCheckTelemetry, err error) bool {
	if err == nil || (parent != nil && parent.Err() != nil) {
		return false
	}
	if len(data) == 0 || bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return true
	}
	if reason == fallbackReasonDNSTimeout || dnsMeta.timedOut || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	if dnsMeta.nonPublicRejects > 0 {
		return true
	}
	if dnsMeta.hostErrors > 0 {
		return false
	}
	if isV1Original && isValidEmptyV1OriginalResponse(videoID, data) {
		return false
	}
	return reason == fallbackReasonValidationFailed
}

func (b *PullBroker) nodeCooldownUntilLocked(nodeID, taskType string, now time.Time) (time.Time, bool) {
	if b.nodeHealth == nil {
		return time.Time{}, false
	}
	st, ok := b.nodeHealth[nodeHealthKey{nodeID: nodeID, taskType: normalizeHealthTaskType(taskType)}]
	if !ok || !st.cooldownUntil.After(now) {
		return time.Time{}, false
	}
	return st.cooldownUntil, true
}

func (b *PullBroker) recordNodeSuccess(nodeID, taskType string) {
	if b == nil || nodeID == "" {
		return
	}
	key := nodeHealthKey{nodeID: nodeID, taskType: normalizeHealthTaskType(taskType)}
	b.mu.Lock()
	delete(b.nodeHealth, key)
	b.mu.Unlock()
}

func (b *PullBroker) recordNodeFailure(nodeID, taskType string) {
	if b == nil || nodeID == "" {
		return
	}
	key := nodeHealthKey{nodeID: nodeID, taskType: normalizeHealthTaskType(taskType)}
	b.mu.Lock()
	if b.nodeHealth == nil {
		b.nodeHealth = make(map[nodeHealthKey]nodeHealthState)
	}
	now := b.currentTime()
	st := b.nodeHealth[key]
	st.streak++
	st.lastFailure = now
	if st.streak >= nodeCooldownThreshold {
		shift := min(st.streak-nodeCooldownThreshold, 4)
		backoff := min(nodeCooldownBase<<shift, nodeCooldownMax)
		st.cooldownUntil = now.Add(backoff)
	}
	b.nodeHealth[key] = st
	b.pruneNodeHealthLocked(key, now)
	b.mu.Unlock()
}

func (b *PullBroker) hasHealthySiblingLocked(excludeNodeID, taskType string, now time.Time) bool {
	normTask := normalizeHealthTaskType(taskType)
	cutoff := now.Add(-(PullWait + PullStaleClaimGrace))
	for k, seenAt := range b.nodeLastClaim {
		if seenAt.Before(cutoff) {
			delete(b.nodeLastClaim, k)
			continue
		}
		if k.taskType != normTask || k.nodeID == excludeNodeID {
			continue
		}
		if _, cooling := b.nodeCooldownUntilLocked(k.nodeID, normTask, now); !cooling {
			return true
		}
	}
	for _, w := range b.waiting {
		if w.ctx.Err() != nil || w.nodeID == excludeNodeID {
			continue
		}
		if (normTask == TaskBilibili && !w.bilibili && !w.bilibiliBVID) || (normTask == TaskDouyin && !w.douyin) {
			continue
		}
		if _, cooling := b.nodeCooldownUntilLocked(w.nodeID, normTask, now); !cooling {
			return true
		}
	}
	for _, t := range b.pending {
		if t.nodeID == excludeNodeID || normalizeHealthTaskType(t.job.TaskType) != normTask {
			continue
		}
		if _, cooling := b.nodeCooldownUntilLocked(t.nodeID, normTask, now); !cooling {
			return true
		}
	}
	return false
}

// selectMatchingWaiterLocked picks the best waiting worker for a task:
//  0. strictly respects per-node in-flight pending lease cap (candInflight < maxClaimsPerNode),
//  1. healthy (not in per-(node,task) cooldown) strictly ahead of in-cooldown nodes
//     (if all matching waiters are in cooldown, fails open preferring earliest expiry),
//  2. fewest active in-flight leases on its node (balances upstream exit load),
//  3. least recently dispatched node (round-robin tie-breaker across nodes),
//  4. earliest waiting index (preserves strict FIFO within a single node).
func (b *PullBroker) selectMatchingWaiterLocked(protocol int, taskType string) int {
	bestIdx := -1
	perNodeLimit := b.maxClaimsPerNode
	if perNodeLimit <= 0 {
		perNodeLimit = b.MaxCapacity()
	}
	var inflightByNode map[string]int
	now := b.currentTime()
	bestCooling := false
	var bestCooldownUntil time.Time
	bestInflight := 0
	bestLastSeq := uint64(0)

	for i, w := range b.waiting {
		if !waiterMatchesTask(w.protocol, w.douyin, w.bilibili, w.bilibiliBVID, protocol, taskType) {
			continue
		}
		if inflightByNode == nil {
			// Compute active per-node counts lazily only once a capability match exists.
			inflightByNode = make(map[string]int, len(b.pending))
			for _, t := range b.pending {
				inflightByNode[t.nodeID]++
			}
		}
		candInflight := inflightByNode[w.nodeID]
		if candInflight >= perNodeLimit {
			continue
		}
		candUntil, candCooling := b.nodeCooldownUntilLocked(w.nodeID, taskType, now)
		if bestIdx < 0 {
			bestIdx = i
			bestCooling = candCooling
			bestCooldownUntil = candUntil
			bestInflight = candInflight
			bestLastSeq = b.nodeLastDispatch[w.nodeID]
			continue
		}
		candLastSeq := b.nodeLastDispatch[w.nodeID]

		better := false
		switch {
		case !candCooling && bestCooling:
			better = true
		case candCooling && !bestCooling:
			better = false
		case candCooling && bestCooling && !candUntil.Equal(bestCooldownUntil):
			better = candUntil.Before(bestCooldownUntil)
		default:
			better = candInflight < bestInflight || (candInflight == bestInflight && candLastSeq < bestLastSeq)
		}
		if better {
			bestIdx = i
			bestCooling = candCooling
			bestCooldownUntil = candUntil
			bestInflight = candInflight
			bestLastSeq = candLastSeq
		}
	}
	return bestIdx
}

func (b *PullBroker) drainQueueToWaitingLocked() {
	if len(b.queue) == 0 || len(b.waiting) == 0 || len(b.pending) >= b.MaxCapacity() {
		return
	}
	b.waiting = slices.DeleteFunc(b.waiting, func(w *pullWaiter) bool { return w.ctx.Err() != nil })
	now := b.currentTime()
	for i := 0; i < len(b.queue) && len(b.pending) < b.MaxCapacity() && len(b.waiting) > 0; {
		e := b.queue[i]
		if e.done {
			b.queue = slices.Delete(b.queue, i, i+1)
			continue
		}
		if err := e.ctx.Err(); err != nil {
			e.done = true
			b.queue = slices.Delete(b.queue, i, i+1)
			e.ready <- pullQueueOutcome{err: err}
			continue
		}
		idx := b.selectMatchingWaiterLocked(e.protocol, e.taskType)
		if idx < 0 {
			i++
			continue
		}
		w := b.waiting[idx]
		if _, cooling := b.nodeCooldownUntilLocked(w.nodeID, e.taskType, now); cooling && b.hasHealthySiblingLocked(w.nodeID, e.taskType, now) {
			i++
			continue
		}
		b.waiting = slices.Delete(b.waiting, idx, idx+1)
		e.done = true
		b.queue = slices.Delete(b.queue, i, i+1)
		t := b.newPullTaskWithVersionLocked(e.ctx, e.protocol, e.taskType, e.videoID, e.awemeID, e.bvid, e.cid, e.part, w.nodeID, w.version)
		w.job <- pullDispatch{job: t.job, deadlineMS: t.deadlineMS}
		e.ready <- pullQueueOutcome{task: t}
	}
}

func (b *PullBroker) acquireTask(ctx context.Context, protocol int, taskType, videoID, awemeID, bvid string, cid, part int64) (*pullTask, fallbackReason, error) {
	if err := ctx.Err(); err != nil {
		return nil, fallbackReasonWorkerTimeout, err
	}
	platIdx := platDouyinIdx
	if taskType == TaskBilibili || taskType == TaskBilibiliBVID {
		platIdx = platBilibiliIdx
	}

	b.mu.Lock()
	b.waiting = slices.DeleteFunc(b.waiting, func(w *pullWaiter) bool { return w.ctx.Err() != nil })
	b.queue = slices.DeleteFunc(b.queue, func(e *pullQueueEntry) bool { return e.done })

	if len(b.pending) < b.MaxCapacity() {
		now := b.currentTime()
		idx := b.selectMatchingWaiterLocked(protocol, taskType)
		if idx >= 0 {
			w := b.waiting[idx]
			_, cooling := b.nodeCooldownUntilLocked(w.nodeID, taskType, now)
			if !cooling || !b.hasHealthySiblingLocked(w.nodeID, taskType, now) {
				b.waiting = slices.Delete(b.waiting, idx, idx+1)
				t := b.newPullTaskWithVersionLocked(ctx, protocol, taskType, videoID, awemeID, bvid, cid, part, w.nodeID, w.version)
				w.job <- pullDispatch{job: t.job, deadlineMS: t.deadlineMS}
				b.mu.Unlock()
				return t, fallbackReasonNone, nil
			}
			// Selected waiter is in cooldown while an active healthy sibling exists
			// (e.g. busy in b.pending): defer into the bounded wait queue instead of
			// bypassing cooldown isolation via direct dispatch.
		} else if taskType == "" && protocol == ProtocolV2 && len(b.waiting) > 0 {
			// Only legacy v1 Douyin workers are waiting; preserve their claim so
			// ResolveOriginal can dispatch a v1 video_id lease after detail completes.
			for _, w := range b.waiting {
				if w.douyin && w.protocol < ProtocolV2 {
					b.mu.Unlock()
					return nil, fallbackReasonNone, douyin.ErrProtocolV1
				}
			}
		}
	} else if len(b.waiting) > 0 {
		b.mu.Unlock()
		return nil, fallbackReasonQueueTimeout, errUnavailable
	}

	wait := b.queueWait
	hasRecent := b.hasRecentClaimLocked()
	switch taskType {
	case TaskBilibiliBVID:
		hasRecent = b.hasRecentBilibiliBVIDClaimLocked()
	case TaskBilibili:
		hasRecent = b.hasRecentBilibiliClaimLocked()
	}
	if !hasRecent {
		b.mu.Unlock()
		return nil, fallbackReasonOffline, errUnavailable
	}
	if wait <= 0 || b.queueCap <= 0 || len(b.queue) >= b.queueCap {
		b.mu.Unlock()
		return nil, fallbackReasonQueueTimeout, errUnavailable
	}
	entry := &pullQueueEntry{
		ctx:      ctx,
		protocol: protocol,
		taskType: taskType,
		videoID:  videoID,
		awemeID:  awemeID,
		bvid:     bvid,
		cid:      cid,
		part:     part,
		ready:    make(chan pullQueueOutcome, 1),
	}
	b.queue = append(b.queue, entry)
	b.mu.Unlock()

	chIdx := channelIndex(ChannelFromContext(ctx))
	waitStart := time.Now()
	timer := time.NewTimer(wait)
	defer timer.Stop()

	select {
	case out := <-entry.ready:
		waitDur := time.Since(waitStart)
		if err := ctx.Err(); err != nil {
			if out.task != nil {
				b.mu.Lock()
				delete(b.pending, out.task.job.TaskID)
				b.drainQueueToWaitingLocked()
				b.mu.Unlock()
			}
			b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeCanceled)
			return nil, fallbackReasonWorkerTimeout, err
		}
		if out.task != nil {
			b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeGranted)
			return out.task, fallbackReasonNone, out.err
		}
		b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeOther)
		return nil, fallbackReasonQueueTimeout, out.err
	case <-ctx.Done():
		waitDur := time.Since(waitStart)
		b.mu.Lock()
		if !entry.done {
			entry.done = true
			b.queue = slices.DeleteFunc(b.queue, func(v *pullQueueEntry) bool { return v == entry })
			b.mu.Unlock()
			b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeCanceled)
			return nil, fallbackReasonWorkerTimeout, ctx.Err()
		}
		b.mu.Unlock()
		out := <-entry.ready
		if out.task != nil {
			b.mu.Lock()
			delete(b.pending, out.task.job.TaskID)
			b.drainQueueToWaitingLocked()
			b.mu.Unlock()
		}
		b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeCanceled)
		return nil, fallbackReasonWorkerTimeout, ctx.Err()
	case <-timer.C:
		waitDur := time.Since(waitStart)
		b.mu.Lock()
		if !entry.done {
			entry.done = true
			b.queue = slices.DeleteFunc(b.queue, func(v *pullQueueEntry) bool { return v == entry })
			b.mu.Unlock()
			b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeTimeout)
			return nil, fallbackReasonQueueTimeout, errUnavailable
		}
		b.mu.Unlock()
		out := <-entry.ready
		if err := ctx.Err(); err != nil {
			if out.task != nil {
				b.mu.Lock()
				delete(b.pending, out.task.job.TaskID)
				b.drainQueueToWaitingLocked()
				b.mu.Unlock()
			}
			b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeCanceled)
			return nil, fallbackReasonWorkerTimeout, err
		}
		if out.task != nil {
			b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeGranted)
			return out.task, fallbackReasonNone, out.err
		}
		b.stats.recordQueueWait(chIdx, platIdx, waitDur, queueOutcomeOther)
		return nil, fallbackReasonQueueTimeout, out.err
	}
}

// ResolveOriginal dispatches a v1 video_id lease using a two-phase budget bounded
// by parent (clientTimeout = 8s wire wait + capped validatorPostReceiptBudget = 2s
// Tokyo DNS validation, ResolveOriginalTotalBudget <= 10s).
func (b *PullBroker) ResolveOriginal(parent context.Context, videoID string) (rows []unified.Object, err error) {
	totalStart := time.Now()
	reason := fallbackReasonValidationFailed
	defer func() {
		if !errors.Is(err, douyin.ErrProtocolV1) {
			b.stats.recordStageDuration(parent, platDouyinIdx, stageTotal, time.Since(totalStart))
		}
		b.stats.recordResolveOutcomeWithReason(parent, platDouyinIdx, err, reason)
	}()
	if err = parent.Err(); err != nil {
		return nil, err
	}
	if !ValidVideoID(videoID) {
		return nil, errUnavailable
	}
	ctx, cancel := context.WithTimeout(parent, clientTimeout)
	defer cancel()
	task, acqReason, err := b.acquireTask(ctx, 0, "", videoID, "", "", 0, 0)
	if err != nil {
		reason = acqReason
		if acqReason == fallbackReasonQueueTimeout {
			unified.MarkShanghaiOverloadFallback(parent)
		}
		return nil, err
	}
	defer func() {
		b.mu.Lock()
		delete(b.pending, task.job.TaskID)
		b.drainQueueToWaitingLocked()
		b.mu.Unlock()
	}()
	remoteStart := time.Now()
	select {
	case <-ctx.Done():
		b.stats.recordStageDuration(parent, platDouyinIdx, stageRemoteWait, time.Since(remoteStart))
		if parent.Err() == nil {
			b.recordNodeFailure(task.nodeID, TaskDouyin)
		}
		reason = fallbackReasonWorkerTimeout
		return nil, ctx.Err()
	case data := <-task.result:
		b.stats.recordStageDuration(parent, platDouyinIdx, stageRemoteWait, time.Since(remoteStart))
		if err = ctx.Err(); err != nil {
			reason = fallbackReasonWorkerTimeout
			return nil, err
		}
		cancel()
		valStart := time.Now()
		valCtx, valCancel := b.validationContext(parent)
		defer valCancel()
		var dnsMeta dnsCheckTelemetry
		rows, reason, dnsMeta, err = b.validateResponseWithTelemetry(valCtx, videoID, data)
		b.stats.recordStageDuration(parent, platDouyinIdx, stageValidate, time.Since(valStart))
		b.stats.recordDNSCacheStats(parent, platDouyinIdx, dnsMeta)
		if err == nil {
			b.recordNodeSuccess(task.nodeID, TaskDouyin)
		} else if shouldRecordNodeValidationFailure(parent, true, videoID, data, reason, dnsMeta, err) {
			b.recordNodeFailure(task.nodeID, TaskDouyin)
		}
		return rows, err
	}
}

// ResolveWork dispatches a v2 Douyin aweme_id lease using a two-phase budget
// bounded by parent (WorkTimeout = 9s wire wait + capped validatorPostReceiptBudget
// = 2s Tokyo DNS validation, ResolveWorkTotalBudget <= 11s).
func (b *PullBroker) ResolveWork(parent context.Context, awemeID string) (work *douyin.ShanghaiWork, err error) {
	totalStart := time.Now()
	reason := fallbackReasonValidationFailed
	defer func() {
		if !errors.Is(err, douyin.ErrProtocolV1) {
			b.stats.recordStageDuration(parent, platDouyinIdx, stageTotal, time.Since(totalStart))
		}
		b.stats.recordResolveOutcomeWithReason(parent, platDouyinIdx, err, reason)
	}()
	if err = parent.Err(); err != nil {
		return nil, err
	}
	if !douyin.ValidAwemeID(awemeID) {
		return nil, errUnavailable
	}
	ctx, cancel := context.WithTimeout(parent, WorkTimeout)
	defer cancel()
	task, acqReason, err := b.acquireTask(ctx, ProtocolV2, "", "", awemeID, "", 0, 0)
	if err != nil {
		reason = acqReason
		if acqReason == fallbackReasonQueueTimeout {
			unified.MarkShanghaiOverloadFallback(parent)
		}
		return nil, err
	}
	defer func() {
		b.mu.Lock()
		delete(b.pending, task.job.TaskID)
		b.drainQueueToWaitingLocked()
		b.mu.Unlock()
	}()
	remoteStart := time.Now()
	select {
	case <-ctx.Done():
		b.stats.recordStageDuration(parent, platDouyinIdx, stageRemoteWait, time.Since(remoteStart))
		if parent.Err() == nil {
			b.recordNodeFailure(task.nodeID, TaskDouyin)
		}
		reason = fallbackReasonWorkerTimeout
		return nil, ctx.Err()
	case data := <-task.result:
		b.stats.recordStageDuration(parent, platDouyinIdx, stageRemoteWait, time.Since(remoteStart))
		if err = ctx.Err(); err != nil {
			reason = fallbackReasonWorkerTimeout
			return nil, err
		}
		cancel()
		valStart := time.Now()
		valCtx, valCancel := b.validationContext(parent)
		defer valCancel()
		var dnsMeta dnsCheckTelemetry
		work, reason, dnsMeta, err = b.validateWorkResponseWithTelemetry(valCtx, awemeID, data)
		b.stats.recordStageDuration(parent, platDouyinIdx, stageValidate, time.Since(valStart))
		b.stats.recordDNSCacheStats(parent, platDouyinIdx, dnsMeta)
		if err == nil {
			b.recordNodeSuccess(task.nodeID, TaskDouyin)
		} else if shouldRecordNodeValidationFailure(parent, false, "", data, reason, dnsMeta, err) {
			b.recordNodeFailure(task.nodeID, TaskDouyin)
		}
		return work, err
	}
}

// ResolveBilibili requests domestic Bilibili stream observations for (bvid, cid)
// using a two-phase budget bounded by parent (BilibiliTimeout = 3s wire wait +
// capped bilibiliValidatorPostReceiptBudget = 1.3s validation,
// ResolveBilibiliTotalBudget <= 4.3s) and immediately commits a hit outcome on success.
func (b *PullBroker) ResolveBilibili(parent context.Context, bvid string, cid int64) (*bilibili.ShanghaiPlay, error) {
	play, finish, err := b.ResolveBilibiliPending(parent, bvid, cid)
	if err != nil {
		return nil, err
	}
	if finish != nil {
		finish(true)
	}
	return play, nil
}

// ResolveBilibiliPending requests domestic Bilibili stream observations using a
// two-phase budget bounded by parent (BilibiliTimeout = 3s wire wait + capped
// bilibiliValidatorPostReceiptBudget = 1.3s validation, ResolveBilibiliTotalBudget
// <= 4.3s), deferring hit vs fallback classification until finish(matched) is
// called so quality-tier mismatches with Japan are counted as fallbacks monotonically.
func (b *PullBroker) ResolveBilibiliPending(parent context.Context, bvid string, cid int64) (play *bilibili.ShanghaiPlay, finish func(bool), err error) {
	if !b.BilibiliEnabled() {
		return nil, nil, errUnavailable
	}
	return b.resolveBilibiliPendingTask(parent, TaskBilibili, bvid, cid, 0)
}

// ResolveBilibiliByBVIDPending dispatches TaskBilibiliBVID ("bilibili_bvid")
// before Tokyo's /x/web-interface/view completes, allowing Shanghai to resolve
// (view -> cid -> playurl) domestically in parallel with Tokyo while still
// enforcing strict BVID/CID/UPOS/public-IP validation on receipt.
func (b *PullBroker) ResolveBilibiliByBVIDPending(parent context.Context, bvid string, part int64) (play *bilibili.ShanghaiPlay, finish func(bool), err error) {
	if !b.BilibiliEnabled() {
		return nil, nil, errUnavailable
	}
	return b.resolveBilibiliPendingTask(parent, TaskBilibiliBVID, bvid, 0, part)
}

func (b *PullBroker) resolveBilibiliPendingTask(parent context.Context, taskType, bvid string, cid, part int64) (play *bilibili.ShanghaiPlay, finish func(bool), err error) {
	totalStart := time.Now()
	reason := fallbackReasonValidationFailed
	defer func() {
		b.stats.recordStageDuration(parent, platBilibiliIdx, stageTotal, time.Since(totalStart))
		if err != nil {
			b.stats.recordResolveOutcomeWithReason(parent, platBilibiliIdx, err, reason)
		}
	}()
	if err = parent.Err(); err != nil {
		return nil, nil, err
	}
	if !bilibili.ValidBVID(bvid) {
		return nil, nil, errUnavailable
	}
	if taskType == TaskBilibiliBVID {
		if !bilibili.ValidPart(part) {
			return nil, nil, errUnavailable
		}
	} else if !bilibili.ValidCID(cid) {
		return nil, nil, errUnavailable
	}
	ctx, cancel := context.WithTimeout(parent, b.biliTimeout())
	defer cancel()
	task, acqReason, err := b.acquireTask(ctx, ProtocolV2, taskType, "", "", bvid, cid, part)
	if err != nil {
		reason = acqReason
		if acqReason == fallbackReasonQueueTimeout {
			unified.MarkShanghaiOverloadFallback(parent)
		}
		return nil, nil, err
	}
	defer func() {
		b.mu.Lock()
		delete(b.pending, task.job.TaskID)
		b.drainQueueToWaitingLocked()
		b.mu.Unlock()
	}()
	remoteStart := time.Now()
	select {
	case <-ctx.Done():
		b.stats.recordStageDuration(parent, platBilibiliIdx, stageRemoteWait, time.Since(remoteStart))
		if parent.Err() == nil {
			b.recordNodeFailure(task.nodeID, TaskBilibili)
		}
		reason = fallbackReasonWorkerTimeout
		return nil, nil, ctx.Err()
	case data := <-task.result:
		b.stats.recordStageDuration(parent, platBilibiliIdx, stageRemoteWait, time.Since(remoteStart))
		if err = ctx.Err(); err != nil {
			reason = fallbackReasonWorkerTimeout
			return nil, nil, err
		}
		cancel()
		valStart := time.Now()
		valCtx, valCancel := b.bilibiliValidationContext(parent)
		defer valCancel()
		var dnsMeta dnsCheckTelemetry
		play, reason, dnsMeta, err = b.validateBilibiliResponseWithTelemetry(valCtx, bvid, cid, data)
		b.stats.recordStageDuration(parent, platBilibiliIdx, stageValidate, time.Since(valStart))
		b.stats.recordDNSCacheStats(parent, platBilibiliIdx, dnsMeta)
		if err != nil {
			if shouldRecordNodeValidationFailure(parent, false, "", data, reason, dnsMeta, err) {
				b.recordNodeFailure(task.nodeID, TaskBilibili)
			}
			return nil, nil, err
		}
		b.recordNodeSuccess(task.nodeID, TaskBilibili)
		var once sync.Once
		finish = func(matched bool) {
			once.Do(func() {
				if matched {
					b.stats.recordResolveOutcomeWithReason(parent, platBilibiliIdx, nil, fallbackReasonNone)
				} else {
					b.stats.recordResolveOutcomeWithReason(parent, platBilibiliIdx, errUnavailable, fallbackReasonQualityMismatch)
				}
			})
		}
		return play, finish, nil
	}
}

// ShanghaiTotalHits returns cumulative Shanghai resolution hits lock-free via
// atomics so high-frequency API telemetry never contends on PullBroker.mu.
func (b *PullBroker) ShanghaiTotalHits() uint64 {
	if b == nil {
		return 0
	}
	return b.stats.channels[chAnonIdx].hits.Load() + b.stats.channels[chOwnerIdx].hits.Load()
}

// ShanghaiStatsSnapshot returns a point-in-time snapshot of PullBroker gauges and per-channel resolution counters.
func (b *PullBroker) ShanghaiStatsSnapshot() StatsSnapshot {
	if b == nil {
		return StatsSnapshot{Mode: "off"}
	}
	type versionAcc struct {
		nodes   map[string]struct{}
		waiting int
		pending int
	}
	b.mu.Lock()
	activeNodes := make(map[string]struct{})
	byVersion := make(map[string]*versionAcc)
	getVerAcc := func(raw string) *versionAcc {
		v := raw
		if v == "" {
			v = UnknownWorkerVersion
		}
		acc := byVersion[v]
		if acc == nil {
			acc = &versionAcc{nodes: make(map[string]struct{})}
			byVersion[v] = acc
		}
		return acc
	}
	waitingWorkers := 0
	for _, w := range b.waiting {
		if w.ctx.Err() == nil {
			waitingWorkers++
			activeNodes[w.nodeID] = struct{}{}
			acc := getVerAcc(w.version)
			acc.nodes[w.nodeID] = struct{}{}
			acc.waiting++
		}
	}
	queuedTasks := 0
	for _, e := range b.queue {
		if !e.done {
			queuedTasks++
		}
	}
	pendingTasks := len(b.pending)
	for _, t := range b.pending {
		activeNodes[t.nodeID] = struct{}{}
		acc := getVerAcc(t.version)
		acc.nodes[t.nodeID] = struct{}{}
		acc.pending++
	}
	connectedNodes := len(activeNodes)
	b.mu.Unlock()

	var workerVersions []WorkerVersionSnapshot
	if len(byVersion) > 0 {
		type rankedVer struct {
			version string
			acc     *versionAcc
		}
		ranked := make([]rankedVer, 0, len(byVersion))
		for v, acc := range byVersion {
			ranked = append(ranked, rankedVer{version: v, acc: acc})
		}
		slices.SortFunc(ranked, func(a, b rankedVer) int {
			if c := cmp.Compare(len(b.acc.nodes), len(a.acc.nodes)); c != 0 {
				return c
			}
			if c := cmp.Compare(b.acc.waiting+b.acc.pending, a.acc.waiting+a.acc.pending); c != 0 {
				return c
			}
			return cmp.Compare(a.version, b.version)
		})
		if len(ranked) > maxReportedWorkerVersions {
			overflow := &versionAcc{nodes: make(map[string]struct{})}
			kept := make([]rankedVer, 0, maxReportedWorkerVersions+1)
			var existingOther *versionAcc
			for idx, item := range ranked {
				if idx < maxReportedWorkerVersions {
					if item.version == workerVersionOther {
						existingOther = item.acc
					}
					kept = append(kept, item)
					continue
				}
				target := overflow
				if existingOther != nil {
					target = existingOther
				}
				for nodeID := range item.acc.nodes {
					target.nodes[nodeID] = struct{}{}
				}
				target.waiting += item.acc.waiting
				target.pending += item.acc.pending
			}
			if existingOther == nil && (len(overflow.nodes) > 0 || overflow.waiting > 0 || overflow.pending > 0) {
				kept = append(kept, rankedVer{version: workerVersionOther, acc: overflow})
			}
			ranked = kept
		}
		workerVersions = make([]WorkerVersionSnapshot, 0, len(ranked))
		for _, item := range ranked {
			workerVersions = append(workerVersions, WorkerVersionSnapshot{
				Version:        item.version,
				ConnectedNodes: len(item.acc.nodes),
				WaitingWorkers: item.acc.waiting,
				PendingTasks:   item.acc.pending,
			})
		}
	}

	snap := b.stats.snapshot("pull", waitingWorkers, queuedTasks, pendingTasks)
	snap.ConnectedNodes = connectedNodes
	snap.WorkerVersions = workerVersions
	return snap
}

// PlatformStatsSnapshot returns per-platform (Douyin vs Bilibili) resolution counters.
func (b *PullBroker) PlatformStatsSnapshot() PlatformBreakdown {
	if b == nil {
		return PlatformBreakdown{}
	}
	return b.stats.platformBreakdown()
}

func (b *PullBroker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	path := r.URL.EscapedPath()
	if (path != ClaimPath && path != ResultPath) || r.URL.RawQuery != "" || r.URL.ForceQuery {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !b.auth.verifyHeader(r.Header.Values("Authorization")) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}

	// Waiting claims never consume result slots. These concurrency
	// bounds are independent of user parsing and media streaming admission.
	slots := b.resultSlots
	if path == ClaimPath {
		slots = b.claimSlots
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	default:
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	if path == ClaimPath {
		if r.ContentLength != 0 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		b.claim(w, r)
		return
	}
	b.receive(w, r)
}

func (b *PullBroker) claim(w http.ResponseWriter, r *http.Request) {
	if r.Context().Err() != nil {
		w.Header().Set("Connection", "close")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), b.claimWait())
	defer cancel()
	proto := 1
	if r.Header.Get(ProtocolHeader) == "2" {
		proto = ProtocolV2
	}
	tasksHdr := strings.TrimSpace(r.Header.Get(TasksHeader))
	douyinCap := tasksHdr == "" || supportsTask(tasksHdr, TaskDouyin)
	bilibiliCap := b.BilibiliEnabled() && proto >= ProtocolV2 && supportsTask(tasksHdr, TaskBilibili)
	bilibiliBVIDCap := b.BilibiliEnabled() && proto >= ProtocolV2 && supportsTask(tasksHdr, TaskBilibiliBVID)
	nodeID := NormalizeNodeSlug(r.Header.Get(NodeIDHeader))
	if nodeID == "" {
		nodeID = DefaultPullNodeID
	}
	region := NormalizeNodeSlug(r.Header.Get(NodeRegionHeader))
	workerVer := NormalizeNodeSlug(r.Header.Get(VersionHeader))
	if workerVer == "" {
		workerVer = UnknownWorkerVersion
	}

	b.mu.Lock()
	if ctx.Err() != nil {
		b.mu.Unlock()
		w.Header().Set("Connection", "close")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	perNodeLimit := b.maxClaimsPerNode
	if perNodeLimit <= 0 {
		perNodeLimit = b.MaxCapacity()
	}
	if b.activeClaims == nil {
		b.activeClaims = make(map[string]int)
	}
	// Bound concurrent /claim long-poll connections per node independently of
	// pending leases (preserving TestPullCapacityIsIndependentForWaitingAndClaimedJobs),
	// while in-flight pending leases per node are enforced on every dispatch path
	// (both selectMatchingWaiterLocked and queue drain below).
	if b.activeClaims[nodeID] >= perNodeLimit {
		b.mu.Unlock()
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	b.activeClaims[nodeID]++
	defer func() {
		b.mu.Lock()
		if b.activeClaims[nodeID] <= 1 {
			delete(b.activeClaims, nodeID)
		} else {
			b.activeClaims[nodeID]--
		}
		b.mu.Unlock()
	}()
	now := b.currentTime()
	if douyinCap {
		b.lastClaimAt = now
		b.recordNodeClaimLocked(nodeID, TaskDouyin, now)
	}
	if bilibiliCap {
		b.lastBilibiliClaimAt = now
		b.recordNodeClaimLocked(nodeID, TaskBilibili, now)
	}
	if bilibiliBVIDCap {
		b.lastBilibiliBVIDClaimAt = now
		if !bilibiliCap {
			b.recordNodeClaimLocked(nodeID, TaskBilibili, now)
		}
	}
	for i := 0; i < len(b.queue); {
		e := b.queue[i]
		if e.done {
			b.queue = slices.Delete(b.queue, i, i+1)
			continue
		}
		if err := e.ctx.Err(); err != nil {
			e.done = true
			b.queue = slices.Delete(b.queue, i, i+1)
			e.ready <- pullQueueOutcome{err: err}
			continue
		}
		i++
	}
	nodePending := 0
	for _, t := range b.pending {
		if t.nodeID == nodeID {
			nodePending++
		}
	}
	if nodePending < perNodeLimit && len(b.pending) < b.MaxCapacity() {
		for i, e := range b.queue {
			if !waiterMatchesTask(proto, douyinCap, bilibiliCap, bilibiliBVIDCap, e.protocol, e.taskType) {
				continue
			}
			// If this node is in cooldown for this task type and a healthy sibling node is active,
			// defer queue consumption so fast-failing nodes cannot starve healthy peers.
			if _, cooling := b.nodeCooldownUntilLocked(nodeID, e.taskType, now); cooling && b.hasHealthySiblingLocked(nodeID, e.taskType, now) {
				continue
			}
			e.done = true
			b.queue = slices.Delete(b.queue, i, i+1)
			t := b.newPullTaskWithVersionLocked(e.ctx, e.protocol, e.taskType, e.videoID, e.awemeID, e.bvid, e.cid, e.part, nodeID, workerVer)
			e.ready <- pullQueueOutcome{task: t}
			remMS := max(int64(1), t.deadlineMS-now.UnixMilli())
			b.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set(RemainingMSHeader, strconv.FormatInt(remMS, 10))
			if err := json.NewEncoder(w).Encode(t.job); err != nil {
				b.finish(t.job, nil)
			}
			return
		}
	}
	waiter := &pullWaiter{ctx: ctx, protocol: proto, douyin: douyinCap, bilibili: bilibiliCap, bilibiliBVID: bilibiliBVIDCap, nodeID: nodeID, region: region, version: workerVer, job: make(chan pullDispatch, 1)}
	b.waiting = append(b.waiting, waiter)
	if douyinCap && proto < ProtocolV2 && len(b.pending) < b.MaxCapacity() {
		for i, e := range b.queue {
			if e.taskType == "" && e.protocol == ProtocolV2 {
				e.done = true
				b.queue = slices.Delete(b.queue, i, i+1)
				e.ready <- pullQueueOutcome{err: douyin.ErrProtocolV1}
				break
			}
		}
	}
	b.mu.Unlock()

	select {
	case disp := <-waiter.job:
		remMS := max(int64(1), disp.deadlineMS-b.currentTime().UnixMilli())
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set(RemainingMSHeader, strconv.FormatInt(remMS, 10))
		if err := json.NewEncoder(w).Encode(disp.job); err != nil {
			b.finish(disp.job, nil)
		}
	case <-ctx.Done():
		b.mu.Lock()
		b.waiting = slices.DeleteFunc(b.waiting, func(v *pullWaiter) bool { return v == waiter })
		b.mu.Unlock()
		select { // a dispatch and the claim timeout can coincide
		case disp := <-waiter.job:
			b.finish(disp.job, nil)
		default:
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

func (b *PullBroker) receive(w http.ResponseWriter, r *http.Request) {
	// Limit how long a slow sender can occupy one of the result slots.
	controller := http.NewResponseController(w)
	_ = controller.SetReadDeadline(time.Now().Add(b.resultReadLimit()))
	var result PullResult
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxResponseBytes+512))
	d.DisallowUnknownFields()
	if d.Decode(&result) != nil || d.Decode(&struct{}{}) != io.EOF {
		w.Header().Set("Connection", "close")
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	_ = controller.SetReadDeadline(time.Time{})
	if len(result.Result) == 0 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	limit := maxResponseBytes
	switch result.Protocol {
	case 0:
		limit = maxV1ResponseBytes
	case ProtocolV2:
	default:
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if len(result.Result) > limit {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	switch result.TaskType {
	case "":
		if result.BVID != "" || result.CID != 0 || result.Part != 0 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if !bytes.Equal(result.Result, []byte("null")) {
			if result.Protocol == ProtocolV2 {
				var work struct {
					Protocol int    `json:"protocol"`
					AwemeID  string `json:"aweme_id"`
				}
				if json.Unmarshal(result.Result, &work) != nil || work.Protocol != ProtocolV2 || work.AwemeID != result.AwemeID {
					w.WriteHeader(http.StatusConflict)
					return
				}
			} else {
				var media struct {
					VideoID string `json:"video_id"`
				}
				if json.Unmarshal(result.Result, &media) != nil || media.VideoID != result.VideoID {
					w.WriteHeader(http.StatusConflict)
					return
				}
			}
		}
	case TaskBilibili:
		if !b.BilibiliEnabled() || result.Protocol != ProtocolV2 || result.VideoID != "" || result.AwemeID != "" || result.Part != 0 ||
			!bilibili.ValidBVID(result.BVID) || !bilibili.ValidCID(result.CID) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if !bytes.Equal(result.Result, []byte("null")) {
			var play struct {
				BVID string `json:"bvid"`
				CID  int64  `json:"cid"`
			}
			if json.Unmarshal(result.Result, &play) != nil || play.BVID != result.BVID || play.CID != result.CID {
				w.WriteHeader(http.StatusConflict)
				return
			}
		}
	case TaskBilibiliBVID:
		if !b.BilibiliEnabled() || result.Protocol != ProtocolV2 || result.VideoID != "" || result.AwemeID != "" || result.CID != 0 ||
			!bilibili.ValidBVID(result.BVID) || !bilibili.ValidPart(result.Part) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if !bytes.Equal(result.Result, []byte("null")) {
			var play struct {
				BVID string `json:"bvid"`
				CID  int64  `json:"cid"`
			}
			if json.Unmarshal(result.Result, &play) != nil || play.BVID != result.BVID || !bilibili.ValidCID(play.CID) {
				w.WriteHeader(http.StatusConflict)
				return
			}
		}
	default:
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if !b.finish(result.PullJob, result.Result) {
		w.WriteHeader(http.StatusConflict)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Consume at most one receipt. The original request, not the callback handler,
// owns validation of the candidate with the remainder of its own budget.
func (b *PullBroker) finish(job PullJob, payload json.RawMessage) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	task := b.pending[job.TaskID]
	if task == nil || task.received || job != task.job || task.ctx.Err() != nil || b.currentTime().UnixMilli() >= task.deadlineMS {
		return false
	}
	task.received = true
	delete(b.pending, job.TaskID)
	if job.TaskType == TaskBilibili || job.TaskType == TaskBilibiliBVID {
		now := b.currentTime()
		b.lastBilibiliClaimAt = now
		if job.TaskType == TaskBilibiliBVID {
			b.lastBilibiliBVIDClaimAt = now
		}
	}
	b.drainQueueToWaitingLocked()
	task.result <- payload
	return true
}
