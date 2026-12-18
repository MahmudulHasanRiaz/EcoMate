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

// Packet59-D malformed-createdAt sweep fence (Node
// parity, flag OFF, Go 0 live): the D4 sweep keyed
// only on createdAt < now-300s and cast
// extract(epoch ...)::int. An ancient createdAt
// overflowed that cast and poisoned StuckQueued for
// the whole tenant every tick; a far-future createdAt
// never aged past the stuck threshold and was counted
// nowhere — silent QUEUED forever if its enqueue was
// lost. CreatedAt beyond the 300s horizon in the
// future is malformed in effect and stuck-eligible
// (relay batch first), AgeSeconds saturates to
// [0, 2^31-1], counts use the identical predicate.
// In-horizon future (clock skew) unchanged.

func TestMemoryMalformedCreatedAt(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	seed := func(id string, ageSecs int64, attempts int, send *domain.SendStamp) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello", Status: domain.StatusQueued,
			Attempts:  attempts,
			CreatedAt: now.Add(-time.Duration(ageSecs) * time.Second),
			Send:      send,
		}
		s.order = append(s.order, id)
	}
	s.conversations["conv-1"] = &domain.Conversation{
		ID: "conv-1", TenantID: "tenant-a",
		Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet61/62/65-D canonical fixture
	}
	approved := func() *domain.SendStamp {
		return &domain.SendStamp{
			Actor:         domain.SendActor{Kind: domain.ActorStaff},
			ApprovalState: domain.ApprovalApproved,
		}
	}
	held := func() *domain.SendStamp {
		return &domain.SendStamp{
			Actor:         domain.SendActor{Kind: domain.ActorAI},
			ApprovalState: domain.ApprovalPending,
		}
	}
	const ancientAge = int64(4_000_000_000) // ~1899, epoch age > 2^31s
	seed("ancient", ancientAge, 0, approved())
	seed("future", -86_400, 0, approved())
	seed("normal", 600, 0, approved())
	seed("skew", -120, 0, approved())
	seed("fresh", 60, 0, approved())
	seed("future-exhausted", -86_400, SendMaxAttempts, approved())
	seed("future-held", -86_400, 0, held())
	seed("skew-exhausted", -120, SendMaxAttempts, approved())
	seed("ancient-exhausted", ancientAge, SendMaxAttempts, approved())

	rows, err := s.StuckQueued(ctx, "tenant-a", StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs := []string{"future", "ancient", "normal"}
	if len(rows) != len(wantIDs) {
		t.Fatalf("stuck = %+v, want ids %v", rows, wantIDs)
	}
	for i, id := range wantIDs {
		if rows[i].ID != id {
			t.Fatalf("stuck[%d] = %s, want %s (far-future first, then oldest)", i, rows[i].ID, id)
		}
	}
	if rows[0].AgeSeconds != 0 {
		t.Fatalf("future ageSeconds = %d, want 0 (floored)", rows[0].AgeSeconds)
	}
	if rows[1].AgeSeconds != maxStuckAgeSeconds {
		t.Fatalf("ancient ageSeconds = %d, want %d (saturated)", rows[1].AgeSeconds, maxStuckAgeSeconds)
	}
	if rows[2].AgeSeconds < 600 || rows[2].AgeSeconds >= 660 {
		t.Fatalf("normal ageSeconds = %d, want ~600", rows[2].AgeSeconds)
	}
	if n, err := s.StuckExhaustedCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 2 {
		t.Fatalf("exhausted = %d %v, want 2 (future+ancient, skew excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (future-held)", n, err)
	}

	// 16 parallel claims on future and ancient rows:
	// exactly 1 winner each, live lease fences markFailed.
	for _, id := range []string{"future", "ancient"} {
		outcomes := make([]ClaimOutcome, 16)
		var wg sync.WaitGroup
		for i := range outcomes {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				_, outcome, err := s.ClaimSend(ctx, "tenant-a", id,
					claimStamp(fmt.Sprintf("go:p59-w%d", i)))
				if err != nil {
					t.Errorf("race claim %s %d: %v", id, i, err)
				}
				outcomes[i] = outcome
			}(i)
		}
		wg.Wait()
		var wins, already int
		for _, o := range outcomes {
			switch o {
			case ClaimWon:
				wins++
			case ClaimAlreadyClaimed:
				already++
			}
		}
		if wins != 1 || already != 15 {
			t.Fatalf("%s race wins=%d already=%d, want 1/15", id, wins, already)
		}
		if applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "exhausted", false); err != nil || applied {
			t.Fatalf("markFailed leased %s = %v %v, want false", id, applied, err)
		}
	}
	rows, err = s.StuckQueued(ctx, "tenant-a", StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil || len(rows) != 1 || rows[0].ID != "normal" {
		t.Fatalf("stuck after claims = %+v %v, want [normal]", rows, err)
	}
}

