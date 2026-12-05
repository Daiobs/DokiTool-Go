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
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// EJSModePool runs Solve() through a bounded pool of zero-permission
	// persistent Deno workers with exclusive per-request checkout, while keeping
	// low-frequency PreprocessPlayer / PreprocessAndProbePlayer strictly in oneshot.
	EJSModePool = "pool"
	// EJSModeOneshot forces every Solve() call to spawn an ephemeral Deno process.
	EJSModeOneshot = "oneshot"

	defaultEJSPoolWarmIdle     = 1
	defaultEJSPoolBurstIdleTTL = 2 * time.Minute
	defaultEJSPoolMaxCompiles  = 20
	defaultEJSPoolMaxRequests  = 500
	defaultEJSPoolCacheN       = 2
	maxEJSPoolFrameBytes       = maxEJSStdoutBytes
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
  if (_cache.size >= _cacheMax) {
    const oldest = _cache.keys().next().value;
    _cache.delete(oldest);
  }
  _cache.set(key, res);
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
        const data = {};
        for (const ch of req.challenges) {
          data[ch] = fn(ch);
        }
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
	stdin     io.WriteCloser
	stdout    *bufio.Reader
	stdoutRaw io.ReadCloser
	stderr    *syncLimitedBuffer
	prefix    string
	nextReqID uint64
	compiles  int
	requests  int
	knownKeys []string
	cacheN    int
	lastUsed  time.Time
	closeOnce sync.Once
	waitDone  chan struct{}
}

func (w *ejsPoolWorker) hasKey(key string) bool {
	return slices.Contains(w.knownKeys, key)
}

func (w *ejsPoolWorker) rememberKey(key string) {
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
		if w.stdin != nil {
			_ = w.stdin.Close()
		}
		if w.stdoutRaw != nil {
			_ = w.stdoutRaw.Close()
		}
		killWorkerProcessGroup(w.cmd)
		if w.waitDone != nil {
			select {
			case <-w.waitDone:
			case <-time.After(2 * time.Second):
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
	burstIdleTTL time.Duration
	maxCompiles  int
	maxRequests  int
	cacheN       int

	mu          sync.Mutex
	closed      bool
	idle        []*ejsPoolWorker
	reaperTimer *time.Timer
}

func newEJSWorkerPool(denoPath string) *ejsWorkerPool {
	return &ejsWorkerPool{
		denoPath:     denoPath,
		warmIdle:     defaultEJSPoolWarmIdle,
		burstIdleTTL: defaultEJSPoolBurstIdleTTL,
		maxCompiles:  defaultEJSPoolMaxCompiles,
		maxRequests:  defaultEJSPoolMaxRequests,
		cacheN:       defaultEJSPoolCacheN,
	}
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

	args := append(denoZeroPermissionRunArgs(), dataURL)
	cmd := exec.Command(p.denoPath, args...)
	cmd.Env = denoSandboxEnv()
	configureWorkerProcAttr(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("ejs worker stdin pipe: %w", err)
	}
	stdoutRaw, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("ejs worker stdout pipe: %w", err)
	}
	stderr := &syncLimitedBuffer{buf: limitedBuffer{max: maxEJSStderrBytes}}
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdoutRaw.Close()
		return nil, fmt.Errorf("start ejs pool worker: %w", err)
	}

	waitDone := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(waitDone)
	}()

	return &ejsPoolWorker{
		cmd:       cmd,
		stdin:     stdin,
		stdout:    bufio.NewReaderSize(stdoutRaw, 64<<10),
		stdoutRaw: stdoutRaw,
		stderr:    stderr,
		prefix:    "DOKI:" + nonce + ":",
		cacheN:    p.cacheN,
		lastUsed:  time.Now(),
		waitDone:  waitDone,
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
		// Prefer a warm worker that already compiled this player key; else take MRU.
		pickIdx := len(p.idle) - 1
		for i := len(p.idle) - 1; i >= 0; i-- {
			if p.idle[i].hasKey(key) {
				pickIdx = i
				break
			}
		}
		worker = p.idle[pickIdx]
		p.idle = append(p.idle[:pickIdx], p.idle[pickIdx+1:]...)
		fromIdle = true
	}
	p.mu.Unlock()

	for _, w := range expired {
		w.destroy()
	}
	if worker != nil {
		return worker, true, nil
	}
	w, err := p.spawnWorker()
	if err != nil {
		return nil, false, err
	}
	return w, false, nil
}

func (p *ejsWorkerPool) checkin(w *ejsPoolWorker, healthy bool) {
	if w == nil {
		return
	}
	if !healthy || w.compiles >= p.maxCompiles || w.requests >= p.maxRequests {
		w.destroy()
		return
	}
	now := time.Now()
	w.lastUsed = now

	var toDestroy []*ejsPoolWorker
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		w.destroy()
		return
	}
	p.idle = append(p.idle, w)
	toDestroy = p.evictExpiredBurstLocked(now)
	p.scheduleBurstReaperLocked()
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
			continue
		}
		kept = append(kept, w)
	}
	p.idle = kept
	return expired
}

func (p *ejsWorkerPool) scheduleBurstReaperLocked() {
	if p.closed || len(p.idle) <= p.warmIdle || p.burstIdleTTL <= 0 {
		if p.reaperTimer != nil {
			p.reaperTimer.Stop()
			p.reaperTimer = nil
		}
		return
	}
	if p.reaperTimer != nil {
		return
	}
	p.reaperTimer = time.AfterFunc(p.burstIdleTTL, func() {
		var expired []*ejsPoolWorker
		p.mu.Lock()
		p.reaperTimer = nil
		if !p.closed {
			expired = p.evictExpiredBurstLocked(time.Now())
			p.scheduleBurstReaperLocked()
		}
		p.mu.Unlock()
		for _, w := range expired {
			w.destroy()
		}
	})
}

func (p *ejsWorkerPool) solve(ctx context.Context, key, preprocessedPlayerJS string, reqs []ejsRequestItem) (*ejsOutputPayload, error) {
	for attempt := 0; attempt < 2; attempt++ {
		w, fromIdle, err := p.checkout(key)
		if err != nil {
			return nil, err
		}
		resp, err := w.exchange(ctx, key, preprocessedPlayerJS, reqs)
		if err != nil {
			w.destroy()
			// Retry at most once ONLY when an idle worker died silently before
			// responding and caller context is still alive.
			if attempt == 0 && fromIdle && ctx.Err() == nil && errors.Is(err, errWorkerStaleEOF) {
				continue
			}
			return nil, err
		}
		// Any per-item JS error inside responses also retires the worker fail-closed
		// so a poisoned/partially mutated player state is never reused.
		healthy := true
		for _, r := range resp.Responses {
			if r.Type != "result" {
				healthy = false
				break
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
	}
	idle := p.idle
	p.idle = nil
	p.mu.Unlock()

	for _, w := range idle {
		w.destroy()
	}
}
