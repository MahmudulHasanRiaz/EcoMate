-- Unified Inbox real channel layer: multi-account connections, encrypted
-- provider tokens, message delivery/retry state, webhook idempotency,
-- audit log. Additive + index swaps only.
ALTER TABLE "InboxChannelConnection" ADD COLUMN "accessTokenEnc" TEXT;
ALTER TABLE "InboxChannelConnection" ADD COLUMN "refreshTokenEnc" TEXT;
ALTER TABLE "InboxChannelConnection" ADD COLUMN "tokenExpiresAt" TIMESTAMP(3);
ALTER TABLE "InboxChannelConnection" ADD COLUMN "scopes" TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE "InboxChannelConnection" ADD COLUMN "metadata" JSONB;
UPDATE "InboxChannelConnection" SET "externalAccountId" = 'website' WHERE "channel" = 'WEBSITE' AND "externalAccountId" IS NULL;
DROP INDEX IF EXISTS "InboxChannelConnection_tenant_id_channel_key";
CREATE UNIQUE INDEX "InboxChannelConnection_tenant_id_channel_externalAccountId_key" ON "InboxChannelConnection"("tenant_id", "channel", "externalAccountId");
CREATE INDEX "InboxChannelConnection_tenant_id_channel_status_idx" ON "InboxChannelConnection"("tenant_id", "channel", "status");

DROP INDEX IF EXISTS "InboxConversation_tenant_id_channel_externalThreadId_key";
CREATE UNIQUE INDEX "InboxConversation_tenant_id_connectionId_externalThreadId_key" ON "InboxConversation"("tenant_id", "connectionId", "externalThreadId");
CREATE INDEX "InboxConversation_tenant_id_channel_externalThreadId_idx" ON "InboxConversation"("tenant_id", "channel", "externalThreadId");

ALTER TABLE "InboxMessage" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "InboxMessage" ADD COLUMN "lastError" TEXT;
ALTER TABLE "InboxMessage" ADD COLUMN "metadata" JSONB;
ALTER TABLE "InboxMessage" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
DROP INDEX IF EXISTS "InboxMessage_tenant_id_externalMessageId_idx";
CREATE UNIQUE INDEX "InboxMessage_tenant_id_externalMessageId_key" ON "InboxMessage"("tenant_id", "externalMessageId");
CREATE INDEX "InboxMessage_tenant_id_status_createdAt_idx" ON "InboxMessage"("tenant_id", "status", "createdAt");

CREATE TABLE "InboxWebhookEvent" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InboxWebhookEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InboxWebhookEvent_tenant_id_provider_eventId_key" ON "InboxWebhookEvent"("tenant_id", "provider", "eventId");
CREATE INDEX "InboxWebhookEvent_tenant_id_provider_createdAt_idx" ON "InboxWebhookEvent"("tenant_id", "provider", "createdAt");

CREATE TABLE "InboxAuditLog" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "channel" TEXT,
    "entityId" TEXT,
    "actorUserId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InboxAuditLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InboxAuditLog_tenant_id_action_createdAt_idx" ON "InboxAuditLog"("tenant_id", "action", "createdAt");
CREATE INDEX "InboxAuditLog_tenant_id_entityId_idx" ON "InboxAuditLog"("tenant_id", "entityId");

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['InboxWebhookEvent','InboxAuditLog'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
    END IF;
  END LOOP;
END $$;
