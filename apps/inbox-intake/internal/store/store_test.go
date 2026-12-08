package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

const tenant = "tenant-1"

func ingestParams(mid string) IngestParams {
	return IngestParams{
		TenantID: tenant, Channel: "MESSENGER", ConnectionID: "conn-1",
		ExternalThreadID: "thread-1", ExternalMessageID: mid,
		Body: "hello", ProviderEventID: "MESSENGER:" + mid,
	}
}

func TestIngestInboundAtomicDedupe(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore()

	res, err := s.IngestInbound(ctx, ingestParams("mid-1"))
	if err != nil || res.Duplicate {
		t.Fatalf("first ingest = %+v %v", res, err)
	}
	convID := res.Conversation.ID
	if res.Conversation.UnreadCount != 1 || res.Conversation.Status != "OPEN" {
		t.Fatalf("conversation = %+v", res.Conversation)
	}
	if res.Message.SenderName == nil || *res.Message.SenderName != "Customer" {
		t.Errorf("senderName = %v, want Customer fallback", res.Message.SenderName)
	}

	// Replay: duplicate, and NOTHING changes (no unread bump — the
	// Node ledger-first flow bumps unread before discovering the
	// duplicate message; the atomic ingest must not).
	res, err = s.IngestInbound(ctx, ingestParams("mid-1"))
	if err != nil || !res.Duplicate {
		t.Fatalf("replay = %+v %v, want duplicate", res, err)
	}
	// Same message under a new provider event id: also duplicate,
	// also no side effects.
	p := ingestParams("mid-1")
	p.ProviderEventID = "MESSENGER:mid-1-retry"
	if res, err = s.IngestInbound(ctx, p); err != nil || !res.Duplicate {
		t.Fatalf("external-id duplicate = %+v %v", res, err)
	}
	conv, err := s.GetConversation(ctx, tenant, convID)
	if err != nil {
		t.Fatal(err)
	}
	if conv.UnreadCount != 1 {
		t.Errorf("unreadCount = %d after duplicates, want 1", conv.UnreadCount)
	}
	rows, _, err := s.MessagesAfter(ctx, tenant, conv.ID, "", false, 100)
	if err != nil || len(rows) != 1 {
		t.Fatalf("messages = %d %v, want exactly 1", len(rows), err)
	}

	// Same event id under another tenant is a different ledger entry.
	p = ingestParams("mid-1")
	p.TenantID = "tenant-2"
	if res, err = s.IngestInbound(ctx, p); err != nil || res.Duplicate {
		t.Errorf("cross-tenant ingest = %+v %v, want stored", res, err)
	}
	// Missing tenant fails closed.
	p.TenantID = ""
	if _, err = s.IngestInbound(ctx, p); !errors.Is(err, ErrTenantRequired) {
		t.Errorf("missing tenant = %v, want ErrTenantRequired", err)
	}
}

func TestIngestHealsLedgerWithoutMessage(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore()
	// Simulate Node's crash window: ledger row, no message.
	s.webhookEvents[tenant+"|MESSENGER|MESSENGER:mid-heal"] = domain.WebhookEvent{
		TenantID: tenant, Provider: "MESSENGER", EventID: "MESSENGER:mid-heal",
		ExternalMessageID: "mid-heal",
	}
	res, err := s.IngestInbound(ctx, ingestParams("mid-heal"))
	if err != nil || res.Duplicate || res.Message == nil {
		t.Fatalf("heal ingest = %+v %v, want stored", res, err)
	}
	// And the next replay is a plain duplicate.
	if res, err = s.IngestInbound(ctx, ingestParams("mid-heal")); err != nil || !res.Duplicate {
		t.Fatalf("post-heal replay = %+v %v", res, err)
	}
}

