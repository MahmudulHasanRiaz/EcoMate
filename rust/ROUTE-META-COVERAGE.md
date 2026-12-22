# RouteMeta table + subscription/limit guards — coverage (wave 4 lane A)

Node evidence: main `69d487c` — all 149 tenant-api controller files
(fetched via GitHub connector), `tenancy/tenant-subscription.guard.ts`,
`tenancy/tenant-entitlements.service.ts`,
`entitlements/{tenant-limit.guard,tenant-limits.service,
entitlements-drizzle.repository}.ts`, `packages/shared-types/src/limits.ts`,
`common/utils/dhaka-time.ts`.

## Key finding: inventory CSV under-captured decorators
`inventory/routes.csv` shows empty `guards_permissions` for 365 tenant
routes whose controllers DO carry class/handler decorators (e.g.
accounting: class `@RequiresFeature('admin_accounting')` + handler
`@Permissions(...)`). It also captured comment text as decorators
(POST /api/orders shows `BillingArea('orders',…)` +
`RequiresLimit('orders_per_month')` from a comment explaining their
deliberate absence — never-pause). So the table is generated from
controller sources, not the CSV; the CSV is only a cross-check.

## Generated table (`tools/gen_route_meta.py`)
- Parses class + handler decorators; merge = Node guard semantics
  (handler overrides class via getAllAndOverride; RequiresFeature
  unions both levels). Imported feature constants resolved from
  their defining modules (ORDER_SMS_FEATURE=admin_notifications,
  REFERRAL_FEATURE=storefront_referral,
  MIGRATION_FEATURE_KEY=store_migration); zero unresolved.
- **1,185 routes generated = 1,185 unique inventory routes**
  (1,187 CSV rows incl. 2 duplicates), 0 generated-only,
  0 inventory-only, 0 duplicates.
- Meta census: public 167, roles 864, permissions 338,
  permissions-any 169, features 930, own-scoped 19,
  revenue-write 15, skip-subscription 105, skip-tenant 73,
  billing-area 7, requires-limit 8
  (products×2, storage_mb×3 amount 0, landing_pages, staff_users,
  warehouses). Every non-public route has a declaration
  (asserted in tests).
- Lookup: method + segment match, static beats `:param`
  (e.g. /api/products/slug/:slug over /:id); unknown route =
  authenticated own-scoped floor in the bin (fail closed).
- Regenerate: `python3 tools/gen_route_meta.py --src <node-src>
  --routes-csv <inventory/routes.csv> --out
  crates/ecomate-api/src/guard/route_meta_table.rs`
  (node-src = checkout/fetch of apps/backend/src/**/*.controller.ts).

## Wiring
- `RouteMeta` fields are now `&'static` slices (zero-alloc static
  table); added `skip_tenant` + `requires_limit`.
- Bin `meta_for` reads the table (interim public-prefix selector
  deleted); `require_tenant` honours `@SkipTenant()`.
- Guard order in tenant-api bin now Node-exact: tenant middleware →
  correlation → TenantGuard → **subscription → limit** → session →
  roles → feature → permissions.

## Subscription guard (`guard/subscription.rs`)
- Pure decision = existing domain port `subscription_gate`
  (payment-pending whole-tenant gate BEFORE @SkipSubscription,
  17 open prefixes + cache-purge read, revenue-write never-pause,
  POS grace carve-out, blocked areas with orders/
  storefront_checkout filtered, quota-end back-office block).
- IO added: quota snapshot — registry `quotaState` (now parsed in
  the bin registry poller: included/posGraceOrders/postpaid/
  period) + live non-trashed order count in period, 30 s
  per-tenant cache (Node QUOTA_CACHE_TTL_MS; registry-refresh
  cache-drop approximated by TTL only).
- TenantRecord gained `limits` (registry `plan.limits`, Node
  coerceLimit: finite non-negative floored, else unlimited) and
  `quota`.

## Limit guard (same middleware, after subscription)
- `@RequiresLimit(key, amount?)` on writes only; absent limit =
  unlimited; `amount<=0` → `used >= limit` (storage_mb checks),
  else `used + amount > limit`; exact Node message + labels.
- Count SQL 1:1 from entitlements-drizzle.repository (tenant
  predicate + RLS, read-only tx): products (status<>'draft'),
  orders_per_month (Dhaka month start), storage_mb
  (ceil(media bytes/MB)), per-provider stores (not DISCONNECTED),
  warehouses, landing_pages, courier max-per-courier.
- DB failure = 500 fail-closed (Node throws).

## Unknowns / divergences (honest)
1. `staff_users` count uses Node's fallback (linked active
   profiles); Node production counts central-org members — bulk
   members client not ported yet (guard lane gap #2).
2. Quota cache invalidation on registry refresh not wired
   (30 s TTL only; Node clears on refresh so unblock is instant).
3. `@RateLimitPolicy` (56 decorator sites) not in RouteMeta —
   rate-limit guard is a separate lane; table does not carry it.
4. `@UseGuards(...)` module guards (e.g. AccountingEnabledGuard)
   not modelled — per-module guard lane.
5. No live DB proof: quota/limit SQL compile/unit only, never run
   against Postgres; table/column spellings from Node drizzle repo.
6. Registry payload `plan.limits`/`quotaState` shapes taken from
   platform dto.rs + Node registry record; platform computation of
   blockedAreas/quotaState still `[]`/`null` (platform lane), so
   quota/limit enforcement activates when the platform publishes
   real values — until then limits read as unlimited, exactly as
   Node behaves with an absent limit.
7. Subscription guard runs on assembled module routes only;
   routes not yet assembled in the bin 404 before guards (Nest
   global guards also skip unmatched routes).
