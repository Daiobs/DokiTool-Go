// Package youtube implements the YouTube video & Shorts parser and the
// browser-assisted YouTube context/finalize helper backed by a zero-permission
// deno + yt-dlp/ejs sandbox.
package youtube

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	apitelemetry "github.com/Brilliant666/DokiTool-Go/backend/internal/telemetry"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

// PinnedDenoVersion and PinnedEJSVersion lock the Deno runtime and yt-dlp/ejs
// solver assets corresponding to the pinned production yt-dlp release.
const (
	PinnedDenoVersion = "2.9.9"
	PinnedEJSVersion  = "0.9.0"

	OfficialEJSLibSHA256  = "e6fe4b2737342acc9d89fa5f92d396327f70e4eb440502559dd10698db4eeb92"
	OfficialEJSCoreSHA256 = "0d53402acfb7633a0cef0f7721a4c6afcaf535e69b9929b3735cd91d86b4d304"

	DefaultEJSConcurrency    = 4
	maxAllowedEJSConcurrency = 16
	DefaultEJSTimeout        = 5 * time.Second
	minEJSTimeout            = 500 * time.Millisecond
	maxEJSTimeout            = 15 * time.Second

	maxDenoBinaryBytes = 160 << 20 // 160 MiB
	maxEJSFileBytes    = 2 << 20   // 2 MiB
	maxEJSStdoutBytes  = 12 << 20  // 12 MiB (preprocessed base.js is ~3.8 MiB)
	maxEJSStderrBytes  = 64 << 10  // 64 KiB
)

// OfficialDenoSHA256Sums maps the SHA-256 digests of the extracted official
// Deno binaries for PinnedDenoVersion to their release asset identifiers.
var OfficialDenoSHA256Sums = map[string]string{
	"db2a5857522380eb5181819a52be76d0d2dec03145873e0da95a322bf9ebd730": "deno-x86_64-unknown-linux-gnu",
	"f09244447cc8b457198f4979fd1533b7ad6d65816ac5260aecbe8d1d508e12a5": "deno-aarch64-unknown-linux-gnu",
	"ae2721a7c8ab143131475fe3c28f36ac8b8a0fc0570821cb441e39e2f9e7f98d": "deno-aarch64-apple-darwin",
	"020cfa102189d8da4f8d4f0b74490edec1d8211033a55af2eba144740b51a9f1": "deno-x86_64-apple-darwin",
}

// SandboxConfig configures the zero-permission Deno + yt-dlp/ejs runner.
type SandboxConfig struct {
	DenoBinary         string
	EJSDir             string
	AllowedDenoHashes  map[string]string
	ExpectedLibHash    string
	ExpectedCoreHash   string
	MaxConcurrency     int
	Timeout            time.Duration
	DisableMutualFloor bool
	Mode               string
}

// EJSSandbox executes yt-dlp/ejs inside a zero-permission Deno subprocess or
// bounded persistent zero-permission worker pool (for Solve).
type EJSSandbox struct {
	denoPath          string
	denoSHA256        string
	denoAsset         string
	libSHA256         string
	coreSHA256        string
	bundleJS          string
	slotPool          *ytengine.DynamicSlotPool
	timeout           time.Duration
	mode              string
	workerPool        *ejsWorkerPool
	oneshotSolves     atomic.Uint64
	solveLatencyNsSum atomic.Uint64
	solveLatencyNsMax atomic.Uint64
}

// StatsSnapshot returns ytengine slot pool statistics for the EJS sandbox so
// GET /api/stats ytdlp_pools.youtube_ejs observes both anonymous and owner load.
func (s *EJSSandbox) StatsSnapshot() ytengine.SlotStatsSnapshot {
	if s == nil || s.slotPool == nil {
		return ytengine.SlotStatsSnapshot{}
	}
	return ytengine.SlotStatsSnapshot{
		Enabled:          true,
		Active:           s.slotPool.Active(),
		Waiting:          s.slotPool.Waiting(),
		ConcurrencyLimit: s.slotPool.Limit(),
	}
}

