package youtube

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
)

type noopFetchExecutor struct{}

func (noopFetchExecutor) Do(context.Context, fetch.Request) (fetch.Response, error) {
	return fetch.Response{}, nil
}

func TestHelperFinalizeStatsSnapshotTracksCountsAndLatency(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	h, err := NewHelper(noopFetchExecutor{}, &EJSSandbox{}, func() time.Time { return now })
	if err != nil {
		t.Fatalf("NewHelper: %v", err)
	}
	const playerID = "a1b2c3d4"
	h.mu.Lock()
	h.activeID = playerID
	h.cache[playerID] = &playerCacheEntry{
		PlayerID:           playerID,
		Variant:            "tv",
		SignatureTimestamp: 20400,
		PreprocessedDigest: "digest-1",
		ExpiresAt:          now.Add(2 * time.Hour),
	}
	h.mu.Unlock()

	validBody, err := json.Marshal(map[string]any{
		"video_id":         "dQw4w9WgXcQ",
		"player_id":        playerID,
		"title":            "Telemetry Test Video",
		"author":           "Test Channel",
		"duration_seconds": 42,
		"formats": []map[string]any{
			{
				"itag":     18,
				"url":      "https://rr1---sn-test.googlevideo.com/videoplayback?expire=1799999999&id=o-ABCDEF0123456789abcdefghijklmnopqrstuvwxyz01&itag=18&mime=video%2Fmp4",
				"mimeType": `video/mp4; codecs="avc1.42001E, mp4a.40.2"`,
				"width":    640,
				"height":   360,
				"bitrate":  500000,
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal valid body: %v", err)
	}

	// 1. Valid finalize call (zero Deno needed for direct googlevideo URL).
	_, statusOK := h.Finalize(context.Background(), validBody, false)
	if statusOK != http.StatusOK {
		t.Fatalf("valid Finalize status = %d, want 200", statusOK)
	}

	// 2. Client-scoped invalid JSON body (400) -> must NOT pollute FinalizeErrors.
	_, statusBad := h.Finalize(context.Background(), []byte("{not-json"), false)
	if statusBad != http.StatusBadRequest {
		t.Fatalf("bad JSON Finalize status = %d, want 400", statusBad)
	}

	// 3. Disabled kill-switch (503) -> counted as FinalizeErrors.
	h.SetEnabled(false)
	_, statusDisabled := h.Finalize(context.Background(), validBody, false)
	if statusDisabled != http.StatusServiceUnavailable {
		t.Fatalf("disabled Finalize status = %d, want 503", statusDisabled)
	}

	snap := h.HelperStatsSnapshot()
	if snap.FinalizeRequests != 2 || snap.FinalizeOK != 1 || snap.FinalizeErrors != 1 {
		t.Fatalf("finalize counts = (req=%d ok=%d err=%d), want (2, 1, 1)",
			snap.FinalizeRequests, snap.FinalizeOK, snap.FinalizeErrors)
	}

	// Verify recordFinalize aggregates sum/max latency deterministically.
	h.recordFinalize(true, 125*time.Millisecond)
	h.recordFinalize(false, 40*time.Millisecond)
	snap2 := h.HelperStatsSnapshot()
	if snap2.FinalizeRequests != 4 || snap2.FinalizeOK != 2 || snap2.FinalizeErrors != 2 {
		t.Fatalf("after synthetic recordFinalize counts = (req=%d ok=%d err=%d), want (4, 2, 2)",
			snap2.FinalizeRequests, snap2.FinalizeOK, snap2.FinalizeErrors)
	}
	if snap2.FinalizeLatencySumMS < 165 || snap2.FinalizeLatencyMaxMS < 125 {
		t.Fatalf("finalize latency = (sum=%dms max=%dms), want sum>=165 max>=125",
			snap2.FinalizeLatencySumMS, snap2.FinalizeLatencyMaxMS)
	}
}

func TestHelperFinalizeSinglePassAndStrictParity(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	const playerID = "a1b2c3d4"
	validBody, err := json.Marshal(map[string]any{
		"video_id":         "dQw4w9WgXcQ",
		"player_id":        playerID,
		"title":            "Parity Test Video",
		"author":           "Test Channel",
		"duration_seconds": 42,
		"formats": []map[string]any{
			{
				"itag":     18,
				"url":      "https://rr1---sn-test.googlevideo.com/videoplayback?expire=1799999999&id=o-ABCDEF0123456789abcdefghijklmnopqrstuvwxyz01&itag=18&mime=video%2Fmp4",
				"mimeType": `video/mp4; codecs="avc1.42001E, mp4a.40.2"`,
				"width":    640,
				"height":   360,
				"bitrate":  500000,
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal valid body: %v", err)
	}

	run := func(strict bool) (int, []byte) {
		h, err := NewHelper(noopFetchExecutor{}, &EJSSandbox{}, func() time.Time { return now })
		if err != nil {
			t.Fatalf("NewHelper: %v", err)
		}
		h.SetStrictContractValidation(strict)
		if h.StrictContractValidation() != strict {
			t.Fatalf("StrictContractValidation() = %v, want %v", h.StrictContractValidation(), strict)
		}
		h.mu.Lock()
		h.activeID = playerID
		h.cache[playerID] = &playerCacheEntry{
			PlayerID:           playerID,
			Variant:            "tv",
			SignatureTimestamp: 20400,
			PreprocessedDigest: "digest-1",
			ExpiresAt:          now.Add(2 * time.Hour),
		}
		h.mu.Unlock()
		payload, status := h.Finalize(context.Background(), validBody, false)
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		return status, raw
	}

	strictStatus, strictRaw := run(true)
	singleStatus, singleRaw := run(false)
	if strictStatus != http.StatusOK || singleStatus != strictStatus {
		t.Fatalf("status mismatch: strict=%d single=%d", strictStatus, singleStatus)
	}
	if string(strictRaw) != string(singleRaw) {
		t.Fatalf("payload mismatch between strict and single-pass finalize")
	}
}
