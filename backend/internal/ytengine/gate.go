package ytengine

import (
	"bytes"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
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

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
)

// Resolver resolves outbound hostnames to IP addresses for SSRF and DNS-rebinding checks.
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// sensitiveRedirectHeaders enumerates credential headers stripped unconditionally
// after any cross-host, cross-port, or HTTPS->HTTP downgrade redirect.
// Proxy-Authorization is additionally never forwarded on hop 0 either.
var sensitiveRedirectHeaders = []string{
	"Authorization",
	"Proxy-Authorization",
	"Cookie",
}

func isSensitiveRedirectHeader(name string) bool {
	for _, h := range sensitiveRedirectHeaders {
		if strings.EqualFold(name, h) {
			return true
		}
	}
	return false
}

// gateTestHooks holds test-only transport overrides configured exclusively by
// unexported test helpers within package ytengine. Production engines always
// run with testHooks == nil.
type gateTestHooks struct {
	dialAddr               func(netip.Addr, string) string
	rootCAs                *x509.CertPool
	allowCustomPort        bool
	allowPlaintextFallback bool
}

type gateSession struct {
	taskID              string
	authorization       string
	allowedOutboundHost func(string) bool
	resolver            Resolver
	dnsCache            *gateDNSCache
	testHooks           *gateTestHooks
	socketTimeout       time.Duration
	maxStdoutBytes      int64

	listener        *gateListener
	ephemeralServer bool

	ctx       context.Context
	cancel    context.CancelFunc
	stopWatch func() bool
	closeOnce sync.Once

	mu          sync.Mutex
	closing     bool
	nextConnID  uint64
	activeConns map[uint64]func()
	handlers    sync.WaitGroup
}

const (
	gateDNSCacheTTL        = 30 * time.Second
	gateDNSCacheMaxEntries = 512
)

type gateDNSCacheEntry struct {
	ips       []netip.Addr
	expiresAt time.Time
}

type gateDNSInflight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	ips     []netip.Addr
	err     error
}

// gateDNSCache caches verified public-IP DNS resolutions for a short 30s TTL
// with singleflight deduplication (matching fetch.Client's SSRF posture).
// Non-public IP responses and errors are never cached and evict prior entries.
type gateDNSCache struct {
	mu       sync.Mutex
	entries  map[string]gateDNSCacheEntry
	inflight map[string]*gateDNSInflight
	now      func() time.Time
}

func newGateDNSCache() *gateDNSCache {
	return &gateDNSCache{
		entries:  make(map[string]gateDNSCacheEntry, 32),
		inflight: make(map[string]*gateDNSInflight),
		now:      time.Now,
	}
}

func (c *gateDNSCache) invalidate(host string) {
	if c == nil {
		return
	}
	cleanHost := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if cleanHost == "" {
		return
	}
	c.mu.Lock()
	delete(c.entries, cleanHost)
	c.mu.Unlock()
}

