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

// Packet66-D blank/null deliverable-content fence
// (Node parity, flag OFF, Go 0 live): Packet64-D
// counted a part source by mere presence — a
// whitespace-only attachment kind/url, template
// name, or quick-reply string, a JSON-null
// latitude/contact(s) key, or (SQL only) a
// non-string scalar such as kind=123 via ->> counted
// as deliverable on an empty-body QUEUED row. Claim
// won, Plan/buildSendParts composed a blank part
// the provider rejected (Node WEBSITE SENT blank),
// and the sweep relayed such rows every tick
// (bounded-batch starvation) with both alert counts
// including them. Canonical: a string source counts
// only as a JSON string with a non-[:space:]
// character, structured latitude/contact(s) only
// present non-null (identical Go/Node/SQL). Claim
// refuses ClaimNotQueued (cross-tenant:
// ClaimNotFound), no stamp/attempt burn; sweep
// relay + both counts exclude; MarkSendFailed flips
// FAILED even when held/deferred, still refused
// under a live claim; owner-fenced complete
// unchanged; non-blank content rows still claim
// and sweep.

func TestMemoryBlankDeliverableContentQueued(t *testing.T) {
	s := NewMemoryStore()
	ctx := context.Background()
	now := nowMS()
	conv := func(id, tenant string) {
		s.conversations[id] = &domain.Conversation{
			ID: id, TenantID: tenant, Channel: domain.ChannelWhatsApp,
			ExternalThreadID: "thread-1", ConnectionID: "conn-1",
		}
	}
	conv("conv-1", "tenant-a")
	conv("conv-xtenant", "tenant-b")
	seed := func(id, convID, body string, attempts int, send *domain.SendStamp) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: "tenant-a", ConversationID: convID,
			Direction: domain.DirectionOutbound, Status: domain.StatusQueued,
			Body: body, Attempts: attempts,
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
	seed("bad", "conv-1", "  ", 0, approved())
	seed("bad-exhausted", "conv-1", "", SendMaxAttempts, approved())
	seed("bad-held", "conv-1", "\t\n", 0, held())
	seed("bad-deferred", "conv-1", " \r\f\v", 0, deferred())
	seed("bad-live", "conv-1", "", 0, liveClaim())
	seed("normal", "conv-1", "hello", 0, approved())
	seed("normal-exhausted", "conv-1", "hello", SendMaxAttempts, approved())
	seed("normal-held", "conv-1", "hello", 0, held())
	seed("xtenant", "conv-xtenant", "", 0, approved())
	seed("orphan", "conv-missing", "", 0, approved())
	// Blank-only part sources (Packet66-D).
	s.messages["bad"].ExtraMetadata = map[string]any{"template": map[string]any{"name": "   "}}
	s.messages["bad-exhausted"].Attachment = &domain.Attachment{Kind: " ", URL: "\t"}
	s.messages["bad-held"].QuickReplies = []string{"  ", "\t\n"}
	s.messages["bad-deferred"].Attachment = &domain.Attachment{Kind: "\n", URL: " "}
	s.messages["bad-live"].ExtraMetadata = map[string]any{"whatsappTemplate": map[string]any{"name": "\r\f\v"}}
	s.messages["xtenant"].ExtraMetadata = map[string]any{"template": map[string]any{"name": " "}}
	s.messages["orphan"].QuickReplies = []string{" "}

	// Empty body WITH non-blank content still sweeps/claims.
	seed("content-attachment", "conv-1", "", 0, approved())
	s.messages["content-attachment"].Attachment = &domain.Attachment{Kind: "image", URL: "https://example.com/x.jpg"}
	seed("content-catalog", "conv-1", "", 0, approved())
	s.messages["content-catalog"].Catalog = map[string]any{"products": []any{map[string]any{"id": "p1"}}}
	seed("content-template", "conv-1", "", 0, approved())
	s.messages["content-template"].ExtraMetadata = map[string]any{"template": map[string]any{"name": "order_update"}}
	seed("content-quick", "conv-1", "", 0, approved())
	s.messages["content-quick"].QuickReplies = []string{"Yes"}

	rows, err := s.StuckQueued(ctx, "tenant-a", StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil || len(rows) != 5 {
		t.Fatalf("stuck = %+v %v, want [normal + 4 content] only", rows, err)
	}
	for _, id := range []string{"content-attachment", "content-catalog", "content-template", "content-quick"} {
		if _, outcome, err := s.ClaimSend(ctx, "tenant-a", id,
			claimStamp("go:p66-"+id)); err != nil || outcome != ClaimWon {
			t.Fatalf("content claim %s = %s %v, want claimed", id, outcome, err)
		}
	}
	if n, err := s.StuckExhaustedCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1 (blank-content excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (blank-content excluded)", n, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, "tenant-a", "xtenant",
		claimStamp("go:p66-x")); err != nil || outcome != ClaimNotFound {
		t.Fatalf("xtenant claim = %s %v, want not_found", outcome, err)
	}

	// 16 parallel claims on the blank-content row: 0 winners.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, "tenant-a", "bad",
				claimStamp(fmt.Sprintf("go:p66-w%d", i)))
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
				claimStamp(fmt.Sprintf("go:p66-n%d", i)))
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

	// MarkSendFailed: blank content trumps held/deferred/
	// exhausted; cross-tenant/orphan flip too; live
	// claim still fences; owner complete unchanged;
	// normal held still refused.
	for _, id := range []string{"bad-held", "bad-deferred", "bad-exhausted", "bad", "xtenant", "orphan"} {
		if applied, err := s.MarkSendFailed(ctx, "tenant-a", id, "blank content", false); err != nil || !applied {
			t.Fatalf("markFailed %s = %v %v, want true", id, applied, err)
		}
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "bad-live", "blank content", false); err != nil || applied {
		t.Fatalf("markFailed bad-live = %v %v, want false (live claim)", applied, err)
	}
	if _, applied, err := s.CompleteSend(ctx, "tenant-a", "bad-live", "go:live-owner", "ext-1"); err != nil || !applied {
		t.Fatalf("owner complete bad-live = %v %v, want true", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, "tenant-a", "normal-held", "x", false); err != nil || applied {
		t.Fatalf("markFailed normal-held = %v %v, want false", applied, err)
	}
}

