-- Store migration feature (Boss, 2026-12-21): default LOCKED in every
-- plan/package. Private price-0 add-on = console per-subscription
-- unlock (attach/detach anytime). Seed is create-only and does not run
-- on deploy, so existing staging/prod need these rows via migration.
-- Values mirror feature-content.ts ADD_ON_SEED_ROWS / FEATURE_CONTENT.

INSERT INTO "AddOn" (id, slug, name, description, price, currency, interval,
                     features, limits, "isActive", "isPublic", "sortOrder", "updatedAt")
VALUES (gen_random_uuid()::text, 'store-migration', 'Store Migration',
        'Console-only unlock: store migration (single <-> multi). Not sold publicly.',
        0, 'BDT', 'MONTHLY', ARRAY['store_migration'], '{}'::jsonb, true, false, 142, NOW())
ON CONFLICT (slug) DO NOTHING;

INSERT INTO "Feature" (key, name, category, dependencies, "isActive", "sortOrder",
                       kind, scope, "withoutAccess", "addOnId", "updatedAt")
SELECT 'store_migration', 'Store Migration', 'O: Infrastructure', ARRAY[]::text[],
       true, 99, 'ADD_ON',
       'Store migration between single-tenant and multi-tenant EcoMate (online live or encrypted .ecomate file). Default locked in every plan; console unlock per subscription only.',
       'No Migration section beside Backup; the store cannot be migrated in or out.',
       a.id, NOW()
FROM "AddOn" a WHERE a.slug = 'store-migration'
ON CONFLICT (key) DO UPDATE SET dependencies = EXCLUDED.dependencies;

-- Locked in every existing plan / other add-on bundle ('*' wildcard is
-- handled in code: EXPLICIT_ONLY_FEATURE_KEYS expansion).
UPDATE "PlanVersion" SET features = array_remove(features, 'store_migration'), "updatedAt" = NOW()
WHERE 'store_migration' = ANY(features);
UPDATE "AddOn" SET features = array_remove(features, 'store_migration'), "updatedAt" = NOW()
WHERE slug <> 'store-migration' AND 'store_migration' = ANY(features);