func (c *gateDNSCache) lookupPublicIPs(ctx context.Context, cleanHost string, resolver Resolver) ([]netip.Addr, error) {
	if c == nil {
		return lookupPublicHostIPsUncached(ctx, cleanHost, resolver)
	}
	now := c.now()
	c.mu.Lock()
	if ent, ok := c.entries[cleanHost]; ok && now.Before(ent.expiresAt) && len(ent.ips) > 0 {
		out := append([]netip.Addr(nil), ent.ips...)
		c.mu.Unlock()
		return out, nil
	}
	if call, waiting := c.inflight[cleanHost]; waiting {
		call.waiters++
		c.mu.Unlock()
		return c.awaitInflight(ctx, cleanHost, call)
	}
	lookupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	call := &gateDNSInflight{
		done:    make(chan struct{}),
		cancel:  cancel,
		waiters: 1,
	}
	c.inflight[cleanHost] = call
	c.mu.Unlock()

	go func() {
		defer cancel()
		var ips []netip.Addr
		var err error
		completed := false
		defer func() {
			c.mu.Lock()
			stillActive := c.inflight[cleanHost] == call
			if stillActive {
				delete(c.inflight, cleanHost)
			}
			if !completed {
				err = fmt.Errorf("yt-dlp outbound dns lookup aborted for %s", cleanHost)
				if stillActive {
					delete(c.entries, cleanHost)
				}
			} else if err != nil {
				// Fail-closed: never cache errors or non-public resolutions; evict any stale entry
				// only if this flight is still authoritative (never clobber a newer flight's cache).
				if stillActive && !errors.Is(err, context.Canceled) {
					delete(c.entries, cleanHost)
				}
			} else if lookupCtx.Err() != nil {
				err = lookupCtx.Err()
			} else if stillActive {
				exp := c.now().Add(gateDNSCacheTTL)
				if len(c.entries) >= gateDNSCacheMaxEntries {
					cur := c.now()
					var oldestKey string
					var oldestExp time.Time
					for k, v := range c.entries {
						if !cur.Before(v.expiresAt) {
							delete(c.entries, k)
							continue
						}
						if oldestKey == "" || v.expiresAt.Before(oldestExp) {
							oldestKey = k
							oldestExp = v.expiresAt
						}
					}
					if len(c.entries) >= gateDNSCacheMaxEntries && oldestKey != "" {
						delete(c.entries, oldestKey)
					}
				}
				c.entries[cleanHost] = gateDNSCacheEntry{
					ips:       append([]netip.Addr(nil), ips...),
					expiresAt: exp,
				}
			}
			call.ips = ips
			call.err = err
			close(call.done)
			c.mu.Unlock()
		}()
		ips, err = lookupPublicHostIPsUncached(lookupCtx, cleanHost, resolver)
		completed = true
	}()

	return c.awaitInflight(ctx, cleanHost, call)
}

func (c *gateDNSCache) awaitInflight(ctx context.Context, cleanHost string, call *gateDNSInflight) ([]netip.Addr, error) {
	select {
	case <-call.done:
		if call.err != nil {
			return nil, call.err
		}
		return append([]netip.Addr(nil), call.ips...), nil
	case <-ctx.Done():
		c.mu.Lock()
		call.waiters--
		if call.waiters <= 0 {
			if c.inflight[cleanHost] == call {
				delete(c.inflight, cleanHost)
			}
			if call.cancel != nil {
				call.cancel()
			}
		}
		c.mu.Unlock()
		return nil, ctx.Err()
	}
}

func lookupPublicHostIPsUncached(ctx context.Context, cleanHost string, resolver Resolver) ([]netip.Addr, error) {
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	ips, err := resolver.LookupNetIP(ctx, "ip", cleanHost)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("resolve outbound host %s: %w", cleanHost, err)
	}
	for _, ip := range ips {
		if !fetch.PublicIP(ip) {
			return nil, fmt.Errorf("host %s resolved to non-public IP %s", cleanHost, ip)
		}
	}
	return orderGateIPsIPv4First(ips), nil
}

func (e *Engine) verifyPublicTargetHost(ctx context.Context, rawURL string) *Error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return &Error{Code: CodeInvalidInput, Message: "请输入对应平台的有效分享链接"}
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return &Error{Code: CodeInvalidInput, Message: "请输入对应平台的有效分享链接"}
	}
	if e.allowedOutboundHost != nil && !e.allowedOutboundHost(host) {
		return &Error{Code: CodeUpstreamBlocked, Message: "目标地址不在受控出站白名单内", Retryable: false}
	}
	if e.resolver != nil || e.allowedOutboundHost != nil {
		if _, err := resolvePublicHostIPWithCache(ctx, host, e.allowedOutboundHost, e.resolver, e.gatePorts.sharedDNSCache()); err != nil {
			return &Error{Code: CodeUpstreamBlocked, Message: "目标地址解析到受限网络，已拒绝访问", Retryable: false, Cause: err}
		}
	}
	return nil
}

