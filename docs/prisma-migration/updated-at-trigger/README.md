# DEC-5/6/7 updatedAt trigger — DDL prep (Packet 35 batch E)

**Prep only. Nothing here is applied, and nothing auto-applies.** Files live
under `docs/`, outside `apps/*/prisma/migrations/`, so `prisma migrate deploy`
never picks them up. Prisma remains DDL owner per DB; applying is a separate
Boss-approved per-DB sign-off, staging first, as its own migration packet
(single-DDL-owner rule). No flag, no live DDL in this packet.

## What / why

`@updatedAt` is Prisma client-side today: raw SQL and any writer that forgets
to stamp leaves `updatedAt` stale, and the inbox delta-sync cursor
(`updatedAt > cursor`) can miss rows. DEC-5/6/7 decided the end state: a DB
`BEFORE UPDATE` trigger on every `@updatedAt` column, `updateMany` stamped
too, `clock_timestamp()` (not transaction-start `now()`).

Generated from the Prisma schemas by `generate.py` (regenerate, never
hand-edit; `--check` fails on drift):

| App | Triggers | Columns |
|---|---|---|
| backend | 153 | 149 `updatedAt` + 4 `lastSeenAt`; 3 `timestamptz(6)` (security-event dailies) |
| platform-api | 44 | all `updatedAt` `timestamp(3)` |
| auth-service | 6 | all `updatedAt` `timestamp(3)` |

`TrackingContext` carries both `updatedAt` and `lastSeenAt` `@updatedAt`, so
it gets two triggers — same semantics Prisma applies today.

## Semantics (explicit-write audit, packet 4/5 + refreshed packet 35E)

```sql
IF NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt" THEN
  NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');  -- timestamp(3)
END IF;
```

- **Explicit values preserved exactly.** Prisma client stamps, Drizzle
  repositories' explicit `(now() AT TIME ZONE 'UTC')` (119 backend
  `*-drizzle*` files reference `updatedAt` today), backup-restore non-now
  values, and backfill scripts all keep their value; the trigger only fills
  in when the writer did not change the column. While Prisma is the writer
  the trigger is therefore a no-op — it becomes load-bearing for raw SQL /
  future Rust writers, which is the point.
- **INSERT untouched** (seed/fixture explicit values unaffected).
- **TZ correctness:** `timestamp(3)` columns store UTC wall time (Prisma
  convention). Bare `clock_timestamp()` returns `timestamptz`; assigning it
  to `timestamp` casts through the session `TimeZone` GUC and would shift
  the stored value on any non-UTC session. The generated expression pins
  `AT TIME ZONE 'UTC'`; `timestamptz(6)` columns use bare
  `clock_timestamp()`. Golden-proven under `SET TIME ZONE 'Asia/Dhaka'`.
- Known accepted edge: a writer explicitly setting `updatedAt` to exactly
  its old value gets re-stamped. No such writer was found in the audit;
  exceptions need proven harm (DEC-6).

## Files / apply order (when Boss signs per DB)

0. `preflight-<app>.sql` — read-only, one row (packet 37H): expected
   table/column/type presence, conflicting/unexpected `*_touch`
   triggers, conflicting touch functions, `blockers` total.
   `blockers=0` required before apply, after apply, and after
   rollback; `existing_expected_triggers` 0 → N → 0 across the cycle.
   A pre-existing `*_touch` object that is not exactly the generated
   shape is a blocker to adjudicate, never silently overwritten.
1. `<app>.sql` — functions (`touch_updated_at`, `touch_updated_at_tz`,
   `touch_last_seen_at`) + one `*_touch` trigger per column. Idempotent
   (`CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` + create);
   brief `ACCESS EXCLUSIVE` lock per table on trigger creation — off-peak.
2. `verify-<app>.sql` — read-only; `missing=0, extra=0` required.
3. `99-rollback-<app>.sql` — drops triggers then functions; restores exactly
   today's behaviour (no data change either way).

