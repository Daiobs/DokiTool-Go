package shresolver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestPullBrokerNodeHealthCooldownIsolationRecoveryAndFailOpen(t *testing.T) {
	t.Parallel()
	now := time.Unix(1762300800, 0)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 16})
	if err != nil {
		t.Fatal(err)
	}
	b.WithClock(clock).WithBilibili(true)

	// 1. Trigger 3 failures on sh-bad for Douyin -> enters 5s cooldown, while Bilibili on sh-bad stays healthy.
	b.recordNodeFailure("sh-bad", TaskDouyin)
	b.recordNodeFailure("sh-bad", TaskDouyin)
	if _, cooling := b.nodeCooldownUntilLocked("sh-bad", TaskDouyin, clock()); cooling {
		t.Fatal("2 failures must not trigger cooldown yet")
	}
	b.recordNodeFailure("sh-bad", TaskDouyin)
	until, cooling := b.nodeCooldownUntilLocked("sh-bad", TaskDouyin, clock())
	if !cooling || !until.Equal(clock().Add(nodeCooldownBase)) {
		t.Fatalf("3rd failure cooldown = (%v, %v), want +5s", until, cooling)
	}
	if _, biliCooling := b.nodeCooldownUntilLocked("sh-bad", TaskBilibili, clock()); biliCooling {
		t.Fatal("Douyin cooldown must not poison Bilibili health on the same node")
	}

	// 2. Direct dispatch prefers healthy sh-good over in-cooldown sh-bad even if sh-bad arrived earlier.
	b.mu.Lock()
	b.waiting = []*pullWaiter{
		{ctx: context.Background(), protocol: ProtocolV2, douyin: true, bilibili: true, nodeID: "sh-bad", job: make(chan pullDispatch, 1)},
		{ctx: context.Background(), protocol: ProtocolV2, douyin: true, bilibili: true, nodeID: "sh-good", job: make(chan pullDispatch, 1)},
	}
	if idx := b.selectMatchingWaiterLocked(ProtocolV2, ""); idx != 1 {
		b.mu.Unlock()
		t.Fatalf("selectMatchingWaiterLocked(Douyin) = %d, want 1 (sh-good)", idx)
	}
	// Bilibili on sh-bad is still healthy (index 0 FIFO).
	if idx := b.selectMatchingWaiterLocked(ProtocolV2, TaskBilibili); idx != 0 {
		b.mu.Unlock()
		t.Fatalf("selectMatchingWaiterLocked(Bilibili) = %d, want 0 (sh-bad healthy for bilibili)", idx)
	}
	b.mu.Unlock()

	// 3. Fail-open anti-deadlock: when ALL nodes are in cooldown, dispatch still selects earliest-expiring cooldown.
	b.recordNodeFailure("sh-bad", TaskDouyin) // 4th strike -> +10s
	b.recordNodeFailure("sh-good", TaskDouyin)
	b.recordNodeFailure("sh-good", TaskDouyin)
	b.recordNodeFailure("sh-good", TaskDouyin) // 3rd strike -> +5s (expires sooner than sh-bad!)
	b.mu.Lock()
	if idx := b.selectMatchingWaiterLocked(ProtocolV2, ""); idx != 1 {
		b.mu.Unlock()
		t.Fatalf("fail-open all-cooldown selection = %d, want 1 (earliest expiring sh-good)", idx)
	}
	b.mu.Unlock()

	// 4. Half-open expiry + success clears streak & cooldown.
	advance(nodeCooldownBase + time.Second)
	if _, still := b.nodeCooldownUntilLocked("sh-good", TaskDouyin, clock()); still {
		t.Fatal("sh-good cooldown should have expired for half-open probe")
	}
	b.recordNodeSuccess("sh-good", TaskDouyin)
	b.recordNodeFailure("sh-good", TaskDouyin)
	if _, still := b.nodeCooldownUntilLocked("sh-good", TaskDouyin, clock()); still {
		t.Fatal("success must reset failure streak so a single failure does not immediately re-cooldown")
	}
}

func TestPullBrokerPerNodeClaimCapAndTaskCapabilitySymmetry(t *testing.T) {
	t.Parallel()
	b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 8, MaxClaimsPerNode: 2})
	if err != nil {
		t.Fatal(err)
	}
	b.pullWait = 2 * time.Second
	b.WithBilibili(true)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	// 1. Node A occupies its 2 per-node claim slots -> 3rd claim from Node A gets 429, while Node B succeeds!
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
				ProtocolHeader: "2",
				TasksHeader:    TaskDouyin + "," + TaskBilibili,
				NodeIDHeader:   "sh-a",
			})
		}()
	}
	waitForPullCount(t, b, 2)

	thirdA := pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
		ProtocolHeader: "2",
		TasksHeader:    TaskDouyin,
		NodeIDHeader:   "sh-a",
	})
	if thirdA.Code != http.StatusTooManyRequests {
		t.Fatalf("3rd claim from sh-a = %d, want 429", thirdA.Code)
	}

	// Node B advertising Bilibili-only (no douyin) must be accepted AND never receive Douyin tasks.
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    TaskBilibili,
			NodeIDHeader:   "sh-bili-only",
		})
	}()
	waitForPullCount(t, b, 3)

	b.mu.Lock()
	matchedDouyin := 0
	for _, w := range b.waiting {
		if w.nodeID == "sh-bili-only" && waiterMatchesTask(w.protocol, w.douyin, w.bilibili, ProtocolV2, "") {
			matchedDouyin++
		}
	}
	b.mu.Unlock()
	if matchedDouyin != 0 {
		t.Fatal("bilibili-only worker must never match Douyin tasks")
	}

	cancel()
	wg.Wait()
}

