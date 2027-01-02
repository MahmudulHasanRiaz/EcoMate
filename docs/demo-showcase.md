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
   products, plus explicit demo delivery rates (auto_district,
   Inside Dhaka ৳60 / Outside Dhaka ৳120 zone groups,
   free-delivery minimum ৳2600) so demo checkout never blocks
   on "Delivery charge is not set". Idempotent (ON CONFLICT /
   slug / label guard, create-only); re-run safe, Admin edits win.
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

## Food Space content (2027-01-01)
- Preset composition is the full Space home sequence: hero,
  categories, BEST SELLERS, NEWLY ADDED, Homemade, Functional
  Food, Honey, PURE GHEE banner, Oil & Ghee, Jaggery, BLACK
  SEED MIX banner, Semai, Nuts & Seeds, then RECENTLY VIEWED
  when the shopper has viewed a product. Category rails resolve
  by category slug, so demo categories must use the Space slugs
  (fresh-mango, homemade, functional-food, honey, oil-and-ghee,
  jaggery, semai, nuts-and-seeds) — the seed creates them plus
  all 28 Space products.
- Demo config for exact Space footer/header (merchant config,
  never hardcoded): store name ফুড লাভার, logo display mode
  "logo" with logo /templates/food/logo.webp, footer
  description
  "সাধ্যের মধ্যে সেরা মানের পন্য আপনার ও আপনার পরিবারের জন্য, যা আমরা পাঠাই একদম মাঠ পর্যায় থেকে, তাই পাচ্ছেন সাশ্রয়ী দামে সেরা মানের পন্যের নিশ্চয়তা।",
  footer copyright "© 2026 ফুড লাভার - Food Lover", store
  address "Dhaka, Bangladesh" (footer location line), phone
  +8801301636461, WhatsApp 8801301636461, socials
  facebook.com/WeAreFoodLover, instagram.com/wearefoodlover,
  youtube.com/@food.lover.11, free-delivery minimum ৳2600
  for the announce bar, COD payment option ON (footer
  feature row), website live-chat OFF, header menu empty
  (category nav falls back to the 8 Space categories).
  Newsletter has no engine backend and stays hidden (no
  fake form).
- Footer groups (exact Space lists, engine routes):
  Information: About Us /about, Contact /support, Company
  Information /company, The Food Lover Story /about, Terms
  & Conditions /terms-conditions, Privacy Policy
  /privacy-policy, Careers /support, Refund & Exchange
  /refund-policy. Shop: the 8 categories in Space order,
  /category/<slug> each. Support: Help Center /faq, How to
  Order /support, Order Tracking /orders, Payment &
  Shipping /shipping-policy, Payment Policy
  /shipping-policy, Cancellation Policy /exchange-policy,
  Frequently Asked Questions /faq, Consumer Policy
  /terms-conditions.
- BEST SELLERS rail: set source "manual" with productSlugs
  "date-palm-bij-gur,date-palm-jhola-gur,date-palm-patali-gur,katimon-mango,honey-nut,sundarbans-natural-honey"
  (Space TOP order; popularity sort cannot reproduce a
  curated list). Hero slides: leave empty (template Space
  fallback) or set the 4 Space slides; heading/subheading/
  CTA from the preset.
- After deploy: re-apply Food preset in demo admin + Publish
  (published doc keeps the old partial composition until
  then), re-run the seed (heal updates fix category
  membership, gallery images and descriptions on existing
  demo rows), then Pixel + desktop side-by-side proof.
