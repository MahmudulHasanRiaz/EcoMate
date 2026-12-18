import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { ChannelEntitiesDrizzleRepository } from '../../src/channel-entities/channel-entities-drizzle.repository';
import { ProductsDrizzleRepository } from '../../src/products/products-drizzle.repository';
import { ReferralsDrizzleRepository } from '../../src/referrals/referrals-drizzle.repository';
import { SalesChannelDrizzleRepository } from '../../src/sales-channel/sales-channel-drizzle.repository';
import { SOURCE_PLATFORM_SEEDS } from '../../src/sales-channel/sales-channel.constants';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet18-D (DEC-22):
 * write closures channel-entities.writes / referrals.writes /
 * sales-channel.writes / products.writes (reorderVariants only).
 * Flags OFF; repositories exercised directly. Old path: REAL
 * PrismaClient per tenant (adapter-pg, tenant GUC via pool
 * options, RLS alone, exact service data shapes).
 *
 * PINNED Prisma (not exercised on Drizzle): products
 * create/update/drafts/generate/updateVariant/removeVariant(s)/
 * remove/syncTags/syncEffectivePrice (stock quantities, price
 * arithmetic, media + store-sync exactly-once), referrals
 * convertLead/convertForOrder (coupon minting + money),
 * channel dayClose (expectedBalance money arithmetic).
 *
 * Schema mirrors prisma/schema.prisma + baseline for touched
 * tables; User/CustomerProfile/Order/PosSession carry only the
 * columns these closures read. SourcePlatform is GLOBAL (no
 * tenant_id, no RLS) exactly as production. RLS FORCE + policy
 * + guard mirror 0002 on tenant tables.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_TABLES = [
  'SalesChannelEntity',
  'SystemSetting',
  'Warehouse',
  'PosShowroomStaff',
  'PosTerminal',
  'PosSession',
  'User',
  'Referral',
  'ReferralLead',
  'ReferralReward',
  'CustomerProfile',
  'Order',
  'ProductVariant',
];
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
CREATE TYPE "WarehouseType" AS ENUM ('main', 'showroom', 'storage');

CREATE TABLE "SalesChannelEntity" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "platform" TEXT, "name" TEXT NOT NULL, "username" TEXT, "link" TEXT,
  "phone" TEXT, "address" TEXT, "note" TEXT, "logoUrl" TEXT, "icon" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "SalesChannelEntity_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SystemSetting" (
  ${TENANT_COL}, "key" TEXT NOT NULL, "value" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id", "key")
);
CREATE TABLE "Warehouse" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "type" "WarehouseType" NOT NULL DEFAULT 'main',
  "address" TEXT, "city" TEXT,
  "country" TEXT NOT NULL DEFAULT 'Bangladesh',
  "phone" TEXT, "email" TEXT, "logoUrl" TEXT, "hours" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "Warehouse_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Warehouse_tenant_id_slug_key"
  ON "Warehouse"("tenant_id", "slug");
CREATE TABLE "User" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "firstName" TEXT NOT NULL,
  "lastName" TEXT NOT NULL, "email" TEXT NOT NULL,
  "phoneNumber" TEXT NOT NULL, "betterAuthUserId" TEXT,
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PosShowroomStaff" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "showroomId" TEXT NOT NULL,
  "userId" TEXT NOT NULL, "roles" TEXT[] NOT NULL DEFAULT '{}', ${STAMPS},
  CONSTRAINT "PosShowroomStaff_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PosShowroomStaff_showroomId_fkey"
    FOREIGN KEY ("showroomId") REFERENCES "Warehouse"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PosShowroomStaff_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PosShowroomStaff_showroomId_userId_key"
  ON "PosShowroomStaff"("showroomId", "userId");
CREATE TABLE "PosTerminal" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "showroomId" TEXT NOT NULL,
  "name" TEXT NOT NULL, "device" TEXT, "printer" TEXT,
  "cashDrawer" TEXT, "barcodeScanner" TEXT, "cardMachine" TEXT,
  "offlineSelling" BOOLEAN NOT NULL DEFAULT true, "shift" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "lastSeenAt" TIMESTAMP(3),
  "offlineQueueCount" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "PosTerminal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PosTerminal_showroomId_fkey"
    FOREIGN KEY ("showroomId") REFERENCES "Warehouse"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "PosSession" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "showroomId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'open',
  CONSTRAINT "PosSession_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Referral" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "referrerId" TEXT NOT NULL,
  "totalReferrals" INTEGER NOT NULL DEFAULT 0,
  "totalReward" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "Referral_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Referral_referrerId_fkey"
    FOREIGN KEY ("referrerId") REFERENCES "User"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Referral_tenant_id_code_key"
  ON "Referral"("tenant_id", "code");
