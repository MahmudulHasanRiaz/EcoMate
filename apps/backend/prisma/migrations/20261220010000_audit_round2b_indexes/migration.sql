-- Deep audit round2 slice B (2026-12-20): indexes for hot filters
-- verified in code that had no covering index.
--
-- - Category children / descendant walks:
--   WHERE tenant_id = $1 AND "parentId" IN (...) ORDER BY
--   "sortOrder" (categories.service findAll/findOne children
--   include, getCategoryWithDescendants level loop, delete
--   reparent updateMany). Only [tenant_id] existed.
-- - OrderItemComboComponent by product/variant:
--   WHERE "productId" = $1 [AND "variantId" = $2] AND
--   "managedStockReserved" (products.service mode-change release,
--   q8-settle). Sibling OrderItem has [tenant_id, productId] +
--   [tenant_id, variantId]; the combo table had neither, so both
--   paths scanned the tenant's whole combo-component history.
-- - GoodsReceiptNoteItem by GRN / purchase item: every GRN read
--   (Prisma items include + Drizzle grnId = ANY(...)) and the
--   prior-received-qty lookups by "purchaseItemId" scanned the
--   tenant's GRN items; only [tenant_id] existed.
-- - BlockedIp/BlockedPhone admin list ORDER BY "blockedAt" DESC
--   (now capped + search-pushed in the service): no blockedAt
--   index, so the sort scanned/sorted the tenant's entries.
-- - PhysicalReservation / ComboComponentPhysicalReservation by
--   product+status (stock screen reservationWhere, product FK
--   cascade): only [tenant_id, orderId] + [tenant_id, status].
-- - Customer search partial-digit branch: "User"."phoneNumber"
--   contains + "CustomerPhone".phone contains (customers.service
--   customerSearchPlan) had no pg_trgm GIN index, unlike every
--   sibling contains search (20261207120000). B-tree on
--   [tenant_id, phoneNumber] / unique [tenant_id, phone] cannot
--   serve a leading-wildcard LIKE.
--
-- Plain CREATE INDEX (repo convention, cf. 20261209090000):
-- lock_timeout fails fast instead of queueing behind a long
-- query; IF NOT EXISTS keeps re-apply idempotent.
-- resolve-failed-migrations.sh probes all ten index names.

SET lock_timeout = '3s';

CREATE INDEX IF NOT EXISTS "Category_tenant_id_parentId_sortOrder_idx" ON "Category"("tenant_id", "parentId", "sortOrder");
CREATE INDEX IF NOT EXISTS "OrderItemComboComponent_tenant_id_productId_variantId_idx" ON "OrderItemComboComponent"("tenant_id", "productId", "variantId");
CREATE INDEX IF NOT EXISTS "GoodsReceiptNoteItem_tenant_id_grnId_idx" ON "GoodsReceiptNoteItem"("tenant_id", "grnId");
CREATE INDEX IF NOT EXISTS "GoodsReceiptNoteItem_tenant_id_purchaseItemId_idx" ON "GoodsReceiptNoteItem"("tenant_id", "purchaseItemId");
CREATE INDEX IF NOT EXISTS "BlockedIp_tenant_id_blockedAt_idx" ON "BlockedIp"("tenant_id", "blockedAt");
CREATE INDEX IF NOT EXISTS "BlockedPhone_tenant_id_blockedAt_idx" ON "BlockedPhone"("tenant_id", "blockedAt");
CREATE INDEX IF NOT EXISTS "PhysicalReservation_tenant_id_productId_status_idx" ON "PhysicalReservation"("tenant_id", "productId", "status");
CREATE INDEX IF NOT EXISTS "ComboComponentPhysicalReservation_tenant_id_productId_status_idx" ON "ComboComponentPhysicalReservation"("tenant_id", "productId", "status");
CREATE INDEX IF NOT EXISTS "UserProfile_phoneNumber_trgm_idx" ON "User" USING GIN ("phoneNumber" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "CustomerPhone_phone_trgm_idx" ON "CustomerPhone" USING GIN ("phone" gin_trgm_ops);
