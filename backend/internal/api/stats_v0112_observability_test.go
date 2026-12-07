package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/platform/ytgeneric"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/shresolver"
	apitelemetry "github.com/Brilliant666/DokiTool-Go/backend/internal/telemetry"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/ytengine"
)

func TestStatsRoleTrafficOutcomeAndFailureAttribution(t *testing.T) {
	now := time.Date(2026, 12, 6, 4, 0, 0, 0, time.UTC)
	st := NewStats(func() time.Time { return now })

	// 1. Anonymous organic OK + upstream 429 + client 4xx + real upstream failure
	st.recordParseWithMeta("douyin", "OK", ChannelAnonymous, parseRequestMeta{trafficSource: TrafficSourceOrganic}, 40*time.Millisecond)
	st.recordParseWithMeta("tiktok", "RATE_LIMITED", ChannelAnonymous, parseRequestMeta{trafficSource: TrafficSourceOrganic}, 120*time.Millisecond)
	st.recordParseWithMeta("douyin", "INVALID_INPUT", ChannelAnonymous, parseRequestMeta{trafficSource: TrafficSourceOrganic}, 5*time.Millisecond)
	st.recordParseWithMeta("youtube", "UPSTREAM_TIMEOUT", ChannelAnonymous, parseRequestMeta{trafficSource: TrafficSourceOrganic}, 5000*time.Millisecond)

	// 2. Explicit admission 429, circuit_open, and platform_disabled attributions
	st.recordParseWithMeta("douyin", "RATE_LIMITED", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		failureAttr:   failureAttrAdmission429,
	}, 2*time.Millisecond)
	st.recordParseWithMeta("instagram", "UPSTREAM_UNAVAILABLE", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		failureAttr:   failureAttrCircuitOpen,
	}, 1*time.Millisecond)
	st.recordParseWithMeta("facebook", "UPSTREAM_UNAVAILABLE", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		failureAttr:   failureAttrPlatformDisabled,
	}, 1*time.Millisecond)

	// 3. Authenticated roles (owner, agent, friend) + synthetic patrol/smoke outcomes
	st.recordParseWithMeta("bilibili", "OK", ChannelOwner, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		role:          RoleOwner,
	}, 20*time.Millisecond)
	st.recordParseWithMeta("douyin", "OK", ChannelOwner, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		role:          RoleAgent,
	}, 25*time.Millisecond)
	st.recordParseWithMeta("x", "OK", ChannelOwner, parseRequestMeta{
		trafficSource: TrafficSourceOrganic,
		role:          RoleFriend,
	}, 30*time.Millisecond)
	st.recordParseWithMeta("douyin", "OK", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourcePatrol,
	}, 15*time.Millisecond)
	st.recordParseWithMeta("tiktok", "UPSTREAM_BLOCKED", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourcePatrol,
	}, 90*time.Millisecond)
	st.recordParseWithMeta("bilibili", "OK", ChannelAnonymous, parseRequestMeta{
		trafficSource: TrafficSourceSmoke,
	}, 18*time.Millisecond)

	snap := st.Snapshot()

	// Verify Role stratification
	if snap.Requests.ByRole.Anonymous != 10 ||
		snap.Requests.ByRole.Owner != 1 ||
		snap.Requests.ByRole.Agent != 1 ||
		snap.Requests.ByRole.Friend != 1 {
		t.Fatalf("unexpected ByRole: %+v", snap.Requests.ByRole)
	}

	// Verify TrafficSourceOutcome stratification
	org := snap.Requests.ByTrafficSourceOutcome.Organic
	if org.Total != 10 || org.OK != 4 || org.Failed != 6 || org.RateLimited != 2 {
		t.Fatalf("unexpected organic outcome: %+v", org)
	}
	pat := snap.Requests.ByTrafficSourceOutcome.Patrol
	if pat.Total != 2 || pat.OK != 1 || pat.Failed != 1 || pat.RateLimited != 0 {
		t.Fatalf("unexpected patrol outcome: %+v", pat)
	}
	smk := snap.Requests.ByTrafficSourceOutcome.Smoke
	if smk.Total != 1 || smk.OK != 1 || smk.Failed != 0 || smk.RateLimited != 0 {
		t.Fatalf("unexpected smoke outcome: %+v", smk)
	}

	// Verify mutually exclusive failure attribution (6 organic failed + 1 patrol failed = 7 total failed)
	fa := snap.Requests.FailureAttribution
	if fa.Admission429 != 1 || fa.Upstream429 != 1 || fa.CircuitOpen != 1 ||
		fa.PlatformDisabled != 1 || fa.Client4xx != 1 || fa.UpstreamFailure != 2 {
		t.Fatalf("unexpected failure_attribution: %+v", fa)
	}

	// Verify daily synthetic probe OK/Failed split and persistence round-trip
	today := snap.Daily[len(snap.Daily)-1]
	if today.SyntheticProbeTotal != 3 || today.SyntheticProbeOK != 2 || today.SyntheticProbeFailed != 1 {
		t.Fatalf("unexpected today synthetic probe split: total=%d ok=%d failed=%d",
			today.SyntheticProbeTotal, today.SyntheticProbeOK, today.SyntheticProbeFailed)
	}

	tmpPath := filepath.Join(t.TempDir(), "stats-v0112.json")
	if err := st.SaveSnapshot(tmpPath); err != nil {
		t.Fatalf("SaveSnapshot: %v", err)
	}
	reloaded := NewStats(func() time.Time { return now })
	if err := reloaded.LoadSnapshot(tmpPath, nil); err != nil {
		t.Fatalf("LoadSnapshot: %v", err)
	}
	reToday := reloaded.Snapshot().Daily[len(snap.Daily)-1]
	if reToday.SyntheticProbeTotal != 3 || reToday.SyntheticProbeOK != 2 || reToday.SyntheticProbeFailed != 1 {
		t.Fatalf("reloaded synthetic probe mismatch: %+v", reToday)
	}

	// Verify backward-compatible load of legacy v1 snapshot omitting synthetic_probe_ok/failed
	legacyDoc := map[string]any{
		"schema_version": 1,
		"timezone":       "Asia/Shanghai",
		"saved_at":       now.Format(time.RFC3339),
		"daily": []map[string]any{{
			"date":                  today.Date,
			"total":                 5,
			"ok":                    4,
			"failed":                1,
			"cache_hits":            2,
			"shanghai_hits":         1,
			"synthetic_probe_total": 2,
			"latency_bins":          [11]uint64{4, 1},
			"max_ms":                40,
			"by_platform":           map[string]any{},
		}},
		"hourly":            []any{},
		"dynamic_platforms": []string{},
	}
	rawLegacy, _ := json.Marshal(legacyDoc)
	legacyPath := filepath.Join(t.TempDir(), "legacy-v1.json")
	if err := os.WriteFile(legacyPath, rawLegacy, 0o600); err != nil {
		t.Fatalf("write legacy snapshot: %v", err)
	}
	legacyLoaded := NewStats(func() time.Time { return now })
	if err := legacyLoaded.LoadSnapshot(legacyPath, nil); err != nil {
		t.Fatalf("LoadSnapshot legacy: %v", err)
	}
	legToday := legacyLoaded.Snapshot().Daily[len(snap.Daily)-1]
	if legToday.SyntheticProbeTotal != 2 || legToday.SyntheticProbeOK != 0 || legToday.SyntheticProbeFailed != 0 {
		t.Fatalf("legacy snapshot load mismatch: %+v", legToday)
	}
}

