package ratelimit

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// miniredis stands in for real Redis: it executes the same Lua
// script, so bucket math/key shape proven here is the script's,
// not a mock's. (Real-Redis proof belongs to staging canary.)

func redisLimiter(t *testing.T, policy Policy) (*RedisLimiter, *miniredis.Miniredis) {
	t.Helper()
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr(), MaxRetries: -1})
	t.Cleanup(func() { _ = client.Close() })
	return NewRedisLimiter(client, policy, nil), mr
}

// Node parity: store_webhook defaults are capacity 200, refill
// 600/min for every tier; key is rl:{tenant}:store_webhook:
// {tier}:bucket:ip:{ip} (inbox routes have no store key).
func TestDefaultPolicyMatchesNodeStoreWebhook(t *testing.T) {
	p := DefaultPolicy()
	if p.Capacity != 200 || p.RefillPerMinute != 600 {
		t.Fatalf("policy = %+v, want capacity 200 refill 600/min (Node store_webhook)", p)
	}
	if got, want := p.Key("203.0.113.9"), "rl:default:store_webhook:unknown:bucket:ip:203.0.113.9"; got != want {
		t.Errorf("key = %q, want %q", got, want)
	}
}

// Burst: a full bucket admits exactly `capacity` instantly; the
// next consume is denied with resetMs = time to next token
// (600/min = 1 token per 100ms).
func TestRedisBucketBurstParity(t *testing.T) {
	limiter, mr := redisLimiter(t, DefaultPolicy())
	// Freeze the clock: at 600/min refill, real elapsed time during
	// 200 consumes legitimately refills tokens.
	frozen := time.Unix(1_700_000_000, 0)
	limiter.now = func() time.Time { return frozen }
	ctx := context.Background()
	for i := 0; i < 200; i++ {
		d, err := limiter.Consume(ctx, "203.0.113.9")
		if err != nil || !d.Allowed {
			t.Fatalf("consume %d = %+v, %v; want allowed", i+1, d, err)
		}
		if want := 199 - i; d.Remaining != want {
			t.Fatalf("consume %d remaining = %d, want %d", i+1, d.Remaining, want)
		}
	}
	d, err := limiter.Consume(ctx, "203.0.113.9")
	if err != nil || d.Allowed {
		t.Fatalf("201st consume = %+v, %v; want denied", d, err)
	}
	if d.ResetMs != 100 {
		t.Errorf("resetMs = %d, want exactly 100 (600/min = 1 token/100ms, frozen clock)", d.ResetMs)
	}
	// Bucket is a Node-shaped hash {tokens, ts} with a TTL.
	key := DefaultPolicy().Key("203.0.113.9")
	if !mr.Exists(key) {
		t.Fatalf("bucket key %q missing in redis", key)
	}
	if ttl := mr.TTL(key); ttl <= 0 {
		t.Errorf("bucket TTL = %v, want > 0 (idle buckets expire)", ttl)
	}
	// A different IP has its own full bucket.
	if d, _ := limiter.Consume(ctx, "198.51.100.7"); !d.Allowed || d.Remaining != 199 {
		t.Errorf("other IP = %+v, want allowed with 199 remaining", d)
	}
}

// Refill is continuous: half a token period is not enough, a full
// period admits exactly one more. Proven on both the Lua bucket
// and the in-memory fallback with an injected clock.
func TestBucketRefill(t *testing.T) {
	policy := Policy{Capacity: 2, RefillPerMinute: 60, Tenant: "default"} // 1 token/sec
	now := time.Unix(1_700_000_000, 0)
	clock := func() time.Time { return now }

	redisLim, _ := redisLimiter(t, policy)
	redisLim.now = clock
	memLim := NewMemoryLimiter(policy)
	memLim.now = clock

	for name, limiter := range map[string]Limiter{"redis": redisLim, "memory": memLim} {
		ctx := context.Background()
		for i := 0; i < 2; i++ {
			if d, _ := limiter.Consume(ctx, "203.0.113.9"); !d.Allowed {
				t.Fatalf("%s: burst consume %d denied", name, i+1)
			}
		}
		if d, _ := limiter.Consume(ctx, "203.0.113.9"); d.Allowed || d.ResetMs != 1000 {
			t.Fatalf("%s: drained bucket = %+v, want denied resetMs 1000", name, d)
		}
		now = now.Add(500 * time.Millisecond)
		if d, _ := limiter.Consume(ctx, "203.0.113.9"); d.Allowed || d.ResetMs != 500 {
			t.Fatalf("%s: half-refill = %+v, want denied resetMs 500", name, d)
		}
		now = now.Add(500 * time.Millisecond)
		if d, _ := limiter.Consume(ctx, "203.0.113.9"); !d.Allowed {
			t.Fatalf("%s: full refill period should admit one", name)
		}
		if d, _ := limiter.Consume(ctx, "203.0.113.9"); d.Allowed {
			t.Fatalf("%s: refill admitted more than one token", name)
		}
		now = time.Unix(1_700_000_000, 0) // reset for the other limiter
	}
}

