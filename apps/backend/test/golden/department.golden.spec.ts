import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { assertZeroDiff } from './canonical';
import {
  newCount,
  newFindFirstById,
  newFindFirstByName,
  newFindMany,
  newFindManyViaDrizzleExecute,
  oldCount,
  oldFindFirstById,
  oldFindFirstByName,
  oldFindMany,
  type FindManyArgs,
} from './department-queries';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof for Department (PLAN-v3 §5/§3,
 * DEC-22): old-shape SQL (Prisma semantics) vs DatabaseService.withTenant
 * parameterized SQL, canonical-JSON zero-diff, on a real disposable
 * PostgreSQL with ENABLE+FORCE RLS and the production guard trigger.
 * See README.md in this folder for how to run (embedded or CI database).
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

interface SeedRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  isActive: boolean;
  createdAt: string;
}

const SEED_A: SeedRow[] = [
  { id: 'dept-a-001', name: 'Sales', slug: 'sales', description: 'Revenue team', isActive: true, createdAt: '2026-01-01T10:00:00.000Z' },
  { id: 'dept-a-002', name: 'সাপোর্ট', slug: 'support-bn', description: null, isActive: true, createdAt: '2026-01-02T10:00:00.000Z' },
  { id: 'dept-a-003', name: 'Warehouse', slug: 'warehouse', description: null, isActive: false, createdAt: '2026-01-03T10:00:00.000Z' },
  // %_ in the name proves ILIKE escaping in the contains-insensitive case.
  { id: 'dept-a-004', name: 'HR %_ Ops', slug: 'hr-ops', description: 'People', isActive: true, createdAt: '2026-01-04T10:00:00.000Z' },
  // Identical createdAt pair: timestamp-tie ordering case.
  { id: 'dept-a-005', name: 'Tie One', slug: 'tie-one', description: 'tie', isActive: true, createdAt: '2026-01-05T10:00:00.000Z' },
  { id: 'dept-a-006', name: 'Tie Two', slug: 'tie-two', description: 'tie', isActive: true, createdAt: '2026-01-05T10:00:00.000Z' },
];
const SEED_B: SeedRow[] = [
  // Same name+slug as tenant A: uniques are (tenant_id, name/slug) scoped.
  { id: 'dept-b-001', name: 'Sales', slug: 'sales', description: 'B sales', isActive: true, createdAt: '2026-01-01T10:00:00.000Z' },
  { id: 'dept-b-002', name: 'Finance', slug: 'finance', description: null, isActive: false, createdAt: '2026-01-02T10:00:00.000Z' },
  { id: 'dept-b-003', name: 'Operations', slug: 'operations', description: 'Ops', isActive: true, createdAt: '2026-01-03T10:00:00.000Z' },
];

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;

function serviceConfig(connectionString: string, poolMax = 4): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-test',
  };
}

