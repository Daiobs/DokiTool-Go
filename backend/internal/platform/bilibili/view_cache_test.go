package bilibili

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func makeMultiPartViewResponse(bvid string, pages int) []byte {
	pageRows := make([]map[string]any, 0, pages)
	for i := 1; i <= pages; i++ {
		pageRows = append(pageRows, map[string]any{
			"cid":       int64(1000 + i),
			"page":      i,
			"part":      fmt.Sprintf("Episode %d", i),
			"duration":  90,
			"dimension": map[string]any{"width": 1920, "height": 1080, "rotate": 0},
		})
	}
	doc := map[string]any{
		"code": 0,
		"data": map[string]any{
			"bvid":    bvid,
			"title":   "Multi-P Cache Test " + bvid,
			"pic":     "https://i0.hdslb.com/bfs/archive/cover.jpg",
			"desc":    "desc",
			"pubdate": 1700000000,
			"owner":   map[string]any{"name": "tester", "face": "https://i0.hdslb.com/bfs/face/avatar.jpg"},
			"pages":   pageRows,
		},
	}
	b, _ := json.Marshal(doc)
	return b
}

func makePlayResponseForCID(cid int64, exp int64) []byte {
	mediaURL := fmt.Sprintf("https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/%d/%d-1-80.mp4?deadline=%d&e=sig", cid, cid, exp)
	doc := map[string]any{
		"code": 0,
		"data": map[string]any{
			"quality": 80,
			"durl": []map[string]any{
				{"url": mediaURL, "size": 5242880, "length": 90000},
			},
		},
	}
	b, _ := json.Marshal(doc)
	return b
}

type viewCacheExecFunc func(context.Context, fetch.Request) (fetch.Response, error)

func (f viewCacheExecFunc) Do(ctx context.Context, req fetch.Request) (fetch.Response, error) {
	return f(ctx, req)
}

