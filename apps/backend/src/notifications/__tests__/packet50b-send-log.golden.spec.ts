import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { NotificationsService } from '../notifications.service';

/**
 * Golden twin-path, packet50-B (flag OFF in prod): tenant
 * A = Prisma sendNotification (exact pre-packet legs),
 * tenant B = Drizzle 'notifications.send-log' (Prisma
 * booby-trapped), tenant C = isolation. Identical seeded
 * settings + identical scenario sequence (missing /
 * disabled / enabled+enqueue-ok / enabled+enqueue-throws /
 * non-email): returned log rows must match A vs B modulo
 * id/tenantId/sentAt, dispatch counts equal (never dual),
 * and each tenant's NotificationLog rows stay its own.
 *
 * Run: PACKET50B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet50b-send-log.golden --runInBand
 */
const describeGolden =
  process.env.PACKET50B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TABLES = ['NotificationSetting', 'NotificationLog'];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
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
  ON "NotificationSetting"("tenant_id","channel","type");
CREATE TABLE "NotificationLog" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "eventType" TEXT NOT NULL, "recipient" TEXT NOT NULL,
  "subject" TEXT, "content" TEXT,
  "status" TEXT NOT NULL DEFAULT 'sent', "error" TEXT,
  "metadata" JSONB DEFAULT '{}',
  "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "NotificationLog_pkey" PRIMARY KEY ("id")
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'notifications.send-log': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'notifications.send-log',
        }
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

function serviceB(send: jest.Mock) {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new NotificationsService(
    boom as never,
    { send } as never,
    db,
    flags(true),
  );
}
const serviceA = (send: jest.Mock) =>
  new NotificationsService(prismaA, { send } as never, db, flags(false));

async function seed(
  tenantId: string,
  suffix: string,
  setting: { enabled: boolean } | null,
) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(`DELETE FROM "NotificationLog" WHERE tenant_id = $1`, [
      tenantId,
    ]);
    await owner.query(
      `DELETE FROM "NotificationSetting" WHERE tenant_id = $1`,
      [tenantId],
    );
    if (setting) {
      await owner.query(
        `INSERT INTO "NotificationSetting" (id,channel,type,enabled,config,"createdAt","updatedAt") VALUES ($1,'email','order_created',$2,$3::jsonb,now(),now())`,
        [
          `set-${suffix}`,
          setting.enabled,
          JSON.stringify({ secretish: `cfg-${suffix}` }),
        ],
      );
    }
  } finally {
    await owner.end().catch(() => undefined);
  }
}
async function seedBoth(setting: { enabled: boolean } | null) {
  await seed(TENANT_A, 'a', setting);
  await seed(TENANT_B, 'b', setting);
}

const normalized = (row: unknown) => {
  const r = { ...(row as Record<string, unknown>) };
  delete r.id;
  delete r.tenantId;
  delete r.sentAt;
  return JSON.parse(JSON.stringify(r)) as Record<string, unknown>;
};

const dto = {
  channel: 'email',
  eventType: 'order_created',
  recipient: 'a@example.com',
  subject: 'Hi',
  content: 'Body',
};

/** Twin run: B row must equal A row; dispatch counts equal. */
async function twin(
  sendImpl: () => Promise<void>,
  input = dto,
  performedBy?: string,
) {
  const sendA = jest.fn(sendImpl);
  const sendB = jest.fn(sendImpl);
  const a = await inTenant(TENANT_A, () =>
    serviceA(sendA).sendNotification(input as never, performedBy),
  );
  const b = await inTenant(TENANT_B, () =>
    serviceB(sendB).sendNotification(input as never, performedBy),
  );
  expect(normalized(b)).toEqual(normalized(a));
  expect(sendB.mock.calls.length).toBe(sendA.mock.calls.length);
  if (sendA.mock.calls.length > 0) {
    expect(sendB.mock.calls).toEqual(sendA.mock.calls);
  }
  return b;
}

async function logCount(tenantId: string): Promise<number> {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    const r = await owner.query(
      `SELECT count(*)::text AS n FROM "NotificationLog" WHERE tenant_id = $1`,
      [tenantId],
    );
    return Number(r.rows[0].n);
  } finally {
    await owner.end().catch(() => undefined);
  }
}

describeGolden('packet50-B notifications.send-log golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet50b] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_C, 'c', { enabled: true });
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet50b',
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
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('missing setting: failed log both paths, no dispatch', async () => {
    await seedBoth(null);
    const b = await twin(async () => {
      throw new Error('must not dispatch');
    });
    expect(b.status).toBe('failed');
    expect(b.error).toBe('Notification setting not found');
    expect(await logCount(TENANT_A)).toBe(1);
    expect(await logCount(TENANT_B)).toBe(1);
  }, 60_000);

  it('disabled setting: failed log both paths, no dispatch', async () => {
    await seedBoth({ enabled: false });
    const b = await twin(async () => {
      throw new Error('must not dispatch');
    });
    expect(b.error).toBe('Notification setting is disabled');
  }, 60_000);

  it('enabled + enqueue ok: pending, dispatch once, metadata kept', async () => {
    await seedBoth({ enabled: true });
    const b = await twin(async () => undefined, dto, 'user-1');
    expect(b.status).toBe('pending');
    expect(b.error).toBeNull();
    expect(b.metadata).toEqual({ performedBy: 'user-1' });
    expect(b.tenantId).toBe(TENANT_B);
  }, 60_000);

  it('enabled + enqueue throws: failed with message both paths', async () => {
    await seedBoth({ enabled: true });
    const b = await twin(async () => {
      throw new Error('queue down');
    });
    expect(b.status).toBe('failed');
    expect(b.error).toBe('queue down');
    expect(b.metadata).toEqual({});
  }, 60_000);

  it('non-email + absent subject/content: parity, nulls bound', async () => {
    await seedBoth({ enabled: true });
    // Setting is email/order_created; sms lookup misses on both.
    const b = await twin(
      async () => {
        throw new Error('must not dispatch');
      },
      { channel: 'sms', eventType: 'order_created', recipient: '01' } as never,
    );
    expect(b.error).toBe('Notification setting not found');
    expect(b.subject).toBeNull();
    expect(b.content).toBeNull();
  }, 60_000);

  it('isolation: C enabled while B missing; logs stay per-tenant', async () => {
    await seed(TENANT_B, 'b', null);
    const sendC = jest.fn(async () => undefined);
    const c = await inTenant(TENANT_C, () =>
      serviceB(sendC).sendNotification(dto as never),
    );
    expect(c.status).toBe('pending');
    expect(c.tenantId).toBe(TENANT_C);
    expect(sendC).toHaveBeenCalledTimes(1);
    const sendB = jest.fn(async () => undefined);
    const b = await inTenant(TENANT_B, () =>
      serviceB(sendB).sendNotification(dto as never),
    );
    expect(b.error).toBe('Notification setting not found');
    expect(sendB).not.toHaveBeenCalled();
    expect(await logCount(TENANT_C)).toBe(1);
    expect(await logCount(TENANT_B)).toBe(1);
  }, 60_000);
});
