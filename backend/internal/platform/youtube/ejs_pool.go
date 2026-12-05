package youtube

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	apitelemetry "github.com/Brilliant666/DokiTool-Go/backend/internal/telemetry"
)

const (
	// EJSModePool runs Solve() through a bounded pool of zero-permission
	// persistent Deno workers with exclusive per-request checkout, while keeping
	// low-frequency PreprocessPlayer / PreprocessAndProbePlayer strictly in oneshot.
	//
	// Execution-model boundary vs EJSModeOneshot:
	//   - Each worker compiles at most one player key (maxCompiles=1, cacheN=1),
	//     eliminating cross-version / cross-variant globalThis contamination.
	//   - Within the same player key, a worker reuses its compiled closure and V8
	//     globalThis across up to maxRequests (500) solves rather than creating a
	//     fresh V8 isolate per call. This relies on same-player n/sig transforms
	//     being pure deterministic functions (the same invariant assumed by
	//     ChallengeLRU and browser player reuse). Any JS exception, empty/missing
	//     challenge output, protocol violation, or timeout immediately retires the
	//     worker fail-closed; operators can switch back to full per-call isolate
	//     isolation without code changes via DOKITOOL_EJS_MODE=oneshot.
	EJSModePool = "pool"
	// EJSModeOneshot forces every Solve() call to spawn an ephemeral Deno process.
	EJSModeOneshot = "oneshot"

	defaultEJSPoolWarmIdle     = 1
	defaultEJSPoolBurstIdleTTL = 2 * time.Minute
	// Each persistent worker compiles at most one preprocessed player into its
	// V8 isolate so globalThis/_yt_player state can never leak across player
	// versions or variants.
	defaultEJSPoolMaxCompiles = 1
	defaultEJSPoolMaxRequests = 500
	defaultEJSPoolCacheN      = 1
	maxEJSPoolFrameBytes      = maxEJSStdoutBytes
)

// ejsWorkerBootstrapTemplate runs inside zero-permission `deno run` via a tiny
// data:text/javascript;base64 URL (~1.8 KiB, well under OS MAX_ARG_STRLEN).
// It retains at most cacheN compiled preprocessed-player solvers in a bounded
// Map LRU, silences console noise, frames every response with a per-worker
// random nonce prefix, and exits fail-closed on any framing or compilation error.
const ejsWorkerBootstrapTemplate = `"use strict";
const _prefix = "DOKI:__NONCE__:";
const _cacheMax = __CACHE_N__;
const _enc = new TextEncoder();
const _dec = new TextDecoder();
const _write = (obj) => {
  const bytes = _enc.encode(_prefix + JSON.stringify(obj) + "\n");
  let off = 0;
  while (off < bytes.length) {
    off += Deno.stdout.writeSync(bytes.subarray(off));
  }
};
const _noop = () => {};
console.log = _noop;
console.info = _noop;
console.warn = _noop;
console.debug = _noop;
const _cache = new Map();
function _getSolver(key, code) {
  if (_cache.has(key)) {
    const hit = _cache.get(key);
    _cache.delete(key);
    _cache.set(key, hit);
    return { solver: hit, compiled: false };
  }
  if (typeof code !== "string" || !code) {
    throw new Error("missing preprocessed_player for uncached key");
  }
  const res = { n: null, sig: null };
  Function("_result", code)(res);
  if (_cacheMax > 0) {
    if (_cache.size >= _cacheMax) {
      const oldest = _cache.keys().next().value;
      _cache.delete(oldest);
    }
    _cache.set(key, res);
  }
  return { solver: res, compiled: true };
}
const _reader = Deno.stdin.readable.getReader();
let _buf = "";
const _handleLine = (line) => {
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (e) {
    _write({ id: 0, type: "error", error: String(e) });
    Deno.exit(1);
  }
  const id = msg && typeof msg.id === "number" ? msg.id : 0;
  try {
    const { solver, compiled } = _getSolver(msg.key, msg.preprocessed_player);
    const reqs = Array.isArray(msg.requests) ? msg.requests : [];
    const responses = reqs.map((req) => {
      if (req.type !== "n" && req.type !== "sig") {
        return { type: "error", error: "Unknown request type: " + req.type };
      }
      const fn = solver[req.type];
      if (!fn) {
        return { type: "error", error: "Failed to extract " + req.type + " function" };
      }
      try {
        const data = Object.fromEntries(req.challenges.map((ch) => [ch, fn(ch)]));
        return { type: "result", data };
      } catch (e) {
        return { type: "error", error: e instanceof Error ? (e.message + "\n" + e.stack) : String(e) };
      }
    });
    _write({ id, type: "result", responses, compiled });
  } catch (e) {
    _write({ id, type: "error", error: e instanceof Error ? (e.message + "\n" + e.stack) : String(e) });
    Deno.exit(1);
  }
};
while (true) {
  const { value, done } = await _reader.read();
  if (value) {
    _buf += _dec.decode(value, { stream: true });
    let nl;
    while ((nl = _buf.indexOf("\n")) !== -1) {
      const line = _buf.slice(0, nl);
      _buf = _buf.slice(nl + 1);
      _handleLine(line);
    }
  }
  if (done) {
    _buf += _dec.decode();
    if (_buf.trim()) _handleLine(_buf);
    break;
  }
}
`