func TestViewCacheMultiPartHitTTLDefensiveCloneAndLRUEviction(t *testing.T) {
	const (
		bvid1 = "BV1cache0001"
		bvid2 = "BV1cache0002"
		bvid3 = "BV1cache0003"
		now   = int64(1790000000)
		exp   = now + 3600
	)
	baseClock := time.Unix(now, 0).UTC()
	var clockMu sync.Mutex
	curClock := baseClock
	getClock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curClock
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		curClock = curClock.Add(d)
		clockMu.Unlock()
	}

	var viewCalls atomic.Int32
	var playCalls atomic.Int32
	var failNextView atomic.Bool

	exec := viewCacheExecFunc(func(_ context.Context, req fetch.Request) (fetch.Response, error) {
		if strings.Contains(req.URL, "/x/web-interface/view?") {
			viewCalls.Add(1)
			if failNextView.Load() {
				return fetch.Response{StatusCode: 200, Body: []byte(`{"code":-404,"message":"not found"}`)}, nil
			}
			for _, id := range []string{bvid1, bvid2, bvid3} {
				if strings.Contains(req.URL, "bvid="+id) {
					return fetch.Response{StatusCode: 200, Body: makeMultiPartViewResponse(id, 3)}, nil
				}
			}
		}
		if strings.Contains(req.URL, "/x/player/playurl?") {
			playCalls.Add(1)
			for cid := int64(1001); cid <= 1003; cid++ {
				if strings.Contains(req.URL, fmt.Sprintf("cid=%d", cid)) {
					return fetch.Response{StatusCode: 200, Body: makePlayResponseForCID(cid, exp)}, nil
				}
			}
		}
		return fetch.Response{StatusCode: 404}, nil
	})

	p := New(exec).WithViewCache(30*time.Second, 2).WithClock(getClock)

	// 1. Parse ?p=1, ?p=2, ?p=3 of the same BVID within 30s -> ONLY 1 upstream /view call, 3 /playurl calls!
	for part := 1; part <= 3; part++ {
		env, err := p.Parse(context.Background(), fmt.Sprintf("https://www.bilibili.com/video/%s/?p=%d", bvid1, part), now)
		if err != nil {
			t.Fatalf("Parse p=%d failed: %v", part, err)
		}
		if unified.Str(env["code"]) != "OK" {
			t.Fatalf("Parse p=%d non-OK: %+v", part, env)
		}
		// Mutating returned envelope must NOT poison cached view data for subsequent calls.
		unified.Map(env["data"])["title"] = "MUTATED-BY-CALLER"
	}
	if viewCalls.Load() != 1 || playCalls.Load() != 3 {
		t.Fatalf("expected 1 view call and 3 playurl calls across 3 parts, got view=%d play=%d", viewCalls.Load(), playCalls.Load())
	}

	// Verify cached view stayed uncorrupted after caller mutation.
	envCheck, err := p.Parse(context.Background(), "https://www.bilibili.com/video/"+bvid1+"/?p=1", now)
	if err != nil || unified.Str(unified.Map(envCheck["data"])["title"]) != "Multi-P Cache Test "+bvid1 {
		t.Fatalf("view cache was corrupted by caller mutation: err=%v title=%q", err, unified.Str(unified.Map(envCheck["data"])["title"]))
	}
	if viewCalls.Load() != 1 {
		t.Fatalf("expected cached hit, got viewCalls=%d", viewCalls.Load())
	}

	// 2. LRU capacity=2 eviction: insert bvid2 then bvid3 -> bvid1 must be evicted.
	for _, id := range []string{bvid2, bvid3} {
		if _, err := p.Parse(context.Background(), "https://www.bilibili.com/video/"+id+"/", now); err != nil {
			t.Fatal(err)
		}
	}
	if viewCalls.Load() != 3 {
		t.Fatalf("expected 3 total view calls after bvid2+bvid3, got %d", viewCalls.Load())
	}
	if _, err := p.Parse(context.Background(), "https://www.bilibili.com/video/"+bvid1+"/", now); err != nil {
		t.Fatal(err)
	}
	if viewCalls.Load() != 4 {
		t.Fatalf("expected bvid1 to have been evicted by maxEntries=2 LRU, got viewCalls=%d", viewCalls.Load())
	}

	// 3. TTL expiry at 30s triggers a fresh upstream /view request.
	advance(30 * time.Second)
	if _, err := p.Parse(context.Background(), "https://www.bilibili.com/video/"+bvid1+"/", now+30); err != nil {
		t.Fatal(err)
	}
	if viewCalls.Load() != 5 {
		t.Fatalf("expected expired view cache entry to re-fetch after 30s, got viewCalls=%d", viewCalls.Load())
	}

	// 4. Error responses (code != 0) are NEVER cached.
	failNextView.Store(true)
	errEnv, err := p.Parse(context.Background(), "https://www.bilibili.com/video/BV1miss00001/", now+30)
	if err != nil || unified.Str(errEnv["code"]) != "CONTENT_UNAVAILABLE" {
		t.Fatalf("expected CONTENT_UNAVAILABLE on -404 view, got err=%v env=%+v", err, errEnv)
	}
	failNextView.Store(false)
	if _, cached := p.viewCache.get("BV1miss00001", getClock()); cached {
		t.Fatal("error view response must never be cached")
	}
}

