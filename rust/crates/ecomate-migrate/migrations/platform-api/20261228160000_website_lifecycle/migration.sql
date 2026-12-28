-- Multiple EcoMate Website — Phase 5 lifecycle + billing (PLATFORM DB).
-- Additive + idempotent. Dark: code paths stay behind
-- WEBSITE_LIFECYCLE_ENABLED (default off) and the console charge
-- switch (default off; extra-website price is Boss input on the
-- add-on row, never seeded here — no placeholder price).
--
-- * Website.disabledReason: MANUAL (tenant disabled) vs DOWNGRADE
--   (public off after downgrade choice/grace; restored on
--   re-upgrade). Disable keeps all data/settings.
-- * Website delete is soft: deletedAt/deleteRequestedAt/By stamp
--   the confirmed delete request; tenant-DB order history and
--   invoice snapshots are untouched.
-- * Slug reuse: live-only partial unique replaces the table
--   UNIQUE(tenantId, slug), so a deleted website's slug can be
--   reused by the same tenant.
-- * WebsiteDomainQuarantine: deleted website hosts block OTHER
--   tenants for 30 days (owner may reclaim).
-- * WebsiteEntitlementState: downgrade choice window (grace),
--   survivor choice, and the restore marker for re-upgrade.

ALTER TABLE "Website"
  ADD COLUMN IF NOT EXISTS "disabledReason" text,
  ADD COLUMN IF NOT EXISTS "deletedAt" timestamptz,
  ADD COLUMN IF NOT EXISTS "deleteRequestedAt" timestamptz,
  ADD COLUMN IF NOT EXISTS "deleteRequestedBy" text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'Website_disabledReason_check'
      AND conrelid = '"Website"'::regclass
  ) THEN
    ALTER TABLE "Website"
      ADD CONSTRAINT "Website_disabledReason_check"
      CHECK ("disabledReason" IS NULL
             OR "disabledReason" IN ('MANUAL', 'DOWNGRADE'));
  END IF;
END $$;

-- Live-only slug uniqueness (slug reuse after soft-delete).
DO $$
DECLARE
  cname text;
BEGIN
  SELECT conname INTO cname
  FROM pg_constraint
  WHERE conrelid = '"Website"'::regclass
    AND contype = 'u'
    AND pg_get_constraintdef(oid) LIKE '%"tenantId"%, slug%'
  LIMIT 1;
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE "Website" DROP CONSTRAINT %I', cname);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "Website_tenant_slug_live_idx"
  ON "Website" ("tenantId", slug)
  WHERE status <> 'DELETED';

CREATE TABLE IF NOT EXISTS "WebsiteDomainQuarantine" (
  host text PRIMARY KEY,
  "tenantId" text NOT NULL,
  "websiteId" text,
  "quarantinedUntil" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "WebsiteDomainQuarantine_until_idx"
  ON "WebsiteDomainQuarantine" ("quarantinedUntil");

CREATE TABLE IF NOT EXISTS "WebsiteEntitlementState" (
  "tenantId" text PRIMARY KEY,
  "allowedActive" integer NOT NULL,
  "choiceRequiredSince" timestamptz,
  "graceEndsAt" timestamptz,
  "survivorIds" jsonb,
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
