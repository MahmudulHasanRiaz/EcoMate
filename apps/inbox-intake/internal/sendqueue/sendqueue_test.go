package sendqueue

import (
	"context"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func testJob(messageID string) Job {
	return NewJob("tenant-1", messageID, domain.SendActor{Kind: domain.ActorStaff})
}

func TestRedisQueueDedupeDeferPromoteReap(t *testing.T) {
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	q := NewRedisQueue(client)
	ctx := context.Background()

	// Enqueue + jobId dedupe parity.
	added, err := q.Enqueue(ctx, testJob("m1"))
	if err != nil || !added {
		t.Fatalf("enqueue = %v %v", added, err)
	}
	added, err = q.Enqueue(ctx, testJob("m1"))
	if err != nil || added {
		t.Errorf("duplicate enqueue = %v %v, want deduped", added, err)
	}
	job, raw, ok, err := q.Dequeue(ctx, time.Second)
	if err != nil || !ok || job.MessageID != "m1" || job.IdempotencyKey != "inbox-send-m1" {
		t.Fatalf("dequeue = %+v ok=%v err=%v", job, ok, err)
	}
	if err := q.Ack(ctx, raw); err != nil {
		t.Fatal(err)
	}

	// Delayed job promotes only when due.
	if err := q.Defer(ctx, testJob("m2"), 50*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if _, _, ok, _ := q.Dequeue(ctx, 10*time.Millisecond); ok {
		t.Error("delayed job dequeued before due")
	}
	time.Sleep(70 * time.Millisecond)
	moved, err := q.PromoteDue(ctx, time.Minute)
	if err != nil || moved != 1 {
		t.Fatalf("promote = %d %v", moved, err)
	}
	job, _, ok, err = q.Dequeue(ctx, time.Second)
	if err != nil || !ok || job.MessageID != "m2" {
		t.Fatalf("dequeue promoted = %+v ok=%v err=%v", job, ok, err)
	}
	// No ack: reaper returns it after the visibility timeout.
	mr.FastForward(2 * time.Minute)
	q.now = func() time.Time { return time.Now().Add(2 * time.Minute) }
	moved, err = q.PromoteDue(ctx, time.Minute)
	if err != nil || moved != 1 {
		t.Fatalf("reap = %d %v", moved, err)
	}
	job, raw, ok, err = q.Dequeue(ctx, time.Second)
	if err != nil || !ok || job.MessageID != "m2" {
		t.Fatalf("dequeue reaped = %+v ok=%v err=%v", job, ok, err)
	}
	if err := q.Ack(ctx, raw); err != nil {
		t.Fatal(err)
	}
}

func TestMemoryQueueSemantics(t *testing.T) {
	q := NewMemoryQueue()
	ctx := context.Background()
	if added, _ := q.Enqueue(ctx, testJob("m1")); !added {
		t.Fatal("enqueue not added")
	}
	if added, _ := q.Enqueue(ctx, testJob("m1")); added {
		t.Error("duplicate enqueue added")
	}
	job, raw, ok, err := q.Dequeue(ctx, time.Second)
	if err != nil || !ok || job.MessageID != "m1" {
		t.Fatalf("dequeue = %+v %v %v", job, ok, err)
	}
	if err := q.Ack(ctx, raw); err != nil {
		t.Fatal(err)
	}
	if err := q.Defer(ctx, testJob("m2"), 20*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if _, _, ok, _ := q.Dequeue(ctx, 5*time.Millisecond); ok {
		t.Error("delayed job early")
	}
	time.Sleep(30 * time.Millisecond)
	if moved, _ := q.PromoteDue(ctx, time.Minute); moved != 1 {
		t.Errorf("promote moved = %d", moved)
	}
	if _, _, ok, _ := q.Dequeue(ctx, time.Second); !ok {
		t.Error("promoted job not dequeued")
	}
}

// Packet43-D: sweep force re-enqueue replaces the 24h
// dedupe marker (Node GO_SEND_REENQUEUE_LUA parity) —
// plain Enqueue no-ops on a lost job, ForceEnqueue heals.
func TestForceEnqueueReplacesDedupe(t *testing.T) {
	ctx := context.Background()
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	for _, q := range []struct {
		name  string
		queue Queue
		force ForceQueue
	}{
		{"redis", NewRedisQueue(client), NewRedisQueue(client)},
		{"memory", NewMemoryQueue(), nil},
	} {
		if q.force == nil {
			q.force = q.queue.(*MemoryQueue)
		}
		if added, err := q.queue.Enqueue(ctx, testJob("m-force")); err != nil || !added {
			t.Fatalf("%s enqueue = %v %v", q.name, added, err)
		}
		if _, raw, ok, _ := q.queue.Dequeue(ctx, time.Second); !ok {
			t.Fatalf("%s drain failed", q.name)
		} else {
			_ = q.queue.Ack(ctx, raw)
		}
		if added, _ := q.queue.Enqueue(ctx, testJob("m-force")); added {
			t.Fatalf("%s plain re-enqueue landed despite dedupe", q.name)
		}
		if err := q.force.ForceEnqueue(ctx, testJob("m-force")); err != nil {
			t.Fatalf("%s force = %v", q.name, err)
		}
		job, _, ok, err := q.queue.Dequeue(ctx, time.Second)
		if err != nil || !ok || job.MessageID != "m-force" {
			t.Fatalf("%s forced job = %+v ok=%v err=%v", q.name, job, ok, err)
		}
		if err := q.force.ForceEnqueue(ctx, Job{}); err == nil {
			t.Fatalf("%s force empty job accepted", q.name)
		}
	}
}
