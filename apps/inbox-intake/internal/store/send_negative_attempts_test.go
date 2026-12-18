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

// Packet58-D negative-attempts budget fence (Node
// parity, flag OFF, Go 0 live): Packet50-D gated
// attempts >= SendMaxAttempts, but malformed negative
// attempts read as budget remaining — claim won,
// release incremented toward zero, attempts=-100
// granted ~105 provider sends, sweep relayed it
// recoverable. Outside [0, SendMaxAttempts) is
// exhausted in effect: claim ClaimExhausted, sweep
// excludes, exhausted count includes (held negative
// counts exhausted only), ownerless markFailed still
// flips terminal. In-range attempts unchanged.

func TestMemoryNegativeAttempts(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	seed := func(id string, attempts int, send *domain.SendStamp) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello", Status: domain.StatusQueued,
			Attempts:  attempts,
			CreatedAt: now.Add(-600 * time.Second),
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
	seed("neg", -100, approved())
	seed("neg-held", -1, held())
	seed("neg-mf", -5, approved())
	seed("zero", 0, approved())
	seed("four", SendMaxAttempts-1, approved())
	seed("five", SendMaxAttempts, approved())
	seed("held-normal", 0, held())

	rows, err := s.StuckQueued(ctx, "tenant-a", StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, r := range rows {
		got[r.ID] = true
	}
	for _, id := range []string{"zero", "four"} {
		if !got[id] {
			t.Fatalf("stuck %v missing %s (in-range must be sweepable)", got, id)
		}
	}
	for _, id := range []string{"neg", "neg-held", "neg-mf", "five", "held-normal"} {
		if got[id] {
			t.Fatalf("stuck %v must exclude %s", got, id)
		}
	}
	if n, err := s.StuckExhaustedCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 4 {
		t.Fatalf("exhausted = %d %v, want 4 (neg+neg-held+neg-mf+five)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (held-normal only)", n, err)
	}

	// 16 parallel claims: negative -> 0 winners, all
	// exhausted; zero -> exactly 1 winner.
	race := func(id string) (wins, already, exhausted int) {
		outcomes := make([]ClaimOutcome, 16)
		var wg sync.WaitGroup
		for i := range outcomes {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				_, outcome, err := s.ClaimSend(ctx, "tenant-a", id,
					claimStamp(fmt.Sprintf("go:p58-w%d", i)))
				if err != nil {
					t.Errorf("race claim %s %d: %v", id, i, err)
				}
				outcomes[i] = outcome
			}(i)
		}
		wg.Wait()
		for _, o := range outcomes {
			switch o {
			case ClaimWon:
				wins++
			case ClaimAlreadyClaimed:
				already++
			case ClaimExhausted:
				exhausted++
			}
		}
		return wins, already, exhausted
	}
	if w, a, e := race("neg"); w != 0 || a != 0 || e != 16 {
		t.Fatalf("neg race wins=%d already=%d exhausted=%d, want 0/0/16", w, a, e)
	}
	if s.messages["neg"].Attempts != -100 {
		t.Fatalf("neg attempts = %d, want -100 untouched", s.messages["neg"].Attempts)
	}
	if w, a, e := race("zero"); w != 1 || a != 15 || e != 0 {
		t.Fatalf("zero race wins=%d already=%d exhausted=%d, want 1/15/0", w, a, e)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "four",
		claimStamp("go:p58")); err != nil || outcome != ClaimWon {
		t.Fatalf("four claim = %v %v, want claimed", outcome, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "five",
		claimStamp("go:p58")); err != nil || outcome != ClaimExhausted {
		t.Fatalf("five claim = %v %v, want exhausted", outcome, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "neg-held",
		claimStamp("go:p58")); err != nil || outcome != ClaimHeldApproval {
		t.Fatalf("neg-held claim = %v %v, want held_approval", outcome, err)
	}
	for id, want := range map[string]bool{"neg-mf": true, "zero": false} {
		applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "exhausted", false)
		if err != nil || applied != want {
			t.Fatalf("markFailed %s = %v %v, want %v", id, applied, err, want)
		}
	}
}

func TestPostgresNegativeAttempts(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, negID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	negHeldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-neg-held")
	negMFID := seedQueuedExtra(t, s, c.TenantA, convID, "client-neg-mf")
	zeroID := seedQueuedExtra(t, s, c.TenantA, convID, "client-zero")
	fourID := seedQueuedExtra(t, s, c.TenantA, convID, "client-four")
	fiveID := seedQueuedExtra(t, s, c.TenantA, convID, "client-five")
	heldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-held-normal")

	age := func(id string, attempts int) {
		adminAge(t, c, c.TenantA, id, 600, attempts, "QUEUED", "OUTBOUND")
	}
	age(negID, -100)
	age(negHeldID, -1)
	age(negMFID, -5)
	age(zeroID, 0)
	age(fourID, SendMaxAttempts-1)
	age(fiveID, SendMaxAttempts)
	age(heldID, 0)
	approvedStamp := `{"actor":{"kind":"staff"},"approvalState":"approved"}`
	heldStamp := `{"actor":{"kind":"ai"},"approvalState":"pending"}`
	for _, id := range []string{negID, negMFID, zeroID, fourID, fiveID} {
		adminSetSendStamp(t, c, c.TenantA, id, approvedStamp)
	}
	for _, id := range []string{negHeldID, heldID} {
		adminSetSendStamp(t, c, c.TenantA, id, heldStamp)
	}

	rows, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, r := range rows {
		got[r.ID] = true
	}
	for _, id := range []string{zeroID, fourID} {
		if !got[id] {
			t.Fatalf("stuck %v missing %s (in-range must be sweepable)", got, id)
		}
	}
	for _, id := range []string{negID, negHeldID, negMFID, fiveID, heldID} {
		if got[id] {
			t.Fatalf("stuck %v must exclude %s", got, id)
		}
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 4 {
		t.Fatalf("exhausted = %d %v, want 4", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1", n, err)
	}

	race := func(id string) (wins, already, exhausted int) {
		outcomes := make([]ClaimOutcome, 16)
		var wg sync.WaitGroup
		for i := range outcomes {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				_, outcome, err := s.ClaimSend(ctx, c.TenantA, id,
					claimStamp(fmt.Sprintf("go:p58-w%d", i)))
				if err != nil {
					t.Errorf("race claim %s %d: %v", id, i, err)
				}
				outcomes[i] = outcome
			}(i)
		}
		wg.Wait()
		for _, o := range outcomes {
			switch o {
			case ClaimWon:
				wins++
			case ClaimAlreadyClaimed:
				already++
			case ClaimExhausted:
				exhausted++
			}
		}
		return wins, already, exhausted
	}
	if w, a, e := race(negID); w != 0 || a != 0 || e != 16 {
		t.Fatalf("neg race wins=%d already=%d exhausted=%d, want 0/0/16", w, a, e)
	}
	if w, a, e := race(zeroID); w != 1 || a != 15 || e != 0 {
		t.Fatalf("zero race wins=%d already=%d exhausted=%d, want 1/15/0", w, a, e)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, fourID,
		claimStamp("go:p58")); err != nil || outcome != ClaimWon {
		t.Fatalf("four claim = %v %v, want claimed", outcome, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, fiveID,
		claimStamp("go:p58")); err != nil || outcome != ClaimExhausted {
		t.Fatalf("five claim = %v %v, want exhausted", outcome, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, negHeldID,
		claimStamp("go:p58")); err != nil || outcome != ClaimHeldApproval {
		t.Fatalf("neg-held claim = %v %v, want held_approval", outcome, err)
	}
	for id, want := range map[string]bool{negMFID: true, zeroID: false} {
		applied, err := s.MarkSendFailed(ctx, c.TenantA, id, "exhausted", false)
		if err != nil || applied != want {
			t.Fatalf("markFailed %s = %v %v, want %v", id, applied, err, want)
		}
	}
}