func TestIngestConversationUpsertSemantics(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore()
	p := ingestParams("mid-1")
	p.CustomerName = strPtr("Ana")
	res1, err := s.IngestInbound(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	p = ingestParams("mid-2")
	p.Body = "again"
	p.CustomerPhone = strPtr("+8801")
	res2, err := s.IngestInbound(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	if res2.Conversation.ID != res1.Conversation.ID || res2.Conversation.UnreadCount != 2 {
		t.Fatalf("upsert did not reuse/bump: %+v", res2.Conversation)
	}
	if res2.Conversation.CustomerName == nil || *res2.Conversation.CustomerName != "Ana" {
		t.Error("customer name lost on upsert without name")
	}
	if res2.Conversation.CustomerPhone == nil || *res2.Conversation.CustomerPhone != "+8801" {
		t.Error("customer phone not updated on upsert")
	}
	if res2.Message.SenderName == nil || *res2.Message.SenderName != "Ana" {
		t.Errorf("senderName = %v, want Ana", res2.Message.SenderName)
	}
	// Tenant isolation.
	if _, err := s.GetConversation(ctx, "tenant-2", res1.Conversation.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("cross-tenant GetConversation = %v, want ErrNotFound", err)
	}
}

func TestCreateMessageEffectsParity(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore()
	s.SetUserProfile(tenant, "u1", "Staff", "One")
	conv := s.SeedConversation(tenant, "conn-web", "WEBSITE", "visitor-1", strPtr("Ana"))

	// Visitor inbound: reopen + unread + preview.
	visitor, created, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: "INBOUND",
		Body: "hi there", Status: "RECEIVED", ClientMessageID: strPtr("client-abc12345"),
	})
	if err != nil || !created {
		t.Fatalf("visitor create = %v %v", created, err)
	}
	// Idempotent resend returns the original, created=false.
	again, created, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: "INBOUND",
		Body: "different", Status: "RECEIVED", ClientMessageID: strPtr("client-abc12345"),
	})
	if err != nil || created || again.ID != visitor.ID || again.Body != "hi there" {
		t.Fatalf("resend = %+v created=%v %v", again, created, err)
	}
	got, _ := s.GetConversation(ctx, tenant, conv.ID)
	if got.UnreadCount != 1 || got.LastMessagePreview == nil || *got.LastMessagePreview != "hi there" {
		t.Fatalf("after visitor: %+v", got)
	}

	// Staff outbound: preview + firstResponseAt + auto-assign, NO
	// unread bump, staff name resolved from the profile.
	staff, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: "OUTBOUND",
		Body: "reply", Status: "SENT", SenderUserID: strPtr("u1"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if staff.SenderName == nil || *staff.SenderName != "Staff One" {
		t.Errorf("staff senderName = %v, want Staff One", staff.SenderName)
	}
	got, _ = s.GetConversation(ctx, tenant, conv.ID)
	if got.UnreadCount != 1 {
		t.Errorf("outbound bumped unread to %d", got.UnreadCount)
	}
	if got.FirstResponseAt == nil || !got.FirstResponseAt.Equal(staff.CreatedAt) {
		t.Errorf("firstResponseAt = %v, want %v", got.FirstResponseAt, staff.CreatedAt)
	}
	if got.AssignedToUserID == nil || *got.AssignedToUserID != "u1" {
		t.Errorf("assignedToUserId = %v, want u1 (auto-assign)", got.AssignedToUserID)
	}

	// Second staff reply does not move firstResponseAt or reassign.
	if _, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: "OUTBOUND",
		Body: "reply 2", Status: "SENT", SenderUserID: strPtr("u2"),
	}); err != nil {
		t.Fatal(err)
	}
	got, _ = s.GetConversation(ctx, tenant, conv.ID)
	if !got.FirstResponseAt.Equal(staff.CreatedAt) || *got.AssignedToUserID != "u1" {
		t.Errorf("second reply moved firstResponse/assign: %+v", got)
	}

	// Internal note touches nothing.
	before := *got
	if _, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: "INTERNAL_NOTE",
		Body: "note", Status: "RECORDED", SenderUserID: strPtr("u1"),
	}); err != nil {
		t.Fatal(err)
	}
	got, _ = s.GetConversation(ctx, tenant, conv.ID)
	if got.UnreadCount != before.UnreadCount ||
		*got.LastMessagePreview != *before.LastMessagePreview ||
		!got.UpdatedAt.Equal(before.UpdatedAt) {
		t.Errorf("note touched conversation: before %+v after %+v", before, *got)
	}

	// Unknown/cross-tenant conversation fails.
	if _, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: "tenant-2", ConversationID: conv.ID, Direction: "OUTBOUND", Body: "x",
	}); !errors.Is(err, ErrNotFound) {
		t.Errorf("cross-tenant create = %v, want ErrNotFound", err)
	}
}

