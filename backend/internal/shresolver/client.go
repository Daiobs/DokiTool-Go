package shresolver

import (
	"bytes"
	"container/list"
	"context"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/bilibili"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/douyin"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/probe"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	clientTimeout      = probe.Timeout + 2*time.Second
	maxV1ResponseBytes = 32 << 10
	maxResponseBytes   = 128 << 10
	// defaultValidatorDNSCacheTTL aligns Tokyo responseValidator's positive
	// public-IP DNS cache with real CDN A/CNAME TTLs (30-60s) and DokiTool's
	// fetch.Client / ytengine gateDNSCache (30s). Only validated all-public IPs
	// are cached; non-public results and active errors are never cached and evict
	// prior entries. Note: direct-access CDN URLs are fetched by the user's client,
	// so this check is a validation-time anti-poisoning gate rather than a
	// client-side IP pin (see layered URL/host/CID/object-path checks).
	defaultValidatorDNSCacheTTL           = 30 * time.Second
	maxValidatorDNSCacheEntries           = 512
	defaultValidatorHostLookupLimit       = 1500 * time.Millisecond
	bilibiliValidatorHostLookupLimit      = 1000 * time.Millisecond
	defaultValidatorBackupHostLookupLimit = 450 * time.Millisecond
	// validatorPostReceiptBudget strictly exceeds defaultValidatorHostLookupLimit
	// so a single slow Douyin mirror times out cleanly under its per-host limit
	// without aborting fast mirrors or 4K candidates on a late receipt, while
	// hard-capping post-receipt validation even when a wire receipt arrives early.
	validatorPostReceiptBudget = 2000 * time.Millisecond
	// bilibiliValidatorPostReceiptBudget strictly exceeds
	// bilibiliValidatorHostLookupLimit (1000ms) while tightening Bilibili's
	// shorter 3s wire path end-to-end ceiling to <= 4.3s.
	bilibiliValidatorPostReceiptBudget = 1300 * time.Millisecond
	// Explicit finite end-to-end worst-case ceilings (wire wait + capped
	// post-receipt Tokyo DNS validation; always further bounded by parent ctx).
	ResolveOriginalTotalBudget = clientTimeout + validatorPostReceiptBudget
	ResolveWorkTotalBudget     = WorkTimeout + validatorPostReceiptBudget
	ResolveBilibiliTotalBudget = BilibiliTimeout + bilibiliValidatorPostReceiptBudget
	maxValidatorDNSConcurrency = 8
)

var errUnavailable = errors.New("Shanghai original address unavailable")

type Client struct {
	responseValidator
	endpoint        string
	token           string
	bilibiliEnabled atomic.Bool
	executor        fetch.Executor
	local           *http.Client
	stats           shanghaiCounters
}

type validatorDNSCacheEntry struct {
	host      string
	ips       []netip.Addr
	expiresAt time.Time
}

type publicHostDNSCache struct {
	mu         sync.Mutex
	ttl        time.Duration
	maxEntries int
	entries    map[string]*list.Element
	lru        *list.List
}

func newPublicHostDNSCache(ttl time.Duration, maxEntries int) *publicHostDNSCache {
	if maxEntries <= 0 {
		maxEntries = maxValidatorDNSCacheEntries
	}
	return &publicHostDNSCache{
		ttl:        ttl,
		maxEntries: maxEntries,
		entries:    make(map[string]*list.Element),
		lru:        list.New(),
	}
}

func normalizeDNSHost(raw string) string {
	return strings.ToLower(strings.TrimRight(strings.TrimSpace(raw), "."))
}

func (c *publicHostDNSCache) get(host string, now time.Time) ([]netip.Addr, bool) {
	if c == nil {
		return nil, false
	}
	key := normalizeDNSHost(host)
	if key == "" {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ttl <= 0 || c.entries == nil {
		return nil, false
	}
	elem, ok := c.entries[key]
	if !ok {
		return nil, false
	}
	entry := elem.Value.(*validatorDNSCacheEntry)
	if !now.Before(entry.expiresAt) {
		c.lru.Remove(elem)
		delete(c.entries, key)
		return nil, false
	}
	c.lru.MoveToFront(elem)
	return append([]netip.Addr(nil), entry.ips...), true
}

func (c *publicHostDNSCache) put(host string, ips []netip.Addr, now time.Time) {
	if c == nil || !allPublicIPs(ips) {
		return
	}
	key := normalizeDNSHost(host)
	if key == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ttl <= 0 {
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
		limit = maxValidatorDNSCacheEntries
	}
	for c.lru.Len() >= limit {
		oldest := c.lru.Back()
		if oldest == nil {
			break
		}
		c.lru.Remove(oldest)
		delete(c.entries, oldest.Value.(*validatorDNSCacheEntry).host)
	}
	elem := c.lru.PushFront(&validatorDNSCacheEntry{
		host:      key,
		ips:       append([]netip.Addr(nil), ips...),
		expiresAt: now.Add(c.ttl),
	})
	c.entries[key] = elem
}

func (c *publicHostDNSCache) evict(host string) {
	if c == nil {
		return
	}
	key := normalizeDNSHost(host)
	if key == "" {
		return
	}
	c.mu.Lock()
	if c.entries != nil {
		if elem, ok := c.entries[key]; ok {
			c.lru.Remove(elem)
			delete(c.entries, key)
		}
	}
	c.mu.Unlock()
}

func (c *publicHostDNSCache) clear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.entries = make(map[string]*list.Element)
	c.lru = list.New()
	c.mu.Unlock()
}

func (c *publicHostDNSCache) setTTL(ttl time.Duration) {
	if c == nil {
		return
	}
	c.mu.Lock()
	if ttl <= 0 {
		c.ttl = 0
	} else {
		c.ttl = ttl
	}
	// Clear existing entries so lowering or disabling TTL takes effect immediately.
	c.entries = make(map[string]*list.Element)
	c.lru = list.New()
	c.mu.Unlock()
}

// Both delivery modes validate untrusted wire observations before they reach the formatter.
type dnsFlight struct {
	done     chan struct{}
	cancel   context.CancelFunc
	waiters  int
	ips      []netip.Addr
	err      error
	timedOut bool
}

type dnsSingleflight struct {
	mu      sync.Mutex
	flights map[string]*dnsFlight
}

type responseValidator struct {
	lookup                         func(context.Context, string, string) ([]netip.Addr, error)
	now                            func() time.Time
	dnsCache                       *publicHostDNSCache
	dnsInflight                    *dnsSingleflight
	hostLookupLimit                time.Duration
	bilibiliHostLookupLimit        time.Duration
	backupHostLookupLimit          time.Duration
	postReceiptBudgetLimit         time.Duration
	bilibiliPostReceiptBudgetLimit time.Duration
}

func newResponseValidator() responseValidator {
	return responseValidator{
		lookup:      net.DefaultResolver.LookupNetIP,
		now:         time.Now,
		dnsCache:    newPublicHostDNSCache(defaultValidatorDNSCacheTTL, maxValidatorDNSCacheEntries),
		dnsInflight: &dnsSingleflight{flights: make(map[string]*dnsFlight)},
	}
}

