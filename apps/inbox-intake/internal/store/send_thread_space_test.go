package store

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// Packet63-D whitespace-thread conversation fence (Node
// parity, flag OFF, Go 0 live): Packet62-D required a
// non-whitespace character in externalThreadId, but a
// padded/internal-whitespace id (' thread-1 ',
// 'thread 1') still claimed — no canonical recipient
// contains whitespace, so the sender used a padded
// RecipientID (provider error, attempts burned), Node
// WEBSITE marked SENT to no visitor, and the sweep
// relayed such rows every tick (bounded-batch
// starvation) with both alert counts including them.
// Canonical: externalThreadId non-empty with no POSIX
// [:space:] anywhere (identical Go/Node/SQL). Claim
// refuses ClaimNotQueued (cross-tenant:
// ClaimNotFound), no stamp/attempt burn; sweep relay +
// both counts exclude; MarkSendFailed flips FAILED even
// when held/deferred, still refused under a live
// claim; owner-fenced complete unchanged. Postgres leg
// shares validSendConversationSQL with the Packet62-D
// PG test schema (regex tightened identically).

func TestMemoryWhitespaceThreadQueued(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	conv := func(id, tenant, thread string) {
		s.conversations[id] = &domain.Conversation{
			ID: id, TenantID: tenant, Channel: domain.ChannelWhatsApp,
			ExternalThreadID: thread, ConnectionID: "conn-1", // Packet65-D canonical fixture
		}
	}
	conv("conv-bad", "tenant-a", " thread-1 ")
	conv("conv-bad-exhausted", "tenant-a", "thread 1")
	conv("conv-bad-held", "tenant-a", "\tthread-1\n")
	conv("conv-bad-deferred", "tenant-a", "thread\r1")
	conv("conv-bad-live", "tenant-a", "thread-1 ")
	conv("conv-normal", "tenant-a", "thread-1")
	conv("conv-xtenant", "tenant-b", " thread-1")
	seed := func(id, convID string, attempts int, send *domain.SendStamp) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: convID,
			Direction: domain.DirectionOutbound, Body: "hello", Status: domain.StatusQueued,
			Attempts:  attempts,
			CreatedAt: now.Add(-600 * time.Second),
			Send:      send,
		}
		s.order = append(s.order, id)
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
	deferred := func() *domain.SendStamp {
		st := approved()
		next := now.Add(time.Minute)
		st.NextAttemptAt = &next
		return st
	}
	liveClaim := func() *domain.SendStamp {
		st := approved()
		until := now.Add(time.Minute)
		st.ClaimOwner = "go:live-owner"
		st.ClaimUntil = &until
		return st
	}
	seed("bad", "conv-bad", 0, approved())
	seed("bad-exhausted", "conv-bad-exhausted", SendMaxAttempts, approved())
	seed("bad-held", "conv-bad-held", 0, held())
	seed("bad-deferred", "conv-bad-deferred", 0, deferred())
	seed("bad-live", "conv-bad-live", 0, liveClaim())
	seed("normal", "conv-normal", 0, approved())
	seed("normal-exhausted", "conv-normal", SendMaxAttempts, approved())
	seed("normal-held", "conv-normal", 0, held())
	seed("xtenant", "conv-xtenant", 0, approved())
	seed("orphan", "conv-missing", 0, approved())

	rows, err := s.StuckQueued(ctx, "tenant-a", StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil || len(rows) != 1 || rows[0].ID != "normal" {
		t.Fatalf("stuck = %+v %v, want [normal] only", rows, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1 (whitespace-thread excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (whitespace-thread excluded)", n, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "xtenant",
		claimStamp("go:p63-x")); err != nil || outcome != ClaimNotFound {
		t.Fatalf("xtenant claim = %s %v, want not_found", outcome, err)
	}

	// 16 parallel claims on the whitespace-thread row: 0 winners.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "bad",
				claimStamp(fmt.Sprintf("go:p63-w%d", i)))
			if err != nil {
				t.Errorf("bad race claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	for _, o := range outcomes {
		if o != ClaimNotQueued {
			t.Fatalf("bad claim outcome = %s, want not_queued (0 winners)", o)
		}
	}
	if m := s.messages["bad"]; m.Attempts != 0 || m.Send.ClaimOwner != "" {
		t.Fatalf("bad row mutated: attempts=%d owner=%q", m.Attempts, m.Send.ClaimOwner)
	}

	// 16 parallel claims on the normal row: 1 winner.
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "normal",
				claimStamp(fmt.Sprintf("go:p63-n%d", i)))
			if err != nil {
				t.Errorf("normal race claim %d: %v", i, err)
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
		t.Fatalf("normal race wins=%d already=%d, want 1/15", wins, already)
	}

	// MarkSendFailed: whitespace thread trumps held/deferred/
	// exhausted; cross-tenant/orphan flip too; live
	// claim still fences; owner complete unchanged;
	// normal held still refused.
	for _, id := range []string{"bad-held", "bad-deferred", "bad-exhausted", "bad", "xtenant", "orphan"} {
		if applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "whitespace thread", false); err != nil || !applied {
			t.Fatalf("markFailed %s = %v %v, want true", id, applied, err)
		}
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "bad-live", "whitespace thread", false); err != nil || applied {
		t.Fatalf("markFailed bad-live = %v %v, want false (live claim)", applied, err)
	}
	if _, applied, err := s.CompleteSend(ctx, "tenant-a", "bad-live", "go:live-owner", "ext-1"); err != nil || !applied {
		t.Fatalf("owner complete bad-live = %v %v, want true", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "normal-held", "x", false); err != nil || applied {
		t.Fatalf("markFailed normal-held = %v %v, want false", applied, err)
	}
}

// adminSeedConversationThread inserts a canonical-channel
// conversation with an arbitrary (possibly empty)
// externalThreadId.