Apply per DB in this order of risk: staging backend → soak (DEC-27) →
staging platform/auth → production per DB with its own sign-off (DEC-30).
Do not bundle with composite-FK or flag flips in the same deploy — one
suspect per diff.

## Per-DB apply packet (prep, Boss sign-off per DB)

While Prisma is DDL owner, the apply vehicle is a **Prisma migration
file per DB** containing `<app>.sql` verbatim — not a manual psql
apply, which would leave migration history unaware of the triggers
(drift home decision, same class as composite-FK B1). Sequence per
DB, staging first, off-peak (brief `ACCESS EXCLUSIVE` per table):

1. `generate.py --check` clean at the exact head being applied
   (DEC-9: schema changed since generation = regenerate + re-golden).
2. Read-only `preflight-<app>.sql` on staging: `blockers=0`,
   `existing_expected_triggers=0`, record `run_as`/`server_version`.
3. Apply as its own migration packet — never bundled with
   composite-FK, flag flips, or Gate A adoption (one suspect per diff).
4. `verify-<app>.sql` `missing=0 extra=0` + preflight
   `existing=N blockers=0`; raw-SQL stamp spot-check on staging.
5. Soak (DEC-27) watching inbox delta-sync cursor and any
   explicit-write writer; rollback = `99-rollback-<app>.sql` as a
   forward migration, rehearsed on staging before production.
6. Production repeats 1–5 with its own sign-off (DEC-30), order
   backend → platform → auth. Platform apply additionally waits on
   the 55P04 history adjudication only if a from-empty rebuild is in
   scope; the trigger DDL itself is independent.

## Proof (packet 35E, scratch only)

`golden35e.mts` (prisma-migration review folder): real migration history
applied from empty in scratch PostgreSQL (PGlite 17.5 + pg_trgm), trigger
SQL applied, verify 0/0 all three apps, raw UPDATE stamps UTC wall time
under session TZ Asia/Dhaka, explicit value preserved, multi-row update
stamps every row, `timestamptz` column stamped, rollback clean — 13/13.
Scratch proof is not staging proof; staging catalog + soak evidence still
owed before any production apply.

## Proof update (packet 37H, scratch only)

In-repo golden now: `node docs/prisma-migration/updated-at-trigger/golden.mjs`
(embedded PGlite PostgreSQL, exit 3 NOT-READY if unresolvable) —
**44/44 pass**: per DB preflight/apply/verify/idempotent re-apply/
rollback/re-apply, planted rogue `*_touch` trigger and conflicting
function both block preflight, backend INSERT-untouched, TZ
Asia/Dhaka UTC stamp, explicit + equal-old edge, multi-row, same-tx
`clock_timestamp()` advance, `timestamptz(6)`, TrackingContext
`lastSeenAt`, platform/auth raw+explicit behaviour, auth nullable
`organizationRole.updatedAt` NULL semantics. Platform history still
53/54 with the sole 55P04 failure asserted exact. Scratch proof is
not staging proof; per-DB sign-off above still owed.

## Proof update (packet 38H, scratch only)

Golden re-run at head `f3c8b78c` first failed 42/44: platform history
now applies **55/55 in stop mode** (packet-37E enum-only migration
`20261214115900` landed after the 37H golden; `20261214120000` no
longer raises 55P04 from empty), so the golden's continue-mode
53-applied expectation was stale. Expectations corrected to exact
55/55, and planted rogue-trigger/conflicting-function preflight
blockers now run on **all three DBs** (was backend only) —
**50/50 pass**. `generate.py --check` clean (153/44/6). Scratch proof
is not staging proof; per-DB sign-off above still owed, no live DDL.

## Proof update (packet 41H, scratch only)

