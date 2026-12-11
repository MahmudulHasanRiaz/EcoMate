-- AttributeValue identity: one row per (tenant, attribute, value).
-- Until now there was no unique, so concurrent addValue/import creates
-- could leave display-identical duplicates and variant joins could point
-- at different copies of the same value. Dedupe first, then enforce.
--
-- Canonical row per (tenant_id, attributeId, value): lowest sortOrder,
-- then lowest id (deterministic). Variant joins are repointed to the
-- canonical row; joins that would collide on the existing
-- (variantId, attributeValueId) unique are dropped (same variant, same
-- value — no information lost). A canonical row missing hexCode/image
-- inherits the first non-null one from its duplicates before they go.
--
-- Same trigger handling as 20261125150000: tenant_id_guard requires
-- app.tenant_id context, which a multi-tenant backfill cannot provide
-- per row — disabled for the UPDATEs only, re-enabled immediately
-- after. The whole file runs in one transaction.

ALTER TABLE "AttributeValue" DISABLE TRIGGER tenant_id_guard;
ALTER TABLE "ProductVariantAttributeValue" DISABLE TRIGGER tenant_id_guard;

-- Heal canonical display fields from duplicates.
WITH ranked AS (
  SELECT
    id,
    FIRST_VALUE(id) OVER (
      PARTITION BY tenant_id, "attributeId", value
      ORDER BY "sortOrder" ASC, id ASC
    ) AS canonical_id
  FROM "AttributeValue"
),
fill AS (
  SELECT
    r.canonical_id,
    (ARRAY_AGG(av."hexCode" ORDER BY av."sortOrder" ASC, av.id ASC)
      FILTER (WHERE av."hexCode" IS NOT NULL))[1] AS hex_code,
    (ARRAY_AGG(av.image ORDER BY av."sortOrder" ASC, av.id ASC)
      FILTER (WHERE av.image IS NOT NULL))[1] AS image
  FROM ranked r
  JOIN "AttributeValue" av ON av.id = r.id
  GROUP BY r.canonical_id
)
UPDATE "AttributeValue" c
SET "hexCode" = COALESCE(c."hexCode", f.hex_code),
    image = COALESCE(c.image, f.image)
FROM fill f
WHERE c.id = f.canonical_id
  AND (c."hexCode" IS NULL OR c.image IS NULL);

-- Drop joins that would collide after repointing: for each
-- (variant, canonical value) keep only the lowest join id.
WITH ranked AS (
  SELECT
    id,
    FIRST_VALUE(id) OVER (
      PARTITION BY tenant_id, "attributeId", value
      ORDER BY "sortOrder" ASC, id ASC
    ) AS canonical_id
  FROM "AttributeValue"
),
mapped AS (
  SELECT j.id, j."variantId", r.canonical_id
  FROM "ProductVariantAttributeValue" j
  JOIN ranked r ON r.id = j."attributeValueId"
)
DELETE FROM "ProductVariantAttributeValue" j
USING mapped m
WHERE j.id = m.id
  AND EXISTS (
    SELECT 1 FROM mapped m2
    WHERE m2."variantId" = m."variantId"
      AND m2.canonical_id = m.canonical_id
      AND m2.id < m.id
  );

-- Repoint remaining joins at the canonical value row.
WITH ranked AS (
  SELECT
    id,
    FIRST_VALUE(id) OVER (
      PARTITION BY tenant_id, "attributeId", value
      ORDER BY "sortOrder" ASC, id ASC
    ) AS canonical_id
  FROM "AttributeValue"
)
UPDATE "ProductVariantAttributeValue" j
SET "attributeValueId" = r.canonical_id
FROM ranked r
WHERE j."attributeValueId" = r.id
  AND r.id <> r.canonical_id;

-- Delete the duplicate value rows (joins no longer reference them).
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY tenant_id, "attributeId", value
      ORDER BY "sortOrder" ASC, id ASC
    ) AS rn
  FROM "AttributeValue"
)
DELETE FROM "AttributeValue" av
USING ranked r
WHERE av.id = r.id AND r.rn > 1;

ALTER TABLE "ProductVariantAttributeValue" ENABLE TRIGGER tenant_id_guard;
ALTER TABLE "AttributeValue" ENABLE TRIGGER tenant_id_guard;

-- CreateIndex
CREATE UNIQUE INDEX "AttributeValue_tenant_id_attributeId_value_key" ON "AttributeValue"("tenant_id", "attributeId", "value");