CREATE TABLE "ReferralLead" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "referralId" TEXT NOT NULL,
  "phone" TEXT NOT NULL, "name" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending', "orderId" TEXT,
  "rewardAmount" DECIMAL(10,2),
  "rewardGiven" BOOLEAN NOT NULL DEFAULT false, ${STAMPS},
  CONSTRAINT "ReferralLead_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ReferralLead_referralId_fkey"
    FOREIGN KEY ("referralId") REFERENCES "Referral"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "ReferralReward" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "referralId" TEXT NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'coupon',
  "amount" DECIMAL(10,2) NOT NULL, "description" TEXT,
  "givenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReferralReward_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ReferralReward_referralId_fkey"
    FOREIGN KEY ("referralId") REFERENCES "Referral"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "CustomerProfile" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "phone" TEXT NOT NULL,
  CONSTRAINT "CustomerProfile_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Order" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "customerId" TEXT,
  CONSTRAINT "Order_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Order_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "CustomerProfile"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE TABLE "SourcePlatform" (
  "slug" TEXT NOT NULL, "displayName" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true, "capabilities" TEXT[],
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "SourcePlatform_pkey" PRIMARY KEY ("slug")
);
CREATE TABLE "ProductVariant" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "productId" TEXT NOT NULL,
  "sku" TEXT NOT NULL, "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "price" DECIMAL(10,2), "salePrice" DECIMAL(10,2),
  "stock" INTEGER NOT NULL DEFAULT 0, "standardCost" DECIMAL(10,2),
  "image" TEXT, "images" JSONB,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  "reservedStock" INTEGER NOT NULL DEFAULT 0,
  "warehouseId" TEXT, "binLocationId" TEXT,
  CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductVariant_tenant_id_sku_key"
  ON "ProductVariant"("tenant_id", "sku");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TENANT_TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON "SourcePlatform" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let channel: ChannelEntitiesDrizzleRepository;
let referrals: ReferralsDrizzleRepository;
let sales: SalesChannelDrizzleRepository;
let products: ProductsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const W = '2026-02-01 10:00:00';

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ` +
          `RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
    }
  });
}

function normalized(row: Record<string, unknown>): Record<string, unknown> {
  const { tenantId: _t, id: _i, createdAt, updatedAt, ...rest } = row;
  if (createdAt && updatedAt) {
    expect((createdAt as Date).getTime()).toBe((updatedAt as Date).getTime());
  }
  return rest;
}
const codeOf = (err: unknown) => (err as { code?: string })?.code;

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet18d] mode=${golden.mode} server=${golden.serverVersion}`,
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
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet18d',
  };
  db = new DatabaseService({ config });
  channel = new ChannelEntitiesDrizzleRepository(db);
  referrals = new ReferralsDrizzleRepository(db);
  sales = new SalesChannelDrizzleRepository(db);
  products = new ProductsDrizzleRepository(db);

  const user = (id: string, phoneNumber: string) => ({
    id,
    firstName: 'Karim',
    lastName: 'Rahman',
    email: `${id}@example.com`,
    phoneNumber,
    betterAuthUserId: null,
  });
  await seed(TENANT_A, 'User', [user('user-a', '01800000000')]);
  await seed(TENANT_B, 'User', [user('user-b', '01800000000')]);

  const warehouse = (id: string, slug: string, type: string) => ({
    id,
    name: id,
    slug,
    type,
    address: null,
    city: null,
    country: 'Bangladesh',
    phone: null,
    email: null,
    logoUrl: null,
    hours: null,
    isActive: true,
    createdAt: W,
    updatedAt: W,
  });
  await seed(TENANT_A, 'Warehouse', [
    warehouse('wh-a-main', 'main', 'showroom'),
    warehouse('wh-a-store', 'storage-a', 'storage'),
  ]);
  await seed(TENANT_B, 'Warehouse', [
    warehouse('wh-b-main', 'main', 'showroom'),
    warehouse('wh-b-store', 'storage-b', 'storage'),
  ]);
  await seed(TENANT_B, 'SystemSetting', [
    { key: 'store_phone', value: ' 01900000000 ', updatedAt: W },
  ]);

  const variant = (id: string, sortOrder: number) => ({
    id,
    productId: 'prod-1',
    sku: id,
    sortOrder,
    price: '1250.50',
    salePrice: null,
    stock: 7,
    standardCost: '900.00',
    image: null,
    images: null,
    isActive: true,
    createdAt: W,
    updatedAt: W,
    reservedStock: 2,
    warehouseId: null,
    binLocationId: null,
  });
  await seed(TENANT_A, 'ProductVariant', [
    variant('var-a-1', 0),
    variant('var-a-2', 1),
  ]);
  await seed(TENANT_B, 'ProductVariant', [
    variant('var-b-1', 0),
    variant('var-b-2', 1),
  ]);

  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return new PrismaClient({ adapter: new PrismaPg(pool) });
  };
  prismaA = mkPrisma(TENANT_A);
  prismaB = mkPrisma(TENANT_B);
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaB?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await db?.onModuleDestroy();
  await golden?.stop();
});

describe('packet18d golden posture', () => {
  it('RLS forced on tenant tables, none on SourcePlatform; no-GUC sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relname FROM pg_class
         WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TENANT_TABLES],
      );
      expect(forced.rows).toHaveLength(TENANT_TABLES.length);
      const sp = await client.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = 'SourcePlatform'`,
      );
      expect(sp.rows[0]).toEqual({
        relrowsecurity: false,
        relforcerowsecurity: false,
      });
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "Warehouse"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });
});