`verify-<app>.sql` is now shape-exact (expected function, BEFORE
UPDATE FOR EACH ROW, enabled) — name-only verify previously passed a
disabled or wrong-function `*_touch` trigger. Golden expanded
50 → **62/62 pass**: planted disabled trigger fails verify on all
three DBs (+ re-enable clean), planted wrong-function trigger fails
backend verify (+ restore clean), backend UPSERT DO UPDATE stamps,
no-op UPDATE stamps (pinned delta-sync semantics), and app-role
(`ecomate_app`, FORCE RLS) own-tenant UPDATE stamps while
cross-tenant GUC updates 0 rows with stamp untouched.
`generate.py --check` clean (153/44/6); only `verify-*.sql` changed.
Scratch proof is not staging proof; per-DB sign-off still owed,
no live DDL, no push in this batch.

## Proof update (packet 42H, scratch only)

Verify/preflight shape hardened in `generate.py` (only `verify-*.sql`
+ `preflight-*.sql` regenerated; apply/rollback SQL unchanged):
BEFORE UPDATE + enabled + expected function name was not enough — an
`UPDATE OF <col>` trigger (`tgattr`), a `WHEN`-conditional trigger
(`tgqual`), a same-named function in another schema, and a same-named
public function whose body mentions `clock_timestamp()` but never
stamps all passed verify 0/0 and preflight blockers=0. Shape now also
requires empty `tgattr`, `tgqual IS NULL`, function in `public`, and
exact generated `prosrc` + plpgsql + non-secdef + pinned search_path.
Golden expanded 62 → **81/81 pass**: the four planted shapes each fail
verify and block preflight on backend (+ restore clean), backend
MERGE matched-update stamps and UPSERT explicit value preserved,
platform TZ Asia/Dhaka UTC stamp + UPSERT + no-op stamps, auth
explicit preserved + UPSERT stamp. `generate.py --check` clean
(153/44/6). Scratch proof is not staging proof; per-DB sign-off still
owed, no live DDL, no push in this batch.

## Proof update (packet 43H, scratch only)

Verify/preflight hardened again in `generate.py` (only `verify-*.sql`
+ `preflight-*.sql` regenerated; apply/rollback SQL unchanged):
trigger arguments (`tgnargs`), constraint triggers, a `proconfig`
that merely contains the pinned search_path (extra schema appended /
extra SET clause — the old `LIKE` passed both), and non-default
function volatility/parallel/leakproof/strict all passed before;
`proconfig` is now exact array equality (owner/ACL deliberately not
pinned — staging migration owner is Boss-side truth). Verify/
preflight also inspected only `*_touch` triggers before: any other
BEFORE UPDATE row trigger on an expected table (e.g. `zzz_reset`
restoring `OLD.updatedAt` after the touch fires) and any rewrite
rule on an expected table now fail/block, with the one known
legitimate shape (`tenant_id_guard` → `public.enforce_tenant_id`)
allowlisted exactly. Golden expanded 81 → **104/104 pass**: six new
planted shapes each fail verify + block preflight (+ restore clean),
backend replica-mode UPDATE preserves the source stamp (pinned
logical-replication edge), platform MERGE + UPSERT-explicit, auth
MERGE + no-op. `generate.py --check` clean (153/44/6). Scratch proof
is not staging proof; per-DB sign-off still owed, no live DDL, no
push in this batch.

## Proof update (packet 44H, scratch only)

Verify/preflight hardened again in `generate.py` (only `verify-*.sql`
+ `preflight-*.sql` regenerated; apply/rollback SQL unchanged):
verify/preflight inspected only BEFORE UPDATE row triggers on
expected tables before, so a BEFORE INSERT trigger rewriting
`NEW.updatedAt`, an AFTER UPDATE statement trigger, a BEFORE DELETE
or constraint trigger, any event trigger, and a generated/identity
expected column all passed while defeating or breaking the stamp.
Actual now covers ANY non-internal trigger on an expected table
(plus `*_touch` anywhere in public); widening measured exactly two
legitimate history triggers — the Order status-transition writers
(AFTER INSERT, AFTER UPDATE OF `statusId`) — allowlisted by exact
shape like `tenant_id_guard`, nothing else. Event triggers and
generated/identity expected columns count in verify `extra` and
preflight `blockers` (`unexpected_event_triggers`,
`generated_columns`). Golden expanded 104 → **126/126 pass**: five
new planted trigger shapes + generated column each fail verify +
block preflight (+ restore clean), backend ON CONFLICT DO NOTHING
preserves row+stamp, platform replica-mode preserve, auth TZ stamp
+ explicit NULL-to-NULL re-stamp pin. `generate.py --check` clean
(153/44/6). Scratch proof is not staging proof; per-DB sign-off
still owed, no live DDL, no push in this batch.

