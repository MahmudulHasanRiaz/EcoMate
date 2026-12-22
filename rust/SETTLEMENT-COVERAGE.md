# Settlement coverage (Batch 4 lane B, 2026-12-22)

Node evidence main 69d487c. Routes in scope: **56**
(commissions 20, courier-settlement 34, customer-credit 2).
Registered in api/settlement/mod.rs: 56. Implemented non-501: **2**
(purposes, rules/preview pure math; preview response shape
provisional). Parity-ticked: **0** (no live DB, no golden diff yet).

## Pure logic ported + golden-tested (domain/settlement)
- Commission: calculateCommissionMoney exact (basis, min gate,
  fixed/percent, cap gt-not-gte, HALF_UP once, <=0 null),
  thresholdQualifies (51st earns), periodKeyFor Dhaka daily/
  ISO-weekly/monthly/yearly, purposes list.
- Expected COD: derived due (PAID excl courier_settlement,
  applied credit, row-less PAID=0), approval_pending/exceptional
  never settles, cancelled/trashed/non-COD=0, total fallback.
- COD position/outstanding/payable/shortfalls/cash legs,
  residual + severity (0.05 tolerance, threshold red).
- Matcher: descriptor precedence, dispatch>order, norm
  (trim/100/lowercase), credential-set derivation (agree-or-null).
- Reconciliation subset: MISSING_IDENTIFIER, NO_MATCH,
  DUPLICATE_SETTLEMENT, OVER_SETTLEMENT, OVER_COLLECTION,
  ARITHMETIC_MISMATCH_HARD/SOFT, RESIDUAL_LARGE/UNEXPLAINED,
  EXPECTED_COD_DIVERGENCE + isBlocked ack semantics.
- Finance-rule validation (netRule + courier allowlists,
  Node messages). Customer credit: marginal overpay grant,
  apply clamp, exact <=2dp parse (Node float-epsilon replaced).

## Remaining
- All SQL legs (rules/earnings CRUD+reverse+payout-to-payroll,
  invoice upload/import/finalize/adjustments/accounting post,
  mappings, balances/overview, manual match/revalidate writes,
  credit balance/apply tx with FOR UPDATE).
- Reconciliation remaining ~20 rules (invoice/adjustment scope:
  DUPLICATE_FILE, SOURCE_CORRUPT, UNPROVEN_FINANCE_RULE,
  ACCOUNTING_PENDING, NEGATIVE_PAYOUT_*, correction/revision…).
- Import parsing per provider (Pathao/Steadfast/RedX/Carrybee
  descriptors), finance-rule net computation legs, cost
  projection, commission engine event hooks + reports.
- describeRule text, commission-dates windows.

## Unknowns
- SUPPORTED_COURIERS exact strings/casing (assumed lowercase).
- Preview DTO/response shape; RESIDUAL_UNEXPLAINED exact
  condition (tolerance gate assumed from economics.ts).
- Node float round2 vs exact poisha divergences to pin in
  golden corpus (e.g. residual -0.005: Math.round -> 0,
  HALF_UP away-from-zero -> -1 poisha).
- Table/column shapes + lock orders: extract from drizzle
  repos per leg before staging.

## Wave 14 (2026-12-22, settlement sub-lane; no cargo run — coordinator gates)

Implemented (real SQL tx, tenant_id=$1::uuid everywhere, exact
Decimal text binds, response = existing v2 list/get shape):
- POST /api/hr/commissions/v2/rules (create)
- PATCH /api/hr/commissions/v2/rules/:id (merged validation;
  absent keeps, null clears nullable; employee immutable per DTO)
- POST /api/hr/commissions/v2/rules/:id/active (idempotent
  conditional UPDATE; activation overlap re-check under FOR UPDATE)
- POST /api/hr/commissions/v2/rules/:id/end (Dhaka end-of-today;
  already-ended idempotent no-op)
  Validation Node order/messages: employee required/exists (404),
  purpose allowlist + OrderStatus exists, amount >0 / percent <=100
  / <=2dp, basis, threshold pair+period, min/cap >=0, end>=start,
  overlap 409 exact Node message; 23505 partial-index backstop maps
  to Node create/update conflict messages. Date-only bounds are
  Dhaka days (from 00:00+06, to 23:59:59.999+06) stored UTC wall;
  explicit instants converted to UTC. List/get effectiveFrom/To now
  render the Dhaka day (+6h) instead of slicing the UTC wall.
  Divergences (intended semantics): update overlap excludes self
  and honours merged isActive (Node drizzle validateV2 passes
  neither — PATCH of an active rule self-clashes there); null
  purpose/amountType/amount/valueBasis/isActive on PATCH keep
  existing instead of writing NULL; createdById NULL as Node
  drizzle insert (controller actor dropped there too).

Courier-settlement read tranche (Node evidence fetched via GitHub
get_file_contents: overview/exceptions/adjustments/column-mapping/
reconciliation/snapshot services, dto, overview-query,
courier-settlement-drizzle.repository read SQL, pinned scalar
specs, cost-projection FINALIZED states, economics):
- GET overview, invoices, balances, exceptions,
  invoices/:id (detail+rows/exceptions paging+historical/
  effective/divergence), invoices/:id/historical,
  invoices/:id/effective, invoices/:id/activity,
  invoices/:id/adjustments, mappings, finance-rules.
  Account filter 'legacy'=NULL; overview byAccount ignores account
  filter and shipping sum is not date-bounded (Node verbatim);
  exception KPI severity counts include all statuses; invoice
  list openExceptions = all-exceptions count (Node naming);
  balances LIMIT 5000 orders, expectedCod = overview variant
  (approval_pending/exceptional = 0, PAID excl. courier_settlement,
  applied credit all payments). Money aggregates exact Decimal
  round2 HALF_UP (Node float round2 not replicated); Prisma
  Decimal fields emitted as ::text strings, dates ISO-Z.
  Gaps: overview default range start-of-month in UTC (Node
  server-local); invalid query dates 400 (Node 500 RangeError);
  no live-DB/golden proof yet.

