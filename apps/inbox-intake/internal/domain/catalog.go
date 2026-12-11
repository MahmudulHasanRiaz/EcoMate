package domain

import (
	"errors"
	"strings"
)

// Catalog is the metadata.catalog snapshot Node's
// resolveCatalogProducts stores on a message (inbox.service.ts):
// product cards render from the snapshot even if the product later
// changes or is deleted. Field nullability matches Node exactly
// (variantId/variantName/imageUrl/variants are explicit nulls).
type Catalog struct {
	Products []CatalogProduct `json:"products" msgpack:"products"`
}

// CatalogProduct is one snapshot card.
type CatalogProduct struct {
	ProductID   string           `json:"productId" msgpack:"productId"`
	VariantID   *string          `json:"variantId" msgpack:"variantId"`
	VariantName *string          `json:"variantName" msgpack:"variantName"`
	Name        string           `json:"name" msgpack:"name"`
	Price       float64          `json:"price" msgpack:"price"`
	ImageURL    *string          `json:"imageUrl" msgpack:"imageUrl"`
	URL         *string          `json:"url" msgpack:"url"`
	Variants    []CatalogVariant `json:"variants" msgpack:"variants"`
}

// CatalogVariant is one selectable variant on a catalog card.
type CatalogVariant struct {
	VariantID   string  `json:"variantId" msgpack:"variantId"`
	VariantName string  `json:"variantName" msgpack:"variantName"`
	Price       float64 `json:"price" msgpack:"price"`
}

// Catalog resolution errors (Node BadRequestException texts verbatim).
var (
	//nolint:staticcheck // ST1005: text mirrors Node verbatim.
	ErrCatalogEmpty = errors.New("catalogProductIds is empty")
	//nolint:staticcheck // ST1005: text mirrors Node verbatim.
	ErrCatalogNoProducts = errors.New("No active products found")
)

// CleanCatalogIDs mirrors Node's id cleaning in
// resolveCatalogProducts: trim, drop empties, dedupe keeping first
// occurrence, cap at 20.
func CleanCatalogIDs(ids []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
		if len(out) == 20 {
			break
		}
	}
	return out
}
