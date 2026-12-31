-- EcoMate Inbox P2 (audit 2026-12-31): analytics indexes only.
-- No data change, no new columns, no timestamp change (naive
-- TIMESTAMP(3) wall-UTC untouched — no cast drift). Percentiles
-- are computed live from raw samples, so there is nothing to
-- backfill and recompute is always the same live query
-- (idempotent by construction). IF NOT EXISTS + table guards
-- make re-run / partial-schema safe.
DO $$
BEGIN
  IF to_regclass('"InboxMessage"') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "InboxMessage_tenant_conv_created_id_idx"
      ON "InboxMessage" (tenant_id, "conversationId", "createdAt", id);
    CREATE INDEX IF NOT EXISTS "InboxMessage_tenant_dir_created_idx"
      ON "InboxMessage" (tenant_id, direction, "createdAt");
    CREATE INDEX IF NOT EXISTS "InboxMessage_tenant_sender_created_idx"
      ON "InboxMessage" (tenant_id, "senderUserId", "createdAt");
  END IF;
  IF to_regclass('"InboxConversation"') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "InboxConversation_tenant_channel_status_idx"
      ON "InboxConversation" (tenant_id, channel, status);
  END IF;
  IF to_regclass('"User"') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "User_tenant_better_auth_idx"
      ON "User" (tenant_id, "betterAuthUserId");
  END IF;
END $$;
