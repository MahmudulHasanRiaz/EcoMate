# HR + POS + Expenses coverage (wave 12 lane B SQL legs)

Scope: hr-attendance 13, hr-leave 11, hr-shifts 11,
hr-self-service 22, employees 11, expenses 6, pos 12 =
**86 routes, 0 parity-ticked** (no golden/isolation proof).
Adjacent out of lane: hr-schedule 3, hr-ledgers 6,
hr-payments 3, pos-analytics 3.

## Implemented (real SQL, tenant_id=$1::uuid + RLS GUC): 81/86
- Employees list/get (dept/designation/preset/reportingTo/
  User-profile joins, salary::text), bank-accounts
  list/create/update/primary/delete (primary demotion +
  EmploymentHistory audit snapshot). [7/11]
- Expenses list/get/create/update/delete/summary
  (category/paymentAccount/journal joins, amount::text,
  category/account validation messages verbatim; delete
  unlinks+deletes journal). [6/6, journal branch below]
- Attendance check-in/break start+end/check-out tx
  (employee status+mode gate verbatim, day FOR UPDATE,
  Bangla conflict messages verbatim, worked/break minutes
  materialized), today/day-state, list, history, report,
  daily-overview, adjustments list/create, day create,
  close-session. [13/13]
- Leave types CRUD (409 messages), requests list/create
  (overlap gate pending/approved 409), approve/reject/
  cancel (pending-only + decisionNote rules), balances,
  calendar (approved only). [11/11]
- Shifts list/get/create/update/delete-deactivate,
  custom-preset find-or-create, rotation get/set/clear/
  bulk/quick-assign (close-open + insert). [11/11]
- Self-service profile/salary/payslips(+get/payments)/
  commissions/earnings/deductions/schedule/performance,
  my leave types/balances/requests/create/cancel,
  my attendance/today/report + self clock (today-only).
  [22/22]
- POS sessions open (advisory lock, active-exists + invalid
  showroom verbatim)/active/close (PAID SUM::text, expected
  exact)/orders, customers find/quick, products list,
  validate-stock, availability (mode-aware), order get
  (showroom-scoped), transfer-requests (availability check
  + REQUESTED header/items). [11/12]

## Honest 501: 5 routes + 2 conditional branches
- POST/PUT/DELETE /api/employees[/{id}], GET
  /api/employees/search/ba-users — central-auth membership
  sync/search leg (never fake membership).
- POST /api/pos/orders — validate-then-501: session header,
  full-discount guard, exact totals + exact payments real;
  sale tx (stock deduct + order/payment/journal/commission)
  leg pending.
- Expense create/update when journal required
  (accounting_enabled + category account + payment
  account) → 501 before any write; never journal-less money.

## Known gaps / approximations (golden must pin)
- No live DB proof in this lane: compile+unit only. SQL
  shapes from Node main 69d487c evidence; table/column
  names unverified against live schema for: EmployeeDeduction,
  PayrollPayment, ManagedStock, OrderPayment, StockTransfer
  (+Item), User profile insert columns, Product barcode/sku.
- to_jsonb row rendering: money overridden ::text where
  known; other numerics render JSON number, timestamps
  without Z — Node Decimal/Date shapes differ.
- Day-state, performance, expenses-summary (Node Number vs
  Rust decimal string), products list, validate-stock and
  receipt shapes approximate vs Node.
- Attendance materialize: worked/break minutes only; shift
  metrics (scheduled/overtime/late/early/outside, PRESENT→
  LATE promotion) not recomputed.
- Rotation writes skip EmploymentHistory (Node historyTx).
- POS customer find: central-auth member exclusion not
  wired (candidates only); quick-create email domain
  `@pos.local` placeholder vs Node tenant domain.
- Files handlers.rs/handlers_attendance.rs/
  handlers_leave.rs/pos/handlers.rs exceed ~600-line split
  rule; split before merge if coordinator requires.
- Guard metadata (feature/roles/permissions) guard-lane seam.

## Gates (wave 12 lane B)
- cargo fmt exit 0; clippy -j2 -p ecomate-api -p tenant-api
  --all-targets -D warnings exit 0 (pre-existing tower-http
  unused-dep manifest warning only).
- Bin wiring: hr::routes(HrState{db}), pos::routes(PosState{db}).

## Wave 24 lane C delta (employees)

Implemented (no unconditional 501 mounts left in hr):
- POST /api/employees — central user check, existing-employee
  409, attendance-method gate, department/designation/preset/
  manager checks, preset anti-escalation (default
  system-preset-manager exempt), hire demotion via central
  membership (admin/superadmin exempt, unknown org role 400),
  EMP counter (Dhaka yyMMdd), nested salary structure (exact
  Decimal, net mirrored to Employee.salary), nested bank
  (primary, PENDING, accountName fallback central name),
  shift preset/rotations + history, identity shape.
  Saga order Node-exact: central PATCH before local tx, no
  compensation on local failure.
- PUT /api/employees/{id} — changed-reference checks,
  self-reporting 400, status transitions, rehire/terminal
  rules, history rows (status/department/designation/
  employment_type/reporting_manager/personalInformation/
  employmentInformation/shift), scalar whitelist update
  (salary exact Decimal), shift rotation close/open,
  custom access sanitize + anti-escalation + override upsert
  after main tx, identity shape (role display fail-soft).
- DELETE /api/employees/{id} — findOne, delete-guard precheck
  (11 models, 409 archive message), central membership
  restore/remove, delete tx with guard recheck + FK 409,
  returns pre-delete detail + identity.
- GET /api/employees/search/ba-users — central search (20),
  exclude already-employed, role from org memberships
  fail-soft, non-member = customer.

Conditional 501 named: central-auth saga seam when
INTERNAL_SERVICE_SECRET is absent — create/delete/search
refuse before any write; update proceeds locally with
employee role fallback. Central client: AUTH_INTERNAL_URL ->
AUTH_SERVICE_URL -> http://auth:4200, 10s timeout, Node
assertInternalOk / membership fail-closed messages.
Table spelling note: override table written as
`user_permission_overrides` (guard profile_store spelling);
unverified vs live DDL. No live-DB/central proof in lane.
