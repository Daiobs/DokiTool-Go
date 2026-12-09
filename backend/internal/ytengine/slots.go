package ytengine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	// DefaultConcurrency is the default shared yt-dlp subprocess limit.
	DefaultConcurrency = 2
	// MaxConcurrency caps per-compartment yt-dlp concurrency on a 6C / 13G host.
	MaxConcurrency = 24
	// MaxTotalActiveSlots bounds total active yt-dlp slots across compartments.
	MaxTotalActiveSlots = 32

	DefaultYouTubeSlots = 4
	MinYouTubeSlots     = 1
	MaxYouTubeSlots     = 16

	DefaultSocialSlots = 4
	MinSocialSlots     = 1
	MaxSocialSlots     = 16

	DefaultGenericSlots = 2
	MinGenericSlots     = 1
	MaxGenericSlots     = 12

	defaultMaxConcurrency = DefaultConcurrency
	maxAllowedConcurrency = MaxConcurrency
)

type slotWaiter struct {
	chIdx   int
	granted chan struct{}
	done    bool
}

// DynamicSlotPool is a dynamically resizable semaphore for slow subprocess
// compartments (yt-dlp and YouTube EJS). When limit >= 2 and mutual floor is
// enabled (the default), it guarantees at least 1 active slot floor for each
// contending channel (anonymous vs owner/authenticated) while staying 100%
// work-conserving when only one channel is active. Increasing the limit wakes
// eligible queued waiters immediately; decreasing lets active leases drain.
type DynamicSlotPool struct {
	mu                 sync.Mutex
	limit              int
	active             int
	activeByCh         [numCh]int
	waitingByCh        [numCh]int
	disableMutualFloor bool
	waiters            []*slotWaiter
}

// NewDynamicSlotPool constructs a DynamicSlotPool clamped to 1..MaxConcurrency,
// defaulting to DefaultConcurrency when limit <= 0.
func NewDynamicSlotPool(limit int) *DynamicSlotPool {
	if limit <= 0 {
		limit = DefaultConcurrency
	}
	if limit > MaxConcurrency {
		limit = MaxConcurrency
	}
	return &DynamicSlotPool{limit: limit}
}

// SetMutualFloorEnabled toggles bidirectional anonymous/owner 1-slot floor
// protection in-place. Disabling reverts to pure global FIFO ordering.
func (p *DynamicSlotPool) SetMutualFloorEnabled(enabled bool) {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.disableMutualFloor = !enabled
	p.wakeWaitersLocked()
	p.mu.Unlock()
}

// MutualFloorEnabled reports whether channel mutual-floor protection is enabled.
func (p *DynamicSlotPool) MutualFloorEnabled() bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	enabled := !p.disableMutualFloor
	p.mu.Unlock()
	return enabled
}

// ActiveByChannel returns the current active lease counts for (anonymous, owner).
func (p *DynamicSlotPool) ActiveByChannel() (anon, owner int) {
	if p == nil {
		return 0, 0
	}
	p.mu.Lock()
	anon = p.activeByCh[chAnonIdx]
	owner = p.activeByCh[chOwnerIdx]
	p.mu.Unlock()
	return anon, owner
}

// Acquire obtains one slot for the channel annotated on ctx (defaulting to
// ChannelAnonymous), honoring mutual-floor fairness under contention.
func (p *DynamicSlotPool) Acquire(ctx context.Context) (func(), *Error) {
	if p == nil {
		return func() {}, nil
	}
	return p.acquire(ctx, nil, channelIndex(ChannelFromContext(ctx)))
}

// ParseMutualFloorEnv parses the optional DOKITOOL_SLOW_MUTUAL_FLOOR rollback switch.
// Unset, "on", or "true" enables mutual-floor protection; "off" or "false" disables it.
func ParseMutualFloorEnv(getenv func(string) string) (bool, error) {
	if getenv == nil {
		return true, nil
	}
	raw := strings.ToLower(strings.TrimSpace(getenv("DOKITOOL_SLOW_MUTUAL_FLOOR")))
	switch raw {
	case "", "on", "true", "1":
		return true, nil
	case "off", "false", "0":
		return false, nil
	default:
		return false, errors.New("DOKITOOL_SLOW_MUTUAL_FLOOR must be on or off")
	}
}