func TestCircuitBreakerCumulativeTripsAndFastFailCountersSurviveRecovery(t *testing.T) {
	base := time.Date(2026, 12, 6, 5, 0, 0, 0, time.UTC)
	cfg := DefaultRuntimeConfig().CircuitBreaker
	cfg.ConsecutiveFailures = 2
	cfg.OpenDuration = 10 * time.Second
	cfg.HalfOpenMaxProbes = 1
	cb := newCircuitBreakerManager(cfg)

	cb.FinishOutcome("tiktok", "UPSTREAM_TIMEOUT", true, 0, base)
	cb.FinishOutcome("tiktok", "UPSTREAM_TIMEOUT", true, 0, base.Add(time.Second))

	// Open state: 2 requests fast-failed
	for i := 0; i < 2; i++ {
		if allowed, _, _ := cb.Allow("tiktok", base.Add(3*time.Second)); allowed {
			t.Fatalf("expected tiktok to be open")
		}
	}

	// Half-open state: 1st admitted, 2nd fast-failed while probe in flight, then 1st recovers
	ok1, _, gen1 := cb.Allow("tiktok", base.Add(15*time.Second))
	if !ok1 || gen1 == 0 {
		t.Fatalf("expected half-open probe admission")
	}
	if ok2, _, _ := cb.Allow("tiktok", base.Add(15*time.Second)); ok2 {
		t.Fatalf("expected 2nd concurrent half-open probe fast-fail")
	}
	cb.FinishOutcome("tiktok", "OK", false, gen1, base.Add(16*time.Second))

	var tkSnap CircuitBreakerPlatformSnapshot
	for _, row := range cb.Snapshot(base.Add(17 * time.Second)) {
		if row.Platform == "tiktok" {
			tkSnap = row
			break
		}
	}
	if tkSnap.State != CircuitStateClosed {
		t.Fatalf("expected tiktok recovered to closed, got %q", tkSnap.State)
	}
	if tkSnap.OpenTrips != 1 || tkSnap.FastFailRejects != 3 {
		t.Fatalf("expected open_trips=1 fast_fail_rejects=3 after recovery, got %+v", tkSnap)
	}
}

