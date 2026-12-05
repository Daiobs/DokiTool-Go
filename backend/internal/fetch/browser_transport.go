package fetch

import (
	"container/list"
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	browserhttp "github.com/bogdanfinn/fhttp"
	browserh2 "github.com/bogdanfinn/fhttp/http2"
	tlsclient "github.com/bogdanfinn/tls-client"
	"github.com/bogdanfinn/tls-client/profiles"
)

// BrowserProfile identifies a versioned, self-consistent TLS + HTTP/2 + header
// browser identity built exclusively on the permissively licensed tls-client
// profiles already vendored in backend/go.mod.
type BrowserProfile string

const (
	ProfileStandard  BrowserProfile = "standard"
	ProfileChrome131 BrowserProfile = "chrome131"
	ProfileChrome146 BrowserProfile = "chrome146"
	ProfileChrome150 BrowserProfile = "chrome150"
)

const (
	maxBrowserPooledClients      = 32
	maxBrowserProxyPooledClients = 16
	browserPooledIdleTimeout     = 90 * time.Second
	chromeAcceptEncoding         = "gzip, deflate, br"
)

// HeaderPresentation selects browser navigation vs XHR/Fetch Sec-Fetch headers.
type HeaderPresentation uint8

const (
	HeaderModeDocument HeaderPresentation = iota
	HeaderModeFetchAPI
)

// BrowserIdentitySpec bundles TLS/HTTP2 client hello settings with matching
// User-Agent, Client Hints, Accept-Encoding, and header wire order so layers
// never contradict one another.
type BrowserIdentitySpec struct {
	Profile         BrowserProfile
	UserAgent       string
	SecChUA         string
	SecChUAMobile   string
	SecChUAPlatform string
	AcceptEncoding  string
	DocHeaderOrder  []string
	APIHeaderOrder  []string
	baseTLSProfile  profiles.ClientProfile
}

var (
	chromeDocHeaderOrder = []string{
		"sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "upgrade-insecure-requests",
		"user-agent", "accept", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-user",
		"sec-fetch-dest", "accept-encoding", "accept-language",
	}
	chromeAPIHeaderOrder = []string{
		"content-type", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform",
		"user-agent", "accept", "x-pinterest-pws-handler", "x-requested-with",
		"referer", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest",
		"accept-encoding", "accept-language",
	}
	browserIdentityRegistry = map[BrowserProfile]BrowserIdentitySpec{
		ProfileChrome131: {
			Profile:         ProfileChrome131,
			UserAgent:       "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
			SecChUA:         `"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"`,
			SecChUAMobile:   "?0",
			SecChUAPlatform: `"Windows"`,
			AcceptEncoding:  chromeAcceptEncoding,
			DocHeaderOrder:  chromeDocHeaderOrder,
			APIHeaderOrder:  chromeAPIHeaderOrder,
			baseTLSProfile:  profiles.Chrome_131,
		},
		ProfileChrome146: {
			Profile:         ProfileChrome146,
			UserAgent:       "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
			SecChUA:         `"Chromium";v="146", "Google Chrome";v="146", "Not-A.Brand";v="24"`,
			SecChUAMobile:   "?0",
			SecChUAPlatform: `"Windows"`,
			AcceptEncoding:  chromeAcceptEncoding,
			DocHeaderOrder:  chromeDocHeaderOrder,
			APIHeaderOrder:  chromeAPIHeaderOrder,
			baseTLSProfile:  profiles.Chrome_146,
		},
		ProfileChrome150: {
			Profile:         ProfileChrome150,
			UserAgent:       "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
			SecChUA:         `"Chromium";v="150", "Google Chrome";v="150", "Not:A-Brand";v="99"`,
			SecChUAMobile:   "?0",
			SecChUAPlatform: `"Windows"`,
			AcceptEncoding:  chromeAcceptEncoding,
			DocHeaderOrder:  chromeDocHeaderOrder,
			APIHeaderOrder:  chromeAPIHeaderOrder,
			baseTLSProfile:  profiles.Chrome_150,
		},
	}
)

// SupportedBrowserProfiles returns all valid profile names in canonical order.
func SupportedBrowserProfiles() []BrowserProfile {
	return []BrowserProfile{ProfileStandard, ProfileChrome131, ProfileChrome146, ProfileChrome150}
}

// ParseBrowserProfile validates an exact lowercase transport profile name.
func ParseBrowserProfile(raw string) (BrowserProfile, error) {
	p := BrowserProfile(raw)
	switch p {
	case ProfileStandard, ProfileChrome131, ProfileChrome146, ProfileChrome150:
		return p, nil
	default:
		return "", fmt.Errorf("browser transport profile must be one of standard, chrome131, chrome146, chrome150")
	}
}

// IsBrowserProfile reports whether p selects a browser TLS+H2 emulation profile.
func IsBrowserProfile(p BrowserProfile) bool {
	_, ok := browserIdentityRegistry[p]
	return ok
}

// LookupBrowserIdentity returns the immutable identity bundle for p.
func LookupBrowserIdentity(p BrowserProfile) (BrowserIdentitySpec, bool) {
	spec, ok := browserIdentityRegistry[p]
	if !ok {
		return BrowserIdentitySpec{}, false
	}
	spec.DocHeaderOrder = append([]string(nil), spec.DocHeaderOrder...)
	spec.APIHeaderOrder = append([]string(nil), spec.APIHeaderOrder...)
	return spec, true
}

// PurposeTransportRule declares an explicit, fail-closed browser-identity
// transport enrollment for a single outbound request Purpose. Any purpose not
// enrolled (including media probes, StrictMediaHeaders, and PartialMediaOnly)
// stays on the standard Go net/http transport.
type PurposeTransportRule struct {
	Purpose             string
	Profile             BrowserProfile
	AllowedHosts        func(string) bool
	AllowedMethods      map[string]bool // nil defaults to GET only
	AllowedHeaders      map[string]bool // lowercase allowlist; Cookie/Authorization/Range/Header-Order are always forbidden
	HeaderMode          HeaderPresentation
	DefaultSecFetchSite string // used for HeaderModeFetchAPI when caller omits Sec-Fetch-Site
	AllowHTTPFallback   bool   // allows cleartext http:// hops to fall back to standard pooled transport
	AllowProxy          bool
	MaxTimeout          time.Duration
}

// BrowserPoolStats exposes low-cardinality reuse metrics for pooled browser clients.
type BrowserPoolStats struct {
	Hits      uint64
	Misses    uint64
	Evictions uint64
	Entries   int
}

