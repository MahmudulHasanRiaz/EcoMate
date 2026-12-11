// Package ratelimit is the Redis Lua token bucket for webhook
// intake, at parity with Node's `store_webhook` policy
// (apps/backend/src/common/rate-limit/{rate-limit-policy.store,
// adaptive-rate-limiter.guard,rate-limit-counter.service}.ts).
//
// Node-parity mapping (Round 2 Step 2):
//
//   - Policy numbers: capacity (burst) 200 tokens, refill 600/min,
//     identical for every trust tier (unknown/session/browser_trust/
//     authenticated all 600/min in Node), env-overridable via the
//     same names Node reads: STORE_WEBHOOK_RATE_BURST and
//     STORE_WEBHOOK_RATE_LIMIT_PER_MIN (config package).
//   - Bucket math: starts full, continuous refill (elapsed x rate)
//     capped at capacity, one token per consume, hash {tokens, ts}
//     in Redis, key TTL = refill-from-empty + 60s. The Lua script
//     below is Node's TOKEN_BUCKET_LUA verbatim in behaviour, so a
//     bucket written by Node and one written by Go are the same
//     bucket during canary.
//   - Key shape: Node buildKey = rl:{tenant}:{policy}:{tier}:bucket:
//     {identity}, tenant from RATE_LIMIT_TENANT (default "default").
//     Inbox webhook routes carry no :storeKey param / storeId query,
//     so Node's tracking identity falls back to "ip:{ip}" — same
//     here. Tier segment is fixed "unknown": webhook callers present
//     no user/session/browser-trust identity, and Node's tier limits
//     for this policy are identical anyway, so the outcome is the
//     same even if a stray session cookie would have moved Node's
//     key to another tier segment.
//   - signedBypass: Node bypasses on signature-header *presence*
//     (claim only, verified downstream). Go is stricter: the bucket
//     is consulted only AFTER signature verification fails (see
//     httpapi), so verified traffic never consumes a token and can
//     never be 429'd, and fake-signature floods are bucketed instead
//     of bypassing. Boss-approved fix for the §1.1 gap.
//   - Whitelist x5 modifier and risk-score feeding are Node guard
//     concerns with no inbox-webhook equivalent; not replicated.
//   - Redis unavailable: Node's counter falls back to an in-memory
//     bucket with identical math (never unlimited, never fail-open).
//     Go mirrors that: RedisLimiter degrades to MemoryLimiter and
//     logs. Verified webhooks bypass the bucket entirely, so a Redis
//     outage cannot lose provider messages; unverified traffic stays
//     limited per replica until Redis returns.
package ratelimit

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Policy is one token-bucket policy (store_webhook for inbox,
// courier_webhook for courier intake).
type Policy struct {
	// Capacity is the burst allowance (tokens when full).
	Capacity int
	// RefillPerMinute is the sustained rate.
	RefillPerMinute int
	// Tenant is the key namespace (Node RATE_LIMIT_TENANT).
	Tenant string
	// Name is the Node policy name segment (default store_webhook).
	Name string
	// Tier is the trust-tier key segment (default unknown:
	// webhook callers present no session identity).
	Tier string
}

// DefaultPolicy mirrors Node's store_webhook defaults.
func DefaultPolicy() Policy {
	return Policy{Capacity: 200, RefillPerMinute: 600, Tenant: "default"}
}

// CourierPolicy mirrors Node's courier_webhook numbers (burst 20,
// refill 60/min per IP). Go consults it only for unverified
// courier traffic (auth failure / unknown host), never for
// verified deliveries — see COURIER.md.
func CourierPolicy() Policy {
	return Policy{Capacity: 20, RefillPerMinute: 60, Tenant: "default", Name: CourierName, Tier: Tier}
}

// Name is the default Node policy name, used in keys and headers.
const Name = "store_webhook"

// CourierName is the Node courier_webhook policy name.
const CourierName = "courier_webhook"

// Tier is the trust-tier key segment for webhook traffic.
const Tier = "unknown"

// PolicyName returns the policy name segment (store_webhook when
// unset, so inbox keys stay byte-identical).
func (p Policy) PolicyName() string {
	if p.Name == "" {
		return Name
	}
	return p.Name
}

// PolicyTier returns the tier segment (unknown when unset).
func (p Policy) PolicyTier() string {
	if p.Tier == "" {
		return Tier
	}
	return p.Tier
}

// Key builds the bucket key exactly like Node:
// rl:{tenant}:{policy}:{tier}:bucket:ip:{ip}
func (p Policy) Key(ip string) string {
	tenant := p.Tenant
	if tenant == "" {
		tenant = "default"
	}
	return fmt.Sprintf("rl:%s:%s:%s:bucket:ip:%s", tenant, p.PolicyName(), p.PolicyTier(), ip)
}

func (p Policy) refillPerMs() float64 {
	return float64(p.RefillPerMinute) / 60000
}

// ttlMs is Node's key TTL: refill-from-empty + 60s margin.
func (p Policy) ttlMs() int64 {
	return int64(math.Ceil(float64(p.Capacity)/p.refillPerMs())) + 60000
}

// Decision is one consume outcome, mirroring Node's
// {allowed, remaining, resetMs}.
type Decision struct {
	Allowed   bool
	Remaining int   // whole tokens left after this consume
	ResetMs   int64 // ms until next token; 0 when allowed
}

// Limiter consumes one token for a client IP.
type Limiter interface {
	Consume(ctx context.Context, ip string) (Decision, error)
	Policy() Policy
}

// tokenBucketLua is Node's TOKEN_BUCKET_LUA (rate-limit-counter.
// service.ts) unchanged: HMGET tokens/ts, continuous refill capped
// at capacity, consume 1 if available, HSET + PEXPIRE, return
// {allowed, tokens, resetMs}. ARGV: capacity, refillPerMs, nowMs,
// ttlMs.
const tokenBucketLua = `
local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
local now = tonumber(ARGV[3])
local capacity = tonumber(ARGV[1])
local refillPerMs = tonumber(ARGV[2])
if tokens == nil then tokens = capacity; ts = now end
local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + elapsed * refillPerMs)
local allowed = 0
if tokens >= 1 then tokens = tokens - 1; allowed = 1 end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[4]))
local resetMs = 0
if allowed == 0 then resetMs = math.ceil((1 - tokens) / refillPerMs) end
return {allowed, tokens, resetMs}
`

// RedisLimiter is the shared, cross-replica bucket. On any Redis
// error it degrades to the in-memory bucket (Node parity) and logs —
// it never returns unlimited and never errors the caller for a Redis
// outage, so unverified traffic stays bounded and verified traffic
// (which never reaches the limiter) is unaffected.
type RedisLimiter struct {
	client   redis.Cmdable
	policy   Policy
	fallback *MemoryLimiter
	log      *slog.Logger
	now      func() time.Time
	// timeout bounds one Redis consume so a hung Redis cannot hang
	// the webhook handler; expiry degrades to the memory bucket.
	timeout time.Duration
}

// NewRedisLimiter wraps an already-configured go-redis client.
func NewRedisLimiter(client redis.Cmdable, policy Policy, log *slog.Logger) *RedisLimiter {
	if log == nil {
		log = slog.Default()
	}
	return &RedisLimiter{
		client: client, policy: policy,
		fallback: NewMemoryLimiter(policy),
		log:      log, now: time.Now, timeout: time.Second,
	}
}

// Policy returns the limiter policy.
func (l *RedisLimiter) Policy() Policy { return l.policy }

// Consume takes one token from the Redis bucket, degrading to the
// in-memory bucket on Redis failure.
func (l *RedisLimiter) Consume(ctx context.Context, ip string) (Decision, error) {
	ctx, cancel := context.WithTimeout(ctx, l.timeout)
	defer cancel()
	res, err := l.client.Eval(ctx, tokenBucketLua, []string{l.policy.Key(ip)},
		l.policy.Capacity, l.policy.refillPerMs(),
		l.now().UnixMilli(), l.policy.ttlMs()).Result()
	if err != nil {
		l.log.Warn("rate-limit Redis unavailable; degrading to in-memory bucket (unverified traffic stays limited per replica)",
			"error", err)
		return l.fallback.Consume(ctx, ip)
	}
	vals, ok := res.([]any)
	if !ok || len(vals) != 3 {
		l.log.Warn("rate-limit Redis returned unexpected shape; degrading to in-memory bucket")
		return l.fallback.Consume(ctx, ip)
	}
	allowed, _ := vals[0].(int64)
	tokens := toFloat(vals[1])
	resetMs, _ := vals[2].(int64)
	return Decision{
		Allowed:   allowed == 1,
		Remaining: max(0, int(math.Floor(tokens))),
		ResetMs:   resetMs,
	}, nil
}

func toFloat(v any) float64 {
	switch n := v.(type) {
	case int64:
		return float64(n)
	case float64:
		return n
	case string:
		var f float64
		_, _ = fmt.Sscan(n, &f)
		return f
	}
	return 0
}

// MemoryLimiter is the per-process bucket with math identical to
// the Lua script (Node's memoryConsumeTokenBucket). It is the
// Redis-outage fallback and the no-Redis-configured mode (dev /
// single replica); main logs loudly when it is the primary.
type MemoryLimiter struct {
	policy  Policy
	now     func() time.Time
	mu      sync.Mutex
	buckets map[string]*bucketEntry
}

type bucketEntry struct {
	tokens float64
	ts     time.Time
}

// NewMemoryLimiter builds an in-memory bucket limiter.
func NewMemoryLimiter(policy Policy) *MemoryLimiter {
	return &MemoryLimiter{
		policy: policy, now: time.Now,
		buckets: map[string]*bucketEntry{},
	}
}

// Policy returns the limiter policy.
func (l *MemoryLimiter) Policy() Policy { return l.policy }

// Consume takes one token, refilling continuously like the Lua.
func (l *MemoryLimiter) Consume(_ context.Context, ip string) (Decision, error) {
	now := l.now()
	key := l.policy.Key(ip)
	l.mu.Lock()
	defer l.mu.Unlock()
	// Opportunistic sweep: buckets idle past their Redis TTL would
	// have expired there; drop them here so the map stays bounded
	// under IP churn (Node cleans on a 60s timer, 10min idle).
	if len(l.buckets) > 4096 {
		ttl := time.Duration(l.policy.ttlMs()) * time.Millisecond
		for k, e := range l.buckets {
			if now.Sub(e.ts) > ttl {
				delete(l.buckets, k)
			}
		}
	}
	e, ok := l.buckets[key]
	if !ok {
		e = &bucketEntry{tokens: float64(l.policy.Capacity), ts: now}
		l.buckets[key] = e
	}
	elapsed := now.Sub(e.ts)
	if elapsed < 0 {
		elapsed = 0
	}
	e.tokens = math.Min(float64(l.policy.Capacity),
		e.tokens+float64(elapsed.Milliseconds())*l.policy.refillPerMs())
	e.ts = now
	if e.tokens >= 1 {
		e.tokens--
		return Decision{Allowed: true, Remaining: max(0, int(math.Floor(e.tokens)))}, nil
	}
	resetMs := int64(math.Ceil((1 - e.tokens) / l.policy.refillPerMs()))
	return Decision{Allowed: false, Remaining: 0, ResetMs: resetMs}, nil
}

var (
	_ Limiter = (*RedisLimiter)(nil)
	_ Limiter = (*MemoryLimiter)(nil)
)
