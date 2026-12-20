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

// Packet55-D lease-duration bound fence (Node claimSend
// parity, flag OFF, Go 0 live): Packet54-D clamped a
// non-positive lease, but a tiny positive LeaseUntil
// (now+1ms) stamped a fence that expired before the
// winner reached the provider — the next parallel copy
// reclaimed and both sent — and a huge LeaseUntil
// (misconfigured ClaimLease) wedged a crashed owner's
// row beyond claim/sweep/markFailed recovery (all refuse
// a live lease, sweep counts exclude it: silent QUEUED
// forever). D1 fixed the lease at 120s extended per
// part, so the stamped duration is now exactly that
// whatever the caller hands in (claim + part-progress
// extension, memory + Postgres).

func TestMemoryClaimLeaseBound(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	seed := func(id string) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello",
			Status: domain.StatusQueued, CreatedAt: now,
			Attempts: 1,
		}
		s.order = append(s.order, id)
	}
	s.conversations["conv-1"] = &domain.Conversation{
		ID: "conv-1", TenantID: "tenant-a",
		Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet61/62/65-D canonical fixture
	}
	for _, id := range []string{"lease-tiny", "lease-huge", "race-tiny", "race-huge"} {
		seed(id)
	}
	stamp := func(owner string, leaseUntil time.Time) ClaimStamp {
		return ClaimStamp{
			Owner: owner, LeaseUntil: leaseUntil,
			Actor:         domain.SendActor{Kind: domain.ActorStaff},
			ApprovalState: domain.ApprovalApproved,
		}
	}
	// Tiny/huge LeaseUntil stamps exactly the D1 lease;
	// the duplicate is fenced (tiny pre-fix had already
	// expired, so it also claimed and both sent).
	for id, leaseUntil := range map[string]time.Time{
		"lease-tiny": time.Now().Add(time.Millisecond),
		"lease-huge": time.Now().Add(24 * time.Hour),
	} {
		before := time.Now()
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id,
			stamp("go:p55", leaseUntil)); err != nil || outcome != ClaimWon {
			t.Fatalf("%s claim = %v %v, want claimed", id, outcome, err)
		}
		until := s.messages[id].Send.ClaimUntil
		if until == nil || until.Sub(before) < 100*time.Second ||
			until.Sub(before) > 140*time.Second {
			t.Fatalf("%s claimUntil = %v, want ~120s future", id, until)
		}
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id,
			stamp("go:other", time.Now().Add(2*time.Minute))); err != nil ||
			outcome != ClaimAlreadyClaimed {
			t.Fatalf("%s duplicate = %v %v, want already_claimed", id, outcome, err)
		}
	}
	// Part-progress extension bounds identically.
	for _, leaseUntil := range []time.Time{
		time.Now().Add(time.Millisecond),
		time.Now().Add(24 * time.Hour),
	} {
		before := time.Now()
		if err := s.RecordSendPart(ctx, "tenant-a", "lease-tiny", "go:p55",
			0, "e0", leaseUntil); err != nil {
			t.Fatal(err)
		}
		until := s.messages["lease-tiny"].Send.ClaimUntil
		if until == nil || until.Sub(before) < 100*time.Second ||
			until.Sub(before) > 140*time.Second {
			t.Fatalf("extended claimUntil = %v, want ~120s future", until)
		}
	}
	// 16 parallel tiny-lease claims -> exactly 1 winner;
	// huge likewise.
	for _, race := range []struct {
		id         string
		leaseUntil time.Time
	}{
		{"race-tiny", time.Now().Add(time.Millisecond)},
		{"race-huge", time.Now().Add(24 * time.Hour)},
	} {
		outcomes := make([]ClaimOutcome, 16)
		var wg sync.WaitGroup
		for i := range outcomes {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				_, outcome, err := s.ClaimSend(ctx, "tenant-a", race.id,
					stamp(fmt.Sprintf("go:p55-w%d", i), race.leaseUntil))
				if err != nil {
					t.Errorf("%s race claim %d: %v", race.id, i, err)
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
			t.Fatalf("%s race wins=%d already=%d outcomes=%v", race.id, wins, already, outcomes)
		}
		if got := s.messages[race.id]; got.Attempts != 1 {
			t.Fatalf("%s attempts = %d, want 1 (no burn)", race.id, got.Attempts)
		}
	}
}

func TestPostgresClaimLeaseBound(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, liveID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	hugeID := seedQueuedExtra(t, s, c.TenantA, convID, "client-lease-huge")
	raceID := seedQueuedExtra(t, s, c.TenantA, convID, "client-race-tiny-lease")
	for _, id := range []string{liveID, hugeID, raceID} {
		adminAge(t, c, c.TenantA, id, 900, 1, "QUEUED", "OUTBOUND")
	}
	assertD1 := func(id string, before time.Time) {
		t.Helper()
		stamp, status := rawSendStamp(t, c, c.TenantA, id)
		if status != "QUEUED" {
			t.Fatalf("%s status = %s, want QUEUED", id, status)
		}
		var until time.Time
		if err := until.UnmarshalJSON(stamp["claimUntil"]); err != nil {
			t.Fatalf("%s claimUntil %s: %v", id, stamp["claimUntil"], err)
		}
		if d := until.Sub(before); d < 100*time.Second || d > 140*time.Second {
			t.Fatalf("%s claimUntil in %v, want ~120s", id, d)
		}
	}
	// Tiny LeaseUntil stamps the D1 lease on the DB clock;
	// duplicate fenced. Extension bounds tiny/huge too.
	tiny := claimStamp("go:p55")
	tiny.LeaseUntil = time.Now().Add(time.Millisecond)
	before := time.Now()
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, liveID, tiny); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("tiny-lease claim = %v %v, want claimed", outcome, err)
	}
	assertD1(liveID, before)
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, liveID,
		claimStamp("go:other")); err != nil || outcome != ClaimAlreadyClaimed {
		t.Fatalf("duplicate after tiny-lease = %v %v, want already_claimed", outcome, err)
	}
	for _, leaseUntil := range []time.Time{
		time.Now().Add(time.Millisecond),
		time.Now().Add(24 * time.Hour),
	} {
		before = time.Now()
		if err := s.RecordSendPart(ctx, c.TenantA, liveID, "go:p55", 0, "e0",
			leaseUntil); err != nil {
			t.Fatal(err)
		}
		assertD1(liveID, before)
	}
	// Huge LeaseUntil stamps the D1 lease, not a day-long
	// wedge beyond every recovery leg.
	huge := claimStamp("go:p55")
	huge.LeaseUntil = time.Now().Add(24 * time.Hour)
	before = time.Now()
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, hugeID, huge); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("huge-lease claim = %v %v, want claimed", outcome, err)
	}
	assertD1(hugeID, before)

	// 16 parallel tiny-lease claims -> exactly 1 winner
	// (pre-fix the 1ms lease expired under the row lock
	// and later copies also won).
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			stamp := claimStamp(fmt.Sprintf("go:p55-w%d", i))
			stamp.LeaseUntil = time.Now().Add(time.Millisecond)
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, raceID, stamp)
			if err != nil {
				t.Errorf("tiny-lease race claim %d: %v", i, err)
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
		t.Fatalf("tiny-lease race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
}
