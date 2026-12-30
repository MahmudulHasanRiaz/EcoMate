-- Staff performance (Boss, 2026-12-30): who actually resolved a
-- conversation, stamped on status -> RESOLVED and cleared on
-- reopen. Nullable, no backfill: historical rows fall back to the
-- current assignee in the report (labelled as-is, never fabricated).
-- Idempotent so a manual apply before the migration runner sees it
-- is harmless. Rust reads/writes are schema-guarded
-- (to_jsonb / pg_attribute probe), so code may deploy before this.
ALTER TABLE "InboxConversation"
  ADD COLUMN IF NOT EXISTS "resolvedByUserId" TEXT;
