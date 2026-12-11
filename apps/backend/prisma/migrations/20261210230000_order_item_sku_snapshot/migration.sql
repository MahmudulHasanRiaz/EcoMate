-- OrderItem SKU snapshot (2026-12-10, external-site tracking model §4):
-- content_id = SKU everywhere; the SKU is frozen per order item at order
-- time so a later product/variant SKU edit cannot break Purchase matching
-- against the SKU the external site advertised. Additive + nullable:
-- pre-existing rows stay NULL and Purchase falls back to the live SKU.
ALTER TABLE "OrderItem" ADD COLUMN "skuSnapshot" TEXT;