// PoolStatsSnapshot returns redacted persistent-worker/oneshot EJS solver metrics.
func (s *EJSSandbox) PoolStatsSnapshot() apitelemetry.EJSPoolStats {
	if s == nil {
		return apitelemetry.EJSPoolStats{Mode: "off"}
	}
	var out apitelemetry.EJSPoolStats
	if s.workerPool != nil {
		out = s.workerPool.stats()
	} else {
		mode := s.mode
		if mode == "" {
			mode = EJSModeOneshot
		}
		out = apitelemetry.EJSPoolStats{
			Mode:       mode,
			MaxWorkers: s.slotPool.Limit(),
		}
	}
	out.OneshotSolves = s.oneshotSolves.Load()
	out.SolveLatencySumMS = s.solveLatencyNsSum.Load() / 1_000_000
	out.SolveLatencyMaxMS = s.solveLatencyNsMax.Load() / 1_000_000
	return out
}

func (s *EJSSandbox) recordSolveLatency(elapsed time.Duration) {
	if s == nil {
		return
	}
	if elapsed < 0 {
		elapsed = 0
	}
	ns := uint64(elapsed.Nanoseconds())
	s.solveLatencyNsSum.Add(ns)
	for {
		cur := s.solveLatencyNsMax.Load()
		if ns <= cur || s.solveLatencyNsMax.CompareAndSwap(cur, ns) {
			break
		}
	}
}

// NewEJSSandboxFromEnv constructs and verifies an EJSSandbox from environment variables:
//   - DOKITOOL_DENO_BINARY (required)
//   - DOKITOOL_EJS_DIR (required)
//   - DOKITOOL_EJS_CONCURRENCY (optional, default 4)
//   - DOKITOOL_EJS_TIMEOUT (optional, default 5s)
//   - DOKITOOL_EJS_MODE (optional, "pool" or "oneshot", default "pool")
func NewEJSSandboxFromEnv(getenv func(string) string) (*EJSSandbox, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	concurrency := DefaultEJSConcurrency
	if raw := strings.TrimSpace(getenv("DOKITOOL_EJS_CONCURRENCY")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > maxAllowedEJSConcurrency {
			return nil, fmt.Errorf("DOKITOOL_EJS_CONCURRENCY must be an integer in [1, %d]", maxAllowedEJSConcurrency)
		}
		concurrency = n
	}
	timeout := DefaultEJSTimeout
	if raw := strings.TrimSpace(getenv("DOKITOOL_EJS_TIMEOUT")); raw != "" {
		d, err := time.ParseDuration(raw)
		if err != nil || d < minEJSTimeout || d > maxEJSTimeout {
			return nil, fmt.Errorf("DOKITOOL_EJS_TIMEOUT must be between %s and %s", minEJSTimeout, maxEJSTimeout)
		}
		timeout = d
	}
	mode := EJSModePool
	if raw := strings.ToLower(strings.TrimSpace(getenv("DOKITOOL_EJS_MODE"))); raw != "" {
		switch raw {
		case EJSModePool, EJSModeOneshot:
			mode = raw
		default:
			return nil, fmt.Errorf("DOKITOOL_EJS_MODE must be %q or %q", EJSModePool, EJSModeOneshot)
		}
	}
	mutualFloor, err := ytengine.ParseMutualFloorEnv(getenv)
	if err != nil {
		return nil, err
	}
	return NewEJSSandbox(SandboxConfig{
		DenoBinary:         strings.TrimSpace(getenv("DOKITOOL_DENO_BINARY")),
		EJSDir:             strings.TrimSpace(getenv("DOKITOOL_EJS_DIR")),
		MaxConcurrency:     concurrency,
		Timeout:            timeout,
		DisableMutualFloor: !mutualFloor,
		Mode:               mode,
	})
}

