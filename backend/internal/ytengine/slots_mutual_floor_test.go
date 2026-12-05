package ytengine

import (
	"context"
	"sync"
	"testing"
	"time"
)

func TestDynamicSlotPoolMutualFloorOwnerFloodNeverStarvesAnonymous(t *testing.T) {
	pool := NewDynamicSlotPool(4)
	stats := newSlotStats()

	// Owner grabs all 4 slots while anonymous is idle (100% work-conserving).
	ownerRels := make([]func(), 4)
	for i := 0; i < 4; i++ {
		rel, err := pool.acquire(context.Background(), stats, chOwnerIdx)
		if err != nil {
			t.Fatalf("initial owner acquire %d failed: %v", i, err)
		}
		ownerRels[i] = rel
	}
	if anon, owner := pool.ActiveByChannel(); anon != 0 || owner != 4 {
		t.Fatalf("expected work-conserving solo owner (0,4), got (%d,%d)", anon, owner)
	}

	// Queue 4 more Owner waiters first, THEN 2 Anonymous waiters behind them.
	woken := make(chan string, 6)
	ownerQueuedRels := make(chan func(), 4)
	anonQueuedRels := make(chan func(), 2)
	for i := 0; i < 4; i++ {
		go func() {
			rel, err := pool.acquire(context.Background(), stats, chOwnerIdx)
			if err != nil {
				t.Errorf("queued owner acquire failed: %v", err)
				return
			}
			woken <- "owner"
			ownerQueuedRels <- rel
		}()
	}
	waitForWaiting(t, pool, 4)

	for i := 0; i < 2; i++ {
		go func() {
			rel, err := pool.acquire(context.Background(), stats, chAnonIdx)
			if err != nil {
				t.Errorf("queued anon acquire failed: %v", err)
				return
			}
			woken <- "anon"
			anonQueuedRels <- rel
		}()
	}
	waitForWaiting(t, pool, 6)

	// Releasing the FIRST owner slot MUST wake an anonymous waiter ahead of all 4
	// earlier-queued owner waiters so anonymous attains its guaranteed 1-slot floor.
	ownerRels[0]()
	select {
	case who := <-woken:
		if who != "anon" {
			t.Fatalf("expected anonymous floor protection on first release, woke %q instead", who)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for first waiter")
	}
	anonRel1 := <-anonQueuedRels
	if anon, owner := pool.ActiveByChannel(); anon != 1 || owner != 3 {
		t.Fatalf("expected activeByCh=(1,3), got (%d,%d)", anon, owner)
	}

	// Releasing the anonymous slot while another anonymous waiter is waiting MUST
	// wake the second anonymous waiter so anonymous never drops below floor=1.
	anonRel1()
	select {
	case who := <-woken:
		if who != "anon" {
			t.Fatalf("expected anonymous floor renewal on anon release, woke %q instead", who)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for second anon waiter")
	}
	anonRel2 := <-anonQueuedRels

	// Releasing another owner slot now that anon>=1 and owner>=1 wakes owner FIFO.
	ownerRels[1]()
	select {
	case who := <-woken:
		if who != "owner" {
			t.Fatalf("expected owner FIFO wakeup when both channels >= floor, woke %q", who)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for owner wakeup")
	}

	// Drain remaining leases cleanly.
	ownerRels[2]()
	ownerRels[3]()
	anonRel2()
	for i := 0; i < 4; i++ {
		rel := <-ownerQueuedRels
		rel()
	}
	if pool.Active() != 0 || pool.Waiting() != 0 {
		t.Fatalf("pool leak after drain: active=%d waiting=%d", pool.Active(), pool.Waiting())
	}
	if anon, owner := pool.ActiveByChannel(); anon != 0 || owner != 0 {
		t.Fatalf("activeByCh leak after drain: (%d,%d)", anon, owner)
	}
}

func TestDynamicSlotPoolMutualFloorAnonymousFloodNeverStarvesOwner(t *testing.T) {
	pool := NewDynamicSlotPool(4)
	stats := newSlotStats()

	// Anonymous saturates all 4 slots while owner is idle (100% work-conserving).
	anonRels := make([]func(), 4)
	for i := 0; i < 4; i++ {
		rel, err := pool.acquire(context.Background(), stats, chAnonIdx)
		if err != nil {
			t.Fatalf("initial anon acquire %d failed: %v", i, err)
		}
		anonRels[i] = rel
	}
	if anon, owner := pool.ActiveByChannel(); anon != 4 || owner != 0 {
		t.Fatalf("expected work-conserving solo anon (4,0), got (%d,%d)", anon, owner)
	}

	// Queue 4 anonymous waiters first, THEN 1 owner waiter behind them.
	woken := make(chan string, 5)
	anonQueuedRels := make(chan func(), 4)
	ownerQueuedRels := make(chan func(), 1)
	for i := 0; i < 4; i++ {
		go func() {
			rel, err := pool.acquire(context.Background(), stats, chAnonIdx)
			if err != nil {
				t.Errorf("queued anon acquire failed: %v", err)
				return
			}
			woken <- "anon"
			anonQueuedRels <- rel
		}()
	}
	waitForWaiting(t, pool, 4)

	go func() {
		rel, err := pool.Acquire(WithChannel(context.Background(), ChannelOwner))
		if err != nil {
			t.Errorf("queued owner Acquire failed: %v", err)
			return
		}
		woken <- "owner"
		ownerQueuedRels <- rel
	}()
	waitForWaiting(t, pool, 5)

	// Releasing 1 anonymous slot MUST wake the owner waiter ahead of the 4 anon waiters.
	anonRels[0]()
	select {
	case who := <-woken:
		if who != "owner" {
			t.Fatalf("expected owner floor protection on first release, woke %q instead", who)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for owner wakeup")
	}
	ownerRel := <-ownerQueuedRels
	if anon, owner := pool.ActiveByChannel(); anon != 3 || owner != 1 {
		t.Fatalf("expected activeByCh=(3,1), got (%d,%d)", anon, owner)
	}

	// Drain all remaining leases cleanly.
	ownerRel()
	anonRels[1]()
	anonRels[2]()
	anonRels[3]()
	for i := 0; i < 4; i++ {
		rel := <-anonQueuedRels
		rel()
	}
	if pool.Active() != 0 || pool.Waiting() != 0 {
		t.Fatalf("pool leak after drain: active=%d waiting=%d", pool.Active(), pool.Waiting())
	}
}

func TestDynamicSlotPoolMutualFloorRollbackAndEnvParsing(t *testing.T) {
	if enabled, err := ParseMutualFloorEnv(func(string) string { return "" }); err != nil || !enabled {
		t.Fatalf("default env: enabled=%v err=%v", enabled, err)
	}
	if enabled, err := ParseMutualFloorEnv(func(string) string { return "off" }); err != nil || enabled {
		t.Fatalf("off env: enabled=%v err=%v", enabled, err)
	}
	if _, err := ParseMutualFloorEnv(func(string) string { return "invalid" }); err == nil {
		t.Fatal("expected invalid DOKITOOL_SLOW_MUTUAL_FLOOR to fail")
	}

	// With mutual floor disabled, strict global FIFO order applies (earlier owner wakes before later anon).
	pool := NewDynamicSlotPool(2)
	pool.SetMutualFloorEnabled(false)
	if pool.MutualFloorEnabled() {
		t.Fatal("expected MutualFloorEnabled=false")
	}
	stats := newSlotStats()
	r1, _ := pool.acquire(context.Background(), stats, chOwnerIdx)
	r2, _ := pool.acquire(context.Background(), stats, chOwnerIdx)

	woken := make(chan string, 2)
	rels := make(chan func(), 2)
	go func() {
		rel, _ := pool.acquire(context.Background(), stats, chOwnerIdx)
		woken <- "owner"
		rels <- rel
	}()
	waitForWaiting(t, pool, 1)
	go func() {
		rel, _ := pool.acquire(context.Background(), stats, chAnonIdx)
		woken <- "anon"
		rels <- rel
	}()
	waitForWaiting(t, pool, 2)

	r1()
	if who := <-woken; who != "owner" {
		t.Fatalf("rollback pure FIFO mode woke %q, want owner", who)
	}
	r2()
	if who := <-woken; who != "anon" {
		t.Fatalf("second FIFO wakeup got %q, want anon", who)
	}
	(<-rels)()
	(<-rels)()
	if pool.Active() != 0 || pool.Waiting() != 0 {
		t.Fatalf("leak after rollback test: active=%d waiting=%d", pool.Active(), pool.Waiting())
	}
}

func TestDynamicSlotPoolMutualFloorConcurrentRaceAndResizeConservation(t *testing.T) {
	pool := NewDynamicSlotPool(4)
	var wg sync.WaitGroup
	for g := 0; g < 24; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			ch := ChannelAnonymous
			if id%2 == 1 {
				ch = ChannelOwner
			}
			for i := 0; i < 30; i++ {
				ctx, cancel := context.WithTimeout(WithChannel(context.Background(), ch), 5*time.Millisecond)
				rel, err := pool.Acquire(ctx)
				if err == nil && rel != nil {
					time.Sleep(time.Millisecond)
					rel()
				}
				cancel()
			}
		}(g)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 30; i++ {
			_ = pool.SetLimit(1 + (i % 4))
			time.Sleep(time.Millisecond)
		}
	}()
	wg.Wait()
	if pool.Active() != 0 || pool.Waiting() != 0 {
		t.Fatalf("conservation violated: active=%d waiting=%d", pool.Active(), pool.Waiting())
	}
	if anon, owner := pool.ActiveByChannel(); anon != 0 || owner != 0 {
		t.Fatalf("activeByCh conservation violated: (%d,%d)", anon, owner)
	}
}

func waitForWaiting(t *testing.T, pool *DynamicSlotPool, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for pool.Waiting() < want && time.Now().Before(deadline) {
		time.Sleep(2 * time.Millisecond)
	}
	if pool.Waiting() != want {
		t.Fatalf("timed out waiting for %d waiters (got %d)", want, pool.Waiting())
	}
}