func TestPullWorkerClockDriftHeaderAndGracefulShutdownDrain(t *testing.T) {
	t.Parallel()
	const origin = "https://japan.example.org"

	t.Run("clock_drift_tolerated_via_remaining_ms_header", func(t *testing.T) {
		t.Parallel()
		var resultPosted atomic.Bool
		control := resolveExecutor(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
			switch strings.TrimPrefix(req.URL, origin) {
			case ClaimPath:
				// Simulate Tokyo clock 60s behind Shanghai: absolute DeadlineMS is in the past,
				// but RemainingMSHeader supplies the true 5000ms relative budget.
				job := PullJob{
					TaskID:     strings.Repeat("a", 32),
					AttemptID:  strings.Repeat("b", 32),
					VideoID:    wireVideo,
					DeadlineMS: time.Now().Add(-60 * time.Second).UnixMilli(),
				}
				raw, _ := json.Marshal(job)
				hdr := http.Header{}
				hdr.Set(RemainingMSHeader, strconv.Itoa(5000))
				return fetch.Response{
					StatusCode: http.StatusOK,
					Header:     hdr,
					Body:       raw,
				}, nil
			case ResultPath:
				resultPosted.Store(true)
				return fetch.Response{StatusCode: http.StatusNoContent}, nil
			default:
				return fetch.Response{}, errors.New("unexpected path")
			}
		})
		p := resolverFunc(func(_ context.Context, _ string) ([]unified.Object, error) {
			return []unified.Object{deliveryRow("v26-cold.douyinvod.com", "objectA", "ok")}, nil
		})
		w, err := NewPullWorker(origin, wireToken, control, p)
		if err != nil {
			t.Fatal(err)
		}
		claimed, err := w.runOnce(t.Context())
		if err != nil || !claimed || !resultPosted.Load() {
			t.Fatalf("runOnce under clock skew = (claimed=%v, posted=%v, err=%v), want (true, true, nil)", claimed, resultPosted.Load(), err)
		}
	})

	t.Run("graceful_sigterm_drain_completes_inflight_task", func(t *testing.T) {
		t.Parallel()
		b, err := NewPullBroker(wireToken)
		if err != nil {
			t.Fatal(err)
		}
		b.lookup = func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		}
		srv := httptest.NewTLSServer(b)
		defer srv.Close()
		control := controlTransportForTLS(srv, origin)

		probeStarted := make(chan struct{})
		allowFinish := make(chan struct{})
		p := resolverFunc(func(ctx context.Context, _ string) ([]unified.Object, error) {
			close(probeStarted)
			select {
			case <-allowFinish:
				return []unified.Object{deliveryRow("v26-cold.douyinvod.com", "objectA", "drained")}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		})
		w, err := NewPullWorker(origin, wireToken, control, p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.WithWorkers(2); err != nil {
			t.Fatal(err)
		}
		w.WithShutdownDrain(3 * time.Second)

		wCtx, wCancel := context.WithCancel(t.Context())
		wDone := make(chan error, 1)
		go func() { wDone <- w.Run(wCtx) }()
		waitForPullCount(t, b, 2)

		resCh := make(chan []unified.Object, 1)
		errCh := make(chan error, 1)
		go func() {
			rows, resolveErr := b.ResolveOriginal(t.Context(), wireVideo)
			if resolveErr != nil {
				errCh <- resolveErr
				return
			}
			resCh <- rows
		}()

		select {
		case <-probeStarted:
		case <-time.After(3 * time.Second):
			t.Fatal("probe did not start")
		}

		// Trigger SIGTERM cancellation while probe is in-flight!
		wCancel()
		time.Sleep(50 * time.Millisecond)
		close(allowFinish)

		select {
		case rows := <-resCh:
			if len(rows) == 0 {
				t.Fatal("expected non-empty drained result")
			}
		case resolveErr := <-errCh:
			t.Fatalf("in-flight task failed during graceful drain: %v", resolveErr)
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for drained result")
		}

		select {
		case <-wDone:
		case <-time.After(3 * time.Second):
			t.Fatal("worker did not exit after drain")
		}
		_ = bytes.NewReader(nil)
	})
}