// NewEJSSandbox verifies the Deno binary and ejs scripts against pinned SHA-256 digests.
func NewEJSSandbox(cfg SandboxConfig) (*EJSSandbox, error) {
	denoPath := strings.TrimSpace(cfg.DenoBinary)
	if denoPath == "" {
		return nil, errors.New("DOKITOOL_DENO_BINARY is not set")
	}
	absDeno, err := filepath.Abs(denoPath)
	if err != nil {
		return nil, fmt.Errorf("invalid DOKITOOL_DENO_BINARY path: %w", err)
	}
	resolvedDeno, err := filepath.EvalSymlinks(absDeno)
	if err != nil {
		return nil, fmt.Errorf("DOKITOOL_DENO_BINARY cannot be resolved: %w", err)
	}
	allowedDeno := cfg.AllowedDenoHashes
	if len(allowedDeno) == 0 {
		allowedDeno = OfficialDenoSHA256Sums
	}
	denoSum, err := verifyExecutableFileSHA256(resolvedDeno, maxDenoBinaryBytes)
	if err != nil {
		return nil, fmt.Errorf("DOKITOOL_DENO_BINARY verification failed: %w", err)
	}
	denoAsset, ok := allowedDeno[denoSum]
	if !ok {
		return nil, fmt.Errorf("DOKITOOL_DENO_BINARY sha256 %s does not match pinned deno %s digests", denoSum, PinnedDenoVersion)
	}
	if err := verifyDenoVersion(resolvedDeno, PinnedDenoVersion); err != nil {
		return nil, err
	}

	ejsDir := strings.TrimSpace(cfg.EJSDir)
	if ejsDir == "" {
		return nil, errors.New("DOKITOOL_EJS_DIR is not set")
	}
	absEJSDir, err := filepath.Abs(ejsDir)
	if err != nil {
		return nil, fmt.Errorf("invalid DOKITOOL_EJS_DIR path: %w", err)
	}
	expectedLib := strings.ToLower(strings.TrimSpace(cfg.ExpectedLibHash))
	if expectedLib == "" {
		expectedLib = OfficialEJSLibSHA256
	}
	expectedCore := strings.ToLower(strings.TrimSpace(cfg.ExpectedCoreHash))
	if expectedCore == "" {
		expectedCore = OfficialEJSCoreSHA256
	}

	libCode, libSum, err := loadVerifiedEJSAsset(absEJSDir, []string{"yt.solver.lib.min.js", "lib.min.js"}, expectedLib)
	if err != nil {
		return nil, fmt.Errorf("ejs lib verification failed: %w", err)
	}
	coreCode, coreSum, err := loadVerifiedEJSAsset(absEJSDir, []string{"yt.solver.core.min.js", "core.min.js"}, expectedCore)
	if err != nil {
		return nil, fmt.Errorf("ejs core verification failed: %w", err)
	}

	maxConc := cfg.MaxConcurrency
	if maxConc <= 0 {
		maxConc = DefaultEJSConcurrency
	}
	if maxConc > maxAllowedEJSConcurrency {
		maxConc = maxAllowedEJSConcurrency
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultEJSTimeout
	}

	mode := strings.ToLower(strings.TrimSpace(cfg.Mode))
	if mode == "" {
		mode = EJSModePool
	}
	if mode != EJSModePool && mode != EJSModeOneshot {
		return nil, fmt.Errorf("invalid ejs sandbox mode %q", cfg.Mode)
	}

	pool := ytengine.NewDynamicSlotPool(maxConc)
	if cfg.DisableMutualFloor {
		pool.SetMutualFloorEnabled(false)
	}
	// yt-dlp/ejs >= 0.9.0 bundles via esbuild, exposing lib.lib (meriyah/astring)
	// consumed through require(...) and exporting jsc.default; retain globalThis
	// fallback so synthetic test doubles using legacy globals keep working.
	const ejsBundleGlue = "\n" +
		"function require(name) {\n" +
		"  const bag = (typeof lib === \"object\" && lib !== null) ? (lib.lib ?? lib) : null;\n" +
		"  const result = bag && bag[name];\n" +
		"  if (!result) { throw new Error(\"Missing library: \" + name); }\n" +
		"  return result;\n" +
		"}\n" +
		"if (typeof lib === \"object\" && lib !== null) {\n" +
		"  Object.assign(globalThis, lib.lib ?? lib);\n" +
		"}\n" +
		"if (typeof structuredClone !== \"function\") {\n" +
		"  throw new Error(\"Missing native structuredClone runtime support\");\n" +
		"}\n"
	bundle := libCode + ejsBundleGlue + coreCode + "\n"
	sb := &EJSSandbox{
		denoPath:   resolvedDeno,
		denoSHA256: denoSum,
		denoAsset:  denoAsset,
		libSHA256:  libSum,
		coreSHA256: coreSum,
		bundleJS:   bundle,
		slotPool:   pool,
		timeout:    timeout,
		mode:       mode,
	}
	if mode == EJSModePool {
		sb.workerPool = newEJSWorkerPool(resolvedDeno, maxConc)
	}
	return sb, nil
}

