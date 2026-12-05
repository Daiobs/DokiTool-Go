package api

import (
	"math"
	"net/http"
	"sync"
	"time"
)

const defaultBorrowQuietWindow = 2 * time.Second

// fastPlatformBudget enforces a unified per-platform bulkhead and fair rate
// budget shared across both /api/parse (and /api/tiktok/finalize) and
// /api/resolve fast-pool paths.
//
// Lock ordering: pool.mu -> fastPlatformBudget.mu (strictly leaf lock).
// fastPlatformBudget never calls back into any *pool while holding b.mu.
type fastPlatformBudget struct {
	mu                sync.Mutex
	maxConcurrency    int
	active            map[string]int
	rateEnabled       bool
	explicitRate      bool
	explicitBurst     bool
	perPlatformRate   float64
	perPlatformBurst  float64
	borrowQuietWindow time.Duration
	congested         bool
	buckets           map[string]bucket
	lastSeen          map[string]time.Time
	peers             []*pool
}

func newFastPlatformBudget(maxConcurrency int, rateEnabled, explicitRate, explicitBurst bool, perPlatRate, perPlatBurst float64) *fastPlatformBudget {
	b := &fastPlatformBudget{
		maxConcurrency:    maxConcurrency,
		active:            make(map[string]int),
		rateEnabled:       rateEnabled && perPlatRate > 0 && perPlatBurst >= 1,
		explicitRate:      explicitRate,
		explicitBurst:     explicitBurst,
		perPlatformRate:   perPlatRate,
		perPlatformBurst:  perPlatBurst,
		borrowQuietWindow: defaultBorrowQuietWindow,
		lastSeen:          make(map[string]time.Time),
	}
	if b.rateEnabled {
		b.buckets = make(map[string]bucket)
	}
	return b
}

