package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func TestParseConfigBoundsValidation(t *testing.T) {
	badCases := [][]string{
		{"-profile", "unknown"},
		{"-warmup", "-1s"},
		{"-warmup", "11m"},
		{"-duration", "0s"},
		{"-duration", "31m"},
		{"-fast-latency", "-1ms"},
		{"-slow-latency", "31s"},
		{"-hot-ratio", "-0.1"},
		{"-hot-ratio", "1.1"},
		{"-hot-urls", "4"},
		{"-clients", "0"},
		{"-clients", "70000"},
		{"-cache", "invalid"},
		{"-ytdlp-concurrency", "25"},
		{"-shanghai-workers", "99"},
		{"-owner-ratio", "-0.2"},
		{"-owner-ratio", "1.2"},
		{"-owner-concurrency", "-1"},
		{"-owner-concurrency", "33"},
		{"-rps", "0"},
		{"-rps", "9999"},
		{"extra-arg"},
	}
	for _, args := range badCases {
		if _, err := parseConfig(args); err == nil {
			t.Fatalf("expected parseConfig(%v) to fail bounds validation", args)
		}
	}
}

func TestLoopbackClientRejectsExternalAddresses(t *testing.T) {
	c := newLoopbackClient(4, time.Second)
	defer c.CloseIdleConnections()

	for _, target := range []string{
		"http://93.184.216.34/",
		"http://example.com/",
	} {
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, target, nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := c.Do(req)
		if resp != nil {
			resp.Body.Close()
		}
		if err == nil {
			t.Fatalf("expected non-loopback target %q to be rejected", target)
		}
	}
}

func TestParseConfigProdCalibratedDefaultsAndOverrides(t *testing.T) {
	cfg, err := parseConfig([]string{"-profile", "prod-calibrated", "-rps", "20", "-duration", "1s"})
	if err != nil {
		t.Fatalf("parseConfig prod-calibrated: %v", err)
	}
	if cfg.fastLatency != 600*time.Millisecond || cfg.slowLatency != 3500*time.Millisecond || cfg.shanghaiLatency != 1700*time.Millisecond {
		t.Fatalf("prod-calibrated defaults = (fast=%s, slow=%s, sh=%s), want (600ms, 3.5s, 1.7s)",
			cfg.fastLatency, cfg.slowLatency, cfg.shanghaiLatency)
	}

	override, err := parseConfig([]string{
		"-profile", "prod-calibrated",
		"-fast-latency", "50ms",
		"-slow-latency", "100ms",
		"-shanghai-latency", "250ms",
		"-rps", "20",
		"-duration", "1s",
	})
	if err != nil {
		t.Fatalf("parseConfig prod-calibrated overrides: %v", err)
	}
	if override.fastLatency != 50*time.Millisecond || override.slowLatency != 100*time.Millisecond || override.shanghaiLatency != 250*time.Millisecond {
		t.Fatalf("prod-calibrated overrides = (fast=%s, slow=%s, sh=%s), want (50ms, 100ms, 250ms)",
			override.fastLatency, override.slowLatency, override.shanghaiLatency)
	}
}