describe('packet18d channel-entities.writes golden', () => {
  it('entity create equivalence + read-back; update merged guard; remove', async () => {
    const data = {
      channel: 'MESSAGING',
      platform: 'whatsapp',
      name: 'শপ',
      phone: '01700000000',
    };
    const oldRow = await prismaA.salesChannelEntity.create({ data });
    const newRow: any = await channel.createEntity(TENANT_B, { ...data });
    assertZeroDiff('entity create', normalized(oldRow), normalized(newRow));
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));
    assertZeroDiff(
      'entity create read-back',
      await prismaB.salesChannelEntity.findFirst({ where: { id: newRow.id } }),
      newRow,
    );
    const updated: any = await channel.updateEntity(
      TENANT_B,
      newRow.id,
      (current) => {
        expect(current.name).toBe('শপ');
        return { name: 'শপ ২', username: null };
      },
    );
    expect(updated.name).toBe('শপ ২');
    await expect(
      channel.updateEntity(TENANT_A, newRow.id, () => ({ name: 'Hijack' })),
    ).rejects.toThrow('Channel entity not found');
    await channel.removeEntity(TENANT_B, newRow.id);
    expect(
      await prismaB.salesChannelEntity.findFirst({ where: { id: newRow.id } }),
    ).toBeNull();
  });

  it('ensureDefaultPhoneEntity idempotent; no phone = no row', async () => {
    await channel.ensureDefaultPhoneEntity(TENANT_B);
    await channel.ensureDefaultPhoneEntity(TENANT_B);
    const rows = await prismaB.salesChannelEntity.findMany({
      where: { channel: 'PHONE_CALL' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].phone).toBe('01900000000');
    await channel.ensureDefaultPhoneEntity(TENANT_A);
    expect(
      await prismaA.salesChannelEntity.findMany({
        where: { channel: 'PHONE_CALL' },
      }),
    ).toHaveLength(0);
  });

  it('showroom slug loop, convert warehouse, cross-tenant guard', async () => {
    const created: any = await channel.createShowroom(
      TENANT_B,
      { name: 'Main' },
      undefined,
      'main',
    );
    expect(created.slug).toBe('main-2');
    expect(created.type).toBe('showroom');
    const oldRow = await prismaA.warehouse.create({
      data: { name: 'Main', slug: 'main-2', type: 'showroom' },
    });
    assertZeroDiff('showroom create', normalized(oldRow), normalized(created));
    const converted: any = await channel.createShowroom(
      TENANT_B,
      { name: 'Converted' },
      'wh-b-store',
      'converted',
    );
    expect(converted.type).toBe('showroom');
    expect(converted.isActive).toBe(true);
    await expect(
      channel.createShowroom(TENANT_A, { name: 'X' }, 'wh-b-main', 'x'),
    ).rejects.toThrow('Warehouse not found');
  });

  it('updateShowroom empty bump; removeShowroom session/staff/clean legs', async () => {
    const bumped: any = await channel.updateShowroom(TENANT_B, 'wh-b-main', {});
    expect(bumped.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-02-01T10:00:00Z').getTime(),
    );
    await seed(TENANT_B, 'PosSession', [
      { id: 'sess-b-1', showroomId: 'wh-b-main', status: 'open' },
    ]);
    await expect(channel.removeShowroom(TENANT_B, 'wh-b-main')).rejects.toThrow(
      'Close open POS sessions',
    );
    await db.withTenant(TENANT_B, async (tx) => {
      await tx.query(
        `UPDATE "PosSession" SET status = 'closed' WHERE tenant_id = $1`,
        [TENANT_B],
      );
    });
    const assigned: any = await channel.assignStaff(
      TENANT_B,
      'wh-b-main',
      'user-b',
      ['POS_CASHIER'],
    );
    expect(assigned.user.email).toBe('user-b@example.com');
    const closed = await channel.removeShowroom(TENANT_B, 'wh-b-main');
    expect(closed).toEqual({
      message: 'Showroom closed',
      closed: true,
      name: 'wh-b-main',
    });
    await channel.removeStaff(TENANT_B, 'wh-b-main', 'user-b');
    const deleted = await channel.removeShowroom(TENANT_B, 'wh-b-main');
    expect(deleted.closed).toBe(false);
    const row = await prismaB.warehouse.findFirst({
      where: { id: 'wh-b-main' },
    });
    expect(row.type).toBe('storage');
    expect(row.isActive).toBe(false);
  });

  it('assignStaff upsert twice = one row, roles replaced; concurrent safe', async () => {
    await channel.updateShowroom(TENANT_B, 'wh-b-store', {});
    // wh-b-store was converted to showroom above.
    const results = await Promise.all([
      channel.assignStaff(TENANT_B, 'wh-b-store', 'user-b', ['POS_CASHIER']),
      channel.assignStaff(TENANT_B, 'wh-b-store', 'user-b', ['POS_MANAGER']),
    ]);
    expect(results).toHaveLength(2);
    const rows = await prismaB.posShowroomStaff.findMany({
      where: { showroomId: 'wh-b-store', userId: 'user-b' },
    });
    expect(rows).toHaveLength(1);
    const again: any = await channel.assignStaff(
      TENANT_B,
      'wh-b-store',
      'user-b',
      ['POS_ADMIN', 'POS_CASHIER'],
    );
    expect(again.roles).toEqual(['POS_ADMIN', 'POS_CASHIER']);
    await expect(
      channel.assignStaff(TENANT_B, 'wh-b-store', 'user-a', ['POS_CASHIER']),
    ).rejects.toThrow('User not found');
  });

  it('terminal create/update/heartbeat/remove + cross-showroom guard', async () => {
    const created: any = await channel.createTerminal(TENANT_B, 'wh-b-store', {
      name: 'Counter 1',
    });
    expect(created.offlineSelling).toBe(true);
    expect(created.offlineQueueCount).toBe(0);
    const oldRow = await prismaA.posTerminal.create({
      data: { showroomId: 'wh-a-main', name: 'Counter 1' },
    });
    const { showroomId: _sa, ...oldRest } = normalized(oldRow);
    const { showroomId: _sb, ...newRest } = normalized(created);
    assertZeroDiff('terminal create', oldRest, newRest);
    const beat: any = await channel.terminalHeartbeat(
      TENANT_B,
      'wh-b-store',
      created.id,
      5,
    );
    expect(beat.offlineQueueCount).toBe(5);
    expect(beat.lastSeenAt).toBeInstanceOf(Date);
    await expect(
      channel.updateTerminal(TENANT_B, 'wh-b-main', created.id, {
        name: 'Hijack',
      }),
    ).rejects.toThrow('Terminal not found');
    await channel.removeTerminal(TENANT_B, 'wh-b-store', created.id);
    expect(
      await prismaB.posTerminal.findFirst({ where: { id: created.id } }),
    ).toBeNull();
  });
});

