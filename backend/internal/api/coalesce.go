package api

import (
	"math"
	"net/http"
	"net/netip"
	"sync"
	"time"
)

const defaultBorrowQuietWindow = 2 * time.Second

// fastPlatformBudget enforces a unified per-platform concurrency bulkhead
// shared across both /api/parse (and /api/tiktok/finalize) and /api/resolve
// fast-pool paths.
//
// Lock ordering: pool.mu -> fastPlatformBudget.mu (strictly leaf lock).
// fastPlatformBudget never calls back into any *pool while holding b.mu.
type fastPlatformBudget struct {
	mu             sync.Mutex
	maxConcurrency int
	active         map[string]int
	peers          []*pool
}

func newFastPlatformBudget(maxConcurrency int) *fastPlatformBudget {
	return &fastPlatformBudget{
		maxConcurrency: maxConcurrency,
		active:         make(map[string]int),
	}
}

func (b *fastPlatformBudget) registerPeer(p *pool) {
	if b == nil || p == nil {
		return
	}
	b.mu.Lock()
	b.peers = append(b.peers, p)
	b.mu.Unlock()
}

func (b *fastPlatformBudget) currentConcurrencyLimit() int {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	lim := b.maxConcurrency
	b.mu.Unlock()
	return lim
}

func (b *fastPlatformBudget) updateConcurrencyLimit(limit int) {
	if b == nil || limit < 0 {
		return
	}
	b.mu.Lock()
	b.maxConcurrency = limit
	peers := append([]*pool(nil), b.peers...)
	b.mu.Unlock()
	for _, peer := range peers {
		peer.wakeWaiters()
	}
}

func (b *fastPlatformBudget) isAtConcurrencyLimit(platform string) bool {
	if b == nil || platform == "" {
		return false
	}
	b.mu.Lock()
	atLimit := b.maxConcurrency > 0 && b.active[platform] >= b.maxConcurrency
	b.mu.Unlock()
	return atLimit
}