type browserPoolKey struct {
	profile        BrowserProfile
	maxHeaderBytes int64
	host           string
	port           string
	ip             string
}

type browserProxyPoolKey struct {
	profile        BrowserProfile
	maxHeaderBytes int64
	proxyDigest    [32]byte
	host           string
	port           string
}

type pooledBrowserProxyEntry struct {
	key browserProxyPoolKey
	pooledBrowserEntry
}

type pooledBrowserEntry struct {
	key    browserPoolKey
	client tlsclient.HttpClient

	mu           sync.Mutex
	aborted      bool
	nextID       uint64
	activeBodies int
	waiters      map[uint64]time.Time
	conns        map[*trackedPoolConn]struct{}
}

type trackedPoolConn struct {
	net.Conn
	entry     *pooledBrowserEntry
	closeOnce sync.Once
}

func (c *trackedPoolConn) Close() error {
	var err error
	c.closeOnce.Do(func() {
		c.entry.untrackConn(c)
		err = c.Conn.Close()
	})
	return err
}

func (e *pooledBrowserEntry) registerWaiter(dialTimeout time.Duration) (uint64, bool) {
	if dialTimeout <= 0 || dialTimeout > defaultSingleIPDialTimeout {
		dialTimeout = defaultSingleIPDialTimeout
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.aborted {
		return 0, false
	}
	if e.waiters == nil {
		e.waiters = make(map[uint64]time.Time)
	}
	e.nextID++
	id := e.nextID
	e.waiters[id] = time.Now().Add(dialTimeout)
	return id, true
}

func (e *pooledBrowserEntry) completeWaiter(id uint64, hasBody bool) {
	e.mu.Lock()
	delete(e.waiters, id)
	if hasBody {
		e.activeBodies++
	}
	e.mu.Unlock()
}

func (e *pooledBrowserEntry) releaseBody() {
	e.mu.Lock()
	if e.activeBodies > 0 {
		e.activeBodies--
	}
	e.mu.Unlock()
}

func (e *pooledBrowserEntry) cancelWaiter(id uint64) bool {
	e.mu.Lock()
	delete(e.waiters, id)
	if len(e.waiters) > 0 || e.activeBodies > 0 || e.aborted {
		e.mu.Unlock()
		return false
	}
	e.aborted = true
	conns := make([]*trackedPoolConn, 0, len(e.conns))
	for conn := range e.conns {
		conns = append(conns, conn)
	}
	e.conns = nil
	e.mu.Unlock()
	for _, conn := range conns {
		_ = conn.Close()
	}
	return true
}

func (e *pooledBrowserEntry) dialTimeoutBudget(dialCtx context.Context) time.Duration {
	if v, ok := dialCtx.Value(dialTimeoutKey{}).(time.Duration); ok && v >= 0 {
		return v
	}
	now := time.Now()
	e.mu.Lock()
	hasWaiter := len(e.waiters) > 0
	var maxRem time.Duration
	for _, dl := range e.waiters {
		if rem := dl.Sub(now); rem > maxRem {
			maxRem = rem
		}
	}
	e.mu.Unlock()
	if !hasWaiter {
		return defaultSingleIPDialTimeout
	}
	if maxRem < minMultiIPDialTimeout {
		return minMultiIPDialTimeout
	}
	if maxRem > defaultSingleIPDialTimeout {
		return defaultSingleIPDialTimeout
	}
	return maxRem
}

func (e *pooledBrowserEntry) trackConn(raw net.Conn) (net.Conn, error) {
	tc := &trackedPoolConn{Conn: raw, entry: e}
	e.mu.Lock()
	if e.aborted {
		e.mu.Unlock()
		_ = raw.Close()
		return nil, context.Canceled
	}
	if e.conns == nil {
		e.conns = make(map[*trackedPoolConn]struct{})
	}
	e.conns[tc] = struct{}{}
	e.mu.Unlock()
	return tc, nil
}

func (e *pooledBrowserEntry) untrackConn(tc *trackedPoolConn) {
	e.mu.Lock()
	delete(e.conns, tc)
	e.mu.Unlock()
}

func cloneStringBoolMap(in map[string]bool) map[string]bool {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]bool, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func clonePurposeRule(r PurposeTransportRule) PurposeTransportRule {
	r.AllowedMethods = cloneStringBoolMap(r.AllowedMethods)
	r.AllowedHeaders = cloneStringBoolMap(r.AllowedHeaders)
	return r
}

var (
	anonymousDocAllowedHeaders = map[string]bool{
		"user-agent":      true,
		"accept":          true,
		"accept-language": true,
		"accept-encoding": true,
	}
	pinterestAPIAllowedHeaders = map[string]bool{
		"user-agent":              true,
		"accept":                  true,
		"accept-language":         true,
		"accept-encoding":         true,
		"referer":                 true,
		"x-pinterest-pws-handler": true,
		"x-requested-with":        true,
	}
	xSyndicationAllowedHeaders = map[string]bool{
		"user-agent":      true,
		"accept":          true,
		"accept-language": true,
		"accept-encoding": true,
	}
	tiktokShortlinkHosts = AllowHosts("vm.tiktok.com", "vt.tiktok.com", "www.tiktok.com", "m.tiktok.com", "tiktok.com")
	pinterestAPIHosts    = AllowHosts("www.pinterest.com")
	xSyndicationHosts    = AllowHosts("cdn.syndication.twimg.com")
)

// XiaohongshuPageRule enrolls HTTPS xiaohongshu-page fetches in profile while
// preserving cleartext http:// shortlink fallback to standard pooled transport.
func XiaohongshuPageRule(profile BrowserProfile) PurposeTransportRule {
	return PurposeTransportRule{
		Purpose:           "xiaohongshu-page",
		Profile:           profile,
		AllowedHosts:      xhsPageHosts,
		AllowedHeaders:    cloneStringBoolMap(anonymousDocAllowedHeaders),
		HeaderMode:        HeaderModeDocument,
		AllowHTTPFallback: true,
		AllowProxy:        false,
		MaxTimeout:        10 * time.Second,
	}
}

// TikTokPageRule enrolls HTTPS tiktok-page hydration fetches in profile.
func TikTokPageRule(profile BrowserProfile) PurposeTransportRule {
	return PurposeTransportRule{
		Purpose:        "tiktok-page",
		Profile:        profile,
		AllowedHosts:   tiktokPageHosts,
		AllowedHeaders: cloneStringBoolMap(anonymousDocAllowedHeaders),
		HeaderMode:     HeaderModeDocument,
		AllowProxy:     true,
		MaxTimeout:     15 * time.Second,
	}
}

// TikTokShortlinkRule enrolls HTTPS tiktok-shortlink expansion hops in profile.
func TikTokShortlinkRule(profile BrowserProfile) PurposeTransportRule {
	return PurposeTransportRule{
		Purpose:        "tiktok-shortlink",
		Profile:        profile,
		AllowedHosts:   tiktokShortlinkHosts,
		AllowedHeaders: cloneStringBoolMap(anonymousDocAllowedHeaders),
		HeaderMode:     HeaderModeDocument,
		AllowProxy:     true,
		MaxTimeout:     10 * time.Second,
	}
}

// PinterestResourceRule enrolls HTTPS pinterest-pin-resource anonymous XHR calls in profile.
func PinterestResourceRule(profile BrowserProfile) PurposeTransportRule {
	return PurposeTransportRule{
		Purpose:             "pinterest-pin-resource",
		Profile:             profile,
		AllowedHosts:        pinterestAPIHosts,
		AllowedHeaders:      cloneStringBoolMap(pinterestAPIAllowedHeaders),
		HeaderMode:          HeaderModeFetchAPI,
		DefaultSecFetchSite: "same-origin",
		AllowProxy:          false,
		MaxTimeout:          15 * time.Second,
	}
}

// XSyndicationRule enrolls HTTPS x_syndication_tweet anonymous JSON calls in profile.
func XSyndicationRule(profile BrowserProfile) PurposeTransportRule {
	return PurposeTransportRule{
		Purpose:             "x_syndication_tweet",
		Profile:             profile,
		AllowedHosts:        xSyndicationHosts,
		AllowedHeaders:      cloneStringBoolMap(xSyndicationAllowedHeaders),
		HeaderMode:          HeaderModeFetchAPI,
		DefaultSecFetchSite: "cross-site",
		AllowProxy:          false,
		MaxTimeout:          15 * time.Second,
	}
}

// SharedDefaultBrowserRules returns the verified safe set of non-intrusive
// anonymous purposes eligible for opt-in shared browser profile transport.
// Platforms with protocol-sensitive standard behavior (e.g. instagram_embed_captioned,
// media probes, tiktok-play-302) are deliberately excluded.
func SharedDefaultBrowserRules(profile BrowserProfile) []PurposeTransportRule {
	if !IsBrowserProfile(profile) {
		return nil
	}
	return []PurposeTransportRule{
		PinterestResourceRule(profile),
		XSyndicationRule(profile),
	}
}

// WithPurposeRules installs declarative per-purpose browser transport rules on c.
// Non-enrolled purposes and rules with ProfileStandard stay on standard pooled transport.
func (c *Client) WithPurposeRules(rules ...PurposeTransportRule) *Client {
	if c == nil {
		return nil
	}
	table := make(map[string]PurposeTransportRule, len(rules))
	for _, r := range rules {
		if r.Purpose == "" || !IsBrowserProfile(r.Profile) {
			continue
		}
		table[r.Purpose] = clonePurposeRule(r)
	}
	if len(table) == 0 {
		c.transport = c.pooledRoundTrip
		c.proxyTransport = c.standardProxyRoundTrip
		return c
	}
	c.transport = c.purposeDispatch(table, c.pooledRoundTrip, c.pooledBrowserRoundTrip)
	c.proxyTransport = c.purposeProxyDispatch(table, c.standardProxyRoundTrip, c.browserProxyRoundTrip)
	return c
}

// BrowserPoolStats returns point-in-time reuse statistics for c's browser client pool.
func (c *Client) BrowserPoolStats() BrowserPoolStats {
	if c == nil {
		return BrowserPoolStats{}
	}
	c.browserPoolMu.Lock()
	entries := len(c.browserPool)
	c.browserPoolMu.Unlock()
	return BrowserPoolStats{
		Hits:      c.browserPoolHits.Load(),
		Misses:    c.browserPoolMisses.Load(),
		Evictions: c.browserPoolEvictions.Load(),
		Entries:   entries,
	}
}

func isForbiddenBrowserHeader(lowerKey string) bool {
	switch lowerKey {
	case "cookie", "authorization", "proxy-authorization", "range",
		"header-order:", "pheader-order:":
		return true
	default:
		return false
	}
}

func validatePurposeRuleRequest(req *http.Request, policy Policy, rule PurposeTransportRule, allowHTTP bool) bool {
	if req == nil || req.URL == nil || rule.AllowedHosts == nil || !rule.AllowedHosts(req.URL.String()) ||
		req.URL.Fragment != "" || policy.FollowRedirects || policy.StrictMediaHeaders || policy.PartialMediaOnly ||
		policy.Timeout <= 0 || (rule.MaxTimeout > 0 && policy.Timeout > rule.MaxTimeout) ||
		policy.MaxHeaderBytes <= 0 || policy.MaxHeaderBytes > maxPolicyHeaderBytes {
		return false
	}
	if req.URL.Scheme != "https" && !(allowHTTP && req.URL.Scheme == "http") {
		return false
	}
	if len(rule.AllowedMethods) == 0 {
		if req.Method != http.MethodGet || req.ContentLength != 0 {
			return false
		}
	} else if !rule.AllowedMethods[req.Method] {
		return false
	} else if req.Method == http.MethodGet && req.ContentLength != 0 {
		return false
	}
	for key := range req.Header {
		lk := strings.ToLower(key)
		if isForbiddenBrowserHeader(lk) {
			return false
		}
		if !rule.AllowedHeaders[lk] {
			return false
		}
	}
	return true
}

func (c *Client) purposeDispatch(
	table map[string]PurposeTransportRule,
	standard roundTrip,
	browser func(*http.Request, []netip.Addr, Policy, PurposeTransportRule) (*http.Response, error),
) roundTrip {
	return func(req *http.Request, ips []netip.Addr, policy Policy) (*http.Response, error) {
		rule, enrolled := table[policy.Purpose]
		if !enrolled {
			return standard(req, ips, policy)
		}
		if !validatePurposeRuleRequest(req, policy, rule, rule.AllowHTTPFallback) {
			return nil, ErrPolicy
		}
		if req.URL.Scheme == "http" && rule.AllowHTTPFallback {
			return standard(req, ips, policy)
		}
		return browser(req, ips, policy, rule)
	}
}

func (c *Client) purposeProxyDispatch(
	table map[string]PurposeTransportRule,
	standard proxyRoundTripFunc,
	browser func(*http.Request, *url.URL, Policy, PurposeTransportRule) (*http.Response, error),
) proxyRoundTripFunc {
	return func(req *http.Request, proxyURL *url.URL, policy Policy) (*http.Response, error) {
		rule, enrolled := table[policy.Purpose]
		if !enrolled || !rule.AllowProxy {
			return standard(req, proxyURL, policy)
		}
		if proxyURL == nil || !validatePurposeRuleRequest(req, policy, rule, false) || !isAllowedProxyTargetHost(req.URL.Hostname()) {
			return nil, ErrPolicy
		}
		return browser(req, proxyURL, policy, rule)
	}
}

// boundedClientProfile clones an upstream tls-client profile so HTTP/2
// SettingMaxHeaderListSize strictly honors policy.MaxHeaderBytes (<= 64 KiB)
// without ever mutating the shared library profile singleton.
func boundedClientProfile(base profiles.ClientProfile, headerLimit int64) profiles.ClientProfile {
	settings := make(map[browserh2.SettingID]uint32, len(base.GetSettings()))
	for key, value := range base.GetSettings() {
		settings[key] = value
	}
	settings[browserh2.SettingMaxHeaderListSize] = uint32(headerLimit)
	return profiles.NewClientProfile(
		base.GetClientHelloId(),
		settings,
		append([]browserh2.SettingID(nil), base.GetSettingsOrder()...),
		append([]string(nil), base.GetPseudoHeaderOrder()...),
		base.GetConnectionFlow(),
		append([]browserh2.Priority(nil), base.GetPriorities()...),
		base.GetHeaderPriority(),
		base.GetStreamID(),
		base.GetAllowHTTP(),
		nil, nil, 0, nil, false,
	)
}

func buildBrowserRequest(req *http.Request, spec BrowserIdentitySpec, rule PurposeTransportRule) (*browserhttp.Request, error) {
	var body io.Reader
	if req.Method != http.MethodGet && req.Method != http.MethodHead && req.Body != nil {
		body = req.Body
	}
	out, err := browserhttp.NewRequestWithContext(req.Context(), req.Method, req.URL.String(), body)
	if err != nil {
		return nil, ErrPolicy
	}
	if body != nil && req.ContentLength > 0 {
		out.ContentLength = req.ContentLength
	}
	out.Header = make(browserhttp.Header)
	for key, values := range req.Header {
		lk := strings.ToLower(key)
		// Conflict filtering: never allow caller UA, Client Hints, or Accept-Encoding
		// to contradict the active TLS + HTTP/2 browser identity bundle.
		if lk == "user-agent" || strings.HasPrefix(lk, "sec-ch-ua") || lk == "accept-encoding" {
			continue
		}
		out.Header[lk] = append([]string(nil), values...)
	}
	out.Header["user-agent"] = []string{spec.UserAgent}
	out.Header["sec-ch-ua"] = []string{spec.SecChUA}
	out.Header["sec-ch-ua-mobile"] = []string{spec.SecChUAMobile}
	out.Header["sec-ch-ua-platform"] = []string{spec.SecChUAPlatform}
	out.Header["accept-encoding"] = []string{spec.AcceptEncoding}
	if rule.HeaderMode == HeaderModeFetchAPI {
		if _, hasSite := out.Header["sec-fetch-site"]; !hasSite {
			site := rule.DefaultSecFetchSite
			if site == "" {
				site = "same-origin"
			}
			out.Header["sec-fetch-site"] = []string{site}
		}
		out.Header["sec-fetch-mode"] = []string{"cors"}
		out.Header["sec-fetch-dest"] = []string{"empty"}
		out.Header[browserhttp.HeaderOrderKey] = append([]string(nil), spec.APIHeaderOrder...)
	} else {
		out.Header["upgrade-insecure-requests"] = []string{"1"}
		out.Header["sec-fetch-site"] = []string{"none"}
		out.Header["sec-fetch-mode"] = []string{"navigate"}
		out.Header["sec-fetch-user"] = []string{"?1"}
		out.Header["sec-fetch-dest"] = []string{"document"}
		out.Header[browserhttp.HeaderOrderKey] = append([]string(nil), spec.DocHeaderOrder...)
	}
	return out, nil
}

func adaptBrowserResponse(req *http.Request, response *browserhttp.Response, cleanup func()) (*http.Response, error) {
	if response == nil || response.Body == nil {
		if cleanup != nil {
			cleanup()
		}
		return nil, errors.New("missing browser page response")
	}
	body := response.Body
	if cleanup != nil {
		body = &xhsResponseBody{ReadCloser: response.Body, cleanup: cleanup}
	}
	return &http.Response{
		StatusCode:    response.StatusCode,
		Status:        response.Status,
		Proto:         response.Proto,
		ProtoMajor:    response.ProtoMajor,
		ProtoMinor:    response.ProtoMinor,
		Header:        http.Header(response.Header),
		Trailer:       http.Header(response.Trailer),
		ContentLength: response.ContentLength,
		Request:       req,
		Body:          body,
	}, nil
}

func sanitizeBrowserError(req *http.Request, err error, proxyURL *url.URL) error {
	if ctxErr := req.Context().Err(); ctxErr != nil {
		return ctxErr
	}
	if proxyURL != nil {
		return sanitizeProxyError(err, proxyURL)
	}
	// Strip *url.Error so signed query strings cannot leak into diagnostics.
	var requestError *url.Error
	if errors.As(err, &requestError) {
		return requestError.Err
	}
	return err
}

func (c *Client) preferBrowserPooledIP(profile BrowserProfile, maxHeaderBytes int64, lowerHost, port string, ips []netip.Addr) []netip.Addr {
	ordered := orderIPv4First(ips)
	if len(ordered) <= 1 {
		return ordered
	}
	c.browserPoolMu.Lock()
	hitIdx := -1
	if c.browserPool != nil {
		for i, ip := range ordered {
			key := browserPoolKey{
				profile:        profile,
				maxHeaderBytes: maxHeaderBytes,
				host:           lowerHost,
				port:           port,
				ip:             ip.String(),
			}
			if elem, ok := c.browserPool[key]; ok {
				c.browserPoolLRU.MoveToFront(elem)
				hitIdx = i
				break
			}
		}
	}
	c.browserPoolMu.Unlock()
	if hitIdx <= 0 {
		return ordered
	}
	promoted := make([]netip.Addr, 0, len(ordered))
	promoted = append(promoted, ordered[hitIdx])
	promoted = append(promoted, ordered[:hitIdx]...)
	promoted = append(promoted, ordered[hitIdx+1:]...)
	return promoted
}

func (c *Client) evictBrowserEntry(target *pooledBrowserEntry, closeIdle bool) {
	if c == nil || target == nil {
		return
	}
	c.browserPoolMu.Lock()
	var evicted tlsclient.HttpClient
	if elem, ok := c.browserPool[target.key]; ok && elem.Value.(*pooledBrowserEntry) == target {
		c.browserPoolLRU.Remove(elem)
		delete(c.browserPool, target.key)
		evicted = target.client
	}
	c.browserPoolMu.Unlock()
	if closeIdle && evicted != nil {
		go evicted.CloseIdleConnections()
	}
}

func (c *Client) pooledBrowserEntry(spec BrowserIdentitySpec, maxHeaderBytes int64, lowerHost, port string, verifiedIP netip.Addr) (*pooledBrowserEntry, error) {
	key := browserPoolKey{
		profile:        spec.Profile,
		maxHeaderBytes: maxHeaderBytes,
		host:           lowerHost,
		port:           port,
		ip:             verifiedIP.String(),
	}
	c.browserPoolMu.Lock()
	if c.browserPool == nil {
		c.browserPool = make(map[browserPoolKey]*list.Element)
		c.browserPoolLRU = list.New()
	}
	if elem, ok := c.browserPool[key]; ok {
		entry := elem.Value.(*pooledBrowserEntry)
		c.browserPoolLRU.MoveToFront(elem)
		c.browserPoolMu.Unlock()
		c.browserPoolHits.Add(1)
		return entry, nil
	}
	c.browserPoolMu.Unlock()

	entry, err := c.newPooledBrowserEntry(key, spec, maxHeaderBytes, lowerHost, port, verifiedIP)
	if err != nil {
		return nil, err
	}

	var evicted []tlsclient.HttpClient
	c.browserPoolMu.Lock()
	if elem, ok := c.browserPool[key]; ok {
		existing := elem.Value.(*pooledBrowserEntry)
		c.browserPoolLRU.MoveToFront(elem)
		c.browserPoolMu.Unlock()
		go entry.client.Close()
		c.browserPoolHits.Add(1)
		return existing, nil
	}
	limit := c.maxBrowserPoolEntries
	if limit <= 0 {
		limit = maxBrowserPooledClients
	}
	for c.browserPoolLRU.Len() >= limit {
		oldest := c.browserPoolLRU.Back()
		if oldest == nil {
			break
		}
		c.browserPoolLRU.Remove(oldest)
		oldEntry := oldest.Value.(*pooledBrowserEntry)
		delete(c.browserPool, oldEntry.key)
		evicted = append(evicted, oldEntry.client)
	}
	elem := c.browserPoolLRU.PushFront(entry)
	c.browserPool[key] = elem
	c.browserPoolMu.Unlock()

	c.browserPoolMisses.Add(1)
	if len(evicted) > 0 {
		c.browserPoolEvictions.Add(uint64(len(evicted)))
		// Close idle connections asynchronously so an evicted client stalled in
		// handshake cannot block an unrelated request holding rt.cachedTransportsLck.
		go func(clients []tlsclient.HttpClient) {
			for _, old := range clients {
				old.CloseIdleConnections()
			}
		}(evicted)
	}
	return entry, nil
}

func (c *Client) newPooledBrowserEntry(key browserPoolKey, spec BrowserIdentitySpec, maxHeaderBytes int64, lowerHost, port string, verifiedIP netip.Addr) (*pooledBrowserEntry, error) {
	entry := &pooledBrowserEntry{key: key}
	pinnedAddr := net.JoinHostPort(verifiedIP.String(), port)
	dial := c.dialer()
	dialPinned := func(dialCtx context.Context, network, address string) (net.Conn, error) {
		if !PublicIP(verifiedIP) || (network != "tcp" && network != "tcp4" && network != "tcp6") {
			return nil, ErrPolicy
		}
		dialHost, dialPort, err := net.SplitHostPort(address)
		if err != nil || !strings.EqualFold(dialHost, lowerHost) || dialPort != port {
			return nil, ErrPolicy
		}
		timeout := entry.dialTimeoutBudget(dialCtx)
		boundCtx, cancel := context.WithTimeout(dialCtx, timeout)
		defer cancel()
		conn, err := dial(boundCtx, "tcp", pinnedAddr)
		if err != nil {
			return nil, &pinnedDialError{err: err}
		}
		return entry.trackConn(conn)
	}
	idleTimeout := browserPooledIdleTimeout
	cl, err := tlsclient.NewHttpClient(
		tlsclient.NewNoopLogger(),
		tlsclient.WithClientProfile(boundedClientProfile(spec.baseTLSProfile, maxHeaderBytes)),
		tlsclient.WithRandomTLSExtensionOrder(),
		tlsclient.WithNotFollowRedirects(),
		tlsclient.WithDisableHttp3(),
		tlsclient.WithDialContext(dialPinned),
		tlsclient.WithTimeoutMilliseconds(0),
		tlsclient.WithTransportOptions(&tlsclient.TransportOptions{
			RootCAs:                c.tlsRootCAs,
			DisableCompression:     true,
			DisableKeepAlives:      false,
			IdleConnTimeout:        &idleTimeout,
			MaxIdleConns:           4,
			MaxIdleConnsPerHost:    4,
			MaxResponseHeaderBytes: maxHeaderBytes,
			ResponseHeaderTimeout:  20 * time.Second,
		}),
	)
	if err != nil {
		return nil, err
	}
	entry.client = cl
	return entry, nil
}

type browserDoResult struct {
	resp *browserhttp.Response
	err  error
}

func (c *Client) pooledBrowserRoundTrip(req *http.Request, ips []netip.Addr, policy Policy, rule PurposeTransportRule) (*http.Response, error) {
	spec, ok := LookupBrowserIdentity(rule.Profile)
	if !ok || !validatePurposeRuleRequest(req, policy, rule, false) || len(ips) == 0 {
		return nil, ErrPolicy
	}
	for _, ip := range ips {
		if !PublicIP(ip) {
			return nil, ErrPolicy
		}
	}
	if _, hasDeadline := req.Context().Deadline(); !hasDeadline {
		if err := req.Context().Err(); err != nil {
			return nil, err
		}
		return nil, ErrPolicy
	}
	lowerHost := strings.ToLower(req.URL.Hostname())
	port := req.URL.Port()
	if port == "" {
		port = "443"
	}
	if lowerHost == "" || port != "443" {
		return nil, ErrPolicy
	}
	// Normalize URL authority and Host to lowercase so tls-client's internal
	// cachedTransports key cannot split on mixed-case hostnames.
	if lowerAuthority := strings.ToLower(req.URL.Host); req.URL.Host != lowerAuthority || req.Host != strings.ToLower(req.Host) {
		cloned := req.Clone(req.Context())
		cloned.URL.Host = lowerAuthority
		cloned.Host = strings.ToLower(req.Host)
		req = cloned
	}
	orderedIPs := c.preferBrowserPooledIP(spec.Profile, policy.MaxHeaderBytes, lowerHost, port, ips)
	var lastErr error
	for i, ip := range orderedIPs {
		if err := req.Context().Err(); err != nil {
			return nil, err
		}
		dialTimeout := perIPDialTimeout(req.Context(), len(orderedIPs)-i)
		attemptCtx := context.WithValue(req.Context(), dialTimeoutKey{}, dialTimeout)
		attemptReq := req.WithContext(attemptCtx)
		if i > 0 && req.GetBody != nil {
			bodyCopy, err := req.GetBody()
			if err != nil {
				return nil, err
			}
			attemptReq = req.Clone(attemptCtx)
			attemptReq.Body = bodyCopy
		}
		browserReq, err := buildBrowserRequest(attemptReq, spec, rule)
		if err != nil {
			return nil, err
		}
		entry, err := c.pooledBrowserEntry(spec, policy.MaxHeaderBytes, lowerHost, port, ip)
		if err != nil {
			return nil, err
		}
		waiterID, registered := entry.registerWaiter(dialTimeout)
		if !registered {
			c.evictBrowserEntry(entry, true)
			entry, err = c.pooledBrowserEntry(spec, policy.MaxHeaderBytes, lowerHost, port, ip)
			if err != nil {
				return nil, err
			}
			waiterID, registered = entry.registerWaiter(dialTimeout)
			if !registered {
				return nil, context.Canceled
			}
		}

		resCh := make(chan browserDoResult, 1)
		go func(cl tlsclient.HttpClient, br *browserhttp.Request) {
			resp, doErr := cl.Do(br)
			resCh <- browserDoResult{resp: resp, err: doErr}
		}(entry.client, browserReq)

		var resp *browserhttp.Response
		var releaseBody func()
		select {
		case res := <-resCh:
			resp, err = res.resp, res.err
			hasBody := err == nil && resp != nil && resp.Body != nil
			entry.completeWaiter(waiterID, hasBody)
			if hasBody {
				releaseBody = sync.OnceFunc(entry.releaseBody)
			} else if err != nil && resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
		case <-req.Context().Done():
			if entry.cancelWaiter(waiterID) {
				c.evictBrowserEntry(entry, false)
				go entry.client.Close()
			}
			go func() {
				if late := <-resCh; late.resp != nil && late.resp.Body != nil {
					_ = late.resp.Body.Close()
				}
			}()
			return nil, req.Context().Err()
		}

		if err == nil {
			return adaptBrowserResponse(req, resp, releaseBody)
		}
		if ctxErr := req.Context().Err(); ctxErr != nil {
			return nil, ctxErr
		}
		var dialErr *pinnedDialError
		if !errors.As(err, &dialErr) {
			return nil, sanitizeBrowserError(req, err, nil)
		}
		// Evict failed-dial entry so subsequent requests promote a working IP.
		c.evictBrowserEntry(entry, true)
		lastErr = sanitizeBrowserError(req, err, nil)
	}
	return nil, lastErr
}

// browserRoundTripWithDial performs an unpooled single-request browser-profiled
// round trip using explicit dial/roots seams (preserving immediate socket abort
// during raw TLS handshake tests).
func browserRoundTripWithDial(
	req *http.Request,
	ips []netip.Addr,
	policy Policy,
	rule PurposeTransportRule,
	dial func(context.Context, string, string) (net.Conn, error),
	roots *x509.CertPool,
) (*http.Response, error) {
	spec, ok := LookupBrowserIdentity(rule.Profile)
	if !ok || !validatePurposeRuleRequest(req, policy, rule, false) || len(ips) == 0 {
		return nil, ErrPolicy
	}
	for _, ip := range ips {
		if !PublicIP(ip) {
			return nil, ErrPolicy
		}
	}
	deadline, exists := req.Context().Deadline()
	if !exists || req.Context().Err() != nil {
		if err := req.Context().Err(); err != nil {
			return nil, err
		}
		return nil, ErrPolicy
	}
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return nil, context.DeadlineExceeded
	}
	orderedIPs := orderIPv4First(ips)
	connections := &xhsConnections{}
	pinned := func(_ context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil || !strings.EqualFold(host, req.URL.Hostname()) || port != "443" ||
			(network != "tcp" && network != "tcp4" && network != "tcp6") {
			return nil, ErrPolicy
		}
		var last error
		for i, ip := range orderedIPs {
			if err := req.Context().Err(); err != nil {
				return nil, err
			}
			dialCtx := req.Context()
			var cancel context.CancelFunc
			if rem := len(orderedIPs) - i; rem > 1 {
				dialCtx, cancel = context.WithTimeout(req.Context(), perIPDialTimeout(req.Context(), rem))
			}
			// Always use request context even if fhttp detaches its H2 redial context.
			conn, err := dial(dialCtx, "tcp", net.JoinHostPort(ip.String(), "443"))
			if cancel != nil {
				cancel()
			}
			if err != nil {
				last = err
				if req.Context().Err() != nil {
					return nil, req.Context().Err()
				}
				continue
			}
			conn = bindRequestConnection(req.Context(), conn)
			if err := conn.SetDeadline(deadline); err != nil {
				_ = conn.Close()
				return nil, err
			}
			if !connections.add(conn) {
				return nil, context.Canceled
			}
			return conn, nil
		}
		return nil, last
	}
	client, err := tlsclient.NewHttpClient(
		tlsclient.NewNoopLogger(),
		tlsclient.WithClientProfile(boundedClientProfile(spec.baseTLSProfile, policy.MaxHeaderBytes)),
		tlsclient.WithRandomTLSExtensionOrder(),
		tlsclient.WithNotFollowRedirects(),
		tlsclient.WithDisableHttp3(),
		tlsclient.WithDialContext(pinned),
		tlsclient.WithTimeoutMilliseconds(int((remaining+time.Millisecond-1)/time.Millisecond)),
		tlsclient.WithTransportOptions(&tlsclient.TransportOptions{
			RootCAs:                roots,
			DisableCompression:     true,
			DisableKeepAlives:      true,
			MaxResponseHeaderBytes: policy.MaxHeaderBytes,
			ResponseHeaderTimeout:  remaining,
		}),
	)
	if err != nil {
		return nil, err
	}
	cleanup := sync.OnceFunc(func() {
		// Close sockets before client.Close() so a blocked TLS dial cannot hold shutdown locks.
		connections.close()
		client.Close()
	})
	browserReq, err := buildBrowserRequest(req, spec, rule)
	if err != nil {
		cleanup()
		return nil, err
	}
	resp, err := client.Do(browserReq)
	if err != nil {
		cleanup()
		return nil, sanitizeBrowserError(req, err, nil)
	}
	return adaptBrowserResponse(req, resp, cleanup)
}

