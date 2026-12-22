# Wave 15 lane A — Disposable Postgres proof expansion

Date: 2026-12-22 ~13:43 Dhaka. PG 16 disposable cluster
(127.0.0.1:55440, /tmp/wave15-pg, initdb as postgres user).
Tenant DB = wave-9 schema + schema/tenant15.sql; platform DB =
wave-9 schema + schema/platform15.sql. Proof binary in proof/
path-deps the real lane crates (wave15-proof/rust = landing copy);
run.sh recreates cluster+schema+seed and runs it (seed single-use).
Full passing output: run3.log (15 PASS, SUMMARY fails=0).
No prod/staging contact. Parity tick still 0 (no Node golden diff).

## Result per module (all PASS after fixes below)

- **Settings read** GET /api/system-settings: A delivery_charge=60,
  api_secret="" + api_secret_set=true, smtp_pass="********", raw
  secrets absent from body; B delivery_charge=80, no api_secret
  (isolation).
- **Tasks** POST /api/tasks (in_progress/high) -> displayId
  TASK-261222-0001, label feature, actualMinutes 0; list A total 1,
  B total 0.
- **HR attendance** POST check-in emp-1 -> session source APP,
  checkOutAt null; list A total 1, day PRESENT, employee E-001,
  department Sales; B check-in same employee id -> 404, list total 0.
- **Courier settlement overview** 2026-12-01..31: net 820,
  cashReceived 880, cashDisbursed 60, courierCost 380,
  shippingMargin -130, codOutstanding 100, exceptions
  {red:1,yellow:1,open:2}, waterfall expected/collected 1200,
  invariant equal; B all zero.
- **Billing proof-approve** (platform DB): no operator -> 401.
  Invoice 1000, prior payment 250, applied credit 50, proof 800.25
  -> appliedAmount 700, paidAmount 950, invoice PAID,
  overpaymentCredit 100.25; side effects proof APPROVED, exactly
  one Payment 700.00, one open CreditNote 100.25; re-approve ->
  409, counts unchanged (exactly-once).

## Bugs found by proof, fixed in lane copy (3 files vs landing)

1. **TenantContext extension type split (systemic).** Middleware
   inserts `TenantContext`; 107 handler sites in orders/
   orders_extra/inbox/inbox_extra/realtime extract
   `Extension<Arc<TenantContext>>` and would never see a tenant in
   the real bin (wave-9 proof inserted Arc, masking it). Fix:
   tenant_middleware.rs also inserts `Arc<TenantContext>` clone.
   AuthUser checked: plain everywhere, no split.
2. **Billing repo_money tenantId uuid class (wave 14).** Platform
   `"tenantId"`/`"Tenant".id` are uuid; repo_money bound text with
   no casts and `row.get::<String>("tenantId")` — approve-proof
   **panicked** (ColumnDecode TEXT vs UUID), not just 500.
   Fix: 6 selects `"tenantId"::text AS "tenantId"`, 5 comparison
   `$n::uuid`, 5 INSERT value `$n::uuid`, 2 `"Tenant" WHERE id`
   casts (14 casts total).
3. **HR attendanceMethod enum bind.** Text param into enum column
   -> 42804, check-in 500. Fix: `$5::"AttendanceMethod"` /
   `$6::"AttendanceMethod"` at both AttendanceDay inserts.
   Caveat: enum type name inferred (Prisma convention), verify
   against Node DDL at golden pass.

## Caveats

- Minimal hand-built schemas, not Node migrations; column shapes
  assumed from Rust SQL + wave-9 conventions. Enum names
  (AttendanceMethod, PaymentProofStatus, InvoiceStatus, TaskStatus…)
  inferred — a wrong name fails loudly at runtime, verify vs DDL.
- Billing branches not exercised: subscription extension,
  purchase effects (LIMIT_INCREASE/RATE_TIER/FEATURE_UNLOCK),
  trusted deposit, TOPUP 501. Their tenantId casts are fixed but
  unproven; TenantLimitOverride.value is jsonb in wave-9 schema
  vs bigint bind in code — untested branch.
- Handlers called with injected extensions (guard lane bypassed);
  middleware Arc fix is code-reviewed, not exercised end-to-end
  through the tenant-api bin.
