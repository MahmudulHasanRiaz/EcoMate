# Golden harness — Department (T1 round 2, workstream F)

Real-DB golden equivalence + tenant-isolation proof (PLAN-v3 §5/§3, DEC-22).
Old-shape SQL simulating Prisma `findMany`/`count`/`findFirst` semantics
(`DepartmentsService`) vs the new `DatabaseService.withTenant` +
parameterized-SQL path, canonical-JSON compared with **zero diff required**,
plus RLS isolation negatives. No mocks; a green run means a real
PostgreSQL enforced it.

## Files

- `embedded-pg.ts` — disposable DB boot: embedded PostgreSQL on a random
  port/tmp datadir, or an external disposable database via env (below).
  Creates `ecomate_owner` (DDL owner) + `ecomate_app` (runtime), both
  `LOGIN NOSUPERUSER NOBYPASSRLS`, and a scratch database owned by the owner.
- `schema.sql` — `"Department"` exactly as production DDL (baseline
  migration columns/types/indexes, RLS migration policy + guard trigger),
  `ENABLE` + `FORCE ROW LEVEL SECURITY`, uniques `(tenant_id,name)` and
  `(tenant_id,slug)`, `tenant_id` default from the `app.tenant_id` GUC.
- `department-queries.ts` — old-shape and new-path query implementations.
- `canonical.ts` — canonical JSON + zero-diff assertion with line diff.
- `department.golden.spec.ts` — equivalence cases (pagination, filters,
  ordering incl. timestamp tie, count, findFirst, ILIKE escaping, Bangla
  text, NULL description, Drizzle `tx.execute(sql``)`) and isolation cases
  (cross-tenant read/update/delete, no-GUC = 0 rows, FORCE proof on the
  owner, guard overwrite/reject semantics, role/RLS catalog posture,
  tx-local GUC death at COMMIT, session-level leak demo of the banned
  pattern, pool-reuse and concurrent tenant mix).
- `jest-golden.json` — standalone Jest config (the backend default Jest
  config has `rootDir: src` and does not pick these up).

## Run

From `apps/backend` (deps installed: `drizzle-orm@0.45.4`, `pg`, `jest`,
`ts-jest`, `@nestjs/common`):

```sh
NODE_OPTIONS=--experimental-vm-modules npx jest --config test/golden/jest-golden.json --runInBand
```

(`--experimental-vm-modules` matches the backend `test` script; required
for Jest to load the ESM-only `@nestjs/common` v12.)

Database selection, in priority order:

1. `GOLDEN_DATABASE_URL` — bootstrap/admin connection to a **disposable**
   database (CI postgres service). Must be able to `CREATE ROLE` /
   `CREATE DATABASE`. A scratch DB is created and dropped; roles remain.
2. `DATABASE_URL` + `GOLDEN_ALLOW_DATABASE_URL=1` — same, with an explicit
   opt-in so a stray production `DATABASE_URL` is never picked up.
   **Never point either at staging/production.**
3. Embedded binaries — `GOLDEN_PG_BIN_DIR`, else
   `~/workspace/ecomate-review/pg/dist/bin`, else `initdb` on `PATH`.
   Random port, tmp datadir, removed after the run. When running as root
   (this VM), `initdb`/`postgres` are re-executed as `nobody` via
   `setpriv`, since PostgreSQL refuses to run as root.

## Notes / known deviations

- Ordering adds `id` as unique tiebreaker on both sides. Production
  `DepartmentsService.findAll` orders by `createdAt desc` only, which is
  nondeterministic on timestamp ties — fix in the converted module.
- Raw `pg` returns `count(*)` as string; Prisma returns number. Both
  paths convert with `Number(...)`; the converted module must too.
- Drizzle `tx.execute(sql``)` returns `timestamp(3)` as string
  (`"2026-01-05 10:00:00"`) where raw `pg` returns `Date` — caught by
  this harness on its first real run (37/38, the execute case diffed).
  `department-queries.ts` maps it back to `Date` (UTC); the converted
  module needs the same mapping wherever it uses `execute`.
- Cross-tenant insert with an explicit foreign `tenant_id` is **silently
  overwritten** to the GUC tenant by the production `enforce_tenant_id()`
  guard trigger, not blocked. Insert with no GUC raises
  `tenant context missing`.
- The session-level `set_config(..., false)` test intentionally
  demonstrates the banned-pattern leak across pool reuse (PLAN-v3 §3.1);
  it asserts the leak exists so the ban stays evidence-based.
