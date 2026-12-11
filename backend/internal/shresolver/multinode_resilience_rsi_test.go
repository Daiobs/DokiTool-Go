package shresolver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/bilibili"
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
		if w.nodeID == "sh-bili-only" && waiterMatchesTask(w.protocol, w.douyin, w.bilibili, w.bilibiliBVID, ProtocolV2, "") {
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

func TestPullBrokerPerNodeInflightPendingIsolationAndLegacyDefault(t *testing.T) {
	t.Parallel()
	b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 4, MaxClaimsPerNode: 1})
	if err != nil {
		t.Fatal(err)
	}
	b.pullWait = 2 * time.Second
	b.WithLookupNetIP(func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	})

	// 1. Greedy node claims task #1 and does NOT post /result (its /claim HTTP handler has already returned!).
	task1Ctx, task1Cancel := context.WithCancel(t.Context())
	defer task1Cancel()
	claim1 := make(chan PullJob, 1)
	go func() {
		rec := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    TaskDouyin,
			NodeIDHeader:   "sh-greedy",
		})
		if rec.Code != http.StatusOK {
			t.Errorf("sh-greedy first claim = %d, want 200", rec.Code)
			claim1 <- PullJob{}
			return
		}
		var job PullJob
		_ = json.Unmarshal(rec.Body.Bytes(), &job)
		claim1 <- job
	}()
	waitForPullCount(t, b, 1)

	task1Done := make(chan error, 1)
	go func() {
		_, rErr := b.ResolveWork(task1Ctx, "7673404708262453111")
		task1Done <- rErr
	}()
	job1 := <-claim1
	if job1.TaskID == "" {
		t.Fatal("expected sh-greedy to receive job #1")
	}

	// 2. While job #1 is still pending (unreported), sh-greedy may open at most 1 idle
	//    waiting /claim (a concurrent 2nd waiting /claim gets 429), AND MUST NOT be
	//    dispatched a 2nd pending job (slots 2..4 remain strictly protected for siblings).
	b.queueWait = 120 * time.Millisecond
	greedyWaitCtx, greedyWaitCancel := context.WithCancel(t.Context())
	defer greedyWaitCancel()
	greedyWait2 := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		greedyWait2 <- pullTestRequestWithHeaders(b, greedyWaitCtx, ClaimPath, wireToken, nil, map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    TaskDouyin,
			NodeIDHeader:   "sh-greedy",
		})
	}()
	waitForPullCount(t, b, 1)

	extraGreedyClaim := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
		ProtocolHeader: "2",
		TasksHeader:    TaskDouyin,
		NodeIDHeader:   "sh-greedy",
	})
	if extraGreedyClaim.Code != http.StatusTooManyRequests {
		t.Fatalf("2nd concurrent /claim from sh-greedy = %d, want 429", extraGreedyClaim.Code)
	}

	// Send a 2nd ResolveWork with only sh-greedy waiting: broker MUST refuse to dispatch
	// it to sh-greedy (queue times out cleanly), so sh-greedy never exceeds 1/4 pending slots.
	if _, rErr := b.ResolveWork(t.Context(), "7673404708262453119"); rErr == nil {
		t.Fatal("expected broker to refuse dispatching 2nd pending task to sh-greedy at MaxClaimsPerNode=1")
	}

	b.mu.Lock()
	pendingCount := len(b.pending)
	b.mu.Unlock()
	if pendingCount != 1 {
		t.Fatalf("pending count = %d, want 1 (greedy node must not occupy slots 2..4)", pendingCount)
	}

	// 3. Meanwhile healthy sibling sh-good can still claim and complete work cleanly even
	//    while sh-greedy holds its 1 pending slot + 1 waiting poll.
	goodClaim := make(chan PullJob, 1)
	go func() {
		rec := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    TaskDouyin,
			NodeIDHeader:   "sh-good",
		})
		var job PullJob
		_ = json.Unmarshal(rec.Body.Bytes(), &job)
		goodClaim <- job
	}()
	waitForPullCount(t, b, 2)
	goodDone := make(chan error, 1)
	go func() {
		_, rErr := b.ResolveWork(t.Context(), "7673404708262453112")
		goodDone <- rErr
	}()
	job2 := <-goodClaim
	validWork, _ := json.Marshal(WorkResponse{
		Protocol:   ProtocolV2,
		AwemeID:    "7673404708262453112",
		Candidates: []Candidate{},
	})
	resBody, _ := json.Marshal(PullResult{PullJob: job2, Result: validWork})
	if ack := pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, resBody, nil); ack.Code != http.StatusNoContent {
		t.Fatalf("sh-good /result = %d, want 204", ack.Code)
	}
	if rErr := <-goodDone; rErr != nil {
		t.Fatalf("sh-good ResolveWork failed: %v", rErr)
	}

	// 4. Once sh-greedy's pending task cancels/releases, its already-waiting /claim immediately
	//    becomes eligible to receive new work (and exits cleanly when canceled).
	task1Cancel()
	<-task1Done
	task3Done := make(chan error, 1)
	go func() {
		_, rErr := b.ResolveWork(t.Context(), "7673404708262453113")
		task3Done <- rErr
	}()
	rec3 := <-greedyWait2
	if rec3.Code != http.StatusOK {
		t.Fatalf("sh-greedy waiting claim after pending release = %d, want 200", rec3.Code)
	}
	var job3 PullJob
	_ = json.Unmarshal(rec3.Body.Bytes(), &job3)
	validWork3, _ := json.Marshal(WorkResponse{
		Protocol:   ProtocolV2,
		AwemeID:    "7673404708262453113",
		Candidates: []Candidate{},
	})
	resBody3, _ := json.Marshal(PullResult{PullJob: job3, Result: validWork3})
	if ack := pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, resBody3, nil); ack.Code != http.StatusNoContent {
		t.Fatalf("sh-greedy /result #3 = %d, want 204", ack.Code)
	}
	if rErr := <-task3Done; rErr != nil {
		t.Fatalf("sh-greedy ResolveWork #3 failed: %v", rErr)
	}

	// 5. Legacy workers omitting X-DokiTool-Shanghai-Node-ID collapse into "default" and share
	//    MaxClaimsPerNode (cannot bypass per-node cap by omitting the header).
	legacyCtx, legacyCancel := context.WithCancel(t.Context())
	defer legacyCancel()
	var legacyWG sync.WaitGroup
	legacyWG.Add(1)
	go func() {
		defer legacyWG.Done()
		_ = pullTestRequestWithHeaders(b, legacyCtx, ClaimPath, wireToken, nil, map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    TaskDouyin,
		})
	}()
	waitForPullCount(t, b, 1)
	secondLegacy := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
		ProtocolHeader: "2",
		TasksHeader:    TaskDouyin,
	})
	if secondLegacy.Code != http.StatusTooManyRequests {
		t.Fatalf("2nd legacy default-id claim with MaxClaimsPerNode=1 = %d, want 429", secondLegacy.Code)
	}
	legacyCancel()
	legacyWG.Wait()
}