func orderGateIPsIPv4First(ips []netip.Addr) []netip.Addr {
	ordered := make([]netip.Addr, 0, len(ips))
	for _, ip := range ips {
		unmapped := ip.Unmap()
		if unmapped.Is4() {
			ordered = append(ordered, unmapped)
		}
	}
	for _, ip := range ips {
		unmapped := ip.Unmap()
		if !unmapped.Is4() {
			ordered = append(ordered, unmapped)
		}
	}
	return ordered
}

func resolvePublicHostIPsWithCache(ctx context.Context, host string, allowedOutboundHost func(string) bool, resolver Resolver, cache *gateDNSCache) ([]netip.Addr, error) {
	cleanHost := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if cleanHost == "" {
		return nil, errors.New("empty host")
	}
	if allowedOutboundHost != nil && !allowedOutboundHost(cleanHost) {
		return nil, fmt.Errorf("outbound host %s is not allowlisted", cleanHost)
	}
	if ip, err := netip.ParseAddr(cleanHost); err == nil {
		if !fetch.PublicIP(ip) {
			return nil, fmt.Errorf("non-public IP literal %s", ip)
		}
		return []netip.Addr{ip.Unmap()}, nil
	}
	return cache.lookupPublicIPs(ctx, cleanHost, resolver)
}

func resolvePublicHostIPs(ctx context.Context, host string, allowedOutboundHost func(string) bool, resolver Resolver) ([]netip.Addr, error) {
	return resolvePublicHostIPsWithCache(ctx, host, allowedOutboundHost, resolver, nil)
}

func resolvePublicHostIPWithCache(ctx context.Context, host string, allowedOutboundHost func(string) bool, resolver Resolver, cache *gateDNSCache) (netip.Addr, error) {
	ips, err := resolvePublicHostIPsWithCache(ctx, host, allowedOutboundHost, resolver, cache)
	if err != nil {
		return netip.Addr{}, err
	}
	return ips[0], nil
}

func resolvePublicHostIP(ctx context.Context, host string, allowedOutboundHost func(string) bool, resolver Resolver) (netip.Addr, error) {
	return resolvePublicHostIPWithCache(ctx, host, allowedOutboundHost, resolver, nil)
}

func (e *Engine) resolvePublicHostIP(ctx context.Context, host string) (netip.Addr, error) {
	return resolvePublicHostIPWithCache(ctx, host, e.allowedOutboundHost, e.resolver, e.gatePorts.sharedDNSCache())
}

func (s *gateSession) resolvePublicHostIP(ctx context.Context, host string) (netip.Addr, error) {
	return resolvePublicHostIPWithCache(ctx, host, s.allowedOutboundHost, s.resolver, s.dnsCache)
}

func (s *gateSession) resolvePublicHostIPs(ctx context.Context, host string) ([]netip.Addr, error) {
	return resolvePublicHostIPsWithCache(ctx, host, s.allowedOutboundHost, s.resolver, s.dnsCache)
}