func TestUpdateMessageStatusMonotonic(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore()
	conv := s.SeedConversation(tenant, "conn-wa", "WHATSAPP", "8801", nil)
	if _, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: "OUTBOUND",
		Body: "hi", Status: "SENT", ExternalMessageID: strPtr("wamid-out"),
	}); err != nil {
		t.Fatal(err)
	}
	updated, applied, err := s.UpdateMessageStatus(ctx, tenant, "wamid-out", "DELIVERED", nil)
	if err != nil || !applied || updated.Status != "DELIVERED" {
		t.Fatalf("delivered = %+v %v %v", updated, applied, err)
	}
	// Stale SENT must not overwrite DELIVERED.
	if _, applied, _ = s.UpdateMessageStatus(ctx, tenant, "wamid-out", "SENT", nil); applied {
		t.Error("stale SENT applied over DELIVERED")
	}
	// FAILED always lands, with its error.
	updated, applied, _ = s.UpdateMessageStatus(ctx, tenant, "wamid-out", "FAILED", strPtr("provider error"))
	if !applied || updated.Status != "FAILED" || updated.LastError == nil {
		t.Errorf("failed update = %+v %v", updated, applied)
	}
	// After FAILED, a retry status may move again (Node parity).
	if updated, applied, _ = s.UpdateMessageStatus(ctx, tenant, "wamid-out", "SENT", nil); !applied || updated.Status != "SENT" {
		t.Errorf("post-failed SENT = %+v %v", updated, applied)
	}
	// Unknown id / cross-tenant: no-op, no error, nothing fabricated.
	if _, applied, err = s.UpdateMessageStatus(ctx, tenant, "wamid-nope", "READ", nil); applied || err != nil {
		t.Errorf("unknown status = applied %v err %v", applied, err)
	}
	if _, applied, _ = s.UpdateMessageStatus(ctx, "tenant-2", "wamid-out", "READ", nil); applied {
		t.Error("cross-tenant status update applied")
	}
	if _, _, err = s.UpdateMessageStatus(ctx, tenant, "wamid-out", "BOGUS", nil); err == nil {
		t.Error("unknown status accepted")
	}
}

