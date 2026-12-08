package presence

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func redisPair(t *testing.T) (*RedisViewerLocks, *RedisPresence, *miniredis.Miniredis, *redis.Client) {
	t.Helper()
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr(), MaxRetries: -1})
	t.Cleanup(func() { _ = client.Close() })
	return NewRedisViewerLocks(client), NewRedisPresence(client), mr, client
}

// Node semantics: same-user rejoin OK (since preserved), other-user
// refused with the viewer, force returns the evicted viewer,
// release-if-owner only.
func TestRedisViewerLockSemantics(t *testing.T) {
	locks, _, _, _ := redisPair(t)
	ctx := context.Background()

	ok, viewer, err := locks.TryAcquire(ctx, "t1", "c1", "u1", "Alice")
	if err != nil || !ok || viewer != nil {
		t.Fatalf("first acquire = %v %v %v", ok, viewer, err)
	}
	first, err := locks.ViewerFor(ctx, "t1", "c1")
	if err != nil || first == nil || first.UserID != "u1" || first.Name != "Alice" {
		t.Fatalf("viewer = %+v %v", first, err)
	}
	// Same user rejoins: OK, since preserved.
	ok, _, err = locks.TryAcquire(ctx, "t1", "c1", "u1", "Alice A")
	if err != nil || !ok {
		t.Fatalf("same-user rejoin = %v %v", ok, err)
	}
	again, _ := locks.ViewerFor(ctx, "t1", "c1")
	if again.Since != first.Since {
		t.Errorf("since changed on rejoin: %q -> %q", first.Since, again.Since)
	}
	// Other user refused with viewer name.
	ok, viewer, err = locks.TryAcquire(ctx, "t1", "c1", "u2", "Bob")
	if err != nil || ok || viewer == nil || viewer.UserID != "u1" || viewer.Name != "Alice A" {
		t.Fatalf("other-user acquire = %v %+v %v", ok, viewer, err)
	}
	// Heartbeat by non-owner fails; by owner extends.
	if locks.Heartbeat(ctx, "t1", "c1", "u2") {
		t.Error("non-owner heartbeat succeeded")
	}
	if !locks.Heartbeat(ctx, "t1", "c1", "u1") {
		t.Error("owner heartbeat failed")
	}
	// Release by non-owner fails; lock survives.
	if locks.Release(ctx, "t1", "c1", "u2") {
		t.Error("non-owner release succeeded")
	}
	// Force-acquire returns evicted.
	evicted, err := locks.ForceAcquire(ctx, "t1", "c1", "u2", "Bob")
	if err != nil || evicted == nil || evicted.UserID != "u1" {
		t.Fatalf("force = %+v %v", evicted, err)
	}
	if v, _ := locks.ViewerFor(ctx, "t1", "c1"); v == nil || v.UserID != "u2" {
		t.Fatalf("viewer after force = %+v", v)
	}
	// Owner release frees; next acquire succeeds.
	if !locks.Release(ctx, "t1", "c1", "u2") {
		t.Error("owner release failed")
	}
	if v, _ := locks.ViewerFor(ctx, "t1", "c1"); v != nil {
		t.Errorf("viewer after release = %+v, want nil", v)
	}
}

// The race the plan calls out: lock expires, another viewer takes
// it, then the OLD owner's heartbeat arrives — it must not
// resurrect/steal the lock back.
func TestHeartbeatAfterExpiryCannotResurrectStolenLock(t *testing.T) {
	locks, _, mr, _ := redisPair(t)
	ctx := context.Background()

	if ok, _, err := locks.TryAcquire(ctx, "t1", "c1", "u1", "Alice"); err != nil || !ok {
		t.Fatalf("acquire u1 = %v %v", ok, err)
	}
	mr.FastForward(ViewerLockTTL + time.Second) // u1's lock expires
	if ok, _, err := locks.TryAcquire(ctx, "t1", "c1", "u2", "Bob"); err != nil || !ok {
		t.Fatalf("acquire u2 after expiry = %v %v", ok, err)
	}
	if locks.Heartbeat(ctx, "t1", "c1", "u1") {
		t.Fatal("stale heartbeat resurrected the stolen lock")
	}
	if v, _ := locks.ViewerFor(ctx, "t1", "c1"); v == nil || v.UserID != "u2" {
		t.Fatalf("viewer = %+v, want u2 still holding", v)
	}
	// And a heartbeat with no lock at all never creates one.
	if locks.Heartbeat(ctx, "t1", "c-none", "u1") {
		t.Error("heartbeat created a lock from nothing")
	}
	if v, _ := locks.ViewerFor(ctx, "t1", "c-none"); v != nil {
		t.Errorf("phantom lock = %+v", v)
	}
}

