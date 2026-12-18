// Package sendqueue is the Node→Go send handoff contract (Round 2
// Step 4). Design choice: a Redis list + delayed sorted set, NOT a
// Postgres poll and NOT BullMQ:
//
//   - The job carries {tenantId, messageId} exactly like today's
//     BullMQ inbox-send job, so the tenant context travels with the
//     work. A Postgres poll for QUEUED rows cannot work under FORCE
//     RLS: the ecomate_app role sees no rows without a tenant GUC,
//     and enumerating tenants would need a SECURITY DEFINER function
//     or a new non-RLS table (schema fork + migration). Redis needs
//     neither.
//   - The InboxMessage row stays the source of truth (status,
//     attempts, lastError, metadata.send claim/progress). The queue
//     is only a wake-up; losing a job never loses the message — the
//     row stays QUEUED and can be re-enqueued to either queue.
//   - Rollback/drain: Node enqueues to exactly ONE target (BullMQ
//     today; this queue for canary tenants). Flipping back stops new
//     Go jobs; Go drains its list; anything left QUEUED can be
//     re-enqueued to BullMQ under the same jobId
//     inbox-send-{messageId}. The atomic claim in metadata.send
//     makes a double-enqueue safe on the Go side (one claim wins).
//
// Keys (all under inbox:send:):
//
//	queue       list   ready jobs (FIFO: RPUSH in, BLMOVE out)
//	processing  list   jobs a worker took (visibility/reaper)
//	delayed     zset   retry/defer jobs, score = due time (ms)
//	enqueued:{messageId}  dedupe marker (SET NX, 24h) — jobId parity
//
// Delivery is at-least-once: a worker that dies after dequeue leaves
// the job in processing; the reaper returns jobs older than the
// visibility timeout to the queue. The DB claim lease is the real
// duplicate guard.
package sendqueue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/redis/go-redis/v9"
)

// Job is one queued provider send. Actor + approval state ride the
// job AND are stamped into metadata.send at claim time (§2.5 seam:
// AI drafts enqueue as actor=ai, approvalState=pending; only an
// approved job may reach a provider).
type Job struct {
	TenantID       string           `json:"tenantId"`
	MessageID      string           `json:"messageId"`
	Actor          domain.SendActor `json:"actor"`
	ApprovalState  string           `json:"approvalState"`
	IdempotencyKey string           `json:"idempotencyKey"`
	Attempt        int              `json:"attempt"` // 1-based provider attempt this job will make
	EnqueuedAt     time.Time        `json:"enqueuedAt"`
}

// NewJob builds a staff-approved job (the default for staff sends).
func NewJob(tenantID, messageID string, actor domain.SendActor) Job {
	if actor.Kind == "" {
		actor.Kind = domain.ActorStaff
	}
	return Job{
		TenantID:       tenantID,
		MessageID:      messageID,
		Actor:          actor,
		ApprovalState:  domain.ApprovalApproved,
		IdempotencyKey: domain.IdempotencyKeyFor(messageID),
		Attempt:        1,
		EnqueuedAt:     time.Now().UTC(),
	}
}

// Queue is the handoff boundary. Enqueue is the external entry
// (dedupe by messageId, BullMQ jobId parity); Defer/Requeue are the
// worker's internal retry paths and bypass dedupe.
type Queue interface {
	Enqueue(ctx context.Context, job Job) (bool, error)
	// Dequeue blocks up to timeout for the next ready job. ok=false
	// on timeout. The returned raw form must be passed to Ack.
	Dequeue(ctx context.Context, timeout time.Duration) (job Job, raw string, ok bool, err error)
	Ack(ctx context.Context, raw string) error
	Defer(ctx context.Context, job Job, delay time.Duration) error
	// PromoteDue moves due delayed jobs to the ready queue and
	// reaps stale processing jobs. Returns how many moved.
	PromoteDue(ctx context.Context, visibility time.Duration) (int, error)
}

