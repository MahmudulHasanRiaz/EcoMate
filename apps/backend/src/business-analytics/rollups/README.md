# Analytics daily rollups — Piece E (Chunk 1)

Precomputed per-(tenant, Dhaka day, status, channel) sums of the
ORDER-derived P&L lines, so P&L / overview / sales / trends range scans
read a handful of rows instead of re-loading the tenant's whole order
history and re-running `computePnl` in JS.

## Files

| File | What it is |
| --- | --- |
| `prisma/schema.prisma` — `AnalyticsDailyRollup` | The table (appended; no existing model touched). |
| `prisma/migrations/20261208010000_analytics_daily_rollups/migration.sql` | CREATE TABLE + tenant-first indexes + explicit RLS (ENABLE/FORCE + `tenant_isolation` policy + `tenant_id_guard` trigger + grant). |
| `rollups/rollup-derive.ts` | Pure derivation: `PnlOrderInput[]` → per-day buckets. Mirrors `computePnl` operation-for-operation. No Prisma, no Nest. |
| `rollups/rollup-refresh.service.ts` | Incremental refresh (whole-day re-derive), batched/resumable backfill, 6h scheduler, manual triggers. |
| `rollups/rollup-read.service.ts` | The read interface for Pieces B/C: `getDailyRollups()`, `sumRange()`, `coverage()`. |
| `rollups/__tests__/rollup-derive.spec.ts` | Footing tests: rollup sums vs `computePnl` on the same fixtures. |
| `rollups/__tests__/rollup-refresh.service.spec.ts` | Mocked-Prisma service tests. |

## Grain and event dating (the design)

Each measure is dated by **its own event day** (Dhaka calendar day):

- **Recognition measures** (`recognisedOrders`, `grossSales`, `discounts`,
  `cogs`, `fulfillmentCost`, `paymentFees`, `deliveryChargeRetained`,
  `partial*`, `costNotSet*`): the recognition day — Dhaka day of
  `revenueDate` (latest Delivered transition, Dispatch fallback) or the
  latest Partial transition. Built on `revenueDate`, **never** on a
  `createdAt >= range.start` lower bound (excluded-as-wrong: orders
  created before the range deliver inside it — proven by the backdated
  fixture in the footing spec).
- **Return measures** (`returnsAmount`, `returnedCogs`, `damagedCogs`,
  `returnEvents`, `receivedReturnEvents`): the return event day
  (timeline Returned/Damaged transition for whole-order reversals;
  `Return.receivedAt` for item-level returns; damage-log date for later
  damage). A delivery recognised in an earlier period that is returned
  in this period reverses **here** — prior periods are never rewritten.
- **Refund measures** (`refundsReversal`, `informationalRefunds`): the
  refund event day (`processedAt ?? createdAt`), D7-classified exactly
  as `computePnl` classifies them.
- **Cash / booked** (`cashCollected`, `cashPayments`, `bookedAmount`,
  `bookedOrders`): payment / order `createdAt` day (the L3 cash and L1
  booked lenses). Cash counts PAID payments of every non-trashed SALE
  order, recognised or not, exactly as `buildReport` does.

**Dimensions.** `status` is the order's **current** status name at
refresh time (snapshot semantics — a later status change re-derives the
affected days). Unfiltered sums are unaffected; status-filtered sums
are current-status views. `channel` is the canonical V2 channel when
set, else the legacy `salesChannel` mapped through
`LEGACY_CHANNEL_TO_V2`, else the unmapped legacy value
(`WALK_IN`/`OFFLINE`/`OTHER`), else `'UNKNOWN'` (never NULL — NULLs
break the unique key). `kind` is absent by design: the cohort is
SALE-only (`saleOrderOnlyWhere`), so a kind column would be constant.

**Not in this table (deliberate).** Marketing cost (spendDate-dated,
own source table), operating expenses (expenseDate-dated, own table),
and the range-independent diagnostics (undated deliveries,
`returnReceivedUndatedEvents`, strip counters) — none of them can be
summed over days. A P&L consumer adds live marketing + opex to the
rollup's order-derived subtotal. Line-scoped filters
(product/variant/category/warehouse, customer segment, payment method)
also stay on the live path: a `(tenant, day, status, channel)` rollup
cannot serve them (same reason R1 holds on the unscoped scope only).

**Known edge — whole-order-reversal receive-damage cost.**
`computePnl` adds a reversal's `receiveDamageCost` only when the
timeline return transition is in range AND the receipt is in range (a
conjunction of two days). A single-day grain cannot represent that
conjunction exactly. The derivation buckets `receiveDamageCost` by the
receipt day and includes it only when the timeline-return day equals
that receipt day (the standard flow: the same staff action writes
both on the same day). When a damaged receipt and its timeline return
fall on different days, the rollup omits the off-day portion; the gap
is exactly that portion's `receiveDamageCost` and is asserted
(quantified) in the footing spec — never silently claimed exact.
Partial orders are unaffected and foot exactly.