func TestPullBrokerBoundedNodeHistoryAndSiblingScan(t *testing.T) {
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

	b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 8})
	if err != nil {
		t.Fatal(err)
	}
	b.WithClock(clock).WithBilibili(true)
	b.pullWait = 2 * time.Second
	limit := b.maxNodeHistoryEntries()

	// Pin a live healthy worker "sh-live" in b.waiting; churn must never evict it.
	liveCtx, liveCancel := context.WithCancel(t.Context())
	defer liveCancel()
	var liveWG sync.WaitGroup
	liveWG.Add(1)
	go func() {
		defer liveWG.Done()
		_ = pullTestRequestWithHeaders(b, liveCtx, ClaimPath, wireToken, nil, map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    TaskDouyin + "," + TaskBilibili,
			NodeIDHeader:   "sh-live",
		})
	}()
	waitForPullCount(t, b, 1)

	// Churn 600 distinct legal node IDs within the active window (both Douyin & Bilibili).
	b.pullWait = 1 * time.Millisecond
	for i := range 600 {
		nid := fmt.Sprintf("sh-dyn-%04d", i)
		_ = pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    TaskDouyin + "," + TaskBilibili,
			NodeIDHeader:   nid,
		})
		advance(time.Millisecond)
		if i%50 == 0 {
			b.mu.Lock()
			nClaim := len(b.nodeLastClaim)
			b.mu.Unlock()
			if nClaim > limit {
				t.Fatalf("nodeLastClaim grew to %d > cap %d at iter %d", nClaim, limit, i)
			}
		}
	}

	b.mu.Lock()
	if len(b.nodeLastClaim) > limit {
		b.mu.Unlock()
		t.Fatalf("final len(nodeLastClaim) = %d, want <= %d", len(b.nodeLastClaim), limit)
	}
	if _, liveDouyin := b.nodeLastClaim[nodeHealthKey{nodeID: "sh-live", taskType: TaskDouyin}]; !liveDouyin {
		b.mu.Unlock()
		t.Fatal("active connected node sh-live was evicted from nodeLastClaim by ephemeral churn")
	}
	if !b.hasHealthySiblingLocked("sh-other", TaskDouyin, clock()) {
		b.mu.Unlock()
		t.Fatal("expected sh-live to be detected as healthy sibling")
	}
	b.mu.Unlock()

	// Churn 600 distinct legal node IDs into active cooldown simultaneously -> nodeHealth stays strictly bounded.
	for i := range 600 {
		nid := fmt.Sprintf("sh-fail-%04d", i)
		b.recordNodeFailure(nid, TaskDouyin)
		b.recordNodeFailure(nid, TaskDouyin)
		b.recordNodeFailure(nid, TaskDouyin)
		advance(time.Millisecond)
	}
	b.mu.Lock()
	healthLen := len(b.nodeHealth)
	b.mu.Unlock()
	if healthLen > limit {
		t.Fatalf("len(nodeHealth) under active-cooldown churn = %d, want <= %d", healthLen, limit)
	}

	// Advancing past PullWait + PullStaleClaimGrace lets hasHealthySiblingLocked purge stale entries.
	liveCancel()
	liveWG.Wait()
	advance(PullWait + PullStaleClaimGrace + time.Second)
	b.mu.Lock()
	if b.hasHealthySiblingLocked("sh-other", TaskDouyin, clock()) {
		b.mu.Unlock()
		t.Fatal("stale entries after PullWait+PullStaleClaimGrace must not count as healthy siblings")
	}
	if len(b.nodeLastClaim) != 0 {
		b.mu.Unlock()
		t.Fatalf("expected stale nodeLastClaim entries to be purged, remaining=%d", len(b.nodeLastClaim))
	}
	b.mu.Unlock()
}