// Limit returns the current concurrency cap of the pool.
func (p *DynamicSlotPool) Limit() int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	limit := p.limit
	p.mu.Unlock()
	return limit
}

// Active returns the number of currently held slot leases.
func (p *DynamicSlotPool) Active() int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	active := p.active
	p.mu.Unlock()
	return active
}

// Waiting returns the number of goroutines currently queued for a slot.
func (p *DynamicSlotPool) Waiting() int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	waiting := len(p.waiters)
	p.mu.Unlock()
	return waiting
}

func (p *DynamicSlotPool) snapshot() (active, waiting, limit int) {
	if p == nil {
		return 0, 0, 0
	}
	p.mu.Lock()
	active = p.active
	waiting = len(p.waiters)
	limit = p.limit
	p.mu.Unlock()
	return active, waiting, limit
}

// SetLimit resizes the pool limit in-place without dropping active leases or queued
// waiters. Rejects values outside 1..MaxConcurrency.
func (p *DynamicSlotPool) SetLimit(limit int) error {
	if p == nil {
		return errors.New("yt-dlp slot pool is nil")
	}
	if limit < 1 || limit > MaxConcurrency {
		return fmt.Errorf("yt-dlp concurrency limit %d must be between 1 and %d", limit, MaxConcurrency)
	}
	p.mu.Lock()
	p.limit = limit
	p.wakeWaitersLocked()
	p.mu.Unlock()
	return nil
}

func (p *DynamicSlotPool) floorLocked() int {
	if p.disableMutualFloor || p.limit < 2 {
		return 0
	}
	return 1
}

func (p *DynamicSlotPool) removeWaiterAtLocked(i int) *slotWaiter {
	w := p.waiters[i]
	copy(p.waiters[i:], p.waiters[i+1:])
	p.waiters[len(p.waiters)-1] = nil
	p.waiters = p.waiters[:len(p.waiters)-1]
	if len(p.waiters) == 0 {
		p.waiters = nil
	}
	if p.waitingByCh[w.chIdx] > 0 {
		p.waitingByCh[w.chIdx]--
	}
	return w
}

func (p *DynamicSlotPool) popNextWaiterLocked() *slotWaiter {
	if len(p.waiters) == 0 {
		return nil
	}
	floor := p.floorLocked()
	if floor > 0 {
		anonStarved := p.activeByCh[chAnonIdx] < floor && p.waitingByCh[chAnonIdx] > 0
		ownerStarved := p.activeByCh[chOwnerIdx] < floor && p.waitingByCh[chOwnerIdx] > 0
		if anonStarved != ownerStarved {
			wantCh := chAnonIdx
			if ownerStarved {
				wantCh = chOwnerIdx
			}
			for i, w := range p.waiters {
				if !w.done && w.chIdx == wantCh {
					return p.removeWaiterAtLocked(i)
				}
			}
		}
	}
	return p.removeWaiterAtLocked(0)
}

func (p *DynamicSlotPool) wakeWaitersLocked() {
	for p.active < p.limit && len(p.waiters) > 0 {
		w := p.popNextWaiterLocked()
		if w == nil || w.done {
			continue
		}
		w.done = true
		p.active++
		p.activeByCh[w.chIdx]++
		close(w.granted)
	}
}

func (p *DynamicSlotPool) removeWaiterLocked(target *slotWaiter) {
	for i, w := range p.waiters {
		if w == target {
			p.removeWaiterAtLocked(i)
			return
		}
	}
}

func (p *DynamicSlotPool) release(chIdx int) {
	p.mu.Lock()
	if p.active > 0 {
		p.active--
	}
	if chIdx >= 0 && chIdx < numCh && p.activeByCh[chIdx] > 0 {
		p.activeByCh[chIdx]--
	}
	p.wakeWaitersLocked()
	p.mu.Unlock()
}

func (p *DynamicSlotPool) makeRelease(chIdx int) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			p.release(chIdx)
		})
	}
}

