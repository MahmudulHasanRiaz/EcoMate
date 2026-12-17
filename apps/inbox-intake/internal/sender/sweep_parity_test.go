package sender

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/sendqueue"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
)

// Packet43-D sweep caller parity golden (memory legs; the
// Postgres legs are Packet42-D's send_sweep_parity_golden):
// stuck row force re-enqueued past the 24h dedupe marker,
// exhausted alert-only (never enqueued), fresh/live-claim
// untouched, per-row error isolation, overlap skip, and
// the claim fence: 16 parallel claims on the swept row
// still yield exactly 1 winner.

func seedSweepRow(t *testing.T, s *store.MemoryStore, tenant, convID string, age time.Duration, attempts int, senderID *string) string {
	t.Helper()
	msg, created, err := s.CreateMessage(context.Background(), &domain.Message{
		TenantID: tenant, ConversationID: convID,
		Direction: domain.DirectionOutbound, Body: "reply",
		Status: domain.StatusQueued, Attempts: attempts,
		SenderUserID: senderID,
		CreatedAt:    time.Now().UTC().Add(-age),
	})
	if err != nil || !created {
		t.Fatalf("seed = %v created=%v", err, created)
	}
	return msg.ID
}

func TestSweeperParityGolden(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()
	queue := sendqueue.NewMemoryQueue()
	conv := st.SeedConversation("tenant-a", "conn-1", "MESSENGER", "user-1", nil)
	staff := "staff-1"
	stuck := seedSweepRow(t, st, "tenant-a", conv.ID, 600*time.Second, 2, &staff)
	seedSweepRow(t, st, "tenant-a", conv.ID, 600*time.Second, store.SendMaxAttempts, nil) // exhausted
	seedSweepRow(t, st, "tenant-a", conv.ID, 60*time.Second, 0, nil)                      // fresh

	// Original enqueue landed, job lost, 24h dedupe marker
	// remains: plain Enqueue no-ops (the trap), sweep force
	// must heal it.
	if added, err := queue.Enqueue(ctx, sendqueue.NewJob("tenant-a", stuck, domain.SendActor{Kind: domain.ActorStaff})); err != nil || !added {
		t.Fatalf("first enqueue = %v %v", added, err)
	}
	if _, raw, ok, err := queue.Dequeue(ctx, time.Second); err != nil || !ok {
		t.Fatalf("drain original job ok=%v err=%v", ok, err)
	} else if err := queue.Ack(ctx, raw); err != nil {
		t.Fatal(err)
	}
	if added, _ := queue.Enqueue(ctx, sendqueue.NewJob("tenant-a", stuck, domain.SendActor{Kind: domain.ActorStaff})); added {
		t.Fatal("plain re-enqueue landed despite dedupe marker")
	}

	sweeper := &Sweeper{Store: st, Queue: queue, TenantIDs: []string{"tenant-a", "tenant-b"}}
	sum := sweeper.RunOnce(ctx)
	if sum.TenantsSwept != 2 || sum.Stuck != 1 || sum.Reenqueued != 1 ||
		sum.Exhausted != 1 || len(sum.Errors) != 0 || sum.OldestAgeSeconds < 590 {
		t.Fatalf("summary = %+v", sum)
	}
	if queue.ReadyLen() != 1 {
		t.Fatalf("ready = %d, want exactly the stuck row (exhausted never enqueued)", queue.ReadyLen())
	}
	job, raw, ok, err := queue.Dequeue(ctx, time.Second)
	if err != nil || !ok || job.MessageID != stuck || job.TenantID != "tenant-a" ||
		job.IdempotencyKey != "inbox-send-"+stuck || job.Attempt != 1 ||
		job.ApprovalState != domain.ApprovalApproved ||
		job.Actor.UserID == nil || *job.Actor.UserID != staff {
		t.Fatalf("swept job = %+v ok=%v err=%v", job, ok, err)
	}
	_ = queue.Ack(ctx, raw)

	// Claim fence on the swept row: 16 parallel claims -> 1.
	outcomes := make([]store.ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := st.ClaimSend(ctx, "tenant-a", stuck, store.ClaimStamp{
				Owner: fmt.Sprintf("go:test-%d", i), LeaseUntil: time.Now().Add(2 * time.Minute),
				Actor: domain.SendActor{Kind: domain.ActorStaff}, ApprovalState: domain.ApprovalApproved,
			})
			if err != nil {
				t.Error(err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	won := 0
	for _, o := range outcomes {
		if o == store.ClaimWon {
			won++
		}
	}
	if won != 1 {
		t.Fatalf("claim winners = %d, want 1 (%v)", won, outcomes)
	}
	// Live claim now excludes the row from the next sweep.
	sum = sweeper.RunOnce(ctx)
	if sum.Stuck != 0 || sum.Reenqueued != 0 || sum.Exhausted != 1 {
		t.Fatalf("second sweep = %+v", sum)
	}
}

type failingForceQueue struct{ sendqueue.ForceQueue }

func (failingForceQueue) ForceEnqueue(context.Context, sendqueue.Job) error {
	return errors.New("redis down")
}

func TestSweeperRowErrorIsolationAndOverlap(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()
	conv := st.SeedConversation("tenant-a", "conn-1", "MESSENGER", "user-1", nil)
	seedSweepRow(t, st, "tenant-a", conv.ID, 600*time.Second, 0, nil)
	sweeper := &Sweeper{Store: st, Queue: failingForceQueue{}, TenantIDs: []string{"tenant-a"}}
	sum := sweeper.RunOnce(ctx)
	if sum.Stuck != 1 || sum.Reenqueued != 0 || len(sum.Errors) != 1 {
		t.Fatalf("summary = %+v, want stuck row kept QUEUED with 1 error", sum)
	}
	// Overlap: a running sweep makes RunOnce a no-op.
	sweeper.mu.Lock()
	sweeper.running = true
	sweeper.mu.Unlock()
	if sum := sweeper.RunOnce(ctx); sum.TenantsSwept != 0 || sum.Stuck != 0 {
		t.Fatalf("overlap summary = %+v", sum)
	}
}

// Packet44-D: sweep preserves original actor/approval —
// pending AI draft held (never forged staff/approved),
// approved AI/system rows keep their actor, warn throttled
// 15m (Node OpsAlerts parity).
func TestSweeperApprovalActorParity(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()
	queue := sendqueue.NewMemoryQueue()
	conv := st.SeedConversation("tenant-a", "conn-1", "MESSENGER", "user-1", nil)
	mk := func(stamp *domain.SendStamp) string {
		id := seedSweepRow(t, st, "tenant-a", conv.ID, 600*time.Second, 0, nil)
		// MemoryStore is same-package test seam via ClaimSend
		// alternative: stamp through a claim+release cycle is
		// heavy; use exported claim then expire by re-claim
		// path is covered in store tests. Here set via
		// ClaimSend with expired lease owner.
		_, outcome, err := st.ClaimSend(ctx, "tenant-a", id, store.ClaimStamp{
			Owner: "go:dead", LeaseUntil: time.Now().Add(-time.Minute),
			Actor: stamp.Actor, ApprovalState: stamp.ApprovalState,
		})
		if err != nil || outcome != store.ClaimWon {
			t.Fatalf("stamp claim = %v %v", outcome, err)
		}
		return id
	}
	pending := mk(&domain.SendStamp{Actor: domain.SendActor{Kind: domain.ActorAI}, ApprovalState: domain.ApprovalPending})
	approvedAI := mk(&domain.SendStamp{Actor: domain.SendActor{Kind: domain.ActorAI}, ApprovalState: domain.ApprovalApproved})
	system := mk(&domain.SendStamp{Actor: domain.SendActor{Kind: domain.ActorSystem}, ApprovalState: domain.ApprovalApproved})

	now := time.Now()
	sweeper := &Sweeper{Store: st, Queue: queue, TenantIDs: []string{"tenant-a"},
		Now: func() time.Time { return now }}
	sum := sweeper.RunOnce(ctx)
	if sum.Stuck != 3 || sum.HeldApproval != 1 || sum.Reenqueued != 2 {
		t.Fatalf("summary = %+v, want stuck3 held1 reenqueued2 (pending %s held)", sum, pending)
	}
	kinds := map[string]string{}
	for queue.ReadyLen() > 0 {
		job, raw, ok, err := queue.Dequeue(ctx, time.Second)
		if err != nil || !ok {
			t.Fatalf("dequeue ok=%v err=%v", ok, err)
		}
		kinds[job.MessageID] = job.Actor.Kind + "/" + job.ApprovalState
		_ = queue.Ack(ctx, raw)
	}
	if kinds[approvedAI] != "ai/approved" || kinds[system] != "system/approved" {
		t.Fatalf("actor kinds = %v", kinds)
	}
	if _, held := kinds[pending]; held {
		t.Fatal("pending AI row was enqueued")
	}
	// Warn throttle: first warn stamped, +1m throttled,
	// +16m warns again.
	first := sweeper.lastWarn
	now = now.Add(time.Minute)
	_ = sweeper.RunOnce(ctx)
	if !sweeper.lastWarn.Equal(first) {
		t.Fatal("warn not throttled at +1m")
	}
	now = now.Add(15 * time.Minute)
	_ = sweeper.RunOnce(ctx)
	if sweeper.lastWarn.Equal(first) {
		t.Fatal("warn still throttled at +16m")
	}
}
