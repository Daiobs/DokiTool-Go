package netguard

import (
	"container/list"
	"context"
	"errors"
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	DefaultDNSCacheTTL        = 30 * time.Second
	DefaultDNSCacheMaxEntries = 512
	DefaultDNSFlightTimeout   = 10 * time.Second
)

var (
	// ErrNonPublicIP is returned when DNS resolves any non-public/reserved IP.
	ErrNonPublicIP = errors.New("netguard: host resolved to non-public IP")
	// ErrNoPublicIPs is returned when DNS returns zero addresses or an empty host.
	ErrNoPublicIPs = errors.New("netguard: host resolved to zero IP addresses")
	// ErrLookupAborted is returned when a DNS lookup goroutine terminates abnormally.
	ErrLookupAborted = errors.New("netguard: outbound DNS lookup aborted")
)

// LookupFunc matches net.Resolver.LookupNetIP.
type LookupFunc func(ctx context.Context, network, host string) ([]netip.Addr, error)

type dnsCacheEntry struct {
	host      string
	ips       []netip.Addr
	expiresAt time.Time
}

type dnsFlight struct {
	done     chan struct{}
	cancel   context.CancelFunc
	waiters  int
	ips      []netip.Addr
	err      error
	timedOut bool
}

// PublicDNSCache is an isolated, bounded, singleflight-deduplicated LRU cache
// for verified public-IP DNS resolutions.
//
// Fail-closed invariants:
//   - Only non-empty results where every IP satisfies PublicIP are cached.
//   - Cached entries are re-checked with AllPublicIPs on every read.
//   - Errors, empty results, and non-public IP responses are never cached and
//     evict any prior entry when the flight is still authoritative.
//   - Superseded/canceled flights cannot clobber a newer flight's cache entry.
//   - Callers MUST instantiate separate instances per trust domain.
type PublicDNSCache struct {
	mu            sync.Mutex
	ttl           time.Duration
	staleTTL      time.Duration
	maxEntries    int
	flightTimeout time.Duration
	orderIPv4     bool
	now           func() time.Time
	entries       map[string]*list.Element
	lru           *list.List
	inflight      map[string]*dnsFlight
}

// NewPublicDNSCache constructs an isolated PublicDNSCache instance.
// ttl <= 0 disables caching; maxEntries <= 0 defaults to DefaultDNSCacheMaxEntries.
func NewPublicDNSCache(ttl time.Duration, maxEntries int) *PublicDNSCache {
	if ttl < 0 {
		ttl = 0
	}
	if maxEntries <= 0 {
		maxEntries = DefaultDNSCacheMaxEntries
	}
	return &PublicDNSCache{
		ttl:           ttl,
		maxEntries:    maxEntries,
		flightTimeout: DefaultDNSFlightTimeout,
		now:           time.Now,
		entries:       make(map[string]*list.Element),
		lru:           list.New(),
		inflight:      make(map[string]*dnsFlight),
	}
}

// WithFlightTimeout overrides the default per-flight lookup timeout.
func (c *PublicDNSCache) WithFlightTimeout(d time.Duration) *PublicDNSCache {
	if c == nil || d <= 0 {
		return c
	}
	c.mu.Lock()
	c.flightTimeout = d
	c.mu.Unlock()
	return c
}

// WithOrderIPv4First configures whether verified IPs are normalized to IPv4-first order.
func (c *PublicDNSCache) WithOrderIPv4First(enabled bool) *PublicDNSCache {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	c.orderIPv4 = enabled
	c.mu.Unlock()
	return c
}

// WithClock overrides wall-clock evaluation for deterministic tests.
func (c *PublicDNSCache) WithClock(now func() time.Time) *PublicDNSCache {
	if c == nil || now == nil {
		return c
	}
	c.mu.Lock()
	c.now = now
	c.mu.Unlock()
	return c
}

// SetClock overrides wall-clock evaluation on an existing cache.
func (c *PublicDNSCache) SetClock(now func() time.Time) {
	c.WithClock(now)
}

// TTL returns the configured cache TTL (0 when caching is disabled).
func (c *PublicDNSCache) TTL() time.Duration {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ttl
}

// MaxEntries returns the configured LRU capacity bound.
func (c *PublicDNSCache) MaxEntries() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.maxEntries
}

