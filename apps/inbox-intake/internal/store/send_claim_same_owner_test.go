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

// Packet53-D same-owner live-lease claim fence (Node
// claimSend parity, flag OFF, Go 0 live): the live-lease
// check exempted the SAME owner, so parallel claims under
// one owner string all won. Node mints a per-attempt
// owner, but the Go worker owner is process-wide — a
// duplicate job copy on the same process (sweep force
// re-enqueue racing the original, queue redelivery)
// re-claimed its own live lease and both copies sent to
// the provider. Now a live lease refuses every claim,
// same owner included: no stamp write (lease not
// extended), no attempt burn. Expiry/release reclaim as
// before; lease renewal is RecordSendPart.

func TestMemoryClaimSameOwnerLiveLease(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	future := now.Add(time.Minute)
	past := now.Add(-time.Minute)
	seed := func(id string, owner string, until *time.Time) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello",
			Status: domain.StatusQueued, CreatedAt: now,
			Attempts: 1,
			Send: &domain.SendStamp{
				Actor:         domain.SendActor{Kind: domain.ActorStaff},
				ApprovalState: domain.ApprovalApproved,
				ClaimOwner:    owner,
				ClaimUntil:    until,
			},
		}
		s.order = append(s.order, id)
	}
	s.conversations["conv-1"] = &domain.Conversation{
		ID: "conv-1", TenantID: "tenant-a",
		Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet61/62/65-D canonical fixture
	}
	seed("live-same", "go:p53", &future)
	seed("live-foreign", "go:other", &future)
	seed("expired-same", "go:p53", &past)
	seed("no-lease", "go:p53", nil)

	stamp := ClaimStamp{
		Owner: "go:p53", LeaseUntil: time.Now().Add(2 * time.Minute),
		Actor:         domain.SendActor{Kind: domain.ActorStaff},
		ApprovalState: domain.ApprovalApproved,
	}
	for _, id := range []string{"live-same", "live-foreign"} {
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id, stamp); err != nil ||
			outcome != ClaimAlreadyClaimed {
			t.Fatalf("%s claim = %v %v, want already_claimed", id, outcome, err)
		}
		got := s.messages[id]
		if got.Attempts != 1 || got.Send.ClaimUntil == nil ||
			!got.Send.ClaimUntil.Equal(future) {
			t.Fatalf("%s row after = attempts %d stamp %+v, want untouched",
				id, got.Attempts, got.Send)
		}
	}
	for _, id := range []string{"expired-same", "no-lease"} {
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id, stamp); err != nil ||
			outcome != ClaimWon {
			t.Fatalf("%s claim = %v %v, want claimed", id, outcome, err)
		}
	}

	// 16 parallel claims under ONE owner -> exactly 1
	// winner (pre-fix all 16 won, serialized by the mutex).
	seed("race-same", "", nil)
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "race-same", stamp)
			if err != nil {
				t.Errorf("race claim %d: %v", i, err)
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
		t.Fatalf("same-owner race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
}

func TestPostgresClaimSameOwnerLiveLease(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, liveID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	raceID := seedQueuedExtra(t, s, c.TenantA, convID, "client-race-same")
	expiredID := seedQueuedExtra(t, s, c.TenantA, convID, "client-expired-same")
	adminAge(t, c, c.TenantA, liveID, 900, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, raceID, 900, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, expiredID, 900, 1, "QUEUED", "OUTBOUND")

	// First claim wins; the SAME owner re-claiming its
	// live lease is refused and the lease is not extended.
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, liveID, claimStamp("go:p53")); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("first claim = %v %v, want claimed", outcome, err)
	}
	before, status := rawSendStamp(t, c, c.TenantA, liveID)
	if status != "QUEUED" || string(before["claimOwner"]) != `"go:p53"` {
		t.Fatalf("stamp after claim = %s %v", status, before)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, liveID, claimStamp("go:p53")); err != nil ||
		outcome != ClaimAlreadyClaimed {
		t.Fatalf("same-owner re-claim = %v %v, want already_claimed", outcome, err)
	}
	after, _ := rawSendStamp(t, c, c.TenantA, liveID)
	if string(after["claimUntil"]) != string(before["claimUntil"]) ||
		string(after["updatedAt"]) != string(before["updatedAt"]) {
		t.Fatalf("lease extended by refused re-claim: before %v after %v", before, after)
	}

	// Release frees the row: the same owner may claim the
	// next attempt (retry path unchanged).
	if err := s.ReleaseSendForRetry(ctx, c.TenantA, liveID, "go:p53", "boom",
		time.Now().Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, liveID, claimStamp("go:p53")); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("claim after release = %v %v, want claimed", outcome, err)
	}

	// Expired lease under the same owner is reclaimable.
	past := time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano)
	adminSetSendStamp(t, c, c.TenantA, expiredID,
		fmt.Sprintf(`{"actor":{"kind":"staff"},"approvalState":"approved","claimOwner":"go:p53","claimUntil":%q}`, past))
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, expiredID, claimStamp("go:p53")); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("expired same-owner claim = %v %v, want claimed", outcome, err)
	}

	// 16 parallel claims under ONE owner -> exactly 1
	// winner (pre-fix all 16 won under the row lock).
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, raceID, claimStamp("go:p53-race"))
			if err != nil {
				t.Errorf("race claim %d: %v", i, err)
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
		t.Fatalf("same-owner race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
}
