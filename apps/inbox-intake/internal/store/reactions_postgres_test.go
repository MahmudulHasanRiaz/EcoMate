package store

import (
	"context"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
)

// Reaction table writes + edit/delete + read watermark against real
// Postgres (InboxMessageReaction, editedAt/deletedAt,
// customerReadThroughAt/staffReadThroughAt).
func TestPostgresReactionsEditReadWatermark(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()

	res, err := s.IngestInbound(ctx, pgIngest(c.TenantA, pgtest.ConnMessengerA, "thread-a", "mid-in-1"))
	if err != nil || res.Duplicate {
		t.Fatalf("ingest = %+v %v", res, err)
	}
	convID := res.Conversation.ID
	out, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: c.TenantA, ConversationID: convID, Direction: domain.DirectionOutbound,
		Body: "staff reply", Status: domain.StatusSent, ExternalMessageID: strPtr("mid-out-1"),
		QuickReplies: []string{"Yes", "No"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(out.QuickReplies) != 2 {
		t.Errorf("quickReplies round-trip = %v", out.QuickReplies)
	}

	// Reaction upsert / replace / remove + cross-tenant isolation.
	msg, applied, err := s.RecordReaction(ctx, ReactionParams{
		TenantID: c.TenantA, Channel: "MESSENGER", ConnectionID: pgtest.ConnMessengerA,
		ExternalThreadID: "thread-a", TargetExternalID: "mid-out-1", Emoji: "❤️", ActorKey: "cust-1",
	})
	if err != nil || !applied || len(msg.Reactions) != 1 || msg.Reactions[0].Emoji != "❤️" {
		t.Fatalf("reaction = %+v applied=%v err=%v", msg, applied, err)
	}
	if _, applied, err := s.RecordReaction(ctx, ReactionParams{
		TenantID: c.TenantB, Channel: "MESSENGER", ConnectionID: pgtest.ConnMessengerA,
		ExternalThreadID: "thread-a", TargetExternalID: "mid-out-1", Emoji: "😂", ActorKey: "cust-1",
	}); err != nil || applied {
		t.Errorf("cross-tenant reaction applied=%v err=%v", applied, err)
	}
	msg, applied, err = s.RecordReaction(ctx, ReactionParams{
		TenantID: c.TenantA, Channel: "MESSENGER", ConnectionID: pgtest.ConnMessengerA,
		ExternalThreadID: "thread-a", TargetExternalID: "mid-out-1", Emoji: "👍", ActorKey: "cust-1",
	})
	if err != nil || !applied || len(msg.Reactions) != 1 || msg.Reactions[0].Emoji != "👍" {
		t.Fatalf("replaced reaction = %+v applied=%v err=%v", msg.Reactions, applied, err)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxMessageReaction" WHERE tenant_id = $1::uuid`, c.TenantA); n != 1 {
		t.Errorf("reaction rows = %d, want 1 (upsert, not duplicate)", n)
	}
	// MessagesAfter carries reactions.
	rows, _, err := s.MessagesAfter(ctx, c.TenantA, convID, "", false, 10)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, r := range rows {
		if r.ID == out.ID && len(r.Reactions) == 1 {
			found = true
		}
		if r.ID == out.ID && len(r.QuickReplies) != 2 {
			t.Errorf("MessagesAfter quickReplies = %v", r.QuickReplies)
		}
	}
	if !found {
		t.Errorf("MessagesAfter missing reactions: %+v", rows)
	}
	msg, applied, err = s.RecordReaction(ctx, ReactionParams{
		TenantID: c.TenantA, Channel: "MESSENGER", ConnectionID: pgtest.ConnMessengerA,
		ExternalThreadID: "thread-a", TargetExternalID: "mid-out-1", Emoji: "", ActorKey: "cust-1",
	})
	if err != nil || !applied || len(msg.Reactions) != 0 {
		t.Fatalf("removed reaction = %+v applied=%v err=%v", msg.Reactions, applied, err)
	}

	// Edit + delete the inbound message.
	edited := "hello (edited)"
	msg, applied, err = s.ApplyMessageEdit(ctx, c.TenantA, "mid-in-1", &edited, false)
	if err != nil || !applied || msg.Body != edited || msg.EditedAt == nil {
		t.Fatalf("edit = %+v applied=%v err=%v", msg, applied, err)
	}
	msg, applied, err = s.ApplyMessageEdit(ctx, c.TenantA, "mid-in-1", nil, true)
	if err != nil || !applied || msg.DeletedAt == nil || msg.Body != "" {
		t.Fatalf("delete = %+v applied=%v err=%v", msg, applied, err)
	}
	// Staff message is not provider-editable.
	if _, applied, err := s.ApplyMessageEdit(ctx, c.TenantA, "mid-out-1", &edited, false); err != nil || applied {
		t.Errorf("staff edit applied=%v err=%v", applied, err)
	}

	// Read watermark stamps + statuses; staff read stamps separately.
	wm := time.Now().Add(time.Minute).UTC().Truncate(time.Millisecond)
	readRes, err := s.MarkCustomerReadThrough(ctx, ReadWatermarkParams{
		TenantID: c.TenantA, Channel: "MESSENGER", ConnectionID: pgtest.ConnMessengerA,
		ExternalThreadID: "thread-a", Watermark: &wm,
	})
	if err != nil || !readRes.Applied || readRes.ConversationID != convID {
		t.Fatalf("read watermark = %+v err=%v", readRes, err)
	}
	conv, err := s.GetConversation(ctx, c.TenantA, convID)
	if err != nil || conv.CustomerReadThroughAt == nil || !conv.CustomerReadThroughAt.Equal(wm) {
		t.Errorf("customerReadThroughAt = %v err=%v", conv.CustomerReadThroughAt, err)
	}
	got, err := s.GetMessage(ctx, c.TenantA, convID, out.ID)
	if err != nil || got.Status != domain.StatusRead {
		t.Errorf("outbound status = %v err=%v, want READ", got.Status, err)
	}
	if _, err := s.MarkConversationRead(ctx, c.TenantA, convID); err != nil {
		t.Fatal(err)
	}
	conv, _ = s.GetConversation(ctx, c.TenantA, convID)
	if conv.StaffReadThroughAt == nil || conv.UnreadCount != 0 {
		t.Errorf("staff read = %+v", conv)
	}
}
