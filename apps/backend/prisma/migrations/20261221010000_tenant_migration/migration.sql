-- Store migration (Boss, 2026-12-21): Single <-> Multi, beside Backup.
-- Feature `store_migration` is default LOCKED in every plan/package;
-- unlock is a per-subscription grant/override only. Only the tenant
-- Super Admin runs a migration (enforced in the controller).
-- One row per migration job + one row per issued link. Link secrets are
-- stored ONLY as sha256 hashes; the raw code lives in the URL once.
-- Source rows are audit-only: a migration never mutates the source.

CREATE TABLE "TenantMigrationJob" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'replace',
    "transport" TEXT NOT NULL DEFAULT 'online',
    "phase" TEXT NOT NULL DEFAULT 'created',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "manifest" JSONB,
    "redirects" JSONB,
    "reconnectChecklist" JSONB,
    "snapshotBackupId" TEXT,
    "errorMessage" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "TenantMigrationJob_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TenantMigrationJob_direction_check" CHECK (
        "direction" IN ('export', 'import')
    ),
    CONSTRAINT "TenantMigrationJob_mode_check" CHECK (
        "mode" IN ('replace', 'merge')
    ),
    CONSTRAINT "TenantMigrationJob_transport_check" CHECK (
        "transport" IN ('online', 'file')
    ),
    CONSTRAINT "TenantMigrationJob_phase_check" CHECK (
        "phase" IN ('created','link_issued','claimed','full_copy','delta',
                    'cutover','verifying','completed','failed',
                    'rolled_back','revoked','expired')
    )
);

CREATE INDEX "TenantMigrationJob_tenant_id_createdAt_idx"
    ON "TenantMigrationJob"("tenant_id", "createdAt");
CREATE INDEX "TenantMigrationJob_tenant_id_phase_idx"
    ON "TenantMigrationJob"("tenant_id", "phase");

CREATE TABLE "TenantMigrationLink" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "validityHours" INTEGER NOT NULL DEFAULT 12,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "claimedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TenantMigrationLink_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TenantMigrationLink_validity_check" CHECK (
        "validityHours" IN (1, 6, 12, 24, 72)
    )
);

CREATE UNIQUE INDEX "TenantMigrationLink_secretHash_key"
    ON "TenantMigrationLink"("secretHash");
CREATE INDEX "TenantMigrationLink_tenant_id_jobId_idx"
    ON "TenantMigrationLink"("tenant_id", "jobId");
CREATE INDEX "TenantMigrationLink_tenant_id_expiresAt_idx"
    ON "TenantMigrationLink"("tenant_id", "expiresAt");

ALTER TABLE "TenantMigrationJob" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantMigrationJob" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "TenantMigrationJob";
CREATE POLICY tenant_isolation ON "TenantMigrationJob"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "TenantMigrationJob";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "TenantMigrationJob"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

ALTER TABLE "TenantMigrationLink" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantMigrationLink" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "TenantMigrationLink";
CREATE POLICY tenant_isolation ON "TenantMigrationLink"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "TenantMigrationLink";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "TenantMigrationLink"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