func (c *responseValidator) perHostLookupLimit() time.Duration {
	if c != nil && c.hostLookupLimit > 0 {
		return c.hostLookupLimit
	}
	return defaultValidatorHostLookupLimit
}

func (c *responseValidator) bilibiliPerHostLookupLimit() time.Duration {
	if c != nil && c.bilibiliHostLookupLimit > 0 {
		return c.bilibiliHostLookupLimit
	}
	if c != nil && c.hostLookupLimit > 0 {
		return c.hostLookupLimit
	}
	return bilibiliValidatorHostLookupLimit
}

func (c *responseValidator) backupPerHostLookupLimit(primaryLimit time.Duration) time.Duration {
	limit := defaultValidatorBackupHostLookupLimit
	if c != nil && c.backupHostLookupLimit > 0 {
		limit = c.backupHostLookupLimit
	}
	if primaryLimit > 0 && limit > primaryLimit {
		return primaryLimit
	}
	return limit
}

func (c *responseValidator) postReceiptBudget() time.Duration {
	if c != nil && c.postReceiptBudgetLimit > 0 {
		return c.postReceiptBudgetLimit
	}
	return validatorPostReceiptBudget
}

func (c *responseValidator) bilibiliPostReceiptBudget() time.Duration {
	if c != nil && c.bilibiliPostReceiptBudgetLimit > 0 {
		return c.bilibiliPostReceiptBudgetLimit
	}
	if c != nil && c.postReceiptBudgetLimit > 0 {
		return c.postReceiptBudgetLimit
	}
	return bilibiliValidatorPostReceiptBudget
}

// validationContext derives a strictly bounded post-receipt validation context
// from parent so a valid late receipt arriving near the wire deadline still gets
// a bounded Tokyo DNS verification & slow-mirror isolation window, while a fast
// wire receipt is never allowed to burn the full remaining wire budget on
// pathological DNS waves. Parent cancellation and tighter parent deadlines are
// always strictly honored.
func validationContext(parent context.Context) (context.Context, context.CancelFunc) {
	return validationContextWithBudget(parent, validatorPostReceiptBudget)
}

func validationContextWithBudget(parent context.Context, budget time.Duration) (context.Context, context.CancelFunc) {
	if budget <= 0 {
		budget = validatorPostReceiptBudget
	}
	return context.WithTimeout(parent, budget)
}

func (c *responseValidator) validationContext(parent context.Context) (context.Context, context.CancelFunc) {
	return validationContextWithBudget(parent, c.postReceiptBudget())
}

func (c *responseValidator) bilibiliValidationContext(parent context.Context) (context.Context, context.CancelFunc) {
	return validationContextWithBudget(parent, c.bilibiliPostReceiptBudget())
}

func (c *responseValidator) currentTimeLocked() time.Time {
	if c != nil && c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *responseValidator) currentTime() time.Time {
	if c == nil {
		return time.Now()
	}
	var fn func() time.Time
	if c.dnsInflight != nil {
		c.dnsInflight.mu.Lock()
		fn = c.now
		c.dnsInflight.mu.Unlock()
	} else {
		fn = c.now
	}
	if fn != nil {
		return fn()
	}
	return time.Now()
}

func (c *responseValidator) setClock(now func() time.Time) {
	if c == nil || now == nil {
		return
	}
	if c.dnsInflight != nil {
		c.dnsInflight.mu.Lock()
		c.now = now
		c.dnsInflight.mu.Unlock()
		return
	}
	c.now = now
}

func (c *responseValidator) getLookup() func(context.Context, string, string) ([]netip.Addr, error) {
	if c == nil {
		return net.DefaultResolver.LookupNetIP
	}
	var fn func(context.Context, string, string) ([]netip.Addr, error)
	if c.dnsInflight != nil {
		c.dnsInflight.mu.Lock()
		fn = c.lookup
		c.dnsInflight.mu.Unlock()
	} else {
		fn = c.lookup
	}
	if fn == nil {
		return net.DefaultResolver.LookupNetIP
	}
	return fn
}

func (c *responseValidator) setLookup(fn func(context.Context, string, string) ([]netip.Addr, error)) {
	if c == nil || fn == nil {
		return
	}
	if sf := c.dnsInflight; sf != nil {
		sf.mu.Lock()
		c.lookup = fn
		for host, f := range sf.flights {
			delete(sf.flights, host)
			if f != nil && f.cancel != nil {
				f.cancel()
			}
		}
		if c.dnsCache != nil {
			c.dnsCache.clear()
		}
		sf.mu.Unlock()
		return
	}
	c.lookup = fn
	if c.dnsCache != nil {
		c.dnsCache.clear()
	}
}

func (c *responseValidator) setDNSCacheTTL(ttl time.Duration) {
	if c == nil {
		return
	}
	if sf := c.dnsInflight; sf != nil {
		sf.mu.Lock()
		for host, f := range sf.flights {
			delete(sf.flights, host)
			if f != nil && f.cancel != nil {
				f.cancel()
			}
		}
		if c.dnsCache == nil {
			c.dnsCache = newPublicHostDNSCache(ttl, maxValidatorDNSCacheEntries)
		} else {
			c.dnsCache.setTTL(ttl)
		}
		sf.mu.Unlock()
		return
	}
	if c.dnsCache == nil {
		c.dnsCache = newPublicHostDNSCache(ttl, maxValidatorDNSCacheEntries)
		return
	}
	c.dnsCache.setTTL(ttl)
}

