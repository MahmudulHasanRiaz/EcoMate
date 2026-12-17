# Auth residue + Member index A prep — packet 38 batch F (2026-12-18)

Base head `f3c8b78c` (packet 37), copied `ecomate-drizzle-p37` →
`ecomate-drizzle-p38f`. All flags OFF, fail-to-Prisma exact, both TZ.
Prep only: **no push, no shared registry/env edit, no live DDL, no
flag flip, staging/production untouched.** SQL-first check: no new
query path; prep SQL is standard `.sql` (shareable), parameterized
catalog/lookup reads in scratch goldens only.

## Remaining auth sites: classified, dual-path complete in src

Top-level `src/` direct Prisma delegates = **0** (packets 33 D–36 D).
Residue is now pinned by `tests/auth-residue-p38f.test.ts` so it can
only shrink deliberately:

| Class | Count | Disposition |
|---|---|---|
| Prisma OFF legs in `src/database/*` closures | 68 (service-tables 11, direct-reads 10, internal-ops 35, org-ops 12) | The fail-to-Prisma path itself; removed at DEC-26 after flip proof, never before |
| `internalAdapter.*` app sites | 17 | Behind single `auth.adapter` seam; no separate closure |
| Adapter seam `prismaAdapter(` | 1 | Flips with `auth.adapter` |
| `/health` Prisma `$queryRaw` OFF leg | 1 | ON already probes Drizzle pool (36 D) |
| `new PrismaClient(` (`src/prisma.ts`) | 1 | DEC-26 removal |
| Boot `prisma migrate deploy` (`startup.sh`) | 1 | DDL owner = Prisma until DEC-18 swap |
| `scripts/` delegates | 56 (01:24 02:12 03:9 +tx +raw-unsafe, 04:5, 05:4, 05b:2) | Retire at DEC-26, do not convert (33 D census); Boss confirm no 05/05b phone re-run owed |
| Closures | 7 | adapter, social/impersonation/lockout, direct-reads, internal-writes, org-limits; default + garbled env = all OFF pinned |

No new closure/env companion proposed by this batch (shared files
untouched per batch rule). Env companions for `auth.direct-reads` /
`auth.internal-writes` / `auth.org-limits` remain coordinator-owed
if not already landed at integration; list-form
`AUTH_DRIZZLE_CLOSURES` works without them.

## Member index recommendation A prep (no live DDL)

Artifacts in `docs/prep/member-index-a/` (`migration.sql`,
`rollback.sql`, `README.md` apply sequence) — deliberately **not**
under `prisma/migrations/`, since boot `migrate deploy` would make
that live DDL on next deploy. Plain tx-safe `CREATE INDEX`
(Prisma-generated form; CONCURRENTLY variant documented, not
default), non-unique, semantics unchanged. Apply companions listed
in the README (schema.ts index + DRIFT comment removal, shared
allowlist entry removal, pin flips) are coordinator/Boss-gated and
were **not** done here. Staging catalog pre-check SQL in README
still owed before A (golden proves migration-history shape, not
the staging catalog).

## Proof (this batch, embedded PG 17.4, exact live migration DDL)

- Unit, **both TZ**: residue pin + member-A unapplied guards +
  flags/prep/p36d/staging-proof suites = **32 pass, 1 gated skip**
  (UTC and Asia/Dhaka identical).
- Golden `auth-member-index-a-prep-golden`: **12 checks PASS both
  TZ** — prep `migration.sql`/`rollback.sql` verbatim in scratch,
  composite cols/non-unique/valid, rows identical, plan uses
  composite, TIMESTAMP(3) wall `2026-12-17 06:30:00.123` reads
  `2026-12-17T06:30:00.123Z` both TZ, rollback = exact baseline.
- Golden `auth-member-index-adjudication` (37 F, re-run): **19
  checks PASS both TZ**, 4,002 rows, composite 49,152 bytes,
  plan `member_userId_idx` → composite.
- Golden `auth-drizzle-golden` (all dual-path closures): **309
  checks PASS both TZ**. Session-preservation: **14 checks PASS
  both TZ**. Flags OFF = exact Prisma throughout; ON legs proven
  only in scratch, no flip authorized.

## Remaining / Boss calls

Packet 38 approval; Member A approval + staging catalog confirm +
coordinator companions (allowlist/pins/schema.ts) at apply;
scripts-56 retire confirm (05/05b re-run?); staging session proof
(37 F harness) one closure at a time; DEC-27 soak + backup gates
before any production flip; DEC-18 DDL-owner swap + DEC-26 Prisma
client/scripts deletion last. EcoMate-Web divergence: SaaS-only
flag-off (DEC-19).
