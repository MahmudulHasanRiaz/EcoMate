# Auth residue + session golden — packet 41 batch F (2026-12-18)

Base packet 40 integrated (`e43654cf`), copy `ecomate-drizzle-p40`
→ `ecomate-drizzle-p41f`. All flags OFF, fail-to-Prisma exact.
**No push, no live DDL/deploy/flag flip, no shared registry/env
edit, staging/production untouched.** SQL-first check: no new query
path; golden raw SQL parameterized `$1` only, no `sql.raw`, no new
pool. EcoMate-Web divergence: SaaS-only flag-off (DEC-19).

## Residue re-verified

Auth residue still **0 top-level `src/` delegates**; 68 Prisma OFF
legs only in `src/database/*` closures; 17 `internalAdapter` behind
the single `auth.adapter` seam; 7 closures default/garbled = all
OFF; scripts **56** unchanged (residue p38f + retire-inventory pins
re-run green). Member index A still prep-only, unapplied.

## Session golden extended 23 → 47 checks (both TZ)

`tests/auth-session-preservation.test.ts` now also mirrors the
prod organization/admin plugins (owners of the session plugin
fields) and proves, DB-forced (`disableCookieCache`) throughout:

- **Plugin fields cross-flip:** `activeOrganizationId` set via the
  real org plugin under Prisma + `impersonatedBy` stored as the
  admin plugin stores it → both surface under Drizzle, survive the
  refresh write below, and read back under Prisma.
- **Sliding refresh write cross-path:** session aged 2d (BA
  condition is `expiresAt - expiresIn + updateAge <= now`, not
  `updatedAt` alone — verified in BA 1.7.30 `session.mjs`); the
  Drizzle read extends expiry to now+7d, Prisma reads the same
  refreshed expiry, plugin fields intact.
- **Impersonation handoff cross-path** (was same-path only):
  mint Prisma → claim Drizzle, mint Drizzle → claim Prisma,
  replay 0, expired claim 0.
- **Login lockout cross-path** (was same-path only): upsert one
  way → find the other with exact `lockoutUntil` (no TZ shift),
  reverse upsert, cross delete, gone for the other path.
- **Expired session rejected by both adapters**, live session
  unaffected; backdated expiry stored exact UTC wall (below).

## Real find: rawQuery Date bind shifted +6h under Asia/Dhaka

The expired-session check first failed under `TZ=Asia/Dhaka` only:
node-pg formats a bound JS `Date` as process-local wall time with
offset (`2026-12-18T01:58:41.123+06:00`), and PostgreSQL ignores
the offset for `timestamp`-without-tz targets — Dhaka wall stored
verbatim, read back as UTC (+6h future), so the "expired" session
read live and was sliding-refreshed. Production `rawQuery` today
is only `SELECT 1` (no params), so no live path was affected, but
the documented "bind an explicit JS Date" contract was false under
non-UTC process TZ.

Fix in `src/database/auth-db.ts`: `prepareAuthRawParams` binds
`Date` params as ISO-UTC strings (UTC wall stored under any TZ;
also correct for timestamptz targets), non-Date params untouched.
Pinned by a new unit test in `auth-drizzle-prep.test.ts` and the
golden stored-expiry exactness check. Flag-OFF behaviour unchanged
(pool never constructed while OFF).

## Proof

- Session golden both TZ (embedded PG 17.4, sequential):
  **47 checks PASS** UTC and **47 PASS** Asia/Dhaka (was 23).
- Auth-drizzle golden regression both TZ: **309 checks PASS** each.
- Unit both TZ: retire-inventory + staging-proof + residue p38f +
  flags + prep = **36 pass, 0 fail** each TZ (prep 12→13).
- `tsc --noEmit` auth-service src exit 0; changed tests strict
  typecheck exit 0.
- Changed files only: `src/database/auth-db.ts`,
  `tests/auth-session-preservation.test.ts`,
  `tests/auth-drizzle-prep.test.ts`, this doc.
- Note: `/tmp` tmpfs filled by parallel batches mid-run (EIO on
  embedded-PG copy); Dhaka golden re-run after it drained.
  `/dev/shm` TMPDIR breaks libpq and workspace is noexec — default
  TMPDIR only, as packet 40 recorded.

## Remaining / Boss calls

Packet 41 approval; staging session sequence run by operator per
runbook (one closure at a time, adapter last); Member A approval +
staging catalog confirm; scripts-56 retire confirm + DEC-26 timing;
DEC-27 soak + backup before production flip; DEC-18/DEC-26 last.
