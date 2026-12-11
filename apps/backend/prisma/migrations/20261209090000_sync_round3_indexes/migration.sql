-- Round 3 — Shopify/e-commerce sync DB optimisation (2026-12-09).
--
-- Indexes for the sync hot paths verified against live query shapes:
-- - SyncRunItem run items / per-product history / per-store latest:
--   WHERE tenant_id = $1 AND runId|storeId[, productId] = $2
--   ORDER BY createdAt DESC LIMIT 100..5000. The two pre-existing
--   composites are strict prefixes of the new ones, so they are
--   dropped after the replacements exist (same transaction — no
--   window without cover, no permanent write amplification).
-- - StoreWebhookDelivery retention purge: WHERE lastSeenAt < cutoff
--   (daily, now multi-batch — the scan must be an index range).
-- - Media ingestFromUrl dedupe (tenantId, sourceUrl) and the default
--   library browse sort (tenantId, createdAt DESC).
--
-- Plain CREATE INDEX takes a short ACCESS EXCLUSIVE lock per index
-- (repo convention, cf. 20261207120000); lock_timeout fails fast
-- instead of queueing behind a long-running query. On a production
-- table with millions of rows, build CONCURRENTLY out of band instead.
-- resolve-failed-migrations.sh probes all six new index names plus
-- the two dropped ones.

SET lock_timeout = '3s';

CREATE INDEX "SyncRunItem_tenant_id_runId_createdAt_idx" ON "SyncRunItem"("tenant_id", "runId", "createdAt");
CREATE INDEX "SyncRunItem_tenant_id_storeId_productId_createdAt_idx" ON "SyncRunItem"("tenant_id", "storeId", "productId", "createdAt");
CREATE INDEX "SyncRunItem_tenant_id_storeId_createdAt_idx" ON "SyncRunItem"("tenant_id", "storeId", "createdAt");
CREATE INDEX "StoreWebhookDelivery_tenant_id_lastSeenAt_idx" ON "StoreWebhookDelivery"("tenant_id", "lastSeenAt");
CREATE INDEX "Media_tenant_id_sourceUrl_idx" ON "Media"("tenant_id", "sourceUrl");
CREATE INDEX "Media_tenant_id_createdAt_idx" ON "Media"("tenant_id", "createdAt");

DROP INDEX "SyncRunItem_tenant_id_runId_idx";
DROP INDEX "SyncRunItem_tenant_id_storeId_productId_idx";