// Mode returns the configured Solve execution mode ("pool" or "oneshot").
func (s *EJSSandbox) Mode() string {
	if s == nil || s.mode == "" {
		return EJSModeOneshot
	}
	return s.mode
}

// Close terminates any warm/idle persistent Deno pool workers. Safe to call
// multiple times and on nil receivers.
func (s *EJSSandbox) Close() error {
	if s == nil || s.workerPool == nil {
		return nil
	}
	s.workerPool.close()
	return nil
}

// ConcurrencyLimit returns the sandbox's active concurrency limit.
func (s *EJSSandbox) ConcurrencyLimit() int {
	if s == nil || s.slotPool == nil {
		return 0
	}
	return s.slotPool.Limit()
}

// SetConcurrencyLimit resizes the sandbox slot pool in-place (1..16) so outer
// admission and inner Deno EJS concurrency stay aligned across SIGHUP reloads.
func (s *EJSSandbox) SetConcurrencyLimit(limit int) error {
	if s == nil || s.slotPool == nil {
		return errors.New("ejs sandbox is not configured")
	}
	if limit < 1 || limit > maxAllowedEJSConcurrency {
		return fmt.Errorf("ejs concurrency limit %d must be between 1 and %d", limit, maxAllowedEJSConcurrency)
	}
	if err := s.slotPool.SetLimit(limit); err != nil {
		return err
	}
	if s.workerPool != nil {
		s.workerPool.setMaxIdle(limit)
	}
	return nil
}

// DenoSHA256 returns the verified SHA-256 hex digest of the Deno binary.
func (s *EJSSandbox) DenoSHA256() string { return s.denoSHA256 }

// DenoAsset returns the matched official Deno asset name.
func (s *EJSSandbox) DenoAsset() string { return s.denoAsset }

// LibSHA256 returns the verified SHA-256 hex digest of yt.solver.lib.min.js.
func (s *EJSSandbox) LibSHA256() string { return s.libSHA256 }

// CoreSHA256 returns the verified SHA-256 hex digest of yt.solver.core.min.js.
func (s *EJSSandbox) CoreSHA256() string { return s.coreSHA256 }

func verifyExecutableFileSHA256(path string, maxBytes int64) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("binary path is not a regular file")
	}
	if info.Mode().Perm()&0o111 == 0 {
		return "", errors.New("binary is not executable")
	}
	if info.Size() < 1 || info.Size() > maxBytes {
		return "", fmt.Errorf("binary size %d out of bounds", info.Size())
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, io.LimitReader(f, maxBytes+1)); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func verifyDenoVersion(denoPath, expectedVersion string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, denoPath, "--version")
	cmd.Env = []string{"NO_COLOR=1", "DENO_NO_UPDATE_CHECK=1", "HOME=/nonexistent"}
	cmd.WaitDelay = 500 * time.Millisecond
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("deno --version failed: %w", err)
	}
	firstLine := strings.TrimSpace(strings.SplitN(string(out), "\n", 2)[0])
	wantPrefix := "deno " + expectedVersion
	if firstLine != wantPrefix && !strings.HasPrefix(firstLine, wantPrefix+" ") {
		return fmt.Errorf("deno version mismatch: got %q, want %q", firstLine, wantPrefix)
	}
	return nil
}

