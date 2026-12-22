# Accounting + Payroll coverage (Batch 4 lane A)

Node evidence: main `69d487c` — accounting.controller/service,
accounting-drizzle.repository (1310 lines), payroll.controller/
service, accounts.controller; inventory/routes.csv counts.

## Route count (honest)
In scope: accounting 9 + accounts 6 + financial-periods 5 +
opening-balances 2 + payroll 12 = **34 routes registered**.
- **Implemented (handler+SQL+domain): 13** — entries GET/POST/
  GET:id/DELETE:id, reports trial-balance/P&L/balance-sheet/
  ledger, accounts GET list, financial-periods GET list,
  payslips GET list/GET:id, payslip status PATCH (gate exact,
  money legs 501).
- **Registered honest 501: 21** — backfill-journals; accounts
  POST/PUT/DELETE/GET:id/tree; periods POST/GET:id/close/open;
  opening-balances POST/GET; salary-structure POST/GET/history;
  summary; payslips generate/approve; payslip payments
  GET/POST/void.
- Out of lane scope, remaining: hr-attendance 13, hr 6, hr-leave
  11, hr-ledgers 6, hr-payments 3, hr-schedule 3, hr-shifts 11,
  hr-self-service 22, employees 11, departments 5, designations
  5, expenses 6, expense-categories 5, attendance-devices 13.
  Attendance clock pure rules landed in domain (state machine +
  worked minutes); routes not yet.

## Money rules ported (exact Decimal, never f64)
- Journal: empty/both/neither/unbalanced messages exact Node;
  per-leg HALF_UP 2dp round once, exact sums, debit==credit
  invariant; period exists/open, accounts exist, group-account
  reject, entry-date-in-period; JE-YYMMDD-NNNN OrderCounter mint.
- Reports: trial totals, P&L |balance| income/expense/net,
  balance-sheet |balance| by type, ledger totals. Node summed
  Number() floats — exact values win, divergence pinned by test
  (0.10+0.20=0.30).
- Payroll: status transitions reviewed<-[draft],
  approved<-[reviewed], cancelled<-[draft,reviewed], approved
  locked; salary expense excludes Commission earnings; periodKey
  YYYY-MM; outstanding = netPay - totalPaid exact.

## Unknowns / verify before staging tick
1. No live-DB proof: SQL compile/unit only. Payslip table name/
   columns via row_to_json (unverified); SalaryStructure table
   name not extracted (501).
2. Report row shape: Node spreads raw account columns + numeric
   totals; Rust returns {account, type, total_debit(string)} —
   golden diff must pin exact shape + money JSON type.
3. Entry date Dhaka conversion: date-prefix used; Node
   dhakaDateParts on full instant — offset-bearing inputs may
   shift JE counter date. Pin with golden cases.
4. Delete-entry expense-link guard (Node checks Expense rows)
   not ported; backfill-journals idempotent poster not ported.
5. Payslip generate calculation (structure + attendance +
   commission legs), approve compensation-expense exactly-once,
   salary-structure write: money legs remaining, do not approx.
6. Payslips list filters (periodKey/employeeId) + summary meta
   + employee display re-attach not ported (page slice in Rust).
7. Guards (AccountingEnabledGuard, feature flags, permissions)
   recorded in route table; enforcement is guard-lane seam.

## Wave 14 — payroll money legs (accounting/payroll sub-lane)

Node evidence: wave10-acct payroll-drizzle.repository.ts
(generatePayslipMoney ~898, approvePayslipMoney ~1295,
setStatusMoney, createPaymentMoney ~1402, voidPaymentMoney
~1513, markPayslipReviewed, post/reverseSalaryExpense,
salariesCategoryId), payroll.service.ts, hr-payments.service.ts,
GeneratePayslip/CreatePayment/VoidPayment DTOs + controllers.
New files: accounting/repo_payroll_money.rs +
handlers_payroll_money.rs; DTOs in dto.rs; routes in mod.rs.
No cargo run in this lane (coordinator gates).

Implemented (ONE with_tenant write tx each, tenant_id=$1::uuid
everywhere, exact Decimal/poisha, HALF_UP 2dp round-once at
persist boundaries, row locks + conditional claims):
- POST /api/payroll/payslips/generate — employee FOR UPDATE,
  active structure window (effectiveFrom<=periodEnd,
  effectiveTo null/>=periodStart), duplicate periodKey 409,
  pro-rata ratio exact Decimal ms-span clamped 0..1 (joining
  tenure), structure earnings prorated+rounded per item,
  structure deductions unprorated, approved ledger
  earnings/deductions window, CommissionEarning v1 (approved,
  unclaimed, createdAt window, no reversal) + CommissionLedgerV2
  (qualifiedAt window, net of reversals, >0 items) FOR UPDATE,
  payslip draft + items, commission snapshot claim
  count-asserted (all locked v2 rows claimed incl. net<=0),
  [employeeId,periodKey] 23505 -> 409 Conflict exact message.
  Dhaka date-only period reduction + periodKey YYYY-MM.
