import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { PosOrdersService } from '../pos-orders.service';

/**
 * Golden twin-path, packet40-D (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('pos.customer-lookup-create'),
 * tenant C = isolation. Pinned: shared-phone staff/customer
 * member exclusion, staff-only phone -> null, unknown -> null,
 * quick-create insert + idempotent re-call, existing-customer
 * quick-create returns candidate, cross-tenant invisibility.
 * CentralAuth member list stubbed identically both paths.
 *
 * Run: PACKET40D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet40d-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET40D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEYS = ['pos.customer-lookup-create'];
const SHARED = '01711111111';
const STAFF_ONLY = '01722222222';
const NEW_PHONE = '01733333333';

const SCHEMA_HEAD = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const SCHEMA_SQL = `
CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended');
CREATE TABLE "User" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL, username TEXT NOT NULL, email TEXT NOT NULL, "phoneNumber" TEXT NOT NULL, "emailVerified" BOOLEAN NOT NULL DEFAULT false, "betterAuthUserId" TEXT, status "UserStatus" NOT NULL DEFAULT 'active', "moduleAccess" TEXT[] NOT NULL DEFAULT ARRAY[]::text[], "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, username), UNIQUE (tenant_id, email), UNIQUE (tenant_id, "betterAuthUserId"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['User'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function service(on: boolean) {
  const stub = {} as never;
  return new PosOrdersService(
    prismaA,
    stub,
    stub,
    { get: () => 'https://shop.example.com' } as never,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    undefined,
    {
      resolveTenantIdForOrg: () => TENANT_A,
      listOrganizationMembersInternal: async () => [
        { userId: 'staff-central' },
        { userId: 'staff-central-2' },
      ],
    } as never,
    db,
    flags(on),
    undefined,
    undefined,
  );
}

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    const ins = `INSERT INTO "User" (tenant_id,id,"firstName","lastName",username,email,"phoneNumber","betterAuthUserId") VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`;
    await q(ins, [
      tenantId, `staff-${sfx}`, 'Staff', 'One', `staff_${sfx}`,
      `staff-${sfx}@shop.example.com`, SHARED, 'staff-central',
    ]);
    await q(ins, [
      tenantId, `cust-${sfx}`, 'Walk', 'In', `walk_${sfx}`,
      `walk-${sfx}@shop.example.com`, SHARED, null,
    ]);
    await q(ins, [
      tenantId, `staffonly-${sfx}`, 'Staff', 'Two', `staffonly_${sfx}`,
      `staffonly-${sfx}@shop.example.com`, STAFF_ONLY, 'staff-central-2',
    ]);
  });
}

const strip = (v: unknown, sfx: string): unknown =>
  JSON.parse(JSON.stringify(v).split(`-${sfx}`).join('-x').split(`_${sfx}`).join('_x'));

async function state(tenantId: string) {
  return db.withTenant(tenantId, async (tx) =>
    tx.query(
      `SELECT "firstName","lastName",username,email,"phoneNumber","emailVerified","betterAuthUserId",status::text AS status,"moduleAccess" FROM "User" WHERE tenant_id=$1 ORDER BY username`,
      [tenantId],
    ),
  );
}

describeGolden('packet40-D residue golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet40d] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_HEAD + SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet40d',
    };
    db = new DatabaseService({ config });
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    await seed(TENANT_C, 'c');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('lookup parity: shared phone picks customer, staff-only/unknown null', async () => {
    const a = service(false);
    const b = service(true);
    const sharedA = await inTenant(TENANT_A, () => a.findCustomerByPhone(SHARED));
    const sharedB = await inTenant(TENANT_B, () => b.findCustomerByPhone(SHARED));
    expect(strip(sharedB, 'b')).toEqual(strip(sharedA, 'a'));
    expect(sharedA?.firstName).toBe('Walk');
    const soA = await inTenant(TENANT_A, () => a.findCustomerByPhone(STAFF_ONLY));
    const soB = await inTenant(TENANT_B, () => b.findCustomerByPhone(STAFF_ONLY));
    expect(soA).toBeNull();
    expect(soB).toBeNull();
    expect(await inTenant(TENANT_A, () => a.findCustomerByPhone('01999999999'))).toBeNull();
    expect(await inTenant(TENANT_B, () => b.findCustomerByPhone('01999999999'))).toBeNull();
  });

  it('quick-create parity + idempotent re-call + existing returns candidate', async () => {
    const a = service(false);
    const b = service(true);
    const createdA = await inTenant(TENANT_A, () => a.quickCreateCustomer(NEW_PHONE, 'New Walk'));
    const createdB = await inTenant(TENANT_B, () => b.quickCreateCustomer(NEW_PHONE, 'New Walk'));
    expect({ ...createdB, id: 'x' }).toEqual({ ...createdA, id: 'x' });
    const againA = await inTenant(TENANT_A, () => a.quickCreateCustomer(NEW_PHONE, 'New Walk'));
    const againB = await inTenant(TENANT_B, () => b.quickCreateCustomer(NEW_PHONE, 'New Walk'));
    expect(againA.id).toBe(createdA.id);
    expect(againB.id).toBe(createdB.id);
    const existA = await inTenant(TENANT_A, () => a.quickCreateCustomer(SHARED));
    const existB = await inTenant(TENANT_B, () => b.quickCreateCustomer(SHARED));
    expect(strip(existB, 'b')).toEqual(strip(existA, 'a'));
    expect(strip(await state(TENANT_B), 'b')).toEqual(strip(await state(TENANT_A), 'a'));
  });

  it('cross-tenant isolation: C sees only its own rows', async () => {
    const b = service(true);
    const inC = await inTenant(TENANT_C, () => b.findCustomerByPhone(NEW_PHONE));
    expect(inC).toBeNull();
    const createdC = await inTenant(TENANT_C, () => b.quickCreateCustomer(NEW_PHONE, 'C Walk'));
    expect(createdC.firstName).toBe('C Walk');
    const rowsC = await state(TENANT_C);
    expect(rowsC.filter((r) => r.phoneNumber === NEW_PHONE)).toHaveLength(1);
  });
});