// BrowserProxyPoolStats returns bounded connection-pool reuse metrics for
// pooled browser-profiled proxy clients (browserProxyRoundTrip).
func (c *Client) BrowserProxyPoolStats() ProxyPoolStats {
	if c == nil {
		return ProxyPoolStats{}
	}
	c.browserProxyPoolMu.Lock()
	entries := len(c.browserProxyPool)
	c.browserProxyPoolMu.Unlock()
	return ProxyPoolStats{
		Hits:      c.browserProxyPoolHits.Load(),
		Misses:    c.browserProxyPoolMisses.Load(),
		Evictions: c.browserProxyPoolEvictions.Load(),
		Entries:   entries,
	}
}

func (c *Client) evictBrowserProxyEntry(target *pooledBrowserProxyEntry, closeIdle bool) {
	if c == nil || target == nil {
		return
	}
	c.browserProxyPoolMu.Lock()
	var evicted tlsclient.HttpClient
	if elem, ok := c.browserProxyPool[target.key]; ok && elem.Value.(*pooledBrowserProxyEntry) == target {
		c.browserProxyPoolLRU.Remove(elem)
		delete(c.browserProxyPool, target.key)
		evicted = target.client
	}
	c.browserProxyPoolMu.Unlock()
	if closeIdle && evicted != nil {
		go evicted.CloseIdleConnections()
	}
}