- PATCH /api/payroll/payslips/:id/approve — draft only (400
  exact), conditional draft->paid + paidAt, compensation
  expense post (totalEarnings minus Commission items, >0 only,
  salaries category race-safe create, Expense ON CONFLICT
  (tenant,sourceType,sourceId) DO NOTHING = exactly-once).
- PATCH /api/payroll/payslips/:id/status — reviewed<-[draft]
  (reviewedAt/By), approved<-[reviewed] (approvedAt/By +
  expense post), cancelled<-[draft,reviewed] (expense reversal
  -abs(original), payroll_reversal exactly-once); unknown
  target 404-then `Invalid transition to "X"` (Node fallthrough).
- POST /api/payroll/payslips/:id/payments — DTO gates
  (<=2dp, >=0.01), payslip FOR UPDATE, draft/reviewed/cancelled
  400, live non-voided sum + amount > netPay 400, gateway code
  resolution (blank 400, unknown 400 exact), explicit account
  must be active non-group asset (404/400 exact), insert +
  paid/partially_paid flip conditional on payable status.
- POST /api/payroll/payslips/:id/payments/:paymentId/void —
  reason trim-required 400, payslip+payment FOR UPDATE,
  mismatch 404, already-voided 400, conditional voidedAt IS
  NULL claim, status recompute paid/partially_paid/approved,
  paidAt=now iff paid else NULL (Node exact).

Honest 501 named (leg unproven, never faked):
- Payroll payment JOURNAL leg: PaymentJournalService
  tryPostPayrollPayment/tryReversePayrollPayment exist only as
  post-commit call sites in evidence — debit/credit accounts,
  period resolution, accounting-enabled gate and idempotency
  key absent. Create therefore 501s (whole tx rolls back, no
  money moved) when a CoA account resolves via gateway or
  explicit accountId (the journal cash/bank leg; trigger
  condition inferred, flagged); void 501s when the payment
  carries journalEntryId. Account-less payments/voids proceed.
  Coordinator: supply payment-journal.service.ts evidence to
  close; until then account-bearing salary payments are
  refused, not silently unjournaled.
- Still 501 (out of this sub-lane scope): POST
  /api/accounting/payments/backfill-journals, POST
  /api/payroll/salary-structure.

Gaps / verify at gate:
1. No cargo/live-DB proof in-lane. SQL shapes follow Node
   column evidence; enum literal casts, extract(epoch) joining
   ms, ANY(text[]) claim binds need compile+DB verdict.
2. toDhakaDateOnly body not in evidence: implemented as
   Asia/Dhaka (UTC+6) date reduction, midnight wall-as-UTC
   binds, periodKey from start — golden-pin offset inputs.
3. divMoney precision not in evidence: Decimal division
   (28 sig digits) then per-item round; half-poisha boundary
   with repeating ratio is the only divergence risk.
4. Response bundle reuses wave10 get_payslip shape (money
   ::text strings, employee row_to_json, items ORDER BY id);
   Node generate returns insertion-order items + EMPLOYEE spec
   + Decimal JSON — golden diff must pin.
5. now() tx-constant wall-UTC replaces Node ts(new Date())
   binds; TIMESTAMP(3) truncation by column type assumed.

## Wave 24 lane C delta

Implemented (no unconditional 501 mounts left in accounting):
- POST /api/accounting/payments/backfill-journals — dryRun /
  limit (default 500, max 2000 per kind), scan payroll ->
  supplier -> order receipts (journalEntryId IS NULL guards,
  paidAt/recordedAt DESC), per-candidate own tx, failure =
  item `failed` (Node guard parity), dry-run read-only
  `would_post`. Poster guards exact per kind (adopted,
  payment_not_found/recorded/voided, COD settlement guard,
  no_mapped_account, accounting_disabled, zero_amount),
  system accounts lazily ensured, balanced exact-Decimal
  two-leg journal, covering period lazy-create, JE counter,
  conditional anchor stamp. Item amount exact string
  (Node Number(amount) — exact wins).
- POST /api/payroll/salary-structure — DTO validation, exact
  Decimal from number text/string, employee FOR UPDATE,
  Dhaka effectiveFrom vs joining date, HALF_UP 2dp amounts,
  deactivate prior structures (effectiveTo = effectiveFrom-1d),
  insert active, mirror netSalary to Employee.salary,
  money ::text response. tenant_id $n::uuid throughout.

Remaining: pre-existing conditional payroll journal legs
only. No live-DB proof in this lane.
