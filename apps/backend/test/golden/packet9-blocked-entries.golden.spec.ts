import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { BlockedEntriesDrizzleRepository } from '../../src/blocked-entries/blocked-entries-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet9 owed golden
 * (PLAN-v3 §5/§3, DEC-22): blocked-entries 'blocked-entries.crud'
 * closure — listEntries, createIp/PhoneBlock (ON CONFLICT upserts),
 * createAutoIp/PhoneBlock (whitelisted -> null), unblock,
 * toggleWhitelist (atomic NOT), findLiveBlockedIp/Phone,
 * listBlockedPhonePage, countPhoneOrders, expireIps/Phones.
 *
 * New path = BlockedEntriesDrizzleRepository on
 * DatabaseService.withTenant (explicit tenant_id predicate + RLS).
 * Old-shape reads = parameterized SQL on a raw pg client with the
 * tenant GUC set tx-locally by hand and NO explicit tenant
 * predicate — what Prisma effectively executes under RLS alone —
 * in Prisma model order. Canonical-JSON zero-diff required on
 * reads; writes are proven by old-shape read-back zero-diff plus
 * the exact branch-table state the Prisma findFirst+update/upsert
 * legs produced (active vs inactive, undefined-keeps vs
 * explicit-null-clears, blockType upgrade-only, ip-manual keeps
 * autoBlocked while phone-manual clears it, auto keeps
 * reason/blockedBy). Concurrent upsert/toggle cases prove the
 * single-statement semantics the multi-statement Prisma legs
 * could not guarantee.
 *
 * FK constraints deliberately omitted (packet6/7/8/9 precedent) so
 * corrupt cross-tenant references can exist (countPhoneOrders
 * join trap); "Order"/"CustomerProfile" carry only the columns
 * this closure touches. BlockedIp/BlockedPhone column
 * types/defaults/uniques mirror prisma/schema.prisma; RLS/guard
 * posture mirrors 0002_rls_and_tenant_guards.
 *
 * Deliberate deviation, both sides equally: list ordering adds id
 * DESC tiebreaker inside Prisma's previously-unspecified
 * blockedAt-DESC ties.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const TENANT_TABLES = ['BlockedIp', 'BlockedPhone', 'Order', 'CustomerProfile'];

const TENANT_COL =
  `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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

CREATE TABLE "BlockedIp" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "ip" TEXT NOT NULL,
    "blockType" TEXT NOT NULL DEFAULT 'order',
    "reason" TEXT,
    "blockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "blockedBy" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "whitelisted" BOOLEAN NOT NULL DEFAULT false,
    "autoBlocked" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BlockedIp_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BlockedIp_tenant_id_ip_key"
  ON "BlockedIp"("tenant_id", "ip");

CREATE TABLE "BlockedPhone" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "phone" TEXT NOT NULL,
    "reason" TEXT,
    "blockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "blockedBy" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "whitelisted" BOOLEAN NOT NULL DEFAULT false,
    "autoBlocked" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BlockedPhone_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BlockedPhone_tenant_id_phone_key"
  ON "BlockedPhone"("tenant_id", "phone");

CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TABLE "Order" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "kind" "OrderKind" NOT NULL DEFAULT 'SALE',
    "customerId" TEXT, "guestPhone" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CustomerProfile" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "phone" TEXT NOT NULL,
    CONSTRAINT "CustomerProfile_pkey" PRIMARY KEY ("id")
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['BlockedIp','BlockedPhone','Order','CustomerProfile'] LOOP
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

GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let repo: BlockedEntriesDrizzleRepository;

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-blocked-entries',
  };
}

type SeedRow = Record<string, unknown>;

async function seed(
  tenantId: string,
  table: string,
  rows: SeedRow[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

/** Old-shape read: GUC set tx-locally, NO tenant predicate (Prisma+RLS). */
async function oldQuery(
  tenantId: string,
  sql: string,
  params: unknown[],
): Promise<Record<string, unknown>[]> {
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
}

const IP_OLD_COLS =
  `tenant_id AS "tenantId", id, ip, "blockType", reason, ` +
  `("blockedAt" AT TIME ZONE 'UTC') AS "blockedAt", "blockedBy", ` +
  `"isActive", whitelisted, "autoBlocked", ` +
  `("expiresAt" AT TIME ZONE 'UTC') AS "expiresAt", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;