func TestAdmissionRejectionsResolveCoalesceAndSummaryVersions(t *testing.T) {
	cfg := DefaultAdmissionConfig()
	cfg.Parse.ClientBurst = 1
	cfg.Parse.ClientRPS = 0.001
	cfg.Parse.GlobalBurst = 10
	cfg.Parse.GlobalRPS = 10
	cfg.Parse.QueueWait = 0
	cfg.Parse.QueueSize = 0
	cfg.Resolve.GlobalConcurrency = 12
	cfg.Coalesce.GlobalConcurrency = 24

	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		send(w, http.StatusOK, unified.Object{"schema_version": "1.0", "code": "OK", "data": nil})
	})
	st := NewStats(nil)
	wrappedNext := &statsAttachedHandler{Handler: next, st: st}
	ownerTok := strings.Repeat("a", 40)
	ownerAuth, err := NewOwnerAuth(ownerTok)
	if err != nil {
		t.Fatalf("NewOwnerAuth: %v", err)
	}
	reg := NewAPIKeyRegistryFromOwnerAuth(cfg, ownerAuth)
	admHandler, err := WithAdmissionWithRegistry(wrappedNext, nil, "direct", "", cfg, reg)
	if err != nil {
		t.Fatalf("WithAdmissionWithRegistry: %v", err)
	}

	// 1st anonymous request consumes per-IP token; 2nd triggers client_rate_limit
	req1 := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url=https://www.douyin.com/video/1", nil)
	req1.RemoteAddr = "203.0.113.10:12345"
	admHandler.ServeHTTP(httptest.NewRecorder(), req1)

	req2 := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url=https://www.douyin.com/video/2", nil)
	req2.RemoteAddr = "203.0.113.10:12346"
	rec2 := httptest.NewRecorder()
	admHandler.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on 2nd request, got %d", rec2.Code)
	}

	// Invalid bearer token from same exhausted IP triggers auth_failure_throttle
	req3 := httptest.NewRequest(http.MethodGet, "/api/stats?schema_version=1.0", nil)
	req3.RemoteAddr = "203.0.113.10:12347"
	req3.Header.Set("Authorization", "Bearer invalid-token-value-12345678901234567890")
	rec3 := httptest.NewRecorder()
	admHandler.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 auth throttle, got %d", rec3.Code)
	}

	// Verify AdmissionStatsSnapshot includes resolve, coalesce, and rejection counts
	snap := st.Snapshot()
	if snap.Admission.Resolve.ConcurrencyLimit != 12 {
		t.Fatalf("expected resolve concurrency_limit=12, got %d", snap.Admission.Resolve.ConcurrencyLimit)
	}
	if snap.Admission.Coalesce.ConcurrencyLimit != 24 {
		t.Fatalf("expected coalesce concurrency_limit=24, got %d", snap.Admission.Coalesce.ConcurrencyLimit)
	}
	if snap.Admission.Rejections.ClientRateLimit != 1 || snap.Admission.Rejections.AuthFailureThrottle != 1 {
		t.Fatalf("unexpected admission rejections: %+v", snap.Admission.Rejections)
	}
	if snap.Requests.FailureAttribution.Admission429 != 1 {
		t.Fatalf("expected admission_429=1 on parse request, got %+v", snap.Requests.FailureAttribution)
	}

	// Verify SummaryReporter.FormatLine emits shortened sanitized sh_versions without leaking node IDs
	st.SetShanghaiSource(staticShanghaiStatsProvider{
		snap: shresolver.StatsSnapshot{
			Enabled:        true,
			Mode:           "pull",
			ConnectedNodes: 2,
			WaitingWorkers: 4,
			WorkerVersions: []shresolver.WorkerVersionSnapshot{
				{Version: "2116e38829acb9c6551a17c985e016f627771980", ConnectedNodes: 2, WaitingWorkers: 4},
			},
		},
	})
	line := st.FormatSummaryLine()
	if !strings.Contains(line, "sh_versions=2116e38:2") {
		t.Fatalf("expected sh_versions=2116e38:2 in summary line, got: %s", line)
	}
}

