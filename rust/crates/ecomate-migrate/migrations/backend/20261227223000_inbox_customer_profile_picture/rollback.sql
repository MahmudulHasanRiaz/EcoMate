-- Rollback for 20261227223000_inbox_customer_profile_picture.
-- Dropping loses stored provider photo URLs; clients fall back to
-- the deterministic generated avatar. Rust reads/writes are
-- schema-guarded, so code may stay deployed across this rollback.
ALTER TABLE "InboxConversation"
  DROP COLUMN IF EXISTS "customerProfilePictureUpdatedAt",
  DROP COLUMN IF EXISTS "customerProfilePictureUrl";
