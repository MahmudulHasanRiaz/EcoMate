package sender

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Fairness is the per-tenant in-flight cap, semantics-identical to
// Node's tenant-fairness.ts: a job over the cap is DEFERRED (never
// failed), the cap defaults to 2, <=0 disables it, Redis failure
// falls back to a per-process counter, and the Redis key/Lua are
// Node's exact shape (fairness:{queue}:inflight:{tenant}) so Node
// and Go share one cap during canary. Slot TTL 10m bounds a crashed
// holder, same as Node.
type Fairness interface {
	TryAcquire(ctx context.Context, tenantID string) (bool, error)
	Release(ctx context.Context, tenantID string)
}

const (
	fairnessQueueName = "inbox-send"
	fairnessSlotTTL   = 10 * time.Minute
	// Defer delay + jitter when over cap (Node FAIRNESS_DEFER_*).
	deferBase   = 1 * time.Second
	deferJitter = 500 * time.Millisecond
)

const fairnessAcquireLua = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current >= tonumber(ARGV[1]) then return 0 end
local next = redis.call('INCR', KEYS[1])
if next == 1 then redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2])) end
return 1
`

const fairnessReleaseLua = `
local next = redis.call('DECR', KEYS[1])
if next <= 0 then redis.call('DEL', KEYS[1]); return 0 end
return next
`

func fairnessKey(tenantID string) string {
	return fmt.Sprintf("fairness:%s:inflight:%s", fairnessQueueName, tenantID)
}

// RedisFairness shares Node's counter; memory fallback on Redis
// trouble (fail-open, like Node: fairness must never stop sends).
type RedisFairness struct {
	client redis.Cmdable
	cap    int
	log    *slog.Logger
	memory *MemoryFairness
}

func NewRedisFairness(client redis.Cmdable, cap int, log *slog.Logger) *RedisFairness {
	if log == nil {
		log = slog.Default()
	}
	return &RedisFairness{client: client, cap: cap, log: log, memory: NewMemoryFairness(cap)}
}

func (f *RedisFairness) TryAcquire(ctx context.Context, tenantID string) (bool, error) {
	if f.cap <= 0 {
		return true, nil
	}
	res, err := f.client.Eval(ctx, fairnessAcquireLua, []string{fairnessKey(tenantID)},
		f.cap, fairnessSlotTTL.Milliseconds()).Int()
	if err != nil {
		f.log.Warn("inbox send fairness redis fallback", "error", err)
		return f.memory.TryAcquire(ctx, tenantID)
	}
	return res == 1, nil
}

func (f *RedisFairness) Release(ctx context.Context, tenantID string) {
	if f.cap <= 0 {
		return
	}
	if err := f.client.Eval(ctx, fairnessReleaseLua, []string{fairnessKey(tenantID)}).Err(); err != nil {
		f.log.Warn("inbox send fairness release fallback", "error", err)
	}
	// Release from both stores, like Node: the slot may have been
	// taken from either, and both decrements clamp at zero.
	f.memory.Release(ctx, tenantID)
}

// MemoryFairness is the per-process counter (tests/dev, Redis-down
// fallback).
type MemoryFairness struct {
	cap int
	mu  sync.Mutex
	in  map[string]int
}

func NewMemoryFairness(cap int) *MemoryFairness {
	return &MemoryFairness{cap: cap, in: map[string]int{}}
}

func (f *MemoryFairness) TryAcquire(_ context.Context, tenantID string) (bool, error) {
	if f.cap <= 0 {
		return true, nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.in[tenantID] >= f.cap {
		return false, nil
	}
	f.in[tenantID]++
	return true, nil
}

func (f *MemoryFairness) Release(_ context.Context, tenantID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.in[tenantID] <= 1 {
		delete(f.in, tenantID)
	} else {
		f.in[tenantID]--
	}
}

// InFlight is a test/observability helper.
func (f *MemoryFairness) InFlight(tenantID string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.in[tenantID]
}
