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

// Packet49-D stamp-approval claim gate (Node claimSend
// 'held_approval' parity, flag OFF, Go 0 live): the sweep
// held pending/rejected stamps but ClaimSend overwrote a
// held stamp with the job's approved and sent. The row
// stamp is the approval authority: held stamp or held
// caller -> ClaimHeldApproval, no stamp write, no attempt
// burn. Only a human approval flipping the stamp releases.

func TestMemoryClaimApprovalGate(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	seed := func(id string, send *domain.SendStamp) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello",
			Status: domain.StatusQueued, CreatedAt: nowMS(),
			Send: send,
		}
		s.order = append(s.order, id)
	}
	s.conversations["conv-1"] = &domain.Conversation{
		ID: "conv-1", TenantID: "tenant-a",
		Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet61/62/65-D canonical fixture
	}
	seed("held-pending", &domain.SendStamp{
		Actor:         domain.SendActor{Kind: domain.ActorAI},
		ApprovalState: domain.ApprovalPending})
	seed("held-rejected", &domain.SendStamp{
		ApprovalState: domain.ApprovalRejected})
	seed("ok-approved", &domain.SendStamp{
		Actor:         domain.SendActor{Kind: domain.ActorAI},
		ApprovalState: domain.ApprovalApproved})
	seed("ok-absent", nil)

	approved := ClaimStamp{
		Owner: "go:p49", LeaseUntil: time.Now().Add(2 * time.Minute),
		Actor:         domain.SendActor{Kind: domain.ActorStaff},
		ApprovalState: domain.ApprovalApproved,
	}
	for _, id := range []string{"held-pending", "held-rejected"} {
		_, outcome, err := s.ClaimSend(ctx, "tenant-a", id, approved)
		if err != nil || outcome != ClaimHeldApproval {
			t.Fatalf("%s claim = %v %v, want held_approval", id, outcome, err)
		}
		if got := s.messages[id]; got.Status != domain.StatusQueued ||
			got.Attempts != 0 || got.Send.ClaimOwner != "" {
			t.Fatalf("%s after held claim = %+v stamp %+v", id, got, got.Send)
		}
	}
	// Held caller job cannot claim an approved row either.
	held := approved
	held.ApprovalState = domain.ApprovalPending
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "ok-approved", held); err != nil ||
		outcome != ClaimHeldApproval {
		t.Fatalf("held caller = %v %v, want held_approval", outcome, err)
	}
	for _, id := range []string{"ok-approved", "ok-absent"} {
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id, approved); err != nil ||
			outcome != ClaimWon {
			t.Fatalf("%s claim = %v %v, want claimed", id, outcome, err)
		}
	}
}

func TestPostgresClaimApprovalGate(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, heldID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	approvedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-approved")
	malformedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-malformed")
	adminSetSendStamp(t, c, c.TenantA, heldID,
		`{"actor":{"kind":"ai"},"approvalState":"pending"}`)
	adminSetSendStamp(t, c, c.TenantA, approvedID,
		`{"actor":{"kind":"ai"},"approvalState":"approved"}`)
	adminSetSendStamp(t, c, c.TenantA, malformedID,
		`{"approvalState":{}}`)

	// 16 parallel claims on the held row -> 0 winners, all
	// held; stamp untouched (no claimOwner written).
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, heldID,
				claimStamp(fmt.Sprintf("go:p49-held-%d", i)))
			if err != nil {
				t.Errorf("held claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	for _, o := range outcomes {
		if o != ClaimHeldApproval {
			t.Fatalf("held outcomes = %v, want all held_approval", outcomes)
		}
	}
	stamp, status := rawSendStamp(t, c, c.TenantA, heldID)
	if status != "QUEUED" || stamp["claimOwner"] != nil ||
		string(stamp["approvalState"]) != `"pending"` {
		t.Fatalf("held row after = %s stamp %v", status, stamp)
	}
	// Malformed approval decodes held (Packet48-D) -> gate.
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, malformedID,
		claimStamp("go:p49-malformed")); err != nil || outcome != ClaimHeldApproval {
		t.Fatalf("malformed claim = %v %v, want held_approval", outcome, err)
	}

	// 16 parallel claims on the approved row -> 1 winner.
	outcomes = make([]ClaimOutcome, 16)
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, approvedID,
				claimStamp(fmt.Sprintf("go:p49-ok-%d", i)))
			if err != nil {
				t.Errorf("approved claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	wins, already := 0, 0
	for _, o := range outcomes {
		switch o {
		case ClaimWon:
			wins++
		case ClaimAlreadyClaimed:
			already++
		}
	}
	if wins != 1 || already != 15 {
		t.Fatalf("approved race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}

	// Human approval flips the stamp; claim then wins.
	adminSetSendStamp(t, c, c.TenantA, heldID,
		`{"actor":{"kind":"ai"},"approvalState":"approved"}`)
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, heldID,
		claimStamp("go:p49-after")); err != nil || outcome != ClaimWon {
		t.Fatalf("after flip claim = %v %v, want claimed", outcome, err)
	}
}
