// Package stockpush is the dark Go fan-out executor for stock
// projection pushes (WooCommerce / Shopify / custom bridge).
//
// Stock truth stays Postgres/Nest: desired-state computation
// (threshold banding P13/BR-07, combo, inventory-controlled vs
// managed quantity, version/stale checks, fidelity gates) remains
// in stock-status-sync.service.ts. Nest emits already-decided
// Intents; this package only executes them against provider APIs
// with the properties Nest's current path lacks at launch volume:
//
//   - Latest-wins coalescing per (store, product, variant) by
//     version: a burst of stock changes collapses to one push of
//     the newest projection instead of one job per change.
//   - Per-store token bucket: provider rate limits are per store,
//     so one hot store cannot consume the global budget and a slow
//     store cannot head-of-line block others (today: one global
//     BullMQ limiter 30/s + per-store serial lock for ALL sync).
//   - Batch payload builders: WooCommerce products/batch and
//     variations/batch (one HTTP call per store batch instead of
//     one PUT per product); Shopify inventory quantities grouped
//     per location (builder only — coordinator must verify the
//     GraphQL inventorySetQuantities shape/compareQuantity against
//     the pinned Shopify API version before enabling).
//   - Zero / availability-flip intents sort first and keep their
//     read-back-verify flag; nothing here weakens BR-07.
//
// Intents carry no secrets: the executor resolves store credentials
// through the same internal channel Nest uses, at send time.
package stockpush

import (
	"sort"
	"sync"
	"time"
)

type Mode string

const (
	ModeStatus   Mode = "status"   // Woo above-band: manage_stock=false + stock_status
	ModeQuantity Mode = "quantity" // exact/capped quantity projection
)

// Intent is one decided stock projection for one remote target.
type Intent struct {
	StoreID         string
	Provider        string // woocommerce | shopify | custom
	ProductID       string // EcoMate product id (coalescing identity)
	VariantID       string // "" for product-level
	RemoteID        string // provider product/variation id
	ParentRemoteID  string // variation parent (Woo variations/batch)
	InventoryItemID string // Shopify quantity mode
	LocationID      string // Shopify quantity mode
	Mode            Mode
	Qty             int    // quantity mode (already banded/capped by Nest)
	InStock         bool   // status mode
	Version         string // Nest computeVersion; lexicographically comparable per target
	Priority        bool   // qty==0 or availability flip: push first
	Verify          bool   // read-back verify after push (zero band)
}

func (i Intent) key() string { return i.StoreID + "|" + i.ProductID + "|" + i.VariantID }

// Coalescer keeps only the newest intent per target. An intent with
// an older-or-equal version than the buffered one is dropped as
// stale (never resurrect state — mirrors evaluateTarget STALE_EVENT).
type Coalescer struct {
	mu      sync.Mutex
	pending map[string]Intent
	dropped int
}

func NewCoalescer() *Coalescer { return &Coalescer{pending: map[string]Intent{}} }

// Add buffers intent; returns false when dropped as stale.
func (c *Coalescer) Add(in Intent) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if cur, ok := c.pending[in.key()]; ok && cur.Version >= in.Version {
		c.dropped++
		return false
	}
	c.pending[in.key()] = in
	return true
}

func (c *Coalescer) Dropped() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.dropped
}

func (c *Coalescer) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.pending)
}

// Drain removes and returns all pending intents, priority first,
// then grouped by store (so per-store batching/rate limiting sees
// contiguous runs).
func (c *Coalescer) Drain() []Intent {
	c.mu.Lock()
	out := make([]Intent, 0, len(c.pending))
	for _, in := range c.pending {
		out = append(out, in)
	}
	c.pending = map[string]Intent{}
	c.mu.Unlock()
	sort.Slice(out, func(a, b int) bool {
		if out[a].Priority != out[b].Priority {
			return out[a].Priority
		}
		if out[a].StoreID != out[b].StoreID {
			return out[a].StoreID < out[b].StoreID
		}
		return out[a].key() < out[b].key()
	})
	return out
}

// TokenBucket is a per-store rate limiter. Rate is tokens/second;
// Burst is the bucket capacity. Zero rate means unlimited.
type TokenBucket struct {
	mu     sync.Mutex
	rate   float64
	burst  float64
	tokens float64
	last   time.Time
	now    func() time.Time
}

