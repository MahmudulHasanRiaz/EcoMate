# Gate A adoption prep — measured inventory + per-DB sequence (Packet 37H)

**Prep only.** No `drizzle.config`, no journal, no `drizzle-kit`
dependency, no schema files, no CI wiring, no live DDL were added.
Gate A `generate-diff` remains **NOT-READY exit 3** for all three apps.
Adoption is its own per-DB Boss-approved packet (design §7); this file
sizes that packet from measurement so it is not scoped by assumption.

Reproduce: `node scripts/drizzle-drift-gate-ab.mjs adoption-report`
(`--json` for the full missing-table lists; exit 3 while NOT-READY).

## Measured 2026-12-18 at head `3dace940` (flags OFF)

| App | Prisma models/enums | Drizzle tables/enums | Name coverage | Migrations | Missing prereqs |
|---|---|---|---|---|---|
| backend | 242 / 88 | 13 / 7 | **13/242** (229 missing, 0 extra) | 66 | config, journal, kit |
| platform-api | 65 / 41 | 0 / 0 | **0/65** (65 missing) | 54 | config, journal, **schema entrypoint**, kit |
| auth-service | 12 / 0 | 12 / 0 | **12/12** (0 missing, 0 extra) | 5 | config, journal, kit |

Name coverage only — a named table is not column/type/default/FK
equivalence. Auth 12/12 does not mean auth schema is adoption-ready;
it means the table list is complete enough to start the adoption diff.

**Packet 38H update (head `f3c8b78c` + pilot):** backend pilot schema
(`gate-a-pilot.ts`, 12 tables) raises backend to **25/242 tables**;
`adoption-report` now also reports column coverage — backend
**245/3093 columns** (0 missing-in-covered, 0 extra, 0 mismatches),
platform 0/771, auth **101/101**. Column coverage checks name,
builder category, nullability and array-ness only; defaults/FKs/
indexes/FORCE/triggers remain Gate B adoption-diff territory, and
Gate A stays NOT-READY exit 3 everywhere. The 37H table above is the
pre-pilot baseline.

SQL-owned surface in migration **history** (statement counts incl.
DROP/re-CREATE and `EXECUTE 'GRANT …'` strings; not live catalog —
Gate B adoption diff establishes catalog truth). drizzle-kit does not
generate these; adoption needs custom-SQL migrations owning them:

| App | FORCE | Policy | Trigger (names) | Function (names) | CHECK | Partial idx | INCLUDE idx | Ext | Grant | View |
|---|---|---|---|---|---|---|---|---|---|---|
| backend | 237 | 237 | 239 (3) | 2 (2) | 6 | 3 | 4 | 1 | 38 | 1 |
| platform-api | 0 | 0 | 0 | 0 | 3 | 8 | 0 | 0 | 0 | 0 |
| auth-service | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Backend trigger names: `tenant_id_guard` ×237 +
`order_status_transition_writer_insert/update`. The DEC-5/6/7
`updatedAt` triggers (153/44/6, `updated-at-trigger/`) are **not** in
history yet and join this SQL-owned set whenever they land.

## Why config+kit alone would be a fake gate

Adding `drizzle.config.*` + journal + `drizzle-kit@0.31.11` today
would make `generate-diff` run against 13/242 backend tables and 0/65
platform tables. A clean generate over a partial schema proves
nothing about the other 229/65 tables and must never be described as
Gate A passing. Packet 37H therefore made the schema entrypoint a
named prerequisite (platform now lists 4 missing, not 3) and added
this inventory; the adoption packet must additionally gate on
coverage = full model list (or an explicit, expiring allowlist per
design §5) before `generate-diff` exit 0 is trusted.

## Per-DB adoption sequence (staging first, Boss go per DB)

Recommended pilot order for **kit mechanics only**: auth (12/12 names,
zero SQL-owned surface, smallest blast radius) → platform (schema must
be authored from zero; 8 partial indexes + 3 checks SQL-owned) →
backend (229 tables + full RLS/trigger surface). This does **not**
change DDL-ownership cutover order (backend → platform → auth,
DEC-4/DEC-30): adoption prep ≠ ownership flip, Prisma stays DDL
owner per DB until that DB's PONR.