describe('packet18d referrals.writes golden', () => {
  it('settings upsert merge equivalence; second upsert updates in place', async () => {
    await prismaA.systemSetting.upsert({
      where: {
        tenantId_key: { tenantId: TENANT_A, key: 'referral_settings' },
      },
      create: {
        key: 'referral_settings',
        value: JSON.stringify({ rewardAmountPoisha: 500 }),
      },
      update: { value: JSON.stringify({ rewardAmountPoisha: 500 }) },
    });
    await referrals.upsertSettings(TENANT_B, 'referral_settings', (current) => {
      expect(current).toBeNull();
      return JSON.stringify({ rewardAmountPoisha: 500 });
    });
    await referrals.upsertSettings(TENANT_B, 'referral_settings', (current) => {
      const parsed = JSON.parse(current!);
      return JSON.stringify({ ...parsed, friendRewardAmountPoisha: 250 });
    });
    const rowB = await prismaB.systemSetting.findFirst({
      where: { key: 'referral_settings' },
    });
    expect(JSON.parse(rowB.value)).toEqual({
      rewardAmountPoisha: 500,
      friendRewardAmountPoisha: 250,
    });
    const rowA = await prismaA.systemSetting.findFirst({
      where: { key: 'referral_settings' },
    });
    expect(JSON.parse(rowA.value).rewardAmountPoisha).toBe(500);
  });

  it('getOrCreate create equivalence, existing returns same, code loop', async () => {
    const created: any = await referrals.getOrCreateReferral(
      TENANT_B,
      'user-b',
      ['CODEB001'],
    );
    expect(created.code).toBe('CODEB001');
    expect(created.totalReward.toString()).toBe('0');
    expect(created.rewards).toEqual([]);
    const again: any = await referrals.getOrCreateReferral(TENANT_B, 'user-b', [
      'OTHER001',
    ]);
    expect(again.id).toBe(created.id);
    const oldRow = await prismaA.referral.create({
      data: { code: 'CODEA001', referrerId: 'user-a' },
      include: { rewards: true },
    });
    const {
      code: _ca,
      referrerId: _ra,
      rewards: _wa,
      ...oldRest
    } = normalized(oldRow);
    const {
      code: _cb,
      referrerId: _rb,
      rewards: _wb,
      ...newRest
    } = normalized(created);
    assertZeroDiff('referral create', oldRest, newRest);
    // Candidate clash loop: CODEB001 taken in B, second candidate wins
    // for a second referrer.
    await seed(TENANT_B, 'User', [
      {
        id: 'user-b2',
        firstName: 'A',
        lastName: 'B',
        email: 'b2@example.com',
        phoneNumber: '01600000000',
        betterAuthUserId: null,
      },
    ]);
    const second: any = await referrals.getOrCreateReferral(
      TENANT_B,
      'user-b2',
      ['CODEB001', 'CODEB002'],
    );
    expect(second.code).toBe('CODEB002');
  });

  it('claim guards: success, self, existing, prior customer, rate limit', async () => {
    const claim = (phone: string, max = 20) =>
      referrals.claimReferral(TENANT_B, {
        code: 'CODEB001',
        phone,
        variants: [phone, phone.slice(1), `0${phone.slice(4)}`],
        name: 'Friend',
        since: new Date(Date.now() - 24 * 60 * 60 * 1000),
        maxLeadsPerDay: max,
        isSelfPhone: (referrer) =>
          referrer === '01800000000' && phone === '+8801800000000',
      });
    const lead = await claim('+8801700000000');
    expect(lead.status).toBe('pending');
    const readBack = await prismaB.referralLead.findFirst({
      where: { id: lead.id },
    });
    expect(readBack.phone).toBe('+8801700000000');
    expect(readBack.rewardAmount).toBeNull();
    await expect(claim('+8801700000000')).rejects.toThrow(
      'already used a referral code',
    );
    await expect(claim('+8801800000000')).rejects.toThrow(
      'your own referral code',
    );
    await seed(TENANT_B, 'CustomerProfile', [
      { id: 'cust-b-1', phone: '01500000000' },
    ]);
    await seed(TENANT_B, 'Order', [{ id: 'ord-b-1', customerId: 'cust-b-1' }]);
    await expect(claim('+8801500000000')).rejects.toThrow('already a customer');
    await expect(claim('+8801400000000', 1)).rejects.toThrow(
      'Referral limit reached',
    );
    // Cross-tenant: A's code is invisible in B.
    await expect(
      referrals.claimReferral(TENANT_B, {
        code: 'CODEA001',
        phone: '+8801300000000',
        variants: ['+8801300000000'],
        name: null,
        since: new Date(),
        maxLeadsPerDay: 20,
        isSelfPhone: () => false,
      }),
    ).rejects.toThrow('Invalid referral code');
  });

  it('setActive equivalence + cross-tenant NotFound; Decimal exact', async () => {
    const rowB = await prismaB.referral.findFirst({
      where: { code: 'CODEB001' },
    });
    const updated: any = await referrals.setActive(TENANT_B, rowB.id, false);
    expect(updated.isActive).toBe(false);
    expect(updated.totalReward.toString()).toBe('0');
    assertZeroDiff(
      'setActive read-back',
      await prismaB.referral.findFirst({ where: { id: rowB.id } }),
      updated,
    );
    await expect(referrals.setActive(TENANT_A, rowB.id, true)).rejects.toThrow(
      'Referral not found',
    );
  });
});