## Refresh / backfill

- **Incremental refresh:** a day is re-derived whole — `DELETE` all
  rows for (tenant, day), then `INSERT` the fresh rows, in one
  transaction. Idempotent; contributions that moved out of the day
  (status change, `revenueDate` correction, trashed) vanish with the
  delete. Candidate loading for a day uses bounded indexed day
  predicates only (`revenueDate` / `createdAt` / `updatedAt` in the
  day, plus refunds / PAID payments / received returns event-dated in
  the day) — never a full-history scan.
- **Scheduled job:** trailing-7-day refresh every 6h, api-owned
  (same `setInterval` + `schedulersEnabled()` pattern as the tracking
  retention cleanup; this repo has no `@nestjs/schedule`). The
  trailing window catches late/backdated events dated within it. A
  backdated event older than the window needs an explicit
  `refreshRange()` / `refreshOrder()` call — that is the manual/admin
  trigger, not a silent gap.
- **Backfill:** `backfillTenant(tenantId, { fromDay, toDay })` — one day
  per transaction, resumable via `fromDay`, starting at the earliest
  of `min(revenueDate)` / `min(createdAt)`. Run once after the
  migration, before any reader trusts the table.
- **Operator trigger:** `POST /api/internal/analytics-rollups/backfill?tenantId=<uuid>&slug=<slug>`
  (optional JSON body `{ fromDay, toDay }`; omitted = full history)
  and `GET /api/internal/analytics-rollups/coverage?tenantId=<uuid>&slug=<slug>`
  (optional `fromDay`/`toDay` query). Both are platform/operator-only:
  header `x-platform-service-token: $INTERNAL_SERVICE_SECRET` (same
  guard as internal media); tenant users cannot reach them. Backfill
  is idempotent and its response carries the coverage report for the
  processed range (`daysProcessed`, `rowsWritten`, earliest/latest
  rollup day, missing days). Missing days are days with no rows —
  including legitimately empty days — never proven zeros; the proof a
  range was processed is `daysProcessed` over that range.
- **COD settlement:** the refresh service takes
  `AnalyticsFulfillmentService` as `@Optional()`. When wired, settled
  COD orders foot exactly like `computePnl`; when absent, COD
  delivery-charge-retained is treated as unsettled
  (`UnavailableSettlementSource`) and the shortfall is exactly the
  settled-COD DCR (visible via `codSettledOrders == 0`).

## Wiring point (for the integrator — one registration)

No existing module/service file was edited in this piece. To enable:

```ts
// business-analytics/business-analytics.module.ts
import { AnalyticsDailyRollupRefreshService } from './rollups/rollup-refresh.service';
import { AnalyticsDailyRollupReadService } from './rollups/rollup-read.service';
// providers: [..., AnalyticsDailyRollupRefreshService, AnalyticsDailyRollupReadService],
// exports:   [..., AnalyticsDailyRollupRefreshService, AnalyticsDailyRollupReadService],
```

Registration starts the 6h scheduler (`OnModuleInit`, api-owned) and
makes the read service injectable for Pieces B/C. Env flag:
`ANALYTICS_ROLLUP_REFRESH_ENABLED=false` disables the scheduler
(service methods still work as manual triggers). The operator
backfill/coverage trigger (`internal-rollup.controller.ts`) is
registered in the same module; there is deliberately no
tenant-facing trigger.

## Reading (Pieces B/C contract)

```ts
const rows = await read.getDailyRollups({ startDay: '2026-09-01', endDay: '2026-09-30' });
const totals = await read.sumRange({ startDay: '2026-09-01', endDay: '2026-09-30' });
// totals.netSales / totals.cogsNet / totals.grossProfit are order-derived;
// add live marketing + opex for contribution / net profit.
const cov = await read.coverage({ startDay, endDay });
if (!cov.covered) {
  // Fall back to the live computePnl path for cov.missingDays.
  // A missing day is "not yet rolled up", NEVER zero.
}
```

`sumRange()` sums in integer cents and rounds back to 2dp, so range
sums foot exactly. `netSales` (= gross − discounts − returns −
refundsReversal) and `cogsNet` (= cogs − returnedCogs + damagedCogs)
are stored per row and sum correctly because every input is additive.
`partialReturnedAmount` is informational only — never subtract it
again (the returned portion of a Partial order is already excluded
from gross via kept-items recognition).

## Footing verification

`rollups/__tests__/rollup-derive.spec.ts` compares rollup sums vs
`computePnl` (the oracle) on fixtures covering online/COD recognition,
partial kept-items, whole-order reversal on a later day, damaged
receipts, received returns, later damage, reversal vs informational
refunds, backdated delivery, undated delivery, and manual
cost-not-set lines — over single days, the full month, and a range
starting before any delivery. See the spec for exact numbers; the
only quantified non-footing case is the split-day damage edge above.
