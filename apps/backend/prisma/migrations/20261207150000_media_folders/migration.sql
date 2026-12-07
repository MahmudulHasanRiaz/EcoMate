-- Tenant Media Library folders (2026-12-07).
--
-- 1. `Media.folder`: the folder path inside the tenant root
--    (`products/summer-sale`, `` = library root). Purely additive with a
--    DB default, so existing rows read as root until backfilled below.
-- 2. `MediaFolder`: tenant-created custom folders, so an empty folder
--    survives (folders derived only from Media rows would vanish when
--    emptied). Same tenant hardening as every other tenant table:
--    ENABLE + FORCE RLS, tenant_isolation policy, tenant_id_guard
--    trigger (pattern from 0002_rls_and_tenant_guards).
-- 3. Backfill: legacy rows attached to products/combos/categories/
--    variants move under `products`, storefront attachments under
--    `branding`. Rows with no attachment stay at the root (`general`
--    in the UI). Inbox attachments live in message metadata, not
--    MediaAttachment, so they cannot be backfilled here — new inbox
--    uploads are stored under `inbox` from now on.
-- The physical storage key scheme is unchanged (`t/<tenantId>/…`):
-- the folder column is authoritative for browsing and the key is only
-- the write-time placement, so no file is renamed by this migration.

ALTER TABLE "Media" ADD COLUMN "folder" TEXT NOT NULL DEFAULT '';
CREATE INDEX "Media_tenant_id_folder_idx" ON "Media"("tenant_id", "folder");

CREATE TABLE "MediaFolder" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
    "id" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MediaFolder_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MediaFolder_tenant_id_path_key" ON "MediaFolder"("tenant_id", "path");
CREATE INDEX "MediaFolder_tenant_id_idx" ON "MediaFolder"("tenant_id");

ALTER TABLE "MediaFolder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MediaFolder" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "MediaFolder";
CREATE POLICY tenant_isolation ON "MediaFolder"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "MediaFolder";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "MediaFolder"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

UPDATE "Media" m SET "folder" = 'products'
WHERE EXISTS (
  SELECT 1 FROM "MediaAttachment" a
  WHERE a."mediaId" = m."id"
    AND a."entityType" IN ('product', 'combo', 'category', 'variant')
);
UPDATE "Media" m SET "folder" = 'branding'
WHERE m."folder" = ''
  AND EXISTS (
    SELECT 1 FROM "MediaAttachment" a
    WHERE a."mediaId" = m."id" AND a."entityType" = 'storefront'
  );
