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

type nilExecutorStub struct{}

func (nilExecutorStub) Do(context.Context, fetch.Request) (fetch.Response, error) {
	return fetch.Response{}, context.Canceled
}
