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

// Packet60-D soft-deleted QUEUED fence (Node parity,
// flag OFF, Go 0 live): claim/sweep/markFailed keyed
// only on status/direction/attempts/stamp, never
// deletedAt — but a QUEUED outbound row can be
// soft-deleted before it sends: part progress stamps
// externalMessageId while still QUEUED, and the
// provider edit/revoke webhook (Node ingestMessageEdit,
// no status filter) then sets deletedAt + clears body
// on that row. The retry job / D4 sweep then claimed
// and re-sent a revoked message, and deleted rows
// occupied the bounded relay batch and the exhausted/
// held alert counts. Canonical: deletedAt non-null is
// terminal intent — claim refuses ClaimNotQueued (no
// stamp, no attempt burn), sweep relay + both counts
// exclude it, MarkSendFailed flips it FAILED even
// when held/deferred (still refused under a live
// claim). Owner-fenced ledger unchanged.

func TestMemorySoftDeletedQueued(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	deletedAt := now
	seed := func(id string, attempts int, send *domain.SendStamp, deleted bool) {
		m := &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: "conv-1",
			Direction: domain.DirectionOutbound, Body: "hello", Status: domain.StatusQueued,
			Attempts:  attempts,
			CreatedAt: now.Add(-600 * time.Second),
			Send:      send,
		}
		if deleted {
			m.DeletedAt = &deletedAt
			m.Body = ""
		}
		s.messages[id] = m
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
	seed("deleted", 0, approved(), true)
	seed("deleted-exhausted", SendMaxAttempts, approved(), true)
	seed("deleted-held", 0, held(), true)
	seed("deleted-deferred", 0, deferred(), true)
	seed("deleted-live", 0, liveClaim(), true)
	seed("normal", 0, approved(), false)
	seed("normal-exhausted", SendMaxAttempts, approved(), false)
	seed("normal-held", 0, held(), false)

	rows, err := s.StuckQueued(ctx, "tenant-a", StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil || len(rows) != 1 || rows[0].ID != "normal" {
		t.Fatalf("stuck = %+v %v, want [normal] only", rows, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1 (deleted excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (deleted excluded)", n, err)
	}

	// 16 parallel claims on the deleted row: 0 winners,
	// all ClaimNotQueued, no stamp/attempt burn.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "deleted",
				claimStamp(fmt.Sprintf("go:p60-w%d", i)))
			if err != nil {
				t.Errorf("deleted race claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	for _, o := range outcomes {
		if o != ClaimNotQueued {
			t.Fatalf("deleted claim outcome = %s, want not_queued (0 winners)", o)
		}
	}
	if m := s.messages["deleted"]; m.Attempts != 0 || m.Send.ClaimOwner != "" {
		t.Fatalf("deleted row mutated: attempts=%d owner=%q", m.Attempts, m.Send.ClaimOwner)
	}

	// 16 parallel claims on the normal row: 1 winner.
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "normal",
				claimStamp(fmt.Sprintf("go:p60-n%d", i)))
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

	// MarkSendFailed: deleted trumps held/deferred/
	// exhausted; live claim still fences; owner complete
	// unchanged; non-deleted held still refused.
	for _, id := range []string{"deleted-held", "deleted-deferred", "deleted-exhausted", "deleted"} {
		if applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "deleted", false); err != nil || !applied {
			t.Fatalf("markFailed %s = %v %v, want true", id, applied, err)
		}
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "deleted-live", "deleted", false); err != nil || applied {
		t.Fatalf("markFailed deleted-live = %v %v, want false (live claim)", applied, err)
	}
	if _, applied, err := s.CompleteSend(ctx, "tenant-a", "deleted-live", "go:live-owner", "ext-1"); err != nil || !applied {
		t.Fatalf("owner complete deleted-live = %v %v, want true", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "normal-held", "x", false); err != nil || applied {
		t.Fatalf("markFailed normal-held = %v %v, want false", applied, err)
	}
}

func adminSetDeleted(t *testing.T, c *pgtest.Cluster, tenantID, msgID string) {
	t.Helper()
	admin := c.Admin(t)
	ctx := context.Background()
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		UPDATE "InboxMessage"
		SET "deletedAt" = (now() AT TIME ZONE 'UTC'), body = ''
		WHERE tenant_id = $1::uuid AND id = $2`, tenantID, msgID); err != nil {
		t.Fatal(err)
	}
}

func TestPostgresSoftDeletedQueued(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, deletedID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	deletedExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-del-exhausted")
	deletedHeldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-del-held")
	deletedDeferredID := seedQueuedExtra(t, s, c.TenantA, convID, "client-del-deferred")
	deletedLiveID := seedQueuedExtra(t, s, c.TenantA, convID, "client-del-live")
	normalID := seedQueuedExtra(t, s, c.TenantA, convID, "client-normal")
	normalExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-normal-exhausted")
	normalHeldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-normal-held")

	adminAge(t, c, c.TenantA, deletedID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, deletedExhaustedID, 600, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, deletedHeldID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, deletedDeferredID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, deletedLiveID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, normalID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, normalExhaustedID, 600, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, normalHeldID, 600, 0, "QUEUED", "OUTBOUND")

	approvedStamp := `{"actor":{"kind":"staff"},"approvalState":"approved"}`
	heldStamp := `{"actor":{"kind":"ai"},"approvalState":"pending"}`
	deferredStamp := fmt.Sprintf(
		`{"actor":{"kind":"staff"},"approvalState":"approved","nextAttemptAt":%q}`,
		nearStampTime())
	liveStamp := fmt.Sprintf(
		`{"actor":{"kind":"staff"},"approvalState":"approved","claimOwner":"go:live-owner","claimUntil":%q}`,
		nearStampTime())
	for _, id := range []string{deletedID, deletedExhaustedID, normalID, normalExhaustedID} {
		adminSetSendStamp(t, c, c.TenantA, id, approvedStamp)
	}
	adminSetSendStamp(t, c, c.TenantA, deletedHeldID, heldStamp)
	adminSetSendStamp(t, c, c.TenantA, normalHeldID, heldStamp)
	adminSetSendStamp(t, c, c.TenantA, deletedDeferredID, deferredStamp)
	adminSetSendStamp(t, c, c.TenantA, deletedLiveID, liveStamp)
	for _, id := range []string{deletedID, deletedExhaustedID, deletedHeldID, deletedDeferredID, deletedLiveID} {
		adminSetDeleted(t, c, c.TenantA, id)
	}

	rows, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil || len(rows) != 1 || rows[0].ID != normalID {
		t.Fatalf("stuck = %+v %v, want [normal] only", rows, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1 (deleted excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (deleted excluded)", n, err)
	}

	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, deletedID,
				claimStamp(fmt.Sprintf("go:p60-w%d", i)))
			if err != nil {
				t.Errorf("deleted race claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	for _, o := range outcomes {
		if o != ClaimNotQueued {
			t.Fatalf("deleted claim outcome = %s, want not_queued (0 winners)", o)
		}
	}
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, normalID,
				claimStamp(fmt.Sprintf("go:p60-n%d", i)))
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

	for _, id := range []string{deletedHeldID, deletedDeferredID, deletedExhaustedID, deletedID} {
		if applied, err := s.MarkSendFailed(ctx, c.TenantA, id, "deleted", false); err != nil || !applied {
			t.Fatalf("markFailed %s = %v %v, want true", id, applied, err)
		}
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, deletedLiveID, "deleted", false); err != nil || applied {
		t.Fatalf("markFailed deleted-live = %v %v, want false (live claim)", applied, err)
	}
	if _, applied, err := s.CompleteSend(ctx, c.TenantA, deletedLiveID, "go:live-owner", "ext-1"); err != nil || !applied {
		t.Fatalf("owner complete deleted-live = %v %v, want true", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, normalHeldID, "x", false); err != nil || applied {
		t.Fatalf("markFailed normal-held = %v %v, want false", applied, err)
	}
}
