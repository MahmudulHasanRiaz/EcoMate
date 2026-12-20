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

// Packet54-D non-live claim stamp fence (Node claimSend
// parity, flag OFF, Go 0 live): liveClaimSQL only
// recognizes a non-empty claimOwner with a future
// claimUntil, but ClaimSend stamped whatever it was
// handed — an empty owner (zero-value ClaimStamp) or a
// past/zero LeaseUntil won a claim its own fence could
// not see, so parallel copies all won and all sent. The
// empty owner also matched the ledger fence against a
// seeded/corrupt claimOwner='' stamp. Now: empty owner
// errors (no stamp, no attempt burn), a non-positive
// lease duration clamps to the D1 default (claim +
// part-progress extension), and the ledger fence
// requires a non-empty stored owner. A seeded
// claimOwner='' stamp stays claimable.

func TestMemoryClaimNonLiveStamp(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	future := now.Add(time.Minute)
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
	seed("empty-owner", "", nil)
	seed("zero-lease", "", nil)
	seed("past-lease", "", nil)
	seed("seeded-empty", "", &future)
	seed("race-empty", "", nil)
	seed("race-zero-lease", "", nil)

	valid := ClaimStamp{
		Owner: "go:p54", LeaseUntil: time.Now().Add(2 * time.Minute),
		Actor:         domain.SendActor{Kind: domain.ActorStaff},
		ApprovalState: domain.ApprovalApproved,
	}
	// Empty owner errors; row untouched, then valid wins.
	empty := valid
	empty.Owner = ""
	if _, _, err := s.ClaimSend(ctx, "tenant-a", "empty-owner", empty); err == nil {
		t.Fatal("empty-owner claim succeeded, want error")
	}
	if got := s.messages["empty-owner"]; got.Attempts != 1 ||
		got.Send.ClaimOwner != "" || got.Send.ClaimUntil != nil {
		t.Fatalf("empty-owner row after = attempts %d stamp %+v, want untouched",
			got.Attempts, got.Send)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "empty-owner", valid); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("valid claim after empty = %v %v, want claimed", outcome, err)
	}

	// Zero/past LeaseUntil clamps to the D1 default; the
	// stamped lease is live, so a duplicate is fenced.
	for id, leaseUntil := range map[string]time.Time{
		"zero-lease": {},
		"past-lease": time.Now().Add(-time.Minute),
	} {
		stamp := valid
		stamp.LeaseUntil = leaseUntil
		before := time.Now()
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id, stamp); err != nil ||
			outcome != ClaimWon {
			t.Fatalf("%s claim = %v %v, want claimed", id, outcome, err)
		}
		until := s.messages[id].Send.ClaimUntil
		if until == nil || until.Sub(before) < 100*time.Second ||
			until.Sub(before) > 140*time.Second {
			t.Fatalf("%s claimUntil = %v, want ~120s future", id, until)
		}
		other := valid
		other.Owner = "go:other"
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id, other); err != nil ||
			outcome != ClaimAlreadyClaimed {
			t.Fatalf("%s duplicate = %v %v, want already_claimed", id, outcome, err)
		}
	}
	// Part-progress extension clamps identically.
	if err := s.RecordSendPart(ctx, "tenant-a", "zero-lease", "go:p54",
		0, "e0", time.Time{}); err != nil {
		t.Fatal(err)
	}
	if until := s.messages["zero-lease"].Send.ClaimUntil; until == nil ||
		time.Until(*until) < 100*time.Second {
		t.Fatalf("extended claimUntil = %v, want ~120s future", until)
	}

	// Empty owner cannot finalize a seeded claimOwner=''
	// stamp on any ledger leg; a valid claim still wins.
	if err := s.RecordSendPart(ctx, "tenant-a", "seeded-empty", "",
		0, "x", time.Now().Add(2*time.Minute)); err == nil {
		t.Fatal("empty-owner RecordSendPart succeeded, want claim lost")
	}
	if _, applied, err := s.CompleteSend(ctx, "tenant-a", "seeded-empty", "", "x"); err != nil || applied {
		t.Fatalf("empty-owner CompleteSend applied=%v err=%v, want fenced", applied, err)
	}
	if _, applied, err := s.FailSend(ctx, "tenant-a", "seeded-empty", "", "x", true); err != nil || applied {
		t.Fatalf("empty-owner FailSend applied=%v err=%v, want fenced", applied, err)
	}
	if err := s.ReleaseSendForRetry(ctx, "tenant-a", "seeded-empty", "", "x",
		time.Now()); err == nil {
		t.Fatal("empty-owner ReleaseSendForRetry succeeded, want claim lost")
	}
	if got := s.messages["seeded-empty"]; got.Status != domain.StatusQueued ||
		got.Attempts != 1 || got.Send.ClaimOwner != "" {
		t.Fatalf("seeded-empty after = status %s attempts %d stamp %+v, want untouched",
			got.Status, got.Attempts, got.Send)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "seeded-empty", valid); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("valid claim over seeded-empty = %v %v, want claimed", outcome, err)
	}

	// 16 parallel empty-owner claims -> 0 winners (all
	// error, no stamp); 16 zero-lease -> exactly 1 winner.
	errs := make([]error, 16)
	var wg sync.WaitGroup
	for i := range errs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, _, errs[i] = s.ClaimSend(ctx, "tenant-a", "race-empty", empty)
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err == nil {
			t.Fatalf("empty-owner race claim %d succeeded, want error", i)
		}
	}
	outcomes := make([]ClaimOutcome, 16)
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			stamp := valid
			stamp.Owner = fmt.Sprintf("go:p54-w%d", i)
			stamp.LeaseUntil = time.Time{}
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "race-zero-lease", stamp)
			if err != nil {
				t.Errorf("zero-lease race claim %d: %v", i, err)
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
		t.Fatalf("zero-lease race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
}

func TestPostgresClaimNonLiveStamp(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, liveID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	raceID := seedQueuedExtra(t, s, c.TenantA, convID, "client-race-zero-lease")
	seededID := seedQueuedExtra(t, s, c.TenantA, convID, "client-seeded-empty")
	adminAge(t, c, c.TenantA, liveID, 900, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, raceID, 900, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, seededID, 900, 1, "QUEUED", "OUTBOUND")

	// Empty owner errors, no stamp write; valid claim wins.
	empty := claimStamp("")
	if _, _, err := s.ClaimSend(ctx, c.TenantA, liveID, empty); err == nil {
		t.Fatal("empty-owner claim succeeded, want error")
	}
	// Zero LeaseUntil clamps to the D1 default on the DB
	// clock; the stamped lease is live for duplicates.
	zero := claimStamp("go:p54")
	zero.LeaseUntil = time.Time{}
	before := time.Now()
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, liveID, zero); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("zero-lease claim = %v %v, want claimed", outcome, err)
	}
	stamp, status := rawSendStamp(t, c, c.TenantA, liveID)
	if status != "QUEUED" || string(stamp["claimOwner"]) != `"go:p54"` {
		t.Fatalf("stamp after zero-lease claim = %s %v", status, stamp)
	}
	var until time.Time
	if err := until.UnmarshalJSON(stamp["claimUntil"]); err != nil {
		t.Fatalf("claimUntil %s: %v", stamp["claimUntil"], err)
	}
	if d := until.Sub(before); d < 100*time.Second || d > 140*time.Second {
		t.Fatalf("claimUntil in %v, want ~120s", d)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, liveID, claimStamp("go:other")); err != nil ||
		outcome != ClaimAlreadyClaimed {
		t.Fatalf("duplicate after zero-lease = %v %v, want already_claimed", outcome, err)
	}
	// Part-progress extension with a zero lease clamps too.
	if err := s.RecordSendPart(ctx, c.TenantA, liveID, "go:p54", 0, "e0",
		time.Time{}); err != nil {
		t.Fatal(err)
	}

	// Seeded claimOwner='' + future claimUntil: empty
	// owner finalizes nothing; a valid claim still wins.
	future := time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)
	adminSetSendStamp(t, c, c.TenantA, seededID,
		fmt.Sprintf(`{"actor":{"kind":"staff"},"approvalState":"approved","claimOwner":"","claimUntil":%q}`, future))
	if _, applied, err := s.CompleteSend(ctx, c.TenantA, seededID, "", "x"); err != nil || applied {
		t.Fatalf("empty-owner CompleteSend applied=%v err=%v, want fenced", applied, err)
	}
	if _, applied, err := s.FailSend(ctx, c.TenantA, seededID, "", "x", true); err != nil || applied {
		t.Fatalf("empty-owner FailSend applied=%v err=%v, want fenced", applied, err)
	}
	if err := s.ReleaseSendForRetry(ctx, c.TenantA, seededID, "", "x",
		time.Now()); err == nil {
		t.Fatal("empty-owner ReleaseSendForRetry succeeded, want claim lost")
	}
	if _, status := rawSendStamp(t, c, c.TenantA, seededID); status != "QUEUED" {
		t.Fatalf("seeded-empty status = %s, want QUEUED", status)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, seededID, claimStamp("go:p54")); err != nil ||
		outcome != ClaimWon {
		t.Fatalf("valid claim over seeded-empty = %v %v, want claimed", outcome, err)
	}

	// 16 parallel zero-lease claims -> exactly 1 winner
	// (pre-fix all 16 won under the row lock).
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			stamp := claimStamp(fmt.Sprintf("go:p54-w%d", i))
			stamp.LeaseUntil = time.Time{}
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, raceID, stamp)
			if err != nil {
				t.Errorf("zero-lease race claim %d: %v", i, err)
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
		t.Fatalf("zero-lease race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
}
