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
