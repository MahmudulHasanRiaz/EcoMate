# Wave 25 — Disposable PG16 proof expansion

Date: 2026-12-22 ~21:40 Dhaka. PG 16.16 disposable cluster
(127.0.0.1:55441, /tmp/wave25-pg). run.sh recreates cluster+schema
(wave9 + wave15 + tenant25/platform25) and runs proof binary
path-depping real lane crates (wave25-proof/rust = landing copy).
Final: run8.log **39 PASS, SUMMARY fails=0, exit 0**.
No staging/prod contact. Parity tick still 0 (no Node golden diff;
minimal hand-built schemas, enum/column shapes assumed — verify DDL).

## New cases (24, on top of wave15's 15 regression)
- **Orders+inbox through REAL tenant_middleware** (host resolution
  shop-a/shop-b.faah.net, Arc<TenantContext> insertion exercised):
  order create 201 money exact (subtotal 900.50, auto 90.05,
  coupon cap, shipping 60, total 810.45); B list empty; B get A
  order 404; inbox overview A total 2/unread 3, B total 1/unread 1;
  unknown host -> no tenant (500 missing extension, named).
- **Warehouses:** create slug auto, B list 0, duplicate slug 409,
  B get 404.
- **Stock:** valuation A totalValue 3005 (10x300.50 FIFO), B 500;
  adjust +3 -> managedStockQuantity 13; cross-tenant adjust 404.
- **Payments:** staff create PENDING amount "810.45" exact,
  verify by second staff -> PAID, B list total 0.
- **Settings:** write key A, absent in B (plus wave15 mask cases).
- **Plans:** list growth price 2499, no-operator 401, create
  starter 1499.5, duplicate slug 409.
- **Operators:** SUPERADMIN list total 2 no password field,
  SUPPORT 403.

## Bugs found by proof, fixed in lane copy (14 files vs landing)
1. **INSERT alias syntax (systemic, 8 sites/7 files):**
   `INSERT INTO "Payment" p (...)` is invalid PG; warehouses
   generic insert + payments (4) + settlement (3) all would 400/500
   on first real DB write. Fix: `AS p` etc.
2. **Platform tenantId uuid decode panic (12 selects, 5 files):**
   subscriptions/repo_money + internal/{paid,billing_repo,topup,
   writes} selected `"tenantId"` (uuid) and decoded String ->
   panic, not 500. Wave-15 fix had been overwritten/duplicated.
   Fix: `"tenantId"::text AS "tenantId"`.
3. **Platform tenantId insert binds (5 sites):** Payment/
   TenantLimitOverride/TenantPricingOverride/PostpaidGrant inserts
   bound text into uuid column (42804). Fix: `$n::uuid`
   (repo_money + internal/paid duplicates).
4. **Orders guest catalog panic:** PaymentGateway
   `paymentOptionType` NULL decoded String -> panic on order
   create. Fix: Option + unwrap_or_default.
5. **Payments insert NULL money:** feeAmount/appliedCreditAmount
   explicit NULL (violates NOT NULL if column is). Fix: insert 0.

## Caveats
- Schemas hand-built; Plan/PlanVersion id uuid + features text[],
  WarehouseType/PaymentStatus(7 values)/BillingInterval enums,
  PlatformUser role/status text — all inferred from Rust SQL.
- Unknown-host inbox = 500 missing-extension (guard lane in real
  bin should 403 first; not exercised here).
- One compile OOM under parallel-lane contention; rerun clean.
- Integration: copy 14 changed crate files (diff vs landing) +
  this proof pack to landing/rust/staging/pg-proof3/.