// SetMaxEntries adjusts the LRU capacity bound and trims excess oldest entries.
func (c *PublicDNSCache) SetMaxEntries(limit int) {
	if c == nil {
		return
	}
	if limit <= 0 {
		limit = DefaultDNSCacheMaxEntries
	}
	c.mu.Lock()
	c.maxEntries = limit
	for c.lru != nil && c.lru.Len() > limit {
		oldest := c.lru.Back()
		if oldest == nil {
			break
		}
		c.lru.Remove(oldest)
		delete(c.entries, oldest.Value.(*dnsCacheEntry).host)
	}
	c.mu.Unlock()
}

// WithStaleWhileRevalidate enables an opt-in soft stale window beyond ttl
// (strictly for client-direct validator domains; server-side dialers keep 0).
func (c *PublicDNSCache) WithStaleWhileRevalidate(staleWindow time.Duration) *PublicDNSCache {
	if c == nil {
		return nil
	}
	if staleWindow < 0 {
		staleWindow = 0
	}
	c.mu.Lock()
	c.staleTTL = staleWindow
	c.mu.Unlock()
	return c
}

// SetStaleWhileRevalidate adjusts the opt-in stale-while-revalidate window.
func (c *PublicDNSCache) SetStaleWhileRevalidate(staleWindow time.Duration) {
	c.WithStaleWhileRevalidate(staleWindow)
}

// SetTTL updates the cache TTL, clears pre-existing entries, and detaches/cancels
// any active in-flight lookups so lowered or disabled TTL takes effect immediately.
func (c *PublicDNSCache) SetTTL(ttl time.Duration) {
	if c == nil {
		return
	}
	if ttl < 0 {
		ttl = 0
	}
	c.mu.Lock()
	c.ttl = ttl
	if ttl == 0 {
		c.staleTTL = 0
	}
	c.clearLocked()
	c.cancelInflightLocked()
	c.mu.Unlock()
}

// Len returns the current number of cached host entries.
func (c *PublicDNSCache) Len() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}

// Has reports whether host currently has a map entry in the cache (regardless of expiry).
func (c *PublicDNSCache) Has(host string) bool {
	if c == nil {
		return false
	}
	key := NormalizeHost(host)
	if key == "" {
		return false
	}
	c.mu.Lock()
	_, ok := c.entries[key]
	c.mu.Unlock()
	return ok
}

