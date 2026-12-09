// Package instagram implements the Instagram Reels, Post, and Carousel parser
// backed by the hardened internal yt-dlp metadata engine, an anonymous native
// fallback pipeline (Embed Captioned + GraphQL), and the unified-v1 contract.
package instagram

import (
	"context"
	"errors"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/urlpolicy"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

var (
	privateShortcodePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{33,80}$`)
	storySegmentPattern     = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)
)

const (
	instagramLoginBlockedMessage  = "需要登录，暂不支持"
	instagramRateLimitedMessage   = "上游平台访问频率受限，请稍后重试"
	nativeSupplementTimeout       = 3 * time.Second
	maxCarouselEntries            = 10
	instagramAPICooldownDefault   = 60 * time.Second
	instagramAPICooldownMin       = 15 * time.Second
	instagramAPICooldownMax       = 120 * time.Second
	instagramEmbedCooldownDefault = 30 * time.Second
	instagramEmbedCooldownMin     = 15 * time.Second
	instagramEmbedCooldownMax     = 60 * time.Second
)

// instagramCooldown tracks independent bounded cooldown windows for Instagram's
// API/GraphQL bucket (yt-dlp + POST /api/graphql) and Captioned Embed iframe bucket.
// Stored by pointer on Parser so shallow copies in WithFetcher never copy a mutex.
type instagramCooldown struct {
	mu                 sync.Mutex
	apiCooldownUntil   time.Time
	embedCooldownUntil time.Time
}

func clampCooldownDuration(retryAfterSec int, def, minD, maxD time.Duration) time.Duration {
	d := def
	if retryAfterSec > 0 {
		d = time.Duration(retryAfterSec) * time.Second
	}
	if d < minD {
		return minD
	}
	if d > maxD {
		return maxD
	}
	return d
}

func remainingSeconds(now, until time.Time) int {
	if !now.Before(until) {
		return 0
	}
	secs := int(math.Ceil(until.Sub(now).Seconds()))
	if secs < 1 {
		return 1
	}
	return secs
}

func (c *instagramCooldown) apiRemaining(now time.Time) int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return remainingSeconds(now, c.apiCooldownUntil)
}

func (c *instagramCooldown) embedRemaining(now time.Time) int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return remainingSeconds(now, c.embedCooldownUntil)
}

func (c *instagramCooldown) tripAPI(now time.Time, retryAfterSec int) int {
	d := clampCooldownDuration(retryAfterSec, instagramAPICooldownDefault, instagramAPICooldownMin, instagramAPICooldownMax)
	if c == nil {
		return int(d / time.Second)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	until := now.Add(d)
	if until.After(c.apiCooldownUntil) {
		c.apiCooldownUntil = until
	}
	return remainingSeconds(now, c.apiCooldownUntil)
}

func (c *instagramCooldown) tripEmbed(now time.Time, retryAfterSec int) int {
	d := clampCooldownDuration(retryAfterSec, instagramEmbedCooldownDefault, instagramEmbedCooldownMin, instagramEmbedCooldownMax)
	if c == nil {
		return int(d / time.Second)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	until := now.Add(d)
	if until.After(c.embedCooldownUntil) {
		c.embedCooldownUntil = until
	}
	return remainingSeconds(now, c.embedCooldownUntil)
}

func rateLimitedEnvelope(retryAfter int) unified.Object {
	resp := unified.ContractError("RATE_LIMITED", instagramRateLimitedMessage, true)
	if retryAfter > 0 {
		unified.Map(resp["error"])["retry_after_seconds"] = retryAfter
	}
	return resp
}

// Parser adapts yt-dlp -J metadata and anonymous native Instagram responses
// (Captioned Embed + GraphQL) for Reels, Posts, and Carousels into unified-v1.
type Parser struct {
	engine            ytengine.Extractor
	sizeProber        ytengine.SizeProber
	fetcher           fetch.Executor
	supplementTimeout time.Duration
	cooldown          *instagramCooldown
	nowFn             func() time.Time
}

// New creates an Instagram platform parser bound to the given ytengine.Extractor.
func New(engine ytengine.Extractor) *Parser {
	return &Parser{engine: engine, cooldown: &instagramCooldown{}}
}

// NewWithSizeProber creates an Instagram platform parser that probes exact byte
// lengths for progressive MP4 formats on cdninstagram.com.
func NewWithSizeProber(engine ytengine.Extractor, prober ytengine.SizeProber) *Parser {
	return &Parser{engine: engine, sizeProber: prober, cooldown: &instagramCooldown{}}
}

// NewWithFetcher creates an Instagram platform parser with both yt-dlp extraction
// and SSRF-safe anonymous native extraction (Embed Captioned + GraphQL).
func NewWithFetcher(engine ytengine.Extractor, prober ytengine.SizeProber, fetcher fetch.Executor) *Parser {
	return &Parser{engine: engine, sizeProber: prober, fetcher: fetcher, cooldown: &instagramCooldown{}}
}

// WithFetcher returns a copy of the Parser configured with an SSRF-safe fetch.Executor
// for anonymous native Embed/GraphQL extraction when yt-dlp is unavailable or
// encounters photo/carousel posts or login walls.
func (p *Parser) WithFetcher(fetcher fetch.Executor) *Parser {
	if p == nil {
		return &Parser{fetcher: fetcher, cooldown: &instagramCooldown{}}
	}
	cp := *p
	cp.fetcher = fetcher
	if cp.cooldown == nil {
		cp.cooldown = &instagramCooldown{}
	}
	return &cp
}

func (p *Parser) nowTime() time.Time {
	if p != nil && p.nowFn != nil {
		return p.nowFn()
	}
	return time.Now()
}

// ExtractPostTarget validates an Instagram Post/Reel URL and returns:
//   - shortcode: the post/reel shortcode
//   - canonicalURL: the sanitized URL safe to pass to yt-dlp
//   - ok: whether the input URL is a valid Instagram post/reel URL
func ExtractPostTarget(raw string) (string, string, bool) {
	return urlpolicy.ExtractInstagramPostTarget(raw)
}

func requiresLoginInstagramURL(raw string) bool {
	if unified.MediaURL(raw) == "" || len(raw) > 2048 {
		return false
	}
	for _, r := range raw {
		if r <= 0x20 || r >= 0x7f || r == '\\' {
			return false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || (scheme == "https" && n != 443) || (scheme == "http" && n != 80) {
			return false
		}
	}
	switch strings.ToLower(u.Hostname()) {
	case "instagram.com", "www.instagram.com", "m.instagram.com":
	default:
		return false
	}

	segments := splitNonEmptyPath(u.EscapedPath())
	if len(segments) >= 2 && strings.EqualFold(segments[0], "stories") && storySegmentPattern.MatchString(segments[1]) {
		return true
	}
	if len(segments) >= 2 && isInstagramPostKind(segments[0]) && privateShortcodePattern.MatchString(segments[1]) {
		return true
	}
	if len(segments) >= 3 && isInstagramPostKind(segments[1]) && privateShortcodePattern.MatchString(segments[2]) {
		return true
	}
	return false
}

func isInstagramPostKind(seg string) bool {
	switch strings.ToLower(seg) {
	case "p", "reel", "reels", "tv":
		return true
	default:
		return false
	}
}

func isReelOrTVCanonical(canonicalURL string) bool {
	return strings.Contains(canonicalURL, "/reel/") || strings.Contains(canonicalURL, "/tv/")
}

// AllowedTargetURL enforces that only canonical Instagram post/reel URLs reach ytengine.
func AllowedTargetURL(raw string) bool {
	_, canonical, ok := ExtractPostTarget(raw)
	return ok && raw == canonical
}

// AllowedOutboundHost restricts yt-dlp subprocess outbound connections to official Instagram/Meta CDN domains.
func AllowedOutboundHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	for _, domain := range []string{"instagram.com", "cdninstagram.com", "fbcdn.net"} {
		if h == domain || strings.HasSuffix(h, "."+domain) {
			return true
		}
	}
	return false
}

// AllowedPageURL restricts native Embed and GraphQL HTTP requests to official Instagram HTTPS web hosts.
func AllowedPageURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" {
		return false
	}
	if strings.ToLower(u.Scheme) != "https" {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n != 443 {
			return false
		}
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	return host == "www.instagram.com" || host == "instagram.com" || host == "i.instagram.com"
}

// AllowedMediaURL restricts public media and cover URLs to official Instagram CDN hosts.
func AllowedMediaURL(raw string) bool {
	return urlpolicy.HostSuffixURL(raw, urlpolicy.HTTPAndHTTPS,
		".cdninstagram.com", ".fbcdn.net", ".instagram.com")
}

func splitNonEmptyPath(escapedPath string) []string {
	trimmed := strings.Trim(escapedPath, "/")
	if trimmed == "" {
		return nil
	}
	parts := strings.Split(trimmed, "/")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p == "" {
			return nil
		}
		out = append(out, p)
	}
	return out
}

func (p *Parser) effectiveSupplementTimeout() time.Duration {
	if p != nil && p.supplementTimeout > 0 {
		return p.supplementTimeout
	}
	return nativeSupplementTimeout
}

// Parse extracts Instagram Reel/Post/Carousel metadata via the rate-limit-aware
// 3-tier pipeline (Captioned Embed / ytengine yt-dlp / anonymous GraphQL) and
// formats a unified-v1 envelope.
//
// For /p/ posts, Captioned Embed runs first so pure-photo and photo-carousel
// posts complete in a single lightweight GET with zero yt-dlp or GraphQL hits;
// video and mixed posts still upgrade via yt-dlp when the API bucket is not
// cooling down, and fall back to the already-fetched embed media on upstream 429.
//
// For /reel/ and /tv/ posts, yt-dlp runs first when the API bucket is healthy
// to preserve HD/DASH variants, falling back to Captioned Embed (a separate
// Instagram rate-limit bucket) on upstream 429 without amplifying POST /api/graphql.
func (p *Parser) Parse(ctx context.Context, source string, now int64) (unified.Object, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	shortcode, canonicalURL, ok := ExtractPostTarget(source)
	if !ok {
		if requiresLoginInstagramURL(source) {
			unified.MarkContentBoundaryFailure(ctx)
			return unified.ContractError("UPSTREAM_BLOCKED", instagramLoginBlockedMessage, false), nil
		}
		return unified.ContractError("INVALID_INPUT", "请输入有效的 Instagram 帖子或 Reels 链接", false), nil
	}
	engineReady := p != nil && p.engine != nil && p.engine.Enabled()
	fetcherReady := p != nil && p.fetcher != nil
	if !engineReady && !fetcherReady {
		return unified.ContractError("SERVICE_NOT_CONFIGURED", "当前平台解析服务暂不可用", false), nil
	}

	needVideo := isReelOrTVCanonical(canonicalURL)
	nowTime := p.nowTime()
	apiCoolRem := p.cooldown.apiRemaining(nowTime)
	embedCoolRem := p.cooldown.embedRemaining(nowTime)
	apiCoolActive := apiCoolRem > 0
	embedCoolActive := embedCoolRem > 0

	canRunEngine := engineReady && !apiCoolActive
	canRunEmbed := fetcherReady && !embedCoolActive
	canRunGraphQL := fetcherReady && !apiCoolActive && !embedCoolActive

	// If every enabled upstream bucket is currently cooling down, short-circuit
	// immediately with zero outbound requests to avoid extending Instagram's 429 window.
	if !canRunEngine && !canRunEmbed && !canRunGraphQL {
		waitSec := 0
		for _, candidate := range []int{embedCoolRem, apiCoolRem} {
			if candidate > 0 && (waitSec == 0 || candidate < waitSec) {
				waitSec = candidate
			}
		}
		return rateLimitedEnvelope(waitSec), nil
	}

	opts := ytengine.AdaptOptions{
		Context:                      ctx,
		PlatformID:                   "instagram",
		ContentID:                    shortcode,
		SourceURL:                    source,
		MaxEntries:                   maxCarouselEntries,
		AllowedMediaURL:              AllowedMediaURL,
		EnableDASHMux:                true,
		EnableHLS:                    false,
		AllowCodecLessProgressiveMP4: true,
	}

	var (
		embedPost           *nativePost
		embedErr            error
		embedTimedOut       bool
		embedPanicked       bool
		nativeLoginRequired bool
		ytErr               error
		ytAdapted           unified.Object
		ytAdaptedReason     unified.FailureReason
		ytRateLimited       bool
		ytRetryAfter        int
	)

	// Path A (/p/ posts): Embed-First so pure photo / photo-carousel posts finish in
	// 1 lightweight GET (zero yt-dlp, zero GraphQL) and video posts already hold an
	// instant fallback if yt-dlp hits 429 or LocalBusy.
	if !needVideo && canRunEmbed {
		embedCtx := ctx
		var cancelEmbed context.CancelFunc
		if canRunEngine {
			embedCtx, cancelEmbed = context.WithTimeout(ctx, p.effectiveSupplementTimeout())
		}
		embedPost, embedErr = p.safeFetchEmbedCaptioned(embedCtx, shortcode)
		embedCtxErr := embedCtx.Err()
		if cancelEmbed != nil {
			cancelEmbed()
		}
		if ctxErr := ctx.Err(); ctxErr != nil && errors.Is(ctxErr, context.Canceled) {
			return nil, ctxErr
		}
		var rlErr *instagramRateLimitedError
		if errors.As(embedErr, &rlErr) {
			waitSec := p.cooldown.tripEmbed(p.nowTime(), rlErr.retryAfter)
			return rateLimitedEnvelope(waitSec), nil
		}
		if errors.Is(embedErr, errInstagramLoginRequired) {
			nativeLoginRequired = true
		}
		if errors.Is(embedErr, errNativeFetchPanicked) {
			embedPanicked = true
		}
		if canRunEngine && ctx.Err() == nil && errors.Is(embedCtxErr, context.DeadlineExceeded) {
			embedTimedOut = true
		}
		if embedErr == nil && embedPost != nil && len(embedPost.Items) > 0 && embedPost.FromContextJSON {
			if !embedPost.hasVideo() || !canRunEngine {
				if env := p.buildNativeEnvelope(ctx, embedPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
					return env, nil
				}
			}
		}
	}

	// yt-dlp stage: runs first on /reel/ & /tv/, and runs on /p/ when embed had video,
	// lacked contextJSON, failed (non-429), or was skipped due to embed cooldown.
	if canRunEngine {
		info, err := p.engine.Extract(ctx, canonicalURL)
		if err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil && errors.Is(ctxErr, context.Canceled) {
				return nil, ctxErr
			}
			var engineErr *ytengine.Error
			if errors.As(err, &engineErr) {
				if engineErr.LocalBusy {
					// Never trip upstream API cooldown on local slot pressure.
					if !needVideo && embedErr == nil && embedPost != nil && len(embedPost.Items) > 0 {
						if env := p.buildNativeEnvelope(ctx, embedPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
							return env, nil
						}
					}
					resp := unified.ContractError(string(engineErr.Code), engineErr.Message, engineErr.Retryable)
					if engineErr.Retryable && engineErr.RetryAfter > 0 {
						unified.Map(resp["error"])["retry_after_seconds"] = engineErr.RetryAfter
					}
					return resp, nil
				}
				if engineErr.Code == ytengine.CodeRateLimited {
					ytRateLimited = true
					ytRetryAfter = p.cooldown.tripAPI(p.nowTime(), engineErr.RetryAfter)
					apiCoolActive = true
					if !needVideo {
						if embedErr == nil && embedPost != nil && len(embedPost.Items) > 0 {
							if env := p.buildNativeEnvelope(ctx, embedPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
								return env, nil
							}
						}
						return rateLimitedEnvelope(ytRetryAfter), nil
					}
				}
			}
			ytErr = err
		} else {
			ytengine.PopulateMissingMP4Sizes(ctx, info, p.sizeProber, opts)
			// Isolate Stage 1 AdaptInfo's FailureReason sideband so falling back to
			// native fetch can never leak a stale reason onto the request context.
			adaptCtx, adaptReason := unified.WithFailureReasonTracker(ctx)
			adaptOpts := opts
			adaptOpts.Context = adaptCtx
			adapted := ytengine.AdaptInfo(info, adaptOpts, now)
			if unified.Str(adapted["code"]) == "OK" {
				if !needVideo && embedErr == nil && embedPost != nil && len(embedPost.Items) > 1 {
					ytItems := unified.Slice(unified.Map(adapted["data"])["items"])
					if len(ytItems) < maxCarouselEntries && (embedPost.hasImage() || len(embedPost.Items) > len(ytItems)) {
						if merged := p.buildNativeEnvelopeWithYTVideos(ctx, embedPost, ytItems, shortcode, source, now); unified.Str(merged["code"]) == "OK" {
							return merged, nil
						}
					}
				}
				return adapted, nil
			}
			ytAdapted = adapted
			ytAdaptedReason = adaptReason()
			if !fetcherReady {
				unified.MarkFailureReason(ctx, ytAdaptedReason)
				return ytAdapted, nil
			}
		}
	}

	// Native fallback / completion stage when yt-dlp did not return an OK envelope.
	if fetcherReady {
		if !needVideo {
			// /p/ already ran embed above; if it succeeded with contextJSON (e.g., mixed
			// carousel where yt-dlp returned CONTENT_UNAVAILABLE), use it without GraphQL.
			if embedErr == nil && embedPost != nil && len(embedPost.Items) > 0 && embedPost.FromContextJSON {
				if env := p.buildNativeEnvelope(ctx, embedPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
					return env, nil
				}
			}
			// If the bounded 3s pre-yt-dlp embed probe timed out and yt-dlp did not yield
			// a video, retry embed once with the full request timeout before giving up.
			if embedTimedOut && !embedPanicked && !embedCoolActive && ctx.Err() == nil {
				embedPost, embedErr = p.safeFetchEmbedCaptioned(ctx, shortcode)
				if ctxErr := ctx.Err(); ctxErr != nil && errors.Is(ctxErr, context.Canceled) {
					return nil, ctxErr
				}
				var rlErr *instagramRateLimitedError
				if errors.As(embedErr, &rlErr) {
					waitSec := p.cooldown.tripEmbed(p.nowTime(), rlErr.retryAfter)
					return rateLimitedEnvelope(waitSec), nil
				}
				if errors.Is(embedErr, errInstagramLoginRequired) {
					nativeLoginRequired = true
				}
				if errors.Is(embedErr, errNativeFetchPanicked) {
					embedPanicked = true
				}
				if embedErr == nil && embedPost != nil && len(embedPost.Items) > 0 && embedPost.FromContextJSON {
					if env := p.buildNativeEnvelope(ctx, embedPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
						return env, nil
					}
				}
			}
		} else if canRunEmbed {
			// Path B (/reel/ & /tv/): run Captioned Embed after yt-dlp failed or while
			// API cooldown is active. Embed uses a separate Instagram rate-limit bucket
			// and can still recover playable MP4s when yt-dlp/GraphQL are 429-throttled.
			embedPost, embedErr = p.safeFetchEmbedCaptioned(ctx, shortcode)
			if ctxErr := ctx.Err(); ctxErr != nil && errors.Is(ctxErr, context.Canceled) {
				return nil, ctxErr
			}
			var rlErr *instagramRateLimitedError
			if errors.As(embedErr, &rlErr) {
				waitSec := p.cooldown.tripEmbed(p.nowTime(), rlErr.retryAfter)
				return rateLimitedEnvelope(waitSec), nil
			}
			if errors.Is(embedErr, errInstagramLoginRequired) {
				nativeLoginRequired = true
			}
			if errors.Is(embedErr, errNativeFetchPanicked) {
				embedPanicked = true
			}
			if embedErr == nil && embedPost != nil && len(embedPost.Items) > 0 && embedPost.FromContextJSON && embedPost.hasVideo() {
				if env := p.buildNativeEnvelope(ctx, embedPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
					return env, nil
				}
			}
		}

		// Tier 2: Anonymous GraphQL — ONLY invoked when neither API nor Embed hit 429
		// or is cooling down, preventing upstream rate-limit amplification.
		if !embedPanicked && !apiCoolActive && !embedCoolActive && !ytRateLimited && ctx.Err() == nil {
			gqlPost, gqlErr := p.safeFetchAnonymousGraphQL(ctx, shortcode)
			if ctxErr := ctx.Err(); ctxErr != nil && errors.Is(ctxErr, context.Canceled) {
				return nil, ctxErr
			}
			var rlErr *instagramRateLimitedError
			if errors.As(gqlErr, &rlErr) {
				waitSec := p.cooldown.tripAPI(p.nowTime(), rlErr.retryAfter)
				if embedErr == nil && embedPost != nil && len(embedPost.Items) > 0 && (!needVideo || embedPost.hasVideo()) {
					if env := p.buildNativeEnvelope(ctx, embedPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
						return env, nil
					}
				}
				return rateLimitedEnvelope(waitSec), nil
			}
			if errors.Is(gqlErr, errInstagramLoginRequired) {
				nativeLoginRequired = true
			}
			if gqlErr == nil && gqlPost != nil && len(gqlPost.Items) > 0 && (!needVideo || gqlPost.hasVideo() || embedPost == nil) {
				if env := p.buildNativeEnvelope(ctx, gqlPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
					return env, nil
				}
			}
		}

		// Non-contextJSON embed fallback (e.g., direct EmbeddedMediaImage or regex video_url).
		if embedErr == nil && embedPost != nil && len(embedPost.Items) > 0 && (!needVideo || embedPost.hasVideo()) {
			if env := p.buildNativeEnvelope(ctx, embedPost, shortcode, source, now); unified.Str(env["code"]) == "OK" {
				return env, nil
			}
		}
		if ctxErr := ctx.Err(); ctxErr != nil && errors.Is(ctxErr, context.Canceled) {
			return nil, ctxErr
		}
	}

	if ytRateLimited {
		return rateLimitedEnvelope(ytRetryAfter), nil
	}
	if apiCoolActive && ytErr == nil && ytAdapted == nil && !nativeLoginRequired {
		return rateLimitedEnvelope(apiCoolRem), nil
	}

	if nativeLoginRequired || isInstagramLoginRequiredError(ytErr) {
		unified.MarkContentBoundaryFailure(ctx)
		return unified.ContractError("UPSTREAM_BLOCKED", instagramLoginBlockedMessage, false), nil
	}

	if ytErr != nil {
		var engineErr *ytengine.Error
		if errors.As(ytErr, &engineErr) {
			unified.MarkFailureReason(ctx, engineErr.FailureReason)
			resp := unified.ContractError(string(engineErr.Code), engineErr.Message, engineErr.Retryable)
			if engineErr.Retryable && engineErr.RetryAfter > 0 {
				unified.Map(resp["error"])["retry_after_seconds"] = engineErr.RetryAfter
			}
			return resp, nil
		}
	}
	if ytAdapted != nil && unified.Str(ytAdapted["code"]) == "UPSTREAM_BLOCKED" && ytAdaptedReason == unified.FailureReasonContentBoundary {
		unified.MarkFailureReason(ctx, ytAdaptedReason)
		return ytAdapted, nil
	}
	return unified.ContractError("UPSTREAM_UNAVAILABLE", "当前平台解析服务暂不可用，请稍后重试", true), nil
}