async function seed(tenantId: string, rows: SeedRow[]): Promise<void> {
  // Insert through the new path omitting tenant_id: the column DEFAULT
  // (NULLIF(current_setting('app.tenant_id',true),'')::uuid) + guard
  // trigger must stamp the GUC tenant. RETURNING proves it.
  await db.withTenant(tenantId, async (tx) => {
    for (const r of rows) {
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "Department" (id, name, slug, description, "isActive", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING tenant_id`,
        [r.id, r.name, r.slug, r.description, r.isActive, r.createdAt],
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden] mode=${golden.mode} server=${golden.serverVersion}`);

  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  } finally {
    await owner.end();
  }

  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  // Idle-client errors at PG shutdown (57P01) must not become unhandled
  // errors attributed to an unrelated test; pool.end() can resolve while
  // the socket close is still in flight.
  oldPool.on('error', () => undefined);
  await seed(TENANT_A, SEED_A);
  await seed(TENANT_B, SEED_B);
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('golden equivalence: old-shape vs Drizzle-path (zero diff)', () => {
  const findManyCases: Array<[string, string, FindManyArgs]> = [
    ['findMany tenant A default page', TENANT_A, {}],
    ['findMany tenant B default page', TENANT_B, {}],
    ['pagination A page 1 size 2', TENANT_A, { page: 1, perPage: 2 }],
    ['pagination A page 2 size 2', TENANT_A, { page: 2, perPage: 2 }],
    ['pagination A page 3 size 2', TENANT_A, { page: 3, perPage: 2 }],
    ['pagination A page 99 beyond end (empty)', TENANT_A, { page: 99, perPage: 2 }],
    ['filter isActive=true A', TENANT_A, { isActive: true }],
    ['filter isActive=false A', TENANT_A, { isActive: false }],
    ['order name asc A', TENANT_A, { order: 'name-asc' }],
    ['order createdAt asc A', TENANT_A, { order: 'createdAt-asc' }],
    ['filter description IS NULL A', TENANT_A, { descriptionIsNull: true }],
    ['filter name contains insensitive "sal" A', TENANT_A, { nameContainsInsensitive: 'sal' }],
    ['filter name contains literal "%_" escaped A', TENANT_A, { nameContainsInsensitive: '%_' }],
  ];
  it.each(findManyCases)('%s', async (_label, tenantId, args) => {
    const [oldShape, newShape] = [
      await oldFindMany(oldPool, tenantId, args),
      await newFindMany(db, tenantId, args),
    ];
    assertZeroDiff(_label, oldShape, newShape);
  });

  const countCases: Array<[string, string, FindManyArgs]> = [
    ['count A all', TENANT_A, {}],
    ['count A isActive=true', TENANT_A, { isActive: true }],
    ['count B isActive=false', TENANT_B, { isActive: false }],
  ];
  it.each(countCases)('%s', async (_label, tenantId, args) => {
    assertZeroDiff(_label, await oldCount(oldPool, tenantId, args), await newCount(db, tenantId, args));
  });

  it('findFirst by id: own row A', async () => {
    assertZeroDiff(
      'findFirst id dept-a-001 as A',
      await oldFindFirstById(oldPool, TENANT_A, 'dept-a-001'),
      await newFindFirstById(db, TENANT_A, 'dept-a-001'),
    );
  });

  it('findFirst by id: tenant B row queried as A is null both sides', async () => {
    const oldShape = await oldFindFirstById(oldPool, TENANT_A, 'dept-b-001');
    const newShape = await newFindFirstById(db, TENANT_A, 'dept-b-001');
    expect(oldShape).toBeNull();
    assertZeroDiff('findFirst cross-tenant id', oldShape, newShape);
  });

  it('findFirst by id: nonexistent is null both sides', async () => {
    assertZeroDiff(
      'findFirst nonexistent',
      await oldFindFirstById(oldPool, TENANT_A, 'dept-nope'),
      await newFindFirstById(db, TENANT_A, 'dept-nope'),
    );
  });

  it('findFirst by name "Sales" as A returns A row (duplicate name across tenants)', async () => {
    const newShape = await newFindFirstByName(db, TENANT_A, 'Sales');
    expect(newShape?.id).toBe('dept-a-001');
    assertZeroDiff('findFirst name Sales as A', await oldFindFirstByName(oldPool, TENANT_A, 'Sales'), newShape);
  });

  it('findFirst by name "Sales" as B returns B row', async () => {
    const newShape = await newFindFirstByName(db, TENANT_B, 'Sales');
    expect(newShape?.id).toBe('dept-b-001');
    assertZeroDiff('findFirst name Sales as B', await oldFindFirstByName(oldPool, TENANT_B, 'Sales'), newShape);
  });

  it('Drizzle tx.execute(sql``) findMany matches old-shape', async () => {
    assertZeroDiff(
      'drizzle execute findMany A page1 size3',
      await oldFindMany(oldPool, TENANT_A, { page: 1, perPage: 3 }),
      await newFindManyViaDrizzleExecute(db, TENANT_A, { page: 1, perPage: 3 }),
    );
  });

  it('timestamp-tie ordering is deterministic (id tiebreaker, both sides)', async () => {
    const args: FindManyArgs = { page: 1, perPage: 2 };
    const newShape = await newFindMany(db, TENANT_A, args);
    expect(newShape.map((r) => r.id)).toEqual(['dept-a-006', 'dept-a-005']);
    assertZeroDiff('tie ordering', await oldFindMany(oldPool, TENANT_A, args), newShape);
  });
});

describe('tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('tenant A sees only A rows, tenant B only B rows', async () => {
    const a = await newFindMany(db, TENANT_A, {});
    const b = await newFindMany(db, TENANT_B, {});
    expect(a.map((r) => r.id).sort()).toEqual(SEED_A.map((r) => r.id).sort());
    expect(b.map((r) => r.id).sort()).toEqual(SEED_B.map((r) => r.id).sort());
    expect(a.every((r) => r.tenantId === TENANT_A)).toBe(true);
    expect(b.every((r) => r.tenantId === TENANT_B)).toBe(true);
  });

  it('no GUC: raw ecomate_app connection sees 0 rows', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const rows = await client.query('SELECT id FROM "Department"');
      const count = await client.query<{ count: string }>('SELECT count(*) AS count FROM "Department"');
      expect(rows.rowCount).toBe(0);
      expect(count.rows[0].count).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('FORCE RLS: table owner without GUC sees 0 rows, with GUC A sees A only', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const noGuc = await client.query('SELECT id FROM "Department"');
      expect(noGuc.rowCount).toBe(0);
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      const withGuc = await client.query('SELECT id FROM "Department"');
      expect(withGuc.rowCount).toBe(SEED_A.length);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant insert: explicit tenant_id=B under GUC A is overwritten to A by guard', async () => {
    const inserted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ tenant_id: string }>(
        `INSERT INTO "Department" (tenant_id, id, name, slug, "updatedAt")
         VALUES ($1, 'dept-cross-001', 'Cross Attempt', 'cross-attempt', now())
         RETURNING tenant_id`,
        [TENANT_B],
      ),
    );
    // Guard semantics (production trigger): silently overwritten, not blocked.
    expect(inserted[0].tenant_id).toBe(TENANT_A);
    expect(await newFindFirstById(db, TENANT_B, 'dept-cross-001')).toBeNull();
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(`DELETE FROM "Department" WHERE id = 'dept-cross-001'`),
    );
  });

  it('insert with no GUC is rejected by guard trigger', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO "Department" (id, name, slug, "updatedAt")
           VALUES ('dept-noguc-001', 'No Guc', 'no-guc', now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
    } finally {
      await client.end();
    }
  });

  it('cross-tenant UPDATE affects 0 rows and B row is unchanged', async () => {
    const updated = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(
        `UPDATE "Department" SET name = 'Hijacked' WHERE id = 'dept-b-001' RETURNING id`,
      ),
    );
    expect(updated).toHaveLength(0);
    expect((await newFindFirstById(db, TENANT_B, 'dept-b-001'))?.name).toBe('Sales');
  });

  it('cross-tenant DELETE affects 0 rows', async () => {
    const deleted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(`DELETE FROM "Department" WHERE id = 'dept-b-001' RETURNING id`),
    );
    expect(deleted).toHaveLength(0);
    expect(await newFindFirstById(db, TENANT_B, 'dept-b-001')).not.toBeNull();
  });

  it('duplicate (tenant_id, name) within one tenant raises 23505', async () => {
    await expect(
      db.withTenant(TENANT_A, (tx) =>
        tx.query(
          `INSERT INTO "Department" (id, name, slug, "updatedAt")
           VALUES ('dept-dup-001', 'Sales', 'sales-2', now())`,
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('name used by tenant A can be created in tenant B (tenant-scoped unique)', async () => {
    await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `INSERT INTO "Department" (id, name, slug, "updatedAt")
         VALUES ('dept-b-warehouse', 'Warehouse', 'warehouse', now())`,
      ),
    );
    await db.withTenant(TENANT_B, (tx) =>
      tx.query(`DELETE FROM "Department" WHERE id = 'dept-b-warehouse'`),
    );
  });

  it('role posture from catalog: ecomate_app/owner NOSUPERUSER NOBYPASSRLS LOGIN', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query<{
        rolname: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcanlogin: boolean;
      }>(
        `SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles
         WHERE rolname IN ('ecomate_app', 'ecomate_owner') ORDER BY rolname`,
      );
      expect(r.rows).toEqual([
        { rolname: 'ecomate_app', rolsuper: false, rolbypassrls: false, rolcanlogin: true },
        { rolname: 'ecomate_owner', rolsuper: false, rolbypassrls: false, rolcanlogin: true },
      ]);
      const who = await client.query<{ current_user: string }>('SELECT current_user');
      expect(who.rows[0].current_user).toBe('ecomate_owner');
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced, tenant_isolation policy present, owner is not ecomate_app', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query<{
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        owner: string;
      }>(
        `SELECT c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relname = 'Department' AND n.nspname = 'public'`,
      );
      expect(r.rows[0]).toEqual({
        relrowsecurity: true,
        relforcerowsecurity: true,
        owner: 'ecomate_owner',
      });
      const pol = await client.query(
        `SELECT policyname FROM pg_policies WHERE tablename = 'Department' AND policyname = 'tenant_isolation'`,
      );
      expect(pol.rowCount).toBe(1);
    } finally {
      await client.end();
    }
  });

  it('tx-local GUC dies at COMMIT on the same physical connection', async () => {
    const pool = new Pool({ connectionString: golden.appUrl, max: 1 });
    pool.on('error', () => undefined);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      const inside = await client.query('SELECT id FROM "Department"');
      expect(inside.rowCount).toBe(SEED_A.length);
      await client.query('COMMIT');
      const after = await client.query('SELECT id FROM "Department"');
      expect(after.rowCount).toBe(0);
    } finally {
      client.release();
      await pool.end();
    }
  });

  it('DEMO of banned pattern: session-level set_config leaks across pool reuse', async () => {
    // This is why set_config(..., false) / session SET is banned (§3.1):
    // the next borrower of the pooled connection inherits tenant A.
    const pool = new Pool({ connectionString: golden.appUrl, max: 1 });
    pool.on('error', () => undefined);
    try {
      const first = await pool.connect();
      await first.query(`SELECT set_config('app.tenant_id', $1, false)`, [TENANT_A]);
      first.release();
      const second = await pool.connect(); // same physical connection (max:1)
      try {
        const leaked = await second.query('SELECT id FROM "Department"');
        expect(leaked.rowCount).toBe(SEED_A.length); // leak demonstrated
        await second.query(`SELECT set_config('app.tenant_id', '', false)`);
        const cleared = await second.query('SELECT id FROM "Department"');
        expect(cleared.rowCount).toBe(0);
      } finally {
        second.release();
      }
    } finally {
      await pool.end();
    }
  });

  it('pool-reuse via DatabaseService (max 1): sequential A/B/A stay isolated', async () => {
    const single = new DatabaseService({ config: serviceConfig(golden.appUrl, 1) });
    try {
      expect(await newCount(single, TENANT_A, {})).toBe(SEED_A.length);
      expect(await newCount(single, TENANT_B, {})).toBe(SEED_B.length);
      expect(await newCount(single, TENANT_A, {})).toBe(SEED_A.length);
    } finally {
      await single.onModuleDestroy();
    }
  });

  it('concurrent tenant mix: 24 alternating withTenant counts all correct', async () => {
    const jobs = Array.from({ length: 24 }, (_, i) => {
      const tenantId = i % 2 === 0 ? TENANT_A : TENANT_B;
      const expected = i % 2 === 0 ? SEED_A.length : SEED_B.length;
      return newCount(db, tenantId, {}).then((count) => ({ count, expected }));
    });
    for (const { count, expected } of await Promise.all(jobs)) {
      expect(count).toBe(expected);
    }
  });
});
