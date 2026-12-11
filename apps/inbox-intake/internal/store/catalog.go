package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/jackc/pgx/v5"
)

// MarkConversationRead is the admin read: unreadCount = 0 only
// (Node updateConversation markRead). Returns the channel for the
// inbox.read / inbox.updated events.
func (s *PostgresStore) MarkConversationRead(ctx context.Context, tenantID, conversationID string) (string, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var channel string
	err = tx.QueryRow(ctx, `
		UPDATE "InboxConversation"
		SET "unreadCount" = 0, "staffReadThroughAt" = $3, "updatedAt" = $3
		WHERE tenant_id = $1::uuid AND id = $2
		RETURNING channel`, tenantID, conversationID, nowMS()).Scan(&channel)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("mark conversation read: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	return channel, nil
}

// ResolveCatalog mirrors Node's resolveCatalogProducts: active
// products only, input order preserved, snapshot of name / price
// (salePrice ?? effectivePrice ?? basePrice) / first image / product
// URL / active variants (salePrice ?? price ?? product salePrice ??
// basePrice, names joined "Red / L"). One tenant transaction, three
// bounded queries (products, variants, variant names) — Node does
// one variantNames query per product; the snapshot is identical.
func (s *PostgresStore) ResolveCatalog(ctx context.Context, tenantID string, productIDs []string) (*domain.Catalog, error) {
	ids := domain.CleanCatalogIDs(productIDs)
	if len(ids) == 0 {
		if err := requireTenant(tenantID); err != nil {
			return nil, err
		}
		return nil, domain.ErrCatalogEmpty
	}
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	type productRow struct {
		id, name, slug       string
		salePrice, basePrice *float64
		effectivePrice       float64
		images               []byte
	}
	rows, err := tx.Query(ctx, `
		SELECT id, name, slug, "salePrice"::float8, "effectivePrice"::float8,
		       "basePrice"::float8, images
		FROM "Product"
		WHERE tenant_id = $1::uuid AND id = ANY($2) AND "isActive" = true`,
		tenantID, ids)
	if err != nil {
		return nil, fmt.Errorf("resolve catalog products: %w", err)
	}
	byID := map[string]*productRow{}
	for rows.Next() {
		var p productRow
		if err := rows.Scan(&p.id, &p.name, &p.slug, &p.salePrice, &p.effectivePrice, &p.basePrice, &p.images); err != nil {
			rows.Close()
			return nil, err
		}
		cp := p
		byID[p.id] = &cp
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(byID) == 0 {
		return nil, domain.ErrCatalogNoProducts
	}

	// Active variants for the resolved products, sortOrder order,
	// capped at 20 per product like Node's take: 20.
	type variantRow struct {
		id, productID    string
		price, salePrice *float64
	}
	variantsByProduct := map[string][]variantRow{}
	var variantIDs []string
	vrows, err := tx.Query(ctx, `
		SELECT id, "productId", price::float8, "salePrice"::float8
		FROM "ProductVariant"
		WHERE tenant_id = $1::uuid AND "productId" = ANY($2) AND "isActive" = true
		ORDER BY "sortOrder" ASC`, tenantID, ids)
	if err != nil {
		return nil, fmt.Errorf("resolve catalog variants: %w", err)
	}
	for vrows.Next() {
		var v variantRow
		if err := vrows.Scan(&v.id, &v.productID, &v.price, &v.salePrice); err != nil {
			vrows.Close()
			return nil, err
		}
		if len(variantsByProduct[v.productID]) < 20 {
			variantsByProduct[v.productID] = append(variantsByProduct[v.productID], v)
			variantIDs = append(variantIDs, v.id)
		}
	}
	vrows.Close()
	if err := vrows.Err(); err != nil {
		return nil, err
	}

	// Variant display names from attribute values ("Red / L").
	names := map[string]string{}
	if len(variantIDs) > 0 {
		nrows, err := tx.Query(ctx, `
			SELECT pvav."variantId", av.value
			FROM "ProductVariantAttributeValue" pvav
			JOIN "AttributeValue" av
			  ON av.tenant_id = pvav.tenant_id AND av.id = pvav."attributeValueId"
			WHERE pvav.tenant_id = $1::uuid AND pvav."variantId" = ANY($2)`,
			tenantID, variantIDs)
		if err != nil {
			return nil, fmt.Errorf("resolve catalog variant names: %w", err)
		}
		for nrows.Next() {
			var variantID, value string
			if err := nrows.Scan(&variantID, &value); err != nil {
				nrows.Close()
				return nil, err
			}
			if value == "" {
				continue
			}
			if names[variantID] != "" {
				names[variantID] += " / " + value
			} else {
				names[variantID] = value
			}
		}
		nrows.Close()
		if err := nrows.Err(); err != nil {
			return nil, err
		}
	}

	var items []domain.CatalogProduct
	for _, id := range ids {
		p, ok := byID[id]
		if !ok {
			continue
		}
		var variants []domain.CatalogVariant
		for _, v := range variantsByProduct[id] {
			variants = append(variants, domain.CatalogVariant{
				VariantID:   v.id,
				VariantName: names[v.id],
				Price:       firstFloat(v.salePrice, v.price, p.salePrice, p.basePrice),
			})
		}
		item := domain.CatalogProduct{
			ProductID: p.id,
			Name:      p.name,
			Price:     firstFloat(p.salePrice, &p.effectivePrice, p.basePrice),
			ImageURL:  firstImageURL(p.images),
			URL:       strPtr("/product/" + p.slug),
			Variants:  variants,
		}
		if len(variants) > 0 {
			item.VariantID = strPtr(variants[0].VariantID)
			item.VariantName = strPtr(variants[0].VariantName)
		}
		items = append(items, item)
	}
	if len(items) == 0 {
		return nil, domain.ErrCatalogNoProducts
	}
	return &domain.Catalog{Products: items}, nil
}

func firstFloat(vs ...*float64) float64 {
	for _, v := range vs {
		if v != nil {
			return *v
		}
	}
	return 0
}

// firstImageURL mirrors Node's firstImage: images is a JSON array of
// strings or {url} objects; first truthy wins.
func firstImageURL(raw []byte) *string {
	if len(raw) == 0 {
		return nil
	}
	var list []any
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil
	}
	for _, entry := range list {
		switch v := entry.(type) {
		case string:
			if v != "" {
				return &v
			}
		case map[string]any:
			if u, ok := v["url"].(string); ok && u != "" {
				return &u
			}
		}
	}
	return nil
}