type ejsPoolRequest struct {
	ID                 uint64           `json:"id"`
	Key                string           `json:"key"`
	PreprocessedPlayer string           `json:"preprocessed_player,omitempty"`
	Requests           []ejsRequestItem `json:"requests"`
}

type ejsPoolResponse struct {
	ID        uint64            `json:"id"`
	Type      string            `json:"type"`
	Responses []ejsResponseItem `json:"responses"`
	Compiled  bool              `json:"compiled,omitempty"`
	Error     string            `json:"error,omitempty"`
}

type syncLimitedBuffer struct {
	mu  sync.Mutex
	buf limitedBuffer
}

func (b *syncLimitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncLimitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.buf.String()
}

type ejsPoolWorker struct {
	cmd       *exec.Cmd
	stdin     *os.File
	stdout    *bufio.Reader
	stdoutRaw *os.File
	stderr    *syncLimitedBuffer
	prefix    string
	nextReqID uint64
	compiles  int
	requests  int
	knownKeys []string
	cacheN    int
	lastUsed  time.Time
	closeOnce sync.Once
}

func (w *ejsPoolWorker) hasKey(key string) bool {
	return slices.Contains(w.knownKeys, key)
}

func (w *ejsPoolWorker) rememberKey(key string) {
	if w.cacheN <= 0 {
		return
	}
	if idx := slices.Index(w.knownKeys, key); idx >= 0 {
		w.knownKeys = append(w.knownKeys[:idx], w.knownKeys[idx+1:]...)
		w.knownKeys = append(w.knownKeys, key)
		return
	}
	if len(w.knownKeys) >= w.cacheN && len(w.knownKeys) > 0 {
		w.knownKeys = w.knownKeys[1:]
	}
	w.knownKeys = append(w.knownKeys, key)
}

func (w *ejsPoolWorker) destroy() {
	if w == nil {
		return
	}
	w.closeOnce.Do(func() {
		// Kill the process group BEFORE reaping with cmd.Wait() so the child PID
		// cannot have been reused by the OS when SIGKILL is sent to -pid.
		killWorkerProcessGroup(w.cmd)
		if w.stdin != nil {
			_ = w.stdin.Close()
		}
		if w.stdoutRaw != nil {
			_ = w.stdoutRaw.Close()
		}
		if w.cmd != nil && w.cmd.Process != nil {
			waitDone := make(chan struct{})
			go func() {
				_ = w.cmd.Wait()
				close(waitDone)
			}()
			waitTimer := time.NewTimer(2 * time.Second)
			defer waitTimer.Stop()
			select {
			case <-waitDone:
			case <-waitTimer.C:
			}
		}
	})
}

var errWorkerStaleEOF = errors.New("ejs pool worker exited before responding")

