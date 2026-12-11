-- Slice C — indexing + scalability (2026-12-07). Tenant-first composite
-- B-tree indexes for every hot tenant list (filter + createdAt/lastSeenAt/
-- updatedAt sort) plus pg_trgm GIN indexes for every `contains` search
-- branch that had no trigram cover. Purely additive: 35 CREATE INDEX,
-- no column/table changes, no data rewrite.
--
-- EXPLAIN reasoning per index (verified on the disposable DB, see slice-C
-- report): each composite lets the planner serve
--   WHERE tenant_id = $1 AND <filter> ORDER BY <sort> LIMIT n
-- (and the count(*) over the same WHERE) as an index-only range scan in
-- sort order instead of a tenant-wide scan + sort / heap filter. The GIN
-- indexes turn `ILIKE '%q%'` branches into bitmap scans; the planner
-- BitmapAnds them with the tenant btree (a uuid leading column has no GIN
-- opclass, so tenant-first GIN composites are not expressible — the
-- BitmapAnd is the correct design, same as the pre-existing trgm indexes).
--
-- NOTE: plain CREATE INDEX takes a short ACCESS EXCLUSIVE lock per index.
-- Fine on staging and on tenants at current scale; on a production table
-- with millions of rows, build the same indexes CONCURRENTLY out of band
-- instead of running this migration under load.
--
-- CreateIndex
CREATE INDEX "User_tenant_id_role_createdAt_idx" ON "User"("tenant_id", "role", "createdAt");

-- CreateIndex
CREATE INDEX "UserProfile_firstName_trgm_idx" ON "User" USING GIN ("firstName" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "UserProfile_lastName_trgm_idx" ON "User" USING GIN ("lastName" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "UserProfile_email_trgm_idx" ON "User" USING GIN ("email" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "betterAuthUser_name_trgm_idx" ON "better_auth_users" USING GIN ("name" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "betterAuthUser_email_trgm_idx" ON "better_auth_users" USING GIN ("email" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "CustomerProfile_phone_trgm_idx" ON "CustomerProfile" USING GIN ("phone" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "Product_tenant_id_status_createdAt_idx" ON "Product"("tenant_id", "status", "createdAt");

-- CreateIndex
CREATE INDEX "Product_tenant_id_categoryId_createdAt_idx" ON "Product"("tenant_id", "categoryId", "createdAt");

-- CreateIndex
CREATE INDEX "Combo_tenant_id_createdAt_idx" ON "Combo"("tenant_id", "createdAt");

-- CreateIndex
CREATE INDEX "Order_tenant_id_statusId_createdAt_idx" ON "Order"("tenant_id", "statusId", "createdAt");

-- CreateIndex
CREATE INDEX "Order_tenant_id_paymentStatus_createdAt_idx" ON "Order"("tenant_id", "paymentStatus", "createdAt");

-- CreateIndex
CREATE INDEX "Order_tenant_id_customerId_createdAt_idx" ON "Order"("tenant_id", "customerId", "createdAt");

-- CreateIndex
CREATE INDEX "Order_tenant_id_kind_createdAt_idx" ON "Order"("tenant_id", "kind", "createdAt");

-- CreateIndex
CREATE INDEX "Order_tenant_id_assignedToId_createdAt_idx" ON "Order"("tenant_id", "assignedToId", "createdAt");

-- CreateIndex
CREATE INDEX "Order_courierConsignmentId_trgm_idx" ON "Order" USING GIN ("courierConsignmentId" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "Order_courierTrackingCode_trgm_idx" ON "Order" USING GIN ("courierTrackingCode" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "Order_guestPhone_trgm_idx" ON "Order" USING GIN ("guestPhone" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "Payment_tenant_id_status_createdAt_idx" ON "Payment"("tenant_id", "status", "createdAt");

-- CreateIndex
CREATE INDEX "CheckoutLead_tenant_id_status_lastSeenAt_idx" ON "CheckoutLead"("tenant_id", "status", "lastSeenAt");

-- CreateIndex
CREATE INDEX "CheckoutLead_tenant_id_assignedToId_lastSeenAt_idx" ON "CheckoutLead"("tenant_id", "assignedToId", "lastSeenAt");

-- CreateIndex
CREATE INDEX "Dispatch_tenant_id_status_createdAt_idx" ON "Dispatch"("tenant_id", "status", "createdAt");

-- CreateIndex
CREATE INDEX "Dispatch_tenant_id_courier_createdAt_idx" ON "Dispatch"("tenant_id", "courier", "createdAt");

-- CreateIndex
CREATE INDEX "Dispatch_consignmentId_trgm_idx" ON "Dispatch" USING GIN ("consignmentId" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "Dispatch_trackingCode_trgm_idx" ON "Dispatch" USING GIN ("trackingCode" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "PhysicalInventoryLedger_tenant_id_type_createdAt_idx" ON "PhysicalInventoryLedger"("tenant_id", "type", "createdAt");

-- CreateIndex
CREATE INDEX "PhysicalInventoryLedger_tenant_id_warehouseId_createdAt_idx" ON "PhysicalInventoryLedger"("tenant_id", "warehouseId", "createdAt");

-- CreateIndex
CREATE INDEX "Employee_tenant_id_createdAt_idx" ON "Employee"("tenant_id", "createdAt");

-- CreateIndex
CREATE INDEX "Employee_tenant_id_status_createdAt_idx" ON "Employee"("tenant_id", "status", "createdAt");

-- CreateIndex
CREATE INDEX "InboxConversation_tenant_id_updatedAt_idx" ON "InboxConversation"("tenant_id", "updatedAt");

-- CreateIndex
CREATE INDEX "InboxConversation_tenant_id_status_updatedAt_idx" ON "InboxConversation"("tenant_id", "status", "updatedAt");

-- CreateIndex
CREATE INDEX "InboxConversation_tenant_id_createdAt_idx" ON "InboxConversation"("tenant_id", "createdAt");

-- CreateIndex
CREATE INDEX "InboxConversation_customerName_trgm_idx" ON "InboxConversation" USING GIN ("customerName" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "InboxConversation_customerPhone_trgm_idx" ON "InboxConversation" USING GIN ("customerPhone" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "InboxConversation_lastMessagePreview_trgm_idx" ON "InboxConversation" USING GIN ("lastMessagePreview" gin_trgm_ops);
