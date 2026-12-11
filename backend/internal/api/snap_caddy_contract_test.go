package api

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func extractCaddyBlock(t *testing.T, src, header string) string {
	t.Helper()
	idx := strings.Index(src, header)
	if idx < 0 {
		t.Fatalf("ops/examples/snap.caddy missing %q block", header)
	}
	open := strings.IndexByte(src[idx:], '{')
	if open < 0 {
		t.Fatalf("ops/examples/snap.caddy block %q missing opening brace", header)
	}
	start := idx + open
	depth := 0
	for i := start; i < len(src); i++ {
		switch src[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return src[idx : i+1]
			}
		}
	}
	t.Fatalf("ops/examples/snap.caddy block %q has unbalanced braces", header)
	return ""
}

// TestSnapCaddyEdgeTimeoutAnd413ContractParity guards two edge-to-backend invariants:
//  1. ops/examples/snap.caddy's reverse_proxy response_header_timeout MUST cover
//     Go's full legal queue + execution write-deadline budget (MaxSlowParseQueueWait
//     + serverWriteWindow and MaxOwnerQueueWait + serverWriteWindow) while remaining
//     explicitly finite.
//  2. ops/examples/snap.caddy's edge request_body max_size MUST match Go's 512 KiB
//     finalize cap AND handle_errors MUST format edge 413 responses as a schema-valid
//     Unified-v1 PAYLOAD_TOO_LARGE JSON envelope with Cache-Control: no-store and
//     X-Content-Type-Options: nosniff.
func TestSnapCaddyEdgeTimeoutAnd413ContractParity(t *testing.T) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	caddyPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", "ops", "examples", "snap.caddy"))
	rawBytes, err := os.ReadFile(caddyPath)
	if err != nil {
		t.Fatalf("read %s: %v", caddyPath, err)
	}
	src := string(rawBytes)

	apiBlock := extractCaddyBlock(t, src, "handle @api {")

	// 1. A-1: response_header_timeout >= MaxOwnerQueueWait + serverWriteWindow (and MaxSlowParseQueueWait + serverWriteWindow)
	reHeaderTimeout := regexp.MustCompile(`response_header_timeout\s+([0-9]+(?:ms|s|m))`)
	tm := reHeaderTimeout.FindStringSubmatch(apiBlock)
	if len(tm) != 2 {
		t.Fatalf("handle @api must declare response_header_timeout in ops/examples/snap.caddy")
	}
	headerTimeout, err := time.ParseDuration(tm[1])
	if err != nil {
		t.Fatalf("parse response_header_timeout %q: %v", tm[1], err)
	}
	minSlowBudget := MaxSlowParseQueueWait + serverWriteWindow
	minOwnerDefaultBudget := DefaultOwnerQueueWait + serverWriteWindow
	minOwnerMaxBudget := MaxOwnerQueueWait + serverWriteWindow
	if headerTimeout < minSlowBudget || headerTimeout < minOwnerDefaultBudget || headerTimeout < minOwnerMaxBudget {
		t.Fatalf("ops/examples/snap.caddy response_header_timeout=%v is shorter than Go queue+execution budgets (slowMax=%v, ownerDefault=%v, ownerMax=%v)",
			headerTimeout, minSlowBudget, minOwnerDefaultBudget, minOwnerMaxBudget)
	}
	if headerTimeout > 5*time.Minute {
		t.Fatalf("ops/examples/snap.caddy response_header_timeout=%v should stay bounded (<= 5m)", headerTimeout)
	}

	// 2. A-2: request_body max_size == 512KiB matching Go's finalize body caps
	if maxYouTubeFinalizeBodyBytes != 512<<10 || maxTikTokFinalizeBodyBytes != 512<<10 {
		t.Fatalf("unexpected Go finalize body cap drift: youtube=%d tiktok=%d", maxYouTubeFinalizeBodyBytes, maxTikTokFinalizeBodyBytes)
	}
	reMaxSize := regexp.MustCompile(`max_size\s+512KiB\b`)
	if !reMaxSize.MatchString(apiBlock) {
		t.Fatalf("handle @api must bound request_body max_size to 512KiB matching Go finalize caps")
	}

	// 3. A-2: handle_errors formats 413 on /api/* as Unified-v1 PAYLOAD_TOO_LARGE JSON + no-store + nosniff
	errBlock := extractCaddyBlock(t, src, "handle_errors {")
	tooLargeMatcher := extractCaddyBlock(t, errBlock, "@api_too_large {")
	if !strings.Contains(tooLargeMatcher, "== 413") || !strings.Contains(tooLargeMatcher, "path /api/*") {
		t.Fatalf("@api_too_large matcher must target status 413 and path /api/*, got:\n%s", tooLargeMatcher)
	}
	tooLargeHandler := extractCaddyBlock(t, errBlock, "handle @api_too_large {")
	for _, required := range []string{
		`header Content-Type "application/json; charset=utf-8"`,
		`header Cache-Control "no-store"`,
		`header X-Content-Type-Options "nosniff"`,
	} {
		if !strings.Contains(tooLargeHandler, required) {
			t.Fatalf("handle @api_too_large missing %s", required)
		}
	}
	reRespond := regexp.MustCompile("respond\\s+`([^`]+)`\\s+413\\b")
	rm := reRespond.FindStringSubmatch(tooLargeHandler)
	if len(rm) != 2 {
		t.Fatalf("handle @api_too_large must respond with backtick JSON body and status 413, got:\n%s", tooLargeHandler)
	}
	var payload unified.Object
	if err := json.Unmarshal([]byte(rm[1]), &payload); err != nil {
		t.Fatalf("edge 413 response body is not valid JSON: %v (raw=%s)", err, rm[1])
	}
	if err := unified.ValidateEnvelope(payload); err != nil {
		t.Fatalf("edge 413 response body violates Unified-v1 schema: %v (raw=%s)", err, rm[1])
	}
	wantPayload := contractErrorForStatus(http.StatusRequestEntityTooLarge, "请求体超出 512 KiB 限制")
	wantJSON, _ := unified.Encode(wantPayload)
	gotJSON, _ := unified.Encode(payload)
	if string(gotJSON) != string(wantJSON) {
		t.Fatalf("edge 413 JSON differs from Go sendError(413):\n got: %s\nwant: %s", gotJSON, wantJSON)
	}

	// 4. Non-413 edge API errors also preserve Cache-Control: no-store and X-Content-Type-Options: nosniff
	apiErrHandler := extractCaddyBlock(t, errBlock, "handle @api_error {")
	for _, required := range []string{
		`header Cache-Control "no-store"`,
		`header X-Content-Type-Options "nosniff"`,
	} {
		if !strings.Contains(apiErrHandler, required) {
			t.Fatalf("handle @api_error missing %s", required)
		}
	}

	// 5. Isolated @feedback_submit keeps 6MiB cap, 30s timeout budget, & matching Unified-v1 413 envelope without loosening @api's 512KiB cap
	fbBlock := extractCaddyBlock(t, src, "handle @feedback_submit {")
	if !regexp.MustCompile(`max_size\s+6MiB\b`).MatchString(fbBlock) {
		t.Fatalf("handle @feedback_submit must bound request_body max_size to 6MiB matching MaxFeedbackRequestBytes")
	}
	fbTimeoutMatch := reHeaderTimeout.FindStringSubmatch(fbBlock)
	if len(fbTimeoutMatch) != 2 {
		t.Fatalf("handle @feedback_submit missing response_header_timeout")
	}
	fbHeaderTimeout, err := time.ParseDuration(fbTimeoutMatch[1])
	if err != nil {
		t.Fatalf("parse feedback response_header_timeout %q: %v", fbTimeoutMatch[1], err)
	}
	if fbHeaderTimeout < defaultFeedbackReadTimeout || defaultFeedbackReadTimeout >= serverWriteWindow {
		t.Fatalf("feedback timeout budget drift: caddy=%v goRead=%v serverWrite=%v", fbHeaderTimeout, defaultFeedbackReadTimeout, serverWriteWindow)
	}
	fbTooLargeHandler := extractCaddyBlock(t, errBlock, "handle @feedback_too_large {")
	fbMatch := reRespond.FindStringSubmatch(fbTooLargeHandler)
	if len(fbMatch) != 2 {
		t.Fatalf("handle @feedback_too_large must respond with backtick JSON body and status 413, got:\n%s", fbTooLargeHandler)
	}
	var fbPayload unified.Object
	if err := json.Unmarshal([]byte(fbMatch[1]), &fbPayload); err != nil || unified.ValidateEnvelope(fbPayload) != nil {
		t.Fatalf("edge feedback 413 JSON invalid: %v (raw=%s)", err, fbMatch[1])
	}
	wantFbPayload := contractErrorForStatus(http.StatusRequestEntityTooLarge, "请求体超出 6 MiB 限制")
	wantFbJSON, _ := unified.Encode(wantFbPayload)
	gotFbJSON, _ := unified.Encode(fbPayload)
	if string(gotFbJSON) != string(wantFbJSON) {
		t.Fatalf("edge feedback 413 JSON differs from Go sendError(413):\n got: %s\nwant: %s", gotFbJSON, wantFbJSON)
	}
}
