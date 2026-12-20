# Auth scripts 56 — retire inventory (packet 40 batch F)

Status: **PREP ONLY. Nothing deleted, converted, or run. Flags OFF.**
Base `90d9bdae` (packet 39). Census source:
`DRIZZLE-SERVICE-TABLES-AND-SCRIPTS-CENSUS.md` (33 D, recount 36 D/38 F/40 F
unchanged: **56 delegate sites**). This file is the executable retire
checklist for DEC-26; `docs/prep/scripts-retire/MANIFEST.sha256` pins the
exact bytes to archive, and `tests/auth-scripts-retire-inventory.test.ts`
fails if any script, hash, or reference below drifts.

## Correction to the 33 D census (40 F finding)

33 D said scripts are "not in the runner image". True for the
**auth-service** runner (builder stage copies the whole app; runner copies
only `dist` + `prisma` + config). But **`apps/migration-runner/`** is a
separate one-off image that copies `apps/auth-service/scripts/` verbatim
(builder + runner) and its `entrypoint.sh` runs **01 → 02 → 03** in order
(dry-run default, `--apply` writes). CI builds it
(`.github/workflows/ci.yml` job `build-migration-runner`, gated on
guards+unit incl. `tests/migration-scripts.test.ts`). It is not in
`docker-compose.yml`/Portainer (no service; one-off job image). Retiring
scripts without retiring migration-runner + its CI job would break the
image build — all three retire in the same DEC-26 change.

## Inventory (15 files in manifest, 3,565 script lines)

| File | Lines | Delegates | Clients touched | Class |
|---|---:|---:|---|---|
| `scripts/01-migrate-tenant-users.ts` | 696 | 24 | platform+tenant read, auth r/w | archive-delete |
| `scripts/02-migrate-operators.ts` | 348 | 12 | platform read, auth r/w | archive-delete |
| `scripts/03-link-back.ts` | 215 | 9 +1 `$transaction` +1 `$executeRawUnsafe` | platform+auth read, tenant tx write | archive-delete |
| `scripts/04-migrate-presets.ts` | 127 | 5 | platform+tenant read, auth r/w | archive-delete |
| `scripts/05-backfill-phone-numbers.ts` | 208 | 4 | tenant read, auth r/w | **Boss confirm re-run?** |
| `scripts/05b-phone-conflict-report.ts` | 117 | 2 (read-only, `--apply` throws) | tenant+auth read | **Boss confirm re-run?** |
| `scripts/05c-merge-phone-conflict-reports.ts` | 96 | 0 (pure JSON, `--apply` throws) | none | with 05/05b |
| `scripts/seed-rehearsal-fixtures.ts` | 368 | 0 delegate (raw `pg`) | rehearsal DB only | archive-delete |
| `scripts/verify-rehearsal.ts` | 384 | 0 delegate (raw `pg`+HTTP) | rehearsal only | archive-delete |
| `scripts/lib/clients.ts` | 58 | 0 (3 Prisma constructors: tenant `@prisma/client`, platform generated, auth generated) | all three | archive-delete |
| `scripts/lib/pg-delegate-client.ts` | - | 0 (pg delegate engine, Prisma removal) | all three | archive-delete |
| `scripts/lib/pg-delegate-metadata.ts` | - | 0 (generated metadata) | all three | archive-delete |
| `scripts/lib/migration-common.ts` | 430 | 0 pure | none | archive-delete |
| `scripts/lib/phone-conflict.ts` | 272 | 0 pure | none | archive-delete |
| `scripts/lib/phone-merge.ts` | 246 | 0 pure | none | archive-delete |
| `scripts/tsconfig.json` | — | separate, not in build | — | delete |
| `tests/migration-scripts.test.ts` | 320 | imports only `scripts/lib/*` pure helpers | none | archive-delete with scripts |

All numbered scripts: dry-run default, `--apply` explicit (05b/05c refuse
`--apply`). Only 36/56 sites touch the auth DB; the rest read tenant/
platform DBs owned by backend/platform packets — converting here strands
them on three half-migrated clients. **Do not convert.**

## Reference map (verified 40 F, pinned by test)

- `src/`: **no import** of `scripts/` (top-level delegates stay 0).
- `apps/auth-service/package.json`: no script entry points at `scripts/`.
- `apps/auth-service/Dockerfile`: runner stage copies no `scripts/`.
- `apps/migration-runner/{Dockerfile,entrypoint.sh,README.md,package.json}`:
  copies + runs 01–03; 04 deliberately excluded. **Retire together.**
- `.github/workflows/ci.yml`: `build-migration-runner` job. **Retire together.**
- `docker-compose.yml`, `portainer/portainer-stack.json`: no
  migration-runner service. Nothing to remove there.
- Known bit-rot (33 D): `tsc -p scripts/tsconfig.json` already fails
  (tenant client drift). Any re-run needs repair + rehearsal first —
  that cost is exactly why retire, not convert, is the recommendation.

## Retire sequence (DEC-26 change, coordinator; not this batch)

Preconditions, all required:
1. Boss confirms no 05/05b/05c phone backfill re-run is owed (only
   plausibly re-runnable set). If owed: repair + rehearsal + run before
   DEC-26, or convert only 05+05b auth legs then — Boss call.
2. Auth flip proof complete (staging session-preservation runbook +
   DEC-27 soak) and Prisma client deletion approved (DEC-18/DEC-26).
3. Archive first: tag/branch (or `docs/archive/` if Boss prefers)
   containing the 15 manifest files; verify
   `sha256sum -c docs/prep/scripts-retire/MANIFEST.sha256` from
   `apps/auth-service/` passes on the archive copy.

Then, one change:
4. Delete `apps/auth-service/scripts/`, `tests/migration-scripts.test.ts`,
   `apps/migration-runner/`, and the CI `build-migration-runner` job
   (+ its `migration-runner` dispatch input/toggles) together with the
   auth Prisma client. Update census/residue pins (56 → 0) in the same
   change; never leave a pin pointing at deleted files.
5. Verify: auth unit suite, `tsc --noEmit` src, drift gate, CI guards+
   unit green; grep `migration-runner|auth-service/scripts` returns only
   archive/history references.
6. Rollback = restore from the archive tag; no DB state is touched by
   retirement itself (scripts write only when run with `--apply`).

Until then: untouched, no new Prisma sites (residue pin enforces 56).
EcoMate-Web divergence: SaaS-only (DEC-19).
