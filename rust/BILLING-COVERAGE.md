# Batch 5 lane B — Provisioning + pricing + billing coverage

Node evidence: main 69d487c, inventory routes.csv.

## Scope (honest count)
- saas-api pricing 46 + billing 34 = **80 routes registered** in
  `crates/ecomate-platform/src/billing/mod.rs`, all honest 501
  (SQL legs pending), **0 parity-ticked**.
- Adjacent, other lanes/slices: tenant-api billing 6 (tenant
  invoice/coupon/proof surface), tenant-api provisioning 7
  (internal bootstrap/export/purge), saas tenants 28, plans 10,
  signup 7, plan-change-requests 15, usage 6.

## Pure logic implemented (ecomate-domain::billing, golden tests)
- billing-dates: addInterval clamp/CUSTOM/ONE_TIME, wholeDays.
- Invoice totals (discount clamp, non-taxable deposit, tax exact),
  balance (paid+credit, remaining, overpayment banked as credit),
  settle OPEN->PAID incl. zero-total auto-approve, partial stays OPEN.
- Proof review only from PENDING; PAYMENT_PENDING whole-tenant
  gate; activation only on PAID (instant, pre-warmed contract).
- Coupon validate (Node messages), percent HALF_UP once
  (50% of 4.27 -> 214 poisha; Node float 213 divergence pinned),
  fixed clamp, open-credit apply clamp.
- Trusted postpaid month-end (Node examples 900/1200/800/1500).
- Financial ceilings soft/hard + state; breach never pauses.
- Blocking sanitize (orders/storefront_checkout forbidden, R-4),
  PAST_DUE + grace resolution.
- Pricing engine: base + metered (count floor, storage float,
  missing reading fails closed) + add-ons (tenant-override >
  included-in-package > package feature price > catalog,
  period conversion same-period exact, ONE_TIME never recurs)
  + priced limits (missing held fails closed); total = sum lines.
- Provisioning saga steps Reserved->OwnerCreated->Seeded->
  RegistryPublished->Warmed->Ready; rollback refused with
  business data (Node message exact).

## Remaining / unknowns
- All SQL legs: invoice create numbering, proof approve whole-op
  tx (payment+settle+paid effects+extension+top-up credit),
  credit-note mint/apply, coupon redemption tx, add-on
  attach/confirm/pricing, purchases, commercial-config/rate-card
  lifecycle, margin/basket, enforcement offers/refunds/deposits/
  postpaid grants, invoice PDF.
- Pricing document parse/validate (pricing-document.ts 35KB) and
  resolveEffectivePricing override/purchase application not ported;
  engine takes effective pricing as input like Node.
- Meter key allowlist assumed (orders/storage_gb_months/events/
  swu/sms/email/conversations/sessions) — verify isMeterKey list.
- Credits ledger (email/SMS top-up balances) tables/rules not
  extracted; top-up paid-effect leg pending.
- Provisioning seed contents, warm-up implementation + fresh-tenant
  timing proof, signup saga, registry publish: pending.
- No live DB proof; SQL unexecuted. Guard/actor/audit wiring is
  guard-lane seam. Node float round2 divergences: exact wins.