func loadVerifiedEJSAsset(dir string, names []string, expectedSHA256 string) (string, string, error) {
	var chosenPath string
	for _, name := range names {
		candidate := filepath.Join(dir, name)
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
			chosenPath = candidate
			break
		}
	}
	if chosenPath == "" {
		return "", "", fmt.Errorf("none of %v found in %s", names, dir)
	}
	info, err := os.Stat(chosenPath)
	if err != nil {
		return "", "", err
	}
	if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > maxEJSFileBytes {
		return "", "", fmt.Errorf("invalid ejs file %s", chosenPath)
	}
	raw, err := os.ReadFile(chosenPath)
	if err != nil {
		return "", "", err
	}
	sumBytes := sha256.Sum256(raw)
	sumHex := hex.EncodeToString(sumBytes[:])
	if !strings.EqualFold(sumHex, expectedSHA256) {
		return "", "", fmt.Errorf("sha256 mismatch for %s: got %s, want %s", filepath.Base(chosenPath), sumHex, expectedSHA256)
	}
	return string(raw), sumHex, nil
}

func denoZeroPermissionRunArgs() []string {
	return []string{
		"run",
		"--ext=js",
		"--no-code-cache",
		"--no-prompt",
		"--no-remote",
		"--no-lock",
		"--node-modules-dir=none",
		"--no-config",
		"--no-npm",
		"--cached-only",
		"--deny-net",
		"--deny-read",
		"--deny-write",
		"--deny-env",
		"--deny-run",
		"--deny-ffi",
		"--deny-sys",
		"--deny-import",
		"--v8-flags=--max-old-space-size=256",
	}
}

func denoSandboxEnv() []string {
	return []string{
		"NO_COLOR=1",
		"DENO_NO_UPDATE_CHECK=1",
		"DENO_NO_PROMPT=1",
		"HOME=/nonexistent",
		"LC_ALL=C.UTF-8",
	}
}

// RunRawScript executes a JavaScript snippet inside the zero-permission Deno
// sandbox with stdin input, bounded stdout/stderr, global concurrency semaphore,
// --v8-flags=--max-old-space-size=256, and strict per-invocation timeout.
func (s *EJSSandbox) RunRawScript(parent context.Context, script string) ([]byte, error) {
	if s == nil || s.denoPath == "" {
		return nil, errors.New("ejs sandbox is not configured")
	}
	if err := parent.Err(); err != nil {
		return nil, err
	}

	waitCtx, waitCancel := context.WithTimeout(parent, s.timeout)
	release, slotErr := s.slotPool.Acquire(waitCtx)
	waitErr := waitCtx.Err()
	waitCancel()
	if slotErr != nil {
		if waitErr != nil {
			return nil, fmt.Errorf("ejs concurrency limit reached: %w", waitErr)
		}
		return nil, fmt.Errorf("ejs concurrency limit reached: %w", slotErr)
	}
	defer release()

	runCtx, runCancel := context.WithTimeout(parent, s.timeout)
	defer runCancel()

	args := append(denoZeroPermissionRunArgs(), "-")

	cmd := exec.CommandContext(runCtx, s.denoPath, args...)
	cmd.Env = denoSandboxEnv()
	cmd.Stdin = strings.NewReader(script)
	cmd.WaitDelay = 500 * time.Millisecond

	var stdout limitedBuffer
	stdout.max = maxEJSStdoutBytes
	var stderr limitedBuffer
	stderr.max = maxEJSStderrBytes
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	if stdout.overflow {
		return nil, errors.New("ejs sandbox stdout exceeded limit")
	}
	if err != nil {
		errText := strings.TrimSpace(stderr.buf.String())
		if errText != "" {
			return nil, fmt.Errorf("ejs sandbox execution failed: %w (%s)", err, errText)
		}
		return nil, fmt.Errorf("ejs sandbox execution failed: %w", err)
	}
	return stdout.buf.Bytes(), nil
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
	if int64(b.buf.Len()+len(p)) > b.max {
		remain := b.max - int64(b.buf.Len())
		if remain > 0 {
			_, _ = b.buf.Write(p[:remain])
		}
		b.overflow = true
		return len(p), nil
	}
	return b.buf.Write(p)
}

type ejsRequestItem struct {
	Type       string   `json:"type"`
	Challenges []string `json:"challenges"`
}

