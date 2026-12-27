-- Multiple EcoMate Website — Phase 6 naming sweep (PLATFORM DB, data only).
-- Target: apps/platform-api/prisma/migrations/20261227210000_ecomate_website_naming/migration.sql
-- (db-migrate, transactional; no explicit BEGIN/COMMIT, no CONCURRENTLY.)
--
-- Boss rule 2026-12-27: user-visible name = "EcoMate Website" everywhere;
-- internal code/API/DB identifiers stay `storefront`. This migration renames
-- only seeded DISPLAY values (AddOn.name, Feature.name/category, and the
-- capitalised product name inside descriptions). Slugs, feature keys
-- (storefront, storefront.analytics, ...), ids and prices are untouched.
--
-- Census basis (Phase 0, 2026-12-27):
--   production: AddOn storefront = 'Online Storefront';
--     Feature storefront = 'Online Storefront', category 'A: Storefront';
--     one feature in category 'C: Storefront Enhancements'.
--   staging: AddOns custom-storefront-domain ('Custom Storefront Domain'),
--     storefront ('Online Storefront'), storefront-analytics,
--     storefront-customization, storefront-pages, storefront-seo;
--     6 features (storefront.analytics/blog/custom_domain/pages/seo/
--     theme_editor) with category 'storefront'.
-- The generic replaces below cover both seed sets and any console-renamed
-- variant containing the capitalised product name. Idempotent: after one
-- run no matched value contains 'Storefront', so a second run updates 0
-- rows. Safe to re-run manually; db-migrate checksum-guards it afterwards.
-- Do NOT edit after applying anywhere — write a new migration instead.

-- 1. AddOn display names -------------------------------------------------
-- 'Online Storefront' -> 'EcoMate Website' first, then any remaining
-- capitalised 'Storefront' (e.g. 'Custom Storefront Domain' ->
-- 'Custom EcoMate Website Domain', 'Storefront SEO' -> 'EcoMate Website SEO').
UPDATE "AddOn"
SET name = replace(replace(name, 'Online Storefront', 'EcoMate Website'),
                   'Storefront', 'EcoMate Website'),
    "updatedAt" = now()
WHERE name LIKE '%Storefront%';

-- 2. Feature display names ----------------------------------------------
UPDATE "Feature"
SET name = replace(replace(name, 'Online Storefront', 'EcoMate Website'),
                   'Storefront', 'EcoMate Website'),
    "updatedAt" = now()
WHERE name LIKE '%Storefront%';

-- 3. Feature categories ---------------------------------------------------
-- Production style: 'A: Storefront' -> 'A: EcoMate Website',
-- 'C: Storefront Enhancements' -> 'C: EcoMate Website Enhancements'.
UPDATE "Feature"
SET category = replace(category, 'Storefront', 'EcoMate Website'),
    "updatedAt" = now()
WHERE category LIKE '%Storefront%';

-- Staging style: bare lowercase category 'storefront' is rendered as a
-- group heading in the console, so it is a display value, not a key.
-- Feature KEYS (storefront.analytics etc.) deliberately stay unchanged.
UPDATE "Feature"
SET category = 'EcoMate Website',
    "updatedAt" = now()
WHERE category = 'storefront';

-- 4. Descriptions (prose shown on pricing / module lists) ----------------
-- Capitalised product name only: lowercase `storefront` inside a
-- description may be a slug/key reference and is left for the verify
-- query in the lane README to surface before anyone rewrites prose blind.
UPDATE "AddOn"
SET description = replace(replace(description, 'Online Storefront', 'EcoMate Website'),
                          'Storefront', 'EcoMate Website'),
    "updatedAt" = now()
WHERE description LIKE '%Storefront%';

UPDATE "Feature"
SET description = replace(replace(description, 'Online Storefront', 'EcoMate Website'),
                          'Storefront', 'EcoMate Website'),
    "updatedAt" = now()
WHERE description LIKE '%Storefront%';
