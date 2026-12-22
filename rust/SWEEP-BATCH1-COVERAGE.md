# Sweep batch 1 coverage (wave 9 lane B)

Node evidence: main 69d487c controllers/services/drizzle repos read
directly (tasks, dispatch, tracking, business-analytics).

## Implemented (real SQL legs, parity-ticked 0 — no live DB proof)
- **tasks 15/15**: list (search ILIKE escaped, enum filters with
  in_progress->'in progress' DB label, sort whitelist), detail
  (+latest 20 time entries, profile identity shape), create
  (TASK-YYMMDD-NNNN displayId), update, delete, bulk delete/update,
  timer start/pause/resume/stop (FOR UPDATE active entry, auto-assign
  + in-progress transition, actualMinutes recalc), log-time,
  time-entries page, employee task list, productivity report
  (Dhaka bounds, page-scoped totals = Node behaviour preserved).
- **dispatch 5/12**: list (+facets, search OR branches), detail,
  flagged, metrics, resolve-flagged (accept/accessories/cancel exact
  messages). Money courierAmount/order.total as ::text strings.
- **tracking 3/24**: source-policy GET/POST (5 categories, defaults,
  SystemSetting upsert), public config (consent/advancedMatching/
  externalId flags; ga4/clarity null until entitlement leg).
  Delete + monitoring routes validate input Node-exact then 501.
- **business-analytics 0/29**: filter DTO validation implemented
  (preset/date/granularity/source 400s); composed money services
  honest 501 — no faked aggregates.

## Honest 501
- dispatch 7: create, assign, status, sync-status, cancel-preview,
  confirm-panel-cancel, remove (courier external + stock/money).
- tracking 21: events/context/page-view capture, identity,
  monitoring aggregates (queue/Redis/provider legs), replay/dead,
  deletion erasure.
- business-analytics 29: pnl/overview/sales/customers/marketing/
  inventory/expenses/fulfillment/reconciliation/lenses + internal
  rollup backfill/coverage (service-token + rollup derive).

## Gaps / verify at golden
- No SQL run against live Postgres; column shapes from Node drizzle
  repos (Employee.departmentId/designationId, UserProfile
  firstName/lastName/email, SystemSetting conflict target).
- Task update explicit-null keeps old value (COALESCE) vs Node
  undefined-strip; pin at golden.
- Productivity from/to echo raw query (Node echoes resolved dates).
- Tracking config consent key name assumed tracking_consent_required.
