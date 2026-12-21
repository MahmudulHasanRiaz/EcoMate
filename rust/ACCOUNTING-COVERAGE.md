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
