import * as net from 'net';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { AttendanceDevicesService } from '../attendance-devices.service';
import { AttendanceDeviceSyncStatusPresenceDrizzleRepository } from '../attendance-device-sync-status-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet51-C (flag OFF in
 * prod): tenant A = Prisma testConnection/syncDevice
 * (exact pre-packet legs, full row incl. ciphertext
 * loaded), tenant B = Drizzle presence-only
 * ('attendance-devices.sync-status-presence', Prisma
 * booby-trapped), tenant C = isolation with its own
 * sentinel. Real loopback TCP server for probe success,
 * closed port for failure; probe shared outside any tx,
 * never dual-executed per operation. Responses match
 * exactly (syncDevice lastSyncAt window-checked); DB
 * sync state verified owner-side; no sentinel may appear
 * in any B/C result or log line, and the stored
 * ciphertext must be untouched.
 *
 * Run: PACKET51C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet51c-sync-status-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET51C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-51C-SECRET';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;
const SCHEMA_SQL = `
CREATE TYPE "AttendanceDeviceSyncStatus" AS ENUM ('IDLE','CONNECTED','DISCONNECTED','SYNCING','FAILED');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "AttendanceDevice" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "deviceType" TEXT NOT NULL, "vendor" TEXT, "identifier" TEXT,
  "location" TEXT, "connectionMethod" TEXT NOT NULL DEFAULT 'API',
  "host" TEXT, "port" INTEGER, "enabled" BOOLEAN NOT NULL DEFAULT false,
  "syncStatus" "AttendanceDeviceSyncStatus" NOT NULL DEFAULT 'IDLE',
  "lastSyncAt" TIMESTAMP(3), "lastSyncError" TEXT,
  "credentialsEncrypted" TEXT, "createdById" TEXT, ${STAMPS},
  CONSTRAINT "AttendanceDevice_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AttendanceDevice_tenant_id_idx" ON "AttendanceDevice"("tenant_id");
DO $$
BEGIN
  EXECUTE 'ALTER TABLE "AttendanceDevice" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "AttendanceDevice" FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY tenant_isolation ON "AttendanceDevice" USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)';
  EXECUTE 'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "AttendanceDevice" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "AttendanceDevice" TO ecomate_app';
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'attendance-devices.crud': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'attendance-devices.sync-status-presence': {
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
          DRIZZLE_CLOSURES: 'attendance-devices.sync-status-presence',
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
const drizzleResults: unknown[] = [];
const W = '2026-11-30 10:00:00';
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const encryption = { encrypt: (s: string) => `enc:${s}` };

let server: net.Server;
let openPort: number;
let closedPort: number;

function serviceB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new AttendanceDevicesService(
    boom as never,
    encryption as never,
    {} as never,
    db,
    flags(true),
  );
}
const serviceA = () =>
  new AttendanceDevicesService(
    prismaA,
    encryption as never,
    {} as never,
    db,
    flags(false),
  );

async function ownerQuery(
  tenantId: string,
  sql: string,
  params: unknown[] = [],
) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    return await owner.query(sql, params as never[]);
  } finally {
    await owner.end().catch(() => undefined);
  }
}

async function seed(
  tenantId: string,
  id: string,
  opts: {
    host?: string | null;
    port?: number | null;
    credentialsEncrypted?: string | null;
  } = {},
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "AttendanceDevice" (id,name,"deviceType","connectionMethod",host,port,enabled,"syncStatus","lastSyncAt","credentialsEncrypted","createdById","createdAt","updatedAt")
     VALUES ($1,'Gate','ZKTeco','API',$2,$3,true,'IDLE',$4,$5,'user-1',$4,$4)
     ON CONFLICT (id) DO UPDATE SET host = EXCLUDED.host, port = EXCLUDED.port,
       "syncStatus" = 'IDLE', "lastSyncAt" = EXCLUDED."lastSyncAt",
       "lastSyncError" = NULL,
       "credentialsEncrypted" = EXCLUDED."credentialsEncrypted"`,
    [
      id,
      opts.host === undefined ? '127.0.0.1' : opts.host,
      opts.port === undefined ? openPort : opts.port,
      W,
      opts.credentialsEncrypted === undefined
        ? `enc:${SENTINEL}`
        : opts.credentialsEncrypted,
    ],
  );
}

async function deviceState(tenantId: string, id: string) {
  const res = await ownerQuery(
    tenantId,
    `SELECT "syncStatus" AS status, "lastSyncError" AS error,
            "credentialsEncrypted" AS secret,
            ("lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt"
       FROM "AttendanceDevice" WHERE id = $1`,
    [id],
  );
  return res.rows[0];
}

