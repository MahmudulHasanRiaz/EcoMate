import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { CustomerAddressService } from '../customer-address.service';
import { syncCustomerAddressesFromOrderInTx } from '../customers-drizzle.repository';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + concurrency + rollback,
 * packet25 batch B (DEC-22): syncCustomerAddressesFromOrderInTx,
 * the SQL InTx leaf twin of CustomerAddressService.syncFromOrder
 * (orders.create prerequisite, packet24-A census item 2; no
 * closure key, no live caller, flag OFF). Tenant A = real
 * Prisma service inside a Prisma $transaction (RLS alone),
 * tenant B = leaf inside DatabaseService.withTenant, identical
 * inputs, zero-diff created counts + address-book rows.
 * PINNED divergences (asserted): advisory-lock serialisation
 * (parallel same-address syncs all resolve, exactly one default
 * per role — Prisma races into P2002/double-default),
 * cross-tenant profile P2003 (Prisma would insert under the
 * caller tenant), DB-clock timestamps.
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET25B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet25b-address-sync.golden --runInBand
 */
const describeGolden =
  process.env.PACKET25B_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "CustomerProfile" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "betterAuthUserId" TEXT,
  "externalId" TEXT, "phone" TEXT NOT NULL, "email" TEXT,
  "name" TEXT NOT NULL, "dateOfBirth" TIMESTAMP(3), "company" TEXT,
  ${STAMPS}, "lastOrderIp" TEXT, "lastOrderAt" TIMESTAMP(3),
  CONSTRAINT "CustomerProfile_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CustomerProfile_tenant_id_phone_key"
  ON "CustomerProfile"("tenant_id","phone");
CREATE TYPE "CustomerAddressType" AS ENUM ('SHIPPING','BILLING');
CREATE TABLE "CustomerAddress" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "customerProfileId" TEXT NOT NULL,
  "type" "CustomerAddressType" NOT NULL DEFAULT 'SHIPPING',
  "label" TEXT, "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "fullName" TEXT NOT NULL, "phone" TEXT NOT NULL,
  "addressLine" TEXT NOT NULL, "area" TEXT, "thana" TEXT,
  "district" TEXT, "division" TEXT, "postalCode" TEXT,
  "country" TEXT NOT NULL DEFAULT 'Bangladesh',
  "normalizedHash" TEXT, "sourceOrderId" TEXT, ${STAMPS},
  CONSTRAINT "CustomerAddress_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CustomerAddress_customerProfileId_fkey"
    FOREIGN KEY ("customerProfileId") REFERENCES "CustomerProfile"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CustomerAddress_customerProfileId_type_normalizedHash_key"
  ON "CustomerAddress"("customerProfileId","type","normalizedHash");
CREATE INDEX "CustomerAddress_tenant_id_customerProfileId_type_idx"
  ON "CustomerAddress"("tenant_id","customerProfileId","type");
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['CustomerProfile','CustomerAddress'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const ADDR = {
  fullName: 'Test Person',
  phone: '+8801700000000',
  addressLine: 'House 12, Road 5',
  area: 'Mirpur',
  thana: 'Mirpur Thana',
  district: 'Dhaka',
  postalCode: '1216',
};

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];

async function seedProfile(tenantId: string, id: string, phone: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "CustomerProfile" (id, phone, name, "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, 'Test', $3, $3)`,
      [id, phone, W],
    );
  });
}

async function book(tenantId: string, profileId: string) {
  return db.withTenant(tenantId, async (tx) => {
    const rows = await tx.query(
      `SELECT type::text AS type, label, "isDefault", "fullName", phone, ` +
        `"addressLine", area, thana, district, division, "postalCode", ` +
        `country, "normalizedHash", "sourceOrderId" ` +
        `FROM "CustomerAddress" WHERE tenant_id = $1 ` +
        `AND "customerProfileId" = $2 ORDER BY type, "addressLine"`,
      [tenantId, profileId],
    );
    return rows;
  });
}

const leafSync = (
  tenantId: string,
  profileId: string | null,
  shipping: unknown,
  billing: unknown,
  orderId: string,
) =>
  db.withTenant(
    tenantId,
    (tx) =>
      syncCustomerAddressesFromOrderInTx(tx, tenantId, {
        customerProfileId: profileId,
        shippingAddress: shipping,
        billingAddress: billing,
        orderId,
      }),
    { accessMode: 'read-write', operationClass: 'write' },
  );