const PHONE_OLD_COLS =
  `tenant_id AS "tenantId", id, phone, reason, ` +
  `("blockedAt" AT TIME ZONE 'UTC') AS "blockedAt", "blockedBy", ` +
  `"isActive", whitelisted, "autoBlocked", ` +
  `("expiresAt" AT TIME ZONE 'UTC') AS "expiresAt", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

/** Wall-time seed stamp (TIMESTAMP(3) wall-time-as-UTC). */
const W = (d: string) => `${d} 10:00:00`;
const NOW = new Date('2026-02-10T10:00:00.000Z');

async function seedAll(): Promise<void> {
  // IPs A: blockedAt tie ip-a-002/003, whitelisted, expired,
  // future-expiry, inactive, Bangla reason. Same ip in B.
  await seed(TENANT_A, 'BlockedIp', [
    { id: 'ip-a-001', ip: '1.1.1.1', blockType: 'full', reason: 'প্রতারণা', blockedAt: W('2026-02-01'), blockedBy: 'admin-1', isActive: true, whitelisted: false, autoBlocked: false, expiresAt: null, createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
    { id: 'ip-a-002', ip: '2.2.2.2', blockType: 'order', reason: null, blockedAt: W('2026-02-03'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: true, expiresAt: W('2026-03-01'), createdAt: W('2026-02-03'), updatedAt: W('2026-02-03') },
    { id: 'ip-a-003', ip: '3.3.3.3', blockType: 'order', reason: 'tie', blockedAt: W('2026-02-03'), blockedBy: 'admin-2', isActive: true, whitelisted: true, autoBlocked: false, expiresAt: null, createdAt: W('2026-02-03'), updatedAt: W('2026-02-03') },
    { id: 'ip-a-004', ip: '4.4.4.4', blockType: 'full', reason: 'expired', blockedAt: W('2026-01-01'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: true, expiresAt: W('2026-02-01'), createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'ip-a-005', ip: '5.5.5.5', blockType: 'order', reason: 'inactive', blockedAt: W('2026-01-15'), blockedBy: 'admin-1', isActive: false, whitelisted: false, autoBlocked: false, expiresAt: null, createdAt: W('2026-01-15'), updatedAt: W('2026-01-15') },
  ]);
  await seed(TENANT_B, 'BlockedIp', [
    { id: 'ip-b-001', ip: '1.1.1.1', blockType: 'order', reason: 'B row', blockedAt: W('2026-02-02'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: false, expiresAt: null, createdAt: W('2026-02-02'), updatedAt: W('2026-02-02') },
  ]);

  await seed(TENANT_A, 'BlockedPhone', [
    { id: 'ph-a-001', phone: '+8801711111111', reason: 'manual', blockedAt: W('2026-02-01'), blockedBy: 'admin-1', isActive: true, whitelisted: false, autoBlocked: false, expiresAt: null, createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
    { id: 'ph-a-002', phone: '+8801722222222', reason: null, blockedAt: W('2026-02-04'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: true, expiresAt: W('2026-03-01'), createdAt: W('2026-02-04'), updatedAt: W('2026-02-04') },
    { id: 'ph-a-003', phone: '+8801733333333', reason: 'white', blockedAt: W('2026-02-05'), blockedBy: null, isActive: true, whitelisted: true, autoBlocked: false, expiresAt: null, createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
    { id: 'ph-a-004', phone: '+8801744444444', reason: 'expired-manual', blockedAt: W('2026-01-01'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: false, expiresAt: W('2026-02-01'), createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'ph-a-005', phone: '+8801755555555', reason: 'inactive', blockedAt: W('2026-01-15'), blockedBy: null, isActive: false, whitelisted: false, autoBlocked: false, expiresAt: null, createdAt: W('2026-01-15'), updatedAt: W('2026-01-15') },
    { id: 'ph-a-006', phone: '+8801700000000', reason: 'manual-early', blockedAt: W('2026-01-20'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: false, expiresAt: null, createdAt: W('2026-01-20'), updatedAt: W('2026-01-20') },
  ]);
  await seed(TENANT_B, 'BlockedPhone', [
    { id: 'ph-b-001', phone: '+8801711111111', reason: 'B row', blockedAt: W('2026-02-02'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: false, expiresAt: null, createdAt: W('2026-02-02'), updatedAt: W('2026-02-02') },
  ]);

  // countPhoneOrders: customer-phone + guestPhone SALE in window;
  // RETURN, pre-window, other phone excluded; cross-tenant
  // customerId trap (order in A pointing at B's profile).
  await seed(TENANT_A, 'CustomerProfile', [
    { id: 'cust-a-1', phone: '+8801711111111' },
    { id: 'cust-a-2', phone: '+8801799999999' },
  ]);
  await seed(TENANT_B, 'CustomerProfile', [
    { id: 'cust-b-1', phone: '+8801711111111' },
  ]);
  await seed(TENANT_A, 'Order', [
    { id: 'ord-a-1', kind: 'SALE', customerId: 'cust-a-1', guestPhone: null, createdAt: W('2026-02-09') },
    { id: 'ord-a-2', kind: 'SALE', customerId: null, guestPhone: '+8801711111111', createdAt: W('2026-02-09') },
    { id: 'ord-a-3', kind: 'RETURN', customerId: 'cust-a-1', guestPhone: null, createdAt: W('2026-02-09') },
    { id: 'ord-a-4', kind: 'SALE', customerId: 'cust-a-1', guestPhone: null, createdAt: W('2026-01-01') },
    { id: 'ord-a-5', kind: 'SALE', customerId: 'cust-a-2', guestPhone: null, createdAt: W('2026-02-09') },
    { id: 'ord-a-6', kind: 'SALE', customerId: 'cust-b-1', guestPhone: null, createdAt: W('2026-02-09') },
  ]);
  await seed(TENANT_B, 'Order', [
    { id: 'ord-b-1', kind: 'SALE', customerId: 'cust-b-1', guestPhone: null, createdAt: W('2026-02-09') },
  ]);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-blocked-entries] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end();
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  repo = new BlockedEntriesDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('blocked-entries golden reads', () => {
  it('listEntries A both legs zero-diff vs old-shape (tie id DESC)', async () => {
    const { ipBlocks, phoneBlocks } = await repo.listEntries(TENANT_A, true, true);
    expect(ipBlocks.map((r) => r.id)).toEqual([
      'ip-a-003', 'ip-a-002', 'ip-a-001', 'ip-a-005', 'ip-a-004',
    ]);
    const oldIp = await oldQuery(
      TENANT_A,
      `SELECT ${IP_OLD_COLS} FROM "BlockedIp" ORDER BY "blockedAt" DESC, id DESC`,
      [],
    );
    assertZeroDiff('listEntries ip A', oldIp, ipBlocks);
    const oldPhone = await oldQuery(
      TENANT_A,
      `SELECT ${PHONE_OLD_COLS} FROM "BlockedPhone" ORDER BY "blockedAt" DESC, id DESC`,
      [],
    );
    assertZeroDiff('listEntries phone A', oldPhone, phoneBlocks);
    expect(ipBlocks[2].reason).toBe('প্রতারণা');
  });

  it('listEntries excluded legs empty; B sees only own same-value rows', async () => {
    const ipOnly = await repo.listEntries(TENANT_A, true, false);
    expect(ipOnly.phoneBlocks).toEqual([]);
    expect(ipOnly.ipBlocks.length).toBeGreaterThan(0);
    const phoneOnly = await repo.listEntries(TENANT_A, false, true);
    expect(phoneOnly.ipBlocks).toEqual([]);
    const b = await repo.listEntries(TENANT_B, true, true);
    expect(b.ipBlocks.map((r) => r.id)).toEqual(['ip-b-001']);
    expect(b.phoneBlocks.map((r) => r.id)).toEqual(['ph-b-001']);
    expect(b.ipBlocks[0].blockType).toBe('order');
  });

  it('findLiveBlockedIp full/order/whitelisted/expired/future + isolation', async () => {
    const full = await repo.findLiveBlockedIp(TENANT_A, '1.1.1.1', 'full', NOW);
    const old = await oldQuery(
      TENANT_A,
      `SELECT ${IP_OLD_COLS} FROM "BlockedIp" WHERE ip = $1 AND "isActive" = true ` +
        `AND whitelisted = false AND "blockType" = $2 ` +
        `AND ("expiresAt" IS NULL OR "expiresAt" > ($3::timestamptz AT TIME ZONE 'UTC')) LIMIT 1`,
      ['1.1.1.1', 'full', NOW.toISOString()],
    );
    assertZeroDiff('findLive full A', old[0], full);
    // B's same ip is 'order', not 'full'; A's full row invisible to B.
    expect(await repo.findLiveBlockedIp(TENANT_B, '1.1.1.1', 'full', NOW)).toBeNull();
    expect((await repo.findLiveBlockedIp(TENANT_B, '1.1.1.1', 'order', NOW))?.id).toBe('ip-b-001');
    // Future expiry still live; whitelisted/expired/inactive not.
    expect((await repo.findLiveBlockedIp(TENANT_A, '2.2.2.2', 'order', NOW))?.id).toBe('ip-a-002');
    expect(await repo.findLiveBlockedIp(TENANT_A, '3.3.3.3', 'order', NOW)).toBeNull();
    expect(await repo.findLiveBlockedIp(TENANT_A, '4.4.4.4', 'full', NOW)).toBeNull();
    expect(await repo.findLiveBlockedIp(TENANT_A, '5.5.5.5', 'order', NOW)).toBeNull();
    expect(await repo.findLiveBlockedIp(TENANT_A, '9.9.9.9', 'full', NOW)).toBeNull();
  });

  it('findLiveBlockedPhone live/whitelisted/expired/inactive + isolation', async () => {
    const live = await repo.findLiveBlockedPhone(TENANT_A, '+8801711111111', NOW);
    const old = await oldQuery(
      TENANT_A,
      `SELECT ${PHONE_OLD_COLS} FROM "BlockedPhone" WHERE phone = $1 AND "isActive" = true ` +
        `AND whitelisted = false ` +
        `AND ("expiresAt" IS NULL OR "expiresAt" > ($2::timestamptz AT TIME ZONE 'UTC')) LIMIT 1`,
      ['+8801711111111', NOW.toISOString()],
    );
    assertZeroDiff('findLive phone A', old[0], live);
    expect((await repo.findLiveBlockedPhone(TENANT_B, '+8801711111111', NOW))?.id).toBe('ph-b-001');
    expect(await repo.findLiveBlockedPhone(TENANT_A, '+8801733333333', NOW)).toBeNull();
    expect(await repo.findLiveBlockedPhone(TENANT_A, '+8801744444444', NOW)).toBeNull();
    expect(await repo.findLiveBlockedPhone(TENANT_A, '+8801755555555', NOW)).toBeNull();
  });

  it('listBlockedPhonePage manual-only, phone ASC paging, zero-diff', async () => {
    const page1 = await repo.listBlockedPhonePage(TENANT_A, NOW, 0, 1);
    const page2 = await repo.listBlockedPhonePage(TENANT_A, NOW, 1, 10);
    // Manual live only: ph-a-006 + ph-a-001 (auto/white/expired/inactive out).
    expect(page1).toEqual([{ phone: '+8801700000000' }]);
    expect(page2).toEqual([{ phone: '+8801711111111' }]);
    const old = await oldQuery(
      TENANT_A,
      `SELECT phone FROM "BlockedPhone" WHERE "isActive" = true AND whitelisted = false ` +
        `AND "autoBlocked" = false AND ("expiresAt" IS NULL OR "expiresAt" > ($1::timestamptz AT TIME ZONE 'UTC')) ` +
        `ORDER BY phone ASC LIMIT $2 OFFSET $3`,
      [NOW.toISOString(), 10, 0],
    );
    assertZeroDiff('phone page A', old, [...page1, ...page2]);
  });

  it('countPhoneOrders customer+guest, kind/window/cross-tenant traps', async () => {
    const since = new Date('2026-02-08T10:00:00.000Z');
    const count = await repo.countPhoneOrders(TENANT_A, '+8801711111111', since);
    // ord-a-1 (customer) + ord-a-2 (guest); RETURN/pre-window/other/
    // cross-tenant-profile (ord-a-6) excluded.
    expect(count).toBe(2);
    const old = await oldQuery(
      TENANT_A,
      `SELECT count(*)::int AS count FROM "Order" o ` +
        `LEFT JOIN "CustomerProfile" c ON c.id = o."customerId" ` +
        `WHERE o."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC') AND o.kind = 'SALE' ` +
        `AND (c.phone = $2 OR o."guestPhone" = $2)`,
      [since.toISOString(), '+8801711111111'],
    );
    expect(old[0].count).toBe(count);
    expect(await repo.countPhoneOrders(TENANT_B, '+8801711111111', since)).toBe(1);
    expect(await repo.countPhoneOrders(TENANT_A, '+8801700000000', since)).toBe(0);
  });
});

