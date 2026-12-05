package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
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
	friendTok := strings.Repeat("c", 40)
	reg := newTestPatrolRegistry(t, ownerTok, agentTok, friendTok)
	cfg := DefaultAdmissionConfig()
	cfg.Parse.ClientBurst = 4
	cfg.Parse.ClientRPS = 0.01
	router, err := WithAdmissionWithRegistry(h, nil, "direct", "", cfg, reg)
	if err != nil {
		t.Fatal(err)
	}

	sendReqFrom := func(method, target, tok, remote string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, nil)
		req.RemoteAddr = remote
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	sendReq := func(method, target, tok string) *httptest.ResponseRecorder {
		return sendReqFrom(method, target, tok, "198.51.100.77:12345")
	}

	// 1. Unauthenticated -> 401
	if rec := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth GET /api/monitor/patrol = %d, want 401", rec.Code)
	}
	// 2. Agent & Friend roles -> 403 FORBIDDEN (authenticated but insufficient privilege)
	if rec := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", agentTok); rec.Code != http.StatusForbidden {
		t.Fatalf("agent GET /api/monitor/patrol = %d, want 403", rec.Code)
	}
	if rec := sendReq(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", friendTok); rec.Code != http.StatusForbidden {
		t.Fatalf("friend GET /api/monitor/patrol = %d, want 403", rec.Code)
	}
	// 2b. Repeated unauthenticated attempts on a separate IP hit 429 RATE_LIMITED with Retry-After
	got429 := false
	for i := 0; i < 8; i++ {
		rec := sendReqFrom(http.MethodGet, "/api/monitor/patrol?schema_version=1.0", "", "198.51.100.88:12345")
		if rec.Code == http.StatusTooManyRequests {
			if rec.Header().Get("Retry-After") == "" {
				t.Fatalf("429 on /api/monitor/patrol missing Retry-After header")
			}
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatalf("repeated unauthenticated GET /api/monitor/patrol must trigger 429 RATE_LIMITED")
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

	// Oversized file (> 256 KiB) must be rejected fail-closed
	oversizedPath := filepath.Join(tmpDir, "oversized.json")
	_ = os.WriteFile(oversizedPath, []byte(strings.Repeat(" ", MaxPatrolSnapshotBytes+16)), 0o600)
	if s := LoadPatrolSnapshot(oversizedPath, now); s.Available || s.LoadError != "SNAPSHOT_INVALID" {
		t.Fatalf("oversized patrol file must be rejected fail-closed: %+v", s)
	}

	// IPv4 literal in target_host or query/sig/IP in note must be rejected fail-closed
	ipHostPath := filepath.Join(tmpDir, "ip-host.json")
	_ = os.WriteFile(ipHostPath, []byte(strings.Replace(validJSON, `"snap.dokitool.com"`, `"203.0.113.42"`, 1)), 0o600)
	if s := LoadPatrolSnapshot(ipHostPath, now); s.Available || s.LoadError != "SNAPSHOT_INVALID" {
		t.Fatalf("IPv4 literal target_host must be rejected fail-closed: %+v", s)
	}
	sigNotePath := filepath.Join(tmpDir, "sig-note.json")
	_ = os.WriteFile(sigNotePath, []byte(strings.Replace(validJSON, `"items=1"`, `"failed sig=abc123"`, 1)), 0o600)
	if s := LoadPatrolSnapshot(sigNotePath, now); s.Available || s.LoadError != "SNAPSHOT_INVALID" {
		t.Fatalf("signature param in note must be rejected fail-closed: %+v", s)
	}

	// 10. Verify zero /api/monitor/patrol calls polluted /api/parse stats counters!
	if h.Stats().Snapshot().Requests.Total != 0 {
		t.Fatalf("patrol endpoint polluted /api/parse request stats: %+v", h.Stats().Snapshot().Requests)
	}
}

func TestPatrolCrossLanguagePythonToGoCompatibility(t *testing.T) {
	pyBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not available in test environment")
	}
	scriptPath := filepath.Join("..", "..", "..", "scripts", "prod-smoke", "patrol.py")
	if _, err := os.Stat(scriptPath); err != nil {
		t.Skipf("patrol.py not found at %s", scriptPath)
	}
	tmpDir := t.TempDir()
	smokePath := filepath.Join(tmpDir, "smoke.json")
	outPath := filepath.Join(tmpDir, "patrol.json")
	longCJK := strings.Repeat("上游公开样本返回内容不可用请及时人工检查样例", 10)
	smokeJSON := `{
  "schema_version": "1.0",
  "generated_at_utc": "2026-11-29T10:00:00Z",
  "target_host": "<ip-redacted>",
  "passed": true,
  "checks": [
    {
      "id": "platform:douyin",
      "group": "all_platforms",
      "status": "PASS",
      "http_status": 200,
      "code": "OK",
      "elapsed_ms": 999999,
      "note": "` + longCJK + `"
    }
  ]
}`
	if err := os.WriteFile(smokePath, []byte(smokeJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(pyBin, "-B", scriptPath, "--import-smoke", smokePath, "--source", "smoke", "--format", "none", "--out", outPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("patrol.py --import-smoke failed: %v\n%s", err, string(out))
	}
	now := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	snap := LoadPatrolSnapshot(outPath, now)
	if !snap.Enabled || !snap.Available || snap.LoadError != "" {
		t.Fatalf("Go LoadPatrolSnapshot rejected patrol.py output: %+v", snap)
	}
	if snap.TargetHost != "" || len(snap.Platforms) != 1 || snap.Platforms[0].LatencyMS != 300000 {
		t.Fatalf("unexpected cross-language parsed patrol snapshot: %+v", snap)
	}
}

func newTestPatrolRegistry(t *testing.T, ownerTok, agentTok, friendTok string) *APIKeyRegistry {
	t.Helper()
	ownerAuth, err := NewOwnerAuth(ownerTok)
	if err != nil {
		t.Fatal(err)
	}
	manifest := `{"keys":[{"id":"agent-1","role":"agent","token_sha256":"` + sha256HexOf(agentTok) + `","enabled":true},{"id":"friend-1","role":"friend","token_sha256":"` + sha256HexOf(friendTok) + `","enabled":true}]}`
	reg, err := ParseAPIKeyRegistry([]byte(manifest), true, ownerAuth, DefaultAdmissionConfig(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return reg
}
