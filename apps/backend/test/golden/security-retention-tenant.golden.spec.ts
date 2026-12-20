import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Retention fix 2026-12-17 (legacy-tenant audit, MED):
 * SecurityRetentionPolicy unique key was (tenant, category, severity)
 * on the legacy string (default 'default'), excluding tenant_id.
 * A fallback/legacy tenant='default' row occupied the key for every
 * tenant: second tenant's save hit unique violation on an
 * RLS-invisible row. Proof on real PG: old key -> collision;
 * migration 20261217150000 -> both tenants save independently,
 * upsert updates only own row, rerun idempotent.
 */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('security retention tenant unique (retention fix)', () => {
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
      CREATE TABLE "SecurityRetentionPolicy" (
        "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
        "id" TEXT PRIMARY KEY, "tenant" TEXT NOT NULL DEFAULT 'default',
        "category" TEXT NOT NULL, "severity" TEXT NOT NULL,
        "retentionDays" INTEGER NOT NULL DEFAULT 30,
        "criticalRetentionDays" INTEGER);
      CREATE UNIQUE INDEX "SecurityRetentionPolicy_tenant_category_severity_key"
        ON "SecurityRetentionPolicy"("tenant", "category", "severity");
      ALTER TABLE "SecurityRetentionPolicy" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "SecurityRetentionPolicy" FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON "SecurityRetentionPolicy"
        USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
        WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
      CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "SecurityRetentionPolicy"
        FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
      GRANT SELECT, INSERT, UPDATE, DELETE ON "SecurityRetentionPolicy" TO ecomate_app;
    `);
  }, 120000);

  afterAll(async () => {
    await owner?.end().catch(() => undefined);
    await app?.end().catch(() => undefined);
    await db?.stop();
  });

  async function asTenant<T>(tenant: string, fn: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      const r = await fn();
      await app.query('COMMIT');
      return r;
    } catch (e) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw e;
    }
  }

  const insertDefault = (id: string, days: number) =>
    app.query(
      `INSERT INTO "SecurityRetentionPolicy" ("id","tenant","category","severity","retentionDays")
       VALUES ($1,'default','AUTH','LOW',$2)`,
      [id, days],
    );

  it('old unique key: second tenant save collides (bug repro)', async () => {
    await asTenant(A, () => insertDefault('pol-a', 30));
    await expect(asTenant(B, () => insertDefault('pol-b', 45))).rejects.toThrow();
    const seen = await asTenant(B, () =>
      app.query(`SELECT * FROM "SecurityRetentionPolicy"`),
    );
    expect(seen.rows).toHaveLength(0);
  });

  it('after migration: both tenants save + upsert independently, idempotent', async () => {
    const migration = fs.readFileSync(
      path.join(
        __dirname,
        '../../prisma/migrations/20261217150000_security_retention_tenant_unique/migration.sql',
      ),
      'utf8',
    );
    await owner.query(migration);
    await owner.query(migration);

    await asTenant(B, () => insertDefault('pol-b', 45));
    const upsert = (id: string, tenant: string, days: number) =>
      app.query(
        `INSERT INTO "SecurityRetentionPolicy" ("id","tenant_id","tenant","category","severity","retentionDays")
         VALUES ($1,$2,$3,'AUTH','LOW',$4)
         ON CONFLICT ("tenant_id","category","severity")
         DO UPDATE SET "retentionDays" = EXCLUDED."retentionDays"`,
        [id, tenant, tenant, days],
      );
    await asTenant(A, () => upsert('pol-a2', A, 60));
    await asTenant(B, () => upsert('pol-b2', B, 90));

    for (const [tenant, days] of [[A, 60], [B, 90]] as const) {
      const rows = await asTenant(tenant, () =>
        app.query(`SELECT "tenant_id","retentionDays" FROM "SecurityRetentionPolicy"`),
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0].tenant_id).toBe(tenant);
      expect(rows.rows[0].retentionDays).toBe(days);
    }
  });
});
