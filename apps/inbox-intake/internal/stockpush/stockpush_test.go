package stockpush

import "testing"

func TestCoalescerLatestWinsStaleDropped(t *testing.T) {
	c := NewCoalescer()
	base := Intent{StoreID: "s1", Provider: "woocommerce", ProductID: "p1", RemoteID: "10", Mode: ModeQuantity, Qty: 5, Version: "v1"}
	if !c.Add(base) {
		t.Fatal("first add")
	}
	newer := base
	newer.Qty = 0
	newer.Version = "v2"
	newer.Priority = true
	newer.Verify = true
	if !c.Add(newer) {
		t.Fatal("newer add")
	}
	stale := base
	stale.Qty = 3
	stale.Version = "v1"
	if c.Add(stale) {
		t.Fatal("stale must drop")
	}
	out := c.Drain()
	if len(out) != 1 || out[0].Qty != 0 || !out[0].Verify || c.Dropped() != 1 {
		t.Fatalf("out=%+v dropped=%d", out, c.Dropped())
	}
}

func TestDrainPriorityFirst(t *testing.T) {
	c := NewCoalescer()
	c.Add(Intent{StoreID: "s1", ProductID: "p1", Version: "v1"})
	c.Add(Intent{StoreID: "s2", ProductID: "p2", Version: "v1", Priority: true})
	out := c.Drain()
	if !out[0].Priority {
		t.Fatal("zero/flip first")
	}
}

func TestWooBatchShapes(t *testing.T) {
	body := WooProductBatch([]Intent{
		{RemoteID: "10", Mode: ModeQuantity, Qty: 3},
		{RemoteID: "11", Mode: ModeStatus, InStock: true},
		{RemoteID: "12", VariantID: "v1", Mode: ModeQuantity, Qty: 1}, // excluded
	})
	update := body["update"].([]map[string]any)
	if len(update) != 2 {
		t.Fatalf("update=%v", update)
	}
	if update[0]["manage_stock"] != true || update[0]["stock_quantity"] != 3 || update[0]["stock_status"] != "instock" {
		t.Fatalf("qty shape %v", update[0])
	}
	if update[1]["manage_stock"] != false || update[1]["stock_status"] != "instock" {
		t.Fatalf("status shape %v", update[1])
	}
	if _, leaked := update[1]["stock_quantity"]; leaked {
		t.Fatal("above-band must never send quantity")
	}
}

func TestShopifyQuantitiesSkipsIncomplete(t *testing.T) {
	body := ShopifyQuantities([]Intent{
		{Mode: ModeQuantity, Qty: 0, InventoryItemID: "i1", LocationID: "l1"},
		{Mode: ModeQuantity, Qty: 2}, // missing ids
		{Mode: ModeStatus, InStock: true, InventoryItemID: "i2", LocationID: "l1"},
	})
	q := body["quantities"].([]map[string]any)
	if len(q) != 1 || q[0]["quantity"] != 0 {
		t.Fatalf("q=%v", q)
	}
}

func TestTokenBucketPerStore(t *testing.T) {
	b := NewBuckets(0.0001, 2) // burst 2, negligible refill
	// Burst 2: first two calls consume tokens, third is capped.
	// Sequential statements (Allow has side effects; a chained ||
	// of identical calls is both lint-flagged and unclear).
	if !b.Allow("s1") {
		t.Fatal("first burst call must pass")
	}
	if !b.Allow("s1") {
		t.Fatal("second burst call must pass")
	}
	if b.Allow("s1") {
		t.Fatal("burst cap")
	}
	if !b.Allow("s2") {
		t.Fatal("other store unaffected")
	}
}
