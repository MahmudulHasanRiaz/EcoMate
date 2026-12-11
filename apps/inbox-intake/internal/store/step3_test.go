package store

import (
	"context"
	"errors"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// Admin read clears unreadCount only; outbound statuses untouched;
// missing conversation errors (Node updateConversation markRead).
func TestMarkConversationReadAdminSemantics(t *testing.T) {
	ctx := context.Background()
	st := NewMemoryStore()
	conv := st.SeedConversation("t1", "conn", domain.ChannelWebsite, "v1", nil)
	// Visitor inbound -> unread 1.
	if _, _, err := st.CreateMessage(ctx, &domain.Message{
		TenantID: "t1", ConversationID: conv.ID, Direction: domain.DirectionInbound,
		Body: "hi", Status: domain.StatusReceived,
	}); err != nil {
		t.Fatal(err)
	}
	out, _, err := st.CreateMessage(ctx, &domain.Message{
		TenantID: "t1", ConversationID: conv.ID, Direction: domain.DirectionOutbound,
		Body: "reply", Status: domain.StatusSent,
	})
	if err != nil {
		t.Fatal(err)
	}
	channel, err := st.MarkConversationRead(ctx, "t1", conv.ID)
	if err != nil || channel != domain.ChannelWebsite {
		t.Fatalf("mark read = %q %v", channel, err)
	}
	after, _ := st.GetConversation(ctx, "t1", conv.ID)
	if after.UnreadCount != 0 {
		t.Errorf("unread = %d, want 0", after.UnreadCount)
	}
	msg, _ := st.GetMessage(ctx, "t1", conv.ID, out.ID)
	if msg.Status != domain.StatusSent {
		t.Errorf("outbound status = %s, admin read must not mark READ", msg.Status)
	}
	if _, err := st.MarkConversationRead(ctx, "t1", "missing"); !errors.Is(err, ErrNotFound) {
		t.Errorf("missing conversation err = %v, want ErrNotFound", err)
	}
	if _, err := st.MarkConversationRead(ctx, "other-tenant", conv.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("cross-tenant err = %v, want ErrNotFound", err)
	}
}

// Visitor read: missing conversation errors; existing with no
// outbound succeeds with nil latest (Node readThrough undefined).
func TestMarkOutboundReadVisitorSemantics(t *testing.T) {
	ctx := context.Background()
	st := NewMemoryStore()
	if _, err := st.MarkOutboundRead(ctx, "t1", "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing err = %v", err)
	}
	conv := st.SeedConversation("t1", "conn", domain.ChannelWebsite, "v1", nil)
	latest, err := st.MarkOutboundRead(ctx, "t1", conv.ID)
	if err != nil || latest != nil {
		t.Fatalf("no-outbound = %v %v, want nil nil", latest, err)
	}
}

// Catalog resolution: input order, dedupe/cap, inactive skipped,
// Node error texts.
func TestResolveCatalogMemory(t *testing.T) {
	ctx := context.Background()
	st := NewMemoryStore()
	st.SeedCatalogProduct("t1", domain.CatalogProduct{ProductID: "p1", Name: "One", Price: 10}, true)
	st.SeedCatalogProduct("t1", domain.CatalogProduct{ProductID: "p2", Name: "Two", Price: 20}, false)
	st.SeedCatalogProduct("t1", domain.CatalogProduct{ProductID: "p3", Name: "Three", Price: 30}, true)

	catalog, err := st.ResolveCatalog(ctx, "t1", []string{" p3 ", "p1", "p3", "p2", "ghost"})
	if err != nil {
		t.Fatal(err)
	}
	if len(catalog.Products) != 2 || catalog.Products[0].ProductID != "p3" || catalog.Products[1].ProductID != "p1" {
		t.Fatalf("catalog = %+v", catalog.Products)
	}
	if _, err := st.ResolveCatalog(ctx, "t1", []string{" ", ""}); !errors.Is(err, domain.ErrCatalogEmpty) {
		t.Errorf("empty err = %v", err)
	}
	if _, err := st.ResolveCatalog(ctx, "t1", []string{"p2"}); !errors.Is(err, domain.ErrCatalogNoProducts) {
		t.Errorf("inactive-only err = %v", err)
	}
	if _, err := st.ResolveCatalog(ctx, "other", []string{"p1"}); !errors.Is(err, domain.ErrCatalogNoProducts) {
		t.Errorf("cross-tenant err = %v", err)
	}
}

// Resume stamping: mediaId with no Media row -> expired; seeded
// media stays unstamped; blocked stays blocked.
func TestMessagesAfterAttachmentStamping(t *testing.T) {
	ctx := context.Background()
	st := NewMemoryStore()
	conv := st.SeedConversation("t1", "conn", domain.ChannelWebsite, "v1", nil)
	mk := func(mediaID string) {
		_, _, err := st.CreateMessage(ctx, &domain.Message{
			TenantID: "t1", ConversationID: conv.ID, Direction: domain.DirectionOutbound,
			Body: "", Status: domain.StatusSent,
			Attachment: &domain.Attachment{Kind: "image", URL: "/x.jpg", MediaID: &mediaID},
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	mk("gone")
	mk("alive")
	st.SeedMedia("t1", "alive")
	rows, _, err := st.MessagesAfter(ctx, "t1", conv.ID, "", false, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d", len(rows))
	}
	byMedia := map[string]*domain.Message{}
	for _, m := range rows {
		byMedia[*m.Attachment.MediaID] = m
	}
	if st := byMedia["gone"].Attachment.Status; st == nil || *st != "expired" {
		t.Errorf("gone media status = %v, want expired", st)
	}
	if st := byMedia["alive"].Attachment.Status; st != nil {
		t.Errorf("alive media status = %v, want nil", *st)
	}
	// Sender names ride along on resume (attachSenderNames parity).
	if byMedia["gone"].SenderName == nil || *byMedia["gone"].SenderName != "Staff" {
		t.Errorf("senderName = %v", byMedia["gone"].SenderName)
	}
}