## Proof update (packet 45H, scratch only)

Verify/preflight hardened again in `generate.py` (only `verify-*.sql`
+ `preflight-*.sql` regenerated; apply/rollback SQL byte-identical):
the allowlisted guard/writer triggers were matched by name only, so
replacing `enforce_tenant_id`'s body (tenant check gone, `updatedAt`
resettable) or `order_status_transition_writer`'s body passed verify
0/0 and preflight blockers=0 — bodies are now pinned by
`md5(prosrc)` measured from migration history plus plpgsql /
non-secdef / volatile / no proconfig (a differing staging body blocks
preflight for adjudication). Verify also inspected triggers only:
dropping/renaming/retyping the expected column or planting a
`DEFAULT` left verify 0/0 while stamped UPDATEs error or INSERT
semantics change — verify expected now carries type + default
(`@default(now())` columns accept `CURRENT_TIMESTAMP`/`now()`,
measured 4 backend; all others must have no default) and extra
counts column-shape mismatches; preflight gains `default_mismatches`
in blockers. Golden expanded 126 → **143/143 pass**: guard + writer
body replacement each fail verify + block preflight (+ restore
clean), backend DEFAULT plant + dropped-column plant each fail
verify + block preflight (+ restore clean; the 44H generated-column
restore no longer leaves a `DEFAULT CURRENT_TIMESTAMP` behind),
platform/auth DEFAULT plants, backend CTE-UPDATE / platform
UPDATE..RETURNING / auth UPDATE..FROM stamp pins.
`generate.py --check` clean (153/44/6). Scratch proof is not staging
proof; per-DB sign-off still owed, no live DDL, no push in this
batch.

## Proof update (packet 46H, scratch only)

Verify/preflight hardened again in `generate.py` (only `verify-*.sql`
+ `preflight-*.sql` regenerated; apply/rollback SQL byte-identical):
expected-column nullability was unpinned (dropping `NOT NULL`, or
adding it to the one nullable `@updatedAt`, passed both while
changing INSERT/UPDATE semantics) — expected now carries
`expected_notnull`, preflight gains `notnull_mismatches` in blockers.
Touch-function signature was unpinned: a same-name rogue function
(`touch_updated_at(int)` RETURNS void — a RETURNS trigger overload
cannot take arguments in PG) passed verify (only the trigger's own
function was inspected) and preflight; shape now pins
`prorettype=trigger`, empty `proargtypes`, `prokind='f'` for touch
and allowlisted guard/writer functions, and verify `extra` counts
any public touch-named function that is not exactly the generated
signature+shape. Golden expanded 143 → **157/157 pass**: backend
NOT NULL drop + touch overload plants each fail verify + block
preflight (+ restore clean), platform/auth NOT NULL drop plants,
backend INSERT..SELECT untouched, platform equal-old re-stamp +
UPDATE..FROM, auth equal-old re-stamp + CTE UPDATE.
`generate.py --check` clean (153/44/6). Scratch proof is not staging
proof; per-DB sign-off still owed, no live DDL, no push in this
batch.

## Proof update (packet 47H, scratch only)

