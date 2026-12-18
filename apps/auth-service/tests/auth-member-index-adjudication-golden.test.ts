// Packet 37 batch F: Member index drift adjudication prep (golden).
//
// Drift: prisma/schema.prisma declares @@index([organizationId,userId])
// on Member; no migration creates member_organizationId_userId_idx;
// Drizzle schema.ts follows live DDL (absent); allowlisted to
// 2027-02-01. Boss/coordinator picks:
//   A. add the index (Prisma migration, staging first), or
//   B. drop the @@index declaration (zero DDL).
// This golden proves, on embedded real PG + exact live migration DDL,
// what each option does/does not change — in SCRATCH only. It applies
// no migration, edits no schema, removes no allowlist entry.
//
// Gated AUTH_DRIZZLE_GOLDEN=1; run BOTH TZ=UTC and TZ=Asia/Dhaka
// (createdAt TIMESTAMP(3) wall-UTC contract, AUTH-SPIKE-C diff 1).
// --test-concurrency=1 with other embedded-PG goldens.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from 'pg';
import { bootGoldenDb } from '../../backend/test/golden/embedded-pg.js';
import { AuthDrizzleDb } from '../src/database/auth-db.js';

const ENABLED = process.env.AUTH_DRIZZLE_GOLDEN === '1';
let checks = 0;
function check(cond: unknown, label: string): void {
  checks += 1;
  assert.ok(cond, label);
}
function eq(actual: unknown, expected: unknown, label: string): void {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

const COMPOSITE = 'member_organizationId_userId_idx';

test(
  'member index adjudication: A (add) vs B (drop declaration) equivalence',
  { skip: !ENABLED && 'set AUTH_DRIZZLE_GOLDEN=1 to run' },
  async () => {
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
            indexdef: string;
            indisunique: boolean;
            indisvalid: boolean;
            cols: string;
          }>(
            `SELECT i.indexname, i.indexdef, x.indisunique, x.indisvalid,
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

      // --- Baseline = live DDL today (Option B end state) ----------
      const baseline = await memberIndexes();
      eq(
        baseline.map((r) => r.indexname),
        ['member_organizationId_idx', 'member_pkey', 'member_userId_idx'],
        'baseline member indexes = pkey + 2 singles, composite absent (drift pin)',
      );
      check(
        baseline.every((r) => r.indisvalid),
        'baseline indexes valid',
      );
      // Declaration side of the drift is still in the Prisma schema.
      const prismaSchema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8');
      check(
        prismaSchema.includes('@@index([organizationId, userId])'),
        'prisma schema still declares composite (Option B would remove exactly this line)',
      );

      // --- Seed: duplicate (org,user) pair + scale for plans -------
      await owner.query(
        `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         SELECT 'u' || g, 'U' || g, 'u' || g || '@example.test', false,
                TIMESTAMP '2026-12-17 00:00:00', TIMESTAMP '2026-12-17 00:00:00'
           FROM generate_series(1, 200) g`,
      );
      await owner.query(
        `INSERT INTO "organization" (id, name, slug, "createdAt")
         SELECT 'o' || g, 'O' || g, 'o' || g, TIMESTAMP '2026-12-17 00:00:00'
           FROM generate_series(1, 50) g`,
      );
      await owner.query(
        `INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
         SELECT 'm' || g, 'o' || (1 + (g % 50)), 'u' || (1 + (g % 200)),
                'member', TIMESTAMP '2026-12-17 06:30:00.123'
           FROM generate_series(1, 4000) g`,
      );
      // Duplicate pair is allowed today (no unique constraint) ...
      await owner.query(
        `INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ('dup-a', 'o1', 'u1', 'owner', TIMESTAMP '2026-12-17 06:30:00.123'),
                ('dup-b', 'o1', 'u1', 'member', TIMESTAMP '2026-12-17 06:30:00.123')`,
      );
      check(true, 'duplicate (organizationId,userId) rows allowed at baseline');
      await owner.query('ANALYZE "member"');

      const lookup = async () =>
        (
          await owner.query<{ id: string; role: string }>(
            `SELECT id, role FROM "member"
              WHERE "organizationId" = $1 AND "userId" = $2 ORDER BY id`,
            ['o1', 'u1'],
          )
        ).rows;
      const plan = async () => {
        await owner.query('SET enable_seqscan = off');
        const r = await owner.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT id, role FROM "member"
            WHERE "organizationId" = 'o1' AND "userId" = 'u1'`,
        );
        await owner.query('RESET enable_seqscan');
        return r.rows.map((x) => x['QUERY PLAN']).join('\n');
      };

      const rowsBefore = await lookup();
      check(rowsBefore.length >= 2, 'lookup finds seeded + duplicate rows');
      const planBefore = await plan();
      check(!planBefore.includes(COMPOSITE), 'baseline plan cannot use absent composite');
      check(
        /member_(organizationId|userId)_idx/.test(planBefore),
        'baseline plan uses a single-column index',
      );

      // --- Option A in scratch: plain CREATE INDEX (Prisma tx-safe
      // form; CONCURRENTLY variant is operator/staging decision) ---
      const t0 = Date.now();
      await owner.query(
        `CREATE INDEX "${COMPOSITE}" ON "member" ("organizationId", "userId")`,
      );
      const buildMs = Date.now() - t0;
      await owner.query('ANALYZE "member"');
      const withComposite = await memberIndexes();
      const comp = withComposite.find((r) => r.indexname === COMPOSITE);
      check(comp !== undefined, 'Option A creates composite');
      eq(comp?.cols, 'organizationId,userId', 'composite column order exact');
      eq(comp?.indisunique, false, 'composite is NON-unique (no semantics change)');
      eq(comp?.indisvalid, true, 'composite valid');
      check(
        (comp?.indexdef ?? '').includes('USING btree'),
        'composite is btree',
      );
      const size = (
        await owner.query<{ bytes: string }>(
          `SELECT pg_relation_size($1)::text AS bytes`,
          // Quoted: regclass input case-folds unquoted identifiers.
          [`"${COMPOSITE}"`],
        )
      ).rows[0].bytes;

      eq(await lookup(), rowsBefore, 'lookup rows identical after Option A');
      const planAfter = await plan();
      check(planAfter.includes(COMPOSITE), 'plan uses composite after Option A');
      // ... and duplicates remain allowed after A (index != unique).
      await owner.query(
        `INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ('dup-c', 'o1', 'u1', 'member', TIMESTAMP '2026-12-17 06:30:00.123')`,
      );
      check(true, 'duplicate pair still allowed after Option A');
      await owner.query(`DELETE FROM "member" WHERE id = 'dup-c'`);

      // --- TZ contract on the same rows, both process TZ -----------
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
      eq(tsRows.rows[0].wall, '2026-12-17 06:30:00.123', 'stored wall text exact');
      eq(
        tsRows.rows[0].createdAt.toISOString(),
        '2026-12-17T06:30:00.123Z',
        'OID 1114 read as UTC in both TZ (no -6h Dhaka shift)',
      );

      // --- Option B end state = baseline catalog, zero DDL ---------
      await owner.query(`DROP INDEX "${COMPOSITE}"`);
      eq(
        (await memberIndexes()).map((r) => r.indexname),
        baseline.map((r) => r.indexname),
        'dropping composite returns exact baseline catalog (Option B needs no DDL)',
      );
      eq(await lookup(), rowsBefore, 'lookup rows identical at Option B end state');

      console.log(
        `MEMBER INDEX ADJUDICATION PASS checks=${checks} tz=${process.env.TZ ?? '(unset)'} ` +
          `pg=${golden.serverVersion} rows=4002 compositeBytes=${size} buildMs=${buildMs} ` +
          `planBefore=${/member_(organizationId|userId)_idx/.exec(planBefore)?.[0]} planAfter=${COMPOSITE}`,
      );
    } finally {
      await authDb?.close().catch(() => undefined);
      await owner.end().catch(() => undefined);
      await golden.stop();
    }
  },
);
