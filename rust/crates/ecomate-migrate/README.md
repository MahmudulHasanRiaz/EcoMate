# ecomate-migrate — plain-SQL migration runner (Rust)

Rust port of the deleted Node `packages/db-migrate/migrate.mjs`,
exact semantics. Applies `migrations/<app>/<name>/migration.sql`
(embedded in the binary, lexical order) and records each applied
migration in `_ecomate_migrations`. Rows written by the Node runner
are fully compatible: same table/columns, same sha256-hex checksum
of file bytes, same advisory-lock key `ecomate-migrate:<app>`.

Migration files moved from `apps/{backend,platform-api}/prisma/migrations/`
into `migrations/{backend,platform-api}/` here (names and bytes
unchanged — checksums pinned by test) so they embed into Rust
images whose build context is `rust/`. **Never edit an applied
migration**; add a new directory + one line in
`embedded_migrations()` (a test fails if either side is forgotten).

## Why no migration-framework crate

sqlx `migrate`, refinery and diesel_migrations each own an
incompatible tracking table and checksum format
(`_sqlx_migrations`: bigint version + bytea checksum;
`refinery_schema_history`: u64 checksum + `V__` naming;
`__diesel_schema_migrations`: version only). Adopting one would
orphan `_ecomate_migrations` history, Prisma adoption, the
no-transaction directive and `resolve`. This crate is a thin runner
on the workspace's existing mature crates only (sqlx 0.9.1, sha2,
tokio — MIT OR Apache-2.0, already locked): zero new dependencies.

## Commands

```sh
db-migrate up      --app backend        # apply pending (embedded)
db-migrate status  --app backend        # applied/pending/drift, no writes
db-migrate verify  --app platform-api   # pre-deploy checks, no writes
db-migrate up      --app backend --dry-run
db-migrate resolve --app backend --applied <name>  # record only, run no SQL
db-migrate resolve --app backend --retry   <name>  # re-run earliest pending
db-migrate all                          # compose one-shot (see below)
db-migrate up --app auth-service --dir <dir>       # filesystem discovery
```

URL env per app: backend `DATABASE_URL` (owner, never the app
role), platform-api `PLATFORM_DATABASE_URL`, auth-service
`AUTH_DB_URL` (override `--url-env`). Auth-service has no embedded
migrations (no migration history exists for it); `--dir` only.

## How it works

- **Tracking table** `_ecomate_migrations`: `name` (PK), `app`,
  `checksum` (sha256 of `migration.sql` bytes), `applied_at`,
  `execution_ms`, `adopted`, `runner` (`db-migrate/2-rust[@sha]`).
  A row exists ⇔ the migration applied. No failed/partial state
  for normal migrations.
- **Advisory lock**: write runs hold
  `pg_advisory_lock(hashtext('ecomate-migrate:<app>'))` for the
  whole run; concurrent starters serialise, the second sees
  everything applied. The lock dies with the connection.
- **Transactional apply**: `BEGIN; <migration.sql>; INSERT
  tracking; COMMIT;` — atomic. Failure rolls back, leaves no row,
  fails startup closed, next boot retries. A single outer
  `BEGIN; … COMMIT;` pair in a file is stripped into the runner
  transaction; any other explicit transaction control is refused.
- **No-transaction directive**: first line exactly
  `-- ecomate:no-transaction` runs outside a transaction (for
  `CREATE INDEX CONCURRENTLY`); tracking row after success only.
  `CONCURRENTLY` without the directive is refused before any DDL.
  Crash mid-file can leave partial DDL with no row — recover with
  `resolve --applied` or fix and re-run.
- **Drift**: applied file checksum changed = hard failure.
  Applied-but-missing-from-repo (deleted Node-era history, in
  `_prisma_migrations` or `_ecomate_migrations`) = WARNING,
  ignored — any old DB boots without hand-edits. Pending older than
  newest applied refused (`ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER=1`
  overrides). Tracking rows for a different `app` abort.
- Session: `search_path=public`, `lock_timeout` 30s,
  `statement_timeout` 10min (`ECOMATE_MIGRATE_LOCK_TIMEOUT_MS`,
  `ECOMATE_MIGRATE_STATEMENT_TIMEOUT_MS`).

## Adoption of Prisma-managed databases

On `up`, `_prisma_migrations` history (if present) is imported
with `adopted=true` in one transaction before applying anything
new; the Prisma table is left untouched. Adoption refuses
failed/partial rows for repo migrations; historical rows missing
from the repo warn and are ignored. Prisma
checksum mismatch warns and adopts by name (file checksum becomes
truth); `ECOMATE_MIGRATE_STRICT_PRISMA_CHECKSUM=1` hard-fails.
Adoption runs on every `up` (idempotent).

## Auto-run wiring (fail-closed, staging first)

Three layers, same gate logic (`boot_gate`):

1. Compose one-shot service `db-migrate` (`db-migrate all`):
   platform-api then backend; tenant-api/worker/saas-api
   `depends_on: service_completed_successfully` (compose).
2. In-process boot gate in tenant-api + worker (backend) and
   saas-api (platform-api) before any listener opens — Swarm
   ignores `depends_on`, so this is the production fail-closed
   guarantee. Advisory lock serialises replicas; up-to-date is a
   cheap no-op check on every boot.
3. Production Boss-review gate: `DEPLOYMENT_ENV=staging` (or
   development/test) auto-applies. Production (or unset/unknown —
   fail closed) applies pending migrations **only** when
   `ECOMATE_MIGRATE_PROD_APPROVED=1`, set by Boss after reviewing
   the pending list for that deploy; otherwise boot fails closed
   naming the pending migrations (no pending = boots normally).
   `ECOMATE_MIGRATE_AUTO=off` is the emergency skip (rollback to
   an older binary whose embedded set is a subset).

Auto paths also create the target database if absent (fresh-stack
`ecomate_platform` gap) and retry connect for up to
`ECOMATE_MIGRATE_CONNECT_TIMEOUT_MS` (default 120s) while Postgres
starts. Single-app CLI commands connect once, Node parity.

Deploy order: build `db-migrate` with the backend toggle (or its
own toggle), include `db-migrate` first in Deploy SaaS services
when migrations changed, verify its logs on staging, then promote
the same digest to production with the approval flag set only for
that deploy. A completed one-shot shows 0/1 in Portainer by
design (`restart_policy: none`).

## Tests

```sh
cargo test -p ecomate-migrate            # parity + vectors + gate
cargo test -p ecomate-migrate -- --ignored   # real Postgres proof
```

Fake-client parity tests port every Node test; checksum vectors
were generated by Node. Real-Postgres tests (rollback, drift,
advisory-lock contention, adoption, CONCURRENTLY, tracking
columns, ensure-database) run in rust-ci against a postgres:16
service; locally they need `ECOMATE_MIGRATE_TEST_DATABASE_URL`
pointing at a throwaway Postgres that can `CREATE DATABASE`.
