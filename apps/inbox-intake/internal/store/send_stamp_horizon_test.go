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

// Packet57-D far-future stamp-time horizon fence (Node
// parity, flag OFF, Go 0 live): Packet55-D bounded the
// lease duration at write, but a stamp already on the
// row with claimUntil far in the future read as a live
// lease forever — claim refused, sweep and both counts
// excluded it, markFailed refused (silent QUEUED
// forever); a far-future nextAttemptAt deferred
// forever, counted nowhere. Beyond StampTimeHorizon a
// stamp time is malformed in effect: not live, not
// deferred. In-horizon stamps behave exactly as before.

func TestMemoryStampTimeHorizon(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	far := now.Add(24 * time.Hour)
	near := now.Add(time.Minute)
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
	farLease := approved()
	farLease.ClaimOwner, farLease.ClaimUntil = "go:old", &far
	seed("far-lease", 1, farLease)
	farDeferred := approved()
	farDeferred.NextAttemptAt = &far
	seed("far-deferred", 1, farDeferred)
	nearLease := approved()
	nearLease.ClaimOwner, nearLease.ClaimUntil = "go:live", &near
	seed("near-lease", 1, nearLease)
	nearDeferred := approved()
	nearDeferred.NextAttemptAt = &near
	seed("near-deferred", 1, nearDeferred)
	farExhausted := approved()
	farExhausted.ClaimOwner, farExhausted.ClaimUntil = "go:old", &far
	seed("far-exhausted", SendMaxAttempts, farExhausted)
	farHeld := &domain.SendStamp{
		Actor:         domain.SendActor{Kind: domain.ActorAI},
		ApprovalState: domain.ApprovalPending,
		ClaimOwner:    "go:old", ClaimUntil: &far,
	}
	seed("far-held", 0, farHeld)
	farLeaseMF := approved()
	farLeaseMF.ClaimOwner, farLeaseMF.ClaimUntil = "go:old", &far
	seed("far-lease-mf", 1, farLeaseMF)
	farDeferredMF := approved()
	farDeferredMF.NextAttemptAt = &far
	seed("far-deferred-mf", 1, farDeferredMF)

	rows, err := s.StuckQueued(ctx, "tenant-a", StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, r := range rows {
		got[r.ID] = true
	}
	for _, id := range []string{"far-lease", "far-deferred", "far-lease-mf", "far-deferred-mf"} {
		if !got[id] {
			t.Fatalf("stuck %v missing %s (beyond-horizon stamp must be sweepable)", got, id)
		}
	}
	for _, id := range []string{"near-lease", "near-deferred", "far-exhausted", "far-held"} {
		if got[id] {
			t.Fatalf("stuck %v must exclude %s", got, id)
		}
	}
	if n, err := s.StuckExhaustedCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1 (far-lease exhausted counted)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (far-lease held counted)", n, err)
	}

	// 16 parallel claims on the far-lease row -> 1 winner.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "far-lease",
				claimStamp(fmt.Sprintf("go:p57-w%d", i)))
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
		t.Fatalf("race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "far-deferred",
		claimStamp("go:p57")); err != nil || outcome != ClaimWon {
		t.Fatalf("far-deferred claim = %v %v, want claimed", outcome, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "near-lease",
		claimStamp("go:p57")); err != nil || outcome != ClaimAlreadyClaimed {
		t.Fatalf("near-lease claim = %v %v, want already_claimed", outcome, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "near-deferred",
		claimStamp("go:p57")); err != nil || outcome != ClaimDeferred {
		t.Fatalf("near-deferred claim = %v %v, want deferred", outcome, err)
	}
	for id, want := range map[string]bool{
		"far-lease-mf": true, "far-deferred-mf": true, "near-lease": false,
	} {
		applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "exhausted", false)
		if err != nil || applied != want {
			t.Fatalf("markFailed %s = %v %v, want %v", id, applied, err, want)
		}
	}
}