func TestLoadtestProfilesSmokeLoopbackOnly(t *testing.T) {
	for _, profile := range []string{"baseline", "current", "prod-calibrated", "pre-pr5", "post-pr5"} {
		var out bytes.Buffer
		err := run([]string{
			"-profile", profile,
			"-rps", "60",
			"-duration", "400ms",
			"-fast-latency", "5ms",
			"-slow-latency", "15ms",
			"-shanghai-latency", "5ms",
			"-json",
		}, &out)
		if err != nil {
			t.Fatalf("profile %s smoke failed: %v", profile, err)
		}
		var results []tierResult
		if err := json.Unmarshal(out.Bytes(), &results); err != nil {
			t.Fatalf("decode json output for %s: %v", profile, err)
		}
		if len(results) != 1 {
			t.Fatalf("expected 1 tier result, got %d", len(results))
		}
		r := results[0]
		if r.Overall.Requests < 12 {
			t.Fatalf("expected at least 12 requests in smoke run for %s, got %d", profile, r.Overall.Requests)
		}
		if r.Overall.OtherErr != 0 {
			t.Fatalf("expected zero non-429 errors for %s, got %d", profile, r.Overall.OtherErr)
		}
		if r.SendDurationSec <= 0 || r.EffectiveThroughputRPS <= 0 {
			t.Fatalf("expected positive SendDurationSec & EffectiveThroughputRPS for %s, got send=%.3f eff=%.2f", profile, r.SendDurationSec, r.EffectiveThroughputRPS)
		}
		if r.RSSSamples < 2 || r.PeakTreeRSSMiB <= 0 {
			t.Fatalf("expected continuous process-tree RSS sampling (>=2 samples) for %s, got samples=%d peak=%.2f", profile, r.RSSSamples, r.PeakTreeRSSMiB)
		}
		if (profile == "current" || profile == "prod-calibrated") && (r.ShanghaiHits == 0 || r.ShanghaiBilibiliHits == 0) {
			t.Fatalf("expected Shanghai PullBroker total and Bilibili hits > 0 in %s smoke run, got total=%d bilibili=%d", profile, r.ShanghaiHits, r.ShanghaiBilibiliHits)
		}
		if profile == "post-pr5" {
			if r.OwnerAgent.OK == 0 || r.Anonymous.OK == 0 {
				t.Fatalf("expected both owner and anonymous 200 OKs in post-pr5 smoke run, got owner=%d anon=%d", r.OwnerAgent.OK, r.Anonymous.OK)
			}
			if r.WeiboOwnerDirect == 0 || r.WeiboAnonRelay != 0 {
				t.Fatalf("expected Weibo direct > 0 and zero legacy relay in post-pr5, got direct=%d relay=%d", r.WeiboOwnerDirect, r.WeiboAnonRelay)
			}
		}
		if profile == "pre-pr5" && r.WeiboAnonRelay != 0 {
			t.Fatalf("expected zero legacy Weibo relay URLs in pre-pr5, got %d", r.WeiboAnonRelay)
		}
	}
}

func TestLoadtestAdversarialScenariosLoopbackOnly(t *testing.T) {
	if _, err := parseConfig([]string{"-scenario", "invalid-scenario"}); err == nil {
		t.Fatal("expected invalid -scenario to fail validation")
	}
	for _, sc := range []string{"hot-stampede", "fault-isolation", "cache-penetration", "shared-nat"} {
		var out bytes.Buffer
		err := run([]string{"-scenario", sc, "-rps", "30", "-duration", "300ms", "-fast-latency", "10ms", "-slow-latency", "80ms", "-json"}, &out)
		if err != nil {
			t.Fatalf("scenario %s failed: %v", sc, err)
		}
		var results []tierResult
		if err := json.Unmarshal(out.Bytes(), &results); err != nil || len(results) == 0 {
			t.Fatalf("scenario %s json decode failed: err=%v len=%d", sc, err, len(results))
		}
		if results[0].Overall.Requests == 0 {
			t.Fatalf("scenario %s recorded 0 requests", sc)
		}
		if results[0].RSSSamples < 2 || results[0].PeakTreeRSSMiB <= 0 {
			t.Fatalf("scenario %s missing continuous process-tree RSS samples: samples=%d peak=%.2f", sc, results[0].RSSSamples, results[0].PeakTreeRSSMiB)
		}
	}
}

func TestAssessSteadyStateCriteria(t *testing.T) {
	okFast := classSummary{OK: 50, FirstHalfOKP95MS: 600, SecondHalfOKP95MS: 620}
	okSlow := classSummary{OK: 20, FirstHalfOKP95MS: 3500, SecondHalfOKP95MS: 3600}
	okOverall := classSummary{Requests: 70, OK: 70}

	if steady, notes := assessSteadyState(okOverall, okFast, okSlow, 30, 3.2, 3.5, 0.5); !steady {
		t.Fatalf("expected steady=true, got false (%s)", notes)
	}
	if steady, _ := assessSteadyState(okOverall, okFast, okSlow, 6, 3.2, 3.5, 0.0); steady {
		t.Fatal("expected 6s short burst window to be rejected as non-steady-state")
	}
	if steady, _ := assessSteadyState(okOverall, okFast, okSlow, 30, 12.5, 3.5, 0.0); steady {
		t.Fatal("expected 12.5s drain backlog to be rejected as non-steady-state")
	}
	driftingSlow := classSummary{OK: 20, FirstHalfOKP95MS: 4000, SecondHalfOKP95MS: 11000}
	if steady, _ := assessSteadyState(okOverall, okFast, driftingSlow, 30, 3.5, 3.5, 0.0); steady {
		t.Fatal("expected drifting slow p95 (4s -> 11s) to be rejected as non-steady-state")
	}
	if steady, _ := assessSteadyState(okOverall, okFast, okSlow, 30, 3.2, 3.5, 18.0); steady {
		t.Fatal("expected 18% Shanghai fallback to be rejected as non-steady-state")
	}
}
