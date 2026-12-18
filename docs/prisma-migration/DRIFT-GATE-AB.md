# Drift Gate A/B — generate-diff + scratch-PG (Packet 35 batch E)

**Unwired prep.** Nothing here runs in CI as a required gate, touches a live
DB, or flips a flag. Design: `prisma-migration/schema-draft/DRIFT-CHECK-DESIGN.md`
(review folder). Implementation: `scripts/drizzle-drift-gate-ab.mjs`
(tests: `scripts/drizzle-drift-gate-ab.test.mjs`, planted violations).
Exit codes everywhere: `0` pass, `1` diff/failure, `2` usage, `3` NOT-READY.

## Commands

```bash
node --test scripts/drizzle-drift-gate-ab.test.mjs          # planted proof
node scripts/drizzle-drift-check.mjs                        # pins/SQL-first/env
node scripts/drizzle-drift-gate-ab.mjs index-drift --strict # Gate A prep (packet 34)
node scripts/drizzle-drift-gate-ab.mjs adoption-report      # Gate A sizing (37H)
node scripts/generate-gate-a-schema.mjs --app=platform-api --catalog=/tmp/platform-api-catalog.json
node scripts/drizzle-gate-a-verify.mjs --app=<app> --catalog=/tmp/<app>-catalog.json
node scripts/drizzle-drift-gate-ab.mjs generate-diff        # Gate A (below)
node scripts/drizzle-drift-gate-ab.mjs scratch-pg \
  --app=backend --pglite=<path-to-@electric-sql/pglite/dist/index.js> \
  [--out=catalog.json] [--golden=catalog.json] [--continue]
node scripts/drizzle-drift-gate-ab.mjs catalog-sql          # dump queries
node scripts/drizzle-drift-gate-ab.mjs catalog-diff a.json b.json
python3 docs/prisma-migration/updated-at-trigger/generate.py --check
```

## Gate A generate-diff — implemented, honestly NOT-READY

Real logic: prerequisite check → copy config + schema + committed migration
folder to a scratch dir → run exact-pinned `drizzle-kit generate` there
(never in the working tree) → hash-diff the migration folder → any
added/changed/removed file is DRIFT (schema change without migration).
Kit version must equal the DEC-23 pin `0.31.11`; an RC kit is an error.

Measured 2026-12-17 at packet-34 head: **exit 3 NOT-READY for all three
apps**, missing exactly: `drizzle.config.*`, committed
`drizzle/meta/_journal.json`, and the `drizzle-kit` binary (only
`drizzle-orm@0.45.4` is in dependencies). That is the adoption sequence
(design §7) not yet done — per-domain schema hand-review, custom-SQL
migrations for FORCE/triggers/checks, then config + kit devDependency as
its own Boss-approved packet. The gate must not be described as passing
until it exits 0 on a real kit run; planted fake-kit tests prove the diff
logic only.

## Gate B scratch-pg — implemented and measured

Applies an app's Prisma migration history from empty into scratch
PostgreSQL (PGlite, real PG WASM, `pg_trgm` contrib), one transaction per
migration, stop at first failure (`--continue` is report-only triage),
bootstrap roles created `NOBYPASSRLS` so GRANTs resolve, then dumps the
canonical catalog (tables/FORCE RLS, columns, constraints, indexes, enums,
policies, triggers/functions, ACLs/roles, extensions) and asserts every
public table with a `tenant_id` column has ENABLE+FORCE RLS and a
`tenant_isolation` policy. `--golden` diffs against a committed catalog.

Measured 2026-12-17 (PGlite PostgreSQL 17.5):

| App | Migrations | Catalog rows | RLS violations | Result |
|---|---|---|---|---|
| backend | 66/66 | 6,060 | 0 (240 tenant tables) | PASS, golden re-run identical |
| auth-service | 5/5 | 476 | 0 | PASS |
| platform-api | 50/54 stop-mode, 53/54 `--continue` | 1,615 (continue) | 0 | FAIL — see finding |

Two real defects found by first execution (packet-34 catalog SQL had never
run against PostgreSQL): `"char" || text` ambiguity (42725) in 11 catalog
expressions, and index `pg_attribute` rows polluting the columns section.
Both fixed in this packet; the gate now executes end-to-end.

**Finding (platform, Boss/coordinator call, not fixed here):**
`20261214120000_payment_pending_status` does `ALTER TYPE ... ADD VALUE
'PAYMENT_PENDING'` and uses the new value in UPDATEs in the same file —
`55P04 unsafe use of new value` when applied as one transaction, exactly
the repo enum rule. Applied-migration history must not be edited; how it
was applied live (non-transactional path / resolve) needs confirming, and
from-empty rebuilds (new staging, DR restore) will hit this. Options are a
coordinator decision: document the non-tx apply path, or a forward
corrective migration plus a rebuild runbook note. Scratch-PG stays red for
platform until then — that is the gate working, not noise to allowlist.

## Packet 37H — adoption inventory (measured, still NOT-READY)

`adoption-report` sizes adoption per DB: backend name coverage
**13/242** tables (7/88 enums), platform **0/65** (no schema
entrypoint — now a named prerequisite, 4 missing not 3), auth
**12/12** names. SQL-owned history surface (kit cannot generate):
backend FORCE/policy 237/237, triggers 239 (3 names), functions 2,
CHECK 6, partial 3, INCLUDE 4, grants 38, view 1; platform CHECK 3,
partial 8; auth none. Config+kit alone over a partial schema would
be a fake gate — full sequence, pilot order and decisions owed in
`GATE-A-ADOPTION-PREP.md`. Also hardened: generate-diff scratch copy
uses the per-app schema entrypoint (auth `schema.ts`, previously the
absent `schema/` dir), and kit version match is exact-token
(`0.31.110` no longer satisfies the `0.31.11` pin). Planted tests
16 → 21. Auth catalog rows in the table above corrected 776 → 476
(reproduced packet 36E; 776 was stale).

## Packet 38H — Gate A pilot + column coverage (measured, still NOT-READY)

Backend pilot schema `apps/backend/src/database/schema/gate-a-pilot.ts`
adds 12 hand-reviewed tables (Tag, AccessPreset, BlockSettings,
SystemSetting, MediaFolder, ShippingOption, NotificationSetting,
InboxTag, SourcePlatform, UsageCounter, StorageDailyGauge,
TenantEntitlementCache — composite/tenant PKs, text[], Json, Decimal,
BigInt, @db.Date, GIN, global non-RLS table, dropped-duplicate-index
and appended-column physical-order cases). No repository imports
them, no config/journal/kit added, Prisma remains DDL owner.
`adoption-report` now also measures column coverage inside covered
tables (DB column name, builder category vs Prisma scalar type,
nullability incl. Prisma-list-is-nullable, array-ness; local column
helpers resolved), so a name-covered but column-empty table is
visible instead of averaging into a fake pass. Measured 2026-12-18
at head `f3c8b78c` + this batch: backend **25/242 tables, 245/3093
columns**, missing-in-covered 0, extra-columns 0, column-mismatches
0, enums still 7/88; platform **0/65, 0/771**; auth **12/12,
101/101**. Defaults/FKs/indexes/FORCE/triggers are still not proven
by this report — Gate B catalog-diff at adoption. Gate A remains
exit 3 NOT-READY for all three apps; 25/242 is a pilot floor, not
adoption. Planted tests 21 → 22.

## Golden catalog — decision owed

Backend catalog JSON is ~1.2 MB / 6,060 rows (sha256
`897a32c809aa0e689ea27eb0c293f958a29c3dc0c1ebb66d57d8c4e815a39bb6` on
PGlite PG17.5). Not committed in this packet: production/compose PostgreSQL
is 16-alpine, and catalog deparse/role rows differ by major version, so a
golden must be generated on the pinned CI engine (PG16 service container,
design §4.1) with production-shaped owner/app roles — scratch bootstrap
owner/ACL rows describe the scratch, not production posture. Coordinator
decides golden commit + CI wiring (dispatch-only workflow exists;
enabling as required gate is Boss-approved, staging/main untouched).

## Soak link (DEC-27)

Drift gates are preconditions, not soak: index-drift strict + scratch-PG
catalog + generate-diff (once adopted) evidence belongs in the per-closure
evidence packet (`SOAK-RUNBOOK-DEC27.md` §1/§3). No flag ON is authorised
by anything in this document.

## Packet 40 batch C — platform full schema + config prep (still NOT-READY)

Platform Gate A schema generated from Prisma + scratch-PG catalog
(55/55 migrations apply on PGlite PG17.5 — the 55P04 pre-inserted
enum migration in history makes from-empty apply pass; catalog
1,615 rows, RLS violations 0): `apps/platform-api/src/database/schema/`
`gate-a-enums.ts` + `gate-a-tables-{a-c,d-i,j-o,p-s,t-z}.ts` =
**65/65 tables, 771/771 columns, 41/41 enums**, generator
discrepancies 0, regeneration byte-stable. Catalog verifier
(`--app=platform-api`): indexes 155/155, FKs 89/89, CHECKs 3/3,
residuals none (no RLS/triggers/views/INCLUDE on platform).
Auth verifier (`--app=auth-service`, hand-written `schema.ts`):
12/12 tables, 101/101 columns, indexes 23/23, FKs 8/8, with
**9 exact intentional diffs** allowlisted (8× DB
`CURRENT_TIMESTAMP` defaults deliberately omitted for explicit-Date
writes + `user` Prisma-vs-physical column order; stale entries
fail). Backend re-verified unchanged: 242/242, 3093/3093,
indexes 775/775, FKs 298/298, CHECKs 6/6, enums 88/88.