func NewTokenBucket(ratePerSec, burst float64) *TokenBucket {
	if burst < 1 {
		burst = 1
	}
	return &TokenBucket{rate: ratePerSec, burst: burst, tokens: burst, last: time.Now(), now: time.Now}
}

// Allow consumes one token if available.
func (t *TokenBucket) Allow() bool {
	if t.rate <= 0 {
		return true
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.tokens += now.Sub(t.last).Seconds() * t.rate
	if t.tokens > t.burst {
		t.tokens = t.burst
	}
	t.last = now
	if t.tokens < 1 {
		return false
	}
	t.tokens--
	return true
}

// Buckets manages one TokenBucket per store, created on demand.
type Buckets struct {
	mu      sync.Mutex
	rate    float64
	burst   float64
	byStore map[string]*TokenBucket
}

func NewBuckets(ratePerSec, burst float64) *Buckets {
	return &Buckets{rate: ratePerSec, burst: burst, byStore: map[string]*TokenBucket{}}
}

func (b *Buckets) Allow(storeID string) bool {
	b.mu.Lock()
	tb, ok := b.byStore[storeID]
	if !ok {
		tb = NewTokenBucket(b.rate, b.burst)
		b.byStore[storeID] = tb
	}
	b.mu.Unlock()
	return tb.Allow()
}

// WooProductBatch builds a WooCommerce POST /products/batch body
// ({"update":[...]}) for product-level intents of ONE store,
// byte-shape parity with woocommerce.provider.ts publishStockState /
// publishStockQuantity. Variation intents are excluded (they batch
// per parent via WooVariationBatch).
func WooProductBatch(intents []Intent) map[string]any {
	update := []map[string]any{}
	for _, in := range intents {
		if in.VariantID != "" {
			continue
		}
		update = append(update, wooUpdate(in))
	}
	return map[string]any{"update": update}
}

// WooVariationBatch builds POST /products/{parent}/variations/batch
// for variation intents sharing one parent.
func WooVariationBatch(intents []Intent) map[string]any {
	update := []map[string]any{}
	for _, in := range intents {
		if in.VariantID == "" {
			continue
		}
		update = append(update, wooUpdate(in))
	}
	return map[string]any{"update": update}
}

func wooUpdate(in Intent) map[string]any {
	if in.Mode == ModeQuantity {
		qty := in.Qty
		if qty < 0 {
			qty = 0
		}
		status := "outofstock"
		if qty > 0 {
			status = "instock"
		}
		return map[string]any{
			"id": in.RemoteID, "manage_stock": true,
			"stock_quantity": qty, "stock_status": status,
		}
	}
	status := "outofstock"
	if in.InStock {
		status = "instock"
	}
	// Above-band: disarm management so Woo does not re-derive the
	// status from quantity 0 (validate_props); never send quantity.
	return map[string]any{
		"id": in.RemoteID, "manage_stock": false, "stock_status": status,
	}
}

// ShopifyQuantities groups quantity intents for one location into
// the inventorySetQuantities input shape. BUILDER ONLY: verify
// against the pinned Shopify API version (compareQuantity semantics
// changed across versions) and the aggregate-across-locations rule
// in shopify.provider.ts setLevel (managed = max(0, target-others))
// before enabling; Nest must pre-apply that delta or the executor
// must read levels first. Intents without item/location are skipped.
func ShopifyQuantities(intents []Intent) map[string]any {
	quantities := []map[string]any{}
	for _, in := range intents {
		if in.Mode != ModeQuantity || in.InventoryItemID == "" || in.LocationID == "" {
			continue
		}
		qty := in.Qty
		if qty < 0 {
			qty = 0
		}
		quantities = append(quantities, map[string]any{
			"inventoryItemId": in.InventoryItemID,
			"locationId":      in.LocationID,
			"quantity":        qty,
		})
	}
	return map[string]any{
		"name": "available", "reason": "correction", "quantities": quantities,
	}
}

// GroupByStore splits drained intents into per-store runs for
// batching + per-store rate limiting.
func GroupByStore(intents []Intent) map[string][]Intent {
	out := map[string][]Intent{}
	for _, in := range intents {
		out[in.StoreID] = append(out[in.StoreID], in)
	}
	return out
}
