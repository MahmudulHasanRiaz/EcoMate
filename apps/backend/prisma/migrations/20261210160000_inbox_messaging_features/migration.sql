-- Inbox messaging features (2026-12-10): message edit/delete stamps,
-- per-side read receipts, and message reactions.
-- Additive + idempotent (IF NOT EXISTS everywhere) so a partially
-- applied run self-heals on re-apply; existing rows get NULL stamps
-- (never edited / never deleted / read state unknown — not guessed).
-- RLS pattern mirrors 20261206173000_unified_inbox_foundation:
-- ENABLE + FORCE + tenant_isolation policy + tenant_id_guard trigger.

ALTER TABLE "InboxMessage" ADD COLUMN IF NOT EXISTS "editedAt" TIMESTAMP(3);
ALTER TABLE "InboxMessage" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
ALTER TABLE "InboxConversation" ADD COLUMN IF NOT EXISTS "customerReadThroughAt" TIMESTAMP(3);
ALTER TABLE "InboxConversation" ADD COLUMN IF NOT EXISTS "staffReadThroughAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "InboxMessageReaction" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorKey" TEXT NOT NULL,
    "actorUserId" TEXT,
    "emoji" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InboxMessageReaction_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "InboxMessageReaction_tenant_id_messageId_actorKey_key"
  ON "InboxMessageReaction"("tenant_id", "messageId", "actorKey");
CREATE INDEX IF NOT EXISTS "InboxMessageReaction_tenant_id_messageId_idx"
  ON "InboxMessageReaction"("tenant_id", "messageId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'InboxMessageReaction_messageId_fkey'
  ) THEN
    ALTER TABLE "InboxMessageReaction"
      ADD CONSTRAINT "InboxMessageReaction_messageId_fkey"
      FOREIGN KEY ("messageId") REFERENCES "InboxMessage"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['InboxMessageReaction'] LOOP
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
