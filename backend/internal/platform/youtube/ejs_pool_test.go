package youtube

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func loadPreprocessedFixture(t testing.TB, sb *EJSSandbox) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "player_base_fixture.js"))
	if err != nil {
		t.Fatalf("read player_base_fixture.js: %v", err)
	}
	pre, err := sb.PreprocessAndProbePlayer(context.Background(), string(raw))
	if err != nil {
		t.Fatalf("PreprocessAndProbePlayer: %v", err)
	}
	return pre
}

func TestEJSPoolParityAndWarmReuse(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	ejsDir := filepath.Join("testdata", "ejs")

	oneshotSB, err := NewEJSSandbox(SandboxConfig{
		DenoBinary: denoBin,
		EJSDir:     ejsDir,
		Mode:       EJSModeOneshot,
	})
	if err != nil {
		t.Fatalf("oneshot NewEJSSandbox: %v", err)
	}
	defer oneshotSB.Close()

	poolSB, err := NewEJSSandbox(SandboxConfig{
		DenoBinary: denoBin,
		EJSDir:     ejsDir,
		Mode:       EJSModePool,
	})
	if err != nil {
		t.Fatalf("pool NewEJSSandbox: %v", err)
	}
	defer poolSB.Close()

	if oneshotSB.Mode() != EJSModeOneshot || poolSB.Mode() != EJSModePool {
		t.Fatalf("unexpected modes: oneshot=%q pool=%q", oneshotSB.Mode(), poolSB.Mode())
	}

	preprocessed := loadPreprocessedFixture(t, poolSB)
	nInputs := []string{"CHALLENGE_N_1", "CHALLENGE_N_2", "CHALLENGE_N_3"}
	sigInputs := []string{"SIG_INPUT_ALPHA", "SIG_INPUT_BETA"}

	wantN, wantSig, err := oneshotSB.Solve(context.Background(), preprocessed, nInputs, sigInputs)
	if err != nil {
		t.Fatalf("oneshot Solve: %v", err)
	}

	// Cold solve + 20 warm solves through the persistent worker pool must match oneshot 100%.
	for round := 0; round < 21; round++ {
		gotN, gotSig, err := poolSB.SolveWithKey(context.Background(), "fixture-v1", preprocessed, nInputs, sigInputs)
		if err != nil {
			t.Fatalf("pool Solve round %d: %v", round, err)
		}
		for _, k := range nInputs {
			if gotN[k] != wantN[k] {
				t.Fatalf("round %d n[%q] = %q, want %q", round, k, gotN[k], wantN[k])
			}
		}
		for _, k := range sigInputs {
			if gotSig[k] != wantSig[k] {
				t.Fatalf("round %d sig[%q] = %q, want %q", round, k, gotSig[k], wantSig[k])
			}
		}
	}
	if idle := poolSB.workerPool.idleCount(); idle != 1 {
		t.Fatalf("expected 1 warm idle worker retained after serial solves, got %d", idle)
	}

	// Close cleans up all idle workers immediately.
	if err := poolSB.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if idle := poolSB.workerPool.idleCount(); idle != 0 {
		t.Fatalf("expected 0 idle workers after Close, got %d", idle)
	}
}