func TestPullBrokerValidationFailureAttribution(t *testing.T) {
	t.Parallel()

	runDouyinWorkAttempt := func(t *testing.T, b *PullBroker, nodeID, awemeID string, resultPayload json.RawMessage) error {
		t.Helper()
		claimCh := make(chan PullJob, 1)
		go func() {
			rec := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
				ProtocolHeader: "2",
				TasksHeader:    TaskDouyin,
				NodeIDHeader:   nodeID,
			})
			var job PullJob
			_ = json.Unmarshal(rec.Body.Bytes(), &job)
			claimCh <- job
		}()
		waitForPullCount(t, b, 1)
		errCh := make(chan error, 1)
		go func() {
			_, rErr := b.ResolveWork(t.Context(), awemeID)
			errCh <- rErr
		}()
		job := <-claimCh
		body, _ := json.Marshal(PullResult{PullJob: job, Result: resultPayload})
		if ack := pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, body, nil); ack.Code != http.StatusNoContent {
			t.Fatalf("/result status = %d, want 204", ack.Code)
		}
		return <-errCh
	}

	validCandidate := func(obtainedAt int64) Candidate {
		return Candidate{
			URL:          "https://v3-dy-o.zjcdn.com" + mediaPath,
			ObtainedAt:   obtainedAt,
			PrefixSHA256: strings.Repeat("a", 64),
			Metadata: unified.Object{
				"width": 2160, "height": 3840, "size": 93733891, "bit_rate": 54730256,
				"duration": 13.667, "codec": "hevc", "metadata_source": "mp4", "has_audio": true,
			},
		}
	}

	t.Run("non_empty_ssrf_candidate_triggers_node_cooldown", func(t *testing.T) {
		t.Parallel()
		b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 8})
		if err != nil {
			t.Fatal(err)
		}
		b.pullWait = 2 * time.Second
		b.WithLookupNetIP(func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		})
		for i := range nodeCooldownThreshold {
			aweme := fmt.Sprintf("767340470826245331%d", i)
			raw, _ := json.Marshal(WorkResponse{
				Protocol:   ProtocolV2,
				AwemeID:    aweme,
				VideoID:    wireVideo,
				Candidates: []Candidate{validCandidate(time.Now().Unix())},
			})
			if rErr := runDouyinWorkAttempt(t, b, "sh-ssrf", aweme, raw); rErr == nil {
				t.Fatal("expected SSRF private IP candidate to fail validation")
			}
		}
		b.mu.Lock()
		_, cooling := b.nodeCooldownUntilLocked("sh-ssrf", TaskDouyin, b.currentTime())
		b.mu.Unlock()
		if !cooling {
			t.Fatal("non-empty SSRF-rejected responses must accumulate failures and cool down node")
		}
	})

	t.Run("non_empty_invalid_bilibili_payload_triggers_node_cooldown", func(t *testing.T) {
		t.Parallel()
		b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 8})
		if err != nil {
			t.Fatal(err)
		}
		b.pullWait = 2 * time.Second
		b.WithBilibili(true)
		b.WithLookupNetIP(func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})
		const bvid = "BV1GJ411x7h7"
		const cid int64 = 123456
		for range nodeCooldownThreshold {
			claimCh := make(chan PullJob, 1)
			go func() {
				rec := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
					ProtocolHeader: "2",
					TasksHeader:    TaskBilibili,
					NodeIDHeader:   "sh-bili-bad",
				})
				var job PullJob
				_ = json.Unmarshal(rec.Body.Bytes(), &job)
				claimCh <- job
			}()
			waitForPullCount(t, b, 1)
			errCh := make(chan error, 1)
			go func() {
				_, _, rErr := b.ResolveBilibiliPending(t.Context(), bvid, cid)
				errCh <- rErr
			}()
			job := <-claimCh
			// Non-empty Bilibili JSON whose URL is disallowed/invalid -> pre-DNS validation failure!
			badPlay, _ := json.Marshal(bilibili.ShanghaiPlay{
				BVID: bvid,
				CID:  cid,
				DashVideo: []bilibili.ShanghaiDashTrack{{
					ID:     80,
					Codecs: "avc1.640032",
					URLs:   []string{"https://evil.example.test/not-bilibili.m4s"},
				}},
			})
			body, _ := json.Marshal(PullResult{PullJob: job, Result: badPlay})
			if ack := pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, body, nil); ack.Code != http.StatusNoContent {
				t.Fatalf("/result status = %d, want 204", ack.Code)
			}
			if rErr := <-errCh; rErr == nil {
				t.Fatal("expected disallowed Bilibili URL payload to fail validation")
			}
		}
		b.mu.Lock()
		_, cooling := b.nodeCooldownUntilLocked("sh-bili-bad", TaskBilibili, b.currentTime())
		b.mu.Unlock()
		if !cooling {
			t.Fatal("non-empty invalid Bilibili payload must accumulate failures and cool down node")
		}
	})

	t.Run("tokyo_dns_timeout_and_servfail_do_not_penalize_node", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name   string
			lookup func(context.Context, string, string) ([]netip.Addr, error)
		}{
			{
				name: "dns_timeout",
				lookup: func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
					return nil, context.DeadlineExceeded
				},
			},
			{
				name: "dns_servfail",
				lookup: func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
					return nil, errors.New("temporary dns servfail")
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 8})
				if err != nil {
					t.Fatal(err)
				}
				b.pullWait = 2 * time.Second
				b.WithLookupNetIP(tc.lookup)
				for i := range nodeCooldownThreshold + 1 {
					aweme := fmt.Sprintf("767340470826245341%d", i)
					raw, _ := json.Marshal(WorkResponse{
						Protocol:   ProtocolV2,
						AwemeID:    aweme,
						VideoID:    wireVideo,
						Candidates: []Candidate{validCandidate(time.Now().Unix())},
					})
					if rErr := runDouyinWorkAttempt(t, b, "sh-healthy", aweme, raw); rErr == nil {
						t.Fatal("expected DNS failure to fail validation")
					}
				}
				b.mu.Lock()
				st := b.nodeHealth[nodeHealthKey{nodeID: "sh-healthy", taskType: TaskDouyin}]
				b.mu.Unlock()
				if st.streak != 0 {
					t.Fatalf("%s must not penalize Shanghai node: streak=%d", tc.name, st.streak)
				}
			})
		}
	})

	t.Run("v1_valid_empty_candidates_for_1080p_does_not_penalize_node", func(t *testing.T) {
		t.Parallel()
		b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 8})
		if err != nil {
			t.Fatal(err)
		}
		b.pullWait = 2 * time.Second
		for range nodeCooldownThreshold + 1 {
			claimCh := make(chan PullJob, 1)
			go func() {
				rec := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
					NodeIDHeader: "sh-v1-ok",
				})
				var job PullJob
				_ = json.Unmarshal(rec.Body.Bytes(), &job)
				claimCh <- job
			}()
			waitForPullCount(t, b, 1)
			errCh := make(chan error, 1)
			go func() {
				_, rErr := b.ResolveOriginal(t.Context(), wireVideo)
				errCh <- rErr
			}()
			job := <-claimCh
			emptyV1, _ := json.Marshal(Response{VideoID: wireVideo, Candidates: []Candidate{}})
			body, _ := json.Marshal(PullResult{PullJob: job, Result: emptyV1})
			if ack := pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, body, nil); ack.Code != http.StatusNoContent {
				t.Fatalf("/result status = %d, want 204", ack.Code)
			}
			if rErr := <-errCh; rErr == nil {
				t.Fatal("expected empty v1 original response to return errUnavailable")
			}
		}
		b.mu.Lock()
		st := b.nodeHealth[nodeHealthKey{nodeID: "sh-v1-ok", taskType: TaskDouyin}]
		b.mu.Unlock()
		if st.streak != 0 {
			t.Fatalf("healthy v1 1080p empty candidates must not penalize node: streak=%d", st.streak)
		}
	})
}