func effectiveFastPerPlatformRate(cfg AdmissionConfig) (enabled bool, rate, burst float64) {
	if cfg.DisableFastPerPlatformRate {
		return false, 0, 0
	}
	rate = cfg.FastPerPlatformRPS
	if rate <= 0 {
		rate = cfg.Parse.GlobalRPS * DefaultFastPerPlatformRateFraction
	}
	burst = cfg.FastPerPlatformBurst
	if burst <= 0 {
		burst = math.Max(1, cfg.Parse.GlobalBurst*DefaultFastPerPlatformRateFraction)
	}
	if rate <= 0 || burst < 1 {
		return false, 0, 0
	}
	return true, rate, burst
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

func (b *fastPlatformBudget) acquireConcurrency(platform string) {
	if b == nil || platform == "" {
		return
	}
	b.mu.Lock()
	b.active[platform]++
	b.mu.Unlock()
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

func (b *fastPlatformBudget) recordSeenLocked(platform string, now time.Time) {
	if platform == "" {
		return
	}
	if b.lastSeen == nil {
		b.lastSeen = make(map[string]time.Time)
	}
	if prev, ok := b.lastSeen[platform]; !ok || now.After(prev) {
		b.lastSeen[platform] = now
	}
}

func (b *fastPlatformBudget) activePlatformCountLocked(now time.Time) int {
	win := b.borrowQuietWindow
	if win <= 0 {
		win = defaultBorrowQuietWindow
	}
	count := 0
	for plat, seenAt := range b.lastSeen {
		if now.Sub(seenAt) <= win {
			count++
		} else {
			delete(b.lastSeen, plat)
		}
	}
	if count < 1 {
		return 1
	}
	return count
}

// observePlatform marks platform as active on the shared fast budget even when
// a request is rejected by global rate pressure so any flooding platform
// immediately yields idle borrowing and congestion fair-share tracks it.
func (b *fastPlatformBudget) observePlatform(platform string, now time.Time) {
	if b == nil || platform == "" {
		return
	}
	b.mu.Lock()
	b.recordSeenLocked(platform, now)
	b.mu.Unlock()
}

// checkAndConsumeRate enforces per-platform fair rate limits while permitting
// headroom-guarded idle borrowing when solo. When >= 2 platforms are active and
// the shared global token bucket dips below 50% capacity (e.g. 3+ platforms
// simultaneously demanding > GlobalRPS), auto-derived per-platform rates tighten
// proportionally to GlobalRPS / activePlatforms so lockstep arrival order cannot
// starve any competing platform.
func (b *fastPlatformBudget) checkAndConsumeRate(platform string, now time.Time, globalAvail, globalBurst, globalRate float64) (retrySeconds int, allowed bool) {
	if b == nil || platform == "" {
		return 0, true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.recordSeenLocked(platform, now)
	if !b.rateEnabled || b.perPlatformRate <= 0 {
		return 0, true
	}
	activeCount := b.activePlatformCountLocked(now)
	if activeCount <= 1 || (globalBurst > 0 && globalAvail >= globalBurst*0.75) {
		b.congested = false
	} else if globalBurst > 0 && globalAvail < globalBurst*0.50 {
		b.congested = true
	}
	effRate := b.perPlatformRate
	effBurst := b.perPlatformBurst
	if activeCount >= 2 && b.congested {
		if !b.explicitRate && globalRate > 0 {
			if fair := globalRate / float64(activeCount); fair > 0 && fair < effRate {
				effRate = fair
			}
		}
		if !b.explicitBurst {
			if fairBurst := math.Max(1.0, globalBurst/float64(activeCount)); fairBurst < effBurst {
				effBurst = fairBurst
			}
		}
	}
	pb := b.buckets[platform]
	if !pb.at.IsZero() && now.Before(pb.at) {
		now = pb.at
	}
	avail := pb.available(now, effBurst, effRate)
	if avail >= 1 {
		b.buckets[platform] = bucket{tokens: avail - 1, at: now}
		return 0, true
	}
	// Idle borrowing: allow a solo platform to borrow unused global budget only
	// when no other platform has been active within borrowQuietWindow AND global
	// retains a reserved safety cushion for sudden innocent arrivals.
	borrowReserve := math.Max(1.0, globalBurst*0.20)
	if globalBurst <= 1 {
		borrowReserve = globalBurst
	}
	if activeCount == 1 && globalAvail-1 >= borrowReserve {
		b.buckets[platform] = bucket{tokens: avail, at: now}
		return 0, true
	}
	return boundedRetrySeconds(1-avail, effRate), false
}

// inflightParseProbe carries a validated snapshot of an active singleflight call
// from admission peek to zero-TOCTOU coalesced join.
type inflightParseProbe struct {
	key        cacheKey
	platform   string
	call       *inflightCall
	generation uint64
}

func (h *Handler) peekInflightParse(path, rawQuery string, maxWaitersPerKey int) (inflightParseProbe, bool) {
	if h == nil || h.cache == nil || h.cache.cfg.Disabled || maxWaitersPerKey < 1 {
		return inflightParseProbe{}, false
	}
	snap := h.currentPolicySnapshot()
	ck, platform, ok := h.deriveCacheableParseKeyWithPolicy(path, rawQuery, snap)
	if !ok {
		return inflightParseProbe{}, false
	}
	h.cache.mu.RLock()
	call, exists := h.cache.inflight[ck]
	if !exists || call == nil || call.abandoned || call.policyGen != snap.Generation || call.waiters >= 1+maxWaitersPerKey {
		h.cache.mu.RUnlock()
		return inflightParseProbe{}, false
	}
	h.cache.mu.RUnlock()
	return inflightParseProbe{
		key:        ck,
		platform:   platform,
		call:       call,
		generation: snap.Generation,
	}, true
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
	if h == nil || h.cache == nil || h.cache.cfg.Disabled || r.Method != http.MethodGet || probe.call == nil {
		return false
	}
	snap := h.currentPolicySnapshot()
	if snap.Generation != probe.generation || snap.IsPlatformDisabled(probe.platform) {
		return false
	}
	if probe.platform == "youtube" && snap.Cache.YouTubeParseTTL <= 0 {
		return false
	}

	reqMeta := parseRequestMetaForRequest(r, probe.platform)

	h.cache.mu.Lock()
	if r.Context().Err() != nil {
		h.cache.mu.Unlock()
		return true
	}
	if curSnap := h.currentPolicySnapshot(); curSnap.Generation != probe.generation || curSnap.IsPlatformDisabled(probe.platform) ||
		(probe.platform == "youtube" && curSnap.Cache.YouTubeParseTTL <= 0) {
		h.cache.mu.Unlock()
		return false
	}
	if cur, ok := h.cache.inflight[probe.key]; ok && cur == probe.call {
		if !cur.abandoned && cur.policyGen == snap.Generation && cur.waiters < 1+maxWaitersPerKey {
			cur.waiters++
			h.cache.mu.Unlock()
			h.stats.recordSingleflightShared(ChannelAnonymous)
			select {
			case <-cur.done:
				if cur.servedStale {
					h.stats.recordCacheStaleHit(ChannelAnonymous)
					w.Header().Set("X-DokiTool-Cache", "stale")
				}
				reqMeta.bilibiliMultiPart = probe.platform == "bilibili" && cur.res.multiItem
				h.recordParseTelemetry(probe.platform, cur.res.platform, cur.res.code, ChannelAnonymous, reqMeta, time.Since(wallStart))
				writeResponse(w, cur.res)
			case <-r.Context().Done():
				h.cache.onWaiterCanceled(probe.key, cur)
			}
			return true
		}
		h.cache.mu.Unlock()
		return false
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
		return true
	}
	h.cache.mu.Unlock()
	return false
}
