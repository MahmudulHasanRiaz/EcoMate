# Wave 9 lane A — Disposable Postgres integration proof

Date: 2026-12-22 ~08:23 Dhaka. PG 16.16 disposable cluster
(127.0.0.1:55439, data in /tmp/wave9-pg, docker daemon absent,
initdb as postgres user). Three DBs ecomate / ecomate_platform /
ecomate_auth, minimal schemas in schema/ (only columns Rust touches),
seed = 2 tenants. Rust proof binary in proof/ path-deps the real
landing crates; run.sh recreates cluster+schema and runs it.
Full output: run1.log. No prod/staging contact.

## Headline: tenant_id String-bind bug — order-create (and likely
## every tenant-DB query) fails against real Postgres

Node schema truth (main 69d487c): tenant_id is UUID NOT NULL
DEFAULT GUC cast (apps/backend/src/database/schema/*.ts,
scripts/saas/generate_rls.py). Rust repos bind tenant id as &str
(e.g. orders create_repo.rs initial_status bind(tid: &str)).
sqlx sends TEXT oid; PG rejects:

- SELECT ... WHERE tenant_id = $1 bind(&str)
  -> 42883 operator does not exist: uuid = text
- INSERT INTO ... (tenant_id,...) VALUES ($1,...) bind(&str)
  -> 42804 column "tenant_id" is of type uuid but expression is of type text
- Same queries bind(Uuid) -> Ok.

Order-create handler (guest COD, 2x prod-a, coupon SAVE10) ->
500 Internal server error. PG log pins first failing leg:
initial_status SELECT FROM "OrderStatus" WHERE tenant_id = $1
(uuid = text). No later leg reached; money/side-effect assertions
in proof/ are ready to run once binds are fixed
(expected subtotal 900.50, auto 90.05, coupon capped 60,
shipping 60, total 810.45; reserved 2, coupon used 1, ledger 1).

Scope: 1,829 tenant_id mentions in crates/, `tenant_id = $` in
25 ecomate-api files. Platform registry binds Vec<Uuid> and works;
platform `"tenantId" = $` string-bind sites: 0 found by grep.
Fix options for coordinator: (1) type tid as Uuid through repo
signatures (compile-time, preferred), or (2) mechanical
$1::uuid casts at every tenant_id bind/insert site.

Also spotted while reading (not PG-proven): create_stock.rs
ManagedStockLedger reservedBefore/reservedAfter binds look swapped
($7=reserved+qty into reservedBefore, $8=reserved into reservedAfter).

## RLS / GUC isolation — 8/8 PASS (real ecomate-db code)

Schema mirrors Node: FORCE RLS, policy tenant_isolation
USING/WITH CHECK tenant_id = GUC::uuid, enforce_tenant_id trigger,
app role ecomate_app NOSUPERUSER NOBYPASSRLS.

- with_tenant A no-predicate SELECT Product -> [prod-a] only;
  B -> [prod-b] only. Cross-read = 0.
- No GUC (same pooled connection after with_tenant, pool max=1)
  -> count 0: fail-closed AND tx-local GUC does not leak.
- with_system (rls-coverage) -> 0. with_platform (audit sink
  Intent+Completion called) -> 0.
- Cross-write under A: UPDATE/DELETE prod-b -> (0,0).
- Insert naming tenant_id=B under context A -> guard trigger
  rewrites to A (Node behaviour), row landed in A.
- Banned nil tenant id -> BannedTenantId before checkout.
- GUCs in tx: app.tenant_id=A, statement_timeout=30s, lock_timeout=5s.

## Registry query shape — PASS (real platform router)

GET /api/internal/tenants/registry wrong token -> 401.
With token -> 200; tenants [shop-a, shop-b] (DELETED excluded);
shop-a plan Growth features [orders,inbox] limits {products:100},
hosts/mainHost shop-a.ecomate.bd, quotaState period
2026-12-01..2027-01-01 posGraceOrders 10 postpaid true (grant row),
effectivePricing baseFee 2499 BDT, blockedAreas [], trustedPostpaid null.
Note quotaState.included=0 from seed pricing
{"metering":{"includedOrders":500}} — key name in seed may not
match Node pricing-doc shape; computation ran, value unpinned.

## Auth session query — PASS (real ecomate-auth repo)

user_by_email case-insensitive -> user-1; credential_hash round-trip;
insert_session + session_by_token; refresh_session;
delete_session_by_token -> 1, then session_by_token -> None.

## Caveats

- Minimal hand-built schemas, not Node migrations: column presence
  proven only for legs actually executed. Order-create legs past
  initial_status unproven until bind fix + rerun.
- Seed inserted as superuser with session_replication_role=replica
  (trigger bypass for seeding only); all Rust proof traffic ran as
  ecomate_app NOBYPASSRLS.
- Compile of proof took 18m03s (shared CPU); target/ kept in proof/
  so rerun after fix is incremental.
