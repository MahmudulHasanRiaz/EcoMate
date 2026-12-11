-- Rollback for 20261206230000_packed_cancelled_next_status.
-- Removes the Cancelled id from Packed.nextStatuses (per tenant).
-- Note: this also removes a Cancelled entry a tenant hand-configured
-- before the migration — the seed never wrote one (the constant lacked
-- the edge), so in practice this restores exactly the pre-migration list.
--
-- Same trigger handling as the forward migration: tenant_id_guard is
-- disabled for this statement only and re-enabled immediately after.
ALTER TABLE "OrderStatus" DISABLE TRIGGER tenant_id_guard;

UPDATE "OrderStatus" p
SET "nextStatuses" = (
  SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
  FROM jsonb_array_elements(COALESCE(p."nextStatuses", '[]'::jsonb)) AS elem
  WHERE elem <> to_jsonb(c.id)
)
FROM "OrderStatus" c
WHERE p.name = 'Packed'
  AND c."tenant_id" = p."tenant_id"
  AND c.name = 'Cancelled';

ALTER TABLE "OrderStatus" ENABLE TRIGGER tenant_id_guard;