func (p *DynamicSlotPool) acquire(ctx context.Context, stats *slotStats, chIdx int) (func(), *Error) {
	if err := ctx.Err(); err != nil {
		return nil, classifyContextErr(err)
	}
	if chIdx < 0 || chIdx >= numCh {
		chIdx = chAnonIdx
	}

	p.mu.Lock()
	if len(p.waiters) == 0 && p.active < p.limit {
		p.active++
		p.activeByCh[chIdx]++
		p.mu.Unlock()
		if err := ctx.Err(); err != nil {
			p.release(chIdx)
			return nil, classifyContextErr(err)
		}
		if stats != nil {
			stats.recordUncontendedAcquire(chIdx)
		}
		return p.makeRelease(chIdx), nil
	}

	waiter := &slotWaiter{chIdx: chIdx, granted: make(chan struct{})}
	p.waiters = append(p.waiters, waiter)
	p.waitingByCh[chIdx]++
	waitStart := time.Now()
	if stats != nil {
		stats.incWaiting(chIdx)
	}
	p.mu.Unlock()

	select {
	case <-waiter.granted:
		waitDur := time.Since(waitStart)
		if stats != nil {
			stats.decWaiting(chIdx)
		}
		if err := ctx.Err(); err != nil {
			p.release(chIdx)
			if stats != nil {
				stats.recordContendedWait(chIdx, waitDur, true)
			}
			return nil, classifyContextErr(err)
		}
		if stats != nil {
			stats.recordContendedWait(chIdx, waitDur, false)
		}
		return p.makeRelease(chIdx), nil
	case <-ctx.Done():
		waitDur := time.Since(waitStart)
		p.mu.Lock()
		wasGranted := waiter.done
		if !wasGranted {
			waiter.done = true
			p.removeWaiterLocked(waiter)
		}
		p.mu.Unlock()
		if wasGranted {
			p.release(chIdx)
		}
		if stats != nil {
			stats.decWaiting(chIdx)
			stats.recordContendedWait(chIdx, waitDur, true)
		}
		return nil, classifyContextErr(ctx.Err())
	}
}

