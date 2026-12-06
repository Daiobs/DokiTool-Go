package shresolver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func pullTestRequestWithHeaders(b *PullBroker, ctx context.Context, path, token string, body []byte, hdrs map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, path, strings.NewReader(string(body)))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range hdrs {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	b.ServeHTTP(w, r)
	return w
}

func newTestMultiNodeBroker(t *testing.T, cfg PullBrokerConfig) *PullBroker {
	t.Helper()
	b, err := NewPullBrokerWithConfig(wireToken, cfg)
	if err != nil {
		t.Fatalf("NewPullBrokerWithConfig(%+v): %v", cfg, err)
	}
	b.now = func() time.Time { return time.Unix(wireNow, 0) }
	b.lookup = func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	}
	return b
}

func TestNormalizeNodeSlugAndWithNodeIdentity(t *testing.T) {
	valid := []string{
		"sh-1",
		"shanghai_02",
		"cn.east.1",
		"A1",
		strings.Repeat("a", 64),
	}
	for _, s := range valid {
		if got := NormalizeNodeSlug(s); got != s {
			t.Fatalf("NormalizeNodeSlug(%q) = %q, want %q", s, got, s)
		}
	}
	if got := NormalizeNodeSlug("  sh-1  "); got != "sh-1" {
		t.Fatalf("NormalizeNodeSlug trimmed = %q, want sh-1", got)
	}

	invalid := []string{
		"",
		"   ",
		"-sh1",
		".sh1",
		"_sh1",
		"sh 1",
		"sh/1",
		"../etc/passwd",
		"sh-1\r\nX-Injected: 1",
		"上海-1",
		strings.Repeat("a", 65),
	}
	for _, s := range invalid {
		if got := NormalizeNodeSlug(s); got != "" {
			t.Fatalf("NormalizeNodeSlug(%q) = %q, want empty", s, got)
		}
	}

	var gotNodeHeader, gotRegionHeader string
	ex := resolveExecutor(func(_ context.Context, r fetch.Request) (fetch.Response, error) {
		gotNodeHeader = r.Header.Get(NodeIDHeader)
		gotRegionHeader = r.Header.Get(NodeRegionHeader)
		return fetch.Response{StatusCode: http.StatusNoContent}, nil
	})
	p := resolverFunc(func(context.Context, string) ([]unified.Object, error) { return nil, nil })
	w, err := NewPullWorker("https://japan.example.org", wireToken, ex, p)
	if err != nil {
		t.Fatalf("NewPullWorker: %v", err)
	}
	if _, err := w.WithNodeIdentity("sh-1", "cn-shanghai"); err != nil {
		t.Fatalf("WithNodeIdentity valid failed: %v", err)
	}
	if w.nodeID != "sh-1" || w.nodeRegion != "cn-shanghai" {
		t.Fatalf("unexpected worker identity: nodeID=%q region=%q", w.nodeID, w.nodeRegion)
	}
	if _, err := w.runOnce(t.Context()); err != nil {
		t.Fatalf("runOnce with identity: %v", err)
	}
	if gotNodeHeader != "sh-1" || gotRegionHeader != "cn-shanghai" {
		t.Fatalf("claim headers = (%q, %q), want (sh-1, cn-shanghai)", gotNodeHeader, gotRegionHeader)
	}
	if _, err := w.WithNodeIdentity("", ""); err != nil {
		t.Fatalf("WithNodeIdentity empty unset failed: %v", err)
	}
	if _, err := w.runOnce(t.Context()); err != nil {
		t.Fatalf("runOnce without identity: %v", err)
	}
	if gotNodeHeader != "" || gotRegionHeader != "" {
		t.Fatalf("claim headers when unset = (%q, %q), want empty", gotNodeHeader, gotRegionHeader)
	}
	for _, bad := range []string{" ", " sh-1", "../evil", "sh 1", strings.Repeat("x", 65)} {
		if _, err := w.WithNodeIdentity(bad, "cn-shanghai"); err == nil {
			t.Fatalf("WithNodeIdentity accepted bad nodeID %q", bad)
		}
		if _, err := w.WithNodeIdentity("sh-1", bad); err == nil {
			t.Fatalf("WithNodeIdentity accepted bad region %q", bad)
		}
	}
}