`drizzle.config.mjs` prep files added for all three apps, flag OFF:
plain `.mjs`, no imports (app builds never resolve the absent kit),
no `dbCredentials` (push/migrate cannot connect; generate needs
none), loading throws unless `ECOMATE_DRIZZLE_KIT_ADOPTION=<app>`
is set for a Boss-approved per-DB scratch/adoption run. No
drizzle-kit dependency, no `drizzle/` journal, no CI/staging/main
wiring (dispatch-only workflow untouched). Adoption-report /
generate-diff therefore still exit **3 NOT-READY** for all three
apps, missing exactly journal + `drizzle-kit@0.31.11` per app —
config presence over a now-full schema must not be described as
Gate A passing until a real kit generate-diff exits 0 in the
Boss-approved adoption packet (baseline marking, custom-SQL
migrations for SQL-owned surface, DEC-23 kit pin re-verify).
Planted proof: gate-ab + verify tests 31/31 (config OFF/wrong-app
throws, opt-in shape/no-credentials, real prep config + fake kit
writing a migration = DRIFT, generator planted catalog gap,
auth allowlist stale/mutation failure).

## Packet 41 batch H — Gate A expand (still NOT-READY, no push)

Expanded the verifier/generator/catalog surface; three false-pass paths
found and closed, measured on fresh scratch catalogs (PGlite PG17.5):

1. **Index order/nulls vs opClass.** `parseCatalog` read `DESC` as an
   opClass and the generator emitted `.op('DESC')` for 5 platform
   indexes — verifier compared opClass-to-opClass and passed. Entries
   now parse/canonicalise `{column, opClass, order, nulls}` (PG
   defaults: ASC NULLS LAST, DESC NULLS FIRST); generator emits
   `.desc().nullsFirst()` (drizzle `.desc()` alone leaves nulls=last,
   which is not the PG DESC default). Expanded verifier first failed
   platform with exactly those 5 diffs; after regeneration (5 lines,
   3 files) platform verifies OK. Backend regeneration byte-identical.
2. **Policies full-shape.** Was name-only; now cmd/permissive/roles/
   qual/withCheck diffed exactly (backend 240/240). Catalog query
   renders PUBLIC correctly (was `unknown (OID=0)`). Generator reports
   any non-canonical policy shape as a discrepancy instead of silently
   emitting the canonical tenant_isolation.
3. **Constraint/column flags no longer stripped.** validated/
   deferrable/deferred (catalog query gained `condeferred`), UNIQUE
   constraints (parse + compare + generate; 0 in all three DBs today —
   Prisma uniques are unique indexes), PK name + column order,
   index valid/ready, column identity/generated: any non-default is a
   named diff, since drizzle 0.45 schema cannot express it.
4. **Catalog pollution removed.** constraints/indexes queries lacked a
   schema filter and dumped pg_catalog/pg_toast system objects.
   Catalog rows now backend 5,543 (was 6,060), platform 1,276 (was
   1,615), auth 190 (was 476) — historical counts above were measured
   with the polluted queries and are superseded for future diffs.

Proof: planted tests 31 → 33 (DESC-as-opClass, nulls flip, policy
weakening ×4, deferrable/not-validated, UNIQUE, identity, invalid
index, PK name, generator DESC emit, catalog-sql needles). Verify OK
all three DBs (backend policies 240/240, uniques 0/0; auth 9 exact
intentional diffs unchanged). `generate-diff` still exit 3 NOT-READY
(journal + drizzle-kit Boss-gated) — expansion is not adoption.

## Packet 42 batch H — duplicate/extra false-pass closure (still NOT-READY)

Four more false-pass paths found and closed, measured on fresh scratch
catalogs (PGlite PG17.5, rows unchanged backend 5,543 / platform 1,276
/ auth 190):

1. **Extra CHECK in schema** was the only object class with no
   extra-side loop in the verifier (index/FK/UNIQUE all had one) — a
   schema-only CHECK passed. Now a named diff.
2. **Duplicates overwrote silently everywhere**: two different schema
   objects claiming one table/enum name (last file won), duplicate
   index/FK/CHECK/UNIQUE/policy/column names inside a table
   description (Map last-wins), and duplicate `section+key` catalog
   rows in `parseCatalog`/`canonicalizeCatalog` (catalog-diff hid one
   definition). All now throw or diff; same-object re-export dedupes.
3. **Catalog queries**: enums were keyed by bare `typname` with no
   namespace filter, so same-named enums in two schemas merged into
   one key; now schema-qualified (`public.<name>`, non-public enums are
   enumerated residuals, never merged). Policies/triggers gained the
   system-schema exclusion constraints/indexes got in 41H;
   `default_acl` key now carries the schema (role+objtype collided).
4. **Residual detail**: INCLUDE residuals name the columns
   (`CostingLot_fifo_idx INCLUDE (remainingQty, unitCost)` etc., 4
   backend), trigger/function residuals carry full definitions in the
   result object — a changed INCLUDE list was invisible before.

Proof: planted tests 33 → 36. Verify OK all three DBs (backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs
6/6, policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact intentional diffs).
Generator regeneration byte-stable (backend+platform). `generate-diff`
and `adoption-report` still exit **3 NOT-READY** (journal +
drizzle-kit Boss-gated) — hardening is not adoption, no push in this
batch.

## Packet 43 batch H — exact defaults / ignored-surface closure (still NOT-READY)

More false-pass paths found and closed, measured on fresh scratch
catalogs (PGlite PG17.5; rows backend 5,543 → 5,548, platform 1,276 →
1,280, auth 190 → 194 from the new schemas/role_members sections):

1. **Numeric defaults were float-canonicalised.** `canonicalDefault`
   used `Number()`, collapsing `9007199254740993` onto `...992` and
   `-0` onto `0` (money-scale boundary). Exact BigInt decimal
   canonicalisation now; the numeric string-default equivalence uses
   it too. `1.2300`/`1e3`/`0.00` still equal `1.23`/`1000`/`0`.
2. **Schema qualification was dropped.** A `pgSchema('other')` table/
   enum/FK target diffed as the public object of the same name.
   `describeSchema` now keys non-public objects `other.<name>`, which
   diffs as extra/missing against the public catalog.
3. **Ignored catalog surface.** Partitioned/foreign/other relkinds
   were silently skipped (columns never diffed) — now named diffs;
   sequences/views/extensions/schemas/roles/role memberships/default
   ACLs/table+column ACLs are enumerated residuals with details;
   an unknown catalog section is a named diff. Catalog queries gained
   schemas + role_members sections, trigger `enabled=`/`args=`
   (`pg_get_triggerdef` omits both — a disabled trigger catalog-diffed
   equal), function lang/kind/rettype, extension schema/relocatable,
   column collation (non-default = named diff; schema cannot express
   it), and foreign tables.
4. **Comma-joined ambiguity.** Enum labels and policy roles were
   comma-joined (`['a,b','c']` == `['a','b,c']`); both are JSON arrays
   now, legacy comma form still parses for old fixtures. SQL template
   column/parameter chunks render literally instead of `?`.

Proof: planted tests 36 → 39. Verify OK all three DBs (backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs
6/6, policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact intentional diffs).
Generator regeneration byte-stable (backend+platform, discrepancies
[]). `generate-diff` and `adoption-report` still exit **3 NOT-READY**
(journal + drizzle-kit Boss-gated) — hardening is not adoption, no
push in this batch.

## Packet 44 batch H — allowlist/live-index/invisible-surface closure (still NOT-READY)

More false-pass paths found and closed, measured on fresh scratch
catalogs (PGlite PG17.5; rows unchanged backend 5,548 / platform
1,280 / auth 194 — new sections empty in scratch, definitions richer):

1. **Allowlist expiry was not fail-closed.** `expires: 'never'` parses
   to Invalid Date; every comparison is false, so `diffCatalog`
   suppressed that diff forever and `applyAllowlist` stayed silent.
   Expiry is now strict `YYYY-MM-DD` (real calendar day) in both, and
   a catalog-diff entry may pin `kind`/`from`/`to` so an allowlisted
   object cannot drift further under the same entry.
2. **Index-drift counted dropped indexes as present.** Created/dropped
   were independent sets and only `created` was checked — created in
   one migration, dropped in a later one still passed. History now
   replays in order into a live set (DROP INDEX / DROP CONSTRAINT /
   ALTER INDEX|TABLE RENAME), unquoted and schema-qualified names
   parse, and comment/string text mentioning CREATE INDEX no longer
   counts as creation. Real-repo scan unchanged: missing = the same 3
   allowlisted names (backend 765 declared/788 live, platform
   147/155, auth 24/23), remaining 0.
3. **Invisible catalog surface.** View definitions, sequence
   parameters (last_value excluded as volatile), table
   persistence/reloptions/replident, column storage/compression,
   function strict/parallel/leakproof/cost/arg-defaults, and role
   createdb/replication/inherit/connlimit/validuntil/config all
   diffed equal before; domains/range/multirange types and event
   triggers had no section at all. All now dumped; types/event
   triggers are enumerated residuals in the verifier.
4. **Verifier canonicalisation holes.** A schema index reusing the PK
   index name matched the catalog PK index in the extra-side loop and
   was skipped in the catalog loop (any shape passed); the
   `tenant-uuid` default token matched any expression merely
   mentioning `current_setting('app.tenant_id'` (a coalesce fallback
   collapsed to the NULLIF form) — now exact-form only; `::text`
   stripping and whitespace collapse rewrote string literals
   (`'a::text'`, `'a  b'`) — now quote-aware; schema-side
   generated/identity columns were dropped in `describeSchema`.

Proof: planted tests 39 → 42. Verify OK all three DBs (backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs
6/6, policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact intentional diffs).
Generator regeneration byte-stable (backend+platform, discrepancies
[]). Drift check OK (287 backend + 78 platform closures).
`generate-diff` and `adoption-report` still exit **3 NOT-READY**
(journal + drizzle-kit Boss-gated) — hardening is not adoption, no
push in this batch.

## Packet 45 batch H — literal/stale-allowlist/scanner/shape closure (still NOT-READY)

More false-pass paths found and closed, measured on fresh scratch
catalogs (PGlite PG17.5; rows unchanged backend 5,548 / platform
1,280 / auth 194 — publications/statistics sections empty in scratch,
definitions richer):

1. **Catalog canonicalisation rewrote literals.** Whitespace collapse
   and the reviewed rewrites applied inside string literals, so a
   CHECK/default/policy literal `'a  b'` diffed equal to `'a b'` and
   a literal `'CURRENT_TIMESTAMP'` became `now()` (the verifier got
   quote-awareness in 44H; catalog-diff had not). Collapse/rewrites
   are literal-aware now; the `'{}'::jsonb`/`'{}'::text[]` token
   rewrites are boundary-guarded so the same text inside a larger
   literal is data.