func (c *Client) pooledBrowserProxyEntry(
	spec BrowserIdentitySpec,
	maxHeaderBytes int64,
	proxyURL *url.URL,
	lowerHost, port string,
) (*pooledBrowserProxyEntry, error) {
	key := browserProxyPoolKey{
		profile:        spec.Profile,
		maxHeaderBytes: maxHeaderBytes,
		proxyDigest:    proxyURLDigest(proxyURL),
		host:           lowerHost,
		port:           port,
	}
	c.browserProxyPoolMu.Lock()
	if c.browserProxyPool == nil {
		c.browserProxyPool = make(map[browserProxyPoolKey]*list.Element)
		c.browserProxyPoolLRU = list.New()
	}
	if elem, ok := c.browserProxyPool[key]; ok {
		entry := elem.Value.(*pooledBrowserProxyEntry)
		c.browserProxyPoolLRU.MoveToFront(elem)
		c.browserProxyPoolMu.Unlock()
		c.browserProxyPoolHits.Add(1)
		return entry, nil
	}
	c.browserProxyPoolMu.Unlock()

	idleTimeout := browserPooledIdleTimeout
	cl, err := tlsclient.NewHttpClient(
		tlsclient.NewNoopLogger(),
		tlsclient.WithClientProfile(boundedClientProfile(spec.baseTLSProfile, maxHeaderBytes)),
		tlsclient.WithRandomTLSExtensionOrder(),
		tlsclient.WithNotFollowRedirects(),
		tlsclient.WithDisableHttp3(),
		tlsclient.WithProxyUrl(proxyURL.String()),
		tlsclient.WithConnectHeaders(browserhttp.Header{
			"User-Agent": {spec.UserAgent},
		}),
		tlsclient.WithTimeoutMilliseconds(0),
		tlsclient.WithTransportOptions(&tlsclient.TransportOptions{
			RootCAs:                c.tlsRootCAs,
			DisableCompression:     true,
			DisableKeepAlives:      false,
			IdleConnTimeout:        &idleTimeout,
			MaxIdleConns:           4,
			MaxIdleConnsPerHost:    4,
			MaxConnsPerHost:        maxProxyConnsPerHost,
			MaxResponseHeaderBytes: maxHeaderBytes,
			ResponseHeaderTimeout:  45 * time.Second,
		}),
	)
	if err != nil {
		return nil, sanitizeProxyError(err, proxyURL)
	}
	entry := &pooledBrowserProxyEntry{
		key:                key,
		pooledBrowserEntry: pooledBrowserEntry{client: cl},
	}

	var evicted []tlsclient.HttpClient
	c.browserProxyPoolMu.Lock()
	if elem, ok := c.browserProxyPool[key]; ok {
		existing := elem.Value.(*pooledBrowserProxyEntry)
		c.browserProxyPoolLRU.MoveToFront(elem)
		c.browserProxyPoolMu.Unlock()
		go cl.Close()
		c.browserProxyPoolHits.Add(1)
		return existing, nil
	}
	limit := c.maxBrowserProxyPoolEntries
	if limit <= 0 {
		limit = maxBrowserProxyPooledClients
	}
	for c.browserProxyPoolLRU.Len() >= limit {
		oldest := c.browserProxyPoolLRU.Back()
		if oldest == nil {
			break
		}
		c.browserProxyPoolLRU.Remove(oldest)
		oldEntry := oldest.Value.(*pooledBrowserProxyEntry)
		delete(c.browserProxyPool, oldEntry.key)
		evicted = append(evicted, oldEntry.client)
	}
	elem := c.browserProxyPoolLRU.PushFront(entry)
	c.browserProxyPool[key] = elem
	c.browserProxyPoolMu.Unlock()

	c.browserProxyPoolMisses.Add(1)
	if len(evicted) > 0 {
		c.browserProxyPoolEvictions.Add(uint64(len(evicted)))
		go func(clients []tlsclient.HttpClient) {
			for _, old := range clients {
				old.CloseIdleConnections()
			}
		}(evicted)
	}
	return entry, nil
}