func TestPullBrokerConfigValidation(t *testing.T) {
	def, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{})
	if err != nil {
		t.Fatalf("default config failed: %v", err)
	}
	if def.MaxCapacity() != DefaultPullCapacity {
		t.Fatalf("default MaxCapacity = %d, want %d", def.MaxCapacity(), DefaultPullCapacity)
	}
	if def.QueueWait() != DefaultPullQueueWait {
		t.Fatalf("default QueueWait = %v, want %v", def.QueueWait(), DefaultPullQueueWait)
	}

	minCap, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: MinPullCapacity, QueueWait: 0, QueueWaitSet: true})
	if err != nil {
		t.Fatalf("min config failed: %v", err)
	}
	if minCap.MaxCapacity() != MinPullCapacity || minCap.QueueWait() != 0 {
		t.Fatalf("unexpected min config: cap=%d wait=%v", minCap.MaxCapacity(), minCap.QueueWait())
	}

	maxCap, err := NewPullBrokerWithConfig(wireToken, PullBrokerConfig{MaxCapacity: MaxPullCapacity, QueueWait: MaxPullQueueWait, QueueWaitSet: true})
	if err != nil {
		t.Fatalf("max config failed: %v", err)
	}
	if maxCap.MaxCapacity() != MaxPullCapacity || maxCap.QueueWait() != MaxPullQueueWait {
		t.Fatalf("unexpected max config: cap=%d wait=%v", maxCap.MaxCapacity(), maxCap.QueueWait())
	}

	for _, bad := range []PullBrokerConfig{
		{MaxCapacity: -1},
		{MaxCapacity: MaxPullCapacity + 1},
		{QueueWait: -time.Millisecond, QueueWaitSet: true},
		{QueueWait: MaxPullQueueWait + time.Millisecond, QueueWaitSet: true},
		{QueueWait: -time.Millisecond},
		{QueueWait: MaxPullQueueWait + time.Millisecond},
	} {
		if _, err := NewPullBrokerWithConfig(wireToken, bad); err == nil {
			t.Fatalf("expected invalid config %+v to fail", bad)
		}
	}
}

func TestPullBrokerMultiNodeBalancedDispatchAndLeastInflight(t *testing.T) {
	b := newTestMultiNodeBroker(t, PullBrokerConfig{MaxCapacity: 16})
	b.pullWait = 3 * time.Second

	// Register 2 waiting claims from sh-1 and 2 from sh-2 (sh-1 arrives first).
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	type claimRes struct {
		node string
		rec  *httptest.ResponseRecorder
	}
	claims := make(chan claimRes, 4)
	for _, node := range []string{"sh-1", "sh-1", "sh-2", "sh-2"} {
		node := node
		go func() {
			rec := pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
				NodeIDHeader:     node,
				NodeRegionHeader: "cn-shanghai",
			})
			claims <- claimRes{node: node, rec: rec}
		}()
	}
	waitForPullCount(t, b, 4)

	snap := b.ShanghaiStatsSnapshot()
	if snap.WaitingWorkers != 4 || snap.ConnectedNodes != 2 {
		t.Fatalf("initial snap = %+v, want waiting=4 connected_nodes=2", snap)
	}

	// Dispatch two concurrent ResolveOriginal tasks while both stay in flight:
	// First goes to sh-1 (0 inflight, earliest), second MUST go to sh-2 (0 inflight < sh-1's 1 inflight)!
	resolveDone := make(chan error, 2)
	for i := 0; i < 2; i++ {
		go func() {
			rows, err := b.ResolveOriginal(ctx, wireVideo)
			if err == nil && len(rows) != 1 {
				err = fmt.Errorf("unexpected rows: %v", rows)
			}
			resolveDone <- err
		}()
	}

	gotNodes := make(map[string]int)
	var jobs []PullJob
	for i := 0; i < 2; i++ {
		select {
		case c := <-claims:
			var j PullJob
			if c.rec.Code != http.StatusOK || json.Unmarshal(c.rec.Body.Bytes(), &j) != nil {
				t.Fatalf("bad lease on %s: status=%d body=%s", c.node, c.rec.Code, c.rec.Body.String())
			}
			gotNodes[c.node]++
			jobs = append(jobs, j)
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for balanced leases")
		}
	}
	if gotNodes["sh-1"] != 1 || gotNodes["sh-2"] != 1 {
		t.Fatalf("concurrent dispatch not balanced across nodes: got %v, want sh-1:1 sh-2:1", gotNodes)
	}

	// Complete both leases and verify sequential round-robin tie-breaking when both nodes have 0 inflight.
	for _, j := range jobs {
		if code := postPullTest(b, j, goodResponse()); code != http.StatusNoContent {
			t.Fatalf("result post status = %d, want 204", code)
		}
	}
	for i := 0; i < 2; i++ {
		if err := <-resolveDone; err != nil {
			t.Fatalf("resolve %d failed: %v", i, err)
		}
	}

	// Now 1 waiting worker remains on sh-1 and 1 on sh-2; sh-2 was dispatched second,
	// so next idle dispatch must pick sh-1 (oldest dispatchSeq), then sh-2.
	var order []string
	for i := 0; i < 2; i++ {
		done := make(chan error, 1)
		go func() {
			_, err := b.ResolveOriginal(ctx, wireVideo)
			done <- err
		}()
		c := <-claims
		order = append(order, c.node)
		var j PullJob
		if err := json.Unmarshal(c.rec.Body.Bytes(), &j); err != nil {
			t.Fatalf("decode lease: %v", err)
		}
		if code := postPullTest(b, j, goodResponse()); code != http.StatusNoContent {
			t.Fatalf("result status = %d", code)
		}
		if err := <-done; err != nil {
			t.Fatalf("sequential resolve %d failed: %v", i, err)
		}
	}
	if order[0] == order[1] {
		t.Fatalf("sequential tie-break did not alternate across nodes: %v", order)
	}
}