func TestPostgresMalformedCreatedAt(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, ancientID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	futureID := seedQueuedExtra(t, s, c.TenantA, convID, "client-future")
	normalID := seedQueuedExtra(t, s, c.TenantA, convID, "client-normal")
	skewID := seedQueuedExtra(t, s, c.TenantA, convID, "client-skew")
	freshID := seedQueuedExtra(t, s, c.TenantA, convID, "client-fresh")
	futureExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-future-exhausted")
	futureHeldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-future-held")
	skewExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-skew-exhausted")
	ancientExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-ancient-exhausted")

	const ancientAge = 4_000_000_000
	adminAge(t, c, c.TenantA, ancientID, ancientAge, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, futureID, -86_400, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, normalID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, skewID, -120, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, freshID, 60, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, futureExhaustedID, -86_400, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, futureHeldID, -86_400, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, skewExhaustedID, -120, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, ancientExhaustedID, ancientAge, SendMaxAttempts, "QUEUED", "OUTBOUND")
	approvedStamp := `{"actor":{"kind":"staff"},"approvalState":"approved"}`
	heldStamp := `{"actor":{"kind":"ai"},"approvalState":"pending"}`
	for _, id := range []string{ancientID, futureID, normalID, skewID, freshID,
		futureExhaustedID, skewExhaustedID, ancientExhaustedID} {
		adminSetSendStamp(t, c, c.TenantA, id, approvedStamp)
	}
	adminSetSendStamp(t, c, c.TenantA, futureHeldID, heldStamp)

	rows, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs := []string{futureID, ancientID, normalID}
	if len(rows) != len(wantIDs) {
		t.Fatalf("stuck = %+v, want ids %v", rows, wantIDs)
	}
	for i, id := range wantIDs {
		if rows[i].ID != id {
			t.Fatalf("stuck[%d] = %s, want %s (far-future first, then oldest)", i, rows[i].ID, id)
		}
	}
	if rows[0].AgeSeconds != 0 {
		t.Fatalf("future ageSeconds = %d, want 0 (floored)", rows[0].AgeSeconds)
	}
	if rows[1].AgeSeconds != maxStuckAgeSeconds {
		t.Fatalf("ancient ageSeconds = %d, want %d (saturated)", rows[1].AgeSeconds, maxStuckAgeSeconds)
	}
	if rows[2].AgeSeconds < 600 || rows[2].AgeSeconds >= 660 {
		t.Fatalf("normal ageSeconds = %d, want ~600", rows[2].AgeSeconds)
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 2 {
		t.Fatalf("exhausted = %d %v, want 2 (future+ancient, skew excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (future-held)", n, err)
	}

	for _, id := range []string{futureID, ancientID} {
		outcomes := make([]ClaimOutcome, 16)
		var wg sync.WaitGroup
		for i := range outcomes {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				_, outcome, err := s.ClaimSend(ctx, c.TenantA, id,
					claimStamp(fmt.Sprintf("go:p59-w%d", i)))
				if err != nil {
					t.Errorf("race claim %s %d: %v", id, i, err)
				}
				outcomes[i] = outcome
			}(i)
		}
		wg.Wait()
		var wins, already int
		for _, o := range outcomes {
			switch o {
			case ClaimWon:
				wins++
			case ClaimAlreadyClaimed:
				already++
			}
		}
		if wins != 1 || already != 15 {
			t.Fatalf("%s race wins=%d already=%d, want 1/15", id, wins, already)
		}
		if applied, err := s.MarkSendFailed(ctx, c.TenantA, id, "exhausted", false); err != nil || applied {
			t.Fatalf("markFailed leased %s = %v %v, want false", id, applied, err)
		}
	}
	rows, err = s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil || len(rows) != 1 || rows[0].ID != normalID {
		t.Fatalf("stuck after claims = %+v %v, want [normal]", rows, err)
	}
}
