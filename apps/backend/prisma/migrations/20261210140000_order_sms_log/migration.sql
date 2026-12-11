-- Order SMS log (2026-12-10, Slice A backend order SMS): durable,
-- honest record of transactional order confirm/status SMS.
-- Status moves queued -> sent | failed only on platform-relay proof;
-- provider response, segments and consumed balance units are stored.
-- Dedupe authority is UNIQUE(tenant_id, dedupeKey): one row (and one
-- send) per order transition + event type. Dark by default: no
-- NotificationSetting row (channel='sms') means no tenant sends.
-- Templates reuse NotificationSetting (channel='sms',
-- type='order_confirmed'|'order_status', config={template,statuses}) —
-- no new settings table needed.

CREATE TABLE "OrderSmsLog" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "displayId" TEXT,
    "eventType" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "transitionId" TEXT,
    "recipient" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "segments" INTEGER NOT NULL DEFAULT 0,
    "costUnits" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "providerMessageId" TEXT,
    "providerResponse" JSONB,
    "remainingBalanceAfter" INTEGER,
    "error" TEXT,
    "dedupeKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),

    CONSTRAINT "OrderSmsLog_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrderSmsLog_eventType_check" CHECK (
        "eventType" IN ('order_confirmed', 'order_status')
    ),
    CONSTRAINT "OrderSmsLog_status_check" CHECK (
        "status" IN ('queued', 'sent', 'failed')
    )
);

CREATE UNIQUE INDEX "OrderSmsLog_tenant_id_dedupeKey_key"
    ON "OrderSmsLog"("tenant_id", "dedupeKey");
CREATE INDEX "OrderSmsLog_tenant_id_orderId_createdAt_idx"
    ON "OrderSmsLog"("tenant_id", "orderId", "createdAt");
CREATE INDEX "OrderSmsLog_tenant_id_status_createdAt_idx"
    ON "OrderSmsLog"("tenant_id", "status", "createdAt");
CREATE INDEX "OrderSmsLog_tenant_id_createdAt_idx"
    ON "OrderSmsLog"("tenant_id", "createdAt");

-- Tenant isolation (0002_rls_and_tenant_guards template).
ALTER TABLE "OrderSmsLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OrderSmsLog" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "OrderSmsLog";
CREATE POLICY tenant_isolation ON "OrderSmsLog"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "OrderSmsLog";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "OrderSmsLog"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