func TestPullBrokerMultiNodeFailoverMidLoad(t *testing.T) {
	b := newTestMultiNodeBroker(t, PullBrokerConfig{MaxCapacity: 16})
	b.pullWait = 2 * time.Second

	startNodeLoop := func(ctx context.Context, nodeID string, handled *atomic.Int64) func() {
		var wg sync.WaitGroup
		for i := 0; i < 2; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for ctx.Err() == nil {
					rec := pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
						NodeIDHeader: nodeID,
					})
					if rec.Code != http.StatusOK {
						continue
					}
					var j PullJob
					if json.Unmarshal(rec.Body.Bytes(), &j) != nil {
						continue
					}
					handled.Add(1)
					_ = postPullTest(b, j, goodResponse())
				}
			}()
		}
		return wg.Wait
	}

	ctx1, cancel1 := context.WithCancel(t.Context())
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()

	var sh1Count, sh2Count atomic.Int64
	wait1 := startNodeLoop(ctx1, "sh-1", &sh1Count)
	wait2 := startNodeLoop(ctx2, "sh-2", &sh2Count)

	waitForPullCount(t, b, 4)
	if got := b.ShanghaiStatsSnapshot().ConnectedNodes; got != 2 {
		t.Fatalf("ConnectedNodes with 2 nodes = %d, want 2", got)
	}

	// Send 6 requests across both nodes.
	for i := 0; i < 6; i++ {
		if _, err := b.ResolveOriginal(t.Context(), wireVideo); err != nil {
			t.Fatalf("pre-failover resolve %d failed: %v", i, err)
		}
	}
	if sh1Count.Load() == 0 || sh2Count.Load() == 0 {
		t.Fatalf("expected both nodes to serve traffic before failover: sh1=%d sh2=%d", sh1Count.Load(), sh2Count.Load())
	}

	// Drop sh-1 abruptly; sh-2 must seamlessly serve all remaining tasks with zero errors.
	cancel1()
	wait1()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if b.ShanghaiStatsSnapshot().ConnectedNodes == 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := b.ShanghaiStatsSnapshot().ConnectedNodes; got != 1 {
		t.Fatalf("ConnectedNodes after sh-1 exit = %d, want 1", got)
	}

	sh2Before := sh2Count.Load()
	for i := 0; i < 6; i++ {
		if _, err := b.ResolveOriginal(t.Context(), wireVideo); err != nil {
			t.Fatalf("post-failover resolve %d failed: %v", i, err)
		}
	}
	if sh2Count.Load()-sh2Before != 6 {
		t.Fatalf("sh-2 post-failover count = %d, want 6", sh2Count.Load()-sh2Before)
	}

	cancel2()
	wait2()
}