func TestEJSPoolZeroPermissionsAndConsoleNoiseIsolation(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	sb, err := NewEJSSandbox(SandboxConfig{
		DenoBinary: denoBin,
		EJSDir:     filepath.Join("testdata", "ejs"),
		Mode:       EJSModePool,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sb.Close()

	// 1. Worker must reject network, file read, env read, and subprocess execution.
	forbiddenScripts := []struct {
		name string
		code string
	}{
		{"net", `_result.n = (x) => { Deno.listen({ hostname: "127.0.0.1", port: 0 }); return x; };`},
		{"read", `_result.n = (x) => Deno.readTextFileSync("/etc/passwd");`},
		{"env", `_result.n = (x) => Deno.env.get("HOME") || "";`},
		{"run", `_result.n = (x) => { new Deno.Command("sh").outputSync(); return x; };`},
	}
	for _, tc := range forbiddenScripts {
		t.Run("deny_"+tc.name, func(t *testing.T) {
			_, _, err := sb.SolveWithKey(context.Background(), "deny-"+tc.name, tc.code, []string{"a"}, nil)
			if err == nil {
				t.Fatalf("pool worker unexpectedly permitted %s access", tc.name)
			}
			// Failed worker must be discarded fail-closed (not retained in idle).
			if idle := sb.workerPool.idleCount(); idle != 0 {
				t.Fatalf("failed %s worker was retained in idle pool (%d)", tc.name, idle)
			}
		})
	}

	// 2. Console output inside a valid solver must NOT corrupt protocol framing.
	noisySolver := `_result.n = (x) => { console.log("noisy-stdout"); console.warn("noisy-warn"); return "ok_" + x; };`
	gotN, _, err := sb.SolveWithKey(context.Background(), "noisy-ok", noisySolver, []string{"abc"}, nil)
	if err != nil {
		t.Fatalf("noisy console solver failed: %v", err)
	}
	if gotN["abc"] != "ok_abc" {
		t.Fatalf("got %q, want ok_abc", gotN["abc"])
	}
}

func TestEJSPoolTimeoutSIGKILLIsolationAndSiblingSurvival(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	sb, err := NewEJSSandbox(SandboxConfig{
		DenoBinary:     denoBin,
		EJSDir:         filepath.Join("testdata", "ejs"),
		MaxConcurrency: 2,
		Timeout:        500 * time.Millisecond,
		Mode:           EJSModePool,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sb.Close()

	goodSolver := `_result.n = (x) => "good_" + x;`
	hangSolver := `_result.n = (x) => { while (true) {} };`

	// Warm 1 good worker first.
	if gotN, _, err := sb.SolveWithKey(context.Background(), "good-1", goodSolver, []string{"warm"}, nil); err != nil || gotN["warm"] != "good_warm" {
		t.Fatalf("warm solve failed: err=%v got=%v", err, gotN)
	}

	// Run hanging infinite-loop solver concurrently with sibling good solves.
	var (
		wg          sync.WaitGroup
		hangErrCh   = make(chan error, 1)
		siblingOK   atomic.Int32
		siblingFail atomic.Int32
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
		defer cancel()
		_, _, err := sb.SolveWithKey(ctx, "hang-loop", hangSolver, []string{"boom"}, nil)
		hangErrCh <- err
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			in := fmt.Sprintf("sib_%d", i)
			got, _, err := sb.SolveWithKey(context.Background(), "good-1", goodSolver, []string{in}, nil)
			if err == nil && got[in] == "good_"+in {
				siblingOK.Add(1)
			} else {
				siblingFail.Add(1)
			}
		}
	}()
	wg.Wait()

	hangErr := <-hangErrCh
	if hangErr == nil {
		t.Fatal("expected infinite-loop solver to fail on timeout")
	}
	if siblingOK.Load() != 20 || siblingFail.Load() != 0 {
		t.Fatalf("sibling solves impacted by hanging worker: ok=%d fail=%d", siblingOK.Load(), siblingFail.Load())
	}

	// Pool remains healthy after SIGKILL recovery.
	gotAfter, _, err := sb.SolveWithKey(context.Background(), "good-1", goodSolver, []string{"after"}, nil)
	if err != nil || gotAfter["after"] != "good_after" {
		t.Fatalf("post-SIGKILL solve failed: err=%v got=%v", err, gotAfter)
	}
}

func TestEJSPoolRotationAndBurstIdleReap(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	sb, err := NewEJSSandbox(SandboxConfig{
		DenoBinary:     denoBin,
		EJSDir:         filepath.Join("testdata", "ejs"),
		MaxConcurrency: 4,
		Mode:           EJSModePool,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sb.Close()

	// Tighten rotation and burst idle TTL for fast deterministic verification.
	sb.workerPool.maxRequests = 3
	sb.workerPool.burstIdleTTL = 80 * time.Millisecond

	// 1. Trigger maxRequests=3 rotation on the same pinned solver key -> worker retired cleanly on 3rd request.
	code := `_result.n = (x) => "v1_" + x;`
	for i := 1; i <= 3; i++ {
		got, _, err := sb.SolveWithKey(context.Background(), "rot-key-1", code, []string{"k"}, nil)
		if err != nil || got["k"] != "v1_k" {
			t.Fatalf("request %d failed: err=%v got=%v", i, err, got)
		}
		wantIdle := 1
		if i == 3 {
			wantIdle = 0
		}
		if idle := sb.workerPool.idleCount(); idle != wantIdle {
			t.Fatalf("after request %d: idle=%d, want %d", i, idle, wantIdle)
		}
	}

	// 2. Burst 3 concurrent solves -> spawns extra workers -> burst workers above warmIdle=1 auto-reap after burstIdleTTL.
	sb.workerPool.maxRequests = 500
	slowSolver := `_result.n = (x) => { const end = Date.now() + 35; while (Date.now() < end) {} return "b_" + x; };`
	var wg sync.WaitGroup
	errs := make(chan error, 3)
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			in := fmt.Sprintf("q%d", idx)
			got, _, err := sb.SolveWithKey(context.Background(), "burst-key", slowSolver, []string{in}, nil)
			if err != nil || got[in] != "b_"+in {
				errs <- fmt.Errorf("burst %d failed: err=%v got=%v", idx, err, got)
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && sb.workerPool.idleCount() > 1 {
		time.Sleep(15 * time.Millisecond)
	}
	if idle := sb.workerPool.idleCount(); idle != 1 {
		t.Fatalf("expected burst workers to auto-reap down to warmIdle=1, got idle=%d", idle)
	}

	// 3. Lowering concurrency limit trims excess idle workers immediately (SIGHUP alignment).
	sb.workerPool.burstIdleTTL = time.Minute
	for i := 1; i <= 3; i++ {
		k := fmt.Sprintf("trim-key-%d", i)
		c := fmt.Sprintf(`_result.n = (x) => "t%d_" + x;`, i)
		if _, _, err := sb.SolveWithKey(context.Background(), k, c, []string{"x"}, nil); err != nil {
			t.Fatalf("trim prep %d: %v", i, err)
		}
	}
	if idle := sb.workerPool.idleCount(); idle < 2 {
		t.Fatalf("expected >=2 distinct pinned idle workers before resize, got %d", idle)
	}
	if err := sb.SetConcurrencyLimit(1); err != nil {
		t.Fatalf("SetConcurrencyLimit(1): %v", err)
	}
	if idle := sb.workerPool.idleCount(); idle != 1 {
		t.Fatalf("expected SetConcurrencyLimit(1) to trim idle workers immediately to 1, got %d", idle)
	}
}

func TestEJSSandboxModeEnvValidation(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	ejsDir := filepath.Join("testdata", "ejs")
	mkEnv := func(mode string) func(string) string {
		m := map[string]string{
			"DOKITOOL_DENO_BINARY": denoBin,
			"DOKITOOL_EJS_DIR":     ejsDir,
			"DOKITOOL_EJS_MODE":    mode,
		}
		return func(k string) string { return m[k] }
	}

	sbDefault, err := NewEJSSandboxFromEnv(mkEnv(""))
	if err != nil {
		t.Fatalf("default env mode failed: %v", err)
	}
	defer sbDefault.Close()
	if sbDefault.Mode() != EJSModePool {
		t.Fatalf("default mode = %q, want %q", sbDefault.Mode(), EJSModePool)
	}

	sbOne, err := NewEJSSandboxFromEnv(mkEnv("oneshot"))
	if err != nil {
		t.Fatalf("oneshot env mode failed: %v", err)
	}
	defer sbOne.Close()
	if sbOne.Mode() != EJSModeOneshot {
		t.Fatalf("oneshot mode = %q, want %q", sbOne.Mode(), EJSModeOneshot)
	}

	if _, err := NewEJSSandboxFromEnv(mkEnv("invalid-mode")); err == nil || !strings.Contains(err.Error(), "DOKITOOL_EJS_MODE") {
		t.Fatalf("expected invalid DOKITOOL_EJS_MODE error, got %v", err)
	}
}

func TestEJSPoolIsolationCloseAndErrorDrain(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	ejsDir := filepath.Join("testdata", "ejs")

	t.Run("cross_player_globalThis_contamination", func(t *testing.T) {
		sb, err := NewEJSSandbox(SandboxConfig{DenoBinary: denoBin, EJSDir: ejsDir, Mode: EJSModePool})
		if err != nil {
			t.Fatal(err)
		}
		defer sb.Close()

		v1 := `globalThis._yt_player = { tag: "v1" }; _result.n = (x) => globalThis._yt_player.tag + "_" + x;`
		v2 := `globalThis._yt_player = { tag: "v2" }; _result.n = (x) => globalThis._yt_player.tag + "_" + x;`

		got1, _, err := sb.SolveWithKey(context.Background(), "player-v1", v1, []string{"abc"}, nil)
		if err != nil || got1["abc"] != "v1_abc" {
			t.Fatalf("v1 initial: got=%v err=%v", got1, err)
		}
		got2, _, err := sb.SolveWithKey(context.Background(), "player-v2", v2, []string{"abc"}, nil)
		if err != nil || got2["abc"] != "v2_abc" {
			t.Fatalf("v2: got=%v err=%v", got2, err)
		}
		got1Again, _, err := sb.SolveWithKey(context.Background(), "player-v1", v1, []string{"abc"}, nil)
		if err != nil || got1Again["abc"] != "v1_abc" {
			t.Fatalf("v1 after v2 contaminated! got=%q want=%q (err=%v)", got1Again["abc"], "v1_abc", err)
		}
	})

	t.Run("proto_challenge_key_parity", func(t *testing.T) {
		sb, err := NewEJSSandbox(SandboxConfig{DenoBinary: denoBin, EJSDir: ejsDir, Mode: EJSModePool})
		if err != nil {
			t.Fatal(err)
		}
		defer sb.Close()

		code := `_result.n = (x) => "solved_" + x;`
		got, _, err := sb.SolveWithKey(context.Background(), "proto-test", code, []string{"__proto__"}, nil)
		if err != nil || got["__proto__"] != "solved___proto__" {
			t.Fatalf("__proto__ challenge failed: got=%v err=%v", got, err)
		}
	})

	t.Run("close_terminates_active_worker_promptly", func(t *testing.T) {
		sb, err := NewEJSSandbox(SandboxConfig{DenoBinary: denoBin, EJSDir: ejsDir, Timeout: 5 * time.Second, Mode: EJSModePool})
		if err != nil {
			t.Fatal(err)
		}
		defer sb.Close()

		done := make(chan error, 1)
		go func() {
			_, _, err := sb.SolveWithKey(context.Background(), "hang-close", `_result.n = (x) => { while (true) {} };`, []string{"a"}, nil)
			done <- err
		}()
		time.Sleep(150 * time.Millisecond)
		closeStart := time.Now()
		_ = sb.Close()
		select {
		case err := <-done:
			if err == nil {
				t.Fatal("expected error from canceled active worker")
			}
			if d := time.Since(closeStart); d > 1500*time.Millisecond {
				t.Fatalf("Close() did not abort active worker promptly: took %v", d)
			}
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("Close() returned without killing active worker (still hung after 1.5s)")
		}
	})

	t.Run("compile_error_stdout_wait_race", func(t *testing.T) {
		sb, err := NewEJSSandbox(SandboxConfig{DenoBinary: denoBin, EJSDir: ejsDir, Mode: EJSModePool})
		if err != nil {
			t.Fatal(err)
		}
		defer sb.Close()

		for i := 0; i < 20; i++ {
			_, _, err := sb.SolveWithKey(context.Background(), fmt.Sprintf("bad-%d", i), `throw new Error("boom_compile_err");`, []string{"a"}, nil)
			if err == nil || !strings.Contains(err.Error(), "boom_compile_err") {
				t.Fatalf("iter %d: lost compile error frame (StdoutPipe+Wait race): err=%v", i, err)
			}
		}
	})

	t.Run("player_rollover_never_exceeds_max_concurrency", func(t *testing.T) {
		sb, err := NewEJSSandbox(SandboxConfig{
			DenoBinary:     denoBin,
			EJSDir:         ejsDir,
			MaxConcurrency: 4,
			Mode:           EJSModePool,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer sb.Close()

		// Warm 3 idle workers pinned to player-v1 (fewer than maxIdle=4).
		slowV1 := `_result.n = (x) => { const end = Date.now() + 60; while (Date.now() < end) {} return "v1_" + x; };`
		var wg sync.WaitGroup
		for i := 0; i < 3; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				_, _, err := sb.SolveWithKey(context.Background(), "rollover-v1", slowV1, []string{fmt.Sprintf("a%d", idx)}, nil)
				if err != nil {
					t.Errorf("v1 req %d failed: %v", idx, err)
				}
			}(i)
		}
		wg.Wait()
		if idle := sb.workerPool.idleCount(); idle < 2 {
			t.Fatalf("expected >=2 warm v1 idle workers before rollover, got %d", idle)
		}

		// Concurrent 4-way rollover to player-v2 must reclaim mismatched v1 idle workers
		// before spawning so idle+active+spawning never exceeds MaxConcurrency (4).
		slowV2 := `_result.n = (x) => { const end = Date.now() + 120; while (Date.now() < end) {} return "v2_" + x; };`
		var peakLive atomic.Int32
		stopSample := make(chan struct{})
		sampleDone := make(chan struct{})
		go func() {
			defer close(sampleDone)
			ticker := time.NewTicker(2 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-stopSample:
					return
				case <-ticker.C:
					sb.workerPool.mu.Lock()
					live := int32(len(sb.workerPool.idle) + len(sb.workerPool.active) + sb.workerPool.spawning)
					sb.workerPool.mu.Unlock()
					for {
						cur := peakLive.Load()
						if live <= cur || peakLive.CompareAndSwap(cur, live) {
							break
						}
					}
				}
			}
		}()

		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				in := fmt.Sprintf("b%d", idx)
				got, _, err := sb.SolveWithKey(context.Background(), "rollover-v2", slowV2, []string{in}, nil)
				if err != nil || got[in] != "v2_"+in {
					t.Errorf("v2 req %d failed: got=%v err=%v", idx, got, err)
				}
			}(i)
		}
		wg.Wait()
		close(stopSample)
		<-sampleDone

		if peak := peakLive.Load(); peak > 4 {
			t.Fatalf("player rollover exceeded MaxConcurrency=4: peak idle+active+spawning=%d", peak)
		}
	})

	t.Run("stale_reaper_timer_does_not_clobber_active_timer", func(t *testing.T) {
		p := newEJSWorkerPool(denoBin, 4)
		defer p.close()
		p.burstIdleTTL = 15 * time.Millisecond

		now := time.Now()
		// Arm timer #1 for 15ms while holding p.mu long enough for timer #1 to fire
		// and block on p.mu.Lock(), then supersede it with timer #2 at a later deadline.
		p.mu.Lock()
		p.idle = []*ejsPoolWorker{
			{lastUsed: now},
			{lastUsed: now},
		}
		p.scheduleBurstReaperLocked(now)
		gen1 := p.reaperGen
		time.Sleep(35 * time.Millisecond) // timer #1 fires and blocks waiting for p.mu

		// Replace idle slice with fresher workers and force a brand new timer #2.
		fresh := time.Now()
		p.idle = []*ejsPoolWorker{
			{lastUsed: fresh.Add(5 * time.Second)},
			{lastUsed: fresh.Add(5 * time.Second)},
		}
		p.reaperTimer.Stop()
		p.reaperTimer = nil
		p.reaperDeadline = time.Time{}
		p.scheduleBurstReaperLocked(fresh)
		timer2 := p.reaperTimer
		deadline2 := p.reaperDeadline
		gen2 := p.reaperGen
		p.mu.Unlock()

		// Give the stale timer #1 callback time to acquire p.mu and run.
		time.Sleep(30 * time.Millisecond)

		p.mu.Lock()
		gotTimer := p.reaperTimer
		gotDeadline := p.reaperDeadline
		gotGen := p.reaperGen
		p.idle = nil // dummy nil-cmd workers, clear before close()
		p.mu.Unlock()

		if gen2 <= gen1 {
			t.Fatalf("expected reaperGen to advance: gen1=%d gen2=%d", gen1, gen2)
		}
		if gotTimer != timer2 || !gotDeadline.Equal(deadline2) || gotGen != gen2 {
			t.Fatalf("stale reaper callback clobbered active timer: gotTimerMatch=%v gotGen=%d wantGen=%d",
				gotTimer == timer2, gotGen, gen2)
		}
	})
}

func TestEJSPoolStatefulScriptSemanticBoundaryVsOneshot(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	ejsDir := filepath.Join("testdata", "ejs")

	oneshotSB, err := NewEJSSandbox(SandboxConfig{
		DenoBinary: denoBin,
		EJSDir:     ejsDir,
		Mode:       EJSModeOneshot,
	})
	if err != nil {
		t.Fatalf("oneshot NewEJSSandbox: %v", err)
	}
	defer oneshotSB.Close()

	poolSB, err := NewEJSSandbox(SandboxConfig{
		DenoBinary:     denoBin,
		EJSDir:         ejsDir,
		MaxConcurrency: 2,
		Mode:           EJSModePool,
	})
	if err != nil {
		t.Fatalf("pool NewEJSSandbox: %v", err)
	}
	defer poolSB.Close()
	poolSB.workerPool.maxRequests = 3

	// Explicit stateful preprocessed solver: mutates both module closure and
	// globalThis on every invocation without throwing. This directly characterizes
	// the semantic boundary between pool reuse and fresh-isolate oneshot execution.
	statefulPlayerA := `
let _closureCalls = 0;
globalThis.__dokiStatefulCalls = (globalThis.__dokiStatefulCalls || 0);
_result.n = (ch) => {
  _closureCalls += 1;
  globalThis.__dokiStatefulCalls += 1;
  return ch + ":A:c=" + _closureCalls + ":g=" + globalThis.__dokiStatefulCalls;
};
`
	statefulPlayerB := `
let _closureCalls = 0;
globalThis.__dokiStatefulCalls = (globalThis.__dokiStatefulCalls || 0);
_result.n = (ch) => {
  _closureCalls += 1;
  globalThis.__dokiStatefulCalls += 1;
  return ch + ":B:c=" + _closureCalls + ":g=" + globalThis.__dokiStatefulCalls;
};
`

	// 1. Oneshot resets V8 isolate every call (always c=1, g=1).
	for i := 0; i < 3; i++ {
		got, _, err := oneshotSB.SolveWithKey(context.Background(), "stateful-a", statefulPlayerA, []string{"k"}, nil)
		if err != nil {
			t.Fatalf("oneshot call %d: %v", i, err)
		}
		if got["k"] != "k:A:c=1:g=1" {
			t.Fatalf("oneshot call %d = %q, want k:A:c=1:g=1", i, got["k"])
		}
	}

	// 2. Pool reuses the same compiled closure/globalThis for the same player key
	// until maxRequests (3) triggers automatic rotation to a fresh isolate.
	wantPoolSeq := []string{"k:A:c=1:g=1", "k:A:c=2:g=2", "k:A:c=3:g=3", "k:A:c=1:g=1"}
	for i, want := range wantPoolSeq {
		got, _, err := poolSB.SolveWithKey(context.Background(), "stateful-a", statefulPlayerA, []string{"k"}, nil)
		if err != nil {
			t.Fatalf("pool call %d: %v", i, err)
		}
		if got["k"] != want {
			t.Fatalf("pool call %d = %q, want %q", i, got["k"], want)
		}
	}

	// 3. Different player key MUST get a distinct isolate (maxCompiles=1) so
	// globalThis.__dokiStatefulCalls never leaks across player versions.
	gotB, _, err := poolSB.SolveWithKey(context.Background(), "stateful-b", statefulPlayerB, []string{"k"}, nil)
	if err != nil {
		t.Fatalf("pool player B: %v", err)
	}
	if gotB["k"] != "k:B:c=1:g=1" {
		t.Fatalf("cross-version globalThis leaked into player B: got %q, want k:B:c=1:g=1", gotB["k"])
	}
}

func TestEJSPoolEmptyChallengeResultRetiresWorker(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	ejsDir := filepath.Join("testdata", "ejs")

	poolSB, err := NewEJSSandbox(SandboxConfig{
		DenoBinary:     denoBin,
		EJSDir:         ejsDir,
		MaxConcurrency: 2,
		Mode:           EJSModePool,
	})
	if err != nil {
		t.Fatalf("pool NewEJSSandbox: %v", err)
	}
	defer poolSB.Close()

	// Returns empty string without throwing; pool must treat empty challenge
	// output as unhealthy and immediately retire the worker fail-closed.
	emptySolver := `_result.n = (ch) => (ch === "bad" ? "   " : "ok_" + ch);`
	if _, _, err := poolSB.SolveWithKey(context.Background(), "empty-key", emptySolver, []string{"bad"}, nil); err == nil {
		t.Fatalf("expected error on empty challenge result")
	}
	if got := poolSB.workerPool.idleCount(); got != 0 {
		t.Fatalf("expected degraded worker returning empty challenge output to be retired, got idleCount=%d", got)
	}

	// Next valid call spawns a fresh worker and succeeds.
	got, _, err := poolSB.SolveWithKey(context.Background(), "empty-key", emptySolver, []string{"good"}, nil)
	if err != nil {
		t.Fatalf("valid solve after empty-result retirement failed: %v", err)
	}
	if got["good"] != "ok_good" {
		t.Fatalf("got %q, want ok_good", got["good"])
	}
}

func TestEJSPoolFiveLifecycleScenariosMatrix(t *testing.T) {
	denoBin := resolveTestDenoBinary(t)
	ejsDir := filepath.Join("testdata", "ejs")

	poolSB, err := NewEJSSandbox(SandboxConfig{
		DenoBinary:     denoBin,
		EJSDir:         ejsDir,
		MaxConcurrency: 2,
		Timeout:        5 * time.Second,
		Mode:           EJSModePool,
	})
	if err != nil {
		t.Fatalf("pool NewEJSSandbox: %v", err)
	}
	defer poolSB.Close()
	poolSB.workerPool.burstIdleTTL = 100 * time.Millisecond

	playerV1 := `_result.n = (ch) => "v1_" + ch;`
	playerV2 := `_result.n = (ch) => "v2_" + ch;`
	flakyActive := `_result.n = (ch) => { if (ch === "boom") throw new Error("boom"); return "ok_" + ch; };`

	// Scenario 1: First request after startup (lazy cold spawn; 0 idle before call).
	if got := poolSB.workerPool.idleCount(); got != 0 {
		t.Fatalf("expected 0 idle workers before first request, got %d", got)
	}
	res1, _, err := poolSB.SolveWithKey(context.Background(), "p-v1", playerV1, []string{"a"}, nil)
	if err != nil || res1["a"] != "v1_a" {
		t.Fatalf("scenario 1 cold start failed: res=%v err=%v", res1, err)
	}
	poolSB.workerPool.mu.Lock()
	if len(poolSB.workerPool.idle) != 1 {
		poolSB.workerPool.mu.Unlock()
		t.Fatalf("scenario 1 expected 1 warm idle worker")
	}
	pidV1 := poolSB.workerPool.idle[0].cmd.Process.Pid
	poolSB.workerPool.mu.Unlock()

	// Scenario 2: Warm repeat request reuses the exact same PID and compiled closure.
	res2, _, err := poolSB.SolveWithKey(context.Background(), "p-v1", playerV1, []string{"b"}, nil)
	if err != nil || res2["b"] != "v1_b" {
		t.Fatalf("scenario 2 warm repeat failed: res=%v err=%v", res2, err)
	}
	poolSB.workerPool.mu.Lock()
	if len(poolSB.workerPool.idle) != 1 || poolSB.workerPool.idle[0].cmd.Process.Pid != pidV1 {
		poolSB.workerPool.mu.Unlock()
		t.Fatalf("scenario 2 expected same worker PID %d to be reused", pidV1)
	}
	poolSB.workerPool.mu.Unlock()

	// Scenario 3: Player version switch spawns a distinct isolate for p-v2.
	res3, _, err := poolSB.SolveWithKey(context.Background(), "p-v2", playerV2, []string{"c"}, nil)
	if err != nil || res3["c"] != "v2_c" {
		t.Fatalf("scenario 3 version switch failed: res=%v err=%v", res3, err)
	}
	if got := poolSB.workerPool.idleCount(); got != 2 {
		t.Fatalf("scenario 3 expected 2 idle workers (v1 + v2) during transition, got %d", got)
	}

	// Scenario 5 (tested while 2 workers exist): Long idle reaps burst worker and keeps warmIdle=1 (p-v2).
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if poolSB.workerPool.idleCount() == 1 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got := poolSB.workerPool.idleCount(); got != 1 {
		t.Fatalf("scenario 5 expected burst idle reap down to warmIdle=1, got %d", got)
	}
	poolSB.workerPool.mu.Lock()
	retainedHasV2 := len(poolSB.workerPool.idle) == 1 && poolSB.workerPool.idle[0].hasKey("p-v2")
	pidV2 := poolSB.workerPool.idle[0].cmd.Process.Pid
	poolSB.workerPool.mu.Unlock()
	if !retainedHasV2 {
		t.Fatalf("scenario 5 expected MRU worker (p-v2) to be retained after burst reap")
	}

	// Scenario 4a: Idle worker unexpected crash -> automatic transparent 1x rebuild on next solve.
	if proc, err := os.FindProcess(pidV2); err == nil {
		_ = proc.Kill()
	}
	time.Sleep(60 * time.Millisecond)
	res4a, _, err := poolSB.SolveWithKey(context.Background(), "p-v2", playerV2, []string{"d"}, nil)
	if err != nil || res4a["d"] != "v2_d" {
		t.Fatalf("scenario 4a idle crash recovery failed: res=%v err=%v", res4a, err)
	}
	poolSB.workerPool.mu.Lock()
	rebuiltPID := poolSB.workerPool.idle[0].cmd.Process.Pid
	poolSB.workerPool.mu.Unlock()
	if rebuiltPID == pidV2 {
		t.Fatalf("scenario 4a expected rebuilt worker with fresh PID != %d", pidV2)
	}

	// Scenario 4b: Active JS error retires worker fail-closed (returns error without
	// silent retry), and subsequent valid request rebuilds cleanly.
	if _, _, err := poolSB.SolveWithKey(context.Background(), "p-flaky", flakyActive, []string{"boom"}, nil); err == nil {
		t.Fatalf("scenario 4b expected active JS throw to return error")
	}
	res4b, _, err := poolSB.SolveWithKey(context.Background(), "p-flaky", flakyActive, []string{"ok"}, nil)
	if err != nil || res4b["ok"] != "ok_ok" {
		t.Fatalf("scenario 4b recovery after active error failed: res=%v err=%v", res4b, err)
	}
}

func BenchmarkEJSSolveOneshotVsPool(b *testing.B) {
	denoBin := strings.TrimSpace(os.Getenv("DOKITOOL_DENO_BINARY"))
	if denoBin == "" {
		if p, err := exec.LookPath("deno"); err == nil {
			denoBin = p
		}
	}
	if denoBin == "" {
		b.Skip("deno binary not available")
	}
	ejsDir := filepath.Join("testdata", "ejs")
	oneshotSB, err := NewEJSSandbox(SandboxConfig{DenoBinary: denoBin, EJSDir: ejsDir, Mode: EJSModeOneshot})
	if err != nil {
		b.Fatal(err)
	}
	defer oneshotSB.Close()

	poolSB, err := NewEJSSandbox(SandboxConfig{DenoBinary: denoBin, EJSDir: ejsDir, Mode: EJSModePool})
	if err != nil {
		b.Fatal(err)
	}
	defer poolSB.Close()

	preprocessed := loadPreprocessedFixture(b, poolSB)
	// Warm pool worker once so benchmark compares steady-state distinct-video solves.
	if _, _, err := poolSB.SolveWithKey(context.Background(), "bench-fixture", preprocessed, []string{"warmup_n"}, []string{"warmup_s"}); err != nil {
		b.Fatal(err)
	}

	b.Run("oneshot", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			nIn := fmt.Sprintf("bench_n_%d", i)
			sIn := fmt.Sprintf("bench_s_%d", i)
			if _, _, err := oneshotSB.Solve(context.Background(), preprocessed, []string{nIn}, []string{sIn}); err != nil {
				b.Fatal(err)
			}
		}
	})

	b.Run("pool_warm", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			nIn := fmt.Sprintf("bench_n_%d", i)
			sIn := fmt.Sprintf("bench_s_%d", i)
			if _, _, err := poolSB.SolveWithKey(context.Background(), "bench-fixture", preprocessed, []string{nIn}, []string{sIn}); err != nil {
				b.Fatal(err)
			}
		}
	})
}