type ejsInputPayload struct {
	Type               string           `json:"type"`
	Player             string           `json:"player,omitempty"`
	PreprocessedPlayer string           `json:"preprocessed_player,omitempty"`
	Requests           []ejsRequestItem `json:"requests"`
	OutputPreprocessed bool             `json:"output_preprocessed,omitempty"`
}

type ejsResponseItem struct {
	Type  string            `json:"type"`
	Data  map[string]string `json:"data,omitempty"`
	Error string            `json:"error,omitempty"`
}

type ejsOutputPayload struct {
	Type               string            `json:"type"`
	Responses          []ejsResponseItem `json:"responses"`
	PreprocessedPlayer string            `json:"preprocessed_player,omitempty"`
	Error              string            `json:"error,omitempty"`
}

func (s *EJSSandbox) runJSC(ctx context.Context, input ejsInputPayload) (*ejsOutputPayload, error) {
	inputJSON, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	var script strings.Builder
	script.Grow(len(s.bundleJS) + len(inputJSON) + 128)
	script.WriteString(s.bundleJS)
	script.WriteString("const _in = ")
	script.Write(inputJSON)
	script.WriteString(";\nconst _jscFn = typeof jsc === \"function\" ? jsc : (jsc && jsc.default);\nconst _out = _jscFn(_in);\nconsole.log(JSON.stringify(_out));\n")

	rawOut, err := s.RunRawScript(ctx, script.String())
	if err != nil {
		return nil, err
	}
	var out ejsOutputPayload
	if err := json.Unmarshal(bytes.TrimSpace(rawOut), &out); err != nil {
		return nil, fmt.Errorf("invalid ejs output json: %w", err)
	}
	if out.Type != "result" {
		return nil, fmt.Errorf("ejs returned error: %s", out.Error)
	}
	return &out, nil
}

// PreprocessPlayer parses raw YouTube base.js in the Deno sandbox and returns
// the preprocessed JavaScript representation for fast subsequent solving.
func (s *EJSSandbox) PreprocessPlayer(ctx context.Context, rawPlayerJS string) (string, error) {
	if strings.TrimSpace(rawPlayerJS) == "" {
		return "", errors.New("empty player js")
	}
	out, err := s.runJSC(ctx, ejsInputPayload{
		Type:               "player",
		Player:             rawPlayerJS,
		Requests:           []ejsRequestItem{},
		OutputPreprocessed: true,
	})
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(out.PreprocessedPlayer) == "" {
		return "", errors.New("ejs did not return preprocessed_player")
	}
	return out.PreprocessedPlayer, nil
}

// PreprocessAndProbePlayer parses raw YouTube player JS and probes its extracted
// n-challenge solver in a single zero-permission Deno invocation. Variants that
// pass AST preprocessing but fail runtime challenge solving are rejected here so
// refresh-time variant fallback switches cleanly without adding latency or extra
// Deno processes, and without introducing outbound network calls into Finalize.
func (s *EJSSandbox) PreprocessAndProbePlayer(ctx context.Context, rawPlayerJS string) (string, error) {
	if strings.TrimSpace(rawPlayerJS) == "" {
		return "", errors.New("empty player js")
	}
	const probeChallenge = "dokitool_probe_n"
	out, err := s.runJSC(ctx, ejsInputPayload{
		Type:               "player",
		Player:             rawPlayerJS,
		Requests:           []ejsRequestItem{{Type: "n", Challenges: []string{probeChallenge}}},
		OutputPreprocessed: true,
	})
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(out.PreprocessedPlayer) == "" {
		return "", errors.New("ejs did not return preprocessed_player")
	}
	if len(out.Responses) != 1 || out.Responses[0].Type != "result" {
		errMsg := "missing probe response"
		if len(out.Responses) > 0 && strings.TrimSpace(out.Responses[0].Error) != "" {
			errMsg = out.Responses[0].Error
		}
		return "", fmt.Errorf("ejs n probe failed: %s", errMsg)
	}
	if strings.TrimSpace(out.Responses[0].Data[probeChallenge]) == "" {
		return "", errors.New("ejs n probe returned empty result")
	}
	return out.PreprocessedPlayer, nil
}