func TestPullBrokerAcquireTaskCooldownIsolationWhenHealthySiblingBusy(t *testing.T) {
	t.Parallel()

	t.Run("defers_cooling_waiter_when_healthy_sibling_is_busy_in_pending", func(t *testing.T) {
		t.Parallel()
		b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 8})
		if err != nil {
			t.Fatal(err)
		}
		b.pullWait = 2 * time.Second
		b.queueWait = 500 * time.Millisecond
		b.WithLookupNetIP(func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
		})

		// Put sh-bad into Douyin cooldown (3 consecutive failures).
		for range nodeCooldownThreshold {
			b.recordNodeFailure("sh-bad", TaskDouyin)
		}

		// 1. Healthy sibling sh-good claims job #1 and stays busy in b.pending (b.waiting becomes empty).
		goodClaim1 := make(chan PullJob, 1)
		go func() {
			rec := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
				ProtocolHeader: "2",
				TasksHeader:    TaskDouyin,
				NodeIDHeader:   "sh-good",
			})
			var job PullJob
			_ = json.Unmarshal(rec.Body.Bytes(), &job)
			goodClaim1 <- job
		}()
		waitForPullCount(t, b, 1)

		goodTask1Done := make(chan error, 1)
		go func() {
			_, rErr := b.ResolveWork(t.Context(), "7673404708262453501")
			goodTask1Done <- rErr
		}()
		job1 := <-goodClaim1

		// 2. While sh-good is busy in b.pending, fast-failing sh-bad sits idle in b.waiting.
		badCtx, badCancel := context.WithCancel(t.Context())
		defer badCancel()
		badRecCh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			badRecCh <- pullTestRequestWithHeaders(b, badCtx, ClaimPath, wireToken, nil, map[string]string{
				ProtocolHeader: "2",
				TasksHeader:    TaskDouyin,
				NodeIDHeader:   "sh-bad",
			})
		}()
		waitForPullCount(t, b, 1)

		// 3. New ResolveWork #2 arrives: acquireTask MUST NOT direct-dispatch to cooling sh-bad;
		//    it enters b.queue so sh-good receives it after finishing job #1 and re-claiming.
		task2Done := make(chan error, 1)
		go func() {
			_, rErr := b.ResolveWork(t.Context(), "7673404708262453502")
			task2Done <- rErr
		}()

		// Wait until task #2 is queued in b.queue while sh-bad stays untouched in b.waiting.
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			b.mu.Lock()
			qLen := len(b.queue)
			wLen := len(b.waiting)
			b.mu.Unlock()
			if qLen == 1 && wLen == 1 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		b.mu.Lock()
		if len(b.queue) != 1 || len(b.waiting) != 1 || b.waiting[0].nodeID != "sh-bad" {
			b.mu.Unlock()
			t.Fatalf("expected task #2 queued while sh-bad deferred: queue=%d waiting=%d", len(b.queue), len(b.waiting))
		}
		b.mu.Unlock()

		// Complete job #1 on sh-good, then sh-good immediately re-claims and pops queued task #2!
		work1, _ := json.Marshal(WorkResponse{Protocol: ProtocolV2, AwemeID: "7673404708262453501", Candidates: []Candidate{}})
		body1, _ := json.Marshal(PullResult{PullJob: job1, Result: work1})
		if ack := pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, body1, nil); ack.Code != http.StatusNoContent {
			t.Fatalf("job1 /result = %d, want 204", ack.Code)
		}
		if rErr := <-goodTask1Done; rErr != nil {
			t.Fatalf("job1 ResolveWork failed: %v", rErr)
		}

		goodClaim2 := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    TaskDouyin,
			NodeIDHeader:   "sh-good",
		})
		if goodClaim2.Code != http.StatusOK {
			t.Fatalf("sh-good 2nd /claim = %d, want 200 (popping queued task #2)", goodClaim2.Code)
		}
		var job2 PullJob
		_ = json.Unmarshal(goodClaim2.Body.Bytes(), &job2)
		if job2.AwemeID != "7673404708262453502" {
			t.Fatalf("sh-good received aweme=%q, want 7673404708262453502", job2.AwemeID)
		}
		work2, _ := json.Marshal(WorkResponse{Protocol: ProtocolV2, AwemeID: "7673404708262453502", Candidates: []Candidate{}})
		body2, _ := json.Marshal(PullResult{PullJob: job2, Result: work2})
		if ack := pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, body2, nil); ack.Code != http.StatusNoContent {
			t.Fatalf("job2 /result = %d, want 204", ack.Code)
		}
		if rErr := <-task2Done; rErr != nil {
			t.Fatalf("task2 ResolveWork failed: %v", rErr)
		}

		badCancel()
		if rec := <-badRecCh; rec.Code != http.StatusNoContent {
			t.Fatalf("cooling sh-bad should have stayed idle until cancel (204), got %d", rec.Code)
		}
	})

	t.Run("fails_open_when_all_nodes_are_in_cooldown", func(t *testing.T) {
		t.Parallel()
		b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 8})
		if err != nil {
			t.Fatal(err)
		}
		b.pullWait = 2 * time.Second
		b.queueWait = 500 * time.Millisecond

		// Both sh-a and sh-b are in cooldown (sh-b has shorter remaining cooldown -> fail-open selects sh-b).
		for range nodeCooldownThreshold + 1 {
			b.recordNodeFailure("sh-a", TaskDouyin)
		}
		for range nodeCooldownThreshold {
			b.recordNodeFailure("sh-b", TaskDouyin)
		}
		b.mu.Lock()
		b.recordNodeClaimLocked("sh-a", TaskDouyin, b.currentTime())
		b.mu.Unlock()

		bClaim := make(chan PullJob, 1)
		go func() {
			rec := pullTestRequestWithHeaders(b, t.Context(), ClaimPath, wireToken, nil, map[string]string{
				ProtocolHeader: "2",
				TasksHeader:    TaskDouyin,
				NodeIDHeader:   "sh-b",
			})
			var job PullJob
			_ = json.Unmarshal(rec.Body.Bytes(), &job)
			bClaim <- job
		}()
		waitForPullCount(t, b, 1)

		done := make(chan error, 1)
		go func() {
			_, rErr := b.ResolveWork(t.Context(), "7673404708262453509")
			done <- rErr
		}()
		select {
		case job := <-bClaim:
			if job.AwemeID != "7673404708262453509" {
				t.Fatalf("unexpected fail-open job: %+v", job)
			}
			work, _ := json.Marshal(WorkResponse{Protocol: ProtocolV2, AwemeID: "7673404708262453509", Candidates: []Candidate{}})
			body, _ := json.Marshal(PullResult{PullJob: job, Result: work})
			_ = pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, body, nil)
		case <-time.After(2 * time.Second):
			t.Fatal("all-cooldown fail-open did not dispatch immediately")
		}
		if rErr := <-done; rErr != nil {
			t.Fatalf("fail-open ResolveWork failed: %v", rErr)
		}
	})
}

