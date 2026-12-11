-- Total Activity Logs (micro add-on admin_activity_logs): unified
-- who/when/what across admin. Domain timelines (OrderStaffEvent,
-- InventoryLog, MarketingAuditLog, InboxAuditLog) stay separate and
-- unchanged; their history is projected here once at backfill so the
-- new screen is useful on day one. New writes come from the global
-- ActivityLogInterceptor (staff mutations) + session-ping (sign-in).

CREATE TABLE "AdminActivityLog" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "actorUserId" TEXT,
    "actorName" TEXT NOT NULL,
    "actorEmail" TEXT,
    "actorRole" TEXT,
    "action" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "entityLabel" TEXT,
    "summary" TEXT NOT NULL,
    "method" TEXT,
    "path" TEXT,
    "statusCode" INTEGER,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdminActivityLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AdminActivityLog_tenant_id_createdAt_idx" ON "AdminActivityLog"("tenant_id", "createdAt");
CREATE INDEX "AdminActivityLog_tenant_id_actorUserId_createdAt_idx" ON "AdminActivityLog"("tenant_id", "actorUserId", "createdAt");
CREATE INDEX "AdminActivityLog_tenant_id_category_createdAt_idx" ON "AdminActivityLog"("tenant_id", "category", "createdAt");
CREATE INDEX "AdminActivityLog_tenant_id_entityType_entityId_idx" ON "AdminActivityLog"("tenant_id", "entityType", "entityId");
-- Search (summary/actor) via pg_trgm; leakproof marking already applied
-- by 20261208180000 so RLS + ILIKE stays index-usable.
CREATE INDEX "AdminActivityLog_summary_trgm_idx" ON "AdminActivityLog" USING gin ("summary" gin_trgm_ops);
CREATE INDEX "AdminActivityLog_actorName_trgm_idx" ON "AdminActivityLog" USING gin ("actorName" gin_trgm_ops);

ALTER TABLE "AdminActivityLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AdminActivityLog" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AdminActivityLog";
CREATE POLICY tenant_isolation ON "AdminActivityLog"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "AdminActivityLog";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "AdminActivityLog"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

-- Backfill projection (runs as migration owner; tenant_id copied
-- explicitly per row, guard trigger would need app.tenant_id set, so
-- disable it only for these inserts inside this transaction).
ALTER TABLE "AdminActivityLog" DISABLE TRIGGER tenant_id_guard;

INSERT INTO "AdminActivityLog" ("tenant_id","id","actorUserId","actorName","action","category","entityType","entityId","summary","metadata","createdAt")
SELECT "tenant_id", gen_random_uuid()::text, "userId", 'Staff',
       'order.' || lower("action"), 'Orders', 'orders', "orderId",
       'Order ' || replace(lower("action"), '_', ' ') ||
         CASE WHEN "toStatus" IS NOT NULL THEN ' → ' || "toStatus" ELSE '' END,
       jsonb_build_object('source','OrderStaffEvent','fromStatus',"fromStatus",'toStatus',"toStatus"),
       "createdAt"
FROM "OrderStaffEvent";

INSERT INTO "AdminActivityLog" ("tenant_id","id","actorUserId","actorName","action","category","entityType","entityId","summary","metadata","createdAt")
SELECT "tenant_id", gen_random_uuid()::text, NULL,
       COALESCE(NULLIF("performedBy", ''), 'System'),
       'inventory.' || lower("type"), 'Inventory', 'products',
       COALESCE("productId", "variantId", "comboId"),
       'Stock ' || replace(lower("type"), '_', ' ') || ' ' ||
         CASE WHEN "quantity" >= 0 THEN '+' ELSE '' END || "quantity"::text ||
         CASE WHEN "reason" IS NOT NULL THEN ' · ' || "reason" ELSE '' END,
       jsonb_build_object('source','InventoryLog','quantity',"quantity",'type',"type"),
       "createdAt"
FROM "InventoryLog";

INSERT INTO "AdminActivityLog" ("tenant_id","id","actorUserId","actorName","actorEmail","action","category","entityType","entityId","summary","metadata","createdAt")
SELECT "tenant_id", gen_random_uuid()::text, "actorId",
       COALESCE(NULLIF("actorEmail", ''), 'Staff'), "actorEmail",
       'marketing.' || lower("action"), 'Marketing', "entityType", "entityId",
       'Marketing ' || replace(lower("action"), '_', ' ') || ' · ' || "entityType",
       jsonb_build_object('source','MarketingAuditLog'),
       "createdAt"
FROM "MarketingAuditLog";

INSERT INTO "AdminActivityLog" ("tenant_id","id","actorUserId","actorName","action","category","entityType","entityId","summary","metadata","createdAt")
SELECT "tenant_id", gen_random_uuid()::text, "actorUserId", 'Staff',
       'inbox.' || lower("action"), 'Inbox', 'inbox', "entityId",
       'Inbox ' || replace(lower("action"), '_', ' '),
       jsonb_build_object('source','InboxAuditLog','channel',"channel"),
       "createdAt"
FROM "InboxAuditLog";

ALTER TABLE "AdminActivityLog" ENABLE TRIGGER tenant_id_guard;
