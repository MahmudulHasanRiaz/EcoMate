package sender

import (
	"context"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// Redis fairness uses Node's exact key + Lua (tenant-fairness.ts),
// so the cap is shared with the Node worker during canary.
func TestRedisFairnessNodeKeyParity(t *testing.T) {
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	f := NewRedisFairness(client, 2, nil)
	ctx := context.Background()

	for i := 0; i < 2; i++ {
		ok, err := f.TryAcquire(ctx, "tenant-1")
		if err != nil || !ok {
			t.Fatalf("acquire %d = %v %v", i, ok, err)
		}
	}
	if ok, _ := f.TryAcquire(ctx, "tenant-1"); ok {
		t.Error("third acquire over cap 2 succeeded")
	}
	if ok, _ := f.TryAcquire(ctx, "tenant-2"); !ok {
		t.Error("other tenant blocked by tenant-1 cap")
	}
	got, err := mr.Get("fairness:inbox-send:inflight:tenant-1")
	if err != nil || got != "2" {
		t.Errorf("redis counter = %q, want 2 at Node's key", got)
	}
	f.Release(ctx, "tenant-1")
	if ok, _ := f.TryAcquire(ctx, "tenant-1"); !ok {
		t.Error("acquire after release failed")
	}
	// Cap <= 0 disables (Node escape hatch).
	off := NewRedisFairness(client, 0, nil)
	for i := 0; i < 5; i++ {
		if ok, _ := off.TryAcquire(ctx, "tenant-1"); !ok {
			t.Error("disabled cap blocked acquire")
		}
	}
}

// Release must free only the store the slot came from: a Redis slot's
// release must not decrement the memory fallback counter (another
// job's slot), and a cancelled ctx must not leak the Redis slot.
func TestFairnessReleaseFreesOnlyAcquiredStore(t *testing.T) {
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	f := NewRedisFairness(client, 2, nil)
	ctx, cancel := context.WithCancel(context.Background())

	release, ok, err := f.Acquire(ctx, "tenant-1")
	if err != nil || !ok {
		t.Fatalf("acquire = %v %v", ok, err)
	}
	// Simulate a second job holding a memory-fallback slot.
	if _, ok, _ := f.memory.Acquire(ctx, "tenant-1"); !ok {
		t.Fatal("memory acquire failed")
	}
	cancel() // shutdown: release must still reach Redis
	release()
	if got, _ := mr.Get("fairness:inbox-send:inflight:tenant-1"); got != "" && got != "0" {
		t.Errorf("redis counter after cancelled-ctx release = %q, want cleared", got)
	}
	if n := f.memory.InFlight("tenant-1"); n != 1 {
		t.Errorf("memory in-flight = %d, want 1 (other job's slot untouched)", n)
	}
}
