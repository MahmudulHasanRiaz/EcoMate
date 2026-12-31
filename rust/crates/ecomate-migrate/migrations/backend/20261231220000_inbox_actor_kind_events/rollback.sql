-- Rollback: drop event log + actor_kind (additive P0 schema).
DROP TABLE IF EXISTS "InboxConversationEvent";
ALTER TABLE "InboxMessage"
  DROP CONSTRAINT IF EXISTS "InboxMessage_actor_kind_check",
  DROP COLUMN IF EXISTS actor_kind;
DROP INDEX IF EXISTS "InboxMessage_tenant_conv_created_idx";
