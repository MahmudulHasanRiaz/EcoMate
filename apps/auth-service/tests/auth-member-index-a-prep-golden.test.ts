// Packet 38 batch F Member index A prep proof, verification
// hardened packet 39 batch E: single-statement prep files, exact
// pg_get_indexdef/btree/non-partial catalog, duplicate insert AFTER
// composite (functional non-unique), parameterized plan, README
// staging pre-check queries executed verbatim in scratch,
// apply->rollback->re-apply->rollback cycle, FKs unchanged.
//
// The prep migration/rollback live in docs/prep/member-index-a/ --
// deliberately NOT under prisma/migrations/, because startup.sh runs
// `prisma migrate deploy` every boot and landing there would be live
// DDL on next deploy. This file proves:
//  1. (unit, always) prep is unapplied: no migration creates the
//     composite, Drizzle schema.ts still follows live DDL, drift
//     allowlist entry still present, Prisma declaration intact.
//  2. (golden, AUTH_DRIZZLE_GOLDEN=1) migration.sql + rollback.sql
//     applied VERBATIM in embedded-PG scratch on exact live
//     migration DDL: catalog/plan/rows/duplicates/TZ contract, then
//     rollback returns the exact baseline catalog.
// Run golden BOTH TZ=UTC and TZ=Asia/Dhaka, --test-concurrency=1
// with other embedded-PG goldens. No live DDL anywhere.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from 'pg';
import { bootGoldenDb } from '../../backend/test/golden/embedded-pg.js';
import { AuthDrizzleDb } from '../src/database/auth-db.js';

const COMPOSITE = 'member_organizationId_userId_idx';
const PREP_DIR = join(process.cwd(), 'docs', 'prep', 'member-index-a');
const ENABLED = process.env.AUTH_DRIZZLE_GOLDEN === '1';