// tryAcquireConcurrency atomically verifies the shared per-platform bulkhead
// ceiling and increments active[platform] under b.mu so concurrent /api/parse
// and /api/resolve admissions or waiter wakeups can never overcommit the cap.
func (b *fastPlatformBudget) tryAcquireConcurrency(platform string) bool {
	if b == nil || platform == "" {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.maxConcurrency > 0 && b.active[platform] >= b.maxConcurrency {
		return false
	}
	b.active[platform]++
	return true
}

func (b *fastPlatformBudget) releaseConcurrency(platform string) (peers []*pool) {
	if b == nil || platform == "" {
		return nil
	}
	b.mu.Lock()
	if cur := b.active[platform]; cur > 1 {
		b.active[platform] = cur - 1
	} else {
		delete(b.active, platform)
	}
	if len(b.peers) > 1 {
		peers = append([]*pool(nil), b.peers...)
	}
	b.mu.Unlock()
	return peers
}

// poolFairRate tracks per-platform fair rate budgets, solo idle borrowing, and
// congestion-triggered proportional convergence for a single fast pool.
//
// Each fast pool (publicPool and resolvePool) owns an independent poolFairRate
// guarded by that pool's p.mu, matching its own independent global token bucket
// (GlobalRPS / GlobalBurst) so idle traffic on one pool never resets hysteresis
// state or truncates platform buckets on the other.
type poolFairRate struct {
	explicitRate      bool
	explicitBurst     bool
	perPlatformRate   float64
	perPlatformBurst  float64
	borrowQuietWindow time.Duration
	congested         bool
	buckets           map[string]bucket
	lastSeen          map[string]time.Time
}

type fairRateCommit struct {
	platform string
	tokens   float64
	at       time.Time
	valid    bool
}

func newPoolFairRate(poolCfg PoolConfig, cfg AdmissionConfig) *poolFairRate {
	if cfg.DisableFastPerPlatformRate {
		return nil
	}
	explicitRate := cfg.FastPerPlatformRPS > 0
	rate := cfg.FastPerPlatformRPS
	if !explicitRate {
		rate = poolCfg.GlobalRPS * DefaultFastPerPlatformRateFraction
	}
	explicitBurst := cfg.FastPerPlatformBurst > 0
	burst := cfg.FastPerPlatformBurst
	if !explicitBurst {
		burst = math.Max(1, poolCfg.GlobalBurst*DefaultFastPerPlatformRateFraction)
	}
	if rate <= 0 || burst < 1 {
		return nil
	}
	return &poolFairRate{
		explicitRate:      explicitRate,
		explicitBurst:     explicitBurst,
		perPlatformRate:   rate,
		perPlatformBurst:  burst,
		borrowQuietWindow: defaultBorrowQuietWindow,
		buckets:           make(map[string]bucket),
		lastSeen:          make(map[string]time.Time),
	}
}

// newSlowPoolFairRate derives proportional per-platform fair rate budgets for
// the shared social SlowParse pool (GlobalRPS / GlobalBurst) so one fast-returning
// or flooding slow platform cannot drain the shared global rate bucket and starve
// healthy sibling platforms, while solo platforms still idle-borrow smoothly.
func newSlowPoolFairRate(poolCfg PoolConfig, cfg AdmissionConfig) *poolFairRate {
	if cfg.DisableFastPerPlatformRate {
		return nil
	}
	rate := poolCfg.GlobalRPS * DefaultFastPerPlatformRateFraction
	burst := math.Max(1, poolCfg.GlobalBurst*DefaultFastPerPlatformRateFraction)
	if rate <= 0 || burst < 1 {
		return nil
	}
	return &poolFairRate{
		perPlatformRate:   rate,
		perPlatformBurst:  burst,
		borrowQuietWindow: defaultBorrowQuietWindow,
		buckets:           make(map[string]bucket),
		lastSeen:          make(map[string]time.Time),
	}
}

func (r *poolFairRate) recordSeenLocked(platform string, now time.Time) {
	if r == nil || platform == "" {
		return
	}
	if r.lastSeen == nil {
		r.lastSeen = make(map[string]time.Time)
	}
	if prev, ok := r.lastSeen[platform]; !ok || now.After(prev) {
		r.lastSeen[platform] = now
	}
}

func (r *poolFairRate) activePlatformCountLocked(now time.Time) int {
	win := r.borrowQuietWindow
	if win <= 0 {
		win = defaultBorrowQuietWindow
	}
	count := 0
	for plat, seenAt := range r.lastSeen {
		if now.Sub(seenAt) <= win {
			count++
		} else {
			delete(r.lastSeen, plat)
		}
	}
	if count < 1 {
		return 1
	}
	return count
}

// observeLocked marks platform as active on this pool even when a request is
// rejected by global rate pressure so any flooding platform immediately yields
// idle borrowing and congestion fair-share tracks it.
func (r *poolFairRate) observeLocked(platform string, now time.Time) {
	if r == nil || platform == "" {
		return
	}
	r.recordSeenLocked(platform, now)
}

// prepareConsumeLocked evaluates per-platform fair rate limits and solo idle
// borrowing under the owning pool's p.mu without mutating the platform token
// bucket yet, allowing callers to atomically claim shared concurrency slots
// before committing token deductions.
//
// When >= 2 platforms are active and this pool's global token bucket dips below
// 50% capacity (hysteresis exit at >= 75%), auto-derived per-platform rates
// tighten proportionally to globalRate / activeCount so lockstep arrival order
// cannot starve any competing platform.
func (r *poolFairRate) prepareConsumeLocked(
	platform string,
	now time.Time,
	globalAvail, globalBurst, globalRate float64,
) (commit fairRateCommit, retrySeconds int, allowed bool) {
	if r == nil || platform == "" || r.perPlatformRate <= 0 {
		return fairRateCommit{}, 0, true
	}
	r.recordSeenLocked(platform, now)
	activeCount := r.activePlatformCountLocked(now)
	if activeCount <= 1 || (globalBurst > 0 && globalAvail >= globalBurst*0.75) {
		r.congested = false
	} else if globalBurst > 0 && globalAvail < globalBurst*0.50 {
		r.congested = true
	}
	effRate := r.perPlatformRate
	effBurst := r.perPlatformBurst
	if activeCount >= 2 && r.congested {
		if !r.explicitRate && globalRate > 0 {
			if fair := globalRate / float64(activeCount); fair > 0 && fair < effRate {
				effRate = fair
			}
		}
		if !r.explicitBurst {
			if fairBurst := math.Max(1.0, globalBurst/float64(activeCount)); fairBurst < effBurst {
				effBurst = fairBurst
			}
		}
	}
	pb := r.buckets[platform]
	if !pb.at.IsZero() && now.Before(pb.at) {
		now = pb.at
	}
	avail := pb.available(now, effBurst, effRate)
	if avail >= 1 {
		return fairRateCommit{platform: platform, tokens: avail - 1, at: now, valid: true}, 0, true
	}
	// Idle borrowing: allow a solo platform to borrow unused global budget only
	// when no other platform has been active within borrowQuietWindow AND this
	// pool's global bucket retains a reserved safety cushion.
	borrowReserve := math.Max(1.0, globalBurst*0.20)
	if globalBurst <= 1 {
		borrowReserve = globalBurst
	}
	if activeCount == 1 && globalAvail-1 >= borrowReserve {
		return fairRateCommit{platform: platform, tokens: avail, at: now, valid: true}, 0, true
	}
	return fairRateCommit{}, boundedRetrySeconds(1-avail, effRate), false
}

func (r *poolFairRate) commitConsumeLocked(c fairRateCommit) {
	if r == nil || !c.valid {
		return
	}
	r.buckets[c.platform] = bucket{tokens: c.tokens, at: c.at}
}

type coalesceClientKey struct {
	target *pool
	ip     netip.Addr
}

// coalescePool bounds global concurrency and rate for multi-IP singleflight
// waiters while tracking active waiters per (targetPool, clientIP).
//
// Per-IP long-term rate budgets and per-IP concurrency caps remain governed
// solely by each request's target parse pool (Parse, Resolve, or Slow) so
// coalescing never downgrades roomier endpoints such as /api/resolve, never
// silently overrides tuned DOKITOOL_*_CLIENT_* limits, and never double-charges
// fallback paths.
//
// Lock ordering: coalescePool.mu is strictly a leaf lock.
type coalescePool struct {
	mu          sync.Mutex
	globalBurst float64
	globalRate  float64
	globalSlots int
	active      int
	global      bucket
	clients     map[coalesceClientKey]int
}

func newCoalescePool(cfg CoalescePoolConfig) *coalescePool {
	return &coalescePool{
		globalBurst: cfg.GlobalBurst,
		globalRate:  cfg.GlobalRPS,
		globalSlots: cfg.GlobalConcurrency,
		clients:     make(map[coalesceClientKey]int),
	}
}

func (p *coalescePool) clientActiveFor(target *pool, ip netip.Addr) int {
	if p == nil || target == nil {
		return 0
	}
	p.mu.Lock()
	active := p.clients[coalesceClientKey{target: target, ip: ip}]
	p.mu.Unlock()
	return active
}

func (p *coalescePool) acquire(target *pool, ip netip.Addr, now time.Time, maxClientSlots int) (release func(), retrySeconds int) {
	release, retrySeconds, _ = p.acquireDetailed(target, ip, now, maxClientSlots)
	return release, retrySeconds
}

func (p *coalescePool) acquireDetailed(target *pool, ip netip.Addr, now time.Time, maxClientSlots int) (release func(), retrySeconds int, reason admRejectReason) {
	if p == nil {
		return nil, 1, admRejectCoalesceGlobalLimit
	}
	key := coalesceClientKey{target: target, ip: ip}
	p.mu.Lock()
	if now.Before(p.global.at) {
		now = p.global.at
	}
	if maxClientSlots > 0 && p.clients[key] >= maxClientSlots {
		p.mu.Unlock()
		return nil, 1, admRejectClientConcurrency
	}
	global := p.global.available(now, p.globalBurst, p.globalRate)
	if global < 1 {
		p.mu.Unlock()
		return nil, boundedRetrySeconds(1-global, p.globalRate), admRejectCoalesceGlobalLimit
	}
	if p.active >= p.globalSlots {
		p.mu.Unlock()
		return nil, 1, admRejectCoalesceGlobalLimit
	}
	p.global = bucket{tokens: global - 1, at: now}
	p.active++
	p.clients[key]++
	p.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			p.mu.Lock()
			p.active--
			if cur := p.clients[key]; cur > 1 {
				p.clients[key] = cur - 1
			} else {
				delete(p.clients, key)
			}
			p.mu.Unlock()
		})
	}, 0, admRejectNone
}