func (w *ejsPoolWorker) exchange(ctx context.Context, key, preprocessedPlayerJS string, reqs []ejsRequestItem) (*ejsPoolResponse, error) {
	w.nextReqID++
	reqID := w.nextReqID

	sendCode := ""
	if !w.hasKey(key) {
		sendCode = preprocessedPlayerJS
	}
	frame, err := json.Marshal(ejsPoolRequest{
		ID:                 reqID,
		Key:                key,
		PreprocessedPlayer: sendCode,
		Requests:           reqs,
	})
	if err != nil {
		return nil, err
	}
	frame = append(frame, '\n')

	type ioResult struct {
		line []byte
		err  error
	}
	resCh := make(chan ioResult, 1)
	go func() {
		if _, wErr := w.stdin.Write(frame); wErr != nil {
			resCh <- ioResult{err: fmt.Errorf("%w: write stdin: %v", errWorkerStaleEOF, wErr)}
			return
		}
		line, rErr := readBoundedLine(w.stdout, maxEJSPoolFrameBytes)
		if rErr != nil {
			if errors.Is(rErr, io.EOF) || errors.Is(rErr, io.ErrUnexpectedEOF) {
				resCh <- ioResult{err: fmt.Errorf("%w: %v", errWorkerStaleEOF, rErr)}
				return
			}
			resCh <- ioResult{err: rErr}
			return
		}
		resCh <- ioResult{line: line}
	}()

	var res ioResult
	select {
	case res = <-resCh:
	case <-ctx.Done():
		// Forcefully SIGKILL the worker process group immediately so synchronous
		// infinite loops cannot hang the slot or outlive the timeout.
		w.destroy()
		<-resCh
		return nil, fmt.Errorf("ejs sandbox execution failed: %w", ctx.Err())
	}

	if res.err != nil {
		w.destroy()
		errText := strings.TrimSpace(w.stderr.String())
		if errText != "" {
			return nil, fmt.Errorf("ejs sandbox execution failed: %w (%s)", res.err, errText)
		}
		return nil, fmt.Errorf("ejs sandbox execution failed: %w", res.err)
	}

	rawLine := bytes.TrimRight(res.line, "\r\n")
	if !bytes.HasPrefix(rawLine, []byte(w.prefix)) {
		w.destroy()
		return nil, errors.New("ejs pool worker protocol framing violation")
	}
	payload := rawLine[len(w.prefix):]
	var out ejsPoolResponse
	if err := json.Unmarshal(payload, &out); err != nil {
		w.destroy()
		return nil, fmt.Errorf("invalid ejs output json: %w", err)
	}
	if out.ID != reqID {
		w.destroy()
		return nil, fmt.Errorf("ejs pool worker response id mismatch: got %d, want %d", out.ID, reqID)
	}
	if out.Type != "result" {
		w.destroy()
		return nil, fmt.Errorf("ejs returned error: %s", out.Error)
	}
	w.requests++
	if out.Compiled {
		w.compiles++
	}
	w.rememberKey(key)
	w.lastUsed = time.Now()
	return &out, nil
}

func readBoundedLine(r *bufio.Reader, maxBytes int64) ([]byte, error) {
	var out bytes.Buffer
	for {
		chunk, isPrefix, err := r.ReadLine()
		if err != nil {
			if errors.Is(err, io.EOF) && out.Len() == 0 {
				return nil, io.EOF
			}
			return nil, err
		}
		if int64(out.Len()+len(chunk)) > maxBytes {
			return nil, errors.New("ejs sandbox stdout exceeded limit")
		}
		out.Write(chunk)
		if !isPrefix {
			return out.Bytes(), nil
		}
	}
}

type ejsWorkerPool struct {
	denoPath     string
	warmIdle     int
	maxIdle      int
	burstIdleTTL time.Duration
	maxCompiles  int
	maxRequests  int
	cacheN       int

	mu             sync.Mutex
	closed         bool
	idle           []*ejsPoolWorker
	active         map[*ejsPoolWorker]struct{}
	spawning       int
	reaperTimer    *time.Timer
	reaperDeadline time.Time
	reaperGen      uint64

	poolWarmHits       atomic.Uint64
	poolCompiles       atomic.Uint64
	coldSpawns         atomic.Uint64
	staleEOFRetries    atomic.Uint64
	recycleMaxRequests atomic.Uint64
	recycleUnhealthy   atomic.Uint64
	recycleStaleEOF    atomic.Uint64
	recycleBurstIdle   atomic.Uint64
	recycleRollover    atomic.Uint64
	recycleTimeoutKill atomic.Uint64
}

func newEJSWorkerPool(denoPath string, maxIdle int) *ejsWorkerPool {
	if maxIdle < defaultEJSPoolWarmIdle {
		maxIdle = defaultEJSPoolWarmIdle
	}
	return &ejsWorkerPool{
		denoPath:     denoPath,
		warmIdle:     defaultEJSPoolWarmIdle,
		maxIdle:      maxIdle,
		burstIdleTTL: defaultEJSPoolBurstIdleTTL,
		maxCompiles:  defaultEJSPoolMaxCompiles,
		maxRequests:  defaultEJSPoolMaxRequests,
		cacheN:       defaultEJSPoolCacheN,
		active:       make(map[*ejsPoolWorker]struct{}),
	}
}