// Two replicas (two lock instances, one Redis) racing: exactly one
// viewer wins.
func TestTwoReplicaLockRaceOneViewer(t *testing.T) {
	_, _, mr, _ := redisPair(t)
	ctx := context.Background()
	mk := func() *RedisViewerLocks {
		client := redis.NewClient(&redis.Options{Addr: mr.Addr(), MaxRetries: -1})
		t.Cleanup(func() { _ = client.Close() })
		return NewRedisViewerLocks(client)
	}
	replicas := []*RedisViewerLocks{mk(), mk()}
	const racers = 16
	var wg sync.WaitGroup
	wins := make(chan string, racers)
	for i := 0; i < racers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			user := "u" + string(rune('a'+i))
			ok, _, err := replicas[i%2].TryAcquire(ctx, "t1", "c1", user, user)
			if err == nil && ok {
				wins <- user
			}
		}(i)
	}
	wg.Wait()
	close(wins)
	count := 0
	for range wins {
		count++
	}
	if count != 1 {
		t.Fatalf("winners = %d, want exactly 1", count)
	}
}

// Presence counts come from the Redis hash and reconcile expired
// entries (crashed replica) instead of counting them forever.
func TestRedisPresenceCountsAndReconciliation(t *testing.T) {
	_, pres, mr, client := redisPair(t)
	ctx := context.Background()
	_ = pres.Join(ctx, "t1", "c1", "sock-a1", "admin")
	_ = pres.Join(ctx, "t1", "c1", "sock-a2", "admin")
	_ = pres.Join(ctx, "t1", "c1", "sock-v1", "visitor")
	counts, err := pres.Counts(ctx, "t1", "c1")
	if err != nil || counts.Admins != 2 || counts.Visitors != 1 {
		t.Fatalf("counts = %+v %v", counts, err)
	}
	_ = pres.Leave(ctx, "t1", "c1", "sock-a2")
	counts, _ = pres.Counts(ctx, "t1", "c1")
	if counts.Admins != 1 {
		t.Fatalf("counts after leave = %+v", counts)
	}
	// A stale entry (expiry in the past) is pruned, not counted.
	_ = client.HSet(ctx, presenceKey("t1", "c1"), "sock-dead", "admin|1").Err()
	counts, _ = pres.Counts(ctx, "t1", "c1")
	if counts.Admins != 1 {
		t.Fatalf("counts with stale entry = %+v, want admins 1", counts)
	}
	if n, _ := client.HExists(ctx, presenceKey("t1", "c1"), "sock-dead").Result(); n {
		t.Error("stale presence field was not reconciled away")
	}
	// The whole hash ages out after entry TTL + grace (embedded
	// per-entry expiry uses wall clock, reconciled above via the
	// stale field; miniredis FastForward only moves Redis time).
	mr.FastForward(PresenceEntryTTL + 31*time.Second)
	counts, _ = pres.Counts(ctx, "t1", "c1")
	if counts.Admins != 0 || counts.Visitors != 0 {
		t.Fatalf("counts after TTL = %+v, want zero", counts)
	}
}

// Memory implementations carry identical semantics (single-replica).
func TestMemoryViewerLockAndPresence(t *testing.T) {
	ctx := context.Background()
	locks := NewMemoryViewerLocks()
	ok, _, _ := locks.TryAcquire(ctx, "t1", "c1", "u1", "Alice")
	if !ok {
		t.Fatal("memory acquire failed")
	}
	ok, viewer, _ := locks.TryAcquire(ctx, "t1", "c1", "u2", "Bob")
	if ok || viewer == nil || viewer.Name != "Alice" {
		t.Fatalf("memory refuse = %v %+v", ok, viewer)
	}
	if locks.Heartbeat(ctx, "t1", "c1", "u2") {
		t.Error("memory non-owner heartbeat succeeded")
	}
	pres := NewMemoryPresence()
	_ = pres.Join(ctx, "t1", "c1", "s1", "visitor")
	counts, _ := pres.Counts(ctx, "t1", "c1")
	if counts.Visitors != 1 {
		t.Fatalf("memory counts = %+v", counts)
	}
}