1. **Full schema**: hand-review the generated draft into per-domain
   schema files (backend draft exists in the review folder,
   242/242 models, 85 flagged; platform/auth drafts still to
   generate). Never import the draft. Resolve flagged classes:
   FK onDelete/onUpdate inference, client-side defaults
   (`uuid()`/`@updatedAt` — no DB default), Json/list defaults,
   >63-byte names, `date` vs `timestamptz(6)` shapes, money
   `numeric(p,s)` string mode.
2. **Custom-SQL migrations** for the SQL-owned table above
   (FORCE/policies/triggers/functions/checks/partial+INCLUDE/
   extensions/grants/views), in the same migration sequence.
3. **Config + kit**: `drizzle.config.*` per app (relative
   `schema`/`out` inside the app; generate needs no DB credentials —
   owner credentials never enter config/runtime env) and
   `drizzle-kit@0.31.11` exact-pinned (DEC-23; re-verify latest
   stable on npm at adoption time, never `@rc`). Root vs per-app
   devDependency is a coordinator call; `generate-diff` looks in
   both `node_modules/.bin` locations.
4. **Baseline proof on scratch, before any staging touch**:
   generate from the full schema → apply generated + custom SQL to
   empty scratch PG → Gate B catalog-diff vs the Prisma-history
   scratch catalog (backend 5,543 / platform 1,276 / auth 190 rows
   on PGlite PG17.5 after packet-41H catalog de-pollution; platform
   55P04 history now applies 55/55 from empty) → triage to
   empty-or-allowlisted (§4.4.1). The generated baseline is a
   snapshot of an existing DB: it must be **marked applied, never
   executed** against a populated DB; the marking procedure is
   proven on a staging clone in this step, not improvised live.
5. **Gate A green + planted proof**: `generate-diff` exit 0, then a
   planted schema change without migration must be seen failing,
   and a planted custom-SQL-only change must not false-fail.
6. **CI wiring decision**: dispatch-only first; required gate only
   after step 5 plus the PG16 golden-catalog decision (production
   major; PGlite PG17.5 catalogs are prep evidence, not the golden).
7. DEC-9: while Prisma remains DDL owner, every `schema.prisma`
   change re-runs `adoption-report`; coverage regression = adoption
   diff reopens for that DB.

## Decisions owed (Boss/coordinator)

- Adoption pilot order above vs backend-first; per-DB go each time.
- `drizzle-kit` placement (root vs per-app) + exact version re-verify.
- Baseline-marking procedure approval (step 4) per DB.
- Coverage allowlist policy: full coverage required, or expiring
  per-table allowlist entries (design §5) for non-Prisma tables
  (`ecomate_control`, better-auth service tables).
- Platform 55P04 adjudication gates platform Gate B, hence platform
  adoption step 4.
- Golden catalog engine (PG16 service container) + CI required-gate
  timing.

## Packet 40 batch C update (platform full + config prep, still NOT-READY)

Measured after platform generation: backend **242/242 tables,
3093/3093 columns, 88/88 enums**; platform-api **65/65, 771/771,
41/41** (catalog-verified indexes/FKs/CHECKs, residuals none);
auth-service **12/12, 101/101** (catalog-verified, 9 exact
intentional diffs allowlisted). Flag-OFF `drizzle.config.mjs`
prep files exist for all three apps (throw unless
`ECOMATE_DRIZZLE_KIT_ADOPTION=<app>`, no dbCredentials, no CI
wiring). Remaining missing prerequisites per app are exactly:
committed `drizzle/meta/_journal.json` + `drizzle-kit@0.31.11`
binary. Adoption sequence steps 1 (full schema) is now done for
all three DBs as typed description; steps 2–7 (custom-SQL
migrations, kit install, baseline proof/marking, planted
generate-diff on real kit, CI decision) remain the per-DB
Boss-approved adoption packet. Gate A stays exit 3 NOT-READY.