func (p *ejsWorkerPool) effectiveMaxIdleLocked() int {
	limit := p.maxIdle
	if limit < p.warmIdle {
		limit = p.warmIdle
	}
	if limit < 1 {
		limit = 1
	}
	return limit
}

func (p *ejsWorkerPool) setMaxIdle(limit int) {
	if p == nil {
		return
	}
	if limit < 1 {
		limit = 1
	}
	now := time.Now()
	var evicted []*ejsPoolWorker
	p.mu.Lock()
	p.maxIdle = limit
	if !p.closed {
		evicted = p.trimExcessIdleLocked()
		p.scheduleBurstReaperLocked(now)
	}
	p.mu.Unlock()
	for _, w := range evicted {
		w.destroy()
	}
}

func (p *ejsWorkerPool) trimExcessIdleLocked() []*ejsPoolWorker {
	limit := p.effectiveMaxIdleLocked()
	allowedIdle := limit - len(p.active) - p.spawning
	if allowedIdle < 0 {
		allowedIdle = 0
	}
	if len(p.idle) <= allowedIdle {
		return nil
	}
	excess := len(p.idle) - allowedIdle
	evicted := append([]*ejsPoolWorker(nil), p.idle[:excess]...)
	p.idle = append(p.idle[:0], p.idle[excess:]...)
	return evicted
}

func (p *ejsWorkerPool) spawnWorker() (*ejsPoolWorker, error) {
	var nonceBytes [16]byte
	if _, err := rand.Read(nonceBytes[:]); err != nil {
		return nil, fmt.Errorf("generate ejs worker nonce: %w", err)
	}
	nonce := hex.EncodeToString(nonceBytes[:])
	src := strings.ReplaceAll(ejsWorkerBootstrapTemplate, "__NONCE__", nonce)
	src = strings.ReplaceAll(src, "__CACHE_N__", fmt.Sprintf("%d", p.cacheN))
	dataURL := "data:text/javascript;base64," + base64.StdEncoding.EncodeToString([]byte(src))

	// Use explicit os.Pipe pairs owned by ejsPoolWorker instead of cmd.StdoutPipe
	// so cmd.Wait() never closes the read end before buffered frames are drained.
	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		return nil, fmt.Errorf("ejs worker stdin pipe: %w", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		return nil, fmt.Errorf("ejs worker stdout pipe: %w", err)
	}

	args := append(denoZeroPermissionRunArgs(), dataURL)
	cmd := exec.Command(p.denoPath, args...)
	cmd.Env = denoSandboxEnv()
	configureWorkerProcAttr(cmd)
	cmd.Stdin = stdinR
	cmd.Stdout = stdoutW
	stderr := &syncLimitedBuffer{buf: limitedBuffer{max: maxEJSStderrBytes}}
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return nil, fmt.Errorf("start ejs pool worker: %w", err)
	}
	_ = stdinR.Close()
	_ = stdoutW.Close()

	return &ejsPoolWorker{
		cmd:       cmd,
		stdin:     stdinW,
		stdout:    bufio.NewReaderSize(stdoutR, 64<<10),
		stdoutRaw: stdoutR,
		stderr:    stderr,
		prefix:    "DOKI:" + nonce + ":",
		cacheN:    p.cacheN,
		lastUsed:  time.Now(),
	}, nil
}

func (p *ejsWorkerPool) checkout(key string) (worker *ejsPoolWorker, fromIdle bool, err error) {
	now := time.Now()
	var expired []*ejsPoolWorker

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, false, errors.New("ejs worker pool is closed")
	}
	expired = p.evictExpiredBurstLocked(now)
	if len(p.idle) > 0 {
		// Prefer a warm worker that already compiled this exact player key; only
		// fall back to an idle worker with remaining compile budget so a worker
		// pinned to another player (maxCompiles=1) never suffers globalThis pollution.
		pickIdx := -1
		for i := len(p.idle) - 1; i >= 0; i-- {
			if p.idle[i].hasKey(key) {
				pickIdx = i
				break
			}
			if pickIdx < 0 && p.idle[i].compiles < p.maxCompiles {
				pickIdx = i
			}
		}
		if pickIdx >= 0 {
			worker = p.idle[pickIdx]
			p.idle = append(p.idle[:pickIdx], p.idle[pickIdx+1:]...)
			p.active[worker] = struct{}{}
			fromIdle = true
		}
	}
	if worker == nil {
		// Reserve a spawning slot and reclaim enough mismatched idle workers so
		// total live + spawning workers never exceeds effectiveMaxIdleLocked()
		// during player version rollovers or key churn.
		limit := p.effectiveMaxIdleLocked()
		for len(p.idle) > 0 && len(p.idle)+len(p.active)+p.spawning >= limit {
			expired = append(expired, p.idle[0])
			p.idle = append(p.idle[:0], p.idle[1:]...)
			p.recycleRollover.Add(1)
		}
		p.spawning++
	}
	p.scheduleBurstReaperLocked(now)
	p.mu.Unlock()

	for _, w := range expired {
		w.destroy()
	}
	if worker != nil {
		return worker, true, nil
	}
	w, err := p.spawnWorker()
	if err != nil {
		p.mu.Lock()
		p.spawning--
		p.mu.Unlock()
		return nil, false, err
	}
	p.mu.Lock()
	p.spawning--
	if p.closed {
		p.mu.Unlock()
		w.destroy()
		return nil, false, errors.New("ejs worker pool is closed")
	}
	p.active[w] = struct{}{}
	p.mu.Unlock()
	p.coldSpawns.Add(1)
	return w, false, nil
}

