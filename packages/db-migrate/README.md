# db-migrate — plain-SQL migration runner

Prisma removal STEP 3. Replaces `prisma migrate deploy` on boot with a
pg-only runner over the **same** migration files
(`apps/<app>/prisma/migrations/<name>/migration.sql`, lexical order).
No Prisma, no drizzle-kit, no tsx. `pg` is resolved from the app image's
`/app/node_modules` (both apps already ship it). There is deliberately no
`package.json` here yet: it would register a new npm workspace and churn
`package-lock.json` for zero runtime benefit; add one when a second
consumer needs to import the runner as a library.

## Commands

```sh
node db-migrate/migrate.mjs up      --app backend        # apply pending (boot path)
node db-migrate/migrate.mjs status  --app backend        # applied/pending/drift, no writes
node db-migrate/migrate.mjs verify  --app platform-api   # pre-deploy checks, no writes
node db-migrate/migrate.mjs up      --app backend --dry-run
node db-migrate/migrate.mjs resolve --app backend --applied <name>  # record only, run no SQL
node db-migrate/migrate.mjs resolve --app backend --retry   <name>  # re-run earliest pending
```

Defaults: `--dir prisma/migrations` (relative to the app root / image
`/app`); URL env per app — backend `DATABASE_URL`, platform-api
`PLATFORM_DATABASE_URL`, auth-service `AUTH_DB_URL` (override with
`--url-env`). Auth-service is supported by the runner but its startup is
not wired yet (separate step; its fresh-DB provisioning gap is tracked in
the STEP 3 report).

## How it works

- **Tracking table** `_ecomate_migrations` (one per database):
  `name` (PK, directory name), `app`, `checksum` (sha256 of
  `migration.sql` bytes), `applied_at`, `execution_ms`, `adopted`,
  `runner`. A row exists ⇔ the migration applied. There is no
  failed/partial state for normal migrations.
- **Advisory lock**: `up`/`resolve` hold
  `pg_advisory_lock(hashtext('ecomate-migrate:<app>'))` for the whole run,
  so concurrent starters serialise; the second sees everything applied.
  The lock dies with the connection, so a crash cannot wedge deploys.
- **Transactional apply**: `BEGIN; <migration.sql>; INSERT tracking;
  COMMIT;` — DDL and its record are atomic. A failure rolls back, leaves
  no failed row (no P3009 equivalent), fails startup closed, and the next
  boot retries. This is what eventually deletes
  `resolve-failed-migrations.sh`.
  - One historical file (backend `0002_rls_and_tenant_guards`) wraps
    itself in a standalone `BEGIN; … COMMIT;` pair; the runner strips
    that single outer pair so its own transaction provides atomicity.
    Any other explicit transaction control is refused.
  - `ALTER TYPE … ADD VALUE` is fine inside a transaction (PostgreSQL
    12+); only *using* the new value in the same file is not — the repo
    rule (DDL-only file first, data in a later file) already covers it.
- **No-transaction directive**: a migration whose **first line** is
  exactly `-- ecomate:no-transaction` runs outside a transaction (for
  `CREATE INDEX CONCURRENTLY` and similar); its tracking row is inserted
  only after success. `CONCURRENTLY` in real SQL (comments don't count)
  without the directive is refused before any DDL runs. A crash mid-file
  can leave partial DDL with no row — recover with
  `resolve --applied <name>` (after checking the DDL landed) or fix and
  re-run. Zero historical migrations need the directive (verified across
  all 129 files).
- **Drift**: an applied migration whose file checksum changed is a hard
  failure. Applied-but-missing-from-repo is a hard failure. A pending
  migration older than the newest applied is refused as history
  divergence (`ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER=1` overrides).
- **Wrong-database guard**: existing tracking rows for a different `app`
  abort the run.
- Session settings: `search_path=public`, `lock_timeout` 30s,
  `statement_timeout` 10min (override:
  `ECOMATE_MIGRATE_LOCK_TIMEOUT_MS`, `ECOMATE_MIGRATE_STATEMENT_TIMEOUT_MS`).

## Adoption of Prisma-managed databases

On `up`, if `_prisma_migrations` exists, its applied history is imported
into `_ecomate_migrations` with `adopted=true` (name + file checksum),
in one transaction, before applying anything new. `_prisma_migrations`
itself is **left untouched** (read-only adoption), so Prisma rollback
stays possible during soak. Adoption refuses, before writing anything:

- failed/partial Prisma rows (`finished_at` and `rolled_back_at` both
  null) — resolve them with the Prisma path first (boot once with
  `ECOMATE_MIGRATE_RUNNER=prisma`, which runs the existing self-heal);
- applied Prisma migrations missing from the repo.

Prisma's stored checksum is expected to equal sha256 of the file, but
that is not yet verified against a live database and one historical
checksum was healed by the self-heal script — so a mismatch **warns** and
adopts by name (file checksum becomes the going-forward truth).
`ECOMATE_MIGRATE_STRICT_PRISMA_CHECKSUM=1` makes it a hard failure; turn
it on after the first staging adoption log is checked.

Adoption runs on every `up` (idempotent): if the Prisma fallback applies
a migration during soak, the next runner boot adopts it too.

## Boot wiring and rollback (soak contract)

`apps/backend/startup.sh` and `apps/platform-api/startup.sh` select the
runner via **`ECOMATE_MIGRATE_RUNNER`**:

- unset / `prisma` (**default**): unchanged behaviour —
  `resolve-failed-migrations.sh` (backend) + `prisma migrate deploy`.
- `db-migrate`: `node db-migrate/migrate.mjs up --app <app>`.
- anything else: startup fails closed.

Rollout: set `db-migrate` on **staging** first, check the adoption log
(counts + any checksum warnings), soak, then production. Rollback at any
point = set it back to `prisma` and redeploy. Caveat: migrations applied
by db-migrate do not appear in `_prisma_migrations`; before a Prisma
rollback *after* new migrations landed under db-migrate, record each one
for Prisma with `prisma migrate resolve --applied <name>`. Once soaked,
the follow-up step flips the default, then deletes the Prisma fallback,
`resolve-failed-migrations.sh`, and eventually `_prisma_migrations`.

The platform startup still creates the platform database if absent
(unchanged, both modes); the backend tenant role provisioning and both
seed gates are untouched. Seeds still run through Prisma/tsx in this
step — seed rewrite is the next STEP 3 slice.

## Tests

```sh
node --test packages/db-migrate/migrate.test.mjs
```

Fake-pg unit tests (no database): fresh apply order/atomicity, idempotent
skip, drift, rollback-on-failure, adoption (incl. failed-row refusal and
checksum warn/strict), no-transaction directive, CONCURRENTLY guard,
outer-BEGIN stripping, read-only status/verify/dry-run, wrong-app guard,
out-of-order refusal, resolve modes. Real-DB proof (fresh apply of all
129 + adoption against a Prisma-migrated DB) is a staging gate, not
claimed by these tests.
