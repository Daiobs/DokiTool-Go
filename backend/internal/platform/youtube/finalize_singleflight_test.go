package youtube

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
)

// TestFinalizeChallengeSingleflightAndEarlyPlayerReject verifies:
//  1. Unknown player_id rejects immediately BEFORE unmarshaling massive formats arrays.
//  2. Non-printable/whitespace characters in n/s challenges are rejected before Deno.
//  3. Concurrent Finalize calls with the same uncached n challenge coalesce onto
//     a single real Deno sandbox solve invocation.
func TestFinalizeChallengeSingleflightAndEarlyPlayerReject(t *testing.T) {
	now := time.Date(2026, 12, 6, 7, 0, 0, 0, time.UTC)
	sb := newTestSandbox(t)

	h, err := NewHelper(nilExecutorStub{}, sb, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	// Deterministic pure-JS solver with a ~150ms busy wait so concurrent callers
	// reliably overlap in Helper's per-challenge singleflight map.
	slowSolver := `const end = Date.now() + 150; while (Date.now() < end) {} _result.n = (x) => "solved_" + x;`
	h.cache["a1b2c3d4"] = &playerCacheEntry{
		PlayerID:             "a1b2c3d4",
		Variant:              "tv",
		PreprocessedPlayerJS: slowSolver,
		PreprocessedDigest:   "digest-sf-1",
		FetchedAt:            now,
		ExpiresAt:            now.Add(time.Hour),
	}

	// 1. Unknown player_id with 400 malformed format entries MUST fail on player_id
	//    check before attempting per-format JSON unmarshaling.
	badFormats := make([]any, 400)
	for i := range badFormats {
		badFormats[i] = map[string]any{"itag": "not-an-int"}
	}
	unknownPlayerBody, _ := json.Marshal(map[string]any{
		"video_id":        "dQw4w9WgXcQ",
		"player_id":       "player_unknown",
		"formats":         badFormats,
		"adaptiveFormats": []any{},
	})
	respUnknown, statusUnknown := h.Finalize(context.Background(), unknownPlayerBody, false)
	if statusUnknown != http.StatusBadRequest || !strings.Contains(respUnknown["error"].(map[string]any)["message"].(string), "player_id") {
		t.Fatalf("expected early player_id rejection, got status=%d resp=%v", statusUnknown, respUnknown)
	}

	// 2. Whitespace/non-ASCII in n challenge rejected cleanly before Deno.
	badChallengeBody, _ := json.Marshal(map[string]any{
		"video_id":  "dQw4w9WgXcQ",
		"player_id": "a1b2c3d4",
		"formats": []any{
			map[string]any{
				"itag":     18,
				"mimeType": `video/mp4; codecs="avc1.42001E, mp4a.40.2"`,
				"url":      "https://rr1---sn-a5mlrn7z.googlevideo.com/videoplayback?id=dQw4w9WgXcQ&itag=18&n=bad%20space",
			},
		},
	})
	_, statusBadCh := h.Finalize(context.Background(), badChallengeBody, false)
	if statusBadCh != http.StatusBadRequest {
		t.Fatalf("expected 400 for whitespace in n challenge, got %d", statusBadCh)
	}
	beforeStats := sb.PoolStatsSnapshot()
	if beforeStats.PoolCompiles+beforeStats.PoolWarmHits+beforeStats.OneshotSolves != 0 {
		t.Fatalf("sandbox should have 0 solves for rejected requests, got %+v", beforeStats)
	}

	// 3. 8 concurrent Finalize calls with the exact same uncached n challenge share 1 Deno solve.
	validBody, _ := json.Marshal(map[string]any{
		"video_id":  "dQw4w9WgXcQ",
		"player_id": "a1b2c3d4",
		"formats": []any{
			map[string]any{
				"itag":     18,
				"mimeType": `video/mp4; codecs="avc1.42001E, mp4a.40.2"`,
				"url":      "https://rr1---sn-a5mlrn7z.googlevideo.com/videoplayback?expire=1796599999&id=dQw4w9WgXcQ&itag=18&n=n_shared_1",
			},
		},
	})
	const workers = 8
	startGate := make(chan struct{})
	var wg sync.WaitGroup
	statuses := make([]int, workers)
	bodies := make([]any, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startGate
			body, st := h.Finalize(context.Background(), validBody, false)
			statuses[idx] = st
			bodies[idx] = body
		}(i)
	}
	close(startGate)
	wg.Wait()

	for i, st := range statuses {
		if st != http.StatusOK {
			t.Fatalf("worker %d status=%d, want 200 (body=%v)", i, st, bodies[i])
		}
	}
	afterStats := sb.PoolStatsSnapshot()
	totalSolves := afterStats.PoolCompiles + afterStats.PoolWarmHits + afterStats.OneshotSolves
	if totalSolves != 1 {
		t.Fatalf("expected exactly 1 singleflight sandbox solve across %d concurrent callers, got %d (%+v)", workers, totalSolves, afterStats)
	}
}