Verify/preflight hardened again in `generate.py` (only `verify-*.sql`
+ `preflight-*.sql` regenerated; apply/rollback SQL byte-identical):
allowlisted guard/writer functions now pin parallel/leakproof/strict
like the touch shape did, and expected-table column-shape joins pin
`relkind IN ('r','p')` (a view carrying the expected name/column
passed column-shape before). The generator parser strips `/* */`
and `//` comments and honours `@ignore`/`@@ignore` (a commented
`@updatedAt` field generated a trigger for a nonexistent column, a
commented `@@map` renamed the table), rejects `@updatedAt` on a
non-DateTime line, and rejects duplicate table.column rows. Golden
expanded 157 → **174/174 pass**: planted ENABLE REPLICA TRIGGER
(normal updates silently stop stamping) and expected-column type
widening `timestamp(3)`→`(6)` each fail verify + block preflight
(+ restore clean), backend updatable-view / FK ON UPDATE CASCADE /
tenant-guard-rewrite / savepoint-rollback stamp pins, platform
multi-row / DO NOTHING / INSERT..SELECT, auth replica-mode /
DO NOTHING / UPDATE..RETURNING / explicit DEFAULT-null.
`generate.py --check` clean (153/44/6). Scratch proof is not staging
proof; per-DB sign-off still owed, no live DDL, no push in this
batch.

## Proof update (packet 48H, scratch only)

Verify/preflight widened again in `generate.py` (only `verify-*.sql`
+ `preflight-*.sql` regenerated; apply/rollback SQL byte-identical):
actual previously covered only public expected tables (plus `*_touch`
anywhere in public), so a rogue trigger on a non-expected table or
in another schema whose function UPDATEs an expected table resetting
`updatedAt` was invisible; rewrite rules were likewise expected-table
only. Actual now covers every non-internal trigger in every schema
and every non-system rewrite rule, with expected/guard matching
pinned to `public` explicitly (an other-schema table with the
expected name cannot satisfy missing). Measured history fits exactly:
backend 242 triggers = 240 `tenant_id_guard` + 2 Order writers, all
exact-shape allowlisted; platform/auth 0. Golden expanded
174 → **189/189 pass**: planted cross-table and other-schema rogue
triggers each fail verify + block preflight (+ restore clean),
backend FK ON DELETE SET NULL cascade / MERGE not-matched INSERT
untouched / UPSERT DO UPDATE WHERE-false pinned semantics (SET
skipped but BEFORE UPDATE trigger still fires and its stamp
persists — measured, not assumed), platform CTE / updatable-view /
savepoint-rollback, auth multi-row / INSERT..SELECT / updatable-view.
`generate.py --check` clean (153/44/6). Scratch proof is not staging
proof; per-DB sign-off still owed, no live DDL, no push in this
batch.

## Proof update (packet 49H, scratch only)

Verify/preflight widened again in `generate.py` (only `verify-*.sql`
+ `preflight-*.sql` regenerated; apply/rollback SQL byte-identical):
legacy-inheritance children of expected tables (rows updated
through the parent do not fire the parent row trigger — measured
scratch PG17.5, stamp stayed at the seed value; partition children
excluded, trigger is cloned there), CHECK constraints referencing
the expected column (a `NOT VALID` check makes every stamped UPDATE
error; history carries none on an expected column), policies on
expected tables other than the exact `tenant_isolation` shape
(history uniform 240/240 backend, 0 platform/auth), and
guard/writer function overloads (touch overloads counted since 46H,
these were invisible) now count as extra/blockers. Golden expanded
189 → **213/213 pass**: planted inheritance child / CHECK on
`updatedAt` / restrictive policy / guard overload each fail verify
+ block preflight (+ restore clean) on backend, inheritance + CHECK
plants on platform, inheritance plant on auth, and cursor
`WHERE CURRENT OF` + `MERGE WHEN NOT MATCHED BY SOURCE` UPDATE
stamps on all three DBs. `generate.py --check` clean (153/44/6).
Scratch proof is not staging proof; per-DB sign-off still owed, no
live DDL, no push in this batch.
