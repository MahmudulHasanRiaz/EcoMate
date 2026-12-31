-- EcoMate Inbox P0 (audit 2026-12-31): actor taxonomy +
-- append-only conversation event log.
--
-- Timestamp rule (audit note, Boss-approved): existing inbox
-- columns are naive TIMESTAMP(3) wall-UTC. Every new column
-- here is exact type-match TIMESTAMP(3); writers use
-- (now() AT TIME ZONE 'UTC'). No TIMESTAMPTZ anywhere in this
-- migration, so no silent UTC cast shift can occur.
--
-- Historical backfill (Boss decision 2026-12-31): no
-- legacy/unknown label for old rows — every pre-existing
-- OUTBOUND message backfills as human_agent, INBOUND as
-- customer, INTERNAL_NOTE as human_agent. Only NEW rows
-- stamped by code may carry bot/ai/system_auto_reply/system/
-- unknown where the ingest evidence says so.
--
-- Idempotent + additive. RLS: new table gets ENABLE + FORCE +
-- tenant_isolation policy + tenant_id_guard trigger, same
-- shape as scripts/saas/generate_rls.py. Backfills run under
-- the NO FORCE per-tenant pattern inside this transaction
-- (failure rolls the FORCE change back too).

ALTER TABLE "InboxMessage"
  ADD COLUMN IF NOT EXISTS actor_kind TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'InboxMessage_actor_kind_check'
  ) THEN
    ALTER TABLE "InboxMessage"
      ADD CONSTRAINT "InboxMessage_actor_kind_check"
      CHECK (actor_kind IS NULL OR actor_kind IN
        ('customer','human_agent','bot','ai',
         'system_auto_reply','system','unknown'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "InboxConversationEvent" (
  tenant_id uuid NOT NULL,
  id text NOT NULL,
  conversation_id text NOT NULL,
  kind text NOT NULL,
  actor_user_id text,
  at TIMESTAMP(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  metadata jsonb,
  CONSTRAINT "InboxConversationEvent_pkey" PRIMARY KEY (id),
  CONSTRAINT "InboxConversationEvent_kind_check"
    CHECK (kind IN ('resolved','reopened','assigned','handover',
                    'session_started'))
);

CREATE INDEX IF NOT EXISTS "InboxConversationEvent_tenant_conv_at_idx"
  ON "InboxConversationEvent" (tenant_id, conversation_id, at);
CREATE INDEX IF NOT EXISTS "InboxConversationEvent_tenant_kind_at_idx"
  ON "InboxConversationEvent" (tenant_id, kind, at);
CREATE INDEX IF NOT EXISTS "InboxMessage_tenant_conv_created_idx"
  ON "InboxMessage" (tenant_id, "conversationId", "createdAt", id);

ALTER TABLE "InboxConversationEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InboxConversationEvent" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "InboxConversationEvent";
CREATE POLICY tenant_isolation ON "InboxConversationEvent"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "InboxConversationEvent";
CREATE TRIGGER tenant_id_guard
  BEFORE INSERT OR UPDATE ON "InboxConversationEvent"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

-- Backfills (per-tenant, NO FORCE inside this transaction).
DO $$
DECLARE t uuid;
BEGIN
  ALTER TABLE "InboxMessage" NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "InboxConversation" NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "InboxConversationEvent" NO FORCE ROW LEVEL SECURITY;
  FOR t IN SELECT DISTINCT tenant_id FROM "InboxMessage"
            WHERE actor_kind IS NULL
  LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    UPDATE "InboxMessage"
       SET actor_kind = CASE direction::text
             WHEN 'INBOUND' THEN 'customer'
             ELSE 'human_agent'
           END
     WHERE tenant_id = t AND actor_kind IS NULL;
  END LOOP;
  -- Seed one resolved event per currently-resolved conversation
  -- from its current state (labelled backfill; earlier erased
  -- cycles cannot be reconstructed and are not invented).
  FOR t IN SELECT DISTINCT tenant_id FROM "InboxConversation"
            WHERE "resolvedAt" IS NOT NULL
  LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    INSERT INTO "InboxConversationEvent"
      (tenant_id, id, conversation_id, kind, actor_user_id, at, metadata)
    SELECT c.tenant_id,
           md5(c.tenant_id::text || ':resolved-backfill:' || c.id),
           c.id, 'resolved',
           CASE WHEN EXISTS (
                  SELECT 1 FROM pg_attribute
                   WHERE attrelid = '"InboxConversation"'::regclass
                     AND attname = 'resolvedByUserId'
                     AND NOT attisdropped)
                THEN to_jsonb(c)->>'resolvedByUserId' END,
           c."resolvedAt",
           '{"source":"backfill-current-state"}'::jsonb
      FROM "InboxConversation" c
     WHERE c.tenant_id = t AND c."resolvedAt" IS NOT NULL
    ON CONFLICT (id) DO NOTHING;
  END LOOP;
  ALTER TABLE "InboxMessage" FORCE ROW LEVEL SECURITY;
  ALTER TABLE "InboxConversation" FORCE ROW LEVEL SECURITY;
  ALTER TABLE "InboxConversationEvent" FORCE ROW LEVEL SECURITY;
END $$;
