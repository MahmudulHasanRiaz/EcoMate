import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OrderSmsDrizzleRepository } from '../order-sms-drizzle.repository';
import { OrderSmsService } from '../order-sms.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet20d (DEC-22):
 * 'order-sms.writes' — NotificationSetting template-settings
 * closures only (updateSetting, updateStatusSettings), exercised
 * at SERVICE level: tenant A on the real Prisma path (flag off),
 * tenant B on the Drizzle path (flag on, injected registry),
 * identical seeds/inputs, zero-diff on returned views + final
 * rows (volatile id/tenant/timestamps stripped, bump/preserve
 * asserted separately).
 *
 * PINNED Prisma, not exercised on Drizzle: enqueueInner
 * OrderSmsLog create/update + processor settling (SMS send
 * exactly-once / balance ledger), getBalance secret proxy.
 * POS writes (money/stock/sale/identity/session balances) and
 * scanner execute delegations mint no closure (packet20d census,
 * repository headers).
 *
 * Lives in-scope for packet20d and is env-gated so the unit
 * suite stays DB-free; coordinator integration should move it
 * to test/golden/ and drop the gate.
 * Run: PACKET20D_GOLDEN=1 npx jest packet20d-order-sms-writes
 */
const describeGolden =
  process.env.PACKET20D_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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
CREATE TABLE "NotificationSetting" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "type" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true,
  "config" JSONB DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "NotificationSetting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "NotificationSetting_tenant_id_channel_type_key"
  ON "NotificationSetting"("tenant_id", "channel", "type");
ALTER TABLE "NotificationSetting" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "NotificationSetting" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "NotificationSetting"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE
  ON "NotificationSetting"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "NotificationSetting" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let repo: OrderSmsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];

const STRIP = new Set(['tenantId', 'id', 'createdAt', 'updatedAt']);
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!STRIP.has(k)) out[k] = norm(v);
    }
    return out;
  }
  return value;
}

function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'order-sms.writes' }
      : {}) as NodeJS.ProcessEnv,
    registry: {
      'order-sms.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
      'order-sms.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
    } as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