func TestPullBrokerConfigurableMaxCapacityExceedsLegacy16(t *testing.T) {
	b := newTestMultiNodeBroker(t, PullBrokerConfig{MaxCapacity: 32})
	b.pullWait = 3 * time.Second

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	// 4 nodes x 6 workers = 24 concurrent claims (> legacy hardcoded 16!).
	const nodes = 4
	const workersPerNode = 6
	const totalWorkers = nodes * workersPerNode

	var wg sync.WaitGroup
	var rejected atomic.Int64
	for n := 1; n <= nodes; n++ {
		nodeID := fmt.Sprintf("sh-%d", n)
		for w := 0; w < workersPerNode; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				rec := pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
					NodeIDHeader: nodeID,
				})
				if rec.Code == http.StatusTooManyRequests {
					rejected.Add(1)
				}
			}()
		}
	}
	waitForPullCount(t, b, totalWorkers)

	snap := b.ShanghaiStatsSnapshot()
	if snap.WaitingWorkers != totalWorkers {
		t.Fatalf("WaitingWorkers = %d, want %d", snap.WaitingWorkers, totalWorkers)
	}
	if snap.ConnectedNodes != nodes {
		t.Fatalf("ConnectedNodes = %d, want %d", snap.ConnectedNodes, nodes)
	}
	if rejected.Load() != 0 {
		t.Fatalf("24 concurrent workers got %d 429s under MaxCapacity=32", rejected.Load())
	}

	// Fill remaining 8 slots up to 32, then verify 33rd claim gets 429 Too Many Requests.
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
				NodeIDHeader: "sh-5",
			})
		}()
	}
	waitForPullCount(t, b, 32)

	overflow := pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
		NodeIDHeader: "sh-overflow",
	})
	if overflow.Code != http.StatusTooManyRequests {
		t.Fatalf("33rd claim status = %d, want 429", overflow.Code)
	}

	cancel()
	wg.Wait()
}

func TestPullBrokerLegacyAndMaliciousNodeHeaderSanitization(t *testing.T) {
	b := newTestMultiNodeBroker(t, PullBrokerConfig{MaxCapacity: 16})
	b.pullWait = 2 * time.Second

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	var wg sync.WaitGroup
	headers := []map[string]string{
		{},                                      // legacy worker without NodeIDHeader -> "default"
		{NodeIDHeader: "../evil/path"},          // invalid -> collapses to "default"
		{NodeIDHeader: "bad space"},             // invalid -> collapses to "default"
		{NodeIDHeader: strings.Repeat("z", 90)}, // oversized -> collapses to "default"
		{NodeIDHeader: "sh-2"},                  // valid named node
	}
	for _, h := range headers {
		h := h
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, h)
		}()
	}
	waitForPullCount(t, b, len(headers))

	snap := b.ShanghaiStatsSnapshot()
	if snap.WaitingWorkers != 5 {
		t.Fatalf("WaitingWorkers = %d, want 5", snap.WaitingWorkers)
	}
	// All invalid/missing headers collapse into "default", plus "sh-2" => exactly 2 distinct nodes.
	if snap.ConnectedNodes != 2 {
		t.Fatalf("ConnectedNodes = %d, want 2 (default + sh-2)", snap.ConnectedNodes)
	}
	// Verify JSON snapshot exposes integer connected_nodes and never raw node identifiers.
	rawJSON, err := json.Marshal(snap)
	if err != nil {
		t.Fatalf("marshal stats snapshot: %v", err)
	}
	if !strings.Contains(string(rawJSON), `"connected_nodes":2`) {
		t.Fatalf("serialized snapshot missing connected_nodes=2: %s", string(rawJSON))
	}
	if strings.Contains(string(rawJSON), "sh-2") || strings.Contains(string(rawJSON), "evil") {
		t.Fatalf("serialized snapshot leaked node header values: %s", string(rawJSON))
	}

	cancel()
	wg.Wait()
}

