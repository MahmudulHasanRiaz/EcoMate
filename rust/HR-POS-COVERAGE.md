# HR + POS + Expenses coverage (wave 2 lane B)

Scope (inventory-verified): hr-attendance 13, hr-leave 11,
hr-shifts 11, hr-self-service 22, employees 11, expenses 6,
pos 12 = **86 routes registered, 0 parity-ticked**.
Adjacent out of lane: hr-schedule 3, hr-ledgers 6,
hr-payments 3, pos-analytics 3.

## Pure logic implemented (golden-tested)
- Clock state machine not-in/working/break/day-done
  (header widget semantics), re-check-in same day, checkout
  on break, day-state derivation, worked/late minutes.
- Leave balance (entitled+carried-used-pending), request
  validation, overlap ranges, pending/approved blocking,
  decision transitions.
- Shift duration incl. overnight, rotation roster validation.
- Expenses exact-poisha validation + summary total.
- POS sale totals exact poisha (per-line HALF_UP once,
  discount floor), payments sum EXACTLY to total (Node
  validatePaymentsExact; empty = implicit CASH), change due,
  session close variance, stock validation.

## Validate-then-501 handlers
POST hr/attendance/check-in (date shape), POST
hr/leave-requests (range), POST expenses (exact amount),
POST pos/orders (totals + exact payments). All other 82
routes honest 501; repo.rs = SQL port spec only.

## Node evidence
hr-attendance.service state machine (FOR UPDATE day lock,
exactly-once), hr-leave overlap gate (pending/approved),
pos-orders validatePaymentsExact + PAID-always, pos session
close PAID-total SUM ::text, cross-tenant session 404.

## Remaining / unknowns
- All SQL legs: attendance day/sessions/breaks tx, machine
  ingest, adjustments, daily-overview/report/history shapes;
  leave types/balances/calendar + approve side-effects;
  shift presets/custom-preset/bulk-rotation/quick-assign;
  self-service profile/earnings/deductions/commissions/
  performance/schedule shapes; employees CRUD + bank
  accounts primary rule + ba-users search; expenses
  summary grouping; POS customers/products/availability,
  sessions lifecycle, transfer-requests, stock deduct.
- Exact Node error messages for clock/leave (domain messages
  provisional), grace/late policy source, leave accrual/
  carry-over rules, half-day handling, holiday calendar.
- Guard metadata (feature/roles/permissions) guard-lane seam.
- No live DB proof; SQL unexecuted.
