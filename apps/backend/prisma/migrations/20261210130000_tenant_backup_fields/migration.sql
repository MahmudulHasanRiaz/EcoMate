-- Tenant backup fields (2026-12-10): progress/stage for the admin UI,
-- manifest for listing without opening the archive, createdBy for
-- audit, expiresAt for retention. All additive + idempotent
-- (IF NOT EXISTS) so a partially-applied run self-heals on re-apply;
-- existing rows get progress=0 and nulls, which the code treats as a
-- legacy job with no retention deadline.
ALTER TABLE "BackupJob"
  ADD COLUMN IF NOT EXISTS "progress" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "stage" TEXT,
  ADD COLUMN IF NOT EXISTS "manifest" JSONB,
  ADD COLUMN IF NOT EXISTS "createdBy" TEXT,
  ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
