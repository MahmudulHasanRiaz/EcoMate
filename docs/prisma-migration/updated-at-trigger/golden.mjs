#!/usr/bin/env node
// DEC-5/6/7 updatedAt trigger golden — embedded PostgreSQL (packet 37H).
//
// Scratch only: applies each app's real Prisma migration history from
// empty into PGlite (real PostgreSQL WASM + pg_trgm), then the prep DDL
// in this folder. No live DB, no flag, nothing auto-applies. Exit 3
// NOT-READY if @electric-sql/pglite is not resolvable — never fake-pass.
//
// Run: node docs/prisma-migration/updated-at-trigger/golden.mjs
//      [--pglite=<path-to-@electric-sql/pglite/dist/index.js>]
//
// Per DB: preflight blockers=0 pre-apply -> apply -> verify 0/0 ->
// preflight existing=N blockers=0 -> idempotent re-apply -> behaviour
// (raw stamp / explicit preserved / multi-row / TZ / timestamptz /
// lastSeenAt / nullable / same-tx clock_timestamp) -> rollback ->
// verify missing=N extra=0 -> planted rogue trigger/function must make
// preflight block -> re-apply after rollback -> final rollback.
// Packet 41H: verify-*.sql is shape-exact (function/BEFORE UPDATE/
// enabled), planted disabled-trigger per DB must fail verify; backend
// behaviour adds UPSERT DO UPDATE stamp, no-op UPDATE stamp, and
// app-role (ecomate_app, FORCE RLS) own-tenant stamp + cross-tenant
// 0-row update. Wrong-function trigger planted on backend post-reapply.
// Packet 42H: verify/preflight shape hardened -- planted UPDATE OF
// column-list, WHEN-conditional, wrong-schema-function and
// wrong-body-function triggers must fail both (all passed before);
// behaviour adds MERGE + UPSERT-explicit (backend), TZ/UPSERT/no-op
// (platform), explicit/UPSERT (auth).
// Packet 66H: same squat form with a CREATE RECURSIVE VIEW as
// the squatter (CREATE RECURSIVE VIEW public.p66_squat_x_idx (x)
// AS SELECT 1 UNION ALL ... creates a real view, relkind v):
// CREATE UNIQUE INDEX IF NOT EXISTS under that name is a NOTICE
// no-op -- verify/preflight must stay clean, and after dropping
// the view the identical statement must block exactly like the
// direct form. Planted per DB.
// Packet 65H: same squat form with a SELECT INTO table as the
// squatter (SELECT 1 AS x INTO public.p65_squat_x_idx creates a
// real table): CREATE UNIQUE INDEX IF NOT EXISTS under that name
// is a NOTICE no-op -- verify/preflight must stay clean, and
// after dropping the table the identical statement must block
// exactly like the direct form. Planted per DB.
// Packet 64H: same plant spelled without the optional COLUMN
// keyword (ADD IF NOT EXISTS "updatedAt" ... UNIQUE) -- also a
// NOTICE no-op in PostgreSQL; verify/preflight stay clean and
// the direct ADD CONSTRAINT form blocks. Planted per DB.
// Packet 63H: ADD COLUMN IF NOT EXISTS on the existing expected
// column with a UNIQUE in its definition is a NOTICE no-op --
// verify/preflight must stay clean; the direct ADD CONSTRAINT
// unique on the same columns must block exactly like the direct
// form (the identical ADD COLUMN form cannot be unsquatted
// without dropping the expected column itself). Planted per DB.
// Packet 62H: same squat form with an ALTER-added IDENTITY
// sequence as the squatter (ALTER TABLE p62_squat ALTER COLUMN x
// ADD GENERATED ALWAYS AS IDENTITY creates p62_squat_x_seq):
// CREATE UNIQUE INDEX IF NOT EXISTS under that name is a NOTICE
// no-op -- verify/preflight must stay clean, and after DROP
// IDENTITY the identical statement must block exactly like the
// direct form. Planted per DB.
// Packet 61H: same squat form with a COMPOSITE TYPE as the
// squatter (CREATE TYPE p61_squat_x_idx AS (...), relkind c):
// CREATE UNIQUE INDEX IF NOT EXISTS under that name is a NOTICE
// no-op -- verify/preflight must stay clean, and after dropping
// the type the identical statement must block exactly like the
// direct form. Planted per DB.
// Packet 60H: same squat form with an UNNAMED CREATE INDEX as the
// squatter (auto-named p60_squat_x_idx): CREATE UNIQUE INDEX
// IF NOT EXISTS under that name is a NOTICE no-op --
// verify/preflight must stay clean, and after dropping the squatter
// table the identical statement must block exactly like the direct
// form. Planted per DB.
// Packet 59H: same squat form with a LIKE INCLUDING INDEXES copy
// as the squatter (copy auto-named p59_dst_x_idx on the new table):
// CREATE UNIQUE INDEX IF NOT EXISTS under that name is a NOTICE
// no-op -- verify/preflight must stay clean, and after dropping
// the copy/source tables the identical statement must block
// exactly like the direct form. Planted per DB.
// Packet 58H: same squat form with an EXCLUDE constraint backing
// index as the squatter (unnamed exclusion creates p58_squat_x_excl):
// CREATE UNIQUE INDEX IF NOT EXISTS under that name is a NOTICE
// no-op -- verify/preflight must stay clean, and after dropping the
// squatter table (exclusion index drops with it) the identical
// statement must block exactly like the direct form. Planted per DB.
// Packet 57H: same squat form with an AUTO-NAMED sequence as the
// squatter (serial column creates p57_squat_id_seq): CREATE UNIQUE
// INDEX IF NOT EXISTS under that name is a NOTICE no-op --
// verify/preflight must stay clean, and after dropping the owning
// table (sequence drops with it) the identical statement must
// block exactly like the direct form. Planted per DB.
// Packet 56H: CREATE UNIQUE INDEX IF NOT EXISTS on the expected
// column squatted by an existing table of the same name is a
// PostgreSQL NOTICE no-op -- verify/preflight must stay clean
// (no unique exists), and the same statement after dropping the
// squatter must block exactly like the direct form. Planted per DB.
// Packet 55H: unique constraint on the expected column created by
// USING INDEX adoption (index renamed to the constraint) planted
// per DB -- catalog counting must see it exactly once, like the
// direct unique-index/constraint forms (52H/54H).
// Packet 54H: expression EXCLUDE constraint on the expected column
// (conkey {0}, backing index indisunique=false/indisexclusion=true)
// escaped the 52H unique count -- identical stamps collide yet
// verify/preflight passed. Planted per DB in empty-range form:
// existing rows share/near-share stamps, so a +window form cannot
// even be created on them -- the collision itself (scratch probe
// with +1s: stamped UPDATE violates the constraint). Counting is
// shape-based/adjudicate-first, like a partial unique WHERE false.
// Packet 52H: verify/preflight also count unique/exclusion/PK
// constraints + unique indexes and FKs referencing the expected
// column -- a UNIQUE on updatedAt or an FK from/to it makes stamped
// UPDATEs collide/violate, yet both passed. Planted per DB
// (backend unique index + FK, platform unique index, auth FK).
// Packet 51H: verify/preflight also count RLS activation mismatch
// on expected tables -- DISABLE / NO FORCE with the exact
// tenant_isolation policy still present (policy inactive, owner
// bypass) and ENABLE with no policy at all (deny-all, stamped
// UPDATEs affect 0 rows); policy shape alone passed all three.
// Planted per DB (backend disable+no-force, platform/auth enable).
// Packet 49H: verify/preflight also count legacy-inheritance
// children of expected tables (parent updates do not fire the
// parent row trigger for child rows -- measured), CHECK constraints
// referencing the expected column, policies on expected tables
// other than the exact tenant_isolation shape, and guard/writer
// function overloads (all invisible before); behaviour adds cursor
// WHERE CURRENT OF + MERGE WHEN NOT MATCHED BY SOURCE stamps
// (backend/platform/auth).
// Packet 48H: verify/preflight actual covers EVERY non-internal
// trigger in every schema (a rogue trigger on a non-expected table
// or in another schema resetting updatedAt was invisible), expected
// matching pinned to public; planted cross-table + other-schema
// rogue triggers; behaviour adds FK SET NULL cascade, MERGE
// not-matched INSERT, UPSERT WHERE-false (backend), CTE/view/
// savepoint (platform), multi-row/INSERT..SELECT/view (auth).
// Packet 47H: guard-function parallel/leakproof/strict shape pinned
// (touch shape had it, guard allowlist did not), expected-table
// relkind pinned (a view carrying the expected name/column passed
// column-shape), generator ignores comment/@ignore declarations;
// planted ENABLE REPLICA TRIGGER (normal updates stop stamping) and
// expected-column type widening; behaviour adds updatable-view,
// FK-cascade, guard-rewrite and savepoint-rollback stamps
// (backend), multi-row/DO NOTHING/INSERT..SELECT (platform),
// replica/DO NOTHING/RETURNING/DEFAULT-null (auth).
// Packet 46H: planted NOT NULL drop on expected column (nullability
// was unpinned) and touch-function overload (signature unpinned --
// verify inspected only the trigger's function); behaviour adds
// INSERT..SELECT untouched (backend), equal-old re-stamp +
// UPDATE..FROM (platform), equal-old re-stamp + CTE UPDATE (auth).
// Packet 45H: planted guard/writer function-body replacement (name-
// only allowlist passed it), planted DEFAULT / dropped expected
// column (verify inspected triggers only), per-DB default plants;
// behaviour adds CTE-UPDATE (backend), UPDATE..RETURNING (platform),
// UPDATE..FROM (auth) stamp pins.
// Packet 44H: planted BEFORE INSERT / AFTER statement / BEFORE DELETE /
// constraint triggers on an expected table, an event trigger and a
// generated expected column must fail verify + block preflight (all
// passed before; only BEFORE UPDATE row triggers were inspected).
// Behaviour adds ON CONFLICT DO NOTHING preserve (backend), replica-
// mode preserve (platform), TZ stamp + explicit NULL-to-NULL re-stamp
// pin (auth).
// Packet 43H: planted trigger-args, proconfig-superset (extra
// search_path schema / extra SET clause -- LIKE passed both),
// IMMUTABLE function, non-touch BEFORE UPDATE zzz_reset trigger and
// rewrite rule on an expected table must fail verify + block
// preflight (all passed before; only *_touch was inspected, with
// tenant_id_guard exact-shape allowlisted). Behaviour adds replica-
// mode preserved stamp (backend), MERGE + UPSERT-explicit (platform),
// MERGE + no-op (auth).
// Packet 38H: platform history now applies 55/55 in stop mode — the
// packet-37E enum-only migration (20261214115900) landed after the
// 37H golden was written, so 20261214120000 no longer raises 55P04
// from empty. Expectations below are exact, not continue-mode.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass += 1; console.log('PASS', name); }
  else { fail += 1; console.log('FAIL', name, JSON.stringify(extra)?.slice(0, 300)); }
};