describe('blocked-entries golden writes (ON CONFLICT branch table)', () => {
  it('createIpBlock fresh insert: shape, equal stamps, old read-back zero-diff', async () => {
    const row = await repo.createIpBlock(TENANT_A, {
      ip: '10.0.0.1', blockType: 'order', reason: 'নতুন', blockedBy: 'admin-9',
    });
    expect(row.tenantId).toBe(TENANT_A);
    expect(row.isActive).toBe(true);
    expect(row.whitelisted).toBe(false);
    expect(row.autoBlocked).toBe(false);
    expect(row.expiresAt).toBeNull();
    expect(row.createdAt.getTime()).toBe(row.updatedAt.getTime());
    expect(row.createdAt.getTime()).toBe(row.blockedAt.getTime());
    const old = await oldQuery(
      TENANT_A, `SELECT ${IP_OLD_COLS} FROM "BlockedIp" WHERE ip = $1`, ['10.0.0.1'],
    );
    assertZeroDiff('createIp fresh read-back', old[0], row);
  });

  it('createIpBlock active conflict: no downgrade, COALESCE keeps, autoBlocked kept', async () => {
    // ip-a-001 active 'full': new 'order' must not downgrade;
    // undefined reason/blockedBy keep stored (Prisma ?? existing).
    const kept = await repo.createIpBlock(TENANT_A, { ip: '1.1.1.1', blockType: 'order' });
    expect(kept.id).toBe('ip-a-001');
    expect(kept.blockType).toBe('full');
    expect(kept.reason).toBe('প্রতারণা');
    expect(kept.blockedBy).toBe('admin-1');
    expect(kept.createdAt.toISOString()).toBe('2026-02-01T10:00:00.000Z');
    expect(kept.blockedAt.getTime()).toBeGreaterThan(kept.createdAt.getTime());
    // Explicit values overwrite on the active branch.
    const over = await repo.createIpBlock(TENANT_A, {
      ip: '1.1.1.1', blockType: 'order', reason: 'updated', blockedBy: 'admin-3',
    });
    expect(over.reason).toBe('updated');
    expect(over.blockedBy).toBe('admin-3');
    // ip-a-002 active auto 'order' + expiry: manual ip create
    // upgrades to 'full', clears expiry, keeps autoBlocked=true.
    const upgraded = await repo.createIpBlock(TENANT_A, { ip: '2.2.2.2', blockType: 'full' });
    expect(upgraded.id).toBe('ip-a-002');
    expect(upgraded.blockType).toBe('full');
    expect(upgraded.expiresAt).toBeNull();
    expect(upgraded.autoBlocked).toBe(true);
    // B's same-ip row untouched by A's conflicts.
    const b = await repo.findLiveBlockedIp(TENANT_B, '1.1.1.1', 'order', NOW);
    expect(b?.reason).toBe('B row');
  });

  it('createIpBlock inactive conflict: replace type, null clears, undefined keeps', async () => {
    // ip-a-005 inactive: explicit null reason clears (upsert branch
    // honours null), undefined blockedBy keeps stored.
    const row = await repo.createIpBlock(TENANT_A, {
      ip: '5.5.5.5', blockType: 'full', reason: null,
    });
    expect(row.id).toBe('ip-a-005');
    expect(row.blockType).toBe('full');
    expect(row.reason).toBeNull();
    expect(row.blockedBy).toBe('admin-1');
    expect(row.isActive).toBe(true);
    expect(row.expiresAt).toBeNull();
  });

  it('createPhoneBlock fresh + active clears autoBlocked + inactive null clears', async () => {
    const fresh = await repo.createPhoneBlock(TENANT_A, {
      phone: '+8801766666666', reason: 'fresh',
    });
    expect(fresh.autoBlocked).toBe(false);
    expect(fresh.createdAt.getTime()).toBe(fresh.blockedAt.getTime());
    const old = await oldQuery(
      TENANT_A, `SELECT ${PHONE_OLD_COLS} FROM "BlockedPhone" WHERE phone = $1`,
      ['+8801766666666'],
    );
    assertZeroDiff('createPhone fresh read-back', old[0], fresh);

    // ph-a-002 active auto: manual block clears autoBlocked+expiry,
    // undefined reason keeps stored (null here), blockedBy set.
    const manual = await repo.createPhoneBlock(TENANT_A, {
      phone: '+8801722222222', blockedBy: 'admin-5',
    });
    expect(manual.id).toBe('ph-a-002');
    expect(manual.autoBlocked).toBe(false);
    expect(manual.expiresAt).toBeNull();
    expect(manual.blockedBy).toBe('admin-5');

    // ph-a-005 inactive: explicit null clears reason.
    const reactivated = await repo.createPhoneBlock(TENANT_A, {
      phone: '+8801755555555', reason: null,
    });
    expect(reactivated.id).toBe('ph-a-005');
    expect(reactivated.reason).toBeNull();
    expect(reactivated.isActive).toBe(true);
    expect(reactivated.autoBlocked).toBe(false);
  });

  it('createAutoIpBlock fresh/active-upgrade/whitelisted-null/inactive', async () => {
    const expires = new Date('2026-02-11T10:00:00.000Z');
    const fresh = await repo.createAutoIpBlock(TENANT_A, {
      ip: '10.0.0.2', blockType: 'order', expiresAt: expires,
    });
    expect(fresh?.autoBlocked).toBe(true);
    expect(fresh?.reason).toBeNull();
    expect(fresh?.expiresAt?.toISOString()).toBe(expires.toISOString());

    // Whitelisted ip-a-003: null, row completely unchanged.
    const before = await oldQuery(
      TENANT_A, `SELECT ${IP_OLD_COLS} FROM "BlockedIp" WHERE id = $1`, ['ip-a-003'],
    );
    expect(
      await repo.createAutoIpBlock(TENANT_A, {
        ip: '3.3.3.3', blockType: 'full', expiresAt: expires,
      }),
    ).toBeNull();
    const after = await oldQuery(
      TENANT_A, `SELECT ${IP_OLD_COLS} FROM "BlockedIp" WHERE id = $1`, ['ip-a-003'],
    );
    assertZeroDiff('whitelisted ip unchanged', before, after);

    // Expired-but-active ip-a-004: active branch, 'order' does not
    // downgrade 'full', expiry replaced.
    const renewed = await repo.createAutoIpBlock(TENANT_A, {
      ip: '4.4.4.4', blockType: 'order', expiresAt: expires,
    });
    expect(renewed?.id).toBe('ip-a-004');
    expect(renewed?.blockType).toBe('full');
    expect(renewed?.expiresAt?.toISOString()).toBe(expires.toISOString());
    expect(renewed?.reason).toBe('expired');
  });

  it('createAutoPhoneBlock whitelisted-null + inactive reactivates, reason kept', async () => {
    const expires = new Date('2026-02-11T10:00:00.000Z');
    expect(
      await repo.createAutoPhoneBlock(TENANT_A, {
        phone: '+8801733333333', expiresAt: expires,
      }),
    ).toBeNull();
    const white = await oldQuery(
      TENANT_A, `SELECT ${PHONE_OLD_COLS} FROM "BlockedPhone" WHERE id = $1`, ['ph-a-003'],
    );
    expect(white[0].isActive).toBe(true);
    expect(white[0].expiresAt).toBeNull();

    await repo.unblock(TENANT_A, 'phone', 'ph-a-006');
    const auto = await repo.createAutoPhoneBlock(TENANT_A, {
      phone: '+8801700000000', expiresAt: expires,
    });
    expect(auto?.id).toBe('ph-a-006');
    expect(auto?.autoBlocked).toBe(true);
    expect(auto?.isActive).toBe(true);
    expect(auto?.reason).toBe('manual-early');
    expect(auto?.expiresAt?.toISOString()).toBe(expires.toISOString());
  });

  it('concurrent createIpBlock same ip converges on one row, same id', async () => {
    const [r1, r2, r3] = await Promise.all([
      repo.createIpBlock(TENANT_A, { ip: '10.0.0.3', blockType: 'order', reason: 'one' }),
      repo.createIpBlock(TENANT_A, { ip: '10.0.0.3', blockType: 'full', reason: 'two' }),
      repo.createIpBlock(TENANT_B, { ip: '10.0.0.3', blockType: 'order', reason: 'B' }),
    ]);
    expect(r1.id).toBe(r2.id);
    expect(r3.id).not.toBe(r1.id);
    const rows = await oldQuery(
      TENANT_A, `SELECT id FROM "BlockedIp" WHERE ip = $1`, ['10.0.0.3'],
    );
    expect(rows).toHaveLength(1);
  });

  it('unblock + toggleWhitelist own/cross-tenant/missing; toggle atomic x2', async () => {
    expect(await repo.unblock(TENANT_B, 'ip', 'ip-a-001')).toBe(false);
    expect(await repo.toggleWhitelist(TENANT_B, 'phone', 'ph-a-001')).toBe(false);
    expect(await repo.unblock(TENANT_A, 'ip', 'no-such-id')).toBe(false);
    expect(await repo.toggleWhitelist(TENANT_A, 'ip', 'no-such-id')).toBe(false);

    // Two concurrent toggles net back to original (atomic NOT;
    // read-then-write could lose one flip).
    const [t1, t2] = await Promise.all([
      repo.toggleWhitelist(TENANT_A, 'phone', 'ph-a-001'),
      repo.toggleWhitelist(TENANT_A, 'phone', 'ph-a-001'),
    ]);
    expect([t1, t2]).toEqual([true, true]);
    let row = await oldQuery(
      TENANT_A, `SELECT whitelisted FROM "BlockedPhone" WHERE id = $1`, ['ph-a-001'],
    );
    expect(row[0].whitelisted).toBe(false);
    expect(await repo.toggleWhitelist(TENANT_A, 'phone', 'ph-a-001')).toBe(true);
    row = await oldQuery(
      TENANT_A, `SELECT whitelisted FROM "BlockedPhone" WHERE id = $1`, ['ph-a-001'],
    );
    expect(row[0].whitelisted).toBe(true);
    await repo.toggleWhitelist(TENANT_A, 'phone', 'ph-a-001');

    expect(await repo.unblock(TENANT_A, 'ip', 'ip-a-001')).toBe(true);
    // Second unblock still true (row exists; Prisma findFirst+update).
    expect(await repo.unblock(TENANT_A, 'ip', 'ip-a-001')).toBe(true);
    expect(await repo.findLiveBlockedIp(TENANT_A, '1.1.1.1', 'full', NOW)).toBeNull();
    // B row still live.
    expect((await repo.findLiveBlockedIp(TENANT_B, '1.1.1.1', 'order', NOW))?.id).toBe('ip-b-001');
  });

  it('expireIps/Phones boundary lte, counts, own tenant only', async () => {
    // Clear pre-existing expired actives first so counts below are
    // exact regardless of earlier tests' outcomes.
    await repo.expireIps(TENANT_A, NOW);
    await repo.expirePhones(TENANT_A, NOW);
    await seed(TENANT_A, 'BlockedIp', [
      { id: 'ip-a-exp1', ip: '10.0.1.1', blockType: 'order', reason: null, blockedAt: W('2026-02-01'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: true, expiresAt: W('2026-02-10'), createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
      { id: 'ip-a-exp2', ip: '10.0.1.2', blockType: 'order', reason: null, blockedAt: W('2026-02-01'), blockedBy: null, isActive: false, whitelisted: false, autoBlocked: true, expiresAt: W('2026-02-01'), createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
    ]);
    await seed(TENANT_B, 'BlockedIp', [
      { id: 'ip-b-exp1', ip: '10.0.1.1', blockType: 'order', reason: null, blockedAt: W('2026-02-01'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: true, expiresAt: W('2026-02-01'), createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
    ]);
    // expiresAt == NOW expires (lte); already-inactive not counted.
    expect(await repo.expireIps(TENANT_A, NOW)).toBe(1);
    expect(await repo.expireIps(TENANT_A, NOW)).toBe(0);
    const bRow = await oldQuery(
      TENANT_B, `SELECT "isActive" FROM "BlockedIp" WHERE id = $1`, ['ip-b-exp1'],
    );
    expect(bRow[0].isActive).toBe(true);

    await seed(TENANT_A, 'BlockedPhone', [
      { id: 'ph-a-exp1', phone: '+8801777777777', reason: null, blockedAt: W('2026-02-01'), blockedBy: null, isActive: true, whitelisted: false, autoBlocked: true, expiresAt: W('2026-02-09'), createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
    ]);
    expect(await repo.expirePhones(TENANT_A, NOW)).toBe(1);
    expect(await repo.findLiveBlockedPhone(TENANT_A, '+8801777777777', NOW)).toBeNull();
  });

  it('catalog: RLS forced + policy on all tables; no-GUC raw read sees 0', async () => {
    const rows = await oldQuery(
      TENANT_A,
      `SELECT tablename FROM pg_policies
       WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
      [TENANT_TABLES],
    );
    expect(rows).toHaveLength(TENANT_TABLES.length);
    const forced = await oldQuery(
      TENANT_A,
      `SELECT relname FROM pg_class WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
      [TENANT_TABLES],
    );
    expect(forced).toHaveLength(TENANT_TABLES.length);

    const client = await oldPool.connect();
    try {
      const res = await client.query(
        'SELECT count(*)::text AS n FROM "BlockedIp"',
      );
      expect(res.rows[0].n).toBe('0');
    } finally {
      client.release();
    }
  });
});