func (p *ejsWorkerPool) discard(w *ejsPoolWorker) {
	if w == nil {
		return
	}
	p.mu.Lock()
	delete(p.active, w)
	p.mu.Unlock()
	w.destroy()
}

func (p *ejsWorkerPool) checkin(w *ejsPoolWorker, healthy bool) {
	if w == nil {
		return
	}
	now := time.Now()
	w.lastUsed = now

	var toDestroy []*ejsPoolWorker
	p.mu.Lock()
	delete(p.active, w)
	if p.closed || !healthy || w.compiles > p.maxCompiles || w.requests >= p.maxRequests {
		if !p.closed {
			if !healthy {
				p.recycleUnhealthy.Add(1)
			} else if w.requests >= p.maxRequests {
				p.recycleMaxRequests.Add(1)
			} else if w.compiles > p.maxCompiles {
				p.recycleRollover.Add(1)
			}
		}
		p.mu.Unlock()
		w.destroy()
		return
	}
	p.idle = append(p.idle, w)
	toDestroy = p.evictExpiredBurstLocked(now)
	if trimmed := p.trimExcessIdleLocked(); len(trimmed) > 0 {
		toDestroy = append(toDestroy, trimmed...)
	}
	p.scheduleBurstReaperLocked(now)
	p.mu.Unlock()

	for _, dead := range toDestroy {
		dead.destroy()
	}
}

func (p *ejsWorkerPool) evictExpiredBurstLocked(now time.Time) []*ejsPoolWorker {
	if len(p.idle) <= p.warmIdle || p.burstIdleTTL <= 0 {
		return nil
	}
	// p.idle is ordered oldest-first; keep at least p.warmIdle MRU workers alive,
	// and evict any older burst workers past burstIdleTTL.
	var expired []*ejsPoolWorker
	kept := p.idle[:0]
	for i, w := range p.idle {
		remainingAfter := len(p.idle) - i
		if remainingAfter > p.warmIdle && now.Sub(w.lastUsed) >= p.burstIdleTTL {
			expired = append(expired, w)
			p.recycleBurstIdle.Add(1)
			continue
		}
		kept = append(kept, w)
	}
	p.idle = kept
	return expired
}

func (p *ejsWorkerPool) scheduleBurstReaperLocked(now time.Time) {
	if p.closed || len(p.idle) <= p.warmIdle || p.burstIdleTTL <= 0 {
		if p.reaperTimer != nil {
			p.reaperTimer.Stop()
			p.reaperTimer = nil
			p.reaperDeadline = time.Time{}
			p.reaperGen++
		}
		return
	}
	// Schedule for the exact expiry of the oldest burst worker (p.idle[0]) so
	// burst workers never linger up to 2x burstIdleTTL after partial churn.
	wantDeadline := p.idle[0].lastUsed.Add(p.burstIdleTTL)
	if p.reaperTimer != nil && !p.reaperDeadline.After(wantDeadline) {
		return
	}
	if p.reaperTimer != nil {
		p.reaperTimer.Stop()
	}
	delay := wantDeadline.Sub(now)
	if delay < time.Millisecond {
		delay = time.Millisecond
	}
	p.reaperGen++
	gen := p.reaperGen
	p.reaperDeadline = wantDeadline
	p.reaperTimer = time.AfterFunc(delay, func() {
		var expired []*ejsPoolWorker
		fireNow := time.Now()
		p.mu.Lock()
		if p.closed || p.reaperGen != gen {
			p.mu.Unlock()
			return
		}
		p.reaperTimer = nil
		p.reaperDeadline = time.Time{}
		expired = p.evictExpiredBurstLocked(fireNow)
		p.scheduleBurstReaperLocked(fireNow)
		p.mu.Unlock()
		for _, w := range expired {
			w.destroy()
		}
	})
}

