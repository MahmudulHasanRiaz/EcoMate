# 02 — withTenant `set_config` contract (NestJS = Go = Rust)

One contract, three runtimes. Reference implementations at p36:
NestJS `apps/backend/src/database/database.service.ts` (`withTenant`),
Go `apps/inbox-intake/internal/store/postgres.go` (`beginTenantTx`).
Rust below is **prep spec only** — no sqlx code exists/flips here.

## 1. Normative BEGIN sequence (in order, every tenant tx)

1. Validate tenant id **before checkout**: UUID shape, not nil, not a
   fallback/default UUID; provenance = validated session claim / domain
   resolution / job re-validation — never body/query/header. Invalid,
   suspended or payment-pending tenant throws before any query;
   write txs re-check tenant status inside the tx.
2. Checkout **one** pooled client/conn. One shared pool per process
   per DB; per-tenant pools banned.
3. `BEGIN ISOLATION LEVEL READ COMMITTED` (default; `READ ONLY` in the
   BEGIN for read txs; other isolation only where census proves need).
   Never a later `SET TRANSACTION`.
4. **First statement**, parameter-bound:
   `SELECT set_config('app.tenant_id', $1, true)` — `true` =
   transaction-local; dies at COMMIT/ROLLBACK, nothing to reset.
5. `SET LOCAL` timeouts (statement/lock) per domain budget.
6. Work: every statement also carries explicit `tenant_id = $n`
   predicate (defence in depth; RLS is not the only line).
7. COMMIT/ROLLBACK. No `finally` reset (masks the real error).

## 2. Banned (measured leak class)

Session `set_config(..., false)`, session `SET app.tenant_id`,
`-c app.tenant_id=…` startup params, pool acquire/after-connect hooks
setting the GUC, string-interpolated tenant id (`sql.raw`/fmt.Sprintf),
bare pool/`db` access outside the wrapper, detached tx capture,
external calls (Meta/SMS/payment/HTTP) inside the tx — collect intents,
dispatch after commit (outbox where durability matters; inbox claim
commits before provider call, `04-…`).

## 3. Per-runtime shape

- **NestJS**: `database.withTenant(tenantId, fn, options)`; branded
  `TenantTx`, nested same-tenant reuses tx, cross-tenant/kind or
  read-write-inside-read-only hard-throws. (Existing.)
- **Go**: `beginTenantTx(ctx, tenantID)` → pgx Tx; caller commits/
  rollbacks; `retryTx` whole-tx only. (Existing; webhook/sender paths
  already follow it — dark, 0 live claim.)
- **Rust (spec)**: `with_tenant(&pool, tenant_id, |tx| …)` over sqlx
  `Transaction`; same validation, same first statement, `query!`/
  `query_as!` only against shared `.sql` (`01-…` gap), no
  `PoolConnection` escaping the closure, compile-time checked queries
  pinned to the migration catalog. Money columns decode as exact
  decimal string/`rust_decimal`, never `f64`.

## 4. Retry / errors

Whole-transaction retry on fresh checkout (GUC re-set) only:
`40001`/`40P01` bounded + jitter; `57014` not blindly retried;
constraint violations never retried as-is; unknown COMMIT outcome →
reconcile by idempotency key, money paths never auto-retry without
the unique constraint. After an error outside a savepoint the tx is
aborted (`25P02`): rollback or rollback-to-savepoint only.

## 5. Roles / boot checks

Runtime = non-owner, NOSUPERUSER, NOBYPASSRLS (`ecomate_app` tenant
DB today; per-service roles at split). Boot must verify
`current_user`/`rolsuper`/`rolbypassrls` from `pg_roles` and refuse
to serve on an owner/superuser DSN (Go does this; NestJS facade
asserts role; Rust spec copies it). Owner/migrator credentials never
exist in runtime env. Platform/lookup contexts are separate explicit
modes (`app.context_mode`/`app.platform_purpose`, audited) — never a
tenant tx with a fake tenant.

## 6. PgBouncer (DEC-11, later)

Transaction mode only, post-migration gate. Tx-local `set_config`
is safe there; session SET/advisory locks/LISTEN/temp tables/SQL-level
PREPARE break — already banned above, keep it that way in Go/Rust.
Migrations, backup fence, exporter bypass PgBouncer (direct).

## 7. Proof each runtime must pass before flip

Cross-tenant negative (id of tenant B under A = not_found, no leak);
concurrent tenant mix on one pool (session-set leak shape); no-tenant
= 0 rows; pool-reuse after commit carries no GUC; nested/stale tx
throws; suspend-between-mint-and-BEGIN aborts writes; golden diff
zero (money/dates/nulls/ordering byte-pinned where applicable).
