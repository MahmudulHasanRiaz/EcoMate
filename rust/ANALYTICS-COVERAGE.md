# Analytics coverage — Batch 4 lane C

Node evidence: main `69d487c`. Inventory scope: analytics 4,
dashboard 15 (+1 activity-log = 16 rows incl. recount), 
business-analytics 29, marketing 96. Total in scope: **144 routes**.

## Ported (handler + repo SQL + domain rules): 18

Analytics (Roles superadmin/admin/employee + RequiresFeature
`admin_analytics`): sales-kpi, revenue-trend, marketing-kpi,
traffic-sources.

Dashboard (Roles + `admin_orders`): stats, analytics,
pending-orders, low-stock, top-products, order-status-distribution,
revenue-by-payment, new-customers, pending-refunds,
pending-payments, today-kpi, operational-kpis,
operational-pipeline-kpis, activity-log.

SQL ported 1:1 from Node drizzle repositories
(`analytics-drizzle.repository.ts`, `dashboard-drizzle.repository.ts`):
explicit `tenant_id = $1` on every table/join + RLS GUC, bound-side
UTC conversion for naive TIMESTAMP columns, money `::text` exact
Decimal, Dhaka-day bucketing for revenue trend, lifecycle
COUNT(DISTINCT order_id) with courier-literal normalization in SQL.

## Registered honest 501: 1

- `GET /api/dashboard/pending-dispatch` — Node returns full Order
  rows via Prisma findMany incl. capability secrets
  (viewToken/idempotencyKey). Node's own drizzle lane excluded it.
  Safe projection must be decided before porting; never select
  secrets.

## Foundations ported, endpoints remaining: 125

Domain (`crates/ecomate-domain/src/analytics/`): Dhaka time
(fixed +6, day/month/hour buckets, `dhakaDayRange` incl. ISO-datetime
full-day rule), range presets + comparison window + auto-granularity,
KPI envelope (ok/zero/no_data/not_applicable/unavailable),
FORMULA_VERSION, KPI maths (AOV/refund/bounce/pages-per-session/share,
exact Decimal HALF_UP), day-series zero-fill, cache key + TTL rules
(60s live / 15min closed, `analytics:` / `analytics:dashboard:`
prefixes), activity/cohort status tiles, name/limit rules.
Golden tests pin the 17:59Z vs 18:00Z Dhaka boundary.

