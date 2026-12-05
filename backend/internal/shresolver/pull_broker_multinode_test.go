package shresolver

import (
	"context"
	"encoding/json"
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
