package bilibili

import (
	"container/list"
	"context"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	// DefaultViewCacheTTL bounds the anonymous public /x/web-interface/view
	// cache (which carries only static title/pages/cid metadata with no expiring
	// signed media URLs) so multi-P switches and download queues (?p=1, ?p=2, ...)
	// share metadata without redundant /view round-trips.
	DefaultViewCacheTTL = 300 * time.Second
	// DefaultViewCacheMaxEntries caps memory occupancy of the bounded view LRU cache.
	DefaultViewCacheMaxEntries = 256
	MinViewCacheMaxEntries     = 64
	MaxViewCacheMaxEntries     = 4096
	viewFlightSafetyTimeout    = 25 * time.Second
)

// ParseViewCacheMaxEntries reads optional DOKITOOL_BILIBILI_VIEW_CACHE_MAX_ENTRIES
// (integer in [64, 4096], default 256).
func ParseViewCacheMaxEntries(getenv func(string) string) (int, error) {
	if getenv == nil {
		return DefaultViewCacheMaxEntries, nil
	}
	raw := strings.TrimSpace(getenv("DOKITOOL_BILIBILI_VIEW_CACHE_MAX_ENTRIES"))
	if raw == "" {
		return DefaultViewCacheMaxEntries, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < MinViewCacheMaxEntries || n > MaxViewCacheMaxEntries {
		return 0, fmt.Errorf("DOKITOOL_BILIBILI_VIEW_CACHE_MAX_ENTRIES must be an integer between %d and %d", MinViewCacheMaxEntries, MaxViewCacheMaxEntries)
	}
	return n, nil
}

type viewCacheEntry struct {
	bvid      string
	view      object
	expiresAt time.Time
}

type viewFlight struct {
	done      chan struct{}
	cancel    context.CancelFunc
	waiters   int
	abandoned bool
	view      object
}

type viewLRUCache struct {
	mu         sync.Mutex
	ttl        time.Duration
	maxEntries int
	entries    map[string]*list.Element
	lru        *list.List
	inflight   map[string]*viewFlight
}

func newViewLRUCache(ttl time.Duration, maxEntries int) *viewLRUCache {
	if ttl <= 0 {
		return nil
	}
	if maxEntries <= 0 {
		maxEntries = DefaultViewCacheMaxEntries
	}
	return &viewLRUCache{
		ttl:        ttl,
		maxEntries: maxEntries,
		entries:    make(map[string]*list.Element),
		lru:        list.New(),
		inflight:   make(map[string]*viewFlight),
	}
}

func (c *viewLRUCache) getLocked(bvid string, now time.Time) (object, bool) {
	elem, ok := c.entries[bvid]
	if !ok {
		return nil, false
	}
	entry := elem.Value.(*viewCacheEntry)
	if !now.Before(entry.expiresAt) {
		c.lru.Remove(elem)
		delete(c.entries, bvid)
		return nil, false
	}
	c.lru.MoveToFront(elem)
	return unified.Clone(entry.view), true
}

func (c *viewLRUCache) get(bvid string, now time.Time) (object, bool) {
	if c == nil || bvid == "" {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.getLocked(bvid, now)
}

func (c *viewLRUCache) putLocked(bvid string, cloned object, now time.Time) {
	if old, ok := c.entries[bvid]; ok {
		c.lru.Remove(old)
		delete(c.entries, bvid)
	}
	for c.lru.Len() >= c.maxEntries {
		oldest := c.lru.Back()
		if oldest == nil {
			break
		}
		c.lru.Remove(oldest)
		delete(c.entries, oldest.Value.(*viewCacheEntry).bvid)
	}
	elem := c.lru.PushFront(&viewCacheEntry{
		bvid:      bvid,
		view:      cloned,
		expiresAt: now.Add(c.ttl),
	})
	c.entries[bvid] = elem
}

func (c *viewLRUCache) put(bvid string, view object, now time.Time) {
	if c == nil || bvid == "" || view == nil {
		return
	}
	cloned := unified.Clone(view)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.putLocked(bvid, cloned, now)
}

// getOrFetch returns a defensively cloned cached /x/web-interface/view response
// or coalesces concurrent misses for the same bvid into a single upstream fetch.
// Individual caller cancellation never aborts peer waiters; the underlying fetch
// is only canceled if all waiting callers cancel. Error responses (non-zero
// upstream code or missing data object) are never persisted in the LRU.
func (c *viewLRUCache) getOrFetch(
	ctx context.Context,
	bvid string,
	nowFn func() time.Time,
	fetchFn func(context.Context) object,
) (object, error) {
	if c == nil || bvid == "" {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return fetchFn(ctx), nil
	}
	if nowFn == nil {
		nowFn = time.Now
	}

	c.mu.Lock()
	if cached, ok := c.getLocked(bvid, nowFn()); ok {
		c.mu.Unlock()
		return cached, nil
	}
	if err := ctx.Err(); err != nil {
		c.mu.Unlock()
		return nil, err
	}
	flight, joining := c.inflight[bvid]
	if joining {
		flight.waiters++
		c.mu.Unlock()
	} else {
		flightCtx, flightCancel := context.WithTimeout(context.WithoutCancel(ctx), viewFlightSafetyTimeout)
		flight = &viewFlight{
			done:    make(chan struct{}),
			cancel:  flightCancel,
			waiters: 1,
		}
		c.inflight[bvid] = flight
		c.mu.Unlock()

		go func() {
			var res object
			defer func() {
				if r := recover(); r != nil {
					res = decodeResponse(nil, 0, 1)
				}
				flightCancel()
				var cacheCopy object
				if res != nil && strictInteger(res["code"], 0) && phpArray(res["data"]) {
					cacheCopy = unified.Clone(res)
				}
				c.mu.Lock()
				flight.view = res
				if c.inflight[bvid] == flight {
					delete(c.inflight, bvid)
				}
				if cacheCopy != nil && !flight.abandoned {
					c.putLocked(bvid, cacheCopy, nowFn())
				}
				close(flight.done)
				c.mu.Unlock()
			}()
			res = fetchFn(flightCtx)
		}()
	}

	select {
	case <-flight.done:
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return unified.Clone(flight.view), nil
	case <-ctx.Done():
		var cancelFlight context.CancelFunc
		c.mu.Lock()
		select {
		case <-flight.done:
			c.mu.Unlock()
			return nil, ctx.Err()
		default:
		}
		flight.waiters--
		if flight.waiters == 0 && !flight.abandoned {
			flight.abandoned = true
			if c.inflight[bvid] == flight {
				delete(c.inflight, bvid)
			}
			cancelFlight = flight.cancel
		}
		c.mu.Unlock()
		if cancelFlight != nil {
			cancelFlight()
		}
		return nil, ctx.Err()
	}
}