async function loadPglite() {
  const arg = process.argv.find((a) => a.startsWith('--pglite='));
  const candidates = arg
    ? [arg.slice(9)]
    : [
        join(ROOT, 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js'),
        '@electric-sql/pglite',
      ];
  for (const candidate of candidates) {
    try {
      const spec = candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate;
      const { PGlite } = await import(spec);
      let pgTrgm;
      try {
        const contrib = candidate.startsWith('/')
          ? pathToFileURL(candidate.replace(/dist\/index\.js$/, 'dist/contrib/pg_trgm.js')).href
          : '@electric-sql/pglite/contrib/pg_trgm';
        ({ pg_trgm: pgTrgm } = await import(contrib));
      } catch { pgTrgm = undefined; }
      return { PGlite, pgTrgm };
    } catch { /* try next */ }
  }
  return null;
}

const loaded = await loadPglite();
if (!loaded) {
  console.log('golden: NOT-READY @electric-sql/pglite not resolvable; pass --pglite=<path>');
  process.exit(3);
}
const { PGlite, pgTrgm } = loaded;

async function scratch(app, continueOnError) {
  const db = new PGlite(pgTrgm ? { extensions: { pg_trgm: pgTrgm } } : {});
  for (const role of ['ecomate_tenant_app', 'ecomate_app', 'ecomate_platform_app', 'auth_app', 'app']) {
    await db.exec(`CREATE ROLE ${role} LOGIN NOBYPASSRLS`);
  }
  const migDir = join(ROOT, 'apps', app, 'prisma', 'migrations');
  let applied = 0;
  const failures = [];
  for (const dir of readdirSync(migDir).sort()) {
    const file = join(migDir, dir, 'migration.sql');
    if (!existsSync(file)) continue;
    try { await db.exec(readFileSync(file, 'utf8')); applied += 1; }
    catch (err) {
      failures.push({ name: dir, code: err?.code ?? null });
      try { await db.exec('ROLLBACK'); } catch { /* clean */ }
      if (!continueOnError) break;
    }
  }
  return { db, applied, failures };
}

const sql = (name) => readFileSync(join(HERE, name), 'utf8');
const one = async (db, query, params) => (await db.query(query, params)).rows[0];

async function generic(app, { continueOnError, expectApplied, expectFailures, triggers, functions, behaviour, sample }) {
  const { db, applied, failures } = await scratch(app, continueOnError);
  ok(`${app} migrations applied=${expectApplied}`, applied === expectApplied, { applied, failures });
  ok(`${app} migration failures exact`, JSON.stringify(failures) === JSON.stringify(expectFailures), failures);

  const pre = await one(db, sql(`preflight-${app}.sql`));
  ok(`${app} preflight pre-apply blockers=0 existing=0`,
    Number(pre.blockers) === 0 && Number(pre.existing_expected_triggers) === 0
      && Number(pre.missing_columns) === 0 && Number(pre.type_mismatches) === 0, pre);

  await db.exec(sql(`${app}.sql`));
  const verify = await one(db, sql(`verify-${app}.sql`));
  ok(`${app} verify missing=0 extra=0`, Number(verify.missing) === 0 && Number(verify.extra) === 0, verify);
  const post = await one(db, sql(`preflight-${app}.sql`));
  ok(`${app} preflight post-apply blockers=0 existing=${triggers} functions=${functions}`,
    Number(post.blockers) === 0 && Number(post.existing_expected_triggers) === triggers
      && Number(post.functions_present) === functions, post);

  await db.exec(sql(`${app}.sql`)); // idempotent re-apply
  const verify2 = await one(db, sql(`verify-${app}.sql`));
  ok(`${app} idempotent re-apply verify 0/0`,
    Number(verify2.missing) === 0 && Number(verify2.extra) === 0, verify2);

  // 41H planted: a DISABLED expected trigger must fail shape-exact
  // verify (name-only verify passed it before), then re-enable clean.
  if (sample) {
    await db.exec(`ALTER TABLE public.${sample.table} DISABLE TRIGGER ${sample.trigger}`);
    const disabled = await one(db, sql(`verify-${app}.sql`));
    ok(`${app} verify planted disabled trigger fails (missing>=1 extra>=1)`,
      Number(disabled.missing) >= 1 && Number(disabled.extra) >= 1, disabled);
    await db.exec(`ALTER TABLE public.${sample.table} ENABLE TRIGGER ${sample.trigger}`);
    const reenabled = await one(db, sql(`verify-${app}.sql`));
    ok(`${app} verify clean after re-enable`,
      Number(reenabled.missing) === 0 && Number(reenabled.extra) === 0, reenabled);
  }

  if (behaviour) await behaviour(db);

  await db.exec(sql(`99-rollback-${app}.sql`));
  const verifyRb = await one(db, sql(`verify-${app}.sql`));
  ok(`${app} rollback verify missing=${triggers} extra=0`,
    Number(verifyRb.missing) === triggers && Number(verifyRb.extra) === 0, verifyRb);
  const preRb = await one(db, sql(`preflight-${app}.sql`));
  ok(`${app} preflight post-rollback blockers=0 existing=0 functions=0`,
    Number(preRb.blockers) === 0 && Number(preRb.existing_expected_triggers) === 0
      && Number(preRb.functions_present) === 0, preRb);
  return db;
}

const T = '11111111-2222-4333-8444-555555555555';

/** Planted preflight blockers per DB (packet 38H: all three, not just backend). */
async function plantedBlockers(db, app, table) {
  await db.exec(`CREATE FUNCTION public.rogue_touch() RETURNS trigger LANGUAGE plpgsql
                 AS $$ BEGIN RETURN NEW; END; $$;
                 CREATE TRIGGER rogue_touch BEFORE UPDATE ON public.${table}
                 FOR EACH ROW EXECUTE FUNCTION public.rogue_touch();`);
  const rogue = await one(db, sql(`preflight-${app}.sql`));
  ok(`${app} preflight planted rogue *_touch trigger blocks`,
    Number(rogue.unexpected_touch_triggers) === 1 && Number(rogue.blockers) >= 1, rogue);
  await db.exec(`DROP TRIGGER rogue_touch ON public.${table};
                 DROP FUNCTION public.rogue_touch();`);
  await db.exec(`CREATE FUNCTION public.touch_updated_at() RETURNS trigger LANGUAGE plpgsql
                 AS $$ BEGIN RETURN NEW; END; $$;`);
  const conflict = await one(db, sql(`preflight-${app}.sql`));
  ok(`${app} preflight planted conflicting touch function blocks`,
    Number(conflict.conflicting_functions) === 1 && Number(conflict.blockers) >= 1, conflict);
  await db.exec(`DROP FUNCTION public.touch_updated_at();`);
  const clean = await one(db, sql(`preflight-${app}.sql`));
  ok(`${app} preflight clean after planted blockers removed`,
    Number(clean.blockers) === 0, clean);
}

// --- backend: 153 triggers, 3 functions -----------------------------------
{
  const db = await generic('backend', {
    continueOnError: false, expectApplied: 66, expectFailures: [],
    triggers: 153, functions: 3,
    sample: { table: '"Department"', trigger: 'updated_at_touch' },
    behaviour: async (db) => {
      await db.query(`SELECT set_config('app.tenant_id', $1, false)`, [T]);
      await db.query(
        `INSERT INTO "Department"(tenant_id,id,name,slug,"updatedAt") VALUES
         ($1,'d1','A','a','2020-01-01 00:00:00'),($1,'d2','B','b','2020-01-01 00:00:00')`, [T]);
      const inserted = await one(db, `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend INSERT untouched (explicit seed value kept)',
        inserted.u.startsWith('2020-01-01'), inserted);

      await db.exec(`SET TIME ZONE 'Asia/Dhaka'`);
      const before = (await one(db, `SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS utc_now`)).utc_now;
      await db.query(`UPDATE "Department" SET name='A2' WHERE id='d1'`);
      const d1 = (await one(db, `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d1'`)).u;
      const driftSec = Math.abs((new Date(d1.replace(' ', 'T') + 'Z').getTime() - new Date(before).getTime()) / 1000);
      ok('backend raw UPDATE stamps UTC wall time despite session TZ Asia/Dhaka', driftSec < 120, { d1, driftSec });
      await db.exec(`SET TIME ZONE 'UTC'`);

      await db.query(`UPDATE "Department" SET name='A3', "updatedAt"='2021-06-01 12:00:00' WHERE id='d1'`);
      const explicit = (await one(db, `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d1'`)).u;
      ok('backend explicit updatedAt preserved (Prisma/restore compat)',
        explicit.startsWith('2021-06-01 12:00:00'), explicit);

      // Accepted edge (DEC-6): explicit set to exactly the old value re-stamps.
      await db.query(`UPDATE "Department" SET "updatedAt"='2021-06-01 12:00:00' WHERE id='d1'`);
      const restamped = (await one(db, `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d1'`)).u;
      ok('backend explicit equal-old value re-stamps (accepted edge)',
        !restamped.startsWith('2021-06-01'), restamped);

      await db.query(`UPDATE "Department" SET "isActive"=false WHERE tenant_id=$1`, [T]);
      const rows = (await db.query(`SELECT id, "updatedAt"::text AS u FROM "Department" ORDER BY id`)).rows;
      ok('backend multi-row update stamps every row (DEC-6)',
        rows.every((r) => !r.u.startsWith('2020') && !r.u.startsWith('2021')), rows);

      // clock_timestamp(), not transaction-start now(): two updates in
      // one tx separated by sleep must get different stamps.
      await db.exec('BEGIN');
      await db.query(`UPDATE "Department" SET name='tx1' WHERE id='d1'`);
      await db.query(`SELECT pg_sleep(0.05)`);
      await db.query(`UPDATE "Department" SET name='tx2' WHERE id='d2'`);
      const txRows = (await db.query(
        `SELECT id, "updatedAt"::text AS u FROM "Department" ORDER BY id`)).rows;
      await db.exec('COMMIT');
      ok('backend same-tx stamps advance (clock_timestamp, not now())',
        txRows[0].u < txRows[1].u, txRows);

      await db.query(
        `INSERT INTO "SecurityEventDaily"(tenant_id,id,date,"eventType",severity,category,"updatedAt")
         VALUES ($1,'s1','2026-12-17','LOGIN','LOW','AUTH','2020-01-01 00:00:00+00')`, [T]);
      await db.query(`UPDATE "SecurityEventDaily" SET count=5 WHERE id='s1'`);
      const s1 = await one(db,
        `SELECT extract(epoch FROM "updatedAt") AS e,
                extract(epoch FROM clock_timestamp()) AS now_e
         FROM "SecurityEventDaily" WHERE id='s1'`);
      ok('backend timestamptz(6) column stamped with clock_timestamp()',
        Math.abs(Number(s1.now_e) - Number(s1.e)) < 120, s1);

      await db.query(
        `INSERT INTO "TrackingContext"(tenant_id,id,"ctxId","externalId",ip,"lastSeenAt","updatedAt")
         VALUES ($1,'tc1','ctx1','ext1','127.0.0.1','2020-01-01 00:00:00','2020-01-01 00:00:00')`, [T]);
      await db.query(`UPDATE "TrackingContext" SET ip='127.0.0.2' WHERE id='tc1'`);
      const tc = await one(db,
        `SELECT "lastSeenAt"::text AS l, "updatedAt"::text AS u FROM "TrackingContext" WHERE id='tc1'`);
      ok('backend TrackingContext lastSeenAt + updatedAt both stamp',
        !tc.l.startsWith('2020') && !tc.u.startsWith('2020'), tc);
      await db.query(
        `UPDATE "TrackingContext" SET ip='127.0.0.3', "lastSeenAt"='2021-01-01 00:00:00' WHERE id='tc1'`);
      const tc2 = await one(db,
        `SELECT "lastSeenAt"::text AS l, "updatedAt"::text AS u FROM "TrackingContext" WHERE id='tc1'`);
      ok('backend explicit lastSeenAt preserved while updatedAt stamps',
        tc2.l.startsWith('2021-01-01') && !tc2.u.startsWith('2021'), tc2);

      // 41H: UPSERT DO UPDATE is a raw-writer path (future Rust/SQLx):
      // conflict-update without explicit updatedAt must stamp.
      await db.query(
        `INSERT INTO "Department"(tenant_id,id,name,slug,"updatedAt")
         VALUES ($1,'d1','A2','a','2020-01-01 00:00:00')
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name`, [T]);
      const upserted = await one(db, `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend UPSERT DO UPDATE stamps updatedAt',
        !upserted.u.startsWith('2020'), upserted);

      // 41H: no-op UPDATE (same value) still stamps -- pinned semantics
      // for delta-sync consumers (row was written, cursor must see it).
      await db.query(`UPDATE "Department" SET "updatedAt"='2020-06-01 00:00:00' WHERE id='d2'`);
      await db.query(`UPDATE "Department" SET name=name WHERE id='d2'`);
      const noop = await one(db, `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d2'`);
      ok('backend no-op UPDATE stamps updatedAt', !noop.u.startsWith('2020'), noop);

      // 42H: UPSERT with explicit updatedAt preserves it (restore path).
      await db.query(
        `INSERT INTO "Department"(tenant_id,id,name,slug,"updatedAt")
         VALUES ($1,'d1','A2','a','2021-06-01 12:00:00')
         ON CONFLICT (id) DO UPDATE SET "updatedAt"=EXCLUDED."updatedAt"`, [T]);
      const upsertExplicit = await one(db,
        `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend UPSERT explicit updatedAt preserved',
        upsertExplicit.u.startsWith('2021-06-01'), upsertExplicit);

      // 42H: MERGE WHEN MATCHED UPDATE is another raw-writer path.
      await db.query(`UPDATE "Department" SET "updatedAt"='2020-06-01 00:00:00' WHERE id='d2'`);
      await db.query(
        `MERGE INTO "Department" d USING (VALUES ('d2','merged')) AS s(id,name)
         ON d.id = s.id WHEN MATCHED THEN UPDATE SET name = s.name`);
      const merged = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d2'`);
      ok('backend MERGE matched UPDATE stamps updatedAt',
        merged.name === 'merged' && !merged.u.startsWith('2020'), merged);

      // 41H: app-role path under FORCE RLS (not owner/superuser):
      // own-tenant update stamps; cross-tenant GUC updates 0 rows and
      // leaves the stamp untouched.
      await db.query(`UPDATE "Department" SET "updatedAt"='2020-06-01 00:00:00' WHERE id='d1'`);
      await db.exec('BEGIN');
      await db.exec('SET LOCAL ROLE ecomate_app');
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [T]);
      const own = await db.query(`UPDATE "Department" SET name='app-role' WHERE id='d1'`);
      await db.exec('COMMIT');
      const ownRow = await one(db, `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend app-role own-tenant UPDATE stamps under FORCE RLS',
        own.affectedRows === 1 && !ownRow.u.startsWith('2020'), { own: own.affectedRows, ownRow });
      await db.query(`UPDATE "Department" SET "updatedAt"='2020-06-01 00:00:00' WHERE id='d1'`);
      await db.exec('BEGIN');
      await db.exec('SET LOCAL ROLE ecomate_app');
      await db.query(
        `SELECT set_config('app.tenant_id', '22222222-3333-4444-8555-666666666666', true)`);
      const cross = await db.query(`UPDATE "Department" SET name='cross' WHERE id='d1'`);
      await db.exec('COMMIT');
      const crossRow = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend app-role cross-tenant UPDATE affects 0 rows, stamp untouched',
        cross.affectedRows === 0 && crossRow.name === 'app-role' &&
          crossRow.u.startsWith('2020-06-01'), { cross: cross.affectedRows, crossRow });

      // 43H pinned edge: logical-replication apply
      // (session_replication_role=replica, tgenabled='O') does NOT
      // stamp -- the source row's updatedAt is preserved as-is.
      // Distinct from the cross-tenant stamp above: setting the equal
      // old value would itself re-stamp (accepted DEC-6 edge).
      await db.query(`UPDATE "Department" SET "updatedAt"='2019-06-01 00:00:00' WHERE id='d1'`);
      await db.exec('BEGIN');
      await db.exec(`SET LOCAL session_replication_role = replica`);
      await db.query(`UPDATE "Department" SET name='replica-apply' WHERE id='d1'`);
      await db.exec('COMMIT');
      const replicaRow = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend replica-mode UPDATE preserves source updatedAt (pinned)',
        replicaRow.name === 'replica-apply' &&
          replicaRow.u.startsWith('2019-06-01'), replicaRow);

      // 44H: ON CONFLICT DO NOTHING writes no row -- stamp untouched.
      await db.query(
        `INSERT INTO "Department"(tenant_id,id,name,slug,"updatedAt")
         VALUES ($1,'d1','nope','a','2020-01-01 00:00:00')
         ON CONFLICT (id) DO NOTHING`, [T]);
      const doNothing = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend ON CONFLICT DO NOTHING preserves row + stamp',
        doNothing.name === 'replica-apply' &&
          doNothing.u.startsWith('2019-06-01'), doNothing);

      // 45H: data-modifying CTE UPDATE is another raw-writer path.
      await db.query(
        `UPDATE "Department" SET "updatedAt"='2019-06-01 00:00:00' WHERE id='d1'`);
      await db.query(
        `WITH u AS (UPDATE "Department" SET name='cte-update'
                    WHERE id='d1' RETURNING id)
         SELECT count(*) FROM u`);
      const cteRow = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend CTE UPDATE stamps updatedAt',
        cteRow.name === 'cte-update' && !cteRow.u.startsWith('2019'), cteRow);

      // 46H: INSERT..SELECT is still INSERT -- explicit value kept.
      await db.query(
        `INSERT INTO "Department"(tenant_id,id,name,slug,"updatedAt")
         SELECT tenant_id,'d3','C','c','2020-01-01 00:00:00'
         FROM "Department" WHERE id='d1'`);
      const insSel = await one(db,
        `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d3'`);
      ok('backend INSERT..SELECT untouched (explicit value kept)',
        insSel.u.startsWith('2020-01-01'), insSel);

      // 47H: UPDATE through an updatable view stamps the base row.
      await db.query(`UPDATE "Department" SET "updatedAt"='2019-06-01 00:00:00' WHERE id='d1'`);
      await db.exec(`CREATE VIEW public.p47_dept_v AS SELECT * FROM public."Department"`);
      await db.query(`UPDATE public.p47_dept_v SET name='via-view' WHERE id='d1'`);
      await db.exec('DROP VIEW public.p47_dept_v');
      const viaView = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend UPDATE via updatable view stamps base row',
        viaView.name === 'via-view' && !viaView.u.startsWith('2019'), viaView);

      // 47H: FK ON UPDATE CASCADE writes the child row -- its touch
      // trigger must stamp (RI cascade is a raw-writer path).
      await db.exec(`CREATE TABLE public.p47_parent (id text PRIMARY KEY);
                     CREATE TABLE public.p47_child (
                       id text PRIMARY KEY,
                       parent_id text REFERENCES public.p47_parent(id)
                         ON UPDATE CASCADE,
                       "updatedAt" timestamp(3) NOT NULL);
                     CREATE TRIGGER updated_at_touch BEFORE UPDATE
                       ON public.p47_child FOR EACH ROW
                       EXECUTE FUNCTION public.touch_updated_at();
                     INSERT INTO public.p47_parent VALUES ('p1');
                     INSERT INTO public.p47_child
                       VALUES ('c1', 'p1', '2020-01-01 00:00:00');`);
      await db.query(`UPDATE public.p47_parent SET id='p2' WHERE id='p1'`);
      const cascaded = await one(db,
        `SELECT parent_id, "updatedAt"::text AS u FROM public.p47_child WHERE id='c1'`);
      await db.exec('DROP TABLE public.p47_child; DROP TABLE public.p47_parent');
      ok('backend FK ON UPDATE CASCADE stamps child updatedAt',
        cascaded.parent_id === 'p2' && !cascaded.u.startsWith('2020'), cascaded);

      // 47H: tenant guard rewrites a forged tenant_id back to the
      // session tenant (guard fires before touch, name order) and
      // the stamp still advances.
      await db.query(`UPDATE "Department" SET "updatedAt"='2019-06-01 00:00:00' WHERE id='d1'`);
      await db.query(
        `UPDATE "Department"
         SET tenant_id='22222222-3333-4444-8555-666666666666' WHERE id='d1'`);
      const guarded = await one(db,
        `SELECT tenant_id::text AS t, "updatedAt"::text AS u
         FROM "Department" WHERE id='d1'`);
      ok('backend tenant guard rewrites forged tenant_id, stamp advances',
        guarded.t === T && !guarded.u.startsWith('2019'), guarded);

      // 47H: savepoint rollback reverts the stamp with the write.
      await db.query(`UPDATE "Department" SET "updatedAt"='2019-06-01 00:00:00' WHERE id='d1'`);
      await db.exec('BEGIN');
      await db.exec('SAVEPOINT p47');
      await db.query(`UPDATE "Department" SET name='rolled-back' WHERE id='d1'`);
      await db.exec('ROLLBACK TO SAVEPOINT p47');
      await db.exec('COMMIT');
      const rolled = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend savepoint rollback reverts stamp and write',
        rolled.name !== 'rolled-back' && rolled.u.startsWith('2019-06-01'), rolled);

      // 48H: FK ON DELETE SET NULL writes the child -- stamp advances.
      await db.exec(`CREATE TABLE public.p48_parent (id text PRIMARY KEY);
                     CREATE TABLE public.p48_child (
                       id text PRIMARY KEY,
                       parent_id text REFERENCES public.p48_parent(id)
                         ON DELETE SET NULL,
                       "updatedAt" timestamp(3) NOT NULL);
                     CREATE TRIGGER updated_at_touch BEFORE UPDATE
                       ON public.p48_child FOR EACH ROW
                       EXECUTE FUNCTION public.touch_updated_at();
                     INSERT INTO public.p48_parent VALUES ('p1');
                     INSERT INTO public.p48_child
                       VALUES ('c1', 'p1', '2020-01-01 00:00:00');`);
      await db.query(`DELETE FROM public.p48_parent WHERE id='p1'`);
      const nulled = await one(db,
        `SELECT parent_id, "updatedAt"::text AS u FROM public.p48_child WHERE id='c1'`);
      await db.exec('DROP TABLE public.p48_child; DROP TABLE public.p48_parent');
      ok('backend FK ON DELETE SET NULL stamps child updatedAt',
        nulled.parent_id === null && !nulled.u.startsWith('2020'), nulled);

      // 48H: MERGE WHEN NOT MATCHED INSERT is an INSERT -- explicit
      // updatedAt kept untouched.
      await db.query(
        `MERGE INTO "Department" d
         USING (VALUES ('d9', $1::uuid, 'I', 'i')) AS s(id, tenant_id, name, slug)
         ON d.id = s.id
         WHEN NOT MATCHED THEN INSERT (tenant_id, id, name, slug, "updatedAt")
           VALUES (s.tenant_id, s.id, s.name, s.slug, '2020-01-01 00:00:00')`, [T]);
      const mergeIns = await one(db,
        `SELECT "updatedAt"::text AS u FROM "Department" WHERE id='d9'`);
      ok('backend MERGE not-matched INSERT untouched (explicit kept)',
        mergeIns.u.startsWith('2020-01-01'), mergeIns);

      // 48H pinned semantics (measured): UPSERT DO UPDATE ... WHERE
      // false skips the SET, but the BEFORE UPDATE trigger still
      // fires and its stamp persists -- name preserved, stamp moves.
      await db.query(`UPDATE "Department" SET "updatedAt"='2019-06-01 00:00:00' WHERE id='d1'`);
      await db.query(
        `INSERT INTO "Department"(tenant_id,id,name,slug,"updatedAt")
         VALUES ($1,'d1','nope','a','2020-01-01 00:00:00')
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name WHERE false`, [T]);
      const whereFalse = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d1'`);
      ok('backend UPSERT DO UPDATE WHERE false: SET skipped, stamp fires (pinned)',
        whereFalse.name !== 'nope' && !whereFalse.u.startsWith('2019'),
        whereFalse);

      // 49H: positioned UPDATE via cursor is a raw-writer path.
      await db.query(`UPDATE "Department" SET "updatedAt"='2019-06-01 00:00:00' WHERE id='d2'`);
      await db.exec('BEGIN');
      await db.exec(`DECLARE p49_cur CURSOR FOR
                       SELECT id FROM "Department" WHERE id='d2' FOR UPDATE`);
      await db.exec('FETCH FROM p49_cur');
      await db.exec(`UPDATE "Department" SET name='cursor'
                      WHERE CURRENT OF p49_cur`);
      await db.exec('COMMIT');
      const cursorRow = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d2'`);
      ok('backend UPDATE WHERE CURRENT OF cursor stamps updatedAt',
        cursorRow.name === 'cursor' && !cursorRow.u.startsWith('2019'),
        cursorRow);

      // 49H: MERGE WHEN NOT MATCHED BY SOURCE UPDATE stamps (PG17).
      await db.query(
        `MERGE INTO "Department" d USING (VALUES ('d1')) AS s(id)
         ON d.id = s.id
         WHEN NOT MATCHED BY SOURCE AND d.id = 'd9'
           THEN UPDATE SET name = 'by-source'`);
      const bySource = await one(db,
        `SELECT name, "updatedAt"::text AS u FROM "Department" WHERE id='d9'`);
      ok('backend MERGE not-matched-by-source UPDATE stamps updatedAt',
        bySource.name === 'by-source' && !bySource.u.startsWith('2020'),
        bySource);
    },
  });

  await plantedBlockers(db, 'backend', '"Department"');

  // Re-apply after rollback, then final rollback.
  await db.exec(sql('backend.sql'));
  const reapplied = await one(db, sql('verify-backend.sql'));
  ok('backend re-apply after rollback verify 0/0',
    Number(reapplied.missing) === 0 && Number(reapplied.extra) === 0, reapplied);
  // 41H planted: expected trigger name wired to the WRONG function
  // must fail shape-exact verify; restore via re-apply (idempotent).
  await db.exec(`CREATE FUNCTION public.wrong_touch() RETURNS trigger
                   LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
                 DROP TRIGGER updated_at_touch ON public."Department";
                 CREATE TRIGGER updated_at_touch BEFORE UPDATE ON public."Department"
                   FOR EACH ROW EXECUTE FUNCTION public.wrong_touch();`);
  const wrongFn = await one(db, sql('verify-backend.sql'));
  ok('backend verify planted wrong-function trigger fails',
    Number(wrongFn.missing) >= 1 && Number(wrongFn.extra) >= 1, wrongFn);
  await db.exec(sql('backend.sql'));
  await db.exec('DROP FUNCTION public.wrong_touch()');
  const restored = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after wrong-function restore',
    Number(restored.missing) === 0 && Number(restored.extra) === 0, restored);

  // 42H planted shape false-passes (each passed verify+preflight
  // before): UPDATE OF column list, WHEN condition, same-named
  // function in another schema, same-named public function with a
  // body that mentions clock_timestamp but never stamps.
  const plantedShape = [
    ['UPDATE OF column-list', `
       DROP TRIGGER updated_at_touch ON public."Department";
       CREATE TRIGGER updated_at_touch BEFORE UPDATE OF name
         ON public."Department" FOR EACH ROW
         EXECUTE FUNCTION public.touch_updated_at();`],
    ['WHEN-conditional', `
       DROP TRIGGER updated_at_touch ON public."Department";
       CREATE TRIGGER updated_at_touch BEFORE UPDATE
         ON public."Department" FOR EACH ROW
         WHEN (OLD.name <> NEW.name)
         EXECUTE FUNCTION public.touch_updated_at();`],
    ['wrong-schema function', `
       CREATE SCHEMA rogue42;
       CREATE FUNCTION rogue42.touch_updated_at() RETURNS trigger
         LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
         BEGIN
           IF NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt" THEN
             NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
           END IF;
           RETURN NEW;
         END; $$;
       DROP TRIGGER updated_at_touch ON public."Department";
       CREATE TRIGGER updated_at_touch BEFORE UPDATE
         ON public."Department" FOR EACH ROW
         EXECUTE FUNCTION rogue42.touch_updated_at();`],
    ['wrong-body function', `
       CREATE OR REPLACE FUNCTION public.touch_updated_at() RETURNS trigger
         LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
         BEGIN
           IF false THEN
             NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
           END IF;
           RETURN NEW;
         END; $$;`],
    // 43H shapes: [label, plant, cleanup, missingExpected]
    ['trigger-args', `
       DROP TRIGGER updated_at_touch ON public."Department";
       CREATE TRIGGER updated_at_touch BEFORE UPDATE
         ON public."Department" FOR EACH ROW
         EXECUTE FUNCTION public.touch_updated_at('x');`, null, true],
    ['extra search_path schema', `
       CREATE SCHEMA rogue43;
       CREATE OR REPLACE FUNCTION public.touch_updated_at() RETURNS trigger
         LANGUAGE plpgsql SET search_path = pg_catalog, public, rogue43 AS $$
         BEGIN
           IF NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt" THEN
             NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
           END IF;
           RETURN NEW;
         END; $$;`,
     'DROP SCHEMA IF EXISTS rogue43 CASCADE', true],
    ['extra proconfig SET', `
       CREATE OR REPLACE FUNCTION public.touch_updated_at() RETURNS trigger
         LANGUAGE plpgsql SET search_path = pg_catalog, public
         SET statement_timeout = '5s' AS $$
         BEGIN
           IF NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt" THEN
             NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
           END IF;
           RETURN NEW;
         END; $$;`, null, true],
    ['immutable function', `
       CREATE OR REPLACE FUNCTION public.touch_updated_at() RETURNS trigger
         LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
         BEGIN
           IF NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt" THEN
             NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
           END IF;
           RETURN NEW;
         END; $$;`, null, true],
    ['non-touch zzz_reset trigger', `
       CREATE FUNCTION public.zzz_reset() RETURNS trigger
         LANGUAGE plpgsql AS $$
         BEGIN NEW."updatedAt" := OLD."updatedAt"; RETURN NEW; END; $$;
       CREATE TRIGGER zzz_reset BEFORE UPDATE ON public."Department"
         FOR EACH ROW EXECUTE FUNCTION public.zzz_reset();`,
     `DROP TRIGGER zzz_reset ON public."Department";
      DROP FUNCTION public.zzz_reset();`, false],
    ['rewrite rule', `
       CREATE RULE rogue43_rule AS ON UPDATE TO public."Department"
         DO ALSO NOTHING;`,
     'DROP RULE rogue43_rule ON public."Department"', false],
    // 44H shapes: other timing/event/level on an expected table, and
    // an event trigger -- all invisible before (only BEFORE UPDATE
    // row triggers on expected tables were inspected).
    ['before-insert rogue trigger', `
       CREATE FUNCTION public.zzz_insert_reset() RETURNS trigger
         LANGUAGE plpgsql AS $$
         BEGIN NEW."updatedAt" := '2000-01-01'; RETURN NEW; END; $$;
       CREATE TRIGGER zzz_insert_reset BEFORE INSERT ON public."Department"
         FOR EACH ROW EXECUTE FUNCTION public.zzz_insert_reset();`,
     `DROP TRIGGER zzz_insert_reset ON public."Department";
      DROP FUNCTION public.zzz_insert_reset();`, false],
    ['after-update statement trigger', `
       CREATE FUNCTION public.zzz_stmt() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$;
       CREATE TRIGGER zzz_stmt AFTER UPDATE ON public."Department"
         FOR EACH STATEMENT EXECUTE FUNCTION public.zzz_stmt();`,
     `DROP TRIGGER zzz_stmt ON public."Department";
      DROP FUNCTION public.zzz_stmt();`, false],
    ['before-delete rogue trigger', `
       CREATE FUNCTION public.zzz_del() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RETURN OLD; END; $$;
       CREATE TRIGGER zzz_del BEFORE DELETE ON public."Department"
         FOR EACH ROW EXECUTE FUNCTION public.zzz_del();`,
     `DROP TRIGGER zzz_del ON public."Department";
      DROP FUNCTION public.zzz_del();`, false],
    ['constraint trigger', `
       CREATE FUNCTION public.zzz_constraint() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
       CREATE CONSTRAINT TRIGGER zzz_constraint AFTER UPDATE
         ON public."Department" DEFERRABLE INITIALLY DEFERRED
         FOR EACH ROW EXECUTE FUNCTION public.zzz_constraint();`,
     `DROP TRIGGER zzz_constraint ON public."Department";
      DROP FUNCTION public.zzz_constraint();`, false],
    // 47H: ENABLE REPLICA TRIGGER -- fires only in replica mode, so
    // normal updates silently stop stamping (tgenabled='R').
    ['replica-only trigger', `
       ALTER TABLE public."Department"
         ENABLE REPLICA TRIGGER updated_at_touch;`, null, true],
    // 48H: rogue trigger on a NON-expected table / in another schema
    // (actual previously covered public expected tables only).
    ['cross-table rogue trigger', `
       CREATE TABLE public.p48_rogue_src (id text PRIMARY KEY);
       CREATE FUNCTION public.zzz_cross() RETURNS trigger
         LANGUAGE plpgsql AS $$
         BEGIN
           UPDATE public."Department"
           SET "updatedAt" = '2000-01-01 00:00:00';
           RETURN NEW;
         END; $$;
       CREATE TRIGGER zzz_cross BEFORE UPDATE ON public.p48_rogue_src
         FOR EACH ROW EXECUTE FUNCTION public.zzz_cross();`,
     `DROP TABLE public.p48_rogue_src;
      DROP FUNCTION public.zzz_cross();`, false],
    ['other-schema rogue trigger', `
       CREATE SCHEMA rogue48;
       CREATE TABLE rogue48.src (id text PRIMARY KEY);
       CREATE FUNCTION rogue48.zzz() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
       CREATE TRIGGER zzz BEFORE UPDATE ON rogue48.src
         FOR EACH ROW EXECUTE FUNCTION rogue48.zzz();`,
     'DROP SCHEMA rogue48 CASCADE', false],
    ['event trigger', `
       CREATE FUNCTION public.zzz_evt() RETURNS event_trigger
         LANGUAGE plpgsql AS $$ BEGIN END; $$;
       CREATE EVENT TRIGGER zzz_evt ON ddl_command_end
         EXECUTE FUNCTION public.zzz_evt();`,
     `DROP EVENT TRIGGER zzz_evt;
      DROP FUNCTION public.zzz_evt();`, false],
  ];
  for (const [label, plant, cleanup, missingExpected = true] of plantedShape) {
    await db.exec(plant);
    const v = await one(db, sql('verify-backend.sql'));
    ok(`backend verify planted ${label} trigger fails`,
      Number(v.extra) >= 1 &&
        (missingExpected ? Number(v.missing) >= 1 : Number(v.missing) === 0), v);
    const pre = await one(db, sql('preflight-backend.sql'));
    ok(`backend preflight planted ${label} blocks`,
      Number(pre.blockers) >= 1, pre);
    if (cleanup) await db.exec(cleanup);
    await db.exec(sql('backend.sql')); // idempotent restore
    await db.exec('DROP SCHEMA IF EXISTS rogue42 CASCADE');
    const clean = await one(db, sql('verify-backend.sql'));
    ok(`backend verify clean after ${label} restore`,
      Number(clean.missing) === 0 && Number(clean.extra) === 0, clean);
  }

  // 44H planted: expected column turned GENERATED -- verify/preflight
  // previously checked only presence+type, so this passed while every
  // stamped UPDATE would error on assignment to a generated column.
  await db.exec(`ALTER TABLE public."Department" DROP COLUMN "updatedAt";
                 ALTER TABLE public."Department" ADD COLUMN "updatedAt"
                   timestamp(3) GENERATED ALWAYS AS
                   (timestamp '2020-01-01 00:00:00') STORED;`);
  const genVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify planted generated updatedAt column fails',
    Number(genVerify.extra) >= 1 && Number(genVerify.missing) === 0, genVerify);
  const genPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight planted generated updatedAt column blocks',
    Number(genPre.generated_columns) === 1 && Number(genPre.blockers) >= 1, genPre);
  await db.exec(`ALTER TABLE public."Department" DROP COLUMN "updatedAt";
                 ALTER TABLE public."Department" ADD COLUMN "updatedAt"
                   timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
                 ALTER TABLE public."Department"
                   ALTER COLUMN "updatedAt" DROP DEFAULT;`);
  const genClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after generated column restore',
    Number(genClean.missing) === 0 && Number(genClean.extra) === 0, genClean);

  // 45H planted: allowlisted guard/writer function BODIES replaced --
  // name-only allowlist passed both (tenant check / transition writer
  // silently gone, updatedAt resettable by the guard). Restore from
  // the fetched original prosrc.
  for (const fn of ['enforce_tenant_id', 'order_status_transition_writer']) {
    const orig = (await one(db,
      `SELECT prosrc FROM pg_proc WHERE proname=$1
        AND pronamespace='public'::regnamespace`, [fn])).prosrc;
    await db.exec(`CREATE OR REPLACE FUNCTION public.${fn}() RETURNS trigger
                     LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;`);
    const v = await one(db, sql('verify-backend.sql'));
    ok(`backend verify planted ${fn} body replacement fails`,
      Number(v.extra) >= 1 && Number(v.missing) === 0, v);
    const pre = await one(db, sql('preflight-backend.sql'));
    ok(`backend preflight planted ${fn} body replacement blocks`,
      Number(pre.blockers) >= 1, pre);
    await db.exec(`CREATE OR REPLACE FUNCTION public.${fn}() RETURNS trigger
                     LANGUAGE plpgsql AS $orig$${orig}$orig$;`);
  }
  const guardClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after guard/writer body restore',
    Number(guardClean.missing) === 0 && Number(guardClean.extra) === 0,
    guardClean);

  // 45H planted: DEFAULT on expected column + dropped expected
  // column -- verify inspected triggers only, both passed 0/0.
  await db.exec(`ALTER TABLE public."Department"
                   ALTER COLUMN "updatedAt" SET DEFAULT '2000-01-01';`);
  const defVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify planted updatedAt DEFAULT fails',
    Number(defVerify.extra) >= 1 && Number(defVerify.missing) === 0, defVerify);
  const defPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight planted updatedAt DEFAULT blocks',
    Number(defPre.default_mismatches) === 1 && Number(defPre.blockers) >= 1,
    defPre);
  await db.exec(`ALTER TABLE public."Department"
                   ALTER COLUMN "updatedAt" DROP DEFAULT;
                 ALTER TABLE public."Department" DROP COLUMN "updatedAt";`);
  const dropVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify planted dropped updatedAt column fails',
    Number(dropVerify.extra) >= 1 && Number(dropVerify.missing) === 0,
    dropVerify);
  const dropPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight planted dropped updatedAt column blocks',
    Number(dropPre.missing_columns) === 1 && Number(dropPre.blockers) >= 1,
    dropPre);
  await db.exec(`ALTER TABLE public."Department" ADD COLUMN "updatedAt"
                   timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
                 ALTER TABLE public."Department"
                   ALTER COLUMN "updatedAt" DROP DEFAULT;`);
  const colClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after column default/drop restore',
    Number(colClean.missing) === 0 && Number(colClean.extra) === 0, colClean);

  // 46H planted: NOT NULL dropped from expected column and a
  // touch-function overload -- both passed verify+preflight before.
  await db.exec(`ALTER TABLE public."Department"
                   ALTER COLUMN "updatedAt" DROP NOT NULL;`);
  const nnVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify planted updatedAt NOT NULL drop fails',
    Number(nnVerify.extra) >= 1 && Number(nnVerify.missing) === 0, nnVerify);
  const nnPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight planted updatedAt NOT NULL drop blocks',
    Number(nnPre.notnull_mismatches) === 1 && Number(nnPre.blockers) >= 1, nnPre);
  await db.exec(`ALTER TABLE public."Department"
                   ALTER COLUMN "updatedAt" SET NOT NULL;`);
  // (A RETURNS trigger overload cannot take arguments in PG; the
  // rogue same-name shape is a void(int) function.)
  await db.exec(`CREATE FUNCTION public.touch_updated_at(int) RETURNS void
                   LANGUAGE plpgsql AS $$ BEGIN RETURN; END; $$;`);
  const ovVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify planted touch-function overload fails',
    Number(ovVerify.extra) >= 1 && Number(ovVerify.missing) === 0, ovVerify);
  const ovPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight planted touch-function overload blocks',
    Number(ovPre.conflicting_functions) >= 1 && Number(ovPre.blockers) >= 1,
    ovPre);
  await db.exec('DROP FUNCTION public.touch_updated_at(int)');
  const nnClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after notnull/overload restore',
    Number(nnClean.missing) === 0 && Number(nnClean.extra) === 0, nnClean);

  // 47H planted: expected column type widened timestamp(3)->(6) --
  // type_mismatches existed in preflight but was never planted.
  await db.exec(`ALTER TABLE public."Department"
                   ALTER COLUMN "updatedAt" TYPE timestamp(6);`);
  const typeVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify planted updatedAt type widening fails',
    Number(typeVerify.extra) >= 1 && Number(typeVerify.missing) === 0, typeVerify);
  const typePre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight planted updatedAt type widening blocks',
    Number(typePre.type_mismatches) === 1 && Number(typePre.blockers) >= 1, typePre);
  await db.exec(`ALTER TABLE public."Department"
                   ALTER COLUMN "updatedAt" TYPE timestamp(3);`);
  const typeClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after type widening restore',
    Number(typeClean.missing) === 0 && Number(typeClean.extra) === 0, typeClean);

  // 49H planted: inheritance child / CHECK on expected column /
  // restrictive policy / guard overload -- each passed verify +
  // preflight before while defeating or blocking the stamp.
  const planted49 = [
    ['inheritance child', 'unexpected_inheritance',
     'CREATE TABLE public.p49_dept_child () INHERITS (public."Department")',
     'DROP TABLE public.p49_dept_child'],
    ['CHECK on updatedAt', 'unexpected_checks',
     `ALTER TABLE public."Department" ADD CONSTRAINT p49_chk
        CHECK ("updatedAt" < '2021-01-01') NOT VALID`,
     'ALTER TABLE public."Department" DROP CONSTRAINT p49_chk'],
    ['restrictive policy', 'unexpected_policies',
     `CREATE POLICY p49_rogue ON public."Department" AS RESTRICTIVE
        FOR UPDATE USING (true)
        WITH CHECK ("updatedAt" < '2021-01-01')`,
     'DROP POLICY p49_rogue ON public."Department"'],
    ['guard-function overload', 'conflicting_guard_functions',
     `CREATE FUNCTION public.enforce_tenant_id(int) RETURNS void
        LANGUAGE plpgsql AS $$ BEGIN RETURN; END; $$`,
     'DROP FUNCTION public.enforce_tenant_id(int)'],
  ];
  for (const [label, field, plant, cleanup] of planted49) {
    await db.exec(plant);
    const v = await one(db, sql('verify-backend.sql'));
    ok(`backend verify planted ${label} fails`,
      Number(v.extra) >= 1 && Number(v.missing) === 0, v);
    const pre = await one(db, sql('preflight-backend.sql'));
    ok(`backend preflight planted ${label} blocks`,
      Number(pre[field]) === 1 && Number(pre.blockers) >= 1, pre);
    await db.exec(cleanup);
    const clean = await one(db, sql('verify-backend.sql'));
    ok(`backend verify clean after ${label} restore`,
      Number(clean.missing) === 0 && Number(clean.extra) === 0, clean);
  }

  // 51H planted: RLS activation off under an exact policy.
  const planted51 = [
    ['RLS NO FORCE under tenant_isolation',
     'ALTER TABLE public."Department" NO FORCE ROW LEVEL SECURITY',
     'ALTER TABLE public."Department" FORCE ROW LEVEL SECURITY'],
    ['RLS DISABLE under tenant_isolation',
     'ALTER TABLE public."Department" DISABLE ROW LEVEL SECURITY',
     'ALTER TABLE public."Department" ENABLE ROW LEVEL SECURITY'],
  ];
  for (const [label, plant, cleanup] of planted51) {
    await db.exec(plant);
    const v = await one(db, sql('verify-backend.sql'));
    ok(`backend verify planted ${label} fails`,
      Number(v.extra) >= 1 && Number(v.missing) === 0, v);
    const pre = await one(db, sql('preflight-backend.sql'));
    ok(`backend preflight planted ${label} blocks`,
      Number(pre.unexpected_rls) === 1 && Number(pre.blockers) >= 1, pre);
    await db.exec(cleanup);
    // DISABLE may clear FORCE in PG; restore both, then prove clean.
    await db.exec('ALTER TABLE public."Department" FORCE ROW LEVEL SECURITY');
    const clean = await one(db, sql('verify-backend.sql'));
    ok(`backend verify clean after ${label} restore`,
      Number(clean.missing) === 0 && Number(clean.extra) === 0, clean);
  }

  // 52H planted: unique index / FK on the expected column.
  const planted52 = [
    // (updatedAt, id): Department behaviour rows share a stamp, so
    // a single-column unique cannot even be created -- which is
    // exactly the collision a stamped UPDATE would hit.
    ['unique index including updatedAt', 'unexpected_unique_constraints',
     'CREATE UNIQUE INDEX p52_uq ON public."Department" ("updatedAt", id)',
     'DROP INDEX public.p52_uq'],
    ['FK from updatedAt', 'unexpected_fk_constraints',
     `CREATE TABLE public.p52_ref (u timestamp(3) PRIMARY KEY);
      ALTER TABLE public."Department" ADD CONSTRAINT p52_fk
        FOREIGN KEY ("updatedAt") REFERENCES public.p52_ref (u) NOT VALID`,
     `ALTER TABLE public."Department" DROP CONSTRAINT p52_fk;
      DROP TABLE public.p52_ref`],
  ];
  for (const [label, field, plant, cleanup] of planted52) {
    await db.exec(plant);
    const v = await one(db, sql('verify-backend.sql'));
    ok(`backend verify planted ${label} fails`,
      Number(v.extra) >= 1 && Number(v.missing) === 0, v);
    const pre = await one(db, sql('preflight-backend.sql'));
    ok(`backend preflight planted ${label} blocks`,
      Number(pre[field]) === 1 && Number(pre.blockers) >= 1, pre);
    await db.exec(cleanup);
    const clean = await one(db, sql('verify-backend.sql'));
    ok(`backend verify clean after ${label} restore`,
      Number(clean.missing) === 0 && Number(clean.extra) === 0, clean);
  }

  // 54H planted: expression exclusion constraint on updatedAt.
  // 55H planted: unique via USING INDEX adoption on updatedAt.
  const planted54 = [
    ['expression exclusion on updatedAt', 'unexpected_unique_constraints',
     `ALTER TABLE public."Department" ADD CONSTRAINT p54_excl
        EXCLUDE USING gist (tsrange("updatedAt", "updatedAt") WITH &&)`,
     'ALTER TABLE public."Department" DROP CONSTRAINT p54_excl'],
    ['unique via USING INDEX adoption on updatedAt',
     'unexpected_unique_constraints',
     `CREATE UNIQUE INDEX p55_tmp ON public."Department" ("updatedAt", id);
      ALTER TABLE public."Department" ADD CONSTRAINT p55_uq
        UNIQUE USING INDEX p55_tmp`,
     'ALTER TABLE public."Department" DROP CONSTRAINT p55_uq'],
  ];
  for (const [label, field, plant, cleanup] of planted54) {
    await db.exec(plant);
    const v = await one(db, sql('verify-backend.sql'));
    ok(`backend verify planted ${label} fails`,
      Number(v.extra) >= 1 && Number(v.missing) === 0, v);
    const pre = await one(db, sql('preflight-backend.sql'));
    ok(`backend preflight planted ${label} blocks`,
      Number(pre[field]) === 1 && Number(pre.blockers) >= 1, pre);
    await db.exec(cleanup);
    const clean = await one(db, sql('verify-backend.sql'));
    ok(`backend verify clean after ${label} restore`,
      Number(clean.missing) === 0 && Number(clean.extra) === 0, clean);
  }

  // 56H planted: squatted CREATE UNIQUE INDEX IF NOT EXISTS.
  await db.exec(`CREATE TABLE public.p56_squat (a text);
    CREATE UNIQUE INDEX IF NOT EXISTS p56_squat
      ON public."Department" ("updatedAt", id)`);
  const bSquatVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify squatted unique index IF NOT EXISTS stays clean',
    Number(bSquatVerify.missing) === 0 && Number(bSquatVerify.extra) === 0,
    bSquatVerify);
  const bSquatPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight squatted unique index IF NOT EXISTS stays clean',
    Number(bSquatPre.unexpected_unique_constraints) === 0, bSquatPre);
  await db.exec(`DROP TABLE public.p56_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p56_squat
      ON public."Department" ("updatedAt", id)`);
  const bRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted unique index IF NOT EXISTS fails',
    Number(bRealVerify.extra) >= 1 && Number(bRealVerify.missing) === 0,
    bRealVerify);
  const bRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted unique index IF NOT EXISTS blocks',
    Number(bRealPre.unexpected_unique_constraints) === 1
      && Number(bRealPre.blockers) >= 1, bRealPre);
  await db.exec('DROP INDEX public.p56_squat');
  const bSquatClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after squatted-index restore',
    Number(bSquatClean.missing) === 0 && Number(bSquatClean.extra) === 0,
    bSquatClean);

  // 57H planted: auto-named sequence squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (serial column's p57_squat_id_seq).
  await db.exec(`CREATE TABLE public.p57_squat (id serial);
    CREATE UNIQUE INDEX IF NOT EXISTS p57_squat_id_seq
      ON public."Department" ("updatedAt", id)`);
  const bAutoVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify auto-sequence-squatted unique index stays clean',
    Number(bAutoVerify.missing) === 0 && Number(bAutoVerify.extra) === 0,
    bAutoVerify);
  const bAutoPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight auto-sequence-squatted unique index stays clean',
    Number(bAutoPre.unexpected_unique_constraints) === 0, bAutoPre);
  await db.exec(`DROP TABLE public.p57_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p57_squat_id_seq
      ON public."Department" ("updatedAt", id)`);
  const bAutoRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted auto-name unique index fails',
    Number(bAutoRealVerify.extra) >= 1
      && Number(bAutoRealVerify.missing) === 0, bAutoRealVerify);
  const bAutoRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted auto-name unique index blocks',
    Number(bAutoRealPre.unexpected_unique_constraints) === 1
      && Number(bAutoRealPre.blockers) >= 1, bAutoRealPre);
  await db.exec('DROP INDEX public.p57_squat_id_seq');
  const bAutoClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after auto-sequence-squat restore',
    Number(bAutoClean.missing) === 0 && Number(bAutoClean.extra) === 0,
    bAutoClean);

  // 58H planted: exclusion backing index squats CREATE UNIQUE
  // INDEX IF NOT EXISTS (unnamed EXCLUDE creates p58_squat_x_excl).
  await db.exec(`CREATE TABLE public.p58_squat
      (x int4range, EXCLUDE USING gist (x WITH &&));
    CREATE UNIQUE INDEX IF NOT EXISTS p58_squat_x_excl
      ON public."Department" ("updatedAt", id)`);
  const bExclVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify exclusion-squatted unique index stays clean',
    Number(bExclVerify.missing) === 0 && Number(bExclVerify.extra) === 0,
    bExclVerify);
  const bExclPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight exclusion-squatted unique index stays clean',
    Number(bExclPre.unexpected_unique_constraints) === 0, bExclPre);
  await db.exec(`DROP TABLE public.p58_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p58_squat_x_excl
      ON public."Department" ("updatedAt", id)`);
  const bExclRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted exclusion-name unique index fails',
    Number(bExclRealVerify.extra) >= 1
      && Number(bExclRealVerify.missing) === 0, bExclRealVerify);
  const bExclRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted exclusion-name unique index blocks',
    Number(bExclRealPre.unexpected_unique_constraints) === 1
      && Number(bExclRealPre.blockers) >= 1, bExclRealPre);
  await db.exec('DROP INDEX public.p58_squat_x_excl');
  const bExclClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after exclusion-squat restore',
    Number(bExclClean.missing) === 0 && Number(bExclClean.extra) === 0,
    bExclClean);

  // 59H planted: LIKE INCLUDING INDEXES copy squats CREATE UNIQUE
  // INDEX IF NOT EXISTS (copy auto-named p59_dst_x_idx).
  await db.exec(`CREATE TABLE public.p59_src (x text);
    CREATE INDEX p59_src_x_idx ON public.p59_src (x);
    CREATE TABLE public.p59_dst
      (LIKE public.p59_src INCLUDING INDEXES);
    CREATE UNIQUE INDEX IF NOT EXISTS p59_dst_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bLikeVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify LIKE-copy-squatted unique index stays clean',
    Number(bLikeVerify.extra) === 0
      && Number(bLikeVerify.missing) === 0,
    bLikeVerify);
  const bLikePre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight LIKE-copy-squatted unique index stays clean',
    Number(bLikePre.unexpected_unique_constraints) === 0,
    bLikePre);
  await db.exec(`DROP TABLE public.p59_dst;
    DROP TABLE public.p59_src;
    CREATE UNIQUE INDEX IF NOT EXISTS p59_dst_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bLikeRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted LIKE-copy-name unique index fails',
    Number(bLikeRealVerify.extra) >= 1
      && Number(bLikeRealVerify.missing) === 0,
    bLikeRealVerify);
  const bLikeRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted LIKE-copy-name unique index blocks',
    Number(bLikeRealPre.unexpected_unique_constraints) === 1
      && Number(bLikeRealPre.blockers) >= 1, bLikeRealPre);
  await db.exec('DROP INDEX public.p59_dst_x_idx');
  const bLikeClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after LIKE-copy-squat restore',
    Number(bLikeClean.extra) === 0
      && Number(bLikeClean.missing) === 0,
    bLikeClean);


  // 60H planted: unnamed CREATE INDEX squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (auto-named p60_squat_x_idx).
  await db.exec(`CREATE TABLE public.p60_squat (x text);
    CREATE INDEX ON public.p60_squat (x);
    CREATE UNIQUE INDEX IF NOT EXISTS p60_squat_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bUnnamedVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unnamed-index-squatted unique index stays clean',
    Number(bUnnamedVerify.extra) === 0
      && Number(bUnnamedVerify.missing) === 0,
    bUnnamedVerify);
  const bUnnamedPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unnamed-index-squatted unique index stays clean',
    Number(bUnnamedPre.unexpected_unique_constraints) === 0,
    bUnnamedPre);
  await db.exec(`DROP TABLE public.p60_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p60_squat_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bUnnamedRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted unnamed-name unique index fails',
    Number(bUnnamedRealVerify.extra) >= 1
      && Number(bUnnamedRealVerify.missing) === 0,
    bUnnamedRealVerify);
  const bUnnamedRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted unnamed-name unique index blocks',
    Number(bUnnamedRealPre.unexpected_unique_constraints) === 1
      && Number(bUnnamedRealPre.blockers) >= 1,
    bUnnamedRealPre);
  await db.exec('DROP INDEX public.p60_squat_x_idx');
  const bUnnamedClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after unnamed-index-squat restore',
    Number(bUnnamedClean.extra) === 0
      && Number(bUnnamedClean.missing) === 0,
    bUnnamedClean);

  // 61H planted: composite type squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (relkind c relation p61_squat_x_idx).
  await db.exec(`CREATE TYPE public.p61_squat_x_idx AS (a text);
    CREATE UNIQUE INDEX IF NOT EXISTS p61_squat_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bCompositeVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify composite-type-squatted unique index stays clean',
    Number(bCompositeVerify.extra) === 0
      && Number(bCompositeVerify.missing) === 0,
    bCompositeVerify);
  const bCompositePre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight composite-type-squatted unique index stays clean',
    Number(bCompositePre.unexpected_unique_constraints) === 0,
    bCompositePre);
  await db.exec(`DROP TYPE public.p61_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p61_squat_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bCompositeRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted composite-name unique index fails',
    Number(bCompositeRealVerify.extra) >= 1
      && Number(bCompositeRealVerify.missing) === 0,
    bCompositeRealVerify);
  const bCompositeRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted composite-name unique index blocks',
    Number(bCompositeRealPre.unexpected_unique_constraints) === 1
      && Number(bCompositeRealPre.blockers) >= 1,
    bCompositeRealPre);
  await db.exec('DROP INDEX public.p61_squat_x_idx');
  const bCompositeClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after composite-type-squat restore',
    Number(bCompositeClean.extra) === 0
      && Number(bCompositeClean.missing) === 0,
    bCompositeClean);

  // 62H planted: ALTER-added identity sequence squats CREATE
  // UNIQUE INDEX IF NOT EXISTS (sequence p62_squat_x_seq).
  await db.exec(`CREATE TABLE public.p62_squat (x int NOT NULL);
    ALTER TABLE public.p62_squat ALTER COLUMN x
      ADD GENERATED ALWAYS AS IDENTITY;
    CREATE UNIQUE INDEX IF NOT EXISTS p62_squat_x_seq
      ON public."Department" ("updatedAt", id)`);
  const bIdentityVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify identity-sequence-squatted unique index stays clean',
    Number(bIdentityVerify.extra) === 0
      && Number(bIdentityVerify.missing) === 0,
    bIdentityVerify);
  const bIdentityPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight identity-sequence-squatted unique index stays clean',
    Number(bIdentityPre.unexpected_unique_constraints) === 0,
    bIdentityPre);
  await db.exec(`ALTER TABLE public.p62_squat ALTER COLUMN x DROP IDENTITY;
    CREATE UNIQUE INDEX IF NOT EXISTS p62_squat_x_seq
      ON public."Department" ("updatedAt", id)`);
  const bIdentityRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted identity-name unique index fails',
    Number(bIdentityRealVerify.extra) >= 1
      && Number(bIdentityRealVerify.missing) === 0,
    bIdentityRealVerify);
  const bIdentityRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted identity-name unique index blocks',
    Number(bIdentityRealPre.unexpected_unique_constraints) === 1
      && Number(bIdentityRealPre.blockers) >= 1,
    bIdentityRealPre);
  await db.exec('DROP INDEX public.p62_squat_x_seq;'
    + ' DROP TABLE public.p62_squat');
  const bIdentityClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after identity-sequence-squat restore',
    Number(bIdentityClean.extra) === 0
      && Number(bIdentityClean.missing) === 0,
    bIdentityClean);

  // 63H planted: ADD COLUMN IF NOT EXISTS on the existing
  // expected column, UNIQUE in its definition -- NOTICE no-op.
  await db.exec(`ALTER TABLE public."Department"
    ADD COLUMN IF NOT EXISTS "updatedAt" timestamp(3) UNIQUE`);
  const bAddColVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify add-column-if-not-exists unique stays clean',
    Number(bAddColVerify.extra) === 0
      && Number(bAddColVerify.missing) === 0,
    bAddColVerify);
  const bAddColPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight add-column-if-not-exists unique stays clean',
    Number(bAddColPre.unexpected_unique_constraints) === 0,
    bAddColPre);
  await db.exec(`ALTER TABLE public."Department"
    ADD CONSTRAINT p63_updatedat_unique UNIQUE ("updatedAt", id)`);
  const bAddColRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify direct unique constraint fails',
    Number(bAddColRealVerify.extra) >= 1
      && Number(bAddColRealVerify.missing) === 0,
    bAddColRealVerify);
  const bAddColRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight direct unique constraint blocks',
    Number(bAddColRealPre.unexpected_unique_constraints) === 1
      && Number(bAddColRealPre.blockers) >= 1,
    bAddColRealPre);
  await db.exec(`ALTER TABLE public."Department"
    DROP CONSTRAINT p63_updatedat_unique`);
  const bAddColClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after add-column plant restore',
    Number(bAddColClean.extra) === 0
      && Number(bAddColClean.missing) === 0,
    bAddColClean);

  // 64H planted: ADD IF NOT EXISTS (no COLUMN keyword) on the existing
  // expected column, UNIQUE in its definition -- NOTICE no-op.
  await db.exec(`ALTER TABLE public."Department"
    ADD IF NOT EXISTS "updatedAt" timestamp(3) UNIQUE`);
  const bAddNoColVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify add-no-column-if-not-exists unique stays clean',
    Number(bAddNoColVerify.extra) === 0
      && Number(bAddNoColVerify.missing) === 0,
    bAddNoColVerify);
  const bAddNoColPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight add-no-column-if-not-exists unique stays clean',
    Number(bAddNoColPre.unexpected_unique_constraints) === 0,
    bAddNoColPre);
  await db.exec(`ALTER TABLE public."Department"
    ADD CONSTRAINT p64_updatedat_unique UNIQUE ("updatedAt", id)`);
  const bAddNoColRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify direct unique constraint (64H) fails',
    Number(bAddNoColRealVerify.extra) >= 1
      && Number(bAddNoColRealVerify.missing) === 0,
    bAddNoColRealVerify);
  const bAddNoColRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight direct unique constraint (64H) blocks',
    Number(bAddNoColRealPre.unexpected_unique_constraints) === 1
      && Number(bAddNoColRealPre.blockers) >= 1,
    bAddNoColRealPre);
  await db.exec(`ALTER TABLE public."Department"
    DROP CONSTRAINT p64_updatedat_unique`);
  const bAddNoColClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after add-no-column plant restore',
    Number(bAddNoColClean.extra) === 0
      && Number(bAddNoColClean.missing) === 0,
    bAddNoColClean);

  // 65H planted: SELECT INTO table squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (real table p65_squat_x_idx).
  await db.exec(`SELECT 1 AS x INTO public.p65_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p65_squat_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bSelectIntoVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify select-into-squatted unique index stays clean',
    Number(bSelectIntoVerify.extra) === 0
      && Number(bSelectIntoVerify.missing) === 0,
    bSelectIntoVerify);
  const bSelectIntoPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight select-into-squatted unique index stays clean',
    Number(bSelectIntoPre.unexpected_unique_constraints) === 0,
    bSelectIntoPre);
  await db.exec(`DROP TABLE public.p65_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p65_squat_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bSelectIntoRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted select-into-name unique index fails',
    Number(bSelectIntoRealVerify.extra) >= 1
      && Number(bSelectIntoRealVerify.missing) === 0,
    bSelectIntoRealVerify);
  const bSelectIntoRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted select-into-name unique index blocks',
    Number(bSelectIntoRealPre.unexpected_unique_constraints) === 1
      && Number(bSelectIntoRealPre.blockers) >= 1,
    bSelectIntoRealPre);
  await db.exec('DROP INDEX public.p65_squat_x_idx');
  const bSelectIntoClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after select-into-squat restore',
    Number(bSelectIntoClean.extra) === 0
      && Number(bSelectIntoClean.missing) === 0,
    bSelectIntoClean);

  // 66H planted: CREATE RECURSIVE VIEW squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (real view p66_squat_x_idx, relkind v).
  await db.exec(`CREATE RECURSIVE VIEW public.p66_squat_x_idx (x) AS
      SELECT 1 UNION ALL SELECT x + 1 FROM p66_squat_x_idx WHERE x < 3;
    CREATE UNIQUE INDEX IF NOT EXISTS p66_squat_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bRecViewVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify recursive-view-squatted unique index stays clean',
    Number(bRecViewVerify.extra) === 0
      && Number(bRecViewVerify.missing) === 0,
    bRecViewVerify);
  const bRecViewPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight recursive-view-squatted unique index stays clean',
    Number(bRecViewPre.unexpected_unique_constraints) === 0,
    bRecViewPre);
  await db.exec(`DROP VIEW public.p66_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p66_squat_x_idx
      ON public."Department" ("updatedAt", id)`);
  const bRecViewRealVerify = await one(db, sql('verify-backend.sql'));
  ok('backend verify unsquatted recursive-view-name unique index fails',
    Number(bRecViewRealVerify.extra) >= 1
      && Number(bRecViewRealVerify.missing) === 0,
    bRecViewRealVerify);
  const bRecViewRealPre = await one(db, sql('preflight-backend.sql'));
  ok('backend preflight unsquatted recursive-view-name unique index blocks',
    Number(bRecViewRealPre.unexpected_unique_constraints) === 1
      && Number(bRecViewRealPre.blockers) >= 1,
    bRecViewRealPre);
  await db.exec('DROP INDEX public.p66_squat_x_idx');
  const bRecViewClean = await one(db, sql('verify-backend.sql'));
  ok('backend verify clean after recursive-view-squat restore',
    Number(bRecViewClean.extra) === 0
      && Number(bRecViewClean.missing) === 0,
    bRecViewClean);

  await db.exec(sql('99-rollback-backend.sql'));
  const left = await one(db,
    `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE '%\\_touch' AND NOT tgisinternal`);
  ok('backend final rollback leaves 0 touch triggers', Number(left.n) === 0, left);
  await db.close();
}

// --- platform-api: 44 triggers, 1 function (55/55 stop mode, 38H) ---------
{
  const db = await generic('platform-api', {
    continueOnError: false, expectApplied: 55, expectFailures: [],
    triggers: 44, functions: 1,
    sample: { table: '"PlatformSetting"', trigger: 'updated_at_touch' },
    behaviour: async (db) => {
      await db.query(
        `INSERT INTO "PlatformSetting"(key,value,"updatedAt")
         VALUES ('p37h','{"a":1}','2020-01-01 00:00:00')`);
      await db.query(`UPDATE "PlatformSetting" SET value='{"a":2}' WHERE key='p37h'`);
      const stamped = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform raw UPDATE stamps updatedAt', !stamped.startsWith('2020'), stamped);
      await db.query(
        `UPDATE "PlatformSetting" SET value='{"a":3}', "updatedAt"='2021-06-01 12:00:00' WHERE key='p37h'`);
      const explicit = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform explicit updatedAt preserved', explicit.startsWith('2021-06-01'), explicit);
      // 42H: TZ pin, UPSERT stamp, no-op stamp (backend-only before).
      await db.exec(`SET TIME ZONE 'Asia/Dhaka'`);
      const pBefore = (await one(db,
        `SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS utc_now`)).utc_now;
      await db.query(`UPDATE "PlatformSetting" SET value='{"a":4}' WHERE key='p37h'`);
      const pStamp = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      const pDrift = Math.abs(
        (new Date(pStamp.replace(' ', 'T') + 'Z').getTime() -
         new Date(pBefore).getTime()) / 1000);
      ok('platform raw UPDATE stamps UTC wall time despite session TZ Asia/Dhaka',
        pDrift < 120, { pStamp, pDrift });
      await db.exec(`SET TIME ZONE 'UTC'`);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2020-06-01 00:00:00' WHERE key='p37h'`);
      await db.query(
        `INSERT INTO "PlatformSetting"(key,value,"updatedAt")
         VALUES ('p37h','{"a":5}','2020-01-01 00:00:00')
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`);
      const pUpsert = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform UPSERT DO UPDATE stamps updatedAt',
        !pUpsert.startsWith('2020'), pUpsert);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2020-06-01 00:00:00' WHERE key='p37h'`);
      await db.query(`UPDATE "PlatformSetting" SET value=value WHERE key='p37h'`);
      const pNoop = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform no-op UPDATE stamps updatedAt', !pNoop.startsWith('2020'), pNoop);
      // 43H: MERGE stamp + UPSERT explicit preserved (backend before).
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2020-06-01 00:00:00' WHERE key='p37h'`);
      await db.query(
        `MERGE INTO "PlatformSetting" p USING (VALUES ('p37h','{"a":6}')) AS s(key,value)
         ON p.key = s.key WHEN MATCHED THEN UPDATE SET value = s.value::jsonb`);
      const pMerge = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform MERGE matched UPDATE stamps updatedAt',
        !pMerge.startsWith('2020'), pMerge);
      await db.query(
        `INSERT INTO "PlatformSetting"(key,value,"updatedAt")
         VALUES ('p37h','{"a":7}','2021-06-01 12:00:00')
         ON CONFLICT (key) DO UPDATE SET "updatedAt"=EXCLUDED."updatedAt"`);
      const pUpsertExplicit = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform UPSERT explicit updatedAt preserved',
        pUpsertExplicit.startsWith('2021-06-01'), pUpsertExplicit);
      // 44H: replica-mode preserve (backend-only pin before).
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2019-06-01 00:00:00'
         WHERE key='p37h'`);
      await db.exec('BEGIN');
      await db.exec(`SET LOCAL session_replication_role = replica`);
      await db.query(
        `UPDATE "PlatformSetting" SET value='{"a":8}' WHERE key='p37h'`);
      await db.exec('COMMIT');
      const pReplica = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform replica-mode UPDATE preserves source updatedAt (pinned)',
        pReplica.startsWith('2019-06-01'), pReplica);

      // 45H: UPDATE..RETURNING exposes the stamped value to the writer.
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2019-06-01 00:00:00'
         WHERE key='p37h'`);
      const pReturning = await one(db,
        `UPDATE "PlatformSetting" SET value='{"a":9}' WHERE key='p37h'
         RETURNING "updatedAt"::text AS u`);
      ok('platform UPDATE..RETURNING returns stamped updatedAt',
        !pReturning.u.startsWith('2019'), pReturning);

      // 46H: explicit equal-old re-stamps (accepted edge, backend
      // before) and UPDATE..FROM stamps (auth before).
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2021-06-01 12:00:00'
         WHERE key='p37h'`);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2021-06-01 12:00:00'
         WHERE key='p37h'`);
      const pEqualOld = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform explicit equal-old value re-stamps (accepted edge)',
        !pEqualOld.startsWith('2021-06-01'), pEqualOld);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2019-06-01 00:00:00'
         WHERE key='p37h'`);
      await db.query(
        `UPDATE "PlatformSetting" p SET value=s.v::jsonb
         FROM (VALUES ('p37h', '{"a":10}')) AS s(key, v)
         WHERE p.key = s.key`);
      const pFrom = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform UPDATE..FROM stamps updatedAt',
        !pFrom.startsWith('2019'), pFrom);

      // 47H: multi-row stamp, DO NOTHING preserve, INSERT..SELECT
      // explicit kept (backend/auth pins before).
      await db.query(
        `INSERT INTO "PlatformSetting"(key,value,"updatedAt")
         VALUES ('p47h','{"a":1}','2020-01-01 00:00:00')`);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2020-06-01 00:00:00'
         WHERE key IN ('p37h','p47h')`);
      await db.query(
        `UPDATE "PlatformSetting" SET value='{"b":1}'
         WHERE key IN ('p37h','p47h')`);
      const pMulti = (await db.query(
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting"
         WHERE key IN ('p37h','p47h') ORDER BY key`)).rows;
      ok('platform multi-row update stamps every row',
        pMulti.every((r) => !r.u.startsWith('2020')), pMulti);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2019-06-01 00:00:00'
         WHERE key='p37h'`);
      await db.query(
        `INSERT INTO "PlatformSetting"(key,value,"updatedAt")
         VALUES ('p37h','{"a":99}','2020-01-01 00:00:00')
         ON CONFLICT (key) DO NOTHING`);
      const pDoNothing = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform ON CONFLICT DO NOTHING preserves stamp',
        pDoNothing.startsWith('2019-06-01'), pDoNothing);
      await db.query(
        `INSERT INTO "PlatformSetting"(key,value,"updatedAt")
         SELECT 'p47h-copy', value, '2020-01-01 00:00:00'
         FROM "PlatformSetting" WHERE key='p37h'`);
      const pInsSel = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting"
         WHERE key='p47h-copy'`)).u;
      ok('platform INSERT..SELECT untouched (explicit value kept)',
        pInsSel.startsWith('2020-01-01'), pInsSel);

      // 48H: CTE UPDATE, updatable-view UPDATE, savepoint rollback
      // (backend pins before).
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2019-06-01 00:00:00'
         WHERE key='p37h'`);
      await db.query(
        `WITH u AS (UPDATE "PlatformSetting" SET value='{"c":1}'
                    WHERE key='p37h' RETURNING key)
         SELECT count(*) FROM u`);
      const pCte = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform CTE UPDATE stamps updatedAt', !pCte.startsWith('2019'), pCte);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2019-06-01 00:00:00'
         WHERE key='p37h'`);
      await db.exec(
        `CREATE VIEW public.p48_setting_v AS SELECT * FROM public."PlatformSetting"`);
      await db.query(
        `UPDATE public.p48_setting_v SET value='{"c":2}' WHERE key='p37h'`);
      await db.exec('DROP VIEW public.p48_setting_v');
      const pView = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform UPDATE via updatable view stamps base row',
        !pView.startsWith('2019'), pView);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2019-06-01 00:00:00'
         WHERE key='p37h'`);
      await db.exec('BEGIN');
      await db.exec('SAVEPOINT p48');
      await db.query(
        `UPDATE "PlatformSetting" SET value='{"c":3}' WHERE key='p37h'`);
      await db.exec('ROLLBACK TO SAVEPOINT p48');
      await db.exec('COMMIT');
      const pRolled = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting" WHERE key='p37h'`)).u;
      ok('platform savepoint rollback reverts stamp',
        pRolled.startsWith('2019-06-01'), pRolled);
      // 49H: cursor positioned UPDATE + MERGE BY SOURCE stamps.
      await db.exec('BEGIN');
      await db.exec(`DECLARE p49_cur CURSOR FOR
                       SELECT key FROM "PlatformSetting"
                       WHERE key='p37h' FOR UPDATE`);
      await db.exec('FETCH FROM p49_cur');
      await db.exec(`UPDATE "PlatformSetting" SET value='{"c":4}'
                      WHERE CURRENT OF p49_cur`);
      await db.exec('COMMIT');
      const pCursor = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting"
         WHERE key='p37h'`)).u;
      ok('platform UPDATE WHERE CURRENT OF cursor stamps updatedAt',
        !pCursor.startsWith('2019'), pCursor);
      await db.query(
        `UPDATE "PlatformSetting" SET "updatedAt"='2019-06-01 00:00:00'
         WHERE key='p37h'`);
      await db.query(
        `MERGE INTO "PlatformSetting" d USING (VALUES ('other')) AS s(key)
         ON d.key = s.key
         WHEN NOT MATCHED BY SOURCE AND d.key = 'p37h'
           THEN UPDATE SET value = '{"c":5}'`);
      const pBySource = (await one(db,
        `SELECT "updatedAt"::text AS u FROM "PlatformSetting"
         WHERE key='p37h'`)).u;
      ok('platform MERGE not-matched-by-source UPDATE stamps updatedAt',
        !pBySource.startsWith('2019'), pBySource);
    },
  });
  await plantedBlockers(db, 'platform-api', '"PlatformSetting"');
  // 45H planted DEFAULT on expected column (post-rollback state:
  // verify missing=44, extra must still count the column shape).
  await db.exec(`ALTER TABLE public."PlatformSetting"
                   ALTER COLUMN "updatedAt" SET DEFAULT '2000-01-01';`);
  const pDefVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify planted updatedAt DEFAULT fails',
    Number(pDefVerify.extra) >= 1, pDefVerify);
  const pDefPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight planted updatedAt DEFAULT blocks',
    Number(pDefPre.default_mismatches) === 1 && Number(pDefPre.blockers) >= 1,
    pDefPre);
  await db.exec(`ALTER TABLE public."PlatformSetting"
                   ALTER COLUMN "updatedAt" DROP DEFAULT;`);
  // 46H planted NOT NULL drop (post-rollback state).
  await db.exec(`ALTER TABLE public."PlatformSetting"
                   ALTER COLUMN "updatedAt" DROP NOT NULL;`);
  const pNnVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify planted updatedAt NOT NULL drop fails',
    Number(pNnVerify.extra) >= 1, pNnVerify);
  const pNnPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight planted updatedAt NOT NULL drop blocks',
    Number(pNnPre.notnull_mismatches) === 1 && Number(pNnPre.blockers) >= 1,
    pNnPre);
  await db.exec(`ALTER TABLE public."PlatformSetting"
                   ALTER COLUMN "updatedAt" SET NOT NULL;`);
  // 49H planted inheritance child + CHECK on expected column
  // (post-rollback state).
  await db.exec(
    'CREATE TABLE public.p49_setting_child () INHERITS (public."PlatformSetting")');
  const pInhVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify planted inheritance child fails',
    Number(pInhVerify.extra) >= 1, pInhVerify);
  const pInhPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight planted inheritance child blocks',
    Number(pInhPre.unexpected_inheritance) === 1
      && Number(pInhPre.blockers) >= 1, pInhPre);
  await db.exec('DROP TABLE public.p49_setting_child');
  await db.exec(`ALTER TABLE public."PlatformSetting"
                   ADD CONSTRAINT p49_chk
                   CHECK ("updatedAt" < '2021-01-01') NOT VALID`);
  const pChkVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify planted CHECK on updatedAt fails',
    Number(pChkVerify.extra) >= 1, pChkVerify);
  const pChkPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight planted CHECK on updatedAt blocks',
    Number(pChkPre.unexpected_checks) === 1
      && Number(pChkPre.blockers) >= 1, pChkPre);
  await db.exec(
    'ALTER TABLE public."PlatformSetting" DROP CONSTRAINT p49_chk');
  // 51H planted: ENABLE RLS with no policy = deny-all (post-rollback).
  await db.exec(
    'ALTER TABLE public."PlatformSetting" ENABLE ROW LEVEL SECURITY');
  const pRlsVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify planted RLS enable without policy fails',
    Number(pRlsVerify.extra) >= 1, pRlsVerify);
  const pRlsPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight planted RLS enable without policy blocks',
    Number(pRlsPre.unexpected_rls) === 1 && Number(pRlsPre.blockers) >= 1,
    pRlsPre);
  await db.exec(
    'ALTER TABLE public."PlatformSetting" DISABLE ROW LEVEL SECURITY');
  // 52H planted: unique index including updatedAt (post-rollback).
  await db.exec(
    'CREATE UNIQUE INDEX p52_uq ON public."PlatformSetting" ("updatedAt", key)');
  const pUqVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify planted unique index including updatedAt fails',
    Number(pUqVerify.extra) >= 1, pUqVerify);
  const pUqPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight planted unique index including updatedAt blocks',
    Number(pUqPre.unexpected_unique_constraints) === 1
      && Number(pUqPre.blockers) >= 1, pUqPre);
  await db.exec('DROP INDEX public.p52_uq');
  // 54H planted: expression exclusion on updatedAt (post-rollback).
  await db.exec(
    `ALTER TABLE public."PlatformSetting" ADD CONSTRAINT p54_excl
       EXCLUDE USING gist
         (tsrange("updatedAt", "updatedAt") WITH &&)`);
  const pExVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify planted expression exclusion on updatedAt fails',
    Number(pExVerify.extra) >= 1, pExVerify);
  const pExPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight planted expression exclusion on updatedAt blocks',
    Number(pExPre.unexpected_unique_constraints) === 1
      && Number(pExPre.blockers) >= 1, pExPre);
  await db.exec(
    'ALTER TABLE public."PlatformSetting" DROP CONSTRAINT p54_excl');
  // 55H planted: unique via USING INDEX adoption (post-rollback).
  await db.exec(
    `CREATE UNIQUE INDEX p55_tmp
       ON public."PlatformSetting" ("updatedAt", key);
     ALTER TABLE public."PlatformSetting" ADD CONSTRAINT p55_uq
       UNIQUE USING INDEX p55_tmp`);
  const pAdoptVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify planted unique via USING INDEX adoption fails',
    Number(pAdoptVerify.extra) >= 1, pAdoptVerify);
  const pAdoptPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight planted unique via USING INDEX adoption blocks',
    Number(pAdoptPre.unexpected_unique_constraints) === 1
      && Number(pAdoptPre.blockers) >= 1, pAdoptPre);
  await db.exec(
    'ALTER TABLE public."PlatformSetting" DROP CONSTRAINT p55_uq');
  const pAdoptClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after USING INDEX adoption restore',
    Number(pAdoptClean.extra) === 0, pAdoptClean);
  // 56H planted: squatted CREATE UNIQUE INDEX IF NOT EXISTS
  // (post-rollback).
  await db.exec(`CREATE TABLE public.p56_squat (a text);
    CREATE UNIQUE INDEX IF NOT EXISTS p56_squat
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pSquatVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify squatted unique index IF NOT EXISTS stays clean',
    Number(pSquatVerify.extra) === 0, pSquatVerify);
  const pSquatPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight squatted unique index IF NOT EXISTS stays clean',
    Number(pSquatPre.unexpected_unique_constraints) === 0, pSquatPre);
  await db.exec(`DROP TABLE public.p56_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p56_squat
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted unique index IF NOT EXISTS fails',
    Number(pRealVerify.extra) >= 1, pRealVerify);
  const pRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted unique index IF NOT EXISTS blocks',
    Number(pRealPre.unexpected_unique_constraints) === 1
      && Number(pRealPre.blockers) >= 1, pRealPre);
  await db.exec('DROP INDEX public.p56_squat');
  const pSquatClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after squatted-index restore',
    Number(pSquatClean.extra) === 0, pSquatClean);
  // 57H planted: auto-named sequence squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (post-rollback).
  await db.exec(`CREATE TABLE public.p57_squat (id serial);
    CREATE UNIQUE INDEX IF NOT EXISTS p57_squat_id_seq
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pAutoVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify auto-sequence-squatted unique index stays clean',
    Number(pAutoVerify.extra) === 0, pAutoVerify);
  const pAutoPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight auto-sequence-squatted unique index stays clean',
    Number(pAutoPre.unexpected_unique_constraints) === 0, pAutoPre);
  await db.exec(`DROP TABLE public.p57_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p57_squat_id_seq
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pAutoRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted auto-name unique index fails',
    Number(pAutoRealVerify.extra) >= 1, pAutoRealVerify);
  const pAutoRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted auto-name unique index blocks',
    Number(pAutoRealPre.unexpected_unique_constraints) === 1
      && Number(pAutoRealPre.blockers) >= 1, pAutoRealPre);
  await db.exec('DROP INDEX public.p57_squat_id_seq');
  const pAutoClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after auto-sequence-squat restore',
    Number(pAutoClean.extra) === 0, pAutoClean);

  // 58H planted: exclusion backing index squats CREATE UNIQUE
  // INDEX IF NOT EXISTS (post-rollback).
  await db.exec(`CREATE TABLE public.p58_squat
      (x int4range, EXCLUDE USING gist (x WITH &&));
    CREATE UNIQUE INDEX IF NOT EXISTS p58_squat_x_excl
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pExclVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify exclusion-squatted unique index stays clean',
    Number(pExclVerify.extra) === 0, pExclVerify);
  const pExclPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight exclusion-squatted unique index stays clean',
    Number(pExclPre.unexpected_unique_constraints) === 0, pExclPre);
  await db.exec(`DROP TABLE public.p58_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p58_squat_x_excl
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pExclRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted exclusion-name unique index fails',
    Number(pExclRealVerify.extra) >= 1, pExclRealVerify);
  const pExclRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted exclusion-name unique index blocks',
    Number(pExclRealPre.unexpected_unique_constraints) === 1
      && Number(pExclRealPre.blockers) >= 1, pExclRealPre);
  await db.exec('DROP INDEX public.p58_squat_x_excl');
  const pExclClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after exclusion-squat restore',
    Number(pExclClean.extra) === 0, pExclClean);

  // 59H planted: LIKE INCLUDING INDEXES copy squats CREATE UNIQUE
  // INDEX IF NOT EXISTS (copy auto-named p59_dst_x_idx).
  await db.exec(`CREATE TABLE public.p59_src (x text);
    CREATE INDEX p59_src_x_idx ON public.p59_src (x);
    CREATE TABLE public.p59_dst
      (LIKE public.p59_src INCLUDING INDEXES);
    CREATE UNIQUE INDEX IF NOT EXISTS p59_dst_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pLikeVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify LIKE-copy-squatted unique index stays clean',
    Number(pLikeVerify.extra) === 0,
    pLikeVerify);
  const pLikePre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight LIKE-copy-squatted unique index stays clean',
    Number(pLikePre.unexpected_unique_constraints) === 0,
    pLikePre);
  await db.exec(`DROP TABLE public.p59_dst;
    DROP TABLE public.p59_src;
    CREATE UNIQUE INDEX IF NOT EXISTS p59_dst_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pLikeRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted LIKE-copy-name unique index fails',
    Number(pLikeRealVerify.extra) >= 1,
    pLikeRealVerify);
  const pLikeRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted LIKE-copy-name unique index blocks',
    Number(pLikeRealPre.unexpected_unique_constraints) === 1
      && Number(pLikeRealPre.blockers) >= 1, pLikeRealPre);
  await db.exec('DROP INDEX public.p59_dst_x_idx');
  const pLikeClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after LIKE-copy-squat restore',
    Number(pLikeClean.extra) === 0,
    pLikeClean);

  // 60H planted: unnamed CREATE INDEX squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (auto-named p60_squat_x_idx).
  await db.exec(`CREATE TABLE public.p60_squat (x text);
    CREATE INDEX ON public.p60_squat (x);
    CREATE UNIQUE INDEX IF NOT EXISTS p60_squat_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pUnnamedVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unnamed-index-squatted unique index stays clean',
    Number(pUnnamedVerify.extra) === 0,
    pUnnamedVerify);
  const pUnnamedPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unnamed-index-squatted unique index stays clean',
    Number(pUnnamedPre.unexpected_unique_constraints) === 0,
    pUnnamedPre);
  await db.exec(`DROP TABLE public.p60_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p60_squat_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pUnnamedRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted unnamed-name unique index fails',
    Number(pUnnamedRealVerify.extra) >= 1,
    pUnnamedRealVerify);
  const pUnnamedRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted unnamed-name unique index blocks',
    Number(pUnnamedRealPre.unexpected_unique_constraints) === 1
      && Number(pUnnamedRealPre.blockers) >= 1,
    pUnnamedRealPre);
  await db.exec('DROP INDEX public.p60_squat_x_idx');
  const pUnnamedClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after unnamed-index-squat restore',
    Number(pUnnamedClean.extra) === 0,
    pUnnamedClean);

  // 61H planted: composite type squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (relkind c relation p61_squat_x_idx).
  await db.exec(`CREATE TYPE public.p61_squat_x_idx AS (a text);
    CREATE UNIQUE INDEX IF NOT EXISTS p61_squat_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pCompositeVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify composite-type-squatted unique index stays clean',
    Number(pCompositeVerify.extra) === 0,
    pCompositeVerify);
  const pCompositePre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight composite-type-squatted unique index stays clean',
    Number(pCompositePre.unexpected_unique_constraints) === 0,
    pCompositePre);
  await db.exec(`DROP TYPE public.p61_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p61_squat_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pCompositeRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted composite-name unique index fails',
    Number(pCompositeRealVerify.extra) >= 1,
    pCompositeRealVerify);
  const pCompositeRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted composite-name unique index blocks',
    Number(pCompositeRealPre.unexpected_unique_constraints) === 1
      && Number(pCompositeRealPre.blockers) >= 1,
    pCompositeRealPre);
  await db.exec('DROP INDEX public.p61_squat_x_idx');
  const pCompositeClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after composite-type-squat restore',
    Number(pCompositeClean.extra) === 0,
    pCompositeClean);

  // 62H planted: ALTER-added identity sequence squats CREATE
  // UNIQUE INDEX IF NOT EXISTS (sequence p62_squat_x_seq).
  await db.exec(`CREATE TABLE public.p62_squat (x int NOT NULL);
    ALTER TABLE public.p62_squat ALTER COLUMN x
      ADD GENERATED ALWAYS AS IDENTITY;
    CREATE UNIQUE INDEX IF NOT EXISTS p62_squat_x_seq
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pIdentityVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify identity-sequence-squatted unique index stays clean',
    Number(pIdentityVerify.extra) === 0,
    pIdentityVerify);
  const pIdentityPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight identity-sequence-squatted unique index stays clean',
    Number(pIdentityPre.unexpected_unique_constraints) === 0,
    pIdentityPre);
  await db.exec(`ALTER TABLE public.p62_squat ALTER COLUMN x DROP IDENTITY;
    CREATE UNIQUE INDEX IF NOT EXISTS p62_squat_x_seq
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pIdentityRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted identity-name unique index fails',
    Number(pIdentityRealVerify.extra) >= 1,
    pIdentityRealVerify);
  const pIdentityRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted identity-name unique index blocks',
    Number(pIdentityRealPre.unexpected_unique_constraints) === 1
      && Number(pIdentityRealPre.blockers) >= 1,
    pIdentityRealPre);
  await db.exec('DROP INDEX public.p62_squat_x_seq;'
    + ' DROP TABLE public.p62_squat');
  const pIdentityClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after identity-sequence-squat restore',
    Number(pIdentityClean.extra) === 0,
    pIdentityClean);

  // 63H planted: ADD COLUMN IF NOT EXISTS on the existing
  // expected column, UNIQUE in its definition -- NOTICE no-op.
  await db.exec(`ALTER TABLE public."PlatformSetting"
    ADD COLUMN IF NOT EXISTS "updatedAt" timestamp(3) UNIQUE`);
  const pAddColVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify add-column-if-not-exists unique stays clean',
    Number(pAddColVerify.extra) === 0,
    pAddColVerify);
  const pAddColPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight add-column-if-not-exists unique stays clean',
    Number(pAddColPre.unexpected_unique_constraints) === 0,
    pAddColPre);
  await db.exec(`ALTER TABLE public."PlatformSetting"
    ADD CONSTRAINT p63_updatedat_unique UNIQUE ("updatedAt", key)`);
  const pAddColRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify direct unique constraint fails',
    Number(pAddColRealVerify.extra) >= 1,
    pAddColRealVerify);
  const pAddColRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight direct unique constraint blocks',
    Number(pAddColRealPre.unexpected_unique_constraints) === 1
      && Number(pAddColRealPre.blockers) >= 1,
    pAddColRealPre);
  await db.exec(`ALTER TABLE public."PlatformSetting"
    DROP CONSTRAINT p63_updatedat_unique`);
  const pAddColClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after add-column plant restore',
    Number(pAddColClean.extra) === 0,
    pAddColClean);

  // 64H planted: ADD IF NOT EXISTS (no COLUMN keyword) on the existing
  // expected column, UNIQUE in its definition -- NOTICE no-op.
  await db.exec(`ALTER TABLE public."PlatformSetting"
    ADD IF NOT EXISTS "updatedAt" timestamp(3) UNIQUE`);
  const pAddNoColVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify add-no-column-if-not-exists unique stays clean',
    Number(pAddNoColVerify.extra) === 0,
    pAddNoColVerify);
  const pAddNoColPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight add-no-column-if-not-exists unique stays clean',
    Number(pAddNoColPre.unexpected_unique_constraints) === 0,
    pAddNoColPre);
  await db.exec(`ALTER TABLE public."PlatformSetting"
    ADD CONSTRAINT p64_updatedat_unique UNIQUE ("updatedAt", key)`);
  const pAddNoColRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify direct unique constraint (64H) fails',
    Number(pAddNoColRealVerify.extra) >= 1,
    pAddNoColRealVerify);
  const pAddNoColRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight direct unique constraint (64H) blocks',
    Number(pAddNoColRealPre.unexpected_unique_constraints) === 1
      && Number(pAddNoColRealPre.blockers) >= 1,
    pAddNoColRealPre);
  await db.exec(`ALTER TABLE public."PlatformSetting"
    DROP CONSTRAINT p64_updatedat_unique`);
  const pAddNoColClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after add-no-column plant restore',
    Number(pAddNoColClean.extra) === 0,
    pAddNoColClean);

  // 65H planted: SELECT INTO table squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (real table p65_squat_x_idx).
  await db.exec(`SELECT 1 AS x INTO public.p65_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p65_squat_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pSelectIntoVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify select-into-squatted unique index stays clean',
    Number(pSelectIntoVerify.extra) === 0,
    pSelectIntoVerify);
  const pSelectIntoPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight select-into-squatted unique index stays clean',
    Number(pSelectIntoPre.unexpected_unique_constraints) === 0,
    pSelectIntoPre);
  await db.exec(`DROP TABLE public.p65_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p65_squat_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pSelectIntoRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted select-into-name unique index fails',
    Number(pSelectIntoRealVerify.extra) >= 1,
    pSelectIntoRealVerify);
  const pSelectIntoRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted select-into-name unique index blocks',
    Number(pSelectIntoRealPre.unexpected_unique_constraints) === 1
      && Number(pSelectIntoRealPre.blockers) >= 1,
    pSelectIntoRealPre);
  await db.exec('DROP INDEX public.p65_squat_x_idx');
  const pSelectIntoClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after select-into-squat restore',
    Number(pSelectIntoClean.extra) === 0,
    pSelectIntoClean);

  // 66H planted: CREATE RECURSIVE VIEW squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (real view p66_squat_x_idx, relkind v).
  await db.exec(`CREATE RECURSIVE VIEW public.p66_squat_x_idx (x) AS
      SELECT 1 UNION ALL SELECT x + 1 FROM p66_squat_x_idx WHERE x < 3;
    CREATE UNIQUE INDEX IF NOT EXISTS p66_squat_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pRecViewVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify recursive-view-squatted unique index stays clean',
    Number(pRecViewVerify.extra) === 0,
    pRecViewVerify);
  const pRecViewPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight recursive-view-squatted unique index stays clean',
    Number(pRecViewPre.unexpected_unique_constraints) === 0,
    pRecViewPre);
  await db.exec(`DROP VIEW public.p66_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p66_squat_x_idx
      ON public."PlatformSetting" ("updatedAt", key)`);
  const pRecViewRealVerify = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify unsquatted recursive-view-name unique index fails',
    Number(pRecViewRealVerify.extra) >= 1,
    pRecViewRealVerify);
  const pRecViewRealPre = await one(db, sql('preflight-platform-api.sql'));
  ok('platform preflight unsquatted recursive-view-name unique index blocks',
    Number(pRecViewRealPre.unexpected_unique_constraints) === 1
      && Number(pRecViewRealPre.blockers) >= 1,
    pRecViewRealPre);
  await db.exec('DROP INDEX public.p66_squat_x_idx');
  const pRecViewClean = await one(db, sql('verify-platform-api.sql'));
  ok('platform verify clean after recursive-view-squat restore',
    Number(pRecViewClean.extra) === 0,
    pRecViewClean);
  await db.close();
}