func (s *gateSession) dialPinnedIPs(ctx context.Context, network string, ips []netip.Addr, port string) (net.Conn, error) {
	if len(ips) == 0 {
		return nil, errors.New("no resolved public IPs")
	}
	var lastErr error
	for i, ip := range ips {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		timeout := s.socketTimeout
		if len(ips)-i > 1 && timeout > 2*time.Second {
			timeout = 2 * time.Second
		}
		dialer := &net.Dialer{Timeout: timeout}
		conn, err := dialer.DialContext(ctx, network, s.dialTargetAddr(ip, port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	return nil, lastErr
}

func (s *gateSession) validateOutboundPort(port string) error {
	if s.testHooks != nil && s.testHooks.allowCustomPort {
		return nil
	}
	if port != "80" && port != "443" {
		return fmt.Errorf("disallowed outbound port %s", port)
	}
	return nil
}

func (s *gateSession) dialTargetAddr(ip netip.Addr, port string) string {
	if s.testHooks != nil && s.testHooks.dialAddr != nil {
		if custom := s.testHooks.dialAddr(ip, port); custom != "" {
			return custom
		}
	}
	return net.JoinHostPort(ip.String(), port)
}

func (s *gateSession) registerConn(closeConn func()) (func(), bool) {
	s.mu.Lock()
	if s.closing || s.ctx.Err() != nil {
		s.mu.Unlock()
		closeConn()
		return func() {}, false
	}
	s.nextConnID++
	id := s.nextConnID
	s.activeConns[id] = closeConn
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		delete(s.activeConns, id)
		s.mu.Unlock()
	}, true
}

func (s *gateSession) close() {
	s.closeOnce.Do(func() {
		if s.listener != nil {
			s.listener.removeSession(s.taskID)
		}
		s.mu.Lock()
		s.closing = true
		stopWatch := s.stopWatch
		s.stopWatch = nil
		conns := make([]func(), 0, len(s.activeConns))
		for _, fn := range s.activeConns {
			conns = append(conns, fn)
		}
		s.activeConns = make(map[uint64]func())
		s.mu.Unlock()

		if stopWatch != nil {
			stopWatch()
		}
		s.cancel()
		for _, fn := range conns {
			fn()
		}
		if s.ephemeralServer && s.listener != nil {
			_ = s.listener.closeAll()
		}
		s.handlers.Wait()
	})
}

func parseProxyAuthTaskID(authHeader string) (string, bool) {
	if !strings.HasPrefix(authHeader, "Basic ") {
		return "", false
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(authHeader, "Basic "))
	if err != nil {
		return "", false
	}
	username, _, ok := strings.Cut(string(decoded), ":")
	if !ok || !strings.HasPrefix(username, "task-") {
		return "", false
	}
	taskID := strings.TrimPrefix(username, "task-")
	if taskID == "" {
		return "", false
	}
	return taskID, true
}

func writeProxyAuthRequired(w http.ResponseWriter) {
	w.Header().Set("Proxy-Authenticate", `Basic realm="task"`)
	http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
}

func (gl *gateListener) acquireSession(authHeader string) (*gateSession, bool) {
	taskID, ok := parseProxyAuthTaskID(authHeader)
	if !ok {
		return nil, false
	}
	gl.mu.RLock()
	defer gl.mu.RUnlock()
	if gl.closed {
		return nil, false
	}
	sess, ok := gl.sessions[taskID]
	if !ok {
		return nil, false
	}
	if subtle.ConstantTimeCompare([]byte(authHeader), []byte(sess.authorization)) != 1 {
		return nil, false
	}
	sess.mu.Lock()
	if sess.closing {
		sess.mu.Unlock()
		return nil, false
	}
	sess.handlers.Add(1)
	sess.mu.Unlock()
	return sess, true
}

func (gl *gateListener) serveHTTP(w http.ResponseWriter, r *http.Request) {
	authVals := r.Header.Values("Proxy-Authorization")
	if len(authVals) != 1 {
		writeProxyAuthRequired(w)
		return
	}
	sess, ok := gl.acquireSession(authVals[0])
	if !ok {
		writeProxyAuthRequired(w)
		return
	}
	defer sess.handlers.Done()
	r.Header.Del("Proxy-Authorization")
	if r.Method == http.MethodConnect {
		sess.handleConnect(w, r)
		return
	}
	sess.handleHTTP(w, r)
}

func (e *Engine) startOutboundGate(ctx context.Context) (string, func(), error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}

	var (
		gl        *gateListener
		ephemeral bool
		err       error
	)
	if e.gatePorts != nil {
		gl, err = e.gatePorts.pickListener()
		if err != nil {
			return "", nil, err
		}
	} else {
		ln, listenErr := net.Listen("tcp4", "127.0.0.1:0")
		if listenErr != nil {
			return "", nil, listenErr
		}
		gl = newGateListener(ln)
		ephemeral = true
	}

	socketTimeout := time.Duration(defaultSocketTimeoutSec) * time.Second
	if e.socketTimeoutSec > 0 {
		socketTimeout = time.Duration(e.socketTimeoutSec) * time.Second
	}
	maxStdout := e.maxStdoutBytes
	if maxStdout <= 0 {
		maxStdout = defaultMaxStdoutBytes
	}

	taskCtx, cancelTask := context.WithCancel(ctx)
	var (
		credential gateCredential
		sess       *gateSession
	)
	for attempt := 0; attempt < 4; attempt++ {
		credential, err = newGateCredential()
		if err != nil {
			cancelTask()
			if ephemeral {
				_ = gl.closeAll()
			}
			return "", nil, err
		}
		dnsCache := e.gatePorts.sharedDNSCache()
		if dnsCache == nil {
			dnsCache = newGateDNSCache()
		}
		sess = &gateSession{
			taskID:              credential.taskID,
			authorization:       credential.authorization,
			allowedOutboundHost: e.allowedOutboundHost,
			resolver:            e.resolver,
			dnsCache:            dnsCache,
			testHooks:           e.testHooks,
			socketTimeout:       socketTimeout,
			maxStdoutBytes:      maxStdout,
			listener:            gl,
			ephemeralServer:     ephemeral,
			ctx:                 taskCtx,
			cancel:              cancelTask,
			activeConns:         make(map[uint64]func()),
		}
		err = gl.registerSession(sess)
		if err == nil {
			break
		}
		if err.Error() != "duplicate proxy task id" {
			cancelTask()
			if ephemeral {
				_ = gl.closeAll()
			}
			return "", nil, err
		}
	}
	if err != nil {
		cancelTask()
		if ephemeral {
			_ = gl.closeAll()
		}
		return "", nil, err
	}

	closeGate := func() {
		sess.close()
		cancelTask()
	}
	sess.mu.Lock()
	if !sess.closing {
		sess.stopWatch = context.AfterFunc(ctx, closeGate)
	}
	sess.mu.Unlock()

	proxyURL := &url.URL{
		Scheme: "http",
		Host:   gl.addr,
		User:   url.UserPassword(credential.username, credential.password),
	}
	return proxyURL.String(), closeGate, nil
}

func (s *gateSession) handleConnect(w http.ResponseWriter, r *http.Request) {
	reqCtx, reqCancel := context.WithCancel(s.ctx)
	stopReqCancel := context.AfterFunc(r.Context(), reqCancel)
	defer stopReqCancel()
	defer reqCancel()

	host, port, err := net.SplitHostPort(r.Host)
	if err != nil {
		host = r.Host
		port = "443"
	}
	if err := s.validateOutboundPort(port); err != nil {
		http.Error(w, "upstream blocked by outbound security policy: "+err.Error(), http.StatusForbidden)
		return
	}
	ips, err := s.resolvePublicHostIPs(reqCtx, host)
	if err != nil {
		http.Error(w, "upstream blocked by outbound security policy: "+err.Error(), http.StatusForbidden)
		return
	}
	dialCtx, dialCancel := context.WithTimeout(reqCtx, s.socketTimeout)
	upstreamConn, err := s.dialPinnedIPs(dialCtx, "tcp", ips, port)
	dialCancel()
	if err != nil {
		s.dnsCache.invalidate(host)
		http.Error(w, "upstream connection failed", http.StatusBadGateway)
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = upstreamConn.Close()
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return
	}
	clientConn, bufrw, err := hj.Hijack()
	if err != nil {
		_ = upstreamConn.Close()
		return
	}

	var closeBothOnce sync.Once
	closeBoth := func() {
		closeBothOnce.Do(func() {
			_ = clientConn.Close()
			_ = upstreamConn.Close()
		})
	}
	unregister, ok := s.registerConn(closeBoth)
	if !ok {
		closeBoth()
		return
	}
	defer unregister()
	defer closeBoth()

	if _, err := clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n")); err != nil {
		return
	}
	var clientReader io.Reader = clientConn
	if bufrw != nil && bufrw.Reader.Buffered() > 0 {
		clientReader = bufrw.Reader
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(upstreamConn, clientReader)
		closeBoth()
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(clientConn, upstreamConn)
		closeBoth()
	}()
	wg.Wait()
}