2. **Stale allowlist entries were silent.** A valid entry suppressing
   nothing (drift fixed, or name typo'd) sat until expiry — and would
   silently suppress the diff if it returned. `diffCatalog` and
   `applyAllowlist` now fail stale entries (other-app entries are not
   judged per-app; scanRoot passes the whole file).
3. **Index-drift noise stripping was regex-grade.** PostgreSQL block
   comments nest (`/* /* */ CREATE INDEX … */` counted as creation),
   function/DO bodies are dollar-quoted (CREATE INDEX text inside
   `$$…$$` counted), and `E'…\'…'` escapes ended literals early — a
   scanner replaces the regexes. DROP TABLE now removes the table's
   indexes from the live set (owner tracked from `ON`/`ALTER TABLE`,
   table renames move ownership, inline `CONSTRAINT … UNIQUE` in
   CREATE TABLE counts): real-repo scan backend created-in-history
   788 → 775, sql-only 25 → 12 (13 dead indexes of dropped tables),
   missing unchanged = the same 3 allowlisted names (backend
   765 declared, platform 147/155, auth 24/23), remaining 0.
4. **Invisible catalog surface.** Extension/event-trigger/domain
   owners (+ domain ACL/collation/storage), table tablespace /
   partition attachment+bound / sequence OWNED BY, column statistics
   target/options, constraint NO INHERIT + inheritance/partition
   clone, index clustered/tablespace/persistence/reloptions, trigger
   transition tables, function support/transform types, and whole
   publications (table list/row filters/column lists) + extended
   statistics sections all diffed equal or had no section.
   Subscriptions/FDW user mappings deliberately excluded (connection
   strings are secrets).
5. **Verifier parsed-then-dropped shape.** 44H parsed table
   persistence/reloptions/replident and column storage/compression,
   then the verifier dropped them — an unlogged table, REPLICA
   IDENTITY FULL, fillfactor or lz4 column verified clean with no
   residual, despite the 44H doc claim. Non-default
   persistence/replident/reloptions/attached-partition/compression
   and CHECK NO INHERIT are named diffs now (measured real catalogs
   all default; `connoinherit=true` on PK/FK is PG-normal and guarded
   to CHECK only after 540 measured false diffs); owner/tablespace/
   statistics-target/index-storage/constraint-inheritance are
   residual details; non-public columns/constraints/indexes/policies
   (silently skipped by parseCatalog) are residual-enumerated, as are
   publications/statistics. `attstattarget` NULL = default in PG17
   (coalesced; uncoalesced it NULLed every column definition).

Proof: planted tests 42 → 45. Verify OK all three DBs (backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs
6/6, policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact intentional diffs).
Generator output identical on packet-44 vs packet-45 catalogs
(backend+platform, discrepancies []). Drift check OK (289 backend +
78 platform closures), index-drift strict OK.
`generate-diff` and `adoption-report` still exit **3 NOT-READY**
(journal + drizzle-kit Boss-gated) — hardening is not adoption, no
push in this batch.

## Packet 46 batch H — policy/PK-index/kit-write/invisible-surface closure (still NOT-READY)

More false-pass paths found and closed, measured on fresh scratch
catalogs (PGlite PG17.5; rows unchanged backend 5,548 / platform
1,280 / auth 194 — rules/collations sections empty in scratch,
definitions richer):

1. **Scratch-PG RLS assertion was name-only.** A `tenant_isolation`
   policy with `USING(true)`, restrictive, select-only, wrong roles
   or no WITH CHECK passed if ENABLE+FORCE were set — the exact
   weakening the assertion exists to catch. Policy shape is now
   exact-canonical (all 240 backend policies measured canonical);
   views/matviews carrying `tenant_id` no longer false-fail.
2. **PK backing index was skipped in the verifier.** Invalid/
   not-ready, DESC, opclass, INCLUDE, partial or wrong-column PK
   indexes — and a missing PK index row — verified clean. Shape is
   now checked exactly (unique btree, PK columns ASC NULLS LAST, no
   opclass/INCLUDE/WHERE); clustered/tablespace/storage residuals
   cover the PK index too.
3. **Index-drift / generate-diff holes.** `DROP INDEX a, b` removed
   only `a` (b stayed live forever); an unnamed `CREATE INDEX ON …`
   registered a live index literally named `on`. Generate-diff only
   hashed the committed out dir, so a config whose `out` points
   elsewhere (kit writes there, out dir untouched) passed with real
   schema drift — the whole scratch app is now hashed and any
   outside-out-dir write/change/removal is drift; `hashTree` also
   sees symlinks (a migration replaced by a symlink was invisible).
4. **Invisible catalog surface.** Trigger argument values (count
   only — `f('a')` → `f('b')` diffed equal), function
   retset/SQL-standard body (`prosrc` empty, md5 constant)/C-library
   path, enum owner/ACL, `FOR TABLES IN SCHEMA` publication schemas,
   matview populated state, and whole rewrite-rules + custom-
   collations sections all diffed equal or had no section. Rules/
   collations/enum owner+ACL are residual-enumerated in the verifier.

Proof: planted tests 45 → 48. Verify OK all three DBs (backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs
6/6, policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact intentional diffs).
Generator output identical on packet-45 vs packet-46 catalogs
(backend+platform, discrepancies []). Drift check OK (291 backend +
78 platform closures), index-drift strict OK.
`generate-diff` and `adoption-report` still exit **3 NOT-READY**
(journal + drizzle-kit Boss-gated) — hardening is not adoption, no
push in this batch.

## Packet 47 batch H — identifier/vacuous/invisible-surface closure (still NOT-READY)

More false-pass paths found and closed, measured on fresh scratch
catalogs (PGlite PG17.5; backend rows 5,548 → 5,561 from the new
operators/opclasses/types surface, platform 1,280 / auth 194
unchanged — no extension objects there):

1. **Index-drift replay ignored PostgreSQL identifier semantics.**
   Schema qualification was dropped (`CREATE INDEX other.m_id_idx`,
   `DROP TABLE other.m` and a bare `ADD CONSTRAINT` inside
   `ALTER TABLE other.m …` all acted on the public object),
   unquoted case-folding was ignored (`DROP INDEX M_ID_IDX` left
   `m_id_idx` live — false pass), and >63-byte names were not
   plain-truncated (a long DROP name never matched the truncated
   live name). Replay now folds/truncates like PG, tracks
   schema-qualified owners, and bare ADD/DROP CONSTRAINT inherits
   the enclosing ALTER TABLE's schema. Real-repo scan unchanged:
   backend 765 declared/775 live, platform 147/155, auth 24/23,
   missing = the same 3 allowlisted names, remaining 0.
2. **Vacuous passes.** `scanRoot` skipped a missing/moved Prisma
   schema silently; `scratch-pg` passed an unknown app / zero
   migrations (0/0 applied, bootstrap catalog, RLS clean) and
   silently skipped a migration folder without `migration.sql`.
   All fail closed now (NOT-READY / fail with the hole named).
   Allowlist entries for an unknown app (typo) and duplicate
   entries (index + catalog) also sat silent forever.
3. **RLS assertion scope.** Only `public` tenant tables were
   inspected (a tenant table in another schema with no RLS
   passed), duplicate policy rows hid behind Map last-wins, and
   `rls=`/`force=` were substring-matched anywhere in the
   definition (acl text could satisfy them). All fail closed;
   violation names are now schema-qualified.
4. **Prototype keys + comment fakes.** `hashTree`/`diffTrees` lost
   files named `__proto__`/`constructor` (generate-diff blind
   spot); a schema table named `constructor` resolved through
   `Object.prototype` in the verifier. Adoption parsers counted
   block-commented/string `pgTable('Fake')`, commented `@@map`,
   and inline/block-comment SQL text as coverage/surface
   (`customSqlInventory` strips comments only — dynamic EXECUTE
   DDL in DO blocks is real surface, measured grants 38; stripping
   literals dropped it to 0). Generator: commented hand-written
   exports counted as existing coverage (table never generated),
   duplicate exports overwrote, a policy qual merely mentioning
   `current_setting` (`… OR true`) was normalised into the
   canonical policy with no discrepancy, and policies on an
   RLS-off table were dropped silently.
5. **Invisible catalog surface.** Operators, casts (non-system
   types only) and operator classes/families had no section;
   aggregate transition/final/combine shape (`pg_aggregate`),
   standalone composite/base types (+ I/O functions, composite
   attributes; table rowtypes/array types excluded), index
   primary/exclusion/immediate/replica-identity flags, and typed
   tables (`reloftype`) all diffed equal. Operators/casts/
   opclasses are verifier residuals; deferred-unique/exclusion/
   typed-table are named diffs; replica-identity index choice is
   a residual detail. JSON defaults canonicalise with sorted keys
   and `character varying`/`time` aliases no longer false-diff.

Proof: planted tests 48 → 51. Verify OK all three DBs (backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298,
CHECKs 6/6, policies 240/240, enums 88/88, operators 10 /
opclasses 2 residuals; platform 65/65, 771/771, 155/155, 89/89,
3/3, 41/41; auth 12/12, 101/101, 9 exact intentional diffs).
Generator regeneration byte-stable (backend+platform,
discrepancies []). Drift check OK (293 backend + 78 platform
closures), index-drift strict OK, adoption-report coverage
unchanged (242/242 + 65/65 + 12/12, SQL-owned counts unchanged).
`generate-diff` and `adoption-report` still exit **3 NOT-READY**
(journal + drizzle-kit Boss-gated) — hardening is not adoption, no
push in this batch.

## Packet 48 batch H — set-schema/scan-hole/invisible-surface closure (still NOT-READY)

More false-pass paths found and closed, measured on fresh scratch
catalogs (PGlite PG17.5; backend rows 5,561 → 5,564, platform
1,280 → 1,283, auth 194 → 197 — +3 `databases` rows each;
transforms/text-search sections empty in scratch, definitions
richer):

1. **Index-drift replay ignored schema moves.** `ALTER INDEX/TABLE
   ... SET SCHEMA other` left the index live (false pass), moving
   into public stayed missing, `DROP SCHEMA public CASCADE` removed
   every index invisibly, and `ALTER TABLE ONLY ... RENAME
   CONSTRAINT/RENAME TO` was invisible (no `ONLY` in the regex).
   Non-public indexes/constraints are now tracked so moves in both
   directions replay exactly. Real-repo scan unchanged: backend
   765 declared/775 live, platform 147/155, auth 24/23, missing =
   the same 3 allowlisted names, remaining 0.
2. **scanRoot vacuous passes.** A migration folder without
   `migration.sql` was silently skipped (scratch-pg fixed in 47H,
   scanRoot had not), a missing migrations dir read as empty
   history, and a model-less (emptied) schema declared 0 indexes.
   All fail closed with the hole named. `scratch-pg` status is now
   `fail` when RLS violations exist (was `pass` with violations
   listed — a status-only consumer false-passed).
3. **Invisible catalog surface.** Partition KEY definition
   (`pg_get_partkeydef` — RANGE vs LIST parent diffed equal),
   databases themselves (owner/ACL/connlimit/allowconn plus
   per-database/per-role `pg_db_role_setting` SET settings),
   `CREATE TRANSFORM` objects, text-search
   configs/dictionaries/parsers/templates (+ config mappings),
   opclass storage key type, extended-statistics target, FDW
   column options, type defined/delim/preferred, and extension
   config-table lists all diffed equal or had no section.
   Databases/transforms/text-search are verifier residuals.
4. **Verifier parsed-then-dropped.** Indexes/policies/checks/FKs/
   uniques on a matview/foreign/partitioned table were attached by
   `parseCatalog` and never diffed or enumerated (only the view
   name was listed) — now `non-table-objects` residuals with the
   partition key. Policy role order (catalog OID order vs schema
   written order) and json/array default spellings (`'[]'::jsonb`,
   `'{}'::json`, `ARRAY[...]::text[]`) false-diffed; both
   canonicalise now.

Proof: planted tests 51 → 54. Verify OK all three DBs (backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298,
CHECKs 6/6, policies 240/240, enums 88/88, operators 10 /
opclasses 2 / databases 3 residuals; platform 65/65, 771/771,
155/155, 89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact
intentional diffs). Generator regeneration byte-stable
(backend+platform, discrepancies []). Drift check OK (295 backend
+ 78 platform closures), index-drift strict OK.
`generate-diff` and `adoption-report` still exit **3 NOT-READY**
(journal + drizzle-kit Boss-gated) — hardening is not adoption, no
push in this batch.

## Packet 49 batch H — schema-rename/cascade-drop/invisible-surface closure (still NOT-READY)

More false-pass paths found and closed, measured on fresh scratch
catalogs (PGlite PG17.5; backend rows 5,564 → 5,577, platform
1,283 → 1,296, auth 197 → 210 — +13 each: languages 4 +
access_methods 7 + tablespaces 2; subscriptions/foreign/
conversions/parameter_acls empty in scratch):

1. **Index-drift replay ignored schema renames and cascade drops.**
   `ALTER SCHEMA public RENAME TO other` left every index live
   (false pass), renaming another schema to `public` stayed
   missing, `DROP COLUMN ... CASCADE` and `DROP MATERIALIZED VIEW`
   left owned indexes live, `DROP OWNED BY` was invisible, and a
   TEMP-table inline unique constraint registered as a public index
   (it lives in `pg_temp`). Renames now move tracked objects in
   both directions; cascade column drops remove the table's
   indexes fail-closed (index columns are not tracked here, so a
   false-missing is possible and visible — the reverse was not);
   `DROP OWNED BY` clears fail-closed. Real-repo scan unchanged:
   backend 765 declared/775 live, platform 147/155, auth 24/23,
   missing = the same 3 allowlisted names, remaining 0,
   index-drift strict OK.
2. **Invisible catalog surface.** Subscriptions (logical-replication
   apply writes bypass normal triggers), foreign data
   wrappers/servers/user mappings, procedural languages, user
   conversions, access methods, tablespaces and parameter ACLs
   (`GRANT ON PARAMETER`) had no section. Connection strings and
   server/mapping options can carry passwords — md5-hashed, never
   dumped raw. Tablespace location is machine-specific and
   deliberately not dumped (would false-diff cross-host). All seven
   sections are verifier residuals.

Proof: planted tests 54 → 57. Verify OK all three DBs (backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298,
CHECKs 6/6, policies 240/240, enums 88/88; platform 65/65,
771/771, 155/155, 89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact
intentional diffs; languages 4 / access-methods 7 / tablespaces 2
residuals each). catalog-diff old-vs-new catalog = exactly the 13
new rows; self-diff OK. index-drift strict OK.
`generate-diff` and `adoption-report` still exit **3 NOT-READY**
(journal + drizzle-kit Boss-gated) — hardening is not adoption, no
push in this batch.

## Packet 50 batch H — wrong-table index owner closure (still NOT-READY)

One false-pass path found and closed: **index-drift checked the live
index name only, never its owner table.** A declared index created
on the wrong table — `CREATE INDEX "m_id_idx" ON other(...)`, an
inline `CONSTRAINT "m_id_idx" UNIQUE` on `other`, or
`ALTER TABLE other ADD CONSTRAINT "m_id_idx" UNIQUE` — counted as
present, so the declared table could have no such index at all and
the gate still passed (the schema-unique name being taken also
blocks creating the right index under that name). The owner map was
already tracked for DROP TABLE / SET SCHEMA / rename replay;
`indexDrift` never compared it. It now reports a known owner other
than `public.<declared table>` as missing, with `liveOwner` named
in the report. Owner follows table renames in both directions;
drop-and-recreate on the declared table passes again. Unknown owner
(a bare `ADD CONSTRAINT` fragment with no ALTER TABLE context —
impossible inside a real migration file) stays present, since it
cannot be proven wrong from the fragment; that is documented in
code, not silent. Declared-column shape of a same-name index remains
catalog-verifier territory (Gate A verify compares index columns
exactly), not this name/owner replay.

Proof: planted tests 57 → 58 (drift 39 + verifier 19). Real-repo
index-drift strict unchanged: backend 765 declared/775 live,
platform 147/155, auth 24/23, missing = the same 3 allowlisted
names, remaining 0 — no declared index in history lives on a wrong
table. Gate A full verify OK all three DBs on fresh scratch
catalogs (PGlite PG17.5; rows backend 5,577 / platform 1,296 /
auth 210, unchanged — no catalog query changed): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact intentional diffs.
catalog self-diff OK. Trigger golden 213/213.
`generate-diff` and `adoption-report` still exit **3 NOT-READY**
(journal + drizzle-kit Boss-gated) — hardening is not adoption, no
push in this batch.

## Packet 51 batch H — live index shape closure (still NOT-READY)

index-drift checked name + owner table only: a declared `@@index([id])`
created on `(other_col)`, in swapped order, as UNIQUE, or partial
(`WHERE ...`), and a declared `@@unique` created non-unique, all
passed. Live shape (key columns in order, uniqueness kind,
partiality) is now tracked per object through rename / SET SCHEMA /
schema-rename replay and compared; expression keys are provably not
the declared field, opclass/collation elements stay unknown-residual
(Gate A verify territory). Proof: planted 58 → 61, Gate A full
242/242+65/65+12/12, trigger golden 223/223 (RLS activation counts),
index-drift strict unchanged (765/775, 147/155, 24/23, same 3
allowlisted). Adoption still NOT-READY, no push in that batch.

## Packet 52 batch H — index semantics + trigger constraint closure (still NOT-READY)

Next false-pass paths, all name+owner+51H-shape correct:

1. **Access method.** Declared `@@index` (btree default) created
   `USING hash/gin`, or declared `type: Gin` created btree, passed —
   the declared scan semantics do not exist. Declared `type:` is now
   parsed and compared with live `USING` (absent = btree; constraints
   are btree).
2. **Per-key ordering.** Declared asc created `DESC`/`NULLS FIRST`,
   and declared `sort: Desc, nulls: Last` created bare `DESC`
   (nulls-first default), passed. Ordering defaults are resolved on
   both sides and compared for plain indexes (ordering does not
   change uniqueness, so uniques are exempt). Declared-column parsing
   now splits top-level, so `field(sort: Desc, nulls: Last)` no
   longer yields a bogus column.
3. **NULLS NOT DISTINCT / DEFERRABLE uniques.** Prisma uniques are
   nulls-distinct and immediate; both forms passed (51H even pinned
   NULLS NOT DISTINCT as passing — expectation updated).
4. **`CREATE INDEX IF NOT EXISTS` no-op.** A wrong-shape index
   followed by a correct `IF NOT EXISTS` re-create overwrote the
   tracked shape and passed; PostgreSQL no-ops the second statement.
   Replay now keeps the first object (public and away-schema;
   `CREATE TABLE IF NOT EXISTS` inline constraint likewise).
5. **Trigger verify/preflight constraint blindness.** Unique/
   exclusion/PK constraints, unique indexes and FKs referencing an
   `@updatedAt` column were invisible — stamped UPDATEs collide or
   violate the FK. Both now count them (`unexpected_unique_constraints`
   / `unexpected_fk_constraints`, adjudicate-first like CHECK; history
   carries none, measured). Department behaviour rows sharing one
   stamp made a single-column unique index un-creatable in the
   golden — the collision itself, noted there.

Proof: planted tests 61 → 64 (drift 45 + verifier 19). Real-repo
index-drift strict unchanged: backend 765 declared/775 live, platform
147/155, auth 24/23, same 3 allowlisted, remaining 0. Gate A full
verify OK all three DBs on fresh scratch catalogs (PGlite PG17.5;
rows backend 5,577 / platform 1,296 / auth 210): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, 9 exact intentional diffs.
Trigger golden 223 → 233/233. `generate.py --check` OK,
drizzle-drift-check OK (303+78). `generate-diff` still exits
**3 NOT-READY** (journal + drizzle-kit Boss-gated) — hardening is
not adoption, no push in this batch.

## Packet 53 batch H — opclass/collation blindness closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics correct:
**any key element carrying an opclass or collation made the whole
live column list unknown, and unknown stays present.** So a declared
Gin `ops: raw("gin_trgm_ops")` index created on the WRONG column
with `gin_trgm_ops`, a declared plain btree index created
`text_pattern_ops` (no default-collation range/order scans) or
`COLLATE "C"`, and a declared-ops index created without/with a
different opclass all passed; ordering written after an opclass was
likewise unparsed. 51H had pinned the opclass case as a documented
residual — that expectation is updated, like 52H updated the
NULLS NOT DISTINCT pin.

Fix: `parseKeyElement` parses the PostgreSQL key-element grammar
(column [COLLATE c] [opclass [(params)]] [ASC|DESC] [NULLS …],
suffix order lenient, schema qualifiers stripped, unquoted names
folded); declared per-key `ops:` is parsed (unreadable ops form =
sentinel, fail-closed) and compared with the live opclass per key,
absent = default opclass on both sides. Prisma declares no
collation, so any non-default live collation mismatches (`"default"`
is the declared semantics). Parameterised opclasses keep their
params in the compared name, so they mismatch fail-closed (declared
`ops: raw()` cannot spell them). Truly unparseable elements stay
unknown-present, documented residual.

Proof: planted tests 64 → 67 (drift 48 + verifier 19); the 3 new
53H tests failed before the fix (45 pass / 3 fail in the drift file)
and pass after. Real-repo index-drift strict unchanged: backend 765
declared/775 live, platform 147/155, auth 24/23, same 3 allowlisted,
remaining 0 (all 19 declared `ops:` are gin_trgm_ops and all 25 live
`_ops` elements match; no COLLATE in migration history). Gate A full
verify OK all three DBs on fresh scratch catalogs (PGlite PG17.5;
rows backend 5,577 / platform 1,296 / auth 210): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9
exact intentional diffs. Trigger golden 233/233 (unchanged, re-run).
drizzle-drift-check OK (305+78). `generate-diff` still exits
**3 NOT-READY** (journal + drizzle-kit Boss-gated) — hardening is
not adoption, no push in this batch. Cautions Packet52 note appended
(tracker ended at Packet51; sourced from PACKET-52-REPORT.md).

## Packet 54 batch H — key-column identity closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
correct: **key-column identity was creation-time text.** (1)
`RENAME COLUMN` was not replayed — index created on `id`, `id`
renamed away and a fresh `id` added (or an id/x column swap) left
replay columns `[id]` and passed while the declared column has no
index; a legit rename TO the declared column false-missinged. Key
columns now follow renames (COLUMN-keyword, bare and ONLY forms)
for live and away objects owned by the table. (2) Inline column
UNIQUE constraints registered with unknown columns —
`CREATE TABLE m (id text, x text CONSTRAINT "m_id_key" UNIQUE)`
passed a declared unique on `id`; the element's first identifier
is now the known column (table-level `UNIQUE USING INDEX` stays
unknown-present, documented residual), and `ADD COLUMN ... 
CONSTRAINT x UNIQUE` (invisible before) registers with its column.
(3) DEFERRABLE after index_parameters passed — 52H checked only
immediately after the column list, so `UNIQUE (id) INCLUDE (x)
DEFERRABLE`, `WITH (...) DEFERRABLE` and `USING INDEX TABLESPACE t
DEFERRABLE` all read as immediate; the tail is now parsed through
INCLUDE/WITH/USING INDEX/TABLESPACE.

Trigger side, same identity blindness in the 52H count: an
expression EXCLUDE constraint on `updatedAt` escaped both branches
(conkey `{0}`, backing index `indisunique=false`,
`indisexclusion=true`), so
`EXCLUDE USING gist (tsrange("updatedAt", "updatedAt" + interval
'1 second') WITH &&)` passed verify/preflight while identical
stamps collide (scratch probe: stamped UPDATE violates the
constraint). The index branch now counts `indisexclusion` too
(pg_depend already links the expression to the column); planted
per DB in empty-range form — existing rows share/near-share
stamps, so a +window form cannot even be created on them.

Proof: planted tests 67 → 70 (drift 51 + verifier 19); the 3 new
54H tests failed before the fix (probe: rename-away/swap,
inline-wrong-column, INCLUDE/WITH/TABLESPACE+DEFERRABLE all
passed) and pass after. Real-repo index-drift strict unchanged:
backend 765 declared/775 live, platform 147/155, auth 24/23, same
3 allowlisted, remaining 0 (no RENAME COLUMN / inline UNIQUE /
DEFERRABLE in migration history). Gate A full verify OK all three
DBs on fresh scratch catalogs (PGlite PG17.5; rows backend 5,577 /
platform 1,296 / auth 210): backend 242/242 tables, 3093/3093
cols, indexes 775/775, FKs 298/298, CHECKs 6/6, policies 240/240,
enums 88/88; platform 65/65, 771/771, 155/155, 89/89, 3/3, 41/41;
auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9 exact intentional
diffs. catalog self-diff OK. Trigger golden 233 → 240/240.
`generate.py --check` OK, drizzle-drift-check OK (307+78).
`generate-diff` still exits **3 NOT-READY** (journal + drizzle-kit
Boss-gated) — hardening is not adoption, no push in this batch.
Cautions Packet53 note appended (tracker ended at Packet52;
sourced from PACKET-53-REPORT.md).

## Packet 55 batch H — post-creation constraint mutation closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity correct at creation: **constraint semantics mutated
after creation were invisible.** (1) `ADD CONSTRAINT x UNIQUE USING
INDEX y` adopts index y — PostgreSQL renames y to x and the
constraint takes y's columns — but replay registered x with unknown
columns (a unique index on the wrong column adopted as the declared
unique passed; the 54H documented residual) and kept y live (a
declared unique/index named y passed after adoption as another name
made y cease to exist; same for `PRIMARY KEY USING INDEX`).
Adoption now resolves the target's tracked shape under the
constraint name (unnamed form takes the index name), consumes the
target name, honours a DEFERRABLE/INITIALLY DEFERRED tail, and
fails closed when the target is owned by another table (PostgreSQL
cannot adopt it); an untracked target stays unknown-present,
documented residual. A PRIMARY KEY adoption registers the adopted
unique shape — uniqueness holds; PK-vs-unique type remains Gate A
catalog territory. (2) `ALTER CONSTRAINT x DEFERRABLE` /
`INITIALLY DEFERRED` turned an immediate unique deferrable after
creation and replay kept the creation-time immediate shape.
Deferrability now mutates in place (multi-action bare form too);
`NOT DEFERRABLE` heals, `INITIALLY IMMEDIATE` alone keeps a
deferrable constraint deferrable, and a wrong-table alter does not
mutate.

Trigger side, same adoption form: a unique constraint on
`updatedAt` created by USING INDEX adoption is planted per DB —
catalog counting (52H/54H) must see it exactly once, like the
direct unique-index/constraint forms.

Proof: planted tests 70 → 73 (drift 54 + verifier 19); the 3 new
55H tests failed before the fix and pass after. Real-repo
index-drift strict unchanged: backend 765 declared/775 live,
platform 147/155, auth 24/23, same 3 allowlisted, remaining 0 (no
USING INDEX / ALTER CONSTRAINT in migration history). Gate A full
verify OK all three DBs on fresh scratch catalogs (PGlite PG17.5;
rows backend 5,577 / platform 1,296 / auth 210): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9
exact intentional diffs. catalog self-diff OK. Trigger golden
240 → 249/249. `generate.py --check` OK, drizzle-drift-check
OK (309+78). `generate-diff` still exits **3 NOT-READY** (journal +
drizzle-kit Boss-gated) — hardening is not adoption, no push in
this batch. Cautions Packet54 note appended (tracker ended at
Packet53; sourced from PACKET-54-REPORT.md).

## Packet 56 batch H — relation-name squatting closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation correct: **`IF NOT EXISTS` checks only
the relation NAME, and replay tracked only index names.** PostgreSQL
relation names are schema-unique across tables, indexes, views,
sequences, materialized views and foreign tables, so
`CREATE TABLE m_id_idx (...); CREATE INDEX IF NOT EXISTS m_id_idx
ON m (id)` is a NOTICE no-op — no index is created — yet replay
registered it live and the declared index passed (52H checked only
the name already live *as an index*). Same for a squatted
`CREATE TABLE IF NOT EXISTS m (..., CONSTRAINT m_id_key UNIQUE
(id))`: the whole statement no-ops and the inline unique never
exists, but replay registered it. Non-index relations are now
replayed (create table/view/materialized view/sequence/foreign
table, drop, rename, SET SCHEMA, schema rename/drop, DROP OWNED
BY) and squatted IF NOT EXISTS creations register nothing; dropping,
renaming or moving the squatter away heals a later creation, an
away-schema/TEMP squatter does not block public, and a first
`CREATE TABLE IF NOT EXISTS` is not squatted by itself. Auto-named
relations (serial sequences, unnamed PK/unique indexes) stay
untracked, documented residual.

Trigger side, same form in real PostgreSQL: a unique index on
`updatedAt` created `IF NOT EXISTS` under a squatting table's name
is planted per DB — verify/preflight must stay clean (no unique
exists), and the identical statement after dropping the squatter
must block exactly like the direct form.

Proof: planted tests 73 → 76 (drift 57 + verifier 19); the 3 new
56H tests' squat cases passed (false-pass) before the fix and fail
closed after. Real-repo index-drift strict unchanged: backend 765
declared/775 live, platform 147/155, auth 24/23, same 3
allowlisted, remaining 0. Gate A full verify OK all three DBs on
fresh scratch catalogs (PGlite PG17.5; rows backend 5,577 /
platform 1,296 / auth 210): backend 242/242 tables, 3093/3093
cols, indexes 775/775, FKs 298/298, CHECKs 6/6, policies 240/240,
enums 88/88; platform 65/65, 771/771, 155/155, 89/89, 3/3, 41/41;
auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9 exact intentional
diffs. catalog self-diff OK. Trigger golden 249 → 264/264.
`generate.py --check` OK, drizzle-drift-check OK (311+78).
`generate-diff` still exits **3 NOT-READY** (journal + drizzle-kit
Boss-gated) — hardening is not adoption, no push in this batch.
Cautions Packet55 note appended (tracker ended at Packet54;
sourced from PACKET-55-REPORT.md).

## Packet 57 batch H — auto-named relation closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting correct for explicitly
named relations: **auto-named relations were untracked** (the 56H
documented residual). A serial/identity sequence (`m_id_seq`), an
unnamed UNIQUE/PK index (`m_id_key`/`m_pkey`) or a named PK
constraint index squats `CREATE INDEX IF NOT EXISTS` exactly like
an explicit table/view/sequence — the creation is a NOTICE no-op —
yet replay registered the squatted index live and the declared
index passed. Unnamed UNIQUE/PK and named PK creations were also
invisible, so a declared unique they satisfy false-missinged.
Auto-named sequences and unnamed/named-PK constraint indexes are
now replayed with shape (CREATE TABLE body, ADD COLUMN, ADD
UNIQUE/PRIMARY KEY, ADD CONSTRAINT .. PRIMARY KEY), PostgreSQL
auto-name dedup (`m_id_key` then `m_id_key1`, measured) and
same-statement unique→PK index reuse (only `m_pkey` exists,
measured); plain DROP COLUMN removes owned indexes/sequences on
that column (no CASCADE needed, measured — 49H tracked only the
CASCADE form), and drop/rename/SET SCHEMA lifecycle follows the
owning table/column. Residuals: ADD COLUMN IF NOT EXISTS on an
existing column (column existence untracked), exclusion-constraint
auto-index names, LIKE INCLUDING INDEXES auto indexes.

Trigger side, same form in real PostgreSQL: a unique index on
`updatedAt` created `IF NOT EXISTS` under an auto-named serial
sequence's name is planted per DB — verify/preflight must stay
clean (no unique exists), and the identical statement after
dropping the owning table must block exactly like the direct form.

Proof: planted tests 76 → 79 (drift 60 + verifier 19); the 3 new
57H tests' squat/legit cases passed or false-missinged before the
fix and are exact after. Real-repo index-drift strict: backend 765
declared/1017 live, platform 147/220, auth 24/35, same 3
allowlisted, remaining 0 — live counts rise by exactly the PK
constraint indexes now tracked (242/65/12, one per table). Gate A
full verify OK all three DBs on fresh scratch catalogs (PGlite
PG17.5; rows backend 5,577 / platform 1,296 / auth 210): backend
242/242 tables, 3093/3093 cols, indexes 775/775, FKs 298/298,
CHECKs 6/6, policies 240/240, enums 88/88; platform 65/65,
771/771, 155/155, 89/89, 3/3, 41/41; auth 12/12, 101/101,
indexes 23/23, FKs 8/8, 9 exact intentional diffs. catalog
self-diff OK. Trigger golden 264 → 279/279. `generate.py --check`
OK, drizzle-drift-check OK (313+78). `generate-diff` still exits
**3 NOT-READY** (journal + drizzle-kit Boss-gated) — hardening is
not adoption, no push in this batch. Cautions Packet56 note
appended (tracker ended at Packet55; sourced from
PACKET-56-REPORT.md).

## Packet 58 batch H — exclusion constraint index closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting+57H-auto-named correct:
**EXCLUDE constraint backing indexes were untracked** (a 57H
documented residual). An unnamed exclusion index
(`m_id_excl`, multi-column `m_id_x_excl`, expression element
`m_expr_excl` — all measured in PostgreSQL 17.5) or a named one
(constraint name) squats `CREATE INDEX IF NOT EXISTS` exactly like
an auto-named sequence/unique — the creation is a NOTICE no-op —
yet replay skipped EXCLUDE elements entirely and registered the
squatted index live; the legit exclusion index was also invisible
(false-missing for a declared Gist index of its name). Exclusion
indexes are now replayed with exact shape (non-unique, access
method, key columns/opclass/collation, partial WHERE, deferrable)
from CREATE TABLE body elements and `ALTER TABLE ADD
[CONSTRAINT x] EXCLUDE` (no column form exists in PostgreSQL,
measured syntax error); duplicate identical unnamed exclusion in
one CREATE TABLE reuses one index, `ALTER ... ADD EXCLUDE` dedups
to `_excl1`, and drop-constraint/plain-drop-column lifecycle frees
the name (all measured). Residuals: ADD COLUMN IF NOT EXISTS on an
existing column (column existence untracked), LIKE INCLUDING
INDEXES auto indexes.

Trigger side, same form in real PostgreSQL: a unique index on
`updatedAt` created `IF NOT EXISTS` under an unnamed exclusion
index's name (`p58_squat_x_excl`) is planted per DB —
verify/preflight must stay clean (no unique exists), and the
identical statement after dropping the squatter table must block
exactly like the direct form.

Proof: planted tests 79 → 82 (drift 63 + verifier 19); the 3 new
58H tests failed before the fix and pass after. Real-repo
index-drift strict unchanged: backend 765 declared/1017 live,
platform 147/220, auth 24/35, same 3 allowlisted, remaining 0 (no
EXCLUDE constraint in migration history). Gate A full verify OK
all three DBs on fresh scratch catalogs (PGlite PG17.5; rows
backend 5,577 / platform 1,296 / auth 210): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9
exact intentional diffs. catalog self-diff OK. Trigger golden
279 → 294/294. `generate.py --check` OK (153/44/6),
drizzle-drift-check OK (315+78). `generate-diff` still exits
**3 NOT-READY** (journal + drizzle-kit Boss-gated) — hardening is
not adoption, no push in this batch. Cautions Packet57 note
appended (tracker ended at Packet56; sourced from
PACKET-57-REPORT.md).

## Packet 59 batch H — LIKE INCLUDING INDEXES copy closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting+57H-auto-named+58H-exclusion
correct: **`LIKE INCLUDING INDEXES`/`INCLUDING ALL` copies were
untracked** (a 58H documented residual). PostgreSQL copies every
source index/constraint under a NEW auto name on the new table
(plain/unique index `_idx`, unique constraint `_key`, PK `_pkey`,
exclusion `_excl`, expression element `_expr_idx`, same-column
dedup `_idx1`/`_idx2` — all measured in PostgreSQL 17.5), and
`INCLUDING IDENTITY`/`ALL` copies the identity sequence under the
new table's auto name (serial copies none, measured), yet replay
skipped LIKE elements entirely: a `CREATE INDEX IF NOT EXISTS`
squatted by a copy name registered live, and the legit copy was
invisible (false-missing). Copies are now replayed by cloning the
tracked source shape+kind exact (kind now recorded at every
registration: index/unique/pk/exclude), last INCLUDING/EXCLUDING
option wins (measured), plain LIKE / INCLUDING CONSTRAINTS copy no
indexes, dropped source indexes are not copied, and
away-schema/TEMP copies do not block public. Residuals: ADD COLUMN
IF NOT EXISTS on an existing column (column existence untracked),
unknown-column/unknown-owner source indexes under LIKE.

Trigger side, same form in real PostgreSQL: a unique index on
`updatedAt` created `IF NOT EXISTS` under a LIKE copy's name
(`p59_dst_x_idx`) is planted per DB — verify/preflight must stay
clean (no unique exists), and the identical statement after
dropping the copy/source tables must block exactly like the
direct form.

Proof: planted tests 82 → 85 (drift 66 + verifier 19); the 3 new
59H tests failed before the fix and pass after. Real-repo
index-drift strict unchanged: backend 765 declared/1017 live,
platform 147/220, auth 24/35, same 3 allowlisted, remaining 0 (no
LIKE INCLUDING INDEXES in migration history). Gate A full verify
OK all three DBs on fresh scratch catalogs (PGlite PG17.5; rows
backend 5,577 / platform 1,296 / auth 210): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9
exact intentional diffs. catalog self-diff OK. Trigger golden
294 → 309/309. `generate.py --check` OK (153/44/6),
drizzle-drift-check OK (317+78). `generate-diff` still exits
**3 NOT-READY** (journal + drizzle-kit Boss-gated) — hardening is
not adoption, no push in this batch. Cautions Packet58 note
appended (tracker ended at Packet57; sourced from
PACKET-58-REPORT.md).

## Packet 60 batch H — unnamed CREATE INDEX auto-name closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting+57H-auto-named+58H-exclusion
+59H-LIKE-copy correct: **unnamed `CREATE INDEX` auto-names were
untracked** (the 46H documented residual). PostgreSQL auto-names an
unnamed index `<table>_<cols>_idx` (unique too, expression element
`expr`, INCLUDE columns count in the name, same-column dedup
`_idx1`, pre-existing squatter shifts the name — all measured in
PostgreSQL 17.5), yet replay registered nothing: a
`CREATE INDEX IF NOT EXISTS` squatted by the auto name registered
live on the wrong column, and the legit unnamed index was invisible
(false-missing). Unnamed creations now register under the auto name
with exact shape/kind/owner (plain-vs-unique, partial WHERE, access
method all mismatch); away-schema unnamed indexes stay away and an
unqualified TEMP table's indexes stay in `pg_temp`. `IF NOT EXISTS`
without a name is a PostgreSQL syntax error (measured), so there is
no unnamed squat form. Residuals: ADD COLUMN IF NOT EXISTS on an
existing column (column existence untracked), unknown-column/
unknown-owner source indexes under LIKE, unnamed index with an
unproven key element (cannot be named, registers nothing).

Trigger side, same form in real PostgreSQL: a unique index on
`updatedAt` created `IF NOT EXISTS` under an unnamed index's auto
name (`p60_squat_x_idx`) is planted per DB — verify/preflight must
stay clean (no unique exists), and the identical statement after
dropping the squatter table must block exactly like the direct form.

Proof: planted tests 85 → 88 (drift 69 + verifier 19); the 3 new
60H tests failed before the fix and pass after. Real-repo
index-drift strict unchanged: backend 765 declared/1017 live,
platform 147/220, auth 24/35, same 3 allowlisted, remaining 0 (no
unnamed CREATE INDEX in migration history). Gate A full verify OK
all three DBs on fresh scratch catalogs (PGlite PG17.5; rows
backend 5,577 / platform 1,296 / auth 210): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9
exact intentional diffs. catalog self-diff OK. Trigger golden
309 → 324/324. `generate.py --check` OK (153/44/6),
drizzle-drift-check OK (319+78). `generate-diff` still exits
**3 NOT-READY** (journal + drizzle-kit Boss-gated) — hardening is
not adoption, no push in this batch. Cautions Packet59 note
appended (tracker ended at Packet58; sourced from
PACKET-59-REPORT.md).

## Packet 61 batch H — composite type relation closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting+57H-auto-named+58H-exclusion
+59H-LIKE-copy+60H-unnamed-auto-name correct: **composite type
relations were untracked**. `CREATE TYPE x AS (...)` owns a
pg_class relation (relkind `c`, measured in PostgreSQL 17.5 via
PGlite) and squats `CREATE INDEX/TABLE IF NOT EXISTS` exactly like
a table/view/sequence, yet replay registered the squatted creation
live (declared index passed, inline unique of a squatted table
passed); unnamed-index auto-names also dedup around it
(`m_x_idx1`, measured). Composite creations now enter `relations`;
DROP TYPE / ALTER TYPE RENAME TO / SET SCHEMA move the squat.
Enum/domain/range types own no relation (measured: the index
creation takes the name, auto-name does not dedup, enum+index
coexist and DROP TYPE of the enum leaves the index live) and never
register — no false-missing. Residuals: ADD COLUMN IF NOT EXISTS
on an existing column (column existence untracked), unknown-column/
unknown-owner source indexes under LIKE, unnamed index with an
unproven key element (cannot be named, registers nothing).

Trigger side, same form in real PostgreSQL: a unique index on
`updatedAt` created `IF NOT EXISTS` under a composite type's name
(`p61_squat_x_idx`) is planted per DB — verify/preflight must
stay clean (no unique exists), and the identical statement after
dropping the type must block exactly like the direct form.

Proof: planted tests 88 → 91 (drift 72 + verifier 19); the 3 new
61H tests failed before the fix and pass after. Real-repo
index-drift unchanged: backend 765 declared/1017 live,
platform 147/220, auth 24/35, same 3 allowlisted, remaining 0 (no
composite TYPE in migration history). Gate A full verify OK
all three DBs on fresh scratch catalogs (PGlite PG17.5; rows
backend 5,577 / platform 1,296 / auth 210): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9
exact intentional diffs. catalog self-diff OK. Trigger golden
324 → 339/339. `generate.py --check` OK (153/44/6),
drizzle-drift-check OK (321+78). `generate-diff` still exits
**3 NOT-READY** (journal + drizzle-kit Boss-gated) — hardening is
not adoption, no push in this batch. Cautions Packet60 note
appended (tracker ended at Packet59; sourced from
PACKET-60-REPORT.md).

## Packet 62 batch H — ALTER-added identity sequence closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting+57H-auto-named+58H-exclusion
+59H-LIKE-copy+60H-unnamed-auto-name+61H-composite-type correct:
**`ALTER TABLE ... ALTER COLUMN x ADD GENERATED ... AS IDENTITY`
sequences were untracked**. 57H tracked identity sequences from
CREATE TABLE / ADD COLUMN only, yet the ALTER form creates the same
auto-named `<table>_<col>_seq` relation (measured in PostgreSQL
17.5 via PGlite: dedup suffix around a squatter, sequence in the
table's schema / `pg_temp` for TEMP, DROP IDENTITY and DROP COLUMN
remove it, rename column/table keep the sequence name, SET SCHEMA
moves it with the table, LIKE INCLUDING IDENTITY copies it) and
squats `CREATE INDEX/TABLE IF NOT EXISTS` exactly like a serial
sequence, yet replay registered the squatted creation live.
ALTER-added identities now register through the same seqOwner path
(so LIKE copy, rename, set-schema, drop-column/table lifecycle all
apply); DROP IDENTITY removes only the identity sequence (a serial
sequence on the column stays, measured). `SET GENERATED` on an
existing identity creates no second sequence and a generated
`AS (...) STORED` column creates none (both measured) — neither
registers, no false-missing. Residuals: ADD COLUMN IF NOT EXISTS
on an existing column (column existence untracked), unknown-column/
unknown-owner source indexes under LIKE, unnamed index with an
unproven key element (cannot be named, registers nothing).

Trigger side, same form in real PostgreSQL: a unique index on
`updatedAt` created `IF NOT EXISTS` under an ALTER-added identity
sequence's name (`p62_squat_x_seq`) is planted per DB —
verify/preflight must stay clean (no unique exists), and the
identical statement after DROP IDENTITY must block exactly like
the direct form.

Proof: planted tests 91 → 94 (drift 75 + verifier 19); the 3 new
62H tests failed before the fix and pass after. Real-repo
index-drift unchanged: backend 765 declared/1017 live,
platform 147/220, auth 24/35, same 3 allowlisted, remaining 0 (no
ADD GENERATED in migration history). Gate A full verify OK
all three DBs on fresh scratch catalogs (PGlite PG17.5; rows
backend 5,577 / platform 1,296 / auth 210): backend 242/242
tables, 3093/3093 cols, indexes 775/775, FKs 298/298, CHECKs 6/6,
policies 240/240, enums 88/88; platform 65/65, 771/771, 155/155,
89/89, 3/3, 41/41; auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9
exact intentional diffs. catalog self-diff OK. Trigger golden
339 → 354/354. `generate.py --check` OK (153/44/6),
drizzle-drift-check OK (323+78). `generate-diff` still exits
**3 NOT-READY** (journal + drizzle-kit Boss-gated) — hardening is
not adoption, no push in this batch. Cautions Packet61 note
appended (tracker ended at Packet60; sourced from
PACKET-61-REPORT.md).

## Packet 63 batch H — ADD COLUMN IF NOT EXISTS existing-column closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting+57H-auto-named+58H-exclusion
+59H-LIKE-copy+60H-unnamed-auto-name+61H-composite-type
+62H-ALTER-identity correct: **`ADD COLUMN IF NOT EXISTS` on an
existing column was replayed as creating its objects** (the residual
documented since 57H). PostgreSQL makes it a NOTICE no-op — the
UNIQUE/PK in the column definition never exists, and no
serial/identity sequence is created — yet replay registered the
named/unnamed unique and PK live (declared unique passed) and the
phantom sequence squatted a later `CREATE INDEX IF NOT EXISTS`
(false-missing). Proven column existence is now tracked
(`<schema>.<table>` → column set) from CREATE TABLE body elements,
LIKE copies (LIKE always copies column definitions) and ADD COLUMN
actions; suppression only on proof — unknown columns (CTAS /
PARTITION OF / INHERITS parent / `ADD` without the COLUMN keyword /
fragment with no CREATE TABLE) register as before. Lifecycle:
drop-column heals, rename column/table, SET SCHEMA, schema
rename/drop, drop table/relation and DROP OWNED BY move or clear
proof; a squatted CREATE TABLE IF NOT EXISTS body proves nothing;
duplicate IF NOT EXISTS actions in one statement no-op after the
first, exactly like PostgreSQL; an unqualified TEMP table shadows
public for the check.

Trigger side, same form in real PostgreSQL: `ADD COLUMN
IF NOT EXISTS "updatedAt" timestamp(3) UNIQUE` on the existing
expected column is planted per DB — verify/preflight must stay
clean, and the direct `ADD CONSTRAINT ... UNIQUE ("updatedAt", …)`
on the same columns must block exactly like the direct form (the
identical ADD COLUMN form cannot be unsquatted without dropping
the expected column itself).

Proof: planted tests 94 → 97 (drift 78 + verifier 19); the 3 new
63H tests failed before the fix (run against the Packet-62 module)
and pass after. Real-repo index-drift strict unchanged: backend
765 declared/1017 live, platform 147/220, auth 24/35, same 3
allowlisted, remaining 0 (real `ADD COLUMN IF NOT EXISTS` uses add
genuinely new columns). Gate A full verify OK all three DBs on
fresh scratch catalogs (PGlite PG17.5; rows backend 5,577 /
platform 1,296 / auth 210): backend 242/242 tables, 3093/3093
cols, indexes 775/775, FKs 298/298, CHECKs 6/6, policies 240/240,
enums 88/88; platform 65/65, 771/771, 155/155, 89/89, 3/3, 41/41;
auth 12/12, 101/101, indexes 23/23, FKs 8/8, 9 exact intentional
diffs. catalog self-diff OK. Trigger golden 354 → 369/369.
`generate.py --check` OK (153/44/6), drizzle-drift-check OK
(325+78). `generate-diff` still exits **3 NOT-READY** (journal +
drizzle-kit Boss-gated) — hardening is not adoption, no push in
this batch. Cautions Packet62 note appended (tracker ended at
Packet61; sourced from PACKET-62-REPORT.md).

## Packet 64 batch H — ADD/DROP without COLUMN keyword closure (still NOT-READY)

One false-pass/false-missing class, name+owner+51H-shape+52H-semantics
+53H-opclass+54H-identity+55H-mutation+56H-squatting+57H-auto-named
+58H-exclusion+59H-LIKE-copy+60H-unnamed-auto-name+61H-composite-type
+62H-ALTER-identity+63H-existing-column correct: **the optional
COLUMN keyword was required by replay**. PostgreSQL accepts
`ADD [COLUMN] [IF NOT EXISTS] x ...` and `DROP [COLUMN] [IF EXISTS] x`
(measured in PGlite), yet the add-column-constraint, add-column-auto,
drop-column and drop-column-cascade scans all required `COLUMN`:
a legit `ADD y text UNIQUE` (named, unnamed, PK, multi-action,
quoted) was invisible (false-missing), its serial/identity sequence
never squatted a later `CREATE INDEX IF NOT EXISTS` (false-pass),
and `DROP x` / `DROP x CASCADE` left the dropped column's unique
live forever (false-pass) and never healed 63H proven-column
existence. The keyword is now optional in all four scans and in the
63H IF NOT EXISTS suppression test, so `ADD IF NOT EXISTS x text
UNIQUE` on a proven-existing column no-ops exactly like the COLUMN
spelling. Table-constraint and sub-action forms never match as a
column: lookaheads exclude ADD CONSTRAINT/UNIQUE/PRIMARY/EXCLUDE/
CHECK/FOREIGN/GENERATED (so `ALTER COLUMN id ADD GENERATED ...
AS IDENTITY` creates no phantom `m_generated_seq`) and DROP
CONSTRAINT/IDENTITY/DEFAULT/NOT/EXPRESSION/GENERATED — those words
are not valid unquoted column names (measured: `ADD unique text`,
`ADD check text`, `ADD constraint text` are syntax errors); quoted
keyword column names still match.

Trigger side, same form in real PostgreSQL: `ADD IF NOT EXISTS
"updatedAt" timestamp(3) UNIQUE` (no COLUMN keyword) on the existing
expected column is planted per DB — verify/preflight must stay
clean, and the direct `ADD CONSTRAINT ... UNIQUE ("updatedAt", …)`
on the same columns must block exactly like the direct form.

Proof: planted tests 97 → 100 (drift 81 + verifier 19); 2 of the 3
new 64H tests failed before the fix (run against the Packet-63
module; the IF NOT EXISTS suppression test passed trivially before
because the form was invisible, and now pins that registering it
does not break 63H suppression) and all pass after. Real-repo
index-drift strict unchanged: backend 765 declared/1017 live,
platform 147/220, auth 24/35, same 3 allowlisted, remaining 0 (no
keyword-less ADD/DROP column forms in real migration history).
Gate A full verify OK all three DBs on fresh scratch catalogs
(PGlite PG17.5; rows backend 5,577 / platform 1,296 / auth 210):
backend 242/242 tables, 3093/3093 cols, indexes 775/775, FKs
298/298, CHECKs 6/6, policies 240/240, enums 88/88; platform
65/65, 771/771, 155/155, 89/89, 3/3, 41/41; auth 12/12, 101/101,
indexes 23/23, FKs 8/8, 9 exact intentional diffs. catalog
self-diff OK. Trigger golden 369 → 384/384. `generate.py --check`
OK (153/44/6), drizzle-drift-check OK (327+78). `generate-diff`
still exits **3 NOT-READY** (journal + drizzle-kit Boss-gated) —
hardening is not adoption, no push in this batch. Cautions Packet63
note appended (tracker ended at Packet62; sourced from
PACKET-63-REPORT.md).

## Packet 65 batch H — SELECT INTO table-creation closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting+57H-auto-named+58H-exclusion
+59H-LIKE-copy+60H-unnamed-auto-name+61H-composite-type
+62H-ALTER-identity+63H-existing-column+64H-keyword-less-ADD/DROP
correct: **`SELECT ... INTO` table creation was invisible to replay**.
PostgreSQL `SELECT ... INTO [TEMP|UNLOGGED] [TABLE] x` creates a real
table (relkind `r`, measured PG17.5) and squats a later
`CREATE INDEX/TABLE IF NOT EXISTS x` exactly like `CREATE TABLE`
(NOTICE no-op, no index/constraint created), yet the create-relation
scans matched only `CREATE <relation>` forms: the squatted index
registered live and the declared index passed, and auto-names did
not dedup around the SELECT INTO table (measured: `ADD UNIQUE (x)`
after `SELECT ... INTO m_x_key` lands as `m_x_key1`). A SELECT INTO
scan now registers the table as a relation (bare / `TABLE` /
`UNLOGGED` / quoted / CTE / INTO-before-FROM forms; TEMP lands in
`pg_temp`, away-schema squats only its schema), reusing the existing
drop-table / rename-table / set-schema / drop-schema lifecycle, so
dropping, renaming or moving the squatter heals the identical
`IF NOT EXISTS` creation. Non-creation INTO forms never match:
`INSERT INTO ... SELECT` (no INTO after its SELECT), PL/pgSQL
`SELECT INTO <variable>` (dollar-quoted, stripped 45H — the real
history form), comment/string text, and a quoted `"into"` column /
`AS into` alias (no phantom relation named after the following
FROM). The SELECT INTO table's columns stay unproven (CTAS class,
63H suppression only on proof). Residual: `CREATE RECURSIVE VIEW`
squatter still untracked (measured relkind `v`, same squat).