func TestPullBrokerZeroQueueWaitDisablesQueue(t *testing.T) {
	b := newTestMultiNodeBroker(t, PullBrokerConfig{MaxCapacity: 4, QueueWait: 0, QueueWaitSet: true})
	b.pullWait = 2 * time.Second

	// Occupy the single worker so no waiter is idle, while lastClaimAt is fresh.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	job, firstDone := beginPullTest(t, b, ctx)

	start := time.Now()
	_, err := b.ResolveOriginal(ctx, wireVideo)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected immediate fallback when queueWait=0 and no idle worker")
	}
	if elapsed > 120*time.Millisecond {
		t.Fatalf("queueWait=0 blocked for %v, expected immediate fallback", elapsed)
	}

	if code := postPullTest(b, job, goodResponse()); code != http.StatusNoContent {
		t.Fatalf("post first result status = %d", code)
	}
	if err := <-firstDone; err != nil {
		t.Fatalf("first resolve failed: %v", err)
	}
}

func TestPullBrokerMultiNodeBurstThroughputComparison(t *testing.T) {
	runBurst := func(nodes, workersPerNode int) (hits int, elapsed time.Duration) {
		b := newTestMultiNodeBroker(t, PullBrokerConfig{MaxCapacity: 32, QueueWait: 40 * time.Millisecond, QueueWaitSet: true})
		b.pullWait = 2 * time.Second
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		var wg sync.WaitGroup
		for n := 1; n <= nodes; n++ {
			nodeID := fmt.Sprintf("sh-%d", n)
			for w := 0; w < workersPerNode; w++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for ctx.Err() == nil {
						rec := pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, map[string]string{
							NodeIDHeader: nodeID,
						})
						if rec.Code != http.StatusOK {
							continue
						}
						var j PullJob
						if json.Unmarshal(rec.Body.Bytes(), &j) != nil {
							continue
						}
						time.Sleep(80 * time.Millisecond)
						_ = postPullTest(b, j, goodResponse())
					}
				}()
			}
		}
		waitForPullCount(t, b, nodes*workersPerNode)

		const burst = 12
		var hitCount atomic.Int64
		var reqWG sync.WaitGroup
		start := time.Now()
		for i := 0; i < burst; i++ {
			reqWG.Add(1)
			go func() {
				defer reqWG.Done()
				if _, err := b.ResolveOriginal(t.Context(), wireVideo); err == nil {
					hitCount.Add(1)
				}
			}()
		}
		reqWG.Wait()
		elapsed = time.Since(start)
		cancel()
		wg.Wait()
		return int(hitCount.Load()), elapsed
	}

	hits1, _ := runBurst(1, 6)
	hits2, _ := runBurst(2, 6)
	if hits1 >= 12 {
		t.Fatalf("1 node x 6 workers unexpectedly absorbed all %d concurrent 80ms tasks under 40ms queue wait", hits1)
	}
	if hits2 != 12 {
		t.Fatalf("2 nodes x 6 workers hits = %d, want 12 (zero fallback under 12-way burst)", hits2)
	}
}

