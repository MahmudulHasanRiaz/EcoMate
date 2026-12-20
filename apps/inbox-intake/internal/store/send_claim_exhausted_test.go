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

// Packet50-D exhausted-budget claim gate (Node claimSend
// 'exhausted' parity, flag OFF, Go 0 live): the sweep is
// alert-only at attempts >= SendMaxAttempts (never a
// second provider budget), but ClaimSend claimed the row
// for a stray/duplicate job and burned a 6th+ attempt.
// Now: attempts >= 5 -> ClaimExhausted, no stamp write, no
// attempt burn; attempts=4 (the 5th send) still claims.

func TestMemoryClaimExhaustedGate(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	seed := func(id string, attempts int) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello",
			Status: domain.StatusQueued, CreatedAt: nowMS(),
			Attempts: attempts,
			Send: &domain.SendStamp{
				Actor:         domain.SendActor{Kind: domain.ActorStaff},
				ApprovalState: domain.ApprovalApproved,
				Reason:        "provider 500",
			},
		}
		s.order = append(s.order, id)
	}
	s.conversations["conv-1"] = &domain.Conversation{
		ID: "conv-1", TenantID: "tenant-a",
		Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet61/62/65-D canonical fixture
	}
	seed("exhausted-5", SendMaxAttempts)
	seed("exhausted-9", 9)
	seed("boundary-4", SendMaxAttempts-1)

	stamp := ClaimStamp{
		Owner: "go:p50", LeaseUntil: time.Now().Add(2 * time.Minute),
		Actor:         domain.SendActor{Kind: domain.ActorStaff},
		ApprovalState: domain.ApprovalApproved,
	}
	for _, id := range []string{"exhausted-5", "exhausted-9"} {
		_, outcome, err := s.ClaimSend(ctx, "tenant-a", id, stamp)
		if err != nil || outcome != ClaimExhausted {
			t.Fatalf("%s claim = %v %v, want exhausted", id, outcome, err)
		}
		if got := s.messages[id]; got.Status != domain.StatusQueued ||
			got.Send.ClaimOwner != "" || got.Send.Reason != "provider 500" {
			t.Fatalf("%s after exhausted claim = %+v stamp %+v", id, got, got.Send)
		}
	}
	if s.messages["exhausted-5"].Attempts != SendMaxAttempts ||
		s.messages["exhausted-9"].Attempts != 9 {
		t.Fatalf("attempts burned: %d/%d",
			s.messages["exhausted-5"].Attempts, s.messages["exhausted-9"].Attempts)
	}
	// Boundary: attempts=4 is the 5th (last) send.
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "boundary-4", stamp); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("boundary claim = %v %v, want claimed", outcome, err)
	}
}

func TestPostgresClaimExhaustedGate(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, exhaustedID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	boundaryID := seedQueuedExtra(t, s, c.TenantA, convID, "client-boundary")
	adminAge(t, c, c.TenantA, exhaustedID, 900, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, boundaryID, 900, SendMaxAttempts-1, "QUEUED", "OUTBOUND")
	adminSetSendStamp(t, c, c.TenantA, exhaustedID,
		`{"actor":{"kind":"staff"},"approvalState":"approved","reason":"provider 500"}`)

	// Sweep agrees: exhausted alert-only, boundary relayed.
	rows, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, 100)
	if err != nil || len(rows) != 1 || rows[0].ID != boundaryID {
		t.Fatalf("stuck rows = %+v %v, want boundary only", rows, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted count = %d %v, want 1", n, err)
	}

	// 16 parallel claims on the exhausted row -> 0 winners,
	// all exhausted; stamp/attempts untouched.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, exhaustedID,
				claimStamp(fmt.Sprintf("go:p50-exhausted-%d", i)))
			if err != nil {
				t.Errorf("exhausted claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	for _, o := range outcomes {
		if o != ClaimExhausted {
			t.Fatalf("exhausted outcomes = %v, want all exhausted", outcomes)
		}
	}
	stamp, status := rawSendStamp(t, c, c.TenantA, exhaustedID)
	if status != "QUEUED" || stamp["claimOwner"] != nil ||
		string(stamp["reason"]) != `"provider 500"` {
		t.Fatalf("exhausted row after = %s stamp %v", status, stamp)
	}

	// 16 parallel claims on the boundary row -> 1 winner.
	outcomes = make([]ClaimOutcome, 16)
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, boundaryID,
				claimStamp(fmt.Sprintf("go:p50-boundary-%d", i)))
			if err != nil {
				t.Errorf("boundary claim %d: %v", i, err)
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
		t.Fatalf("boundary race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}

	// Terminal leg still flips the exhausted row (processor
	// markFailed parity), attempts not double-counted.
	applied, err := s.MarkSendFailed(ctx, c.TenantA, exhaustedID, "provider 500", false)
	if err != nil || !applied {
		t.Fatalf("markFailed exhausted = %v %v, want applied", applied, err)
	}
	if _, status := rawSendStamp(t, c, c.TenantA, exhaustedID); status != "FAILED" {
		t.Fatalf("exhausted status after markFailed = %s, want FAILED", status)
	}
}
