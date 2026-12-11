-- Unified Inbox V1 foundation (roadmap §7): channel connections,
-- conversations, messages, tags, saved replies, auto-reply rules.
-- Additive only; RLS pattern mirrors 20261203230000_sales_channel_entities_pos.
-- Provider secrets are never stored in these tables (credentialRef is a
-- non-secret reference only).

CREATE TABLE "InboxChannelConnection" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NOT_CONFIGURED',
    "externalAccountId" TEXT,
    "displayName" TEXT,
    "credentialRef" TEXT,
    "lastError" TEXT,
    "connectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InboxChannelConnection_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InboxChannelConnection_tenant_id_channel_key" ON "InboxChannelConnection"("tenant_id", "channel");
CREATE INDEX "InboxChannelConnection_tenant_id_status_idx" ON "InboxChannelConnection"("tenant_id", "status");

CREATE TABLE "InboxConversation" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "externalThreadId" TEXT NOT NULL,
    "customerId" TEXT,
    "customerName" TEXT,
    "customerPhone" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "assignedToUserId" TEXT,
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "lastMessageAt" TIMESTAMP(3),
    "lastMessagePreview" TEXT,
    "firstResponseAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InboxConversation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InboxConversation_tenant_id_channel_externalThreadId_key" ON "InboxConversation"("tenant_id", "channel", "externalThreadId");
CREATE INDEX "InboxConversation_tenant_id_status_lastMessageAt_idx" ON "InboxConversation"("tenant_id", "status", "lastMessageAt");
CREATE INDEX "InboxConversation_tenant_id_channel_status_idx" ON "InboxConversation"("tenant_id", "channel", "status");
CREATE INDEX "InboxConversation_tenant_id_assignedToUserId_status_idx" ON "InboxConversation"("tenant_id", "assignedToUserId", "status");
CREATE INDEX "InboxConversation_tenant_id_customerId_idx" ON "InboxConversation"("tenant_id", "customerId");
CREATE INDEX "InboxConversation_tenant_id_customerPhone_idx" ON "InboxConversation"("tenant_id", "customerPhone");
ALTER TABLE "InboxConversation" ADD CONSTRAINT "InboxConversation_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "InboxChannelConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InboxConversation" ADD CONSTRAINT "InboxConversation_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "CustomerProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "InboxMessage" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "senderUserId" TEXT,
    "externalMessageId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'RECORDED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InboxMessage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InboxMessage_tenant_id_conversationId_createdAt_idx" ON "InboxMessage"("tenant_id", "conversationId", "createdAt");
CREATE INDEX "InboxMessage_tenant_id_externalMessageId_idx" ON "InboxMessage"("tenant_id", "externalMessageId");
ALTER TABLE "InboxMessage" ADD CONSTRAINT "InboxMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "InboxConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "InboxTag" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT '#6B7280',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InboxTag_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InboxTag_tenant_id_name_key" ON "InboxTag"("tenant_id", "name");
CREATE INDEX "InboxTag_tenant_id_idx" ON "InboxTag"("tenant_id");

CREATE TABLE "InboxConversationTag" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "conversationId" TEXT NOT NULL,
    "tagId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InboxConversationTag_pkey" PRIMARY KEY ("conversationId", "tagId")
);
CREATE INDEX "InboxConversationTag_tenant_id_conversationId_idx" ON "InboxConversationTag"("tenant_id", "conversationId");
CREATE INDEX "InboxConversationTag_tenant_id_tagId_idx" ON "InboxConversationTag"("tenant_id", "tagId");
ALTER TABLE "InboxConversationTag" ADD CONSTRAINT "InboxConversationTag_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "InboxConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InboxConversationTag" ADD CONSTRAINT "InboxConversationTag_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "InboxTag"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "InboxSavedReply" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "channel" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InboxSavedReply_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InboxSavedReply_tenant_id_isActive_idx" ON "InboxSavedReply"("tenant_id", "isActive");
CREATE INDEX "InboxSavedReply_tenant_id_channel_idx" ON "InboxSavedReply"("tenant_id", "channel");

CREATE TABLE "InboxAutoReplyRule" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "triggerKeywords" TEXT[] NOT NULL DEFAULT '{}',
    "replyBody" TEXT NOT NULL,
    "channel" TEXT,
    "isEnabled" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InboxAutoReplyRule_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InboxAutoReplyRule_tenant_id_isEnabled_idx" ON "InboxAutoReplyRule"("tenant_id", "isEnabled");
CREATE INDEX "InboxAutoReplyRule_tenant_id_channel_idx" ON "InboxAutoReplyRule"("tenant_id", "channel");

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['InboxChannelConnection','InboxConversation','InboxMessage','InboxTag','InboxConversationTag','InboxSavedReply','InboxAutoReplyRule'] LOOP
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