func TestPullBrokerAcquireTaskCanceledRaceWakesQueuedPeer(t *testing.T) {
	t.Parallel()
	b, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: 1})
	if err != nil {
		t.Fatal(err)
	}
	b.pullWait = 2 * time.Second
	b.queueWait = 2 * time.Second

	// Mark a recent claim so acquireTask enters the bounded queue.
	b.mu.Lock()
	b.lastClaimAt = b.currentTime()
	// Pre-occupy the single pending slot with a dummy task that we will hand to entry1.
	t1 := b.newPullTaskLocked(t.Context(), ProtocolV2, "", "", "7673404708262453601", "", 0, 0, "sh-1")
	b.mu.Unlock()

	// Enqueue a second waiting entry (entry2) while b.waiting is empty so acquireTask enqueues entry1.
	w2Job := make(chan pullDispatch, 1)
	e2Ready := make(chan pullQueueOutcome, 1)
	b.mu.Lock()
	b.queue = append(b.queue, &pullQueueEntry{
		ctx:      t.Context(),
		protocol: ProtocolV2,
		awemeID:  "7673404708262453602",
		ready:    e2Ready,
	})
	b.mu.Unlock()

	// Start acquireTask for a caller whose ctx is canceled right after entry1 receives t1.
	canceledCtx, cancel := context.WithCancel(t.Context())
	acqDone := make(chan error, 1)
	go func() {
		_, _, aErr := b.acquireTask(canceledCtx, ProtocolV2, "", "", "7673404708262453601", "", 0, 0)
		acqDone <- aErr
	}()

	// Wait until acquireTask has appended its entry (now queue has 2 items: e2 + entry1),
	// then register waiting worker w2 (blocked only because len(b.pending) == MaxCapacity).
	deadline := time.Now().Add(2 * time.Second)
	var entry1 *pullQueueEntry
	for time.Now().Before(deadline) {
		b.mu.Lock()
		if len(b.queue) == 2 {
			entry1 = b.queue[1]
			entry1.done = true
			b.queue = slices.Delete(b.queue, 1, 2)
			b.waiting = append(b.waiting, &pullWaiter{
				ctx:      t.Context(),
				protocol: ProtocolV2,
				douyin:   true,
				nodeID:   "sh-1",
				job:      w2Job,
			})
			b.mu.Unlock()
			break
		}
		b.mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}
	if entry1 == nil {
		t.Fatal("acquireTask did not enqueue entry1")
	}

	// Trigger the race: cancel canceledCtx AND deliver t1 to entry1.ready simultaneously.
	cancel()
	entry1.ready <- pullQueueOutcome{task: t1}

	if aErr := <-acqDone; !errors.Is(aErr, context.Canceled) {
		t.Fatalf("acquireTask canceled race err = %v, want context.Canceled", aErr)
	}

	// Releasing t1 from b.pending inside acquireTask MUST immediately wake e2 & dispatch to w2!
	select {
	case out := <-e2Ready:
		if out.task == nil || out.task.job.AwemeID != "7673404708262453602" {
			t.Fatalf("unexpected e2 wakeup outcome: %+v", out)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("releasing abandoned pending slot in acquireTask did not wake queued peer")
	}
	select {
	case disp := <-w2Job:
		if disp.job.AwemeID != "7673404708262453602" {
			t.Fatalf("unexpected w2 dispatch: %+v", disp.job)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("waiting worker w2 did not receive dispatched job after acquireTask slot release")
	}
}
