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

---

# Wave 8 lane C — billing/pricing/plan-change SQL legs (supersedes counts above)

Node evidence: main `69d487c` billing/pricing/plan-change controllers,
services and Drizzle reads/writes (fetched per-file). Scope:
subscriptions/billing 34 + pricing 46 + plan-changes/quotes 15 = 95
routes. Implemented **48**, honest 501 **47**, parity-ticked **0**
(no live DB/golden proof yet).

Money: Decimal columns render as Node BigNumber JSON strings
(`123.40` → `"123.4"`, `123.00` → `"123"`) via `rowjson::money_expr`;
dates ISO-UTC with millis. Node `balanceOf` float/`round2` display
behaviour preserved exactly (paid/credit/remaining). Coupon value is
exact 2dp HALF_UP text bound as numeric; rounded-zero rejected.
Shared helper: `crates/ecomate-platform/src/rowjson.rs`.

## Implemented (48)

Billing 21/34: summary, payment methods list/create/update/delete
(referenced → 409 exact Node message), proofs list/detail, invoices
list/detail/breakdown, payments list, subscriptions list, credit
notes list, coupons list/create (advisory xact lock on code, 23505 →
409)/update (cap guard), enforcement reads: postpaid grants, trusted
status (round2 exact), offers, refunds, deposits.

Pricing 17/46: add-ons list, attached-tenants, tenant add-ons
(`shapeAttached` ported), pricing-overrides list, blocking-override
get (reuses registry blocking logic), purchases list, rate-cards
latest/effective/history/publish (two-person rule, supersede on
activate)/activate-due, commercial-config effective/by-version/
history/frozen-plan-versions/cancel/reject.

Plan changes 10/15: quotes list/get/send/decline/tenant-list, console
request list/reject, internal list/get/trial-review. Vocabulary
verified from Node: request PENDING/APPLIED/REJECTED; quote
DRAFT/SENT/ACCEPTED/DECLINED/EXPIRED.

Role gates per Node controllers (margin what-if/floor-check corrected
to READ_ROLES, then 501).

## Honest 501 (47) — money/plan cascades not yet ported

Proof approve/reject, invoice create + PDF, credit-note create,
postpaid grant/revoke, trusted enable/disable, offer create/apply,
refund/deposit review; add-on create/update/archive/from-feature/
attach/confirm/detach/pricing-patch, pricing-preview, basket (4),
commercial-config propose/approve/activate/preview, margin (5),
rate-card create, blocking/pricing override writes, purchase
create/cancel; quote create/accept, plan-change create/apply/
approve-payment.

## Named divergences / assumptions (verify at golden pass)

- Invoice search follows Node's SQL leg (invoice number only, escaped
  LIKE); Node's Prisma leg also matches tenant name/slug.
- Several searches keep Node SQL leg's unescaped `%search%`.
- DTO validation messages approximate (class-validator not exact);
  service-thrown messages exact where implemented.
- Audit purposes approximate; sink still mandatory via state read/write.
- Blocking plan/effective shape `{mode, blockedAreas, posGraceOrders?}`
  may omit extra pricing-document fields.
- Rate-card activate-due: order assumed version ASC (Node
  `dueRateCardsSql` not fetched); one transaction for the scan vs Node
  per-card transactions — a later SQL error rolls back earlier
  activations, unlike Node. No-longer-due error text approximated.
- Requested add-on response order follows requestedAddOnIds order.
- IDs bound as text (assumes platform ID columns accept it, as in
  other platform repos). No SQL has run against live Postgres.
- Tenant add-on active/state boundary uses second precision for "now".

## Wave 14 (2026-12-22, money lane; local only, no push)

Implemented 7 routes (subscriptions/repo_money.rs; integer poisha
i128, HALF_UP 2dp parse, one tx each, conditional claims):
- POST proofs/:id/approve — claim, payment insert, settle balance,
  paid effects (one-time LIMIT_INCREASE/RATE_TIER/FEATURE_UNLOCK,
  trusted-deposit held increment exactly-once, subscription
  extension METERED anchor, tenant reactivation), overpayment
  mints open credit. TOPUP invoices: conditional honest 501
  BEFORE claim (email/SMS top-up credit legs need settings
  snapshots not wired). Post-commit mail/refresh/warmup legs NOT
  ported — response warmup always null.
- POST proofs/:id/reject (reason >=3 trimmed).
- POST credit-notes — open mint (tenant FOR UPDATE) and applied
  branch (invoice FOR UPDATE, tenant-match, settle + paid
  effects; TOPUP applied also conditional 501 pre-claim).
