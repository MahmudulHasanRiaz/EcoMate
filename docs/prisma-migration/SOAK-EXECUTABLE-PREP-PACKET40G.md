# DEC-27 soak executable prep (Packet40-G, 2026-12-18)

Prep only. **All flags OFF, fail-to-Prisma, no env surface changed,
nothing deployed, no flag ON.** Base `90d9bdae` (Packet39). This turns
`SOAK-RUNBOOK-DEC27.md` + `CUTOVER-GATES-CHECKLIST.md` Track C into
code an operator/coordinator can execute per closure.

## What exists now

- `apps/backend/src/database/shadow/soak-verdict.ts` —
  `evaluateSoakVerdict(snapshot, {thresholds, killSwitchTripped})`
  returns a gate-by-gate `SoakReport`
  (`pass | fail | insufficient-data`). Wired into
  `ShadowCompareService.soakReport(key)` / `soakReportAll()`
  (kill-switch state included, read-only, safe while OFF).
  The older bare `soakVerdict()` in `shadow-metrics.ts` stays for
  back-compat; evidence packets should use `soakReport`.
- `apps/backend/src/database/shadow/soak-checklist.ts` —
  `buildSoakChecklist(key)`, `buildAllSoakChecklists()` (all 280
  backend closures), `renderSoakChecklistMarkdown(checklist,
  {headSha, environment})` = tailored C-P/C-G gates + thresholds +
  §7 evidence-packet template. Classification: 11 dual-read,
  20 readback-only (money/stock), 249 cohort-flip sampled.
- Tests: `shadow/__tests__/soak-packet40g.spec.ts` (19).

## Thresholds (DEC-27, frozen before soak)

`DEC27_SOAK_THRESHOLDS`: minShadowRuns 1000, error-rate excess 0,
p95 excess ratio 0 + abs 0ms, truncated compares 0, zero diff at any
sample size. One proposed addition, labelled as such in code:
maxDroppedRatio 0.05 (concurrency drops cluster at peak and bias
evidence). Amendments are explicit call-site arguments recorded in
the report/checklist — deliberately **no `DRIZZLE_SOAK_*` env
surface**, so thresholds cannot be loosened mid-soak from Portainer
and no shared env surface needed changing. Garbled/negative
thresholds throw (fail closed).

Verdict fixes vs the bare harness: a diff before minShadowRuns is
FAIL (DEC-25), never masked as insufficient-data; truncated compares
and a tripped kill-switch fail independently; missing Prisma
baseline is insufficient-data, not a vacuous 0<=0 pass.

## Public-route tenant-context proof prep (C-P2)

`PUBLIC_ROUTE_CLOSURES` pins the five named modules and their
`@Public()` routes: brands (`GET /brands`, `GET /brands/:id`),
cms-pages (public/footer/slug), store-locations (list/detail),
job-postings (`GET /jobs`, `GET /jobs/:slug`), landing-pages
(published/preview slug). Tests verify the routes + the shared
selection shape in source, and prove the behaviour matrix on
BrandsService with the real `ClosureFlagsService`:

- OFF: Prisma with or without tenant context.
- Cohort ON: context tenant → Drizzle (`withTenant` exact tenant);
  context-less or other-tenant caller → Prisma (safe).
- **Blocker pinned:** global ON (no cohort) + no tenant context →
  `requireTenantId()` throws; it does not stay Prisma. These five
  closures are therefore **cohort-only** until host tenant-context
  presence is staging-proven for every public route or a
  context-less guard lands. Generated checklists carry this blocker
  and the C-P2 proof wording (wrong-tenant 404/empty included).

Staging proof still owed (not claimed here): host-resolved context
on real staging public routes, wrong-tenant negatives, and the same
matrix for the other four services against a real DB golden.

## Wiring state (honest)

Only `departments.reads` has a live `runRead()` call site
(packet39-C); the other 10 dual-read closures have companions OFF
but no call site. Their generated checklists carry a `C-P8-wiring`
precondition + blocker instead of implying automated shadow exists.
A source-scan test pins `WIRED_DUAL_READ_KEYS` to reality, so wiring
another closure without updating the manifest fails the suite.

## Operator sequence when Boss gates a staging soak

1. Generate the closure checklist; freeze thresholds in it.
2. Clear preconditions C-P1..C-P7 (+C-P8 wiring if present).
3. Shadow/cohort-flip ONE closure, ONE staging test tenant
   (exact env names are in the checklist; public-route closures
   cohort-only per blocker above).
4. Collect evidence; `soakReport(key, thresholds)` must return
   `pass`; attach report + pool snapshot + rollback-drill time to
   the evidence packet. Any diff/leak → DEC-25 stop.
5. Widen stepwise; production flip remains separate per-DB
   DEC-30 with Track A backup drill + Track B for money/stock.