func (c *Client) browserProxyRoundTrip(req *http.Request, proxyURL *url.URL, policy Policy, rule PurposeTransportRule) (*http.Response, error) {
	if !c.ProxyKeepAliveEnabled() {
		return browserProxyRoundTripWithRoots(req, proxyURL, policy, rule, c.tlsRootCAs)
	}
	spec, ok := LookupBrowserIdentity(rule.Profile)
	if !ok || proxyURL == nil || !rule.AllowProxy ||
		!validatePurposeRuleRequest(req, policy, rule, false) ||
		!isAllowedProxyTargetHost(req.URL.Hostname()) {
		return nil, ErrPolicy
	}
	deadline, exists := req.Context().Deadline()
	if !exists || req.Context().Err() != nil {
		if err := req.Context().Err(); err != nil {
			return nil, err
		}
		return nil, ErrPolicy
	}
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return nil, context.DeadlineExceeded
	}
	lowerHost := strings.ToLower(req.URL.Hostname())
	port := req.URL.Port()
	if port == "" {
		port = "443"
	}
	if lowerHost == "" || port != "443" {
		return nil, ErrPolicy
	}
	if lowerAuthority := strings.ToLower(req.URL.Host); req.URL.Host != lowerAuthority || req.Host != strings.ToLower(req.Host) {
		cloned := req.Clone(req.Context())
		cloned.URL.Host = lowerAuthority
		cloned.Host = strings.ToLower(req.Host)
		req = cloned
	}
	browserReq, err := buildBrowserRequest(req, spec, rule)
	if err != nil {
		return nil, err
	}
	entry, err := c.pooledBrowserProxyEntry(spec, policy.MaxHeaderBytes, proxyURL, lowerHost, port)
	if err != nil {
		return nil, err
	}
	waiterID, registered := entry.registerWaiter(remaining)
	if !registered {
		c.evictBrowserProxyEntry(entry, true)
		entry, err = c.pooledBrowserProxyEntry(spec, policy.MaxHeaderBytes, proxyURL, lowerHost, port)
		if err != nil {
			return nil, err
		}
		waiterID, registered = entry.registerWaiter(remaining)
		if !registered {
			return nil, context.Canceled
		}
	}

	resCh := make(chan browserDoResult, 1)
	go func(cl tlsclient.HttpClient, br *browserhttp.Request) {
		resp, doErr := cl.Do(br)
		resCh <- browserDoResult{resp: resp, err: doErr}
	}(entry.client, browserReq)

	var resp *browserhttp.Response
	var releaseBody func()
	select {
	case res := <-resCh:
		resp, err = res.resp, res.err
		hasBody := err == nil && resp != nil && resp.Body != nil
		entry.completeWaiter(waiterID, hasBody)
		if hasBody {
			releaseBody = sync.OnceFunc(entry.releaseBody)
		} else if err != nil && resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
	case <-req.Context().Done():
		if entry.cancelWaiter(waiterID) {
			c.evictBrowserProxyEntry(entry, false)
			go entry.client.Close()
		}
		go func() {
			if late := <-resCh; late.resp != nil && late.resp.Body != nil {
				_ = late.resp.Body.Close()
			}
		}()
		return nil, req.Context().Err()
	}

	if err != nil {
		return nil, sanitizeBrowserError(req, err, proxyURL)
	}
	return adaptBrowserResponse(req, resp, releaseBody)
}