type statsAttachedHandler struct {
	http.Handler
	st *Stats
}

func (s *statsAttachedHandler) Stats() *Stats { return s.st }

type staticShanghaiStatsProvider struct {
	snap shresolver.StatsSnapshot
}

func (p staticShanghaiStatsProvider) ShanghaiStatsSnapshot() shresolver.StatsSnapshot {
	return p.snap
}

type stubVimeoBlockedExtractor struct{}

func (stubVimeoBlockedExtractor) Enabled() bool { return true }
func (stubVimeoBlockedExtractor) Extract(context.Context, string) (*ytengine.Info, error) {
	return nil, &ytengine.Error{
		Code:      ytengine.CodeUpstreamBlocked,
		Message:   "上游拒绝访问",
		Retryable: false,
		Extractor: "Vimeo",
	}
}

func TestPerPlatformSyntheticLedgerIntegrityAndVimeoKey(t *testing.T) {
	now := time.Date(2026, 12, 6, 4, 30, 0, 0, time.UTC)
	cat, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	h, err := New(cat, map[string]Adapter{
		"douyin": AdapterFunc(func(_ context.Context, src string, ts int64) (unified.Object, error) {
			return makeGenericOKPayload("douyin", src, ts, ""), nil
		}),
	}, func() time.Time { return now }, nil)
	if err != nil {
		t.Fatalf("New handler: %v", err)
	}
	h.Stats().clock = func() time.Time { return now }
	h.SetGenericAdapter(ytgeneric.NewGenericNamed(stubVimeoBlockedExtractor{}, nil, nil))

	// 1. Organic douyin OK
	reqOrganic := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.douyin.com/video/7000000000000000001"), nil)
	reqOrganic.Header.Set("User-Agent", "Mozilla/5.0")
	recOrganic := httptest.NewRecorder()
	h.ServeHTTP(recOrganic, reqOrganic)
	if recOrganic.Code != http.StatusOK {
		t.Fatalf("organic douyin status = %d, want 200", recOrganic.Code)
	}

	// 2. Unauthenticated Patrol probe hitting Vimeo UPSTREAM_BLOCKED:
	// MUST still write to the full raw daily ledger AND record per-platform synthetic sub-counts under exact key "vimeo".
	reqPatrolVimeo := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://vimeo.com/76979871"), nil)
	reqPatrolVimeo.Header.Set("User-Agent", "DokiTool-Patrol/1.0")
	recVimeo := httptest.NewRecorder()
	h.ServeHTTP(recVimeo, reqPatrolVimeo)
	if recVimeo.Code != http.StatusForbidden {
		t.Fatalf("patrol vimeo status = %d, want 403", recVimeo.Code)
	}

	// 3. Patrol probe hitting douyin OK (cache hit on same URL is still attributed as synthetic)
	reqPatrolDouyin := httptest.NewRequest(http.MethodGet, "/api/parse?schema_version=1.0&url="+url.QueryEscape("https://www.douyin.com/video/7000000000000000001"), nil)
	reqPatrolDouyin.Header.Set("User-Agent", "DokiTool-Patrol/1.0")
	recPatrolDouyin := httptest.NewRecorder()
	h.ServeHTTP(recPatrolDouyin, reqPatrolDouyin)
	if recPatrolDouyin.Code != http.StatusOK {
		t.Fatalf("patrol douyin status = %d, want 200", recPatrolDouyin.Code)
	}

	snap := h.Stats().Snapshot()
	today := snap.Daily[len(snap.Daily)-1]
	// Full raw ledger MUST contain all 3 requests (never dropped by unauthenticated UA)
	if today.Total != 3 || today.OK != 2 || today.Failed != 1 {
		t.Fatalf("raw daily ledger = %+v, want total=3 ok=2 failed=1", today)
	}
	if today.SyntheticProbeTotal != 2 || today.SyntheticProbeOK != 1 || today.SyntheticProbeFailed != 1 {
		t.Fatalf("daily synthetic summary = total:%d ok:%d failed:%d, want 2/1/1", today.SyntheticProbeTotal, today.SyntheticProbeOK, today.SyntheticProbeFailed)
	}

	vimeoPlat, ok := today.ByPlatform["vimeo"]
	if !ok {
		t.Fatalf("expected exact platform key 'vimeo' in daily.by_platform, got keys: %v", today.ByPlatform)
	}
	if vimeoPlat.Total != 1 || vimeoPlat.Failed != 1 || vimeoPlat.ByCode["UPSTREAM_BLOCKED"] != 1 {
		t.Fatalf("unexpected raw vimeo stats: %+v", vimeoPlat)
	}
	if vimeoPlat.SyntheticTotal != 1 || vimeoPlat.SyntheticOK != 0 || vimeoPlat.SyntheticFailed != 1 || vimeoPlat.SyntheticByCode["UPSTREAM_BLOCKED"] != 1 {
		t.Fatalf("unexpected synthetic vimeo stats: %+v", vimeoPlat)
	}

	douyinPlat := today.ByPlatform["douyin"]
	if douyinPlat.Total != 2 || douyinPlat.OK != 2 || douyinPlat.SyntheticTotal != 1 || douyinPlat.SyntheticOK != 1 || douyinPlat.SyntheticByCode["OK"] != 1 {
		t.Fatalf("unexpected douyin stats: %+v", douyinPlat)
	}

	// Verify persistence round-trip preserves synthetic_total/ok/failed/by_code
	snapPath := filepath.Join(t.TempDir(), "stats-synthetic-per-platform.json")
	if err := h.Stats().SaveSnapshot(snapPath); err != nil {
		t.Fatalf("SaveSnapshot: %v", err)
	}
	reloaded := NewStats(func() time.Time { return now })
	if err := reloaded.LoadSnapshot(snapPath, nil); err != nil {
		t.Fatalf("LoadSnapshot: %v", err)
	}
	reloadedToday := reloaded.Snapshot().Daily[len(reloaded.Snapshot().Daily)-1]
	reloadedVimeo := reloadedToday.ByPlatform["vimeo"]
	if reloadedVimeo.Total != 1 || reloadedVimeo.SyntheticTotal != 1 || reloadedVimeo.SyntheticFailed != 1 || reloadedVimeo.SyntheticByCode["UPSTREAM_BLOCKED"] != 1 {
		t.Fatalf("reloaded vimeo synthetic stats mismatch: %+v", reloadedVimeo)
	}
	reloadedDouyin := reloadedToday.ByPlatform["douyin"]
	if reloadedDouyin.Total != 2 || reloadedDouyin.SyntheticTotal != 1 || reloadedDouyin.SyntheticOK != 1 || reloadedDouyin.SyntheticByCode["OK"] != 1 {
		t.Fatalf("reloaded douyin synthetic stats mismatch: %+v", reloadedDouyin)
	}
	if reloadedVimeo.EgressRestricted != 1 {
		t.Fatalf("reloaded vimeo egress_restricted = %d, want 1", reloadedVimeo.EgressRestricted)
	}
}

