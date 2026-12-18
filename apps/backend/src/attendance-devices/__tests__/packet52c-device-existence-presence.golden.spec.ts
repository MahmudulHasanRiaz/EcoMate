import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { AttendanceDevicesService } from '../attendance-devices.service';
import { AttendanceDeviceExistencePresenceDrizzleRepository } from '../attendance-device-existence-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet52-C (flag OFF in
 * prod): tenant A = Prisma existence gate (exact
 * pre-packet requireDevice findFirst, full row incl.
 * ciphertext loaded), tenants B/C =
 * 'attendance-devices.device-existence-presence'
 * presence-only gate, operation legs after the gate on
 * their existing Prisma path (crud keeps precedence and
 * is not enabled here). listMappings/listEvents/
 * createMapping/ingestEvents responses match A exactly
 * (ids normalized); DB state verified owner-side; no
 * sentinel may appear in any B/C result or log line,
 * and the stored ciphertext must be untouched.
 *
 * Run: PACKET52C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet52c-device-existence-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET52C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-52C-SECRET';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;
const RLS = (table: string) => `
DO $$
BEGIN
  EXECUTE 'ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY tenant_isolation ON "${table}" USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)';
  EXECUTE 'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO ecomate_app';
END $$;`;
const SCHEMA_SQL = `
CREATE TYPE "AttendanceDeviceSyncStatus" AS ENUM ('IDLE','CONNECTED','DISCONNECTED','SYNCING','FAILED');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE TYPE "AttendanceEventType" AS ENUM ('CHECK_IN','CHECK_OUT','BREAK_START','BREAK_END','PUNCH');
CREATE TYPE "AttendanceEventStatus" AS ENUM ('PENDING','UNMAPPED','PROCESSED','FAILED','SKIPPED');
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
CREATE TABLE "Employee" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "betterAuthUserId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP', ${STAMPS},
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "User" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "firstName" TEXT NOT NULL,
  "lastName" TEXT NOT NULL, "email" TEXT NOT NULL,
  "betterAuthUserId" TEXT, ${STAMPS},
  CONSTRAINT "UserProfile_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "DeviceEmployeeMapping" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "deviceId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL, "deviceEmployeeId" TEXT NOT NULL, ${STAMPS},
  CONSTRAINT "DeviceEmployeeMapping_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DeviceEmployeeMapping_device_emp_key" UNIQUE ("deviceId", "deviceEmployeeId"),
  CONSTRAINT "DeviceEmployeeMapping_device_employee_key" UNIQUE ("deviceId", "employeeId")
);
CREATE TABLE "RawAttendanceEvent" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "deviceId" TEXT,
  "deviceEmployeeId" TEXT, "employeeId" TEXT,
  "eventType" "AttendanceEventType" NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL, "rawPayload" JSONB,
  "idempotencyKey" TEXT NOT NULL,
  "status" "AttendanceEventStatus" NOT NULL DEFAULT 'PROCESSED',
  "ingestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RawAttendanceEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "RawAttendanceEvent_tenant_idem_key" UNIQUE ("tenant_id", "idempotencyKey")
);
${RLS('AttendanceDevice')}
${RLS('Employee')}
${RLS('User')}
${RLS('DeviceEmployeeMapping')}
${RLS('RawAttendanceEvent')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'attendance-devices.crud': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'attendance-devices.device-existence-presence': {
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
          DRIZZLE_CLOSURES: 'attendance-devices.device-existence-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const prismas: Record<string, any> = {};
const pools: Pool[] = [];
const drizzleResults: unknown[] = [];
const W = '2026-11-30 10:00:00';
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const encryption = { encrypt: (s: string) => `enc:${s}` };
const service = (tenantId: string, on: boolean) =>
  new AttendanceDevicesService(
    prismas[tenantId],
    encryption as never,
    {} as never,
    db,
    flags(on),
  );
const serviceA = () => service(TENANT_A, false);
const serviceB = () => service(TENANT_B, true);
const serviceC = () => service(TENANT_C, true);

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

async function seedDevice(
  tenantId: string,
  id: string,
  credentialsEncrypted: string | null = `enc:${SENTINEL}`,
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "AttendanceDevice" (id,name,"deviceType","connectionMethod",enabled,"syncStatus","credentialsEncrypted","createdById","createdAt","updatedAt")
     VALUES ($1,'Gate','ZKTeco','API',true,'IDLE',$2,'user-1',$3,$3)
     ON CONFLICT (id) DO UPDATE SET "credentialsEncrypted" = EXCLUDED."credentialsEncrypted"`,
    [id, credentialsEncrypted, W],
  );
}