test('member A prep is unapplied: no live migration, pins intact', () => {
  const migrationSql = readFileSync(join(PREP_DIR, 'migration.sql'), 'utf8');
  const rollbackSql = readFileSync(join(PREP_DIR, 'rollback.sql'), 'utf8');
  assert.ok(existsSync(join(PREP_DIR, 'README.md')), 'apply README present');
  // Exact Prisma-generated form, tx-safe (no CONCURRENTLY / IF EXISTS
  // masking a changed live shape).
  assert.ok(
    migrationSql.includes(
      `CREATE INDEX "${COMPOSITE}" ON "member"("organizationId", "userId");`,
    ),
    'prep migration statement exact',
  );
  const statements = migrationSql
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('--'))
    .join('\n');
  assert.ok(!/CONCURRENTLY|IF NOT EXISTS/.test(statements), 'plain form only');
  assert.ok(
    rollbackSql.includes(`DROP INDEX "${COMPOSITE}";`),
    'prep rollback statement exact',
  );
  const rollbackStmts = rollbackSql
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('--'))
    .join('\n');
  assert.ok(
    !/CONCURRENTLY|IF EXISTS/.test(rollbackStmts),
    'rollback plain form only (no masking a changed live shape)',
  );
  // Exactly one statement per prep file; no UNIQUE anywhere.
  for (const [label, stmts] of [
    ['migration', statements],
    ['rollback', rollbackStmts],
  ] as const) {
    assert.equal(
      stmts.split(';').filter((s) => s.trim()).length,
      1,
      `${label}.sql single statement`,
    );
    assert.ok(!/\bUNIQUE\b/i.test(stmts), `${label}.sql non-unique`);
  }
  // README carries the staging pre-check + every apply companion, so
  // the coordinator sequence cannot silently lose a step.
  const readme = readFileSync(join(PREP_DIR, 'README.md'), 'utf8');
  for (const needle of [
    'pg_indexes',
    'pg_total_relation_size',
    'prisma migrate status',
    'src/database/schema.ts',
    'scripts/drizzle-drift-allowlist.json',
    'auth-member-index-a-prep-golden',
    'never edit the applied migration',
  ]) {
    assert.ok(readme.includes(needle), `README mentions ${needle}`);
  }

  // Nothing under prisma/migrations/ creates the composite yet.
  const migrationsDir = join(process.cwd(), 'prisma', 'migrations');
  for (const dir of readdirSync(migrationsDir).filter((d) => /^\d/.test(d))) {
    const sql = readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8');
    assert.ok(!sql.includes(COMPOSITE), `${dir} must not create composite (prep only)`);
  }
  // Prisma declaration (the thing A satisfies) still present; Drizzle
  // schema still follows live DDL (companion edit owed at apply).
  const prismaSchema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8');
  assert.ok(prismaSchema.includes('@@index([organizationId, userId])'));
  const drizzleSchema = readFileSync(
    join(process.cwd(), 'src', 'database', 'schema.ts'),
    'utf8',
  );
  assert.ok(
    !drizzleSchema.includes(`index('${COMPOSITE}')`),
    'schema.ts companion not applied early (would fake drift-gate truth)',
  );
  // Shared drift allowlist still carries the entry (coordinator
  // removes it in the apply change; this batch must not edit it).
  const allowlist = JSON.parse(
    readFileSync(join(process.cwd(), '..', '..', 'scripts', 'drizzle-drift-allowlist.json'), 'utf8'),
  ) as { indexDrift: Array<{ app: string; name: string; expires: string }> };
  const entry = allowlist.indexDrift.find(
    (e) => e.app === 'auth-service' && e.name === COMPOSITE,
  );
  assert.equal(entry?.expires, '2027-02-01', 'allowlist entry untouched');
  assert.equal(
    (entry as { owner?: string })?.owner,
    'Boss/coordinator',
    'allowlist owner untouched',
  );
  // Prisma Member declares exactly the 3 indexes A reconciles, and
  // the newest migration is the one README orders A after.
  const memberBlock = prismaSchema.slice(
    prismaSchema.indexOf('model Member'),
    prismaSchema.indexOf('model Invitation'),
  );
  assert.deepEqual(
    [...memberBlock.matchAll(/@@index\(\[([^\]]+)\]\)/g)].map((m) => m[1]),
    ['organizationId', 'userId', 'organizationId, userId'],
    'member @@index declarations exact',
  );
  const migrationDirs = readdirSync(migrationsDir)
    .filter((d) => /^\d/.test(d))
    .sort();
  assert.equal(
    migrationDirs[migrationDirs.length - 1],
    '20261209090000_auth_index_hygiene',
    'README apply ordering anchor is still the latest migration',
  );
});

