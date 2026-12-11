package store

import (
	"context"
	"errors"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
)

// Step 3 PG paths: catalog snapshot SQL (price precedence, variant
// names, inactive/cross-tenant exclusion), admin mark-read, and
// attachment stamping against the real Media table.
func TestPostgresCatalogReadAndStamping(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()

	admin := c.Admin(t)
	tx, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, c.TenantA); err != nil {
		t.Fatal(err)
	}
	seed := []string{
		`INSERT INTO "Product" (tenant_id, id, name, slug, "basePrice", "salePrice", "effectivePrice", images, "isActive")
		 VALUES ($1::uuid, 'prod-1', 'Widget', 'widget', 1000, 800, 900, '[{"url":"/img/widget.jpg"}]'::jsonb, true)`,
		`INSERT INTO "Product" (tenant_id, id, name, slug, "basePrice", "effectivePrice", images, "isActive")
		 VALUES ($1::uuid, 'prod-off', 'Retired', 'retired', 500, 500, '[]'::jsonb, false)`,
		`INSERT INTO "ProductVariant" (tenant_id, id, "productId", "sortOrder", price, "salePrice", "isActive")
		 VALUES ($1::uuid, 'var-1', 'prod-1', 0, 850, NULL, true)`,
		`INSERT INTO "AttributeValue" (tenant_id, id, value, "attributeId") VALUES ($1::uuid, 'av-red', 'Red', 'attr-color')`,
		`INSERT INTO "AttributeValue" (tenant_id, id, value, "attributeId") VALUES ($1::uuid, 'av-l', 'L', 'attr-size')`,
		`INSERT INTO "ProductVariantAttributeValue" (tenant_id, id, "variantId", "attributeValueId")
		 VALUES ($1::uuid, 'pvav-1', 'var-1', 'av-red')`,
		`INSERT INTO "ProductVariantAttributeValue" (tenant_id, id, "variantId", "attributeValueId")
		 VALUES ($1::uuid, 'pvav-2', 'var-1', 'av-l')`,
		`INSERT INTO "Media" (tenant_id, id, filename, url, "mimeType", size)
		 VALUES ($1::uuid, 'media-alive', 'x.jpg', '/x.jpg', 'image/jpeg', 123)`,
	}
	for _, q := range seed {
		if _, err := tx.Exec(ctx, q, c.TenantA); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	catalog, err := s.ResolveCatalog(ctx, c.TenantA, []string{"prod-1", "prod-off"})
	if err != nil {
		t.Fatal(err)
	}
	if len(catalog.Products) != 1 {
		t.Fatalf("products = %+v, want only active prod-1", catalog.Products)
	}
	p := catalog.Products[0]
	// price = salePrice ?? effectivePrice ?? basePrice = 800.
	if p.Price != 800 || p.Name != "Widget" || p.URL == nil || *p.URL != "/product/widget" ||
		p.ImageURL == nil || *p.ImageURL != "/img/widget.jpg" {
		t.Errorf("snapshot = %+v", p)
	}
	if len(p.Variants) != 1 || p.Variants[0].Price != 850 {
		t.Errorf("variants = %+v, want price 850 (variant price)", p.Variants)
	}
	if p.VariantID == nil || *p.VariantID != "var-1" || p.VariantName == nil ||
		(*p.VariantName != "Red / L" && *p.VariantName != "L / Red") {
		t.Errorf("variant label = %v %v", p.VariantID, p.VariantName)
	}
	// Cross-tenant: B sees no products.
	if _, err := s.ResolveCatalog(ctx, c.TenantB, []string{"prod-1"}); !errors.Is(err, domain.ErrCatalogNoProducts) {
		t.Errorf("cross-tenant catalog err = %v", err)
	}

	// Admin mark-read + visitor read + stamping on a real conversation.
	res, err := s.IngestInbound(ctx, IngestParams{
		TenantID: c.TenantA, Channel: "WEBSITE", ConnectionID: pgtest.ConnWebsiteA,
		ExternalThreadID: "thread-web", ExternalMessageID: "mid-web-1",
		Body: "hello", ProviderEventID: "WEBSITE:mid-web-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	convID := res.Conversation.ID
	channel, err := s.MarkConversationRead(ctx, c.TenantA, convID)
	if err != nil || channel != "WEBSITE" {
		t.Fatalf("admin mark read = %q %v", channel, err)
	}
	conv, _ := s.GetConversation(ctx, c.TenantA, convID)
	if conv.UnreadCount != 0 {
		t.Errorf("unread = %d after admin read", conv.UnreadCount)
	}
	if _, err := s.MarkConversationRead(ctx, c.TenantA, "missing"); !errors.Is(err, ErrNotFound) {
		t.Errorf("missing mark read err = %v", err)
	}
	// No outbound yet: visitor read succeeds with nil latest.
	if latest, err := s.MarkOutboundRead(ctx, c.TenantA, convID); err != nil || latest != nil {
		t.Errorf("visitor read no-outbound = %v %v", latest, err)
	}

	alive, gone := "media-alive", "media-gone"
	for _, mediaID := range []string{alive, gone} {
		mid := mediaID
		if _, _, err := s.CreateMessage(ctx, &domain.Message{
			TenantID: c.TenantA, ConversationID: convID, Direction: domain.DirectionOutbound,
			Status:     domain.StatusSent,
			Attachment: &domain.Attachment{Kind: "image", URL: "/x.jpg", MediaID: &mid},
		}); err != nil {
			t.Fatal(err)
		}
	}
	rows, _, err := s.MessagesAfter(ctx, c.TenantA, convID, "", false, 100)
	if err != nil {
		t.Fatal(err)
	}
	stamped := map[string]string{}
	for _, m := range rows {
		if m.Attachment != nil && m.Attachment.MediaID != nil {
			status := ""
			if m.Attachment.Status != nil {
				status = *m.Attachment.Status
			}
			stamped[*m.Attachment.MediaID] = status
		}
	}
	if stamped[alive] != "" || stamped[gone] != "expired" {
		t.Errorf("stamping = %v, want alive unstamped, gone expired", stamped)
	}
}