async function seedPeople(tenantId: string, suffix: string) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "Employee" (id,"betterAuthUserId","employeeId","attendanceMethod","createdAt","updatedAt")
     VALUES ($1,$2,$3,'MACHINE',$4,$4), ($5,$6,$7,'MACHINE',$4,$4)
     ON CONFLICT (id) DO NOTHING`,
    [
      `emp-${suffix}`,
      `ba-${suffix}`,
      `E-${suffix}`,
      W,
      `emp2-${suffix}`,
      `ba2-${suffix}`,
      `E2-${suffix}`,
    ],
  );
  await ownerQuery(
    tenantId,
    `INSERT INTO "User" (id,"firstName","lastName",email,"betterAuthUserId","createdAt","updatedAt")
     VALUES ($1,'Gate','Keeper',$2,$3,$4,$4) ON CONFLICT (id) DO NOTHING`,
    [`prof-${suffix}`, `keeper-${suffix}@example.test`, `ba-${suffix}`, W],
  );
}

async function deviceSecret(tenantId: string, id: string) {
  const res = await ownerQuery(
    tenantId,
    `SELECT "credentialsEncrypted" AS secret FROM "AttendanceDevice" WHERE id = $1`,
    [id],
  );
  return res.rows[0]?.secret;
}

/** Normalize per-tenant id suffixes for twin comparison. */
function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/-(a|b|c)\b/g, '-X')
      .replace(/[123]{8}-[123]{4}-4[123]{3}-8[123]{3}-[123]{12}/g, 'TENANT'),
  ) as unknown;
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

describeGolden('packet52-C device-existence-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet52c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seedDevice(TENANT_A, 'dev-a');
    await seedDevice(TENANT_B, 'dev-b');
    await seedDevice(TENANT_C, 'dev-c', `enc:${SENTINEL}-C`);
    await seedPeople(TENANT_A, 'a');
    await seedPeople(TENANT_B, 'b');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet52c',
    };
    db = new DatabaseService({ config });
    for (const tenantId of [TENANT_A, TENANT_B, TENANT_C]) {
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${tenantId}`,
        max: 2,
      });
      pool.on('error', () => undefined);
      pools.push(pool);
      prismas[tenantId] = new PrismaClient({ adapter: new PrismaPg(pool) });
    }
  }, 120_000);

  afterAll(async () => {
    for (const prisma of Object.values(prismas))
      await prisma?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });

  it('listMappings/listEvents: twin responses, secret untouched', async () => {
    for (const [tenantId, suffix] of [
      [TENANT_A, 'a'],
      [TENANT_B, 'b'],
    ] as const) {
      await ownerQuery(
        tenantId,
        `INSERT INTO "DeviceEmployeeMapping" (id,"deviceId","employeeId","deviceEmployeeId","createdAt","updatedAt")
         VALUES ($1,$2,$3,'42',$4,$4) ON CONFLICT (id) DO NOTHING`,
        [`map-${suffix}`, `dev-${suffix}`, `emp-${suffix}`, W],
      );
      await ownerQuery(
        tenantId,
        `INSERT INTO "RawAttendanceEvent" (id,"deviceId","deviceEmployeeId","eventType","occurredAt","idempotencyKey",status,"ingestedAt")
         VALUES ($1,$2,'42','CHECK_IN',$3,$4,'UNMAPPED',$3) ON CONFLICT (id) DO NOTHING`,
        [`evt-${suffix}`, `dev-${suffix}`, W, `dev-${suffix}:42:seed`],
      );
    }
    const mappings = await twin(
      () => serviceA().listMappings('dev-a'),
      () => serviceB().listMappings('dev-b'),
    );
    expect(normalize(mappings.b)).toEqual(normalize(mappings.a));
    expect((mappings.b as any[])[0].employee.betterAuthUser.name).toBe(
      'Gate Keeper',
    );
    const events = await twin(
      () => serviceA().listEvents('dev-a'),
      () => serviceB().listEvents('dev-b'),
    );
    expect(normalize(events.b)).toEqual(normalize(events.a));
    expect((events.b as any).total).toBe(1);
    expect(await deviceSecret(TENANT_B, 'dev-b')).toBe(`enc:${SENTINEL}`);
    // Direct gate read: boolean only, no sentinel.
    const repo = new AttendanceDeviceExistencePresenceDrizzleRepository(db);
    const row = await repo.findDeviceExistence(TENANT_B, 'dev-b');
    drizzleResults.push(row);
    expect(row).toEqual({ id: 'dev-b', hasCredentials: true });
    await seedDevice(TENANT_B, 'dev-empty', '');
    await seedDevice(TENANT_B, 'dev-null', null);
    expect(
      (await repo.findDeviceExistence(TENANT_B, 'dev-empty'))?.hasCredentials,
    ).toBe(false);
    expect(
      (await repo.findDeviceExistence(TENANT_B, 'dev-null'))?.hasCredentials,
    ).toBe(false);
  }, 60_000);

  it('createMapping: twin create + conflict, secret untouched', async () => {
    const created = await twin(
      () =>
        serviceA().createMapping('dev-a', {
          employeeId: 'emp2-a',
          deviceEmployeeId: '99',
        } as never),
      () =>
        serviceB().createMapping('dev-b', {
          employeeId: 'emp2-b',
          deviceEmployeeId: '99',
        } as never),
    );
    const shape = (row: any) => ({
      deviceId: String(row.deviceId).replace(/-(a|b)$/, '-X'),
      employeeId: String(row.employeeId).replace(/-(a|b)$/, '-X'),
      deviceEmployeeId: row.deviceEmployeeId,
    });
    expect(shape(created.b)).toEqual(shape(created.a));
    await expect(
      inTenant(TENANT_A, () =>
        serviceA().createMapping('dev-a', {
          employeeId: 'emp2-a',
          deviceEmployeeId: '99',
        } as never),
      ),
    ).rejects.toThrow(/already mapped/);
    await expect(
      inTenant(TENANT_B, () =>
        serviceB().createMapping('dev-b', {
          employeeId: 'emp2-b',
          deviceEmployeeId: '99',
        } as never),
      ),
    ).rejects.toThrow(/already mapped/);
    expect(await deviceSecret(TENANT_B, 'dev-b')).toBe(`enc:${SENTINEL}`);
  }, 60_000);

  it('ingestEvents: twin unmapped + duplicate counters, secret untouched', async () => {
    const body = {
      events: [
        {
          deviceEmployeeId: '777',
          eventType: 'CHECK_IN',
          occurredAt: '2026-12-01T09:00:00Z',
        },
      ],
    };
    const first = await twin(
      () => serviceA().ingestEvents('dev-a', body),
      () => serviceB().ingestEvents('dev-b', body),
    );
    expect(first.b).toEqual(first.a);
    expect(first.b).toEqual({
      total: 1,
      ingested: 0,
      duplicates: 0,
      unmapped: 1,
      skipped: 0,
      failed: 0,
    });
    const second = await twin(
      () => serviceA().ingestEvents('dev-a', body),
      () => serviceB().ingestEvents('dev-b', body),
    );
    expect(second.b).toEqual(second.a);
    expect(second.b.duplicates).toBe(1);
    const rows = await ownerQuery(
      TENANT_B,
      `SELECT status FROM "RawAttendanceEvent" WHERE "deviceEmployeeId" = '777'`,
    );
    expect(rows.rows).toEqual([{ status: 'UNMAPPED' }]);
    expect(await deviceSecret(TENANT_B, 'dev-b')).toBe(`enc:${SENTINEL}`);
  }, 60_000);

  it('missing device 404: twin listEvents/ingest, DB unchanged', async () => {
    await expect(
      inTenant(TENANT_A, () => serviceA().listEvents('dev-nope')),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().listEvents('dev-nope')),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      inTenant(TENANT_B, () =>
        serviceB().ingestEvents('dev-nope', { events: [] }),
      ),
    ).rejects.toThrow('Attendance device not found');
    expect(await deviceSecret(TENANT_B, 'dev-b')).toBe(`enc:${SENTINEL}`);
  }, 60_000);

  it('isolation: tenant B cannot gate tenant C device; C own gate clean', async () => {
    await expect(
      inTenant(TENANT_B, () => serviceB().listEvents('dev-c')),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      inTenant(TENANT_B, () =>
        serviceB().ingestEvents('dev-c', { events: [] }),
      ),
    ).rejects.toThrow('Attendance device not found');
    expect(await deviceSecret(TENANT_C, 'dev-c')).toBe(`enc:${SENTINEL}-C`);
    const own: any = await inTenant(TENANT_C, () =>
      serviceC().listEvents('dev-c'),
    );
    drizzleResults.push(own);
    expect(own).toEqual({ items: [], total: 0, page: 1, perPage: 50 });
    expect(JSON.stringify(own)).not.toContain(SENTINEL);
  }, 60_000);
});