func TestPreparePublicSkipsRedundantAnnotationWhenAlreadyAnnotated(t *testing.T) {
	const now int64 = 1790000000
	exp := now + 3600
	mediaURL := fmt.Sprintf("https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/1001/1001-1-80.mp4?deadline=%d&e=sig", exp)

	unannotated := unified.Object{
		"schema_version": "1.0",
		"code":           "OK",
		"data": unified.Object{
			"platform":        "bilibili",
			"generated_at":    time.Unix(now, 0).UTC().Format(time.RFC3339),
			"default_item_id": "BV1test-p1",
			"items": unified.Array{
				unified.Object{
					"id":   "BV1test-p1",
					"type": "video",
					"variants": unified.Array{
						unified.Object{
							"id": "v1",
							"delivery": unified.Object{
								"kind": "file",
								"sources": unified.Array{
									unified.Object{"id": "s1", "url": mediaURL, "access": "direct"},
								},
							},
						},
					},
				},
			},
		},
	}

	// 1st PreparePublic call annotates browser_fetch="allowed" and expires_at without mutating caller input.
	annotated, err := PreparePublic(context.Background(), "bilibili", unannotated, now)
	if err != nil {
		t.Fatalf("1st PreparePublic failed: %v", err)
	}
	origSrc := unified.Map(unified.Slice(unified.Map(unified.Map(unified.Slice(unified.Map(unified.Slice(unified.Map(unannotated["data"])["items"])[0])["variants"])[0])["delivery"])["sources"])[0])
	if origSrc["browser_fetch"] != nil || origSrc["expires_at"] != nil {
		t.Fatalf("1st PreparePublic mutated caller input in place: %+v", origSrc)
	}
	annSrc := unified.Map(unified.Slice(unified.Map(unified.Map(unified.Slice(unified.Map(unified.Slice(unified.Map(annotated["data"])["items"])[0])["variants"])[0])["delivery"])["sources"])[0])
	if annSrc["browser_fetch"] != "allowed" || annSrc["expires_at"] == nil {
		t.Fatalf("1st PreparePublic did not annotate source: %+v", annSrc)
	}

	// 2nd PreparePublic call sees zero missing annotations and avoids redundant deep-clone/re-annotation.
	if bilibiliDataNeedsAnnotation(unified.Map(annotated["data"])) {
		t.Fatal("already-annotated envelope should not trigger second annotation pass")
	}
	second, err := PreparePublic(context.Background(), "bilibili", annotated, now)
	if err != nil {
		t.Fatalf("2nd PreparePublic failed: %v", err)
	}
	if !unified.Equal(annotated, second) {
		t.Fatal("2nd PreparePublic output drifted from 1st PreparePublic")
	}
}