describeGolden('packet25b customer-address sync InTx leaf golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet25b] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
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
      applicationName: 'ecomate-golden-packet25b',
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
    await seedProfile(TENANT_A, 'cust-a', '+8801711111111');
    await seedProfile(TENANT_B, 'cust-b', '+8801822222222');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('zero-diff vs Prisma: seed both roles, reuse, new address, billing-only', async () => {
    const service = new CustomerAddressService(prismaA);
    const prismaSync = (shipping: unknown, billing: unknown, oid: string) =>
      prismaA.$transaction((tx: never) =>
        service.syncFromOrder(tx, {
          customerProfileId: 'cust-a',
          shippingAddress: shipping,
          billingAddress: billing,
          orderId: oid,
        }),
      );
    const steps: [unknown, unknown, string][] = [
      [ADDR, null, 'o1'], // seeds SHIPPING + BILLING, both default
      [ADDR, null, 'o2'], // fingerprint reuse, creates 0
      [{ ...ADDR, addressLine: 'House 99, Road 5' }, null, 'o3'], // new, not default
      [null, { ...ADDR, addressLine: 'Flat 9, Road 1' }, 'o4'], // billing-only
      [{ area: 'Mirpur' }, null, 'o5'], // no address line: no-op
    ];
    for (const [shipping, billing, oid] of steps) {
      const a = await prismaSync(shipping, billing, oid);
      const b = await leafSync(TENANT_B, 'cust-b', shipping, billing, oid);
      expect(b).toBe(a);
    }
    assertZeroDiff('address book', await book(TENANT_A, 'cust-a'), await book(TENANT_B, 'cust-b'));
    const rowsB = await book(TENANT_B, 'cust-b');
    expect(rowsB).toHaveLength(5);
    expect(rowsB.filter((r) => r.isDefault)).toHaveLength(2);
  });

  it('null profile no-op; cross-tenant / missing profile P2003, nothing written', async () => {
    await expect(leafSync(TENANT_B, null, ADDR, null, 'o6')).resolves.toBe(0);
    await expect(
      leafSync(TENANT_B, 'cust-a', ADDR, null, 'o7'),
    ).rejects.toMatchObject({ code: 'P2003' });
    await expect(
      leafSync(TENANT_B, 'no-such', ADDR, null, 'o8'),
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(await book(TENANT_B, 'cust-a')).toHaveLength(0);
  });

  it('isolation: no-GUC read sees 0; tenant B book invisible to A sync', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT count(*)::int AS n FROM "CustomerAddress"`,
      );
      expect(r.rows[0].n).toBe(0);
    } finally {
      await client.end().catch(() => undefined);
    }
    // Same address, fresh B profile: creates its own rows even
    // though tenant A already holds the fingerprint.
    await seedProfile(TENANT_B, 'cust-b2', '+8801833333333');
    await expect(leafSync(TENANT_B, 'cust-b2', ADDR, null, 'o9')).resolves.toBe(2);
  });

  it('concurrency: 4 parallel same-address syncs all resolve, 2 rows, 1 default/role', async () => {
    await seedProfile(TENANT_B, 'cust-race', '+8801844444444');
    const created = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        leafSync(TENANT_B, 'cust-race', ADDR, null, `race-${i}`),
      ),
    );
    expect(created.reduce((s, n) => s + n, 0)).toBe(2);
    const rows = await book(TENANT_B, 'cust-race');
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.isDefault)).toHaveLength(2);
  });

  it('concurrency: 4 parallel different first addresses, exactly 1 default/role', async () => {
    await seedProfile(TENANT_B, 'cust-race2', '+8801855555555');
    const created = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        leafSync(
          TENANT_B,
          'cust-race2',
          { ...ADDR, addressLine: `House ${i}, Road 5` },
          null,
          `race2-${i}`,
        ),
      ),
    );
    expect(created.reduce((s, n) => s + n, 0)).toBe(8);
    const rows = await book(TENANT_B, 'cust-race2');
    expect(rows).toHaveLength(8);
    for (const type of ['SHIPPING', 'BILLING']) {
      expect(
        rows.filter((r) => r.type === type && r.isDefault),
      ).toHaveLength(1);
    }
  });

  it('rollback: leaf joins caller tx — caller throw leaves no rows', async () => {
    await seedProfile(TENANT_B, 'cust-rb', '+8801866666666');
    await expect(
      db.withTenant(
        TENANT_B,
        async (tx) => {
          const n = await syncCustomerAddressesFromOrderInTx(tx, TENANT_B, {
            customerProfileId: 'cust-rb',
            shippingAddress: ADDR,
            billingAddress: null,
            orderId: 'rb-1',
          });
          expect(n).toBe(2);
          throw new Error('caller abort');
        },
        { accessMode: 'read-write', operationClass: 'write' },
      ),
    ).rejects.toThrow('caller abort');
    expect(await book(TENANT_B, 'cust-rb')).toHaveLength(0);
  });
});
