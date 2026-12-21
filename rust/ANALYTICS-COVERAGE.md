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