func (s *gateSession) handleHTTP(w http.ResponseWriter, r *http.Request) {
	reqCtx, reqCancel := context.WithCancel(s.ctx)
	stopReqCancel := context.AfterFunc(r.Context(), reqCancel)
	defer stopReqCancel()
	defer reqCancel()

	if r.URL == nil || !r.URL.IsAbs() {
		http.Error(w, "upstream blocked by outbound security policy: absolute URL required", http.StatusBadRequest)
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodOptions:
	default:
		http.Error(w, "upstream blocked by outbound security policy: method not allowed", http.StatusMethodNotAllowed)
		return
	}

	const (
		maxHops                 = 5
		maxGateRequestBodyBytes = 1 << 20
	)
	var bodyBytes []byte
	if r.Body != nil {
		defer r.Body.Close()
		var unregisterRead func()
		if r.Body != http.NoBody {
			rc := http.NewResponseController(w)
			unreg, ok := s.registerConn(func() {
				_ = rc.SetReadDeadline(time.Now())
			})
			if !ok {
				http.Error(w, "proxy task closed", http.StatusServiceUnavailable)
				return
			}
			unregisterRead = unreg
		}
		b, err := io.ReadAll(io.LimitReader(r.Body, maxGateRequestBodyBytes+1))
		if unregisterRead != nil {
			unregisterRead()
		}
		if err != nil {
			http.Error(w, "failed to read request body", http.StatusBadRequest)
			return
		}
		if len(b) > maxGateRequestBodyBytes {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		bodyBytes = b
	}

	curURL := r.URL
	method := r.Method
	stripCreds := false
	for hop := 0; hop <= maxHops; hop++ {
		scheme := strings.ToLower(curURL.Scheme)
		if scheme != "http" && scheme != "https" {
			http.Error(w, "upstream blocked by outbound security policy: invalid scheme", http.StatusForbidden)
			return
		}
		host := curURL.Hostname()
		port := curURL.Port()
		if port == "" {
			if scheme == "https" {
				port = "443"
			} else {
				port = "80"
			}
		}
		if err := s.validateOutboundPort(port); err != nil {
			http.Error(w, "upstream blocked by outbound security policy: "+err.Error(), http.StatusForbidden)
			return
		}
		ips, err := s.resolvePublicHostIPs(reqCtx, host)
		if err != nil {
			http.Error(w, "upstream blocked by outbound security policy: "+err.Error(), http.StatusForbidden)
			return
		}
		tlsCfg := &tls.Config{
			ServerName: host,
			MinVersion: tls.VersionTLS12,
		}
		if s.testHooks != nil && s.testHooks.rootCAs != nil {
			tlsCfg.RootCAs = s.testHooks.rootCAs
		}

		var (
			hopConnsMu     sync.Mutex
			hopUnregisters []func()
		)
		unregisterHopConns := func() {
			hopConnsMu.Lock()
			list := hopUnregisters
			hopUnregisters = nil
			hopConnsMu.Unlock()
			for _, fn := range list {
				fn()
			}
		}
		transport := &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
			DialContext: func(dialCtx context.Context, network, _ string) (net.Conn, error) {
				conn, dialErr := s.dialPinnedIPs(dialCtx, network, ips, port)
				if dialErr != nil {
					s.dnsCache.invalidate(host)
					return nil, dialErr
				}
				unreg, ok := s.registerConn(func() {
					_ = conn.Close()
				})
				if !ok {
					_ = conn.Close()
					return nil, errors.New("proxy session closed")
				}
				hopConnsMu.Lock()
				hopUnregisters = append(hopUnregisters, unreg)
				hopConnsMu.Unlock()
				return conn, nil
			},
			TLSClientConfig: tlsCfg,
		}
		client := &http.Client{
			Transport: transport,
			Timeout:   s.socketTimeout,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
		buildOutReq := func(reqURL *url.URL) (*http.Request, error) {
			var bodyReader io.Reader
			if len(bodyBytes) > 0 && method != http.MethodGet && method != http.MethodHead {
				bodyReader = bytes.NewReader(bodyBytes)
			}
			req, err := http.NewRequestWithContext(reqCtx, method, reqURL.String(), bodyReader)
			if err != nil {
				return nil, err
			}
			if bodyReader != nil {
				req.ContentLength = int64(len(bodyBytes))
			}
			req.Host = reqURL.Host
			for k, vals := range r.Header {
				if strings.EqualFold(k, "Proxy-Connection") || strings.EqualFold(k, "Proxy-Authorization") {
					continue
				}
				if stripCreds && isSensitiveRedirectHeader(k) {
					continue
				}
				if bodyReader == nil && (strings.EqualFold(k, "Content-Length") || strings.EqualFold(k, "Content-Type") || strings.EqualFold(k, "Transfer-Encoding")) {
					continue
				}
				for _, v := range vals {
					req.Header.Add(k, v)
				}
			}
			return req, nil
		}
		outReq, err := buildOutReq(curURL)
		if err != nil {
			unregisterHopConns()
			transport.CloseIdleConnections()
			http.Error(w, "upstream blocked by outbound security policy", http.StatusBadRequest)
			return
		}
		resp, err := client.Do(outReq)
		if err != nil && scheme == "https" && s.testHooks != nil && s.testHooks.allowPlaintextFallback {
			plainURL := *curURL
			plainURL.Scheme = "http"
			if fallbackReq, reqErr := buildOutReq(&plainURL); reqErr == nil {
				resp, err = client.Do(fallbackReq)
			}
		}
		if err != nil {
			unregisterHopConns()
			transport.CloseIdleConnections()
			http.Error(w, "upstream request failed", http.StatusBadGateway)
			return
		}
		if isGateRedirect(resp.StatusCode) {
			loc := strings.TrimSpace(resp.Header.Get("Location"))
			_ = resp.Body.Close()
			unregisterHopConns()
			transport.CloseIdleConnections()
			if loc == "" {
				http.Error(w, "upstream redirect missing location", http.StatusBadGateway)
				return
			}
			nextURL, err := curURL.Parse(loc)
			if err != nil {
				http.Error(w, "upstream blocked by outbound security policy: bad redirect", http.StatusForbidden)
				return
			}
			if !strings.EqualFold(nextURL.Host, curURL.Host) ||
				(strings.EqualFold(curURL.Scheme, "https") && strings.EqualFold(nextURL.Scheme, "http")) {
				stripCreds = true
			}
			curURL = nextURL
			if resp.StatusCode == http.StatusSeeOther ||
				((resp.StatusCode == http.StatusMovedPermanently || resp.StatusCode == http.StatusFound) && method == http.MethodPost) {
				method = http.MethodGet
				bodyBytes = nil
			}
			continue
		}
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, io.LimitReader(resp.Body, s.maxStdoutBytes))
		_ = resp.Body.Close()
		unregisterHopConns()
		transport.CloseIdleConnections()
		return
	}
	http.Error(w, "upstream blocked by outbound security policy: too many redirects", http.StatusForbidden)
}

func isGateRedirect(code int) bool {
	switch code {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return true
	default:
		return false
	}
}
