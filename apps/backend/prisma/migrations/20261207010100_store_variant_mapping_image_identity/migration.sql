-- Shopify variant-image identity on the variant mapping.
-- Shopify rewrites uploaded image srcs to its CDN
-- (cdn.shopify.com/...?v=...), so the EcoMate source src never matches
-- the listed product-image src and every re-push uploaded a duplicate.
-- Persist the remote image id + sha256 of the source src it was
-- attached for; the push reuses the id while the hash still matches.
-- Additive only. NULL = no image identity recorded yet (next push
-- uploads/attaches once and records it).
ALTER TABLE "StoreVariantMapping" ADD COLUMN "externalImageId" TEXT;
ALTER TABLE "StoreVariantMapping" ADD COLUMN "imageSrcHash" TEXT;