describe('packet18d sales-channel.writes golden', () => {
  it('ensureDefaults insert-only: customised row preserved, idempotent', async () => {
    const owner = new Client({ connectionString: golden.ownerUrl });
    await owner.connect();
    try {
      await owner.query(
        `INSERT INTO "SourcePlatform" (slug, "displayName", enabled, ` +
          `capabilities, "sortOrder", "createdAt", "updatedAt") VALUES ` +
          `('facebook', 'My Facebook', false, ARRAY['MESSAGING'], 1, ` +
          `now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
      );
    } finally {
      await owner.end();
    }
    const seeds = SOURCE_PLATFORM_SEEDS.map((s) => ({
      slug: s.slug,
      displayName: s.displayName,
      capabilities: s.capabilities as string[],
      sortOrder: s.sortOrder,
    }));
    await sales.ensureDefaults(TENANT_B, seeds);
    await sales.ensureDefaults(TENANT_A, seeds);
    const rows = await prismaA.sourcePlatform.findMany({
      orderBy: { slug: 'asc' },
    });
    expect(rows).toHaveLength(SOURCE_PLATFORM_SEEDS.length);
    const fb = rows.find((r: { slug: string }) => r.slug === 'facebook');
    expect(fb.displayName).toBe('My Facebook');
    expect(fb.enabled).toBe(false);
    expect(fb.capabilities).toEqual(['MESSAGING']);
    const google = rows.find((r: { slug: string }) => r.slug === 'google');
    expect(google.capabilities).toContain('MARKETING_SOURCE');
  });
});

describe('packet18d products.writes golden', () => {
  it('reorder equivalence; stock/price untouched exact', async () => {
    await prismaA.$transaction([
      prismaA.productVariant.update({
        where: { id: 'var-a-2' },
        data: { sortOrder: 0 },
      }),
      prismaA.productVariant.update({
        where: { id: 'var-a-1' },
        data: { sortOrder: 1 },
      }),
    ]);
    await products.reorderVariants(TENANT_B, ['var-b-2', 'var-b-1']);
    const a = await prismaA.productVariant.findMany({
      orderBy: { sortOrder: 'asc' },
    });
    const b = await prismaB.productVariant.findMany({
      orderBy: { sortOrder: 'asc' },
    });
    expect(b.map((v: { sortOrder: number }) => v.sortOrder)).toEqual(
      a.map((v: { sortOrder: number }) => v.sortOrder),
    );
    for (const v of b) {
      expect(v.managedStockQuantity).toBe(7);
      expect(v.reservedStock).toBe(2);
      expect(v.price.toString()).toBe('1250.5');
      expect(v.standardCost.toString()).toBe('900');
    }
  });

  it('missing variant P2025 rolls back earlier updates; cross-tenant P2025', async () => {
    const err = await products
      .reorderVariants(TENANT_B, ['var-b-1', 'nope'])
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
    const v1 = await prismaB.productVariant.findFirst({
      where: { id: 'var-b-1' },
    });
    expect(v1.sortOrder).toBe(1); // unchanged from previous test
    const err2 = await products
      .reorderVariants(TENANT_A, ['var-b-1'])
      .catch((e: unknown) => e);
    expect(codeOf(err2)).toBe('P2025');
  });

  it('withTenant throw rolls the insert back', async () => {
    await expect(
      db.withTenant(TENANT_B, async (tx) => {
        await tx.query(
          `INSERT INTO "SalesChannelEntity" AS e (tenant_id, id, channel, ` +
            `name, "isActive", "sortOrder", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, 'MESSAGING', 'Rollback', true, 0, ` +
            `now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
          [TENANT_B, 'ent-rollback'],
        );
        throw new Error('rollback please');
      }),
    ).rejects.toThrow('rollback please');
    expect(
      await prismaB.salesChannelEntity.findFirst({
        where: { id: 'ent-rollback' },
      }),
    ).toBeNull();
  });
});