func TestMessagesAfterCursorAndPublicOnly(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore()
	conv := s.SeedConversation(tenant, "conn-web", "WEBSITE", "visitor-1", nil)
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	mk := func(i int, dir string) *domain.Message {
		m, _, err := s.CreateMessage(ctx, &domain.Message{
			TenantID: tenant, ConversationID: conv.ID, Direction: dir,
			Body: "msg", Status: "RECEIVED", CreatedAt: base.Add(time.Duration(i) * time.Second),
		})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	m1 := mk(1, "INBOUND")
	mk(2, "INTERNAL_NOTE")
	m3 := mk(3, "OUTBOUND")

	rows, next, err := s.MessagesAfter(ctx, tenant, conv.ID, "", true, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || rows[0].ID != m1.ID || rows[1].ID != m3.ID {
		t.Fatalf("public resume = %d rows, want [m1 m3]", len(rows))
	}
	if next != "" {
		t.Errorf("nextCursor = %q, want empty when exhausted", next)
	}
	rows, _, _ = s.MessagesAfter(ctx, tenant, conv.ID, "", false, 100)
	if len(rows) != 3 {
		t.Fatalf("admin resume = %d rows, want 3", len(rows))
	}
	// Admin tenant-wide resume (no conversation) matches Node.
	rows, _, _ = s.MessagesAfter(ctx, tenant, "", "", false, 100)
	if len(rows) != 3 {
		t.Fatalf("tenant-wide resume = %d rows, want 3", len(rows))
	}
	// Public resume without a conversation returns nothing.
	rows, _, _ = s.MessagesAfter(ctx, tenant, "", "", true, 100)
	if len(rows) != 0 {
		t.Fatalf("public tenant-wide resume leaked %d rows", len(rows))
	}
	rows, next, _ = s.MessagesAfter(ctx, tenant, conv.ID, "", false, 2)
	if len(rows) != 2 || next == "" {
		t.Fatalf("page 1 = %d rows next=%q", len(rows), next)
	}
	rows, next, _ = s.MessagesAfter(ctx, tenant, conv.ID, next, false, 2)
	if len(rows) != 1 || next != "" {
		t.Fatalf("page 2 = %d rows next=%q", len(rows), next)
	}
	if _, _, err := s.MessagesAfter(ctx, tenant, conv.ID, "not-a-cursor", false, 100); err == nil {
		t.Error("bad cursor accepted")
	}
	rows, _, _ = s.MessagesAfter(ctx, "tenant-2", conv.ID, "", false, 100)
	if len(rows) != 0 {
		t.Error("cross-tenant resume leaked messages")
	}
}

func TestMarkOutboundReadAndStaffName(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore()
	conv := s.SeedConversation(tenant, "conn-web", "WEBSITE", "visitor-1", nil)
	if _, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: "OUTBOUND", Body: "a", Status: "SENT",
	}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: "INBOUND", Body: "b", Status: "RECEIVED",
	}); err != nil {
		t.Fatal(err)
	}
	latest, err := s.MarkOutboundRead(ctx, tenant, conv.ID)
	if err != nil || latest == nil || latest.Status != "READ" {
		t.Fatalf("mark read = %+v %v", latest, err)
	}
	rows, _, _ := s.MessagesAfter(ctx, tenant, conv.ID, "", false, 100)
	for _, row := range rows {
		if row.Direction == "INBOUND" && row.Status != "RECEIVED" {
			t.Errorf("inbound status changed to %q", row.Status)
		}
	}
	if name, _ := s.StaffName(ctx, tenant, "missing"); name != "Staff" {
		t.Errorf("staff fallback = %q", name)
	}
	s.SetUserProfile(tenant, "u9", "Real", "Name")
	if name, _ := s.StaffName(ctx, tenant, "u9"); name != "Real Name" {
		t.Errorf("staff name = %q", name)
	}
	if name, _ := s.StaffName(ctx, "tenant-2", "u9"); name != "Staff" {
		t.Errorf("cross-tenant staff name leaked: %q", name)
	}
}

func TestMetadataPacking(t *testing.T) {
	m := &domain.Message{
		ClientMessageID: strPtr("client-abc12345"),
		Attachment:      &domain.Attachment{Kind: "image", URL: "/media/x.jpg"},
	}
	raw, err := metadataJSON(m)
	if err != nil {
		t.Fatal(err)
	}
	// Node shape: explicit nulls on attachment fields.
	want := `{"attachment":{"durationSeconds":null,"kind":"image","mediaId":null,"mimeType":null,"name":null,"sizeBytes":null,"status":null,"url":"/media/x.jpg"},"clientMessageId":"client-abc12345"}`
	if string(raw) != want {
		t.Errorf("metadata = %s\nwant     %s", raw, want)
	}
	var back domain.Message
	if err := applyMetadata(&back, raw); err != nil {
		t.Fatal(err)
	}
	if back.ClientMessageID == nil || *back.ClientMessageID != "client-abc12345" ||
		back.Attachment == nil || back.Attachment.Kind != "image" {
		t.Errorf("round-trip = %+v", back)
	}
	// Empty content packs to SQL NULL, like Node omitting metadata.
	raw, err = metadataJSON(&domain.Message{})
	if err != nil || raw != nil {
		t.Errorf("empty metadata = %q %v, want nil", raw, err)
	}
}
