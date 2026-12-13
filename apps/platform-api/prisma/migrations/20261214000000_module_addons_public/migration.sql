-- Sellable module add-ons go public (2026-12-13): Unified Inbox, HR
-- Management, Accounting and Landing Pages are sold in the pricing
-- builder, so their console rows must be readable by the public
-- catalogue (GET /public/add-ons) that builder + signup price from,
-- and resolvable by direct-purchase provisioning (isPublic only).
-- While private, the builder showed hardcoded fallback prices and
-- signup resolved the same modules to 0 with raw keys — the totals
-- disagreed and the purchase itself was rejected. The seed is
-- create-only (upsert update: {}), so existing private rows flip
-- here; fresh installs get isPublic: true from ADD_ON_SEED_ROWS.
-- Slug-scoped and guarded on isPublic = false, so re-running is a
-- no-op and an operator who deliberately re-privatises a row after
-- this migration is not overridden (this runs once, in order).
-- Prices are NOT touched: the console price stays authoritative.
UPDATE "AddOn"
SET "isPublic" = true, "updatedAt" = NOW()
WHERE "slug" IN (
    'admin-unified-inbox',
    'admin-hr',
    'admin-accounting',
    'admin-landing-pages'
  )
  AND "isPublic" = false;
