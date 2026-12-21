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