func TestNormalizeLegacyInMemoryParityWithLegacyWire(t *testing.T) {
	cases := []struct {
		name  string
		input object
	}{
		{
			name: "boundary_numbers_types_and_nesting",
			input: object{
				"code":        200,
				"int32":       int32(-5),
				"int64_max":   int64(math.MaxInt64),
				"int64_min":   int64(math.MinInt64),
				"uint64_big":  uint64(math.MaxInt64) + 1024,
				"float32":     float32(1.5),
				"float_1e6":   float64(1e6),
				"float_1e_4":  float64(1e-4),
				"float_1e_5":  float64(1e-5),
				"float_1e16":  float64(1e16),
				"float_1e17":  float64(1e17),
				"float_1e20":  float64(1e20),
				"float_neg20": float64(-1e20),
				"neg_zero_f":  math.Copysign(0, -1),
				"neg_zero_s":  "-0",
				"neg_zero_fs": "-0.0",
				"pos_zero_s":  "+0",
				"padded_int":  " 0042 ",
				"overflow_s":  "9223372036854775808",
				"hex_str":     "0x10",
				"jn_neg_zero": json.Number("-0"),
				"jn_1_00":     json.Number("1.00"),
				"jn_1e6":      json.Number("1e6"),
				"jn_1e_5":     json.Number("1e-5"),
				"msg":         "解析成功 🚀",
				"bool_t":      true,
				"bool_f":      false,
				"nil_val":     nil,
				"empty_map":   object{},
				"empty_arr":   array{},
				"data": object{
					"title":   "00102",
					"zero":    json.Number("-0"),
					"empty":   object{},
					"nested":  array{object{"n": "42", "f": "3.5", "s": "hello", "m": object{}}},
					"numZero": "0",
				},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			want, err := legacyWire(tc.input)
			if err != nil {
				t.Fatalf("legacyWire failed: %v", err)
			}
			got, err := normalizeLegacyInMemory(tc.input)
			if err != nil {
				t.Fatalf("normalizeLegacyInMemory failed: %v", err)
			}
			if !reflect.DeepEqual(got, want) {
				a, _ := unified.Encode(got)
				b, _ := unified.Encode(want)
				t.Fatalf("normalizeLegacyInMemory != legacyWire (deep type/value mismatch):\ngot:  %#v (%s)\nwant: %#v (%s)", got, a, want, b)
			}
		})
	}

	t.Run("error_parity_on_nan_inf_invalid_utf8_and_empty_top_object", func(t *testing.T) {
		badInputs := []object{
			{},
			{"x": int8(1)},
			{"x": math.NaN()},
			{"x": math.Inf(1)},
			{"x": math.Inf(-1)},
			{"x": string([]byte{0xff, 0xfe})},
			{string([]byte{0xff}): "ok"},
			{"x": json.Number("not-a-number")},
		}
		for i, bad := range badInputs {
			_, errWant := legacyWire(bad)
			_, errGot := normalizeLegacyInMemory(bad)
			if errWant == nil || errGot == nil {
				t.Fatalf("case %d: expected both to fail, legacyWire=%v normalizeLegacyInMemory=%v", i, errWant, errGot)
			}
		}
	})

	t.Run("differential_parity_across_all_golden_php_baseline_fixtures", func(t *testing.T) {
		rawBytes, err := os.ReadFile(filepath.Join("testdata", "php-baseline.json"))
		if err != nil {
			t.Fatalf("read php-baseline.json: %v", err)
		}
		doc, err := unified.Decode(rawBytes)
		if err != nil {
			t.Fatalf("decode php-baseline.json: %v", err)
		}
		fixtures := unified.Slice(doc["cases"])
		if len(fixtures) == 0 {
			t.Fatal("expected non-empty php-baseline.json cases")
		}
		checked := 0
		for _, item := range fixtures {
			entry := unified.Map(item)
			for _, key := range []string{"legacy", "expected_legacy", "raw", "view", "play"} {
				if sub := unified.Map(entry[key]); sub != nil {
					want, errW := legacyWire(sub)
					got, errG := normalizeLegacyInMemory(sub)
					if (errW != nil) != (errG != nil) {
						t.Fatalf("fixture %v.%s error mismatch: wire=%v inmem=%v", entry["name"], key, errW, errG)
					}
					if errW == nil && !reflect.DeepEqual(got, want) {
						t.Fatalf("fixture %v.%s diverged from legacyWire", entry["name"], key)
					}
					checked++
				}
			}
			want, errW := legacyWire(entry)
			got, errG := normalizeLegacyInMemory(entry)
			if (errW != nil) != (errG != nil) || (errW == nil && !reflect.DeepEqual(got, want)) {
				t.Fatalf("fixture %v full-object diverged from legacyWire (errW=%v errG=%v)", entry["name"], errW, errG)
			}
			checked++
		}
		if checked < len(fixtures) {
			t.Fatalf("expected at least %d fixture differential checks, got %d", len(fixtures), checked)
		}
	})
}

func BenchmarkBilibiliLegacyWireVsInMemory(b *testing.B) {
	viewDoc, _ := unified.Decode(makeMultiPartViewResponse("BV1bench0001", 20))
	playDoc, _ := unified.Decode(makePlayResponseForCID(1001, 1790003600))
	detail := unified.Map(viewDoc["data"])
	selected := unified.Map(unified.Slice(detail["pages"])[0])
	legacy := buildResponse(detail, "BV1bench0001", 1, selected, playDoc)

	b.Run("legacyWire_JSON_roundtrip", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			out, err := legacyWire(legacy)
			if err != nil || out == nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("normalizeLegacyInMemory", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			out, err := normalizeLegacyInMemory(legacy)
			if err != nil || out == nil {
				b.Fatal(err)
			}
		}
	})
}