Trigger side, same form in real PostgreSQL: `SELECT 1 AS x INTO
public.p65_squat_x_idx` squats `CREATE UNIQUE INDEX IF NOT EXISTS
p65_squat_x_idx ON <expected> ("updatedAt", …)` planted per DB —
verify/preflight must stay clean, and after dropping the table the
identical statement must block exactly like the direct form.

Proof: planted tests 100 → 103 (drift 84 + verifier 19); 2 of the 3
new 65H tests failed before the fix (run against the Packet-64
module; the non-creation-INTO test passed trivially before and now
pins that registering SELECT INTO creates no phantom squats) and all
pass after. Real-repo index-drift strict unchanged: backend
765 declared/1017 live, platform 147/220, auth 24/35, same 3
allowlisted, remaining 0 (no SELECT INTO table creation in real
migration history; PL/pgSQL SELECT INTO forms stay stripped).
Gate A full verify OK all three DBs on fresh scratch catalogs
(PGlite PG17.5; rows backend 5,577 / platform 1,296 / auth 210):
backend 242/242 tables, 3093/3093 cols, indexes 775/775, FKs
298/298, CHECKs 6/6, policies 240/240, enums 88/88; platform
65/65, 771/771, 155/155, 89/89, 3/3, 41/41; auth 12/12, 101/101,
indexes 23/23, FKs 8/8, 9 exact intentional diffs. catalog
self-diff OK. Trigger golden 384 → 399/399. `generate.py --check`
OK (153/44/6), drizzle-drift-check OK (329+78). `generate-diff`
still exits **3 NOT-READY** (journal + drizzle-kit Boss-gated) —
hardening is not adoption, no push in this batch. Cautions Packet64
note prep written to `CAUTIONS-APPEND-PACKET64-PREP.md` (tracker
lives outside the repo and ends at the Packet63 note; coordinator
appends at integration).

