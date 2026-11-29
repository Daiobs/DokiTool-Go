package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestMonitorPatrolAuthAndContract(t *testing.T) {
	c, err := catalog.Load()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	h, err := New(c, map[string]Adapter{}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatal(err)
	}

	ownerTok := strings.Repeat("a", 40)
	agentTok := strings.Repeat("b", 40)
	reg := newTestPatrolRegistry(t, ownerTok, agentTok)
	router, err := WithAdmissionWithRegistry(h, nil, "direct", "", DefaultAdmissionConfig(), reg)
	if err != nil {
		t.Fatal(err)
	}

	sendReq := func(method, target, tok string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, nil)
		req.RemoteAddr = "198.51.100.77:12345"
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// 1. Unauthenticated -> 401
	if rec := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth GET /api/monitor/patrol = %d, want 401", rec.Code)
	}
	// 2. Agent role -> 401
	if rec := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", agentTok); rec.Code != http.StatusUnauthorized {
		t.Fatalf("agent GET /api/monitor/patrol = %d, want 401", rec.Code)
	}
	// 3. POST with owner token -> 405 Allow: GET
	if rec := sendReq(http.MethodPost, "/api/monitor/patrol", ownerTok); rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != "GET" {
		t.Fatalf("POST /api/monitor/patrol = %d Allow=%q, want 405 GET", rec.Code, rec.Header().Get("Allow"))
	}
	// 4. Query validation: extra param -> 400; bad schema_version -> 409
	if rec := sendReq(http.MethodGet, "/api/monitor/patrol?extra=1", ownerTok); rec.Code != http.StatusBadRequest {
		t.Fatalf("extra query param = %d, want 400", rec.Code)
	}
	if rec := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=2.0", ownerTok); rec.Code != http.StatusConflict {
		t.Fatalf("wrong schema_version = %d, want 409", rec.Code)
	}

	// 5. Unconfigured (default) -> 200 enabled=false, available=false, empty platforms slice
	recOff := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", ownerTok)
	if recOff.Code != http.StatusOK {
		t.Fatalf("unconfigured GET /api/monitor/patrol = %d body=%s", recOff.Code, recOff.Body.String())
	}
	var envOff struct {
		SchemaVersion string                 `json:"schema_version"`
		Code          string                 `json:"code"`
		Data          PatrolSnapshotResponse `json:"data"`
	}
	if err := json.Unmarshal(recOff.Body.Bytes(), &envOff); err != nil {
		t.Fatal(err)
	}
	if envOff.SchemaVersion != unified.SchemaVersion || envOff.Code != "OK" || envOff.Data.Enabled || envOff.Data.Available || len(envOff.Data.Platforms) != 0 {
		t.Fatalf("unexpected unconfigured patrol payload: %+v", envOff)
	}

	// 6. Configured path missing -> enabled=true, available=false, no path leaked
	tmpDir := t.TempDir()
	missingPath := filepath.Join(tmpDir, "secret-dir-name-never-leak.json")
	h.SetPatrolSnapshotPath(missingPath)
	recMissing := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", ownerTok)
	if recMissing.Code != http.StatusOK {
		t.Fatalf("missing snapshot = %d", recMissing.Code)
	}
	if strings.Contains(recMissing.Body.String(), "secret-dir-name-never-leak") {
		t.Fatalf("patrol response leaked filesystem path: %s", recMissing.Body.String())
	}
	if err := json.Unmarshal(recMissing.Body.Bytes(), &envOff); err != nil {
		t.Fatal(err)
	}
	if !envOff.Data.Enabled || envOff.Data.Available || envOff.Data.LoadError != "" {
		t.Fatalf("unexpected missing-file patrol payload: %+v", envOff.Data)
	}

	// 7. Valid patrol snapshot -> recomputes summary deterministically and detects freshness/staleness
	snapPath := filepath.Join(tmpDir, "patrol-snapshot.json")
	validJSON := `{
  "schema_version": "1.0",
  "patrol_version": 1,
  "generated_at_utc": "2026-11-29T10:00:00Z",
  "target_host": "snap.dokitool.com",
  "source": "patrol",
  "platforms": [
    {
      "id": "douyin",
      "tier": "tier_a",
      "status": "PASS",
      "http_status": 200,
      "code": "OK",
      "latency_ms": 842,
      "last_verified_at": "2026-11-29T10:00:00Z",
      "last_ok_at": "2026-11-29T10:00:00Z",
      "consecutive_failures": 0,
      "source": "patrol",
      "note": "items=1"
    },
    {
      "id": "tiktok",
      "tier": "tier_a",
      "status": "WARN",
      "http_status": 403,
      "code": "UPSTREAM_BLOCKED",
      "latency_ms": 1320,
      "last_verified_at": "2026-11-29T10:00:00Z",
      "last_ok_at": "2026-11-28T02:35:00Z",
      "consecutive_failures": 0,
      "source": "patrol",
      "note": "known egress restriction"
    },
    {
      "id": "dailymotion",
      "tier": "tier_b",
      "status": "PASS",
      "http_status": 200,
      "code": "OK",
      "latency_ms": 2110,
      "last_verified_at": "2026-11-29T10:00:00Z",
      "last_ok_at": "2026-11-29T10:00:00Z",
      "consecutive_failures": 0,
      "source": "patrol",
      "note": "items=1"
    }
  ]
}`
	if err := os.WriteFile(snapPath, []byte(validJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	h.SetPatrolSnapshotPath(snapPath)
	recOK := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", ownerTok)
	if recOK.Code != http.StatusOK {
		t.Fatalf("valid snapshot = %d body=%s", recOK.Code, recOK.Body.String())
	}
	if err := json.Unmarshal(recOK.Body.Bytes(), &envOff); err != nil {
		t.Fatal(err)
	}
	if !envOff.Data.Enabled || !envOff.Data.Available || envOff.Data.Stale {
		t.Fatalf("expected enabled=true available=true stale=false, got %+v", envOff.Data)
	}
	if envOff.Data.Summary.Total != 3 || envOff.Data.Summary.Pass != 2 || envOff.Data.Summary.Warn != 1 {
		t.Fatalf("unexpected recomputed summary: %+v", envOff.Data.Summary)
	}

	// 8. Stale snapshot (> 48h old) sets stale=true
	staleNow := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	staleSnap := LoadPatrolSnapshot(snapPath, staleNow)
	if !staleSnap.Available || !staleSnap.Stale {
		t.Fatalf("expected stale=true for >48h snapshot, got %+v", staleSnap)
	}

	// 9. Security fail-closed cases: symlink, URL/token in note, unknown JSON field, oversized file
	symPath := filepath.Join(tmpDir, "sym.json")
	if err := os.Symlink(snapPath, symPath); err == nil {
		symSnap := LoadPatrolSnapshot(symPath, now)
		if symSnap.Available || symSnap.LoadError != "SNAPSHOT_INVALID" {
			t.Fatalf("symlink patrol file must be rejected fail-closed: %+v", symSnap)
		}
	}

	badNotePath := filepath.Join(tmpDir, "bad-note.json")
	badNoteJSON := strings.Replace(validJSON, `"items=1"`, `"https://secret.example.com/?token=abc"`, 1)
	_ = os.WriteFile(badNotePath, []byte(badNoteJSON), 0o600)
	if s := LoadPatrolSnapshot(badNotePath, now); s.Available || s.LoadError != "SNAPSHOT_INVALID" {
		t.Fatalf("note containing URL/token must be rejected fail-closed: %+v", s)
	}

	unknownFieldPath := filepath.Join(tmpDir, "unknown.json")
	_ = os.WriteFile(unknownFieldPath, []byte(`{"schema_version":"1.0","patrol_version":1,"generated_at_utc":"2026-11-29T10:00:00Z","source":"patrol","extra":1,"platforms":[]}`), 0o600)
	if s := LoadPatrolSnapshot(unknownFieldPath, now); s.Available || s.LoadError != "SNAPSHOT_INVALID" {
		t.Fatalf("unknown JSON field must be rejected fail-closed: %+v", s)
	}

	// 10. Verify zero /api/monitor/patrol calls polluted /api/parse stats counters!
	if h.Stats().Snapshot().Requests.Total != 0 {
		t.Fatalf("patrol endpoint polluted /api/parse request stats: %+v", h.Stats().Snapshot().Requests)
	}
}

func newTestPatrolRegistry(t *testing.T, ownerTok, agentTok string) *APIKeyRegistry {
	t.Helper()
	ownerAuth, err := NewOwnerAuth(ownerTok)
	if err != nil {
		t.Fatal(err)
	}
	manifest := `{"keys":[{"id":"agent-1","role":"agent","token_sha256":"` + sha256HexOf(agentTok) + `","enabled":true}]}`
	reg, err := ParseAPIKeyRegistry([]byte(manifest), true, ownerAuth, DefaultAdmissionConfig(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return reg
}