// ForceQueue is the sweep-only re-enqueue boundary
// (Packet43-D, Node reenqueueGoSend parity). Separate from
// Queue so the create path can never force: plain Enqueue
// dedupes on the 24h marker, which cannot heal a lost job
// (the marker outlives it, so a stuck QUEUED row would
// no-op for a day). ForceEnqueue replaces the marker and
// RPUSHes in one Lua step; if the original job is in fact
// still queued, the duplicate is fenced by the DB claim +
// QUEUED check — exactly one worker sends. Only the D4
// stuck-QUEUED sweeper (row stuck >5m, no live claim) may
// call it; never the create path.
type ForceQueue interface {
	ForceEnqueue(ctx context.Context, job Job) error
}

const (
	queueKey      = "inbox:send:queue"
	processingKey = "inbox:send:processing"
	delayedKey    = "inbox:send:delayed"
	dedupePrefix  = "inbox:send:enqueued:"
	dedupeTTL     = 24 * time.Hour
)

// RedisQueue is the production Queue.
type RedisQueue struct {
	client redis.Cmdable
	now    func() time.Time
}

func NewRedisQueue(client redis.Cmdable) *RedisQueue {
	return &RedisQueue{client: client, now: time.Now}
}

func marshalJob(job Job) (string, error) {
	b, err := json.Marshal(job)
	return string(b), err
}

func (q *RedisQueue) Enqueue(ctx context.Context, job Job) (bool, error) {
	if job.TenantID == "" || job.MessageID == "" {
		return false, errors.New("sendqueue: tenantId and messageId are required")
	}
	if job.EnqueuedAt.IsZero() {
		job.EnqueuedAt = q.now().UTC()
	}
	raw, err := marshalJob(job)
	if err != nil {
		return false, err
	}
	// jobId dedupe parity, atomically (same Lua as Node's
	// inbox-send-enqueue.ts): SET NX + RPUSH in one step, so a crash
	// or Redis error between the two can never leave a 24h dedupe
	// marker with no job behind it (message stuck QUEUED, every
	// re-enqueue deduped away).
	res, err := q.client.Eval(ctx, enqueueLua,
		[]string{dedupePrefix + job.MessageID, queueKey},
		raw, int(dedupeTTL.Seconds())).Int()
	if err != nil {
		return false, fmt.Errorf("sendqueue enqueue: %w", err)
	}
	return res == 1, nil
}

// enqueueLua is Node's GO_SEND_ENQUEUE_LUA verbatim.
const enqueueLua = `
if redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[2]) then
  redis.call('RPUSH', KEYS[2], ARGV[1])
  return 1
end
return 0
`

// reenqueueLua is Node's GO_SEND_REENQUEUE_LUA verbatim
// (sweep-only force re-enqueue, see ForceQueue).
const reenqueueLua = `
redis.call('SET', KEYS[1], '1', 'EX', ARGV[2])
redis.call('RPUSH', KEYS[2], ARGV[1])
return 1
`

func (q *RedisQueue) ForceEnqueue(ctx context.Context, job Job) error {
	if job.TenantID == "" || job.MessageID == "" {
		return errors.New("sendqueue: tenantId and messageId are required")
	}
	if job.EnqueuedAt.IsZero() {
		job.EnqueuedAt = q.now().UTC()
	}
	raw, err := marshalJob(job)
	if err != nil {
		return err
	}
	if err := q.client.Eval(ctx, reenqueueLua,
		[]string{dedupePrefix + job.MessageID, queueKey},
		raw, int(dedupeTTL.Seconds())).Err(); err != nil {
		return fmt.Errorf("sendqueue force enqueue: %w", err)
	}
	return nil
}

var _ ForceQueue = (*RedisQueue)(nil)