func (p *coalescePool) refundGlobal(now time.Time) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if now.Before(p.global.at) {
		now = p.global.at
	}
	avail := p.global.available(now, p.globalBurst, p.globalRate)
	p.global = bucket{tokens: min(p.globalBurst, avail+1), at: now}
}

func (p *coalescePool) statsSnapshot() AdmissionPoolSnapshot {
	if p == nil {
		return AdmissionPoolSnapshot{}
	}
	p.mu.Lock()
	active := p.active
	concLimit := p.globalSlots
	p.mu.Unlock()
	return AdmissionPoolSnapshot{
		Active:           active,
		ConcurrencyLimit: concLimit,
	}
}

// inflightParseProbe carries a validated snapshot of an active singleflight call
// from admission peek to zero-TOCTOU coalesced join.
type inflightParseProbe struct {
	key        cacheKey
	platform   string
	call       *inflightCall
	generation uint64
}

type inflightPeekState int

const (
	inflightPeekNone inflightPeekState = iota
	inflightPeekJoinable
	inflightPeekFull
)

type coalesceJoinResult int

const (
	coalesceJoinFallback coalesceJoinResult = iota
	coalesceJoinServed
	coalesceJoinOverflow
)

func (h *Handler) peekInflightParse(path, rawQuery string, maxWaitersPerKey int) (inflightParseProbe, bool) {
	probe, state := h.peekInflightParseState(path, rawQuery, maxWaitersPerKey)
	return probe, state == inflightPeekJoinable
}