// NewClient pins the service URL from operator configuration. Only a literal
// loopback HTTPS endpoint may use a nonstandard port (isolated SSH forwarding).
// Its certificate is verified with the same system trust as a public endpoint.
func NewClient(endpoint, token string, executor fetch.Executor) (*Client, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.EscapedPath() != Path ||
		u.User != nil || u.ForceQuery || u.RawQuery != "" || strings.Contains(endpoint, "#") ||
		!ValidToken(token) || executor == nil {
		return nil, errUnavailable
	}
	c := &Client{endpoint: endpoint, token: token, executor: executor, responseValidator: newResponseValidator()}
	ip, err := netip.ParseAddr(u.Hostname())
	if err == nil && ip.IsLoopback() && ip.Zone() == "" {
		c.local = &http.Client{
			Transport: &http.Transport{DisableKeepAlives: true, DisableCompression: true,
				MaxResponseHeaderBytes: 8192, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	} else if !fetch.AllowHosts(u.Hostname())(endpoint) || err == nil && !fetch.PublicIP(ip) {
		return nil, errUnavailable
	}
	return c, nil
}

// WithLookupNetIP overrides host DNS validation for isolated tests and loopback harnesses.
func (c *Client) WithLookupNetIP(fn func(context.Context, string, string) ([]netip.Addr, error)) *Client {
	if c != nil && fn != nil {
		c.setLookup(fn)
	}
	return c
}

// WithDNSCacheTTL overrides the validator public-host DNS cache TTL (<=0 disables caching).
func (c *Client) WithDNSCacheTTL(ttl time.Duration) *Client {
	if c != nil {
		c.setDNSCacheTTL(ttl)
	}
	return c
}

// WithClock overrides wall-clock evaluation for deterministic expiry tests.
func (c *Client) WithClock(now func() time.Time) *Client {
	if c != nil && now != nil {
		c.setClock(now)
	}
	return c
}

// WithBilibili configures whether Japan sends Bilibili tasks to the direct Shanghai endpoint (disabled by default).
func (c *Client) WithBilibili(enabled bool) *Client {
	if c != nil {
		c.bilibiliEnabled.Store(enabled)
	}
	return c
}

// BilibiliEnabled reports whether Bilibili Shanghai resolution is enabled on c.
func (c *Client) BilibiliEnabled() bool {
	return c != nil && c.bilibiliEnabled.Load()
}

// ResolveOriginal uses a two-phase budget bounded by parent: up to clientTimeout
// (8s) for the Shanghai wire wait plus a capped post-receipt Tokyo DNS validation
// window (validatorPostReceiptBudget = 2s, ResolveOriginalTotalBudget <= 10s).
// No credentials, full media bytes or arbitrary fetch target cross this boundary.
func (c *Client) ResolveOriginal(parent context.Context, videoID string) (rows []unified.Object, err error) {
	totalStart := time.Now()
	reason := fallbackReasonValidationFailed
	defer func() {
		if !errors.Is(err, douyin.ErrProtocolV1) {
			c.stats.recordStageDuration(parent, platDouyinIdx, stageTotal, time.Since(totalStart))
		}
		c.stats.recordResolveOutcomeWithReason(parent, platDouyinIdx, err, reason)
	}()
	if err = parent.Err(); err != nil {
		return nil, err
	}
	if !ValidVideoID(videoID) {
		return nil, errUnavailable
	}
	ctx, cancel := context.WithTimeout(parent, clientTimeout)
	defer cancel()
	body, _ := json.Marshal(map[string]string{"video_id": videoID})
	headers := http.Header{"Authorization": {"Bearer " + c.token}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}
	remoteStart := time.Now()
	payload, status, reqErr := c.request(ctx, body, headers, clientTimeout)
	c.stats.recordStageDuration(parent, platDouyinIdx, stageRemoteWait, time.Since(remoteStart))
	if err = ctx.Err(); err != nil {
		reason = fallbackReasonWorkerTimeout
		return nil, err
	}
	if reqErr != nil && status == 0 {
		reason = fallbackReasonOffline
		return nil, errUnavailable
	}
	if reqErr != nil || status != http.StatusOK {
		reason = fallbackReasonUpstreamEmpty
		return nil, errUnavailable
	}
	cancel()
	valStart := time.Now()
	valCtx, valCancel := c.validationContext(parent)
	defer valCancel()
	var dnsMeta dnsCheckTelemetry
	rows, reason, dnsMeta, err = c.validateResponseWithTelemetry(valCtx, videoID, payload)
	c.stats.recordStageDuration(parent, platDouyinIdx, stageValidate, time.Since(valStart))
	c.stats.recordDNSCacheStats(parent, platDouyinIdx, dnsMeta.cacheHits, dnsMeta.cacheMisses, dnsMeta.lookupDur)
	return rows, err
}

// ResolveWork requests all domestic rendition URLs and 4K original candidates
// for awemeID using a two-phase budget bounded by parent: up to WorkTimeout (9s)
// for the Shanghai wire wait plus a capped post-receipt Tokyo DNS validation
// window (validatorPostReceiptBudget = 2s, ResolveWorkTotalBudget <= 11s).
// If the remote endpoint speaks only v1 and rejects the v2 request with HTTP 400,
// ErrProtocolV1 is returned so the caller can fall back to ResolveOriginal.
func (c *Client) ResolveWork(parent context.Context, awemeID string) (work *douyin.ShanghaiWork, err error) {
	totalStart := time.Now()
	reason := fallbackReasonValidationFailed
	defer func() {
		if !errors.Is(err, douyin.ErrProtocolV1) {
			c.stats.recordStageDuration(parent, platDouyinIdx, stageTotal, time.Since(totalStart))
		}
		c.stats.recordResolveOutcomeWithReason(parent, platDouyinIdx, err, reason)
	}()
	if err = parent.Err(); err != nil {
		return nil, err
	}
	if !douyin.ValidAwemeID(awemeID) {
		return nil, errUnavailable
	}
	ctx, cancel := context.WithTimeout(parent, WorkTimeout)
	defer cancel()
	body, _ := json.Marshal(struct {
		Protocol int    `json:"protocol"`
		AwemeID  string `json:"aweme_id"`
	}{Protocol: ProtocolV2, AwemeID: awemeID})
	headers := http.Header{"Authorization": {"Bearer " + c.token}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}
	remoteStart := time.Now()
	payload, status, reqErr := c.request(ctx, body, headers, WorkTimeout)
	if err = ctx.Err(); err != nil {
		c.stats.recordStageDuration(parent, platDouyinIdx, stageRemoteWait, time.Since(remoteStart))
		reason = fallbackReasonWorkerTimeout
		return nil, err
	}
	if status == http.StatusBadRequest {
		return nil, douyin.ErrProtocolV1
	}
	c.stats.recordStageDuration(parent, platDouyinIdx, stageRemoteWait, time.Since(remoteStart))
	if reqErr != nil && status == 0 {
		reason = fallbackReasonOffline
		return nil, errUnavailable
	}
	if reqErr != nil || status != http.StatusOK {
		reason = fallbackReasonUpstreamEmpty
		return nil, errUnavailable
	}
	cancel()
	valStart := time.Now()
	valCtx, valCancel := c.validationContext(parent)
	defer valCancel()
	var dnsMeta dnsCheckTelemetry
	work, reason, dnsMeta, err = c.validateWorkResponseWithTelemetry(valCtx, awemeID, payload)
	c.stats.recordStageDuration(parent, platDouyinIdx, stageValidate, time.Since(valStart))
	c.stats.recordDNSCacheStats(parent, platDouyinIdx, dnsMeta.cacheHits, dnsMeta.cacheMisses, dnsMeta.lookupDur)
	return work, err
}

// ResolveBilibili requests domestic Bilibili stream observations for (bvid, cid)
// using a two-phase budget bounded by parent (BilibiliTimeout = 3s wire wait +
// capped bilibiliValidatorPostReceiptBudget = 1.3s validation,
// ResolveBilibiliTotalBudget <= 4.3s) and immediately commits a hit outcome on success.
func (c *Client) ResolveBilibili(parent context.Context, bvid string, cid int64) (*bilibili.ShanghaiPlay, error) {
	play, finish, err := c.ResolveBilibiliPending(parent, bvid, cid)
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
func (c *Client) ResolveBilibiliPending(parent context.Context, bvid string, cid int64) (play *bilibili.ShanghaiPlay, finish func(bool), err error) {
	if !c.BilibiliEnabled() {
		return nil, nil, errUnavailable
	}
	totalStart := time.Now()
	reason := fallbackReasonValidationFailed
	defer func() {
		c.stats.recordStageDuration(parent, platBilibiliIdx, stageTotal, time.Since(totalStart))
		if err != nil {
			c.stats.recordResolveOutcomeWithReason(parent, platBilibiliIdx, err, reason)
		}
	}()
	if err = parent.Err(); err != nil {
		return nil, nil, err
	}
	if !bilibili.ValidBVID(bvid) || !bilibili.ValidCID(cid) {
		return nil, nil, errUnavailable
	}
	ctx, cancel := context.WithTimeout(parent, BilibiliTimeout)
	defer cancel()
	body, _ := json.Marshal(struct {
		Protocol int    `json:"protocol"`
		TaskType string `json:"task_type"`
		BVID     string `json:"bvid"`
		CID      int64  `json:"cid"`
	}{Protocol: ProtocolV2, TaskType: TaskBilibili, BVID: bvid, CID: cid})
	headers := http.Header{"Authorization": {"Bearer " + c.token}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}
	remoteStart := time.Now()
	payload, status, reqErr := c.request(ctx, body, headers, BilibiliTimeout)
	c.stats.recordStageDuration(parent, platBilibiliIdx, stageRemoteWait, time.Since(remoteStart))
	if err = ctx.Err(); err != nil {
		reason = fallbackReasonWorkerTimeout
		return nil, nil, err
	}
	if reqErr != nil && status == 0 {
		reason = fallbackReasonOffline
		return nil, nil, errUnavailable
	}
	if reqErr != nil || status != http.StatusOK {
		reason = fallbackReasonUpstreamEmpty
		return nil, nil, errUnavailable
	}
	cancel()
	valStart := time.Now()
	valCtx, valCancel := c.bilibiliValidationContext(parent)
	defer valCancel()
	var dnsMeta dnsCheckTelemetry
	play, reason, dnsMeta, err = c.validateBilibiliResponseWithTelemetry(valCtx, bvid, cid, payload)
	c.stats.recordStageDuration(parent, platBilibiliIdx, stageValidate, time.Since(valStart))
	c.stats.recordDNSCacheStats(parent, platBilibiliIdx, dnsMeta.cacheHits, dnsMeta.cacheMisses, dnsMeta.lookupDur)
	if err != nil {
		return nil, nil, err
	}
	var once sync.Once
	finish = func(matched bool) {
		once.Do(func() {
			if matched {
				c.stats.recordResolveOutcomeWithReason(parent, platBilibiliIdx, nil, fallbackReasonNone)
			} else {
				c.stats.recordResolveOutcomeWithReason(parent, platBilibiliIdx, errUnavailable, fallbackReasonQualityMismatch)
			}
		})
	}
	return play, finish, nil
}

// ShanghaiTotalHits returns cumulative Shanghai resolution hits lock-free via atomics.
func (c *Client) ShanghaiTotalHits() uint64 {
	if c == nil {
		return 0
	}
	return c.stats.channels[chAnonIdx].hits.Load() + c.stats.channels[chOwnerIdx].hits.Load()
}

// ShanghaiStatsSnapshot returns a point-in-time snapshot of direct-mode Shanghai resolution counters.
func (c *Client) ShanghaiStatsSnapshot() StatsSnapshot {
	if c == nil {
		return StatsSnapshot{Mode: "off"}
	}
	return c.stats.snapshot("direct", 0, 0, 0)
}

// PlatformStatsSnapshot returns per-platform (Douyin vs Bilibili) resolution counters.
func (c *Client) PlatformStatsSnapshot() PlatformBreakdown {
	if c == nil {
		return PlatformBreakdown{}
	}
	return c.stats.platformBreakdown()
}

type dnsCheckTelemetry struct {
	cacheHits     uint64
	cacheMisses   uint64
	lookupDur     time.Duration
	timedOut      bool
	timedOutHosts map[string]bool
}

func (c *responseValidator) validateResponse(ctx context.Context, videoID string, payload []byte) ([]unified.Object, error) {
	rows, _, _, err := c.validateResponseWithTelemetry(ctx, videoID, payload)
	return rows, err
}

func (c *responseValidator) validateResponseWithTelemetry(ctx context.Context, videoID string, payload []byte) ([]unified.Object, fallbackReason, dnsCheckTelemetry, error) {
	if len(payload) == 0 || bytes.Equal(bytes.TrimSpace(payload), []byte("null")) {
		return nil, fallbackReasonUpstreamEmpty, dnsCheckTelemetry{}, errUnavailable
	}
	if len(payload) > maxV1ResponseBytes {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}
	d := json.NewDecoder(bytes.NewReader(payload))
	d.UseNumber()
	d.DisallowUnknownFields()
	var result Response
	if d.Decode(&result) != nil || d.Decode(&struct{}{}) != io.EOF || result.VideoID != videoID || len(result.Candidates) < 1 || len(result.Candidates) > 2 {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}
	return c.validateCandidatesWithTelemetry(ctx, result.Candidates, c.currentTime().Unix(), nil)
}

type preparedCandidate struct {
	url        string
	route      string
	object     string
	prefix     string
	obtainedAt int64
	expiresAt  int64
	metadata   unified.Object
}

func prepareCandidates(candidates []Candidate, now int64) ([]preparedCandidate, error) {
	prepared := make([]preparedCandidate, 0, len(candidates))
	seen := map[string]bool{}
	for _, v := range candidates {
		u, err := url.Parse(v.URL)
		object := unified.DouyinStoragePath(v.URL)
		if err != nil || object == "" || !validProbeMetadata(v.Metadata) ||
			v.ObtainedAt < now-60 || v.ObtainedAt > now+30 ||
			v.ExpiresAt != explicitExpiry(u) || v.ExpiresAt != 0 && v.ExpiresAt <= now {
			return nil, errUnavailable
		}
		if prefix, err := hex.DecodeString(v.PrefixSHA256); err != nil || len(prefix) != 32 {
			return nil, errUnavailable
		}
		route := strings.ToLower(u.Hostname())
		prefix := strings.ToLower(v.PrefixSHA256)
		if len(prepared) > 0 && (prepared[0].object != object || prepared[0].prefix != prefix || !unified.Equal(prepared[0].metadata, v.Metadata)) {
			return nil, errUnavailable
		}
		if seen[route] {
			continue
		}
		seen[route] = true
		prepared = append(prepared, preparedCandidate{
			url:        v.URL,
			route:      route,
			object:     object,
			prefix:     prefix,
			obtainedAt: v.ObtainedAt,
			expiresAt:  v.ExpiresAt,
			metadata:   v.Metadata,
		})
	}
	return prepared, nil
}

type preparedRenditionURL struct {
	normalized string
	host       string
	exp        int64
}

type preparedRenditionGroup struct {
	key  string
	urls []preparedRenditionURL
}

func (c *responseValidator) validateWorkResponse(ctx context.Context, awemeID string, payload []byte) (*douyin.ShanghaiWork, error) {
	work, _, _, err := c.validateWorkResponseWithTelemetry(ctx, awemeID, payload)
	return work, err
}

func (c *responseValidator) validateWorkResponseWithTelemetry(ctx context.Context, awemeID string, payload []byte) (*douyin.ShanghaiWork, fallbackReason, dnsCheckTelemetry, error) {
	if len(payload) == 0 || bytes.Equal(bytes.TrimSpace(payload), []byte("null")) {
		return nil, fallbackReasonUpstreamEmpty, dnsCheckTelemetry{}, errUnavailable
	}
	if len(payload) > maxResponseBytes {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}
	d := json.NewDecoder(bytes.NewReader(payload))
	d.UseNumber()
	d.DisallowUnknownFields()
	var result WorkResponse
	if d.Decode(&result) != nil || d.Decode(&struct{}{}) != io.EOF {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}
	// Legacy v1 receipt shape (no protocol field): handle with v1 rules.
	if result.Protocol == 0 {
		if result.AwemeID != "" || result.Renditions != nil || !ValidVideoID(result.VideoID) {
			return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
		}
		rows, reason, dnsMeta, err := c.validateResponseWithTelemetry(ctx, result.VideoID, payload)
		if err != nil {
			return nil, reason, dnsMeta, err
		}
		return &douyin.ShanghaiWork{VideoID: result.VideoID, Candidates: rows}, fallbackReasonNone, dnsMeta, nil
	}
	if result.Protocol != ProtocolV2 || result.AwemeID != awemeID ||
		len(result.Candidates) > 2 || len(result.Renditions) > douyin.MaxShanghaiRenditionObjects ||
		(result.VideoID != "" && !ValidVideoID(result.VideoID)) ||
		(len(result.Candidates) > 0 && result.VideoID == "") {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}
	now := c.currentTime().Unix()

	// Phase 1: Pure memory syntax/bound validation and unique host collection (zero DNS I/O).
	var prepCandidates []preparedCandidate
	if len(result.Candidates) > 0 {
		var err error
		prepCandidates, err = prepareCandidates(result.Candidates, now)
		if err != nil {
			return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, err
		}
	}
	primaryLimit := c.perHostLookupLimit()
	backupLimit := c.backupPerHostLookupLimit(primaryLimit)
	hostSeen := map[string]bool{}
	hostLimits := map[string]time.Duration{}
	var hosts []string
	addHost := func(h string, primary bool) {
		if h == "" {
			return
		}
		if !hostSeen[h] {
			hostSeen[h] = true
			hosts = append(hosts, h)
		}
		if primary {
			hostLimits[h] = primaryLimit
		} else if _, exists := hostLimits[h]; !exists {
			hostLimits[h] = backupLimit
		}
	}
	for _, cand := range prepCandidates {
		addHost(cand.route, true)
	}

	var prepRenditions []preparedRenditionGroup
	for declaredKey, urls := range result.Renditions {
		if len(urls) > douyin.MaxShanghaiRenditionURLs {
			return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
		}
		if declaredKey == "" {
			continue
		}
		seen := map[string]bool{}
		var items []preparedRenditionURL
		for _, raw := range urls {
			normalized, ok := douyin.NormalizeShanghaiRenditionURL(raw)
			if !ok || unified.DouyinStoragePath(normalized) != declaredKey || seen[normalized] {
				continue
			}
			u, err := url.Parse(normalized)
			if err != nil {
				continue
			}
			exp := explicitExpiry(u)
			if exp != 0 && exp <= now {
				continue
			}
			host := strings.ToLower(u.Hostname())
			seen[normalized] = true
			addHost(host, len(items) == 0)
			items = append(items, preparedRenditionURL{
				normalized: normalized,
				host:       host,
				exp:        exp,
			})
		}
		if len(items) > 0 {
			prepRenditions = append(prepRenditions, preparedRenditionGroup{key: declaredKey, urls: items})
		}
	}

	// Phase 2: Bounded concurrent DNS check with primary-vs-backup per-host timeout isolation
	// and strict 30s public-IP cache (secondary-only backup mirrors drop fast without stalling).
	var dnsOK map[string]bool
	var dnsMeta dnsCheckTelemetry
	if len(hosts) > 0 {
		var err error
		dnsOK, dnsMeta, err = c.checkPublicHostsWithHostLimitsAndTelemetry(ctx, hosts, hostLimits, primaryLimit)
		if err != nil {
			reason := fallbackReasonValidationFailed
			if dnsMeta.timedOut || errors.Is(err, context.DeadlineExceeded) {
				reason = fallbackReasonDNSTimeout
			}
			return nil, reason, dnsMeta, err
		}
	}

	var candidates []unified.Object
	for _, cand := range prepCandidates {
		if !dnsOK[cand.route] {
			reason := fallbackReasonValidationFailed
			if dnsMeta.timedOutHosts[cand.route] {
				reason = fallbackReasonDNSTimeout
			}
			return nil, reason, dnsMeta, errUnavailable
		}
		row := unified.Object{
			"url":           cand.url,
			"metadata":      cand.metadata,
			"source_key":    cand.route,
			"object_key":    cand.object,
			"prefix_sha256": cand.prefix,
			"obtained_at":   cand.obtainedAt,
		}
		if cand.expiresAt > 0 {
			row["expires_at"] = time.Unix(cand.expiresAt, 0).UTC().Format(time.RFC3339)
		}
		candidates = append(candidates, row)
	}

	var renditions map[string]unified.Array
	for _, grp := range prepRenditions {
		var kept unified.Array
		for _, item := range grp.urls {
			if !dnsOK[item.host] {
				continue
			}
			entry := unified.Object{"url": item.normalized}
			if item.exp > 0 {
				entry["expires_at"] = time.Unix(item.exp, 0).UTC().Format(time.RFC3339)
			}
			kept = append(kept, entry)
		}
		if len(kept) > 0 {
			if renditions == nil {
				renditions = map[string]unified.Array{}
			}
			renditions[grp.key] = kept
		}
	}
	if err := ctx.Err(); err != nil {
		reason := fallbackReasonValidationFailed
		if errors.Is(err, context.DeadlineExceeded) {
			reason = fallbackReasonDNSTimeout
		}
		return nil, reason, dnsMeta, err
	}
	return &douyin.ShanghaiWork{
		VideoID:    result.VideoID,
		Candidates: candidates,
		Renditions: renditions,
	}, fallbackReasonNone, dnsMeta, nil
}

type preparedBiliURL struct {
	raw  string
	host string
}

type preparedBiliTrack struct {
	id      int64
	codecID int64
	codecs  string
	urls    []preparedBiliURL
}

func (c *responseValidator) validateBilibiliResponse(ctx context.Context, bvid string, cid int64, payload []byte) (*bilibili.ShanghaiPlay, error) {
	play, _, _, err := c.validateBilibiliResponseWithTelemetry(ctx, bvid, cid, payload)
	return play, err
}

func (c *responseValidator) validateBilibiliResponseWithTelemetry(ctx context.Context, bvid string, cid int64, payload []byte) (*bilibili.ShanghaiPlay, fallbackReason, dnsCheckTelemetry, error) {
	if len(payload) == 0 || bytes.Equal(bytes.TrimSpace(payload), []byte("null")) {
		return nil, fallbackReasonUpstreamEmpty, dnsCheckTelemetry{}, errUnavailable
	}
	if len(payload) > maxResponseBytes {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}
	d := json.NewDecoder(bytes.NewReader(payload))
	d.DisallowUnknownFields()
	var result bilibili.ShanghaiPlay
	if d.Decode(&result) != nil || d.Decode(&struct{}{}) != io.EOF {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}
	if result.BVID != bvid || result.CID != cid || !bilibili.ValidBVID(result.BVID) || !bilibili.ValidCID(result.CID) ||
		len(result.DURLPieces) > bilibili.MaxShanghaiDURLPieces ||
		len(result.DashVideo) > bilibili.MaxShanghaiDashTracks ||
		len(result.DashAudio) > bilibili.MaxShanghaiDashTracks ||
		(len(result.DURLPieces) == 0 && result.DURLQuality != 0) ||
		(len(result.DURLPieces) > 0 && result.DURLQuality <= 0) {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}

	now := c.currentTime().Unix()

	// Phase 1: Pure memory syntax/bound validation and unique host collection (zero DNS I/O).
	prepareURLs := func(urls []string) ([]preparedBiliURL, error) {
		if len(urls) > bilibili.MaxShanghaiTrackURLs {
			return nil, errUnavailable
		}
		var kept []preparedBiliURL
		seen := map[string]bool{}
		for _, raw := range urls {
			if seen[raw] {
				continue
			}
			exp, ok := bilibili.ValidateShanghaiMediaURLForCID(raw, cid, true)
			if !ok || exp <= now {
				continue
			}
			u, err := url.Parse(raw)
			if err != nil {
				continue
			}
			seen[raw] = true
			kept = append(kept, preparedBiliURL{
				raw:  raw,
				host: strings.ToLower(u.Hostname()),
			})
		}
		return kept, nil
	}

	var prepDURL [][]preparedBiliURL
	durlSyntacticallyOK := len(result.DURLPieces) > 0
	for _, piece := range result.DURLPieces {
		parsed, err := prepareURLs(piece.URLs)
		if err != nil {
			return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, err
		}
		if len(parsed) == 0 {
			durlSyntacticallyOK = false
		}
		prepDURL = append(prepDURL, parsed)
	}

	prepareTracks := func(tracks []bilibili.ShanghaiDashTrack) ([]preparedBiliTrack, error) {
		var out []preparedBiliTrack
		for _, tr := range tracks {
			if tr.ID <= 0 || tr.CodecID < 0 || !validWireCodecs(tr.Codecs) {
				return nil, errUnavailable
			}
			parsed, err := prepareURLs(tr.URLs)
			if err != nil {
				return nil, err
			}
			if len(parsed) == 0 {
				continue
			}
			out = append(out, preparedBiliTrack{
				id:      tr.ID,
				codecID: tr.CodecID,
				codecs:  tr.Codecs,
				urls:    parsed,
			})
		}
		return out, nil
	}

	prepVideo, err := prepareTracks(result.DashVideo)
	if err != nil {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, err
	}
	prepAudio, err := prepareTracks(result.DashAudio)
	if err != nil {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, err
	}

	primaryLimit := c.bilibiliPerHostLookupLimit()
	backupLimit := c.backupPerHostLookupLimit(primaryLimit)
	hostSeen := map[string]bool{}
	hostLimits := map[string]time.Duration{}
	var hosts []string
	addHost := func(h string, primary bool) {
		if h == "" {
			return
		}
		if !hostSeen[h] {
			hostSeen[h] = true
			hosts = append(hosts, h)
		}
		if primary {
			hostLimits[h] = primaryLimit
		} else if _, exists := hostLimits[h]; !exists {
			hostLimits[h] = backupLimit
		}
	}
	if durlSyntacticallyOK {
		for _, piece := range prepDURL {
			for idx, u := range piece {
				addHost(u.host, idx == 0)
			}
		}
	}
	for _, tr := range prepVideo {
		for idx, u := range tr.urls {
			addHost(u.host, idx == 0)
		}
	}
	for _, tr := range prepAudio {
		for idx, u := range tr.urls {
			addHost(u.host, idx == 0)
		}
	}
	if len(hosts) == 0 {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, errUnavailable
	}

	// Phase 2: Bounded concurrent DNS check with Bilibili primary-vs-backup per-host timeout
	// isolation and strict 30s public-IP cache.
	dnsOK, dnsMeta, err := c.checkPublicHostsWithHostLimitsAndTelemetry(ctx, hosts, hostLimits, primaryLimit)
	if err != nil {
		reason := fallbackReasonValidationFailed
		if dnsMeta.timedOut || errors.Is(err, context.DeadlineExceeded) {
			reason = fallbackReasonDNSTimeout
		}
		return nil, reason, dnsMeta, err
	}

	out := &bilibili.ShanghaiPlay{
		BVID: bvid,
		CID:  cid,
	}
	if durlSyntacticallyOK {
		pieces := make([]bilibili.ShanghaiDURLPiece, 0, len(prepDURL))
		allOK := true
		for _, piece := range prepDURL {
			var kept []string
			for _, u := range piece {
				if dnsOK[u.host] {
					kept = append(kept, u.raw)
				}
			}
			if len(kept) == 0 {
				allOK = false
				break
			}
			pieces = append(pieces, bilibili.ShanghaiDURLPiece{URLs: kept})
		}
		if allOK && len(pieces) == len(prepDURL) {
			out.DURLQuality = result.DURLQuality
			out.DURLPieces = pieces
		}
	}

	filterTracks := func(tracks []preparedBiliTrack) []bilibili.ShanghaiDashTrack {
		var keptTracks []bilibili.ShanghaiDashTrack
		for _, tr := range tracks {
			var kept []string
			for _, u := range tr.urls {
				if dnsOK[u.host] {
					kept = append(kept, u.raw)
				}
			}
			if len(kept) == 0 {
				continue
			}
			keptTracks = append(keptTracks, bilibili.ShanghaiDashTrack{
				ID:      tr.id,
				CodecID: tr.codecID,
				Codecs:  tr.codecs,
				URLs:    kept,
			})
		}
		return keptTracks
	}

	out.DashVideo = filterTracks(prepVideo)
	out.DashAudio = filterTracks(prepAudio)
	if err := ctx.Err(); err != nil {
		reason := fallbackReasonValidationFailed
		if errors.Is(err, context.DeadlineExceeded) {
			reason = fallbackReasonDNSTimeout
		}
		return nil, reason, dnsMeta, err
	}
	if !out.HasAnyRoute() {
		reason := fallbackReasonValidationFailed
		if dnsMeta.timedOut {
			reason = fallbackReasonDNSTimeout
		}
		return nil, reason, dnsMeta, errUnavailable
	}
	return out, fallbackReasonNone, dnsMeta, nil
}

func validWireCodecs(s string) bool {
	if s == "" {
		return true
	}
	if s == "0" || len(s) > 64 || strings.TrimSpace(s) != s {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func allPublicIPs(ips []netip.Addr) bool {
	if len(ips) == 0 {
		return false
	}
	for _, ip := range ips {
		if !fetch.PublicIP(ip) {
			return false
		}
	}
	return true
}

func (c *responseValidator) checkPublicHost(ctx context.Context, host string) (bool, error) {
	res, err := c.checkPublicHosts(ctx, []string{host})
	if err != nil {
		return false, err
	}
	return res[normalizeDNSHost(host)], nil
}

func (c *responseValidator) checkPublicHosts(ctx context.Context, hosts []string) (map[string]bool, error) {
	res, _, err := c.checkPublicHostsWithTelemetry(ctx, hosts)
	return res, err
}

func (c *responseValidator) lookupHostShared(
	ctx context.Context,
	lookupFn func(context.Context, string, string) ([]netip.Addr, error),
	host string,
	hostLimit time.Duration,
) ([]netip.Addr, error, bool) {
	if err := ctx.Err(); err != nil {
		return nil, err, errors.Is(err, context.DeadlineExceeded)
	}
	host = normalizeDNSHost(host)
	if host == "" {
		return nil, errUnavailable, false
	}
	if hostLimit <= 0 {
		hostLimit = c.perHostLookupLimit()
	}
	sf := c.dnsInflight
	if sf == nil {
		lookupStartedAt := c.currentTime()
		hostCtx, cancel := context.WithTimeout(ctx, hostLimit)
		ips, err := lookupFn(hostCtx, "ip", host)
		hostErr := hostCtx.Err()
		hostTimedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(hostErr, context.DeadlineExceeded)
		cancel()
		if err != nil || len(ips) == 0 {
			if c.dnsCache != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
				c.dnsCache.evict(host)
			}
			return nil, err, hostTimedOut
		}
		if !allPublicIPs(ips) {
			if c.dnsCache != nil {
				c.dnsCache.evict(host)
			}
			return append([]netip.Addr(nil), ips...), nil, hostTimedOut
		}
		if hostErr != nil {
			// Per-host timeout/cancel expired while lookupFn returned stale public IPs;
			// fail closed and never cache.
			return nil, hostErr, hostTimedOut
		}
		if c.dnsCache != nil && ctx.Err() == nil {
			c.dnsCache.put(host, ips, lookupStartedAt)
		}
		return append([]netip.Addr(nil), ips...), nil, false
	}

	sf.mu.Lock()
	if err := ctx.Err(); err != nil {
		sf.mu.Unlock()
		return nil, err, errors.Is(err, context.DeadlineExceeded)
	}
	lookupStartedAt := c.currentTimeLocked()
	if c.dnsCache != nil {
		if cachedIPs, ok := c.dnsCache.get(host, lookupStartedAt); ok {
			if allPublicIPs(cachedIPs) {
				sf.mu.Unlock()
				return cachedIPs, nil, false
			}
			c.dnsCache.evict(host)
		}
	}
	if sf.flights == nil {
		sf.flights = make(map[string]*dnsFlight)
	}
	f, existing := sf.flights[host]
	if existing {
		f.waiters++
		sf.mu.Unlock()
	} else {
		flightBudget := max(hostLimit, c.perHostLookupLimit())
		flightCtx, flightCancel := context.WithTimeout(context.Background(), flightBudget)
		f = &dnsFlight{
			done:    make(chan struct{}),
			cancel:  flightCancel,
			waiters: 1,
		}
		sf.flights[host] = f
		sf.mu.Unlock()

		go func() {
			defer flightCancel()
			var (
				ips       []netip.Addr
				err       error
				completed bool
			)
			defer func() {
				sf.mu.Lock()
				stillActive := sf.flights[host] == f
				if stillActive {
					delete(sf.flights, host)
				}
				flightErr := flightCtx.Err()
				timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(flightErr, context.DeadlineExceeded)
				if !completed {
					err = errUnavailable
					if stillActive && c.dnsCache != nil {
						c.dnsCache.evict(host)
					}
				} else if err != nil || len(ips) == 0 {
					if stillActive && c.dnsCache != nil && !errors.Is(err, context.Canceled) {
						c.dnsCache.evict(host)
					}
				} else if !allPublicIPs(ips) {
					// Fail-closed: never cache non-public/mixed IPs; evict any prior cached entry
					// only if this flight is still authoritative (never let a superseded flight
					// clobber a newer flight's valid cache, matching fetch.Client & ytengine/gate).
					if stillActive && c.dnsCache != nil {
						c.dnsCache.evict(host)
					}
				} else if flightErr != nil {
					// Flight timed out or was canceled while lookupFn returned stale public IPs;
					// never write stale results into the cache.
					ips = nil
					err = flightErr
					timedOut = timedOut || errors.Is(flightErr, context.DeadlineExceeded)
				} else if stillActive && c.dnsCache != nil {
					c.dnsCache.put(host, ips, lookupStartedAt)
				}
				f.ips = append([]netip.Addr(nil), ips...)
				f.err = err
				f.timedOut = timedOut
				close(f.done)
				sf.mu.Unlock()
			}()
			ips, err = lookupFn(flightCtx, "ip", host)
			completed = true
		}()
	}

	// Enforce this caller's per-host deadline independently so a tighter backup-mirror
	// caller drops cleanly on timeout without aborting a concurrent primary caller, while
	// still canceling the flight immediately if no waiters remain.
	waitTimer := time.NewTimer(hostLimit)
	defer waitTimer.Stop()

	select {
	case <-f.done:
		return append([]netip.Addr(nil), f.ips...), f.err, f.timedOut
	case <-waitTimer.C:
		sf.mu.Lock()
		f.waiters--
		if f.waiters <= 0 && sf.flights[host] == f {
			delete(sf.flights, host)
			f.cancel()
		}
		sf.mu.Unlock()
		return nil, context.DeadlineExceeded, true
	case <-ctx.Done():
		sf.mu.Lock()
		f.waiters--
		if f.waiters <= 0 && sf.flights[host] == f {
			delete(sf.flights, host)
			f.cancel()
		}
		sf.mu.Unlock()
		return nil, ctx.Err(), errors.Is(ctx.Err(), context.DeadlineExceeded)
	}
}

func (c *responseValidator) checkPublicHostsWithTelemetry(ctx context.Context, hosts []string) (map[string]bool, dnsCheckTelemetry, error) {
	return c.checkPublicHostsWithLimitAndTelemetry(ctx, hosts, c.perHostLookupLimit())
}

func (c *responseValidator) checkPublicHostsWithLimitAndTelemetry(ctx context.Context, hosts []string, hostLimit time.Duration) (map[string]bool, dnsCheckTelemetry, error) {
	return c.checkPublicHostsWithHostLimitsAndTelemetry(ctx, hosts, nil, hostLimit)
}

func (c *responseValidator) checkPublicHostsWithHostLimitsAndTelemetry(ctx context.Context, hosts []string, hostLimits map[string]time.Duration, defaultHostLimit time.Duration) (map[string]bool, dnsCheckTelemetry, error) {
	var meta dnsCheckTelemetry
	if err := ctx.Err(); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			meta.timedOut = true
		}
		return nil, meta, err
	}
	unique := make([]string, 0, len(hosts))
	seen := make(map[string]bool, len(hosts))
	for _, raw := range hosts {
		key := normalizeDNSHost(raw)
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		unique = append(unique, key)
	}
	result := make(map[string]bool, len(unique))
	if len(unique) == 0 {
		return result, meta, nil
	}

	now := c.currentTime()
	var misses []string
	for _, host := range unique {
		if c.dnsCache != nil {
			if cachedIPs, ok := c.dnsCache.get(host, now); ok {
				if allPublicIPs(cachedIPs) {
					result[host] = true
					meta.cacheHits++
					continue
				}
				c.dnsCache.evict(host)
			}
		}
		misses = append(misses, host)
	}
	if len(misses) == 0 {
		if err := ctx.Err(); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				meta.timedOut = true
			}
			return nil, meta, err
		}
		return result, meta, nil
	}
	meta.cacheMisses = uint64(len(misses))

	lookupFn := c.getLookup()

	lookupStart := time.Now()
	sem := make(chan struct{}, maxValidatorDNSConcurrency)
	var wg sync.WaitGroup
	var mu sync.Mutex
	timedOutHosts := make(map[string]bool)

	for _, host := range misses {
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			wg.Wait()
			meta.lookupDur = time.Since(lookupStart)
			if errors.Is(ctx.Err(), context.DeadlineExceeded) || len(timedOutHosts) > 0 {
				meta.timedOut = true
				meta.timedOutHosts = timedOutHosts
			}
			return nil, meta, ctx.Err()
		}
		wg.Add(1)
		go func(h string) {
			defer wg.Done()
			defer func() { <-sem }()

			limit := defaultHostLimit
			if custom := hostLimits[h]; custom > 0 {
				limit = custom
			}
			ips, err, hostTimedOut := c.lookupHostShared(ctx, lookupFn, h, limit)

			if ctx.Err() != nil {
				if hostTimedOut || errors.Is(ctx.Err(), context.DeadlineExceeded) {
					mu.Lock()
					timedOutHosts[h] = true
					mu.Unlock()
				}
				return
			}
			if err != nil || len(ips) == 0 {
				mu.Lock()
				result[h] = false
				if hostTimedOut {
					timedOutHosts[h] = true
				}
				mu.Unlock()
				return
			}
			if !allPublicIPs(ips) {
				mu.Lock()
				result[h] = false
				mu.Unlock()
				return
			}
			mu.Lock()
			result[h] = true
			mu.Unlock()
		}(host)
	}
	wg.Wait()
	meta.lookupDur = time.Since(lookupStart)
	if len(timedOutHosts) > 0 {
		meta.timedOut = true
		meta.timedOutHosts = timedOutHosts
	}
	if err := ctx.Err(); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			meta.timedOut = true
		}
		return nil, meta, err
	}
	return result, meta, nil
}