// TestFinalizeChallengeSingleflightLeaderCancelDoesNotAbortFollower verifies that
// when a leader request disconnects/cancels while a concurrent follower is waiting
// on the same in-flight challenge, the shared Deno solve continues uninterrupted,
// the follower succeeds with 200 OK and commits the solved challenge to cache, and
// only 1 sandbox solve executes.
func TestFinalizeChallengeSingleflightLeaderCancelDoesNotAbortFollower(t *testing.T) {
	now := time.Date(2026, 12, 6, 9, 30, 0, 0, time.UTC)
	sb := newTestSandbox(t)

	h, err := NewHelper(nilExecutorStub{}, sb, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	slowSolver := `const end = Date.now() + 350; while (Date.now() < end) {} _result.n = (x) => "solved_" + x;`
	h.cache["b2c3d4e5"] = &playerCacheEntry{
		PlayerID:             "b2c3d4e5",
		Variant:              "tv",
		PreprocessedPlayerJS: slowSolver,
		PreprocessedDigest:   "digest-sf-leader-cancel",
		FetchedAt:            now,
		ExpiresAt:            now.Add(time.Hour),
	}

	body, _ := json.Marshal(map[string]any{
		"video_id":  "dQw4w9WgXcQ",
		"player_id": "b2c3d4e5",
		"formats": []any{
			map[string]any{
				"itag":     18,
				"mimeType": `video/mp4; codecs="avc1.42001E, mp4a.40.2"`,
				"url":      "https://rr1---sn-a5mlrn7z.googlevideo.com/videoplayback?expire=1796599999&id=dQw4w9WgXcQ&itag=18&n=n_leader_cancel_1",
			},
		},
	})
	fk := challengeFlightKey{
		playerID: "b2c3d4e5",
		variant:  "tv",
		digest:   "digest-sf-leader-cancel",
		kind:     "n",
		input:    "n_leader_cancel_1",
	}

	waitForCallers := func(want int) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			h.challengeFlightsMu.Lock()
			fl := h.challengeFlights[fk]
			got := 0
			if fl != nil && fl.batch != nil {
				got = fl.batch.activeCallers
			}
			h.challengeFlightsMu.Unlock()
			if got == want {
				return
			}
			time.Sleep(2 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for challengeFlight activeCallers=%d", want)
	}

	leaderCtx, leaderCancel := context.WithCancel(context.Background())
	defer leaderCancel()
	leaderDone := make(chan int, 1)
	go func() {
		_, st := h.Finalize(leaderCtx, body, false)
		leaderDone <- st
	}()

	waitForCallers(1)

	followerDone := make(chan struct {
		status int
		resp   map[string]any
	}, 1)
	go func() {
		resp, st := h.Finalize(context.Background(), body, false)
		followerDone <- struct {
			status int
			resp   map[string]any
		}{status: st, resp: resp}
	}()

	waitForCallers(2)
	// Cancel the leader while the follower is actively waiting on the shared flight.
	leaderCancel()

	select {
	case leaderSt := <-leaderDone:
		if leaderSt != http.StatusGatewayTimeout {
			t.Fatalf("canceled leader status = %d, want 504", leaderSt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("canceled leader did not exit promptly")
	}

	select {
	case res := <-followerDone:
		if res.status != http.StatusOK {
			t.Fatalf("surviving follower status = %d, want 200 (resp=%v)", res.status, res.resp)
		}
		rawResp, _ := json.Marshal(res.resp)
		if !strings.Contains(string(rawResp), "n=solved_n_leader_cancel_1") {
			t.Fatalf("surviving follower missing solved n challenge: %s", rawResp)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("surviving follower timed out after leader cancel")
	}

	// Verify only 1 sandbox solve ran and the surviving follower committed the cache entry.
	afterStats := sb.PoolStatsSnapshot()
	totalSolves := afterStats.PoolCompiles + afterStats.PoolWarmHits + afterStats.OneshotSolves
	if totalSolves != 1 {
		t.Fatalf("expected exactly 1 sandbox solve, got %d (%+v)", totalSolves, afterStats)
	}
	cachedResp, cachedStatus := h.Finalize(context.Background(), body, false)
	if cachedStatus != http.StatusOK {
		t.Fatalf("post-follower cached Finalize status = %d, want 200 (resp=%v)", cachedStatus, cachedResp)
	}
	afterCachedStats := sb.PoolStatsSnapshot()
	afterCachedSolves := afterCachedStats.PoolCompiles + afterCachedStats.PoolWarmHits + afterCachedStats.OneshotSolves
	if afterCachedSolves != 1 {
		t.Fatalf("expected follow-up Finalize to hit challengeCache (still 1 solve), got %d (%+v)", afterCachedSolves, afterCachedStats)
	}
}

// TestFinalizeChallengeSingleflightAllCallersCancelAbortsAndCleansUp verifies that
// once every active caller (leader and all followers) cancels, the shared batch
// context is canceled promptly and challengeFlights is cleaned up immediately.
func TestFinalizeChallengeSingleflightAllCallersCancelAbortsAndCleansUp(t *testing.T) {
	now := time.Date(2026, 12, 6, 9, 35, 0, 0, time.UTC)
	sb := newTestSandbox(t)

	h, err := NewHelper(nilExecutorStub{}, sb, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	longSolver := `const end = Date.now() + 3000; while (Date.now() < end) {} _result.n = (x) => "solved_" + x;`
	h.cache["c3d4e5f6"] = &playerCacheEntry{
		PlayerID:             "c3d4e5f6",
		Variant:              "tv",
		PreprocessedPlayerJS: longSolver,
		PreprocessedDigest:   "digest-sf-all-cancel",
		FetchedAt:            now,
		ExpiresAt:            now.Add(time.Hour),
	}

	body, _ := json.Marshal(map[string]any{
		"video_id":  "dQw4w9WgXcQ",
		"player_id": "c3d4e5f6",
		"formats": []any{
			map[string]any{
				"itag":     18,
				"mimeType": `video/mp4; codecs="avc1.42001E, mp4a.40.2"`,
				"url":      "https://rr1---sn-a5mlrn7z.googlevideo.com/videoplayback?expire=1796599999&id=dQw4w9WgXcQ&itag=18&n=n_all_cancel_1",
			},
		},
	})
	fk := challengeFlightKey{
		playerID: "c3d4e5f6",
		variant:  "tv",
		digest:   "digest-sf-all-cancel",
		kind:     "n",
		input:    "n_all_cancel_1",
	}

	leaderCtx, leaderCancel := context.WithCancel(context.Background())
	followerCtx, followerCancel := context.WithCancel(context.Background())
	defer leaderCancel()
	defer followerCancel()

	leaderDone := make(chan int, 1)
	go func() {
		_, st := h.Finalize(leaderCtx, body, false)
		leaderDone <- st
	}()

	waitForCallers := func(want int) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			h.challengeFlightsMu.Lock()
			fl := h.challengeFlights[fk]
			got := 0
			if fl != nil && fl.batch != nil {
				got = fl.batch.activeCallers
			}
			h.challengeFlightsMu.Unlock()
			if got == want {
				return
			}
			time.Sleep(2 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for challengeFlight activeCallers=%d", want)
	}

	waitForCallers(1)

	followerDone := make(chan int, 1)
	go func() {
		_, st := h.Finalize(followerCtx, body, false)
		followerDone <- st
	}()

	waitForCallers(2)
	startCancel := time.Now()
	leaderCancel()
	if st := <-leaderDone; st != http.StatusGatewayTimeout {
		t.Fatalf("leader status = %d, want 504", st)
	}
	followerCancel()
	if st := <-followerDone; st != http.StatusGatewayTimeout {
		t.Fatalf("follower status = %d, want 504", st)
	}
	if elapsed := time.Since(startCancel); elapsed > 1500*time.Millisecond {
		t.Fatalf("expected prompt exit after all callers canceled, took %v", elapsed)
	}

	h.challengeFlightsMu.Lock()
	remaining := len(h.challengeFlights)
	h.challengeFlightsMu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected challengeFlights to be empty immediately after all callers canceled, got %d", remaining)
	}
}

type nilExecutorStub struct{}

func (nilExecutorStub) Do(context.Context, fetch.Request) (fetch.Response, error) {
	return fetch.Response{}, context.Canceled
}