func (h *Handler) peekInflightParseState(path, rawQuery string, maxWaitersPerKey int) (inflightParseProbe, inflightPeekState) {
	if h == nil || h.cache == nil || h.cache.cfg.Disabled || maxWaitersPerKey < 1 {
		return inflightParseProbe{}, inflightPeekNone
	}
	snap := h.currentPolicySnapshot()
	ck, platform, ok := h.deriveCacheableParseKeyWithPolicy(path, rawQuery, snap)
	if !ok {
		return inflightParseProbe{}, inflightPeekNone
	}
	h.cache.mu.RLock()
	call, exists := h.cache.inflight[ck]
	if !exists || call == nil || call.abandoned || call.policyGen != snap.Generation {
		h.cache.mu.RUnlock()
		return inflightParseProbe{}, inflightPeekNone
	}
	if call.waiters >= 1+maxWaitersPerKey {
		h.cache.mu.RUnlock()
		return inflightParseProbe{
			key:        ck,
			platform:   platform,
			call:       call,
			generation: snap.Generation,
		}, inflightPeekFull
	}
	h.cache.mu.RUnlock()
	return inflightParseProbe{
		key:        ck,
		platform:   platform,
		call:       call,
		generation: snap.Generation,
	}, inflightPeekJoinable
}

// tryServeCoalescedParse attaches an anonymous GET /api/parse or /api/resolve
// waiter to the exact singleflight inflightCall observed by peekInflightParse,
// bound to the same RuntimePolicySnapshot.Generation. It NEVER launches a new
// upstream parse under a coalesce slot: if the call ended uncacheably, was
// abandoned, reached maxWaitersPerKey, or the policy generation advanced, it
// returns false without writing to w so admission releases coalesce and falls
// through to the real parse pool.
func (h *Handler) tryServeCoalescedParse(
	w http.ResponseWriter,
	r *http.Request,
	wallStart time.Time,
	probe inflightParseProbe,
	maxWaitersPerKey int,
) bool {
	return h.tryServeCoalescedParseResult(w, r, wallStart, probe, maxWaitersPerKey) == coalesceJoinServed
}

