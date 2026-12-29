-- Website isolation heal (PLATFORM DB): every tenant gets a
-- REAL default EcoMate Website.
--
-- Root: tenants with no live Website row (created before the
-- Phase 1 backfill reached them, sole default deleted, or a
-- provisioning gap) resolved with website_id = NULL and a
-- faked is_default = true in tenant-api, and the storefront
-- Data Cache fell back to a tenant-only key. A tenant with
-- websites but none flagged default routed its slug host to
-- the FIRST website while identity/branding treated that
-- website as non-default — website B's identity/template on
-- website A's host, one shared cache entry, first warm wins.
--
-- Additive + idempotent, any old DB (runs after the Phase 1
-- foundation in embedded order; guarded if "Website" is
-- absent). Data is never deleted; an existing flagged
-- default is never moved.

DO $$
BEGIN
  IF to_regclass('"Website"') IS NULL THEN
    RETURN;
  END IF;

  -- 1. Revive the deterministic default row if it was
  --    soft-deleted and the tenant has no live website, so
  --    its identity (and tenant-DB WebsiteSetting rows keyed
  --    by the same id) comes back instead of a new identity.
  UPDATE "Website" w
  SET status = 'ACTIVE', "isDefault" = true, "updatedAt" = now()
  WHERE w.id = md5(w."tenantId"::text || ':default-website')::uuid::text
    AND w.status = 'DELETED'
    AND NOT EXISTS (
      SELECT 1 FROM "Website" live
      WHERE live."tenantId"::text = w."tenantId"::text
        AND live.status <> 'DELETED'
    );

  -- 2. Backfill: deterministic Classic default for every
  --    tenant with no live website. Slug falls back to a
  --    suffixed slug only if a deleted row holds the tenant
  --    slug (UNIQUE tenant+slug); ON CONFLICT keeps re-runs
  --    and partial manual runs safe.
  INSERT INTO "Website" (id, "tenantId", slug, name, status,
                         "isDefault", "templateId", "sortOrder",
                         "createdAt", "updatedAt")
  SELECT md5(t.id::text || ':default-website')::uuid::text,
         t.id,
         CASE WHEN EXISTS (
                SELECT 1 FROM "Website" taken
                WHERE taken."tenantId"::text = t.id::text
                  AND taken.slug = COALESCE(NULLIF(t.slug, ''), t.id::text)
              )
              THEN COALESCE(NULLIF(t.slug, ''), t.id::text) || '-default'
              ELSE COALESCE(NULLIF(t.slug, ''), t.id::text)
         END,
         COALESCE(NULLIF(t.slug, ''), t.id::text),
         CASE WHEN t.status::text = 'DELETED' THEN 'DISABLED' ELSE 'ACTIVE' END,
         true, 'classic', 0, now(), now()
  FROM "Tenant" t
  WHERE NOT EXISTS (
    SELECT 1 FROM "Website" live
    WHERE live."tenantId"::text = t.id::text
      AND live.status <> 'DELETED'
  )
  ON CONFLICT DO NOTHING;

  -- 3. Exactly one live default: demote duplicate flags
  --    (earliest flagged wins), then promote the earliest
  --    live website for tenants with none flagged.
  WITH flagged AS (
    SELECT id,
           ROW_NUMBER() OVER (
             PARTITION BY "tenantId"
             ORDER BY "sortOrder" ASC, "createdAt" ASC, id ASC
           ) AS rn
    FROM "Website"
    WHERE "isDefault" AND status <> 'DELETED'
  )
  UPDATE "Website" w SET "isDefault" = false, "updatedAt" = now()
  FROM flagged f
  WHERE f.id = w.id AND f.rn > 1;

  WITH candidate AS (
    SELECT DISTINCT ON (w."tenantId") w.id
    FROM "Website" w
    WHERE w.status <> 'DELETED'
      AND NOT EXISTS (
        SELECT 1 FROM "Website" d
        WHERE d."tenantId"::text = w."tenantId"::text
          AND d."isDefault" AND d.status <> 'DELETED'
      )
    ORDER BY w."tenantId", w."sortOrder" ASC, w."createdAt" ASC, w.id ASC
  )
  UPDATE "Website" w SET "isDefault" = true, "updatedAt" = now()
  FROM candidate c
  WHERE c.id = w.id;

  -- Deleted rows never carry the flag.
  UPDATE "Website" SET "isDefault" = false
  WHERE status = 'DELETED' AND "isDefault";

  -- 4. Attach unattached non-ADMIN domains to the default
  --    website (custom domains added after the foundation
  --    backfill stayed websiteId NULL and bound to whatever
  --    default lookup returned). Existing role is kept;
  --    PRIMARY only when the website has none yet.
  IF EXISTS (
    SELECT 1 FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'TenantDomain'
      AND a.attname = 'websiteId' AND NOT a.attisdropped
  ) THEN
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
      WHERE d.role::text <> 'ADMIN' AND d."websiteId" IS NULL
    ),
    defaults AS (
      SELECT "tenantId"::text AS tenant_id, id AS website_id
      FROM "Website"
      WHERE "isDefault" AND status <> 'DELETED'
    )
    UPDATE "TenantDomain" d
    SET "websiteId" = def.website_id,
        "websiteRole" = COALESCE(
          d."websiteRole",
          CASE
            WHEN r."isPrimary" AND r.rn = 1 AND NOT EXISTS (
                   SELECT 1 FROM "TenantDomain" p
                   WHERE p."websiteId" = def.website_id
                     AND p."websiteRole" = 'PRIMARY')
              THEN 'PRIMARY'
            WHEN r.domain_type = 'SUBDOMAIN' THEN 'SUBDOMAIN_FALLBACK'
            ELSE 'ALIAS'
          END)
    FROM ranked r
    JOIN defaults def ON def.tenant_id = r."tenantId"::text
    WHERE r.id = d.id AND d."websiteId" IS NULL;
  END IF;
  -- The one-live-default invariant, enforced even on a DB
  -- where the foundation index never landed.
  EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS '
       || '"Website_one_default_per_tenant_idx" '
       || 'ON "Website" ("tenantId") '
       || 'WHERE "isDefault" AND status <> ''DELETED''';
END $$;