func TestViewCacheSingleflightCoalescingAndCancellationIsolation(t *testing.T) {
	if DefaultViewCacheTTL != 300*time.Second {
		t.Fatalf("DefaultViewCacheTTL = %v, want 300s", DefaultViewCacheTTL)
	}
	const (
		bvid = "BV1sf0000001"
		now  = int64(1790000000)
		exp  = now + 3600
	)

	var (
		viewCalls   atomic.Int32
		playCalls   atomic.Int32
		startedOnce sync.Once
		started     = make(chan struct{})
		release     = make(chan struct{})
	)
	exec := viewCacheExecFunc(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		if strings.Contains(req.URL, "/x/web-interface/view?") {
			viewCalls.Add(1)
			startedOnce.Do(func() { close(started) })
			select {
			case <-release:
				return fetch.Response{StatusCode: 200, Body: makeMultiPartViewResponse(bvid, 6)}, nil
			case <-ctx.Done():
				return fetch.Response{}, ctx.Err()
			}
		}
		if strings.Contains(req.URL, "/x/player/playurl?") {
			playCalls.Add(1)
			for cid := int64(1001); cid <= 1006; cid++ {
				if strings.Contains(req.URL, fmt.Sprintf("cid=%d", cid)) {
					return fetch.Response{StatusCode: 200, Body: makePlayResponseForCID(cid, exp)}, nil
				}
			}
		}
		return fetch.Response{StatusCode: 404}, nil
	})

	p := New(exec).WithViewCache(DefaultViewCacheTTL, DefaultViewCacheMaxEntries)

	// Launch 1 leader (which cancels mid-flight) + 5 concurrent multi-P waiters.
	leaderCtx, cancelLeader := context.WithCancel(context.Background())
	leaderErrCh := make(chan error, 1)
	go func() {
		_, err := p.Parse(leaderCtx, fmt.Sprintf("https://www.bilibili.com/video/%s/?p=1", bvid), now)
		leaderErrCh <- err
	}()
	<-started

	var wg sync.WaitGroup
	errs := make(chan error, 5)
	for part := 2; part <= 6; part++ {
		wg.Add(1)
		go func(pt int) {
			defer wg.Done()
			env, err := p.Parse(context.Background(), fmt.Sprintf("https://www.bilibili.com/video/%s/?p=%d", bvid, pt), now)
			if err != nil {
				errs <- fmt.Errorf("p=%d err: %w", pt, err)
				return
			}
			if unified.Str(env["code"]) != "OK" {
				errs <- fmt.Errorf("p=%d non-OK: %+v", pt, env)
				return
			}
			wantDefault := fmt.Sprintf("%s-p%d", bvid, pt)
			if got := unified.Str(unified.Map(env["data"])["default_item_id"]); got != wantDefault {
				errs <- fmt.Errorf("p=%d default_item_id=%q, want %q", pt, got, wantDefault)
			}
		}(part)
	}
	// Give joiners time to attach to the singleflight group before canceling leader.
	time.Sleep(25 * time.Millisecond)
	cancelLeader()
	if err := <-leaderErrCh; err == nil {
		t.Fatal("expected canceled leader to receive context error")
	}

	close(release)
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	if viewCalls.Load() != 1 {
		t.Fatalf("expected 6 concurrent multi-P calls to coalesce into 1 /view call, got %d", viewCalls.Load())
	}
	if playCalls.Load() != 5 {
		t.Fatalf("expected 5 /playurl calls for 5 non-canceled parts, got %d", playCalls.Load())
	}

	// Verify abandoning ALL waiters cancels the underlying detached flight cleanly.
	var (
		cancelObserved = make(chan struct{}, 1)
		cancelStarted  = make(chan struct{})
	)
	pCancel := New(viewCacheExecFunc(func(ctx context.Context, req fetch.Request) (fetch.Response, error) {
		if strings.Contains(req.URL, "/x/web-interface/view?") {
			close(cancelStarted)
			<-ctx.Done()
			cancelObserved <- struct{}{}
			return fetch.Response{}, ctx.Err()
		}
		return fetch.Response{StatusCode: 404}, nil
	})).WithViewCache(DefaultViewCacheTTL, DefaultViewCacheMaxEntries)

	onlyCtx, cancelOnly := context.WithCancel(context.Background())
	doneOnly := make(chan error, 1)
	go func() {
		_, err := pCancel.Parse(onlyCtx, "https://www.bilibili.com/video/BV1cancl0001/", now)
		doneOnly <- err
	}()
	<-cancelStarted
	cancelOnly()
	if err := <-doneOnly; err == nil {
		t.Fatal("expected canceled sole waiter to fail")
	}
	select {
	case <-cancelObserved:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("abandoning all singleflight waiters did not cancel detached /view fetch")
	}
}
