-- Store migration data plane (Boss, 2026-12-21): package/chunk/delta/
-- snapshot bookkeeping. Package + chunk + snapshot bytes live in the
-- private backup storage namespace; only metadata is here. Secrets
-- exist only inside the encrypted .ecomate package, never in these
-- tables. Change log carries PKs only (tombstones for deletes).

ALTER TABLE "TenantMigrationJob"
  ADD COLUMN IF NOT EXISTS "packageKey" TEXT,
  ADD COLUMN IF NOT EXISTS "packageBytes" BIGINT,
  ADD COLUMN IF NOT EXISTS "packageSha256" TEXT,
  ADD COLUMN IF NOT EXISTS "snapshotKey" TEXT,
  ADD COLUMN IF NOT EXISTS "uploadTotalBytes" BIGINT,
  ADD COLUMN IF NOT EXISTS "watermark" BIGINT;

CREATE TABLE IF NOT EXISTS "TenantMigrationChunk" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TenantMigrationChunk_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TenantMigrationChunk_job_index_key" UNIQUE ("jobId", "index")
);
CREATE INDEX IF NOT EXISTS "TenantMigrationChunk_tenant_job_idx"
    ON "TenantMigrationChunk"("tenant_id", "jobId");

CREATE TABLE IF NOT EXISTS "TenantMigrationChangeLog" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "seq" BIGSERIAL NOT NULL,
    "jobId" TEXT,
    "tableName" TEXT NOT NULL,
    "op" TEXT NOT NULL,
    "pk" JSONB NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TenantMigrationChangeLog_pkey" PRIMARY KEY ("seq"),
    CONSTRAINT "TenantMigrationChangeLog_op_check" CHECK ("op" IN ('I','U','D'))
);
CREATE INDEX IF NOT EXISTS "TenantMigrationChangeLog_tenant_seq_idx"
    ON "TenantMigrationChangeLog"("tenant_id", "seq");

ALTER TABLE "TenantMigrationChunk" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantMigrationChunk" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "TenantMigrationChunk";
CREATE POLICY tenant_isolation ON "TenantMigrationChunk"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "TenantMigrationChunk";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "TenantMigrationChunk"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

ALTER TABLE "TenantMigrationChangeLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantMigrationChangeLog" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "TenantMigrationChangeLog";
CREATE POLICY tenant_isolation ON "TenantMigrationChangeLog"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "TenantMigrationChangeLog";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "TenantMigrationChangeLog"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