func (h *Handler) tryServeCoalescedParseResult(
	w http.ResponseWriter,
	r *http.Request,
	wallStart time.Time,
	probe inflightParseProbe,
	maxWaitersPerKey int,
) coalesceJoinResult {
	if h == nil || h.cache == nil || h.cache.cfg.Disabled || r.Method != http.MethodGet || probe.call == nil {
		return coalesceJoinFallback
	}
	snap := h.currentPolicySnapshot()
	if snap.Generation != probe.generation || snap.IsPlatformDisabled(probe.platform) {
		return coalesceJoinFallback
	}
	if probe.platform == "youtube" && snap.Cache.YouTubeParseTTL <= 0 {
		return coalesceJoinFallback
	}

	reqMeta := parseRequestMetaForRequest(r, probe.platform)

	h.cache.mu.Lock()
	if r.Context().Err() != nil {
		h.cache.mu.Unlock()
		return coalesceJoinServed
	}
	if curSnap := h.currentPolicySnapshot(); curSnap.Generation != probe.generation || curSnap.IsPlatformDisabled(probe.platform) ||
		(probe.platform == "youtube" && curSnap.Cache.YouTubeParseTTL <= 0) {
		h.cache.mu.Unlock()
		return coalesceJoinFallback
	}
	if cur, ok := h.cache.inflight[probe.key]; ok && cur == probe.call {
		if !cur.abandoned && cur.policyGen == snap.Generation {
			if cur.waiters >= 1+maxWaitersPerKey {
				h.cache.mu.Unlock()
				return coalesceJoinOverflow
			}
			cur.waiters++
			h.cache.mu.Unlock()
			h.stats.recordSingleflightShared(ChannelAnonymous)
			select {
			case <-cur.done:
				reqMeta.bilibiliMultiPart = probe.platform == "bilibili" && cur.res.multiItem
				if cur.servedStale {
					h.stats.recordStaleParseWithMeta(probe.platform, cur.res.platform, cur.res.code, ChannelAnonymous, reqMeta, time.Since(wallStart))
					w.Header().Set("X-DokiTool-Cache", "stale")
				} else {
					if cur.disabledByConfig {
						reqMeta.failureAttr = failureAttrPlatformDisabled
					} else {
						applyFailureReasonToMeta(&reqMeta, cur.res.code, cur.res.failureReason)
					}
					h.recordParseTelemetry(probe.platform, cur.res.platform, cur.res.code, ChannelAnonymous, reqMeta, time.Since(wallStart))
				}
				writeResponse(w, cur.res)
			case <-r.Context().Done():
				h.cache.onWaiterCanceled(probe.key, cur)
			}
			return coalesceJoinServed
		}
		h.cache.mu.Unlock()
		return coalesceJoinFallback
	}
	// Leader finished between admission peek and handler lock: if it populated a
	// fresh cache entry under the same policy generation, serve the warm hit
	// directly without falling through.
	if res, ok := h.cache.getLocked(probe.key, h.now()); ok {
		h.cache.mu.Unlock()
		reqMeta.bilibiliMultiPart = probe.platform == "bilibili" && res.multiItem
		h.stats.recordCachedParseWithMeta(probe.platform, res.platform, res.code, ChannelAnonymous, reqMeta, time.Since(wallStart))
		w.Header().Set("X-DokiTool-Cache", "hit")
		writeResponse(w, res)
		return coalesceJoinServed
	}
	h.cache.mu.Unlock()
	return coalesceJoinFallback
}