// --- auth-service: 6 triggers, 1 function ---------------------------------
{
  const db = await generic('auth-service', {
    continueOnError: false, expectApplied: 5, expectFailures: [],
    triggers: 6, functions: 1,
    sample: { table: 'login_lockout', trigger: 'updated_at_touch' },
    behaviour: async (db) => {
      await db.query(
        `INSERT INTO login_lockout(email,"failedAttempts","updatedAt")
         VALUES ('p37h@example.com',1,'2020-01-01 00:00:00')`);
      await db.query(`UPDATE login_lockout SET "failedAttempts"=2 WHERE email='p37h@example.com'`);
      const stamped = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout WHERE email='p37h@example.com'`)).u;
      ok('auth raw UPDATE stamps updatedAt', !stamped.startsWith('2020'), stamped);
      // 42H: explicit preserved + UPSERT stamp (backend/platform before).
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2021-06-01 12:00:00'
         WHERE email='p37h@example.com'`);
      const aExplicit = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth explicit updatedAt preserved',
        aExplicit.startsWith('2021-06-01'), aExplicit);
      await db.query(
        `INSERT INTO login_lockout(email,"failedAttempts","updatedAt")
         VALUES ('p37h@example.com',3,'2020-01-01 00:00:00')
         ON CONFLICT (email) DO UPDATE
           SET "failedAttempts"=EXCLUDED."failedAttempts"`);
      const aUpsert = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth UPSERT DO UPDATE stamps updatedAt',
        !aUpsert.startsWith('2020') && !aUpsert.startsWith('2021'), aUpsert);
      // 43H: MERGE stamp + no-op stamp (backend/platform before).
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2020-06-01 00:00:00'
         WHERE email='p37h@example.com'`);
      await db.query(
        `MERGE INTO login_lockout l USING (VALUES ('p37h@example.com',4)) AS s(email,n)
         ON l.email = s.email WHEN MATCHED THEN UPDATE SET "failedAttempts" = s.n`);
      const aMerge = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth MERGE matched UPDATE stamps updatedAt',
        !aMerge.startsWith('2020'), aMerge);
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2020-06-01 00:00:00'
         WHERE email='p37h@example.com'`);
      await db.query(
        `UPDATE login_lockout SET "failedAttempts"="failedAttempts"
         WHERE email='p37h@example.com'`);
      const aNoop = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth no-op UPDATE stamps updatedAt', !aNoop.startsWith('2020'), aNoop);
      // Nullable semantics (organizationRole.updatedAt is the one
      // nullable @updatedAt): INSERT NULL kept, raw update stamps from
      // NULL (NEW IS NOT DISTINCT FROM OLD), explicit NULL preserved.
      await db.query(
        `INSERT INTO organization(id,name,slug,"createdAt")
         VALUES ('org37h','P37H','p37h','2020-01-01 00:00:00')`);
      await db.query(
        `INSERT INTO "organizationRole"(id,"organizationId",role,permission,"updatedAt")
         VALUES ('or37h','org37h','admin','{}',NULL)`);
      const nulled = await one(db,
        `SELECT "updatedAt" IS NULL AS is_null FROM "organizationRole" WHERE id='or37h'`);
      ok('auth INSERT NULL nullable updatedAt kept', nulled.is_null === true, nulled);
      await db.query(`UPDATE "organizationRole" SET permission='{"a":1}' WHERE id='or37h'`);
      const restamped = await one(db,
        `SELECT "updatedAt" IS NOT NULL AS stamped FROM "organizationRole" WHERE id='or37h'`);
      ok('auth raw UPDATE stamps nullable updatedAt from NULL', restamped.stamped === true, restamped);
      await db.query(`UPDATE "organizationRole" SET "updatedAt"=NULL WHERE id='or37h'`);
      const renulled = await one(db,
        `SELECT "updatedAt" IS NULL AS is_null FROM "organizationRole" WHERE id='or37h'`);
      ok('auth explicit NULL updatedAt preserved', renulled.is_null === true, renulled);
      // 44H pinned edge: explicit NULL-to-NULL is IS NOT DISTINCT, so
      // it re-stamps (same accepted edge as explicit equal-old value).
      await db.query(`UPDATE "organizationRole" SET "updatedAt"=NULL WHERE id='or37h'`);
      const nullToNull = await one(db,
        `SELECT "updatedAt" IS NOT NULL AS stamped FROM "organizationRole" WHERE id='or37h'`);
      ok('auth explicit NULL-to-NULL re-stamps (accepted edge)',
        nullToNull.stamped === true, nullToNull);
      // 44H: TZ pin (backend/platform before).
      await db.exec(`SET TIME ZONE 'Asia/Dhaka'`);
      const aBefore = (await one(db,
        `SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS utc_now`)).utc_now;
      await db.query(
        `UPDATE login_lockout SET "failedAttempts"=5 WHERE email='p37h@example.com'`);
      const aStamp = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout WHERE email='p37h@example.com'`)).u;
      const aDrift = Math.abs(
        (new Date(aStamp.replace(' ', 'T') + 'Z').getTime() -
         new Date(aBefore).getTime()) / 1000);
      ok('auth raw UPDATE stamps UTC wall time despite session TZ Asia/Dhaka',
        aDrift < 120, { aStamp, aDrift });
      await db.exec(`SET TIME ZONE 'UTC'`);

      // 45H: UPDATE..FROM join is another raw-writer path.
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2019-06-01 00:00:00'
         WHERE email='p37h@example.com'`);
      await db.query(
        `UPDATE login_lockout l SET "failedAttempts"=s.n
         FROM (VALUES ('p37h@example.com', 6)) AS s(email, n)
         WHERE l.email = s.email`);
      const aFrom = await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`);
      ok('auth UPDATE..FROM stamps updatedAt',
        !aFrom.u.startsWith('2019'), aFrom);

      // 46H: explicit equal-old re-stamps (accepted edge) and
      // data-modifying CTE UPDATE stamps (backend before).
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2021-06-01 12:00:00'
         WHERE email='p37h@example.com'`);
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2021-06-01 12:00:00'
         WHERE email='p37h@example.com'`);
      const aEqualOld = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth explicit equal-old value re-stamps (accepted edge)',
        !aEqualOld.startsWith('2021-06-01'), aEqualOld);
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2019-06-01 00:00:00'
         WHERE email='p37h@example.com'`);
      await db.query(
        `WITH u AS (UPDATE login_lockout SET "failedAttempts"=7
                    WHERE email='p37h@example.com' RETURNING email)
         SELECT count(*) FROM u`);
      const aCte = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth CTE UPDATE stamps updatedAt', !aCte.startsWith('2019'), aCte);

      // 47H: replica-mode preserve, DO NOTHING preserve, RETURNING
      // stamped value, explicit DEFAULT on the nullable column.
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2019-06-01 00:00:00'
         WHERE email='p37h@example.com'`);
      await db.exec('BEGIN');
      await db.exec(`SET LOCAL session_replication_role = replica`);
      await db.query(
        `UPDATE login_lockout SET "failedAttempts"=8
         WHERE email='p37h@example.com'`);
      await db.exec('COMMIT');
      const aReplica = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth replica-mode UPDATE preserves source updatedAt (pinned)',
        aReplica.startsWith('2019-06-01'), aReplica);
      await db.query(
        `INSERT INTO login_lockout(email,"failedAttempts","updatedAt")
         VALUES ('p37h@example.com',9,'2020-01-01 00:00:00')
         ON CONFLICT (email) DO NOTHING`);
      const aDoNothing = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth ON CONFLICT DO NOTHING preserves stamp',
        aDoNothing.startsWith('2019-06-01'), aDoNothing);
      const aReturning = await one(db,
        `UPDATE login_lockout SET "failedAttempts"=10
         WHERE email='p37h@example.com'
         RETURNING "updatedAt"::text AS u`);
      ok('auth UPDATE..RETURNING returns stamped updatedAt',
        !aReturning.u.startsWith('2019'), aReturning);
      await db.query(
        `UPDATE "organizationRole" SET permission='{"b":1}' WHERE id='or37h'`);
      await db.query(
        `UPDATE "organizationRole" SET "updatedAt"=DEFAULT WHERE id='or37h'`);
      const aDefault = await one(db,
        `SELECT "updatedAt" IS NULL AS is_null FROM "organizationRole"
         WHERE id='or37h'`);
      ok('auth explicit DEFAULT on nullable updatedAt preserved as NULL',
        aDefault.is_null === true, aDefault);

      // 48H: multi-row stamp, INSERT..SELECT explicit kept,
      // updatable-view stamp (backend/platform pins before).
      await db.query(
        `INSERT INTO login_lockout(email,"failedAttempts","updatedAt")
         VALUES ('p48h@example.com',1,'2020-01-01 00:00:00')`);
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2020-06-01 00:00:00'
         WHERE email IN ('p37h@example.com','p48h@example.com')`);
      await db.query(
        `UPDATE login_lockout SET "failedAttempts"="failedAttempts"+1
         WHERE email IN ('p37h@example.com','p48h@example.com')`);
      const aMulti = (await db.query(
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email IN ('p37h@example.com','p48h@example.com')
         ORDER BY email`)).rows;
      ok('auth multi-row update stamps every row',
        aMulti.every((r) => !r.u.startsWith('2020')), aMulti);
      await db.query(
        `INSERT INTO login_lockout(email,"failedAttempts","updatedAt")
         SELECT 'p48h-copy@example.com', "failedAttempts",
                '2020-01-01 00:00:00'
         FROM login_lockout WHERE email='p37h@example.com'`);
      const aInsSel = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p48h-copy@example.com'`)).u;
      ok('auth INSERT..SELECT untouched (explicit value kept)',
        aInsSel.startsWith('2020-01-01'), aInsSel);
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2019-06-01 00:00:00'
         WHERE email='p37h@example.com'`);
      await db.exec(
        `CREATE VIEW public.p48_lockout_v AS SELECT * FROM public.login_lockout`);
      await db.query(
        `UPDATE public.p48_lockout_v SET "failedAttempts"=11
         WHERE email='p37h@example.com'`);
      await db.exec('DROP VIEW public.p48_lockout_v');
      const aView = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth UPDATE via updatable view stamps base row',
        !aView.startsWith('2019'), aView);
      // 49H: cursor positioned UPDATE + MERGE BY SOURCE stamps.
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2019-06-01 00:00:00'
         WHERE email='p37h@example.com'`);
      await db.exec('BEGIN');
      await db.exec(`DECLARE p49_cur CURSOR FOR
                       SELECT email FROM login_lockout
                       WHERE email='p37h@example.com' FOR UPDATE`);
      await db.exec('FETCH FROM p49_cur');
      await db.exec(`UPDATE login_lockout
                      SET "failedAttempts"="failedAttempts"+1
                      WHERE CURRENT OF p49_cur`);
      await db.exec('COMMIT');
      const aCursor = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth UPDATE WHERE CURRENT OF cursor stamps updatedAt',
        !aCursor.startsWith('2019'), aCursor);
      await db.query(
        `UPDATE login_lockout SET "updatedAt"='2019-06-01 00:00:00'
         WHERE email='p37h@example.com'`);
      await db.query(
        `MERGE INTO login_lockout d
         USING (VALUES ('other@example.com')) AS s(email)
         ON d.email = s.email
         WHEN NOT MATCHED BY SOURCE AND d.email = 'p37h@example.com'
           THEN UPDATE SET "failedAttempts" = 99`);
      const aBySource = (await one(db,
        `SELECT "updatedAt"::text AS u FROM login_lockout
         WHERE email='p37h@example.com'`)).u;
      ok('auth MERGE not-matched-by-source UPDATE stamps updatedAt',
        !aBySource.startsWith('2019'), aBySource);
    },
  });
  await plantedBlockers(db, 'auth-service', 'login_lockout');
  // 45H planted DEFAULT on expected column (post-rollback state).
  await db.exec(`ALTER TABLE public.login_lockout
                   ALTER COLUMN "updatedAt" SET DEFAULT '2000-01-01';`);
  const aDefVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify planted updatedAt DEFAULT fails',
    Number(aDefVerify.extra) >= 1, aDefVerify);
  const aDefPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight planted updatedAt DEFAULT blocks',
    Number(aDefPre.default_mismatches) === 1 && Number(aDefPre.blockers) >= 1,
    aDefPre);
  await db.exec(`ALTER TABLE public.login_lockout
                   ALTER COLUMN "updatedAt" DROP DEFAULT;`);
  // 46H planted NOT NULL drop (post-rollback state).
  await db.exec(`ALTER TABLE public.login_lockout
                   ALTER COLUMN "updatedAt" DROP NOT NULL;`);
  const aNnVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify planted updatedAt NOT NULL drop fails',
    Number(aNnVerify.extra) >= 1, aNnVerify);
  const aNnPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight planted updatedAt NOT NULL drop blocks',
    Number(aNnPre.notnull_mismatches) === 1 && Number(aNnPre.blockers) >= 1,
    aNnPre);
  await db.exec(`ALTER TABLE public.login_lockout
                   ALTER COLUMN "updatedAt" SET NOT NULL;`);
  // 49H planted inheritance child (post-rollback state).
  await db.exec(
    'CREATE TABLE public.p49_lockout_child () INHERITS (public.login_lockout)');
  const aInhVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify planted inheritance child fails',
    Number(aInhVerify.extra) >= 1, aInhVerify);
  const aInhPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight planted inheritance child blocks',
    Number(aInhPre.unexpected_inheritance) === 1
      && Number(aInhPre.blockers) >= 1, aInhPre);
  await db.exec('DROP TABLE public.p49_lockout_child');
  // 51H planted: ENABLE RLS with no policy = deny-all (post-rollback).
  await db.exec('ALTER TABLE public.login_lockout ENABLE ROW LEVEL SECURITY');
  const aRlsVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify planted RLS enable without policy fails',
    Number(aRlsVerify.extra) >= 1, aRlsVerify);
  const aRlsPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight planted RLS enable without policy blocks',
    Number(aRlsPre.unexpected_rls) === 1 && Number(aRlsPre.blockers) >= 1,
    aRlsPre);
  await db.exec('ALTER TABLE public.login_lockout DISABLE ROW LEVEL SECURITY');
  // 52H planted: FK from updatedAt (post-rollback state).
  await db.exec(`CREATE TABLE public.p52_ref (u timestamp(3) PRIMARY KEY);
    ALTER TABLE public.login_lockout ADD CONSTRAINT p52_fk
      FOREIGN KEY ("updatedAt") REFERENCES public.p52_ref (u) NOT VALID`);
  const aFkVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify planted FK from updatedAt fails',
    Number(aFkVerify.extra) >= 1, aFkVerify);
  const aFkPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight planted FK from updatedAt blocks',
    Number(aFkPre.unexpected_fk_constraints) === 1
      && Number(aFkPre.blockers) >= 1, aFkPre);
  await db.exec(`ALTER TABLE public.login_lockout DROP CONSTRAINT p52_fk;
    DROP TABLE public.p52_ref`);
  // 54H planted: expression exclusion on updatedAt (post-rollback).
  await db.exec(
    `ALTER TABLE public.login_lockout ADD CONSTRAINT p54_excl
       EXCLUDE USING gist
         (tsrange("updatedAt", "updatedAt") WITH &&)`);
  const aExVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify planted expression exclusion on updatedAt fails',
    Number(aExVerify.extra) >= 1, aExVerify);
  const aExPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight planted expression exclusion on updatedAt blocks',
    Number(aExPre.unexpected_unique_constraints) === 1
      && Number(aExPre.blockers) >= 1, aExPre);
  await db.exec('ALTER TABLE public.login_lockout DROP CONSTRAINT p54_excl');
  // 55H planted: unique via USING INDEX adoption (post-rollback).
  await db.exec(
    `CREATE UNIQUE INDEX p55_tmp
       ON public.login_lockout ("updatedAt", email);
     ALTER TABLE public.login_lockout ADD CONSTRAINT p55_uq
       UNIQUE USING INDEX p55_tmp`);
  const aAdoptVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify planted unique via USING INDEX adoption fails',
    Number(aAdoptVerify.extra) >= 1, aAdoptVerify);
  const aAdoptPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight planted unique via USING INDEX adoption blocks',
    Number(aAdoptPre.unexpected_unique_constraints) === 1
      && Number(aAdoptPre.blockers) >= 1, aAdoptPre);
  await db.exec('ALTER TABLE public.login_lockout DROP CONSTRAINT p55_uq');
  const aAdoptClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after USING INDEX adoption restore',
    Number(aAdoptClean.extra) === 0, aAdoptClean);
  // 56H planted: squatted CREATE UNIQUE INDEX IF NOT EXISTS
  // (post-rollback).
  await db.exec(`CREATE TABLE public.p56_squat (a text);
    CREATE UNIQUE INDEX IF NOT EXISTS p56_squat
      ON public.login_lockout ("updatedAt", email)`);
  const aSquatVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify squatted unique index IF NOT EXISTS stays clean',
    Number(aSquatVerify.extra) === 0, aSquatVerify);
  const aSquatPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight squatted unique index IF NOT EXISTS stays clean',
    Number(aSquatPre.unexpected_unique_constraints) === 0, aSquatPre);
  await db.exec(`DROP TABLE public.p56_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p56_squat
      ON public.login_lockout ("updatedAt", email)`);
  const aRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted unique index IF NOT EXISTS fails',
    Number(aRealVerify.extra) >= 1, aRealVerify);
  const aRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted unique index IF NOT EXISTS blocks',
    Number(aRealPre.unexpected_unique_constraints) === 1
      && Number(aRealPre.blockers) >= 1, aRealPre);
  await db.exec('DROP INDEX public.p56_squat');
  const aSquatClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after squatted-index restore',
    Number(aSquatClean.extra) === 0, aSquatClean);
  // 57H planted: auto-named sequence squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (post-rollback).
  await db.exec(`CREATE TABLE public.p57_squat (id serial);
    CREATE UNIQUE INDEX IF NOT EXISTS p57_squat_id_seq
      ON public.login_lockout ("updatedAt", email)`);
  const aAutoVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify auto-sequence-squatted unique index stays clean',
    Number(aAutoVerify.extra) === 0, aAutoVerify);
  const aAutoPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight auto-sequence-squatted unique index stays clean',
    Number(aAutoPre.unexpected_unique_constraints) === 0, aAutoPre);
  await db.exec(`DROP TABLE public.p57_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p57_squat_id_seq
      ON public.login_lockout ("updatedAt", email)`);
  const aAutoRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted auto-name unique index fails',
    Number(aAutoRealVerify.extra) >= 1, aAutoRealVerify);
  const aAutoRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted auto-name unique index blocks',
    Number(aAutoRealPre.unexpected_unique_constraints) === 1
      && Number(aAutoRealPre.blockers) >= 1, aAutoRealPre);
  await db.exec('DROP INDEX public.p57_squat_id_seq');
  const aAutoClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after auto-sequence-squat restore',
    Number(aAutoClean.extra) === 0, aAutoClean);

  // 58H planted: exclusion backing index squats CREATE UNIQUE
  // INDEX IF NOT EXISTS (post-rollback).
  await db.exec(`CREATE TABLE public.p58_squat
      (x int4range, EXCLUDE USING gist (x WITH &&));
    CREATE UNIQUE INDEX IF NOT EXISTS p58_squat_x_excl
      ON public.login_lockout ("updatedAt", email)`);
  const aExclVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify exclusion-squatted unique index stays clean',
    Number(aExclVerify.extra) === 0, aExclVerify);
  const aExclPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight exclusion-squatted unique index stays clean',
    Number(aExclPre.unexpected_unique_constraints) === 0, aExclPre);
  await db.exec(`DROP TABLE public.p58_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p58_squat_x_excl
      ON public.login_lockout ("updatedAt", email)`);
  const aExclRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted exclusion-name unique index fails',
    Number(aExclRealVerify.extra) >= 1, aExclRealVerify);
  const aExclRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted exclusion-name unique index blocks',
    Number(aExclRealPre.unexpected_unique_constraints) === 1
      && Number(aExclRealPre.blockers) >= 1, aExclRealPre);
  await db.exec('DROP INDEX public.p58_squat_x_excl');
  const aExclClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after exclusion-squat restore',
    Number(aExclClean.extra) === 0, aExclClean);

  // 59H planted: LIKE INCLUDING INDEXES copy squats CREATE UNIQUE
  // INDEX IF NOT EXISTS (copy auto-named p59_dst_x_idx).
  await db.exec(`CREATE TABLE public.p59_src (x text);
    CREATE INDEX p59_src_x_idx ON public.p59_src (x);
    CREATE TABLE public.p59_dst
      (LIKE public.p59_src INCLUDING INDEXES);
    CREATE UNIQUE INDEX IF NOT EXISTS p59_dst_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aLikeVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify LIKE-copy-squatted unique index stays clean',
    Number(aLikeVerify.extra) === 0,
    aLikeVerify);
  const aLikePre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight LIKE-copy-squatted unique index stays clean',
    Number(aLikePre.unexpected_unique_constraints) === 0,
    aLikePre);
  await db.exec(`DROP TABLE public.p59_dst;
    DROP TABLE public.p59_src;
    CREATE UNIQUE INDEX IF NOT EXISTS p59_dst_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aLikeRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted LIKE-copy-name unique index fails',
    Number(aLikeRealVerify.extra) >= 1,
    aLikeRealVerify);
  const aLikeRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted LIKE-copy-name unique index blocks',
    Number(aLikeRealPre.unexpected_unique_constraints) === 1
      && Number(aLikeRealPre.blockers) >= 1, aLikeRealPre);
  await db.exec('DROP INDEX public.p59_dst_x_idx');
  const aLikeClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after LIKE-copy-squat restore',
    Number(aLikeClean.extra) === 0,
    aLikeClean);

  // 60H planted: unnamed CREATE INDEX squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (auto-named p60_squat_x_idx).
  await db.exec(`CREATE TABLE public.p60_squat (x text);
    CREATE INDEX ON public.p60_squat (x);
    CREATE UNIQUE INDEX IF NOT EXISTS p60_squat_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aUnnamedVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unnamed-index-squatted unique index stays clean',
    Number(aUnnamedVerify.extra) === 0,
    aUnnamedVerify);
  const aUnnamedPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unnamed-index-squatted unique index stays clean',
    Number(aUnnamedPre.unexpected_unique_constraints) === 0,
    aUnnamedPre);
  await db.exec(`DROP TABLE public.p60_squat;
    CREATE UNIQUE INDEX IF NOT EXISTS p60_squat_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aUnnamedRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted unnamed-name unique index fails',
    Number(aUnnamedRealVerify.extra) >= 1,
    aUnnamedRealVerify);
  const aUnnamedRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted unnamed-name unique index blocks',
    Number(aUnnamedRealPre.unexpected_unique_constraints) === 1
      && Number(aUnnamedRealPre.blockers) >= 1,
    aUnnamedRealPre);
  await db.exec('DROP INDEX public.p60_squat_x_idx');
  const aUnnamedClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after unnamed-index-squat restore',
    Number(aUnnamedClean.extra) === 0,
    aUnnamedClean);

  // 61H planted: composite type squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (relkind c relation p61_squat_x_idx).
  await db.exec(`CREATE TYPE public.p61_squat_x_idx AS (a text);
    CREATE UNIQUE INDEX IF NOT EXISTS p61_squat_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aCompositeVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify composite-type-squatted unique index stays clean',
    Number(aCompositeVerify.extra) === 0,
    aCompositeVerify);
  const aCompositePre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight composite-type-squatted unique index stays clean',
    Number(aCompositePre.unexpected_unique_constraints) === 0,
    aCompositePre);
  await db.exec(`DROP TYPE public.p61_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p61_squat_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aCompositeRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted composite-name unique index fails',
    Number(aCompositeRealVerify.extra) >= 1,
    aCompositeRealVerify);
  const aCompositeRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted composite-name unique index blocks',
    Number(aCompositeRealPre.unexpected_unique_constraints) === 1
      && Number(aCompositeRealPre.blockers) >= 1,
    aCompositeRealPre);
  await db.exec('DROP INDEX public.p61_squat_x_idx');
  const aCompositeClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after composite-type-squat restore',
    Number(aCompositeClean.extra) === 0,
    aCompositeClean);

  // 62H planted: ALTER-added identity sequence squats CREATE
  // UNIQUE INDEX IF NOT EXISTS (sequence p62_squat_x_seq).
  await db.exec(`CREATE TABLE public.p62_squat (x int NOT NULL);
    ALTER TABLE public.p62_squat ALTER COLUMN x
      ADD GENERATED ALWAYS AS IDENTITY;
    CREATE UNIQUE INDEX IF NOT EXISTS p62_squat_x_seq
      ON public.login_lockout ("updatedAt", email)`);
  const aIdentityVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify identity-sequence-squatted unique index stays clean',
    Number(aIdentityVerify.extra) === 0,
    aIdentityVerify);
  const aIdentityPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight identity-sequence-squatted unique index stays clean',
    Number(aIdentityPre.unexpected_unique_constraints) === 0,
    aIdentityPre);
  await db.exec(`ALTER TABLE public.p62_squat ALTER COLUMN x DROP IDENTITY;
    CREATE UNIQUE INDEX IF NOT EXISTS p62_squat_x_seq
      ON public.login_lockout ("updatedAt", email)`);
  const aIdentityRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted identity-name unique index fails',
    Number(aIdentityRealVerify.extra) >= 1,
    aIdentityRealVerify);
  const aIdentityRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted identity-name unique index blocks',
    Number(aIdentityRealPre.unexpected_unique_constraints) === 1
      && Number(aIdentityRealPre.blockers) >= 1,
    aIdentityRealPre);
  await db.exec('DROP INDEX public.p62_squat_x_seq;'
    + ' DROP TABLE public.p62_squat');
  const aIdentityClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after identity-sequence-squat restore',
    Number(aIdentityClean.extra) === 0,
    aIdentityClean);

  // 63H planted: ADD COLUMN IF NOT EXISTS on the existing
  // expected column, UNIQUE in its definition -- NOTICE no-op.
  await db.exec(`ALTER TABLE public.login_lockout
    ADD COLUMN IF NOT EXISTS "updatedAt" timestamp(3) UNIQUE`);
  const aAddColVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify add-column-if-not-exists unique stays clean',
    Number(aAddColVerify.extra) === 0,
    aAddColVerify);
  const aAddColPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight add-column-if-not-exists unique stays clean',
    Number(aAddColPre.unexpected_unique_constraints) === 0,
    aAddColPre);
  await db.exec(`ALTER TABLE public.login_lockout
    ADD CONSTRAINT p63_updatedat_unique UNIQUE ("updatedAt", email)`);
  const aAddColRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify direct unique constraint fails',
    Number(aAddColRealVerify.extra) >= 1,
    aAddColRealVerify);
  const aAddColRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight direct unique constraint blocks',
    Number(aAddColRealPre.unexpected_unique_constraints) === 1
      && Number(aAddColRealPre.blockers) >= 1,
    aAddColRealPre);
  await db.exec(`ALTER TABLE public.login_lockout
    DROP CONSTRAINT p63_updatedat_unique`);
  const aAddColClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after add-column plant restore',
    Number(aAddColClean.extra) === 0,
    aAddColClean);

  // 64H planted: ADD IF NOT EXISTS (no COLUMN keyword) on the existing
  // expected column, UNIQUE in its definition -- NOTICE no-op.
  await db.exec(`ALTER TABLE public.login_lockout
    ADD IF NOT EXISTS "updatedAt" timestamp(3) UNIQUE`);
  const aAddNoColVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify add-no-column-if-not-exists unique stays clean',
    Number(aAddNoColVerify.extra) === 0,
    aAddNoColVerify);
  const aAddNoColPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight add-no-column-if-not-exists unique stays clean',
    Number(aAddNoColPre.unexpected_unique_constraints) === 0,
    aAddNoColPre);
  await db.exec(`ALTER TABLE public.login_lockout
    ADD CONSTRAINT p64_updatedat_unique UNIQUE ("updatedAt", email)`);
  const aAddNoColRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify direct unique constraint (64H) fails',
    Number(aAddNoColRealVerify.extra) >= 1,
    aAddNoColRealVerify);
  const aAddNoColRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight direct unique constraint (64H) blocks',
    Number(aAddNoColRealPre.unexpected_unique_constraints) === 1
      && Number(aAddNoColRealPre.blockers) >= 1,
    aAddNoColRealPre);
  await db.exec(`ALTER TABLE public.login_lockout
    DROP CONSTRAINT p64_updatedat_unique`);
  const aAddNoColClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after add-no-column plant restore',
    Number(aAddNoColClean.extra) === 0,
    aAddNoColClean);

  // 65H planted: SELECT INTO table squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (real table p65_squat_x_idx).
  await db.exec(`SELECT 1 AS x INTO public.p65_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p65_squat_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aSelectIntoVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify select-into-squatted unique index stays clean',
    Number(aSelectIntoVerify.extra) === 0,
    aSelectIntoVerify);
  const aSelectIntoPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight select-into-squatted unique index stays clean',
    Number(aSelectIntoPre.unexpected_unique_constraints) === 0,
    aSelectIntoPre);
  await db.exec(`DROP TABLE public.p65_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p65_squat_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aSelectIntoRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted select-into-name unique index fails',
    Number(aSelectIntoRealVerify.extra) >= 1,
    aSelectIntoRealVerify);
  const aSelectIntoRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted select-into-name unique index blocks',
    Number(aSelectIntoRealPre.unexpected_unique_constraints) === 1
      && Number(aSelectIntoRealPre.blockers) >= 1,
    aSelectIntoRealPre);
  await db.exec('DROP INDEX public.p65_squat_x_idx');
  const aSelectIntoClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after select-into-squat restore',
    Number(aSelectIntoClean.extra) === 0,
    aSelectIntoClean);

  // 66H planted: CREATE RECURSIVE VIEW squats CREATE UNIQUE INDEX
  // IF NOT EXISTS (real view p66_squat_x_idx, relkind v).
  await db.exec(`CREATE RECURSIVE VIEW public.p66_squat_x_idx (x) AS
      SELECT 1 UNION ALL SELECT x + 1 FROM p66_squat_x_idx WHERE x < 3;
    CREATE UNIQUE INDEX IF NOT EXISTS p66_squat_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aRecViewVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify recursive-view-squatted unique index stays clean',
    Number(aRecViewVerify.extra) === 0,
    aRecViewVerify);
  const aRecViewPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight recursive-view-squatted unique index stays clean',
    Number(aRecViewPre.unexpected_unique_constraints) === 0,
    aRecViewPre);
  await db.exec(`DROP VIEW public.p66_squat_x_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS p66_squat_x_idx
      ON public.login_lockout ("updatedAt", email)`);
  const aRecViewRealVerify = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify unsquatted recursive-view-name unique index fails',
    Number(aRecViewRealVerify.extra) >= 1,
    aRecViewRealVerify);
  const aRecViewRealPre = await one(db, sql('preflight-auth-service.sql'));
  ok('auth preflight unsquatted recursive-view-name unique index blocks',
    Number(aRecViewRealPre.unexpected_unique_constraints) === 1
      && Number(aRecViewRealPre.blockers) >= 1,
    aRecViewRealPre);
  await db.exec('DROP INDEX public.p66_squat_x_idx');
  const aRecViewClean = await one(db, sql('verify-auth-service.sql'));
  ok('auth verify clean after recursive-view-squat restore',
    Number(aRecViewClean.extra) === 0,
    aRecViewClean);
  await db.close();
}

console.log(`golden updated-at-trigger: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
