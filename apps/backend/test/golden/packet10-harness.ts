import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Shared harness for the packet10 owed-golden specs (stores,
 * marketing, inbox, orders, stock reads; PLAN-v3 §5, DEC-22).
 * Schema DDL lives in packet10-<closure>-schema.sql, generated
 * from prisma/schema.prisma scalar columns (types/enums/@map
 * column names/@@map table names faithful; FK constraints
 * omitted per packet6-9 precedent so corrupt cross-tenant
 * references can exist; non-id scalar columns nullable and
 * defaults dropped — these are read closures, and NOT NULL /
 * default behaviour is not what equivalence must prove here).
 * RLS posture mirrors production: FORCE RLS + tenant_isolation
 * policy + tenant_id guard trigger on every table.
 *
 * New path = the real repository on DatabaseService.withTenant
 * (explicit tenant_id predicate + RLS). Old-shape reads =
 * parameterized SQL on a raw pg client with the tenant GUC set
 * tx-locally by hand and NO explicit tenant predicate — what
 * Prisma effectively executes under RLS alone.
 */

export const TENANT_A = '11111111-1111-4111-8111-111111111111';
export const TENANT_B = '22222222-2222-4222-8222-222222222222';

/** Wall-time seed stamp (TIMESTAMP(3) wall-time-as-UTC). */
export const W = (d: string) => `${d} 10:00:00`;

export interface Packet10Db {
  golden: GoldenDb;
  db: DatabaseService;
  oldPool: Pool;
  seed(tenantId: string, table: string, rows: Record<string, unknown>[]): Promise<void>;
  oldQuery(
    tenantId: string,
    sql: string,
    params: unknown[],
  ): Promise<Record<string, unknown>[]>;
  stop(): Promise<void>;
}

function serviceConfig(connectionString: string, name: string): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: name,
  };
}

export async function bootPacket10(
  schemaFile: string,
  label: string,
): Promise<Packet10Db> {
  const golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-${label}] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(
      fs.readFileSync(path.join(__dirname, schemaFile), 'utf8'),
    );
  } catch (err) {
    await golden.stop().catch(() => undefined);
    throw err;
  } finally {
    await owner.end().catch(() => undefined);
  }
  const db = new DatabaseService({
    config: serviceConfig(golden.appUrl, `ecomate-golden-${label}`),
  });
  const oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);

  return {
    golden,
    db,
    oldPool,
    async seed(tenantId, table, rows) {
      await db.withTenant(tenantId, async (tx) => {
        for (const row of rows) {
          const cols = Object.keys(row);
          const inserted = await tx.query<{ tenant_id: string }>(
            `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
              `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
            // JSONB values must bind as JSON text (pg would
            // otherwise send JS arrays as PG array literals);
            // TEXT[] columns (triggerKeywords/ingestFlags) bind raw.
            cols.map((c) => {
              const v = row[c];
              if (
                v !== null &&
                typeof v === 'object' &&
                !(v instanceof Date) &&
                c !== 'triggerKeywords' &&
                c !== 'ingestFlags' && c !== 'scopes'
              ) {
                return JSON.stringify(v);
              }
              return v;
            }),
          );
          expect(inserted[0].tenant_id).toBe(tenantId);
        }
      });
    },
    async oldQuery(tenantId, sql, params) {
      const client = await oldPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
          tenantId,
        ]);
        const res = await client.query(sql, params as never[]);
        await client.query('COMMIT');
        return res.rows;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async stop() {
      await db.onModuleDestroy();
      await oldPool.end();
      await golden.stop();
    },
  };
}

/** Catalog RLS posture + no-GUC raw read sees 0 rows. */
export async function expectRlsPosture(
  h: Packet10Db,
  tables: string[],
  probeTable: string,
): Promise<void> {
  const rows = await h.oldQuery(
    TENANT_A,
    `SELECT tablename FROM pg_policies
     WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
    [tables],
  );
  expect(rows).toHaveLength(tables.length);
  const forced = await h.oldQuery(
    TENANT_A,
    `SELECT relname FROM pg_class WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
    [tables],
  );
  expect(forced).toHaveLength(tables.length);
  const client = await h.oldPool.connect();
  try {
    const res = await client.query(
      `SELECT count(*)::text AS n FROM "${probeTable}"`,
    );
    expect(res.rows[0].n).toBe('0');
  } finally {
    client.release();
  }
}
