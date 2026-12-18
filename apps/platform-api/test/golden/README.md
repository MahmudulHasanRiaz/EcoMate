# Golden harness — platform-api (P1 leads.reads pilot)

Real-DB golden equivalence + grant/audit negatives
(PLATFORM-INFRA-DESIGN §8). Hand-built Prisma-shape expectations vs the
Drizzle path (`src/database` facade + `src/leads/leads.drizzle`),
canonical-JSON compared with **zero diff required**, plus role-denial,
purpose/identity, secret-absence, export-cap, audit-rollback and
read-only-tx negatives. No mocks; a green run means a real PostgreSQL
enforced it.

## Files

- `embedded-pg.ts` — per-app copy of the backend harness, adapted to
  the platform role split: `platform_owner` (DDL owner), `platform_app`
  (runtime), `platform_public` (pre-auth capture), all
  `LOGIN NOSUPERUSER NOBYPASSRLS` in a scratch database.
- `canonical.ts` — verbatim copy of the backend canonical-JSON
  zero-diff assertion.
- `platform-p1-schema.sql` — pilot-only DDL for `Lead`, `PlatformUser`,
  `Tenant`, `AuditLog` exactly as `prisma/schema.prisma` (types, enums
  incl. lowercase `LeadContactType`, defaults, indexes; `Tenant`
  plan-version FK omitted as a dangling-reference trap), with §7
  end-state grants: `platform_app` DML on Lead/PlatformUser, SELECT on
  Tenant, INSERT+SELECT (append-only) on AuditLog; `platform_public`
  INSERT on Lead/AuditLog and no SELECT anywhere.
- `leads-reads.golden.spec.ts` — equivalence (list order incl.
  `createdAt` tie + `id DESC` tiebreaker, pagination, status/search
  incl. Bangla + literal ILIKE `%`/`_`, overdue terminal vs explicit
  status, converted/assigned joins, NULL-heavy rows), assignees
  secret-absence, export cap 10,000 + `truncated`, and the negatives.
  The spec header records the exact facade/`leads.drizzle` contract it
  assumes.
- `platform-p2-reads.golden.spec.ts` + `platform-p2-schema.sql` — P2
  representative reads for all 10 P2 closures (tenants/plans/billing/
  blog/landing-content/case-studies/client-reviews/domains/features/
  pricing .reads): list/detail/public/system surfaces zero-diff vs
  hand-built Prisma shapes on embedded PG, Decimal exactness, ILIKE
  literal search, purpose/role negatives for every P2 purpose, and
  the pinned `verificationToken: null` secret divergence (seeded
  secret must never surface). Schema is the verbatim
  `prisma migrate diff` subset for the touched tables (regenerate
  when an included model changes). Representative, not all 121 sites.
- `jest-golden.json` — standalone Jest config mirroring backend
  (platform-api's default Jest config has `rootDir: src`).

## Run

From `apps/platform-api` (deps: `drizzle-orm@0.45.4`, `pg`, `jest`,
`ts-jest`, `@nestjs/common`):

```sh
NODE_OPTIONS=--experimental-vm-modules npx jest --config test/golden/jest-golden.json --runInBand
```

Database selection, in priority order:

1. `GOLDEN_DATABASE_URL` — bootstrap/admin connection to a
   **disposable** database (CI postgres service). Must be able to
   `CREATE ROLE` / `CREATE DATABASE`. A scratch DB is created and
   dropped; roles remain. **Never point at staging/production.**
2. `DATABASE_URL` + `GOLDEN_ALLOW_DATABASE_URL=1` — same, explicit
   opt-in so a stray production URL is never picked up.
3. Embedded binaries — `GOLDEN_PG_BIN_DIR`, else
   `~/workspace/ecomate-review/pg/dist/bin`, else `initdb` on `PATH`.
   Random port, tmp datadir, removed after the run; re-executed as
   `nobody` via `setpriv` when running as root.

## Notes

- Grant posture proven here is the design §7 **end state**; live
  runtime is still superuser during coexistence (§7B), so a green run
  proves grant shape, not live posture.
- The facade has one pool (`platform_app` in this harness);
  `platform_public` grants are proven with a direct client. A
  per-identity pool is the role-split packet's work.
- `platform_public` INSERT must not use `RETURNING` (that needs
  SELECT on returned columns) — client-generated id, no read-back.
- Ordering adds `id DESC` as tiebreaker; the Prisma path orders by
  `createdAt desc` only, nondeterministic on ties (design §8).