func (p *ejsWorkerPool) isClosed() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closed
}

func (p *ejsWorkerPool) solve(ctx context.Context, key, preprocessedPlayerJS string, reqs []ejsRequestItem) (*ejsOutputPayload, error) {
	for attempt := 0; attempt < 2; attempt++ {
		w, fromIdle, err := p.checkout(key)
		if err != nil {
			return nil, err
		}
		resp, err := w.exchange(ctx, key, preprocessedPlayerJS, reqs)
		if err != nil {
			p.discard(w)
			if ctx.Err() != nil {
				p.recycleTimeoutKill.Add(1)
			} else if errors.Is(err, errWorkerStaleEOF) {
				p.recycleStaleEOF.Add(1)
			} else {
				p.recycleUnhealthy.Add(1)
			}
			// Retry at most once ONLY when an idle worker died silently before
			// responding and caller context + pool are still alive.
			if attempt == 0 && fromIdle && ctx.Err() == nil && !p.isClosed() && errors.Is(err, errWorkerStaleEOF) {
				p.staleEOFRetries.Add(1)
				continue
			}
			return nil, err
		}
		if resp.Compiled {
			p.poolCompiles.Add(1)
		} else {
			p.poolWarmHits.Add(1)
		}
		// Any response count mismatch, per-item JS error, or empty/missing
		// challenge output retires the worker fail-closed so a poisoned or
		// silently degraded player state is never returned to the idle pool.
		healthy := len(resp.Responses) == len(reqs)
		for i := 0; healthy && i < len(reqs); i++ {
			r := resp.Responses[i]
			if r.Type != "result" {
				healthy = false
				break
			}
			for _, ch := range reqs[i].Challenges {
				if strings.TrimSpace(r.Data[ch]) == "" {
					healthy = false
					break
				}
			}
		}
		p.checkin(w, healthy)
		return &ejsOutputPayload{
			Type:      resp.Type,
			Responses: resp.Responses,
		}, nil
	}
	return nil, errors.New("ejs pool worker unavailable")
}

func (p *ejsWorkerPool) idleCount() int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.idle)
}

func (p *ejsWorkerPool) stats() apitelemetry.EJSPoolStats {
	if p == nil {
		return apitelemetry.EJSPoolStats{Mode: EJSModeOneshot}
	}
	p.mu.Lock()
	maxWorkers := p.effectiveMaxIdleLocked()
	activeWorkers := len(p.active)
	idleWorkers := len(p.idle)
	spawningWorkers := p.spawning
	p.mu.Unlock()
	return apitelemetry.EJSPoolStats{
		Mode:            EJSModePool,
		MaxWorkers:      maxWorkers,
		ActiveWorkers:   activeWorkers,
		IdleWorkers:     idleWorkers,
		SpawningWorkers: spawningWorkers,
		PoolWarmHits:    p.poolWarmHits.Load(),
		PoolCompiles:    p.poolCompiles.Load(),
		ColdSpawns:      p.coldSpawns.Load(),
		StaleEOFRetries: p.staleEOFRetries.Load(),
		RecyclesByReason: apitelemetry.EJSPoolRecycleReasons{
			MaxRequests:    p.recycleMaxRequests.Load(),
			Unhealthy:      p.recycleUnhealthy.Load(),
			StaleEOF:       p.recycleStaleEOF.Load(),
			BurstIdleEvict: p.recycleBurstIdle.Load(),
			RolloverEvict:  p.recycleRollover.Load(),
			TimeoutKill:    p.recycleTimeoutKill.Load(),
		},
	}
}

func (p *ejsWorkerPool) close() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	if p.reaperTimer != nil {
		p.reaperTimer.Stop()
		p.reaperTimer = nil
		p.reaperDeadline = time.Time{}
		p.reaperGen++
	}
	toDestroy := make([]*ejsPoolWorker, 0, len(p.idle)+len(p.active))
	toDestroy = append(toDestroy, p.idle...)
	p.idle = nil
	for w := range p.active {
		toDestroy = append(toDestroy, w)
		delete(p.active, w)
	}
	p.mu.Unlock()

	for _, w := range toDestroy {
		w.destroy()
	}
}
