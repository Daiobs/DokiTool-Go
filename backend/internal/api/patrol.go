package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	// EnvPatrolSnapshotPath optionally configures the local read-only JSON snapshot
	// written by continuous low-frequency platform capability patrols (scripts/prod-smoke/patrol.py).
	// Empty (default) disables disk reads and reports enabled=false cleanly.
	EnvPatrolSnapshotPath = "DOKITOOL_PATROL_SNAPSHOT_PATH"

	// MaxPatrolSnapshotBytes caps patrol snapshot file reads at 256 KiB.
	MaxPatrolSnapshotBytes = 256 << 10

	// PatrolStaleAfter marks a patrol snapshot stale when older than 48 hours.
	PatrolStaleAfter = 48 * time.Hour

	patrolSnapshotFormatVersion = 1
	maxPatrolPlatforms          = 64
	maxPatrolNoteBytes          = 240
)

var (
	patrolPlatformIDRe = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)
	patrolCodeRe       = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,64}$`)
	patrolHostRe       = regexp.MustCompile(`^[A-Za-z0-9.-]{1,128}$`)
	patrolSensitiveRe  = regexp.MustCompile(`(?i)(?:https?://|file://|\bBearer\s|/Users/|/home/|[A-Za-z]:\\|\b(?:token|xsec_token|owner_token|access_token|cookie|authorization)\s*[=:])`)
)

// PatrolSummary aggregates platform status counts in a patrol snapshot.
type PatrolSummary struct {
	Total       int `json:"total"`
	Pass        int `json:"pass"`
	Warn        int `json:"warn"`
	SampleStale int `json:"sample_stale"`
	Fail        int `json:"fail"`
	Skip        int `json:"skip"`
}

// PatrolPlatformEntry is one sanitized platform capability row in GET /api/monitor/patrol.
type PatrolPlatformEntry struct {
	ID                  string `json:"id"`
	Tier                string `json:"tier"`
	Status              string `json:"status"`
	HTTPStatus          *int   `json:"http_status"`
	Code                string `json:"code"`
	LatencyMS           int    `json:"latency_ms"`
	LastVerifiedAt      string `json:"last_verified_at"`
	LastOKAt            string `json:"last_ok_at"`
	ConsecutiveFailures int    `json:"consecutive_failures"`
	Source              string `json:"source"`
	Note                string `json:"note"`
}

// PatrolSnapshotResponse is the strictly redacted Owner-only read-only payload for GET /api/monitor/patrol.
// It never exposes local filesystem paths, credentials, target URLs, or IP addresses.
type PatrolSnapshotResponse struct {
	Enabled        bool                  `json:"enabled"`
	Available      bool                  `json:"available"`
	Stale          bool                  `json:"stale"`
	LoadError      string                `json:"load_error,omitempty"`
	GeneratedAtUTC string                `json:"generated_at_utc"`
	TargetHost     string                `json:"target_host"`
	Source         string                `json:"source"`
	Summary        PatrolSummary         `json:"summary"`
	Platforms      []PatrolPlatformEntry `json:"platforms"`
}

type patrolSnapshotFile struct {
	SchemaVersion  string                `json:"schema_version"`
	PatrolVersion  int                   `json:"patrol_version"`
	GeneratedAtUTC string                `json:"generated_at_utc"`
	TargetHost     string                `json:"target_host"`
	Source         string                `json:"source"`
	Summary        *PatrolSummary        `json:"summary,omitempty"`
	Platforms      []PatrolPlatformEntry `json:"platforms"`
}

func isValidPatrolSource(raw string, allowEmpty bool) bool {
	switch raw {
	case "patrol", "smoke", "canary", "manual":
		return true
	case "":
		return allowEmpty
	default:
		return false
	}
}

func isValidPatrolTier(raw string) bool {
	return raw == "tier_a" || raw == "tier_b"
}

func isValidPatrolStatus(raw string) bool {
	switch raw {
	case "PASS", "WARN", "SAMPLE_STALE", "FAIL", "SKIP":
		return true
	default:
		return false
	}
}

func parseOptionalRFC3339(raw string, required bool) (time.Time, bool) {
	if raw == "" {
		return time.Time{}, !required
	}
	if len(raw) > 40 {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return time.Time{}, false
	}
	return t.UTC(), true
}

