package store

import (
	"context"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// Packet42-D: MemoryStore sweep legs match Postgres/Node
// predicates (live claim excluded/fenced, exhausted split).
func TestMemorySendSweepParity(t *testing.T) {
	s := NewMemoryStore()
	// Packet61-D: canonical-channel conversation fixture.
	s.conversations["conv-1"] = &domain.Conversation{
		ID: "conv-1", TenantID: "tenant-a", Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet65-D canonical fixture
	}
	ctx := context.Background()
	now := nowMS()
	old := now.Add(-600 * time.Second)
	liveUntil := now.Add(2 * time.Minute)
	seed := func(id string, attempts int, send *domain.SendStamp) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello", Status: domain.StatusQueued,
			Attempts: attempts, CreatedAt: old, Send: send,
		}
		s.order = append(s.order, id)
	}
	seed("stuck", 2, nil)
	seed("live", 1, &domain.SendStamp{ClaimOwner: "node:live", ClaimUntil: &liveUntil})
	seed("exhausted", SendMaxAttempts, nil)
	// Packet46-D eligibility: held approval + future
	// nextAttemptAt never occupy the relay batch; past
	// nextAttemptAt is recoverable again.
	future := now.Add(time.Minute)
	past := now.Add(-time.Minute)
	seed("held-pending", 0, &domain.SendStamp{
		Actor:         domain.SendActor{Kind: domain.ActorAI},
		ApprovalState: domain.ApprovalPending})
	seed("held-rejected", 0, &domain.SendStamp{
		Actor:         domain.SendActor{Kind: domain.ActorAI},
		ApprovalState: domain.ApprovalRejected})
	seed("held-exhausted", SendMaxAttempts, &domain.SendStamp{
		ApprovalState: domain.ApprovalPending})
	seed("deferred", 1, &domain.SendStamp{
		ApprovalState: domain.ApprovalApproved, NextAttemptAt: &future})
	seed("deferral-expired", 1, &domain.SendStamp{
		ApprovalState: domain.ApprovalApproved, NextAttemptAt: &past})

	rows, err := s.StuckQueued(ctx, "tenant-a", 0, 0)
	if err != nil || len(rows) != 2 ||
		rows[0].ID != "deferral-expired" ||
		rows[1].ID != "stuck" || rows[1].Attempts != 2 {
		t.Fatalf("stuck = %+v %v", rows, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", 0); err != nil || n != 2 {
		t.Fatalf("held = %d %v, want 2 (exhausted-held counts exhausted)", n, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, "tenant-a", 0); err != nil || n != 2 {
		t.Fatalf("exhausted = %d %v, want 2", n, err)
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "live", "stale", false); err != nil || applied {
		t.Fatalf("live markFailed applied=%v err=%v", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-b", "stuck", "x", false); err != nil || applied {
		t.Fatalf("cross-tenant markFailed applied=%v err=%v", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "exhausted", "budget", true); err != nil || !applied {
		t.Fatalf("exhausted markFailed applied=%v err=%v", applied, err)
	}
	if got := s.messages["exhausted"]; got.Status != domain.StatusFailed ||
		got.Attempts != SendMaxAttempts+1 || got.Send.Outcome != "failed" {
		t.Fatalf("exhausted after = %+v stamp %+v", got, got.Send)
	}
}