Still honest named 501 (30): commissions report, report/by-rule,
report/trend, report/drilldown, v2 earnings/:id,
earnings/:id/reverse; courier exceptions/:id/acknowledge,
invoices/upload, invoices/:id/source, invoices/:id/adjustments
POST, adjustments/preview, invoices/:id/preview, import, finalize,
discard, reclaim-stale, repair-accounting, post-accounting,
adjustments/:id/reverse, mappings POST/activate/deactivate,
reconciliation, rows/:rowId, rows/:rowId/match,
rows/:rowId/revalidate, finance-rules POST, finance-rules/test,
orders/:orderId/cost-projection; orders/:id/apply-credit.

## Wave 17 (2026-12-22, worker lane B; local, not pushed)

Implemented (+9 routes, honest 501 now 21):
- GET v2/report, report/by-rule, report/trend, report/drilldown,
  v2/earnings/:id (CommissionLedgerV2 aggregates, Dhaka bounds,
  exact Decimal HALF_UP; employeeId-required 400 drilldown).
- POST earnings/:id/reverse (advisory lock, idempotent per
  earning+orderId, manual repeat 409, draft 400, refundedAmount
  pro-rata exact, expense-reversal leg ON CONFLICT DO NOTHING).
- POST mappings, mappings/:id/activate, mappings/:id/deactivate
  (candidate unless alwaysUse, courier allowlist, normalized
  header upsert, idempotent active toggle).
Gaps: descriptor-slot validation simplified to courier+mappable
allowlist; mapping activity-audit leg not ported; trend `to`
param ignored (window ends now, Node default); no live-DB proof.

## Wave 18 (2026-12-22, settle-a lane; local, not pushed)

Implemented all 21 remaining wave17 routes (+21; route-level
honest 501 now 0):
- POST exceptions/:id/acknowledge (invoiceId query required,
  red = NotFound, refresh invoice state + activity).
- POST invoices/upload (multipart, 25MB cap, CSV + XLSX parse,
  provider detect steadfast/pathao/redx/carrybee, alias
  overrides, draft create/resume by SHA, analyze state).
- GET invoices/:id/source, GET invoices/:id/preview,
  POST invoices/:id/import (prepare: match, expected COD,
  findings; commit tx: rows, exceptions, courier_settlement
  payments idempotent by transactionId, marginal credit
  grants; draft/IMPORTING claim only).
- POST invoices/:id/adjustments (source/cost/settlement
  classes, counterpart + correction journal, cost write-back,
  cascade), POST adjustments/preview, POST
  adjustments/:id/reverse (compensating journal, restore
  effective, cascade; already-reversed 400).
- POST invoices/:id/finalize (READY/REVIEW claim CAS,
  red/unacked-yellow gates, snapshot, cost write-back, then
  accounting: disabled skip / posted / failed+warning),
  discard (pre-finalize hard delete, FINALIZING/finalized
  conflict), reclaim-stale (FINALIZING >15min conditional),
  repair-accounting + post-accounting (ACCOUNTING_FAILED
  only, adopt-or-post J1, lazy accounts, JE counter).
- GET reconciliation queue, GET rows/:rowId, POST
  rows/:rowId/match (dispatch pinning, MANUAL, NO_MATCH
  cleanup), POST rows/:rowId/revalidate (materialize
  findings preserving acknowledged).
- POST finance-rules (allowlist, enabled credentials check,
  archive previous, version bump), POST finance-rules/test
  (pure arithmetic).
- GET orders/:orderId/cost-projection (finalized states,
  DATA non-superseded), POST orders/:id/apply-credit
  (order+customer lock, clamp min(requested,balance,due),
  PAID customer_credit payment + negative entry).
Money exact Decimal/poisha; tenant_id=$n::uuid binds;
conditional claims + atomic tx throughout.

Honest seams / gaps (not route 501s):
- File storage: SettlementState has no storage wiring; upload
  analyzes in memory, fileStorageId stays NULL (Node
  storeFile-failure shape). Preview/import/source read bytes
  only from an http(s) fileStorageId URL; no stored file =
  Node-shaped 400; non-URL storage key = honest 501
  "courier settlement file storage read (non-URL storage
  key)". Rust-only upload->import needs storage wiring.
- Import commit synchronous at all sizes; Node async
  >=5000-row queue leg not ported (same result shape).
- Invalid money cells: value 0 + proven=false (Node NaN +
  proven=false); never silently proven.
- Expected-COD divergence flag not fully ported (false).
- XLSX reader minimal: shared strings + first worksheet,
  cached values only, formulas never evaluated.
- No live-DB/golden proof; SQL compile-verified only.
  Parity-ticked stays 0.

Gates (wave18-settle-a/rust): cargo fmt exit 0;
SQLX_OFFLINE=true cargo clippy -j 1 -p ecomate-api
--all-targets -- -D warnings exit 0 (pre-existing
tower-http manifest warning only); cargo test -j 1
-p ecomate-api exit 0, 134 passed / 0 failed (incl. 3 new
courier parse/logic unit tests). New files all <700 lines;
handlers_money.rs 736 (pre-existing 818, shrank).
