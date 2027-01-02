# EcoMate Landing Pages + Checkout Engine Contract

> Current architecture (2026-12-31). Supersedes the old NestJS/Prisma spec.
> Backend is Rust; storefront is Next.js. This file is the contract every
> website theme, landing template and custom-code landing must follow.

## One checkout engine — invariant

Every surface runs the **same checkout engine**. A theme/template owns design
only; it never owns fields, validation, totals, discounts, delivery,
payment, lead capture, tracking or order creation.

| Surface | Checkout |
|---|---|
| Website themes (Classic, Essential, Food, future) | One route `app/(main)/checkout/page.tsx`; theme selects layout variant + payment-popup style (`lib/design-templates/checkout-style.ts`) only |
| Landing templates (generic, Gur, future) | `CheckoutFormSection` in `components/landing/TemplateRenderer.tsx`, same fields/totals/payment/lead/tracking, skin differs |
| Custom-code landings | Platform mount (`#ecomate-checkout-mount`, same `CheckoutFormSection`) and/or `EcoMate.checkout.submit()` bridge — both parent-validated, same `/api/orders` engine |

Forbidden: a static/home-made order form, a theme/template-local order POST,
hardcoded prices/charges/gift rules, or a checkout that skips coupon,
auto-discount, delivery derivation, payment options, lead capture or
tracking. Builder schema rejects checkout field-smuggling
(`lib/design-templates/builder-schema.ts`).

## Theme and template libraries — separated, never mixed

Naming contract: a **website** design is a **theme**; a **landing**
design is a **template**. The words never cross surfaces — no
"website template", no "landing theme", in UI, labels or docs
(backend contract fields such as `templateId` and the
`/templates` route keep their legacy names until a dedicated
contract migration; they are never shown to merchants).

Two libraries, never mixed: the **website theme library** holds
website themes only (Classic, Essential, Food, future — Rust
`TEMPLATE_CATALOG`, payload `kind: "website"`; Gur can never be
published/applied there), and the **landing template library**
holds landing templates only (generic, Gur, future — admin
`LANDING_TEMPLATES`, `kind: "landing"`; Food/Classic/Essential
never appear there). Website settings shows the active theme with
a **Choose theme** button; the landing editor shows the active
template with a **Choose template** button. Each library opens in
its own dialog with search, category/niche filter, choose
(preview-before-apply on website), and the active theme/template
marked and sorted first. A page already using a design outside
its library keeps rendering from its stored sections/document
and shows that id as Active until changed.

## Engine features (all surfaces)

- Fields per tenant config: name, BD phone, email (enabled/required),
  district/thana (enabled/required), address, order notes.
- District/thana fields: per-website override (Website settings >
  Contact, Checkout & Delivery: `checkout_district_enabled/required`,
  `checkout_thana_enabled/required`, General default otherwise,
  honoured flag-free) and per-landing mode in the landing editor
  General tab (`trackingJson.checkoutFields.district/thana`:
  `inherit` = website/General, `off`, `optional`, `required`).
  District off hides thana. Applies to template, builder and
  custom-code landings (bridge `checkout.config` + submit
  validation carry the resolved values).
- Coupon: validate (`GET /api/coupons/validate`), apply/remove, discount
  on post-auto-discount base; only a valid coupon is sent.
- Automatic discounts: `useAutoDiscounts` evaluation, combine-off
  settled gating; backend recomputes at order creation.
- Delivery: tenant shipping config only (options / district zones /
  district charges / free-delivery threshold / explicit free `0` /
  landing free-delivery flag verified server-side). No invented rates;
  unconfigured = ordering blocked with a clear message.
- Payment: COD, full online, partial/advance — enabled gateways only,
  shared `PaymentPopup` (manual + PGW redirect; redirect never races
  thank-you navigation). Partial amount must be `0 < amount < total`.
- Incomplete-lead capture, attribution/device/session, idempotency key,
  logged-in `customerId`, order source tagging (website / landing slug).
- Tracking: PageView, ViewContent, AddToCart, InitiateCheckout, Lead,
  Purchase — browser + server mirror, same event ids
  (`purchase_{order.id}`), per-website and per-landing tracking groups,
  consent-gated. Values are platform-derived, never author-supplied.
- Stock: quantity capped by known stock at the cart/order-context choke
  point; backend re-checks stock, variant ownership, coupon, shipping
  and gateway entitlement at order creation.

## Custom-code bridge (`window.EcoMate`, v2.1)

Custom HTML/CSS/JS runs in an opaque-origin sandboxed iframe
(`sandbox="allow-scripts"`, CSP `connect-src 'none'`). It cannot call
APIs, read cookies/storage, or redirect for payment. Commerce goes
through the parent bridge (`lib/landing-sandbox.ts`,
`components/landing/CustomRenderer.tsx`); the parent re-validates
everything (assigned products only, parent-built payload, rate caps).

```js
EcoMate.products                       // slim assigned products
await EcoMate.loadProducts()           // refreshed slim products
await EcoMate.checkout.config()        // currency, checkout config,
                                       // shipping mode/options, delivery
await EcoMate.checkout.setItems([{productId, variantId, quantity}])
                                       // sync picker into mount form
await EcoMate.checkout.validateCoupon(code)
await EcoMate.checkout.captureLead({name, phone, email, address,
                                    district, thana, items})
await EcoMate.checkout.submit({
  name, phone, email, address, district, thana, notes,
  deliveryZone, shippingOptionId, couponCode,
  paymentOptionType: "CASH_ON_DELIVERY" | "FULL_PAYMENT" | "PARTIAL_PAYMENT",
  gatewayCode, partialAmount,
  items: [{productId, variantId, quantity}],
})                                     // -> {id, orderNumber, total}
EcoMate.track("ViewContent"|"AddToCart", {productId, variantId, quantity})
EcoMate.track("InitiateCheckout", {items: [{productId, variantId, quantity}]})
EcoMate.track("Lead", {phone, name, email})
EcoMate.scrollToCheckout()
```

Recommended custom layout: render your design, call `setItems` on every
selection change, and place `<div id="ecomate-checkout-mount"></div>`
once — the full platform checkout renders there. Do not render your own
order form beside the mount. `submit()` exists for fully custom form
designs and runs the identical engine, including online/partial payment
via the parent payment popup.

Admin copy for authors/AI tools is single-sourced in
`apps/admin/src/features/landing-pages/ai-instructions.ts` (Prompt
Reference modal + Copy AI instructions read the same sections).

## Adding a theme or template (future-proofing)

1. Website theme: register in `lib/design-templates/registry.ts`
   with a checkout variant + popup style. No checkout code.
2. Landing template: new skin around `CheckoutFormSection`; reuse its
   state/submit. No new order path.
3. Any new checkout feature lands in the shared engine first, then
   every surface inherits it. A feature that only works on one theme/template
   is a bug.

## Contact widget per landing page

Every landing page — template, builder or custom code — has a
**Contact widget** on/off setting in the editor's General tab
(`trackingJson.contactWidgetEnabled`, absent = on). Off hides the
storefront's default contact/live-chat widget on that landing page
only; the rest of the storefront and other landings are unaffected.
The tenant-wide contact-widget setting still wins when it is off.
