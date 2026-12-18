package store

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
)

// Packet52-D ownerless-markFailed gate (Node failSend
// owner=null parity, flag OFF, Go 0 live): claim/sweep
// refuse held-approval and backoff-deferred rows
// (Packet46/49/51-D) but MarkSendFailed flipped them
// FAILED for a stale exhausted job, killing the human
// approval / delayed retry path. Now OUTBOUND +
// approval-eligible + not-deferred, same predicates;
// exhausted still flips (this leg's purpose).

func TestMemoryMarkSendFailedGate(t *testing.T) {
	s := NewMemoryStore()
	// Packet61-D: canonical-channel conversation fixture.
	s.conversations["conv-1"] = &domain.Conversation{
		ID: "conv-1", TenantID: "tenant-a", Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet65-D canonical fixture
	}
	ctx := context.Background()
	now := nowMS()
	future := now.Add(time.Minute)
	past := now.Add(-time.Minute)
	seed := func(id, direction string, attempts int, send *domain.SendStamp) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: direction, Body: "hello", Status: domain.StatusQueued,
			Attempts: attempts, CreatedAt: now, Send: send,
		}
		s.order = append(s.order, id)
	}
	seed("held", domain.DirectionOutbound, 1, &domain.SendStamp{
		Actor:         domain.SendActor{Kind: domain.ActorAI},
		ApprovalState: domain.ApprovalPending})
	seed("deferred", domain.DirectionOutbound, 2, &domain.SendStamp{
		ApprovalState: domain.ApprovalApproved, Reason: "provider 500",
		NextAttemptAt: &future})
	seed("inbound", domain.DirectionInbound, 5, nil)
	seed("exhausted", domain.DirectionOutbound, SendMaxAttempts, &domain.SendStamp{
		ApprovalState: domain.ApprovalApproved, NextAttemptAt: &past})
	seed("eligible", domain.DirectionOutbound, 1, nil)

	for _, id := range []string{"held", "deferred", "inbound"} {
		if applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "stale job", false); err != nil || applied {
			t.Fatalf("%s markFailed = %v %v, want refused", id, applied, err)
		}
		if s.messages[id].Status != domain.StatusQueued {
			t.Fatalf("%s status = %s, want QUEUED", id, s.messages[id].Status)
		}
	}
	if s.messages["deferred"].Send.NextAttemptAt == nil ||
		!s.messages["deferred"].Send.NextAttemptAt.Equal(future) {
		t.Fatalf("deferred stamp clobbered: %+v", s.messages["deferred"].Send)
	}
	for _, id := range []string{"exhausted", "eligible"} {
		if applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "budget spent", false); err != nil || !applied {
			t.Fatalf("%s markFailed = %v %v, want applied", id, applied, err)
		}
		if s.messages[id].Status != domain.StatusFailed {
			t.Fatalf("%s status = %s, want FAILED", id, s.messages[id].Status)
		}
	}
}

func TestPostgresMarkSendFailedGate(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, heldID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	deferredID := seedQueuedExtra(t, s, c.TenantA, convID, "client-deferred")
	malformedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-malformed")
	exhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-exhausted")
	adminAge(t, c, c.TenantA, heldID, 900, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, deferredID, 900, 2, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, malformedID, 900, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, exhaustedID, 900, SendMaxAttempts, "QUEUED", "OUTBOUND")
	future := time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)
	adminSetSendStamp(t, c, c.TenantA, heldID,
		`{"actor":{"kind":"ai"},"approvalState":"pending"}`)
	adminSetSendStamp(t, c, c.TenantA, deferredID,
		fmt.Sprintf(`{"approvalState":"approved","reason":"provider 500","nextAttemptAt":%q}`, future))
	// Present-but-malformed approval is held (Packet48-D);
	// non-string nextAttemptAt is not a deferral.
	adminSetSendStamp(t, c, c.TenantA, malformedID,
		`{"approvalState":{},"nextAttemptAt":12345}`)

	// 16 parallel stale markFailed on held + deferred +
	// malformed-held -> 0 applied, rows stay QUEUED.
	for _, id := range []string{heldID, deferredID, malformedID} {
		applied := make([]bool, 16)
		var wg sync.WaitGroup
		for i := range applied {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				ok, err := s.MarkSendFailed(ctx, c.TenantA, id, "stale job", false)
				if err != nil {
					t.Errorf("markFailed %s %d: %v", id, i, err)
				}
				applied[i] = ok
			}(i)
		}
		wg.Wait()
		for _, ok := range applied {
			if ok {
				t.Fatalf("%s markFailed applied, want all refused", id)
			}
		}
		if _, status := rawSendStamp(t, c, c.TenantA, id); status != "QUEUED" {
			t.Fatalf("%s status = %s, want QUEUED", id, status)
		}
	}
	stamp, _ := rawSendStamp(t, c, c.TenantA, deferredID)
	if string(stamp["nextAttemptAt"]) != fmt.Sprintf("%q", future) {
		t.Fatalf("deferred stamp clobbered: %v", stamp)
	}

	// 16 parallel markFailed on the exhausted row -> 1.
	applied := make([]bool, 16)
	var wg sync.WaitGroup
	for i := range applied {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ok, err := s.MarkSendFailed(ctx, c.TenantA, exhaustedID, "budget spent", false)
			if err != nil {
				t.Errorf("exhausted markFailed %d: %v", i, err)
			}
			applied[i] = ok
		}(i)
	}
	wg.Wait()
	wins := 0
	for _, ok := range applied {
		if ok {
			wins++
		}
	}
	if wins != 1 {
		t.Fatalf("exhausted markFailed wins = %d, want 1", wins)
	}
	if _, status := rawSendStamp(t, c, c.TenantA, exhaustedID); status != "FAILED" {
		t.Fatalf("exhausted status = %s, want FAILED", status)
	}
}