func sanitizePatrolNote(raw string) (string, bool) {
	if len(raw) > maxPatrolNoteBytes {
		return "", false
	}
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
	}
	cleaned := strings.TrimSpace(b.String())
	if patrolSensitiveRe.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

func readBoundedPatrolFile(path string) ([]byte, bool, error) {
	linfo, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, true, errors.New("SNAPSHOT_UNREADABLE")
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return nil, true, errors.New("SNAPSHOT_INVALID")
	}
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, true, errors.New("SNAPSHOT_UNREADABLE")
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil || !finfo.Mode().IsRegular() || !os.SameFile(linfo, finfo) {
		return nil, true, errors.New("SNAPSHOT_INVALID")
	}
	if finfo.Size() < 2 || finfo.Size() > MaxPatrolSnapshotBytes {
		return nil, true, errors.New("SNAPSHOT_INVALID")
	}
	raw, err := io.ReadAll(io.LimitReader(f, MaxPatrolSnapshotBytes+1))
	if err != nil {
		return nil, true, errors.New("SNAPSHOT_UNREADABLE")
	}
	if len(raw) < 2 || len(raw) > MaxPatrolSnapshotBytes {
		return nil, true, errors.New("SNAPSHOT_INVALID")
	}
	return raw, true, nil
}

// LoadPatrolSnapshot reads and fail-closed validates a patrol snapshot JSON file.
func LoadPatrolSnapshot(path string, now time.Time) PatrolSnapshotResponse {
	empty := PatrolSnapshotResponse{
		Enabled:   false,
		Available: false,
		Platforms: make([]PatrolPlatformEntry, 0),
	}
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return empty
	}
	empty.Enabled = true
	raw, exists, err := readBoundedPatrolFile(trimmed)
	if err != nil {
		empty.LoadError = err.Error()
		return empty
	}
	if !exists {
		return empty
	}
	parsed, ok := parseAndValidatePatrolSnapshot(raw, now)
	if !ok {
		empty.LoadError = "SNAPSHOT_INVALID"
		return empty
	}
	return parsed
}

func parseAndValidatePatrolSnapshot(raw []byte, now time.Time) (PatrolSnapshotResponse, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var file patrolSnapshotFile
	if err := dec.Decode(&file); err != nil {
		return PatrolSnapshotResponse{}, false
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return PatrolSnapshotResponse{}, false
	}
	if file.SchemaVersion != unified.SchemaVersion || file.PatrolVersion != patrolSnapshotFormatVersion {
		return PatrolSnapshotResponse{}, false
	}
	genTime, ok := parseOptionalRFC3339(file.GeneratedAtUTC, true)
	if !ok {
		return PatrolSnapshotResponse{}, false
	}
	if !isValidPatrolSource(file.Source, false) {
		return PatrolSnapshotResponse{}, false
	}
	host := strings.TrimSpace(file.TargetHost)
	if host != "" && !patrolHostRe.MatchString(host) {
		return PatrolSnapshotResponse{}, false
	}
	if len(file.Platforms) > maxPatrolPlatforms {
		return PatrolSnapshotResponse{}, false
	}

	seen := make(map[string]bool, len(file.Platforms))
	validated := make([]PatrolPlatformEntry, 0, len(file.Platforms))
	var summary PatrolSummary

	for _, p := range file.Platforms {
		if !patrolPlatformIDRe.MatchString(p.ID) || seen[p.ID] {
			return PatrolSnapshotResponse{}, false
		}
		seen[p.ID] = true
		if !isValidPatrolTier(p.Tier) || !isValidPatrolStatus(p.Status) {
			return PatrolSnapshotResponse{}, false
		}
		var httpStatusCopy *int
		if p.HTTPStatus != nil {
			if *p.HTTPStatus < 100 || *p.HTTPStatus > 599 {
				return PatrolSnapshotResponse{}, false
			}
			v := *p.HTTPStatus
			httpStatusCopy = &v
		}
		code := strings.TrimSpace(p.Code)
		if code == "" {
			code = "-"
		}
		if !patrolCodeRe.MatchString(code) {
			return PatrolSnapshotResponse{}, false
		}
		if p.LatencyMS < 0 || p.LatencyMS > 300000 {
			return PatrolSnapshotResponse{}, false
		}
		if p.ConsecutiveFailures < 0 || p.ConsecutiveFailures > 100000 {
			return PatrolSnapshotResponse{}, false
		}
		if _, ok := parseOptionalRFC3339(p.LastVerifiedAt, false); !ok {
			return PatrolSnapshotResponse{}, false
		}
		if _, ok := parseOptionalRFC3339(p.LastOKAt, false); !ok {
			return PatrolSnapshotResponse{}, false
		}
		if !isValidPatrolSource(p.Source, true) {
			return PatrolSnapshotResponse{}, false
		}
		src := p.Source
		if src == "" {
			src = file.Source
		}
		note, ok := sanitizePatrolNote(p.Note)
		if !ok {
			return PatrolSnapshotResponse{}, false
		}
		validated = append(validated, PatrolPlatformEntry{
			ID:                  p.ID,
			Tier:                p.Tier,
			Status:              p.Status,
			HTTPStatus:          httpStatusCopy,
			Code:                code,
			LatencyMS:           p.LatencyMS,
			LastVerifiedAt:      p.LastVerifiedAt,
			LastOKAt:            p.LastOKAt,
			ConsecutiveFailures: p.ConsecutiveFailures,
			Source:              src,
			Note:                note,
		})
		summary.Total++
		switch p.Status {
		case "PASS":
			summary.Pass++
		case "WARN":
			summary.Warn++
		case "SAMPLE_STALE":
			summary.SampleStale++
		case "FAIL":
			summary.Fail++
		case "SKIP":
			summary.Skip++
		}
	}

	stale := false
	if !now.IsZero() && now.UTC().Sub(genTime) > PatrolStaleAfter {
		stale = true
	}

	return PatrolSnapshotResponse{
		Enabled:        true,
		Available:      true,
		Stale:          stale,
		GeneratedAtUTC: genTime.Format(time.RFC3339),
		TargetHost:     host,
		Source:         file.Source,
		Summary:        summary,
		Platforms:      validated,
	}, true
}

