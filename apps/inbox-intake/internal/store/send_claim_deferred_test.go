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

// Packet51-D deferred-backoff claim gate (Node claimSend
// 'deferred' parity, flag OFF, Go 0 live): the sweep does
// not relay a row before its metadata.send.nextAttemptAt
// backoff expires (Packet46-D), but ClaimSend claimed it
// for a stray/duplicate/early job and burned a provider
// attempt early. Now: future nextAttemptAt ->
// ClaimDeferred, no stamp write, no attempt burn; past
// (or malformed, decoded absent) claims as before.

func TestMemoryClaimDeferredGate(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	future := nowMS().Add(time.Minute)
	past := nowMS().Add(-time.Minute)
	seed := func(id string, next *time.Time) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello",
			Status: domain.StatusQueued, CreatedAt: nowMS(),
			Attempts: 2,
			Send: &domain.SendStamp{
				Actor:         domain.SendActor{Kind: domain.ActorStaff},
				ApprovalState: domain.ApprovalApproved,
				Reason:        "provider 500",
				NextAttemptAt: next,
			},
		}
		s.order = append(s.order, id)
	}
	s.conversations["conv-1"] = &domain.Conversation{
		ID: "conv-1", TenantID: "tenant-a",
		Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet61/62/65-D canonical fixture
	}
	seed("deferred-future", &future)
	seed("deferred-past", &past)
	seed("deferred-none", nil)

	stamp := ClaimStamp{
		Owner: "go:p51", LeaseUntil: time.Now().Add(2 * time.Minute),
		Actor:         domain.SendActor{Kind: domain.ActorStaff},
		ApprovalState: domain.ApprovalApproved,
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "deferred-future", stamp); err != nil ||
		outcome != ClaimDeferred {
		t.Fatalf("future claim = %v %v, want deferred", outcome, err)
	}
	if got := s.messages["deferred-future"]; got.Status != domain.StatusQueued ||
		got.Attempts != 2 || got.Send.ClaimOwner != "" ||
		got.Send.NextAttemptAt == nil || !got.Send.NextAttemptAt.Equal(future) ||
		got.Send.Reason != "provider 500" {
		t.Fatalf("deferred row after = %+v stamp %+v", got, got.Send)
	}
	for _, id := range []string{"deferred-past", "deferred-none"} {
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id, stamp); err != nil ||
			outcome != ClaimWon {
			t.Fatalf("%s claim = %v %v, want claimed", id, outcome, err)
		}
		if s.messages[id].Send.NextAttemptAt != nil {
			t.Fatalf("%s stamp nextAttemptAt not cleared: %+v", id, s.messages[id].Send)
		}
	}
}

func TestPostgresClaimDeferredGate(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, deferredID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	pastID := seedQueuedExtra(t, s, c.TenantA, convID, "client-past")
	adminAge(t, c, c.TenantA, deferredID, 900, 2, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, pastID, 900, 2, "QUEUED", "OUTBOUND")
	future := time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)
	past := time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano)
	adminSetSendStamp(t, c, c.TenantA, deferredID,
		fmt.Sprintf(`{"actor":{"kind":"staff"},"approvalState":"approved","reason":"provider 500","nextAttemptAt":%q}`, future))
	adminSetSendStamp(t, c, c.TenantA, pastID,
		fmt.Sprintf(`{"actor":{"kind":"staff"},"approvalState":"approved","reason":"provider 500","nextAttemptAt":%q}`, past))

	// Sweep agrees: deferred not relayed, past relayed.
	rows, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, 100)
	if err != nil || len(rows) != 1 || rows[0].ID != pastID {
		t.Fatalf("stuck rows = %+v %v, want past only", rows, err)
	}

	// 16 parallel claims on the deferred row -> 0 winners,
	// all deferred; stamp/attempts untouched.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, deferredID,
				claimStamp(fmt.Sprintf("go:p51-early-%d", i)))
			if err != nil {
				t.Errorf("deferred claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	for _, o := range outcomes {
		if o != ClaimDeferred {
			t.Fatalf("deferred outcomes = %v, want all deferred", outcomes)
		}
	}
	stamp, status := rawSendStamp(t, c, c.TenantA, deferredID)
	if status != "QUEUED" || stamp["claimOwner"] != nil ||
		string(stamp["nextAttemptAt"]) != fmt.Sprintf("%q", future) {
		t.Fatalf("deferred row after = %s stamp %v", status, stamp)
	}

	// 16 parallel claims on the past row -> 1 winner.
	outcomes = make([]ClaimOutcome, 16)
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, pastID,
				claimStamp(fmt.Sprintf("go:p51-past-%d", i)))
			if err != nil {
				t.Errorf("past claim %d: %v", i, err)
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
		t.Fatalf("past race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
}