// TestPullBrokerInFlightNodeDisconnectTimeoutFallbackAndSiblingRecovery characterizes
// C2-Lite's single-use lease boundary when a node disconnects AFTER claiming a task
// and BEFORE posting /result:
//  1. The claimed in-flight task is NOT seamlessly migrated/re-dispatched; it waits
//     until its caller/wire deadline, cleans up pending, and records worker_timeout
//     fallback (allowing Tokyo to fall back transparently).
//  2. While that orphaned lease is waiting to expire, subsequent tasks immediately
//     route to healthy sibling nodes with zero stall.
//  3. connected_nodes reflects distinct active node_ids across (waiting ∪ pending):
//     it stays at 2 while the disconnected node's lease is still pending, then drops
//     to 1 once that lease expires; and multiple legacy nodes without -node-id fold
//     into the single "default" bucket (connected_nodes == 1).
func TestPullBrokerInFlightNodeDisconnectTimeoutFallbackAndSiblingRecovery(t *testing.T) {
	b := newTestMultiNodeBroker(t, PullBrokerConfig{MaxCapacity: 16}).WithBilibili(true)
	b.pullWait = 2 * time.Second
	b.bilibiliTimeout = 220 * time.Millisecond

	const (
		testBVID = "BV1uv411q7Mv"
		testCID  = int64(2026)
	)
	expUnix := wireNow + 7200
	goodBiliPayload, err := json.Marshal(map[string]any{
		"bvid":         testBVID,
		"cid":          testCID,
		"durl_quality": 80,
		"durl_pieces": []map[string]any{
			{"urls": []string{fmt.Sprintf("https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/2026/2026-1-80.mp4?deadline=%d", expUnix)}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	biliHeaders := func(nodeID string) map[string]string {
		return map[string]string{
			ProtocolHeader: "2",
			TasksHeader:    "douyin,bilibili",
			NodeIDHeader:   nodeID,
		}
	}

	nodeACtx, cancelNodeA := context.WithCancel(t.Context())
	defer cancelNodeA()
	nodeBCtx, cancelNodeB := context.WithCancel(t.Context())
	defer cancelNodeB()

	// Node A: single worker that claims Bilibili job #1 and then vanishes without posting /result.
	nodeAClaimed := make(chan PullJob, 1)
	go func() {
		rec := pullTestRequestWithHeaders(b, nodeACtx, ClaimPath, wireToken, nil, biliHeaders("sh-a"))
		if rec.Code == http.StatusOK {
			var j PullJob
			if json.Unmarshal(rec.Body.Bytes(), &j) == nil {
				nodeAClaimed <- j
			}
		}
		// Simulate crash/disconnect: never posts ResultPath and never re-claims.
	}()
	waitForPullCount(t, b, 1)

	// Dispatch task #1 with healthy parent context so the broker's own wire budget
	// (b.bilibiliTimeout=220ms) expires rather than caller cancellation.
	task1ErrCh := make(chan error, 1)
	go func() {
		_, err := b.ResolveBilibili(t.Context(), testBVID, testCID)
		task1ErrCh <- err
	}()
	select {
	case <-nodeAClaimed:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for sh-a to claim task #1")
	}
	cancelNodeA() // Node A is now completely disconnected with task #1 still in pending.

	// Start healthy sibling Node B while Node A's orphaned task #1 is still in flight.
	var nodeBServed atomic.Int32
	var nodeBWG sync.WaitGroup
	nodeBWG.Add(1)
	go func() {
		defer nodeBWG.Done()
		for nodeBCtx.Err() == nil {
			rec := pullTestRequestWithHeaders(b, nodeBCtx, ClaimPath, wireToken, nil, biliHeaders("sh-b"))
			if rec.Code != http.StatusOK {
				continue
			}
			var j PullJob
			if json.Unmarshal(rec.Body.Bytes(), &j) != nil {
				continue
			}
			nodeBServed.Add(1)
			body, _ := json.Marshal(PullResult{PullJob: j, Result: goodBiliPayload})
			_ = pullTestRequestWithHeaders(b, t.Context(), ResultPath, wireToken, body, nil)
		}
	}()
	waitForPullCount(t, b, 1)

	// While task #1 is still pending on vanished sh-a and sh-b is waiting,
	// connected_nodes counts distinct active node IDs in (waiting ∪ pending) == 2.
	snapDuring := b.ShanghaiStatsSnapshot()
	if snapDuring.PendingTasks != 1 || snapDuring.WaitingWorkers != 1 || snapDuring.ConnectedNodes != 2 {
		t.Fatalf("during orphaned lease: pending=%d waiting=%d connected_nodes=%d, want 1/1/2",
			snapDuring.PendingTasks, snapDuring.WaitingWorkers, snapDuring.ConnectedNodes)
	}

	// Subsequent tasks #2 and #3 MUST immediately route to healthy sh-b and finish
	// well before task #1's 220ms wire lease deadline expires.
	siblingStart := time.Now()
	for i := 0; i < 2; i++ {
		play, err := b.ResolveBilibili(t.Context(), testBVID, testCID)
		if err != nil || play == nil || len(play.DURLPieces) != 1 {
			t.Fatalf("sibling task #%d failed while sh-a lease was orphaned: err=%v play=%+v", i+2, err, play)
		}
	}
	if elapsed := time.Since(siblingStart); elapsed >= 180*time.Millisecond {
		t.Fatalf("sibling tasks stalled waiting on vanished sh-a lease: elapsed=%v", elapsed)
	}
	if got := nodeBServed.Load(); got != 2 {
		t.Fatalf("expected healthy sh-b to serve 2 subsequent tasks, got %d", got)
	}

	// Wait for task #1 to expire at the broker's wire deadline (no mid-flight redelivery).
	select {
	case err := <-task1ErrCh:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected orphaned task #1 to return DeadlineExceeded, got %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("orphaned task #1 did not expire cleanly")
	}

	// After task #1 expires, pending clears, worker_timeout fallback is recorded,
	// and connected_nodes drops from 2 -> 1 (only healthy sh-b remains).
	snapAfter := b.ShanghaiStatsSnapshot()
	if snapAfter.PendingTasks != 0 || snapAfter.ConnectedNodes != 1 {
		t.Fatalf("after lease expiry: pending=%d connected_nodes=%d, want 0/1",
			snapAfter.PendingTasks, snapAfter.ConnectedNodes)
	}
	if snapAfter.Total.Hits != 2 || snapAfter.Total.Fallbacks != 1 || snapAfter.Total.FallbackReasons.WorkerTimeout != 1 {
		t.Fatalf("unexpected outcome counters after disconnect: hits=%d fallbacks=%d worker_timeout=%d (want 2/1/1)",
			snapAfter.Total.Hits, snapAfter.Total.Fallbacks, snapAfter.Total.FallbackReasons.WorkerTimeout)
	}

	cancelNodeB()
	nodeBWG.Wait()

	// Verify legacy folding semantics: 2 distinct workers omitting X-DokiTool-Shanghai-Node-ID
	// report waiting_workers=2 but connected_nodes=1 (collapsed into DefaultPullNodeID="default").
	legacyCtx, cancelLegacy := context.WithCancel(t.Context())
	defer cancelLegacy()
	var legacyWG sync.WaitGroup
	for i := 0; i < 2; i++ {
		legacyWG.Add(1)
		go func() {
			defer legacyWG.Done()
			_ = pullTestRequestWithHeaders(b, legacyCtx, ClaimPath, wireToken, nil, nil)
		}()
	}
	waitForPullCount(t, b, 2)
	legacySnap := b.ShanghaiStatsSnapshot()
	if legacySnap.WaitingWorkers != 2 || legacySnap.ConnectedNodes != 1 {
		t.Fatalf("legacy headerless workers: waiting=%d connected_nodes=%d, want 2/1",
			legacySnap.WaitingWorkers, legacySnap.ConnectedNodes)
	}
	cancelLegacy()
	legacyWG.Wait()
}

func TestPullBrokerWorkerVersionVisibilitySanitizationAndPrivacy(t *testing.T) {
	b := newTestMultiNodeBroker(t, PullBrokerConfig{MaxCapacity: 32})
	b.pullWait = 2 * time.Second

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	var wg sync.WaitGroup
	// 2 workers on node sh-a with version sha-v1, 1 worker on sh-b with version sha-v2,
	// 1 legacy worker (omits version), 1 malformed version header -> both fold to "unknown".
	claims := []map[string]string{
		{NodeIDHeader: "sh-secret-a", VersionHeader: "2116e38829acb9c6551a17c985e016f627771980"},
		{NodeIDHeader: "sh-secret-a", VersionHeader: "2116e38829acb9c6551a17c985e016f627771980"},
		{NodeIDHeader: "sh-secret-b", VersionHeader: "aaaaaaa111111111111111111111111111111111"},
		{NodeIDHeader: "sh-legacy"},
		{NodeIDHeader: "sh-malformed", VersionHeader: "bad space;rm -rf /"},
	}
	for _, h := range claims {
		h := h
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = pullTestRequestWithHeaders(b, ctx, ClaimPath, wireToken, nil, h)
		}()
	}
	waitForPullCount(t, b, len(claims))

	snap := b.ShanghaiStatsSnapshot()
	if snap.ConnectedNodes != 4 || snap.WaitingWorkers != 5 {
		t.Fatalf("got connected=%d waiting=%d, want 4/5", snap.ConnectedNodes, snap.WaitingWorkers)
	}
	if len(snap.WorkerVersions) != 3 {
		t.Fatalf("WorkerVersions len = %d, want 3: %+v", len(snap.WorkerVersions), snap.WorkerVersions)
	}
	// Highest connected_nodes first ("unknown" has 2 distinct nodes: sh-legacy + sh-malformed).
	if snap.WorkerVersions[0].Version != UnknownWorkerVersion ||
		snap.WorkerVersions[0].ConnectedNodes != 2 ||
		snap.WorkerVersions[0].WaitingWorkers != 2 {
		t.Fatalf("unexpected top version bucket: %+v", snap.WorkerVersions[0])
	}
	// Next highest waiting_workers is sha-v1 (1 node, 2 workers), then sha-v2 (1 node, 1 worker).
	if snap.WorkerVersions[1].Version != "2116e38829acb9c6551a17c985e016f627771980" ||
		snap.WorkerVersions[1].ConnectedNodes != 1 ||
		snap.WorkerVersions[1].WaitingWorkers != 2 {
		t.Fatalf("unexpected second version bucket: %+v", snap.WorkerVersions[1])
	}
	if snap.WorkerVersions[2].Version != "aaaaaaa111111111111111111111111111111111" ||
		snap.WorkerVersions[2].ConnectedNodes != 1 ||
		snap.WorkerVersions[2].WaitingWorkers != 1 {
		t.Fatalf("unexpected third version bucket: %+v", snap.WorkerVersions[2])
	}

	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatalf("marshal snapshot: %v", err)
	}
	for _, forbidden := range []string{"sh-secret-a", "sh-secret-b", "sh-legacy", "sh-malformed", "rm -rf"} {
		if strings.Contains(string(raw), forbidden) {
			t.Fatalf("serialized snapshot leaked %q: %s", forbidden, string(raw))
		}
	}
	cancel()
	wg.Wait()

	// Verify > maxReportedWorkerVersions (18 distinct versions) caps cleanly at 16 + "other" without duplicates.
	capCtx, capCancel := context.WithCancel(t.Context())
	defer capCancel()
	var capWG sync.WaitGroup
	for i := 0; i < 18; i++ {
		i := i
		capWG.Add(1)
		go func() {
			defer capWG.Done()
			_ = pullTestRequestWithHeaders(b, capCtx, ClaimPath, wireToken, nil, map[string]string{
				NodeIDHeader:  fmt.Sprintf("node-%02d", i),
				VersionHeader: fmt.Sprintf("v0.1.%02d", i),
			})
		}()
	}
	waitForPullCount(t, b, 18)
	capSnap := b.ShanghaiStatsSnapshot()
	if len(capSnap.WorkerVersions) != maxReportedWorkerVersions+1 {
		t.Fatalf("capped WorkerVersions len = %d, want %d", len(capSnap.WorkerVersions), maxReportedWorkerVersions+1)
	}
	last := capSnap.WorkerVersions[len(capSnap.WorkerVersions)-1]
	if last.Version != workerVersionOther || last.ConnectedNodes != 2 || last.WaitingWorkers != 2 {
		t.Fatalf("unexpected overflow bucket: %+v", last)
	}
	capCancel()
	capWG.Wait()

	// Verify PullWorker.WithVersion sends sanitized X-DokiTool-Shanghai-Version on /claim and omits invalid values.
	var seenVersions []string
	capExec := versionCaptureExec(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
		seenVersions = append(seenVersions, req.Header.Get(VersionHeader))
		return fetch.Response{StatusCode: http.StatusNoContent}, nil
	})
	w, err := NewPullWorker("https://snap.example.com", wireToken, capExec, noopOriginalProbe{})
	if err != nil {
		t.Fatalf("NewPullWorker: %v", err)
	}
	w.WithVersion("2116e38829acb9c6551a17c985e016f627771980")
	if _, err := w.runOnce(t.Context()); err != nil {
		t.Fatalf("runOnce valid version: %v", err)
	}
	w.WithVersion("bad space")
	if _, err := w.runOnce(t.Context()); err != nil {
		t.Fatalf("runOnce invalid version: %v", err)
	}
	if len(seenVersions) != 2 || seenVersions[0] != "2116e38829acb9c6551a17c985e016f627771980" || seenVersions[1] != "" {
		t.Fatalf("unexpected claimed VersionHeader values: %#v", seenVersions)
	}
}

type versionCaptureExec func(context.Context, fetch.Request) (fetch.Response, error)

func (f versionCaptureExec) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	return f(ctx, req)
}

type noopOriginalProbe struct{}

func (noopOriginalProbe) Originals(context.Context, string) ([]unified.Object, error) {
	return nil, nil
}