func browserProxyRoundTripWithRoots(
	req *http.Request,
	proxyURL *url.URL,
	policy Policy,
	rule PurposeTransportRule,
	roots *x509.CertPool,
) (*http.Response, error) {
	spec, ok := LookupBrowserIdentity(rule.Profile)
	if !ok || proxyURL == nil || !rule.AllowProxy ||
		!validatePurposeRuleRequest(req, policy, rule, false) ||
		!isAllowedProxyTargetHost(req.URL.Hostname()) {
		return nil, ErrPolicy
	}
	deadline, exists := req.Context().Deadline()
	if !exists || req.Context().Err() != nil {
		if err := req.Context().Err(); err != nil {
			return nil, err
		}
		return nil, ErrPolicy
	}
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return nil, context.DeadlineExceeded
	}
	client, err := tlsclient.NewHttpClient(
		tlsclient.NewNoopLogger(),
		tlsclient.WithClientProfile(boundedClientProfile(spec.baseTLSProfile, policy.MaxHeaderBytes)),
		tlsclient.WithRandomTLSExtensionOrder(),
		tlsclient.WithNotFollowRedirects(),
		tlsclient.WithDisableHttp3(),
		tlsclient.WithProxyUrl(proxyURL.String()),
		tlsclient.WithConnectHeaders(browserhttp.Header{
			"User-Agent": {spec.UserAgent},
		}),
		tlsclient.WithTimeoutMilliseconds(int((remaining+time.Millisecond-1)/time.Millisecond)),
		tlsclient.WithTransportOptions(&tlsclient.TransportOptions{
			RootCAs:                roots,
			DisableCompression:     true,
			DisableKeepAlives:      true,
			MaxResponseHeaderBytes: policy.MaxHeaderBytes,
			ResponseHeaderTimeout:  remaining,
		}),
	)
	if err != nil {
		return nil, sanitizeProxyError(err, proxyURL)
	}
	cleanup := sync.OnceFunc(func() {
		client.Close()
	})
	browserReq, err := buildBrowserRequest(req, spec, rule)
	if err != nil {
		cleanup()
		return nil, err
	}
	resp, err := client.Do(browserReq)
	if err != nil {
		cleanup()
		return nil, sanitizeBrowserError(req, err, proxyURL)
	}
	return adaptBrowserResponse(req, resp, cleanup)
}

type xhsConnections struct {
	sync.Mutex
	closed bool
	all    []net.Conn
}

func (s *xhsConnections) add(conn net.Conn) bool {
	s.Lock()
	defer s.Unlock()
	if s.closed {
		_ = conn.Close()
		return false
	}
	s.all = append(s.all, conn)
	return true
}

func (s *xhsConnections) close() {
	s.Lock()
	s.closed = true
	all := s.all
	s.all = nil
	s.Unlock()
	for _, conn := range all {
		_ = conn.Close()
	}
}

type xhsResponseBody struct {
	io.ReadCloser
	cleanup func()
}

func (b *xhsResponseBody) Close() error {
	err := b.ReadCloser.Close()
	b.cleanup()
	return err
}