func (c *responseValidator) validateCandidates(ctx context.Context, candidates []Candidate, now int64, dnsOK map[string]bool) ([]unified.Object, error) {
	rows, _, _, err := c.validateCandidatesWithTelemetry(ctx, candidates, now, dnsOK)
	return rows, err
}

func (c *responseValidator) validateCandidatesWithTelemetry(ctx context.Context, candidates []Candidate, now int64, dnsOK map[string]bool) ([]unified.Object, fallbackReason, dnsCheckTelemetry, error) {
	prep, err := prepareCandidates(candidates, now)
	if err != nil {
		return nil, fallbackReasonValidationFailed, dnsCheckTelemetry{}, err
	}
	var toCheck []string
	for _, cand := range prep {
		if dnsOK == nil {
			toCheck = append(toCheck, cand.route)
		} else if _, checked := dnsOK[cand.route]; !checked {
			toCheck = append(toCheck, cand.route)
		}
	}
	var dnsMeta dnsCheckTelemetry
	if len(toCheck) > 0 {
		checked, meta, err := c.checkPublicHostsWithTelemetry(ctx, toCheck)
		dnsMeta = meta
		if err != nil {
			reason := fallbackReasonValidationFailed
			if dnsMeta.timedOut || errors.Is(err, context.DeadlineExceeded) {
				reason = fallbackReasonDNSTimeout
			}
			return nil, reason, dnsMeta, err
		}
		if dnsOK == nil {
			dnsOK = checked
		} else {
			for k, v := range checked {
				dnsOK[k] = v
			}
		}
	}
	rows := make([]unified.Object, 0, len(prep))
	for _, cand := range prep {
		if !dnsOK[cand.route] {
			reason := fallbackReasonValidationFailed
			if dnsMeta.timedOutHosts[cand.route] {
				reason = fallbackReasonDNSTimeout
			}
			return nil, reason, dnsMeta, errUnavailable
		}
		row := unified.Object{
			"url":           cand.url,
			"metadata":      cand.metadata,
			"source_key":    cand.route,
			"object_key":    cand.object,
			"prefix_sha256": cand.prefix,
			"obtained_at":   cand.obtainedAt,
		}
		if cand.expiresAt > 0 {
			row["expires_at"] = time.Unix(cand.expiresAt, 0).UTC().Format(time.RFC3339)
		}
		rows = append(rows, row)
	}
	if err := ctx.Err(); err != nil {
		reason := fallbackReasonValidationFailed
		if errors.Is(err, context.DeadlineExceeded) {
			reason = fallbackReasonDNSTimeout
		}
		return nil, reason, dnsMeta, err
	}
	return rows, fallbackReasonNone, dnsMeta, nil
}

