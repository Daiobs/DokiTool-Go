package bilibili

import (
	"container/list"
	"sync"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	// DefaultViewCacheTTL bounds the short-lived anonymous public /x/web-interface/view
	// cache so multi-P switches (?p=1, ?p=2, ...) share metadata without going stale.
	DefaultViewCacheTTL = 30 * time.Second
	// DefaultViewCacheMaxEntries caps memory occupancy of the bounded view LRU cache.
	DefaultViewCacheMaxEntries = 256
)

type viewCacheEntry struct {
	bvid      string
	view      object
	expiresAt time.Time
}

type viewLRUCache struct {
	mu         sync.Mutex
	ttl        time.Duration
	maxEntries int
	entries    map[string]*list.Element
	lru        *list.List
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
	}
}

func (c *viewLRUCache) get(bvid string, now time.Time) (object, bool) {
	if c == nil || bvid == "" {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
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

func (c *viewLRUCache) put(bvid string, view object, now time.Time) {
	if c == nil || bvid == "" || view == nil {
		return
	}
	cloned := unified.Clone(view)
	c.mu.Lock()
	defer c.mu.Unlock()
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
