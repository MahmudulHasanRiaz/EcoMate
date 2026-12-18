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

// Packet61-D malformed-channel conversation fence (Node
// parity, flag OFF, Go 0 live): claim/sweep/markFailed
// keyed only on the message row, never the conversation
// channel shape — channel is TEXT with no CHECK, so
// ''/lowercase/trailing-space/garbage (corrupt/import/
// manual edit) claimed normally: Node attemptSend
// skipped its plan-feature gate and fell through to the
// TikTok text send with whatever connection the row
// pointed at, Go failed 'unsupported channel' only
// after claiming, and the sweep relayed such rows every
// tick (bounded-batch starvation) with both alert
// counts including them. Canonical: conversation must
// exist in the message tenant with a canonical channel
// (the five domain.Channel* values) — the same EXISTS
// predicate fences a cross-tenant conversationId (FK
// is id-only) or an orphan. Claim refuses
// ClaimNotQueued (cross-tenant: ClaimNotFound), no
// stamp/attempt burn; sweep relay + both counts
// exclude; MarkSendFailed flips FAILED even when
// held/deferred, still refused under a live claim;
// owner-fenced complete unchanged.

func TestMemoryMalformedChannelQueued(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	conv := func(id, tenant, channel string) {
		s.conversations[id] = &domain.Conversation{
			ID: id, TenantID: tenant, Channel: channel, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet62/65-D canonical fixture
		}
	}
	conv("conv-bad", "tenant-a", "whatsapp")
	conv("conv-bad-exhausted", "tenant-a", "")
	conv("conv-bad-held", "tenant-a", "SMS")
	conv("conv-bad-deferred", "tenant-a", "garbage")
	conv("conv-bad-live", "tenant-a", "WHATSAPP ")
	conv("conv-normal", "tenant-a", domain.ChannelWhatsApp)
	conv("conv-xtenant", "tenant-b", domain.ChannelWhatsApp)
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
		t.Fatalf("exhausted = %d %v, want 1 (malformed excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (malformed excluded)", n, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "xtenant",
		claimStamp("go:p61-x")); err != nil || outcome != ClaimNotFound {
		t.Fatalf("xtenant claim = %s %v, want not_found", outcome, err)
	}

	// 16 parallel claims on the malformed row: 0 winners.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "bad",
				claimStamp(fmt.Sprintf("go:p61-w%d", i)))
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
				claimStamp(fmt.Sprintf("go:p61-n%d", i)))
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

	// MarkSendFailed: malformed trumps held/deferred/
	// exhausted; cross-tenant/orphan flip too; live
	// claim still fences; owner complete unchanged;
	// canonical held still refused.
	for _, id := range []string{"bad-held", "bad-deferred", "bad-exhausted", "bad", "xtenant", "orphan"} {
		if applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "bad channel", false); err != nil || !applied {
			t.Fatalf("markFailed %s = %v %v, want true", id, applied, err)
		}
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "bad-live", "bad channel", false); err != nil || applied {
		t.Fatalf("markFailed bad-live = %v %v, want false (live claim)", applied, err)
	}
	if _, applied, err := s.CompleteSend(ctx, "tenant-a", "bad-live", "go:live-owner", "ext-1"); err != nil || !applied {
		t.Fatalf("owner complete bad-live = %v %v, want true", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "normal-held", "x", false); err != nil || applied {
		t.Fatalf("markFailed normal-held = %v %v, want false", applied, err)
	}
}

// adminSeedConversation inserts a conversation with an
// arbitrary (possibly malformed) channel shape.
func adminSeedConversation(t *testing.T, c *pgtest.Cluster, tenantID, convID, channel string) {
	t.Helper()
	admin := c.Admin(t)
	ctx := context.Background()
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		INSERT INTO "InboxConversation"
			(tenant_id, id, "connectionId", channel, "externalThreadId", "createdAt", "updatedAt")
		VALUES ($1::uuid, $2, $3, $4, $2, now(), now())`,
		tenantID, convID, pgtest.ConnMessengerA, channel); err != nil {
		t.Fatal(err)
	}
}

// adminSeedQueuedMessage inserts a QUEUED outbound
// directly (cross-tenant conversationId cannot go
// through CreateMessage, which proves tenant ownership).
func adminSeedQueuedMessage(t *testing.T, c *pgtest.Cluster, tenantID, msgID, convID string) {
	t.Helper()
	admin := c.Admin(t)
	ctx := context.Background()
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		INSERT INTO "InboxMessage"
			(tenant_id, id, "conversationId", direction, body, status,
			 attempts, metadata, "createdAt", "updatedAt")
		VALUES ($1::uuid, $2, $3, 'OUTBOUND', 'reply', 'QUEUED', 0,
			'{"send":{"actor":{"kind":"staff"},"approvalState":"approved"}}'::jsonb,
			(now() AT TIME ZONE 'UTC') - make_interval(secs => 600),
			(now() AT TIME ZONE 'UTC') - make_interval(secs => 600))`,
		tenantID, msgID, convID); err != nil {
		t.Fatal(err)
	}
}

