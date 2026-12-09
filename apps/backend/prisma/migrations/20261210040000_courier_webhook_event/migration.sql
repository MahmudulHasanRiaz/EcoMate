-- Go courier webhook intake (2026-12-10, courier-go-webhook GO-DESIGN §3.4):
-- CourierWebhookEvent is the durable ledger / work queue written by go-api
-- at intake (resolve tenant -> verify -> insert -> ack) and drained by the
-- Node CourierWebhookConsumerService (poll-claim, SKIP LOCKED) through the
-- existing CourierWebhookService handlers. Dark by default: with
-- COURIER_WEBHOOK_GO_ENABLED / COURIER_WEBHOOK_CONSUMER_ENABLED off, no
-- writer and no reader exist and this table stays empty.
--
-- Dedupe authority is the UNIQUE(tenant_id, courier, dedupeKey) index on the
-- sender's Idempotency-Key only (NULL = keyless, Postgres treats NULLs as
-- distinct, so keyless deliveries are never deduped — parity with the
-- synchronous Node path). Query string and auth headers are never stored.

CREATE TABLE "CourierWebhookEvent" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "courier" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "dedupeKey" TEXT,
    "rawBody" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "authResult" TEXT NOT NULL,
    "credentialSetId" TEXT,
    "correlationId" TEXT NOT NULL,
    "sourceIp" TEXT,
    "consignmentId" TEXT,
    "invoice" TEXT,
    "notificationType" TEXT,
    "attemptId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "lockedBy" TEXT,
    "lastError" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "CourierWebhookEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CourierWebhookEvent_courier_check" CHECK (
        "courier" IN ('steadfast', 'pathao', 'redx', 'carrybee')
    ),
    CONSTRAINT "CourierWebhookEvent_status_check" CHECK (
        "status" IN ('PENDING', 'PROCESSING', 'PROCESSED', 'DEAD')
    )
);

CREATE UNIQUE INDEX "CourierWebhookEvent_tenant_id_courier_dedupeKey_key"
    ON "CourierWebhookEvent"("tenant_id", "courier", "dedupeKey");
-- Consumer claim query (due PENDING / stale PROCESSING, oldest first).
CREATE INDEX "CourierWebhookEvent_tenant_id_status_nextAttemptAt_idx"
    ON "CourierWebhookEvent"("tenant_id", "status", "nextAttemptAt");
-- Per-consignment ordering guard (NOT EXISTS earlier open row).
CREATE INDEX "CourierWebhookEvent_tenant_id_courier_consignmentId_receivedAt_idx"
    ON "CourierWebhookEvent"("tenant_id", "courier", "consignmentId", "receivedAt");
CREATE INDEX "CourierWebhookEvent_tenant_id_receivedAt_idx"
    ON "CourierWebhookEvent"("tenant_id", "receivedAt");

-- Tenant isolation (0002_rls_and_tenant_guards template).
ALTER TABLE "CourierWebhookEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CourierWebhookEvent" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "CourierWebhookEvent";
CREATE POLICY tenant_isolation ON "CourierWebhookEvent"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "CourierWebhookEvent";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "CourierWebhookEvent"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