// Lua atomicity: concurrent consumes admit exactly `capacity`.
func TestRedisBucketConcurrentExact(t *testing.T) {
	policy := Policy{Capacity: 50, RefillPerMinute: 600, Tenant: "default"}
	limiter, _ := redisLimiter(t, policy)
	// Frozen clock: refill during a slow (-race) run would
	// legitimately admit more than capacity.
	frozen := time.Unix(1_700_000_000, 0)
	limiter.now = func() time.Time { return frozen }
	var wg sync.WaitGroup
	allowed := make(chan bool, 100)
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			d, err := limiter.Consume(context.Background(), "203.0.113.9")
			allowed <- err == nil && d.Allowed
		}()
	}
	wg.Wait()
	close(allowed)
	n := 0
	for a := range allowed {
		if a {
			n++
		}
	}
	if n != 50 {
		t.Errorf("allowed %d of 100 concurrent, want exactly capacity 50", n)
	}
}

// Redis down: degrade to the in-memory bucket (Node parity) —
// still limited, never unlimited, never an error to the caller.
// Verified webhooks never reach the limiter, so this path cannot
// lose provider messages.
func TestRedisDownDegradesToMemoryBucket(t *testing.T) {
	mr := miniredis.RunT(t)
	addr := mr.Addr()
	mr.Close() // Redis is gone; dials are refused.
	client := redis.NewClient(&redis.Options{
		Addr: addr, MaxRetries: -1, DialTimeout: 200 * time.Millisecond,
	})
	defer func() { _ = client.Close() }()
	// Slow refill: dial retries against the dead Redis take real
	// time, and the fallback bucket refills during it (correct
	// math) — 6/min keeps that from masking the limit.
	policy := Policy{Capacity: 2, RefillPerMinute: 6, Tenant: "default"}
	limiter := NewRedisLimiter(client, policy, nil)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		d, err := limiter.Consume(ctx, "203.0.113.9")
		if err != nil || !d.Allowed {
			t.Fatalf("consume %d with redis down = %+v, %v; want allowed via fallback", i+1, d, err)
		}
	}
	d, err := limiter.Consume(ctx, "203.0.113.9")
	if err != nil || d.Allowed {
		t.Fatalf("3rd consume with redis down = %+v, %v; want denied (not unlimited)", d, err)
	}
}

// Courier policy: Node courier_webhook numbers and key shape;
// inbox store_webhook keys stay byte-identical with Name/Tier unset.
func TestCourierPolicyKeyShape(t *testing.T) {
	p := CourierPolicy()
	if p.Capacity != 20 || p.RefillPerMinute != 60 {
		t.Fatalf("courier policy = %+v, want burst 20 refill 60/min", p)
	}
	if got, want := p.Key("203.0.113.9"), "rl:default:courier_webhook:unknown:bucket:ip:203.0.113.9"; got != want {
		t.Errorf("courier key = %q, want %q", got, want)
	}
	if got, want := DefaultPolicy().Key("203.0.113.9"), "rl:default:store_webhook:unknown:bucket:ip:203.0.113.9"; got != want {
		t.Errorf("inbox key = %q, want %q (unchanged)", got, want)
	}
	custom := Policy{Capacity: 5, RefillPerMinute: 30, Tenant: "staging", Name: CourierName}
	if got, want := custom.Key("10.0.0.1"), "rl:staging:courier_webhook:unknown:bucket:ip:10.0.0.1"; got != want {
		t.Errorf("custom key = %q, want %q", got, want)
	}
}
