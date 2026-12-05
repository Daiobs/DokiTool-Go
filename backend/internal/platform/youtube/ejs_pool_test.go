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
	sb.workerPool.maxCompiles = 2
	sb.workerPool.maxRequests = 4
	sb.workerPool.burstIdleTTL = 80 * time.Millisecond

	// 1. Trigger maxCompiles=2 rotation with 2 distinct solver keys -> worker retired cleanly on 2nd compile.
	for i := 1; i <= 2; i++ {
		code := fmt.Sprintf(`_result.n = (x) => "v%d_" + x;`, i)
		got, _, err := sb.SolveWithKey(context.Background(), fmt.Sprintf("rot-key-%d", i), code, []string{"k"}, nil)
		if err != nil || got["k"] != fmt.Sprintf("v%d_k", i) {
			t.Fatalf("compile %d failed: err=%v got=%v", i, err, got)
		}
	}
	if idle := sb.workerPool.idleCount(); idle != 0 {
		t.Fatalf("expected worker to be retired after hitting maxCompiles=2, got idle=%d", idle)
	}

	// 2. Burst 3 concurrent solves -> spawns extra workers -> burst workers above warmIdle=1 auto-reap after burstIdleTTL.
	sb.workerPool.maxCompiles = 20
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