// Solve evaluates n and sig challenges against a cached preprocessed_player.
func (s *EJSSandbox) Solve(ctx context.Context, preprocessedPlayerJS string, nChallenges, sigChallenges []string) (map[string]string, map[string]string, error) {
	return s.SolveWithKey(ctx, "", preprocessedPlayerJS, nChallenges, sigChallenges)
}

// SolveWithKey evaluates n and sig challenges against a cached preprocessed_player
// using solverKey to identify the compiled solver inside the persistent zero-permission
// worker pool without re-hashing or re-transmitting the multi-megabyte script on warm hits.
func (s *EJSSandbox) SolveWithKey(ctx context.Context, solverKey, preprocessedPlayerJS string, nChallenges, sigChallenges []string) (map[string]string, map[string]string, error) {
	if s == nil || s.denoPath == "" {
		return nil, nil, errors.New("ejs sandbox is not configured")
	}
	if strings.TrimSpace(preprocessedPlayerJS) == "" {
		return nil, nil, errors.New("empty preprocessed player js")
	}
	var reqs []ejsRequestItem
	if len(nChallenges) > 0 {
		reqs = append(reqs, ejsRequestItem{Type: "n", Challenges: nChallenges})
	}
	if len(sigChallenges) > 0 {
		reqs = append(reqs, ejsRequestItem{Type: "sig", Challenges: sigChallenges})
	}
	nSolved := make(map[string]string, len(nChallenges))
	sigSolved := make(map[string]string, len(sigChallenges))
	if len(reqs) == 0 {
		return nSolved, sigSolved, nil
	}

	solveStart := time.Now()
	var (
		out *ejsOutputPayload
		err error
	)
	if s.workerPool != nil {
		out, err = s.solvePooled(ctx, solverKey, preprocessedPlayerJS, reqs)
	} else {
		s.oneshotSolves.Add(1)
		out, err = s.runJSC(ctx, ejsInputPayload{
			Type:               "preprocessed",
			PreprocessedPlayer: preprocessedPlayerJS,
			Requests:           reqs,
		})
	}
	s.recordSolveLatency(time.Since(solveStart))
	if err != nil {
		return nil, nil, err
	}
	if len(out.Responses) != len(reqs) {
		return nil, nil, fmt.Errorf("ejs response count mismatch: got %d, want %d", len(out.Responses), len(reqs))
	}
	for i, req := range reqs {
		resp := out.Responses[i]
		if resp.Type != "result" {
			return nil, nil, fmt.Errorf("ejs %s challenge failed: %s", req.Type, resp.Error)
		}
		target := nSolved
		if req.Type == "sig" {
			target = sigSolved
		}
		for _, ch := range req.Challenges {
			val := strings.TrimSpace(resp.Data[ch])
			if val == "" {
				return nil, nil, fmt.Errorf("ejs %s challenge %q returned empty result", req.Type, ch)
			}
			target[ch] = val
		}
	}
	return nSolved, sigSolved, nil
}

func (s *EJSSandbox) solvePooled(parent context.Context, solverKey, preprocessedPlayerJS string, reqs []ejsRequestItem) (*ejsOutputPayload, error) {
	if err := parent.Err(); err != nil {
		return nil, err
	}
	waitCtx, waitCancel := context.WithTimeout(parent, s.timeout)
	release, slotErr := s.slotPool.Acquire(waitCtx)
	waitErr := waitCtx.Err()
	waitCancel()
	if slotErr != nil {
		if waitErr != nil {
			return nil, fmt.Errorf("ejs concurrency limit reached: %w", waitErr)
		}
		return nil, fmt.Errorf("ejs concurrency limit reached: %w", slotErr)
	}
	defer release()

	key := strings.TrimSpace(solverKey)
	if key == "" {
		sum := sha256.Sum256([]byte(preprocessedPlayerJS))
		key = hex.EncodeToString(sum[:16])
	}

	runCtx, runCancel := context.WithTimeout(parent, s.timeout)
	defer runCancel()

	return s.workerPool.solve(runCtx, key, preprocessedPlayerJS, reqs)
}