// Extract invokes yt-dlp -J in an isolated temporary directory and parses the subset Info.
func (e *Engine) Extract(ctx context.Context, rawURL string) (*Info, error) {
	if e == nil || !e.enabled {
		return nil, &Error{
			Code:      CodeServiceNotConfigured,
			Message:   "当前平台解析服务暂不可用",
			Retryable: false,
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, classifyContextErr(err)
	}
	if err := validateInputURL(rawURL, e.allowedURL); err != nil {
		return nil, err
	}

	chIdx := channelIndex(ChannelFromContext(ctx))
	if e.slotPool != nil {
		release, slotErr := e.slotPool.acquire(ctx, e.slotStats, chIdx)
		if slotErr != nil {
			return nil, slotErr
		}
		defer release()
	} else if e.sem != nil {
		release, slotErr := acquireSlot(ctx, e.sem, e.slotStats, chIdx)
		if slotErr != nil {
			return nil, slotErr
		}
		defer release()
	}

	callCtx, cancel := context.WithTimeout(ctx, e.timeout)
	defer cancel()

	if e.allowedOutboundHost != nil || e.resolver != nil {
		if err := e.verifyPublicTargetHost(callCtx, rawURL); err != nil {
			return nil, err
		}
		if e.proxyURL != "" {
			return nil, &Error{
				Code:      CodeUpstreamBlocked,
				Message:   "受控出站安全策略不允许使用未受控外部代理",
				Retryable: false,
			}
		}
	}

	effectiveProxy := e.proxyURL
	if e.allowedOutboundHost != nil || e.resolver != nil {
		gateURL, closeGate, err := e.startOutboundGate(callCtx)
		if err != nil {
			return nil, &Error{
				Code:      CodeUpstreamUnavailable,
				Message:   "解析安全网关初始化失败",
				Retryable: true,
				Cause:     err,
			}
		}
		defer closeGate()
		effectiveProxy = gateURL
	}

	tempDir, err := os.MkdirTemp("", "dokitool-ytdlp-*")
	if err != nil {
		return nil, &Error{
			Code:      CodeUpstreamUnavailable,
			Message:   "解析环境初始化失败",
			Retryable: true,
			Cause:     err,
		}
	}
	defer os.RemoveAll(tempDir)

	for _, sub := range []string{"cache", "config", "data", "tmp"} {
		if err := os.MkdirAll(filepath.Join(tempDir, sub), 0o700); err != nil {
			return nil, &Error{
				Code:      CodeUpstreamUnavailable,
				Message:   "解析环境初始化失败",
				Retryable: true,
				Cause:     err,
			}
		}
	}

	info, _, extractErr := e.runSubprocess(callCtx, rawURL, effectiveProxy, tempDir)
	return info, extractErr
}

func acquireSlot(ctx context.Context, sem chan struct{}, stats *slotStats, chIdx int) (func(), *Error) {
	var releaseOnce sync.Once
	release := func() {
		releaseOnce.Do(func() {
			<-sem
		})
	}
	select {
	case sem <- struct{}{}:
		if err := ctx.Err(); err != nil {
			release()
			return nil, classifyContextErr(err)
		}
		if stats != nil {
			stats.recordUncontendedAcquire(chIdx)
		}
		return release, nil
	default:
		waitStart := time.Now()
		if stats != nil {
			stats.incWaiting(chIdx)
		}
		select {
		case sem <- struct{}{}:
			waitDur := time.Since(waitStart)
			if stats != nil {
				stats.decWaiting(chIdx)
			}
			if err := ctx.Err(); err != nil {
				release()
				if stats != nil {
					stats.recordContendedWait(chIdx, waitDur, true)
				}
				return nil, classifyContextErr(err)
			}
			if stats != nil {
				stats.recordContendedWait(chIdx, waitDur, false)
			}
			return release, nil
		case <-ctx.Done():
			waitDur := time.Since(waitStart)
			if stats != nil {
				stats.decWaiting(chIdx)
				stats.recordContendedWait(chIdx, waitDur, true)
			}
			return nil, classifyContextErr(ctx.Err())
		}
	}
}

func (e *Engine) runSubprocess(callCtx context.Context, rawURL, effectiveProxy, tempDir string) (*Info, string, error) {
	args := e.commandArgsWithProxy(rawURL, effectiveProxy)
	var cmd *exec.Cmd
	if e.pythonPath != "" {
		_, currentResolved, err := validatePythonPath(e.pythonPath)
		if err != nil || currentResolved == "" || currentResolved != e.resolvedPythonPath {
			cause := err
			if cause == nil {
				cause = fmt.Errorf("yt-dlp python interpreter resolved target changed (%q -> %q)", e.resolvedPythonPath, currentResolved)
			}
			return nil, "", &Error{
				Code:      CodeUpstreamUnavailable,
				Message:   "外部提取器运行环境校验异常，请稍后重试",
				Retryable: false,
				Cause:     cause,
			}
		}
		pyArgs := make([]string, 0, len(args)+1)
		pyArgs = append(pyArgs, e.binaryPath)
		pyArgs = append(pyArgs, args...)
		cmd = exec.CommandContext(callCtx, e.pythonPath, pyArgs...)
	} else {
		cmd = exec.CommandContext(callCtx, e.binaryPath, args...)
	}
	cmd.Dir = tempDir
	cmd.Stdin = nil
	cmd.Env = buildIsolatedEnv(tempDir, e.envPath)
	configureProcessGroup(cmd)

	stdout := &limitedBuffer{max: e.maxStdoutBytes}
	stderr := &limitedBuffer{max: defaultMaxStderrBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	runErr := cmd.Run()
	stderrText := stderr.String()
	stderrExtractor := ExtractExtractorFromStderr(stderrText)
	if callCtx.Err() != nil {
		ctxErr := classifyContextErr(callCtx.Err())
		ctxErr.Extractor = stderrExtractor
		return nil, stderrText, ctxErr
	}
	if stdout.overflow {
		return nil, stderrText, &Error{
			Code:      CodeUpstreamInvalidResponse,
			Message:   "上游返回的元数据超出大小限制",
			Retryable: false,
			Extractor: stderrExtractor,
		}
	}
	if runErr != nil {
		return nil, stderrText, classifyStderr(stderrText, runErr)
	}

	rawJSON := bytes.TrimSpace(stdout.Bytes())
	if len(rawJSON) == 0 {
		return nil, stderrText, &Error{
			Code:      CodeUpstreamInvalidResponse,
			Message:   "上游未返回有效的元数据",
			Retryable: false,
			Extractor: stderrExtractor,
		}
	}
	var info Info
	if err := json.Unmarshal(rawJSON, &info); err != nil {
		return nil, stderrText, &Error{
			Code:      CodeUpstreamInvalidResponse,
			Message:   "上游返回的元数据格式异常",
			Retryable: false,
			Extractor: stderrExtractor,
			Cause:     err,
		}
	}
	if info.ID == "" && len(info.Formats) == 0 && len(info.Entries) == 0 {
		emptyExtractor := strings.TrimSpace(info.ExtractorKey)
		if emptyExtractor == "" {
			emptyExtractor = strings.TrimSpace(info.Extractor)
		}
		if emptyExtractor == "" {
			emptyExtractor = stderrExtractor
		}
		return nil, stderrText, &Error{
			Code:      CodeContentUnavailable,
			Message:   "未找到可用的作品内容",
			Retryable: false,
			Extractor: emptyExtractor,
		}
	}
	return &info, stderrText, nil
}

func buildIsolatedEnv(tempDir, envPath string) []string {
	tmpSub := filepath.Join(tempDir, "tmp")
	env := []string{
		"HOME=" + tempDir,
		"XDG_CACHE_HOME=" + filepath.Join(tempDir, "cache"),
		"XDG_CONFIG_HOME=" + filepath.Join(tempDir, "config"),
		"XDG_DATA_HOME=" + filepath.Join(tempDir, "data"),
		"TMPDIR=" + tmpSub,
		"TEMP=" + tmpSub,
		"TMP=" + tmpSub,
		"LANG=C.UTF-8",
		"LC_ALL=C.UTF-8",
		"PYTHONIOENCODING=utf-8",
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONNOUSERSITE=1",
		"NO_COLOR=1",
		"NO_PROXY=",
		"no_proxy=",
		"HTTP_PROXY=",
		"HTTPS_PROXY=",
		"ALL_PROXY=",
		"http_proxy=",
		"https_proxy=",
		"all_proxy=",
	}
	if pathVal := safeEnvPath(envPath); pathVal != "" {
		env = append(env, "PATH="+pathVal)
	}
	if sysRoot := os.Getenv("SYSTEMROOT"); sysRoot != "" {
		env = append(env, "SYSTEMROOT="+sysRoot)
	}
	return env
}

func classifyContextErr(err error) *Error {
	if errors.Is(err, context.DeadlineExceeded) {
		return &Error{
			Code:      CodeUpstreamTimeout,
			Message:   "上游解析超时，请稍后重试",
			Retryable: true,
			Cause:     err,
		}
	}
	return &Error{
		Code:      CodeUpstreamTimeout,
		Message:   "解析请求已取消或超时",
		Retryable: true,
		Cause:     err,
	}
}

const maxRawExtractorTagLen = 64

func isNonExtractorStderrTag(tag string) bool {
	lower := strings.ToLower(tag)
	switch lower {
	case "download", "info", "debug", "warning", "error", "metadata",
		"ffmpeg", "merger", "extractaudio", "fixup", "subtitles",
		"cookies", "errno", "ssl", "http", "https", "url", "ejs", "js", "po_token":
		return true
	}
	return strings.HasPrefix(lower, "errno:") || strings.HasPrefix(lower, "ssl:")
}

func parsePrefixedExtractorTag(line, prefix string) string {
	if len(line) < len(prefix) || !strings.EqualFold(line[:len(prefix)], prefix) {
		return ""
	}
	rest := strings.TrimLeft(line[len(prefix):], " \t")
	if !strings.HasPrefix(rest, "[") {
		return ""
	}
	end := strings.IndexByte(rest[1:], ']')
	if end <= 0 || end > maxRawExtractorTagLen {
		return ""
	}
	tag := rest[1 : 1+end]
	if isNonExtractorStderrTag(tag) {
		return ""
	}
	for i := 0; i < len(tag); i++ {
		c := tag[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 {
			if !isAlphaNum {
				return ""
			}
			continue
		}
		if !isAlphaNum && c != '.' && c != '_' && c != ':' && c != '+' && c != '-' {
			return ""
		}
	}
	return tag
}

// ExtractExtractorFromStderr extracts the yt-dlp extractor name from stderr lines
// formatted as "ERROR: [<extractor>] ..." or "WARNING: [<extractor>] ...".
// ERROR lines take precedence over WARNING lines. Non-extractor bracket tags
// (such as Python "[Errno ...]", "[SSL: ...]", or log tags like "[download]") are ignored.
func ExtractExtractorFromStderr(stderr string) string {
	if strings.TrimSpace(stderr) == "" {
		return ""
	}
	var warningFallback string
	for _, rawLine := range strings.Split(stderr, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if tag := parsePrefixedExtractorTag(line, "ERROR:"); tag != "" {
			return tag
		}
		if warningFallback == "" {
			if tag := parsePrefixedExtractorTag(line, "WARNING:"); tag != "" {
				warningFallback = tag
			}
		}
	}
	return warningFallback
}

func classifyStderr(stderrText string, runErr error) *Error {
	lower := strings.ToLower(stderrText)
	extractor := ExtractExtractorFromStderr(stderrText)
	switch {
	case strings.Contains(lower, "upstream blocked by outbound security policy") ||
		strings.Contains(lower, "tunnel connection failed: 403"):
		return &Error{
			Code:          CodeUpstreamBlocked,
			Message:       "目标地址或重定向跳点超出安全出站边界，已拒绝访问",
			Retryable:     false,
			Extractor:     extractor,
			FailureReason: unified.FailureReasonSecurityRejected,
			Cause:         runErr,
		}
	case strings.Contains(lower, "unsupported url") ||
		strings.Contains(lower, "no suitable extractor"):
		return &Error{
			Code:           CodeContentUnavailable,
			Message:        "未找到可用的媒体，或该内容已不可访问",
			Retryable:      false,
			UnsupportedURL: true,
			Extractor:      extractor,
			Cause:          runErr,
		}
	case strings.Contains(lower, "429") ||
		strings.Contains(lower, "too many requests") ||
		strings.Contains(lower, "rate limit") ||
		strings.Contains(lower, "exceeded the rate-limit") ||
		strings.Contains(lower, "rate-limit exceeded") ||
		strings.Contains(lower, "rate-limited"):
		return &Error{
			Code:      CodeRateLimited,
			Message:   "上游访问频率受限，请稍后重试",
			Retryable: true,
			Extractor: extractor,
			Cause:     runErr,
		}
	case strings.Contains(lower, "timed out") ||
		strings.Contains(lower, "timeout"):
		return &Error{
			Code:      CodeUpstreamTimeout,
			Message:   "上游连接超时，请稍后重试",
			Retryable: true,
			Extractor: extractor,
			Cause:     runErr,
		}
	case strings.Contains(lower, "drm protected") ||
		strings.Contains(lower, "widevine") ||
		strings.Contains(lower, "playready") ||
		strings.Contains(lower, "fairplay"):
		return &Error{
			Code:          CodeUpstreamBlocked,
			Message:       "该内容受 DRM 数字版权保护，无法解析下载",
			Retryable:     false,
			Extractor:     extractor,
			FailureReason: unified.FailureReasonContentBoundary,
			Cause:         runErr,
		}
	case strings.Contains(lower, "not available in your country") ||
		strings.Contains(lower, "not made this video available in your country") ||
		strings.Contains(lower, "unavailable in your country") ||
		strings.Contains(lower, "geo-restricted") ||
		strings.Contains(lower, "geo restricted") ||
		strings.Contains(lower, "geo-blocked") ||
		strings.Contains(lower, "geoblocked") ||
		strings.Contains(lower, "blocked in your country") ||
		strings.Contains(lower, "not available in your region") ||
		strings.Contains(lower, "not available from your location"):
		return &Error{
			Code:          CodeUpstreamBlocked,
			Message:       "该内容存在地区访问限制，当前服务节点无法解析",
			Retryable:     false,
			Extractor:     extractor,
			FailureReason: unified.FailureReasonContentBoundary,
			Cause:         runErr,
		}
	case strings.Contains(lower, "this live event will begin") ||
		strings.Contains(lower, "premieres in") ||
		strings.Contains(lower, "stream is offline") ||
		strings.Contains(lower, "channel is offline") ||
		strings.Contains(lower, "user is offline") ||
		strings.Contains(lower, "live event is offline") ||
		strings.Contains(lower, "this live stream recording is not available") ||
		strings.Contains(lower, "live streams are not supported") ||
		strings.Contains(lower, "currently live") ||
		strings.Contains(lower, "broadcast has ended") ||
		(strings.Contains(lower, "[twitch:stream]") &&
			strings.HasSuffix(strings.TrimSpace(lower), " is offline") &&
			!strings.Contains(lower, "unable to download") &&
			!strings.Contains(lower, "proxy is offline") &&
			!strings.Contains(lower, "network is offline")):
		return &Error{
			Code:      CodeContentUnavailable,
			Message:   "暂不支持直播中、已下播或尚未开播的内容解析",
			Retryable: false,
			Extractor: extractor,
			Cause:     runErr,
		}
	case strings.Contains(lower, "captcha") ||
		strings.Contains(lower, "cloudflare") ||
		strings.Contains(lower, "impersonating") ||
		strings.Contains(lower, "impersonation") ||
		strings.Contains(lower, "--impersonate") ||
		strings.Contains(lower, "verify you are human") ||
		strings.Contains(lower, "bot detection") ||
		strings.Contains(lower, "confirm you're not a bot") ||
		strings.Contains(lower, "confirm you’re not a bot"):
		return &Error{
			Code:          CodeUpstreamBlocked,
			Message:       "上游触发人机验证或风控拦截，暂无法无凭据解析",
			Retryable:     false,
			Extractor:     extractor,
			FailureReason: unified.FailureReasonPlatformWAF,
			Cause:         runErr,
		}
	case strings.Contains(lower, "protected tweet") ||
		strings.Contains(lower, "nsfw tweet") ||
		strings.Contains(lower, "age-restricted") ||
		strings.Contains(lower, "login required") ||
		strings.Contains(lower, "must log in") ||
		strings.Contains(lower, "log in to continue") ||
		strings.Contains(lower, "registered users") ||
		strings.Contains(lower, "provide account credentials") ||
		strings.Contains(lower, "sign in") ||
		(strings.Contains(lower, "[facebook") && strings.Contains(lower, "cannot parse data")) ||
		strings.Contains(lower, "facebook said:"):
		return &Error{
			Code:          CodeUpstreamBlocked,
			Message:       "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析",
			Retryable:     false,
			Extractor:     extractor,
			FailureReason: unified.FailureReasonContentBoundary,
			Cause:         runErr,
		}
	case strings.Contains(lower, "http error 401") ||
		strings.Contains(lower, "http error 403"):
		return &Error{
			Code:      CodeUpstreamBlocked,
			Message:   "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析",
			Retryable: false,
			Extractor: extractor,
			Cause:     runErr,
		}
	case strings.Contains(lower, "no video could be found") ||
		strings.Contains(lower, "there's nothing here") ||
		strings.Contains(lower, "status is not available") ||
		strings.Contains(lower, "tweet not found") ||
		strings.Contains(lower, "does not exist") ||
		strings.Contains(lower, "http error 404") ||
		strings.Contains(lower, "unavailable"):
		return &Error{
			Code:      CodeContentUnavailable,
			Message:   "未找到可用的媒体，或该内容已不可访问",
			Retryable: false,
			Extractor: extractor,
			Cause:     runErr,
		}
	default:
		return &Error{
			Code:      CodeUpstreamUnavailable,
			Message:   "当前平台解析服务暂不可用，请稍后重试",
			Retryable: true,
			Extractor: extractor,
			Cause:     runErr,
		}
	}
}

type limitedBuffer struct {
	buf      bytes.Buffer
	max      int64
	overflow bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.overflow {
		return len(p), nil
	}
	remaining := b.max - int64(b.buf.Len())
	if int64(len(p)) > remaining {
		if remaining > 0 {
			_, _ = b.buf.Write(p[:remaining])
		}
		b.overflow = true
		return len(p), nil
	}
	return b.buf.Write(p)
}

func (b *limitedBuffer) Bytes() []byte {
	return b.buf.Bytes()
}

func (b *limitedBuffer) String() string {
	return b.buf.String()
}