test(
  'member A prep golden: verbatim migration + rollback in scratch',
  { skip: !ENABLED && 'set AUTH_DRIZZLE_GOLDEN=1 to run' },
  async () => {
    let checks = 0;
    const check = (cond: unknown, label: string) => {
      checks += 1;
      assert.ok(cond, label);
    };
    const eq = (actual: unknown, expected: unknown, label: string) => {
      checks += 1;
      assert.deepEqual(actual, expected, label);
    };

    const golden = await bootGoldenDb();
    let authDb: AuthDrizzleDb | null = null;
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      const migrationsDir = join(process.cwd(), 'prisma', 'migrations');
      const ddl = readdirSync(migrationsDir)
        .filter((d) => /^\d/.test(d))
        .sort()
        .map((d) => readFileSync(join(migrationsDir, d, 'migration.sql'), 'utf8'))
        .join('\n');
      await owner.connect();
      await owner.query(ddl);
      await owner.query(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ecomate_app',
      );

      const memberIndexes = async () =>
        (
          await owner.query<{
            indexname: string;
            indisunique: boolean;
            indisvalid: boolean;
            cols: string;
          }>(
            `SELECT i.indexname, x.indisunique, x.indisvalid,
                    (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                       FROM unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
                       JOIN pg_attribute a
                         ON a.attrelid = x.indrelid AND a.attnum = k.attnum) AS cols
               FROM pg_indexes i
               JOIN pg_class c ON c.relname = i.indexname
               JOIN pg_index x ON x.indexrelid = c.oid
              WHERE i.schemaname = 'public' AND i.tablename = 'member'
              ORDER BY i.indexname`,
          )
        ).rows;

      const baseline = await memberIndexes();
      eq(
        baseline.map((r) => r.indexname),
        ['member_organizationId_idx', 'member_pkey', 'member_userId_idx'],
        'baseline = live DDL today, composite absent',
      );

      await owner.query(
        `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ('u1', 'U1', 'u1@example.test', false,
                 TIMESTAMP '2026-12-17 00:00:00', TIMESTAMP '2026-12-17 00:00:00')`,
      );
      await owner.query(
        `INSERT INTO "organization" (id, name, slug, "createdAt")
         VALUES ('o1', 'O1', 'o1', TIMESTAMP '2026-12-17 00:00:00')`,
      );
      await owner.query(
        `INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ('dup-a', 'o1', 'u1', 'owner', TIMESTAMP '2026-12-17 06:30:00.123'),
                ('dup-b', 'o1', 'u1', 'member', TIMESTAMP '2026-12-17 06:30:00.123')`,
      );
      await owner.query('ANALYZE "member"');

      const lookup = async () =>
        (
          await owner.query<{ id: string; role: string }>(
            `SELECT id, role FROM "member"
              WHERE "organizationId" = $1 AND "userId" = $2 ORDER BY id`,
            ['o1', 'u1'],
          )
        ).rows;
      const rowsBefore = await lookup();
      eq(rowsBefore.length, 2, 'duplicate pair present at baseline');

      // Apply prep migration VERBATIM (comments included).
      await owner.query(readFileSync(join(PREP_DIR, 'migration.sql'), 'utf8'));
      await owner.query('ANALYZE "member"');
      const withComposite = await memberIndexes();
      const comp = withComposite.find((r) => r.indexname === COMPOSITE);
      check(comp !== undefined, 'prep migration creates composite');
      eq(comp?.cols, 'organizationId,userId', 'column order exact');
      eq(comp?.indisunique, false, 'non-unique: semantics unchanged');
      eq(comp?.indisvalid, true, 'index valid');
      eq(await lookup(), rowsBefore, 'lookup rows identical after A');

      await owner.query('SET enable_seqscan = off');
      const plan = (
        await owner.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT id, role FROM "member"
            WHERE "organizationId" = 'o1' AND "userId" = 'u1'`,
        )
      ).rows
        .map((x) => x['QUERY PLAN'])
        .join('\n');
      await owner.query('RESET enable_seqscan');
      check(plan.includes(COMPOSITE), 'plan uses composite after A');

      // Exact catalog definition: btree, non-partial, ready.
      const def = (
        await owner.query<{
          def: string; amname: string; indpred: string | null; indisready: boolean;
        }>(
          `SELECT pg_get_indexdef(c.oid) AS def, am.amname,
                  x.indpred::text AS indpred, x.indisready
             FROM pg_class c
             JOIN pg_index x ON x.indexrelid = c.oid
             JOIN pg_am am ON am.oid = c.relam
            WHERE c.relname = $1`,
          [COMPOSITE],
        )
      ).rows[0];
      eq(
        def.def,
        `CREATE INDEX "${COMPOSITE}" ON public.member USING btree ("organizationId", "userId")`,
        'pg_get_indexdef exact',
      );
      eq(def.amname, 'btree', 'btree access method');
      eq(def.indpred, null, 'non-partial index');
      eq(def.indisready, true, 'index ready for inserts');
      // Functional non-unique: a third duplicate pair inserts fine
      // AFTER the composite exists (not just indisunique=false).
      await owner.query(
        `INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ('dup-c', 'o1', 'u1', 'member', TIMESTAMP '2026-12-17 06:30:00.123')`,
      );
      eq((await lookup()).length, 3, 'duplicate insert allowed after A');
      await owner.query(`DELETE FROM "member" WHERE id = 'dup-c'`);
      // Parameterized hot shape (the real lookup form) uses it too.
      await owner.query('SET enable_seqscan = off');
      const paramPlan = (
        await owner.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT id, role FROM "member"
            WHERE "organizationId" = $1 AND "userId" = $2`,
          ['o1', 'u1'],
        )
      ).rows.map((x) => x['QUERY PLAN']).join('\n');
      await owner.query('RESET enable_seqscan');
      check(paramPlan.includes(COMPOSITE), 'parameterized plan uses composite');
      // README staging pre-check queries, verbatim shape, in scratch.
      const precheck = (
        await owner.query<{ indexname: string }>(
          `SELECT indexname, indexdef FROM pg_indexes
            WHERE schemaname = 'public' AND tablename = 'member'
            ORDER BY indexname`,
        )
      ).rows.map((r) => r.indexname);
      check(precheck.includes(COMPOSITE), 'README pre-check sees composite');
      const size = (
        await owner.query<{ member_rows: string; size: string }>(
          `SELECT count(*) AS member_rows,
                  pg_size_pretty(pg_total_relation_size('"member"')) AS size
             FROM "member"`,
        )
      ).rows[0];
      eq(size.member_rows, '2', 'README pre-check row count');
      check(size.size.length > 0, 'README pre-check size reported');
      // FKs untouched by A.
      const fks = (
        await owner.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_constraint
            WHERE conrelid = '"member"'::regclass AND contype = 'f'`,
        )
      ).rows[0];
      eq(fks.n, '2', 'member FK count unchanged (org + user)');

      // TZ contract both process TZ: TIMESTAMP(3) wall-UTC via pool.
      authDb = new AuthDrizzleDb({
        connectionString: golden.appUrl,
        env: {
          AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
          AUTH_DRIZZLE_CLOSURES: 'auth.direct-reads',
        },
      });
      const tsRows = await authDb.rawQuery<{ createdAt: Date; wall: string }>(
        `SELECT "createdAt", "createdAt"::text AS wall FROM "member" WHERE id = 'dup-a'`,
      );
      eq(tsRows.rows[0].wall, '2026-12-17 06:30:00.123', 'stored wall exact');
      eq(
        tsRows.rows[0].createdAt.toISOString(),
        '2026-12-17T06:30:00.123Z',
        'OID 1114 read as UTC in both TZ',
      );

      // Rollback VERBATIM returns exact baseline.
      await owner.query(readFileSync(join(PREP_DIR, 'rollback.sql'), 'utf8'));
      eq(
        (await memberIndexes()).map((r) => r.indexname),
        baseline.map((r) => r.indexname),
        'rollback returns exact baseline catalog',
      );
      eq(await lookup(), rowsBefore, 'lookup rows identical after rollback');
      // Full cycle: re-apply verbatim, roll back verbatim again —
      // prep is repeatable, no state left behind either way.
      await owner.query(readFileSync(join(PREP_DIR, 'migration.sql'), 'utf8'));
      check(
        (await memberIndexes()).some((r) => r.indexname === COMPOSITE),
        're-apply recreates composite',
      );
      await owner.query(readFileSync(join(PREP_DIR, 'rollback.sql'), 'utf8'));
      eq(
        (await memberIndexes()).map((r) => r.indexname),
        baseline.map((r) => r.indexname),
        'second rollback returns exact baseline',
      );

      console.log(
        `MEMBER INDEX A PREP GOLDEN PASS checks=${checks} ` +
          `tz=${process.env.TZ ?? '(unset)'} pg=${golden.serverVersion}`,
      );
    } finally {
      await authDb?.close().catch(() => undefined);
      await owner.end().catch(() => undefined);
      await golden.stop();
    }
  },
);
