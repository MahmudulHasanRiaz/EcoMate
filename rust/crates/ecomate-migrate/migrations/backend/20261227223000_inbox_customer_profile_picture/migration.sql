-- Unified Inbox customer profile picture (Boss, 2026-12-27).
-- Real provider/Live Chat photo URL + last provider-check time.
-- Nullable: WhatsApp and permission-pending customers keep NULL and
-- clients render the deterministic generated avatar from
-- customerAvatarSeed. Idempotent so a manual apply before the
-- migration runner sees it is harmless.
ALTER TABLE "InboxConversation"
  ADD COLUMN IF NOT EXISTS "customerProfilePictureUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "customerProfilePictureUpdatedAt" TIMESTAMP(3);
