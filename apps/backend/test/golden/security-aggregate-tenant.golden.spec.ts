import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * HIGH fix 2026-12-17 (raw-unsafe audit Flag 1): security aggregate
 * unique keys excluded tenant_id; two tenants sharing legacy
 * tenant='default' collided on ON CONFLICT. Proof on real PG:
 * old keys -> second tenant aggregation fails; migration
 * 20261217130000 -> both tenants aggregate independently, rerun
 * idempotent, counts never merge across tenants.
 */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const FROM = '2026-12-17T00:00:00.000Z';
const TO = '2026-12-17T23:59:59.000Z';

function aggregatorSql(): string[] {
  const src = fs.readFileSync(
    path.join(__dirname, '../../src/security-dashboard/services/event-aggregator.service.ts'),
    'utf8',
  );
  const sqls = [...src.matchAll(/\$executeRawUnsafe\(`([\s\S]*?)`, from\.toISOString/g)].map((m) => m[1]);
  expect(sqls).toHaveLength(2);
  return sqls;
}

describe('security aggregate tenant unique (HIGH fix)', () => {
  let db: GoldenDb;
  let owner: Client;
  let app: Client;

  beforeAll(async () => {
    db = await bootGoldenDb();
    owner = new Client({ connectionString: db.ownerUrl });
    app = new Client({ connectionString: db.appUrl });
    await owner.connect();
    await app.connect();
    await owner.query(`
      CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
      DECLARE ctx text;
      BEGIN
        ctx := NULLIF(current_setting('app.tenant_id', true), '');
        IF ctx IS NULL THEN RAISE EXCEPTION 'tenant context missing'; END IF;
        NEW.tenant_id := ctx::uuid;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql;
      CREATE TABLE "SecurityEvent" (
        "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
        "id" TEXT PRIMARY KEY, "tenant" TEXT NOT NULL DEFAULT 'default',
        "eventType" TEXT, "severity" TEXT, "category" TEXT,
        "timestamp" TIMESTAMPTZ(6) NOT NULL);
      CREATE TABLE "SecurityEventHourly" (
        "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
        "id" TEXT PRIMARY KEY, "tenant" TEXT NOT NULL DEFAULT 'default',
        "bucket" TIMESTAMPTZ(6), "eventType" TEXT, "severity" TEXT,
        "category" TEXT, "count" INTEGER DEFAULT 0, "updatedAt" TIMESTAMPTZ(6));
      CREATE UNIQUE INDEX "SecurityEventHourly_tenant_bucket_eventType_severity_cate_key"
        ON "SecurityEventHourly"("tenant", "bucket", "eventType", "severity", "category");
      CREATE TABLE "SecurityEventDaily" (
        "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
        "id" TEXT PRIMARY KEY, "tenant" TEXT NOT NULL DEFAULT 'default',
        "date" DATE, "eventType" TEXT, "severity" TEXT,
        "category" TEXT, "count" INTEGER DEFAULT 0, "updatedAt" TIMESTAMPTZ(6));
      CREATE UNIQUE INDEX "SecurityEventDaily_tenant_date_eventType_severity_categor_key"
        ON "SecurityEventDaily"("tenant", "date", "eventType", "severity", "category");
      CREATE TABLE "SecurityBlockDaily" (
        "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
        "id" TEXT PRIMARY KEY, "tenant" TEXT NOT NULL DEFAULT 'default',
        "date" DATE, "blockSource" TEXT, "targetType" TEXT,
        "count" INTEGER DEFAULT 0, "updatedAt" TIMESTAMPTZ(6));
      CREATE UNIQUE INDEX "SecurityBlockDaily_tenant_date_blockSource_targetType_key"
        ON "SecurityBlockDaily"("tenant", "date", "blockSource", "targetType");
    `);
    for (const t of ['SecurityEvent', 'SecurityEventHourly', 'SecurityEventDaily', 'SecurityBlockDaily']) {
      await owner.query(`ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY`);
      await owner.query(`ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY`);
      await owner.query(
        `CREATE POLICY tenant_isolation ON "${t}"
           USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
           WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)`,
      );
      await owner.query(
        `CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${t}"
           FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()`,
      );
      await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app`);
    }
    // Both tenants' events carry legacy tenant='default' (the collision case).
    for (const [tenant, n] of [[A, 3], [B, 5]] as const) {
      await owner.query('BEGIN');
      await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      for (let i = 0; i < n; i++) {
        await owner.query(
          `INSERT INTO "SecurityEvent" ("id","tenant","eventType","severity","category","timestamp")
           VALUES ($1,'default','rate_limit_exceeded','HIGH','RATE_LIMIT','2026-12-17T10:15:00Z')`,
          [`${tenant}-${i}`],
        );
      }
      await owner.query('COMMIT');
    }
  }, 120000);

  afterAll(async () => {
    await owner?.end().catch(() => undefined);
    await app?.end().catch(() => undefined);
    await db?.stop();
  });

  async function aggregateAs(tenant: string): Promise<void> {
    const [hourly, daily] = aggregatorSql();
    await app.query('BEGIN');
    try {
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      await app.query(hourly, [FROM, TO]);
      await app.query(daily, [FROM, TO]);
      await app.query('COMMIT');
    } catch (e) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw e;
    }
  }

  it('old unique keys: second tenant aggregation collides (bug repro)', async () => {
    // Old aggregator SQL shape (no tenant_id) against old keys.
    const oldHourly = `
      INSERT INTO "SecurityEventHourly" ("id", "tenant", "bucket", "eventType", "severity", "category", "count", "updatedAt")
      SELECT gen_random_uuid()::text, "tenant",
        date_trunc('hour', "timestamp" AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka',
        "eventType", "severity", "category", COUNT(*)::int, NOW()
      FROM "SecurityEvent" WHERE "timestamp" >= $1 AND "timestamp" <= $2
      GROUP BY "tenant", date_trunc('hour', "timestamp" AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka', "eventType", "severity", "category"
      ON CONFLICT ("tenant", "bucket", "eventType", "severity", "category")
      DO UPDATE SET "count" = EXCLUDED."count", "updatedAt" = NOW()`;
    for (const tenant of [A, B]) {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      if (tenant === A) {
        await app.query(oldHourly, [FROM, TO]);
        await app.query('COMMIT');
      } else {
        await expect(app.query(oldHourly, [FROM, TO])).rejects.toThrow();
        await app.query('ROLLBACK');
      }
    }
    // Clean the repro row as its owner tenant.
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [A]);
    await app.query(`DELETE FROM "SecurityEventHourly"`);
    await app.query('COMMIT');
  });

  it('after migration: both tenants aggregate independently + idempotent', async () => {
    const migration = fs.readFileSync(
      path.join(
        __dirname,
        '../../prisma/migrations/20261217130000_security_aggregate_tenant_unique/migration.sql',
      ),
      'utf8',
    );
    await owner.query(migration);

    await aggregateAs(A);
    await aggregateAs(B);
    await aggregateAs(A); // rerun: ON CONFLICT update, no dup, no error
    await aggregateAs(B);

    const counts: Record<string, { hourly: number; daily: number }> = {};
    for (const tenant of [A, B]) {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      const h = await app.query(`SELECT "count", "tenant_id" FROM "SecurityEventHourly"`);
      const d = await app.query(`SELECT "count", "tenant_id" FROM "SecurityEventDaily"`);
      await app.query('COMMIT');
      expect(h.rows).toHaveLength(1);
      expect(d.rows).toHaveLength(1);
      expect(h.rows[0].tenant_id).toBe(tenant);
      counts[tenant] = { hourly: h.rows[0].count, daily: d.rows[0].count };
    }
    expect(counts[A]).toEqual({ hourly: 3, daily: 3 });
    expect(counts[B]).toEqual({ hourly: 5, daily: 5 });
  });
});
