package toutiao

import (
	"context"
	"sync"
	"time"
)

const (
	defaultTTWIDCacheTTL = 10 * time.Minute
	maxCachedTTWIDLen    = 1024
)

// ttwidCache caches ONLY the server-generated anonymous ByteDance ttwid cookie
// obtained from official POST https://ttwid.bytedance.com/ttwid/union/register/.
// It is strictly in-memory, never persisted to disk, never logged, and never
// stores user-supplied cookies or credentials.
type ttwidCache struct {
	mu         sync.Mutex
	ttl        time.Duration
	now        func() time.Time
	gen        uint64
	value      string
	expiresAt  time.Time
	refreshing chan struct{}
}

func newTTWIDCache(ttl time.Duration, now func() time.Time) *ttwidCache {
	if ttl <= 0 {
		ttl = defaultTTWIDCacheTTL
	}
	if now == nil {
		now = time.Now
	}
	return &ttwidCache{ttl: ttl, now: now}
}

func (c *ttwidCache) String() string   { return "ttwidCache{redacted}" }
func (c *ttwidCache) GoString() string { return c.String() }

func (c *ttwidCache) currentTime() time.Time {
	if c != nil && c.now != nil {
		return c.now()
	}
	return time.Now()
}

func validCachedTTWID(v string) bool {
	if len(v) == 0 || v == "0" || len(v) > maxCachedTTWIDLen {
		return false
	}
	for _, r := range v {
		if r <= 0x20 || r >= 0x7f || r == ';' {
			return false
		}
	}
	return true
}

func (c *ttwidCache) get() (string, uint64, bool) {
	if c == nil {
		return "", 0, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.value == "" || !c.currentTime().Before(c.expiresAt) {
		return "", 0, false
	}
	return c.value, c.gen, true
}

func (c *ttwidCache) refresh(
	ctx context.Context,
	staleGen uint64,
	register func(context.Context) (string, response),
) (val string, gen uint64, regResp response, ok bool) {
	if c == nil {
		got, resp := register(ctx)
		return got, 0, resp, got != "" && got != "0"
	}
	for {
		if ctx.Err() != nil {
			return "", 0, response{budgetExhausted: true}, false
		}
		c.mu.Lock()
		if staleGen != 0 && c.gen == staleGen {
			c.value = ""
			c.expiresAt = time.Time{}
		}
		if c.value != "" && c.currentTime().Before(c.expiresAt) && (staleGen == 0 || c.gen != staleGen) {
			got := c.value
			gotGen := c.gen
			c.mu.Unlock()
			return got, gotGen, response{ok: true, status: 200, ttwid: got}, true
		}
		if c.refreshing != nil {
			waitCh := c.refreshing
			c.mu.Unlock()
			select {
			case <-waitCh:
				continue
			case <-ctx.Done():
				return "", 0, response{budgetExhausted: true}, false
			}
		}
		ch := make(chan struct{})
		c.refreshing = ch
		c.mu.Unlock()

		var (
			freshVal  string
			freshResp response
			storedGen uint64
			storedOK  bool
		)
		func() {
			defer func() {
				c.mu.Lock()
				if freshResp.ok && freshResp.status == 200 && validCachedTTWID(freshVal) {
					now := c.currentTime()
					c.gen++
					c.value = freshVal
					c.expiresAt = now.Add(c.ttl)
					storedGen = c.gen
					storedOK = true
				}
				c.refreshing = nil
				close(ch)
				c.mu.Unlock()
			}()
			freshVal, freshResp = register(ctx)
		}()
		if storedOK {
			return freshVal, storedGen, freshResp, true
		}
		// Allow non-cacheable but syntactically accepted non-empty values on a
		// single parse without polluting the shared cache.
		if freshResp.ok && freshResp.status == 200 && freshVal != "" && freshVal != "0" {
			return freshVal, 0, freshResp, true
		}
		return "", 0, freshResp, false
	}
}
