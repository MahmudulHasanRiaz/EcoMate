-- Landing builder custom JS (2026-12-10): separate JavaScript field
-- alongside customHtml/customCss, so the builder's HTML/CSS/JS tabs
-- persist independently. Additive + idempotent (IF NOT EXISTS) so a
-- partially-applied run self-heals on re-apply; existing rows get
-- NULL, which every renderer treats as "no custom JS". The code is
-- stored inert and only ever runs inside the storefront's
-- opaque-origin sandboxed iframe (never server-side, never in admin).
ALTER TABLE "LandingPage"
  ADD COLUMN IF NOT EXISTS "customJs" TEXT;