/** Twin run: sentinel absent from B result + all logs. */
async function twin<T>(
  runA: () => Promise<T>,
  runB: () => Promise<T>,
): Promise<{ a: T; b: T }> {
  const logLines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((m) =>
    jest
      .spyOn(console, m)
      .mockImplementation((...args: unknown[]) =>
        logLines.push(args.map(String).join(' ')),
      ),
  );
  try {
    const a = await inTenant(TENANT_A, runA);
    const b = await inTenant(TENANT_B, runB);
    drizzleResults.push(b);
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
    return { a, b };
  } finally {
    spies.forEach((s) => s.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

describeGolden('packet51-C sync-status-presence golden', () => {
  beforeAll(async () => {
    server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    openPort = (server.address() as net.AddressInfo).port;
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    closedPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet51c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_C, 'dev-c', {
      credentialsEncrypted: `enc:${SENTINEL}-C`,
    });
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet51c',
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });

  it('testConnection success: twin response/DB, presence read, secret untouched', async () => {
    await seed(TENANT_A, 'dev-a');
    await seed(TENANT_B, 'dev-b');
    const { a, b } = await twin(
      () => serviceA().testConnection('dev-a'),
      () => serviceB().testConnection('dev-b'),
    );
    expect(b).toEqual(a);
    expect(b.syncStatus).toBe('CONNECTED');
    expect(new Date(b.lastSyncAt).toISOString()).toBe(
      '2026-11-30T10:00:00.000Z',
    );
    for (const [tenant, id] of [
      [TENANT_A, 'dev-a'],
      [TENANT_B, 'dev-b'],
    ] as const) {
      const state = await deviceState(tenant, id);
      expect(state.status).toBe('CONNECTED');
      expect(state.error).toBeNull();
      expect(state.secret).toBe(`enc:${SENTINEL}`);
    }
    // Direct presence read: boolean only, no sentinel.
    const repo = new AttendanceDeviceSyncStatusPresenceDrizzleRepository(db);
    const row = await repo.findDeviceForSync(TENANT_B, 'dev-b');
    drizzleResults.push(row);
    expect(row?.hasCredentials).toBe(true);
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    // Empty-string stored credential reads presence=false.
    await seed(TENANT_B, 'dev-empty', { credentialsEncrypted: '' });
    const empty = await repo.findDeviceForSync(TENANT_B, 'dev-empty');
    drizzleResults.push(empty);
    expect(empty?.hasCredentials).toBe(false);
  }, 60_000);

  it('syncDevice success: twin CONNECTED, lastSyncAt advances, secret untouched', async () => {
    await seed(TENANT_A, 'dev-a');
    await seed(TENANT_B, 'dev-b');
    const before = Date.now();
    const { a, b } = await twin(
      () => serviceA().syncDevice('dev-a'),
      () => serviceB().syncDevice('dev-b'),
    );
    const after = Date.now();
    expect(a.syncStatus).toBe('CONNECTED');
    expect(b.syncStatus).toBe('CONNECTED');
    for (const res of [a, b]) {
      const t = new Date(res.lastSyncAt).getTime();
      expect(t).toBeGreaterThanOrEqual(before - 1000);
      expect(t).toBeLessThanOrEqual(after + 1000);
    }
    const stateB = await deviceState(TENANT_B, 'dev-b');
    expect(stateB.status).toBe('CONNECTED');
    expect(stateB.secret).toBe(`enc:${SENTINEL}`);
    expect(
      Math.abs(
        new Date(stateB.lastSyncAt).getTime() -
          new Date(b.lastSyncAt).getTime(),
      ),
    ).toBeLessThan(1000);
  }, 60_000);

  it('probe failure: twin DISCONNECTED/FAILED + error stored, secret untouched', async () => {
    await seed(TENANT_A, 'dev-a', { port: closedPort });
    await seed(TENANT_B, 'dev-b', { port: closedPort });
    const test = await twin(
      () => serviceA().testConnection('dev-a'),
      () => serviceB().testConnection('dev-b'),
    );
    expect(test.a.syncStatus).toBe('DISCONNECTED');
    expect(test.b.syncStatus).toBe('DISCONNECTED');
    expect(test.b.error).toContain('ECONNREFUSED');
    expect(test.a.error).toContain('ECONNREFUSED');

    await seed(TENANT_A, 'dev-a', { port: closedPort });
    await seed(TENANT_B, 'dev-b', { port: closedPort });
    const sync = await twin(
      () => serviceA().syncDevice('dev-a'),
      () => serviceB().syncDevice('dev-b'),
    );
    expect(sync.a.syncStatus).toBe('FAILED');
    expect(sync.b.syncStatus).toBe('FAILED');
    expect(sync.b.error).toContain('ECONNREFUSED');
    const stateB = await deviceState(TENANT_B, 'dev-b');
    expect(stateB.status).toBe('FAILED');
    expect(stateB.error).toContain('ECONNREFUSED');
    expect(stateB.secret).toBe(`enc:${SENTINEL}`);
  }, 60_000);

  it('missing host/port 400 + missing device 404: twin, DB unchanged', async () => {
    await seed(TENANT_A, 'dev-a', { host: null, port: null });
    await seed(TENANT_B, 'dev-b', { host: null, port: null });
    await expect(
      inTenant(TENANT_A, () => serviceA().testConnection('dev-a')),
    ).rejects.toThrow(/host and port/);
    await expect(
      inTenant(TENANT_B, () => serviceB().testConnection('dev-b')),
    ).rejects.toThrow(/host and port/);
    await expect(
      inTenant(TENANT_A, () => serviceA().syncDevice('dev-nope')),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().syncDevice('dev-nope')),
    ).rejects.toThrow('Attendance device not found');
    const stateB = await deviceState(TENANT_B, 'dev-b');
    expect(stateB.status).toBe('IDLE');
    expect(stateB.secret).toBe(`enc:${SENTINEL}`);
  }, 60_000);

  it('isolation: tenant B cannot test/sync tenant C device', async () => {
    await expect(
      inTenant(TENANT_B, () => serviceB().testConnection('dev-c')),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().syncDevice('dev-c')),
    ).rejects.toThrow('Attendance device not found');
    const intact = await deviceState(TENANT_C, 'dev-c');
    expect(intact.status).toBe('IDLE');
    expect(intact.secret).toBe(`enc:${SENTINEL}-C`);
    // C's own test is presence-only, no sentinel.
    const own: any = await inTenant(TENANT_C, () =>
      serviceB().testConnection('dev-c'),
    );
    drizzleResults.push(own);
    expect(own.syncStatus).toBe('CONNECTED');
    expect(JSON.stringify(own)).not.toContain(SENTINEL);
  }, 60_000);
});
