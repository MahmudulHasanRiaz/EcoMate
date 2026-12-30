-- Rollback for 20261230190000_inbox_resolved_by_user.
-- Dropping loses resolver attribution; the report falls back to
-- the current assignee. Rust reads/writes are schema-guarded, so
-- code may stay deployed across this rollback.
ALTER TABLE "InboxConversation"
  DROP COLUMN IF EXISTS "resolvedByUserId";
