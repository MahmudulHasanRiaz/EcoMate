-- EcoMate Website naming, lowercase prose follow-up (PLATFORM DB, data only).
-- Staging proof 2026-12-28: user-visible description still read
-- "Your EcoMate storefront — browse ..." because the previous naming
-- migration replaced only capitalised 'Storefront'. Display prose in
-- AddOn/Feature name+description and Feature category must say
-- "EcoMate Website" (BN prose: স্টোরফ্রন্ট -> EcoMate Website).
-- Slugs/keys/ids untouched: only name/description/category columns.
-- Idempotent; safe to re-run manually. Do NOT edit after applying.

UPDATE "AddOn"
SET name = replace(replace(name, 'storefront', 'EcoMate Website'),
                   'স্টোরফ্রন্ট', 'EcoMate Website'),
    "updatedAt" = now()
WHERE name LIKE '%storefront%' OR name LIKE '%স্টোরফ্রন্ট%';

UPDATE "AddOn"
SET description = replace(replace(description, 'storefront', 'EcoMate Website'),
                          'স্টোরফ্রন্ট', 'EcoMate Website'),
    "updatedAt" = now()
WHERE description LIKE '%storefront%' OR description LIKE '%স্টোরফ্রন্ট%';

UPDATE "Feature"
SET name = replace(replace(name, 'storefront', 'EcoMate Website'),
                   'স্টোরফ্রন্ট', 'EcoMate Website'),
    "updatedAt" = now()
WHERE name LIKE '%storefront%' OR name LIKE '%স্টোরফ্রন্ট%';

UPDATE "Feature"
SET description = replace(replace(description, 'storefront', 'EcoMate Website'),
                          'স্টোরফ্রন্ট', 'EcoMate Website'),
    "updatedAt" = now()
WHERE description LIKE '%storefront%' OR description LIKE '%স্টোরফ্রন্ট%';

UPDATE "Feature"
SET category = replace(replace(category, 'storefront', 'EcoMate Website'),
                       'স্টোরফ্রন্ট', 'EcoMate Website'),
    "updatedAt" = now()
WHERE category LIKE '%storefront%' OR category LIKE '%স্টোরফ্রন্ট%';