Remaining endpoints, in suggested order:
1. business-analytics 29 (28 GET + rollup backfill POST): overview,
   pnl, sales/*, products/*, customers/*, marketing/*, expenses/*,
   inventory/*, fulfillment, reconciliation, lenses. Services are
   large (sales 1496, marketing 1147, overview 833 lines) and depend
   on analytics-filter.service (599) + metric-contract (798) —
   filter/context resolution is the next foundation slice.
2. marketing 96 (41 GET reads first: campaigns, attributions,
   analysis/*, ad-accounts/entities lists; writes/sync/OAuth after,
   provider-bound).

## Known divergences / unknowns

- **Cache not bound**: keys/TTL ported, handlers compute fresh.
  Node caches analytics 5–15min, dashboard 60s/15min. Wiring lane
  must bind ecomate-cache with tenant-scoped keys; until then Rust
  is correct-but-uncached (perf gate item, not correctness).
  Node analytics cache keys carry NO tenant in the key itself
  (pre-existing; CacheService adds `t:<tenantId>:`) — verify
  isolation at wiring, do not replicate blindly.
- **Invalid date**: Node Invalid Date → comparisons false → empty
  result. Rust returns 400. Golden pass to confirm acceptable.
- **Money rendering**: Node `Number(decimal)` float; Rust exact
  Decimal -> JSON number. KPI rounding exact HALF_UP vs Node float
  Math.round: half-boundary values can differ by 0.01 (e.g. AOV
  2.135 -> 2.14 exact, 2.13 float). Per Boss decision: exact wins,
  divergences reported, never replicated.
- **Pending refunds/payments**: full column specs ported; Prisma
  Decimal serializes as string — replicated. Column existence
  (accountId, journalEntryId, ...) unverified against live DDL.
- **No live-DB proof**: SQL compile/unit only, never run against
  Postgres. `timeline` JSONB shape, `PageView.source/sessionId`,
  `Product.images` JSON assumed from Node repo code.
- Dashboard `analytics` placeholders (uniqueVisitors 0,
  bounceRate "0%") preserved verbatim from Node.
- Guard chain (Roles/RequiresFeature) is middleware-lane owned;
  handlers assume TenantContext extension present.

## Wave 15 lane B part 1 — Business Analytics (29 routes)

Node evidence fetched via GitHub connector into
`wave15-analytics/node/` (all BA services + repo + DTOs + envelope/
range/coverage utils + METRIC_DICTIONARY). Extra dependency files
fetched beyond the BA dir, same route: `common/finance/
return-impact.ts`, `common/finance/order-due.ts`,
`common/utils/phone-utils.ts`, `sales-channel/legacy-channel-map.ts`,
`sales-channel/sales-channel.mapper.ts`,
`orders/channels/channel-flags.ts`, `orders/order-scope.ts`,
`courier-settlement/cost-projection.ts`. No GitHub 429 occurred.

### Implemented: 27/29 (1 conditional, see below)

overview, pnl, lenses, fulfillment, reconciliation,
sales/summary, sales/funnel, sales/pipeline, sales/settlement,
expenses (root), expenses/summary, expenses/trend,
expenses/categories, expenses/list,
customers/summary, customers/cohorts, customers (list),
marketing/summary, marketing/campaigns, marketing/undated,
inventory/movement, inventory/stockouts, inventory/ledger,
products, products/{id}, products/uncosted,
inventory/value **scoped only** (warehouse/product/variant —
reconstructed from CostingLot history exactly as Node).

All compute in Rust from tenant-scoped SQL (explicit
`tenant_id = $1::uuid` every table/join + RLS read-only tx, naive
TIMESTAMP bound-side UTC, money `::text` exact Decimal, Dhaka
bucketing). Metric contract ported: delivered-only recognition,
Partial kept-items, return/refund classification, received-return
impact, allocateDiscount integer-poisha largest-remainder, COD
settlement actuals + online DCR inference, marketing spendDate-only,
product combo expansion, reconciliation R1–R12/R14–R18 + R13
deferred-warn + W1–W12.

### Honest 501: 2 + 1 conditional leg

- `POST /api/internal/analytics-rollups/backfill`,
  `GET /api/internal/analytics-rollups/coverage` — analytics rollup
  engine (writer + coverage read) absent.
- `GET /api/business-analytics/inventory/value` **unscoped** —
  Node delegates closing to `InventoryService.valuation()` FIFO
  cross-check (closing_only disclosure); that service is not ported
  (`/api/inventory/valuation` is itself a stub), so unscoped value
  returns 501 naming the leg instead of inventing a close. Scoped
  value is fully implemented.

### Divergences / caveats

- Cache read-through not bound (same seam as analytics module):
  compute fresh, never stale-wrong.
- Money exact Decimal; Node float artefacts (e.g. ৳ formatting in
  gap reasons, `toFixed(2)` strings) rendered from exact values.
- `salesChannel` enum values unknown (shared-types not fetched):
  accepted as string; unknown value matches no rows vs Node 400.
- P8 `NEW_SALES_CHANNEL_MODEL_ENABLED` read from env, fail-closed,
  Node-exact gating of canonical dims/breakdowns.
- Legacy-channel quirk replicated: only WEBSITE/POS get legacy
  fallback (Node indexes legacy→v2 map by v2 value).
- `variantId` absent-vs-null not distinguishable in DTO: explicit
  null variant scope (Node `variantId: null`) is not expressible;
  unset = unscoped.
- Overview cohort widened to comparison start with strip inputs
  over the widened window (Node stripRange = current range);
  trend/comparison figures unaffected, strip counts come from the
  separate P&L build.
- Reconciliation R9 replicates Node's definition verbatim
  (totals.collected vs online-only refunded/retained).
- SQL column/table names from Node repo code, unverified against
  live DDL; no live-DB proof yet (compile + unit tests only).
- Key order in a few amount objects may differ from Node object
  literal order (JSON semantics identical).

### Gates

`cargo fmt --all` clean; `SQLX_OFFLINE=true cargo clippy -j 1
-p ecomate-api --all-targets -- -D warnings` exit 0;
`cargo test -j 1 -p ecomate-api` exit 0 (130 passed, 10 of them
business_analytics unit tests; first full run OOM-killed during
link under parallel-lane memory pressure, rerun clean).
All BA files <600 lines.
