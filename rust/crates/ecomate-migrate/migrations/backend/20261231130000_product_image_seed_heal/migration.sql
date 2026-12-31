-- Product image seed heal (Boss, 2026-12-31): reference Gur/Food
-- pack photos were hardcoded as a template name-matched fallback,
-- so cards showed a photo while PDP/cart (product data) showed
-- none. Seed the photo INTO the product row instead and delete
-- the template fallback. Only imageless rows, matched by exact
-- SKU or exact reference name; merchant images always win and
-- stay editable afterwards. Idempotent, guarded, RLS FORCE
-- lifted/restored (mint-counter pattern).
--
-- Per-tenant loop with tx-local app.tenant_id (foundation
-- pattern): "Product" carries the tenant_id_guard trigger
-- (enforce_tenant_id), which RAISES 'tenant context missing'
-- on any UPDATE without the GUC. The first cut of this
-- migration updated cross-tenant with no context and
-- db-migrate exited 1 on staging (242a9b1, Deploy SaaS
-- 52927524539); it never applied there, so this file is
-- corrected in place rather than superseded.
DO $$
DECLARE
  was_forced boolean := false;
  t uuid;
BEGIN
  IF to_regclass('public."Product"') IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'Product'
      AND column_name = 'images' AND data_type = 'jsonb'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'Product'
      AND column_name = 'tenant_id'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'Product'
      AND column_name = 'sku'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'Product'
      AND column_name = 'name'
  ) THEN
    RETURN;
  END IF;
  SELECT relforcerowsecurity INTO was_forced
  FROM pg_class WHERE oid = to_regclass('public."Product"');
  IF was_forced THEN
    ALTER TABLE "Product" NO FORCE ROW LEVEL SECURITY;
  END IF;

  FOR t IN
    SELECT DISTINCT tenant_id FROM "Product"
    WHERE tenant_id IS NOT NULL
  LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    UPDATE "Product" p
    SET images = jsonb_build_array(seed.image),
        "updatedAt" = now()
    FROM (VALUES
      ('GUR-001', 'গুড়ের ২.৫ কেজি কম্বো', 'https://www.mangolover.com.bd/new-khejurer-gur/card-combo.webp'),
      ('GUR-002', 'ফ্যামিলি কম্বো-০২ ইট পাটালি স্পেশাল', 'https://www.mangolover.com.bd/new-khejurer-gur/card-family.webp'),
      ('GUR-003', 'ইট পাটালি গুড়', 'https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp'),
      ('GUR-004', 'ঝোলা গুড়', 'https://www.mangolover.com.bd/new-khejurer-gur/card-jhola.webp'),
      ('GUR-005', 'বীজ গুড়', 'https://www.mangolover.com.bd/new-khejurer-gur/card-bij.webp'),
      ('GUR-006', 'ফয়েল পাটালি গুড়', 'https://www.mangolover.com.bd/new-khejurer-gur/card-foil.webp'),
      (NULL, 'খেজুরের বীজ গুড় | Date Palm Bij Gur', 'https://www.mangolover.com.bd/new-khejurer-gur/card-bij.webp'),
      (NULL, 'খেজুরের ঝোলা গুড় | Date Palm Jhola Gur', 'https://www.mangolover.com.bd/new-khejurer-gur/card-jhola.webp'),
      (NULL, 'খেজুরের ইট পাটালি গুড় | Date Palm Patali Jaggery', 'https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp')
    ) AS seed(sku, name, image)
    WHERE p.tenant_id = t
      AND (p.sku = seed.sku OR p.name = seed.name)
      AND (
        p.images IS NULL
        OR p.images = 'null'::jsonb
        OR (jsonb_typeof(p.images) = 'array'
            AND jsonb_array_length(p.images) = 0)
      );
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);

  IF was_forced THEN
    ALTER TABLE "Product" FORCE ROW LEVEL SECURITY;
  END IF;
END $$;