function makeService(prisma: unknown, on: boolean) {
  return new OrderSmsService(
    prisma as never,
    { canUse: () => true } as never,
    { add: jest.fn() } as never,
    db as never,
    makeFlags(on),
  );
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rowsOf(prisma: any) {
  return prisma.notificationSetting.findMany({
    where: { channel: 'sms' },
    orderBy: { type: 'asc' },
  });
}

describeGolden('packet20d order-sms.writes golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet20d] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet20d',
    };
    db = new DatabaseService({ config });
    repo = new OrderSmsDrizzleRepository(db);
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
    for (const [tenant, s] of [
      [TENANT_A, 'a'],
      [TENANT_B, 'b'],
    ] as const) {
      await db.withTenant(tenant, async (tx) => {
        await tx.query(
          `INSERT INTO "NotificationSetting" ` +
            `(id, channel, type, enabled, config, "createdAt", "updatedAt") ` +
            `VALUES ($1, 'sms', 'order_status', true, $2::jsonb, $3, $3)`,
          [
            `ns-${s}-status`,
            JSON.stringify({
              template: 'Old {order_id}',
              statuses: ['Hold'],
              perStatus: { Hold: { enabled: true, template: 'Hold' } },
              keep: 'yes',
            }),
            W,
          ],
        );
      });
    }
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    await prismaB?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('posture: RLS forced + policy; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'NotificationSetting'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "NotificationSetting"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('updateSetting update-leg: zero-diff view+rows, perStatus dropped, createdAt kept, updatedAt bumped; B write leaves A untouched', async () => {
    const input = {
      enabled: true,
      template: 'Shipped {order_id}',
      statuses: ['Shipped', 'Delivered'],
    };
    const beforeA = norm(await rowsOf(prismaA));
    const viewB = await inTenant(TENANT_B, () =>
      makeService(prismaB, true).updateSetting('order_status', input),
    );
    // Isolation: tenant A seed row unchanged by tenant B's write.
    assertZeroDiff('isolation A untouched', beforeA, norm(await rowsOf(prismaA)));
    const viewA = await inTenant(TENANT_A, () =>
      makeService(prismaA, false).updateSetting('order_status', input),
    );
    assertZeroDiff('updateSetting view', viewA, viewB);
    const rowsA = await rowsOf(prismaA);
    const rowsB = await rowsOf(prismaB);
    assertZeroDiff('updateSetting rows', norm(rowsA), norm(rowsB));
    for (const rows of [rowsA, rowsB]) {
      expect(rows).toHaveLength(1);
      expect(rows[0].config).toEqual({
        template: 'Shipped {order_id}',
        statuses: ['Shipped', 'Delivered'],
        keep: 'yes',
      });
      expect(rows[0].createdAt.toISOString()).toBe('2026-11-30T10:00:00.000Z');
      expect(rows[0].updatedAt.getTime()).toBeGreaterThan(
        new Date('2026-11-30T10:00:00.000Z').getTime(),
      );
    }
  });

  it('updateSetting create-leg (order_confirmed, no seed row): zero-diff, uuid id', async () => {
    const input = { enabled: false, template: 'Confirmed {order_id}' };
    const viewB = await inTenant(TENANT_B, () =>
      makeService(prismaB, true).updateSetting('order_confirmed', input),
    );
    const viewA = await inTenant(TENANT_A, () =>
      makeService(prismaA, false).updateSetting('order_confirmed', input),
    );
    assertZeroDiff('create-leg view', viewA, viewB);
    const rowsA = await rowsOf(prismaA);
    const rowsB = await rowsOf(prismaB);
    assertZeroDiff('create-leg rows', norm(rowsA), norm(rowsB));
    expect(rowsB).toHaveLength(2);
    const created = rowsB.find((r: { type: string }) => r.type === 'order_confirmed');
    expect(created.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(created.enabled).toBe(false);
  });

  it('updateStatusSettings: zero-diff views+rows (perStatus + confirmed mirror)', async () => {
    const items = [
      { status: 'Confirmed', enabled: true, template: 'C {order_id}' },
      { status: 'Shipped', enabled: true, template: 'S {order_id}' },
      { status: 'Cancelled', enabled: false },
    ];
    const viewB = await inTenant(TENANT_B, () =>
      makeService(prismaB, true).updateStatusSettings(items),
    );
    const viewA = await inTenant(TENANT_A, () =>
      makeService(prismaA, false).updateStatusSettings(items),
    );
    assertZeroDiff('updateStatusSettings view', viewA, viewB);
    const rowsA = await rowsOf(prismaA);
    const rowsB = await rowsOf(prismaB);
    assertZeroDiff('updateStatusSettings rows', norm(rowsA), norm(rowsB));
    const status = rowsB.find((r: { type: string }) => r.type === 'order_status');
    expect(status.enabled).toBe(true);
    expect(status.config.statuses).toEqual(['Shipped']);
    expect(status.config.keep).toBe('yes');
    const confirmed = rowsB.find(
      (r: { type: string }) => r.type === 'order_confirmed',
    );
    expect(confirmed.config).toEqual({ template: 'C {order_id}' });
    expect(confirmed.enabled).toBe(true);
  });

  it('rollback: mid-save failure rolls back BOTH rows (one tx); withTenant throw inserts nothing', async () => {
    const before = norm(await rowsOf(prismaB));
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(
      repo.saveStatusSettings(TENANT_B, 'sms', () => ({
        statusRow: { enabled: false, config: { template: 'must roll back' } },
        confirmedRow: { enabled: false, config: circular },
      })),
    ).rejects.toThrow();
    assertZeroDiff('rollback rows unchanged', before, norm(await rowsOf(prismaB)));

    await expect(
      db.withTenant(TENANT_B, async (tx) => {
        await tx.query(
          `INSERT INTO "NotificationSetting" ` +
            `(id, channel, type, enabled, config, "createdAt", "updatedAt") ` +
            `VALUES ('ns-rollback', 'sms', 'rollback_probe', true, '{}'::jsonb, now(), now())`,
        );
        throw new Error('rollback probe');
      }),
    ).rejects.toThrow('rollback probe');
    const probe = await prismaB.notificationSetting.findFirst({
      where: { type: 'rollback_probe' },
    });
    expect(probe).toBeNull();
  });

  it('isolation: settingRows per tenant never cross', async () => {
    const a = await repo.settingRows(TENANT_A, 'sms');
    const b = await repo.settingRows(TENANT_B, 'sms');
    expect(a.every((r) => r.tenantId === TENANT_A)).toBe(true);
    expect(b.every((r) => r.tenantId === TENANT_B)).toBe(true);
    assertZeroDiff('settingRows shapes', norm(a), norm(b));
  });
});
