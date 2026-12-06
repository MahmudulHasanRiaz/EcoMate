-- Custom-domain canonical/main host + explicit redirect aliases.
-- isPrimary remains the one main host; role=REDIRECT marks a verified
-- alias that edge-redirects to it. Existing rows stay STANDARD, so no
-- tenant gains a redirect (or loses root/www/subdomain service) from
-- this migration alone.
CREATE TYPE "TenantDomainRole" AS ENUM ('STANDARD', 'REDIRECT');

ALTER TABLE "TenantDomain"
  ADD COLUMN "role" "TenantDomainRole" NOT NULL DEFAULT 'STANDARD',
  ADD COLUMN "isApex" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "makePrimaryOnVerify" BOOLEAN NOT NULL DEFAULT false;

-- Defensive de-duplication before the partial unique index: keep a
-- verified custom main first, then the oldest primary row.
WITH ranked AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "tenantId"
      ORDER BY
        CASE WHEN "type" = 'CUSTOM' AND "status" IN ('VERIFIED', 'ACTIVE') THEN 0 ELSE 1 END,
        "createdAt" ASC,
        "id" ASC
    ) AS rn
  FROM "TenantDomain"
  WHERE "isPrimary" = true
)
UPDATE "TenantDomain" AS domain
SET "isPrimary" = false
FROM ranked
WHERE domain."id" = ranked."id"
  AND ranked.rn > 1;

CREATE UNIQUE INDEX "TenantDomain_one_primary_per_tenant"
  ON "TenantDomain" ("tenantId")
  WHERE "isPrimary" = true;

CREATE INDEX "TenantDomain_tenantId_role_status_idx"
  ON "TenantDomain" ("tenantId", "role", "status");
