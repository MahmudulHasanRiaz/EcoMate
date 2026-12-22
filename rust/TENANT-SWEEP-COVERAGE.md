# Tenant sweep coverage (wave 6 lane B)

Method: inventory/routes.csv tenant-api rows (1,187; 1,185 unique
method+path-shape, matching route-meta census) minus routes already
registered in crates/ecomate-api (parsed .route chains, shape
comparison) minus bin health routes. Generator:
tools/gen_tenant_sweep.py (idempotent; re-run finds 0 missing).

## Counts (exact)
- tenant-api total unique routes: **1,185**
- Registered before sweep: 644 (641 api crate + 3 bin health)
- Registered by this sweep: **541** across **58 modules**
- **Registered after sweep: 1,185 / 1,185 (100%)**, recount-verified
  by re-parsing the tree (missing = 0)
- Parity-ticked by this lane: **0** — sweep handlers are honest 501
  until SQL/service legs land. Registration ≠ parity.

## Sweep modules (Node module -> Rust dir, routes)
marketing 96, inbox_extra 43 (internal/public/webhook remainder),
orders_extra 32, business_analytics 29, tracking 24,
channel_entities 20, tenant_migration 16, tasks 15,
entitlements 13, attendance_devices 13, dispatch 12, campaigns 11,
packing 11, users 11, referrals 10, security_dashboard 9,
shipping 8, tenant_backup 8, job_postings 7, provisioning 7,
returns 7, store_locations 7, billing 6, hr_ledgers 6, hr_extra 6,
notifications 6, order_sms 6, reviews 6, tenant_domains 6,
access_presets 5, blocked_entries 5, departments 5,
designations 5, expense_categories 5, job_applications 5, rtn 5,
tenant_subscription 5, tenant_auth 4, exchange 4, refunds 4,
activity_logs 3, hr_schedule 3, import 3, pos_analytics 3,
scanner 3, shipment 3, cache_purge 2, courier_extra 2,
delivery_areas 2, tenancy 2, cod_mismatch 2, permissions 2,
sales_channel 2, security 2, app_root 1, search 1,
observability 1, rate_limit 1.

Each module: {mod,handlers,dto,repo}.rs hard-rule shape; mod.rs
route table carries Node controller::handler per route; repo.rs
lists Node source files as SQL port spec. Existing Rust modules
were not rewritten — remainders live in *_extra siblings
(inbox/orders/courier/hr) for coordinator merge decision.

Also merged into tenant-api bin: all 58 sweep routers +
settings + media (previously unmerged known gap).

## Pure logic landed (domain, golden tests)
- domain::tracking — history sort/dedupe, terminal states
- domain::returns — exact-poisha refund ceiling + validation
- domain::marketing — attribution window inclusive edges,
  ROAS bps HALF_UP once, spend<=0 -> None (absent, not 0)
Messages provisional; pin vs Node at golden pass.

## Assembly defect found + fixed
Param-name conflict panic at bin startup: sweep {p1} vs existing
{id} at same position (e.g. /api/orders/{p1}). Sweep param names
now reuse the existing name per prefix position; consistent
within sweep. Smoke after fix: health 200, sweep route reaches
tenant guard (403 TENANT_CONTEXT_REQUIRED, unknown host), no panic.

## Verification (exit codes)
- cargo fmt --all: 0
- clippy --workspace --all-targets -D warnings: 0
- cargo test --workspace: 0 — 301 passed, 0 failed, 1 ignored
  (before param rename; touched crates re-run after: clippy 0,
  domain 163 passed)
- Bin smoke (dummy DB/Redis): above.

## Gaps / unknowns
- All 541 sweep handlers 501; SQL/service/DTO legs per module
  remain (repo.rs/dto.rs are specs, not implementations).
- Param names in sweep paths are positional/existing-derived,
  not Node's (:id vs :slug etc.) — wire shape identical, handler
  extraction must use the registered names when legs land.
- inbox_extra includes webhook/OAuth routes whose raw-body /
  signature intake belongs to integrations lane wiring.
- tenant_migration api routes registered; domain::migration core
  exists, IO legs remain.
- No live DB/Redis proof; guard meta already covers these routes
  (route_meta_table), enforcement unchanged.