func TestPostgresMalformedChannelQueued(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, normalID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	normalExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-normal-exhausted")
	normalHeldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-normal-held")

	adminSeedConversation(t, c, c.TenantA, "conv-bad", "whatsapp")
	adminSeedConversation(t, c, c.TenantA, "conv-bad-exhausted", "")
	adminSeedConversation(t, c, c.TenantA, "conv-bad-held", "SMS")
	adminSeedConversation(t, c, c.TenantA, "conv-bad-deferred", "garbage")
	adminSeedConversation(t, c, c.TenantA, "conv-bad-live", "WHATSAPP ")
	adminSeedConversation(t, c, c.TenantB, "conv-xtenant", "WHATSAPP")
	badID := seedQueuedExtra(t, s, c.TenantA, "conv-bad", "client-bad")
	badExhaustedID := seedQueuedExtra(t, s, c.TenantA, "conv-bad-exhausted", "client-bad-exhausted")
	badHeldID := seedQueuedExtra(t, s, c.TenantA, "conv-bad-held", "client-bad-held")
	badDeferredID := seedQueuedExtra(t, s, c.TenantA, "conv-bad-deferred", "client-bad-deferred")
	badLiveID := seedQueuedExtra(t, s, c.TenantA, "conv-bad-live", "client-bad-live")
	adminSeedQueuedMessage(t, c, c.TenantA, "msg-xtenant", "conv-xtenant")

	adminAge(t, c, c.TenantA, normalID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, normalExhaustedID, 600, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, normalHeldID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badExhaustedID, 600, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badHeldID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badDeferredID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badLiveID, 600, 0, "QUEUED", "OUTBOUND")

	approvedStamp := `{"actor":{"kind":"staff"},"approvalState":"approved"}`
	heldStamp := `{"actor":{"kind":"ai"},"approvalState":"pending"}`
	deferredStamp := fmt.Sprintf(
		`{"actor":{"kind":"staff"},"approvalState":"approved","nextAttemptAt":%q}`,
		nearStampTime())
	liveStamp := fmt.Sprintf(
		`{"actor":{"kind":"staff"},"approvalState":"approved","claimOwner":"go:live-owner","claimUntil":%q}`,
		nearStampTime())
	for _, id := range []string{normalID, normalExhaustedID, badID, badExhaustedID} {
		adminSetSendStamp(t, c, c.TenantA, id, approvedStamp)
	}
	adminSetSendStamp(t, c, c.TenantA, normalHeldID, heldStamp)
	adminSetSendStamp(t, c, c.TenantA, badHeldID, heldStamp)
	adminSetSendStamp(t, c, c.TenantA, badDeferredID, deferredStamp)
	adminSetSendStamp(t, c, c.TenantA, badLiveID, liveStamp)

	rows, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil || len(rows) != 1 || rows[0].ID != normalID {
		t.Fatalf("stuck = %+v %v, want [normal] only", rows, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1 (malformed excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (malformed excluded)", n, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, "msg-xtenant",
		claimStamp("go:p61-x")); err != nil || outcome != ClaimNotFound {
		t.Fatalf("xtenant claim = %s %v, want not_found", outcome, err)
	}

	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, badID,
				claimStamp(fmt.Sprintf("go:p61-w%d", i)))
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
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, normalID,
				claimStamp(fmt.Sprintf("go:p61-n%d", i)))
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

	for _, id := range []string{badHeldID, badDeferredID, badExhaustedID, badID, "msg-xtenant"} {
		if applied, err := s.MarkSendFailed(ctx, c.TenantA, id, "bad channel", false); err != nil || !applied {
			t.Fatalf("markFailed %s = %v %v, want true", id, applied, err)
		}
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, badLiveID, "bad channel", false); err != nil || applied {
		t.Fatalf("markFailed bad-live = %v %v, want false (live claim)", applied, err)
	}
	if _, applied, err := s.CompleteSend(ctx, c.TenantA, badLiveID, "go:live-owner", "ext-1"); err != nil || !applied {
		t.Fatalf("owner complete bad-live = %v %v, want true", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, normalHeldID, "x", false); err != nil || applied {
		t.Fatalf("markFailed normal-held = %v %v, want false", applied, err)
	}
}