// SetPatrolSnapshotPath binds the optional local JSON file served read-only by GET /api/monitor/patrol.
func (h *Handler) SetPatrolSnapshotPath(path string) {
	if h == nil {
		return
	}
	trimmed := strings.TrimSpace(path)
	h.patrolPath.Store(&trimmed)
}

func (h *Handler) getPatrolSnapshotPath() string {
	if h == nil {
		return ""
	}
	p := h.patrolPath.Load()
	if p == nil {
		return ""
	}
	return *p
}

func (h *Handler) servePatrol(w http.ResponseWriter, r *http.Request) {
	if !IsOwnerRequest(r.Context()) {
		rejectUnauthorized(w, r, patrolRoute)
		return
	}
	if AuthRoleFromContext(r.Context()) != RoleOwner {
		rejectUnauthorizedWithMessage(w, r, patrolRoute, "当前凭据无权访问巡检接口")
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		sendError(w, http.StatusMethodNotAllowed, "仅支持 GET 请求")
		return
	}
	if rawQuery := r.URL.RawQuery; rawQuery != "" {
		for _, pair := range strings.Split(rawQuery, "&") {
			if pair == "" {
				sendError(w, http.StatusBadRequest, "不支持的查询参数")
				return
			}
			key := formDecode(strings.SplitN(pair, "=", 2)[0])
			if key != "schema_version" {
				sendError(w, http.StatusBadRequest, "不支持的查询参数")
				return
			}
		}
		version, scalar := queryValue(rawQuery, "schema_version")
		if !scalar || version != unified.SchemaVersion {
			sendError(w, http.StatusConflict, "接口版本已更新，请等待当前下载结束后刷新页面")
			return
		}
	} else if r.URL.ForceQuery {
		sendError(w, http.StatusBadRequest, "不支持的查询参数")
		return
	}
	now := time.Now().UTC()
	if h != nil && h.now != nil {
		now = h.now().UTC()
	}
	snap := LoadPatrolSnapshot(h.getPatrolSnapshotPath(), now)
	send(w, http.StatusOK, unified.Object{
		"schema_version": unified.SchemaVersion,
		"code":           "OK",
		"data":           snap,
	})
}