type dynamicTikTokRiskStub struct {
	proxy bool
}

func (d *dynamicTikTokRiskStub) TikTokRiskStatsSnapshot() apitelemetry.TikTokRiskStats {
	return apitelemetry.TikTokRiskStats{
		ProxyConfigured: d.proxy,
		TransportMode:   "chrome150",
	}
}

func TestRateLimitAndPointInTimeTikTokEgressAttributionPersistence(t *testing.T) {
	now := time.Date(2026, 12, 6, 6, 0, 0, 0, time.UTC)
	st := NewStats(func() time.Time { return now })
	tkRisk := &dynamicTikTokRiskStub{proxy: false}
	st.SetTikTokRiskSource(tkRisk)

	// J-R1: Mix 5 OK + 3 upstream 429 + 2 local admission 429 on instagram (both daily & since_start)
	for i := 0; i < 5; i++ {
		st.recordParseWithMeta("instagram", "OK", ChannelAnonymous, parseRequestMeta{trafficSource: TrafficSourceOrganic}, 30*time.Millisecond)
	}
	for i := 0; i < 3; i++ {
		st.recordParseWithMeta("instagram", "RATE_LIMITED", ChannelAnonymous, parseRequestMeta{trafficSource: TrafficSourceOrganic}, 80*time.Millisecond)
	}
	for i := 0; i < 2; i++ {
		st.recordParseWithMeta("instagram", "RATE_LIMITED", ChannelAnonymous, parseRequestMeta{
			trafficSource: TrafficSourceOrganic,
			failureAttr:   failureAttrAdmission429,
		}, 2*time.Millisecond)
	}

	// J-R4: Same day TikTok UPSTREAM_BLOCKED before and after enabling proxy
	for i := 0; i < 3; i++ {
		st.recordParseWithMeta("tiktok", "UPSTREAM_BLOCKED", ChannelAnonymous, parseRequestMeta{trafficSource: TrafficSourceOrganic}, 50*time.Millisecond)
	}
	tkRisk.proxy = true
	for i := 0; i < 2; i++ {
		st.recordParseWithMeta("tiktok", "UPSTREAM_BLOCKED", ChannelAnonymous, parseRequestMeta{trafficSource: TrafficSourceOrganic}, 60*time.Millisecond)
	}

	snap := st.Snapshot()
	if snap.Requests.FailureAttribution.Admission429 != 2 || snap.Requests.FailureAttribution.Upstream429 != 3 {
		t.Fatalf("unexpected failure_attribution: %+v", snap.Requests.FailureAttribution)
	}
	foundIGAdm := uint64(0)
	for _, cell := range snap.Requests.Admission429ByPlatform {
		if cell.Platform == "instagram" && cell.Channel == ChannelAnonymous {
			foundIGAdm = cell.Count
		}
	}
	if foundIGAdm != 2 {
		t.Fatalf("expected admission_429_by_platform[instagram,anonymous]=2, got %+v", snap.Requests.Admission429ByPlatform)
	}

	today := snap.Daily[len(snap.Daily)-1]
	ig := today.ByPlatform["instagram"]
	if ig.ByCode["RATE_LIMITED"] != 5 || ig.AdmissionRateLimited != 2 || ig.UpstreamRateLimited != 3 {
		t.Fatalf("unexpected instagram 429 attribution: %+v", ig)
	}
	tk := today.ByPlatform["tiktok"]
	if tk.ByCode["UPSTREAM_BLOCKED"] != 5 || tk.EgressRestricted != 3 || tk.EgressProxiedBlocked != 2 {
		t.Fatalf("unexpected tiktok point-in-time egress attribution: %+v", tk)
	}

	// Persistence round-trip preserves exact attribution even if proxy switch later flips back to false
	snapPath := filepath.Join(t.TempDir(), "stats-jr1-jr4.json")
	if err := st.SaveSnapshot(snapPath); err != nil {
		t.Fatalf("SaveSnapshot: %v", err)
	}
	reloaded := NewStats(func() time.Time { return now })
	reloaded.SetTikTokRiskSource(&dynamicTikTokRiskStub{proxy: false})
	if err := reloaded.LoadSnapshot(snapPath, nil); err != nil {
		t.Fatalf("LoadSnapshot: %v", err)
	}
	reToday := reloaded.Snapshot().Daily[len(snap.Daily)-1]
	reIG := reToday.ByPlatform["instagram"]
	if reIG.AdmissionRateLimited != 2 || reIG.UpstreamRateLimited != 3 {
		t.Fatalf("reloaded instagram 429 attribution mismatch: %+v", reIG)
	}
	reTK := reToday.ByPlatform["tiktok"]
	if reTK.EgressRestricted != 3 || reTK.EgressProxiedBlocked != 2 {
		t.Fatalf("reloaded tiktok point-in-time egress attribution mismatch: %+v", reTK)
	}
}