func (q *RedisQueue) Dequeue(ctx context.Context, timeout time.Duration) (Job, string, bool, error) {
	raw, err := q.client.BLMove(ctx, queueKey, processingKey, "LEFT", "RIGHT", timeout).Result()
	if errors.Is(err, redis.Nil) {
		return Job{}, "", false, nil
	}
	if err != nil {
		return Job{}, "", false, fmt.Errorf("sendqueue dequeue: %w", err)
	}
	var job Job
	if err := json.Unmarshal([]byte(raw), &job); err != nil {
		// Poison job: ack it away so it cannot loop forever. The
		// message row (if any) stays QUEUED and re-enqueueable.
		_ = q.Ack(ctx, raw)
		return Job{}, "", false, fmt.Errorf("sendqueue: undecodable job dropped: %w", err)
	}
	return job, raw, true, nil
}

func (q *RedisQueue) Ack(ctx context.Context, raw string) error {
	return q.client.LRem(ctx, processingKey, 1, raw).Err()
}

func (q *RedisQueue) Defer(ctx context.Context, job Job, delay time.Duration) error {
	job.EnqueuedAt = q.now().UTC()
	raw, err := marshalJob(job)
	if err != nil {
		return err
	}
	due := q.now().Add(delay)
	return q.client.ZAdd(ctx, delayedKey, redis.Z{Score: float64(due.UnixMilli()), Member: raw}).Err()
}

// promoteLua atomically moves due delayed jobs to the ready queue.
const promoteLua = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 100)
for _, member in ipairs(due) do
  redis.call('ZREM', KEYS[1], member)
  redis.call('RPUSH', KEYS[2], member)