## Packet 66 batch H — CREATE RECURSIVE VIEW closure (still NOT-READY)

One false-pass class, name+owner+51H-shape+52H-semantics+53H-opclass
+54H-identity+55H-mutation+56H-squatting+57H-auto-named+58H-exclusion
+59H-LIKE-copy+60H-unnamed-auto-name+61H-composite-type
+62H-ALTER-identity+63H-existing-column+64H-keyword-less-ADD/DROP
+65H-SELECT-INTO correct: **`CREATE RECURSIVE VIEW` was invisible
to replay** (the Packet-65 documented residual). PostgreSQL
`CREATE [OR REPLACE] [TEMP] RECURSIVE VIEW x` creates a real view
(relkind `v`, measured PG17.5) and squats a later
`CREATE INDEX/TABLE IF NOT EXISTS x` exactly like `CREATE VIEW`
(NOTICE no-op, no index/constraint created), yet the create-relation
scan required `VIEW` immediately after `CREATE`/`OR REPLACE`/`TEMP`:
the squatted index registered live and the declared index passed,
auto-names did not dedup around the recursive view (measured:
`ADD UNIQUE (x)` after `CREATE RECURSIVE VIEW m_x_key` lands as
`m_x_key1`), and the adoption inventory under-counted views. The
view scan now accepts the optional `RECURSIVE` keyword in its
PostgreSQL position (bare / `OR REPLACE` / quoted / column-list
forms; TEMP lands in `pg_temp`, away-schema squats only its schema),
reusing the existing drop-view / rename-view / set-schema /
drop-schema lifecycle, so dropping, renaming or moving the squatter
heals the identical `IF NOT EXISTS` creation. Non-creation
RECURSIVE forms never match: `WITH RECURSIVE` queries (including
inside a plain view body), a quoted `"recursive"` view name (only
that name registers), and comment/string text. Residual:
`CREATE TABLE ... PARTITION OF` column proof still untracked
(CTAS class, 63H suppression only on proof).