- POST enforcement/postpaid/grant|revoke (FOR UPDATE, ON CONFLICT
  DO NOTHING first grant, COALESCE reactivation). Meter-key
  allowlist ASSUMED (orders, storage_gb_months, events, swu, sms,
  email, conversations, sessions) — verify isMeterKey list.
- POST enforcement/refunds/:id/review, deposits/:id/review —
  PENDING conditional claim; approve mints open credit; deposit
  links creditNoteId.
Evidence: billing.money.drizzle.ts fetched from main HEAD
(no ref pin — 69d487c ref unresolved; main may have drifted).
Billing subset now 28/34 implemented (was 21/34); remaining 501:
invoice create, invoice PDF, trusted enable, trusted disable,
offers create, offers apply. No live-DB proof; parity tick 0.

## Wave 18 (2026-12-22, billing sub-lane; local only, no push)

Implemented the remaining 6 billing routes (34/34 registered
implemented; parity tick still 0, no live-DB proof):
- POST invoices — create-invoice DTO bounds, tenant 404,
  exact poisha line/subtotal/discount, tax from stored `tax`
  PlatformSetting (rate exact decimal rational, inclusive ->
  0; DTO taxRatePercent overrides rate, inclusive still 0 per
  Node), per-month advisory-lock numbering INV-YYMM-NNNN
  (count + 3 candidate probes + epoch fallback, UTC month —
  Node local getters, server-TZ assumption), invoice+lines,
  open-credit spend/split (conditional claims, remainder
  note), settle, paid effects when PAID at creation. Kind
  MANUAL / BDT / metadata {} (operator DTO shape). Response
  Node merged shape (money strings, total/paid/credit/
  remaining numbers, lines). Post-commit mail/refresh/warmup
  legs NOT ported (wave-14 precedent).
- GET invoices/:id/pdf — READ_ROLES, real PDF bytes generated
  in Rust (pdf.rs: minimal valid PDF 1.4, Helvetica, paginated,
  xref-correct) from invoice detail + stored `branding`
  setting (defaults EcoMate / support@ecomate.bd), exact
  poisha totals/payments/credit/remaining in the document.
  Headers Node-exact: application/pdf +
  attachment; filename="invoice-<number>.pdf". Layout differs
  from Node's PDF service; data + contract are the parity
  surface. Non-ASCII transliterated (taka sign -> BDT).
- POST enforcement/trusted-postpaid/enable — estimate exact
  poisha, tenant 404, per-tenant advisory lock, paid-deposit
  self-heal sweep, '*' grant FOR UPDATE create/reactivate
  (COALESCE grantedBy/reason), peak = max(peak, estimate),
  deposit invoice (MANUAL, untaxed, due +7d, trustedDeposit
  metadata) for estimate - held - unpaid clamped 0, open
  credit + settle + deposit apply when PAID at creation.
  Returns {status, depositDue, invoice|null} exact numbers.
- POST enforcement/trusted-postpaid/disable — conditional
  revoke claim, 404 'Tenant does not have trusted postpaid
  enabled', held/peak retained, exact status shape returned.
- POST enforcement/offers — createOffer validation order/
  messages (free_months 100% PERCENT + months, percent/fixed
  bounds, flat_campaign/promo expiry required/future),
  duration MONTHS/ONCE derivation, per-code advisory lock +
  pre-check 409 'An offer with this code already exists',
  exact value poisha.
- POST enforcement/invoices/:invoiceId/offers — invoice +
  coupon FOR UPDATE, validateCoupon order/messages before
  OPEN check (active/expiry/cap/plan-scope/already-redeemed
  409), exact percent (HALF_UP once, cap subtotal) / fixed
  discount, payments-or-credit refusal, tax recompute with
  non-taxable trusted-deposit leg + stored tax setting,
  conditional OPEN update, redemption insert (unique
  backstop -> 409) + cap-conditional counter, settle, paid
  effects on zero-total PAID (activated = extended).
  TOPUP invoice: conditional honest 501 before any write
  (email/SMS credit legs not wired, wave-14 rule).
Platform tenantId binds `$n::uuid` in all new SQL (and the
shared credit-note insert). New files repo_invoice.rs,
repo_offers.rs, pdf.rs, handlers_wave18.rs (<700 lines each);
repo_money.rs only visibility widening + that uuid bind.
DTO validation messages approximate (class-validator not
exact); service-thrown messages exact. Missing-grant deposit
apply log leg not ported (flag still applied, held increment
no-ops). Gates: see lane report (fmt/clippy/test exit codes).