func (c *Client) request(ctx context.Context, body []byte, headers http.Header, timeout time.Duration) ([]byte, int, error) {
	if c.local == nil {
		r, err := c.executor.Do(ctx, fetch.Request{
			URL: c.endpoint, Method: http.MethodPost, Header: headers, Body: body,
			Policy: fetch.Policy{Purpose: "douyin-shanghai-original",
				AllowedURL: func(raw string) bool { return raw == c.endpoint },
				Timeout:    timeout, MaxBytes: maxResponseBytes, MaxHeaderBytes: 8192},
		})
		if err != nil {
			return nil, 0, errUnavailable
		}
		if len(r.Body) > maxResponseBytes {
			return nil, r.StatusCode, errUnavailable
		}
		return r.Body, r.StatusCode, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, 0, errUnavailable
	}
	req.Header = headers
	resp, err := c.local.Do(req)
	if err != nil {
		return nil, 0, errUnavailable
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil || len(out) > maxResponseBytes {
		return nil, resp.StatusCode, errUnavailable
	}
	return out, resp.StatusCode, nil
}

func validProbeMetadata(m unified.Object) bool {
	// Accept exactly the eight measured facts. Prevent response-supplied
	// private identity or default/availability fields reaching the formatter.
	if len(m) != 8 || m["metadata_source"] != "mp4" || m["has_audio"] != true {
		return false
	}
	switch m["codec"] {
	case "h264", "hevc", "av1":
	default:
		return false
	}
	number := func(key string) float64 {
		n, ok := m[key].(json.Number)
		if !ok {
			return 0
		}
		v, err := n.Float64()
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
			return 0
		}
		return v
	}
	w, h, size, rate, duration := number("width"), number("height"), number("size"), number("bit_rate"), number("duration")
	return min(w, h) >= 2160 && max(w, h) >= 3840 && max(w, h) <= 16384 && w == math.Trunc(w) && h == math.Trunc(h) &&
		size > 0 && size <= 1<<32 && size == math.Trunc(size) && rate > 0 && rate == math.Trunc(rate) && duration >= 0.01 && duration <= 86400 &&
		rate*duration <= 8*size+rate*0.0005+duration // MP4 duration and bitrate are rounded.
}
