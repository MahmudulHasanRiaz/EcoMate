# Demo showcase tenant — demo.faah.net (Boss, 2026-12-31)

One demo tenant that showcases the EcoMate Website + landing with
real demo content uploaded into product/landing data (never
template-hardcoded fallback).

## Actual links (after provisioning + seed + publish)
- Website (Food Lover template): https://demo.faah.net/
- Landing (Gur Lover template): https://demo.faah.net/landing/gur-lover
- Admin: https://demo.faah.net/admin

## Plan
1. Console: create tenant slug `demo` (subdomain demo.faah.net on
   the configured primary domain; no custom domain needed),
   active plan/trial so it is not payment-pending, Owner/Admin
   login for Boss/Muse.
2. Admin: apply Food Lover website template, publish. Branding:
   গুড় লাভার / ম্যাংগো লাভার, Rajshahi, phone ০১৩০১-৬৩৬৪৬১.
3. Seed demo content into data: `scripts/demo/showcase-seed.sql`
   (tenant DB, `-v tenant_id=<uuid>`): Jaggery category, six Gur
   products GUR-001..006 with pack photos in `Product.images`,
   stock 100, published Gur landing `gur-lover` assigned those
   products. Idempotent (ON CONFLICT / slug guard); re-run safe.
   Alternative without DB access: create the same six products in
   Admin with the pack photos uploaded, then create the landing
   from the Gur Lover preset and assign them — same result.
4. Verify live, header-to-footer, mobile (DevTools Pixel model
   via computer use, then extension) + desktop side-by-side vs
   Space screenshots: hero, editorial, gallery, nutritionist,
   order sheet, যোগ করুন picker, bill total ৳৯৯০ free delivery,
   test COD order then cancel, product PDP photo = card photo.
5. Keep demo tenant content-only: no real orders, no payment
   gateway, COD only; reset by re-running the seed.

## Guardrails
- Classic template/tenants untouched; demo is its own tenant.
- Demo photos are reference pack images in product data until
  Boss uploads own media; replace in Admin product edit.
- Production multi-website/lifecycle flags unchanged by this.