func TestPostgresStampTimeHorizon(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, farLeaseID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	farDeferredID := seedQueuedExtra(t, s, c.TenantA, convID, "client-far-deferred")
	nearLeaseID := seedQueuedExtra(t, s, c.TenantA, convID, "client-near-lease")
	nearDeferredID := seedQueuedExtra(t, s, c.TenantA, convID, "client-near-deferred")
	farExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-far-exhausted")
	farHeldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-far-held")
	farLeaseMFID := seedQueuedExtra(t, s, c.TenantA, convID, "client-far-lease-mf")
	farDeferredMFID := seedQueuedExtra(t, s, c.TenantA, convID, "client-far-deferred-mf")

	far := time.Now().UTC().Add(24 * time.Hour).Format(time.RFC3339)
	near := time.Now().UTC().Add(time.Minute).Format(time.RFC3339)
	age := func(id string, attempts int) {
		adminAge(t, c, c.TenantA, id, 600, attempts, "QUEUED", "OUTBOUND")
	}
	age(farLeaseID, 1)
	age(farDeferredID, 1)
	age(nearLeaseID, 1)
	age(nearDeferredID, 1)
	age(farExhaustedID, SendMaxAttempts)
	age(farHeldID, 0)
	age(farLeaseMFID, 1)
	age(farDeferredMFID, 1)
	leaseStamp := func(owner, until string) string {
		return fmt.Sprintf(`{"actor":{"kind":"staff"},"approvalState":"approved",`+
			`"claimOwner":%q,"claimUntil":%q}`, owner, until)
	}
	deferStamp := func(until string) string {
		return fmt.Sprintf(`{"actor":{"kind":"staff"},"approvalState":"approved",`+
			`"nextAttemptAt":%q}`, until)
	}
	adminSetSendStamp(t, c, c.TenantA, farLeaseID, leaseStamp("go:old", far))
	adminSetSendStamp(t, c, c.TenantA, farDeferredID, deferStamp(far))
	adminSetSendStamp(t, c, c.TenantA, nearLeaseID, leaseStamp("go:live", near))
	adminSetSendStamp(t, c, c.TenantA, nearDeferredID, deferStamp(near))
	adminSetSendStamp(t, c, c.TenantA, farExhaustedID, leaseStamp("go:old", far))
	adminSetSendStamp(t, c, c.TenantA, farHeldID,
		fmt.Sprintf(`{"actor":{"kind":"ai"},"approvalState":"pending",`+
			`"claimOwner":"go:old","claimUntil":%q}`, far))
	adminSetSendStamp(t, c, c.TenantA, farLeaseMFID, leaseStamp("go:old", far))
	adminSetSendStamp(t, c, c.TenantA, farDeferredMFID, deferStamp(far))

	rows, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, r := range rows {
		got[r.ID] = true
	}
	for _, id := range []string{farLeaseID, farDeferredID, farLeaseMFID, farDeferredMFID} {
		if !got[id] {
			t.Fatalf("stuck %v missing %s (beyond-horizon stamp must be sweepable)", got, id)
		}
	}
	for _, id := range []string{nearLeaseID, nearDeferredID, farExhaustedID, farHeldID} {
		if got[id] {
			t.Fatalf("stuck %v must exclude %s", got, id)
		}
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1", n, err)
	}

	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, farLeaseID,
				claimStamp(fmt.Sprintf("go:p57-w%d", i)))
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
		t.Fatalf("race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, farDeferredID,
		claimStamp("go:p57")); err != nil || outcome != ClaimWon {
		t.Fatalf("far-deferred claim = %v %v, want claimed", outcome, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, nearLeaseID,
		claimStamp("go:p57")); err != nil || outcome != ClaimAlreadyClaimed {
		t.Fatalf("near-lease claim = %v %v, want already_claimed", outcome, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, nearDeferredID,
		claimStamp("go:p57")); err != nil || outcome != ClaimDeferred {
		t.Fatalf("near-deferred claim = %v %v, want deferred", outcome, err)
	}
	for id, want := range map[string]bool{
		farLeaseMFID: true, farDeferredMFID: true, nearLeaseID: false,
	} {
		applied, err := s.MarkSendFailed(ctx, c.TenantA, id, "exhausted", false)
		if err != nil || applied != want {
			t.Fatalf("markFailed %s = %v %v, want %v", id, applied, err, want)
		}
	}
}