// InflightDone returns the read-only completion channel of the currently active
// singleflight lookup for host, or nil if none is active.
func (c *PublicDNSCache) InflightDone(host string) <-chan struct{} {
	if c == nil {
		return nil
	}
	key := NormalizeHost(host)
	if key == "" {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if f := c.inflight[key]; f != nil {
		return f.done
	}
	return nil
}

// InflightWaiters returns the current waiter count on an active singleflight
// lookup for host, or 0 if no flight is active.
func (c *PublicDNSCache) InflightWaiters(host string) int {
	if c == nil {
		return 0
	}
	key := NormalizeHost(host)
	if key == "" {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if f := c.inflight[key]; f != nil {
		return f.waiters
	}
	return 0
}

// Get returns a defensive copy of valid cached public IPs for host at now.
// Expired or non-public entries are evicted fail-closed.
func (c *PublicDNSCache) Get(host string, now time.Time) ([]netip.Addr, bool) {
	if c == nil {
		return nil, false
	}
	key := NormalizeHost(host)
	if key == "" {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.getLocked(key, now)
}

// GetWithStale returns a defensive copy of valid cached public IPs for host at now.
// When opt-in stale-while-revalidate is configured (staleTTL > 0) and now falls
// within [expiresAt, expiresAt+staleTTL), it returns (ips, true, true) so the
// caller can serve the verified public result without blocking while triggering
// a bounded asynchronous refresh. Beyond expiresAt+staleTTL or on any non-public
// entry, it evicts fail-closed and returns (nil, false, false).
func (c *PublicDNSCache) GetWithStale(host string, now time.Time) ([]netip.Addr, bool, bool) {
	if c == nil {
		return nil, false, false
	}
	key := NormalizeHost(host)
	if key == "" {
		return nil, false, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ttl <= 0 || c.entries == nil {
		return nil, false, false
	}
	elem, ok := c.entries[key]
	if !ok {
		return nil, false, false
	}
	entry := elem.Value.(*dnsCacheEntry)
	if !AllPublicIPs(entry.ips) {
		c.lru.Remove(elem)
		delete(c.entries, key)
		return nil, false, false
	}
	if now.Before(entry.expiresAt) {
		c.lru.MoveToFront(elem)
		return append([]netip.Addr(nil), entry.ips...), true, false
	}
	if c.staleTTL > 0 && now.Before(entry.expiresAt.Add(c.staleTTL)) {
		c.lru.MoveToFront(elem)
		return append([]netip.Addr(nil), entry.ips...), true, true
	}
	c.lru.Remove(elem)
	delete(c.entries, key)
	return nil, false, false
}

// RefreshAsync triggers at most one singleflight-deduplicated background DNS
// refresh for host under flightBudget. Non-public results or active DNS errors
// immediately evict the cached entry fail-closed.
func (c *PublicDNSCache) RefreshAsync(host string, lookup LookupFunc, flightBudget time.Duration) bool {
	if c == nil {
		return false
	}
	key := NormalizeHost(host)
	if key == "" {
		return false
	}
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	if flightBudget <= 0 {
		flightBudget = DefaultDNSFlightTimeout
	}

	c.mu.Lock()
	if c.ttl <= 0 {
		c.mu.Unlock()
		return false
	}
	if c.inflight == nil {
		c.inflight = make(map[string]*dnsFlight)
	}
	if _, existing := c.inflight[key]; existing {
		c.mu.Unlock()
		return false
	}
	orderIPv4 := c.orderIPv4
	flightCtx, flightCancel := context.WithTimeout(context.Background(), flightBudget)
	f := &dnsFlight{
		done:   make(chan struct{}),
		cancel: flightCancel,
	}
	c.inflight[key] = f
	c.mu.Unlock()

	go func() {
		defer flightCancel()
		var (
			ips       []netip.Addr
			err       error
			completed bool
		)
		defer func() {
			c.mu.Lock()
			stillActive := c.inflight[key] == f
			if stillActive {
				delete(c.inflight, key)
			}
			flightErr := flightCtx.Err()
			if !completed {
				err = ErrLookupAborted
				ips = nil
				if stillActive {
					c.evictLocked(key)
				}
			} else if err != nil || len(ips) == 0 {
				if err == nil {
					err = ErrNoPublicIPs
				}
				ips = nil
				if stillActive && !errors.Is(err, context.Canceled) {
					c.evictLocked(key)
				}
			} else if !AllPublicIPs(ips) {
				err = ErrNonPublicIP
				ips = nil
				if stillActive {
					c.evictLocked(key)
				}
			} else if flightErr != nil {
				ips = nil
				err = flightErr
			} else {
				if orderIPv4 {
					ips = OrderIPv4First(ips)
				} else {
					ips = append([]netip.Addr(nil), ips...)
				}
				if stillActive && c.ttl > 0 {
					c.putLocked(key, ips, c.nowLocked())
				}
			}
			f.ips = append([]netip.Addr(nil), ips...)
			f.err = err
			close(f.done)
			c.mu.Unlock()
		}()
		ips, err = lookup(flightCtx, "ip", key)
		completed = true
	}()
	return true
}

// Put stores validated public IPs for host anchored at now.
// Refuses empty, non-public, or TTL<=0 writes fail-closed.
func (c *PublicDNSCache) Put(host string, ips []netip.Addr, now time.Time) {
	if c == nil || !AllPublicIPs(ips) {
		return
	}
	key := NormalizeHost(host)
	if key == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.putLocked(key, ips, now)
}

// Invalidate evicts host from the cache if present.
func (c *PublicDNSCache) Invalidate(host string) {
	if c == nil {
		return
	}
	key := NormalizeHost(host)
	if key == "" {
		return
	}
	c.mu.Lock()
	c.evictLocked(key)
	c.mu.Unlock()
}

// Clear removes all cached entries without disturbing in-flight lookups.
func (c *PublicDNSCache) Clear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.clearLocked()
	c.mu.Unlock()
}

// CancelInflightAndClear detaches/cancels all in-flight lookups and clears all
// cached entries (used when swapping resolver bindings).
func (c *PublicDNSCache) CancelInflightAndClear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.cancelInflightLocked()
	c.clearLocked()
	c.mu.Unlock()
}

func (c *PublicDNSCache) nowLocked() time.Time {
	if c != nil && c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *PublicDNSCache) getLocked(key string, now time.Time) ([]netip.Addr, bool) {
	if c.ttl <= 0 || c.entries == nil {
		return nil, false
	}
	elem, ok := c.entries[key]
	if !ok {
		return nil, false
	}
	entry := elem.Value.(*dnsCacheEntry)
	if !now.Before(entry.expiresAt) {
		c.lru.Remove(elem)
		delete(c.entries, key)
		return nil, false
	}
	if !AllPublicIPs(entry.ips) {
		c.lru.Remove(elem)
		delete(c.entries, key)
		return nil, false
	}
	c.lru.MoveToFront(elem)
	return append([]netip.Addr(nil), entry.ips...), true
}

func (c *PublicDNSCache) putLocked(key string, ips []netip.Addr, now time.Time) {
	if c.ttl <= 0 || !AllPublicIPs(ips) {
		return
	}
	if c.entries == nil {
		c.entries = make(map[string]*list.Element)
		c.lru = list.New()
	}
	if old, ok := c.entries[key]; ok {
		c.lru.Remove(old)
		delete(c.entries, key)
	}
	limit := c.maxEntries
	if limit <= 0 {
		limit = DefaultDNSCacheMaxEntries
	}
	for c.lru.Len() >= limit {
		oldest := c.lru.Back()
		if oldest == nil {
			break
		}
		c.lru.Remove(oldest)
		delete(c.entries, oldest.Value.(*dnsCacheEntry).host)
	}
	stored := append([]netip.Addr(nil), ips...)
	if c.orderIPv4 {
		stored = OrderIPv4First(stored)
	}
	elem := c.lru.PushFront(&dnsCacheEntry{
		host:      key,
		ips:       stored,
		expiresAt: now.Add(c.ttl),
	})
	c.entries[key] = elem
}

func (c *PublicDNSCache) evictLocked(key string) {
	if c.entries == nil {
		return
	}
	if elem, ok := c.entries[key]; ok {
		c.lru.Remove(elem)
		delete(c.entries, key)
	}
}

func (c *PublicDNSCache) clearLocked() {
	c.entries = make(map[string]*list.Element)
	c.lru = list.New()
}

func (c *PublicDNSCache) cancelInflightLocked() {
	for host, f := range c.inflight {
		delete(c.inflight, host)
		if f != nil && f.cancel != nil {
			f.cancel()
		}
	}
}

func resolvePublicUncached(ctx context.Context, host string, lookup LookupFunc, orderIPv4 bool) ([]netip.Addr, error) {
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	ips, err := lookup(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, ErrNoPublicIPs
	}
	if !AllPublicIPs(ips) {
		return nil, ErrNonPublicIP
	}
	if orderIPv4 {
		return OrderIPv4First(ips), nil
	}
	return append([]netip.Addr(nil), ips...), nil
}

// LookupPublicIPs resolves host via cache/singleflight (when ttl > 0) or
// directly (when c == nil or ttl <= 0), rejecting empty or non-public IPs
// fail-closed.
func (c *PublicDNSCache) LookupPublicIPs(ctx context.Context, host string, lookup LookupFunc) ([]netip.Addr, error) {
	key := NormalizeHost(host)
	if key == "" {
		return nil, ErrNoPublicIPs
	}
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	if c == nil {
		return resolvePublicUncached(ctx, key, lookup, false)
	}

	c.mu.Lock()
	ttl := c.ttl
	orderIPv4 := c.orderIPv4
	if ttl <= 0 {
		c.mu.Unlock()
		return resolvePublicUncached(ctx, key, lookup, orderIPv4)
	}
	lookupStartedAt := c.nowLocked()
	// Check cached entry explicitly: if an entry was corrupted in-memory with a
	// non-public IP, fail closed immediately rather than silently re-querying.
	if elem, ok := c.entries[key]; ok {
		entry := elem.Value.(*dnsCacheEntry)
		if lookupStartedAt.Before(entry.expiresAt) {
			if !AllPublicIPs(entry.ips) {
				c.lru.Remove(elem)
				delete(c.entries, key)
				c.mu.Unlock()
				return nil, ErrNonPublicIP
			}
			c.lru.MoveToFront(elem)
			cached := append([]netip.Addr(nil), entry.ips...)
			c.mu.Unlock()
			return cached, nil
		}
		c.lru.Remove(elem)
		delete(c.entries, key)
	}
	if c.inflight == nil {
		c.inflight = make(map[string]*dnsFlight)
	}
	if call, ok := c.inflight[key]; ok {
		call.waiters++
		c.mu.Unlock()
		return c.awaitFlight(ctx, key, call)
	}
	flightTimeout := c.flightTimeout
	if flightTimeout <= 0 {
		flightTimeout = DefaultDNSFlightTimeout
	}
	lookupCtx, cancel := context.WithTimeout(context.Background(), flightTimeout)
	call := &dnsFlight{
		done:    make(chan struct{}),
		cancel:  cancel,
		waiters: 1,
	}
	c.inflight[key] = call
	c.mu.Unlock()

	go func() {
		defer cancel()
		var (
			ips       []netip.Addr
			err       error
			completed bool
		)
		defer func() {
			c.mu.Lock()
			stillActive := c.inflight[key] == call
			if stillActive {
				delete(c.inflight, key)
			}
			if !completed {
				err = ErrLookupAborted
				if stillActive {
					c.evictLocked(key)
				}
			} else if err != nil {
				if stillActive && !errors.Is(err, context.Canceled) {
					c.evictLocked(key)
				}
			} else if lookupCtx.Err() != nil {
				err = lookupCtx.Err()
				ips = nil
			} else if !AllPublicIPs(ips) {
				err = ErrNonPublicIP
				ips = nil
				if stillActive {
					c.evictLocked(key)
				}
			} else if stillActive && c.ttl > 0 {
				c.putLocked(key, ips, lookupStartedAt)
			}
			call.ips = append([]netip.Addr(nil), ips...)
			call.err = err
			close(call.done)
			c.mu.Unlock()
		}()
		ips, err = resolvePublicUncached(lookupCtx, key, lookup, orderIPv4)
		completed = true
	}()

	return c.awaitFlight(ctx, key, call)
}

func (c *PublicDNSCache) awaitFlight(ctx context.Context, key string, call *dnsFlight) ([]netip.Addr, error) {
	select {
	case <-call.done:
		if call.err != nil {
			return nil, call.err
		}
		out := append([]netip.Addr(nil), call.ips...)
		if !AllPublicIPs(out) {
			return nil, ErrNonPublicIP
		}
		return out, nil
	case <-ctx.Done():
		c.mu.Lock()
		call.waiters--
		if call.waiters <= 0 {
			if c.inflight[key] == call {
				delete(c.inflight, key)
			}
			if call.cancel != nil {
				call.cancel()
			}
		}
		c.mu.Unlock()
		return nil, ctx.Err()
	}
}

// LookupWithTimeout resolves host with an independent per-caller deadline
// (callerTimeout) decoupled from the shared flight budget (flightBudget) so a
// tighter backup-mirror caller times out cleanly without aborting a concurrent
// primary caller, while still canceling the flight immediately if no waiters
// remain. Non-public results fail closed with ErrNonPublicIP and never populate
// the cache.
func (c *PublicDNSCache) LookupWithTimeout(
	ctx context.Context,
	host string,
	lookup LookupFunc,
	callerTimeout time.Duration,
	flightBudget time.Duration,
	useSingleflight bool,
) ([]netip.Addr, error, bool) {
	if err := ctx.Err(); err != nil {
		return nil, err, errors.Is(err, context.DeadlineExceeded)
	}
	key := NormalizeHost(host)
	if key == "" {
		return nil, ErrNoPublicIPs, false
	}
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	if callerTimeout <= 0 {
		callerTimeout = DefaultDNSFlightTimeout
	}
	if flightBudget < callerTimeout {
		flightBudget = callerTimeout
	}

	if c == nil || !useSingleflight {
		var startedAt time.Time
		var orderIPv4 bool
		if c != nil {
			c.mu.Lock()
			startedAt = c.nowLocked()
			orderIPv4 = c.orderIPv4
			c.mu.Unlock()
		} else {
			startedAt = time.Now()
		}
		hostCtx, cancel := context.WithTimeout(ctx, callerTimeout)
		ips, err := lookup(hostCtx, "ip", key)
		hostErr := hostCtx.Err()
		hostTimedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(hostErr, context.DeadlineExceeded)
		cancel()
		if err != nil || len(ips) == 0 {
			if c != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
				c.Invalidate(key)
			}
			if err == nil {
				err = ErrNoPublicIPs
			}
			return nil, err, hostTimedOut
		}
		if !AllPublicIPs(ips) {
			if c != nil {
				c.Invalidate(key)
			}
			return nil, ErrNonPublicIP, hostTimedOut
		}
		if hostErr != nil {
			return nil, hostErr, hostTimedOut
		}
		if orderIPv4 {
			ips = OrderIPv4First(ips)
		} else {
			ips = append([]netip.Addr(nil), ips...)
		}
		if c != nil && ctx.Err() == nil {
			c.Put(key, ips, startedAt)
		}
		return ips, nil, false
	}

	c.mu.Lock()
	if err := ctx.Err(); err != nil {
		c.mu.Unlock()
		return nil, err, errors.Is(err, context.DeadlineExceeded)
	}
	lookupStartedAt := c.nowLocked()
	orderIPv4 := c.orderIPv4
	if cached, ok := c.getLocked(key, lookupStartedAt); ok {
		c.mu.Unlock()
		return cached, nil, false
	}
	if c.inflight == nil {
		c.inflight = make(map[string]*dnsFlight)
	}
	f, existing := c.inflight[key]
	if existing {
		f.waiters++
		c.mu.Unlock()
	} else {
		flightCtx, flightCancel := context.WithTimeout(context.Background(), flightBudget)
		f = &dnsFlight{
			done:    make(chan struct{}),
			cancel:  flightCancel,
			waiters: 1,
		}
		c.inflight[key] = f
		c.mu.Unlock()

		go func() {
			defer flightCancel()
			var (
				ips       []netip.Addr
				err       error
				completed bool
			)
			defer func() {
				c.mu.Lock()
				stillActive := c.inflight[key] == f
				if stillActive {
					delete(c.inflight, key)
				}
				flightErr := flightCtx.Err()
				timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(flightErr, context.DeadlineExceeded)
				if !completed {
					err = ErrLookupAborted
					ips = nil
					if stillActive {
						c.evictLocked(key)
					}
				} else if err != nil || len(ips) == 0 {
					if err == nil {
						err = ErrNoPublicIPs
					}
					ips = nil
					if stillActive && !errors.Is(err, context.Canceled) {
						c.evictLocked(key)
					}
				} else if !AllPublicIPs(ips) {
					err = ErrNonPublicIP
					ips = nil
					if stillActive {
						c.evictLocked(key)
					}
				} else if flightErr != nil {
					ips = nil
					err = flightErr
					timedOut = timedOut || errors.Is(flightErr, context.DeadlineExceeded)
				} else {
					if orderIPv4 {
						ips = OrderIPv4First(ips)
					} else {
						ips = append([]netip.Addr(nil), ips...)
					}
					if stillActive && c.ttl > 0 {
						c.putLocked(key, ips, lookupStartedAt)
					}
				}
				f.ips = append([]netip.Addr(nil), ips...)
				f.err = err
				f.timedOut = timedOut
				close(f.done)
				c.mu.Unlock()
			}()
			ips, err = lookup(flightCtx, "ip", key)
			completed = true
		}()
	}

	waitTimer := time.NewTimer(callerTimeout)
	defer waitTimer.Stop()

	select {
	case <-f.done:
		if f.err != nil {
			return nil, f.err, f.timedOut
		}
		out := append([]netip.Addr(nil), f.ips...)
		if !AllPublicIPs(out) {
			return nil, ErrNonPublicIP, f.timedOut
		}
		return out, nil, f.timedOut
	case <-waitTimer.C:
		c.mu.Lock()
		f.waiters--
		if f.waiters <= 0 && c.inflight[key] == f {
			delete(c.inflight, key)
			f.cancel()
		}
		c.mu.Unlock()
		return nil, context.DeadlineExceeded, true
	case <-ctx.Done():
		c.mu.Lock()
		f.waiters--
		if f.waiters <= 0 && c.inflight[key] == f {
			delete(c.inflight, key)
			f.cancel()
		}
		c.mu.Unlock()
		return nil, ctx.Err(), errors.Is(ctx.Err(), context.DeadlineExceeded)
	}
}