func TestPostgresBlankDeliverableContentQueued(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, normalID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	normalExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-normal-exhausted")
	normalHeldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-normal-held")

	adminSeedConversationThread(t, c, c.TenantB, "conv-xtenant-anchor", "thread-1")
	badID := seedQueuedExtra(t, s, c.TenantA, convID, "client-bad")
	badExhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-bad-exhausted")
	badHeldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-bad-held")
	badDeferredID := seedQueuedExtra(t, s, c.TenantA, convID, "client-bad-deferred")
	badLiveID := seedQueuedExtra(t, s, c.TenantA, convID, "client-bad-live")
	contentID := seedQueuedExtra(t, s, c.TenantA, convID, "client-content")
	adminSeedQueuedMessage(t, c, c.TenantA, "msg-xtenant", "conv-xtenant-anchor")
	badMeta := `{"template":{"name":"   "}}`
	adminSetBody(t, c, c.TenantA, badID, "  ", &badMeta)
	badExhaustedMeta := `{"attachment":{"kind":" ","type":"\t","url":" \n","link":null,"latitude":null,"contact":null,"contacts":null}}`
	adminSetBody(t, c, c.TenantA, badExhaustedID, "", &badExhaustedMeta)
	badHeldMeta := `{"quickReplies":["  ","\t\n"]}`
	adminSetBody(t, c, c.TenantA, badHeldID, "\t\n", &badHeldMeta)
	badDeferredMeta := `{"attachment":{"kind":123,"url":456}}`
	adminSetBody(t, c, c.TenantA, badDeferredID, " \r\f\v", &badDeferredMeta)
	badLiveMeta := `{"whatsappTemplate":{"name":"\n"}}`
	adminSetBody(t, c, c.TenantA, badLiveID, "", &badLiveMeta)
	contentMeta := `{"attachment":{"kind":"image","url":"https://example.com/x.jpg"}}`
	adminSetBody(t, c, c.TenantA, contentID, "", &contentMeta)
	adminSetBody(t, c, c.TenantA, "msg-xtenant", "", nil)

	adminAge(t, c, c.TenantA, normalID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, normalExhaustedID, 600, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, normalHeldID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badExhaustedID, 600, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badHeldID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badDeferredID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, badLiveID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, contentID, 600, 0, "QUEUED", "OUTBOUND")

	approvedStamp := `{"actor":{"kind":"staff"},"approvalState":"approved"}`
	heldStamp := `{"actor":{"kind":"ai"},"approvalState":"pending"}`
	deferredStamp := fmt.Sprintf(
		`{"actor":{"kind":"staff"},"approvalState":"approved","nextAttemptAt":%q}`,
		nearStampTime())
	liveStamp := fmt.Sprintf(
		`{"actor":{"kind":"staff"},"approvalState":"approved","claimOwner":"go:live-owner","claimUntil":%q}`,
		nearStampTime())
	for _, id := range []string{normalID, normalExhaustedID, badID, badExhaustedID, contentID} {
		adminSetSendStamp(t, c, c.TenantA, id, approvedStamp)
	}
	adminSetSendStamp(t, c, c.TenantA, normalHeldID, heldStamp)
	adminSetSendStamp(t, c, c.TenantA, badHeldID, heldStamp)
	adminSetSendStamp(t, c, c.TenantA, badDeferredID, deferredStamp)
	adminSetSendStamp(t, c, c.TenantA, badLiveID, liveStamp)

	rows, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, StuckQueuedLimit)
	if err != nil || len(rows) != 2 {
		t.Fatalf("stuck = %+v %v, want [normal content] only", rows, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, contentID,
		claimStamp("go:p66-content")); err != nil || outcome != ClaimWon {
		t.Fatalf("content claim = %s %v, want claimed", outcome, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1 (blank-content excluded)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, StuckQueuedSeconds); err != nil || n != 1 {
		t.Fatalf("held = %d %v, want 1 (blank-content excluded)", n, err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, "msg-xtenant",
		claimStamp("go:p66-x")); err != nil || outcome != ClaimNotFound {
		t.Fatalf("xtenant claim = %s %v, want not_found", outcome, err)
	}

	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, badID,
				claimStamp(fmt.Sprintf("go:p66-w%d", i)))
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
				claimStamp(fmt.Sprintf("go:p66-n%d", i)))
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
		if applied, err := s.MarkSendFailed(ctx, c.TenantA, id, "blank content", false); err != nil || !applied {
			t.Fatalf("markFailed %s = %v %v, want true", id, applied, err)
		}
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, badLiveID, "blank content", false); err != nil || applied {
		t.Fatalf("markFailed bad-live = %v %v, want false (live claim)", applied, err)
	}
	if _, applied, err := s.CompleteSend(ctx, c.TenantA, badLiveID, "go:live-owner", "ext-1"); err != nil || !applied {
		t.Fatalf("owner complete bad-live = %v %v, want true", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, normalHeldID, "x", false); err != nil || applied {
		t.Fatalf("markFailed normal-held = %v %v, want false", applied, err)
	}
}