Trigger side, same form in real PostgreSQL:
`CREATE RECURSIVE VIEW public.p66_squat_x_idx (x) AS SELECT 1
UNION ALL ...` squats `CREATE UNIQUE INDEX IF NOT EXISTS
p66_squat_x_idx ON <expected> ("updatedAt", …)` planted per DB —
verify/preflight must stay clean, and after dropping the view the
identical statement must block exactly like the direct form.

Proof: planted tests 103 → 106 (drift 87 + verifier 19); 2 of the 3
new 66H tests failed before the fix (run against the Packet-65
module; the non-creation-RECURSIVE test passed trivially before and
now pins that registering RECURSIVE VIEW creates no phantom squats)
and all pass after. Real-repo index-drift strict unchanged: backend
765 declared/1017 live, platform 147/220, auth 24/35, same 3
allowlisted, remaining 0 (no CREATE RECURSIVE VIEW in real
migration history). Gate A full verify OK all three DBs on fresh
scratch catalogs (PGlite PG17.5; rows backend 5,577 / platform
1,296 / auth 210): backend 242/242 tables, 3093/3093 cols, indexes
775/775, FKs 298/298, CHECKs 6/6, policies 240/240, enums 88/88;
platform 65/65, 771/771, 155/155, 89/89, 3/3, 41/41; auth 12/12,
101/101, indexes 23/23, FKs 8/8, 9 exact intentional diffs. catalog
self-diff OK. Trigger golden 399 → 414/414. `generate.py --check`
OK (153/44/6), drizzle-drift-check OK (331+78). `generate-diff`
still exits **3 NOT-READY** (journal + drizzle-kit Boss-gated) —
hardening is not adoption, no push in this batch. Cautions Packet65
note appended to `CAUTIONS-TRACKER.md` in the review folder
(sourced from PACKET-65-REPORT.md; that file only there).
