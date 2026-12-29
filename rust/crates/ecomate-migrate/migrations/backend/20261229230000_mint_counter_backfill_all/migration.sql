-- Mint counter backfill, all families (TENANT DB, Boss 2026-12-29).
-- Staging order-create collided on the legacy
-- orders_tenant_order_number_key unique: the ORD mint heal only
-- looked at "Order"."displayId", never the legacy
-- orders.order_number mirror, and every other display family
-- (POS/Ex/JE/EXP-JE/EMP/CS/PINV/RTN/PO/GRN) minted counter+1
-- with no heal at all. Code now self-heals every mint from the
-- max existing seq across its target relations; this migration
-- backfills every counter from existing display values so the
-- stored seq is never behind on any old DB. Additive,
-- idempotent, guarded on table/column existence, RLS FORCE
-- windows lifted/restored, per-tenant tx-local context
-- (tenant_id_guard pattern).

-- Counter shapes + composite uniques the mint ON CONFLICT needs.
CREATE TABLE IF NOT EXISTS "OrderCounter" (
  tenant_id uuid NOT NULL
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  date text NOT NULL,
  family text NOT NULL,
  seq bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS "ReturnCounter" (
  tenant_id uuid NOT NULL
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  date text NOT NULL,
  seq bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS "PurchaseCounter" (
  tenant_id uuid NOT NULL
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  date text NOT NULL,
  seq bigint NOT NULL DEFAULT 0
);

DO $$
DECLARE
  spec record;
  t uuid;
  tbl text;
  was_forced boolean;
  forced_tables text[] := '{}';
BEGIN
  -- Lift FORCE RLS on every relation we read/write, restore after.
  FOREACH tbl IN ARRAY ARRAY[
    'OrderCounter', 'ReturnCounter', 'PurchaseCounter',
    'Order', 'orders', 'JournalEntry', 'Employee',
    'CourierSettlementInvoice', 'SupplierPaymentInvoice',
    'Return', 'Purchase', 'GoodsReceiptNote'
  ]
  LOOP
    IF to_regclass(format('public.%I', tbl)) IS NULL THEN
      CONTINUE;
    END IF;
    SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = to_regclass(format('public.%I', tbl));
    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', tbl);
      forced_tables := forced_tables || tbl;
    END IF;
  END LOOP;

  -- Collapse duplicate counter rows (keep max seq).
  DELETE FROM "OrderCounter" c USING "OrderCounter" keep
  WHERE c.tenant_id IS NOT DISTINCT FROM keep.tenant_id
    AND c.date = keep.date AND c.family = keep.family
    AND (keep.seq, keep.ctid) > (c.seq, c.ctid);
  DELETE FROM "ReturnCounter" c USING "ReturnCounter" keep
  WHERE c.tenant_id IS NOT DISTINCT FROM keep.tenant_id
    AND c.date = keep.date
    AND (keep.seq, keep.ctid) > (c.seq, c.ctid);
  DELETE FROM "PurchaseCounter" c USING "PurchaseCounter" keep
  WHERE c.tenant_id IS NOT DISTINCT FROM keep.tenant_id
    AND c.date = keep.date
    AND (keep.seq, keep.ctid) > (c.seq, c.ctid);

  CREATE UNIQUE INDEX IF NOT EXISTS "OrderCounter_tenant_date_family_key"
    ON "OrderCounter" (tenant_id, date, family);
  CREATE UNIQUE INDEX IF NOT EXISTS "ReturnCounter_tenant_date_key"
    ON "ReturnCounter" (tenant_id, date);
  CREATE UNIQUE INDEX IF NOT EXISTS "PurchaseCounter_tenant_date_key"
    ON "PurchaseCounter" (tenant_id, date);

  -- OrderCounter families: (counter table, family, source table,
  -- source column, display prefix, counter-date prefix).
  FOR spec IN
    SELECT * FROM (VALUES
      ('OrderCounter', 'ORD', 'Order', 'displayId', 'ORD', ''),
      ('OrderCounter', 'POS', 'Order', 'displayId', 'POS', ''),
      ('OrderCounter', 'Ex', 'Order', 'displayId', 'Ex', ''),
      ('OrderCounter', 'ORD', 'orders', 'order_number', 'ORD', ''),
      ('OrderCounter', 'POS', 'orders', 'order_number', 'POS', ''),
      ('OrderCounter', 'Ex', 'orders', 'order_number', 'Ex', ''),
      ('OrderCounter', 'JE', 'JournalEntry', 'entryNo', 'JE', ''),
      ('OrderCounter', 'EXP-JE', 'JournalEntry', 'entryNo', 'EXP-JE', ''),
      ('OrderCounter', 'EMP', 'Employee', 'employeeId', 'EMP', ''),
      ('OrderCounter', 'PINV', 'SupplierPaymentInvoice', 'invoiceNo', 'PINV', ''),
      ('OrderCounter', 'ORD', 'CourierSettlementInvoice', 'displayId', 'CS', 'CS'),
      ('ReturnCounter', NULL, 'Return', 'displayId', 'RTN', ''),
      ('PurchaseCounter', NULL, 'Purchase', 'referenceNo', 'PO', ''),
      ('PurchaseCounter', NULL, 'GoodsReceiptNote', 'grnNumber', 'GRN', '')
    ) AS v(counter_tbl, family, src_tbl, src_col, prefix, date_prefix)
  LOOP
    IF to_regclass(format('public.%I', spec.src_tbl)) IS NULL THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = spec.src_tbl
        AND column_name = spec.src_col
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = spec.src_tbl
        AND column_name = 'tenant_id'
    ) THEN
      CONTINUE;
    END IF;

    FOR t IN EXECUTE format(
      'SELECT DISTINCT tenant_id FROM %I WHERE tenant_id IS NOT NULL '
      'AND %I ~ $1',
      spec.src_tbl, spec.src_col
    ) USING ('^' || spec.prefix || '-[0-9]{6}-[0-9]+$')
    LOOP
      PERFORM set_config('app.tenant_id', t::text, true);
      IF spec.family IS NOT NULL THEN
        EXECUTE format(
          'INSERT INTO %I (tenant_id, date, family, seq) '
          'SELECT tenant_id, $2 || substring(%I from $3), $4, '
          'MAX(substring(%I from ''([0-9]+)$'')::bigint) '
          'FROM %I WHERE tenant_id = $1 AND %I ~ $5 '
          'GROUP BY tenant_id, substring(%I from $3) '
          'ON CONFLICT (tenant_id, date, family) '
          'DO UPDATE SET seq = GREATEST(%I.seq, EXCLUDED.seq)',
          spec.counter_tbl, spec.src_col, spec.src_col,
          spec.src_tbl, spec.src_col, spec.src_col, spec.counter_tbl
        ) USING t, spec.date_prefix,
          ('^' || spec.prefix || '-([0-9]{6})-[0-9]+$'),
          spec.family,
          ('^' || spec.prefix || '-[0-9]{6}-[0-9]+$');
      ELSE
        EXECUTE format(
          'INSERT INTO %I (tenant_id, date, seq) '
          'SELECT tenant_id, substring(%I from $2), '
          'MAX(substring(%I from ''([0-9]+)$'')::bigint) '
          'FROM %I WHERE tenant_id = $1 AND %I ~ $3 '
          'GROUP BY tenant_id, substring(%I from $2) '
          'ON CONFLICT (tenant_id, date) '
          'DO UPDATE SET seq = GREATEST(%I.seq, EXCLUDED.seq)',
          spec.counter_tbl, spec.src_col, spec.src_col,
          spec.src_tbl, spec.src_col, spec.src_col, spec.counter_tbl
        ) USING t,
          ('^' || spec.prefix || '-([0-9]{6})-[0-9]+$'),
          ('^' || spec.prefix || '-[0-9]{6}-[0-9]+$');
      END IF;
    END LOOP;
    PERFORM set_config('app.tenant_id', '', true);
  END LOOP;

  FOREACH tbl IN ARRAY forced_tables
  LOOP
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
END $$;