end
return #due
`

func (q *RedisQueue) PromoteDue(ctx context.Context, visibility time.Duration) (int, error) {
	moved := 0
	n, err := q.client.Eval(ctx, promoteLua, []string{delayedKey, queueKey},
		strconvMS(q.now())).Int()
	if err != nil {
		return 0, fmt.Errorf("sendqueue promote: %w", err)
	}
	moved += n
	// Reap processing jobs whose worker died (enqueued longer ago
	// than the visibility timeout and never acked). The DB claim
	// lease has also expired by then, so re-delivery is safe.
	raws, err := q.client.LRange(ctx, processingKey, 0, -1).Result()
	if err != nil {
		return moved, fmt.Errorf("sendqueue reap scan: %w", err)
	}
	cutoff := q.now().Add(-visibility)
	for _, raw := range raws {
		var job Job
		if err := json.Unmarshal([]byte(raw), &job); err != nil {
			_ = q.Ack(ctx, raw)
			continue
		}
		if job.EnqueuedAt.Before(cutoff) {
			removed, err := q.client.LRem(ctx, processingKey, 1, raw).Result()
			if err == nil && removed == 1 {
				job.EnqueuedAt = q.now().UTC()
				if raw2, err := marshalJob(job); err == nil {
					if err := q.client.RPush(ctx, queueKey, raw2).Err(); err == nil {
						moved++
					}
				}
			}
		}
	}
	return moved, nil
}

func strconvMS(t time.Time) string {
	return fmt.Sprintf("%d", t.UnixMilli())
}

// ---------------------------------------------------------------------------
// MemoryQueue (tests/dev; same semantics, no durability)
// ---------------------------------------------------------------------------

type MemoryQueue struct {
	mu         sync.Mutex
	ready      []string
	processing []string
	delayed    []delayedJob
	dedupe     map[string]bool
	now        func() time.Time
}

type delayedJob struct {
	raw string
	due time.Time
}

func NewMemoryQueue() *MemoryQueue {
	return &MemoryQueue{dedupe: map[string]bool{}, now: time.Now}
}

func (q *MemoryQueue) Enqueue(_ context.Context, job Job) (bool, error) {
	if job.TenantID == "" || job.MessageID == "" {
		return false, errors.New("sendqueue: tenantId and messageId are required")
	}
	if job.EnqueuedAt.IsZero() {
		job.EnqueuedAt = q.now().UTC()
	}
	raw, err := marshalJob(job)
	if err != nil {
		return false, err
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.dedupe[job.MessageID] {
		return false, nil
	}
	q.dedupe[job.MessageID] = true
	q.ready = append(q.ready, raw)
	return true, nil
}

func (q *MemoryQueue) Dequeue(ctx context.Context, timeout time.Duration) (Job, string, bool, error) {
	deadline := time.Now().Add(timeout)
	for {
		q.mu.Lock()
		if len(q.ready) > 0 {
			raw := q.ready[0]
			q.ready = q.ready[1:]
			q.processing = append(q.processing, raw)
			q.mu.Unlock()
			var job Job
			if err := json.Unmarshal([]byte(raw), &job); err != nil {
				_ = q.Ack(ctx, raw)
				return Job{}, "", false, fmt.Errorf("sendqueue: undecodable job dropped: %w", err)
			}
			return job, raw, true, nil
		}
		q.mu.Unlock()
		if time.Now().After(deadline) {
			return Job{}, "", false, nil
		}
		select {
		case <-ctx.Done():
			return Job{}, "", false, ctx.Err()
		case <-time.After(5 * time.Millisecond):
		}
	}
}

func (q *MemoryQueue) Ack(_ context.Context, raw string) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	for i, r := range q.processing {
		if r == raw {
			q.processing = append(q.processing[:i], q.processing[i+1:]...)
			break
		}
	}
	return nil
}

func (q *MemoryQueue) Defer(_ context.Context, job Job, delay time.Duration) error {
	job.EnqueuedAt = q.now().UTC()
	raw, err := marshalJob(job)
	if err != nil {
		return err
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	q.delayed = append(q.delayed, delayedJob{raw: raw, due: q.now().Add(delay)})
	return nil
}

func (q *MemoryQueue) PromoteDue(_ context.Context, visibility time.Duration) (int, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	moved := 0
	now := q.now()
	var keep []delayedJob
	sort.Slice(q.delayed, func(i, j int) bool { return q.delayed[i].due.Before(q.delayed[j].due) })
	for _, d := range q.delayed {
		if !d.due.After(now) {
			q.ready = append(q.ready, d.raw)
			moved++
		} else {
			keep = append(keep, d)
		}
	}
	q.delayed = keep
	cutoff := now.Add(-visibility)
	var keepProcessing []string
	for _, raw := range q.processing {
		var job Job
		if err := json.Unmarshal([]byte(raw), &job); err != nil {
			continue
		}
		if job.EnqueuedAt.Before(cutoff) {
			job.EnqueuedAt = now.UTC()
			if raw2, err := marshalJob(job); err == nil {
				q.ready = append(q.ready, raw2)
				moved++
			}
		} else {
			keepProcessing = append(keepProcessing, raw)
		}
	}
	q.processing = keepProcessing
	return moved, nil
}

// ForceEnqueue is the MemoryQueue sweep re-enqueue: same
// semantics as Redis (marker replaced, job always lands).
func (q *MemoryQueue) ForceEnqueue(_ context.Context, job Job) error {
	if job.TenantID == "" || job.MessageID == "" {
		return errors.New("sendqueue: tenantId and messageId are required")
	}
	if job.EnqueuedAt.IsZero() {
		job.EnqueuedAt = q.now().UTC()
	}
	raw, err := marshalJob(job)
	if err != nil {
		return err
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	q.dedupe[job.MessageID] = true
	q.ready = append(q.ready, raw)
	return nil
}

var _ ForceQueue = (*MemoryQueue)(nil)

// ReadyLen is a test/observability helper.
func (q *MemoryQueue) ReadyLen() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.ready)
}

// ValidateJob checks the fields the worker cannot proceed without.
func ValidateJob(job Job) error {
	if strings.TrimSpace(job.TenantID) == "" || strings.TrimSpace(job.MessageID) == "" {
		return errors.New("sendqueue: job missing tenantId/messageId")
	}
	return nil
}
