-- Multiple EcoMate Website — Phase 1 foundation (PLATFORM DB).
-- Target: apps/platform-api/prisma/migrations/20261227193000_multiple_website_foundation/migration.sql
-- (db-migrate, transactional; no explicit BEGIN/COMMIT, no CONCURRENTLY).
-- Additive + idempotent: safe to re-run manually (staging rehearsal x2);
-- db-migrate itself runs it once and checksum-guards it afterwards.
--
-- CROSS-DB DETERMINISTIC DEFAULT WEBSITE ID:
--   md5(tenant_id::text || ':default-website')::uuid
-- The tenant DB computes the identical value from tenant_id, so
-- WebsiteSetting/Order.website_id rows backfilled there join this
-- Website row with no cross-DB lookup or coordination. md5() returns
-- 32 hex chars; casting that text to uuid is valid PostgreSQL.
-- Website.id is TEXT storing the uuid string: platform ids are
-- uuid-shaped text (Tenant.id census: uuid-shaped; other platform
-- PKs are text), and text keeps the deterministic id byte-identical
-- to tenant-DB website_id::text. "tenantId" is created with the
-- SAME type as "Tenant".id (text per census; uuid tolerated) so the
-- FK can never fail on a type mismatch.
--
-- DARK PHASE: nothing reads "Website" yet. Existing behaviour is
-- unchanged; every tenant simply gains one default website and its
-- existing non-ADMIN domains are attached to it.

-- 1. Website table ---------------------------------------------------
DO $$
DECLARE
  tenant_id_type text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO tenant_id_type
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'Tenant'
    AND a.attname = 'id' AND NOT a.attisdropped;
  IF tenant_id_type IS NULL THEN
    RAISE EXCEPTION 'multiple_website_foundation: "Tenant".id not found';
  END IF;

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS "Website" (
      id text PRIMARY KEY,
      "tenantId" %s NOT NULL REFERENCES "Tenant"(id),
      slug text NOT NULL,
      name text,
      status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','DISABLED','DELETED','PENDING_PAYMENT')),
      "isDefault" boolean NOT NULL DEFAULT false,
      "templateId" text NOT NULL DEFAULT 'classic',
      "templateVersion" text,
      "sortOrder" integer NOT NULL DEFAULT 0,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      UNIQUE ("tenantId", slug)
    )$ddl$, tenant_id_type);
END $$;

-- Exactly one live default website per tenant.
CREATE UNIQUE INDEX IF NOT EXISTS "Website_one_default_per_tenant_idx"
  ON "Website" ("tenantId")
  WHERE "isDefault" AND status <> 'DELETED';

CREATE INDEX IF NOT EXISTS "Website_tenantId_idx"
  ON "Website" ("tenantId");

CREATE INDEX IF NOT EXISTS "Website_tenantId_status_idx"
  ON "Website" ("tenantId", status);

-- 2. Backfill: one default Website per Tenant ------------------------
-- slug = tenant slug (globally unique today, so per-tenant unique
-- holds). DELETED tenants get a DISABLED default so a later restore
-- keeps its website identity; everyone else ACTIVE.
-- ON CONFLICT DO NOTHING makes re-runs (and a partially applied
-- manual run) safe; an existing row is never overwritten.
INSERT INTO "Website" (id, "tenantId", slug, name, status, "isDefault",
                       "templateId", "sortOrder")
SELECT md5(t.id::text || ':default-website')::uuid::text,
       t.id,
       COALESCE(NULLIF(t.slug, ''), t.id::text),
       COALESCE(NULLIF(t.slug, ''), t.id::text),
       CASE WHEN t.status::text = 'DELETED' THEN 'DISABLED' ELSE 'ACTIVE' END,
       true,
       'classic',
       0
FROM "Tenant" t
ON CONFLICT DO NOTHING;

-- 3. TenantDomain -> Website link ------------------------------------
ALTER TABLE "TenantDomain"
  ADD COLUMN IF NOT EXISTS "websiteId" text,
  ADD COLUMN IF NOT EXISTS "websiteRole" text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'TenantDomain_websiteId_fkey'
      AND conrelid = '"TenantDomain"'::regclass
  ) THEN
    ALTER TABLE "TenantDomain"
      ADD CONSTRAINT "TenantDomain_websiteId_fkey"
      FOREIGN KEY ("websiteId") REFERENCES "Website"(id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'TenantDomain_websiteRole_check'
      AND conrelid = '"TenantDomain"'::regclass
  ) THEN
    ALTER TABLE "TenantDomain"
      ADD CONSTRAINT "TenantDomain_websiteRole_check"
      CHECK ("websiteRole" IS NULL
             OR "websiteRole" IN ('PRIMARY','ALIAS','SUBDOMAIN_FALLBACK'));
  END IF;
END $$;

-- 4. Backfill domain attachment --------------------------------------
-- ADMIN domains stay unattached ("websiteId"/"websiteRole" NULL):
-- the admin surface is tenant-wide, never per-website.
-- Role decision for non-ADMIN rows:
--   * earliest "isPrimary" row per tenant -> PRIMARY. (Census: a
--     tenant can hold >1 primary across roles, e.g. STANDARD +
--     STOREFRONT, so only the earliest wins; the rest fall through.)
--   * other SUBDOMAIN rows -> SUBDOMAIN_FALLBACK (the always-there
--     platform subdomain that keeps working if a custom domain dies)
--   * everything else (incl. REDIRECT role, extra primaries) -> ALIAS
-- Only rows not yet attached are touched, so re-runs change nothing
-- and later manual re-attachment is never clobbered.
WITH ranked AS (
  SELECT d.id,
         d."tenantId",
         d.type::text AS domain_type,
         d."isPrimary",
         ROW_NUMBER() OVER (
           PARTITION BY d."tenantId"
           ORDER BY d."isPrimary" DESC, d."createdAt" ASC, d.id ASC
         ) AS rn
  FROM "TenantDomain" d
  WHERE d.role::text <> 'ADMIN'
)
UPDATE "TenantDomain" d
SET "websiteId" = md5(d."tenantId"::text || ':default-website')::uuid::text,
    "websiteRole" = CASE
      WHEN r."isPrimary" AND r.rn = 1 THEN 'PRIMARY'
      WHEN r.domain_type = 'SUBDOMAIN' THEN 'SUBDOMAIN_FALLBACK'
      ELSE 'ALIAS'
    END
FROM ranked r
WHERE r.id = d.id
  AND d."websiteId" IS NULL
  AND EXISTS (
    SELECT 1 FROM "Website" w
    WHERE w.id = md5(d."tenantId"::text || ':default-website')::uuid::text
  );

-- 5. Domain indexes (after backfill so data is already consistent) ---
CREATE INDEX IF NOT EXISTS "TenantDomain_websiteId_idx"
  ON "TenantDomain" ("websiteId");

-- Exactly one PRIMARY domain per website.
CREATE UNIQUE INDEX IF NOT EXISTS "TenantDomain_one_primary_per_website_idx"
  ON "TenantDomain" ("websiteId")
  WHERE "websiteRole" = 'PRIMARY' AND "websiteId" IS NOT NULL;
